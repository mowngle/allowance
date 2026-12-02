// Dog training sessions: start, stop, discard, and the counting rules.
//
// This module touches the database and nothing else — no timers, no push. The
// chime lives in training-alarm.ts. That split keeps the counting rules
// testable without stubbing timers.
//
// Every function here is synchronous. better-sqlite3 is a synchronous driver,
// and `db.transaction(cb)` REQUIRES a synchronous callback: an async callback
// would commit before the awaited work ran. Do not add `async` to these.

import { and, eq, isNull } from 'drizzle-orm';
import { db, schema } from './db';
import { toIsoDate } from './dates';

/** Shorter than this is a mis-tap: logged, but never counted. */
export const MIN_COUNTED_MS = 60_000;

export type TrainingConfig = {
  dogName: string;
  capMinutes: number;
  targetMin: number;
  targetMax: number;
};

export type OpenSession = {
  id: string;
  personId: string;
  personName: string;
  startedAt: number;
  alarmedAt: number | null;
};

export function getTrainingConfig(familyId: string): TrainingConfig {
  const row = db
    .select({
      dogName: schema.families.dogName,
      capMinutes: schema.families.capMinutes,
      targetMin: schema.families.targetMin,
      targetMax: schema.families.targetMax,
    })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .get();
  if (!row) throw new Error(`No such family: ${familyId}`);
  return row;
}

export function getOpenSession(familyId: string): OpenSession | null {
  const row = db
    .select({
      id: schema.activitySessions.id,
      personId: schema.activitySessions.personId,
      personName: schema.persons.name,
      startedAt: schema.activitySessions.startedAt,
      alarmedAt: schema.activitySessions.alarmedAt,
    })
    .from(schema.activitySessions)
    .innerJoin(schema.persons, eq(schema.persons.id, schema.activitySessions.personId))
    .where(
      and(
        eq(schema.activitySessions.familyId, familyId),
        isNull(schema.activitySessions.endedAt)
      )
    )
    .get();
  return row ?? null;
}

/**
 * Start a session for `familyId`, attributed to `personId`.
 *
 * Idempotent by design: if a session is already open, the existing one is
 * returned with `created: false` rather than erroring. Two phones tapping Start
 * at the same moment is a normal event, not a failure. The partial unique index
 * is the real guard — the catch below handles the cross-process race that the
 * read above cannot see.
 */
export function startSession(
  familyId: string,
  personId: string,
  now: number = Date.now()
): { session: OpenSession; created: boolean } {
  const existing = getOpenSession(familyId);
  if (existing) return { session: existing, created: false };

  try {
    db.insert(schema.activitySessions)
      .values({
        id: crypto.randomUUID(),
        familyId,
        personId,
        localDate: toIsoDate(new Date(now)),
        startedAt: now,
        endedAt: null,
        alarmedAt: null,
      })
      .run();
  } catch (e) {
    // Another process won the race; its session is the live one.
    const raced = getOpenSession(familyId);
    if (raced) return { session: raced, created: false };
    throw e;
  }

  const session = getOpenSession(familyId);
  if (!session) throw new Error('startSession: inserted session not found');
  return { session, created: true };
}

/** Close the open session, if any. Returns the session that was closed. */
export function stopSession(familyId: string, now: number = Date.now()): OpenSession | null {
  const open = getOpenSession(familyId);
  if (!open) return null;
  db.update(schema.activitySessions)
    .set({ endedAt: now })
    .where(eq(schema.activitySessions.id, open.id))
    .run();
  return open;
}

/**
 * Abandon the open session. Sets endedAt = startedAt, producing a zero-length
 * row that the MIN_COUNTED_MS rule already excludes from counts — no extra
 * column, no delete, and the abandoned attempt stays visible in the log.
 */
export function discardSession(familyId: string): OpenSession | null {
  const open = getOpenSession(familyId);
  if (!open) return null;
  db.update(schema.activitySessions)
    .set({ endedAt: open.startedAt })
    .where(eq(schema.activitySessions.id, open.id))
    .run();
  return open;
}

/**
 * A session is stale once it passes its cap — the same instant the chime fires.
 * The running state owns the first `capMinutes`; the stale state takes over from
 * there. There is no third threshold.
 */
export function isStale(
  startedAt: number,
  capMinutes: number,
  now: number = Date.now()
): boolean {
  return now > startedAt + capMinutes * 60_000;
}
