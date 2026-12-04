import assert from 'node:assert/strict';

// Each operation is acknowledged before the next one so a later DOM mutation
// cannot be mistaken for an earlier update. No page text is exported.
export async function measureComposition(page, inputCount) {
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    const editor = document.querySelector('.ProseMirror[contenteditable="true"]');
    const events = [];
    const mutations = [];
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput']) {
      document.addEventListener(type, e => {
        if (e.isTrusted) events.push({ type, at: e.timeStamp });
      }, true);
    }
    const observer = new MutationObserver(() => mutations.push({ text: editor.textContent, at: performance.now() }));
    observer.observe(editor, { childList: true, characterData: true, subtree: true });
    window.__compositionTrace = { events, mutations };
  });
  const measurements = [];
  try {
    for (let i = 0; i < inputCount; i++) {
      await page.locator('.ProseMirror[contenteditable="true"]').focus();
      for (const [stage, value] of [['preedit', 'ni'], ['replacement', '你']]) {
        const cursor = await page.evaluate(() => {
          const { events, mutations } = window.__compositionTrace;
          return { event: events.length, mutation: mutations.length };
        });
        if (stage === 'preedit') {
          await cdp.send('Input.imeSetComposition', { text: value, selectionStart: 2, selectionEnd: 2 });
        } else {
          await cdp.send('Input.insertText', { text: value });

        }
        const expected = '你'.repeat(i) + value;
        const handle = await page.waitForFunction(({ cursor, expected, stage }) => {
          const trace = window.__compositionTrace;
          const events = trace.events.slice(cursor.event);
          const start = events.find(e => e.type === 'beforeinput');
          const mutation = trace.mutations.slice(cursor.mutation).find(m => m.text === expected);
          const required = stage === 'preedit' ? 'compositionstart' : 'compositionupdate';
          if (!start || !mutation || !events.some(e => e.type === required)) return false;
          return { stage, beforeInputToMutationMs: mutation.at - start.at };
        }, { cursor, expected, stage }, { timeout: 3000 }).catch(async error => {
          const detail = await page.evaluate(({ cursor }) => ({
            events: window.__compositionTrace.events.slice(cursor.event).map(e => e.type),
            lengths: window.__compositionTrace.mutations.slice(cursor.mutation).map(m => m.text.length),
          }), { cursor });
          throw Error(`Composition ${i + 1} ${stage}: ${JSON.stringify(detail)} (${error.name})`);
        });
        const row = await handle.jsonValue();
        await handle.dispose();
        assert(row.beforeInputToMutationMs >= 0);
        measurements.push(row);
      }
    }
    const counts = await page.evaluate(() => Object.fromEntries(
      ['compositionstart', 'compositionupdate', 'compositionend', 'beforeinput'].map(type =>
        [type, window.__compositionTrace.events.filter(e => e.type === type).length])));
    assert.equal(counts.compositionstart, inputCount);
    // Report any observed compositionend independently of the replacement receipt.
    assert.equal(counts.beforeinput, inputCount * 2);
    return { counts, measurements, documentVisible: await page.evaluate(() => document.visibilityState === 'visible') };
  } finally {
    await cdp.detach();
  }
}
