import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const queryOne = vi.fn();
vi.mock('@/lib/db', () => ({ queryOne }));

const { refuseReadOnlyWrite } = await import('./read-only-guard');
const { READ_ONLY_EMAILS, isReadOnlyEmail, newUserDefaults } = await import('./read-only');

const BRUCE = 'bkimbark@unilinktransportation.com';

function request(method: string, path: string, cookie?: string) {
  return new NextRequest(`https://lms.test${path}`, {
    method,
    headers: cookie ? { cookie: `lms_session=${cookie}` } : {},
  });
}

beforeEach(() => {
  queryOne.mockReset();
});

describe('isReadOnlyEmail', () => {
  it('holds his address, lower-cased and trimmed', () => {
    expect(READ_ONLY_EMAILS).toContain(BRUCE);
    expect(isReadOnlyEmail(BRUCE)).toBe(true);
    expect(isReadOnlyEmail(`  ${BRUCE.toUpperCase()} `)).toBe(true);
  });

  it('is false for anyone else and for nothing', () => {
    expect(isReadOnlyEmail('ithome@unilinkportal.com')).toBe(false);
    expect(isReadOnlyEmail('')).toBe(false);
    expect(isReadOnlyEmail(null)).toBe(false);
  });
});

describe('newUserDefaults', () => {
  it('gives him auditor and a name, so first login cannot strand him on the profile form', () => {
    expect(newUserDefaults(BRUCE, 'ithome@unilinkportal.com')).toEqual({
      role: 'auditor',
      name: 'Bruce Kimbark',
    });
  });

  it('leaves the super admin and everyone else as they were', () => {
    expect(newUserDefaults('ithome@unilinkportal.com', 'ithome@unilinkportal.com')).toEqual({
      role: 'super_admin',
      name: null,
    });
    expect(newUserDefaults('someone@unilinkportal.com', 'ithome@unilinkportal.com')).toEqual({
      role: 'learner',
      name: null,
    });
  });
});

describe('refuseReadOnlyWrite', () => {
  it.each([
    ['POST', '/api/courses/00000000-0000-0000-0000-000000000000/enroll'],
    ['POST', '/api/progress'],
    ['POST', '/api/progress/heartbeat'],
    ['PUT', '/api/profile'],
    ['POST', '/api/quizzes/00000000-0000-0000-0000-000000000000'],
    ['PUT', '/api/quizzes/00000000-0000-0000-0000-000000000000'],
    ['POST', '/api/search'],
    ['DELETE', '/api/search-history'],
    ['PATCH', '/api/admin/users/00000000-0000-0000-0000-000000000000/role'],
  ])('refuses %s %s for his session with a JSON 403', async (method, path) => {
    queryOne.mockResolvedValue({ email: BRUCE });
    const res = await refuseReadOnlyWrite(request(method, path, 'token'));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({
      success: false,
      error: expect.stringContaining('read-only'),
    });
  });

  it('looks the session up by the cookie value, never by anything the client names', async () => {
    queryOne.mockResolvedValue({ email: BRUCE });
    await refuseReadOnlyWrite(request('POST', '/api/progress', 'the-token'));
    expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('FROM sessions'), ['the-token']);
  });

  it('lets a normal user through', async () => {
    queryOne.mockResolvedValue({ email: 'someone@unilinkportal.com' });
    expect(await refuseReadOnlyWrite(request('POST', '/api/progress', 'token'))).toBeNull();
  });

  it('never touches the database for a read', async () => {
    expect(await refuseReadOnlyWrite(request('GET', '/api/courses', 'token'))).toBeNull();
    expect(await refuseReadOnlyWrite(request('HEAD', '/dashboard', 'token'))).toBeNull();
    expect(queryOne).not.toHaveBeenCalled();
  });

  it.each(['/api/auth/send-code', '/api/auth/verify-code', '/api/auth/logout'])(
    'exempts %s so he can still log in and out',
    async (path) => {
      expect(await refuseReadOnlyWrite(request('POST', path, 'token'))).toBeNull();
      expect(queryOne).not.toHaveBeenCalled();
    },
  );

  it('does not widen an exemption by prefix', async () => {
    queryOne.mockResolvedValue({ email: BRUCE });
    const res = await refuseReadOnlyWrite(request('POST', '/api/auth/logout/x', 'token'));
    expect(res?.status).toBe(403);
  });

  it('leaves a request with no session to the route', async () => {
    expect(await refuseReadOnlyWrite(request('POST', '/api/progress'))).toBeNull();
    expect(queryOne).not.toHaveBeenCalled();
  });

  it('leaves an unknown session to the route', async () => {
    queryOne.mockResolvedValue(null);
    expect(await refuseReadOnlyWrite(request('POST', '/api/progress', 'dead'))).toBeNull();
  });

  it('fails closed when the identity cannot be read', async () => {
    queryOne.mockRejectedValue(new Error('database is down'));
    const res = await refuseReadOnlyWrite(request('POST', '/api/progress', 'token'));
    expect(res?.status).toBe(503);
  });
});
