import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { getTrainingConfig, getOpenSession, startSession } from './training';
import { seedFamily, seedParent } from './test/seed';

// 2026-12-01 14:30 local time.
const T = new Date(2026, 11, 1, 14, 30, 0).getTime();

describe('getTrainingConfig', () => {
  it('returns the family defaults', () => {
    const fam = seedFamily();
    expect(getTrainingConfig(fam)).toEqual({
      dogName: 'Amos',
      capMinutes: 15,
      targetMin: 2,
      targetMax: 3,
    });
  });
});

describe('startSession', () => {
  it('creates an open session stamped with the start day and trainer', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');

    const { session, created } = startSession(fam, dad, T);

    expect(created).toBe(true);
    expect(session.personName).toBe('Dad');
    expect(session.startedAt).toBe(T);
    expect(session.alarmedAt).toBeNull();

    const row = db.select().from(schema.activitySessions).all()[0];
    expect(row.localDate).toBe('2026-12-01');
    expect(row.endedAt).toBeNull();
  });

  it('is idempotent: a second start returns the existing open session', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const mum = seedParent(fam, 'Mum');

    const first = startSession(fam, dad, T);
    const second = startSession(fam, mum, T + 5_000);

    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    // The original trainer keeps the session; the second tap does not steal it.
    expect(second.session.personName).toBe('Dad');
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(1);
  });

  it('stamps localDate from the injected clock, not the wall clock', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    // 11:55pm — the session belongs to the day it began.
    const lateNight = new Date(2026, 11, 1, 23, 55, 0).getTime();

    startSession(fam, dad, lateNight);

    expect(db.select().from(schema.activitySessions).all()[0].localDate).toBe('2026-12-01');
  });
});

describe('getOpenSession', () => {
  it('returns null when nothing is running', () => {
    expect(getOpenSession(seedFamily())).toBeNull();
  });

  it('returns the open session with the trainer name joined in', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);

    const open = getOpenSession(fam);
    expect(open?.personName).toBe('Dad');
    expect(open?.startedAt).toBe(T);
  });
});
