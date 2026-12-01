# Full-system Backup & Restore

Status: approved for implementation. Worker hosting/storage remain operator configuration;
production readiness requires a successful isolated restore drill.

## Objective and approved scope

Add `/admin/backups` using the existing admin layout, loading states, buttons,
confirmation dialogs, and feedback. Students, guests, and researcher-only accounts
cannot access backup metadata, files, or recovery actions.

The admin can request a backup, inspect history and coverage, download a verified
encrypted backup, and request a restore. A restore requires a project operator's
explicit approval and execution outside the browser. Requesting is not restoring.

## Coverage

- Database schema, functions, RLS, permissions, migrations, Auth records, profiles,
  role memberships, settings, authored content, published versions, private answer
  keys, lesson/assessment attempts and answers, progress, rewards, and sync records.
- Actual Storage object bytes, bucket configuration, object metadata and checksums.
- Application revision and deployment/configuration inventory for recovery.
- Auth/service secrets are not exposed in the browser or stored in source control.
  Restoring configuration requiring secrets remains an operator step.
- Unsynced Dexie data on students' devices is outside server coverage. The UI must
  explain this; it must never claim to include that data.

A database-only snapshot must be labeled partial. Full backup status is granted
only after all required components and integrity checks succeed. Supabase's
managed database backup alone does not include Storage files or Edge deployments.

## Admin workflow

History shows timestamp, requesting admin, status, coverage, size, application/schema
version, and last verification. States: queued, running, verifying, completed,
failed. Interrupted work remains visible and recoverable; failures are explicit.

Creation queues a server job. Duplicate clicks cannot create duplicate work. No
database dumps, Auth export, or recovery SQL run in a browser or a long HTTP request.
Downloads require fresh server-side admin authorization and a short-lived link;
backup assets never become public.

Restore selection shows target project, snapshot date, affected data, and later
changes that would be lost. Validate manifest/version/checksums before approval.
An explicit confirmation creates a pending operator request. Production recovery
requires maintenance mode, a fresh safety backup, write quiescence, and explicit
operator confirmation of the target. Never merge arbitrary historical records
into live student progress or rerun reward/scoring logic during restore.

First validate recovery in an isolated compatible Supabase environment. Verify
accounts, permissions, private keys, published lessons, learner results and file
checksums before authorizing production recovery. Test restores must not run
external jobs or send messages. Reconcile offline drafts on reconnect using the
existing revision protections; restoring server state cannot rewind device data.

## Server execution and deployment prerequisites

Use one operator-controlled backup worker with PostgreSQL backup utilities,
Storage access, encrypted backup storage separate from the source project, and
an encryption key stored separately. The worker reports progress to the admin
job registry. Credentials remain server-side. The chosen hosting/execution target
must be configured before backup actions are enabled; no simulated success UI.

Create a consistent database snapshot. Quiesce content/Storage mutations across
the database and file capture window so the manifest describes a recoverable
set. Provide retry/resume and partial-failure reporting. Log actions and results,
not credential values, backup contents, or private answers.

No automatic deletion policy or recurring schedule in this initial feature.
Retention and worker hosting are deployment decisions requiring owner input.

## Implementation boundaries and structure

- `src/features/admin/`: Backup & Restore page, services and focused UI tests.
- `src/app/App.tsx` and `AdminLayout.tsx`: existing guarded route/navigation.
- `supabase/migrations/`: new job/audit metadata with admin-only policies and RPCs.
- `supabase/functions/`: authenticated request/download boundaries where suitable.
- `scripts/`: trusted operator worker and restore verification commands.
- `docs/`: operator setup and recovery procedure.

Reuse React/TypeScript, Supabase, existing access checks and semantic theme tokens.
Use typed status values and explicit error handling. Never change scoring,
progression, CMS authoring semantics, or the student offline architecture.

## Validation and success criteria

Use Vitest, Testing Library and database integration tests. Verify authorization,
duplicate requests, history/error states, encrypted download access, partial
Storage failure, corruption rejection, schema mismatch, interrupted jobs, and
operator approval enforcement. A real isolated restore drill is required before
calling the feature production-ready; mocked exports are insufficient.

Commands, with test paths finalized during implementation:

```powershell
npm test -- src/features/admin/BackupRestorePage.test.tsx src/features/admin/backup-restore.database.test.ts src/features/admin/backup-download.test.ts scripts/system-backup.test.mjs
npx tsc -p tsconfig.app.json --noEmit
npx tsc -p tsconfig.node.json --noEmit
npm run lint
git diff --check
```

No production restoration, hosted migration application, account changes, commit,
or push is authorized by this design review.

## Remaining deployment decision

Choose where the trusted worker runs and where encrypted archives are retained.
Until those exist, the admin page must clearly show setup required and disable
backup creation/download rather than pretending a full-system backup is available.

Reference: https://supabase.com/docs/guides/platform/clone-project
