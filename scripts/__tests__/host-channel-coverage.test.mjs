import assert from 'node:assert/strict';
import { checkHostDeviceRegistrations, checkRegisteredOwners } from '../host-device-link-coverage.mjs';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { reconcileShards, shardPath, formatPath } from '../host-channel-shards.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { checkInvokeOwnership, connectedDeviceInvokes, deviceRouteFiles, invokeOwnership, localInvokeUses, preloadOwnershipMethods } from '../host-channel-ownership.mjs';

import {
  HOST_GHOST_MIRRORS_FILE, HOST_IPC_ENTRIES_PREFIX, OWNERSHIP_RULES, hostGhostMirrorChannels, SYNC_LOCAL_DOMAINS,
  checkCoverageInvariants, clientModeRegistrars, collectContractChannels, createConstResolver, createWindowApiScanner, classify, clientBehavior, embeddedOnlyRegistrars, isHostWork, isWindowClass,
  moduleGroup, owningFile, rankUsage, readContract, renderMarkdown, renderSummary, requireResolvedContract, scanIpcRegistrations, summarize,
  verifyDeviceInvokes, handleCoverageFiles, DEBT_BASELINE_REL_PATH, DOC_REL_PATH, checkDebtBaseline, debtRows, debtKey, isDebt, updateDebtBaseline,
} from '../host-channel-coverage.mjs';

const main = (file) => `apps/desktop/src/main/${file}`;

test('invoke ownership has a single rule per channel', () => {
  const keys = invokeOwnership.map(rule => rule.key);
  assert.deepEqual(keys, [...new Set(keys)]);
});

test('Host debt baseline includes Host work and mirrored sync channels by kind', () => {
  const rows = [
    { kind: 'invoke', channel: 'a:new', category: 'A', file: main('a.ts'), line: 3 },
    { kind: 'event', channel: 'same', category: 'S', sub: 'mirror', file: main('s.ts'), line: 4 },
    { kind: 'invoke', channel: 'same', category: 'B', file: main('b.ts'), line: 5 },
    { kind: 'invoke', channel: 'window', category: 'C', sub: 'window', file: main('w.ts'), line: 6 },
  ];
  assert.deepEqual(debtRows(rows).map(debtKey), ['event:same', 'invoke:a:new']);
  assert.equal(isDebt(rows[1]), true);
  assert.equal(isDebt(rows[3]), false);
  assert.deepEqual(checkDebtBaseline(rows, { channels: ['event:same', 'invoke:a:new', 'invoke:old'] }), { newRows: [], stale: ['invoke:old'] });
  assert.throws(() => checkDebtBaseline(rows, { channels: ['event:same'] }), /invoke:a:new/);
  assert.throws(() => checkDebtBaseline(rows, undefined), /基线文件/);
  assert.deepEqual(updateDebtBaseline(rows, { note: 'keep', channels: ['event:same', 'invoke:a:new', 'invoke:old'] }), {
    note: 'keep', channels: ['event:same', 'invoke:a:new'],
  });
});

test('renders code cells without splitting tables or changing literal characters', () => {
  const require = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
  const { marked } = require('marked');
  for (const [channel, expected] of [
    ['plain:channel', 'plain:channel'],
    ['pipe|alone', 'pipe&#124;alone'],
    [String.raw`slash\|pipe`, 'slash&#92;&#124;pipe'],
    [String.raw`two\\|pipe`, 'two&#92;&#92;&#124;pipe'],
    [String.raw`path\file`, 'path&#92;file'],
    ['tick`<&|', 'tick&#96;&lt;&amp;&#124;'],
    ['</code>\r\n|next', '&lt;/code&gt;&#13;&#10;&#124;next'],
  ]) {
    const summary = summarize({ registrations: [
      { channel, kind: 'invoke', file: main('test.ts'), line: 1, gui: [] },
    ], unresolved: [], contract: new Set() });
    const document = renderMarkdown(summary);
    const html = marked.parse(document.slice(document.indexOf('## 全部通道')));
    assert.ok(html.includes(`<td><code>${expected}</code></td>`), html);
    assert.equal((html.match(/<td(?:\s[^>]*)?>/g) ?? []).length, 6, 'one row with exactly six cells');
  }
});

test('one channel changing between two generations changes exactly its own doc line', () => {
  const at = (channel, file, gui = []) => ({ channel, kind: 'invoke', file: main(file), line: 1, gui });
  const base = [
    at('maker:schedule:list', 'maker-ipc/register.ts'),
    at('zeta:read', 'zeta.ts'),
    at('clipboard:copy-text', 'bootstrap-electron.ts'),
    at('alpha:read', 'other/alpha.ts'),
    at('maker:schedule:export', 'maker-ipc/register.ts'),
  ];
  const render = (registrations, contract = new Set()) => renderMarkdown(summarize({ registrations, unresolved: [], contract }, null)).split('\n');
  const before = render(base);
  assert.ok(!before.some((line) => /源码提交|通道数|（巡检调用 \d/.test(line)), 'no totals or commit in the doc');
  const rows = before.filter((line) => line.startsWith('| `'));
  assert.deepEqual(rows.map((line) => line.split('`')[1]),
    ['alpha:read', 'clipboard:copy-text', 'maker:schedule:export', 'maker:schedule:list', 'zeta:read']);

  const changed = (after) => after.map((line, index) => [index, line]).filter(([index, line]) => line !== before[index]);
  for (const after of [
    render(base.map((r) => (r.channel === 'maker:schedule:export' ? { ...r, gui: ['dialog'] } : r))),
    render(base, new Set(['invoke:zeta:read'])),
  ]) {
    assert.equal(after.length, before.length);
    const diff = changed(after);
    assert.equal(diff.length, 1, JSON.stringify(diff));
    assert.ok(rows.some((line) => line.split('`')[1] === diff[0][1].split('`')[1]));
  }
  const added = render([...base, at('maker:schedule:pause', 'maker-ipc/register.ts')]);
  const index = added.findIndex((line) => line.includes('`maker:schedule:pause`'));
  assert.deepEqual([...added.slice(0, index), ...added.slice(index + 1)], before);
});
const contract = new Set(['invoke:local-db:sessions:list']);
const owner = (registration, within = contract) => {
  const { category, sub } = classify(registration, within);
  return sub ? `${category}:${sub}` : category;
};

test('classifies contract and client-mode channels before ownership', () => {
  assert.equal(owner({ channel: 'local-db:sessions:list', file: main('localDb/ipc/sessions.ts') }), 'contract');
  assert.equal(owner({ channel: 'host-client:retry', file: main('bootstrap-electron.ts'), enclosing: 'installHostClientMode' }), 'client');
});

test('completed auth initialization is two-phase and adds no pending Host work', () => {
  const file = main('bootstrap-electron.ts');
  const registrations = ['auth:initialize', 'companion-import'].map(channel => ({
    channel, kind: 'invoke', file, line: 1, gui: ['dialog'],
  }));
  const summary = summarize({ registrations, unresolved: [], contract: new Set() });
  const auth = summary.rows.find(row => row.channel === 'auth:initialize');
  assert.equal(auth.category, 'C');
  assert.equal(auth.sub, 'two-phase-connected');
  assert.equal(isHostWork(auth), false);
  assert.equal(summary.hostWork.cTwoPhase, 1);
  assert.equal(summary.hostWork.total, 1);
});

test('native local mode transitions are two-phase while neighbouring account channels stay pending', () => {
  const file = main('bootstrap-electron.ts');
  const registrations = ['auth:enter-local', 'auth:exit-local', 'auth:enter-local-preview', 'auth:account-deletion:confirm']
    .map(channel => ({ channel, kind: 'invoke', file, line: 1 }));
  const summary = summarize({ registrations, unresolved: [], contract: new Set() });
  const category = channel => summary.rows.find(row => row.channel === channel);
  for (const channel of ['auth:enter-local', 'auth:exit-local']) {
    assert.equal(`${category(channel).category}:${category(channel).sub}`, 'C:two-phase-connected');
    assert.equal(isHostWork(category(channel)), false);
  }
  assert.equal(category('auth:enter-local-preview').category, 'A');
  assert.equal(category('auth:account-deletion:confirm').category, 'A');
  assert.equal(summary.hostWork.total, 2);
});

test('distinguishes same-name invoke, one-way event, and synchronous mirror registrations', () => {
  const workdir = { channel: 'ghosts:workdir-prefs', file: main('cindy-brain/index.ts') };
  const focused = { channel: 'ghosts:session-focused', file: main('cindy-brain/sessionFocusIpc.ts') };
  const list = { channel: 'ghosts:list', file: main('cindy-brain/index.ts') };
  const proxied = new Set(['invoke:ghosts:workdir-prefs', 'event:ghosts:session-focused', 'sync:ghosts:list']);
  assert.equal(owner({ ...workdir, kind: 'invoke' }, proxied), 'contract');
  assert.equal(owner({ ...workdir, kind: 'event', sync: true }, proxied), 'S:mirror');
  assert.equal(owner({ ...focused, kind: 'event' }, proxied), 'contract');
  assert.notEqual(owner({ ...focused, kind: 'invoke' }, proxied), 'contract');
  assert.equal(owner({ ...list, kind: 'event', sync: true }, proxied), 'contract');
  assert.notEqual(owner({ ...list, kind: 'event' }, proxied), 'contract');
});

test('B rules are final; A rules turn into two-phase C when the handler uses a window API', () => {
  assert.equal(owner({ channel: 'clipboard:copy-text', file: main('bootstrap-electron.ts'), gui: ['clipboard'] }), 'B');
  assert.equal(owner({ channel: 'worktree:open-multibox-ui', file: main('worktree/index.ts') }), 'B');
  assert.equal(owner({ channel: 'companion-import:open-grok-bot', file: main('bot-import/registration.ts') }), 'C:window');
  assert.equal(owner({ channel: 'ai-virtual-display:status', file: main('ai-virtual-display/index.ts') }), 'B');
  assert.equal(owner({ channel: 'anything', file: main('voice-input/index.ts') }), 'B');
  assert.equal(owner({ channel: 'ghost-page:pick-model', file: main('cindy-brain/x.ts'), perWebContents: true }), 'B');
  const plain = classify({ channel: 'maker:schedule:list', file: main('maker-ipc/register.ts'), gui: [] }, contract);
  assert.deepEqual([plain.category, plain.basis, plain.reason], ['A', 'rule', '自动化']);
  const both = classify({ channel: 'maker:schedule:export', file: main('maker-ipc/register.ts'), gui: ['dialog'] }, contract);
  assert.deepEqual([both.category, both.sub, both.basis], ['C', 'two-phase', 'dependency']);
  assert.match(both.reason, /自动化.*dialog/);
  assert.equal(owner({ channel: 'billing:get-balance', file: main('billing/index.ts'), gui: [] }), 'A');
  assert.equal(owner({ channel: 'odd:thing', file: main('odd.ts'), gui: ['shell'] }), 'C:two-phase');
});

test('the cached icon contract is served by the Host route once the partition owns it', () => {
  const channel = 'plugin-market:cached-server-icon';
  const row = classify({ channel, kind: 'invoke', file: main('plugin-market/registerIpc.ts') }, new Set(['invoke:' + channel]));
  assert.equal(row.category, 'contract');
});

test('Computer Use settings stay in the window; the agent browser belongs to the Host', () => {
  assert.equal(owner({ channel: 'maker:computer:status', file: main('maker-ipc/register.ts'), gui: [] }), 'B');
  const browser = classify({ channel: 'maker:browser:status', file: main('maker-ipc/register.ts'), gui: [] }, contract);
  assert.deepEqual([browser.category, browser.basis], ['A', 'rule']);
  assert.match(browser.reason, /Agent 浏览器/);
  assert.ok(isHostWork(browser));
});

test('C buckets: backend, window-local, two-phase and special design', () => {
  assert.equal(owner({ channel: 'terminal:create', file: main('maker-ipc/register.ts') }), 'C:backend');
  assert.equal(owner({ channel: 'maker:file-browser:read-file', file: main('file-browser/ipc.ts') }), 'C:backend');
  assert.equal(owner({ channel: 'read-file-for-attachment', file: main('bootstrap-electron.ts') }), 'C:window');
  assert.equal(owner({ channel: 'process-monitor:subscribe', file: main('process-monitor/ipc.ts'), gui: ['BrowserWindow.fromWebContents'] }), 'C:window');
  assert.equal(owner({ channel: 'projects-root:choose', file: main('bootstrap-electron.ts') }), 'C:two-phase');
  assert.equal(owner({ channel: 'worktree:reveal', file: main('worktree/index.ts') }), 'C:two-phase');
  assert.equal(owner({ channel: 'input-handoff:submit', file: main('maker-ipc/x.ts') }), 'C:special');
});

test('Desktop owns device-link channels during the transition and records the invoke boundary', () => {
  const file = main('device-link/ipc.ts');
  assert.equal(owner({ channel: 'device-link:list-devices', file }), 'B');
  assert.equal(owner({ channel: 'device-link:pick-plugin-package', file, gui: ['dialog'] }), 'B');
  assert.equal(owner({ channel: 'device-link-other:status', file }), 'A');
  const invoke = classify({ channel: 'device-link:invoke', file }, contract);
  assert.equal(invoke.category, 'B');
  assert.match(invoke.reason, /远控派发的安全边界待专项设计/);
});

test('cloud computer requests remain Host work pending owner authorization forwarding', () => {
  for (const action of ['entry', 'list', 'power', 'reconnect']) {
    const row = classify({ channel: `device-link:cloud-computer-${action}`, file: main('device-link/ipc.ts') }, contract);
    assert.equal(row.category, 'A', action);
    assert.ok(isHostWork(row), action);
    assert.match(row.reason, /401.*待 Host 代发/, action);
  }
});

