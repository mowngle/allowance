// /training — start and stop a training session. Open to everyone in the
// household: no PIN gate here. Only the configuration on /settings is gated.
//
// The whole route exists only for households that switched the tracker on. The
// actions check that themselves: an action is POST-able without `load` running.

import type { Actions, PageServerLoad } from './$types';
import { fail, redirect } from '@sveltejs/kit';
import {
  getTrainingConfig,
  getOpenSession,
  startSession,
  stopSession,
  discardSession,
  isStale,
  isTrainingEnabled,
  countForDate,
  lastSevenDays,
  MIN_COUNTED_MS,
} from '$lib/server/training';
import { armAlarm, disarmAlarm } from '$lib/server/training-alarm';
import { todayIso } from '$lib/server/dates';

export const load: PageServerLoad = async ({ locals }) => {
  const session = locals.session;
  if (!session) throw redirect(303, '/claim');
  if (!isTrainingEnabled(session.familyId)) throw redirect(303, '/');

  const config = getTrainingConfig(session.familyId);
  const open = getOpenSession(session.familyId);
  const today = todayIso();

  return {
    config,
    open,
    stale: open ? isStale(open.startedAt, config.capMinutes) : false,
    todayCount: countForDate(session.familyId, today),
    week: lastSevenDays(session.familyId, today),
    // The clock the page counts against. A device whose clock drifts ahead of
    // the server would otherwise show a wrong elapsed time — and, if ahead by
    // more than the cap, the stale card the instant a session starts.
    serverNow: Date.now(),
    // Passed down rather than imported into the component: importing from
    // $lib/server in a .svelte file would pull server code into the client bundle.
    minCountedMs: MIN_COUNTED_MS,
  };
};

export const actions: Actions = {
  start: async ({ locals }) => {
    const session = locals.session;
    if (!session) return fail(403, { error: 'Not allowed.' });
    if (!isTrainingEnabled(session.familyId)) return fail(404, { error: 'Not available.' });

    // Idempotent: a double-tap returns the session already running, and must
    // not re-arm (that would reset its timer).
    const { session: s, created } = startSession(session.familyId, session.personId);
    if (created) {
      const { capMinutes } = getTrainingConfig(session.familyId);
      armAlarm(s.id, s.startedAt + capMinutes * 60_000);
    }
    return { ok: true };
  },

  stop: async ({ locals }) => {
    const session = locals.session;
    if (!session) return fail(403, { error: 'Not allowed.' });
    if (!isTrainingEnabled(session.familyId)) return fail(404, { error: 'Not available.' });
    // One clock for both answers: `now` is what gets persisted as endedAt and
    // what the page is told. Taking a second Date.now() here would let a stop
    // landing on the 60-second boundary be counted one way and explained the
    // other — no dot, and no "too short" line either.
    const now = Date.now();
    const stopped = stopSession(session.familyId, now);
    if (!stopped) return { ok: true };
    disarmAlarm(stopped.id);
    // Tell the page when a session was too short to count, so a mis-tap reads
    // as "too short" rather than as the app losing the session.
    return { ok: true, elapsedMs: now - stopped.startedAt };
  },

  discard: async ({ locals }) => {
    const session = locals.session;
    if (!session) return fail(403, { error: 'Not allowed.' });
    if (!isTrainingEnabled(session.familyId)) return fail(404, { error: 'Not available.' });
    const dropped = discardSession(session.familyId);
    if (dropped) disarmAlarm(dropped.id);
    return { ok: true };
  },
};
