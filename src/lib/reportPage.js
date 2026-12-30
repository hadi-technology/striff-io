/**
 * What the server answers at a report's address, /<owner>/<repo>, and how long the CDN keeps it.
 *
 * The published list is asked first, and kept for a few minutes, so an address with no page costs
 * striff-api nothing. A listed page is then read through its four views, which are what decide:
 * one taken down or made private answers 404 there and gets the generic shell.
 *
 * Four answers: the report; a redirect to the report's one address, from any other spelling; the
 * shell, where there is no page; and unavailable, where striff-api did not say (slow, down,
 * refusing, answering something else, or not configured). Unavailable is a 503 that asks a crawler
 * to come back, with the shell as its body, and it is not kept. The CDN goes on serving a stale
 * copy it holds when the render that would replace it answers 503. The shell names no repository.
 */
import {
  isReportAddress, listPages, readReport, relatedReports, reportUrlPath, sourceFromEnv,
} from "./staticReports.js";
import { SITE_ROUTES } from "./siteRoutes.js";

/** How long every read of one render may take together. */
export const DEADLINE_MS = 4000;

/** How long the published list is kept by a running function. */
export const LIST_TTL_MS = 5 * 60 * 1000;

/** How long the CDN serves an answer as fresh, and then while it renders the next, in seconds. */
export const FRESH_S = 600;
export const STALE_S = 300;

/**
 * An answer the CDN keeps, one for every query string: the HTML does not depend on the query, and
 * Netlify-Vary naming only a parameter nothing sends leaves them all out of the cache key.
 */
export const KEPT = {
  "Cache-Control": "public, max-age=0, must-revalidate",
  "Netlify-CDN-Cache-Control": `public, durable, max-age=${FRESH_S}, stale-while-revalidate=${STALE_S}`,
  "Netlify-Vary": "query=_",
};

/** A redirect carries the query it was asked with, so it is kept once for each query. */
const KEPT_PER_QUERY = {
  "Cache-Control": KEPT["Cache-Control"],
  "Netlify-CDN-Cache-Control": KEPT["Netlify-CDN-Cache-Control"],
};

export const UNAVAILABLE = {
  kind: "unavailable",
  status: 503,
  headers: { "Cache-Control": "no-store", "Retry-After": "120" },
};

const shell = () => ({ kind: "shell", headers: KEPT });

/**
 * @param {{ source: any, index?: any[], fetchImpl?: typeof fetch, now?: () => number,
 *           deadlineMs?: number, log?: Pick<Console, "warn"> }} options
 *        index: the build's report summaries, which the related links are picked from
 */
export function createReportPages({
  source, index = [], fetchImpl = fetch, now = Date.now, deadlineMs = DEADLINE_MS, log = console,
}) {
  let list = null;

  const keyOf = (owner, name) => `${owner}/${name}`.toLowerCase();

  /** The listed pages by lower-cased name. A list that cannot be refreshed is used as it was. */
  async function published(signal) {
    if (list && now() - list.atMs < LIST_TTL_MS) return list.keys;
    try {
      const entries = await listPages(source, fetchImpl, { signal });
      list = { atMs: now(), keys: new Set(entries.map((entry) => keyOf(entry?.repoOwner, entry?.repoName))) };
    } catch (failure) {
      log.warn(`[report page] the list of published pages could not be read (${failure.message})`);
      if (!list) throw failure;
    }
    return list.keys;
  }

  /**
   * @param {string} owner
   * @param {string} name
   * @param {URL} url the address asked for
   */
  return async function answer(owner, name, url) {
    // One of the site's own two-part addresses, asked in another spelling.
    if (SITE_ROUTES.has(String(owner).toLowerCase()) && url.pathname !== url.pathname.toLowerCase()) {
      return { kind: "redirect", location: url.pathname.toLowerCase() + url.search, headers: KEPT_PER_QUERY };
    }
    if (!isReportAddress(owner, name)) return shell();
    if (!source) return UNAVAILABLE;

    const signal = AbortSignal.timeout(deadlineMs);
    let keys;
    try {
      keys = await published(signal);
    } catch {
      return UNAVAILABLE;
    }
    if (!keys.has(keyOf(owner, name))) return shell();

    const outcome = await readReport(source, { repoOwner: owner, repoName: name }, fetchImpl, now(), { signal });
    if (!outcome.report) {
      if (!outcome.failed) return shell();
      log.warn(`[report page] ${owner}/${name} unavailable: ${outcome.skipped}`);
      return UNAVAILABLE;
    }
    const { report } = outcome;
    const path = reportUrlPath(report.page.repoOwner, report.page.repoName);
    if (url.pathname !== path) return { kind: "redirect", location: path + url.search, headers: KEPT_PER_QUERY };
    // Only reports still listed are linked: one taken down since the build drops out.
    const listed = index.filter((each) => keys.has(each.full.toLowerCase()));
    return { kind: "report", report, related: relatedReports(report, listed), headers: KEPT };
  };
}

let answerer = null;

/** The running server's answer, from its environment. */
export function reportPageAnswer(index, owner, name, url) {
  if (!answerer) answerer = createReportPages({ source: sourceFromEnv(), index });
  return answerer(owner, name, url);
}
