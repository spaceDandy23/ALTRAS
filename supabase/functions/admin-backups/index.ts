import { createApplicationBackupHandler } from './handler.ts';
Deno.serve(createApplicationBackupHandler((name) => Deno.env.get(name)));
