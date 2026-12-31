/**
 * Receipt Formatter – pure formatting only.
 * No database calls, no business logic, no side effects.
 */

const THERMAL_WIDTH = 32;
const SEPARATOR = '-'.repeat(THERMAL_WIDTH);
const RECEIPT_SCHEMA_VERSION = 'dairyhub.receipt/v1';
const COPY = Object.freeze({ ORIGINAL: 'ORIGINAL', REPRINT: 'REPRINT' });

// ─── Cooperative helpers ────────────────────────────────────

/**
 * Human-readable short name for SMS / printable receipts.
 * Deterministic and generic – never hard-coded.
 *
 * Examples:
 *   "ITHITU DAIRY CO-OP SOCIETY LTD"     → "ITHITU DAIRY"
 *   "MERU FARMERS COOPERATIVE SOCIETY"   → "MERU FARMERS"
 *   "KIRINYAGA DAIRY FARMERS CO-OP LTD"  → "KIRINYAGA DAIRY"
 */
function getCooperativeShortName(cooperativeName) {
  if (!cooperativeName || typeof cooperativeName !== 'string') return 'COOP';

  let name = cooperativeName
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

  // Remove common legal / organisational suffixes
  const suffixes = [
    /\bLIMITED\b/g,
    /\bLTD\b\.?/g,
    /\bPLC\b/g,
    /\bCOMPANY\b/g,
    /\bCO\.?\b/g,
    /\bCOOPERATIVE\b/g,
    /\bCO-OPERATIVE\b/g,
    /\bCO-OP\b/g,
    /\bSOCIETY\b/g,
    /\bS\.?C\.?\b/g,
  ];

  for (const re of suffixes) {
    name = name.replace(re, ' ');
  }

  name = name.replace(/\s+/g, ' ').trim();
  const tokens = name.split(' ').filter(Boolean);

  if (tokens.length === 0) return 'COOP';
  if (tokens.length === 1) return tokens[0];

  // Keep meaningful second token (DAIRY, FARMERS, etc.)
  const identityWords = new Set(['DAIRY', 'FARMERS', 'FARMER', 'MILK', 'UNION']);
  if (tokens.length >= 2 && identityWords.has(tokens[1])) {
    return `${tokens[0]} ${tokens[1]}`;
  }

  // Fallback: first token only
  return tokens[0];
}

/**
 * Exactly 3 uppercase alphabetic characters.
 * Deterministic. Never random. Never contains numbers.
 */
function getCooperativePrefix(cooperativeName) {
  const short = getCooperativeShortName(cooperativeName).replace(/[^A-Z]/g, '');

  if (short.length >= 3) return short.slice(0, 3);
  if (short.length === 2) return short + short[0];
  if (short.length === 1) return short.repeat(3);
  return 'XXX';
}

// ─── Currency ───────────────────────────────────────────────

