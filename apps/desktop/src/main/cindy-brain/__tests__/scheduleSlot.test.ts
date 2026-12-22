import { describe, expect, it, vi } from 'vitest';

import {
  GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_SUGGESTION_MS,
  GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS,
  GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS,
  type GhostScheduleDraftPush,
  type InstalledGhost,
} from '../../../shared/ghost';
import { GhostScheduleSlot, isMainShellWindowUrl, type ScheduleSlotDeps } from '../scheduleSlot';

function scheduleGhost(
  options: {
    agent?: boolean;
    schedule?: boolean;
    enabled?: boolean;
    background?: boolean;
    namespace?: string | null;
    namespaceState?: 'confirmed' | 'unconfirmed' | 'pending';
  } = {},
): InstalledGhost {
  const agentNeeds = {
    ...(options.background === true ? { background: true } : {}),
    ...(options.schedule !== false ? { schedule: true } : {}),
  };
  return {
    manifest: {
      schemaVersion: 2,
      id: 'sched-ghost',
      name: '签字门看板',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(options.agent === false ? {} : { agent: agentNeeds }),
    },
    dir: '/fake/sched-ghost',
    enabled: options.enabled ?? true,
    iconDataUrl: 'data:image/png;base64,AAAA',
    ...(options.namespaceState !== undefined ? { namespaceState: options.namespaceState } : {}),
    ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
  } as InstalledGhost;
}

function makeSlot(overrides: Partial<ScheduleSlotDeps> = {}) {
  let clock = 0;
  const pushes: GhostScheduleDraftPush[] = [];
  let seq = 0;
  const deps: ScheduleSlotDeps = {
    getGhost: () => scheduleGhost(),
    sendToWindow: vi.fn((payload: GhostScheduleDraftPush) => {
      pushes.push(payload);
      return true;
    }),
    now: () => (clock += 3_600_000),
    newRequestId: () => `req-${++seq}`,
    ...overrides,
  };
  return { slot: new GhostScheduleSlot(deps), deps, pushes };
}

const validReq = {
  name: 'Codex 重置提醒',
  prompt: '检查本机 Codex 重置时间,快到了就调 update_status 写回去。',
};

describe('GhostScheduleSlot 资格审', () => {
  it('suggests only the calling instance’s approved check and never adopts an existing schedule', () => {
    const ghost = scheduleGhost({ namespace: null });
    ghost.manifest.subscribe = { hooks: ['will-schedule-run'] };
    const { slot, pushes } = makeSlot({ getGhost: () => ghost });
    expect(slot.handleRequest('sched-ghost', { ...validReq, preRunCheck: true })).toMatchObject({ ok: false });
    expect(pushes).toHaveLength(0);
    ghost.approvedControlPoints = ['will-schedule-run'];
    expect(slot.handleRequest('sched-ghost', { ...validReq, preRunCheck: true })).toEqual({ ok: true });
    expect(pushes[0].preRunPlugin).toEqual({ pluginId: 'sched-ghost', onFailure: 'allow' });
  });
  it('声明了 agent.schedule:true 才放行', () => {
    const { slot, pushes } = makeSlot();
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(pushes).toHaveLength(1);
  });

  it('未装 → PERMISSION_DENIED', () => {
    const { slot } = makeSlot({ getGhost: () => null });
    expect(slot.handleRequest('nope', validReq)).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
  });

  it('已装但停用 → PERMISSION_DENIED', () => {
    const { slot } = makeSlot({ getGhost: () => scheduleGhost({ enabled: false }) });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
  });

  it('有 agent 能力但没有 schedule 加档 → PERMISSION_DENIED(仅 background 不够)', () => {
    const { slot } = makeSlot({
      getGhost: () => scheduleGhost({ schedule: false, background: true }),
    });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
  });

  it('未声明 agent 能力 → PERMISSION_DENIED', () => {
    const { slot } = makeSlot({ getGhost: () => scheduleGhost({ agent: false }) });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
  });
});

