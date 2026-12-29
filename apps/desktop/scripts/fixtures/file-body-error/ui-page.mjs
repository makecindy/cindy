import assert from 'node:assert/strict';

export default {
  name: 'file-body-error',
  entry: './fixture.tsx',
  viewport: { width: 180, height: 160 },
  real: 'useFileContent reloads, FileBodyView load/save error branches, product typography, themes and translations',
  notCovered: 'Filesystem/IPC, full sidebar interaction and OS clipboard; these require full mock-client acceptance',
  cases: {
    'late-save': {
      about: 'A delayed save receipt preserves the newer external change warning and local edits',
      viewport: { width: 540, height: 320 },
    },
    'external-change': {
      about: 'External disk modification while editing a code file shows an immediate warning and blocks the first manual save',
      viewport: { width: 480, height: 320 },
    },
    'target-changed': {
      about: 'Retargeting to a large remote file retains the dirty editor; rejected save explains how to reopen safely',
      viewport: { width: 360, height: 320 },
    },
    'not-utf8': {
      about: 'Text in another encoding opens read-only with the reason above it',
      viewport: { width: 520, height: 260 },
      data: { content: 'name = example\ntitle = \uFFFD\uFFFD\uFFFD\uFFFD\n' },
    },
    default: {
      about: 'Continuous Windows path wraps in a narrow pane and scrolls from start to end',
      data: { message: `Error: ENOENT: no such file or directory, realpath 'C:\\projects\\${'VeryLongDirectoryName'.repeat(12)}\\missing.txt'` },
    },
    posix: {
      about: 'A long POSIX path with Unicode and spaces remains readable',
      data: { message: `Error: ENOENT: no such file or directory, realpath '/projects/测试 project/${'nested-directory/'.repeat(18)}missing.txt'` },
    },
    short: {
      about: 'Short friendly errors stay centered and do not need scrolling',
      viewport: { width: 360, height: 240 },
      data: { message: '[DEVICE_LINK_DEVICE_OFFLINE]' },
    },
  },
  async check(page, ui) {
    if (ui.case === 'late-save') {
      const editor = page.locator('.cm-content');
      const draft = 'const version = 1; const draft = 3;';
      const alert = page.getByRole('alert');
      await editor.fill('const version = 1; const draft = 2;');
      await editor.press(ui.platform === 'darwin' ? 'Meta+s' : 'Control+s');
      try {
        await editor.fill(draft);
        await ui.emit('file-event', { workdir: '/fixture', relPath: 'src/app.ts', type: 'change' });
        await alert.waitFor({ state: 'visible' });
      } finally {
        assert.equal(await ui.emit('save-receipt', {}), 1);
      }
      await ui.capture('final');
      assert.equal(await editor.textContent(), draft);
      if (ui.role === 'after') assert.equal(await alert.isVisible(), true);
      return;
    }
    if (ui.case === 'external-change') {
      const editor = page.locator('.cm-content');
      await editor.fill('const version = 1; const localEdit = true;');
      await ui.emit('file-event', { workdir: '/fixture', relPath: 'src/app.ts', type: 'change' });
      const alert = page.getByRole('alert');
      await alert.waitFor({ state: 'visible' });
      const expectedAlert = await ui.t('ccAgent.workdirBrowse.fileBody.saveFailed', {
        message: await ui.t('ccAgent.workdirBrowse.fileBody.externalChangeManualBlocked'),
      });
      assert.equal(await alert.textContent(), expectedAlert);
      await editor.press(ui.platform === 'darwin' ? 'Meta+s' : 'Control+s');
      assert.equal(await alert.textContent(), expectedAlert);
      assert.equal(await editor.textContent(), 'const version = 1; const localEdit = true;');
      return;
    }
    if (ui.case === 'target-changed') {
      const editor = page.locator('.cm-content');
      await editor.fill('Unsaved draft');
      await ui.emit('file-event', { workdir: '/fixture', relPath: 'alias', type: 'change' });
      assert.equal(await editor.textContent(), 'Unsaved draft');
      await editor.press(ui.platform === 'darwin' ? 'Meta+s' : 'Control+s');
      const alert = page.getByRole('alert');
      await alert.waitFor({ state: 'visible' });
      assert.equal(await alert.textContent(), await ui.t('ccAgent.workdirBrowse.fileBody.saveFailed', {
        message: await ui.t('ccAgent.workdirBrowse.fileBody.targetChanged'),
      }));
      assert.equal(await editor.textContent(), 'Unsaved draft');
      return;
    }
    if (ui.case === 'not-utf8') {
      await page.getByText(await ui.t('ccAgent.workdirBrowse.fileBody.notUtf8Notice')).waitFor({ state: 'visible' });
      assert.equal(await page.locator('.cm-content').getAttribute('contenteditable'), 'false');
      return;
    }
    const viewport = page.locator('[data-error-viewport]');
    const error = viewport.locator(':scope > div');
    const geometry = await error.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect();
      const rects = [...range.getClientRects()].filter(r => r.width && r.height);
      return {
        clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
        clientHeight: el.clientHeight, scrollHeight: el.scrollHeight,
        firstTop: Math.min(...rects.map(r => r.top)) - box.top,
        lastBottom: Math.max(...rects.map(r => r.bottom)) - box.top,
        horizontalOverflow: rects.some(r => r.left < box.left - 1 || r.right > box.right + 1),
      };
    });
    assert.equal(geometry.horizontalOverflow, false, 'Every text fragment must fit horizontally');
    assert.ok(geometry.scrollWidth <= geometry.clientWidth + 1, 'No hidden horizontal text');
    assert.ok(geometry.firstTop >= 0, 'The beginning must be reachable at scrollTop=0');
    if (ui.case === 'short') {
      assert.equal(geometry.scrollHeight, geometry.clientHeight);
      assert.ok(Math.abs((geometry.firstTop + geometry.lastBottom) / 2 - geometry.clientHeight / 2) <= 2);
    } else {
      assert.ok(geometry.scrollHeight > geometry.clientHeight, 'Fixture must require vertical scrolling');
      await error.hover();
      await page.mouse.wheel(0, 10000);
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-error-viewport] > div');
        return el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
      });
      assert.equal(await error.evaluate(el => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let last;
        while (walker.nextNode()) last = walker.currentNode;
        const range = document.createRange();
        range.setStart(last, last.length - 1);
        range.setEnd(last, last.length);
        const rect = range.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return rect.top >= box.top && rect.bottom <= box.bottom + 1;
      }), true, 'The final character must be visible after scrolling');
      await ui.capture('scrolled-to-end');
      await error.evaluate(el => { el.scrollTop = 0; });
    }
    const point = await error.evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(point.x, point.y, { clickCount: 3 });
    assert.equal(await page.evaluate(() => getSelection()?.toString().trim()), (await error.textContent()).trim());
    await ui.capture('selected-full-error');
    await page.evaluate(() => getSelection()?.removeAllRanges());
  },
};
