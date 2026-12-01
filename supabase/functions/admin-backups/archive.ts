export const backupTables = [
  'profiles', 'user_settings', 'lesson_progress', 'lesson_attempts', 'attempt_answers',
  'assessment_attempts', 'assessment_attempt_answers', 'assessment_questions', 'assessment_catalog',
  'lesson_definitions', 'lesson_activity_keys', 'lesson_catalog', 'researcher_users', 'admin_users',
  'student_activity_days', 'lesson_active_time_segments', 'math_word_list_entries', 'public_content_pages',
] as const;

const magic = new TextEncoder().encode('ALTRASAPP1');
const maxRowsPerTable = 100_000;
const primaryKey: Record<(typeof backupTables)[number], string[]> = {
  profiles: ['user_id'], user_settings: ['user_id'], lesson_progress: ['user_id', 'lesson_id'],
  lesson_attempts: ['id'], attempt_answers: ['id'], assessment_attempts: ['id'],
  assessment_attempt_answers: ['id'], assessment_questions: ['id'],
  assessment_catalog: ['assessment'], lesson_definitions: ['lesson_id', 'content_version'],
  lesson_activity_keys: ['lesson_id', 'content_version', 'activity_id'], lesson_catalog: ['lesson_id'],
  researcher_users: ['user_id'], admin_users: ['user_id'],
  student_activity_days: ['user_id', 'activity_day'], lesson_active_time_segments: ['segment_id'],
  math_word_list_entries: ['id'], public_content_pages: ['page_key'],
};

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export type ApplicationBackup = {
  format: 'altras-application-data';
  version: 1;
  createdAt: string;
  sourceProjectRef: string;
  schema: Record<(typeof backupTables)[number], string[]>;
  records: Record<(typeof backupTables)[number], Record<string, unknown>[]>;
  storageFiles: { bucket: 'public-content-assets'; path: string; contentType: string; bytes: string; sha256: string }[];
};

export function decodeBackupKey(value: string | undefined): Uint8Array {
  if (!value || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Configure a 32-byte base64 application backup key.');
  }
  const key = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  if (key.length !== 32) throw new Error('Configure a 32-byte base64 application backup key.');
  return key;
}

export async function encryptApplicationBackup(plaintext: Uint8Array, key: Uint8Array, cryptoApi: Crypto): Promise<Uint8Array> {
  if (key.length !== 32) throw new Error('Invalid backup encryption key.');
  const iv = cryptoApi.getRandomValues(new Uint8Array(12));
  const cryptoKey = await cryptoApi.subtle.importKey('raw', asArrayBuffer(key), 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(await cryptoApi.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: magic, tagLength: 128 }, cryptoKey, asArrayBuffer(plaintext)));
  const result = new Uint8Array(magic.length + iv.length + encrypted.length);
  result.set(magic, 0);
  result.set(iv, magic.length);
  result.set(encrypted, magic.length + iv.length);
  return result;
}

