const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const IS_FIREFOX = ext.runtime.getURL("").startsWith("moz-extension:");

// filled in after the repository exists
const REPO_URL = "https://github.com/mlazzarotto/send-to-openclaw";

const hasScheme = (raw) => /^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw || "").trim());
const cleanUrl = (raw) => String(raw || "").trim().replace(/\/+$/, "");

const say = (id, text, kind) => {
  const el = $(id);
  el.textContent = text || "";
  el.className = "status" + (kind ? " " + kind : "");
};

function markDone(id) {
  const el = $(id);
  el.classList.add("done");
  el.textContent = "✓";
}

async function renderStatus() {
  const st = await ext.runtime.sendMessage({ type: "status" });
  if (!st?.ok) {
    $("statusGrid").textContent = "Status unavailable";
    return;
  }
  const device = st.device || {};
  const deviceText = [device.name, device.node ? `node ${device.node}` : "", device.browser, device.profile ? `profile ${device.profile}` : ""].filter(Boolean).join(" · ");
  const rows = [
    ["paired", st.paired ? "yes" : "no"],
    ["gateway", st.gatewayUrl || "(not set)"],
    ["client", `${st.clientId} · device ${st.deviceId}…`],
    ["device", deviceText || "(not set)"],
    ["scopes", (st.scopes || []).join(", ") || "(none)"],
    ["origin", st.origin],
    ["bootstrap token", st.bootstrapTokenPresent ? "still stored" : "cleared"],
    ["last error", st.lastError || "—"],
  ];
  const grid = $("statusGrid");
  grid.textContent = "";
  for (const [k, v] of rows) {
    const row = document.createElement("div");
    row.className = "status-row";
    const key = document.createElement("span");
    key.className = "status-key";
    key.textContent = k;
    const val = document.createElement("span");
    val.className = "status-val";
    val.textContent = String(v);
    row.append(key, val);
    grid.append(row);
  }
  if (st.paired) {
    markDone("badge1");
    markDone("badge2");
    markDone("badge3");
  }
  return st;
}

async function loadConfig() {
  const { config } = await ext.runtime.sendMessage({ type: "config:get" });
  $("gatewayUrl").value = config.gatewayUrl || "";
  $("controlUiUrl").value = config.controlUiUrl || "";
  $("deviceName").value = config.deviceName || "";
  $("browserBindingNode").value = config.browserBindingNode || "";
  $("browserBindingProfile").value = config.browserBindingProfile || "contabo-headed";
  $("agentId").value = config.agentId || "main";
  $("scopes").value = (config.scopes || []).join(", ");
  $("token").value = config.token || "";
  $("origin").value = ext.runtime.getURL("").replace(/\/$/, "");

  const st = await renderStatus();
  const paired = Boolean(st?.paired);
  $("forget").classList.toggle("hidden", !paired);
  if (paired) say("connectStatus", "Already paired. Ready to send.", "ok");
  return config;
}

function renderStep3() {
  const origin = $("origin").value;
  $("step3tag").textContent = IS_FIREFOX ? "(Firefox — required)" : "(Chrome — not needed)";
  if (IS_FIREFOX) {
    $("step3text").textContent =
      "Firefox extensions always send an Origin header, and the gateway only accepts origins listed in gateway.controlUi.allowedOrigins.";
    $("allowHint").textContent =
      "Add this exact string to gateway.controlUi.allowedOrigins (keep your existing entries), then restart OpenClaw if the connection is still refused.";
  } else {
    $("step3text").textContent =
      "Chrome is exempt: this extension connects as the OpenClaw browser copilot, which the gateway accepts from a canonical chrome-extension:// origin.";
    $("allowHint").textContent = "Nothing to do in Chrome.";
  }
}

// --- step 1: reachability ------------------------------------------------

let testTimer = null;

