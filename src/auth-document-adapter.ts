import { copyDocumentValue } from "./db/document-value.js";
import { createAdapterFactory, type CustomAdapter } from "better-auth/adapters";
import { authModels, authRecords, authRecord, authRecordKey, authUniqueFields, authLookupFields, authUniqueKey, putAuthRecord, deleteAuthRecord, type AuthRecord } from "./db/auth-schema.js";
import type { ApplicationDatabase } from "./db/shared-database.js";

type Predicate = Parameters<CustomAdapter["findOne"]>[0]["where"][number];
function matches(record: AuthRecord, where: Predicate[] = []) {
  const test = (condition: Predicate) => {
    let actual = record[condition.field];
    let value: unknown = condition.value;
    if (condition.mode === "insensitive") {
      if (typeof actual === "string") actual = actual.toLowerCase();
      if (typeof value === "string") value = value.toLowerCase();
      if (Array.isArray(value)) value = value.map((item) => typeof item === "string" ? item.toLowerCase() : item);
    }
    switch (condition.operator) {
      case "eq": return actual === value;
      case "ne": return actual !== value;
      case "in": return Array.isArray(value) && value.some((item: unknown) => item === actual);
      case "not_in": return Array.isArray(value) && !value.some((item: unknown) => item === actual);
      case "contains": return typeof actual === "string" && typeof value === "string" && actual.includes(value);
      case "starts_with": return typeof actual === "string" && typeof value === "string" && actual.startsWith(value);
      case "ends_with": return typeof actual === "string" && typeof value === "string" && actual.endsWith(value);
      case "lt": return (typeof actual === "number" || typeof actual === "string") && (typeof value === "number" || typeof value === "string") && actual < value;
      case "lte": return (typeof actual === "number" || typeof actual === "string") && (typeof value === "number" || typeof value === "string") && actual <= value;
      case "gt": return (typeof actual === "number" || typeof actual === "string") && (typeof value === "number" || typeof value === "string") && actual > value;
      case "gte": return (typeof actual === "number" || typeof actual === "string") && (typeof value === "number" || typeof value === "string") && actual >= value;
      default: throw new Error(`Unsupported auth predicate: ${condition.operator}`);
    }
  };
  const and = where.filter((item) => item.connector !== "OR");
  const or = where.filter((item) => item.connector === "OR");
  return (and.length > 0 && and.every(test)) || or.some(test) || where.length === 0;
}
function encode(value: unknown): AuthRecord {
  return JSON.parse(JSON.stringify(value)) as AuthRecord;
}
/** Every operation, including single-use verification consumption, owns one native commit. */
export function documentAuthAdapter(database: ApplicationDatabase) {
  return createAdapterFactory({
    config: { adapterId: "durable-documents", adapterName: "Durable documents", supportsDates: false, supportsJSON: false, supportsBooleans: true, transaction: false },
    adapter: () => {
      const records = async <T>(model: string, action: (rows: Record<string, AuthRecord>) => T | Promise<T>, where?: Predicate[]) => {
        if (!authModels.includes(model as typeof authModels[number])) throw new Error(`Unknown auth model: ${model}`);
        return database.documents(async (tx) => {
          const index = await tx.doc(authRecords, model, null);
          const direct = where?.every((clause) => clause.connector !== "OR") ? where.find((clause) =>
            clause.operator === "eq" && clause.mode !== "insensitive" && (clause.field === "id" || authUniqueFields(model).includes(clause.field) || authLookupFields.includes(clause.field))) : undefined;
          const uniqueId = direct ? direct.field === "id" ? String(direct.value) : index.unique[authUniqueKey(direct.field, direct.value)] : undefined;
          const ids = direct ? uniqueId ? [uniqueId] : [...(index.lookup[authUniqueKey(direct.field, direct.value)] ?? [])] : [...index.ids];
          const rows: Record<string, AuthRecord> = {};
          for (const id of ids) {
            const record = (await tx.doc(authRecord, authRecordKey(model, id), null)).value;
            if (record) rows[id] = copyDocumentValue(record);
          }
          const before = copyDocumentValue(rows);
          const result = await action(rows);
          for (const id of Object.keys(before)) if (!rows[id]) await deleteAuthRecord(tx, model, id);
          for (const [id, row] of Object.entries(rows)) if (JSON.stringify(row) !== JSON.stringify(before[id])) await putAuthRecord(tx, model, row);
          return result;
        });
      };
      const adapter: CustomAdapter = {
        create: ({ model, data }) => database.documents(async (tx) => {
          if (!authModels.includes(model as typeof authModels[number])) throw new Error(`Unknown auth model: ${model}`);
          const row = encode(data);
          const id = String(row.id);
          if ((await tx.doc(authRecord, authRecordKey(model, id), null)).value) throw new Error("Duplicate auth identity");
          await putAuthRecord(tx, model, row);
          return copyDocumentValue(row) as typeof data;
        }),
        findOne: <T>({ model, where }: Parameters<CustomAdapter["findOne"]>[0]) => records(model, (rows) => copyDocumentValue(Object.values(rows).find((row) => matches(row, where)) ?? null) as T | null, where),
        findMany: <T>({ model, where, limit, offset = 0, sortBy }: Parameters<CustomAdapter["findMany"]>[0]) => records(model, (rows) => {
          const values = Object.values(rows).filter((row) => matches(row, where));
          if (sortBy) values.sort((a, b) => {
            const x = a[sortBy.field], y = b[sortBy.field];
            const order = x === y ? 0 : x == null ? -1 : y == null ? 1 : x < y ? -1 : 1;
            return sortBy.direction === "asc" ? order : -order;
          });
          return copyDocumentValue(values.slice(offset, offset + limit)) as T[];
        }, where),
        count: ({ model, where }) => records(model, (rows) => Object.values(rows).filter((row) => matches(row, where)).length, where),
        update: <T>({ model, where, update }: Parameters<CustomAdapter["update"]>[0]) => records(model, (rows) => {
          const row = Object.values(rows).find((row) => matches(row, where));
          if (!row) return null;
          Object.assign(row, encode(update));
          return copyDocumentValue(row) as T;
        }, where),
        updateMany: ({ model, where, update }) => records(model, (rows) => {
          let count = 0;
          for (const row of Object.values(rows)) if (matches(row, where)) { Object.assign(row, encode(update)); count++; }
          return count;
        }, where),
        delete: ({ model, where }) => records(model, (rows) => {
          for (const [id, row] of Object.entries(rows)) if (matches(row, where)) delete rows[id];
        }, where),
        deleteMany: ({ model, where }) => records(model, (rows) => {
          let count = 0;
          for (const [id, row] of Object.entries(rows)) if (matches(row, where)) { delete rows[id]; count++; }
          return count;
        }, where),
        consumeOne: <T>({ model, where }: Parameters<NonNullable<CustomAdapter["consumeOne"]>>[0]) => records(model, (rows) => {
          const entry = Object.entries(rows).find(([, row]) => matches(row, where));
          if (!entry) return null;
          const [id, row] = entry;
          const result = copyDocumentValue(row);
          delete rows[id];
          return result as T;
        }, where),
      };
      return adapter;
    },
  });
}
