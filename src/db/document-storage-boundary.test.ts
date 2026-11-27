import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const source = fileURLToPath(new URL("../", import.meta.url));

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  }))).flat();
}

it("keeps SQL drivers and SQL migrations outside application code and fixtures", async () => {
  // Pi Durable may use SQLite internally. Its public storage adapter is allowed.
  const violations: string[] = [];
  for (const path of await files(source)) {
    if (path.endsWith(".sql")) violations.push(relative(source, path));
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = await readFile(path, "utf8");
    const driverImports = code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](node:sqlite|better-sqlite3|drizzle-orm|drizzle-kit)(?:["'/])/g);
    for (const match of driverImports) {
      // Only the connection owner can construct the raw driver. It must hand
      // the connection to Pi's public adapter without executing raw queries.
      if (match[1] !== "node:sqlite" || path !== join(source, "db/database.ts")) violations.push(relative(source, path));
    }
  }
  expect(violations.sort()).toEqual([]);
});

it("limits the raw connection owner to construction and cleanup", async () => {
  const code = await readFile(join(source, "db/database.ts"), "utf8");
  expect(code).toMatch(/new DatabaseSync\(/);
  expect(code).toMatch(/new NodeSqliteDatabase\(connection\)/);
  expect(code).not.toMatch(/\.(?:prepare|exec|run|runCounted|all|get|transaction)\s*\(/);
  expect(code).not.toMatch(/\bPRAGMA\b/i);
});
