import { describe, expect, it, vi } from "vitest";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { createSharedProviderDiscovery } from "./prepared-model-runtime.shared-discovery.js";

describe("shared provider discovery", () => {
  it("runs one discovery for every request that joined before the last one finished", async () => {
    const discovery = createSharedProviderDiscovery();
    const leases = Array.from({ length: 5 }, () => discovery.join("key"));
    const run = vi.fn(async () => "catalog");
    // Queued one after another, as the full-catalog build limit runs them.
    const results: string[] = [];
    for (const lease of leases) {
      results.push(await lease.load(run));
      lease.release();
    }
    expect(results).toEqual(["catalog", "catalog", "catalog", "catalog", "catalog"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(discovery.size()).toBe(0);
  });

  it("discovers again once everyone who joined has used the result", async () => {
    const discovery = createSharedProviderDiscovery();
    const run = vi.fn(async () => "catalog");
    const first = discovery.join("key");
    await first.load(run);
    first.release();
    const later = discovery.join("key");
    await later.load(run);
    later.release();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps different keys apart", async () => {
    const discovery = createSharedProviderDiscovery();
    const a = discovery.join("a");
    const b = discovery.join("b");
    expect(await a.load(async () => "for a")).toBe("for a");
    expect(await b.load(async () => "for b")).toBe("for b");
  });

  it("runs its own discovery when the one it shared failed", async () => {
    const discovery = createSharedProviderDiscovery();
    const leases = [discovery.join("key"), discovery.join("key")] as const;
    const run = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("worker overloaded"))
      .mockResolvedValueOnce("own catalog");
    await expect(leases[0].load(run)).rejects.toThrow("worker overloaded");
    await expect(leases[1].load(run)).resolves.toBe("own catalog");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("starts afresh for a request that joins after the discovery settled", async () => {
    const discovery = createSharedProviderDiscovery();
    const run = vi.fn(async () => "catalog");
    const early = discovery.join("key");
    const waiting = discovery.join("key");
    await early.load(run);
    // `waiting` joined before it settled; `late` after, while `waiting` still holds it.
    const late = discovery.join("key");
    await waiting.load(run);
    await late.load(run);
    expect(run).toHaveBeenCalledTimes(2);
    for (const lease of [early, waiting, late]) {
      lease.release();
    }
    expect(discovery.size()).toBe(0);
  });

  it("lets the next request run its own when the runner's runtime was superseded", async () => {
    const discovery = createSharedProviderDiscovery();
    const runner = discovery.join("key");
    const sharer = discovery.join("key");
    const superseded = runner.load(async () => {
      throw new PreparedModelRuntimePublicationSupersededError("retired");
    });
    const shared = sharer.load(async () => "own catalog");
    await expect(superseded).rejects.toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
    await expect(shared).resolves.toBe("own catalog");
  });

  it("tells every waiting request about a recovery of the shared worker", async () => {
    const discovery = createSharedProviderDiscovery();
    const runner = discovery.join("key");
    const sharer = discovery.join("key");
    const seen: string[] = [];
    let recover: ((error: Error) => void) | undefined;
    let finish: ((value: string) => void) | undefined;
    const first = runner.load(
      (onRecovery) =>
        new Promise<string>((resolve) => {
          recover = onRecovery;
          finish = resolve;
        }),
      () => seen.push("runner"),
    );
    const second = sharer.load(
      async () => "unused",
      () => seen.push("sharer"),
    );
    recover?.(new Error("worker restarted"));
    finish?.("catalog");
    await expect(Promise.all([first, second])).resolves.toEqual(["catalog", "catalog"]);
    expect(seen).toEqual(["runner", "sharer"]);
  });
});
