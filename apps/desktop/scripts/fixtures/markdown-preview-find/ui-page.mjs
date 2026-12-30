import assert from 'node:assert/strict';

export default {
  name: 'markdown-preview-find',
  entry: './markdown-preview-find-fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'TextLightbox, MarkdownRenderer, FindInPageBar, FileBodyView, WorkdirBrowseSidebar, ChatInput and AskUserQuestionPrompt keyboard handling, fullscreen video menus and shortcut ownership',
  notCovered: 'Installed release, native menus/IME, PDF/draw.io, file/search backends, microphone capture and ASR; file/search data, video bytes, voice state and draft UUIDs are controlled fixtures',
  stubs: {
    'src/renderer/voice-input/workletUrl': 'export function getVoiceInputWorkletUrl() { return "/fixture-worklet.js"; }',
    'src/renderer/voice-input/captureSession': `export async function startVoiceInputCaptureSession(options) {
      options.setEngine({ drainBufferedAudio: async () => {}, stop: async () => {} });
      options.onCaptureReady?.();
      return { ok: true, drainPendingChunks: () => {} };
    }`,
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview':
      'export function PdfPreview() { throw new Error("PDF is outside this Markdown fixture"); }',
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview':
      'export function DrawioPreview() { throw new Error("draw.io is outside this Markdown fixture"); }',
    'src/renderer/voice-input/useVoiceInput': `
      import { useState } from 'react';
      export function useVoiceInput() {
        const [state, setState] = useState('listening');
        window.__fixtureVoiceState = state;
        return { state, isListening: state === 'listening', isBusy: state !== 'idle',
          draftText: state === 'idle' ? '' : '保留的语音草稿', draftSource: 'partial', draftRange: null,
          getState: () => state, prepare: async () => {},
          start: async () => setState('listening'), stop: async () => setState('idle'),
          cancel: async () => { window.__fixtureVoiceCancels = (window.__fixtureVoiceCancels || 0) + 1; setState('idle'); },
          getLastRefinement: () => null, getLastSubmittedText: () => '' };
      }`,
  },
  cases: {
    'table-pipes': { about: 'Save and reopen an editable Markdown table with literal pipes in text, bold and code cells' },
    'solidity-preview': { about: '#9479: real TextLightbox renders Solidity syntax and keeps document search' },
    'solidity-file-body': { about: '#9479: real file-browser editor renders Solidity syntax' },
    'markdown-images-preview': { about: 'Real TextLightbox renders Markdown carousel + images and opens document gallery ImageLightbox' },
    'markdown-images-file-body': { about: 'Real FileBodyView renders Markdown carousel + inline images and opens ImageLightbox gallery' },
    default: { about: 'Document-only matching, visible pointer targets, table navigation and Escape order' },
    'background-editor': { about: 'An existing file-editor search yields shortcuts to the foreground preview' },
    'source-find': { about: 'Markdown source search owns Find and Escape ahead of global search' },
    'source-background-editor': { about: 'Source search reopens without stealing or closing a covered editor search' },
    'nested-mermaid': { about: 'A diagram opened from the document owns shortcuts until it closes' },
    'sequence-svg': { about: 'Save a dark or forest sequence diagram and view the exported SVG on white without application styles' },
    'sequence-svg-default': { about: 'Save a sequence diagram using the application theme and check its preview background' },
    'sequence-svg-inherited': { about: 'Open a saved diagram whose message color comes from the surrounding preview' },
    'loading-editor': { about: 'The foreground document owns find and Escape before its file read completes' },
    'focus-restore': { about: 'Closing find restores the document toolbar opener for keyboard navigation' },
    'ime-escape': { about: 'An IME-cancelling Escape and its repeats keep search open until a new press' },
    'outside-focus': { about: 'Focus stays in the preview; Escape closes find first from the document body' },
    'background-project-search': { about: 'The covered project-search sidebar retains its mode and query until the document closes' },
    'background-ask-voice': { about: 'Preview Escape preserves question-card dictation and its answer draft' },
    'background-voice': { about: 'Preview Escape leaves the real composer voice-cancel handler untouched until the document closes' },
    'fullscreen-video': { about: 'Fullscreen video exit and menus preserve search until a fresh Escape' },
    'json-preview': { about: 'Non-Markdown preview owns Cmd+F: the search bar lives inside the lightbox and matches JSON content' },
    'toolbar-tooltip': { about: 'Focused and hovered toolbar tooltips own Escape before document find' },
  },
  async check(page, ui) {
    if (ui.case === 'table-pipes') {
      const table = page.locator('[data-table-file] .cm-md-table-widget');
      const cell = table.locator('td').nth(1);
      await cell.waitFor();
      await ui.capture('table-open');
      if (ui.role !== 'before') {
        assert.equal(await cell.textContent(), 'macOS|Windows');
        assert.equal(await table.locator('strong').textContent(), '预览|稳定');
        assert.equal(await table.locator('code').textContent(), 'info|warn');
      }
      await cell.click();
      await page.keyboard.press('End');
      await page.keyboard.insertText('|Linux');
      await page.keyboard.press(ui.platform === 'darwin' ? 'Meta+s' : 'Control+s');
      await page.waitForFunction(() => document.querySelector('[data-table-file]')?.dataset.tableFile.includes('macOS\\|Windows\\|Linux'));
      await page.getByRole('button', { name: '重新打开清单' }).click();
      await cell.waitFor();
      await ui.capture('table-reopened');
      assert.equal(await table.locator('td').count(), 9);
      if (ui.role !== 'before') {
        assert.equal(await cell.textContent(), 'macOS|Windows|Linux');
        await cell.click();
        await page.keyboard.press('End');
        await page.keyboard.insertText('!');
        assert.notEqual(await cell.getAttribute('data-draft'), null);
        await page.keyboard.press('Backspace');
        assert.equal(await cell.textContent(), 'macOS|Windows|Linux');
        assert.equal(await cell.getAttribute('data-draft'), null);
      }
      return;
    }
    if (ui.case.startsWith('sequence-svg')) {
      await page.getByTestId('open-preview').click();
      const card = page.locator('[data-text-lightbox-card]');
      await card.getByRole('button', { name: await ui.t('chat.mermaid.clickToZoom'), exact: true }).click();
      const overlay = page.locator('[data-mermaid-lightbox-overlay]');
      await overlay.locator('svg[aria-roledescription="sequence"] .messageText').first().waitFor();
      await ui.capture('sequence-preview');
      await overlay.getByRole('button', { name: await ui.t('chat.media.saveAs'), exact: true }).click();
      const saved = page.locator('img[data-saved-diagram]');
      await saved.waitFor();
      const pixel = await saved.evaluate(image => {
        const ctx = image.ownerDocument.createElement('canvas').getContext('2d');
        ctx.drawImage(image, 0, 0);
        return { type: image.src.split(';', 1)[0], rgba: [...ctx.getImageData(1, 1, 1, 1).data] };
      });
      await ui.capture('sequence-saved');
      assert.equal(pixel.type, 'data:image/svg+xml');
      if (ui.case === 'sequence-svg-inherited' && ui.theme === 'dark' && ui.role !== 'before') {
        const label = await overlay.locator('svg[aria-roledescription="sequence"] .messageText').first().evaluate(el => {
          const box = el.getBoundingClientRect();
          const frame = el.ownerSVGElement.getBoundingClientRect();
          return [(box.x - frame.x) / frame.width, (box.y - frame.y) / frame.height, box.width / frame.width, box.height / frame.height];
        });
        const brightPixels = await saved.evaluate((image, [x, y, w, h]) => {
          const canvas = image.ownerDocument.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          const { data } = ctx.getImageData(x * canvas.width, y * canvas.height, w * canvas.width, h * canvas.height);
          let bright = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (Math.min(data[i], data[i + 1], data[i + 2]) > 160 && data[i + 3] > 200) bright++;
          }
          return bright;
        }, label);
        assert.ok(brightPixels > 10, `Expected visible light message pixels, found ${brightPixels}`);
      }
      if (ui.role !== 'before') {
        assert.equal(pixel.rgba[3], ui.theme === 'dark' || ui.case === 'sequence-svg-default' ? 255 : 0);
        if (ui.theme === 'dark') assert.ok(Math.max(...pixel.rgba.slice(0, 3)) < 128);
      }
      return;
    }
    const findKey = ui.platform === 'darwin' ? 'Meta+f' : 'Control+f';
    if (ui.case === 'markdown-images-preview') {
      await page.getByTestId('open-preview').click();
      const card = page.locator('[data-text-lightbox-card]');
      await card.waitFor();
      await card.locator('[data-markdown-carousel]').waitFor();
      await card.locator('[data-markdown-carousel-counter]').getByText('1 / 2', { exact: true }).waitFor();
      await ui.capture('markdown-images-carousel-slide1');
      await card.getByRole('button', { name: await ui.t('chat.media.nextImage'), exact: true }).click();
      await card.locator('[data-markdown-carousel-counter]').getByText('2 / 2', { exact: true }).waitFor();
      await ui.capture('markdown-images-carousel-slide2');
      await card.getByRole('button', { name: 'Light Mode', exact: true }).click();
      await page.getByText('2 / 3', { exact: true }).waitFor();
      await ui.capture('markdown-images-lightbox-gallery');
      await page.keyboard.press('Escape');
      await page.getByText('2 / 3', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(await card.isVisible(), true);
      return;
    }
    if (ui.case === 'markdown-images-file-body') {
      const root = page.locator('[data-images-file-body]');
      await root.locator('[data-cm-md-carousel]').waitFor();
      await root.locator('.cm-md-carousel-counter').getByText('1 / 2', { exact: true }).waitFor();
      await ui.capture('markdown-file-body-carousel');
      await root.locator('.cm-md-carousel-btn').last().click();
      await root.locator('.cm-md-carousel-counter').getByText('2 / 2', { exact: true }).waitFor();
      await root.locator('.cm-md-carousel-stage .cm-md-image-clickable').click();
      await page.getByText('2 / 3', { exact: true }).waitFor();
      await ui.capture('markdown-file-body-lightbox');
      await page.keyboard.press('Escape');
      await page.getByText('2 / 3', { exact: true }).waitFor({ state: 'detached' });
      return;
    }
    if (ui.case.startsWith('solidity-')) {
      if (ui.case === 'solidity-preview') await page.getByTestId('open-preview').click();
      const root = page.locator(ui.case === 'solidity-preview' ? '[data-text-lightbox-card]' : '[data-solidity-file-body]');
      await root.locator('.cm-content').waitFor();
      await page.waitForFunction(selector => {
        const content = document.querySelector(`${selector} .cm-content`);
        if (!content) return false;
        const spans = [...content.querySelectorAll('span')];
        const color = token => {
          const span = spans.find(el => el.textContent === token);
          return span ? getComputedStyle(span).color : null;
        };
        const keyword = color('contract'), string = color('"hello"');
        return keyword && string && keyword !== string
          && keyword !== getComputedStyle(content).color
          && color('require') === keyword && color('revert') === keyword;
      }, ui.case === 'solidity-preview' ? '[data-text-lightbox-card]' : '[data-solidity-file-body]');
      assert.match(await root.locator('.cm-content').innerText(), /string public message = "hello";/);
      await ui.capture('solidity-highlighted');
      await page.keyboard.press(findKey);
      const bar = root.locator('[data-doc-search-bar]');
      await bar.waitFor();
      await bar.getByRole('textbox').fill('message');
      await bar.getByText('1/1', { exact: true }).waitFor();
      await ui.capture('solidity-search');
      return;
    }
    if (ui.case === 'json-preview') {
      await page.getByTestId('open-preview').click();
      const card = page.locator('[data-text-lightbox-card]');
      await card.waitFor();
      await page.keyboard.press(findKey);
      const bar = card.locator('[data-doc-search-bar]');
      await bar.waitFor();
      await bar.getByRole('textbox').fill('苹果');
      await bar.getByText('1/1', { exact: true }).waitFor();
      assert.equal(await page.getByRole('searchbox').count(), 0);
      await ui.capture('json-search');
      return;
    }
    const editor = ['background-editor', 'loading-editor', 'source-background-editor'].includes(ui.case);
    const projectSearch = ui.case === 'background-project-search';
    const projectInput = page.locator('input[data-workdir-search-input]');
    if (projectSearch) {
      await page.getByRole('button', { name: await ui.t('ccAgent.workdirBrowse.searchPanel.searchFiles'), exact: true }).click();
      await projectInput.fill('needle');
    } else if (!['focus-restore', 'toolbar-tooltip'].includes(ui.case)) {
      await page.keyboard.press(findKey);
      if (editor) await page.locator('[data-doc-search-bar]').waitFor();
      else await page.getByRole('searchbox').waitFor();
    }
    if (ui.case === 'source-background-editor') {
      await page.locator('[data-doc-search-bar] input').fill('苹果');
      await page.getByText('1/1', { exact: true }).waitFor();
    }
    if (ui.case === 'background-ask-voice') {
      await page.getByRole('textbox').fill('已有回答');
      await page.getByTestId('ask-user-voice').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="ask-user-voice"]')?.getAttribute('aria-pressed') === 'true');
      await page.waitForFunction(() => document.querySelector('[data-testid="ask-user-voice"]')?.getAttribute('aria-busy') === 'false');
      await page.evaluate(() => window.__uiPage.emit('voice-dictation', {
        type: 'draft', runId: 'fixture-ask-voice', text: '保留的回答语音', source: 'partial',
      }));
    }
    await page.getByTestId('open-preview').click();
    const card = page.locator('[data-text-lightbox-card]');
    const body = page.locator('[data-text-lightbox-search-root]');
    await card.waitFor();
    if (ui.case === 'loading-editor') {
      await page.keyboard.press(findKey);
      const loadingInput = card.getByRole('searchbox');
      await loadingInput.waitFor();
      await loadingInput.fill('苹果');
      await card.getByText('0/0', { exact: true }).waitFor();
      await ui.capture('loading-search');
      await page.keyboard.press('Escape');
      await loadingInput.waitFor({ state: 'detached' });
      assert.equal(await card.isVisible(), true);
      await page.keyboard.press(findKey);
      await loadingInput.fill('苹果');
      const stream = await page.evaluate(() => {
        const background = document.createElement('p');
        background.dataset.fixtureStream = '';
        document.body.append(background);
        let tokens = 0;
        return window.setInterval(() => { background.textContent = `streaming ${++tokens}`; }, 20);
      });
      try {
        await page.evaluate(() => window.dispatchEvent(new Event('fixture-preview-ready')));
        await card.getByText('1/2', { exact: true }).waitFor({ timeout: 3000 });
        await page.waitForFunction(() => {
          const root = document.querySelector('[data-text-lightbox-search-root]');
          const match = [...(CSS.highlights.get('cindy-find-in-page-active') || [])][0];
          if (!root || !match) return false;
          const viewport = root.getBoundingClientRect();
          const rect = match.getBoundingClientRect();
          return root.scrollTop > 0 && rect.top >= viewport.top && rect.bottom <= viewport.bottom;
        }, undefined, { timeout: 3000 });
        await ui.capture('loaded-first-match');
      } finally {
        await page.evaluate(timer => {
          clearInterval(timer);
          document.querySelector('[data-fixture-stream]')?.remove();
        }, stream);
      }
    }
    await card.getByRole('heading', { name: 'Markdown 查找验证', exact: true }).waitFor();
    if (['source-find', 'source-background-editor'].includes(ui.case)) {
      await card.getByRole('button', { name: await ui.t('attachmentPreview.find'), exact: true }).click();
      const sourceInput = card.locator('[data-doc-search-bar] input');
      await sourceInput.fill('苹果');
      await card.getByText('1/2', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await sourceInput.waitFor({ state: 'detached' });
      assert.equal(await card.isVisible(), true);
      await page.keyboard.press(findKey);
      await sourceInput.waitFor();
      assert.equal(await sourceInput.evaluate(el => document.activeElement === el), true);
      await sourceInput.fill('苹果');
      await page.keyboard.press('Enter');
      await card.getByText('2/2', { exact: true }).waitFor();
      assert.equal(await page.getByRole('searchbox').count(), 0);
      await ui.capture('source-search');
      await page.keyboard.press('Escape');
      await sourceInput.waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
      if (editor) {
        assert.equal(await page.locator('[data-doc-search-bar] input').inputValue(), '苹果');
        await page.getByText('1/1', { exact: true }).waitFor();
      } else {
        await page.keyboard.press(findKey);
        await page.getByRole('searchbox').fill('苹果');
        await page.getByText('1/1', { exact: true }).waitFor();
      }
      return;
    }
    const opener = card.getByRole('button', { name: await ui.t('chat.textLightbox.copyAll'), exact: true });
    if (['focus-restore', 'toolbar-tooltip'].includes(ui.case)) await opener.focus();
    await page.keyboard.press(findKey);
    await ui.capture('preview-find-opened');
    await body.waitFor();
    const input = card.getByRole('searchbox');
    await input.click();
    await input.fill('苹果');
    await card.getByText('1/2', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => {
      const root = document.querySelector('[data-text-lightbox-search-root]');
      return [...CSS.highlights.get('cindy-find-in-page-match')].every(range => root.contains(range.startContainer));
    }), true);
    await ui.capture('document-search');
    if (ui.case === 'fullscreen-video') {
      const video = card.locator('video');
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
      await page.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
      await video.evaluate(async player => {
        const changed = new Promise(resolve => document.addEventListener('fullscreenchange', resolve, { once: true }));
        await player.requestFullscreen();
        await changed;
      });
      await video.focus();
      await page.keyboard.press(findKey);
      assert.equal(await input.count(), 0);
      assert.equal(await video.evaluate(player => document.activeElement === player), true);
      await video.evaluate(async player => {
        const changed = new Promise(resolve => document.addEventListener('fullscreenchange', resolve, { once: true }));
        await document.exitFullscreen();
        await changed;
        player.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        player.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
      });
      await page.waitForFunction(() => !document.fullscreenElement);
      assert.equal(await card.isVisible(), true);
      await ui.capture('fullscreen-exit-keeps-document-with-find-closed');
      await page.keyboard.press(findKey);
      await input.fill('苹果');
      await card.getByText('1/2', { exact: true }).waitFor();
      for (const order of ['key-first', 'exit-first']) {
        await video.evaluate(async player => {
          const changed = new Promise(resolve => document.addEventListener('fullscreenchange', resolve, { once: true }));
          await player.requestFullscreen();
          await changed;
        });
        await page.waitForFunction(() => document.fullscreenElement?.tagName === 'VIDEO');
        await video.focus();
        await page.keyboard.press(findKey);
        assert.equal(await video.evaluate(player => document.activeElement === player), true);
        if (order === 'key-first') {
          await page.keyboard.press('Escape');
        } else {
          await video.evaluate(async player => {
            const changed = new Promise(resolve => document.addEventListener('fullscreenchange', resolve, { once: true }));
            await document.exitFullscreen();
            await changed;
            player.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            player.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
          });
        }
        assert.equal(await input.count(), 1);
        await page.waitForFunction(() => !document.fullscreenElement);
        await card.getByText('1/2', { exact: true }).waitFor();
        await ui.capture(`fullscreen-${order}-keeps-search`);
        await page.keyboard.press('Escape');
        await input.waitFor({ state: 'detached' });
        assert.equal(await card.count(), 1);
        await page.keyboard.press(findKey);
        await input.fill('苹果');
        await card.getByText('1/2', { exact: true }).waitFor();
      }
      await video.evaluate(async player => {
        const changed = new Promise(resolve => document.addEventListener('fullscreenchange', resolve, { once: true }));
        await player.requestFullscreen();
        await changed;
      });
      await page.waitForFunction(() => document.fullscreenElement?.tagName === 'VIDEO');
      await video.click({ button: 'right', position: { x: 180, y: 140 } });
      const menu = card.getByRole('menu');
      await menu.waitFor();
      assert.equal(await menu.evaluate(el => Boolean(el.closest('dialog')?.matches(':modal'))), true);
      await ui.capture('fullscreen-video-menu');
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      assert.equal(await input.count(), 1);
      if (await page.evaluate(() => Boolean(document.fullscreenElement))) {
        await page.keyboard.press('Escape');
        assert.equal(await input.count(), 1);
      }
      await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('dialog'));
      await card.getByText('1/2', { exact: true }).waitFor();
      await ui.capture('video-menu-keeps-search');
    }
    if (ui.case === 'toolbar-tooltip') {
      for (const interaction of ['focus', 'hover']) {
        if (interaction === 'focus') {
          for (let tab = 0; tab < 20 && !await opener.evaluate(el => document.activeElement === el); tab += 1) {
            await page.keyboard.press('Shift+Tab');
          }
          assert.equal(await opener.evaluate(el => document.activeElement === el), true);
        } else {
          await input.focus();
          await opener.hover();
        }
        const tooltip = page.getByRole('tooltip', { name: await ui.t('chat.textLightbox.copyAll'), exact: true });
        await tooltip.waitFor();
        const tooltipId = await tooltip.getAttribute('id');
        await page.keyboard.press('Escape');
        assert.equal(await input.isVisible(), true);
        await page.locator(`[id="${tooltipId}"]`).waitFor({ state: 'detached' });
        await card.getByText('1/2', { exact: true }).waitFor();
        await body.click({ position: { x: 20, y: 120 } });
      }
      await ui.capture('tooltip-keeps-search');
    }
    if (ui.case === 'ime-escape') {
      await input.dispatchEvent('compositionstart');
      await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
      await input.dispatchEvent('compositionend');
      await input.dispatchEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true });
      assert.equal(await input.isVisible(), true);
      await input.dispatchEvent('keyup', { key: 'Escape', bubbles: true });
      await card.getByText('1/2', { exact: true }).waitFor();
      await ui.capture('ime-cancel-keeps-search');
    }
    if (ui.case === 'nested-mermaid') {
      const diagramTrigger = card.getByRole('button', { name: await ui.t('chat.mermaid.clickToZoom'), exact: true });
      await diagramTrigger.click({ button: 'right' });
      const menu = page.getByRole('menu');
      await menu.waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      assert.equal(await input.isVisible(), true);
      await page.locator('[data-text-lightbox-overlay]').evaluate(async el => {
        await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
      });
      assert.equal(await page.locator('[data-text-lightbox-overlay]').evaluate(el => getComputedStyle(el).opacity), '1');
      await diagramTrigger.click();
      const diagram = page.locator('[data-mermaid-lightbox-overlay]');
      await diagram.waitFor();
      await page.keyboard.press(findKey);
      await ui.capture('diagram-foreground');
      assert.equal(await card.getByRole('searchbox').count(), 0);
      await page.keyboard.press('Escape');
      await diagram.waitFor({ state: 'detached' });
      assert.equal(await card.isVisible(), true);
      await page.keyboard.press(findKey);
      await input.fill('苹果');
      await card.getByText('1/2', { exact: true }).waitFor();
    }
    await card.getByRole('button', { name: await ui.t('findInPage.next'), exact: true }).click();
    await card.getByText('2/2', { exact: true }).waitFor();
    assert.ok(await body.evaluate(el => el.scrollTop) > 0);
    await ui.capture('table-match');
    await input.focus();
    await page.keyboard.press('Shift+Enter');
    await card.getByText('1/2', { exact: true }).waitFor();
    if (ui.case === 'outside-focus') {
      for (const key of ['Tab', 'Shift+Tab']) {
        await input.focus();
        for (let tab = 0; tab < 20; tab += 1) {
          await page.keyboard.press(key);
          assert.equal(await card.evaluate(el => el.contains(document.activeElement)), true);
        }
        await page.getByTestId('open-preview').focus();
        assert.equal(await card.evaluate(el => el.contains(document.activeElement)), true);
        await input.focus();
        await body.click({ position: { x: 20, y: 120 } });
        await page.locator('[role="tooltip"]').waitFor({ state: 'detached' });
        assert.equal(await input.evaluate(el => document.activeElement === el), false);
        await page.keyboard.press('Escape');
        await input.waitFor({ state: 'detached' });
        assert.equal(await card.count(), 1);
        await page.locator('[data-text-lightbox-overlay]').evaluate(async el => {
          await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
        });
        assert.equal(await page.locator('[data-text-lightbox-overlay]').evaluate(el => getComputedStyle(el).opacity), '1');
        await page.keyboard.press(findKey);
        await input.fill('苹果');
        await card.getByText('1/2', { exact: true }).waitFor();
      }
      await ui.capture('outside-focus-keeps-preview');
    }
    await body.click({ position: { x: 20, y: 120 } });
    await page.keyboard.down('Escape');
    await input.waitFor({ state: 'detached' });
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await page.locator('[data-text-lightbox-overlay]').evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
    });
    assert.equal(await page.locator('[data-text-lightbox-overlay]').evaluate(el => getComputedStyle(el).opacity), '1');
    assert.equal(await card.isVisible(), true);
    assert.equal(await page.evaluate(() => CSS.highlights.has('cindy-find-in-page-match')), false);
    if (projectSearch) {
      assert.equal(await projectInput.isVisible(), true);
      assert.equal(await projectInput.inputValue(), 'needle');
    }
    if (ui.case === 'background-ask-voice') {
      assert.equal(await page.evaluate(() => Number(document.body.dataset.askVoiceCancels ?? 0)), 0);
      assert.equal(await page.getByTestId('ask-user-voice').getAttribute('aria-pressed'), 'true');
    }
    if (ui.case === 'background-voice') {
      assert.equal(await page.evaluate(() => window.__fixtureVoiceCancels || 0), 0);
      assert.equal(await page.evaluate(() => window.__fixtureVoiceState), 'listening');
    }
    if (ui.case === 'focus-restore') {
      assert.equal(await opener.evaluate(el => document.activeElement === el), true);
      await body.click({ position: { x: 20, y: 120 } });
      await opener.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      const tooltip = page.getByRole('tooltip', { name: await ui.t('chat.textLightbox.copyAll'), exact: true });
      await tooltip.waitFor();
      await page.keyboard.press('Escape');
      await tooltip.waitFor({ state: 'detached' });
      assert.equal(await card.isVisible(), true);
    }
    await body.click({ position: { x: 20, y: 120 } });
    await page.locator('[role="tooltip"]').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached' });
    if (projectSearch) {
      assert.equal(await projectInput.isVisible(), true);
      assert.equal(await projectInput.inputValue(), 'needle');
      await page.keyboard.press('Escape');
      await projectInput.waitFor({ state: 'hidden' });
    }
    if (ui.case === 'background-ask-voice') {
      assert.equal(await page.evaluate(() => Number(document.body.dataset.askVoiceCancels ?? 0)), 0);
      assert.equal(await page.getByTestId('ask-user-voice').getAttribute('aria-pressed'), 'true');
    }
    if (ui.case === 'background-voice') {
      assert.equal(await page.evaluate(() => window.__fixtureVoiceCancels || 0), 0);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => window.__fixtureVoiceCancels), 1);
      assert.equal(await page.evaluate(() => window.__fixtureVoiceState), 'idle');
    }
    if (ui.case === 'background-ask-voice') {
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.body.dataset.askVoiceCancels === '1');
      assert.equal(await page.getByRole('textbox').inputValue(), '已有回答');
    }
    await page.keyboard.press(findKey);
    if (editor) await page.locator('[data-doc-search-bar] input').fill('苹果');
    else await page.getByRole('searchbox').fill('苹果');
    await page.getByText('1/1', { exact: true }).waitFor();
  },
};
