// Send to OpenClaw — background (MV3, Chrome + Firefox)
// Pairs as a device (Ed25519, scoped device token) and creates a new chat
// with the page URL / title / selection + your prompt.

import {
  GatewayProtocolClient,
  GatewayBrowserDeviceAuthLifecycle,
  GatewayProtocolRequestError,
} from "@openclaw/gateway-client/browser";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";
import { LIMITS, buildSendRequest, browserToolBinding, detectClientEnvironment, resolveDeviceIdentity, summarizeAgents, summarizeSessions, threadUrl, imageAttachment, messageText, normalizeHistory, summarizeModels, validateSelectors, normalizePendingInputs } from "./shared.js";

const ext = globalThis.browser ?? globalThis.chrome;

const DEFAULTS = {
  gatewayUrl: "",
  controlUiUrl: "",
  deviceName: "",
  browserBindingNode: "",
  browserBindingProfile: "contabo-headed",
  agentId: "main",
  // Read allows agent/thread discovery; write allows creating and sending chats.
  scopes: ["operator.read", "operator.write"],
  token: "",
};

// The gateway rejects a browser-copilot client unless the Origin is a canonical
// chrome-extension://<a-p{32}> origin, and it origin-checks *any* connection that
// carries an Origin header. So Chrome can skip the allowlist by posing as the
// copilot; Firefox must be listed in gateway.controlUi.allowedOrigins.
const IS_FIREFOX = typeof browser !== "undefined" && !!browser.runtime?.getBrowserInfo;

const CLIENT = {
  id: IS_FIREFOX ? "openclaw-linux" : "openclaw-browser-copilot",
  mode: "ui",
  version: "0.1.0",
  platform: IS_FIREFOX ? "firefox" : "chrome",
  deviceFamily: "browser",
};

const CAPS = IS_FIREFOX ? [] : ["run-tool-bindings", "session-scoped-events", "chat-input-custody-v1", "chat-history-queue-observation"];

// ---------------------------------------------------------------- base64url

function b64url(bytes) {
  let s = "";
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ options

async function getConfig() {
  const { config } = await ext.storage.local.get("config");
  return { ...DEFAULTS, ...(config || {}) };
}

async function setConfig(patch) {
  const next = { ...(await getConfig()), ...patch };
  await ext.storage.local.set({ config: next });
  return next;
}

// ---------------------------------------------------------------- identity
// Ed25519 keypair, non-extractable private key, kept in IndexedDB.

const DB_NAME = "send-to-openclaw";
const STORE = "identity";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(key, mode = "readonly") {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => db.close();
      }),
  );
}

function idbPut(key, value) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      }),
  );
}

async function materialize(pair) {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    deviceId: await sha256Hex(raw),
    publicKey: b64url(raw),
    sign: async (payload) => b64url(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(payload))),
  };
}

let identityPromise = null;

export async function loadIdentity() {
  if (!identityPromise) {
    identityPromise = (async () => {
      const stored = await idbGet("ed25519");
      if (stored) return materialize(stored);
      const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
      await idbPut("ed25519", pair);
      return materialize(pair);
    })();
  }
  return identityPromise;
}

// ------------------------------------------------------------- token store

const tokenStore = {
  async load({ clientId, deviceId, role }) {
    const key = `tok:${clientId}:${deviceId}:${role}`;
    const got = await ext.storage.local.get(key);
    return got[key] || null;
  },
  async store({ clientId, deviceId, role, token, scopes }) {
    await ext.storage.local.set({ [`tok:${clientId}:${deviceId}:${role}`]: { token, scopes } });
  },
  async clear({ clientId, deviceId, role }) {
    await ext.storage.local.remove(`tok:${clientId}:${deviceId}:${role}`);
  },
};

const auth = new GatewayBrowserDeviceAuthLifecycle({ loadIdentity, tokenStore });

// ----------------------------------------------------------------- connection

function withScheme(raw) {
  const t = String(raw || "").trim().replace(/\/+$/, "");
  if (!t) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
}

// Plain-HTTP gateways are common on a LAN, TLS ones behind a reverse proxy.
// Never guess silently: probe in the likely order and keep the scheme that answers.
function schemeCandidates(raw) {
  const t = String(raw || "").trim().replace(/\/+$/, "");
  if (!t) return [];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return [t];
  const host = t.split("/")[0].replace(/^\[|\]$/g, "").split(":")[0].toLowerCase();
  const isLocal =
    host === "localhost" ||
    host === "::1" ||
    host.endsWith(".local") ||
    /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  return (isLocal ? ["http://", "https://"] : ["https://", "http://"]).map((s) => s + t);
}

function wsUrl(base) {
  const u = new URL(withScheme(base));
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  return u.toString();
}

