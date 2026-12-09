import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readdir, rm} from 'node:fs/promises';
import path from 'node:path';
import busboy from 'busboy';
import express from 'express';
import sharp from 'sharp';

const MiB = 1024 * 1024;
const maxPhotoBytes = 8 * MiB;
const fieldNames = new Set(['clientRequestId', 'period', 'capturedAt', 'products', 'notes']);
const formats = new Map([['image/jpeg', 'jpeg'], ['image/png', 'png'], ['image/webp', 'webp']]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseMultipart(headers, body) {
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = busboy({
        headers,
        limits: {files: 3, fileSize: maxPhotoBytes + 1, fields: 5, fieldSize: 256 * 1024, parts: 9},
      });
    } catch {
      reject(new HttpError(400, 'Invalid multipart boundary.'));
      return;
    }

    const fields = Object.create(null);
    const photos = [];
    const invalid = () => reject(new HttpError(400, 'Invalid multipart submission.'));
    parser.on('field', (name, value, info) => {
      if (!fieldNames.has(name) || Object.hasOwn(fields, name) || info.valueTruncated) {
        invalid();
        return;
      }
      fields[name] = value;
    });
    parser.on('file', (name, stream, {mimeType}) => {
      stream.on('error', invalid);
      if (name !== 'photos' || !formats.has(mimeType)) {
        reject(new HttpError(400, 'Upload JPEG, PNG or WebP images in the photos field.'));
        stream.resume();
        return;
      }
      const chunks = [];
      const photo = {mimeType, bytes: null};
      photos.push(photo);
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('limit', () => reject(new HttpError(413, 'Each photo must be 8 MiB or smaller.')));
      stream.on('end', () => {
        photo.bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      });
    });
    parser.on('filesLimit', () => reject(new HttpError(400, 'Choose up to three photos.')));
    parser.on('fieldsLimit', invalid);
    parser.on('partsLimit', invalid);
    parser.on('error', invalid);
    parser.on('close', () => resolve({fields, photos}));
    parser.end(body);
  });
}

function normalizeTimestamp(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const epoch = Date.parse(value);
  if (!match || !Number.isFinite(epoch) ||
      new Date(match[1] + 'T00:00:00Z').toISOString().slice(0, 10) !== match[1]) {
    throw new HttpError(400, 'capturedAt must be a valid ISO timestamp including its time zone.');
  }
  return new Date(epoch).toISOString();
}

function parseProducts(json) {
  let items;
  try {
    items = JSON.parse(json);
  } catch {
    throw new HttpError(400, 'products must be a JSON array.');
  }
  if (!Array.isArray(items) || items.length > 20) {
    throw new HttpError(400, 'Provide up to 20 products in usage order.');
  }
  return items.map(item => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' ||
        Object.keys(item).some(key => key !== 'name' && key !== 'ingredients')) {
      throw new HttpError(400, 'Each product requires a name and may include label ingredients.');
    }
    const name = item.name.trim();
    if (!name || name.length > 150) {
      throw new HttpError(400, 'Product names must contain 1 to 150 characters.');
    }
    if (item.ingredients !== undefined &&
        (typeof item.ingredients !== 'string' || item.ingredients.length > 3000)) {
      throw new HttpError(400, 'Ingredient labels must be text of up to 3000 characters per product.');
    }
    const ingredients = item.ingredients?.trim();
    return ingredients ? {name, ingredients} : {name};
  });
}

function normalizeEntry(fields, photos) {
  if (!/^[A-Za-z0-9._-]{8,100}$/.test(fields.clientRequestId ?? '')) {
    throw new HttpError(400, 'Provide a clientRequestId of 8 to 100 letters, numbers, dots, underscores or hyphens.');
  }
  if (fields.period !== 'AM' && fields.period !== 'PM') {
    throw new HttpError(400, 'Choose AM or PM.');
  }
  if (photos.length === 0 || photos.some(photo => !photo.bytes?.length)) {
    throw new HttpError(400, 'Choose one to three nonempty face photos.');
  }
  if ((fields.notes?.length ?? 0) > 2000) {
    throw new HttpError(400, 'Notes must be 2000 characters or fewer.');
  }
  return {
    clientRequestId: fields.clientRequestId,
    period: fields.period,
    capturedAt: normalizeTimestamp(fields.capturedAt),
    products: parseProducts(fields.products),
    notes: fields.notes?.trim() ?? '',
  };
}

