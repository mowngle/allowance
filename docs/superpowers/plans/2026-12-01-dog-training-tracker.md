# Dog Training Tracker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Log who trained the dog and for how long, with a push chime to the trainer's phone if a session runs past a 15-minute cap.

**Architecture:** One new table, `activity_sessions`, plus four defaulted config columns on `families`. Session logic is a pure-ish server module (`training.ts`) with an injectable clock; the chime is an in-process `setTimeout` re-armed from the database at boot so it survives restarts. A partial unique index enforces one open session per household and doubles as the double-tap race guard. Nothing in the chore, payout, or leaderboard code is touched.

**Tech Stack:** SvelteKit (`adapter-node`) · better-sqlite3 + Drizzle ORM · TailwindCSS · `web-push` · Vitest

**Spec:** `docs/superpowers/specs/2026-12-01-dog-training-tracker-design.md`

## Global Constraints

- **SQLite via better-sqlite3 is synchronous.** `db.transaction(cb)` requires a **synchronous** callback — an `async` callback commits before the awaited work runs. The functions in `training.ts` are therefore declared non-`async` and use `.all()` / `.get()` / `.run()`, even though the rest of the codebase often `await`s Drizzle calls.
- **IDs** are text UUIDs generated in app code via `crypto.randomUUID()`.
- **Timestamps** are integer Unix epoch **milliseconds**. **Dates** without a time are ISO `'YYYY-MM-DD'` strings in **server local time**, obtained from `dates.ts` (`todayIso`, `toIsoDate`, `addDays`). Never `Date.prototype.toISOString().slice(0,10)` — that is UTC and will mis-bucket evening sessions.
- **`MIN_COUNTED_MS = 60_000`.** A session shorter than one minute is logged but excluded from every count.
- **Stale threshold:** a session is stale when `now > startedAt + capMinutes * 60_000` — the same instant the chime fires. No third threshold.
- **Discard** sets `endedAt = startedAt`. Rows are never deleted.
- **Defaults** for the new `families` columns: `dogName='Amos'`, `capMinutes=15`, `targetMin=2`, `targetMax=3`.
- **Permanent non-goals** (do not add, even if convenient): multiple dogs or activities, per-trainer aggregation screens, streaks or badges, end-of-day nudges, any link to chore credit or allowance.
- **On a fresh clone, run `npx svelte-kit sync` once** before the test suite — it generates the tsconfig base the suite needs.
- **Test command shape:** `npx vitest run <file> -t "<test name>"`. Full suite: `npx svelte-kit sync && npm test`.
- Existing push behaviour must not change. The service worker may only *add* notification options when the payload supplies them.
- **The server's timezone must be the family's timezone.** Every `localDate` is stamped from server local time. `deploy/compose.yml` currently sets no `TZ`, and `node:20-bookworm-slim` defaults to UTC — so in Docker an evening session would bucket to the next day. Task 11 fixes the deployment; nothing in Tasks 1–10 depends on it, because every test constructs times with `new Date(y, m, d, h, m)`, which is local-time-based and therefore timezone-independent.

## File Structure

| File | Responsibility |
|---|---|
| `src/lib/server/schema.ts` | `activity_sessions` table; four `families` columns; type export |
| `drizzle/<generated>.sql` | migration |
| `src/lib/server/test/seed.ts` | add `seedParent`, `seedTrainingSession` |
| `src/lib/server/training.ts` | config read, start, stop, discard, stale check, counts. No push, no timers. |
| `src/lib/server/training-alarm.ts` | timer lifecycle only: arm, disarm, fire, rearm-at-boot |
| `src/lib/server/push.ts` | add `sendToPerson`; widen `PushPayload` |
| `src/service-worker.ts` | pass `vibrate` / `requireInteraction` through when present |
| `src/hooks.server.ts` | call `rearmOpenSessions()` at boot |
| `src/lib/components/TrainingDots.svelte` | progress dots, shared by `/training` and `/` |
| `src/routes/training/+page.server.ts` | load + start/stop/discard actions |
| `src/routes/training/+page.svelte` | idle / running / stale card, seven-day strip |
| `src/routes/settings/+page.server.ts`, `+page.svelte` | config fields |
| `src/routes/+page.server.ts`, `+page.svelte` | home entry card |

The split between `training.ts` (database, no side effects) and `training-alarm.ts` (timers and push) is deliberate: it keeps the counting rules testable without stubbing timers, and the timer logic testable without a real push endpoint.

---

### Task 1: Schema, migration, and the one-open-session guard

**Files:**
- Modify: `src/lib/server/schema.ts`
- Create: `drizzle/<generated>.sql` (via drizzle-kit)
- Modify: `src/lib/server/test/seed.ts`
- Test: `src/lib/server/training-schema.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `schema.activitySessions` with columns `id, familyId, personId, localDate, startedAt, endedAt, alarmedAt`; `schema.families.dogName / capMinutes / targetMin / targetMax`; type `ActivitySession`; seed helpers `seedParent(familyId, name?): string` and `seedTrainingSession(opts): string`.

- [ ] **Step 1: Add the four config columns to `families`**

In `src/lib/server/schema.ts`, inside the existing `families` table definition, immediately before the `createdAt` line:

```ts
  // ─── Dog training tracker ──────────────────────────────────────────────
  // One tracked activity per household, by design (see the spec's non-goals).
  dogName: text('dog_name').notNull().default('Amos'),
  capMinutes: integer('cap_minutes').notNull().default(15),
  targetMin: integer('target_min').notNull().default(2),
  targetMax: integer('target_max').notNull().default(3),
```

- [ ] **Step 2: Add the `activity_sessions` table**

Change the top-level import in `schema.ts` to include `sql`:

```ts
import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
```

Then append this table after `choreInstances` (before `payoutCycles`):

```ts
// ─── Activity Sessions (dog training) ────────────────────────────────────────
//
// One row per training session. `localDate` is stamped at START, so a session
// begun at 11:55pm counts toward the day it began and "how many times today" is
// a single indexed count with no timezone arithmetic on read.
//
// endedAt null = in progress. A discard sets endedAt = startedAt, producing a
// zero-length row that the 60-second rule already excludes from counts; rows are
// never deleted.
//
// The partial unique index allows exactly one open session per household. It is
// also the double-tap race guard: the losing insert fails and the caller returns
// the existing open session instead of erroring.

