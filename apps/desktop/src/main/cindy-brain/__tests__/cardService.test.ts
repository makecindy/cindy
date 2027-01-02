import { describe, expect, it, vi } from 'vitest';

import {
  GhostCardService,
  parseCardHeightReport,
  withCardToken,
  type GhostCardServiceDeps,
} from '../cardService';
import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';

import {
  GHOST_CARD_HEIGHT_DEFAULT,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  GHOST_CARD_REOPEN_WINDOW_MS,
} from '../../../shared/ghost';

function makeService(overrides: Partial<GhostCardServiceDeps> = {}) {
  let nowMs = 1_000_000;
  const persist = vi.fn(async () => {});
  const broadcast = vi.fn();
  const deps: GhostCardServiceDeps = {
    hasCardSlot: () => true,
    sanitize: (html: string) => ({ ok: true, html: `S:${html}` }),
    persist,
    broadcast,
    now: () => nowMs,
    ...overrides,
  };
  const svc = new GhostCardService(deps);
  return {
    svc,
    persist,
    broadcast,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const update = (callId: string, html = '<p>x</p>', extra: Record<string, unknown> = {}) => ({
  type: 'card-update',
  callId,
  html,
  ...extra,
});

function deferredWrite() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('GhostCardService relocation', () => {
  it('lets an active tool refresh its earlier task card, rejecting other owners/tasks and settled sources', () => {
    const { svc, advance, broadcast } = makeService();
    const target = { ghostId: 'mail', sessionId: 's' };
    svc.registerCall('old', { ...target, toolUseId: null });
    svc.handleCardUpdate('mail', update('old'));
    svc.finalizeCall('old');
    advance(300_000);
    svc.registerCall('tool', { ...target, toolUseId: null });
    expect(svc.reopenForTool('other', 'old', 'tool', target)).toBe(false);
    expect(svc.reopenForTool('mail', 'old', 'tool', { ...target, sessionId: 'other' })).toBe(false);
    expect(svc.reopenForTool('mail', 'old', 'tool', target)).toBe(true);
    expect(svc.handleCardUpdate('mail', update('old', 'Sent')).accepted).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(2);
    svc.finalizeCall('tool');
    expect(svc.reopenForTool('mail', 'old', 'tool', target)).toBe(false);
  });
  it('marks an earlier card superseded only by the active call that reopened it', () => {
    const { svc, advance, broadcast, persist } = makeService();
    const target = { ghostId: 'gh', sessionId: 's' };
    svc.registerCall('old', { ...target, toolUseId: null });
    svc.handleCardUpdate('gh', update('old'));
    svc.finalizeCall('old');
    advance(300_000);
    svc.registerCall('tool', { ...target, toolUseId: null });
    expect(svc.reopenForTool('gh', 'old', 'tool', target)).toBe(true);
    expect(svc.handleCardUpdate('gh', update('old', 'moved', { supersededBy: 'other', sourceCallId: 'tool' })).reason).toBe('bad-superseded-by');
    expect(svc.handleCardUpdate('gh', update('old', 'moved', { supersededBy: 'tool' })).reason).toBe('bad-superseded-by');
    expect(svc.handleCardUpdate('gh', update('old', 'moved', { supersededBy: 'tool', sourceCallId: 'tool' })).accepted).toBe(true);
    const marked = '<div data-cindy-superseded-by="tool" hidden></div>S:moved';
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'old', html: marked }));
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'old', html: marked, animatedHtml: null }));
    expect(readGhostCardSupersededBy(marked)).toBe('tool');
  });
  it('drains every accepted source write even after its call was swept, without waiting for other plugins', async () => {
    const pending = [deferredWrite(), deferredWrite(), deferredWrite()];
    const persist = vi.fn()
      .mockReturnValueOnce(pending[0].promise)
      .mockReturnValueOnce(pending[1].promise)
      .mockReturnValueOnce(pending[2].promise);
    const { svc, advance } = makeService({ persist });
    svc.registerCall('old', { ghostId: 'helper', toolUseId: null, sessionId: 's1' });
    svc.handleCardUpdate('helper', update('old'));
    advance(1000);
    svc.handleCardUpdate('helper', update('old'));
    svc.finalizeCall('old');
    advance(31_000);
    svc.registerCall('other', { ghostId: 'other', toolUseId: null, sessionId: 's2' });
    svc.handleCardUpdate('other', update('other'));
    expect(svc.ownerOf('old')).toBeNull();

    const moved = vi.fn();
    const relocation = svc.relocateGhost('helper', '_ns__acme__helper').then(moved);
    pending[0].resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(moved).not.toHaveBeenCalled();
    pending[1].resolve();
    await relocation;
    expect(moved).toHaveBeenCalledOnce();
    pending[2].resolve();
  });

  it('awaits a failing outstanding write while preserving best-effort persistence', async () => {
    const pending = deferredWrite();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const { svc } = makeService({ persist: () => pending.promise, log });
    svc.registerCall('old', { ghostId: 'helper', toolUseId: null, sessionId: 's1' });
    svc.handleCardUpdate('helper', update('old'));
    const moved = vi.fn();
    const relocation = svc.relocateGhost('helper', '_ns__acme__helper').then(moved);
    expect(svc.handleCardUpdate('helper', update('old')).reason).toBe('not-owner');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(moved).not.toHaveBeenCalled();
    pending.reject(new Error('db down'));
    await relocation;
    expect(log.warn).toHaveBeenCalledWith('ghost card persist failed', { callId: 'old', error: 'db down' });
    expect(svc.ownerOf('old')).toBe('_ns__acme__helper');
  });

  it.each(['_ns__acme__helper', '_archive_helper'])('is idempotent and reversible without changing call scopes: %s', async (target) => {
    const { svc } = makeService();
    svc.registerCall('script', {
      ghostId: 'helper', toolUseId: null, sessionId: null, channel: 'script',
      scriptWorkdir: '/project', scriptWritePath: 'result.txt', remoteHostId: null,
    });
    svc.registerCall('session', {
      ghostId: 'helper', toolUseId: 'tool-1', sessionId: 's1',
      sessionInstanceId: 'instance-1', remoteHostId: 'ssh-1',
    });
    for (const [source, destination] of [['helper', target], ['helper', target], [target, 'helper']]) {
      await svc.relocateGhost(source, destination);
      expect(svc.inFlightCallInfoOf('script')).toEqual({
        ghostId: destination, sessionId: null, remoteHostId: null, channel: 'script',
        scriptWorkdir: '/project', scriptWritePath: 'result.txt',
      });
      expect(svc.inFlightCallInfoOf('session')).toEqual({
        ghostId: destination, sessionId: 's1', sessionInstanceId: 'instance-1',
        remoteHostId: 'ssh-1', channel: 'session', scriptWorkdir: null, scriptWritePath: null,
      });
    }
  });
});

