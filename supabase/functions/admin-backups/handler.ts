import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  compareBackupKeys,
  decodeBackupKey,
  decryptApplicationBackup,
  encryptApplicationBackup,
  missingAuthDependencies,
  summarizeApplicationBackup,
  validateApplicationBackup,
  verifyStorageChecksums,
  type ApplicationBackup,
} from './archive.ts';

const maxArchiveBytes = 20 * 1024 * 1024;
const maxStorageBytes = 12 * 1024 * 1024;
const maxFileBytes = 5 * 1024 * 1024;
const storagePageSize = 100;

class BackupOperationError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

type Snapshot = { records: ApplicationBackup['records']; schema: ApplicationBackup['schema'] };

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + stride));
  }
  return btoa(binary);
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function sha256Hex(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest('SHA-256', asArrayBuffer(bytes)).then((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
}

async function readLimited(request: Request, limit: number): Promise<Uint8Array> {
  const announcedLength = Number(request.headers.get('Content-Length') ?? 0);
  if (announcedLength > limit) throw new BackupOperationError('The backup file exceeds the 20 MB limit.', 413);
  if (!request.body) throw new BackupOperationError('Select a backup file first.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new BackupOperationError('The backup file exceeds the 20 MB limit.', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function captureStorage(service: SupabaseClient) {
  const { data: buckets, error: bucketsError } = await service.storage.listBuckets();
  if (bucketsError || !buckets) throw new BackupOperationError('Storage inventory could not be verified. No backup was created.', 503);
  const files: ApplicationBackup['storageFiles'] = [];
  let totalBytes = 0;
  let objectCount = 0;

  for (const bucket of buckets) {
    const pendingPrefixes = [''];
    while (pendingPrefixes.length) {
      const prefix = pendingPrefixes.pop()!;
      let offset = 0;
      while (true) {
        const { data: entries, error } = await service.storage.from(bucket.name).list(prefix, {
          limit: storagePageSize,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        });
        if (error || !entries) throw new BackupOperationError('Storage inventory could not be verified. No backup was created.', 503);
        for (const entry of entries) {
          if (!entry.id) {
            if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/')) {
              throw new BackupOperationError('Storage contains an invalid path. No backup was created.');
            }
            pendingPrefixes.push(prefix ? `${prefix}/${entry.name}` : entry.name);
            continue;
          }
          objectCount += 1;
          if (objectCount > 10_000) throw new BackupOperationError('Storage has more than 10,000 files. No backup was created.', 413);
          if (bucket.name !== 'public-content-assets') {
            throw new BackupOperationError('A non-empty Storage bucket is not supported by this backup format. No backup was created.', 422);
          }
          const path = prefix ? `${prefix}/${entry.name}` : entry.name;
          const size = Number(entry.metadata?.size ?? 0);
          const contentType = String(entry.metadata?.mimetype ?? '');
          if (!Number.isFinite(size) || size < 0 || size > maxFileBytes ||
              !['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
            throw new BackupOperationError('A Storage file has an unsupported type or size. No backup was created.');
          }
          totalBytes += size;
          if (totalBytes > maxStorageBytes) throw new BackupOperationError('Storage files exceed the 12 MB backup limit.', 413);
          const { data: file, error: downloadError } = await service.storage.from(bucket.name).download(path);
          if (downloadError || !file) throw new BackupOperationError('A Storage file could not be read. No backup was created.', 503);
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (bytes.length !== size || bytes.length > maxFileBytes) throw new BackupOperationError('A Storage file changed during backup. No file was created.', 409);
          files.push({ bucket: 'public-content-assets', path, contentType, bytes: bytesToBase64(bytes), sha256: await sha256Hex(bytes) });
        }
        if (entries.length < storagePageSize) break;
        offset += entries.length;
      }
    }
  }
  return files;
}

async function listAuthUserIds(service: SupabaseClient): Promise<Set<string>> {
  const ids = new Set<string>();
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await service.auth.admin.listUsers({ page, perPage: 1000 });
    if (error || !data) throw new BackupOperationError('Auth dependencies could not be checked. No restore preview is available.', 503);
    for (const user of data.users) ids.add(user.id);
    if (!data.nextPage) return ids;
  }
  throw new BackupOperationError('Auth user inventory exceeds the supported preview limit.', 413);
}

function sameSchema(left: ApplicationBackup['schema'], right: ApplicationBackup['schema']) {
  return Object.keys(left).length === Object.keys(right).length && Object.entries(left).every(([table, columns]) => {
    const current = right[table as keyof typeof right];
    return !!current && columns.length === current.length && columns.every((column, index) => column === current[index]);
  });
}

async function getSnapshot(user: SupabaseClient): Promise<Snapshot> {
  const { data, error } = await user.rpc('get_application_backup_snapshot');
  if (error || !data || typeof data !== 'object') throw new BackupOperationError('The application data snapshot could not be read. No backup was created.', 503);
  return data as Snapshot;
}

async function recordEvent(
  user: SupabaseClient,
  event: 'export_succeeded' | 'export_failed' | 'import_validated' | 'import_rejected',
  archiveSizeBytes: number | null,
  categoryCounts: Record<string, number> | null,
) {
  const { error } = await user.rpc('record_application_backup_event', {
    p_event: event,
    p_archive_size_bytes: archiveSizeBytes,
    p_category_counts: categoryCounts,
  });
  if (error) throw new BackupOperationError('The backup audit event could not be recorded. No operation was completed.', 503);
}

function isPreviewAction(value: string | null): value is 'export' | 'validate' {
  return value === 'export' || value === 'validate';
}

export function createApplicationBackupHandler(getEnv: (name: string) => string | undefined) {
  return async (request: Request) => {
    const origin = request.headers.get('Origin');
    const allowed = (getEnv('ALTRAS_ALLOWED_ORIGINS') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
    const headers: Record<string, string> = {
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-altras-backup-action',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Cache-Control': 'no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      ...(origin && allowed.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    };
    const reply = (status: number, body: object) => Response.json(body, { status, headers });
    if (origin && !allowed.includes(origin)) return reply(403, { error: 'Origin not allowed.' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' });
    const authorization = request.headers.get('Authorization');
    if (!authorization?.startsWith('Bearer ')) return reply(401, { error: 'Sign in required.' });
    const action = request.headers.get('X-ALTRAS-Backup-Action');
    if (!isPreviewAction(action)) return reply(400, { error: 'Choose a supported backup action.' });

    const url = getEnv('SUPABASE_URL');
    const anonKey = getEnv('SUPABASE_ANON_KEY');
    const serviceKey = getEnv('SUPABASE_SERVICE_ROLE_KEY');
    const encodedBackupKey = getEnv('ALTRAS_APPLICATION_BACKUP_KEY');
    if (!url || !anonKey || !serviceKey) return reply(503, { error: 'The secure backup service is not configured.' });
    let encryptionKey: Uint8Array;
    try { encryptionKey = decodeBackupKey(encodedBackupKey); }
    catch { return reply(503, { error: 'The secure application backup key is not configured.' }); }

    const options = { auth: { persistSession: false, autoRefreshToken: false } };
    const user = createClient(url, anonKey, { ...options, global: { headers: { Authorization: authorization } } });
    const { data: identity, error: identityError } = await user.auth.getUser();
    if (identityError || !identity.user) return reply(401, { error: 'Sign in required.' });
    const { data: admin, error: adminError } = await user.rpc('is_admin');
    if (adminError || admin !== true) return reply(403, { error: 'Administrator access required.' });
    const service = createClient(url, serviceKey, options);

    if (action === 'export') {
      try {
        const snapshot = await getSnapshot(user);
        const projectRef = new URL(url).hostname.split('.')[0];
        const storageFiles = await captureStorage(service);
        let backup: ApplicationBackup;
        try {
          backup = validateApplicationBackup({
            format: 'altras-application-data', version: 1, createdAt: new Date().toISOString(),
            sourceProjectRef: projectRef, schema: snapshot.schema, records: snapshot.records, storageFiles,
          });
          await verifyStorageChecksums(backup, crypto);
        } catch {
          throw new BackupOperationError('The application snapshot failed its integrity checks. No backup was created.', 422);
        }
        const plaintext = new TextEncoder().encode(JSON.stringify(backup));
        if (plaintext.byteLength > maxArchiveBytes) throw new BackupOperationError('Application data exceeds the 20 MB download limit. No partial backup was created.', 413);
        const archive = await encryptApplicationBackup(plaintext, encryptionKey, crypto);
        if (archive.byteLength > maxArchiveBytes) throw new BackupOperationError('Encrypted backup exceeds the 20 MB download limit. No partial backup was created.', 413);
        const summary = summarizeApplicationBackup(backup);
        await recordEvent(user, 'export_succeeded', archive.byteLength, { ...summary.categories, storageFiles: summary.storageFiles });
        const date = new Date().toISOString().slice(0, 10);
        return new Response(asArrayBuffer(archive), { status: 200, headers: {
          ...headers,
          'Content-Type': 'application/vnd.altras.application-backup',
          'Content-Disposition': `attachment; filename="altras-application-backup-${date}.altras"`,
          'Content-Length': String(archive.byteLength),
        } });
      } catch (error) {
        const message = error instanceof BackupOperationError ? error.message : 'The application backup could not be created. No file was downloaded.';
        try { await recordEvent(user, 'export_failed', null, null); } catch { /* preserve the operation error */ }
        return reply(error instanceof BackupOperationError ? error.status : 503, { error: message });
      }
    }

    let categoryCounts: Record<string, number> | null = null;
    let archiveBytes: number | null = null;
    try {
      const encrypted = await readLimited(request, maxArchiveBytes);
      archiveBytes = encrypted.byteLength;
      let plaintext: Uint8Array;
      try { plaintext = await decryptApplicationBackup(encrypted, encryptionKey, crypto); }
      catch { throw new BackupOperationError('Backup encryption check failed. Verify the file and server key.'); }
      if (plaintext.byteLength > maxArchiveBytes) throw new BackupOperationError('Decrypted backup exceeds the supported size limit.', 413);
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
      catch { throw new BackupOperationError('The backup contents are not valid JSON.'); }
      let backup: ApplicationBackup;
      try { backup = validateApplicationBackup(parsed); }
      catch (error) {
        throw new BackupOperationError(error instanceof Error ? error.message : 'The backup records are invalid.');
      }
      await verifyStorageChecksums(backup, crypto);
      const currentSnapshot = await getSnapshot(user);
      const current = validateApplicationBackup({
        format: 'altras-application-data', version: 1, createdAt: new Date().toISOString(),
        sourceProjectRef: new URL(url).hostname.split('.')[0], schema: currentSnapshot.schema,
        records: currentSnapshot.records, storageFiles: [],
      });
      const [authIds, conflicts] = await Promise.all([listAuthUserIds(service), compareBackupKeys(backup, current)]);
      const missingUsers = missingAuthDependencies(backup, authIds).length;
      const schemaCompatible = sameSchema(backup.schema, current.schema);
      const summary = summarizeApplicationBackup(backup);
      categoryCounts = { ...summary.categories, storageFiles: summary.storageFiles };
      const restoreBlockedReasons = [
        ...(!schemaCompatible ? ['The backup schema does not match this project.'] : []),
        ...(missingUsers ? [`${missingUsers} required Auth account${missingUsers === 1 ? ' is' : 's are'} missing.`] : []),
        ...(Object.keys(conflicts).length ? ['Existing record IDs conflict with this backup; no records would be overwritten.'] : []),
        'Destructive restore is disabled until a pre-restore snapshot, maintenance lock, and rollback-tested staged restore are available.',
      ];
      await recordEvent(user, 'import_validated', archiveBytes, categoryCounts);
      return reply(200, {
        preview: {
          formatVersion: backup.version,
          createdAt: backup.createdAt,
          sourceProjectRef: backup.sourceProjectRef,
          categories: summary.categories,
          storageFiles: summary.storageFiles,
          schemaCompatible,
          conflictCounts: conflicts,
          missingAuthUserCount: missingUsers,
          excludedAuthCredentials: true,
          restoreAvailable: false,
          restoreBlockedReasons,
        },
      });
    } catch (error) {
      try { await recordEvent(user, 'import_rejected', archiveBytes, categoryCounts); } catch { /* never include archive content in error handling */ }
      return reply(error instanceof BackupOperationError ? error.status : 422, {
        error: error instanceof BackupOperationError ? error.message : 'The backup could not be validated. Check the file and encryption key.',
      });
    }
  };
}
