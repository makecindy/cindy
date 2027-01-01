import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let ts;
try {
  ts = require('typescript');
} catch (error) {
  console.error(
    '❌  [typecheck-shards] 加载 typescript 失败，guard 拒绝放行：',
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
}

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'tsconfig.json';
const SHARDS = [
  'tsconfig.main.json',
  'tsconfig.main-tests.json',
  'tsconfig.main-tests-b.json',
  'tsconfig.renderer.json',
  'tsconfig.renderer-tests.json',
  'tsconfig.renderer-tests-b.json',
  'tsconfig.renderer-tests-c.json',
];

const host = {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic(diagnostic) {
    console.error(
      '❌  [typecheck-shards] 配置无法解析：',
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    );
    process.exit(1);
  },
};

const filesOf = (configFile) => {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path.join(DESKTOP, configFile),
    {},
    host,
  );
  if (!parsed) {
    console.error(`❌  [typecheck-shards] 无法解析 ${configFile}`);
    process.exit(1);
  }
  if (parsed.errors.length > 0) {
    console.error(`❌  [typecheck-shards] ${configFile} 有配置错误：`);
    for (const diagnostic of parsed.errors) {
      console.error(
        `      ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
      );
    }
    process.exit(1);
  }
  return new Set(
    parsed.fileNames.map((file) =>
      path.relative(DESKTOP, file).split(path.sep).join('/'),
    ),
  );
};

const baseFiles = filesOf(BASE);
const shardFiles = new Map(SHARDS.map((file) => [file, filesOf(file)]));
const union = new Set();
for (const files of shardFiles.values()) {
  for (const file of files) union.add(file);
}

const missing = [...baseFiles].filter((file) => !union.has(file)).sort();
if (missing.length > 0) {
  console.error(
    `❌  [typecheck-shards] FAIL — 有 ${missing.length} 个原单片会检查的文件不在任何 typecheck 分片里：`,
  );
  for (const file of missing) console.error(`      ${file}`);
  console.error(
    `    Fix: 把它加进 ${SHARDS.join(' / ')} 之一的 include（或别在那里 exclude 它）。`,
  );
  process.exit(1);
}

const extra = [...union].filter((file) => !baseFiles.has(file)).sort();
if (extra.length > 0) {
  console.log(
    `ℹ️  [typecheck-shards] 分片额外覆盖 ${extra.length} 个原单片未包含的文件（多查，不漏检）：${extra.slice(0, 5).join(', ')}${extra.length > 5 ? ' …' : ''}`,
  );
}

for (const [file, files] of shardFiles) {
  console.log(`ℹ️  [typecheck-shards] ${file}: ${files.size} 个文件`);
}
console.log(
  `✅  [typecheck-shards] PASS — ${SHARDS.join(' + ')} 覆盖原 tsconfig.json 的 ${baseFiles.size} 个文件（分片合计 ${union.size}）`,
);
