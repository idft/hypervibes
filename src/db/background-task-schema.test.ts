import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.js";
import { migrateApplication } from "./migrations.js";

const migrations = fileURLToPath(new URL("./migrations/", import.meta.url));
const backgroundMigration = "20261023000000_background_tasks";
const seed = `INSERT INTO hv_users(id,name,email) VALUES ('owner','Owner','owner@example.test');
  INSERT INTO hv_agents(id,user_id,name,creation_request_id,created_at,updated_at) VALUES ('a','owner','A','a',1,1),('b','owner','B','b',1,1);
  INSERT INTO hv_subagents(id,agent_id,kind,name,instructions,provider,model_id,tools,created_at,updated_at) VALUES
    ('worker-a','a','worker','A','Observe','faux','faux','[]',1,1),
    ('other-a','a','worker','Other','Observe','faux','faux','[]',1,1),
    ('worker-b','b','worker','B','Observe','faux','faux','[]',1,1);`;

describe("background task run schema", () => {
  let directory: string, connection: DatabaseSync;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "hv-background-schema-"));
    connection = openDatabase(join(directory, "app.sqlite"));
  });
  afterEach(() => { connection.close(); rmSync(directory, { recursive: true, force: true }); });
  function initialize() { migrateApplication(connection); connection.exec(seed); }
  function run(id: string, parent: string | null = null, status = "queued", agent = "a", worker = "worker-a") {
    connection.prepare("INSERT INTO hv_subagent_runs(id,agent_id,subagent_id,request_id,source,task,config,status,parent_run_id,child_label,instrument,start_hash,created_at) VALUES (?,?,?,?,'manual','Assignment','{}',?,?,?,'BTC','hash',1)")
      .run(id, agent, worker, id, status, parent, parent ? id : null);
  }
  function publish(runId: string) {
    connection.prepare("INSERT INTO hv_memories(agent_id,number,kind,topic,summary,content,payload,created_at,producer_subagent_id,source_run_id) VALUES ('a',1,'decision','test','Summary','Content','{}',1,'worker-a',?)").run(runId);
  }

  it("upgrades existing runs in place and preserves publication and inbox references", () => {
    const previous = join(directory, "previous"); mkdirSync(previous);
    for (const name of readdirSync(migrations).filter((name) => name < backgroundMigration)) cpSync(join(migrations, name), join(previous, name), { recursive: true });
    migrateApplication(connection, previous); connection.exec(seed);
    for (const [id, status, worker] of [["done", "completed", "worker-a"], ["failed", "failed", "worker-a"], ["cancelled", "cancelled", "worker-a"], ["skipped", "skipped", "worker-a"], ["queued", "queued", "worker-a"], ["running", "running", "worker-b"]]) {
      connection.prepare("INSERT INTO hv_subagent_runs(id,agent_id,subagent_id,request_id,source,task,config,status,result,created_at) VALUES (?,?,?,?, 'manual','Frozen assignment','{\"timeoutSeconds\":900}',?,'Saved result',123)").run(id!, worker === "worker-b" ? "b" : "a", worker!, id!, status!);
    }
    publish("done");
    connection.exec("INSERT INTO hv_worker_requests(id,agent_id,subagent_id,event_key,payload,created_at,run_id) VALUES ('request','a','worker-a','event','{}',1,'done')");
    expect(migrateApplication(connection).applied).toBe(1);
    const rows = connection.prepare("SELECT id,parent_run_id,child_label,instrument,phase,deadline_at,delivered_at,start_hash,config,result FROM hv_subagent_runs ORDER BY id").all();
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row).toMatchObject({ parent_run_id: null, child_label: null, instrument: null, phase: row.id === "queued" ? "queued" : row.id === "running" ? "executing" : "settled", deadline_at: null, delivered_at: null, start_hash: null, config: '{"timeoutSeconds":900}', result: "Saved result" });
    expect(connection.prepare("SELECT source_run_id FROM hv_memories").get()?.source_run_id).toBe("done");
    expect(connection.prepare("SELECT run_id FROM hv_worker_requests").get()?.run_id).toBe("done");
    expect(connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrateApplication(connection).applied).toBe(0);
  });

  it("allows concurrent children but retains one active top-level assignment per worker", () => {
    initialize(); run("parent"); run("btc", "parent"); run("eth", "parent", "running");
    expect(() => run("second-parent")).toThrow();
    expect(connection.prepare("SELECT phase FROM hv_subagent_runs WHERE id='btc'").get()?.phase).toBe("queued");
    for (const phase of ["executing", "waiting", "settled"]) connection.prepare("UPDATE hv_subagent_runs SET phase=? WHERE id='parent'").run(phase);
    expect(() => connection.exec("UPDATE hv_subagent_runs SET phase='invalid' WHERE id='parent'")).toThrow();
    connection.exec("UPDATE hv_subagent_runs SET status='completed',phase='settled' WHERE id='parent'");
    run("next-parent");
    expect(connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("rejects missing, forged, cross-worker, cross-Agent, self and nested parent links", () => {
    initialize(); run("parent"); run("child", "parent");
    expect(() => run("missing", "absent")).toThrow();
    expect(() => run("self", "self")).toThrow();
    expect(() => run("grandchild", "child")).toThrow();
    expect(() => run("wrong-worker", "parent", "queued", "a", "other-a")).toThrow();
    expect(() => run("wrong-agent", "parent", "queued", "b", "worker-b")).toThrow();
    expect(() => run("forged-agent", "parent", "queued", "b", "worker-a")).toThrow();
    run("other-parent", null, "queued", "a", "other-a");
    expect(() => connection.exec("UPDATE hv_subagent_runs SET parent_run_id='child' WHERE id='other-parent'")).toThrow();
    expect(() => connection.exec("UPDATE hv_subagent_runs SET parent_run_id='other-parent' WHERE id='parent'")).toThrow();
    expect(() => connection.exec("UPDATE hv_subagent_runs SET subagent_id='other-a' WHERE id='parent'")).toThrow();
    expect(() => connection.exec("UPDATE hv_subagent_runs SET agent_id='b' WHERE id='child'")).toThrow();
    expect(() => connection.exec("UPDATE hv_subagent_runs SET parent_run_id='other-parent' WHERE id='child'")).toThrow();
    expect(connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("counts all 32 children, including terminal children, for the fan-out limit", () => {
    initialize(); run("parent");
    for (let index = 0; index < 32; index++) run(`child-${index}`, "parent", index % 2 ? "completed" : "cancelled");
    expect(() => run("overflow", "parent")).toThrow("32");
    run("detached", null, "completed");
    expect(() => connection.exec("UPDATE hv_subagent_runs SET parent_run_id='parent' WHERE id='detached'")).toThrow("32");
    connection.exec("UPDATE hv_subagent_runs SET child_label='Renamed child' WHERE id='child-0'");
    expect(connection.prepare("SELECT count(*) AS count FROM hv_subagent_runs WHERE parent_run_id='parent'").get()?.count).toBe(32);
  });

  it("cascades child records when their parent is deleted", () => {
    initialize(); run("parent"); run("child", "parent"); run("sibling", "parent");
    connection.exec("INSERT INTO hv_subagent_run_contexts VALUES ('a','child','{}'); DELETE FROM hv_subagent_runs WHERE id='parent'");
    expect(connection.prepare("SELECT count(*) AS count FROM hv_subagent_runs").get()?.count).toBe(0);
    expect(connection.prepare("SELECT count(*) AS count FROM hv_subagent_run_contexts").get()?.count).toBe(0);
    expect(connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("retains evidence deletion protection while safely cascading a populated Agent", () => {
    initialize(); run("parent"); run("child", "parent"); publish("child");
    connection.exec(`INSERT INTO hv_worker_requests(id,agent_id,subagent_id,event_key,payload,created_at,run_id) VALUES ('request','a','worker-a','event','{}',1,'parent');
      INSERT INTO hv_order_requests(id,agent_id,account,request_key,kind,input,created_at) VALUES ('order','a','account','order','submit','{}',1);
      INSERT INTO hv_order_request_provenance VALUES ('order','a','worker-a','child',1,2);`);
    expect(() => connection.exec("DELETE FROM hv_subagent_runs WHERE id='parent'")).toThrow();
    expect(connection.prepare("SELECT count(*) AS count FROM hv_subagent_runs").get()?.count).toBe(2);
    connection.exec("UPDATE hv_agents SET state='stopping' WHERE id='a'; UPDATE hv_agents SET state='stopped' WHERE id='a'; DELETE FROM hv_agents WHERE id='a'");
    for (const table of ["hv_subagent_runs", "hv_memories", "hv_worker_requests", "hv_order_request_provenance"]) expect(connection.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count).toBe(0);
    expect(connection.prepare("SELECT count(*) AS count FROM hv_agents").get()?.count).toBe(1);
    expect(connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
