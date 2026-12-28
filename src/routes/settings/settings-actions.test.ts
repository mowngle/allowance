import { describe, it, expect } from 'vitest';
import { actions } from './+page.server';
import { PIN_STALE_MESSAGE } from '$lib/server/pinGuard';
import { parentHasPin, setParentPin, verifyPinHash, PIN_IDLE_MS } from '$lib/server/pin';
import { getTrainingConfig, isTrainingEnabled, startSession, getOpenSession } from '$lib/server/training';
import { db, schema } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import { seedFamily, seedParent, seedDevice } from '$lib/server/test/seed';

// Minimal RequestEvent stand-in: these actions read locals.session and the
// form body, nothing else. POSTing here is exactly what the real gap was —
// reaching an action without its `load` ever running.
function post(session: unknown, fields: Record<string, string>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return {
    locals: { session },
    request: new Request('http://localhost/settings', { method: 'POST', body }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function parent(opts: { verifiedAgoMs?: number | null } = {}) {
  const familyId = seedFamily();
  const personId = seedParent(familyId);
  const deviceId = seedDevice({
    familyId,
    personId,
    parentPinVerifiedAt:
      opts.verifiedAgoMs === undefined || opts.verifiedAgoMs === null
        ? null
        : Date.now() - opts.verifiedAgoMs,
  });
  return { session: { personId, deviceId, familyId, role: 'parent', personName: 'Parent' } };
}

async function storedHash(personId: string): Promise<string | null> {
  const rows = await db
    .select({ hash: schema.persons.parentPinHash })
    .from(schema.persons)
    .where(eq(schema.persons.id, personId))
    .limit(1);
  return rows[0]?.hash ?? null;
}

describe('POSTing a settings action with a stale PIN', () => {
  it('rejects setPin with a 403 the page renders, leaving the old PIN in place', async () => {
    const { session } = parent({ verifiedAgoMs: PIN_IDLE_MS + 1000 });
    await setParentPin(session.personId, '1234');
    const before = await storedHash(session.personId);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.setPin!(post(session, { pin: '9999', pin2: '9999' }))) as any;

    expect(res.status).toBe(403);
    expect(res.data).toEqual({ error: PIN_STALE_MESSAGE });
    expect(await storedHash(session.personId)).toBe(before);
  });

  it('rejects saveTraining with a 403, leaving the training config alone', async () => {
    const { session } = parent({ verifiedAgoMs: PIN_IDLE_MS + 1000 });
    await setParentPin(session.personId, '1234');
    const before = getTrainingConfig(session.familyId);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.saveTraining!(
      post(session, { dogName: 'Rex', capMinutes: '30', targetMin: '2', targetMax: '4' })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    )) as any;

    expect(res.status).toBe(403);
    expect(res.data).toEqual({ error: PIN_STALE_MESSAGE });
    expect(getTrainingConfig(session.familyId)).toEqual(before);
  });

  it('rejects clearPin with a 403 even when the current PIN is correct', async () => {
    const { session } = parent({ verifiedAgoMs: PIN_IDLE_MS + 1000 });
    await setParentPin(session.personId, '1234');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.clearPin!(post(session, { currentPin: '1234' }))) as any;

    expect(res.status).toBe(403);
    expect(res.data).toEqual({ error: PIN_STALE_MESSAGE });
    expect(await parentHasPin(session.personId)).toBe(true);
  });
});

describe('POSTing a settings action with the gate satisfied', () => {
  it('lets a parent who has no PIN yet set their first one', async () => {
    const { session } = parent();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.setPin!(post(session, { pin: '4321', pin2: '4321' }))) as any;

    expect(res).toEqual({ ok: true, message: 'PIN saved.' });
    const hash = await storedHash(session.personId);
    expect(hash).not.toBeNull();
    expect(await verifyPinHash('4321', hash!)).toBe(true);
  });

  it('lets a parent change a PIN on a device that entered it recently', async () => {
    const { session } = parent({ verifiedAgoMs: 1000 });
    await setParentPin(session.personId, '1234');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.setPin!(post(session, { pin: '5678', pin2: '5678' }))) as any;

    expect(res).toEqual({ ok: true, message: 'PIN saved.' });
    expect(await verifyPinHash('5678', (await storedHash(session.personId))!)).toBe(true);
  });

  it('lets a fresh device save the training settings', async () => {
    const { session } = parent({ verifiedAgoMs: 1000 });
    await setParentPin(session.personId, '1234');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.saveTraining!(
      post(session, { dogName: 'Amos', capMinutes: '20', targetMin: '2', targetMax: '3' })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    )) as any;

    expect(res).toEqual({ ok: true, message: 'Training settings saved.' });
    expect(getTrainingConfig(session.familyId)).toMatchObject({
      dogName: 'Amos',
      capMinutes: 20,
    });
  });

  it('lets a fresh device clear the PIN', async () => {
    const { session } = parent({ verifiedAgoMs: 1000 });
    await setParentPin(session.personId, '1234');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.clearPin!(post(session, { currentPin: '1234' }))) as any;

    expect(res).toEqual({ ok: true, message: 'PIN cleared.' });
    expect(await parentHasPin(session.personId)).toBe(false);
  });
});

describe('the dog-training on/off switch', () => {
  it('rejects a stale PIN with a 403, leaving the switch alone', async () => {
    const { session } = parent({ verifiedAgoMs: PIN_IDLE_MS + 1000 });
    await setParentPin(session.personId, '1234');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.setTrainingEnabled!(post(session, { enabled: '1' }))) as any;

    expect(res.status).toBe(403);
    expect(res.data).toEqual({ error: PIN_STALE_MESSAGE });
    expect(isTrainingEnabled(session.familyId)).toBe(false);
  });

  it('rejects a kid', async () => {
    const { session } = parent();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.setTrainingEnabled!(
      post({ ...session, role: 'kid' }, { enabled: '1' })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    )) as any;

    expect(res.status).toBe(403);
    expect(isTrainingEnabled(session.familyId)).toBe(false);
  });

  it('turns the tracker on, then off again', async () => {
    const { session } = parent();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const on = (await actions.setTrainingEnabled!(post(session, { enabled: '1' }))) as any;
    expect(on).toEqual({ ok: true, message: 'Dog training turned on.' });
    expect(isTrainingEnabled(session.familyId)).toBe(true);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const off = (await actions.setTrainingEnabled!(post(session, { enabled: '0' }))) as any;
    expect(off).toEqual({ ok: true, message: 'Dog training turned off.' });
    expect(isTrainingEnabled(session.familyId)).toBe(false);
  });

  it('closes a running session when turned off', async () => {
    const { session } = parent();
    await actions.setTrainingEnabled!(post(session, { enabled: '1' }));
    startSession(session.familyId, session.personId);

    await actions.setTrainingEnabled!(post(session, { enabled: '0' }));

    expect(getOpenSession(session.familyId)).toBeNull();
  });
});
