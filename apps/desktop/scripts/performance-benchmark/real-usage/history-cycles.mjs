import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export async function cycles({ page, base, id, save }) {
  const files = await fs.readdir(base);
  const last = async (suffix) =>
    JSON.parse(
      await fs.readFile(path.join(base, files.filter((f) => f.startsWith(id + suffix)).at(-1))),
    );
  const seed = await last('-seed-'),
    bot = await last('-buddy-seed-');
  const close = page.locator('button:visible').filter({ hasText: /^关闭$/ });
  if ((await close.count()) === 1) await close.click();
  const history = page.getByText(seed.title, { exact: true }).filter({ visible: true }).first();
  const buddy = page.getByText(bot.name, { exact: true }).filter({ visible: true }).first();
  const samples = [];
  for (let n = 0; n < 12; n++) {
    const attempt = { n: n + 1 };
    try {
      await buddy.click({ timeout: 8000 });
      await page.waitForFunction((id) => location.hash.includes(id), bot.id, { timeout: 8000 });
      await page.evaluate((seed) => {
        window.__cycle = {
          click: null,
          route: null,
          first: null,
          visibility: document.visibilityState,
        };
        const route = (e) => {
          if (new URL(e.destination.url).hash.includes(seed.sid))
            window.__cycle.route = performance.now();
        };
        navigation.addEventListener('navigate', route);
        const click = () => (window.__cycle.click = performance.now());
        document.addEventListener('click', click, { once: true, capture: true });
        const observer = new MutationObserver(() => {
          if (!location.hash.includes(seed.sid)) return;
          const found = [
            ...document.querySelectorAll('[data-scroll-container] [data-message-client-id]'),
          ].some((el) => {
            if (!el.dataset.messageClientId.startsWith(seed.tag + '-')) return false;
            const r = el.getBoundingClientRect(),
              s = el.closest('[data-scroll-container]').getBoundingClientRect();
            return (
              r.width > 0 &&
              r.height > 0 &&
              r.top < Math.min(innerHeight, s.bottom) &&
              r.bottom > Math.max(0, s.top)
            );
          });
          if (found && window.__cycle.first === null) window.__cycle.first = performance.now();
        });
        observer.observe(document.body, { childList: true, attributes: true, subtree: true });
        window.__endCycle = () => {
          observer.disconnect();
          navigation.removeEventListener('navigate', route);
          document.removeEventListener('click', click, true);
          return window.__cycle;
        };
      }, seed);
      await history.click({ timeout: 8000 });
      await page.waitForFunction(() => window.__cycle.first !== null, null, { timeout: 12000 });
      Object.assign(attempt, await page.evaluate(() => window.__endCycle()));
      assert(attempt.click !== null && attempt.first >= attempt.click);
      attempt.status = 'ok';
    } catch (e) {
      attempt.status = e.name === 'TimeoutError' ? 'timeout' : 'error';
      await page.evaluate(() => window.__endCycle?.());
    }
    samples.push(attempt);
  }
  save('cycles-' + randomUUID(), {
    seed,
    bot,
    samples,
    scope: '12 successive UI history opens, same anonymous profile, warm cache; short window',
  });
}