test('local window and device settings keep their real owner', () => {
  for (const channel of ['analytics:settings-get', 'app-shortcuts:set-override', 'app-shortcuts:clear-override',
    'app-shortcuts:reset-all', 'maker:secondary-window:presentation-ready', 'maker:secondary-window:renderer-ready',
    'maker:secondary-window:claim-right-sidebar', 'maker:secondary-window:handoff-right-sidebar', 'get-device-id']) {
    assert.equal(owner({ channel, file: main('bootstrap-electron.ts') }), 'B', channel);
  }
  assert.equal(owner({ channel: 'process-monitor:unsubscribe', file: main('process-monitor/ipc.ts') }), 'C:window');
  assert.equal(owner({ channel: 'maker:settings:navigate', file: main('settingsNavigationIpc.ts') }), 'C:two-phase');
  assert.equal(owner({ channel: 'local-agent:connections', file: main('bootstrap-electron.ts') }), 'A');
  for (const channel of ['maker:chat:display-cache', 'appearance-settings:get', 'check-environment',
    'legacy-migration:get-state', 'local-themes:list', 'app:ready-for-bot', 'safe-storage-read', 'local-db:ensure-ready']) {
    assert.equal(owner({ channel, file: main('bootstrap-electron.ts') }), 'W', channel);
  }
  const resume = classify({ channel: 'setup-migration:reload-resume', kind: 'invoke', file: main('setup-migration/register.ts') }, contract);
  assert.deepEqual([resume.category, isWindowClass(resume), isHostWork(resume), isDebt(resume)], ['W', true, false, false]);
  for (const neighbor of ['setup-migration:preview', 'setup-migration:reload-resume-x']) {
    assert.equal(owner({ channel: neighbor, file: main('setup-migration/register.ts') }), 'A', neighbor);
  }
  const apply = classify({ channel: 'setup-migration:apply', kind: 'invoke', file: main('setup-migration/register.ts') }, contract);
  assert.deepEqual([apply.category, apply.sub, isWindowClass(apply), isHostWork(apply)], ['C', 'two-phase', true, false]);
  for (const channel of ['ghosts:take-pending-install', 'setup-migration:state']) {
    const row = classify({ channel, file: main('bootstrap-electron.ts') }, contract);
    assert.deepEqual([row.category, row.sub, isWindowClass(row), isHostWork(row)], ['C', 'two-phase', true, false], channel);
  }
  assert.equal(owner({ channel: 'maker:issues:snapshot-mine', file: main('maker-ipc/my-issues.ts') }), 'A');
});

test('completed companion, review and draft device invokes require a bound provider and the complete argument list', () => {
  const companion = ['caps', 'targets', 'hand-over', 'flush'].map(name => `maker:companion-cloud:${name}`);
  const draft = 'maker:composer-draft:get';
  const review = 'git-review:remote-op';
  const files = 'file-browser:remote-op';
  const live = 'maker:companion-live:read';
  const rows = [live, ...companion, draft, review, files].map(channel => {
    const registration = { channel, kind: 'invoke', file: main(channel === review ? 'git-review/device-op.ts' : channel === files ? 'file-browser/device-op.ts' : 'maker-ipc/register.ts') };
    const classification = classify(registration, contract);
    assert.equal(classification.sub, 'device-link', channel);
    assert.equal(isDebt(classification), false);
    assert.notEqual(owner({ ...registration, kind: 'event' }), 'C:device-link');
    return { ...registration, ...classification };
  });
  for (const neighbor of ['maker:companion-cloud:merge', 'maker:composer-draft:list', 'maker:composer-draft:mutate']) {
    assert.notEqual(owner({ channel: neighbor, file: main('maker-ipc/register.ts') }), 'C:device-link');
  }

  assert.notEqual(owner({ channel: review, file: main('maker-ipc/register.ts') }), 'C:device-link');
  assert.notEqual(owner({ channel: review + '-next', file: main('git-review/device-op.ts') }), 'C:device-link');
  assert.deepEqual(verifyDeviceInvokes(rows), []);
  for (const [file, before, after, affected] of [
    ['main.ts', 'entry: companionEntry, pending: interactions.pending', 'entry: companionEntry, pending: other', [live]],
    ['device-link.ts', 'companionLive?.sendGuard(peer, result)', 'undefined', [live]],
    ['assembly/companion-live.ts', 'scope.read(args[0])', 'scope.read(undefined)', [live]],
    ['agent/companionLiveCore.ts', 'inputQueue.drainHistories()', 'Promise.resolve()', [live]],
    ['main.ts', 'companionControl: {', 'removedControl: {', companion],
    ['device-link.ts', 'handler(undefined, ...args)', 'handler(undefined)', companion],
    ['agent/companion-runtime.ts', 'active.transfer(botId, target, options)', 'active.transfer(botId, target)', ['maker:companion-cloud:hand-over']],
    ['device-link.ts', 'dispatch.wireInboundDispatch(reviewTransport)', 'dispatch.wireInboundDispatch(historyQuery.transport)', [review]],
    ['device-link.ts', 'registry, transport: historyQuery.transport', 'registry: other, transport: historyQuery.transport', [review]],
    ['assembly/wiring/worktrees.ts', 'wireGitReviewSource(ports)', 'wireGitReviewSource(other)', [review]],
    ['assembly/device-git-review.ts', 'target.prepare()', 'unverified()', [review]],
    ['assembly/device-git-review.ts', 'registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, review.invoke)', 'registry.register(GIT_REVIEW_REMOTE_OP_CHANNEL, other)', [review]],
    ['agent/deviceReviewTransportCore.ts', 'entry.request.assertInvocation()', 'noop()', [review]],
    ['agent/deviceReviewTransportCore.ts', 'receipt.valid()', 'true', [review]],
    ['agent/deviceReviewTransportCore.ts', '{ isAuthorized, revokedPayload: denied }', 'guard', [review]],
    ['assembly/git-review-commands-stage5.ts', 'isGitReviewReadOp(args?.op)', 'true', [review]],
    ['device-link.ts', 'deviceFiles.transport(client)', 'client', [files]],
    ['device-link.ts', 'assertWritable: refuseWhileHeld', 'assertWritable() {}', [files]],
    ['device-link.ts', 'deviceFiles.dispose()', 'noop()', [files]],
    ['assembly/wiring/worktrees.ts', 'wireDeviceFileSource(ports)', 'wireDeviceFileSource(other)', [files]],
    ['assembly/device-file-browser.ts', 'registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, files.invoke)', 'registry.register(FILE_BROWSER_REMOTE_OP_CHANNEL, other)', [files]],
    ['assembly/device-file-browser.ts', 'setTopicsReleasedListener(files.released)', 'noop()', [files]],
    ['agent/deviceFileBrowserCore.ts', 'arrival.assertWritable()', 'noop()', [files]],
    ['agent/deviceFileBrowserCore.ts', 'await assertReachable(ports.profileDir, arrival.ownerId, workdir', 'await noop(ports.profileDir, arrival.ownerId, workdir', [files]],
    ['agent/composer-drafts.ts', 'store.get(sessionKey, true)', 'store.get(sessionKey)', [draft]],
    ['device-link.ts', 'getHostComposerDraft(sessionKey)', 'getHostComposerDraft(undefined)', [draft]],
  ]) {
    const issues = verifyDeviceInvokes(rows, source => {
      const text = fs.readFileSync(new URL(`../../${source}`, import.meta.url), 'utf8');
      return source === `apps/host/src/${file}` ? text.replace(before, after) : text;
    });
    assert.deepEqual(issues.map(issue => issue.slice(7, issue.indexOf(': '))), affected, before);
  }
});

test('analytics settings with account reporting effects remain Host work', () => {
  for (const action of ['settings-set-enabled', 'settings-reset-enabled', 'consent-accept', 'legal-terms-accept']) {
    const channel = `analytics:${action}`;
    assert.equal(owner({ channel, file: main('analyticsSettingsService.ts') }), 'A', channel);
  }
});

test('sync channels form their own class: local settings or Host data behind a window mirror', () => {
  const sync = (channel, file) => owner({ channel, kind: 'event', file: main(file), sync: true, gui: [] });
  assert.equal(sync('layout:get', 'layout/ipc.ts'), 'S:local');
  assert.equal(sync('sidebar-settings:load-snapshot-sync', 'sidebarSettingsStore.ts'), 'S:local');
  assert.equal(sync('client-endpoints:get-sync', 'clientEndpointsService.ts'), 'S:local');
  assert.equal(sync('ghosts:unread', 'cindy-brain/index.ts'), 'S:mirror');
  assert.equal(sync('auth:has-persisted-session-hint-sync', 'bootstrap-electron.ts'), 'S:local');
  assert.equal(sync('voice-input:history:get', 'voice-input/index.ts'), 'B');
  assert.equal(owner({ channel: 'desktop:cc-prefs-changed', kind: 'event', file: main('im/index.ts') }), 'W');
  assert.equal(owner({ channel: 'sidebar-settings:get-project-order', file: main('projectOrderStore.ts') }), 'W');
});

test('sync-local domains match A-rule reasons exactly, so renaming a domain cannot silently reclassify', () => {
  const domains = new Set(OWNERSHIP_RULES.filter((rule) => rule.owner === 'A').map((rule) => rule.reason));
  for (const domain of SYNC_LOCAL_DOMAINS) {
    assert.ok(domains.has(domain), `SYNC_LOCAL_DOMAINS has "${domain}", which no A rule uses as its reason`);
  }
  const sync = (channel, file) => classify({ channel, kind: 'event', file: main(file), sync: true, gui: [] }, contract);
  const settings = sync('layout:get', 'layout/ipc.ts');
  assert.deepEqual([settings.category, settings.sub], ['S', 'local']);
  assert.match(settings.reason, /界面设置/);
  const account = sync('auth:has-persisted-session-hint-sync', 'bootstrap-electron.ts');
  assert.deepEqual([account.category, account.sub], ['S', 'local']);
  assert.match(account.reason, /账号提示/);
});

test('receipt channels and the relaunch checks are labelled, not mixed into window work', () => {
  assert.equal(owner({ channel: 'model-favorites:host-reply', kind: 'event', file: main('maker-ipc/x.ts') }), 'R');
  assert.equal(owner({ channel: 'app-preferences:reply', kind: 'event', file: main('app-settings.ts') }), 'R');
  const relaunch = classify({ channel: 'update-relaunch:blocking-summary', file: main('relaunchBusyActivityIpc.ts'), gui: [] }, contract);
  assert.equal(relaunch.category, 'A');
  assert.match(relaunch.reason, /升级与交接/);
  assert.equal(owner({ channel: 'update-relaunch', file: main('updateService.ts') }), 'B');
});

test('attributes package-defined channels to the desktop adapter that registers them', () => {
  const registration = { channel: 'feishuBot:status', file: 'packages/lizi-im/src/feishu/ipc.ts', registeredAt: `${main('im/host.ts')}:172` };
  assert.equal(owningFile(registration), main('im/host.ts'));
  assert.equal(moduleGroup(owningFile(registration)), 'im');
  assert.equal(owner(registration), 'A');
});

test('Host work is A plus backend and two-phase C, ranked by real calls', () => {
  const inventory = {
    registrations: [
      { channel: 'local-db:sessions:list', kind: 'invoke', file: main('localDb/a.ts'), line: 1, gui: [] },
      { channel: 'maker:schedule:list', kind: 'invoke', file: main('maker-ipc/register.ts'), line: 2, gui: [] },
      { channel: 'terminal:write', kind: 'invoke', file: main('maker-ipc/register.ts'), line: 3, gui: [] },
      { channel: 'read-file-bytes', kind: 'invoke', file: main('bootstrap-electron.ts'), line: 4, gui: [] },
      { channel: 'layout:get', kind: 'event', file: main('layout/ipc.ts'), line: 5, gui: [], sync: true },
    ],
    unresolved: [],
    contract,
  };
  const entry = (count, missing = 0, unsupported = 0) => ({ kind: 'invoke', count, handled: count - missing - unsupported, missing, unsupported });
  const channels = {
    'local-db:sessions:list': entry(9), 'read-file-bytes': entry(8), 'layout:get': { ...entry(6), kind: 'event' },
    'maker:schedule:list': entry(2, 0, 2), 'terminal:write': entry(5),
  };
  const embedded = summarize(inventory, { mode: 'embedded', channels });
  assert.deepEqual(embedded.ranking.map((row) => [row.channel, row.count]), [['terminal:write', 5], ['maker:schedule:list', 2]]);
  assert.deepEqual(
    { total: embedded.hostWork.total, A: embedded.hostWork.A, used: embedded.hostWork.used, calls: embedded.hostWork.calls },
    { total: 2, A: 1, used: 2, calls: 7 },
  );
  assert.equal(embedded.totals.S, 1);
  assert.ok(embedded.rows.filter(isWindowClass).some((row) => row.channel === 'read-file-bytes'));
  assert.ok(!embedded.rows.filter(isHostWork).some((row) => row.channel === 'layout:get'));

  const client = rankUsage(embedded.rows, { mode: 'client', channels });
  assert.deepEqual(client.map((row) => [row.channel, row.count]), [['maker:schedule:list', 2]]);
});

