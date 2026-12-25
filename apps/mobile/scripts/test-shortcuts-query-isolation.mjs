#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mobile = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const directory = mkdtempSync(join(tmpdir(), 'cindy-shortcuts-query-isolation-'));
try {
  const catalog = join(mobile, 'modules/cindy-shortcuts/ios/CindyShortcutsCatalog.swift');
  const resolver = join(mobile, 'modules/cindy-shortcuts/ios/CindyShortcutsQueryResolver.swift');
  const bridge = join(mobile, 'modules/cindy-shortcuts/ios/CindyShortcutsBridge.swift');
  const intents = join(mobile, 'plugins/shortcuts/CindyAppIntents.swift');
  const entities = join(mobile, 'plugins/shortcuts/CindyShortcutEntities.swift');
  const testFile = join(mobile, 'scripts/test-shortcuts-query-isolation.swift');
  const executable = join(directory, 'shortcuts-query-tests');

  execFileSync('swiftc', ['-parse-as-library', catalog, resolver, testFile, '-o', executable], {
    stdio: 'inherit',
  });
  execFileSync(executable, [], { stdio: 'inherit' });

  let iosSdk = '';
  try {
    iosSdk = execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
  }
  if (iosSdk) {
    const bootstrapStub = join(directory, 'CindyShortcutsBootstrapStub.swift');
    writeFileSync(
      bootstrapStub,
      'import Foundation\npublic enum CindyShortcutsBootstrap { public static func ensureStarted() {} }\n',
    );
    const modDir = join(directory, 'ios-mod');
    mkdirSync(modDir, { recursive: true });
    execFileSync(
      'xcrun',
      [
        '--sdk',
        'iphonesimulator',
        'swiftc',
        '-target',
        'arm64-apple-ios16.4-simulator',
        '-parse-as-library',
        '-emit-module',
        '-module-name',
        'CindyShortcuts',
        '-emit-module-path',
        join(modDir, 'CindyShortcuts.swiftmodule'),
        catalog,
        resolver,
        bridge,
        bootstrapStub,
      ],
      { stdio: 'inherit' },
    );
    execFileSync(
      'xcrun',
      [
        '--sdk',
        'iphonesimulator',
        'swiftc',
        '-target',
        'arm64-apple-ios16.4-simulator',
        '-parse-as-library',
        '-typecheck',
        '-I',
        modDir,
        entities,
        intents,
      ],
      { stdio: 'inherit' },
    );
    console.log('PASS: CindyAppIntents.swift and CindyShortcuts typecheck cleanly for iOS 16.4 simulator');
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
