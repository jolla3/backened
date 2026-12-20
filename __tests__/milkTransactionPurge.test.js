const { normalizeSelector, getAccountingPeriod, isQueuedSmsToCancel, isSmsProcessingInFlight,
  buildSmsRetentionPlan, buildSmsRetentionOperations, buildLedgerReplay,
  planMilkRateAdjustmentReversal, round3 } = require('../services/milkTransactionPurgeService');

describe('developer milk transaction purge helpers', () => {
  test('requires exactly one immutable selector', () => {
    expect(() => normalizeSelector({})).toThrow('Provide exactly one');
    expect(() => normalizeSelector({ transactionId: 'abc', receiptNumber: 'RCP-1' })).toThrow('Provide exactly one');
    expect(() => normalizeSelector({ transactionId: '09' })).toThrow('valid transaction ObjectId');
  });
  test('maps a valid collection date to its accounting month', () => {
    expect(getAccountingPeriod('2026-12-20')).toEqual({ year: 2026, month: 12 });
    expect(getAccountingPeriod('2026-13-01')).toBeNull();
  });
  test('retains every SMS job and usage record; only active processing blocks purge', () => {
    const jobs = [
      { _id: 'queued-1', status: 'queued', retryCount: 2, providerResponse: { previousAttempt: 'failed' } },
      { _id: 'sent-1', status: 'sent', providerMessageId: 'provider-1' },
      { _id: 'delivered-1', status: 'delivered' },
      { _id: 'unknown-1', status: 'unknown' },
      { _id: 'failed-1', status: 'failed' },
      { _id: 'cancelled-1', status: 'cancelled' },
    ];
    const usage = [{ _id: 'usage-1', smsJobId: 'sent-1', totalCost: 0.8 }];
    const plan = buildSmsRetentionPlan({ smsJobs: jobs, smsUsage: usage });

    expect(plan.queuedJobsToCancel.map((row) => row._id)).toEqual(['queued-1']);
    expect(plan.processingJobs).toHaveLength(0);
    expect(plan.retainedJobs).toHaveLength(6);
    expect(plan.retainedUsage).toEqual(usage);
    expect(plan.blockers).toHaveLength(0);
    expect(isQueuedSmsToCancel(jobs[0])).toBe(true);
    expect(isSmsProcessingInFlight(jobs[1])).toBe(false);
  });

  test('preserves sent and failed SMS statuses while marking them as non-retryable history', () => {
    const jobs = [
      { _id: 'sent-1', status: 'sent', providerMessageId: 'provider-1',
        providerResponse: { accepted: true }, metadata: { receiptNumber: 'RCP-1' } },
      { _id: 'failed-1', status: 'failed', retryCount: 1,
        providerResponse: { responseCode: 402 }, metadata: { receiptNumber: 'RCP-1' } },
    ];
    const operations = buildSmsRetentionOperations({ jobs, cooperativeId: 'coop-1', farmerId: 'farmer-1',
      transactionId: 'tx-1', receiptNumber: 'RCP-1', developerId: 'developer-1',
      reason: 'never existed', now: new Date('2026-12-20T20:00:00.000Z') });

    expect(operations).toHaveLength(2);
    for (const operation of operations) {
      const update = operation.updateOne.update.$set;
      expect(operation.updateOne.filter.status).toBe(jobs.find((job) => job._id === operation.updateOne.filter._id).status);
      expect(update.status).toBeUndefined();
      expect(update.metadata.purgeDisposition.disposition).toBe('retained_historical');
    }
    expect(operations[0].updateOne.update.$set.metadata.providerMessageId).toBeUndefined();
    expect(operations[0].updateOne.filter.status).toBe('sent');
    expect(operations[1].updateOne.filter.status).toBe('failed');
  });

  test('blocks only while a linked SMS is actively processing', () => {
    const plan = buildSmsRetentionPlan({ smsJobs: [
      { _id: 'processing-1', status: 'processing', processingStartedAt: new Date() },
      { _id: 'unknown-1', status: 'unknown' },
    ], smsUsage: [{ _id: 'usage-1', smsJobId: 'unknown-1' }] });
    expect(plan.processingJobs.map((row) => row._id)).toEqual(['processing-1']);
    expect(plan.blockers.map((row) => row.code)).toEqual(['SMS_PROCESSING_IN_PROGRESS']);
  });

  test('marks every linked SMS record for purge retention and cancels only queued jobs', () => {
    const now = new Date('2026-12-20T20:00:00.000Z');
    const jobs = [{ _id: 'queued-1', status: 'queued', retryCount: 2,
      message: 'original receipt', providerResponse: { priorAttempt: 'failed' },
      metadata: { transactionId: 'tx-1', otherEvidence: 'keep-me' } }];
    const operations = buildSmsRetentionOperations({ jobs, cooperativeId: 'coop-1',
      farmerId: 'farmer-1', transactionId: 'tx-1', receiptNumber: 'RCP-1',
      developerId: 'developer-1', reason: 'invalid test transaction', now });

    expect(operations).toHaveLength(1);
    expect(operations[0].updateOne.filter).toEqual({
      _id: 'queued-1', cooperativeId: 'coop-1', farmerId: 'farmer-1', status: 'queued',
    });
    const set = operations[0].updateOne.update.$set;
    expect(set).toMatchObject({ status: 'cancelled', cancelledAt: now });
    expect(set.metadata).toMatchObject({
      transactionId: 'tx-1', otherEvidence: 'keep-me',
      purgeDisposition: { transactionId: 'tx-1', receiptNumber: 'RCP-1',
        developerId: 'developer-1', reason: 'invalid test transaction', disposition: 'cancelled_queued' },
    });
    expect(set).not.toHaveProperty('message');
    expect(set).not.toHaveProperty('providerResponse');
    expect(set.metadata.purgeDisposition).toBeDefined();
  });
  test('removes one credit and rebases later credits and debits', () => {
    const rows = [
      { _id: 'credit-50', timestamp: new Date('2026-12-01T08:00:00Z'), amount: 50, runningBalance: 50, type: 'MILK_CREDIT' },
      { _id: 'credit-100', timestamp: new Date('2026-12-02T08:00:00Z'), amount: 100, runningBalance: 150, type: 'MILK_CREDIT' },
      { _id: 'debit-30', timestamp: new Date('2026-12-03T08:00:00Z'), amount: -30, runningBalance: 120, type: 'FEED_DEBIT' },
    ];
    const result = buildLedgerReplay({ ledgerRows: rows, removeLedgerIds: ['credit-50'],
      farmer: { currentBalance: 120, lastLedgerId: 'debit-30' } });
    expect(result.blockers).toHaveLength(0);
    expect(result.finalBalance).toBe(70);
    expect(result.rowsToUpdate.map((row) => row.newRunningBalance)).toEqual([100, 70]);
    expect(result.finalLedgerId).toBe('debit-30');
  });

  test('preserves cash feed sales as non-wallet ledger events while rebasing later wallet rows', () => {
    const rows = [
      { _id: 'credit-50', timestamp: new Date('2026-12-01T08:00:00Z'), amount: 50, runningBalance: 50, type: 'MILK_CREDIT' },
      { _id: 'cash-sale-20', timestamp: new Date('2026-12-02T08:00:00Z'), amount: 20, runningBalance: 50, type: 'FEED_CASH_SALE' },
      { _id: 'credit-100', timestamp: new Date('2026-12-03T08:00:00Z'), amount: 100, runningBalance: 150, type: 'MILK_CREDIT' },
      { _id: 'cash-sale-after-wallet', timestamp: new Date('2026-12-04T08:00:00Z'), amount: 5, runningBalance: 150, type: 'FEED_CASH_SALE' },
    ];
    const result = buildLedgerReplay({ ledgerRows: rows, removeLedgerIds: ['credit-50'],
      farmer: { currentBalance: 150, lastLedgerId: 'credit-100' } });
    expect(result.blockers).toHaveLength(0);
    expect(result.finalBalance).toBe(100);
    expect(result.finalLedgerId).toBe('credit-100');
    expect(result.rowsToUpdate.map((row) => row.newRunningBalance)).toEqual([0, 100, 100]);
    expect(result.rowsToUpdate.some((row) => row.updateAmount)).toBe(false);
  });

  test('blocks a pre-existing running-balance chain mismatch instead of silently repairing it', () => {
    const rows = [
      { _id: 'credit-50', timestamp: new Date('2026-12-01T08:00:00Z'), amount: 50, runningBalance: 50, type: 'MILK_CREDIT' },
      { _id: 'credit-100', timestamp: new Date('2026-12-02T08:00:00Z'), amount: 100, runningBalance: 155, type: 'MILK_CREDIT' },
      { _id: 'debit-30', timestamp: new Date('2026-12-03T08:00:00Z'), amount: -30, runningBalance: 125, type: 'FEED_DEBIT' },
    ];
    const result = buildLedgerReplay({ ledgerRows: rows, removeLedgerIds: ['credit-50'],
      farmer: { currentBalance: 125, lastLedgerId: 'debit-30' } });
    expect(result.blockers.map((row) => row.code)).toContain('LEDGER_CHAIN_MISMATCH');
    expect(result.originalChainMismatchCount).toBe(2);
  });

  test('reduces a shared rate-adjustment credit while preserving other entries', () => {
    const rows = [
      { _id: 'target-credit', timestamp: new Date('2026-12-01T08:00:00Z'), amount: 50, runningBalance: 50, type: 'MILK_CREDIT' },
      { _id: 'shared-adjustment', timestamp: new Date('2026-12-02T08:00:00Z'), amount: 30, runningBalance: 80,
        type: 'MANUAL_ADJUSTMENT', metadata: { transactionCount: 2 } },
      { _id: 'later-debit', timestamp: new Date('2026-12-03T08:00:00Z'), amount: -10, runningBalance: 70, type: 'FEED_DEBIT' },
    ];
    const result = buildLedgerReplay({ ledgerRows: rows, removeLedgerIds: ['target-credit'],
      amountOverrides: new Map([['shared-adjustment', { amount: 20, transactionCount: 1 }]]),
      farmer: { currentBalance: 70, lastLedgerId: 'later-debit' } });
    expect(result.blockers).toHaveLength(0);
    expect(result.finalBalance).toBe(10);
    expect(result.rowsToUpdate.map((row) => [row.newAmount, row.newRunningBalance, row.newTransactionCount]))
      .toEqual([[20, 20, 1], [-10, 10, null]]);
  });

  test('blocks when the farmer balance projection does not match the current last ledger row', () => {
    const rows = [
      { _id: 'credit-50', timestamp: new Date('2026-12-01T08:00:00Z'), amount: 50, runningBalance: 50, type: 'MILK_CREDIT' },
      { _id: 'credit-100', timestamp: new Date('2026-12-02T08:00:00Z'), amount: 100, runningBalance: 150, type: 'MILK_CREDIT' },
    ];
    const result = buildLedgerReplay({ ledgerRows: rows, removeLedgerIds: ['credit-50'],
      farmer: { currentBalance: 149, lastLedgerId: 'credit-100' } });
    expect(result.blockers.map((row) => row.code)).toContain('FARMER_BALANCE_PROJECTION_MISMATCH');
  });
});

