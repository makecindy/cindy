import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  alignFrameWithGate,
  alignMxgraphWithGate,
  HIDDEN_ANIMATION_ATTR,
  MXGRAPH_HIDDEN_ATTR,
  installHiddenAnimationGate,
  isLoopingAnimation,
  syncFrameAnimations,
  type GateAnimation,
  type HiddenAnimationGateTarget,
} from '../lib/hiddenAnimationGate';

function createHarness(
  initialVisibility: DocumentVisibilityState = 'visible',
  opts: { withElectronAPI?: boolean } = { withElectronAPI: true },
) {
  let visibility: DocumentVisibilityState = initialVisibility;
  const listeners = new Set<() => void>();
  const attrs = new Map<string, string>();
  const windowHiddenListeners = new Set<(hidden: boolean, physical?: boolean) => void>();

  const target: HiddenAnimationGateTarget = {
    document: {
      get visibilityState() {
        return visibility;
      },
      documentElement: {
        hasAttribute: (name: string) => attrs.has(name),
        setAttribute: (name: string, value: string) => {
          attrs.set(name, value);
        },
        removeAttribute: (name: string) => {
          attrs.delete(name);
        },
      },
      addEventListener: ((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'visibilitychange') listeners.add(cb as () => void);
      }) as Document['addEventListener'],
      removeEventListener: ((type: string, cb: EventListenerOrEventListenerObject) => {
        if (type === 'visibilitychange') listeners.delete(cb as () => void);
      }) as Document['removeEventListener'],
    },
    window: opts.withElectronAPI
      ? {
          electronAPI: {
            onWindowHiddenChange: (cb: (hidden: boolean, physical?: boolean) => void) => {
              windowHiddenListeners.add(cb);
              return () => windowHiddenListeners.delete(cb);
            },
          },
        }
      : {},
  };

  return {
    target,
    listenerCount: () => listeners.size,
    windowHiddenListenerCount: () => windowHiddenListeners.size,
    isFrozen: () => attrs.get('data-app-hidden') === 'true',
    setVisibility(next: DocumentVisibilityState) {
      visibility = next;
      for (const cb of [...listeners]) cb();
    },
    emitWindowHidden(hidden: boolean, physical?: boolean) {
      for (const cb of [...windowHiddenListeners]) cb(hidden, physical);
    },
  };
}

