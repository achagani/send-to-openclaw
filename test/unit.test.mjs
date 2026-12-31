import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePrompt, validateRouting, composeMessage, buildContextAttachments, buildSendRequest,
  browserToolBinding, browserActionMessageLines, detectClientEnvironment, resolveDeviceIdentity, deviceSummaryText, deviceMessageLines,
  threadUrl, summarizeAgents, summarizeSessions, imageAttachment, safeFileName, LIMITS,
  EFFORT_LEVELS, EFFORT_LABELS, PERMISSION_MODES, PERMISSION_LABELS, PERMISSION_HINTS,
  messageText, stripComposerFooter, normalizeHistory, validateSelectors, summarizeModels,
  QUEUE_MODES, QUEUE_MODE_LABELS, normalizeQueueMode, normalizePendingInputs,
} from '../src/shared.js';
import { parseInline, parseMarkdown } from '../src/markdown.js';
import { ScopeUpgradeService } from '../src/scope-upgrade.js';
import { PANEL_ZOOM_LEVELS, normalizePanelZoom, stepPanelZoom, panelZoomCommand } from '../src/panel-zoom.js';

const page = {
  url: 'https://example.com/article',
  title: 'Example Article',
  selection: 'Selected text marker',
  pageText: 'Full readable page body marker with more context.',
};
const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('prompt validation rejects empty and overlong prompts', () => {
  assert.equal(validatePrompt('   ').ok, false);
  assert.equal(validatePrompt('x'.repeat(LIMITS.prompt + 1)).ok, false);
  assert.deepEqual(validatePrompt('  Ask now  '), { ok: true, value: 'Ask now' });
});

test('routing validation requires an agent and thread for existing destinations', () => {
  assert.equal(validateRouting({ agentId: 'agent-default', destination: 'new' }).ok, true);
  assert.equal(validateRouting({ agentId: '', destination: 'new' }).ok, false);
  assert.equal(validateRouting({ agentId: 'agent-default', destination: 'existing' }).ok, false);
  assert.equal(validateRouting({ agentId: 'agent-default', destination: 'existing', sessionKey: 'agent:x:y' }).ok, true);
});

test('context attachments include selection, page text, and screenshot independently', () => {
  const attachments = buildContextAttachments({ page, options: { includeSelection: true, includePageText: true, includeScreenshot: true, screenshotDataUrl: png1x1 } });
  assert.equal(attachments.length, 3);
  assert.deepEqual(attachments.map((a) => [a.type, a.mimeType, a.fileName]), [
    ['file', 'text/plain', 'selection-example.com.txt'],
    ['file', 'text/plain', 'page-example.com.txt'],
    ['image', 'image/png', 'screenshot-example.com.png'],
  ]);
  assert.match(attachments[0].content, /^data:text\/plain;base64,/);
  assert.ok(attachments[0].sizeBytes > 0);
});

test('message composition preserves prompt first and labels context clearly', () => {
  const attachments = buildContextAttachments({ page, options: { includeSelection: true, includeScreenshot: true, screenshotDataUrl: png1x1 } });
  const message = composeMessage({ prompt: 'Summarize the selection.', page, options: { includeSelection: true, includeScreenshot: true }, attachments });
  assert.match(message, /^Summarize the selection\./);
  assert.match(message, /Source: Example Article/);
  assert.match(message, /https:\/\/example\.com\/article/);
  assert.match(message, /Selected text:\nSelected text marker/);
  assert.match(message, /Screenshot: attached\./);
});

test('long selection is truncated inline with an explicit attachment notice', () => {
  const longSelection = 'a'.repeat(LIMITS.selectionInline + 42);
  const longPage = { ...page, selection: longSelection };
  const attachments = buildContextAttachments({ page: longPage, options: { includeSelection: true } });
  const message = composeMessage({ prompt: 'Review', page: longPage, options: { includeSelection: true }, attachments });
  assert.match(message, /Selection truncated inline/);
  assert.match(message, /Full selection is attached as selection-example\.com\.txt/);
  assert.ok(attachments[0].sizeBytes >= longSelection.length);
});

