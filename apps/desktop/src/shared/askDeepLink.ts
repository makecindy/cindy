import { isValidPluginNamespace } from '@cindy/plugin-protocol';

import { DEEP_LINK_URL_PREFIX } from './deepLinkSchemes.js';
import { isValidGhostId } from './ghost.js';

export const DEEP_LINK_ASK_PROMPT_MAX_LENGTH = 2000;
export const DEEP_LINK_ASK_ROOT_NAMESPACE = '_root';

const DISALLOWED_PROMPT_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export interface DeepLinkAskPayload {
  type: 'ask';
  plugin?: string;
  namespace?: string | null;
  prompt?: string;
}

export function normalizeAskDeepLinkPrompt(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (DISALLOWED_PROMPT_CONTROL_CHAR_RE.test(raw)) return null;
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length > DEEP_LINK_ASK_PROMPT_MAX_LENGTH) return null;
  return normalized;
}

export function isValidAskDeepLinkNamespace(value: unknown): value is string | null {
  return value === null || isValidPluginNamespace(value);
}

function parseAskDeepLinkNamespaceParam(
  raw: string,
): { valid: true; value: string | null } | { valid: false } {
  if (raw === DEEP_LINK_ASK_ROOT_NAMESPACE) return { valid: true, value: null };
  if (isValidPluginNamespace(raw)) return { valid: true, value: raw };
  return { valid: false };
}

export function parseAskDeepLinkQuery(rawQuery: string): DeepLinkAskPayload | null {
  if (typeof rawQuery !== 'string' || rawQuery.length === 0) return null;
  const params = new URLSearchParams(rawQuery);
  let plugin: string | undefined;
  let namespace: string | null | undefined;
  let prompt: string | undefined;

  if (params.has('plugin')) {
    const rawPlugin = params.get('plugin') ?? '';
    if (!isValidGhostId(rawPlugin)) return null;
    plugin = rawPlugin;
  }

  if (params.has('namespace')) {
    if (!plugin) return null;
    const rawNamespace = params.get('namespace') ?? '';
    const parsedNamespace = parseAskDeepLinkNamespaceParam(rawNamespace);
    if (!parsedNamespace.valid) return null;
    namespace = parsedNamespace.value;
  }

  if (params.has('prompt')) {
    const rawPrompt = params.get('prompt') ?? '';
    const normalized = normalizeAskDeepLinkPrompt(rawPrompt);
    if (normalized === null) return null;
    if (normalized.length > 0) prompt = normalized;
  }

  if (!plugin && !prompt) return null;

  return {
    type: 'ask',
    ...(plugin ? { plugin } : {}),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function isValidDeepLinkAskPayload(value: unknown): value is DeepLinkAskPayload {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.type !== 'ask') return false;

  const hasPlugin = record.plugin !== undefined;
  if (hasPlugin && (typeof record.plugin !== 'string' || !isValidGhostId(record.plugin))) {
    return false;
  }

  if (record.namespace !== undefined) {
    if (!hasPlugin || !isValidAskDeepLinkNamespace(record.namespace)) return false;
  }

  let hasPrompt = false;
  if (record.prompt !== undefined) {
    if (typeof record.prompt !== 'string') return false;
    const normalized = normalizeAskDeepLinkPrompt(record.prompt);
    if (normalized === null || normalized.length === 0 || normalized !== record.prompt) {
      return false;
    }
    hasPrompt = true;
  }

  return hasPlugin || hasPrompt;
}

export function buildAskDeepLink(options: {
  plugin?: string;
  namespace?: string | null;
  prompt?: string;
}): string {
  const params = new URLSearchParams();
  if (options.plugin !== undefined) {
    if (!isValidGhostId(options.plugin)) throw new Error('Invalid plugin id');
    params.set('plugin', options.plugin);
  }
  if (options.namespace !== undefined) {
    if (options.plugin === undefined) throw new Error('Namespace requires plugin');
    if (options.namespace === null) {
      params.set('namespace', DEEP_LINK_ASK_ROOT_NAMESPACE);
    } else if (isValidPluginNamespace(options.namespace)) {
      params.set('namespace', options.namespace);
    } else {
      throw new Error('Invalid plugin namespace');
    }
  }
  if (options.prompt !== undefined) {
    const normalized = normalizeAskDeepLinkPrompt(options.prompt);
    if (normalized === null) throw new Error('Invalid ask prompt');
    if (normalized.length > 0) params.set('prompt', normalized);
  }
  if (!params.has('plugin') && !params.has('prompt')) {
    throw new Error('Ask deep link requires plugin or prompt');
  }
  return `${DEEP_LINK_URL_PREFIX}ask?${params.toString()}`;
}