describe('GhostScheduleSlot 载荷校验', () => {
  it.each([
    ['非对象载荷', 'nope'],
    ['缺 name', { prompt: 'x' }],
    ['缺 prompt', { name: 'x' }],
    ['name 空白', { name: '   ', prompt: 'x' }],
    ['prompt 空白', { name: 'x', prompt: '  ' }],
    ['intervalMs 非数字', { ...validReq, intervalMs: 'soon' }],
    ['intervalMs 为 0', { ...validReq, intervalMs: 0 }],
    ['intervalMs 为负', { ...validReq, intervalMs: -5 }],
    ['intervalMs 非有限', { ...validReq, intervalMs: Number.POSITIVE_INFINITY }],
  ])('%s → INVALID_REQUEST', (_label, payload) => {
    const { slot, pushes } = makeSlot();
    expect(slot.handleRequest('sched-ghost', payload)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(pushes).toHaveLength(0);
  });

  it('控制字符被净化;净化后为空 → INVALID_REQUEST', () => {
    const { slot, pushes } = makeSlot();
    expect(
      slot.handleRequest('sched-ghost', { name: '\u0000\u0007', prompt: 'x' }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(pushes).toHaveLength(0);
  });

  it('超长 name / prompt 被截断而不是拒绝', () => {
    const { slot, pushes } = makeSlot();
    const res = slot.handleRequest('sched-ghost', {
      name: 'ん'.repeat(GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS + 50),
      prompt: 'p'.repeat(GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS + 500),
    });
    expect(res).toEqual({ ok: true });
    expect(pushes[0].name).toHaveLength(GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS);
    const address = '\n\n调用这个插件时只传 ghost_id「sched-ghost」，不要传 namespace。';
    expect(pushes[0].prompt).toBe('p'.repeat(GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS) + address);
  });
});

describe('GhostScheduleSlot 频率钳制', () => {
  it('低于 30 分钟的建议被上调,不是被拒', () => {
    const { slot, pushes } = makeSlot();
    expect(slot.handleRequest('sched-ghost', { ...validReq, intervalMs: 60_000 })).toEqual({
      ok: true,
    });
    expect(pushes[0].intervalMs).toBe(GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_SUGGESTION_MS);
  });

  it('高于下限的建议原样透传', () => {
    const { slot, pushes } = makeSlot();
    const twoHours = 2 * 3_600_000;
    slot.handleRequest('sched-ghost', { ...validReq, intervalMs: twoHours });
    expect(pushes[0].intervalMs).toBe(twoHours);
  });

  it('不给建议 → 推送里不带 intervalMs(面板用自己的默认频率)', () => {
    const { slot, pushes } = makeSlot();
    slot.handleRequest('sched-ghost', validReq);
    expect(pushes[0].intervalMs).toBeUndefined();
  });
});

describe('GhostScheduleSlot 骚扰钳制', () => {
  it('间隔内的第二次请求 → RATE_LIMITED', () => {
    const { slot, pushes } = makeSlot({ now: () => 1_000 });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });
    expect(pushes).toHaveLength(1);
  });

  it('限速按尝试记账:被拒的那次也顺延窗口', () => {
    let now = 0;
    const { slot, pushes } = makeSlot({ now: () => now });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    now = 10_000;
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({ ok: false });
    now = 20_000;
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'RATE_LIMITED',
    });
    expect(pushes).toHaveLength(1);
  });
});

