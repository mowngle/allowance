import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { resolvePersonTargets } from './push';
import { seedFamily, seedParent, seedKid } from './test/seed';

function seedDevice(familyId: string, personId: string, name = 'Phone'): string {
  const id = crypto.randomUUID();
  db.insert(schema.devices)
    .values({
      id, familyId, personId, name, kind: 'phone',
      firstClaimedAt: Date.now(), lastSeenAt: Date.now(),
      cookieTokenHash: crypto.randomUUID(),
    })
    .run();
  return id;
}

function seedSubscription(deviceId: string, endpoint: string): void {
  db.insert(schema.pushSubscriptions)
    .values({
      id: crypto.randomUUID(), deviceId, endpoint,
      p256dh: 'p', auth: 'a', createdAt: Date.now(),
    })
    .run();
}

describe('resolvePersonTargets', () => {
  it("returns only that person's subscriptions", async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const mum = seedParent(fam, 'Mum');
    seedSubscription(seedDevice(fam, dad), 'https://push.example/dad');
    seedSubscription(seedDevice(fam, mum), 'https://push.example/mum');

    const targets = await resolvePersonTargets(dad);

    expect(targets.map((t) => t.endpoint)).toEqual(['https://push.example/dad']);
  });

  it("falls back to the family's parents when the person has no subscription", async () => {
    // A Fire tablet uses the wrapper APK's local notifications, so a kid's
    // device has no web-push subscription. The chime must still land somewhere.
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const kid = seedKid(fam, 'Mia');
    seedDevice(fam, kid, 'Fire tablet'); // device, but no subscription
    seedSubscription(seedDevice(fam, dad), 'https://push.example/dad');

    const targets = await resolvePersonTargets(kid);

    expect(targets.map((t) => t.endpoint)).toEqual(['https://push.example/dad']);
  });

  it('returns nothing when neither the person nor any parent is subscribed', async () => {
    const fam = seedFamily();
    const kid = seedKid(fam, 'Mia');
    expect(await resolvePersonTargets(kid)).toEqual([]);
  });

  it('returns nothing for an unknown person', async () => {
    expect(await resolvePersonTargets(crypto.randomUUID())).toEqual([]);
  });
});
