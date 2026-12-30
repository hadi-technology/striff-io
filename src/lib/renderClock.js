/**
 * The time and date format a rendered page uses.
 *
 * A page rendered ahead of the reader is rendered once there and again in the reader's browser,
 * and the two must agree or React throws the first markup away. Dates are written in en-US and in
 * UTC, and "now" is the first render's, wherever there is no browser and while such a page is being
 * hydrated (between freezeClock and thawClock). Otherwise the reader's own locale, time zone and
 * clock.
 */

/** @type {number | null} */
let frozenAt = null;

/** Renders with the given clock and the fixed format until thawClock, so hydration matches. */
export function freezeClock(nowMs) {
  frozenAt = nowMs;
}

/** Back to the reader's clock, locale and time zone. */
export function thawClock() {
  frozenAt = null;
}

function frozen() {
  return frozenAt != null || typeof window === "undefined";
}

/** Milliseconds since the epoch: the frozen one while frozen, the reader's otherwise. */
export function clockNow() {
  return frozenAt ?? Date.now();
}

/**
 * A date, formatted as toLocaleDateString would, in en-US and UTC while frozen.
 *
 * @param {number} ms
 * @param {Intl.DateTimeFormatOptions} options
 */
export function formatDay(ms, options) {
  return frozen()
    ? new Date(ms).toLocaleDateString("en-US", { ...options, timeZone: "UTC" })
    : new Date(ms).toLocaleDateString(undefined, options);
}
