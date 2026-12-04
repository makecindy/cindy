import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function record(page, profile, action) {
  const command = (op) =>
    page.evaluate((op) => window.electronAPI.performanceTrace.command(op), op);
  const start = await command('start');
  assert.equal(start.phase, 'recording');
  let result;
  try {
    result = await action();
    await sleep(5500);
  } finally {
    const stop = await command('stop');
    assert.equal(stop.reportId, start.reportId);
    assert.equal(stop.phase, 'ready');
  }
  const root = path.join(profile, 'owners');
  for (const owner of await fs.readdir(root)) {
    const raw = path.join(
      root,
      owner,
      'diagnostics/performance-traces',
      start.reportId,
      'report.json',
    );
    let bytes;
    try {
      bytes = await fs.readFile(raw);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    const doc = JSON.parse(bytes);
    const spans = doc.otel.resourceSpans
      .flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))
      .filter((s) => /db\.|local-db:|bot|snapshot|skill/i.test(s.name))
      .map((s) => ({
        name: s.name,
        traceId: s.traceId,
        spanId: s.spanId,
        parentSpanId: s.parentSpanId,
        start: s.startTimeUnixNano,
        end: s.endTimeUnixNano,
      }));
    return {
      result,
      traceId: start.reportId,
      raw,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      partial: doc.partial,
      dropped: doc.droppedEvents,
      incomplete: doc.otel.incompleteSpans,
      droppedSpans: doc.otel.droppedSpans,
      spans,
    };
  }
  throw Error('Missing local trace');
}
export async function run({ mode, page, profile, save, base, id, historyRows=1800, sessionCount=1, historyPayloadCharacters=0, recordPerformanceTrace=true }) {
  assert(Number.isInteger(historyRows)&&historyRows>=1&&historyRows<=140000&&Number.isInteger(sessionCount)&&sessionCount>=1&&sessionCount<=1000,'Bounded history load required');
  assert(Number.isInteger(historyPayloadCharacters) && historyPayloadCharacters>=0 && historyPayloadCharacters<=65536 && historyPayloadCharacters*historyRows<=64*1024*1024,'Bounded synthetic payload required');
  const tag = randomUUID();
  if (mode === 'history') {
    const title = 'Cindy benchmark ' + tag.slice(0, 8);
    const sid = await page.evaluate(
      async ({ title, tag, historyRows, sessionCount, historyPayloadCharacters }) => {
        const db = window.electronAPI.localDb;
        const model = 'history-only',
          providerId = 'local-' + tag.slice(0, 24);
        const provider = await window.electronAPI.maker.createCustomProvider(
          {
            id: providerId,
            name: 'Offline history fixture',
            auth: { method: 'none' },
            runtimes: {
              codex: {
                baseUrl: 'http://127.0.0.1:9/v1',
                wireProtocol: 'openai-chat',
                models: [{ id: model, name: model }],
              },
            },
          },
          {},
        );
        if (!provider.ok) throw Error('Offline fixture setup failed');
        const session = await db.sessions.create({
          title,
          agentKind: 'codex',
          model,
          providerId,
          workspaceKind: 'dialogue',
        });
        for(let i=1;i<sessionCount;i++)await db.sessions.create({title:title+' session '+i,agentKind:'codex',model,providerId,workspaceKind:'dialogue'});
        for (let i = 1; i <= historyRows; i++) {
          const msg = await db.messages.create(session.id, {
            clientId: tag + '-' + i,
            role: i % 2 ? 'user' : 'assistant',
            content: historyPayloadCharacters ? ('CindyMemoryPayload:' + tag + ':' + i + ':').padEnd(historyPayloadCharacters, String.fromCharCode(65+i%26)) : 'History fixture row ' + i + '.',
          });
          if (msg.clientId !== tag + '-' + i) throw Error('Unexpected seed receipt');
        }
        return session.id;
      },
      { title, tag, historyRows, sessionCount, historyPayloadCharacters },
    );
    save('seed-' + tag, { tag, sid, title, rows: historyRows, sessionCount, historyPayloadCharacters });
    await page.reload();
    const link = page.getByText(title, { exact: true }).filter({ visible: true }).first();
    await link.waitFor({ state: 'visible', timeout: 90000 });
    const recordHistory = recordPerformanceTrace ? record : async (_page, _profile, action) => {
      const result = await action(); await sleep(5500);
      return { result, traceId:null, scope:'actual history UI without explicit CPU/Chromium trace' };
    };
    const evidence = await recordHistory(page, profile, async () => {
      await link.evaluate((el, tag) => {
        window.__historyClick = null;
        window.__historyFirst = null;
        el.addEventListener('click', () => (window.__historyClick = performance.now()), {
          once: true,
          capture: true,
        });
        const observer = new MutationObserver(() => {
          if (window.__historyClick == null) return;
          for (const row of document.querySelectorAll(
            '[data-scroll-container] [data-message-client-id]',
          )) {
            if (!row.dataset.messageClientId.startsWith(tag + '-')) continue;
            const r = row.getBoundingClientRect(),
              s = row.closest('[data-scroll-container]').getBoundingClientRect();
            if (
              r.width &&
              r.height &&
              r.bottom > Math.max(0, s.top) &&
              r.top < Math.min(innerHeight, s.bottom)
            ) {
              window.__historyFirst = {
                time: performance.now(),
                row: row.dataset.messageClientId,
                visible: document.visibilityState,
              };
              observer.disconnect();
              break;
            }
          }
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      }, tag);
      await link.click();
      await page.waitForFunction(() => !!window.__historyFirst, null, { timeout: 90000 });
      return page.evaluate(
        ({ sid, title, historyRows, sessionCount }) => ({
          sid,
          title,
          rows: historyRows,sessionCount,
          timeOrigin: performance.timeOrigin,
          start: window.__historyClick,
          first: window.__historyFirst,
          correctRoute: location.hash.includes(sid),
        }),
        { sid, title, historyRows, sessionCount },
      );
    });
    save('history-' + tag, evidence);
  } else {
    const close = page.locator('button:visible').filter({ hasText: /^关闭$/ });
    if ((await close.count()) === 1) await close.click();
    if (mode === 'update') {
      const seeds = (await fs.readdir(base)).filter((f) => f.startsWith(id + '-buddy-seed-'));
      const bot = JSON.parse(await fs.readFile(path.join(base, seeds.at(-1))));
      const item = page.getByText(bot.name, { exact: true }).filter({ visible: true }).first();
      if (!(await page.getByRole('menuitem', { name: '置顶', exact: true }).isVisible()))
        await item.click({ button: 'right' });
      const evidence = await record(page, profile, async () => {
        await page.getByRole('menuitem', { name: '置顶', exact: true }).click();
        await item.click({ button: 'right' });
        const unpin = page.getByRole('menuitem', { name: /取消置顶/ });
        await unpin.waitFor({ timeout: 5000 });
        await page.keyboard.press('Escape');
        return { id: bot.id, name: bot.name, action: '置顶', readback: '取消置顶' };
      });
      save('buddy-pin-' + tag, evidence);
      return;
    }
    if (mode === 'buddy-open') {
      const name = 'PerfBuddy-' + tag.slice(0, 8);
      await page.evaluate(
        async ({ id, name }) => {
          await window.electronAPI.localDb.bots.create({
            id,
            name,
            description: 'Local navigation fixture',
          });
        },
        { id: tag, name },
      );
      save('buddy-seed-' + tag, { id: tag, name });
      await page.reload();
      const item = page.getByText(name, { exact: true }).filter({ visible: true }).first();
      await item.waitFor({ timeout: 90000 });
      const evidence = await record(page, profile, async () => {
        await item.click();
        await page.waitForFunction(id=>location.hash.split('?')[0].endsWith('/bots/'+id),tag,{timeout:10000});
        return { id: tag, name, route: await page.evaluate(() => location.hash.split('?')[0]) };
      });
      save('buddy-open-' + tag, evidence);
      return;
    }
    const entry = page.getByText('Cindy', { exact: true }).filter({ visible: true });
    const evidence = await record(page, profile, async () => {
      await entry.last().click();
      return {
        entry: '侧边栏 Cindy',
        buttons: await page.getByRole('button', { name: /创建伙伴|添加伙伴|新建伙伴/ }).count(),
      };
    });
    save('buddy-list-' + tag, evidence);
    console.log(JSON.stringify(evidence.result));
  }
}
