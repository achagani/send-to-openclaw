export const LIMITS = {
  selection: 60000,
  pageText: 100000,
  selectionInline: 10000,
  pageInline: 4000,
  screenshotBytes: 6 * 1024 * 1024,
  prompt: 12000,
};

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function truncateText(text, max) {
  const value = String(text || '');
  if (value.length <= max) return { text: value, truncated: false, originalLength: value.length };
  return { text: value.slice(0, Math.max(0, max)), truncated: true, originalLength: value.length };
}

export function byteLength(text) {
  return new TextEncoder().encode(String(text || '')).length;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function textDataUrl(text, mimeType = 'text/plain') {
  return `data:${mimeType};base64,${bytesToBase64(new TextEncoder().encode(String(text || '')))}`;
}

export function safeFileName(base, extension) {
  const stem = String(base || 'page')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'page';
  return `${stem}.${extension}`;
}

export function textAttachment({ text, fileName, mimeType = 'text/plain' }) {
  return {
    type: 'file',
    mimeType,
    fileName,
    content: textDataUrl(text, mimeType),
    sizeBytes: byteLength(text),
  };
}

export function imageAttachment({ dataUrl, fileName }) {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error('Screenshot data is not a valid image data URL');
  const padding = match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0;
  return {
    type: 'image',
    mimeType: match[1],
    fileName,
    content: dataUrl,
    sizeBytes: Math.floor((match[2].length * 3) / 4) - padding,
  };
}

export function detectClientEnvironment({ userAgent = '', platform = '', uaPlatform = '' } = {}) {
  const ua = String(userAgent || '');
  let match;
  let browser = '';
  let browserVersion = '';
  if ((match = /Edg\/([\d.]+)/.exec(ua))) { browser = 'Edge'; browserVersion = match[1]; }
  else if ((match = /OPR\/([\d.]+)/.exec(ua))) { browser = 'Opera'; browserVersion = match[1]; }
  else if ((match = /Firefox\/([\d.]+)/.exec(ua))) { browser = 'Firefox'; browserVersion = match[1]; }
  else if ((match = /(?:HeadlessChrome|Chrome)\/([\d.]+)/.exec(ua))) { browser = 'Chrome'; browserVersion = match[1]; }
  else if ((match = /Version\/([\d.]+)/.exec(ua)) && /Safari\//.test(ua)) { browser = 'Safari'; browserVersion = match[1]; }
  let os = String(uaPlatform || '').trim();
  if (!os) {
    if (/CrOS/.test(ua)) os = 'ChromeOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
  }
  if (!os) os = String(platform || '').trim() || 'Unknown OS';
  return { browser: browser || 'Browser', browserVersion, os };
}

export function resolveDeviceIdentity({ config = {}, environment = {} } = {}) {
  const env = environment || {};
  const os = String(env.os || '').trim();
  const browser = [env.browser, env.browserVersion].map((value) => String(value || '').trim()).filter(Boolean).join(' ');
  const node = String(config.browserBindingNode || '').trim();
  const profile = String(config.browserBindingProfile || '').trim();
  const configured = String(config.deviceName || '').trim();
  const name = configured || [os, browser].filter(Boolean).join(' ') || 'Unknown device';
  return { name, os, browser, node, profile };
}

export function deviceSummaryText(device = {}) {
  const parts = [
    String(device.name || '').trim(),
    String(device.node || '').trim() ? `node ${String(device.node).trim()}` : '',
    String(device.browser || '').trim(),
    String(device.profile || '').trim() ? `profile ${String(device.profile).trim()}` : '',
  ];
  return parts.filter(Boolean).join(' · ');
}

export function deviceMessageLines(device = {}) {
  const lines = [];
  const deviceParts = [device.name, device.os, device.browser].map((value) => String(value || '').trim()).filter(Boolean);
  if (deviceParts.length) lines.push(`Device: ${deviceParts.join(' · ')}`);
  const controlParts = [];
  if (String(device.node || '').trim()) controlParts.push(`node ${String(device.node).trim()}`);
  if (String(device.profile || '').trim()) controlParts.push(`profile ${String(device.profile).trim()}`);
  if (controlParts.length) lines.push(`Browser control: ${controlParts.join(' · ')}`);
  return lines;
}

export function browserActionMessageLines(browserBinding = null) {
  if (!browserBinding) return [];
  return [
    'Browser action: the source tab is already bound for this run. Call the browser tool directly for page actions and omit target, node, profile and targetId. Do not inspect gateway configuration or rediscover the route unless a browser call fails; then report the exact tool error.',
  ];
}

export function validatePrompt(prompt) {
  const value = String(prompt || '').trim();
  if (!value) return { ok: false, error: 'Add a prompt before sending.' };
  if (value.length > LIMITS.prompt) return { ok: false, error: `Prompt is too long (${value.length}/${LIMITS.prompt}).` };
  return { ok: true, value };
}

export function validateRouting({ agentId, destination, sessionKey }) {
  if (!String(agentId || '').trim()) return { ok: false, error: 'Choose an agent.' };
  if (destination === 'existing' && !String(sessionKey || '').trim()) return { ok: false, error: 'Choose an existing thread.' };
  if (destination !== 'new' && destination !== 'existing') return { ok: false, error: 'Choose a destination.' };
  return { ok: true };
}

export function buildContextAttachments({ page = {}, options = {} }) {
  const attachments = [];
  const host = hostOf(page.url) || 'page';
  const selection = String(page.selection || '').slice(0, LIMITS.selection);
  const pageText = String(page.pageText || '').slice(0, LIMITS.pageText);
  if (options.includeSelection && selection) {
    attachments.push(textAttachment({ text: selection, fileName: safeFileName(`selection-${host}`, 'txt') }));
  }
  if (options.includePageText && pageText) {
    attachments.push(textAttachment({ text: pageText, fileName: safeFileName(`page-${host}`, 'txt'), mimeType: 'text/plain' }));
  }
  if (options.includeScreenshot && options.screenshotDataUrl) {
    attachments.push(imageAttachment({ dataUrl: options.screenshotDataUrl, fileName: safeFileName(`screenshot-${host}`, 'png') }));
  }
  return attachments;
}

export function composeMessage({ prompt, page = {}, options = {}, attachments = [], device = null, browserBinding = null }) {
  const lines = [String(prompt || '').trim(), '', '---', `Source: ${page.title || hostOf(page.url) || 'Untitled page'}`, page.url || '(URL unavailable)'];
  if (device) lines.push(...deviceMessageLines(device));
  lines.push(...browserActionMessageLines(browserBinding));
  const host = hostOf(page.url) || 'page';
  if (options.includeSelection && page.selection) {
    const part = truncateText(page.selection, LIMITS.selectionInline);
    lines.push('', 'Selected text:', part.text);
    if (part.truncated) {
      lines.push('', `[Selection truncated inline at ${LIMITS.selectionInline} of ${part.originalLength} characters. Full selection is attached as ${safeFileName(`selection-${host}`, 'txt')}.]`);
    }
  }
  if (options.includePageText && page.pageText) {
    const part = truncateText(page.pageText, LIMITS.pageInline);
    lines.push('', 'Page text excerpt:', part.text);
    lines.push('', `[Readable page text is attached as ${safeFileName(`page-${host}`, 'txt')} (${page.pageText.length} characters).]`);
  }
  if (options.includeScreenshot && attachments.some((a) => a.type === 'image')) {
    lines.push('', 'Screenshot: attached.');
  }
  return lines.join('\n');
}

export function controlUiBase(gatewayUrl, controlUiUrl) {
  let base = String(controlUiUrl || gatewayUrl || '').trim().replace(/\/+$/, '');
  if (base.startsWith('ws://')) base = `http://${base.slice(5)}`;
  else if (base.startsWith('wss://')) base = `https://${base.slice(6)}`;
  return base;
}

export function threadUrl({ gatewayUrl, controlUiUrl, sessionKey, agentId }) {
  const base = controlUiBase(gatewayUrl, controlUiUrl);
  if (!base) return '';
  const query = new URLSearchParams({ session: String(sessionKey || ''), agent: String(agentId || '') });
  return `${base}/chat?${query.toString()}`;
}

export function browserToolBinding({ tabId, profile = "contabo-headed", target = "host", node = "", targetId } = {}) {
  const numeric = Number(tabId);
  const safeTabId = Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : 0;
  const routeNode = String(node || "").trim();
  const routeTarget = String(target || "host").trim() || "host";
  if (routeTarget === "node" && !routeNode) throw new Error('browserToolBinding: target "node" needs a node id or name.');
  if (routeTarget === "host" && routeNode) throw new Error('browserToolBinding: a host binding cannot include a node.');
  const resolvedTargetId = String(targetId || "").trim();
  if (!resolvedTargetId) throw new Error('browserToolBinding: a real tab targetId is required.');
  return {
    kind: "tab",
    tabId: safeTabId,
    target: routeTarget,
    ...(routeNode ? { node: routeNode } : {}),
    profile: String(profile || "contabo-headed"),
    targetId: resolvedTargetId,
  };
}

export const QUEUE_MODES = ['followup', 'steer', 'interrupt'];

export const QUEUE_MODE_LABELS = {
  followup: 'Queue',
  steer: 'Steer',
  interrupt: 'Interrupt',
};

export function normalizeQueueMode(value) {
  const mode = String(value || '').trim();
  if (!mode) return 'followup';
  if (!QUEUE_MODES.includes(mode)) throw new Error(`Unknown queue mode: ${mode}.`);
  return mode;
}

export function buildSendRequest({ prompt, page, options, agentId, destination, sessionKey, key, idempotencyKey, browserBinding, queueMode, device }) {
  const promptCheck = validatePrompt(prompt);
  if (!promptCheck.ok) throw new Error(promptCheck.error);
  const routing = validateRouting({ agentId, destination, sessionKey });
  if (!routing.ok) throw new Error(routing.error);
  const attachments = buildContextAttachments({ page, options });
  const message = composeMessage({ prompt: promptCheck.value, page, options, attachments, device, browserBinding });
  const common = {
    message,
    ...(attachments.length ? { attachments } : {}),
    ...(browserBinding ? { toolBindings: { browser: browserBinding } } : {}),
    idempotencyKey,
  };
  if (destination === 'existing') {
    const mode = normalizeQueueMode(queueMode);
    return { method: 'chat.send', params: { ...common, sessionKey, agentId, queueMode: mode }, message, attachments, sessionKey, queueMode: mode };
  }
  const newKey = key || `browser-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  return { method: 'sessions.create', params: { ...common, key: newKey, agentId }, message, attachments, sessionKey: newKey };
}

export function summarizeAgents(result, fallbackAgentId) {
  const agents = Array.isArray(result?.agents) ? result.agents : [];
  const visible = agents
    .filter((a) => a && a.id && a.kind !== 'system')
    .map((a) => ({
      id: a.id,
      name: a.identity?.name || a.name || a.id,
      emoji: a.identity?.emoji || '',
    }));
  if (!visible.length && fallbackAgentId) visible.push({ id: fallbackAgentId, name: fallbackAgentId, emoji: '' });
  return { defaultId: result?.defaultId || fallbackAgentId || visible[0]?.id || '', agents: visible };
}

export function summarizeSessions(result, limit = 15) {
  const rows = Array.isArray(result?.sessions) ? result.sessions : Array.isArray(result?.rows) ? result.rows : [];
  return rows.slice(0, limit).map((r) => ({
    key: r.key,
    title: r.label || r.displayName || r.derivedTitle || r.title || r.key,
    updatedAt: r.lastActivityAt || r.lastInteractionAt || r.updatedAt || 0,
    preview: r.lastMessagePreview || '',
    agentId: r.agentId || '',
  }));
}

export const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max', 'ultra', 'persistent'];

export const EFFORT_LABELS = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  adaptive: 'Adaptive',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
};

export const PERMISSION_MODES = ['read-only', 'guarded', 'workspace', 'full'];

export const PERMISSION_LABELS = {
  'read-only': 'Read only',
  guarded: 'Guarded',
  workspace: 'Workspace',
  full: 'Full access',
};

export const PERMISSION_HINTS = {
  'read-only': 'Can read files in this session workspace. Cannot edit files or run commands.',
  guarded: 'Asks you before doing anything outside the workspace.',
  workspace: 'An AI reviewer approves actions outside the workspace.',
  full: 'Edits files and runs commands anywhere, without review.',
};

export function messageText(message) {
  if (!message) return '';
  if (typeof message === 'string') return message;
  if (typeof message.text === 'string') return message.text;
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('');
  }
  return '';
}

export function stripComposerFooter(text) {
  const value = String(text || '');
  const index = value.indexOf('\n\n---\nSource: ');
  return index >= 0 ? value.slice(0, index) : value;
}

export function normalizeHistory(result, limit = 50) {
  const rows = Array.isArray(result?.messages) ? result.messages : Array.isArray(result?.items) ? result.items : [];
  const turns = [];
  for (const row of rows) {
    if (!row) continue;
    const role = row.role === 'assistant' ? 'assistant' : row.role === 'user' ? 'user' : '';
    if (!role) continue;
    let text = messageText(row).trim();
    if (!text) continue;
    if (role === 'user') text = stripComposerFooter(text).trim();
    if (role === 'assistant' && text === 'NO_REPLY') continue;
    if (!text) continue;
    turns.push({ role, text });
  }
  const max = Math.max(1, Number(limit) || 50);
  return turns.slice(-max);
}

export function normalizePendingInputs(result) {
  const page = result?.pendingInputs && typeof result.pendingInputs === 'object' ? result.pendingInputs : {};
  const rows = Array.isArray(page.items) ? page.items : [];
  const items = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id || '').trim();
    if (!id) continue;
    if (row.message === null) continue;
    const text = stripComposerFooter(messageText(row.message)).trim();
    if (!text) continue;
    const steerNowRaw = row.steerNow && typeof row.steerNow === 'object' ? row.steerNow : null;
    const steerNow = steerNowRaw
      ? { status: String(steerNowRaw.status || ''), tools: Array.isArray(steerNowRaw.tools) ? steerNowRaw.tools.map((t) => String(t)) : [] }
      : null;
    const outcomeRaw = row.steerOutcome;
    const steerOutcome = typeof outcomeRaw === 'string' && outcomeRaw
      ? { status: outcomeRaw, reason: '' }
      : outcomeRaw && typeof outcomeRaw === 'object'
        ? { status: String(outcomeRaw.status || ''), reason: String(outcomeRaw.reason || '') }
        : null;
    items.push({
      id,
      runId: String(row.runId || ''),
      text,
      state: String(row.state || ''),
      queued: Boolean(row.queued) || row.state === 'queued',
      steerNow,
      steerOutcome,
      acceptedAt: Number(row.acceptedAt) || 0,
    });
  }
  const queuedCount = Number.isFinite(Number(page.queuedCount)) ? Number(page.queuedCount) : items.filter((i) => i.queued).length;
  return { items, total: Number.isFinite(Number(page.total)) ? Number(page.total) : items.length, queuedCount };
}

export function validateSelectors({ model, thinkingLevel, permissionMode, scopes } = {}) {
  const value = {};
  const modelValue = String(model || '').trim();
  if (modelValue) {
    if (modelValue.length > 200) return { ok: false, error: 'Model id is too long.' };
    value.model = modelValue;
  }
  const effort = String(thinkingLevel || '').trim();
  if (effort) {
    if (!EFFORT_LEVELS.includes(effort)) return { ok: false, error: `Unknown effort level: ${effort}.` };
    value.thinkingLevel = effort;
  }
  const permission = String(permissionMode || '').trim();
  if (permission) {
    if (!PERMISSION_MODES.includes(permission)) return { ok: false, error: `Unknown permission mode: ${permission}.` };
    if (permission === 'full' && !(Array.isArray(scopes) && scopes.includes('operator.admin'))) {
      return { ok: false, error: 'Full access needs the operator.admin scope.' };
    }
    value.permissionMode = permission;
  }
  return { ok: true, value };
}

export function summarizeModels(result) {
  const rows = Array.isArray(result?.models) ? result.models : [];
  const seen = new Set();
  const models = [];
  for (const row of rows) {
    const id = String(row?.id || row?.model || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: String(row?.name || id), provider: String(row?.provider || '') });
  }
  return models;
}