const formatCurrency = (amount) => {
  const n = Number(amount);
  if (!Number.isFinite(n)) return 'KES 0.00';
  return `KES ${n.toLocaleString('en-KE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const formatSmsCurrency = (amount) => {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return 'KES 0';

  const abs = Math.abs(Math.round(n));
  const formatted = abs.toLocaleString('en-KE');

  if (n < 0) {
    return `-KES ${formatted}`;   // clearer than "KES -18,650"
  }
  return `KES ${formatted}`;
};

// Keep milk quantities consistent across SMS and printed receipts. Values are
// stored as JavaScript numbers, so always format at the receipt boundary.
const formatMilkQuantity = (amount) => Number(amount || 0).toFixed(2);
// ─── Defensive date helpers (Africa/Nairobi) ────────────────

function isValidDate(d) {
  return d instanceof Date && !isNaN(d.getTime());
}

const formatDate = (date) => {
  try {
    const d = date instanceof Date ? date : new Date(date);
    if (!isValidDate(d)) return '';
    return new Intl.DateTimeFormat('en-KE', {
      timeZone: 'Africa/Nairobi',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d);
  } catch {
    return '';
  }
};

const formatCollectionDate = (dateInput) => {
  if (dateInput == null || dateInput === '') return '';
  try {
    let d;
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      const [y, m, day] = dateInput.split('-').map(Number);
      d = new Date(Date.UTC(y, m - 1, day)); // preserve calendar day
    } else {
      d = new Date(dateInput);
    }
    if (!isValidDate(d)) return String(dateInput);
    return new Intl.DateTimeFormat('en-KE', {
      timeZone: 'Africa/Nairobi',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(d);
  } catch {
    return String(dateInput);
  }
};

const formatSmsDate = (dateInput) => {
  if (dateInput == null || dateInput === '') return '';
  try {
    let d;
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      const [y, m, day] = dateInput.split('-').map(Number);
      d = new Date(Date.UTC(y, m - 1, day));
    } else {
      d = new Date(dateInput);
    }
    if (!isValidDate(d)) return '';
    return new Intl.DateTimeFormat('en-KE', {
      timeZone: 'Africa/Nairobi',
      day: 'numeric',
      month: 'short',
    }).format(d);
  } catch {
    return '';
  }
};

const formatSmsTime = (timeInput) => {
  if (timeInput == null || timeInput === '') return '';
  try {
    if (timeInput instanceof Date) {
      if (!isValidDate(timeInput)) return '';
      return new Intl.DateTimeFormat('en-KE', {
        timeZone: 'Africa/Nairobi',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }).format(timeInput);
    }

    const value = String(timeInput).trim();
    const match = value.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (match) {
      let hour = Number(match[1]);
      const minute = Number(match[2]);
      if (hour > 23 || minute > 59) return '';
      const suffix = hour >= 12 ? 'PM' : 'AM';
      const displayHour = hour % 12 || 12;
      return `${displayHour}:${String(minute).padStart(2, '0')} ${suffix}`;
    }

    const d = new Date(value);
    if (!isValidDate(d)) return '';
    return new Intl.DateTimeFormat('en-KE', {
      timeZone: 'Africa/Nairobi',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(d);
  } catch {
    return '';
  }
};

// ─── Product & quantity helpers ─────────────────────────────

function compactProductName(name, maxLen = 18) {
  if (!name) return 'Item';
  let s = String(name).replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const parts = s.split(' ');
  if (parts.length > 1) {
    const candidate = parts.slice(0, 2).join(' ');
    if (candidate.length <= maxLen) return candidate;
  }
  return s.slice(0, maxLen - 1) + '…';
}

/**
 * Safe quantity + unit formatting.
 * Prefer "25 kg" over "25kg". Never produce "25 kg kg".
 */
function formatQuantity(quantity, unit) {
  const q = quantity != null && quantity !== '' ? String(quantity).trim() : '';
  const u = unit != null && unit !== '' ? String(unit).trim() : '';
  if (!q && !u) return '';
  if (!u) return q;
  if (!q) return u;
  return `${q} ${u}`;
}

// ─── Farmer line helper ─────────────────────────────────────

function buildFarmerLine(farmerName, farmerCode) {
  const name = (farmerName || '').trim();
  const code = (farmerCode || '').trim();

  if (name && code) return `${name} #${code}`;
  if (name) return name;
  if (code) return `Farmer #${code}`;
  return 'Farmer';
}

