import assert from 'node:assert/strict';

export default {
  name: 'thread-panels', entry: './fixture.tsx', viewport: { width: 960, height: 640 },
  real: 'BotDmThreadPanel, ChatThreadPanel, shared ThreadPanel/ThreadPanelRoot, BotGroupTimelineItem, Markdown, wallpaper, theme and translations',
  notCovered: 'Private ready-state task runtime, model execution, real media upload, server persistence and attachment IO, microphone/ASR and native voice shortcuts; attachment selection and layout use scenario host data',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ user: { id: "thread-fixture" } });' },
    'src/renderer/features/cc-agent/CCAgentSessionView': 'export const CCAgentSessionView = () => { throw new Error("Use full Desktop for ready-state task verification"); };',
    'src/renderer/lib/makerChatStore': { partial: 'export const makerChatStore = { subscribe: () => () => {}, getSnapshot: () => window.__threadRoot };' },
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
  },
  cases: {
    'group-recovery': { about: 'An interrupted reply waits for manual retry with the same operation ID' },
    'group-locked-card': { about: 'A locked topic keeps the AI card visible with its send button disabled' },
    'group-quote': { about: 'Quote a consecutive reply and redirect it to another member' },
    'group-quote-topic': { about: 'Quote a consecutive reply in topic mode' },
    'group-quote-selected-text': { about: 'Selected topic text goes into the topic composer and is sent as a topic reply' },
    'group-topic-rename': { about: 'Topic detail more menu opens RenameTopicDialog, rejects blank input, and updates topic title while preserving body and replies' },
    'group-actions': { about: 'Bare topic rows keep message menus reachable for every author' },
    'group-member-mention': { about: 'Left-click avatar/name directly mentions; right-click opens member menu without hover card' },
    group: { about: 'Group topic with a long source message and working follow switch, with and without wallpaper' },
    'group-attachments': { about: 'Thread + menu, image-only send and tray reset at narrow panel width' },
    'group-file-drop': { about: 'Drag and drop a PDF into ChatThreadPanel: overlay, composer highlight, removable draft chip and thread-only send' },
    'group-cache-pending': { about: 'Reopen a thread before its delayed image cache finishes; retain the image and newer text' },
    default: { about: 'Private topic opening with the same long source message' },
    unavailable: { about: 'Client mode explains why private topics are unavailable without offering retry' },
    failed: { about: 'Private topic failure keeps the entire source and retry reachable' },
    'group-narrow': { about: '320px topic keeps wide tables, attachments and the read receipt usable', viewport: { width: 640, height: 800 } },
    'composer-attachments': { about: 'Review regression: multiline group draft and 分工 must not clip attachment removal', viewport: { width: 800, height: 650 } },
  },
  async ready(page) { await page.locator('textarea, aside [data-bot-group-message-id="root"], aside [data-dm-thread-root]').first().waitFor(); },
  async check(page, ui) {
    if (ui.case === 'unavailable') {
      await page.getByText(await ui.t('bots.dmThread.clientUnavailable'), { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.retry') }).count(), 0);
      await ui.capture('unavailable');
      return;
    }
    if (ui.case === 'composer-attachments') {
      await page.locator('textarea').fill(Array(12).fill('Multiline draft with an attachment.').join('\n'));
      await page.getByRole('button', { name: await ui.t('bots.groupChat.composer.more'), exact: true }).click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('bots.groupChat.composer.division') }).click();
      const remove = page.getByRole('button', { name: /^Remove / });
      const bounds = await remove.evaluate(el => {
        const button = el.getBoundingClientRect(), strip = el.closest('.scrollbar-hide').getBoundingClientRect();
        return { top: button.top - strip.top, bottom: strip.bottom - button.bottom };
      });
      assert.ok(bounds.top >= 0 && bounds.bottom >= 0, 'attachment remove button remains fully visible');
      await remove.locator('..').hover();
      await ui.capture('attachment-remove');
      await remove.click();
      assert.equal(await remove.count(), 0, 'attachment removal still works');
      return;
    }
    const panel = page.locator('aside');
    if (ui.case === 'group-recovery') {
      const input = panel.getByRole('textbox');
      await input.waitFor();
      if (ui.role === 'after') await panel.getByText(await ui.t('newChat.remoteOutbox.deliveryUnconfirmed')).waitFor();
      assert.equal(await page.evaluate(() => window.__threadSends.length), 0);
      await ui.capture('reopened');
      if (ui.role === 'before') return;
      assert.equal(await input.inputValue(), '我会在周五前确认交付时间。');
      await input.press('Enter');
      await page.waitForFunction(() => window.__threadSends.length > 0);
      assert.deepEqual(await page.evaluate(() => window.__threadSends.map(i => i.clientId)), ['40000000-0000-4000-8000-000000000211']);
      return;
    }
    if (ui.case === 'group-locked-card') {
      const button = panel.getByRole('button', { name: '确认安排' });
      await button.waitFor();
      await panel.getByTestId('bot-group-thread-locked-notice').waitFor();
      await ui.capture('locked-card');
      if (ui.role === 'after') assert.equal(await button.isDisabled(), true);
      return;
    }
    if (ui.case === 'group-topic-rename') {
      await panel.getByText('临时合同名').first().waitFor();
      await panel.getByText('请法务同事核对付款条款与违约责任，确认后定稿。', { exact: true }).waitFor();
      await panel.getByText('已核对第 4 条付款节点，建议把验收期改为 15 个工作日。', { exact: true }).waitFor();
      await panel.getByTestId('bot-group-thread-more-menu').click();
      await page.getByTestId('bot-group-thread-rename-item').waitFor();
      await ui.capture('more-menu');
      await page.getByTestId('bot-group-thread-rename-item').click();
      const dialog = page.getByTestId('bot-group-rename-topic-dialog');
      await dialog.waitFor();
      const input = page.getByTestId('bot-group-rename-topic-input');
      const save = page.getByTestId('bot-group-rename-topic-save');
      assert.equal(await input.inputValue(), '临时合同名');
      assert.equal(await save.isDisabled(), true);
      await input.fill('   ');
      assert.equal(await save.isDisabled(), true);
      await dialog.getByText(await ui.t('bots.groupChat.timeline.renameTopicEmpty'), { exact: true }).waitFor();
      await ui.capture('dialog-empty-error');
      const rockets = '🚀'.repeat(80);
      await input.fill(rockets);
      await input.press('Home');
      await input.press('Shift+ArrowRight');
      await page.keyboard.insertText('中文');
      assert.equal(await input.inputValue(), '中' + '🚀'.repeat(79));
      await dialog.getByText('80/80', { exact: true }).waitFor();
      await ui.capture('dialog-title-limit');
      await input.fill('2026-Q4 华东区正式采购合同');
      assert.equal(await save.isDisabled(), false);
      await ui.capture('dialog-ready');
      await save.click();
      await dialog.waitFor({ state: 'detached' });
      await panel.getByText('2026-Q4 华东区正式采购合同').first().waitFor();
      await panel.getByText('请法务同事核对付款条款与违约责任，确认后定稿。', { exact: true }).waitFor();
      await panel.getByText('已核对第 4 条付款节点，建议把验收期改为 15 个工作日。', { exact: true }).waitFor();
      await ui.capture('renamed');
      return;
    }
    if (ui.case === 'group-quote-selected-text') {
      const text = panel.locator('[data-bot-group-message-id="second"]').getByText('手机版也已准备好，周五开放试用。');
      const box = await text.boundingBox();
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 12 });
      await page.mouse.up();
      await page.getByRole('button', { name: await ui.t('chat.quote.addToChat'), exact: true }).click();
      const chip = panel.getByTestId('bot-group-selection-quote-chip');
      await chip.waitFor();
      await panel.locator('textarea').fill('那就周五');
      await ui.capture('topic-fragment');
      await panel.getByRole('button', { name: await ui.t('bots.groupChat.server.sendReply'), exact: true }).click();
      await chip.waitFor({ state: 'detached' });
      const [sent] = await page.evaluate(() => window.__threadSends);
      assert.equal(sent.rootId, 'root');
      assert.equal(sent.text.replaceAll('\uFEFF', ''), '> Aster: 手机版也已准备好，周五开放试用。\n\n那就周五');
      return;
    }
    if (ui.case.startsWith('group-quote')) {
      const quote = async id => {
        const row = panel.locator(`[data-bot-group-message-id="${id}"]`);
        await row.hover();
        await row.getByRole('button', { name: await ui.t('bots.groupChat.server.quoteReply'), exact: true }).click();
      };
      await quote('second');
      const input = panel.locator('textarea');
      assert.equal(await input.inputValue(), '@Aster ');
      const preview = panel.getByTestId('bot-group-quote-preview');
      assert.match(await preview.innerText(), /手机版/);
      await input.pressSequentially('OK');
      await ui.capture('quoted-reply');
      await panel.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
      await page.getByRole('button', { name: 'Reopen thread', exact: true }).click();
      await quote('root');
      assert.equal(await input.inputValue(), '@林安 OK');
      await quote('second');
      assert.equal(await input.inputValue(), '@Aster OK');
      await input.fill('@林安 请确认时间');
      await panel.getByRole('button', { name: await ui.t('bots.groupChat.server.sendReply'), exact: true }).click();
      await preview.waitFor({ state: 'detached' });
      const [sent] = await page.evaluate(() => window.__threadSends);
      assert.equal(sent.rootId, 'root');
      assert.deepEqual(sent.quote, { messageId: 'second' });
      assert.deepEqual(sent.mentions.botIds, ['peer-1']);
      return;
    }
    if (ui.case === 'group-member-mention') {
      const textarea = panel.locator('textarea');
      const avatars = panel.getByTestId('bot-group-author-avatar-mention');
      const names = panel.getByTestId('bot-group-author-name-mention');
      await avatars.first().waitFor();
      await avatars.first().hover();
      assert.equal(await page.locator('[data-bot-group-mention-card]').count(), 0, 'no hover card on author avatar');
      await avatars.first().click();
      assert.equal(await textarea.inputValue(), '@林安 ');
      await names.nth(1).click();
      assert.equal(await textarea.inputValue(), '@林安 @Aster ');
      await ui.capture('after-click-mention');
      await names.first().click({ button: 'right' });
      const menu = page.getByTestId('bot-group-member-context-menu');
      await menu.waitFor();
      await ui.capture('member-context-menu-human');
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      await names.nth(1).click({ button: 'right' });
      await menu.waitFor();
      await ui.capture('member-context-menu-bot');
      await page.keyboard.press('Escape');
      return;
    }
    if (ui.case === 'group-actions') {
      await panel.getByTestId('read-receipt').first().waitFor();
      assert.equal(await panel.locator('[data-bot-group-message-id="reply-self"] [data-testid="read-receipt"]').count(), 1, 'merged self block keeps one header read receipt');
      assert.equal(await panel.locator('[data-bot-group-message-id="reply-self"] [data-testid="read-receipt"]').getAttribute('data-read'), 'false', 'header read receipt tracks the latest reply in the merged block');
      assert.equal(await panel.locator('[data-bot-group-message-id="reply-self-continued"] [data-testid="read-receipt"]').count(), 0, 'continued self reply renders no duplicate bottom read receipt');
      for (const id of ['root', 'reply-bot', 'reply-self', 'reply-self-continued', 'reply-mask-reactions', 'reply-mask']) {
        const message = panel.locator(`[data-bot-group-message-id="${id}"]`);
        await message.hover();
        const toolbar = message.locator('[data-bot-group-message-actions]');
        await toolbar.waitFor({ state: 'visible' });
        const geometry = await message.evaluate(el => {
          const body = el.querySelector('[data-thread-bare]');
          const bodyStyle = getComputedStyle(body);
          const bodyBox = body.getBoundingClientRect();
          const colBox = body.parentElement.getBoundingClientRect();
          const articleBox = el.querySelector('article').getBoundingClientRect();
          const actions = el.querySelector('[data-bot-group-message-actions]').getBoundingClientRect();
          const receipt = el.querySelector('[data-testid="read-receipt"]')?.getBoundingClientRect();
          const panelBox = el.closest('aside').getBoundingClientRect();
          return {
            bare: bodyStyle.borderTopWidth === '0px' && bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)',
            fullWidth: Math.abs(colBox.width - bodyBox.width) <= 1,
            topRight: actions.top >= articleBox.top - 10 && actions.top <= articleBox.top + 2 && Math.abs(actions.right - articleBox.right) <= 2,
            insidePanel: actions.left >= panelBox.left && actions.right <= panelBox.right,
            separate: !receipt || actions.right <= receipt.left || actions.left >= receipt.right || actions.bottom <= receipt.top || actions.top >= receipt.bottom,
          };
        });
        assert.ok(geometry.bare && geometry.fullWidth, `${id}: thread row renders without outer bubble and fills column width`);
        assert.ok(geometry.topRight, `${id}: toolbar aligns to top-right of the thread row`);
        assert.ok(geometry.insidePanel && geometry.separate, `${id}: toolbar fits the topic and does not overlap the read receipt`);
        await ui.capture(id);
        const more = message.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true });
        await more.click();
        await page.getByRole('menuitem', { name: await ui.t('chat.messageActionBar.copy'), exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await page.mouse.move(0, 0);
        await more.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('menuitem', { name: await ui.t('chat.messageActionBar.copy'), exact: true }).waitFor();
        await page.keyboard.press('Escape');
      }
      return;
    }

    if (ui.case === 'group-cache-pending') {
      await panel.locator('input[type="file"]').setInputFiles({
        name: 'late.png', mimeType: 'image/png', buffer: Buffer.from('fixture-image-bytes'),
      });
      await page.waitForFunction(() => typeof window.__threadImageCache.finish === 'function');
      await panel.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
      await page.locator('[data-closed]').waitFor({ state: 'attached' });
      await ui.capture('closed-during-cache');
      await page.getByRole('button', { name: 'Reopen thread', exact: true }).click();
      await panel.locator('textarea').fill('Keep this newer draft');
      assert.equal(await panel.locator('img[alt="late.png"]').count(), 0);
      await page.evaluate(() => window.__threadImageCache.finish());
      await panel.locator('img[alt="late.png"]').waitFor();
      assert.equal(await panel.locator('textarea').inputValue(), 'Keep this newer draft');
      await ui.capture('reopened-with-image');
      return;
    }
    if (ui.case === 'group-attachments') {
      const more = panel.getByRole('button', { name: await ui.t('bots.groupChat.composer.more'), exact: true });
      await more.click();
      await page.getByRole('menuitem', { name: await ui.t('extraDirs.addFiles'), exact: true }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: await ui.t('bots.groupChat.composer.division'), exact: false }).count(), 0);
      await ui.capture('attachment-menu');
      await page.keyboard.press('Escape');
      await panel.locator('input[type="file"]').setInputFiles({
        name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('fixture-image-bytes'),
      });
      const send = panel.getByRole('button', { name: await ui.t('bots.groupChat.server.sendReply'), exact: true });
      await page.waitForFunction(() => document.querySelector('aside input[type="file"]') &&
        window.__threadSends.length === 0 && document.querySelector('aside img[alt="photo.png"]'));
      assert.equal(await send.isEnabled(), true);
      await ui.capture('image-ready');
      await send.click();
      await page.waitForFunction(() => window.__threadSends.length === 1);
      const [sent] = await page.evaluate(() => window.__threadSends);
      assert.equal(sent.rootId, 'root');
      assert.equal(sent.text, '');
      assert.equal(sent.attachments[0].name, 'photo.png');
      await send.waitFor({ state: 'visible' });
      assert.equal(await send.isDisabled(), true);
      await ui.capture('sent');
      return;
    }
    if (ui.case === 'group-file-drop') {
      await panel.evaluate((aside) => {
        const dt = new DataTransfer();
        dt.items.add(new File(['%PDF-1.4 fixture'], 'report.pdf', { type: 'application/pdf' }));
        aside.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        aside.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await panel.getByTestId('bot-group-thread-drop-overlay').waitFor({ state: 'visible' });
      await panel.getByTestId('bot-group-drop-hint').waitFor({ state: 'visible' });
      await ui.capture('drag-overlay');
      await panel.evaluate((aside) => {
        const dt = new DataTransfer();
        dt.items.add(new File(['%PDF-1.4 fixture'], 'report.pdf', { type: 'application/pdf' }));
        aside.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await panel.getByTestId('bot-group-thread-drop-overlay').waitFor({ state: 'detached' });
      await panel.getByText('report.pdf', { exact: true }).waitFor({ state: 'visible' });
      await panel.getByRole('button', { name: 'Remove report.pdf', exact: true }).waitFor({ state: 'visible' });
      const send = panel.getByRole('button', { name: await ui.t('bots.groupChat.server.sendReply'), exact: true });
      assert.equal(await send.isEnabled(), true);
      await ui.capture('pdf-draft');
      await send.click();
      await page.waitForFunction(() => window.__threadSends.length === 1);
      const [sent] = await page.evaluate(() => window.__threadSends);
      assert.equal(sent.rootId, 'root');
      assert.equal(sent.text, '');
      assert.equal(sent.attachments[0].name, 'report.pdf');
      assert.equal(await send.isDisabled(), true);
      await ui.capture('sent');
      return;
    }
    if (ui.case === 'group-narrow') {
      const ownReply = panel.locator('[data-bot-group-message-id="narrow-self"]');
      const receipt = ownReply.getByTestId('read-receipt');
      await ownReply.hover();
      const bounds = await receipt.boundingBox();
      assert.ok(bounds && bounds.width >= 24 && bounds.height >= 24, 'read receipt retains its 24px hit area');
      await receipt.click();
      await page.getByRole('dialog').getByText(/Fixture reader/).waitFor();
      await page.keyboard.press('Escape');
      await ownReply.getByRole('link', { name: 'https://example.com/report?run=alpha', exact: true }).waitFor();
      await ui.capture('narrow-receipt');
      const bubble = panel.getByTestId('bot-group-bubble');
      await bubble.waitFor();
      const layout = await bubble.evaluate(el => {
        const box = el.getBoundingClientRect();
        const column = el.parentElement.parentElement.getBoundingClientRect();
        const files = [...el.querySelectorAll('[data-testid="bot-group-message-attachments"] button, [data-testid="bot-group-message-attachments"] [role="status"]')];
        const table = el.querySelector('table'), cell = table.querySelector('tbody td');
        const article = el.closest('article');
        const toolbar = article.querySelector('[data-bot-group-message-actions]').getBoundingClientRect();
        return { unused: column.width - box.width, toolbarWidth: toolbar.width,
          filesInside: files.length === 2 && files.every(file => file.getBoundingClientRect().right <= box.right + 1),
          cellWidth: cell.getBoundingClientRect().width,
          tableScrolls: table.parentElement.scrollWidth > table.parentElement.clientWidth,
          actionsInsidePanel: toolbar.left >= el.closest('aside').getBoundingClientRect().left && toolbar.right <= el.closest('aside').getBoundingClientRect().right + 1 };
      });
      assert.ok(Math.abs(layout.unused) <= 1, 'bare topic content spans the full column width');
      assert.ok(layout.filesInside, 'loaded and pending file chips stay within the content column');
      assert.ok(layout.cellWidth > 50 && layout.tableScrolls, 'table keeps readable columns and scrolls inside the content column');
      assert.ok(await panel.locator('table code').evaluateAll(codes => codes.length > 0
        && codes.every(code => {
          const style = getComputedStyle(code);
          const cell = code.closest('td');
          const cellWidth = cell.getBoundingClientRect().width;
          const codeWidth = code.getBoundingClientRect().width;
          return style.overflowWrap === 'normal' && codeWidth > 8 && codeWidth <= cellWidth + 1;
        })), 'inline code inside thread table cells keeps cell wrapping semantics');
      assert.ok(layout.actionsInsidePanel, 'message actions stay inside the panel');
      assert.ok(await panel.locator('table').evaluate(table => {
        const scroller = table.parentElement;
        scroller.scrollLeft = scroller.scrollWidth;
        return scroller.scrollLeft > 0 && table.querySelector('tr:last-child td:last-child').getBoundingClientRect().right <= scroller.getBoundingClientRect().right + 1;
      }), 'the last table column can be reached without scrolling the panel sideways');
      await ui.capture('table-end');
      await panel.locator('table').evaluate(table => { table.parentElement.scrollLeft = 0; });
      await bubble.hover();
      await panel.locator('[data-bot-group-message-id="root"]').getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('chat.messageActionBar.copy'), exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const follow = panel.locator('[data-thread-follow]');
      await follow.click();
      await panel.locator('[data-thread-follow][aria-pressed="true"]').waitFor();
      await page.getByRole('button', { name: 'Wallpaper', exact: true }).click();
      await page.locator('html[data-wallpaper-active="true"]').waitFor({ state: 'attached' });
      await ui.capture('narrow-wallpaper');
      return;
    }
    const follow = panel.locator('[data-thread-follow]');
    if (ui.case === 'group') {
      await follow.waitFor();
      assert.equal(await follow.getAttribute('aria-pressed'), 'false');
      assert.equal(await follow.textContent(), await ui.t('bots.groupChat.server.thread.follow'));
    }
    const root = ui.case === 'group' ? panel.locator('[data-bot-group-message-id="root"]') : panel.locator('[data-dm-thread-root]');
    const measurements = await root.evaluate(el => {
      const scrollers = [];
      for (let node = el; node && node.tagName !== 'ASIDE'; node = node.parentElement) {
        if (['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) scrollers.push(node);
      }
      return { height: el.getBoundingClientRect().height, ownOverflow: el.scrollHeight - el.clientHeight,
        scrollers: scrollers.length, ownScroller: scrollers.includes(el) };
    });
    assert.ok(measurements.height > 192, 'long root is allowed its full natural height');
    assert.ok(measurements.ownOverflow <= 1, 'no content is hidden inside the root');
    assert.equal(measurements.scrollers, 1, 'one scroll owner for root and replies');
    assert.equal(measurements.ownScroller, false, 'root is not an independent scroll box');
    await panel.getByText('原消息开头 · Original message', { exact: true }).scrollIntoViewIfNeeded();
    await ui.capture('root-top');
    await panel.getByText('原消息末尾 · End of original', { exact: true }).scrollIntoViewIfNeeded();
    await ui.capture('root-end');
    const themeSurface = await panel.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(themeSurface, 'rgba(0, 0, 0, 0)', 'without wallpaper the panel keeps its theme surface');
    const wallpaperToggle = page.getByRole('button', { name: 'Wallpaper', exact: true });
    await wallpaperToggle.click();
    await page.locator('html[data-wallpaper-active="true"]').waitFor({ state: 'attached' });
    assert.equal(await panel.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)',
      'the topic panel lets the continuous wallpaper show through');
    await panel.getByText('原消息开头 · Original message', { exact: true }).scrollIntoViewIfNeeded();
    await ui.capture('wallpaper-top');
    if (ui.case === 'group') {
      await follow.click();
      await panel.locator('[data-thread-follow][aria-pressed="true"]').waitFor();
      assert.equal(await follow.textContent(), await ui.t('bots.groupChat.server.thread.following'));
      await page.mouse.move(0, 0);
      await ui.capture('wallpaper-following');
      await follow.click();
      await panel.locator('[data-thread-follow][aria-pressed="false"]').waitFor();
      assert.equal(await follow.textContent(), await ui.t('bots.groupChat.server.thread.follow'));
    }
    await panel.getByText('原消息末尾 · End of original', { exact: true }).scrollIntoViewIfNeeded();
    await ui.capture('wallpaper-end');
    await wallpaperToggle.click();
    await page.locator('html[data-wallpaper-active="true"]').waitFor({ state: 'detached' });
    assert.equal(await panel.evaluate(el => getComputedStyle(el).backgroundColor), themeSurface,
      'turning wallpaper off restores the theme surface');
    if (ui.case === 'failed') await panel.getByRole('button', { name: await ui.t('bots.retry'), exact: true }).click();
    await panel.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await page.locator('[data-closed]').waitFor({ state: 'attached' });
  },
};
