/**
 * Normalise the AGENTBRAIN_POLL_SECONDS setting into a timer interval.
 *
 * Node clamps a setInterval delay above 2 ** 31 - 1 ms, and a NaN delay, both
 * to 1 ms, so either value would spin the bridge in a tight loop. resolvePollMs
 * keeps every setting inside the schedulable range: unset, blank, or
 * non-numeric values fall back to the default, values below the minimum clamp
 * up, and long finite intervals cap at the timer maximum.
 */

/** Interval used when the setting is unset, blank, or not a finite number. */
export const POLL_DEFAULT_SECONDS = 10;

/** Smallest interval the channel will schedule, in seconds. */
export const POLL_MIN_SECONDS = 2;

/** Largest timer delay Node schedules without clamping to 1 ms. */
export const TIMER_MAX_MS = 2 ** 31 - 1;

/**
 * Convert a raw AGENTBRAIN_POLL_SECONDS value into milliseconds.
 *
 * `raw` is the process environment value, or `undefined` when unset. The
 * result is always a whole-millisecond interval in [POLL_MIN_SECONDS * 1000,
 * TIMER_MAX_MS], so a caller can hand it straight to setInterval.
 */
export function resolvePollMs(raw: string | undefined): number {
  const trimmed = raw?.trim();
  let seconds = POLL_DEFAULT_SECONDS;
  if (trimmed !== undefined && trimmed !== "") {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) seconds = parsed;
  }
  seconds = Math.max(seconds, POLL_MIN_SECONDS);
  return Math.min(seconds * 1000, TIMER_MAX_MS);
}
