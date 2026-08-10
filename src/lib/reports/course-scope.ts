/**
 * Which courses a report is allowed to count.
 *
 * This is the course-side twin of `learnerScope()` in queries.ts, and it exists
 * for the same reason that one does: **the rule is defined in exactly one place
 * and every query uses it.** queries.ts documents what happened the last time a
 * cohort rule was hand-written per query — three of six queries filtered on
 * employment status and three did not, so the weekly HR email counted one
 * cohort in its headline tile and a different one in the table underneath, and
 * the reader could not reconcile them. Do not hand-write a courses predicate;
 * extend this module.
 *
 * ---
 *
 * QLIK was retired on 2026-08-10. The courses stay published and usable —
 * learners keep their history and can still open them — but nothing they
 * contain may ever appear in a report again. That is a REPORTING rule, not a
 * catalog rule, so nothing here is imported by the course pages, the dashboard
 * or the enrolment routes. They are deliberately unaffected.
 *
 * Two traps this encodes, both of which are live in the current data:
 *
 * 1. **Never match on the title.** Five of the eight QLIK courses have no
 *    "QLIK" anywhere in their name — "Chart Expressions Overview",
 *    "Introduction to the Data Manager", "Using Insights to Create
 *    Visualizations" and two more. A `title ILIKE '%qlik%'` filter looks
 *    obviously correct, passes review, and silently keeps reporting on five of
 *    the eight courses it was written to remove. The category is the only key
 *    that identifies the set.
 *
 * 2. **`COALESCE(..., false)` is load-bearing.** `courses.category_id` is
 *    nullable and three published courses are currently NULL — Onboarding
 *    Modules 2, 3 and 4, all of them MANDATORY. Under a LEFT JOIN their
 *    `exclude_from_reports` reads NULL, `NULL = false` is NULL, not true, and a
 *    predicate written without the COALESCE drops all three from every report —
 *    silently turning mandatory-compliance coverage into a lie. This is the same
 *    NULL-survives-a-LEFT-JOIN shape as the `u.id IS NOT NULL` guard in the
 *    course funnel query.
 */

/**
 * A scalar subquery listing every course that reports may count.
 *
 * Returns a literal SQL fragment rather than a bound parameter, matching
 * `learnerScope()` and `excludeSystemAccountsSql()`. The reason is the same: the
 * queries in queries.ts number their placeholders by hand, and adding a
 * parameter mid-file is exactly how a WHERE clause silently breaks.
 *
 * There is nothing user-supplied in the output — it is a fixed string — so it
 * carries no injection surface.
 */
export const REPORTED_COURSE_IDS = `(
  SELECT rc.id FROM courses rc
  LEFT JOIN categories rcat ON rcat.id = rc.category_id
  WHERE COALESCE(rcat.exclude_from_reports, false) = false
)`;

/**
 * Restrict a course-id column to the reportable set.
 *
 * @param columnExpr the SQL expression holding a course id — `e.course_id`,
 *                   `c.id`, `lp.course_id`, and so on.
 *
 * @example
 *   `SELECT COUNT(*) FROM enrollments e WHERE ${reportedCourseSql('e.course_id')}`
 */
export function reportedCourseSql(columnExpr: string): string {
  return `${columnExpr} IN ${REPORTED_COURSE_IDS}`;
}

/**
 * The same restriction for a table whose rows reach a course only through a
 * lesson — `lesson_progress` has its own `course_id`, but `quiz_attempts` does
 * not and must travel through `quizzes.course_id`.
 *
 * Spelled out as its own helper because the quiz path is the one that was
 * missing: `fetchLearners`' quiz CTE aggregated `quiz_attempts` by user with no
 * course join at all, so quiz numbers would have kept counting QLIK attempts
 * long after every other figure on the page stopped.
 */
export function reportedQuizAttemptSql(attemptAlias: string): string {
  return `EXISTS (
    SELECT 1 FROM quizzes rqz
     WHERE rqz.id = ${attemptAlias}.quiz_id
       AND ${reportedCourseSql('rqz.course_id')}
  )`;
}
