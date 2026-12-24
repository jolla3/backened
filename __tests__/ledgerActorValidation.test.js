const mongoose = require('mongoose');
const Ledger = require('../models/ledger');

const makeLedger = (actorFields) => new Ledger({
  cooperativeId: new mongoose.Types.ObjectId(),
  farmerId: new mongoose.Types.ObjectId(),
  type: 'MANUAL_ADJUSTMENT',
  amount: 1,
  runningBalance: 1,
  ...actorFields,
});

describe('Ledger actor validation (Mongoose 9 middleware)', () => {
  it('accepts a developer-created ledger entry without a cooperative user', async () => {
    const ledger = makeLedger({
      createdBySource: 'DEVELOPER',
      createdByDeveloperId: 'developer-test-id',
    });

    await expect(ledger.validate()).resolves.toBeUndefined();
  });

  it('rejects a developer ledger entry without its developer identity', async () => {
    const ledger = makeLedger({ createdBySource: 'DEVELOPER' });

    await expect(ledger.validate()).rejects.toMatchObject({
      name: 'ValidationError',
      errors: { createdByDeveloperId: expect.any(Error) },
    });
  });

  it('accepts a user-created ledger entry with its user identity', async () => {
    const ledger = makeLedger({
      createdBySource: 'USER',
      createdBy: new mongoose.Types.ObjectId(),
    });

    await expect(ledger.validate()).resolves.toBeUndefined();
  });

  it('rejects a user ledger entry without its user identity', async () => {
    const ledger = makeLedger({ createdBySource: 'USER' });

    await expect(ledger.validate()).rejects.toMatchObject({
      name: 'ValidationError',
      errors: { createdBy: expect.any(Error) },
    });
  });
});
