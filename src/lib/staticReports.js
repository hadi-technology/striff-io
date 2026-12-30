/**
 * What a public report is, read from striff-api: which pages there are, what each one shows, and
 * the head and tallies drawn from it.
 *
 * Which pages there are is striff-api's answer: the published pages that are up. Each is read
 * through exactly the views the live page reads (the page summary, the catalogue, the rules and the
 * names out of date), at the same API paths the site's proxy forwards to, so a server-rendered page
 * shows nothing the live one would not.
 *
 * Two readers use this. The build reads every report, for the sitemap, the reports index and the
 * links between reports; what it cannot read it leaves out, and nothing here fails the build. A
 * report's own page reads its one report when it is rendered (lib/reportPage.js).
 *
 * Sources, from the environment:
 * - STRIFF_SERVER_KEY (and STRIFF_API_BASE_URL): striff-api directly, the way the proxy reads it.
 * - otherwise STRIFF_REPORTS_PROXY (a site such as https://striff.io) with STRIFF_REPORTS_LIST
 *   (owner/repo,owner/repo): read through that site's public proxy, for a local run without
 *   the key. The proxy has no list, so the list is given.
 * - STRIFF_STATIC_REPORTS=0 reads none.
 */
import { apiPathFor } from "../../netlify/functions/public-repo-proxy.js";
import { SITE_ROUTES } from "./siteRoutes.js";
import { standing } from "./standing.js";

export const SITE = "https://striff.io";

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The views a report page is built from, as the proxy names them, keyed as a report holds them. */
const VIEWS = { page: "page", catalog: "catalog", rules: "rules", staleNames: "type-findings" };

const REQUEST_TIMEOUT_MS = 30000;

/**
 * A report's address on the site: the lower-cased path, where other spellings are redirected, so
 * every link to a report, like its canonical, names this form.
 */
export function reportUrlPath(owner, name) {
  return `/${owner.toLowerCase()}/${name.toLowerCase()}/`;
}

/** Whether an address segment pair could be a repository's page rather than one of the site's. */
export function isReportAddress(owner, name) {
  return typeof owner === "string" && typeof name === "string"
    && OWNER.test(owner) && NAME.test(name) && name !== "." && name !== ".."
    && !SITE_ROUTES.has(owner.toLowerCase());
}

/**
 * Where reports are read from, or null where none are read.
 *
 * @param {Record<string, string | undefined>} env
 */
export function sourceFromEnv(env = process.env) {
  if (env.STRIFF_STATIC_REPORTS === "0" || env.STRIFF_STATIC_REPORTS === "false") return null;
  if (env.STRIFF_SERVER_KEY) {
    return { kind: "api", base: (env.STRIFF_API_BASE_URL || "https://api.striff.io").replace(/\/+$/, ""), key: env.STRIFF_SERVER_KEY };
  }
  if (env.STRIFF_REPORTS_PROXY && env.STRIFF_REPORTS_LIST) {
    const list = env.STRIFF_REPORTS_LIST.split(",").map((each) => each.trim()).filter(Boolean)
      .map((each) => {
        const [repoOwner, repoName] = each.split("/");
        return { repoOwner, repoName };
      });
    return { kind: "proxy", base: env.STRIFF_REPORTS_PROXY.replace(/\/+$/, ""), list };
  }
  return null;
}

/** The URL and headers of one view's read. */
export function viewRequest(source, owner, name, view) {
  if (source.kind === "api") {
    return {
      url: source.base + apiPathFor({ owner, repo: name, view }),
      headers: { "X-Server-Key": source.key, Accept: "application/json" },
    };
  }
  const query = new URLSearchParams({ owner, repo: name, view });
  return {
    url: `${source.base}/.netlify/functions/public-repo-proxy?${query.toString()}`,
    headers: { Accept: "application/json" },
  };
}

export class ReadFailed extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * One JSON read, tried twice where the failure could pass: a network error, a timeout, a 5xx.
 * A caller with a deadline of its own gives its signal, and is answered by one try.
 */
export async function readJson(fetchImpl, url, headers, { retryDelayMs = 1000, signal } = {}) {
  let last;
  const attempts = signal ? 1 : 2;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, { headers, signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.ok) return await res.json();
      last = new ReadFailed(`HTTP ${res.status}`, res.status);
      // A refusal is an answer; asking again would get the same one.
      if (res.status < 500) throw last;
    } catch (failure) {
      if (failure instanceof ReadFailed && failure.status > 0 && failure.status < 500) throw failure;
      last = failure instanceof ReadFailed ? failure : new ReadFailed(String(failure?.message || failure), 0);
    }
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  throw last;
}

/** The published pages that are up, as striff-api lists them. */
export async function listPages(source, fetchImpl, options) {
  if (source.kind === "proxy") return source.list;
  const answer = await readJson(fetchImpl, `${source.base}/api/v1/public-repos/published`,
    { "X-Server-Key": source.key, Accept: "application/json" }, options);
  if (!Array.isArray(answer?.pages)) throw new ReadFailed("the list has no pages", 0);
  return answer.pages;
}

