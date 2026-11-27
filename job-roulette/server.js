/* eslint-disable no-console */
'use strict';

/**
 * Job Roulette — hosted real-time multiplayer server.
 * ---------------------------------------------------------------------------
 * Zero third-party dependencies: Node's built-in `http` module plus
 * Server-Sent Events (`text/event-stream`) for live room sync. Deploy it
 * anywhere Node 18+ runs: Render, Railway, Fly.io, Koyeb, a VPS, Docker.
 *
 * All game logic is *authoritative on the server*: room-code allocation, the
 * secret 1-JOB / 4-SAFE shuffle, slot claims, spins and round resets all
 * happen here. Two devices therefore cannot race for the same slot, no client
 * can double-spin, and the hidden outcome of an unspun slot is never sent to
 * any browser before that player has actually spun.
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = readPort();
const HOST = process.env.HOST || '0.0.0.0';

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rooms.json');

const SLOT_COUNT = 5;
const DEFAULT_JOB_TITLE = 'Coffee Run & Breakroom Cleanup';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

const MAX_NAME_LENGTH = 24;
const MAX_JOB_LENGTH = 60;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_LOG_ENTRIES = 150;
const LOGS_TO_CLIENT = 40;

const ROOM_RETENTION_MS = 14 * 24 * 60 * 60 * 1000; // hard cap: 14 days
const IDLE_ROOM_GRACE_MS = 7 * 24 * 60 * 60 * 1000; // close when 7d idle + empty
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 15000;
const PRESENCE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ROOMS = 1000;
const PERSIST_DEBOUNCE_MS = 2500;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** code -> room document */
const rooms = new Map();
/** code -> Set<http.ServerResponse> of open SSE streams */
const streams = new Map();

const startedAt = Date.now();
const metrics = { roomsCreated: 0, spins: 0, jobsAssigned: 0, closedRooms: 0 };

let persistTimer = null;
let savePending = false;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function readPort() {
  // Render/Railway/Fly sometimes hand over "0.0.0.0:8080" style values.
  const raw = process.env.PORT || process.env.PORT_NUMBER || '3000';
  const match = String(raw).match(/(\d+)\s*$/);
  const value = match ? Number(match[1]) : 3000;
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 3000;
}

function nowIso() {
  return new Date().toISOString();
}

function secureInt(maxExclusive) {
  return crypto.randomInt(maxExclusive);
}

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[secureInt(CODE_ALPHABET.length)];
  }
  return code;
}

/** Exactly one JOB among SLOT_COUNT outcomes, cryptographically shuffled. */
function shuffleOutcomes() {
  const outcomes = new Array(SLOT_COUNT).fill('SAFE');
  outcomes[0] = 'JOB';
  for (let i = outcomes.length - 1; i > 0; i--) {
    const j = secureInt(i + 1);
    const tmp = outcomes[i];
    outcomes[i] = outcomes[j];
    outcomes[j] = tmp;
  }
  return outcomes;
}

function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  // Strip control characters and angle brackets: names and job titles are
  // echoed back into other participants' DOM, so nothing HTML-shaped may survive.
  return value
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeClientId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim().slice(0, 64);
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

function normalizeRoomCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH);
  return code.length === CODE_LENGTH ? code : null;
}

function apiError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

// ---------------------------------------------------------------------------
// Room model
// ---------------------------------------------------------------------------

function buildSlots(names) {
  const outcomes = shuffleOutcomes();
  return names.map((name, index) => ({
    index,
    name,
    claimedBy: null,
    status: 'unspun', // unspun | safe | picked | skipped
    outcome: outcomes[index], // 'JOB' | 'SAFE' — never exposed while unspun
    spunAt: null
  }));
}

function normalizeNames(rawNames) {
  const input = Array.isArray(rawNames) ? rawNames : [];
  const names = [];
  for (let i = 0; i < SLOT_COUNT; i++) {
    names.push(sanitizeText(input[i], MAX_NAME_LENGTH) || `Player ${i + 1}`);
  }
  return names;
}

