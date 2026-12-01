// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApplicationBackupHandler } from '../../../supabase/functions/admin-backups/handler';
import { encryptApplicationBackup } from '../../../supabase/functions/admin-backups/archive';

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  userRpc: vi.fn(),
  serviceListUsers: vi.fn(),
  storageBuckets: vi.fn(),
  storageList: vi.fn(),
  storageDownload: vi.fn(),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (_url: string, key: string) => key === 'service' ? {
    auth: { admin: { listUsers: mocks.serviceListUsers } },
    storage: { listBuckets: mocks.storageBuckets, from: () => ({ list: mocks.storageList, download: mocks.storageDownload }) },
  } : {
    auth: { getUser: mocks.identity },
    rpc: mocks.userRpc,
  },
}));

const tableNames = [
  'profiles', 'user_settings', 'lesson_progress', 'lesson_attempts', 'attempt_answers',
  'assessment_attempts', 'assessment_attempt_answers', 'assessment_questions', 'assessment_catalog',
  'lesson_definitions', 'lesson_activity_keys', 'lesson_catalog', 'researcher_users', 'admin_users',
  'student_activity_days', 'lesson_active_time_segments', 'math_word_list_entries', 'public_content_pages',
];
const makeRecords = (): Record<string, Record<string, unknown>[]> => Object.fromEntries(tableNames.map((table) => [table, []]));
const makeSchema = (): Record<string, string[]> => Object.fromEntries(tableNames.map((table) => [table, []]));
const snapshot = () => ({ records: makeRecords(), schema: makeSchema() });
const key = new Uint8Array(32).fill(9);
const env: Record<string, string> = {
  ALTRAS_ALLOWED_ORIGINS: 'https://altras.test',
  SUPABASE_URL: 'https://source-project.supabase.co',
  SUPABASE_ANON_KEY: 'publishable',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  ALTRAS_APPLICATION_BACKUP_KEY: btoa(String.fromCharCode(...key)),
};
const handler = createApplicationBackupHandler((name) => env[name]);
const headers = { Authorization: 'Bearer session', Origin: 'https://altras.test' };
const exportRequest = () => new Request('https://source-project.supabase.co/functions/v1/admin-backups', {
  method: 'POST', headers: { ...headers, 'X-ALTRAS-Backup-Action': 'export', 'Content-Type': 'application/json' }, body: '{}',
});
const validateRequest = (archive: Uint8Array) => new Request('https://source-project.supabase.co/functions/v1/admin-backups', {
  method: 'POST', headers: { ...headers, 'X-ALTRAS-Backup-Action': 'validate', 'Content-Type': 'application/vnd.altras.application-backup' }, body: new Blob([archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer]),
});
async function encryptedBackup(overrides: Record<string, unknown> = {}) {
  const document = {
    format: 'altras-application-data', version: 1, createdAt: '2026-11-30T10:00:00.000Z',
    sourceProjectRef: 'source-project', schema: makeSchema(), records: makeRecords(), storageFiles: [], ...overrides,
  };
  return encryptApplicationBackup(new TextEncoder().encode(JSON.stringify(document)), key, crypto);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.identity.mockResolvedValue({ data: { user: { id: 'admin-id' } }, error: null });
  mocks.userRpc.mockImplementation(async (name: string) => {
    if (name === 'is_admin') return { data: true, error: null };
    if (name === 'get_application_backup_snapshot') return { data: snapshot(), error: null };
    if (name === 'record_application_backup_event') return { data: null, error: null };
    return { data: null, error: { message: 'unexpected RPC' } };
  });
  mocks.serviceListUsers.mockResolvedValue({ data: { users: [], nextPage: null }, error: null });
  mocks.storageBuckets.mockResolvedValue({ data: [{ name: 'public-content-assets' }], error: null });
  mocks.storageList.mockResolvedValue({ data: [], error: null });
  mocks.storageDownload.mockResolvedValue({ data: new Blob([]), error: null });
});

