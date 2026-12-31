#!/usr/bin/env node
// Persistent single CDP connection to the operator's Chrome.
//
// Chrome shows an allow prompt for each new connection to its remote
// debugging endpoint. Start this broker once per Chrome session and send all
// CDP work through its Unix socket. The broker keeps the one connection alive
// and never reconnects on its own: after a drop, restart it only after the
// operator allows the prompt.
//
//   node scripts/cdp-broker.mjs --ensure   start a broker if none is running
//   node scripts/cdp-broker.mjs            run in the foreground
//   node scripts/cdp-broker.mjs --status   print broker state
//   node scripts/cdp-broker.mjs --stop     stop the broker

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const DIR = process.env.S2OC_CDP_DIR || path.join(os.homedir(), '.cache', 's2oc-cdp');
const SOCK = path.join(DIR, 'broker.sock');
const PID = path.join(DIR, 'broker.pid');
const STATE = path.join(DIR, 'broker.json');
const ACTIVE_PORT = path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort');

fs.mkdirSync(DIR, { recursive: true });

function writeState(patch) {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  try { fs.writeFileSync(STATE, JSON.stringify(next, null, 2) + '\n'); } catch {}
}

function readActivePort() {
  const [port, wsPath] = fs.readFileSync(ACTIVE_PORT, 'utf8').trim().split(/\r?\n/);
  if (!port || !wsPath) throw new Error(`DevToolsActivePort is incomplete: ${ACTIVE_PORT}`);
  return `ws://127.0.0.1:${port}${wsPath}`;
}

function probeSocket(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect(SOCK);
    let done = false;
    const finish = (ok) => { if (!done) { done = true; sock.destroy(); resolve(ok); } };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

async function status() {
  const alive = await probeSocket();
  let state = null;
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  console.log(JSON.stringify({ running: alive, socket: SOCK, state }, null, 2));
  process.exit(alive ? 0 : 1);
}

async function ensure() {
  if (await probeSocket()) { console.error('cdp broker already running'); return; }
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, '--daemon'], { detached: true, stdio: 'ignore' });
  child.unref();
  const deadline = Date.now() + 130000;
  while (Date.now() < deadline) {
    if (await probeSocket()) { console.error('cdp broker started'); return; }
    await new Promise((r) => setTimeout(r, 300));
  }
  console.error('cdp broker did not start (Chrome allow prompt not approved?)');
  process.exit(1);
}

function stop() {
  try {
    const pid = Number(fs.readFileSync(PID, 'utf8').trim());
    if (pid > 0) process.kill(pid, 'SIGTERM');
  } catch {}
  try { fs.rmSync(SOCK, { force: true }); } catch {}
  console.log('cdp broker stopped');
}

async function daemon() {
  fs.writeFileSync(PID, String(process.pid));
  writeState({ pid: process.pid, connected: false, startingAt: new Date().toISOString(), socket: SOCK });

  let ws;
  try {
    ws = new WebSocket(readActivePort());
  } catch (err) {
    writeState({ connected: false, error: String(err?.message || err) });
    console.error('cdp broker: cannot open Chrome endpoint:', String(err?.message || err));
    process.exit(1);
  }

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Chrome allow prompt not approved within 120s')), 120000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('Chrome CDP WebSocket error')); };
  }).catch((err) => {
    writeState({ connected: false, error: String(err?.message || err) });
    console.error('cdp broker:', String(err?.message || err));
    process.exit(1);
  });

  let nextId = 0;
  const pending = new Map(); // internal id -> { reply, clientId }
  const sockets = new Set();

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      const out = msg.error ? { id: p.clientId, error: msg.error } : { id: p.clientId, result: msg.result ?? {} };
      try { p.sock.write(JSON.stringify(out) + '\n'); } catch {}
    }
  };

  ws.onclose = () => {
    writeState({ connected: false, closedAt: new Date().toISOString() });
    for (const s of sockets) { try { s.destroy(); } catch {} }
    try { fs.rmSync(SOCK, { force: true }); } catch {}
    try { fs.rmSync(PID, { force: true }); } catch {}
    console.error('cdp broker: Chrome connection closed; not reconnecting');
    process.exit(0);
  };

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        const clientId = req.id ?? null;
        if (req.method === 'broker.status') {
          sock.write(JSON.stringify({ id: clientId, result: { connected: ws.readyState === 1, pid: process.pid, socket: SOCK } }) + '\n');
          continue;
        }
        if (ws.readyState !== 1) {
          sock.write(JSON.stringify({ id: clientId, error: { message: 'broker: Chrome connection is not open' } }) + '\n');
          continue;
        }
        const id = ++nextId;
        pending.set(id, { clientId, sock });
        const frame = { id, method: req.method, params: req.params ?? {} };
        if (req.sessionId) frame.sessionId = req.sessionId;
        ws.send(JSON.stringify(frame));
      }
    });
  });

  server.on('error', (err) => {
    writeState({ error: String(err?.message || err) });
    console.error('cdp broker: server error:', String(err?.message || err));
    process.exit(1);
  });

  try { fs.rmSync(SOCK, { force: true }); } catch {}
  server.listen(SOCK, () => {
    writeState({ connected: true, startedAt: new Date().toISOString(), pid: process.pid });
    console.error(`cdp broker: listening on ${SOCK}`);
  });

  // Keep the single Chrome connection alive.
  setInterval(() => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ id: ++nextId, method: 'Browser.getVersion', params: {} }));
  }, 25000);

  const shutdown = () => {
    try { ws.close(); } catch {}
    try { server.close(); } catch {}
    try { fs.rmSync(SOCK, { force: true }); } catch {}
    try { fs.rmSync(PID, { force: true }); } catch {}
    writeState({ connected: false, stoppedAt: new Date().toISOString() });
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const arg = process.argv[2] || '--daemon';
if (arg === '--status') await status();
else if (arg === '--ensure') await ensure();
else if (arg === '--stop') stop();
else if (arg === '--daemon' || arg === '') await daemon();
else { console.error('usage: cdp-broker.mjs [--ensure|--status|--stop|--daemon]'); process.exit(2); }