test('new send uses sessions.create with key, idempotency, and attachments', () => {
  const binding = browserToolBinding({ tabId: 42, profile: 'contabo-headed', target: 'host', targetId: 'AEA83B774F7C1AEE1AEE41E534EFBCFF' });
  const built = buildSendRequest({ prompt: 'Summarize this', page, options: { includeSelection: true, includePageText: true }, agentId: 'agent-default', destination: 'new', idempotencyKey: 'idem-1', key: 'browser-test-key', browserBinding: binding });
  assert.equal(built.method, 'sessions.create');
  assert.equal(built.params.agentId, 'agent-default');
  assert.equal(built.params.key, 'browser-test-key');
  assert.equal(built.params.idempotencyKey, 'idem-1');
  assert.equal(built.params.attachments.length, 2);
  assert.deepEqual(built.params.toolBindings.browser, { kind: 'tab', tabId: 42, target: 'host', profile: 'contabo-headed', targetId: 'AEA83B774F7C1AEE1AEE41E534EFBCFF' });
  assert.match(built.message, /Browser action: the source tab is already bound for this run\./);
  assert.match(built.message, /omit target, node, profile and targetId/);
  assert.equal(built.sessionKey, 'browser-test-key');
});

test('browser action guidance is present only with a tab binding', () => {
  assert.deepEqual(browserActionMessageLines(null), []);
  const binding = browserToolBinding({ tabId: 7, profile: 'do-workstation', target: 'node', node: 'omarchy-workstation', targetId: 'ABC123' });
  assert.equal(browserActionMessageLines(binding).length, 1);
  const bound = composeMessage({ prompt: 'Open roles', page, options: {}, browserBinding: binding });
  const unbound = composeMessage({ prompt: 'Open roles', page, options: {} });
  assert.match(bound, /Call the browser tool directly for page actions/);
  assert.match(bound, /Do not inspect gateway configuration or rediscover the route/);
  assert.doesNotMatch(unbound, /Browser action:/);
});

test('node browser binding carries the node and requires a real targetId', () => {
  const binding = browserToolBinding({ tabId: 7, profile: 'do-workstation', target: 'node', node: 'omarchy-workstation', targetId: 'AEA83B774F7C1AEE1AEE41E534EFBCFF' });
  assert.deepEqual(binding, { kind: 'tab', tabId: 7, target: 'node', node: 'omarchy-workstation', profile: 'do-workstation', targetId: 'AEA83B774F7C1AEE1AEE41E534EFBCFF' });
  assert.throws(() => browserToolBinding({ tabId: 7, profile: 'do-workstation', target: 'node', targetId: 'X' }), /needs a node/);
  assert.throws(() => browserToolBinding({ tabId: 7, profile: 'do-workstation', target: 'host', node: 'omarchy-workstation', targetId: 'X' }), /cannot include a node/);
  assert.throws(() => browserToolBinding({ tabId: 7, profile: 'do-workstation' }), /targetId is required/);
});