describe('installHiddenAnimationGate', () => {
  it('离开遮罩冻结绘制，窗口实际最小化时才切换静音信号', () => {
    const h = createHarness();
    const dispose = installHiddenAnimationGate(h.target);
    h.emitWindowHidden(true, false);
    expect(h.isFrozen()).toBe(true);
    expect(h.target.window.__cindyWindowHidden).toBe(false);
    h.emitWindowHidden(true, true);
    expect(h.target.window.__cindyWindowHidden).toBe(true);
    h.emitWindowHidden(true, false);
    expect(h.isFrozen()).toBe(true);
    expect(h.target.window.__cindyWindowHidden).toBe(false);
    h.emitWindowHidden(false);
    expect(h.isFrozen()).toBe(false);
    dispose();
  });

  it('页面隐藏时打上冻结标记，恢复可见时摘掉', () => {
    const h = createHarness('visible');
    installHiddenAnimationGate(h.target);
    expect(h.isFrozen()).toBe(false);

    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);

    h.setVisibility('visible');
    expect(h.isFrozen()).toBe(false);
  });

  it('安装时已处于隐藏态则立即冻结（启动后马上切走的场景）', () => {
    const h = createHarness('hidden');
    installHiddenAnimationGate(h.target);
    expect(h.isFrozen()).toBe(true);
  });

  it('dispose 后摘掉监听并恢复动画，不把页面留在冻结态', () => {
    const h = createHarness('visible');
    const dispose = installHiddenAnimationGate(h.target);
    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);

    dispose();
    expect(h.isFrozen()).toBe(false);
    expect(h.listenerCount()).toBe(0);
    expect(h.windowHiddenListenerCount()).toBe(0);
  });

  it('visibilityState 始终 visible 时，main 广播的窗口隐藏仍能触发冻结', () => {
    const h = createHarness('visible');
    installHiddenAnimationGate(h.target);
    expect(h.isFrozen()).toBe(false);

    h.emitWindowHidden(true);
    expect(h.isFrozen()).toBe(true);

    h.emitWindowHidden(false);
    expect(h.isFrozen()).toBe(false);
  });

  it('两路信号取或：任一为隐藏就冻结，两路都恢复才解冻', () => {
    const h = createHarness('visible');
    installHiddenAnimationGate(h.target);

    h.emitWindowHidden(true);
    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);

    h.emitWindowHidden(false);
    expect(h.isFrozen()).toBe(true);

    h.setVisibility('visible');
    expect(h.isFrozen()).toBe(false);
  });

  it('缺少 electronAPI 时（非 Electron 宿主）不报错，退化为只认 visibilityState', () => {
    const h = createHarness('visible', { withElectronAPI: false });
    expect(() => installHiddenAnimationGate(h.target)).not.toThrow();
    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);
  });

  it('重复安装只保留一份监听（HMR 重入不叠加）', () => {
    const h = createHarness('visible');
    installHiddenAnimationGate(h.target);
    installHiddenAnimationGate(h.target);
    expect(h.listenerCount()).toBe(1);

    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);
  });

  it('隐藏状态未变化时跳过重复的 iframe getAnimations 扫描', () => {
    let getAnimCalls = 0;
    const h = createHarness('visible');
    h.target.document.querySelectorAll = () =>
      [{ contentDocument: { getAnimations: () => { getAnimCalls++; return []; } } }] as unknown as ArrayLike<{
        contentDocument?: { getAnimations?: () => ArrayLike<GateAnimation> } | null;
      }>;
    installHiddenAnimationGate(h.target);
    expect(getAnimCalls).toBe(1);

    h.emitWindowHidden(false);
    h.setVisibility('visible');
    expect(getAnimCalls).toBe(1);

    h.emitWindowHidden(true);
    expect(getAnimCalls).toBe(2);
    h.setVisibility('hidden');
    expect(getAnimCalls).toBe(2);
  });

  it('dispose 清理共享暂停集合且幂等，旧 disposer 不干扰重新安装的闸门', () => {
    const h = createHarness('visible');
    const firstDispose = installHiddenAnimationGate(h.target);
    const secondDispose = installHiddenAnimationGate(h.target);

    h.setVisibility('hidden');
    expect(h.isFrozen()).toBe(true);

    firstDispose();
    expect(h.isFrozen()).toBe(true);
    expect(h.listenerCount()).toBe(1);

    secondDispose();
    expect(h.isFrozen()).toBe(false);
    expect(h.target.window.__xdtHiddenAnimationGatePausedAnims).toBeUndefined();
  });

  it('隐藏期间使用 WeakSet 登记暂停动画，恢复可见后重置跟踪不误恢复曾卸载动画', () => {
    let attached = true;
    const frameLoop = {
      playState: 'running',
      effect: { getTiming: () => ({ iterations: Infinity }) },
      pause() {
        this.playState = 'paused';
      },
      play() {
        this.playState = 'running';
      },
    };
    const hostLoop = {
      playState: 'running',
      effect: { getTiming: () => ({ iterations: Infinity }) },
      pause() {
        this.playState = 'paused';
      },
      play() {
        this.playState = 'running';
      },
    };
    const h = createHarness('visible');
    h.target.document.getAnimations = () => (attached ? [hostLoop] : []);
    h.target.document.querySelectorAll = () =>
      (attached ? [{ contentDocument: { getAnimations: () => [frameLoop] } }] : []) as unknown as ArrayLike<{
        contentDocument?: { getAnimations?: () => ArrayLike<GateAnimation> } | null;
      }>;

    const dispose = installHiddenAnimationGate(h.target);
    expect(h.target.window.__xdtHiddenAnimationGatePausedAnims).toBeInstanceOf(WeakSet);

    h.setVisibility('hidden');
    expect(frameLoop.playState).toBe('paused');
    expect(hostLoop.playState).toBe('paused');

    attached = false;
    h.setVisibility('visible');

    attached = true;
    h.setVisibility('hidden');
    h.setVisibility('visible');
    expect(frameLoop.playState).toBe('paused');
    expect(hostLoop.playState).toBe('paused');
    dispose();
  });
});

