import { CORE_SCHEMA, load, Type } from 'js-yaml';

import type { DeviceHostedAgentToolRule } from './device-hosted.js';

const HEADER_SCHEMA = CORE_SCHEMA.extend({
  implicit: [new Type('tag:yaml.org,2002:merge', { kind: 'scalar', resolve: (data) => data === '<<' })],
});
const RULE_FIELDS = ['name', 'tools', 'disallowedTools', 'disallowed-tools'] as const;
const TOOL_ENTRY = /^(?:\*|[A-Za-z_][\w.*:-]*)(?:\([\s\S]*\))?$/;
const SCOPE_MAY_END = /\)["']?[\s,]/;
const PLAIN_SCOPES = /\([\w .*:/@=,+~-]*\)/g;
const UNREADABLE = {};

type HeaderFields = Partial<Record<(typeof RULE_FIELDS)[number], unknown>>;

function headerText(markdown: string): string | null {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0])) return null;
  const closesAt = (pattern: RegExp) => lines.findIndex((line, index) => index > 0 && pattern.test(line));
  const end = [closesAt(/^---/), closesAt(/^\s+---/)].find((index) => index > 0);
  return end === undefined ? null : lines.slice(1, end).join('\n');
}

function loadFields(text: string): HeaderFields | null {
  const value = load(text, { schema: HEADER_SCHEMA, json: true });
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function singleLineText(lines: string[]): unknown {
  if (lines.slice(1).some((line) => /^\s*[^\s#]/.test(line))) return UNREADABLE;
  return lines[0].slice(lines[0].indexOf(':') + 1).replace(/\s#.*$/, '').trim();
}

function recoverField(key: keyof HeaderFields, lines: string[]): unknown {
  try {
    return loadFields(lines.join('\n'))?.[key] ?? null;
  } catch {
    return singleLineText(lines);
  }
}

function recoverFields(header: string): HeaderFields {
  const blocks = new Map<string, string[]>();
  let block: string[] = [];
  for (const line of header.split('\n')) {
    const key = /^(["']?)([A-Za-z][\w-]*)\1\s*:/.exec(line)?.[2];
    if (key) blocks.set(key, block = [line.replace(/^([^:]*:)(?=\S)/, '$1 ')]);
    else block.push(line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length)));
  }
  const fields: HeaderFields = {};
  for (const key of RULE_FIELDS) {
    const lines = blocks.get(key);
    if (lines) fields[key] = recoverField(key, lines);
  }
  return fields;
}

function readFields(header: string): HeaderFields {
  const recovered = recoverFields(header);
  try {
    const loaded = loadFields(header);
    if (!loaded) return recovered;
    const joinedKeys = new Set(Object.keys(loaded).map((key) => /^([\w-]+)\s*:/.exec(key)?.[1]));
    return { ...Object.fromEntries(Object.entries(recovered).filter(([key]) => joinedKeys.has(key))), ...loaded };
  } catch {
    return recovered;
  }
}

interface ToolEntries {
  entries: string[];
  readable: boolean;
}

function validateEntries(parts: string[]): ToolEntries {
  const written = parts.map((part) => part.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  const entries = written.filter((entry) => TOOL_ENTRY.test(entry));
  return { entries, readable: entries.length === written.length };
}

function splitOutsideScopes(text: string): ToolEntries {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if (depth === 0 && /[\s,]/.test(char)) {
      parts.push('');
      continue;
    }
    parts[parts.length - 1] += char;
    if (char === '(') depth += 1;
    else if (char === ')' && depth > 0) depth -= 1;
  }
  const split = validateEntries(parts);
  return { ...split, readable: split.readable && depth === 0 };
}

function readEntries(value: string): ToolEntries {
  const split = splitOutsideScopes(value);
  if (split.readable && !/[()]/.test(value.replace(PLAIN_SCOPES, ''))) return split;
  const [, before = '', rest = ''] = /^([^(]*[\s,])?([\s\S]*)$/.exec(value) ?? [];
  const { entries } = validateEntries([...before.split(/[\s,]/), rest]);
  const isOneScope = split.entries.length === entries.length && !SCOPE_MAY_END.test(rest.trim());
  return { entries, readable: split.readable && isOneScope };
}

function readToolField(value: unknown): ToolEntries {
  const items = (Array.isArray(value) ? value : [value]).map((item): ToolEntries => {
    if (typeof item !== 'string') return { entries: [], readable: item === null };
    return readEntries(item);
  });
  return { entries: items.flatMap((item) => item.entries), readable: items.every((item) => item.readable) };
}

export function parseClaudeAgentToolRule(markdown: string): { name: string; rule: DeviceHostedAgentToolRule } | null {
  const header = headerText(markdown);
  const fields = readFields(header ?? '');
  if (typeof fields.name !== 'string' || !fields.name) return null;
  const tools = fields.tools === undefined ? null : readToolField(fields.tools);
  const denied = fields.disallowedTools === undefined ? fields['disallowed-tools'] : fields.disallowedTools;
  const disallowedTools = readToolField(denied ?? null);
  const unreadable = [
    ...(tools && !tools.readable ? ['tools' as const] : []),
    ...(disallowedTools.readable ? [] : ['disallowedTools' as const]),
  ];
  return {
    name: fields.name,
    rule: {
      ...(tools ? { tools: tools.entries } : {}),
      ...(disallowedTools.entries.length ? { disallowedTools: disallowedTools.entries } : {}),
      ...(unreadable.length ? { unreadable } : {}),
    },
  };
}
