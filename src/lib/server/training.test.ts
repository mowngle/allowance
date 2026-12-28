import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { getTrainingConfig, getOpenSession, startSession, stopSession, discardSession, isStale, countForDate, lastSevenDays, parseTrainingSettings, isTrainingEnabled, setTrainingEnabled } from './training';
import { seedFamily, seedParent, seedTrainingSession } from './test/seed';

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

describe('countForDate', () => {
  it('counts a six-minute session', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 6 * 60_000,
    });
    expect(countForDate(fam, '2026-12-01')).toBe(1);
  });

  it('excludes a 40-second mis-tap but keeps it in the table', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 40_000,
    });
    expect(countForDate(fam, '2026-12-01')).toBe(0);
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(1);
  });

  it('counts a session of exactly one minute', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 60_000,
    });
    expect(countForDate(fam, '2026-12-01')).toBe(1);
  });

  it('excludes an open session until it is stopped', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);
    expect(countForDate(fam, '2026-12-01')).toBe(0);

    stopSession(fam, T + 6 * 60_000);
    expect(countForDate(fam, '2026-12-01')).toBe(1);
  });

  it('excludes a discarded session', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    startSession(fam, dad, T);
    discardSession(fam);
    expect(countForDate(fam, '2026-12-01')).toBe(0);
  });

  it('buckets by start day: a session begun 11:55pm counts to the day it began', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const lateNight = new Date(2026, 11, 1, 23, 55, 0).getTime();

    startSession(fam, dad, lateNight);
    stopSession(fam, lateNight + 10 * 60_000); // 12:05am on the 2nd

    expect(countForDate(fam, '2026-12-01')).toBe(1);
    expect(countForDate(fam, '2026-12-02')).toBe(0);
  });

  it('does not count another family sessions', () => {
    const famA = seedFamily('A');
    const famB = seedFamily('B');
    const b = seedParent(famB, 'B-parent');
    seedTrainingSession({
      familyId: famB, personId: b, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 6 * 60_000,
    });
    expect(countForDate(famA, '2026-12-01')).toBe(0);
  });
});

describe('lastSevenDays', () => {
  it('returns seven zero-filled days, oldest first', () => {
    const fam = seedFamily();
    const days = lastSevenDays(fam, '2026-12-01');

    expect(days).toHaveLength(7);
    expect(days[0].date).toBe('2026-11-25');
    expect(days[6].date).toBe('2026-12-01');
    expect(days.every((d) => d.count === 0)).toBe(true);
  });

  it('counts per day and ignores days outside the window', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const counted = (date: string, offset: number) =>
      seedTrainingSession({
        familyId: fam, personId: dad, localDate: date,
        startedAt: T + offset, endedAt: T + offset + 6 * 60_000,
      });

    counted('2026-12-01', 0);
    counted('2026-12-01', 20 * 60_000);
    counted('2026-11-28', 0);
    counted('2026-11-20', 0); // before the window

    const days = lastSevenDays(fam, '2026-12-01');
    const byDate = Object.fromEntries(days.map((d) => [d.date, d.count]));

    expect(byDate['2026-12-01']).toBe(2);
    expect(byDate['2026-11-28']).toBe(1);
    expect(days.reduce((n, d) => n + d.count, 0)).toBe(3);
  });
});

describe('parseTrainingSettings', () => {
  // Form values arrive as strings, so the tests use strings throughout.
  const good = { dogName: 'Amos', capMinutes: '15', targetMin: '2', targetMax: '3' };
  const err = (over: Record<string, unknown>) => {
    const r = parseTrainingSettings({ ...good, ...over });
    expect(r.ok).toBe(false);
    return r.ok ? '' : r.error;
  };

  it('accepts valid settings and trims the name', () => {
    const r = parseTrainingSettings({ ...good, dogName: '  Amos  ' });
    expect(r).toEqual({
      ok: true,
      value: { dogName: 'Amos', capMinutes: 15, targetMin: 2, targetMax: 3 },
    });
  });

  it('rejects an empty or whitespace-only name', () => {
    expect(err({ dogName: '' })).toBe('Name cannot be empty.');
    expect(err({ dogName: '   ' })).toBe('Name cannot be empty.');
    expect(err({ dogName: null })).toBe('Name cannot be empty.');
  });

  it('rejects a cap that is not a whole number in 1..180', () => {
    // The cap also bounds the chime's setTimeout delay, so both ends matter.
    expect(err({ capMinutes: '15.5' })).toBe('Cap must be between 1 and 180 minutes.');
    expect(err({ capMinutes: 'soon' })).toBe('Cap must be between 1 and 180 minutes.');
    expect(err({ capMinutes: '0' })).toBe('Cap must be between 1 and 180 minutes.');
    expect(err({ capMinutes: '-5' })).toBe('Cap must be between 1 and 180 minutes.');
    expect(err({ capMinutes: '181' })).toBe('Cap must be between 1 and 180 minutes.');
    expect(parseTrainingSettings({ ...good, capMinutes: '180' }).ok).toBe(true);
    expect(parseTrainingSettings({ ...good, capMinutes: '1' }).ok).toBe(true);
  });

  it('rejects a daily target outside 1..10', () => {
    expect(err({ targetMin: '0', targetMax: '3' })).toBe('Daily target must be between 1 and 10.');
    expect(err({ targetMin: '11', targetMax: '11' })).toBe(
      'Daily target must be between 1 and 10.'
    );
  });

  it('rejects an upper target below the SUBMITTED lower one', () => {
    // The comparison must use targetMin from this same submission, not the
    // stored value, or one save can leave max below min.
    expect(err({ targetMin: '4', targetMax: '3' })).toBe(
      'The upper target must be at least the lower one.'
    );
    expect(parseTrainingSettings({ ...good, targetMin: '4', targetMax: '4' }).ok).toBe(true);
  });

  it('rejects an upper target above 10', () => {
    expect(err({ targetMin: '2', targetMax: '11' })).toBe(
      'The upper target must be at least the lower one.'
    );
  });
});

describe('the training on/off switch', () => {
  it('is off for a newly created family', () => {
    expect(isTrainingEnabled(seedFamily())).toBe(false);
  });

  it('turns on and off per family, leaving other families alone', () => {
    const a = seedFamily('A');
    const b = seedFamily('B');

    setTrainingEnabled(a, true);
    expect(isTrainingEnabled(a)).toBe(true);
    expect(isTrainingEnabled(b)).toBe(false);

    setTrainingEnabled(a, false);
    expect(isTrainingEnabled(a)).toBe(false);
  });

  it('stops a running session when switched off, and hands it back', () => {
    // The caller needs the session id to disarm its chime; a hidden feature
    // must not leave a session open or a timer armed behind it.
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    setTrainingEnabled(fam, true);
    const { session } = startSession(fam, dad, T);

    const stopped = setTrainingEnabled(fam, false, T + 5 * 60_000);

    expect(stopped?.id).toBe(session.id);
    expect(getOpenSession(fam)).toBeNull();
  });

  it('returns null when switched off with nothing running', () => {
    const fam = seedFamily();
    setTrainingEnabled(fam, true);
    expect(setTrainingEnabled(fam, false)).toBeNull();
  });
});
