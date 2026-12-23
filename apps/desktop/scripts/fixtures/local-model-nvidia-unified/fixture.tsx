import { mountPage, subscription } from '../../ui-page/harness';
import { LlamaCppProviderDetail } from '../../../src/renderer/components/settings/LlamaCppProviderDetail';
import { OllamaProviderDetail } from '../../../src/renderer/components/settings/OllamaProviderDetail';
import { resolveLlamaCppModelLists } from '../../../src/shared/llamaCppCatalog';
import {
  resolveOllamaModelLists,
  type LocalModelRecommendInput,
} from '../../../src/shared/localModelRuntime';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function host(caseName: string): LocalModelRecommendInput {
  return caseName.endsWith('64')
    ? {
        platform: 'win32',
        arch: 'arm64',
        totalmemBytes: Math.round(31.5 * GIB),
        gpu: { kind: 'nvidia-unified', name: 'NVIDIA RTX Spark N1X', dedicatedBytes: 32000 * MIB },
      }
    : {
        platform: 'win32',
        arch: 'arm64',
        totalmemBytes: Math.round(63.6 * GIB),
        gpu: {
          kind: 'nvidia-unified',
          name: 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)',
          dedicatedBytes: 64000 * MIB,
        },
      };
}

mountPage({
  host: (ctx) => {
    const input = host(ctx.case);
    const llama = resolveLlamaCppModelLists(input);
    const ollama = resolveOllamaModelLists(input);
    return {
      maker: {
        llamaCppStatus: async () => ({
          installed: true,
          supported: true,
          running: false,
          canConfigure: true,
          canPauseDownload: true,
          version: 'b13642',
          models: [],
          ...llama,
        }),
        llamaCppInstall: async () => undefined,
        llamaCppFiles: async () => [],
        llamaCppDownload: async () => undefined,
        llamaCppStart: async () => undefined,
        llamaCppStop: async () => undefined,
        llamaCppCancel: async () => undefined,
        localModelList: async () => ({
          status: { runtime: 'ollama', kind: 'ready', appInstalled: true, version: '0.40.25' },
          models: [],
          recommended: ollama.featured[0] ?? null,
          pull: null,
          pulls: [],
          pausedPull: null,
          detectedLocalPresetIds: [],
          ...ollama,
        }),
        localModelPull: async () => undefined,
        localModelAbort: async () => ({ ok: true }),
        localModelDiscardPaused: async () => undefined,
        onProvidersChanged: subscription('providers-changed'),
        onLocalModelPullProgress: subscription('local-model-pull'),
        onLocalModelStatus: subscription('local-model-status'),
        onLocalModelInstallProgress: subscription('local-model-install'),
      },
    };
  },
  render: (ctx) => (
    <div style={{ maxWidth: 720 }}>
      {ctx.case.startsWith('ollama') ? (
        <OllamaProviderDetail onChanged={() => undefined} />
      ) : (
        <LlamaCppProviderDetail onChanged={() => undefined} />
      )}
    </div>
  ),
});