test('device identity is detected, resolved, and written into the message', () => {
  const environment = detectClientEnvironment({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.40 Safari/537.36', platform: 'Linux x86_64', uaPlatform: 'Linux' });
  assert.deepEqual(environment, { browser: 'Chrome', browserVersion: '143.0.7499.40', os: 'Linux' });
  const device = resolveDeviceIdentity({ config: { deviceName: 'omarchy-workstation', browserBindingNode: 'omarchy-workstation', browserBindingProfile: 'do-workstation' }, environment });
  assert.equal(device.name, 'omarchy-workstation');
  assert.equal(deviceSummaryText(device), 'omarchy-workstation · node omarchy-workstation · Chrome 143.0.7499.40 · profile do-workstation');
  assert.deepEqual(deviceMessageLines(device), ['Device: omarchy-workstation · Linux · Chrome 143.0.7499.40', 'Browser control: node omarchy-workstation · profile do-workstation']);
  const message = composeMessage({ prompt: 'Summarize.', page, options: { includeSelection: false }, attachments: [], device });
  assert.match(message, /\nDevice: omarchy-workstation · Linux · Chrome 143\.0\.7499\.40\nBrowser control: node omarchy-workstation · profile do-workstation/);
  const built = buildSendRequest({ prompt: 'Summarize.', page, options: { includeSelection: false }, agentId: 'agent-default', destination: 'new', idempotencyKey: 'idem-3', key: 'browser-device-key', device });
  assert.match(built.message, /Device: omarchy-workstation/);
  assert.match(built.message, /Browser control: node omarchy-workstation/);
});

test('existing send uses chat.send with followup queue mode', () => {
  const built = buildSendRequest({ prompt: 'Follow up', page, options: { includeSelection: true }, agentId: 'agent-default', destination: 'existing', sessionKey: 'agent:agent-default:dashboard:abc', idempotencyKey: 'idem-2' });
  assert.equal(built.method, 'chat.send');
  assert.equal(built.params.sessionKey, 'agent:agent-default:dashboard:abc');
  assert.equal(built.params.queueMode, 'followup');
  assert.equal(built.params.agentId, 'agent-default');
});

test('queue mode normalization defaults, accepts known modes, and rejects others', () => {
  assert.deepEqual(QUEUE_MODES, ['followup', 'steer', 'interrupt']);
  assert.equal(QUEUE_MODE_LABELS.followup, 'Queue');
  assert.equal(QUEUE_MODE_LABELS.steer, 'Steer');
  assert.equal(QUEUE_MODE_LABELS.interrupt, 'Interrupt');
  assert.equal(normalizeQueueMode(undefined), 'followup');
  assert.equal(normalizeQueueMode(''), 'followup');
  assert.equal(normalizeQueueMode('   '), 'followup');
  assert.equal(normalizeQueueMode(' steer '), 'steer');
  assert.equal(normalizeQueueMode('interrupt'), 'interrupt');
  assert.throws(() => normalizeQueueMode('cancel'), /Unknown queue mode: cancel\./);
});

test('existing send carries the requested queue mode', () => {
  const base = { prompt: 'Steer it', page, options: { includeSelection: true }, agentId: 'agent-default', destination: 'existing', sessionKey: 'agent:agent-default:dashboard:abc', idempotencyKey: 'idem-3' };
  const steer = buildSendRequest({ ...base, queueMode: 'steer' });
  assert.equal(steer.params.queueMode, 'steer');
  assert.equal(steer.queueMode, 'steer');
  const interrupt = buildSendRequest({ ...base, queueMode: 'interrupt' });
  assert.equal(interrupt.params.queueMode, 'interrupt');
  assert.equal(interrupt.queueMode, 'interrupt');
  const fallback = buildSendRequest({ ...base, queueMode: '  ' });
  assert.equal(fallback.params.queueMode, 'followup');
  assert.equal(fallback.queueMode, 'followup');
  assert.throws(() => buildSendRequest({ ...base, queueMode: 'cancel' }), /Unknown queue mode: cancel\./);
});

test('pending inputs normalize queued rows and drop unusable entries', () => {
  const result = normalizePendingInputs({
    pendingInputs: {
      total: 9,
      queuedCount: 2,
      items: [
        { id: 'pi-1', runId: 'run-1', message: { content: [{ type: 'text', text: 'First queued\n\n---\nSource: Example Article\nhttps://example.com/article' }] }, state: 'queued', queued: true, steerNow: { status: 'blocked', tools: ['exec', 7] }, steerOutcome: { status: 'queued', reason: 'busy' }, acceptedAt: 123 },
        { id: 'pi-2', runId: 'run-1', message: { text: 'Second waiting' }, state: 'pending', steerNow: { status: 'available', tools: [] }, steerOutcome: 'steered' },
        { id: '', message: { text: 'no id' } },
        { id: 'pi-3', message: null },
        { id: 'pi-4', message: { text: '   ' } },
      ],
    },
  });
  assert.equal(result.total, 9);
  assert.equal(result.queuedCount, 2);
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.items[0], {
    id: 'pi-1', runId: 'run-1', text: 'First queued', state: 'queued', queued: true,
    steerNow: { status: 'blocked', tools: ['exec', '7'] },
    steerOutcome: { status: 'queued', reason: 'busy' },
    acceptedAt: 123,
  });
  assert.deepEqual(result.items[1], {
    id: 'pi-2', runId: 'run-1', text: 'Second waiting', state: 'pending', queued: false,
    steerNow: { status: 'available', tools: [] },
    steerOutcome: { status: 'steered', reason: '' },
    acceptedAt: 0,
  });
  const derived = normalizePendingInputs({ pendingInputs: { items: [
    { id: 'pi-5', message: 'Queued body', state: 'queued' },
    { id: 'pi-6', message: 'Waiting body', state: 'pending' },
  ] } });
  assert.equal(derived.total, 2);
  assert.equal(derived.queuedCount, 1);
  assert.equal(derived.items[0].queued, true);
  assert.equal(derived.items[1].queued, false);
  assert.equal(derived.items[0].steerNow, null);
  assert.equal(derived.items[0].steerOutcome, null);
  assert.deepEqual(normalizePendingInputs(null), { items: [], total: 0, queuedCount: 0 });
});

test('thread links use the current Control UI query format', () => {
  const url = threadUrl({ gatewayUrl: 'ws://127.0.0.1:18789', controlUiUrl: 'https://gateway.example', sessionKey: 'agent:agent-parents-health:browser-123', agentId: 'agent-parents-health' });
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://gateway.example');
  assert.equal(parsed.pathname, '/chat');
  assert.equal(parsed.searchParams.get('session'), 'agent:agent-parents-health:browser-123');
  assert.equal(parsed.searchParams.get('agent'), 'agent-parents-health');
});

test('agent and session summaries are selector-safe', () => {
  const agents = summarizeAgents({ defaultId: 'agent-default', agents: [
    { id: 'system', kind: 'system', name: 'System' },
    { id: 'agent-default', name: 'Torque', identity: { name: 'Torque', emoji: '⚡' } },
  ] }, 'agent-default');
  assert.equal(agents.agents.length, 1);
  assert.deepEqual(agents.agents[0], { id: 'agent-default', name: 'Torque', emoji: '⚡' });
  const sessions = summarizeSessions({ sessions: [
    { key: 'k1', displayName: 'Named', lastActivityAt: 5 },
    { key: 'k2', derivedTitle: 'Derived', updatedAt: 4 },
  ] });
  assert.equal(sessions[0].title, 'Named');
  assert.equal(sessions[1].title, 'Derived');
});

test('image and filename helpers validate input', () => {
  const image = imageAttachment({ dataUrl: png1x1, fileName: 'shot.png' });
  assert.equal(image.type, 'image');
  assert.ok(image.sizeBytes > 0);
  assert.throws(() => imageAttachment({ dataUrl: 'not-an-image', fileName: 'bad.png' }));
  assert.equal(safeFileName('Selection: Example.com!', 'txt'), 'selection-example.com.txt');
});

test('effort and permission option lists are complete and labelled', () => {
  assert.deepEqual(EFFORT_LEVELS, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive', 'max', 'ultra', 'persistent']);
  for (const level of EFFORT_LEVELS) assert.ok(EFFORT_LABELS[level]);
  assert.deepEqual(PERMISSION_MODES, ['read-only', 'guarded', 'workspace', 'full']);
  for (const mode of PERMISSION_MODES) {
    assert.ok(PERMISSION_LABELS[mode]);
    assert.ok(PERMISSION_HINTS[mode]);
  }
});

test('selector validation accepts empty defaults and rejects bad values', () => {
  assert.deepEqual(validateSelectors({}), { ok: true, value: {} });
  assert.deepEqual(validateSelectors({ model: '  ', thinkingLevel: '', permissionMode: '' }), { ok: true, value: {} });
  assert.deepEqual(
    validateSelectors({ model: 'claude-opus-5-5', thinkingLevel: 'high', permissionMode: 'workspace', scopes: ['operator.read'] }),
    { ok: true, value: { model: 'claude-opus-5-5', thinkingLevel: 'high', permissionMode: 'workspace' } },
  );
  assert.deepEqual(validateSelectors({ thinkingLevel: 'turbo' }), { ok: false, error: 'Unknown effort level: turbo.' });
  assert.deepEqual(validateSelectors({ permissionMode: 'root' }), { ok: false, error: 'Unknown permission mode: root.' });
  assert.deepEqual(validateSelectors({ permissionMode: 'full' }), { ok: false, error: 'Full access needs the operator.admin scope.' });
  assert.equal(validateSelectors({ permissionMode: 'full', scopes: ['operator.admin'] }).ok, true);
  assert.equal(validateSelectors({ model: 'x'.repeat(201) }).ok, false);
});

test('message text extraction handles strings and content parts', () => {
  assert.equal(messageText('hello'), 'hello');
  assert.equal(messageText({ text: 'plain' }), 'plain');
  assert.equal(messageText({ content: 'inline' }), 'inline');
  assert.equal(messageText({ content: [{ type: 'text', text: 'a' }, 'b', { type: 'text', text: 'c' }] }), 'abc');
  assert.equal(messageText(null), '');
});

test('history normalization strips footers and drops NO_REPLY', () => {
  const composer = 'Summarize this\n\n---\nSource: Example Article\nhttps://example.com/article';
  assert.equal(stripComposerFooter(composer), 'Summarize this');
  assert.equal(stripComposerFooter('no footer'), 'no footer');
  const result = {
    messages: [
      { role: 'user', content: composer },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer one.' }] },
      { role: 'assistant', content: 'NO_REPLY' },
      { role: 'system', content: 'ignored' },
      { role: 'assistant', content: '   ' },
      { role: 'user', content: 'Second question' },
      { role: 'assistant', content: 'Answer two.' },
    ],
  };
  assert.deepEqual(normalizeHistory(result), [
    { role: 'user', text: 'Summarize this' },
    { role: 'assistant', text: 'Answer one.' },
    { role: 'user', text: 'Second question' },
    { role: 'assistant', text: 'Answer two.' },
  ]);
  assert.equal(normalizeHistory(result, 2).length, 2);
  assert.deepEqual(normalizeHistory({ items: [{ role: 'user', text: 'via items' }] }), [{ role: 'user', text: 'via items' }]);
  assert.deepEqual(normalizeHistory(null), []);
});

test('model summaries dedupe ids and keep names', () => {
  const models = summarizeModels({ models: [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic' },
    { id: 'claude-opus-5-5', name: 'Dupe' },
    { model: 'deepseek-v4.1-flash' },
    { id: '   ' },
  ] });
  assert.deepEqual(models, [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic' },
    { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', provider: '' },
  ]);
});

test('inline markdown parses strong, em, code, del, links and escapes', () => {
  const plain = (nodes) => nodes.map((n) => n.type === 'text' ? n.text : n.type === 'br' ? '\n' : n.children ? plain(n.children) : n.text).join('');
  const nodes = parseInline('**bold** and *em* and `x*y` and ~~old~~ then [site](https://example.com) and [bad](javascript:alert(1))');
  assert.equal(nodes.find((n) => n.type === 'strong').children[0].text, 'bold');
  assert.equal(nodes.find((n) => n.type === 'em').children[0].text, 'em');
  assert.equal(nodes.find((n) => n.type === 'code').text, 'x*y');
  assert.equal(nodes.find((n) => n.type === 'del').children[0].text, 'old');
  const link = nodes.find((n) => n.type === 'link' && n.href === 'https://example.com');
  assert.equal(link.text, 'site');
  assert.equal(nodes.find((n) => n.type === 'link' && n.href.startsWith('javascript')).text, 'bad');
  assert.equal(plain(parseInline('a_b_c stays')), 'a_b_c stays');
  assert.equal(plain(parseInline('line1\nline2')), 'line1\nline2');
  assert.equal(plain(parseInline('\\*not em\\*')), '*not em*');
});

test('block markdown parses headings, lists, code, quotes, rules and tables', () => {
  const blocks = parseMarkdown([
    '## Title',
    '',
    'Intro with **bold**.',
    '',
    '- one',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '> quoted line',
    '',
    '---',
    '',
    '| Name | Value |',
    '| --- | --- |',
    '| A | 1 |',
  ].join('\n'));
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'list', 'list', 'code', 'quote', 'hr', 'table']);
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[2].ordered, false);
  assert.deepEqual(blocks[2].items.map((i) => i[0].text), ['one', 'two']);
  assert.equal(blocks[3].ordered, true);
  assert.equal(blocks[4].lang, 'js');
  assert.equal(blocks[4].text, 'const a = 1;');
  assert.equal(blocks[5].children[0].text, 'quoted line');
  assert.deepEqual(blocks[7].header.map((c) => c[0].text), ['Name', 'Value']);
  assert.equal(blocks[7].rows[0][1][0].text, '1');
  assert.deepEqual(parseMarkdown(''), []);
});

