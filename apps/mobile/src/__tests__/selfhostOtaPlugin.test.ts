import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const contract = require('../../plugins/selfhost-ota/contract');
const patcher = require('../../plugins/selfhost-ota/patches');
const plugin = require('../../plugins/with-selfhost-ota').__testing;
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe('self-host native OTA build contract', () => {
  it('uses one canonical header identity including release', () => {
    expect(contract.requestHeaders()).toEqual({ 'EAS-Client-ID': '00000000-0000-4000-8000-000000000000',
      'x-cindy-update-channel': '' });
    expect(contract.requestHeaders('beta')['x-cindy-update-channel']).toBe('beta');
    expect(() => contract.requestHeaders('unknown')).toThrow();
  });
  it.each(['', 'http://updates.example.invalid', 'https://user:pass@example.invalid',
    'https://updates.example.invalid?a=b', 'https://updates.example.invalid#hash'])('rejects unsafe build URL %s', (url) => {
    expect(() => contract.resolveUpdatesUrl(url)).toThrow();
  });
  it('normalizes only the manifest suffix', () => {
    expect(contract.resolveUpdatesUrl('https://updates.example.invalid/root/')).toBe('https://updates.example.invalid/root/manifest');
    expect(contract.resolveUpdatesUrl('https://updates.example.invalid/root/manifest/')).toBe('https://updates.example.invalid/root/manifest');
  });
  it('includes both native implementations in the resolved fingerprint digest', () => {
    const first = contract.nativeSourceHash((file: string) => file);
    const second = contract.nativeSourceHash((file: string) => file.endsWith('.swift') ? file + ':changed' : file);
    const third = contract.nativeSourceHash((file: string) => file.endsWith('.kt') ? file + ':changed' : file);
    expect(first).not.toBe(second);
    expect(first).not.toBe(third);
    expect(contract.nativeSourceHash()).toMatch(/^[a-f0-9]{64}$/);
  });
  it('validates every pinned upstream hook and refuses ambiguous or missing anchors', () => {
    const { patched } = plugin.resolveSources(process.cwd());
    expect(patched.size).toBe(23);
    expect(() => patcher.replaceChecked('a a', 'a', 'b', 'ambiguous')).toThrow('anchor mismatch');
    expect(() => patcher.replaceChecked('x', 'a', 'b', 'missing')).toThrow('anchor mismatch');
    expect(patcher.replaceChecked('a a', 'a', 'b', 'two audited hooks', 2)).toBe('b b');
    const android = 'android/src/main/java/expo/modules/updates/';
    expect(patched.get(android + 'loader/LoaderTask.kt')).toContain('.observeEmbedded(embeddedUpdate)');
    expect(patched.get(android + 'procedures/FetchUpdateProcedure.kt')).toContain('loadUpdateWithId(availableUpdate.id)');
    expect(patched.get('ios/EXUpdates/Procedures/FetchUpdateProcedure.swift')).toContain('self.database.update(withId: update.updateId');
    expect(patched.get(android + 'errorrecovery/ErrorRecoveryHandler.kt')).toContain('if (cindyActive) super.dispatchMessage(msg)');
    expect(patched.get('ios/EXUpdates/Procedures/StartupProcedure.swift')).toContain('errorRecovery.cindyRetire()');
  });
  /**
   * 测试价值
   * - 生产入口与可观察结果：自托管 OTA 补丁入口（plugin.resolveSources 产出的 iOS EXUpdates
   *   源码，进 iOS 整包），可观察结果是下载完成回调不再在数据库队列上同步等待自己。
   * - Bug／规则依据：#28866 —— 加载器的成功回调可能就在 databaseQueue 上，补丁里的
   *   databaseQueue.sync 属于同队列重入，libdispatch 直接 SIGTRAP（EXC_BREAKPOINT）。
   * - 现有覆盖缺口：既有单测只锚定补丁文本，test-selfhost-ota-native.mjs 只做 swiftc -parse
   *   语法检查，两边都不会发现同队列同步派发。
   * - 最小失败输入：上游 FetchUpdateProcedure.swift 里那行 databaseQueue.sync 包装。
   * - tier：unit（不编 iOS 整包、不上真机，只看补丁入口产出的源码）。
   */
  it('queues the iOS journal commit instead of dispatching it on the database queue', () => {
    const { patched } = plugin.resolveSources(process.cwd());
    const source = patched.get('ios/EXUpdates/Procedures/FetchUpdateProcedure.swift') ?? '';
    expect(source).not.toContain('databaseQueue.sync');
    const start = source.indexOf('if let update = updateToLaunch {');
    const end = source.indexOf('self.successBlock(FetchUpdateResult.failure)');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    const queued = block.indexOf('self.database.databaseQueue.async {');
    const journal = block.indexOf('try CindyOtaJournal.downloaded(stored, config: self.config)');
    const success = block.indexOf('self.successBlock(FetchUpdateResult.success(');
    expect(queued).toBeGreaterThan(-1);
    expect(journal).toBeGreaterThan(queued);
    expect(success).toBeGreaterThan(journal);
  });
  it('assembles an isolated source dependency without changing shared node_modules', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-ota-adapter-'));
    directories.push(directory);
    const { packageRoot, patched } = plugin.resolveSources(process.cwd());
    const original = readFileSync(join(packageRoot, 'ios/EXUpdates/UpdatesModule.swift'), 'utf8');
    const destination = plugin.prepareAdapter(process.cwd(), directory);
    for (const [file, source] of patched) expect(readFileSync(join(destination, file), 'utf8')).toBe(source);
    expect(readFileSync(join(destination, 'ios/EXUpdates/CindyOtaJournal.swift'), 'utf8')).toContain('maximumAttempts = 2');
    expect(readFileSync(join(packageRoot, 'ios/EXUpdates/UpdatesModule.swift'), 'utf8')).toBe(original);
    expect(plugin.prepareAdapter(process.cwd(), directory)).toBe(destination);
    expect(readFileSync(join(packageRoot, 'ios/EXUpdates/UpdatesModule.swift'), 'utf8')).toBe(original);
  }, 20_000);
  it('does not overwrite an unrelated directory', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cindy-ota-unowned-'));
    directories.push(directory);
    const destination = join(directory, 'cindy-selfhost-expo-updates');
    mkdirSync(destination);
    writeFileSync(join(destination, 'user-file.txt'), 'keep');
    expect(() => plugin.prepareAdapter(process.cwd(), directory)).toThrow();
    expect(readFileSync(join(destination, 'user-file.txt'), 'utf8')).toBe('keep');
  });
  it('registers only the generated dependency and is idempotent', () => {
    const podfile = "target 'Cindy' do\n  use_expo_modules!\nend\n";
    const modified = plugin.patchPodfile(podfile);
    expect(modified.indexOf("pod 'EXUpdates'")).toBeLessThan(modified.indexOf('use_expo_modules!'));
    expect(plugin.patchPodfile(modified)).toBe(modified);
    const gradle = 'expoAutolinking.useExpoModules()\ninclude(":app")\n';
    expect(plugin.patchSettingsGradle(gradle)).toContain("project(':expo-updates').projectDir");
    expect(plugin.patchSettingsGradle(plugin.patchSettingsGradle(gradle))).toBe(plugin.patchSettingsGradle(gradle));
  });
});
