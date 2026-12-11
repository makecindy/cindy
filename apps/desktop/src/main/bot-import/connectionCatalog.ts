import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ImportedMcpServer } from './types.js';
import type { CompanionEnvironment } from './environment.js';
import { fingerprint } from './files.js';
import { environmentRedactions, isPublicImportSetting, redactEnvironmentData, redactEnvironmentValues } from './process.js';

const PUBLIC_MCP_ROUTES = new Set(['api', 'v1', 'v2', 'mcp', 'sse', 'messages', 'hooks', 'webhooks']);
const LOCAL_MCP_ENDPOINTS = new Set(['native-mcp', 'touchdesigner-mcp']);
const CAPABILITY_PATH_PREFIXES = new Set(['hooks', 'webhooks', 'token', 'secret', 'credential', 'key']);
const CREDENTIAL_FIELD = /^(?:keys?|.*(?:api|private|signing|encryption|decryption|secret|access)[_-]?keys?(?:[_-]?(?:pem|base64))?|.*(?:tokens?|secrets?|passwords?|passwds?|pass[_-]?phrases?|credentials?)|auth(?:orization)?|access|refresh|cookies?)$/i;

export function isImportedCredentialField(name: string): boolean { return CREDENTIAL_FIELD.test(name); }

export function isWebhookCapabilityUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  let route: string;
  try { route = decodeURIComponent(url.pathname); } catch { route = url.pathname; }
  if (host === 'hooks.slack.com' || host === 'hooks.slack-gov.com') return /^\/(?:services|triggers|workflows)\/[^/]/i.test(route);
  if (['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(host)) {
    return /^\/api\/(?:v\d+\/)?webhooks\/[^/]+\/[^/]/i.test(route);
  }
  if (host === 'webhook.office.com' || host.endsWith('.webhook.office.com') || host === 'outlook.office.com') {
    return /^\/webhook(?:b2)?\/[^/]/i.test(route);
  }
  return false;
}

function basicCredentialValues(encoded: string): string[] {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return [];
  const bytes = Buffer.from(encoded, 'base64');
  const canonical = bytes.toString('base64');
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) return [];
  const utf8 = bytes.toString('utf8');
  const userinfo = Buffer.from(utf8, 'utf8').equals(bytes) ? utf8 : bytes.toString('latin1');
  const separator = userinfo.indexOf(':');
  if (separator < 0 || userinfo.length === 1) return [];
  const password = userinfo.slice(separator + 1);
  return password ? [userinfo, password] : [userinfo];
}

export function headerCredentialValues(name: string, value: string): string[] {
  const header = name.trim(); const payload = value.trim();
  const authorization = /^(proxy-)?authorization$/i.test(header);
  if (!payload || !authorization && !isImportedCredentialField(header)) return [];
  const values = [payload];
  if (authorization) {
    const credential = /^\S+\s+(.+)$/.exec(payload)?.[1];
    if (credential) values.push(credential);
    if (credential && /^Basic[\t ]/i.test(payload)) values.push(...basicCredentialValues(credential));
  }
  if (/^cookie$/i.test(header)) for (const part of payload.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0 || !part.slice(0, separator).trim()) continue;
    const raw = part.slice(separator + 1).trim();
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    if (!unquoted) continue;
    values.push(raw, unquoted);
    try { values.push(decodeURIComponent(unquoted)); } catch { }
  }
  return [...new Set(values)];
}

export function connectionRedactions(server: ImportedMcpServer, environment: Record<string, string>): Record<string, string> {
  const values = [...Object.values(environmentRedactions(environment)), ...Object.values(environmentRedactions(server.env ?? {})), ...Object.values(server.headers ?? {})];
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    values.push(...headerCredentialValues(name, value));
  }
  if (server.url) {
    values.push(...urlCredentialValues(server.url, true));
  }
  return Object.fromEntries([...new Set(values)].filter(Boolean).map((value, index) => [`connection_credential_${index}`, value]));
}

export function urlCredentialValues(raw: string, includePath = false): string[] {
  const values = [raw];
  try {
    const url = new URL(raw);
    values.push(url.username, url.password);
    for (const [name, value] of url.searchParams) if (!isPublicImportSetting(name, value)) values.push(value);
    for (const pair of url.search.slice(1).split('&')) {
      if (!pair.includes('=')) continue;
      const params = new URLSearchParams(pair);
      const [name, value] = [...params.entries()][0] ?? [];
      if (name && value && !isPublicImportSetting(name, value)) values.push(pair.slice(pair.indexOf('=') + 1));
    }
    for (const pair of url.hash.slice(1).split('&')) {
      if (!pair.includes('=')) continue;
      const [name, value] = [...new URLSearchParams(pair).entries()][0] ?? [];
      if (name && value && CREDENTIAL_FIELD.test(name)) values.push(value, pair.slice(pair.indexOf('=') + 1));
    }
    if (includePath) {
      const parts = url.pathname.split('/').filter(Boolean);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      let capability = false;
      for (const part of parts) {
        const publicRoute = PUBLIC_MCP_ROUTES.has(part)
          || local && parts.length === 1 && LOCAL_MCP_ENDPOINTS.has(part);
        if (capability || !publicRoute) values.push(part);
        if (!publicRoute || CAPABILITY_PATH_PREFIXES.has(part.toLowerCase())) capability = true;
      }
    }
  } catch { }
  return [...new Set(values.filter(value => value && value !== '/').flatMap(value => {
    try { return [value, decodeURIComponent(value)]; } catch { return [value]; }
  }))];
}