function pairError(err) {
  // surface pairing request id so the user can approve it
  const details = err?.details || err?.data || {};
  const requestId = details.requestId || details.pairingRequestId || details?.pairing?.requestId;
  const code = err?.code || details.code || "";
  const needsPairing =
    code === "PAIRING_REQUIRED" ||
    details.pairingRequired === true ||
    /pairing/i.test(String(err?.message || ""));
  const authFailed =
    /AUTH_TOKEN|UNAUTHORIZED|FORBIDDEN|AUTH_PASSWORD/i.test(String(code)) ||
    /token mismatch|token missing|unauthorized/i.test(String(err?.message || ""));
  const message = authFailed
    ? "the gateway rejected the token (check that you pasted the gateway token, not a device token)"
    : String(err?.message || err);
  return { needsPairing, requestId, code, authFailed, message };
}

async function connect({ onEvent } = {}) {
  const cfg = await getConfig();
  let plan = null;

  // `client.connected` only means "socket open", not "authenticated". Resolve
  // explicitly on hello-ok so a refused token can never look like success.
  let helloResolve;
  let helloReject;
  const hello = new Promise((resolve, reject) => {
    helloResolve = resolve;
    helloReject = reject;
  });

  const client = new GatewayProtocolClient({
    createSocket: (h) => {
      const ws = new WebSocket(wsUrl(cfg.gatewayUrl));
      ws.onopen = () => h.open();
      ws.onmessage = (e) => h.message(typeof e.data === "string" ? e.data : "");
      ws.onclose = (e) => h.close(e.code, e.reason || "");
      ws.onerror = () => h.error(new Error("websocket error"));
      return {
        isOpen: () => ws.readyState === 1,
        send: (d) => ws.send(d),
        close: (c, r) => ws.close(c, r),
      };
    },
    createRequestId: () => crypto.randomUUID(),
    buildConnectPlan: async ({ nonce, challengeTs }) => {
      plan = await auth.buildPlan({
        client: CLIENT,
        role: "operator",
        defaultScopes: cfg.scopes,
        token: cfg.token || undefined,
        nonce,
        challengeTs,
      });
      return plan;
    },
    buildConnectParams: (p) => ({
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: CLIENT,
      role: p.role,
      scopes: p.scopes,
      ...(CAPS.length ? { caps: CAPS } : {}),
      device: p.device,
      auth: p.auth,
    }),
    resolveClose: () => ({ retry: false, notify: true }),
    onConnectHello: (helloOk, ctx) => {
      // bootstrap token is only needed once: once a device token exists, drop it
      if (helloOk?.auth?.deviceToken) setConfig({ token: "" }).catch(() => {});
      auth
        .acceptHello(helloOk, ctx.plan)
        .then(() => {
          if (client._s2ocSubscribed) client._s2ocSubscribed.clear();
          else client._s2ocSubscribed = new Set();
          setTimeout(() => applySubscriptions(client).catch(() => {}), 0);
          setTimeout(() => applySubscriptions(client).catch(() => {}), 1500);
          helloResolve(helloOk);
        })
        .catch((err) => helloReject(err));
    },
    onConnectFailure: (err) => {
      helloReject(err);
      return { closeCode: 1008, closeReason: "connect failed", stop: true };
    },
    onConnectError: (err) => helloReject(err),
    onEvent: (e) => onEvent && onEvent(e),
    handshake: { mode: "require-challenge", timeoutMs: 8000 },
    reconnect: { initialMs: 500, multiplier: 1.6, maxMs: 4000 },
    requestTimeoutMs: 30000,
  });

  return { client, hello, getPlan: () => plan };
}

let live = null;
let lastError = "";

function broadcastEvent(event) {
  try {
    const result = ext.runtime.sendMessage({ type: "gateway:event", event });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    /* no extension page is listening */
  }
}

async function ensureConnected({ onEvent } = {}) {
  if (live?.client?.connected && live.ready) return live;
  try {
    live?.client?.stop();
  } catch {
    /* ignore */
  }
  live = null;

  const conn = await connect({ onEvent: onEvent || broadcastEvent });
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("timeout: the gateway never completed the handshake")), 15000),
  );

  conn.client.start();
  let helloOk;
  try {
    helloOk = await Promise.race([conn.hello, timer]);
  } catch (err) {
    try {
      conn.client.stop();
    } catch {
      /* ignore */
    }
    throw err;
  }
  live = { client: conn.client, ready: true, hello: helloOk, getPlan: conn.getPlan };
  setTimeout(() => applySubscriptions(conn.client).catch(() => {}), 300);
  return live;
}

// ------------------------------------------------------- per-site preference

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function getSitePref(host) {
  if (!host) return { includePageText: false };
  const { sites = {} } = await ext.storage.local.get("sites");
  return { includePageText: Boolean(sites[host]?.includePageText) };
}

async function setSitePref(host, includePageText) {
  if (!host) return { includePageText: false };
  const { sites = {} } = await ext.storage.local.get("sites");
  sites[host] = { ...(sites[host] || {}), includePageText: Boolean(includePageText) };
  await ext.storage.local.set({ sites });
  return { includePageText: Boolean(includePageText) };
}

