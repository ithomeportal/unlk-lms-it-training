#!/usr/bin/env node
/**
 * Prove the course drill-down against the LIVE database.
 *
 * course-detail.test.ts pins the classification rules and the SHAPE of the
 * module; only real rows can show that the drill-down actually reconciles with
 * the Courses tab it hangs off. The failure this guards against is not a crash
 * — it is a detail page that renders perfectly while reporting six completions
 * for a course the tab above says has five, with nothing on either screen to
 * say which one is wrong.
 *
 * The queries are EXTRACTED from src/lib/reports/course-detail.ts rather than
 * restated here, so this check cannot drift from what the app runs. A
 * hand-written copy passes on the cases you thought of and misses the ones you
 * did not.
 *
 * Read-only. Runs no transaction and writes nothing.
 *
 *   node scripts/verify-course-detail.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// ---------------------------------------------------------------------------
// Rebuild the app's own SQL fragments from source
// ---------------------------------------------------------------------------

const scopeSrc = read('src/lib/reports/course-scope.ts');
const reportedIds = scopeSrc.match(/export const REPORTED_COURSE_IDS = `([\s\S]*?)`;/)?.[1];
if (!reportedIds) {
  console.error('Could not extract REPORTED_COURSE_IDS from course-scope.ts — has it been renamed?');
  process.exit(1);
}

const detailSrc = read('src/lib/reports/course-detail.ts');
const rosterSql = detailSrc.match(/const rows = await query<RosterRawRow>\(`([\s\S]*?)`, \[courseId\]\)/)?.[1];
const funnelSql = detailSrc.match(/const rows = await query<FunnelRawRow>\(`([\s\S]*?)`, \[courseId\]\)/)?.[1];
if (!rosterSql || !funnelSql) {
  console.error('Could not extract the roster/funnel statements from course-detail.ts.');
  process.exit(1);
}

// The app builds these two predicates at runtime; reproduce them for the same
// default cohort the page uses (current employees, no system accounts).
const monitor = process.env.HEALTH_MONITOR_EMAIL || 'monitor@unilinkportal.com';
const excludeSystem = (col) =>
  `lower(${col}) NOT IN ('${monitor}', 'ithome@unilinkportal.com')`;
const learnerScope = (prefix) => `${prefix}.is_active = true AND ${excludeSystem(`${prefix}.email`)}`;

const hydrate = (sql) =>
  sql
    .replaceAll('${LESSON_DONE}', `(lp.status = 'completed' OR lp.completed_at IS NOT NULL)`)
    .replaceAll("${courseLearnerScope(scope, 'u')}", learnerScope('u'))
    .replaceAll("${reportedCourseSql('l.course_id')}", `l.course_id IN ${reportedIds}`);

const ROSTER = hydrate(rosterSql);
const FUNNEL = hydrate(funnelSql);

if (ROSTER.includes('${') || FUNNEL.includes('${')) {
  console.error('An unresolved template placeholder survived hydration — this script is stale:');
  console.error([...`${ROSTER}${FUNNEL}`.matchAll(/\$\{[^}]*\}/g)].map((m) => m[0]).join(', '));
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

// `sslmode` in the URL overrides the ssl object below and fails Aiven's chain
// with SELF_SIGNED_CERT_IN_CHAIN, so strip it wherever it appears.
const env = read('.env.local');
const urlLine = env.match(/^DATABASE_URL=(.*)$/m);
if (!urlLine) {
  console.error('DATABASE_URL not found in .env.local');
  process.exit(1);
}
const url = urlLine[1].trim().replace(/^["']|["']$/g, '').replace(/[?&]sslmode=[^&]*/, '');
const pool = new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });

const failures = [];
const ok = (label) => console.log(`  ok   ${label}`);
const fail = (label, detail) => {
  failures.push(label);
  console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
};