export function importedContentRedactions(environment: Pick<CompanionEnvironment, 'env' | 'mcp' | 'credentials' | 'contentRedactions'>, monitorUrls: string[] = []): Record<string, string> {
  const values = [...Object.values(environmentRedactions(environment.env)),
    ...Object.values(environment.contentRedactions ?? {}),
    ...environment.mcp.flatMap(server => Object.values(connectionRedactions(server, environment.env))),
    ...monitorUrls.flatMap(url => urlCredentialValues(url, true))];
  const collect = (value: unknown, credentialValue = false, commandEnv = false): void => {
    if (typeof value === 'string') {
      if (credentialValue) values.push(value);
      if (commandEnv && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) values.push(...urlCredentialValues(value, true));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (/^token[_-]?type$/i.test(key) && typeof child === 'string' && /^(?:Bearer|DPoP)$/i.test(child)) continue;
      collect(child, credentialValue || CREDENTIAL_FIELD.test(key), commandEnv);
    }
  };
  for (const credential of environment.credentials) collect(credential.value, false, credential.format === 'command-env');
  const named = environmentRedactions(environment.env);
  const namedValues = new Set(Object.values(named));
  let index = 0;
  for (const value of new Set(values)) {
    if (!value || namedValues.has(value)) continue;
    while (Object.hasOwn(named, `imported_credential_${index}`)) index++;
    named[`imported_credential_${index++}`] = value;
  }
  return named;
}

export function publicConnectionName(name: string, secrets: Record<string, string>): string {
  return redactEnvironmentValues(name, secrets) === name ? name : `imported_${fingerprint(name).slice(0, 20)}`;
}

const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']);
const schemaChildren = new Set(['items', 'prefixItems', 'additionalItems', 'contains', 'additionalProperties', 'unevaluatedItems',
  'unevaluatedProperties', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'contentSchema']);
const schemaKeywords = new Set([...schemaMaps, ...schemaChildren,
  '$schema', '$id', 'id', '$ref', '$anchor', '$dynamicRef', '$dynamicAnchor', '$recursiveRef', '$recursiveAnchor', '$vocabulary', '$comment',
  'type', 'enum', 'const', 'default', 'examples', 'title', 'description', 'required', 'dependentRequired',
  'multipleOf', 'maximum', 'exclusiveMaximum', 'minimum', 'exclusiveMinimum', 'maxLength', 'minLength', 'pattern',
  'maxItems', 'minItems', 'uniqueItems', 'maxContains', 'minContains', 'maxProperties', 'minProperties',
  'format', 'contentEncoding', 'contentMediaType', 'readOnly', 'writeOnly', 'deprecated']);

function redactSchema(value: unknown, secrets: Record<string, string>, dictionary = false): unknown {
  if (Array.isArray(value)) return value.map(child => redactSchema(child, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (dictionary) return [redactEnvironmentValues(key, secrets), redactSchema(child, secrets)];
    const types = Array.isArray(child) ? child : [child];
    if (key === 'type' && types.every(type => ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(type))) return [key, child];
    const projected = schemaMaps.has(key) ? redactSchema(child, secrets, true)
      : schemaChildren.has(key) ? redactSchema(child, secrets) : redactEnvironmentData(child, secrets);
    return [schemaKeywords.has(key) ? key : redactEnvironmentValues(key, secrets), projected];
  }));
  return redactEnvironmentData(value, secrets);
}