function wrapThermalText(value, width = THERMAL_WIDTH) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];

  const lines = [];
  let current = '';
  for (const word of normalized.split(' ')) {
    if (word.length > width) {
      if (current) { lines.push(current); current = ''; }
      for (let index = 0; index < word.length; index += width) {
        lines.push(word.slice(index, index + width));
      }
    } else if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ' ' + word;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function formatThermalAmount(amount) {
  const value = Number(amount ?? 0);
  if (!Number.isFinite(value)) return '0';
  return value.toLocaleString('en-KE', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function formatThermalDate(dateInput) {
  if (dateInput == null || dateInput === '') return '';
  try {
    let date;
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      const [y, m, d] = dateInput.split('-').map(Number);
      date = new Date(Date.UTC(y, m - 1, d, 9));
    } else {
      date = dateInput instanceof Date ? dateInput : new Date(dateInput);
    }
    if (!isValidDate(date)) return '';
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Nairobi',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date).replace(/,/g, '');
  } catch {
    return '';
  }
}

function formatThermalFeedItem(item = {}) {
  const name = String(item.productName || item.name || 'Item').replace(/\s+/g, ' ').trim();
  const quantity = formatQuantity(item.quantity, item.unit);
  const quantityNumber = Number(item.quantity || 0);
  const unitPrice = Number(item.unitPrice || 0);
  const lineTotal = Number(item.lineTotal != null ? item.lineTotal : quantityNumber * unitPrice);
  const details = [
    quantity,
    '@' + formatThermalAmount(unitPrice) + '=' + formatThermalAmount(lineTotal),
  ].filter(Boolean).join(' ');

  if (!details) return wrapThermalText(name);
  if (name.length + 1 + details.length <= THERMAL_WIDTH) return [name + ' ' + details];

  // Preserve the full product name when a single combined row will not fit.
  return wrapThermalText(name).concat(wrapThermalText(details));
}
// ─── Milk receipt ───────────────────────────────────────────

const formatMilkReceipt = ({
  cooperativeName,
  receiptNumber,
  farmerName,
  farmerCode,
  litres,
  rate,
  payout,
  walletBalance,
  cumulativeMilk,          // standardised name
  collectionDate,
  collectionShift,
  isReprint = false,
}) => {
  const milk = Number(litres || 0);
  const cumulative = Number(cumulativeMilk || 0);
  const hasWalletBalance = walletBalance != null && walletBalance !== '' && Number.isFinite(Number(walletBalance));
  const walletBalanceValue = hasWalletBalance ? Number(walletBalance) : null;
  const rateValue = rate != null && rate !== '' && Number.isFinite(Number(rate)) ? Number(rate) : null;
  const shortName = getCooperativeShortName(cooperativeName);
  const farmerLine = buildFarmerLine(farmerName, farmerCode);

  const when = [formatSmsDate(collectionDate), collectionShift]
    .filter(Boolean)
    .join(' ');

  const sms = [
    shortName,
    farmerLine,
    receiptNumber || '',
    `Milk ${formatMilkQuantity(milk)}L Earned ${formatSmsCurrency(payout)}`,
    `Month ${formatMilkQuantity(cumulative)}L Wallet ${hasWalletBalance ? formatSmsCurrency(walletBalanceValue) : 'N/A'}`,
    when,
  ]
    .filter(Boolean)
    .join('\n');

  const renderMilkText = (copy) => {
    const receiptMeta = [receiptNumber || 'N/A', when].filter(Boolean).join(' · ');
    return [
      ...wrapThermalText(shortName),
      'MILK RECEIPT',
      `COPY: ${copy}`,
      ...wrapThermalText(receiptMeta),
      ...wrapThermalText(farmerLine),
      SEPARATOR,
      'MILK ' + formatMilkQuantity(milk) + ' L',
      'MONTH ' + formatMilkQuantity(cumulative) + ' L',
      'EARNED KES ' + formatThermalAmount(payout),
      'WALLET KES ' + (hasWalletBalance ? formatThermalAmount(walletBalanceValue) : 'N/A'),
      SEPARATOR,
      'Thank you.',
    ].join('\n');
  };

  const copies = {
    original: renderMilkText(COPY.ORIGINAL),
    reprint: renderMilkText(COPY.REPRINT),
  };
  const copy = isReprint ? COPY.REPRINT : COPY.ORIGINAL;
  const printable = isReprint ? copies.reprint : copies.original;
  const document = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    receiptType: 'milk_collection',
    copy,
    receiptNumber: receiptNumber || null,
    transactionReference: receiptNumber || null,
    cooperativeName: shortName,
    farmerName: farmerName || '',
    farmerCode: farmerCode || '',
    currency: 'KES',
    litres: milk,
    rate: rateValue,
    cumulativeLitres: cumulative,
    payout: Number(payout || 0),
    walletBalance: walletBalanceValue,
    collectionDate: collectionDate || null,
    collectionShift: collectionShift || null,
  };

  return { sms, printable, document, copies, smsLength: sms.length, isReprint: Boolean(isReprint) };
};

// ─── Missed-collection batch receipt ────────────────────────

const formatMilkBatchReceipt = ({
  cooperativeName,
  receiptNumber,
  transactionReference,
  farmerName,
  farmerCode,
  entries = [],
  totalLitres,
  totalPayout,
  walletBalance,
  startDate,
  endDate,
  issuedAt,
  isReprint = false,
}) => {
  const shortName = getCooperativeShortName(cooperativeName);
  const farmerLine = buildFarmerLine(farmerName, farmerCode);
  const litres = Number(totalLitres || 0);
  const payout = Number(totalPayout || 0);
  const normalizedEntries = (entries || []).map((entry) => ({
    collectionDate: entry.collectionDate || null,
    collectionShift: entry.collectionShift || null,
    litres: Number(entry.litres || 0),
    rate: entry.rate != null ? Number(entry.rate) : null,
    payout: Number(entry.payout || 0),
    receiptNumber: entry.receiptNum || entry.receiptNumber || null,
    transactionReference: entry.transactionId ? String(entry.transactionId) : null,
  }));

  const sms = [
    shortName,
    farmerLine,
    `Missed collections ${startDate} to ${endDate}`,
    `${normalizedEntries.length} deliveries: ${litres.toFixed(2)}L`,
    `Earned ${formatSmsCurrency(payout)}`,
    `Wallet ${formatSmsCurrency(walletBalance)}`,
    receiptNumber ? `Batch ${receiptNumber}` : '',
  ].filter(Boolean).join('\n');

  const renderBatchText = (copy) => {
    const detailLines = normalizedEntries.flatMap((entry) => [
      ...wrapThermalText(`${entry.collectionDate} ${entry.collectionShift}: ${entry.litres.toFixed(2)} L`),
      ...wrapThermalText(`Earned ${formatCurrency(entry.payout)}`),
    ]);
    return [
      ...wrapThermalText(shortName),
      'MISSED COLLECTION SUMMARY',
      `COPY: ${copy}`,
      ...wrapThermalText(`Farmer: ${farmerName || ''}`),
      ...wrapThermalText(`Code: ${farmerCode || ''}`),
      ...wrapThermalText(`Batch reference: ${receiptNumber || 'N/A'}`),
      ...wrapThermalText(`Period: ${startDate} to ${endDate}`),
      SEPARATOR,
      ...detailLines,
      SEPARATOR,
      ...wrapThermalText(`Total milk: ${litres.toFixed(2)} L`),
      ...wrapThermalText(`Total earned: ${formatCurrency(payout)}`),
      ...wrapThermalText(`Wallet balance: ${formatCurrency(walletBalance)}`),
      SEPARATOR,
      'Thank you.',
    ].join('\n');
  };

  const copies = {
    original: renderBatchText(COPY.ORIGINAL),
    reprint: renderBatchText(COPY.REPRINT),
  };
  const copy = isReprint ? COPY.REPRINT : COPY.ORIGINAL;
  const printable = isReprint ? copies.reprint : copies.original;
  const document = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    receiptType: 'batch_statement',
    copy,
    receiptNumber: receiptNumber || null,
    transactionReference: transactionReference ? String(transactionReference) : (receiptNumber || null),
    issuedAt: issuedAt ? new Date(issuedAt).toISOString() : null,
    cooperativeName: shortName,
    farmerName: farmerName || '',
    farmerCode: farmerCode || '',
    currency: 'KES',
    entries: normalizedEntries,
    entryCount: normalizedEntries.length,
    totalLitres: litres,
    totalPayout: payout,
    walletBalance: Number(walletBalance || 0),
    startDate: startDate || null,
    endDate: endDate || null,
  };

  return {
    sms,
    printable,
    document,
    copies,
    smsLength: sms.length,
    isReprint: Boolean(isReprint),
  };
};

