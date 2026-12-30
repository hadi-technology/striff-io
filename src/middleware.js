/**
 * For the server-rendered pages only: the whole page is rendered before any of it is sent, so a
 * render that fails, on an answer shaped in a way the page cannot draw, is rendered again as
 * unavailable, never sent as half a page or an error page. The status and headers are set here:
 * those a page sets on a second render do not reach the response.
 */
import { UNAVAILABLE } from "./lib/reportPage.js";

export async function onRequest(context, next) {
  if (context.isPrerendered) return next();
  try {
    const response = await next();
    return new Response(response.body && await response.text(), response);
  } catch (failure) {
    console.error(`[report page] ${context.url.pathname} could not be rendered`, failure);
    context.locals.unrenderable = true;
    const shell = await next();
    const headers = new Headers(shell.headers);
    for (const name of ["Netlify-CDN-Cache-Control", "Netlify-Vary"]) headers.delete(name);
    for (const [name, value] of Object.entries(UNAVAILABLE.headers)) headers.set(name, value);
    return new Response(await shell.text(), { status: UNAVAILABLE.status, headers });
  }
}
