import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const html = read('src/sidepanel.html');
const htmlOptions = read('src/options.html');
const css = read('src/sidepanel.css');
const js = read('src/sidepanel.js');
const background = read('src/background.js');
const shared = read('src/shared.js');
const markdown = read('src/markdown.js');
const manifest = JSON.parse(read('src/manifest.chrome.json'));
const checks = [];
function check(name, condition) {
  checks.push({ name, ok: Boolean(condition) });
  if (!condition) throw new Error(`FAIL ${name}`);
}

check('manifest defines side panel', manifest.side_panel?.default_path === 'sidepanel.html');
check('manifest grants sidePanel permission', manifest.permissions.includes('sidePanel'));
check('toolbar action opens side panel listener', !manifest.action.default_popup && background.includes('ext.action?.onClicked'));
const menuBlock = background.slice(background.indexOf('contextMenus?.onClicked'));
check('context menu opens composer without immediate send', menuBlock.includes('openComposer') && !menuBlock.includes('await send('));
check('send payload binds browser tool', background.includes('browserToolBinding') && shared.includes('toolBindings'));
check('bound sends instruct direct browser action', shared.includes('browserActionMessageLines') && shared.includes('Do not inspect gateway configuration or rediscover the route'));
check('context menu starts side panel before awaiting storage', menuBlock.indexOf('const opening = openComposer') >= 0 && menuBlock.indexOf('const opening = openComposer') < menuBlock.indexOf('savePendingContext'));
check('live selection updates are wired', background.includes('selection:get') && background.includes('context:updated') && js.includes('pollSelection') && js.includes('context:updated'));
check('composer has explicit prompt label and textarea', html.includes('for="prompt"') && html.includes('<textarea id="prompt"'));
check('panel has a zoom reset control', html.includes('id="zoomReset"') && css.includes('.zoom-reset'));
check('panel zoom supports keyboard shortcuts', js.includes('panelZoomCommand') && js.includes('initPanelZoom'));
check('composer shows page and selection previews', html.includes('id="pageTitle"') && html.includes('id="selectionPreview"'));
check('composer explains what will be sent', html.includes('id="includedSummary"') && html.includes('id="refreshContext"'));
check('composer has page text and screenshot options', html.includes('id="includePageText"') && html.includes('id="includeScreenshot"'));
check('composer has agent selector and thread destination', html.includes('id="agentSelect"') && html.includes('value="existing"') && html.includes('id="threadSelect"'));
check('setup exposes browser tool binding profile', htmlOptions.includes('id="browserBindingProfile"'));
check('composer has visible result region', html.includes('id="resultCard"') && html.includes('aria-live="polite"') && html.includes('id="openThread"'));
check('composer has live response region', html.includes('id="responseCard"') && html.includes('id="responseText"') && html.includes('id="responseStatus"'));
check('pairing state is visible', html.includes('id="pairBanner"') && html.includes('role="alert"'));
check('dark mode and reduced motion are covered', css.includes('prefers-color-scheme: dark') && css.includes('prefers-reduced-motion: reduce'));
check('focus-visible styling exists', css.includes(':focus-visible'));
check('side panel controller avoids innerHTML', !js.includes('innerHTML'));
check('markdown renderer avoids innerHTML', !markdown.includes('innerHTML'));
check('assistant turns use the markdown renderer', js.includes('renderMarkdown(body') && js.includes('turn-body md'));
const markdownCss = css.slice(css.indexOf('.turn-body.md'));
check('markdown styles use theme variables only', css.includes('.turn-body.md') && !/#[0-9a-fA-F]{3,6}\b/.test(markdownCss) && !/rgba?\(/.test(markdownCss));
check('no inline click handlers', !html.toLowerCase().includes(' onclick='));

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const referencedIds = new Set(js.split('$("').slice(1).map((part) => part.split('")')[0]).filter((id) => id && !id.includes(' ')));
const missing = [...referencedIds].filter((id) => !htmlIds.has(id));
check(`every referenced DOM id exists (${missing.join(', ') || 'none missing'})`, missing.length === 0);

const requiredIds = ['pairBanner','pageTitle','selectionPreview','includeSelection','includePageText','includeScreenshot','prompt','agentSelect','existingDestination','threadSelect','resultCard','openThread','responseCard','responseText','includedSummary','refreshContext','sendButton','openSettings'];
check('all critical controls are present', requiredIds.every((id) => htmlIds.has(id)));

console.log(`PASS ${checks.length} UI quality checks`);
