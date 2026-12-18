import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { memoizeStatePathResolver } from "./boundary-path.js";
import { hasErrnoCode } from "./errno.js";
import { normalizeWindowsPathPreservingCase } from "./path-guards.js";

export type DatabaseFileIdentity = Readonly<{
  key: string;
  birthtime?: string;
}>;
export type DatabasePathIdentity = DatabaseFileIdentity & Readonly<{ canonicalPath: string }>;

// The physical host policy stays fixed across every admission in this process.
const useDatabaseBirthtime = process.platform !== "linux" && process.platform !== "android";

export function databaseFileIdentityKey(file: Pick<BigIntStats, "dev" | "ino">): string {
  return `${file.dev}:${file.ino}`;
}

export function readDatabaseIdentityBirthtime(file: Pick<BigIntStats, "birthtimeNs">): string {
  // Node does not expose STATX_BTIME availability on Linux or Android (Termux) and can
  // substitute ctime. Keep the unknown creation-time value stable across ordinary database writes.
  return useDatabaseBirthtime ? file.birthtimeNs.toString() : "0";
}

/** Native SQLite namespaces are filesystem locators, not distinct database owners. */
export function normalizeDatabasePath(location: string): string {
  const normalized =
    process.platform === "win32" ? normalizeWindowsPathPreservingCase(location) : location;
  // Preserve other path dialects and device namespaces that do not normalize to a drive or UNC.
  return process.platform === "win32" && !/^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(normalized)
    ? location
    : normalized;
}

export function readDatabaseFileIdentity(value: unknown): DatabaseFileIdentity {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("key" in value) ||
    typeof value.key !== "string" ||
    !/^file:(?:0|[1-9]\d{0,19}):(?:0|[1-9]\d{0,19})$/.test(value.key) ||
    ("birthtime" in value &&
      value.birthtime !== undefined &&
      (typeof value.birthtime !== "string" || !/^-?(?:0|[1-9]\d{0,29})$/.test(value.birthtime)))
  ) {
    throw new Error("SQLite snapshot requires a captured physical file identity");
  }
  return {
    key: value.key,
    ...("birthtime" in value && typeof value.birthtime === "string"
      ? { birthtime: value.birthtime }
      : {}),
  };
}

export function assertDatabaseFileIdentity(
  file: BigIntStats,
  expected: DatabaseFileIdentity,
): void {
  if (
    !file.isFile() ||
    `file:${databaseFileIdentityKey(file)}` !== expected.key ||
    (expected.birthtime !== undefined && readDatabaseIdentityBirthtime(file) !== expected.birthtime)
  ) {
    throw new Error("SQLite database file identity changed before existing-only open");
  }
}

function existingIdentity(
  file: BigIntStats,
  canonicalFile: BigIntStats,
  canonicalPath: string,
): DatabasePathIdentity {
  if (!file.isFile()) {
    throw new Error("SQLite worker database path must identify a regular file");
  }
  if (
    file.dev !== canonicalFile.dev ||
    file.ino !== canonicalFile.ino ||
    readDatabaseIdentityBirthtime(file) !== readDatabaseIdentityBirthtime(canonicalFile)
  ) {
    throw new Error("SQLite database pathname changed during admission");
  }
  return {
    key: `file:${databaseFileIdentityKey(file)}`,
    canonicalPath: normalizeDatabasePath(canonicalPath),
    birthtime: readDatabaseIdentityBirthtime(file),
  };
}

function missingAncestorParent(ancestor: string, missing: string[], error: unknown): string {
  if (!hasErrnoCode(error, "ENOENT")) {
    throw error;
  }
  missing.unshift(path.basename(ancestor));
  const parent = path.dirname(ancestor);
  if (parent === ancestor) {
    throw error;
  }
  return parent;
}

/**
 * In-process owner key only; never rewrite a configured or persisted database locator.
 * NakedClaw: the canonical path is resolved once per path (nakedclaw skill,
 * assumption 3); file identity (dev/ino/birthtime) is still read from the file.
 */
export const resolveDatabasePathKey = memoizeStatePathResolver((databasePath) => {
  let ancestor = databasePath;
  const missing: string[] = [];
  while (true) {
    try {
      return normalizeDatabasePath(path.join(realpathSync.native(ancestor), ...missing));
    } catch (error) {
      ancestor = missingAncestorParent(ancestor, missing, error);
    }
  }
});

type HeldDatabaseIdentity = {
  identity: DatabasePathIdentity;
  holders: number;
  trusted: boolean;
};

const heldIdentities = resolveGlobalSingleton(
  Symbol.for("openclaw.heldDatabaseIdentities"),
  () => new Map<string, HeldDatabaseIdentity>(),
);

/**
 * NakedClaw: a database this thread holds open keeps the file identity read when
 * it opened. Identity checks by its path compare with that instead of `stat`ing
 * the file on every operation (nakedclaw skill, assumptions 2 and 3: nothing
 * else replaces a file under a running Gateway). Trust ends when the last holder
 * closes, when a SQLite error is reported for the path, and when its agent is
 * deleted; the next check then reads the file again. Two holders that saw
 * different files trust neither.
 */