export async function decryptApplicationBackup(archive: Uint8Array, key: Uint8Array, cryptoApi: Crypto): Promise<Uint8Array> {
  if (key.length !== 32 || archive.length < magic.length + 12 + 16 ||
      !magic.every((byte, index) => archive[index] === byte)) throw new Error('Invalid ALTRAS backup archive.');
  const iv = archive.slice(magic.length, magic.length + 12);
  const ciphertext = archive.slice(magic.length + 12);
  const cryptoKey = await cryptoApi.subtle.importKey('raw', asArrayBuffer(key), 'AES-GCM', false, ['decrypt']);
  try {
    return new Uint8Array(await cryptoApi.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: magic, tagLength: 128 }, cryptoKey, asArrayBuffer(ciphertext)));
  } catch {
    throw new Error('Backup encryption check failed. Verify the file and key.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function validateApplicationBackup(value: unknown): ApplicationBackup {
  if (isRecord(value) && value.format === 'altras-application-data' && value.version !== 1) {
    throw new Error('This ALTRAS application-data backup version is not supported.');
  }
  if (!isRecord(value) || value.format !== 'altras-application-data' ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.sourceProjectRef !== 'string' || !/^[a-z0-9-]{3,64}$/.test(value.sourceProjectRef) ||
      !isRecord(value.schema) || !isRecord(value.records) || !Array.isArray(value.storageFiles)) {
    throw new Error('This is not a supported ALTRAS application-data backup.');
  }
  const recordsValue = value.records;
  const schemaValue = value.schema;
  if (!isRecord(recordsValue) || !isRecord(schemaValue)) {
    throw new Error('The backup is missing a supported data category or contains an unknown category.');
  }
  const recordKeys = Object.keys(recordsValue);
  const schemaKeys = Object.keys(schemaValue);
  if (recordKeys.length !== backupTables.length || schemaKeys.length !== backupTables.length ||
      backupTables.some((table) => !Array.isArray(recordsValue[table]) || !Array.isArray(schemaValue[table]))) {
    throw new Error('The backup is missing a supported data category or contains an unknown category.');
  }
  const records = recordsValue as ApplicationBackup['records'];
  const schema = schemaValue as ApplicationBackup['schema'];
  for (const table of backupTables) {
    const rows = records[table];
    const columns = schema[table];
    if (columns.length > 200 || columns.some((column) => typeof column !== 'string' || !/^[a-z][a-z0-9_]*$/.test(column)) ||
        new Set(columns).size !== columns.length || rows.length > maxRowsPerTable || rows.some((row) => !isRecord(row) ||
        Object.keys(row).some((key) => !columns.includes(key)))) {
      throw new Error(`Invalid record data in ${table}.`);
    }
    const keys = new Set<string>();
    for (const row of rows) {
      if (Object.keys(row).length !== columns.length || columns.some((column) => !Object.hasOwn(row, column))) {
        throw new Error(`Incomplete record data in ${table}.`);
      }
      const key = JSON.stringify(primaryKey[table].map((field) => row[field]));
      if (primaryKey[table].some((field) => row[field] === undefined || row[field] === null) || keys.has(key)) {
        throw new Error(`Missing or duplicate record key in ${table}.`);
      }
      keys.add(key);
    }
  }
  validateReferences(records);
  validateUniqueConstraints(records);
  const seen = new Set<string>();
  let totalStorageBytes = 0;
  for (const file of value.storageFiles) {
    const imageType = isRecord(file) && ['image/jpeg', 'image/png', 'image/webp'].includes(String(file.contentType));
    if (!isRecord(file) || file.bucket !== 'public-content-assets' || typeof file.path !== 'string' ||
        file.path.length > 1024 || file.path.startsWith('/') || file.path.split('/').some((part) => !part || part === '.' || part === '..') ||
        !imageType ||
        typeof file.bytes !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.bytes) ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || seen.has(file.path)) {
      throw new Error('Invalid Storage file inventory in the backup.');
    }
    const decodedLength = atob(file.bytes).length;
    if (decodedLength > 5 * 1024 * 1024) throw new Error('A Storage file exceeds the supported size limit.');
    totalStorageBytes += decodedLength;
    if (totalStorageBytes > 12 * 1024 * 1024) throw new Error('Storage files exceed the supported backup limit.');
    seen.add(file.path);
  }
  return value as unknown as ApplicationBackup;
}

function validateReferences(records: ApplicationBackup['records']) {
  const profiles = new Set(records.profiles.map((row) => row.user_id));
  const lessonKey = (lessonId: unknown, version: unknown) => JSON.stringify([lessonId, version]);
  const lessons = new Set(records.lesson_definitions.map((row) => lessonKey(row.lesson_id, row.content_version)));
  const lessonAttempts = new Map(records.lesson_attempts.map((row) => [row.id, row]));
  const assessmentAttempts = new Map(records.assessment_attempts.map((row) => [row.id, row]));
  const activityKeys = new Set(records.lesson_activity_keys.map((row) => JSON.stringify([row.lesson_id, row.content_version, row.activity_id])));
  const questions = new Map(records.assessment_questions.map((row) => [row.id, row]));
  for (const table of ['user_settings', 'lesson_progress', 'lesson_attempts', 'assessment_attempts', 'researcher_users', 'admin_users', 'student_activity_days'] as const) {
    for (const row of records[table]) if (!profiles.has(row.user_id)) throw new Error(`User reference in ${table} has no profile.`);
  }
  for (const row of records.lesson_attempts) {
    if (row.lesson_id !== undefined && row.content_version !== undefined && !lessons.has(lessonKey(row.lesson_id, row.content_version))) {
      throw new Error('Lesson attempt references a missing lesson version.');
    }
  }
  for (const row of records.lesson_activity_keys) if (!lessons.has(lessonKey(row.lesson_id, row.content_version))) throw new Error('Lesson answer key references a missing lesson version.');
  for (const row of records.lesson_catalog) {
    if (row.published_version !== null && row.published_version !== undefined &&
        !lessons.has(lessonKey(row.lesson_id, row.published_version))) throw new Error('Published lesson references a missing lesson version.');
  }
  for (const row of records.attempt_answers) {
    const attempt = lessonAttempts.get(row.attempt_id);
    if (!attempt) throw new Error('Activity answer references a missing lesson attempt.');
    if (attempt.lesson_id !== undefined && attempt.content_version !== undefined && row.activity_id !== undefined &&
        !activityKeys.has(JSON.stringify([attempt.lesson_id, attempt.content_version, row.activity_id]))) {
      throw new Error('Activity answer references a missing activity in its lesson version.');
    }
  }
  for (const row of records.assessment_attempts) {
    if (row.lesson_attempt_id) {
      const lessonAttempt = lessonAttempts.get(row.lesson_attempt_id);
      if (!lessonAttempt) throw new Error('Assessment attempt references a missing lesson attempt.');
      if ((row.user_id !== undefined && lessonAttempt.user_id !== row.user_id) ||
          (row.lesson_id !== undefined && lessonAttempt.lesson_id !== undefined && lessonAttempt.lesson_id !== row.lesson_id)) {
        throw new Error('Assessment attempt references a different user or lesson.');
      }
    }
  }
  for (const row of records.assessment_questions) {
    if (row.lesson_id !== undefined && row.content_version !== undefined && !lessons.has(lessonKey(row.lesson_id, row.content_version))) {
      throw new Error('Assessment question references a missing lesson version.');
    }
  }
  for (const row of records.assessment_attempt_answers) {
    const attempt = assessmentAttempts.get(row.attempt_id);
    if (!attempt) throw new Error('Assessment answer references a missing assessment attempt.');
    const question = questions.get(row.question_id);
    if (!question) throw new Error('Assessment answer references a missing question.');
    if ((attempt.assessment !== undefined && question.assessment !== undefined && attempt.assessment !== question.assessment) ||
        (attempt.lesson_id !== undefined && question.lesson_id !== undefined && attempt.lesson_id !== question.lesson_id) ||
        (attempt.content_version !== undefined && question.content_version !== undefined && attempt.content_version !== question.content_version)) {
      throw new Error('Assessment answer references a question from another assessment version.');
    }
  }
  for (const row of records.lesson_active_time_segments) {
    const attempt = lessonAttempts.get(row.attempt_id);
    if (!attempt || attempt.user_id !== row.user_id) throw new Error('Active-time segment references a missing or different-user lesson attempt.');
  }
  for (const row of records.student_activity_days) {
    const attempt = lessonAttempts.get(row.qualifying_attempt_id);
    if (!attempt || attempt.user_id !== row.user_id) throw new Error('Activity day references a missing or different-user lesson attempt.');
  }
}

