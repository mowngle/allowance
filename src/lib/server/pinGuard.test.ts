import { describe, it, expect } from 'vitest';
import { hasFreshPin, freshPinFailure, PIN_STALE_MESSAGE } from './pinGuard';
import { setParentPin, PIN_IDLE_MS } from './pin';
import type { Session } from './auth';
import { seedFamily, seedKid, seedParent, seedDevice } from './test/seed';

function session(over: Partial<Session> & Pick<Session, 'personId' | 'deviceId'>): Session {
  return {
    role: 'parent',
    familyId: 'fam',
    personName: 'Parent',
    ...over,
  } as Session;
}

/** A parent with a PIN set, on a device that verified it `agoMs` ago (or never). */
async function parentWithPin(agoMs: number | null): Promise<Session> {
  const familyId = seedFamily();
  const personId = seedParent(familyId);
  await setParentPin(personId, '1234');
  const deviceId = seedDevice({
    familyId,
    personId,
    parentPinVerifiedAt: agoMs === null ? null : Date.now() - agoMs,
  });
  return session({ personId, deviceId, familyId });
}

describe('hasFreshPin — when the gate does not apply', () => {
  it('lets a request with no session through (route-level auth handles it)', async () => {
    expect(await hasFreshPin(null)).toBe(true);
  });

  it('lets a kid through: the parent PIN is not their gate', async () => {
    const familyId = seedFamily();
    const personId = seedKid(familyId, 'Mia');
    const deviceId = seedDevice({ familyId, personId });
    expect(await hasFreshPin(session({ personId, deviceId, familyId, role: 'kid' }))).toBe(true);
  });

  it('lets a parent who has set no PIN through, so they can set a first one', async () => {
    const familyId = seedFamily();
    const personId = seedParent(familyId);
    const deviceId = seedDevice({ familyId, personId });
    expect(await hasFreshPin(session({ personId, deviceId, familyId }))).toBe(true);
  });
});

describe('hasFreshPin — a parent who has a PIN', () => {
  it('is stale on a device that has never had the PIN entered', async () => {
    expect(await hasFreshPin(await parentWithPin(null))).toBe(false);
  });

  it('is fresh just after entering it', async () => {
    expect(await hasFreshPin(await parentWithPin(0))).toBe(true);
  });

  it('is still fresh just inside the idle window', async () => {
    expect(await hasFreshPin(await parentWithPin(PIN_IDLE_MS - 1000))).toBe(true);
  });

  it('is stale once the idle window has passed', async () => {
    expect(await hasFreshPin(await parentWithPin(PIN_IDLE_MS + 1000))).toBe(false);
  });

  it('is per-device: a second device is stale even though the first is fresh', async () => {
    const fresh = await parentWithPin(0);
    const other = seedDevice({
      familyId: fresh.familyId,
      personId: fresh.personId,
      name: 'Kitchen tablet',
    });
    expect(await hasFreshPin(fresh)).toBe(true);
    expect(await hasFreshPin({ ...fresh, deviceId: other })).toBe(false);
  });
});

describe('freshPinFailure — the form-action gate', () => {
  it('returns null when the PIN is fresh, so the action proceeds', async () => {
    expect(await freshPinFailure(await parentWithPin(0))).toBeNull();
  });

  it('returns null for a parent with no PIN: setPin must stay reachable', async () => {
    const familyId = seedFamily();
    const personId = seedParent(familyId);
    const deviceId = seedDevice({ familyId, personId });
    expect(await freshPinFailure(session({ personId, deviceId, familyId }))).toBeNull();
  });

  it('returns a 403 the page can render when the PIN is stale', async () => {
    const result = await freshPinFailure(await parentWithPin(PIN_IDLE_MS + 1000));
    expect(result).not.toBeNull();
    expect(result?.status).toBe(403);
    expect(result?.data).toEqual({ error: PIN_STALE_MESSAGE });
  });
});
