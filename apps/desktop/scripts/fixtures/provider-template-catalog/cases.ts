import retainedDeepSeek from '../../../src/renderer/__tests__/fixtures/deepseek-retained-catalog.json';
import { BUNDLED_CATALOG, parseCatalog } from '@cindy/model-providers';
export const presets = BUNDLED_CATALOG.presets ?? [];
export const deployments = ['sub2api', 'litellm', 'lmstudio', 'llamacpp', 'vllm'];
export const bindInput = (url: string) => url.replace(/\{([^}]+)\}/g, (_, key) => key === 'location' ? 'us-central1' : key === 'endpoint' ? 'relay.example/team' : 'ReviewAccount');
const sharedInterfaceInputs: Record<string, string[]> = {
  'https://api.z.ai/api/coding/paas/v4': ['zhipu-glm-global', 'zai-coding-plan-global'],
};
export const cases = presets.flatMap(p => {
  const urls = [...new Set(Object.values(p.runtimes).flatMap(rt => rt ? [bindInput(rt.baseUrl)] : []))];
  return [
    { id: `wizard-${p.id}`, kind: 'wizard', providerId: p.id, address: '', expectedIds: [p.id] },
    ...urls.map((address, i) => ({ id: `address-${p.id}-${i}`, kind: 'address', providerId: p.id, address,
      expectedIds: p.id === 'magpie' ? [] : sharedInterfaceInputs[address] ?? (deployments.includes(p.id) ? [p.id] : presets.filter(other => !deployments.includes(other.id)
        && Object.values(other.runtimes).some(rt => rt && bindInput(rt.baseUrl) === address)).map(other => other.id)),
    })),
  ];
});

export const retainedPreset = parseCatalog({ version: '2', providers: BUNDLED_CATALOG.providers, presets: [retainedDeepSeek.preset] }).presets![0];
cases.push({ id: 'wizard-deepseek-retained', kind: 'wizard', providerId: 'deepseek', address: '', expectedIds: ['deepseek'] });
