import type { ModelMetadata } from './modelMetadataLayers.js';
import { providerPresetOAuth } from './providerPresetOAuth.js';
import type { OAuthProviderDescriptor } from './types.js';

const chinaPlanOAuth = providerPresetOAuth('minimax-cn')!;

// The China M Plan and Token Plan keep these IDs as aliases of M3.1 Flash.
// https://platform.minimaxi.com/docs/faq/models.md
// https://platform.minimaxi.com/docs/guides/text-models-matrix.md
// https://platform.minimaxi.com/docs/api-reference/text-chat-anthropic.md
// https://platform.minimaxi.com/docs/m-plan/codex.md (512K = 524288)
const m31Flash: Readonly<ModelMetadata> = {
  contextWindow: 1_000_000,
  contextWindowMax: 1_000_000,
  maxOutputTokens: 524_288,
  modalities: { input: ['text', 'image', 'video'], output: ['text'] },
  supportsImageInput: true,
  supportsToolCalls: true,
  supportsFastMode: false,
};

const chinaPlanModels = new Map([
  ['MiniMax-M2.7', m31Flash],
  ['MiniMax-M2.7-highspeed', m31Flash],
]);

export function miniMaxPlanModelMetadata(
  modelId: string,
  oauth: OAuthProviderDescriptor | undefined,
  route: { baseUrl: string; wireProtocol?: string; requestPath?: string },
): Readonly<ModelMetadata> | undefined {
  if (oauth?.flow !== 'device-code' || chinaPlanOAuth.flow !== 'device-code'
      || oauth.deviceAuthorizationUrl !== chinaPlanOAuth.deviceAuthorizationUrl
      || oauth.tokenUrl !== chinaPlanOAuth.tokenUrl) return undefined;
  const baseUrl = route.baseUrl.replace(/\/+$/, '');
  const isMessages = baseUrl === 'https://api.minimaxi.com/anthropic'
    && route.wireProtocol === 'anthropic-messages'
    && (!route.requestPath || route.requestPath === '/v1/messages');
  const isResponses = baseUrl === 'https://api.minimaxi.com/v1'
    && route.wireProtocol === 'openai-responses'
    && (!route.requestPath || route.requestPath === '/responses');
  return isMessages || isResponses ? chinaPlanModels.get(modelId) : undefined;
}
