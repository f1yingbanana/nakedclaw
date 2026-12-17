import { getRuntimeAuthProfileStoreSnapshotRevision } from "./auth-profiles/runtime-snapshots.js";
import type { PreparedModelRuntimeCatalogAccessParams } from "./prepared-model-runtime.catalog-contract.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.facts.js";

/**
 * NakedClaw: one provider discovery for every agent that would run the same one.
 *
 * Assumptions 6 and 7: no plugin lives in a character's workspace and every agent
 * uses the one shared credential store, so agents with the same config, credentials,
 * model refs and provider scope discover the same catalog. Upstream asks each agent's
 * catalog worker in turn, through one process-wide queue: after a key save, 181
 * agents made 181 identical provider requests one after another, and the agent read
 * last waited over a minute.
 *
 * Requests that join while a discovery for their key is queued, running or still
 * being consumed share it. Once the last of them has used the result, the next
 * request for that key discovers again, so a later refresh never reads an old answer.
 */
export type SharedProviderDiscoveryLease = {
  /**
   * The shared result, or this request's own `run` when nobody started one. A
   * request whose discovery was superseded (its runtime retired) is not this
   * request's failure: the next sharer runs its own.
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
  /** Keys with a lease open, for tests and diagnostics. */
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
      const load = async <T>(
        run: (onRecovery: (error: Error) => void) => Promise<T>,
        onRecovery?: (error: Error) => void,
      ): Promise<T> => {
        if (onRecovery) {
          entry.recoveries.add(onRecovery);
        }
        let running = entry.running as Promise<T> | undefined;
        const own = running === undefined;
        if (!running) {
          running = run((error) => {
            for (const recover of entry.recoveries) {
              recover(error);
            }
          });
          entry.running = running;
        }
        try {
          return await running;
        } catch (error) {
          if (error instanceof PreparedModelRuntimePublicationSupersededError) {
            if (entry.running === running) {
              entry.running = undefined;
            }
            if (!own) {
              return await load(run, onRecovery);
            }
          }
          throw error;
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
          if (entry.users === 0 && entries.get(key) === entry) {
            entries.delete(key);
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
 * One request's key: the scope, plus what may change between two rounds of
 * requests (a key saved, the remote catalog renewed) and what was asked.
 */
export function sharedDiscoveryKey(
  scope: string,
  params: PreparedModelRuntimeCatalogAccessParams,
  providerIds: readonly string[] | undefined,
  refresh: boolean,
): string {
  return fingerprintPreparedRuntimeFacts({
    scope,
    remoteCatalog: params.pluginGeneration.remoteCatalog?.revision ?? null,
    authRevision: getRuntimeAuthProfileStoreSnapshotRevision(params.agentFacts.input.agentDir),
    providerIds: providerIds ?? null,
    refresh,
  });
}
