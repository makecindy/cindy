import assert from 'node:assert/strict';

const sources = [
  { deviceId: 'mbp', name: 'MacBook Pro', platform: 'darwin', online: true, lastSeenAt: null },
  { deviceId: 'office', name: 'Office PC', platform: 'win32', online: true, lastSeenAt: null, unavailable: 'remote-control-off' },
  { deviceId: 'old', name: 'Mac mini (old)', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
];

const consent = (ghostId, name, hosts) => ({
  kind: 'install',
  ghostId,
  name,
  version: '2.1.0',
  permissions: hosts.map((host) => ({ key: `network:${host}`, kind: 'network', labelKey: 'networkHost', labelArgs: { host } })),
});

const plugin = (ghostId, name, extra = {}) => ({
  key: `plugin:_root:${ghostId}`,
  state: 'ready',
  ghostId,
  name,
  version: '2.1.0',
  namespace: null,
  pluginId: `plg_${ghostId}`,
  source: 'market',
  marketName: null,
  enabledOnSource: true,
  consent: null,
  ...extra,
});

const plan = {
  planId: 'fixture-plan',
  userMemory: { key: 'user-memory', state: 'ready' },
  source: { deviceId: 'mbp', name: 'MacBook Pro', platform: 'darwin' },
  createdAt: 0,
  plugins: [
    plugin('gmail', 'Gmail', { consent: consent('gmail', 'Gmail', ['gmail.googleapis.com']) }),
    plugin('calendar', 'Calendar Sync', { enabledOnSource: false, consent: consent('calendar', 'Calendar Sync', ['www.googleapis.com']) }),
    plugin('design-kit', 'Design Kit', { source: 'custom-market', marketName: 'Team Market', pluginId: 'custom:Team%20Market/design-kit' }),
    plugin('local-notes', 'Local Notes', { state: 'unavailable', reason: 'local-only', source: 'manual', pluginId: null }),
    plugin('retired', 'Retired Helper', { state: 'unavailable', reason: 'not-in-catalog' }),
    plugin('github', 'GitHub', { state: 'present' }),
  ],
  skills: [
    { key: 'skill:release-notes', state: 'ready', name: 'release-notes', version: '1.2.0', catalogScope: 'market', enabledOnSource: true },
    { key: 'skill:team-review', state: 'ready', name: 'team-review', version: '0.4.0', catalogScope: 'team', enabledOnSource: true },
    { key: 'skill:my-notes', state: 'ready', name: 'my-notes', version: null, catalogScope: null, enabledOnSource: true, localTransfer: true },
    { key: 'skill:conflict-notes', state: 'kept', name: 'conflict-notes', version: '1.0.0', catalogScope: 'market', enabledOnSource: true },
  ],
  settings: [
    { key: 'settings:appearance', id: 'appearance', changeCount: 3, keptCount: 0, state: 'ready' },
    { key: 'settings:appShortcuts', id: 'appShortcuts', changeCount: 2, keptCount: 0, state: 'ready' },
    { key: 'settings:collaboration', id: 'collaboration', changeCount: 2, keptCount: 1, state: 'ready' },
    { key: 'settings:gitSafety', id: 'gitSafety', changeCount: 0, keptCount: 1, state: 'kept' },
    { key: 'settings:memory', id: 'memory', changeCount: 0, keptCount: 0, state: 'present' },
  ],
  rendererPrefs: {
    key: 'renderer-prefs',
    state: 'ready',
    values: { theme: 'dark', language: 'zh-CN', 'chat.sendShortcutPreference': 'cmdEnter' },
  },
  providers: [
    { key: 'provider:openrouter', state: 'ready', provider: { id: 'openrouter', name: 'OpenRouter', auth: 'apiKey', config: { id: 'openrouter', name: 'OpenRouter', runtimes: {} } } },
    { key: 'provider:ollama', state: 'unavailable', reason: 'local-only', provider: { id: 'ollama', name: 'Ollama (local)', auth: 'none', config: { id: 'ollama', runtimes: {} } } },
  ],
  mcpServers: [
    { key: 'mcp:docs', state: 'ready', server: { id: 'docs', name: 'Team Docs', transport: 'http', url: 'https://mcp.example.com/docs', headers: {}, hasToken: true } },
    { key: 'mcp:local-tool', state: 'unavailable', reason: 'local-only', server: { id: 'local-tool', name: 'Local Tool MCP', transport: 'http', url: 'http://127.0.0.1:9877', headers: {}, hasToken: false } },
  ],
  builtinTools: [{ key: 'builtin-tool:browser', id: 'browser', enabled: true, state: 'ready' }],
  access: [
    { key: 'access:remote-control', id: 'remote-control', state: 'ready' },
    { key: 'access:keep-awake', id: 'keep-awake', state: 'ready' },
  ],
  secrets: {
    key: 'secrets',
    state: 'ready',
    items: [
      { kind: 'provider', ref: 'openrouter', name: 'OpenRouter' },
      { kind: 'mcp', ref: 'docs', name: 'Team Docs' },
      { kind: 'builtin', ref: 'brave', name: 'brave' },
      { kind: 'plugin', ref: 'plugin:_root:gmail', name: 'Gmail' },
    ],
  },
  sshHosts: [
    { key: 'ssh:web', id: 'web', displayName: 'web', hostname: 'web.example.com', port: 22, user: 'deploy', state: 'ready' },
    { key: 'ssh:build', id: 'build', displayName: 'Build server', hostname: '10.0.0.12', port: 2222, user: 'ci', state: 'ready' },
    { key: 'ssh:gpu', id: 'gpu', displayName: 'gpu', hostname: 'gpu.example.com', port: 22, user: 'me', state: 'present' },
  ],
  checklist: [
    { id: 'provider-key:openrouter', kind: 'provider-key', label: 'OpenRouter', ref: 'openrouter' },
    { id: 'provider-connection:openrouter', kind: 'provider-connection', label: 'OpenRouter', ref: 'openrouter' },
    { id: 'local-mcp:local-tool', kind: 'local-mcp', label: 'Local Tool MCP', ref: 'local-tool' },
    { id: 'mcp-token:docs', kind: 'mcp-token', label: 'Team Docs', ref: 'docs' },
    { id: 'im-channel:telegram', kind: 'im-channel', label: 'telegram', ref: 'telegram' },
    { id: 'im-channel:slack', kind: 'im-channel', label: 'slack', ref: 'slack' },
    { id: 'computer-use', kind: 'computer-use', label: 'computer', ref: 'computer' },
  ],
  unavailable: [],
};

const checklistAfter = [
  { id: 'plugin-setup:_root__gmail', kind: 'plugin-setup', label: 'Gmail', ref: '_root__gmail', details: ['Google account'] },
  ...plan.checklist.map((item) => (item.kind === 'provider-key' || item.kind === 'mcp-token' || item.kind === 'provider-connection' ? { ...item, done: true } : item)),
  { id: 'ssh-host:build', kind: 'ssh-host', label: 'Build server', ref: 'build' },
];

const applyResponse = {
  results: [
    { key: 'plugin:_root:gmail', outcome: 'done' },
    { key: 'plugin:_root:calendar', outcome: 'done' },
    { key: 'plugin:_root:design-kit', outcome: 'failed', code: 'MUTATION_CANCELLED' },
    { key: 'skill:release-notes', outcome: 'done' },
    { key: 'skill:team-review', outcome: 'done' },
    { key: 'skill:my-notes', outcome: 'done' },
    { key: 'settings:appearance', outcome: 'done' },
    { key: 'settings:appShortcuts', outcome: 'done' },
    { key: 'settings:collaboration', outcome: 'done' },
    { key: 'secrets', outcome: 'done' },
    { key: 'provider:openrouter', outcome: 'done' },
    { key: 'mcp:docs', outcome: 'done' },
    { key: 'ssh:web', outcome: 'done' },
    { key: 'ssh:build', outcome: 'failed', code: 'SSH_CONNECT_FAILED' },
  ],
  checklist: checklistAfter,
  handledKeys: ['provider:openrouter', 'mcp:docs'],
};

const waitForSource = {
  planId: 'fixture-plan',
  key: 'secrets',
  phase: 'running',
  completed: 7,
  total: 10,
  confirmCode: '482913',
  confirmDeadlineAt: Date.now() + 95_000,
};

const tools = [{ id: 'browser', name: 'Browser' }];

async function next(page, ui) {
  await page.getByRole('radio').first().check();
  await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).click();
  await page.getByText('Gmail', { exact: true }).first().waitFor();
}

