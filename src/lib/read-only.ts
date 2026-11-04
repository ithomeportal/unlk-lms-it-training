/**
 * Read-only accounts: they may log in and read, and nothing else.
 *
 * A code constant, not an env var: an unset var would silently allow writes.
 * Pure, so the rules are testable without a request or a database.
 */
import type { Role } from './permissions';

export const READ_ONLY_EMAILS: readonly string[] = ['bkimbark@unilinktransportation.com'];

/**
 * Pre-set names. Every page sends a nameless user to /complete-profile, whose
 * save is a write this account cannot make, so it must never exist without one.
 */
const READ_ONLY_NAMES: Readonly<Record<string, string>> = {
  'bkimbark@unilinktransportation.com': 'Bruce Kimbark',
};

export const READ_ONLY_MESSAGE =
  'This account is read-only. Viewing is allowed; changes are not.';

const SAFE_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

// Exact paths, never prefixes: the login and logout flow, which must keep working.
const EXEMPT_WRITE_PATHS: readonly string[] = [
  '/api/auth/send-code',
  '/api/auth/verify-code',
  '/api/auth/logout',
];

function normalize(email: string): string {
  return email.trim().toLowerCase();
}

export function isReadOnlyEmail(email: string | null | undefined): boolean {
  return !!email && READ_ONLY_EMAILS.includes(normalize(email));
}

export function isGuardedWrite(method: string, pathname: string): boolean {
  return !SAFE_METHODS.includes(method.toUpperCase()) && !EXEMPT_WRITE_PATHS.includes(pathname);
}

/** Role and name for a row created at first login. */
export function newUserDefaults(
  email: string,
  superAdminEmail: string | undefined,
): { role: Role; name: string | null } {
  const key = normalize(email);
  if (isReadOnlyEmail(key)) {
    return { role: 'auditor', name: READ_ONLY_NAMES[key] ?? key };
  }
  const isSuperAdmin = key === superAdminEmail?.toLowerCase();
  return { role: isSuperAdmin ? 'super_admin' : 'learner', name: null };
}