export const activitySessions = sqliteTable(
  'activity_sessions',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    // Who trained — taken from the device's person, with no picker.
    personId: text('person_id')
      .notNull()
      .references(() => persons.id, { onDelete: 'cascade' }),
    localDate: text('local_date').notNull(), // 'YYYY-MM-DD', stamped at start
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    alarmedAt: integer('alarmed_at'),
  },
  (t) => ({
    familyDateIdx: index('activity_sessions_family_date_idx').on(t.familyId, t.localDate),
    oneOpenPerFamily: uniqueIndex('activity_sessions_one_open_per_family')
      .on(t.familyId)
      .where(sql`${t.endedAt} is null`),
  })
);
```

And add to the type exports at the bottom of the file:

```ts
export type ActivitySession = typeof activitySessions.$inferSelect;
```

- [ ] **Step 3: Generate the migration**

Run: `npx drizzle-kit generate`
Expected: a new file under `drizzle/` containing `CREATE TABLE \`activity_sessions\``, four `ALTER TABLE \`families\` ADD ...` statements, and the two `CREATE INDEX` / `CREATE UNIQUE INDEX` statements.

- [ ] **Step 4: Verify the partial index actually made it into the SQL**

Run: `grep -ri "one_open_per_family" drizzle/`
Expected: a line containing both `CREATE UNIQUE INDEX` and `where "ended_at" is null`.

If the `where` clause is **absent**, hand-edit the generated `.sql` file so the statement reads exactly:

```sql
CREATE UNIQUE INDEX `activity_sessions_one_open_per_family` ON `activity_sessions` (`family_id`) WHERE "ended_at" is null;
```

Without the `WHERE`, the index would permit only one session per household *ever*, and Task 2's second test would fail with a confusing constraint error rather than the intended behaviour. Do not proceed until the grep matches.

- [ ] **Step 5: Add the seed helpers**

Append to `src/lib/server/test/seed.ts`:

```ts
export function seedParent(familyId: string, name = 'Parent'): string {
  const id = crypto.randomUUID();
  db.insert(schema.persons)
    .values({ id, familyId, name, role: 'parent', createdAt: Date.now() })
    .run();
  return id;
}

export function seedTrainingSession(opts: {
  familyId: string;
  personId: string;
  localDate: string;
  startedAt: number;
  endedAt?: number | null;
  alarmedAt?: number | null;
}): string {
  const id = crypto.randomUUID();
  db.insert(schema.activitySessions)
    .values({
      id,
      familyId: opts.familyId,
      personId: opts.personId,
      localDate: opts.localDate,
      startedAt: opts.startedAt,
      endedAt: opts.endedAt ?? null,
      alarmedAt: opts.alarmedAt ?? null,
    })
    .run();
  return id;
}
```

- [ ] **Step 6: Write the failing test**

Create `src/lib/server/training-schema.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import { seedFamily, seedParent, seedTrainingSession } from './test/seed';

describe('activity_sessions schema', () => {
  it('allows only one open session per family', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({ familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 1000 });

    expect(() =>
      seedTrainingSession({
        familyId: fam,
        personId: dad,
        localDate: '2026-12-01',
        startedAt: 2000,
      })
    ).toThrow(/UNIQUE/i);
  });

  it('allows many closed sessions per family on the same day', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 1000, endedAt: 2000,
    });
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 3000, endedAt: 4000,
    });
    // ...and one open alongside them.
    seedTrainingSession({
      familyId: fam, personId: dad, localDate: '2026-12-01', startedAt: 5000,
    });

    expect(db.select().from(schema.activitySessions).all()).toHaveLength(3);
  });

  it('does not constrain two different families both having an open session', () => {
    const famA = seedFamily('A');
    const famB = seedFamily('B');
    const a = seedParent(famA, 'A-parent');
    const b = seedParent(famB, 'B-parent');
    seedTrainingSession({ familyId: famA, personId: a, localDate: '2026-12-01', startedAt: 1 });
    seedTrainingSession({ familyId: famB, personId: b, localDate: '2026-12-01', startedAt: 1 });
    expect(db.select().from(schema.activitySessions).all()).toHaveLength(2);
  });

  it('gives families the documented training defaults', () => {
    const fam = seedFamily();
    const row = db.select().from(schema.families).where(eq(schema.families.id, fam)).get()!;
    expect(row.dogName).toBe('Amos');
    expect(row.capMinutes).toBe(15);
    expect(row.targetMin).toBe(2);
    expect(row.targetMax).toBe(3);
  });
});
```

- [ ] **Step 7: Run the tests**

Run: `npx vitest run src/lib/server/training-schema.test.ts`
Expected: 4 passed. The migration is applied by `test/setup.ts` from the `drizzle/` folder, so no separate migrate step is needed for tests.

If "allows only one open session per family" fails because *no* error was thrown, the partial index is missing — return to Step 4.

- [ ] **Step 8: Apply the migration to the dev database**

Run: `npm run db:migrate`
Expected: exits 0.

- [ ] **Step 9: Commit**

```bash
git add src/lib/server/schema.ts drizzle/ src/lib/server/test/seed.ts src/lib/server/training-schema.test.ts
git commit -m "feat(training): add activity_sessions table and family training config

One open session per household is enforced by a partial unique index on
(family_id) WHERE ended_at IS NULL, which doubles as the double-tap guard."
```

---

### Task 2: Start a session (idempotent)

**Files:**
- Create: `src/lib/server/training.ts`
- Test: `src/lib/server/training.test.ts`

**Interfaces:**
- Consumes: `schema.activitySessions`, `schema.families`, seed helpers from Task 1.
- Produces:
  - `MIN_COUNTED_MS: number` (60_000)
  - `type TrainingConfig = { dogName: string; capMinutes: number; targetMin: number; targetMax: number }`
  - `type OpenSession = { id: string; personId: string; personName: string; startedAt: number; alarmedAt: number | null }`
  - `getTrainingConfig(familyId: string): TrainingConfig`
  - `getOpenSession(familyId: string): OpenSession | null`
  - `startSession(familyId: string, personId: string, now?: number): { session: OpenSession; created: boolean }`

- [ ] **Step 1: Write the failing test**

