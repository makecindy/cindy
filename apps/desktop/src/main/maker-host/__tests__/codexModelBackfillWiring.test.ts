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

  // #14730:静态契约保留(engineering-conventions §3.2):index.ts 的 fs 胶水无法在
  // 单测环境运行;版本标记读写、首次/同版本/升级行为与强刷一次性消费由
  // codexModelBackfill.test.ts 的可注入入口(createUpgradeForceLiveFlag / 协调器)覆盖。
  // 此处仅锁定生产接线确实把升级强刷标志传给了 OAuth 协调器。
  it('#14730: production wiring passes the upgrade force flag to the OAuth coordinator', () => {
    expect(makerHostSource).toContain('forceLive: forceLiveOnUpgrade,');
  });
});
