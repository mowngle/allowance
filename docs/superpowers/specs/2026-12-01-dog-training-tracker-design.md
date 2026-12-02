# Dog Training Tracker — Design

**Date:** 2026-12-01
**Status:** Approved design, ready for implementation planning

## Problem

The family wants to train the dog, Amos, 2–3 times a day, and currently has no way
to know whether that is actually happening. Two things are needed:

1. A one-tap record of each training session — who trained him, and for how long.
2. A sound on the trainer's phone if a session runs past 15 minutes without being
   stopped, because the phone is in a pocket with the screen off while the
   training happens.

The underlying question the tool must answer is: *did we train Amos 2–3 times a
day this week?*

## Decisions taken during design

These were settled by explicit choice, and the reasoning matters more than the
outcome:

- **The alarm is a web push notification, not a real alarm.** A push arrives as a
  normal notification: it is suppressed by Do Not Disturb and by a muted phone. A
  real alarm that rings through silent mode is only available to the OS timer,
  which cannot record who trained. A notification chime was judged sufficient.
  This is a known, accepted limitation, not an oversight.
- **One chime, not a repeating nag.**
- **This lives inside the allowance app, not a new repo.** The valuable thing to
  reuse is infrastructure, not the chore schema: web push with VAPID keys already
  provisioned, device-to-person identity, the parent PIN, LAN hosting, the PWA
  already installed on the family's home screens, and the Fire-tablet wrapper. A
  second service would mean a second VAPID keypair, re-granting notification
  permission on every phone, and a second thing to deploy and back up — for two
  tables' worth of feature.
- **Training does not feed chores, payouts, or the leaderboard.** It is a log.
- **"Who trained" comes straight from the device**, with no picker. A device
  already belongs to exactly one person. If somebody uses another person's phone,
  the log will name the wrong person; this was accepted in exchange for a
  genuinely one-tap start.
- **Anyone in the household may stop or discard anyone's session.** *Added after
  review:* this fell out of the one-tap, no-picker design but was never written
  down, and it is the decision that makes an accidental Discard a loss of
  someone else's data rather than only your own. It stays — a household of two
  adults chasing a dog should not need permissions — but it is why Discard must
  never sit where a Stop tap might land.

### Why not build this on top of `chores`

Considered and rejected. The existing chore schema collides with the requirement
in three places:

1. `chores.assigneeId` is `NOT NULL` — every chore belongs to exactly one person.
   "Whoever gets to Amos first" has no owner, and making the assignee nullable
   ripples into the weekly review, the leaderboard, and the kid views.
2. `UNIQUE(chore_id, due_date)` permits one instance per chore per day, enforced
   by index. Two or three sessions a day violates it directly.
3. Chore instances record `markedDoneAt` and `confirmedBy` but no "done by",
   because the assignee was always implied. "Who trained him" is precisely the
   field that does not exist.

Contorting a schema that payout logic depends on, in order to reuse a table, was
not worth it. The infrastructure is reused; the table is not.

## Non-goals

**Permanent.** These are not deferred, not phase two. They will never be goals,
and a future change should not reintroduce them without a new decision:

- Multiple dogs, or tracking any second activity
- Per-person statistics, or any screen that aggregates by trainer
- Streaks, badges, or gamification of training
- An end-of-day nudge when the daily target has not been met
- Any link to chore credit, the weekly responsibility percentage, or allowance

The seven-day strip answers the motivating question on its own. That is the whole
product.

## Data model

One new table. Four defaulted columns added to `families`, which is already where
per-household configuration lives alongside `payoutDay` and the payout rates.

```
families   + dogName      text    default 'Amos'
           + capMinutes   integer default 15
           + targetMin    integer default 2
           + targetMax    integer default 3

activity_sessions
  id         text primary key            -- crypto.randomUUID()
  familyId   text not null → families.id (on delete cascade)
  personId   text not null → persons.id  -- who trained; from the device
  localDate  text not null               -- 'YYYY-MM-DD', stamped at START
  startedAt  integer not null            -- epoch ms
  endedAt    integer                     -- null = in progress
  alarmedAt  integer                     -- null = chime has not fired

  index  (familyId, localDate)
  partial UNIQUE (familyId) WHERE ended_at IS NULL
```

