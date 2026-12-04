import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function sampleIdle({ page, browser, save, requireLogin = false }) {
  const cdp = await browser.newBrowserCDPSession(),
    samples = [];
  await page.evaluate((requireLogin) => {
    window.__idleActions = 0;
    window.__idleCount = () => window.__idleActions++;
    for (const e of ['pointerdown', 'keydown', 'wheel'])
      document.addEventListener(e, window.__idleCount, true);
    if (requireLogin) {
      const check = () => {
        const pane = document.querySelector('[data-testid="login-stage"]');
        if (document.visibilityState !== 'visible' || !pane?.getClientRects().length) window.__idleLoginLost = true;
      };
      window.__idleLoginLost=false;
      window.__idleLoginObserver=new MutationObserver(check);
      window.__idleLoginObserver.observe(document.body,{childList:true,subtree:true,attributes:true});
      document.addEventListener('visibilitychange',check);
      window.__removeIdleLogin=()=>{window.__idleLoginObserver.disconnect();document.removeEventListener('visibilitychange',check);};
      check();
    }
  },requireLogin);
  const start = performance.now();
  try {
    for (let n = 0; n <= 10; n++) {
      if (n) await sleep(Math.max(0, start + n * 30000 - performance.now()));
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
      const view = await page.evaluate(() => ({
        actions: window.__idleActions,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
        loginLost: window.__idleLoginLost ?? null,
        hash: location.hash.split('?')[0],
      }));
      samples.push({ at: performance.now(), processInfo, view });
      if(requireLogin && (view.actions!==0 || view.loginLost!==false || view.visibility!=='visible'))break;
    }
  } finally {
    await cdp.detach();
    await page.evaluate(() => {
      window.__removeIdleLogin?.();
      for (const e of ['pointerdown', 'keydown', 'wheel'])
        document.removeEventListener(e, window.__idleCount, true);
    });
    save('idle-' + randomUUID(), {
      samples,
      scope:
        'candidate Chromium process CPU seconds; shared Windows host; external workers excluded',
    });
  }
  return samples;
}
export async function scrollInput({ page, seed, save }) {
  const close = page.locator('button:visible').filter({ hasText: /^关闭$/ });
  if ((await close.count()) === 1) await close.click();
  await page.getByText(seed.title, { exact: true }).filter({ visible: true }).first().click();
  const list = page
    .locator('[data-scroll-container]')
    .filter({ has: page.locator('[data-message-client-id^="' + seed.tag + '-"]') });
  await list.first().waitFor({ timeout: 12000 });
  assert.equal(await list.count(), 1);
  await page.bringToFront();
  await list.hover();
  const samples = [];
  for (let n = 0; n < 3; n++) {
    const proof = list.evaluate(
      (el) =>
        new Promise((resolve, reject) => {
          const before = el.scrollTop,
            frames = [];
          let id,
            start = null,
            previous = performance.now();
          const frame = (t) => {
            if (start !== null) frames.push(t - previous);
            previous = t;
            id = requestAnimationFrame(frame);
          };
          id = requestAnimationFrame(frame);
          const onWheel = () => {
            start = performance.now();
          };
          const finish = () => {
            if (start === null) return;
            cancelAnimationFrame(id);
            clearTimeout(timer);
            el.removeEventListener('wheel', onWheel);
            resolve({
              before,
              after: el.scrollTop,
              start,
              end: performance.now(),
              frames,
              visible: document.visibilityState,
            });
          };
          const timer = setTimeout(() => {
            cancelAnimationFrame(id);
            el.removeEventListener('scrollend', finish);
            el.removeEventListener('wheel', onWheel);
            reject(Error('Missing scrollend'));
          }, 7000);
          el.addEventListener('wheel', onWheel, { once: true });
          el.addEventListener('scrollend', finish, { once: true });
        }),
    );
    await sleep(100);
    await page.mouse.wheel(0, -440);
    const item = await proof;
    assert.notEqual(item.before, item.after);
    samples.push(item);
  }
  const editor = page.locator('[data-chat-input-root] [contenteditable=true]:visible');
  assert(/^(a|ab|abc)?$/.test((await editor.innerText()).trim()));
  await editor.fill('');
  const inputs = [];
  for (const key of ['a', 'b', 'c']) {
    const proof = editor.evaluate(
      (el, key) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Missing input')), 3000);
          let start = null;
          const observer = new MutationObserver(() => {
            if (start !== null && el.innerText.trimEnd().endsWith(key)) {
              clearTimeout(timer);
              observer.disconnect();
              resolve({ start, end: performance.now(), visible: true });
            }
          });
          observer.observe(el, { childList: true, subtree: true, characterData: true });
          el.addEventListener(
            'keydown',
            () => {
              start = performance.now();
            },
            { capture: true, once: true },
          );
        }),
      key,
    );
    await sleep(70);
    await editor.press(key);
    inputs.push(await proof);
  }
  await editor.fill('');
  save('scroll-input-' + randomUUID(), {
    seed,
    samples,
    inputs,
    inputBoundary: 'keydown to matching editor DOM mutation',
  });
}
