const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const config = require('../config/config');
const User = require('../models/User');
const Branch = require('../models/Branch');

const NAMESPACE = '/cashier-realtime';
const EMPTY_ROOM_TTL_MS = 15000;

const PEER_COLORS = [
  '#4f46e5', // indigo
  '#059669', // emerald
  '#d97706', // amber
  '#db2777', // pink
  '#0284c7', // sky
  '#7c3aed', // violet
  '#dc2626', // rose/red
  '#0d9488'  // teal
];

const SCALAR_AND_SECTION_FIELDS = new Set([
  'createdByNames',
  'totalCustomer',
  'omzetSalesApp',
  'omzetSalesCashier',
  'pb1Manual',
  'pb1AppManual',
  'omzetSalesNotes',
  'pb1Notes',
  'omzetSalesLampiran',
  'cashOmzet',
  'cashShift1',
  'cashShift2',
  'hppOverride',
  'operasionalOverride',
  'poultry',
  'kasirNotes',
  'omzet_items_all',
  'sold_items_all',
  'salesChannelItems',
  'entertainments',
  'goodsReceipts',
  'dpOrders',
  'adminOrders',
  'offlineOrders'
]);

const ROW_PATCH_SECTIONS = new Set([
  'salesChannelItems',
  'entertainments',
  'goodsReceipts',
  'dpOrders',
  'adminOrders',
  'offlineOrders'
]);

let ioInstance = null;
let namespaceInstance = null;

// Map<roomKey, { peers: Map<socketId, PeerInfo>, liveFields: Map<string, FieldEntry>, revision: number, cleanupTimer: NodeJS.Timeout | null }>
const rooms = new Map();

function getRoomKey(branchId, reportDate) {
  return `cashier:${Number(branchId)}:${String(reportDate).slice(0, 10)}`;
}

function getPeerColor(userId) {
  const idx = Math.abs(Number(userId) || 0) % PEER_COLORS.length;
  return PEER_COLORS[idx];
}

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function isValidFieldKey(key) {
  if (typeof key !== 'string' || !key || key.length > 180) return false;
  if (SCALAR_AND_SECTION_FIELDS.has(key)) return true;
  if (key.startsWith('omzet_item:') && key.length > 'omzet_item:'.length) return true;
  if (key.startsWith('sold_item:') && key.length > 'sold_item:'.length) return true;
  if (key.startsWith('row_patch:')) {
    const parts = key.split(':');
    return parts.length >= 3 && ROW_PATCH_SECTIONS.has(parts[1]) && parts.slice(2).join(':').length > 0;
  }
  return false;
}

function getOrCreateRoom(roomKey) {
  let room = rooms.get(roomKey);
  if (!room) {
    room = {
      peers: new Map(),
      liveFields: new Map(),
      revision: 0,
      cleanupTimer: null
    };
    rooms.set(roomKey, room);
  }
  if (room.cleanupTimer) {
    clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
  }
  return room;
}

function serializePeers(room) {
  return Array.from(room.peers.values());
}

function serializeLiveFields(room) {
  const list = [];
  for (const [field, entry] of room.liveFields.entries()) {
    list.push({
      field,
      value: entry.value,
      label: entry.label || null,
      updatedAt: entry.updatedAt,
      updatedBy: entry.updatedBy,
      revision: entry.revision
    });
  }
  list.sort((a, b) => a.revision - b.revision);
  return list;
}

function broadcastPresence(roomKey) {
  if (!namespaceInstance) return;
  const room = rooms.get(roomKey);
  if (!room) return;
  namespaceInstance.to(roomKey).emit('presence:update', {
    peers: serializePeers(room)
  });
}

function leaveCurrentRoom(socket) {
  const prevRoomKey = socket.data?.roomKey;
  if (!prevRoomKey) return;

  socket.leave(prevRoomKey);
  socket.data.roomKey = null;
  socket.data.branchId = null;
  socket.data.reportDate = null;

  const room = rooms.get(prevRoomKey);
  if (!room) return;

  room.peers.delete(socket.id);
  broadcastPresence(prevRoomKey);

  if (room.peers.size === 0 && !room.cleanupTimer) {
    room.cleanupTimer = setTimeout(() => {
      const latest = rooms.get(prevRoomKey);
      if (latest && latest.peers.size === 0) {
        rooms.delete(prevRoomKey);
      }
    }, EMPTY_ROOM_TTL_MS);
  }
}

