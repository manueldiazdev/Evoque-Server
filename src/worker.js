async function processNext(store, analyze) {
  const job = store.claim();
  if (!job) return false;

  let result;
  try {
    result = await analyze(job.entry);
  } catch (error) {
    // The analyzer supplies sanitized messages for recognized provider/input errors.
    // Other errors can include image paths, request details or credential material.
    const message = error?.code === 'ROUTINE_ANALYSIS_ERROR'
      ? error.message
      : 'Analysis could not be completed. Try again with a new entry.';
    store.fail(job, {retryable: error?.retryable === true, message});
    return true;
  }
  store.complete(job, result);
  return true;
}

export function startWorker({store, analyze, pollMs = 1_000}) {
  let timer;
  let inFlight;
  let stopped = false;

  function schedule(delay) {
    if (stopped || inFlight) return;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
    timer.unref();
  }

  function run() {
    let nextDelay = pollMs;
    inFlight = processNext(store, analyze)
      .then(processed => {
        if (processed) nextDelay = 0;
      })
      .catch(() => {
        // A storage error leaves a claimed job recoverable through its lease.
        console.error('Routine queue storage operation failed. The worker will retry.');
      })
      .finally(() => {
        inFlight = undefined;
        schedule(nextDelay);
      });
  }

  schedule(0);
  return {
    wake() {
      schedule(0);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
