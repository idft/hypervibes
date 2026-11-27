import type { SharedDatabase } from "../db/shared-database.js";
import { insertAgent } from "../db/agent-schema.js";
export async function seedIndicatorAgents(database: SharedDatabase) {
  await database.documents(async (tx) => {
    for (const id of ["a", "b"]) await insertAgent(tx, { id, userId: "owner", name: id, creationRequestId: id, state: "ready", enabled: true, conversationId: null, initialProvider: null, initialModelId: null, error: null, tradingAccountAddress: null, createdAt: 0, updatedAt: 0 });
  });
}
