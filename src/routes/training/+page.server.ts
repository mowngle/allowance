// /training — start and stop a training session. Open to everyone in the
// household: no PIN gate here. Only the configuration on /settings is gated.

import type { Actions, PageServerLoad } from './$types';
import { fail, redirect } from '@sveltejs/kit';
import {
  getTrainingConfig,
  getOpenSession,
  startSession,
  stopSession,
  discardSession,
  isStale,
  countForDate,
  lastSevenDays,
} from '$lib/server/training';
import { armAlarm, disarmAlarm } from '$lib/server/training-alarm';
import { todayIso } from '$lib/server/dates';

export const load: PageServerLoad = async ({ locals }) => {
  const session = locals.session;
  if (!session) throw redirect(303, '/claim');

  const config = getTrainingConfig(session.familyId);
  const open = getOpenSession(session.familyId);
  const today = todayIso();

  return {
    config,
    open,
    stale: open ? isStale(open.startedAt, config.capMinutes) : false,
    todayCount: countForDate(session.familyId, today),
    week: lastSevenDays(session.familyId, today),
  };
};

export const actions: Actions = {
  start: async ({ locals }) => {
    const session = locals.session;
    if (!session) return fail(403, { error: 'Not allowed.' });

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
    const stopped = stopSession(session.familyId);
    if (stopped) disarmAlarm(stopped.id);
    return { ok: true };
  },

  discard: async ({ locals }) => {
    const session = locals.session;
    if (!session) return fail(403, { error: 'Not allowed.' });
    const dropped = discardSession(session.familyId);
    if (dropped) disarmAlarm(dropped.id);
    return { ok: true };
  },
};
