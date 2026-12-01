// Trusted operator process. Never deploy this file in a browser or an Edge request.
import { createClient } from '@supabase/supabase-js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setInterval, clearInterval, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { URL } from 'node:url';
import { encryptBundle, unpackBundle, sha256File } from './system-backup-format.mjs';

const { AbortSignal } = globalThis;

const execute = promisify(execFile);
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
const requireEnv = (name) => { if (!process.env[name]) throw new Error(`Configure ${name}.`); return process.env[name]; };
export function databaseEnvironment(connection, projectRef) {
  const url = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !(url.hostname === `db.${projectRef}.supabase.co` || decodeURIComponent(url.username).endsWith(`.${projectRef}`)))
    throw new Error('Database connection does not match the confirmed project.');
  return { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGSSLMODE: 'verify-full', PGCONNECT_TIMEOUT: '20' };
}
async function command(binary, args, env) {
  try { return (await execute(binary, args, { env, maxBuffer: 16 * 1024 * 1024, timeout: 60 * 60 * 1000 })).stdout; }
  catch { throw new Error(`${binary} failed. Inspect the operator environment; no credentials were logged.`); }
}
async function sql(env, query) { return JSON.parse((await command('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', query], env)).trim()); }
export function requireIndependentStorage(sourceUrl, archiveUrl) {
  if (new URL(sourceUrl).hostname === new URL(archiveUrl).hostname || new URL(archiveUrl).protocol !== 'https:')
    throw new Error('Archive storage must be a separate HTTPS project.');
}
function config() {
  const sourceUrl = requireEnv('ALTRAS_SOURCE_URL'), archiveUrl = requireEnv('ALTRAS_ARCHIVE_URL');
  requireIndependentStorage(sourceUrl, archiveUrl);
  const sourceRef = new URL(sourceUrl).hostname.split('.')[0];
  const key = Buffer.from(requireEnv('ALTRAS_BACKUP_KEY'), 'base64');
  if (key.length !== 32) throw new Error('ALTRAS_BACKUP_KEY must contain 32 random bytes encoded as base64.');
  const source = createClient(sourceUrl, requireEnv('ALTRAS_SOURCE_SERVICE_KEY'), { auth });
  const archives = createClient(archiveUrl, requireEnv('ALTRAS_ARCHIVE_SERVICE_KEY'), { auth });
  return { source, archives, sourceUrl, sourceRef, archiveUrl, key, bucket: requireEnv('ALTRAS_ARCHIVE_BUCKET'),
    db: databaseEnvironment(requireEnv('ALTRAS_DATABASE_URL'), sourceRef), workRoot: resolve(requireEnv('ALTRAS_BACKUP_WORK_DIR')) };
}
const objectUrl = (url, bucket, name) => `${url}/storage/v1/object/${encodeURIComponent(bucket)}/${name.split('/').map(encodeURIComponent).join('/')}`;
async function download(url, serviceKey, bucket, name, destination) {
  const response = await fetch(objectUrl(url, bucket, name), { headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey }, signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error('Storage download failed; archive is incomplete.');
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
}
async function upload(url, serviceKey, bucket, name, file, contentType = 'application/octet-stream', upsert = false) {
  const response = await fetch(objectUrl(url, bucket, name), { method: 'POST', duplex: 'half',
    headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'Content-Type': contentType, 'x-upsert': String(upsert) },
    body: createReadStream(file), signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!response.ok) throw new Error('Storage upload failed. Existing archive files were preserved.');
}
async function inventory(client) {
  const { data: buckets, error } = await client.storage.listBuckets();
  if (error || !buckets) throw new Error('Unable to inventory Storage buckets.');
  const objects = [];
  for (const bucket of buckets) {
    const folders = [''];
    for (let folderIndex = 0; folderIndex < folders.length; folderIndex++) {
      const folder = folders[folderIndex];
      for (let offset = 0; ; offset += 100) {
        const { data, error: listError } = await client.storage.from(bucket.id).list(folder, { limit: 100, offset, sortBy: { column: 'name', order: 'asc' } });
        if (listError || !data) throw new Error('Unable to inventory Storage files.');
        for (const object of data) {
          const name = folder ? `${folder}/${object.name}` : object.name;
          if (object.id) objects.push({ bucket: bucket.id, name, objectId: object.id, updatedAt: object.updated_at, size: object.metadata?.size,
            contentType: object.metadata?.mimetype || 'application/octet-stream', file: `objects/${objects.length}.bin` });
          else { if (folders.includes(name)) throw new Error('Cyclic Storage listing.'); folders.push(name); }
        }
        if (data.length < 100) break;
      }
    }
  }
  return { buckets, objects };
}
const metadataQuery = `select json_build_object('postgresMajor',current_setting('server_version_num')::int/10000,
  'schemaVersion',(select max(version) from supabase_migrations.schema_migrations),
  'extensions',(select json_agg(extname) from pg_extension),
  'counts',json_build_object('users',(select count(*) from auth.users),'profiles',(select count(*) from public.profiles),
  'lessonAttempts',(select count(*) from public.lesson_attempts),'assessmentAttempts',(select count(*) from public.assessment_attempts),
  'answers',(select count(*) from public.attempt_answers),'assessmentAnswers',(select count(*) from public.assessment_attempt_answers)))`;

async function privateArchiveBucket(c) {
  const { data, error } = await c.archives.storage.getBucket(c.bucket);
  if (error || data?.public !== false) throw new Error('Configure an existing PRIVATE archive bucket in the separate project.');
}
async function updateJob(c, job, token, changes) {
  const { data, error } = await c.source.from('system_backup_jobs').update(changes).eq('id', job.id).eq('worker_token', token).in('status', ['running', 'verifying']).select('id');
  if (error || data?.length !== 1) throw new Error('Worker lease lost. No completion was recorded.');
}
async function preflight(c) {
  if (process.env.ALTRAS_MAINTENANCE_CONFIRMED !== c.sourceRef)
    throw new Error('Quiesce application/API/Storage writes, then confirm the source maintenance window.');
  await privateArchiveBucket(c);
  await command('pg_dump', ['--version']); await command('pg_dumpall', ['--version']); await command('pg_restore', ['--version']);
  await sql(c.db, 'select 1');
  if ((await command('git', ['status', '--porcelain'])).trim()) throw new Error('Use a clean, committed application checkout so the deployment archive is reproducible.');
  const repository = (await command('git', ['rev-parse', '--show-toplevel'])).trim();
  const workRelative = relative(repository, c.workRoot);
  if (!workRelative || (!workRelative.startsWith('..') && !isAbsolute(workRelative))) throw new Error('Backup work directory must be outside the application repository.');
  await readFile(requireEnv('ALTRAS_CONFIG_INVENTORY_FILE'), 'utf8');
  await mkdir(c.workRoot, { recursive: true, mode: 0o700 });
}
async function capture(c, job, token) {
  const folder = await mkdtemp(join(c.workRoot, 'capture-'));
  // Restricted operator work directory is intentionally retained for interrupted-job recovery.
  const before = await sql(c.db, metadataQuery);
  const appRevision = (await command('git', ['rev-parse', 'HEAD'])).trim();
  const files = [];
  const addFile = async (name) => { const path = join(folder, name); files.push({ name, path, size: (await stat(path)).size, sha256: await sha256File(path) }); };
  await command('pg_dump', ['--format=custom', '--serializable-deferrable', `--file=${join(folder, 'database.dump')}`], c.db);
  await addFile('database.dump');
  await command('pg_dumpall', ['--roles-only', '--no-role-passwords', `--file=${join(folder, 'roles.sql')}`], c.db);
  await addFile('roles.sql');
  await command('git', ['archive', '--format=zip', `--output=${join(folder, 'deployment.zip')}`, 'HEAD']); await addFile('deployment.zip');
  const provided = JSON.parse(await readFile(process.env.ALTRAS_CONFIG_INVENTORY_FILE, 'utf8'));
  const settings = { siteUrl: provided.siteUrl, redirectUrls: provided.redirectUrls, requiredSecretNames: provided.requiredSecretNames, operatorNote: 'Secret values, API keys and provider credentials are restored separately by the project owner.' };
  if (typeof settings.siteUrl !== 'string' || !Array.isArray(settings.redirectUrls) || !Array.isArray(settings.requiredSecretNames)) throw new Error('Configuration inventory is incomplete.');
  await writeFile(join(folder, 'configuration.json'), JSON.stringify(settings), { mode: 0o600 }); await addFile('configuration.json');
  const storage = await inventory(c.source);
  await mkdir(join(folder, 'objects'), { mode: 0o700 });
  for (const object of storage.objects) {
    await download(c.sourceUrl, process.env.ALTRAS_SOURCE_SERVICE_KEY, object.bucket, object.name, join(folder, object.file));
    await addFile(object.file);
    await updateJob(c, job, token, { lease_at: new Date().toISOString() });
  }
  const after = await sql(c.db, metadataQuery);
  const secondInventory = await inventory(c.source);
  if (JSON.stringify(before) !== JSON.stringify(after) || JSON.stringify(storage) !== JSON.stringify(secondInventory))
    throw new Error('Data changed during backup. Re-establish the maintenance window and request a new backup.');
  const manifest = { format: 1, sourceRef: c.sourceRef, appRevision, schemaVersion: before.schemaVersion,
    createdAt: new Date().toISOString(), ...before, ...storage, files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  const encrypted = join(folder, 'snapshot.altras');
  await encryptBundle(encrypted, c.key, manifest, files);
  await updateJob(c, job, token, { status: 'verifying', lease_at: new Date().toISOString() });
  await unpackBundle(encrypted, c.key, join(folder, 'verified'));
  const archivePath = `${c.sourceRef}/${job.id}.altras`;
  await upload(c.archiveUrl, process.env.ALTRAS_ARCHIVE_SERVICE_KEY, c.bucket, archivePath, encrypted);
  const downloaded = join(folder, 'uploaded.altras');
  await download(c.archiveUrl, process.env.ALTRAS_ARCHIVE_SERVICE_KEY, c.bucket, archivePath, downloaded);
  const hash = await sha256File(encrypted);
  if (await sha256File(downloaded) !== hash) throw new Error('Uploaded archive checksum does not match.');
  await updateJob(c, job, token, { status: 'completed', coverage: 'full', verified_at: new Date().toISOString(), finished_at: new Date().toISOString(),
    artifact_path: archivePath, artifact_sha256: hash, size_bytes: (await stat(encrypted)).size, app_revision: appRevision, schema_version: before.schemaVersion, error_message: null });
}

async function runWorker(c, once) {
  await preflight(c);
  const token = randomUUID(); let stopped = false; let leased;
  const heartbeat = async () => {
    const { error } = await c.source.from('system_backup_worker').update({ ready: !stopped, heartbeat_at: new Date().toISOString(), source_ref: c.sourceRef,
      reason: stopped ? 'Worker stopped. Contact the project operator.' : 'Worker configured; operator-confirmed maintenance window.' }).eq('singleton', true);
    if (error) throw new Error('Worker heartbeat failed.');
    if (leased) await updateJob(c, leased, token, { lease_at: new Date().toISOString() });
  };
  const timer = setInterval(() => { void heartbeat().catch(() => { stopped = true; }); }, 20000);
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await heartbeat();
    do {
      const { data: job, error } = await c.source.rpc('claim_system_backup', { p_worker_token: token });
      if (error) throw new Error('Unable to claim backup work.');
      if (job?.id) {
        leased = job;
        try { await capture(c, job, token); }
        catch (error) { await updateJob(c, job, token, { status: 'failed', finished_at: new Date().toISOString(), error_message: error instanceof Error ? error.message : 'Backup failed.' }); }
        finally { leased = null; }
      }
      if (!once && !stopped) await new Promise((done) => setTimeout(done, 10000));
    } while (!once && !stopped);
  } finally { stopped = true; clearInterval(timer); await heartbeat(); }
}

async function restoreRehearsal(c, jobId, confirmRef) {
  // Live production restoration remains an explicit owner-run recovery procedure.
  const targetUrl = requireEnv('ALTRAS_RESTORE_URL');
  const targetRef = new URL(targetUrl).hostname.split('.')[0];
  if (targetRef === c.sourceRef || targetRef !== confirmRef || process.env.ALTRAS_RESTORE_ISOLATED !== targetRef)
    throw new Error('Restore rehearsal requires a separate, explicitly confirmed isolated project.');
  const targetDb = databaseEnvironment(requireEnv('ALTRAS_RESTORE_DATABASE_URL'), targetRef);
  const targetKey = requireEnv('ALTRAS_RESTORE_SERVICE_KEY');
  const target = createClient(targetUrl, targetKey, { auth });
  const empty = await sql(targetDb, "select to_json(not exists(select 1 from auth.users) and not exists(select 1 from storage.objects))");
  if (empty !== true) throw new Error('Restore target must have no Auth accounts or Storage objects.');
  const { data: job, error } = await c.source.from('system_backup_jobs').select('*').eq('id', jobId).eq('kind', 'restore').eq('status', 'awaiting_approval').single();
  if (error || !job) throw new Error('Pending restore request not found.');
  const { data: backup, error: backupError } = await c.source.from('system_backup_jobs').select('*').eq('id', job.source_backup_id).eq('status', 'completed').eq('coverage', 'full').single();
  if (backupError || !backup?.verified_at || !backup.artifact_path) throw new Error('Verified full backup not found.');
  const token = randomUUID();
  const { error: claimError } = await c.source.rpc('claim_system_restore', { p_job_id: job.id, p_worker_token: token });
  if (claimError) throw new Error('Another operator owns this request, or backup/recovery is already running.');
  let leaseError = false;
  const timer = setInterval(() => { void updateJob(c, job, token, { lease_at: new Date().toISOString() }).catch(() => { leaseError = true; }); }, 20000);
  try {
  const folder = await mkdtemp(join(c.workRoot, 'rehearsal-'));
  const encrypted = join(folder, 'snapshot.altras');
  await privateArchiveBucket(c);
  await download(c.archiveUrl, process.env.ALTRAS_ARCHIVE_SERVICE_KEY, c.bucket, backup.artifact_path, encrypted);
  if (await sha256File(encrypted) !== backup.artifact_sha256) throw new Error('Archive checksum mismatch.');
  const manifest = await unpackBundle(encrypted, c.key, join(folder, 'verified'));
  const targetMajor = await sql(targetDb, "select to_json(current_setting('server_version_num')::int/10000)");
  if (manifest.sourceRef !== c.sourceRef || manifest.postgresMajor !== targetMajor) throw new Error('Backup source or database version mismatch.');
  if (!['database.dump','roles.sql','deployment.zip','configuration.json'].every((name) => manifest.files.some((file) => file.name === name))) throw new Error('Backup coverage incomplete.');
  if (leaseError) throw new Error('Operator lease lost before restore.');
  await updateJob(c, job, token, { status: 'verifying', lease_at: new Date().toISOString() });
  // Custom roles and required extensions must be provisioned by the operator first.
  await command('pg_restore', ['--clean', '--if-exists', '--exit-on-error', '--single-transaction', '--no-owner', `--dbname=${targetDb.PGDATABASE}`, join(folder, 'verified', 'database.dump')], targetDb);
  for (const bucket of manifest.buckets) {
    const { error: bucketError } = await target.storage.updateBucket(bucket.id, { public: bucket.public, fileSizeLimit: bucket.file_size_limit, allowedMimeTypes: bucket.allowed_mime_types });
    if (bucketError) throw new Error('Unable to restore bucket settings. Target remains incomplete.');
  }
  for (const object of manifest.objects) {
    if (!manifest.files.some((file) => file.name === object.file) || typeof object.bucket !== 'string' || typeof object.name !== 'string') throw new Error('Invalid Storage manifest.');
    const path = join(folder, 'verified', object.file);
    await upload(targetUrl, targetKey, object.bucket, object.name, path, object.contentType, true);
    const verifyFile = join(folder, `check-${randomUUID()}`);
    await download(targetUrl, targetKey, object.bucket, object.name, verifyFile);
    if (await sha256File(verifyFile) !== await sha256File(path)) throw new Error('Restored Storage checksum mismatch.');
  }
  const restored = await sql(targetDb, metadataQuery);
  if (JSON.stringify(restored.counts) !== JSON.stringify(manifest.counts) || restored.schemaVersion !== manifest.schemaVersion)
    throw new Error('Restored database counts/version differ. Target remains unverified.');
  await command('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-c', "update public.system_backup_worker set ready=false,heartbeat_at=null,reason='Isolated restore. Configure a new worker before use.'"], targetDb);
  clearInterval(timer);
  if (leaseError) throw new Error('Operator lease lost. Verify the isolated target before another recovery.');
  await updateJob(c, job, token, { status: 'awaiting_approval', operator_note: `Isolated recovery verified in ${targetRef} at ${new Date().toISOString()}. Production is unchanged; owner approval and safety backup still required.` });
  console.log('Isolated restore verified. Production restore request remains awaiting operator approval.');
  } catch (error) {
    await updateJob(c, job, token, { status: 'failed', finished_at: new Date().toISOString(), error_message: error instanceof Error ? error.message : 'Restore rehearsal failed. Isolated target may be incomplete.' });
    throw error;
  } finally { clearInterval(timer); }
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!['worker', 'rehearse'].includes(action)) {
    console.log('Usage: node --env-file=.env.backup.local scripts/system-backup-worker.mjs worker [--once]\n       node --env-file=.env.backup.local scripts/system-backup-worker.mjs rehearse REQUEST_UUID --confirm TARGET_REF');
    return;
  }
  const c = config();
  if (action === 'worker') await runWorker(c, args.includes('--once'));
  else {
    if (!/^[0-9a-f-]{36}$/i.test(args[0] ?? '') || args[1] !== '--confirm') throw new Error('A restore request UUID and target confirmation are required.');
    await mkdir(c.workRoot, { recursive: true, mode: 0o700 });
    await restoreRehearsal(c, args[0], args[2]);
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Backup operation failed.'); process.exitCode = 1; });
