import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import { seedFamily, seedParent, seedTrainingSession } from './test/seed';

describe('activity_sessions schema', () => {
  it('allows only one open session per family', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({ familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 1000 });

    expect(() =>
      seedTrainingSession({
        familyId: fam,
        personId: dad,
        localDate: '2026-12-01',
        startedAt: 2000,
      })
    ).toThrow(/UNIQUE/i);
  });

  it('allows many closed sessions per family on the same day', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 1000, endedAt: 2000,
    });
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 3000, endedAt: 4000,
    });
    // ...and one open alongside them.
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 5000,
    });

    expect(db.select().from(schema.activitySessions).all()).toHaveLength(3);
  });

  it('does not constrain two different families both having an open session', () => {
    const famA = seedFamily('A');
    const famB = seedFamily('B');
    const a = seedParent(famA, 'A-parent');
    const b = seedParent(famB, 'B-parent');
    seedTrainingSession({ familyId: famA, personId: a, localDate: '2026-12-01', startedAt: 1 });
    seedTrainingSession({ familyId: famB, personId: b, localDate: '2026-12-01', startedAt: 1 });
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(2);
  });

  it('gives families the documented training defaults', () => {
    const fam = seedFamily();
    const row = db.select().from(schema.families).where(eq(schema.families.id, fam)).get()!;
    expect(row.dogName).toBe('Amos');
    expect(row.capMinutes).toBe(15);
    expect(row.targetMin).toBe(2);
    expect(row.targetMax).toBe(3);
    // Off until a parent turns it on: a new household sees no dog tracker.
    expect(row.trainingEnabled).toBe(false);
  });
});
