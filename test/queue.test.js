import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LEASE_MS, MAX_ATTEMPTS, openStore, RETRY_BASE_MS } from '../src/store.js';

function queueFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'evoque-queue-test-'));
  let store = openStore(dir);
  const owner = store.authenticate(store.pair());
  const { entry } = store.create(owner, {
    clientRequestId: 'test-queue-001', period: 'AM', capturedAt: '2026-12-09T16:15:00Z',
    products: [], notes: '', photos: [{ path: path.join(dir, 'fixture.jpg'), mimeType: 'image/jpeg' }],
    fingerprint: 'a'.repeat(64),
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get store() { return store; },
    restart() { store.close(); store = openStore(dir); },
    read() { return store.get(owner, entry.id); },
  };
}

test('a restarted worker reclaims expired work and fences stale writes', t => {
  const f = queueFixture(t);
  const now = Date.now();
  const first = f.store.claim(now);
  assert.equal(first.attempt, 1);
  f.restart();
  assert.equal(f.store.claim(now + LEASE_MS - 1), undefined);
  const second = f.store.claim(now + LEASE_MS + 1);
  assert.equal(second.attempt, 2);
  assert.equal(second.entry.id, first.entry.id);
  assert.notEqual(second.leaseToken, first.leaseToken);
  assert.equal(f.store.complete(first, { summary: 'late' }), false);
  assert.equal(f.store.fail(first, { retryable: false, message: 'late' }, now), false);
  assert.equal(f.store.complete(second, { summary: 'current result' }), true);
  assert.equal(f.read().analysis.summary, 'current result');
  assert.equal(f.store.claim(now + 3 * LEASE_MS), undefined);
});

test('transient errors wait before retry and terminal errors stay failed', t => {
  const f = queueFixture(t);
  const now = Date.now();
  const first = f.store.claim(now);
  assert.equal(f.store.fail(first, { retryable: true, message: 'Temporary failure' }, now), true);
  assert.equal(f.read().status, 'queued');
  assert.equal(f.store.claim(now + RETRY_BASE_MS - 1), undefined);
  const second = f.store.claim(now + RETRY_BASE_MS + 1);
  assert.equal(second.attempt, 2);
  assert.equal(f.store.fail(second, { retryable: false, message: 'Permanent failure' }, now), true);
  assert.equal(f.read().status, 'failed');
  assert.equal(f.store.claim(now + LEASE_MS * 2), undefined);
});

test('a worker crash on its final attempt reaches a terminal state', t => {
  const f = queueFixture(t);
  let now = Date.now();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    assert.equal(f.store.claim(now).attempt, attempt);
    now += LEASE_MS + 1;
  }
  f.restart();
  assert.equal(f.store.claim(now), undefined);
  assert.equal(f.read().status, 'failed');
  assert.ok(f.read().error);
});
