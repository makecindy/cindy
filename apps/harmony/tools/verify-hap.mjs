import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { legalFiles } from './distribution-files.mjs';

const hap = process.argv[2];
if (!hap) throw new Error('Usage: node tools/verify-hap.mjs path/to/entry.hap');
const root = new URL('../../../', import.meta.url);
const raw = new URL('apps/harmony/entry/src/main/resources/rawfile/', root);
const files = Object.entries(legalFiles).map(([name, source]) => [`legal/${name}`, new URL(source, root)]);
for (const name of ['answer-math.generated.html', 'answer-diagram.generated.html', 'answer-drawio.generated.html', 'desktop-stream.html']) {
  files.push([name, new URL(name, raw)]);
}
for (const [name, source] of files) {
  const bytes = execFileSync('unzip', ['-p', hap, `resources/rawfile/${name}`], { maxBuffer: 32 * 1024 * 1024 });
  assert.ok(bytes.equals(readFileSync(source)), `Unexpected contents of ${name}`);
}
const manifest = JSON.parse(execFileSync('unzip', ['-p', hap, 'module.json'], { encoding: 'utf8' }));
const entry = manifest.module.abilities.find(ability => ability.name === 'EntryAbility');
for (const host of ['shared-task', 'relay']) {
  const invitation = entry?.skills?.some(skill => skill.actions?.includes('ohos.want.action.viewData') &&
    skill.entities?.includes('entity.system.browsable') && skill.uris?.some(uri =>
      uri.scheme === 'cindycn' && uri.host === host && uri.path === 'join'));
  assert.ok(invitation, 'The installed entry ability must accept cindycn://' + host + '/join');
}
const fileOpen = entry?.skills?.some(skill => skill.actions?.includes('ohos.want.action.viewData') &&
  skill.uris?.some(uri => uri.scheme === 'file' && uri.linkFeature === 'FileOpen' && uri.utd === 'com.adobe.pdf'));
assert.ok(fileOpen, 'The installed entry ability must accept file viewData with linkFeature FileOpen');
const resources = execFileSync('unzip', ['-p', hap, 'resources.index'], { maxBuffer: 32 * 1024 * 1024 });
assert.ok(resources.includes(Buffer.from('沪ICP备11033765号-89A')), 'Missing Cindy App ICP filing number');
for (const label of ['AI 生成', '伙伴语音由 AI 生成']) {
  assert.ok(resources.includes(Buffer.from(label)), `Missing disclosure: ${label}`);
}
console.log(`${manifest.app.bundleName} ${manifest.app.versionName}: verified ${files.length} packaged resources, App ICP filing number and AI disclosures`);
