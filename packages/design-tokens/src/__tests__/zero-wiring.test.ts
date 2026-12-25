import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  containsRuntimeImportOfDesignTokens,
  findRuntimeImportsOfDesignTokens,
  relativeSpecifierHitsDesignTokens,
  stripCommentsAndDataStrings,
} from '../guards.ts';
import { findRepoRoot } from '../paths.ts';

describe('DS-3 · 零接线守卫', () => {
  const repoRoot = findRepoRoot();

  it('不被 desktop / mobile / 任何运行时 package import', () => {
    expect(findRuntimeImportsOfDesignTokens(repoRoot)).toEqual([]);
  }, 60_000);

  it('本包 package.json 不被任何 workspace 声明为依赖，且工具仅为锁定的 Terrazzo 构建依赖', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('@cindy/design-tokens');
    expect(pkg.dependencies ?? {}).toEqual({});
    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };
    expect(Object.keys(deps).sort()).toEqual(['@terrazzo/cli', '@terrazzo/parser', '@types/node', 'typescript', 'vitest']);
    expect(deps['@terrazzo/cli']).toBe('2.7.1');
    expect(deps['@terrazzo/parser']).toBe('2.7.1');
    expect(Object.keys(deps).some(name => /style-dictionary/i.test(name))).toBe(false);
  });

  it('自证伪：每一种非法接线形态都必须被探测器命中', () => {
    const illegal: Array<[string, string]> = [
      ['静态具名 import', "import { surface } from '@cindy/design-tokens';"],
      ['静态默认 import（双引号）', 'import surface from "@cindy/design-tokens";'],
      ['命名空间 import', "import * as dt from '@cindy/design-tokens';"],
      ['type-only import', "import type { surface } from '@cindy/design-tokens';"],
      ['副作用 import', "import '@cindy/design-tokens';"],
      ['动态 import()', "const layer = await import('@cindy/design-tokens');"],
      ['动态 import() 跨行', "const layer = await import(\n  '@cindy/design-tokens'\n);"],
      ['TS import-equals', "import dt = require('@cindy/design-tokens');"],
      ['CJS require', "const dt = require('@cindy/design-tokens');"],
      ['require 子路径', "const pkg = require('@cindy/design-tokens/package.json');"],
      ['import.meta.resolve', "const url = import.meta.resolve('@cindy/design-tokens');"],
      ['re-export', "export { surface } from '@cindy/design-tokens';"],
      ['相对路径直读包内源码', "import { x } from '../../../packages/design-tokens/src/snapshot.ts';"],
    ];
    for (const [name, source] of illegal) {
      expect(containsRuntimeImportOfDesignTokens(source), name).toBe(true);
    }
  });

  it('自证伪：兄弟 workspace 的相对路径直读必须被命中（review P1 补洞）', () => {
    const cases: Array<[string, string, string]> = [
      [
        '兄弟包 src 下两级上行',
        "import { x } from '../../design-tokens/src/snapshot.ts';",
        'packages/foo/src/a.ts',
      ],
      [
        '兄弟包包根一级上行',
        "import { x } from '../design-tokens/src/snapshot.ts';",
        'packages/foo/index.ts',
      ],
      [
        'apps 侧四层上行',
        "import { x } from '../../../../packages/design-tokens/src/snapshot.ts';",
        'apps/desktop/src/renderer/a.tsx',
      ],
      [
        'require 相对路径',
        "const dt = require('../../design-tokens/src/snapshot.ts');",
        'packages/foo/src/a.ts',
      ],
      [
        '动态 import 相对路径',
        "const layer = await import('../../design-tokens/src/snapshot.ts');",
        'packages/foo/src/a.ts',
      ],
      [
        'export-from 相对路径',
        "export { x } from '../../design-tokens/src/snapshot.ts';",
        'packages/foo/src/a.ts',
      ],
      [
        '副作用 import 相对路径（review P2 补洞）',
        "import '../../design-tokens/src/generate.ts';",
        'packages/foo/src/a.ts',
      ],
      [
        '副作用 import 相对路径换行',
        "import\n  '../../design-tokens/src/generate.ts';",
        'packages/foo/src/a.ts',
      ],
    ];
    for (const [name, source, fileRel] of cases) {
      expect(relativeSpecifierHitsDesignTokens(source, fileRel), name).toBe(true);
    }
  });

  it('自证伪：指向其它包的相对 import 不误报', () => {
    const legal: Array<[string, string, string]> = [
      [
        '兄弟包指向另一个兄弟',
        "import { x } from '../maker-shared/src/util.ts';",
        'packages/foo/src/a.ts',
      ],
      [
        '兄弟包 src 内部相对导入',
        "import { y } from './classify.ts';",
        'packages/foo/src/a.ts',
      ],
      [
        'apps 内部相对导入',
        "import { z } from '../themes/colors';",
        'apps/desktop/src/renderer/a.tsx',
      ],
      [
        '普通字符串不是说明符',
        "const hint = '../../design-tokens/src/snapshot.ts';",
        'packages/foo/src/a.ts',
      ],
    ];
    for (const [name, source, fileRel] of legal) {
      expect(relativeSpecifierHitsDesignTokens(source, fileRel), name).toBe(false);
    }
  });

  it('自证伪：非导入语境（注释 / 普通字符串）不误报', () => {
    const legal = [
      '// TODO(DS-8): wire "@cindy/design-tokens" here when consumers open up.',
      "const moduleId = '@cindy/design-tokens';",
      "console.log('migrating @cindy/design-tokens later');",
    ];
    for (const source of legal) {
      expect(containsRuntimeImportOfDesignTokens(source)).toBe(false);
    }
  });

  it('自证伪：注释 / 错误消息里的完整 import 语句不误报（review P1 补洞）', () => {
    const legal = [
      "// import '@cindy/design-tokens';",
      "/* import '@cindy/design-tokens' */",
      "/**\n * import '@cindy/design-tokens'\n */",
      "// const l = await import('@cindy/design-tokens');",
      "// import { x } from '@cindy/design-tokens';",
      "const s = \"import '@cindy/design-tokens';\";",
      "throw new Error(\"do not import '@cindy/design-tokens' here\");",
      "// import '../../design-tokens/src/snapshot.ts';",
    ];
    for (const source of legal) {
      expect(containsRuntimeImportOfDesignTokens(source), source).toBe(false);
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        source,
      ).toBe(false);
    }
  });

  it('自证伪：注释剥除后真实 import 语句仍然命中', () => {
    const illegal = [
      "import '@cindy/design-tokens';",
      "import { x } from '@cindy/design-tokens';",
      "const l = await import('@cindy/design-tokens');",
      "const x = require('@cindy/design-tokens');",
      "// 前面有注释没关系\nimport { x } from '@cindy/design-tokens';",
      "const note = 'a data string';\nimport { x } from '@cindy/design-tokens';",
    ];
    for (const source of illegal) {
      expect(containsRuntimeImportOfDesignTokens(source), source).toBe(true);
    }
  });

  it('自证伪：stripCommentsAndDataStrings 保留说明符、剥除数据内容', () => {
    expect(stripCommentsAndDataStrings("import { x } from '../../a.ts';")).toBe(
      "import { x } from '../../a.ts';",
    );
    expect(stripCommentsAndDataStrings("const s = 'some data';")).toBe(
      "const s = '         ';",
    );
    expect(stripCommentsAndDataStrings("// a comment")).toBe("            ");
    expect(
      stripCommentsAndDataStrings("const s = 'x'; import { y } from './b';"),
    ).toBe("const s = ' '; import { y } from './b';");
  });

  it('自证伪：超长注释不挤掉导入语境（review P1 补洞）', () => {
    const c100 = 'x'.repeat(100);
    const c300 = '很长的注释内容。'.repeat(30);
    expect(
      containsRuntimeImportOfDesignTokens(
        `import(/* ${c100} */ '@cindy/design-tokens')`,
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        `const l = await import(/* ${c300} */ '../../design-tokens/src/snapshot.ts');`,
        'packages/foo/src/a.ts',
      ),
    ).toBe(true);
  });

  it('自证伪：module.require 是真实加载入口，必须被命中（review P1 补洞）', () => {
    expect(
      containsRuntimeImportOfDesignTokens(
        "const x = module.require('@cindy/design-tokens');",
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        "const x = module.require('../../design-tokens/src/snapshot.ts');",
        'packages/foo/src/a.cjs',
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        "myImport '../../design-tokens/src/snapshot.ts';",
        'packages/foo/src/a.cjs',
      ),
    ).toBe(false);
  });

  it('自证伪：模板字面量形式的说明符必须被命中（review P1 补洞）', () => {
    const relCases: Array<[string, string]> = [
      ['import(无插值模板，相对路径)', 'import(`../../design-tokens/src/snapshot.ts`)'],
      ['动态 import 模板（相对路径）', 'const l = await import(`../../design-tokens/src/snapshot.ts`);'],
      ['require.resolve 模板（相对路径）', 'require.resolve(`../../design-tokens/src/snapshot.ts`)'],
      ['import(插值模板，相对路径)', 'import(`../../design-tokens/src/${name}.ts`)'],
    ];
    for (const [name, source] of relCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const idCases: Array<[string, string]> = [
      ['import(无插值模板，包 id)', 'import(`@cindy/design-tokens`)'],
      ['require(无插值模板，包 id)', 'require(`@cindy/design-tokens/src/snapshot.ts`)'],
      ['from 模板（包 id）', 'import { x } from `@cindy/design-tokens`;'],
      ['副作用 import 模板（包 id）', 'import `@cindy/design-tokens`;'],
    ];
    for (const [name, source] of idCases) {
      expect(containsRuntimeImportOfDesignTokens(source), name).toBe(true);
    }
    expect(
      containsRuntimeImportOfDesignTokens(
        'const t = `plain template mentioning @cindy/design-tokens`;',
      ),
    ).toBe(false);
  });

  it('自证伪：new URL(import.meta.url) 直接文件读取必须被命中（review P1 补洞）', () => {
    const relCases: Array<[string, string]> = [
      [
        'readFileSync(new URL(相对路径))',
        "readFileSync(new URL('../../design-tokens/src/semantic/color.json', import.meta.url), 'utf8')",
      ],
      [
        'new URL 模板形态',
        'readFileSync(new URL(`../../design-tokens/src/semantic/color.json`, import.meta.url), \'utf8\')',
      ],
    ];
    for (const [name, source] of relCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const nonHits: Array<[string, string]> = [
      ['既有用法：读兄弟 tsx', "readFileSync(new URL('../CCAgentSessionView.tsx', import.meta.url), 'utf8')"],
      ['既有用法：读 css', "fileURLToPath(new URL('../../../styles/globals.css', import.meta.url))"],
      ['既有用法：worker', "new Worker(new URL('../../../../../lib/highlight.worker.ts', import.meta.url), { type: 'module' })"],
    ];
    for (const [name, source] of nonHits) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'apps/desktop/src/renderer/features/x/a.test.ts'),
        name,
      ).toBe(false);
    }
    expect(
      containsRuntimeImportOfDesignTokens(
        'const s = "new URL(\'../../design-tokens/src/x\', import.meta.url)";',
      ),
    ).toBe(false);
  });

  it('自证伪：fs API 裸相对路径直读必须被命中（review P2 补洞）', () => {
    const hitCases: Array<[string, string]> = [
      ['readFileSync 裸相对路径', "readFileSync('../../design-tokens/src/semantic/color.json', 'utf8')"],
      ['readFile 异步形态', "readFile('../../design-tokens/src/snapshot.ts', cb)"],
      ['existsSync', "existsSync('../../design-tokens/src/semantic/color.json')"],
      ['readFileSync 模板形态', "readFileSync(`../../design-tokens/src/semantic/color.json`, 'utf8')"],
      ['fs.readFileSync 成员链', "fs.readFileSync('../../design-tokens/src/semantic/color.json', 'utf8')"],
    ];
    for (const [name, source] of hitCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const nonHits: Array<[string, string]> = [
      ['绝对路径', "readFileSync('/tmp/whatever.md', 'utf8')"],
      ['裸文件名', "readFileSync('package.json', 'utf8')"],
    ];
    for (const [name, source] of nonHits) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(false);
    }
  });

  it('自证伪：路径构造器包装形态必须被命中（review P2 补洞）', () => {
    const hitCases: Array<[string, string]> = [
      ['resolve(__dirname, rel)', "readFileSync(resolve(__dirname, '../../design-tokens/src/semantic/color.json'), 'utf8')"],
      ['join(__dirname, rel)', "readFileSync(join(__dirname, '../../design-tokens/src/snapshot.ts'), 'utf8')"],
      ['resolve(变量基座, rel)', "readFileSync(resolve(here, '../../design-tokens/src/x.json'))"],
      [
        '分段 join（review P2 补洞：重建全部静态参数）',
        "readFileSync(join(__dirname, '..', '..', 'design-tokens/src/semantic/color.json'))",
      ],
      [
        '多段 resolve（每段一个目录）',
        "readFileSync(resolve(__dirname, '..', '..', 'design-tokens', 'src', 'semantic', 'color.json'))",
      ],
      [
        '分段 join 模板段',
        "readFileSync(join(here, '..', '..', `design-tokens/src/x.json`))",
      ],
    ];
    for (const [name, source] of hitCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const nonHits: Array<[string, string]> = [
      ['既有用法：resolve 读兄弟 tsx', "readFileSync(resolve(__dirname, '../CCAgentSessionView.tsx'), 'utf8')"],
      ['既有用法：join 读组件', "readFileSync(join(here, '../../PublishDialog.tsx'), 'utf8')"],
      ['既有用法：resolve 变量基座', "readFileSync(resolve(skillhubDir, '../../router.tsx'), 'utf8')"],
      ['Array.join 分隔符', "arr.join('、')"],
    ];
    for (const [name, source] of nonHits) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(false);
    }
  });

  it('自证伪：Windows 反斜杠说明符必须被命中（review P2 补洞）', () => {
    const hitCases: Array<[string, string]> = [
      ['require 反斜杠', "require('..\\\\..\\\\design-tokens\\\\src\\\\snapshot.ts')"],
      ['readFileSync 反斜杠', "readFileSync('..\\\\..\\\\design-tokens\\\\src\\\\semantic\\\\color.json', 'utf8')"],
    ];
    for (const [name, source] of hitCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
  });

  it('自证伪：import.meta.glob 是构建期加载入口，必须被命中（review P2 补洞）', () => {
    expect(
      relativeSpecifierHitsDesignTokens(
        "import.meta.glob('../../design-tokens/src/**/*.json')",
        'packages/foo/src/a.ts',
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        'const mods = import.meta.glob(`../../design-tokens/src/**`)',
        'packages/foo/src/a.ts',
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        "import.meta.glob('../recipes/*.json')",
        'packages/foo/src/a.ts',
      ),
    ).toBe(false);
  });

  it('自证伪：语境残留不产生误报（review P2 补洞）', () => {
    const falsePositiveCases = [
      "import x from './x'; const hint = 'packages/design-tokens/src/x';",
      "import x from './x'; log('packages/design-tokens/src/x')",
      "const a = 'x'; const hint = 'packages/design-tokens/src/x';",
    ];
    for (const source of falsePositiveCases) {
      expect(containsRuntimeImportOfDesignTokens(source), source).toBe(false);
    }
  });

  it('自证伪：fs/promises.open 句柄入口与 .mts/.cts 扫描必须被命中（review P2 补洞）', async () => {
    expect(
      relativeSpecifierHitsDesignTokens(
        "const file = await open('../../design-tokens/src/semantic/color.json'); await file.readFile();",
        'packages/foo/src/a.ts',
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        "const h = await open(`../../design-tokens/src/x.json`, 'r');",
        'packages/foo/src/a.ts',
      ),
    ).toBe(true);
    expect(
      relativeSpecifierHitsDesignTokens(
        "window.open('https://example.com/path');",
        'packages/foo/src/a.ts',
      ),
    ).toBe(false);

    const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join: joinPath } = await import('node:path');
    const tmpRoot = mkdtempSync(joinPath(tmpdir(), 'dt-zero-wiring-'));
    try {
      for (const root of ['apps/desktop', 'apps/mobile', 'packages/foo/src']) {
        mkdirSync(joinPath(tmpRoot, root), { recursive: true });
      }
      const pkgDir = joinPath(tmpRoot, 'packages', 'foo', 'src');
      writeFileSync(
        joinPath(pkgDir, 'consumer.mts'),
        "import { x } from '../../design-tokens/src/snapshot.ts';\n",
      );
      writeFileSync(
        joinPath(pkgDir, 'consumer.cjs'),
        "const x = require('../../design-tokens/src/snapshot.ts');\n",
      );
      const hits = findRuntimeImportsOfDesignTokens(tmpRoot);
      expect(hits).toContain('packages/foo/src/consumer.mts');
      expect(hits).toContain('packages/foo/src/consumer.cjs');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自证伪：require.resolve 是运行期加载入口，必须被命中（review P2 补洞）', () => {
    const relCases: Array<[string, string]> = [
      [
        'readFileSync(require.resolve(相对路径))',
        "readFileSync(require.resolve('../../design-tokens/src/semantic/color.json'), 'utf8')",
      ],
      [
        '裸 require.resolve(相对路径)',
        "const p = require.resolve('../../design-tokens/src/snapshot.ts');",
      ],
      [
        'module.require.resolve(相对路径)',
        "const p = module.require.resolve('../../design-tokens/src/snapshot.ts');",
      ],
    ];
    for (const [name, source] of relCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const idCases: Array<[string, string]> = [
      [
        'readFileSync(require.resolve(包 id))',
        "readFileSync(require.resolve('@cindy/design-tokens/semantic/color.json'), 'utf8')",
      ],
      [
        '裸 require.resolve(包 id)',
        "const p = require.resolve('@cindy/design-tokens');",
      ],
    ];
    for (const [name, source] of idCases) {
      expect(containsRuntimeImportOfDesignTokens(source), name).toBe(true);
    }
  });

  it('自证伪：说明符前带注释的合法导入必须被命中（review P2 补洞）', () => {
    const relativeCases: Array<[string, string]> = [
      [
        '动态 import 带注释（相对路径）',
        "const l = await import(/* webpackChunkName: 'tokens' */ '../../design-tokens/src/snapshot.ts');",
      ],
      [
        'require 带注释（相对路径）',
        "const x = require(/* chunk */ '../../design-tokens/src/snapshot.ts');",
      ],
      [
        '副作用 import 关键字后带注释（相对路径）',
        "import /* c */ '../../design-tokens/src/generate.ts';",
      ],
    ];
    for (const [name, source] of relativeCases) {
      expect(
        relativeSpecifierHitsDesignTokens(source, 'packages/foo/src/a.ts'),
        name,
      ).toBe(true);
    }
    const idCases: Array<[string, string]> = [
      [
        '包 id 动态 import 带注释',
        "const l = await import(/* x */ '@cindy/design-tokens');",
      ],
      [
        '包 id 静态 import 带注释',
        "import { x } /* load tokens */ from '@cindy/design-tokens';",
      ],
      [
        '包 id require 带注释',
        "const x = require(/* tokens */ '@cindy/design-tokens');",
      ],
    ];
    for (const [name, source] of idCases) {
      expect(containsRuntimeImportOfDesignTokens(source), name).toBe(true);
    }
  });
});
