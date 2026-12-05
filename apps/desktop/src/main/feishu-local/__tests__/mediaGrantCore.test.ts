import { describe, expect, it } from 'vitest';
import { assertManagedImageGrant, type ManagedMediaGrantDeps } from '../mediaGrantCore.js';

function deps(overrides: Partial<ManagedMediaGrantDeps> = {}): ManagedMediaGrantDeps {
  return {
    db: {} as ManagedMediaGrantDeps['db'],
    chatAttachmentOrigin: async () => null,
    hasRef: async () => false,
    hasGhostToolGrant: async () => false,
    ...overrides,
  };
}

const blobHash = 'a'.repeat(64);

describe('Feishu Local CLI managed image grant', () => {
  // 测试价值
  // - 生产入口与可观察结果：assertManagedImageGrant 按发起 owner 的账本查 cindy-media blob 的聊天出生、人工授权与 Host 工具授权；无授权时拒绝，异步查账期间 owner 切换也拒绝。
  // - Bug／规则依据：profile 级 blob store 不等于 owner ledger；ghost.ts 的既有附件过户要求 chatAttachmentOrigin / grant 检查。Codex P1（PR #11697 discussion_r4811466202）。
  // - 现有覆盖缺口：Desktop/Node Host 的 resolveManagedImage 此前只校验地址与 MIME，没有按 owner 账本授权。
  // - 最小失败输入：B owner binding + A-only blobHash + 当前 owner ledger 无任何出生或授权行；修复前会被复制进过户目录。
  // - tier：unit（纯注入 deps，不接触真实 SQLite、Electron 或文件系统）。
  // - 实测耗时：pnpm --filter desktop exec vitest run src/main/feishu-local/__tests__/mediaGrantCore.test.ts，<1s。
  it('rejects a blob with no owner ledger origin or grant', async () => {
    const binding = { ownerKey: 'owner-b', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps())).rejects.toThrow('MEDIA_NOT_GRANTED');
  });

  it('rejects a handoff without an owner binding', async () => {
    await expect(assertManagedImageGrant({ blobHash }, undefined, deps())).rejects.toThrow('MEDIA_OWNER_BINDING_REQUIRED');
  });

  it('rejects cached-image references without owner-bound blob provenance', async () => {
    const binding = { ownerKey: 'owner-b', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({}, binding, deps())).rejects.toThrow('MEDIA_NOT_GRANTED');
  });

  it('accepts chat-provenance blobs and explicit owner ledger grants', async () => {
    const binding = { ownerKey: 'owner-a', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      chatAttachmentOrigin: async () => 'user',
    }))).resolves.toBeUndefined();
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      hasRef: async () => true,
    }))).resolves.toBeUndefined();
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      hasGhostToolGrant: async () => true,
    }))).resolves.toBeUndefined();
  });

  it('fails closed if the owner changes while ledger reads are pending', async () => {
    let owner = 'owner-a';
    const binding = {
      ownerKey: owner,
      assertCurrent: () => {
        if (owner !== 'owner-a') throw new Error('owner changed');
      },
    };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      chatAttachmentOrigin: async () => {
        owner = 'owner-b';
        return 'user';
      },
    }))).rejects.toThrow('MEDIA_OWNER_CHANGED');
  });
});
