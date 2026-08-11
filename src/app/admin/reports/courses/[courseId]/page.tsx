'use client';

import { Suspense, use, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { StatTile } from '@/components/reports/stat-tile';
import { canExportData } from '@/lib/permissions';
import { formatDuration } from '@/lib/learning-time';
import { formatDays } from '@/lib/reports/metrics';
import type { CourseDetail } from '@/lib/reports/types';
import type { User } from '@/lib/types';
import { LessonFunnel } from './lesson-funnel';
import { RosterTable } from './roster-table';

/**
 * Course drill-down: the detail behind one row of the Courses tab.
 *
 * A real page rather than a modal so the URL is shareable — HR asking "who
 * still has not done the security course" wants to send the answer, not
 * describe how to click to it.
 *
 * The cohort toggle travels in the query string. Losing it here is not a
 * cosmetic bug: the roster would silently contain a different set of people
 * from the row the reader clicked, with nothing on either screen to say so.
 */
export default function CourseReportDetailPage({
  params,
}: {
  params: Promise<{ courseId: string }>;
}) {
  // useSearchParams needs a Suspense boundary above it. The admin segment is
  // dynamically rendered anyway (the layout reads the session cookie), so this
  // fallback should never actually paint — it is here so a future change to how
  // this segment renders cannot turn into a build failure.
  return (
    <Suspense fallback={<PageSkeleton />}>
      <CourseReportDetail params={params} />
    </Suspense>
  );
}

function CourseReportDetail({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = use(params);
  const searchParams = useSearchParams();
  const includeInactive = searchParams.get('includeInactive') === '1';
  const scopeQs = includeInactive ? '?includeInactive=1' : '';

  const [detail, setDetail] = useState<CourseDetail | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/reports/courses/${courseId}${scopeQs}`);
      const body = await res.json();
      if (!res.ok || !body.success) {
        throw new Error(
          res.status === 404
            ? 'This course is not in the reports — it may be unpublished or in a retired subject area.'
            : body.error || 'Failed to load the course report'
        );
      }
      setDetail(body.data as CourseDetail);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the course report');
    } finally {
      setLoading(false);
    }
  }, [courseId, scopeQs]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    fetch('/api/profile')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setUser(d?.user ?? null))
      .catch(() => setUser(null));
  }, []);

  const handleExport = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams({ view: 'course-roster', courseId });
      if (includeInactive) params.set('includeInactive', '1');
      const res = await fetch(`/api/admin/reports/export?${params}`);
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `lms-course-roster-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError('Export failed — this requires Super Admin or Auditor access.');
    } finally {
      setExporting(false);
    }
  };

  if (loading) return <PageSkeleton />;

  if (error || !detail) {
    return (
      <div className="space-y-4">
        <BackLink scopeQs={scopeQs} />
        <div className="rounded-md border border-red-800 bg-red-950/40 p-4 text-sm text-red-300">
          {error ?? 'Course not found'}
        </div>
      </div>
    );
  }

  const { course, roster, lessons, assigned_not_enrolled } = detail;

  return (
    <div className="space-y-6">
      <BackLink scopeQs={scopeQs} />

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-3xl font-bold text-white">{course.title}</h1>
            {course.is_mandatory && (
              <Badge variant="outline" className="border-amber-500 text-amber-400">
                Required
              </Badge>
            )}
            {!course.is_published && (
              <Badge variant="outline" className="border-slate-600 text-slate-400">
                Draft
              </Badge>
            )}
          </div>
          <p className="mt-1 text-slate-400">
            {course.category_name || 'Uncategorised'} · {course.lesson_count} lessons ·{' '}
            {course.declared_minutes} min declared
          </p>
        </div>
        {canExportData(user) && (
          <Button
            variant="outline"
            onClick={handleExport}
            disabled={exporting}
            className="border-slate-600 text-slate-300"
          >
            {exporting ? 'Exporting...' : 'Export roster CSV'}
          </Button>
        )}
      </div>

      {/*
        Same sentence as the Reports index, for the same reason: a filtered
        report and an unfiltered one look identical, and a roster is exactly
        where that ambiguity puts the wrong name in front of HR.
      */}
      <p className="text-xs text-slate-500">
        {includeInactive
          ? 'Including former employees.'
          : 'Showing current employees only. Employment status syncs nightly from Time-Off at 03:00 Central.'}
      </p>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/* Every figure here is a field of the CourseRow the Courses tab
            rendered — not a second calculation that could disagree with it. */}
        <StatTile
          label="Enrolled"
          value={course.enrollments}
          hint={`${course.learners_started} have opened a lesson`}
        />
        <StatTile
          label="Completed"
          value={course.completions}
          tone={course.completion_rate >= 70 ? 'good' : course.completion_rate >= 40 ? 'warn' : 'bad'}
          hint={`${course.completion_rate}% completion rate`}
        />
        <StatTile
          label="Median pace"
          value={formatDays(course.median_days_to_complete)}
          hint="Enrolment to completion"
        />
        <StatTile
          label="Quiz pass rate"
          value={course.quizzes_taken === 0 ? '—' : `${course.quiz_pass_rate}%`}
          tone={course.quizzes_taken === 0 ? 'default' : course.quiz_pass_rate >= 70 ? 'good' : 'warn'}
          hint={
            course.quizzes_taken === 0
              ? 'No attempts yet'
              : `${course.quizzes_passed} of ${course.quizzes_taken} attempts`
          }
        />
        <StatTile
          label="Credited time"
          value={formatDuration(course.credited_seconds)}
          hint="Authored duration of finished lessons"
        />
        <StatTile
          label="Measured time"
          value={course.measured_seconds > 0 ? formatDuration(course.measured_seconds) : '—'}
          tone={course.measured_seconds > 0 ? 'default' : 'warn'}
          hint={course.measured_seconds > 0 ? 'Observed time on task' : 'Collecting since 29 Jul 2026'}
        />
        <StatTile
          label="Effort ratio"
          value={course.effort_ratio === null ? '—' : `${course.effort_ratio}×`}
          tone={
            course.effort_ratio === null
              ? 'default'
              : course.effort_ratio > 1.5
              ? 'warn'
              : course.effort_ratio < 0.5
              ? 'bad'
              : 'good'
          }
          hint="Measured ÷ authored duration"
        />
        <StatTile
          label="Biggest drop-off"
          value={course.drop_off === null ? 'None' : `−${course.drop_off.lostLearners}`}
          tone={course.drop_off === null ? 'good' : 'warn'}
          hint={course.drop_off === null ? 'No lesson loses learners' : `L${course.drop_off.sort_order}: ${course.drop_off.title}`}
        />
      </div>

      {assigned_not_enrolled > 0 && (
        // Extra to the "Enrolled" tile, never folded into it — that tile has to
        // keep matching the Courses tab. For a mandatory course these are the
        // most actionable people on the page, so they are stated, not hidden.
        <div className="rounded-md border border-amber-800/60 bg-amber-950/20 p-3 text-sm text-amber-300">
          {assigned_not_enrolled} learner{assigned_not_enrolled === 1 ? ' is' : 's are'} required to
          take this course but {assigned_not_enrolled === 1 ? 'has' : 'have'} never enrolled. They
          are listed below as <span className="font-medium">Not enrolled</span> and are additional to
          the {course.enrollments} enrolled above.
        </div>
      )}

      <RosterTable rows={roster} />
      <LessonFunnel lessons={lessons} />
    </div>
  );
}

function PageSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-8 w-64 bg-slate-800" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 bg-slate-800" />
        ))}
      </div>
      <Skeleton className="h-64 bg-slate-800" />
    </div>
  );
}

function BackLink({ scopeQs }: { scopeQs: string }) {
  return (
    <Link
      href={`/admin/reports${scopeQs}`}
      className="inline-flex items-center gap-1 text-sm text-slate-400 hover:text-white"
    >
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
      Back to reports
    </Link>
  );
}