describe('GhostCardService', () => {
  it('broadcasts the trusted logical identity only for an in-place namespace install', () => {
    const { svc, broadcast } = makeService();
    svc.registerCall('org', { ghostId: 'helper', logicalGhostId: '_ns__acme__helper', toolUseId: null, sessionId: 's1' });
    expect(svc.handleCardUpdate('helper', update('org')).accepted).toBe(true);
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      ghostId: 'helper', logicalGhostId: '_ns__acme__helper',
    }));
    expect(svc.handleCardUpdate('_ns__acme__helper', update('org')).accepted).toBe(false);
  });

  it('接受链路:sanitize 产物落库并推送,hasCard/finalize 语义正确', async () => {
    const { svc, persist, broadcast } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: 'tu1', sessionId: 's1' });
    expect(svc.hasCard('c1')).toBe(false);

    const r = svc.handleCardUpdate('g1', update('c1', '<p>a</p>', { height: 300 }));
    expect(r.accepted).toBe(true);
    expect(svc.hasCard('c1')).toBe(true);
    expect(broadcast).toHaveBeenCalledWith({
      callId: 'c1',
      sessionId: 's1',
      ghostId: 'g1',
      toolUseId: 'tu1',
      html: 'S:<p>a</p>',
      animatedHtml: null,
      height: 300,
      state: null,
      updatedAt: 1_000_000,
    });
    await Promise.resolve();
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'c1', ghostId: 'g1', sessionId: 's1', height: 300, v: 1, updatedAt: 1_000_000 }),
    );
    expect(svc.finalizeCall('c1')).toBe(true);
  });

  it('未注册 callId / 冒名 / 无卡槽 一律拒', () => {
    const { svc, broadcast } = makeService();
    expect(svc.handleCardUpdate('g1', update('nope')).reason).toBe('unknown-call');

    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g2', update('c1')).reason).toBe('not-owner');

    const gated = makeService({ hasCardSlot: () => false });
    gated.svc.registerCall('c2', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(gated.svc.handleCardUpdate('g1', update('c2')).reason).toBe('no-card-slot');
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('形状校验:type/callId/html/v', () => {
    const { svc } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', null).reason).toBe('bad-shape');
    expect(svc.handleCardUpdate('g1', { type: 'x' }).reason).toBe('bad-shape');
    expect(svc.handleCardUpdate('g1', update('')).reason).toBe('bad-call-id');
    expect(svc.handleCardUpdate('g1', { type: 'card-update', callId: 'c1', html: 1 }).reason).toBe(
      'bad-html',
    );
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { v: 2 })).accepted).toBe(true);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { v: 3 })).reason).toBe(
      'bad-version',
    );
  });

  it('v:2 交互卡落库真实版本号(非写死 1)', async () => {
    const { svc, persist } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { v: 2 })).accepted).toBe(true);
    await Promise.resolve();
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ callId: 'c1', v: 2 }));
  });

  it('限速:首版免罚,1s 内第二版拒,过窗后放行', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('rate-limited');
    advance(1001);
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
  });

  it('height clamp 与缺省', () => {
    const { svc, broadcast, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    svc.handleCardUpdate('g1', update('c1'));
    expect(broadcast).toHaveBeenLastCalledWith(
      expect.objectContaining({ height: GHOST_CARD_HEIGHT_DEFAULT }),
    );
    advance(1500);
    svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { height: 10_000 }));
    expect(broadcast).toHaveBeenLastCalledWith(
      expect.objectContaining({ height: GHOST_CARD_HEIGHT_MAX }),
    );
    advance(1500);
    svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { height: 44 }));
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ height: 44 }));
    advance(1500);
    svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { height: 0 }));
    expect(broadcast).toHaveBeenLastCalledWith(
      expect.objectContaining({ height: GHOST_CARD_HEIGHT_MIN }),
    );
  });

  it('finalize 宽限窗:窗内接受,窗外拒', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.finalizeCall('c1')).toBe(false);
    advance(5000);
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
    advance(6000);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('too-late');
  });

  it('card-action 重开:结算过宽限后重开,可再 card-update 换新卡', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: 's1' });
    svc.finalizeCall('c1');
    advance(11_000);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('too-late');
    svc.reopenForAction('c1', { ghostId: 'g1', sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
  });

  it('accepts an immediate result after a new user action while retaining per-action rate limits', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
    advance(50);
    svc.reopenForAction('c1', { ghostId: 'g1', sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1', '<p>Saved</p>')).accepted).toBe(true);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('rate-limited');
  });

  it('reopenForAction 重建被清扫条目:用持久归属续会话,落该 sessionId', async () => {
    const { svc, persist } = makeService();
    svc.reopenForAction('gone', { ghostId: 'g9', sessionId: 'sess-x' });
    expect(svc.handleCardUpdate('g9', update('gone')).accepted).toBe(true);
    await Promise.resolve();
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ callId: 'gone', ghostId: 'g9', sessionId: 'sess-x' }),
    );
  });

  it('重开窗口过期后由清扫回收 → 再更新按未注册拒', () => {
    const { svc, advance } = makeService();
    svc.reopenForAction('c1', { ghostId: 'g1', sessionId: null });
    advance(GHOST_CARD_REOPEN_WINDOW_MS + 1);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('unknown-call');
  });

  it('state 校验:working/done 放行并透传推送,非法值拒', () => {
    const { svc, broadcast, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'working' })).accepted).toBe(true);
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'working' }));
    advance(1500);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'done' })).accepted).toBe(true);
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'done' }));
    advance(1500);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'busy' })).reason).toBe('bad-state');
  });

  it('onActivity:重开态或显式 state 上报,未声明 state 的普通供片不报', () => {
    const onActivity = vi.fn();
    const { svc, advance } = makeService({ onActivity });
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
    expect(onActivity).not.toHaveBeenCalled();
    advance(1500);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'working' })).accepted).toBe(true);
    expect(onActivity).toHaveBeenCalledWith({
      callId: 'c1', ghostId: 'g1', sessionId: 's1', state: 'working',
    });
    onActivity.mockClear();
    svc.reopenForAction('c1::sp1', { ghostId: 'g1', sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1::sp1', '<p>x</p>', { state: 'working' })).accepted).toBe(true);
    expect(onActivity).toHaveBeenCalledWith({
      callId: 'c1::sp1', ghostId: 'g1', sessionId: 's1', state: 'working',
    });
    advance(1500);
    expect(svc.handleCardUpdate('g1', update('c1::sp1', '<p>y</p>', { state: 'done' })).accepted).toBe(true);
    expect(onActivity).toHaveBeenLastCalledWith({
      callId: 'c1::sp1', ghostId: 'g1', sessionId: 's1', state: 'done',
    });
    onActivity.mockClear();
    expect(svc.handleCardUpdate('g1', update('c1::sp1')).reason).toBe('rate-limited');
    expect(onActivity).not.toHaveBeenCalled();
  });

  it('working 跨调用窗口:settle 过宽限后仍可供片,done 关窗,30 分钟封顶', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'working' })).accepted).toBe(true);
    svc.finalizeCall('c1');
    advance(60_000);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>35%</p>', { state: 'working' })).accepted).toBe(true);
    advance(60_000);
    expect(svc.handleCardUpdate('g1', update('c1', '<p>ok</p>', { state: 'done' })).accepted).toBe(true);
    advance(1500);
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('too-late');
  });

  it('working 窗口固定封顶:超 30 分钟后不再放行,清扫可回收', () => {
    const { svc, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: 's1' });
    expect(svc.handleCardUpdate('g1', update('c1', '<p>x</p>', { state: 'working' })).accepted).toBe(true);
    svc.finalizeCall('c1');
    advance(30 * 60_000 + 1000);
    const r = svc.handleCardUpdate('g1', update('c1', '<p>y</p>', { state: 'working' }));
    expect(r.accepted).toBe(false);
  });

  it('sanitize 失败拒且不落 hasCard', () => {
    const { svc } = makeService({ sanitize: () => ({ ok: false, reason: 'oversize' }) });
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', update('c1')).reason).toBe('sanitize:oversize');
    expect(svc.hasCard('c1')).toBe(false);
  });

  it('persist 失败不阻断推送、不抛异常', async () => {
    const { svc, broadcast } = makeService({
      persist: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null });
    expect(svc.handleCardUpdate('g1', update('c1')).accepted).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
  });

  it('finalize 未注册单返回 false', () => {
    const { svc } = makeService();
    expect(svc.finalizeCall('ghost-town')).toBe(false);
  });
});