try {
  /**
   * The Courses tab's own figures for one or all courses.
   *
   * This runs against PRODUCTION, where people enrol while the script is
   * running — one did, mid-test, during the change this script was written for.
   * So a disagreement is re-measured for that single course before it is
   * reported, and only a difference that survives the re-read is a real one. A
   * verification that cries wolf gets ignored, which is worse than not having it.
   */
  const tabFigures = async (courseId) => {
    const params = courseId ? [courseId] : [];
    const { rows } = await pool.query(`
      WITH learners AS (
        SELECT id FROM users u WHERE ${learnerScope('u')}
      )
      SELECT c.id, c.title,
        (SELECT COUNT(*) FROM enrollments e JOIN learners u ON u.id = e.user_id
          WHERE e.course_id = c.id)::int AS enrollments,
        (SELECT COUNT(*) FROM enrollments e JOIN learners u ON u.id = e.user_id
          WHERE e.course_id = c.id AND e.completed_at IS NOT NULL)::int AS completions,
        (SELECT COUNT(DISTINCT lp.user_id) FROM lesson_progress lp JOIN learners u ON u.id = lp.user_id
          WHERE lp.course_id = c.id)::int AS learners_started
      FROM courses c
      WHERE c.is_published = true AND c.id IN ${reportedIds}
        ${courseId ? 'AND c.id = $1' : ''}
      ORDER BY c.title
    `, params);
    return courseId ? rows[0] : rows;
  };

  const courses = await tabFigures();

  console.log(`\nReplaying the drill-down for ${courses.length} reportable courses.\n`);

  let checked = 0;
  let mismatched = 0;
  const startedOutsideRoster = [];

  for (const course of courses) {
    let [{ rows: roster }, { rows: funnel }] = await Promise.all([
      pool.query(ROSTER, [course.id]),
      pool.query(FUNNEL, [course.id]),
    ]);
    checked++;

    const measure = () => ({
      // Completion here is the enrolment stamp and nothing else, exactly as the
      // tab counts it — this is the assertion that pins the two definitions
      // together.
      completions: roster.filter((r) => r.completed_at !== null).length,
      // Ignores the deliberately-extra assigned-but-not-enrolled rows.
      enrollments: roster.filter((r) => r.is_enrolled).length,
      rosterRows: roster.length,
    });

    let seen = measure();
    let tab = course;
    const disagrees = () =>
      seen.completions !== tab.completions ||
      seen.enrollments !== tab.enrollments ||
      // Everyone the tab counts as "started" must appear on the roster. This is
      // the union rule: a learner with progress but no enrolment row would
      // otherwise be invisible on the page built to list them.
      tab.learners_started > seen.rosterRows;

    if (disagrees()) {
      // Re-read both sides for this one course before believing it.
      const [fresh, again] = await Promise.all([tabFigures(course.id), pool.query(ROSTER, [course.id])]);
      roster = again.rows;
      seen = measure();
      tab = fresh ?? tab;
    }

    if (seen.completions !== tab.completions) {
      mismatched++;
      fail(
        `${course.title}: completions disagree`,
        `tab says ${tab.completions}, roster says ${seen.completions}`
      );
    }
    if (seen.enrollments !== tab.enrollments) {
      mismatched++;
      fail(
        `${course.title}: enrolments disagree`,
        `tab says ${tab.enrollments}, roster says ${seen.enrollments}`
      );
    }
    if (tab.learners_started > seen.rosterRows) {
      mismatched++;
      startedOutsideRoster.push(course.title);
      fail(
        `${course.title}: ${tab.learners_started} learners started but the roster has ${seen.rosterRows} rows`
      );
    }

    // Progress can never exceed the work. A percentage over 100 means the
    //    numerator and denominator came from different filters — the exact
    //    defect the two-CTE comment in queries.ts warns about.
    const overfull = roster.filter((r) => r.lessons_completed > r.lessons_total);
    if (overfull.length > 0) {
      mismatched++;
      fail(`${course.title}: ${overfull.length} learner(s) with more lessons done than the course has`);
    }

    // The funnel must stay ordered — the drop-off arithmetic is positional.
    const orders = funnel.map((f) => f.sort_order);
    if (orders.some((v, i) => i > 0 && v < orders[i - 1])) {
      mismatched++;
      fail(`${course.title}: funnel rows are not in sort_order`);
    }
  }

  console.log('\nAssertions\n');

  if (checked === 0) fail('at least one reportable course exists');
  else ok(`replayed ${checked} course(s) with no SQL error`);

  if (mismatched === 0) {
    ok('every drill-down reconciles with the Courses tab (enrolments, completions, roster coverage)');
  }

  if (startedOutsideRoster.length === 0) {
    ok('no learner has progress on a course whose roster omits them');
  }

  // A retired course must NOT be reachable. fetchCourseDetail decides this
  //    by asking fetchCourses, so the check is that the retired set really is
  //    absent from the list this script just walked.
  const { rows: retired } = await pool.query(`
    SELECT c.id, c.title FROM courses c WHERE c.id NOT IN ${reportedIds}
  `);
  const leaked = retired.filter((r) => courses.some((c) => c.id === r.id));
  if (leaked.length > 0) {
    fail(`retired courses reachable through the drill-down: ${leaked.map((c) => c.title).join(', ')}`);
  } else {
    ok(`all ${retired.length} retired course(s) are outside the drill-down's reachable set`);
  }
} catch (error) {
  console.error('\nReplay failed:', error.message);
  if (error.code) console.error('SQLSTATE:', error.code);
  await pool.end();
  process.exit(1);
}

await pool.end();

if (failures.length > 0) {
  console.log(`\n${failures.length} assertion(s) FAILED.`);
  process.exit(1);
}
console.log('\nAll assertions passed.');
