import { mkdtemp, rm, utimes } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { openDatabase } from "./database.js";
import { SharedDatabase } from "./shared-database.js";
import { lockProfile } from "./profile-lock.js";

const value = defineDoc({ kind: "test.database", version: 1, scope: "session", initial: () => ({ count: 0 }), checkpointWhen: () => true });

it("creates nested paths and persists native documents across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hv-native-database-"));
  const path = join(directory, "profile", "test.sqlite");
  let database = new SharedDatabase(openDatabase(path));
  try {
    await database.documents(async (tx) => { (await tx.doc(value)).count = 42; });
    await database.close();
    database = new SharedDatabase(openDatabase(path));
    expect(await database.documents(async (tx) => (await tx.doc(value)).count)).toBe(42);
  } finally { await database.close(); await rm(directory, { recursive: true, force: true }); }
});

it("keeps exclusive profile ownership until release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hv-native-lock-"));
  const path = join(directory, "test.sqlite");
  const connection = await openDatabase(path);
  const unexpected = (error: Error) => { throw error; };
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockProfile(path, unexpected);
    await expect(lockProfile(path, unexpected)).rejects.toThrow();
    await release(); release = undefined;
    release = await lockProfile(path, unexpected);
  } finally { await release?.(); await connection.close(); await rm(directory, { recursive: true, force: true }); }
});

it("recovers an expired profile lock left by a crashed process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hv-native-crash-lock-"));
  const path = join(directory, "test.sqlite");
  let release: (() => Promise<void>) | undefined;
  try {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { openDatabase } from './src/db/database.ts';
      import { lockProfile } from './src/db/profile-lock.ts';
      await openDatabase(${JSON.stringify(path)});
      await lockProfile(${JSON.stringify(path)}, (error) => { throw error; });
      process.kill(process.pid, 'SIGKILL');
    `], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(child.error).toBeUndefined();
    expect(child.signal, child.stderr).toBe("SIGKILL");
    // Model the documented 30-second lease expiry without delaying the suite.
    const expired = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, expired, expired);
    release = await lockProfile(path, (error) => { throw error; });
  } finally { await release?.(); await rm(directory, { recursive: true, force: true }); }
}, 20_000);
