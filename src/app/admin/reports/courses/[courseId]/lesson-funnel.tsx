'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable, type Column } from '@/components/reports/data-table';
import { MiniBar } from '@/components/reports/charts';
import { formatDuration } from '@/lib/learning-time';
import { percent } from '@/lib/reports/metrics';
import type { LessonFunnelRow } from '@/lib/reports/types';
import { cn } from '@/lib/utils';

/**
 * Where the course loses people, lesson by lesson.
 *
 * The Courses tab names only the single worst lesson. That is the right amount
 * of detail for a table of twenty courses and the wrong amount once you are
 * looking at one of them: a course that sheds two learners at every step has
 * the same "biggest drop-off" as one that sheds eight at a single cliff, and
 * they need completely different fixes.
 *
 * The denominator is the number of learners who finished lesson 1, not the
 * enrolment count — a funnel is measured from the top of the funnel.
 */
export function LessonFunnel({ lessons }: { lessons: LessonFunnelRow[] }) {
  const base = lessons[0]?.learners_completed ?? 0;
  const worst = Math.max(0, ...lessons.map((l) => l.lost_from_previous));

  const columns: Column<LessonFunnelRow>[] = [
    {
      key: 'lesson',
      header: 'Lesson',
      sortValue: (r) => r.sort_order,
      cell: (r) => (
        <div className="min-w-0 max-w-[24rem]">
          <p className="truncate font-medium text-white">
            <span className="text-slate-500">L{r.sort_order}</span> {r.title}
          </p>
          <p className="truncate text-xs text-slate-500">
            {r.content_type} · {r.duration_minutes} min declared
          </p>
        </div>
      ),
    },
    {
      key: 'started',
      header: 'Opened',
      align: 'right',
      sortValue: (r) => r.learners_started,
      cell: (r) => <span className="text-slate-300">{r.learners_started}</span>,
    },
    {
      key: 'completed',
      header: 'Finished',
      sortValue: (r) => r.learners_completed,
      cell: (r) => (
        <div className="min-w-[7rem]">
          <div className="flex justify-between text-xs">
            <span className="text-slate-400">{r.learners_completed}</span>
            <span className="tabular-nums text-slate-300">{percent(r.learners_completed, base)}%</span>
          </div>
          <MiniBar percent={percent(r.learners_completed, base)} className="mt-1" />
        </div>
      ),
    },
    {
      key: 'lost',
      header: 'Lost here',
      align: 'right',
      sortValue: (r) => r.lost_from_previous,
      cell: (r) =>
        r.lost_from_previous === 0 ? (
          <span className="text-slate-600">—</span>
        ) : (
          <span
            className={cn(
              r.lost_from_previous === worst ? 'font-medium text-red-400' : 'text-amber-400'
            )}
            title={
              r.lost_from_previous === worst
                ? 'The biggest drop-off — this is the lesson named on the Courses tab'
                : undefined
            }
          >
            −{r.lost_from_previous}
          </span>
        ),
    },
    {
      key: 'time',
      header: 'Measured time',
      align: 'right',
      secondary: true,
      sortValue: (r) => r.measured_seconds,
      cell: (r) =>
        r.measured_seconds > 0 ? (
          <span className="text-slate-300">{formatDuration(r.measured_seconds)}</span>
        ) : (
          <span className="text-slate-600">—</span>
        ),
    },
  ];

  return (
    <Card id="funnel" className="bg-slate-800/50 border-slate-700 scroll-mt-6">
      <CardHeader className="pb-2">
        <CardTitle className="text-white text-base">Lesson funnel</CardTitle>
        <CardDescription className="text-slate-400">
          How many learners reach each lesson, in order. &ldquo;Lost here&rdquo; is the fall from the
          lesson before — the largest one is what the Courses tab reports as the biggest drop-off.
          Percentages are against the {base} learner{base === 1 ? '' : 's'} who finished lesson 1.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <DataTable
          columns={columns}
          rows={lessons}
          rowKey={(r) => r.lesson_id}
          initialSort="lesson"
          initialDirection="asc"
          emptyMessage="This course has no lessons yet"
        />
      </CardContent>
    </Card>
  );
}
