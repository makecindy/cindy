import type { RecoveryRule } from '@cindy/anthropic-compat-proxy';

const RESPONSES_WEB_SEARCH_TYPES = new Set([
  'web_search',
  'web_search_preview',
  'web_search_preview_2025_03_11',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createCodexBedrockSearchCompatibilityRule(): RecoveryRule {
  return {
    id: 'bedrock_unsupported_web_search',
    enabled: () => true,
    matches: (errorText) => {
      const text = errorText.replace(/\\+(?=["'])/g, '');
      return /\bBedrockException\b[\s\S]{0,256}\btool type ['"]web_search_20250305['"] is not supported for this model\b/.test(text);
    },
    strip: (body) => {
      let request: unknown;
      try { request = JSON.parse(body.toString('utf8')); } catch { return null; }
      if (!isRecord(request) || !Array.isArray(request.tools)) return null;
      if ('messages' in request || !(typeof request.input === 'string' || Array.isArray(request.input))) return null;
      if (request.tool_choice !== undefined && request.tool_choice !== 'auto' && request.tool_choice !== 'none') return null;

      const tools = request.tools.filter((tool) =>
        !isRecord(tool) || typeof tool.type !== 'string' || !RESPONSES_WEB_SEARCH_TYPES.has(tool.type),
      );
      if (tools.length === 0 || tools.length === request.tools.length) return null;
      return Buffer.from(JSON.stringify({ ...request, tools }));
    },
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}