Conventions follow `schema.ts`: text UUID ids generated in app code, integer
epoch-millisecond timestamps, ISO date strings for dates without a time.

### Model decisions

- **`localDate` is stamped at start, not derived at read time.** A session begun
  at 11:55pm counts toward the day it began, and "how many times today" is a
  single indexed count with no timezone arithmetic on read. The value comes from
  `todayIso()` in `dates.ts` — server local time, the same basis the chore and
  payout code already uses.
- **The partial unique index is the concurrency guard.** One open session per
  household. If two phones tap Start simultaneously, the losing insert fails and
  the endpoint returns the *existing* open session rather than an error — an
  idempotent start, the same shape as the transactional double-tap fix in commit
  `3c4ae9d`.
- **A session shorter than 60 seconds is logged but excluded from the daily
  count.** Derived from `endedAt - startedAt`; no column. This exists because a
  mis-tap that reports "2 of 2 done today" would quietly defeat the only question
  the tool is for.
- **An open session does not count toward today until it is stopped**, because
  its duration is not yet known. Today's dots fill on Stop, not on Start.
- **Nothing is ever deleted.** Discard sets `endedAt = startedAt`, producing a
  zero-length session that the 60-second rule already excludes from counts — no
  new column and no delete.
  *Corrected after review:* an earlier draft justified this by saying a
  40-second session "sitting visibly in the log explains itself". There is no
  log view in this design, and specifying one would be scope the feature does
  not need. Instead, stopping a session shorter than the threshold says so
  inline — "That was only 0:45 — too short to count" — so a mis-tap reads as
  too short rather than as the app losing the session. Without that line the
  rule is invisible at exactly the moment it matters.
- **`personId` is recorded but never aggregated.** See non-goals.

## The 15-minute chime

**Arming.** On start, `fireAt = startedAt + capMinutes × 60000`. An in-process
`setTimeout` is armed for that moment.

**Firing.** When the timer fires, if the session is still open, push to that
person's devices and stamp `alarmedAt`. `alarmedAt` makes the chime
exactly-once, so a rearm cannot double-fire it.

**Stopping.** Stop clears the timer and sets `endedAt`.

**Surviving restart.** A `setTimeout` dies with the process, so an open session
would lose its chime across a restart or a deploy. `rearmOpenSessions()` runs at
boot from `hooks.server.ts`, beside `scheduleReviewReminder()` and the other
schedulers: for each open session it fires immediately if `fireAt` has passed and
`alarmedAt` is null, otherwise it re-arms the remaining milliseconds.

*Corrected after review:* an earlier draft said this "uses the same `globalThis`
guard as `backup.ts`". It does not, and the difference matters to anyone reading
the code later. `backup.ts` guards *the scheduler* against running twice; here
only the **timers map** lives on `globalThis`, so it survives a hot reload. There
is no "already ran" flag, and none is needed: re-entry is safe because `armAlarm`
disarms any existing timer for that id before arming, and because `alarmedAt`
makes the chime exactly-once. Do not go looking for a guard that isn't there and
"fix" its absence.

**Forgotten stops.** The partial unique index means one session left open blocks
every future start, so this case must be handled explicitly rather than left to
rot. There is no auto-close: a session is **stale once `now > startedAt +
capMinutes`** — the same instant the chime fires — and `/training` leads with the
stale state, "Still training? Started 2h 14m ago", offering Stop and Discard. So
the running state covers the first `capMinutes` and the stale state takes over
from there. One mechanism, and it surfaces the forgetting instead of hiding it.

**Staleness is a property of the session, not of one page.** *Added after
review:* an earlier draft described it only as a state of `/training`, which is
exactly how the home-page entry card shipped showing a three-day-old abandoned
session as a green "training now". Every surface that displays an open session
must show it as stale, because a forgotten session blocks every future start and
the home page is the screen most likely to be looked at while one is stuck.

Three components evaluate this one concept: the server at page load, the client
on its one-second tick, and the server's own timer. They are reconciled by the
client deriving elapsed time from a server-supplied `serverNow` offset rather
than its own clock, so `overCap` agrees with `isStale` by construction. An
earlier draft claimed "one mechanism, no third threshold", which overstated it —
there is one *rule*, evaluated in three places, and the offset is what keeps
them honest.

