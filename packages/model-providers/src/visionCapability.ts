import { stripCodexGatewayWirePrefix } from './classification.js';

export type VisionCapability = 'vision' | 'no-vision' | 'unknown';

const VISION_ID_PREFIXES: readonly string[] = [
  'anthropic/claude-',
  'claude-',
  'google/gemini-',
  'gemini-',
  'xai/grok-',
  'grok-',
  'qwen/qwen2.5-vl',
  'qwen/qwen2.7-vl',
  'qwen/qwen3-vl',
  'qwen/qwen-vl',
  'moonshotai/kimi-k2-vision',
];

const NO_VISION_ID_PREFIXES: readonly string[] = [
  'deepseek/deepseek-',
  'deepseek-',
  'z-ai/glm-5.2',
  'glm-5.2',
];

export function normalizeVisionModelId(model: string): string {
  let id = model.trim();
  id = id.replace(/\[\d+[km]?\]$/i, '');
  id = stripCodexGatewayWirePrefix(id);
  if (id.startsWith('chatgpt/') && id.length > 'chatgpt/'.length) id = id.slice('chatgpt/'.length);
  return id;
}

const EXPLICIT_VISION_MARKER = /(?:^|[-/])(?:vision|vl\d*)(?:[-.]|$)/i;

const VISION_MODEL_IDS = new Set([
  'deepseek-flash',
  'deepseek/deepseek-flash',
  'deepseek-v4-flash',
  'deepseek/deepseek-v4-flash',
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-1214',
  'deepseek-v4-1-flash-261214',
  'deepseek/deepseek-v4.1-flash',
]);

const DEEPSEEK_V41_FLASH_VARIANT = /^(?:deepseek\/)?deepseek-v4[.-]1-flash(?:-(?:ultra-fast|economy|fast|free|1017|1214|261017|261214))*(?::(?:batch|1017|1214|261017|261214))?$/i;

const TEXT_ONLY_GPT4_IDS = new Set([
  'gpt-4', 'gpt-4-0314', 'gpt-4-0613',
  'gpt-4-32k', 'gpt-4-32k-0314', 'gpt-4-32k-0613',
  'gpt-4-0125-preview', 'gpt-4-1106-preview', 'gpt-4-turbo-preview',
]);

export function classifyVisionCapability(model: string): VisionCapability {
  const id = normalizeVisionModelId(model);
  if (EXPLICIT_VISION_MARKER.test(id)) return 'vision';
  if (VISION_MODEL_IDS.has(id.toLowerCase())) return 'vision';
  if (DEEPSEEK_V41_FLASH_VARIANT.test(id)) return 'vision';
  const gptId = id.toLowerCase().replace(/^openai\//, '').replace(/:(?:auto|batch)$/, '');
  if (/^gpt-(?:oss|3\.5)(?:-|$)/.test(gptId) || TEXT_ONLY_GPT4_IDS.has(gptId)) return 'no-vision';
  if (/^gpt-(?:4o|4\.1|4\.5|4-turbo|[56](?:\.\d+)?)(?:-|$)/.test(gptId)) return 'vision';
  if (NO_VISION_ID_PREFIXES.some((p) => id.startsWith(p))) return 'no-vision';
  if (VISION_ID_PREFIXES.some((p) => id.startsWith(p))) return 'vision';
  return 'unknown';
}

export function isKnownNoVisionModel(model: string): boolean {
  return classifyVisionCapability(model) === 'no-vision';
}

export function isKnownVisionModel(model: string): boolean {
  return classifyVisionCapability(model) === 'vision';
}
