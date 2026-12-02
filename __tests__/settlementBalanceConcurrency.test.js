jest.mock('../models/farmer', () => ({
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../models/ledger', () => ({
  findOne: jest.fn(),
}));

jest.mock('../models/ledgerTypes', () => ({
  DEBIT_TYPES: [],
  SIGNED_TYPES: [],
}));

const Farmer = require('../models/farmer');
const { createFarmerBalanceSnapshot } = require('../services/settlementMath');
const { updateFarmerBalance } = require('../utils/ledgerUtils');

describe('farmer settlement balance concurrency guard', () => {
  const session = { id: 'session-1' };
  let farmerState;

  beforeEach(() => {
    farmerState = {
      _id: 'farmer-1',
      cooperativeId: 'coop-1',
      currentBalance: 100.125,
      lastLedgerId: null,
    };

    Farmer.findOneAndUpdate.mockReset();
    Farmer.findOneAndUpdate.mockImplementation(async (filter, update, options) => {
      const matches =
        filter._id === farmerState._id &&
        filter.cooperativeId === farmerState.cooperativeId &&
        filter.currentBalance === farmerState.currentBalance;

      if (!matches) return null;

      const before = { ...farmerState };
      farmerState = { ...farmerState, ...update.$set };
      return options.returnDocument === 'before' ? before : { ...farmerState };
    });
  });

  it('keeps the exact stored value for concurrency checks and rounds only calculations', async () => {
    const snapshot = createFarmerBalanceSnapshot(farmerState.currentBalance);

    expect(snapshot).toEqual({
      rawBalance: 100.125,
      roundedBalance: 100.13,
    });

    const result = await updateFarmerBalance(
      farmerState._id,
      50.13,
      'ledger-1',
      session,
      {
        currentBalance: snapshot.rawBalance,
        cooperativeId: farmerState.cooperativeId,
      }
    );

    expect(result.currentBalance).toBe(100.125);
    expect(farmerState.currentBalance).toBe(50.13);
    expect(Farmer.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: 'farmer-1',
        currentBalance: 100.125,
        cooperativeId: 'coop-1',
      },
      {
        $set: {
          currentBalance: 50.13,
          lastLedgerId: 'ledger-1',
        },
      },
      {
        session,
        returnDocument: 'before',
      }
    );
  });

  it('rejects an update when another transaction changes the balance after the snapshot', async () => {
    const snapshot = createFarmerBalanceSnapshot(farmerState.currentBalance);

    // Simulate a committed write by another transaction after this snapshot was read.
    farmerState.currentBalance = 125.75;

    const result = await updateFarmerBalance(
      farmerState._id,
      50.13,
      'ledger-2',
      session,
      {
        currentBalance: snapshot.rawBalance,
        cooperativeId: farmerState.cooperativeId,
      }
    );

    expect(result).toBeNull();
    expect(farmerState.currentBalance).toBe(125.75);
    expect(farmerState.lastLedgerId).toBeNull();
  });

  it('rejects an update scoped to a different cooperative', async () => {
    const snapshot = createFarmerBalanceSnapshot(farmerState.currentBalance);

    const result = await updateFarmerBalance(
      farmerState._id,
      50.13,
      'ledger-3',
      session,
      {
        currentBalance: snapshot.rawBalance,
        cooperativeId: 'another-coop',
      }
    );

    expect(result).toBeNull();
    expect(farmerState.currentBalance).toBe(100.125);
  });

  it('rejects non-finite stored balances instead of building an unsafe snapshot', () => {
    expect(() => createFarmerBalanceSnapshot(Number.NaN)).toThrow(
      'Farmer balance is not a finite number'
    );
  });
});
