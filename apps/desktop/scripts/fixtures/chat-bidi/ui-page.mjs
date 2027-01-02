import assert from 'node:assert/strict';
import composer from '../companion-composer/ui-page.mjs';

async function aligned(locator, text, side) {
  const measured = await locator.evaluate((element, { text, side }) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const start = element.textContent.indexOf(text);
    if (start < 0) throw Error(`Missing text: ${text}`);
    let offset = 0;
    let node;
    const range = document.createRange();
    while ((node = walker.nextNode())) {
      const end = offset + node.textContent.length;
      if (start >= offset && start < end) range.setStart(node, start - offset);
      if (start + text.length > offset && start + text.length <= end) {
        range.setEnd(node, start + text.length - offset);
        const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (side === 'center') {
          return Math.abs((Math.min(...rects.map(r => r.left)) + Math.max(...rects.map(r => r.right))) / 2
            - (bounds.left + bounds.right) / 2);
        }
        return side === 'right'
          ? Math.abs(Math.max(...rects.map(r => r.right)) - (bounds.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth)))
          : Math.abs(Math.min(...rects.map(r => r.left)) - (bounds.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)));
      }
      offset = end;
    }
    throw Error(`Incomplete range: ${text}`);
  }, { text, side });
  assert.ok(measured < 2, `${text}: expected ${side} alignment, gap ${measured}px`);
}

async function clearDraft(editor) {
  await editor.fill('');
  for (let i = 0; i < 3 && await editor.locator('ol, ul').count(); i++) await editor.press('Backspace');
  assert.equal(await editor.locator('ol, ul').count(), 0, 'draft must start without a list');
}

async function assertReadableDraft(editor, label) {
  const problems = await editor.evaluate(root => {
    const bounds = root.getBoundingClientRect();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange(), glyphs = [], found = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      for (let i = 0; i < node.length; i++) {
        if (!node.data[i].trim()) continue;
        range.setStart(node, i); range.setEnd(node, i + 1);
        const { left, right, top, bottom, width } = range.getBoundingClientRect();
        if (width > 0) glyphs.push({ character: node.data[i], left, right, middle: (top + bottom) / 2 });
      }
    }
    for (const { character, left, right } of glyphs) {
      if (left < bounds.left - 0.5 || right > bounds.right + 0.5) found.push(`clipped ${character}`);
    }
    const maxGap = parseFloat(getComputedStyle(root).fontSize) * 2;
    glyphs.sort((a, b) => Math.abs(a.middle - b.middle) > 6 ? a.middle - b.middle : a.left - b.left);
    for (let i = 1; i < glyphs.length; i++) {
      const before = glyphs[i - 1], after = glyphs[i];
      if (Math.abs(before.middle - after.middle) > 6) continue;
      const gap = after.left - before.right;
      if (gap < -2) found.push(`overlap ${before.character}|${after.character} ${gap.toFixed(1)}`);
      if (gap > maxGap) found.push(`detached ${before.character}|${after.character} ${gap.toFixed(1)}`);
    }
    return found;
  });
  assert.deepEqual(problems, [], `${label}: markers must be visible beside their text`);
}

async function assertSentenceOrder(editor, sentence, rightToLeft) {
  const misplaced = await editor.evaluate((root, { sentence, rightToLeft }) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const characters = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      for (let i = 0; i < node.length; i++) characters.push({ node, i });
    }
    const text = characters.map(({ node, i }) => node.data[i]).join('');
    const left = index => {
      const { node, i } = characters[index];
      const range = document.createRange();
      range.setStart(node, i); range.setEnd(node, i + 1);
      return range.getBoundingClientRect().left;
    };
    const wrong = [];
    for (let start = text.indexOf(sentence); start >= 0; start = text.indexOf(sentence, start + 1)) {
      const first = left(start), end = left(start + sentence.length - 1);
      if (rightToLeft ? end >= first : end <= first) wrong.push({ first, end });
    }
    return wrong;
  }, { sentence, rightToLeft });
  assert.deepEqual(misplaced, [], `sentence must keep its own reading order: ${sentence}`);
}

