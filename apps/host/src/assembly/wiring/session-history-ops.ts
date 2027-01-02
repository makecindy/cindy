import { createCrossAgentExecutor, type CrossAgentServices } from '../../agent/wave4/crossAgentCore.js';

export type SessionHistoryOpsServices = CrossAgentServices;

export function wireSessionHistoryOps(ports: SessionHistoryOpsServices) {
  return { crossAgent: createCrossAgentExecutor(ports) };
}
