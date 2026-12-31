import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';

const ROOT = process.cwd();
const outDir = path.join(ROOT, 'dist', 'design');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const profile = path.join(ROOT, 'dist', 'design-profile');
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });
const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); });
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
  ws.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const item = pending.get(message.id); pending.delete(message.id);
    if (message.error) item.reject(new Error(JSON.stringify(message.error))); else item.resolve(message.result);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; setTimeout(() => reject(new Error('CDP open timeout')), 10000); });
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`Timeout ${method}`)); } }, 20000);
  });
  const loaded = await call('Extensions.loadUnpacked', { path: path.join(ROOT, 'dist', 'chrome') });
  assert.ok(loaded?.id, 'extension id');

  const auditSource = (selectors) => `(() => {
    const parse = value => {
      const m = String(value).match(/rgba?\\(([^)]+)\\)/);
      if (!m) return null;
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return { r:p[0], g:p[1], b:p[2], a:p.length > 3 ? p[3] : 1 };
    };
    const ground = el => {
      const layers = [];
      for (let n = el; n; n = n.parentElement) {
        const c = parse(getComputedStyle(n).backgroundColor);
        if (c && c.a > 0) layers.push(c);
      }
      let base = { r:255, g:255, b:255 };
      for (let i = layers.length - 1; i >= 0; i--) {
        const c = layers[i];
        base = { r:c.r*c.a + base.r*(1-c.a), g:c.g*c.a + base.g*(1-c.a), b:c.b*c.a + base.b*(1-c.a) };
      }
      return base;
    };
    const lum = c => {
      const f = v => { const x = v/255; return x <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4; };
      return .2126*f(c.r) + .7152*f(c.g) + .0722*f(c.b);
    };
    const ratio = (a,b) => { const x=lum(a), y=lum(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05); };
    const selectors = ${JSON.stringify(selectors)};
    const contrasts = [];
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (!el || !el.getClientRects().length || !el.textContent.trim()) continue;
      const fg = parse(getComputedStyle(el).color);
      if (!fg) continue;
      const bg = ground(el);
      const value = ratio(fg, bg);
      contrasts.push({ selector, ratio:Number(value.toFixed(2)), fg, bg });
    }
    const offenders = [...document.querySelectorAll('body *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).slice(0,8).map(el => el.id || el.className || el.tagName);
    return {
      title:document.title, readyState:document.readyState,
      hasRoot:Boolean(document.querySelector('main')), bodyLen:document.documentElement.outerHTML.length,
      vw:innerWidth, scrollW:document.documentElement.scrollWidth, clientW:document.documentElement.clientWidth,
      zoom:document.documentElement.style.zoom || '1', zoomLabel:document.getElementById('zoomReset')?.textContent || '',
      overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,
      offenders, contrasts,
    };
  })()`;

  const results = [];
  async function capture(page, scheme, width, height, selectors, zoom = 100) {
    const { targetId } = await call('Target.createTarget', { url: `chrome-extension://${loaded.id}/${page}` });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    await call('Runtime.enable', {}, sessionId);
    await call('Page.enable', {}, sessionId);
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor:1, mobile:false }, sessionId);
    await call('Emulation.setEmulatedMedia', { features:[{ name:'prefers-color-scheme', value:scheme }] }, sessionId);
    const evaluate = async expression => {
      const r = await call('Runtime.evaluate', { expression, returnByValue:true, awaitPromise:true }, sessionId);
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    };
    for (let i=0; i<50; i++) {
      if (await evaluate(`document.readyState === 'complete' && Boolean(document.querySelector('main'))`).catch(() => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor:1, mobile:false }, sessionId);
    if (page === 'sidepanel.html') {
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key:'0', code:'Digit0', ctrlKey:true, bubbles:true, cancelable:true }))`);
      for (let i=0; i<10; i++) {
        const current = await evaluate(`Math.round(Number(document.documentElement.style.zoom || 1) * 100)`);
        if (current >= zoom) break;
        await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key:'=', code:'Equal', ctrlKey:true, bubbles:true, cancelable:true }))`);
      }
    }
    await new Promise(r => setTimeout(r, 250));
    const audit = await evaluate(auditSource(selectors));
    assert.equal(audit.title.includes('Send to OpenClaw'), true);
    assert.equal(audit.readyState, 'complete');
    assert.equal(audit.hasRoot, true);
    assert.ok(audit.bodyLen > 3000);
    assert.equal(audit.vw, width);
    assert.equal(audit.overflow, 0, JSON.stringify(audit.offenders));
    for (const pair of audit.contrasts) assert.ok(pair.ratio >= 4.5, `${page} ${scheme} ${pair.selector}: ${pair.ratio}`);
    const shot = await call('Page.captureScreenshot', { format:'png', captureBeyondViewport:false }, sessionId);
    if (page === 'sidepanel.html') assert.equal(Math.round(Number(audit.zoom) * 100), zoom);
    const name = `${page.replace('.html','')}-${scheme}-${width}${zoom === 100 ? '' : `-zoom${zoom}`}.png`;
    fs.writeFileSync(path.join(outDir, name), Buffer.from(shot.data, 'base64'));
    results.push({ file:name, ...audit });
    await call('Target.closeTarget', { targetId });
  }

  const panelSelectors = ['.brand strong','.connection-pill','.welcome h1','.welcome-copy','.quick-chip','.banner strong','.banner p','.secondary-button','.text-button','.page-copy strong','.page-copy .muted','.check-chip','.included-summary','.device-line','.toolbar-chip'];
  for (const scheme of ['light','dark']) {
    await capture('sidepanel.html', scheme, 400, 900, panelSelectors);
    await capture('sidepanel.html', scheme, 320, 800, panelSelectors);
  }
  await capture('sidepanel.html', 'light', 400, 900, panelSelectors, 150);
  await capture('sidepanel.html', 'dark', 320, 800, panelSelectors, 200);
  const optionSelectors = ['h1','.sub','.step h2','.badge','label','.hint','button'];
  for (const scheme of ['light','dark']) await capture('options.html', scheme, 720, 1100, optionSelectors);
  console.log(JSON.stringify({ ok:true, extensionId:loaded.id, results }, null, 2));
  ws.close();
} finally {
  try { ws?.close(); } catch {}
  chrome.kill('SIGTERM');
}