describe('同源子文档（Ghost 卡片 iframe）动画同步', () => {
  function makeAnim(iterations: number, playState = 'running') {
    return {
      playState,
      effect: { getTiming: () => ({ iterations }) },
      paused: false,
      pause() {
        this.paused = true;
        this.playState = 'paused';
      },
      play() {
        this.paused = false;
        this.playState = 'running';
      },
    };
  }

  const docWith = (anims: unknown[]): HiddenAnimationGateTarget['document'] =>
    ({
      querySelectorAll: () => [{ contentDocument: { getAnimations: () => anims } }],
    }) as unknown as HiddenAnimationGateTarget['document'];

  it('只暂停无限循环动画，有限动画照播（避免冻在中途帧、恢复时突兀）', () => {
    const loop = makeAnim(Infinity);
    const oneShot = makeAnim(1);
    const paused = new Set<GateAnimation>();

    syncFrameAnimations(docWith([loop, oneShot]), true, paused);
    expect(loop.paused).toBe(true);
    expect(oneShot.paused).toBe(false);
  });

  it('恢复时只 play 本闸门暂停过的，不动意识自己 pause 的动画', () => {
    const loop = makeAnim(Infinity);
    const selfPaused = makeAnim(Infinity, 'paused');
    const paused = new Set<GateAnimation>();

    syncFrameAnimations(docWith([loop, selfPaused]), true, paused);
    expect(loop.paused).toBe(true);
    expect(paused.has(selfPaused as unknown as GateAnimation)).toBe(false);

    syncFrameAnimations(docWith([loop, selfPaused]), false, paused);
    expect(loop.playState).toBe('running');
    expect(selfPaused.playState).toBe('paused');
    expect(paused.size).toBe(0);
  });

  it('跨源 iframe 读 contentDocument 抛错时跳过，不影响其它 frame', () => {
    const loop = makeAnim(Infinity);
    const crossOrigin = {
      get contentDocument(): never {
        throw new DOMException('cross-origin', 'SecurityError');
      },
    };
    const doc = {
      querySelectorAll: () => [crossOrigin, { contentDocument: { getAnimations: () => [loop] } }],
    } as unknown as HiddenAnimationGateTarget['document'];

    const paused = new Set<GateAnimation>();
    expect(() => syncFrameAnimations(doc, true, paused)).not.toThrow();
    expect(loop.paused).toBe(true);
  });

  it('宿主 document 没有 querySelectorAll 时安全跳过', () => {
    const doc = {} as unknown as HiddenAnimationGateTarget['document'];
    expect(() => syncFrameAnimations(doc, true, new Set())).not.toThrow();
  });

  it('宿主 document 缺少 querySelectorAll 时，恢复可见仍清空传入的 paused 集合', () => {
    const doc = {} as unknown as HiddenAnimationGateTarget['document'];
    const paused = new Set<GateAnimation>([makeAnim(Infinity, 'paused') as unknown as GateAnimation]);
    syncFrameAnimations(doc, false, paused);
    expect(paused.size).toBe(0);
  });

  it('isLoopingAnimation 只认 iterations === Infinity', () => {
    expect(isLoopingAnimation({ effect: { getTiming: () => ({ iterations: Infinity }) } })).toBe(true);
    expect(isLoopingAnimation({ effect: { getTiming: () => ({ iterations: 1 }) } })).toBe(false);
    expect(isLoopingAnimation({})).toBe(false);
  });

  it('卡片 srcDoc 不再注通配暂停 CSS，改由 onLoad 精确暂停循环动画', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../components/chat/GhostToolCard.tsx', import.meta.url)),
      'utf8',
    );
    expect(src).not.toContain('animation-play-state:paused!important');
    expect(src).toContain('alignFrameWithGate(doc);');
  });
});

