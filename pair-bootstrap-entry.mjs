import {
  GatewayProtocolClient,
  GatewayBrowserDeviceAuthLifecycle,
} from '@openclaw/gateway-client/browser';
import { PROTOCOL_VERSION } from '@openclaw/gateway-protocol/version';

const ext = globalThis.chrome;
const CLIENT = {id: 'openclaw-browser-copilot', mode: 'ui', version: '0.1.0', platform: 'chrome', deviceFamily: 'browser'};
const DB_NAME = 'send-to-openclaw';
const STORE = 'identity';
const b64url = bytes => {
  let s = '';
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idbPut(key, value) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => reject(tx.error);
  }));
}
async function createIdentity() {
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  await idbPut('ed25519', pair);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    deviceId: await sha256Hex(raw),
    publicKey: b64url(raw),
    sign: async payload => b64url(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(payload))),
  };
}
function wsUrl(base) {
  const u = new URL(base);
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
  return u.toString();
}
globalThis.__pairBootstrap = async ({gatewayUrl, bootstrapToken}) => {
  const identity = await createIdentity();
  const tokenStore = {
    async load({clientId, deviceId, role}) {
      const key = `tok:${clientId}:${deviceId}:${role}`;
      const got = await ext.storage.local.get(key);
      return got[key] || null;
    },
    async store({clientId, deviceId, role, token, scopes}) {
      await ext.storage.local.set({[`tok:${clientId}:${deviceId}:${role}`]: {token, scopes}});
    },
    async clear({clientId, deviceId, role}) {
      await ext.storage.local.remove(`tok:${clientId}:${deviceId}:${role}`);
    },
  };
  const auth = new GatewayBrowserDeviceAuthLifecycle({loadIdentity: async () => identity, tokenStore});
  let plan;
  let helloResolve;
  let helloReject;
  const hello = new Promise((resolve, reject) => { helloResolve = resolve; helloReject = reject; });
  const client = new GatewayProtocolClient({
    createSocket: h => {
      const ws = new WebSocket(wsUrl(gatewayUrl));
      ws.onopen = () => h.open();
      ws.onmessage = e => h.message(typeof e.data === 'string' ? e.data : '');
      ws.onclose = e => h.close(e.code, e.reason || '');
      ws.onerror = () => h.error(new Error('websocket error'));
      return {isOpen: () => ws.readyState === 1, send: d => ws.send(d), close: (c, r) => ws.close(c, r)};
    },
    createRequestId: () => crypto.randomUUID(),
    buildConnectPlan: async ({nonce, challengeTs}) => {
      plan = await auth.buildPlan({
        client: CLIENT,
        role: 'operator',
        defaultScopes: ['operator.write'],
        bootstrapScopes: ['operator.write'],
        bootstrapToken,
        nonce,
        challengeTs,
      });
      return plan;
    },
    buildConnectParams: p => ({
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: CLIENT,
      role: p.role,
      scopes: p.scopes,
      caps: ['run-tool-bindings', 'session-scoped-events'],
      device: p.device,
      auth: p.auth,
    }),
    resolveClose: () => ({retry: false, notify: true}),
    onConnectHello: (helloOk, ctx) => {
      auth.acceptHello(helloOk, ctx.plan).then(() => helloResolve(helloOk)).catch(helloReject);
    },
    onConnectFailure: err => { helloReject(err); return {closeCode: 1008, closeReason: 'connect failed', stop: true}; },
    onConnectError: err => helloReject(err),
    handshake: {mode: 'require-challenge', timeoutMs: 8000},
    reconnect: {initialMs: 500, multiplier: 1.6, maxMs: 4000},
    requestTimeoutMs: 30000,
  });
  try {
    client.start();
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('pairing handshake timeout')), 20000));
    await Promise.race([hello, timeout]);
    client.stop();
    const stored = await tokenStore.load({clientId: CLIENT.id, deviceId: identity.deviceId, role: 'operator'});
    if (!stored?.token) return {ok: false, error: 'no device token was stored'};
    await ext.runtime.sendMessage({type: 'config:set', patch: {gatewayUrl, agentId: 'agent-default', token: '', scopes: ['operator.write']}});
    const backgroundPair = await ext.runtime.sendMessage({type: 'pair'});
    const status = await ext.runtime.sendMessage({type: 'status'});
    return {ok: Boolean(backgroundPair?.ok && status?.paired), paired: status?.paired, backgroundError: backgroundPair?.error || status?.lastError || '', scopes: status?.scopes, agentId: 'agent-default', gatewayUrl};
  } catch (err) {
    try { client.stop(); } catch {}
    const details = err?.details || err?.data || {};
    return {ok: false, error: String(err?.message || err), code: err?.code || details.code || '', needsPairing: details.code === 'PAIRING_REQUIRED' || /pairing/i.test(String(err?.message || '')), requestId: details.requestId || details.pairingRequestId || ''};
  }
};
