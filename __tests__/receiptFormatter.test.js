const { formatMilkReceipt, formatFeedReceipt } = require('../utils/receiptFormatter');

const linesOf = (receipt) => receipt.split('\n');

describe('Compact 32-column thermal receipt formatting', () => {
  it('prints a short milk receipt while leaving the SMS text unchanged', () => {
    const receipt = formatMilkReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'M-001',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      litres: 12,
      payout: 540,
      walletBalance: 1250,
      cumulativeMilk: 120,
      collectionDate: '2026-12-17',
      collectionShift: 'AM',
    });

    expect(receipt.sms).toBe([
      'MERU DAIRY',
      'Jane Farmer #F-100',
      'M-001',
      'Milk 12.00L Earned KES 540',
      'Month 120.00L Wallet KES 1,250',
      '17 Dec AM',
    ].join('\n'));
    expect(receipt.printable).toContain('MILK RECEIPT');
    expect(receipt.printable).toContain('MILK 12.00 L');
    expect(receipt.printable).toContain('MONTH 120.00 L');
    expect(receipt.printable).toContain('EARNED KES 540');
    expect(receipt.printable).toContain('WALLET KES 1,250');
    expect(receipt.printable).not.toMatch(/\n\n/);
    expect(linesOf(receipt.printable).every((line) => line.length <= 32)).toBe(true);
  });

  it('prints ordinary feed items on one compact line and preserves concise SMS', () => {
    const receipt = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-001',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [
        { productName: 'Dairy Meal', quantity: 2, unit: 'bag', unitPrice: 1800, lineTotal: 3600 },
        { productName: 'Calf Pellets', quantity: 1, unit: 'bag', unitPrice: 950, lineTotal: 950 },
      ],
      total: 4550,
      walletBalance: 7450,
      paymentMethod: 'balance',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });

    expect(receipt.sms).toBe([
      'MERU DAIRY',
      'Jane Farmer #F-100',
      'FDR-001',
      'Dairy Meal 2 bag @ KES 1,800',
      'Calf Pellets 1 bag @ KES 950',
      'Total KES 4,550',
      'Wallet KES 7,450',
    ].join('\n'));
    expect(receipt.printable).toContain('Dairy Meal 2 bag @1,800=3,600');
    expect(receipt.printable).toContain('Calf Pellets 1 bag @950=950');
    expect(receipt.printable).toContain('TOTAL KES 4,550');
    expect(receipt.printable).toContain('COLLECTED: Peter Receiver');
    expect(receipt.printable).not.toContain('Qty:');
    expect(receipt.printable).not.toContain('Unit price:');
    expect(receipt.printable).not.toContain('Line total:');
    expect(linesOf(receipt.printable).every((line) => line.length <= 32)).toBe(true);
  });

  it('does not print an unchanged wallet balance for cash feed purchases', () => {
    const receipt = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-002',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [{ productName: 'Dairy Meal', quantity: 1, unit: 'bag', unitPrice: 1800, lineTotal: 1800 }],
      total: 1800,
      walletBalance: 7450,
      paymentMethod: 'cash',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });

    expect(receipt.printable).toContain('PAID: CASH');
    expect(receipt.printable).not.toContain('WALLET KES');
  });

  it('wraps long product names without dropping line details or exceeding 32 columns', () => {
    const receipt = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-003',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [{
        productName: 'Premium Lactating Dairy Cattle Meal',
        quantity: 2,
        unit: 'bag',
        unitPrice: 1800,
        lineTotal: 3600,
      }],
      total: 3600,
      walletBalance: 3850,
      paymentMethod: 'balance',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });

    expect(receipt.printable.replace(/\n/g, ' ')).toContain('Premium Lactating Dairy Cattle Meal');
    expect(receipt.printable).toContain('2 bag @1,800=3,600');
    expect(linesOf(receipt.printable).every((line) => line.length <= 32)).toBe(true);
  });
});

describe('Canonical receipt contract (dairyhub.receipt/v1)', () => {
  it('returns authoritative milk document and separate original/reprint copies without changing SMS', () => {
    const receipt = formatMilkReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'M-009',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      litres: 12.5,
      payout: 562.5,
      walletBalance: 1812.5,
      cumulativeMilk: 132.5,
      collectionDate: '2026-12-17',
      collectionShift: 'AM',
    });
    expect(receipt.document.schemaVersion).toBe('dairyhub.receipt/v1');
    expect(receipt.document.receiptType).toBe('milk_collection');
    expect(receipt.document.copy).toBe('ORIGINAL');
    expect(receipt.document.litres).toBe(12.5);
    expect(receipt.document.payout).toBe(562.5);
    expect(receipt.document.cumulativeLitres).toBe(132.5);
    expect(receipt.copies.original).toContain('COPY: ORIGINAL');
    expect(receipt.copies.reprint).toContain('COPY: REPRINT');
    expect(receipt.printable).toBe(receipt.copies.original);
    expect(receipt.sms).toContain('Milk 12.50L Earned KES 563');
    expect(linesOf(receipt.copies.reprint).every((line) => line.length <= 32)).toBe(true);
    expect(receipt.copies.reprint).not.toContain('COPY: ORIGINAL');
  });

  it('returns snapshot-based feed document and copies while preserving legacy printable selection', () => {
    const original = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-009',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [{ productName: 'Dairy Meal', quantity: 2, unit: 'bag', unitPrice: 1800, lineTotal: 3600 }],
      total: 3600,
      walletBalance: 6400,
      paymentMethod: 'balance',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
      transactionReference: 'TX-900',
      isReprint: false,
    });
    expect(original.document.receiptType).toBe('feed_purchase');
    expect(original.document.copy).toBe('ORIGINAL');
    expect(original.document.transactionReference).toBe('TX-900');
    expect(original.document.total).toBe(3600);
    expect(original.document.items[0]).toMatchObject({
      productName: 'Dairy Meal',
      quantity: 2,
      unit: 'bag',
      unitPrice: 1800,
      lineTotal: 3600,
    });
    expect(original.document.collectedBy).toBe('Peter Receiver');
    expect(original.copies.original).toContain('COPY: ORIGINAL');
    expect(original.copies.reprint).toContain('COPY: REPRINT');
    expect(original.printable).toBe(original.copies.original);

    const reprint = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-009',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [{ productName: 'Dairy Meal', quantity: 2, unit: 'bag', unitPrice: 1800, lineTotal: 3600 }],
      total: 3600,
      walletBalance: 6400,
      paymentMethod: 'balance',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
      transactionReference: 'TX-900',
      isReprint: true,
    });
    expect(reprint.document.copy).toBe('REPRINT');
    expect(reprint.printable).toBe(reprint.copies.reprint);
    expect(reprint.printable).toContain('COPY: REPRINT');
  });

  it('emits null wallet balance for cash feed document', () => {
    const receipt = formatFeedReceipt({
      cooperativeName: 'Meru Dairy Cooperative',
      receiptNumber: 'FDR-010',
      farmerName: 'Jane Farmer',
      farmerCode: 'F-100',
      items: [{ productName: 'Dairy Meal', quantity: 1, unit: 'bag', unitPrice: 1800, lineTotal: 1800 }],
      total: 1800,
      walletBalance: 6400,
      paymentMethod: 'cash',
      collectedBy: 'Peter Receiver',
      issuedAt: new Date('2026-12-17T08:00:00.000Z'),
    });
    expect(receipt.document.paymentMethod).toBe('cash');
    expect(receipt.document.walletBalance).toBeNull();
  });
});