function createRoomDocument(code, jobTitle, names, clientId) {
  const now = nowIso();
  return {
    code,
    jobTitle,
    status: 'active', // active | finished
    winnerSlotIndex: null,
    roundNumber: 1,
    createdBy: clientId || null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    slots: buildSlots(names),
    logs: [{ time: now, text: `Room ${code} created for “${jobTitle}”. 1 Job & ${SLOT_COUNT - 1} Safe outcomes shuffled.` }],
    devices: {}
  };
}

function touch(room) {
  room.updatedAt = nowIso();
  room.lastActivityAt = room.updatedAt;
  saveSoon();
}

function pushLog(room, text) {
  room.logs.push({ time: nowIso(), text });
  if (room.logs.length > MAX_LOG_ENTRIES) {
    room.logs.splice(0, room.logs.length - MAX_LOG_ENTRIES);
  }
}

/**
 * Client-safe projection of a room. The hidden outcome of any slot that has
 * not spun yet is dropped, so a curious participant cannot read the wheel out
 * of the network stream.
 */
function publicRoom(room) {
  const revealAll = room.status === 'finished';
  return {
    code: room.code,
    jobTitle: room.jobTitle,
    status: room.status,
    winnerSlotIndex: room.winnerSlotIndex,
    roundNumber: room.roundNumber || 1,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    serverTime: nowIso(),
    slots: room.slots.map((slot) => ({
      index: slot.index,
      name: slot.name,
      claimedBy: slot.claimedBy,
      status: slot.status,
      spunAt: slot.spunAt,
      outcome: revealAll || slot.status !== 'unspun' ? slot.outcome : null
    })),
    logs: room.logs.slice(-LOGS_TO_CLIENT),
    devices: Object.values(room.devices)
      .map((d) => ({ name: d.name, joinedAt: d.joinedAt, lastSeen: d.lastSeen }))
      .sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)))
  };
}

function findRoomOrFail(rawCode) {
  const code = normalizeRoomCode(rawCode);
  if (!code) throw apiError(400, 'Enter a valid 6-character room code.');
  const room = rooms.get(code);
  if (!room) throw apiError(404, `Room “${code}” not found. Check the code and try again.`);
  return room;
}

// ---------------------------------------------------------------------------
// Persistence (best-effort JSON snapshot so a redeploy does not kill live rooms)
// ---------------------------------------------------------------------------

function saveSoon() {
  savePending = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow().catch((err) => console.warn('[persistence]', err.message));
  }, PERSIST_DEBOUNCE_MS);
  if (persistTimer.unref) persistTimer.unref();
}

