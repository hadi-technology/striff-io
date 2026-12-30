import { useEffect, useRef, useState } from "react";
import DocsTab, { type DocsSource } from "./DocsTab";
import ChecksTab from "./ChecksTab";
import BadgePanel from "./BadgePanel";
import { AUTOMATIC_READING } from "./ReadRepository";
import { isRootReadme } from "../lib/badgeSnippets.js";
import { freezeClock, thawClock } from "../lib/renderClock.js";
import { SITE_ROUTES } from "../lib/siteRoutes.js";

/**
 * A public repository's page: the dashboard's documents and checks views, read-only, for anyone.
 *
 * The repository comes from the address, the way GitHub's own does: striff.io/<owner>/<repo>.
 * Whether there is a page is striff-api's decision, and a repository without one -- private,
 * missing, or public and never analysed -- is answered the same way, so this page cannot be used
 * to find out which private repositories exist.
 *
 * A page the repository's maintainers did not set up is a snapshot, dated as one, offers them the
 * install, and shows only
 * what the repository's documents claim and whether the code holds it: the pull requests on it
 * were chosen by whoever analysed them, not by the repository, so they are no history of it.
 * A repository that installed Striff has every pull request checked, and its page lists them.
 * Nothing on either can be changed, and a finding that a person has not yet checked is left out,
 * never shown as a rule that holds.
 *
 * A published page is also rendered on the server with what these reads answered then (`initial`),
 * so its content is in the HTML for a reader or a search engine without script. It renders that at
 * once, exactly as the server did, and then reads the page again as any visit does: a page that is
 * gone by then is shown as gone, and one that cannot be reached keeps what was rendered.
 */

const INSTALL_URL = "https://github.com/apps/striffs/installations/new";

/**
 * The install link on a report page. GitHub hands `state` back to the setup page after the
 * install, so an install that began on a report page can be counted there. The click is also
 * recorded here, since a visitor may leave GitHub without installing.
 */
function installLinkFor(repo?: string) {
  const state = repo ? `report_card:${repo}` : "report_card";
  return `${INSTALL_URL}?state=${encodeURIComponent(state)}`;
}

function recordInstallClick(repo?: string) {
  const posthog = (window as unknown as { posthog?: { capture: (e: string, p: object) => void } }).posthog;
  posthog?.capture("install_clicked", { source: "report_card", repo: repo ?? null });
}

/** First path segments that are this site's own pages, never a repository's owner. */
// The post that explains what a report is: a visitor who lands here from a link in a pull
// request or an email has not met Striff before.
const EXPLAINER_POST = "/blog/design-docs-are-enforceable-now/";

function recordExplainerClick(repo: string) {
  const posthog = (window as unknown as { posthog?: { capture: (e: string, p: object) => void } }).posthog;
  posthog?.capture("explainer_clicked", { source: "report_card", repo });
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

type View = "docs" | "checks";

interface Reading {
  state: string | null;
  /** Who asked for it; AUTOMATIC_READING where Striff started it because the page was viewed. */
  askedBy?: string | null;
  finishedAtMs: number;
  docsTotal: number;
  docsDone: number;
}

interface PageSummary {
  repoOwner: string;
  repoName: string;
  claimed: boolean;
  publishedAtMs: number | null;
  reading: Reading | null;
  /** What decides which badge variants the page's maintainers are offered. */
  badge?: { heldRules: number; agentDocs: boolean } | null;
}

type Loaded =
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "error" }
  | { kind: "page"; page: PageSummary };

/** The owner and name the address names, or null where it names no repository. */
function repoFromPath(pathname: string): { owner: string; name: string } | null {
  const parts = pathname.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  });
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (SITE_ROUTES.has(owner.toLowerCase())) return null;
  if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") return null;
  return { owner, name };
}

function proxy(owner: string, name: string, view: string, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({ owner, repo: name, view, ...extra });
  return `/.netlify/functions/public-repo-proxy?${query.toString()}`;
}

/** What a signed-in reader who may push to the repository needs to offer them its badge. */
interface Maintainer {
  branch: string;
  readmePath: string | null;
}

/**
 * Whether the signed-in reader, if any, may change this repository, asked of GitHub with their
 * own token. Null for a visitor, for a reader who may not, and wherever GitHub would not say: the
 * snippet is an offer to whoever keeps the README, and nobody else is shown it.
 */
