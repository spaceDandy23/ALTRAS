import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupRestorePage } from './BackupRestorePage';
import * as service from './backup-restore.service';

vi.mock('./backup-restore.service', () => ({
  getApplicationBackupHistory: vi.fn(),
  createApplicationBackup: vi.fn(),
  validateApplicationBackupFile: vi.fn(),
}));

const preview: service.BackupPreview = {
  formatVersion: 1,
  createdAt: '2026-11-30T10:00:00.000Z',
  sourceProjectRef: 'source-project',
  categories: { accounts: 3, lessons: 2, lessonVersions: 3, assessments: 4, learning: 12, researcherContent: 5 },
  storageFiles: 2,
  schemaCompatible: true,
  conflictCounts: { lesson_attempts: 1 },
  missingAuthUserCount: 0,
  excludedAuthCredentials: true,
  restoreAvailable: false,
  restoreBlockedReasons: ['Destructive restore is disabled pending a recovery-safe implementation.'],
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(service.getApplicationBackupHistory).mockResolvedValue([]);
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:backup'), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

describe('application backup admin page', () => {
  it('loads the shared page loader then offers a direct encrypted backup download', async () => {
    vi.mocked(service.createApplicationBackup).mockResolvedValue(new Blob(['encrypted'], { type: 'application/vnd.altras.application-backup' }));
    render(<BackupRestorePage />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading backup history');
    const create = await screen.findByRole('button', { name: 'Create Backup' });
    fireEvent.click(create);
    expect(await screen.findByText('Encrypted application-data backup download started.')).toBeInTheDocument();
    expect(service.createApplicationBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/worker/i)).toBeNull();
  });

  it('validates an uploaded archive and displays counts, conflicts, and disabled restore safeguards', async () => {
    vi.mocked(service.validateApplicationBackupFile).mockResolvedValue(preview);
    render(<BackupRestorePage />);
    await screen.findByRole('button', { name: 'Create Backup' });
    const file = new File(['encrypted'], 'altras-backup.altras', { type: 'application/vnd.altras.application-backup' });
    fireEvent.change(screen.getByLabelText('Upload backup file'), { target: { files: [file] } });
    expect(await screen.findByRole('heading', { name: 'Backup validation preview' })).toBeInTheDocument();
    expect(screen.getAllByText('3', { selector: 'dd' })).toHaveLength(2);
    expect(screen.getByText(/lesson_attempts: 1 existing record ID conflict/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore backup' })).toBeDisabled();
    expect(screen.getByText(/No data has been changed/)).toBeInTheDocument();
  });

  it('does not retain a preview after a corrupt or incompatible archive is rejected', async () => {
    vi.mocked(service.validateApplicationBackupFile).mockRejectedValue(new Error('Backup encryption check failed. Verify the file and key.'));
    render(<BackupRestorePage />);
    await screen.findByRole('button', { name: 'Create Backup' });
    const file = new File(['not an archive'], 'corrupt.altras');
    fireEvent.change(screen.getByLabelText('Upload backup file'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Backup encryption check failed'));
    expect(screen.queryByRole('heading', { name: 'Backup validation preview' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore backup' })).toBeNull();
  });

  it('keeps failure reporting separate from the success state', async () => {
    vi.mocked(service.createApplicationBackup).mockRejectedValue(new Error('Application snapshot could not be read.'));
    render(<BackupRestorePage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Backup' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Application snapshot could not be read.');
    expect(screen.queryByText('Encrypted application-data backup download started.')).toBeNull();
  });
});
