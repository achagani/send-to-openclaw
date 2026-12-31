# Send to OpenClaw — working guidelines

Read this before you touch the live Chrome session or the extension's stored data.

## Chrome CDP: development only, one persistent connection

**The shipped extension never opens a Chrome DevTools (CDP) connection.** At
runtime it talks to the gateway over its own WebSocket. The broker and the rules
below are only for developing and verifying the extension inside the operator's
real Chrome. Chrome shows an allow prompt for **every new connection** to its
remote-debugging endpoint, so do not open a CDP connection per command, per
check, or per script.

- Use the persistent CDP broker. Start it once per Chrome session:

  ```bash
  node scripts/cdp-broker.mjs --ensure
  ```

  The operator approves the single prompt once. The broker keeps that one
  DevTools connection open and serves requests over a Unix socket
  (`~/.cache/s2oc-cdp/broker.sock`).

- Do all CDP work through `scripts/cdp-client.mjs` (or import `cdp()` from it).
  It never opens a Chrome connection itself.

  ```bash
  node scripts/cdp-client.mjs status
  node scripts/cdp-client.mjs list chrome-extension
  node scripts/cdp-client.mjs eval match:options.html "chrome.runtime.getManifest().version"
  node scripts/cdp-client.mjs call Target.getTargets
  ```

- Do not connect a browser library, DevTools client, or another script directly
  to `DevToolsActivePort`.
- The broker never reconnects on its own. If it exits (Chrome closed, connection
  dropped), stop and ask the operator before starting it again. Do not retry in
  a loop or spawn a second connection.
- If an unexpected allow prompt appears, stop. Do not retry until the operator
  approves the approach.

## One tab per job

- Reuse one tab (one target) for the whole job. Never open a new tab, window,
  or copy for every command.
- Create a target only if the job needs a page that is not open. Close it only
  after the job succeeds.
- Extension pages (`chrome-extension://<id>/options.html`,
  `sidepanel.html`) cannot be reached through the OpenClaw browser tool. Use
  the CDP broker, and keep one extension page open as your working context.
- Do not call `chrome.runtime.reload()` or restart Chrome repeatedly. The
  extension self-reloads when `dist/<target>/build-info.json` carries a new
  `buildId` (`npm run build`). A build triggers the reload.
- Do not create repeated Chrome permission prompts, tabs, windows, or reloads.
  After the first unexpected permission prompt, stop and ask.

## Extension internals

- Config is in `chrome.storage.local` under `config` (gatewayUrl, controlUiUrl,
  deviceName, browserBindingNode, browserBindingProfile, agentId, scopes, ...).
- Device token records are stored under `tok:<clientId>:<deviceId>:<role>`
  (`token`, `scopes`). Never print token values.
- Scope changes on a paired device go through
  `device.scopes.requestUpgrade` / `device.scopes.waitUpgrade` (extension
  messages `scopes:requestUpgrade` / `scopes:waitUpgrade`); the gateway admin
  approves the pending request. Approved upgrades return a rotated device
  token; `ScopeUpgradeService` persists that token and the scopes, including
  when the check runs after a service-worker restart.
- The message the agent receives carries `Device:` and `Browser control:`
  lines after the page URL; the browser tool binding uses the real Chrome
  target id (`chrome.debugger.getTargets()`, read-only) with target `node`,
  the configured node and browser profile. A bound send also carries a
  `Browser action:` line: call the browser tool directly and omit route
  overrides; do not inspect gateway config or rediscover the route unless a
  browser call fails.

## Verification

- `npm test` (unit + UI quality) and `node build.mjs` run without Chrome.
- `npm run qa:ui` runs an isolated headless behavior and render test.
- `npm run qa:design` captures side-panel and options screenshots in light and
  dark, checks overflow at 320/400px plus 150% and 200% panel zoom, and
  measures rendered text contrast.
- For a live check, use the **same** extension page and **one** test tab
  through the CDP broker; reuse them between steps instead of creating new
  ones. Do not run a live send test without the operator's scope in mind: the
  agent's browser tool needs `operator.admin` on the device token.
