import { describe, expect, it } from 'vitest';
import { REPORTED_COURSE_IDS, reportedCourseSql, reportedQuizAttemptSql } from './course-scope';

/**
 * These assert the SHAPE of the predicate, not the data.
 *
 * The behaviour that matters — that the eight retired courses drop out and the
 * three NULL-category Onboarding modules do not — is a property of live rows and
 * is verified against the database by scripts/verify-course-scope.mjs, which
 * runs the real predicate and prints the per-course split. What is worth pinning
 * here is the handful of ways this fragment can be written to look correct and
 * behave wrongly, each of which has a matching comment in course-scope.ts.
 */
describe('reportedCourseSql', () => {
  it('filters on the category flag, never on the course title', () => {
    // Five of the eight retired courses have no "QLIK" in their name, so a
    // title match silently keeps reporting on most of the set it was written
    // to remove. If this ever fails, the predicate has drifted to matching
    // text and the filter has quietly become a no-op for those five.
    expect(REPORTED_COURSE_IDS).toContain('exclude_from_reports');
    expect(REPORTED_COURSE_IDS.toLowerCase()).not.toContain('qlik');
    expect(REPORTED_COURSE_IDS.toLowerCase()).not.toContain('title');
    expect(REPORTED_COURSE_IDS.toLowerCase()).not.toContain('ilike');
  });

  it('treats a course with NO category as reportable', () => {
    // `COALESCE(..., false)` is the whole point: three published courses have
    // category_id IS NULL and all three are MANDATORY. Without the COALESCE,
    // `NULL = false` is NULL rather than true and all three disappear from
    // every report — turning mandatory-compliance coverage into a lie.
    expect(REPORTED_COURSE_IDS).toContain('COALESCE(rcat.exclude_from_reports, false) = false');
    expect(REPORTED_COURSE_IDS).toContain('LEFT JOIN categories');
  });

  it('uses a LEFT JOIN so a missing category cannot drop the row', () => {
    // An inner join would exclude the NULL-category courses by construction,
    // even with the COALESCE present — the row never reaches the predicate.
    expect(REPORTED_COURSE_IDS).not.toMatch(/(?<!LEFT\s)\bJOIN categories/);
  });

  it('embeds the column expression it is given', () => {
    expect(reportedCourseSql('e.course_id')).toContain('e.course_id IN');
    expect(reportedCourseSql('lp.course_id')).toContain('lp.course_id IN');
    expect(reportedCourseSql('c.id')).toContain('c.id IN');
  });

  it('uses aliases that cannot collide with the queries it is embedded in', () => {
    // This fragment is interpolated into CTEs that already alias courses as
    // `c`/`co`, categories as `cat` and quizzes as `qz`. Reusing any of those
    // inside the subquery shadows the outer alias, and the predicate silently
    // starts testing its own row against itself instead of filtering.
    for (const taken of [' c ', ' co ', ' cat ', ' qz ', ' e ', ' lp ', ' l ', ' u ']) {
      expect(`${REPORTED_COURSE_IDS} `).not.toContain(`courses${taken}`);
      expect(`${REPORTED_COURSE_IDS} `).not.toContain(`categories${taken}`);
    }
    expect(REPORTED_COURSE_IDS).toContain('courses rc');
    expect(REPORTED_COURSE_IDS).toContain('categories rcat');
  });

  it('interpolates nothing caller-supplied beyond the column name', () => {
    // The fragment is a fixed string built from a compile-time literal, so it
    // carries no injection surface — but only while it stays that way.
    expect(reportedCourseSql('e.course_id')).toBe(`e.course_id IN ${REPORTED_COURSE_IDS}`);
  });
});

describe('reportedQuizAttemptSql', () => {
  it('reaches the course through quizzes, because quiz_attempts has no course_id', () => {
    const sql = reportedQuizAttemptSql('qa');
    expect(sql).toContain('FROM quizzes');
    expect(sql).toContain('rqz.id = qa.quiz_id');
    expect(sql).toContain('rqz.course_id IN');
  });

  it('honours the alias it is given', () => {
    expect(reportedQuizAttemptSql('a2')).toContain('rqz.id = a2.quiz_id');
  });

  it('is an EXISTS, not a join', () => {
    // The learner query aggregates attempts with COUNT(*); adding a join to
    // quizzes there would be safe today but changes row multiplicity the moment
    // a quiz is duplicated. EXISTS cannot.
    expect(reportedQuizAttemptSql('qa').trimStart()).toMatch(/^EXISTS/);
  });
});
