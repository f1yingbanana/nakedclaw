import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  preparedModelRuntimeConfigsMatch,
  withPreparedModelRuntimeReadBatch,
} from "./prepared-model-runtime.owner.js";

vi.mock("../config/runtime-snapshot.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/runtime-snapshot.js")>();
  return { ...actual, hashRuntimeConfigValue: vi.fn(actual.hashRuntimeConfigValue) };
});

const config = (model: string): OpenClawConfig => ({
  agents: { defaults: { model: { primary: model } } },
});

describe("prepared model runtime config matching", () => {
  beforeEach(() => {
    vi.mocked(hashRuntimeConfigValue).mockClear();
  });

  it("hashes each config once per read batch, however many agents compare it", () => {
    const runtime = config("a/one");
    const captured = config("a/one");
    const results = withPreparedModelRuntimeReadBatch(() =>
      Array.from({ length: 181 }, () => preparedModelRuntimeConfigsMatch(captured, runtime)),
    );
    expect(results.every(Boolean)).toBe(true);
    expect(hashRuntimeConfigValue).toHaveBeenCalledTimes(2);
  });

  it("still tells different configs apart inside a batch", () => {
    const runtime = config("a/one");
    expect(
      withPreparedModelRuntimeReadBatch(() =>
        preparedModelRuntimeConfigsMatch(config("a/two"), runtime),
      ),
    ).toBe(false);
  });

  it("hashes afresh outside a batch, so a changed config is never matched by an old hash", () => {
    const runtime = config("a/one");
    const captured = config("a/one");
    expect(preparedModelRuntimeConfigsMatch(captured, runtime)).toBe(true);
    (captured.agents!.defaults!.model as { primary: string }).primary = "a/two";
    expect(preparedModelRuntimeConfigsMatch(captured, runtime)).toBe(false);
    expect(hashRuntimeConfigValue).toHaveBeenCalledTimes(4);
  });
});