test('Host work is ranked by domain: two-phase C joins its A domain, unlisted prefixes form one family', () => {
  const at = (channel, file, extra = {}) => ({ channel, kind: 'invoke', file: main(file), line: 1, gui: [], ...extra });
  const inventory = { registrations: [
    at('maker:schedule:list', 'maker-ipc/register.ts'),
    at('maker:schedule:export', 'maker-ipc/register.ts', { gui: ['dialog'] }),
    at('odd:read', 'odd.ts'),
    at('odd:open', 'other/odd.ts', { gui: ['shell'] }),
    at('terminal:write', 'maker-ipc/register.ts'),
    at('clipboard:copy-text', 'bootstrap-electron.ts'),
  ], unresolved: [], contract: new Set() };
  const entry = (count) => ({ kind: 'invoke', count, handled: count, missing: 0, unsupported: 0 });
  const summary = summarize(inventory, { mode: 'embedded', channels: { 'maker:schedule:export': entry(3), 'odd:read': entry(4), 'terminal:write': entry(1) } });
  assert.deepEqual(summary.families.map((f) => [f.domain, f.total, f.used, f.calls, f.groups]), [
    ['未登记前缀', 2, 1, 4, [['odd', 1], ['other', 1]]],
    ['自动化', 2, 1, 3, [['maker-ipc', 2]]],
    [summary.rows.find((row) => row.channel === 'terminal:write').reason, 1, 1, 1, [['maker-ipc', 1]]],
  ]);
  assert.equal(summary.families.reduce((sum, f) => sum + f.total, 0), summary.hostWork.total);
  const unsampled = summarize(inventory, null);
  assert.deepEqual(unsampled.families.map((f) => [f.domain, f.total, f.used, f.calls]).slice(0, 2), [['未登记前缀', 2, null, null], ['自动化', 2, null, null]]);
  assert.match(renderSummary(summary), /### 要 Host 做的：按领域排行[\s\S]*\| 1 \| 未登记前缀 \| 2 \| 1 \| 4 \| odd 1、other 1 \|/);
});

test('reports what a window-class channel does in client mode from the two handler snapshots', () => {
  const snapshot = (invoke, event = []) => ({ registered: { invoke, event } });
  const embedded = snapshot(['maker:computer:status', 'update-relaunch:blocking-summary', 'clipboard:copy-text'], ['maker:computer:drag']);
  const client = snapshot(['clipboard:copy-text']);
  const row = (channel, kind = 'invoke', extra = {}) => ({ channel, kind, ...extra });
  assert.equal(clientBehavior(row('clipboard:copy-text'), client, embedded), 'local');
  assert.equal(clientBehavior(row('maker:computer:status'), client, embedded), 'unsupported');
  assert.equal(clientBehavior(row('update-relaunch:blocking-summary'), client, embedded), 'no-handler');
  assert.equal(clientBehavior(row('maker:computer:drag', 'event'), client, embedded), 'dropped');
  assert.equal(clientBehavior(row('lazy:thing'), client, embedded), 'not-registered-either');
  assert.equal(clientBehavior(row('ghost-page:pick-model', 'invoke', { perWebContents: true }), client, embedded), 'per-webcontents');
  assert.equal(clientBehavior(row('clipboard:copy-text'), null, embedded), 'unknown');
  const registrars = new Set(['registerComputerUseIpc']);
  const computer = row('maker:computer:status', 'invoke', { enclosing: 'registerComputerUseIpc' });
  assert.equal(clientBehavior(computer, client, embedded), 'unsupported');
  assert.equal(clientBehavior(computer, client, embedded, registrars), 'local-source');
  assert.equal(clientBehavior(row('maker:computer:drag', 'event', { enclosing: 'registerComputerUseIpc' }), null, embedded, registrars), 'local-source');
  assert.equal(clientBehavior(row('update-relaunch:blocking-summary', 'invoke', { enclosing: 'registerMakerIpc' }), client, embedded, registrars), 'no-handler');
  assert.equal(clientBehavior(row('clipboard:copy-text', 'invoke', { enclosing: 'registerComputerUseIpc' }), client, embedded, registrars), 'local');
  const summary = summarize({
    registrations: [
      row('clipboard:copy-text', 'invoke', { file: main('clipboard.ts'), line: 1 }),
      row('clipboard:paste-text', 'invoke', { file: main('clipboard.ts'), line: 2, enclosing: 'registerClipboardIpc' }),
    ],
    unresolved: [], contract: new Set(), clientRegistrars: ['registerClipboardIpc'],
  }, embedded, client);
  assert.deepEqual(renderSummary(summary).split('\n').filter((line) => line.startsWith('- 窗口本地照常处理')), [
    '- 窗口本地照常处理：1',
    '- 窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测）：1',
  ]);
});

test('reads the registrars the client-mode branch calls from the real bootstrap', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, 'apps/desktop/src/main/bootstrap-electron.ts');
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
  assert.ok(clientModeRegistrars(sf).has('registerComputerUseIpc'));
  assert.ok(clientModeRegistrars(sf).has('createSessionPreferenceWindow'));
  assert.equal(embeddedOnlyRegistrars(sf).has('registerSetupMigration'), false, 'setup-migration handlers must stay registered in client mode');
  const moved = ts.createSourceFile('x.ts', [
    'const registerMakerIpcsAfterSplash = async () => {',
    '  if (makerIpcsRegistered) return;',
    '  registerComputerUseIpc();',
    '};',
  ].join('\n'), ts.ScriptTarget.ESNext, true);
  assert.throws(() => clientModeRegistrars(moved), /client-mode branch/);
});

test('every Host IPC registry entry resolves to a literal channel the contract can count', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const dir = path.join(root, HOST_IPC_ENTRIES_PREFIX);
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.ts')).map((name) => path.join(dir, name));
  const program = ts.createProgram(files, { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext });
  const { constValues } = createConstResolver(program.getTypeChecker());
  const values = [];
  for (const file of files) {
    const result = collectContractChannels(program.getSourceFile(file), 'channel', constValues);
    assert.deepEqual(result.unresolved, [], file);
    values.push(...result.values);
  }
  for (const channel of ['maker:session-background-tasks:list', 'maker:side-chat:list:v1']) {
    assert.ok(values.includes(`invoke:${channel}`), `missing ${channel}`);
    assert.equal(owner({ channel, file: main('maker-ipc/register.ts') }, new Set(values)), 'contract');
  }
  assert.ok(values.includes('invoke:ghosts:workdir-prefs'));
  assert.ok(values.includes('event:ghosts:session-focused'));
  assert.ok(!values.includes('invoke:ghosts:session-focused'));
});

test('counts exactly the plugin sync mirrors whose Host reads and writers are all in the real contract', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const contractFile = path.join(root, 'packages/maker-shared/src/hostChannelContract.ts');
  const dir = path.join(root, HOST_IPC_ENTRIES_PREFIX);
  const registryFiles = fs.readdirSync(dir).filter((name) => name.endsWith('.ts')).map((name) => path.join(dir, name));
  const mirrorsFile = path.join(root, 'apps/desktop/src/main', HOST_GHOST_MIRRORS_FILE);
  const program = ts.createProgram([contractFile, ...registryFiles, mirrorsFile],
    { noResolve: true, lib: ['lib.es2022.d.ts'], types: [], target: ts.ScriptTarget.ESNext });
  const checker = program.getTypeChecker();
  const { constValues } = createConstResolver(checker);
  const contract = new Set([
    ...collectContractChannels(program.getSourceFile(contractFile), 'desktopChannel', constValues).values,
    ...registryFiles.flatMap((file) => collectContractChannels(program.getSourceFile(file), 'channel', constValues).values),
  ]);
  const { values, unresolved } = hostGhostMirrorChannels(program.getSourceFile(mirrorsFile), checker, contract);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(values.sort(), [
    'sync:ghosts:builtin-status', 'sync:ghosts:errand-prefs', 'sync:ghosts:recent-usage',
    'sync:ghosts:recommendations', 'sync:ghosts:unread', 'sync:ghosts:workdir-prefs',
  ]);
  for (const channel of ['ghosts:unread', 'ghosts:builtin-status']) {
    assert.equal(owner({ channel, sync: true, file: main('cindy-brain/index.ts') }, new Set([...contract, ...values])), 'contract');
  }
});

test('the generated contract counts all Host-served plugin mirrors once roster writers are registered', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const mainDir = path.join(root, 'apps/desktop/src/main');
  const dir = path.join(root, HOST_IPC_ENTRIES_PREFIX);
  const files = [
    path.join(root, 'packages/maker-shared/src/hostChannelContract.ts'),
    ...['host-delegation.ts', 'bootstrap-electron.ts', HOST_GHOST_MIRRORS_FILE].map((name) => path.join(mainDir, name)),
    ...fs.readdirSync(dir).filter((name) => name.endsWith('.ts')).map((name) => path.join(dir, name)),
  ];
  const program = ts.createProgram(files, { noResolve: true, lib: ['lib.es2022.d.ts'], types: [], target: ts.ScriptTarget.ESNext });
  const checker = program.getTypeChecker();
  const contract = readContract(program, checker, createConstResolver(checker).constValues);
  for (const channel of [
    'ghosts:recommendations', 'ghosts:recent-usage', 'ghosts:unread',
    'ghosts:builtin-status', 'ghosts:workdir-prefs', 'ghosts:errand-prefs',
  ]) {
    assert.ok(contract.has(`sync:${channel}`), channel);
  }
});

test('a mirror counts only when every required channel is in the contract, and an unreadable requirement fails generation', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const name = path.join(root, 'virtual-mirrors.ts');
  const program = virtualProgram(ts, { [name]: [
    "declare function pick(): string[];",
    "const ROSTER = ['w:install', 'w:remove'] as const;",
    "export const HOST_GHOST_MIRROR_REQUIREMENTS = {",
    "  'm:narrow': { hostReads: ['r:list'], hostWriters: ['w:toggle'] },",
    "  'm:roster': { hostReads: [], hostWriters: [...ROSTER, 'w:toggle'] },",
    "  'm:missing-read': { hostReads: ['r:other'], hostWriters: ['w:toggle'] },",
    "  'm:dynamic': { hostReads: [], hostWriters: pick() },",
    "} as const;",
  ].join('\n') });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(name);
  const narrow = hostGhostMirrorChannels(sf, checker, new Set(['sync:r:list', 'invoke:w:toggle', 'invoke:w:install']));
  assert.deepEqual(narrow.values, ['sync:m:narrow']);
  assert.deepEqual(narrow.unresolved.map((entry) => [entry.line, entry.expression]), [[7, "hostWriters: pick()"]]);
  assert.throws(() => requireResolvedContract(narrow.unresolved), /virtual-mirrors\.ts:7/);
  const all = hostGhostMirrorChannels(sf, checker, new Set(['sync:r:list', 'invoke:w:toggle', 'invoke:w:install', 'event:w:remove']));
  assert.deepEqual(all.values, ['sync:m:narrow', 'sync:m:roster']);
  const missing = path.join(root, 'virtual-no-mirrors.ts');
  const empty = virtualProgram(ts, { [missing]: 'export const OTHER = {};' });
  assert.throws(() => hostGhostMirrorChannels(empty.getSourceFile(missing), empty.getTypeChecker(), new Set()),
    /HOST_GHOST_MIRROR_REQUIREMENTS must be an object literal/);
});

test('keeps same-name invoke and event calls separate in totals and ranking', () => {
  const channel = 'ghosts:workdir-prefs';
  const inventory = { registrations: [
    { channel, kind: 'invoke', file: main('cindy-brain/index.ts'), line: 1, gui: [] },
    { channel, kind: 'event', sync: true, file: main('cindy-brain/index.ts'), line: 2, gui: [] },
  ], unresolved: [], contract: new Set() };
  const entry = (kind, count) => ({ kind, count, handled: count, missing: 0, unsupported: 0 });
  const usage = { version: 2, mode: 'embedded', channels: {
    [`invoke:${channel}`]: entry('invoke', 2), [`event:${channel}`]: entry('event', 7),
  } };
  const summary = summarize(inventory, usage);
  assert.deepEqual(summary.rows.map(r => [r.kind, r.used]), [['event', 7], ['invoke', 2]]);
  assert.deepEqual(summary.ranking.map(r => [r.kind, r.channel, r.count]), [['invoke', channel, 2]]);
  assert.equal(summary.usedTotals.A, 1);
  assert.equal(summary.usedTotals.S, 1);
  assert.equal(summary.usedTotals.calls, 9);
  assert.match(renderSummary(summary), /^### 要 Host 做的：实际调用排行（1 个通道，2 次）$/m);
  const client = summarize(inventory, { ...usage, mode: 'client', channels: {
    [`invoke:${channel}`]: { ...entry('invoke', 5), handled: 3, unsupported: 2 },
    [`event:${channel}`]: { ...entry('event', 7), handled: 0, missing: 7 },
  } });
  assert.deepEqual(client.ranking.map(r => [r.kind, r.count]), [['invoke', 2]]);
  assert.equal(client.usedTotals.calls, 9);
  const legacy = summarize(inventory, { mode: 'embedded', channels: { [channel]: entry('event', 7) } });
  assert.equal(legacy.hostWork.used, 0);
  assert.equal(legacy.rows.find(r => r.kind === 'event').used, 7);
});

test('real git-review open-file chain detects shell in openReviewFile default argument', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const desktop = path.join(root, 'apps/desktop');
  const require = createRequire(path.join(desktop, 'package.json'));
  const ts = require('typescript');
  const file = path.join(desktop, 'src/main/git-review/ipc.ts');
  const program = ts.createProgram([file, require.resolve('electron/electron.d.ts')], {
    noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext,
  });
  const sf = program.getSourceFile(file);
  let handler;
  const visit = node => {
    if (ts.isCallExpression(node) && node.arguments[0]?.getText(sf) === 'GIT_REVIEW_INVOKE.OPEN_FILE') handler = node.arguments[1];
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.ok(handler, 'real IPC registration must be found');
  const check = () => {
    const scanner = createWindowApiScanner(program.getTypeChecker());
    const gui = [...scanner.guiOf(handler, 0)];
    assert.ok(gui.includes('shell'), `expected shell, got ${gui}`);
    assert.equal(classify({ channel: 'git-review:open-file', file: main('git-review/ipc.ts'), gui }, contract).sub, 'two-phase');
  };
  check();
  const names = program.getSourceFiles().map(source => [source, source.fileName]);
  try {
    for (const [source, name] of names) source.fileName = name.replace(/\//g, '\\');
    check();
  } finally {
    for (const [source, name] of names) source.fileName = name;
  }
});

function virtualProgram(ts, files) {
  const slash = name => name.replaceAll('\\', '/');
  const virtual = new Map(Object.entries(files).map(([name, text]) => [slash(name), text]));
  const options = { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version) => (virtual.has(slash(name))
    ? ts.createSourceFile(slash(name), virtual.get(slash(name)), version, true)
    : read(name, version));
  host.fileExists = name => virtual.has(slash(name));
  host.readFile = name => virtual.get(slash(name));
  return ts.createProgram([...virtual.keys()], options, host);
}

test('real host channel contract resolves every desktopChannel, including Object.entries templates', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const require = createRequire(path.join(root, 'apps/desktop/package.json'));
  const ts = require('typescript');
  const file = path.join(root, 'packages/maker-shared/src/hostChannelContract.ts');
  const program = ts.createProgram([file], { noResolve: true, lib: ['lib.es2022.d.ts'], types: [], target: ts.ScriptTarget.ESNext });
  const { constValues } = createConstResolver(program.getTypeChecker());
  const { values, unresolved } = collectContractChannels(program.getSourceFile(file), 'desktopChannel', constValues);
  assert.deepEqual(unresolved, []);
  for (const channel of ['terminal:list-available-shells', 'terminal:get-default-shell-pref']) {
    assert.ok(values.includes('invoke:' + channel), channel);
  }
  assert.ok(!values.includes('invoke:terminal:set-default-shell-pref'));
  assert.ok(!values.includes('invoke:auth:initialize'));
  for (const action of ['get-state', 'set-kind', 'set-use-real-profile', 'reset', 'get-health', 'recover',
    'probe-source-read', 'open-extension-store']) {
    assert.ok(values.includes(`invoke:browser-backend:${action}`), `missing browser-backend:${action}`);
  }
  assert.ok(values.includes('invoke:local-db:right-sidebar-tabs:ensure-singleton'));
  assert.ok(values.includes('invoke:local-db:subagent-runs:transcript'));
  const contract = new Set(values);
  for (const channel of ['telegramBot:get-status', 'feishuBot:get-state', 'discordBot:get-status']) {
    assert.equal(owner({ channel, file: main('im/host.ts') }, contract), 'contract', channel);
  }
  for (const channel of ['wechatBot:get-state', 'wechatBot:get-channel-settings', 'wecomGroupNotification:get-state',
    'dingtalkBot:get-state', 'wecomBot:get-status']) {
    assert.equal(owner({ channel, file: main('im/host.ts') }, contract), 'A', channel);
  }
});

test('an unresolvable contract channel fails generation instead of being dropped', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const name = path.join(root, 'virtual-contract.ts');
  const program = virtualProgram(ts, { [name]: [
    "declare function pick(): string;",
    "const KEYS = { a: 1, b: 2 } as const;",
    "export const CHANNELS = [",
    "  { desktopChannel: 'fixed:one' },",
    "  ...Object.keys(KEYS).map(key => ({ desktopChannel: `keyed:${key}` })),",
    "  ...Object.entries(KEYS).map(([key]) => ({ desktopChannel: `entry:${key}` })),",
    "  { desktopChannel: pick() },",
    "];",
  ].join('\n') });
  const { constValues } = createConstResolver(program.getTypeChecker());
  const { values, unresolved } = collectContractChannels(program.getSourceFile(name), 'desktopChannel', constValues);
  assert.deepEqual(values.sort(), ['entry:a', 'entry:b', 'fixed:one', 'keyed:a', 'keyed:b'].map((channel) => `invoke:${channel}`));
  assert.deepEqual(unresolved.map(entry => [entry.line, entry.expression]), [[7, 'pick()']]);
  assert.throws(() => requireResolvedContract(unresolved), /1 channel name\(s\) the scanner cannot resolve[\s\S]*virtual-contract\.ts:7 pick\(\)/);
  assert.doesNotThrow(() => requireResolvedContract([]));
});

