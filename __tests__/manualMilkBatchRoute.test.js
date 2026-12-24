process.env.JWT_SECRET = 'test-secret-for-batch-route-tests';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/user');
const Cooperative = require('../models/cooperative');
const Porter = require('../models/porter');
const milkService = require('../services/milkService');
const routes = require('../routes');

const chain = (value) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(value),
  }),
});

const app = express();
app.use(express.json());
app.use('/api', routes);

const oid = () => new mongoose.Types.ObjectId();

describe('Mounted POST /api/milk/manual/batch contract', () => {
  const userId = oid();
  const cooperativeId = oid();
  const farmerId = oid();
  const porterId = oid();
  let batchSpy;
  let token;

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(User, 'findOne').mockReturnValue(chain({
      _id: userId,
      role: 'ADMIN',
      cooperativeId,
      tokenVersion: 0,
    }));
    jest.spyOn(Cooperative, 'findById').mockReturnValue(chain({ isActive: true }));
    jest.spyOn(Porter, 'findOne').mockReturnValue(chain(null));
    batchSpy = jest.spyOn(milkService, 'addManualMilkEntryBatch').mockResolvedValue({
      success: true,
      batchId: 'batch-1',
      entryCount: 2,
      totalLitres: 39.25,
      totalPayout: 1663.75,
      farmerName: 'Farmer Example',
      smsQueued: true,
      receipt: {
        document: { receiptType: 'batch_statement', transactionReference: 'batch-1' },
        copies: { original: 'ORIGINAL TEXT', reprint: 'REPRINT TEXT' },
      },
    });
    token = jwt.sign(
      { id: String(userId), role: 'ADMIN', email: 'admin@example.test', tv: 0 },
      process.env.JWT_SECRET
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reaches the atomic batch service with the main web request payload and scoped actor', async () => {
    const payload = {
      farmerId: String(farmerId),
      porterId: String(porterId),
      zoneId: 'zone-1',
      zone: 'North',
      entries: [
        { collectionDate: '2026-12-01', collectionShift: 'AM', litres: 20.5 },
        { collectionDate: '2026-12-02', collectionShift: 'PM', litres: 18.75 },
      ],
    };

    const response = await request(app)
      .post('/api/milk/manual/batch')
      .set('Authorization', `Bearer ${token}`)
      .send(payload);

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.batchId).toBe('batch-1');
    expect(response.body.receipt.document.transactionReference).toBe('batch-1');
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenCalledWith({
      cooperativeId,
      createdBy: userId,
      farmerId: payload.farmerId,
      porterId: payload.porterId,
      entries: payload.entries,
      zoneId: payload.zoneId,
      zone: payload.zone,
    });
  });

  it('preserves duplicate and conflict error contracts from the batch service', async () => {
    const duplicate = new Error('Milk is already recorded for Farmer Example: 2026-12-02 (PM)');
    duplicate.code = 'DUPLICATE_MILK_ENTRY';
    duplicate.statusCode = 409;
    duplicate.duplicates = ['2026-12-02 (PM)'];
    batchSpy.mockRejectedValueOnce(duplicate);

    const response = await request(app)
      .post('/api/milk/manual/batch')
      .set('Authorization', `Bearer ${token}`)
      .send({ farmerId: String(farmerId), porterId: String(porterId), entries: [] });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      success: false,
      code: 'DUPLICATE_MILK_ENTRY',
      duplicates: ['2026-12-02 (PM)'],
    });
  });

  it('rejects invalid stored batch responses with the validation contract', async () => {
    batchSpy.mockRejectedValueOnce(new Error('Provide between 1 and 62 daily collection entries'));

    const response = await request(app)
      .post('/api/milk/manual/batch')
      .set('Authorization', `Bearer ${token}`)
      .send({ farmerId: String(farmerId), porterId: String(porterId), entries: [] });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: 'Provide between 1 and 62 daily collection entries',
    });
  });

  it('requires authentication and the existing back-office role allowlist', async () => {
    const anonymous = await request(app)
      .post('/api/milk/manual/batch')
      .send({ entries: [] });
    expect(anonymous.status).toBe(401);
    expect(batchSpy).not.toHaveBeenCalled();

    const porterToken = jwt.sign(
      { id: String(porterId), role: 'PORTER', tv: 0 },
      process.env.JWT_SECRET
    );
    Porter.findOne.mockReturnValue(chain({
      _id: porterId,
      role: 'PORTER',
      cooperativeId,
      tokenVersion: 0,
    }));

    const porterResponse = await request(app)
      .post('/api/milk/manual/batch')
      .set('Authorization', `Bearer ${porterToken}`)
      .send({ entries: [] });
    expect(porterResponse.status).toBe(403);
    expect(batchSpy).not.toHaveBeenCalled();
  });
});