export default {
  name: 'chat-bidi', entry: './fixture.tsx', viewport: { width: 760, height: 1200 },
  real: 'UserMessage, MarkdownRenderer, RichAnswer, streaming and ChatInput/Tiptap text layout',
  notCovered: 'Live model sending, OS clipboard/input methods and remote synchronization. Clipboard events exercise the real editor serializer; OS clipboard is checked in the full mock app. Host/model/voice data use the existing composer fixture stubs.',
  stubs: {
    ...composer.stubs,
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ user: { id: "bidi-fixture" } }); export const useOptionalDataOwnerGeneration = () => 0;' },
  },
  cases: {
    'numbered-paste': {
      about: '#17090: keep sibling markers aligned when pasting a sent message into a task composer',
      data: { source: '1、交付清单 2026/12/11\n  （1）第一项 2026/12/11\n  （2)第二项 2026/12/11\n\n2、验收 2026/12/11' },
    },
    default: { about: '#10114: independent RTL/LTR paragraphs, code, stream and editable text' },
    sources: { about: '#10188: expanded teammate letters and long IM message bodies retain paragraph direction and selection' },
    lists: { about: '#10188: typed/restored composer lists keep each marker beside its mixed-direction item' },
    'list-monospace': { about: 'ordered-list numbers stay fully visible in the composer with a monospace UI font' },
    'plain-markers': { about: 'plain-text list prefixes stay visible in right-to-left and left-to-right drafts' },
    'slash-pill-wrap': { about: '#14314: fitting slash pills move together to the next line in the composer' },
    orca: { about: '#10188: expanded Lead/Worker messages retain per-paragraph direction and original text' },
    context: { about: '#10188: attached IM replies, thread messages and group background retain paragraph direction' },
    'long-inline-code': {
      about: '#11312/#11631: unbroken inline-code tokens wrap inside the assistant bubble instead of overflowing it',
      viewport: { width: 420, height: 900 },
    },
  },
  async check(page, ui) {
    if (ui.case === 'numbered-paste') {
      const source = ui.data.source;
      const body = page.locator('[data-selection-quote-body]');
      const editor = page.locator('.ProseMirror');
      await editor.evaluate(node => node.addEventListener('paste', event => {
        node.dataset.pastedPlain = event.clipboardData.getData('text/plain');
      }, { once: true, capture: true }));
      const selected = await body.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString();
      });
      assert.equal(selected, source);
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.press(modifier + '+c');
      await editor.focus();
      await page.keyboard.press(modifier + '+v');
      assert.equal(await editor.getAttribute('data-pasted-plain'), source);
      await page.waitForFunction(expected => document.querySelector('[data-testid="draft"]').textContent === expected, source);
      const columns = await editor.evaluate(node => {
        const markers = [...node.textContent.matchAll(/[12]、|（[12][）)]/g)];
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        const positions = [];
        let start = 0;
        while (walker.nextNode()) {
          const leaf = walker.currentNode;
          for (const marker of markers) {
            const offset = marker.index - start;
            if (offset < 0 || offset >= leaf.length) continue;
            const range = document.createRange();
            range.setStart(leaf, offset);
            range.setEnd(leaf, offset + 1);
            positions.push(range.getBoundingClientRect().left);
          }
          start += leaf.length;
        }
        return positions;
      });
      await ui.capture('paste');
      await editor.press('Enter');
      await page.waitForFunction(expected => document.querySelector('[data-testid="sent"]').textContent === expected, source);
      assert.equal(columns.length, 4);
      assert.equal(columns[0], columns[3], 'Top-level items should start in the same column');
      assert.equal(columns[1], columns[2], 'Nested items should start in the same column');
      assert.ok(columns[1] > columns[0], 'Nested items should retain their leading spaces');
      return;
    }
    const rtl = 'سلام، فایل index.html با API 123 آماده است.';
    const english = 'English paragraph: API 123 and https://example.com/docs.';
    if (ui.case === 'slash-pill-wrap') {
      const editor = page.locator('.ProseMirror');
      await editor.waitFor();
      for (const { name, token, list, buddyLabel } of [
        { name: 'help', token: '/help', list: false },
        { name: 'superpowers:writing-plans', token: '/superpowers:writing-plans', list: false },
        { name: 'hello—world', token: '/hello—world', list: false },
        { name: 'hello?world', token: '/hello?world', list: false },
        { name: 'build🚀fast', token: '/build🚀fast', list: false },
        { name: 'writing-plans', token: '/skill:writing-plans', list: true },
        { name: '中文(写作)', token: '/中文(写作)', list: true },
        { name: 'team:review', token: '/team:review', list: false, buddyLabel: 'Jill Doe:review' },
      ]) {
        const result = await editor.evaluate((root, { name, token, list, buddyLabel }) => {
          const instance = root.editor;
          const makeDoc = (text) => {
            const paragraph = { type: 'paragraph', content: [{ type: 'text', text }] };
            return { type: 'doc', content: list ? [{ type: 'bulletList', content: [
              { type: 'listItem', content: [paragraph] },
            ] }] : [paragraph] };
          };
          root.style.width = '500px';
          root.style.paddingInline = '0';
          instance.commands.setContent(makeDoc(token));
          instance.view.dispatch(instance.state.tr.setMeta('slashCommandDecoration', [{
            name, description: '', buddyLabel, ...(token.startsWith('/skill:') ? { runtimeCommandName: `skill:${name}` } : {}),
          }]));
          const pillFragments = () => [...root.querySelectorAll('.slash-cmd-pill')]
            .filter(element => getComputedStyle(element).display !== 'none');
          const initial = pillFragments();
          if (!initial.length) throw Error(`No matched pill for ${token}`);
          const initialRects = initial.flatMap(element => [...element.getClientRects()])
            .filter(rect => rect.width > 0 && rect.height > 0);
          const pillWidth = Math.max(...initialRects.map(rect => rect.right))
            - Math.min(...initialRects.map(rect => rect.left));
          const paragraph = root.querySelector('p');
          const overhead = root.getBoundingClientRect().width - paragraph.getBoundingClientRect().width;
          root.style.width = `${Math.ceil(pillWidth + overhead + 20)}px`;
          instance.commands.setContent(makeDoc(`hello ${token}`));
          const rects = pillFragments().flatMap(element => [...element.childNodes]
            .filter(node => node.nodeType === Node.TEXT_NODE)
            .flatMap(node => {
              const range = document.createRange();
              range.selectNodeContents(node);
              return [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
                .map(rect => ({ top: rect.top, bottom: rect.bottom, right: rect.right, left: rect.left }));
            }));
          instance.commands.selectAll();
          const clipboard = new DataTransfer();
          root.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: clipboard }));
          return { token, pillWidth, paragraphWidth: root.querySelector('p').getBoundingClientRect().width,
            rects, copied: clipboard.getData('text/plain'),
            displayed: pillFragments().map(fragment => fragment.textContent).join('') };
        }, { name, token, list, buddyLabel });
        if (buddyLabel) assert.equal(result.displayed.replaceAll('\u00a0', ' '), `/${buddyLabel}`);
        assert.ok(result.pillWidth < result.paragraphWidth, `${token} must fit on a fresh line: ${JSON.stringify(result)}`);
        assert.ok(result.rects.length > 0, `${token} must stay visible: ${JSON.stringify(result)}`);
        assert.ok(Math.max(...result.rects.map(rect => rect.top)) < Math.min(...result.rects.map(rect => rect.bottom)),
          `${token} split across lines even though it fits: ${JSON.stringify(result)}`);
        assert.equal(result.copied, `${list ? '- ' : ''}hello ${token}`, `${token}: copy must preserve the text without visual joiners`);
      }
      const cjkPills = await editor.evaluate((root) => {
        const instance = root.editor;
        instance.commands.setContent({ type: 'doc', content: [{ type: 'paragraph',
          content: [{ type: 'text', text: '/中文(写作) /中文(写作) 文字 /skill:中文(写作)' }] }] });
        instance.view.dispatch(instance.state.tr.setMeta('slashCommandDecoration', [
          { name: '中文(写作)', description: '', runtimeCommandName: 'skill:中文(写作)' },
        ]));
        const pills = [...root.querySelectorAll('.slash-cmd-pill')]
          .filter(element => getComputedStyle(element).display !== 'none');
        return {
          starts: pills.filter(element => parseFloat(getComputedStyle(element).borderLeftWidth) > 0)
            .map(element => element.textContent),
          ends: pills.filter(element => parseFloat(getComputedStyle(element).borderRightWidth) > 0)
            .map(element => element.textContent),
        };
      });
      assert.deepEqual(cjkPills.starts, ['/', '/', '/']);
      assert.deepEqual(cjkPills.ends, [')', ')', ')']);
      const rtlPill = await editor.evaluate((root) => {
        const instance = root.editor;
        instance.commands.setContent({ type: 'doc', content: [{ type: 'paragraph',
          content: [{ type: 'text', text: 'مرحبا /سلام' }] }] });
        instance.view.dispatch(instance.state.tr.setMeta('slashCommandDecoration', [{ name: 'سلام', description: '' }]));
        const fragments = [...root.querySelectorAll('.slash-cmd-pill')].map(element => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return { left: rect.left, right: rect.right, borderLeft: parseFloat(style.borderLeftWidth),
            borderRight: parseFloat(style.borderRightWidth), radiusLeft: parseFloat(style.borderTopLeftRadius),
            radiusRight: parseFloat(style.borderTopRightRadius) };
        }).filter(fragment => fragment.right > fragment.left);
        return { direction: getComputedStyle(root.querySelector('p')).direction, fragments };
      });
      assert.equal(rtlPill.direction, 'rtl');
      assert.equal(rtlPill.fragments.length, 2, JSON.stringify(rtlPill));
      const [start, end] = rtlPill.fragments;
      assert.ok(start.borderRight > 0 && start.radiusRight > 0 && start.borderLeft === 0 &&
        end.borderLeft > 0 && end.radiusLeft > 0 && end.borderRight === 0 &&
        Math.abs(start.left - end.right) < 1, `RTL pill edges must join: ${JSON.stringify(rtlPill)}`);
      const oversized = await editor.evaluate((root) => {
        const name = 'averylongskillnamethatmustremainvisibleinsideanarrowinput';
        const instance = root.editor;
        instance.commands.setContent({ type: 'doc', content: [{ type: 'paragraph',
          content: [{ type: 'text', text: `/${name}` }] }] });
        instance.view.dispatch(instance.state.tr.setMeta('slashCommandDecoration', [{ name, description: '' }]));
        root.style.width = '120px';
        const rootRect = root.getBoundingClientRect();
        const rects = [...root.querySelectorAll('.slash-cmd-pill')].flatMap(element =>
          [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).flatMap(node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
              .map(rect => ({ left: rect.left, right: rect.right }));
          }));
        return { rects, left: rootRect.left, right: rootRect.right };
      });
      assert.ok(oversized.rects.length > 0 && oversized.rects.every(rect =>
        rect.left >= oversized.left - 1 && rect.right <= oversized.right + 1),
      `oversized skill text must remain within the composer: ${JSON.stringify(oversized)}`);
      const consecutive = await editor.evaluate((root) => {
        const instance = root.editor;
        root.style.width = '300px';
        instance.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
          { type: 'text', text: '/help' }, { type: 'hardBreak' }, { type: 'text', text: '/help' },
        ] }] });
        instance.view.dispatch(instance.state.tr.setMeta('slashCommandDecoration', [{ name: 'help', description: '' }]));
        return [...root.querySelectorAll('.slash-cmd-pill')]
          .flatMap(element => [...element.getClientRects()])
          .filter(rect => rect.width > 0 && rect.height > 0)
          .map(rect => ({ top: rect.top, bottom: rect.bottom }));
      });
      const firstTop = Math.min(...consecutive.map(rect => rect.top));
      const firstLine = consecutive.filter(rect => Math.abs(rect.top - firstTop) < 1);
      const nextLine = consecutive.filter(rect => rect.top > firstTop + 1);
      assert.ok(firstLine.length > 0 && nextLine.length > 0 &&
        Math.max(...firstLine.map(rect => rect.bottom)) <= Math.min(...nextLine.map(rect => rect.top)) + 0.5,
      `pill borders on consecutive lines must not overlap: ${JSON.stringify(consecutive)}`);
      await ui.capture('slash-pill-wrap');
      return;
    }
    if (ui.case === 'long-inline-code') {
      const section = page.getByTestId('long-inline');
      const codes = section.locator('code');
      const count = await codes.count();
      assert.ok(count >= 3, `expected inline code elements, got ${count}`);
      const paragraphs = section.locator('p');
      const paragraphCount = await paragraphs.count();
      let worst = 0;
      let worstBody = '';
      for (let p = 0; p < paragraphCount; p += 1) {
        const paragraph = paragraphs.nth(p);
        const fragments = paragraph.locator('code');
        const fragmentCount = await fragments.count();
        for (let i = 0; i < fragmentCount; i += 1) {
          const overflows = await fragments.nth(i).evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
            if (rects.length === 0) return null;
            const bubble = element.closest('[data-plugin-appearance-speaker="assistant"]');
            if (!bubble) throw Error('assistant bubble not found');
            const bubbleStyle = getComputedStyle(bubble);
            const limit = bubble.getBoundingClientRect().right
              - parseFloat(bubbleStyle.paddingRight) - parseFloat(bubbleStyle.borderRightWidth);
            return Math.max(...rects.map(r => r.right)) - limit;
          });
          if (overflows === null || overflows <= worst) continue;
          worst = overflows;
          worstBody = (await paragraph.textContent())?.slice(0, 24) ?? '';
        }
      }
      assert.ok(worst <= 1, `inline code in 「${worstBody}」 paints ${worst.toFixed(1)}px past the container edge`);
      const text = await section.textContent();
      assert.ok(text?.includes('JudgeAttributeFieldWithVeryLongName.tsx'), 'long path token must stay readable in full');
      assert.ok(text?.includes(`${'a'.repeat(220)}.tsx`), 'standalone long token must stay readable in full');
      assert.ok(text?.includes('customer-profile'), 'last service name must stay readable in full');
      assert.ok(text?.includes('ShippingOrchestrationDispatchRegistryClientFacade'), 'long service name must stay readable in full');
      const lines = await section.evaluate((element) => {
        const paragraphs = Array.from(element.querySelectorAll('p'));
        const count = (marker) => {
          const paragraph = paragraphs.find((item) => item.textContent?.includes(marker));
          if (!paragraph) return null;
          const style = getComputedStyle(paragraph);
          const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
          return paragraph.getBoundingClientRect().height / lineHeight;
        };
        return { run: count('customer-profile'), long: count('ShippingOrchestrationDispatchRegistryClientFacade') };
      });
      assert.ok(lines.run !== null && lines.run >= 2, `service-name run must wrap into several lines, got ${lines.run}`);
      assert.ok(lines.long !== null && lines.long >= 2, `long-name run must wrap into several lines, got ${lines.long}`);
      await ui.capture('long-inline-code');
      return;
    }
    if (ui.case === 'context') {
      const toggle = page.getByRole('button', { name: await ui.t('chat.threadContext.attachedContextCount', { count: 3 }), exact: true });
      await toggle.click();
      const replies = page.getByRole('region', { name: await ui.t('chat.threadContext.referencedMessages', { count: 2 }), exact: true });
      const group = page.getByRole('region', { name: await ui.t('chat.threadContext.groupBackgroundCount', { count: 1 }), exact: true });
      const bodies = [replies.locator(':scope > div').nth(0), replies.locator(':scope > div').nth(1), group.locator(':scope > div')];
      const originals = [];
      for (const [index, body] of bodies.entries()) {
        await aligned(body, index === 1 ? `[Alex] ${rtl}` : rtl, 'right');
        for (const [text, side] of [[english, 'left'], ['مرحبا، الإصدار API 123 جاهز.', 'right'],
          ['שלום, הקובץ index.html מוכן.', 'right'], ['中文段落：文件 index.html，版本 123。', 'left']]) {
          await aligned(body, text, side);
        }
        const original = await body.textContent(); originals.push(original);
        assert.equal(await body.evaluate(e => {
          const selection = window.getSelection(), range = document.createRange();
          range.selectNodeContents(e); selection.removeAllRanges(); selection.addRange(range);
          const text = selection.toString(); selection.removeAllRanges(); return text;
        }), original);
      }
      await ui.capture('context');
      await toggle.focus(); await toggle.press('Enter');
      await replies.waitFor({ state: 'hidden' }); await group.waitFor({ state: 'hidden' });
      await toggle.press('Enter');
      for (const [index, body] of bodies.entries()) assert.equal(await body.textContent(), originals[index]);
      return;
    }
    if (ui.case === 'orca') {
      assert.ok(['before', 'after'].includes(ui.role), 'ui.role missing from the check context');
      for (const role of ['Lead', 'Worker']) {
        const toggle = page.getByRole('button', { name: await ui.t(`chat.userMessage.orcaFrom${role}`), exact: true });
        await toggle.click();
        const body = toggle.locator('..').locator('[data-selection-quote-body]');
        if (ui.role === 'after') {
          await body.locator('h3').first().waitFor();
          await body.locator('li strong').first().waitFor();
          await body.locator('pre code').first().waitFor();
        }
        for (const [text, side] of [[rtl, 'right'], [english, 'left'],
          ['مرحبا، الإصدار API 123 جاهز.', 'right'], ['שלום, הקובץ index.html מוכן.', 'right'],
          ['中文段落：文件 index.html，版本 123。', 'left']]) {
          await aligned(body, text, side);
        }
        const original = await body.textContent();
        const selected = await body.evaluate(e => {
          const selection = window.getSelection(), range = document.createRange();
          range.selectNodeContents(e); selection.removeAllRanges(); selection.addRange(range);
          const text = selection.toString(); selection.removeAllRanges(); return text;
        });
        assert.equal(selected.replace(/\s+/g, ' ').trim(), original.replace(/\s+/g, ' ').trim());
        await toggle.focus(); await toggle.press('Enter');
        await body.waitFor({ state: 'hidden' });
        await toggle.press('Enter');
        assert.equal(await body.textContent(), original);
      }
      await ui.capture('expanded');
      return;
    }
    if (ui.case === 'lists') {
      const editor = page.locator('.ProseMirror');
      const texts = [rtl, english, 'مرحبا، الإصدار API 123 جاهز.', 'שלום, הקובץ index.html מוכן.'];
      const decimalSpaces = [];
      for (const [prefix, tag, marker, start] of [
        ['99. ', 'ol', '. ', 99], ['2. ', 'ol', '. ', 2], ['2、', 'ol', '、', 2], ['- ', 'ul', '- ', 0],
      ]) {
        await clearDraft(editor);
        await editor.pressSequentially(prefix);
        for (const [index, text] of texts.entries()) {
          if (index) await editor.press('Shift+Enter');
          await page.keyboard.insertText(text);
        }
        const items = editor.locator(`${tag} > li`);
        assert.equal(await items.count(), texts.length);
        const checkItems = async () => { for (const [index, text] of texts.entries()) {
          const item = items.nth(index), side = index === 1 ? 'left' : 'right';
          await aligned(item.locator('p').first(), text, side);
          const layout = await item.evaluate((e, { ordinal, marker }) => {
            const style = getComputedStyle(e), list = e.parentElement.getBoundingClientRect(), box = e.getBoundingClientRect();
            const markerStyle = getComputedStyle(e, '::marker');
            const canvas = document.createElement('canvas').getContext('2d');
            canvas.font = `${markerStyle.fontWeight} ${markerStyle.fontSize} ${markerStyle.fontFamily}`;
            return { direction: style.direction, leftSpace: box.left - list.left, rightSpace: list.right - box.right,
              fontSize: parseFloat(style.fontSize),
              markerWidth: canvas.measureText(`${ordinal}${marker}`).width,
              decimalWidth: canvas.measureText(`${ordinal}. `).width };
          }, { ordinal: start + index, marker });
          assert.equal(layout.direction, side === 'right' ? 'rtl' : 'ltr', `marker direction for ${text}`);
          const space = layout[side === 'right' ? 'rightSpace' : 'leftSpace'];
          assert.ok(space >= layout.fontSize,
            `marker must have room on its item's starting side: ${JSON.stringify(layout)}`);
          if (marker === '. ' && start === 2) decimalSpaces[index] = space;
          if (marker === '、') {
            assert.ok(space >= layout.markerWidth, `CJK marker must fit: ${JSON.stringify(layout)}`);
            assert.ok(space - decimalSpaces[index] >= layout.markerWidth - layout.decimalWidth,
              `CJK marker needs additional room beyond the same ordinal: ${JSON.stringify(layout)}`);
          }
        } };
        await checkItems();
        await ui.capture(marker === '、' ? 'cjk' : `${tag}-${start}`);
        await editor.press('ControlOrMeta+A');
        const copied = await editor.evaluate(e => {
          const data = new DataTransfer();
          e.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
          return data.getData('text/plain');
        });
        assert.equal(copied, texts.map((text, index) => `${tag === 'ol' ? start + index : ''}${marker}${text}`).join('\n'));
        await editor.press('Backspace');
        await editor.evaluate((e, text) => {
          const data = new DataTransfer(); data.setData('text/plain', text);
          e.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
        }, copied);
        if (marker === '、') {
          assert.equal(await editor.locator('ol').count(), 0);
          assert.equal((await editor.locator('p').allTextContents()).join('\n'), copied);
          await assertReadableDraft(editor, 'pasted CJK markers');
          await ui.capture('cjk-pasted');
          continue;
        }
        assert.equal(await editor.locator(`${tag} > li`).count(), texts.length);
        await checkItems();
        const firstLine = await items.first().locator('p').boundingBox();
        await page.mouse.click(firstLine.x + firstLine.width - 1, firstLine.y + firstLine.height / 2);
        await page.keyboard.insertText('English ');
        assert.ok((await items.first().textContent()).startsWith('English '));
        assert.equal(await items.first().evaluate(e => getComputedStyle(e).direction), 'ltr');
      }
      await ui.capture('restored');
      return;
    }
    if (ui.case === 'list-monospace') {
      const editor = page.locator('.ProseMirror');
      await editor.evaluate(e => { e.style.fontFamily = 'Menlo, Consolas, "DejaVu Sans Mono", monospace'; });
      for (const start of [100000, 10, 1]) {
        await clearDraft(editor);
        await editor.pressSequentially(`${start}. `);
        await page.keyboard.insertText(english);
        const layout = await editor.locator('ol > li').evaluate((e, ordinal) => {
          const style = getComputedStyle(e, '::marker');
          const canvas = document.createElement('canvas').getContext('2d');
          canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          return { space: e.getBoundingClientRect().left - e.closest('.ProseMirror').getBoundingClientRect().left,
            markerWidth: canvas.measureText(`${ordinal}. `).width };
        }, start);
        assert.ok(layout.space >= layout.markerWidth - 0.1,
          `monospace marker must not be clipped: ${JSON.stringify({ start, ...layout })}`);
      }
      await ui.capture('monospace');
      return;
    }
    if (ui.case === 'plain-markers') {
      const editor = page.locator('.ProseMirror');
      const failures = [];
      for (const [name, className, lines] of [
        ['rtl-block', 'composer-list-block-indent', [`2、${rtl}`]],
        ['ltr-block', 'composer-list-block-indent', [`2、${english}`]],
        ['rtl-lines', 'composer-list-line-indent', [`> ${rtl}`, `> ${rtl}`]],
        ['ltr-lines', 'composer-list-line-indent', [`> ${english}`, `> ${english}`]],
        ['rtl-long-run', 'composer-list-long-run-marker', [`> ${rtl}`, '> abcdefghijklmnop']],
        ['ltr-long-run', 'composer-list-long-run-marker', ['2、abcdefghijklmnop']],
        ['rtl-fallback', 'composer-list-fallback-prefix', [rtl, `2、${rtl}`, `13、${rtl}`]],
        ['ltr-fallback', 'composer-list-fallback-prefix', [english, `2、${english}`, `13、${english}`]],
        ['rtl-fallback-long-run', 'composer-list-fallback-long-run-body', [rtl, `2、${rtl}`, '3、abcdefghijklmnop']],
        ['rtl-mixed', 'composer-list-fallback-prefix', [rtl, `2、${english}`]],
        ['ltr-mixed', 'composer-list-fallback-prefix', [english, `2、${rtl}`]],
      ]) {
        await clearDraft(editor);
        await editor.evaluate((e, lines) => {
          const data = new DataTransfer();
          data.setData('text/plain', lines.join('\n'));
          data.setData('text/html', lines.map(line => `<div>${line.replaceAll('>', '&gt;')}</div>`).join(''));
          e.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
        }, lines);
        assert.ok(await editor.locator(`.${className}`).count() > 0, `${name}: expected ${className}`);
        assert.equal(await editor.locator('p').first().evaluate(e => getComputedStyle(e).direction), name.slice(0, 3));
        await ui.capture(name);
        await assertReadableDraft(editor, name).catch(error => failures.push(error.message));
        for (const sentence of [rtl, english]) {
          await assertSentenceOrder(editor, sentence, sentence === rtl).catch(error => failures.push(`${name}: ${error.message}`));
        }
      }
      assert.deepEqual(failures, [], failures.join('\n'));
      return;
    }
    if (ui.case === 'sources') {
      const letter = page.getByTestId('letter');
      const letterToggle = letter.getByRole('button', { expanded: false });
      await letterToggle.click();
      const body = letter.locator('.select-text.whitespace-pre-wrap');
      await aligned(body, rtl, 'right');
      await aligned(body, english, 'left');
      const hook = page.getByTestId('hook');
      const hookBody = hook.locator('[data-selection-quote-body]');
      const expand = hook.getByRole('button', { name: await ui.t('chat.userMessage.expandLongMessage'), exact: true });
      await expand.waitFor();
      const collapsedHeight = (await hookBody.boundingBox()).height;
      await aligned(hookBody, rtl, 'right');
      await aligned(hookBody, english, 'left');
      await aligned(hook.locator('div[aria-hidden="true"]').filter({ hasText: rtl }), rtl, 'right');
      await ui.capture('collapsed');
      await expand.click();
      assert.ok((await hookBody.boundingBox()).height > collapsedHeight);
      for (const text of ['مرحبا، الإصدار API 123 جاهز.', 'שלום, הקובץ index.html מוכן.']) {
        await aligned(body, text, 'right');
        await aligned(hookBody, text, 'right');
      }
      const selected = await hookBody.evaluate(element => {
        const selection = window.getSelection(), range = document.createRange();
        range.selectNodeContents(element); selection.removeAllRanges(); selection.addRange(range);
        const text = selection.toString(); selection.removeAllRanges();
        return { text, original: element.textContent };
      });
      assert.equal(selected.text, selected.original);
      await ui.capture('expanded');
      await hook.getByRole('button', { name: await ui.t('chat.userMessage.collapseLongMessage'), exact: true }).click();
      assert.equal((await hookBody.boundingBox()).height, collapsedHeight);
      await letter.getByRole('button', { expanded: true }).click();
      await body.waitFor({ state: 'hidden' });
      return;
    }
    await aligned(page.locator('[data-testid="markdown"] p').filter({ hasText: rtl }), rtl, 'right');
    await aligned(page.locator('[data-testid="markdown"] p').filter({ hasText: english }), english, 'left');
    const user = page.locator('[data-testid="user"] [data-selection-quote-body]');
    await aligned(user, rtl, 'right');
    await aligned(user, english, 'left');
    const rich = page.locator('[data-testid="rich"] .rich-answer-text').filter({ hasText: rtl });
    await aligned(rich, rtl, 'right');
    await aligned(rich, english, 'left');
    await aligned(page.locator('[data-rich-node="captioned-markdown"] .rich-answer-caption'), 'سلام، توضیح API 123.', 'right');
    await aligned(page.locator('[data-rich-node="centered-markdown"] .rich-answer-caption'), 'مرحبا، وصف API 123.', 'center');
    await aligned(page.locator('[data-rich-node="inherited-markdown"] .rich-answer-caption'), 'Container-aligned caption.', 'right');
    await aligned(page.locator('[data-rich-node="centered-markdown"] h1'), 'Centered', 'center');
    await aligned(page.locator('[data-rich-node="centered-markdown"] p'), 'English paragraph', 'center');
    await aligned(page.locator('[data-rich-node="aligned-group"] .rich-answer-heading'), 'Container-aligned heading', 'right');
    await aligned(page.locator('[data-rich-node="aligned-group"] .rich-answer-text'), 'Container-aligned English text.', 'right');
    await aligned(page.locator('[data-rich-node="inherited-markdown"] p'), 'Container-aligned Markdown.', 'right');
    for (const text of ['مرحبا، الإصدار API 123 جاهز.', 'שלום, הקובץ index.html מוכן.']) {
      await aligned(page.locator('[data-testid="markdown"] p').filter({ hasText: text }), text, 'right');
      await aligned(user, text, 'right');
    }
    await aligned(page.locator('[data-testid="markdown"] li').first(), 'سلام، مورد اول API 123.', 'right');
    await aligned(page.locator('[data-testid="markdown"] li').last(), 'English list item 456.', 'left');
    await aligned(page.locator('[data-testid="markdown"] td').first(), 'سلام API 123.', 'right');
    assert.equal(await page.locator('[data-testid="markdown"] pre').evaluate(e => getComputedStyle(e).direction), 'ltr');
    assert.equal(await page.locator('[data-testid="markdown"] pre code').textContent(), 'const greeting = "سلام";\nconsole.log(greeting, 123);\n');
    await ui.capture('messages');
    await page.getByTestId('stream-next').click();
    const streamed = page.locator('[data-testid="stream"] p').filter({ hasText: '... سلام API 123.' });
    await streamed.waitFor();
    assert.ok(await streamed.evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      return Math.abs(range.getBoundingClientRect().right - element.getBoundingClientRect().right) < 2;
    }));
    const editor = page.locator('.ProseMirror');
    await editor.fill(rtl);
    await editor.press('Shift+Enter');
    await editor.press('E');
    await aligned(editor.locator('p').first(), rtl, 'right');
    await aligned(editor.locator('p').last(), 'E', 'left');
    await editor.press('ControlOrMeta+A');
    const copied = await editor.evaluate(element => {
      const data = new DataTransfer();
      element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
      return data.getData('text/plain');
    });
    assert.equal(copied, `${rtl}\nE`);
    await editor.press('Backspace');
    assert.equal(await editor.textContent(), '');
    await editor.evaluate((element, text) => {
      const data = new DataTransfer(); data.setData('text/plain', text);
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    }, copied);
    await aligned(editor.locator('p').first(), rtl, 'right');
    await ui.capture('composer');
  },
};
