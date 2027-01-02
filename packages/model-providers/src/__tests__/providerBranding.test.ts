import { describe, expect, it } from 'vitest';

import { BUNDLED_CATALOG } from '../catalog.js';
import { isKnownModelBrand, modelBrand } from '../modelBrand.js';
import {
  hasProviderLogo,
  isProviderLogoKind,
  mediaProtocolLogoKind,
  PROVIDER_LOGO_PATHS,
  resolveProviderLogoKind,
} from '../providerBranding.js';

describe('provider branding', () => {
  it.each([
    ['anthropic', 'anthropic'],
    ['openai', 'openai'],
    ['xd', 'cindy'],
  ] as const)('maps built-in provider %s to its official mark', (providerId, logoKind) => {
    expect(resolveProviderLogoKind(providerId)).toBe(logoKind);
  });

  it('covers every bundled provider and preset id', () => {
    const entries = [...BUNDLED_CATALOG.providers, ...(BUNDLED_CATALOG.presets ?? [])];
    for (const entry of entries) {
      expect(hasProviderLogo(entry.id), entry.id).toBe(true);
    }
  });

  it.each(['https://chatgpt.com/backend-api/codex', 'https://api.openai.com/v1'])(
    'uses the same OpenAI mark for independent account/API connections: %s', upstream => {
      expect(resolveProviderLogoKind('openai-independent', {
        codex: { upstream }, 'claude-code': { upstream }, pi: { upstream },
      })).toBe(resolveProviderLogoKind('openai'));
      expect(resolveProviderLogoKind('renamed-work-account', { codex: { upstream } })).toBe('openai');
    },
  );

  it('does not brand lookalike ChatGPT endpoints as OpenAI', () => {
    expect(resolveProviderLogoKind('custom', {
      codex: { upstream: 'https://chatgpt.com.example.org/v1' },
    })).toBeNull();
  });

  it('matches regional Vertex AI hosts without matching arbitrary dotted prefixes', () => {
    expect(resolveProviderLogoKind('custom-vertex', {
      pi: { upstream: 'https://us-central1-aiplatform.googleapis.com/v1' },
    })).toBe('google');
    expect(resolveProviderLogoKind('custom-vertex', {
      pi: { upstream: 'https://evil.example-aiplatform.googleapis.com/v1' },
    })).toBeNull();
  });

  it('uses a dedicated xAI mark', () => {
    expect(resolveProviderLogoKind('xai')).toBe('xai');
    expect(PROVIDER_LOGO_PATHS.xai).not.toBe(PROVIDER_LOGO_PATHS.openrouter);
  });
  it('keeps the OpenHubs mark on renamed official connections without matching lookalike domains', () => {
    expect(resolveProviderLogoKind('openhubs')).toBe('openhubs');
    expect(resolveProviderLogoKind('my-account', { pi: { upstream: 'https://openhubs.zhidemai.com/v1' } })).toBe('openhubs');
    expect(resolveProviderLogoKind('my-account', { pi: { upstream: 'https://openhubs.zhidemai.com.evil.example/v1' } })).toBeNull();
  });

  it('only infers Ainestra Cloud branding from the official API host', () => {
    expect(resolveProviderLogoKind('renamed', {
      pi: { upstream: 'https://api.ainestracloud.com/v1' },
    })).toBe('ainestra-cloud');
    expect(resolveProviderLogoKind('custom', {
      pi: { upstream: 'https://api.ainestracloud.com.example.org/v1' },
    })).toBeNull();
    expect(resolveProviderLogoKind('custom', {
      pi: { upstream: 'https://tenant.api.ainestracloud.com/v1' },
    })).toBeNull();
  });

  it('recognizes the Voight mark on exact official connections', () => {
    expect(resolveProviderLogoKind('voight')).toBe('voight');
    expect(resolveProviderLogoKind('renamed', {
      pi: { upstream: 'https://gateway.voight.xyz/v1' },
    })).toBe('voight');
    for (const host of ['gateway.voight.xyz.example.org', 'tenant.gateway.voight.xyz']) {
      expect(resolveProviderLogoKind('custom', {
        pi: { upstream: `https://${host}/v1` },
      })).toBeNull();
    }
  });

  it('recognizes the MartLLM mark on exact official connections', () => {
    expect(resolveProviderLogoKind('martllm')).toBe('martllm');
    expect(resolveProviderLogoKind('renamed', {
      pi: { upstream: 'https://api.martllm.com/v1' },
    })).toBe('martllm');
    for (const host of ['api.martllm.com.example.org', 'tenant.api.martllm.com']) {
      expect(resolveProviderLogoKind('custom', {
        pi: { upstream: `https://${host}/v1` },
      })).toBeNull();
    }
  });

  it('recognizes QuickSilver Pro on the exact API host', () => {
    expect(resolveProviderLogoKind('quicksilverpro')).toBe('quicksilverpro');
    expect(resolveProviderLogoKind('renamed', {
      pi: { upstream: 'https://api.quicksilverpro.io/v1' },
    })).toBe('quicksilverpro');
    for (const host of ['api.quicksilverpro.io.example.org', 'tenant.api.quicksilverpro.io']) {
      expect(resolveProviderLogoKind('custom', { pi: { upstream: 'https://' + host + '/v1' } })).toBeNull();
    }
  });

  it('only infers TrustedRouter branding from the official API host', () => {
    expect(resolveProviderLogoKind('renamed', {
      pi: { upstream: 'https://api.trustedrouter.com/v1' },
    })).toBe('trustedrouter');
    expect(resolveProviderLogoKind('custom', {
      pi: { upstream: 'https://api.trustedrouter.com.example.org/v1' },
    })).toBeNull();
    expect(resolveProviderLogoKind('custom', {
      pi: { upstream: 'https://tenant.api.trustedrouter.com/v1' },
    })).toBeNull();
  });

  it.each([
    ['ollama', 'ollama'],
    ['cindy-local-ollama', 'ollama'],
    ['lmstudio', 'lmstudio'],
    ['cindy-local-lmstudio', 'lmstudio'],
    ['llamacpp', 'llamacpp'],
    ['vllm', 'vllm'],
    ['magpie', 'magpie'],
  ] as const)('maps provider id %s to %s', (providerId, logoKind) => {
    expect(resolveProviderLogoKind(providerId)).toBe(logoKind);
    expect(hasProviderLogo(providerId)).toBe(true);
  });

  it('only infers Vercel branding from the exact AI Gateway host', () => {
    expect(resolveProviderLogoKind('renamed', {
      codex: { upstream: 'https://ai-gateway.vercel.sh/v1' },
    })).toBe('vercel');
    expect(resolveProviderLogoKind('renamed', {
      codex: { upstream: 'https://my-openrouter-proxy.vercel.sh/v1' },
    })).toBeNull();
    expect(resolveProviderLogoKind('renamed', {
      codex: { upstream: 'https://tenant.ai-gateway.vercel.sh/v1' },
    })).toBeNull();
  });

  it('guards runtime logo values before indexing shared paths', () => {
    expect(isProviderLogoKind('cindy')).toBe(true);
    expect(isProviderLogoKind('vercel')).toBe(true);
    expect(isProviderLogoKind('future-brand')).toBe(false);
    expect(isProviderLogoKind(null)).toBe(false);
  });

  it('keeps preset branding after a user-facing provider id changes', () => {
    for (const preset of BUNDLED_CATALOG.presets ?? []) {
      if (Object.values(preset.runtimes).some((runtime) => runtime?.baseUrlEditable)) continue;
      const routing: Record<string, { upstream: string }> = {};
      for (const [agent, runtime] of Object.entries(preset.runtimes)) {
        if (runtime) routing[agent] = { upstream: runtime.baseUrl };
      }
      expect(hasProviderLogo('renamed-provider', routing), preset.id).toBe(true);
    }
  });

  it.each([
    'https://aiplatform.googleapis.com',
    'https://us-central1-aiplatform.googleapis.com',
    'https://aiplatform.us.rep.googleapis.com',
    'https://aiplatform.eu.rep.googleapis.com',
  ])('brands official Vertex hosts as Google: %s', upstream => {
    expect(resolveProviderLogoKind('renamed-vertex', { pi: { upstream } })).toBe('google');
  });

  it('does not brand a lookalike Vertex host as Google', () => {
    expect(resolveProviderLogoKind('lookalike', {
      pi: { upstream: 'https://aiplatform.googleapis.com.evil.test' },
    })).toBeNull();
  });

  it('brands the official Azure Cognitive Services host as Azure', () => {
    expect(resolveProviderLogoKind('renamed-azure', {
      pi: { upstream: 'https://my-resource.cognitiveservices.azure.com/openai/v1' },
    })).toBe('azure');
    expect(resolveProviderLogoKind('lookalike', {
      pi: { upstream: 'https://my-resource.cognitiveservices.azure.com.evil.test/openai/v1' },
    })).toBeNull();
  });

  it('rejects spoofed hosts, malformed URLs, and mixed-brand routing deterministically', () => {
    expect(
      hasProviderLogo('lookalike', {
        codex: { upstream: 'https://openrouter.ai.evil.example/v1' },
      }),
    ).toBe(false);
    expect(
      hasProviderLogo('malformed', { codex: { upstream: 'not a url' } }),
    ).toBe(false);
    expect(
      hasProviderLogo('mixed-brands', {
        codex: { upstream: 'https://api.openai.com/v1' },
        'claude-code': { upstream: 'https://api.anthropic.com/v1' },
      }),
    ).toBe(false);
    expect(
      hasProviderLogo('mixed-brands-reversed', {
        'claude-code': { upstream: 'https://api.anthropic.com/v1' },
        codex: { upstream: 'https://api.openai.com/v1' },
      }),
    ).toBe(false);
  });

  it('groups flat MiniMax IDs with their namespaced variants without overriding other namespaces', () => {
    const brand = { key: 'minimax', label: 'MiniMax', logoKind: 'minimax' };
    for (const id of ['minimax-m4', 'MiniMax-M3.1-Flash', 'minimax/minimax-m4']) {
      expect(modelBrand({ id }), id).toEqual(brand);
    }
    expect(modelBrand({ id: 'custom/minimax-m4' })?.key).toBe('namespace:custom');
    expect(modelBrand({ id: 'minimaximal-m4' })).toBeUndefined();
  });

  it.each([
    ['alibaba/cosyvoice-v3.5-plus', 'alibaba', 'Alibaba'],
    ['alibaba/wan2.6-i2v', 'alibaba', 'Alibaba'],
    ['Alibaba/Wan2.6-i2v', 'alibaba', 'Alibaba'],
    ['alibaba/qwen3-max', 'qwen', 'Qwen'],
    ['alibaba/QWEN3-TTS', 'qwen', 'Qwen'],
    ['qwen/qwen3.8-omni-flash', 'qwen', 'Qwen'],
    ['xd/alibaba-qwen3-max', 'qwen', 'Qwen'],
  ] as const)('labels %s as %s', (id, key, label) => {
    expect(modelBrand({ id })).toEqual({ key, label, logoKind: 'alibaba' });
  });

  it('preserves a private namespace around an Alibaba model name', () => {
    expect(modelBrand({ id: 'custom/alibaba-qwen3-max' })?.key).toBe('namespace:custom');
  });

  it('keeps bare Seedream and Seedance media IDs under the ByteDance brand', () => {
    for (const id of ['seedream-5', 'seedance-2.0', 'doubao-seed-2.1-lite']) {
      expect(modelBrand({ id }), id).toEqual({ key: 'bytedance', label: 'ByteDance', logoKind: 'volcengine' });
    }
  });

  it('resolves Xiaomi, Meta, and StepFun model brands with official SVG logo marks', () => {
    const cases = [
      ['xiaomi/mimo-v2.6-pro', 'xiaomi', 'Xiaomi', 'xiaomimimo'],
      ['mimo-v2.6-pro', 'xiaomi', 'Xiaomi', 'xiaomimimo'],
      ['meta/muse-spark-1.2', 'meta', 'Meta', 'meta'],
      ['meta-llama/llama-4-maverick', 'meta', 'Meta', 'meta'],
      ['llama-4-scout', 'meta', 'Meta', 'meta'],
      ['stepfun/step-3.7-flash', 'stepfun', 'StepFun', 'stepfun'],
      ['step-5-preview', 'stepfun', 'StepFun', 'stepfun'],
    ] as const;
    for (const [id, key, label, logoKind] of cases) {
      expect(modelBrand({ id }), id).toEqual({ key, label, logoKind });
      expect(isKnownModelBrand(key), key).toBe(true);
      expect(isProviderLogoKind(logoKind), logoKind).toBe(true);
      expect(PROVIDER_LOGO_PATHS[logoKind]).toBeTruthy();
    }
    expect(resolveProviderLogoKind('meta')).toBe('meta');
    expect(resolveProviderLogoKind('stepfun')).toBe('stepfun');
    expect(resolveProviderLogoKind('renamed-stepfun', { pi: { upstream: 'https://api.stepfun.com/v1' } })).toBe('stepfun');
  });

  it('maps TokenHub media protocols to the same marks as a personal TokenHub connection and leaves unknown protocols unbranded', () => {
    expect(['gn-image', 'og-image', 'minimax-image', 'minimax-video-v2', 'minimax-tts', 'si-image', 'vega-videos', 'vega-videos-rtc', 'future']
      .map(family => mediaProtocolLogoKind(`tokenhub-${family}`)))
      .toEqual(['tencentcloud', 'tencentcloud', 'minimax', 'minimax', 'minimax', 'volcengine', 'tencentcloud', 'tencentcloud', 'tencentcloud']);
    expect(mediaProtocolLogoKind('other-image')).toBeUndefined();
    expect(mediaProtocolLogoKind(undefined)).toBeUndefined();
  });
});
