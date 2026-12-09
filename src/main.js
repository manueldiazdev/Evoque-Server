import {createServer} from 'node:http';
import {analyzeRoutine} from './analyze.js';
import {createApp, sweepAbandonedPhotos} from './app.js';
import {dataDir} from './config.js';
import {openStore} from './store.js';
import {startWorker} from './worker.js';

async function start() {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535.');
  }
  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error('Set OPENAI_API_KEY in the server environment or its .env file before starting.');
  }
  process.umask(0o077);
  const store = openStore(dataDir);
  try {
    await sweepAbandonedPhotos(store, dataDir);
  } catch {
    console.error('Startup could not finish cleaning up abandoned photo uploads.');
  }
  let worker;
  const app = createApp({store, dataDir, wakeWorker: () => worker?.wake()});
  const server = createServer({requestTimeout: 60_000}, app);
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await Promise.all([
      new Promise(resolve => server.close(resolve)),
      worker?.stop(),
    ]);
    store.close();
  }
  server.once('error', error => {
    console.error('Evoque could not start the HTTP listener (%s).', error.code || 'unknown');
    process.exitCode = 1;
    void shutdown();
  });
  server.listen(port, host, () => {
    worker = startWorker({store, analyze: analyzeRoutine});
    console.log('Evoque routine server listening on %s:%s', host, port);
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

try {
  await start();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
