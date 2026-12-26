import assert from 'node:assert/strict';

const senderTitle = '设计复核';
const longSenderTitle = '跨电脑发布检查与回归验证任务（含 Windows 打包与多语言界面检查）';
const longPreview = '已经把修复方案发给工作室那台电脑上的「发布检查」任务，它会接着跑完整测试并回报结果。';
const prUrl = 'https://github.com/example/sample/pull/9261';

export default {
  name: 'buddy-reply-capsule',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 560 },
  real: 'AssistantMessage buddy reply capsule, BotBuddyReplyPill, BotTaskLetterPill, SessionPrChip and production themes and translations',
  notCovered: 'Live GitHub API status updates, Device Link transport and a persisted bot conversation; PR and host data are fixtures',
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle"; export const GhostToolCard = () => null; export const MailCardEditor = () => null;',
    'src/renderer/contexts/PrRefsContext': {
      partial: `import { prStatusKey } from '@cindy/maker-shared';
const ref = { id: 'fixture-pr-9261', sessionId: 'buddy-task', provider: 'github', host: 'github.com', owner: 'example', repo: 'sample', prNumber: 9261, url: '${prUrl}', firstSeenAt: 1, lastSeenAt: 1, associationSource: 'explicit' };
const status = { ...ref, ok: true, status: 'open', title: 'Example PR', htmlUrl: ref.url, branch: 'feat/buddy-reply-capsule', unresolvedCount: 0 };
const statuses = new Map([[prStatusKey(ref), status]]);
const refs = [ref];
export const usePrRefsForSession = () => refs;
export const usePrStatuses = () => ({ statuses, successfulStatuses: statuses, refreshError: false, fetchStatusesForSession: () => {} });
export const usePrActions = () => ({ statusSource: { subscribe: () => () => {}, getRawRefs: () => refs, getSuccessfulStatusesForSession: () => statuses }, trackScopedSession: () => () => {}, registerPrConsumer: () => () => {}, fetchStatusesForSession: () => {}, ensurePrStatus: () => () => {}, invalidateRemotePrRefs: () => {} });`,
    },
  },
  cases: {
    default: { about: 'A buddy letter reply collapses into a capsule with the sender title and preview, then expands on click' },
    'pr-link': { about: 'The letter capsule and the buddy reply capsule both show the sender task PR link' },
    narrow: { about: 'A long sender title and preview stay inside a 320px column and the title truncates', viewport: { width: 320, height: 560 } },
    short: { about: 'A short OK reply expands the header pill outside the shrink-wrapped bubble without overflow' },
  },
  async check(page, ui) {
    const title = ui.case === 'narrow' ? longSenderTitle : senderTitle;
    const pill = page.locator(`button[title="${await ui.t('chat.botTaskLetter.ownReplyToggle', { title })}"]`);
    await pill.waitFor();
    assert.equal(await pill.getAttribute('aria-expanded'), 'false');
    const expandedBody = page.getByText('第二段内容只在展开后显示。');
    const replyBubble = page.locator('[data-bot-reply-bubble]');
    if (ui.case === 'short') {
      assert.equal(await replyBubble.count(), 0);
    } else {
      assert.equal(await expandedBody.count(), 0);
    }
    assert.ok((await pill.innerText()).includes(ui.case === 'short' ? 'OK' : longPreview.slice(0, 16)));
    if (ui.case === 'pr-link') {
      const links = page.locator(`a[href="${prUrl}"]`);
      await links.first().waitFor();
      assert.equal(await links.count(), 2);
      assert.deepEqual(await links.allTextContents(), ['#9261', '#9261']);
    }
    if (ui.case === 'narrow') {
      const metrics = await page.evaluate(() => {
        const titleEl = document.querySelector('button[title] span');
        return titleEl ? titleEl.scrollWidth > titleEl.clientWidth + 1 : false;
      });
      assert.equal(metrics, true, 'long sender title truncates inside the capsule');
      for (const link of await page.locator(`a[href="${prUrl}"]`).all()) {
        const box = await link.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= 320.5, `PR link stays inside 320px: ${JSON.stringify(box)}`);
      }
      const layout = await page.evaluate((url) => {
        const button = document.querySelector('button[aria-expanded]');
        const link = document.querySelector(`a[href="${url}"]`);
        if (!button) return null;
        const buttonBox = button.getBoundingClientRect();
        const linkBox = link?.getBoundingClientRect();
        const childBoxes = [...button.children].map((child) => child.getBoundingClientRect());
        return {
          childrenOverflow: childBoxes.some((box) => box.width > 0
            && (box.left < buttonBox.left - 0.5 || box.right > buttonBox.right + 0.5)),
          overlapsPrLink: linkBox ? childBoxes.some((box) => box.width > 0 && box.right > linkBox.left + 0.5) : false,
          buttonWidth: Math.round(buttonBox.width),
          linkLeft: linkBox ? Math.round(linkBox.left) : null,
        };
      }, prUrl);
      assert.ok(layout, 'narrow reply renders the capsule and PR link');
      assert.equal(layout.childrenOverflow, false, `capsule children stay inside the toggle: ${JSON.stringify(layout)}`);
      assert.equal(layout.overlapsPrLink, false, `capsule children stay clear of the PR link: ${JSON.stringify(layout)}`);
    }
    const buttonBox = await pill.boundingBox();
    assert.ok(buttonBox && buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= ui.viewport.width + 0.5, `capsule stays inside viewport: ${JSON.stringify(buttonBox)}`);
    await ui.capture('collapsed');
    await pill.click();
    assert.equal(await pill.getAttribute('aria-expanded'), 'true');
    if (ui.case === 'short') {
      await replyBubble.waitFor();
      const layout = await page.evaluate(() => {
        const button = document.querySelector('button[aria-expanded="true"]');
        const bubble = document.querySelector('[data-bot-reply-bubble]');
        const titleEl = button?.querySelector('span.font-medium');
        if (!button || !bubble || !titleEl) return null;
        const buttonBox = button.getBoundingClientRect();
        const bubbleBox = bubble.getBoundingClientRect();
        const titleBox = titleEl.getBoundingClientRect();
        const headerOverflow = [...button.children].some((child) => {
          const box = child.getBoundingClientRect();
          return box.width > 0 && (box.left < buttonBox.left - 0.5 || box.right > buttonBox.right + 0.5);
        });
        return {
          headerOverflow,
          titleWidth: Math.round(titleBox.width),
          buttonBottom: buttonBox.bottom,
          bubbleTop: bubbleBox.top,
          buttonWidth: Math.round(buttonBox.width),
          bubbleWidth: Math.round(bubbleBox.width),
        };
      });
      assert.ok(layout, 'short reply renders the expanded pill and bubble');
      assert.equal(layout.headerOverflow, false, `expanded header fits inside the pill: ${JSON.stringify(layout)}`);
      assert.ok(layout.titleWidth >= 24, `sender title keeps a usable width: ${JSON.stringify(layout)}`);
      assert.ok(layout.buttonBottom <= layout.bubbleTop + 0.5, `expanded pill stays outside the reply bubble: ${JSON.stringify(layout)}`);
    } else {
      await expandedBody.waitFor();
    }
    await ui.capture('expanded');
    await pill.click();
    assert.equal(await pill.getAttribute('aria-expanded'), 'false');
    if (ui.case === 'short') {
      assert.equal(await replyBubble.count(), 0);
    } else {
      assert.equal(await expandedBody.count(), 0);
    }
  },
};
