/** Host-captured origin, independent of the optional model-authored decision reference. */
export type OrderRequestProvenance = { requestId: string; agentId: string; producerSubagentId: string; sourceRunId: string | null; conversationId: number; toolTaskId: number };
