jest.mock('mongoose', () => ({
  ...jest.requireActual('mongoose'),
  startSession: jest.fn(),
}));
jest.mock('../services/feedPurchaseService', () => ({
  purchaseFeed: jest.fn(),
  queuePurchaseSms: jest.fn(),
}));
jest.mock('../utils/logger', () => ({ error: jest.fn() }));

const mongoose = require('mongoose');
const feedPurchaseService = require('../services/feedPurchaseService');
const feedPurchaseController = require('../controllers/feedPurchaseController');

const response = () => {
  const res = {
    statusCode: 200,
    status: jest.fn(function status(code) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(),
  };
  return res;
};

const request = (body = {}) => ({
  body,
  user: { id: 'admin-1', cooperativeId: 'coop-1' },
  get: jest.fn(),
});

describe('Feed purchase controller commit ordering and replay status', () => {
  let events;
  let session;

  beforeEach(() => {
    jest.clearAllMocks();
    events = [];
    session = {
      startTransaction: jest.fn(() => events.push('begin')),
      commitTransaction: jest.fn(async () => events.push('commit')),
      abortTransaction: jest.fn(async () => events.push('abort')),
      endSession: jest.fn(() => events.push('end')),
    };
    mongoose.startSession.mockResolvedValue(session);
  });

  it('queues SMS only after the purchase transaction commits', async () => {
    feedPurchaseService.purchaseFeed.mockImplementation(async (data) => {
      events.push('purchase');
      expect(data.clientIdempotencyKey).toBe('feed-key-1');
      return {
        success: true,
        duplicate: false,
        reprint: false,
        smsContext: { to: '0700000000', message: 'receipt' },
        receipt: { printable: 'COPY: ORIGINAL' },
      };
    });
    feedPurchaseService.queuePurchaseSms.mockImplementation(async () => {
      events.push('sms');
      return { queued: true, jobId: 'job-1' };
    });
    const res = response();

    await feedPurchaseController.purchaseFeed(
      request({
        farmerId: 'farmer-1',
        products: [{ productId: 'product-1', quantity: 1, category: 'Feed' }],
        collectedBy: 'Receiver',
        clientIdempotencyKey: 'feed-key-1',
      }),
      res
    );

    expect(events).toEqual(['begin', 'purchase', 'commit', 'end', 'sms']);
    expect(res.status).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload).toMatchObject({
      success: true,
      smsQueued: true,
      smsQueueStatus: 'queued',
    });
    expect(payload.smsContext).toBeUndefined();
  });

  it('does not queue SMS when the commit fails', async () => {
    feedPurchaseService.purchaseFeed.mockResolvedValue({
      success: true,
      duplicate: false,
      smsContext: { to: '0700000000', message: 'receipt' },
    });
    session.commitTransaction.mockRejectedValue(new Error('commit failed'));
    const res = response();

    await feedPurchaseController.purchaseFeed(
      request({
        farmerId: 'farmer-1',
        products: [{ productId: 'product-1', quantity: 1, category: 'Feed' }],
        collectedBy: 'Receiver',
        clientIdempotencyKey: 'feed-key-2',
      }),
      res
    );

    expect(feedPurchaseService.queuePurchaseSms).not.toHaveBeenCalled();
    expect(session.abortTransaction).toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'commit failed' });
  });

  it('does not re-send SMS for an idempotent replay and preserves reprint state', async () => {
    feedPurchaseService.purchaseFeed.mockResolvedValue({
      success: true,
      duplicate: true,
      reprint: true,
      receiptNumber: 'FEED-1',
      transactionReference: 'purchase-1',
      receipt: { printable: 'COPY: REPRINT' },
    });
    const res = response();

    await feedPurchaseController.purchaseFeed(
      request({
        farmerId: 'farmer-1',
        products: [{ productId: 'product-1', quantity: 1, category: 'Feed' }],
        collectedBy: 'Receiver',
        clientIdempotencyKey: 'feed-key-1',
      }),
      res
    );

    expect(session.commitTransaction).toHaveBeenCalled();
    expect(feedPurchaseService.queuePurchaseSms).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({
      duplicate: true,
      reprint: true,
      smsQueued: false,
      smsQueueStatus: 'unknown',
    });
  });

  it('reports unknown SMS status when post-commit queueing fails', async () => {
    feedPurchaseService.purchaseFeed.mockResolvedValue({
      success: true,
      duplicate: false,
      smsContext: { to: '0700000000', message: 'receipt' },
    });
    feedPurchaseService.queuePurchaseSms.mockRejectedValue(new Error('sms down'));
    const res = response();

    await feedPurchaseController.purchaseFeed(
      request({
        farmerId: 'farmer-1',
        products: [{ productId: 'product-1', quantity: 1, category: 'Feed' }],
        collectedBy: 'Receiver',
        clientIdempotencyKey: 'feed-key-3',
      }),
      res
    );

    expect(session.commitTransaction).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({
      smsQueued: false,
      smsQueueStatus: 'unknown',
    });
  });
});