async function runTest() {
  const url = cleanUrl($("gatewayUrl").value);
  if (!url) return say("testStatus", "")
  say("testStatus", "Checking…");
  const res = await ext.runtime.sendMessage({ type: "gateway:test", gatewayUrl: url });
  if (res?.ok) {
    $("gatewayUrl").value = res.resolvedUrl;
    say("testStatus", `Reachable at ${res.resolvedUrl} — the OpenClaw gateway answered.`, "ok");
    $("badge1").classList.add("done");
    $("badge1").textContent = "✓";
  } else {
    say("testStatus", `· Not reachable: ${res?.error || "unknown error"}`, "err");
    $("badge1").classList.remove("done");
    $("badge1").textContent = "1";
  }
  return res;
}

$("test").addEventListener("click", runTest);

$("gatewayUrl").addEventListener("input", () => {
  clearTimeout(testTimer);
  testTimer = setTimeout(runTest, 700);
});

// --- step 2: save + pair -------------------------------------------------

$("connect").addEventListener("click", async () => {
  const btn = $("connect");
  btn.disabled = true;
  $("pairHelp").classList.add("hidden");
  say("connectStatus", "Saving…");

  let url = cleanUrl($("gatewayUrl").value);
  if (url && !hasScheme(url)) {
    say("connectStatus", "Detecting http/https…");
    const probe = await ext.runtime.sendMessage({ type: "gateway:test", gatewayUrl: url });
    if (!probe?.ok) {
      say("connectStatus", `Not reachable: ${probe?.error || "no answer"}. Check the URL, or press Test.`, "err");
      btn.disabled = false;
      return;
    }
    url = probe.resolvedUrl;
    $("gatewayUrl").value = url;
  }

  const patch = {
    gatewayUrl: url,
    controlUiUrl: cleanUrl($("controlUiUrl").value),
    deviceName: $("deviceName").value.trim(),
    browserBindingNode: $("browserBindingNode").value.trim(),
    browserBindingProfile: $("browserBindingProfile").value.trim() || "contabo-headed",
    agentId: $("agentId").value.trim() || "main",
    token: $("token").value.trim(),
    scopes: $("scopes")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };

  try {
    const saved = await ext.runtime.sendMessage({ type: "config:set", patch });
    if (!saved?.ok) throw new Error(saved?.error || "could not save settings");

    say("connectStatus", "Connecting to the gateway…");
    const res = await ext.runtime.sendMessage({ type: "pair" });

    if (res?.ok) {
      $("token").value = "";
      $("badge2").classList.add("done");
      $("badge2").textContent = "✓";
      $("forget").classList.remove("hidden");
      markDone("badge3");
      await renderStatus();
      say("connectStatus", "Paired. The gateway token was deleted — the device token is stored instead.", "ok");
    } else if (res?.needsPairing) {
      say("connectStatus", "Approval required (see below).", "err");
      $("pairHelp").classList.remove("hidden");
      $("approveCmd").textContent = `openclaw devices approve ${res.requestId || "<request-id>"}`;
    } else if (/origin not allowed/i.test(String(res?.error))) {
      say("connectStatus", "Blocked by gateway origin policy — complete step 3.", "err");
    } else {
      say("connectStatus", res?.error || "Connection failed.", "err");
    }
  } catch (err) {
    say("connectStatus", String(err?.message || err), "err");
  } finally {
    btn.disabled = false;
  }
});

$("copyCmd").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("approveCmd").textContent);
    say("connectStatus", "Command copied.", "ok");
  } catch {
    /* ignore */
  }
});

$("forget").addEventListener("click", async () => {
  const res = await ext.runtime.sendMessage({ type: "forget" });
  $("forget").classList.add("hidden");
  $("badge2").classList.remove("done");
  $("badge2").textContent = "2";
  say("connectStatus", res?.ok ? "Pairing forgotten. Paste the gateway token again to reconnect." : "Could not forget pairing.", res?.ok ? "ok" : "err");
});

// --- misc ----------------------------------------------------------------

