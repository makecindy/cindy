/** Optional same-account diagnostics; never authorization, message identity or a device clock. */
export const TASK_TRACE_CONTEXT_CAPABILITY = 'task-trace-context-v1';
export interface TaskTraceContext { version: 1; traceId: string; spanId: string }
export function readTaskTraceContext(value: unknown): TaskTraceContext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 3 || row.version !== 1
    || typeof row.traceId !== 'string' || !/^[a-f0-9]{32}$/.test(row.traceId) || /^0+$/.test(row.traceId)
    || typeof row.spanId !== 'string' || !/^[a-f0-9]{16}$/.test(row.spanId) || /^0+$/.test(row.spanId)) return;
  return { version: 1, traceId: row.traceId, spanId: row.spanId };
}
