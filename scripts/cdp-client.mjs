#!/usr/bin/env node
// Client for the persistent CDP broker (scripts/cdp-broker.mjs).
// Opens a Unix-socket request to the broker; never opens a Chrome connection.
//
//   node scripts/cdp-client.mjs status
//   node scripts/cdp-client.mjs list [url-filter]
//   node scripts/cdp-client.mjs create <url>
//   node scripts/cdp-client.mjs close <targetId>
//   node scripts/cdp-client.mjs eval <targetId|match:substr> <expression>
//   node scripts/cdp-client.mjs call <method> [jsonParams] [sessionId]
//   node scripts/cdp-client.mjs extension-page [urlPath]

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DIR = process.env.S2OC_CDP_DIR || path.join(os.homedir(), '.cache', 's2oc-cdp');
export const SOCK = path.join(DIR, 'broker.sock');
const BROKER = new URL('./cdp-broker.mjs', import.meta.url).pathname;

function socketRequest(payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(SOCK);
    let buf = '';
    let done = false;
    const finish = (err, value) => { if (done) return; done = true; sock.destroy(); err ? reject(err) : resolve(value); };
    sock.setTimeout(timeoutMs);
    sock.once('error', (e) => finish(new Error(`cdp broker socket: ${e.message}`)));
    sock.once('timeout', () => finish(new Error('cdp broker request timed out')));
    sock.on('connect', () => sock.write(JSON.stringify(payload) + '\n'));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try { finish(null, JSON.parse(buf.slice(0, i))); } catch (e) { finish(e); }
    });
  });
}

export async function ensureBroker() {
  try { await socketRequest({ id: 0, method: 'broker.status' }, 1500); return; } catch {}
  spawn(process.execPath, [BROKER, '--daemon'], { detached: true, stdio: 'ignore' }).unref();
  // One Chrome allow prompt may appear now; wait for the operator to approve it.
  const deadline = Date.now() + 130000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    try { await socketRequest({ id: 0, method: 'broker.status' }, 2000); return; } catch {}
  }
  throw new Error('cdp broker did not start (approve the Chrome allow prompt)');
}

let seq = 1;
export async function cdp(method, params = {}, sessionId) {
  await ensureBroker();
  const res = await socketRequest({ id: seq++, method, params, ...(sessionId ? { sessionId } : {}) }, 60000);
  if (res.error) throw new Error(res.error.message || JSON.stringify(res.error));
  return res.result;
}

function clean(v) {
  return JSON.parse(JSON.stringify(v ?? null, (k, val) => (/token/i.test(k) && typeof val === 'string' ? '[masked]' : val)));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'status') {
    await ensureBroker();
    console.log(JSON.stringify(await cdp('broker.status'), null, 2));
    return;
  }
  if (cmd === 'list') {
    const filter = rest[0] || '';
    const r = await cdp('Target.getTargets');
    const rows = (r.targetInfos || []).filter(t => !filter || (t.url || '').includes(filter) || (t.title || '').includes(filter))
      .map(t => ({ targetId: t.targetId, type: t.type, title: t.title, url: t.url }));
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (cmd === 'create') {
    const r = await cdp('Target.createTarget', { url: rest[0] || 'about:blank' });
    console.log(r.targetId);
    return;
  }
  if (cmd === 'close') {
    await cdp('Target.closeTarget', { targetId: rest[0] });
    console.log('closed');
    return;
  }
  if (cmd === 'call') {
    const params = rest[1] ? JSON.parse(rest[1]) : {};
    const result = await cdp(rest[0], params, rest[2]);
    console.log(JSON.stringify(clean(result), null, 2));
    return;
  }
  if (cmd === 'eval') {
    let targetId = rest[0];
    if (targetId.startsWith('match:')) {
      const r = await cdp('Target.getTargets');
      const sub = targetId.slice(6);
      const hit = (r.targetInfos || []).find(t => t.type === 'page' && ((t.url || '').includes(sub) || (t.title || '').includes(sub)));
      if (!hit) throw new Error(`no target matches ${sub}`);
      targetId = hit.targetId;
    }
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    const r = await cdp('Runtime.evaluate', { expression: rest[1], returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    console.log(JSON.stringify(clean(r.result?.value ?? null)));
    return;
  }
  if (cmd === 'extension-page') {
    const pathPart = rest[0] || 'options.html';
    const r = await cdp('Target.getTargets');
    const hit = (r.targetInfos || []).find(t => t.type === 'page' && (t.url || '').startsWith('chrome-extension://') && (t.url || '').includes(pathPart));
    if (hit) { console.log(JSON.stringify({ targetId: hit.targetId, url: hit.url, reused: true })); return; }
    throw new Error(`no open extension page matches ${pathPart}; open one once and reuse it`);
  }
  throw new Error(`unknown command ${cmd}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch((err) => { console.error(String(err?.message || err)); process.exit(1); });
}
