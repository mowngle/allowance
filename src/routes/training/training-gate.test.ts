import { describe, it, expect } from 'vitest';
import { load, actions } from './+page.server';
import { load as homeLoad } from '../+page.server';
import { getOpenSession, setTrainingEnabled } from '$lib/server/training';
import { seedFamily, seedParent, seedKid, seedDevice } from '$lib/server/test/seed';

// A household that has not turned the dog tracker on must not meet it anywhere:
// no card on the home page, no /training page, and no way to start a session by
// POSTing the action directly (an action never runs `load`).

function household() {
  const familyId = seedFamily();
  const personId = seedParent(familyId);
  const deviceId = seedDevice({ familyId, personId });
  const session = { personId, deviceId, familyId, role: 'parent', personName: 'Parent' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { familyId, session, event: { locals: { session } } as any };
}

function kidEvent(familyId: string) {
  const personId = seedKid(familyId, 'Sam');
  const deviceId = seedDevice({ familyId, personId });
  const session = { personId, deviceId, familyId, role: 'kid', personName: 'Sam' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { locals: { session } } as any;
}

describe('/training with the tracker off', () => {
  it('sends the page load back to the home page', async () => {
    const { event } = household();
    await expect(load(event)).rejects.toMatchObject({ status: 303, location: '/' });
  });

  it('refuses to start a session', async () => {
    const { familyId, event } = household();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = (await actions.start!(event)) as any;

    expect(res.status).toBe(404);
    expect(getOpenSession(familyId)).toBeNull();
  });
});

describe('/training with the tracker on', () => {
  it('loads the page and starts a session', async () => {
    const { familyId, event } = household();
    setTrainingEnabled(familyId, true);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await load(event)) as any;
    expect(data.config.dogName).toBe('Amos');

    await actions.start!(event);
    expect(getOpenSession(familyId)).not.toBeNull();

    // Stop it so the armed chime timer does not outlive the test.
    await actions.stop!(event);
    expect(getOpenSession(familyId)).toBeNull();
  });
});

describe('the home page training card', () => {
  it('is absent for both roles while the tracker is off', async () => {
    const { familyId, event } = household();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(((await homeLoad(event)) as any).training).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(((await homeLoad(kidEvent(familyId))) as any).training).toBeNull();
  });

  it('appears for both roles once the tracker is on', async () => {
    const { familyId, event } = household();
    setTrainingEnabled(familyId, true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(((await homeLoad(event)) as any).training).toMatchObject({ dogName: 'Amos' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(((await homeLoad(kidEvent(familyId))) as any).training).toMatchObject({
      dogName: 'Amos',
    });
  });
});
