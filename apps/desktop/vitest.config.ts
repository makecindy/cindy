import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { desktopClientBuildEnv } from '../../scripts/shared/client-endpoint-build-env.mjs';
import VitestFlakyReporter from '../../scripts/shared/vitest-flaky-reporter.mjs';
import { resolveLocalVitestMaxWorkers } from '../../scripts/shared/vitest-local-workers.mjs';
import { parseVitestCliExclude } from './src/test/vitest/cliExclude';
import FileTimingReporter, { FILE_TIMINGS_ENV } from './src/test/vitest/fileTimingReporter';
import { createTimingSequencer } from './src/test/vitest/timingSequencer';
import { discoverPerformanceNodeTests } from '../../scripts/performance-tests.mjs';

const clientBuildEnv = desktopClientBuildEnv({ allowEnvOverride: false });
const cliTestExclude = parseVitestCliExclude(process.argv.slice(2));
const localMaxWorkers = resolveLocalVitestMaxWorkers();
// node:test suites have their own required CI entry; retain Vitest tool tests.
const performanceNodeTests = discoverPerformanceNodeTests(path.resolve(__dirname, '../..'))
  .filter(file => file.startsWith('apps/desktop/'))
  .map(file => file.slice('apps/desktop/'.length));
// CI 设置 XDT_VITEST_FILE_TIMINGS 时额外写出每个测试文件的耗时，供之后按耗时分片。
// 一旦显式配置 reporters,Vitest 不再自动追加 github-actions,所以这里照原样补回；
// 同时并入 VitestFlakyReporter（仅在有用例重试后通过时输出 [flaky-retried] 行，无重试时零输出），
// 避免根 test-workspaces runner 传 CLI --reporter 覆盖此处的 FileTimingReporter。
// 未设置时不写 reporters,本地与其余入口保持 Vitest 默认输出。
const fileTimingReporters = process.env[FILE_TIMINGS_ENV]
  ? [
    'default' as const,
    ...(process.env.GITHUB_ACTIONS === 'true' ? ['github-actions' as const] : []),
    new FileTimingReporter(),
    new VitestFlakyReporter(),
  ]
  : undefined;
const desktopTestInclude = [
  'src/main/__tests__/**/*.test.ts',
  'src/main/**/__tests__/**/*.test.ts',
  // Renderer tests may live in a feature test directory or beside the
  // production module (for example src/renderer/lib/*.test.ts). Keep the
  // pattern broad so a new test cannot silently fall outside the unit gate.
  'src/renderer/**/*.test.ts',
  // renderer 组件测试(React,tsx):按文件头 `// @vitest-environment jsdom`
  // 切 DOM 环境；根目录和嵌套目录都由上面的模式覆盖。
  'src/renderer/**/*.test.tsx',
  'src/preload/__tests__/**/*.test.ts',
  // shared 是 main/renderer 共用的纯函数层;此前漏配导致 src/shared/__tests__
  // 下的测试(如 workingDir.test.ts)从未跑过。
  'src/shared/__tests__/**/*.test.ts',
  // Packaging/release runners are plain ESM and belong in the standard
  // Desktop unit-test gate without launching Electron.
  'scripts/**/*.test.mjs',
];
const gitIntegrationTestInclude = [
  'src/main/**/*.git-integration.test.ts',
];
const gitSmokeTestInclude = ['src/main/git-review/__tests__/gitReviewSmoke.test.ts'];

