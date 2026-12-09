import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';
import { startWorker } from '../src/worker.js';

const periodData = {
  clientRequestId: 'test-morning-001',
  period: 'AM',
  capturedAt: '2026-12-09T08:15:00-08:00',
  products: JSON.stringify([{ name: 'Daily lotion', ingredients: 'Water, glycerin' }]),
  notes: 'Morning routine',
};

function photoForm(photos, fields = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ ...periodData, ...fields })) {
    form.set(name, value);
  }
  for (const photo of photos) form.append('photos', photo, 'face.png');
  return form;
}

// Use Node's HTTP parser on both ends without opening a port in the test runner.
function connectInProcess(server) {
  const outbound = new PassThrough();
  const inbound = new PassThrough();
  server.emit('connection', Duplex.from({ readable: outbound, writable: inbound }));
  return Duplex.from({ readable: inbound, writable: outbound });
}

async function send(server, method, pathname, token, form) {
  const headers = { Connection: 'close' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (form) {
    const encoded = new Response(form);
    body = Buffer.from(await encoded.arrayBuffer());
    headers['Content-Type'] = encoded.headers.get('Content-Type');
    headers['Content-Length'] = body.length;
  }
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      host: 'localhost', path: pathname, method, headers,
      createConnection: () => connectInProcess(server),
    }, resolve);
    request.on('error', reject);
    request.end(body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  return { status: response.statusCode, json: JSON.parse(text) };
}

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'evoque-test-'));
  const store = openStore(dataDir);
  let worker;
  const server = http.createServer(createApp({ store, dataDir, wakeWorker: () => worker?.wake() }));
  const token = store.pair();
  const image = await sharp({
    create: { width: 12, height: 10, channels: 3, background: '#777777' },
  }).png().toBuffer();
  t.after(async () => {
    await worker?.stop();
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    store, dataDir, token, photo: new Blob([image], { type: 'image/png' }),
    request: (method, url, key, form) => send(server, method, url, key, form),
    start: analyze => { worker = startWorker({ store, analyze }); worker.wake(); },
  };
}

test('separate AM and PM jobs use their own photos and products and persist results', async t => {
  const f = await fixture(t);
  const morning = await f.request('POST', '/api/routines', f.token, photoForm([f.photo, f.photo]));
  const evening = await f.request('POST', '/api/routines', f.token, photoForm([f.photo], {
    clientRequestId: 'test-evening-001', period: 'PM',
    capturedAt: '2026-12-09T20:15:00-08:00', products: '[]', notes: '',
  }));
  assert.equal(morning.status, 202);
  assert.equal(evening.status, 202);
  assert.notEqual(morning.json.id, evening.json.id);
  assert.equal(morning.json.status, 'queued');

  const seen = new Map();
  f.start(async entry => {
    const images = [];
    for (const photo of entry.photos) {
      const image = await sharp(await readFile(photo.path)).metadata();
      images.push({ type: photo.mimeType, format: image.format });
    }
    seen.set(entry.id, { images, products: entry.products, period: entry.period });
    return {
      summary: entry.period + ' test', observations: [], products: [],
      recommendation: { action: 'keep', target: 'Routine', rationale: 'Fixture result' },
      limitations: [],
    };
  });
  const ids = [morning.json.id, evening.json.id];
  const deadline = Date.now() + 5000;
  let details;
  do {
    details = await Promise.all(ids.map(id => f.request('GET', '/api/routines/' + id, f.token)));
    if (details.every(r => r.json.status === 'completed')) break;
    await delay(10);
  } while (Date.now() < deadline);
  const jpeg = { type: 'image/jpeg', format: 'jpeg' };
  assert.deepEqual(seen.get(ids[0]), {
    period: 'AM', products: JSON.parse(periodData.products), images: [jpeg, jpeg],
  });
  assert.deepEqual(seen.get(ids[1]), { period: 'PM', products: [], images: [jpeg] });
  for (const { status, json } of details) {
    assert.equal(status, 200);
    assert.equal(json.status, 'completed');
    assert.equal(json.analysis.summary, json.period + ' test');
    assert.ok(!JSON.stringify(json).includes(f.dataDir));
  }
  const reopened = openStore(f.dataDir);
  try {
    const owner = reopened.authenticate(f.token);
    assert.deepEqual(reopened.get(owner, morning.json.id).analysis, details[0].json.analysis);
  } finally {
    reopened.close();
  }
});

test('same request replays once and rejects changes without leaving photos behind', async t => {
  const f = await fixture(t);
  const sendForm = (fields, photos = [f.photo]) =>
    f.request('POST', '/api/routines', f.token, photoForm(photos, fields));
  const original = await sendForm({});
  assert.equal(original.status, 202);
  const photoDir = path.join(f.dataDir, 'photos');
  const originalFiles = await readdir(photoDir);
  assert.equal(originalFiles.length, 1);
  const replay = await sendForm({});
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, original.json.id);
  assert.equal((await sendForm({ period: 'PM' })).status, 409);
  const differentImage = await sharp(Buffer.from(await f.photo.arrayBuffer())).negate().png().toBuffer();
  assert.equal((await sendForm({}, [new Blob([differentImage], { type: 'image/png' })])).status, 409);
  assert.deepEqual(await readdir(photoDir), originalFiles);
  const list = await f.request('GET', '/api/routines', f.token);
  assert.deepEqual(list.json.entries.map(e => e.id), [original.json.id]);
});

test('only the paired diary can submit and read its entries', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('GET', '/api/routines')).status, 401);
  assert.equal((await f.request('POST', '/api/routines', 'invalid', photoForm([f.photo]))).status, 401);
  const own = await f.request('POST', '/api/routines', f.token, photoForm([f.photo]));
  assert.equal(own.status, 202);
  const other = f.store.pair();
  assert.deepEqual((await f.request('GET', '/api/routines', other)).json.entries, []);
  assert.equal((await f.request('GET', '/api/routines/' + own.json.id, other)).status, 404);
  const independent = await f.request('POST', '/api/routines', other, photoForm([f.photo]));
  assert.equal(independent.status, 202);
  assert.notEqual(independent.json.id, own.json.id);
});

test('invalid metadata and a corrupt later photo leave no routine or private files', async t => {
  const f = await fixture(t);
  const broken = new Blob(['broken image'], { type: 'image/png' });
  for (const form of [
    photoForm([f.photo], { products: '{' }), photoForm([f.photo], { period: 'night' }),
    photoForm([]), photoForm([f.photo, broken]), photoForm(Array(4).fill(f.photo)),
  ]) {
    const res = await f.request('POST', '/api/routines', f.token, form);
    assert.ok(res.status >= 400 && res.status < 500, 'Unexpected status ' + res.status);
    assert.equal(typeof res.json.error, 'string');
  }
  assert.deepEqual((await f.request('GET', '/api/routines', f.token)).json.entries, []);
  const files = await readdir(path.join(f.dataDir, 'photos')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.deepEqual(files, []);
});
