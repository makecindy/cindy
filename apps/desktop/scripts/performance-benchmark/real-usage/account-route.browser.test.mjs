// Browser-tier regression for a restored, owned task with a Radix startup
// alert hiding the accessible sidebar. No model, product profile or IPC.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { beginFreshAccountTask, chooseAccountRoute } from './account-route.mjs';

test('restored main window enters exactly one fresh draft through the sidebar', async (t) => {
  // Playwright-Core does not install Chromium. The Windows suite also
  // supports the system Edge channel in a fresh, headless test profile.
  const edge = join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CINDY_TEST_CHROMIUM
      ? { executablePath: process.env.CINDY_TEST_CHROMIUM }
      : process.platform === 'win32' && existsSync(edge) ? { channel: 'msedge' } : {}),
  });
  t.after(() => browser.close());
  const sid = '739d4bdc-3972-457a-aedd-36c08850a731';
  const fixture = async (mode) => {
    const page = await browser.newPage();
    await page.route('http://fixture.invalid/**', (route) => route.fulfill({
      contentType: 'text/html', body: `
        <div id="app" aria-hidden="true">
          <aside data-plugin-ui-element="sidebar">
            <button aria-label="新建" aria-haspopup="menu" data-task-action="new-task" id="new">new</button>
            <button aria-label="新建" aria-haspopup="menu" id="bot"><svg class="lucide-plus"></svg></button>
          </aside>
          <div data-chat-input-root><div contenteditable="true"></div></div>
        </div>
        <section role="alertdialog" aria-labelledby="title"><h2 id="title"></h2>
          <button id="later"></button><button id="confirm">继续所选任务</button>
        </section>`,
    }));
    await page.goto('http://fixture.invalid/#/cc-agent/' + sid);
    await page.evaluate((mode) => {
      const el = (id) => document.getElementById(id);
      window.actions = [];
      el('title').textContent = mode === 'unknown' ? '权限请求' : '继续上次中断的任务';
      el('later').textContent = '暂不继续';
      el('confirm').onclick = () => window.actions.push('resume');
      el('bot').onclick = () => window.actions.push('bot');
      const showPermission = () => {
        const permission = document.createElement('div');
        permission.setAttribute('role', 'dialog');
        permission.setAttribute('data-state', 'open');
        permission.setAttribute('aria-label', 'private unrecognized prompt');
        permission.innerHTML = '<button>Review permission</button>';
        permission.querySelector('button').onclick = () => window.actions.push('permission');
        document.body.append(permission);
      };
      el('new').onclick = () => {
        window.actions.push('new');
        location.hash = '/cc-agent/new';
        if (mode === 'blocked-draft') showPermission();
      };
      if (mode === 'two-open') showPermission();
      el('later').onclick = () => {
        window.actions.push('later');
        const notice = document.querySelector('[role="alertdialog"]');
        if (mode === 'exit-overlap' || mode === 'owner-changed') {
          notice.setAttribute('data-state', 'closed');
          notice.setAttribute('aria-hidden', 'true');
          // real-wait: browser-tier fixture models a closing Radix dialog still mounted during its exit animation.
          setTimeout(() => notice.remove(), 400);
          if (mode === 'owner-changed') location.hash = '/cc-agent/739d4bdc-3972-457a-aedd-36c08850a732';
        } else notice.remove();
        if (['sequence', 'exit-overlap', 'owner-changed'].includes(mode)) {
          const next = document.createElement('section');
          next.setAttribute('role', 'alertdialog');
          next.setAttribute('aria-label', 'Cindy 上次意外退出了');
          next.innerHTML = '<button>暂不处理</button>';
          document.body.append(next);
          next.querySelector('button').onclick = () => {
            window.actions.push('later-crash'); next.remove(); el('app').removeAttribute('aria-hidden');
          };
        } else el('app').removeAttribute('aria-hidden');
      };
    }, mode);
    return page;
  };
  for (const mode of ['sequence', 'exit-overlap', 'two-open', 'owner-changed', 'blocked-draft', 'unknown']) {
    await t.test(mode, async () => {
      const page = await fixture(mode);
      let receipt;
      const enter = () => beginFreshAccountTask(page, {onDiagnostic: (r) => { receipt = r; }});
      if (['sequence', 'exit-overlap'].includes(mode)) {
        const result = await enter();
        assert.equal(result.previousSid, sid);
        assert.equal(result.newDraftConfirmed, true);
        assert.deepEqual(await page.evaluate(() => window.actions), ['later', 'later-crash', 'new']);
        assert.deepEqual(receipt.deferredStartupNotices, ['interrupted-tasks', 'previous-exit']);
      } else if (mode === 'two-open') {
        assert.equal(await page.locator('[role="dialog"]:visible,[role="alertdialog"]:visible').count(), 2);
        assert.equal(await page.getByRole('button', {name:'Review permission'}).isVisible(), true);
        await assert.rejects(enter(), /Ambiguous modal/);
        assert.deepEqual(await page.evaluate(() => window.actions), []);
        assert.equal(receipt.conflictingModalCount, 2);
        assert.deepEqual(receipt.conflictingModals.map(m => m.kind), ['interrupted-tasks', 'unknown']);
        assert.equal(JSON.stringify(receipt).includes('private unrecognized prompt'), false);
      } else if (mode === 'blocked-draft') {
        await assert.rejects(enter(), /modal covers task entry/i);
        assert.deepEqual(await page.evaluate(() => window.actions), ['later', 'new']);
        assert.equal(receipt.completed, false);
        assert.equal(receipt.conflictingModalCount, 1);
        assert.equal(receipt.conflictingModals[0].kind, 'unknown');
      } else if (mode === 'owner-changed') {
        await assert.rejects(enter(), /owner changed/);
        assert.deepEqual(await page.evaluate(() => window.actions), ['later']);
      } else {
        await assert.rejects(enter(), /unrecognized|unexpected/i);
        assert.deepEqual(await page.evaluate(() => window.actions), []);
        assert.equal(receipt.completed, false);
      }
      await page.close();
    });
  }

  for (const mode of ['after-inspect', 'at-pointer', 'waiting-route', 'draft-commit', 'before-menu', 'repeat-at-menu']) {
    await t.test('late startup notice ' + mode, async () => {
      const page = await browser.newPage();
      try {
        await page.route('http://fixture.invalid/**', r => r.fulfill({contentType:'text/html; charset=utf-8',body:`
          <main id="shell">
            <aside data-plugin-ui-element="sidebar"><button data-task-action="new-task" aria-label="新建" id="new">New</button></aside>
            <section data-chat-input-root><div contenteditable="true"></div><button aria-label="选择模型" id="model">Choose model</button></section>
          </main>`}));
        await page.goto('http://fixture.invalid/#/cc-agent/' + sid);
        await page.evaluate(mode => {
          const shell=document.getElementById('shell'), add=document.getElementById('new'), model=document.getElementById('model');
          window.actions=[];
          window.showRecovery=()=>{
            shell.setAttribute('aria-hidden','true');
            const dialog=document.createElement('section');
            dialog.setAttribute('role','alertdialog');
            dialog.setAttribute('aria-label','Resume interrupted sessions');
            dialog.style.cssText='position:fixed;inset:0;z-index:9999;background:white';
            dialog.innerHTML='<button>Not now</button><button>Resume</button>';
            dialog.firstChild.onclick=()=>{
              window.actions.push('defer');dialog.remove();shell.removeAttribute('aria-hidden');
              add.style.pointerEvents='';
            };
            dialog.lastChild.onclick=()=>window.actions.push('resume');
            document.body.append(dialog);
          };
          if (mode === 'after-inspect') {
            // New is exposed to accessibility throughout the initial snapshot,
            // while an unfinished startup transition delays actionable input.
            add.style.pointerEvents='none';
            // real-wait: inject a notice while Playwright is waiting for pointer actionability, not before the click attempt.
            setTimeout(window.showRecovery,350);
          }
          if (mode === 'at-pointer') add.addEventListener('pointerover', window.showRecovery,{once:true});
          if (mode === 'repeat-at-menu') window.showRecovery();
          add.onclick=()=>{
            window.actions.push('new');
            if (mode === 'waiting-route') {
              // real-wait: real browser route transition must overlap the recovery dialog to exercise the post-click ownership check.
              setTimeout(window.showRecovery,15);setTimeout(()=>{ location.hash='/cc-agent/new'; },350);
            } else {
              location.hash='/cc-agent/new';
              if (mode === 'draft-commit') window.showRecovery();
            }
          };
          model.onclick=()=>{
            window.actions.push('open');
            const row=document.createElement('button');row.setAttribute('role','option');
            row.dataset.unifiedAnchor='model::xd::replay';
            row.innerHTML='<span data-unified-triple title="Codex · test">Codex</span>';
            row.onclick=()=>window.actions.push('select');shell.append(row);
          };
        },mode);
        let receipt,menuReceipt;
        const result = await beginFreshAccountTask(page,{onDiagnostic:r=>{receipt=structuredClone(r);},
          onMenuDiagnostic:(_,r)=>{menuReceipt=r;}});
        assert.equal(result.newDraftConfirmed,true);
        if (mode === 'after-inspect' || mode === 'at-pointer') {
          assert.equal(receipt.snapshots[0].taskNewCount,1);
          assert.deepEqual(receipt.snapshots[0].modals,[]);
        }
        if (mode === 'before-menu' || mode === 'repeat-at-menu') {
          assert.equal(await page.locator('[data-chat-input-root] button[aria-label^="选择模型"]').count(),1);
          await page.evaluate(()=>window.showRecovery());
          const choose=()=>chooseAccountRoute(page,'codex',undefined,result.openModelMenu);
          if (mode === 'repeat-at-menu') {
            await assert.rejects(choose(),/repeated startup recovery/);
            assert.equal(menuReceipt.opened,false);
            assert.deepEqual(await page.evaluate(()=>window.actions),['defer','new']);
          } else {
            const route=await choose();
            assert.equal(route.model,'replay');assert.deepEqual(menuReceipt.deferredStartupNotices,['interrupted-tasks']);
            assert.equal(menuReceipt.opened,true);
            assert.deepEqual(await page.evaluate(()=>window.actions),['new','defer','open','select']);
          }
        } else {
          const expected = ['after-inspect','at-pointer'].includes(mode) ? ['defer','new'] : ['new','defer'];
          assert.deepEqual(await page.evaluate(()=>window.actions),expected);
          assert.deepEqual(receipt.deferredStartupNotices,['interrupted-tasks']);
        }
      } finally { await page.close(); }
    });
  }
});
