import { describe, it, expect, vi } from 'vitest';
import { db, schema } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import {
  armAlarm,
  disarmAlarm,
  fireAlarm,
  rearmOpenSessions,
  capChimePayload,
} from './training-alarm';
import { seedFamily, seedParent, seedTrainingSession } from './test/seed';

const T = new Date(2026, 11, 1, 14, 30, 0).getTime();
const CAP_MS = 15 * 60_000;

describe('capChimePayload', () => {
  it('names the dog and the cap, and asks for vibrate + requireInteraction', () => {
    const p = capChimePayload('Amos', 15);
    // The dog's name belongs in the title ("Still training Amos?"); the body
    // carries the cap. Naming the dog twice reads badly on a lock screen.
    expect(p.title).toContain('Amos');
    expect(p.body).toContain('15');
    expect(p.url).toBe('/training');
    expect(p.tag).toBe('training-cap');
    expect(p.requireInteraction).toBe(true);
    expect(Array.isArray(p.vibrate)).toBe(true);
  });
});

describe('fireAlarm', () => {
  it('swallows a failed send: still returns sent and stays stamped', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const id = seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
    });
    const send = vi.fn().mockRejectedValue(new Error('push endpoint gone'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // A send failure must not be retried — the session is already marked as
      // chimed, and a retry would notify twice.
      expect(await fireAlarm(id, send)).toBe('sent');
      // A retry inside fireAlarm would also return 'sent' — assert the count,
      // or this test cannot catch the regression it exists for.
      expect(send).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }

    const row = db
      .select()
      .from(schema.activitySessions)
      .where(eq(schema.activitySessions.id, id))
      .get()!;
    expect(row.alarmedAt).not.toBeNull();
  });

  it('sends to the trainer and stamps alarmedAt', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const id = seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    expect(await fireAlarm(id, send)).toBe('sent');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(dad);
    const row = db
      .select()
      .from(schema.activitySessions)
      .where(eq(schema.activitySessions.id, id))
      .get()!;
    expect(row.alarmedAt).not.toBeNull();
  });

  it('does not chime twice for the same session', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const id = seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, alarmedAt: T + CAP_MS,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    expect(await fireAlarm(id, send)).toBe('already-alarmed');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not chime for a session that was already stopped', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const id = seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 6 * 60_000,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    expect(await fireAlarm(id, send)).toBe('closed');
    expect(send).not.toHaveBeenCalled();
  });

  it('reports a missing session without throwing', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await fireAlarm(crypto.randomUUID(), send)).toBe('missing');
    expect(send).not.toHaveBeenCalled();
  });
});

describe('armAlarm / disarmAlarm', () => {
  it('does not chime once the alarm is disarmed', async () => {
    vi.useFakeTimers();
    try {
      const fam = seedFamily();
      const dad = seedParent(fam, 'Dad');
      const id = seedTrainingSession({
        familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
      });
      const send = vi.fn().mockResolvedValue(undefined);

      armAlarm(id, T + CAP_MS, T, send);
      disarmAlarm(id);
      await vi.advanceTimersByTimeAsync(CAP_MS + 1000);

      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('chimes when the armed delay elapses', async () => {
    vi.useFakeTimers();
    try {
      const fam = seedFamily();
      const dad = seedParent(fam, 'Dad');
      const id = seedTrainingSession({
        familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
      });
      const send = vi.fn().mockResolvedValue(undefined);

      armAlarm(id, T + CAP_MS, T, send);
      await vi.advanceTimersByTimeAsync(CAP_MS + 1000);

      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('rearmOpenSessions', () => {
  it('fires immediately for a session whose cap has already passed', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    const result = await rearmOpenSessions(T + CAP_MS + 1, send);

    expect(result).toEqual({ fired: 1, armed: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('arms rather than fires when the cap is still in the future', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    const result = await rearmOpenSessions(T + 60_000, send);

    expect(result).toEqual({ fired: 0, armed: 1 });
    expect(send).not.toHaveBeenCalled();
  });

  it('skips a session that already chimed, so a restart cannot double-chime', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, alarmedAt: T + CAP_MS,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    const result = await rearmOpenSessions(T + 3 * 60 * 60_000, send);

    expect(result).toEqual({ fired: 0, armed: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('ignores closed sessions', async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01',
      startedAt: T, endedAt: T + 6 * 60_000,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    expect(await rearmOpenSessions(T + CAP_MS + 1, send)).toEqual({ fired: 0, armed: 0 });
  });

  it('honours a family custom cap', async () => {
    const fam = seedFamily();
    db.update(schema.families)
      .set({ capMinutes: 30 })
      .where(eq(schema.families.id, fam))
      .run();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: T,
    });
    const send = vi.fn().mockResolvedValue(undefined);

    // Past the 15-minute default, but inside a 30-minute cap.
    expect(await rearmOpenSessions(T + 20 * 60_000, send)).toEqual({ fired: 0, armed: 1 });
  });
});
