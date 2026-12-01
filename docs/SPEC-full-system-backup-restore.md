# ALTRAS Application Data Backup

## Scope

`/admin/backups` creates an encrypted, downloadable ALTRAS application-data archive and validates archives selected for import. It is not full-project disaster recovery.

The archive allowlist includes profiles and user settings, lesson progress and attempts, activity and assessment answers/results, lesson versions and private answer keys, assessment configuration, researcher/admin memberships, streak/activity days, active-time segments, Math Word List and public-content drafts/published content, plus files in the supported `public-content-assets` Storage bucket.

It excludes Supabase Auth users/passwords, database schema and migrations, RLS/policies, Edge Function deployments, secrets, infrastructure settings, and unsynced IndexedDB data on student devices. Profile/Auth UUIDs are included as identity references; imports are blocked when those Auth identities do not already exist.

## Export

An administrator-authorized Edge Function obtains one MVCC snapshot of allowlisted public tables, enumerates supported Storage objects, validates references and size limits, encrypts the versioned JSON envelope with AES-256-GCM, writes a metadata-only audit event, and returns the `.altras` file directly to the browser. No persistent worker or separate archive project is required.

The current implementation limits an archive to 20 MiB, each Storage object to 5 MiB, supported Storage data to 12 MiB, and the supported bucket to `public-content-assets`. If another Storage bucket has files, or any size/integrity check fails, export fails instead of silently omitting data.

The encryption key exists only as the server secret `ALTRAS_APPLICATION_BACKUP_KEY`. It must be a stable, securely escrowed, base64-encoded 32-byte key. Losing or changing it without keeping the previous key makes existing archives unreadable. The key is never sent to the browser or logged.

## Import validation and restore boundary

Upload validation checks encryption/integrity, format version, allowlisted categories and columns, record keys, key uniqueness, known application relationships, Storage paths/types/checksums, current schema compatibility, existing record-key conflicts, and required Auth UUIDs. The UI displays counts and conflicts.

Destructive restore is intentionally disabled. No records or files are written by import validation. Restore must not be enabled until an isolated integration suite proves a recoverable pre-restore snapshot, enforced application write-maintenance lock, staged relational restore, no-overwrite/newer-record policy, Storage/database failure recovery, transactional rollback or equivalent recovery, audit outcomes, and tests for interrupted operations and missing Auth dependencies. A real isolated restore drill is required.

Historical `system_backup_*` tables and migration `20261126080053_admin_system_backups.sql` remain for history. Migration `20261201015753_admin_application_backup_workflow.sql` revokes the old worker request/claim RPCs without deleting those records.

## Security and operational validation

- The Edge Function validates the Supabase JWT and checks current admin access on every action.
- The service-role key is used only inside the Edge Function.
- Export/import responses use `Cache-Control: no-store`; archive contents are not logged.
- Only the authenticated admin receives an archive download.
- Do not apply a production restore from this feature; it does not currently execute one.
- Before client use, apply the new migration and deploy the Edge Function with the backup key and allowed origins configured. Then verify an encrypted download and file-validation preview in an approved non-production environment.
