// Shared guarded wallet journal writer.
//
// Every wallet-affecting Ledger write must go through postWalletMovements so
// the signed journal row(s), monotonic postingSeq and Farmer projection are
// written inside one transaction and guarded by the exact Farmer snapshot
// (cooperativeId + currentBalance + lastLedgerId).
const mongoose = require('mongoose');
const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const { WALLET_TYPES, isWalletLedgerType } = require('../models/ledgerTypes');
const { updateFarmerBalance } = require('./ledgerUtils');
const { getKenyaDateString } = require('./dateUtils');
const logger = require('./logger');
const { serializeErrorForLog } = require('./logRedaction');

const round2 = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const makeWalletError = (message, code, statusCode = 409, extra = {}) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
};

const createWalletConflictError = (message = 'Farmer wallet changed concurrently; retry with a fresh read.', code = 'WALLET_CONCURRENCY_CONFLICT') =>
  makeWalletError(message, code, 409);

const hasWalletErrorLabel = (error, label) => {
  if (!error || typeof error !== 'object') return false;
  if (Array.isArray(error.errorLabels) && error.errorLabels.includes(label)) return true;
  if (error.errorLabelSet && typeof error.errorLabelSet.has === 'function') {
    try {
      if (error.errorLabelSet.has(label)) return true;
    } catch {
      // malformed label set; fall through to predicate check
    }
  }
  if (typeof error.hasErrorLabel === 'function') {
    try {
      if (error.hasErrorLabel(label)) return true;
    } catch {
      // malformed predicate; treat as absent
    }
  }
  return false;
};

