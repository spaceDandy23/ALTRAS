import { useCallback, useEffect, useRef, useState } from 'react';
import { DatabaseBackup, Download, FileUp, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { useAuthStore } from '@/stores/auth.store';
import { AdminContentLoading } from './AdminContentLoading';
import { AdminFeedbackToast } from './AdminFeedbackToast';
import { AdminPageHeader } from './AdminPageHeader';
import {
  createApplicationBackup,
  getApplicationBackupHistory,
  validateApplicationBackupFile,
  type BackupHistoryEntry,
  type BackupPreview,
} from './backup-restore.service';

const eventLabels: Record<BackupHistoryEntry['event'], string> = {
  export_succeeded: 'Backup file generated',
  export_failed: 'Backup failed',
  import_validated: 'Backup validated',
  import_rejected: 'Backup validation failed',
};

export function BackupRestorePage() {
  const userId = useAuthStore((state) => state.user?.id);
  return <BackupRestoreContent key={userId ?? 'guest'} />;
}

function BackupRestoreContent() {
  const [history, setHistory] = useState<BackupHistoryEntry[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState<'export' | 'validate' | null>(null);
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const generation = useRef(0);
  const busyRef = useRef(false);

  const refresh = useCallback(async (version: number) => {
    try {
      const events = await getApplicationBackupHistory();
      if (generation.current === version) { setHistory(events); setLoadError(''); }
    } catch {
      if (generation.current === version) setLoadError('Unable to load backup history. Please retry.');
    }
  }, []);

  useEffect(() => {
    const version = ++generation.current;
    void refresh(version);
    return () => { generation.current = version + 1; };
  }, [refresh]);

  const downloadBackup = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('export');
    setMessage(null);
    const version = generation.current;
    try {
      const blob = await createApplicationBackup();
      if (generation.current !== version) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `altras-application-backup-${new Date().toISOString().slice(0, 10)}.altras`;
      link.rel = 'noreferrer';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage({ kind: 'success', text: 'Encrypted application-data backup download started.' });
      await refresh(version);
    } catch (error) {
      if (generation.current === version) setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'Unable to create the backup.' });
    } finally {
      busyRef.current = false;
      if (generation.current === version) setBusy(null);
    }
  };

  const validateFile = async (file: File | undefined) => {
    setPreview(null);
    setSelectedFileName(file?.name ?? '');
    setMessage(null);
    if (!file) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy('validate');
    const version = generation.current;
    try {
      const result = await validateApplicationBackupFile(file);
      if (generation.current === version) setPreview(result);
    } catch (error) {
      if (generation.current === version) setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'The backup could not be validated.' });
    } finally {
      busyRef.current = false;
      if (generation.current === version) setBusy(null);
    }
  };

  if (!history && !loadError) return <AdminContentLoading message="Loading backup history…" />;

  return <>
    <AdminPageHeader
      title="Backup & Restore"
      description="Download an encrypted backup of ALTRAS application data, or validate an existing backup before recovery."
    />
    <section className="admin-panel application-backup" aria-label="Application data backup">
      <h2><DatabaseBackup aria-hidden="true" /> Application data backup</h2>
      <p>Includes ALTRAS profiles and identity mappings, lesson and assessment content, progress, results, answers, researcher-managed content, and supported Storage files.</p>
      <p><strong>Not a full-project disaster recovery backup.</strong> Auth passwords, database schema, RLS policies, infrastructure settings, and unsynced work still on a student device are excluded.</p>
      <div className="admin-actions application-backup__actions">
        <Button disabled={busy !== null} onClick={() => void downloadBackup()}>
          <Download aria-hidden="true" /> {busy === 'export' ? 'Creating backup…' : 'Create Backup'}
        </Button>
        <label className={`button button--secondary application-backup__upload ${busy !== null ? 'is-disabled' : ''}`}>
          <FileUp aria-hidden="true" /> {busy === 'validate' ? 'Validating…' : 'Upload Backup'}
          <input
            type="file"
            accept=".altras,application/vnd.altras.application-backup,application/octet-stream"
            disabled={busy !== null}
            aria-label="Upload backup file"
            onChange={(event) => void validateFile(event.currentTarget.files?.[0])}
          />
        </label>
      </div>
      {busy && <p className="application-backup__progress" role="status">{busy === 'export' ? 'Creating and encrypting the application snapshot…' : 'Checking archive integrity, references, accounts, and compatibility…'}</p>}
      {loadError && <div className="application-backup__load-error" role="alert"><p>{loadError}</p><Button variant="quiet" onClick={() => void refresh(generation.current)}>Retry history</Button></div>}
      <p className="application-backup__safety-note">Backups are encrypted with a server-held key. Keep the configured key securely available to authorized operators; losing it makes downloaded archives unreadable.</p>
    </section>

    {preview && <section className="admin-panel application-backup__preview" aria-labelledby="backup-preview-heading">
      <h2 id="backup-preview-heading">Backup validation preview</h2>
      <p>Version {preview.formatVersion} · Created {new Date(preview.createdAt).toLocaleString()} · Source project <code>{preview.sourceProjectRef}</code></p>
      <h3>Included data</h3>
      <dl className="application-backup__counts">
        {Object.entries(preview.categories).map(([category, count]) => <div key={category}><dt>{category.replace(/([A-Z])/g, ' $1')}</dt><dd>{count.toLocaleString()}</dd></div>)}
        <div><dt>Storage files</dt><dd>{preview.storageFiles.toLocaleString()}</dd></div>
      </dl>
      <h3>Compatibility and conflicts</h3>
      <p>{preview.schemaCompatible ? 'Schema matches this ALTRAS installation.' : 'Schema does not match this ALTRAS installation.'}</p>
      {preview.missingAuthUserCount > 0 && <p>{preview.missingAuthUserCount} required Auth account(s) are missing. Restore would be rejected.</p>}
      {Object.keys(preview.conflictCounts).length === 0
        ? <p>No existing record IDs conflict with this backup.</p>
        : <ul>{Object.entries(preview.conflictCounts).map(([table, count]) => <li key={table}>{table}: {count} existing record ID conflict(s)</li>)}</ul>}
      <div className="application-backup__restore-block" role="note">
        <ShieldAlert aria-hidden="true" />
        <div><strong>Restore is currently disabled.</strong><p>{preview.restoreBlockedReasons.at(-1)}</p><p>No data has been changed.</p></div>
      </div>
      <Button disabled aria-disabled="true">Restore backup</Button>
    </section>}

    <section className="backup-history" aria-label="Application backup activity">
      <h2>Recent backup activity</h2>
      {!history?.length && <p>No backup activity yet.</p>}
      {history?.map((entry, index) => <article className="admin-panel backup-job" key={`${entry.occurredAt}-${entry.event}-${index}`}>
        <header><h3>{eventLabels[entry.event]}</h3><time dateTime={entry.occurredAt}>{new Date(entry.occurredAt).toLocaleString()}</time></header>
        {entry.archiveSizeBytes !== null && <p>Archive size: {(entry.archiveSizeBytes / 1024 / 1024).toFixed(1)} MB</p>}
        {entry.categoryCounts && <p>Data categories recorded: {Object.keys(entry.categoryCounts).length}</p>}
      </article>)}
    </section>
    {message && <AdminFeedbackToast kind={message.kind} message={message.text} onDismiss={() => setMessage(null)} />}
    {selectedFileName && preview && <p className="visually-hidden" aria-live="polite">Validated {selectedFileName}</p>}
  </>;
}
