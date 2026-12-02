import { describe, it, expect } from 'vitest';
import {
  parentHasPin,
  setParentPin,
  clearParentPin,
  getPinStatus,
  verifyAndMarkPin,
} from './pin';
import { seedFamily, seedParent, seedDevice } from './test/seed';

function parentOnADevice() {
  const familyId = seedFamily();
  const personId = seedParent(familyId);
  const deviceId = seedDevice({ familyId, personId });
  return { familyId, personId, deviceId };
}

// These read a renamed column off the row (`select({ hash: ... })`), which is
// easy to get wrong and which the untyped drizzle import here does not catch.
describe('parentHasPin', () => {
  it('is false before a PIN is set and true after', async () => {
    const { personId } = parentOnADevice();
    expect(await parentHasPin(personId)).toBe(false);
    await setParentPin(personId, '1234');
    expect(await parentHasPin(personId)).toBe(true);
  });

  it('is false again once the PIN is cleared', async () => {
    const { personId } = parentOnADevice();
    await setParentPin(personId, '1234');
    await clearParentPin(personId);
    expect(await parentHasPin(personId)).toBe(false);
  });
});

describe('setParentPin', () => {
  it('refuses a PIN shorter than four characters', async () => {
    const { personId } = parentOnADevice();
    await expect(setParentPin(personId, '123')).rejects.toThrow(/at least 4/);
    expect(await parentHasPin(personId)).toBe(false);
  });
});

describe('the full gate round trip', () => {
  it('goes no-pin-required → stale → fresh as the parent sets and enters a PIN', async () => {
    const { personId, deviceId } = parentOnADevice();
    expect(await getPinStatus(personId, deviceId)).toEqual({ kind: 'no-pin-required' });

    await setParentPin(personId, '2468');
    // Setting a PIN does not count as entering it on this device.
    expect(await getPinStatus(personId, deviceId)).toEqual({ kind: 'stale' });

    expect(await verifyAndMarkPin(personId, deviceId, '2468')).toBe(true);
    expect(await getPinStatus(personId, deviceId)).toEqual({ kind: 'fresh' });
  });

  it('leaves the device stale when the wrong PIN is entered', async () => {
    const { personId, deviceId } = parentOnADevice();
    await setParentPin(personId, '2468');
    expect(await verifyAndMarkPin(personId, deviceId, '1357')).toBe(false);
    expect(await getPinStatus(personId, deviceId)).toEqual({ kind: 'stale' });
  });

  it('cannot be satisfied by a parent who has no PIN at all', async () => {
    const { personId, deviceId } = parentOnADevice();
    expect(await verifyAndMarkPin(personId, deviceId, '2468')).toBe(false);
  });
});
