import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {closeSync, mkdirSync, openSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 120_000;
export const RETRY_BASE_MS = 2_000;

function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
}

function publicEntry(row) {
  return {
    id: row.id,
    period: row.period,
    capturedAt: row.captured_at,
    products: JSON.parse(row.products_json),
    notes: row.notes,
    status: row.status,
    analysis: row.analysis_json === null ? null : JSON.parse(row.analysis_json),
    error: row.error,
  };
}

export function openStore(dataDir) {
  mkdirSync(dataDir, {recursive: true, mode: 0o700});
  const photosDir = resolve(dataDir, 'photos');
  const databasePath = join(dataDir, 'evoque.sqlite');
  closeSync(openSync(databasePath, 'a', 0o600));
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS diaries (
      id TEXT PRIMARY KEY NOT NULL,
      token_hash TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY NOT NULL,
      owner_id TEXT NOT NULL REFERENCES diaries(id),
      client_request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      period TEXT NOT NULL CHECK (period IN ('AM', 'PM')),
      captured_at TEXT NOT NULL,
      products_json TEXT NOT NULL,
      photos_json TEXT NOT NULL,
      notes TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER,
      lease_token TEXT,
      analysis_json TEXT,
      error TEXT,
      UNIQUE (owner_id, client_request_id)
    );
    CREATE INDEX IF NOT EXISTS routines_owner ON routines(owner_id);
    CREATE INDEX IF NOT EXISTS routines_queue ON routines(status, available_at);
    CREATE INDEX IF NOT EXISTS routines_leases ON routines(status, lease_until);
  `);

  const newDiary = db.prepare('INSERT INTO diaries (id, token_hash) VALUES (?, ?)');
  const ownerByHash = db.prepare('SELECT id FROM diaries WHERE token_hash = ?');
  const insertEntry = db.prepare(`
    INSERT INTO routines
      (id, owner_id, client_request_id, fingerprint, period, captured_at, products_json, photos_json, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner_id, client_request_id) DO NOTHING RETURNING *
  `);
  const entryByRequest = db.prepare('SELECT * FROM routines WHERE owner_id = ? AND client_request_id = ?');
  const entryById = db.prepare('SELECT * FROM routines WHERE owner_id = ? AND id = ?');
  const recentEntries = db.prepare('SELECT * FROM routines WHERE owner_id = ? ORDER BY rowid DESC LIMIT 50');
  const referencedPhotos = db.prepare(`
    SELECT json_extract(photo.value, '$.path') AS path
    FROM routines, json_each(routines.photos_json) AS photo
  `);

  // An interrupted final attempt has no worker left to mark the entry failed.
  const expireFinalLeases = db.prepare(`
    UPDATE routines SET status = 'failed', lease_token = NULL, lease_until = NULL,
      error = 'Analysis was interrupted repeatedly. Submit a new entry to try again.'
    WHERE status = 'processing' AND lease_until <= ? AND attempts >= ?
  `);
  const takeJob = db.prepare(`
    UPDATE routines
    SET status = 'processing', attempts = attempts + 1, lease_token = ?, lease_until = ?
    WHERE id = (
      SELECT id FROM routines WHERE attempts < ? AND (
        (status = 'queued' AND available_at <= ?) OR
        (status = 'processing' AND lease_until <= ?)
      ) ORDER BY rowid LIMIT 1
    ) RETURNING *
  `);
  // Conditional writes prevent a slow worker from overwriting a newer attempt.
  const finishJob = db.prepare(`
    UPDATE routines SET status = 'completed', analysis_json = ?, lease_token = NULL, lease_until = NULL
    WHERE id = ? AND status = 'processing' AND lease_token = ?
  `);
  const failJob = db.prepare(`
    UPDATE routines SET status = ?, available_at = ?, error = ?, lease_token = NULL, lease_until = NULL
    WHERE id = ? AND status = 'processing' AND lease_token = ?
  `);

  return {
    pair() {
      const token = 'evq_' + randomBytes(32).toString('base64url');
      newDiary.run(randomUUID(), tokenDigest(token));
      return token;
    },
    authenticate(token) {
      if (typeof token !== 'string' || !/^evq_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
      return ownerByHash.get(tokenDigest(token))?.id;
    },
    create(ownerId, input) {
      const photos = input.photos.map(photo => ({
        ...photo,
        path: dirname(photo.path) === photosDir ? basename(photo.path) : photo.path,
      }));
      const row = insertEntry.get(
        randomUUID(), ownerId, input.clientRequestId, input.fingerprint, input.period,
        input.capturedAt, JSON.stringify(input.products), JSON.stringify(photos), input.notes ?? '',
      );
      if (row) return {entry: publicEntry(row), created: true};

      const existing = entryByRequest.get(ownerId, input.clientRequestId);
      if (existing.fingerprint !== input.fingerprint) {
        const error = new Error('This request ID already belongs to a different routine.');
        error.code = 'IDEMPOTENCY_CONFLICT';
        throw error;
      }
      return {entry: publicEntry(existing), created: false};
    },
    get(ownerId, id) {
      const row = entryById.get(ownerId, id);
      return row && publicEntry(row);
    },
    list(ownerId) {
      return recentEntries.all(ownerId).map(publicEntry);
    },
    photoPaths() {
      return new Set(referencedPhotos.all().map(photo => resolve(photosDir, photo.path)));
    },
    claim(now = Date.now()) {
      expireFinalLeases.run(now, MAX_ATTEMPTS);
      const leaseToken = randomUUID();
      const row = takeJob.get(leaseToken, now + LEASE_MS, MAX_ATTEMPTS, now, now);
      if (!row) return undefined;
      const photos = JSON.parse(row.photos_json).map(photo => ({
        ...photo, path: resolve(photosDir, photo.path),
      }));
      return {
        entry: {...publicEntry(row), photos},
        attempt: row.attempts,
        leaseToken,
      };
    },
    complete(job, analysis) {
      return finishJob.run(JSON.stringify(analysis), job.entry.id, job.leaseToken).changes === 1;
    },
    fail(job, {retryable, message}, now = Date.now()) {
      const retry = retryable && job.attempt < MAX_ATTEMPTS;
      const availableAt = retry ? now + RETRY_BASE_MS * 2 ** (job.attempt - 1) : 0;
      return failJob.run(
        retry ? 'queued' : 'failed', availableAt, retry ? null : message, job.entry.id, job.leaseToken,
      ).changes === 1;
    },
    close() {
      db.close();
    },
  };
}
