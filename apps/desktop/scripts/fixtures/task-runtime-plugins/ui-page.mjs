import assert from 'node:assert/strict';

export default {
  name: 'task-runtime-plugins',
  entry: './fixture.tsx',
  viewport: { width: 520, height: 620 },
  real: 'SessionTaskMenu, TaskRuntimePluginsDialog and the installed-plugin window snapshot',
  notCovered: 'Main-process settings persistence, account switching, real plugins and the surrounding task list; scene data only',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export function useAuth() { return { dataOwnerId: "fixture-owner", isAuthenticated: true }; }',
    },
  },
  cases: {
    default: { about: 'No relevant plugin: original task menu without a task-plugins entry' },
    'one-control': { about: 'A context provider: only its nonempty group is shown' },
    'removed-selection': { about: 'An uninstalled selected provider remains visible and clearable' },
    'native-tools': { about: 'Native tool call and result controls in the existing task-plugins dialog; scene data only' },
    'native-tools-codex': { about: 'Codex is explicitly unsupported and tool controls cannot be enabled; scene data only' },
    'native-tools-remote': { about: 'Only opted-in approval plugins can be selected for another computer' },
    'native-tools-remote-share': { about: 'Shared providers cannot enable remote tool approval' },
  },
  async check(page, ui) {
    const entry = page.getByRole('menuitem', { name: await ui.t('runtimePlugins.title'), exact: true });
    if (ui.case === 'default') {
      assert.equal(await entry.count(), 0);
      return;
    }
    await entry.click();
    await page.getByRole('dialog').waitFor();
    if (ui.case.startsWith('native-tools-remote')) {
      const approval = page.getByRole('checkbox', { name: 'Remote approval plugin', exact: true });
      await approval.waitFor();
      const shared = ui.case === 'native-tools-remote-share';
      assert.equal(await approval.isDisabled(), shared);
      assert.equal(await page.getByText(await ui.t('runtimePlugins.remoteApproval'), { exact: true }).count(), shared ? 0 : 1);
      for (const box of await page.getByRole('checkbox', { name: 'Tool fixture plugin', exact: true }).all()) {
        assert.equal(await box.isDisabled(), true);
      }
      if (!shared) {
        await approval.check();
        assert.equal(await approval.isChecked(), true);
      }
      return;
    }
    if (ui.case.startsWith('native-tools')) {
      assert.equal(await page.getByRole('group').count(), 2);
      assert.equal(await page.getByRole('checkbox', { name: 'Tool fixture plugin', exact: true }).count(), 2);
      if (ui.case === 'native-tools-codex') {
        for (const checkbox of await page.getByRole('checkbox', { name: 'Tool fixture plugin', exact: true }).all()) assert.equal(await checkbox.isDisabled(), true);
        assert.equal(await page.getByText(await ui.t('runtimePlugins.nativeHooksUnsupported'), { exact: true }).count(), 2);
      }
      return;
    }
    const label = ui.case === 'removed-selection'
      ? await ui.t('scheduler.editor.preRunPlugin.unavailable') : 'Context fixture plugin';
    const checkbox = page.getByRole('checkbox', { name: label, exact: true });
    await checkbox.waitFor();
    assert.equal(await page.getByRole('group').count(), 1);
    assert.equal(await checkbox.isChecked(), ui.case === 'removed-selection');
  },
};
