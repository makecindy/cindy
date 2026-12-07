import assert from 'node:assert/strict';
import { chatActionsInContent, checkChatActionPlacement, checkHeaderIconStates, readHeaderIconStyle } from '../header-icon-states.mjs';

const data = 'window.__uiPage.ctx';
const now = Date.now();

/** 伙伴近况浮层（docs/product-rules/cindy-bots-runtime.md 6.3.4）。 */
export default {
  name: 'teammate-glance',
  entry: './glance-fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'BotSessionContentHeader, BotGlancePopover (computers, tasks, outputs), Radix popover/menu, theme and translations',
  notCovered:
    'Stored background-task data, cloud companion home switching, remote teammates over device-link, opening files',
  stubs: {
    'src/renderer/features/device-link/refreshRemoteSessions': { partial: `export const refreshRemoteDeviceSessions=async()=> 'done';` },
    'src/renderer/hooks/useCCSessions': { partial: `const tasks=[{id:'task-1',title:'整理项目反馈',status:'active',updatedAt:'2026-10-28T10:00:00Z'}, {id:'task-2',title:'完善手机任务入口',status:'active',updatedAt:'2026-10-28T09:00:00Z'}];export const useCCSessions=()=>({sessions:${data}.case==='new'?[]:tasks});export const useCCSessionById=id=>useCCSessions().sessions.find(task=>task.id===id);` },
    'src/renderer/features/bots/botFollowScopes': { partial: `export const useTaskCreatorIndex=()=>new Map(['task-1','task-2'].map(id=>[JSON.stringify([null,id]),new Set([JSON.stringify(['teammate','cindy'])])]));` },
    'src/renderer/contexts/PrRefsContext': { partial: `export const usePrRefsForSession=()=>[]; export const usePrRefsForSessions=ids=>ids.length?[{sessionId:'task-1',owner:'example',repo:'app',prNumber:42,lastSeenAt:${now + 1}}]:[]; export const usePrStatuses=()=>({statuses:new Map([['example/app#42',{ok:true,status:'merged',title:'修复伙伴任务的跨设备入口'}]]),successfulStatuses:new Map()}); export const usePrActions=()=>({registerPrConsumer:()=>()=>{}});` },
    'src/renderer/lib/sessionAttentionStore': { partial: `export const useSessionAttentionKind=id=>id==='task-1'?'done':undefined;` },
    'src/renderer/features/bots/botStore': {
      partial: `export const useBotProfiles=()=>${data}.case==='new'?[]:[{id:'cindy-default',name:'Cindy',templateId:'cindy',status:'active',sessionId:'chat-1'}];export const useBotUnreadCounts=()=>({});`,
    },
    'src/renderer/features/bots/useRemoteBots': { partial: `export const useRemoteCindyIds=()=>new Set(); export const useRemoteBots=()=>${data}.case==='new'?[]:[
      {id:'cindy-default',name:'Cindy',deviceId:'mini',deviceName:'Mac-mini',online:true,sessionId:'r1',avatar:'',status:'active',lastReplyAt:20,readAt:10},
      {id:'cindy-default',name:'Cindy',deviceId:'mbp',deviceName:'Chris-MBP-M5',online:false,sessionId:'r2',avatar:'',status:'active'},
      {id:'cindy-default',name:'Cindy',deviceId:'imac',deviceName:'Office iMac',online:false,sessionId:'r3',avatar:'',status:'active'}];` },
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      { partial: "export const useDeviceLinkDeviceList=()=>[{deviceId:'self',name:'Mac-Studio',isSelf:true}];" },
    'src/renderer/features/bots/botDelegationHistory': `export const useBotDelegationRecords=()=>${data}.case==='new'?[]:[
      {id:'d1',requestingBotId:'cindy-default',status:'completed',title:'October growth report',childSessionId:'c1',completedAt:${now},updatedAt:${now},
       artifacts:[{path:'reports/October growth report.docx',absolutePath:'/w/reports/October growth report.docx',status:'added'},{path:'src/app.ts',status:'modified'}]},
      {id:'d2',requestingBotId:'cindy-default',status:'completed',title:'Studio local capabilities',childSessionId:'c2',completedAt:${now - 86_400_000},updatedAt:${now - 86_400_000},
       artifacts:[{path:'Studio capabilities.pdf',absolutePath:'/w/Studio capabilities.pdf',status:'added'},{path:'feedback.xlsx',absolutePath:'/w/feedback.xlsx',status:'added'},{path:'tray.png',absolutePath:'/w/tray.png',status:'added'}]}]; export const useBotDelegationRecord=(sessionId,delegationId)=>({row:sessionId?useBotDelegationRecords().find(record=>record.id===delegationId)??null:null,resolved:Boolean(sessionId),stale:false});`,
  },
  cases: {
    default: { about: 'Cindy on several computers, finished deliverables' },
    new: { about: 'Empty teammate: only Computers; no outputs' },
    activity: { about: 'Attributed recent tasks, unread result and true PR title' },
    'header-icons': { about: 'Complete local private-chat action row: colours, pointer and keyboard states' },
    'header-remote': { about: 'Shared remote private-chat header retains its two permitted actions' },
    'header-no-session': { about: 'Private chat without a main session keeps settings and group entry' },
    'header-busy': { about: 'Actual pending group invitation disables only its own private-chat entry' },
  },
  async ready(page) {
    await page.getByTestId('bot-session-content-header').waitFor();
  },
  async check(page, ui) {
    if (ui.case.startsWith('header-')) {
      const header = page.getByTestId(chatActionsInContent(ui) ? 'bot-chat-content-actions' : 'bot-session-content-header');
      // The modal menu aria-hides the surrounding page while open. Measure its
      // same native trigger through that intentional accessibility boundary.
      const add = page.getByRole('button', { name: await ui.t('bots.groupChat.addFromChat.triggerFor', { name: 'Cindy' }), exact: true, includeHidden: true });
      const glance = page.getByTestId('bot-glance-button');
      const settings = page.getByRole('button', { name: await ui.t('bots.settings'), exact: true });
      if (ui.case === 'header-busy') {
        const initial = await readHeaderIconStyle(add);
        await add.click();
        const existing = page.getByRole('menuitem', { name: await ui.t('bots.groupChat.addFromChat.existingGroup'), exact: true });
        await existing.focus();
        await page.keyboard.press('ArrowRight');
        await page.getByRole('menuitem', { name: 'UI 验证群', exact: true }).click();
        await page.waitForFunction(() => typeof window.__finishHeaderJoin === 'function');
        assert.equal(await add.isDisabled(), true);
        await add.hover();
        const disabled = await readHeaderIconStyle(add);
        assert.equal(disabled.color, initial.color);
        assert.equal(disabled.background, initial.background, 'disabled action has no hover paint');
        assert.ok(disabled.opacity < initial.opacity, 'pending action retains its disabled cue');
        await ui.capture('header-invitation-disabled', { locator: header });
        await page.evaluate(() => window.__finishHeaderJoin());
        await page.waitForFunction(element => !element.disabled, await add.elementHandle());
        await ui.capture('header-invitation-restored', { locator: header });
        return;
      }
      const controls = [
        ...(ui.case !== 'header-remote' ? [add] : []),
        ...(ui.case !== 'header-no-session' ? [glance] : []), settings,
      ];
      assert.equal(await add.count(), ui.case === 'header-remote' ? 0 : 1);
      assert.equal(await glance.count(), ui.case === 'header-no-session' ? 0 : 1);
      await checkChatActionPlacement(page, ui, controls);
      const states = await checkHeaderIconStates(page, ui, { controls, header, widths: controls.map(() => 28) });
      if (ui.case !== 'header-remote') {
        await add.click();
        await page.getByRole('menu').waitFor();
        await page.mouse.move(0, 0);
        const selected = await readHeaderIconStyle(add);
        assert.equal(selected.color, states.hover[0].color, 'open group menu keeps the selected foreground after the pointer leaves');
        assert.equal(selected.background, states.hover[0].background, 'open group menu keeps the selected face');
        assert.notEqual(selected.background, states.default[0].background, 'selected group menu is visibly painted');
        await ui.capture('header-group-menu-open', { locator: header });
        await page.keyboard.press('Escape');
      }
      if (ui.case !== 'header-no-session') {
        await glance.click();
        await page.getByTestId('bot-glance-popover').waitFor();
        assert.equal(await glance.getAttribute('aria-expanded'), 'true');
        assert.equal((await readHeaderIconStyle(glance)).color, states.hover[0].color, 'open glance keeps its selected foreground');
        await ui.capture('header-glance-open', { locator: header });
        await page.keyboard.press('Escape');
        // Radix restores focus when the exit animation unmounts its content.
        await page.waitForFunction(element => element === document.activeElement, await glance.elementHandle());
        assert.equal(await glance.evaluate(element => element === document.activeElement), true, 'closing returns focus to the same trigger');
      }
      await settings.click();
      await page.waitForFunction(() => document.querySelector('[data-testid="header-route"]').textContent === '?settings=1');
      return;
    }
    const button = page.getByTestId('bot-glance-button');
    await button.click();
    const popover = page.getByTestId('bot-glance-popover');
    await popover.waitFor();
    if (ui.case !== 'new') {
      const unread = page.getByTestId('bot-glance-computer').getByLabel(await ui.t('bots.devicePicker.unread'));
      assert.equal(await unread.count(), 1, 'remote computer exposes one unread indicator');
      const colors = await unread.evaluate(node => {
        const probe = document.createElement('span');
        probe.style.backgroundColor = 'var(--bot-unread-bg)';
        node.append(probe);
        const result = [getComputedStyle(node).backgroundColor, getComputedStyle(probe).backgroundColor];
        probe.remove();
        return result;
      });
      assert.equal(colors[0], colors[1], 'computer unread retains the production blue');
    }
    if (ui.case === 'new') {
      assert.equal(await page.getByTestId('bot-glance-output').count(), 0, 'no outputs block');
      assert.equal(await page.getByTestId('bot-glance-computer').count(), 1, 'only this computer');
      await ui.capture('open');
      return;
    }
    if (ui.case === 'activity') {
      assert.equal(await page.getByTestId('bot-glance-task').count(), 2);
      assert.equal(await page.getByTestId('bot-glance-pr').count(), 1);
      await ui.capture('open');
      return;
    }
    assert.equal(await popover.locator('[data-testid="bot-glance-output"], [data-testid="bot-glance-pr"]').count(), 3, 'three mixed outputs before Show more');
    assert.equal(await page.getByTestId('bot-glance-computer').count(), 2, 'offline computers folded');
    const box = await popover.boundingBox();
    assert.ok(box.width <= 360 && box.x + box.width <= ui.viewport.width, 'popover stays inside the window');
    assert.ok(box.y >= 0 && box.y + box.height <= ui.viewport.height + 1, 'popover uses available height without leaving the window');
    await ui.capture('open');
  },
};
