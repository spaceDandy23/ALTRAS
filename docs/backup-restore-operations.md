# Application backup operations

This is a direct encrypted application-data download and validation-preview flow. It does not use the previous worker, external archive project, native database dump, or Auth export. Restore is deliberately disabled in the admin UI; upload currently validates only and never writes application records or Storage files. The first rollout is additive: legacy backup UI/worker RPC permissions and existing records remain available for mixed-version compatibility.

## Pending deployment setup

The migration and Edge Function changes are local only until an authorized operator applies/deploys them. Do not run these commands until the linked target and change window are confirmed. The migration does not revoke legacy backup RPCs; keeping them during rollout avoids breaking the currently deployed legacy page while the new frontend is being deployed. Production logs previously showed `get_system_backups` calls, so the old UI was still active at that check. The database worker row currently reports `ready = false` with no heartbeat, and no local worker process was found. An external worker host cannot be inspected from this repository, so its process-level shutdown is not confirmed.

Use this rollout order after reviewing the linked project and all pending migrations:

1. Add the two custom Edge Function secrets from the local protected env file:

   ```powershell
   $backupKey = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
   @("ALTRAS_APPLICATION_BACKUP_KEY=$backupKey", "ALTRAS_ALLOWED_ORIGINS=https://altras.vercel.app") | Set-Content .env.application-backup.local
   Remove-Variable backupKey
   npx supabase secrets set --env-file .env.application-backup.local --project-ref YOUR_PROJECT_REF
   ```

   Store a protected copy of the generated key outside the repository before removing the local env file. Never put it in a `VITE_` variable.

2. Confirm the linked project and pending migrations. `db push` applies every local migration missing from the linked database, so stop if it lists anything beyond the reviewed migration set:

   ```powershell
   npx supabase link --project-ref YOUR_PROJECT_REF
   npx supabase migration list --linked
   npx supabase db push --linked --skip-vault --dry-run
   npx supabase db push --linked --skip-vault
   ```

   The dry-run must show only the reviewed `20261201015753_admin_application_backup_workflow` migration before running the final command.

3. Deploy the Edge Function with its explicit project and intentional JWT setting:

   ```powershell
   npx supabase functions deploy admin-backups --project-ref YOUR_PROJECT_REF --no-verify-jwt --use-api
   ```

4. Deploy the frontend that calls the function only after the migration and function are live. Confirm its `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` point to the same project.

The env file must contain only `ALTRAS_APPLICATION_BACKUP_KEY` and `ALTRAS_ALLOWED_ORIGINS`; Supabase supplies `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` to Edge Functions. The `.env.application-backup.local` filename is ignored by Git. Do not paste secret values into chat, source code, Vite variables, logs, or screenshots. The key must remain stable while any archive encrypted with it needs to be readable. Keep a protected key copy separate from the downloaded backups. `ALTRAS_ALLOWED_ORIGINS` is a comma-separated exact-origin allowlist, for example `https://altras.vercel.app`; add other production origins only when verified.

After the new frontend is deployed, verify its backup download and validation-only upload. Then confirm the old frontend is no longer generating legacy RPC traffic and confirm any worker host/scheduler is stopped. Retire legacy permissions in a separate, reviewed migration only after those checks; do not combine that retirement with this additive feature rollout.

## Safe verification sequence

1. Apply the migration and deploy the function to an approved non-production project first.
2. Sign in as an administrator and create a backup; confirm the browser downloads a `.altras` file.
3. Upload that same file and confirm validation returns categories and no data changes.
4. Verify a deliberately altered file is rejected.
5. Confirm a non-admin receives an authorization failure.
6. Confirm `application_backup_events` records only the operation, archive size, and numeric category counts.

No hosted migration, function deployment, backup, or restore was performed as part of the code change.

## Restore readiness gate

Do not enable restore until there is a tested flow for a recoverable pre-restore snapshot, enforced maintenance/write quiescence, staged writes with no-overwrite policy, required Auth dependency checks, Storage/database failure recovery, rollback/recovery evidence, and a successful isolated restore drill. The preview currently shows conflicts and missing identities and always reports that restore is unavailable.

The application-data file excludes Auth credentials, schema/RLS/infrastructure configuration, and unsynced student-device data. It is not a complete project disaster-recovery artifact.