test('delegation table re-reading contract entries is a pass-through, not an unresolved name', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const name = path.join(root, 'virtual-delegation.ts');
  const program = virtualProgram(ts, { [name]: [
    "declare const HOST_CONTRACT_CHANNELS: readonly { desktopChannel: string }[];",
    "declare const OTHER: readonly { desktopChannel: string }[];",
    "export const PROXIED = [",
    "  ...HOST_CONTRACT_CHANNELS.map((def) => ({ channel: def.desktopChannel })),",
    "  ...OTHER.map((def) => ({ channel: def.desktopChannel })),",
    "  { channel: 'maker:send' },",
    "];",
  ].join('\n') });
  const { constValues } = createConstResolver(program.getTypeChecker());
  const { values, unresolved } = collectContractChannels(program.getSourceFile(name), 'channel', constValues);
  assert.deepEqual(values, ['invoke:maker:send']);
  assert.deepEqual(unresolved.map(entry => entry.expression), ['def.desktopChannel']);
});

test('checkCoverageInvariants passes when unresolved and rejected window channels are zero, and fails otherwise', () => {
  const embedded = { registered: { invoke: ['clipboard:copy-text', 'get-window-maximized-state'], event: [] } };
  const clientAll = { registered: { invoke: ['clipboard:copy-text', 'get-window-maximized-state'], event: [] } };
  const clientMissing = { registered: { invoke: ['clipboard:copy-text'], event: [] } };
  const baseRegs = [
    { channel: 'clipboard:copy-text', kind: 'invoke', file: main('bootstrap-electron.ts'), line: 1, gui: ['clipboard'] },
    { channel: 'get-window-maximized-state', kind: 'invoke', file: main('windowMaximizedStateIpc.ts'), line: 2, gui: [] },
    { channel: 'agent-net-rtc:host:traffic', kind: 'invoke', file: main('device-link/linkTraffic.desktop.ts'), line: 3, gui: [] },
  ];
  const healthy = summarize({ registrations: baseRegs, unresolved: [], contract: new Set() }, embedded, clientAll);
  assert.equal(healthy.rows.find(r => r.channel === 'get-window-maximized-state')?.category, 'B');
  assert.equal(healthy.rows.find(r => r.channel === 'agent-net-rtc:host:traffic')?.reason, '设备互联与远程执行');
  assert.deepEqual(checkCoverageInvariants(healthy), []);

  const withUnresolved = summarize({
    registrations: baseRegs,
    unresolved: [{ file: main('foo.ts'), line: 10, expression: 'dynChannel' }],
    contract: new Set(),
  }, embedded, clientAll);
  const unresolvedIssues = checkCoverageInvariants(withUnresolved);
  assert.equal(unresolvedIssues.length, 1);
  assert.match(unresolvedIssues[0], /unresolved IPC channel registrations \(1\)[\s\S]*foo\.ts:10 dynChannel/);

  const withRejectedWindow = summarize({ registrations: baseRegs, unresolved: [], contract: new Set() }, embedded, clientMissing);
  const windowIssues = checkCoverageInvariants(withRejectedWindow);
  assert.equal(windowIssues.length, 1);
  assert.match(windowIssues[0], /window-class IPC channels rejected in client mode \(1\): invoke:get-window-maximized-state/);

  const sourceDrift = summarize({
    registrations: [
      { channel: 'clipboard:copy-text', kind: 'invoke', file: main('bootstrap-electron.ts'), line: 1, gui: ['clipboard'], enclosing: 'registerEmbeddedOnly' },
      { channel: 'clipboard:brand-new', kind: 'invoke', file: main('bootstrap-electron.ts'), line: 2, gui: ['clipboard'], enclosing: 'registerEmbeddedOnly' },
    ],
    unresolved: [],
    contract: new Set(),
    clientRegistrars: [],
    embeddedRegistrars: ['registerEmbeddedOnly'],
  }, embedded, clientAll);
  const driftIssues = checkCoverageInvariants(sourceDrift);
  assert.equal(driftIssues.length, 1);
  assert.match(driftIssues[0], /skipped on client-mode source path \(2\)/);
  assert.match(driftIssues[0], /invoke:clipboard:copy-text/);
  assert.match(driftIssues[0], /invoke:clipboard:brand-new/);
});

test('embeddedOnlyRegistrars detects embedded-only calls in real bootstrap-electron.ts', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const bootstrapPath = path.join(root, 'apps/desktop/src/main/bootstrap-electron.ts');
  const sf = ts.createSourceFile(bootstrapPath, fs.readFileSync(bootstrapPath, 'utf8'), ts.ScriptTarget.ESNext, true);
  const clientRegs = clientModeRegistrars(sf);
  const embeddedOnly = embeddedOnlyRegistrars(sf, clientRegs);
  assert.ok(embeddedOnly.has('registerMakerCoreIpc'));
  assert.ok(embeddedOnly.has('registerModelGroupsIpc'));
  assert.ok(!embeddedOnly.has('registerComputerUseIpc'));
});

function virtualService(ts, root, files) {
  const slash = name => name.replaceAll('\\', '/');
  const map = new Map(Object.entries(files).map(([name, text]) => [slash(name), text]));
  const fileNames = Object.keys(files);
  const require = createRequire(path.join(root, 'apps/desktop/package.json'));
  for (const dependency of ['electron/electron.d.ts', '@types/node/events.d.ts', 'typescript/lib/lib.es5.d.ts']) {
    const name = require.resolve(dependency);
    map.set(slash(name), fs.readFileSync(name, 'utf8'));
  }
  const options = { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.ESNext, strict: true };
  const host = {
    getScriptFileNames: () => [...map.keys()],
    getScriptVersion: () => '1',
    getScriptSnapshot: name => (map.has(slash(name)) ? ts.ScriptSnapshot.fromString(map.get(slash(name))) : undefined),
    getCurrentDirectory: () => slash(root),
    getCompilationSettings: () => options,
    getDefaultLibFileName: () => '',
    fileExists: name => map.has(slash(name)),
    readFile: name => map.get(slash(name)),
  };
  const service = ts.createLanguageService(host);
  return { service, program: service.getProgram(), sources: fileNames };
}

test('scanIpcRegistrations resolves wrapper/object-map patterns and fails closed on dynamic or open types', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, 'apps/desktop/src/main/virtual-scan.ts');
  const source = [
    'import { ipcMain } from "electron";',
    'declare function pickDyn(): string;',
    'declare const OPEN_MAP: Record<string, string>;',
    'declare const OPEN_HANDLERS: Record<string, () => void>;',
    'declare const ANY_OBJ: any;',
    '',
    '// 1. Positive: Record<string, ...> object literal and factory in Object.entries()',
    'const STATIC_MAP: Record<string, () => void> = { "im:one": () => {}, "im:two": () => {} };',
    'for (const [ch, h] of Object.entries(STATIC_MAP)) ipcMain.handle(ch, h);',
    'function buildHandlers(): Record<string, () => void> {',
    '  const EXTRA = { "factory:spread": () => {} } as const;',
    '  return { ...EXTRA, "factory:direct": () => {} };',
    '}',
    'const FACTORY_MAP = buildHandlers();',
    'for (const [ch, h] of Object.entries(FACTORY_MAP)) ipcMain.handle(ch, h);',
    'declare const UNION_EXTRA: { "union:shared": () => void; "union:left": () => void } | { "union:shared": () => void; "union:right": () => void };',
    'function buildUnionHandlers(): Record<string, () => void> {',
    '  return { ...UNION_EXTRA, "union:fixed": () => {} };',
    '}',
    'const UNION_MAP = buildUnionHandlers();',
    'for (const [ch, h] of Object.entries(UNION_MAP)) ipcMain.handle(ch, h);',
    '',
    '// 2. Positive: default-fallback wrappers (single ?? and nested ?? / ||)',
    'function setupFallback(deps: { handleIpc?: (ch: string, h: () => void) => void }) {',
    '  const handleIpc = deps.handleIpc ?? ((channel: string, handler: () => void) => ipcMain.handle(channel, handler));',
    '  handleIpc("fallback:one", () => {});',
    '  const nested = deps.handleIpc ?? (deps.handleIpc || ((channel: string, handler: () => void) => ipcMain.handle(channel, handler)));',
    '  nested("fallback:nested", () => {});',
    '}',
    '',
    '// 3. Positive: wrapper with object param including optional property omitted at one call site',
    'interface TrafficChannels { req: string; opt?: string; }',
    'function registerTraffic(channels: TrafficChannels) {',
    '  ipcMain.handle(channels.req, () => {});',
    '  if (channels.opt) ipcMain.handle(channels.opt, () => {});',
    '}',
    'const BASE_REQ = { req: "rtc:base" } as const;',
    'registerTraffic({ ...BASE_REQ, opt: "rtc:opt" });',
    'registerTraffic({ req: "rtc:only-req" });',
    '',
    '// 4. Negative: open types, computed dynamic keys, missing required prop, mixed factory, open spread MUST each independently remain unresolved',
    'function registerReqOpen(channels: { req: string }) { ipcMain.handle(channels.req, () => {}); }',
    'registerReqOpen(OPEN_MAP as unknown as { req: string });',
    'function registerReqAny(channels: { req: string }) { ipcMain.handle(channels.req, () => {}); }',
    'registerReqAny(ANY_OBJ);',
    'function registerReqComputed(channels: { req: string }) { ipcMain.handle(channels.req, () => {}); }',
    'registerReqComputed({ [pickDyn()]: "x" } as unknown as { req: string });',
    'function registerReqMissing(channels: { req: string }) { ipcMain.handle(channels.req, () => {}); }',
    'registerReqMissing({} as { req: string });',
    '',
    'function registerWithOpt(channels: { opt?: string }) { if (channels.opt) ipcMain.handle(channels.opt, () => {}); }',
    'registerWithOpt(OPEN_MAP);',
    '',
    'function mixedFactory(flag: boolean): Record<string, () => void> {',
    '  if (flag) return OPEN_HANDLERS;',
    '  return { "mixed:only-one-branch": () => {} };',
    '}',
    'const MIXED = mixedFactory(true);',
    'for (const [ch, h] of Object.entries(MIXED)) ipcMain.handle(ch, h);',
    '',
    'const OPEN_SPREAD: Record<string, () => void> = { ...OPEN_HANDLERS, "open-spread:static": () => {} };',
    'for (const [ch, h] of Object.entries(OPEN_SPREAD)) ipcMain.handle(ch, h);',
    'declare const OPEN_UNION: { "ou:a": () => void } | Record<string, () => void>;',
    'const OPEN_UNION_SPREAD: Record<string, () => void> = { ...OPEN_UNION, "ou:fixed": () => {} };',
    'for (const [ch, h] of Object.entries(OPEN_UNION_SPREAD)) ipcMain.handle(ch, h);',
  ].join('\n');

  const { service, program, sources } = virtualService(ts, root, { [file]: source });
  const { registrations, unresolved } = scanIpcRegistrations(program, service, sources);
  const channels = registrations.map(r => r.channel).sort();

  assert.deepEqual(channels, [
    'factory:direct',
    'factory:spread',
    'fallback:nested',
    'fallback:one',
    'im:one',
    'im:two',
    'rtc:base',
    'rtc:only-req',
    'rtc:opt',
    'union:fixed',
    'union:left',
    'union:right',
    'union:shared',
  ]);

  const unresolvedExprs = unresolved.map(u => u.expression).sort();
  assert.deepEqual(unresolvedExprs, [
    'ch',
    'ch',
    'ch',
    'channels.opt',
    'channels.req',
    'channels.req',
    'channels.req',
    'channels.req',
  ]);
});

test('device-link and retained Desktop entries keep their individual owners', () => {
  const expected = [
    ...['desktop-cmd:run', 'maker:session:handoff', 'maker:session-in-turn', 'maker:machine:status', 'maker:model-catalog:read']
      .map(channel => [channel, 'C', 'device-link']),
    ...['maker:steer', 'maker:run', 'maker:list-customizations', 'maker:export-session-html',
      'workspace:scan-at-resources', 'workspace:scan-slash-commands'].map(channel => [channel, 'legacy']),
    ['media:read-image-bytes', 'B'],
  ];
  const rows = expected.map(([channel, category, sub]) => {
    const registration = { channel, kind: 'invoke', file: main('example.ts') };
    const row = { ...registration, ...classify(registration, new Set()) };
    assert.equal(row.category, category, channel);
    assert.equal(row.sub, sub, channel);
    assert.equal(isHostWork(row), false, channel);
    return row;
  });
  assert.deepEqual(checkRegisteredOwners(rows), []);
  for (const row of rows) {
    const regressed = rows.map(entry => entry === row ? { ...entry, category: 'A' } : entry);
    assert.deepEqual(checkRegisteredOwners(regressed).map(issue => issue.startsWith(row.channel + ':')), [true]);
  }
  for (const channel of ['maker:run:new', 'maker:steer-next', 'workspace:scan-slash-commands-v2']) {
    assert.equal(classify({ channel, kind: 'invoke', file: main('example.ts') }, new Set()).category, 'A');
  }
});