// ------------------------------------------------------------------ extract

// Runs in the page (activeTab + scripting). Both values are returned so the
// composer can independently include the selection and the readable page.
function pageExtract() {
  const sel = String(window.getSelection ? window.getSelection().toString() : "").trim();
  const pick = document.querySelector("article") || document.querySelector("main") || document.body;
  const text = (pick?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  return { selection: sel.slice(0, 60000), content: text.slice(0, 100000) };
}

function pageSelectionExtract() {
  return String(window.getSelection ? window.getSelection().toString() : "").trim();
}

async function readSelection(tab) {
  const [{ result } = {}] = await ext.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageSelectionExtract,
  });
  return String(result || "");
}

async function readTab(tab) {
  const [{ result } = {}] = await ext.scripting.executeScript({
    target: { tabId: tab.id },
    func: pageExtract,
  });
  const r = result || { selection: "", content: "" };
  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title,
    selection: r.selection || "",
    content: r.content || "",
  };
}

const transientStore = ext.storage.session || ext.storage.local;

const SUBSCRIPTIONS_KEY = "subscriptions";

async function loadRegistry() {
  const stored = await transientStore.get(SUBSCRIPTIONS_KEY);
  return { ...(stored?.[SUBSCRIPTIONS_KEY] || {}) };
}

async function persistRegistry(registry) {
  await transientStore.set({ [SUBSCRIPTIONS_KEY]: registry });
}

function subscriptionId(key) {
  return `s2oc:${key}`;
}

async function subscribeSession(client, key, agentId) {
  if (!key || !client) return false;
  const registry = await loadRegistry();
  registry[key] = { agentId: agentId || "", updatedAt: Date.now() };
  await persistRegistry(registry);
  if (client._s2ocSubscribed?.has(key)) return true;
  try {
    const result = await client.request("sessions.messages.subscribe", {
      subscriptionId: subscriptionId(key),
      key,
      ...(agentId ? { agentId } : {}),
    });
    if (result?.subscribed === false) return false;
    client._s2ocSubscribed = client._s2ocSubscribed || new Set();
    client._s2ocSubscribed.add(key);
    return true;
  } catch {
    return false;
  }
}

async function unsubscribeSession(key) {
  if (!key) return { ok: true };
  const registry = await loadRegistry();
  delete registry[key];
  await persistRegistry(registry);
  const client = live?.client;
  try {
    client?._s2ocSubscribed?.delete(key);
    if (client?.connected) {
      await client.request("sessions.messages.unsubscribe", { subscriptionId: subscriptionId(key), key });
    }
  } catch {
    /* ignore */
  }
  return { ok: true };
}

async function clearRegistry() {
  await transientStore.remove(SUBSCRIPTIONS_KEY);
  live?.client?._s2ocSubscribed?.clear();
}

async function applySubscriptions(client) {
  if (!client?.connected || client._s2ocApplying) return;
  client._s2ocApplying = true;
  try {
    client._s2ocSubscribed = client._s2ocSubscribed || new Set();
    const registry = await loadRegistry();
    for (const [key, entry] of Object.entries(registry)) {
      if (client._s2ocSubscribed.has(key)) continue;
      try {
        const result = await client.request("sessions.messages.subscribe", {
          subscriptionId: subscriptionId(key),
          key,
          ...(entry?.agentId ? { agentId: entry.agentId } : {}),
        });
        if (result?.subscribed !== false) client._s2ocSubscribed.add(key);
      } catch {
        /* retry later */
      }
    }
  } finally {
    client._s2ocApplying = false;
  }
}

