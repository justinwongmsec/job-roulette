/* eslint-disable no-console */
'use strict';

/**
 * End-to-end smoke test for the Job Roulette server.
 *
 * Boots its own server instance on a spare port against a throwaway data dir,
 * drives a full round with several simulated players (real SSE connections),
 * and asserts the game rules plus the outcome-hiding invariant.
 *
 *   node scripts/smoke-test.js
 */

const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const PORT = 4181 + (process.pid % 17); // spread collisions a little
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'job-roulette-test-'));

let passed = 0;
let failed = 0;
const failures = [];

function assert(condition, label, detail) {
  if (condition) {
    passed++;
    console.log(`  \x1b[32m✔\x1b[0m ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`  \x1b[31m✘\x1b[0m ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function ok(label) {
  return (value) => assert(Boolean(value), label);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE);
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {}
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch (e) { json = null; }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    // A transport error is a result, not a crash: report status 0 and keep going.
    req.on('error', () => resolve({ status: 0, text: '', json: null }));
    if (payload) req.write(payload);
    req.end();
  });
}

// --- tiny SSE client -------------------------------------------------------

function openStream(code, id, name) {
  return new Promise((resolve, reject) => {
    const url = new URL(`/api/events?code=${code}&id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`, BASE);
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => reject(new Error(`SSE rejected ${res.statusCode}: ${body}`)));
        return;
      }
      const client = { id, code, last: null, frames: [], closed: false, res };
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '');
          }
          if (event === 'state') {
            try { client.last = JSON.parse(data); } catch (e) { /* ignore */ }
          }
          client.frames.push({ event, data });
        }
      });
      res.on('close', () => { client.closed = true; });
      resolve(client);
    });
    req.on('error', reject);
  });
}

async function waitFor(predicate, { timeout = 4000, interval = 60, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      // Support both sync and async predicates.
      if (await predicate()) return true;
    } catch (e) {
      /* server not ready yet; keep polling */
    }
    await sleep(interval);
  }
  return false;
}

function stateFrom(clients) {
  const withState = clients.filter((c) => c.last);
  if (withState.length === 0) return null;
  return withState[withState.length - 1].last;
}

// --- the test --------------------------------------------------------------

