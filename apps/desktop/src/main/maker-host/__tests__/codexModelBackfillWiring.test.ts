import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const makerHostSource = readFileSync(resolve(__dirname, '..', 'index.ts'), 'utf8').replace(
  /\s+/g,
  ' ',
);

describe('Codex model backfill wiring', () => {
  it('routes OAuth startup discovery through the isolated control-plane host', () => {
    expect(makerHostSource).toContain(
      "refreshLive: () => makerRef.refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer', }),",
    );
  });

  // #14730:升级后首启强制 live 刷新,陈旧缓存不再永久挡住模型列表更新。
  it('#14730: OAuth startup backfill forces live refresh on first launch after upgrade', () => {
    expect(makerHostSource).toContain(
      "const backfillVersionMarker = path.join(app.getPath('userData'), 'codex-model-backfill-version');",
    );
    expect(makerHostSource).toContain(
      'const forceLiveOnUpgrade = upgradeForcesCodexModelRefresh(lastBackfillVersion, app.getVersion());',
    );
    expect(makerHostSource).toContain('forceLive: forceLiveOnUpgrade,');
  });
});
