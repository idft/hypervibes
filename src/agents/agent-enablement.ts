import type { Tx } from "@earendil-works/pi-durable";
import { getAgent } from "../db/agent-schema.js";
import type { SharedDatabase } from "../db/shared-database.js";
import { AgentError } from "./agent-input.js";

/** Execution permission is independent of initialization/deletion lifecycle. */
export async function agentExecutable(database: SharedDatabase | Tx, id: string): Promise<boolean> {
  if ("documents" in database) return database.documents((tx) => agentExecutable(tx, id));
  const agent = await getAgent(database, id);
  return agent?.enabled === true && agent.state === "ready";
}
export async function assertAgentExecutable(database: SharedDatabase | Tx, id: string): Promise<void> {
  if (!await agentExecutable(database, id)) throw new AgentError("Agent is disabled or unavailable. Enable it before starting work.", 409);
}