/** Whether the four answers have the shape the page reads; a page built from less is not built. */
function wellFormed(report) {
  return typeof report.page?.repoOwner === "string" && typeof report.page?.repoName === "string"
    && Array.isArray(report.catalog?.documents) && report.catalog?.summary != null
    && Array.isArray(report.rules?.documents)
    && Array.isArray(report.staleNames?.findings);
}

/**
 * One page's four views, or a reason there is no page. `failed` marks a reason that is not an
 * answer: striff-api did not say whether there is a page.
 *
 * @returns {Promise<{ report?: any, skipped?: string, failed?: boolean }>}
 */
export async function readReport(source, entry, fetchImpl, builtAtMs, options) {
  const owner = entry.repoOwner;
  const name = entry.repoName;
  const report = { builtAtMs };
  const read = async ([key, view]) => {
    const { url, headers } = viewRequest(source, owner, name, view);
    report[key] = await readJson(fetchImpl, url, headers, options);
  };
  try {
    // The summary first: a page striff-api has none for answers 404 here, and nothing else is read.
    const [summary, ...rest] = Object.entries(VIEWS);
    await read(summary);
    await Promise.all(rest.map(read));
  } catch (failure) {
    if (failure instanceof ReadFailed && failure.status === 404) return { skipped: "no public page" };
    return { skipped: `could not be read (${failure.message})`, failed: true };
  }
  if (!wellFormed(report)) return { skipped: "an answer was not the shape the page reads", failed: true };
  if (!isReportAddress(report.page.repoOwner, report.page.repoName)) return { skipped: "not an address the site serves", failed: true };
  return { report };
}

/**
 * Reads every report the build can. Never throws: what cannot be read is skipped and said.
 *
 * @param {{ source: any, fetchImpl?: typeof fetch, log?: Pick<Console, "info" | "warn">,
 *           concurrency?: number, now?: number, retryDelayMs?: number }} options
 * @returns {Promise<{ reports: any[], skipped: { repo: string, reason: string }[] }>}
 */