async function persistNow() {
  if (!savePending) return;
  savePending = false;
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const snapshot = {
    version: 1,
    savedAt: nowIso(),
    rooms: Array.from(rooms.values())
  };
  const tmp = `${DATA_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(snapshot), 'utf8');
  await fsp.rename(tmp, DATA_FILE);
}

async function loadPersisted() {
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    const snapshot = JSON.parse(raw);
    if (!snapshot || !Array.isArray(snapshot.rooms)) return;
    for (const room of snapshot.rooms) {
      if (!room || !Array.isArray(room.slots) || room.slots.length !== SLOT_COUNT) continue;
      room.logs = Array.isArray(room.logs) ? room.logs : [];
      room.devices = room.devices && typeof room.devices === 'object' ? room.devices : {};
      room.roundNumber = room.roundNumber || 1;
      rooms.set(room.code, room);
    }
    console.log(`[persistence] restored ${rooms.size} room(s) from ${DATA_FILE}`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[persistence] could not read previous rooms:', err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Server-Sent Events
// ---------------------------------------------------------------------------

function sseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Credentials': 'false',
    // Tell nginx / render proxies not to buffer this response.
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
}

function sseSend(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* socket already gone; the removeListener path cleans it up */
  }
}

function addStream(code, res) {
  let set = streams.get(code);
  if (!set) {
    set = new Set();
    streams.set(code, set);
  }
  set.add(res);
}

function removeStream(code, res) {
  const set = streams.get(code);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) streams.delete(code);
}

function closeStreams(code) {
  const set = streams.get(code);
  if (!set) return;
  for (const res of set) {
    try {
      res.write(`event: closed\ndata: ${JSON.stringify({ code, reason: 'room closed' })}\n\n`);
      res.end();
    } catch {
      /* ignore */
    }
  }
  streams.delete(code);
}

function broadcast(code) {
  const set = streams.get(code);
  const room = rooms.get(code);
  if (!set || !room || set.size === 0) return;
  const frame = `event: state\ndata: ${JSON.stringify(publicRoom(room))}\n\n`;
  for (const res of set) {
    try {
      res.write(frame);
    } catch {
      /* drop silently */
    }
  }
}

function broadcastAll() {
  for (const code of streams.keys()) broadcast(code);
}

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------

function registerDevice(room, clientId, displayName, count = 1) {
  const existing = room.devices[clientId];
  const now = nowIso();
  if (existing) {
    existing.lastSeen = now;
    existing.connections = (existing.connections || 0) + count;
    if (displayName && existing.name !== displayName) existing.name = displayName;
    return false;
  }
  room.devices[clientId] = {
    name: displayName || 'Guest',
    joinedAt: now,
    firstSeen: now,
    lastSeen: now,
    connections: count
  };
  pushLog(room, `${room.devices[clientId].name} joined the room.`);
  return true;
}

function unregisterDevice(room, clientId, count = 1) {
  const device = room.devices[clientId];
  if (!device) return false;
  device.connections = (device.connections || 1) - count;
  device.lastSeen = nowIso();
  if (device.connections <= 0) {
    delete room.devices[clientId];
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Mutations (all of these run synchronously on the single Node thread, which
// gives us the same atomicity guarantee the original Firestore transactions had)
// ---------------------------------------------------------------------------

function mutateToggleClaim(room, clientId, slotIndex) {
  if (room.status !== 'active') {
    throw apiError(409, 'This round is already finished. Start a new round.');
  }
  const slot = room.slots[slotIndex];
  if (!slot) throw apiError(404, 'That slot does not exist.');
  if (slot.status !== 'unspun') throw apiError(409, 'This slot has already spun.');
  if (slot.claimedBy && slot.claimedBy !== clientId) {
    throw apiError(409, 'Slot is already claimed by another device.');
  }

  if (slot.claimedBy === clientId) {
    slot.claimedBy = null;
    pushLog(room, `${slot.name} released their slot.`);
  } else {
    for (const other of room.slots) {
      if (other.claimedBy === clientId && other.status === 'unspun') other.claimedBy = null;
    }
    slot.claimedBy = clientId;
    pushLog(room, `${slot.name} stepped up and claimed Slot #${slotIndex + 1}.`);
  }
  nameDevice(room, clientId, slot.name);
  touch(room);
}

function mutateRenameSlot(room, clientId, slotIndex, newName) {
  const slot = room.slots[slotIndex];
  if (!slot) throw apiError(404, 'That slot does not exist.');
  if (slot.status !== 'unspun') throw apiError(409, 'Cannot rename after spinning.');
  if (slot.claimedBy && slot.claimedBy !== clientId) {
    throw apiError(409, 'Another participant claimed this slot.');
  }
  const clean = sanitizeText(newName, MAX_NAME_LENGTH);
  if (!clean) throw apiError(400, 'Name cannot be empty.');

  const previous = slot.name;
  slot.name = clean;
  if (previous !== clean) {
    pushLog(room, `Slot #${slotIndex + 1} renamed from “${previous}” to “${clean}”.`);
  }
  nameDevice(room, clientId, clean);
  touch(room);
}