describe('GhostScheduleSlot 推送内容', () => {
  it('binds a mobile draft to its installed instance rather than a same-named root plugin', () => {
    const ghost = scheduleGhost({ namespace: 'acme', namespaceState: 'confirmed' });
    ghost.instanceKey = '_ns__acme__sched-ghost';
    const sendToMobile = vi.fn(() => true);
    const { slot } = makeSlot({ getGhost: () => ghost, sendToMobile });
    expect(slot.handleRequest('sched-ghost', { ...validReq, mobilePageId: 'phone' })).toEqual({ ok: true });
    expect(sendToMobile).toHaveBeenCalledWith('phone', expect.objectContaining({ ghostId: 'sched-ghost' }), '_ns__acme__sched-ghost');
  });
  it('企业实例的预填提示带上 namespace', () => {
    const { slot, pushes } = makeSlot({
      getGhost: () => scheduleGhost({ namespace: 'acme', namespaceState: 'confirmed' }),
    });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(pushes[0]).toMatchObject({
      ghostId: 'sched-ghost',
      namespace: 'acme',
    });
    expect(pushes[0].prompt).toContain('namespace 传「acme」');
  });

  it('待迁移实例不在草稿上写 namespace', () => {
    const { slot, pushes } = makeSlot({
      getGhost: () => scheduleGhost({ namespaceState: 'pending' }),
    });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(pushes[0].namespace).toBeUndefined();
    expect(pushes[0].prompt).toContain('不要传 namespace');
  });

  it('derives the execution binding from an approved device-sync plugin, never from draft input', () => {
    const ghost = scheduleGhost({ namespace: 'acme', namespaceState: 'confirmed' });
    const sendToMobile = vi.fn(() => true);
    const { slot, pushes } = makeSlot({ getGhost: () => ghost, sendToMobile });
    expect(slot.handleRequest('sched-ghost', { ...validReq, primaryDeviceOnly: true })).toMatchObject({ ok: false });
    ghost.manifest.deviceSync = true;
    expect(slot.handleRequest('sched-ghost', { ...validReq, primaryDeviceOnly: true, mobilePageId: 'controller', primaryHostKey: 'public/other' })).toEqual({ ok: true });
    expect(pushes[0].primaryHostKey).toBe('org.acme/sched-ghost');
    expect(sendToMobile).not.toHaveBeenCalled();
  });

  it('retains both the primary-computer binding and the approved no-model check', () => {
    const ghost = scheduleGhost({ namespace: null, namespaceState: 'confirmed' });
    ghost.manifest.deviceSync = true;
    ghost.manifest.subscribe = { hooks: ['will-schedule-run'] };
    ghost.approvedControlPoints = ['will-schedule-run'];
    const sendToMobile = vi.fn(() => true);
    const { slot, pushes } = makeSlot({ getGhost: () => ghost, sendToMobile });
    expect(slot.handleRequest('sched-ghost', {
      ...validReq, primaryDeviceOnly: true, preRunCheck: true, mobilePageId: 'controller',
    })).toEqual({ ok: true });
    expect(pushes[0]).toMatchObject({
      primaryHostKey: 'public/sched-ghost',
      preRunPlugin: { pluginId: 'sched-ghost', onFailure: 'allow' },
    });
    expect(sendToMobile).not.toHaveBeenCalled();
  });

  it('已确认 root 显式带上 namespace null', () => {
    const { slot, pushes } = makeSlot({
      getGhost: () => scheduleGhost({ namespace: null, namespaceState: 'confirmed' }),
    });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(pushes[0].namespace).toBeNull();
    expect(pushes[0].prompt).toContain('namespace 传 null');
  });

  it('身份由主机按已装清单填,沙箱伪装不了', () => {
    const { slot, pushes } = makeSlot();
    slot.handleRequest('sched-ghost', {
      ...validReq,
      ghostId: 'someone-else',
      ghostName: '系统设置',
      iconDataUrl: 'data:image/png;base64,EVIL',
    });
    expect(pushes[0]).toMatchObject({
      ghostId: 'sched-ghost',
      ghostName: '签字门看板',
      iconDataUrl: 'data:image/png;base64,AAAA',
    });
  });

  it('每次请求带独立 requestId(renderer 据此去重,不叠开多个面板)', () => {
    const { slot, pushes } = makeSlot();
    slot.handleRequest('sched-ghost', validReq);
    slot.handleRequest('sched-ghost', validReq);
    expect(pushes.map((p) => p.requestId)).toEqual(['req-1', 'req-2']);
  });

  it('没有宿主窗口 → HOST_NOT_READY', () => {
    const { slot } = makeSlot({ sendToWindow: () => false });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
  });

  it('日志不留 prompt 正文(只记长度)', () => {
    const info = vi.fn();
    const { slot } = makeSlot({ log: { info, warn: vi.fn() } });
    slot.handleRequest('sched-ghost', { ...validReq, prompt: '这里是用户面前的业务内容' });
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain('这里是用户面前的业务内容');
    expect(logged).toContain('promptChars');
  });
});

describe('GhostScheduleSlot 硬约束:只能开面板,不能建任务', () => {
  it('deps 里不存在任何创建/写调度的能力', () => {
    const { deps } = makeSlot();
    const keys = Object.keys(deps);
    expect(keys.sort()).toEqual(['getGhost', 'newRequestId', 'now', 'sendToWindow'].sort());
    for (const key of keys) {
      expect(key).not.toMatch(/creat|schedul|storage|insert|save|persist|write/i);
    }
  });

  it('放行时唯一的副作用就是投给一个窗口(不是广播)', () => {
    const sendToWindow = vi.fn(() => true);
    const { slot } = makeSlot({ sendToWindow });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(sendToWindow).toHaveBeenCalledTimes(1);
  });

  it('多窗口场景:一次请求只投递一次,不对窗口做扇出', () => {
    const delivered: GhostScheduleDraftPush[] = [];
    const { slot } = makeSlot({
      sendToWindow: (payload) => {
        delivered.push(payload);
        return true;
      },
    });
    expect(slot.handleRequest('sched-ghost', validReq)).toEqual({ ok: true });
    expect(delivered).toHaveLength(1);
  });

  it('没有可投窗口(全部销毁)→ HOST_NOT_READY,不静默丢弃', () => {
    const { slot } = makeSlot({ sendToWindow: () => false });
    expect(slot.handleRequest('sched-ghost', validReq)).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
  });

  it('返回值不携带任何"任务已创建"的信息(拿不到 scheduleId)', () => {
    const { slot } = makeSlot();
    const res = slot.handleRequest('sched-ghost', validReq);
    expect(res).toEqual({ ok: true });
    expect(JSON.stringify(res)).not.toMatch(/scheduleId|created|saved/i);
  });
});

