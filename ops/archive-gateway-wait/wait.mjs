/** Hold the private archive gateway's start until both chain identities verify, so an outage costs one start. */
import { setTimeout as sleep } from 'node:timers/promises';

/** Consecutive passes needed before the gateway may start. */
export const PASSES = 3;
/** The statistics writer allows three starts in 30 minutes. Leave one for an operator or the campaign controller. */
export const MAX_RELEASES = 2;
export const WINDOW_SECONDS = 31 * 60;
const PASS_DELAY_MS = 5_000;
const FAIL_DELAY_MS = 10_000;
const LOG_EVERY_SECONDS = 300;

/** Keep only well-formed release times from this boot; anything else must not block recovery. */
export function recentReleases(value, now) {
  return (Array.isArray(value) ? value : [])
    .filter((at) => Number.isFinite(at) && at >= 0 && at <= now && now - at < WINDOW_SECONDS)
    .sort((a, b) => a - b);
}

/** Seconds until another release stays inside the writer's start limit. */
export function pacingDelay(releases, now) {
  const recent = recentReleases(releases, now);
  return recent.length < MAX_RELEASES ? 0 : recent.at(-MAX_RELEASES) + WINDOW_SECONDS - now;
}

/**
 * Resolve only after the pacing window is open and `verify` passes PASSES times in a row.
 * Every failure, including an identity mismatch, keeps waiting: the gateway stays closed and nothing is served.
 */
export async function waitForArchive({ verify, load, save, now, wait = sleep, log = console.info }) {
  const began = now();
  let passes = 0;
  let failures = 0;
  let lastLog = -Infinity;
  const report = (message) => {
    if (now() - lastLog < LOG_EVERY_SECONDS) return;
    lastLog = now();
    log(message);
  };
  for (;;) {
    const delay = pacingDelay(await load(), now());
    if (delay > 0) {
      passes = 0;
      report(`Gateway start paced for ${Math.ceil(delay)} s to stay inside the statistics start limit`);
      await wait(Math.min(delay * 1_000, 60_000));
      continue;
    }
    try {
      await verify();
      passes += 1;
    } catch (error) {
      passes = 0;
      failures += 1;
      report(`Archive not verified, gateway stays closed: ${String(error?.message ?? error).slice(0, 160)}`);
      await wait(FAIL_DELAY_MS);
      continue;
    }
    if (passes < PASSES) {
      await wait(PASS_DELAY_MS);
      continue;
    }
    const at = now();
    // A lost record only weakens pacing. It must not keep a verified gateway closed.
    try { await save([...recentReleases(await load(), at), at]); } catch { log('Gateway start time was not recorded'); }
    log(`Archive verified after ${Math.round(at - began)} s and ${failures} failed checks; starting the gateway`);
    return { failures, waited: at - began };
  }
}