describe('porter litre precision during purge', () => {
  test('preserves three decimal places when reversing collection volume', () => {
    expect(round3(20.567)).toBe(20.567);
    expect(round3(31.134 - 20.567)).toBe(10.567);
  });
});

describe('transaction-specific milk-rate adjustment reversal', () => {
  const ledgerRow = { _id: 'shared-adjustment', type: 'MANUAL_ADJUSTMENT', amount: 30,
    cooperativeId: 'coop-1', farmerId: 'farmer-1', metadata: { source: 'MILK_RATE_RECONCILIATION',
      reconciliationId: 'recon-1', transactionCount: 2 } };
  const target = { _id: 'adjustment-1', cooperativeId: 'coop-1', farmerId: 'farmer-1',
    transactionId: 'transaction-1', reconciliationId: 'recon-1', ledgerId: 'shared-adjustment', amount: 10 };
  const other = { _id: 'adjustment-2', cooperativeId: 'coop-1', farmerId: 'farmer-1',
    transactionId: 'transaction-2', reconciliationId: 'recon-1', ledgerId: 'shared-adjustment', amount: 20 };

  test('reduces a shared credit only by the selected transaction adjustment', () => {
    const result = planMilkRateAdjustmentReversal({ targetAdjustments: [target], adjustmentPeers: [target, other],
      farmerLedgerRows: [ledgerRow], linkedLedgerRows: [], cooperativeId: 'coop-1', farmerId: 'farmer-1' });
    expect(result.blockers).toHaveLength(0);
    expect(result.amountOverrides.get('shared-adjustment')).toEqual({ amount: 20, transactionCount: 1 });
    expect(result.ledgerRowsToDelete).toHaveLength(0);
    expect(result.ledgerChanges[0]).toMatchObject({ removedAmount: 10, oldAmount: 30, newAmount: 20,
      oldTransactionCount: 2, newTransactionCount: 1 });
  });

  test('removes the shared ledger row only when no adjustment records remain', () => {
    const finalAdjustmentLedger = { ...ledgerRow, amount: 10, metadata: { ...ledgerRow.metadata, transactionCount: 1 } };
    const result = planMilkRateAdjustmentReversal({ targetAdjustments: [target], adjustmentPeers: [target],
      farmerLedgerRows: [finalAdjustmentLedger], linkedLedgerRows: [], cooperativeId: 'coop-1', farmerId: 'farmer-1' });
    expect(result.blockers).toHaveLength(0);
    expect(result.ledgerRowsToDelete.map(row => row._id)).toEqual(['shared-adjustment']);
    expect(result.amountOverrides.size).toBe(0);
  });

  test('blocks when the shared ledger credit does not reconcile to its adjustment rows', () => {
    const inconsistent = { ...ledgerRow, amount: 35 };
    const result = planMilkRateAdjustmentReversal({ targetAdjustments: [target], adjustmentPeers: [target, other],
      farmerLedgerRows: [inconsistent], linkedLedgerRows: [], cooperativeId: 'coop-1', farmerId: 'farmer-1' });
    expect(result.blockers.map(row => row.code)).toContain('MILK_RATE_ADJUSTMENT_LEDGER_MISMATCH');
  });
});
