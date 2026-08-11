'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DataTable, type Column } from '@/components/reports/data-table';
import { MiniBar } from '@/components/reports/charts';
import { formatDuration } from '@/lib/learning-time';
import {
  COURSE_LEARNER_CLASS,
  COURSE_LEARNER_LABEL,
  type CourseLearnerRow,
  type CourseLearnerState,
} from '@/lib/reports/types';
import { cn } from '@/lib/utils';

/**
 * "Who is doing this training, and who finished it" — the table the request was
 * about.
 *
 * Clicking a row continues the drill-down into that learner's full history, so
 * course -> student -> course is a loop rather than a dead end.
 */

const FILTERS: { id: 'all' | CourseLearnerState; label: string }[] = [
  { id: 'all', label: 'Everyone' },
  { id: 'in_progress', label: 'In progress' },
  { id: 'completed', label: 'Completed' },
  { id: 'not_started', label: 'Not started' },
  { id: 'not_enrolled', label: 'Not enrolled' },
];

function shortDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function RosterTable({ rows }: { rows: CourseLearnerRow[] }) {
  const router = useRouter();
  const [filter, setFilter] = useState<'all' | CourseLearnerState>('all');

  const counts = useMemo(() => {
    const map = new Map<CourseLearnerState, number>();
    for (const r of rows) map.set(r.state, (map.get(r.state) ?? 0) + 1);
    return map;
  }, [rows]);

  const visible = useMemo(
    () => (filter === 'all' ? rows : rows.filter((r) => r.state === filter)),
    [rows, filter]
  );

  const columns: Column<CourseLearnerRow>[] = [
    {
      key: 'learner',
      header: 'Learner',
      sortValue: (r) => (r.name || r.email).toLowerCase(),
      cell: (r) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-white">
            {r.name || r.email.split('@')[0]}
            {!r.is_active && (
              <Badge
                variant="outline"
                className="ml-2 border-slate-600 text-[10px] text-slate-400"
                title="No longer an active employee in Time-Off"
              >
                Former employee
              </Badge>
            )}
          </p>
          <p className="truncate text-xs text-slate-500">{r.email}</p>
        </div>
      ),
    },
    {
      key: 'state',
      header: 'State',
      sortValue: (r) => r.state,
      cell: (r) => (
        <div className="space-y-1">
          <Badge variant="outline" className={cn('text-xs', COURSE_LEARNER_CLASS[r.state])}>
            {COURSE_LEARNER_LABEL[r.state]}
          </Badge>
          {/* Deliberately NOT counted as completed — see CourseLearnerRow. The
              badge shows the disagreement instead of resolving it silently. */}
          {r.finished_unstamped && (
            <p
              className="text-[10px] text-amber-400"
              title="Every lesson is finished but the enrolment was never stamped complete"
            >
              All lessons done
            </p>
          )}
        </div>
      ),
    },
    {
      key: 'progress',
      header: 'Lesson progress',
      sortValue: (r) => r.progress_percent,
      cell: (r) => (
        <div className="min-w-[7rem]">
          <div className="flex justify-between text-xs">
            <span className="text-slate-400">
              {r.lessons_completed}/{r.lessons_total}
            </span>
            <span className="tabular-nums text-slate-300">{r.progress_percent}%</span>
          </div>
          <MiniBar percent={r.progress_percent} className="mt-1" />
        </div>
      ),
    },
    {
      key: 'credited',
      header: 'Credited time',
      align: 'right',
      sortValue: (r) => r.credited_seconds,
      cell: (r) => <span className="text-slate-300">{formatDuration(r.credited_seconds)}</span>,
    },
    {
      key: 'measured',
      header: 'Measured time',
      align: 'right',
      sortValue: (r) => r.measured_seconds,
      cell: (r) =>
        r.measured_seconds > 0 ? (
          <span className="text-white">{formatDuration(r.measured_seconds)}</span>
        ) : (
          <span className="text-slate-600" title="No time-on-task recorded yet">
            —
          </span>
        ),
    },
    {
      key: 'quiz',
      header: 'Quiz',
      align: 'right',
      secondary: true,
      sortValue: (r) => r.best_quiz_score,
      cell: (r) =>
        r.quizzes_taken === 0 ? (
          <span className="text-slate-600">—</span>
        ) : (
          <span>
            <span className={cn(r.quizzes_passed > 0 ? 'text-green-400' : 'text-amber-400')}>
              {r.best_quiz_score === null ? '—' : `${Math.round(r.best_quiz_score)}%`}
            </span>
            <span className="block text-xs text-slate-500">
              {r.quizzes_taken} attempt{r.quizzes_taken === 1 ? '' : 's'}
            </span>
          </span>
        ),
    },
    {
      key: 'enrolled',
      header: 'Enrolled',
      align: 'right',
      secondary: true,
      sortValue: (r) => (r.enrolled_at ? new Date(r.enrolled_at).getTime() : null),
      cell: (r) => <span className="text-slate-400">{shortDate(r.enrolled_at)}</span>,
    },
    {
      key: 'completed',
      header: 'Completed',
      align: 'right',
      sortValue: (r) => (r.completed_at ? new Date(r.completed_at).getTime() : null),
      cell: (r) =>
        r.completed_at ? (
          <span>
            <span className="text-slate-300">{shortDate(r.completed_at)}</span>
            {r.days_to_complete !== null && (
              <span className="block text-xs text-slate-500">
                {r.days_to_complete === 0 ? 'same day' : `${r.days_to_complete}d`}
              </span>
            )}
          </span>
        ) : (
          <span className="text-slate-600">—</span>
        ),
    },
    {
      key: 'idle',
      header: 'Last active',
      align: 'right',
      secondary: true,
      sortValue: (r) => (r.days_since_activity === null ? null : -r.days_since_activity),
      cell: (r) =>
        r.days_since_activity === null ? (
          <span className="text-slate-600">Never</span>
        ) : (
          <span
            className={cn(
              r.days_since_activity > 30
                ? 'text-red-400'
                : r.days_since_activity > 14
                ? 'text-amber-400'
                : 'text-slate-300'
            )}
          >
            {r.days_since_activity === 0 ? 'Today' : `${r.days_since_activity}d ago`}
          </span>
        ),
    },
  ];

  return (
    <Card className="bg-slate-800/50 border-slate-700">
      <CardHeader className="pb-2">
        <CardTitle className="text-white text-base">Learners on this course</CardTitle>
        <CardDescription className="text-slate-400">
          Lesson progress is out of every lesson in the course, not just the ones opened. Click a row
          for that learner&rsquo;s full activity history.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {FILTERS.map((f) => {
            const count = f.id === 'all' ? rows.length : counts.get(f.id) ?? 0;
            // A filter chip for a state nobody is in is noise — and "Not
            // enrolled" only exists at all for a mandatory course.
            if (f.id !== 'all' && count === 0) return null;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                aria-pressed={filter === f.id}
                className={cn(
                  'rounded-full border px-3 py-1 text-xs transition-colors',
                  filter === f.id
                    ? 'border-blue-500 bg-blue-500/10 text-white'
                    : 'border-slate-700 text-slate-400 hover:text-slate-200'
                )}
              >
                {f.label} <span className="tabular-nums text-slate-500">{count}</span>
              </button>
            );
          })}
        </div>

        <DataTable
          columns={columns}
          rows={visible}
          rowKey={(r) => r.user_id}
          initialSort="progress"
          onRowClick={(r) => router.push(`/admin/analytics/${r.user_id}`)}
          emptyMessage="Nobody matches this filter"
        />
      </CardContent>
    </Card>
  );
}
