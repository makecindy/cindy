import { CORE_SCHEMA, load, Type } from 'js-yaml';

import type { DeviceHostedAgentToolRule } from './device-hosted.js';

const HEADER_SCHEMA = CORE_SCHEMA.extend({
  implicit: [new Type('tag:yaml.org,2002:merge', { kind: 'scalar', resolve: (data) => data === '<<' })],
});
const RULE_FIELDS = ['name', 'tools', 'disallowedTools', 'disallowed-tools'] as const;
const TOOL_ENTRY = /^(?:\*|[A-Za-z_][\w.*:-]*)(?:\([\s\S]*\))?$/;
const SCOPE_MAY_END = /\)[\s,]/;
const SCOPE_START = /[\s,]["']?[A-Za-z_][\w.*:-]*\(/;
const PLAIN_TEXT = '[^"\'\\\\#`<()]|"[^"\\\\]*"|\'[^\'\\\\]*\'';
const PLAIN_ENTRY = new RegExp(
  `[\\s,]*["']?((?:\\*|[A-Za-z_][\\w.*:-]*)(?:\\((?:${PLAIN_TEXT}|\\((?:${PLAIN_TEXT})*\\))*\\))?)["']?(?=[\\s,]|$)`,
  'y',
);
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
    return { ...recovered, ...loadFields(header) };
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

function splitOutsideScopes(text: string, scopes: 'nested' | 'shortest'): ToolEntries {
  const parts = [''];
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (depth === 0 && /[\s,]/.test(char)) {
      parts.push('');
      continue;
    }
    parts[parts.length - 1] += char;
    if (char === '(') depth = scopes === 'nested' ? depth + 1 : 1;
    else if (char === ')' && depth > 0 && (scopes === 'nested' || /^["']?(?:[\s,]|$)/.test(text.slice(index + 1, index + 3)))) depth -= 1;
  }
  return depth === 0 ? validateEntries(parts) : { ...validateEntries(parts.slice(0, -1)), readable: false };
}

function plainEntries(value: string): string[] | null {
  const text = value.replace(/[\s,]+$/, '');
  const entries: string[] = [];
  PLAIN_ENTRY.lastIndex = 0;
  while (PLAIN_ENTRY.lastIndex < text.length) {
    const match = PLAIN_ENTRY.exec(text);
    if (!match) return null;
    entries.push(match[1]!);
  }
  return entries;
}

function allowedEntries(value: string): ToolEntries {
  const plain = plainEntries(value);
  if (plain) return { entries: plain, readable: true };
  const start = /[^\s,(]*\(/.exec(value)?.index ?? value.length;
  const before = splitOutsideScopes(value.slice(0, start), 'nested');
  const rest = validateEntries([value.slice(start)]);
  const nested = splitOutsideScopes(value, 'nested');
  const entries = [...before.entries, ...rest.entries];
  return { entries, readable: nested.readable && nested.entries.length === entries.length };
}

function mayHoldAnotherScope(entry: string): boolean {
  const end = entry.search(/\)["']?[\s,]/);
  return end >= 0 && SCOPE_START.test(entry.slice(end));
}

function deniedEntries(value: string): ToolEntries {
  const scoped = splitOutsideScopes(value, 'nested');
  const shortest = splitOutsideScopes(value, 'shortest');
  const separated = validateEntries(value.split(','));
  const ambiguous = !scoped.readable || scoped.entries.some((entry) => SCOPE_MAY_END.test(entry));
  const entries = [
    ...scoped.entries,
    ...(shortest.readable ? shortest.entries : []),
    ...(separated.readable || ambiguous ? separated.entries : []),
  ];
  const readable = shortest.readable
    ? scoped.readable || separated.readable
    : scoped.readable && !scoped.entries.some(mayHoldAnotherScope);
  return { entries: [...new Set(entries)], readable };
}

function readToolField(value: unknown, combine: typeof allowedEntries): ToolEntries {
  const items = (Array.isArray(value) ? value : [value]).map((item): ToolEntries => {
    if (typeof item !== 'string') return { entries: [], readable: item === null };
    return combine(item);
  });
  return { entries: items.flatMap((item) => item.entries), readable: items.every((item) => item.readable) };
}

export function parseClaudeAgentToolRule(markdown: string): { name: string; rule: DeviceHostedAgentToolRule } | null {
  const header = headerText(markdown);
  const fields = readFields(header ?? '');
  if (typeof fields.name !== 'string' || !fields.name) return null;
  const tools = fields.tools === undefined ? null : readToolField(fields.tools, allowedEntries);
  const denied = fields.disallowedTools === undefined ? fields['disallowed-tools'] : fields.disallowedTools;
  const disallowedTools = readToolField(denied ?? null, deniedEntries);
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