export function holdDatabaseIdentity(
  paths: readonly string[],
  identity: DatabasePathIdentity,
): () => void {
  if (!identity.key.startsWith("file:")) {
    return () => {};
  }
  const keys = [...new Set(paths.map((pathname) => path.resolve(pathname)))];
  for (const key of keys) {
    const held = heldIdentities.get(key);
    if (!held) {
      heldIdentities.set(key, { identity, holders: 1, trusted: true });
      continue;
    }
    held.holders += 1;
    if (
      held.identity.key !== identity.key ||
      held.identity.birthtime !== identity.birthtime ||
      held.identity.canonicalPath !== identity.canonicalPath
    ) {
      held.trusted = false;
    }
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    for (const key of keys) {
      const held = heldIdentities.get(key);
      if (held && --held.holders <= 0) {
        heldIdentities.delete(key);
      }
    }
  };
}

/** Stop trusting a held identity until every holder has closed and the file is opened again. */
export function distrustDatabaseIdentity(databasePath: string): void {
  const held = heldIdentities.get(path.resolve(databasePath));
  if (held) {
    held.trusted = false;
  }
}

export function findTrustedDatabaseIdentity(
  databasePath: string,
): DatabasePathIdentity | undefined {
  const held = heldIdentities.get(path.resolve(databasePath));
  return held?.trusted ? held.identity : undefined;
}

/** Inspect a native-owner path without replacing its diagnostic for a non-file target. */
export function inspectDatabasePathIdentitySync(
  databasePath: string,
): DatabasePathIdentity | undefined {
  const resolvedPath = path.resolve(databasePath);
  const trusted = findTrustedDatabaseIdentity(resolvedPath);
  if (trusted) {
    return trusted;
  }
  let file: BigIntStats | undefined;
  try {
    file = statSync(resolvedPath, { bigint: true });
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  if (file) {
    if (!file.isFile()) {
      return undefined;
    }
    const canonicalPath = resolveDatabasePathKey(resolvedPath);
    // The same pathname needs no second stat.
    return existingIdentity(
      file,
      canonicalPath === resolvedPath ? file : statSync(canonicalPath, { bigint: true }),
      canonicalPath,
    );
  }
  const canonicalPath = resolveDatabasePathKey(resolvedPath);
  return { key: `path:${canonicalPath}`, canonicalPath };
}

/** Capture identity before yielding; worker admission requires a regular file or absent path. */
export function readDatabasePathIdentitySync(databasePath: string): DatabasePathIdentity {
  const identity = inspectDatabasePathIdentitySync(databasePath);
  if (!identity) {
    throw new Error("SQLite worker database path must identify a regular file");
  }
  return identity;
}

/** Inspect retained aliases only while binding a newly observed database path. */
export function findChangedDatabasePaths(
  paths: Iterable<string>,
  observed: DatabasePathIdentity,
): string[] {
  return [...paths].filter(
    (pathname) => inspectDatabasePathIdentitySync(pathname)?.key !== observed.key,
  );
}

export async function readDatabasePathIdentity(
  databasePath: string,
): Promise<DatabasePathIdentity> {
  const file = await stat(databasePath, { bigint: true }).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  });
  if (file) {
    try {
      const canonicalPath = await realpath(databasePath);
      const canonicalFile = await stat(canonicalPath, { bigint: true });
      return existingIdentity(file, canonicalFile, canonicalPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        throw new Error("SQLite database pathname changed during admission", { cause: error });
      }
      throw error;
    }
  }
  // Resolve the existing ancestor before a first open so directory aliases share admission.
  const missing: string[] = [];
  let ancestor = databasePath;
  while (true) {
    try {
      const canonicalPath = normalizeDatabasePath(path.join(await realpath(ancestor), ...missing));
      return { key: `path:${canonicalPath}`, canonicalPath };
    } catch (error) {
      ancestor = missingAncestorParent(ancestor, missing, error);
    }
  }
}

/** Revalidate the captured file, or keep an observed absence from adopting a replacement. */
export function assertDatabasePathIdentity(
  databasePath: string,
  expected: DatabasePathIdentity,
): void {
  if (expected.key.startsWith("file:")) {
    assertExistingDatabaseIdentity(databasePath, expected.key, expected.birthtime);
  } else if (readDatabasePathIdentitySync(databasePath).key !== expected.key) {
    throw new Error(`SQLite database path identity changed: ${databasePath}`);
  }
}

export function assertExistingDatabaseIdentity(
  databasePath: string,
  expected: string,
  expectedBirthtime?: string,
): void {
  const trusted = findTrustedDatabaseIdentity(databasePath);
  if (trusted) {
    if (
      trusted.key !== expected ||
      (expectedBirthtime !== undefined && trusted.birthtime !== expectedBirthtime)
    ) {
      throw new Error("SQLite database file identity changed before existing-only open");
    }
    return;
  }
  assertDatabaseFileIdentity(statSync(databasePath, { bigint: true }), {
    key: expected,
    birthtime: expectedBirthtime,
  });
}
