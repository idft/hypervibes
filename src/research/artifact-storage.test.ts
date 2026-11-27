import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Tx } from "@earendil-works/pi-durable";
import { openDatabase } from "../db/database.js";
import { SharedDatabase } from "../db/shared-database.js";
import { ArtifactService, artifactDocuments, artifactPayloadDocuments, artifactPayloadKey, deleteArtifactDocuments } from "./artifacts.js";

class CountingDatabase extends SharedDatabase {
  readonly payloadCalls: {method: string; key: unknown}[] = [];
  override documents<T>(change: (tx: Tx) => T | Promise<T>): Promise<T> {
    return super.documents(tx => change(new Proxy(tx, {
      get: (target, property, receiver): unknown => {
        const value: unknown = Reflect.get(target,property,receiver);
        if (property !== "doc" && property !== "retireDoc") return value;
        return (...args: unknown[]): unknown => {
          if (args[0] === artifactPayloadDocuments) this.payloadCalls.push({method: property,key: args[1]});
          return Reflect.apply(value as (...args: unknown[]) => unknown,target,args) as unknown;
        };
      },
    })));
  }
}
let directory: string, database: CountingDatabase, service: ArtifactService;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(),"hv-artifact-storage-"));
  database = new CountingDatabase(openDatabase(join(directory,"test.sqlite")));
  service = new ArtifactService(database);
});
afterEach(async () => { await database.close(); rmSync(directory,{recursive: true,force: true}); });

it("isolates payload documents and never hydrates unrelated bytes for metadata, create, or download", async () => {
  const content = "a".repeat(1024*1024);
  const first = await service.create("first","same",{title: "First",mediaType: "text/plain",content});
  expect(database.payloadCalls).toEqual([{method: "doc",key: artifactPayloadKey("first",first.id)}]);
  database.payloadCalls.length = 0;
  const second = await service.create("second","same",{title: "Second",mediaType: "text/plain",content: content.replaceAll("a","b")});
  expect(database.payloadCalls).toEqual([{method: "doc",key: artifactPayloadKey("second",second.id)}]);
  database.payloadCalls.length = 0;
  await service.list("first"); await service.list("second");
  expect(await service.operation("first","same")).toMatchObject({id: first.id});
  await service.retention("first",first.id,true);
  expect(await service.create("second","same",{title: "Second",mediaType: "text/plain",content: content.replaceAll("a","b")})).toMatchObject({id: second.id});
  await service.cleanup();
  expect(database.payloadCalls).toEqual([]);
  expect(await database.documents(async tx => JSON.stringify(await tx.doc(artifactDocuments,"first",null)).length)).toBeLessThan(2000);
  await database.close();
  database = new CountingDatabase(openDatabase(join(directory,"test.sqlite")));
  service = new ArtifactService(database);
  await expect(service.get("second",first.id)).rejects.toThrow("unavailable");
  expect(database.payloadCalls).toEqual([]);
  expect((await service.get("first",first.id)).payload.toString()).toBe(content);
  expect(database.payloadCalls).toEqual([{method: "doc",key: artifactPayloadKey("first",first.id)}]);
  database.payloadCalls.length = 0;
  expect((await service.get("second",second.id)).payload.toString()).toBe(content.replaceAll("a","b"));
  expect(database.payloadCalls).toEqual([{method: "doc",key: artifactPayloadKey("second",second.id)}]);
});

it("retires payloads atomically on expiry, explicit removal, and Agent deletion without reading bytes", async () => {
  const create = (agentId: string,key: string) => service.create(agentId,key,{title: key,mediaType: "text/plain",content: "Immutable bytes"});
  const expired = await create("first","expired"), removed = await create("first","removed"), deleted = await create("second","deleted");
  await database.documents(async tx => { (await tx.doc(artifactDocuments,"first",null)).items.find(item => item.id === expired.id)!.expiresAt = 0; });
  database.payloadCalls.length = 0;
  await expect(database.documents(async tx => { await deleteArtifactDocuments(tx,"second"); throw new Error("rollback"); })).rejects.toThrow("rollback");
  expect((await service.get("second",deleted.id)).payload.toString()).toBe("Immutable bytes");
  database.payloadCalls.length = 0;
  await service.cleanup();
  await service.remove("first",removed.id);
  await database.documents(tx => deleteArtifactDocuments(tx,"second"));
  expect(database.payloadCalls).toEqual([
    {method: "retireDoc",key: artifactPayloadKey("first",expired.id)},
    {method: "retireDoc",key: artifactPayloadKey("first",removed.id)},
    {method: "retireDoc",key: artifactPayloadKey("second",deleted.id)},
  ]);
  await expect(service.operation("first","expired")).rejects.toThrow("unavailable");
  expect(await service.operation("second","deleted")).toBeUndefined();
  await database.close();
  database = new CountingDatabase(openDatabase(join(directory,"test.sqlite")));
  expect(await database.documents(async tx => (await tx.doc(artifactPayloadDocuments,artifactPayloadKey("second",deleted.id),null)).base64)).toBeNull();
});
