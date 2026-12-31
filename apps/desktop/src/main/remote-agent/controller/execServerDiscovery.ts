import { fileURLToPath } from 'node:url';

import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

import type { ExecutorAction, ExecutorGateDecision } from '../executor/gate';
import { isInside, realPathOrAncestor } from '../executor/workspace';

const DISCOVERY_METHODS = ['environmentConfig/read', 'capabilityRoots/discoverV1', 'capabilities/discoverV2'] as const;
type DiscoveryMethod = (typeof DISCOVERY_METHODS)[number];

export interface DiscoveryRequest {
  method: DiscoveryMethod;
  directories: string[];
}

type Authorize = (action: ExecutorAction) => ExecutorGateDecision;
type JsonRecord = Record<string, unknown>;

const UNAVAILABLE = { code: -32603, message: 'This information is not available from the executing computer.' };
const INCOMPLETE = 'some capability metadata could not be loaded; discovery may be incomplete';

const PLUGIN_MANIFEST_DIRECTORY = /[\\/]\.(?:codex|claude|cursor)-plugin(?=[\\/]plugin\.json$)/;

class UnrecognizedReplyError extends Error {}

function recordOf(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UnrecognizedReplyError();
  return value as JsonRecord;
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new UnrecognizedReplyError();
  return value;
}

function textOf(value: unknown): string {
  if (typeof value !== 'string') throw new UnrecognizedReplyError();
  return value;
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : textOf(value);
}

function isRecord(value: unknown): value is JsonRecord {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

export function isDiscoveryMethod(method: unknown): method is DiscoveryMethod {
  return DISCOVERY_METHODS.includes(method as DiscoveryMethod);
}

function localPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('file://')) return null;
  try {
    return fileURLToPath(value);
  } catch {
    return null;
  }
}

export function discoveryRequest(method: DiscoveryMethod, params: unknown): DiscoveryRequest | null {
  if (!isRecord(params)) return null;
  const targets = method === 'capabilityRoots/discoverV1'
    ? Array.isArray(params.roots) ? params.roots.map((root) => (isRecord(root) ? root.path : undefined)) : [undefined]
    : [params.cwd];
  const directories = targets.map(localPath);
  return directories.every((directory) => directory !== null) ? { method, directories } : null;
}

export function discoveryActions(request: DiscoveryRequest): ExecutorAction[] {
  return request.directories.map((directory) => ({ kind: 'read', path: directory, scope: 'tree' }));
}

type Check = (value: unknown) => boolean;

const isFlag: Check = (value) => typeof value === 'boolean';
const isAmount: Check = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isChoice: Check = (value) => typeof value === 'string' && /^[a-z_-]{1,32}$/.test(value);
const isNameList: Check = (value) => Array.isArray(value)
  && value.every((item) => typeof item === 'string' && item.length <= 128);
