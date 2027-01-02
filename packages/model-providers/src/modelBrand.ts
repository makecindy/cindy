import { isCindyAutoModelId } from './provider-identity.js';
import type { CatalogModel } from './types.js';
import type { ProviderLogoKind } from './providerBranding.js';
import { recognizedModelFamily } from './modelIdentityRules.js';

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

const familyBrands: Record<string, string> = {
  kimi: 'moonshot',
  glm: 'zai',
  hunyuan: 'tencent',
  seed: 'bytedance',
  mimo: 'xiaomi',
};

export function modelBrand(model: Pick<CatalogModel, 'id'>): ModelBrand | undefined {
  if (isCindyAutoModelId(model.id)) return undefined;
  const slash = model.id.indexOf('/');
  const namespace = slash > 0 ? model.id.slice(0, slash).toLowerCase() : undefined;
  if (namespace === 'alibaba') {
    const family = recognizedModelFamily(model.id.slice(slash + 1));
    return family === 'qwen' ? brands.qwen : brands.alibaba;
  }
  const family = recognizedModelFamily(model.id);
  const key = family && Object.hasOwn(familyBrands, family) ? familyBrands[family]! : family;
  if (key && Object.hasOwn(brands, key)) return brands[key];
  if (!namespace) return undefined;
  return Object.hasOwn(brands, namespace)
    ? brands[namespace]
    : { key: `namespace:${namespace}`, label: model.id.slice(0, slash) };
}

export function isKnownModelBrand(key: string): boolean {
  return Object.hasOwn(brands, key);
}