describe('选窗回落:右侧栏弹出窗口聚焦时只能落到主窗口', () => {
  const MAIN = 'file:///app/index.html#/cc-agent';
  const SECONDARY = 'file:///app/index.html?secondaryWindow=1&bootSession=s1#/cc-agent';
  const PANEL = 'file:///app/index.html?sidebarWindow=1&sidebarTabWindow=1#/sidebar-window';

  const pick = (all: string[], focused: string | null): string | undefined => {
    const candidates = all.filter((url) => isMainShellWindowUrl(url));
    return focused && candidates.includes(focused) ? focused : candidates[0];
  };

  it.each([
    ['主窗在前', [MAIN, SECONDARY, PANEL]],
    ['副窗在前', [SECONDARY, MAIN, PANEL]],
    ['面板窗在前', [PANEL, SECONDARY, MAIN]],
    ['副窗夹在中间', [PANEL, SECONDARY, MAIN, SECONDARY]],
  ])('%s:focused=弹出窗 → 回落到主窗口而不是副窗', (_label, all) => {
    expect(pick(all, PANEL)).toBe(MAIN);
  });

  it('focused 本身是主窗口 → 就用它', () => {
    expect(pick([SECONDARY, MAIN, PANEL], MAIN)).toBe(MAIN);
  });

  it('只有副窗与面板窗(没有主窗)→ 无可投窗口,交由装配处回 HOST_NOT_READY', () => {
    expect(pick([SECONDARY, PANEL], PANEL)).toBeUndefined();
  });

  it('多个主窗:focused 不在候选内时取第一个主窗,不随副窗位置漂移', () => {
    const MAIN2 = 'file:///app/index.html#/settings';
    expect(pick([SECONDARY, MAIN, MAIN2], PANEL)).toBe(MAIN);
    expect(pick([SECONDARY, MAIN, MAIN2], MAIN2)).toBe(MAIN2);
  });
});

describe('isMainShellWindowUrl（投给哪个窗口的判据）', () => {
  it.each(['direct', 'files', 'recording'])('excludes the %s transport renderer', mode => {
    expect(isMainShellWindowUrl(`http://localhost:5175/index.html?mode=${mode}`)).toBe(false);
  });
  it.each(['cloudLoginWindow', 'recordingPreview', 'remoteDesktopViewer', 'resourceUsageWindow',
    'regionScreenshot', 'regionScreenshotEditor', 'regionScreenshotPin', 'quotaTray'])(
    'does not send a native draft into the %s renderer', key => {
      expect(isMainShellWindowUrl(`http://localhost:5173/?${key}=1#/resource-usage-window`)).toBe(false);
    },
  );
  it.each([
    ['主窗口', 'file:///app/index.html#/cc-agent'],
    ['主窗口带其它 query', 'file:///app/index.html?foo=1#/cc-agent/scheduled'],
    ['dev server', 'http://localhost:5173/#/cc-agent'],
    ['主窗口 secondaryWindow=0', 'file:///app/index.html?secondaryWindow=0#/cc-agent'],
  ])('%s → 是主壳窗', (_label, url) => {
    expect(isMainShellWindowUrl(url)).toBe(true);
  });

  it.each([
    ['右侧栏页签弹出窗(query)', 'file:///app/index.html?sidebarWindow=1&sidebarTabWindow=1#/sidebar-window'],
    ['右侧栏独立窗(query)', 'file:///app/index.html?sidebarWindow=1#/sidebar-window'],
    ['右侧栏独立窗(仅 hash)', 'file:///app/index.html#/sidebar-window'],
    ['语音浮窗', 'file:///app/index.html?view=voice-input-overlay'],
    ['词典 toast', 'file:///app/index.html?view=voice-input-dictionary-toast'],
    ['权限引导窗', 'file:///app/index.html?view=computer-permission-guide'],
    ['权限引导 backdrop', 'file:///app/index.html?view=computer-permission-backdrop'],
    ['将来某个未知的 utility 窗', 'file:///app/index.html?view=some-future-window'],
    ['插件沙箱窗(自定义协议)', 'cindy-ghost://codex-reset-planner/__boot__'],
    ['会话副窗(secondaryWindow=1)', 'file:///app/index.html?secondaryWindow=1#/cc-agent'],
    ['会话副窗带 bootSession', 'file:///app/index.html?secondaryWindow=1&bootSession=abc#/cc-agent/x'],
    ['about:blank', 'about:blank'],
    ['空串', ''],
    ['非法 URL', 'not a url'],
  ])('%s → 不是主壳窗', (_label, url) => {
    expect(isMainShellWindowUrl(url)).toBe(false);
  });

  it('右侧栏页签弹出窗绝不能被当作可投窗口(本能力的主使用路径)', () => {
    expect(
      isMainShellWindowUrl('file:///app/index.html?sidebarWindow=1&sidebarTabWindow=1#/sidebar-window'),
    ).toBe(false);
  });
});