describe('admin application backup endpoint', () => {
  it('requires an authenticated administrator before accessing snapshot or Storage data', async () => {
    mocks.identity.mockResolvedValueOnce({ data: { user: null }, error: null });
    expect((await handler(exportRequest())).status).toBe(401);
    mocks.userRpc.mockResolvedValueOnce({ data: false, error: null });
    expect((await handler(exportRequest())).status).toBe(403);
    expect(mocks.userRpc).not.toHaveBeenCalledWith('get_application_backup_snapshot');
    expect(mocks.storageBuckets).not.toHaveBeenCalled();
  });

  it('rejects destructive restore actions instead of simulating a restore', async () => {
    const request = new Request('https://source-project.supabase.co/functions/v1/admin-backups', {
      method: 'POST', headers: { ...headers, 'X-ALTRAS-Backup-Action': 'restore' }, body: '{}',
    });
    const response = await handler(request);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/supported backup action/i) });
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });

  it('creates and downloads a versioned encrypted app-data archive directly', async () => {
    const response = await handler(exportRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/vnd.altras.application-backup');
    expect(response.headers.get('Content-Disposition')).toMatch(/\.altras/);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 10))).toBe('ALTRASAPP1');
    expect(mocks.userRpc).toHaveBeenCalledWith('record_application_backup_event', expect.objectContaining({ p_event: 'export_succeeded' }));
  });

  it('does not return a partial or false-success archive when the data snapshot fails', async () => {
    mocks.userRpc.mockImplementation(async (name: string) => name === 'is_admin'
      ? { data: true, error: null }
      : { data: null, error: { message: 'database unavailable' } });
    const response = await handler(exportRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('snapshot') });
    expect(response.headers.get('Content-Disposition')).toBeNull();
  });

  it('does not return a partial archive when a supported Storage object is interrupted', async () => {
    mocks.storageList.mockResolvedValue({ data: [{ id: 'image-id', name: 'showcase.webp', metadata: { size: 12, mimetype: 'image/webp' } }], error: null });
    mocks.storageDownload.mockResolvedValue({ data: null, error: { message: 'download interrupted' } });
    const response = await handler(exportRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/Storage file could not be read/i) });
    expect(response.headers.get('Content-Disposition')).toBeNull();
    expect(mocks.userRpc).toHaveBeenCalledWith('record_application_backup_event', expect.objectContaining({ p_event: 'export_failed' }));
  });

  it('rejects corrupt archives and unsupported format versions', async () => {
    const corrupt = await handler(validateRequest(new TextEncoder().encode('not-an-archive')));
    expect(corrupt.status).toBe(422);
    const incompatibleVersion = await handler(validateRequest(await encryptedBackup({ version: 77 })));
    expect(incompatibleVersion.status).toBe(422);
    expect(await incompatibleVersion.json()).toMatchObject({ error: expect.stringMatching(/version/i) });
  });

  it('rejects broken profile references without returning a preview', async () => {
    const records = makeRecords();
    records.lesson_attempts = [{ id: 'attempt-1', user_id: 'missing-profile' }];
    const schema = makeSchema();
    schema.lesson_attempts = ['id', 'user_id'];
    const response = await handler(validateRequest(await encryptedBackup({ records, schema })));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/profile|user/i) });
  });

  it('previews missing Auth users and existing record conflicts but never enables destructive restore', async () => {
    const id = '00000000-0000-0000-0000-000000000001';
    const records = makeRecords();
    records.profiles = [{ user_id: id }];
    records.lesson_attempts = [{ id: 'attempt-1', user_id: id }];
    const schema = makeSchema();
    schema.profiles = ['user_id'];
    schema.lesson_attempts = ['id', 'user_id'];
    mocks.userRpc.mockImplementation(async (name: string) => {
      if (name === 'is_admin') return { data: true, error: null };
      if (name === 'get_application_backup_snapshot') return { data: { records, schema }, error: null };
      return { data: null, error: null };
    });
    const response = await handler(validateRequest(await encryptedBackup({ records, schema })));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.preview).toMatchObject({ missingAuthUserCount: 1, restoreAvailable: false });
    expect(payload.preview.conflictCounts.lesson_attempts).toBe(1);
    expect(payload.preview.restoreBlockedReasons).toEqual(expect.arrayContaining([expect.stringMatching(/Auth account/), expect.stringMatching(/conflict/)]));
  });

  it('fails closed when a populated Storage bucket is outside the supported asset bucket', async () => {
    mocks.storageBuckets.mockResolvedValue({ data: [{ name: 'unsupported-private-files' }], error: null });
    mocks.storageList.mockResolvedValue({ data: [{ id: 'file-id', name: 'data.bin', metadata: { size: 1, mimetype: 'application/octet-stream' } }], error: null });
    const response = await handler(exportRequest());
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/bucket is not supported/i) });
  });
});
