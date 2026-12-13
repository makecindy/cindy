import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('强更阻断闸门', () => {
  const read = (rel: string) =>
    readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

  const readCode = (rel: string) =>
    read(rel)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
      .join('\n');

  it('root layout 用 forcedUpdate 状态阻断业务树,唯一出口是「去更新」', () => {
    const layout = read('app/_layout.tsx');

    expect(layout).toContain("from '@/update/forcedUpdateStore'");
    expect(layout).toContain('const forcedUpdate = useForcedUpdate();');
    expect(layout.indexOf('} else if (forcedUpdate) {')).toBeGreaterThan(0);
    expect(layout.indexOf('} else if (forcedUpdate) {')).toBeLessThan(
      layout.indexOf('body = <RootAfterEndpoints />;'),
    );
    expect(layout).toContain('<ForcedUpdateGateContent target={forcedUpdate} />');
    expect(layout).toContain("actionLabel={t('update.goUpdate')}");
    expect(layout).not.toContain('update.later');
  });

  it('强更路径不再走 Alert:promptBundleUpdate 直接进入阻断态', () => {
    const prompt = read('src/update/useBundleUpdatePrompt.ts');
    const promptCode = readCode('src/update/useBundleUpdatePrompt.ts');

    expect(prompt).toContain('enterForcedUpdate(evaluation.target)');
    expect(promptCode).not.toMatch(/cancelable/);
    expect(promptCode).not.toContain("i18n.t('update.forcedTitle')");
    expect(prompt).toContain('if (!url) return;');
  });

  it('阻断屏自带回前台重新核对:服务端撤回门槛后不必杀进程', () => {
    const layout = read('app/_layout.tsx');
    const recheck = read('src/update/forcedUpdateRecheck.ts');

    expect(layout).toContain("from '@/update/useForcedUpdateRecheck'");
    expect(layout).toContain('useForcedUpdateRecheck();');
    expect(recheck).toContain(
      "if (!record || !currentRuntimeVersion || !currentVersion) return 'error';",
    );
    expect(recheck).toContain("return 'error'");
    expect(recheck).toContain('deps.onStillForced(evaluation.target, startRevision)');
    const fetchLatest = readCode('src/update/fetchLatestRelease.ts');
    expect(fetchLatest).toContain("'cache-control': 'no-cache'");
    expect(fetchLatest).toContain('&t=${Date.now()}');
    const recheckHook = readCode('src/update/useForcedUpdateRecheck.ts');
    expect(recheckHook).toContain('rechecker.handleTick()');
    expect(recheckHook).toContain('clearInterval(timer)');
    expect(recheckHook).toContain("if (AppState.currentState !== 'active') return;");
    expect(recheck).toContain('const startRevision = deps.getRevision?.();');
    expect(recheck).toContain('deps.onCleared(startRevision)');
  });

  it('阻断态只存内存,不持久化(服务端撤回门槛后用户不能被本地缓存锁死)', () => {
    const store = read('src/update/forcedUpdateStore.ts');

    expect(store).not.toContain('AsyncStorage');
    expect(store).toContain('export function enterForcedUpdate');
  });
});
