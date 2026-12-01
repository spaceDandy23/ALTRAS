// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackupDownloadHandler } from '../../../supabase/functions/admin-backups/handler';
const mocks = vi.hoisted(() => ({ user: vi.fn(), rpc: vi.fn(), job: vi.fn(), bucket: vi.fn(), signed: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  auth: { getUser: mocks.user }, rpc: mocks.rpc,
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.job }) }) }),
  storage: { getBucket: mocks.bucket, from: () => ({ createSignedUrl: mocks.signed }) },
}) }));
const env: Record<string, string> = { ALTRAS_ALLOWED_ORIGINS: 'https://altras.test', SUPABASE_URL: 'https://source.supabase.co', SUPABASE_ANON_KEY: 'public', SUPABASE_SERVICE_ROLE_KEY: 'source-secret', ALTRAS_ARCHIVE_URL: 'https://archive.supabase.co', ALTRAS_ARCHIVE_SERVICE_KEY: 'archive-secret', ALTRAS_ARCHIVE_BUCKET: 'backups' };
const handler = createBackupDownloadHandler((name) => env[name]);
const request = () => new Request('https://source.test', { method: 'POST', headers: { Authorization: 'Bearer session', Origin: 'https://altras.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'download', jobId: '00000000-0000-0000-0000-000000000001' }) });
beforeEach(() => {
  vi.resetAllMocks(); mocks.user.mockResolvedValue({ data: { user: { id: 'admin' } }, error: null });
  mocks.rpc.mockResolvedValue({ data: true, error: null });
  mocks.job.mockResolvedValue({ data: { kind: 'backup', status: 'completed', coverage: 'full', verified_at: 'now', artifact_path: 'source/test.altras' }, error: null });
  mocks.bucket.mockResolvedValue({ data: { public: false }, error: null });
  mocks.signed.mockResolvedValue({ data: { signedUrl: 'https://archive.test/signed' }, error: null });
});
describe('backup downloads', () => {
  it('rejects unauthenticated and non-admin callers without signing an archive', async () => {
    mocks.user.mockResolvedValueOnce({ data: { user: null }, error: null });
    expect((await handler(request())).status).toBe(401);
    mocks.rpc.mockResolvedValueOnce({ data: false, error: null });
    expect((await handler(request())).status).toBe(403);
    expect(mocks.signed).not.toHaveBeenCalled();
  });
  it('returns a one-minute private link only for verified full backups', async () => {
    expect((await handler(request())).status).toBe(200);
    expect(mocks.signed).toHaveBeenCalledWith('source/test.altras', 60, expect.any(Object));
    mocks.job.mockResolvedValueOnce({ data: { status: 'failed' }, error: null });
    expect((await handler(request())).status).toBe(404);
    expect(mocks.signed).toHaveBeenCalledTimes(1);
  });
  it('refuses public archive buckets', async () => {
    mocks.bucket.mockResolvedValueOnce({ data: { public: true }, error: null });
    expect((await handler(request())).status).toBe(503);
    expect(mocks.signed).not.toHaveBeenCalled();
  });
  it('rejects same-project storage even if the URL differs only by a slash', async () => {
    const sameProject = createBackupDownloadHandler((name) => name === 'ALTRAS_ARCHIVE_URL' ? `${env.SUPABASE_URL}/` : env[name]);
    expect((await sameProject(request())).status).toBe(503);
    expect(mocks.signed).not.toHaveBeenCalled();
  });
});
