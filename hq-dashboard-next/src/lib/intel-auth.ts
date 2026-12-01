/**
 * The scheduler's shared secret for the intelligence layer's routes
 * (`POST /api/intel/fires`, `POST /api/intel/silence`): nobody is signed in
 * when a cron calls them. Compared in constant time. Unset, the routes refuse
 * to run rather than run open.
 */

export function secretsMatch(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** null when the caller may run the route; otherwise the refusal to return. */
export function intelRefusal(request: Request): { error: string; status: 401 | 503 } | null {
  const expected = process.env.INTEL_INGEST_SECRET ?? '';
  if (!expected) return { error: 'Not configured', status: 503 };
  if (!secretsMatch(request.headers.get('x-intel-secret') ?? '', expected)) return { error: 'Unauthorized', status: 401 };
  return null;
}
