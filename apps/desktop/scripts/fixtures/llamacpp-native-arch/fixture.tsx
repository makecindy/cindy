import { mountPage } from '../../ui-page/harness';
import { LlamaCppProviderDetail } from '../../../src/renderer/components/settings/LlamaCppProviderDetail';

const catalog = [
  {
    id: 'qwen-fixture',
    name: 'Qwen fixture 8B',
    aliases: [],
    descriptions: { en: 'Fixture model description', 'zh-CN': '示例模型说明' },
    variants: [
      {
        repo: 'owner/model-GGUF',
        file: 'model-Q4_K_M.gguf',
        quantization: 'Q4_K_M',
        sizeBytes: 5_000_000_000,
        verifiedAt: '2026-12-01',
      },
    ],
  },
];
const models = [
  { id: 'model-aaaaaaaaaaaaaaaaaaaaaaaa', repo: 'owner/model-GGUF', file: 'model-Q4_K_M.gguf', size: 5_000_000_000 },
];

mountPage({
  host: (ctx) => ({
    maker: {
      llamaCppStatus: async () => ({
        installed: true,
        supported: true,
        running: false,
        canConfigure: true,
        canPauseDownload: true,
        version: 'b13171',
        models,
        catalog,
        recommendation: { featuredIds: ['qwen-fixture'], memoryGb: 64, appleSilicon: false },
        ...(ctx.case === 'installing'
          ? {
              operation: {
                kind: 'install',
                completed: 180_000_000,
                total: 520_000_000,
                bytesPerSecond: 12_000_000,
              },
              runtimeUpgrade: 'nativeArch',
            }
          : ctx.case === 'native'
            ? {}
            : { runtimeUpgrade: 'nativeArch' }),
      }),
      llamaCppInstall: async () => undefined,
      llamaCppFiles: async () => [],
      llamaCppDownload: async () => undefined,
      llamaCppStart: async () => undefined,
      llamaCppStop: async () => undefined,
      llamaCppCancel: async () => undefined,
    },
  }),
  render: () => (
    <div style={{ maxWidth: 720 }}>
      <LlamaCppProviderDetail onChanged={() => undefined} />
    </div>
  ),
});