async function maintainerOf(owner: string, name: string): Promise<Maintainer | null> {
  try {
    const status = await fetch("/.netlify/functions/auth-status").then((res) => res.json());
    if (!status?.authenticated) return null;
    const res = await fetch(`/.netlify/functions/github-proxy?path=${encodeURIComponent(`/repos/${owner}/${name}`)}`);
    if (!res.ok) return null;
    const repo = await res.json();
    const may = repo?.permissions && (repo.permissions.admin || repo.permissions.maintain || repo.permissions.push);
    if (!may) return null;
    let readmePath: string | null = null;
    try {
      const catalog = await fetch(proxy(owner, name, "catalog")).then((r) => (r.ok ? r.json() : null));
      readmePath = (catalog?.documents || []).map((doc: { path: string }) => doc.path).find(isRootReadme) ?? null;
    } catch {
      // Without the catalogue the link starts a README, which GitHub turns into editing one if
      // the repository has it.
    }
    return { branch: repo.default_branch || "main", readmePath };
  } catch {
    return null;
  }
}

function viewFromHash(): View {
  return window.location.hash.replace(/^#/, "") === "checks" ? "checks" : "docs";
}

/** What a page was rendered with: the four reads the live page makes, and when they were made. */
export interface BuiltReport {
  page: PageSummary;
  catalog: unknown;
  rules: unknown;
  staleNames: unknown;
  builtAtMs: number;
}

export default function PublicRepo({ initial }: { initial?: BuiltReport }) {
  const [target, setTarget] = useState<{ owner: string; name: string } | null | undefined>(undefined);
  const [loaded, setLoaded] = useState<Loaded>(
    initial ? { kind: "page", page: initial.page } : { kind: "loading" }
  );
  const [view, setView] = useState<View>("docs");
  const [maintainer, setMaintainer] = useState<Maintainer | null>(null);
  // Until the server's markup is hydrated, dates and "now" are the server's: see renderClock.
  const [hydrated, setHydrated] = useState(!initial);
  const built = useRef(initial);
  if (initial && !hydrated) freezeClock(initial.builtAtMs);

  useEffect(() => {
    if (!initial) return;
    thawClock();
    setHydrated(true);
  }, []);

  useEffect(() => {
    setTarget(repoFromPath(window.location.pathname));
    setView(viewFromHash());
    const onHash = () => setView(viewFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (target === undefined) return;
    if (target === null) {
      setLoaded({ kind: "none" });
      return;
    }
    let current = true;
    fetch(proxy(target.owner, target.name, "page"))
      .then(async (res) => {
        if (!current) return;
        if (res.status === 404) {
          setLoaded({ kind: "none" });
          return;
        }
        if (!res.ok) {
          // A server-rendered page stays as rendered rather than giving way to an error.
          if (!built.current) setLoaded({ kind: "error" });
          return;
        }
        const page: PageSummary = await res.json();
        setLoaded({ kind: "page", page });
        // A server-rendered page's title was written for it, and is kept.
        if (!built.current) document.title = `${page.repoOwner}/${page.repoName} | Striff`;
        maintainerOf(page.repoOwner, page.repoName).then((found) => current && setMaintainer(found));
      })
      .catch(() => current && !built.current && setLoaded({ kind: "error" }));
    return () => {
      current = false;
    };
  }, [target]);

  const show = (v: View) => {
    setView(v);
    window.history.replaceState(null, "", `${window.location.pathname}${v === "docs" ? "" : `#${v}`}`);
  };

  if (loaded.kind === "loading") {
    return <p className="dashboard-metric-caption">Loading…</p>;
  }

  if (loaded.kind === "error") {
    return (
      <div className="dashboard-empty">
        <p className="text-slate-600">Striff couldn't be reached just now. Try again in a moment.</p>
      </div>
    );
  }

  if (loaded.kind === "none") {
    const named = target ? `${target.owner}/${target.name}` : null;
    return (
      <div className="demo-cta">
        <div>
          <p className="demo-cta-title">
            {named ? <>Striff hasn't analyzed <code className="github-inline-code">{named}</code>.</> : "There's no page here."}
          </p>
          <p className="demo-cta-sub">
            Striff reads the documents in a repository, turns the sentences that make claims about
            the code into rules, and checks every pull request against them. Install it on your
            repository and its page fills in from the next pull request.
          </p>
        </div>
        <div className="demo-cta-actions">
          <a className="btn-primary" href={installLinkFor()} onClick={() => recordInstallClick()}
             target="_blank" rel="noopener noreferrer">
            Install the GitHub App
          </a>
          <a className="btn-secondary" href="/dashboard/">Sign in</a>
          <a className="btn-secondary" href="/demo/">See an example</a>
        </div>
      </div>
    );
  }

  const { page } = loaded;
  const fullName = `${page.repoOwner}/${page.repoName}`;
  const views: View[] = page.claimed ? ["docs", "checks"] : ["docs"];
  const shown: View = views.includes(view) ? view : "docs";
  const reading = page.reading;
  // A reading Striff started by itself because the page was viewed is never reported.
  const readingNow = reading && reading.askedBy !== AUTOMATIC_READING
    && (reading.state === "queued" || reading.state === "running");
  const docsSource: DocsSource = {
    // The repository's own badge, as its README would show it. Same-origin and marked a preview,
    // so showing it here is never counted as a README carrying it.
    badgeUrl: `/badge/${encodeURIComponent(page.repoOwner)}/${encodeURIComponent(page.repoName)}.svg?preview=1`,
    action: page.claimed ? undefined : (
      <div className="public-repo-install">
        <a className="btn-primary" href={installLinkFor(fullName)} onClick={() => recordInstallClick(fullName)}
           target="_blank" rel="noopener noreferrer">
          Is this yours? Install to manage it
        </a>
        <p className="public-repo-snapshot">Once installed, Striff checks every pull request.</p>
      </div>
    ),
    lede: (
      <>
        This is a public, read-only report. Striff reads this repository's docs, turns each
        sentence that makes a claim about the code into a rule, and checks the rule against the
        code on the default branch.{" "}
        <a href={EXPLAINER_POST} onClick={() => recordExplainerClick(fullName)}>
          How this works
        </a>
      </>
    ),
    url: (docsView, path, version) => docsView === "doc-text"
      ? proxy(page.repoOwner, page.repoName, "doc-text", { path: path ?? "", ...(version ? { version } : {}) })
      : path != null
      ? proxy(page.repoOwner, page.repoName, "doc", { path })
      : proxy(page.repoOwner, page.repoName, docsView === "" ? "catalog" : docsView),
  };

  return (
    <div className="public-repo">
      {readingNow && (
        <p className="public-repo-withheld">
          Striff is reading this repository's documents
          {reading && reading.docsTotal > 0 ? ` (${reading.docsDone} of ${reading.docsTotal})` : ""}.
          Their rules appear here as they are read.
        </p>
      )}

      {maintainer && (
        <BadgePanel
          owner={page.repoOwner}
          name={page.repoName}
          branch={maintainer.branch}
          readmePath={maintainer.readmePath}
          installed={page.claimed}
          heldRules={page.badge?.heldRules ?? null}
          agentDocs={!!page.badge?.agentDocs}
          heading="Add this badge to your README"
        />
      )}

      <div className="demo">
        {/* Only a claimed page has more than one view to pick between. */}
        {page.claimed && (
          <div className="demo-bar">
            <div className="demo-tabs" role="tablist" aria-label="Repository views">
              {views.map((v) => (
                <button
                  key={v}
                  type="button"
                  role="tab"
                  aria-selected={shown === v}
                  className={`demo-tab${shown === v ? " is-on" : ""}`}
                  onClick={() => show(v)}
                >
                  {v === "docs" ? "Docs & rules" : "Checks"}
                </button>
              ))}
            </div>
            <p className="demo-note">
              <span className="demo-chip">Public</span>
              Read-only. Nothing here can be changed.
            </p>
          </div>
        )}
        <div className="demo-stage">
          {shown === "docs" && (
            <DocsTab
              installationId={0}
              repos={[{ full_name: fullName }]}
              openRepo={fullName}
              addressLink="public"
              source={docsSource}
              withUnclear={false}
              initial={built.current && {
                catalog: built.current.catalog,
                rules: built.current.rules,
                staleNames: built.current.staleNames,
              }}
            />
          )}
          {shown === "checks" && (
            <ChecksTab
              installationId={0}
              repo={fullName}
              source={(at) => proxy(page.repoOwner, page.repoName, "checks", { page: String(at) })}
            />
          )}
        </div>
      </div>
    </div>
  );
}