describe('alignFrameWithGate（隐藏期间新挂载的卡片）', () => {
  function makeAnim(iterations: number, playState = 'running') {
    return {
      playState,
      effect: { getTiming: () => ({ iterations }) },
      pause() {
        this.playState = 'paused';
      },
      play() {
        this.playState = 'running';
      },
    };
  }
  const hostDoc = (hidden: boolean) =>
    ({
      documentElement: { hasAttribute: (n: string) => hidden && n === HIDDEN_ANIMATION_ATTR },
    }) as unknown as Pick<Document, 'documentElement'>;

  it('窗口可见时不动任何动画', () => {
    const loop = makeAnim(Infinity);
    const win = {};
    alignFrameWithGate({ getAnimations: () => [loop] }, hostDoc(false), win);
    expect(loop.playState).toBe('running');
  });

  it('窗口已隐藏时暂停循环动画，且登记进闸门的共享恢复集合', () => {
    const loop = makeAnim(Infinity);
    const oneShot = makeAnim(1);
    const win: HiddenAnimationGateTarget['window'] = {};

    alignFrameWithGate({ getAnimations: () => [loop, oneShot] }, hostDoc(true), win);

    expect(loop.playState).toBe('paused');
    expect(oneShot.playState).toBe('running');
    expect(win.__xdtHiddenAnimationGatePausedAnims).toBeInstanceOf(WeakSet);
    expect(win.__xdtHiddenAnimationGatePausedAnims?.has(loop as unknown as GateAnimation)).toBe(true);
  });

  it('登记后能被统一恢复路径播回来（端到端串起 onLoad → 恢复）', () => {
    const loop = makeAnim(Infinity);
    const win: HiddenAnimationGateTarget['window'] = {};

    alignFrameWithGate({ getAnimations: () => [loop] }, hostDoc(true), win);
    expect(loop.playState).toBe('paused');

    const doc = {
      querySelectorAll: () => [{ contentDocument: { getAnimations: () => [loop] } }],
    } as unknown as HiddenAnimationGateTarget['document'];
    syncFrameAnimations(doc, false, win.__xdtHiddenAnimationGatePausedAnims!);

    expect(loop.playState).toBe('running');
  });
});

const CSS_PATH = fileURLToPath(new URL('../styles/globals.css', import.meta.url));
const css = readFileSync(CSS_PATH, 'utf8');
const frozenBlock =
  /\[data-app-hidden='true'\][\s\S]*?animation-play-state:\s*paused\s*!important;/.exec(css)?.[0] ?? '';

function animatedElementToken(selector: string): string {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of selector) {
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (cur) parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  const last = parts[parts.length - 1] ?? selector;
  return last.replace(/(?<!:):(?!:)[a-z-]+(\(.*\))?/g, '');
}

function collectInfiniteRules(): { line: number; selector: string }[] {
  const lines = css
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n');
  const found: { line: number; selector: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/animation:.*\binfinite\b/.test(lines[i])) continue;
    let j = i;
    while (j >= 0 && !lines[j].includes('{')) j--;
    const sel: string[] = [lines[j].split('{')[0].trim()];
    let k = j - 1;
    while (k >= 0 && /,\s*$/.test(lines[k])) {
      sel.unshift(lines[k].trim());
      k--;
    }
    found.push({ line: i + 1, selector: sel.join(' ').trim() });
  }
  return found;
}