function deletePrefixedKeys(liveFields, prefix) {
  for (const key of Array.from(liveFields.keys())) {
    if (key.startsWith(prefix)) {
      liveFields.delete(key);
    }
  }
}

function initCashierRealtime(httpServer, corsOriginValidator) {
  if (ioInstance) return ioInstance;

  ioInstance = new Server(httpServer, {
    cors: {
      origin: corsOriginValidator,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
    },
    pingInterval: 25000,
    pingTimeout: 20000
  });

  namespaceInstance = ioInstance.of(NAMESPACE);

  namespaceInstance.use(async (socket, next) => {
    try {
      const authToken = socket.handshake.auth?.token;
      const headerAuth = socket.handshake.headers?.authorization || socket.handshake.headers?.Authorization;
      let token = null;

      if (typeof authToken === 'string' && authToken.trim()) {
        token = authToken.trim().replace(/^Bearer\s+/i, '');
      } else if (typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')) {
        token = headerAuth.substring(7).trim();
      }

      if (!token) {
        return next(new Error('AUTH_REQUIRED'));
      }

      const decoded = jwt.verify(token, config.jwtSecret);
      const user = await User.findById(decoded.userId);
      if (!user) {
        return next(new Error('USER_NOT_FOUND'));
      }

      if (decoded.webSessionToken && user.web_session_token && decoded.webSessionToken !== user.web_session_token) {
        return next(new Error('SESSION_REPLACED'));
      }

      socket.user = {
        id: user.id,
        name: user.name || user.email || 'User',
        email: user.email || '',
        role: user.role || 'kasir'
      };

      return next();
    } catch (err) {
      return next(new Error('INVALID_TOKEN'));
    }
  });

  namespaceInstance.on('connection', (socket) => {
    socket.on('room:join', async (payload = {}, ack) => {
      try {
        const branchId = parseInt(payload.branchId, 10);
        const reportDate = String(payload.reportDate || '').slice(0, 10);

        if (!Number.isInteger(branchId) || branchId <= 0 || !isValidIsoDate(reportDate)) {
          if (typeof ack === 'function') ack({ ok: false, error: 'INVALID_ROOM_PARAMS' });
          return;
        }

        const hasAccess = await Branch.userHasAccess(socket.user.id, branchId, socket.user.role);
        if (!hasAccess) {
          if (typeof ack === 'function') ack({ ok: false, error: 'FORBIDDEN' });
          return;
        }

        const roomKey = getRoomKey(branchId, reportDate);
        if (socket.data.roomKey && socket.data.roomKey !== roomKey) {
          leaveCurrentRoom(socket);
        }

        const room = getOrCreateRoom(roomKey);
        const peerInfo = {
          socketId: socket.id,
          userId: socket.user.id,
          name: socket.user.name,
          role: socket.user.role,
          color: getPeerColor(socket.user.id),
          focusedSection: null,
          joinedAt: Date.now()
        };

        room.peers.set(socket.id, peerInfo);
        socket.data.roomKey = roomKey;
        socket.data.branchId = branchId;
        socket.data.reportDate = reportDate;

        await socket.join(roomKey);
        broadcastPresence(roomKey);

        if (typeof ack === 'function') {
          ack({
            ok: true,
            selfSocketId: socket.id,
            peers: serializePeers(room),
            liveFields: serializeLiveFields(room),
            revision: room.revision
          });
        }
      } catch (err) {
        console.error('[CashierRealtime room:join error]', err);
        if (typeof ack === 'function') ack({ ok: false, error: 'JOIN_FAILED' });
      }
    });

    socket.on('room:leave', () => {
      leaveCurrentRoom(socket);
    });

    socket.on('field:patch', (payload = {}) => {
      const branchId = parseInt(payload.branchId, 10);
      const reportDate = String(payload.reportDate || '').slice(0, 10);
      const roomKey = getRoomKey(branchId, reportDate);

      if (!socket.data.roomKey || socket.data.roomKey !== roomKey) return;
      if (!isValidFieldKey(payload.field)) return;

      const room = rooms.get(roomKey);
      if (!room) return;

      const field = payload.field;
      if (field === 'omzet_items_all') {
        deletePrefixedKeys(room.liveFields, 'omzet_item:');
      } else if (field === 'sold_items_all') {
        deletePrefixedKeys(room.liveFields, 'sold_item:');
      } else if (ROW_PATCH_SECTIONS.has(field)) {
        deletePrefixedKeys(room.liveFields, `row_patch:${field}:`);
      }

      room.revision += 1;
      const serverTs = Date.now();
      const entry = {
        value: payload.value,
        label: payload.label ? String(payload.label).slice(0, 80) : null,
        updatedAt: serverTs,
        updatedBy: {
          id: socket.user.id,
          name: socket.user.name,
          role: socket.user.role
        },
        revision: room.revision
      };
      room.liveFields.set(field, entry);

      socket.to(roomKey).emit('field:patched', {
        field,
        value: entry.value,
        label: entry.label,
        updatedBy: entry.updatedBy,
        revision: entry.revision,
        serverTs,
        clientPatchId: payload.clientPatchId || null
      });
    });

    socket.on('field:focus', (payload = {}) => {
      const branchId = parseInt(payload.branchId, 10);
      const reportDate = String(payload.reportDate || '').slice(0, 10);
      const roomKey = getRoomKey(branchId, reportDate);

      if (!socket.data.roomKey || socket.data.roomKey !== roomKey) return;
      const room = rooms.get(roomKey);
      if (!room) return;

      const peer = room.peers.get(socket.id);
      if (!peer) return;

      const nextFocus = payload.section ? String(payload.section).slice(0, 80) : null;
      if (peer.focusedSection === nextFocus) return;
      peer.focusedSection = nextFocus;
      broadcastPresence(roomKey);
    });

    socket.on('disconnect', () => {
      leaveCurrentRoom(socket);
    });
  });

  return ioInstance;
}

