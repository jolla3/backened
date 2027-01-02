jest.mock('../utils/logger', () => ({
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const logger = require('../utils/logger');
const {
  runWalletTransaction,
  computeRetryDelay,
  isRetryableWalletConflict,
} = require('../utils/walletLedger');
const { serializeErrorForLog } = require('../utils/logRedaction');

const makeSession = ({ commitError = null } = {}) => ({
  startTransaction: jest.fn(),
  commitTransaction: commitError
    ? jest.fn().mockRejectedValue(commitError)
    : jest.fn().mockResolvedValue(undefined),
  abortTransaction: jest.fn().mockResolvedValue(undefined),
  endSession: jest.fn().mockResolvedValue(undefined),
  inTransaction: jest.fn(() => false),
});

const makeTransientError = ({
  message = 'Write conflict during plan execution',
  code = 112,
  codeName = 'WriteConflict',
  label = 'TransientTransactionError',
} = {}) => {
  const labels = label ? [label] : [];
  const error = new Error(message);
  error.name = 'MongoServerError';
  error.code = code;
  error.codeName = codeName;
  error.errorLabels = [...labels];
  error.hasErrorLabel = (candidate) => labels.includes(candidate);
  return error;
};

describe('wallet transaction retry, backoff and diagnostics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('retries transient MongoDB errors with bounded exponential jitter and fresh sessions', async () => {
    const firstSession = makeSession();
    const secondSession = makeSession();
    const thirdSession = makeSession();
    const sessions = [firstSession, secondSession, thirdSession];
    let index = 0;
    const sessionFactory = jest.fn(() => sessions[index++]);
    const sleep = jest.fn().mockResolvedValue(undefined);
    const originalError = makeTransientError({
      message: 'Write conflict mongodb+srv://user:supersecret@cluster.example.net/coop password=hunter2',
    });
    const work = jest.fn(async (session, { attempt }) => {
      if (attempt < 3) throw originalError;
      return { session, attempt };
    });

    const result = await runWalletTransaction(work, {
      maxAttempts: 4,
      sessionFactory,
      sleep,
      random: () => 0.5,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 250,
      context: {
        operation: 'settleBatch',
        phase: 'settle_farmer',
        correlationId: 'corr-retry-1',
        batchId: 'batch-1',
        settlementId: 'settlement-1',
      },
    });

    expect(result).toEqual({ session: thirdSession, attempt: 3 });
    expect(sessionFactory).toHaveBeenCalledTimes(3);
    expect(work.mock.calls.map(([, meta]) => meta.attempt)).toEqual([1, 2, 3]);
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([75, 150]);
    expect(firstSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(secondSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(thirdSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(originalError.transactionDiagnostics).toMatchObject({
      attempt: 2,
      maxAttempts: 4,
      stage: 'work',
      retryable: true,
      willRetry: true,
      delayMs: 150,
      context: {
        operation: 'settleBatch',
        phase: 'settle_farmer',
        correlationId: 'corr-retry-1',
        batchId: 'batch-1',
        settlementId: 'settlement-1',
      },
    });
    expect(originalError.transactionDiagnostics.error.errorLabels)
      .toEqual(['TransientTransactionError']);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    const serializedWarnCalls = JSON.stringify(logger.warn.mock.calls);
    expect(serializedWarnCalls).not.toContain('supersecret');
    expect(serializedWarnCalls).not.toContain('hunter2');
    expect(serializedWarnCalls).not.toContain('mongodb+srv://user:');
    expect(serializedWarnCalls).toContain('[REDACTED]');
    expect(serializedWarnCalls).toContain('TransientTransactionError');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('retries ONLY commit for UnknownTransactionCommitResult without rerunning work', async () => {
    const commitError = makeTransientError({
      message: 'Transaction commit result unknown',
      label: 'UnknownTransactionCommitResult',
    });
    const session = makeSession();
    session.commitTransaction = jest.fn()
      .mockRejectedValueOnce(commitError)
      .mockResolvedValue(undefined);
    const sessionFactory = jest.fn(() => session);
    const sleep = jest.fn().mockResolvedValue(undefined);
    const work = jest.fn(async (currentSession, { attempt }) => ({
      session: currentSession,
      attempt,
    }));

    const result = await runWalletTransaction(work, {
      maxAttempts: 3,
      commitMaxAttempts: 2,
      sessionFactory,
      sleep,
      random: () => 0,
      retryBaseDelayMs: 40,
      retryMaxDelayMs: 100,
      context: { operation: 'settleBatch', phase: 'finalize', correlationId: 'corr-commit' },
    });

    expect(result).toEqual({ session, attempt: 1 });
    expect(work).toHaveBeenCalledTimes(1);
    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).toHaveBeenCalledTimes(2);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(sleep).toHaveBeenCalledWith(20);
    expect(commitError.transactionDiagnostics).toMatchObject({
      attempt: 1,
      stage: 'commit',
      commitAttempt: 1,
      maxCommitAttempts: 2,
      retryable: true,
      willRetry: true,
      context: { correlationId: 'corr-commit' },
    });
  });

  it('never aborts or reruns work after exhausted UnknownTransactionCommitResult retries', async () => {
    const commitError = makeTransientError({
      message: 'Transaction commit result unknown',
      label: 'UnknownTransactionCommitResult',
    });
    const session = makeSession({ commitError });
    const sessionFactory = jest.fn(() => session);
    const sleep = jest.fn().mockResolvedValue(undefined);
    const work = jest.fn(async () => ({ committed: true }));

    let thrown;
    try {
      await runWalletTransaction(work, {
        maxAttempts: 4,
        commitMaxAttempts: 3,
        sessionFactory,
        sleep,
        random: () => 0,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 40,
        context: { operation: 'settleBatch', phase: 'finalize', correlationId: 'corr-unknown' },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(commitError);
    expect(thrown.hasErrorLabel('UnknownTransactionCommitResult')).toBe(true);
    expect(thrown.errorLabels).toEqual(['UnknownTransactionCommitResult']);
    expect(thrown.statusCode).toBe(409);
    expect(thrown.retryExhausted).toBe(true);
    expect(work).toHaveBeenCalledTimes(1);
    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(session.commitTransaction).toHaveBeenCalledTimes(3);
    expect(session.abortTransaction).not.toHaveBeenCalled();
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([5, 10]);
    expect(thrown.transactionDiagnostics).toMatchObject({
      attempt: 1,
      stage: 'commit',
      commitAttempt: 3,
      maxCommitAttempts: 3,
      retryable: true,
      willRetry: false,
      context: { correlationId: 'corr-unknown' },
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][1]).toMatchObject({
      stage: 'commit',
      commitAttempt: 3,
      retryExhausted: true,
    });
  });

  it('retries the whole transaction with a fresh session for a known transient commit failure', async () => {
    const commitError = makeTransientError({
      message: 'Transaction aborted during commit',
      label: 'TransientTransactionError',
    });
    const firstSession = makeSession({ commitError });
    const secondSession = makeSession();
    const sessions = [firstSession, secondSession];
    let index = 0;
    const sleep = jest.fn().mockResolvedValue(undefined);
    const work = jest.fn(async (session, { attempt }) => ({ session, attempt }));

    const result = await runWalletTransaction(work, {
      maxAttempts: 3,
      sessionFactory: () => sessions[index++],
      sleep,
      random: () => 0,
      retryBaseDelayMs: 20,
      retryMaxDelayMs: 80,
      context: { operation: 'settleBatch', phase: 'settle_farmer', correlationId: 'corr-transient' },
    });

    expect(result).toEqual({ session: secondSession, attempt: 2 });
    expect(work).toHaveBeenCalledTimes(2);
    expect(firstSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(firstSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(secondSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([10]);
  });

  it('rethrows the original MongoDB error and labels after bounded retries', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    const originalError = makeTransientError({ message: 'Write conflict; please retry your operation' });
    const sessions = [makeSession(), makeSession(), makeSession()];
    let index = 0;

    let thrown;
    try {
      await runWalletTransaction(async () => {
        throw originalError;
      }, {
        maxAttempts: 3,
        sessionFactory: () => sessions[index++],
        sleep,
        random: () => 1,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 15,
        context: {
          operation: 'settleBatch',
          phase: 'lock_or_resume',
          correlationId: 'corr-exhausted',
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(originalError);
    expect(thrown.name).toBe('MongoServerError');
    expect(thrown.code).toBe(112);
    expect(thrown.codeName).toBe('WriteConflict');
    expect(thrown.hasErrorLabel('TransientTransactionError')).toBe(true);
    expect(thrown.errorLabels).toContain('TransientTransactionError');
    expect(thrown.statusCode).toBe(409);
    expect(thrown.retryExhausted).toBe(true);
    expect(thrown.transactionDiagnostics).toMatchObject({
      attempt: 3,
      maxAttempts: 3,
      stage: 'work',
      retryable: true,
      willRetry: false,
      context: {
        operation: 'settleBatch',
        phase: 'lock_or_resume',
        correlationId: 'corr-exhausted',
      },
    });
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([10, 15]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const errorLog = logger.error.mock.calls[0][1];
    expect(errorLog.error.code).toBe(112);
    expect(errorLog.error.codeName).toBe('WriteConflict');
    expect(errorLog.error.errorLabels).toEqual(['TransientTransactionError']);
    expect(errorLog.retryExhausted).toBe(true);
    expect(errorLog.correlationId).toBe('corr-exhausted');
  });

  it('does not retry non-transient errors and preserves transaction stage', async () => {
    const fatalError = new Error('validation failed');
    const session = makeSession();
    const sessionFactory = jest.fn(() => session);
    const sleep = jest.fn();

    await expect(runWalletTransaction(async () => {
      throw fatalError;
    }, { maxAttempts: 5, sessionFactory, sleep })).rejects.toBe(fatalError);

    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(fatalError.statusCode).toBeUndefined();
    expect(fatalError.retryExhausted).toBeUndefined();
    expect(fatalError.transactionDiagnostics).toMatchObject({
      attempt: 1,
      stage: 'work',
      retryable: false,
      willRetry: false,
    });
  });

  it('bounds exponential backoff with equal jitter', () => {
    const lower = [1, 2, 3, 4, 5].map((attempt) => computeRetryDelay(attempt, {
      baseDelayMs: 100,
      maxDelayMs: 250,
      random: () => 0,
    }));
    const upper = [1, 2, 3, 4, 5].map((attempt) => computeRetryDelay(attempt, {
      baseDelayMs: 100,
      maxDelayMs: 250,
      random: () => 1,
    }));
    expect(lower).toEqual([50, 100, 125, 125, 125]);
    expect(upper).toEqual([100, 200, 250, 250, 250]);
    for (let i = 0; i < lower.length; i += 1) {
      expect(lower[i]).toBeLessThanOrEqual(upper[i]);
      expect(upper[i]).toBeLessThanOrEqual(250);
    }
    expect(isRetryableWalletConflict({ codeName: 'WriteConflict' })).toBe(true);
    expect(isRetryableWalletConflict({ errorLabels: ['TransientTransactionError'] })).toBe(true);
    expect(isRetryableWalletConflict({ errorLabelSet: new Set(['UnknownTransactionCommitResult']) })).toBe(true);
  });

  it('redacts credentials and connection strings while retaining error metadata and cause', () => {
    const cause = new Error(
      'connect failed mongodb://admin:supersecret@cluster0.example.net/coop password=hunter2'
    );
    cause.code = 18;
    const error = new Error('wrapper failed mongodb+srv://user:topsecret@cluster.example.net/db');
    error.name = 'MongoServerError';
    error.code = 112;
    error.codeName = 'WriteConflict';
    error.errorLabels = ['TransientTransactionError'];
    error.cause = cause;
    error.transactionDiagnostics = {
      attempt: 3,
      stage: 'work',
      correlationId: 'corr-redact',
      headers: { authorization: 'Bearer abc123' },
    };

    const safe = serializeErrorForLog(error);
    const text = JSON.stringify(safe);
    expect(text).not.toContain('supersecret');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('topsecret');
    expect(text).not.toContain('mongodb://');
    expect(text).not.toContain('mongodb+srv://');
    expect(text).not.toContain('Bearer abc123');
    expect(safe.code).toBe(112);
    expect(safe.codeName).toBe('WriteConflict');
    expect(safe.errorLabels).toEqual(['TransientTransactionError']);
    expect(safe.cause.code).toBe(18);
    expect(safe.cause.message).toContain('[REDACTED]');
    expect(safe.transactionDiagnostics.correlationId).toBe('corr-redact');
    expect(safe.stack).toContain('[REDACTED]');
  });
});
