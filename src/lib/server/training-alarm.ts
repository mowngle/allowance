// The 15-minute training chime.
//
// A setTimeout dies with the process, so an open session would lose its chime
// across a restart or a deploy. rearmOpenSessions() is called at boot from
// hooks.server.ts and rebuilds the timers from the database: fire now if the cap
// has already passed, otherwise arm the remaining milliseconds.
//
// `alarmedAt` in the database makes the chime exactly-once, so a rearm (or a
// hot-reload) can never double-chime a session.
//
// Timers live on globalThis for the same reason backup.ts's scheduler does:
// Vite's hot-reload re-evaluates modules, and a module-level Map would leak a
// timer per reload.

import { eq, isNull } from 'drizzle-orm';
import { db, schema } from './db';
import { sendToPerson, type PushPayload } from './push';
import { getTrainingConfig } from './training';

export type PushSender = (personId: string, payload: PushPayload) => Promise<void>;

const globalStore = globalThis as unknown as {
  __allowanceTrainingTimers__?: Map<string, NodeJS.Timeout>;
};
const timers: Map<string, NodeJS.Timeout> = (globalStore.__allowanceTrainingTimers__ ??=
  new Map());

export function capChimePayload(dogName: string, capMinutes: number): PushPayload {
  return {
    title: `Still training ${dogName}?`,
    body: `${capMinutes} minutes with ${dogName} are up. Tap to stop the session.`,
    url: '/training',
    tag: 'training-cap',
    vibrate: [200, 100, 200, 100, 400],
    requireInteraction: true,
  };
}

export function disarmAlarm(sessionId: string): void {
  const t = timers.get(sessionId);
  if (t) {
    clearTimeout(t);
    timers.delete(sessionId);
  }
}

export function armAlarm(
  sessionId: string,
  fireAt: number,
  now: number = Date.now(),
  send: PushSender = sendToPerson
): void {
  disarmAlarm(sessionId);
  const delay = Math.max(0, fireAt - now);
  const t = setTimeout(() => {
    timers.delete(sessionId);
    void fireAlarm(sessionId, send).catch((e) =>
      console.error('[training-alarm] fire failed:', e)
    );
  }, delay);
  // Do not hold the event loop open for a pending chime.
  if (typeof t.unref === 'function') t.unref();
  timers.set(sessionId, t);
}

/**
 * Chime for `sessionId` if it is still open and has not chimed before.
 * `alarmedAt` is stamped before sending, so a concurrent rearm cannot
 * double-send.
 */
export async function fireAlarm(
  sessionId: string,
  send: PushSender = sendToPerson
): Promise<'sent' | 'already-alarmed' | 'closed' | 'missing'> {
  const row = db
    .select()
    .from(schema.activitySessions)
    .where(eq(schema.activitySessions.id, sessionId))
    .get();
  if (!row) return 'missing';
  if (row.endedAt !== null) return 'closed';
  if (row.alarmedAt !== null) return 'already-alarmed';

  db.update(schema.activitySessions)
    .set({ alarmedAt: Date.now() })
    .where(eq(schema.activitySessions.id, sessionId))
    .run();

  const config = getTrainingConfig(row.familyId);
  try {
    await send(row.personId, capChimePayload(config.dogName, config.capMinutes));
  } catch (e) {
    console.error('[training-alarm] push failed:', e);
  }
  return 'sent';
}

/**
 * Rebuild timers for every open session. Called once at boot.
 * Sessions that already chimed are left alone — the chime is exactly-once.
 */
export async function rearmOpenSessions(
  now: number = Date.now(),
  send: PushSender = sendToPerson
): Promise<{ fired: number; armed: number }> {
  const open = db
    .select({
      id: schema.activitySessions.id,
      familyId: schema.activitySessions.familyId,
      startedAt: schema.activitySessions.startedAt,
      alarmedAt: schema.activitySessions.alarmedAt,
    })
    .from(schema.activitySessions)
    .where(isNull(schema.activitySessions.endedAt))
    .all();

  let fired = 0;
  let armed = 0;
  for (const s of open) {
    if (s.alarmedAt !== null) continue;
    const { capMinutes } = getTrainingConfig(s.familyId);
    const fireAt = s.startedAt + capMinutes * 60_000;
    if (fireAt <= now) {
      await fireAlarm(s.id, send);
      fired++;
    } else {
      armAlarm(s.id, fireAt, now, send);
      armed++;
    }
  }
  if (fired || armed) {
    console.log(`[training-alarm] rearmed: ${fired} fired, ${armed} armed`);
  }
  return { fired, armed };
}