async function normalizePhoto({bytes, mimeType}) {
  try {
    const image = sharp(bytes, {limitInputPixels: 50_000_000, failOn: 'warning'});
    const {format, pages} = await image.metadata();
    if (format !== formats.get(mimeType) || (pages ?? 1) > 1) {
      throw new Error('Unsupported image');
    }
    return await image.rotate().resize({width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true})
      .flatten({background: '#fff'}).jpeg({quality: 85}).toBuffer();
  } catch {
    throw new HttpError(400, 'A photo could not be decoded. Choose a still JPEG, PNG or WebP image up to 50 megapixels.');
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function uploaderExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

// A stopped uploader can leave a file between creation and its SQLite commit.
// On this single host, only an exited process can no longer commit its files.
export async function sweepAbandonedPhotos(store, dataDir) {
  const directory = path.resolve(dataDir, 'photos');
  let entries;
  try {
    entries = await readdir(directory, {withFileTypes: true});
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const exited = new Map();
  const candidates = [];
  for (const entry of entries) {
    const match = /^p([1-9]\d{0,9})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jpg$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const pid = Number(match[1]);
    if (!exited.has(pid)) exited.set(pid, uploaderExited(pid));
    if (exited.get(pid)) candidates.push(entry.name);
  }
  if (!candidates.length) return;
  // Read references after establishing that each candidate's writer has exited.
  const referenced = new Set(Array.from(store.photoPaths(), filename => path.basename(filename)));
  for (const name of candidates) {
    if (!referenced.has(name)) await rm(path.join(directory, name), {force: true});
  }
}

export function createApp({store, dataDir, wakeWorker}) {
  const app = express();
  app.disable('x-powered-by');
  const photosDir = path.resolve(dataDir, 'photos');
  // Bound raw multipart memory and concurrent image decodes, including chunked requests.
  const rawUpload = express.raw({type: 'multipart/form-data', limit: 25 * MiB, inflate: false});
  let activeUploads = 0;

  app.get('/healthz', (_req, res) => res.json({ok: true}));
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const bearer = /^Bearer ([A-Za-z0-9._~-]{1,512})$/i.exec(req.get('authorization') ?? '');
    const ownerId = bearer ? store.authenticate(bearer[1]) : null;
    if (ownerId == null) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({error: 'A valid diary pairing token is required.'});
      return;
    }
    res.locals.ownerId = ownerId;
    next();
  });

  app.post('/api/routines', async (req, res) => {
    if (!req.is('multipart/form-data')) throw new HttpError(415, 'Send multipart/form-data.');
    if (activeUploads >= 2) {
      res.set('Retry-After', '2');
      throw new HttpError(503, 'Uploads are busy. Retry shortly.');
    }
    activeUploads++;
    const provisionalPaths = [];
    let result;
    try {
      await new Promise((resolve, reject) => rawUpload(req, res, error => error ? reject(error) : resolve()));
      const {fields, photos} = await parseMultipart(req.headers, req.body);
      const entry = normalizeEntry(fields, photos);
      const fingerprint = digest(JSON.stringify([entry, photos.map(photo => digest(photo.bytes))]));
      await mkdir(photosDir, {recursive: true, mode: 0o700});
      const storedPhotos = [];
      for (const photo of photos) {
        const jpeg = await normalizePhoto(photo);
        const filename = path.join(photosDir, 'p' + process.pid + '-' + randomUUID() + '.jpg');
        const handle = await open(filename, 'wx', 0o600);
        provisionalPaths.push(filename);
        try {
          await handle.writeFile(jpeg);
        } finally {
          await handle.close();
        }
        storedPhotos.push({path: filename, mimeType: 'image/jpeg'});
      }
      result = store.create(res.locals.ownerId, {...entry, fingerprint, photos: storedPhotos});
      if (result.created) {
        provisionalPaths.length = 0; // The committed diary entry now owns these files.
        wakeWorker();
      }
    } finally {
      const cleanups = await Promise.allSettled(provisionalPaths.map(file => rm(file, {force: true})));
      if (cleanups.some(outcome => outcome.status === 'rejected')) {
        console.error('Unable to clean up a temporary diary photo.');
      }
      activeUploads--;
    }
    res.status(result.created ? 202 : 200).json(result.entry);
  });

  app.get('/api/routines', (_req, res) => {
    res.json({entries: store.list(res.locals.ownerId)});
  });
  app.get('/api/routines/:id', (req, res) => {
    const entry = store.get(res.locals.ownerId, req.params.id);
    if (!entry) throw new HttpError(404, 'Routine not found.');
    res.json(entry);
  });
  app.use((_req, res) => res.status(404).json({error: 'Route not found.'}));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return res.status(error.status).json({error: error.message});
    if (error.code === 'IDEMPOTENCY_CONFLICT') {
      return res.status(409).json({error: 'This request ID already belongs to a different submission.'});
    }
    if (error.type === 'entity.too.large') return res.status(413).json({error: 'Upload exceeds 25 MiB.'});
    if (error.type === 'encoding.unsupported') return res.status(415).json({error: 'Unsupported upload encoding.'});
    if (error.status === 400) return res.status(400).json({error: 'Invalid request.'});
    res.status(500).json({error: 'Unable to process the diary request.'});
  });
  return app;
}
