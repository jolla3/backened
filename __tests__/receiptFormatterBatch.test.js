const receiptFormatter = require('../utils/receiptFormatter');

describe('formatMilkBatchReceipt', () => {
  it('formats one cumulative SMS and a detailed printable date/shift statement', () => {
    const result = receiptFormatter.formatMilkBatchReceipt({
      cooperativeName: 'Example Cooperative',
      receiptNumber: 'AB12CD34',
      farmerName: 'Farmer Example',
      farmerCode: 'F001',
      entries: [
        { collectionDate: '2026-12-01', collectionShift: 'AM', litres: 20.5, payout: 820 },
        { collectionDate: '2026-12-02', collectionShift: 'PM', litres: 18.75, payout: 843.75 },
      ],
      totalLitres: 39.25,
      totalPayout: 1663.75,
      walletBalance: 1763.75,
      startDate: '2026-12-01',
      endDate: '2026-12-02',
    });

    expect(result.sms).toContain('2 deliveries: 39.25L');
    expect(result.sms).toContain('Earned');
    expect(result.sms).toContain('Wallet');
    expect(result.sms).not.toContain('20.50 L');
    expect(result.printable).toContain('2026-12-01 AM: 20.50 L');
    expect(result.printable).toContain('2026-12-02 PM: 18.75 L');
    expect(result.printable).toContain('Total milk: 39.25 L');
    expect(result.printable).toContain('Total earned:');
  });
});
