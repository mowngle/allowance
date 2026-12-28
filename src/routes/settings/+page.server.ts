// /settings — parent-only. Set/change/clear PIN.

import type { Actions, PageServerLoad } from './$types';
import { fail, redirect, error } from '@sveltejs/kit';
import {
  parentHasPin,
  setParentPin,
  clearParentPin,
  verifyPinHash,
} from '$lib/server/pin';
import { requireFreshPin, freshPinFailure } from '$lib/server/pinGuard';
import { db, schema } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import {
  getTrainingConfig,
  parseTrainingSettings,
  isTrainingEnabled,
  setTrainingEnabled,
} from '$lib/server/training';
import { rearmOpenSessions, disarmAlarm } from '$lib/server/training-alarm';

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.session) throw redirect(303, '/claim');
  if (locals.session.role !== 'parent') throw error(403, 'Parents only');
  // Gate this page behind a fresh PIN. A parent who has set no PIN yet passes
  // the gate by definition, so the page stays open for them to set a first one.
  await requireFreshPin(locals.session, '/settings');
  return {
    hasPin: await parentHasPin(locals.session.personId),
    trainingEnabled: isTrainingEnabled(locals.session.familyId),
    training: getTrainingConfig(locals.session.familyId),
  };
};

export const actions: Actions = {
  // A form action is POST-able on its own and never runs `load`, so the PIN
  // gate in `load` does not cover it — each action re-checks freshness itself.
  // A parent with no PIN set passes the check, which is what keeps the
  // first-PIN case working; once a PIN exists, changing it needs a fresh one.
  setPin: async ({ locals, request }) => {
    if (!locals.session || locals.session.role !== 'parent') {
      return fail(403, { error: 'Parents only' });
    }
    const stale = await freshPinFailure(locals.session);
    if (stale) return stale;
    const data = await request.formData();
    const pin = data.get('pin')?.toString() ?? '';
    const pin2 = data.get('pin2')?.toString() ?? '';
    if (pin !== pin2) return fail(400, { error: "PINs don't match" });
    try {
      await setParentPin(locals.session.personId, pin);
    } catch (e) {
      return fail(400, { error: (e as Error).message });
    }
    return { ok: true, message: 'PIN saved.' };
  },

  clearPin: async ({ locals, request }) => {
    if (!locals.session || locals.session.role !== 'parent') {
      return fail(403, { error: 'Parents only' });
    }
    const stale = await freshPinFailure(locals.session);
    if (stale) return stale;
    const data = await request.formData();
    const currentPin = data.get('currentPin')?.toString() ?? '';
    const rows = await db
      .select({ hash: schema.persons.parentPinHash })
      .from(schema.persons)
      .where(eq(schema.persons.id, locals.session.personId))
      .limit(1);
    const hash = rows[0]?.hash;
    if (!hash) return fail(400, { error: 'No PIN set.' });
    const ok = await verifyPinHash(currentPin, hash);
    if (!ok) return fail(400, { error: 'Wrong current PIN.' });
    await clearParentPin(locals.session.personId);
    return { ok: true, message: 'PIN cleared.' };
  },

  // The household's opt-in for the dog tracker. Turning it off stops a running
  // session and disarms its chime, so nothing fires for a feature nobody can see.
  setTrainingEnabled: async ({ locals, request }) => {
    if (!locals.session || locals.session.role !== 'parent') {
      return fail(403, { error: 'Parents only' });
    }
    const stale = await freshPinFailure(locals.session);
    if (stale) return stale;
    const data = await request.formData();
    const enabled = data.get('enabled')?.toString() === '1';

    const stopped = setTrainingEnabled(locals.session.familyId, enabled);
    if (stopped) disarmAlarm(stopped.id);

    return { ok: true, message: `Dog training turned ${enabled ? 'on' : 'off'}.` };
  },

  // The HTML min/max attributes are only a convenience; every rule is enforced
  // in parseTrainingSettings (training.ts) so a hand-crafted POST is rejected
  // too — and so the cross-field rule is unit-testable without a request.
  saveTraining: async ({ locals, request }) => {
    if (!locals.session || locals.session.role !== 'parent') {
      return fail(403, { error: 'Parents only' });
    }
    const stale = await freshPinFailure(locals.session);
    if (stale) return stale;
    const data = await request.formData();
    const parsed = parseTrainingSettings({
      dogName: data.get('dogName'),
      capMinutes: data.get('capMinutes'),
      targetMin: data.get('targetMin'),
      targetMax: data.get('targetMax'),
    });
    if (!parsed.ok) return fail(400, { error: parsed.error });

    db.update(schema.families)
      .set(parsed.value)
      .where(eq(schema.families.id, locals.session.familyId))
      .run();

    // An in-flight chime was armed against the old cap; rebuild it so the
    // timer, isStale and the client all agree. armAlarm disarms first, so
    // this is idempotent.
    void rearmOpenSessions().catch((e) =>
      console.error('[training] rearm after settings change failed:', e)
    );

    return { ok: true, message: 'Training settings saved.' };
  },
};
