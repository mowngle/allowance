// The parent PIN gate, in two shapes.
//
// `requireFreshPin` is for a route's `load`: it redirects to /pin so the parent
// can re-enter their PIN and come straight back.
//
// Form actions are POST-able on their own and never run `load`, so a gate that
// lives only in `load` does not protect them. `freshPinFailure` is the gate for
// those: a redirect is the wrong response shape for an action (it would discard
// what the parent just typed), so it returns a 403 the page renders instead.
//
// Both sit on `hasFreshPin`, so there is one definition of "fresh".

import { redirect, fail } from '@sveltejs/kit';
import type { Session } from './auth';
import { getPinStatus } from './pin';

export const PIN_STALE_MESSAGE = 'Your PIN timed out. Reload this page and enter it again.';

/**
 * May this session act on PIN-gated data right now?
 *
 * True when the gate does not apply (no session, or a kid — kids have their own
 * role checks), when the parent has set no PIN at all, or when this device
 * verified the PIN within PIN_IDLE_MS. False only for a parent with a PIN that
 * this device has not entered recently.
 *
 * A parent with no PIN is deliberately allowed through: that is what lets them
 * reach /settings and set one for the first time.
 */
export async function hasFreshPin(session: Session | null): Promise<boolean> {
  if (!session || session.role !== 'parent') return true;
  const status = await getPinStatus(session.personId, session.deviceId);
  return status.kind !== 'stale';
}

/**
 * Call from a sensitive route's load function. If the parent has a PIN and the
 * device hasn't verified recently, throws a redirect to /pin?return=...
 */
export async function requireFreshPin(session: Session | null, returnPath: string): Promise<void> {
  if (await hasFreshPin(session)) return;
  throw redirect(303, `/pin?return=${encodeURIComponent(returnPath)}`);
}

/**
 * Call from a sensitive form action, after its role check:
 *
 *     const stale = await freshPinFailure(locals.session);
 *     if (stale) return stale;
 *
 * Returns an ActionFailure to hand straight back when the PIN is stale, and
 * null when the action may proceed.
 */
export async function freshPinFailure(session: Session | null) {
  if (await hasFreshPin(session)) return null;
  return fail(403, { error: PIN_STALE_MESSAGE });
}
