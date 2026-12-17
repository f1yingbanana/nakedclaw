import { getRuntimeAuthProfileStoreSnapshotRevision } from "./auth-profiles/runtime-snapshots.js";
import { loadPersistedPluginModelCatalogs } from "./plugin-model-catalog-execution.js";
import type { PreparedModelRuntimeCatalogAccessParams } from "./prepared-model-runtime.catalog-contract.js";
import {
  captureModelsJsonContents,
  fingerprintPreparedRuntimeFacts,
} from "./prepared-model-runtime.facts.js";

/**
 * NakedClaw: one provider discovery for every agent that would run the same one.
 *
 * Assumptions 6 and 7: no plugin lives in a character's workspace and every agent
 * uses the one shared credential store, so agents with the same config, credentials,
 * model refs, provider scope and agent-folder catalogs (`models.json`, saved plugin
 * catalogs) discover the same catalog. Upstream asks each agent's catalog worker in
 * turn, through one process-wide queue: after a key save, 181 agents made 181
 * identical provider requests one after another, and the agent read last waited over
 * a minute.
 *
 * Requests that join while a discovery for their key is queued or running share it.
 * Once it has settled, a new request discovers again, so a later refresh never reads
 * an answer that started before it asked.
 */
export type SharedProviderDiscoveryLease = {
  /**
   * The shared result, or this request's own `run` when nobody started one. A
   * shared discovery that failed is not taken as this request's failure: the worker
   * that ran it may be the one at fault (retired, overloaded, another generation),
   * so this request runs its own. Providers that refuse a key still answer, with an
   * outcome per provider, and are shared.
   */
  load: <T>(
    run: (onRecovery: (error: Error) => void) => Promise<T>,
    onRecovery?: (error: Error) => void,
  ) => Promise<T>;
  release: () => void;
};

type Entry = {
  users: number;
  running?: Promise<unknown>;
  recoveries: Set<(error: Error) => void>;
};

export type SharedProviderDiscovery = {
  join: (key: string) => SharedProviderDiscoveryLease;
  /** Keys open to new requests, for tests and diagnostics. */
  size: () => number;
};

export function createSharedProviderDiscovery(): SharedProviderDiscovery {
  const entries = new Map<string, Entry>();
  return {
    size: () => entries.size,
    join(key: string): SharedProviderDiscoveryLease {
      const entry: Entry = entries.get(key) ?? { users: 0, recoveries: new Set() };
      entries.set(key, entry);
      entry.users += 1;
      let released = false;
      const close = () => {
        if (entries.get(key) === entry) {
          entries.delete(key);
        }
      };
      const load = async <T>(
        run: (onRecovery: (error: Error) => void) => Promise<T>,
        onRecovery?: (error: Error) => void,
      ): Promise<T> => {
        if (onRecovery) {
          entry.recoveries.add(onRecovery);
        }
        try {
          for (;;) {
            const shared = entry.running as Promise<T> | undefined;
            if (!shared) {
              const running = run((error) => {
                for (const recover of entry.recoveries) {
                  recover(error);
                }
              });
              entry.running = running;
              // Settled: who joined before shares it; anyone later starts afresh.
              void running.then(close, close);
              try {
                return await running;
              } catch (error) {
                if (entry.running === running) {
                  entry.running = undefined;
                }
                throw error;
              }
            }
            try {
              return await shared;
            } catch {
              // Another agent's worker failed: run this one's own.
              if (entry.running === shared) {
                entry.running = undefined;
              }
            }
          }
        } finally {
          if (onRecovery) {
            entry.recoveries.delete(onRecovery);
          }
        }
      };
      return {
        load,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          entry.users -= 1;
          if (entry.users === 0) {
            close();
          }
        },
      };
    },
  };
}

/** Everything an agent's provider discovery reads besides its own folders. */
export function preparedSharedDiscoveryScope(
  params: PreparedModelRuntimeCatalogAccessParams,
  pluginFingerprint: string,
): string {
  const { input, configuredModelRefs, providerIds, credentials } = params.agentFacts;
  return fingerprintPreparedRuntimeFacts({
    config: params.nativeConfigFingerprint,
    models: input.config.models,
    auth: input.config.auth,
    env: input.config.env,
    processEnv: input.env ?? null,
    readOnly: input.readOnly ?? false,
    loadRuntimePlugins: input.loadRuntimePlugins ?? false,
    runtimePluginPurpose: input.runtimePluginPurpose ?? null,
    skipCredentials: input.skipCredentials ?? false,
    runtimePluginSelections: input.runtimePluginSelections ?? null,
    configuredModelRefs,
    providerIds,
    credentials,
    pluginFingerprint,
  });
}

/**
 * One request's key: the scope, what may change between two rounds of requests (a
 * key saved, the remote catalog renewed, the agent folder's `models.json` and saved
 * plugin catalogs, which discovery merges in) and what was asked.
 */
export async function sharedDiscoveryKey(
  scope: string,
  params: PreparedModelRuntimeCatalogAccessParams,
  providerIds: readonly string[] | undefined,
  refresh: boolean,
): Promise<string> {
  const { agentDir } = params.agentFacts.input;
  return fingerprintPreparedRuntimeFacts({
    scope,
    remoteCatalog: params.pluginGeneration.remoteCatalog?.revision ?? null,
    authRevision: getRuntimeAuthProfileStoreSnapshotRevision(agentDir),
    modelsJson: captureModelsJsonContents(agentDir),
    pluginCatalogs: await loadPersistedPluginModelCatalogs(
      agentDir,
      undefined,
      params.agentFacts.env,
    ),
    providerIds: providerIds ?? null,
    refresh,
  });
}