Create `src/lib/server/training.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: FAIL — `Failed to resolve import "./training"`.

- [ ] **Step 3: Write the implementation**

Create `src/lib/server/training.ts`:

```ts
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
import { toIsoDate, todayIso, addDays } from './dates';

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
 * in-transaction read cannot see.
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: 6 passed.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/training.ts src/lib/server/training.test.ts
git commit -m "feat(training): idempotent session start

A second Start returns the existing open session rather than erroring,
the same shape as the transactional double-tap fix in 3c4ae9d."
```

---

### Task 3: Stop, discard, and the stale check

**Files:**
- Modify: `src/lib/server/training.ts`
- Test: `src/lib/server/training.test.ts`

**Interfaces:**
- Consumes: `getOpenSession`, `OpenSession` from Task 2.
- Produces:
  - `stopSession(familyId: string, now?: number): OpenSession | null` — returns the session that was stopped, or null if none was open
  - `discardSession(familyId: string): OpenSession | null`
  - `isStale(startedAt: number, capMinutes: number, now?: number): boolean`

- [ ] **Step 1: Write the failing test**

Append to `src/lib/server/training.test.ts` (and extend the import to
`import { getTrainingConfig, getOpenSession, startSession, stopSession, discardSession, isStale } from './training';`):

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: FAIL — `stopSession is not a function` (and the same for `discardSession`, `isStale`).

- [ ] **Step 3: Write the implementation**

Append to `src/lib/server/training.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: 15 passed.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/training.ts src/lib/server/training.test.ts
git commit -m "feat(training): stop, discard, and the stale threshold

Discard sets endedAt = startedAt so the 60-second rule excludes it from
counts without a new column and without deleting the row."
```

---

### Task 4: The counting rules

**Files:**
- Modify: `src/lib/server/training.ts`
- Test: `src/lib/server/training.test.ts`

**Interfaces:**
- Consumes: `MIN_COUNTED_MS`, `schema.activitySessions`.
- Produces:
  - `countForDate(familyId: string, isoDate: string): number`
  - `type DayCount = { date: string; count: number }`
  - `lastSevenDays(familyId: string, today?: string): DayCount[]` — oldest first, exactly 7 entries, zero-filled

- [ ] **Step 1: Write the failing test**

Append to `src/lib/server/training.test.ts` (extend the import with `countForDate, lastSevenDays`):

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: FAIL — `countForDate is not a function`.

- [ ] **Step 3: Write the implementation**

Append to `src/lib/server/training.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/lib/server/training.test.ts`
Expected: 24 passed.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/training.ts src/lib/server/training.test.ts
git commit -m "feat(training): daily counts and the seven-day strip

Sessions under a minute, open sessions and discards do not count. Days
bucket by start date, so an 11:55pm session belongs to the day it began."
```

---

### Task 5: Push to one person, and the service-worker passthrough

**Files:**
- Modify: `src/lib/server/push.ts`
- Modify: `src/service-worker.ts`
- Test: `src/lib/server/push-to-person.test.ts`

**Interfaces:**
- Consumes: `schema.pushSubscriptions`, `schema.devices`, `schema.persons`.
- Produces:
  - `PushPayload` widened with `vibrate?: number[]` and `requireInteraction?: boolean`
  - `resolvePersonTargets(personId: string): Promise<PushTarget[]>` — exported for testing; returns that person's subscriptions, or the family's parents' subscriptions as a fallback
  - `type PushTarget = { id: string; endpoint: string; p256dh: string; auth: string }`
  - `sendToPerson(personId: string, payload: PushPayload): Promise<void>`

**Why `resolvePersonTargets` is exported:** the targeting rule is the part worth testing, and it is testable without VAPID keys or a network. `sendToPerson` is then a thin wrapper over it plus the existing send loop.

- [ ] **Step 1: Write the failing test**

Create `src/lib/server/push-to-person.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { db, schema } from '$lib/server/db';
import { resolvePersonTargets } from './push';
import { seedFamily, seedParent, seedKid } from './test/seed';

function seedDevice(familyId: string, personId: string, name = 'Phone'): string {
  const id = crypto.randomUUID();
  db.insert(schema.devices)
    .values({
      id, familyId, personId, name, kind: 'phone',
      firstClaimedAt: Date.now(), lastSeenAt: Date.now(),
      cookieTokenHash: crypto.randomUUID(),
    })
    .run();
  return id;
}

function seedSubscription(deviceId: string, endpoint: string): void {
  db.insert(schema.pushSubscriptions)
    .values({
      id: crypto.randomUUID(), deviceId, endpoint,
      p256dh: 'p', auth: 'a', createdAt: Date.now(),
    })
    .run();
}

describe('resolvePersonTargets', () => {
  it("returns only that person's subscriptions", async () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const mum = seedParent(fam, 'Mum');
    seedSubscription(seedDevice(fam, dad), 'https://push.example/dad');
    seedSubscription(seedDevice(fam, mum), 'https://push.example/mum');

    const targets = await resolvePersonTargets(dad);

    expect(targets.map((t) => t.endpoint)).toEqual(['https://push.example/dad']);
  });

  it("falls back to the family's parents when the person has no subscription", async () => {
    // A Fire tablet uses the wrapper APK's local notifications, so a kid's
    // device has no web-push subscription. The chime must still land somewhere.
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const kid = seedKid(fam, 'Mia');
    seedDevice(fam, kid, 'Fire tablet'); // device, but no subscription
    seedSubscription(seedDevice(fam, dad), 'https://push.example/dad');

    const targets = await resolvePersonTargets(kid);

    expect(targets.map((t) => t.endpoint)).toEqual(['https://push.example/dad']);
  });

  it('returns nothing when neither the person nor any parent is subscribed', async () => {
    const fam = seedFamily();
    const kid = seedKid(fam, 'Mia');
    expect(await resolvePersonTargets(kid)).toEqual([]);
  });

  it('returns nothing for an unknown person', async () => {
    expect(await resolvePersonTargets(crypto.randomUUID())).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/server/push-to-person.test.ts`
Expected: FAIL — `resolvePersonTargets is not a function`.

- [ ] **Step 3: Widen the payload and extract the send loop**

In `src/lib/server/push.ts`, replace the `PushPayload` type with:

```ts
export type PushPayload = {
  title: string;
  body: string;
  url?: string; // where notificationclick should navigate
  tag?: string; // notification group / dedup
  // Only the training chime sets these two; omitted elsewhere so existing
  // notifications keep their current behaviour exactly.
  vibrate?: number[];
  requireInteraction?: boolean;
};

export type PushTarget = { id: string; endpoint: string; p256dh: string; auth: string };
```

