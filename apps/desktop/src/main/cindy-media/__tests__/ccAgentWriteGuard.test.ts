import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MAIN_ROOT = path.resolve(__dirname, '../..');

const ALLOWED_FILES = new Set([
  'cindy-media/legacyDeadDirs.ts',
  'im/host.ts',
  'imageCacheStore.ts',
  'modelCacheStore.ts',
  'session-share/sessionShareExport.ts',
  'session-share/sessionShareImport.ts',
  'videoCacheStore.ts',
]);

function* walkTsFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkTsFiles(abs);
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      yield abs;
    }
  }
}

const CC_AGENT_IN_STRING_RE = /['"`]cc-agent['"`]/;

describe('cc-agent 写入防回潮守门(规则 25)', () => {
  it("main 源码里引用 'cc-agent' 目录的文件必须在冻结白名单内", () => {
    const offenders: string[] = [];
    for (const file of walkTsFiles(MAIN_ROOT)) {
      const content = fs.readFileSync(file, 'utf-8');
      if (!CC_AGENT_IN_STRING_RE.test(content)) continue;
      const rel = path.relative(MAIN_ROOT, file).split(path.sep).join('/');
      if (!ALLOWED_FILES.has(rel)) offenders.push(rel);
    }
    expect(
      offenders,
      `以下文件新引用了冻结的 cc-agent 历史目录。新媒体写入必须走 cindy-media 总仓` +
        `(docs/dev-rules/media-storage-and-protocols.md);` +
        `确属只读服务老地址等豁免场景时,把文件加进本测试白名单并在 PR 里说明:\n  ` +
        offenders.join('\n  '),
    ).toEqual([]);
  });

  it('白名单不含已经不再引用 cc-agent 的文件(保持清单与现实同步)', () => {
    const stale: string[] = [];
    for (const rel of ALLOWED_FILES) {
      const abs = path.join(MAIN_ROOT, ...rel.split('/'));
      if (!fs.existsSync(abs)) {
        stale.push(`${rel}(文件不存在)`);
        continue;
      }
      const content = fs.readFileSync(abs, 'utf-8');
      if (!CC_AGENT_IN_STRING_RE.test(content)) {
        stale.push(`${rel}(已无 cc-agent 引用,请移出白名单)`);
      }
    }
    expect(stale).toEqual([]);
  });
});