test('scope upgrades persist the rotated device token through the request/check flow', async () => {
  const records = new Map();
  const tokenStore = {
    store: async record => { records.set(record.deviceId, record); },
  };
  let reconnects = 0;
  const approvedScopes = [];
  const client = { request: async (method) => method === 'device.scopes.requestUpgrade'
    ? { requestId: 'upgrade-1' }
    : { status: 'approved', requestId: 'upgrade-1', deviceToken: 'rotated-device-token', scopes: ['operator.read', 'operator.write', 'operator.admin'] } };
  const service = new ScopeUpgradeService({ tokenStore, reconnect: () => { reconnects += 1; }, onApproved: async scopes => { approvedScopes.push(scopes); } });
  const binding = { clientId: 'client', deviceId: 'device', role: 'operator' };
  const requested = await service.request({ client, binding, scopes: ['operator.read', 'operator.write', 'operator.admin'] });
  assert.equal(requested.requestId, 'upgrade-1');
  const result = await service.wait({ client, binding, requestId: 'upgrade-1' });
  assert.equal(result.status, 'approved');
  assert.equal(records.get('device').token, 'rotated-device-token');
  assert.deepEqual(records.get('device').scopes, ['operator.read', 'operator.write', 'operator.admin']);
  assert.equal(reconnects, 1);
  assert.deepEqual(approvedScopes, [['operator.read', 'operator.write', 'operator.admin']]);
});