// ─── Feed purchase receipt ──────────────────────────────────

const FEED_MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const formatFeedRecoveryPeriodLabel = (year, month, providedLabel) => {
  if (providedLabel) return String(providedLabel);
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return '';
  return `${FEED_MONTH_NAMES[m - 1]} ${y}`;
};

const formatFeedReceipt = ({
  cooperativeName,
  receiptNumber,
  farmerName,
  farmerCode,
  items = [],
  total,
  walletBalance,
  paymentMethod = 'balance',
  collectedBy,
  issuedAt,
  transactionReference,
  isReprint = false,
  feedAccountingModel = null,
  recoveryYear = null,
  recoveryMonth = null,
  recoveryPeriodLabel = null,
  outstandingFeedDebt = null,
}) => {
  const shortName = getCooperativeShortName(cooperativeName);
  const farmerLine = buildFarmerLine(farmerName, farmerCode);
  const isDeferredDebt = feedAccountingModel === 'DEFERRED_DEBT';
  const debtAmount = Number(
    outstandingFeedDebt != null ? outstandingFeedDebt : total
  ) || 0;
  const recoveryLabel = isDeferredDebt
    ? formatFeedRecoveryPeriodLabel(recoveryYear, recoveryMonth, recoveryPeriodLabel)
    : '';

  // Keep the SMS representation unchanged for existing Celcom notifications
  // and historical legacy balance-funded receipts. New deferred-debt sales
  // explicitly state that the wallet is unchanged and when debt is recovered.
  const itemLines = (items || []).map((item) => {
    const name = compactProductName(item.productName || item.name);
    const qtyLabel = formatQuantity(item.quantity, item.unit);
    return `${name} ${qtyLabel} @ ${formatSmsCurrency(item.unitPrice)}`.trim();
  });

  const sms = (isDeferredDebt
    ? [
        shortName,
        farmerLine,
        receiptNumber || '',
        ...itemLines,
        `Total ${formatSmsCurrency(total)}`,
        `Wallet unchanged ${formatSmsCurrency(walletBalance)}`,
        `Feed debt ${formatSmsCurrency(debtAmount)}`,
        recoveryLabel ? `Recover in ${recoveryLabel} settlement` : 'Recovery settlement pending',
      ]
    : [
        shortName,
        farmerLine,
        receiptNumber || '',
        ...itemLines,
        `Total ${formatSmsCurrency(total)}`,
        `Wallet ${formatSmsCurrency(walletBalance)}`,
      ])
    .filter(Boolean)
    .join('\n');

  const printableItemLines = (items || []).flatMap(formatThermalFeedItem);
  const issuedLine = formatThermalDate(issuedAt);
  const referenceLine = transactionReference
    ? wrapThermalText('TXN: ' + String(transactionReference).trim())
    : [];

  const renderFeedText = (copy) => [
    ...wrapThermalText(shortName),
    'FEED RECEIPT',
    `COPY: ${copy}`,
    ...wrapThermalText('RECEIPT: ' + (receiptNumber || 'N/A')),
    ...(issuedLine ? [issuedLine] : []),
    ...referenceLine,
    ...wrapThermalText(farmerLine),
    SEPARATOR,
    ...printableItemLines,
    SEPARATOR,
    'TOTAL KES ' + formatThermalAmount(total),
    ...(isDeferredDebt
      ? [
          'WALLET UNCHANGED KES ' + formatThermalAmount(walletBalance),
          'FEED DEBT KES ' + formatThermalAmount(debtAmount),
          ...(recoveryLabel
            ? wrapThermalText('RECOVERY: ' + recoveryLabel + ' settlement')
            : wrapThermalText('RECOVERY: settlement pending')),
        ]
      : [
          'PAID: ' + (paymentMethod === 'cash' ? 'CASH' : 'BALANCE'),
          ...(paymentMethod === 'cash' ? [] : ['WALLET KES ' + formatThermalAmount(walletBalance)]),
        ]),
    ...wrapThermalText('COLLECTED: ' + (String(collectedBy || '').trim() || 'Not captured')),
    'Thank you.',
  ].join('\n');

  const copies = {
    original: renderFeedText(COPY.ORIGINAL),
    reprint: renderFeedText(COPY.REPRINT),
  };
  const copy = isReprint ? COPY.REPRINT : COPY.ORIGINAL;
  const printable = isReprint ? copies.reprint : copies.original;
  const normalizedItems = (items || []).map((item) => {
    const quantity = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || 0);
    const lineTotal = Number(
      item.lineTotal != null ? item.lineTotal : quantity * unitPrice
    );
    return {
      productName: String(item.productName || item.name || 'Item'),
      quantity,
      unit: item.unit != null ? String(item.unit) : '',
      unitPrice,
      lineTotal: Number.isFinite(lineTotal) ? lineTotal : 0,
    };
  });
  const document = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    receiptType: 'feed_purchase',
    copy,
    receiptNumber: receiptNumber || null,
    transactionReference: transactionReference ? String(transactionReference) : null,
    issuedAt: issuedAt ? new Date(issuedAt).toISOString() : null,
    cooperativeName: shortName,
    farmerName: farmerName || '',
    farmerCode: farmerCode || '',
    currency: 'KES',
    items: normalizedItems,
    total: Number(total || 0),
    paymentMethod: paymentMethod === 'cash' ? 'cash' : 'balance',
    walletBalance: paymentMethod === 'cash' ? null : Number(walletBalance || 0),
    collectedBy: String(collectedBy || '').trim(),
    feedAccountingModel: isDeferredDebt
      ? 'DEFERRED_DEBT'
      : (paymentMethod === 'cash' ? 'CASH_SALE' : 'LEGACY_WALLET_DEBIT'),
    walletUnchanged: isDeferredDebt || paymentMethod === 'cash',
    outstandingFeedDebt: isDeferredDebt ? debtAmount : 0,
    recoveryPeriod: isDeferredDebt && recoveryLabel
      ? {
          year: Number.isInteger(Number(recoveryYear)) ? Number(recoveryYear) : null,
          month: Number.isInteger(Number(recoveryMonth)) ? Number(recoveryMonth) : null,
          label: recoveryLabel,
        }
      : null,
  };

  return {
    sms,
    printable,
    document,
    copies,
    smsLength: sms.length,
    isReprint: Boolean(isReprint),
  };
};