Then replace the body of `sendToFamilyParents` so the send loop is shared. The final shape of the two senders plus the shared helper:

```ts
async function deliver(targets: PushTarget[], payload: PushPayload): Promise<void> {
  if (!configure()) {
    console.warn('[push] VAPID keys not configured, skipping send.');
    return;
  }
  await Promise.all(
    targets.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 60 }
        );
      } catch (e: any) {
        // 404/410 means subscription expired — clean it up.
        if (e?.statusCode === 404 || e?.statusCode === 410) {
          db.delete(schema.pushSubscriptions)
            .where(eq(schema.pushSubscriptions.id, s.id))
            .run();
        } else {
          console.error('[push] send failed:', e?.statusCode, e?.body);
        }
      }
    })
  );
}

function subscriptionColumns() {
  return {
    id: schema.pushSubscriptions.id,
    endpoint: schema.pushSubscriptions.endpoint,
    p256dh: schema.pushSubscriptions.p256dh,
    auth: schema.pushSubscriptions.auth,
  };
}

async function parentTargets(familyId: string): Promise<PushTarget[]> {
  return db
    .select(subscriptionColumns())
    .from(schema.pushSubscriptions)
    .innerJoin(schema.devices, eq(schema.devices.id, schema.pushSubscriptions.deviceId))
    .innerJoin(schema.persons, eq(schema.persons.id, schema.devices.personId))
    .where(and(eq(schema.persons.familyId, familyId), eq(schema.persons.role, 'parent')));
}

export async function sendToFamilyParents(familyId: string, payload: PushPayload): Promise<void> {
  await deliver(await parentTargets(familyId), payload);
}

/**
 * Subscriptions to chime for `personId`.
 *
 * Prefers that person's own devices — the training chime belongs to whoever is
 * outside with the dog, not to the whole household. Kid tablets run the wrapper
 * APK and have no web-push subscription (see schema.ts), so when the person has
 * none we fall back to the family's parents rather than chiming nowhere.
 */
export async function resolvePersonTargets(personId: string): Promise<PushTarget[]> {
  const own = await db
    .select(subscriptionColumns())
    .from(schema.pushSubscriptions)
    .innerJoin(schema.devices, eq(schema.devices.id, schema.pushSubscriptions.deviceId))
    .where(eq(schema.devices.personId, personId));
  if (own.length > 0) return own;

  const person = await db
    .select({ familyId: schema.persons.familyId })
    .from(schema.persons)
    .where(eq(schema.persons.id, personId))
    .limit(1);
  const familyId = person[0]?.familyId;
  if (!familyId) return [];
  return parentTargets(familyId);
}

export async function sendToPerson(personId: string, payload: PushPayload): Promise<void> {
  await deliver(await resolvePersonTargets(personId), payload);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/lib/server/push-to-person.test.ts`
Expected: 4 passed.

- [ ] **Step 5: Confirm existing push behaviour is unchanged**

Run: `npx vitest run src/lib/server/review-reminder.test.ts`
Expected: PASS, unchanged.

- [ ] **Step 6: Pass the two new options through in the service worker**

In `src/service-worker.ts`, change the push listener's payload type and options construction:

```ts
sw.addEventListener('push', (event: PushEvent) => {
  let payload: {
    title?: string;
    body?: string;
    url?: string;
    tag?: string;
    vibrate?: number[];
    requireInteraction?: boolean;
  } = {};
  try {
    if (event.data) payload = event.data.json();
  } catch {
    if (event.data) payload = { body: event.data.text() };
  }

  const title = payload.title ?? 'Allowance';
  const options: NotificationOptions = {
    body: payload.body ?? '',
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    tag: payload.tag ?? 'allowance',
    data: { url: payload.url ?? '/' },
  };
  // Added only when the payload asks for them, so chore-done and review
  // notifications keep behaving exactly as they do today.
  if (Array.isArray(payload.vibrate)) {
    (options as NotificationOptions & { vibrate?: number[] }).vibrate = payload.vibrate;
  }
  if (payload.requireInteraction) options.requireInteraction = true;

  event.waitUntil(sw.registration.showNotification(title, options));
});
```

- [ ] **Step 7: Typecheck**

Run: `npm run check`
Expected: no new errors in `push.ts` or `service-worker.ts`.

- [ ] **Step 8: Commit**

```bash
git add src/lib/server/push.ts src/lib/server/push-to-person.test.ts src/service-worker.ts
git commit -m "feat(push): sendToPerson with a parent fallback

The training chime goes to whoever is out with the dog. Fire tablets have
no web-push subscription, so a kid-started session falls back to parents
rather than chiming nowhere. vibrate/requireInteraction pass through only
when the payload sets them."
```

---

### Task 6: The alarm — arm, fire, and re-arm at boot

**Files:**
- Create: `src/lib/server/training-alarm.ts`
- Modify: `src/hooks.server.ts`
- Test: `src/lib/server/training-alarm.test.ts`

**Interfaces:**
- Consumes: `getTrainingConfig` (Task 2), `sendToPerson` / `PushPayload` (Task 5), `schema.activitySessions`.
- Produces:
  - `type PushSender = (personId: string, payload: PushPayload) => Promise<void>`
  - `capChimePayload(dogName: string, capMinutes: number): PushPayload`
  - `armAlarm(sessionId: string, fireAt: number, now?: number, send?: PushSender): void`
  - `disarmAlarm(sessionId: string): void`
  - `fireAlarm(sessionId: string, send?: PushSender): Promise<'sent' | 'already-alarmed' | 'closed' | 'missing'>`
  - `rearmOpenSessions(now?: number, send?: PushSender): Promise<{ fired: number; armed: number }>`

`send` is injectable so tests never touch the network. Production callers omit it and get `sendToPerson`.

- [ ] **Step 1: Write the failing test**

Create `src/lib/server/training-alarm.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/lib/server/training-alarm.test.ts`
Expected: FAIL — `Failed to resolve import "./training-alarm"`.

- [ ] **Step 3: Write the implementation**

Create `src/lib/server/training-alarm.ts`:

```ts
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
    body: `${capMinutes} minutes are up. Tap to stop the session.`,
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/lib/server/training-alarm.test.ts`
Expected: 12 passed.