test('scope upgrade check after a worker restart still persists rotated credentials', async () => {
  const records = new Map();
  const tokenStore = { store: async record => { records.set(record.deviceId, record); } };
  let reconnects = 0;
  const client = { request: async () => ({ status: 'approved', requestId: 'upgrade-2', deviceToken: 'replacement-token', scopes: ['operator.read', 'operator.write'] }) };
  const service = new ScopeUpgradeService({ tokenStore, reconnect: () => { reconnects += 1; } });
  const binding = { clientId: 'client', deviceId: 'device-2', role: 'operator' };
  const result = await service.wait({ client, binding, requestId: 'upgrade-2' });
  assert.equal(result.status, 'approved');
  assert.equal(records.get('device-2').token, 'replacement-token');
  assert.equal(reconnects, 1);
});

test('approved scope upgrade without rotated credentials is rejected', async () => {
  const service = new ScopeUpgradeService({ tokenStore: { store: async () => { throw new Error('must not store'); } }, reconnect: () => {} });
  const client = { request: async () => ({ status: 'approved', requestId: 'upgrade-3', scopes: ['operator.read'] }) };
  await assert.rejects(service.wait({ client, binding: { clientId: 'client', deviceId: 'device-3', role: 'operator' }, requestId: 'upgrade-3' }), /did not return rotated credentials/);
});

