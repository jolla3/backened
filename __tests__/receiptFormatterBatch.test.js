const receiptFormatter = require('../utils/receiptFormatter');

describe('formatMilkBatchReceipt', () => {
  const input = {
    cooperativeName: 'Example Cooperative',
    receiptNumber: 'AB12CD34',
    transactionReference: 'batch-uuid-1',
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
  };

  it('formats one cumulative SMS and a detailed printable date/shift statement', () => {
    const result = receiptFormatter.formatMilkBatchReceipt(input);

    expect(result.sms).toContain('2 deliveries: 39.25L');
    expect(result.sms).toContain('Earned');
    expect(result.sms).toContain('Wallet');
    expect(result.sms).not.toContain('20.50 L');
    expect(result.printable).toContain('2026-12-01 AM: 20.50 L');
    expect(result.printable).toContain('2026-12-02 PM: 18.75 L');
    expect(result.printable).toContain('Total milk: 39.25 L');
    expect(result.printable).toContain('Total earned:');
    expect(result.printable.split('\n').every((line) => line.length <= 32)).toBe(true);
  });

  it('returns the canonical batch statement document and original/reprint copies', () => {
    const result = receiptFormatter.formatMilkBatchReceipt({
      ...input,
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });

    expect(result.document).toMatchObject({
      schemaVersion: 'dairyhub.receipt/v1',
      receiptType: 'batch_statement',
      copy: 'ORIGINAL',
      receiptNumber: 'AB12CD34',
      transactionReference: 'batch-uuid-1',
      farmerName: 'Farmer Example',
      farmerCode: 'F001',
      entryCount: 2,
      totalLitres: 39.25,
      totalPayout: 1663.75,
      walletBalance: 1763.75,
      startDate: '2026-12-01',
      endDate: '2026-12-02',
    });
    expect(result.document.entries).toHaveLength(2);
    expect(result.document.entries[0]).toMatchObject({
      collectionDate: '2026-12-01',
      collectionShift: 'AM',
      litres: 20.5,
      payout: 820,
    });
    expect(result.copies.original).toContain('COPY: ORIGINAL');
    expect(result.copies.reprint).toContain('COPY: REPRINT');
    expect(result.printable).toBe(result.copies.original);

    const reprint = receiptFormatter.formatMilkBatchReceipt({ ...input, isReprint: true });
    expect(reprint.document.copy).toBe('REPRINT');
    expect(reprint.printable).toBe(reprint.copies.reprint);
    expect(reprint.printable).not.toContain('COPY: ORIGINAL');
  });
});
