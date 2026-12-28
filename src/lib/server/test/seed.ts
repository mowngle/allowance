import { db, schema } from '$lib/server/db';

export function seedFamily(name = 'Test Fam'): string {
  const id = crypto.randomUUID();
  db.insert(schema.families).values({ id, name, payoutDay: 0, createdAt: Date.now() }).run();
  return id;
}

export function seedKid(
  familyId: string,
  name: string,
  birthdate = '2016-01-01',
  createdAt = Date.now()
): string {
  const id = crypto.randomUUID();
  db.insert(schema.persons)
    .values({ id, familyId, name, role: 'kid', birthdate, createdAt })
    .run();
  return id;
}

export function seedChore(familyId: string, assigneeId: string, name = 'Chore'): string {
  const id = crypto.randomUUID();
  db.insert(schema.chores)
    .values({
      id,
      familyId,
      assigneeId,
      name,
      recurrence: JSON.stringify({ kind: 'daily' }),
      expiryRule: 'vanish',
      active: true,
      createdAt: Date.now(),
    })
    .run();
  return id;
}

export function seedInstance(
  choreId: string,
  dueDate: string,
  status: 'pending' | 'done' | 'confirmed' | 'disputed',
  markedDoneAt: number | null = null
): string {
  const id = crypto.randomUUID();
  db.insert(schema.choreInstances)
    .values({ id, choreId, dueDate, status, markedDoneAt: markedDoneAt ?? undefined })
    .run();
  return id;
}

export function seedCycle(
  kidId: string,
  weekStarting: string,
  status: 'open' | 'reviewed' | 'paid' | 'skipped',
  suggestedAmountCents = 500
): string {
  const id = crypto.randomUUID();
  db.insert(schema.payoutCycles)
    .values({ id, kidId, weekStarting, status, suggestedAmountCents })
    .run();
  return id;
}

export function seedParent(familyId: string, name = 'Parent'): string {
  const id = crypto.randomUUID();
  db.insert(schema.persons)
    .values({ id, familyId, name, role: 'parent', createdAt: Date.now() })
    .run();
  return id;
}

export function seedTrainingSession(opts: {
  familyId: string;
  personId: string;
  localDate: string;
  startedAt: number;
  endedAt?: number | null;
  alarmedAt?: number | null;
}): string {
  const id = crypto.randomUUID();
  db.insert(schema.activitySessions)
    .values({
      id,
      familyId: opts.familyId,
      personId: opts.personId,
      localDate: opts.localDate,
      startedAt: opts.startedAt,
      endedAt: opts.endedAt ?? null,
      alarmedAt: opts.alarmedAt ?? null,
    })
    .run();
  return id;
}

/**
 * A claimed device. `parentPinVerifiedAt` is the only field the PIN gate reads:
 * null means this device has never had the parent's PIN entered on it.
 */
export function seedDevice(opts: {
  familyId: string;
  personId: string;
  name?: string;
  parentPinVerifiedAt?: number | null;
}): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  db.insert(schema.devices)
    .values({
      id,
      familyId: opts.familyId,
      personId: opts.personId,
      name: opts.name ?? 'Test Device',
      kind: 'phone',
      firstClaimedAt: now,
      lastSeenAt: now,
      cookieTokenHash: crypto.randomUUID(),
      parentPinVerifiedAt: opts.parentPinVerifiedAt ?? null,
    })
    .run();
  return id;
}
