import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  assertExistingDatabaseIdentity,
  distrustDatabaseIdentity,
  holdDatabaseIdentity,
  inspectDatabasePathIdentitySync,
  readDatabasePathIdentitySync,
} from "./sqlite-worker-identity.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function replaceFile(pathname: string): void {
  const replacement = `${pathname}.next`;
  writeFileSync(replacement, "replacement");
  renameSync(replacement, pathname);
}

// NakedClaw: an open database's identity is read once at open (assumptions 2 and 3). These
// tests replace the file behind a holder only to show which answers come from memory.
it("answers identity checks from the identity held at open", () => {
  const pathname = path.join(dirs.make("openclaw-held-identity-"), "agent.sqlite");
  writeFileSync(pathname, "");
  const opened = readDatabasePathIdentitySync(pathname);
  const release = holdDatabaseIdentity([pathname], opened);
  replaceFile(pathname);
  expect(inspectDatabasePathIdentitySync(pathname)).toEqual(opened);
  expect(() =>
    assertExistingDatabaseIdentity(pathname, opened.key, opened.birthtime),
  ).not.toThrow();
  expect(() => assertExistingDatabaseIdentity(pathname, "file:0:0")).toThrow(
    "SQLite database file identity changed before existing-only open",
  );
  release();
  // With no holder left, the file is read again.
  expect(inspectDatabasePathIdentitySync(pathname)?.key).not.toBe(opened.key);
  expect(() => assertExistingDatabaseIdentity(pathname, opened.key, opened.birthtime)).toThrow();
});

it("reads the file again after a SQLite error until every holder has closed", () => {
  const pathname = path.join(dirs.make("openclaw-held-identity-"), "agent.sqlite");
  writeFileSync(pathname, "");
  const opened = readDatabasePathIdentitySync(pathname);
  const releaseFirst = holdDatabaseIdentity([pathname], opened);
  const releaseSecond = holdDatabaseIdentity([pathname], opened);
  replaceFile(pathname);
  distrustDatabaseIdentity(pathname);
  expect(inspectDatabasePathIdentitySync(pathname)?.key).not.toBe(opened.key);
  releaseFirst();
  expect(inspectDatabasePathIdentitySync(pathname)?.key).not.toBe(opened.key);
  releaseSecond();
  const reopened = readDatabasePathIdentitySync(pathname);
  const releaseReopened = holdDatabaseIdentity([pathname], reopened);
  expect(inspectDatabasePathIdentitySync(pathname)).toEqual(reopened);
  releaseReopened();
});

it("trusts neither of two holders that saw different files", () => {
  const pathname = path.join(dirs.make("openclaw-held-identity-"), "agent.sqlite");
  writeFileSync(pathname, "");
  const first = readDatabasePathIdentitySync(pathname);
  const releaseFirst = holdDatabaseIdentity([pathname], first);
  replaceFile(pathname);
  // While the first holder is trusted, reading the path returns its identity.
  expect(readDatabasePathIdentitySync(pathname)).toEqual(first);
  const releaseSecond = holdDatabaseIdentity([pathname], { ...first, key: "file:1:2" });
  expect(() => assertExistingDatabaseIdentity(pathname, first.key, first.birthtime)).toThrow();
  expect(inspectDatabasePathIdentitySync(pathname)?.key).not.toBe(first.key);
  releaseFirst();
  releaseSecond();
});
