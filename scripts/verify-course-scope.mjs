#!/usr/bin/env node
/**
 * Prove the reporting filter against the LIVE database.
 *
 * course-scope.test.ts pins the SHAPE of the predicate; only real rows can show
 * that the right courses actually drop out. This script extracts the predicate
 * from the source file rather than restating it, so the check cannot drift from
 * what the app runs — a hand-written copy passes on the cases you thought of and
 * misses the ones you didn't.
 *
 * Read-only. Runs no transaction and writes nothing.
 *
 *   node scripts/verify-course-scope.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Pull the fragment out of the module itself. If someone rewrites the predicate,
// this verification follows it automatically.
const source = readFileSync(join(root, 'src/lib/reports/course-scope.ts'), 'utf8');
const match = source.match(/export const REPORTED_COURSE_IDS = `([\s\S]*?)`;/);
if (!match) {
  console.error('Could not extract REPORTED_COURSE_IDS from course-scope.ts — has it been renamed?');
  process.exit(1);
}
const REPORTED = match[1];

// `sslmode` in the URL overrides the ssl object below and fails Aiven's chain
// with SELF_SIGNED_CERT_IN_CHAIN, so strip it wherever it appears.
const env = readFileSync(join(root, '.env.local'), 'utf8');
const urlLine = env.match(/^DATABASE_URL=(.*)$/m);
if (!urlLine) {
  console.error('DATABASE_URL not found in .env.local');
  process.exit(1);
}
const url = urlLine[1]
  .trim()
  .replace(/^["']|["']$/g, '')
  .replace(/([?&])sslmode=[^&]*(&|$)/, (_s, a, b) => (b ? a : ''))
  .replace(/[?&]$/, '');

const pool = new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });

let failures = 0;
function check(label, ok, detail) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

try {
  const { rows } = await pool.query(`
    SELECT COALESCE(cat.name, '(no category)') AS category,
           co.title,
           co.is_mandatory,
           co.id IN ${REPORTED} AS reported
      FROM courses co
      LEFT JOIN categories cat ON cat.id = co.category_id
     WHERE co.is_published = true
     ORDER BY reported DESC, category, co.title
  `);

  console.log('\nPublished courses by reporting state\n');
  console.table(
    rows.map((r) => ({
      state: r.reported ? 'REPORTED' : 'excluded',
      category: r.category,
      title: r.title,
      mandatory: r.is_mandatory,
    }))
  );

  const reported = rows.filter((r) => r.reported);
  const excluded = rows.filter((r) => !r.reported);

  console.log('\nAssertions\n');

  check(
    'at least one course is excluded',
    excluded.length > 0,
    `${excluded.length} excluded, ${reported.length} reported`
  );

  // The trap the COALESCE exists for. All three NULL-category courses are
  // mandatory, so losing them would corrupt compliance reporting silently.
  const orphans = rows.filter((r) => r.category === '(no category)');
  check(
    'every course with NO category is still reported',
    orphans.length > 0 && orphans.every((r) => r.reported),
    `${orphans.filter((r) => r.reported).length}/${orphans.length} kept`
  );

  // A mandatory course must never fall out of reporting by accident: compliance
  // is the one section where a missing row reads as "nothing required".
  const droppedMandatory = excluded.filter((r) => r.is_mandatory);
  check(
    'no MANDATORY course is excluded',
    droppedMandatory.length === 0,
    droppedMandatory.map((r) => r.title).join(', ') || 'none'
  );

  // Every excluded course must come from a flagged category — never from a
  // title match, and never from a category that was flagged by accident.
  const { rows: flagged } = await pool.query(
    `SELECT name FROM categories WHERE exclude_from_reports = true ORDER BY name`
  );
  check(
    'excluded courses all sit in an explicitly flagged category',
    excluded.every((r) => flagged.some((f) => f.name === r.category)),
    `flagged: ${flagged.map((f) => f.name).join(', ') || 'none'}`
  );

  // The five retired courses whose titles do not contain "QLIK" are the whole
  // reason this is category-driven. Assert they are genuinely excluded.
  const untitled = excluded.filter((r) => !/qlik/i.test(r.title));
  check(
    'retired courses without the vendor name in the title are excluded too',
    untitled.length > 0,
    `${untitled.length} such course(s): ${untitled.map((r) => r.title).join('; ')}`
  );

  console.log(
    failures === 0
      ? '\nAll assertions passed.\n'
      : `\n${failures} assertion(s) FAILED.\n`
  );
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error('verify-course-scope failed:', error.code || '', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
