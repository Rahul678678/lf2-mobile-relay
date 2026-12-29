/**
 * LF2 Mobile 2.0a — Zero-Dependency Global WebSocket Relay Server
 *
 * Mirrors the exact architecture of blocklink-zodiac-relay:
 *   - Deploys free on Render (render.yaml / Dockerfile) with /health endpoint
 *   - Works across any 4G/5G CGNAT or Wi-Fi NAT worldwide via wss:// (port 443)
 *   - Public Quick Match (vs / stage) + private 6-character Room Codes
 *   - Low-latency binary WebSocket frames (opcode 0x02) for 30Hz lockstep inputs
 *   - Zero npm dependencies (only Node.js built-in http & crypto)
 */

'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const MAX_PLAYERS_VS = 4;
const MAX_PLAYERS_STAGE = 4;

const rooms = new Map();     // code -> Room
const clients = new Map();   // clientId -> Client
const quickQueues = {
  vs: [],
  stage: [],
};

let nextClientId = 1;

function randomRoomCode() {
  for (let tries = 0; tries < 60; tries++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-6);
}

// --- RFC 6455 WebSocket Frame Encoder ---

function encodeWsFrame(payloadBuf, opcode = 0x01) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendJson(client, obj) {
  if (!client || client.closed || client.socket.destroyed) return;
  try {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    client.socket.write(encodeWsFrame(buf, 0x01));
  } catch (_) {}
}

function sendBinary(client, buf) {
  if (!client || client.closed || client.socket.destroyed) return;
  try {
    client.socket.write(encodeWsFrame(buf, 0x02));
  } catch (_) {}
}

function broadcastJson(room, obj, excludeId = null) {
  for (const c of room.slots) {
    if (c && c.id !== excludeId) sendJson(c, obj);
  }
}

function broadcastBinary(room, buf, excludeId = null) {
  for (const c of room.slots) {
    if (c && c.id !== excludeId) sendBinary(c, buf);
  }
}

function roomPlayerCount(room) {
  let n = 0;
  for (const c of room.slots) if (c) n++;
  return n;
}

function removeFromQueues(clientId) {
  for (const key of Object.keys(quickQueues)) {
    const q = quickQueues[key];
    const idx = q.indexOf(clientId);
    if (idx !== -1) q.splice(idx, 1);
  }
}

function serializeLobby(room) {
  const active = [];
  for (let i = 0; i < 4; i++) active.push(room.slots[i] !== null);
  return {
    type: 'lobby',
    code: room.code,
    mode: room.mode,
    bgId: room.bgId,
    stageId: room.stageId,
    chars: room.chars,
    teams: room.teams,
    active,
    count: roomPlayerCount(room),
  };
}

function leaveCurrentRoom(client) {
  if (!client.roomCode) return;
  const room = rooms.get(client.roomCode);
  const leftSlot = client.slot;
  client.roomCode = null;
  client.slot = -1;
  if (!room) return;

  if (leftSlot >= 0 && leftSlot < 4 && room.slots[leftSlot] === client) {
    room.slots[leftSlot] = null;
  }

  const remaining = roomPlayerCount(room);
  if (remaining === 0) {
    rooms.delete(room.code);
    return;
  }

  if (leftSlot === 0) {
    // Host left: close room cleanly
    broadcastJson(room, { type: 'error', message: 'Host left the room' });
    for (const other of room.slots) {
      if (other) {
        other.roomCode = null;
        other.slot = -1;
      }
    }
    rooms.delete(room.code);
    return;
  }

  broadcastJson(room, { type: 'peer_left', slot: leftSlot, count: remaining });
  if (!room.inGame) {
    broadcastJson(room, serializeLobby(room));
  }
}

function createRoom(host, mode, bgId, stageId) {
  removeFromQueues(host.id);
  leaveCurrentRoom(host);

  const code = randomRoomCode();
  const room = {
    code,
    mode: mode === 1 ? 1 : (mode === 2 ? 2 : 0),
    bgId: Number.isFinite(bgId) ? bgId : 4,
    stageId: Number.isFinite(stageId) ? stageId : 0,
    chars: [11, 9, 8, 7],
    teams: mode === 1 ? [1, 1, 1, 1] : [1, 2, 1, 2],
    inGame: false,
    slots: [host, null, null, null],
    createdAt: Date.now(),
  };
  rooms.set(code, room);
  host.roomCode = code;
  host.slot = 0;

  sendJson(host, {
    type: 'room_created',
    code,
    slot: 0,
    mode: room.mode,
    bgId: room.bgId,
    stageId: room.stageId,
  });
  sendJson(host, serializeLobby(room));
  return room;
}