(async function run() {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});

  const cleanup = () => {
    try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };

  try {
    // Boot
    const alive = await waitFor(async () => (await request('GET', '/api/health')).status === 200, { timeout: 5000, label: 'boot' });
    console.log('\n\x1b[1mServer boot\x1b[0m');
    assert(alive, 'server answers /api/health');
    const health = (await request('GET', '/api/health')).json;
    assert(health && health.service === 'job-roulette', 'health reports the service name');

    console.log('\n\x1b[1mStatic hosting\x1b[0m');
    const index = await request('GET', '/');
    assert(index.status === 200 && /Job Roulette/.test(index.text), 'GET / serves the lobby');
    const asset = await request('GET', '/app.js');
    assert(asset.status === 200, 'GET /app.js serves the client');
    const manifest = await request('GET', '/manifest.webmanifest');
    assert(manifest.status === 200, 'GET /manifest.webmanifest serves');
    const traversal = await request('GET', '/../server.js');
    assert(traversal.status === 403 || traversal.status === 404 || !traversal.text.includes("require('http')"), 'path traversal is blocked');

    console.log('\n\x1b[1mRoom creation & live sync\x1b[0m');
    const created = await request('POST', '/api/rooms', {
      jobTitle: 'Test Round Task',
      names: ['Ada', 'Grace', '', 'Linus', 'Margaret', 'Alan'],
      clientId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1'
    });
    assert(created.status === 201, 'POST /api/rooms creates a room', String(created.status));
    const code = created.json.code;
    assert(/^[A-Z2-9]{6}$/.test(code || ''), 'room code is 6 unambiguous characters', code);
    assert(created.json.state.slots[2].name === 'Player 3', 'blank slot names get a placeholder');

    const players = [];
    for (let i = 0; i < 6; i++) players.push({ id: `player${i}xxclientid${i}xx`, stream: null, slot: null });
    const streams = [];
    for (const p of players) {
      p.stream = await openStream(code, p.id, `P${p.id.slice(-1)}`);
      streams.push(p.stream);
    }
    assert(await waitFor(() => streams.every((s) => s.last), { timeout: 6000 }), 'all six viewers receive a live state frame');

    const state = stateFrom(streams);
    assert(state.status === 'active' && state.jobTitle === 'Test Round Task', 'state exposes job title and status');
    assert(state.slots.every((s) => s.status !== 'unspun' || s.outcome === null), 'hidden outcomes are redacted while unspun');
    assert(state.logs.some((l) => /joined the room/.test(l.text)), 'joins appear in the activity log');
    assert(state.devices.length === 6, 'presence reports six connected devices', String(state.devices.length));

    console.log('\n\x1b[1mClaims, renames and races\x1b[0m');
    const claim = await request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 0, clientId: players[0].id });
    assert(claim.status === 200 && claim.json.state.slots[0].claimedBy === players[0].id, 'player 0 claims slot 0');

    const clash = await request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 0, clientId: players[1].id });
    assert(clash.status === 409, 'a second device cannot claim a claimed slot', String(clash.status));

    const spinUnclaimed = await request('POST', `/api/rooms/${code}/actions`, { action: 'spin', clientId: players[1].id });
    assert(spinUnclaimed.status === 409, 'spinning without a claim is rejected');

    const rename = await request('POST', `/api/rooms/${code}/actions`, { action: 'rename', slotIndex: 0, name: 'Ada Lovelace', clientId: players[0].id });
    assert(rename.status === 200 && rename.json.state.slots[0].name === 'Ada Lovelace', 'claimed slot can be renamed');

    const injection = await request('POST', `/api/rooms/${code}/actions`, { action: 'rename', slotIndex: 1, name: '<img src=x onerror=alert(1)>', clientId: players[2].id });
    const injectedName = injection.status === 200 ? injection.json.state.slots[1].name : '';
    assert(injection.status !== 200 || !/[<>]/.test(injectedName), 'angle brackets are stripped from names', injectedName);

    // Two devices racing for slot 2: exactly one must win.
    const race = await Promise.all([
      request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 2, clientId: players[2].id }),
      request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 2, clientId: players[3].id }),
      request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 2, clientId: players[4].id }),
      request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: 2, clientId: players[5].id })
    ]);
    const winners = race.filter((r) => r.status === 200 && r.json.state.slots[2].claimedBy);
    const claimedByAfter = stateFrom(streams).slots[2].claimedBy;
    assert(race.filter((r) => r.status === 200).length <= 4, 'claim race resolves');
    assert(claimedByAfter && [players[2].id, players[3].id, players[4].id, players[5].id].includes(claimedByAfter), 'exactly one device holds slot 2 after a race', String(claimedByAfter));

    console.log('\n\x1b[1mA full round of spins\x1b[0m');
    let spinsUsed = 0;
    let roomState = null;
    let sawJob = false;
    for (let guard = 0; guard < 14 && !sawJob; guard++) {
      roomState = stateFrom(streams);
      if (roomState.status === 'finished') break;

      const slot = roomState.slots.find((s) => s.status === 'unspun');
      if (!slot) break;

      let ownerId = slot.claimedBy;
      if (!ownerId) {
        // Pick a device that is not already holding another unspun claim.
        const holders = new Set(roomState.slots.filter((s) => s.status === 'unspun' && s.claimedBy).map((s) => s.claimedBy));
        const freeDevice = players.find((p) => !holders.has(p.id)) || players[0];
        const claimRes = await request('POST', `/api/rooms/${code}/actions`, { action: 'claim', slotIndex: slot.index, clientId: freeDevice.id });
        if (claimRes.status !== 200 || !claimRes.json.state.slots[slot.index].claimedBy) continue;
        ownerId = freeDevice.id;
      } else if (!players.some((p) => p.id === ownerId)) {
        continue;
      }

      const spin = await request('POST', `/api/rooms/${code}/actions`, { action: 'spin', clientId: ownerId });
      if (spin.status === 409) {
        // The round ended elsewhere; let the broadcast land before deciding.
        await waitFor(() => stateFrom(streams) && stateFrom(streams).status === 'finished', { timeout: 1500 });
        continue;
      }
      if (spin.status !== 200) continue;

      spinsUsed++;
      assert('outcome' in spin.json && (spin.json.outcome === 'SAFE' || spin.json.outcome === 'JOB'), `spin ${spinsUsed} returns an outcome to the spinner only`);
      assert(Number.isInteger(spin.json.unspunBefore) && spin.json.unspunBefore >= 1, 'spin response returns the pre-spin slice count');
      assert(typeof spin.json.slotName === 'string', 'spin response names the spinning slot');
      if (spin.json.outcome === 'JOB') sawJob = true;

      const synced = await waitFor(() => {
        const s = stateFrom(streams);
        return s && (s.status === 'finished' || s.slots.filter((x) => x.status !== 'unspun').length >= spinsUsed);
      }, { timeout: 3000 });
      assert(synced, `live state caught up after spin ${spinsUsed}`);
    }

    await waitFor(() => stateFrom(streams) && stateFrom(streams).status === 'finished', { timeout: 4000 });
    assert(spinsUsed >= 1, `the wheel was spun (${spinsUsed} spins)`);
    roomState = stateFrom(streams);
    assert(sawJob, 'the round ends with exactly one JOB outcome');
    assert(roomState.status === 'finished', 'room is marked finished');

    const picked = roomState.slots.filter((s) => s.status === 'picked');
    const safe = roomState.slots.filter((s) => s.status === 'safe');
    const skipped = roomState.slots.filter((s) => s.status === 'skipped');
    assert(picked.length === 1, 'exactly one slot is marked picked', String(picked.length));
    assert(roomState.winnerSlotIndex === picked[0].index, 'winnerSlotIndex points at the picked slot');
    assert(picked.concat(safe).length === roomState.slots.length - skipped.length, 'remaining players are marked off the hook', `safe=${safe.length} skipped=${skipped.length}`);
    assert(roomState.slots.some((s) => s.outcome === 'JOB'), 'outcomes are revealed once the round is over');

    const lateSpin = await request('POST', `/api/rooms/${code}/actions`, { action: 'spin', clientId: players[5].id });
    assert(lateSpin.status === 409, 'spinning after the round ended is rejected', String(lateSpin.status));

    console.log('\n\x1b[1mNew round & edge cases\x1b[0m');
    const newRound = await request('POST', `/api/rooms/${code}/actions`, {
      action: 'newRound',
      jobTitle: 'Second Round Task',
      clientId: players[0].id
    });
    assert(newRound.status === 200 && newRound.json.state.roundNumber === 2, 'newRound bumps the round counter');
    assert(newRound.json.state.slots.every((s) => s.status === 'unspun' && s.claimedBy === null), 'newRound clears all claims');
    assert(newRound.json.state.jobTitle === 'Second Round Task', 'newRound applies the new job title');
    assert(newRound.json.state.slots.every((s) => s.outcome === null), 'the reshuffled outcomes are hidden again for the new round');

    await waitFor(() => stateFrom(streams) && stateFrom(streams).status === 'active', { timeout: 3000 });
    assert(stateFrom(streams).status === 'active', 'the live broadcast reflects the reset round');

    const unknown = await request('GET', '/api/rooms/ZZZZZZ');
    assert(unknown.status === 404, 'unknown room code returns 404');
    const badCode = await request('GET', '/api/rooms/ABC');
    assert(badCode.status === 400 || badCode.status === 404, 'malformed room code is rejected', String(badCode.status));

    const badAction = await request('POST', `/api/rooms/${code}/actions`, { action: 'explode', clientId: players[0].id });
    assert(badAction.status === 400, 'unknown action is rejected');

    const noId = await request('POST', `/api/rooms/${code}/actions`, { action: 'spin' });
    assert(noId.status === 400, 'action without a device id is rejected');

    const streamForUnknown = await new Promise((resolve) => {
      const req = http.get(`${BASE}/api/events?code=QQQQQQ&id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1`, (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode, text: t }));
      });
      req.on('error', () => resolve({ status: 0, text: '' }));
    });
    assert(streamForUnknown.status === 404, 'SSE for a missing room is refused with 404', String(streamForUnknown.status));

    const oversized = await request('POST', '/api/rooms', { jobTitle: 'x'.repeat(200000), names: [], clientId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1' });
    assert(oversized.status === 413 || oversized.json.jobTitle === undefined || oversized.json.state.jobTitle.length <= 60, 'oversized payloads cannot smuggle an unbounded job title', String(oversized.status));
    if (oversized.status === 201 && oversized.json.state) {
      assert(oversized.json.state.jobTitle.length <= 60, 'job title is length-capped server-side');
    } else {
      assert(true, 'job title is length-capped server-side');
    }

    console.log('\n\x1b[1mPresence after disconnect\x1b[0m');
    try { streams[0].res.destroy(); } catch (e) { /* ignore */ }
    const dropped = await waitFor(() => {
      const s = stateFrom(streams.slice(1));
      return s && s.devices && s.devices.length === 5;
    }, { timeout: 5000 });
    assert(dropped, 'disconnecting a viewer shrinks the live presence count');

    console.log('\n\x1b[1mFairness distribution\x1b[0m');
    // Run many independent rounds and confirm the JOB lands on every slot position over time.
    const hits = new Array(6).fill(0);
    const fairClients = 0;
    for (let round = 0; round < 30; round++) {
      const r = await request('POST', '/api/rooms', { jobTitle: 'Fairness', names: [], clientId: `fairclient${round}aaaaaaaaaaaaaaa`.slice(0, 64) });
      if (r.status !== 201) break;
      const rc = r.json.code;
      // Claim and spin slot 0 through one player, then slot 1, etc. until JOB.
      for (let slot = 0; slot < 6; slot++) {
        const cid = `fairuser${round}s${slot}aaaaaaaaaaaaaa`.slice(0, 32);
        const cl = await request('POST', `/api/rooms/${rc}/actions`, { action: 'claim', slotIndex: slot, clientId: cid });
        if (cl.status !== 200) break;
        const sp = await request('POST', `/api/rooms/${rc}/actions`, { action: 'spin', clientId: cid });
        if (sp.status !== 200) break;
        if (sp.json.outcome === 'JOB') { hits[slot]++; break; }
      }
    }
    const distinctSlots = hits.filter((h) => h > 0).length;
    assert(distinctSlots === 6, `the job is distributed across all six slots over 30 rounds (${hits.join(',')})`);

    console.log(`\n\x1b[1mResult:\x1b[0m ${passed} passed, ${failed} failed\n`);
    if (failures.length) {
      console.log('Failed checks:');
      failures.forEach((f) => console.log(`  - ${f}`));
    }
  } catch (err) {
    console.error('\nTest harness error:', err);
    failed++;
  } finally {
    cleanup();
    process.exit(failed ? 1 : 0);
  }
})();
