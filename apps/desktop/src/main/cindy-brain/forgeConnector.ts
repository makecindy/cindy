import { forgeConnectorInputSchema } from 'cindy-tools';
import { isBlockedHostnameOrIp } from '@cindy/browser-control-runtime/ssrf-runtime';

type Connector = ReturnType<typeof forgeConnectorInputSchema.parse>;
type ConnectorAuth = NonNullable<Connector['auth']>;
type Injection = { header: string; format: string; hosts: string[] };

export interface ForgeConnectorRecipe {
  manifest: Record<string, unknown>;
  files: Record<string, string>;
  bundle?: { path: string; sha256: string };
  draft: Record<string, unknown>;
}

type ConnectorFailure = {
  ok: false;
  errorCode: 'INVALID_INPUT' | 'CONNECTOR_METADATA_INCOMPLETE';
  message: string;
  missingFields?: string[];
};

function invalid(message: string): ConnectorFailure {
  return { ok: false, errorCode: 'INVALID_INPUT', message };
}

function missingFields(input: Connector): string[] {
  const { auth, bundle, endpoint, evidence, kind, tools } = input;
  const fields: Record<string, unknown> = { evidence, tools: tools?.length, auth };
  if (kind === 'mcp' || auth?.kind === 'oauth') fields.endpoint = endpoint;
  if (kind === 'cli') {
    fields['bundle.path'] = bundle?.path;
    fields['bundle.sha256'] = bundle?.sha256;
  }
  if (auth) fields['auth.evidence'] = auth.evidence;
  if (auth?.kind === 'api-key' && kind === 'mcp') {
    fields['auth.header'] = auth.header;
    fields['auth.scheme'] = auth.scheme;
  }
  if (auth?.kind === 'oauth') {
    fields['auth.authorizeUrl'] = auth.authorizeUrl;
    fields['auth.tokenUrl'] = auth.tokenUrl;
    fields['auth.clientId'] = auth.clientId;
    fields['auth.scopes'] = auth.scopes;
  }
  return Object.keys(fields).filter(key => !fields[key]);
}