export function restoreImportedArguments(value: Record<string, unknown>, schema: unknown, secrets: Record<string, string>): Record<string, unknown> {
  const object = (node: unknown): Record<string, unknown> | undefined =>
    node !== null && typeof node === 'object' && !Array.isArray(node) ? node as Record<string, unknown> : undefined;
  const names = (node: unknown): string[] => Array.isArray(node) ? node.filter((name): name is string => typeof name === 'string') : [];
  const expand = (nodes: unknown[]): Record<string, unknown>[] => {
    const result: Record<string, unknown>[] = [];
    const seen = new Set<unknown>();
    const visit = (node: unknown): void => {
      const current = object(node);
      if (!current || seen.has(node)) return;
      seen.add(node); result.push(current);
      if (typeof current.$ref === 'string' && current.$ref.startsWith('#')) {
        let target: unknown = schema;
        const pointer = decodeURIComponent(current.$ref.slice(1));
        if (!pointer || pointer.startsWith('/')) {
          for (const segment of pointer ? pointer.slice(1).split('/') : []) {
            const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
            const record = object(target);
            target = record && Object.hasOwn(record, key) ? record[key] : undefined;
          }
          visit(target);
        }
      }
      for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
        const branches = current[keyword];
        if (Array.isArray(branches)) branches.forEach(visit);
      }
      for (const keyword of ['if', 'then', 'else', 'not']) visit(current[keyword]);
      for (const keyword of ['dependentSchemas', 'dependencies']) {
        Object.values(object(current[keyword]) ?? {}).forEach(visit);
      }
    };
    nodes.forEach(visit);
    return result;
  };
  const aliases = (values: string[]): Map<string, string> => {
    const result = new Map<string, string>();
    for (const original of values) {
      const alias = redactEnvironmentValues(original, secrets);
      if (result.has(alias) && result.get(alias) !== original) throw new Error('Ambiguous imported schema');
      result.set(alias, original);
    }
    return result;
  };
  const restore = (node: unknown, schemas: unknown[], inherited: unknown[] = []): unknown => {
    const candidates = expand(schemas);
    const literals = [...inherited, ...candidates.flatMap(current => [
      ...(Array.isArray(current.enum) ? current.enum : []),
      ...(Array.isArray(current.examples) ? current.examples : []),
      ...(Object.hasOwn(current, 'const') ? [current.const] : []),
      ...(Object.hasOwn(current, 'default') ? [current.default] : []),
    ])];
    const scalars = aliases(literals.filter((literal): literal is string => typeof literal === 'string'));
    if (typeof node === 'string') return scalars.get(node) ?? node;
    if (Array.isArray(node)) return node.map((child, index) => restore(child, candidates.map(current => {
      if (Array.isArray(current.prefixItems)) return current.prefixItems[index] ?? current.items;
      return Array.isArray(current.items) ? current.items[index] ?? current.additionalItems : current.items;
    }), literals.filter(Array.isArray).map(literal => literal[index])));
    if (object(node)) {
      const literalObjects = literals.map(object).filter((literal): literal is Record<string, unknown> => !!literal);
      const properties = candidates.map(current => object(current.properties) ?? {});
      const requiredNames = candidates.flatMap(current => [
        ...names(current.required),
        ...['dependentRequired', 'dependentSchemas', 'dependencies'].flatMap(keyword =>
          Object.entries(object(current[keyword]) ?? {}).flatMap(([name, required]) => [name, ...names(required)])),
      ]);
      const propertyNames = expand(candidates.map(current => current.propertyNames))
        .flatMap(current => [...names(current.enum), ...names([current.const])]);
      const keys = aliases([...requiredNames, ...propertyNames, ...[...properties, ...literalObjects].flatMap(current => Object.keys(current))]);
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, child]) => {
        const originalKey = keys.get(key) ?? key;
        const children = candidates.flatMap((current, index) => {
          const matched = Object.hasOwn(properties[index]!, originalKey) ? [properties[index]![originalKey]] : [];
          for (const [pattern, constraint] of Object.entries(object(current.patternProperties) ?? {})) {
            if (new RegExp(pattern).test(originalKey)) matched.push(constraint);
          }
          return matched.length ? matched : [current.additionalProperties];
        });
        return [originalKey, restore(child, children, literalObjects.flatMap(literal =>
          Object.hasOwn(literal, originalKey) ? [literal[originalKey]] : []))];
      }));
    }
    return node;
  };
  return restore(value, [schema]) as Record<string, unknown>;
}

export function redactImportedTool(tool: Tool, secrets: Record<string, string>): Tool {
  const result = redactEnvironmentData(tool, secrets);
  result.name = publicConnectionName(tool.name, secrets);
  result.inputSchema = redactSchema(tool.inputSchema, secrets) as Tool['inputSchema'];
  if (tool.outputSchema) result.outputSchema = redactSchema(tool.outputSchema, secrets) as Tool['outputSchema'];
  return result;
}

export function redactImportedResult<T extends Record<string, unknown>>(result: T, secrets: Record<string, string>): T {
  const envelope = new Set(['content', 'structuredContent', 'isError', '_meta', 'toolResult']);
  const redacted = Object.fromEntries(Object.entries(result).map(([key, value]) => [
    envelope.has(key) ? key : redactEnvironmentValues(key, secrets), redactEnvironmentData(value, secrets),
  ]));
  const fields = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value)
    .map(([key, child]) => [key, redactEnvironmentData(child, secrets)]));
  if (Array.isArray(result.content)) redacted.content = result.content.map(block => {
    const content = fields(block);
    content.type = block.type;
    if (block.resource) content.resource = fields(block.resource);
    if (block.annotations) {
      content.annotations = { ...fields(block.annotations),
        ...(block.annotations.audience === undefined ? {} : { audience: [...block.annotations.audience] }) };
    }
    if (Array.isArray(block.icons)) content.icons = block.icons.map((icon: Record<string, unknown>) => ({
      ...fields(icon), ...(icon.theme === undefined ? {} : { theme: icon.theme }),
    }));
    return content;
  });
  return redacted as T;
}
