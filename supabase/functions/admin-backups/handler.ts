import { createClient } from '@supabase/supabase-js';

// Downloads are authorized anew; backup creation and restore requests use guarded RPCs.
export function createBackupDownloadHandler(getEnv: (name: string) => string | undefined) {
return async (request: Request) => {
  const origin = request.headers.get('Origin');
  const allowed = (getEnv('ALTRAS_ALLOWED_ORIGINS') ?? '').split(',').map((value) => value.trim());
  const headers = {
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    ...(origin && allowed.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Cache-Control': 'no-store',
  };
  const reply = (status: number, body: object) => Response.json(body, { status, headers });
  if (origin && !allowed.includes(origin)) return reply(403, { error: 'Origin not allowed.' });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed.' });
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401, { error: 'Sign in required.' });
  const url = getEnv('SUPABASE_URL');
  const key = getEnv('SUPABASE_ANON_KEY');
  const service = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  const archiveUrl = getEnv('ALTRAS_ARCHIVE_URL');
  const archiveKey = getEnv('ALTRAS_ARCHIVE_SERVICE_KEY');
  const bucket = getEnv('ALTRAS_ARCHIVE_BUCKET');
  if (!url || !key || !service || !archiveUrl || !archiveKey || !bucket)
    return reply(503, { error: 'Independent archive storage is not configured.' });
  try {
    if (new URL(archiveUrl).hostname === new URL(url).hostname || new URL(archiveUrl).protocol !== 'https:')
      return reply(503, { error: 'Independent HTTPS archive storage is required.' });
  } catch { return reply(503, { error: 'Invalid archive storage configuration.' }); }
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const userClient = createClient(url, key, { ...options, global: { headers: { Authorization: authorization } } });
  const { data: user, error: identityError } = await userClient.auth.getUser();
  if (identityError || !user.user) return reply(401, { error: 'Sign in required.' });
  const { data: admin, error: accessError } = await userClient.rpc('is_admin');
  if (accessError || admin !== true) return reply(403, { error: 'Admin access required.' });
  let body: { action?: unknown; jobId?: unknown };
  try { body = await request.json(); } catch { return reply(400, { error: 'Invalid request.' }); }
  if (!body || body.action !== 'download' || typeof body.jobId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.jobId))
    return reply(400, { error: 'Invalid download request.' });
  const source = createClient(url, service, options);
  const { data: job, error } = await source.from('system_backup_jobs').select('kind,status,coverage,verified_at,artifact_path').eq('id', body.jobId).maybeSingle();
  if (error || !job || job.kind !== 'backup' || job.status !== 'completed' || job.coverage !== 'full' || !job.verified_at || !job.artifact_path)
    return reply(404, { error: 'Verified backup unavailable.' });
  const archives = createClient(archiveUrl, archiveKey, options);
  const { data: container, error: containerError } = await archives.storage.getBucket(bucket);
  if (containerError || container?.public !== false) return reply(503, { error: 'Private archive storage unavailable.' });
  const { error: auditError } = await userClient.rpc('record_system_backup_download', { p_job_id: body.jobId });
  if (auditError) return reply(503, { error: 'Unable to record download authorization.' });
  const { data: signed, error: signingError } = await archives.storage.from(bucket).createSignedUrl(job.artifact_path, 60, { download: `altras-${body.jobId}.altras` });
  if (signingError || !signed) return reply(503, { error: 'Unable to prepare download.' });
  return reply(200, { url: signed.signedUrl });
};
}
