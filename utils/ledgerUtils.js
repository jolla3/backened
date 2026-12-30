const Farmer = require('../models/farmer');
const Ledger = require('../models/ledger');
const { WALLET_TYPES } = require('../models/ledgerTypes');

/**
 * Update a farmer's current balance and last ledger reference.
 * This is the ONLY function that should modify Farmer.currentBalance.
 *
 * @param {string} farmerId - Farmer ObjectId
 * @param {number} newBalance - New balance value
 * @param {string} ledgerId - Ledger entry ObjectId
 * @param {object|null} session - Mongoose session for transactions
 * @param {object} condition - Additional conditions (e.g., { currentBalance: previousBalance })
 * @returns {object|null} The updated farmer document, or null if no document matched
 */
const updateFarmerBalance = async (farmerId, newBalance, ledgerId, session = null, condition = {}, extraSet = {}) => {
  const update = { currentBalance: newBalance, lastLedgerId: ledgerId, ...extraSet };
  const filter = { _id: farmerId, ...condition };

  if (session) {
    const result = await Farmer.findOneAndUpdate(filter, { $set: update }, { session, returnDocument: 'before' });
    return result;
  } else {
    const result = await Farmer.findOneAndUpdate(filter, { $set: update }, { returnDocument: 'before' });
    return result;
  }
};

/**
 * Recalculate all farmer balances from the latest ledger entry.
 * Use this as a migration script.
 */
const recalculateAllFarmerBalances = async (cooperativeId = null) => {
  const match = cooperativeId ? { cooperativeId } : {};
  for (const farmer of await Farmer.find(match)
    .select('_id cooperativeId currentBalance lastLedgerId lastPostingSeq')
    .lean()) {
    const lastLedger = await Ledger.findOne({
      farmerId: farmer._id,
      type: { $in: WALLET_TYPES },
      ...(cooperativeId && { cooperativeId: farmer.cooperativeId || cooperativeId }),
    })
      .sort({ postingSeq: -1, timestamp: -1, _id: -1 })
      .lean();

    const targetBalance = lastLedger ? lastLedger.runningBalance : 0;
    const targetLedgerId = lastLedger ? lastLedger._id : null;
    const updated = await updateFarmerBalance(
      farmer._id,
      targetBalance,
      targetLedgerId,
      null,
      {
        ...(farmer.cooperativeId ? { cooperativeId: farmer.cooperativeId } : {}),
        currentBalance: farmer.currentBalance ?? null,
        lastLedgerId: farmer.lastLedgerId ?? null,
      },
      lastLedger && Number.isFinite(Number(lastLedger.postingSeq))
        ? { lastPostingSeq: Number(lastLedger.postingSeq) }
        : {}
    );
    if (!updated) {
      const error = new Error(
        `Farmer ${farmer._id} wallet projection changed during recalculation; retry with a fresh read.`
      );
      error.code = 'WALLET_CONCURRENCY_CONFLICT';
      throw error;
    }
  }
};

module.exports = { updateFarmerBalance, recalculateAllFarmerBalances };