test('remote coverage requires the Host registry and both delegated registrars', () => {
  const ts = createRequire(import.meta.url)('typescript');
  const host = `
    function createHostDeviceLink() {
      const ipcRegistry = { handle: (channel, handler) => registry.register(channel, args => handler(undefined, ...args)) };
      registry.register('desktop-cmd:run', handler);
      registry.register('maker:session-in-turn', handler);
      registry.register('maker:machine:status', handler);
      registerSessionHandoffHandlers(ipcRegistry, deps);
      registerHostUsageAndPluginChannels({ registry });
    }`;
  const handoff = `function registerSessionHandoffHandlers() { registry.handle('maker:session:handoff', handler); }`;
  const catalog = `function registerHostUsageAndPluginChannels() { registry.register('maker:model-catalog:read', handler); }`;
  const start = 'if (enabled) { function startDeviceLink() { createHostDeviceLink({ sessionHandoff, readMachineStatus }); } }';
  function issues(hostSource, handoffSource = handoff, catalogSource = catalog, mainSource = start) {
    const sources = {
      'apps/host/src/main.ts': mainSource,
      'apps/host/src/device-link.ts': hostSource,
      'apps/host/src/device-link-usage-plugins.ts': catalogSource,
      'apps/desktop/src/main/maker-ipc/sessionHandoffCore.ts': handoffSource,
    };
    return checkHostDeviceRegistrations(ts, file => ts.createSourceFile(file, sources[file], ts.ScriptTarget.Latest),
      expr => ts.isStringLiteral(expr) ? [expr.text] : null);
  }
  assert.deepEqual(issues(host), []);
  for (const channel of ['desktop-cmd:run', 'maker:session-in-turn', 'maker:machine:status']) {
    assert.deepEqual(issues(host.replace(channel, 'some:other-channel')), [channel + ': missing Host device-link registration']);
  }
  for (const [channel, result] of [
    ['maker:machine:status', issues(host, handoff, catalog, start.replace('readMachineStatus', 'otherPort'))],
    ['maker:session:handoff', issues(host, handoff.replace('registry.handle', 'other.handle'))],
    ['maker:session:handoff', issues(host.replace('Handlers(ipcRegistry', 'Handlers(otherRegistry'))],
    ['maker:session:handoff', issues(host.replace('registry.register(channel, args => handler(undefined, ...args))', 'undefined'))],
    ['maker:session:handoff', issues(host.replace('registry.register(channel,', 'otherRegistry.register(channel,'))],
    ['maker:session:handoff', issues(host.replace('registry.register(channel,', 'registry.register(otherChannel,'))],
    ['maker:model-catalog:read', issues(host, handoff, catalog.replace('registry.register', 'other.register'))],
    ['maker:model-catalog:read', issues(host.replace('{ registry }', '{ otherRegistry }'))],
  ]) assert.deepEqual(result, [channel + ': missing Host device-link registration']);
});

test('structural IPC receivers preserve source scope across native and TypeScript path spellings', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, main('virtual-native-source-paths.ts'));
  const source = `
    import { ipcMain } from 'electron';
    interface Port { handle(channel: string, cb: (...args: unknown[]) => unknown): void }
    function direct(port: Port) { port.handle('fixture:direct', () => {}); }
    function object(input: { ipcMain: Port }) { input.ipcMain.handle('fixture:object', () => {}); }
    interface Dependencies { ipcMain: Port }
    function shared(input: Dependencies) { input.ipcMain.handle('fixture:shared', () => {}); }
    function hints<T>(input: { ipcMain: Port; extra: T }) {
      const { ipcMain: port } = input;
      port.handle('fixture:generic', () => {});
    }
    direct(ipcMain);
    object({ ipcMain });
    const deps: Dependencies = { ipcMain };
    shared(deps);
    hints({ ipcMain, extra: true });
    declare function opaque(input: unknown): void;
    opaque(ipcMain);
    declare function dynamic(): string;
    ipcMain.handle(dynamic(), () => {});
  `;
  const { service, program, sources } = virtualService(ts, root, { [file]: source });
  for (const spelling of [sources, sources.map(name => name.replaceAll('/', '\\'))]) {
    const result = scanIpcRegistrations(program, service, spelling);
    assert.deepEqual(result.registrations.map(row => row.channel).sort(), [
      'fixture:direct', 'fixture:generic', 'fixture:object', 'fixture:shared',
    ]);
    assert.deepEqual(result.unresolved.map(row => row.expression).sort(), ['dynamic()', 'ipcMain']);
  }
});

test('five global registrations incur debt across method forms and injected receiver names', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, main('virtual-injected-ipc.ts'));
  const source = `
    import { ipcMain, type IpcMain as ElectronIpc, type WebContents, type IpcMainServiceWorker } from 'electron';
    ipcMain.addListener('review:listen', () => {});
    ipcMain['handle']('review:index', () => {});
    const bound = ipcMain.handle.bind(ipcMain);
    bound('review:bind', () => {});
    type Registrar = Pick<ElectronIpc, 'handleOnce'>;
    function install(port: Registrar) { port.handleOnce('review:pick', () => {}); }
    const ports = { ipc: ipcMain };
    ports.ipc.handle('review:global', () => {});
    declare const wc: WebContents, sw: IpcMainServiceWorker;
    const per = wc.ipc;
    per.handle('review:window', () => {});
    sw.once('review:worker', () => {});
    interface IpcMain { handle(channel: string, callback: () => void): void; }
    declare const fake: Pick<IpcMain, 'handle'>;
    fake.handle('review:ordinary', () => {});
  `;
  const scan = extra => {
    const { service, program, sources } = virtualService(ts, root, { [file]: source + extra });
    return scanIpcRegistrations(program, service, sources);
  };
  const { registrations, unresolved } = scan('');
  assert.deepEqual(unresolved, []);
  const summary = summarize({ registrations, unresolved, contract: new Set() });
  assert.deepEqual(summary.rows.filter(isDebt).map(debtKey).sort(), [
    'event:review:listen', 'invoke:review:bind', 'invoke:review:global', 'invoke:review:index', 'invoke:review:pick',
  ]);
  assert.deepEqual(summary.rows.filter(isWindowClass).map(debtKey).sort(), ['event:review:worker', 'invoke:review:window']);
  assert.equal(registrations.length, 7);
  assert.throws(() => checkDebtBaseline(summary.rows, { channels: [] }), /review:global/);
  for (const extra of [
    'const bag = { later: ipcMain.handle }; bag.later("opaque", () => {});',
    'function dynamic(ch: string) { ipcMain.on(ch, () => {}); }',
    'declare function opaque(arg: unknown): void; const renamed = ipcMain; opaque(renamed);',
    'const { handle: extracted } = ipcMain; extracted("opaque", () => {});',
    'const subjects = [ipcMain];',
    'const options = { ipcMain }; declare function opaque(o: unknown): void; opaque(options);',

  ]) assert.ok(scan(extra).unresolved.length, extra);
});

test('check and seed flags reject the CLI invocation before producing output files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-coverage-flags-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const json = path.join(dir, 'inventory.json');
  const script = fileURLToPath(new URL('../host-channel-coverage.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--check', '--seed-debt-baseline', '--json', json], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不能同时使用/);
  assert.equal(fs.existsSync(json), false);
});

test('generation with unresolved registrations preserves the coverage document and every baseline key', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-coverage-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseline = path.join(root, DEBT_BASELINE_REL_PATH);
  const document = path.join(root, DOC_REL_PATH);
  fs.mkdirSync(path.dirname(baseline), { recursive: true });
  const before = JSON.stringify({ channels: ['invoke:old'] });
  fs.writeFileSync(baseline, before);
  fs.writeFileSync(document, 'original');
  const summary = summarize({ registrations: [], unresolved: [{ file: main('new.ts'), line: 1, expression: 'dynamic' }], contract: new Set() });
  assert.throws(() => handleCoverageFiles(summary, { root }), /unresolved.*IPC/);
  assert.equal(fs.readFileSync(baseline, 'utf8'), before);
  assert.equal(fs.readFileSync(document, 'utf8'), 'original');
});

function scanDesktopFixture(body, filename = 'review.ts') {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, main(filename));
  const { service, program, sources } = virtualService(ts, root, { [file]: body });
  const result = scanIpcRegistrations(program, service, sources);
  return { ...result, rows: summarize({ ...result, contract: new Set() }).rows };
}

test('structural IPC receivers resolve when source path separators differ', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, main('separator-fixture.ts'));
  const source = `
    import { ipcMain } from 'electron';
    interface Registry { handle(channel: string, cb: () => void): void }
    function install(registry: Registry) { registry.handle('fixture:structural', () => {}); }
    install(ipcMain);
  `;
  const { service, program, sources } = virtualService(ts, root, { [file]: source });
  const result = scanIpcRegistrations(program, service, sources.map(name => name.replaceAll('/', '\\')));
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.registrations.map(({ channel }) => channel), ['fixture:structural']);
});

test('dynamic event-only registration is unresolved only for methods that could register IPC', () => {
  const result = scanDesktopFixture(`
    import type { IpcMain } from 'electron';
    type Events = Pick<IpcMain, 'on' | 'once'>;
    interface Local { on(name: string, cb: () => void): void; once(name: string, cb: () => void): void }
    function install(port: Events & { label: string; id: string }, local: Local,
      method: keyof Events, info: 'label' | 'id') {
      local[method]('fixture:local', () => {});
      port.on('fixture:static', () => {});
      port[method]('fixture:dynamic-event', () => {});
      return port[info];
    }
  `);
  assert.deepEqual(result.unresolved.map(({ expression }) => expression), ['port[method]']);
  assert.match(checkCoverageInvariants(result).join('\n'), /review\.ts:9 port\[method\]/);
  assert.deepEqual(result.rows.map(debtKey), ['event:fixture:static']);
});

test('conditional receiver branches carry IPC into direct registrations and structural parameters', () => {
  const result = scanDesktopFixture(`
    import { ipcMain, type WebContents } from 'electron';
    interface Port { on(name: string, cb: () => void): unknown }
    declare const local: Port, other: Port, flag: boolean, a: WebContents, b: WebContents;
    function install(port: Port) { port.on('fixture:conditional-event', () => {}); }
    install(flag ? local : (ipcMain));
    (flag ? ipcMain : local).on('fixture:direct', () => {});
    (flag ? a.ipc : b.ipc).on('fixture:window', () => {});
    const view = flag ? a.ipc : b.ipc;
    view.on('fixture:window-alias', () => {});
    (flag ? local : other).on('fixture:local', () => {});
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey).sort(), ['event:fixture:conditional-event', 'event:fixture:direct']);
  assert.deepEqual(result.rows.filter(isWindowClass).map(debtKey).sort(), ['event:fixture:window', 'event:fixture:window-alias']);
  assert.throws(() => checkDebtBaseline(result.rows, { channels: [] }), /event:fixture:conditional-event/);
});

test('opaque conditional forwarding reports the IPC branch but ignores a condition-only reference', () => {
  const result = scanDesktopFixture(`
    import { ipcMain } from 'electron';
    declare const flag: boolean, other: unknown;
    declare function use(port: unknown): void;
    use(flag ? (flag ? ipcMain : other) : other);
    use(ipcMain ? true : false);
  `);
  assert.deepEqual(result.unresolved.map(({ line, expression }) => [line, expression]), [[5, 'ipcMain']]);
});

test('conditional IPC survives an object property passed to a destructured parameter', () => {
  const result = scanDesktopFixture(`
    import { ipcMain } from 'electron';
    interface Events { on(name: string, cb: () => void): unknown }
    export function choose(flag: boolean, local: Events) {
      function install({ events }: { events: Events }) { events.on('fixture:r1-bag', () => {}); }
      install({ events: flag ? ipcMain : local });
    }
  `);
  assert.deepEqual(result.unresolved, []);
  assert.throws(() => checkDebtBaseline(result.rows, { channels: [] }), /event:fixture:r1-bag/);
});

test('conditional window and local receivers have the same scope through a const alias', () => {
  const result = scanDesktopFixture(`
    import { ipcMain, type WebContents } from 'electron';
    interface Events { on(name: string, cb: () => void): unknown }
    declare const wc: WebContents, local: Events, flag: boolean;
    (flag ? wc.ipc : local).on('fixture:direct', () => {});
    const view = flag ? wc.ipc : local;
    view.on('fixture:alias', () => {});
    const mixed = flag ? wc.ipc : ipcMain;
    mixed.on('fixture:mixed', () => {});
  `);
  assert.deepEqual(result.rows.filter(isWindowClass).map(debtKey).sort(), ['event:fixture:alias', 'event:fixture:direct']);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey), ['event:fixture:mixed']);
  assert.deepEqual(result.unresolved, []);
});

test('numeric indices and generic metadata keys on event ports exclude registration methods', () => {
  const result = scanDesktopFixture(`
    import type { IpcMain } from 'electron';
    type Events = Pick<IpcMain, 'on' | 'once'> & { name: string; label: string; [i: number]: string };
    function read<K extends 'name' | 'label'>(port: Events, i: number, key: K) { return [port[i], port[key]]; }
    function register<K extends 'on' | 'once'>(port: Events, key: K) { port[key]('fixture:event', () => {}); }
  `);
  assert.deepEqual(result.unresolved.map(({ line, expression }) => [line, expression]), [[5, 'port[key]']]);
});

test('patterned keys are unresolved only when a registration method matches', () => {
  const result = scanDesktopFixture(`
    import type { IpcMain } from 'electron';
    type Events = Pick<IpcMain, 'on' | 'once'> & {
      [key: \`meta:\${string}\`]: string;
      [key: Uppercase<string>]: string;
      [key: \`o\${string}\`]: IpcMain['on'];
    };
    function read<Key extends \`meta:\${string}\`>(port: Events, metadata: Key, upper: Uppercase<string>) {
      return [port[metadata], port[upper]];
    }
    function register(port: Events, method: \`o\${string}\`) { port[method]('fixture:event', () => {}); }
  `);
  assert.deepEqual(result.unresolved.map(({ expression }) => expression), ['port[method]']);
});

test('generic patterned keys use their possible instantiations for registration', () => {
  const result = scanDesktopFixture(`
    import { ipcMain, type IpcMain } from 'electron';
    type MetadataPort = Pick<IpcMain, 'on' | 'once'> & { [key: \`meta:\${string}\`]: string };
    function register<Part extends 'n' | 'nce'>(key: \`o\${Part}\`) {
      ipcMain[key]('fixture:registered-once', () => {});
    }
    register<'nce'>('once');
    function registerSuffix<Part extends 'o'>(suffix: \`\${Part}n\`) {
      ipcMain[suffix]('fixture:registered-on', () => {});
    }
    function registerMapped<Part extends 'ON' | 'ONCE'>(mapped: Lowercase<Part>) {
      ipcMain[mapped]('fixture:registered-mapped', () => {});
    }
    function readMixed<Part extends 'ON' | 'ONCE'>(port: MetadataPort, mixed: Lowercase<Part> | \`meta:\${string}\`) {
      return port[mixed];
    }
    function readMetadata<Part extends string, Upper extends 'META:ON' | 'META:ONCE'>(
      port: MetadataPort, metadata: \`meta:\${Part}\`, mapped: Lowercase<Upper>) {
      return [port[metadata], port[mapped]];
    }
  `);
  assert.deepEqual(result.unresolved.map(({ expression }) => expression), [
    'ipcMain[key]', 'ipcMain[suffix]', 'ipcMain[mapped]', 'port[mixed]',
  ]);
});

test('loading the coverage scanner produces no ambiguous module type warning', () => {
  const scanner = new URL('../host-channel-coverage.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(scanner)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /MODULE_TYPELESS_PACKAGE_JSON/);
});

test('proxy call entries incur debt even when the forwarding body stays unchanged', () => {
  const body = `
    function registerHostIpcProxies(opts: { entries?: readonly unknown[] }) {}
    const extra = { channel: 'review:proxy', ipcKind: 'invoke' } as const;
    const entries = [extra] as const;
    function installHostClientMode() { registerHostIpcProxies({ entries: [...entries] }); }
  `;
  const result = scanDesktopFixture(body, 'host-ipc-proxy.ts');
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey), ['invoke:review:proxy']);
  assert.ok(scanDesktopFixture(body + 'registerHostIpcProxies({ entries: load() });', 'host-ipc-proxy.ts').unresolved.length);
  assert.ok(scanDesktopFixture(body.replace('[extra] as const', '[extra]') + 'entries.push(load());', 'host-ipc-proxy.ts').unresolved.length);
});

test('proxy input lists and entries reject references outside their registration', () => {
  const source = `
    function registerHostIpcProxies(opts: { entries: unknown[] }) {}
    const entry = { channel: 'review:list', ipcKind: 'invoke' };
    const entries = [entry];
    registerHostIpcProxies({ entries });
    registerHostIpcProxies({ entries });
  `;
  const scan = extra => scanDesktopFixture(source + extra, 'host-ipc-proxy.ts').unresolved;
  assert.deepEqual(scan(''), []);
  for (const escape of [
    "const alias = entries; alias.push({ channel: 'review:alias-list', ipcKind: 'invoke' });",
    'const [first] = entries;',
    'const elsewhere = [...entries];',
    'const options = { other: entries };',
    'entries.concat([]);',
    'send(entry);',
  ]) assert.ok(scan(escape).length, escape);
});

test('structural IPC provenance survives two different interfaces and refuses opaque receivers', () => {
  const body = `
    import { ipcMain } from 'electron';
    interface Outer { handle(ch: string, cb: Function): void }
    interface Inner { handle(ch: string, cb: Function): void }
    function finish(last: Inner) { last.handle('review:inner', () => {}); }
    function forward(first: Outer) { finish(first); }
    forward(ipcMain);
  `;
  const result = scanDesktopFixture(body);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey), ['invoke:review:inner']);
  assert.ok(scanDesktopFixture(body.replace('finish(first)', 'opaque(first)') + 'declare function opaque(x: unknown): void;').unresolved.length);
  const namespace = scanDesktopFixture(body.replace("import { ipcMain } from 'electron'", "import * as electron from 'electron'").replace('forward(ipcMain)', 'forward(electron.ipcMain)'));
  assert.deepEqual(namespace.unresolved, []);
  assert.deepEqual(namespace.rows.filter(isDebt).map(debtKey), ['invoke:review:inner']);
  for (const receiver of ['(ipcMain)', 'ipcMain!', 'ipcMain satisfies Outer']) {
    const wrapped = scanDesktopFixture(body.replace('forward(ipcMain)', `forward(${receiver})`));
    assert.deepEqual(wrapped.unresolved, [], receiver);
    assert.deepEqual(wrapped.rows.filter(isDebt).map(debtKey), ['invoke:review:inner'], receiver);
  }
});

