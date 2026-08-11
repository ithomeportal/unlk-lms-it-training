import { query } from '@/lib/db';
import { excludeSystemAccountsSql } from '@/lib/system-accounts';
import { reportedCourseSql } from './course-scope';
import { fetchCourses, type ReportScope } from './queries';
import {
  classifyCourseLearner,
  daysBetween,
  daysSince,
  finishedUnstamped,
  funnelDeltas,
  percent,
} from './metrics';
import type { CourseDetail, CourseLearnerRow, LessonFunnelRow } from './types';

/**
 * The drill-down behind one row of the Courses tab: who is doing this course,
 * how far each of them has got, and where the course loses people.
 *
 * Four rules govern this module, and three of them are the same rules that
 * govern every other query in the Reports zone:
 *
 * 1. **The reportable-course gate is enforced once, by delegation.** This
 *    function does not write its own `reportedCourseSql` test for the course
 *    itself — it asks `fetchCourses(scope, courseId)` for the header row, which
 *    already applies both `is_published = true` and the retired-subject-area
 *    filter. No row back means no such reportable course, and the route turns
 *    that into a 404. Without this, `/admin/reports/courses/<uuid>` would be an
 *    open back door into exactly the QLIK numbers that were retired on
 *    2026-08-10 — a filter applied to the list and forgotten on the detail page
 *    is the oldest shape of this bug in the codebase.
 *
 * 2. **The cohort rule comes from one place.** `learnerScope` lives in
 *    queries.ts and is not exported; rather than widen its visibility, the two
 *    predicates it composes are applied here directly and identically —
 *    `is_active` unless the caller opted in, plus `excludeSystemAccountsSql`.
 *    `courseLearnerScope` below is the single copy for this file.
 *
 * 3. **The headline numbers are not recomputed.** Every tile on the drill-down
 *    page is a field of the `CourseRow` returned by `fetchCourses`, i.e. the
 *    identical arithmetic that produced the row the reader clicked. A second
 *    implementation of "completions" would eventually disagree with the first,
 *    and the reader would have no way to tell which one was lying.
 *
 * 4. **The roster is a union, not the enrolment table.** A learner reaches this
 *    list by having an enrolment, OR any lesson progress, OR being covered by a
 *    mandatory assignment. Today the live database has zero progress rows
 *    without a matching enrolment — but the enrolment stamp has been skippable
 *    before, and a roster that silently omits someone who is demonstrably doing
 *    the course is the failure this page exists to prevent.
 */

/** Lesson counted as finished. Same definition as queries.ts. */
const LESSON_DONE = `(lp.status = 'completed' OR lp.completed_at IS NOT NULL)`;

/**
 * The `users` predicate for this page — see rule 2 above.
 *
 * Literal fragment rather than a bound parameter, matching the rest of the
 * Reports zone: the statements below number their placeholders by hand.
 */
function courseLearnerScope(scope: ReportScope | undefined, prefix: string): string {
  const clauses = [excludeSystemAccountsSql(`${prefix}.email`)];
  if (!scope?.includeInactive) clauses.unshift(`${prefix}.is_active = true`);
  return clauses.join(' AND ');
}

type RosterRawRow = Omit<
  CourseLearnerRow,
  'progress_percent' | 'days_since_activity' | 'days_to_complete' | 'state' | 'finished_unstamped'
> & { is_enrolled: boolean };

type FunnelRawRow = Omit<LessonFunnelRow, 'lost_from_previous'>;

/**
 * Everything the course drill-down page renders.
 *
 * Returns null when the course does not exist, is unpublished, or belongs to a
 * retired subject area — all three are "not a reportable course" and the caller
 * must not distinguish them to the client.
 */
export async function fetchCourseDetail(
  courseId: string,
  scope?: ReportScope
): Promise<CourseDetail | null> {
  const [course] = await fetchCourses(scope, courseId);
  if (!course) return null;

  const [roster, lessons] = await Promise.all([
    fetchRoster(courseId, scope),
    fetchLessonFunnel(courseId, scope),
  ]);

  return {
    course,
    roster,
    lessons,
    assigned_not_enrolled: roster.filter((r) => r.state === 'not_enrolled').length,
  };
}