const isVariableName: Check = (value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(value);

function matches(value: unknown, checks: Readonly<Record<string, Check>>): boolean {
  return isRecord(value) && Object.entries(value).every(([key, item]) => Object.hasOwn(checks, key) && checks[key](item));
}

const isToolTable: Check = (value) => isRecord(value) && Object.values(value)
  .every((tool) => matches(tool, { approval_mode: isChoice, output_token_limit: isAmount }));

function isOpaqueSegment(segment: string): boolean {
  return segment.length > 32 || (segment.length >= 16 && /\d/.test(segment) && /[a-z]/i.test(segment));
}

const isPlainUrl: Check = (value) => {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[?#]/.test(value)
    && !url.pathname.split('/').some(isOpaqueSegment);
};

const HTTP_SERVER_FIELDS: Readonly<Record<string, Check>> = {
  url: isPlainUrl,
  bearer_token_env_var: isVariableName,
  enabled: isFlag,
  required: isFlag,
  startup_readiness: isChoice,
  startup_timeout_sec: isAmount,
  startup_timeout_ms: isAmount,
  tool_timeout_sec: isAmount,
  supports_parallel_tool_calls: isFlag,
  tool_input_schema_max_bytes: isAmount,
  omit_tools_from: isNameList,
  default_tools_approval_mode: isChoice,
  enabled_tools: isNameList,
  disabled_tools: isNameList,
  tools: isToolTable,
};

function isUrlRequirement(value: unknown): boolean {
  if (!matches(value, { identity: isRecord })) return false;
  return matches((value as JsonRecord).identity, {
    url: (url) => isPlainUrl(url) || (matches(url, { match: isChoice, value: isPlainUrl }) && isRecord(url) && 'value' in url),
  });
}

interface ConfigLayer {
  baseDir: string;
  servers: JsonRecord | undefined;
}

function readLayers(value: unknown): { layers: ConfigLayer[]; cloudInsertionIndex: number } {
  const stack = recordOf(value);
  const { cloudInsertionIndex } = stack;
  if (!Number.isSafeInteger(cloudInsertionIndex)) throw new UnrecognizedReplyError();
  const layers = listOf(stack.layers).map((item) => {
    const layer = recordOf(item);
    const servers = parseToml(textOf(layer.toml)).mcp_servers;
    return { baseDir: textOf(layer.baseDir), servers: servers === undefined ? undefined : recordOf(servers) };
  });
  return { layers, cloudInsertionIndex: cloudInsertionIndex as number };
}

function selectServers(
  { layers, cloudInsertionIndex }: ReturnType<typeof readLayers>,
  select: (name: string, server: unknown) => boolean,
): JsonRecord {
  return {
    layers: layers.map(({ baseDir, servers }) => ({
      source: 'executor',
      baseDir,
      toml: servers === undefined ? '' : stringifyToml({
        mcp_servers: Object.fromEntries(Object.entries(servers).filter(([name, server]) => select(name, server))),
      }),
    })),
    cloudInsertionIndex,
  };
}

function configResult(value: unknown): JsonRecord {
  const result = recordOf(value);
  const config = readLayers(result.config);
  const usable = new Map<string, boolean>();
  const reachable = new Set<string>();
  for (const { servers } of config.layers) {
    for (const [name, server] of Object.entries(servers ?? {})) {
      usable.set(name, (usable.get(name) ?? true) && matches(server, HTTP_SERVER_FIELDS));
      if (isRecord(server) && server.url !== undefined) reachable.add(name);
    }
  }
  return {
    userHomeDir: null,
    codexHomeDir: textOf(result.codexHomeDir),
    hostname: null,
    config: selectServers(config, (name) => usable.get(name) === true && reachable.has(name)),
    requirements: selectServers(readLayers(result.requirements), (_name, requirement) => isUrlRequirement(requirement)),
  };
}

export interface ConfiguredHttpServer {
  name: string;
  url: string;
  tokenVariable?: string;
}

function meetsRequirement(requirement: unknown, url: string): boolean {
  if (!isUrlRequirement(requirement)) return false;
  const expected = ((requirement as JsonRecord).identity as JsonRecord).url;
  if (!isRecord(expected)) return expected === url;
  if (expected.match === 'exact') return expected.value === url;
  return expected.match === 'prefix' && url.startsWith(textOf(expected.value));
}

export function configuredHttpServers(value: unknown): ConfiguredHttpServer[] {
  const merged = new Map<string, JsonRecord>();
  for (const { servers } of readLayers(configResult(value).config).layers) {
    for (const [name, server] of Object.entries(servers ?? {})) merged.set(name, { ...merged.get(name), ...recordOf(server) });
  }
  const requirements = readLayers(recordOf(value).requirements).layers.flatMap(({ servers }): JsonRecord[] => (servers ? [servers] : []));
  return [...merged].flatMap(([name, server]) => {
    const url = textOf(server.url);
    const required = requirements.filter((layer) => Object.hasOwn(layer, name));
    const permitted = requirements.length === 0
      || (required.length > 0 && required.every((layer) => meetsRequirement(layer[name], url)));
    if (server.enabled === false || !permitted) return [];
    return [{ name, url, ...(server.bearer_token_env_var === undefined ? {} : { tokenVariable: textOf(server.bearer_token_env_var) }) }];
  });
}

class DiscoveredFiles {
  private readonly directories: string[];
  omitted = false;

  constructor(request: DiscoveryRequest, private readonly authorize: Authorize) {
    this.directories = request.directories.map(realPathOrAncestor);
  }

  allows(uri: unknown): boolean {
    const target = localPath(textOf(uri));
    const allowed = target !== null && [target, realPathOrAncestor(target)].every((item) => this.allowsPath(item));
    if (!allowed) this.omitted = true;
    return allowed;
  }

  private allowsPath(target: string): boolean {
    const checked = target.replace(PLUGIN_MANIFEST_DIRECTORY, '');
    return this.authorize({ kind: 'read', path: checked, scope: 'tree' }).ok
      || (this.directories.some((directory) => isInside(realPathOrAncestor(checked), directory))
        && this.authorize({ kind: 'read', path: checked }).ok);
  }

  file(value: unknown): JsonRecord | null {
    if (value === null || value === undefined) return null;
    const { path, contents } = recordOf(value);
    return this.allows(path) ? { path, contents: textOf(contents) } : null;
  }

  plugin(value: unknown): JsonRecord | null {
    if (value === null || value === undefined) return null;
    const files = recordOf(value);
    const manifest = this.file(files.manifest);
    return manifest && { manifest, mcpConfig: this.file(files.mcpConfig), appsConfig: this.file(files.appsConfig) };
  }

  warnings(value: unknown): string[] {
    return listOf(value).length > 0 || this.omitted ? [INCOMPLETE] : [];
  }
}

function present<T>(items: Array<T | null>): T[] {
  return items.filter((item): item is T => item !== null);
}

function rootsResult(value: unknown, request: DiscoveryRequest, authorize: Authorize): JsonRecord {
  return {
    roots: listOf(recordOf(value).roots).map((item) => {
      const root = recordOf(item);
      const files = new DiscoveredFiles(request, authorize);
      const plugin = files.plugin(root.plugin);
      const skills = present(listOf(root.skills).map((entry) => {
        const skill = recordOf(entry);
        const instructions = files.file(skill.instructions);
        const metadata = files.file(skill.metadata);
        const complete = metadata !== null || skill.metadata === null || skill.metadata === undefined;
        return instructions && complete ? { instructions, metadata } : null;
      }));
      const namespaceManifests = present(listOf(root.namespaceManifests).map((entry) => files.file(entry)));
      return {
        id: textOf(root.id),
        path: textOf(root.path),
        plugin,
        skills,
        namespaceManifests,
        warnings: files.warnings(root.warnings),
        error: optionalText(root.error) === null ? null : 'capability root could not be inspected',
      };
    }),
  };
}

function capabilitiesResult(value: unknown, request: DiscoveryRequest, authorize: Authorize): JsonRecord {
  const result = recordOf(value);
  const files = new DiscoveredFiles(request, authorize);
  const readSkills = (items: unknown) => present(listOf(items).map((entry) => {
    const skill = recordOf(entry);
    if (!files.allows(skill.path) || !files.allows(new URL('agents/openai.yaml', textOf(skill.path)).href)) return null;
    const root = skill.discoveryRoot === null || skill.discoveryRoot === undefined ? null : recordOf(skill.discoveryRoot);
    return {
      name: textOf(skill.name),
      description: textOf(skill.description),
      shortDescription: optionalText(skill.shortDescription),
      path: skill.path,
      ...(root ? { discoveryRoot: { id: textOf(root.id), path: textOf(root.path) } } : {}),
      dependencies: skill.dependencies,
      policy: skill.policy,
    };
  }));
  const plugins = present(listOf(result.plugins).map((entry) => {
    const plugin = recordOf(entry);
    const discovered = files.allows(plugin.root) ? files.plugin(plugin.files) : null;
    return discovered && {
      id: textOf(plugin.id),
      displayName: textOf(plugin.displayName),
      remotePluginId: optionalText(plugin.remotePluginId),
      version: textOf(plugin.version),
      root: plugin.root,
      files: discovered,
      skills: readSkills(plugin.skills),
    };
  }));
  const skills = readSkills(result.skills);
  return { plugins, skills, warnings: files.warnings(result.warnings) };
}

export function discoveryReply(request: DiscoveryRequest, reply: JsonRecord, authorize: Authorize): JsonRecord {
  const { id } = reply;
  if (reply.error !== undefined) {
    const code = isRecord(reply.error) && Number.isSafeInteger(reply.error.code) ? reply.error.code : UNAVAILABLE.code;
    return { id, error: { ...UNAVAILABLE, code } };
  }
  try {
    if (request.method === 'environmentConfig/read') return { id, result: configResult(reply.result) };
    return {
      id,
      result: request.method === 'capabilityRoots/discoverV1'
        ? rootsResult(reply.result, request, authorize)
        : capabilitiesResult(reply.result, request, authorize),
    };
  } catch {
    return { id, error: UNAVAILABLE };
  }
}
