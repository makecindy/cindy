import { CORE_SCHEMA, load, Type } from 'js-yaml';

import type { DeviceHostedAgentToolRule } from './device-hosted.js';

const HEADER_SCHEMA = CORE_SCHEMA.extend({
  implicit: [new Type('tag:yaml.org,2002:merge', { kind: 'scalar', resolve: (data) => data === '<<' })],
});
const RULE_FIELDS = ['name', 'tools', 'disallowedTools', 'disallowed-tools'] as const;
const TOOL_ENTRY = /^(?:\*|[A-Za-z_][\w.*:-]*)(?:\([\s\S]*\))?$/;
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
    const key = /^(["']?)([A-Za-z][\w-]*)\1\s*:(?=\s|$)/.exec(line)?.[2];
    if (key) blocks.set(key, block = [line]);
    else block.push(line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length)));
  }
  const fields: HeaderFields = {};
  for (const key of RULE_FIELDS) {
    const lines = blocks.get(key);
    if (lines) fields[key] = recoverField(key, lines);
  }
  return fields;
}

function readFields(header: string): HeaderFields | null {
  try {
    return loadFields(header);
  } catch {
    return recoverFields(header);
  }
}

interface ToolEntries {
  entries: string[];
  readable: boolean;
}

function splitToolEntries(text: string, nestedScopes: boolean): ToolEntries {
  const entries: string[] = [];
  let entry = '';
  let depth = 0;
  for (const char of text) {
    if (depth === 0 && /[\s,]/.test(char)) {
      entries.push(entry);
      entry = '';
      continue;
    }
    entry += char;
    if (char === '(') depth = nestedScopes ? depth + 1 : 1;
    else if (char === ')' && depth > 0) depth -= 1;
  }
  const written = [...entries, entry].filter(Boolean);
  const valid = written.filter((candidate) => TOOL_ENTRY.test(candidate));
  return { entries: valid, readable: depth === 0 && valid.length === written.length };
}

function readToolEntries(value: unknown): ToolEntries {
  if (value === null) return { entries: [], readable: true };
  if (typeof value !== 'string') return { entries: [], readable: false };
  const flat = splitToolEntries(value, false);
  if (flat.readable) return flat;
  const nested = splitToolEntries(value, true);
  return nested.readable ? nested : flat;
}

function readToolField(value: unknown): ToolEntries {
  const items = (Array.isArray(value) ? value : [value]).map(readToolEntries);
  return { entries: items.flatMap((item) => item.entries), readable: items.every((item) => item.readable) };
}

export function parseClaudeAgentToolRule(markdown: string): { name: string; rule: DeviceHostedAgentToolRule } | null {
  const header = headerText(markdown);
  const fields = header === null ? null : readFields(header);
  if (!fields || typeof fields.name !== 'string' || !fields.name) return null;
  const tools = fields.tools === undefined ? null : readToolField(fields.tools);
  const disallowedTools = readToolField(fields.disallowedTools ?? fields['disallowed-tools'] ?? null);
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
