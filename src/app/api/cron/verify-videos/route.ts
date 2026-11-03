import { NextRequest, NextResponse } from 'next/server';
import { sendGraphMail } from '@/lib/graph-mail';
import { query, execute } from '@/lib/db';
import { isAllowedEmail } from '@/lib/auth';
import {
  parseVimeoUrl,
  vimeoProbeUrl,
  probeHeaders,
  videoKey,
  classifyProbe,
  confirmVerdict,
  isImplausible,
  isInformative,
  shouldAlert,
  newlyBroken,
  mapWithConcurrency,
  type VideoStatus,
} from '@/lib/video-check';

/**
 * Daily lesson-video verification.
 *
 * Why: on 2026-08-11 a learner reported Onboarding Module 1 "no se ve".
 * Probing all 224 lesson videos found 25 answering HTTP 403 on Vimeo —
 * every video in onboarding modules 1, 2 and 3, the mandatory new-hire path.
 * Nothing had noticed. /api/health/deep renders those very pages and asserts
 * their text, and it was green throughout: a dead <iframe> still renders a
 * perfect page. The failure lived in a third-party frame, which is precisely
 * where a page-level check cannot look.
 *
 * This route looks there. It writes `lessons.video_status`, which the course
 * viewer uses to show an honest notice instead of Vimeo's black error box, and
 * which /admin/courses/<id>/lessons badges so the fix has an obvious home.
 *
 * Schedule: daily via vercel.json. NOT every 15 minutes like the health check —
 * this makes ~224 outbound requests, and a video that disappears is not an
 * event that needs quarter-hourly resolution. The clock is UTC; nothing here
 * depends on local time, unlike the digest and roster crons that live in n8n.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET`, byte-identical to
 * /api/health/deep, /api/reports/weekly-digest and /api/cron/timeoff-sync.
 *
 * Failure policy, deliberately matching /api/health/deep:
 *   * every unit of work has its OWN try/catch — one bad probe or one failed
 *     UPDATE must never cancel the rest, which is exactly how a single failing
 *     statement once hid a multi-day outage on a sibling project;
 *   * the response is NON-200 whenever a video is unavailable, so the run shows
 *     red in Vercel rather than a green run hiding a red body. It goes green
 *     again by itself once the videos are restored on Vimeo.
 *
 * The email, by contrast, fires only on CHANGE (see `shouldAlert`): a daily
 * "still 25 broken" message would be filtered within a week, taking the next
 * real break with it.
 *
 * Two passes, not one. Vimeo answers 403 both for a dead video and for a client
 * it is throttling, so a single sweep cannot tell them apart — the first build
 * of this route, pointed at /video/{id}/config, reported 120 of 218 videos dead
 * when only 25 were. Every suspected failure is therefore re-probed on its own,
 * spaced out, and only a repeat failure is written. A run where more than half
 * the library looks broken is disbelieved outright and reported as inconclusive
 * rather than stamped across every lesson.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ALERT_EMAIL = process.env.HEALTH_ALERT_EMAIL || 'ithome@unilinkportal.com';
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://lms.unilinkportal.com';
const CONCURRENCY = 4;
const PROBE_TIMEOUT_MS = 10_000;
/** Spacing between confirmation probes — deliberately unhurried, so the second
 *  look is not throttled by the first pass that produced the suspicion. */
const CONFIRM_DELAY_MS = 750;

interface LessonRow {
  id: string;
  title: string;
  video_url: string | null;
  video_status: VideoStatus;
  course_slug: string;
  course_title: string;
  sort_order: number;
}

interface BrokenLesson {
  key: string;
  lesson: string;
  course: string;
  slug: string;
  url: string;
  detail: string;
}

/**
 * One HTTP probe, fully isolated: it resolves, it never throws.
 *
 * The headers are not optional decoration — a domain-restricted video answers
 * 403 to a request that arrives without a `Referer`, which is indistinguishable
 * from a deleted video and is exactly how 28 healthy onboarding videos were
 * declared dead on 2026-08-12. See `probeHeaders` in src/lib/video-check.ts.
 */
