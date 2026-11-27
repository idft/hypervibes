import { afterEach, beforeEach, expect, it } from "vitest";
import { memoryFixture, researchInput } from "./test-fixture.js";
import { deleteMemoryDocuments, memoryDocuments } from "./documents.js";
import { deleteInsightDocuments } from "./insight-service.js";
import { ArtifactService, deleteArtifactDocuments } from "../research/artifacts.js";

let fixture: Awaited<ReturnType<typeof memoryFixture>>;
beforeEach(async () => { fixture = await memoryFixture(); });
afterEach(async () => { await fixture.close(); });

it("isolates document families and deletion, including rollback and reopen", async () => {
  const { memory, insight } = fixture.services();
  const artifacts = new ArtifactService(fixture.db);
  const foreign = { ...fixture.operator, agentId: "other" };
  await memory.publishResearch(fixture.operator, "same", researchInput(fixture.now));
  await memory.publishResearch(foreign, "same", researchInput(fixture.now, {summary: "Other agent"}));
  await insight.append(fixture.operator, "insight", {scope: {kind: "agent"},content: "Private insight",reason: "Test",evidenceRefs: []});
  await insight.append(foreign, "insight", {scope: {kind: "agent"},content: "Foreign insight",reason: "Test",evidenceRefs: []});
  const localArtifact = await artifacts.create("agent","same",{title: "Local",mediaType: "text/plain",content: "Local bytes"});
  const otherArtifact = await artifacts.create("other","same",{title: "Other",mediaType: "text/plain",content: "Foreign bytes"});
  const cleanup = async (tx: Parameters<typeof deleteMemoryDocuments>[0]) => {
    await deleteMemoryDocuments(tx,"agent");
    await deleteInsightDocuments(tx,"agent",["analyst","reviewer"]);
    await deleteArtifactDocuments(tx,"agent");
  };
  await expect(fixture.db.documents(async tx => { await cleanup(tx); throw new Error("rollback"); })).rejects.toThrow("rollback");
  expect((await memory.get("agent","m1")).summary).not.toBe("Other agent");
  await fixture.db.documents(cleanup);
  const reopened = await fixture.reopen();
  expect((await reopened.memory.list("agent")).items).toEqual([]);
  expect((await reopened.memory.get("other","m1")).summary).toBe("Other agent");
  expect((await reopened.insight.current("agent",{kind: "agent"})).version).toBe(0);
  expect((await reopened.insight.current("other",{kind: "agent"})).content).toBe("Foreign insight");
  const restoredArtifacts = new ArtifactService(fixture.db);
  await expect(restoredArtifacts.get("agent",localArtifact.id)).rejects.toThrow("unavailable");
  expect((await restoredArtifacts.get("other",otherArtifact.id)).payload.toString()).toBe("Foreign bytes");
  expect(await fixture.db.documents(async tx => Object.keys((await tx.doc(memoryDocuments,"agent",null)).operations))).toEqual([]);
});

it("stores arbitrary operation keys without inherited-property collisions", async () => {
  const {memory} = fixture.services();
  const input = researchInput(fixture.now);
  const receipt = await memory.publishResearch(fixture.operator,"__proto__",input);
  expect(await memory.publishResearch(fixture.operator,"__proto__",input)).toEqual(receipt);
});
