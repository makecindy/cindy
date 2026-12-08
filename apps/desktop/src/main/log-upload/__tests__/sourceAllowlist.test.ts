import { describe, expect, it } from 'vitest';

import { isAllowedScope, __testing } from '../sourceAllowlist';

describe('working directory diagnostics scope', () => {
  it('allows only the path-free exact scope, not content-bearing roots or future children', () => {
    expect(isAllowedScope('workdir-diagnostics')).toBe(true);
    for (const scope of ['workdir-diagnostics/paths', 'workdir-diagnostics:paths', 'r:workdir-diagnostics', 'maker-ipc', 'workdir-probe-host']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('session start timing scope', () => {
  it('allows only the numeric timing scope, not future children or the maker-ipc root', () => {
    expect(isAllowedScope('session-start-timing')).toBe(true);
    for (const scope of ['session-start-timing:detail', 'session-start-timing/x', 'r:session-start-timing', 'session-start', 'maker-ipc']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('memory usage scope', () => {
  it('allows only the numeric sample scope, not future children', () => {
    expect(isAllowedScope('memory-usage')).toBe(true);
    for (const scope of ['memory-usage:titles', 'memory-usage/heap', 'r:memory-usage', 'memory']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('remote desktop display backend scope', () => {
  it('allows only the XWayland diagnostic, not the remote-desktop root or its other children', () => {
    expect(isAllowedScope('remote-desktop:display-backend')).toBe(true);
    for (const scope of ['remote-desktop', 'remote-desktop:controller', 'remote-desktop:display-backend/x', 'r:remote-desktop:display-backend']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('放行：基础设施来源', () => {
  it.each([
    ['lifecycle', '退出编排与 render-process-gone'],
    ['process', 'uncaughtException 全栈 —— 崩溃排查的主要证据'],
    ['startup-diagnostics', '退出尸检结论'],
    ['updateService', '更新链路'],
    ['clientEndpoints', '端点清单拉取'],
    ['DbClient', '数据库连接与语句层错误'],
    ['authManager', '鉴权'],
    ['logger', '格式哨兵'],
  ])('%s 放行（%s）', (scope) => {
    expect(isAllowedScope(scope)).toBe(true);
  });

  it.each([
    'authManager/refresh',
    'updateService:download',
    'clientEndpoints/resolve',
  ])('根放行的子 scope 跟随根：%s', (scope) => {
    expect(isAllowedScope(scope)).toBe(true);
  });

  it('两种子 scope 分隔符都认（仓库里 / 与 : 都在用）', () => {
    expect(isAllowedScope('authManager/refresh')).toBe(true);
    expect(isAllowedScope('authManager:refresh')).toBe(true);
  });
});

describe('拒绝：会打用户内容的来源', () => {
  it.each([
    ['console', '第三方库与漏网 console.log 的兜底落点，内容不可控'],
    ['voice-input:recorder', '听写草稿 = 用户语音内容'],
    ['desktop-commands', '命令行 = 用户输入'],
    ['terminal/pty-manager', '终端内容'],
    ['file-browser/search', '文件路径与内容'],
    ['session-search', '搜索关键词'],
    ['chat-history-search', '搜索关键词'],
    ['maker-ipc', 'agent 编排,带提示词'],
    ['brain', '插件运行时诊断与第三方标识'],
    ['brain-runtime', '插件运行时,带用户内容'],
    ['skillhub:publishService', '用户内容'],
    ['secrets:builtin-api-key', '凭证相关'],
    ['providerSecretStore', '凭证相关'],
    ['learn-host:evidence', '用户内容'],
    ['goal-host', '用户内容'],
    ['mcp/cindy_memory', '用户记忆内容'],
    ['im:msg-persist', 'IM 消息正文'],
    ['git-context/ipc', '仓库内容与路径'],
    ['worktree:dirty', '工作目录路径'],
  ])('%s 不放行（%s）', (scope) => {
    expect(isAllowedScope(scope)).toBe(false);
  });

  it('⚠️ renderer-console（渲染进程 console 转发）不放行，renderer-guard（加载失败信号）放行', () => {
    expect(isAllowedScope('renderer-console')).toBe(false);
    expect(isAllowedScope('renderer-guard')).toBe(true);
  });

  it('渲染进程转发的日志整类不放行（r: 前缀天然不在名单内）', () => {
    for (const root of __testing.ALLOWED_ROOT_SCOPES) {
      expect(isAllowedScope(`r:${root}`)).toBe(false);
    }
  });

  it('agent 流的 scope 不在 main 白名单内（proxy 走 agentLogReader 自己那条窄规则）', () => {
    for (const scope of ['maker', 'maker/s:abc', 'cc-proxy/req', 'codex-proxy/req']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('deny-by-default 与根锚定', () => {
  it('未知来源一律不放行', () => {
    for (const scope of ['brand-new-module', 'someFutureFeature', 'x', 'unknown/deep/scope']) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });

  it('空 scope 不放行', () => {
    expect(isAllowedScope('')).toBe(false);
  });

  it('前缀蹭名不放行（根锚定，不是 startsWith 裸判）', () => {
    expect(isAllowedScope('lifecycle-evil')).toBe(false);
    expect(isAllowedScope('authManagerEvil')).toBe(false);
    expect(isAllowedScope('xlifecycle')).toBe(false);
    expect(isAllowedScope('evil-device-link')).toBe(false);
  });
});

describe('排除表优先于放行表', () => {
  it.each(__testing.DENIED_SUB_SCOPES)('%s 被拦（会带本地路径/媒体内容）', (scope) => {
    expect(isAllowedScope(scope)).toBe(false);
  });

  it('被排除的子 scope 其更深层也被拦', () => {
    expect(isAllowedScope('device-link:mediaFetch/inner')).toBe(false);
  });

  it('⚠️ 排除匹配分隔符无关：每个排除项的 / 与 : 两种形式都命中', () => {
    for (const denied of __testing.DENIED_SUB_SCOPES) {
      const slash = denied.replace(/:/g, '/');
      const colon = denied.replace(/\//g, ':');
      expect(__testing.matchesDeniedSubScope(slash)).toBe(true);
      expect(__testing.matchesDeniedSubScope(colon)).toBe(true);
      expect(__testing.matchesDeniedSubScope(`${slash}/inner`)).toBe(true);
      expect(__testing.matchesDeniedSubScope(`${colon}:inner`)).toBe(true);
    }
  });

  it('⚠️ 假设 localDb 被误加回根放行，localDb:messages（冒号形式）仍被排除表挡住', () => {
    expect(__testing.matchesDeniedSubScope('localDb:messages')).toBe(true);
    expect(__testing.matchesDeniedSubScope('localDb/messages')).toBe(true);
  });
});

describe('device-link：精确匹配，子 scope 不跟着放行', () => {
  it('只放行明确列出的基础设施诊断，不继承到子 scope', () => {
    expect(isAllowedScope('device-link')).toBe(true);
    expect(isAllowedScope('device-link:cross-process-lock')).toBe(true);
    for (const scope of ['device-link:ipc-diagnostics', 'device-link:execution-diagnostics', 'device-link-transfer']) {
      expect(isAllowedScope(scope)).toBe(true);
      expect(isAllowedScope(`${scope}/payload`)).toBe(false);
      expect(isAllowedScope(`r:${scope}`)).toBe(false);
    }
  });

  it('⚠️ device-link:ipc 不放行（会把镜像缓存清理的 root / remaining 路径写进日志）', () => {
    expect(isAllowedScope('device-link:ipc')).toBe(false);
  });

  it('device-link 下**任何**未列出的子 scope 默认不放行（含将来新增的）', () => {
    for (const scope of [
      'device-link:mediaFetch',
      'device-link:mirror-cache',
      'device-link:telegram',
      'device-link:some-future-sub-scope',
      'device-link/anything',
      'device-link:cross-process-lock/deeper',
    ]) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });

  it('精确表里的条目不得同时出现在根表里（否则又退回根放行）', () => {
    for (const exact of __testing.ALLOWED_EXACT_SCOPES) {
      expect(__testing.ALLOWED_ROOT_SCOPES).not.toContain(exact);
    }
  });
});

describe('localDb：精确匹配，子 scope 不跟着放行', () => {
  it('bare localDb 放行', () => {
    expect(isAllowedScope('localDb')).toBe(true);
  });

  it('⚠️ localDb/messages 不放行（消息导入与媒体附件路径）', () => {
    expect(isAllowedScope('localDb/messages')).toBe(false);
    expect(isAllowedScope('localDb:messages')).toBe(false);
  });

  it('localDb 下任何未列出的子 scope 默认不放行（含将来新增的）', () => {
    for (const scope of [
      'localDb/betterSqliteFactory',
      'localDb/sqliteVec',
      'localDb/dailySpend',
      'localDb/some-future-sub-scope',
    ]) {
      expect(isAllowedScope(scope)).toBe(false);
    }
  });
});

describe('会打路径的来源被挡在外', () => {
  it('auth-boundary 根放行（服务停止诊断，不带路径）', () => {
    expect(isAllowedScope('auth-boundary')).toBe(true);
    expect(isAllowedScope('auth-boundary:stop-scheduler')).toBe(true);
  });

  it('⚠️ auth-boundary:mirror-cache-purge 不放行（带本地镜像缓存路径），两种分隔符都挡', () => {
    expect(isAllowedScope('auth-boundary:mirror-cache-purge')).toBe(false);
    expect(isAllowedScope('auth-boundary/mirror-cache-purge')).toBe(false);
    expect(isAllowedScope('auth-boundary:mirror-cache-purge:retry')).toBe(false);
  });

  it('auth-adapters 根放行（凭证生命周期诊断，不带用户身份/路径）', () => {
    expect(isAllowedScope('auth-adapters')).toBe(true);
    expect(isAllowedScope('auth-adapters:codex')).toBe(true);
  });

  it('⚠️ auth-adapters:asset-prep 不放行（带 skill/marketplace 名与绝对路径），两种分隔符都挡', () => {
    expect(isAllowedScope('auth-adapters:asset-prep')).toBe(false);
    expect(isAllowedScope('auth-adapters/asset-prep')).toBe(false);
    expect(isAllowedScope('auth-adapters:asset-prep:codex')).toBe(false);
  });

  it('⚠️ auth-adapters:cred-path 不放行（带 auth.json 等凭证文件绝对路径），两种分隔符都挡', () => {
    expect(isAllowedScope('auth-adapters:cred-path')).toBe(false);
    expect(isAllowedScope('auth-adapters/cred-path')).toBe(false);
    expect(isAllowedScope('auth-adapters:cred-path:codex')).toBe(false);
  });

  it('⚠️ legacy-xdmaker-migration 整个 scope 不放行（每条都带 rootDir 工作目录）', () => {
    expect(isAllowedScope('legacy-xdmaker-migration')).toBe(false);
    expect(isAllowedScope('legacy-xdmaker-migration/x')).toBe(false);
  });

  it('⚠️ ownerNamespaceMigration 整个 scope 不放行（遗留 ghost 恢复打 id:legacy.id = 插件身份 + fs 路径）', () => {
    expect(isAllowedScope('ownerNamespaceMigration')).toBe(false);
    expect(isAllowedScope('ownerNamespaceMigration/x')).toBe(false);
  });

  it('未被点名的迁移 scope 仍放行（只拒确有路径/身份的那两个）', () => {
    expect(isAllowedScope('legacyUserDataMigration')).toBe(true);
  });

  it('⚠️ manifestIO 不放行（实为 SkillHub 注册表，打 skillhub/manifests/<skill>.json）', () => {
    expect(isAllowedScope('manifestIO')).toBe(false);
    expect(isAllowedScope('manifestIO/read')).toBe(false);
    expect(isAllowedScope('manifestService')).toBe(true);
  });
});

describe('结构化错误与新增低风险基础设施白名单', () => {
  it('精确放行 diag-error、renderer-error 与 host-error，拒绝自由文本的 r:render-watchdog 与子 scope', () => {
    for (const scope of ['diag-error', 'renderer-error', 'host-error', 'agent-net', 'exec-file-diagnostic', 'model-group-decisions']) {
      expect(isAllowedScope(scope)).toBe(true);
      expect(isAllowedScope(`${scope}/child`)).toBe(false);
      expect(isAllowedScope(`${scope}:child`)).toBe(false);
    }
    expect(isAllowedScope('r:render-watchdog')).toBe(false);
  });

  it('放行已审计的低风险基础设施根 scope，拒绝含目标域名或本地路径的 outbound 与 migrate', () => {
    for (const scope of [
      'log-upload',
      'log-support',
      'db-rpc',
      'agent-binaries',
      'agent-binaries/download-cache',
      'managed-tools',
      'remote-daemon-bridge',
    ]) {
      expect(isAllowedScope(scope)).toBe(true);
    }
    for (const denied of ['outbound-proxy', 'outbound-fetch', 'migrate']) {
      expect(isAllowedScope(denied)).toBe(false);
    }
  });

  it('已移除无调用方的 dock-icon 根 scope', () => {
    expect(isAllowedScope('dock-icon')).toBe(false);
  });
});

describe('名单自身的卫生', () => {
  it('放行根没有重复项', () => {
    const roots = __testing.ALLOWED_ROOT_SCOPES;
    expect(new Set(roots).size).toBe(roots.length);
  });

  it('放行根里不含 console（它是内容不可控的兜底落点，误加会直接造成隐私事故）', () => {
    expect(__testing.ALLOWED_ROOT_SCOPES).not.toContain('console');
  });

  it('点名的高危来源都确实不在放行名单里', () => {
    for (const denied of __testing.NOTABLE_DENIED_ROOTS) {
      expect(isAllowedScope(denied)).toBe(false);
    }
  });
});