async function sessionHistory(msg = {}) {
  try {
    const cfg = await getConfig();
    const sessionKey = String(msg.sessionKey || "").trim();
    if (!sessionKey) return { ok: false, error: "Choose a thread to load history." };
    const agentId = String(msg.agentId || cfg.agentId || "").trim();
    const limit = Math.min(Math.max(Number(msg.limit) || 50, 1), 200);
    const { client } = await ensureConnected();
    const params = { sessionKey, agentId, limit };
    if (msg.sessionId && msg.messageId) params.sessionId = String(msg.sessionId);
    const result = await client.request("chat.history", params);
    return {
      ok: true,
      sessionKey,
      sessionId: result?.sessionId || (msg.sessionId ? String(msg.sessionId) : null),
      sessionInfo: result?.sessionInfo || null,
      turns: normalizeHistory(result, limit),
      inFlight: result?.inFlightRun || null,
      pendingInputs: normalizePendingInputs(result),
      agentId,
    };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function sessionPending(msg = {}) {
  try {
    const cfg = await getConfig();
    const sessionKey = String(msg.sessionKey || "").trim();
    if (!sessionKey) return { ok: false, error: "Choose a thread to load queued messages." };
    const agentId = String(msg.agentId || cfg.agentId || "").trim();
    const { client } = await ensureConnected();
    const params = { sessionKey, agentId, limit: 1 };
    if (msg.sessionId && msg.messageId) params.sessionId = String(msg.sessionId);
    const result = await client.request("chat.history", params);
    return {
      ok: true,
      sessionKey,
      sessionId: result?.sessionId || (msg.sessionId ? String(msg.sessionId) : null),
      inFlight: result?.inFlightRun || null,
      pendingInputs: normalizePendingInputs(result),
    };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function sessionAbort(msg = {}) {
  try {
    const sessionKey = String(msg.sessionKey || "").trim();
    const runId = String(msg.runId || "").trim();
    if (!sessionKey) return { ok: false, error: "Choose a thread to stop." };
    if (!runId) return { ok: false, error: "No active run to stop." };
    const { client } = await ensureConnected();
    const params = { sessionKey, runId };
    if (msg.sessionId) params.sessionId = String(msg.sessionId);
    const result = await client.request("chat.abort", params);
    return {
      ok: true,
      sessionKey,
      runId,
      aborted: result?.aborted ?? true,
      status: String(result?.status || ""),
      runIds: Array.isArray(result?.runIds) ? result.runIds : [],
      result: result || null,
    };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function sessionSteerNow(msg = {}) {
  try {
    const cfg = await getConfig();
    const sessionKey = String(msg.sessionKey || "").trim();
    const runId = String(msg.runId || "").trim();
    if (!sessionKey) return { ok: false, error: "Choose a thread." };
    if (!runId) return { ok: false, error: "No queued message to send now." };
    const agentId = String(msg.agentId || cfg.agentId || "").trim();
    const { client } = await ensureConnected();
    const params = { sessionKey, runId };
    if (agentId) params.agentId = agentId;
    if (msg.sessionId) params.sessionId = String(msg.sessionId);
    if (msg.retryQueued) params.retryQueued = true;
    const result = await client.request("chat.steerNow", params);
    return {
      ok: true,
      sessionKey,
      runId,
      status: String(result?.status || ""),
      tools: Array.isArray(result?.tools) ? result.tools.map((t) => String(t)) : [],
      reason: String(result?.reason || ""),
      result: result || null,
    };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function listModels(msg = {}) {
  try {
    const cfg = await getConfig();
    const agentId = String(msg.agentId || cfg.agentId || "").trim();
    const { client } = await ensureConnected();
    const result = await client.request("models.list", agentId ? { agentId } : {});
    return { ok: true, models: summarizeModels(result) };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}


async function savePendingContext(tabId, context) {
  if (!tabId) return;
  await transientStore.set({ [`pendingContext:${tabId}`]: { ...context, tabId, createdAt: Date.now() } });
}

async function consumePendingContext(tabId) {
  if (!tabId) return null;
  const key = `pendingContext:${tabId}`;
  const stored = await transientStore.get(key);
  const value = stored?.[key] || null;
  if (value) await transientStore.remove(key);
  return value;
}

function assertAttachmentLimits(attachments, policy) {
  if (!policy) return;
  for (const attachment of attachments || []) {
    if (attachment.type === "image" && Number.isFinite(policy.maxImageBytes) && attachment.sizeBytes > policy.maxImageBytes) {
      throw new Error(`Screenshot is too large (${attachment.sizeBytes} bytes; limit ${policy.maxImageBytes}).`);
    }
    if (Number.isFinite(policy.maxBytes) && attachment.sizeBytes > policy.maxBytes) {
      throw new Error(`Attachment ${attachment.fileName} is too large (${attachment.sizeBytes} bytes; limit ${policy.maxBytes}).`);
    }
  }
}

// ---------------------------------------------------------------- device

function currentEnvironment() {
  const nav = globalThis.navigator || {};
  const data = nav.userAgentData || null;
  return detectClientEnvironment({
    userAgent: nav.userAgent || "",
    platform: nav.platform || "",
    uaPlatform: data?.platform || "",
  });
}

async function resolveTabTargetId(tabId) {
  try {
    const getTargets = ext.debugger?.getTargets;
    if (!getTargets) return "";
    const targets = await getTargets();
    const match = (Array.isArray(targets) ? targets : []).find((t) => t && t.tabId === tabId && typeof t.id === "string" && t.id);
    return match ? match.id : "";
  } catch {
    return "";
  }
}

// -------------------------------------------------------------------- send

async function send(input = {}) {
  const cfg = await getConfig();
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  const tab = input.tabId ? await ext.tabs.get(input.tabId) : tabs[0];
  if (!tab) throw new Error("No active tab to capture.");
  if (!tab.url || !/^https?:/i.test(tab.url)) {
    throw new Error("This page cannot be captured. Open a normal http(s) page.");
  }

  const captured = await readTab(tab);
  const destination = input.destination || (input.sessionKey || input.threadKey ? "existing" : "new");
  const agentId = String(input.agentId || cfg.agentId || "").trim();
  const options = {
    includeSelection: input.includeSelection ?? !input.ignoreSelection,
    includePageText: Boolean(input.includePageText),
    includeScreenshot: Boolean(input.includeScreenshot),
    screenshotDataUrl: input.screenshotDataUrl || "",
  };
  const page = {
    url: captured.url,
    title: captured.title,
    selection: options.includeSelection ? captured.selection : "",
    pageText: options.includePageText ? captured.content : "",
  };
  const environment = currentEnvironment();
  const device = resolveDeviceIdentity({ config: cfg, environment });
  const bindingNode = String(cfg.browserBindingNode || "").trim();
  const bindingProfile = String(cfg.browserBindingProfile || "").trim() || "contabo-headed";
  const targetId = await resolveTabTargetId(tab.id);
  const browserBinding = targetId
    ? browserToolBinding({
        tabId: tab.id,
        profile: bindingProfile,
        target: bindingNode ? "node" : "host",
        node: bindingNode,
        targetId,
      })
    : undefined;
  const built = buildSendRequest({
    prompt: input.prompt || "",
    page,
    options,
    agentId,
    destination,
    sessionKey: input.sessionKey || input.threadKey || "",
    browserBinding,
    idempotencyKey: input.idempotencyKey || crypto.randomUUID(),
    queueMode: input.queueMode,
    device,
  });

  const { client, hello } = await ensureConnected();
  assertAttachmentLimits(built.attachments, hello?.policy?.attachments);

  const identity = await loadIdentity();
  const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
  const scopes = stored?.scopes?.length ? stored.scopes : cfg.scopes;
  const checked = validateSelectors({
    model: input.model,
    thinkingLevel: input.thinkingLevel,
    permissionMode: input.permissionMode,
    scopes,
  });
  if (!checked.ok) {
    return { ok: false, error: checked.error, sessionKey: built.sessionKey || "", agentId, threadCreated: false };
  }
  const selectors = checked.value;
  const hasSelectors = Object.keys(selectors).length > 0;

  let response;
  let sessionKey = built.sessionKey;
  let threadCreated = false;
  let method = built.method;
  let subscribed = false;
  if (built.method === "sessions.create") {
    const key = built.sessionKey;
    const created = await client.request("sessions.create", {
      key,
      agentId,
      idempotencyKey: crypto.randomUUID(),
      ...selectors,
      category: "Browser",
    });
    sessionKey = created?.key || created?.sessionKey || key;
    threadCreated = true;
    method = "chat.send";
  } else if (hasSelectors) {
    try {
      await client.request("sessions.patch", { key: sessionKey, agentId, ...selectors });
    } catch (err) {
      return {
        ok: false,
        error: `Could not apply session settings: ${String(err?.message || err)}`,
        sessionKey,
        agentId,
        threadCreated: false,
      };
    }
  }
  subscribed = await subscribeSession(client, sessionKey, agentId);
  const openUrl = threadUrl({ gatewayUrl: cfg.gatewayUrl, controlUiUrl: cfg.controlUiUrl, sessionKey, agentId });
  try {
    const sendParams = {
      sessionKey,
      agentId,
      message: built.message,
      ...(built.attachments.length ? { attachments: built.attachments } : {}),
      ...(built.params.toolBindings ? { toolBindings: built.params.toolBindings } : {}),
      idempotencyKey: built.params.idempotencyKey,
    };
    if (built.method !== "sessions.create" && built.params.queueMode) sendParams.queueMode = built.params.queueMode;
    if (built.method === "chat.send" && input.sessionId) sendParams.expectedSessionId = String(input.sessionId);
    response = await client.request("chat.send", sendParams);
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message || err),
      threadCreated,
      sessionKey,
      openUrl,
      agentId,
      method,
      subscribed,
      attachmentCount: built.attachments.length,
    };
  }

  if (method === "sessions.create" && response?.runStarted === false) {
    return {
      ok: false,
      error: response?.runError?.message || "The thread was created, but the first message did not start.",
      threadCreated: true,
      sessionKey,
      openUrl,
      agentId,
      method,
      subscribed,
      attachmentCount: built.attachments.length,
    };
  }

  return {
    ok: true,
    sessionKey,
    openUrl,
    agentId,
    method,
    subscribed,
    threadCreated,
    runStarted: response?.runStarted,
    runId: response?.runId || null,
    sessionId: response?.sessionId || input.sessionId || null,
    queueMode: built.queueMode || null,
    responseStatus: String(response?.status || ""),
    interruptedActiveRun: Boolean(response?.interruptedActiveRun),
    attachmentCount: built.attachments.length,
    pageTitle: captured.title,
  };
}

async function listAgents() {
  try {
    const cfg = await getConfig();
    const { client } = await ensureConnected();
    const result = await client.request("agents.list", {});
    return { ok: true, ...summarizeAgents(result, cfg.agentId) };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function listSessions(msg = {}) {
  try {
    const cfg = await getConfig();
    const agentId = String(msg.agentId || cfg.agentId || "").trim();
    const { client } = await ensureConnected();
    const result = await client.request("sessions.list", {
      agentId,
      limit: Math.min(Math.max(Number(msg.limit) || 15, 1), 30),
      sortBy: "activity",
      includeDerivedTitles: true,
      includeLastMessage: true,
    });
    return { ok: true, sessions: summarizeSessions(result, Math.min(Math.max(Number(msg.limit) || 15, 1), 30)) };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, needsPairing: info.needsPairing, requestId: info.requestId };
  }
}

async function captureScreenshot(tab) {
  const dataUrl = await ext.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const attachment = imageAttachment({ dataUrl, fileName: "screenshot.png" });
  if (attachment.sizeBytes > LIMITS.screenshotBytes) {
    throw new Error(`Screenshot is too large (${attachment.sizeBytes} bytes; limit ${LIMITS.screenshotBytes}).`);
  }
  return { dataUrl, sizeBytes: attachment.sizeBytes };
}

function notifyContextUpdated(tabId, context) {
  try {
    const result = ext.runtime.sendMessage({ type: "context:updated", tabId, context });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    /* panel is not open */
  }
}

async function reportComposerError(err) {
  lastError = String(err?.message || err);
  try {
    await ext.action?.setBadgeText?.({ text: "!" });
    await ext.action?.setBadgeBackgroundColor?.({ color: "#b3261e" });
    await ext.action?.setTitle?.({ title: `Send to OpenClaw — ${lastError}` });
  } catch {
    /* badge polish is best-effort */
  }
}

async function openComposer(tab) {
  if (ext.sidePanel?.open) {
    await ext.sidePanel.open({ tabId: tab.id });
    try { await ext.action?.setBadgeText?.({ text: "" }); } catch {}
    return { mode: "sidePanel" };
  }
  if (ext.windows?.create) {
    await ext.windows.create({ url: `${ext.runtime.getURL("sidepanel.html")}?tabId=${encodeURIComponent(tab.id)}`, type: "popup", width: 430, height: 760 });
    return { mode: "window" };
  }
  if (ext.action?.openPopup) {
    await ext.action.openPopup();
    return { mode: "popup" };
  }
  throw new Error("No composer surface is available in this browser.");
}

// ------------------------------------------------------------------- router

async function statusNow() {
  const cfg = await getConfig();
  const identity = await loadIdentity();
  const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
  const environment = currentEnvironment();
  return {
    ok: true,
    paired: Boolean(stored?.token),
    clientId: CLIENT.id,
    deviceId: identity.deviceId.slice(0, 12),
    environment,
    device: resolveDeviceIdentity({ config: cfg, environment }),
    gatewayUrl: cfg.gatewayUrl,
    controlUiUrl: cfg.controlUiUrl || "",
    agentId: cfg.agentId || "main",
    scopes: stored?.scopes?.length ? stored.scopes : cfg.scopes,
    bootstrapTokenPresent: Boolean(cfg.token),
    origin: ext.runtime.getURL("").replace(/\/$/, ""),
    lastError,
  };
}

async function requestScopeUpgrade(input = {}) {
  try {
    const cfg = await getConfig();
    const requested = (Array.isArray(input.scopes) && input.scopes.length ? input.scopes : (Array.isArray(cfg.scopes) ? cfg.scopes : []))
      .map((scope) => String(scope).trim())
      .filter(Boolean);
    if (!requested.length) return { ok: false, error: "No scopes to request." };
    const { client } = await ensureConnected();
    const result = await client.request("device.scopes.requestUpgrade", { scopes: requested });
    const requestId = String(result?.requestId || "");
    if (!requestId) return { ok: false, error: "The gateway did not return a scope upgrade request id." };
    return { ok: true, requestId, scopes: requested };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code, requestId: info.requestId };
  }
}

async function waitScopeUpgrade(input = {}) {
  try {
    const requestId = String(input.requestId || "").trim();
    if (!requestId) return { ok: false, error: "A scope upgrade request id is required." };
    const { client } = await ensureConnected();
    const result = await client.request("device.scopes.waitUpgrade", { requestId });
    const scopes = Array.isArray(result?.scopes) ? result.scopes.map(String) : [];
    if (String(result?.status || "") === "approved" && scopes.length) {
      const identity = await loadIdentity();
      const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
      if (stored?.token) {
        await tokenStore.store({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator", token: stored.token, scopes });
      }
      await setConfig({ scopes });
      try { live?.client?.stop(); } catch { /* ignore */ }
      live = null;
    }
    return { ok: true, status: String(result?.status || ""), scopes, requestId };
  } catch (err) {
    const info = pairError(err);
    return { ok: false, error: info.message, code: info.code };
  }
}

async function pairNow() {
  try {
    await ensureConnected();
    const identity = await loadIdentity();
    const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
    if (!stored?.token) {
      lastError = "connected but no device token was stored";
      return { ok: false, error: lastError };
    }
    lastError = "";
    return { ok: true, status: "paired", scopes: stored.scopes };
  } catch (err) {
    const info = pairError(err);
    lastError = info.message;
    if (info.needsPairing) {
      return { ok: false, needsPairing: true, requestId: info.requestId, message: info.message };
    }
    return { ok: false, error: info.message, code: info.code };
  }
}

// Reachability probe: an unauthenticated connect must answer with a
// `connect.challenge` event. That proves URL, TLS and proxy path are right
// without touching credentials.
function probeUrl(fullUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    let ws;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    const timer = setTimeout(() => done({ ok: false, error: `no answer within ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
    try {
      ws = new WebSocket(wsUrl(fullUrl));
    } catch (err) {
      return done({ ok: false, error: `invalid URL (${String(err?.message || err)})` });
    }
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data));
        if (frame?.type === "event" && frame.event === "connect.challenge") {
          done({ ok: true, protocol: frame.payload?.protocol ?? null });
        }
      } catch {
        /* ignore non-JSON */
      }
    };
    ws.onerror = () => done({ ok: false, error: "connection refused or TLS failed" });
    ws.onclose = (event) => done({ ok: false, error: `closed before challenge (${event.code})` });
  });
}

async function probeGateway(rawUrl) {
  const candidates = schemeCandidates(rawUrl);
  if (!candidates.length) return { ok: false, error: "gateway URL is empty" };
  const tried = [];
  for (const candidate of candidates) {
    const res = await probeUrl(candidate);
    tried.push({ url: candidate, ok: res.ok, error: res.error });
    if (res.ok) return { ok: true, resolvedUrl: candidate, scheme: new URL(candidate).protocol.replace(":", "") };
  }
  return { ok: false, error: tried.map((t) => `${t.url} — ${t.error}`).join("; "), tried };
}

async function handleMessage(msg) {
  try {
    if (msg?.type === "config:get") {
      const cfg = await getConfig();
      const identity = await loadIdentity();
      const stored = await tokenStore.load({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
      return { ok: true, config: { ...cfg, deviceTokenPresent: Boolean(stored?.token) } };
    }
    if (msg?.type === "status") return await statusNow();
    if (msg?.type === "config:set") return { ok: true, config: await setConfig(msg.patch || {}) };
    if (msg?.type === "pair") return await pairNow();
    if (msg?.type === "scopes:requestUpgrade") return await requestScopeUpgrade(msg);
    if (msg?.type === "scopes:waitUpgrade") return await waitScopeUpgrade(msg);
    if (msg?.type === "gateway:test") return await probeGateway(String(msg.gatewayUrl || ""));
    if (msg?.type === "forget") {
      const identity = await loadIdentity();
      await tokenStore.clear({ clientId: CLIENT.id, deviceId: identity.deviceId, role: "operator" });
      await clearRegistry();
      live = null;
      return { ok: true };
    }
    if (msg?.type === "reset") {
      await clearRegistry();
      live = null;
      identityPromise = null;
      await ext.storage.local.clear();
      await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
      return { ok: true };
    }
    if (msg?.type === "page:inspect" || msg?.type === "page:info") {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = msg.tabId ? await ext.tabs.get(msg.tabId) : tabs[0];
      if (!tab) return { ok: false, error: "No active tab" };
      const page = await readTab(tab);
      if (msg.type === "page:info") {
        return { ok: true, selectionLength: page.selection.length, pageTextLength: page.content.length };
      }
      return {
        ok: true,
        tabId: tab.id,
        url: page.url,
        title: page.title,
        selection: page.selection,
        pageTextLength: page.content.length,
      };
    }
    if (msg?.type === "selection:get") {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = msg.tabId ? await ext.tabs.get(msg.tabId) : tabs[0];
      if (!tab) return { ok: false, error: "No active tab" };
      return { ok: true, selection: await readSelection(tab) };
    }
    if (msg?.type === "page:text") {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = msg.tabId ? await ext.tabs.get(msg.tabId) : tabs[0];
      if (!tab) return { ok: false, error: "No active tab" };
      const page = await readTab(tab);
      return { ok: true, text: page.content, length: page.content.length };
    }
    if (msg?.type === "screenshot") {
      const tabs = await ext.tabs.query({ active: true, currentWindow: true });
      const tab = msg.tabId ? await ext.tabs.get(msg.tabId) : tabs[0];
      if (!tab) return { ok: false, error: "No active tab" };
      return { ok: true, ...(await captureScreenshot(tab)) };
    }
    if (msg?.type === "context:consume") {
      return { ok: true, context: await consumePendingContext(msg.tabId) };
    }
    if (msg?.type === "agents:list") return await listAgents();
    if (msg?.type === "sessions:list") return await listSessions(msg);
    if (msg?.type === "site:get") return { ok: true, ...(await getSitePref(String(msg.host || ""))) };
    if (msg?.type === "site:set") return { ok: true, ...(await setSitePref(String(msg.host || ""), msg.includePageText)) };
    if (msg?.type === "session:subscribe") {
      if (!msg.sessionKey) return { ok: false, error: "Choose a thread to subscribe." };
      const cfg = await getConfig();
      const agentId = String(msg.agentId || cfg.agentId || "").trim();
      const { client } = await ensureConnected();
      const subscribed = await subscribeSession(client, msg.sessionKey, agentId);
      return { ok: true, subscribed, sessionKey: msg.sessionKey };
    }
    if (msg?.type === "session:unsubscribe") {
      await unsubscribeSession(msg.sessionKey);
      return { ok: true };
    }
    if (msg?.type === "session:history") return await sessionHistory(msg);
    if (msg?.type === "session:pending") return await sessionPending(msg);
    if (msg?.type === "session:abort") return await sessionAbort(msg);
    if (msg?.type === "session:steerNow") return await sessionSteerNow(msg);
    if (msg?.type === "models:list") return await listModels(msg);
    if (msg?.type === "send") return await send(msg);
    return { ok: false, error: `unknown message ${msg?.type}` };
  } catch (err) {
    const info = pairError(err);
    lastError = info.message;
    return { ok: false, needsPairing: info.needsPairing, requestId: info.requestId, error: info.message, code: info.code };
  }
}

if (IS_FIREFOX) {
  // Firefox resolves the listener's Promise
  ext.runtime.onMessage.addListener((msg) => handleMessage(msg));
} else {
  // Chrome keeps the channel open with `return true`
  ext.runtime.onMessage.addListener((msg, _sender, respond) => {
    handleMessage(msg).then(respond, (err) => respond({ ok: false, error: String(err?.message || err) }));
    return true;
  });
}

// Context menu opens a composer. It never sends a page or selection immediately.
ext.runtime.onInstalled?.addListener(() => {
  ext.contextMenus.removeAll(() => {
    ext.contextMenus.create({ id: "compose", title: "Send to OpenClaw…", contexts: ["page", "selection", "link"] });
    ext.contextMenus.create({
      id: "compose-page",
      title: "Send page text to OpenClaw…",
      contexts: ["page"],
    });
  });
});

ext.contextMenus?.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  // Start the side-panel open before any await so Chrome keeps the user gesture.
  const opening = openComposer(tab);
  opening.catch(reportComposerError);
  const context = {
    selectionText: String(info.selectionText || ""),
    includePageText: info.menuItemId === "compose-page",
    url: tab.url || "",
    title: tab.title || "",
  };
  savePendingContext(tab.id, context)
    .then(() => notifyContextUpdated(tab.id, context))
    .catch(reportComposerError);
});

ext.action?.onClicked?.addListener((tab) => {
  if (!tab) return;
  openComposer(tab).catch(reportComposerError);
});

ext.commands?.onCommand.addListener(async (cmd) => {
  if (cmd !== "send-selection") return;
  try {
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]) await openComposer(tabs[0]);
  } catch (err) {
    lastError = String(err?.message || err);
  }
});

// ------------------------------------------------------ build watch

const BUILD_WATCH_ALARM = "s2oc-build-watch";

async function readBuildInfo() {
  try {
    const res = await fetch(`${ext.runtime.getURL("build-info.json")}?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function loopbackOrigin(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ? u.origin : "";
  } catch {
    return "";
  }
}

async function reportLoadedBuild(buildId) {
  try {
    const cfg = await getConfig();
    const origin = loopbackOrigin(cfg.gatewayUrl || "");
    if (!origin) return;
    const version = ext.runtime.getManifest().version;
    await fetch(`${origin}/__s2oc/report?version=${encodeURIComponent(version)}&buildId=${encodeURIComponent(buildId || "")}`, { cache: "no-store" });
  } catch {}
}

async function watchBuildStamp() {
  const info = await readBuildInfo();
  const diskId = typeof info?.buildId === "string" ? info.buildId : "";
  const stored = (await ext.storage.local.get("s2ocBuild")).s2ocBuild;
  if (!stored) {
    // First start: record this build.
    await ext.storage.local.set({ s2ocBuild: { buildId: diskId, version: info?.version || "" } });
  } else if (diskId && diskId !== stored.buildId) {
    // Record the new stamp before reload so the next start does not reload again.
    await ext.storage.local.set({ s2ocBuild: { buildId: diskId, version: info?.version || "" } });
    ext.runtime.reload();
    return;
  }
  // Report every worker start. A self-reload starts a new worker, so the local
  // relay sees the build that is actually loaded.
  if (info) await reportLoadedBuild(diskId);
  if (!ext.alarms || !info) return;
  try {
    const existing = await ext.alarms.get(BUILD_WATCH_ALARM);
    if (!existing) await ext.alarms.create(BUILD_WATCH_ALARM, { periodInMinutes: IS_FIREFOX ? 1 : 0.5 });
  } catch {}
}

ext.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name === BUILD_WATCH_ALARM) watchBuildStamp().catch(() => {});
});
watchBuildStamp().catch(() => {});
