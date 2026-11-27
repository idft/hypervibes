import { afterEach, expect, it } from "vitest";
import { disposableDatabase } from "../test-config.js";
import { deleteAgent, getAgent, insertAgent, listAgents, updateAgent, type AgentRow } from "./agent-schema.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
async function fixture() { const value = await disposableDatabase(); cleanups.push(value.close); return value.database; }
function agent(id: string, userId = "owner"): AgentRow {
  return { id, userId, name: id, creationRequestId: id, state: "provisioning", enabled: true,
    conversationId: null, initialProvider: "faux", initialModelId: "faux-1", error: null,
    tradingAccountAddress: `account:${id}`, createdAt: 1, updatedAt: 1 };
}
it("isolates keyed agent documents and owner indexes, and returns detached rows", async () => {
  const database = await fixture();
  await database.documents(async (tx) => { await insertAgent(tx, agent("a")); await insertAgent(tx, agent("b", "other")); });
  await database.documents((tx) => updateAgent(tx, "a", { state: "ready" }));
  expect(await database.documents((tx) => getAgent(tx, "b"))).toMatchObject({ id: "b", state: "provisioning" });
  const rows = await database.documents((tx) => listAgents(tx, "owner"));
  expect(rows.map((row) => row.id)).toEqual(["a"]);
  rows[0]!.name = "outside mutation";
  expect((await database.documents((tx) => getAgent(tx, "a")))?.name).toBe("a");
});
it("serializes creation receipts and account claims and releases claims only on deletion", async () => {
  const database = await fixture();
  const original = agent("a");
  const results = await Promise.all(Array.from({ length: 4 }, (_, index) => database.documents((tx) => insertAgent(tx, { ...original, id: `a${index}` }))));
  expect(new Set(results.map((row) => row.id)).size).toBe(1);
  await expect(database.documents((tx) => insertAgent(tx, { ...agent("b"), tradingAccountAddress: original.tradingAccountAddress }))).rejects.toThrow("Trading account already assigned");
  await database.documents((tx) => deleteAgent(tx, results[0]!.id));
  await database.documents((tx) => insertAgent(tx, { ...agent("b"), tradingAccountAddress: original.tradingAccountAddress }));
  expect((await database.documents((tx) => listAgents(tx))).map((row) => row.id)).toEqual(["b"]);
});
it("protects an existing identity and keeps account claims consistent on update", async () => {
  const database = await fixture();
  await database.documents(async (tx) => { await insertAgent(tx, agent("a")); await insertAgent(tx, agent("b")); });
  await expect(database.documents((tx) => insertAgent(tx, agent("a", "other")))).rejects.toThrow("Agent ID already exists");
  await expect(database.documents((tx) => updateAgent(tx, "b", { tradingAccountAddress: "account:a" }))).rejects.toThrow("Trading account already assigned");
  await database.documents((tx) => updateAgent(tx, "a", { tradingAccountAddress: "new" }));
  await database.documents((tx) => updateAgent(tx, "b", { tradingAccountAddress: "account:a" }));
  await expect(database.documents((tx) => insertAgent(tx, { ...agent("c"), tradingAccountAddress: "new" }))).rejects.toThrow("Trading account already assigned");
});
it("rolls back agent and index creation together", async () => {
  const database = await fixture();
  await expect(database.documents(async (tx) => { await insertAgent(tx, agent("a")); throw new Error("seed failed"); })).rejects.toThrow("seed failed");
  expect(await database.documents((tx) => listAgents(tx))).toEqual([]);
  expect(await database.documents((tx) => getAgent(tx, "a"))).toBeUndefined();
  await database.documents((tx) => insertAgent(tx, agent("a")));
});
