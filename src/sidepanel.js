import { hostOf, messageText, EFFORT_LEVELS, EFFORT_LABELS, PERMISSION_MODES, PERMISSION_LABELS, PERMISSION_HINTS, QUEUE_MODE_LABELS, normalizeQueueMode, validateSelectors, deviceSummaryText, resolveDeviceIdentity } from "./shared.js";
import { renderMarkdown } from "./markdown.js";
import { DEFAULT_PANEL_ZOOM, normalizePanelZoom, stepPanelZoom, panelZoomCommand } from "./panel-zoom.js";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const state = {
  paired: false,
  config: {},
  scopes: [],
  agents: [],
  threads: [],
  models: [],
  agentId: "",
  device: null,
  tabId: null,
  url: "",
  title: "",
  selection: "",
  pageText: "",
  pageTextLength: 0,
  screenshotDataUrl: "",
  screenshotSize: 0,
  sending: false,
  resultSecondary: null,
  activeSessionKey: null,
  pendingEvents: [],
  streamText: "",
  streamRunId: null,
  turns: [],
  activeAssistantTurnId: null,
  turnSeq: 0,
  historyToken: 0,
  historyPoll: null,
  subscribedKey: null,
  activityTimer: null,
  sessionId: null,
  activeRunId: null,
  pendingInputs: [],
  queuedCount: 0,
  ignoredRunIds: new Set(),
  pendingTimer: null,
  pendingToken: 0,
  queueBusyId: null,
  stopping: false,
  queueNotes: {},
  lastAgentLabel: "",
  interruptingTurnId: null,
  finalSignatures: new Set(),
  finishedRunIds: new Set(),
  appliedChatFrames: new Set(),
  pendingSendingTries: 0,
};

