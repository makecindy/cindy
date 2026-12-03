/**
 * 模型是哪一家厂商的：只管显示上的归类(模型选择器里按厂商分的二级菜单、设置里「按品牌」)。Desktop 与 Mobile 用同一份判断，
 * 同一个聚合来源在两端分出来的厂商才一样。绝不用它合并 id、选路或推断能力。
 */
import { isCindyAutoModelId } from './provider-identity.js';
import type { CatalogModel } from './types.js';
import type { ProviderLogoKind } from './providerBranding.js';

export interface ModelBrand {
  key: string;
  label: string;
  logoKind?: ProviderLogoKind;
}

const brands: Record<string, ModelBrand> = {
  anthropic: { key: 'anthropic', label: 'Anthropic', logoKind: 'anthropic' },
  openai: { key: 'openai', label: 'OpenAI', logoKind: 'openai' },
  google: { key: 'google', label: 'Google', logoKind: 'google' },
  deepseek: { key: 'deepseek', label: 'DeepSeek', logoKind: 'deepseek' },
  qwen: { key: 'qwen', label: 'Qwen', logoKind: 'alibaba' },
  moonshot: { key: 'moonshot', label: 'Moonshot', logoKind: 'moonshot' },
  zai: { key: 'zai', label: 'Z.ai', logoKind: 'zai' },
  tencent: { key: 'tencent', label: 'Tencent', logoKind: 'tencentcloud' },
  meta: { key: 'meta', label: 'Meta', logoKind: 'meta' },
  xai: { key: 'xai', label: 'xAI', logoKind: 'xai' },
  minimax: { key: 'minimax', label: 'MiniMax', logoKind: 'minimax' },
  bytedance: { key: 'bytedance', label: 'ByteDance', logoKind: 'volcengine' },
  alibaba: { key: 'alibaba', label: 'Alibaba', logoKind: 'alibaba' },
  xiaomi: { key: 'xiaomi', label: 'Xiaomi', logoKind: 'xiaomimimo' },
  stepfun: { key: 'stepfun', label: 'StepFun', logoKind: 'stepfun' },
  elevenlabs: { key: 'elevenlabs', label: 'ElevenLabs' },
  voyage: { key: 'voyage', label: 'Voyage' },
};

const namespaces: Record<string, string> = {
  'anthropic-claude': 'anthropic',
  chatgpt: 'openai',
  codex: 'openai',
  moonshotai: 'moonshot',
  'z-ai': 'zai',
  'x-ai': 'xai',
  'x-ai-grok': 'xai',
  'bytedance-seed': 'bytedance',
  'meta-llama': 'meta',
  xiaomimimo: 'xiaomi',
};

/** Display identity only. Never use these labels to merge IDs, select a route or infer capabilities. */
export function modelBrand(model: Pick<CatalogModel, 'id'>): ModelBrand | undefined {
  // Cindy Auto is a server route, not a vendor: `auto/<groupId>` must group like the preset `auto`.
  if (isCindyAutoModelId(model.id)) return undefined;
  const id = model.id.toLowerCase();
  const slash = id.indexOf('/');
  if (slash > 0) {
    const namespace = id.slice(0, slash);
    const key = Object.hasOwn(namespaces, namespace) ? namespaces[namespace]! : namespace;
    const known = Object.hasOwn(brands, key) ? brands[key] : undefined;
    return known ?? { key: `namespace:${namespace}`, label: model.id.slice(0, slash) };
  }
  const families: Array<[RegExp, string]> = [
    [/^claude-/, 'anthropic'],
    [/^(?:gpt-|o[134](?:-|$))/, 'openai'],
    [/^gemini-/, 'google'],
    [/^deepseek-/, 'deepseek'],
    [/^qwen(?:\d|[-/])/, 'qwen'],
    [/^glm-/, 'zai'],
    [/^kimi-/, 'moonshot'],
    [/^grok-/, 'xai'],
    [/^hy\d/, 'tencent'],
    [/^(?:seedream|seedance|doubao-)/, 'bytedance'],
    [/^mimo-/, 'xiaomi'],
    [/^llama-/, 'meta'],
    [/^step-/, 'stepfun'],
  ];
  return brands[families.find(([pattern]) => pattern.test(id))?.[1] ?? ''];
}

/** 这个厂商是不是内置表里认识的(有固定的名字，可以本地化)；按 id 前缀临时认出来的不是。 */
export function isKnownModelBrand(key: string): boolean {
  return Object.hasOwn(brands, key);
}
