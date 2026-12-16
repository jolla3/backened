jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));
jest.mock('../models/transaction', () => ({
  aggregate: jest.fn(),
  countDocuments: jest.fn(),
  distinct: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../models/farmer', () => ({
  countDocuments: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
}));
jest.mock('../models/porter', () => ({ countDocuments: jest.fn() }));
jest.mock('../models/inventory', () => ({ aggregate: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../models/device', () => ({ find: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../models/ledger', () => ({ aggregate: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../models/settlement', () => ({ countDocuments: jest.fn(), find: jest.fn() }));
jest.mock('../models/OutboundSms', () => ({
  aggregate: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/SmsGateway', () => ({ aggregate: jest.fn() }));
jest.mock('../models/SmsBalanceSnapshot', () => ({ findOne: jest.fn() }));
jest.mock('../models/task', () => ({
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  bulkWrite: jest.fn(),
}));
jest.mock('../services/dashboardLayers/summaryLayer', () => ({ getSummary: jest.fn() }));
jest.mock('../workers/smsWorker', () => ({
  getInstance: () => ({
    getStatus: () => ({
      creditBlocked: false,
      activeJobs: 0,
      currentBatchSize: 0,
      pollInProgress: false,
    }),
  }),
}));
jest.mock('../scheduler/smsWorkerScheduler', () => ({ isSmsWorkerStarted: () => true }));
jest.mock('../scheduler/jobRecovery', () => ({
  getJobRecoveryStatus: () => ({ started: true, running: false, lastRunAt: new Date(), lastError: null }),
}));

const mongoose = require('mongoose');
const Cooperative = require('../models/cooperative');
const Transaction = require('../models/transaction');
const Farmer = require('../models/farmer');
const Porter = require('../models/porter');
const Inventory = require('../models/inventory');
const Device = require('../models/device');
const Ledger = require('../models/ledger');
const Settlement = require('../models/settlement');
const OutboundSms = require('../models/OutboundSms');
const SmsGateway = require('../models/SmsGateway');
const SmsBalanceSnapshot = require('../models/SmsBalanceSnapshot');
const Task = require('../models/task');
const summaryLayer = require('../services/dashboardLayers/summaryLayer');

const { getDateRange, buildMatch } = require('../services/monitoring/helpers');
const { getAlerts } = require('../services/dashboardLayers/alertLayer');
const dashboardService = require('../services/dashboardService');
const { getOperationalKPIs } = require('../analytics/operationalKPIs');
const { computeTrends } = require('../analytics/engines/trendEngine');
const operationalService = require('../services/reports/operationalService');
const auditService = require('../services/reports/auditService');
const forecastService = require('../services/reports/forecastService');
const graphBuilder = require('../services/reports/graphBuilder');
const { toCSV } = require('../services/monitoring/export');
const { getRuntimeHealth } = require('../services/runtimeHealthService');
const taskService = require('../services/taskService');

const COOP_ID = '64d000000000000000000001';
const COOP_OBJECT_ID = new mongoose.Types.ObjectId(COOP_ID);

const chain = (value, { leanValue = undefined } = {}) => {
  const promise = Promise.resolve(value);
  const obj = {
    select: jest.fn(() => obj),
    limit: jest.fn(() => obj),
    sort: jest.fn(() => obj),
    then: (resolve, reject) => promise.then(resolve, reject),
    catch: (reject) => promise.catch(reject),
  };
  if (leanValue !== undefined) {
    obj.lean = jest.fn(() => Promise.resolve(leanValue));
  } else {
    obj.lean = jest.fn(() => promise);
  }
  return obj;
};

describe('Batch 7 dashboard, analytics, reports and runtime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('builds Africa/Nairobi half-open day ranges for monitoring', () => {
    const range = getDateRange('custom', null, '2026-12-01', '2026-12-03');
    expect(range.start.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    // Inclusive display end is 23:59:59.999 Nairobi on the last day.
    expect(range.end.toISOString()).toBe('2026-12-03T20:59:59.999Z');
    expect(range.timezone).toBe('Africa/Nairobi');

    const match = buildMatch(COOP_ID, range, null, 'morning');
    expect(match).toMatchObject({ type: 'milk', status: 'completed' });
    expect(match.$expr).toEqual({
      $lt: [{ $hour: { date: '$timestamp_server', timezone: 'Africa/Nairobi' } }, 12],
    });
  });

  it('uses the nested summary milk change and fenced fields for alerts', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_OBJECT_ID }));
    summaryLayer.getSummary.mockResolvedValue({
      milk: { change: -35 },
      alerts: {},
    });
    Task.find.mockReturnValue(chain([], { leanValue: [] }));
    Inventory.aggregate.mockResolvedValue([{ count: 2 }]);
    Device.find.mockResolvedValue([
      { uuid: 'device-abcdefgh', last_seen: new Date(0) },
    ]);
    Transaction.findOne.mockReturnValue(chain({ timestamp_server: new Date(0) }, { leanValue: { timestamp_server: new Date(0) } }));
    Transaction.aggregate.mockResolvedValue([
      {
        _id: 'farmer-1',
        farmerName: 'Jane',
        lastDelivery: new Date(Date.now() - 20 * 86400000),
      },
    ]);
    Farmer.find.mockReturnValue(chain([{ _id: 'farmer-1' }], { leanValue: [{ _id: 'farmer-1' }] }));

    const result = await getAlerts(COOP_ID);
    const types = result.alerts.map((a) => a.type);
    expect(types).toEqual(
      expect.arrayContaining(['production_drop', 'stock_risk', 'device_offline', 'high_debt'])
    );
    expect(result.alerts[0].message).toContain('35.0%');

    // Soft-deleted products (stock -1) must be excluded from the aggregation.
    expect(Inventory.aggregate.mock.calls[0][0][0].$match).toMatchObject({
      stock: { $gte: 0 },
    });
    // Debt uses the persisted accumulator field, not a non-existent `balance`.
    expect(Farmer.find).toHaveBeenCalledWith(
      expect.objectContaining({ currentBalance: { $lt: -5000 } })
    );
    // Inactivity only considers completed milk.
    expect(Transaction.aggregate.mock.calls[0][0][0].$match).toMatchObject({
      type: 'milk',
      status: 'completed',
    });
  });

  it('propagates a layer-reported failure instead of marking it healthy', async () => {
    summaryLayer.getSummary.mockResolvedValue({
      degraded: true,
      layerError: 'db down',
      milk: { today: 0 },
    });

    const summary = await dashboardService.getSummary(COOP_ID);
    expect(summary.degraded).toBe(true);
    expect(summary.layerError).toBe('db down');
  });

  it('uses fixed seven-day denominators and completed rows for operational KPIs', async () => {
    Cooperative.findById.mockResolvedValue({ _id: COOP_OBJECT_ID });
    Transaction.aggregate
      .mockResolvedValueOnce([{ totalLitres: 10, farmers: ['f1'], transactions: 1 }])
      .mockResolvedValueOnce([{ totalLitres: 5 }])
      .mockResolvedValueOnce([{ totalLitres: 70, countDays: ['2026-12-05'] }])
      .mockResolvedValueOnce([{ farmers: ['f1', 'f2'] }])
      .mockResolvedValueOnce([{ totalLitres: 300, countDays: ['2026-12-05'] }])
      .mockResolvedValueOnce([{ farmers: ['f1', 'f2', 'f3'] }])
      .mockResolvedValueOnce([{ _id: 10, count: 3 }]);
    Farmer.countDocuments.mockResolvedValue(10);
    Transaction.distinct.mockResolvedValue(['f1', 'f2']);

    const kpis = await getOperationalKPIs(COOP_ID);

    expect(kpis.weekTrend.avgPerDay).toBe(10); // 70 litres / 7 calendar days
    expect(kpis.weekTrend.activeFarmers).toBe(2);
    expect(kpis.totalTransactionsToday).toBe(1);
    const todayMatch = Transaction.aggregate.mock.calls[0][0][0].$match;
    expect(todayMatch).toMatchObject({ type: 'milk', status: 'completed' });
    const peakGroup = Transaction.aggregate.mock.calls[6][0][1].$group;
    expect(peakGroup._id.$hour.timezone).toBe('Africa/Nairobi');
  });

  it('zero-fills trend windows and only reports trends with full history', () => {
    const now = new Date('2026-12-11T05:00:00.000Z');
    const trends = computeTrends({
      now,
      dailyAggregates: [
        { date: '2026-11-20', litres: 100 },
        { date: '2026-11-28', litres: 70 },
        { date: '2026-12-10', litres: 50 },
      ],
    });

    // Only 21 days of history: 7-day trend is computable, 30/90 are not.
    expect(trends.trend7.direction).toBe('down');
    expect(trends.trend7.currentAverage).toBe(7); // 50 litres / 7 days
    expect(trends.trend30.direction).toBe('unknown');
    expect(trends.trend90.interpretation).toMatch(/Insufficient data/);
  });

  it('scopes monthly report data to completed rows and reports feed cost', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_OBJECT_ID }, { leanValue: { _id: COOP_OBJECT_ID } }));
    Transaction.aggregate.mockResolvedValue([
      {
        productBreakdown: [
          { productName: 'Dairy Meal', totalQuantity: 4, totalCost: 800, transactionCount: 2 },
        ],
      },
    ]);
    Farmer.countDocuments.mockResolvedValue(5);
    Transaction.distinct.mockResolvedValue([]);
    Farmer.find.mockReturnValue(chain([], { leanValue: [] }));
    Porter.countDocuments.mockResolvedValue(1);

    const raw = await operationalService.fetchOperationalData(2026, 12, COOP_ID);

    const pipeline = Transaction.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({ status: 'completed' });
    expect(raw.productBreakdown[0].totalCost).toBe(800);
  });

  it('limits audit exceptions to the reported month', async () => {
    Ledger.countDocuments.mockResolvedValue(0);
    Transaction.countDocuments.mockResolvedValue(0);
    Settlement.countDocuments.mockResolvedValue(0);
    Farmer.countDocuments.mockResolvedValue(0);

    await auditService.fetchAuditData(2026, 12, COOP_ID);

    // Calls: ledger count, then four orphan checks. Every orphan check carries
    // the same period timestamp filter.
    const orphanCalls = Ledger.countDocuments.mock.calls.slice(1);
    expect(orphanCalls).toHaveLength(4);
    for (const [filter] of orphanCalls) {
      expect(filter.timestamp).toHaveProperty('$gte');
      expect(filter.timestamp).toHaveProperty('$lt');
    }
  });

  it('forecasts with completed Nairobi months and zero-filled calendar months', async () => {
    Transaction.aggregate.mockResolvedValue([
      { _id: '2026-08', totalLitres: 300, totalPayout: 3000 },
      { _id: '2026-09', totalLitres: 300, totalPayout: 3000 },
      { _id: '2026-11', totalLitres: 600, totalPayout: 6000 },
    ]);

    const forecast = await forecastService.buildForecast(2026, 12, COOP_ID);

    const pipeline = Transaction.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({ type: 'milk', status: 'completed' });
    expect(pipeline[1].$group._id.$dateToString.timezone).toBe('Africa/Nairobi');
    expect(forecast.available).toBe(true);
    expect(forecast.forecastType).toBe('estimate');
    expect(forecast.window).toHaveLength(6);
    // July and October have no deliveries and count as real zero months.
    expect(forecast.window[0]).toMatchObject({ month: '2026-06', totalLitres: 0 });
    expect(forecast.window[3]).toMatchObject({ month: '2026-09', totalLitres: 300 });
    expect(forecast.window[4]).toMatchObject({ month: '2026-10', totalLitres: 0 });
    expect(forecast.nextMonthMilk).toBe(200); // 1,200 litres / 6 months
  });

  it('fills the farmer balance histogram and settlement gauge from report data', () => {
    const graphs = graphBuilder.buildGraphs(
      { productBreakdown: [{ productName: 'Dairy Meal', totalQuantity: 2, totalCost: 500 }] },
      {
        balanceDistribution: [
          { range: '-1,000 to 0', count: 3 },
          { range: '0 to 1,000', count: 5 },
        ],
      },
      { summary: { totalNetPayable: 1000, totalPaid: 250 } }
    );

    expect(graphs.balanceHistogram.data).toEqual([
      { range: '-1,000 to 0', count: 3 },
      { range: '0 to 1,000', count: 5 },
    ]);
    expect(graphs.productContribution.data[0]).toMatchObject({ revenue: 500, percentage: 100 });
    expect(graphs.settlementGauge.value).toBe(25);
  });

  it('escapes commas, quotes and newlines in monitoring CSV', () => {
    const csv = toCSV([
      { name: 'O"Brien, Ltd', note: 'line1\nline2', litres: 10 },
    ]);
    expect(csv).toContain('"O""Brien, Ltd"');
    expect(csv).toContain('"line1\nline2"');
    expect(csv.split('\r\n')).toHaveLength(2);
  });

  it('reports runtime health without confusing it with cooperative KPIs', async () => {
    const originalReadyState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      value: 1,
    });
    mongoose.connection.db = {
      admin: () => ({ command: jest.fn().mockResolvedValue({ ok: 1 }) }),
    };
    OutboundSms.aggregate.mockResolvedValue([
      { _id: 'queued', count: 2, oldestQueuedAt: new Date() },
      { _id: 'failed', count: 0, oldestQueuedAt: null },
    ]);
    SmsGateway.aggregate.mockResolvedValue([{ _id: 'online', count: 1 }]);
    SmsBalanceSnapshot.findOne.mockReturnValue(
      chain(
        { balance: 500, currency: 'KES', checkedAt: new Date() },
        { leanValue: { balance: 500, currency: 'KES', checkedAt: new Date() } }
      )
    );
    Transaction.countDocuments.mockResolvedValueOnce(10).mockResolvedValueOnce(0);

    const health = await getRuntimeHealth(COOP_ID);

    expect(health.status).toBe('healthy');
    expect(health.checks.find((c) => c.name === 'mongodb').status).toBe('healthy');
    expect(health.sms.queue.queued.count).toBe(2);
    expect(health.recentTransactions.errorRatePercent).toBe(0);
    expect(health.process.nodeVersion).toBe(process.version);

    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      value: originalReadyState,
    });
  });

  it('completes tasks only inside the caller cooperative', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_OBJECT_ID }, { leanValue: { _id: COOP_OBJECT_ID } }));
    Task.findOneAndUpdate.mockResolvedValue({ _id: 'task-1', status: 'completed' });

    await taskService.completeTask('task-1', COOP_ID);

    const [filter, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: 'task-1', cooperativeId: COOP_OBJECT_ID });
    expect(update.$set.status).toBe('completed');
  });

  it('generates deterministic device tasks with one bounded query', async () => {
    Cooperative.findById.mockReturnValue(chain({ _id: COOP_OBJECT_ID }, { leanValue: { _id: COOP_OBJECT_ID } }));
    Device.find.mockReturnValue(chain([
      { uuid: 'device-1', last_seen: new Date(0) },
      { uuid: 'device-2', last_seen: new Date() },
    ], { leanValue: [
      { uuid: 'device-1', last_seen: new Date(0) },
      { uuid: 'device-2', last_seen: new Date() },
    ] }));
    Transaction.aggregate.mockResolvedValue([
      { _id: 'device-2', lastSync: new Date() },
    ]);
    Task.bulkWrite.mockResolvedValue({});
    Task.find.mockReturnValue(chain([{ title: 'Device device-1 inactive' }], {
      leanValue: [{ title: 'Device device-1 inactive' }],
    }));

    const tasks = await taskService.generateTasks(COOP_ID, '64d000000000000000000002');

    expect(Transaction.aggregate).toHaveBeenCalledTimes(1);
    const operations = Task.bulkWrite.mock.calls[0][0];
    expect(operations).toHaveLength(1);
    expect(operations[0].updateOne.filter).toMatchObject({
      cooperativeId: COOP_OBJECT_ID,
      title: 'Device device-1 inactive',
      status: 'pending',
    });
    expect(tasks).toHaveLength(1);
  });
});