// ─── Deduction receipt ──────────────────────────────────────

const formatDeductionReceipt = ({
  cooperativeName,
  receiptNumber,
  farmerName,
  farmerCode,
  reason,
  amount,
  walletBalance,
  items = [],                 // multi-product preferred
  productName,                // legacy single-product
  quantity,
  unit,
  unitPrice,
}) => {
  const shortName = getCooperativeShortName(cooperativeName);
  const farmerLine = buildFarmerLine(farmerName, farmerCode);

  const reasonLabels = {
    feeds: 'Feed',
    debt: 'Debt',
    loan: 'Loan',
    interest: 'Interest',
    penalty: 'Penalty',
    other: 'Deduction',
  };
  const label = reasonLabels[reason] || 'Deduction';

  let productLines = [];

  if (Array.isArray(items) && items.length > 0) {
    productLines = items.map((item) => {
      const name = compactProductName(item.productName || item.name);
      const qtyLabel = formatQuantity(item.quantity, item.unit);
      return `${name} ${qtyLabel} @ ${formatSmsCurrency(item.unitPrice)}`.trim();
    });
  } else if (reason === 'feeds' && productName) {
    const name = compactProductName(productName, 24);
    const qtyLabel = formatQuantity(quantity, unit);
    productLines = [`${name} ${qtyLabel} @ ${formatSmsCurrency(unitPrice)}`.trim()];
  }

  const sms = [
    shortName,
    farmerLine,
    receiptNumber || '',
    ...productLines,
    productLines.length
      ? `Deducted ${formatSmsCurrency(amount)}`
      : `${label} ${formatSmsCurrency(amount)}`,
    `Wallet ${formatSmsCurrency(walletBalance)}`,
  ]
    .filter(Boolean)
    .join('\n');

  return { sms, smsLength: sms.length };
};

module.exports = {
  RECEIPT_SCHEMA_VERSION,
  COPY,
  getCooperativeShortName,
  getCooperativePrefix,
  formatCurrency,
  formatSmsCurrency,
  formatDate,
  formatCollectionDate,
  formatSmsDate,
  formatSmsTime,
  formatMilkReceipt,
  formatMilkBatchReceipt,
  formatFeedReceipt,
  formatDeductionReceipt,
  compactProductName,
  formatQuantity,
  buildFarmerLine,
};