function joinRoom(client, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    sendJson(client, { type: 'error', message: `Room ${code} not found` });
    return false;
  }
  if (room.inGame) {
    sendJson(client, { type: 'error', message: 'Match already in progress' });
    return false;
  }
  const maxP = room.mode === 1 ? MAX_PLAYERS_STAGE : MAX_PLAYERS_VS;
  let slot = -1;
  for (let i = 1; i < maxP; i++) {
    if (!room.slots[i]) { slot = i; break; }
  }
  if (slot < 0) {
    sendJson(client, { type: 'error', message: `Room is full (${maxP}/${maxP})` });
    return false;
  }

  removeFromQueues(client.id);
  leaveCurrentRoom(client);

  room.slots[slot] = client;
  client.roomCode = code;
  client.slot = slot;
  const count = roomPlayerCount(room);

  sendJson(client, {
    type: 'room_joined',
    code,
    slot,
    count,
    mode: room.mode,
    bgId: room.bgId,
    stageId: room.stageId,
  });
  broadcastJson(room, { type: 'peer_joined', slot, count }, client.id);
  broadcastJson(room, serializeLobby(room));
  return true;
}

function handleQuickMatch(client, modeNum) {
  removeFromQueues(client.id);
  leaveCurrentRoom(client);

  const key = modeNum === 1 ? 'stage' : 'vs';
  const q = quickQueues[key];

  // Clean stale entries
  while (q.length > 0) {
    const otherId = q.shift();
    const other = clients.get(otherId);
    if (!other || other.closed || other.id === client.id) continue;
    // Match found! Create room with other as Host and client as P2
    const room = createRoom(other, modeNum === 1 ? 1 : 0, 4, 0);
    joinRoom(client, room.code);
    sendJson(other, { type: 'matched', code: room.code, slot: 0 });
    sendJson(client, { type: 'matched', code: room.code, slot: 1 });
    return;
  }

  q.push(client.id);
  sendJson(client, { type: 'queued', mode: key, position: q.length });
}

function handleTextMessage(client, msg) {
  switch (msg.type) {
    case 'ping':
      sendJson(client, { type: 'pong', t: msg.t || Date.now() });
      break;

    case 'create_room':
      createRoom(client, msg.mode, msg.bgId, msg.stageId);
      break;

    case 'join_room':
      joinRoom(client, msg.code);
      break;

    case 'quick_match':
      handleQuickMatch(client, msg.mode);
      break;

    case 'cancel_queue':
      removeFromQueues(client.id);
      break;

    case 'leave_room':
      removeFromQueues(client.id);
      leaveCurrentRoom(client);
      break;

    case 'lobby_update': {
      const room = rooms.get(client.roomCode);
      if (!room || client.slot !== 0) return;
      if (Number.isFinite(msg.mode)) room.mode = msg.mode;
      if (Number.isFinite(msg.bgId)) room.bgId = msg.bgId;
      if (Number.isFinite(msg.stageId)) room.stageId = msg.stageId;
      if (Number.isFinite(msg.charId)) room.chars[0] = msg.charId;
      if (Number.isFinite(msg.team)) room.teams[0] = msg.team;
      room.inGame = false;
      broadcastJson(room, serializeLobby(room));
      break;
    }

    case 'char_select': {
      const room = rooms.get(client.roomCode);
      if (!room || client.slot < 0) return;
      if (Number.isFinite(msg.charId)) room.chars[client.slot] = msg.charId;
      if (Number.isFinite(msg.team)) room.teams[client.slot] = msg.team;
      broadcastJson(room, serializeLobby(room));
      break;
    }

    case 'start_game': {
      const room = rooms.get(client.roomCode);
      if (!room || client.slot !== 0) return;
      if (Array.isArray(msg.chars) && msg.chars.length === 4) room.chars = msg.chars;
      if (Array.isArray(msg.teams) && msg.teams.length === 4) room.teams = msg.teams;
      if (Number.isFinite(msg.mode)) room.mode = msg.mode;
      if (Number.isFinite(msg.bgId)) room.bgId = msg.bgId;
      if (Number.isFinite(msg.stageId)) room.stageId = msg.stageId;
      room.inGame = true;
      const active = room.slots.map((c) => c !== null);
      broadcastJson(room, {
        type: 'game_start',
        seed: String(msg.seed || Date.now()),
        mode: room.mode,
        bgId: room.bgId,
        stageId: room.stageId,
        delay: Math.max(2, Math.min(8, msg.delay || 3)),
        chars: room.chars,
        teams: room.teams,
        active,
      });
      break;
    }

    case 'return_lobby': {
      const room = rooms.get(client.roomCode);
      if (!room || client.slot !== 0) return;
      room.inGame = false;
      broadcastJson(room, serializeLobby(room));
      break;
    }
  }
}

