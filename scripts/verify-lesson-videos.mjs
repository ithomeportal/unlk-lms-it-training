#!/usr/bin/env node
/**
 * Probe every lesson video against Vimeo, using the LIVE database.
 *
 * The same check the daily cron runs (/api/cron/verify-videos), available on
 * demand — for confirming a restore right after someone re-uploads, without
 * waiting for tomorrow's run.
 *
 * The classification rules are IMPORTED from src/lib/video-check.ts rather than
 * restated here, so this script cannot drift from what production decides. A
 * hand-written copy passes on the cases you thought of and misses the ones you
 * didn't.
 *
 * Read-only by default; pass --write to record the verdicts in
 * lessons.video_status the way the cron does.
 *
 *   node scripts/verify-lesson-videos.mjs
 *   node scripts/verify-lesson-videos.mjs --write
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WRITE = process.argv.includes('--write');

// Load the REAL rules module instead of restating its rules. video-check.ts is
// TypeScript, so strip the types with esbuild (already present as vitest's
// bundler) and import the result from memory. Node 20 cannot run .ts directly.
const compiled = esbuild.transformSync(readFileSync(join(root, 'src/lib/video-check.ts'), 'utf8'), {
  loader: 'ts',
  format: 'esm',
});
const {
  parseVimeoUrl,
  vimeoProbeUrl,
  probeHeaders,
  videoKey,
  classifyProbe,
  confirmVerdict,
  isImplausible,
  mapWithConcurrency,
} = await import(`data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`);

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

try {
  const { rows } = await pool.query(`
    SELECT l.id, l.title, l.video_url, l.sort_order,
           c.slug AS course_slug, c.title AS course_title
      FROM lessons l
      JOIN courses c ON c.id = l.course_id
     WHERE l.video_url IS NOT NULL AND l.video_url <> ''
     ORDER BY c.slug, l.sort_order
  `);

  const distinct = new Map();
  const skipped = [];
  for (const row of rows) {
    const parsed = parseVimeoUrl(row.video_url);
    if (!parsed) {
      skipped.push(row);
      continue;
    }
    const key = videoKey(parsed);
    if (distinct.has(key)) distinct.get(key).lessons.push(row);
    else distinct.set(key, { url: vimeoProbeUrl(parsed), lessons: [row] });
  }

  // The SAME headers the cron sends. A hand-run that probes without a Referer
  // reports healthy domain-restricted videos as dead and contradicts production
  // — which is the whole reason the rules module is imported rather than copied.
  const appUrl = (env.match(/^NEXT_PUBLIC_APP_URL=(.*)$/m)?.[1] ?? '')
    .trim()
    .replace(/^["']|["']$/g, '') || 'https://lms.unilinkportal.com';
  const headers = probeHeaders(appUrl);
  console.log(`Probing as ${headers.Referer} (Vimeo refuses domain-restricted embeds without it)`);

  async function probe(url) {
    try {
      const res = await fetch(url, {
        headers,
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      return { status: res.status, error: null };
    } catch (error) {
      return { status: null, error: String(error) };
    }
  }

  const entries = [...distinct.entries()];
  console.log(`Probing ${entries.length} distinct videos across ${rows.length} lessons…\n`);

  const firstPass = await mapWithConcurrency(entries, 4, async ([key, entry]) => ({
    key,
    entry,
    verdict: classifyProbe(await probe(entry.url)),
  }));

  // Second, spaced-out look at every suspect. Vimeo returns 403 both for a dead
  // video and for a client it is throttling; only time separates the two.
  const verdicts = [];
  for (const pass of firstPass) {
    if (pass.verdict.status !== 'unavailable') {
      verdicts.push({ ...pass, ...pass.verdict });
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
    verdicts.push({ ...pass, ...confirmVerdict(pass.verdict, classifyProbe(await probe(pass.entry.url))) });
  }

  const broken = verdicts.filter((v) => v.status === 'unavailable');
  const unchecked = verdicts.filter((v) => v.status === 'unchecked');

  for (const v of broken) {
    for (const lesson of v.entry.lessons) {
      console.log(
        ` BROKEN  ${lesson.course_slug} #${lesson.sort_order}  ${lesson.title}\n` +
          `         ${lesson.video_url}  — ${v.detail}`
      );
    }
  }
  for (const v of unchecked) {
    console.log(` ????    ${v.key} — ${v.detail} (verdict left unchanged)`);
  }
  for (const row of skipped) {
    console.log(` SKIP    ${row.course_slug} #${row.sort_order} — not a Vimeo URL: ${row.video_url}`);
  }

  if (WRITE && isImplausible(broken.length, entries.length)) {
    console.error(
      `\nREFUSING TO WRITE: ${broken.length} of ${entries.length} videos look unavailable. ` +
        'That shape means rate limiting or an account-level problem far more often than ' +
        'that many takedowns — re-run later or from another network.'
    );
  } else if (WRITE) {
    for (const status of ['ok', 'unavailable']) {
      const ids = verdicts.filter((v) => v.status === status).flatMap((v) => v.entry.lessons.map((l) => l.id));
      if (ids.length === 0) continue;
      await pool.query(
        `UPDATE lessons SET video_status = $1, video_checked_at = NOW() WHERE id = ANY($2::uuid[])`,
        [status, ids]
      );
      console.log(`\n wrote ${ids.length} lesson(s) as ${status}`);
    }
  }

  const brokenLessons = broken.reduce((n, v) => n + v.entry.lessons.length, 0);
  console.log(
    `\n${entries.length} videos checked — ${broken.length} unavailable ` +
      `(${brokenLessons} lesson(s)), ${unchecked.length} inconclusive, ${skipped.length} skipped.`
  );
  process.exitCode = broken.length > 0 ? 1 : 0;
} catch (error) {
  console.error('verify-lesson-videos failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
