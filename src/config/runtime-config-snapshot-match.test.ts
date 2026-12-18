import { describe, expect, it } from "vitest";
import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { configSnapshotsMatch } from "./runtime-config-snapshot-match.js";
import type { OpenClawConfig } from "./types.js";

describe("configSnapshotsMatch", () => {
  it("compares a frozen runtime config by its bytes, whatever the key order", () => {
    const runtime = freezeJsonSnapshot({
      agents: { defaults: { workspace: "/world" }, entries: { alice: {} } },
      session: { store: "/world/sessions.json" },
    } satisfies OpenClawConfig);
    const reordered: OpenClawConfig = {
      session: { store: "/world/sessions.json" },
      agents: { entries: { alice: {} }, defaults: { workspace: "/world" } },
    };
    expect(configSnapshotsMatch(reordered, runtime)).toBe(true);
    // A second comparison reuses the frozen side's bytes and still sees a changed input.
    const changed: OpenClawConfig = { ...reordered, session: { store: "/other.json" } };
    expect(configSnapshotsMatch(changed, runtime)).toBe(false);
    expect(configSnapshotsMatch(reordered, runtime)).toBe(true);
  });

  it("serializes a mutable config again on every comparison", () => {
    const runtime = freezeJsonSnapshot({ session: { store: "/a.json" } } satisfies OpenClawConfig);
    const input: { session: { store: string } } = { session: { store: "/a.json" } };
    expect(configSnapshotsMatch(input, runtime)).toBe(true);
    input.session.store = "/b.json";
    expect(configSnapshotsMatch(input, runtime)).toBe(false);
  });
});
