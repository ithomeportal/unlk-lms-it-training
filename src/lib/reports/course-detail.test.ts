import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCourseLearner, finishedUnstamped, funnelDeltas } from './metrics';

/**
 * The course drill-down.
 *
 * Two things are pinned here. First the classification rules, which decide what
 * HR reads off the roster. Second — and less obviously — the SQL's structure,
 * because the failure this feature can most easily cause is not a wrong badge:
 * it is a detail page whose numbers do not reconcile with the row that was
 * clicked to reach it, or one that quietly reports on a retired subject area.
 */

const signals = (over: Partial<Parameters<typeof classifyCourseLearner>[0]> = {}) => ({
  isEnrolled: true,
  completedAt: null,
  lessonsCompleted: 0,
  lessonsTotal: 10,
  ...over,
});

describe('classifyCourseLearner', () => {
  it('is not_enrolled when there is no enrolment row', () => {
    expect(classifyCourseLearner(signals({ isEnrolled: false }))).toBe('not_enrolled');
  });

  it('is not_started when enrolled with no finished lesson', () => {
    expect(classifyCourseLearner(signals())).toBe('not_started');
  });

  it('is in_progress on the first finished lesson', () => {
    expect(classifyCourseLearner(signals({ lessonsCompleted: 1 }))).toBe('in_progress');
  });

  it('is completed on the enrolment stamp', () => {
    expect(
      classifyCourseLearner(signals({ completedAt: '2026-08-01T00:00:00Z', lessonsCompleted: 10 }))
    ).toBe('completed');
  });

  it('is completed on the stamp even when the lesson rows disagree', () => {
    // migrations/009: rows exist where the two disagree and the stamp is the
    // trustworthy one.
    expect(
      classifyCourseLearner(signals({ completedAt: '2026-08-01T00:00:00Z', lessonsCompleted: 3 }))
    ).toBe('completed');
  });

  it('does NOT promote every-lesson-done to completed without the stamp', () => {
    // The load-bearing case. fetchCourses counts a completion as the stamp and
    // nothing else, so promoting this row would make the drill-down report more
    // completions than the Courses tab row the reader clicked — two numbers for
    // the same thing, on two screens, with no way to tell which one is wrong.
    expect(classifyCourseLearner(signals({ lessonsCompleted: 10 }))).toBe('in_progress');
  });

  it('is not_enrolled ahead of everything else — an unenrolled learner has no progress to judge', () => {
    expect(
      classifyCourseLearner(signals({ isEnrolled: false, lessonsCompleted: 10 }))
    ).toBe('not_enrolled');
  });
});

describe('finishedUnstamped', () => {
  it('flags every lesson done with no completion stamp', () => {
    expect(finishedUnstamped(signals({ lessonsCompleted: 10 }))).toBe(true);
  });

  it('does not flag a stamped enrolment', () => {
    expect(
      finishedUnstamped(signals({ lessonsCompleted: 10, completedAt: '2026-08-01T00:00:00Z' }))
    ).toBe(false);
  });

  it('does not flag partial progress', () => {
    expect(finishedUnstamped(signals({ lessonsCompleted: 9 }))).toBe(false);
  });

  it('does not flag a course with no lessons — 0 of 0 is not an achievement', () => {
    expect(finishedUnstamped(signals({ lessonsCompleted: 0, lessonsTotal: 0 }))).toBe(false);
  });

  it('does not flag someone who is not enrolled', () => {
    expect(finishedUnstamped(signals({ isEnrolled: false, lessonsCompleted: 10 }))).toBe(false);
  });
});

describe('funnelDeltas', () => {
  it('is empty for no lessons', () => {
    expect(funnelDeltas([])).toEqual([]);
  });

  it('never charges a drop to the first lesson', () => {
    expect(funnelDeltas([12])).toEqual([0]);
    expect(funnelDeltas([12, 12])).toEqual([0, 0]);
  });

  it('reports the fall from the previous lesson', () => {
    expect(funnelDeltas([10, 8, 8, 3])).toEqual([0, 2, 0, 5]);
  });

  it('clamps a rise to zero — lessons can be taken out of order', () => {
    // A later lesson with MORE completions is an ordering artefact, not a
    // negative drop-off, and a negative would sort to the top of "worst".
    expect(funnelDeltas([5, 9, 4])).toEqual([0, 0, 5]);
  });

  it('agrees with the Courses tab: the largest delta is the biggest drop-off', () => {
    const completions = [20, 18, 11, 10, 4];
    expect(Math.max(...funnelDeltas(completions))).toBe(7);
  });
});

/**
 * Structural assertions on the SQL itself.
 *
 * These read the source file rather than restating the query, for the same
 * reason scripts/verify-course-scope.mjs extracts its predicate instead of
 * copying it: a hand-written copy passes on the cases you thought of.
 */
describe('course-detail.ts is wired into the two scope rules', () => {
  const source = readFileSync(join(process.cwd(), 'src/lib/reports/course-detail.ts'), 'utf8');

  it('gets its header row from fetchCourses rather than a second query', () => {
    // This is the ONLY thing standing between the drill-down and a set of
    // headline tiles that disagrees with the tab above it.
    expect(source).toMatch(/fetchCourses\(scope,\s*courseId\)/);
  });

  it('returns null when fetchCourses yields nothing, so the route can 404', () => {
    expect(source).toMatch(/if \(!course\) return null;/);
  });

  it('never hand-writes the retired-subject-area predicate', () => {
    // A literal `exclude_from_reports` here would be a second copy of the rule.
    expect(source).not.toMatch(/exclude_from_reports/);
    expect(source).toMatch(/reportedCourseSql/);
  });

  it('applies the system-account exclusion to every users predicate it builds', () => {
    expect(source).toMatch(/excludeSystemAccountsSql/);
  });

  it('defaults the cohort to active employees unless the caller opted in', () => {
    expect(source).toMatch(/if \(!scope\?\.includeInactive\)/);
    expect(source).toMatch(/is_active = true/);
  });

  it('keeps the u.id IS NOT NULL guard on the funnel LEFT JOIN', () => {
    // Without it an excluded account's progress row survives the join with a
    // NULL user and is still counted — the same shape of bug as the COALESCE in
    // course-scope.ts.
    expect(source).toMatch(/u\.id IS NOT NULL/);
  });
});