function mutateSpin(room, clientId) {
  if (room.status !== 'active') {
    throw apiError(409, 'Someone else just landed on the job! Round ended.');
  }
  const slot = room.slots.find((s) => s.claimedBy === clientId && s.status === 'unspun');
  if (!slot) {
    throw apiError(409, 'Claim an available slot on the left before spinning!');
  }

  const unspunBefore = room.slots.filter((s) => s.status === 'unspun').length;
  const now = nowIso();
  metrics.spins++;

  if (slot.outcome === 'JOB') {
    slot.status = 'picked';
    slot.spunAt = now;
    for (const other of room.slots) {
      if (other.status === 'unspun') other.status = 'skipped';
    }
    room.status = 'finished';
    room.winnerSlotIndex = slot.index;
    metrics.jobsAssigned++;
    pushLog(room, `🎯 ${slot.name} spun and GOT THE JOB! Round ended.`);
  } else {
    slot.status = 'safe';
    slot.spunAt = now;
    pushLog(room, `🛡️ ${slot.name} spun and landed on SAFE!`);
  }

  nameDevice(room, clientId, slot.name);
  touch(room);
  return { outcome: slot.outcome, slotName: slot.name, unspunBefore };
}

function mutateNewRound(room, clientId, jobTitle) {
  const title = sanitizeText(jobTitle, MAX_JOB_LENGTH) || DEFAULT_JOB_TITLE;
  const outcomes = shuffleOutcomes();
  const nextRound = (room.roundNumber || 1) + 1;

  room.slots.forEach((slot, index) => {
    slot.status = 'unspun';
    slot.claimedBy = null;
    slot.spunAt = null;
    slot.outcome = outcomes[index];
  });

  room.jobTitle = title;
  room.status = 'active';
  room.winnerSlotIndex = null;
  room.roundNumber = nextRound;
  pushLog(room, `🔄 Round #${nextRound} started for “${title}”. All slots reset & reshuffled!`);
  touch(room);
}

function nameDevice(room, clientId, name) {
  const device = room.devices[clientId];
  if (device && name) device.name = name;
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendError(res, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  const message = err && err.message ? err.message : 'Unexpected server error.';
  if (status >= 500) console.error('[error]', err);
  sendJson(res, status, { ok: false, error: message });
}

function readJsonBody(req, res) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      // Respond first, then drain the rest of the body without buffering it.
      // Destroying the socket here would prevent the client from ever seeing
      // the error status.
      if (!res.headersSent) sendError(res, err);
      req.resume();
      reject(err);
    };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(apiError(413, 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        fail(apiError(400, 'Malformed JSON body.'));
      }
    });
    req.on('error', (err) => fail(err instanceof Error ? err : new Error('Request aborted.')));
  });
}

function clientIdFrom(req, url, body) {
  return sanitizeClientId(body.clientId) || sanitizeClientId(url.searchParams.get('id')) || null;
}

async function handleCreateRoom(req, res, url) {
  const body = await readJsonBody(req, res);
  const clientId = clientIdFrom(req, url, body);
  const jobTitle = sanitizeText(body.jobTitle, MAX_JOB_LENGTH) || DEFAULT_JOB_TITLE;
  const names = normalizeNames(body.names);

  if (rooms.size >= MAX_ROOMS) {
    sweep();
    if (rooms.size >= MAX_ROOMS) {
      throw apiError(503, 'This server is at capacity. Please try again in a moment.');
    }
  }

  let code = generateRoomCode();
  for (let attempt = 0; attempt < 12 && rooms.has(code); attempt++) {
    code = generateRoomCode();
  }
  if (rooms.has(code)) {
    throw apiError(509, 'Could not allocate a unique room code. Please try again.');
  }

  const room = createRoomDocument(code, jobTitle, names, clientId);
  // Presence is tracked from live streams only, so "N online now" never counts
  // a host that created a room but never opened it.
  rooms.set(code, room);
  metrics.roomsCreated++;
  saveSoon();

  sendJson(res, 201, { ok: true, code, state: publicRoom(room) });
}

