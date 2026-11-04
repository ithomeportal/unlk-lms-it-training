import { NextRequest, NextResponse } from 'next/server';
import { isGuardedWrite, isReadOnlyEmail, READ_ONLY_MESSAGE } from './read-only';

const SESSION_COOKIE_NAME = 'lms_session';

/**
 * Refuses a non-safe request from a read-only account before any route runs.
 * The identity comes from the session row behind the httpOnly cookie, never
 * from anything the client names. No session, or a dead one, is left to the
 * route's own auth, so nobody else's behaviour changes.
 */
export async function refuseReadOnlyWrite(request: NextRequest): Promise<NextResponse | null> {
  if (!isGuardedWrite(request.method, request.nextUrl.pathname)) return null;

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) return null;

  try {
    // Imported here so pages and reads never load the database driver.
    const { queryOne } = await import('@/lib/db');
    const row = await queryOne<{ email: string }>(
      `SELECT u.email FROM sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.token = $1 AND s.expires_at > NOW()`,
      [token],
    );
    if (!isReadOnlyEmail(row?.email)) return null;
  } catch (error) {
    // Fail closed: an unverifiable identity must not become a write.
    console.error('Read-only guard could not resolve the session:', error);
    return NextResponse.json(
      { success: false, error: 'Could not verify write access. Try again.' },
      { status: 503 },
    );
  }

  return NextResponse.json({ success: false, error: READ_ONLY_MESSAGE }, { status: 403 });
}
