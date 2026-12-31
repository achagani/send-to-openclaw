import { GatewayScopeUpgrade } from "@openclaw/gateway-client/scope-upgrade";

// Coordinates the options page's request/check flow. The shared client helper
// owns rotated-token persistence for the normal path; wait() also covers a
// service-worker restart, where the in-memory operation no longer exists.
export class ScopeUpgradeService {
  constructor({ tokenStore, reconnect, onApproved }) {
    this.tokenStore = tokenStore;
    this.reconnect = reconnect;
    this.onApproved = onApproved;
    this.active = null;
  }

  async request({ client, binding, scopes }) {
    if (this.active) {
      const requestId = await this.active.pending;
      return { requestId, scopes: this.active.scopes };
    }
    const requested = [...scopes];
    let markPending;
    const pending = new Promise((resolve) => { markPending = resolve; });
    const runner = new GatewayScopeUpgrade({
      request: (method, params, options) => client.request(method, params, options),
      tokenStore: this.tokenStore,
      reconnect: this.reconnect,
    });
    const active = { requestId: "", pending, scopes: requested, promise: null };
    active.promise = runner.requestScopeUpgrade({
      binding,
      scopes: requested,
      onPending: (requestId) => { active.requestId = requestId; markPending(requestId); },
    });
    active.promise.catch(() => {});
    this.active = active;
    const requestId = await pending;
    return { requestId, scopes: requested };
  }

  async wait({ client, binding, requestId }) {
    const active = this.active;
    if (active?.requestId === requestId) {
      try {
        const result = await active.promise;
        if (result.status === "approved") await this.onApproved?.(result.scopes);
        return result;
      } finally {
        if (this.active === active) this.active = null;
      }
    }
    const result = await client.request("device.scopes.waitUpgrade", { requestId }, { timeoutMs: null });
    if (String(result?.status || "") !== "approved") return { status: String(result?.status || ""), requestId, scopes: [] };
    const token = String(result?.deviceToken || "").trim();
    const scopes = Array.isArray(result?.scopes) ? result.scopes.map(String).filter(Boolean) : [];
    if (!token || !scopes.length) throw new Error("The approved scope upgrade did not return rotated credentials.");
    await this.tokenStore.store({ ...binding, token, scopes });
    await this.onApproved?.(scopes);
    this.reconnect();
    return { status: "approved", requestId, scopes };
  }
}