function broadcastReportSaved(branchId, reportDate, { savedBy, report }) {
  if (!namespaceInstance) return;
  const roomKey = getRoomKey(branchId, reportDate);
  const room = rooms.get(roomKey);
  if (room) {
    room.liveFields.clear();
    room.revision += 1;
  }
  namespaceInstance.to(roomKey).emit('report:saved', {
    savedBy: savedBy || null,
    report,
    serverTs: Date.now()
  });
}

function broadcastOrdersSynced(branchId, reportDate, { syncedBy, report }) {
  if (!namespaceInstance) return;
  const roomKey = getRoomKey(branchId, reportDate);
  const room = rooms.get(roomKey);
  if (room) {
    room.liveFields.delete('dpOrders');
    room.liveFields.delete('adminOrders');
    room.liveFields.delete('offlineOrders');
    deletePrefixedKeys(room.liveFields, 'row_patch:dpOrders:');
    deletePrefixedKeys(room.liveFields, 'row_patch:adminOrders:');
    deletePrefixedKeys(room.liveFields, 'row_patch:offlineOrders:');
    room.revision += 1;
  }
  namespaceInstance.to(roomKey).emit('report:orders-synced', {
    syncedBy: syncedBy || null,
    report,
    serverTs: Date.now()
  });
}

function broadcastLockChanged(branchId, reportDate, { changedBy, isLocked, lockedByName }) {
  if (!namespaceInstance) return;
  const roomKey = getRoomKey(branchId, reportDate);
  namespaceInstance.to(roomKey).emit('report:lock-changed', {
    changedBy: changedBy || null,
    isLocked: Boolean(isLocked),
    lockedByName: lockedByName || null,
    serverTs: Date.now()
  });
}

function broadcastNotesUpdated(branchId, reportDate, { updatedBy, action, note, noteId, isResolved }) {
  if (!namespaceInstance) return;
  const roomKey = getRoomKey(branchId, reportDate);
  namespaceInstance.to(roomKey).emit('report:notes-updated', {
    updatedBy: updatedBy || null,
    action,
    note: note || null,
    noteId: noteId || null,
    isResolved: isResolved !== undefined ? Boolean(isResolved) : undefined,
    serverTs: Date.now()
  });
}

module.exports = {
  NAMESPACE,
  getRoomKey,
  initCashierRealtime,
  broadcastReportSaved,
  broadcastOrdersSynced,
  broadcastLockChanged,
  broadcastNotesUpdated
};
