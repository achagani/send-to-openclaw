import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';

const ROOT = process.cwd();
const profile = path.join(ROOT, 'dist', 'qa-profile');
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });

const port = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const chrome = spawn('/opt/google/chrome/chrome', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--enable-unsafe-extension-debugging', `--user-data-dir=${profile}`,
  `--remote-debugging-port=${port}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeErr = '';
chrome.stderr.on('data', d => { chromeErr += String(d); });

async function waitJson(url, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Chrome did not expose CDP: ${chromeErr.slice(-500)}`);
}

let ws;
try {
  const version = await waitJson(`http://127.0.0.1:${port}/json/version`);
  ws = new WebSocket(version.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(String(e.data));
    if (!m.id || !pending.has(m.id)) return;
    const p = pending.get(m.id); pending.delete(m.id);
    if (m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; setTimeout(() => reject(new Error('CDP open timeout')), 10000); });
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`Timeout ${method}`)); } }, 20000);
  });
  const loaded = await call('Extensions.loadUnpacked', { path: path.join(ROOT, 'dist', 'chrome') });
  assert.ok(loaded?.id, 'extension id');
  const { targetId } = await call('Target.createTarget', { url: `chrome-extension://${loaded.id}/sidepanel.html` });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  await call('Runtime.enable', {}, sessionId);
  await call('Page.enable', {}, sessionId);
  await call('Emulation.setDeviceMetricsOverride', { width: 400, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  const evaluate = async expression => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  for (let i = 0; i < 50; i++) {
    if (await evaluate(`document.readyState === 'complete' && document.getElementById('connectionState')?.textContent !== 'Checking connection…'`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await evaluate(`chrome.storage.local.set({config:{gatewayUrl:'http://127.0.0.1:40163',agentId:'agent-default',scopes:['operator.read','operator.write']}}).then(()=>true)`);
  await call('Page.reload', {}, sessionId);
  for (let i = 0; i < 50; i++) {
    if (await evaluate(`document.readyState === 'complete' && document.getElementById('connectionState')?.textContent !== 'Checking connection…'`).catch(() => false)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const before = await evaluate(`(()=>{
    const q=id=>document.getElementById(id);
    const quick=document.querySelector('.quick-chip');
    q('prompt').value=''; quick.click();
    const rects=[...document.querySelectorAll('main, .card, .topbar')].map(e=>e.getBoundingClientRect());
    return {
      connection:q('connectionState').textContent,
      pairVisible:!q('pairBanner').hidden,
      sendDisabled:q('sendButton').disabled,
      pageTitle:q('pageTitle').textContent,
      contextError:q('contextError').textContent,
      contextErrorVisible:!q('contextError').hidden,
      agent:q('agentSelect').value,
      quickPrompt:q('prompt').value,
      hasHorizontalOverflow:document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      width:document.documentElement.clientWidth,
      height:document.documentElement.scrollHeight,
      focusable:[...document.querySelectorAll('button,select,textarea,input')].filter(e=>!e.disabled).length,
      cards:rects.length,
    };
  })()`);
  assert.equal(before.connection, 'Not connected');
  assert.equal(before.pairVisible, true);
  assert.equal(before.sendDisabled, true);
  assert.equal(before.agent, 'agent-default');
  assert.equal(before.quickPrompt, 'Summarize this clearly.');
  assert.equal(before.hasHorizontalOverflow, false);
  assert.ok(before.width >= 300);
  assert.ok(before.focusable >= 8);
  const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  const out = path.join(ROOT, 'dist', 'qa-sidepanel.png');
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));

  const initScript = `(() => {
    const originalSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async message => {
      if (message?.type === 'gateway:event') return originalSend(message);
      switch (message?.type) {
        case 'status': return { ok: true, paired: true, agentId: 'agent-default', gatewayUrl: 'http://127.0.0.1:40163', controlUiUrl: 'https://gateway.example', scopes: ['operator.read','operator.write'] };
        case 'config:get': return { ok: true, config: { gatewayUrl: 'http://127.0.0.1:40163', controlUiUrl: 'https://gateway.example', agentId: 'agent-default', scopes: ['operator.read','operator.write'] } };
        case 'config:set': { window.__qaConfigSets = window.__qaConfigSets || []; window.__qaConfigSets.push(message.patch); return { ok: true, config: { gatewayUrl: 'http://127.0.0.1:40163', controlUiUrl: 'https://gateway.example', agentId: 'agent-default', scopes: ['operator.read','operator.write'], ...message.patch } }; }
        case 'context:consume': { const c = window.__qaPendingContext || null; window.__qaPendingContext = null; return { ok: true, context: c }; }
        case 'page:inspect': return { ok: true, tabId: 1, url: 'https://example.com/article', title: 'Example Article', selection: window.__qaSelection || 'DORA metrics measure delivery performance.', pageTextLength: 1234 };
        case 'selection:get': return { ok: true, selection: window.__qaSelection || 'DORA metrics measure delivery performance.' };
        case 'page:text': return { ok: true, text: 'Full page text content.', length: 22 };
        case 'agents:list': return { ok: true, defaultId: 'agent-default', agents: [{ id: 'agent-default', name: 'Torque', emoji: '⚡' }, { id: 'agent-parents-health', name: 'Hygieia', emoji: '🩺' }] };
        case 'sessions:list': return { ok: true, sessions: [...(window.__qaIncludeBrowserThread ? [{ key: 'agent:agent-default:browser-qa', title: 'Browser QA', preview: '', updatedAt: 3 }] : []), { key: 'agent:agent-default:existing-1', title: 'Existing topic', preview: '', updatedAt: 1 }, { key: 'agent:agent-default:existing-2', title: 'Second thread', preview: '', updatedAt: 2 }] };
        case 'screenshot': return { ok: true, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', sizeBytes: 68 };
        case 'session:subscribe': return { ok: true, subscribed: true, sessionKey: message.sessionKey };
        case 'session:unsubscribe': return { ok: true };
        case 'session:history': return { ok: true, sessionKey: message.sessionKey, turns: [], inFlight: null, agentId: message.agentId };
        case 'session:pending': {
          window.__qaPendingCalls = window.__qaPendingCalls || [];
          window.__qaPendingCalls.push({ message, inFlight: Boolean(window.__qaSendInFlight) });
          const items = window.__qaPending || [];
          return { ok: true, sessionKey: message.sessionKey, sessionId: 'sess-qa-1', inFlight: window.__qaRunningRun ? { runId: window.__qaActiveRun || 'run-qa-4' } : null, pendingInputs: { items, total: items.length, queuedCount: items.filter(i => i.queued).length } };
        }
        case 'session:abort': {
          window.__qaAbortCalls = window.__qaAbortCalls || [];
          window.__qaAbortCalls.push(message);
          return { ok: true, sessionKey: message.sessionKey, runId: message.runId, aborted: true, status: 'aborted', runIds: [message.runId] };
        }
        case 'session:steerNow': {
          window.__qaSteerNowCalls = window.__qaSteerNowCalls || [];
          window.__qaSteerNowCalls.push(message);
          return window.__qaSteerNowResult || { ok: true, sessionKey: message.sessionKey, runId: message.runId, status: 'accepted', tools: [], reason: '' };
        }
        case 'models:list': return { ok: true, models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', provider: 'ollama-cloud' }, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic' }] };
        case 'send': {
          window.__qaSends = window.__qaSends || [];
          window.__qaSends.push(message);
          window.__qaSendCount = (window.__qaSendCount || 0) + 1;
          const qaSend = window.__qaSendCount;
          const running = Boolean(window.__qaRunningRun);
          const mode = message.queueMode || 'followup';
          const forcedRunId = window.__qaForceRunId || null;
          window.__qaForceRunId = null;
          const runId = forcedRunId || (qaSend === 1 ? 'run-qa' : (running && mode === 'steer' ? 'run-qa-submit-' + qaSend : 'run-qa-' + qaSend));
          window.__qaSendInFlight = true;
          const result = {
            ok: true,
            sessionKey: 'agent:agent-default:browser-qa',
            subscribed: true,
            openUrl: 'https://gateway.example/chat?session=agent%3Aagent-default%3Abrowser-qa&agent=agent-default',
            threadCreated: qaSend === 1,
            attachmentCount: qaSend === 1 ? 2 : 0,
            sessionId: 'sess-qa-1',
            queueMode: running ? mode : 'followup',
            runId,
            ...(running ? { responseStatus: mode === 'followup' ? 'queued' : mode === 'steer' ? 'steered' : 'accepted' } : {}),
            ...(running && mode === 'interrupt' ? { interruptedActiveRun: true } : {}),
          };
          if (window.__qaHoldSend) {
            return new Promise(resolve => {
              window.__qaResolveSend = () => {
                window.__qaSendInFlight = false;
                window.__qaHoldSend = false;
                window.__qaResolveSend = null;
                resolve(result);
              };
            });
          }
          return new Promise(resolve => setTimeout(() => {
            window.__qaSendInFlight = false;
            resolve(result);
          }, 350));
        }
        default: return originalSend(message);
      }
    };
  })();`;
  await call('Page.addScriptToEvaluateOnNewDocument', { source: initScript }, sessionId);
  await call('Page.reload', {}, sessionId);
  for (let i = 0; i < 60; i++) {
    const ready = await evaluate(`document.readyState === 'complete' && document.getElementById('connectionState')?.textContent === 'Connected' && document.getElementById('agentSelect')?.options.length === 2`).catch(() => false);
    if (ready) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const swTarget = (await call('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url === `chrome-extension://${loaded.id}/background.js`);
  assert.ok(swTarget, 'extension service worker target');
  const { sessionId: swSessionId } = await call('Target.attachToTarget', { targetId: swTarget.targetId, flatten: true });
  async function emitGatewayEvent(payload, eventName = 'chat') {
    const expression = `chrome.runtime.sendMessage({type:'gateway:event',event:{event:${JSON.stringify(eventName)},payload:${JSON.stringify(payload)}}}).then(()=>true).catch(()=>false)`;
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, swSessionId);
    return r.result?.value;
  }
  const paired = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('prompt').value = 'Summarize this';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    return {
      connection: q('connectionState').textContent,
      pairVisible: !q('pairBanner').hidden,
      agents: [...q('agentSelect').options].map(o => o.value),
      existingEnabled: !q('existingDestination').disabled,
      sendEnabled: !q('sendButton').disabled,
      selectionText: q('selectionPreview').textContent,
      pageTitle: q('pageTitle').textContent,
      modelOptions: [...q('modelSelect').options].map(o => o.value),
      effortOptions: [...q('effortSelect').options].map(o => o.value),
      permissionOptions: [...q('permissionSelect').options].map(o => ({ value: o.value, disabled: o.disabled })),
    };
  })()`);
  assert.equal(paired.connection, 'Connected');
  assert.equal(paired.pairVisible, false);
  assert.deepEqual(paired.agents, ['agent-default', 'agent-parents-health']);
  assert.equal(paired.existingEnabled, true);
  assert.equal(paired.sendEnabled, true);
  assert.match(paired.selectionText, /DORA metrics/);
  assert.deepEqual(paired.modelOptions, ['', 'deepseek-v4.1-flash', 'claude-opus-5-5']);
  assert.equal(paired.effortOptions.length, 11);
  assert.deepEqual(paired.effortOptions.slice(0, 3), ['', 'off', 'minimal']);
  assert.equal(paired.permissionOptions.length, 5);
  assert.deepEqual(paired.permissionOptions.find(o => o.value === 'full'), { value: 'full', disabled: true });
  assert.equal(paired.permissionOptions.find(o => o.value === 'workspace').disabled, false);

  const selectors = await evaluate(`(async () => {
    const q = id => document.getElementById(id);
    q('effortSelect').value = 'high';
    q('effortSelect').dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 150));
    return {
      effort: q('effortSelect').value,
      hint: q('permissionHint').textContent,
      saved: (window.__qaConfigSets || []).slice(-1)[0] || null,
      errorHidden: q('selectorError').hidden,
    };
  })()`);
  assert.equal(selectors.effort, 'high');
  assert.match(selectors.hint, /agent default/i);
  assert.equal(selectors.errorHidden, true);
  assert.deepEqual(selectors.saved, { model: '', thinkingLevel: 'high', permissionMode: '' });
  const toggle = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('includeSelection').click();
    const off = { summary: q('includedSummary').textContent, excluded: q('selectionPreviewWrap').classList.contains('excluded'), label: q('selectionPreviewLabel').textContent };
    q('includeSelection').click();
    return { ...off, onSummary: q('includedSummary').textContent, onLabel: q('selectionPreviewLabel').textContent };
  })()`);
  assert.equal(toggle.summary, 'Will send: prompt · URL · page title.');
  assert.equal(toggle.excluded, true);
  assert.match(toggle.label, /not included/);
  assert.match(toggle.onSummary, /selection \(42\)/);
  assert.equal(toggle.onLabel, 'Selection');
  await evaluate(`document.getElementById('refreshContext').click(); true`);
  await new Promise(r => setTimeout(r, 150));
  const refreshed = await evaluate(`(() => ({ title: document.getElementById('pageTitle').textContent, summary: document.getElementById('includedSummary').textContent }))()`);
  assert.equal(refreshed.title, 'Example Article');
  assert.match(refreshed.summary, /selection \(42\)/);
  await evaluate(`window.__qaSelection = 'Changed selection text'; true`);
  await new Promise(r => setTimeout(r, 850));
  const polled = await evaluate(`(() => ({ preview: document.getElementById('selectionPreview').textContent, summary: document.getElementById('includedSummary').textContent }))()`);
  assert.match(polled.preview, /Changed selection text/);
  assert.match(polled.summary, /selection \(22\)/);
  await evaluate(`window.__qaSelection = 'Menu selection while the panel was already open'; true`);
  await call('Runtime.evaluate', { expression: `chrome.runtime.sendMessage({ type: 'context:updated', context: { selectionText: 'Menu selection while the panel was already open', includePageText: false, url: 'https://example.com/article', title: 'Example Article' } }).then(() => true).catch(() => false)`, returnByValue: true, awaitPromise: true }, swSessionId);
  await new Promise(r => setTimeout(r, 250));
  const menuUpdated = await evaluate(`(() => ({ preview: document.getElementById('selectionPreview').textContent, summary: document.getElementById('includedSummary').textContent }))()`);
  assert.match(menuUpdated.preview, /Menu selection while the panel was already open/);
  assert.match(menuUpdated.summary, /selection \(47\)/);

  await evaluate(`document.getElementById('sendButton').click(); true`);
  await emitGatewayEvent({ state: 'status', phase: 'preparing_context', runId: 'run-qa', sessionKey: 'agent:agent-default:browser-qa', seq: 1 });
  await emitGatewayEvent({ state: 'delta', deltaText: 'DORA metrics measure ', runId: 'run-qa', sessionKey: 'agent:agent-default:browser-qa', seq: 2 });
  await new Promise(r => setTimeout(r, 500));
  const during = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    return {
      resultTitle: q('resultTitle').textContent,
      assistantText: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent).join('|'),
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      status: q('responseStatus').textContent,
    };
  })()`);
  assert.equal(during.resultTitle, 'Sent to Torque');
  assert.match(during.assistantText, /DORA metrics measure/);
  assert.equal(during.turnCount, 2);
  await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'DORA metrics measure delivery performance.' }] }, runId: 'run-qa', sessionKey: 'agent:agent-default:browser-qa', seq: 3 });
  await new Promise(r => setTimeout(r, 300));
  const complete = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const bodies = sel => [...document.querySelectorAll(sel)].map(n => n.textContent);
    return {
      userBodies: bodies('#conversationList .turn-user .turn-body'),
      assistantBodies: bodies('#conversationList .turn-assistant .turn-body'),
      responseStatus: q('responseStatus').textContent,
      openHref: q('openThread').getAttribute('href'),
      threadCount: q('threadSelect').options.length,
      threadRowVisible: !q('threadRow').hidden,
      destination: document.querySelector('input[name="destination"]:checked').value,
      selectedThread: q('threadSelect').value,
      hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  })()`);
  assert.equal(complete.responseStatus, 'Complete');
  assert.deepEqual(complete.userBodies, ['Summarize this']);
  assert.deepEqual(complete.assistantBodies, ['DORA metrics measure delivery performance.']);
  assert.match(complete.openHref, /\/chat\?session=/);
  assert.equal(complete.threadCount, 3);
  assert.equal(complete.destination, 'existing');
  assert.equal(complete.selectedThread, 'agent:agent-default:browser-qa');
  assert.equal(complete.threadRowVisible, true);
  assert.equal(complete.hasHorizontalOverflow, false);
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('prompt').value = 'Give one example';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    q('sendButton').click();
    return true;
  })()`);
  await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-2', sessionKey: 'agent:agent-default:browser-qa', seq: 4 });
  await emitGatewayEvent({ state: 'delta', deltaText: 'Deployment frequency.', runId: 'run-qa-2', sessionKey: 'agent:agent-default:browser-qa', seq: 5 });
  await new Promise(r => setTimeout(r, 600));
  const secondDuring = await evaluate(`(() => ({
    count: document.querySelectorAll('#conversationList .turn').length,
    status: document.getElementById('responseStatus').textContent,
  }))()`);
  assert.equal(secondDuring.count, 4);
  assert.equal(secondDuring.status, 'Streaming…');
  await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'Deployment frequency.' }] }, runId: 'run-qa-2', sessionKey: 'agent:agent-default:browser-qa', seq: 6 });
  await new Promise(r => setTimeout(r, 150));
  const secondComplete = await evaluate(`(() => {
    const bodies = sel => [...document.querySelectorAll(sel)].map(n => n.textContent);
    return {
      userBodies: bodies('#conversationList .turn-user .turn-body'),
      assistantBodies: bodies('#conversationList .turn-assistant .turn-body'),
      status: document.getElementById('responseStatus').textContent,
      hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  })()`);
  assert.equal(secondComplete.status, 'Complete');
  assert.deepEqual(secondComplete.userBodies, ['Summarize this', 'Give one example']);
  assert.deepEqual(secondComplete.assistantBodies, ['DORA metrics measure delivery performance.', 'Deployment frequency.']);
  assert.equal(secondComplete.hasHorizontalOverflow, false);
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('prompt').value = 'Format check';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    q('sendButton').click();
    return true;
  })()`);
  await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-3', sessionKey: 'agent:agent-default:browser-qa', seq: 7 });
  await emitGatewayEvent({ state: 'delta', deltaText: 'Summary', runId: 'run-qa-3', sessionKey: 'agent:agent-default:browser-qa', seq: 8 });
  await new Promise(r => setTimeout(r, 150));
  await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: '## Summary\n\n- **Bold** item\n- Second `code` item\n\n| A | B |\n| --- | --- |\n| 1 | 2 |' }] }, runId: 'run-qa-3', sessionKey: 'agent:agent-default:browser-qa', seq: 9 });
  await new Promise(r => setTimeout(r, 200));
  const markdown = await evaluate(`(() => {
    const body = [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].pop();
    return {
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      status: document.getElementById('responseStatus').textContent,
      text: body.textContent,
      strong: body.querySelectorAll('strong').length,
      strongText: body.querySelector('strong')?.textContent,
      listItems: body.querySelectorAll('li').length,
      heading: body.querySelector('h2')?.textContent,
      code: body.querySelector('code')?.textContent,
      tableCells: body.querySelectorAll('table td').length,
      linkTargets: [...body.querySelectorAll('a')].map(a => a.rel),
      hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  })()`);
  assert.equal(markdown.status, 'Complete');
  assert.equal(markdown.turnCount, 6);
  assert.equal(markdown.heading, 'Summary');
  assert.equal(markdown.strong, 1);
  assert.equal(markdown.strongText, 'Bold');
  assert.equal(markdown.listItems, 2);
  assert.equal(markdown.code, 'code');
  assert.equal(markdown.tableCells, 2);
  assert.ok(!markdown.text.includes('**'));
  assert.ok(!markdown.text.includes('##'));
  assert.ok(markdown.text.includes('Second code item'));
  assert.equal(markdown.hasHorizontalOverflow, false);
  const controlsIdle = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    return {
      queueModeHidden: q('queueModeField').hidden,
      stopHidden: q('stopButton').hidden,
      queuePanelHidden: q('queuePanel').hidden,
    };
  })()`);
  assert.equal(controlsIdle.queueModeHidden, true);
  assert.equal(controlsIdle.stopHidden, true);
  assert.equal(controlsIdle.queuePanelHidden, true);
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('prompt').value = 'Queue test question';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    q('sendButton').click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 450));
  await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-4', sessionKey: 'agent:agent-default:browser-qa', seq: 10 });
  await emitGatewayEvent({ state: 'delta', deltaText: 'Queue answer.', runId: 'run-qa-4', sessionKey: 'agent:agent-default:browser-qa', seq: 11 });
  await new Promise(r => setTimeout(r, 150));
  const runActive = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    return {
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      status: q('responseStatus').textContent,
      stopVisible: !q('stopButton').hidden,
      queueModeVisible: !q('queueModeField').hidden,
      queueMode: q('queueModeSelect').value,
    };
  })()`);
  assert.equal(runActive.turnCount, 8);
  assert.equal(runActive.status, 'Streaming…');
  assert.equal(runActive.stopVisible, true);
  assert.equal(runActive.queueModeVisible, true);
  assert.equal(runActive.queueMode, 'followup');
  await evaluate(`(() => {
    window.__qaRunningRun = true;
    window.__qaActiveRun = 'run-qa-4';
    window.__qaPending = [{ id: 'pi-1', runId: 'run-qa-4', text: 'Run this after', state: 'queued', queued: true, steerNow: null, acceptedAt: Date.now() }];
    const q = id => document.getElementById(id);
    q('prompt').value = 'Run this after';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    q('sendButton').click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 1000));
  const queued = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const lastUser = [...document.querySelectorAll('#conversationList .turn-user')].pop();
    const send = (window.__qaSends || []).slice(-1)[0] || {};
    return {
      panelVisible: !q('queuePanel').hidden,
      queueCount: q('queueCount').textContent,
      itemCount: document.querySelectorAll('#queueList .queue-item').length,
      itemNote: document.querySelector('#queueList .queue-item-note')?.textContent || '',
      actionLabel: document.querySelector('#queueList .queue-item-action')?.textContent || '',
      userNote: lastUser?.querySelector('.turn-note')?.textContent || '',
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      prompt: q('prompt').value,
      sentQueueMode: send.queueMode,
      sentSessionId: send.sessionId,
      resultDetail: q('resultDetail').textContent,
    };
  })()`);
  assert.equal(queued.panelVisible, true);
  assert.equal(queued.queueCount, '1 waiting · 1 queued');
  assert.equal(queued.itemCount, 1);
  assert.equal(queued.itemNote, 'Queued · runs after this turn');
  assert.equal(queued.actionLabel, 'Send now');
  assert.equal(queued.userNote, 'Queued');
  assert.equal(queued.turnCount, 9);
  assert.equal(queued.prompt, '');
  assert.equal(queued.sentQueueMode, 'followup');
  assert.equal(queued.sentSessionId, 'sess-qa-1');
  assert.equal(queued.resultDetail, 'Queued under Torque. It runs after the current turn.');
  await evaluate(`document.querySelector('#queueList .queue-item-action').click(); true`);
  await new Promise(r => setTimeout(r, 200));
  const sendNow = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const call = (window.__qaSteerNowCalls || [])[0] || {};
    return {
      call,
      resultTitle: q('resultTitle').textContent,
      resultDetail: q('resultDetail').textContent,
      itemNote: document.querySelector('#queueList .queue-item-note')?.textContent || '',
    };
  })()`);
  assert.equal(sendNow.call.runId, 'run-qa-4');
  assert.equal(sendNow.call.retryQueued, true);
  assert.equal(sendNow.call.sessionId, 'sess-qa-1');
  assert.equal(sendNow.call.sessionKey, 'agent:agent-default:browser-qa');
  assert.equal(sendNow.resultTitle, 'Send now');
  assert.equal(sendNow.resultDetail, 'Sent to the agent now.');
  assert.equal(sendNow.itemNote, 'Sent to the agent now.');
  await evaluate(`(() => {
    window.__qaSteerNowResult = { ok: true, status: 'blocked', tools: ['exec'], reason: '' };
    document.querySelector('#queueList .queue-item-action').click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 200));
  const blockedNow = await evaluate(`(() => ({
    itemNote: document.querySelector('#queueList .queue-item-note')?.textContent || '',
    actionLabel: document.querySelector('#queueList .queue-item-action')?.textContent || '',
  }))()`);
  assert.equal(blockedNow.itemNote, 'Waiting for the current step to finish (exec)');
  assert.equal(blockedNow.actionLabel, 'Retry queued message');
  await evaluate(`(() => { window.__qaSteerNowResult = null; return true; })()`);
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('queueModeSelect').value = 'steer';
    q('queueModeSelect').dispatchEvent(new Event('change', { bubbles: true }));
    q('prompt').value = 'Change direction';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const steerPrep = await evaluate(`(() => ({ label: document.getElementById('sendButtonLabel').textContent, hint: document.getElementById('sendHint').textContent }))()`);
  assert.equal(steerPrep.label, 'Steer the current run');
  assert.equal(steerPrep.hint, 'The agent sees this before its next reply.');
  await evaluate(`document.getElementById('sendButton').click(); true`);
  await new Promise(r => setTimeout(r, 500));
  const steered = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const lastUser = [...document.querySelectorAll('#conversationList .turn-user')].pop();
    const send = (window.__qaSends || []).slice(-1)[0] || {};
    return {
      userNote: lastUser?.querySelector('.turn-note')?.textContent || '',
      prompt: q('prompt').value,
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      queueMode: send.queueMode,
      sessionId: send.sessionId,
      sessionKey: send.sessionKey,
      resultDetail: q('resultDetail').textContent,
    };
  })()`);
  assert.equal(steered.userNote, 'Steered');
  assert.equal(steered.prompt, '');
  assert.equal(steered.turnCount, 10);
  assert.equal(steered.queueMode, 'steer');
  assert.equal(steered.sessionId, 'sess-qa-1');
  assert.equal(steered.sessionKey, 'agent:agent-default:browser-qa');
  assert.equal(steered.resultDetail, 'Steered the run in progress under Torque.');
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('queueModeSelect').value = 'interrupt';
    q('queueModeSelect').dispatchEvent(new Event('change', { bubbles: true }));
    q('prompt').value = 'Stop and answer this';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const interruptPrep = await evaluate(`(() => ({ label: document.getElementById('sendButtonLabel').textContent, hint: document.getElementById('sendHint').textContent }))()`);
  assert.equal(interruptPrep.label, 'Interrupt and send');
  assert.equal(interruptPrep.hint, 'Stops the current run and starts this prompt.');
  await evaluate(`document.getElementById('sendButton').click(); true`);
  await new Promise(r => setTimeout(r, 500));
  const interrupted = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const assistants = [...document.querySelectorAll('#conversationList .turn-assistant')];
    const lastUser = [...document.querySelectorAll('#conversationList .turn-user')].pop();
    return {
      oldNote: assistants[assistants.length - 2]?.querySelector('.turn-note')?.textContent || '',
      oldText: assistants[assistants.length - 2]?.querySelector('.turn-body')?.textContent || '',
      userNote: lastUser?.querySelector('.turn-note')?.textContent || '',
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      status: q('responseStatus').textContent,
    };
  })()`);
  assert.equal(interrupted.oldNote, 'Interrupted');
  assert.equal(interrupted.oldText, 'Queue answer.');
  assert.equal(interrupted.userNote, '');
  assert.equal(interrupted.turnCount, 12);
  assert.equal(interrupted.status, 'Working…');
  await evaluate(`(() => {
    window.__qaPending = [];
    window.__qaRunningRun = false;
    return true;
  })()`);
  await emitGatewayEvent({ state: 'delta', deltaText: 'Late old delta.', runId: 'run-qa-4', sessionKey: 'agent:agent-default:browser-qa', seq: 12 });
  await new Promise(r => setTimeout(r, 150));
  const lateIgnored = await evaluate(`(() => {
    const bodies = [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent);
    return { oldText: bodies[bodies.length - 2], newText: bodies[bodies.length - 1] };
  })()`);
  assert.equal(lateIgnored.oldText, 'Queue answer.');
  assert.equal(lateIgnored.newText, '');
  await emitGatewayEvent({ state: 'delta', deltaText: 'New interrupted answer.', runId: 'run-qa-7', sessionKey: 'agent:agent-default:browser-qa', seq: 13 });
  await new Promise(r => setTimeout(r, 150));
  const newStream = await evaluate(`(() => ({
    status: document.getElementById('responseStatus').textContent,
    text: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].pop().textContent,
  }))()`);
  assert.equal(newStream.status, 'Streaming…');
  assert.equal(newStream.text, 'New interrupted answer.');
  await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'New interrupted answer.' }] }, runId: 'run-qa-7', sessionKey: 'agent:agent-default:browser-qa', seq: 14 });
  await new Promise(r => setTimeout(r, 500));
  const afterInterrupt = await evaluate(`(() => ({
    status: document.getElementById('responseStatus').textContent,
    queuePanelHidden: document.getElementById('queuePanel').hidden,
    stopHidden: document.getElementById('stopButton').hidden,
    lastAssistant: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].pop().textContent,
  }))()`);
  assert.equal(afterInterrupt.status, 'Complete');
  assert.equal(afterInterrupt.queuePanelHidden, true);
  assert.equal(afterInterrupt.stopHidden, true);
  assert.equal(afterInterrupt.lastAssistant, 'New interrupted answer.');
  await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('prompt').value = 'Stop test';
    q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
    q('sendButton').click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 450));
  await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-8', sessionKey: 'agent:agent-default:browser-qa', seq: 15 });
  await emitGatewayEvent({ state: 'delta', deltaText: 'Partial stop answer.', runId: 'run-qa-8', sessionKey: 'agent:agent-default:browser-qa', seq: 16 });
  await new Promise(r => setTimeout(r, 150));
  const running8 = await evaluate(`(() => ({
    stopVisible: !document.getElementById('stopButton').hidden,
    status: document.getElementById('responseStatus').textContent,
    turnCount: document.querySelectorAll('#conversationList .turn').length,
  }))()`);
  assert.equal(running8.stopVisible, true);
  assert.equal(running8.status, 'Streaming…');
  assert.equal(running8.turnCount, 14);
  await evaluate(`document.getElementById('stopButton').click(); true`);
  await new Promise(r => setTimeout(r, 250));
  const stopped = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const lastAssistant = [...document.querySelectorAll('#conversationList .turn-assistant')].pop();
    const call = (window.__qaAbortCalls || []).slice(-1)[0] || {};
    return {
      call,
      assistantNote: lastAssistant?.querySelector('.turn-note')?.textContent || '',
      assistantText: lastAssistant?.querySelector('.turn-body')?.textContent || '',
      status: q('responseStatus').textContent,
      resultTitle: q('resultTitle').textContent,
      resultDetail: q('resultDetail').textContent,
      stopHidden: q('stopButton').hidden,
    };
  })()`);
  assert.equal(stopped.call.sessionKey, 'agent:agent-default:browser-qa');
  assert.equal(stopped.call.runId, 'run-qa-8');
  assert.equal(stopped.call.sessionId, 'sess-qa-1');
  assert.equal(stopped.assistantNote, 'Stopped');
  assert.equal(stopped.assistantText, 'Partial stop answer.');
  assert.equal(stopped.status, 'Stopped');
  assert.equal(stopped.resultTitle, 'Stopped');
  assert.equal(stopped.resultDetail, 'The active run stopped.');
  assert.equal(stopped.stopHidden, true);
  await emitGatewayEvent({ state: 'delta', deltaText: 'Should be ignored.', runId: 'run-qa-8', sessionKey: 'agent:agent-default:browser-qa', seq: 17 });
  await new Promise(r => setTimeout(r, 150));
  const afterStop = await evaluate(`(() => ({
    lastAssistant: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].pop().textContent,
    status: document.getElementById('responseStatus').textContent,
  }))()`);
  assert.equal(afterStop.lastAssistant, 'Partial stop answer.');
  assert.equal(afterStop.status, 'Stopped');
  const pairedShot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  const pairedOut = path.join(ROOT, 'dist', 'qa-sidepanel-paired.png');
  fs.writeFileSync(pairedOut, Buffer.from(pairedShot.data, 'base64'));
  const reset = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    q('newConversation').click();
    return {
      cardHidden: q('responseCard').hidden,
      turns: q('conversationList').childElementCount,
      destination: document.querySelector('input[name="destination"]:checked').value,
      threadRowHidden: q('threadRow').hidden,
    };
  })()`);
  assert.equal(reset.cardHidden, true);
  assert.equal(reset.turns, 0);
  assert.equal(reset.destination, 'new');
  assert.equal(reset.threadRowHidden, true);
  const zoom = await evaluate(`(async () => {
    const fire = (key, code) => document.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey:true, bubbles:true, cancelable:true }));
    const read = () => ({ zoom:document.documentElement.style.zoom, label:document.getElementById('zoomReset').textContent, hidden:document.getElementById('zoomReset').hidden });
    fire('=', 'Equal'); const equals = read();
    fire('+', 'NumpadAdd'); const plus = read();
    fire('-', 'Minus'); const minus = read();
    fire('0', 'Digit0'); const resetZoom = read();
    await new Promise(r => setTimeout(r, 80));
    const stored = await chrome.storage.local.get('panelZoom');
    return { equals, plus, minus, resetZoom, stored:stored.panelZoom };
  })()`);
  assert.equal(zoom.equals.zoom, '1.1');
  assert.equal(zoom.equals.label, '110%');
  assert.equal(zoom.equals.hidden, false);
  assert.equal(zoom.plus.zoom, '1.25');
  assert.equal(zoom.minus.zoom, '1.1');
  assert.equal(zoom.resetZoom.zoom, '1');
  assert.equal(zoom.resetZoom.hidden, true);
  assert.equal(zoom.stored, 100);

  async function resetToThread() {
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      q('newConversation').click();
      window.__qaIncludeBrowserThread = true;
      window.__qaPendingCalls = [];
      window.__qaHoldSend = false;
      window.__qaResolveSend = null;
      window.__qaForceRunId = null;
      window.__qaSendInFlight = false;
      window.__qaPending = [];
      window.__qaRunningRun = false;
      window.__qaActiveRun = null;
      const select = q('threadSelect');
      if (![...select.options].some(o => o.value === 'agent:agent-default:browser-qa')) {
        const option = document.createElement('option');
        option.value = 'agent:agent-default:browser-qa';
        option.textContent = 'Browser QA';
        select.append(option);
      }
      select.value = 'agent:agent-default:browser-qa';
      const existing = q('existingDestination');
      existing.disabled = false;
      existing.checked = true;
      existing.dispatchEvent(new Event('change', { bubbles: true }));
      q('queueModeSelect').value = 'followup';
      q('queueModeSelect').dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    for (let i = 0; i < 40; i++) {
      const ready = await evaluate(`(() => {
        const q = id => document.getElementById(id);
        return !q('threadRow').hidden && q('threadSelect').value === 'agent:agent-default:browser-qa' && q('responseText').textContent === 'No messages yet. Send a prompt to start this conversation.';
      })()`).catch(() => false);
      if (ready) break;
      await new Promise(r => setTimeout(r, 50));
    }
    await new Promise(r => setTimeout(r, 350));
  }

  await resetToThread();
  const queueFollowup = await (async () => {
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      window.__qaForceRunId = 'run-qa-src';
      q('prompt').value = 'First question';
      q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      q('sendButton').click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 500));
    const streamStart = await evaluate(`(() => ({
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      status: document.getElementById('responseStatus').textContent,
    }))()`);
    assert.equal(streamStart.turnCount, 2);
    assert.equal(streamStart.status, 'Working…');
    await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-src', sessionKey: 'agent:agent-default:browser-qa', seq: 101 });
    await emitGatewayEvent({ state: 'delta', deltaText: 'First answer part.', runId: 'run-qa-src', sessionKey: 'agent:agent-default:browser-qa', seq: 102 });
    await new Promise(r => setTimeout(r, 150));
    const streamBefore = await evaluate(`(() => ({
      status: document.getElementById('responseStatus').textContent,
      bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
      turnCount: document.querySelectorAll('#conversationList .turn').length,
    }))()`);
    assert.equal(streamBefore.status, 'Streaming…');
    assert.deepEqual(streamBefore.bodies, ['First answer part.']);
    assert.equal(streamBefore.turnCount, 2);
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      window.__qaRunningRun = true;
      window.__qaActiveRun = 'run-qa-src';
      window.__qaPending = [{ id: 'pi-q1', runId: 'run-qa-src', text: 'Queue OK', state: 'queued', queued: true, steerNow: null, acceptedAt: Date.now() }];
      window.__qaForceRunId = 'run-qa-src';
      q('prompt').value = 'Queue OK';
      q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      q('sendButton').click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 850));
    const queueRun = await evaluate(`(() => {
      const q = id => document.getElementById(id);
      const pendingCalls = window.__qaPendingCalls || [];
      const lastCall = pendingCalls.slice(-1)[0] || null;
      const users = [...document.querySelectorAll('#conversationList .turn-user')];
      return {
        userNote: users.slice(-1)[0]?.querySelector('.turn-note')?.textContent || '',
        queuePanelVisible: !q('queuePanel').hidden,
        queueItems: [...document.querySelectorAll('#queueList .queue-item')].map(n => n.querySelector('.queue-item-text')?.textContent || ''),
        queueCount: q('queueCount').textContent,
        resultDetail: q('resultDetail').textContent,
        pendingCallCount: pendingCalls.length,
        lastPendingInFlight: lastCall ? lastCall.inFlight : null,
        lastPendingSessionKey: lastCall?.message?.sessionKey || '',
        lastPendingSessionId: lastCall?.message?.sessionId || '',
        turnCount: document.querySelectorAll('#conversationList .turn').length,
      };
    })()`);
    assert.equal(queueRun.userNote, 'Queued');
    assert.equal(queueRun.queuePanelVisible, true);
    assert.equal(queueRun.queueItems.length, 1);
    assert.equal(queueRun.queueItems[0], 'Queue OK');
    assert.equal(queueRun.queueCount, '1 waiting · 1 queued');
    assert.equal(queueRun.resultDetail, 'Queued under Torque. It runs after the current turn.');
    assert.ok(queueRun.pendingCallCount >= 1);
    assert.equal(queueRun.lastPendingInFlight, false);
    assert.equal(queueRun.lastPendingSessionKey, 'agent:agent-default:browser-qa');
    assert.equal(queueRun.lastPendingSessionId, 'sess-qa-1');
    assert.equal(queueRun.turnCount, 3);
    await evaluate(`(() => { window.__qaPending = []; window.__qaRunningRun = false; return true; })()`);
    await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'First answer.' }], timestamp: 1000 }, runId: 'run-qa-src', sessionKey: 'agent:agent-default:browser-qa', seq: 103 });
    await new Promise(r => setTimeout(r, 400));
    const queueFinal = await evaluate(`(() => ({
      status: document.getElementById('responseStatus').textContent,
      bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
      panelHidden: document.getElementById('queuePanel').hidden,
      turnCount: document.querySelectorAll('#conversationList .turn').length,
    }))()`);
    assert.equal(queueFinal.status, 'Complete');
    assert.deepEqual(queueFinal.bodies, ['First answer.']);
    assert.equal(queueFinal.panelHidden, true);
    assert.equal(queueFinal.turnCount, 3);
    await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-queued', sessionKey: 'agent:agent-default:browser-qa', seq: 104 });
    await emitGatewayEvent({ state: 'delta', deltaText: 'Queue answer part.', runId: 'run-qa-queued', sessionKey: 'agent:agent-default:browser-qa', seq: 105 });
    await new Promise(r => setTimeout(r, 150));
    const queueNext = await evaluate(`(() => {
      const users = [...document.querySelectorAll('#conversationList .turn-user')];
      return {
        turnCount: document.querySelectorAll('#conversationList .turn').length,
        bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
        lastUserNote: users.slice(-1)[0]?.querySelector('.turn-note')?.textContent || '',
        status: document.getElementById('responseStatus').textContent,
      };
    })()`);
    assert.equal(queueNext.turnCount, 4);
    assert.deepEqual(queueNext.bodies, ['First answer.', 'Queue answer part.']);
    assert.equal(queueNext.lastUserNote, '');
    assert.equal(queueNext.status, 'Streaming…');
    await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'Queue answer.' }], timestamp: 2000 }, runId: 'run-qa-queued', sessionKey: 'agent:agent-default:browser-qa', seq: 106 });
    await new Promise(r => setTimeout(r, 400));
    const queueDone = await evaluate(`(() => ({
      status: document.getElementById('responseStatus').textContent,
      bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      panelHidden: document.getElementById('queuePanel').hidden,
      stopHidden: document.getElementById('stopButton').hidden,
    }))()`);
    assert.equal(queueDone.status, 'Complete');
    assert.deepEqual(queueDone.bodies, ['First answer.', 'Queue answer.']);
    assert.equal(queueDone.turnCount, 4);
    assert.equal(queueDone.panelHidden, true);
    assert.equal(queueDone.stopHidden, true);
    return { streamStart, streamBefore, queueRun, queueFinal, queueNext, queueDone };
  })();

  const finalDedupe = await (async () => {
    await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'Queue answer.' }], timestamp: 2000 }, runId: 'run-qa-queued', sessionKey: 'agent:agent-default:browser-qa', seq: 107 });
    await new Promise(r => setTimeout(r, 150));
    const dedupe = await evaluate(`(() => ({
      status: document.getElementById('responseStatus').textContent,
      bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
      turnCount: document.querySelectorAll('#conversationList .turn').length,
    }))()`);
    assert.equal(dedupe.turnCount, 4);
    assert.equal(dedupe.status, 'Complete');
    assert.deepEqual(dedupe.bodies, ['First answer.', 'Queue answer.']);
    return dedupe;
  })();

  const emptyFinalDedupe = await (async () => {
    await emitGatewayEvent({ state: 'final', runId: 'run-qa-queued', sessionKey: 'agent:agent-default:browser-qa', seq: 108, stopReason: 'stop' });
    await new Promise(r => setTimeout(r, 250));
    const after = await evaluate(`(() => ({
      status: document.getElementById('responseStatus').textContent,
      bodies: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].map(n => n.textContent),
      turnCount: document.querySelectorAll('#conversationList .turn').length,
    }))()`);
    assert.equal(after.turnCount, 4);
    assert.equal(after.status, 'Complete');
    assert.deepEqual(after.bodies, ['First answer.', 'Queue answer.']);
    return after;
  })();

  await resetToThread();
  const interruptResendPrep = await (async () => {
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      window.__qaForceRunId = 'run-qa-old';
      q('prompt').value = 'Old run question';
      q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      q('sendButton').click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 500));
    await emitGatewayEvent({ state: 'status', phase: 'starting_model', runId: 'run-qa-old', sessionKey: 'agent:agent-default:browser-qa', seq: 201 });
    await emitGatewayEvent({ state: 'delta', deltaText: 'Old partial answer.', runId: 'run-qa-old', sessionKey: 'agent:agent-default:browser-qa', seq: 202 });
    await new Promise(r => setTimeout(r, 150));
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      window.__qaRunningRun = true;
      window.__qaActiveRun = 'run-qa-old';
      window.__qaHoldSend = true;
      window.__qaForceRunId = 'run-qa-new';
      q('queueModeSelect').value = 'interrupt';
      q('queueModeSelect').dispatchEvent(new Event('change', { bubbles: true }));
      q('prompt').value = 'Interrupt now';
      q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      q('sendButton').click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 150));
    const during = await evaluate(`(() => {
      const q = id => document.getElementById(id);
      const users = [...document.querySelectorAll('#conversationList .turn-user')];
      const assists = [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')];
      return {
        lastUserNote: users.slice(-1)[0]?.querySelector('.turn-note')?.textContent || '',
        oldAssistantText: assists.slice(-1)[0]?.textContent || '',
        queueModeFieldVisible: !q('queueModeField').hidden,
        hasResolve: typeof window.__qaResolveSend === 'function',
      };
    })()`);
    assert.equal(during.lastUserNote, 'Interrupting…');
    assert.equal(during.oldAssistantText, 'Old partial answer.');
    assert.equal(during.queueModeFieldVisible, true);
    assert.equal(during.hasResolve, true);
    return during;
  })();

  await emitGatewayEvent({ state: 'aborted', runId: 'run-qa-old', message: { content: [{ type: 'text', text: 'Old partial answer.' }] }, sessionKey: 'agent:agent-default:browser-qa', seq: 203 });
  await new Promise(r => setTimeout(r, 150));
  const interruptDuringRun = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const lastAssistant = [...document.querySelectorAll('#conversationList .turn-assistant')].slice(-1)[0];
    return {
      oldAssistantNote: lastAssistant?.querySelector('.turn-note')?.textContent || '',
      oldAssistantText: lastAssistant?.querySelector('.turn-body')?.textContent || '',
      status: q('responseStatus').textContent,
    };
  })()`);
  assert.equal(interruptDuringRun.oldAssistantNote, 'Interrupted');
  assert.equal(interruptDuringRun.oldAssistantText, 'Old partial answer.');
  assert.equal(interruptDuringRun.status, 'Interrupted');

  await evaluate(`(() => {
    window.__qaActiveRun = 'run-qa-new';
    window.__qaResolveSend();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 250));
  const interruptNewStream = await evaluate(`(() => {
    const q = id => document.getElementById(id);
    const users = [...document.querySelectorAll('#conversationList .turn-user')];
    const assists = [...document.querySelectorAll('#conversationList .turn-assistant')];
    const oldTurn = assists[assists.length - 2];
    return {
      turnCount: document.querySelectorAll('#conversationList .turn').length,
      oldAssistantNote: oldTurn?.querySelector('.turn-note')?.textContent || '',
      oldAssistantText: oldTurn?.querySelector('.turn-body')?.textContent || '',
      lastUserNote: users.slice(-1)[0]?.querySelector('.turn-note')?.textContent || '',
      status: q('responseStatus').textContent,
      resultDetail: q('resultDetail').textContent,
    };
  })()`);
  assert.equal(interruptNewStream.turnCount, 4);
  assert.equal(interruptNewStream.oldAssistantNote, 'Interrupted');
  assert.equal(interruptNewStream.oldAssistantText, 'Old partial answer.');
  assert.equal(interruptNewStream.lastUserNote, '');
  assert.equal(interruptNewStream.status, 'Working…');
  assert.equal(interruptNewStream.resultDetail, 'Interrupted the previous run and started the new message under Torque.');

  await emitGatewayEvent({ state: 'delta', deltaText: 'New answer after interrupt.', runId: 'run-qa-new', sessionKey: 'agent:agent-default:browser-qa', seq: 204 });
  await new Promise(r => setTimeout(r, 150));
  const interruptStreaming = await evaluate(`(() => ({
    status: document.getElementById('responseStatus').textContent,
    lastAssistant: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].slice(-1)[0]?.textContent || '',
  }))()`);
  assert.equal(interruptStreaming.status, 'Streaming…');
  assert.equal(interruptStreaming.lastAssistant, 'New answer after interrupt.');

  await evaluate(`(() => { window.__qaRunningRun = false; return true; })()`);
  await emitGatewayEvent({ state: 'final', message: { content: [{ type: 'text', text: 'New answer after interrupt.' }], timestamp: 3000 }, runId: 'run-qa-new', sessionKey: 'agent:agent-default:browser-qa', seq: 205 });
  await new Promise(r => setTimeout(r, 400));
  const interruptFinalDone = await evaluate(`(() => ({
    status: document.getElementById('responseStatus').textContent,
    lastAssistant: [...document.querySelectorAll('#conversationList .turn-assistant .turn-body')].slice(-1)[0]?.textContent || '',
    turnCount: document.querySelectorAll('#conversationList .turn').length,
    panelHidden: document.getElementById('queuePanel').hidden,
    stopHidden: document.getElementById('stopButton').hidden,
  }))()`);
  assert.equal(interruptFinalDone.status, 'Complete');
  assert.equal(interruptFinalDone.turnCount, 4);
  assert.equal(interruptFinalDone.lastAssistant, 'New answer after interrupt.');
  assert.equal(interruptFinalDone.panelHidden, true);
  assert.equal(interruptFinalDone.stopHidden, true);

  await resetToThread();
  const refreshWhileSending = await (async () => {
    await evaluate(`(() => {
      const q = id => document.getElementById(id);
      window.__qaPendingCalls = [];
      window.__qaHoldSend = true;
      window.__qaForceRunId = 'run-qa-d';
      window.__qaRunningRun = true;
      window.__qaActiveRun = 'run-qa-d';
      window.__qaPending = [{ id: 'pi-d1', runId: 'run-qa-d', text: 'Run after', state: 'queued', queued: true, steerNow: null, acceptedAt: Date.now() }];
      q('prompt').value = 'Refresh while sending';
      q('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      q('sendButton').click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 120));
    await emitGatewayEvent({ sessionKey: 'agent:agent-default:browser-qa' }, 'sessions.changed');
    await new Promise(r => setTimeout(r, 450));
    const beforeResolve = await evaluate(`(() => ({
      pendingCalls: (window.__qaPendingCalls || []).length,
      hasResolve: typeof window.__qaResolveSend === 'function',
    }))()`);
    assert.equal(beforeResolve.pendingCalls, 0);
    assert.equal(beforeResolve.hasResolve, true);
    await evaluate(`window.__qaResolveSend(); true`);
    await new Promise(r => setTimeout(r, 1100));
    const afterResolve = await evaluate(`(() => {
      const q = id => document.getElementById(id);
      const pendingCalls = window.__qaPendingCalls || [];
      const lastCall = pendingCalls.slice(-1)[0] || null;
      return {
        pendingCalls: pendingCalls.length,
        lastInFlight: lastCall ? lastCall.inFlight : null,
        lastSessionKey: lastCall?.message?.sessionKey || '',
        lastSessionId: lastCall?.message?.sessionId || '',
        queuePanelVisible: !q('queuePanel').hidden,
        queueItems: [...document.querySelectorAll('#queueList .queue-item')].map(n => n.querySelector('.queue-item-text')?.textContent || ''),
        queueCount: q('queueCount').textContent,
      };
    })()`);
    assert.ok(afterResolve.pendingCalls >= 1);
    assert.equal(afterResolve.lastInFlight, false);
    assert.equal(afterResolve.lastSessionKey, 'agent:agent-default:browser-qa');
    assert.equal(afterResolve.lastSessionId, 'sess-qa-1');
    assert.equal(afterResolve.queuePanelVisible, true);
    assert.equal(afterResolve.queueItems.length, 1);
    assert.equal(afterResolve.queueItems[0], 'Run after');
    assert.equal(afterResolve.queueCount, '1 waiting · 1 queued');
    await evaluate(`(() => {
      window.__qaHoldSend = false;
      window.__qaPending = [];
      window.__qaRunningRun = false;
      window.__qaActiveRun = null;
      window.__qaResolveSend = null;
      return true;
    })()`);
    return afterResolve;
  })();

  console.log(JSON.stringify({ ok: true, extensionId: loaded.id, screenshots: [out, pairedOut], checks: { before, paired, selectors, during, complete, secondDuring, secondComplete, markdown, controlsIdle, runActive, queued, sendNow, blockedNow, steerPrep, steered, interruptPrep, interrupted, lateIgnored, newStream, afterInterrupt, running8, stopped, afterStop, reset, queueFollowup, finalDedupe, emptyFinalDedupe, interruptResendPrep, interruptDuringRun, interruptNewStream, interruptStreaming, interruptFinalDone, refreshWhileSending } }, null, 2));
  ws.close();
} finally {
  try { ws?.close(); } catch {}
  chrome.kill('SIGTERM');
}
