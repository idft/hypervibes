import { defineDocFamily } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testConfig } from "./test-config.js";
import { createRuntime, type AppRuntime } from "./runtime.js";

const TestRecord = defineDocFamily({ kind: "hv.test.runtime-record", version: 1, scope: "session", family: true, initial: () => ({ name: "" }), checkpointWhen: () => true });

describe("embedded application runtime", () => {
  let directory: string;
  let runtime: AppRuntime;
  const config = () => testConfig({ APP_SQLITE_PATH: join(directory, "test.sqlite") });
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "hypervibes-runtime-"));
    runtime = await createRuntime(config());
  });
  afterEach(async () => {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("initializes an available application document store", async () => {
    expect(runtime.status()).toEqual({ database: "connected", agentExecution: "available" });
    expect(runtime.db).toBe(runtime.database);
    await expect(runtime.database.documents(async () => "ready")).resolves.toBe("ready");
  });

  it("commits typed documents and rolls back failed commits", async () => {
    await runtime.database.documents(async (tx) => {
      (await tx.doc(TestRecord, "one", null)).name = "Agent";
      (await tx.doc(TestRecord, "two", null)).name = "Other Agent";
    });
    expect(await runtime.database.documents(async (tx) => (await tx.doc(TestRecord, "two", null)).name)).toBe("Other Agent");
    await expect(runtime.database.documents(async (tx) => {
      (await tx.doc(TestRecord, "one", null)).name = "Rolled back";
      throw new Error("rollback fixture");
    })).rejects.toThrow("rollback fixture");
    expect(await runtime.database.documents(async (tx) => (await tx.doc(TestRecord, "one", null)).name)).toBe("Agent");
    await runtime.close();
    runtime = await createRuntime(config());
    expect(await runtime.database.documents(async (tx) => (await tx.doc(TestRecord, "one", null)).name)).toBe("Agent");
  });

  it("closes idempotently and refuses queries after close", async () => {
    await Promise.all([runtime.close(), runtime.close()]);
    await expect(runtime.database.documents(async () => undefined)).rejects.toThrow("closed");
    expect(() => runtime.status()).toThrow();
  });

  it("rejects ownership from a separate Node process", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRuntime } from './src/runtime.ts';
      try {
        const runtime = await createRuntime(${JSON.stringify(config())});
        await runtime.close();
        process.exitCode = 1;
      } catch (error) {
        if (error.code !== 'ELOCKED') throw error;
        console.log('locked');
      }
    `], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe("locked");
  }, 20000); // The child has its own 15s deadline; allow startup under parallel test load.

  it("rejects another owner and releases ownership on shutdown", async () => {
    await expect(createRuntime(config())).rejects.toThrow("already being held");
    expect(runtime.status().database).toBe("connected");
    await runtime.close();
    runtime = await createRuntime(config());
    expect(runtime.status().database).toBe("connected");
  });
});
