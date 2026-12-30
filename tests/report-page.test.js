import { test } from "node:test";
import assert from "node:assert/strict";

const { createReportPages, KEPT, UNAVAILABLE, LIST_TTL_MS } = await import("../src/lib/reportPage.js");
const { narrowPaths } = await import("../src/integrations/reportPages.js");
const { onRequest } = await import("../src/middleware.js");
const { sourceFromEnv } = await import("../src/lib/staticReports.js");

const quiet = { warn() {} };
const API = { kind: "api", base: "https://api.example", key: "server-key" };
const at = (path) => new URL(`https://striff.io${path}`);

const VIEWS = {
  "": (owner, name) => ({ repoOwner: owner, repoName: name, publishedAtMs: 1 }),
  "/doc-catalog": () => ({ summary: { read: 1 }, documents: [] }),
  "/doc-catalog/rules": () => ({ documents: [] }),
  "/doc-catalog/type-findings": () => ({ findings: [], lastSeenMs: null }),
};

/** A striff-api listing `listed`, answering 404 for those in `refused`, recording every path. */
function fakeApi(listed, { refused = [] } = {}) {
  const api = { asked: [], down: false, hang: false };
  api.fetchImpl = async (url, { signal }) => {
    const path = new URL(url).pathname;
    api.asked.push(path);
    if (api.hang) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
      });
    }
    if (api.down) return new Response("{}", { status: 503 });
    if (path.endsWith("/published")) {
      return Response.json({ pages: listed.map((full) => ({ repoOwner: full.split("/")[0], repoName: full.split("/")[1] })) });
    }
    const [, owner, name, rest] = path.match(/^\/api\/v1\/public-repos\/([^/]+)\/([^/]+)(.*)$/);
    const full = listed.find((each) => each.toLowerCase() === `${owner}/${name}`.toLowerCase());
    if (!full || refused.includes(full)) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(VIEWS[rest](...full.split("/")));
  };
  return api;
}

const pages = (api, options = {}) =>
  createReportPages({ source: API, fetchImpl: api.fetchImpl, log: quiet, ...options });

test("a listed page is answered from its four views and kept by the CDN", async () => {
  const api = fakeApi(["Acme/Widgets"]);
  const answer = await pages(api)("acme", "widgets", at("/acme/widgets/?utm_source=x"));
  assert.equal(answer.kind, "report");
  assert.equal(answer.headers, KEPT);
  assert.equal(answer.report.page.repoName, "Widgets");
  assert.equal(api.asked.length, 5);
});

test("another spelling is redirected to the report's one address, with its query", async () => {
  const answer = await pages(fakeApi(["Acme/Widgets"]))("Acme", "Widgets", at("/Acme/Widgets?utm_source=x"));
  assert.equal(answer.kind, "redirect");
  assert.equal(answer.location, "/acme/widgets/?utm_source=x");
  assert.equal(answer.headers["Netlify-Vary"], undefined);
});

test("an address with no page asks only for the list, once while it is kept", async () => {
  const api = fakeApi(["acme/widgets"]);
  let clock = 0;
  const answer = pages(api, { now: () => clock });
  for (const name of ["a", "b"]) {
    assert.deepEqual(await answer("nobody", name, at(`/nobody/${name}`)), { kind: "shell", headers: KEPT });
  }
  assert.equal(api.asked.length, 1);
  clock = LIST_TTL_MS;
  await answer("nobody", "c", at("/nobody/c"));
  assert.equal(api.asked.length, 2);
  assert.equal((await answer("a_b", "c", at("/a_b/c"))).kind, "shell");
  assert.equal(api.asked.length, 2);
});

test("a listed page striff-api refuses is the same shell as one it never had", async () => {
  const api = fakeApi(["acme/hidden"], { refused: ["acme/hidden"] });
  assert.deepEqual(await pages(api)("acme", "hidden", at("/acme/hidden/")), { kind: "shell", headers: KEPT });
});

test("an API that is down or slow makes the page unavailable", async () => {
  const down = fakeApi(["acme/widgets"]);
  down.down = true;
  assert.equal(await pages(down)("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
  const slow = fakeApi(["acme/widgets"]);
  slow.hang = true;
  assert.equal(await pages(slow, { deadlineMs: 20 })("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
  assert.equal(UNAVAILABLE.status, 503);
  assert.deepEqual(UNAVAILABLE.headers, { "Cache-Control": "no-store", "Retry-After": "120" });
});

test("a view that is refused, fails or is malformed makes the page unavailable", async () => {
  for (const respond of [
    () => new Response("{}", { status: 401 }),
    () => new Response("{}", { status: 500 }),
    () => new Response("not json"),
    () => Response.json({ unexpected: true }),
  ]) {
    const api = fakeApi(["acme/widgets"]);
    const fetchImpl = async (url, init) =>
      url.endsWith("/doc-catalog/rules") ? respond() : api.fetchImpl(url, init);
    assert.equal(await pages({ fetchImpl })("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
  }
});

test("a malformed list with none held, or no source, makes the page unavailable", async () => {
  const fetchImpl = async () => Response.json({ nothing: true });
  assert.equal(await pages({ fetchImpl })("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
  assert.equal(await createReportPages({ source: sourceFromEnv({}) })("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
});

test("a list that cannot be refreshed is used as it was, and the reads still decide", async () => {
  const api = fakeApi(["acme/widgets"]);
  let clock = 0;
  const answer = pages(api, { now: () => clock });
  await answer("acme", "widgets", at("/acme/widgets/"));
  clock = LIST_TTL_MS;
  api.down = true;
  assert.equal(await answer("acme", "widgets", at("/acme/widgets/")), UNAVAILABLE);
});

test("a report no longer listed is not linked from another", async () => {
  const facts = { indexable: true };
  const index = [
    { ...facts, full: "acme/gears", path: "/acme/gears/" },
    { ...facts, full: "acme/gone", path: "/acme/gone/" },
  ];
  const answer = await pages(fakeApi(["acme/widgets", "acme/gears"]), { index })("acme", "widgets", at("/acme/widgets/"));
  assert.deepEqual(answer.related.map((each) => each.full), ["acme/gears"]);
});

test("the server function claims only repository addresses", () => {
  const narrowed = narrowPaths("export const config = {\n\tpath: '/*',\n\tpreferStatic: true,\n};");
  assert.match(narrowed, /path: \["\/:owner\/:repo","\/:owner\/:repo\/"\]/);
  assert.match(narrowed, /"\/blog\/\*"/);
  assert.match(narrowed, /"\/badge\/\*"/);
  assert.match(narrowed, /preferStatic: true/);
  assert.throws(() => narrowPaths("export const config = { path: '/x' };"));
});

test("a render that fails is rendered again as unavailable", async () => {
  const context = { isPrerendered: false, locals: {}, url: at("/a/b/") };
  const error = console.error;
  console.error = () => {};
  try {
    const response = await onRequest(context, async () => {
      if (!context.locals.unrenderable) throw new TypeError("cannot draw this");
      return new Response("shell", { headers: KEPT });
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Retry-After"), "120");
    assert.equal(response.headers.get("Netlify-CDN-Cache-Control"), null);
    assert.equal(await response.text(), "shell");
  } finally {
    console.error = error;
  }
});
