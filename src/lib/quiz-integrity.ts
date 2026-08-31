/**
 * Quiz integrity rules — PURE. No I/O, no DB, no React, no browser globals.
 *
 * Every rule that decides "did the learner leave the test window?" and "how long
 * are they blocked?" lives here and NOWHERE else. Both the client detector and
 * the API route import from this module, so the number shown to the learner and
 * the number enforced on the server can never drift apart.
 *
 * ⚠ Why the coalescing window exists (2026-08-31):
 * A single tab switch fires BOTH `visibilitychange` (document.hidden) and
 * `window.blur`. The old code called the warning endpoint from each, and the
 * server incremented with a read-then-write, so one leave could burn two
 * warnings — or race and burn none. Production carried the proof: three
 * completed attempts recorded THREE warnings under a rule that auto-submits at
 * two. That was tolerable while the only penalty was an early submit; it is not
 * tolerable now that leaving costs hours of lockout.
 */

/** Two leave signals closer together than this are the same leave. */
export const LEAVE_COALESCE_MS = 3000;

/** Warnings that end the attempt: first warns, second auto-submits. */
export const MAX_WARNINGS = 2;

/** Block applied the first time a learner is auto-submitted for leaving. */
export const FIRST_OFFENSE_HOURS = 2;

/** Block applied on every offence after the first. */
export const REPEAT_OFFENSE_HOURS = 24;

/** Why an attempt stopped being `in_progress`. Persisted in `ended_reason`. */
export type EndedReason =
  | 'submitted'
  | 'auto_submitted_integrity'
  | 'abandoned_restart'
  | 'time_expired';

/** Why a lockout was recorded. Persisted in `quiz_lockouts.reason`. */
export type LockoutReason = 'auto_submitted_integrity' | 'abandoned_restart';

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Should this leave signal count as a NEW warning?
 *
 * `lastFlagAt` is the timestamp of the most recently recorded integrity flag on
 * the attempt, or null when there is none. Anything inside the window is the
 * duplicate half of a single tab switch and must be dropped.
 */
export function shouldCountLeaveEvent(
  lastFlagAt: Date | string | null | undefined,
  now: Date,
  windowMs: number = LEAVE_COALESCE_MS
): boolean {
  if (!lastFlagAt) return true;
  const last = toDate(lastFlagAt);
  if (Number.isNaN(last.getTime())) return true;
  return now.getTime() - last.getTime() >= windowMs;
}

/**
 * Hours of lockout for the Nth offence on a given quiz.
 * Offence 1 costs 2 hours; every offence after that costs 24.
 */
export function lockoutHoursFor(offenseNumber: number): number {
  return offenseNumber <= 1 ? FIRST_OFFENSE_HOURS : REPEAT_OFFENSE_HOURS;
}

/** When a lockout recorded now for the Nth offence expires. */
export function lockoutExpiry(now: Date, offenseNumber: number): Date {
  return new Date(now.getTime() + lockoutHoursFor(offenseNumber) * 3600_000);
}

/** Is a lockout still in force? A null/absent expiry means "not locked". */
export function isLockoutActive(
  lockedUntil: Date | string | null | undefined,
  now: Date
): boolean {
  if (!lockedUntil) return false;
  const until = toDate(lockedUntil);
  if (Number.isNaN(until.getTime())) return false;
  return until.getTime() > now.getTime();
}

/** The moment an attempt's time limit runs out. */
export function attemptDeadline(
  startedAt: Date | string,
  timeLimitMinutes: number
): Date {
  return new Date(toDate(startedAt).getTime() + timeLimitMinutes * 60_000);
}

/**
 * Has the attempt's own clock already run out? An expired attempt is dead — its
 * timer left no time to answer in — so nothing is gained by restarting it.
 */
export function isAttemptExpired(
  startedAt: Date | string,
  timeLimitMinutes: number,
  now: Date
): boolean {
  return now.getTime() >= attemptDeadline(startedAt, timeLimitMinutes).getTime();
}

/** Seconds still available on an in-progress attempt; never negative. */
export function secondsRemaining(
  startedAt: Date | string,
  timeLimitMinutes: number,
  now: Date
): number {
  const ms = attemptDeadline(startedAt, timeLimitMinutes).getTime() - now.getTime();
  return ms <= 0 ? 0 : Math.floor(ms / 1000);
}

/**
 * What happens when a learner clicks "Start Over" on an abandoned attempt.
 *
 * Policy (chosen 2026-08-31): restarting an attempt whose time limit has ALREADY
 * expired is free — that attempt was unusable regardless, and the five learners
 * stranded in production were all months past their deadline. Restarting one
 * that is still inside its window means the learner walked out of a live test,
 * which is exactly the behaviour the block is meant to deter.
 */
export function restartOutcome(
  startedAt: Date | string,
  timeLimitMinutes: number,
  now: Date
): { penalize: boolean; endedReason: EndedReason } {
  return isAttemptExpired(startedAt, timeLimitMinutes, now)
    ? { penalize: false, endedReason: 'time_expired' }
    : { penalize: true, endedReason: 'abandoned_restart' };
}

/**
 * Human-readable time left on a lockout, for the learner-facing countdown.
 * Rounds UP, so "1 minute" never means "already over".
 */
export function formatLockoutRemaining(
  lockedUntil: Date | string,
  now: Date
): string {
  const ms = toDate(lockedUntil).getTime() - now.getTime();
  if (ms <= 0) return 'now';

  const totalMinutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours === 0) return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
  if (minutes === 0) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${hours}h ${minutes}m`;
}
