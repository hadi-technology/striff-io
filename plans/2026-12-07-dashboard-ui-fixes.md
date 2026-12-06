# Dashboard UI fixes: plan banner, Refresh links, reload keeps the view, after-install page

One PR, branch `dashboard-ui-fixes`. Four independent changes in the dashboard and the
post-install page. No backend changes.

Repo conventions that apply:
- Comments in this codebase explain *why*, in full sentences; match the surrounding style.
- No other tools, vendors or AI providers named in any copy.
- There is no TypeScript type-check (no tsconfig). Verification is `npm test` (node --test) and
  `npm run build`.
- Don't push, open a PR or merge: the branch stays local until the user approves.

---

## 1. "Activate private repos" banner: only where it applies

**Now:** `InstallationCard` (`src/components/Dashboard.tsx` ~line 1275) renders the
`dashboard-plan-notice` whenever `hasNoPlan && installTab !== "billing"`. That means it shows on
Metrics, Settings, and inside every open repository, including public ones.

**Change:** show it only when
- `installTab === "repos"` (the account's Repositories page), or
- a repository view is open (`installTab` is `"docs"` or `"checks"`), `openRepo` is set, and that
  repository is private (`repos.find(r => r.full_name === openRepo)?.private`).

`hasNoPlan` stays as it is (billing loaded, no subscription, at least one private repo).

**Copy:** keep the Repositories-page copy. On a private repository's view, the title reads
"Activate this private repo" and the sub-line and "View plans" button stay the same.

**Done when:** the banner is gone from Metrics, Settings, Billing and public-repo views, and shows
on Repositories and on a private repo's Docs & rules and Checks tabs, for an account with no plan.

---

## 2. "Press Refresh" becomes a working Refresh button

**Now:** three messages tell the reader to refresh, but as plain text:
- `src/components/ReadRepository.tsx` ~219: `Already done. Press Refresh to see it.` (EmailWhenDone)
- `src/components/ReadRepository.tsx` ~362: `Press Refresh to see what has been read since.`
- `src/components/DocsTab.tsx` ~3187: `…Their rules appear here as they are read; refresh to see them.`

**Change:**
- Add an optional `onRefresh?: () => void` prop to `ReadRepository` and pass it down to
  `EmailWhenDone`. DocsTab passes `onRefresh={() => reload()}`, the same function its own
  Refresh button calls (DocsTab ~2780).
- In each message, the word "Refresh" (or "refresh") is a `<button type="button">` styled as an
  inline text link (underline, inherits colour and font, no button chrome). It calls `onRefresh`
  and is disabled while a load is in flight (pass `busy`/`loading` through, as DocsTab already
  does for its own button). Suggested copy:
  - "Already done. **Refresh** to see it."
  - "**Refresh** to see what has been read since."
  - "…Their rules appear here as they are read. **Refresh** to see them."
- Where `onRefresh` isn't given (another caller, or a public page), keep the plain text.
- Add one small CSS class for the inline link button in `src/styles/global.css`, next to the
  `read-repo-note` rules. Include a focus-visible outline.

**Done when:** clicking each of the three Refresh links reloads the repository's documents and
rules, the same way the tab-row Refresh button does.

---

## 3. A reload keeps the same repository and the same tab

**Root cause:** the dashboard's state (`openRepo`, `section`) is mostly not in the address:
- Opening a repository from Repositories (`onOpenRepo`) or the crumb (`onRepo`) never writes
  `?repo=`. DocsTab writes it only when a document is opened (`syncAddress(path)`). Its
  `addressRepoSeen` ref deliberately skips the first run.
- Switching to the Checks tab unmounts DocsTab, and its cleanup (DocsTab ~1088) **removes `repo`**.
  ChecksTab writes nothing.
- Account sections other than Settings (Metrics, Billing) are never in the address, and
  `sectionFromAddress` returns null for them.

So a reload on Docs & rules with no document open, or anywhere on Checks, falls back to the
account's Repositories page.

**Change: the Dashboard owns `repo`, `tab` and `section` in the address. DocsTab owns only `doc`
and `rule`.**

Address format, always with `history.replaceState` (as the code does today; don't add history
entries), keeping every other param and the hash (`#badge`):

| View | Address |
|---|---|
| Repositories (default) | `/dashboard` (no `section`) |
| Metrics / Billing / Settings | `/dashboard?section=metrics` / `billing` / `settings` |
| Repo → Docs & rules | `/dashboard?repo=owner/name` (+ `doc`, `rule` from DocsTab) |
| Repo → Checks | `/dashboard?repo=owner/name&tab=checks` |

Steps:
1. **Pure helper** in `src/lib/dashboardDeepLink.js`:
   `dashboardViewHref(href, { repo, section })` returns path + search + hash.
   - If `repo` is set and `section` is `docs` or `checks`, set `repo`. Set `tab=checks` for Checks,
     delete `tab` for Docs. Delete `section`. Leave `doc`/`rule` alone.
   - Otherwise (an account section): delete `repo`, `doc`, `rule` and `tab`. Set `section` to the
     section, or delete it for `repos`.
   - Keep everything else (`plan`, `installation_id`, hash).
   Unit-test it in `tests/dashboard-deep-link.test.js`.
2. **Read it back:** extend `sectionFromAddress` / `resolveSection` in `src/lib/checkSettings.js`
   so `?section=metrics|billing|repos` (and `#metrics`, `#billing`) resolve to that section when no
   repo is linked. Existing behaviour stays: `notifications` → settings focus, `tab=checks` wins,
   repo links default to docs. Update `tests/check-settings.test.js`: line ~242 currently asserts
   `?section=billing` → null, which is now intentionally different. Update the JSDoc return type.
   Also check that `init()` in Dashboard applies the resolved section for these (it calls
   `setSection(resolvedSection)` when `!linkedRepo`, which should just work once the resolver
   returns them).
3. **Write it:** in `Dashboard`, add a `useEffect` on `[loading, openRepo, section]` that, once
   `!loading`, calls
   `history.replaceState(history.state, "", dashboardViewHref(location.href, { repo: openRepo, section }))`
   in a try/catch, the way DocsTab's `syncAddress` does. It must not run while `loading`, because
   `init()` still has to read `plan`, `installation_id`, `repo` and `section` from the address. Skip
   it when the computed href equals the current one.
4. **DocsTab cleanup:** in the unmount cleanup (~1088), for `addressLink === "dashboard"` remove
   only `doc` and `rule`, not `repo`. Update the comment above it. Leaving the repository (Home,
   account switch) now clears `repo` through the Dashboard effect. React runs unmounted children's
   effect cleanups before the parent's new effects in the same commit, so the order is safe.
5. **Sign-in round trip:** an unauthenticated reload already stores `repo`/`doc`/`rule`/`section`
   in sessionStorage (`PENDING_*`). Check that a Checks-tab reload while signed out comes back to
   Checks. Account sections don't need the round trip: `resolveSection` reads them straight from
   the address, which survives the redirect only if auth-callback returns to the same URL. If it
   returns bare `/dashboard`, landing on Repositories is acceptable there.

**Done when (check each manually or with a unit test):**
- Open a repo from Repositories → address has `?repo=`; reload → same repo, Docs & rules.
- Switch to Checks → `&tab=checks`; reload → same repo, Checks.
- Open a document → `&doc=`; reload → same doc (no regression).
- Go up to the account (Home or account name) → `repo`, `doc`, `rule`, `tab` gone.
- Metrics / Billing / Settings → reload stays on that section.
- `?plan=…&installation_id=…` checkout links and `#badge` still work.
- `npm test` passes.

---

## 4. After installing: send people to their dashboard

**Now:** GitHub redirects to the App's Setup URL after an install. The site has `/installed`
(`src/pages/installed.astro`): a success heading, the badge, then a plan picker, with "Go to your
dashboard" as the last thing on the page and pointing at bare `/dashboard/`, which may show a
different account. (The striff-api property `striff.gh-app.setup-url` is not used anywhere. The
real Setup URL is set in the GitHub App's settings on github.com, and the user has to check it:
see the bottom of this section.)

**Change:**
1. **`/installed`, `setup_action=install`:** directly under the heading and lede, a prominent
   primary button **"Open your dashboard"** linking to `/dashboard?installation_id=<id>` (bare
   `/dashboard/` when there's no id). Add a one-line hint beside or under it: "Your repositories,
   their documented rules and every check live there." The badge block and plan picker stay below,
   as optional next steps. Retitle the amber box "Using private repositories? Choose a plan" so it
   reads as optional. Remove the old bottom "Go to your dashboard" link (keep "See all plans").
2. **`setup_action=update`:** same "Open your dashboard" button. The plan prompt is removed, as
   today.
3. **`setup_action=request`:** keep today's copy. The dashboard button stays (the requester can
   still use the dashboard for their other accounts).
4. **Dashboard reads `installation_id` alone:** in `init()`, when `installation_id` is present
   *without* `plan` and matches an installation in `withRepos`, `setAccountId` to it (this
   overrides the remembered account), then strip `installation_id` from the address with
   `replaceState`. Existing `plan` + `installation_id` handling is unchanged.
5. Analytics capture and the `install-arrival` beacon on `/installed` stay exactly as they are.

**Manual step for the user (can't be done from code):** in the GitHub App settings (Settings →
Developer settings → GitHub Apps → striffs → General → "Post installation"), confirm that:
- **Setup URL** = `https://striff.io/installed`
- **Redirect on update** is ticked, so changing repository selection also lands there.

If the Setup URL is blank, GitHub leaves people on its own installation page, which matches what
the user describes.

**Done when:** `/installed?installation_id=123&setup_action=install` shows "Open your dashboard"
first, and it opens the dashboard on account 123. The `request` and `update` variants render
without errors.

---

## Verification for the whole PR
- `npm test`: all pass, including new and updated tests.
- `npm run build`: succeeds.
- If a dev server is available (`npm run dev`), smoke-check `/installed?installation_id=1&setup_action=install`
  renders. The dashboard needs a signed-in session, so cover its address behaviour with the
  pure-function tests above and careful reading of the effects.
- One commit per numbered change (4 commits), clear messages, ending with the
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` line. Don't push.