function validateUniqueConstraints(records: ApplicationBackup['records']) {
  const uniqueKeys: Partial<Record<(typeof backupTables)[number], string[][]>> = {
    attempt_answers: [['attempt_id', 'activity_id']],
    assessment_attempts: [['lesson_attempt_id', 'assessment']],
    assessment_attempt_answers: [['attempt_id', 'question_id']],
    assessment_questions: [['lesson_id', 'assessment', 'content_version', 'display_order']],
  };
  for (const table of Object.keys(uniqueKeys) as (keyof typeof uniqueKeys)[]) {
    for (const fields of uniqueKeys[table] ?? []) {
      const seen = new Set<string>();
      for (const row of records[table]) {
        const values = fields.map((field) => row[field]);
        if (values.some((value) => value === undefined || value === null)) continue;
        const key = JSON.stringify(values);
        if (seen.has(key)) throw new Error(`Duplicate unique record in ${table}.`);
        seen.add(key);
      }
    }
  }
}

export function missingAuthDependencies(backup: ApplicationBackup, authUserIds: ReadonlySet<string>): string[] {
  return backup.records.profiles.map((profile) => String(profile.user_id)).filter((id) => !authUserIds.has(id));
}

export function summarizeApplicationBackup(value: ApplicationBackup) {
  const categories = {
    accounts: value.records.profiles.length,
    lessons: value.records.lesson_catalog.length,
    lessonVersions: value.records.lesson_definitions.length,
    assessments: value.records.assessment_questions.length + value.records.assessment_catalog.length,
    learning: value.records.lesson_attempts.length + value.records.assessment_attempts.length +
      value.records.attempt_answers.length + value.records.assessment_attempt_answers.length,
    researcherContent: value.records.math_word_list_entries.length + value.records.public_content_pages.length,
  };
  return { categories, storageFiles: value.storageFiles.length, excludedAuthCredentials: true };
}

export async function verifyStorageChecksums(backup: ApplicationBackup, cryptoApi: Crypto) {
  for (const file of backup.storageFiles) {
    const binary = atob(file.bytes);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const signatureMatches = file.contentType === 'image/png'
      ? bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)
      : file.contentType === 'image/jpeg'
        ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP';
    if (!signatureMatches) throw new Error('A Storage file does not match its declared image type.');
    const digest = new Uint8Array(await cryptoApi.subtle.digest('SHA-256', asArrayBuffer(bytes)));
    const actual = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (actual !== file.sha256) throw new Error('A Storage file failed its integrity check.');
  }
}

export async function compareBackupKeys(backup: ApplicationBackup, current: ApplicationBackup) {
  const conflicts: Record<string, number> = {};
  for (const table of backupTables) {
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(primaryKey[table].map((field) => row[field]));
    const currentKeys = new Set(current.records[table].map(keyOf));
    const count = backup.records[table].filter((row) => currentKeys.has(keyOf(row))).length;
    if (count) conflicts[table] = count;
  }
  return conflicts;
}
