import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, DatabaseBackup, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { useAuthStore } from '@/stores/auth.store';
import { AdminContentLoading } from './AdminContentLoading';
import { AdminFeedbackToast } from './AdminFeedbackToast';
import { AdminPageHeader } from './AdminPageHeader';
import { getBackupDownload, getBackupHistory, requestBackup, requestRestore, type BackupHistory, type BackupJob } from './backup-restore.service';

const statuses: Record<BackupJob['status'], string> = { queued: 'Queued', awaiting_approval: 'Awaiting operator approval', running: 'Running', verifying: 'Verifying', completed: 'Completed', failed: 'Failed' };
export function BackupRestorePage() {
  const userId = useAuthStore((state) => state.user?.id);
  return <BackupRestoreContent key={userId ?? 'guest'} />;
}
function BackupRestoreContent() {
  const [history, setHistory] = useState<BackupHistory | null>(null);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState<BackupJob | null>(null);
  const generation = useRef(0);
  const busyRef = useRef(false);
  const reading = useRef<number | null>(null);
  const requestKeys = useRef(new Map<string, string>());
  const refresh = useCallback(async (version: number) => {
    if (reading.current === version) return;
    reading.current = version;
    try {
      const data = await getBackupHistory();
      if (generation.current === version) { setHistory(data); setLoadError(''); }
    } catch {
      if (generation.current === version) setLoadError('Unable to load backup history. Please retry.');
    } finally { if (reading.current === version) reading.current = null; }
  }, []);
  useEffect(() => {
    const version = ++generation.current;
    void refresh(version);
    const onFocus = () => { if (document.visibilityState === 'visible' && navigator.onLine) void refresh(version); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    const timer = window.setInterval(onFocus, 30000);
    return () => { generation.current = version + 1; window.clearInterval(timer); window.removeEventListener('focus', onFocus); window.removeEventListener('online', onFocus); };
  }, [refresh]);
  const act = async (action: 'backup' | 'restore' | 'download', job?: BackupJob) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setMessage(null); setRestoring(null);
    const version = generation.current;
    const key = `${action}:${job?.id ?? ''}`;
    const requestKey = requestKeys.current.get(key) ?? crypto.randomUUID();
    requestKeys.current.set(key, requestKey);
    try {
      if (action === 'download' && job) {
        const url = await getBackupDownload(job.id);
        if (generation.current !== version) return;
        const link = document.createElement('a'); link.href = url; link.rel = 'noreferrer'; link.click();
      } else {
        if (action === 'backup') await requestBackup(requestKey);
        else if (job) await requestRestore(job.id, requestKey);
        requestKeys.current.delete(key);
        if (generation.current !== version) return;
        setMessage({ kind: 'success', text: action === 'backup' ? 'Backup requested. The trusted worker will report its progress here.' : 'Restore requested. No data has changed. A project operator must approve and perform recovery.' });
        await refresh(version);
      }
    } catch (error) {
      if (generation.current === version) setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to complete the request.' });
    } finally { busyRef.current = false; if (generation.current === version) setBusy(false); }
  };
  if (!history && !loadError) return <AdminContentLoading message="Loading backups…" />;
  return <>
    <AdminPageHeader title="Backup & Restore" description="Protect accounts, learner results, lesson content, and uploaded files." />
    {loadError && <div className="admin-panel" role="alert"><p>{loadError}</p><Button onClick={() => void refresh(generation.current)}>Retry</Button></div>}
    {history && <>
      <section className="admin-panel backup-overview" aria-label="Backup coverage">
        <h2><DatabaseBackup aria-hidden="true" /> Full-system backups</h2>
        <p>Includes synchronized database records, Auth accounts, private answer keys, and Storage files. Offline work still on a student’s device is not included.</p>
        <p role="status">{history.ready ? 'Worker connected. Backups require the operator’s maintenance window.' : `Setup required / worker offline. ${history.reason}`}</p>
        <p>Source project: <strong>{history.sourceRef ?? 'Not configured'}</strong></p>
        <div className="admin-actions"><Button disabled={!history.ready || busy} onClick={() => void act('backup')}>Create backup</Button><Button variant="quiet" disabled={busy} onClick={() => void refresh(generation.current)}>Refresh history</Button></div>
        <p>Archives are encrypted. Restore requests require operator approval and can replace data saved after the backup.</p>
      </section>
      <section className="backup-history" aria-label="Backup history"><h2>Recent backups and restore requests</h2>
        {!history.jobs.length && <p>No backups have been created yet.</p>}
        {history.jobs.map((job) => {
          const downloadable = job.kind === 'backup' && job.status === 'completed' && job.coverage === 'full' && !!job.verified_at;
          return <article className="admin-panel backup-job" key={job.id}>
            <header><h3>{job.kind === 'backup' ? 'System backup' : 'Restore request'}</h3><strong>{statuses[job.status]}</strong></header>
            <p><time dateTime={job.created_at}>{new Date(job.created_at).toLocaleString()}</time></p>
            <p>Request ID: <code>{job.id}</code>{job.requested_by && <> · Requested by account <code>{job.requested_by}</code></>}</p>
            <dl><div><dt>Coverage</dt><dd>{job.coverage === 'full' ? 'Database + Auth + Storage + configuration inventory' : 'Not yet verified'}</dd></div><div><dt>Size</dt><dd>{job.size_bytes === null ? '—' : `${(job.size_bytes / 1024 / 1024).toFixed(1)} MB`}</dd></div><div><dt>Verified</dt><dd>{job.verified_at ? new Date(job.verified_at).toLocaleString() : 'Not verified'}</dd></div><div><dt>Schema / app revision</dt><dd>{job.schema_version ?? '—'} / {job.app_revision ?? '—'}</dd></div></dl>
            {job.error_message && <p role="alert">{job.error_message}</p>}{job.operator_note && <p>{job.operator_note}</p>}
            {downloadable && <div className="admin-actions"><Button variant="secondary" disabled={busy} onClick={() => void act('download', job)}><Download aria-hidden="true" /> Download encrypted backup</Button><Button variant="quiet" disabled={busy} onClick={() => setRestoring(job)}><RotateCcw aria-hidden="true" /> Request restore</Button></div>}
          </article>;
        })}
      </section>
    </>}
    <ConfirmDialog open={!!restoring} title="Request a system restore?" confirmLabel="Request operator approval" onCancel={() => setRestoring(null)} onConfirm={() => { if (restoring) void act('restore', restoring); }}>
      <p>Target: {restoring?.source_ref}. Backup: {restoring && new Date(restoring.created_at).toLocaleString()}.</p><p>Recovery can replace accounts, progress, results, content, and files changed since this snapshot. This sends a request only. An operator must verify the archive, create a safety backup, and approve downtime before restoring.</p>
    </ConfirmDialog>
    {message && <AdminFeedbackToast kind={message.kind} message={message.text} onDismiss={() => setMessage(null)} />}
  </>;
}
