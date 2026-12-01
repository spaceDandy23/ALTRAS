import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, stat, rm, appendFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const magic = Buffer.from('ALTRAS01');
export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export function validateManifest(value) {
  if (!value || value.format !== 1 || !Array.isArray(value.files) || !value.files.length ||
      typeof value.sourceRef !== 'string' || typeof value.appRevision !== 'string' ||
      typeof value.schemaVersion !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      !Array.isArray(value.buckets) || !Array.isArray(value.objects)) throw new Error('Unsupported or incomplete backup manifest.');
  const names = new Set();
  for (const file of value.files) {
    if (!file || typeof file.name !== 'string' || !/^[A-Za-z0-9_/-]+(?:\.[A-Za-z0-9]+)?$/.test(file.name) ||
        file.name.startsWith('/') || file.name.includes('..') || names.has(file.name) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Invalid backup file inventory.');
    names.add(file.name);
  }
  return value;
}
export async function encryptBundle(destination, key, manifest, files) {
  validateManifest(manifest);
  if (key.length !== 32) throw new Error('Encryption requires a 32-byte key.');
  if (files.length !== manifest.files.length || files.some((file, i) => file.name !== manifest.files[i].name)) throw new Error('Archive inventory mismatch.');
  const json = Buffer.from(JSON.stringify(manifest));
  if (json.length > 16 * 1024 * 1024) throw new Error('Backup manifest is too large.');
  const size = Buffer.alloc(4); size.writeUInt32BE(json.length);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(magic);
  const output = await open(destination, 'wx', 0o600);
  try { await output.write(Buffer.concat([magic, iv])); } finally { await output.close(); }
  async function* plaintext() {
    yield size; yield json;
    for (const file of files) yield* createReadStream(file.path);
  }
  await pipeline(Readable.from(plaintext()), cipher, createWriteStream(destination, { flags: 'a', mode: 0o600 }));
  await appendFile(destination, cipher.getAuthTag());
}
export async function unpackBundle(archive, key, destination) {
  if (key.length !== 32) throw new Error('Encryption requires a 32-byte key.');
  const target = resolve(destination);
  await mkdir(target, { mode: 0o700 }); // Refuse existing directories; never overwrite operator files.
  try {
    const file = await open(archive, 'r');
    const { size } = await file.stat();
    const header = Buffer.alloc(20), tag = Buffer.alloc(16);
    try { await file.read(header, 0, 20, 0); await file.read(tag, 0, 16, size - 16); }
    finally { await file.close(); }
    if (size < 40 || !header.subarray(0, 8).equals(magic)) throw new Error('Invalid encrypted backup.');
    const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(8));
    decipher.setAAD(magic); decipher.setAuthTag(tag);
    const payload = join(target, '_payload');
    await pipeline(createReadStream(archive, { start: 20, end: size - 17 }), decipher, createWriteStream(payload, { flags: 'wx', mode: 0o600 }));
    // Authenticate the entire archive before creating any recovered files.
    const handle = await open(payload, 'r');
    let manifest;
    try {
      const length = Buffer.alloc(4); await handle.read(length, 0, 4, 0);
      const bytes = length.readUInt32BE();
      if (!bytes || bytes > 16 * 1024 * 1024) throw new Error('Invalid backup manifest size.');
      const data = Buffer.alloc(bytes); const read = await handle.read(data, 0, bytes, 4);
      if (read.bytesRead !== bytes) throw new Error('Truncated backup manifest.');
      manifest = validateManifest(JSON.parse(data.toString('utf8')));
      let position = 4 + bytes;
      const payloadSize = (await stat(payload)).size;
      for (const entry of manifest.files) {
        if (entry.size > payloadSize - position) throw new Error('Truncated backup file.');
        const output = join(target, entry.name);
        await mkdir(dirname(output), { recursive: true, mode: 0o700 });
        if (entry.size === 0) { const empty = await open(output, 'wx', 0o600); await empty.close(); }
        else await pipeline(createReadStream(payload, { start: position, end: position + entry.size - 1 }), createWriteStream(output, { flags: 'wx', mode: 0o600 }));
        if (await sha256File(output) !== entry.sha256) throw new Error('Backup checksum mismatch.');
        position += entry.size;
      }
      if (position !== payloadSize) throw new Error('Unexpected data after backup inventory.');
    } finally { await handle.close(); }
    await rm(payload);
    return manifest;
  } catch (error) {
    // target was created exclusively above and contains only this operation's files.
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
