jest.mock('../models/transaction', () => ({}));
jest.mock('../models/farmer', () => ({}));
jest.mock('../models/porter', () => ({}));
jest.mock('../services/posService', () => ({
  recordMilkTransaction: jest.fn(),
  getFarmerHistory: jest.fn(),
  syncOfflineTransactions: jest.fn(),
  verifyTransaction: jest.fn(),
  findFarmerByCode: jest.fn(),
  getPorterPerformance: jest.fn(),
  getDailySummary: jest.fn(),
  getFarmersCollectedByPorter: jest.fn(),
  getPerformanceChartData: jest.fn(),
  getTopFarmers: jest.fn(),
  getZonePerformance: jest.fn(),
  getPorterRanking: jest.fn(),
  searchFarmersService: jest.fn(),
  getOfflineBootstrapService: jest.fn(),
  getCurrentMilkRateService: jest.fn(),
}));
jest.mock('../validators/posValidator', () => ({
  milkTransactionSchema: {},
  farmerCodeSchema: {},
}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('../services/posFarmerIdentity', () => ({ resolvePosFarmer: jest.fn() }));
jest.mock('../services/milkService', () => ({ addManualMilkEntryBatch: jest.fn() }));

const mongoose = require('mongoose');
const { getFarmerHistory } = require('../services/posService');
const { getFarmerHistoryById } = require('../controllers/posController');

describe('getFarmerHistoryById controller', () => {
  beforeEach(() => jest.clearAllMocks());

  it('passes pagination and cooperative scope using the POS service positional contract', async () => {
    const farmerId = new mongoose.Types.ObjectId().toString();
    const cooperativeId = new mongoose.Types.ObjectId().toString();
    const result = { transactions: [], pagination: { limit: 25, offset: 5, total: 0, hasMore: false } };
    getFarmerHistory.mockResolvedValue(result);

    const req = {
      params: { farmerId },
      query: { limit: '25', offset: '5' },
      user: { cooperativeId },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    await getFarmerHistoryById(req, res);

    expect(getFarmerHistory).toHaveBeenCalledWith(farmerId, 25, 5, cooperativeId, { byId: true });
    expect(res.json).toHaveBeenCalledWith({ success: true, ...result });
    expect(res.status).not.toHaveBeenCalled();
  });
});
