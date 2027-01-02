import assert from 'node:assert/strict';
import { buildPage } from '../../ui-page/build.mjs';
import { origin, pageResponse } from '../../ui-page/run.mjs';

const longCell = '说明开始：这段中文包含 空格，并在单元格中自动换行，复制后仍须完整保留。说明结束';
const content = `表格前正文：完整起点。\n\n表格前第二段包含 中文 空格。\n\n| 名称 | 内容 | 说明 |\n| --- | --- | --- |\n| 项目甲 Alpha | 中文 空格 42 | ${longCell} |\n| 项目乙 Beta | | 末行 Final |\n\n表格后正文：完整终点。\n\n表格后第二段保留换行。`;
const tableText = `名称\t内容\t说明\n项目甲 Alpha\t中文 空格 42\t${longCell}\n项目乙 Beta\t\t末行 Final`;

const lineBreakContent = [
  '| 方式<br>分类 | 耗时 | 说明 |',
  '| --- | --- | --- |',
  '| 第一行<br>第二行 | 38 ms<br/>中转 | `<br>` 原样显示<br />**加粗**<br>继续 |',
].join('\n');

export default {
  name: 'table-text-selection',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 860 },
  real: 'Consecutive copies in MessageStream, AssistantMessage, MarkdownRenderer, native mouse selection, table TSV range copy, chat clipboard handlers, MessageActionBar and SelectionQuoteButton',
  notCovered: 'Full application and virtualized/offscreen history. Existing image-copy toolbar is blocked by host CSP. Hidden Electron checks native range copy; replay with --engine chromium verifies the message button through a secure localhost origin, actual browser clipboard read and paste. The headless Chrome run does not verify the host macOS clipboard. No clipboard values are mocked.',
  stubs: {
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/components/chat/GhostToolCard': 'export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle"; export const GhostToolCard = () => null; export const MailCardEditor = () => null;',
  },
  cases: {
    'consecutive-copy': { about: 'Copy two adjacent paragraphs near the top of the same conversation' },
    default: { about: 'One complete message: Chinese, spaces, paragraph breaks and a two-row three-column table', data: { content } },
    'multiple-messages': { about: 'Drag from the previous message through the table into the following message', data: { content } },
    'line-breaks': { about: 'Render <br> variants as line breaks in table headers and cells and preserve them when copied', data: { content: lineBreakContent } },
  },
  async ready(page) {
    if (!page.context().browser()) return;
    const ctx = await page.evaluate(() => window.__uiPage.ctx);
    const bundle = await buildPage(this);
    await page.context().route('http://localhost:49157/**', async route => {
      const url = new URL(route.request().url());
      const response = pageResponse(`${origin}${url.pathname}${url.search}`, bundle, ctx);
      if (response) await route.fulfill(response); else await route.abort();
    });
    await page.goto('http://localhost:49157/');
    await page.waitForFunction(() => window.__uiPage?.ready);
  },
  async check(page, ui) {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    const paste = page.getByRole('textbox', { name: 'Paste target' });
    const point = async (text, end) => page.getByText(text, { exact: true }).evaluate((node, end) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), leaves = [];
      while (walker.nextNode()) leaves.push(walker.currentNode);
      const range = document.createRange(); range.selectNodeContents(end ? leaves.at(-1) : leaves[0]);
      const rects = [...range.getClientRects()], rect = end ? rects.at(-1) : rects[0];
      return { x: end ? rect.right - 0.1 : rect.left + 0.1, y: rect.top + rect.height / 2 };
    }, end);
    const select = async (from, to) => {
      const start = await point(from, false), end = await point(to, true);
      await page.mouse.move(start.x, start.y); await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 20 }); await page.mouse.up();
      return page.evaluate(() => getSelection().toString());
    };
    const pasteClipboard = async () => {
      await paste.fill(''); await paste.focus(); await page.keyboard.press(`${modifier}+v`);
      return paste.inputValue();
    };
    const copyAndPaste = async () => { await page.keyboard.press(`${modifier}+c`); return pasteClipboard(); };
    if (ui.case === 'consecutive-copy') {
      assert.equal(await select('乙丙', '乙丙'), '乙丙');
      await page.getByRole('button', { name: await ui.t('chat.quote.addToChat'), exact: true }).waitFor();
      await page.keyboard.press(`${modifier}+c`);
      const second = await select('夏秋', '夏秋');
      await ui.capture('second-selection');
      const pasted = await copyAndPaste();
      await ui.capture('second-paste');
      assert.equal(pasted, '夏秋');
      assert.equal(second, '夏秋');
      return;
    }
    if (ui.case === 'line-breaks') {
      await ui.capture('table-line-breaks');
      const breaks = await page.locator('table th br, table td br').count();
      assert.equal(breaks, 5, 'Headers and cells must render all five <br> variants as real line breaks');
      assert.equal(await page.locator('table td code').textContent(), '<br>', 'Inline code <br> must stay literal');
      const firstCell = page.locator('table tbody td').first();
      const firstCellLines = await firstCell.evaluate(cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return new Set([...range.getClientRects()].filter(rect => rect.width).map(rect => Math.round(rect.top))).size;
      });
      assert.ok(firstCellLines >= 2, 'Cell with <br> must wrap onto separate visual lines');
      const { start, end } = await firstCell.evaluate(cell => {
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        const leaves = [];
        while (walker.nextNode()) {
          if (walker.currentNode.textContent?.trim()) leaves.push(walker.currentNode);
        }
        const firstRange = document.createRange();
        firstRange.selectNodeContents(leaves[0]);
        const lastRange = document.createRange();
        lastRange.selectNodeContents(leaves.at(-1));
        const startRect = [...firstRange.getClientRects()][0];
        const endRect = [...lastRange.getClientRects()].at(-1);
        return {
          start: { x: startRect.left + 0.1, y: startRect.top + startRect.height / 2 },
          end: { x: endRect.right - 0.1, y: endRect.top + endRect.height / 2 },
        };
      });
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 12 });
      await page.mouse.up();
      const selected = await page.evaluate(() => getSelection().toString());
      assert.equal(selected, '第一行\n第二行', 'Selecting across <br> in a cell must retain the line break');
      const pasted = await copyAndPaste();
      assert.equal(pasted, '第一行\n第二行', 'Copying a cell with <br> must preserve the line break when pasted');
      return;
    }
    const wrappedLines = await page.getByText(longCell, { exact: true }).evaluate(node => {
      const range = document.createRange(); range.selectNodeContents(node);
      return new Set([...range.getClientRects()].filter(rect => rect.width).map(rect => rect.top)).size;
    });
    assert.ok(wrappedLines > 1, 'The fixture must exercise a cell that really wraps');
    const from = ui.case === 'multiple-messages' ? '上一条消息正文：跨消息起点。' : '表格前正文：完整起点。';
    const to = ui.case === 'multiple-messages' ? '下一条消息正文：跨消息终点。' : '表格后第二段保留换行。';
    const selected = await select(from, to);
    for (const text of [from, '表格前第二段包含 中文 空格。', '名称', '项目甲 Alpha', '中文 空格 42', longCell, '项目乙 Beta', '末行 Final', '表格后正文：完整终点。', to]) {
      assert.ok(selected.includes(text), `Selection must include ${text}`);
    }
    assert.ok(selected.includes('\n'), 'Selection must retain paragraph/row breaks');
    await ui.capture('cross-table-selection');
    const pasted = await copyAndPaste();
    assert.equal(pasted, selected, 'Actual clipboard paste must match the complete selected range');
    for (const label of ['从这里开启新任务', '分享这条消息']) {
      assert.ok(!pasted.includes(label), `Message control must not leak: ${label}`);
    }

    const cells = await select('名称', '末行 Final');
    assert.equal(await copyAndPaste(), cells);
    assert.equal(cells, tableText, 'Whole-table range TSV must preserve all rows/columns, spaces and empty cell');
    const tableMessage = page.locator('[data-copy-message="table"]');

    const word = await point('项目甲 Alpha', false);
    await page.mouse.dblclick(word.x + 56, word.y);
    const local = await page.evaluate(() => getSelection().toString());
    assert.ok(local && '项目甲 Alpha'.includes(local) && local.length < '项目甲 Alpha'.length);
    assert.equal(await copyAndPaste(), local, 'Cell-local selection must remain partial');

    await select(from, to);
    await page.getByRole('button', { name: await ui.t('chat.quote.addToChat'), exact: true }).click();
    const draft = await page.locator('[data-quote-draft]').textContent();
    for (const text of [from, '项目甲 Alpha', '末行 Final', to]) assert.ok(draft.includes(text));

    if (page.context().browser()) {
      await tableMessage.hover();
      const copyButton = tableMessage.getByRole('button', { name: await ui.t('chat.messageActionBar.copy'), exact: true });
      await copyButton.click();
      await copyButton.locator('svg.lucide-check').waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), content, 'Browser clipboard must contain the complete message');
      assert.equal(await pasteClipboard(), content, 'Complete-message copy must actually paste the complete Markdown');
    }
    await ui.capture('copy-complete');
  },
};