**Push targeting.** This needs a new `sendToPerson()` alongside the existing
`sendToFamilyParents()`: the chime belongs to whoever is outside with the dog, not
to the whole household. `schema.ts` notes that kid tablets use the wrapper APK's
local notifications rather than web push, so a session started from a Fire tablet
has no subscription to chime. In that case `sendToPerson()` falls back to the
family's parents, so the alarm always lands somewhere rather than silently going
nowhere.

**Payload and service worker.** The payload carries `vibrate` and
`requireInteraction`, with tag `training-cap`. The service worker currently builds
a fixed `NotificationOptions`; it must pass these two through *only when present*,
so the existing chore-done and review-reminder pushes keep behaving exactly as
they do today.

**Foreground belt-and-braces.** If the page is open and focused when the cap is
reached, it also plays an `<audio>` element. Free, and it covers the case where
the phone suppressed the notification.

## The screen

One route, `/training`, phone-first, in the existing Tailwind idiom. A single card
with three states:

- **Idle** — the dog's name, one thumb-sized Start button, today's progress as
  dots, and below it a compact seven-day strip of per-day counts. The strip is
  what answers the motivating question at a glance. The dots render as
  `targetMax` slots in total: the first `targetMin` are solid when earned and
  hollow when not, and the remaining `targetMax - targetMin` are drawn as outline
  "bonus" slots that fill only when reached. At the default 2–3 that is three
  slots, the third marked optional.
- **Running** — a live `mm:ss` counting up, who is training, one Stop button. The
  count-up is computed client-side from `startedAt`, so locking the phone and
  returning shows the correct elapsed time.
- **Stale** — "Still training? Started 2h 14m ago", with Stop and Discard.

**Entry point.** `+layout.svelte` has no navigation, so the way in lives on the
home page: a card on `/` showing today's dots, tapping through to `/training`.

**Configuration.** The four `families` columns are edited on the existing
`/settings` page, beside the payout settings, under the parent PIN already
guarding it. There is no first-run creation flow — the defaults are usable
immediately. Start and Stop are open to everyone; only configuration is gated.

## Testing

Vitest, colocated `*.test.ts`, with the clock injected the way
`remindMissedReviews(nowIso)` already does it — no frozen global time.

- Start creates a session; a concurrent second Start returns the same open
  session rather than erroring
- Stop sets `endedAt` and disarms the timer
- A 40-second session is logged but excluded from the daily count; a 6-minute
  session counts
- A session begun at 11:55pm buckets to its start day, not the day it ended
- Rearm at boot fires an overdue open session exactly once; `alarmedAt` prevents
  a second chime
- Rearm re-arms, rather than fires, a session whose cap is still in the future
- An open session past the cap reports as stale; one a minute short of it does not
- An open session contributes nothing to today's count until it is stopped
- Discard sets `endedAt = startedAt`, is excluded from counts, and frees the
  unique index for a new start
- `sendToPerson()` targets only that person's devices, and falls back to the
  family's parents when that person has no subscription

## Migration and integration

- Schema change via `drizzle-kit generate`, applied with `npm run db:migrate`.
  The added `families` columns are all defaulted, so existing rows migrate
  without touching payout behaviour.
- `backup.ts` builds its table counts generically rather than from a hard-coded
  list. **Verify this during implementation** rather than relying on the README's
  claim, and confirm `activity_sessions` appears in a fresh backup.
- Full test suite via `npx svelte-kit sync && npm test`.

## Files

| File | Change |
|---|---|
| `src/lib/server/schema.ts` | `activity_sessions` table, four `families` columns, type exports |
| `drizzle/` | generated migration |
| `src/lib/server/training.ts` *(+ test)* | start, stop, discard, stale check, daily and weekly counts |
| `src/lib/server/training-alarm.ts` *(+ test)* | arm, disarm, `rearmOpenSessions()` |
| `src/lib/server/push.ts` *(+ test)* | `sendToPerson()`, widen `PushPayload` with `vibrate` / `requireInteraction` |
| `src/service-worker.ts` | pass the two new options through when present |
| `src/hooks.server.ts` | `rearmOpenSessions()` at boot |
| `src/routes/training/+page.server.ts`, `+page.svelte` | page, load, start/stop/discard form actions |
| `src/routes/settings/` | the four configuration fields |
| `src/routes/+page.svelte` | entry card with today's dots |
