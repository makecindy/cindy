import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = fs
  .readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8')
  .replace(/\r\n/g, '\n');

function forgeInstallBody(): string {
  const start = source.indexOf('export async function installOrUpdateLocalGhostPackageFromForge');
  const end = source.indexOf('export interface MarketGhostPackageCommitEvidence', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('Forge OIDC install entry wiring', () => {
  it('企业取消在任何 install/update 与 receipt 写入前收口', () => {
    const body = forgeInstallBody();
    const confirm = body.indexOf('await confirmForgeOidcInstall(');
    const mutation = body.indexOf('return withGhostInstallLock');
    expect(confirm).toBeGreaterThanOrEqual(0);
    expect(mutation).toBeGreaterThan(confirm);
    expect(body).toContain("if (oidcConfirm === 'cancelled') {\n    throwIpcError('MUTATION_CANCELLED', '用户取消了企业身份插件安装');");
    expect(body).toContain("if (oidcConfirm === 'unavailable') {\n    throwIpcError('PRECONDITION_FAILED', '当前无法显示企业身份使用确认，请稍后重试');");
    const beforeMutation = body.slice(0, mutation);
    expect(beforeMutation).not.toContain('installAndDock(');
    expect(beforeMutation).not.toContain('updateLocalGhostPackageLocked(');
  });

  it('个人与企业身份的新装和原位更新都传 agent-forge', () => {
    const body = forgeInstallBody();
    expect(body).toContain("const membershipKind = user?.membershipKind ?? 'personal';");
    expect(body).toContain('const installOrigin = forgeInstallOriginForMembership(membershipKind);');
    expect(body).toContain('...(installOrigin ? { installOrigin } : {})');
    expect(body).toContain(
      'ghostInstallApprovalToken(installed.approval),\n        installedGhostStoragePart(installed),\n        consent,\n        installOrigin,',
    );
    expect(body).not.toContain("installOrigin: 'agent-forge'");
  });

  it('只有手输确认过的本地开发副本才记下调试身份确认，取消时照常安装', () => {
    const body = forgeInstallBody();
    expect(body).toContain("const debugConfirmed = oidcConfirm === 'debug-confirmed';");
    expect(body).not.toMatch(/debug-declined'\)\s*\{\s*throwIpcError/);
    expect(body.match(/syncForgeDebugIdentityConfirmation\(ghost, legacyForge \? null : forgeNamespace, debugConfirmed\)/g)).toHaveLength(1);
    expect(body).toContain('beforeStart: recordDebugConfirmation,');
    expect(body).toMatch(/updateSource\?\.sourceChanged,\s*undefined,\s*recordDebugConfirmation,\s*legacyForge\?\.packageSha256,\s*\)/);
  });

  it('Agent 安装先在锁外求得插件确认，再在锁内交给装入事务复核', () => {
    const body = forgeInstallBody();
    const consent = body.indexOf('await obtainGhostInstallConsent(');
    const mutation = body.indexOf('return withGhostInstallLock');
    expect(consent).toBeGreaterThanOrEqual(0);
    expect(mutation).toBeGreaterThan(consent);
    expect(body).toContain("initiator: 'agent', origin: 'forge'");
    expect(body).toContain('consent: { decision: consent, manifest: inspected.manifest }');
    expect(body).toContain('inspected.packageSha256');
  });

  it('packing 时捕获的 owner 由调用方传入，取新租约前若已切换则拒绝', () => {
    const body = forgeInstallBody();
    expect(body).toContain('mutationOwner: ActiveAppSession');
    expect(body).not.toContain('const mutationOwner = captureGhostMutationOwner();');
    const lock = body.indexOf('return withGhostInstallLock');
    const lease = body.lastIndexOf('beginGhostMutation(expected.mutationOwner)');
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lease).toBeGreaterThan(lock);
  });

  it('tokenBroker 拿 Forge facts 时带上当前组织 namespace，且不触发 OIDC 确认窗', () => {
    const body = forgeInstallBody();
    expect(body).toContain('...(installOrigin ? { installOrigin } : {})');
    expect(body).toContain('namespace: forgeNamespace ?? null');
    expect(body).toContain('forgeOidcInstallConfirmFacts(');
  });

  it('wires OIDC confirmation to the registered main App window instead of focused auxiliaries', () => {
    const start = source.indexOf('function ensureForgeOidcInstallConfirmBridge()');
    const end = source.indexOf('export function getGhostConfirmSlot()', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const wiring = source.slice(start, end);

    expect(wiring).toContain('createForgeOidcInstallMainWindowSender<BrowserWindow>({');
    expect(wiring).toContain('getMainWindow: getDeepLinkMainWindow');
    expect(wiring).not.toContain('BrowserWindow.getFocusedWindow');
    expect(wiring).not.toContain('BrowserWindow.getAllWindows');
    expect(source).not.toContain('function pickTrustedAppWindow');
  });

  it('resolves an explicit target before consent and pins its receiver', () => {
    const body = forgeInstallBody();
    const check = body.indexOf('if (!existingForForge && !isValidNewGhostId(inspected.manifest.id))');
    const existing = body.indexOf('resolveForgeInstallTarget(');
    expect(existing).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(existing);
    expect(body).not.toContain('ghost.manifest.id === inspected.manifest.id');
    expect(body).toContain('const existingForForge = target.installed');
    expect(body).toContain('!== receiverApproval');
  });

  it('only routes pending legacy Forge receivers through the dedicated in-place check', () => {
    const body = forgeInstallBody();
    const legacy = body.indexOf('const legacyForge = resolveLegacyForgeUpdateTarget(manager, inspected.manifest.id, expected, readLegacySource)');
    expect(legacy).toBeGreaterThanOrEqual(0);
    expect(legacy).toBeLessThan(body.indexOf('resolveForgeInstallTarget('));
    expect(body).toContain('legacyForge?.packageSha256');
    expect(body).toContain("readLocalGhostUpdateSource(manager, ghost, inspected, 'agent-forge')");
  });

});
