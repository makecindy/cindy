import assert from 'node:assert/strict';

export default {
  name: 'turn-change-path', entry: './fixture.tsx', viewport: { width: 900, height: 450 },
  real: 'TurnChangesCard and its file rows',
  notCovered: 'Native file actions and review transport',
  cases: { default: { about: 'Long file paths at narrow and wide card widths' } },
  async check(page, ui) {
    const rows = page.locator('button[title^="/workspace/src/features/"]');
    assert.equal(await rows.count(), 2);
    for (const [index, name] of ['Button.tsx', 'Dialog.tsx'].entries()) {
      const result = await rows.nth(index).evaluate((row, filename) => {
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const offset = node.textContent.indexOf(filename);
          if (offset < 0) continue;
          const range = document.createRange();
          range.setStart(node, offset); range.setEnd(node, offset + filename.length);
          const text = range.getBoundingClientRect();
          const parent = node.parentElement.getBoundingClientRect();
          return { text: { left: text.left, right: text.right }, parent: { left: parent.left, right: parent.right } };
        }
        return null;
      }, name);
      assert.ok(result && result.text.left >= result.parent.left - 1 && result.text.right <= result.parent.right + 1,
        `${name} must be fully visible in the narrow card: ${JSON.stringify(result)}`);
    }
    await ui.capture('narrow');
    await page.locator('[data-card-container]').evaluate(el => { el.style.width = '750px'; });
    for (const row of await rows.all()) {
      const clipped = await row.evaluate(el => [...el.querySelectorAll('span')].some(span => span.scrollWidth > span.clientWidth + 1));
      assert.equal(clipped, false, 'wide card shows the full relative path');
      const title = await row.getAttribute('title');
      assert.ok(title?.startsWith('/workspace/'), `row title must be the fixture absolute path: ${title}`);
      const relative = title.slice('/workspace/'.length);
      const text = (await row.textContent()).replace(/\s+/g, ' ');
      assert.ok(text.includes(relative),
        `wide card must keep the full relative path (directory + filename), expected ${JSON.stringify(relative)} in ${JSON.stringify(text)}`);
    }
    await ui.capture('wide');
  },
};
