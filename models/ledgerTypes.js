// models/ledgerTypes.js
//
// This is the single source of truth for which ledger entry types exist and
// how they affect a farmer's wallet. Any service that writes to the Ledger
// (milk credit, feed deduction, loans, interest, penalties, manual
// adjustments, bonuses, settlement...) must add new types HERE first.
//
// If a new type is introduced in some other service without being added to
// this file, settlementService will silently exclude it from netPayable —
// exactly the class of bug this file exists to prevent.

// Types that increase a farmer's wallet, stored with a positive amount.
const CREDIT_TYPES = ['MILK_CREDIT', 'BONUS'];

// Balance-funded feed return credit. It is a wallet credit (positive amount)
// but is attributed through the feed recovery subledger, not as milk earnings.
const FEED_REVERSAL_CREDIT_TYPES = ['FEED_REVERSAL_CREDIT'];

// Types that decrease a farmer's wallet, stored with a negative amount.
const DEBIT_TYPES = ['FEED_DEBIT', 'LOAN', 'INTEREST', 'PENALTY'];

// Types whose stored sign is trusted as-is (can be positive or negative).
const SIGNED_TYPES = ['MANUAL_ADJUSTMENT'];

// Structural / non-economic types — never counted twice into a settlement's
// netPayable, but still valid ledger rows.
const SETTLEMENT_TYPES = ['SETTLEMENT'];
const OTHER_TYPES = ['FEED_CASH_SALE', 'PAYMENT'];

// A REVERSAL is not "structural" — it economically undoes a settleable entry
// (e.g. an incorrectly posted FEED_DEBIT) and is stored with the sign needed
// to cancel that entry out. If it's excluded from settlement math, the
// original mistake it was meant to correct still gets settled as if the
// reversal never happened. So it's trusted-signed, same as MANUAL_ADJUSTMENT.
const REVERSAL_TYPES = ['REVERSAL'];

const ALL_TYPES = [
  ...CREDIT_TYPES,
  ...FEED_REVERSAL_CREDIT_TYPES,
  ...DEBIT_TYPES,
  ...SIGNED_TYPES,
  ...REVERSAL_TYPES,
  ...SETTLEMENT_TYPES,
  ...OTHER_TYPES,
];

// Legacy settleable set. V2 settlement calculations use MILK_EARNING_TYPES
// and OTHER_DEDUCTION_TYPES below; feed recovery is driven exclusively by
// FeedRecoveryAllocation records, never by summing FEED_DEBIT ledger rows.
const SETTLEABLE_TYPES = [...CREDIT_TYPES, ...DEBIT_TYPES, ...SIGNED_TYPES, ...REVERSAL_TYPES];

// Ledger types that belong to the calendar milk settlement entitlement.
const MILK_EARNING_TYPES = ['MILK_CREDIT', 'BONUS', 'MANUAL_ADJUSTMENT', 'REVERSAL'];
// Non-feed deductions assigned to the settlement month.
const OTHER_DEDUCTION_TYPES = ['LOAN', 'INTEREST', 'PENALTY'];
// Feed-side wallet/journal types. FEED_CASH_SALE is legacy/non-wallet.
const FEED_TYPES = ['FEED_DEBIT', 'FEED_REVERSAL_CREDIT', 'FEED_CASH_SALE'];

// Authoritative wallet membership. Wallet rows are signed economic movements;
// SETTLEMENT is the wallet-to-disbursement transfer row. Legacy FEED_CASH_SALE
// and PAYMENT rows are reporting/audit records, never wallet movements.
const WALLET_TYPES = [
  ...SETTLEABLE_TYPES,
  ...FEED_REVERSAL_CREDIT_TYPES,
  ...SETTLEMENT_TYPES,
];
const NON_WALLET_TYPES = [...OTHER_TYPES];

const isWalletLedgerType = (type) => WALLET_TYPES.includes(type);
const isNonWalletLedgerType = (type) => NON_WALLET_TYPES.includes(type);

// Coerce a ledger row (or type + amount) into its signed wallet movement.
// Non-wallet rows contribute zero and are ignored by wallet arithmetic.
const getWalletMovementAmount = (typeOrRow, maybeAmount) => {
  let type;
  let amount;
  if (typeOrRow && typeof typeOrRow === 'object') {
    type = typeOrRow.type;
    amount = typeOrRow.amount;
  } else {
    type = typeOrRow;
    amount = maybeAmount;
  }
  if (!isWalletLedgerType(type)) return 0;
  const value = Number(amount);
  return Number.isFinite(value) ? value : 0;
};

const classifyLedgerType = (type) => {
  if (isWalletLedgerType(type)) {
    return {
      type,
      affectsWallet: true,
      category: SETTLEMENT_TYPES.includes(type)
        ? 'settlement'
        : FEED_REVERSAL_CREDIT_TYPES.includes(type)
          ? 'feed_credit'
          : DEBIT_TYPES.includes(type)
            ? 'debit'
            : CREDIT_TYPES.includes(type)
              ? 'credit'
              : 'signed',
    };
  }
  return { type, affectsWallet: false, category: 'non_wallet' };
};

module.exports = {
  CREDIT_TYPES,
  FEED_REVERSAL_CREDIT_TYPES,
  DEBIT_TYPES,
  SIGNED_TYPES,
  REVERSAL_TYPES,
  SETTLEMENT_TYPES,
  OTHER_TYPES,
  ALL_TYPES,
  SETTLEABLE_TYPES,
  MILK_EARNING_TYPES,
  OTHER_DEDUCTION_TYPES,
  FEED_TYPES,
  WALLET_TYPES,
  NON_WALLET_TYPES,
  isWalletLedgerType,
  isNonWalletLedgerType,
  getWalletMovementAmount,
  classifyLedgerType,
};