let panelZoom = DEFAULT_PANEL_ZOOM;
function renderPanelZoom() {
  document.documentElement.style.zoom = String(panelZoom / 100);
  document.documentElement.style.setProperty("--panel-zoom", String(panelZoom / 100));
  document.documentElement.dataset.panelZoom = String(panelZoom);
  $("zoomReset").textContent = `${panelZoom}%`;
  $("zoomReset").hidden = panelZoom === DEFAULT_PANEL_ZOOM;
  $("zoomReset").setAttribute("aria-label", `Panel zoom ${panelZoom} percent. Reset to 100 percent.`);
}
function applyPanelZoom(value, { persist = true } = {}) {
  panelZoom = normalizePanelZoom(value);
  renderPanelZoom();
  if (persist) ext.storage.local.set({ panelZoom }).catch(() => {});
}
async function initPanelZoom() {
  const stored = await ext.storage.local.get("panelZoom");
  applyPanelZoom(stored.panelZoom, { persist: false });
}
const msg = (type, data = {}) => ext.runtime.sendMessage({ type, ...data });
const formatCount = (n) => {
  const value = Number(n) || 0;
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k` : String(value);
};
const formatBytes = (n) => {
  const value = Number(n) || 0;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
};
let selectionPollBusy = false;
const selectedDestination = () => document.querySelector('input[name="destination"]:checked')?.value || "new";
const selectedAgentName = () => state.agents.find((a) => a.id === $("agentSelect").value)?.name || $("agentSelect").value || "OpenClaw";
const nextTurnId = () => `t${++state.turnSeq}`;
const activeAssistantTurn = () => state.turns.find((t) => t.id === state.activeAssistantTurnId) || null;

const ACTIVITY_PHRASES = {
  preparing_workspace: "preparing the workspace",
  naming_worktree: "naming the worktree",
  creating_worktree: "creating the worktree",
  running_setup: "running setup",
  provisioning_environment: "provisioning the environment",
  preparing_context: "preparing context",
  starting_model: "starting the model",
};
const shortAgentName = (label) => String(label || "OpenClaw").replace(/\s*\([^)]*\)\s*$/, "").trim() || "OpenClaw";
const formatElapsed = (startedAt) => {
  const total = Math.max(0, Math.floor((Date.now() - Number(startedAt || Date.now())) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};
function activityText(turn) {
  const name = shortAgentName(turn.label);
  if (turn.text) return `${name} is writing…`;
  const phrase = ACTIVITY_PHRASES[turn.phase] || "working";
  return `${name} is ${phrase}…`;
}
function updateElapsedClocks() {
  const list = $("conversationList");
  if (!list) return;
  for (const node of list.querySelectorAll(".turn-activity")) {
    const startedAt = Number(node.dataset.startedAt);
    const elapsed = node.querySelector(".activity-elapsed");
    if (elapsed && startedAt) elapsed.textContent = formatElapsed(startedAt);
  }
}
function syncActivityTimer() {
  const pending = state.turns.some((t) => t.status === "pending");
  if (pending && !state.activityTimer) {
    state.activityTimer = setInterval(updateElapsedClocks, 1000);
  } else if (!pending && state.activityTimer) {
    clearInterval(state.activityTimer);
    state.activityTimer = null;
  }
}
function activityRow(turn) {
  const activity = document.createElement("div");
  activity.className = "turn-activity";
  activity.dataset.startedAt = String(turn.startedAt || Date.now());
  const dots = document.createElement("span");
  dots.className = "activity-dots";
  dots.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 3; i += 1) {
    const dot = document.createElement("span");
    dot.className = "activity-dot";
    dots.append(dot);
  }
  const text = document.createElement("span");
  text.className = "activity-text";
  text.textContent = activityText(turn);
  const elapsed = document.createElement("span");
  elapsed.className = "activity-elapsed";
  elapsed.setAttribute("aria-hidden", "true");
  elapsed.textContent = formatElapsed(activity.dataset.startedAt);
  activity.append(dots, text, elapsed);
  return activity;
}

const prefersReducedMotion = () => Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

function isNearBottom(el, slack = 56) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
}

function updateJumpLatest() {
  const button = $("jumpLatest");
  if (!button) return;
  const scroller = $("threadScroll");
  const far = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 72 : false;
  button.hidden = !far || $("responseCard").hidden;
}

function scrollToLatest({ force = false } = {}) {
  const scroller = $("threadScroll");
  if (!scroller) return;
  if (force || isNearBottom(scroller)) scroller.scrollTop = scroller.scrollHeight;
  updateJumpLatest();
}

function autoGrowPrompt() {
  const el = $("prompt");
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 168) + "px";
  el.style.overflowY = el.scrollHeight > 168 ? "auto" : "hidden";
}

function setOptionsOpen(open) {
  $("optionsPanel").hidden = !open;
  $("optionsToggle").setAttribute("aria-expanded", String(open));
}

function updateOptionsLabel() {
  $("optionsToggleLabel").textContent = selectedAgentName();
}

function setSendingUi(sending) {
  $("sendButton").classList.toggle("busy", sending);
  $("sendButtonLabel").textContent = sending ? "Sending…" : "Send prompt";
}

function showContextError(text = "") {
  $("contextError").textContent = text;
  $("contextError").hidden = !text;
}

function setConnection(label, kind = "") {
  const el = $("connectionState");
  el.textContent = label;
  el.className = `connection-pill${kind ? ` ${kind}` : ""}`;
}

function hideResult() {
  $("resultCard").hidden = true;
  $("resultCard").className = "result-card";
  state.resultSecondary = null;
}

function stopHistoryPoll() {
  if (state.historyPoll) {
    clearInterval(state.historyPoll);
    state.historyPoll = null;
  }
}

function turnNode(turn) {
  const node = document.createElement("article");
  const classes = ["turn", `turn-${turn.role}`];
  if (turn.status === "pending") classes.push("pending");
  if (turn.status === "error") classes.push("error");
  node.className = classes.join(" ");
  node.dataset.turnId = turn.id;
  const label = document.createElement("span");
  label.className = "turn-label";
  label.textContent = turn.label || (turn.role === "user" ? "You" : "Agent");
  node.append(label);
  if (turn.status === "pending") node.append(activityRow(turn));
  const body = document.createElement("div");
  const assistant = turn.role === "assistant";
  body.className = assistant ? "turn-body md" : "turn-body";
  if (assistant) renderMarkdown(body, turn.text || "");
  else body.textContent = turn.text || "";
  node.append(body);
  if (turn.note) {
    const note = document.createElement("span");
    note.className = "turn-note";
    note.textContent = turn.note;
    node.append(note);
  }
  return node;
}

function renderConversation() {
  const list = $("conversationList");
  list.textContent = "";
  for (const turn of state.turns) list.append(turnNode(turn));
  syncActivityTimer();
  updateElapsedClocks();
  const empty = state.turns.length === 0;
  $("responseText").hidden = !empty;
  list.hidden = empty;
  if (!empty) scrollToLatest({ force: true });
  else updateJumpLatest();
}

function updateTurnNode(turn) {
  if (!turn) return;
  const list = $("conversationList");
  const scroller = $("threadScroll");
  const stick = !scroller || isNearBottom(scroller);
  const existing = list.querySelector(`[data-turn-id="${turn.id}"]`);
  const node = turnNode(turn);
  if (existing) existing.replaceWith(node);
  else list.append(node);
  syncActivityTimer();
  updateElapsedClocks();
  $("responseText").hidden = state.turns.length > 0;
  list.hidden = state.turns.length === 0;
  if (stick) scrollToLatest({ force: true });
  else updateJumpLatest();
}

function clearConversation({ unsubscribe = true } = {}) {
  stopHistoryPoll();
  if (state.pendingTimer) {
    clearTimeout(state.pendingTimer);
    state.pendingTimer = null;
  }
  state.pendingToken += 1;
  state.historyToken += 1;
  if (unsubscribe && state.subscribedKey) {
    msg("session:unsubscribe", { sessionKey: state.subscribedKey }).catch(() => {});
  }
  state.subscribedKey = null;
  state.turns = [];
  syncActivityTimer();
  state.activeAssistantTurnId = null;
  state.streamText = "";
  state.streamRunId = null;
  state.pendingEvents = [];
  state.activeSessionKey = null;
  state.sessionId = null;
  state.activeRunId = null;
  state.pendingInputs = [];
  state.queuedCount = 0;
  state.finalSignatures = new Set();
  state.finishedRunIds = new Set();
  state.appliedChatFrames = new Set();
  state.ignoredRunIds = new Set();
  state.queueBusyId = null;
  state.queueNotes = {};
  state.lastAgentLabel = "";
  state.interruptingTurnId = null;
  const card = $("responseCard");
  card.hidden = true;
  card.className = "response-card";
  $("welcome").hidden = false;
  $("responseStatus").textContent = "Waiting…";
  $("conversationList").textContent = "";
  $("responseText").hidden = false;
  $("responseText").textContent = "No messages yet. Send a prompt to start this conversation.";
  $("threadScroll").scrollTop = 0;
  renderQueue();
  updateJumpLatest();
}

function showResponse(agentName) {
  state.lastAgentLabel = agentName;
  const card = $("responseCard");
  card.hidden = false;
  card.className = "response-card";
  $("welcome").hidden = true;
  $("responseStatus").textContent = `Starting ${agentName}…`;
  renderConversation();
}

function markAssistantTurnError(text) {
  const turn = activeAssistantTurn();
  if (!turn) return;
  turn.text = text;
  turn.status = "error";
  turn.phase = "";
  turn.note = "";
  updateTurnNode(turn);
  $("responseStatus").textContent = "Error";
}

function startPendingAssistantTurn(runId) {
  const agentName = state.lastAgentLabel || selectedAgentName();
  const pendingTurn = {
    id: nextTurnId(),
    role: "assistant",
    label: agentName,
    text: "",
    status: "pending",
    phase: "",
    startedAt: Date.now(),
    note: "",
  };
  state.turns.push(pendingTurn);
  state.activeAssistantTurnId = pendingTurn.id;
  state.activeRunId = runId || state.activeRunId || null;
  state.streamRunId = runId || state.streamRunId || null;
  state.streamText = "";
  $("responseCard").hidden = false;
  updateTurnNode(pendingTurn);
  return pendingTurn;
}

function clearQueuedUserNote() {
  const turn = state.turns.find((t) => t.role === "user" && t.note === "Queued");
  if (!turn) return;
  turn.note = "";
  updateTurnNode(turn);
}

function clearRunState() {
  state.activeRunId = null;
  state.streamRunId = null;
  state.streamText = "";
  state.activeAssistantTurnId = null;
  stopHistoryPoll();
  updateSendState();
  schedulePendingRefresh(250);
}

function removeTurn(id) {
  state.turns = state.turns.filter((t) => t.id !== id);
  if (state.activeAssistantTurnId === id) state.activeAssistantTurnId = null;
  renderConversation();
}

function selectedQueueMode() {
  try {
    return normalizeQueueMode($("queueModeSelect")?.value);
  } catch {
    return "followup";
  }
}

function queueModeActive() {
  return Boolean(
    state.paired &&
    selectedDestination() === "existing" &&
    state.activeSessionKey &&
    $("threadSelect").value === state.activeSessionKey &&
    state.activeRunId
  );
}

function setQueueNote(id, text, { retry = false } = {}) {
  if (!id) return;
  if (!text) delete state.queueNotes[id];
  else state.queueNotes[id] = { text: String(text), retry: Boolean(retry) };
  renderQueue();
}

function queueItemNote(item) {
  const custom = state.queueNotes[item.id];
  if (custom?.text) return custom.text;
  if (item.queued) return "Queued · runs after this turn";
  if (item.steerNow) {
    if (item.steerNow.status === "blocked") {
      const tools = Array.isArray(item.steerNow.tools) ? item.steerNow.tools : [];
      return tools.length
        ? `Waiting for the current step to finish (${tools.join(", ")})`
        : "The agent will see this before its next reply.";
    }
    if (item.steerNow.status === "available") return "Can run now";
  }
  return "Waiting";
}

function queueRow(item) {
  const li = document.createElement("li");
  li.className = "queue-item";
  const full = String(item.text || "");
  const text = document.createElement("div");
  text.className = "queue-item-text";
  text.textContent = full.length > 120 ? `${full.slice(0, 119)}…` : full;
  text.title = full;
  const foot = document.createElement("div");
  foot.className = "queue-item-foot";
  const note = document.createElement("span");
  note.className = "queue-item-note";
  note.textContent = queueItemNote(item);
  foot.append(note);
  const custom = state.queueNotes[item.id];
  const actionable = Boolean(item.queued) || item.steerNow?.status === "available" || Boolean(custom?.retry);
  if (actionable) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "queue-item-action";
    button.disabled = state.queueBusyId === item.id;
    button.textContent = state.queueBusyId === item.id
      ? "Sending…"
      : custom?.retry && item.queued
        ? "Retry queued message"
        : "Send now";
    button.addEventListener("click", () => { sendQueuedNow(item).catch(() => {}); });
    foot.append(button);
  }
  li.append(text, foot);
  return li;
}

function renderQueue() {
  const panel = $("queuePanel");
  if (!panel) return;
  const items = Array.isArray(state.pendingInputs) ? state.pendingInputs : [];
  panel.hidden = items.length === 0;
  const list = $("queueList");
  list.textContent = "";
  for (const item of items) list.append(queueRow(item));
  const n = items.length;
  const q = Number(state.queuedCount) || 0;
  $("queueCount").textContent = n ? (q ? `${n} waiting · ${q} queued` : `${n} waiting`) : "Queued";
  $("queueHint").textContent = n ? "Queued messages run after the current turn. Send now moves one into the current run." : "";
}

function applyPendingResult(result) {
  if (!result?.ok) return false;
  if (result.sessionId) state.sessionId = result.sessionId;
  const pending = result.pendingInputs || {};
  state.pendingInputs = Array.isArray(pending.items) ? pending.items : [];
  state.queuedCount = Number.isFinite(Number(pending.queuedCount))
    ? Number(pending.queuedCount)
    : state.pendingInputs.filter((i) => i.queued).length;
  const ids = new Set(state.pendingInputs.map((i) => i.id));
  for (const id of Object.keys(state.queueNotes)) {
    if (!ids.has(id)) delete state.queueNotes[id];
  }
  const inFlightId = result.inFlight?.runId || "";
  if (inFlightId) state.activeRunId = inFlightId;
  renderQueue();
  updateSendState();
  return true;
}

function schedulePendingRefresh(delay = 350) {
  if (state.pendingTimer) clearTimeout(state.pendingTimer);
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    refreshPending().catch(() => {});
  }, delay);
}

async function refreshPending() {
  const key = state.activeSessionKey;
  if (!key) return;
  if (state.sending) {
    state.pendingSendingTries = (state.pendingSendingTries || 0) + 1;
    if (state.pendingSendingTries <= 25) schedulePendingRefresh(400);
    return;
  }
  state.pendingSendingTries = 0;
  const token = ++state.pendingToken;
  const agentId = $("agentSelect").value || state.agentId;
  try {
    const options = { sessionKey: key, agentId };
    if (state.sessionId) options.sessionId = state.sessionId;
    const result = await msg("session:pending", options);
    if (token !== state.pendingToken || state.activeSessionKey !== key) return;
    applyPendingResult(result);
  } catch {
    /* ignore transient failures */
  }
}

async function sendQueuedNow(item) {
  if (!item || state.queueBusyId) return;
  hideResult();
  const key = state.activeSessionKey;
  if (!key) return;
  const runId = item.runId || state.activeRunId;
  if (!runId) {
    setQueueNote(item.id, "No active run. Retry when the thread is running.", { retry: true });
    return;
  }
  state.queueBusyId = item.id;
  setQueueNote(item.id, "");
  renderQueue();
  updateSendState();
  try {
    const args = {
      sessionKey: key,
      runId,
      agentId: $("agentSelect").value || state.agentId,
      retryQueued: Boolean(item.queued),
    };
    if (state.sessionId) args.sessionId = state.sessionId;
    const result = await msg("session:steerNow", args);
    if (state.activeSessionKey !== key) return;
    if (result?.ok) {
      const status = result.status || "";
      if (status === "accepted" || status === "interrupted" || status === "idle") {
        setQueueNote(item.id, "Sent to the agent now.");
        showResult("success", { title: "Send now", detail: "Sent to the agent now." });
        schedulePendingRefresh(400);
      } else if (status === "queued") {
        const reasons = {
          no_active_run: "The run ended before the message could be sent.",
          target_ended: "The run ended before the message could be sent.",
          delivery_unavailable: "The run cannot take the message now. It stays queued.",
          unavailable: "The run cannot take the message now. It stays queued.",
          incompatible: "This message cannot join the current run. It stays queued.",
          busy: "The run is still busy. The message stays queued.",
        };
        setQueueNote(item.id, reasons[result.reason] || "The run is still busy. The message stays queued.", { retry: true });
        schedulePendingRefresh(400);
      } else if (status === "blocked") {
        const tools = Array.isArray(result.tools) ? result.tools : [];
        setQueueNote(
          item.id,
          tools.length
            ? `Waiting for the current step to finish (${tools.join(", ")})`
            : "The agent will see this before its next reply.",
          { retry: true },
        );
      } else if (status === "settled") {
        setQueueNote(item.id, "This message was already handled.", { retry: true });
        schedulePendingRefresh(400);
      } else {
        setQueueNote(item.id, result.error || "Could not send the queued message now.", { retry: true });
      }
    } else {
      setQueueNote(item.id, result?.error || "Could not send the queued message now.", { retry: true });
    }
  } catch (err) {
    setQueueNote(item.id, String(err?.message || err), { retry: true });
  } finally {
    state.queueBusyId = null;
    renderQueue();
    updateSendState();
    schedulePendingRefresh(400);
  }
}

async function stopActiveRun() {
  if (state.stopping || !state.activeRunId || !state.activeSessionKey) return;
  hideResult();
  const key = state.activeSessionKey;
  const runId = state.activeRunId;
  state.stopping = true;
  updateSendState();
  try {
    const args = { sessionKey: key, runId };
    if (state.sessionId) args.sessionId = state.sessionId;
    const result = await msg("session:abort", args);
    if (state.activeSessionKey !== key) return;
    if (result?.ok && result.aborted !== false) {
      state.ignoredRunIds.add(runId);
      const turn = activeAssistantTurn();
      if (turn) {
        turn.text = turn.text || "Stopped.";
        turn.status = "done";
        turn.phase = "";
        turn.note = "Stopped";
        updateTurnNode(turn);
      }
      state.activeRunId = null;
      state.streamRunId = null;
      state.streamText = "";
      state.activeAssistantTurnId = null;
      stopHistoryPoll();
      $("responseStatus").textContent = "Stopped";
      const queued = Number(state.queuedCount) || 0;
      showResult("success", {
        title: "Stopped",
        detail: queued
          ? `${queued} queued message${queued === 1 ? "" : "s"} will run next.`
          : "The active run stopped.",
      });
      schedulePendingRefresh(300);
    } else {
      showResult("error", { title: "Could not stop", detail: result?.error || "The Gateway did not stop the run." });
    }
  } catch (err) {
    showResult("error", { title: "Could not stop", detail: String(err?.message || err) });
  } finally {
    state.stopping = false;
    updateSendState();
  }
}

function finalEventSignature(payload) {
  if (!payload || payload.state !== "final") return "";
  const message = payload.message;
  const timestamp = message && typeof message === "object" && Number.isFinite(Number(message.timestamp)) ? String(message.timestamp) : "";
  const ocId = message && typeof message === "object" && message.__openclaw && typeof message.__openclaw.id === "string" ? message.__openclaw.id : "";
  if (!timestamp && !ocId) return "";
  return [payload.runId || "", timestamp, ocId, payload.stopReason || (message && message.stopReason) || "", messageText(message)].join("|");
}

function applyChatEvent(payload) {
  if (!payload || !payload.state) return;
  if (state.activeSessionKey && payload.sessionKey && payload.sessionKey !== state.activeSessionKey) return;
  const incomingRunId = payload.runId || "";
  if (incomingRunId && state.ignoredRunIds.has(incomingRunId)) return;
  if (incomingRunId && state.finishedRunIds.has(incomingRunId)) return;
  const eventSeq = payload.seq;
  if (incomingRunId && eventSeq !== undefined && eventSeq !== null && eventSeq !== "") {
    const body = payload.state === "delta"
      ? `${payload.replace ? "r" : "d"}|${payload.deltaText || ""}|${messageText(payload.message).length}`
      : payload.state === "status"
        ? payload.phase || ""
        : payload.state === "final"
          ? `${payload.stopReason || ""}|${finalEventSignature(payload)}`
          : `${payload.errorMessage || ""}|${messageText(payload.message).length}`;
    const frameKey = `${incomingRunId}|${eventSeq}|${payload.state}|${body}`;
    if (state.appliedChatFrames.has(frameKey)) return;
    if (state.appliedChatFrames.size > 600) state.appliedChatFrames.clear();
    state.appliedChatFrames.add(frameKey);
  }
  if (payload.state === "final") {
    const signature = finalEventSignature(payload);
    if (signature) {
      if (state.finalSignatures.has(signature)) return;
      if (state.finalSignatures.size > 200) state.finalSignatures.clear();
      state.finalSignatures.add(signature);
    }
  }
  if (incomingRunId && state.streamRunId && incomingRunId !== state.streamRunId) {
    const oldRunId = state.streamRunId;
    if (oldRunId) state.ignoredRunIds.add(oldRunId);
    const oldTurn = activeAssistantTurn();
    if (oldTurn) {
      if (!oldTurn.text) {
        removeTurn(oldTurn.id);
        state.activeAssistantTurnId = null;
      } else {
        const note = oldRunId && oldRunId === state.interruptingTurnId ? "Interrupted" : "";
        oldTurn.status = "done";
        oldTurn.phase = "";
        oldTurn.note = note;
        state.activeAssistantTurnId = null;
        updateTurnNode(oldTurn);
      }
    }
    state.streamRunId = incomingRunId;
    state.activeRunId = incomingRunId;
    state.streamText = "";
    clearQueuedUserNote();
  } else if (incomingRunId && !state.streamRunId) {
    state.streamRunId = incomingRunId;
    if (!state.activeRunId) state.activeRunId = incomingRunId;
  } else if (incomingRunId && !state.activeRunId) {
    state.activeRunId = incomingRunId;
  }
  const card = $("responseCard");
  const status = $("responseStatus");
  let turn = activeAssistantTurn();
  if (!turn) {
    turn = startPendingAssistantTurn(incomingRunId);
    clearQueuedUserNote();
  }
  if (!turn) return;
  if (payload.state === "status") {
    card.hidden = false;
    turn.phase = payload.phase || "";
    turn.note = "";
    updateTurnNode(turn);
    status.textContent = "Working…";
    return;
  }
  if (payload.state === "delta") {
    card.hidden = false;
    card.className = "response-card";
    const deltaText = payload.deltaText || "";
    const replaceText = deltaText || messageText(payload.message);
    state.streamText = payload.replace ? (replaceText || state.streamText) : state.streamText + deltaText;
    turn.text = state.streamText;
    turn.status = "pending";
    turn.note = "";
    updateTurnNode(turn);
    status.textContent = "Streaming…";
    return;
  }
  if (payload.state === "final") {
    card.hidden = false;
    card.className = "response-card";
    const finalText = messageText(payload.message);
    if (finalText) state.streamText = finalText;
    turn.text = state.streamText || turn.text || "Completed.";
    turn.status = "done";
    turn.phase = "";
    turn.note = "";
    updateTurnNode(turn);
    status.textContent = "Complete";
    if (incomingRunId) state.finishedRunIds.add(incomingRunId);
    clearRunState();
    return;
  }
  if (payload.state === "aborted" || payload.state === "error") {
    card.hidden = false;
    card.className = `response-card${payload.state === "error" ? " error" : ""}`;
    const interrupted = payload.state === "aborted" && Boolean(incomingRunId) && incomingRunId === state.interruptingTurnId;
    const fallback = payload.state === "aborted" ? (interrupted ? "Interrupted." : "Stopped.") : "The agent run failed.";
    const errorText = payload.errorMessage || messageText(payload.message) || state.streamText || fallback;
    turn.text = errorText;
    turn.status = payload.state === "error" ? "error" : "done";
    turn.phase = "";
    turn.note = payload.state === "aborted" ? (interrupted ? "Interrupted" : "Stopped.") : "";
    updateTurnNode(turn);
    status.textContent = payload.state === "aborted" ? (interrupted ? "Interrupted" : "Stopped") : "Error";
    if (incomingRunId) state.ignoredRunIds.add(incomingRunId);
    clearRunState();
    return;
  }
}

function handleGatewayEvent(message) {
  const frame = message?.event;
  if (!frame) return;
  if (frame.event === "sessions.changed") {
    const payload = frame.payload || {};
    const key = payload.sessionKey || payload.key;
    if (key && key === state.activeSessionKey) schedulePendingRefresh(300);
    return;
  }
  if (frame.event !== "chat") return;
  const payload = frame.payload || {};
  if (!payload.sessionKey || !payload.state) return;
  if (!state.activeSessionKey) {
    state.pendingEvents.push(payload);
    if (state.pendingEvents.length > 80) state.pendingEvents.shift();
    return;
  }
  applyChatEvent(payload);
}

function replayPendingEvents(sessionKey, runId) {
  state.activeSessionKey = sessionKey;
  state.streamRunId = runId || null;
  const buffered = state.pendingEvents.splice(0);
  for (const payload of buffered) {
    if (payload.sessionKey !== sessionKey) continue;
    if (runId && payload.runId && payload.runId !== runId) continue;
    applyChatEvent(payload);
  }
}

function showResult(kind, { title, detail = "", openUrl = "", secondaryLabel = "", onSecondary = null }) {
  const card = $("resultCard");
  card.hidden = false;
  card.className = `result-card${kind === "success" ? "" : ` ${kind}`}`;
  $("resultIcon").textContent = kind === "success" ? "✓" : kind === "warning" ? "!" : "×";
  $("resultTitle").textContent = title;
  $("resultDetail").textContent = detail;
  const link = $("openThread");
  link.hidden = !openUrl;
  if (openUrl) link.href = openUrl;
  else link.removeAttribute("href");
  const secondary = $("resultSecondary");
  secondary.hidden = !secondaryLabel;
  secondary.textContent = secondaryLabel;
  state.resultSecondary = onSecondary;
}
function renderConnection(status = {}) {
  $("pairBanner").hidden = state.paired;
  if (state.paired) {
    setConnection("Connected", "ok");
  } else {
    setConnection("Not connected", "err");
    const detail = status.lastError || "Add the Gateway URL and pair this browser in settings.";
    $("pairMessage").textContent = detail;
  }
}

function renderPage() {
  const host = hostOf(state.url);
  const avatar = document.querySelector(".page-avatar");
  if (avatar) avatar.textContent = (host || "P").slice(0, 1).toUpperCase();
  $("pageTitle").textContent = state.title || "Current page";
  $("pageTitle").title = state.title || "Current page";
  const displayUrl = state.url ? state.url.replace(/^https?:\/\//i, "") : "URL unavailable";
  $("pageUrl").textContent = displayUrl;
  $("pageUrl").title = state.url || "";

  const hasSelection = state.selection.length > 0;
  $("selectionPreviewWrap").hidden = !hasSelection;
  $("selectionPreview").textContent = hasSelection
    ? `${state.selection.slice(0, 360)}${state.selection.length > 360 ? "…" : ""}`
    : "";
  $("selectionCount").textContent = hasSelection ? `· ${formatCount(state.selection.length)}` : "· none";
  $("includeSelection").disabled = !hasSelection;
  if (!hasSelection) $("includeSelection").checked = false;
  $("selectionOption").classList.toggle("disabled", !hasSelection);
  const selectionIncluded = hasSelection && $("includeSelection").checked;
  $("selectionPreviewWrap").classList.toggle("excluded", hasSelection && !selectionIncluded);
  $("selectionPreviewLabel").textContent = hasSelection ? (selectionIncluded ? "Selection" : "Selection · not included") : "Selection";

  $("includePageText").disabled = state.pageTextLength <= 0 && !state.pageText;
  $("pageTextCount").textContent = state.pageTextLength ? `· ${formatCount(state.pageTextLength)}` : "";
  $("pageTextOption").classList.toggle("disabled", $("includePageText").disabled);
  if ($("includePageText").disabled) $("includePageText").checked = false;

  $("screenshotPreviewWrap").hidden = !state.screenshotDataUrl;
  if (state.screenshotDataUrl) {
    $("screenshotPreview").src = state.screenshotDataUrl;
    $("screenshotMeta").textContent = `Visible tab · ${formatBytes(state.screenshotSize)}`;
  }

  const parts = [];
  if (hasSelection) parts.push(`${formatCount(state.selection.length)} selected`);
  if (state.pageTextLength) parts.push(`${formatCount(state.pageTextLength)} page chars`);
  $("contextSummary").textContent = parts.join(" · ") || "URL and title";
  renderIncludedSummary();
}

function renderIncludedSummary() {
  const parts = [];
  if ($("includeSelection").checked && state.selection.length) parts.push(`selection (${formatCount(state.selection.length)})`);
  if ($("includePageText").checked) {
    const count = state.pageText.length || state.pageTextLength;
    parts.push(count ? `page text (${formatCount(count)})` : "page text");
  }
  if ($("includeScreenshot").checked) {
    parts.push(state.screenshotDataUrl ? `screenshot (${formatBytes(state.screenshotSize)})` : "screenshot");
  }
  parts.push("URL", "page title");
  $("includedSummary").textContent = `Will send: prompt · ${parts.join(" · ")}.`;
}

function renderAgents() {
  const select = $("agentSelect");
  select.textContent = "";
  if (!state.agents.length) {
    const option = document.createElement("option");
    option.value = state.agentId || "";
    option.textContent = state.agentId || "No agents available";
    select.append(option);
  } else {
    for (const agent of state.agents) {
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = `${agent.emoji ? `${agent.emoji} ` : ""}${agent.name}`;
      option.title = agent.id;
      select.append(option);
    }
  }
  const preferred = state.agents.some((a) => a.id === state.agentId) ? state.agentId : (state.agents[0]?.id || state.agentId);
  select.value = preferred;
  state.agentId = preferred || "";
  select.disabled = !state.paired || !state.agents.length;
  updateOptionsLabel();
}

function renderThreads() {
  const existing = $("existingDestination");
  const selected = selectedDestination();
  const hasThreads = state.threads.length > 0;
  existing.disabled = !state.paired || !hasThreads;
  if (!hasThreads && selected === "existing") {
    document.querySelector('input[name="destination"][value="new"]').checked = true;
  }
  $("existingHint").textContent = !state.paired
    ? "Connect first to load recent threads."
    : hasThreads
      ? `Choose from ${state.threads.length} recent thread${state.threads.length === 1 ? "" : "s"}.`
      : "No recent threads under this agent.";

  const select = $("threadSelect");
  select.textContent = "";
  for (const thread of state.threads) {
    const option = document.createElement("option");
    option.value = thread.key;
    option.textContent = `${thread.title.slice(0, 78)}${thread.title.length > 78 ? "…" : ""}`;
    option.title = thread.preview || thread.key;
    select.append(option);
  }
  if (state.activeSessionKey && state.threads.some((t) => t.key === state.activeSessionKey)) {
    select.value = state.activeSessionKey;
  }
  $("threadRow").hidden = selectedDestination() !== "existing";
  renderQueue();
  updateSendState();
}

function updateSendState() {
  const promptOk = $("prompt").value.trim().length > 0;
  const dest = selectedDestination();
  const routeOk = dest === "new" || (dest === "existing" && Boolean($("threadSelect").value));
  const pageOk = /^https?:/i.test(state.url || "");
  const canSend = state.paired && promptOk && routeOk && pageOk && Boolean($("agentSelect").value) && $("selectorError").hidden && !state.sending && !state.stopping;
  $("sendButton").disabled = !canSend;
  const showQueueMode = queueModeActive();
  $("queueModeField").hidden = !showQueueMode;
  if (!showQueueMode) $("queueModeSelect").value = "followup";
  const showStop = Boolean(state.activeRunId) && state.paired && !state.stopping;
  $("stopButton").hidden = !showStop;
  $("stopButton").disabled = !showStop;
  const mode = showQueueMode ? selectedQueueMode() : "followup";
  if (!state.sending) {
    const labels = {
      followup: { label: "Send prompt", title: "Send prompt" },
      steer: { label: "Steer the current run", title: "Steer the current run" },
      interrupt: { label: "Interrupt and send", title: "Interrupt and send" },
    };
    const entry = labels[mode] || labels.followup;
    $("sendButtonLabel").textContent = entry.label;
    $("sendButton").title = entry.title;
  } else {
    $("sendButtonLabel").textContent = "Sending…";
  }
  const hint = $("sendHint");
  if (state.stopping) hint.textContent = "Stopping the current run…";
  else if (state.sending) hint.textContent = mode === "followup" ? "Sending context to OpenClaw…" : `${QUEUE_MODE_LABELS[mode] || "Queue"} in progress…`;
  else if (!state.paired) hint.textContent = "Connect OpenClaw to send.";
  else if (!pageOk) hint.textContent = "Open a normal web page first.";
  else if (!promptOk) hint.textContent = showQueueMode ? `Write a prompt to ${mode} the current run.` : "Write a prompt or choose a suggestion.";
  else if (!routeOk) hint.textContent = "Choose a thread to continue.";
  else if (!$("selectorError").hidden) hint.textContent = "Fix the session settings first.";
  else if (showQueueMode && mode === "interrupt") hint.textContent = "Stops the current run and starts this prompt.";
  else if (showQueueMode && mode === "steer") hint.textContent = "The agent sees this before its next reply.";
  else if (showQueueMode) hint.textContent = "Will run after the current turn.";
  else if (dest === "existing") hint.textContent = "Adds to the selected thread.";
  else hint.textContent = "Creates a new thread under the selected agent.";
}

function renderDevice() {
  const el = $("deviceLine");
  if (!el) return;
  const summary = deviceSummaryText(state.device || {});
  el.textContent = summary ? `Device: ${summary}` : "Device: not configured";
}

async function refreshStatus() {
  try {
    const status = await msg("status");
    const configResult = await msg("config:get");
    state.paired = Boolean(status?.paired);
    state.config = configResult?.config || {};
    state.device = status?.device || resolveDeviceIdentity({ config: state.config, environment: status?.environment });
    state.scopes = Array.isArray(status?.scopes) ? status.scopes : (Array.isArray(state.config.scopes) ? state.config.scopes : []);
    state.agentId = state.config.agentId || status?.agentId || "";
    renderConnection(status || {});
    renderDevice();
  } catch (err) {
    state.paired = false;
    state.scopes = [];
    setConnection("Connection check failed", "err");
    renderConnection({ lastError: String(err?.message || err) });
  }
}

async function loadAgents() {
  if (!state.paired) {
    state.agents = state.agentId ? [{ id: state.agentId, name: state.agentId, emoji: "" }] : [];
    $("routingError").textContent = "";
    renderAgents();
    return;
  }
  const result = await msg("agents:list");
  if (result?.ok) {
    state.agents = result.agents || [];
    if (!state.agents.some((a) => a.id === state.agentId)) state.agentId = result.defaultId || state.agents[0]?.id || state.agentId;
    $("routingError").textContent = "";
  } else {
    state.agents = state.agentId ? [{ id: state.agentId, name: state.agentId, emoji: "" }] : [];
    $("routingError").textContent = result?.error ? `Agent list unavailable · ${result.error}` : "Agent list unavailable";
  }
  renderAgents();
}

async function refreshThreads() {
  if (!state.paired) {
    state.threads = [];
    $("threadError").hidden = true;
    renderThreads();
    return;
  }
  const previous = state.threads;
  const agentId = $("agentSelect").value || state.agentId;
  const result = await msg("sessions:list", { agentId, limit: 15 });
  if (result?.ok) {
    state.threads = result.sessions || [];
    if (state.activeSessionKey && !state.threads.some((t) => t.key === state.activeSessionKey)) {
      const known = previous.find((t) => t.key === state.activeSessionKey);
      if (known) state.threads.unshift(known);
    }
    $("threadError").hidden = true;
  } else {
    if (!state.threads.length) state.threads = [];
    $("threadError").textContent = result?.error ? `Could not load threads: ${result.error}` : "Could not load threads.";
    $("threadError").hidden = !$("threadError").textContent;
  }
  renderThreads();
}

async function loadModels() {
  if (!state.paired) {
    state.models = [];
    renderSelectors();
    return;
  }
  try {
    const agentId = $("agentSelect").value || state.agentId;
    const result = await msg("models:list", { agentId });
    state.models = result?.ok ? (result.models || []) : [];
  } catch {
    state.models = [];
  }
  renderSelectors();
}
function setSelectOptions(select, entries, { placeholder = "" } = {}) {
  select.textContent = "";
  if (placeholder) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = placeholder;
    select.append(option);
  }
  for (const entry of entries) {
    const option = document.createElement("option");
    option.value = entry.value;
    option.textContent = entry.label;
    if (entry.disabled) option.disabled = true;
    if (entry.title) option.title = entry.title;
    select.append(option);
  }
}

function updatePermissionHint() {
  const value = $("permissionSelect").value;
  $("permissionHint").textContent = PERMISSION_HINTS[value] || "Uses the agent default permission.";
}

function renderSelectors({ fromConfig = false } = {}) {
  const modelSelect = $("modelSelect");
  const effortSelect = $("effortSelect");
  const permissionSelect = $("permissionSelect");
  const savedModel = state.config.model || "";
  const savedEffort = state.config.thinkingLevel || "";
  const savedPermission = state.config.permissionMode || "";
  const currentModel = fromConfig ? savedModel : (modelSelect.value || savedModel);
  const currentEffort = fromConfig ? savedEffort : (effortSelect.value || savedEffort);
  const currentPermission = fromConfig ? savedPermission : (permissionSelect.value || savedPermission);

  const models = (state.models || []).map((row) => ({
    value: row.id,
    label: row.name && row.name !== row.id ? `${row.name} · ${row.id}` : row.id,
    title: row.id,
  }));
  if (currentModel && !models.some((m) => m.value === currentModel)) {
    models.unshift({ value: currentModel, label: currentModel, title: currentModel });
  }
  setSelectOptions(modelSelect, models, { placeholder: "Agent default" });

  setSelectOptions(
    effortSelect,
    EFFORT_LEVELS.map((level) => ({ value: level, label: EFFORT_LABELS[level] || level, title: level })),
    { placeholder: "Agent default" },
  );

  const canAdmin = Array.isArray(state.scopes) && state.scopes.includes("operator.admin");
  const permissionEntries = PERMISSION_MODES.map((mode) => {
    const locked = mode === "full" && !canAdmin;
    return {
      value: mode,
      label: locked ? `${PERMISSION_LABELS[mode] || mode} (needs admin)` : (PERMISSION_LABELS[mode] || mode),
      disabled: locked,
      title: locked ? "Needs the operator.admin scope." : (PERMISSION_HINTS[mode] || ""),
    };
  });
  setSelectOptions(permissionSelect, permissionEntries, { placeholder: "Agent default" });

  modelSelect.value = currentModel && models.some((m) => m.value === currentModel) ? currentModel : "";
  effortSelect.value = currentEffort && EFFORT_LEVELS.includes(currentEffort) ? currentEffort : "";
  const permissionAllowed = currentPermission && PERMISSION_MODES.includes(currentPermission) && !(currentPermission === "full" && !canAdmin);
  permissionSelect.value = permissionAllowed ? currentPermission : "";

  modelSelect.disabled = !state.paired;
  effortSelect.disabled = !state.paired;
  permissionSelect.disabled = !state.paired;
  updatePermissionHint();
}

function showSelectorError(text = "") {
  const el = $("selectorError");
  el.textContent = text;
  el.hidden = !text;
  if (text) setOptionsOpen(true);
  updateSendState();
}

function clearSelectorError() {
  showSelectorError("");
}

function readSelectors() {
  return {
    model: $("modelSelect").value || "",
    thinkingLevel: $("effortSelect").value || "",
    permissionMode: $("permissionSelect").value || "",
  };
}

async function saveSelectors() {
  const selectors = readSelectors();
  const checked = validateSelectors({ ...selectors, scopes: state.scopes });
  if (!checked.ok) {
    showSelectorError(checked.error || "These settings are not valid.");
    renderSelectors({ fromConfig: true });
    return;
  }
  clearSelectorError();
  try {
    const result = await msg("config:set", { patch: selectors });
    if (result?.config) state.config = result.config;
  } catch (err) {
    showSelectorError(String(err?.message || err));
  }
  renderSelectors();
}
async function loadPageContext() {
  let tab = null;
  try {
    const fixedTabId = Number(new URLSearchParams(location.search).get("tabId"));
    tab = fixedTabId ? await ext.tabs.get(fixedTabId) : (await ext.tabs.query({ active: true, currentWindow: true }))[0];
  } catch {
    /* ignore */
  }
  state.tabId = tab?.id ?? null;
  let pending = null;
  if (state.tabId) {
    try {
      const consumed = await msg("context:consume", { tabId: state.tabId });
      pending = consumed?.context || null;
    } catch {
      /* ignore */
    }
  }
  state.url = pending?.url || tab?.url || "";
  state.title = pending?.title || tab?.title || "";
  state.selection = pending?.selectionText || "";
  state.pageText = "";
  state.pageTextLength = 0;
  state.screenshotDataUrl = "";
  state.screenshotSize = 0;
  if (pending?.includePageText) $("includePageText").checked = true;

  if (state.tabId) {
    try {
      const inspected = await msg("page:inspect", { tabId: state.tabId });
      if (inspected?.ok) {
        state.url = inspected.url || state.url;
        state.title = inspected.title || state.title;
        if ((inspected.selection || "").length > state.selection.length) state.selection = inspected.selection || "";
        state.pageTextLength = inspected.pageTextLength || 0;
      } else {
        showContextError(inspected?.error || "This page cannot be read. Open a normal web page.");
      }
    } catch (err) {
      showContextError(String(err?.message || err));
    }
  }
  if (!/^https?:/i.test(state.url || "")) {
    showContextError("This page cannot be captured. Open a normal http(s) page.");
  }
  renderPage();
  updateSendState();
}

async function ensurePageText() {
  if (!$("includePageText").checked) {
    state.pageText = "";
    renderPage();
    return;
  }
  if (!state.tabId) return;
  $("includePageText").disabled = true;
  try {
    const result = await msg("page:text", { tabId: state.tabId });
    if (!result?.ok) throw new Error(result?.error || "Could not read page text.");
    state.pageText = result.text || "";
    state.pageTextLength = result.length || state.pageText.length;
    showContextError("");
  } catch (err) {
    $("includePageText").checked = false;
    state.pageText = "";
    showContextError(String(err?.message || err));
  } finally {
    $("includePageText").disabled = state.pageTextLength <= 0 && !state.pageText;
    renderPage();
    updateSendState();
  }
}

async function ensureScreenshot() {
  if (!$("includeScreenshot").checked) {
    state.screenshotDataUrl = "";
    state.screenshotSize = 0;
    renderPage();
    return;
  }
  if (!state.tabId) return;
  $("includeScreenshot").disabled = true;
  try {
    const result = await msg("screenshot", { tabId: state.tabId });
    if (!result?.ok) throw new Error(result?.error || "Could not capture the visible tab.");
    state.screenshotDataUrl = result.dataUrl;
    state.screenshotSize = result.sizeBytes || 0;
    showContextError("");
  } catch (err) {
    $("includeScreenshot").checked = false;
    state.screenshotDataUrl = "";
    showContextError(String(err?.message || err));
  } finally {
    $("includeScreenshot").disabled = false;
    renderPage();
    updateSendState();
  }
}

async function refreshContext() {
  if (state.sending) return;
  hideResult();
  showContextError("");
  const keepPageText = $("includePageText").checked;
  const keepScreenshot = $("includeScreenshot").checked;
  state.pageText = "";
  state.pageTextLength = 0;
  state.screenshotDataUrl = "";
  state.screenshotSize = 0;
  await loadPageContext();
  if (keepPageText) {
    $("includePageText").checked = true;
    await ensurePageText();
  }
  if (keepScreenshot) {
    $("includeScreenshot").checked = true;
    await ensureScreenshot();
  }
  renderPage();
  updateSendState();
}

async function applyContextUpdate(context) {
  state.url = context.url || state.url;
  state.title = context.title || state.title;
  state.selection = String(context.selectionText || "");
  if (context.includePageText) $("includePageText").checked = true;
  state.pageText = "";
  state.screenshotDataUrl = "";
  state.screenshotSize = 0;
  hideResult();
  showContextError("");
  renderPage();
  updateSendState();
  if ($("includePageText").checked) await ensurePageText();
}

async function pollSelection() {
  if (selectionPollBusy || state.sending || !state.tabId || document.visibilityState === "hidden") return;
  selectionPollBusy = true;
  try {
    const result = await msg("selection:get", { tabId: state.tabId });
    if (!result?.ok || typeof result.selection !== "string" || result.selection === state.selection) return;
    const hadSelection = state.selection.length > 0;
    state.selection = result.selection;
    if (!hadSelection && result.selection) $("includeSelection").checked = true;
    renderPage();
    updateSendState();
  } catch {
    /* ignore transient tab access failures */
  } finally {
    selectionPollBusy = false;
  }
}

async function selectThread(key) {
  if (state.sending) return;
  const value = String(key || "");
  if (!value) {
    clearConversation();
    hideResult();
    updateSendState();
    return;
  }
  if (value === state.activeSessionKey && state.turns.length > 0) return;
  clearConversation();
  const token = ++state.historyToken;
  state.activeSessionKey = value;
  const agentName = selectedAgentName();
  showResponse(agentName);
  $("responseText").hidden = false;
  $("responseText").textContent = "Loading conversation…";
  try {
    const result = await msg("session:history", {
      sessionKey: value,
      agentId: $("agentSelect").value || state.agentId,
      limit: 50,
    });
    if (token !== state.historyToken || state.activeSessionKey !== value) return;
    if (!result?.ok) {
      const detail = result?.error || "The Gateway did not return the conversation.";
      $("responseStatus").textContent = "Error";
      $("responseText").textContent = detail;
      showResult("error", { title: "Could not load the conversation", detail });
      updateSendState();
      return;
    }
    const rows = Array.isArray(result.turns) ? result.turns : [];
    state.turns = rows.map((row) => ({
      id: nextTurnId(),
      role: row.role === "user" ? "user" : "assistant",
      label: row.role === "user" ? "You" : agentName,
      text: row.text || "",
      status: "done",
      note: "",
    }));
    state.sessionId = result.sessionId || null;
    state.activeRunId = result.inFlight?.runId || null;
    state.ignoredRunIds = new Set();
    state.finalSignatures = new Set();
    state.finishedRunIds = new Set();
    state.lastAgentLabel = agentName;
    const pendingInputs = result.pendingInputs || {};
    state.pendingInputs = Array.isArray(pendingInputs.items) ? pendingInputs.items : [];
    state.queuedCount = Number.isFinite(Number(pendingInputs.queuedCount))
      ? Number(pendingInputs.queuedCount)
      : state.pendingInputs.filter((i) => i.queued).length;
    state.queueNotes = {};
    const baseline = state.turns.filter((t) => t.role === "assistant").length;
    const inFlight = Boolean(result.inFlight);
    if (inFlight) {
      const inFlightText = typeof result.inFlight?.text === "string" ? result.inFlight.text : "";
      const pendingTurn = {
        id: nextTurnId(),
        role: "assistant",
        label: agentName,
        text: inFlightText,
        status: "pending",
        phase: "",
        startedAt: Date.now(),
        note: "",
      };
      state.turns.push(pendingTurn);
      state.activeAssistantTurnId = pendingTurn.id;
      state.streamRunId = result.inFlight?.runId || null;
      state.streamText = inFlightText;
    }
    renderConversation();
    renderQueue();
    $("responseStatus").textContent = inFlight ? "Working…" : state.turns.length ? "Complete" : "Waiting…";
    if (!state.turns.length) $("responseText").textContent = "No messages yet. Send a prompt to start this conversation.";
    const sub = await msg("session:subscribe", {
      sessionKey: value,
      agentId: $("agentSelect").value || state.agentId,
    });
    if (token !== state.historyToken || state.activeSessionKey !== value) return;
    if (sub?.ok && sub.subscribed !== false) {
      state.subscribedKey = value;
    } else if (inFlight) {
      startHistoryPoll(value, baseline);
    }
  } catch (err) {
    if (token !== state.historyToken || state.activeSessionKey !== value) return;
    const detail = String(err?.message || err);
    $("responseStatus").textContent = "Error";
    $("responseText").textContent = detail;
    showResult("error", { title: "Could not load the conversation", detail });
  }
  updateSendState();
}

function startHistoryPoll(sessionKey, baseline) {
  stopHistoryPoll();
  let ticks = 0;
  const agentId = $("agentSelect").value || state.agentId;
  state.historyPoll = setInterval(async () => {
    ticks += 1;
    if (state.activeSessionKey !== sessionKey || ticks > 60) {
      stopHistoryPoll();
      return;
    }
    try {
      const result = await msg("session:history", { sessionKey, agentId, limit: 50 });
      if (state.activeSessionKey !== sessionKey) return;
      if (!result?.ok) return;
      const rows = (Array.isArray(result.turns) ? result.turns : []).filter((r) => r.role !== "user");
      if (rows.length > baseline) {
        const last = rows[rows.length - 1];
        const turn = activeAssistantTurn();
        if (turn) {
          turn.text = last.text || "";
          turn.status = "done";
          turn.phase = "";
          turn.note = "";
          updateTurnNode(turn);
        }
        if (state.activeRunId) state.finishedRunIds.add(state.activeRunId);
        state.activeAssistantTurnId = null;
        state.activeRunId = null;
        state.streamRunId = null;
        state.streamText = "";
        $("responseStatus").textContent = "Complete";
        stopHistoryPoll();
        schedulePendingRefresh(250);
      }
    } catch {
      /* ignore transient poll failures */
    }
  }, 3000);
}
async function submit() {
  if (state.sending || state.stopping) return;
  hideResult();
  if (!state.paired) {
    showResult("error", { title: "OpenClaw is not connected", detail: "Open setup and pair this browser first." });
    $("openSetup").focus();
    return;
  }
  const prompt = $("prompt").value.trim();
  if (!prompt) {
    showResult("error", { title: "Add a prompt", detail: "Write what OpenClaw should do with this page or selection." });
    $("prompt").focus();
    return;
  }
  const destination = selectedDestination();
  const agentId = $("agentSelect").value;
  const sessionKey = destination === "existing" ? $("threadSelect").value : "";
  if (destination === "existing" && !sessionKey) {
    showResult("error", { title: "Choose a thread", detail: "Select which existing thread should receive this context." });
    setOptionsOpen(true);
    $("threadSelect").focus();
    return;
  }
  const checked = validateSelectors({ ...readSelectors(), scopes: state.scopes });
  if (!checked.ok) {
    showSelectorError(checked.error || "These settings are not valid.");
    showResult("error", { title: "Check the session settings", detail: checked.error || "These settings are not valid." });
    return;
  }
  const selectors = checked.value;
  if ($("includePageText").checked && !state.pageText) await ensurePageText();
  if ($("includeScreenshot").checked && !state.screenshotDataUrl) await ensureScreenshot();
  if (!/^https?:/i.test(state.url || "")) {
    showResult("error", { title: "Page unavailable", detail: "Open a normal web page before sending." });
    return;
  }

  const agentName = selectedAgentName();
  const viewing = destination === "existing" && Boolean(sessionKey) && state.activeSessionKey === sessionKey;
  const running = viewing && Boolean(state.activeRunId);
  const mode = running ? selectedQueueMode() : "followup";
  if (!viewing) clearConversation();
  if (destination === "existing") state.activeSessionKey = sessionKey;
  stopHistoryPoll();
  state.historyToken += 1;
  if (!running) {
    state.streamText = "";
    state.streamRunId = null;
    state.pendingEvents = [];
    state.activeRunId = null;
  }
  const previousAssistantTurnId = running ? state.activeAssistantTurnId : null;
  if (running && mode === "interrupt") state.interruptingTurnId = state.activeRunId;
  const userTurnId = nextTurnId();
  const userNote = running ? (mode === "steer" ? "Steered" : mode === "interrupt" ? "Interrupting…" : "Queued") : "";
  state.turns.push({ id: userTurnId, role: "user", label: "You", text: prompt, status: "done", note: userNote });
  if (!running) {
    const pendingTurn = { id: nextTurnId(), role: "assistant", label: agentName, text: "", status: "pending", phase: "", startedAt: Date.now(), note: "" };
    state.turns.push(pendingTurn);
    state.activeAssistantTurnId = pendingTurn.id;
  }
  state.lastAgentLabel = agentName;
  showResponse(agentName);
  if (running) $("responseStatus").textContent = "Working…";
  state.sending = true;
  setSendingUi(true);
  updateSendState();
  try {
    const result = await msg("send", {
      prompt,
      agentId,
      destination,
      sessionKey,
      model: selectors.model || "",
      thinkingLevel: selectors.thinkingLevel || "",
      permissionMode: selectors.permissionMode || "",
      tabId: state.tabId,
      includeSelection: $("includeSelection").checked,
      includePageText: $("includePageText").checked,
      includeScreenshot: $("includeScreenshot").checked,
      screenshotDataUrl: $("includeScreenshot").checked ? state.screenshotDataUrl : "",
      queueMode: mode,
      ...(destination === "existing" && state.sessionId ? { sessionId: state.sessionId } : {}),
    });
    if (result?.ok) {
      const key = result.sessionKey;
      state.activeSessionKey = key;
      state.subscribedKey = result.subscribed === false ? null : key;
      if (result.sessionId) state.sessionId = result.sessionId;
      if (running && mode === "followup") {
        schedulePendingRefresh(250);
        if (result.runId && !state.activeAssistantTurnId && !state.finishedRunIds.has(result.runId)) {
          state.activeRunId = result.runId;
          startPendingAssistantTurn(result.runId);
        }
      } else if (running && mode === "steer") {
        if (result.runId && result.runId !== state.activeRunId) state.ignoredRunIds.add(result.runId);
      } else if (running && mode === "interrupt") {
        const previousRunId = state.interruptingTurnId;
        if (previousRunId) state.ignoredRunIds.add(previousRunId);
        let oldTurn = previousAssistantTurnId ? state.turns.find((t) => t.id === previousAssistantTurnId) : null;
        if (!oldTurn) {
          for (let i = state.turns.length - 1; i >= 0; i -= 1) {
            const candidate = state.turns[i];
            if (candidate.id === userTurnId) break;
            if (candidate.role === "assistant") { oldTurn = candidate; break; }
          }
        }
        if (oldTurn) {
          if (!oldTurn.text || oldTurn.text === "Stopped.") oldTurn.text = "Interrupted.";
          oldTurn.status = "done";
          oldTurn.phase = "";
          oldTurn.note = "Interrupted";
          updateTurnNode(oldTurn);
        }
        if (oldTurn && state.activeAssistantTurnId === oldTurn.id) state.activeAssistantTurnId = null;
        const userTurn = state.turns.find((t) => t.id === userTurnId);
        if (userTurn) {
          userTurn.note = "";
          updateTurnNode(userTurn);
        }
        const newRunId = result.runId && result.runId !== previousRunId ? result.runId : "";
        const adopted = Boolean(state.streamRunId && state.streamRunId !== previousRunId);
        const newAlreadyFinished = Boolean(newRunId && (state.finishedRunIds.has(newRunId) || state.ignoredRunIds.has(newRunId)));
        if (!adopted && !newAlreadyFinished) {
          state.streamRunId = newRunId || null;
          state.activeRunId = newRunId || null;
          state.streamText = "";
          state.pendingEvents = [];
          if (newRunId) startPendingAssistantTurn(newRunId);
          replayPendingEvents(key, newRunId);
        } else if (!adopted && newAlreadyFinished) {
          state.activeRunId = null;
        }
        $("responseStatus").textContent = newAlreadyFinished ? "Complete" : (newRunId || adopted ? "Working…" : "Stopped");
      } else {
        const alreadyFinished = Boolean(result.runId && (state.ignoredRunIds.has(result.runId) || state.finishedRunIds.has(result.runId)));
        if (!alreadyFinished) {
          state.activeRunId = result.runId || null;
          replayPendingEvents(key, result.runId);
          if (/^Starting\b/.test($("responseStatus").textContent) || $("responseStatus").textContent === "Waiting…") {
            $("responseStatus").textContent = "Working…";
          }
        }
      }
      $("prompt").value = "";
      autoGrowPrompt();
      if (result.threadCreated) {
        if (!state.threads.some((t) => t.key === key)) {
          state.threads.unshift({ key, title: prompt.slice(0, 80), preview: "", updatedAt: Date.now(), agentId });
        }
        $("existingDestination").disabled = false;
        document.querySelector('input[name="destination"][value="existing"]').checked = true;
        $("threadRow").hidden = false;
        renderThreads();
        $("threadSelect").value = key;
      }
      if (result.subscribed === false) {
        const baseline = state.turns.filter((t) => t.role === "assistant" && t.id !== state.activeAssistantTurnId).length;
        startHistoryPoll(key, baseline);
      }
      const attachmentText = result.attachmentCount ? ` · ${result.attachmentCount} attachment${result.attachmentCount === 1 ? "" : "s"}` : "";
      let detail;
      if (running && mode === "followup") detail = `Queued under ${agentName}. It runs after the current turn${attachmentText}.`;
      else if (running && mode === "steer") detail = `Steered the run in progress under ${agentName}${attachmentText}.`;
      else if (running && mode === "interrupt") detail = `Interrupted the previous run and started the new message under ${agentName}${attachmentText}.`;
      else if (result.threadCreated) detail = `New thread created under ${agentName}${attachmentText}.`;
      else detail = `Message added to the selected thread under ${agentName}${attachmentText}.`;
      showResult("success", {
        title: `Sent to ${agentName}`,
        detail,
        openUrl: result.openUrl || "",
        secondaryLabel: "Ask another",
        onSecondary: () => {
          hideResult();
          $("prompt").value = "";
          autoGrowPrompt();
          $("prompt").focus();
          updateSendState();
        },
      });
      refreshThreads();
    } else if (running) {
      removeTurn(userTurnId);
      const detail = result?.error || "OpenClaw did not accept the request.";
      showResult("error", { title: "Could not send", detail });
      if (result?.needsPairing) {
        await refreshStatus();
        renderConnection({ lastError: result.error });
        renderSelectors();
      }
    } else if (result?.threadCreated) {
      const threadKey = result.sessionKey;
      state.activeSessionKey = threadKey;
      markAssistantTurnError(result.error || "The thread exists, but its first message failed.");
      if (!state.threads.some((t) => t.key === threadKey)) {
        state.threads.unshift({ key: threadKey, title: prompt.slice(0, 80), preview: "", updatedAt: Date.now(), agentId });
      }
      showResult("warning", {
        title: "Thread created — message did not start",
        detail: result.error || "The thread exists, but its first message failed.",
        openUrl: result.openUrl || "",
        secondaryLabel: "Use thread",
        onSecondary: () => {
          $("existingDestination").disabled = false;
          document.querySelector('input[name="destination"][value="existing"]').checked = true;
          $("threadRow").hidden = false;
          renderThreads();
          $("threadSelect").value = threadKey;
          hideResult();
          $("prompt").focus();
          updateSendState();
        },
      });
    } else {
      markAssistantTurnError(result?.error || "OpenClaw did not accept the request.");
      showResult("error", {
        title: "Could not send",
        detail: result?.error || "OpenClaw did not accept the request.",
      });
      if (result?.needsPairing) {
        await refreshStatus();
        renderConnection({ lastError: result.error });
        renderSelectors();
      }
    }
  } catch (err) {
    if (running) removeTurn(userTurnId);
    else markAssistantTurnError(String(err?.message || err));
    showResult("error", { title: "Could not send", detail: String(err?.message || err) });
  } finally {
    state.interruptingTurnId = null;
    state.sending = false;
    setSendingUi(false);
    updateSendState();
    if (running) {
      refreshPending().catch(() => {});
      schedulePendingRefresh(300);
    }
  }
}
function bindEvents() {
  ext.runtime.onMessage.addListener((message) => {
    if (message?.type === "gateway:event") handleGatewayEvent(message);
    if (message?.type === "context:updated" && message.context && (!message.tabId || message.tabId === state.tabId)) {
      applyContextUpdate(message.context).catch(() => {});
    }
  });
  document.addEventListener("keydown", (event) => {
    const command = panelZoomCommand(event);
    if (!command) return;
    event.preventDefault();
    event.stopPropagation();
    applyPanelZoom(command === "reset" ? DEFAULT_PANEL_ZOOM : stepPanelZoom(panelZoom, command));
  });
  $("zoomReset").addEventListener("click", () => applyPanelZoom(DEFAULT_PANEL_ZOOM));
  window.addEventListener("focus", () => { pollSelection(); });
  $("openSettings").addEventListener("click", () => ext.runtime.openOptionsPage());
  $("openSetup").addEventListener("click", () => ext.runtime.openOptionsPage());
  $("retryConnect").addEventListener("click", async () => {
    setConnection("Checking connection…");
    await refreshStatus();
    renderSelectors();
    if (state.paired) {
      await loadAgents();
      await refreshThreads();
      await loadModels();
    }
    updateSendState();
  });
  $("refreshContext").addEventListener("click", refreshContext);
  $("sendButton").addEventListener("click", submit);
  $("stopButton").addEventListener("click", () => { stopActiveRun().catch(() => {}); });
  $("queueModeSelect").addEventListener("change", () => {
    hideResult();
    updateSendState();
  });
  $("threadScroll").addEventListener("scroll", updateJumpLatest, { passive: true });
  $("jumpLatest").addEventListener("click", () => {
    const scroller = $("threadScroll");
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
  $("optionsToggle").addEventListener("click", () => setOptionsOpen($("optionsPanel").hidden));
  $("prompt").addEventListener("input", () => {
    if (state.resultSecondary) hideResult();
    autoGrowPrompt();
    updateSendState();
  });
  $("prompt").addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
  for (const chip of document.querySelectorAll(".quick-chip")) {
    chip.addEventListener("click", () => {
      $("prompt").value = chip.dataset.prompt || "";
      hideResult();
      autoGrowPrompt();
      $("prompt").focus();
      $("prompt").setSelectionRange($("prompt").value.length, $("prompt").value.length);
      updateSendState();
    });
  }
  $("includeSelection").addEventListener("change", () => {
    hideResult();
    showContextError("");
    renderPage();
    updateSendState();
  });
  $("includePageText").addEventListener("change", async () => {
    hideResult();
    await ensurePageText();
  });
  $("includeScreenshot").addEventListener("change", async () => {
    hideResult();
    await ensureScreenshot();
  });
  $("modelSelect").addEventListener("change", () => { saveSelectors(); });
  $("effortSelect").addEventListener("change", () => { saveSelectors(); });
  $("permissionSelect").addEventListener("change", () => {
    updatePermissionHint();
    saveSelectors();
  });
  $("newConversation").addEventListener("click", () => {
    clearConversation();
    document.querySelector('input[name="destination"][value="new"]').checked = true;
    $("threadRow").hidden = true;
    hideResult();
    $("prompt").focus();
    updateSendState();
  });
  $("agentSelect").addEventListener("change", async () => {
    state.agentId = $("agentSelect").value;
    updateOptionsLabel();
    hideResult();
    clearConversation();
    state.models = [];
    renderSelectors();
    try {
      const result = await msg("config:set", { patch: { agentId: state.agentId } });
      if (result?.config) state.config = result.config;
    } catch {
      /* ignore preference persistence failure */
    }
    await refreshThreads();
    await loadModels();
  });
  for (const radio of document.querySelectorAll('input[name="destination"]')) {
    radio.addEventListener("change", () => {
      $("threadRow").hidden = selectedDestination() !== "existing";
      hideResult();
      if (selectedDestination() === "new") {
        clearConversation();
      } else {
        selectThread($("threadSelect").value).catch(() => {});
      }
      updateSendState();
    });
  }
  $("threadSelect").addEventListener("change", () => {
    hideResult();
    selectThread($("threadSelect").value).catch(() => {});
    updateSendState();
  });
  $("resultSecondary").addEventListener("click", () => state.resultSecondary?.());
}

async function init() {
  await initPanelZoom();
  bindEvents();
  await refreshStatus();
  renderSelectors();
  await loadPageContext();
  await loadAgents();
  await loadModels();
  await refreshThreads();
  updateOptionsLabel();
  autoGrowPrompt();
  updateSendState();
  updateJumpLatest();
  setInterval(pollSelection, 650);
}

init();
