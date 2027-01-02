import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('every path server.mjs answers itself is classified for a desktop hold', () => {
  const source = fs.readFileSync(new URL('../../apps/host/src/server.mjs', import.meta.url), 'utf8');
  const found = new Set();
  for (const m of source.matchAll(/url\.pathname\s*===\s*(?:'([^']*)'|([A-Z][A-Z0-9_]+))/g)) found.add(m[1] ?? m[2]);
  for (const m of source.matchAll(/url\.pathname\.(startsWith|endsWith)\(\s*(?:'([^']*)'|([A-Z][A-Z0-9_]+))\s*\)/g)) {
    found.add(`${m[1]}:${m[2] ?? m[3]}`);
  }
  for (const m of source.matchAll(/\[\s*('[^']*'(?:\s*,\s*'[^']*')*)\s*(?:,\s*)?\]\.includes\(url\.pathname\)/g)) {
    for (const literal of m[1].matchAll(/'([^']*)'/g)) found.add(literal[1]);
  }
  const classified = {
    'startsWith:/api/': 'service',
    '/api/ghosts/confirm/resolve': 'service: the original document may answer a pending prompt during desktop hold, never during owner drain',
    '/api/ghosts/install-consent/resolve': 'service: desktop hold allows only decline or cancellation, owner drain refuses both',
    'startsWith:/api/auth/': 'service',
    'startsWith:/api/auth/accounts/': 'service: attaches the authenticated main-window signal for account routes handled by service',
    'startsWith:/api/auth/accounts/add/': 'service: captures and re-checks loginEpoch before forwarding add-account actions to service',
    'endsWith:/captcha-url': 'none: excludes the static add-account captcha-url route from the loginEpoch pre-check, not an additional route',
    'startsWith:/api/relaunch/': 'service',
    '/api/auth/enter-local': 'refused: the local transition holds a profile write admission lease and re-checks it before every profile read and write',
    '/api/auth/exit-local': 'refused: same local transition admission as /api/auth/enter-local',
    '/api/auth/logout': 'exception: sign-out updates the shared account vault under its cross-process lock',
    '/api/sessions/create': 'refused: SSH creation checks write admission before committing; otherwise uses the service creation gate',
    '/api/local-db/ensure-ready': 'refused: guest adoption re-checks host adoption write admission (assertHostAdoptionWritable) before every profile read and write, including desktop hold and owner generation changes',
    '/api/input/enqueue': 'refused: the queue checks write admission before accepting input, including SSH input',
    '/api/im/regional-handover': 'refused: handover mutations and preflight check profile write admission and hold generation (imRegionalHandover); query returns committed receipts while delivery remains current',
    '/logout': 'exception: same sign-out as /api/auth/logout',
    'startsWith:HOST_IPC_PATH_PREFIX': 'delegated: IPC write admission refuses remote-viewer:host-relay and ghosts:live-screen-view:resolve during hold',
    NATIVE_SKILL_UNINSTALL_PATH: 'exception: only an already-executing native uninstall may settle through an owner drain or hold handoff (other phases 409; skillhub-ipc-route settlement exception)',
    MODEL_DOCUMENT_CONTROL: 'none: updates only the connected model picker document registry in memory and cancels retired reads',
    '/chat': 'refused: a new task at the entry check before it is created; input to an existing task by the queue',
    '/control/remote': 'refused for enable and Agent-Net on/off; exception for disable and revoke; status reads',
    '/control/telegram': 'refused: every action, list included, refuses with the hold reason (telegram.ts control → assertCurrent → assertWritable)',
    '/control/feishu': 'refused: every action, list included, refuses with the hold reason (feishu.ts control → assertCurrent → assertWritable)',
    '/control/discord': 'refused: every action, list included, refuses with the hold reason (discord.ts control → assertCurrent → assertWritable)',
    'startsWith:/control/im-client/': 'none: classifies the caller of the six exact routes, not an additional route',
    '/control/im-client/telegram': 'refused: same transport gate as /control/telegram, with an additional owner-generation check',
    '/control/im-client/feishu': 'refused: same transport gate as /control/feishu, with an additional owner-generation check',
    '/control/im-client/discord': 'refused: same transport gate as /control/discord, with an additional owner-generation check',
    '/control/maintenance-restart': 'refused: maintenance control requires writable control for the pinned instance and verified receipt',
    '/control/stop': 'exception: stopping finishes accepted work (queue drain, usage, error rows)',
    '/control/attachment': 'none', HOST_IPC_MANIFEST_PATH: 'none', '/control/platform': 'none',
    '/web/pair': 'none', '/web/session': 'none', '/events': 'none', '/health': 'none', '/me': 'none',
    '/plugins': 'none', '/sessions': 'none', 'startsWith:/sessions/': 'none', 'endsWith:/messages': 'none',
    '/connect': 'none', '/connect.js': 'none', '/': 'none', '/boot.js': 'none', '/shim.js': 'none', 'startsWith:/assets/': 'none',
  };
  assert.deepEqual([...found].filter(path => !(path in classified)).sort(), [], 'paths server.mjs answers that are not classified');
  assert.deepEqual(Object.keys(classified).filter(path => !found.has(path)).sort(), [], 'classified paths server.mjs no longer answers');
});

const readMain = () => fs.readFileSync(new URL('../../apps/host/src/main.ts', import.meta.url), 'utf8');

function assertMemoryMcpQueueBinding(main) {
  assert.ok(/const profileServices = bindHostProfileServices\(\{\s*profileHoldReason: inputQueue\.profileHoldReason,\s*profileHoldGeneration: inputQueue\.profileHoldGeneration,/.test(main), 'profile queue binding');
  assert.ok(/hostTools = profileServices\.tools\(/.test(main), 'host tools');
  assert.ok(/const memory = profileServices\.memory\(/.test(main), 'memory services');
  assert.ok(/makerMemory = memory\.manager;/.test(main), 'installed memory manager');
  assert.match(main, /const mcpProviders = await pluginGateway\.prepareMcpProviders\(\[\s*\.\.\.hostTools\.providers,\s*\.\.\.memory\.providers\(/,
    'prepare installed memory MCP from the profile-bound provider');
  const graph = main.match(/agentGraph = createHostAgentGraph\(\{([\s\S]*?)\n    \}\);/)?.[1] ?? '';
  assert.match(graph, /^\s*mcpProviders: mcpProviders,/m, 'install the same memory MCP providers in the live graph');
}

test('main binds all four profile writers and the installed memory MCP provider to the live queue', () => {
  const main = readMain();
  assertMemoryMcpQueueBinding(main);
  assert.ok(/updateProjectInfo: profileServices\.project\(/.test(main), 'project update');
  assert.ok(/const runtimePluginSettings = profileServices\.plugins\(/.test(main), 'task plugin settings');
  assert.ok(!/\bcreateHost(?:ToolService|MemoryManager|MemoryMcpProviders|ProjectInfoUpdate|RuntimePluginSettings)\s*\(/.test(main),
    'main must obtain profile writers from the bound services');
  const uninstall = main.match(/onUninstallSourceState:\s*async \(fromPart, context\) => \{([\s\S]*?)\n    \},/)?.[1] ?? '';
  assert.match(uninstall, /current\?\.manager !== ownerPluginManager/, 'uninstall must use the original plugin manager');
  assert.match(uninstall, /return current\.cleanupUninstalledSource\(fromPart, context\)/,
    'uninstall must pass the scoped cleanup result back to journal recovery');
});

test('rejects an intervening memory provider or installing a different list in the agent graph', () => {
  const main = readMain();
  const interruptedOrder = main.replace(/(\.\.\.hostTools\.providers,\s*)(\.\.\.memory\.providers\()/, '$1...other.providers, $2');
  const disconnectedGraph = main.replace('mcpProviders: mcpProviders,', 'mcpProviders: [],');
  assert.notEqual(interruptedOrder, main, 'intervening-provider mutation applied');
  assert.notEqual(disconnectedGraph, main, 'graph-wiring mutation applied');
  assert.throws(() => assertMemoryMcpQueueBinding(interruptedOrder), /prepare installed memory MCP/);
  assert.throws(() => assertMemoryMcpQueueBinding(disconnectedGraph), /install the same memory MCP/);
});
