import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {sweepAbandonedPhotos} from '../src/app.js';
import {openStore} from '../src/store.js';

test('restart cleans only unreferenced photos from an exited uploader', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'evoque-recovery-'));
  const store = openStore(dataDir);
  t.after(async () => {
    store.close();
    await rm(dataDir, {recursive: true, force: true});
  });

  const child = spawnSync(process.execPath, ['-e', ''], {stdio: 'ignore'});
  assert.equal(child.status, 0);
  const nameFor = pid => 'p' + pid + '-' + randomUUID() + '.jpg';
  const live = nameFor(process.pid);
  const committed = nameFor(child.pid);
  const abandoned = nameFor(child.pid);
  const unrelated = 'outside-photo.jpg';
  const folder = path.join(dataDir, 'photos');
  await mkdir(folder);
  for (const name of [live, committed, abandoned, unrelated]) {
    await writeFile(path.join(folder, name), '');
  }

  store.create(store.authenticate(store.pair()), {
    clientRequestId: 'recovery-committed',
    period: 'AM',
    capturedAt: new Date().toISOString(),
    products: [],
    photos: [{path: path.join(folder, committed), mimeType: 'image/jpeg'}],
    fingerprint: 'fingerprint',
  });
  await sweepAbandonedPhotos(store, dataDir);
  assert.deepEqual((await readdir(folder)).sort(), [committed, live, unrelated].sort());
});
