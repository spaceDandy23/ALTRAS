# Backup & Restore operations

## What is implemented

`/admin/backups` is restricted by the existing AdminRoute and server-side admin
checks. It shows the latest 50 jobs, worker readiness, errors, encrypted downloads,
and restore requests. Refreshes run every 30 seconds only while visible and online.
Duplicate requests and worker claims are serialized in PostgreSQL. Work abandoned
for two minutes is preserved and reported as failed when a worker next claims work.

The trusted Node worker runs on an operator-controlled computer or server; no
particular hosting vendor is required. It captures a native PostgreSQL custom dump,
roles without database-login passwords, Storage file bytes and bucket inventory,
the committed app/Edge source, and a non-secret configuration inventory. Each file
has a SHA-256 checksum. Archives use AES-256-GCM with a random IV, are verified
locally, uploaded to a separate private archive project, downloaded again, and
hash-checked before a job is marked completed/full. A Storage failure never produces
a completed backup. Database credentials and encryption keys never reach the UI.

Native database dumps include Auth password hashes. Treat archives and local work
directories as sensitive. API keys, OAuth/SMTP secrets, custom database-role
passwords, external provider settings and hosting secrets are NOT reconstructed by
the archive. Secret names and setup inventory identify the manual recovery work.
Only synchronized server records are included; device-only Dexie work is not.

## Prerequisites

1. Native `psql`, `pg_dump`, `pg_dumpall`, and `pg_restore`, compatible with the source
   PostgreSQL version, in PATH. Docker is not required by this worker.
2. A clean, committed ALTRAS checkout and Node supporting `--env-file` and fetch
   streams (Node 22+). Never archive an unreviewed checkout containing secrets.
3. An operator database connection authorized to read all backed-up schemas and
   roles, with verified TLS. The database hostname or pooler username must match the
   source project reference. A permission failure stops the job; nothing is skipped.
4. A separate Supabase project with an existing PRIVATE archive bucket and suitable
   object size limits. Provisioning that project may incur costs; it is not automatic.
5. A restricted work directory outside the repo, enough disk for dumps, encrypted
   archives and verification copies, and a 32-byte random key stored separately.
   Windows operators must set NTFS permissions on that directory; Unix mode bits
   alone do not establish a Windows ACL. Work files are deliberately retained for
   recovery and must be securely removed by the owner after verification.
6. Quiesce application writes and Storage changes for the entire capture. Set
   `ALTRAS_MAINTENANCE_CONFIRMED` to the source project reference only after the
   operator has done this. This is an operational attestation, not a maintenance
   gate enforced by the student app. Pausing Vercel alone is insufficient because
   existing browser/PWA/API clients may keep sending requests.

## Setup (not performed automatically)

Review and apply `20261126080053_admin_system_backups.sql` through the normal
migration process after approval. No student tables or progression functions change.
Configure the Edge Function's server secrets: `ALTRAS_ALLOWED_ORIGINS`,
`ALTRAS_ARCHIVE_URL`, `ALTRAS_ARCHIVE_SERVICE_KEY`, `ALTRAS_ARCHIVE_BUCKET`.
Its source-project URL and service key come from the Supabase function environment.

```powershell
npx supabase db push --linked
npx supabase functions deploy admin-backups --project-ref YOUR_SOURCE_REF --no-verify-jwt
```

The function validates the bearer token with Auth and confirms `is_admin()` itself.
It never signs links to partial/failed backups or public buckets. Signed links expire
after 60 seconds. Do not log signed URLs or archive contents. No browser uploads of
arbitrary SQL/backup files are accepted.

Copy `.env.backup.example` to `.env.backup.local` on the trusted operator machine.
Fill actual values, never `VITE_` variables. Supply the configuration inventory JSON:

```json
{
  "siteUrl": "https://YOUR_ACTUAL_SITE",
  "redirectUrls": ["https://YOUR_ACTUAL_SITE/**"],
  "requiredSecretNames": ["YOUR_ACTUAL_SECRET_NAME"]
}
```

These must reflect verified deployment settings, not the placeholders above. Keep
actual secret values in the owner's separate credential store.

During the approved maintenance window:

```powershell
node --env-file=.env.backup.local scripts/system-backup-worker.mjs worker
```

The page enables Create backup only while the configured worker heartbeat is fresh.
For a queued job that already exists, `worker --once` processes at most one job.
Stop with Ctrl+C; the worker stops advertising readiness. After a crash, history
remains visible. Request a new capture after re-establishing quiescence; partial
archives/work directories are never silently deleted or considered usable.

There is no automatic retention deletion, scheduled service installation, paid
project creation, or automatic production recovery in this initial implementation.
Choose those operational policies before turnover. Archive key loss makes encrypted
backups unrecoverable. Keys must be backed up separately from their archives.

## Restore rehearsal (a real restore into a separate project)

An admin selects a verified backup and requests restore; this changes only job
metadata. The operator must then provision a compatible isolated Supabase target
with no accounts or Storage objects. Disable outbound jobs/webhooks/SMTP and keep
the target inaccessible to students. Review `roles.sql`, extensions, and schema
compatibility before restoring. Supabase-managed schema ownership can require
project-owner/support intervention. Native dump/restore compatibility is not assumed.

Set the `ALTRAS_RESTORE_*` values for this separate target, then run:

```powershell
node --env-file=.env.backup.local scripts/system-backup-worker.mjs rehearse RESTORE_REQUEST_UUID --confirm TARGET_REF
```

The command refuses a production target. It authenticates/decrypts the entire archive
before extraction, validates paths/checksums, checks source/target PostgreSQL major
version, claims the restore request exclusively, and uses a single-transaction,
error-stopping database restore. It then restores actual Storage bytes and verifies
checksums, database record counts and schema version. Storage and database recovery
are not atomic together: a failed rehearsal target must remain isolated and is
reported failed, never ready. A clean target may need reprovisioning before retry.

After success, the request returns to Awaiting operator approval with a recorded
rehearsal note. Production remains unchanged. The operator must additionally test
login, roles/RLS, private answer keys, CMS publication, student results and downloads.
Record that manual verification before approving live recovery.

## Production recovery (project-owner controlled)

Production recovery is intentionally not executable by the admin page or rehearsal
command. After a successful isolated drill, the owner must:

1. Approve the exact source snapshot, target project and maintenance window. Explain
   that accepted writes after the snapshot will be lost.
2. Quiesce all writers, create a NEW verified safety backup, and retain independent
   copies of the current job/audit history. Do not discard unsynced device data.
3. Use the exact dump and Storage restoration procedure validated in the isolated
   environment, with Supabase support if managed-schema privileges require it.
   Do not blindly import `roles.sql` over Supabase-managed roles.
4. Restore/verify secret configuration and deploy the archived app and Edge version.
   Existing sessions may need reauthentication. Database restoration rolls the
   source job registry back as well; reconcile it against the independent safety
   backup and archived artifacts before reporting recovery completed.
5. Verify constraints, RLS/permissions, accounts, published lesson versions, attempts,
   scores/rewards and file checksums. Validate offline-draft reconciliation with
   existing revision checks; never force old device drafts over recovered records.
6. Resume access only after verification, and record the outcome in the operator's
   recovery record. If validation fails, keep access stopped and use the safety
   backup for recovery; do not merge conflicting learner histories.

This feature is not production-ready until a real isolated recovery drill passes.
Tests of encryption, authorization and UI cannot establish platform restore
compatibility. No hosted backup, restore or migration was executed during development.