describe('globals.css 冻结规则', () => {
  it('冻结的是 play-state 而不是 animation: none', () => {
    expect(frozenBlock).not.toBe('');
    expect(frozenBlock).toContain('animation-play-state: paused');
    expect(frozenBlock).not.toMatch(/animation:\s*none/);
  });

  it('每个 infinite 动画的宿主元素都在冻结清单里', () => {
    const rules = collectInfiniteRules();
    expect(rules.length).toBeGreaterThan(10);

    const missing = rules
      .filter((r) => !frozenBlock.includes(animatedElementToken(r.selector)))
      .map((r) => `globals.css:${r.line}  ${r.selector}  (落点 ${animatedElementToken(r.selector)})`);

    expect(
      missing,
      `以下 infinite 动画没有被 [data-app-hidden='true'] 冻结清单覆盖，隐藏窗口里它们会继续跑：\n${missing.join('\n')}\n\n` +
        '请把落点元素补进 globals.css 的冻结清单，不要修改本测试。',
    ).toEqual([]);
  });

  it('一次性动画不得纳入冻结清单（否则会冻在中途帧，恢复时突兀）', () => {
    for (const oneShot of [
      '.status-bar-done',
      '.session-card--settle',
      '.card-col-fade',
      '.ghost-panel-enter',
      '.ghost-panel-exit',
    ]) {
      expect(frozenBlock).not.toContain(oneShot);
    }
  });

  it('Tailwind 动画用精确类名匹配（禁止 [class*=] 避免 <html> 切换触发全文档样式重算）', () => {
    expect(frozenBlock).toContain("[data-app-hidden='true'] .animate-spinner");
    expect(frozenBlock).toContain("[data-app-hidden='true'] .animate-spin");
    expect(frozenBlock).toContain("[data-app-hidden='true'] .animate-pulse");
    expect(frozenBlock).toContain("[data-app-hidden='true'] .motion-safe\\:animate-pulse");
    const frozenSelectors = frozenBlock.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(frozenSelectors).not.toMatch(/\[data-app-hidden='true'\][^{]*\[class\*=/);
    expect(frozenSelectors).not.toMatch(/\[data-app-hidden='true'\][^,\n]*\*/);
  });

  it('隐藏时同步暂停宿主无限循环动画与 [data-mxgraph] 容器，恢复可见后复原', () => {
    const mxAttrs = new Map<string, string>();
    const mxNode = {
      setAttribute: (k: string, v: string) => mxAttrs.set(k, v),
      removeAttribute: (k: string) => mxAttrs.delete(k),
    };
    let loopState = 'running';
    let oneshotState = 'running';
    const loopAnim: GateAnimation = {
      get playState() { return loopState; },
      effect: { getTiming: () => ({ iterations: Infinity }) },
      pause: () => { loopState = 'paused'; },
      play: () => { loopState = 'running'; },
    };
    const oneshotAnim: GateAnimation = {
      get playState() { return oneshotState; },
      effect: { getTiming: () => ({ iterations: 1 }) },
      pause: () => { oneshotState = 'paused'; },
      play: () => { oneshotState = 'running'; },
    };

    const h = createHarness('visible');
    h.target.document.querySelectorAll = (sel: string) => (sel === '[data-mxgraph]' ? [mxNode] : []);
    h.target.document.getAnimations = () => [loopAnim, oneshotAnim];

    const dispose = installHiddenAnimationGate(h.target);
    h.setVisibility('hidden');
    expect(mxAttrs.get(MXGRAPH_HIDDEN_ATTR)).toBe('true');
    expect(loopState).toBe('paused');
    expect(oneshotState).toBe('running');

    h.setVisibility('visible');
    expect(mxAttrs.has(MXGRAPH_HIDDEN_ATTR)).toBe(false);
    expect(loopState).toBe('running');
    dispose();
  });

  it('隐藏期间新增的 [data-mxgraph] 容器通过 alignMxgraphWithGate 立即冻结并在恢复可见后清除', () => {
    const mxNodes: Array<{
      setAttribute: (k: string, v: string) => void;
      removeAttribute: (k: string) => void;
    }> = [];
    const h = createHarness('hidden');
    h.target.document.querySelectorAll = (sel: string) => (sel === '[data-mxgraph]' ? mxNodes : []);

    const dispose = installHiddenAnimationGate(h.target);
    const lateAttrs = new Map<string, string>();
    const lateNode = {
      setAttribute: (k: string, v: string) => lateAttrs.set(k, v),
      removeAttribute: (k: string) => lateAttrs.delete(k),
    };
    mxNodes.push(lateNode);

    alignMxgraphWithGate(lateNode, h.target.document as unknown as Pick<Document, 'documentElement'>);
    expect(lateAttrs.get(MXGRAPH_HIDDEN_ATTR)).toBe('true');

    h.setVisibility('visible');
    expect(lateAttrs.has(MXGRAPH_HIDDEN_ATTR)).toBe(false);

    const visibleAttrs = new Map<string, string>();
    const visibleNode = {
      setAttribute: (k: string, v: string) => visibleAttrs.set(k, v),
      removeAttribute: (k: string) => visibleAttrs.delete(k),
    };
    alignMxgraphWithGate(visibleNode, h.target.document as unknown as Pick<Document, 'documentElement'>);
    expect(visibleAttrs.has(MXGRAPH_HIDDEN_ATTR)).toBe(false);
    dispose();
  });

  it('drawio viewer 子树使用独立冻结属性 data-mxgraph-hidden', () => {
    expect(MXGRAPH_HIDDEN_ATTR).toBe('data-mxgraph-hidden');
    expect(frozenBlock).toContain(`[${MXGRAPH_HIDDEN_ATTR}='true']`);
    expect(frozenBlock).toContain(`[${MXGRAPH_HIDDEN_ATTR}='true'] *`);
  });

  it('CSS 冻结清单用的属性名与模块导出的常量一致', () => {
    expect(HIDDEN_ANIMATION_ATTR).toBe('data-app-hidden');
    expect(frozenBlock).toContain(`[${HIDDEN_ANIMATION_ATTR}='true']`);
  });
});
