jest.mock('../models/farmer', () => ({ findOne: jest.fn(), find: jest.fn() }));

const Farmer = require('../models/farmer');
const { resolvePosFarmer } = require('../services/posFarmerIdentity');
const farmerId = '64b000000000000000000001';
const cooperativeId = '64b000000000000000000099';
const testFarmer = { _id: farmerId, name: 'Test', farmer_code: '09' };
const query = (value) => ({
  select: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
});

beforeEach(() => jest.clearAllMocks());

describe('resolvePosFarmer', () => {
  it('uses immutable farmer ID when multiple farmers share the code', async () => {
    Farmer.findOne.mockReturnValue(query(testFarmer));
    await expect(resolvePosFarmer({ farmerId, farmerCode: '09', cooperativeId })).resolves.toEqual(testFarmer);
    expect(Farmer.findOne).toHaveBeenCalledWith({ _id: farmerId, cooperativeId });
    expect(Farmer.find).not.toHaveBeenCalled();
  });

  it('rejects a farmer ID/code mismatch', async () => {
    Farmer.findOne.mockReturnValue(query(testFarmer));
    await expect(resolvePosFarmer({ farmerId, farmerCode: '10', cooperativeId }))
      .rejects.toMatchObject({ statusCode: 409, code: 'FARMER_ID_CODE_MISMATCH' });
  });

  it('rejects duplicate code-only legacy lookups instead of choosing an arbitrary farmer', async () => {
    Farmer.find.mockReturnValue(query([testFarmer, { _id: '64b000000000000000000002', name: 'Peter Karanja', farmer_code: '09' }]));
    await expect(resolvePosFarmer({ farmerCode: '09', cooperativeId }))
      .rejects.toMatchObject({ statusCode: 409, code: 'AMBIGUOUS_FARMER_CODE' });
  });

  it('keeps code-only legacy clients working when exactly one farmer matches', async () => {
    Farmer.find.mockReturnValue(query([testFarmer]));
    await expect(resolvePosFarmer({ farmerCode: '09', cooperativeId })).resolves.toEqual(testFarmer);
  });

  it('does not fall back to a code match when a supplied ID is not found', async () => {
    Farmer.findOne.mockReturnValue(query(null));
    Farmer.find.mockReturnValue(query([testFarmer]));
    await expect(resolvePosFarmer({ farmerId, farmerCode: '09', cooperativeId }))
      .rejects.toMatchObject({ statusCode: 404, code: 'FARMER_NOT_FOUND' });
    expect(Farmer.find).not.toHaveBeenCalled();
  });
});
