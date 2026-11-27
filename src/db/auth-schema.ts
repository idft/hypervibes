import { sha256, stringToHex } from "viem";
import { defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { copyDocumentValue } from "./document-value.js";

/** Better Auth values at the document boundary. Dates use ISO strings. */
export type AuthRecord = { [field: string]: string | number | boolean | null };
export const authModels = ["hvUsers", "hvSessions", "hvAuthAccounts", "hvAuthVerifications", "hvWalletAddresses"] as const;
export const authRecords = defineDocFamily<{ ids: string[]; unique: Record<string, string>; lookup: Record<string, string[]>; expiry: { id: string; at: number }[] }, null>({
  kind: "auth.index", version: 1, scope: "session", family: true,
  initial: () => ({ ids: [], unique: {}, lookup: {}, expiry: [] }), checkpointWhen: () => true,
});
export const authRecord = defineDocFamily<{ value: AuthRecord | null }, null>({
  kind: "auth.record", version: 1, scope: "session", family: true,
  initial: () => ({ value: null }), checkpointWhen: () => true,
});
export const authRecordKey = (model: string, id: string) => JSON.stringify([model, id]);
export const authLookupFields = ["userId", "identifier", "address", "accountId", "providerId"];
export const authUniqueFields = (model: string) => model === "hvUsers" ? ["email"] : model === "hvSessions" ? ["token"] : [];
export const authUniqueKey = (field: string, value: unknown) => sha256(stringToHex(JSON.stringify([field, value]))).slice(2);
export async function readAuthRecords(tx: Tx, model: string, lookup?: { field: string; value: string }): Promise<AuthRecord[]> {
  const index = await tx.doc(authRecords, model, null);
  const rows: AuthRecord[] = [];
  const ids = lookup ? index.lookup[authUniqueKey(lookup.field, lookup.value)] ?? [] : index.ids;
  for (const id of ids) {
    const row = (await tx.doc(authRecord, authRecordKey(model, id), null)).value;
    if (row) rows.push(copyDocumentValue(row));
  }
  return rows;
}
export async function putAuthRecord(tx: Tx, model: string, value: AuthRecord) {
  const id = String(value.id);
  const index = await tx.doc(authRecords, model, null);
  for (const field of authUniqueFields(model)) {
    const owner = index.unique[authUniqueKey(field, value[field])];
    if (owner && owner !== id) throw new Error(`Duplicate auth ${field}`);
  }
  const record = await tx.doc(authRecord, authRecordKey(model, id), null);
  if (record.value) {
    for (const field of authUniqueFields(model)) delete index.unique[authUniqueKey(field, record.value[field])];
    for (const field of authLookupFields) {
      const key = authUniqueKey(field, record.value[field]);
      if (index.lookup[key]) index.lookup[key] = index.lookup[key]!.filter((candidate) => candidate !== id);
      if (index.lookup[key]?.length === 0) delete index.lookup[key];
    }
  }
  for (const field of authUniqueFields(model)) index.unique[authUniqueKey(field, value[field])] = id;
  for (const field of authLookupFields) if (value[field] != null) {
    const key = authUniqueKey(field, value[field]);
    if (!index.lookup[key]) index.lookup[key] = [];
    index.lookup[key]!.push(id);
  }
  if (!index.ids.includes(id)) index.ids.push(id);
  const previousExpiry = index.expiry.findIndex((entry) => entry.id === id);
  if (previousExpiry >= 0) index.expiry.splice(previousExpiry, 1);
  const at = typeof value.expiresAt === "string" || typeof value.expiresAt === "number" ? new Date(value.expiresAt).getTime() : NaN;
  if (Number.isFinite(at)) {
    let low = 0, high = index.expiry.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (index.expiry[middle]!.at <= at) low = middle + 1;
      else high = middle;
    }
    index.expiry.splice(low, 0, { id, at });
  }
  record.value = copyDocumentValue(value);
}
/** Retire at most `limit` expired records, without reading any live bearer records. */
export async function pruneExpiredAuthRecords(tx: Tx, model: string, now: number, limit: number) {
  const index = await tx.doc(authRecords, model, null);
  let count = 0;
  while (count < limit && index.expiry[0] && index.expiry[0].at < now) {
    await deleteAuthRecord(tx, model, index.expiry[0].id);
    count++;
  }
  return count;
}
export async function deleteAuthRecord(tx: Tx, model: string, id: string) {
  const index = await tx.doc(authRecords, model, null);
  const record = await tx.doc(authRecord, authRecordKey(model, id), null);
  if (record.value) {
    for (const field of authUniqueFields(model)) delete index.unique[authUniqueKey(field, record.value[field])];
    for (const field of authLookupFields) {
      const key = authUniqueKey(field, record.value[field]);
      if (index.lookup[key]) index.lookup[key] = index.lookup[key]!.filter((candidate) => candidate !== id);
      if (index.lookup[key]?.length === 0) delete index.lookup[key];
    }
  }
  const expiration = index.expiry.findIndex((entry) => entry.id === id);
  if (expiration >= 0) index.expiry.splice(expiration, 1);
  const position = index.ids.indexOf(id);
  if (position >= 0) index.ids.splice(position, 1);
  await tx.retireDoc(authRecord, authRecordKey(model, id));
  if (model === "hvUsers") for (const child of ["hvSessions", "hvAuthAccounts", "hvWalletAddresses"]) {
    for (const row of await readAuthRecords(tx, child)) if (row.userId === id) await deleteAuthRecord(tx, child, String(row.id));
  }
}
