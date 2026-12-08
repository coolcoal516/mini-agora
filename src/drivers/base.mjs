/**
 * Unified AgentDriver interface.
 * Phase 2 drivers (e.g. MiniMax API, DeepSeek API, Windows Computer Use)
 * only need to extend this base class and register in drivers/registry.mjs.
 */
export class AgentDriver {
  constructor({ id, label, kind = "cli" }) {
    this.id = id;
    this.label = label;
    this.kind = kind;
  }

  /**
   * Check whether the driver binary/credentials are ready.
   * @returns {Promise<{ ok: boolean, installed: boolean, version?: string, login_status?: string, binary?: string, message?: string, install_command?: string, available_models?: string[] }>}
   */
  async checkHealth() {
    return { ok: false, installed: false, message: "Not implemented" };
  }

  /**
   * Execute one turn for this agent.
   * @param {object} ctx
   * @param {string} ctx.prompt
   * @param {string} [ctx.sessionId]
   * @param {string} [ctx.cwd]
   * @param {string} [ctx.model]
   * @param {string} [ctx.effort]
   * @param {string} [ctx.permissionMode]
   * @param {string[]} [ctx.images]
   * @param {number} [ctx.timeoutMs]
   * @param {AbortSignal} [ctx.signal]
   * @param {(event: object) => void} [ctx.onEvent]
   */
  async runTurn(_ctx) {
    throw new Error(`Driver ${this.id} must implement runTurn()`);
  }

  /**
   * Build a terminal command string for manual takeover.
   * @param {string} sessionId
   * @returns {string}
   */
  getResumeCommand(_sessionId) {
    return "";
  }
}
