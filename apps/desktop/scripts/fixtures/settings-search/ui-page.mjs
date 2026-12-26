import assert from 'node:assert/strict';

function readPaint(el) {
  const style = getComputedStyle(el);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d');
  context.fillStyle = style.backgroundColor;
  context.fillRect(0, 0, 1, 1);
  return { alpha: context.getImageData(0, 0, 1, 1).data[3] / 255, opacity: style.opacity,
    dark: document.documentElement.classList.contains('dark') };
}

export default {
  name: 'settings-search',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 900 },
  real: 'SettingsView, settings sidebar/search, migrated sections and their original controls, translations and themes',
  notCovered: 'Native dialogs, persistence, real accounts, downloads, device connections and macOS native behavior',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: (window.__uiPage.ctx.data.cloud || window.__uiPage.ctx.data.tab === 'billing') ? 'cloud' : 'local', dataOwnerId: 'fixture-account', user: { id: 'fixture-account', name: 'Preview', membershipKind: 'personal' } });` },
  },
  cases: {
    'shortcut-voice': { about: 'Jump from Shortcuts to the voice shortcut recorder', data: { tab: 'voice-input', routeTab: 'shortcuts', link: '#settings-shortcut-related-voice-input', target: 'settings-search-settings-voiceInput-shortcut-label' } },
    'shortcut-send': { about: 'Jump from Shortcuts to the send shortcut control', data: { tab: 'general', routeTab: 'shortcuts', link: '#settings-shortcut-related-message-send', target: 'settings-composer-send-shortcut' } },
    'voice-auxiliary': { about: 'Jump from voice refinement to auxiliary models', data: { tab: 'voice-input', customAuxiliary: true, link: '[data-settings-search-action="Open auxiliary-model settings"]', target: 'settings-search-target-personalization-auxiliary-models' } },
    'qr-control': { about: 'Jump from My QR code to the local control permission', data: { tab: 'general', cloud: true, permissionLink: true, link: '#settings-search-target-general-my-qr-code', target: 'settings-remote-allow-control' } },
    controllers: { about: 'View connected devices from the multiple-controller banner', data: { tab: 'remote-control', routeTab: 'storage', cloud: true, target: 'settings-search-target-remote-devices' } },
    'pair-control': { about: 'Jump from Connect new device to the local control permission', data: { tab: 'general', cloud: true, permissionLink: true, target: 'settings-remote-allow-control' } },
    ...Object.fromEntries([
      ['feishu-link', 'im-bot', 'imBot.feishu', 'personal-im-feishu'],
      ['docs-link', 'builtin-tools', 'builtinTools.tool.docs', 'settings-builtin-tool-docs'],
      ['disabled-feishu', 'builtin-tools', 'builtinTools.tool.feishu_bot', 'settings-builtin-tool-feishu_bot'],
      ['wecom-link', 'im-bot', 'imBot.wecom.groupNotify', 'personal-im-wecom-group-notify'],
      ['voice-service', 'voice-input', 'voiceInput.serviceSource', 'settings-voice-serviceSource'],
      ['browser-link', 'computer-use', 'settings.computerUse.browser.title', 'settings-search-settings-computerUse-browser-title'],
      ['computer-link', 'computer-use', 'settings.computerUse.directControl.title', 'settings-search-settings-computerUse-directControl-title'],
      ['android-link', 'computer-use', 'settings.computerUse.android.title', 'settings-search-settings-computerUse-android-title'],
      ['projects-root', 'storage', 'storage.projectsRoot', 'settings-projects-root'],
      ['recycle-link', 'storage', 'settings.worktreeRecycle.title', 'settings-search-settings-worktreeRecycle-title'],
      ['recycle-empty', 'storage', 'settings.worktreeRecycle.title', 'settings-search-settings-worktreeStorage-title'],
      ['team-soft', 'general', 'settings.collaboration.workerSoftLimit', 'settings-search-settings-collaboration-workerSoftLimit'],
      ['team-hard', 'general', 'settings.collaboration.workerHardLimit', 'settings-search-settings-collaboration-workerHardLimit'],
      ['theme-link', 'appearance', 'settings.appearance.localThemes.title', 'settings-search-settings-appearance-localThemes-title'],
      ['desktop-link', 'remote-control', 'remoteControl.desktop', 'settings-remote-desktop'],
      ['billing-link', 'billing', 'billing.usage', 'settings-billing-usage'],
    ].map(([name, tab, section, target]) => [name, {
      about: 'Reveal the linked setting for ' + section, data: { tab, section, target, cloud: tab === 'remote-control' || tab === 'billing' },
    }])),
    'model-tokens': { about: 'One analytics switch controls activity and model totals', data: {tab: 'about', cloud: true, modelTokens: true} },
    'archive-search': { about: 'Searching for auto archive or idle days opens the inline controls inside Storage', data: { tab: 'general', archiveEnabled: true } },
    'archive-legacy': { about: 'The previous Task management link opens Storage and highlights auto archive', data: { tab: 'storage', routeTab: 'task-management' } },
    'visibility-desktop-commit': { about: 'Desktop visibility previews during a real pointer drag and commits once', data: { tab: 'appearance', previewBackground: 'none', visibility: 0.4 } },
    'visibility-wallpaper-commit': { about: 'Wallpaper visibility has the same preview/commit behavior', data: { tab: 'appearance', previewBackground: 'cindy-window', visibility: 0.4 } },
    'chat-layout': { about: 'Find the chat layout, choose Wide, preview and keep a custom width', data: { tab: 'appearance', chatLayout: true } },
    'chat-layout-narrow': { about: 'Compact chat layout controls stay usable below Wallpaper in a narrow Settings window',
      viewport: { width: 800, height: 820 }, data: { tab: 'appearance', chatLayout: true } },
    'chat-layout-minimum': { about: 'Saved chat width leaves room for the slider at the minimum window width',
      viewport: { width: 360, height: 820 }, data: { tab: 'appearance', chatLayout: true } },
    ...Object.fromEntries(['none', 'cindy-window'].flatMap(background => [0.5, 1].map(visibility => [
      `glass-${background}-${visibility * 100}`, { about: 'Background sources share readable translucent cards', data: { tab: 'appearance', glassBackground: background, visibility } },
    ]))),
    'appearance-desktop-hidden': { about: 'Hidden desktop retains blur 12 with a disabled slider', data: { tab: 'appearance', hiddenBackground: 'none' } },
    'appearance-wallpaper-hidden': { about: 'Hidden wallpaper retains blur 12 with a disabled slider', data: { tab: 'appearance', hiddenBackground: 'cindy-window' } },
    'shortcuts-unsupported-macos': { about: 'macOS 13 neither exposes nor indexes the unsupported away shortcut', data: { tab: 'shortcuts', osRelease: '22.6.0', awayOverride: true } },
    'personalization-custom': { about: 'Custom auxiliary slots forward search IDs to real model selector buttons', data: { tab: 'personalization', customAuxiliary: true } },
    'worktree-model-naming': { about: 'Model naming defaults off, can be found in search, and clears its override on reset', data: { tab: 'personalization', worktreeModelNaming: true } },
    'accessories-escape': { about: 'Escape returns from a device through Accessories to keyboard shortcuts', data: { tab: 'shortcuts' } },
    'pi-return': { about: 'Returning from Pi extensions restores the location in General', data: { tab: 'general' } },
    'tab-switch': { about: 'Committed settings tabs paint at full opacity with normal motion enabled', data: { tab: 'personalization', tabSwitch: true } },
    'remote-signed-in': { about: 'Signed-in device controls and relay section with searchable targets', data: { tab: 'remote-control', cloud: true } },
    'voice-input-narrow': { about: 'Speech model and refresh controls fit in a narrow settings window', viewport: { width: 800, height: 820 }, data: { tab: 'voice-input' } },
    'voice-realtime-recommended': { about: 'Recommended realtime model and refresh controls fit in settings', data: { tab: 'voice-input', voiceMode: 'recommended' } },
    'voice-realtime-custom': { about: 'Custom realtime model and refresh controls fit in settings', viewport: { width: 800, height: 820 }, data: { tab: 'voice-input', voiceMode: 'custom' } },
    'sidebar-back-stays-put': {
      about:
        'Scrolled to the last settings category in a short window, the back arrow and title stay visible and clickable (#14830)',
      data: { tab: 'about', sidebarScrolled: true },
      viewport: { width: 760, height: 400 },
    },
    ...Object.fromEntries([
    'general', 'appearance', 'personalization', 'voice-input', 'shortcuts',
    'remote-control', 'import', 'builtin-tools', 'storage', 'help', 'about', 'agent-island', 'usage', 'billing', 'shared-tasks', 'ghosts',
  ].map(tab => [tab === 'general' ? 'default' : tab, { about: `Real ${tab} settings and all rendered rows`, data: { tab } }])),
  },
  async check(page, ui) {
    if (ui.data.sidebarScrolled) {
      const aside = page.locator('aside[aria-label]').first();
      const back = aside.getByRole('button', { name: await ui.t('settings.back'), exact: true });
      const lastTab = aside.locator('[role="tab"]').last();
      await lastTab.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => {
        const el = document.querySelector('aside [role="tablist"]')?.lastElementChild;
        const scroller = el?.closest('.overflow-y-auto');
        if (!scroller) return false;
        return scroller.scrollTop > 0 || scroller.scrollHeight <= scroller.clientHeight;
      });
      const box = await back.boundingBox();
      if (!box) throw Error('back arrow is not rendered');
      const asideBox = await aside.boundingBox();
      assert.ok(box.height > 0, 'back arrow has no height');
      assert.ok(
        box.y >= asideBox.y - 1 && box.y + box.height <= asideBox.y + asideBox.height + 1,
        `back arrow is outside the sidebar viewport (arrow ${box.y}..${box.y + box.height}, sidebar ${asideBox.y}..${asideBox.y + asideBox.height})`,
      );
      const hitBack = await page.evaluate((label) => {
        const button = [...document.querySelectorAll('aside button')].find(
          (el) => el.getAttribute('aria-label') === label,
        );
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !!hit && (hit === button || button.contains(hit));
      }, await ui.t('settings.back'));
      assert.ok(hitBack, 'back arrow is not the hit target at its own centre');
      await ui.capture('sidebar-scrolled');
      return;
    }
    const panel = page.getByRole('tabpanel');
    if (ui.data.target) {
      if (ui.case === 'shortcut-voice') await page.emulateMedia({ reducedMotion: 'no-preference' });
      if (ui.case === 'controllers') {
        await page.getByRole('button', { name: await ui.t('remoteDevice.viewControllers'), exact: true }).click();
      } else if (ui.case === 'pair-control') {
        await page.getByRole('button', { name: await ui.t('remoteDevice.statusModal.connectNewDevice'), exact: true }).click();
      } else if (ui.data.link) {
        await page.locator(ui.data.link).click();
      }
      if (ui.data.permissionLink) {
        await page.getByRole('dialog').getByText(await ui.t('sidebar.mobileDownload.allowControl'), { exact: true }).click();
      }
      await page.waitForFunction(id => {
        const row = document.getElementById(id);
        const rect = row?.getBoundingClientRect();
        return row?.classList.contains('settings-search-target-highlight') && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
      }, ui.data.target, { timeout: 3000 });
      const target = page.locator('#' + ui.data.target);
      assert.ok(await target.isVisible());
      if (ui.case === 'controllers') {
        assert.equal(await target.locator(':scope > button').getAttribute('aria-expanded'), 'true');
        for (const name of ['Preview Mac', 'Preview Phone']) assert.ok(await target.getByText(name, { exact: true }).isVisible());
      }
      if (ui.data.routeTab === 'shortcuts') {
        const paint = await target.evaluate(readPaint);
        assert.ok(paint.alpha > 0, 'Shortcut rows should show a highlight inside the clipped card');
      }
      if (ui.case === 'recycle-link') assert.ok(await target.getByText('Example', { exact: true }).isVisible());
      await ui.capture('setting-target');
      await page.waitForFunction(id => document.getElementById(id)?.classList.contains('settings-search-target-highlight') === false, ui.data.target);
      assert.ok(await target.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight && el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }), 'Target should remain in view after the highlight fades');
      if (ui.data.permissionLink || ui.data.tab === 'builtin-tools') {
        assert.equal(await target.getByRole('switch').getAttribute('aria-checked'), 'false');
      }
      return;
    }
    await panel.waitFor();
    if (ui.data.osRelease === '22.6.0') {
      assert.equal(await page.locator('#settings-shortcut-away-guard').count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('settings.shortcuts.resetAll'), exact: true }).count(), 0);
    }
    assert.equal(await panel.getAttribute('id'), `settings-panel-${ui.data.tab}`);
    if (ui.case === 'help') {
      const community = panel.getByRole('button', { name: await ui.t('settings.help.joinCommunity') });
      const openAssistant = panel.getByRole('button', { name: await ui.t('settings.help.openAssistant') });
      const drawer = page.getByRole('complementary', { name: await ui.t('settings.help.panelAriaLabel') });
      const back = page.getByRole('button', { name: await ui.t('settings.back'), exact: true });
      const checkClosed = async () => {
        await drawer.waitFor({ state: 'hidden' });
        await community.press('Tab');
        const viewport = await page.locator('#root').evaluate(root => ({
          scroll: root.scrollLeft,
          overflow: root.scrollWidth - root.clientWidth,
          focused: Boolean(root.querySelector('aside[aria-hidden="true"] :focus')),
        }));
        assert.deepEqual(viewport, { scroll: 0, overflow: 0, focused: false });
        assert.ok(await back.evaluate(button => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }), 'Back must remain reachable after tabbing past the last settings control');
      };
      await checkClosed();
      await openAssistant.click();
      const handle = drawer.getByRole('separator', { name: await ui.t('diffPanel.shell.resizeHandleAria') });
      await handle.focus();
      assert.ok(await handle.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');
      await checkClosed();
      await openAssistant.click();
      await drawer.getByRole('button', { name: await ui.t('diffPanel.shell.closeAria'), exact: true }).click();
      await checkClosed();
    }
    if (ui.data.tab === 'voice-input') {
      const row = panel.locator(ui.data.voiceMode ? '#settings-search-voice-conversation-realtime-model' : '#settings-search-voice-conversation-speech-model');
      const select = row.getByRole('combobox');
      const refresh = row.locator(ui.data.voiceMode ? '[data-settings-search-action="Refresh available voice models"]' : '[data-settings-search-action="Refresh available speech synthesis models"]');
      await select.waitFor();
      await page.waitForFunction((element) => !element.disabled, await select.elementHandle());
      if (!ui.data.voiceMode) assert.match(await select.innerText(), /Example speech model/);
      if (ui.data.voiceMode === 'custom') assert.match(await select.innerText(), /Example realtime model/);
      if (ui.data.voiceMode === 'recommended') assert.ok((await select.innerText()).includes(await ui.t('settings.voiceInput.conversation.realtimeModel.tiers.standard')));
      const rowBounds = await row.boundingBox();
      const selectBounds = await select.boundingBox();
      const refreshBounds = await refresh.boundingBox();
      assert.ok(refreshBounds.width >= 35 && refreshBounds.x + refreshBounds.width <= rowBounds.x + rowBounds.width,
        'Refresh button stays fully inside the settings row');
      assert.ok(selectBounds.x + selectBounds.width <= refreshBounds.x, 'Model selector does not overlap refresh');
      await ui.capture('speech-model');
    }
    if (ui.data.chatLayout) {
      const row = panel.locator('#settings-chat-layout');
      const widthRow = panel.locator('#settings-chat-width');
      const slider = panel.getByRole('slider', { name: await ui.t('settings.appearance.chatLayout.width'), exact: true });
      const previewColumn = panel.getByTestId('chat-layout-preview-column');
      const standard = row.getByRole('radio', { name: await ui.t('settings.appearance.chatLayout.standard'), exact: true });
      const wide = row.getByRole('radio', { name: await ui.t('settings.appearance.chatLayout.wide'), exact: true });
      const search = page.getByRole('combobox', { name: await ui.t('settings.search.ariaLabel') });
      const restoreName = await ui.t('settings.defaults.restore');
      const restoreLayout = row.getByRole('button', { name: restoreName, exact: true });
      const restoreWidth = widthRow.getByRole('button', { name: restoreName, exact: true });
      const savedMode = () => page.evaluate(() => localStorage.getItem('chat.layoutMode'));
      const savedWidth = () => page.evaluate(() => localStorage.getItem('chat.layoutWidthPercent'));
      assert.ok(await row.evaluate(el => {
        const wallpaper = document.getElementById('settings-search-target-appearance-wallpaper');
        return el.closest('#settings-search-target-appearance-sidebar') &&
          (wallpaper.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      }));
      await row.scrollIntoViewIfNeeded();
      assert.equal(await standard.getAttribute('aria-checked'), 'true');
      assert.equal(await slider.count(), 0);
      assert.equal(await restoreLayout.count(), 0);
      await ui.capture('standard');
      await standard.press('ArrowRight');
      await slider.waitFor();
      await slider.scrollIntoViewIfNeeded();
      assert.equal(await wide.getAttribute('aria-checked'), 'true');
      assert.equal(await slider.getAttribute('aria-valuetext'), '75%');
      assert.equal(await savedWidth(), null);
      assert.ok(await restoreLayout.isVisible(), 'A saved layout override can be restored');
      assert.equal(await restoreWidth.count(), 0);
      const defaultPreviewWidth = (await previewColumn.boundingBox()).width;
      await ui.capture('wide-default');

      const sliderRoot = widthRow.locator('.cindy-slider');
      const track = await sliderRoot.boundingBox();
      const thumb = await slider.boundingBox();
      const widthBounds = await widthRow.boundingBox();
      assert.ok(track.width >= 100 && track.height >= 36 && track.x + track.width <= widthBounds.x + widthBounds.width,
        'Slider keeps its hit area inside the settings row');
      if (ui.viewport.width >= 1200) assert.ok(widthBounds.height <= 90, 'Width controls share a single compact row');
      console.log('APPEARANCE_CHAT_LAYOUT', JSON.stringify({ viewport: ui.viewport.width, locale: ui.locale,
        rowHeight: widthBounds.height, trackWidth: track.width }));
      await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
      await page.mouse.down();
      await page.mouse.move(track.x + track.width * 0.8, track.y + track.height / 2, { steps: 8 });
      const preview = Number(await slider.getAttribute('aria-valuenow'));
      assert.equal(preview, 90);
      assert.equal(await savedWidth(), null);
      assert.equal(await restoreWidth.count(), 0, 'An uncommitted drag does not shift the control');
      assert.ok((await previewColumn.boundingBox()).width > defaultPreviewWidth);
      await page.mouse.up();
      assert.equal(await savedWidth(), String(preview));
      assert.ok(await restoreWidth.isVisible());
      const savedTrack = await sliderRoot.boundingBox();
      assert.ok(savedTrack.width >= 100, 'The preview and reset action must leave a usable slider after saving');
      if (ui.viewport.width === 360) assert.equal(savedTrack.width, track.width);
      await slider.press('Home');
      assert.equal(await slider.getAttribute('aria-valuetext'), '50%');
      const minimumPreviewWidth = (await previewColumn.boundingBox()).width;
      await slider.press('ArrowRight');
      assert.equal(await slider.getAttribute('aria-valuetext'), '55%');
      assert.ok((await previewColumn.boundingBox()).width > minimumPreviewWidth);
      await ui.capture('wide-55');
      await slider.press('End');
      assert.equal(await slider.getAttribute('aria-valuetext'), '100%');
      assert.equal(await savedWidth(), '100');
      await restoreLayout.click();
      assert.equal(await slider.count(), 0);
      assert.equal(await savedMode(), null);
      assert.equal(await savedWidth(), '100');
      await wide.click();
      assert.equal(await slider.getAttribute('aria-valuetext'), '100%');
      assert.equal(await savedMode(), 'wide');
      await ui.capture('wide-maximum');
      await restoreWidth.click();
      assert.equal(await slider.getAttribute('aria-valuetext'), '75%');
      assert.equal(await savedWidth(), null);
      assert.equal(await savedMode(), 'wide');
      assert.equal(await restoreWidth.count(), 0);
      const findWidth = async target => {
        if (!await search.isVisible()) {
          await page.getByRole('button', { name: await ui.t('settings.title'), exact: true }).click();
        }
        await search.fill(await ui.t('settings.appearance.chatLayout.width'));
        await page.locator('[id="settings-search-result-appearance.chatWidth"]').click();
        await page.waitForFunction(id => document.getElementById(id)?.classList.contains('settings-search-target-highlight'), target);
      };
      await findWidth('settings-chat-width');
      await standard.click();
      await findWidth('settings-chat-layout');
      return;
    }
    if (ui.case === 'accessories-escape') {
      const accessories = panel.getByTestId('settings-shortcuts-accessories');
      const device = panel.getByRole('button', { name: await ui.t('settings.shortcuts.xboxGamepad.openAria') });
      await accessories.click();
      await device.click();
      await panel.getByRole('button', { name: await ui.t('settings.shortcuts.xboxGamepad.back') }).waitFor();
      await page.keyboard.press('Escape');
      await device.waitFor();
      await page.keyboard.press('Escape');
      await accessories.waitFor();
      assert.equal(await panel.getAttribute('id'), 'settings-panel-shortcuts');
      await ui.capture('back-to-shortcuts');
      return;
    }
    if (ui.case === 'pi-return') {
      const entrySelector = '[data-setting-id="general.piExtensions"]';
      const entry = panel.locator(entrySelector);
      const viewport = panel.locator('xpath=../..');
      const back = panel.getByRole('button', { name: await ui.t('settings.piPackages.backToGeneral') });
      for (const action of ['button', 'Escape']) {
        await entry.scrollIntoViewIfNeeded();
        assert.ok(await viewport.evaluate(el => el.scrollTop > 0));
        const before = await entry.evaluate(el => el.getBoundingClientRect().top);
        await entry.click();
        await back.waitFor();
        assert.equal(await viewport.evaluate(el => el.scrollTop), 0);

        const recording = await page.evaluateHandle(selector => ({
          positions: new Promise(resolve => {
            const frames = [];
            const sample = () => {
              const row = document.querySelector(selector);
              if (row?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
                frames.push(row.getBoundingClientRect().top);
              }
              if (frames.length === 12) resolve(frames);
              else requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          }),
        }), entrySelector);
        if (action === 'button') await back.click();
        else await page.keyboard.press('Escape');
        await entry.waitFor();
        const frames = await recording.evaluate(value => value.positions);
        await recording.dispose();
        assert.ok(frames.every(y => Math.abs(y - before) <= 1),
          `${action}: entry was at ${before}px before opening, returned at ${frames.join(', ')}px`);
        await ui.capture(`general-restored-${action}`);
      }
      return;
    }
    if (ui.data.modelTokens) {
      const toggle = panel.getByRole('switch', { name: await ui.t('settings.about.analyticsLabel'), exact: true });
      await toggle.scrollIntoViewIfNeeded();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      await ui.capture('token-counts-default');
      await toggle.click();
      await page.waitForFunction(() => document.querySelector('[data-setting-id="settings.about.analyticsLabel"]')?.getAttribute('aria-checked') === 'true');
      await ui.capture('token-counts-enabled');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      return;
    }
    if (ui.data.worktreeModelNaming) {
      const search = page.getByRole('combobox', { name: await ui.t('settings.search.ariaLabel') });
      await search.fill(await ui.t('settings.worktreeModelNaming.cell.label'));
      await page.locator('[id="settings-search-result-personalization.worktreeModelNaming"]').click();
      const row = panel.locator('#settings-worktree-model-naming');
      const toggle = row.getByRole('switch');
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      assert.equal(await page.evaluate(() => localStorage.getItem('worktree.modelNaming.enabled')), null);
      await ui.capture('naming-default');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.equal(await page.evaluate(() => localStorage.getItem('worktree.modelNaming.enabled')), 'true');
      await ui.capture('naming-enabled');
      await row.getByRole('button', { name: await ui.t('settings.defaults.restore'), exact: true }).click();
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      assert.equal(await page.evaluate(() => localStorage.getItem('worktree.modelNaming.enabled')), null);
      return;
    }
    if (ui.data.tabSwitch) {
      await panel.locator('textarea').first().waitFor();
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      for (const tab of ['general', 'personalization']) {
        await page.getByRole('tab', { name: await ui.t(`settings.tabs.${tab}`), exact: true }).click();
        const destination = page.locator(`#settings-panel-${tab}`);
        await destination.waitFor();
        const opacity = await destination.evaluate(element => new Promise(resolve => {
          requestAnimationFrame(() => resolve(Number(getComputedStyle(element.parentElement).opacity)));
        }));
        assert.equal(opacity, 1, `${tab} must paint at full opacity on its first frame`);
        await ui.capture(`${tab}-first-frame`);
      }
      return;
    }
    if (ui.case === 'archive-search') {
      const search = page.getByRole('combobox', { name: await ui.t('settings.search.ariaLabel') });
      await search.fill(await ui.t('taskManagement.enabled'));
      await page.locator('[id="settings-search-result-task-management.autoArchive"]').click();
      await page.waitForFunction(() => document.getElementById('settings-task-auto-archive')
        ?.classList.contains('settings-search-target-highlight'));
      assert.equal(await panel.getAttribute('id'), 'settings-panel-storage');
      assert.ok(await panel.getByRole('switch', { name: await ui.t('taskManagement.enabled'), exact: true }).isVisible());
      assert.equal(await page.locator('#settings-tab-task-management').count(), 0);
      await ui.capture('archive-search-target');
      await search.fill(await ui.t('taskManagement.days'));
      await page.locator('[id="settings-search-result-task-management.archiveDays"]').click();
      await page.waitForFunction(() => document.getElementById('settings-task-archive-days')
        ?.classList.contains('settings-search-target-highlight'));
      assert.ok(await panel.getByRole('combobox', { name: await ui.t('taskManagement.days'), exact: true }).isVisible());
      return;
    }
    if (ui.data.tab === 'storage') {
      const archive = panel.getByRole('region', { name: await ui.t('taskManagement.archive'), exact: true });
      await archive.getByRole('switch', { name: await ui.t('taskManagement.enabled'), exact: true }).waitFor();
      assert.equal(await page.locator('#settings-tab-task-management').count(), 0);
      assert.equal(await page.getByRole('tabpanel').count(), 1);
      const database = panel.getByRole('heading', { name: await ui.t('settings.about.storage.databaseSectionTitle'), exact: true });
      assert.ok((await archive.boundingBox()).y < (await database.boundingBox()).y);
      await archive.evaluate(el => el.scrollIntoView({ block: 'start' }));
      await ui.capture('archive-layout');
      if (ui.case === 'archive-legacy') {
        assert.equal(await page.locator('#settings-tab-storage').getAttribute('aria-selected'), 'true');
        await page.waitForFunction(() => document.getElementById('settings-task-auto-archive-section')
          ?.classList.contains('settings-search-target-highlight'));
        return;
      }
    }
    if (ui.data.previewBackground) {
      const label = ui.data.previewBackground === 'none' ? 'desktopVisibilityLabel' : 'visibilityLabel';
      const slider = panel.getByRole('slider', { name: await ui.t(`settings.appearance.wallpaper.${label}`) });
      await slider.scrollIntoViewIfNeeded();
      const track = await slider.locator('xpath=ancestor::*[contains(@class,"cindy-slider")][1]').boundingBox();
      const thumb = await slider.boundingBox();
      await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
      await page.mouse.down();
      await page.mouse.move(track.x + track.width * 0.6, track.y + track.height / 2, { steps: 5 });
      await page.mouse.move(track.x + track.width * 0.8, track.y + track.height / 2, { steps: 5 });
      const preview = Number(await slider.getAttribute('aria-valuenow'));
      assert.ok(preview > 0.75 && preview < 0.85);
      assert.equal(await page.evaluate(() => window.visibilityWrites.length), 0);
      assert.equal(await page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--background-visibility'))), preview);
      await ui.capture('visibility-preview');
      await page.mouse.up();
      await page.waitForFunction(() => window.visibilityWrites.length === 1);
      assert.deepEqual(await page.evaluate(() => window.visibilityWrites), [{ [ui.data.previewBackground === 'none' ? 'desktopVisibility' : 'wallpaperVisibility']: preview }]);
      await slider.press('ArrowLeft');
      await page.waitForFunction(() => window.visibilityWrites.length === 2);
      const committed = Number(await slider.getAttribute('aria-valuenow'));
      assert.equal(committed, Math.round((preview - 0.01) * 100) / 100);
      await ui.capture('visibility-committed');
      return;
    }
    if (ui.data.glassBackground || ui.data.hiddenBackground === 'none') {
      const card = panel.locator('[class~="bg-[var(--settings-theme-card-bg)]"]').first();
      const paint = await card.evaluate(readPaint);
      const expected = ui.data.hiddenBackground ? 1 : ui.data.visibility === 1 ? 0.84 : paint.dark ? 0.68 : 0.72;
      assert.ok(Math.abs(paint.alpha - expected) < 0.005, `card alpha ${paint.alpha} should be ${expected}`);
      assert.equal(paint.opacity, '1', 'only the fill fades, never the control and text');
      await ui.capture('shared-glass');
      await panel.getByRole('combobox').first().click();
      const menu = page.getByRole('listbox');
      await menu.waitFor();
      assert.equal((await menu.evaluate(readPaint)).alpha, 1, 'floating choices stay opaque');
      await ui.capture('opaque-menu');
      await page.keyboard.press('Escape');
    }
    if (ui.data.hiddenBackground) {
      const label = ui.data.hiddenBackground === 'none' ? 'desktopBlurLabel' : 'blurLabel';
      const name = await ui.t(`settings.appearance.wallpaper.${label}`);
      if (ui.platform === 'win32' && ui.data.hiddenBackground === 'none') {
        const toggle = panel.getByRole('switch', { name });
        await toggle.scrollIntoViewIfNeeded();
        assert.equal(await toggle.isDisabled(), true);
        assert.equal(await toggle.getAttribute('aria-checked'), 'false');
        assert.equal(await panel.getByRole('slider', { name }).count(), 0);
      } else {
        const slider = panel.getByRole('slider', { name });
        await slider.scrollIntoViewIfNeeded();
        assert.equal(await slider.getAttribute('aria-valuenow'), '12');
        assert.equal(await slider.locator('xpath=ancestor::*[contains(@class,"cindy-slider")][1]').getAttribute('data-disabled'), '');
        assert.equal(await slider.evaluate(el => getComputedStyle(el.closest('.cindy-slider')).opacity), '0.5');
      }
      await ui.capture('blur-suspended');
    }
    if (ui.data.tab === 'general') {
      assert.equal(await panel.locator('#settings-language [role="combobox"]').getAttribute('data-setting-id'), 'general.displayLanguage');
      if (ui.locale.includes('lzh')) {
        const classical = panel.locator('#settings-classical-language [role="combobox"]');
        assert.equal(await classical.count(), 2);
        for (const control of await classical.all()) assert.equal(await control.getAttribute('data-setting-id'), 'general.classicalLanguage');
      }
    }
    for (let i = 0; i < 20; i++) {
      const disclosure = panel.locator('button[aria-expanded="false"]:not([aria-haspopup]):not([role="combobox"]):not([data-state])').first();
      if (!await disclosure.count()) break;
      await disclosure.click();
    }
    const scroller = panel.locator('xpath=../..');
    const height = await scroller.evaluate(el => el.scrollHeight);
    const viewport = await scroller.evaluate(el => el.clientHeight);
    assert.ok(viewport > 0, 'settings scroll container has a measurable height');
    for (let top = 0; top < height; top += viewport) {
      await scroller.evaluate((el, value) => { el.scrollTop = value; }, top);
      await ui.capture(`rows-${top}`);
    }
    const entry = await panel.evaluate((el, tab) => {
      const controls = [...el.querySelectorAll('[data-setting-id]')].reverse();
      const entries = window.settingsFixtureEntries;
      return controls.map(control => entries.find(item => item.id === control.dataset.settingId && item.tab === tab))
        .find(item => item && document.getElementById(item.targetId))
        ?? entries.find(item => item.tab === tab && item.targetId === el.id);
    }, ui.data.tab);
    assert.ok(entry, 'page has a searchable definition');
    const search = page.getByRole('combobox', { name: await ui.t('settings.search.ariaLabel') });
    await search.fill(await ui.t(entry.titleKey));
    await page.locator('[id="settings-search-result-' + entry.id + '"]').click();
    const target = page.locator('[id="' + entry.targetId + '"]');
    await page.waitForFunction(id => {
      const el = document.getElementById(id);
      const rect = el?.getBoundingClientRect();
      return el?.classList.contains('settings-search-target-highlight') && rect.top >= 0 && rect.top < innerHeight;
    }, entry.targetId);
    assert.equal(await panel.getAttribute('id'), 'settings-panel-' + ui.data.tab);
    assert.ok(await target.isVisible());
    await ui.capture('search-target');
    if (ui.data.customAuxiliary) {
      const preferred = 'settings.auxiliaryModels.preferred.label';
      await search.fill(await ui.t(preferred));
      await page.locator('[id="settings-search-result-' + preferred + '"]').click();
      await panel.locator('#settings-panel-model-groups #settings-search-target-personalization-auxiliary-models.settings-search-target-highlight').waitFor();
      assert.equal(await panel.getAttribute('id'), 'settings-panel-providers');
      for (const slot of ['preferred', 'fallback1', 'fallback2']) {
        const trigger = panel.locator('button[data-setting-id="settings.auxiliaryModels.' + slot + '.label"]');
        await trigger.waitFor();
        assert.equal(await trigger.count(), 1);
        assert.equal(await trigger.getAttribute('aria-haspopup'), 'listbox');
      }
      await ui.capture('auxiliary-search-target');
    }
  },
};
