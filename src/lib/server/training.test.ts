import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { getTrainingConfig, getOpenSession, startSession, stopSession, discardSession, isStale } from './training';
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
    // A date far from today, so an implementation that ignored `now` and read
    // the wall clock would fail here. 11:55pm also pins the local-time
    // boundary: a UTC-based stamp would roll this into the 16th.
    const lateNight = new Date(2026, 2, 15, 23, 55, 0).getTime();

    startSession(fam, dad, lateNight);

    expect(db.select().from(schema.activitySessions).all()[0].localDate).toBe('2026-03-15');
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

describe('stopSession', () => {
  it('closes the open session and returns it', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);

    const stopped = stopSession(fam, T + 6 * 60_000);

    expect(stopped?.personName).toBe('Dad');
    expect(getOpenSession(fam)).toBeNull();
    expect(db.select().from(schema.activitySessions).all()[0].endedAt).toBe(T + 6 * 60_000);
  });

  it('returns null when nothing is open, and changes nothing', () => {
    const fam = seedFamily();
    expect(stopSession(fam, T)).toBeNull();
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(0);
  });

  it('frees the unique index so a new session can start', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);
    stopSession(fam, T + 6 * 60_000);

    const again = startSession(fam, dad, T + 7 * 60_000);
    expect(again.created).toBe(true);
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(2);
  });
});

describe('discardSession', () => {
  it('sets endedAt equal to startedAt, leaving a zero-length row', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);

    discardSession(fam);

    const row = db.select().from(schema.activitySessions).all()[0];
    expect(row.endedAt).toBe(row.startedAt);
    expect(getOpenSession(fam)).toBeNull();
  });

  it('does not delete the row', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);
    discardSession(fam);
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(1);
  });

  it('frees the unique index so a new session can start', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);
    discardSession(fam);

    const again = startSession(fam, dad, T + 60_000);
    expect(again.created).toBe(true);
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(2);
  });
});

describe('isStale', () => {
  it('is false during the cap window', () => {
    expect(isStale(T, 15, T + 14 * 60_000)).toBe(false);
  });

  it('is false exactly at the cap, and true one millisecond later', () => {
    expect(isStale(T, 15, T + 15 * 60_000)).toBe(false);
    expect(isStale(T, 15, T + 15 * 60_000 + 1)).toBe(true);
  });

  it('is true for a session left open for hours', () => {
    expect(isStale(T, 15, T + 3 * 60 * 60_000)).toBe(true);
  });
});