async function fetchRoster(courseId: string, scope?: ReportScope): Promise<CourseLearnerRow[]> {
  const rows = await query<RosterRawRow>(`
    WITH learners AS (
      SELECT id, email, name, is_active FROM users u
       WHERE ${courseLearnerScope(scope, 'u')}
    ),
    -- Learners this course is mandatory for. Only ever non-empty when a
    -- mandatory_assignments row targets them; a course with no assignment
    -- contributes nothing here and the roster is enrolments + progress alone.
    assigned AS (
      SELECT l.id AS user_id
        FROM learners l
        JOIN mandatory_assignments ma ON ma.course_id = $1
       WHERE ma.assigned_to = 'all'
          OR (ma.assigned_to = 'domain' AND l.email LIKE '%' || ma.domain_filter)
          OR (ma.assigned_to = 'specific' AND l.id = ANY(ma.user_ids))
    ),
    roster AS (
      SELECT user_id FROM enrollments     WHERE course_id = $1
      UNION
      SELECT user_id FROM lesson_progress WHERE course_id = $1
      UNION
      SELECT user_id FROM assigned
    ),
    -- Denominator for every row: every lesson in the course, not just the ones
    -- this learner opened. Dividing by their own progress rows is what makes
    -- api/admin/analytics flatter someone who finished the three lessons they
    -- started and reads as 100%.
    total AS (
      SELECT COUNT(*)::int AS lessons_total FROM lessons WHERE course_id = $1
    )
    SELECT
      l.id AS user_id, l.email, l.name, l.is_active,
      (e.id IS NOT NULL) AS is_enrolled,
      e.enrolled_at,
      e.completed_at,
      t.lessons_total,
      COALESCE(p.lessons_completed, 0) AS lessons_completed,
      COALESCE(p.lessons_started, 0)   AS lessons_started,
      COALESCE(p.measured_seconds, 0)  AS measured_seconds,
      COALESCE(p.credited_seconds, 0)  AS credited_seconds,
      COALESCE(q.taken, 0)             AS quizzes_taken,
      COALESCE(q.passed, 0)            AS quizzes_passed,
      q.best_score                     AS best_quiz_score,
      p.last_activity_at
    FROM roster r
    JOIN learners l ON l.id = r.user_id
    CROSS JOIN total t
    LEFT JOIN enrollments e ON e.user_id = l.id AND e.course_id = $1
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) FILTER (WHERE ${LESSON_DONE})::int AS lessons_completed,
        COUNT(*)::int                               AS lessons_started,
        COALESCE(SUM(lp.time_spent_seconds), 0)::int AS measured_seconds,
        COALESCE(SUM(CASE WHEN ${LESSON_DONE} THEN les.duration_minutes * 60 ELSE 0 END), 0)::int
          AS credited_seconds,
        MAX(lp.last_accessed_at) AS last_activity_at
      FROM lesson_progress lp
      JOIN lessons les ON les.id = lp.lesson_id
      WHERE lp.user_id = l.id AND lp.course_id = $1
    ) p ON TRUE
    -- quiz_attempts has no course_id; it reaches the course through quizzes.
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS taken,
             COUNT(*) FILTER (WHERE qa.passed = true)::int AS passed,
             MAX(qa.score)::float AS best_score
      FROM quiz_attempts qa
      JOIN quizzes qz ON qz.id = qa.quiz_id
      WHERE qa.user_id = l.id AND qz.course_id = $1 AND qa.status = 'completed'
    ) q ON TRUE
    ORDER BY COALESCE(p.lessons_completed, 0) DESC, l.email ASC
  `, [courseId]);

  return rows.map((r) => {
    const signals = {
      isEnrolled: r.is_enrolled,
      completedAt: r.completed_at,
      lessonsCompleted: r.lessons_completed,
      lessonsTotal: r.lessons_total,
    };
    return {
      user_id: r.user_id,
      email: r.email,
      name: r.name,
      is_active: r.is_active,
      enrolled_at: r.enrolled_at,
      completed_at: r.completed_at,
      lessons_total: r.lessons_total,
      lessons_completed: r.lessons_completed,
      lessons_started: r.lessons_started,
      progress_percent: percent(r.lessons_completed, r.lessons_total),
      measured_seconds: r.measured_seconds,
      credited_seconds: r.credited_seconds,
      quizzes_taken: r.quizzes_taken,
      quizzes_passed: r.quizzes_passed,
      best_quiz_score: r.best_quiz_score,
      last_activity_at: r.last_activity_at,
      days_since_activity: daysSince(r.last_activity_at),
      days_to_complete: daysBetween(r.enrolled_at, r.completed_at),
      state: classifyCourseLearner(signals),
      finished_unstamped: finishedUnstamped(signals),
    };
  });
}

async function fetchLessonFunnel(courseId: string, scope?: ReportScope): Promise<LessonFunnelRow[]> {
  const rows = await query<FunnelRawRow>(`
    SELECT
      l.id AS lesson_id, l.title, l.sort_order, l.content_type, l.duration_minutes,
      -- u.id IS NOT NULL is load-bearing. The users join is a LEFT JOIN with the
      -- cohort filter in its ON clause, so an excluded account's progress row
      -- survives the join with u.id NULL and would otherwise still be counted.
      -- Same guard, same reason, as the funnel query in queries.ts — and these
      -- two must agree, because the largest drop here is the number the Courses
      -- tab prints as "Biggest drop-off".
      COUNT(*) FILTER (WHERE u.id IS NOT NULL AND ${LESSON_DONE})::int AS learners_completed,
      COUNT(*) FILTER (WHERE u.id IS NOT NULL AND lp.id IS NOT NULL)::int AS learners_started,
      COALESCE(SUM(lp.time_spent_seconds) FILTER (WHERE u.id IS NOT NULL), 0)::int AS measured_seconds
    FROM lessons l
    LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id
    LEFT JOIN users u ON u.id = lp.user_id AND ${courseLearnerScope(scope, 'u')}
    WHERE l.course_id = $1
      AND ${reportedCourseSql('l.course_id')}
    GROUP BY l.id, l.title, l.sort_order, l.content_type, l.duration_minutes
    ORDER BY l.sort_order
  `, [courseId]);

  const deltas = funnelDeltas(rows.map((r) => r.learners_completed));
  return rows.map((r, i) => ({ ...r, lost_from_previous: deltas[i] }));
}
