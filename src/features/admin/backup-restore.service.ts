import { z } from 'zod';
import { getSupabaseClient } from '@/services/supabase.client';

const jobSchema = z.object({
  id: z.string().uuid(), kind: z.enum(['backup', 'restore']),
  requested_by: z.string().uuid().nullable().optional(),
  status: z.enum(['queued', 'awaiting_approval', 'running', 'verifying', 'completed', 'failed']),
  created_at: z.string(), verified_at: z.string().nullable(),
  source_ref: z.string(), target_ref: z.string().nullable(),
  coverage: z.enum(['full', 'unverified']), size_bytes: z.number().nullable(),
  app_revision: z.string().nullable(), schema_version: z.string().nullable(),
  error_message: z.string().nullable(), operator_note: z.string().nullable(),
});
const historySchema = z.object({ ready: z.boolean().nullable(), reason: z.string(), sourceRef: z.string().nullable(), jobs: z.array(jobSchema) });
export type BackupJob = z.infer<typeof jobSchema>;
export type BackupHistory = z.infer<typeof historySchema>;

export async function getBackupHistory(): Promise<BackupHistory> {
  const { data, error } = await getSupabaseClient().rpc('get_system_backups').abortSignal(AbortSignal.timeout(15000));
  if (error) throw new Error(error.message);
  return historySchema.parse(data);
}
export async function requestBackup(requestKey: string) {
  const { error } = await getSupabaseClient().rpc('request_system_backup', { p_request_key: requestKey });
  if (error) throw new Error(error.message);
}
export async function requestRestore(backupId: string, requestKey: string) {
  const { error } = await getSupabaseClient().rpc('request_system_restore', { p_backup_id: backupId, p_request_key: requestKey });
  if (error) throw new Error(error.message);
}
export async function getBackupDownload(jobId: string): Promise<string> {
  const { data, error } = await getSupabaseClient().functions.invoke('admin-backups', { body: { action: 'download', jobId } });
  if (error) throw new Error('Unable to authorize the backup download. Please retry.');
  const result = z.object({ url: z.string().url() }).parse(data);
  if (new URL(result.url).protocol !== 'https:') throw new Error('Invalid backup download URL.');
  return result.url;
}
