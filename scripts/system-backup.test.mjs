// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { encryptBundle, unpackBundle, validateManifest, sha256File } from './system-backup-format.mjs';
import { databaseEnvironment, requireIndependentStorage } from './system-backup-worker.mjs';

describe('encrypted full-system archive', () => {
  it('roundtrips files, rejects wrong keys and corruption, and verifies file checksums', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'altras-test-'));
    try {
      const file = join(dir, 'database.dump'); await writeFile(file, 'sample database');
      const key = randomBytes(32);
      const manifest = { format: 1, sourceRef: 'test-project', appRevision: 'abcdef', schemaVersion: '123', createdAt: new Date().toISOString(), files: [{ name: 'database.dump', size: 15, sha256: await sha256File(file) }], buckets: [], objects: [] };
      const archive = join(dir, 'snapshot.altras');
      await encryptBundle(archive, key, manifest, [{ name: 'database.dump', path: file }]);
      const result = await unpackBundle(archive, key, join(dir, 'restored'));
      expect(result.sourceRef).toBe('test-project');
      expect(await readFile(join(dir, 'restored', 'database.dump'), 'utf8')).toBe('sample database');
      await expect(unpackBundle(archive, randomBytes(32), join(dir, 'wrong-key'))).rejects.toThrow();
      const damaged = await readFile(archive); damaged[30] ^= 1; await writeFile(join(dir, 'bad.altras'), damaged);
      await expect(unpackBundle(join(dir, 'bad.altras'), key, join(dir, 'corrupt'))).rejects.toThrow();
      await encryptBundle(join(dir, 'bad-inventory.altras'), key, { ...manifest, files: [{ ...manifest.files[0], sha256: '0'.repeat(64) }] }, [{ name: 'database.dump', path: file }]);
      await expect(unpackBundle(join(dir, 'bad-inventory.altras'), key, join(dir, 'bad-inventory'))).rejects.toThrow('checksum');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('rejects unsupported formats and unsafe archive names before extracting', () => {
    expect(() => validateManifest({ format: 999 })).toThrow();
    expect(() => validateManifest({ format: 1, files: [{ name: '../database.dump', size: 0, sha256: '0'.repeat(64) }] })).toThrow();
  });
  it('requires independent encrypted archive storage and explicit database/project matching', () => {
    expect(() => requireIndependentStorage('https://source.supabase.co', 'https://source.supabase.co')).toThrow('separate HTTPS');
    expect(() => databaseEnvironment('postgres://postgres:secret@db.other.supabase.co/postgres', 'source')).toThrow('does not match');
    const env = databaseEnvironment('postgres://postgres:secret@db.source.supabase.co/postgres', 'source');
    expect(env.PGSSLMODE).toBe('verify-full');
    expect(env.PGPASSWORD).toBe('secret');
  });
});