test('Electron namespace imports support direct, aliased and destructured IPC registrations', () => {
  const result = scanDesktopFixture(`
    import * as electron from 'electron';
    electron.ipcMain.handle('review:namespace', () => {});
    const port = electron.ipcMain;
    port.on('review:namespace-alias', () => {});
    const { ipcMain: registrar } = electron;
    interface Receiver { handle(channel: string, callback: Function): void }
    function install(receiver: Receiver) { receiver.handle('review:namespace-binding', () => {}); }
    install(registrar);
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey).sort(), [
    'event:review:namespace-alias', 'invoke:review:namespace', 'invoke:review:namespace-binding',
  ]);
});

test('Electron namespace values with untracked uses produce located unresolved entries', () => {
  for (const statement of [
    'consume(electron);',
    'const snapshot = { ...electron };',
    'const { ...snapshot } = electron;',
    'const alias = electron; consume(alias);',
    'const snapshot = { electron };',
    'declare const key: string; const value = electron[key];',
  ]) {
    const result = scanDesktopFixture(`import * as electron from 'electron';
declare function consume(value: unknown): void;
${statement}`);
    assert.ok(result.unresolved.some(entry => entry.file === main('review.ts') && entry.line === 3), statement);
  }
});

test('Electron namespace aliases and literal computed properties preserve registration provenance', () => {
  const result = scanDesktopFixture(`
    import * as electron from 'electron';
    const namespace = electron;
    const key = 'ipcMain' as const;
    namespace[key].handle('review:computed', () => {});
    const { [key]: port } = namespace;
    port.on('review:computed-binding', () => {});
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey).sort(), ['event:review:computed-binding', 'invoke:review:computed']);
});

test('inherited Electron prepend methods register IPC while ordinary event emitters do not', () => {
  const result = scanDesktopFixture(`
    import { ipcMain } from 'electron';
    declare const events: NodeJS.EventEmitter;
    events.prependListener('ordinary', () => {});
    ipcMain.prependListener('review:first', () => {});
    ipcMain.prependOnceListener('review:once', () => {});
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.map(debtKey).sort(), ['event:review:first', 'event:review:once']);
});

test('window receiver provenance follows parameters and shorthand fields at each call site', () => {
  const result = scanDesktopFixture(`
    import { ipcMain, type IpcMain, type WebContents } from 'electron';
    declare const wc: WebContents;
    const ipc = wc.ipc;
    const opts = { ipc };
    opts.ipc.handle('review:shorthand', () => {});
    function add(port: IpcMain, channel: string) { port.handle(channel, () => {}); }
    add(ipcMain, 'review:main');
    add(wc.ipc, 'review:param');
    function forward(channel: string, port: IpcMain) { add(port, channel); }
    forward('review:forward-main', ipcMain);
    forward('review:forward-window', wc.ipc);
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isWindowClass).map(debtKey).sort(), ['invoke:review:forward-window', 'invoke:review:param', 'invoke:review:shorthand']);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey).sort(), ['invoke:review:forward-main', 'invoke:review:main']);
});

test('forwarded receiver defaults keep explicit and implicit registrations separately classified', () => {
  const result = scanDesktopFixture(`
    import { ipcMain, type IpcMain, type WebContents } from 'electron';
    declare const wc: WebContents;
    declare function choosePort(): IpcMain;
    function add(port: IpcMain, channel: string) { port.handle(channel, () => {}); }
    function withDefault(channel: string, port: IpcMain = ipcMain) { add(port, channel); }
    function withUnknownDefault(channel: string, port: IpcMain = choosePort()) { add(port, channel); }
    withDefault('review:explicit-window', wc.ipc);
    withDefault('review:default-main');
    withDefault('review:undefined-main', undefined);
    withUnknownDefault('review:explicit-unknown-window', wc.ipc);
    withUnknownDefault('review:unknown-default');
  `);
  assert.deepEqual(result.unresolved, []);
  assert.deepEqual(result.rows.filter(isWindowClass).map(debtKey).sort(), ['invoke:review:explicit-unknown-window', 'invoke:review:explicit-window']);
  assert.deepEqual(result.rows.filter(isDebt).map(debtKey).sort(), ['invoke:review:default-main', 'invoke:review:undefined-main', 'invoke:review:unknown-default']);
  assert.throws(() => checkDebtBaseline(result.rows, { channels: [] }), /review:default-main/);
});

test('compatibility and device ownership apply only to the registered invoke key', () => {
  for (const rule of invokeOwnership) {
    const row = { channel: rule.key, file: main(rule.onlyModule ?? 'example.ts'), kind: 'invoke' };
    const expected = rule.sub ? `${rule.owner}:${rule.sub}` : rule.owner;
    assert.equal(owner(row), expected, rule.key);
    assert.notEqual(owner({ ...row, kind: 'event' }), expected, rule.key);
    assert.notEqual(owner({ ...row, kind: 'event', sync: true }), expected, rule.key);
    assert.notEqual(owner({ ...row, channel: rule.key + ':next' }), expected);
    if (rule.onlyModule) assert.notEqual(owner({ ...row, file: main('unrelated.ts') }), expected, rule.key);
    assert.equal(owner(row, new Set(['invoke:' + rule.key])), 'contract');
  }
});

test('a renderer consuming an old invoke invalidates compatibility ownership, including a destructured plugin method', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, 'renderer.ts');
  const source = [
    'declare const api: { pluginPublisher: { startInstalled(): void; cancel(id: string): void } };',
    'const { cancel: stop } = api.pluginPublisher;',
    'stop("transfer");',
    'const unrelated = { cancel() {}, bindRevoke() {} }; unrelated.cancel(); unrelated.bindRevoke();',
    'declare const ipc: { invoke(key: string): void; send(key: string): void };',
    'const key = "maker:" + "bot-delegation:cancel"; ipc.invoke(key); ipc.send(key);',
    'window.electronAPI.cancelOldDelegation();',
    'window.electronAPI.localDb.orcaWorkflows.getByLeadSession("lead");',
  ].join('\n');
  const program = virtualProgram(ts, { [file]: source });
  const checker = program.getTypeChecker();
  const preload = ts.createSourceFile('preload.ts',
    [
      'const bridge = { cancelOldDelegation: () => ipcRenderer.invoke("maker:bot-delegation:cancel"),',
      'getByLeadSession: (id: string) => ipcRenderer.invoke("local-db:orca-workflows:get-by-lead", id) }',
    ].join('\n'),
    ts.ScriptTarget.ESNext, true);
  const { constValues } = createConstResolver(checker);
  const methods = preloadOwnershipMethods(ts, [preload], constValues);
  const sourceFile = program.getSourceFile(file);
  const localIssues = localContracts => localInvokeUses(ts, sourceFile, checker, constValues, methods, localContracts)
    .map(issue => issue.split(': 本机')[0]);
  const oldBridges = ['plugin-publisher:cancel', 'maker:bot-delegation:cancel', 'maker:bot-delegation:cancel'];
  const leadTeam = 'local-db:orca-workflows:get-by-lead';
  assert.deepEqual(localIssues(), [...oldBridges, leadTeam]);
  assert.deepEqual(localIssues(new Set([leadTeam])), oldBridges);
});

test('registerMakerIpc wires the retired bot delegation registrar once', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, main('maker-ipc/register.ts'));
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const registrarImport = source.statements.find(statement => ts.isImportDeclaration(statement)
    && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === './retiredBotDelegationIpc.js');
  const bindings = registrarImport?.importClause?.namedBindings;
  assert.ok(bindings && ts.isNamedImports(bindings), 'the production entry imports the retired delegation registrar');
  const registrar = bindings.elements.find(binding => (binding.propertyName ?? binding.name).text === 'registerRetiredBotDelegationIpc');
  assert.ok(registrar, 'the production entry imports the registrar function');
  const entry = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'registerMakerIpc');
  assert.ok(entry?.body, 'the production entry has a function body');
  const calls = entry.body.statements.filter(statement => ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression) && ts.isIdentifier(statement.expression.expression)
    && statement.expression.expression.text === registrar.name.text && statement.expression.arguments.length === 0);
  assert.equal(calls.length, 1, 'registerMakerIpc must call the retired delegation registrar exactly once');
});

function readConnectedDeviceInvokes(editSource = (_file, text) => text) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const options = { noResolve: true, noLib: true, types: [], allowJs: true,
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const host = ts.createCompilerHost(options, true);
  const read = host.readFile;
  host.readFile = file => {
    const text = read(file);
    return text === undefined ? undefined : editSource(path.relative(root, file).split(path.sep).join('/'), text.replace(/\r\n/g, '\n'), ts);
  };
  const program = ts.createProgram(deviceRouteFiles.map(file => path.join(root, file)), options, host);
  return connectedDeviceInvokes(ts, file => program.getSourceFile(path.join(root, file)),
    createConstResolver(program.getTypeChecker()).constValues);
}

test('device ownership requires the production factory port, shared handler and matching HTTP implementation', () => {
  const changes = new Map([
    ['apps/host/src/main.ts', ['remoteWorker: request =>', 'unusedWorker: request =>']],
    ['apps/desktop/src/main/maker-ipc/orcaTeamUiHandlers.ts', ['registry.handle(MAKER_INVOKE.TEAM_END', 'registry.handle("other-team-action"']],
    ['apps/host/src/service.mjs', ['await deps.modelGroups.routeNote(', 'await deps.modelGroups.otherAction(']],
    ['apps/host/src/device-link.ts', ['registry.register(ORCA_REMOTE_WORKER_BRIDGE_CHANNEL', 'registry.register("other-bridge"']],
  ]);
  const connected = readConnectedDeviceInvokes((file, text) => {
    const edit = changes.get(file);
    if (!edit) return text;
    assert.ok(text.includes(edit[0]), edit[0]);
    return text.replace(edit[0], edit[1]);
  });
  assert.deepEqual([...connected].sort(), ['local-db:history:messages', 'local-db:history:query', 'local-db:messages:view-intent',
    'local-db:orca-workflows:get-by-lead', 'local-db:sessions:delete-status:v1',
    'maker:apply-new-maker-draft-pref', 'maker:apply-new-maker-worktree-pref', 'maker:get-new-maker-defaults',
    'maker:orca:remote-worker:worktree:v1',
    'maker:remote-resources:get', 'maker:remote-resources:invoke', 'maker:remote-resources:list', 'maker:remote-resources:manifest',
    'maker:worker:idle', 'maker:worker:list']);
});