- [ ] **Step 5: Wire it into boot**

In `src/hooks.server.ts`, add the import alongside the existing ones:

```ts
import { rearmOpenSessions } from '$lib/server/training-alarm';
```

and add this after `scheduleReviewReminder();`:

```ts
// An open training session's chime lives in a setTimeout, which does not
// survive a restart. Rebuild them from the database.
void rearmOpenSessions().catch((e) => console.error('[training-alarm] rearm failed:', e));
```

- [ ] **Step 6: Typecheck and run the full suite**

Run: `npm run check`
Expected: no new errors.

Run: `npx svelte-kit sync && npm test`
Expected: all tests pass, including the pre-existing suite.

- [ ] **Step 7: Commit**

```bash
git add src/lib/server/training-alarm.ts src/lib/server/training-alarm.test.ts src/hooks.server.ts
git commit -m "feat(training): 15-minute chime that survives a restart

Timers are rebuilt from the database at boot; alarmedAt makes the chime
exactly-once so a rearm or hot-reload cannot double-chime."
```

---

### Task 7: The `/training` screen

**Files:**
- Create: `src/lib/components/TrainingDots.svelte`
- Create: `src/routes/training/+page.server.ts`
- Create: `src/routes/training/+page.svelte`
- Create: `static/chime.mp3` (see Step 1)

**Interfaces:**
- Consumes: everything from `training.ts` and `armAlarm` / `disarmAlarm` from `training-alarm.ts`.
- Produces: `TrainingDots` component with props `count: number`, `targetMin: number`, `targetMax: number`; page load data `{ config, open, stale, todayCount, week }`; form actions `start`, `stop`, `discard`.

- [ ] **Step 1: Provide the foreground chime asset**

The page plays a short sound if it happens to be open and focused when the cap hits. Place any short (1–2 second) audio file at `static/chime.mp3`.

If no asset is available, do **not** leave a broken reference: omit the `<audio>` element and the `playChime()` call from Step 4 entirely. The push notification is the primary signal; this is belt-and-braces only, and a 404 on every page load is worse than not having it.

Run: `ls static/chime.mp3`
Expected: the file exists, or a deliberate decision to omit the element.

- [ ] **Step 2: Write the dots component**

Create `src/lib/components/TrainingDots.svelte`:

```svelte
<script lang="ts">
  // targetMax slots in total: the first targetMin are required (solid when
  // earned, hollow when not), the rest are dashed "bonus" slots that fill only
  // when reached. At the default 2–3 that is three slots, the third optional.
  export let count: number;
  export let targetMin: number;
  export let targetMax: number;

  $: slots = Array.from({ length: targetMax }, (_, i) => ({
    earned: count > i,
    required: i < targetMin,
  }));
</script>

<div class="flex items-center gap-2" aria-label={`${count} of ${targetMin} done today`}>
  {#each slots as slot}
    <span
      class="h-4 w-4 rounded-full border-2 {slot.earned
        ? 'bg-brand-700 border-brand-700'
        : slot.required
          ? 'border-slate-300'
          : 'border-dashed border-slate-300'}"
    />
  {/each}
  <span class="ml-1 text-sm text-slate-600">
    {count} of {targetMin} today{count > targetMin ? ' · bonus' : ''}
  </span>
</div>
```

- [ ] **Step 3: Write the page load and actions**

Create `src/routes/training/+page.server.ts`:

```ts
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

    // Idempotent: a double-tap returns the session already running.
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
```

- [ ] **Step 4: Write the page**

Create `src/routes/training/+page.svelte`:

```svelte
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { enhance } from '$app/forms';
  import TrainingDots from '$lib/components/TrainingDots.svelte';
  import type { PageData } from './$types';

  export let data: PageData;

  // Elapsed time is derived from startedAt on every tick rather than counted up
  // from zero, so locking the phone and coming back shows the true elapsed time.
  let nowMs = Date.now();
  const tick = setInterval(() => (nowMs = Date.now()), 1000);
  onDestroy(() => clearInterval(tick));

  $: capMs = data.config.capMinutes * 60_000;
  $: elapsedMs = data.open ? Math.max(0, nowMs - data.open.startedAt) : 0;
  $: overCap = data.open ? elapsedMs > capMs : false;

  function clock(ms: number): string {
    const total = Math.floor(ms / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function human(ms: number): string {
    const mins = Math.floor(ms / 60_000);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  }

  // Sound once, if the page happens to be open when the cap passes. The push
  // notification is the primary signal; this only covers a suppressed one.
  let chimed = false;
  let chime: HTMLAudioElement | null = null;
  $: if (overCap && !chimed) {
    chimed = true;
    chime?.play().catch(() => {
      /* autoplay blocked until the user has interacted; harmless */
    });
  }

  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function dayLabel(iso: string): string {
    const [y, m, d] = iso.split('-').map(Number);
    return dayLabels[new Date(y, m - 1, d).getDay()];
  }
</script>

<svelte:head>
  <title>{data.config.dogName} training</title>
</svelte:head>

<audio bind:this={chime} src="/chime.mp3" preload="auto"></audio>

<header class="flex items-center justify-between">
  <h1 class="text-2xl font-semibold">{data.config.dogName}</h1>
  <a href="/" class="text-sm text-slate-500 hover:text-slate-800 underline">Home</a>
</header>

{#if !data.open}
  <!-- Idle -->
  <div class="mt-6 rounded-2xl bg-white p-6 text-center shadow-sm">
    <form method="POST" action="?/start" use:enhance>
      <button
        class="w-full rounded-2xl bg-brand-700 px-6 py-8 text-2xl font-semibold text-white hover:bg-brand-800"
      >
        Start training
      </button>
    </form>
    <div class="mt-5 flex justify-center">
      <TrainingDots
        count={data.todayCount}
        targetMin={data.config.targetMin}
        targetMax={data.config.targetMax}
      />
    </div>
  </div>
{:else if data.stale || overCap}
  <!-- Stale: past the cap and nobody stopped it -->
  <div class="mt-6 rounded-2xl bg-amber-100 p-6 text-center text-amber-900">
    <div class="text-xl font-semibold">Still training?</div>
    <div class="mt-1 text-sm opacity-80">
      {data.open?.personName} started {human(elapsedMs)} ago.
    </div>
    <div class="mt-5 grid grid-cols-2 gap-3">
      <form method="POST" action="?/stop" use:enhance>
        <button class="w-full rounded-xl bg-brand-700 px-4 py-4 font-semibold text-white hover:bg-brand-800">
          Stop
        </button>
      </form>
      <form method="POST" action="?/discard" use:enhance>
        <button class="w-full rounded-xl border-2 border-amber-700 px-4 py-4 font-semibold hover:bg-amber-200">
          Discard
        </button>
      </form>
    </div>
    <p class="mt-3 text-xs opacity-70">
      Discard if nobody actually trained — it stays in the log but doesn't count.
    </p>
  </div>
{:else}
  <!-- Running -->
  <div class="mt-6 rounded-2xl bg-white p-6 text-center shadow-sm">
    <div class="text-sm text-slate-600">{data.open?.personName} is training</div>
    <div class="mt-2 text-5xl font-bold tabular-nums">{clock(elapsedMs)}</div>
    <div class="mt-1 text-xs text-slate-500">
      chime at {data.config.capMinutes}:00
    </div>
    <form method="POST" action="?/stop" use:enhance class="mt-6">
      <button
        class="w-full rounded-2xl bg-brand-700 px-6 py-8 text-2xl font-semibold text-white hover:bg-brand-800"
      >
        Stop
      </button>
    </form>
  </div>
{/if}

<!-- Seven-day strip: the question this whole thing exists to answer. -->
<div class="mt-6 rounded-2xl bg-white p-4 shadow-sm">
  <div class="text-sm font-medium text-slate-700">Last 7 days</div>
  <div class="mt-3 grid grid-cols-7 gap-1 text-center">
    {#each data.week as day}
      <div>
        <div
          class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl text-sm font-semibold {day.count >=
          data.config.targetMin
            ? 'bg-green-100 text-green-900'
            : day.count > 0
              ? 'bg-amber-100 text-amber-900'
              : 'bg-slate-100 text-slate-400'}"
        >
          {day.count}
        </div>
        <div class="mt-1 text-xs text-slate-500">{dayLabel(day.date)}</div>
      </div>
    {/each}
  </div>
</div>
```

