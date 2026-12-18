import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveConfigWidePluginMetadataSnapshot } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { bindPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  getPluginRuntimeLoadContext,
  setPluginRuntimeLoadContext,
} from "../plugins/runtime/load-context.js";
import { loadPreparedInboundPluginRegistry } from "./prepared-model-runtime.inbound-registry.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  resetPluginLoaderTestStateForTest();
  vi.unstubAllEnvs();
});
afterAll(cleanupPluginLoaderFixturesForTest);

// Kazusa: each character has its own workspace under `agents.defaults.workspace`, the
// Gateway's plugin workspace. The Gateway's config-wide metadata names the first agent's
// workspace, so comparing against it refused every loan, and the startup model-runtime
// build loaded every plugin a second time: a second, never-current plugin instance.
it("lends the Gateway registry to agents whose own workspaces share its plugin workspace", async () => {
  useNoBundledPlugins();
  const pluginWorkspace = tempDirs.make("openclaw-gateway-workspace-");
  const agentWorkspace = path.join(pluginWorkspace, "alice");
  const otherWorkspace = path.join(pluginWorkspace, "bob");
  fs.mkdirSync(agentWorkspace);
  fs.mkdirSync(otherWorkspace);
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-gateway-workspace-state-"));
  const event = `gateway-workspace-register:${pluginWorkspace}`;
  const registrations: string[] = [];
  const onRegister = (directory: string) => registrations.push(directory);
  process.on(event, onRegister);
  using _ = { [Symbol.dispose]: () => process.off(event, onRegister) };
  const plugin = writePlugin({
    id: "world-plugin",
    dir: tempDirs.make("openclaw-gateway-workspace-plugin-"),
    registration: `process.emit(${JSON.stringify(event)}, __dirname);`,
  });
  const config: OpenClawConfig = {
    agents: {
      defaults: { workspace: pluginWorkspace },
      entries: {
        alice: { workspace: agentWorkspace },
        bob: { workspace: otherWorkspace },
      },
    },
    plugins: {
      allow: [plugin.id],
      load: { paths: [plugin.file] },
      entries: { [plugin.id]: { enabled: true } },
      slots: { memory: "none" },
    },
  };
  await using cache = createPluginCache();
  await withPluginCache(cache, async () => {
    // What the Gateway starts with (`server-startup-plugins.ts`).
    const metadata = resolveConfigWidePluginMetadataSnapshot({ config, env: process.env });
    expect(metadata.workspaceDir).toBe(agentWorkspace);
    const root = await loadAndActivateRootPluginRegistry({
      config,
      workspaceDir: pluginWorkspace,
      manifestRegistry: metadata.manifestRegistry,
      discovery: metadata.discovery,
      onlyPluginIds: [plugin.id],
      runtimeOptions: { allowGatewaySubagentBinding: true },
      cache: false,
      throwOnLoadError: true,
    });
    const context = getPluginRuntimeLoadContext(root);
    if (!context) {
      throw new Error("The Gateway registry has no load context");
    }
    setPluginRuntimeLoadContext(root, {
      ...context,
      workspaceDir: pluginWorkspace,
      metadataSnapshot: metadata,
    });
    bindPluginRegistryGatewayOwner(root, { current: () => root });
    expect(registrations).toHaveLength(1);
    const gatewayContext = getPluginRuntimeLoadContext(root);
    const loaded: PluginRegistry[] = [];
    try {
      // Startup's build, then a later republish (a config reload, a key write) for another agent.
      for (const workspaceDir of [agentWorkspace, otherWorkspace]) {
        const inbound = withPluginRuntimeRegistryScope(root, () =>
          loadPreparedInboundPluginRegistry(
            { config, workspaceDir, allowGatewaySubagentBinding: true },
            metadata,
          ),
        );
        loaded.push(inbound);
        expect(inbound).toBe(root);
        expect(registrations).toHaveLength(1);
        // The loan leaves the Gateway's own load context as it was.
        expect(getPluginRuntimeLoadContext(root)).toBe(gatewayContext);
      }
    } finally {
      for (const inbound of new Set(loaded)) {
        if (inbound !== root) {
          await disposePluginRegistryInstances(inbound);
        }
      }
      await disposePluginRegistryInstances(root);
    }
  });
});