const readyCount = [
  ...plan.plugins,
  ...plan.skills,
  ...plan.settings,
  plan.rendererPrefs,
  ...plan.providers,
  ...plan.mcpServers,
  ...plan.builtinTools,
  ...plan.access,
  plan.secrets,
  ...plan.sshHosts,
].filter((item) => item.state === 'ready').length;

async function start(page, ui) {
  const label = await ui.t('setupMigration.review.start', { count: readyCount });
  await page.getByRole('button', { name: label, exact: true }).click();
  await page.getByText(await ui.t('setupMigration.permissions.title'), { exact: true }).waitFor();
}

export default {
  name: 'setup-migration',
  entry: './setup-migration-fixture.tsx',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: "export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', isAuthenticated: true, isInitializing: false });",
    },
  },
  viewport: { width: 1040, height: 760 },
  real: 'SetupMigrationDialog (computer picker, review groups, batch plugin permissions with GhostInstallConsentContent, result and one-time checklist), SetupMigrationSection, translations and themes',
  notCovered: 'Main-side snapshot, plan, plugin/skill installers, settings writes, key copy and SSH authorization (unit-tested in src/main/setup-migration and src/main/remote-ssh), the confirmation dialog on the other computer (native), device-link transport, login behavior and two real computers',
  cases: {
    'after-update': {
      about: 'Release notes take priority, followed by an optional migration entry on the empty home page',
      data: { surface: 'after-update', sources, plan, applyResponse, tools },
    },
    'project-buddy': {
      about: 'Linked projects, incremental transfer, model history and explicit home confirmation',
      data: { surface: 'dialog', sources, plan, applyResponse, tools, buddy: true },
    },
    'project-move':{about:'Opt-in move with a source computer receipt',data:{surface:'dialog',sources,plan,applyResponse,tools,move:true}},
    projects:{about:'Project comparison, conflict choices and follow-up checks',data:{surface:'dialog',sources,plan,applyResponse,tools}},
    'projects-only': { about: 'Open projects without reading settings and return to the same source', data: { surface: 'dialog', sources, plan, applyResponse, tools } },
    'project-partial': {
      about: 'Keep an identical session and report a remote session left on its original computer',
      data: { surface: 'dialog', sources, plan, applyResponse, tools, partial: true },
    },
    'settings-entry': {
      about: 'Opening Settings stays quiet; the explicit migration action opens with the single available source preselected',
      data: { surface: 'settings', sources, plan, applyResponse, tools, state: { lastRun: null } },
    },
    'same-name': {
      about: 'Multiple available same-name devices are distinguishable without a default selection',
      data: {
        surface: 'dialog',
        sources: [
          { deviceId: 'mbp', name: 'Development Mac', platform: 'darwin', online: true, lastSeenAt: null },
          { deviceId: 'studio', name: 'Development Mac', platform: 'darwin', online: true, lastSeenAt: null },
          { deviceId: 'old', name: 'Development Mac', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
        ],
        plan,
        applyResponse,
        tools,
      },
    },
    source: { about: 'Pick a computer; single available computer is preselected while offline/remote-control-off ones explain why they cannot be read', data: { surface: 'dialog', sources, plan, applyResponse, tools } },
    default: { about: 'Review what moves: plugins, skills, settings, providers/MCP, access switches and the one-time checklist', data: { surface: 'dialog', sources, plan, applyResponse, tools } },
    permissions: { about: 'One confirmation for the permissions of all selected market plugins', data: { surface: 'dialog', sources, plan, applyResponse, tools } },
    done: { about: 'Result with a failed item and what is left to do on this computer', data: { surface: 'dialog', sources, plan, applyResponse, tools } },
    confirm: { about: 'Waiting for the other computer to allow keys and SSH, with the code both computers show', data: { surface: 'dialog', sources, plan, applyResponse, tools, waitForSource } },
    walkthrough: {
      about: 'Going through the remaining checklist one item at a time',
      data: {
        surface: 'walkthrough',
        walkthroughIds: checklistAfter.filter((item) => !item.done).map((item) => item.id),
        state: { lastRun: { sourceName: 'MacBook Pro', finishedAt: 0, checklist: checklistAfter } },
      },
      viewport: { width: 900, height: 400 },
    },
    'read-error': { about: 'The other computer runs an older Cindy', data: { surface: 'dialog', deviceId: 'mbp', sources, plan, previewError: 'SETUP_SOURCE_OUTDATED', applyResponse, tools } },
    settings: {
      about: 'Settings → General entry with the remaining checklist',
      data: {
        surface: 'settings',
        state: { lastRun: { sourceName: 'MacBook Pro', finishedAt: 0, checklist: checklistAfter.map((item, index) => (index === 1 ? { ...item, done: true } : item)) } },
      },
      viewport: { width: 900, height: 760 },
    },
  },
  async check(page, ui) {
    if (ui.case === 'after-update') {
      const notice = page.getByRole('alertdialog');
      const hint = page.getByRole('button', { name: await ui.t('firstRunGuide.steps.migration'), exact: true });
      await notice.waitFor();
      assert.equal(await page.getByRole('dialog', { includeHidden: true }).count(), 0);
      assert.equal(await page.getByText(await ui.t('firstRunGuide.steps.migration'), { exact: true }).count(), 0);
      await notice.getByRole('button', { name: await ui.t('update.notice.gotIt') }).click();
      await notice.waitFor({ state: 'hidden' });
      await hint.waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.equal(await hint.evaluate((element) => element === document.activeElement), false);
      await ui.capture('home-hint');
      await hint.click();
      await page.getByRole('radio').first().waitFor();
      assert.equal(await page.getByRole('dialog').count(), 1);
      return;
    }
    if (ui.case === 'settings-entry') {
      assert.equal(await page.getByRole('dialog').count(), 0);
      await page.getByRole('button', { name: await ui.t('setupMigration.settings.start'), exact: true }).click();
      await page.getByRole('radio').first().waitFor();
      assert.equal(await page.getByRole('radio').first().isChecked(), true);
      assert.equal(await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).isDisabled(), false);
      return;
    }
    if (ui.case === 'same-name') {
      await page.getByText('Development Mac (1)', { exact: true }).waitFor();
      await page.getByText('Development Mac (2)', { exact: true }).waitFor();
      assert.equal(await page.getByRole('radio').first().isChecked(), false);
      assert.equal(await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).isDisabled(), true);
      return;
    }
    if (ui.case === 'settings') {
      await page.getByText(await ui.t('setupMigration.settings.description'), { exact: true }).waitFor();
      return;
    }
    if (ui.case === 'walkthrough') {
      await page.getByText(await ui.t('setupMigration.walkthrough.next'), { exact: true }).waitFor();
      return;
    }
    if (ui.case === 'read-error') {
      await page.getByRole('radio').first().check();
      await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).click();
      await page.getByText(await ui.t('setupMigration.errors.SETUP_SOURCE_OUTDATED', { name: 'MacBook Pro' }), { exact: true }).waitFor();
      return;
    }
    await page.getByText('MacBook Pro', { exact: true }).waitFor();
    if (ui.case === 'project-partial') {
      const label = (key, args) => ui.t('setupMigration.projects.' + key, args);
      const action = async (key, args) => page.getByRole('button', { name: await label(key, args), exact: true }).click();
      await action('choose');
      for (const name of ['/Work/Atlas', '/Work/Beacon']) await page.getByRole('checkbox', { name }).check();
      await action('preview');
      await page.getByText(await label('previewReady', { count: 2, total: 2 })).waitFor();
      const remote = page.getByText(await label('reasons.remote'));
      await remote.scrollIntoViewIfNeeded();
      assert.equal(await page.getByRole('checkbox', { name: await label('moveFiles') }).count(), 0);
      await ui.capture('remote-session', {});
      await action('apply', { count: 2 });
      const report = page.getByText(await label('report', { count: 1, total: 2 }));
      await report.scrollIntoViewIfNeeded();
      await page.getByText(await label('applied', { restored: 0, unchanged: 1, count: 0, skip: 0 })).waitFor();
      await page.getByText(await label('files', { added: 11, identical: 0, localOnly: 0 })).waitFor();
      await page.getByText(await label('incomplete'), { exact: true }).waitFor();
      assert.equal(await page.getByText(await label('used', { path: await label('unconfirmedPath') })).count(), 2);
      await ui.capture('partial-report', {});
      await action('retry');
      await page.getByText(await label('previewReady', { count: 1, total: 2 })).waitFor();
      await remote.scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: await label('apply', { count: 1 }), exact: true }).waitFor();
      return;
    }
    if (ui.case === 'projects-only') {
      await page.getByRole('button', { name: await ui.t('setupMigration.projects.choose'), exact: true }).click();
      await page.getByRole('checkbox', { name: '/Work/Atlas' }).waitFor();
      assert.equal(await page.getByRole('radio').count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).count(), 0);
      await ui.capture('project-picker', {});
      await page.getByRole('button', { name: await ui.t('setupMigration.back'), exact: true }).click();
      assert.equal(await page.getByRole('radio').first().isChecked(), true);
      return;
    }
    if (ui.case === 'source') {
      assert.equal(await page.getByRole('radio').first().isChecked(), true);
      assert.equal(await page.getByRole('button', { name: await ui.t('setupMigration.source.next'), exact: true }).isDisabled(), false);
      return;
    }
    await next(page, ui);
    if (ui.case === 'project-buddy') {
      const t = (key, options) => ui.t('setupMigration.projects.' + key, options);
      const button = async (key, options) => page.getByRole('button', { name: await t(key, options), exact: true });
      await (await button('choose')).click();
      await page.getByRole('checkbox', { name: 'Ada', exact: true }).check();
      const transfer = await button('buddy.switch', { total: 1 });
      await transfer.waitFor();
      assert.equal(await transfer.isDisabled(), true);
      assert.equal(await page.getByRole('checkbox', { name: '/Work/Atlas', exact: true }).isChecked(), true);
      await ui.capture('linked-projects', {});
      await (await button('preview')).click();
      await page.getByText(await t('audit.manifest')).scrollIntoViewIfNeeded();
      await ui.capture('manifest', {});
      await (await button('apply', { count: 1 })).click();
      await page.getByText(await t('integrity.verified'), { exact: true }).scrollIntoViewIfNeeded();
      await ui.capture('project-audit', {});
      await page.getByText(await t('audit.install'), { exact: true }).scrollIntoViewIfNeeded();
      await ui.capture('dependencies', {});
      await transfer.click();
      await page.getByRole('alertdialog').waitFor();
      await ui.capture('confirm-home', {});
      return;
    }
    if (ui.case === 'projects' || ui.case === 'project-move') {
      const action = async key => page.getByRole('button',{name:await ui.t('setupMigration.projects.'+key),exact:true}).click();
      await action('choose');
      await page.getByRole('checkbox',{name:'/Work/Atlas'}).check();
      await action('preview');
      await page.getByText('→ /Local/Atlas').waitFor();
      if (ui.case === 'project-move') {
        const move = page.getByRole('checkbox',{name:await ui.t('setupMigration.projects.moveFiles')});
        assert.equal(await move.isChecked(),false);
        await move.check();
        await ui.capture('move-choice',{});
        await page.getByRole('button',{name:await ui.t('setupMigration.projects.applyMove',{count:1}),exact:true}).click();
        const result = page.getByText(await ui.t('setupMigration.projects.sourceFiles.trashed'));
        await result.scrollIntoViewIfNeeded();
        await page.getByText(await ui.t('setupMigration.projects.report', { count: 1, total: 1 }), { exact: true }).waitFor();
        await page.getByText(await ui.t('setupMigration.projects.integrity.verified'), { exact: true }).waitFor();
        await ui.capture('source-receipt',{});
        return;
      }
      await ui.capture('differences',{});
      await page.getByRole('button',{name:await ui.t('setupMigration.projects.apply',{count:1}),exact:true}).click();
      await page.getByText(await ui.t('setupMigration.projects.checks')).waitFor();
      await page.getByText(await ui.t('setupMigration.projects.keys')).scrollIntoViewIfNeeded();
      await ui.capture('follow-up',{});
      return;
    }
    if (ui.case === 'default') {
      const memory = page.getByRole('checkbox', { name: await ui.t('setupMigration.review.userMemory'), exact: true });
      assert.equal(await memory.isChecked(), false);
      await memory.check();
      assert.equal(await memory.isChecked(), true);
      await ui.capture('account-memory', {});
      await memory.uncheck();
      assert.equal(await page.getByText('GitHub', { exact: true }).count(), 0);
      await page.getByText('conflict-notes', { exact: true }).waitFor();
      const conflictMeta = page.getByText(await ui.t('setupMigration.failure.SKILL_CONFLICT_USER_OWNED'), { exact: true });
      await conflictMeta.waitFor();
      const conflictCheckbox = page.getByRole('checkbox', { name: 'conflict-notes', exact: true });
      assert.equal(await conflictCheckbox.isDisabled(), true);
      assert.equal(await conflictCheckbox.isChecked(), false);
      await conflictMeta.scrollIntoViewIfNeeded();
      await ui.capture('skills', {});
      await page.getByText(await ui.t('setupMigration.review.groups.ssh'), { exact: true }).scrollIntoViewIfNeeded();
      await ui.capture('keys-and-ssh', {});
      return;
    }
    await start(page, ui);
    if (ui.case === 'permissions') {
      const title = page.getByRole('heading', { name: await ui.t('setupMigration.permissions.title'), exact: true });
      assert.equal(await title.evaluate((element) => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight), true, 'Permission title must remain fully readable');
      return;
    }
    const confirm = await ui.t('setupMigration.permissions.confirm', { count: 2 });
    await page.getByRole('button', { name: confirm, exact: true }).click();
    if (ui.case === 'confirm') {
      await page.getByText('482913', { exact: true }).waitFor();
      return;
    }
    await page.getByText(await ui.t('setupMigration.done.checklistTitle'), { exact: true }).waitFor();
  },
};