- [ ] **Step 5: Typecheck**

Run: `npm run check`
Expected: no new errors.

- [ ] **Step 6: Smoke test it in the browser**

Run: `npm run dev`

Then, at `http://localhost:5173/training`:
1. Confirm the idle card renders with the dog's name and an empty set of dots.
2. Tap **Start** — the running card appears with a counting `mm:ss` and the trainer's name.
3. Reload the page — the timer continues from the correct elapsed time rather than restarting.
4. Tap **Stop** — the idle card returns and one dot is filled.
5. Tap **Start**, then **Start** again in a second tab — only one session exists, and the first trainer keeps it.
6. To exercise the stale state without waiting 15 minutes, temporarily set the family's cap to 1 minute:
   `sqlite3 dev.db "UPDATE families SET cap_minutes = 1;"`
   Start a session, wait just over a minute, reload: the amber "Still training?" card appears with Stop and Discard. Confirm Discard returns to idle and does **not** fill a dot.
   Then restore: `sqlite3 dev.db "UPDATE families SET cap_minutes = 15;"`

- [ ] **Step 7: Commit**

```bash
git add src/lib/components/TrainingDots.svelte src/routes/training/ static/chime.mp3
git commit -m "feat(training): the /training screen

Idle, running and stale states on one card, plus the seven-day strip.
Elapsed time derives from startedAt each tick so locking the phone and
returning shows the true elapsed time."
```

---

### Task 8: Configuration on `/settings`

**Files:**
- Modify: `src/routes/settings/+page.server.ts`
- Modify: `src/routes/settings/+page.svelte`

**Interfaces:**
- Consumes: `getTrainingConfig` from Task 2.
- Produces: a `saveTraining` form action; `training` added to the settings load data.

- [ ] **Step 1: Extend the load function**

In `src/routes/settings/+page.server.ts`, add the import:

```ts
import { getTrainingConfig } from '$lib/server/training';
```

and change the `load` return to:

```ts
  return {
    hasPin: await parentHasPin(locals.session.personId),
    training: getTrainingConfig(locals.session.familyId),
  };
```

- [ ] **Step 2: Add the action**

Append to the `actions` object in the same file:

```ts
  saveTraining: async ({ locals, request }) => {
    if (!locals.session || locals.session.role !== 'parent') {
      return fail(403, { error: 'Parents only' });
    }
    const data = await request.formData();
    const dogName = data.get('dogName')?.toString().trim() ?? '';
    const capMinutes = Number(data.get('capMinutes'));
    const targetMin = Number(data.get('targetMin'));
    const targetMax = Number(data.get('targetMax'));

    if (!dogName) return fail(400, { error: 'Name cannot be empty.' });
    if (!Number.isInteger(capMinutes) || capMinutes < 1 || capMinutes > 180) {
      return fail(400, { error: 'Cap must be between 1 and 180 minutes.' });
    }
    if (!Number.isInteger(targetMin) || targetMin < 1 || targetMin > 10) {
      return fail(400, { error: 'Daily target must be between 1 and 10.' });
    }
    if (!Number.isInteger(targetMax) || targetMax < targetMin || targetMax > 10) {
      return fail(400, { error: 'The upper target must be at least the lower one.' });
    }

    db.update(schema.families)
      .set({ dogName, capMinutes, targetMin, targetMax })
      .where(eq(schema.families.id, locals.session.familyId))
      .run();

    return { ok: true, message: 'Training settings saved.' };
  },
```

`db`, `schema`, `eq` and `fail` are already imported in this file.

- [ ] **Step 3: Add the form**

In `src/routes/settings/+page.svelte`, append this section at the end of the page body (the file already imports `enhance` and exports `data`):

