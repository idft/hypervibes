import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { SharedDatabase } from "./db/shared-database.js";

// Public, deterministic test fixture. Never use a real application's secret/database.
export const testAuthSecret = "test-only-auth-secret-97c14b2ea093f865d471";

export function testConfig(env: NodeJS.ProcessEnv = {}) {
  return loadConfig({ BETTER_AUTH_SECRET: testAuthSecret, ...env });
}

/** An owned test profile. No default path can reach an application's real data. */
export async function disposableDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "hypervibes-test-"));
  const path = join(directory, "test.sqlite");
  const database = new SharedDatabase(openDatabase(path));
  const close = async () => {
    try { await database.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  };
  try {
    await database.ready();
    return { database, path, directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}
