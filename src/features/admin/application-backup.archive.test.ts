import { describe, expect, it } from 'vitest';
import {
  backupTables,
  decryptApplicationBackup,
  encryptApplicationBackup,
  summarizeApplicationBackup,
  validateApplicationBackup,
  type ApplicationBackup,
} from '../../../supabase/functions/admin-backups/archive';

const uuid = (n: string) => `00000000-0000-0000-0000-${n.padStart(12, '0')}`;
const emptyRecords = (): ApplicationBackup['records'] => Object.fromEntries(backupTables.map((table) => [table, []])) as unknown as ApplicationBackup['records'];
const emptySchema = (): ApplicationBackup['schema'] => Object.fromEntries(backupTables.map((table) => [table, []])) as unknown as ApplicationBackup['schema'];
const document = (): ApplicationBackup => ({
  format: 'altras-application-data',
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  sourceProjectRef: 'source-project',
  schema: emptySchema(),
  records: emptyRecords(),
  storageFiles: [],
});
const key = new Uint8Array(32).fill(7);

describe('application backup archive', () => {
  it('encrypts the application snapshot and detects altered archives', async () => {
    const original = new TextEncoder().encode(JSON.stringify(document()));
    const encrypted = await encryptApplicationBackup(original, key, crypto);
    expect(Array.from(await decryptApplicationBackup(encrypted, key, crypto))).toEqual(Array.from(original));
    encrypted[encrypted.length - 1] ^= 1;
    await expect(decryptApplicationBackup(encrypted, key, crypto)).rejects.toThrow();
  });

  it('rejects unsupported versions and foreign-key references that do not resolve in the archive', () => {
    expect(() => validateApplicationBackup({ ...document(), version: 99 })).toThrow(/version/i);
    const broken = document();
    broken.schema.lesson_attempts = ['id', 'user_id', 'lesson_id'];
    broken.records.lesson_attempts = [{ id: uuid('1'), user_id: uuid('2'), lesson_id: 'lesson-a' }];
    expect(() => validateApplicationBackup(broken)).toThrow(/profile|user/i);
  });

  it('summarizes the included categories without counting excluded Auth credentials', () => {
    const value = document();
    value.schema.profiles = ['user_id', 'username'];
    value.schema.lesson_attempts = ['id', 'user_id'];
    value.records.profiles = [{ user_id: uuid('1'), username: 'student-one' }];
    value.records.lesson_attempts = [{ id: uuid('2'), user_id: uuid('1') }];
    value.storageFiles = [{ bucket: 'public-content-assets', path: 'landing/understand/a.webp', contentType: 'image/webp', bytes: 'AQID', sha256: '0'.repeat(64) }];
    const summary = summarizeApplicationBackup(value);
    expect(summary.categories.accounts).toBe(1);
    expect(summary.categories.learning).toBe(1);
    expect(summary.storageFiles).toBe(1);
    expect(summary.excludedAuthCredentials).toBe(true);
  });
});
