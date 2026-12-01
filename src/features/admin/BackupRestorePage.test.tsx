import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupRestorePage } from './BackupRestorePage';
import * as service from './backup-restore.service';

vi.mock('./backup-restore.service', () => ({ getBackupHistory: vi.fn(), requestBackup: vi.fn(), requestRestore: vi.fn(), getBackupDownload: vi.fn() }));
const backup: service.BackupJob = {
  id: '00000000-0000-0000-0000-000000000001', kind: 'backup', status: 'completed',
  created_at: '2026-11-26T00:00:00Z', verified_at: '2026-11-26T00:01:00Z', source_ref: 'source-project', target_ref: null,
  coverage: 'full', size_bytes: 1024, app_revision: 'abc', schema_version: '123', error_message: null, operator_note: null,
};
const history = { ready: true, reason: '', sourceRef: 'source-project', jobs: [backup] };
beforeEach(() => { vi.resetAllMocks(); vi.mocked(service.getBackupHistory).mockResolvedValue(history); });

describe('Backup & Restore admin page', () => {
  it('uses the shared loader and disables create while setup is incomplete', async () => {
    vi.mocked(service.getBackupHistory).mockResolvedValue({ ...history, ready: false, jobs: [] });
    render(<BackupRestorePage />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading backups');
    expect(await screen.findByRole('button', { name: 'Create backup' })).toBeDisabled();
    expect(screen.getByText(/Setup required/)).toBeInTheDocument();
    expect(screen.getByText(/Offline work still on a student/)).toBeInTheDocument();
  });
  it('queues one backup for rapid clicks and reports failure without false success', async () => {
    vi.mocked(service.requestBackup).mockRejectedValue(new Error('Worker is offline.'));
    render(<BackupRestorePage />);
    const create = await screen.findByRole('button', { name: 'Create backup' });
    fireEvent.click(create); fireEvent.click(create);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Worker is offline.'));
    expect(service.requestBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Backup requested/)).toBeNull();
  });
  it('requires confirmation and only requests operator approval, never executes restore', async () => {
    vi.mocked(service.requestRestore).mockResolvedValue();
    render(<BackupRestorePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Request restore' }));
    expect(service.requestRestore).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Target: source-project');
    fireEvent.click(screen.getByRole('button', { name: 'Request operator approval' }));
    await waitFor(() => expect(service.requestRestore).toHaveBeenCalledWith(backup.id, expect.any(String)));
    expect(await screen.findByText(/No data has changed/)).toBeInTheDocument();
  });
  it('does not offer download or restore for failed or incomplete archives', async () => {
    vi.mocked(service.getBackupHistory).mockResolvedValue({ ...history, jobs: [{ ...backup, status: 'failed', coverage: 'unverified', verified_at: null, error_message: 'Storage capture failed.' }] });
    render(<BackupRestorePage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage capture failed.');
    expect(screen.queryByRole('button', { name: /Download encrypted/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request restore' })).toBeNull();
  });
});
