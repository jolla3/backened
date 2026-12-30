// Dry-run historical accounting reconciliation. Never mutates data.
const mongoose = require('mongoose');
const Ledger = require('../models/ledger');
const Settlement = require('../models/settlement');
const SettlementBatch = require('../models/SettlementBatch');
const Payment = require('../models/payment');
const Transaction = require('../models/transaction');
const FeedRecoveryAllocation = require('../models/feedRecoveryAllocation');
const { WALLET_TYPES, SETTLEMENT_TYPES } = require('../models/ledgerTypes');
const { round2 } = require('./settlementMath');

const idStr = (v) => {
  if (!v) return null;
  if (typeof v === 'object' && v._id) return String(v._id);
  return String(v);
};

const isObjId = (v) => /^[a-fA-F0-9]{24}$/.test(String(v || ''));

/**
 * Pure snapshot reconciliation used by tests/fixtures and the dry-run script.
 * Input arrays may contain plain objects or lean Mongo docs.
 */
const reconcileSnapshot = (snapshot = {}) => {
  const ledgers = snapshot.ledgers || [];
  const settlements = snapshot.settlements || [];
  const payments = snapshot.payments || [];
  const feedTransactions = snapshot.feedTransactions || [];
  const batches = snapshot.batches || [];
  const allocations = snapshot.allocations || [];
  const manualFeedDeductions = snapshot.manualFeedDeductions || [];

  const exceptions = [];
  const push = (code, detail) => exceptions.push({ code, ...detail });

  const nonWalletRows = ledgers.filter((l) => !WALLET_TYPES.includes(l.type));
  const walletRows = ledgers.filter((l) => WALLET_TYPES.includes(l.type));
  for (const row of nonWalletRows) {
    push('NON_WALLET_LEDGER_ROW', {
      ledgerId: row._id,
      type: row.type,
      amount: row.amount,
      message: 'Row is non-wallet (e.g. legacy FEED_CASH_SALE) and must be excluded from wallet sums',
    });
  }

  // Malformed running chain per farmer over wallet-affecting rows in posting order.
  const byFarmer = new Map();
  for (const row of walletRows) {
    const key = idStr(row.farmerId);
    if (!byFarmer.has(key)) byFarmer.set(key, []);
    byFarmer.get(key).push(row);
  }
  for (const [farmerId, rows] of byFarmer.entries()) {
    const ordered = [...rows].sort((a, b) => {
      const seqDiff = (Number(a.postingSeq) || 0) - (Number(b.postingSeq) || 0);
      if (seqDiff !== 0) return seqDiff;
      const tDiff = new Date(a.timestamp || 0) - new Date(b.timestamp || 0);
      if (tDiff !== 0) return tDiff;
      return String(a._id || '').localeCompare(String(b._id || ''));
    });
    let expected = ordered[0]?.runningBalanceBefore != null
      ? Number(ordered[0].runningBalanceBefore)
      : null;
    for (let i = 0; i < ordered.length; i += 1) {
      const row = ordered[i];
      const prev = i > 0 ? Number(ordered[i - 1].runningBalance) : expected;
      if (prev != null && Number.isFinite(prev)) {
        const calc = round2(prev + (Number(row.amount) || 0));
        const actual = round2(Number(row.runningBalance) || 0);
        if (Math.abs(calc - actual) > 0.01) {
          push('MALFORMED_WALLET_CHAIN', {
            farmerId,
            ledgerId: row._id,
            expectedRunningBalance: calc,
            actualRunningBalance: actual,
            message: 'Wallet runningBalance does not equal previous runningBalance + amount',
          });
        }
      }
      if (i === ordered.length - 1 && snapshot.farmerBalances && snapshot.farmerBalances[farmerId] != null) {
        const projected = round2(Number(snapshot.farmerBalances[farmerId]) || 0);
        const actual = round2(Number(row.runningBalance) || 0);
        if (Math.abs(projected - actual) > 0.01) {
          push('WALLET_PROJECTION_MISMATCH', {
            farmerId,
            farmerCurrentBalance: projected,
            ledgerRunningBalance: actual,
            message: 'Farmer.currentBalance differs from live wallet ledger running balance',
          });
        }
      }
    }
  }

  // Linked SETTLEMENT ledger rows.
  const settlementRowsBySettlement = new Map();
  for (const row of ledgers.filter((l) => SETTLEMENT_TYPES.includes(l.type))) {
    const sid = idStr(row.settlementId);
    if (!sid) {
      push('UNLINKED_SETTLEMENT_LEDGER_ROW', {
        ledgerId: row._id,
        amount: row.amount,
        message: 'SETTLEMENT ledger row has no settlementId link',
      });
      continue;
    }
    if (!settlementRowsBySettlement.has(sid)) settlementRowsBySettlement.set(sid, []);
    settlementRowsBySettlement.get(sid).push(row);
  }

  const baselines = [];
  const settlementIds = new Set(settlements.map((s) => idStr(s._id)));
  for (const [sid, rows] of settlementRowsBySettlement.entries()) {
    if (!settlementIds.has(sid)) {
      for (const row of rows) {
        push('ORPHAN_SETTLEMENT_LEDGER_ROW', {
          settlementId: sid,
          ledgerId: row._id,
          message: 'SETTLEMENT ledger row points to a missing settlement',
        });
      }
    }
  }

  for (const s of settlements) {
    const sid = idStr(s._id);
    const batch = batches.find((b) => idStr(b._id) === idStr(s.batchId));
    const rows = settlementRowsBySettlement.get(sid) || [];
    const linkedByEntryId = s.ledgerEntryId
      ? ledgers.filter((l) => idStr(l._id) === idStr(s.ledgerEntryId))
      : [];
    const linkedRows = rows.length ? rows : linkedByEntryId;
    const paymentsForSettlement = payments.filter((p) => idStr(p.settlementId) === sid);
    const confirmed = paymentsForSettlement.filter((p) => p.status === 'CONFIRMED');
    const pending = paymentsForSettlement.filter((p) => p.status === 'PENDING');
    const reversed = paymentsForSettlement.filter((p) => p.status === 'REVERSED');
    const confirmedAmount = round2(confirmed.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
    const reversedAmount = round2(reversed.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
    const pendingAmount = round2(pending.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));

    const negativeTransferRows = linkedRows.filter((r) => Number(r.amount) < 0);
    if (rows.length > 1) {
      push('DUPLICATE_SETTLEMENT_TRANSFER', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        rowCount: rows.length,
        message: 'Multiple SETTLEMENT ledger rows linked to one settlement',
      });
    }
    if (linkedRows.some((r) => Number(r.amount) > 0)) {
      push('POSITIVE_SETTLEMENT_TRANSFER', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        message: 'SETTLEMENT transfer row has non-negative amount',
      });
    }
    if (
      s.ledgerEntryId &&
      rows.length > 0 &&
      !rows.some((r) => idStr(r._id) === idStr(s.ledgerEntryId))
    ) {
      push('LEDGER_ENTRY_ID_MISMATCH', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        ledgerEntryId: s.ledgerEntryId,
        linkedRowIds: rows.map((r) => r._id),
        message: 'Settlement.ledgerEntryId does not match its linked SETTLEMENT ledger row',
      });
    }
    if (s.status === 'SETTLED' && linkedRows.length === 0 && Number(s.settlementAmount || s.amountPayable || 0) > 0) {
      push('MISSING_SETTLEMENT_TRANSFER', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        message: 'Legacy SETTLED settlement has no linked SETTLEMENT wallet transfer; it has no recognized S/liability',
      });
    }

    const recognizedS = round2(
      negativeTransferRows.reduce((sum, r) => sum + Math.abs(Number(r.amount) || 0), 0)
    );
    const scalarPaidPresent = s.amountPaid != null;
    const scalarPaid = scalarPaidPresent ? round2(Number(s.amountPaid) || 0) : null;

    if (!scalarPaidPresent && (confirmed.length > 0 || pending.length > 0)) {
      push('MISSING_SCALAR_AMOUNT_PAID', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        confirmedPaymentSum: confirmedAmount,
        message: 'Settlement amountPaid is missing; baseline uses Payment rows, never full payable',
      });
    }
    if (scalarPaidPresent && scalarPaid !== confirmedAmount) {
      const noPaymentEvidence = paymentsForSettlement.length === 0;
      push(noPaymentEvidence && scalarPaid > 0 ? 'SCALAR_ONLY_AMOUNT_PAID' : 'PAYMENT_SUM_MISMATCH', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        scalarAmountPaid: scalarPaid,
        confirmedPaymentSum: confirmedAmount,
        message: noPaymentEvidence && scalarPaid > 0
          ? 'Scalar amountPaid has no Payment evidence'
          : 'Settlement amountPaid differs from sum of CONFIRMED Payment rows',
      });
    }
    if (pending.length > 1) {
      const overReserved = pendingAmount > Math.max(recognizedS - confirmedAmount, 0);
      push('MULTIPLE_PENDING_PAYMENTS', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        pendingCount: pending.length,
        pendingAmount,
        overReserved,
        message: 'Multiple PENDING payments exist for one settlement',
      });
    }
    if (pendingAmount > Math.max(recognizedS - confirmedAmount, 0) + 0.001) {
      push('OVER_RESERVED_PAYMENT', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        pendingAmount,
        availableLiability: round2(Math.max(recognizedS - confirmedAmount, 0)),
        message: 'Pending payment reservations exceed recognized liability',
      });
    }
    if (confirmedAmount > recognizedS + 0.001) {
      push('OVERPAID_SETTLEMENT', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        confirmedPaymentSum: confirmedAmount,
        recognizedSettlementTransfer: recognizedS,
        message: 'Confirmed payments exceed recognized SETTLEMENT transfer magnitude',
      });
    }
    const legacyAmountPayable = Number(
      s.amountPayable ?? s.payableToFarmer ?? s.totalPayable ?? 0
    );
    if (legacyAmountPayable > recognizedS + 0.001) {
      push('PAYABLE_EXCEEDS_TRANSFER', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        legacyAmountPayable,
        recognizedSettlementTransfer: recognizedS,
        message: 'Legacy amountPayable exceeds actual SETTLEMENT transfer; recognized S uses transfer magnitude only',
      });
    }
    const blocked =
      confirmedAmount > recognizedS + 0.001 ||
      pendingAmount > Math.max(recognizedS - confirmedAmount, 0) + 0.001;
    if (blocked) {
      push('PAYMENT_MUTATIONS_BLOCKED', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        message: 'Overpaid/over-reserved exception blocks new payment mutations until finance resolves',
      });
    }
    const isClosed = batch?.status === 'CLOSED';
    const legacyLiability = round2(recognizedS - confirmedAmount);
    if (isClosed && legacyLiability > 0.001) {
      push('CLOSED_BATCH_UNPAID_LIABILITY', {
        settlementId: sid,
        settlementNumber: s.settlementNumber,
        unpaidLegacyLiability: legacyLiability,
        message: 'Closed batch still has unpaid recognized liability; closing does not extinguish liability',
      });
    }

    baselines.push({
      settlementId: sid,
      settlementNumber: s.settlementNumber,
      currentStatus: s.status,
      currentAccountingVersion: s.accountingVersion || 1,
      batchStatus: batch?.status || null,
      recognizedSettlementAmount: recognizedS,
      legacyAmountPayable,
      confirmedCashPaid: confirmedAmount,
      reversedConfirmedPayments: reversedAmount,
      pendingReserved: pendingAmount,
      unpaidLiability: legacyLiability,
      proposedBaseline: {
        accountingVersion: 2,
        settlementAmount: recognizedS,
        amountPaid: confirmedAmount,
        pendingReserved: pendingAmount,
        writtenOffNet: Number(s.writtenOffNet) || 0,
      },
      blockedFromNewPaymentMutations: blocked,
      note: 'Dry-run proposal only; no historical document has been modified',
    });
  }

  // Feed facts and manual feed deductions.
  for (const tx of feedTransactions) {
    if (tx.type === 'feed' && tx.status === 'completed' && !tx.feedPeriod?.periodKey && !tx.feedPeriod?.periodEnd) {
      push('UNPROVABLE_LEGACY_FEED_PERIOD', {
        transactionId: tx._id,
        receiptNumber: tx.receipt_num,
        message: 'Legacy feed sale has no provable frozen feedPeriod; do not infer allocation automatically',
      });
    }
    if (
      tx.type === 'feed' &&
      tx.paymentMethod === 'balance' &&
      tx.status === 'completed' &&
      (Number(tx.cost) || 0) > 0
    ) {
      const hasAllocation = allocations.some(
        (a) => idStr(a.transactionId) === idStr(tx._id) && a.kind !== 'REVERSAL_CREDIT'
      );
      if (!hasAllocation && (tx.feedPeriod?.periodKey || tx.feedPeriod?.periodEnd)) {
        push('UNALLOCATED_FEED_EXPOSURE', {
          transactionId: tx._id,
          receiptNumber: tx.receipt_num,
          cost: tx.cost,
          message: 'Balance feed sale has a provable feedPeriod but no recovery allocation; verify it was not already recovered in a legacy settlement',
        });
      }
    }
  }

  const manualRows = manualFeedDeductions.length
    ? manualFeedDeductions
    : ledgers.filter(
        (l) =>
          l.type === 'FEED_DEBIT' &&
          (l.metadata?.reason === 'feeds' || l.metadata?.source === 'manual_feed_deduction')
      );
  for (const row of manualRows) {
    push('MANUAL_FEED_DEDUCTION_WITHOUT_SALE', {
      ledgerId: row._id,
      farmerId: row.farmerId,
      amount: row.amount,
      message: 'Legacy manual feed deduction has no Transaction/stock/feed-period link',
    });
  }

  const byCode = {};
  for (const e of exceptions) {
    byCode[e.code] = (byCode[e.code] || 0) + 1;
  }

  return {
    dryRun: true,
    mutationPerformed: false,
    counts: {
      ledgers: ledgers.length,
      walletLedgerRows: walletRows.length,
      nonWalletLedgerRows: nonWalletRows.length,
      settlements: settlements.length,
      payments: payments.length,
      feedTransactions: feedTransactions.length,
      batches: batches.length,
      allocations: allocations.length,
      baselines: baselines.length,
      exceptions: exceptions.length,
    },
    exceptionCountsByCode: byCode,
    exceptions,
    baselines,
  };
};

const reconcileCooperative = async (cooperativeId) => {
  if (!mongoose.Types.ObjectId.isValid(cooperativeId)) {
    throw new Error('Invalid cooperativeId');
  }
  const coopId = new mongoose.Types.ObjectId(cooperativeId);
  const [ledgers, settlements, payments, feedTransactions, batches, allocations, farmers] = await Promise.all([
    Ledger.find({ cooperativeId: coopId }).lean(),
    Settlement.find({ cooperativeId: coopId }).lean(),
    Payment.find({ cooperativeId: coopId }).lean(),
    Transaction.find({ cooperativeId: coopId, type: 'feed' }).lean(),
    SettlementBatch.find({ cooperativeId: coopId }).lean(),
    FeedRecoveryAllocation.find({ cooperativeId: coopId }).lean(),
    require('../models/farmer').find({ cooperativeId: coopId }).select('_id currentBalance').lean(),
  ]);
  const farmerBalances = {};
  for (const f of farmers) farmerBalances[String(f._id)] = f.currentBalance || 0;
  return reconcileSnapshot({
    ledgers,
    settlements,
    payments,
    feedTransactions,
    batches,
    allocations,
    farmerBalances,
  });
};

module.exports = { reconcileSnapshot, reconcileCooperative };