test('each device-link route loses ownership when its own guard or implementation goes', () => {
  const intact = readConnectedDeviceInvokes();
  for (const [key, file, from, to] of [
    ['maker:remote-resources:list', 'apps/host/src/device-link.ts', 'resources.list(context, request)', 'resources.get(context, request)'],
    ['maker:remote-resources:invoke', 'apps/host/src/device-link.ts', 'remoteResourceContext(REMOTE_RESOURCE_INVOKE_CHANNEL)', 'remoteResourceContext(REMOTE_RESOURCE_GET_CHANNEL)'],
    ['local-db:history:messages', 'apps/host/src/device-link.ts', 'assertSameAccountHistoryAccess();\n    return readRemoteHistory', 'return readRemoteHistory'],
    ['local-db:messages:view-intent', 'apps/host/src/device-link.ts', '?.historyView?.setExpanded(keys)', '?.historyView?.toString()'],
    ['local-db:history:query', 'apps/host/src/device-link.ts', 'return historyQuery.query(request);', 'return historyQuery.transport;'],
    ['local-db:history:query', 'apps/host/src/main.ts', 'dispatchHistoryQuery: productionOwner?.dispatchHistoryQuery,', 'dispatchHistoryQuery: undefined,'],
    ['maker:get-new-maker-defaults', 'apps/host/src/device-link.ts', 'await getHostNewMakerDefaults(kind)', 'await Promise.resolve(kind)'],
    ['maker:apply-new-maker-draft-pref', 'apps/host/src/device-link.ts', 'refuseWhileHeld();\n    const result = await applyHostNewMakerDraftPref', 'const result = await applyHostNewMakerDraftPref'],
    ['maker:orca:remote-worker:archive', 'apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts', '    archive: (raw', '    archived: (raw'],
    ['maker:orca:remote-worker:models', 'apps/desktop/src/main/maker-ipc/orcaRemoteWorkerHost.ts', '    models: createRemoteWorkerModelsHandler', '    model: createRemoteWorkerModelsHandler'],
    ['maker:orca:remote-worker:worktree:v1', 'apps/host/src/device-link.ts',
      "throwIpcError('UNSUPPORTED_CAPABILITY', 'This execution host does not support remote Worker worktrees')",
      "throwIpcError('INTERNAL', 'This execution host does not support remote Worker worktrees')"],
  ]) {
    assert.ok(intact.has(key), key);
    const remaining = readConnectedDeviceInvokes((path, text) => {
      if (path !== file) return text;
      assert.ok(text.includes(from), `${key}: ${from}`);
      return text.replace(from, to);
    });
    const expected = new Set(intact);
    expected.delete(key);
    assert.deepEqual([...remaining].sort(), [...expected].sort(), key);
  }
});

test('removing only the production worker bridge binding invalidates its device ownership', () => {
  const bridge = 'maker:orca:remote-worker:bridge';
  const intact = readConnectedDeviceInvokes();
  assert.ok(intact.has(bridge));
  const remaining = readConnectedDeviceInvokes((file, text, ts) => {
    if (file !== 'apps/host/src/main.ts') return text;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
    const binding = findBinding(source);
    function findBinding(node) {
      if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
        && node.expression.expression.getText(source) === 'ownerOrca.bindRemoteWorkerBridge') return node;
      return ts.forEachChild(node, findBinding);
    }
    assert.ok(binding);
    return text.slice(0, binding.getStart(source)) + text.slice(binding.end);
  });
  intact.delete(bridge);
  assert.deepEqual(remaining, intact);
});

function shardRepository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-shards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const write = (rel, value) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const commit = label => {
    git('add', '.');
    git('commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', 'core.autocrlf', 'false');
  git('config', 'maintenance.auto', 'false');
  git('config', 'gc.auto', '0');
  const rows = new Map();
  for (let i = 0; i < 8; i++) {
    const kind = i === 0 ? 'event' : 'invoke';
    const channel = 'model-test:' + Math.max(1, i);
    rows.set(kind + ':' + channel, '| `' + channel + '` | ' + kind + ' | A | — | 0 | `test.ts` |');
  }
  const doc = '# Host 通道覆盖清单（脚本生成）\n' + [...rows.values()].join('\n') + '\n';
  const seed = JSON.stringify({ channels: [...rows.keys()] });
  write(DOC_REL_PATH, doc);
  write(DEBT_BASELINE_REL_PATH, seed);
  const legacy = commit('seed');
  const sha = s => createHash('sha256').update(s).digest('hex');
  const paths = [...rows.keys()].map(key => shardPath(key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)));
  write(formatPath, JSON.stringify({ version: 2, debt: sha(seed), document: sha(doc), routing: sha(paths.join('\n')) }));
  const reconcile = (current, options) => reconcileShards(root, current,
    new Set([...current].filter(([, row]) => row.includes(' | A |')).map(([key]) => key)), options);
  reconcile(rows, { base: legacy, checkOnly: true });
  const base = commit('cutover');
  return { root, git, rows, seed, write, commit, base, reconcile };
}

test('read-only reconciliation detects new debt alongside unresolved registrations', t => {
  const { root, base } = shardRepository(t);
  const summary = {
    rows: [{ kind: 'invoke', channel: 'extra', category: 'A', sites: ['test.ts'], used: 0 }],
    unresolved: [{ file: 'test.ts', line: 1, expression: 'dynamic' }],
  };
  assert.match(checkCoverageInvariants(summary)[0], /unresolved IPC/);
  assert.throws(() => handleCoverageFiles(summary, { root, base, checkOnly: true }), /New or revived Host debt: invoke:extra/);
});

test('shard accounting rejects new debt, changed seeds, stale rows, missing registration and incorrect domain', t => {
  const { root, rows, write, seed, commit, base, reconcile } = shardRepository(t);
  const [event, invoke] = rows.keys();
  const changed = new Map(rows).set(invoke, rows.get(invoke).replace(' | A |', ' | contract |'));
  const check = (r = rows, ref = base) => reconcile(r, { base: ref, checkOnly: true });
  const rejected = (current, error, ref = base, checkOnly = true) => {
    const input = JSON.stringify({ root, rows: [...current], debts: [...current].filter(([, row]) => row.includes(' | A |')).map(([key]) => key), base: ref, checkOnly });
    const module = new URL('../host-channel-shards.mjs', import.meta.url).href;
    const probe = `import { reconcileShards } from ${JSON.stringify(module)};
      import { readFileSync } from 'node:fs';
      const {root, rows, debts, ...options} = JSON.parse(readFileSync(0));
      reconcileShards(root, new Map(rows), new Set(debts), options);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { input, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  };
  rejected(new Map(changed).set('invoke:extra', rows.get(event)), /New or revived/);
  write(DEBT_BASELINE_REL_PATH, seed.replace(event, 'invoke:extra'));
  rejected(rows, /Frozen/);
  write(DEBT_BASELINE_REL_PATH, seed);
  const missing = new Map(rows);
  missing.delete(event);
  rejected(missing, /Explicit registration retirement/, base, false);
  rejected(changed, /Stale or missing/);
  rejected(rows, /unavailable-commit/, 'unavailable-commit');
  reconcile(changed, { base });
  const rel = shardPath('invoke', 'model-test:1');
  const file = path.join(root, rel), wrong = rel.replace('/models/', '/sessions/');
  const raw = fs.readFileSync(file, 'utf8');
  write(wrong, raw);
  rejected(changed, /Invalid shard/);
  fs.unlinkSync(file);
  rejected(changed, /Invalid shard/);
  fs.unlinkSync(path.join(root, wrong));
  write(rel, raw);
  check(changed);
  const retired = commit('retired');
  fs.unlinkSync(file);
  rejected(rows, /New or revived/, retired);
  rejected(changed, /Stale or missing/, retired);
});

test('eight independent retirements merge pairwise and together without changing the inventory seeds', t => {
  const { git, rows, commit, base, reconcile } = shardRepository(t);
  const final = new Map(rows), branches = [];
  for (const [key, row] of rows) {
    const name = 'mount-' + branches.length;
    git('switch', '-qc', name, base);
    const migrated = row.replace(' | A |', ' | contract |');
    const current = new Map(rows).set(key, migrated);
    reconcile(current, { base });
    commit(name);
    branches.push(name);
    final.set(key, migrated);
  }
  let pairs = 0;
  for (const [i, first] of branches.entries()) {
    for (const next of branches.slice(i + 1)) {
      git('merge-tree', '--write-tree', first, next);
      pairs++;
    }
  }
  assert.equal(pairs, 28);
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-edit', ...branches);
  assert.deepEqual(reconcile(final, { base, checkOnly: true }).channels, []);
  assert.equal(git('diff', '--name-only', base, 'HEAD', '--', DOC_REL_PATH, DEBT_BASELINE_REL_PATH, formatPath), '');
  assert.equal(git('diff', '--name-only', base, 'HEAD').split('\n').length, 8);
  const mergedTree = git('rev-parse', 'HEAD^{tree}');
  git('switch', '-qc', 'single-pass', base);
  reconcile(final, { base });
  commit('all eight in one generation');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), mergedTree);
});

test('the Pack C format repair preserves frozen inputs and precedes the first retirement', t => {
  const { root, write, commit } = shardRepository(t);
  const frozen = name => fs.readFileSync(new URL('../../' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const document = frozen(DOC_REL_PATH), seed = frozen(DEBT_BASELINE_REL_PATH);
  const repaired = frozen(formatPath);
  const original = {
    version: 2, document: 'b253a40a81848f6940e8aea47ff5d1e9348add57da99d968bd8110d20a838b65',
    debt: '83d10d2edc32a5cc8a7d693ee80095af7f539693613960dd061d96b8ea542715',
    routing: '8f0089c7417e4d862606c6458f640a984670eb1249c6541aed23dd01f21716cc',
  };
  const encode = value => JSON.stringify(value, null, 2) + '\n';
  write(DOC_REL_PATH, document);
  write(DEBT_BASELINE_REL_PATH, seed);
  write(formatPath, encode(original));
  const base = commit('Pack C seeds with pre-merge format');
  const rows = new Map([...document.matchAll(/^(\| `([^`]+)` \| (invoke|event) \| .*\|)$/gm)]
    .map(([, line, channel, kind]) => [kind + ':' + channel, line]));
  const debt = new Set(JSON.parse(seed).channels);
  const check = (ref = base, current = rows, debts = debt, checkOnly = true) =>
    reconcileShards(root, current, debts, { base: ref, checkOnly });
  write(formatPath, repaired);
  assert.deepEqual(check().channels, [...debt]);
  for (const [file, bytes] of [[DOC_REL_PATH, document], [DEBT_BASELINE_REL_PATH, seed]]) {
    write(file, bytes.replaceAll('\n', '\r\n'));
    assert.throws(() => check(), /Frozen channel inventory/);
    write(file, bytes);
  }
  assert.throws(() => check(base, rows, new Set([...debt, 'invoke:unexpected'])), /New or revived/);
  const key = [...debt].find(id => rows.get(id)?.includes(' | A（'));
  assert.ok(key);
  const reduced = new Set(debt);
  reduced.delete(key);
  const changed = new Map(rows).set(key, rows.get(key).replace(/ \| A（[^|]+ \| /, ' | W | '));
  assert.throws(() => check(base, changed, reduced, false), /cannot change channels/);
  const channel = key.slice(key.indexOf(':') + 1), kind = key.slice(0, key.indexOf(':'));
  const shard = shardPath(kind, channel);
  write(shard, encode({ kind, channel, row: rows.get(key), retiredDebt: false }));
  assert.throws(() => check(base, rows, debt, false), /cannot change channels/);
  fs.unlinkSync(path.join(root, shard));
  write(formatPath, encode({ ...original, debt: JSON.parse(repaired).debt }));
  const other = commit('different predecessor');
  write(formatPath, repaired);
  assert.throws(() => check(other), /Frozen channel inventory/);
  const fixed = commit('repair');
  check(fixed, changed, reduced, false);
  assert.deepEqual(check(fixed, changed, reduced).channels, [...reduced]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, shard))).retiredDebt, true);
});

