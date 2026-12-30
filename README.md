# Striff.io

[![Netlify Status](https://api.netlify.com/api/v1/badges/a460ac24-018e-4070-bd69-d1f7b03d88fb/deploy-status)](https://app.netlify.com/projects/striff-io/deploys)

Marketing + reference site for Striff diagrams.

## Getting started

```bash
npm install
npm run dev
```

Open http://127.0.0.1:4321

## Build

```bash
npm run build
```

`dist/` holds every page but the report pages, which need the server the Netlify adapter builds
under `.netlify/`. To run both as Netlify does, use `netlify serve` (Netlify CLI).

## Deployment

Configured for Netlify via `netlify.toml`. A merge to `main` does not deploy: production deploys
once a day, at 00:00 UTC, when `netlify/functions/daily-deploy.js` posts to the site's build hook,
and `netlify.toml`'s `ignore` cancels every other production build. To deploy at once, post to
the same hook (Netlify lists it under Build & deploy → Build hooks):

```bash
curl -X POST -d '{}' "$STRIFF_SITE_BUILD_HOOK_URL?trigger_title=manual+deploy"
```

Pull requests still get deploy previews. Set environment variables in Netlify:
- `PUBLIC_POSTHOG_PROJECT_TOKEN`
- `PUBLIC_POSTHOG_HOST`

### Public report pages

Every published public report (`striff.io/<owner>/<repo>`) is rendered on the server when it is
asked for, with its content in the HTML, from the same reads the live page makes
(`src/lib/reportPage.js`). Any other repository address gets the generic shell, never indexed.
Where striff-api did not say which it is (slow, down, refusing, malformed, or not configured) the
answer is a 503 with `Retry-After`, the shell as its body and nothing telling a crawler to drop the
address.

The CDN keeps each answer for every query string: fresh for 10 minutes, then served once more for
up to 5 minutes while the next is rendered. So a changed, published or taken-down report shows
within about 15 minutes, with no deploy (a newly published one can take 5 more, the time a running
function keeps the published list). A 503 is not kept, and a page the CDN still holds goes on being
served through one for the rest of those 15 minutes. A deploy empties the cache.

The sitemap, the reports index, the related links under a report and the home page's tallies are
read when the site is built, so they are as old as the last deploy. A related link to a report no
longer published is left out when a page is rendered.

- `STRIFF_SERVER_KEY` (and `STRIFF_API_BASE_URL` if not `https://api.striff.io`): its scope must
  include **Functions**, to render reports, and **Builds**, to list them.
- `STRIFF_SITE_BUILD_HOOK_URL` (Functions scope): the site's build hook, which the daily deploy
  (`netlify/functions/daily-deploy.js`) posts to. Without it production never deploys.
- `STRIFF_STATIC_REPORTS=0` reads no reports: every repository address answers 503.

A local run without the key can read through the live site's public proxy instead:

```bash
STRIFF_REPORTS_PROXY=https://striff.io STRIFF_REPORTS_LIST=yegor256/takes,objectionary/eo npm run build
```
