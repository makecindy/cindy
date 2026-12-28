const TASK_DISPATCH = /(?:^|:|_)(?:send_to_session|create_workers?|send_to_worker|interrupt_worker)$/;
const RECEIPT_DEPTH = 5;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isSendToSessionCall(toolName: string, input: unknown): boolean {
  if (/send_to_session$/.test(toolName)) return true;
  if (!/call_tool$/.test(toolName)) return false;
  return record(typeof input === 'string' ? readJson(input) : input)?.name === 'send_to_session';
}

export function isTaskDispatchCall(toolName: string, input: unknown): boolean {
  if (TASK_DISPATCH.test(toolName)) return true;
  if (!/call_tool$/.test(toolName)) return false;
  const envelope = record(typeof input === 'string' ? readJson(input) : input);
  return [envelope?.name, envelope?.tool, record(envelope?.args)?.name].some(name => typeof name === 'string' && TASK_DISPATCH.test(name));
}

export function readDispatchReceipt(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > RECEIPT_DEPTH) return null;
  if (typeof value === 'string') {
    const text = value.trim().replace(/^<tool_use_error>|<\/tool_use_error>$/g, '');
    const whole = readJson(text);
    if (whole !== undefined) return typeof whole === 'string' && whole === text ? null : readDispatchReceipt(whole, depth + 1);
    for (const line of text.split('\n')) {
      const candidate = line.trim();
      const found = candidate.startsWith('{') && candidate !== text ? readDispatchReceipt(candidate, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const part of value) {
      const found = readDispatchReceipt(part, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const fields = record(value);
  if (!fields) return null;
  if (typeof fields.ok === 'boolean') return fields;
  return readDispatchReceipt(fields.text ?? fields.content, depth + 1);
}

function failedPart(value: unknown): boolean {
  const part = record(value);
  return part?.ok === false || (typeof part?.status === 'string' && part.status !== 'created');
}

export function dispatchNeedsAttention(content: unknown): boolean {
  const receipt = readDispatchReceipt(content);
  if (receipt?.ok !== true || receipt.reply_access_prompt === true) return true;
  return Array.isArray(receipt.results) && receipt.results.some(failedPart);
}

export function isFailedDispatchResult(toolName: string, input: unknown, content: unknown): boolean {
  return isTaskDispatchCall(toolName, input) && content !== '' && content != null && dispatchNeedsAttention(content);
}

export function toolCallNeedsAttention(call: {
  toolName: string;
  input: unknown;
  result: unknown;
  isError?: boolean;
}): boolean {
  if (isTaskDispatchCall(call.toolName, call.input)) return call.isError === true || dispatchNeedsAttention(call.result);
  if (!/call_tool$/.test(call.toolName) || call.input != null) return false;
  return call.isError === true || readDispatchReceipt(call.result)?.ok === false;
}
