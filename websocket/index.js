const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const config = require('../config');
const logger = require('../utils/logger');
const User = require('../models/user');
const Porter = require('../models/porter');
const Cooperative = require('../models/cooperative');

let io;

const normalizeRole = (role) => String(role || '').trim().toUpperCase();

const authenticateSocket = async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) return next(new Error('Authentication required'));

    const decoded = jwt.verify(String(token), config.JWT_SECRET);
    if (!decoded.cooperativeId) return next(new Error('Token is not associated with a cooperative'));

    const role = normalizeRole(decoded.role);
    const account = role === 'PORTER'
      ? await Porter.findOne({ _id: decoded.id, isActive: true }).select('_id cooperativeId role tokenVersion').lean()
      : await User.findOne({ _id: decoded.id, isActive: true }).select('_id cooperativeId role tokenVersion').lean();

    if (!account) return next(new Error('Account is not active'));

    const tokenVersion = decoded.tv == null ? 0 : Number(decoded.tv);
    if (tokenVersion !== (account.tokenVersion || 0)) {
      return next(new Error('Session expired'));
    }

    const cooperative = await Cooperative.findById(account.cooperativeId).select('isActive').lean();
    if (!cooperative || cooperative.isActive === false) {
      return next(new Error('Cooperative is inactive'));
    }

    socket.data.user = {
      id: String(account._id),
      role: account.role,
      cooperativeId: String(account.cooperativeId)
    };
    return next();
  } catch (error) {
    return next(new Error('Authentication failed'));
  }
};

const roomsForUser = (user) => {
  const rooms = [`coop:${user.cooperativeId}`, `user:${user.id}`];
  const role = normalizeRole(user.role);
  if (['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'ACCOUNTANT'].includes(role)) {
    rooms.push(`admin:${user.cooperativeId}`);
  }
  return rooms;
};

const initWebSocket = (server) => {
  io = new Server(server, {
    cors: {
      origin: config.CORS_ORIGINS,
      methods: ['GET', 'POST']
    }
  });

  io.use(authenticateSocket);

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const allowedRooms = new Set(roomsForUser(user));

    // Join only server-derived rooms. Clients cannot self-assign a tenant or
    // role room.
    for (const room of allowedRooms) socket.join(room);

    logger.info('Client connected', {
      socketId: socket.id,
      userId: user.id,
      cooperativeId: user.cooperativeId
    });

    socket.on('join', (room) => {
      // Preserve the legacy event name but never trust the requested room.
      if (allowedRooms.has(room)) {
        socket.join(room);
      } else {
        logger.warn('Rejected socket room join', {
          socketId: socket.id,
          userId: user.id,
          room
        });
      }
    });

    socket.on('disconnect', () => {
      logger.info('Client disconnected', { socketId: socket.id });
    });
  });

  return io;
};

const emitToAdmin = (cooperativeId, event, data) => {
  if (io && cooperativeId) {
    io.to(`admin:${cooperativeId}`).emit(event, data);
  }
};

const emitToCooperative = (cooperativeId, event, data) => {
  if (io && cooperativeId) {
    io.to(`coop:${cooperativeId}`).emit(event, data);
  }
};

module.exports = { initWebSocket, emitToAdmin, emitToCooperative };
