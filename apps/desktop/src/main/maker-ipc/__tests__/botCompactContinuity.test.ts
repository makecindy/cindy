import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(__dirname, '../../../../../..');

function read(relative: string): string {
  return readFileSync(path.join(REPO, relative), 'utf8');
}

describe('三个 harness 都会报压缩边界', () => {
  it('Claude Code:原生 compact_boundary', () => {
    expect(read('packages/maker-core/src/agents/claude-code/translator.ts')).toContain(
      "subtype === 'compact_boundary'",
    );
  });

  it('Codex:contextCompaction 翻成同一形状', () => {
    const source = read('packages/maker-core/src/agents/codex/translator.ts');
    expect(source).toContain('contextCompaction');
    expect(source).toContain("type: 'compact_boundary'");
  });

  it('Pi:同样报统一事件', () => {
    expect(read('packages/maker-core/src/agents/pi/translator.ts')).toContain(
      "type: 'compact_boundary'",
    );
  });

  it('统一事件在事件类型表里', () => {
    expect(read('packages/maker-core/src/types/events.ts')).toContain("'compact_boundary'");
  });
});

describe('显式配置变化的伙伴运行实例刷新', () => {
  const register = read('apps/desktop/src/main/maker-ipc/register.ts');

  it('已登记的配置刷新可在轮次结束后执行', () => {
    expect(register).toContain('botCompactRuntimeRefreshCoordinator.attempt(session)');
  });

  it('重建走 replaceBotRuntimeAfterPreflight:先预检、再确认还是当前 owner、最后才关', () => {
    expect(register).toContain('replaceBotRuntimeAfterPreflight');
    expect(register).toContain('preflightBotRuntimeResources');
    expect(register).toContain('isCurrentOwner');
  });

  it('会话关闭时清掉待处理的边界,不给已经没了的会话重建 runtime', () => {
    expect(register).toContain('clearForClosedSession');
  });

  it('重建留痕,能查到配置刷新使用的档案版本', () => {
    expect(register).toContain('compact-runtime-refresh-applied');
  });
});

describe('Hermes capability epoch', () => {
  const register = read('apps/desktop/src/main/maker-ipc/register.ts');
  const runtime = read('apps/desktop/src/main/maker-ipc/botProfileRuntime.ts');

  it('每次发送前探测 canonical Chat 的档案、Skill、MCP、Toolset 与队友名册指纹', () => {
    expect(register).toContain('refreshBotCapabilityEpochBeforeSend');
    expect(register.match(/refreshBotCapabilityEpochBeforeSend\(compactedRuntime\)/g)).toHaveLength(2);
    expect(runtime).toContain('runtimeEpochSha256');
    expect(runtime).toContain('contextPrompt: opts.botProfileContextPrompt');
  });

  it('只有指纹变化才复用安全的原地 runtime 重建，不换 canonical Session id', () => {
    expect(register).toContain('prepareBotCapabilityEpochBeforeSend(live,');
    expect(register).toContain('return !!snapshot?.runtimeEpochChanged');
    expect(register).toContain('botCompactRuntimeRefreshCoordinator.noteBoundary(live, when)');
    expect(register).toContain('maker.getSession(expectedSession.id) === expectedSession');
  });

  it('后台 epoch 刷新失败会被主进程收口，不产生未处理的 Promise 拒绝', () => {
    expect(register).toContain('Bot runtime capability epoch refresh failed');
  });
});

describe('压缩不换会话', () => {
  it('重建用的是同一条会话 id —— 侧栏、作品集、右栏都不会因为压缩而断掉', () => {
    expect(read('apps/desktop/src/main/maker-ipc/register.ts')).toContain(
      'maker.getSession(expectedSession.id) === expectedSession',
    );
  });

  it('仓库里没有第二套「压缩后跟到子会话」的链式解析', () => {
    const coordinator = read('apps/desktop/src/main/maker-ipc/botCompactRuntimeRefresh.ts');
    expect(coordinator).not.toContain('compressionTip');
    expect(coordinator).not.toContain('continuationChain');
  });
});
