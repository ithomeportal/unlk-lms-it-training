import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth';
import { canViewAdmin } from '@/lib/permissions';
import { fetchCourseDetail } from '@/lib/reports/course-detail';
import { scopeFromParams } from '@/lib/reports/queries';

/** Postgres rejects a malformed uuid with 22P02; refuse it before the query. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Drill-down for ONE course: roster + lesson funnel.
 *
 * Read gate, matching the other five report routes — auditors and admins see
 * the screens, `canExportData` still gates walking out with the file.
 *
 * A course outside the reportable set (retired subject area, unpublished, or
 * simply absent) returns 404 and says nothing more. `fetchCourseDetail` decides
 * that by asking the same query the Courses tab uses, so this route cannot
 * become the one place the retired-course filter was forgotten.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user || !canViewAdmin(user)) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const { courseId } = await params;
    if (!UUID_RE.test(courseId)) {
      return NextResponse.json({ success: false, error: 'Course not found' }, { status: 404 });
    }

    // The cohort toggle must reach the drill-down, or its roster contradicts
    // the tab the reader arrived from.
    const detail = await fetchCourseDetail(courseId, scopeFromParams(request.nextUrl.searchParams));
    if (!detail) {
      return NextResponse.json({ success: false, error: 'Course not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, data: detail });
  } catch (error) {
    console.error('Report course detail error:', error);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
