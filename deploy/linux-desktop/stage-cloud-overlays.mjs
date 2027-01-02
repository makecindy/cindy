import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { transformCloudSource, cloudSettingsGuidancePlugin, targets as guidanceTargets } from './runtime-guidance/overlay.mjs';
import { transformCloudWindowSource, targets as windowTargets } from './runtime-window-controls/overlay.mjs';
import { transformCloudActivitySource, targets as activityTargets } from './runtime-activity/overlay.mjs';
import { transformMaintenanceSource, cloudMaintenancePlugin, targets as maintenanceTargets } from './runtime-maintenance/overlay.mjs';
import { transformCloudIdentitySource, targets as identityTargets } from './runtime-identity/overlay.mjs';
import { transformCloudUpdateSource, targets as updateTargets } from './runtime-updates/overlay.mjs';
import { cloudAppVersion } from './build-version.mjs';
import ts from 'typescript';
import { assertImportOrderKept, uniqueSourceNode } from './overlay-imports.mjs';

const root = path.resolve(process.argv[2] || '/workspace/source'), recipe = path.resolve(process.argv[3] || '/workspace/recipe'), records = [];
const commit = fs.readFileSync(recipe + '/source-commit', 'utf8').trim();
if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('invalid source commit');
const APP_VERSION = cloudAppVersion(process.env.APP_VERSION, process.env.CINDY_UPSTREAM_VERSION);
const sha = (s) => createHash('sha256').update(s).digest('hex');

const guidance = cloudSettingsGuidancePlugin({ sourceRoot: root });
fs.writeFileSync(recipe + '/guidance-runtime.mjs', guidance.load(guidance.resolveId('virtual:cindy-cloud-settings-guidance')));
const maintenance = cloudMaintenancePlugin({ sourceRoot: root, expectedRegion: 'cn' });
maintenance.configResolved({ define: { 'import.meta.env.VITE_CINDY_AUTH_REGION': JSON.stringify(process.env.VITE_CINDY_AUTH_REGION) } });
fs.writeFileSync(recipe + '/maintenance-runtime.mjs', maintenance.load('\0virtual:cindy-cloud-maintenance'));

const virtuals = [
  ['virtual:cindy-cloud-settings-guidance', recipe + '/guidance-runtime.mjs'],
  ['virtual:cindy-cloud-main-window-controls', recipe + '/runtime-window-controls/policy.mjs'],
  ['virtual:cindy-cloud-task-activity', recipe + '/runtime-activity/publisher.mjs'],
  ['virtual:cindy-cloud-maintenance', recipe + '/maintenance-runtime.mjs'],
];
const transforms = [
  ['guidance', guidanceTargets, transformCloudSource],
  ['window', windowTargets, transformCloudWindowSource],
  ['updates', updateTargets, transformCloudUpdateSource],
  ['identity', identityTargets, transformCloudIdentitySource],
  ['activity', activityTargets, transformCloudActivitySource],
  ['maintenance', maintenanceTargets, transformMaintenanceSource],
];
for (const [overlay, targets, transform] of transforms) {
  for (const relative of targets) {
    const file = path.join(root, relative), before = fs.readFileSync(file, 'utf8');
    let after = transform(before, relative);
    if (!after) throw Error(`overlay ${overlay} missing for ${relative}`);
    for (const [id, target] of virtuals) after = after.replaceAll(`'${id}'`, JSON.stringify(target));
    if (after.includes("'virtual:cindy-cloud")) throw Error(`unresolved virtual import in ${relative}`);
    assertImportOrderKept(before, after, relative);
    fs.writeFileSync(file, after);
    records.push({ overlay, file: relative, beforeSha256: sha(before), afterSha256: sha(after) });
  }
}

const forge = root + '/apps/desktop/forge.config.ts', forgeBefore = fs.readFileSync(forge, 'utf8');
const head = uniqueSourceNode(forgeBefore, 'apps/desktop/forge.config.ts', 'git rev-parse HEAD', node =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'execSync'
  && node.arguments[0]?.text === 'git rev-parse HEAD');
const trim = head.parent;
if (!ts.isPropertyAccessExpression(trim) || trim.name.text !== 'trim' || !ts.isCallExpression(trim.parent)
    || trim.parent.expression !== trim || trim.parent.arguments.length !== 0) {
  throw Error('Cloud integration changed: apps/desktop/forge.config.ts: git rev-parse HEAD requires trim()');
}
let forgeAfter = forgeBefore.slice(0, head.getStart()) + JSON.stringify(commit) + forgeBefore.slice(trim.parent.end);
for (const [anchor, replacement] of [
  [/concurrent:\s*!isDev\s*&&\s*!serialCiVite,/g, 'concurrent: false,'],
  [/packagerConfig:\s*\{/g, "$&\n    electronZipDir: '/workspace',"],
  [/const\s+rebuildResult\s*=\s*await\s+rebuildOrRestoreBetterSqlite3\(/g,
    "const nativeCache = _require('/workspace/recipe/prime-native-cache.cjs');\n  nativeCache.clearMetadata(buildPath);\n  $&"],
  [/rebuild:\s*electronRebuild\b/g,
    "rebuild: (options) => electronRebuild({ ...options, force: false, useCache: true, cachePath: '/workspace/native-cache/rebuild' })"],
  [/const\s+sqliteNative\s*=\s*rebuildResult\.nativePath\b/g,
    'nativeCache.restorePackage(buildPath, electronVersion, arch, platform);\n  $&'],
]) {
  if (forgeAfter.match(anchor)?.length !== 1) throw Error(`forge anchor changed: ${anchor}`);
  forgeAfter = forgeAfter.replace(anchor, replacement);
}
fs.writeFileSync(forge, forgeAfter);
records.push({ overlay: 'build-metadata-and-memory-budget', file: 'apps/desktop/forge.config.ts', beforeSha256: sha(forgeBefore), afterSha256: sha(forgeAfter) });

const pkg = root + '/apps/desktop/package.json', pkgBefore = fs.readFileSync(pkg, 'utf8'), pkgJson = JSON.parse(pkgBefore);
if (pkgJson.version !== '0.0.0') throw Error('Unexpected package version input');
pkgJson.version = APP_VERSION;
const pkgAfter = JSON.stringify(pkgJson, null, 2) + '\n';
fs.writeFileSync(pkg, pkgAfter);
records.push({ overlay: 'package-version', file: 'apps/desktop/package.json', beforeSha256: sha(pkgBefore), afterSha256: sha(pkgAfter) });

fs.writeFileSync(recipe + '/overlay-application.json', JSON.stringify(records, null, 2));
console.log('Cloud overlays staged:', records.length);
