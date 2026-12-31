<p align="center">
  <img src="src/icons/icon128.png" width="96" alt="Send to OpenClaw">
</p>

<h1 align="center">Send to OpenClaw</h1>

<p align="center">
  <a href="https://github.com/mlazzarotto/send-to-openclaw/actions/workflows/build.yml"><img src="https://github.com/mlazzarotto/send-to-openclaw/actions/workflows/build.yml/badge.svg" alt="build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="src/manifest.chrome.json"><img src="https://img.shields.io/badge/manifest-v3-brightgreen.svg" alt="Manifest V3"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-informational.svg" alt="Node >= 22">
  <a href="https://github.com/mlazzarotto/send-to-openclaw/pulls"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome"></a>
  <!-- enable after publishing
  <a href="https://addons.mozilla.org/firefox/addon/send-to-openclaw/"><img src="https://img.shields.io/amo/v/send-to-openclaw?label=firefox" alt="Firefox AMO"></a>
  <a href="#"><img src="https://img.shields.io/chrome-web-store/v/EXTENSION_ID?label=chrome" alt="Chrome Web Store"></a>
  <a href="https://github.com/mlazzarotto/send-to-openclaw/releases"><img src="https://img.shields.io/github/v/release/mlazzarotto/send-to-openclaw" alt="Latest release"></a>
  -->
</p>

A browser extension (Firefox + Chrome) that turns the page you are on — or just the
selected text — into a reviewable OpenClaw request. Right-click opens a composer;
nothing is sent until you choose a prompt, an agent, and a destination thread.

The extension authenticates as a scoped **device** and can use either a direct
Gateway WebSocket or a loopback relay with certificate pinning when the local browser
does not trust the Gateway certificate.

## How it works

1. Right-click a page or selection and choose **Send to OpenClaw…**. The browser opens
   the side-panel composer; the context menu never sends immediately.
2. Review the page title, URL, selected text, and optional **Page text** or
   **Screenshot** attachments. The preview shows character counts before sending.
3. Write a prompt or pick a suggestion. Choose an agent and either **New thread** or
   **Continue an existing thread** under that agent.
4. New sends call `sessions.create { agentId, key, message, attachments, idempotencyKey }`.
   Existing-thread sends call `chat.send` with the selected session key and
   `queueMode: "followup"`.
5. The result card reports the selected agent, whether a new thread was created,
   attachment count, and an **Open thread** link using the current Control UI route
   (`/chat?session=…&agent=…`). Errors stay visible in the panel and the draft is kept.

Context is sent both as readable message context and as attachments:

- selected text — inline preview plus a `selection-<host>.txt` attachment;
- readable page text — excerpt plus a `page-<host>.txt` attachment;
- optional visible-tab screenshot — `screenshot-<host>.png` image attachment.

Selections are capped at 60,000 characters and page text at 100,000 characters. Long
content is truncated inline with an explicit notice; the full content remains attached.

## Build

```bash
npm install
node build.mjs          # -> dist/chrome, dist/firefox
```

One codebase, two generated manifests (`src/manifest.chrome.json`,
`src/manifest.firefox.json`). The only real differences:

| | Chrome | Firefox |
| --- | --- | --- |
| background | `service_worker` | `scripts` (event page) |
| client id | `openclaw-browser-copilot` | `openclaw-linux` |
| origin | exempt (`chrome-extension://<a-p{32}>`) | must be in `allowedOrigins` |

## Install (development)

**Chrome** — `chrome://extensions` → Developer mode → Load unpacked → `dist/chrome`.

**Firefox** — `about:debugging#/runtime/this-firefox` → Load Temporary Add-on →
`dist/firefox/manifest.json`. A temporary add-on gets a new UUID on every load; for a
stable UUID sign the add-on (unlisted AMO) and the UUID stays fixed.

## Configuration

Only Firefox needs one config entry: add the extension origin (copy it from the
settings page) to the gateway origin allowlist.

```json5
{
  gateway: {
    controlUi: {
      allowedOrigins: [
        "https://claw.example.com",
        "moz-extension://<uuid>"
      ],
    },
  },
}
```

Chrome does not need it: the `openclaw-browser-copilot` client is exempt, but only with
a canonical `chrome-extension://` origin.

## Settings

- **Gateway URL** — the WebSocket/HTTP address used to send messages. If you omit the
  scheme, the extension probes `https` and `http` and keeps the one that answers.
