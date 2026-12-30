/**
 * The build's side of the report pages.
 *
 * It provides `virtual:report-index`, the summaries of every report the build could read, to the
 * sitemap, the reports index and the report pages' related links.
 *
 * It also narrows the function the Netlify adapter writes, which claims every path. Only
 * /<owner>/<repo> needs the server. A file that exists at such an address still wins
 * (preferStatic), and so does a rule in netlify.toml that matches it; the retired posts and the
 * badge are excluded by name as well, for servers that run the function first.
 */
import { readFile, writeFile } from "node:fs/promises";
import { reportSummaries } from "../lib/staticReports.js";

const ID = "virtual:report-index";

const CLAIMED = "path: '/*',";

export const FUNCTION_PATHS = ["/:owner/:repo", "/:owner/:repo/"];

export const EXCLUDED_PATHS = ["/blog/*", "/badge/*", "/_astro/*", "/.netlify/*"];

/** The adapter's function source with its paths narrowed; throws where it is not as expected. */
export function narrowPaths(source) {
  if (!source.includes(CLAIMED)) {
    throw new Error("the Netlify adapter's function no longer claims '/*' as expected: see src/integrations/reportPages.js");
  }
  return source.replace(CLAIMED,
    `path: ${JSON.stringify(FUNCTION_PATHS)},\n\texcludedPath: ${JSON.stringify(EXCLUDED_PATHS)},`);
}

export default function reportPages() {
  let root;
  return {
    name: "report-pages",
    hooks: {
      "astro:config:setup": ({ config, updateConfig }) => {
        root = config.root;
        updateConfig({
          vite: {
            plugins: [{
              name: "report-index",
              resolveId: (id) => (id === ID ? `\0${ID}` : undefined),
              load: async (id) => (id === `\0${ID}` ? `export default ${JSON.stringify(await reportSummaries())};` : undefined),
            }],
          },
        });
      },
      "astro:build:done": async () => {
        const file = new URL(".netlify/v1/functions/ssr/ssr.mjs", root);
        await writeFile(file, narrowPaths(await readFile(file, "utf8")));
      },
    },
  };
}
