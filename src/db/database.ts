import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/**
 * Open Pi's native queued adapter without changing SQLite's durability defaults.
 * Official Node builds use SQLite DEFAULT_SYNCHRONOUS=2 (FULL). Fresh profiles
 * use the default rollback journal, not WAL. Do not use openNodeSqliteDatabase:
 * that helper changes synchronous to NORMAL. Domain access uses documents only.
 */
export async function openDatabase(path: string): Promise<NodeSqliteDatabase> {
  if (path !== ":memory:") await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const connection = new DatabaseSync(path, { timeout: 5_000, enableForeignKeyConstraints: true });
  try {
    return new NodeSqliteDatabase(connection);
  } catch (error) {
    connection.close();
    throw error;
  }
}