```svelte
<section class="mt-8 rounded-2xl bg-white p-4 shadow-sm">
  <h2 class="text-lg font-semibold">Dog training</h2>
  <p class="mt-1 text-sm text-slate-600">
    The chime fires on the trainer's phone if a session runs past the cap.
  </p>
  <form method="POST" action="?/saveTraining" use:enhance class="mt-4 space-y-3">
    <label class="block">
      <span class="text-sm text-slate-700">Name</span>
      <input
        name="dogName"
        value={data.training.dogName}
        class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
        required
      />
    </label>
    <label class="block">
      <span class="text-sm text-slate-700">Chime after (minutes)</span>
      <input
        name="capMinutes"
        type="number"
        min="1"
        max="180"
        value={data.training.capMinutes}
        class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
        required
      />
    </label>
    <div class="grid grid-cols-2 gap-3">
      <label class="block">
        <span class="text-sm text-slate-700">Times a day (goal)</span>
        <input
          name="targetMin"
          type="number"
          min="1"
          max="10"
          value={data.training.targetMin}
          class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
          required
        />
      </label>
      <label class="block">
        <span class="text-sm text-slate-700">…up to</span>
        <input
          name="targetMax"
          type="number"
          min="1"
          max="10"
          value={data.training.targetMax}
          class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2"
          required
        />
      </label>
    </div>
    <button class="rounded-lg bg-brand-700 px-4 py-2 font-semibold text-white hover:bg-brand-800">
      Save
    </button>
  </form>
</section>
```

- [ ] **Step 4: Typecheck and smoke test**

Run: `npm run check`
Expected: no new errors.

Run: `npm run dev`, open `/settings` as a parent (entering the PIN if one is set), change the name to something else, save, then load `/training` and confirm the heading changed. Change it back.

Also confirm an upper target below the lower one is rejected with "The upper target must be at least the lower one."

- [ ] **Step 5: Commit**

```bash
git add src/routes/settings/
git commit -m "feat(training): configuration fields on /settings

Name, cap and daily target range, behind the parent PIN that already
guards this page. Start and Stop stay open to everyone."
```

---

### Task 9: Home-page entry card

**Files:**
- Modify: `src/routes/+page.server.ts`
- Modify: `src/routes/+page.svelte`

**Interfaces:**
- Consumes: `getTrainingConfig`, `getOpenSession`, `countForDate` (Task 2/4); `TrainingDots` (Task 7).
- Produces: `training` added to the home load data for both roles: `{ dogName, targetMin, targetMax, todayCount, running: boolean }`.

- [ ] **Step 1: Extend both branches of the home load**

In `src/routes/+page.server.ts`, add the imports:

```ts
import { getTrainingConfig, getOpenSession, countForDate } from '$lib/server/training';
import { todayIso } from '$lib/server/dates';
```

Add this helper above `load`:

```ts
function trainingCard(familyId: string) {
  const config = getTrainingConfig(familyId);
  return {
    dogName: config.dogName,
    targetMin: config.targetMin,
    targetMax: config.targetMax,
    todayCount: countForDate(familyId, todayIso()),
    running: getOpenSession(familyId) !== null,
  };
}
```

Then add `training: trainingCard(session.familyId),` to **both** return objects in `load` — the kid branch and the parent branch. Both roles see the card; anyone can train the dog.

- [ ] **Step 2: Add the card to the page**

In `src/routes/+page.svelte`, add to the `<script>` block:

```ts
  import TrainingDots from '$lib/components/TrainingDots.svelte';
```

and insert this immediately after the `<p class="mt-1 text-sm text-slate-600">…</p>` greeting:

```svelte
<a
  href="/training"
  class="mt-5 flex items-center justify-between rounded-2xl bg-white p-4 shadow-sm hover:bg-slate-50"
>
  <div>
    <div class="font-semibold">
      {data.training.dogName}
      {#if data.training.running}
        <span class="ml-2 rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-900">
          training now
        </span>
      {/if}
    </div>
    <div class="mt-2">
      <TrainingDots
        count={data.training.todayCount}
        targetMin={data.training.targetMin}
        targetMax={data.training.targetMax}
      />
    </div>
  </div>
  <span class="text-slate-400">→</span>
</a>
```

- [ ] **Step 3: Typecheck and smoke test**

Run: `npm run check`
Expected: no new errors.

Run: `npm run dev` and confirm on `/`:
- The card shows the dog's name and today's dots, and tapping it opens `/training`.
- With a session running, the green "training now" pill appears.
- The card appears for a kid device as well as a parent device.

- [ ] **Step 4: Commit**

```bash
git add src/routes/+page.server.ts src/routes/+page.svelte
git commit -m "feat(training): home-page entry card

The layout has no nav, so the way in lives on the home page. Shown to
both roles, since anyone in the house can train the dog."
```

---

### Task 10: End-to-end verification

**Files:**
- Test: `src/lib/server/training-backup.test.ts`

**Interfaces:**
- Consumes: `exportAllToJson` from `backup.ts`; everything built above.
- Produces: nothing — this task only proves the feature works.

- [ ] **Step 1: Write the failing test for backup coverage**

`exportAllToJson()` enumerates tables from `sqlite_master` rather than from a hard-coded list, so `activity_sessions` should be included automatically. Prove it rather than assume it.

Create `src/lib/server/training-backup.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportAllToJson } from './backup';
import { startSession, stopSession } from './training';
import { seedFamily, seedParent } from './test/seed';

describe('nightly backup', () => {
  it('includes training sessions', () => {
    const fam = seedFamily();
    const dad = seedParent(fam, 'Dad');
    const t = new Date(2026, 11, 1, 14, 30, 0).getTime();
    startSession(fam, dad, t);
    stopSession(fam, t + 6 * 60_000);

    const dir = mkdtempSync(join(tmpdir(), 'allowance-backup-'));
    const result = exportAllToJson(dir);

    expect(result.tables.activity_sessions).toBe(1);
    const payload = JSON.parse(readFileSync(result.path, 'utf8'));
    expect(payload.data.activity_sessions).toHaveLength(1);
    expect(payload.data.activity_sessions[0].person_id).toBe(dad);
  });
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run src/lib/server/training-backup.test.ts`
Expected: 1 passed. If `result.tables.activity_sessions` is `undefined`, the migration has not been applied in the test database — re-check Task 1.

- [ ] **Step 3: Run the whole suite**

Run: `npx svelte-kit sync && npm test`
Expected: every test passes, including all pre-existing ones. Record the final pass count.

- [ ] **Step 4: Typecheck — no regression against the known baseline**

Run: `npm run check`

Expected: **8 errors and 3 warnings across 7 files** — the measured pre-existing baseline on this repo, not zero. They are untyped-dependency errors in `src/lib/server/pin.ts` (5), `src/lib/server/bootstrap.ts:16`, `src/lib/server/push.ts:9` (the `web-push` import), and route `.svelte` files.