async function handleGetRoom(req, res, url, code) {
  const room = findRoomOrFail(code);
  sendJson(res, 200, { ok: true, state: publicRoom(room) });
}

async function handleAction(req, res, url, code) {
  const body = await readJsonBody(req, res);
  const room = findRoomOrFail(code);
  const clientId = clientIdFrom(req, url, body);
  if (!clientId) throw apiError(400, 'Missing a valid device id. Reload the page.');

  const action = String(body.action || '');
  const slotIndex = Number.isInteger(body.slotIndex) ? body.slotIndex : -1;

  let extra = null;
  switch (action) {
    case 'claim':
    case 'toggleClaim':
      mutateToggleClaim(room, clientId, slotIndex);
      break;
    case 'rename':
      mutateRenameSlot(room, clientId, slotIndex, body.name);
      break;
    case 'spin':
      extra = mutateSpin(room, clientId);
      break;
    case 'newRound':
      mutateNewRound(room, clientId, body.jobTitle);
      break;
    default:
      throw apiError(400, `Unknown action “${action || '?'}”.`);
  }

  broadcast(room.code);
  sendJson(res, 200, { ok: true, state: publicRoom(room), ...(extra || {}) });
}

function handleEvents(req, res, url) {
  const code = normalizeRoomCode(url.searchParams.get('code'));
  const clientId = sanitizeClientId(url.searchParams.get('id'));
  const displayName = sanitizeText(url.searchParams.get('name'), MAX_NAME_LENGTH);

  if (!code) {
    // A stream without a room is useless; fail fast so the client re-opens.
    return sendJson(res, 400, { ok: false, error: 'Missing room code.' });
  }

  const room = rooms.get(code);
  if (!room) {
    return sendJson(res, 404, { ok: false, error: `Room “${code}” not found.` });
  }
  if (!clientId) {
    return sendJson(res, 400, { ok: false, error: 'Missing a valid device id.' });
  }

  const first = registerDevice(room, clientId, displayName);
  addStream(code, res);
  touch(room);

  req.on('close', () => {
    removeStream(code, res);
    const gone = unregisterDevice(room, clientId);
    if (gone) {
      broadcast(code);
      // Last connection for this room? Release the stream map entry.
      if (!streams.has(code)) saveSoon();
    }
  });

  sseHeaders(res);
  sseSend(res, 'welcome', { code, clientId, serverTime: nowIso(), freshJoin: first });
  sseSend(res, 'state', publicRoom(room));
  if (first) broadcast(code); // make the join visible to everyone else too
}

function handleHealth(req, res) {
  const connections = Array.from(streams.values()).reduce((sum, set) => sum + set.size, 0);
  sendJson(res, 200, {
    ok: true,
    service: 'job-roulette',
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    rooms: rooms.size,
    liveConnections: connections,
    totals: metrics
  });
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2'
};

async function serveStatic(req, res, pathname) {
  let relative = decodeURIComponent(pathname);
  if (relative === '/' || relative === '') relative = '/index.html';

  const cleaned = path.normalize(relative).replace(/^(\.\.(\/|\\|$))+/g, '');
  let filePath = path.join(PUBLIC_DIR, cleaned);

  if (!path.resolve(filePath).startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
    return sendError(res, apiError(403, 'Forbidden path.'));
  }

  let stat = await fsp.stat(filePath).catch(() => null);

  // SPA-friendly fallback: unknown extensionless paths render the lobby.
  if ((!stat || stat.isDirectory()) && !path.extname(filePath)) {
    const indexFile = path.join(PUBLIC_DIR, 'index.html');
    const indexStat = await fsp.stat(indexFile).catch(() => null);
    if (indexStat && indexStat.isFile()) {
      filePath = indexFile;
      stat = indexStat;
    }
  }

  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  const ext = path.extname(filePath).toLowerCase();
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=300, must-revalidate',
    'X-Content-Type-Options': 'nosniff'
  });

  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
  stream.on('error', () => res.destroy());
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