test('panel zoom clamps, steps, and resets to supported levels', () => {
  assert.equal(normalizePanelZoom(undefined), 100);
  assert.equal(normalizePanelZoom(1000), 200);
  assert.equal(normalizePanelZoom(1), 80);
  assert.equal(stepPanelZoom(100, 'increase'), 110);
  assert.equal(stepPanelZoom(100, 'decrease'), 90);
  assert.equal(stepPanelZoom(200, 'increase'), 200);
  assert.equal(stepPanelZoom(80, 'decrease'), 80);
  assert.deepEqual(PANEL_ZOOM_LEVELS, [80, 90, 100, 110, 125, 150, 175, 200]);
});

test('panel zoom accepts Ctrl/Cmd plus, equals, minus and reset including numpad', () => {
  assert.equal(panelZoomCommand({ ctrlKey:true, key:'=', code:'Equal' }), 'increase');
  assert.equal(panelZoomCommand({ metaKey:true, key:'+', code:'Equal' }), 'increase');
  assert.equal(panelZoomCommand({ ctrlKey:true, code:'NumpadAdd' }), 'increase');
  assert.equal(panelZoomCommand({ ctrlKey:true, key:'-', code:'Minus' }), 'decrease');
  assert.equal(panelZoomCommand({ ctrlKey:true, key:'_', code:'NumpadSubtract' }), 'decrease');
  assert.equal(panelZoomCommand({ metaKey:true, key:'0', code:'Digit0' }), 'reset');
  assert.equal(panelZoomCommand({ ctrlKey:true, code:'Numpad0' }), 'reset');
  assert.equal(panelZoomCommand({ key:'+', code:'Equal' }), null);
  assert.equal(panelZoomCommand({ ctrlKey:true, altKey:true, key:'+', code:'Equal' }), null);
});
