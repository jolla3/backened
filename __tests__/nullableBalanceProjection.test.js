jest.mock('../models/transaction', () => ({ find: jest.fn(), findOne: jest.fn(), aggregate: jest.fn() }));
jest.mock('../models/farmer', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/porter', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/ledger', () => ({ find: jest.fn() }));
jest.mock('../models/zone', () => ({ find: jest.fn() }));
jest.mock('../services/transactionService', () => ({ getActiveRateVersion: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const Farmer = require('../models/farmer');
const Zone = require('../models/zone');
const { getActiveRateVersion } = require('../services/transactionService');
const posService = require('../services/posService');

const query = (value) => {
  const promise = Promise.resolve(value);
  const obj = {
    select: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    limit: jest.fn(() => obj),
    populate: jest.fn(() => obj),
    lean: jest.fn(() => promise),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  return obj;
};

describe('Nullable farmer balance projection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getActiveRateVersion.mockResolvedValue({
      rate: 50,
      rate_version_id: 'rv-1',
      effective_date: new Date('2026-12-01T00:00:00.000Z'),
    });
    Zone.find.mockReturnValue(query([]));
  });

  it('preserves missing balance as null and authoritative zero as 0 in farmer search', async () => {
    Farmer.find.mockReturnValue(query([
      { _id: 'f1', farmer_code: 'F1', name: 'No Balance', currentBalance: undefined },
      { _id: 'f2', farmer_code: 'F2', name: 'Zero Balance', currentBalance: 0 },
      { _id: 'f3', farmer_code: 'F3', name: 'Paid Balance', currentBalance: 125.5 },
    ]));

    const results = await posService.searchFarmersService('Farmer', 'coop-1');
    expect(results.map((f) => f.balance)).toEqual([null, 0, 125.5]);
  });

  it('preserves nullable balances in offline bootstrap instead of inventing zero', async () => {
    Farmer.find.mockReturnValue(query([
      { _id: 'f1', farmer_code: 'F1', name: 'No Balance' },
      { _id: 'f2', farmer_code: 'F2', name: 'Zero Balance', currentBalance: 0 },
      { _id: 'f3', farmer_code: 'F3', name: 'Paid Balance', currentBalance: 42 },
    ]));

    const bootstrap = await posService.getOfflineBootstrapService('coop-1');
    expect(bootstrap.farmers.map((f) => f.balance)).toEqual([null, 0, 42]);
  });
});
