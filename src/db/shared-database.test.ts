import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, defineDoc } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { disposableDatabase } from "../test-config.js";
import { applicationDatabase } from "./shared-database.js";

const counter = defineDoc({ kind: "test.shared-counter", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => true });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function fixture() { const fixture = await disposableDatabase(); cleanups.push(fixture.close); return fixture; }

it("uses the same application database and serializes native document commits", async () => {
  const { database } = await fixture();
  expect(applicationDatabase(database)).toBe(database);
  await Promise.all(Array.from({ length: 20 }, () => database.documents(async (tx) => {
    const value = await tx.doc(counter); value.value++;
  })));
  expect(await database.documents(async (tx) => (await tx.doc(counter)).value)).toBe(20);
});

it("rolls back every changed document when a callback fails", async () => {
  const { database } = await fixture();
  await database.documents(async (tx) => { (await tx.doc(counter)).value = 7; });
  await expect(database.documents(async (tx) => {
    (await tx.doc(counter)).value = 99;
    throw new Error("cancel transaction");
  })).rejects.toThrow("cancel transaction");
  expect(await database.documents(async (tx) => (await tx.doc(counter)).value)).toBe(7);
});

it("isolates agent namespaces and permits a harness namespace to reopen", async () => {
  const { database } = await fixture();
  const a = createSession(await database.agentStorage("agent/a"));
  const b = createSession(await database.agentStorage("agent/b"));
  await a.commit(async (tx) => { (await tx.doc(counter)).value = 21; }, context);
  expect(await b.commit(async (tx) => (await tx.doc(counter)).value, context)).toBe(0);
  expect(await database.documents(async (tx) => (await tx.doc(counter)).value)).toBe(0);
  await a.close(context);
  const reopened = createSession(await database.agentStorage("agent/a"));
  expect(await reopened.commit(async (tx) => (await tx.doc(counter)).value, context)).toBe(21);
  await reopened.close(context);
  await b.close(context);
  await database.documents(async (tx) => { (await tx.doc(counter)).value = 3; });
});

it("drains admitted commits before closing and rejects new work", async () => {
  const { database } = await fixture();
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const release = new Promise<void>((resolve) => { resume = resolve; });
  const admitted = database.documents(async (tx) => {
    const value = await tx.doc(counter); entered(); await release; value.value = 5;
  });
  await started;
  const closing = database.close();
  expect(database.available).toBe(false);
  await expect(database.documents(async (tx) => tx.doc(counter))).rejects.toThrow("unavailable");
  resume(); await admitted; await closing;
  await expect(database.agentStorage("new-agent")).rejects.toThrow();
  await database.close();
});
