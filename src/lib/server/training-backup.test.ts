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
