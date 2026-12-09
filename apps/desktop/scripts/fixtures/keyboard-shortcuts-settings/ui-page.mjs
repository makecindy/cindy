import assert from 'node:assert/strict';

export default {
  name: 'keyboard-shortcuts-settings',
  entry: './keyboard-shortcuts-fixture.tsx',
  viewport: { width: 820, height: 1080 },
  real: 'KeyboardShortcutsSection, CommandPaletteDialog, ShortcutCheatSheetDialog, SessionSnoozePickerDialog, SearchInput, SegmentedControl, Switch, Kbd, settings rows, themes and translations',
  notCovered:
    'Native macOS menu accelerators, globalShortcut registration, Electron webview forwarding and hardware HID devices (covered by unit tests)',
  stubs: {
    'src/renderer/lib/appShortcutStore': './stubs.ts',
    'src/renderer/hooks/useVoiceInputSettings': './stubs.ts',
    'src/renderer/hooks/useCCSessions': './stubs.ts',
    'src/renderer/features/device-link/remoteProjectsStore': './stubs.ts',
    'src/renderer/hooks/useXboxGamepad': './stubs.ts',
    'src/renderer/hooks/useWorkLouderCodex': './stubs.ts',
    'src/renderer/features/skillhub/hooks/useSkillhub': './stubs.ts',
  },
  cases: {
    default: {
      about: 'Grouped keyboard shortcuts page with search, filter pills, expandable 1–9 grid, conflict bar, and terminal Ctrl toggle',
    },
    palette: {
      about: 'Command palette modal showing tasks and commands with live shortcut badges',
      viewport: { width: 820, height: 640 },
    },
    cheatsheet: {
      about: 'Keyboard shortcuts cheatsheet modal grouped by category',
      viewport: { width: 900, height: 700 },
    },
    snooze: {
      about: 'Keyboard snooze picker showing the focused reminder option',
      viewport: { width: 620, height: 640 },
    },
    'privacy-screen': {
      about: 'Open privacy screen row on macOS 15 with the automatic privacy screen on and Accessibility missing: Touch ID and ⌃⌘Q note plus a grant link',
    },
  },
  async check(page, ui) {
    if (ui.case === 'palette') {
      const dialog = page.getByTestId('command-palette-dialog');
      const search = dialog.getByRole('textbox');
      await search.waitFor();
      assert.equal(await search.evaluate((element) => element === document.activeElement), true);
      await page.keyboard.press('Shift+Tab');
      const closeButton = dialog.getByRole('button', {
        name: await ui.t('shortcuts.palette.footerClose'),
      });
      assert.equal(await closeButton.evaluate((element) => element === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await search.evaluate((element) => element === document.activeElement), true);
      await ui.capture('palette');
      return;
    }
    if (ui.case === 'cheatsheet') {
      await page.getByTestId('shortcut-cheatsheet-dialog').waitFor();
      await ui.capture('cheatsheet');
      return;
    }
    if (ui.case === 'snooze') {
      const dialog = page.getByRole('dialog', { name: await ui.t('ccAgent.sidebar.inbox.snooze') });
      const firstOption = dialog.locator('[data-snooze-option]').first();
      await firstOption.waitFor();
      assert.equal(await firstOption.evaluate((element) => element === document.activeElement), true);
      await ui.capture('snooze');
      return;
    }
    if (ui.case === 'privacy-screen') {
      const row = page.locator('#settings-shortcut-away-guard');
      await row.locator('[data-away-guard-note="permission"]').waitFor();
      await row.locator('[data-away-guard-note="lock-keys"]').waitFor();
      await row.getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.shortcut.grant') }).waitFor();
      await row.getByRole('button', { name: await ui.t('settings.awayFromComputer.title') }).waitFor();
      await row.scrollIntoViewIfNeeded();
      await ui.capture('privacy-screen-row', { locator: row });
      return;
    }
    await ui.capture('default');

    const quickSwitchBtn = page.getByRole('button', {
      name: new RegExp(await ui.t('settings.shortcuts.quickSwitchRange.label')),
    });
    await quickSwitchBtn.click();
    assert.equal(await page.locator('#settings-shortcut-switch-session-1').count(), 1);
    assert.equal(await page.locator('#settings-shortcut-switch-session-9').count(), 1);
    await ui.capture('expanded-1-9');

    const shortcutSearch = page.getByLabel(await ui.t('settings.shortcuts.searchPlaceholder'));
    await shortcutSearch.fill(await ui.t('settings.shortcuts.quickSwitchRange.label'));
    const slots = page.locator('[id^="settings-shortcut-switch-session-"]');
    if (ui.role !== 'before') assert.equal(await slots.count(), 9);
    await quickSwitchBtn.click();
    assert.equal(await slots.count(), 0);
    await quickSwitchBtn.click();
    if (ui.role !== 'before') assert.equal(await slots.count(), 9);
    await ui.capture('quick-switch-search');
    await shortcutSearch.fill('');

    await page.locator('#settings-shortcuts-group-task button[aria-expanded="false"]').click();
    const renameEdit = page.locator('#settings-shortcut-rename-task button[data-setting-id]').first();
    await renameEdit.click();
    await page.keyboard.press('Meta+e');
    await page
      .getByRole('button', { name: await ui.t('settings.shortcuts.conflictBar.replace') })
      .waitFor();
    await ui.capture('conflict-bar');
  },
};
