import { createBackupDownloadHandler } from './handler.ts';
Deno.serve(createBackupDownloadHandler((name) => Deno.env.get(name)));
