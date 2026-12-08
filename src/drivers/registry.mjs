import { CodexLocalDriver } from "./codex-local.mjs";
import { AgyLocalDriver } from "./agy-local.mjs";

export function createDriverRegistry(customDrivers = null) {
  const drivers = new Map();

  if (customDrivers) {
    for (const d of customDrivers) {
      drivers.set(d.id, d);
    }
  } else {
    const defaults = [new CodexLocalDriver(), new AgyLocalDriver()];
    for (const d of defaults) {
      drivers.set(d.id, d);
    }
  }

  return {
    register(driver) {
      drivers.set(driver.id, driver);
    },
    get(id) {
      return drivers.get(id) || null;
    },
    list() {
      return Array.from(drivers.values()).map((d) => ({
        id: d.id,
        label: d.label,
        kind: d.kind,
      }));
    },
    async checkAllHealth() {
      const results = {};
      for (const [id, driver] of drivers.entries()) {
        try {
          results[id] = await driver.checkHealth();
        } catch (err) {
          results[id] = { ok: false, installed: false, message: err.message };
        }
      }
      return results;
    },
  };
}
