import assert from 'node:assert/strict';

export default {
  name: 'companion-composer',
  entry: './companion-composer-fixture.tsx',
  viewport: { width: 760, height: 360 },
  real: 'ChatInput, Tiptap editor, useAttachments, SendButton, VoiceInputButton, SendDeliveryTip, follow-up preference, tooltips, send dispatch, themes and translations',
  notCovered:
    'Microphone/ASR, live companion tasks, real media IO and speech synthesis; host services, delayed image cache, model catalog and dictation hook use scenario data. Windows runtime is not exercised.',
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/hooks/useProviders': `const providers = [{ id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, agents: ['codex'], auth: { method: 'oauth' }, routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } }, models: { codex: [{ id: 'fixture-chat', name: 'Fixture', contextWindow: 200000, efforts: [], defaultEffort: null }] } }]; export const useProviders = () => ({ providers, loading: false });`,
    'src/renderer/hooks/useDeviceProviders': {
      partial: `import { useEffect, useState } from 'react';
const remoteProviders = [{ id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, agents: ['codex'], auth: { method: 'oauth' }, routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } }, models: { codex: [{ id: 'fixture-chat', name: 'Fixture', contextWindow: 200000, efforts: [], defaultEffort: null }] } }];
export const prefetchDeviceProviders = async () => null;
export const useDeviceProviders = () => {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const load = () => setReady(true);
    window.addEventListener('fixture-remote-models-ready', load);
    return () => window.removeEventListener('fixture-remote-models-ready', load);
  }, []);
  if (!window.__uiPage.ctx.data.remoteModelsBusy) return { providers: [], loading: false, unsupported: false };
  return { providers: ready ? remoteProviders : [], loading: false, unsupported: false, error: ready ? null : '[DEVICE_LINK_BUSY] busy' };
};`,
    },
    'src/renderer/hooks/useConnectedSource': `export const useConnectedSource = () => ({ hasConnectedSource: true, loading: false });`,
    'src/renderer/hooks/useAvailableAgents': {
      partial: `export const useAvailableAgents = () => ({ agents: [], loading: false });`,
    },
    'src/renderer/hooks/useAgentCapabilities': {
      partial: `const remoteCapabilities = { availableModels: [{ id: 'fixture-chat', displayName: 'Fixture', contextWindow: 200000, efforts: [], defaultEffort: null }], hasFastMode: false, effortLevels: [], permissionModes: [] };
export const prefetchDeviceCapabilities = async () => {};
export const useAgentCapabilities = () => ({ capabilities: window.__uiPage.ctx.data.remoteModelsBusy ? remoteCapabilities : null, loading: false });`,
    },
    'src/renderer/components/new-chat/ExtraDirsButton': `export const ExtraDirsButton = () => null;`,
    'src/renderer/components/new-chat/PermissionSelector': `export const PermissionSelector = () => null;`,
    'src/renderer/components/new-chat/NewGoalDialog': `export const NewGoalDialog = () => null;`,
    'src/renderer/components/new-chat/AtMentionPanel': `export const AtMentionPanel = () => null;`,
    'src/renderer/components/new-chat/SlashCommandPalette': `export const SlashCommandPalette = () => null;`,
    'src/renderer/voice-input/useVoiceInput': `import { useState, useRef } from 'react'; export function useVoiceInput(editor) { const [state, setState] = useState('idle'); const current = useRef(state); const update = value => { current.current = value; setState(value); }; return { state, getState: () => current.current, isListening: state === 'listening', isBusy: state !== 'idle', speakerFiltered: state === 'listening' && window.__uiPage.ctx.case === 'voice-speaker-filtered', draftText: '', start: () => { update('listening'); return true; }, stop: async () => { update('idle'); editor?.commands.setContent('<p>Dictated message</p>'); }, cancel: async () => update('idle') }; }`,
  },
  cases: {
    'pending-image': {
      about: 'An image can be removed while its cache write is pending, typing stays live and send waits for the original',
    },
    'late-attachment': {
      about: 'A cache result from the unmounted composer restores its image without replacing fresh text inside the 120ms save window',
    },
    recommendation: {
      about: 'Recommendation and call coexist; starting a call preserves the suggestion, accepting it restores Send',
      data: { recommendation: '帮我整理下一步计划' },
    },
    'recommendation-narrow': {
      about: 'Recommendation and call remain usable at narrow width',
      data: { recommendation: '帮我整理下一步计划' },
      viewport: { width: 360, height: 400 },
    },
    'voice-hold': {
      about: 'Empty composer hints, native mouse selection during hold, and button hold/click release semantics',
      viewport: { width: 360, height: 400 },
    },
    'voice-click-focus': {
      about: 'Clicking the microphone while focus is elsewhere brings it back to the composer, so Enter and Cmd/Ctrl+Enter finish dictation and send',
    },
    'voice-speaker-filtered': {
      about: 'Recording explains above the composer that the voiceprint filter ignored someone else',
    },
    'follow-up-queue': {
      about: 'Running turn, queue default: typing adds nothing; hovering Send opens the delivery tip. Click and Enter queue, Cmd+Enter and the other row steer, the swap makes steer the default',
      data: { followUp: 'queue' },
    },
    'follow-up-steer': {
      about: 'Running turn, steer default: the tip mirrors. Click and Enter steer, Cmd+Enter and the other row queue, the swap restores queue',
      data: { followUp: 'steer' },
    },
    'follow-up-modifier': {
      about: 'Cmd/Ctrl+Enter is the send key: it sends the selected mode and the other row has no key; Enter and Shift+Enter stay newlines',
      data: { followUp: 'steer', sendKey: 'modifier-enter' },
    },
    'follow-up-voice': {
      about: 'Long-press the microphone and release on Send: the dictated message follows the steer default like the Send button',
      data: { followUp: 'steer' },
    },
    'follow-up-narrow': {
      about: 'Delivery tip stays inside the window at narrow width',
      data: { followUp: 'queue' },
      viewport: { width: 360, height: 420 },
    },
    'wide-prefix-paste': {
      about: 'Pasted quote and list prefixes leave room for the body in a narrow composer',
      viewport: { width: 360, height: 480 },
    },
    'quote-comment': {
      about:
        'A `> ` quote stays put and left-aligned with the comment typed under it during IME composition; Tab nests a list item',
    },
    'remote-models-busy': {
      about: 'A new task on a busy computer keeps the message and waits visibly; cancelling makes it editable again',
      data: { remoteModelsBusy: true },
    },
    'remote-models-recovered': {
      about: 'The waiting message is sent once after the busy computer returns its models',
      data: { remoteModelsBusy: true },
    },
    'remote-models-busy-narrow': {
      about: 'The wait for a busy computer fits a narrow composer',
      data: { remoteModelsBusy: true },
      viewport: { width: 360, height: 400 },
    },
    default: {
      about:
        'Empty/text/attachment action switch, stable target, keyboard send, call return and stop/queue',
    },
    narrow: {
      about: 'Same companion interactions at narrow width',
      viewport: { width: 360, height: 400 },
    },
  },
  async ready(page) {
    await page.locator('[contenteditable="true"]').waitFor();
  },
  async check(page, ui) {
    if (ui.case.startsWith('remote-models-')) {
      const editor = page.locator('.ProseMirror');
      const send = page.getByRole('button', { name: await ui.t('newChat.sendButton.send'), exact: true });
      const waiting = page.getByText(await ui.t('newChat.modelSelector.remoteSendWaiting'), { exact: true });
      await editor.fill('Check the build on the other computer');
      assert.equal(await send.isEnabled(), true);
      await send.click();
      await waiting.waitFor();
      assert.equal(await editor.getAttribute('contenteditable'), 'false');
      assert.equal(await page.getByTestId('sent').textContent(), '');
      if (ui.case === 'remote-models-recovered') {
        await page.evaluate(() => window.dispatchEvent(new Event('fixture-remote-models-ready')));
        await page.waitForFunction(() =>
          document.querySelector('[data-testid="sent"]')?.textContent === 'Check the build on the other computer');
        await waiting.waitFor({ state: 'detached' });
        return;
      }
      await page.getByRole('button', { name: await ui.t('newChat.modelSelector.remoteSendWaitingCancel'), exact: true }).click();
      await waiting.waitFor({ state: 'detached' });
      assert.equal(await editor.getAttribute('contenteditable'), 'true');
      assert.equal(await editor.textContent(), 'Check the build on the other computer');
      assert.equal(await page.getByTestId('sent').textContent(), '');
      await send.click();
      await waiting.waitFor();
      return;
    }
    if (ui.case === 'pending-image') {
      const editor = page.locator('.ProseMirror');
      const send = page.getByRole('button', { name: await ui.t('newChat.sendButton.send'), exact: true });
      const add = async () => {
        await page.locator('input[type="file"]').setInputFiles({
          name: 'pending.png', mimeType: 'image/png', buffer: Buffer.from('fixture-image-bytes'),
        });
        await page.locator('[data-pending-image]').waitFor();
      };
      await add();
      await editor.click();
      await page.keyboard.type('Typing during import');
      assert.equal(await editor.textContent(), 'Typing during import');
      assert.equal(await send.isDisabled(), true);
      await ui.capture('typing-during-import');
      await page.locator('[data-pending-image]').hover();
      await page.getByRole('button', { name: 'Remove pending.png' }).click();
      await page.evaluate(() => window.__composerImageCache.finish());
      await page.locator('[data-pending-image]').waitFor({ state: 'detached' });
      assert.equal(await page.locator('img[alt="pending.png"]').count(), 0);
      assert.equal(await send.isEnabled(), true);
      await add();
      await page.evaluate(() => window.__composerImageCache.finish());
      await page.locator('img[alt="pending.png"]').waitFor();
      assert.equal(await send.isEnabled(), true);
      assert.equal(await editor.textContent(), 'Typing during import');
      await ui.capture('ready-with-original');
      return;
    }
    if (ui.case === 'late-attachment') {
      await page.locator('input[type="file"]').setInputFiles({
        name: 'late.png', mimeType: 'image/png', buffer: Buffer.from('fixture-image-bytes'),
      });
      await page.waitForFunction(() => typeof window.__composerImageCache.finish === 'function');
      const toggle = page.getByTestId('toggle-composer');
      await toggle.click();
      await page.locator('.ProseMirror').waitFor({ state: 'detached' });
      await toggle.click();
      const editor = page.locator('.ProseMirror');
      await editor.waitFor();
      const { initial, savedBefore } = await page.evaluate(() => {
        const readText = () => JSON.stringify(window.__composerImageCache.getDraft()?.text ?? null);
        const initial = readText();
        document.querySelector('.ProseMirror').editor.commands.insertContent('Keep unsaved text');
        const savedBefore = readText();
        window.__composerImageCache.finish();
        return { initial, savedBefore };
      });
      assert.equal(savedBefore, initial);
      assert.ok(!savedBefore.includes('Keep unsaved text'));
      await page.locator('img[alt="late.png"]').waitFor();
      assert.equal(await editor.textContent(), 'Keep unsaved text');
      await ui.capture('late-image-preserves-text');
      await page.waitForFunction(() => JSON.stringify(window.__composerImageCache.getDraft()?.text ?? null).includes('Keep unsaved text'));
      return;
    }
    if (ui.case === 'follow-up-voice') {
      const editor = page.locator('[contenteditable]');
      await editor.click();
      await page.keyboard.type('Typed before dictation');
      const mic = page.getByRole('button', { name: await ui.t('newChat.chatInput.voiceInput.start'), exact: true });
      const target = page.getByRole('button', { name: await ui.t('newChat.sendButton.steer'), exact: true });
      const micBox = await mic.boundingBox();
      const targetBox = await target.boundingBox();
      await page.mouse.move(micBox.x + micBox.width / 2, micBox.y + micBox.height / 2);
      await page.mouse.down();
      await page.getByText(await ui.t('newChat.chatInput.voiceInput.releaseToStop')).first().waitFor();
      await page.waitForTimeout(600);
      await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 8 });
      await ui.capture('release-on-send');
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('[data-testid="sent"]')?.textContent === 'steer:Dictated message');
      return;
    }
    if (typeof ui.data.followUp === 'string') {
      const editor = page.locator('[contenteditable]');
      const tip = page.locator('.send-delivery-tip');
      const mode = ui.data.followUp === 'steer' ? 'steer' : 'queue';
      const other = mode === 'steer' ? 'queue' : 'steer';
      const modifierIsSendKey = ui.data.sendKey === 'modifier-enter';
      const sendButton = async (delivery) =>
        page.getByRole('button', { name: await ui.t('newChat.sendButton.' + delivery), exact: true });
      const sent = (expected) => page.waitForFunction(
        (value) => document.querySelector('[data-testid="sent"]')?.textContent === value, expected);
      const draft = async (text) => { await editor.click(); await page.keyboard.type(text); };
      const openTip = async () => { await (await sendButton(mode)).hover(); await tip.waitFor(); };

      await draft('Add a regression test too');
      assert.equal(await tip.count(), 0, 'nothing appears while typing');
      await ui.capture('typing');

      if (!modifierIsSendKey) {
        for (const heldAtEntry of [false, true]) {
          if (heldAtEntry) await page.keyboard.down('Control');
          await (await sendButton(mode)).hover();
          await page.keyboard[heldAtEntry ? 'up' : 'down']('Control');
          await tip.waitFor();
          await tip.locator('[data-row="' + (heldAtEntry ? 'default' : 'alternate') + '"][data-active]').waitFor({ timeout: 2000 });
          await page.keyboard.up('Control');
          await page.mouse.move(0, 0);
          await tip.waitFor({ state: 'hidden' });
        }
      }

      await openTip();
      assert.equal(await tip.locator('[data-row="default"]').getAttribute('data-mode'), mode);
      assert.equal(await tip.locator('[data-row="default"][data-active]').count(), 1);
      const box = await tip.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= ui.viewport.width, 'tip stays inside the viewport');
      assert.equal(await tip.locator('[data-row="alternate"] kbd').count(), modifierIsSendKey ? 0 : 2,
        'the other mode names a key only when Enter is the send key');
      await ui.capture('tip');
      if (!modifierIsSendKey) {
        await page.keyboard.down('Control');
        await tip.locator('[data-row="alternate"][data-active]').waitFor();
        await ui.capture('tip-modifier-held');
        await page.keyboard.up('Control');
        await tip.locator('[data-row="default"][data-active]').waitFor();
      }
      await (await sendButton(mode)).click();
      await sent(mode + ':Add a regression test too');
      assert.equal(await tip.count(), 0, 'sending closes the tip');

      await draft('Second note');
      await page.keyboard.press(modifierIsSendKey ? 'ControlOrMeta+Enter' : 'Enter');
      await sent(mode + ':Second note');
      if (!modifierIsSendKey) {
        await draft('Third note');
        await page.keyboard.press('ControlOrMeta+Enter');
        await sent(other + ':Third note');
      }

      await draft('Fourth note');
      await openTip();
      await tip.locator('[data-row="alternate"]').hover();
      await tip.locator('[data-row="alternate"][data-active]').waitFor();
      await ui.capture('tip-other-row');
      await tip.locator('[data-row="alternate"]').click();
      await sent(other + ':Fourth note');
      assert.equal(await page.evaluate(() => localStorage.getItem('chat.followUpBehavior')), mode === 'steer' ? 'steer' : null);

      await draft('Fifth note');
      await openTip();
      const swap = tip.getByRole('menuitem', {
        name: await ui.t('newChat.sendDelivery.' + (other === 'steer' ? 'switchToSteer' : 'switchToQueue')), exact: true,
      });
      await swap.hover();
      await tip.locator('[data-row="alternate"][data-note]').waitFor();
      const swapBox = await tip.boundingBox();
      assert.ok(swapBox.x >= 0 && swapBox.x + swapBox.width <= ui.viewport.width, 'tip stays inside the viewport');
      assert.equal(Math.round(swapBox.width), Math.round(box.width), 'pointing at the swap does not resize the tip');
      await ui.capture('swap-hover');
      await swap.click();
      await page.waitForFunction(
        (expected) => localStorage.getItem('chat.followUpBehavior') === expected, other === 'steer' ? 'steer' : null);
      assert.equal(await tip.locator('[data-row="default"]').getAttribute('data-mode'), other);
      assert.equal(await editor.textContent(), 'Fifth note', 'changing the default sends nothing');
      await ui.capture('swapped');
      await (await sendButton(other)).click();
      await sent(other + ':Fifth note');

      await draft('Sixth note');
      await (await sendButton(other)).hover();
      await tip.waitFor();
      await tip.getByRole('menuitem', {
        name: await ui.t('newChat.sendDelivery.' + (mode === 'steer' ? 'switchToSteer' : 'switchToQueue')), exact: true,
      }).click();
      await page.waitForFunction(
        (expected) => localStorage.getItem('chat.followUpBehavior') === expected, mode === 'steer' ? 'steer' : null);
      await (await sendButton(mode)).hover();
      await tip.locator('[data-row="default"][data-active]:not([data-note])').waitFor();
      assert.equal(await tip.locator('[data-row="default"]').getAttribute('data-mode'), mode);
      return;
    }
    if (ui.data.recommendation) {
      const editor = page.locator('[contenteditable]');
      const call = page.getByRole('button', { name: await ui.t('bots.voiceMode.startConversation'), exact: true });
      const send = page.getByRole('button', { name: await ui.t('newChat.sendButton.send'), exact: true });
      const suggestion = page.getByRole('button', {
        name: `${await ui.t('newChat.chatInput.recommendationShortcut')}: ${ui.data.recommendation}`,
        exact: true,
      });
      await suggestion.waitFor();
      await ui.capture('recommendation');
      assert.equal(await call.count(), 1);
      assert.equal(await send.count(), 0);
      await call.click();
      assert.equal(await suggestion.count(), 0);
      assert.equal(await editor.textContent(), '');
      assert.equal(await page.getByTestId('sent').textContent(), '');
      await page.getByTestId('end-call').click();
      await suggestion.waitFor();
      assert.equal(await call.evaluate((node) => node === document.activeElement), true);
      await suggestion.click();
      assert.equal(await editor.textContent(), ui.data.recommendation);
      assert.equal(await call.count(), 0);
      await ui.capture('accepted');
      await send.click();
      await call.waitFor();
      assert.equal(await page.getByTestId('sent').textContent(), ui.data.recommendation);
      return;
    }
    if (ui.case === 'wide-prefix-paste') {
      const editor = page.locator('.ProseMirror');
      const prefix = '>' + ' '.repeat(110);
      for (const [name, text, body] of [
        ['quote', prefix + 'Visible sentence', 'Visible sentence'],
        ['rtl', prefix + 'مرحبا بالعالم', 'مرحبا بالعالم'],
        ['token', prefix + 'abcdefghijklmno'.repeat(4), 'abcdefghijklmno'],
        ['tabs', '>' + '\t'.repeat(8) + 'Visible text\nnext', 'Visible text'],
        ['mixed', prefix + 'Visible words\n1、中文，标点\nplain', 'Visible words'],
      ]) {
        await editor.focus();
        await editor.evaluate((root, text) => {
          const data = new DataTransfer();
          data.setData('text/plain', text);
          if (text.includes('\n')) data.setData('text/html', '<p>Formatted source</p>');
          root.dispatchEvent(new ClipboardEvent('paste', {
            bubbles: true, cancelable: true, clipboardData: data,
          }));
        }, text);
        const bounds = await editor.evaluate((root, body) => {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            const start = node.data.indexOf(body);
            if (start < 0) continue;
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + body.length);
            const box = root.getBoundingClientRect();
            const rect = range.getBoundingClientRect();
            return {
              overflow: root.scrollWidth - root.clientWidth,
              left: rect.left - box.left,
              right: box.left + root.clientWidth - rect.right,
              lines: range.getClientRects().length,
            };
          }
          throw new Error('Missing pasted body');
        }, body);
        assert.ok(
          bounds.overflow <= 1 && bounds.left >= -1 && bounds.right >= -1 && bounds.lines > 0 && bounds.lines <= 2,
          `${name}: ${JSON.stringify(bounds)}`,
        );
        await ui.capture(name);
        await editor.press('ControlOrMeta+A');
        const copied = await editor.evaluate(root => {
          const data = new DataTransfer();
          root.dispatchEvent(new ClipboardEvent('copy', {
            bubbles: true, cancelable: true, clipboardData: data,
          }));
          return data.getData('text/plain');
        });
        assert.equal(copied, text);
        await editor.press('ArrowRight');
        await editor.press('Enter');
        await page.waitForFunction(expected => document.querySelector('[data-testid="sent"]').textContent === expected, text);
      }
      return;
    }
    if (ui.case === 'quote-comment') {
      const editor = page.locator('.ProseMirror');
      await editor.click();
      await editor.pressSequentially('> ');
      await page.keyboard.insertText('这是一个引用块，引用 agent 上一轮的回复。');
      await editor.press('Shift+Enter');
      await editor.press('Backspace');
      const firstGlyphLeft = (index) => editor.evaluate((root, paragraphIndex) => {
        const paragraph = root.querySelectorAll(':scope > p')[paragraphIndex];
        const text = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT).nextNode();
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        return range.getBoundingClientRect().left;
      }, index);
      const quoteLeft = await firstGlyphLeft(0);

      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.imeSetComposition', { text: 'wo', selectionStart: 2, selectionEnd: 2 });
      assert.equal(await editor.evaluate((node) => node.editor.view.composing), true);
      assert.ok(Math.abs((await firstGlyphLeft(0)) - quoteLeft) < 0.5, 'quote moved while composing');
      await ui.capture('composing');
      await cdp.send('Input.insertText', { text: '我想针对这个引用块说几句话' });
      await page.waitForFunction(() => !document.querySelector('.ProseMirror').editor.view.composing);
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
      assert.ok(Math.abs((await firstGlyphLeft(0)) - quoteLeft) < 0.5, 'quote moved after composing');
      assert.ok(Math.abs((await firstGlyphLeft(1)) - quoteLeft) < 1, 'quote and comment are misaligned');
      await ui.capture('quote-comment');

      await editor.press('Shift+Enter');
      await editor.pressSequentially('> abcdefghijklmn');
      const longRunQuoteLeft = await editor.evaluate((root) => {
        const paragraph = root.querySelectorAll(':scope > p')[1];
        const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
        let text;
        while ((text = walker.nextNode()) && !text.textContent.startsWith('>'));
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        return range.getBoundingClientRect().left;
      });
      assert.ok(Math.abs(longRunQuoteLeft - quoteLeft) < 1, 'long-run quote jumped');
      await ui.capture('long-run-quote');
      await editor.press('Shift+Enter');
      await editor.press('Backspace');

      await editor.pressSequentially('- ');
      await page.keyboard.insertText('第一项');
      await editor.press('Shift+Enter');
      await page.keyboard.insertText('第二项');
      await editor.press('Tab');
      assert.equal(await editor.locator('ul ul > li').count(), 1);
      await ui.capture('nested-list');
      await editor.press('Shift+Tab');
      assert.equal(await editor.locator('ul ul > li').count(), 0);
      return;
    }
    if (ui.case === 'voice-speaker-filtered') {
      const notice = page.getByRole('status').filter({ hasText: await ui.t('voiceInputOverlay.speakerFiltered') });
      const cardBox = await page.locator('[data-split-group-composer-drop-target]').boundingBox();
      await page.mouse.move(cardBox.x + 4, cardBox.y + 4);
      await page.mouse.down();
      await page.waitForFunction(() => document.querySelector('[data-voice-holding="true"]'));
      await notice.waitFor();
      await ui.capture('filtered');
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent === 'Dictated message');
      assert.equal(await notice.count(), 0);
      return;
    }
    if (ui.case === 'voice-click-focus') {
      const platform = await page.evaluate(() => window.electronAPI.platform);
      const editor = page.locator('.ProseMirror');
      const elsewhere = page.getByTestId('attachment');
      const sent = page.getByTestId('sent');
      const mic = page.getByRole('button', { name: await ui.t('newChat.chatInput.voiceInput.start'), exact: true });
      const stop = page.getByRole('button', { name: await ui.t('newChat.chatInput.voiceInput.stop'), exact: true });
      const focusIsElsewhere = () => elsewhere.evaluate((node) => node === document.activeElement);
      for (const key of ['Enter', platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter']) {
        await editor.fill('Draft');
        await elsewhere.focus();
        assert.equal(await focusIsElsewhere(), true);
        await mic.click();
        await stop.waitFor();
        assert.equal(await focusIsElsewhere(), false, 'Clicking the microphone takes focus away from the previous control');
        if (platform === 'darwin')
          assert.equal(await editor.evaluate((node) => node === document.activeElement), true, 'The composer holds focus while dictating');
        await ui.capture(`listening-${key.replace('+', '-').toLowerCase()}`);
        await page.keyboard.press(key);
        await page.waitForFunction(() => document.querySelector('.ProseMirror[contenteditable="true"]')?.editor.isEmpty);
        assert.equal(await sent.textContent(), 'Dictated message');
      }
      return;
    }
    if (ui.case === 'voice-hold') {
      const editor = page.locator('.ProseMirror');
      const caretColor = () => editor.evaluate((node) => getComputedStyle(node).caretColor);
      const hiddenCaret = 'rgba(0, 0, 0, 0)';
      const typingCaret = await caretColor();
      assert.notEqual(typingCaret, hiddenCaret);
      const hint = page.getByTestId('composer-voice-hint');
      const hintText = async (key) => {
        await hint.waitFor();
        assert.equal(await hint.textContent(), await ui.t(`newChat.chatInput.voiceInput.${key}`));
      };
      const clearWithKeyboard = async () => {
        await editor.press('ControlOrMeta+A');
        await page.waitForFunction(() => {
          const current = document.querySelector('.ProseMirror')?.editor;
          if (!current) return false;
          const { doc, selection } = current.state;
          return doc.textBetween(selection.from, selection.to) === doc.textContent;
        });
        await editor.press('Backspace');
        assert.equal(await editor.textContent(), '');
        assert.equal(await editor.evaluate((node) => node.editor.isEmpty), true);
      };
      const card = page.locator('[data-split-group-composer-drop-target]');
      const cardBox = await card.boundingBox();
      await page.mouse.move(cardBox.x + 4, cardBox.y + 4);
      await hintText('holdComposer');
      await ui.capture('hover');
      await page.mouse.down();
      await page.waitForFunction(() => document.querySelector('[data-voice-holding="true"]'));
      await hintText('speakRelease');
      assert.equal(await caretColor(), hiddenCaret, 'No text caret over the empty recording hint');
      await ui.capture('hold-empty');
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent === 'Dictated message');
      assert.equal(await hint.count(), 0);
      assert.equal(await caretColor(), typingCaret, 'Stopping restores the typing caret');

      const editorBox = await editor.boundingBox();
      await page.mouse.move(cardBox.x + cardBox.width / 2, editorBox.y + editorBox.height + 5);
      await page.mouse.down();
      await page.waitForFunction(() => document.querySelector('[data-voice-holding="true"]'));
      await page.mouse.up();
      await page.locator('.ProseMirror[contenteditable="true"]').waitFor();

      const rect = await editor.boundingBox();
      const middle = await editor.evaluate((node) => {
        const text = node.querySelector('p').firstChild;
        const range = document.createRange();
        range.setStart(text, 8);
        range.setEnd(text, 9);
        const bounds = range.getBoundingClientRect();
        return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      });
      await page.mouse.move(middle.x, middle.y);
      await page.mouse.down();
      await page.waitForFunction(() => document.querySelector('[data-voice-holding="true"]'));
      await page.mouse.move(rect.x + rect.width - 8, rect.y + rect.height / 2, { steps: 12 });
      assert.equal(await page.evaluate(() => window.getSelection()?.toString()), '');
      await page.mouse.move(rect.x + 2, middle.y, { steps: 12 });
      assert.equal(await page.evaluate(() => window.getSelection()?.toString()), '');
      const insertionPoint = await editor.evaluate((node) => node.editor.state.selection.from);
      await editor.evaluate((node) => {
        const text = node.querySelector('p').firstChild;
        document.getSelection().setBaseAndExtent(text, 2, text, 5);
      });
      await page.waitForFunction(() => document.getSelection()?.isCollapsed);
      assert.equal(await editor.evaluate((node) => node.editor.state.selection.from), insertionPoint);
      assert.equal(await hint.count(), 0);
      assert.equal(await caretColor(), hiddenCaret, 'No native caret inside existing text during dictation');
      await page.mouse.up();
      await page.locator('.ProseMirror[contenteditable="true"]').waitFor();
      assert.equal(await page.evaluate(() => window.getSelection()?.toString()), '');
      await editor.evaluate((node) => {
        const text = node.querySelector('p').firstChild;
        document.getSelection().setBaseAndExtent(text, 2, text, 5);
      });
      await page.waitForFunction(() => document.getSelection()?.isCollapsed);
      assert.equal(await editor.evaluate((node) => node.editor.state.selection.empty), true);
      const releasedText = await editor.locator('p').boundingBox();
      await page.mouse.move(releasedText.x + 5, releasedText.y + releasedText.height / 2);
      await page.mouse.down();
      await page.mouse.move(releasedText.x + 90, releasedText.y + releasedText.height / 2, { steps: 4 });
      await page.mouse.up();
      assert.notEqual(await page.evaluate(() => window.getSelection()?.toString()), '');
      await clearWithKeyboard();
      const mic = page.locator('button[aria-pressed]');
      await mic.click();
      await hintText('speakPressAgain');
      await ui.capture('click-empty');
      await mic.click();
      await page.locator('.ProseMirror[contenteditable="true"]').waitFor();
      await clearWithKeyboard();
      await mic.hover();
      await page.mouse.down();
      await page.getByRole('button', { name: await ui.t('newChat.chatInput.voiceInput.releaseToStop'), exact: true }).waitFor();
      await hintText('speakRelease');
      await ui.capture('button-hold-empty');
      await page.mouse.up();
      await page.locator('.ProseMirror[contenteditable="true"]').waitFor();
      return;
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const editor = page.locator('[contenteditable]');
    const callName = await ui.t('bots.voiceMode.startConversation');
    const sendName = await ui.t('newChat.sendButton.send');
    const mic = page.getByRole('button', {
      name: await ui.t('newChat.chatInput.voiceInput.start'),
      exact: true,
    });
    const call = page.getByRole('button', { name: callName, exact: true });
    const send = page.getByRole('button', { name: sendName, exact: true });
    const micBefore = await mic.boundingBox();
    const slotBefore = await call.boundingBox();
    assert.equal(await send.count(), 0);
    assert.equal(slotBefore.width, 30);
    await call.click();
    await page.getByTestId('end-call').click();
    assert.equal(await call.evaluate((node) => node === document.activeElement), true);
    await editor.fill('   ');
    assert.equal(await call.count(), 1);
    await editor.fill('Hello Cindy');
    assert.equal(await call.count(), 0);
    assert.equal(await send.isEnabled(), true);
    assert.deepEqual(await send.boundingBox(), slotBefore);
    assert.deepEqual(await mic.boundingBox(), micBefore);
    const motion = await send.evaluate((node) => {
      const icon = node.querySelector('svg.lucide-audio-lines').parentElement;
      return {
        duration: getComputedStyle(icon).transitionDuration,
        animations: icon.getAnimations().map((a) => a.effect.getKeyframes()),
      };
    });
    assert.equal(motion.duration, '0.25s');
    await send.evaluate(async (node) => {
      await Promise.all(
        node.getAnimations({ subtree: true }).map((animation) => animation.finished),
      );
    });
    assert.equal(
      await send.evaluate(
        (node) =>
          getComputedStyle(node.querySelector('svg.lucide-audio-lines').parentElement).transform,
      ),
      'matrix(0.55, 0, 0, 0.55, 0, 0)',
    );
    await ui.capture('typed');
    await send.click();
    await call.waitFor();
    assert.equal(await page.getByTestId('sent').textContent(), 'Hello Cindy');
    await editor.fill('Held Enter');
    await send.focus();
    await page.keyboard.down('Enter');
    await call.waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.equal(await page.getByTestId('end-call').count(), 0);
    assert.equal(await page.getByTestId('sent').textContent(), 'Held Enter');
    await page.getByTestId('attachment').click();
    await send.waitFor();
    await ui.capture('attachment');
    await page.getByTestId('attachment').click();
    await call.waitFor();
    await editor.fill('Keyboard message');
    await editor.press('Shift+Enter');
    assert.equal(await page.getByTestId('sent').textContent(), 'Held Enter');
    await editor.press('Enter');
    await call.waitFor();
    assert.equal((await page.getByTestId('sent').textContent()).trim(), 'Keyboard message');
    await page.getByTestId('running').click();
    const stop = page.getByRole('button', {
      name: await ui.t('newChat.sendButton.stop'),
      exact: true,
    });
    await stop.waitFor();
    assert.equal(await call.count(), 0);
    await editor.fill('Next message');
    await page
      .getByRole('button', { name: await ui.t('newChat.sendButton.queue'), exact: true })
      .waitFor();
    assert.equal(await stop.count(), 1);
    await ui.capture('queue');
    await stop.click();
    await editor.press('ControlOrMeta+A');
    await editor.press('Backspace');
    await call.waitFor();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await editor.fill('Reduced motion');
    assert.equal(
      await send.evaluate(
        (node) =>
          getComputedStyle(node.querySelector('svg.lucide-audio-lines').parentElement)
            .transitionDuration,
      ),
      '0s',
    );
    await editor.press('ControlOrMeta+A');
    await editor.press('Backspace');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  },
};