function publicHttpsUrl(value: string): URL | null {
  if (!value.startsWith('https://') || /[\s\\?#]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/.test(url.hostname)
      || isBlockedHostnameOrIp(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

function validEvidenceReference(reference: string): boolean {
  const [location, fragment, extra] = reference.split('#');
  if (!location || extra !== undefined || (fragment !== undefined && !/^[\w./~:-]+$/.test(fragment))) return false;
  return publicHttpsUrl(location) !== null ||
    /^[\w@-]+(?:[./][\w@-]+)*$/.test(location);
}

function cliMainSource(targets: Record<string, string>): string {
  return `const targets = ${JSON.stringify(targets)};

cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'tool-call' || !Object.hasOwn(targets, msg.tool)) return;
  let response;
  try {
    response = await cindy.node.request({
      method: targets[msg.tool],
      params: msg.args,
      callId: msg.callId,
      cancelWithCall: true
    });
  } catch {}
  const failures = {
    INVALID_REQUEST: 'The CLI operation rejected the input.',
    PERMISSION_DENIED: 'Cindy did not authorize the CLI operation.',
    HOST_INJECTION_REQUIRED: 'This connection requires Host network injection.',
    PROTOCOL_ERROR: 'The CLI adapter reported an RPC error.',
    TIMEOUT: 'The CLI operation timed out. Check its outcome before retrying.'
  };
  const code = response?.errorCode;
  const known = Object.hasOwn(failures, code);
  await cindy.send(response?.ok
    ? { type: 'tool-result', callId: msg.callId, ok: true, result: response.result }
    : { type: 'tool-result', callId: msg.callId, ok: false,
        errorCode: known ? code : 'CONNECTOR_REQUEST_FAILED',
        message: known ? failures[code] : 'The CLI operation did not return a successful result.' });
});
`;
}

function mcpMainSource(endpoint: string, targets: Record<string, string>): string {
  return `const endpoint = ${JSON.stringify(endpoint)};
const targets = ${JSON.stringify(targets)};
const protocolVersion = '2025-11-25';
const supportedVersions = new Set([protocolVersion, '2025-06-18', '2025-03-26']);

const failures = {
  NETWORK_TIMEOUT: 'The MCP request timed out. Check its outcome before retrying.',
  MCP_ACCESS_DENIED: 'The MCP service denied access. Check the connected account and its permissions.',
  MCP_RATE_LIMITED: 'The MCP service is rate limiting requests.',
  MCP_INVALID_PARAMS: 'The MCP service rejected the tool arguments.',
  MCP_TOOL_ERROR: 'The MCP service reported a tool error.',
  MCP_UNSUPPORTED_VERSION: 'The MCP service selected an unsupported protocol version.'
};

function requireSuccess(response) {
  if (!response.ok) throw new Error(response.errorCode === 'NETWORK_TIMEOUT' ? 'NETWORK_TIMEOUT' : '');
  if (response.status === 401 || response.status === 403) throw new Error('MCP_ACCESS_DENIED');
  if (response.status === 429) throw new Error('MCP_RATE_LIMITED');
  if (response.status < 200 || response.status >= 300) throw new Error();
}

function rpcResult(response, id) {
  requireSuccess(response);
  if (response.truncated || typeof response.body !== 'string') throw new Error();
  const isEventStream = response.headers?.['content-type']?.split(';')[0] === 'text/event-stream';
  const messages = isEventStream
    ? response.body.split(/\\r?\\n\\r?\\n/).map(event => event.split(/\\r?\\n/)
        .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\\n')).filter(Boolean)
    : [response.body];
  for (const text of messages) {
    const message = JSON.parse(text);
    if (message?.jsonrpc === '2.0' && message.id === id && Object.hasOwn(message, 'result')) {
      return message.result;
    }
    if (message?.jsonrpc === '2.0' && message.id === id && message.error) {
      throw new Error(id === 2 && message.error.code === -32602 ? 'MCP_INVALID_PARAMS' : '');
    }
  }
  throw new Error('MCP response is incomplete');
}

async function callMcp(msg) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = (method, params, id) => cindy.fetch({
    url: endpoint, method: 'POST', headers, callId: msg.callId,
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id })
  });
  const init = await post('initialize', {
    protocolVersion, capabilities: {}, clientInfo: { name: 'Cindy', version: '1.0.0' }
  }, 1);
  if (init.ok && init.status >= 200 && init.status < 300 && init.headers?.['mcp-session-id']) {
    headers['mcp-session-id'] = init.headers['mcp-session-id'];
  }
  try {
    const initialized = rpcResult(init, 1);
    if (!supportedVersions.has(initialized?.protocolVersion)) throw new Error('MCP_UNSUPPORTED_VERSION');
    headers['mcp-protocol-version'] = initialized.protocolVersion;
    const ack = await post('notifications/initialized');
    requireSuccess(ack);
    const result = rpcResult(await post('tools/call', {
      name: targets[msg.tool], arguments: msg.args
    }, 2), 2);
    if (result?.isError) throw new Error('MCP_TOOL_ERROR');
    if (!result) throw new Error();
    return result;
  } finally {
    if (headers['mcp-session-id']) {
      await cindy.fetch({
        url: endpoint, method: 'DELETE', headers, callId: msg.callId, timeoutMs: 1000
      }).catch(() => {});
    }
  }
}

cindy.onHostMessage(async function (msg) {
  if (msg.type !== 'tool-call' || !Object.hasOwn(targets, msg.tool)) return;
  let result;
  try {
    result = await callMcp(msg);
  } catch (error) {
    const code = error?.message;
    const known = Object.hasOwn(failures, code);
    await cindy.send({ type: 'tool-result', callId: msg.callId, ok: false,
      errorCode: known ? code : 'CONNECTOR_REQUEST_FAILED',
      message: known ? failures[code] : 'The MCP operation did not return a successful result.' });
    return;
  }
  await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
});
`;
}

function authLabel(auth: ConnectorAuth): string {
  return auth.kind === 'oauth' ? 'OAuth account' : 'API key';
}

function settingsSource(auth: ConnectorAuth): string {
  const instructions = auth.kind === 'oauth'
    ? 'Use the Cindy connection card in a task to connect or reconnect your account.'
    : 'Use the Cindy connection card in a task to save or replace your API key.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${authLabel(auth)}</title></head>
<body><p>${instructions}</p></body></html>
`;
}

export function prepareForgeConnector(raw: unknown):
  | { ok: true; recipe: ForgeConnectorRecipe }
  | ConnectorFailure {
  const parsed = forgeConnectorInputSchema.safeParse(raw);
  if (!parsed.success) return invalid('Connector metadata does not match the recipe. See Forge guide §7.5.');
  const { auth, bundle, endpoint, evidence, kind, tools } = parsed.data;
  const missing = missingFields(parsed.data);
  if (missing.length > 0 || !auth?.evidence || !evidence || !tools) {
    return {
      ok: false, errorCode: 'CONNECTOR_METADATA_INCOMPLETE',
      message: `Provide declared connector metadata for: ${missing.join(', ')}.`,
      missingFields: missing,
    };
  }
  if (![evidence, auth.evidence].every(item => validEvidenceReference(item.reference))) {
    return invalid('Use a public HTTPS documentation URL or an author file and section as evidence.');
  }
  if (tools.some(tool => tool.inputSchema.type !== 'object')) {
    return invalid('Each connector tool must declare an object input schema.');
  }
  const isCli = kind === 'cli';
  if ((!isCli && bundle) || (isCli && auth.kind !== 'oauth' && endpoint) ||
      (isCli && auth.kind === 'api-key' && (auth.header || auth.scheme))) {
    return invalid('The source transport and credential delivery fields must match. See Forge guide §7.5.');
  }
  const endpointUrl = endpoint ? publicHttpsUrl(endpoint) : null;
  if (endpoint && !endpointUrl) return invalid('The endpoint must be a public HTTPS URL without credentials, query, fragment or a custom port.');
  const hosts = endpointUrl ? [endpointUrl.hostname] : [];
  const key = auth.kind === 'oauth' ? 'oauth_account' : 'api_key';
  const label = authLabel(auth);
  const secrets: Array<{ key: string; label: string; inject: Injection; source?: 'oauth'; oauth?: object }> = [];
  if (auth.kind === 'api-key' && !isCli) {
    secrets.push({ key, label, inject: {
      header: auth.header!, format: auth.scheme === 'bearer' ? 'Bearer {value}' : '{value}', hosts: [...hosts],
    } });
  }
  if (auth.kind === 'oauth') {
    const authorize = publicHttpsUrl(auth.authorizeUrl!);
    const token = publicHttpsUrl(auth.tokenUrl!);
    if (!authorize || !token || (auth.resource !== undefined && !publicHttpsUrl(auth.resource))) {
      return invalid('OAuth endpoints and resource must be public HTTPS URLs without credentials, query, fragment or a custom port.');
    }
    secrets.push({
      key, label, source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}', hosts: [...hosts] },
      oauth: {
        authorizeUrl: authorize.href,
        tokenUrl: token.href,
        clientId: auth.clientId,
        scopes: auth.scopes,
        pkce: true,
        ...(auth.resource !== undefined ? { extraAuthorizeParams: { resource: auth.resource } } : {}),
        ...(auth.redirectPort !== undefined ? { redirectPort: auth.redirectPort } : {}),
        ...(auth.scopeDelimiter !== undefined ? { scopeDelimiter: auth.scopeDelimiter } : {}),
      },
    });
    hosts.push(authorize.hostname, token.hostname);
  }
  const targets = Object.fromEntries(tools.map(tool => [tool.name, tool.target ?? tool.name]));
  const node = isCli ? {
    entry: 'node/connector.cjs', protocol: 'json-rpc-stdio', lifecycle: 'on-demand',
    ...(auth.kind !== 'none' ? { secretBindings: [{
      key: auth.kind === 'oauth' ? 'access_token' : key, label,
      methods: [...new Set(Object.values(targets))],
      ...(auth.kind === 'oauth' ? { oauthSecret: key } : {}),
    }] } : {}),
  } : undefined;
  const network = hosts.length ? {
    hosts: [...new Set(hosts)],
    ...(secrets.length ? { secrets } : {}),
  } : undefined;
  const files: Record<string, string> = {
    'main.js': isCli ? cliMainSource(targets) : mcpMainSource(endpointUrl!.href, targets),
  };
  if (auth.kind !== 'none') files['settings.html'] = settingsSource(auth);
  return {
    ok: true,
    recipe: {
      manifest: {
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })),
        ...(network ? { network } : {}),
        ...(node ? { node } : {}),
        ...(auth.kind !== 'none' ? { settingsHtml: 'settings.html', setup: { requires: [{ anyOf: [`secret:${key}`] }] } } : {}),
      },
      files,
      ...(isCli ? { bundle: { path: bundle!.path!, sha256: bundle!.sha256! } } : {}),
      draft: {
        source: kind, evidence, ...(endpointUrl ? { endpoint: endpointUrl.href } : {}),
        ...(isCli ? { bundle } : {}),
        tools: targets, credentialSource: auth.kind, credentialEvidence: auth.evidence,
        ...(network ? { network } : {}),
        ...(node ? { node } : {}),
      },
    },
  };
}
