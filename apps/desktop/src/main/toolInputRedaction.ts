import { parseBrowserProxyServer } from '@cindy/browser-control-runtime';

const REDACTED_PROXY_SERVER = '[REDACTED]';

function redactProxyServerInput(value: unknown): unknown {
  if (typeof value !== 'string') return REDACTED_PROXY_SERVER;
  try {
    parseBrowserProxyServer(value);
    return value;
  } catch {
    return REDACTED_PROXY_SERVER;
  }
}

function redactBrowserCallArgs(args: unknown): unknown {
  if (typeof args === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return args.includes('proxyServer') ? REDACTED_PROXY_SERVER : args;
    }
    const redacted = redactBrowserCallArgs(parsed);
    return redacted === parsed ? args : JSON.stringify(redacted);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, 'proxyServer')) return args;
  const proxyServer = redactProxyServerInput(record.proxyServer);
  return proxyServer === record.proxyServer ? args : { ...record, proxyServer };
}

const PROXY_SERVER_CARRYING_TOOLS = new Set([
  'browser',
  'cindy_browser',
  'cindy_mcp_call_tool',
  'mcp__cindy_browser__call_tool',
  'mcp:cindy_browser:call_tool',
  'mcp:cindy_browser',
]);

function mayCarryProxyServer(toolName: string): boolean {
  return PROXY_SERVER_CARRYING_TOOLS.has(toolName);
}

export function redactToolInputForUntrustedBoundary(toolName: string, input: unknown): unknown {
  if (toolName !== '' && !mayCarryProxyServer(toolName)) return input;
  if (typeof input === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      return input.includes('proxyServer') ? REDACTED_PROXY_SERVER : input;
    }
    const redacted = redactToolInputForUntrustedBoundary('', parsed);
    return redacted === parsed ? input : JSON.stringify(redacted);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  let redacted: Record<string, unknown> = record;
  if (Object.prototype.hasOwnProperty.call(record, 'proxyServer')) {
    const proxyServer = redactProxyServerInput(record.proxyServer);
    if (proxyServer !== record.proxyServer) redacted = { ...redacted, proxyServer };
  }
  for (const field of ['toolParams', 'toolParamsDisplay'] as const) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
    const redactedField = redactToolInputForUntrustedBoundary('', record[field]);
    if (redactedField !== record[field]) redacted = { ...redacted, [field]: redactedField };
  }
  if (record.name === 'browser') {
    for (const field of ['args', 'args2'] as const) {
      if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
      const redactedArgs = redactBrowserCallArgs(record[field]);
      if (redactedArgs !== record[field]) redacted = { ...redacted, [field]: redactedArgs };
    }
  } else if (record.server === 'cindy_browser' && record.tool === 'call_tool') {
    const redactedArgs = redactToolInputForUntrustedBoundary('', record.args);
    if (redactedArgs !== record.args) redacted = { ...redacted, args: redactedArgs };
  }
  return redacted;
}