async function probe(
  url: string,
  headers: Record<string, string>
): Promise<{ status: number | null; error: string | null }> {
  try {
    const res = await fetch(url, {
      headers,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return { status: res.status, error: null };
  } catch (error) {
    const e = error as { name?: string; code?: string; message?: string };
    return { status: null, error: `${e.name || e.code || 'error'}: ${e.message || String(error)}` };
  }
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();

  // The origin every probe presents as. Built once and up front: if APP_URL is
  // malformed this must fail loudly here, not degrade into header-less probes
  // that mark healthy videos dead — the exact failure of 2026-08-12.
  let headers: Record<string, string>;
  try {
    headers = probeHeaders(APP_URL);
  } catch {
    console.error(`verify-videos: NEXT_PUBLIC_APP_URL is not a valid URL (${APP_URL})`);
    return NextResponse.json(
      { success: false, error: 'NEXT_PUBLIC_APP_URL is not a valid URL — refusing to probe' },
      { status: 500 }
    );
  }

  // --- 1. Read every lesson that claims to have a video ---------------------
  let lessons: LessonRow[];
  try {
    lessons = await query<LessonRow>(`
      SELECT l.id, l.title, l.video_url, l.video_status,
             l.sort_order, c.slug AS course_slug, c.title AS course_title
        FROM lessons l
        JOIN courses c ON c.id = l.course_id
       WHERE l.video_url IS NOT NULL AND l.video_url <> ''
       ORDER BY c.slug, l.sort_order
    `);
  } catch (error) {
    console.error('verify-videos: could not read lessons:', error);
    return NextResponse.json(
      { success: false, error: 'failed to read lessons' },
      { status: 500 }
    );
  }

  // What was already known to be broken, BEFORE this run overwrites it. The
  // alert compares against this; without it every run looks like a new break.
  const previousBroken = lessons
    .filter((l) => l.video_status === 'unavailable')
    .map((l) => {
      const parsed = parseVimeoUrl(l.video_url);
      return parsed ? videoKey(parsed) : l.id;
    });

  // --- 2. Probe each DISTINCT video once ------------------------------------
  // One Qlik video is used by two courses; probing per lesson would double the
  // requests and could give the same video two different verdicts.
  const distinct = new Map<string, { url: string; lessons: LessonRow[] }>();
  const skipped: { lesson: string; course: string; url: string }[] = [];

  for (const lesson of lessons) {
    const parsed = parseVimeoUrl(lesson.video_url);
    if (!parsed) {
      // Not a Vimeo URL. Left `unchecked` on purpose — reported here rather
      // than guessed at, because a wrong guess shows a learner a false notice.
      skipped.push({
        lesson: lesson.title,
        course: lesson.course_slug,
        url: lesson.video_url ?? '',
      });
      continue;
    }
    const key = videoKey(parsed);
    const entry = distinct.get(key);
    if (entry) entry.lessons.push(lesson);
    else distinct.set(key, { url: vimeoProbeUrl(parsed), lessons: [lesson] });
  }

  const entries = [...distinct.entries()];
  const firstPass = await mapWithConcurrency(entries, CONCURRENCY, async ([key, entry]) => {
    const result = await probe(entry.url, headers);
    return { key, entry, verdict: classifyProbe(result) };
  });

  // Second pass, one at a time and spaced out: a 403 from a throttled Vimeo is
  // byte-identical to a 403 from a deleted video, and only time tells them
  // apart. Normal runs confirm a handful of videos; a run with hundreds of
  // suspects is the throttled shape, and the tripwire below catches it.
  const verdicts = [];
  // Confirmation is serial, so it needs a budget: without one, a throttled run
  // with hundreds of suspects would run past maxDuration and be killed
  // mid-flight — writing nothing, alerting nobody, and looking like a run that
  // never happened. Whatever is left when the budget runs out stays `unchecked`.
  const confirmDeadline = startedAt + (maxDuration - 15) * 1000;
  for (const pass of firstPass) {
    if (pass.verdict.status !== 'unavailable') {
      verdicts.push({ ...pass, ...pass.verdict });
      continue;
    }
    if (Date.now() > confirmDeadline) {
      verdicts.push({
        ...pass,
        status: 'unchecked' as VideoStatus,
        detail: 'suspected unavailable, but the confirmation budget ran out — verdict left unchanged',
      });
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, CONFIRM_DELAY_MS));
    const second = classifyProbe(await probe(pass.entry.url, headers));
    verdicts.push({ ...pass, ...confirmVerdict(pass.verdict, second) });
  }

  // --- 3. Write the verdicts -------------------------------------------------
  // `unchecked` verdicts carry no information, so they are NOT written: the
  // previous verdict must survive a rate limit or a Vimeo outage untouched.
  const byStatus: Record<'ok' | 'unavailable', string[]> = { ok: [], unavailable: [] };
  const broken: BrokenLesson[] = [];
  const inconclusive: { video: string; detail: string }[] = [];

  for (const v of verdicts) {
    if (v.status === 'unchecked') {
      inconclusive.push({ video: v.key, detail: v.detail });
      continue;
    }
    for (const lesson of v.entry.lessons) {
      byStatus[v.status].push(lesson.id);
      if (v.status === 'unavailable') {
        broken.push({
          key: v.key,
          lesson: lesson.title,
          course: lesson.course_title,
          slug: lesson.course_slug,
          url: lesson.video_url ?? '',
          detail: v.detail,
        });
      }
    }
  }

  // Tripwire: disbelieve a result that says most of the library died at once.
  // That shape is far more likely to be us being throttled or an account-level
  // event than 100+ independent takedowns — and stamping `unavailable` across
  // every lesson would put a false notice in front of every learner. The run
  // still reports and still fails; it just refuses to write.
  const distinctBroken = new Set(broken.map((b) => b.key)).size;
  const implausible = isImplausible(distinctBroken, entries.length);
  if (implausible) {
    console.error(
      `verify-videos: ${distinctBroken}/${entries.length} videos look unavailable — ` +
        'treating the run as inconclusive and writing nothing'
    );
    byStatus.ok = [];
    byStatus.unavailable = [];
  }

  let writeError: string | null = null;
  for (const status of ['ok', 'unavailable'] as const) {
    const ids = byStatus[status];
    if (ids.length === 0) continue;
    // Its own try: a failed UPDATE of one group must not abandon the other.
    try {
      await execute(
        `UPDATE lessons SET video_status = $1, video_checked_at = NOW() WHERE id = ANY($2::uuid[])`,
        [status, ids]
      );
    } catch (error) {
      writeError = (error as Error).message;
      console.error(`verify-videos: failed to record ${status} verdicts:`, error);
    }
  }

  // --- 4. Alert only on a change --------------------------------------------
  const currentBroken = [...new Set(broken.map((b) => b.key))];
  const justBroke = newlyBroken(previousBroken, currentBroken);
  const confirmedOk = verdicts.filter((v) => v.status === 'ok').map((v) => v.key);
  // A run that could not check anything proves nothing. Vimeo rate-limited all
  // 218 probes once, and an earlier version read the resulting empty broken
  // list as "everything recovered" and mailed a false all-clear.
  const informative = isInformative(confirmedOk.length, inconclusive.length, entries.length);
  let alerted = false;

  // An implausible run is never turned into a per-video alert: listing 200
  // "newly broken" videos would bury the one real break inside the noise it
  // came with. It gets its own message, and because the cron is daily that is
  // at most one a day.
  if (implausible) {
    try {
      if (isAllowedEmail(ALERT_EMAIL)) {
        const { error: mailError } = await sendGraphMail({
          to: ALERT_EMAIL,
          subject: '[LMS] lesson-video check could not be trusted',
          html: `<div style="font-family:Arial,sans-serif;max-width:640px;">
                   <h2 style="color:#9b2c2c;">Video verification was inconclusive</h2>
                   <p>${distinctBroken} of ${entries.length} videos failed to play on this run.
                      A number that large is far more likely to be rate limiting or an
                      account-level problem on Vimeo than that many individual takedowns,
                      so <strong>nothing was written</strong> and no learner sees a new notice.</p>
                   <p>Worth checking by hand: the Vimeo account status, and
                      <code>node scripts/verify-lesson-videos.mjs</code> from a different network.</p>
                 </div>`,
        });
        // Graph returns { error } rather than throwing; a failed send must not count as alerted.
        if (mailError) throw new Error(mailError.message);
        alerted = true;
      }
    } catch (error) {
      console.error('verify-videos: inconclusive-run alert failed:', error);
    }
  } else if (informative && shouldAlert(previousBroken, currentBroken, confirmedOk)) {
    try {
      // HEALTH_ALERT_EMAIL is an unvalidated env var — a typo'd Vercel value
      // would mail outside the tenant with no code change.
      if (isAllowedEmail(ALERT_EMAIL)) {
        const recovered = currentBroken.length === 0;
        const rows = broken
          .filter((b) => justBroke.includes(b.key))
          .map(
            (b) =>
              `<li><strong>${b.course}</strong> — ${b.lesson}<br>
               <a href="${APP_URL}/courses/${b.slug}">${APP_URL}/courses/${b.slug}</a><br>
               <code style="font-size:12px;color:#4a5568;">${b.url}</code></li>`
          )
          .join('');

        const { error: mailError } = await sendGraphMail({
          to: ALERT_EMAIL,
          subject: recovered
            ? '[LMS] all lesson videos are playable again'
            : `[LMS] ${justBroke.length} lesson video(s) stopped playing`,
          html: recovered
            ? `<div style="font-family:Arial,sans-serif;max-width:640px;">
                 <h2 style="color:#276749;">All lesson videos are playable again</h2>
                 <p>Every video on ${APP_URL} answered normally on this run.</p>
               </div>`
            : `<div style="font-family:Arial,sans-serif;max-width:640px;">
                 <h2 style="color:#9b2c2c;">Lesson videos stopped playing</h2>
                 <p>${justBroke.length} video(s) newly unavailable;
                    ${currentBroken.length} unavailable in total out of
                    ${entries.length} checked.</p>
                 <ul>${rows}</ul>
                 <p>Learners now see a "video unavailable" notice instead of a black
                    player, and the lesson text still works. Fixing this is a Vimeo
                    action, in this order:</p>
                 <ol>
                   <li><strong>Check privacy before re-uploading anything.</strong> In
                       Vimeo, open the video → Settings → Privacy → <em>Where can this
                       be embedded</em>. If it is restricted to specific domains,
                       <code>lms.unilinkportal.com</code> must be on the list. A
                       domain-restricted video is refused exactly like a deleted one.</li>
                   <li>Check the video still exists and is not set to Private.</li>
                   <li>Only if it is genuinely gone: re-upload, then paste the new URL
                       in <a href="${APP_URL}/admin/courses">Admin → Courses → Lessons</a>.</li>
                 </ol>
                 <p style="color:#718096;font-size:12px;">
                    No further email until the broken set changes again.</p>
               </div>`,
        });
        // Graph returns { error } rather than throwing; a failed send must not count as alerted.
        if (mailError) throw new Error(mailError.message);
        alerted = true;
      }
    } catch (error) {
      console.error('verify-videos: alert email failed:', error);
    }
  }

  // `informative` is part of success on purpose: a run that verified nothing is
  // not a passing run, and must not show green in Vercel next to a dark module.
  const ok = currentBroken.length === 0 && !writeError && !implausible && informative;

  return NextResponse.json(
    {
      success: ok,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      lessonsWithVideo: lessons.length,
      distinctVideos: entries.length,
      unavailable: currentBroken.length,
      newlyUnavailable: implausible ? 0 : justBroke.length,
      confirmedPlayable: confirmedOk.length,
      implausible,
      informative,
      inconclusive,
      skipped,
      alerted,
      writeError,
      broken,
    },
    // Non-200 while anything is broken: a green cron run must never sit on top
    // of a dark mandatory module.
    { status: ok ? 200 : 500 }
  );
}
