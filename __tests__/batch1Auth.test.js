process.env.JWT_SECRET = 'test-secret-for-unit-tests';
process.env.DEVELOPER_API_KEY = 'developer-test-key';

jest.mock('../models/user', () => ({ findOne: jest.fn() }));
jest.mock('../models/porter', () => ({ findOne: jest.fn() }));
jest.mock('../models/cooperative', () => ({ findById: jest.fn() }));

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/user');
const Porter = require('../models/porter');
const Cooperative = require('../models/cooperative');
const { authMiddleware, roleCheck } = require('../middlewares/authMiddleware');
const developerAuth = require('../middlewares/developerAuth');
const authService = require('../services/authService');

const oid = () => new mongoose.Types.ObjectId();

const chain = (value) => ({
  select: jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(value)
  })
});

const mockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const runAuth = async (token) => {
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {} };
  const res = mockRes();
  const next = jest.fn();
  await authMiddleware(req, res, next);
  return { req, res, next };
};

describe('Batch 1 authentication foundation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects requests without a bearer token', async () => {
    const { res, next } = await runAuth(null);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('accepts an active user whose token version matches', async () => {
    const userId = oid();
    const coopId = oid();
    User.findOne.mockReturnValue(
      chain({ _id: userId, role: 'ADMIN', cooperativeId: coopId, tokenVersion: 2 })
    );
    Cooperative.findById.mockReturnValue(chain({ isActive: true }));

    const token = jwt.sign(
      { id: String(userId), role: 'ADMIN', cooperativeId: String(coopId), tv: 2 },
      process.env.JWT_SECRET
    );
    const { req, res, next } = await runAuth(token);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(String(req.user.cooperativeId)).toBe(String(coopId));
    expect(req.user.role).toBe('ADMIN');
  });

  it('treats a token without tv as version 0', async () => {
    const userId = oid();
    const coopId = oid();
    User.findOne.mockReturnValue(
      chain({ _id: userId, role: 'ADMIN', cooperativeId: coopId, tokenVersion: 0 })
    );
    Cooperative.findById.mockReturnValue(chain({ isActive: true }));

    const token = jwt.sign(
      { id: String(userId), role: 'ADMIN', cooperativeId: String(coopId) },
      process.env.JWT_SECRET
    );
    const { next } = await runAuth(token);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects a token whose version was invalidated', async () => {
    const userId = oid();
    const coopId = oid();
    User.findOne.mockReturnValue(
      chain({ _id: userId, role: 'ADMIN', cooperativeId: coopId, tokenVersion: 3 })
    );

    const token = jwt.sign(
      { id: String(userId), role: 'ADMIN', cooperativeId: String(coopId), tv: 2 },
      process.env.JWT_SECRET
    );
    const { res, next } = await runAuth(token);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a token for an inactive cooperative', async () => {
    const userId = oid();
    const coopId = oid();
    User.findOne.mockReturnValue(
      chain({ _id: userId, role: 'ADMIN', cooperativeId: coopId, tokenVersion: 0 })
    );
    Cooperative.findById.mockReturnValue(chain({ isActive: false }));

    const token = jwt.sign(
      { id: String(userId), role: 'ADMIN', cooperativeId: String(coopId), tv: 0 },
      process.env.JWT_SECRET
    );
    const { res, next } = await runAuth(token);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects an inactive account', async () => {
    User.findOne.mockReturnValue(null);
    const token = jwt.sign(
      { id: String(oid()), role: 'ADMIN', cooperativeId: String(oid()), tv: 0 },
      process.env.JWT_SECRET
    );
    const { res } = await runAuth(token);
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('does not accept developer tokens as cooperative users', async () => {
    const token = jwt.sign(
      { id: String(oid()), role: 'DEVELOPER', cooperativeId: String(oid()) },
      process.env.JWT_SECRET
    );
    const { res } = await runAuth(token);
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('roleCheck normalises casing and denies porters back-office actions', () => {
    const deny = roleCheck('SUPER_ADMIN', 'ADMIN');
    const res = mockRes();
    const next = jest.fn();
    deny({ user: { role: 'porter' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    const allow = mockRes();
    const allowNext = jest.fn();
    deny({ user: { role: 'admin' } }, allow, allowNext);
    expect(allowNext).toHaveBeenCalledTimes(1);
  });

  it('developerAuth returns 401 (not 500) for a wrong-length key', () => {
    const req = { headers: { 'x-developer-key': 'too-short' } };
    const res = { status: jest.fn().mockReturnValue({ json: jest.fn() }) };
    const next = jest.fn();
    expect(() => developerAuth(req, res, next)).not.toThrow();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('embeds the token version in issued JWTs', () => {
    const token = authService.generateJWT('user-1', 'ADMIN', 'a@b.com', 'coop-1', 'user-1', 7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    expect(decoded.tv).toBe(7);
  });

  it('public registration only permits the initial ADMIN account', async () => {
    Cooperative.findById.mockReturnValue(chain({ isActive: true }));

    await expect(
      authService.register('a@b.com', 'password123', 'Name', 'SUPER_ADMIN', String(oid()))
    ).rejects.toThrow(/initial cooperative administrator/i);
  });

  it('public registration refuses to join a cooperative that already has users', async () => {
    Cooperative.findById.mockReturnValue(chain({ isActive: true }));
    User.findOne.mockReturnValue(null);
    User.countDocuments = jest.fn().mockResolvedValue(2);

    await expect(
      authService.register('a@b.com', 'password123', 'Name', 'admin', String(oid()))
    ).rejects.toThrow(/already has users/i);
  });
});
