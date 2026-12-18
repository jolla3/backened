/**
 * Run optional startup work without making the HTTP listener depend on it.
 *
 * A timeout bounds how long the caller waits. The underlying operation is not
 * forcibly cancelled because the database/provider APIs used here do not expose
 * a shared AbortSignal contract. Callers must avoid starting dependent work
 * after a timed-out result.
 */
const runStartupTask = async ({ name, task, timeoutMs, logger }) => {
  if (!name || typeof name !== 'string') {
    throw new TypeError('Startup task name is required');
  }
  if (typeof task !== 'function') {
    throw new TypeError(`Startup task "${name}" must be a function`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`Startup task "${name}" requires a positive integer timeoutMs`);
  }
  if (!logger || typeof logger.info !== 'function' || typeof logger.error !== 'function') {
    throw new TypeError(`Startup task "${name}" requires a logger`);
  }

  const startedAt = Date.now();
  logger.info(`${name} started`, { timeoutMs });

  let timer;
  const taskResult = Promise.resolve()
    .then(task)
    .then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    );

  const timeoutResult = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({
        ok: false,
        timedOut: true,
        error: new Error(`${name} timed out after ${timeoutMs}ms`)
      });
    }, timeoutMs);
  });

  const result = await Promise.race([taskResult, timeoutResult]);
  clearTimeout(timer);

  const elapsedMs = Date.now() - startedAt;
  if (result.ok) {
    logger.info(`${name} completed`, { elapsedMs });
    return { ...result, elapsedMs };
  }

  const error = result.error instanceof Error
    ? result.error
    : new Error(String(result.error || 'Unknown startup task error'));

  logger.error(`${name} failed`, {
    error: error.message,
    stack: error.stack,
    timeoutMs,
    elapsedMs,
    timedOut: Boolean(result.timedOut)
  });

  return {
    ok: false,
    error,
    timedOut: Boolean(result.timedOut),
    elapsedMs
  };
};

module.exports = { runStartupTask };