function handleBinaryMessage(client, payload) {
  // Compact 7-byte lockstep input packet: [tick:i32][slot:u8][mask:u16]
  const room = rooms.get(client.roomCode);
  if (!room || payload.length < 7) return;
  // Force authenticated slot byte to prevent spoofing
  const out = Buffer.from(payload);
  out[4] = client.slot & 0xff;
  broadcastBinary(room, out, client.id);
}

function cleanupClient(client) {
  if (client.closed) return;
  client.closed = true;
  removeFromQueues(client.id);
  leaveCurrentRoom(client);
  clients.delete(client.id);
  try { client.socket.destroy(); } catch (_) {}
}

// --- HTTP + RFC 6455 WebSocket Server ---

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'lf2-mobile-relay',
      rooms: rooms.size,
      clients: clients.size,
      queuedVs: quickQueues.vs.length,
      queuedStage: quickQueues.stage.length,
      uptimeSec: Math.floor(process.uptime()),
    }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('LF2 Mobile 2.0a Global WebSocket Relay is running.\nConnect via ws:// or wss://.\n');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  socket.setNoDelay(true);
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const client = {
    id: `p_${nextClientId++}`,
    socket,
    roomCode: null,
    slot: -1,
    closed: false,
    recvBuf: Buffer.alloc(0),
  };
  clients.set(client.id, client);
  sendJson(client, { type: 'welcome', id: client.id });

  socket.on('data', (chunk) => {
    client.recvBuf = Buffer.concat([client.recvBuf, chunk]);
    while (client.recvBuf.length >= 2) {
      const b0 = client.recvBuf[0];
      const b1 = client.recvBuf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.recvBuf.length < 4) return;
        payloadLen = client.recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.recvBuf.length < 10) return;
        payloadLen = Number(client.recvBuf.readBigUInt64BE(2));
        offset = 10;
      }
      if (payloadLen > 64 * 1024) {
        cleanupClient(client);
        return;
      }
      const maskLen = masked ? 4 : 0;
      if (client.recvBuf.length < offset + maskLen + payloadLen) return;

      let mask = null;
      if (masked) {
        mask = client.recvBuf.subarray(offset, offset + 4);
        offset += 4;
      }
      const payload = Buffer.from(client.recvBuf.subarray(offset, offset + payloadLen));
      client.recvBuf = client.recvBuf.subarray(offset + payloadLen);

      if (masked && mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x08) {
        try { socket.write(encodeWsFrame(Buffer.alloc(0), 0x08)); } catch (_) {}
        cleanupClient(client);
        return;
      } else if (opcode === 0x09) {
        try { socket.write(encodeWsFrame(payload, 0x0a)); } catch (_) {}
      } else if (opcode === 0x01) {
        try {
          handleTextMessage(client, JSON.parse(payload.toString('utf8')));
        } catch (_) {}
      } else if (opcode === 0x02) {
        handleBinaryMessage(client, payload);
      }
    }
  });

  socket.on('error', () => cleanupClient(client));
  socket.on('close', () => cleanupClient(client));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`LF2 Mobile relay listening on ws://0.0.0.0:${PORT}`);
});
