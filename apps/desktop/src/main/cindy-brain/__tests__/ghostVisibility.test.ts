import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost.js';
import {
  classifyGhostTargetVisibility,
  classifyGhostVisibility,
  classifyInstalledGhostVisibility,
} from '../ghostVisibility.desktop.js';

function ghost(id: string, namespace?: string | null, enabled = true): InstalledGhost {
  return {
    manifest: { schemaVersion: 2, id, name: id, version: '1.0.0', kind: 'chip', entry: 'index.js', slots: [] },
    dir: namespace ? `/tmp/_ns/${namespace}/${id}` : `/tmp/${id}`,
    enabled,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    ...(namespace !== undefined ? { namespace } : {}),
  } as InstalledGhost;
}

describe('classifyGhostVisibility namespace', () => {
  const root = ghost('helper', null);
  const enterprise = ghost('helper', 'acme');
  const deps = {
    listGhosts: () => [root, enterprise],
    isAvailableForActiveSession: () => true,
    isDisabledForWorkdir: () => false,
  };

  // BWG3 unit regression: repeated pre-dispatch checks use only the selected
  // physical installation, but removal/replacement/disable still take effect.
  it('rechecks an exact installation without scanning when the cache answers', () => {
    let current: InstalledGhost | undefined = enterprise;
    const listGhosts = vi.fn(() => [enterprise]);
    const exactDeps = { ...deps, listGhosts, findInstalledInstance: () => current };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: true });
    current = { ...enterprise, enabled: false };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
    current = { ...enterprise, approval: { state: 'approved', revision: 'replacement' } };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(listGhosts).not.toHaveBeenCalled();
  });

  // PR-F: a cold exact-instance cache must recover the same installation from
  // one list scan; same-name copies remain subject to every identity check.
  it('falls back to one exact list scan when the instance cache is empty', () => {
    const listGhosts = vi.fn(() => [enterprise]);
    const exactDeps = { ...deps, listGhosts, findInstalledInstance: () => undefined };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: true, ghost: enterprise });
    expect(listGhosts).toHaveBeenCalledOnce();
  });

  it('reports not found after one fallback scan when the instance is absent', () => {
    const listGhosts = vi.fn(() => []);
    const exactDeps = { ...deps, listGhosts, findInstalledInstance: () => undefined };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(listGhosts).toHaveBeenCalledOnce();
  });

  it.each([
    ['wrong instance key', { ...enterprise, namespace: 'other' }],
    ['wrong directory', { ...enterprise, dir: '/tmp/replaced/helper' }],
    ['wrong approval', { ...enterprise, approval: { state: 'approved', revision: 'replacement' } }],
  ])('does not accept a same-name replacement after fallback (%s)', (_reason, replacement) => {
    const listGhosts = vi.fn(() => [replacement as InstalledGhost]);
    const exactDeps = { ...deps, listGhosts, findInstalledInstance: () => undefined };
    expect(classifyInstalledGhostVisibility(enterprise, null, exactDeps)).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(listGhosts).toHaveBeenCalledOnce();
  });

  it('returns GHOST_AMBIGUOUS when the same ghostId has two instances and namespace is omitted', () => {
    const result = classifyGhostVisibility('helper', null, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorCode).toBe('GHOST_AMBIGUOUS');
    expect(result.candidates).toEqual([
      { ghostId: 'helper', namespace: null },
      { ghostId: 'helper', namespace: 'acme' },
    ]);
  });

  it('selects the requested namespace when provided', () => {
    expect(classifyGhostVisibility('helper', null, deps, 'acme')).toMatchObject({
      ok: true,
      ghost: { dir: '/tmp/_ns/acme/helper' },
    });
    expect(classifyGhostVisibility('helper', null, deps, null)).toMatchObject({
      ok: true,
      ghost: { dir: '/tmp/helper' },
    });
  });

  // Daily version selection must respect availability without merging identities.
  // Unit entry: classifyGhostVisibility; minimal input is one public/local pair.
  // Existing coverage only exercised root/organization ambiguity.
  it.each(['disabled', 'workdir', 'unavailable', 'retired'] as const)(
    'does not let a newer %s local copy hide the public copy', (reason) => {
      const local = ghost('helper', 'local');
      local.manifest.version = '2.0.0';
      if (reason === 'disabled') local.enabled = false;
      if (reason === 'retired') local.retirement = {} as NonNullable<InstalledGhost['retirement']>;
      const pairDeps = { ...deps, listGhosts: () => [local, root],
        isAvailableForActiveSession: (id: string) => reason !== 'unavailable' || id !== '_ns__local__helper',
        isDisabledForWorkdir: (id: string) => reason === 'workdir' && id === '_ns__local__helper' };
      expect(classifyGhostVisibility('helper', null, pairDeps)).toMatchObject({ ok: true, ghost: root });
    },
  );

  // ghost_list shows only discoverable copies; a bare name must pick among the same set,
  // or a newer panel-only local copy hides the listed public one from ghost_info.
  it('does not let a newer undiscoverable local copy win a bare name', () => {
    const local = ghost('helper', 'local');
    local.manifest.version = '2.0.0';
    const pairDeps = { ...deps, listGhosts: () => [local, root], isDiscoverable: (g: InstalledGhost) => g !== local };
    expect(classifyGhostVisibility('helper', null, pairDeps)).toMatchObject({ ok: true, ghost: root });
    expect(classifyGhostVisibility('_ns__local__helper', null, pairDeps)).toMatchObject({ ok: true, ghost: local });
  });

  it.each(['legacy', 'pending', 'unconfirmed', 'invalid-version', 'organization'] as const)(
    'keeps %s identities explicit instead of guessing a version winner', (reason) => {
      const local = ghost('helper', 'local');
      const other = { ...root, manifest: { ...root.manifest } };
      if (reason === 'legacy' || reason === 'pending') delete other.namespace;
      if (reason === 'pending' || reason === 'unconfirmed') other.namespaceState = reason;
      if (reason === 'invalid-version') other.manifest.version = 'development';
      if (reason === 'organization') other.namespace = 'acme';
      expect(classifyGhostVisibility('helper', null, { ...deps, listGhosts: () => [local, other] }))
        .toMatchObject({ ok: false, errorCode: 'GHOST_AMBIGUOUS' });
    },
  );

  it('keeps explicit local addresses and in-flight calls bound to the original installation', () => {
    const local = ghost('helper', 'local');
    local.manifest.version = '0.9.0';
    const pairDeps = { ...deps, listGhosts: () => [root, local] };
    expect(classifyGhostVisibility('helper', null, pairDeps)).toMatchObject({ ok: true, ghost: root });
    expect(classifyGhostVisibility('helper', null, pairDeps, 'local')).toMatchObject({ ok: true, ghost: local });
    expect(classifyInstalledGhostVisibility(local, null, pairDeps)).toMatchObject({ ok: true, ghost: local });
  });

  it.each([
    { installed: root, requested: 'null', target: { ghost_id: 'helper', namespace: null } },
    { installed: enterprise, requested: null, target: { ghost_id: 'helper', namespace: 'acme' } },
  ])('reports an installed identity instead of absence for namespace $requested', ({ installed, requested, target }) => {
    const result = classifyGhostVisibility('helper', null, { ...deps, listGhosts: () => [installed] }, requested);
    expect(result).toMatchObject({ ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH' });
    if (result.ok) return;
    expect(result.message).toContain(JSON.stringify(target));
    expect(result.message).toContain('JSON null');
  });

  // PR #6434: an explicit wrong address must not disclose an unavailable owner's
  // identities. Existing namespace cases only exercised available installations.
  it.each([null, 'null'])('hides unavailable identities for namespace %s', (namespace) => {
    const unavailableDeps = {
      ...deps,
      listGhosts: () => [enterprise],
      isAvailableForActiveSession: () => false,
    };
    const result = classifyGhostVisibility('helper', null, unavailableDeps, namespace);
    expect(result).toEqual(classifyGhostVisibility('missing', null, unavailableDeps, namespace));
    expect(result).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(JSON.stringify(result)).not.toContain('acme');
  });

  it('only includes active-session identities in namespace mismatch guidance', () => {
    const result = classifyGhostVisibility('helper', null, {
      ...deps,
      isAvailableForActiveSession: (id) => id === 'helper',
    }, 'wrong');
    expect(result).toMatchObject({ ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH' });
    if (result.ok) return;
    expect(result.message).toContain('{"ghost_id":"helper","namespace":null}');
    expect(result.message).not.toContain('acme');
  });

  it('keeps the literal organization slug null distinct from JSON null', () => {
    const namedNull = ghost('helper', 'null');
    const stageDeps = { ...deps, listGhosts: () => [root, namedNull] };
    expect(classifyGhostVisibility('helper', null, stageDeps, 'null')).toMatchObject({ ok: true, ghost: namedNull });
    expect(classifyGhostVisibility('helper', null, stageDeps, null)).toMatchObject({ ok: true, ghost: root });
    expect(classifyGhostVisibility('missing', null, stageDeps, 'null')).toMatchObject({
      ok: false, errorCode: 'GHOST_NOT_FOUND',
    });
  });

  it('checks workdir disable against the physical storage part', () => {
    const org = ghost('helper', 'acme');
    const inPlace = { ...ghost('xd-feishu', 'xd'), dir: '/tmp/xd-feishu' };
    const disabled = new Set(['_ns__acme__helper', 'xd-feishu']);
    const workdirDeps = {
      listGhosts: () => [org, inPlace],
      isAvailableForActiveSession: () => true,
      isDisabledForWorkdir: (id: string) => disabled.has(id),
    };
    expect(classifyGhostVisibility('helper', '/proj', workdirDeps, 'acme')).toMatchObject({
      ok: false,
      errorCode: 'GHOST_DISABLED_IN_WORKDIR',
    });
    expect(classifyGhostVisibility('xd-feishu', '/proj', workdirDeps, 'xd')).toMatchObject({
      ok: false,
      errorCode: 'GHOST_DISABLED_IN_WORKDIR',
    });
  });

  it('addresses a pending legacy candidate when namespace null is retried', () => {
    const pending = { ...ghost('helper'), namespaceState: 'pending' as const };
    const stageDeps = { ...deps, listGhosts: () => [pending, enterprise] };
    expect(classifyGhostVisibility('helper', null, stageDeps)).toMatchObject({
      ok: false,
      errorCode: 'GHOST_AMBIGUOUS',
      candidates: [
        { ghostId: 'helper', namespace: null },
        { ghostId: 'helper', namespace: 'acme' },
      ],
    });
    expect(classifyGhostVisibility('helper', null, stageDeps, null)).toMatchObject({
      ok: true,
      ghost: pending,
    });
  });

  it('resolves a unique pending install only when namespace is omitted', () => {
    const pending = { ...ghost('xd-feishu'), namespaceState: 'pending' as const };
    const stageDeps = { ...deps, listGhosts: () => [pending] };
    expect(classifyGhostVisibility('xd-feishu', null, stageDeps)).toMatchObject({ ok: true, ghost: pending });
    expect(classifyGhostVisibility('xd-feishu', null, stageDeps, null)).toMatchObject({
      ok: false, errorCode: 'GHOST_NAMESPACE_MISMATCH',
    });
    const result = classifyGhostVisibility('xd-feishu', null, stageDeps, null);
    if (result.ok) return;
    expect(result.message).toContain('{"ghost_id":"xd-feishu"}');
  });


  it('resolves local mivo-canvas and enterprise xd-mivo-canvas as different plugins', () => {
    const local = ghost('mivo-canvas', null);
    const enterprise = ghost('xd-mivo-canvas', 'xd');
    const stageDeps = { ...deps, listGhosts: () => [local, enterprise] };
    expect(classifyGhostVisibility('mivo-canvas', null, stageDeps)).toMatchObject({
      ok: true,
      ghost: { dir: '/tmp/mivo-canvas' },
    });
    expect(classifyGhostVisibility('xd-mivo-canvas', null, stageDeps)).toMatchObject({
      ok: true,
      ghost: { dir: '/tmp/_ns/xd/xd-mivo-canvas' },
    });
  });

  it('resolves a storage-part instance id when namespace is omitted', () => {
    expect(classifyGhostVisibility('_ns__acme__helper', null, deps)).toMatchObject({
      ok: true,
      ghost: { dir: '/tmp/_ns/acme/helper' },
    });
  });

  it.each(['pending', 'root', 'in-place', 'canonical', 'coexist'] as const)(
    'revalidates the selected physical instance in %s without erasing delivery state', (stage) => {
      const selected = stage === 'pending'
        ? { ...ghost('helper'), namespaceState: 'pending' as const }
        : stage === 'root' ? root
        : stage === 'in-place' ? { ...enterprise, dir: root.dir } : enterprise;
      const others = stage === 'coexist' ? [root] : [];
      const stageDeps = { ...deps, listGhosts: () => [selected, ...others] };
      expect(classifyInstalledGhostVisibility(selected, null, stageDeps)).toMatchObject({ ok: true, ghost: selected });
      const replacement = { ...selected, namespace: selected.namespace === null ? 'acme' : null };
      expect(classifyInstalledGhostVisibility(selected, null, { ...stageDeps, listGhosts: () => [replacement] }))
        .toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：classifyGhostTargetVisibility（maker-ipc/register.ts validateTarget 生产入口）；
  //   精确实例键（_ns__acme__helper / _root__helper）只走 findInstalledInstance 复核，0 次 listGhosts()，
  //   且保持 GHOST_ASLEEP / GHOST_DISABLED_IN_WORKDIR / GHOST_RETIRED / GHOST_NOT_FOUND 与裸名 GHOST_AMBIGUOUS 一致。
  // - Bug/规则依据：GLOBAL-96ZM-N6GP 中 callGhostTool -> ensureReady -> validateTarget 每次退化全量 list() 扫描。
  // - 现有覆盖缺口：既有用例未覆盖 setup target 验证精确实例键快路径与裸名回退分支。
  // - 最小失败输入：1 个带存储键的命名空间/根插件实例 + 统计 listGhosts() 调用次数。
  // - tier：unit（纯内存依赖注入）；实测耗时：<50ms。
  it('revalidates exact storage-key setup targets without listGhosts() while keeping error parity and bare-name fallback', () => {
    const rootCanonical = { ...ghost('helper', null), dir: '/tmp/_ns/_root/helper' };
    const listGhosts = vi.fn(() => [rootCanonical, enterprise]);
    const findInstalledInstance = vi.fn((key: string) =>
      key === '_ns__acme__helper' ? enterprise : key === '_root__helper' ? rootCanonical : undefined,
    );
    const targetDeps = {
      listGhosts,
      findInstalledInstance,
      isAvailableForActiveSession: () => true,
      isDisabledForWorkdir: () => false,
    };

    expect(classifyGhostTargetVisibility('_ns__acme__helper', enterprise, null, targetDeps))
      .toMatchObject({ ok: true, ghost: enterprise });
    expect(classifyGhostTargetVisibility('_root__helper', rootCanonical, null, targetDeps))
      .toMatchObject({ ok: true, ghost: rootCanonical });
    expect(listGhosts).not.toHaveBeenCalled();

    // Error parity on exact storage-key fast path: asleep, workdir-disabled, retired, replaced/missing.
    const asleep = ghost('helper', 'acme', false);
    expect(classifyGhostTargetVisibility('_ns__acme__helper', asleep, null, {
      ...targetDeps,
      findInstalledInstance: () => asleep,
    })).toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
    expect(classifyGhostTargetVisibility('_ns__acme__helper', enterprise, '/proj', {
      ...targetDeps,
      isDisabledForWorkdir: (id, wd) => id === '_ns__acme__helper' && wd === '/proj',
    })).toMatchObject({ ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' });
    const retired = { ...enterprise, retirement: { id: 'r1', eligible: true, unread: false } };
    expect(classifyGhostTargetVisibility('_ns__acme__helper', retired, null, {
      ...targetDeps,
      findInstalledInstance: () => retired,
    })).toMatchObject({ ok: false, errorCode: 'GHOST_RETIRED' });
    expect(classifyGhostTargetVisibility('_ns__acme__helper', enterprise, null, {
      ...targetDeps,
      isAvailableForActiveSession: () => false,
    })).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
    expect(listGhosts).not.toHaveBeenCalled();

    // Bare ghostId still resolves via classifyGhostVisibility (preserving ambiguity checks).
    expect(classifyGhostTargetVisibility('helper', null, null, targetDeps))
      .toMatchObject({ ok: false, errorCode: 'GHOST_AMBIGUOUS' });
    expect(listGhosts).toHaveBeenCalledTimes(1);
  });
});
