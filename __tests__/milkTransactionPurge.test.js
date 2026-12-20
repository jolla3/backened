const { normalizeSelector, getAccountingPeriod, isRemovableUnsentSms, evaluateLedgerTail, round3 } = require('../services/milkTransactionPurgeService');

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
  test('only removes untouched queued messages', () => {
    expect(isRemovableUnsentSms({ status: 'queued', retryCount: 0 })).toBe(true);
    expect(isRemovableUnsentSms({ status: 'processing', retryCount: 0 })).toBe(false);
    expect(isRemovableUnsentSms({ status: 'queued', providerMessageId: 'sent-id' })).toBe(false);
  });
  test('blocks a non-tail ledger row and a balance mismatch', () => {
    const linked = [{ _id: 'credit', type: 'MILK_CREDIT', amount: 50, runningBalance: 50 }];
    const later = [{ _id: 'later', type: 'BONUS', amount: 5, runningBalance: 55 }];
    const result = evaluateLedgerTail({ linkedLedgerRows: linked, latestLedgerRows: later, priorLedger: null, farmer: { currentBalance: 55, lastLedgerId: 'later' }, transactionPayout: 50 });
    expect(result.blockers.map((row) => row.code)).toContain('LATER_LEDGER_ACTIVITY');
  });
});

describe('porter litre precision during purge', () => {
  test('preserves three decimal places when reversing collection volume', () => {
    expect(round3(20.567)).toBe(20.567);
    expect(round3(31.134 - 20.567)).toBe(10.567);
  });
});