function sweep() {
  const now = Date.now();
  for (const [code, room] of Array.from(rooms.entries())) {
    const stamp = Date.parse(room.lastActivityAt || room.updatedAt || room.createdAt) || 0;
    const idleMs = stamp ? now - stamp : now - startedAt;
    const connected = (streams.get(code) ? streams.get(code).size : 0) > 0;

    if (idleMs > ROOM_RETENTION_MS || (idleMs > IDLE_ROOM_GRACE_MS && !connected)) {
      rooms.delete(code);
      closeStreams(code);
      metrics.closedRooms++;
      saveSoon();
    }
  }

  for (const room of rooms.values()) {
    let changed = false;
    for (const [id, device] of Object.entries(room.devices)) {
      const seen = Date.parse(device.lastSeen) || 0;
      if (now - seen > PRESENCE_TTL_MS) {
        delete room.devices[id];
        changed = true;
      }
    }
    if (changed) broadcast(room.code);
  }
}

function startTimers() {
  const sweeper = setInterval(() => {
    try {
      sweep();
    } catch (err) {
      console.warn('[sweep]', err.message);
    }
  }, SWEEP_INTERVAL_MS);
  if (sweeper.unref) sweeper.unref();

  const heartbeat = setInterval(() => {
    for (const set of streams.values()) {
      for (const res of set) {
        try {
          res.write(': ping\n\n');
        } catch {
          /* dropped below via close handler */
        }
      }
    }
  }, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function route(req, res) {
  // A client can vanish mid-write (SSE, aborted uploads); that is not fatal.
  res.on('error', () => { /* ignore late socket errors */ });

  const origin = `${req.socket.encrypted || (req.headers['x-forwarded-proto'] || 'http') === 'https' ? 'https' : 'http'}://${req.headers.host || `localhost:${PORT}`}`;
  let url;
  try {
    url = new URL(req.url, origin);
  } catch {
    return sendError(res, apiError(400, 'Bad request URL.'));
  }

  const pathname = url.pathname;
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400'
      });
      return res.end();
    }

    if (pathname === '/api/health') return handleHealth(req, res);
    if (pathname === '/api/rooms' && method === 'POST') return await handleCreateRoom(req, res, url);
    if (pathname === '/api/events' && method === 'GET') return handleEvents(req, res, url);

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{6})$/);
    if (roomMatch) {
      const code = roomMatch[1].toUpperCase();
      if (method === 'GET') return await handleGetRoom(req, res, url, code);
    }

    const actionMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{6})\/actions$/);
    if (actionMatch && method === 'POST') {
      return await handleAction(req, res, url, actionMatch[1].toUpperCase());
    }

    if (pathname.startsWith('/api/')) {
      return sendError(res, apiError(404, 'No such API endpoint.'));
    }

    if (method === 'GET' || method === 'HEAD') {
      return await serveStatic(req, res, pathname);
    }

    return sendError(res, apiError(405, 'Method not allowed.'));
  } catch (err) {
    if (!res.headersSent) {
      sendError(res, err);
    } else if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
}

const server = http.createServer(route);
server.headersTimeout = 65000;
server.requestTimeout = 0; // SSE streams stay open far longer than any request timeout

function shutdown(signal) {
  console.log(`\n[shutdown] ${signal} received, flushing room state...`);
  persistNow()
    .catch((err) => console.warn('[shutdown] save failed:', err.message))
    .finally(() => {
      for (const set of streams.values()) {
        for (const res of set) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref?.();
    });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.warn('[unhandled rejection]', err && err.message));

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

(async function boot() {
  await loadPersisted();
  startTimers();
  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? `localhost:${PORT}` : `${HOST}:${PORT}`;
    console.log(`\n  🎯 Job Roulette is live  →  http://${shown}`);
    console.log(`     ${SLOT_COUNT}-slot rooms · live SSE sync · server-authoritative outcomes`);
    console.log(`     Rooms restore from ${DATA_FILE}\n`);
  });
})();
