import assert from 'node:assert/strict';

async function expandSection(panel, id) {
  const header = panel.getByTestId(`bot-glance-section-${id}`).locator('button[aria-expanded]').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
}

export default {
  name: 'teammate-inbox-archive',
  entry: './fixture.tsx',
  viewport: { width: 820, height: 560 },
  real: 'Right-hand BotGlanceTabBody, session rows, list store, archive lifecycle and undo toast',
  notCovered: 'Real database persistence and device connectivity; host responses are fixture data',
  stubs: {
    'src/renderer/features/bots/botStore': {
      partial: "export const useBotProfiles=()=>[{id:'cindy-default',name:'Cindy',templateId:'cindy',status:'active',sessionId:'root'}];",
    },
    'src/renderer/features/bots/botFollowScopes': {
      partial: "export const useTaskCreatorIndex=()=>new Map(['panel-confirm','panel-archive'].map(id=>[JSON.stringify([null,id]),new Set([JSON.stringify(['teammate','cindy'])])]));",
    },
    'src/renderer/features/bots/useRemoteBots': {
      partial: 'export const useRemoteBots=()=>[]; export const useRemoteCindyIds=()=>new Set();',
    },
    'src/renderer/features/bots/botDelegationHistory': {
      partial: 'export const useBotDelegationRecords=()=>[];',
    },
    'src/renderer/features/bots/companionCloudStore': {
      partial: 'export const useCompanionCloud=()=>({enabled:false,actors:[]});',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: "export const useDeviceLinkDeviceList=()=>[{deviceId:'self',name:'Windows',isSelf:true}];",
    },
    'src/renderer/contexts/PrRefsContext': {
      partial: 'export const usePrRefsForSessions=()=>[]; export const usePrActions=()=>({registerPrConsumer:()=>()=>{}});',
    },
  },
  cases: { default: { about: 'Archive a row, move it to processed, and undo from the toast' } },
  async ready(page) {
    const panel = page.getByTestId('bot-glance-panel');
    await expandSection(panel, 'active');
    await panel.getByText('整理项目反馈', { exact: true }).first().waitFor();
  },
  async check(page, ui) {
    const panel = page.getByTestId('bot-glance-panel');
    const taskSelector = '[data-session-id="panel-archive"]';
    const task = panel.locator(taskSelector);
    const active = panel.getByTestId('bot-glance-section-active').locator(taskSelector);
    await active.waitFor();
    const archive = task.getByRole('button', { name: await ui.t('ccAgent.sidebar.sessionMenu.archived'), exact: true });
    const open = task.getByRole('button', { name: await ui.t('bots.workspace.openInMain'), exact: true });
    await task.hover();
    const [archiveBox, openBox, rowBox] = await Promise.all([archive.boundingBox(), open.boundingBox(), task.boundingBox()]);
    assert.ok(archiveBox && openBox && rowBox && archiveBox.x + archiveBox.width <= openBox.x);
    assert.ok(openBox.x + openBox.width <= rowBox.x + rowBox.width);
    await ui.capture('archive-on-hover', { locator: panel });
    await archive.click();
    await expandSection(panel, 'archived');
    const processed = panel.getByTestId('bot-glance-section-archived').locator(taskSelector);
    await processed.waitFor();
    assert.equal(await task.count(), 1, 'Archiving moves the task instead of duplicating it');
    const undo = page.getByRole('button', { name: await ui.t('shortcuts.toast.undo'), exact: true });
    await undo.waitFor();
    await ui.capture('archived-with-undo');
    await undo.click();
    await active.waitFor();
    assert.equal(await processed.count(), 0);
    assert.equal(await task.count(), 1, 'Undo restores a single active task');
    await ui.capture('restored', { locator: panel });
  },
};
