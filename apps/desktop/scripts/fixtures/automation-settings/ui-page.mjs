import assert from 'node:assert/strict';

export default {
  name: 'automation-settings',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 1000 },
  real: 'ComputerUseSection, independent configuration reads, localized loading/error rows and existing browser/computer/Android controls',
  notCovered:
    'Real IPC, browser discovery and device permissions; timeout and stale response behavior is covered by ComputerUseSection.browserHealth.test.tsx',
  cases: {
    default: { about: 'All settings loaded' },
    'local-default': { about: 'The browser switch describes the local default and where to edit remote project settings' },
    'custom-browser': { about: 'Selected Chromium app in a nonstandard location, with a dedicated profile' },
    'custom-browser-missing': { about: 'An unavailable selection can be changed or reset without silently switching browsers' },
    'host-client': { about: 'Host-managed external browser; the Desktop app picker and reset are hidden' },
    'mac-control-permission': { about: 'macOS 27.3 opens the missing control permission for CuaDriver.' },
    'driver-rate-limited': {
      about:
        'cua-driver installed, update check rate-limited by GitHub: the row names the rate limit instead of a generic failure',
    },
    'driver-auto-updated': {
      about: 'Driver updated in the background to the tested mirror version: the row says it was automatic',
    },
    loading: {
      about:
        'Browser detection and computer configuration remain pending; other controls stay usable',
    },
    error: {
      about:
        'Backend configuration fails twice, showing localized recovery inside the browser card',
    },
    'browser-updating': { about: 'Plugin update waits for browser work and reconnects without an outdated-plugin warning' },
    'browser-selection': { about: 'A changed extension source requires selection, not a plugin update' },
    'my-browser-disconnected': { about: 'Disconnected extension is not presented as missing or requiring reinstall' },
    'my-browser-probe-failed': { about: 'Probe failure does not show the extension store instruction' },
    'my-browser-no-chrome': { about: 'Without Chrome or Edge, My browser asks for Chrome before the plugin and extension steps' },
    'my-browser': {
      about: 'My browser selected while login copying is on; the login copy switch stays hidden',
    },
  },
  async check(page, ui) {
    const browser = page.getByRole('switch', {
      name: await ui.t('settings.computerUse.browser.toggleAria'),
    });
    await browser.waitFor();
    await page.waitForFunction(
      () => !document.querySelector('#automation-browser button[role="switch"]')?.disabled,
    );
    assert.ok(await browser.isEnabled());
    if (ui.case === 'local-default') {
      const scopeHint = await ui.t('settings.computerUse.browser.userDefaultScopeHint');
      assert.ok(await page.getByText(scopeHint).isVisible());
      assert.equal(await page.getByText(await ui.t('settings.computerUse.browser.toggleHint'), { exact: true }).count(), 0);
    }
    assert.ok(
      await page
        .getByText(await ui.t('settings.computerUse.android.title'), { exact: true })
        .isVisible(),
    );
    const loginCopy = page.getByRole('switch', {
      name: await ui.t('settings.computerUse.realProfile.toggleAria'),
    });
    if (ui.case === 'default') await loginCopy.waitFor();
    if (ui.case === 'host-client') {
      await loginCopy.waitFor();
      await page.getByRole('button', { name: await ui.t('settings.computerUse.browser.openForLogin') }).waitFor();
      for (const action of ['choose', 'reset']) {
        assert.equal(await page.getByRole('button', { name: await ui.t(`settings.computerUse.customBrowser.${action}`) }).count(), 0);
      }
    }
    if (ui.case.startsWith('custom-browser')) {
      await page.getByRole('button', { name: await ui.t('settings.computerUse.customBrowser.reset') }).waitFor();
      assert.equal(await loginCopy.count(), 0);
      const login = page.getByRole('button', { name: await ui.t('settings.computerUse.browser.openForLogin') });
      if (ui.case === 'custom-browser') await login.waitFor();
      else {
        await page.getByText(await ui.t('settings.computerUse.customBrowser.invalid'), { exact: true }).waitFor();
        assert.equal(await login.count(), 0);
      }
    }
    if (ui.case === 'mac-control-permission') {
      const pane = page.getByText(await ui.t('macControlPermission.pane'), { exact: true });
      await pane.scrollIntoViewIfNeeded();
      assert.ok(await page.getByText(await ui.t('macControlPermission.review', { app: 'CuaDriver' })).isVisible());
      await ui.capture('driver-permission');
      await page.getByRole('switch', { name: await ui.t('settings.computerUse.directControl.toggleAria') }).click();
      await page.waitForFunction(() => document.documentElement.dataset.openedSettings?.endsWith('?Privacy_Accessibility'));
    }
    if ((ui.case.startsWith('my-browser') || ['browser-updating', 'browser-selection'].includes(ui.case))) {
      await page
        .getByRole('radio', {
          name: await ui.t('settings.computerUse.browserBackend.userBrowser.title'),
          checked: true,
        })
        .waitFor();
      assert.equal(await loginCopy.count(), 0);
    }
    if (ui.case === 'browser-updating' || ui.case === 'browser-selection') {
      const prefix = 'settings.computerUse.browserBackend.userBrowserSetup.';
      await page.getByText(await ui.t(prefix + (ui.case === 'browser-updating' ? 'updatingTitle' : 'selectPluginTitle')), { exact: true }).waitFor();
      assert.equal(await page.getByText(await ui.t(prefix + 'updatePluginTitle'), { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t(prefix + 'selectPlugin'), exact: true }).count(), ui.case === 'browser-updating' ? 0 : 1);
    }
    if (ui.case === 'my-browser-disconnected') {
      await page.getByText(await ui.t('settings.computerUse.browserBackend.userBrowserSetup.connectExtensionTitle'), { exact: true }).waitFor();
      assert.ok(await page.getByRole('button', { name: await ui.t('settings.computerUse.browserBackend.userBrowserSetup.openExtensionStore') }).isVisible());
    }
    if (ui.case === 'my-browser-no-chrome') {
      await page.getByText(await ui.t('settings.computerUse.browserBackend.userBrowserSetup.installBrowserTitle'), { exact: true }).waitFor();
      assert.ok(await page.getByRole('button', { name: await ui.t('settings.computerUse.browser.download') }).isVisible());
      assert.equal(await page.getByRole('button', { name: await ui.t('settings.computerUse.browserBackend.userBrowserSetup.openExtensionStore') }).count(), 0);
    }
    if (ui.case === 'my-browser-probe-failed') {
      await page.getByRole('alert').waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('settings.computerUse.browserBackend.userBrowserSetup.openExtensionStore') }).count(), 0);
    }
    if (ui.case === 'error') {
      await page
        .getByRole('button', { name: await ui.t('settings.computerUse.configurationRead.retry') })
        .waitFor();
    }
    if (ui.case === 'driver-rate-limited') {
      await page
        .getByText(await ui.t('settings.computerUse.directControl.update.rateLimited'), {
          exact: true,
        })
        .waitFor();
      assert.equal(
        await page
          .getByText(await ui.t('settings.computerUse.directControl.update.checkFailed'), {
            exact: true,
          })
          .count(),
        0,
      );
      assert.ok(
        await page
          .getByRole('button', {
            name: await ui.t('settings.computerUse.directControl.update.retry'),
          })
          .isVisible(),
      );
    }
    if (ui.case === 'driver-auto-updated') {
      await page
        .getByText(
          await ui.t('settings.computerUse.directControl.update.autoUpdated', { version: '0.28.2' }),
          { exact: true },
        )
        .waitFor();
      assert.equal(
        await page
          .getByText(await ui.t('settings.computerUse.directControl.update.upToDate'), {
            exact: true,
          })
          .count(),
        0,
      );
    }
    if (ui.case === 'loading') {
      assert.ok(
        await page
          .getByRole('switch', {
            name: await ui.t('settings.computerUse.directControl.toggleAria'),
          })
          .isDisabled(),
      );
      assert.equal(
        await page
          .getByText(await ui.t('settings.computerUse.browser.notDetected'), { exact: true })
          .count(),
        0,
      );
    }
  },
};