export async function loadReports({ source, fetchImpl = fetch, log = console, concurrency = 3, now = Date.now(), retryDelayMs = 1000 }) {
  if (!source) {
    log.info("[static reports] no STRIFF_SERVER_KEY (or STRIFF_REPORTS_PROXY with STRIFF_REPORTS_LIST): the build knows of no report");
    return { reports: [], skipped: [] };
  }
  let entries;
  try {
    entries = await listPages(source, fetchImpl, { retryDelayMs });
  } catch (failure) {
    log.warn(`[static reports] the list of published pages could not be read (${failure.message}): the build knows of no report`);
    return { reports: [], skipped: [] };
  }
  const seen = new Set();
  const wanted = entries.filter((entry) => {
    if (!isReportAddress(entry?.repoOwner, entry?.repoName)) return false;
    const key = `${entry.repoOwner}/${entry.repoName}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const reports = [];
  const skipped = [];
  let next = 0;
  async function worker() {
    while (next < wanted.length) {
      const entry = wanted[next++];
      const outcome = await readReport(source, entry, fetchImpl, now, { retryDelayMs });
      if (outcome.report) reports.push(outcome.report);
      else skipped.push({ repo: `${entry.repoOwner}/${entry.repoName}`, reason: outcome.skipped });
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  reports.sort((a, b) => `${a.page.repoOwner}/${a.page.repoName}`.localeCompare(`${b.page.repoOwner}/${b.page.repoName}`));
  for (const each of skipped) log.warn(`[static reports] ${each.repo} left out of the build's list: ${each.reason}`);
  log.info(`[static reports] ${reports.length} read, ${skipped.length} left out`);
  return { reports, skipped };
}

/**
 * What a list of reports shows of one: its name, address and tallies, and whether a search can
 * land on it.
 */
export function summarize(report) {
  const { repoOwner, repoName } = report.page;
  const head = reportHead(report);
  return {
    full: `${repoOwner}/${repoName}`,
    path: reportUrlPath(repoOwner, repoName),
    indexable: head.indexable,
    facts: head.facts,
  };
}

let once = null;

/** This build's report summaries, read once however many ask. */
export function reportSummaries() {
  if (!once) once = loadReports({ source: sourceFromEnv() }).then((loaded) => loaded.reports.flatMap((report) => {
    try {
      return [summarize(report)];
    } catch (failure) {
      console.warn(`[static reports] ${report.page.repoOwner}/${report.page.repoName} left out of the build's list:`, failure);
      return [];
    }
  }));
  return once;
}

/** When the page was last refreshed: its last finished reading, else when it was published. */
export function refreshedAtMs(report) {
  const reading = report.page.reading;
  if (reading && reading.finishedAtMs > 0) return reading.finishedAtMs;
  return report.page.publishedAtMs || report.catalog.lastScanMs || null;
}

/**
 * The counts the page's head shows, worked out the way the page works them out: rules nothing
 * could decide are not counted, and names out of date count only once a reading has looked, and
 * only in documents the page lists.
 */
export function reportFacts(report) {
  const { catalog, rules, staleNames } = report;
  const rows = rules.documents.flatMap((group) => group.rules || []).filter((rule) => standing(rule) !== "unclear");
  const listed = new Set(catalog.documents.map((doc) => doc.path));
  const names = staleNames.lastSeenMs != null
    ? staleNames.findings.filter((finding) => listed.has(finding.docPath)).length
    : 0;
  return {
    documents: catalog.documents.length,
    read: catalog.summary.read || 0,
    rules: rows.length,
    holds: rows.filter((row) => standing(row) === "holds").length,
    broken: rows.filter((row) => standing(row) === "broken").length,
    unchecked: rows.filter((row) => standing(row) === "unchecked").length,
    names,
    namesTruncated: !!staleNames.truncated && names > 0,
    refreshedAtMs: refreshedAtMs(report),
  };
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A day as the page's head writes it, in en-US and UTC so every build writes it alike. */
export function headDay(ms) {
  return new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

/** A JSON document that is safe inside a script element. */
export function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(new RegExp("\\u2028", "g"), "\\u2028")
    .replace(new RegExp("\\u2029", "g"), "\\u2029");
}

/**
 * The page's head: title, description, canonical address, robots and structured data.
 *
 * A page with no decided rule and no name out of date has nothing a search should land on, so it is
 * built (for a reader without script) but not indexed. Nothing here says the repository installed
 * Striff: the page is a report about it.
 */
export function reportHead(report, site = SITE) {
  const owner = report.page.repoOwner;
  const name = report.page.repoName;
  const full = `${owner}/${name}`;
  const facts = reportFacts(report);
  // The canonical address, the sitemap and og:url name the address a crawler ends up on.
  const canonical = `${site}${reportUrlPath(owner, name)}`;
  const day = facts.refreshedAtMs ? headDay(facts.refreshedAtMs) : null;

  // The title leads with what a search for the repository's architecture types: its name and
  // "architecture docs". The description stays under what a results page shows, about 160 characters.
  const namesCount = `${facts.names}${facts.namesTruncated ? "+" : ""}`;
  const namesWord = facts.names === 1 && !facts.namesTruncated ? "stale name" : "stale names";
  let headline;
  let description;
  if (facts.rules > 0) {
    headline = `${full} architecture docs: ${plural(facts.rules, "rule")} checked${facts.broken > 0 ? `, ${facts.broken} broken` : ""}`;
    const parts = [`${facts.holds} ${facts.holds === 1 ? "holds" : "hold"}`, `${facts.broken} broken`];
    if (facts.unchecked > 0) parts.push(`${facts.unchecked} not checked yet`);
    if (facts.names > 0) parts.push(`${namesCount} ${namesWord}`);
    description = `The architecture docs in ${full}, checked against its code: ${plural(facts.rules, "rule")} from ${plural(facts.read, "doc")}, ${parts.join(", ")}.`;
  } else if (facts.names > 0) {
    headline = `${full} architecture docs: ${namesCount} ${namesWord}`;
    description = `The architecture docs in ${full}, checked against its code: ${plural(facts.read, "doc")} read, ${namesCount} ${namesWord} the code no longer has.`;
  } else {
    headline = `${full} architecture docs report`;
    description = `Striff reads the docs in ${full}, turns the sentences that make claims about the code into rules, and checks them against the code.`;
  }
  description = [description, day ? `Last read ${day}.` : ""].filter(Boolean).join(" ");

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: headline,
    description,
    url: canonical,
    inLanguage: "en",
    ...(facts.refreshedAtMs ? { dateModified: new Date(facts.refreshedAtMs).toISOString() } : {}),
    isPartOf: { "@type": "WebSite", name: "Striff", url: `${site}/` },
    publisher: { "@type": "Organization", name: "Striff", url: `${site}/` },
    about: { "@type": "SoftwareSourceCode", name: full, codeRepository: `https://github.com/${owner}/${name}` },
  };

  return {
    title: `${headline} | Striff`,
    ogTitle: headline,
    description,
    canonical,
    robots: facts.rules > 0 || facts.names > 0 ? "index,follow" : "noindex,nofollow",
    indexable: facts.rules > 0 || facts.names > 0,
    jsonLd: scriptJson(jsonLd),
    facts,
  };
}

/**
 * Other reports to link from one report: the same owner's first, then the reports that follow it
 * alphabetically, wrapping round. Stable, never the report itself, and only reports a search can
 * land on.
 *
 * @param {{ page: { repoOwner: string, repoName: string } }} report
 * @param {ReturnType<typeof summarize>[]} summaries
 * @param {number} [count]
 */
export function relatedReports(report, summaries, count = 6) {
  const keyOf = (each) => each.full.toLowerCase();
  const self = `${report.page.repoOwner}/${report.page.repoName}`.toLowerCase();
  const owner = `${report.page.repoOwner.toLowerCase()}/`;
  const others = summaries
    .filter((each) => keyOf(each) !== self && each.indexable)
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const sameOwner = others.filter((each) => keyOf(each).startsWith(owner));
  const after = others.filter((each) => keyOf(each) > self && !keyOf(each).startsWith(owner));
  const before = others.filter((each) => keyOf(each) < self && !keyOf(each).startsWith(owner));
  return [...sameOwner, ...after, ...before].slice(0, count);
}