$("copyOrigin").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("origin").value);
    markDone("badge3");
    say("advStatus", "Origin copied — add it to gateway.controlUi.allowedOrigins.", "ok");
  } catch {
    say("advStatus", "Copy it manually.", "err");
  }
});

$("reloadExtension").addEventListener("click", () => {
  ext.runtime.reload();
});

$("versionLine").textContent = "Version " + (ext.runtime.getManifest().version || "unknown");

$("refresh").addEventListener("click", async () => {
  await renderStatus();
});

$("reset").addEventListener("click", async () => {
  const ok = confirm(
    "Delete saved settings, the device token and this browser's device keypair?\n\nYou will have to paste the gateway token again.",
  );
  if (!ok) return;
  await ext.runtime.sendMessage({ type: "reset" });
  window.location.reload();
});

$("agentId").addEventListener("change", saveAdvanced);
$("scopes").addEventListener("change", saveAdvanced);
$("deviceName").addEventListener("change", saveAdvanced);
$("browserBindingNode").addEventListener("change", saveAdvanced);
$("browserBindingProfile").addEventListener("change", saveAdvanced);

const SCOPE_UPGRADE_KEY = "s2ocScopeUpgrade";

function showScopeUpgradePending(requestId) {
  $("scopeUpgradeCheck").classList.remove("hidden");
  say("scopeUpgradeStatus", `Pending approval. Run on the Gateway host: openclaw devices approve ${requestId}`, "ok");
}

async function loadScopeUpgradeState() {
  const stored = await ext.storage.local.get(SCOPE_UPGRADE_KEY);
  const requestId = stored?.[SCOPE_UPGRADE_KEY];
  if (requestId) showScopeUpgradePending(requestId);
}

$("scopeUpgrade").addEventListener("click", async () => {
  const scopes = $("scopes")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  say("scopeUpgradeStatus", "Requesting…");
  const res = await ext.runtime.sendMessage({ type: "scopes:requestUpgrade", scopes });
  if (!res?.ok) {
    say("scopeUpgradeStatus", res?.error || "Could not request a scope upgrade.", "err");
    return;
  }
  await ext.storage.local.set({ [SCOPE_UPGRADE_KEY]: res.requestId });
  showScopeUpgradePending(res.requestId);
});

$("scopeUpgradeCheck").addEventListener("click", async () => {
  const stored = await ext.storage.local.get(SCOPE_UPGRADE_KEY);
  const requestId = stored?.[SCOPE_UPGRADE_KEY];
  if (!requestId) return;
  say("scopeUpgradeStatus", "Checking approval…");
  const res = await ext.runtime.sendMessage({ type: "scopes:waitUpgrade", requestId });
  if (!res?.ok) {
    say("scopeUpgradeStatus", res?.error || "Could not check the upgrade.", "err");
    return;
  }
  if (res.status === "approved") {
    await ext.storage.local.remove(SCOPE_UPGRADE_KEY);
    $("scopeUpgradeCheck").classList.add("hidden");
    say("scopeUpgradeStatus", `Approved: ${(res.scopes || []).join(", ")}`, "ok");
    await renderStatus();
  } else {
    say("scopeUpgradeStatus", `Status: ${res.status || "pending"}`, "err");
  }
});

async function saveAdvanced() {
  const patch = {
    deviceName: $("deviceName").value.trim(),
    browserBindingNode: $("browserBindingNode").value.trim(),
    browserBindingProfile: $("browserBindingProfile").value.trim() || "contabo-headed",
    agentId: $("agentId").value.trim() || "main",
    scopes: $("scopes")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  const res = await ext.runtime.sendMessage({ type: "config:set", patch });
  say("advStatus", res?.ok ? "Saved." : "Error: " + (res?.error || "unknown"), res?.ok ? "ok" : "err");
}

if (REPO_URL) {
  const link = $("repo");
  link.href = REPO_URL;
  link.hidden = false;
}

renderStep3();
loadConfig();
loadScopeUpgradeState();
