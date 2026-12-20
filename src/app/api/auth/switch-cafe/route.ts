import { NextResponse } from 'next/server';
import {
  getSessionClaims,
  requireUser,
  signFullSession,
  AuthError,
  SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
  SESSION_COOKIE_MAX_AGE,
} from '@/lib/auth';
import { lookupCafeAccess } from '@/lib/cafeAccess';

export const runtime = 'nodejs';

export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { cafeId } = (body ?? {}) as { cafeId?: unknown };
  if (typeof cafeId !== 'string') {
    return NextResponse.json({ error: 'cafeId is required' }, { status: 400 });
  }

  try {
    // Revoked sessions (including a revoked view-as session) get 401 first.
    const user = await requireUser();
    // A view-as session must not be traded for a normal 7-day session of the
    // person being viewed (that would drop the 1-hour limit and the admin binding).
    const claims = await getSessionClaims();
    if (claims?.impersonator_id) {
      return NextResponse.json({ error: 'Switching cafe is unavailable in impersonation mode.' }, { status: 403 });
    }
    // requireUser checked this cookie's counter against the DB; stamp that same value.
    if (!claims || claims.sub !== user.id) {
      throw new AuthError('unauthorized', 'Not signed in');
    }

    // One rule for access to a cafe: src/lib/cafeAccess.ts.
    const access = await lookupCafeAccess(user.id, cafeId);
    if (!access || access.verdict === 'no_membership' || access.verdict === 'access_off' || access.verdict === 'profile_inactive') {
      return NextResponse.json({ error: 'No active membership in this cafe', code: 'no_membership' }, { status: 403 });
    }
    if (access.verdict === 'cafe_not_active') {
      return NextResponse.json({ error: 'This cafe is not currently active', code: 'cafe_not_active' }, { status: 403 });
    }

    const token = await signFullSession(
      user.id,
      access.cafeId!,
      access.cafeSlug!,
      access.role!,
      user.is_super_admin,
      claims.token_version,
    );

    const res = NextResponse.json({ redirect: `/c/${access.cafeSlug}/` });
    res.cookies.set(SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_COOKIE_MAX_AGE });
    return res;
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message, code: e.code }, { status });
    }
    console.error('[switch-cafe]', e);
    return NextResponse.json({ error: 'Switch failed' }, { status: 500 });
  }
}