export default defineConfig({
  define: {
    // 业务端点烘焙 define 已随端点清单重构退役;测试固定值统一走
    // src/test/vitest/clientEndpointsFixture.ts,不再从生产配置取"真值"。
    'import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL': JSON.stringify(
      clientBuildEnv.VITE_ENDPOINT_MANIFEST_BASE_URL,
    ),
    'import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL': JSON.stringify(
      clientBuildEnv.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL,
    ),
  },
  plugins: [
    {
      // 仓库根 scripts/*.mjs 带 shebang(#!/usr/bin/env node)。vite-node 内联
      // 执行这类 root 外模块时不剥 hashbang,包进函数体后成非法 token,
      // ensureDepsElectronBinary.test.ts 在本地(Windows + Node 25 实测)整文件
      // SyntaxError;CI(ubuntu + Node 22)不复现。统一在 transform 前把首行
      // shebang 置空(保留换行,行号不漂移,无需 sourcemap)。
      name: 'strip-hashbang',
      enforce: 'pre' as const,
      transform(code: string) {
        if (code.startsWith('#!')) return { code: code.replace(/^#![^\n]*/, ''), map: null };
        return null;
      },
    },
  ],
  resolve: {
    alias: {
      // Browser-only built-in module: mirror its host importmap for hook tests.
      '@cindy/ext-apps/react': path.resolve(__dirname, 'src/main/mcp-apps/viewStateSdkReact.js'),
      '@cindy/ext-apps': path.resolve(__dirname, 'src/main/mcp-apps/viewStateSdk.js'),
      // Mirror the renderer alias from tsconfig.json so any test that reaches
      // into renderer code can resolve '@/...' the same way the build does.
      '@': path.resolve(__dirname, 'src/renderer'),
      electron: path.resolve(__dirname, 'src/test/vitest/electron-stub.ts'),
      // original-fs is provided by Electron at runtime. Unit tests run in Node,
      // where the standard fs module has the same physical-filesystem semantics.
      'original-fs': 'node:fs',
    },
  },
  test: {
    globals: true,
    ...(localMaxWorkers !== undefined ? { maxWorkers: localMaxWorkers } : {}),
    ...(fileTimingReporters ? { reporters: fileTimingReporters } : {}),
    // CI 的 --shard 按已提交的逐文件耗时切分，片内顺序不变；不分片时完全不受影响。
    sequence: {
      sequencer: createTimingSequencer(path.resolve(__dirname, 'src/test/vitest/fileTimings.json')),
    },
    setupFiles: [
      './src/test/vitest/user-data-dir-setup.ts',
      './src/test/vitest/jsdom-teardown-setup.ts',
    ],
    // Main-process tests do real IO (loopback HTTP servers, git subprocesses,
    // heavy module imports through the vite-node transform). On Windows those
    // are markedly slower and, under the full desktop suite's worker-pool
    // contention, light tests and their filesystem hooks intermittently blow
    // past vitest's defaults and time out non-deterministically (a different
    // test each run). Give Windows a wider 60s default for both so those pass
    // reliably; keep the standard defaults on Linux/macOS so genuine hangs
    // still surface promptly. Tests that need even more (multi-step real-git
    // orchestration) still set their own higher per-file timeout, which
    // overrides this.
    testTimeout: process.platform === 'win32' ? 60_000 : 5_000,
    hookTimeout: process.platform === 'win32' ? 60_000 : 10_000,
    // Node 25 默认开启 webstorage,globalThis.localStorage 变成一个未配
    // --localstorage-file 时方法全缺的残缺对象:node 环境下骗过
    // `typeof localStorage !== 'undefined'` 探测,jsdom 环境下又因 key 已存在
    // 顶掉 jsdom 注入的可用实现(vitest 填充全局时跳过已存在的 key)。统一在
    // worker 里关掉该全局(flag 自 Node 22 起有效),恢复两种环境的原语义。
    // 配置放这里(而非 test 脚本注 NODE_OPTIONS)是因为根 test-workspaces runner
    // 走 `exec vitest run` 直调、不经 package.json 脚本,只有 config 层对所有
    // 入口一致生效。
    //
    // 只给 forks 池配这个 execArgv,threads 池一律不配:给 worker thread 传自定义
    // execArgv 会让 isolate 销毁时段错误(实测数据见 scripts/shared/node-webstorage.mjs),
    // 所以哪怕有人手动 `--pool=threads` 也不该拿到这份配置。需要这个 flag 的 Node 上,
    // 根 manifest 会用同一个 nodeWebstorageEnabled() 判据把 unit tier 留在 forks,
    // 两者不会同时生效;不需要 flag 的 Node(本机与 CI 的 22)上压根没有 webstorage 全局。
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
    },
    // Main-process code is pure Node — no DOM needed. Renderer tests (if/when
    // added) should switch to 'jsdom' via per-file `// @vitest-environment`.
    environment: 'node',
    // Keep include arrays project-local: Vitest merges array options inherited
    // through extends:true, so a root include would make the resource project
    // collect standard tests too. The two projects remain mutually exclusive.
    projects: [
      {
        extends: true,
        test: {
          name: 'standard',
          include: desktopTestInclude,
          exclude: [...gitIntegrationTestInclude, ...gitSmokeTestInclude, ...cliTestExclude, ...performanceNodeTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'git-smoke',
          include: gitSmokeTestInclude,
          exclude: cliTestExclude,
          // Vitest 3 runs single-worker specs after draining the parallel specs
          // in the same pool. Keep the representative real Git smoke in unit,
          // without competing with the shard's filesystem-heavy tests. Unlike
          // groupOrder, this preserves sharding across the full file set.
          poolOptions: {
            forks: { singleFork: true },
            threads: { singleThread: true },
          },
        },
      },
      {
        extends: true,
        test: {
          name: 'git-integration',
          include: gitIntegrationTestInclude,
          exclude: cliTestExclude,
        },
      },
    ],
  },
});
