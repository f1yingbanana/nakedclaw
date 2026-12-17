import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreparedModelRuntimeCatalogAccessParams } from "./prepared-model-runtime.catalog-contract.js";

const catalogs = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("./plugin-model-catalog-execution.js", () => ({
  loadPersistedPluginModelCatalogs: async (agentDir: string) => catalogs.get(agentDir) ?? [],
}));
vi.mock("./auth-profiles/runtime-snapshots.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/runtime-snapshots.js")>()),
  getRuntimeAuthProfileStoreSnapshotRevision: () => 1,
}));

const { sharedDiscoveryKey } = await import("./prepared-model-runtime.shared-discovery.js");

const dirs: string[] = [];
const agent = (modelsJson?: string) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "naked-shared-key-"));
  dirs.push(agentDir);
  if (modelsJson !== undefined) {
    fs.writeFileSync(path.join(agentDir, "models.json"), modelsJson);
  }
  return {
    agentDir,
    params: {
      agentFacts: { input: { agentDir }, env: {} },
      pluginGeneration: {},
    } as unknown as PreparedModelRuntimeCatalogAccessParams,
  };
};
const keyOf = (params: PreparedModelRuntimeCatalogAccessParams) =>
  sharedDiscoveryKey("scope", params, undefined, false);

afterEach(() => {
  catalogs.clear();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("shared discovery key", () => {
  it("is the same for agents whose folders hold the same catalogs", async () => {
    const a = agent('{"providers":{}}');
    const b = agent('{"providers":{}}');
    expect(await keyOf(a.params)).toBe(await keyOf(b.params));
  });

  it("keeps apart an agent whose models.json adds a provider", async () => {
    const a = agent('{"providers":{}}');
    const b = agent('{"providers":{"local":{"baseUrl":"http://127.0.0.1:1234"}}}');
    expect(await keyOf(a.params)).not.toBe(await keyOf(b.params));
  });

  it("keeps apart an agent with a plugin catalog saved for it alone", async () => {
    const a = agent();
    const b = agent();
    catalogs.set(b.agentDir, [{ pluginId: "p", providers: {} }]);
    expect(await keyOf(a.params)).not.toBe(await keyOf(b.params));
  });
});
