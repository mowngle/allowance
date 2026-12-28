// Dog training sessions: start, stop, discard, and the counting rules.
//
// This module touches the database and nothing else — no timers, no push. The
// chime lives in training-alarm.ts. That split keeps the counting rules
// testable without stubbing timers.
//
// Every function here is synchronous. better-sqlite3 is a synchronous driver,
// and `db.transaction(cb)` REQUIRES a synchronous callback: an async callback
// would commit before the awaited work ran. Do not add `async` to these.

import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import { db, schema } from './db';
import { addDays, todayIso, toIsoDate } from './dates';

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

/**
 * Whether this household uses the dog tracker at all. Off by default; while it
 * is off the home card, /training and its actions all behave as if the feature
 * did not exist. Kept out of TrainingConfig on purpose: that type is what the
 * settings form round-trips, and the switch is saved by its own action.
 */
export function isTrainingEnabled(familyId: string): boolean {
  const row = db
    .select({ enabled: schema.families.trainingEnabled })
    .from(schema.families)
    .where(eq(schema.families.id, familyId))
    .get();
  if (!row) throw new Error(`No such family: ${familyId}`);
  return row.enabled;
}

/**
 * Turn the tracker on or off. Switching off also stops a running session, in
 * the same transaction, so a hidden feature never leaves one open behind it.
 * Returns the session that was stopped (or null) so the caller can disarm its
 * chime — this module owns no timers.
 */
export function setTrainingEnabled(
  familyId: string,
  enabled: boolean,
  now: number = Date.now()
): OpenSession | null {
  return db.transaction(() => {
    db.update(schema.families)
      .set({ trainingEnabled: enabled })
      .where(eq(schema.families.id, familyId))
      .run();
    return enabled ? null : stopSession(familyId, now);
  });
}

export type TrainingSettingsInput = {
  dogName: unknown;
  capMinutes: unknown;
  targetMin: unknown;
  targetMax: unknown;
};

export type ParsedTrainingSettings =
  | { ok: true; value: TrainingConfig }
  | { ok: false; error: string };

/**
 * Validate submitted training settings. Pure — no database, no request — so the
 * rules are testable on their own; /settings calls this and turns a failure into
 * its fail(400, { error }).
 *
 * capMinutes is bounded at both ends because it also bounds the chime's
 * setTimeout delay. targetMax is compared against the SUBMITTED targetMin, not
 * the stored one, so one save cannot leave max below min.
 */
export function parseTrainingSettings(raw: TrainingSettingsInput): ParsedTrainingSettings {
  const dogName = raw.dogName == null ? '' : String(raw.dogName).trim();
  const capMinutes = Number(raw.capMinutes);
  const targetMin = Number(raw.targetMin);
  const targetMax = Number(raw.targetMax);

  if (!dogName) return { ok: false, error: 'Name cannot be empty.' };
  if (!Number.isInteger(capMinutes) || capMinutes < 1 || capMinutes > 180) {
    return { ok: false, error: 'Cap must be between 1 and 180 minutes.' };
  }
  if (!Number.isInteger(targetMin) || targetMin < 1 || targetMin > 10) {
    return { ok: false, error: 'Daily target must be between 1 and 10.' };
  }
  if (!Number.isInteger(targetMax) || targetMax < targetMin || targetMax > 10) {
    return { ok: false, error: 'The upper target must be at least the lower one.' };
  }

  return { ok: true, value: { dogName, capMinutes, targetMin, targetMax } };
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

export type DayCount = { date: string; count: number };

/** Does this row count? Closed, and at least MIN_COUNTED_MS long. */
function counts(row: { startedAt: number; endedAt: number | null }): boolean {
  return row.endedAt !== null && row.endedAt - row.startedAt >= MIN_COUNTED_MS;
}

/**
 * How many sessions count toward `isoDate`. Open sessions contribute nothing
 * until stopped — their duration is not yet known, so today's dots fill on Stop
 * rather than on Start.
 */
export function countForDate(familyId: string, isoDate: string): number {
  const rows = db
    .select({
      startedAt: schema.activitySessions.startedAt,
      endedAt: schema.activitySessions.endedAt,
    })
    .from(schema.activitySessions)
    .where(
      and(
        eq(schema.activitySessions.familyId, familyId),
        eq(schema.activitySessions.localDate, isoDate)
      )
    )
    .all();
  return rows.filter(counts).length;
}

/**
 * Per-day counts for the seven days ending on `today`, oldest first, with zeroes
 * filled in. One query over the range: ISO date strings sort lexicographically,
 * so a BETWEEN on text is correct here.
 */
export function lastSevenDays(familyId: string, today: string = todayIso()): DayCount[] {
  const dates: string[] = [];
  for (let i = 6; i >= 0; i--) dates.push(addDays(today, -i));

  const rows = db
    .select({
      localDate: schema.activitySessions.localDate,
      startedAt: schema.activitySessions.startedAt,
      endedAt: schema.activitySessions.endedAt,
    })
    .from(schema.activitySessions)
    .where(
      and(
        eq(schema.activitySessions.familyId, familyId),
        gte(schema.activitySessions.localDate, dates[0]),
        lte(schema.activitySessions.localDate, today)
      )
    )
    .all();

  const tally = new Map<string, number>(dates.map((d) => [d, 0]));
  for (const row of rows) {
    if (!counts(row)) continue;
    const current = tally.get(row.localDate);
    if (current !== undefined) tally.set(row.localDate, current + 1);
  }
  return dates.map((date) => ({ date, count: tally.get(date) ?? 0 }));
}
