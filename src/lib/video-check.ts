/**
 * Lesson video availability — the pure half.
 *
 * Everything here is a pure function so the rules can be tested without a
 * network or a database. The I/O lives in
 * `src/app/api/cron/verify-videos/route.ts` and in
 * `scripts/verify-lesson-videos.mjs`.
 *
 * Why this module exists
 * ----------------------
 * On 2026-08-11 all 15 videos of Onboarding Module 1, both of Module 2 and all
 * 5 of Module 3 were answering HTTP 403 on Vimeo — three mandatory modules
 * dark, for an unknown length of time, with no alert anywhere. The page itself
 * rendered perfectly, so every existing check stayed green: the failure was
 * inside a third-party <iframe>, which is a place our health check cannot see.
 *
 * The single most important rule below is `classifyProbe`: a video is only
 * marked `unavailable` on a DEFINITIVE answer from Vimeo. A timeout, a
 * rate-limit or a 5xx leaves the previous verdict alone. Getting that backwards
 * would paint "video unavailable" over hundreds of working lessons the first
 * time Vimeo throttled us.
 */

export type VideoStatus = 'unchecked' | 'ok' | 'unavailable';

export interface ParsedVimeo {
  /** Numeric Vimeo id. */
  id: string;
  /** Unlisted-video hash, when the URL carries one. */
  hash: string | null;
}

export interface ProbeOutcome {
  status: VideoStatus;
  detail: string;
}

/**
 * Accepts both forms that exist in the `lessons.video_url` column today:
 *
 *   https://vimeo.com/1154820032/888e2684cd          (share link, unlisted hash)
 *   https://player.vimeo.com/video/1152034698?h=b5f4 (embed link)
 *   https://vimeo.com/1154820032                     (public, no hash)
 *
 * Returns null for anything that is not a Vimeo URL — a lesson hosted
 * elsewhere is SKIPPED rather than guessed at, because a wrong guess here ends
 * as a false "unavailable" notice in front of a learner.
 */
export function parseVimeoUrl(url: string | null | undefined): ParsedVimeo | null {
  if (!url) return null;

  const embed = url.match(/player\.vimeo\.com\/video\/(\d+)/);
  if (embed) {
    const hash = url.match(/[?&]h=([a-zA-Z0-9]+)/);
    return { id: embed[1], hash: hash ? hash[1] : null };
  }

  const share = url.match(/vimeo\.com\/(\d+)(?:\/([a-zA-Z0-9]+))?/);
  if (share) {
    // A query-string hash may be present on the share form too.
    const queryHash = url.match(/[?&]h=([a-zA-Z0-9]+)/);
    return { id: share[1], hash: share[2] ?? (queryHash ? queryHash[1] : null) };
  }

  return null;
}

/**
 * The player URL to probe — the same one the learner's iframe loads.
 *
 * NOT `/video/{id}/config`. That endpoint is tempting (JSON, tiny response)
 * and it is a trap: Vimeo throttles it hard, and when throttled it answers
 * **403 with the same "Sorry" page a genuinely dead video returns**. A sweep of
 * 218 videos through it reported 120 as unavailable and then 429'd single
 * requests for minutes afterwards — 95 of those 120 were perfectly playable.
 * The player URL survived the same sweep twice with identical, correct results.
 *
 * This is why `classifyProbe` alone is not enough and every suspected failure
 * gets a second, spaced-out probe before anyone is told a video is broken.
 */
export function vimeoProbeUrl({ id, hash }: ParsedVimeo): string {
  return hash
    ? `https://player.vimeo.com/video/${id}?h=${hash}`
    : `https://player.vimeo.com/video/${id}`;
}

/**
 * The headers a probe MUST send to stand in for the learner's iframe.
 *
 * Why this exists — the 2026-08-12 false alarm
 * -------------------------------------------
 * A Vimeo video can be restricted to "embed only on these domains". Such a
 * video answers **403 to a request with no `Referer`** and 200 to the identical
 * request sent from the allowed origin. Vimeo's own embed snippet says so out
 * loud: it ships `referrerpolicy="strict-origin-when-cross-origin"` precisely so
 * the browser hands the origin over.
 *
 * Until 2026-08-11 every onboarding URL carried an unlisted `?h=` hash, and the
 * hash authorised a header-less probe on its own. Migrations 015/016 dropped
 * those hashes — correctly, because Vimeo's embed code for them carries none —
 * and the Referer became the ONLY credential. `fetch()` sends no Referer, so all
 * 28 videos returned 403, were confirmed 403 on the second pass (the refusal is
 * deterministic — re-probing reproduces it perfectly), and were written
 * `unavailable`. Learners were shown "this video is temporarily unavailable"
 * over four mandatory modules of perfectly playable video.
 *
 * ⚠ This is NOT a way to make probes pass. It was measured both ways before
 * being written down: with the right Referer the 28 answer 200; with a WRONG
 * Referer they still answer 403; a video id that does not exist still answers
 * 404; and the three genuinely-dead QLIK videos still answer 403. The header
 * restores a true negative, it does not manufacture a positive.
 *
 * `appUrl` is the app's own origin, read from NEXT_PUBLIC_APP_URL. It is passed
 * in rather than read here so this module stays pure and testable — and it is
 * required, never defaulted: a silently-missing origin would put us straight
 * back to marking healthy videos dead.
 */
