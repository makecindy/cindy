import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnosticScenarios } from '../../../../packages/maker-core/scripts/performance/cde-scenarios.mjs';

export const root = fileURLToPath(new URL('../../../../', import.meta.url));
export const evidenceRoot = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const desktop = 'apps/desktop/scripts/performance-benchmark/';
const core = 'packages/maker-core/scripts/performance/';
const scene = (id, family, ids, scope, details) => ({
  id,
  family,
  metrics: ids.split(' '),
  required: !['native-reconstruction', 'ssh-recovery'].includes(id),
  scope,
  ...details,
});
const runner = (script, args, receipts = ['report.json'], dependencies = []) => ({
  script,
  args,
  receipts,
  dependencies,
});
const unavailable = (reason) => ({ reason, dependencies: [] });
const packaged = {
  packaged: true,
  dependencies: ['win32', 'package-identity', 'candidate-build', 'package-driver', 'test-profile'],
};
function accountTurn(engine, outcome) {
  return {engine, outcome, collector:'account-turn', account:'Cindy SSO', action:outcome==='cancel'?'send-then-stop-after-first-paragraph':'send-and-await-terminal',
    required:['authenticated candidate','visible challenge response','same-engine terminal',
      ...(engine==='pi'?['matching native provider and stop receipt']:['selected Cindy account model option','matching native assistant transcript']),
      'complete task trace']};
}
const trio = (template) => [1, 2, 3].map((n) => template.replace('#', n));
// Positional arguments follow each existing specialist's own CLI.
const positional = (script, args, receipts, dependencies = []) => ({
  ...runner(script, args, receipts, dependencies), positional: true,
});
export const scenes = [
  scene('stdio-formal-list', 'S1', 'A3 D1 D2', 'controlled stdio process creation to matched tools/list',
    positional(core + 'cde-mcp.mjs', ['@out','stdio-formal'], trio('run-#/sample.json'), ['tsx'])),
  scene('tool-result-restore', 'S3', 'D5', 'Pi persisted tool result restored to fixed loopback next-turn input',
    positional(core + 'cde-d5.mjs', ['--functional-sample','@sdk','@out','65536'], ['sample.json'], ['sdk'])),
  scene('plugin-discovery', 'S1', 'A2', 'isolated plugin discovery to callable fixture',
    positional(desktop + 'capture-a2.mjs', ['@out', '@browser'], ['ready.json'], ['browser','tsx'])),
  scene('provider-readiness', 'S1', 'A4', 'three engine directory requests over loopback',
    { providerReadiness: true, dependencies: ['win32'] }),
  scene('mcp-cold-list', 'S1', 'A3 D2', 'Pi fixed loopback MCP initialization and listing',
    runner(core + 'mcp-cold-parallel.ts', ['--wait-ms','20','--calls','4','--runs','3'], ['summary.json'])),
  scene('renderer-final-layout', 'S2', 'B3', 'product renderer under synthetic host, stable row lifecycle',
    positional(desktop + 'run-final-layout-smoke.mjs', ['@browser','@out','--lifecycle'], ['stable-row.json'], ['browser','tsx'])),
  scene('sdk-summary-http', 'S3', 'E2', 'Pi SDK fixed loopback summary transport',
    positional(core + 'summary-http-cycle.mjs', ['@sdk','@out'], ['report.json'], ['sdk'])),
  scene('role-cpu', 'S5', 'H1 H2 H3 H4', 'isolated Electron blank renderer, native role census',
    positional(desktop + 'run-resource-role-fixture.mjs', ['@out'], ['report.json'], ['win32','electron'])),
  scene('process-probe-cpu', 'S5', 'H2', 'process sampler owned child, same identity intervals',
    positional(core + 'resource-process-smoke.mjs', ['@out'], ['report.json'], ['win32'])),
  scene('responses-body', 'S4', 'H7', 'production Responses bridge, loopback HTTP and OTel receipts',
    positional(desktop + 'responses-body-timing-fixture.mjs', ['@out'], ['stream.json','buffered.json','error-body.json','error-empty.json'], ['tsx'])),
  scene('package-startup', 'S1', 'A1', 'packaged cold launch to editable input', packaged),
  scene('package-startup-prepared', 'S1', 'A1', 'process cold on same-run verified local startup profile',
    { ...packaged, prepared: true }),
  ...['codex','pi','claude-code'].flatMap(engine => ['success','failure','cancel'].map(outcome =>
    scene('terminal-' + engine + '-' + outcome, 'S2', 'B3', 'isolated fixed provider terminal interval',
      { ...packaged, terminalEngine: engine, outcome, ...(outcome!=='failure'?{accountVariant:accountTurn(engine,outcome)}:{controlledFault:true}) }))),
  scene(
    'package-reply',
    'S2',
    'B1 B2 B3 B4 G2 H3 H4',
    'foreground fixed local response, DOM and presentation separately',
      { ...packaged, accountVariant: { ...accountTurn('pi','success'), resources: true } },
  ),
  ...['pi','claude-code'].map(engine => scene(engine === 'pi' ? 'package-reply-pi' : 'package-reply-claude', 'S2', 'B1',
    'foreground fixed local reply via '+engine,{...packaged,replyEngine:engine,accountVariant:accountTurn(engine,'success')})),
  scene(
    'package-history',
    'S4',
    'F2',
    'packaged long-history route to first visible row',
      {...packaged,navigationModes:['history','buddy-open','update','history-cycles']},
  ),
  scene(
    'dev-startup',
    'S1',
    'A1 A2 A3',
    'isolated Windows dev/mock fresh launch',
    runner(
      desktop + 'full-desktop-startup.mjs',
      ['--profile', 'fresh', '--sandbox', '@sandbox', '--hardware-id', '@hardware'],
      ['report.json'],
      ['win32', 'evidence-root'],
    ),
  ),
  ...[
    ['cadence', '--cadence'],
    ['codex-success', '--codex-success-only'],
  ].map(([id, mode]) =>
    scene(
      'dev-reply-' + id,
      'S2',
      'B1 B2 B3 B4 G2',
      'isolated dev/mock fixed loopback; observed DOM, physical display unknown',
      { replyMode: mode, dependencies: ['win32', 'evidence-root'] },
    ),
  ),
  scene(
    'dev-history',
    'S4',
    'F2',
    'new hidden dev/mock Desktop, 1800 synthetic rows, viewport DOM',
    runner(
      desktop + 'suite-dev-history.mjs',
      ['@hardware'],
      ['history/index.json'],
      ['win32', 'evidence-root', 'tsx'],
    ),
  ),
  scene(
    'dev-lazy',
    'S1',
    'A2 A3 A4',
    'independent new dev/mock Desktop, local plugin, MCP bridge and loopback directory',
    { lazy: true, dependencies: ['win32', 'evidence-root', 'tsx'] },
  ),
  scene(
    'long-scroll',
    'S2',
    'G1 H3 H4',
    'Chromium fixture, rAF',
    runner(
      desktop + 'run.mjs',
      ['--scenario', 'long-scroll', '--hardware-id', '@hardware'],
      trio('long-scroll-#/summary.json'),
      ['browser'],
    ),
  ),
  scene(
    'markdown',
    'S2',
    'G3',
    'Chromium fixture, Markdown DOM',
    runner(
      desktop + 'run-markdown.mjs',
      ['--hardware-id', '@hardware'],
      ['index.json'],
      ['browser'],
    ),
  ),
  ...['keyboard', 'composition'].map((mode) =>
    scene(
      'input-' + mode,
      'S2',
      'G4',
      'Chromium fixture ' + mode,
      runner(
        desktop + 'run-composer-input.mjs',
        ['--input', mode, '--hardware-id', '@hardware'],
        trio('sample#/report.json'),
        ['browser'],
      ),
    ),
  ),
  scene(
    'sqlite-page',
    'S4',
    'F2',
    'isolated SQLite reader, 1800 rows',
    runner(desktop + 'storage-history.ts', [
      '--rows',
      '1800',
      '--body-bytes',
      '512',
      '--runs',
      '3',
    ]),
  ),
  scene(
    'sqlite-write',
    'S4',
    'F1 F4',
    'isolated SQLite append and storage growth',
    runner(
      desktop + 'storage-write.ts',
      ['--entries', '1000', '--body-bytes', '512', '--runs', '3'],
      trio('run-#/report.json'),
    ),
  ),
  scene(
    'logical-io',
    'S4',
    'H6',
    'isolated SQLite process, physical I/O unmeasured',
    runner(
      desktop + 'storage-disk-io.mjs',
      ['--entries', '1000', '--body-bytes', '512', '--runs', '1', '--wpr', 'off'],
      ['report.json'],
      ['win32'],
    ),
  ),
  scene(
    'output-memory',
    'S4',
    'H5',
    'offscreen Electron fixed 1 MiB output',
    runner(
      desktop + 'tool-output-memory.mjs',
      ['--hardware-id', '@hardware', '--sizes', '1048576', '--runs', '3'],
      trio('h5-1048576-#/report.json'),
    ),
  ),
  scene(
    'soak-30m',
    'S5',
    'H2 H3 H4 I1 I2',
    'offscreen Electron repeated fixed UI, independent 30 min',
    runner(
      desktop + 'resource-soak.mjs',
      ['--duration-seconds', '1800'],
      ['report.json'],
      ['win32', 'verify-soak'],
    ),
  ),
  scene('idle-login', 'S5', 'H1', 'retained owned CN login page; 300 seconds, no navigation', {
    loginIdle: true,
    candidateVariant:{collector:'login-idle',scope:'fresh selected candidate, visible signed-out login page, five minutes',
      required:['owned candidate process','continuous visible login view','zero input','stable process CPU counters']},
    dependencies: ['win32', 'evidence-root', 'login-owner'],
  }),
  scene(
    'idle-fixture',
    'S5',
    'H1 H3',
    'offscreen Electron blank and companion idle windows',
    runner(
      desktop + 'idle-run.mjs',
      ['--runs', '3', '--hardware-id', '@hardware'],
      trio('idle-#/report.json'),
      ['win32'],
    ),
  ),
  scene(
    'short-cycles',
    'S5',
    'H2 H3 H4 I1 I2',
    'offscreen repeated route, short independent profiles',
    runner(
      desktop + 'resource-stability.mjs',
      ['--runs', '3', '--hardware-id', '@hardware'],
      trio('stability-#/report.json'),
      ['win32'],
    ),
  ),
  ...['desktop', 'pi', 'claude', 'codex'].map((engine) =>
    scene(
      engine + '-clone-read',
      'S6',
      'F3',
      'synthetic ' + engine + ' 1000-row fork/clone to first read',
      runner(
        (engine === 'desktop' ? desktop : core) +
          'fork-clone-' +
          engine +
          (engine === 'codex' ? '.mjs' : '.ts'),
        [
          '--rows',
          '1000',
          '--body-bytes',
          '512',
          '--runs',
          '3',
          ...(engine === 'pi' ? ['--tail-drop', '0'] : []),
        ],
        trio('run-#/report.json'),
        ['win32'],
      ),
    ),
  ),
  scene(
    'ssh-recovery',
    'S6',
    'I3',
    'controlled SSH interruption',
    {sshRecovery:true, dependencies:['ssh-window']},
  ),
  scene(
    'native-reconstruction',
    'S3',
    'E3',
    'native compaction reconstruction',
    {...unavailable('Requires account UI and a candidate with verified native reconstruction endpoints'),
      reconstructionTask:{engine:'pi',task:'compaction',physicalScene:'native-compaction'}},
  ),
  ...diagnosticScenarios(root, 'SDK', 'OUT').map((f) =>
    scene(
      f.id,
      f.metrics.some((id) => /^D[1-4]$|^H/.test(id)) ? 'S4' : 'S3',
      f.metrics.filter((id) => id !== 'E3').join(' '),
      f.scope,
      ['upstream-byte-boundaries', 'tool-identity-contracts'].includes(f.id)
        ? {contractCheck:f.id,dependencies:['win32'],receipts:['report.json']}
        : {
            familyRunner: f.id,
            dependencies: ['evidence-root', ...(f.id.startsWith('sdk-') ? ['sdk'] : [])],
          },
    ),
  ),
  ...['pi', 'codex', 'claude'].flatMap((engine) => [
    scene(
      engine + '-growth',
      'S4',
      'F4',
      '50 fixed local turns, isolated ' + engine,
      runner(
        core + (engine === 'pi' ? 'pi-session-growth' : 'native-session-growth') + '.mjs',
        [...(engine === 'pi' ? ['--runs', '3'] : ['--engine', engine]), '--turns', '50'],
        engine === 'pi' ? trio('run-#/report.json') : ['report.json'],
        ['win32'],
      ),
    ),
    scene(
      engine + '-fork',
      'S6',
      'F3',
      'isolated ' + engine + ' fork to first fixed reply',
      runner(core + 's6-fork-first-turn.mjs', ['--engine', engine], ['report.json'], ['win32']),
    ),
    ...['normal', 'failure'].map((mode) =>
      scene(
        engine + '-concurrency-' + mode,
        'S5',
        'H2 H3 H7 I2 I4',
        'isolated ' + engine + ' dual session ' + mode,
        runner(
          core + 'engine-resource-concurrency.mjs',
          [
            '--engine',
            engine,
            '--sessions',
            '2',
            ...(mode === 'failure' ? ['--fault-session', '1'] : []),
          ],
          ['report.json'],
          ['win32'],
        ),
      ),
    ),
    ...(engine === 'pi'
      ? []
      : [
          scene(
            engine + '-native-stdio',
            'S4',
            'D1 D2',
            engine + ' native stdio, fixed local provider',
            { familyRunner: engine + '-native-stdio', dependencies: ['win32', 'evidence-root'] },
          ),
        ]),
  ]),
]
  .map((s) => {
    const dependencies = new Set(s.dependencies);
    if(s.id.includes('-concurrency-')) dependencies.add('ripgrep-binary');
    for (const engine of ['pi', 'codex', 'claude']) {
      if (
        s.id.startsWith(engine + '-') ||
        (engine === 'pi' && s.id.startsWith('native-compaction'))
      )
        dependencies.add(engine + '-binary');
    }
    if (s.replyMode)
      for (const engine of s.replyMode === '--cadence' ? ['pi', 'claude'] : ['codex'])
        dependencies.add(engine + '-binary');
    if (s.id.startsWith('package-')) dependencies.add('package-identity');
    if (s.script?.endsWith('.ts') || s.replyMode || s.familyRunner) dependencies.add('tsx');
    if (s.id.startsWith('sqlite-') || s.id === 'logical-io') dependencies.add('sqlite');
    if (
      s.id === 'soak-30m' ||
      s.id === 'short-cycles' ||
      s.id === 'output-memory' ||
      s.id === 'idle-fixture'
    )
      dependencies.add('electron');
    return {
      ...s,
      dependencies: [...dependencies],
      ...(s.id === 'soak-30m' ? { activeSeconds: 1800, recoverySeconds: 30 } : {}),
    };
  })
  .sort((a, b) => a.id.localeCompare(b.id));