const isRetryableWalletConflict = (error) => {
  if (!error) return false;
  if ([
    'WALLET_CONCURRENCY_CONFLICT',
    'FARMER_BALANCE_CONFLICT',
    'WRITE_CONFLICT',
    'PERIOD_REVISION_CONFLICT',
    'FEED_RETURN_CONCURRENCY_CONFLICT',
  ].includes(error.code)) return true;
  if ([112, 251, 24, 11600, 11602, 13435, 13436].includes(Number(error.code))) return true;
  if (error.codeName === 'WriteConflict' || error.codeName === 'TransientTransactionError') return true;
  if (
    hasWalletErrorLabel(error, 'TransientTransactionError') ||
    hasWalletErrorLabel(error, 'UnknownTransactionCommitResult')
  ) return true;
  return /write conflict|please retry your operation|transaction.*aborted/i.test(String(error.message || ''));
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Bounded exponential backoff with equal jitter. `random` and `sleep` are
// injectable so retry timing can be verified deterministically in tests.
const computeRetryDelay = (attempt, {
  baseDelayMs = 25,
  maxDelayMs = 500,
  random = Math.random,
} = {}) => {
  const safeBase = Math.max(0, Number(baseDelayMs) || 0);
  const safeMax = Math.max(safeBase, Number(maxDelayMs) || safeBase);
  const exponent = Math.max(0, Number(attempt) - 1);
  const ceiling = Math.min(safeMax, safeBase * (2 ** exponent));
  if (ceiling <= 0) return 0;
  const jitterValue = Math.min(1, Math.max(0, Number(random()) || 0));
  const half = ceiling / 2;
  return Math.max(0, Math.min(safeMax, Math.round(half + jitterValue * (ceiling - half))));
};

const runQuery = async (query, { session = null, sort = null, select = null, lean = true } = {}) => {
  if (query == null) return null;
  let current = query;
  if (sort && typeof current.sort === 'function') current = current.sort(sort);
  if (select && typeof current.select === 'function') current = current.select(select);
  if (session && typeof current.session === 'function') current = current.session(session);
  if (lean && typeof current.lean === 'function') current = current.lean();
  return await current;
};

const idOf = (value) => {
  if (value == null) return null;
  if (typeof value === 'object' && value._id != null) return String(value._id);
  return String(value);
};

const getLatestWalletRow = async ({ cooperativeId, farmerId, session = null, select = null }) => {
  if (!Ledger || typeof Ledger.findOne !== 'function') return null;
  return runQuery(
    Ledger.findOne({
      cooperativeId,
      farmerId,
      type: { $in: WALLET_TYPES },
    }),
    {
      session,
      sort: { postingSeq: -1, timestamp: -1, _id: -1 },
      select,
      lean: true,
    }
  );
};

const getWalletBalance = async ({ cooperativeId, farmerId, session = null }) => {
  const farmer = await runQuery(Farmer.findOne({ _id: farmerId, cooperativeId }), { session, lean: true });
  if (!farmer) {
    throw new Error(`Farmer ${farmerId} not found in cooperative ${cooperativeId}`);
  }
  const latest = await getLatestWalletRow({
    cooperativeId,
    farmerId,
    session,
    select: 'runningBalance postingSeq lastLedgerId timestamp',
  });
  const balance = latest && Number.isFinite(Number(latest.runningBalance))
    ? round2(latest.runningBalance)
    : round2(farmer.currentBalance || 0);
  return {
    farmer,
    balance,
    latest,
  };
};

const findExistingByIdempotency = async ({ cooperativeId, idempotencyKey, session }) => {
  if (!idempotencyKey || !Ledger || typeof Ledger.findOne !== 'function') return null;
  return runQuery(
    Ledger.findOne({ cooperativeId, idempotencyKey }),
    { session, lean: true }
  );
};

const sameMoney = (a, b) => Math.abs(round2(a) - round2(b)) < 0.005;

const movementMatchesExisting = (existing, movement, cooperativeId, farmerId) => {
  if (!existing) return false;
  if (String(existing.cooperativeId) !== String(cooperativeId)) return false;
  if (String(existing.farmerId) !== String(farmerId)) return false;
  if (existing.type !== movement.type) return false;
  if (!sameMoney(existing.amount, movement.amount)) return false;
  for (const field of ['transactionId', 'settlementId', 'batchId', 'reference', 'description']) {
    const existingValue = existing[field] == null ? null : String(existing[field]);
    const movementValue = movement[field] == null ? null : String(movement[field]);
    // A recycled key must match every persisted payload field, including
    // descriptive references; an omitted/newly supplied value is a conflict.
    if (existingValue !== movementValue) return false;
  }
  return true;
};

const getMaxPostingSeq = async ({ cooperativeId, farmerId, session }) => {
  if (!Ledger || typeof Ledger.findOne !== 'function') return 0;
  const row = await runQuery(
    Ledger.findOne({
      cooperativeId,
      farmerId,
      postingSeq: { $type: 'number' },
    }),
    {
      session,
      sort: { postingSeq: -1 },
      select: 'postingSeq',
      lean: true,
    }
  );
  const seq = Number(row?.postingSeq);
  return Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0;
};

/**
 * Append one or more wallet movements for a single farmer atomically.
 *
 * movements: array of Ledger fields with signed `amount` and wallet `type`.
 * The helper:
 *  - detects idempotent replay (and rejects a reused key with a different payload)
 *  - reads the latest wallet row and farmer projection in the caller session
 *  - assigns consecutive monotonic postingSeq values (legacy rows untouched)
 *  - inserts all Ledger rows with sequential running balances
 *  - updates Farmer.currentBalance/lastLedgerId/lastPostingSeq with an exact
 *    guard condition; a null update aborts the caller transaction.
 */
const postWalletMovements = async ({
  cooperativeId,
  farmerId,
  movements,
  session,
  allowNegativeBalance = true,
  validateRunningBalance = null,
  conflictCode = 'WALLET_CONCURRENCY_CONFLICT',
  conflictMessage = 'Farmer wallet changed concurrently; retry with a fresh read.',
  insufficientBalanceMessage = 'Insufficient farmer balance',
}) => {
  if (!session) {
    throw new Error('Wallet writes require a MongoDB transaction session');
  }
  if (!Array.isArray(movements) || movements.length === 0) {
    throw new Error('At least one wallet movement is required');
  }
  if (!cooperativeId || !farmerId) {
    throw new Error('cooperativeId and farmerId are required for wallet writes');
  }

  const prepared = movements.map((movement, index) => {
    if (!movement || typeof movement !== 'object') {
      throw new Error(`Invalid wallet movement at index ${index}`);
    }
    if (!isWalletLedgerType(movement.type)) {
      throw new Error(`Ledger type ${movement.type} is not a wallet movement`);
    }
    const amount = Number(movement.amount);
    if (!Number.isFinite(amount)) {
      throw new Error(`Wallet movement amount must be finite at index ${index}`);
    }
    const { idempotencyKey, ...rest } = movement;
    return { ...rest, type: movement.type, amount, idempotencyKey };
  });

  const requestKeys = new Set();
  for (const movement of prepared) {
    if (!movement.idempotencyKey) continue;
    const key = String(movement.idempotencyKey);
    if (requestKeys.has(key)) {
      throw makeWalletError(
        `Ledger idempotency key ${key} appears more than once in the same wallet request`,
        'LEDGER_IDEMPOTENCY_CONFLICT',
        409
      );
    }
    requestKeys.add(key);
  }

  // Idempotency check happens before any write. A reused key with a different
  // payload is a hard conflict; a complete replay returns the stored rows.
  const existingEntries = new Array(prepared.length).fill(null);
  let keyedCount = 0;
  let existingCount = 0;
  for (let i = 0; i < prepared.length; i += 1) {
    const movement = prepared[i];
    if (!movement.idempotencyKey) continue;
    keyedCount += 1;
    const existing = await findExistingByIdempotency({
      cooperativeId,
      idempotencyKey: movement.idempotencyKey,
      session,
    });
    if (existing) {
      if (!movementMatchesExisting(existing, movement, cooperativeId, farmerId)) {
        throw makeWalletError(
          `Ledger idempotency key ${movement.idempotencyKey} was already used with a different payload`,
          'LEDGER_IDEMPOTENCY_CONFLICT',
          409
        );
      }
      existingEntries[i] = existing;
      existingCount += 1;
    }
  }
  const buildReplayResult = (entries) => {
    const firstExisting = entries[0];
    const lastExisting = entries[entries.length - 1];
    const previousBalance = round2(
      Number(firstExisting?.runningBalance || 0) - Number(firstExisting?.amount || 0)
    );
    return {
      entries,
      entry: firstExisting,
      wasAlreadyDone: true,
      previousBalance,
      newBalance: round2(lastExisting?.runningBalance ?? previousBalance),
      lastPostingSeq: Number(lastExisting?.postingSeq || 0),
    };
  };

  if (existingCount > 0) {
    if (existingCount !== prepared.length || keyedCount !== prepared.length) {
      throw makeWalletError(
        'Wallet request partially conflicts with an existing idempotency key',
        'LEDGER_IDEMPOTENCY_CONFLICT',
        409
      );
    }
    return buildReplayResult(existingEntries);
  }

  const farmer = await runQuery(Farmer.findOne({ _id: farmerId, cooperativeId }), { session, lean: false });
  if (!farmer) {
    throw new Error(`Farmer ${farmerId} not found in cooperative ${cooperativeId}`);
  }

  const latestWallet = await getLatestWalletRow({
    cooperativeId,
    farmerId,
    session,
    select: 'runningBalance postingSeq _id timestamp',
  });
  const previousBalance = latestWallet && Number.isFinite(Number(latestWallet.runningBalance))
    ? round2(latestWallet.runningBalance)
    : round2(farmer.currentBalance || 0);
  const rawCurrentBalance = farmer.currentBalance == null ? 0 : farmer.currentBalance;
  const expectedLastLedgerId = farmer.lastLedgerId ?? null;

  let lastPostingSeq = Number(farmer.lastPostingSeq);
  if (!Number.isFinite(lastPostingSeq) || lastPostingSeq < 0) lastPostingSeq = 0;
  // Legacy initialization and stale projections: always continue after any
  // existing numeric ordinal without rewriting historical rows.
  const maxExistingSeq = await getMaxPostingSeq({ cooperativeId, farmerId, session });
  if (maxExistingSeq > lastPostingSeq) lastPostingSeq = maxExistingSeq;
  const basePostingSeq = lastPostingSeq;

  const now = new Date();
  let runningBalance = previousBalance;
  const ledgerDocs = prepared.map((movement, index) => {
    const nextBalance = round2(runningBalance + Number(movement.amount));
    if (validateRunningBalance) {
      validateRunningBalance({
        movement,
        previousBalance: runningBalance,
        newBalance: nextBalance,
        index,
      });
    }
    if (!allowNegativeBalance && nextBalance < -0.000001) {
      throw makeWalletError(
        typeof insufficientBalanceMessage === 'function'
          ? insufficientBalanceMessage({ previousBalance: runningBalance, movement, newBalance: nextBalance })
          : insufficientBalanceMessage,
        'INSUFFICIENT_BALANCE',
        400
      );
    }
    runningBalance = nextBalance;
    const timestamp = movement.timestamp || now;
    const explicitBusinessDate =
      movement.businessDate ||
      movement.metadata?.businessDate ||
      movement.metadata?.collectionDate;
    const businessDate =
      typeof explicitBusinessDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(explicitBusinessDate)
        ? explicitBusinessDate
        : getKenyaDateString(timestamp);
    return {
      ...movement,
      cooperativeId,
      farmerId,
      runningBalance: nextBalance,
      postingSeq: basePostingSeq + index + 1,
      timestamp,
      businessDate,
    };
  });

  let created;
  try {
    created = await Ledger.create(ledgerDocs, { session, ordered: true });
  } catch (error) {
    // A concurrent request may have committed the same idempotency key(s)
    // between our lookup and insert. Re-read and either replay or reject a
    // reused key with a conflicting payload; never silently overwrite.
    if (error && error.code === 11000) {
      if (prepared.some((movement) => movement.idempotencyKey)) {
        const races = [];
        let allFound = true;
        for (const movement of prepared) {
          if (!movement.idempotencyKey) {
            allFound = false;
            break;
          }
          const existing = await findExistingByIdempotency({
            cooperativeId,
            idempotencyKey: movement.idempotencyKey,
            session,
          });
          if (!existing) {
            allFound = false;
            break;
          }
          if (!movementMatchesExisting(existing, movement, cooperativeId, farmerId)) {
            throw makeWalletError(
              `Ledger idempotency key ${movement.idempotencyKey} was already used with a different payload`,
              'LEDGER_IDEMPOTENCY_CONFLICT',
              409
            );
          }
          races.push(existing);
        }
        if (allFound && races.length === prepared.length) {
          return buildReplayResult(races);
        }
      }
      // Duplicate postingSeq or a concurrent uncommitted idempotency winner:
      // surface a retryable concurrency conflict so callers re-read fresh state.
      // Keep the original driver error as cause so labels/code are not lost.
      const conflict = createWalletConflictError(
        'Wallet ledger write collided with a concurrent posting; retry with a fresh read.',
        'WALLET_CONCURRENCY_CONFLICT'
      );
      conflict.cause = error;
      throw conflict;
    }
    throw error;
  }
  const entries = Array.isArray(created) ? created : [created];
  if (entries.length !== ledgerDocs.length) {
    throw new Error('Wallet ledger insert did not return every created row');
  }
  const lastEntry = entries[entries.length - 1];
  const lastSeq = basePostingSeq + ledgerDocs.length;
  const updatedFarmer = await updateFarmerBalance(
    farmerId,
    runningBalance,
    lastEntry._id,
    session,
    {
      cooperativeId,
      currentBalance: rawCurrentBalance,
      lastLedgerId: expectedLastLedgerId,
    },
    { lastPostingSeq: lastSeq }
  );
  if (!updatedFarmer) {
    throw createWalletConflictError(conflictMessage, conflictCode);
  }

  return {
    entries,
    entry: entries[0],
    wasAlreadyDone: false,
    previousBalance,
    newBalance: runningBalance,
    lastPostingSeq: lastSeq,
  };
};

/**
 * Bounded whole-transaction retry for services that own their Mongo session.
 * The callback receives a fresh session on every attempt so authoritative
 * reads are repeated rather than retrying only the Farmer update.
 */
const annotateTransactionError = (error, diagnostics) => {
  if (!error || typeof error !== 'object') return error;
  try {
    error.transactionDiagnostics = diagnostics;
  } catch {
    // some host errors are frozen; diagnostics are best-effort only
  }
  return error;
};

const runWalletTransaction = async (work, {
  maxAttempts = 3,
  commitMaxAttempts = null,
  txOptions = undefined,
  sessionFactory = null,
  retryBaseDelayMs = 25,
  retryMaxDelayMs = 500,
  sleep = defaultSleep,
  random = Math.random,
  onRetry = null,
  context = null,
} = {}) => {
  const boundedMaxAttempts = Math.max(1, Number(maxAttempts) || 1);
  const boundedCommitMaxAttempts = Math.max(
    1,
    Number(commitMaxAttempts) || boundedMaxAttempts
  );
  let attempt = 0;
  let lastError = null;
  const delayFor = (retryAttempt) => computeRetryDelay(retryAttempt, {
    baseDelayMs: retryBaseDelayMs,
    maxDelayMs: retryMaxDelayMs,
    random,
  });
  const notifyRetry = async (payload) => {
    if (typeof onRetry !== 'function') return;
    try {
      await onRetry(payload);
    } catch {
      // retry observer failures must never replace the original error
    }
  };

  while (attempt < boundedMaxAttempts) {
    attempt += 1;
    let session = null;
    let stage = 'start_session';
    let transactionStarted = false;
    let abortError = null;
    let commitAttempt = 0;
    try {
      session = sessionFactory
        ? await sessionFactory(attempt)
        : await mongoose.startSession();
      stage = 'start_transaction';
      if (txOptions) session.startTransaction(txOptions);
      else session.startTransaction();
      transactionStarted = true;
      stage = 'work';
      const result = await work(session, { attempt, maxAttempts: boundedMaxAttempts });
      if (result && result.__abortWalletTransaction === true) {
        stage = 'abort';
        await session.abortTransaction();
        transactionStarted = false;
        return result.value;
      }

      stage = 'commit';
      // A commit that fails with UnknownTransactionCommitResult may already
      // have committed on the server. Retry ONLY commitTransaction on this
      // same session; never abort or rerun the financial work callback.
      while (commitAttempt < boundedCommitMaxAttempts) {
        commitAttempt += 1;
        try {
          await session.commitTransaction();
          transactionStarted = false;
          return result;
        } catch (commitError) {
          if (!hasWalletErrorLabel(commitError, 'UnknownTransactionCommitResult')) {
            throw commitError;
          }
          const willRetryCommit = commitAttempt < boundedCommitMaxAttempts;
          const delayMs = willRetryCommit ? delayFor(commitAttempt) : 0;
          const safeError = serializeErrorForLog(commitError, { includeStack: false });
          const diagnostics = {
            attempt,
            maxAttempts: boundedMaxAttempts,
            stage: 'commit',
            commitAttempt,
            maxCommitAttempts: boundedCommitMaxAttempts,
            retryable: true,
            willRetry: willRetryCommit,
            delayMs: willRetryCommit ? delayMs : null,
            context: context || undefined,
            error: safeError,
          };
          annotateTransactionError(commitError, diagnostics);
          if (!willRetryCommit) throw commitError;

          logger.warn('Wallet transaction commit retrying after unknown result', {
            operation: context?.operation || 'wallet_transaction',
            correlationId: context?.correlationId || null,
            attempt,
            maxAttempts: boundedMaxAttempts,
            stage: 'commit',
            commitAttempt,
            maxCommitAttempts: boundedCommitMaxAttempts,
            delayMs,
            context: context || undefined,
            error: safeError,
          });
          await notifyRetry({
            error: commitError,
            diagnostics,
            attempt,
            maxAttempts: boundedMaxAttempts,
            stage: 'commit',
            commitAttempt,
            maxCommitAttempts: boundedCommitMaxAttempts,
            delayMs,
          });
          await sleep(delayMs);
        }
      }
      throw new Error('Wallet transaction commit retry loop exited unexpectedly');
    } catch (error) {
      lastError = error;
      const failureStage = stage;
      const unknownCommitResult = failureStage === 'commit' &&
        hasWalletErrorLabel(error, 'UnknownTransactionCommitResult');
      // Never abort after an unknown commit result: the transaction may have
      // committed, and aborting/rerunning work could double-post finance rows.
      if (
        session &&
        !unknownCommitResult &&
        (transactionStarted || (
          typeof session.inTransaction === 'function' && session.inTransaction()
        ))
      ) {
        try {
          await session.abortTransaction();
        } catch (cleanupError) {
          // ignore abort failure; the original error is authoritative
          abortError = cleanupError;
        }
      }
      const retryable = isRetryableWalletConflict(error);
      const willRetry = retryable && !unknownCommitResult && attempt < boundedMaxAttempts;
      const delayMs = willRetry ? delayFor(attempt) : 0;
      const safeError = serializeErrorForLog(error, { includeStack: false });
      const diagnostics = {
        attempt,
        maxAttempts: boundedMaxAttempts,
        stage: failureStage,
        ...(failureStage === 'commit'
          ? {
            commitAttempt: Math.max(1, commitAttempt),
            maxCommitAttempts: boundedCommitMaxAttempts,
          }
          : {}),
        retryable,
        willRetry,
        delayMs: willRetry ? delayMs : null,
        context: context || undefined,
        error: safeError,
        ...(abortError
          ? { abortError: serializeErrorForLog(abortError, { includeStack: false }) }
          : {}),
      };
      annotateTransactionError(error, diagnostics);

      if (willRetry) {
        logger.warn('Wallet transaction retrying after transient failure', {
          operation: context?.operation || 'wallet_transaction',
          correlationId: context?.correlationId || null,
          attempt,
          maxAttempts: boundedMaxAttempts,
          stage: failureStage,
          delayMs,
          context: context || undefined,
          error: safeError,
        });
        await notifyRetry({
          error,
          diagnostics,
          attempt,
          maxAttempts: boundedMaxAttempts,
          stage: failureStage,
          delayMs,
        });
        await sleep(delayMs);
        continue;
      }

      if (retryable) {
        try {
          error.retryExhausted = true;
          if (error.statusCode == null) error.statusCode = 409;
        } catch {
          // keep original error shape if it is not extensible
        }
      }
      logger.error('Wallet transaction failed', {
        operation: context?.operation || 'wallet_transaction',
        correlationId: context?.correlationId || null,
        attempt,
        maxAttempts: boundedMaxAttempts,
        stage: failureStage,
        ...(failureStage === 'commit'
          ? {
            commitAttempt: Math.max(1, commitAttempt),
            maxCommitAttempts: boundedCommitMaxAttempts,
          }
          : {}),
        retryExhausted: Boolean(
          retryable && (unknownCommitResult || attempt >= boundedMaxAttempts)
        ),
        context: context || undefined,
        error: safeError,
      });
      throw error;
    } finally {
      if (session) {
        try {
          if (typeof session.endSession === 'function') await session.endSession();
        } catch {
          // ignore session cleanup errors
        }
      }
    }
  }
  throw lastError;
};

module.exports = {
  postWalletMovements,
  getLatestWalletRow,
  getWalletBalance,
  getMaxPostingSeq,
  isRetryableWalletConflict,
  createWalletConflictError,
  computeRetryDelay,
  runWalletTransaction,
  makeWalletError,
  round2,
};