export function probeHeaders(appUrl: string): Record<string, string> {
  const origin = new URL(appUrl).origin;
  return {
    // Trailing slash: what a browser sends for a page at the site root, and the
    // exact form measured against Vimeo.
    Referer: `${origin}/`,
    Origin: origin,
  };
}

/** Stable key for de-duplicating probes: the same video appears in more than
 *  one course (one Qlik video is used by two). */
export function videoKey({ id, hash }: ParsedVimeo): string {
  return hash ? `${id}:${hash}` : id;
}

/**
 * Turn one HTTP result into a verdict.
 *
 *   200/2xx            -> ok
 *   403, 404, 410      -> unavailable  (Vimeo's definitive "you cannot play this")
 *   401               -> unavailable  (privacy locked us out; a learner sees the same box)
 *   429, 5xx, network -> unchecked    (OUR problem, not the video's — never downgrade)
 *
 * `unchecked` deliberately means "no new information": the caller must leave
 * whatever the previous run decided in place.
 */
export function classifyProbe(result: {
  status?: number | null;
  error?: string | null;
}): ProbeOutcome {
  if (result.error) {
    return { status: 'unchecked', detail: `probe failed: ${result.error}` };
  }

  const code = result.status ?? 0;

  if (code >= 200 && code < 300) {
    return { status: 'ok', detail: `playable (${code})` };
  }

  if (code === 401 || code === 403 || code === 404 || code === 410) {
    return {
      status: 'unavailable',
      detail: `Vimeo refused playback (${code}) — video removed, blocked or made private`,
    };
  }

  if (code === 429) {
    return { status: 'unchecked', detail: 'rate limited by Vimeo (429) — verdict left unchanged' };
  }

  if (code >= 500) {
    return { status: 'unchecked', detail: `Vimeo server error (${code}) — verdict left unchanged` };
  }

  return { status: 'unchecked', detail: `unexpected response (${code}) — verdict left unchanged` };
}

/**
 * Combine a first-pass verdict with the confirmation probe.
 *
 * A video is written off ONLY when it fails twice, seconds apart. One pass is
 * not evidence: Vimeo answers 403 both for a video that is really gone and for
 * a client it has decided to throttle, and the two are indistinguishable in a
 * single response. Anything less definitive on the second look leaves the
 * previous verdict standing.
 */
export function confirmVerdict(first: ProbeOutcome, second: ProbeOutcome): ProbeOutcome {
  if (first.status !== 'unavailable') return first;
  if (second.status === 'ok') {
    return { status: 'ok', detail: 'first probe failed, confirmation succeeded — treated as playable' };
  }
  if (second.status === 'unavailable') {
    return { status: 'unavailable', detail: `${second.detail} (confirmed on a second probe)` };
  }
  return { status: 'unchecked', detail: `unconfirmed: ${second.detail}` };
}

/**
 * The share of videos above which a run is disbelieved rather than acted on.
 *
 * Half of a library going dark in one day is far more likely to be us being
 * throttled or an account-level event than 100+ independent takedowns. The run
 * still ALERTS — it just refuses to stamp `unavailable` across every lesson on
 * the strength of a result that shape.
 */
export const IMPLAUSIBLE_BROKEN_SHARE = 0.5;

export function isImplausible(brokenCount: number, probedCount: number): boolean {
  if (probedCount === 0) return false;
  return brokenCount / probedCount > IMPLAUSIBLE_BROKEN_SHARE;
}

/**
 * Decide whether a run deserves an email.
 *
 * Alert on CHANGE, never on standing state. 25 videos stayed broken for weeks
 * before anyone noticed; a daily "still 25 broken" email would be filtered
 * inside a week and the next real break would go unread with it.
 *
 * - any video that just became unavailable          -> alert (something new broke)
 * - every previously-broken video now confirmed ok  -> alert (the all-clear)
 * - anything else                                   -> silence
 *
 * ⚠ The all-clear requires POSITIVE confirmation of each previously-broken
 * video, not merely the absence of failures. An earlier version asked only
 * "is the broken list empty now?" and sent a false all-clear on a run where
 * Vimeo rate-limited all 218 probes: nothing was broken because nothing was
 * checked. Absence of evidence read as evidence of recovery.
 */
export function shouldAlert(
  previousBroken: string[],
  currentBroken: string[],
  confirmedOk: string[] = []
): boolean {
  const before = new Set(previousBroken);
  const newlyBroken = currentBroken.filter((k) => !before.has(k));
  if (newlyBroken.length > 0) return true;

  if (previousBroken.length === 0 || currentBroken.length > 0) return false;
  const ok = new Set(confirmedOk);
  return previousBroken.every((key) => ok.has(key));
}

/**
 * Did this run learn anything at all?
 *
 * A run where most probes came back inconclusive proves nothing — it must not
 * report success, and it must not be read as an all-clear. Throttling makes
 * this a routine outcome, not an exotic one.
 */
export function isInformative(okCount: number, inconclusiveCount: number, probedCount: number): boolean {
  if (probedCount === 0) return false;
  if (okCount === 0) return false;
  return inconclusiveCount / probedCount <= 0.5;
}

/** The videos that broke since the previous run — the subject line of the alert. */
export function newlyBroken(previousBroken: string[], currentBroken: string[]): string[] {
  const before = new Set(previousBroken);
  return currentBroken.filter((k) => !before.has(k));
}

/**
 * Run `worker` over `items` with at most `limit` in flight.
 *
 * 224 videos is enough that firing them all at once invites a 429 — which,
 * under the rule above, would turn a whole run into "no information" and hide a
 * real break behind our own impatience.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}