- **Control UI URL** — optional address where you normally view OpenClaw threads. It is
  used only for **Open thread** links; leave blank to use the Gateway URL.
- **Device name** — shown in the panel and sent in the message as the `Device:` line.
  The extension also adds the detected OS and browser.
- **OpenClaw node** — the node id or name that runs this browser (for example
  `omarchy-workstation`). When set, the browser tool binding targets that node and the
  message carries a `Browser control: node …` line.
- **Browser profile** — the OpenClaw browser profile on that node that controls this
  browser (for example `do-workstation`).
- **Agent** — default agent id for new requests.
- **Gateway token** — used only for initial pairing, then removed automatically.
- **Scopes** — defaults to `operator.read, operator.write` so the composer can list
  agents and recent threads and create or send chats. Add `operator.admin` when the
  agent should drive the bound browser tab: the browser tool proxy needs that scope.
  Approved upgrades save the rotated device token automatically.

The extension uses the `debugger` permission only to read Chrome's target ids
(`chrome.debugger.getTargets()`) for the tab binding. It never attaches a debugger.

## Usage

- Right-click a page or selection → **Send to OpenClaw…** opens the side-panel composer.
- Toolbar icon or `Alt+Shift+S` opens the same composer.
- Zoom the panel with `Ctrl`/`Cmd` `+` and `Ctrl`/`Cmd` `-`; `Ctrl`/`Cmd` `0`
  resets to 100%. The `=` key and numpad equivalents work too. Zoom is saved
  between uses; the percentage badge in the header resets it when clicked.
- Review the context chips, write a prompt, pick the agent and thread destination, then
  click **Send**. The panel shows the device line, and the sent message carries the
  `Device:` and `Browser control:` lines after the page URL. When a tab binding is
  available, a `Browser action:` line tells the agent that the source tab is already
  bound, so it can call the browser tool directly without inspecting gateway
  configuration or rediscovering the node, profile or target id.
- After success, use **Open thread ↗** or **Ask another**.

## Development checks

Run `npm run qa:design` for light/dark screenshots, overflow geometry and
measured contrast. See [AGENTS.md](AGENTS.md) for the live-Chrome rules: one persistent CDP
connection through `scripts/cdp-broker.mjs`, one tab per job, no repeated
reloads or permission prompts.

```bash
npm test                     # payload unit tests + static UX/accessibility checks
npm run qa:ui                # isolated headless Chrome render/interaction test
node test/bundle.mjs wrong   # a bad token must be rejected, not reported as connected
node test/bundle.mjs right   # pairing, status, and a real sessions.create call
node test/steady.mjs         # device-token reconnect without the gateway token
```

The first two commands run without a Gateway. The bundle/steady checks run the built
background bundle against a local gateway (`ws://127.0.0.1:18789` by default) with
browser shims so they exercise the shipped code.

## Project layout

```
src/background.js        pairing, Gateway client, context capture, routing, send
src/shared.js            pure message/attachment/link helpers
src/sidepanel.*          composer UI and controller
src/options.*            pairing and deployment settings
src/manifest.*.json      per-browser manifests
src/icons/               generated icon set
build.mjs                esbuild bundles + manifest + asset copy
test/                    unit, UX quality, isolated render and Gateway harnesses
```

## Packaging

```bash
npm run package     # build + dist/send-to-openclaw-firefox-<version>.xpi
                    #       + dist/send-to-openclaw-chrome-<version>.zip
```

The `.xpi` is the file to upload to addons.mozilla.org; the `.zip` is the Chrome Web
Store upload. Both have `manifest.json` at the archive root. The version comes from
`package.json` and is written into both manifests at build time.

## Releasing

Commits follow [Conventional Commits](https://www.conventionalcommits.org/); `npm run
commit` gives an interactive prompt, and a `commit-msg` hook rejects non-conforming
messages.

[release-please](https://github.com/googleapis/release-please) opens a release PR with
the changelog and the version bump. Merging it tags `v<version>`, and the `release`
workflow builds the extension and attaches the `.xpi` and `.zip` to the GitHub
release.

## Contributing

Issues and pull requests are welcome. Run `node build.mjs` before opening a PR, and
describe which browser you tested on.

## License

MIT © [Marco Lazzarotto](https://github.com/mlazzarotto/send-to-openclaw)