The gate is **no new errors**, and specifically none in `schema.ts`, `training.ts`, `training-alarm.ts`, `service-worker.ts`, `hooks.server.ts`, or anything under `src/routes/training/`. A count above 8, or any error naming a file this branch created or modified, fails the gate.

Do **not** "fix" the pre-existing eight. They are outside this feature's scope and touching them would widen the diff for no benefit.

- [ ] **Step 5: Verify the restart path by hand**

This is the one behaviour no unit test covers end to end: a real chime arriving on a real phone after a real restart.

1. Run `npm run dev`. On a phone on the same LAN, open the app and make sure notifications are granted (the PWA must be installed to the home screen on iOS for web push to work at all).
2. Set the cap low so the wait is short: `sqlite3 dev.db "UPDATE families SET cap_minutes = 2;"`
3. On the phone, tap **Start**, then lock the phone.
4. **Stop the dev server** and start it again before the two minutes elapse.
5. Confirm the log prints `[training-alarm] rearmed: 0 fired, 1 armed`.
6. Wait out the cap. Confirm the notification arrives on the phone with the dog's name, and that tapping it opens `/training`.
7. Restart a second time, with the session still open and already chimed. `rearmOpenSessions` logs only `if (fired || armed)`, so the correct result is **no `[training-alarm]` line at all** — silence is the proof that `alarmedAt` suppressed a repeat. Confirm too that `alarmed_at` in the database is unchanged rather than re-stamped.
8. Tap **Stop**, then restore: `sqlite3 dev.db "UPDATE families SET cap_minutes = 15;"`

- [ ] **Step 6: Commit**

```bash
git add src/lib/server/training-backup.test.ts
git commit -m "test(training): prove sessions reach the nightly backup

exportAllToJson enumerates tables from sqlite_master, so the new table is
included with no change to backup.ts. Asserted rather than assumed."
```

- [ ] **Step 7: Update the README**

Add to the feature list in `README.md`, after the Fire-tablet wrapper bullet:

```markdown
- **Training log** — one tap to start and stop a dog-training session, recording
  who did it, with a push chime to the trainer's phone if a session runs past its
  cap. A seven-day strip shows whether the daily goal is actually being met.
```

- [ ] **Step 8: Commit**

```bash
git add README.md
git commit -m "docs: list the training log in the README features"
```

---

### Task 11: Pin the deployment timezone

**Files:**
- Modify: `deploy/compose.yml`
- Modify: `deploy/.env.example`
- Modify: `SETUP-NEW-HOUSEHOLD.md`

**Interfaces:**
- Consumes: nothing in code. This is deployment configuration.
- Produces: a required `TZ` environment variable for the container.

**Why this task exists:** `dates.ts` computes "today" from server local time, by deliberate design ("chore due dates are intuitive day-boundaries, not UTC instants"). `deploy/compose.yml` sets no `TZ` and the `node:20-bookworm-slim` base image defaults to UTC. Running from source on a Mac, local time was the family's time and this never surfaced. In Docker on Linux it means every session, chore, and payout week started after local midnight-minus-offset buckets to the wrong day. Failing loudly at startup is better than silently mis-dating the data.

**The timezone value:** this task needs the family's actual IANA timezone (e.g. `America/Chicago`). Use the value supplied in the dispatch; do not guess one.

- [ ] **Step 1: Require `TZ` in the compose file**

In `deploy/compose.yml`, add an `environment:` block to the `app` service, between `restart:` and `ports:`:

```yaml
    environment:
      # The app computes "today" in SERVER LOCAL TIME (see src/lib/server/dates.ts),
      # so the container must run in the family's timezone. The base image defaults
      # to UTC, which would bucket evening chores and training sessions into the
      # next day. Fail to start rather than silently mis-date the data.
      - TZ=${TZ:?TZ must be set in .env, e.g. TZ=America/Chicago}
```

- [ ] **Step 2: Add it to the example env file**

In `deploy/.env.example`, add:

```sh
# The family's timezone, as an IANA name (see
# https://en.wikipedia.org/wiki/List_of_tz_database_time_zones).
# Required: the app computes day boundaries in local time, so leaving this
# unset would date chores and training sessions by UTC.
TZ=<THE SUPPLIED TIMEZONE>
```

Replace `<THE SUPPLIED TIMEZONE>` with the value given in the dispatch.

- [ ] **Step 3: Document it in the setup guide**

In `SETUP-NEW-HOUSEHOLD.md`, in the section covering the `.env` file, add:

```markdown
### `TZ` — required

Set `TZ` to your household's timezone as an IANA name, for example
`TZ=America/Chicago`. The app decides what "today" means in the server's local
time, so an unset `TZ` leaves the container on UTC and evening chores and
training sessions get dated to the following day. `docker compose up` fails
with a clear message if it is missing.
```

- [ ] **Step 4: Verify the compose file fails loudly without `TZ`**

Run: `cd deploy && TZ= docker compose config 2>&1 | tail -3`
Expected: an error mentioning `TZ must be set in .env`.

If `docker` is not installed on this machine, skip the command and instead confirm by inspection that the `${TZ:?...}` syntax is present in `deploy/compose.yml`, and note in the report that it was unverified.

- [ ] **Step 5: Verify it resolves when set**

Run: `cd deploy && TZ=America/Chicago docker compose config | grep -A1 environment`
Expected: `TZ=America/Chicago` appears in the resolved config.

Skip with the same note if docker is unavailable.

- [ ] **Step 6: Commit**

```bash
git add deploy/compose.yml deploy/.env.example SETUP-NEW-HOUSEHOLD.md
git commit -m "fix(deploy): require TZ so day boundaries are local, not UTC

dates.ts computes today in server local time by design, but the compose
file set no TZ and node:20-bookworm-slim defaults to UTC. On Docker that
dated evening chores and training sessions to the next day. Fail to start
rather than mis-date the data."
```

---

## Verification Summary

After Task 10, all of these must be true:

- `npx svelte-kit sync && npm test` passes in full, pre-existing tests included
- `npm run check` reports no more than its pre-existing baseline of 8 errors / 3 warnings, and names no file this branch created or modified
- The partial unique index SQL contains `WHERE "ended_at" is null`
- A chime arrives on a real phone after a mid-session server restart, exactly once
- Discarding a stale session leaves the row in place and fills no dot
- `/settings` rejects an upper target below the lower one
- `deploy/compose.yml` refuses to start without `TZ`, and resolves it when set