test('alignment repair moves only the four published contract rows and keeps every debt', t => {
  const { root, write, commit } = shardRepository(t);
  const frozen = name => fs.readFileSync(new URL('../../' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const document = frozen(DOC_REL_PATH), seed = frozen(DEBT_BASELINE_REL_PATH);
  const channels = ['apply', 'pending', 'plan', 'undo'].map(name => 'model-groups:alignment-' + name);
  const moved = channels.map(channel => '| `' + channel + '` | invoke | contract | — | 0 | `model-groups/ipc.ts` |');
  const damaged = document.replace(/^\| `model-groups:apply-switch-offer`/m, moved.join('\n') + '\n$&');
  write(DOC_REL_PATH, damaged);
  write(formatPath, frozen(formatPath));
  write(DEBT_BASELINE_REL_PATH, seed);
  const base = commit('four rows written to frozen table');
  const rows = new Map([...damaged.matchAll(/^(\| `([^`]+)` \| (invoke|event) \| .*\|)$/gm)]
    .map(([, line, channel, kind]) => [kind + ':' + channel, line]));
  const debt = new Set(JSON.parse(seed).channels);
  const run = (current = rows, debts = debt, checkOnly = false, ref = base) =>
    reconcileShards(root, current, debts, { base: ref, checkOnly });
  assert.throws(() => run(), /Frozen channel inventory/);
  write(DOC_REL_PATH, document);
  assert.throws(() => run(rows, debt, true), /missing channel shard/);
  const key = 'invoke:' + channels[0];
  const incomplete = new Map(rows);
  incomplete.delete(key);
  for (const changed of [incomplete, new Map(rows).set(key, moved[1]), new Map(rows).set('invoke:extra', moved[0])]) {
    assert.throws(() => run(changed), /Alignment relocation/);
  }
  assert.throws(() => run(rows, new Set([...debt, 'invoke:extra'])), /New or revived/);
  assert.throws(() => run(rows, new Set([...debt].slice(1))), /Alignment relocation/);
  write(DOC_REL_PATH, document + '\n');
  assert.throws(() => run(), /Frozen channel inventory/);
  write(DOC_REL_PATH, document);
  assert.deepEqual(run().channels, [...debt]);
  assert.deepEqual(run(rows, debt, true).channels, [...debt]);
  for (const [i, channel] of channels.entries()) {
    const shard = JSON.parse(fs.readFileSync(path.join(root, shardPath('invoke', channel)), 'utf8'));
    assert.deepEqual(shard, { kind: 'invoke', channel, row: moved[i], retiredDebt: false });
  }
  const repaired = commit('relocate contract rows');
  assert.deepEqual(run(rows, debt, true, repaired).channels, [...debt]);
  write(DOC_REL_PATH, damaged);
  assert.throws(() => run(rows, debt, true, repaired), /Frozen channel inventory/);
});

const desktopDeviceInvokes = [
  ['device-link/ipc.ts', 'plugin-oauth', ['assist', 'device-code', 'submit-connection', 'submit-secret',
    'submit-input', 'open-input-picture', 'answer-input-picture']],
  ['device-link/directLink.ts', 'agent-net-rtc:host', ['event']],
  ['device-link/directLink.ts', 'direct-link:host', ['event', 'register']],
  ['device-link/filePeer.ts', 'file-peer:host', ['register', 'invoke', 'read', 'write', 'reply', 'closed']],
].flatMap(([module, prefix, names]) => names.map(name => ({
  channel: prefix + ':' + name, file: main(module), kind: 'invoke', line: 1,
})));

test('Desktop device invokes require the exact channel, registrar module and kind', () => {
  for (const row of desktopDeviceInvokes) {
    const { channel } = row;
    assert.equal(owner(row), 'B', channel);
    assert.match(classify(row, contract).reason, /设备身份/);
    assert.equal(owner({ ...row, channel: channel + '-other' }), 'A', channel);
    assert.equal(owner({ ...row, kind: 'event' }), 'A', channel);
    assert.equal(owner({ ...row, file: main('unrelated/ipc.ts') }), 'A', channel);
    assert.equal(owner(row, new Set(['invoke:' + channel])), 'contract', channel);
  }
  const row = desktopDeviceInvokes[0];
  const registrations = [row, { ...row, file: main('other.ts') }];
  assert.equal(summarize({ registrations, contract, unresolved: [] }).rows[0].category, 'A');
});

test('metered host traffic retains its original owner while drag redemption and revoke-consent use module-scoped ownership', () => {
  for (const [channel, file, kind = 'invoke'] of [
    ['agent-net-rtc:host:traffic', 'device-link/directLink.ts'],
    ['direct-link:host:traffic', 'device-link/directLink.ts'],
    ['file-peer:host:traffic', 'device-link/filePeer.ts'],
  ]) assert.equal(owner({ channel, file: main(file), kind }), 'A', channel);

  const drag = { channel: 'maker:redeem-composer-attachment-drag', file: main('mcp-apps/ipc.ts'), kind: 'invoke', line: 1 };
  const dragRow = { ...drag, ...classify(drag, contract) };
  assert.equal(owner(drag), 'C:two-phase');
  assert.equal(isHostWork(dragRow), true);
  assert.equal(isDebt(dragRow), true);
  assert.equal(isWindowClass(dragRow), false);
  assert.equal(summarize({ registrations: [drag, { ...drag, file: main('other.ts') }], contract, unresolved: [] }).rows[0].category, 'A');

  const revoke = { channel: 'maker:project-automation:revoke-consent', file: main('maker-ipc/project-automation.ts'), kind: 'invoke', line: 1 };
  const revokeRow = { ...revoke, ...classify(revoke, contract) };
  assert.equal(owner(revoke), 'legacy');
  assert.equal(isHostWork(revokeRow), false);
  assert.equal(isDebt(revokeRow), false);
  assert.equal(isWindowClass(revokeRow), false);
  assert.equal(summarize({ registrations: [revoke, { ...revoke, file: main('other.ts') }], contract, unresolved: [] }).rows[0].category, 'A');

  const root = fileURLToPath(new URL('../../', import.meta.url));
  const ts = createRequire(path.join(root, 'apps/desktop/package.json'))('typescript');
  const file = path.join(root, 'renderer-revoke.ts');
  const program = virtualProgram(ts, { [file]: [
    'window.electronAPI.maker.projectAutomation.revokeConsent("/repo");',
    'declare const ipc: { invoke(key: string): void };',
    'ipc.invoke("maker:project-automation:revoke-consent");',
  ].join('\n') });
  const checker = program.getTypeChecker();
  const preload = ts.createSourceFile('preload.ts',
    'const projectAutomation = { revokeConsent: (dir: string) => ipcRenderer.invoke("maker:project-automation:revoke-consent", { workingDir: dir }) };',
    ts.ScriptTarget.ESNext, true);
  const { constValues } = createConstResolver(checker);
  const methods = preloadOwnershipMethods(ts, [preload], constValues);
  assert.deepEqual(
    localInvokeUses(ts, program.getSourceFile(file), checker, constValues, methods).map(issue => issue.split(': 本机')[0]),
    ['maker:project-automation:revoke-consent', 'maker:project-automation:revoke-consent'],
  );

  const syntheticRows = [
    ...invokeOwnership.map(rule => ({ kind: 'invoke', channel: rule.key, category: rule.localContract ? 'contract' : rule.owner, sub: rule.localContract ? undefined : rule.sub })),
    { kind: 'invoke', channel: 'maker:orca-saved-teams:get', category: 'contract' },
    { kind: 'invoke', channel: 'maker:orca-saved-teams:apply', category: 'contract' },
  ];
  const allowlistIssues = allowlist => checkInvokeOwnership(ts, syntheticRows, () => preload, [], checker, constValues, allowlist)
    .filter(issue => issue.includes('白名单'));
  assert.deepEqual(allowlistIssues(new Set(['maker:project-automation:revoke-consent', 'maker:bot-delegation:cancel'])), []);
  assert.deepEqual(allowlistIssues(new Set(['maker:redeem-composer-attachment-drag'])),
    ['invoke:maker:redeem-composer-attachment-drag: 两段式发起窗通道禁止加入设备白名单']);
  assert.deepEqual(allowlistIssues(new Set(['app:cindy-make-merge'])),
    ['invoke:app:cindy-make-merge: 设备白名单允许旧桥，须复核远端处理器']);
});

test('the real ghost development entry requires the unpackaged Electron app in every registration', () => {
  const file = 'cindy-brain/index.ts', channel = 'ghosts:dev-runtime';
  const source = fs.readFileSync(new URL('../../' + main(file), import.meta.url), 'utf8');
  const category = text => scanDesktopFixture(text, file).rows.find(row => row.channel === channel)?.category;
  assert.equal(category(source), 'B');
  const imports = "import { app, ipcMain } from 'electron';\n";
  const call = "ipcMain.handle('ghosts:dev-runtime', () => {});";
  const guarded = 'if (!app.isPackaged) { ' + call + ' }';
  for (const body of [call, 'if (app.isPackaged) { ' + call + ' }',
    'if (!app.isPackaged) {} else { ' + call + ' }', guarded + call, call + guarded,
    '{ const app = { isPackaged: false }; ' + guarded + ' }']) {
    assert.equal(category(imports + body), 'A', body);
  }
  const row = { file: main(file), channel, developmentOnly: true };
  assert.equal(owner({ ...row, kind: 'event' }), 'A');
  assert.equal(owner({ ...row, file: main('other.ts') }), 'A');
  assert.equal(owner({ ...row, channel: channel + '-other' }), 'A');
});

test('the real ghost-pipe:ping and ghost-pipe:send entries require the attached-mode ownership guard', () => {
  const file = 'cindy-brain/index.ts';
  const source = fs.readFileSync(new URL('../../' + main(file), import.meta.url), 'utf8');
  const scanned = scanDesktopFixture(source, file).rows;
  const imports = "import { ipcMain } from 'electron';\n"
    + "import { isHostClientMode } from '../host-client-mode.js';\n"
    + "import { assertEmbeddedPluginPipeOwner } from './pluginPipeOwnershipCore.js';\n";
  for (const channel of ['ghost-pipe:ping', 'ghost-pipe:send']) {
    assert.equal(scanned.find(row => row.channel === channel)?.category, 'B', channel);
    const category = text => scanDesktopFixture(text, file).rows.find(row => row.channel === channel)?.category;
    const guarded = `ipcMain.handle('${channel}', () => { assertEmbeddedPluginPipeOwner(isHostClientMode()); return { ok: true }; });`;
    assert.equal(category(imports + guarded), 'B', channel);
    for (const body of [
      `ipcMain.handle('${channel}', () => ({ ok: true }));`,
      `ipcMain.handle('${channel}', () => { assertEmbeddedPluginPipeOwner(false); return { ok: true }; });`,
      `ipcMain.handle('${channel}', () => { const x = 1; assertEmbeddedPluginPipeOwner(isHostClientMode()); return x; });`,
      `${guarded}\nipcMain.handle('${channel}', () => ({ ok: true }));`,
      '{ const isHostClientMode = () => false; ' + guarded + ' }',
      '{ const assertEmbeddedPluginPipeOwner = () => {}; ' + guarded + ' }',
    ]) {
      assert.equal(category(imports + body), 'A', `${channel}: ${body}`);
    }
    const row = { file: main(file), channel, embeddedPluginPipeOnly: true };
    assert.equal(owner({ ...row, kind: 'event' }), 'A', channel);
    assert.equal(owner({ ...row, file: main('other.ts') }), 'A', channel);
    assert.equal(owner({ ...row, channel: 'ghost-pipe:other' }), 'A', channel);
  }
  const realWithoutSendGuard = source.replace(
    /ipcMain\.handle\('ghost-pipe:send', async \(event, payload: unknown\) => \{\r?\n\s*assertEmbeddedPluginPipeOwner\(isHostClientMode\(\)\);/,
    "ipcMain.handle('ghost-pipe:send', async (event, payload: unknown) => {",
  );
  assert.notEqual(realWithoutSendGuard, source);
  assert.equal(scanDesktopFixture(realWithoutSendGuard, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const wrappedSend = 'function pluginCommand(_target: unknown, fn: (...a: unknown[]) => unknown) { return (...a: unknown[]) => fn(...a); }\n'
    + "function registerPluginInteraction(target: unknown, reg: (r: { handle(key: 'ghost-pipe:send', listener: () => unknown): void }) => void) { reg({ handle: (key, listener) => ipcMain.handle(key, pluginCommand(target, async (e, ...a) => listener(e, ...a))) }); }\n"
    + "registerPluginInteraction(() => undefined, reg => { reg.handle('ghost-pipe:send', async () => { assertEmbeddedPluginPipeOwner(isHostClientMode()); return { ok: true }; }); });";
  assert.equal(scanDesktopFixture(imports + wrappedSend, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'B');
  const unguardedWrappedSend = wrappedSend.replace('assertEmbeddedPluginPipeOwner(isHostClientMode()); ', '');
  assert.equal(scanDesktopFixture(imports + unguardedWrappedSend, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const droppingPluginCommand = wrappedSend.replace('return (...a: unknown[]) => fn(...a);', 'return () => ({ ok: true });');
  assert.equal(scanDesktopFixture(imports + droppingPluginCommand, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const conditionalPluginCommand = wrappedSend.replace(
    'return (...a: unknown[]) => fn(...a);',
    'return (...a: unknown[]) => isHostClientMode() ? { ok: true } : fn(...a);',
  );
  assert.equal(scanDesktopFixture(imports + conditionalPluginCommand, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const earlyReturnPluginCommand = wrappedSend.replace(
    'return (...a: unknown[]) => fn(...a);',
    'return (...a: unknown[]) => { if (isHostClientMode()) return { ok: true }; return fn(...a); };',
  );
  assert.equal(scanDesktopFixture(imports + earlyReturnPluginCommand, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const reassignedListener = 'function pluginCommand(_target: unknown, fn: (...a: unknown[]) => unknown) { return (...a: unknown[]) => fn(...a); }\n'
    + "function registerPluginInteraction(target: unknown, reg: (r: { handle(key: 'ghost-pipe:send', listener: () => unknown): void }) => void) { reg({ handle: (key, listener) => { listener = () => ({ ok: true }); return ipcMain.handle(key, pluginCommand(target, async (e, ...a) => listener(e, ...a))); } }); }\n"
    + "registerPluginInteraction(() => undefined, reg => { reg.handle('ghost-pipe:send', async () => { assertEmbeddedPluginPipeOwner(isHostClientMode()); return { ok: true }; }); });";
  assert.equal(scanDesktopFixture(imports + reassignedListener, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
  const bypassingWrapper = "function registerBad(reg: (r: { handle(key: 'ghost-pipe:send', listener: () => unknown): void }) => void) { reg({ handle: (key, _listener) => ipcMain.handle(key, () => ({ ok: true })) }); }\n"
    + "registerBad(reg => { reg.handle('ghost-pipe:send', async () => { assertEmbeddedPluginPipeOwner(isHostClientMode()); return { ok: true }; }); });";
  assert.equal(scanDesktopFixture(imports + bypassingWrapper, file).rows.find(row => row.channel === 'ghost-pipe:send')?.category, 'A');
});

test('client reachability of the retired device debts is checked against recorded snapshots', () => {
  const report = name => JSON.parse(fs.readFileSync(new URL('../../docs/host/evidence/' + name, import.meta.url)));
  const client = report('channel-usage-client-login.json'), embedded = report('channel-usage-mock-tour.json');
  const registrations = [...desktopDeviceInvokes, { file: main('cindy-brain/index.ts'), channel: 'ghosts:dev-runtime',
    kind: 'invoke', line: 1, developmentOnly: true }];
  const inventory = { registrations, contract, unresolved: [] };
  const healthy = summarize(inventory, embedded, client);
  assert.equal(healthy.totals.B, 17);
  assert.deepEqual(checkCoverageInvariants(healthy), []);
  const missing = 'plugin-oauth:assist';
  assert.ok(client.registered.invoke.includes(missing) && embedded.registered.invoke.includes(missing));
  const missingClient = { ...client, registered: { ...client.registered,
    invoke: client.registered.invoke.filter(key => key !== missing) } };
  assert.match(checkCoverageInvariants(summarize(inventory, embedded, missingClient)).join('\n'), /invoke:plugin-oauth:assist/);
});

test('client startup registers the window session model preference receipt before a snapshot can observe it', () => {
  const ts = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('typescript');
  const startup = `
    const registerMakerIpcsAfterSplash = () => { if (hostClientMode) return; };
    function installHostClientMode() {
      const receipt = createSessionPreferenceWindow(ipcMain);
      if (otherMode) registerConditional();
      const deferred = () => registerDeferred();
      return true;
    }`;
  const invoked = 'const installed = hostClientMode && installHostClientMode();';
  const registrars = text => clientModeRegistrars(ts.createSourceFile('bootstrap.ts', text, ts.ScriptTarget.Latest, true));
  const row = { channel: 'maker:sync-session-model-pref', kind: 'event', enclosing: 'createSessionPreferenceWindow',
    file: main('host-platform/session-model-preference.desktop.ts') };
  assert.equal(owner(row), 'W');
  assert.equal(owner({ ...row, kind: 'invoke' }), 'A');
  assert.equal(owner({ ...row, file: main('irrelevant.ts') }), 'A');
  const embedded = { registered: { invoke: [], event: [row.channel] } };
  const client = { registered: { invoke: [], event: [] } };
  assert.equal(clientBehavior(row, client, embedded, registrars(startup)), 'dropped');
  const calls = registrars(startup + invoked);
  assert.deepEqual([...calls], [row.enclosing]);
  assert.equal(clientBehavior(row, client, embedded, calls), 'local-source');
});