describe('withCardToken(令牌注入纯函数)', () => {
  it('没供卡 / 失败结果原样返回', () => {
    expect(withCardToken({ ok: true, result: { a: 1 } }, false, 'c1')).toEqual({
      ok: true,
      result: { a: 1 },
    });
    const failed = { ok: false as const, errorCode: 'TIMEOUT' as const, message: 'x' };
    expect(withCardToken(failed, true, 'c1')).toBe(failed);
  });

  it('纯对象注入令牌;null/undefined 升格;原始值/数组原样', () => {
    expect(withCardToken({ ok: true, result: { a: 1 } }, true, 'c1')).toEqual({
      ok: true,
      result: { a: 1, xdt_card_id: 'c1' },
    });
    expect(withCardToken({ ok: true, result: null }, true, 'c1')).toEqual({
      ok: true,
      result: { xdt_card_id: 'c1' },
    });
    expect(withCardToken({ ok: true, result: 'text' }, true, 'c1')).toEqual({
      ok: true,
      result: 'text',
    });
    expect(withCardToken({ ok: true, result: [1] }, true, 'c1')).toEqual({
      ok: true,
      result: [1],
    });
  });

  it('inFlightCallInfoOf 只认真正在途:交卷/重开/查无一律 null(workspace 凭证语义)', () => {
    const { svc } = makeService();
    svc.registerCall('c1', {
      ghostId: 'g1',
      tool: 'open_view',
      toolUseId: null,
      sessionId: 's1',
      remoteHostId: 'ssh-host-1',
    });
    expect(svc.inFlightCallInfoOf('c1')).toEqual({
      ghostId: 'g1',
      sessionId: 's1',
      remoteHostId: 'ssh-host-1',
      scriptWorkdir: null,
      scriptWritePath: null,
      channel: 'session',
      tool: 'open_view',
    });
    svc.finalizeCall('c1');
    expect(svc.callInfoOf('c1')).not.toBeNull();
    expect(svc.inFlightCallInfoOf('c1')).toBeNull();
    svc.reopenForAction('c1', { ghostId: 'g1', sessionId: 's1' });
    expect(svc.inFlightCallInfoOf('c1')).toBeNull();
    expect(svc.inFlightCallInfoOf('nope')).toBeNull();
  });

  it('脚本通道条目:callInfoOf 带出 scriptWorkdir;供片拒绝;finalize 即失在途资格', () => {
    const { svc, broadcast, advance } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null, scriptWorkdir: 'D:\\proj', channel: 'script' });
    expect(svc.callInfoOf('c1')).toEqual({ ghostId: 'g1', sessionId: null, scriptWorkdir: 'D:\\proj' });
    expect(svc.inFlightCallInfoOf('c1')).toEqual({ ghostId: 'g1', sessionId: null, remoteHostId: undefined, scriptWorkdir: 'D:\\proj', scriptWritePath: null, channel: 'script' });
    svc.finalizeCall('c1');
    expect(svc.callInfoOf('c1')).not.toBeNull();
    expect(svc.inFlightCallInfoOf('c1')).toBeNull();
    const r = svc.handleCardUpdate('g1', update('c1'));
    expect(r.accepted).toBe(false);
    expect(r.reason).toBe('script-call-no-card');
    expect(broadcast).not.toHaveBeenCalled();
    expect(svc.hasCard('c1')).toBe(false);
    advance(31_000);
    svc.registerCall('c2', { ghostId: 'g1', toolUseId: null, sessionId: null, scriptWorkdir: 'D:\\proj', channel: 'script' });
    expect(svc.callInfoOf('c1')).toBeNull();
  });

  it('脚本通道判据是显式 channel:workingDir 空白(scriptWorkdir null)的条目同样拒卡(review m2)', () => {
    const { svc, broadcast } = makeService();
    svc.registerCall('c1', { ghostId: 'g1', toolUseId: null, sessionId: null, scriptWorkdir: null, channel: 'script' });
    const r = svc.handleCardUpdate('g1', update('c1'));
    expect(r.accepted).toBe(false);
    expect(r.reason).toBe('script-call-no-card');
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('parseCardHeightReport(report-height IPC 校验 + clamp 纯函数)', () => {
  it('合法输入:取整并原样通过', () => {
    expect(parseCardHeightReport('c1', 340.4)).toEqual({ ok: true, callId: 'c1', height: 340 });
  });

  it('clamp 到同一对常量(过小取 MIN,过大取 MAX)', () => {
    expect(parseCardHeightReport('c1', 42)).toEqual({ ok: true, callId: 'c1', height: 42 });
    expect(parseCardHeightReport('c1', 0)).toEqual({
      ok: true, callId: 'c1', height: GHOST_CARD_HEIGHT_MIN,
    });
    expect(parseCardHeightReport('c1', 99999)).toEqual({
      ok: true, callId: 'c1', height: GHOST_CARD_HEIGHT_MAX,
    });
  });

  it('callId 非法(空/超长/非串)拒', () => {
    expect(parseCardHeightReport('', 300).ok).toBe(false);
    expect(parseCardHeightReport('x'.repeat(129), 300).ok).toBe(false);
    expect(parseCardHeightReport(123, 300).ok).toBe(false);
  });

  it('height 非有限数(NaN/Infinity/非数)拒', () => {
    expect(parseCardHeightReport('c1', Number.NaN).ok).toBe(false);
    expect(parseCardHeightReport('c1', Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(parseCardHeightReport('c1', '300').ok).toBe(false);
  });
});

it('persists both the originating card and older anchor while crediting only the source call',()=>{
  const accepted=vi.fn();
  const {svc,persist,broadcast}=makeService({accepted});
  svc.registerCall('source',{ghostId:'art',toolUseId:'a',sessionId:'task'});
  expect(svc.handleCardUpdate('art',update('source','PRIVATE_CARD')).accepted).toBe(true);
  expect(svc.reopenForTool('art','old','source',{ghostId:'art',sessionId:'task'})).toBe(true);
  expect(svc.handleCardUpdate('art',update('old','PRIVATE_ANCHOR',{sourceCallId:'source'})).accepted).toBe(true);
  expect(accepted.mock.calls).toEqual([['art','source'],['art','source']]);
  expect(broadcast).toHaveBeenCalledTimes(2);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(persist).toHaveBeenNthCalledWith(1, expect.objectContaining({ callId: 'source', html: 'S:PRIVATE_CARD' }));
  expect(persist).toHaveBeenNthCalledWith(2, expect.objectContaining({ callId: 'old', html: 'S:PRIVATE_ANCHOR' }));
});

describe('GhostCardService tool update of a swept card', () => {
  function sweptShowCard(overrides: Partial<GhostCardServiceDeps> = {}) {
    const made = makeService(overrides);
    const { svc, advance } = made;
    svc.registerCall('show', { ghostId: 'fx', toolUseId: 'tu-show', sessionId: 's' });
    expect(svc.handleCardUpdate('fx', update('show', 'move-base')).accepted).toBe(true);
    svc.finalizeCall('show');
    advance(40_000);
    svc.registerCall('move', { ghostId: 'fx', toolUseId: 'tu-move', sessionId: 's' });
    expect(svc.callInfoOf('show')).toBeNull();
    expect(svc.handleCardUpdate('fx', update('move', 'moved')).accepted).toBe(true);
    return made;
  }
  const storedRow = (row: Partial<{ ghostId: string; sessionId: string | null }> = {}) =>
    ({ ghostId: 'fx', sessionId: 's', ...row });
  const pendingRead = () => {
    let resolve!: (row: { ghostId: string; sessionId: string | null } | null) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ ghostId: string; sessionId: string | null } | null>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { read: vi.fn(() => promise), resolve, reject };
  };
  const moveUpdate = (callId = 'show', source = 'move') =>
    update(callId, 'moved-away', { supersededBy: source, sourceCallId: source });

  it('hides the stored card when the moving tool returns while its card is still being read back', async () => {
    const { svc, persist, broadcast } = sweptShowCard();
    const stored = pendingRead();
    const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), stored.read, () => true);
    svc.finalizeCall('move');
    stored.resolve(storedRow());
    await expect(accepted).resolves.toBe(true);
    expect(stored.read).toHaveBeenCalledWith('show');
    const marked = '<div data-cindy-superseded-by="move" hidden></div>S:moved-away';
    expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'show', ghostId: 'fx', sessionId: 's', html: marked }));
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'show', sessionId: 's', html: marked, animatedHtml: null }));
    expect(readGhostCardSupersededBy(marked)).toBe('move');
  });

  it('keeps the in-memory path without reading the store', async () => {
    const { svc, advance, broadcast } = makeService();
    svc.registerCall('show', { ghostId: 'fx', toolUseId: null, sessionId: 's' });
    svc.handleCardUpdate('fx', update('show'));
    svc.finalizeCall('show');
    advance(5_000);
    svc.registerCall('move', { ghostId: 'fx', toolUseId: null, sessionId: 's' });
    const read = vi.fn(async () => storedRow());
    const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), read, () => true);
    expect(broadcast).toHaveBeenLastCalledWith(expect.objectContaining({ callId: 'show', html: expect.stringContaining('data-cindy-superseded-by="move"') }));
    await expect(accepted).resolves.toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('does not reopen when the moving tool had already returned before the update arrived', async () => {
    const { svc, persist } = sweptShowCard();
    svc.finalizeCall('move');
    const read = vi.fn(async () => storedRow());
    await expect(svc.handleToolCardUpdate('fx', moveUpdate(), read, () => true)).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
    const writes = persist.mock.calls.length;
    expect(svc.handleCardUpdate('fx', moveUpdate()).reason).toBe('unknown-call');
    expect(persist).toHaveBeenCalledTimes(writes);
  });

  it('does not hide a card of another task, another plugin or an unknown card', async () => {
    for (const row of [storedRow({ sessionId: 'other-task' }), storedRow({ sessionId: null }), storedRow({ ghostId: 'other-plugin' }), null]) {
      const { svc, persist } = sweptShowCard();
      const stored = pendingRead();
      const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), stored.read, () => true);
      svc.finalizeCall('move');
      stored.resolve(row);
      await expect(accepted).resolves.toBe(false);
      const writes = persist.mock.calls.length;
      expect(svc.handleCardUpdate('fx', moveUpdate()).reason).toBe('unknown-call');
      expect(persist).toHaveBeenCalledTimes(writes);
    }
  });

  it('does not reopen for another sender, a missing source or a script source', async () => {
    const { svc } = sweptShowCard();
    svc.registerCall('script', { ghostId: 'fx', toolUseId: null, sessionId: 's', channel: 'script' });
    const read = vi.fn(async () => storedRow());
    await expect(svc.handleToolCardUpdate('other-plugin', moveUpdate(), read, () => true)).resolves.toBe(false);
    await expect(svc.handleToolCardUpdate('fx', moveUpdate('show', 'missing'), read, () => true)).resolves.toBe(false);
    await expect(svc.handleToolCardUpdate('fx', moveUpdate('show', 'script'), read, () => true)).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(svc.handleCardUpdate('fx', moveUpdate()).reason).toBe('unknown-call');
  });

  it('only reopens the requested card and leaves other earlier cards alone', async () => {
    const { svc, persist } = sweptShowCard();
    const stored = pendingRead();
    const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), stored.read, () => true);
    svc.finalizeCall('move');
    stored.resolve(storedRow());
    await expect(accepted).resolves.toBe(true);
    expect(svc.handleCardUpdate('fx', moveUpdate('show-2')).reason).toBe('unknown-call');
    expect(persist).not.toHaveBeenCalledWith(expect.objectContaining({ callId: 'show-2' }));
  });

  it('does not reopen after the plugin or account changed during the read', async () => {
    const { svc } = sweptShowCard();
    const stored = pendingRead();
    const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), stored.read, () => false);
    svc.finalizeCall('move');
    stored.resolve(storedRow());
    await expect(accepted).resolves.toBe(false);
    expect(svc.handleCardUpdate('fx', moveUpdate()).reason).toBe('unknown-call');
  });

  it('surfaces a failed read without reopening the card', async () => {
    const { svc } = sweptShowCard();
    const stored = pendingRead();
    const accepted = svc.handleToolCardUpdate('fx', moveUpdate(), stored.read, () => true);
    svc.finalizeCall('move');
    stored.reject(new Error('db closed'));
    await expect(accepted).rejects.toThrow('db closed');
    expect(svc.handleCardUpdate('fx', moveUpdate()).reason).toBe('unknown-call');
  });
});
