import { describe, it, expect } from 'vitest';
import {
  LEAVE_COALESCE_MS,
  FIRST_OFFENSE_HOURS,
  REPEAT_OFFENSE_HOURS,
  shouldCountLeaveEvent,
  lockoutHoursFor,
  lockoutExpiry,
  isLockoutActive,
  attemptDeadline,
  isAttemptExpired,
  secondsRemaining,
  restartOutcome,
  formatLockoutRemaining,
} from './quiz-integrity';

const NOW = new Date('2026-08-31T12:00:00.000Z');

describe('shouldCountLeaveEvent', () => {
  it('counts the first leave of an attempt (no prior flag)', () => {
    expect(shouldCountLeaveEvent(null, NOW)).toBe(true);
    expect(shouldCountLeaveEvent(undefined, NOW)).toBe(true);
  });

  it('drops the twin signal of ONE tab switch', () => {
    // visibilitychange and blur both fire; the second lands milliseconds later
    const firstSignal = new Date(NOW.getTime() - 40);
    expect(shouldCountLeaveEvent(firstSignal, NOW)).toBe(false);
  });

  it('counts a genuinely separate leave once the window has passed', () => {
    const earlier = new Date(NOW.getTime() - LEAVE_COALESCE_MS - 1);
    expect(shouldCountLeaveEvent(earlier, NOW)).toBe(true);
  });

  it('treats the window boundary as a new leave', () => {
    const exactly = new Date(NOW.getTime() - LEAVE_COALESCE_MS);
    expect(shouldCountLeaveEvent(exactly, NOW)).toBe(true);
  });

  it('accepts an ISO string, as read back from jsonb integrity_flags', () => {
    expect(shouldCountLeaveEvent('2026-08-31T11:59:59.980Z', NOW)).toBe(false);
    expect(shouldCountLeaveEvent('2026-08-31T11:50:00.000Z', NOW)).toBe(true);
  });

  it('counts the event rather than losing it when the stored timestamp is junk', () => {
    expect(shouldCountLeaveEvent('not-a-date', NOW)).toBe(true);
  });
});

describe('lockoutHoursFor', () => {
  it('charges 2 hours for the first offence', () => {
    expect(lockoutHoursFor(1)).toBe(FIRST_OFFENSE_HOURS);
    expect(lockoutHoursFor(1)).toBe(2);
  });

  it('charges 24 hours for every offence after the first', () => {
    expect(lockoutHoursFor(2)).toBe(REPEAT_OFFENSE_HOURS);
    expect(lockoutHoursFor(3)).toBe(24);
    expect(lockoutHoursFor(9)).toBe(24);
  });

  it('never charges the repeat rate to a learner with no history', () => {
    expect(lockoutHoursFor(0)).toBe(FIRST_OFFENSE_HOURS);
  });
});

describe('lockoutExpiry', () => {
  it('puts the first offence 2 hours out', () => {
    expect(lockoutExpiry(NOW, 1).toISOString()).toBe('2026-08-31T14:00:00.000Z');
  });

  it('puts a repeat offence 24 hours out', () => {
    expect(lockoutExpiry(NOW, 2).toISOString()).toBe('2026-09-01T12:00:00.000Z');
  });
});

describe('isLockoutActive', () => {
  it('is inactive when the learner has never been blocked', () => {
    expect(isLockoutActive(null, NOW)).toBe(false);
  });

  it('is active while the block still has time to run', () => {
    expect(isLockoutActive(new Date(NOW.getTime() + 60_000), NOW)).toBe(true);
  });

  it('releases the learner the moment the block expires', () => {
    expect(isLockoutActive(NOW, NOW)).toBe(false);
    expect(isLockoutActive(new Date(NOW.getTime() - 1), NOW)).toBe(false);
  });

  it('does not strand a learner on an unparseable timestamp', () => {
    expect(isLockoutActive('not-a-date', NOW)).toBe(false);
  });
});

describe('attemptDeadline / isAttemptExpired / secondsRemaining', () => {
  const started = new Date('2026-08-31T11:30:00.000Z');

  it('ends 45 minutes after the attempt started', () => {
    expect(attemptDeadline(started, 45).toISOString()).toBe('2026-08-31T12:15:00.000Z');
  });

  it('is still live 30 minutes into a 45 minute quiz', () => {
    expect(isAttemptExpired(started, 45, NOW)).toBe(false);
    expect(secondsRemaining(started, 45, NOW)).toBe(900);
  });

  it('is expired once the clock runs out', () => {
    const late = new Date('2026-08-31T12:15:00.000Z');
    expect(isAttemptExpired(started, 45, late)).toBe(true);
    expect(secondsRemaining(started, 45, late)).toBe(0);
  });

  it('never reports negative time left on a long-dead attempt', () => {
    // fgomez@ sat in_progress from 2026-05-07 until this shipped
    expect(secondsRemaining('2026-05-07T21:07:25.733Z', 45, NOW)).toBe(0);
  });
});

describe('restartOutcome', () => {
  it('lets a learner restart a dead attempt for free', () => {
    // every learner stranded in production was months past the deadline
    expect(restartOutcome('2026-05-07T21:07:25.733Z', 45, NOW)).toEqual({
      penalize: false,
      endedReason: 'time_expired',
    });
  });

  it('charges a learner who walks out of a LIVE test', () => {
    const started = new Date(NOW.getTime() - 5 * 60_000);
    expect(restartOutcome(started, 45, NOW)).toEqual({
      penalize: true,
      endedReason: 'abandoned_restart',
    });
  });

  it('stops charging the instant the timer runs out', () => {
    const started = new Date(NOW.getTime() - 45 * 60_000);
    expect(restartOutcome(started, 45, NOW).penalize).toBe(false);
  });
});

describe('formatLockoutRemaining', () => {
  it('reads out a fresh 2 hour block', () => {
    expect(formatLockoutRemaining(lockoutExpiry(NOW, 1), NOW)).toBe('2 hours');
  });

  it('reads out a fresh 24 hour block', () => {
    expect(formatLockoutRemaining(lockoutExpiry(NOW, 2), NOW)).toBe('24 hours');
  });

  it('mixes hours and minutes part-way through', () => {
    const until = new Date(NOW.getTime() + (90 * 60 + 30) * 1000);
    expect(formatLockoutRemaining(until, NOW)).toBe('1h 31m');
  });

  it('rounds UP, so a countdown never reads zero while still blocked', () => {
    const until = new Date(NOW.getTime() + 1000);
    expect(formatLockoutRemaining(until, NOW)).toBe('1 minute');
  });

  it('says "now" once the block is over', () => {
    expect(formatLockoutRemaining(NOW, NOW)).toBe('now');
  });

  it('uses the singular for exactly one hour', () => {
    const until = new Date(NOW.getTime() + 3600_000);
    expect(formatLockoutRemaining(until, NOW)).toBe('1 hour');
  });
});
