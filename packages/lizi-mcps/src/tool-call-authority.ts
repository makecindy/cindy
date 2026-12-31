import { controlErrorPayload, type errorPayload } from './xdt-helper/_payload.js';

export type ToolCallAuthorization =
  | { ok: true; run?<T>(operation: () => Promise<T>): Promise<T> }
  | { ok: false; errorCode: string; message: string };

export type HostToolCaller =
  | { kind: 'task'; sessionId: string | undefined }
  | { kind: 'plugin'; pluginId: string; dataOwnerId: string | null; ownerGeneration: number };

export type ToolCallAuthorizer = (input: {
  sessionId: string | undefined;
  sessionInstanceId?: string;
  caller?: HostToolCaller;
  server: 'cindy_helper' | 'cindy_scheduler' | 'cindy_orca' | 'cindy_docs' | 'cindy_ssh';
  tool: string;
  args: unknown;
}) => Promise<ToolCallAuthorization>;

export async function withToolCallAuthority<T>(
  authorize: ToolCallAuthorizer | undefined,
  input: Parameters<ToolCallAuthorizer>[0],
  operation: () => Promise<T>,
): Promise<T | ReturnType<typeof errorPayload>> {
  if (!authorize) return operation();
  let decision: ToolCallAuthorization;
  try {
    decision = await authorize(input);
  } catch {
    decision = { ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: '暂时无法确认这次调用的权限，请稍后重试。' };
  }
  if (!decision.ok) return controlErrorPayload(decision);
  return decision.run ? decision.run(operation) : operation();
}
