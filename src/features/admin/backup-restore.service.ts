import { z } from 'zod';
import { getSupabaseClient } from '@/services/supabase.client';

const historySchema = z.array(z.object({
  occurredAt: z.string(),
  event: z.enum(['export_succeeded', 'export_failed', 'import_validated', 'import_rejected']),
  archiveSizeBytes: z.number().nullable(),
  categoryCounts: z.record(z.string(), z.number()).nullable(),
}));
const previewSchema = z.object({
  formatVersion: z.number(),
  createdAt: z.string(),
  sourceProjectRef: z.string(),
  categories: z.record(z.string(), z.number()),
  storageFiles: z.number(),
  schemaCompatible: z.boolean(),
  conflictCounts: z.record(z.string(), z.number()),
  missingAuthUserCount: z.number(),
  excludedAuthCredentials: z.literal(true),
  restoreAvailable: z.literal(false),
  restoreBlockedReasons: z.array(z.string()),
});
export type BackupHistoryEntry = z.infer<typeof historySchema>[number];
export type BackupPreview = z.infer<typeof previewSchema>;

function getFunctionUrl() {
  const base = import.meta.env.VITE_SUPABASE_URL?.trim();
  if (!base) throw new Error('Online services are not configured.');
  return `${base.replace(/\/$/, '')}/functions/v1/admin-backups`;
}

async function authorizedRequest(action: 'export' | 'validate', body?: BodyInit, contentType?: string): Promise<Response> {
  const client = getSupabaseClient();
  const { data: { session }, error } = await client.auth.getSession();
  if (error || !session?.access_token) throw new Error('Sign in again to manage application backups.');
  const apiKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!apiKey) throw new Error('Online services are not configured.');
  const response = await fetch(getFunctionUrl(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      apikey: apiKey,
      'X-ALTRAS-Backup-Action': action,
      ...(contentType ? { 'Content-Type': contentType } : {}),
    },
    body,
    cache: 'no-store',
  });
  return response;
}

async function throwResponseError(response: Response, fallback: string): Promise<never> {
  let errorMessage = fallback;
  try {
    const payload: unknown = await response.json();
    const parsed = z.object({ error: z.string().min(1) }).safeParse(payload);
    if (parsed.success) errorMessage = parsed.data.error;
  } catch { /* keep the user-facing fallback */ }
  throw new Error(errorMessage);
}

export async function createApplicationBackup(): Promise<Blob> {
  const response = await authorizedRequest('export', JSON.stringify({}), 'application/json');
  if (!response.ok) return throwResponseError(response, 'The application backup could not be created.');
  if (response.headers.get('Content-Type') !== 'application/vnd.altras.application-backup') {
    throw new Error('The backup service returned an invalid file response.');
  }
  return response.blob();
}

export async function validateApplicationBackupFile(file: File): Promise<BackupPreview> {
  if (file.size === 0) throw new Error('Choose a backup file first.');
  if (file.size > 20 * 1024 * 1024) throw new Error('The backup file exceeds the 20 MB limit.');
  const response = await authorizedRequest('validate', file, 'application/vnd.altras.application-backup');
  if (!response.ok) return throwResponseError(response, 'The backup file could not be validated.');
  const payload: unknown = await response.json();
  return previewSchema.parse(z.object({ preview: previewSchema }).parse(payload).preview);
}

export async function getApplicationBackupHistory(): Promise<BackupHistoryEntry[]> {
  const { data, error } = await getSupabaseClient().rpc('get_application_backup_history').abortSignal(AbortSignal.timeout(15000));
  if (error) throw new Error(error.message);
  return historySchema.parse(data);
}
