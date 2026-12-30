import assert from 'node:assert/strict';
import { origin } from '../../ui-page/run.mjs';

const members = [
  { botId: 'a', name: 'Aster' },
  { botId: 'b', name: 'Nova' },
];
const base = { name: 'Design review', members, messages: 0, sidebar: true };
const controlledGroup = { ...base, controlled: true };
const QUEUE_CROWD = ['Aster', 'Nova', 'Mira', 'Orin', 'Pax', 'Quill', 'Rhea'].map((name, i) => ({ botId: 'abcdefg'[i], name }));
const CROWD = [
  { botId: 'a', name: 'Aster', ownerName: 'Ada', isOwned: false, actorKind: 'bot' },
  { botId: 'b', name: 'Nova', ownerName: 'Leo', isOwned: false, actorKind: 'bot' },
  { botId: 'c', name: 'Leo', actorKind: 'human', isOwned: false },
  { botId: 'd', name: 'Mira', ownerName: 'Ada', isOwned: false, actorKind: 'bot' },
  { botId: 'e', name: 'Orin', ownerName: 'Kai', isOwned: false, actorKind: 'bot' },
  { botId: 'f', name: 'Quill', actorKind: 'bot', isOwned: true },
  { botId: 'g', name: 'Ada', actorKind: 'human', isOwned: false },
  { botId: 'h', name: 'Kai', actorKind: 'human', isOwned: false },
  { botId: 'i', name: 'Rhea', ownerName: 'Ada', isOwned: false, actorKind: 'bot' },
];
const LONG_DEVICE = 'Mac Studio · A very long device name for layout verification';

async function teammateAvatarBox(column) {
  const avatar = column.locator(':scope > button > span[aria-hidden="true"]');
  assert.equal(await avatar.count(), 1, 'Each teammate row has one avatar inside its member button');
  const box = await avatar.boundingBox();
  assert.ok(box, 'The teammate avatar is visible');
  assert.equal(box.width, 28, 'Work and reply avatars are 28px wide');
  assert.equal(box.height, 28, 'Work and reply avatars are 28px tall');
  return box;
}

export default {
  name: 'group-chat',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: window.__uiPage.ctx.data.controlled ? 'cloud' : 'local', dataOwnerId: 'fixture-account', user: null });` },
    'src/renderer/voice-input/workletUrl': 'export function getVoiceInputWorkletUrl() { return ""; }',
    'src/renderer/features/cc-agent/workdir-browse/FileBodyView': 'export const FileBodyView = () => null;',
  },
  entry: './group-control-fixture.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'BotGroupChatView (timeline, composer, send button, header registration), DeviceConnectionIndicator, device status modal store, ContentHeader shell, Markdown, theme, fonts and translations',
  notCovered:
    'Account sign-in, audio capture, native voice shortcuts, real IPC/network sending (send-status/share-pending control host receipts), round control, device management dialog contents, real device-link control and revocation, answering pending owner interactions, server plan scheduling and attachment IO; plan-read cases control the full-read receipt; the bubbles case shows a task snapshot, not a live task; the sidebar shell only renders the group row for work-state/topic-preview cases or the status button for device checks',
  cases: {
    'topic-preview': { about: 'Sidebar row quotes a task card as 「Cindy：[任务] 标题」, one non-nested button that opens the main group chat',
      viewport: { width: 1000, height: 700 }, data: { ...base, name: 'Cindy 讨论', bubbles: true, topicPreview: true } },
    'topic-mode': { about: 'Topic Mode feed with optional titles, composer title toggle, and topic panel without share-to-main',
      viewport: { width: 1280, height: 800 }, data: { ...base, name: 'Cindy 发布大群', sidebar: false, topicMode: 'open', threadPanel: true } },
    'topic-mode-readonly': { about: 'Topic Mode with managers-only topic posting shows a read-only composer banner to ordinary members',
      viewport: { width: 1280, height: 800 }, data: { ...base, name: 'Cindy 公告话题群', sidebar: false, topicMode: 'managers-only', threadPanel: true } },
    'topic-mode-v2': { about: 'Topic Mode v2: legacy boundary divider, locked topic badge & unlock flow, and left-pane active thread selected highlight',
      viewport: { width: 1280, height: 800 }, data: { ...base, name: 'Cindy 话题二期群', sidebar: false, topicMode: 'v2-manager', threadPanel: true } },
    'topic-mode-v2-slowmode': { about: 'Topic Mode v2 slowmode hints and live countdown for ordinary members',
      viewport: { width: 1280, height: 800 }, data: { ...base, name: 'Cindy 限频大群', sidebar: false, topicMode: 'v2-slowmode', threadPanel: true } },
    'reply-composer': {
      about: 'Real thread reply composer with microphone and editable draft at narrow width',
      viewport: { width: 420, height: 600 },
      data: { ...base, sidebar: false, replyComposer: true },
    },
    'public-cindy': { about: 'Public Cindy work remains visible to a peer without private process or stop access',
      data: { ...base, members: [{ botId: 'a', name: 'Cindy', assistant: true, isOwned: false }], sidebar: false, messages: 1, workState: 'unknown', canStop: false } },
    'assistant-device-wait': { about: 'Your own group-Cindy request waiting for a computer: private card above the composer, no running state',
      data: { ...base, members: [{ botId: 'a', name: 'Cindy', assistant: true, isOwned: false }], sidebar: false, messages: 1, assistantDeviceWaits: 1 } },
    'assistant-device-wait-no-computers': { about: 'A waiting request can still be cancelled when no computers are available',
      viewport: { width: 480, height: 640 },
      data: { ...base, members: [{ botId: 'a', name: 'Cindy', assistant: true, isOwned: false }], sidebar: false, messages: 1, assistantDeviceWaits: 1, noAssistantComputers: true } },
    'assistant-device-wait-narrow': { about: 'Two waiting requests at narrow width: the card wraps without overflowing',
      viewport: { width: 480, height: 640 },
      data: { ...base, members: [{ botId: 'a', name: 'Cindy', assistant: true, isOwned: false }], sidebar: false, messages: 2, assistantDeviceWaits: 2 } },

    'plan-read-talk': { about: '#9398: delayed plan details never flash an organizer or missing bubble; talk is independent', data: { ...base, sidebar: false, messages: 1, planRead: 'talk' } },
    'plan-read-work': { about: '#9398: delayed work details preserve the selected organizer', data: { ...base, sidebar: false, messages: 1, planRead: 'work' } },
    'plan-read-missing': { about: '#9398: a confirmed missing plan has a neutral visible fallback', data: { ...base, sidebar: false, messages: 1, planRead: 'missing' } },
    'share-pending': {
      about: 'Pending topic copy appears in the main chat while the host receipt is unresolved',
      data: { ...base, bubbles: true, threadPanel: true, sharePending: true },
    },
    'send-status': {
      about: 'Mac send flicker regression: real composer/outbox/timeline, controlled slow receipt; row geometry stays stable and failed sends remain retryable',
      data: { ...base, messages: 40, sendStatus: true },
    },
    'topic-send-status': {
      about: 'A topic retains its title and body while sending, after failure, on retry and when the receipt arrives',
      data: { ...base, sidebar: false, topicMode: 'open', sendStatus: true },
    },
    'composer-lists': {
      about: 'Group lists recognize markers, continue and exit on Shift+Enter, and roundtrip through plain-text copy and paste',
      data: { ...base, sidebar: false },
    },
    'reply-composer-lists': {
      about: 'Topic reply lists share group list continuation and Markdown clipboard behavior',
      data: { ...base, sidebar: false, replyComposer: true },
    },
    'human-line-breaks': {
      about: 'Send numbered multiline prose through the group composer and read it after its receipt',
      data: { ...base, messages: 0, sendStatus: true, sidebar: false },
    },
    'effort-recovery': {
      about: 'A local buddy cannot start a group topic with the saved reasoning effort',
      data: { ...base, sidebar: false, topicMode: 'open', effortFailure: true, members: [{ botId: 'b', name: 'Nova', actorKind: 'bot' }] },
    },
    'model-recovery': {
      about: 'Recovery for a group assistant, a same-name buddy and an unidentified historical notice',
      data: { ...base, sidebar: false, modelFailures: true, members: [
        { botId: 'a', name: 'Cindy', actorKind: 'bot', assistant: true },
        { botId: 'b', name: 'Cindy', actorKind: 'bot' },
      ] },
    },
    'remote-limits': {
      about: '#6835: lane-unavailable notices show device and total task limits with recovery advice',
      viewport: { width: 720, height: 700 },
      data: { ...base, sidebar: false, remoteLimits: true },
    },
    'work-queued-step-mixed': { about: '#8064 review: queued plan step does not override a running reply', data: { ...base, messages: 2, workState: 'queued', workParallel: true, workQueuedStep: true } },
    'work-queued': { about: '#8047: queued execution is busy without speaking or elapsed work', data: { ...base, messages: 2, workState: 'queued' } },
    'process-history': { about: 'Owned teammate historical process, final reply outside', data: { ...base, sidebar: false, processRecord: true, workRemote: true } },
    'process-empty': { about: 'Final-only reply explains the empty process', data: { ...base, sidebar: false, processRecord: true, processEmpty: true, workRemote: true } },
    'process-unavailable': { about: 'Unavailable process shows a retry action', data: { ...base, sidebar: false, processRecord: true, processUnavailable: true, workRemote: true } },
    'process-late': { about: 'Thinking persisted after the final seal remains inspectable', data: { ...base, sidebar: false, processRecord: true, processVariant: 'late', workRemote: true } },
    'process-other-owner': { about: 'Other members never receive a private process entry', data: { ...base, sidebar: false, processRecord: true, processOtherOwner: true, workRemote: true } },
    'work-thinking': { about: 'Actual group work status, scenario data: thinking', data: { ...base, messages: 2, workState: 'thinking' } },
    'work-tools': { about: 'Actual group work status, scenario data: command execution', data: { ...base, messages: 2, workState: 'testing' } },
    'work-reading': { about: 'Actual group work status, scenario data: file reading', data: { ...base, messages: 2, workState: 'reading-file' } },
    'work-waiting': { about: 'Actual group work status, scenario data: needs confirmation', data: { ...base, messages: 2, workState: 'waiting' } },
    'work-waiting-no-start': { about: '#7583: waiting without a card or start time keeps the original task entry and shows no invented elapsed time', data: { ...base, messages: 2, workState: 'waiting', workNoStart: true } },
    'work-stopping': { about: 'Actual group work status, scenario data: stop requested', data: { ...base, messages: 2, workState: 'stopping' } },
    'work-unknown': { about: 'Remote work with no readable task: generic activity, no invented thinking', data: { ...base, messages: 2, workState: 'unknown' } },
    'work-remote': { about: 'Authenticated remote target projection, scenario data (not a live device-link run)', data: { ...base, messages: 2, workState: 'testing', workRemote: true } },
    'work-parallel': { about: 'Two concurrent execution rows, separate task entries and one group stop', data: { ...base, messages: 2, workState: 'testing', workParallel: true } },
    'work-requesters': { about: 'Cindy progress keeps each requester visible', data: { ...base, members: [{ botId: 'a', name: 'Cindy' }, { botId: 'b', name: 'Cindy' }], messages: 3, workState: 'testing', workParallel: true, workReadonly: true, workRequesterNames: ['nana', 'chris'] } },
    'work-chronology': { about: 'Concurrent work follows request time; another requester remains read-only', data: { ...base, messages: 3, workState: 'testing', workParallel: true, workReadonly: true } },
    'work-parallel-stopping': { about: 'Last execution is stopping while the first still runs: the group stop control remains available', data: { ...base, messages: 2, workState: 'testing', workParallel: true, workLastStopping: true } },
    'planning-foreign': { about: 'My local arrangement decision remains cancellable when its organizer belongs to someone else', data: { ...base, messages: 2, sidebar: false, planningForeign: true } },
    'body-answer': {
      about: '#6550: component body is readable; literal punctuation and surrounding Markdown are retained',
      viewport: { width: 720, height: 700 },
      data: { ...base, sidebar: false, bodyAnswer: true },
    },
    default: { about: 'Empty group, short controller name, expanded sidebar', data: controlledGroup },
    'long-thread': {
      about: '40 messages: bottom pin and history position survive viewing, executing and disconnecting',
      viewport: { width: 800, height: 600 },
      data: { ...controlledGroup, messages: 40 },
    },
    'long-device': {
      about: 'Long controller name stays accessible without widening the sidebar indicator',
      data: controlledGroup,
      controller: LONG_DEVICE,
    },
    multiline: { about: 'Eight-line draft pushes the composer up', data: controlledGroup, lines: 8 },
    crowded: {
      about: 'Nine members from three accounts: the header names the group and a member count, not every member',
      viewport: { width: 800, height: 600 },
      data: { ...controlledGroup, members: CROWD, bubbles: true },
    },
    'no-sidebar': { about: 'Collapsed sidebar shows connection status in the header', data: { ...controlledGroup, sidebar: false } },
    bubbles: {
      about: 'Teammate bubbles: quote, corner reactions, thread entry, task card, long text at the width cap; hover shows the toolbar beside the bubble',
      data: { ...base, bubbles: true },
    },
    'reaction-motion': {
      about: 'A local pick flies to its badge and plays once even offline; reduced motion goes straight to the selected state',
      data: { ...base, bubbles: true, reactionMotion: true },
    },
    'reaction-recents': {
      about: 'An accepted reaction leads the six shortcuts on the next message',
      data: { ...base, bubbles: true, reactionRecents: true },
    },
    'reaction-colors': {
      about: 'The picker replaces message actions without moving the bubble; keyboard focus and full-color emoji are preserved',
      data: { ...base, bubbles: true, reactionMotion: true },
    },
    'reaction-hover': {
      about: 'Four names, a truncated scrollable list, and a names card inside the expanded reaction details',
      data: { ...base, name: 'Cindy 发布讨论', sidebar: false, bubbles: true, reactionHover: true },
    },
    arrangement: {
      about: 'Single-speaker server group, nobody named: the queue card stands on its own, Aster answered and Nova is speaking next by itself',
      data: { ...base, arrangement: 'running' },
    },
    'work-mentioned': {
      about: 'Preserved running work plan in mentioned mode: ordinary text has no implicit worker recipient',
      data: { ...base, arrangement: 'running', workMentioned: true },
    },
    'arrangement-done': {
      about: 'The same queue once every turn is done: no 继续 row',
      data: { ...base, arrangement: 'done' },
    },
    'arrangement-long': {
      about: 'Seven teammates: the first five answered by themselves, the card folds to three turns around Quill, who waits for 继续',
      data: { ...base, members: QUEUE_CROWD, arrangement: 'long' },
    },
    'division-waiting': {
      about: 'A 分工 you started stopped after step 1: the card footer switch is off and 下一步 · 继续 waits',
      viewport: { width: 1000, height: 760 },
      data: { ...base, division: 'waiting' },
    },
    'division-auto': {
      about: 'The same 分工 with 做完一步自动交给下一位 on: Nova started step 2 by itself, no 继续 row',
      viewport: { width: 1000, height: 760 },
      data: { ...base, division: 'auto' },
    },
    settings: {
      about: 'Group settings retain reply mode and project folder',
      data: { ...base, arrangement: 'running', settings: true },
    },
    division: {
      about: 'The composer offers attachments without a division mode',
      data: { ...base, arrangement: 'done' },
    },
    'thread-unread': {
      about: 'Thread entries show the total reply count while unread and mention indicators appear in the group thread hint',
      data: { ...base, bubbles: true, threadUnread: true },
    },
    'thread-work': { about: 'Concurrent topic work stays in its own thread', data: { ...base, bubbles: true, threadUnread: true, threadPanel: true, threadWork: true } },
    'thread-work-no-stop': { about: 'Source topic retains public progress without unauthorized stop controls', data: { ...base, bubbles: true, threadUnread: true, threadPanel: true, threadWork: true, canStop: false } },
    'thread-work-overflow': { about: 'Long topic work scrolls while reply composer stays visible', viewport: { width: 1280, height: 600 }, data: { ...base, bubbles: true, threadUnread: true, threadPanel: true, threadWork: true, threadWorkTall: true } },
    'thread-follow': {
      about: 'The Thread panel\'s 关注 switch, off by default; switched on it reads 已关注',
      data: { ...base, bubbles: true, threadUnread: true, threadPanel: true },
    },
    'thread-row-hit': {
      about: 'Group thread entry spans the full row: hovering blank space underlines the reply count with no grey fill, and clicking it opens the topic',
      viewport: { width: 960, height: 640 },
      data: { ...base, sidebar: false, bubbles: true, threadPanel: true, threadRowHit: true },
    },
    'read-receipts': {
      about: 'Bot group 消息已读: my messages end in one check (sent) or two (read) inside the bubble; clicking it lists who has read (names only, never who has not), and a very large group shows only 已读 N/总人数',
      viewport: { width: 900, height: 700 },
      data: { ...base, sidebar: false, readReceipts: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }, { botId: 'c', actorId: 'c', name: 'Leo' },
          { botId: 'd', actorId: 'd', name: 'Mira' }, { botId: 'e', actorId: 'e', name: 'Orin' }, { botId: 'f', actorId: 'f', name: 'Quill' }] },
    },
    'read-receipts-mask': {
      about: 'Bot group 消息已读 on 面具模式 messages (a teammate replied in my name): still my messages, one or two checks and the read list; the mask avatar beside the bubble never meets the check',
      viewport: { width: 900, height: 760 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsMask: true,
        members: [['a', 'Aster'], ['g', 'Ada'], ['h', 'Kai'], ['c', 'Leo'], ['d', 'Mira'], ['e', 'Orin'], ['f', 'Quill']].map(([id, name]) => ({ botId: id, actorId: id, name })) },
    },
    'read-receipts-mask-corner-row': {
      about: 'Masked self message at a narrow pane width lands in corner-row: the hover toolbar anchors to the bubble, stays single-row and clear of the read receipt',
      viewport: { width: 360, height: 760 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsMask: true, paneWidth: 302,
        members: [['a', 'Aster'], ['g', 'Ada'], ['h', 'Kai'], ['c', 'Leo'], ['d', 'Mira'], ['e', 'Orin'], ['f', 'Quill']].map(([id, name]) => ({ botId: id, actorId: id, name })) },
    },
    'read-receipts-teammates': {
      about: 'Bot group 消息已读 in a group of only teammates: a teammate reads a message when its computer takes the execution up, so the check turns double and the list names the teammates (no times)',
      viewport: { width: 900, height: 520 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsTeammates: true,
        members: [['a', 'Aster', 'bot'], ['b', 'Nova', 'bot'], ['g', 'Ada', 'human']].map(([id, name, actorKind]) => ({ botId: id, actorId: id, actorKind, name })) },
    },
    'read-receipts-fill': {
      about: 'Bot group 消息已读: messages of growing length, so one has a last line just full: the check moves onto a row of its own instead of covering text',
      viewport: { width: 700, height: 1200 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsFill: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }] },
    },
    'read-receipts-large-group': {
      about: 'Bot group 消息已读 in a large group (listed=false): shows total count plus read/unread sections for mentioned members, participants, and group admins, with legacy fallback when relevant is absent',
      viewport: { width: 900, height: 640 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsLargeGroup: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }, { botId: 'c', actorId: 'c', name: 'Leo' },
          { botId: 'd', actorId: 'd', name: 'Mira' }] },
    },
    'read-receipts-large-group-thread': {
      about: 'Bot group 消息已读 in a large group Thread panel: root and replies share the same relevant read/unread popover without clipping near the viewport edge',
      viewport: { width: 1080, height: 700 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsLargeGroup: true, threadPanel: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }, { botId: 'c', actorId: 'c', name: 'Leo' },
          { botId: 'd', actorId: 'd', name: 'Mira' }] },
    },
    'read-receipts-attachments': {
      about: 'Bot group 消息已读 on image and file attachments: the check shares the last attachment row instead of reserving an extra blank line below',
      viewport: { width: 900, height: 860 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsAttachments: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }] },
    },
    'read-receipts-attachments-files': {
      about: 'Bot group 消息已读 on single/multi/pending file chips and image+file mixed attachments',
      viewport: { width: 820, height: 960 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsAttachments: 'files',
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }] },
    },
    'read-receipts-attachments-images': {
      about: 'Bot group 消息已读 on wide text+image, portrait, long image, stacked images, unavailable image placeholder, and edited image messages',
      viewport: { width: 820, height: 1080 },
      data: { ...base, sidebar: false, readReceipts: true, readReceiptsAttachments: 'images',
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }] },
    },
    'read-receipts-thread': {
      about: 'Bot group 消息已读 in the Thread panel: my replies end in a check inside the bubble, level with the last line',
      viewport: { width: 1100, height: 760 },
      data: { ...base, sidebar: false, readReceipts: true, threadPanel: true,
        members: [{ botId: 'g', actorId: 'g', name: 'Ada' }, { botId: 'h', actorId: 'h', name: 'Kai' }] },
    },
    'bubbles-wrapped': {
      about: 'Stacked reactions keep both toolbars level with their bubbles; server messages with empty mention ids still open unique member cards',
      viewport: { width: 800, height: 800 },
      data: { ...base, bubbles: true, wrappedReactions: true },
    },
    'bubbles-narrow': {
      about: 'Narrow and ultra-narrow group chat: zero rest-state toolbars, author-row right hover overlay, continued/self corner hover overlay with reaction collision avoidance',
      viewport: { width: 440, height: 820 },
      data: {
        name: 'Cindy反馈交流',
        sidebar: false,
        messages: 0,
        narrowBubbles: true,
        members: [
          { botId: 'a', name: 'Aster', actorKind: 'bot', isOwned: true },
          { botId: 'u-ming', name: 'mingzaily', actorKind: 'human', isOwned: false, external: true },
          { botId: 'u-jue', name: 'jue wang', actorKind: 'human', isOwned: false, external: true },
          { botId: 'u-zoe', name: 'ZoeS-0928', actorKind: 'human', isOwned: false, external: true },
        ],
      },
    },
    'bubbles-ultra-narrow': {
      about: 'Real minimum 216px chat pane (360px min window with 40% expanded sidebar): hover toolbars stay single-row, on top, and inside row/bubble bounds',
      viewport: { width: 360, height: 820 },
      data: {
        name: 'Cindy反馈交流',
        sidebar: false,
        paneWidth: 216,
        messages: 0,
        narrowBubbles: true,
        members: [
          { botId: 'a', name: 'Aster', actorKind: 'bot', isOwned: true },
          { botId: 'u-ming', name: 'mingzaily', actorKind: 'human', isOwned: false, external: true },
          { botId: 'u-jue', name: 'jue wang', actorKind: 'human', isOwned: false, external: true },
          { botId: 'u-zoe', name: 'ZoeS-0928', actorKind: 'human', isOwned: false, external: true },
        ],
      },
    },
  },
  async ready(page) {
    await page.locator('textarea, [data-testid="bot-group-timeline"]').first().waitFor();
  },
  async check(page, ui) {
    const definition = this.cases[ui.case];
    if (ui.case === 'topic-mode') {
      await page.getByText('Cindy 云主机已开放：让任务在云端继续跑').waitFor();
      await page.getByText('周五设计评审议题收集').waitFor();
      assert.equal(await page.getByTestId('bot-group-topic-card').count(), 2, 'both peer and self posts render as unified topic cards');
      const expandButton = page.getByTestId('bot-group-topic-expand');
      await expandButton.waitFor();
      await ui.capture('topic-mode-feed');
      await expandButton.click();
      await page.getByTestId('bot-group-topic-collapse').waitFor();
      await page.getByTestId('bot-group-topic-collapse').click();
      await expandButton.waitFor();
      const newTopicButton = page.getByTestId('bot-group-new-topic-button');
      await newTopicButton.waitFor();
      await newTopicButton.click();
      const titleInput = page.getByTestId('bot-group-topic-title-input');
      await titleInput.waitFor();
      const bodyInput = page.getByRole('textbox').last();
      await page.waitForFunction(el => el === document.activeElement, await bodyInput.elementHandle());
      await titleInput.click();
      const rockets = '🚀'.repeat(40);
      await titleInput.fill(rockets);
      await page.keyboard.insertText('新');
      assert.equal(await titleInput.inputValue(), rockets + '新');
      await page.keyboard.insertText('文'.repeat(40));
      assert.equal(await titleInput.inputValue(), rockets + '新' + '文'.repeat(39));
      await ui.capture('topic-title-limit');
      await titleInput.fill('新话题：弱网重试策略讨论');
      await bodyInput.fill('建议把话题重发超时调整为指数退避。');
      await page.getByTestId('bot-group-topic-composer-close').click();
      await newTopicButton.click();
      assert.equal(await titleInput.inputValue(), '新话题：弱网重试策略讨论');
      assert.equal(await bodyInput.inputValue(), '建议把话题重发超时调整为指数退避。');
      await ui.capture('topic-mode-composer');
      await page.getByRole('button', { name: await ui.t('bots.send'), exact: true }).click();
      await page.getByTestId('bot-group-timeline').getByText('新话题：弱网重试策略讨论').waitFor();
      await newTopicButton.waitFor();
      await page.getByTestId('bot-group-topic-reply-bar').first().click();
      await page.getByRole('complementary').getByText('已核对 Desktop 端打包与自动更新链路，全部通过。', { exact: true }).waitFor();
      assert.equal(await page.getByRole('checkbox', { name: await ui.t('bots.groupChat.server.thread.alsoSend') }).count(), 0, 'alsoSend is hidden in topic mode');
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.server.thread.postToMain') }).count(), 0, 'postToMain is hidden in topic mode');
      await ui.capture('topic-mode-thread');
      return;
    }
    if (ui.case === 'topic-mode-readonly') {
      await page.getByText('Cindy 云主机已开放：让任务在云端继续跑').waitFor();
      await page.getByText(await ui.t('bots.groupChat.composer.topicPostManagersOnly')).waitFor();
      assert.equal(await page.getByTestId('bot-group-new-topic-button').count(), 0, 'new topic button is hidden for non-managers');
      await ui.capture('topic-mode-readonly');
      return;
    }
    if (ui.case === 'topic-mode-v2') {
      await page.getByTestId('bot-group-chat-mode-divider').waitFor();
      await page.getByText('话题模式二期上线验收清单').waitFor();
      await page.getByTestId('bot-group-topic-locked-badge').waitFor();
      assert.equal(await page.getByTestId('bot-group-topic-card').count(), 2, 'only post-switch messages render as topic cards');
      const timeline = page.getByTestId('bot-group-timeline');
      const topic1Row = timeline.locator('[data-bot-group-message-id="t1"]');
      const topic2Row = timeline.locator('[data-bot-group-message-id="t2"]');
      const legacyRow = timeline.locator('[data-bot-group-message-id="legacy-1"]');
      await topic1Row.getByTestId('bot-group-topic-reply-bar').click();
      await page.getByText('已核对 Desktop 端慢速倒计时与右侧栏选中态联动。', { exact: true }).waitFor();
      assert.equal(await topic1Row.getByTestId('bot-group-topic-card').getAttribute('data-thread-active'), 'true');
      assert.equal(await topic2Row.getByTestId('bot-group-topic-card').getAttribute('data-thread-active'), null);
      await ui.capture('v2-active-topic');
      await topic2Row.getByTestId('bot-group-topic-reply-bar').click();
      await page.getByTestId('bot-group-thread-locked-notice').waitFor();
      assert.equal(await topic2Row.getByTestId('bot-group-topic-card').getAttribute('data-thread-active'), 'true');
      assert.equal(await topic1Row.getByTestId('bot-group-topic-card').getAttribute('data-thread-active'), null);
      await ui.capture('v2-locked-topic');
      await page.getByTestId('bot-group-thread-locked-notice').getByRole('button', { name: await ui.t('bots.groupChat.timeline.unlockTopic'), exact: true }).click();
      await page.getByTestId('bot-group-thread-locked-notice').waitFor({ state: 'detached' });
      assert.equal(await page.getByTestId('bot-group-topic-locked-badge').count(), 0);
      await legacyRow.locator('[data-thread-preview="legacy-1"]').click();
      await page.getByText('历史普通消息下的已有话题回复仍可完整打开。', { exact: true }).waitFor();
      assert.equal(await legacyRow.getAttribute('data-thread-active'), 'true');
      assert.equal(await topic2Row.getByTestId('bot-group-topic-card').getAttribute('data-thread-active'), null);
      await ui.capture('v2-legacy-active');
      await page.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
      assert.equal(await legacyRow.getAttribute('data-thread-active'), null);
      return;
    }
    if (ui.case === 'topic-mode-v2-slowmode') {
      await page.getByTestId('bot-group-slowmode-hint').waitFor();
      await page.getByTestId('bot-group-new-topic-button').click();
      await page.getByTestId('bot-group-topic-title-input').fill('限频测试话题');
      await page.getByRole('textbox').last().fill('发帖后应立即进入慢速冷却倒计时。');
      await page.getByRole('button', { name: await ui.t('bots.send'), exact: true }).click();
      await page.getByTestId('bot-group-timeline').getByText('限频测试话题').waitFor();
      await page.locator('[data-bot-group-message-id="t1"]').getByTestId('bot-group-topic-reply-bar').click();
      await page.getByText('已核对 Desktop 端慢速倒计时与右侧栏选中态联动。', { exact: true }).waitFor();
      const threadPanel = page.locator('aside');
      await threadPanel.getByTestId('bot-group-slowmode-hint').waitFor();
      await threadPanel.locator('textarea').fill('在话题内回复并触发 30 秒慢速冷却。');
      await threadPanel.getByRole('button', { name: await ui.t('bots.groupChat.server.sendReply'), exact: true }).click();
      await threadPanel.getByText('在话题内回复并触发 30 秒慢速冷却。', { exact: true }).waitFor();
      await ui.capture('v2-slowmode-cooldown');
      return;
    }
    if (ui.case === 'topic-preview') {
      const row = page.locator('[data-bot-group-id="fixture-group"]');
      const group = row.getByRole('button', { name: 'Cindy 讨论', exact: true });
      const taskLabel = await ui.t('bots.groupChat.task.label');
      assert.equal(await row.getByRole('button', { name: new RegExp(await ui.t('bots.groupChat.server.thread.viewThread')) }).count(), 0, 'thread preview is not a separate button');
      assert.equal(await row.locator('button').count(), 1, 'whole row is a single group button');
      const subtitle = row.getByText(`[${taskLabel}]`, { exact: false });
      const originalHeight = await row.evaluate(el => el.getBoundingClientRect().height);
      const fits = await subtitle.evaluate(el => {
        const container = el.parentElement.getBoundingClientRect();
        return el.getBoundingClientRect().right <= container.right;
      });
      assert.ok(fits, 'task line stays inside the row');
      await group.click();
      assert.equal(await page.locator('aside [data-share-message-id="40000000-0000-4000-8000-000000000002"]').count(), 0, 'clicking the group row stays in main chat');
      assert.equal(await row.evaluate(el => el.getBoundingClientRect().height), originalHeight, 'row geometry stays stable');
      await ui.capture('main-chat');
      return;
    }
    if (definition.data.planningForeign) {
      await page.getByTestId('bot-group-speaking').waitFor();
      const stop = page.getByRole('button', { name: await ui.t('bots.groupChat.composer.stop'), exact: true });
      await stop.waitFor();
      assert.equal(await stop.isEnabled(), true, 'My local planning stays cancellable with a foreign organizer');
      await ui.capture('planning');
      return;
    }
    if (ui.case === 'reaction-recents') {
      const label = await ui.t('bots.groupChat.server.addReaction');
      const open = async id => {
        const row = page.locator(`[data-bot-group-message-id="${id}"]`);
        await row.hover();
        await row.getByRole('button', { name: label, exact: true }).click();
      };
      await open('a1');
      await page.getByRole('dialog').getByRole('button', { name: '🎉', exact: true }).click();
      await open('b1');
      const buttons = page.getByRole('dialog').locator('button[aria-pressed]');
      await buttons.first().waitFor();
      assert.deepEqual(await buttons.evaluateAll(nodes => nodes.map(n => n.getAttribute('aria-label'))),
        ['🎉', '👍', '❤️', '😂', '👀', '🙏']);
      await ui.capture('recent-first');
      return;
    }
    if (ui.case === 'reaction-motion') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const row = page.locator('[data-bot-group-message-id="b1"]');
      const add = row.getByRole('button', { name: await ui.t('bots.groupChat.server.addReaction'), exact: true });
      await row.hover();
      await add.click();
      const gapToPrevious = () => row.evaluate(node => {
        const previous = node.closest('[data-testid="bot-group-timeline"]').querySelector('[data-bot-group-message-id="a1"]');
        return node.querySelector('[data-testid="bot-group-bubble"]').getBoundingClientRect().top - previous.getBoundingClientRect().bottom;
      });
      const originalGap = await gapToPrevious();
      const choice = page.getByRole('button', { name: '❤️', exact: true });
      const mac = ui.platform === 'darwin';
      const quickGlyph = choice.locator('.chat-reaction-glyph');
      assert.equal(await quickGlyph.locator('.chat-reaction-strip').count(), mac ? 0 : 1);
      if (mac) assert.match(await quickGlyph.evaluate(el => getComputedStyle(el).fontFamily), /^"Apple Color Emoji"/);
      await choice.click();
      const flight = row.locator('.chat-reaction-flight[data-from-picker]');
      const effect = await flight.evaluate(el => {
        const fixedGlyph = el.parentElement.previousElementSibling;
        return {
          animation: getComputedStyle(el.firstElementChild).animationName,
          fixedGlyph: getComputedStyle(fixedGlyph).visibility,
          distance: Math.hypot(...['--flight-x', '--flight-y'].map(v => parseFloat(getComputedStyle(el).getPropertyValue(v)))),
        };
      });
      assert.ok(effect.distance > 1, 'the flight starts away from the badge');
      if (mac) assert.deepEqual([effect.animation, effect.fixedGlyph], ['chat-reaction-bounce', 'hidden']);
      const anchor = row.locator('.chat-reaction-anchor');
      const rect = await anchor.boundingBox();
      assert.ok(rect?.width > 0 && rect.height > 0);
      const badge = row.getByRole('button', { name: /❤️/ });
      assert.equal(await badge.getAttribute('aria-pressed'), 'true');
      assert.equal(await gapToPrevious(), originalGap);
      const rowHeight = await row.evaluate(node => node.offsetHeight);
      await ui.capture('reaction-landing');
      await anchor.waitFor({ state: 'detached' });
      assert.equal(await row.evaluate(node => node.offsetHeight), rowHeight, 'playing the effect never resizes the row');
      assert.equal(await badge.getAttribute('aria-pressed'), 'true', 'failed write leaves the selected badge visible');
      await badge.click();
      assert.equal(await gapToPrevious(), originalGap);
      assert.equal(await anchor.count(), 0, 'undo is quiet');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await row.hover();
      await add.click();
      await page.getByRole('button', { name: '❤️', exact: true }).click();
      assert.equal(await badge.getAttribute('aria-pressed'), 'true');
      assert.equal(await anchor.count(), 0, 'reduced motion skips the flight and sprite');
      return;
    }
    if (ui.case === 'reaction-hover') {
      const key = name => `bots.groupChat.server.${name}`;
      const badge = id => page.locator(`[data-bot-group-message-id="${id}"] [data-message-reactions] > button`);
      const four = badge('hover-four');
      await four.hover();
      const tooltip = page.getByRole('tooltip').filter({ hasText: 'Elena Park' });
      await tooltip.getByText(await ui.t(key('reactionPeople'), { count: 4 }), { exact: true }).waitFor();
      assert.equal(await four.textContent(), '🎉4');
      assert.equal(await four.getAttribute('aria-expanded'), null);
      assert.equal(await four.isVisible(), true);
      assert.equal(await tooltip.evaluate(node => getComputedStyle(node).textAlign), 'center');
      await ui.capture('four-names');
      await page.keyboard.press('Escape');
      await tooltip.waitFor({ state: 'detached' });

      const many = badge('hover-many');
      await many.hover();
      const large = page.getByRole('region', { name: await ui.t(key('reactionPeople'), { count: 128 }), exact: true });
      const remainder = large.getByText(await ui.t(key('reactorsRemaining'), { count: 28 }), { exact: true });
      await remainder.waitFor();
      const list = large.locator('[tabindex="-1"]');
      assert.ok(await list.evaluate(node => node.scrollHeight > node.clientHeight));
      await ui.capture('first-page-and-remainder');
      await list.hover();
      await page.mouse.wheel(0, 90);
      await page.waitForFunction(() => document.querySelector('[role="region"] [tabindex="-1"]')?.scrollTop > 0);
      assert.equal(await remainder.isVisible(), true);
      await page.keyboard.press('Escape');
      await large.waitFor({ state: 'detached' });

      const stacked = badge('hover-stacked');
      await stacked.click();
      const dialog = page.getByRole('dialog', { name: await ui.t(key('reactionTotal'), { emoji: '🎉 👍', count: 15 }), exact: true });
      const childBadge = dialog.getByRole('button', { name: await ui.t(key('reactionCount'), { emoji: '🎉', count: 12 }), exact: true });
      const avatars = dialog.getByTestId('reaction-avatars');
      await avatars.getByText('E', { exact: true }).waitFor();
      assert.equal(await avatars.textContent(), 'EMT');
      await childBadge.hover();
      await tooltip.getByText(await ui.t(key('reactionPeople'), { count: 12 }), { exact: true }).waitFor();
      const names = await tooltip.textContent();
      assert.ok(names.includes('林小满'));
      assert.ok(!names.includes(await ui.t(key('reactorFormer'), { name: '林小满' })));
      assert.equal(await childBadge.getAttribute('aria-expanded'), null);
      assert.equal(await childBadge.isVisible(), true);
      assert.equal(await dialog.isVisible(), true);
      await ui.capture('expanded-with-names');
      await page.keyboard.press('Escape');
      await tooltip.waitFor({ state: 'detached' });
      assert.equal(await dialog.isVisible(), true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await stacked.isVisible(), true);
      return;
    }
    if (ui.case === 'reaction-colors') {
      const row = page.locator('[data-bot-group-message-id="a1"]');
      const corner = row.locator('[data-message-reactions]');
      await row.scrollIntoViewIfNeeded();
      await corner.getByTestId('reaction-avatars').getByText('Y', { exact: true }).waitFor();
      await ui.capture('corner-avatar');
      await row.hover();
      const trigger = row.getByRole('button', { name: await ui.t('bots.groupChat.server.addReaction'), exact: true });
      const toolbar = row.locator('[data-bot-group-message-actions]');
      const before = await row.boundingBox();
      await trigger.click();
      const picker = page.getByRole('dialog', { name: await ui.t('bots.groupChat.server.addReaction'), exact: true });
      await picker.waitFor();
      assert.equal(await toolbar.isVisible(), false, 'the selector replaces the action bar');
      assert.equal(await corner.isVisible(), false, 'the active corner yields to the selector');
      assert.deepEqual(await row.boundingBox(), before, 'opening the selector keeps the message in place');
      assert.ok(await picker.evaluate(el => el === document.activeElement), 'pointer entry focuses the palette');
      await ui.capture('reaction-picker');
      const inkAlpha = element => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d');
        context.fillStyle = getComputedStyle(element).color;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3];
      };
      const choice = picker.getByRole('button', { name: '👍', exact: true });
      const glyph = choice.locator('.chat-reaction-glyph');
      assert.equal(await glyph.evaluate(inkAlpha), 255, 'picker emoji must not inherit translucent text ink');
      assert.equal(await picker.locator('button[aria-pressed]').count(), 6, 'six quick reactions before expanding');
      const label = await ui.t('bots.groupChat.server.addReaction');
      const openOn = async target => {
        await target.hover();
        const add = target.getByRole('button', { name: label, exact: true });
        await add.click();
        await picker.waitFor();
        assert.equal(await target.locator('[data-bot-group-message-actions][data-open]').count(), 1);
        assert.equal(await page.getByRole('dialog').count(), 1);
      };
      const second = page.locator('[data-bot-group-message-id="b1"]');
      const third = page.locator('[data-bot-group-message-id="b2"]');
      await openOn(second);
      await openOn(third);
      await second.locator('[data-reaction-anchor]').click();
      await picker.waitFor({ state: 'hidden' });
      await openOn(row);
      const more = picker.getByRole('button', { name: await ui.t('bots.groupChat.server.moreReactions') });
      await more.click();
      const search = picker.locator('[data-epr-part="search-input"]');
      await search.waitFor();
      await picker.locator('[data-epr-part="category-tab"]').first().waitFor();
      assert.ok(await picker.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= window.innerHeight + 1;
      }), 'expanded picker fits the window');
      await ui.capture('reaction-picker-expanded');
      await search.fill(ui.locale.startsWith('zh') ? '奶茶' : 'bubble tea');
      const tea = picker.locator('[data-epr-part="emoji"]').filter({ hasText: '🧋' }).first();
      await tea.waitFor();
      assert.equal(await tea.evaluate(inkAlpha), 255);
      if (ui.platform === 'darwin') {
        const font = await tea.locator('.epr-emoji-native').evaluate(el => getComputedStyle(el).fontFamily);
        assert.match(font, /^"Apple Color Emoji"/);
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await tea.click();
      const flyingTea = corner.locator('.chat-reaction-flight[data-from-picker]');
      assert.equal(await flyingTea.evaluate(el => el.parentElement.previousElementSibling.textContent), '🧋',
        'a catalog choice lands on its own glyph in the multi-reaction badge');
      await flyingTea.waitFor({ state: 'detached' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await picker.waitFor({ state: 'hidden' });
      await second.hover();
      await page.waitForFunction(el => getComputedStyle(el).opacity === '0' && getComputedStyle(el).pointerEvents === 'none',
        await toolbar.elementHandle(), { timeout: 2000 });
      const latestGlyph = corner.locator('.chat-reaction-glyph').first();
      assert.equal(await latestGlyph.textContent(), '🧋', 'newest reaction leads the corner badge');
      if (ui.platform === 'darwin') assert.match(await latestGlyph.evaluate(el => getComputedStyle(el).fontFamily), /^"Apple Color Emoji"/);
      await openOn(row);
      await picker.getByRole('button', { name: '🎉', exact: true }).click();
      await picker.waitFor({ state: 'hidden' });
      await second.hover();
      await page.waitForFunction(el => getComputedStyle(el).opacity === '0', await toolbar.elementHandle(), { timeout: 2000 });
      const totalLabel = await ui.t('bots.groupChat.server.reactionTotal', { emoji: '🎉 🧋', count: 3 });
      await corner.getByRole('button', { name: totalLabel, exact: true }).click();
      const details = page.getByRole('dialog');
      const selected = details.getByRole('button', { name: /🧋/ });
      assert.equal(await toolbar.isVisible(), false, 'the reaction details also replace the action bar');
      assert.equal(await corner.isVisible(), false);
      assert.ok((await details.getByRole('button').first().getAttribute('aria-label')).startsWith('🎉'), 'newest reaction leads the expanded list');
      assert.equal(await selected.getAttribute('aria-pressed'), 'true');
      await selected.click();
      await details.waitFor({ state: 'hidden', timeout: 2000 });
      await corner.getByRole('button', { name: await ui.t('bots.groupChat.server.reactionTotal', { emoji: '🎉 👍', count: 2 }), exact: true }).waitFor();
      await row.hover();
      await trigger.focus();
      await page.keyboard.press('Enter');
      await choice.waitFor();
      assert.ok(await choice.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), 'keyboard entry highlights the first emoji');
      await choice.hover();
      assert.equal(await glyph.evaluate(inkAlpha), 255, 'hover and focus preserve emoji colors');
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      await page.waitForFunction(el => el === document.activeElement, await trigger.elementHandle(), { timeout: 2000 });
      await second.hover();
      assert.equal(await toolbar.evaluate(el => getComputedStyle(el).pointerEvents), 'auto', 'keyboard focus keeps its toolbar accessible');
      assert.equal(await corner.isVisible(), true);
      const badge = corner.locator('button .chat-reaction-glyph').first();
      assert.equal(await badge.evaluate(inkAlpha), 255, 'reaction badges preserve emoji colors');
      return;
    }

    if (ui.case.startsWith('assistant-device-wait')) {
      const card = page.getByTestId('bot-group-assistant-device');
      await card.waitFor();
      const continueButton = card.getByRole('button', { name: await ui.t('bots.groupChat.assistantDevice.continue'), exact: true });
      if (definition.data.noAssistantComputers) assert.equal(await continueButton.count(), 0);
      else await continueButton.waitFor();
      await card.getByRole('button', { name: await ui.t('bots.groupChat.assistantDevice.cancel'), exact: true }).waitFor();
      assert.equal(await page.getByTestId('bot-group-work').count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.composer.stop'), exact: true }).count(), 0);
      await ui.capture('device-card');
      return;
    }

    if (ui.case === 'public-cindy') {
      await page.getByTestId('bot-group-work').waitFor();
      assert.equal(await page.getByTestId('bot-group-work').count(), 1);
      assert.ok((await page.getByTestId('bot-group-work').innerText()).includes('Cindy'));
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.progress.viewProcess'), exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.composer.stop'), exact: true }).count(), 0);
      await ui.capture('public-work');
      return;
    }

    if (definition.data.planRead) {
      const missing = page.getByText(await ui.t('bots.groupChat.plan.missing'), { exact: true });
      const organizer = page.getByText(await ui.t('bots.groupChat.organizer'), { exact: true });
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-plan-hold')));
      await ui.emit('botGroupChanged', { groupId: 'fixture-group', change: 'messages', historyRevision: 'fixture-live', messages: [
        { id: 'p1-card', sequence: 2, kind: 'plan', planId: 'p1', authorKind: 'user', authorBotId: null,
          authorName: 'You', content: '', mentions: { all: false, botIds: [] }, noticeCode: null, files: [], attachments: [], createdAt: 1700000000000 },
        { id: 'ordinary-delta', sequence: 10, kind: 'message', planId: null, authorKind: 'bot', authorBotId: 'a',
          authorName: 'Aster', content: '普通消息无需等待安排详情。', mentions: { all: false, botIds: [] }, noticeCode: null, files: [], attachments: [], createdAt: 1700000000000 },
      ] });
      await page.getByText('普通消息无需等待安排详情。', { exact: true }).waitFor();
      await ui.capture('details-pending');
      assert.equal(await missing.count(), 0);
      assert.equal(await organizer.count(), 0);
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-plan-ready')));
      if (definition.data.planRead === 'missing') {
        await missing.waitFor();
        assert.equal(await organizer.count(), 0);
        assert.equal(await missing.locator('xpath=ancestor::article').count(), 0);
      } else if (definition.data.planRead === 'talk') {
        const card = page.getByTestId('bot-group-arrangement');
        await card.waitFor();
        assert.equal(await organizer.count(), 0);
        assert.equal(await card.locator('xpath=ancestor::article').count(), 0);
      } else {
        await organizer.waitFor();
        assert.match(await organizer.locator('..').innerText(), /Nova/);
      }
      if (definition.data.planRead !== 'missing') assert.equal(await missing.count(), 0);
      await ui.capture('details-settled');
      return;
    }
    if (definition.data.processRecord) {
      const journal = page.locator('[data-teammate-process]');
      await page.getByText('任务与 PR 的进展已整理，以下是需要跟进的事项。').waitFor();
      if (definition.data.processOtherOwner) { assert.equal(await journal.count(), 0); return; }
      await journal.waitFor();
      const assertReplyOwnership = async () => {
        const row = page.locator('[data-bot-group-message-id="process-answer"]');
        const portrait = row.locator('article > div').first();
        const reply = row.getByTestId('bot-group-bubble');
        const author = row.locator('article > div').nth(1).locator(':scope > span').first();
        const [recordBox, portraitBox, authorBox, replyBox] = await Promise.all([journal.boundingBox(), teammateAvatarBox(portrait), author.boundingBox(), reply.boundingBox()]);
        assert.ok(portraitBox.y <= recordBox.y + 0.5, 'The shared avatar precedes the process, never below it');
        assert.ok(authorBox.y + authorBox.height <= recordBox.y + 0.5, 'The author header precedes the process');
        assert.ok(recordBox.y + recordBox.height <= replyBox.y + 0.5, 'The process precedes the reply body');
        assert.ok(Math.abs(recordBox.x - replyBox.x) <= 0.5, 'The group record and reply share the same content column');
        assert.equal(await row.locator('article [data-teammate-process]').count(), 1, 'Process and reply belong to the same message article');
        assert.equal(await portrait.locator(':scope > *').count(), 1, 'Only the shared message identity owns an avatar');
        assert.equal(await row.locator('article').count(), 1, 'The record stays owned by one reply row');
      };
      await assertReplyOwnership();
      const heading = journal.locator(':scope > button');
      assert.equal(await heading.getAttribute('aria-expanded'), 'false');
      await heading.click();
      if (definition.data.processEmpty || definition.data.processUnavailable) {
        await journal.getByText(await ui.t(definition.data.processEmpty ? 'chat.teammateProcess.empty' : 'chat.teammateProcess.unavailable')).waitFor();
        assert.equal(await journal.getByRole('button', { name: await ui.t('chat.errorBanner.retry'), exact: true }).count(), definition.data.processUnavailable ? 1 : 0);
        await ui.capture('process-expanded');
        await heading.click();
        assert.equal(await heading.getAttribute('aria-expanded'), 'false');
        await ui.capture('process-collapsed');
        return;
      } else if (definition.data.processVariant === 'late') {
        await journal.getByText(await ui.t('chat.teammateProcess.thought'), { exact: true }).waitFor();
        assert.equal(await journal.getByText('Hidden reasoning').count(), 0);
        await ui.capture('late-work-expanded');
        await heading.click();
        await heading.click();
        await journal.getByText(await ui.t('chat.teammateProcess.thought'), { exact: true }).waitFor();
        await ui.capture('late-work-reopened');
        return;
      }
      await journal.getByText('我先核对任务的最近进展，再看未完成 PR 的阻塞点。').waitFor();
      await assertReplyOwnership();
      await ui.capture('history-expanded');
      const endError = await journal.evaluate(root => {
        const rail = root.querySelector('[data-process-guide]').getBoundingClientRect();
        const body = root.querySelector('[data-process-guide] + div').getBoundingClientRect();
        return Math.abs(rail.bottom - body.bottom);
      });
      assert.ok(endError <= 0.5, `Group guide footer alignment error: ${endError}`);
      await heading.click();
      await assertReplyOwnership();
      await ui.capture('history-collapsed');
      return;
    }
    if (ui.case === 'share-pending') {
      await page.locator('[data-bot-group-message-id="a1"] [data-thread-preview]').click();
      const source = page.locator('aside [data-bot-group-message-id="r1"]');
      await source.hover();
      await source.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('bots.groupChat.server.thread.postToMain'), exact: true }).click();
      const pending = page.locator('[data-testid="bot-group-timeline"] [data-bot-group-message-id="pending:share:r1"]');
      await pending.waitFor({ timeout: 1500 });
      assert.equal(await pending.locator('article').getAttribute('aria-busy'), 'true');
      await pending.scrollIntoViewIfNeeded();
      await ui.capture('share-pending');
      return;
    }
    if (ui.case === 'composer-lists' || ui.case === 'reply-composer-lists') {
      const input = page.locator('[data-bot-group-composer]').getByRole('textbox');
      const copyPlainText = () => input.evaluate(async element => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const data = new DataTransfer();
        element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
        return data.getData('text/plain');
      });
      const pastePlainText = text => input.evaluate((element, value) => {
        const data = new DataTransfer();
        data.setData('text/plain', value);
        element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      }, text);
      for (const [marker, nextMarker, tag, style, lines] of [
        ['7. ', '8. ', 'ol', 'decimal', ['第一项', '第二项']],
        ['- ', '- ', 'ul', 'disc', ['无序第一项', '无序第二项']],
      ]) {
        await input.pressSequentially(marker);
        const items = input.locator(`${tag} > li`);
        await items.first().waitFor();
        assert.equal(await input.evaluate(element => element === document.activeElement), true);
        await page.keyboard.insertText(lines[0]);
        await input.press('Shift+Enter');
        await page.keyboard.insertText(lines[1]);
        assert.deepEqual(await items.allTextContents(), lines);
        assert.equal(await items.first().evaluate(item => getComputedStyle(item).listStyleType), style);
        if (tag === 'ol') {
          await input.press('Shift+ArrowLeft');
          assert.equal(await copyPlainText(), lines[1].slice(-1));
        }
        await items.last().locator('p').evaluate(element => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        });
        const itemText = await copyPlainText();
        assert.equal(itemText, `${nextMarker}${lines[1]}`);
        await pastePlainText(itemText);
        assert.deepEqual(await items.allTextContents(), lines);
        await pastePlainText('\n\n续行');
        await input.press('ControlOrMeta+A');
        const copied = await copyPlainText();
        const indent = ' '.repeat(nextMarker.length);
        const listText = `${marker}${lines[0]}\n${nextMarker}${lines[1]}\n${indent}\n${indent}续行`;
        const previousList = tag === 'ul' ? '7. 第一项\n8. 第二项\n   \n   续行\n' : '';
        assert.equal(copied, previousList + listText);
        await pastePlainText(copied);
        assert.deepEqual(await items.allTextContents(), [lines[0], `${lines[1]}续行`]);
        assert.equal(await items.last().locator('br').count(), 2);
        if (tag === 'ol') assert.equal(await input.locator('ol').getAttribute('start'), '7');
        await input.press('Shift+Enter');
        await input.press('Shift+Enter');
        assert.equal(await items.count(), 2);
      }
      await ui.capture('ordered-and-bulleted');
      return;
    }
    if (ui.case === 'human-line-breaks') {
      const input = page.locator('textarea');
      await input.fill('一、甲\n二、乙\n\n三、丙\n\n\n**四、丁**');
      await input.press('Enter');
      const outbox = page.getByTestId('bot-group-outbox');
      await outbox.waitFor();
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('fixture-send-receipt', { detail: 'ok' })));
      await outbox.waitFor({ state: 'detached' });
      const final = page.locator('[data-bot-group-message-id]').filter({ hasText: '四、丁' });
      const paragraphs = final.locator('p');
      assert.equal(await paragraphs.first().innerText(), '一、甲\n二、乙');
      const gaps = await paragraphs.evaluateAll(ps => ps.slice(1).map((p, i) =>
        Math.round(p.getBoundingClientRect().top - ps[i].getBoundingClientRect().bottom)));
      assert.ok(gaps[0] > 0 && gaps[1] >= 2 * gaps[0] - 1, String(gaps));
      await ui.capture('sent');
      return;
    }
    if (ui.case === 'topic-send-status') {
      const title = '新版本回访安排';
      const content = '周五下午三点讨论试用反馈。';
      const timeline = page.getByTestId('bot-group-timeline');
      const row = timeline.locator('[data-bot-group-message-id]').filter({ hasText: content });
      const outbox = timeline.getByTestId('bot-group-outbox');
      const receipt = result => page.evaluate(detail => window.dispatchEvent(new CustomEvent('fixture-send-receipt', { detail })), result);
      const checkTitle = async state => {
        await row.waitFor();
        await ui.capture(state, { locator: row });
        assert.deepEqual(await row.getByTestId('bot-group-topic-title').allTextContents(), [title], state);
      };
      await page.getByTestId('bot-group-new-topic-button').click();
      const titleInput = page.getByTestId('bot-group-topic-title-input');
      const body = page.getByRole('textbox', { name: await ui.t('bots.groupChat.composer.label'), exact: true });
      await page.waitForFunction(el => el === document.activeElement, await body.elementHandle());
      await titleInput.fill(title);
      await body.fill(content);
      assert.equal(await titleInput.inputValue(), title);
      await page.getByRole('button', { name: await ui.t('bots.send'), exact: true }).click();
      await outbox.waitFor();
      await checkTitle('pending-topic');
      await page.getByTestId('bot-group-new-topic-button').click();
      await titleInput.fill('下一条草稿');
      await receipt('failed');
      await outbox.getByRole('alert').waitFor();
      await checkTitle('failed-topic');
      await outbox.getByRole('button', { name: await ui.t('bots.retry'), exact: true }).click();
      await outbox.getByRole('alert').waitFor({ state: 'detached' });
      await checkTitle('retry-topic');
      await receipt('ok');
      await outbox.waitFor({ state: 'detached' });
      await checkTitle('sent-topic');
      assert.equal(await titleInput.inputValue(), '下一条草稿');
      return;
    }
    if (ui.case === 'send-status') {
      const input = page.locator('textarea');
      const outbox = page.getByTestId('bot-group-outbox');
      const content = 'A message awaiting its receipt';
      const row = page.locator('[data-bot-group-message-id]').filter({ hasText: content });
      const geometry = () => row.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const scroller = document.querySelector('[data-testid="bot-group-timeline"]');
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scrollTop: scroller.scrollTop };
      });
      const receipt = (result) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent('fixture-send-receipt', { detail })), result);
      await input.fill(content);
      await input.press('Enter');
      await outbox.waitFor();
      const pending = await geometry();
      await ui.capture('pending');
      await outbox.getByRole('status').waitFor({ state: 'attached' });
      const slow = await geometry();
      await ui.capture('slow');
      await receipt('ok');
      await outbox.waitFor({ state: 'detached' });
      const sent = await geometry();
      await ui.capture('sent');
      console.log('SEND_STATUS_GEOMETRY', JSON.stringify({ pending, slow, sent }));
      assert.deepEqual(slow, pending, 'slow-send feedback must not move the row or scroll position');
      assert.deepEqual(sent, pending, 'receipt must not move the row or scroll position');
      assert.equal(await row.count(), 1, 'receipt preserves one message');

      await input.fill('Failure remains actionable');
      await input.press('Enter');
      await outbox.waitFor();
      await input.fill('Keep this new draft');
      await receipt('failed');
      await outbox.getByRole('alert').waitFor();
      await ui.capture('failed');
      assert.equal(await outbox.getByRole('button', { name: await ui.t('bots.groupChat.outbox.edit'), exact: true }).isEnabled(), true);
      await outbox.getByRole('button', { name: await ui.t('bots.retry'), exact: true }).click();
      await outbox.getByRole('alert').waitFor({ state: 'detached' });
      await receipt('ok');
      await outbox.waitFor({ state: 'detached' });
      assert.equal(await input.inputValue(), 'Keep this new draft');
      return;
    }
    if (ui.case === 'effort-recovery') {
      const trigger = page.getByTestId('bot-group-inline-failure');
      await page.getByTestId('bot-group-topic-card').waitFor();
      await trigger.click();
      const details = page.getByTestId('bot-group-inline-failure-popover');
      await details.waitFor();
      await ui.capture('effort-recovery');
      const [summary, recovery] = (await ui.t('bots.groupChat.notice.effortRecovery.buddy')).replace('{{name}}', 'Nova').split('\n');
      assert.equal(await trigger.innerText(), summary);
      assert.ok((await details.innerText()).includes(recovery));
      return;
    }
    if (ui.case === 'model-recovery') {
      const recovery = target => ui.t(`bots.groupChat.notice.modelUnavailableRecovery.${target}`);
      const timeline = page.getByTestId('bot-group-timeline');
      await timeline.getByText(await recovery('unknown'), { exact: false }).waitFor();
      await page.getByTestId('bot-group-inline-failure').click();
      const details = page.getByTestId('bot-group-inline-failure-popover');
      await details.waitFor();
      for (const [index, target] of ['assistant', 'buddy'].entries()) {
        assert.ok((await details.locator('p').nth(index).innerText()).includes(await recovery(target)));
      }
      await ui.capture('model-recovery');
      return;
    }
    if (ui.case === 'remote-limits') {
      const timeline = page.getByTestId('bot-group-timeline');
      for (const [i, code] of ['REMOTE_DEVICE_LIMIT', 'REMOTE_TOTAL_LIMIT'].entries()) {
        const expected = (await ui.t(`bots.groupChat.notice.runtimeFailure.${code}`)).replace('{{name}}', members[i].name);
        assert.ok((await timeline.innerText()).includes(expected));
      }
      return;
    }
    if (definition.data.workState) {
      const state = definition.data.workState;
      await ui.emit('sessionActivity', [{ sessionId: 'fixture-work', phase: definition.data.workNoStart ? 'needs-interaction' : 'running',
        workingPhase: ['thinking', 'reading-file', 'testing'].includes(state) ? state : 'processing',
        compactDetail: state === 'testing' ? '检查私聊与群聊的回归结果' : state === 'reading-file' ? '核对群聊状态与任务入口' : '',
        startedAtMs: definition.data.workNoStart ? null : Date.now() - 83_000, lastActivityAtMs: Date.now(), attention: false,
        gracefulStopState: state === 'stopping' ? 'requested' : 'none', source: 'live' }]);
      await page.getByTestId('bot-group-progress').first().waitFor();
      const rows = page.getByTestId('bot-group-work');
      assert.equal(await rows.count(), definition.data.workParallel ? 2 : 1, 'Each execution has a work row');
      for (const row of await rows.all()) await teammateAvatarBox(row.locator(':scope > div:first-child'));
      if (definition.data.workQueuedStep) {
        const header = await page.getByTestId('bot-group-content-header').innerText();
        assert.ok(header.includes(await ui.t('bots.groupChat.header.speaking', { name: 'Nova' })));
        assert.equal(await page.getByTestId('bot-group-running').count(), 0);
        const progress = await page.getByTestId('bot-group-progress').allTextContents();
        assert.equal(progress.length, 2);
        assert.ok(progress[0].includes(await ui.t('bots.groupChat.progress.queued')));
      } else if (state === 'queued') {
        const header = await page.getByTestId('bot-group-content-header').innerText();
        const progress = await page.getByTestId('bot-group-progress').innerText();
        assert.ok(header.includes(await ui.t('bots.groupChat.header.queued', { name: 'Aster' })));
        assert.equal(await page.getByTestId('bot-group-running').count(), 0);
        assert.ok(progress.includes(await ui.t('bots.groupChat.progress.queued')));
        const elapsedLabel = (await ui.t('chat.teammateProcess.elapsed', { duration: '__TIME__' })).replace('__TIME__', '').trim();
        assert.ok(!progress.includes(elapsedLabel));
        assert.equal(await page.getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true }).isEnabled(), true);
      }
      if (definition.data.workNoStart) {
        const strip = page.getByTestId('bot-group-progress');
        const elapsed = (await ui.t('chat.teammateProcess.elapsed', { duration: '__TIME__' })).replace('__TIME__', '').trim();
        assert.ok(!(await strip.innerText()).includes(elapsed), 'unknown start time must not display elapsed time');
        const timeline = page.getByTestId('bot-group-timeline');
        await timeline.getByRole('button', { name: await ui.t('bots.groupChat.progress.viewProcess'), exact: true }).last().waitFor();
      }
      if (ui.case === 'work-chronology') {
        assert.equal(await rows.nth(1).getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true }).count(), 0);
        const order = await page.getByTestId('bot-group-timeline').evaluate(el => [...el.querySelectorAll('[data-testid="bot-group-work"], [data-bot-group-message-id]')].map(row => row.getAttribute('data-bot-group-message-id') ?? 'work'));
        assert.ok(order.indexOf('work') < order.lastIndexOf('m2'), 'earlier live work precedes later messages');
      }
      if (ui.case === 'work-parallel-stopping') {
        const stop = page.getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true });
        assert.equal(await stop.count(), 1);
        assert.equal(await stop.isEnabled(), true, 'another running execution must remain stoppable');
      }
      await ui.capture('work');
      return;
    }
    if (ui.case === 'body-answer') {
      const timeline = page.getByTestId('bot-group-timeline');
      assert.ok((await timeline.innerText()).includes('保留 <name>、*literal* 和 & 符号'));
      assert.ok((await timeline.innerText()).includes('以上是本轮结论。'));
      assert.equal(await timeline.getByText('重点', { exact: true }).count(), 1);
      assert.ok(!(await timeline.innerText()).includes('"op":"create"'));
      const text = await timeline.innerText();
      assert.ok(text.includes('图片说明保留') && text.includes('图片标题保留'));
      assert.equal(await timeline.getByText(await ui.t('richAnswer.invalidImageReference'), { exact: true }).count(), 1, 'invalid managed image references have an explicit recovery state');
      assert.equal(await timeline.locator('a[href^="cindy-media:"], a[href^="/private/"], img[src^="/private/"]').count(), 0, 'unavailable references must not become privileged links or file requests');
      const picture = timeline.locator('img[alt="public-image"]');
      await picture.waitFor();
      assert.equal(await picture.evaluate(img => img.complete && img.naturalWidth > 0), true);
      for (const kind of ['video', 'audio']) {
        const media = timeline.locator(kind);
        assert.equal(await media.count(), 1, `${kind} keeps a native media control`);
        assert.ok((await media.getAttribute('src'))?.startsWith(`${origin}/assets/`));
      }
      return;
    }
    if (ui.case === 'read-receipts') {
      const marks = page.getByTestId('read-receipt');
      assert.equal(await marks.count(), 11, 'every sent message of mine has a check, no one else\'s');
      assert.deepEqual(await marks.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-read'))),
        ['true', 'false', 'true', 'true', 'false', 'true', 'true', 'false', 'true', 'false', 'true']);
      const geometry = await page.evaluate(() => [...document.querySelectorAll('[data-bot-group-message-id]')].flatMap(row => {
        const mark = row.querySelector('[data-testid=read-receipt]');
        const bubble = row.querySelector('[data-testid=bot-group-self-bubble]');
        if (!mark || !bubble) return [];
        const m = mark.getBoundingClientRect(), b = bubble.getBoundingClientRect();
        const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT);
        let last = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent.trim() && !node.parentElement.closest('[data-read-tail], button, time')) last = node;
        }
        let covers = false;
        if (last) {
          const range = document.createRange(); range.selectNodeContents(last);
          covers = [...range.getClientRects()].some(r => r.right > m.left + 1 && r.left < m.right - 1 && r.bottom > m.top + 1 && r.top < m.bottom - 1);
        }
        const mediaNodes = [...bubble.querySelectorAll('[data-testid=bot-group-message-attachments] img, [data-testid=bot-group-message-attachments] [role=status], [data-testid=bot-group-message-attachments] button')];
        if (mediaNodes.some(node => {
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.right > m.left + 1 && r.left < m.right - 1 && r.bottom > m.top + 1 && r.top < m.bottom - 1;
        })) covers = true;
        return [{ id: row.getAttribute('data-bot-group-message-id'), button: mark.tagName === 'BUTTON', size: Math.round(m.width), inside: m.right <= b.right && m.bottom <= b.bottom + 1 && m.left >= b.left, covers, height: Math.round(b.height) }];
      }));
      assert.ok(geometry.length >= 9 && geometry.every(item => item.button && item.size >= 24 && item.inside && !item.covers), `checks sit in the bubble corner: ${JSON.stringify(geometry)}`);
      const fileRow = await page.evaluate(() => {
        const bubble = document.querySelector('[data-bot-group-message-id="rr-file"] [data-testid=bot-group-self-bubble]');
        const attachments = bubble.querySelector('[data-testid=bot-group-message-attachments]');
        const style = getComputedStyle(bubble);
        const bottomChrome = parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth);
        return Math.round(bubble.getBoundingClientRect().bottom - attachments.getBoundingClientRect().bottom - bottomChrome);
      });
      assert.ok(fileRow <= 1, `file-only bubble stays single-row without an extra blank line: ${fileRow}`);
      const oneLine = await page.evaluate(() => {
        const bubble = document.querySelector('[data-bot-group-message-id="rr-short-read"] [data-testid=bot-group-self-bubble]');
        const text = bubble.querySelector('p');
        const style = getComputedStyle(bubble), line = parseFloat(getComputedStyle(text).lineHeight);
        const chrome = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((sum, key) => sum + parseFloat(style[key]), 0);
        return { text: Math.round(text.getBoundingClientRect().height), line: Math.round(line), bubble: Math.round(bubble.getBoundingClientRect().height), chrome: Math.round(chrome) };
      });
      assert.ok(oneLine.text <= oneLine.line + 1 && oneLine.bubble <= oneLine.text + oneLine.chrome + 1, `a one-line bubble stays one line: ${JSON.stringify(oneLine)}`);
      await ui.capture('checks');
      const short = page.locator('[data-bot-group-message-id="rr-short-read"]');
      await short.hover();
      await short.locator('[data-bot-group-message-actions]').waitFor({ state: 'visible' });
      const apart = await short.evaluate(row => {
        const bar = row.querySelector('[data-bot-group-message-actions]').getBoundingClientRect();
        const mark = row.querySelector('[data-testid=read-receipt]').getBoundingClientRect();
        return bar.right <= mark.left || bar.bottom <= mark.top || bar.left >= mark.right || bar.top >= mark.bottom;
      });
      assert.ok(apart, 'the toolbar and the check\'s click area do not overlap');
      await ui.capture('hover-short');
      await page.mouse.move(0, 0);
      await short.getByTestId('read-receipt').focus();
      await ui.capture('focus');
      const many = page.locator('[data-bot-group-message-id="rr-many"]');
      await many.getByTestId('read-receipt').click();
      const popover = page.getByRole('dialog');
      await popover.getByText('Ada', { exact: true }).waitFor();
      assert.equal(await popover.getByRole('listitem').count(), 4, 'the four who have read, and no one who has not');
      await ui.capture('read-list');
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      assert.ok(await many.getByTestId('read-receipt').evaluate(node => node === document.activeElement), 'focus returns to the check');
      await page.mouse.move(0, 0);
      await page.locator('[data-bot-group-message-id="rr-list"]').getByTestId('read-receipt').click();
      const big = page.getByRole('dialog');
      await big.getByText('37/180').waitFor();
      assert.equal(await big.getByRole('listitem').count(), 0, 'no names in a group the server does not list');
      await ui.capture('read-count-only');
      await page.keyboard.press('Escape');
      await big.waitFor({ state: 'detached' });
      await page.mouse.move(0, 0);
      await page.locator('[data-bot-group-message-id="rr-short-sent"]').getByTestId('read-receipt').click();
      await page.getByRole('dialog').getByText(await ui.t('bots.groupChat.server.readersNone'), { exact: true }).waitFor();
      await ui.capture('no-readers');
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await many.hover();
      await many.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true }).click();
      await page.getByRole('menuitem', { name: await ui.t('chat.shareImage.entry'), exact: true }).click();
      await page.mouse.move(0, 0);
      await ui.capture('share-mode');
      const copyImage = page.getByRole('button', { name: await ui.t('chat.shareImage.copy'), exact: true });
      assert.equal(await copyImage.evaluate(button => innerHeight - button.getBoundingClientRect().bottom), 20,
        'group share actions keep the same bottom inset as the session composer');
      const shared = await page.evaluate(() => [...document.querySelectorAll('[data-testid=read-receipt]')].map(node => [node.tagName, node.hasAttribute('data-share-exclude')]));
      assert.ok(shared.length === 11 && shared.every(([tag, excluded]) => tag === 'SPAN' && excluded), `checks are not clickable while sharing: ${JSON.stringify(shared)}`);
      return;
    }
    if (ui.case === 'read-receipts-large-group') {
      await page.locator('[data-bot-group-message-id="rrl-mixed"]').getByTestId('read-receipt').click();
      const mixed = page.getByRole('dialog');
      await mixed.getByText('37/180').waitFor();
      await mixed.getByText(await ui.t('bots.groupChat.server.readersRelevantNote'), { exact: true }).waitFor();
      await mixed.getByText(await ui.t('bots.groupChat.server.readersHeading'), { exact: true }).waitFor();
      await mixed.getByText(await ui.t('bots.groupChat.server.readersUnreadHeading'), { exact: true }).waitFor();
      assert.equal(await mixed.getByRole('listitem').count(), 4, 'shows both relevant read and unread members');
      await ui.capture('relevant-mixed');
      await page.keyboard.press('Escape');
      await mixed.waitFor({ state: 'detached' });

      await page.locator('[data-bot-group-message-id="rrl-all-unread"]').getByTestId('read-receipt').click();
      const unreadOnly = page.getByRole('dialog');
      await unreadOnly.getByText('12/180').waitFor();
      await unreadOnly.getByText(await ui.t('bots.groupChat.server.readersUnreadHeading'), { exact: true }).waitFor();
      assert.equal(await unreadOnly.getByRole('heading').count(), 1, 'omits empty read section');
      assert.equal(await unreadOnly.getByRole('listitem').count(), 2, 'lists the two unread key members');
      await ui.capture('relevant-all-unread');
      await page.keyboard.press('Escape');
      await unreadOnly.waitFor({ state: 'detached' });

      await page.locator('[data-bot-group-message-id="rrl-all-read"]').getByTestId('read-receipt').click();
      const readOnly = page.getByRole('dialog');
      await readOnly.getByText('84/180').waitFor();
      await readOnly.getByText(await ui.t('bots.groupChat.server.readersHeading'), { exact: true }).waitFor();
      assert.equal(await readOnly.getByRole('heading').count(), 1, 'omits empty unread section');
      assert.equal(await readOnly.getByRole('listitem').count(), 2, 'lists the two read key members');
      await ui.capture('relevant-all-read');
      await page.keyboard.press('Escape');
      await readOnly.waitFor({ state: 'detached' });

      await page.locator('[data-bot-group-message-id="rrl-legacy"]').getByTestId('read-receipt').click();
      const legacy = page.getByRole('dialog');
      await legacy.getByText('37/180').waitFor();
      await legacy.getByText(await ui.t('bots.groupChat.server.readersTooLarge'), { exact: true }).waitFor();
      assert.equal(await legacy.getByRole('listitem').count(), 0, 'legacy server without relevant keeps count-only fallback');
      await ui.capture('legacy-fallback');
      await page.keyboard.press('Escape');
      await legacy.waitFor({ state: 'detached' });
      return;
    }
    if (ui.case === 'read-receipts-large-group-thread') {
      await page.locator('[data-thread-preview="rrl-mixed"]').click();
      const panel = page.locator('aside');
      await panel.locator('[data-bot-group-message-id="rrl-t-self"]').waitFor();
      await page.mouse.move(0, 0);

      await panel.locator('[data-bot-group-message-id="rrl-mixed"]').getByTestId('read-receipt').click();
      const rootDialog = page.getByRole('dialog');
      await rootDialog.getByText('37/180').waitFor();
      await rootDialog.getByText(await ui.t('bots.groupChat.server.readersRelevantNote'), { exact: true }).waitFor();
      await rootDialog.getByText(await ui.t('bots.groupChat.server.readersHeading'), { exact: true }).waitFor();
      await rootDialog.getByText(await ui.t('bots.groupChat.server.readersUnreadHeading'), { exact: true }).waitFor();
      assert.equal(await rootDialog.getByRole('listitem').count(), 4, 'thread root shows relevant read and unread members');
      const rootBox = await rootDialog.boundingBox();
      assert.ok(rootBox && rootBox.x >= 8 && rootBox.x + rootBox.width <= 1080 - 8, `thread root popover stays within viewport: ${JSON.stringify(rootBox)}`);
      await ui.capture('thread-root-relevant');
      await page.keyboard.press('Escape');
      await rootDialog.waitFor({ state: 'detached' });

      await panel.locator('[data-bot-group-message-id="rrl-t-self"]').getByTestId('read-receipt').click();
      const replyDialog = page.getByRole('dialog');
      await replyDialog.getByText('19/180').waitFor();
      await replyDialog.getByText(await ui.t('bots.groupChat.server.readersRelevantNote'), { exact: true }).waitFor();
      await replyDialog.getByText(await ui.t('bots.groupChat.server.readersHeading'), { exact: true }).waitFor();
      await replyDialog.getByText(await ui.t('bots.groupChat.server.readersUnreadHeading'), { exact: true }).waitFor();
      assert.equal(await replyDialog.getByRole('listitem').count(), 4, 'thread reply shows relevant read and unread members');
      const replyBox = await replyDialog.boundingBox();
      assert.ok(replyBox && replyBox.x >= 8 && replyBox.x + replyBox.width <= 1080 - 8, `thread reply popover stays within viewport: ${JSON.stringify(replyBox)}`);
      await ui.capture('thread-reply-relevant');
      await page.keyboard.press('Escape');
      await replyDialog.waitFor({ state: 'detached' });
      return;
    }
    if (ui.case === 'read-receipts-mask-corner-row') {
      const row = page.locator('[data-bot-group-message-id="mk-corner-row"]');
      await row.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await row.hover({ position: { x: 5, y: 5 } });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-bot-group-message-id="mk-corner-row"] [data-bot-group-message-actions]');
        return el && Number(getComputedStyle(el).opacity) > 0.9;
      });
      const geo = await row.evaluate(r => {
        const layoutEl = r.querySelector('.chat-bubble-layout');
        const layout = layoutEl.getBoundingClientRect();
        const bubble = r.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
        const barEl = r.querySelector('[data-bot-group-message-actions]');
        const bar = barEl.getBoundingClientRect();
        const mark = r.querySelector('[data-testid="read-receipt"]').getBoundingClientRect();
        const hit = document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2);
        return {
          mode: layoutEl.dataset.narrowToolbar ?? 'none',
          layoutWidth: Math.round(layout.width),
          barWidth: Math.round(bar.width),
          barHeight: Math.round(bar.height),
          insideLayoutX: bar.left >= layout.left - 1 && bar.right <= layout.right + 1,
          insideRowY: bar.top >= bubble.top - 1 && bar.bottom <= bubble.bottom + 1,
          onTop: Boolean(hit && barEl.contains(hit)),
          barRightRelBubble: Math.round(bar.right - bubble.right),
          overlapReceipt: !(bar.right <= mark.left || bar.left >= mark.right || bar.bottom <= mark.top || bar.top >= mark.bottom),
        };
      });
      assert.equal(geo.mode, 'corner-row', `masked message at narrow width uses corner-row placement: ${JSON.stringify(geo)}`);
      assert.ok(geo.barHeight <= 36, `corner-row toolbar stays single-row: ${JSON.stringify(geo)}`);
      assert.ok(geo.insideLayoutX && geo.insideRowY, `corner-row toolbar stays inside the row: ${JSON.stringify(geo)}`);
      assert.ok(geo.onTop, `corner-row toolbar paints on top: ${JSON.stringify(geo)}`);
      assert.ok(geo.barRightRelBubble <= -34, `corner-row toolbar anchors to the bubble and leaves room for the read receipt: ${JSON.stringify(geo)}`);
      assert.equal(geo.overlapReceipt, false, `corner-row toolbar avoids the read receipt: ${JSON.stringify(geo)}`);
      await ui.capture('hover-corner-row');
      for (const { id, actions } of [
        { id: 'mk-corner-row', actions: ['Translate this message', 'Save message to notebook'] },
        { id: 'mk-long', actions: ['Translate'] },
      ]) {
        const message = page.locator(`[data-bot-group-message-id="${id}"]`);
        await page.mouse.move(0, 0);
        const toolbar = message.locator('[data-bot-group-message-actions]');
        await toolbar.evaluate((bar, titles) => {
          for (const title of titles) {
            const button = document.createElement('button');
            button.textContent = title;
            button.style.whiteSpace = 'nowrap';
            if (titles.length === 1) button.style.width = '100px';
            bar.firstElementChild.append(button);
          }
        }, actions);
        await message.hover({ position: { x: 5, y: 5 } });
        assert.ok(await toolbar.evaluate(bar => {
          const layout = bar.closest('.chat-bubble-layout').getBoundingClientRect();
          const mark = bar.closest('.chat-bubble-layout').querySelector('[data-testid="read-receipt"]').getBoundingClientRect();
          const rect = bar.getBoundingClientRect();
          return rect.left >= layout.left - 1 && rect.right <= mark.left;
        }), `Extra plugin actions must fit between the row edge and the receipt for ${id}`);
        for (const button of await toolbar.locator('button:visible').all()) {
          await button.click({ trial: true, timeout: 3000 });
        }
      }
      return;
    }
    if (ui.case === 'read-receipts-attachments' || ui.case === 'read-receipts-attachments-files' || ui.case === 'read-receipts-attachments-images') {
      const timeline = page.getByTestId('bot-group-timeline');
      const ids = ui.case === 'read-receipts-attachments-files'
        ? ['rra-file-only', 'rra-files-multi', 'rra-file-text', 'rra-file-pending', 'rra-img-then-file', 'rra-file-then-img']
        : ui.case === 'read-receipts-attachments-images'
          ? ['rra-image-text', 'rra-short-portrait', 'rra-long-image', 'rra-multi-image', 'rra-image-failed', 'rra-image-edited']
          : ['rra-file-only', 'rra-file-text', 'rra-image-text', 'rra-image-only', 'rra-image-thread'];
      const rows = [];
      for (const id of ids) {
        const slot = timeline.locator(`[data-render-item-key="${id}"]`);
        await slot.scrollIntoViewIfNeeded();
        const message = slot.locator(`[data-bot-group-message-id="${id}"]`);
        await message.getByTestId('read-receipt').waitFor();
        const imgs = message.locator('img');
        const imgCount = await imgs.count();
        for (let index = 0; index < imgCount; index += 1) await imgs.nth(index).waitFor({ state: 'visible' });
        rows.push(await message.evaluate((row, targetId) => {
          const bubble = row.querySelector('[data-testid=bot-group-self-bubble]');
          const body = bubble.querySelector('.bot-group-bubble-body') ?? bubble;
          const attachments = bubble.querySelector('[data-testid=bot-group-message-attachments]');
          const edited = Boolean(bubble.querySelector('[data-testid=bot-group-edited-mark]'));
          const mark = row.querySelector('[data-testid=read-receipt]');
          const m = mark.getBoundingClientRect(), b = body.getBoundingClientRect();
          const style = getComputedStyle(body);
          const bottomChrome = parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth);
          const contentBottomGap = Math.round(b.bottom - attachments.getBoundingClientRect().bottom - bottomChrome);
          const mediaNodes = [...attachments.querySelectorAll('img, button, [role=status]')];
          const covers = mediaNodes.some(node => {
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.right > m.left + 1 && r.left < m.right - 1 && r.bottom > m.top + 1 && r.top < m.bottom - 1;
          });
          const rowItems = [...attachments.querySelectorAll(':scope > div:last-child > :not([data-read-tail])')];
          const lastItem = rowItems[rowItems.length - 1];
          const lastRect = lastItem?.classList.contains('contents')
            ? lastItem.querySelector('img, button, [role=status]')?.getBoundingClientRect()
            : lastItem?.getBoundingClientRect();
          const itemBottomGap = lastRect ? Math.round(attachments.getBoundingClientRect().bottom - lastRect.bottom) : 0;
          return { id: targetId, edited, inside: m.right <= b.right && m.bottom <= b.bottom + 1 && m.left >= b.left, covers, contentBottomGap, itemBottomGap };
        }, id));
      }
      assert.ok(rows.every(item => item.inside && !item.covers && (item.edited || (item.contentBottomGap <= 1 && item.itemBottomGap <= 2))),
        `attachment read receipts sit inline without overlapping or adding a blank row: ${JSON.stringify(rows)}`);
      await timeline.evaluate(el => { el.scrollTop = 0; });
      await ui.capture('top');
      await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await ui.capture('bottom');
      if (ui.case === 'read-receipts-attachments') {
        await page.setViewportSize({ width: 340, height: 860 });
        await timeline.evaluate(el => { el.scrollTop = el.scrollHeight; });
        const narrowCheck = await page.evaluate(() => ['rra-image-text', 'rra-image-only', 'rra-image-thread'].map(id => {
          const row = document.querySelector(`[data-bot-group-message-id="${id}"]`);
          const bubble = row.querySelector('[data-testid=bot-group-self-bubble]');
          const body = bubble.querySelector('.bot-group-bubble-body') ?? bubble;
          const attachments = bubble.querySelector('[data-testid=bot-group-message-attachments]');
          const mark = row.querySelector('[data-testid=read-receipt]');
          const m = mark.getBoundingClientRect(), b = body.getBoundingClientRect();
          const covers = [...attachments.querySelectorAll('img')].some(img => {
            const r = img.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.right > m.left + 1 && r.left < m.right - 1 && r.bottom > m.top + 1 && r.top < m.bottom - 1;
          });
          return { id, inside: m.right <= b.right && m.bottom <= b.bottom + 1, covers };
        }));
        assert.ok(narrowCheck.every(item => item.inside && !item.covers),
          `narrow viewport wraps read tail below full-width image instead of overlapping: ${JSON.stringify(narrowCheck)}`);
        await ui.capture('narrow-340');
      }
      return;
    }
    if (ui.case === 'read-receipts-mask') {
      const marks = page.getByTestId('read-receipt');
      assert.equal(await marks.count(), 5, 'mask messages are mine: every one has a check, like my own message');
      assert.deepEqual(await marks.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-read'))), ['true', 'false', 'true', 'false', 'true']);
      const geometry = await page.evaluate(() => [...document.querySelectorAll('[data-bot-group-message-id]')].flatMap(row => {
        const mark = row.querySelector('[data-testid=read-receipt]');
        const bubble = row.querySelector('[data-testid=bot-group-self-bubble]');
        if (!mark || !bubble) return [];
        const avatar = row.querySelector('button[aria-label] [class*=rounded-full]')?.closest('button');
        const m = mark.getBoundingClientRect(), b = bubble.getBoundingClientRect(), a = avatar?.getBoundingClientRect();
        return [{ id: row.getAttribute('data-bot-group-message-id'), button: mark.tagName === 'BUTTON', size: Math.round(m.width), inside: m.right <= b.right && m.bottom <= b.bottom + 1 && m.left >= b.left,
          mask: Boolean(a), apart: !a || a.left >= b.right - 1 || a.right <= b.left + 1 }];
      }));
      assert.ok(geometry.length === 5 && geometry.every(item => item.button && item.size >= 24 && item.inside && item.apart), `checks sit in the bubble, apart from the mask avatar: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.filter(item => item.mask).length, 4, 'four of them carry the mask avatar, one is plain');
      await ui.capture('checks');
      await page.locator('[data-bot-group-message-id="mk-long"]').getByTestId('read-receipt').click();
      const popover = page.getByRole('dialog');
      await popover.getByText('Ada', { exact: true }).waitFor();
      assert.equal(await popover.getByRole('listitem').count(), 4, 'the four who have read, and no one who has not');
      assert.equal(await popover.locator('time').count(), 0, 'the list shows names, not times');
      await ui.capture('read-list');
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      await page.mouse.move(0, 0);
      await page.locator('[data-bot-group-message-id="mk-short-sent"]').getByTestId('read-receipt').click();
      await page.getByRole('dialog').getByText(await ui.t('bots.groupChat.server.readersNone'), { exact: true }).waitFor();
      await ui.capture('no-readers');
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      await page.mouse.move(0, 0);
      return;
    }
    if (ui.case === 'read-receipts-teammates') {
      const marks = page.getByTestId('read-receipt');
      assert.deepEqual(await marks.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-read'))), ['true', 'false', 'true']);
      await ui.capture('checks');
      await marks.first().click();
      const popover = page.getByRole('dialog');
      await popover.getByText('Aster', { exact: true }).waitFor();
      assert.deepEqual(await popover.getByRole('listitem').allInnerTexts().then(items => items.map(item => item.replace(/\s+/g, ' ').trim().replace(/^[A-Z] /, ''))), ['Aster', 'Nova'], 'both teammates are listed, in the server\'s order');
      assert.equal(await popover.locator('time').count(), 0, 'a teammate\'s read has no time');
      await ui.capture('read-list');
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      await page.mouse.move(0, 0);
      await marks.nth(2).click();
      await popover.getByText('Ada', { exact: true }).waitFor();
      assert.deepEqual(await popover.getByRole('listitem').allInnerTexts().then(items => items.map(item => item.replace(/\s+/g, ' ').trim().replace(/^[A-Z] /, ''))), ['Ada', 'Aster'], 'a person and a teammate are listed together');
      await ui.capture('read-list-mixed');
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'detached' });
      return;
    }
    if (ui.case === 'read-receipts-fill') {
      const timeline = page.getByTestId('bot-group-timeline');
      const ids = Array.from({ length: 30 }, (_, index) => `rr-fill-${index}`);
      const items = timeline.locator('[data-render-item-key^="rr-fill-"]');
      assert.deepEqual(await items.evaluateAll(list => list.map(item => item.dataset.renderItemKey)), ids);
      const rows = [];
      for (const id of ids) {
        const slot = timeline.locator(`[data-render-item-key="${id}"]`);
        await slot.scrollIntoViewIfNeeded();
        const message = slot.locator(`[data-bot-group-message-id="${id}"]`);
        await message.getByTestId('read-receipt').waitFor();
        rows.push(await message.evaluate(row => {
          const mark = row.querySelector('[data-testid=read-receipt]'), bubble = row.querySelector('[data-testid=bot-group-self-bubble]');
          const m = mark.getBoundingClientRect(), b = bubble.getBoundingClientRect();
          const walker = document.createTreeWalker(row.querySelector('p'), NodeFilter.SHOW_TEXT);
          let last = null;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent.trim()) last = node;
          const range = document.createRange(); range.selectNodeContents(last);
          const boxes = [...range.getClientRects()];
          if (!boxes.some(r => r.width > 0 && r.height > 0)) throw new Error(`Missing text in ${row.dataset.botGroupMessageId}`);
          const covers = boxes.some(r => r.right > m.left + 1 && r.left < m.right - 1 && r.bottom > m.top + 1 && r.top < m.bottom - 1);
          const tail = row.querySelector('[data-read-tail]')?.getBoundingClientRect();
          const rects = boxes.map(r => [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)]);
          return { id: row.getAttribute('data-bot-group-message-id'), height: Math.round(b.height), covers, ...(covers ? { mark: [m.left, m.top, m.right, m.bottom].map(Math.round), tail: tail && [tail.left, tail.top, tail.right, tail.bottom].map(Math.round), rects } : {}) };
        }));
      }
      assert.deepEqual(rows.map(row => row.id), ids);
      assert.ok(rows.every(row => !row.covers), `no check covers text: ${JSON.stringify(rows)}`);
      console.log('heights', rows.map(row => row.height).join(','));
      await ui.capture('fill');
      return;
    }
    if (ui.case === 'read-receipts-thread') {
      await page.locator('[data-thread-preview="rr-thread"]').click();
      const panel = page.getByTestId('bot-group-thread-panel').or(page.locator('[data-bot-group-thread-panel]')).first();
      await page.getByTestId('read-receipt').nth(11).waitFor();
      await page.mouse.move(0, 0);
      await ui.capture('thread');
      return;
    }
    const input = page.locator('textarea');
    if (ui.case === 'reply-composer') {
      assert.equal(await page.locator('button[aria-pressed="false"]').count(), 1, 'microphone entry is visible');
      await input.fill('A reply draft ready for dictation');
      assert.equal(await input.inputValue(), 'A reply draft ready for dictation');
      await ui.capture('reply-draft');
      return;
    }
    if (ui.case === 'settings') {
      const drawer = page.getByRole('dialog');
      await drawer.getByRole('button', { name: new RegExp(`^${await ui.t('bots.groupChat.server.settings.manage')}`) }).click();
      const replyMode = drawer.getByRole('combobox', { name: await ui.t('bots.groupChat.settings.replyMode'), exact: true });
      await replyMode.waitFor();
      assert.equal(await replyMode.innerText(), await ui.t('bots.groupChat.settings.replyModeAll'));
      for (const key of ['bots.groupChat.settings.speakingMode', 'bots.groupChat.organizer', 'bots.groupChat.plan.autoContinue'])
        assert.equal(await drawer.getByText(await ui.t(key), { exact: true }).count(), 0, key);
      await drawer.getByText(await ui.t('bots.groupChat.server.settings.projectFolder'), { exact: true }).first().waitFor();
      await ui.capture('manage');
      return;
    }
    if (ui.case === 'division-waiting' || ui.case === 'division-auto') {
      const auto = ui.case === 'division-auto';
      const toggle = page.getByTestId('bot-group-plan-auto');
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute('aria-checked'), String(auto));
      assert.equal(await page.getByTestId('bot-group-plan-follow-up').count(), auto ? 0 : 1, '下一步 · 继续');
      return;
    }
    if (ui.case === 'division') {
      await page.getByRole('button', { name: '更多操作' }).click();
      await page.getByRole('menuitem').first().waitFor();
      assert.equal(await page.getByRole('menuitem').count(), 1);
      assert.equal(await page.getByRole('menuitem', { name: /安排分工/ }).count(), 0);
      await ui.capture('attachments');
      return;
    }
    if (ui.case === 'work-mentioned') {
      assert.equal(await input.getAttribute('placeholder'), await ui.t('bots.groupChat.composer.placeholder'));
      return;
    }
    if (ui.case.startsWith('arrangement')) {
      const card = page.getByTestId('bot-group-arrangement');
      await card.waitFor();
      assert.equal(await card.locator('xpath=ancestor::article').count(), 0);
      assert.equal(await page.getByTestId('bot-group-plan-follow-up').count(), ui.case === 'arrangement-long' ? 1 : 0);
      assert.equal(await card.locator('li').count(), ui.case === 'arrangement-long' ? 3 : 2);
      const placeholder = await input.getAttribute('placeholder');
      assert.ok(ui.case === 'arrangement' ? placeholder.includes('正在说') : !placeholder.includes('改改'), placeholder);
      return;
    }
    if (['thread-work', 'thread-work-overflow', 'thread-work-no-stop'].includes(ui.case)) {
      assert.equal(await page.getByTestId('bot-group-work').count(), 0, 'topic work must not appear in main');
      const mainStop = page.getByRole('button', { name: await ui.t('bots.groupChat.composer.stop'), exact: true });
      if (ui.case === 'thread-work-no-stop') assert.equal(await mainStop.count(), 0);
      else await mainStop.waitFor();
      await page.locator('[data-thread-preview="a1"]').first().click();
      await page.getByTestId('bot-group-work').first().waitFor();
      assert.equal(await page.getByTestId('bot-group-work').count(), ui.case === 'thread-work-overflow' ? 19 : 1, 'only the selected topic work');
      if (ui.case === 'thread-work-no-stop') {
        assert.equal(await page.locator('aside.thread-panel').getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true }).count(), 0, 'topic respects group stop capability');
      }
      if (ui.case === 'thread-work') {
        const order = await page.locator('aside.thread-panel').evaluate(panel => {
          const first = panel.querySelector('[data-bot-group-message-id="r1"]');
          const second = panel.querySelector('[data-bot-group-message-id="r2"]');
          const work = panel.querySelector('[data-testid="bot-group-work"]');
          return !!first && !!second && !!work && !!(first.compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING)
            && !!(work.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
        });
        assert.ok(order, 'topic work retains its original timestamp between replies');
        const stop = page.locator('aside.thread-panel').getByRole('button', { name: await ui.t('bots.groupChat.progress.stop'), exact: true });
        await stop.click();
        assert.equal(await page.locator('body').getAttribute('data-fixture-stop-scope'), 'mine');
        assert.equal(await page.getByRole('menuitem', { name: await ui.t('bots.groupChat.progress.stopAll') }).count(), 0);
      }
      if (ui.case === 'thread-work-overflow') {
        const panel = page.locator('aside.thread-panel');
        const composer = panel.locator('textarea');
        const geometry = await composer.evaluate(element => {
          const panel = element.closest('aside');
          const work = panel.querySelector('[data-testid="bot-group-work"]');
          let scroller = work.parentElement;
          while (scroller && getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement;
          const bounds = panel.getBoundingClientRect(), input = element.getBoundingClientRect();
          return { visible: input.top >= bounds.top && input.bottom <= bounds.bottom,
            scrollable: !!scroller && scroller.scrollHeight > scroller.clientHeight };
        });
        assert.ok(geometry.visible, 'reply composer stays inside the fixed panel');
        assert.ok(geometry.scrollable, 'long work has a reachable scroll range');
        await panel.getByTestId('bot-group-work').last().scrollIntoViewIfNeeded();
        await composer.fill('回复仍可输入');
        assert.equal(await composer.inputValue(), '回复仍可输入');
      }
      await ui.capture('topic-work');
      return;
    }
    if (ui.case === 'thread-unread') {
      await page.getByText('Android 更新卡那个 PR', { exact: false }).waitFor();
      const newReply = await ui.t('bots.groupChat.server.thread.newReplies', { count: 1 });
      const mentioned = await ui.t('bots.groupChat.server.thread.mentionedYou');
      for (const [id, count] of [['q2', 1], ['q3', 3]]) {
        const entry = page.locator(`[data-thread-preview="${id}"]`);
        const total = await ui.t('bots.groupChat.server.replyCount', { count });
        assert.equal(await entry.getByText(total, { exact: true }).count(), 1);
        assert.equal(await entry.getByText(newReply, { exact: true }).count(), 0, 'the entry omits the new-reply reminder');
        assert.equal(await entry.getByText(mentioned, { exact: true }).count(), 0);
        assert.equal(await entry.getAttribute('aria-label'), await ui.t('bots.groupChat.server.thread.open', { count }));
        assert.equal(await entry.locator('time').count(), 0);
      }
      const timestamp = page.locator('[data-thread-preview="q4"] time');
      assert.equal(await timestamp.count(), 1, 'a read topic shows a standalone timestamp');
      assert.match(await timestamp.textContent(), /\b\d{1,2}:\d{2}\b/);
      const hint = page.locator('[data-thread-hint]');
      await hint.waitFor();
      const geometry = await page.evaluate(() => {
        const box = document.querySelector('[data-thread-hint]').getBoundingClientRect();
        const composer = document.querySelector('textarea').closest('form, [data-bot-group-composer], div').getBoundingClientRect();
        const timeline = document.querySelector('[data-testid="bot-group-timeline"]').getBoundingClientRect();
        return { aboveComposer: box.bottom <= composer.top + 1, inside: box.right <= timeline.right + 1 && box.left >= timeline.left };
      });
      assert.ok(geometry.inside, 'the hint stays inside the chat column');
      const label = await hint.textContent();
      assert.ok(label.includes('3'), `the hint counts the two Threads that mention the reader and the one they follow (${label})`);
      await ui.capture('hint');
      await hint.locator('button').first().click();
      const panel = page.getByTestId('bot-group-thread-list-panel');
      const rows = panel.locator('[data-thread-index-row]');
      const readThreads = () => rows.evaluateAll(list => list.map(row => [
        row.dataset.threadIndexRow,
        row.querySelector('[data-thread-index-unread]')?.dataset.threadIndexUnread ?? null,
      ]));
      await panel.getByRole('tab', { name: await ui.t('bots.groupChat.server.thread.filterMine'), exact: true, selected: true }).waitFor();
      await rows.first().waitFor();
      const unread = [['a1', '2'], ['q3', '1'], ['q2', '1']];
      assert.deepEqual(await readThreads(), unread);
      await ui.capture('related');
      const all = panel.getByRole('tab', { name: await ui.t('bots.groupChat.server.thread.filterAll'), exact: true });
      await all.click();
      assert.equal(await all.getAttribute('aria-selected'), 'true');
      const older = panel.getByRole('button', { name: await ui.t('ccAgent.sidebar.dateGroup.older') });
      assert.equal(await older.getAttribute('aria-expanded'), 'false');
      await older.click();
      await panel.locator('[data-thread-index-row="q4"]').waitFor();
      assert.deepEqual(await readThreads(), [...unread, ['q4', null]]);
      await ui.capture('list');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      return;
    }

    if (ui.case === 'thread-follow') {
      await page.locator('[data-thread-preview="q2"]').click();
      const follow = page.locator('[data-thread-follow]');
      await follow.waitFor();
      assert.equal(await follow.getAttribute('aria-pressed'), 'false', 'a Thread is not followed until the reader asks');
      await ui.capture('off');
      await follow.click();
      await page.locator('[data-thread-follow][aria-pressed="true"]').waitFor();
      await page.mouse.move(0, 0);
      await ui.capture('on');
      return;
    }

    if (ui.case === 'thread-row-hit') {
      await page.getByText('Android 更新卡那个 PR', { exact: false }).waitFor();
      const a1CountLabel = await ui.t('bots.groupChat.server.replyCount', { count: 5 });
      const q2CountLabel = await ui.t('bots.groupChat.server.replyCount', { count: 1 });
      const hitTarget = await page.evaluate((label) => {
        const row = document.querySelector('[data-bot-group-message-id="a1"]');
        const bubble = row.querySelector('[data-testid="bot-group-bubble"]').getBoundingClientRect();
        const preview = row.querySelector('[data-thread-preview]');
        const previewBox = preview.getBoundingClientRect();
        const avatars = preview.querySelector('span[aria-hidden="true"]')?.getBoundingClientRect();
        const body = row.querySelector('[data-testid="bot-group-bubble"] p')?.getBoundingClientRect();
        const count = [...preview.children].find(el => el.textContent === label);
        const x = Math.round(previewBox.left + previewBox.width / 2);
        const y = Math.round(previewBox.top + previewBox.height / 2);
        const hitEl = document.elementFromPoint(x, y);
        return {
          inBubble: preview.getAttribute('data-thread-variant') === 'in-bubble',
          insideBubble: previewBox.left >= bubble.left && previewBox.right <= bubble.right && previewBox.bottom <= bubble.bottom,
          avatarAlignDiff: avatars && body ? Math.abs(avatars.left - body.left) : null,
          compactWidth: previewBox.width < bubble.width - 80,
          hasTime: preview.querySelectorAll('time').length,
          x,
          y,
          hitInside: Boolean(hitEl && preview.contains(hitEl)),
          hitCursor: hitEl ? getComputedStyle(hitEl).cursor : null,
          hasChevron: preview.querySelectorAll('svg').length,
          bgBefore: getComputedStyle(preview).backgroundColor,
          decoBefore: getComputedStyle(count).textDecorationLine,
        };
      }, a1CountLabel);
      await page.mouse.move(hitTarget.x, hitTarget.y);
      await ui.capture('row-hover');
      if (ui.role === 'after') {
        assert.equal(hitTarget.inBubble, true, 'thread entry attaches inside the message bubble');
        assert.equal(hitTarget.insideBubble, true, 'compact thread entry stays inside the bubble bounds');
        assert.ok(hitTarget.avatarAlignDiff !== null && hitTarget.avatarAlignDiff <= 1.5, `avatars align with body left edge (${hitTarget.avatarAlignDiff}px)`);
        assert.equal(hitTarget.compactWidth, true, 'wide bubble keeps thread entry compact rather than stretching empty space');
        assert.equal(hitTarget.hasTime, 0, 'in-bubble thread entry omits inline timestamp');
        assert.equal(hitTarget.hitInside, true, 'coordinate hits the thread button');
        assert.equal(hitTarget.hitCursor, 'pointer', 'thread entry shows pointer cursor');
        assert.equal(hitTarget.hasChevron, 1, 'in-bubble thread entry shows trailing chevron');
        assert.equal(hitTarget.bgBefore, 'rgba(0, 0, 0, 0)', 'resting entry stays transparent');
        assert.equal(hitTarget.decoBefore, 'none', 'resting label has no underline');
        const readState = (id, label) => page.evaluate(([rowId, text]) => {
          const preview = document.querySelector(`[data-thread-preview="${rowId}"]`);
          const count = [...preview.children].find(el => el.textContent === text);
          const style = getComputedStyle(preview);
          return {
            bg: style.backgroundColor,
            boxShadow: style.boxShadow,
            deco: getComputedStyle(count).textDecorationLine,
            focused: document.activeElement === preview,
          };
        }, [id, label]);

        const hovered = await readState('a1', a1CountLabel);
        assert.notEqual(hovered.bg, 'rgba(0, 0, 0, 0)', 'hovered in-bubble entry shows subtle surface hover');
        assert.equal(hovered.deco, 'none', 'in-bubble entry does not underline reply count on hover');

        await page.mouse.down();
        await page.mouse.up();
        await page.locator('aside.thread-panel').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('aside.thread-panel').waitFor({ state: 'hidden' });

        await page.mouse.move(0, 0);
        const focused = await readState('a1', a1CountLabel);
        assert.equal(focused.focused, true, 'Escape returns focus to the thread entry button');
        assert.notEqual(focused.boxShadow, 'none', 'keyboard focus renders a visible focus ring');
        await page.keyboard.press('Enter');
        await page.locator('aside.thread-panel').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('aside.thread-panel').waitFor({ state: 'hidden' });

        const selfRow = page.locator('[data-bot-group-message-id="q2"]');
        await selfRow.scrollIntoViewIfNeeded();
        const selfHit = await selfRow.evaluate((row) => {
          const bubble = row.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
          const preview = row.querySelector('[data-thread-preview]');
          const previewBox = preview.getBoundingClientRect();
          const avatars = preview.querySelector('span[aria-hidden="true"]')?.getBoundingClientRect();
          const body = row.querySelector('[data-testid="bot-group-self-bubble"] p')?.getBoundingClientRect();
          const x = Math.round(previewBox.left + previewBox.width / 2);
          const y = Math.round(previewBox.top + previewBox.height / 2);
          const hitEl = document.elementFromPoint(x, y);
          const topHitMisses = [];
          for (let dy = 0; dy < previewBox.height; dy += 1) {
            const sampleY = previewBox.top + dy + 0.5;
            const el = document.elementFromPoint(x, sampleY);
            if (!el || !preview.contains(el)) {
              topHitMisses.push({ dy, tag: el ? el.tagName : null, className: el ? String(el.className) : null });
            }
          }
          return {
            inBubble: preview.getAttribute('data-thread-variant') === 'in-bubble',
            insideBubble: previewBox.left >= bubble.left && previewBox.right <= bubble.right && previewBox.bottom <= bubble.bottom,
            avatarAlignDiff: avatars && body ? Math.abs(avatars.left - body.left) : null,
            x,
            y,
            topY: Math.round(previewBox.top + 2),
            hitInside: Boolean(hitEl && preview.contains(hitEl)),
            hitCursor: hitEl ? getComputedStyle(hitEl).cursor : null,
            topHitMisses,
          };
        });
        assert.equal(selfHit.inBubble, true, 'self bubble attaches thread entry inside the bubble');
        assert.equal(selfHit.insideBubble, true, 'self thread entry stays inside bubble bounds');
        assert.ok(selfHit.avatarAlignDiff !== null && selfHit.avatarAlignDiff <= 1.5, `self thread avatars align with body left edge (${selfHit.avatarAlignDiff}px)`);
        assert.equal(selfHit.hitInside, true, 'self coordinate hits the thread button');
        assert.equal(selfHit.hitCursor, 'pointer', 'self thread entry shows pointer cursor');
        assert.deepEqual(selfHit.topHitMisses, [], `self thread entry receives pointer hits across its full height (misses: ${JSON.stringify(selfHit.topHitMisses)})`);
        await page.mouse.move(selfHit.x, selfHit.topY);
        const selfHovered = await readState('q2', q2CountLabel);
        assert.notEqual(selfHovered.bg, 'rgba(0, 0, 0, 0)', 'hovered self in-bubble entry shows subtle hover fill near top edge');
        await page.mouse.click(selfHit.x, selfHit.topY);
        await page.locator('aside.thread-panel').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('aside.thread-panel').waitFor({ state: 'hidden' });
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
      }
      await page.mouse.move(0, 0);
      return;
    }

    if (ui.case === 'bubbles-narrow' || ui.case === 'bubbles-ultra-narrow') {
      await page.locator('[data-bot-group-message-id="nm1"]').waitFor();
      await page.mouse.move(0, 0);
      const restOpacities = await page.evaluate(() =>
        [...document.querySelectorAll('[data-bot-group-message-actions]')].map((el) => ({
          id: el.closest('[data-bot-group-message-id]')?.getAttribute('data-bot-group-message-id'),
          opacity: getComputedStyle(el).opacity,
          inBubble: Boolean(el.closest('[data-testid="bot-group-bubble"], [data-testid="bot-group-self-bubble"]')),
        })),
      );
      for (const item of restOpacities) {
        assert.equal(item.opacity, '0', `${item.id} toolbar stays hidden at rest`);
        assert.equal(item.inBubble, false, `${item.id} toolbar renders outside ChatBubble`);
      }
      await ui.capture('rest');

      const inspectHover = async (id, label) => {
        const row = page.locator(`[data-bot-group-message-id="${id}"]`);
        await row.scrollIntoViewIfNeeded();
        const bubble = row.locator('[data-testid="bot-group-bubble"], [data-testid="bot-group-self-bubble"]').first();
        await bubble.hover();
        await page.waitForFunction(
          (msgId) => {
            const el = document.querySelector(`[data-bot-group-message-id="${msgId}"] [data-bot-group-message-actions]`);
            return el && Number(getComputedStyle(el).opacity) > 0.9;
          },
          id,
        );
        const geo = await page.evaluate((msgId) => {
          const r = document.querySelector(`[data-bot-group-message-id="${msgId}"]`);
          const layout = r.querySelector('.chat-bubble-layout').getBoundingClientRect();
          const author = r.querySelector('.chat-bubble-author')?.getBoundingClientRect() ?? null;
          const b = r.querySelector('[data-testid="bot-group-bubble"], [data-testid="bot-group-self-bubble"]').getBoundingClientRect();
          const barEl = r.querySelector('[data-bot-group-message-actions]');
          const bar = barEl.getBoundingClientRect();
          const hit = document.elementFromPoint(bar.left + bar.width / 2, bar.top + bar.height / 2);
          const react = r.querySelector('[data-message-reactions]')?.getBoundingClientRect() ?? null;
          const receipt = r.querySelector('[data-testid="read-receipt"]')?.getBoundingClientRect() ?? null;
          const timeline = document.querySelector('[data-testid="bot-group-timeline"]').getBoundingClientRect();
          const overlapReact = react
            ? !(bar.right <= react.left || bar.left >= react.right || bar.bottom <= react.top || bar.top >= react.bottom)
            : false;
          const overlapReceipt = receipt
            ? !(bar.right <= receipt.left || bar.left >= receipt.right || bar.bottom <= receipt.top || bar.top >= receipt.bottom)
            : false;
          return {
            narrow: layout.width <= 480,
            mode: r.querySelector('.chat-bubble-layout')?.dataset.narrowToolbar ?? 'wide',
            layoutWidth: Math.round(layout.width),
            hasAuthor: Boolean(author),
            insideX: bar.left >= timeline.left - 1 && bar.right <= timeline.right + 1,
            insideRowY: bar.top >= b.top - 1 && bar.bottom <= b.bottom + 1,
            singleRow: bar.height <= 36,
            onTop: Boolean(hit && barEl.contains(hit)),
            barTopRelBubble: Math.round(bar.top - b.top),
            barBottomRelBubble: Math.round(bar.bottom - b.bottom),
            barRightRelLayout: Math.round(bar.right - layout.right),
            overlapReact,
            overlapReceipt,
          };
        }, id);
        assert.ok(geo.insideX, `${id} hover toolbar stays within timeline horizontally: ${JSON.stringify(geo)}`);
        assert.ok(geo.singleRow, `${id} hover toolbar stays single-row: ${JSON.stringify(geo)}`);
        assert.ok(geo.onTop, `${id} hover toolbar paints on top of sibling rows: ${JSON.stringify(geo)}`);
        await ui.capture(label);
        return geo;
      };

      const gAuthor = await inspectHover('nm1', 'hover-author');
      if (gAuthor.narrow && gAuthor.mode === 'author') {
        assert.ok(gAuthor.barTopRelBubble < 0, `nm1 author-row toolbar sits above bubble: ${JSON.stringify(gAuthor)}`);
      }

      const gCont = await inspectHover('nm2', 'hover-continued');
      if (gCont.narrow) {
        assert.ok(gCont.insideRowY, `nm2 continued toolbar stays inside its own bubble vertically: ${JSON.stringify(gCont)}`);
      }

      const gContReact = await inspectHover('nm3', 'hover-continued-reaction');
      if (gContReact.narrow) {
        assert.ok(gContReact.insideRowY, `nm3 toolbar stays inside its own row without invading neighbors: ${JSON.stringify(gContReact)}`);
        assert.equal(gContReact.overlapReact, false, `nm3 toolbar avoids corner reaction badge: ${JSON.stringify(gContReact)}`);
      }
      if (ui.case === 'bubbles-ultra-narrow') {
        assert.equal(gContReact.mode, 'side', `ultra-narrow short continued bubble places compacted toolbar beside bubble: ${JSON.stringify(gContReact)}`);
        const moreLabel = await ui.t('chat.messageActionBar.moreActions');
        const moreBtn = page.locator('[data-bot-group-message-id="nm3"] [data-bot-group-message-actions]').getByRole('button', { name: moreLabel, exact: true });
        await moreBtn.click();
        const menu = page.locator('[role="menu"]').last();
        await menu.waitFor();
        const menuItems = await menu.locator('[role="menuitem"]').allTextContents();
        assert.ok(menuItems.length >= 4, `ultra-narrow more menu includes folded quote & topic actions: ${JSON.stringify(menuItems)}`);
        await ui.capture('ultra-narrow-more-menu');
        await page.keyboard.press('Escape');
        await moreBtn.evaluate((el) => el.blur());
      }

      await inspectHover('nm4', 'hover-author-short-reaction');
      await inspectHover('nm5', 'hover-author-long-reaction');

      const gSelfReact = await inspectHover('nm6', 'hover-self-reaction');
      if (gSelfReact.narrow) {
        assert.ok(gSelfReact.insideRowY, `nm6 toolbar stays inside its own row without invading neighbors: ${JSON.stringify(gSelfReact)}`);
        assert.equal(gSelfReact.overlapReact, false, `nm6 toolbar avoids corner reaction badge: ${JSON.stringify(gSelfReact)}`);
        assert.equal(gSelfReact.overlapReceipt, false, `nm6 toolbar avoids the read receipt: ${JSON.stringify(gSelfReact)}`);
      }

      const gSelf = await inspectHover('nm7', 'hover-self');
      if (gSelf.narrow) {
        assert.ok(gSelf.insideRowY, `nm7 self toolbar stays inside its own bubble vertically: ${JSON.stringify(gSelf)}`);
        assert.equal(gSelf.overlapReceipt, false, `nm7 toolbar avoids the read receipt: ${JSON.stringify(gSelf)}`);
        const actions = page.locator('[data-bot-group-message-id="nm7"] [data-bot-group-message-actions] button:visible');
        await actions.nth(1).focus();
        await page.keyboard.press('Shift+Tab');
        assert.ok(await actions.first().evaluate(button => {
          if (!button.matches(':focus-visible')) return false;
          const strip = button.parentElement;
          if (getComputedStyle(strip).overflow === 'visible') return true;
          const bounds = strip.getBoundingClientRect();
          const rect = button.getBoundingClientRect();
          return Math.min(rect.left - bounds.left, bounds.right - rect.right,
            rect.top - bounds.top, bounds.bottom - rect.bottom) >= 2;
        }), 'The first keyboard-focused action has room for its 2px focus ring');
      }
      return;
    }

    if (ui.case.startsWith('bubbles')) {
      const answer = page.getByText('Android 更新卡那个 PR', { exact: false });
      await answer.waitFor();
      const preview = page.locator('[data-thread-preview="a1"]');
      assert.equal(await preview.locator(':scope > span[aria-hidden="true"] > *').count(), 3);
      const description = await preview.getAttribute('aria-describedby');
      const summary = await page.locator(`[id="${description}"]`).textContent();
      assert.equal(summary.match(/You:/g)?.length, 2);
      assert.ok(!summary.includes('Aster:') && !summary.includes('Nova:'));
      assert.equal(await page.locator('[data-thread-preview="q4"] > span[aria-hidden="true"] > *').count(), 3);
      const row = '[data-bot-group-message-id="a1"]';
      const toolbar = page.locator(`${row} [data-bot-group-message-actions]`);
      await answer.hover();
      await page.waitForFunction(
        (row) => getComputedStyle(document.querySelector(`${row} [data-bot-group-message-actions]`)).opacity === '1',
        row,
      );
      const geometry = await page.evaluate((row) => {
        const bar = document.querySelector(`${row} [data-bot-group-message-actions]`).getBoundingClientRect();
        const bubble = document.querySelector(`${row} [data-testid="bot-group-bubble"]`).getBoundingClientRect();
        const timeline = document.querySelector('[data-testid="bot-group-timeline"]').getBoundingClientRect();
        const layout = document.querySelector(`${row} .chat-bubble-layout`).getBoundingClientRect();
        const narrow = layout.width <= 480;
        return { gap: bar.left - bubble.right, inside: bar.left >= timeline.left - 1 && bar.right <= timeline.right + 1, narrow,
          authorHover: bar.top < bubble.top && bar.right <= layout.right + 1 };
      }, row);
      assert.ok(geometry.narrow ? geometry.authorHover : geometry.gap >= 0 && geometry.gap <= 32,
        `toolbar stays in narrow author header or beside wide content: ${JSON.stringify(geometry)}`);
      assert.ok(geometry.inside, 'toolbar stays inside the timeline');
      assert.ok(await toolbar.isVisible());
      const corners = await page.evaluate(() => ['a2', 'q3'].map((id) => {
        const row = `[data-bot-group-message-id="${id}"]`;
        const reactions = document.querySelector(`${row} [data-message-reactions]`);
        const badge = reactions.getBoundingClientRect();
        const bubble = document.querySelector(`${row} [data-testid="bot-group-bubble"], ${row} [data-testid="bot-group-self-bubble"]`).getBoundingClientRect();
        const bar = document.querySelector(`${row} [data-bot-group-message-actions]`).getBoundingClientRect();
        const timeline = document.querySelector('[data-testid="bot-group-timeline"]').getBoundingClientRect();
        const anchor = document.querySelector(row);
        const offset = () => {
          const rect = anchor.querySelector('[data-testid$="bubble"]').getBoundingClientRect();
          return [rect.top - anchor.getBoundingClientRect().top, rect.width, rect.height, anchor.offsetHeight];
        };
        const withReactions = offset();
        reactions.style.display = 'none';
        const withoutReactions = offset();
        reactions.style.removeProperty('display');
        return { id, withReactions, withoutReactions, corner: badge.top < bubble.top && badge.bottom > bubble.top
          && Math.abs(id === 'a2' ? badge.right - bubble.right : badge.left - bubble.left) <= 5,
          inside: badge.left >= timeline.left && badge.right <= timeline.right,
          narrow: document.querySelector(`${row} .chat-bubble-layout`).getBoundingClientRect().width <= 480,
          hasAuthor: Boolean(document.querySelector(`${row} .chat-bubble-layout > .chat-bubble-author`)),
          toolbarTop: bar.top - bubble.top, stack: reactions.querySelectorAll('button[aria-haspopup="dialog"]').length };
      }));
      for (const c of corners) {
        assert.ok(c.inside, `${c.id} reactions stay inside the timeline`);
        assert.ok(c.corner, `${c.id} reactions touch the outer top corner`);
        assert.deepEqual(c.withReactions, c.withoutReactions, `${c.id} geometry is stable`);
        assert.ok(c.narrow ? (c.hasAuthor ? c.toolbarTop < 0 : c.toolbarTop >= 0) : Math.abs(c.toolbarTop) <= 1,
          `${c.id} toolbar follows the available content width (${c.toolbarTop}px)`);
        assert.equal(c.stack, 1, `${c.id} has one stack`);
      }
      const shortThread = await page.evaluate(() => {
        const row = document.querySelector('[data-bot-group-message-id="q3"]');
        const bubble = row.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
        const preview = row.querySelector('[data-thread-preview]');
        const previewBox = preview.getBoundingClientRect();
        const avatars = preview.querySelector('span[aria-hidden="true"]')?.getBoundingClientRect();
        const article = row.querySelector('article').getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(row.querySelector('[data-testid="bot-group-self-bubble"] p'));
        const textBox = text.getBoundingClientRect();
        return {
          insideBubble: previewBox.left >= bubble.left && previewBox.right <= bubble.right && previewBox.bottom <= bubble.bottom,
          avatarOffset: avatars ? avatars.left - textBox.left : null,
          right: article.right - bubble.right,
          entryWiderThanText: previewBox.width > textBox.width,
        };
      });
      if (ui.role === 'after') {
        assert.equal(shortThread.insideBubble, true, 'short self thread entry stays inside bubble bounds');
        assert.ok(shortThread.avatarOffset !== null && Math.abs(shortThread.avatarOffset) <= 1.5, `short self thread avatars align with text left (${shortThread.avatarOffset}px)`);
      }
      assert.ok(shortThread.entryWiderThanText, 'short root exercises an entry wider than its text');
      assert.ok(Math.abs(shortThread.right) <= 1, `short self bubble stays right-aligned (${shortThread.right}px)`);
      for (const id of ['q4', 'q5']) {
        const shared = page.locator(`[data-bot-group-message-id="${id}"]`);
        await shared.scrollIntoViewIfNeeded();
        const geometry = await shared.evaluate(row => {
          const card = row.querySelector('figure').getBoundingClientRect();
          const entry = row.querySelector('[data-thread-preview]')?.getBoundingClientRect();
          const reactions = row.querySelector('[data-message-reactions]')?.getBoundingClientRect();
          const article = row.querySelector('article').getBoundingClientRect();
          return { width: card.width, right: article.right - card.right,
            entryLeft: entry ? entry.left - card.left : null,
            reactionLeft: reactions ? reactions.left - card.left : null };
        });
        assert.ok(geometry.width <= 560, 'shared reply keeps its existing width cap');
        assert.ok(Math.abs(geometry.right) <= 1, 'shared reply stays right-aligned');
        if (geometry.entryLeft !== null) assert.ok(Math.abs(geometry.entryLeft) <= 1, `shared root entry aligns with card (${geometry.entryLeft}px)`);
        if (geometry.reactionLeft !== null) {
          assert.ok(Math.abs(geometry.reactionLeft) <= 5, `shared reply reactions align with the leading corner (${geometry.reactionLeft}px)`);

        }
      }
      await ui.capture('shared-reply');
      await answer.hover();
      await ui.capture('hover');
      await page.locator('[data-bot-group-message-id="q2"]').scrollIntoViewIfNeeded();
      const thread = await page.evaluate(() => {
        const row = document.querySelector('[data-bot-group-message-id="q2"]');
        const bubble = row.querySelector('[data-testid="bot-group-self-bubble"]').getBoundingClientRect();
        const preview = row.querySelector('[data-thread-preview]');
        const previewBox = preview.getBoundingClientRect();
        const avatars = preview.querySelector('span[aria-hidden="true"]')?.getBoundingClientRect();
        const body = row.querySelector('[data-testid="bot-group-self-bubble"] p')?.getBoundingClientRect();
        const article = row.querySelector('article').getBoundingClientRect();
        return {
          inBubble: preview.getAttribute('data-thread-variant') === 'in-bubble',
          insideBubble: previewBox.left >= bubble.left && previewBox.right <= bubble.right && previewBox.bottom <= bubble.bottom,
          avatarOffset: avatars && body ? avatars.left - body.left : null,
          compactWidth: previewBox.width < bubble.width - 40,
          right: article.right - bubble.right,
        };
      });
      if (ui.role === 'after') {
        assert.equal(thread.inBubble, true, 'self bubble uses in-bubble thread entry');
        assert.equal(thread.insideBubble, true, 'self thread entry stays inside bubble bounds');
        assert.ok(thread.avatarOffset !== null && Math.abs(thread.avatarOffset) <= 1.5, `self thread avatars align with body left (${thread.avatarOffset}px)`);
        assert.equal(thread.compactWidth, true, 'self wide bubble keeps thread entry compact');
      }
      assert.ok(Math.abs(thread.right) <= 1, `self message stays right-aligned (${thread.right}px)`);
      const mention = await page.evaluate(() => {
        const text = [...document.querySelectorAll('[data-bot-group-message-id="q2"] [data-testid="bot-group-self-bubble"] p')]
          .map((p) => [...p.childNodes].find((n) => n.nodeType === 3 && n.data.includes('@Nova'))).find(Boolean);
        const range = document.createRange();
        const at = text.data.indexOf('@Nova');
        range.setStart(text, at); range.setEnd(text, at + 5);
        const box = range.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      });
      await page.mouse.move(mention.x, mention.y);
      const card = page.locator('[data-bot-group-mention-card]');
      await card.waitFor();
      assert.ok((await card.textContent()).includes('Nova'), 'the mention card names Nova');
      await ui.capture('mention');
      return;
    }

    const indicator = page.getByTestId(`device-connection-indicator-${ui.data.sidebar ? 'sidebar' : 'header'}`);
    await indicator.waitFor();
    assert.equal(await indicator.textContent(), '0', 'no devices are connected initially');
    const initialIndicator = await indicator.boundingBox();
    const changeActivity = async (activity) => {
      await setDeviceActivity(page, activity, definition.controller);
      assert.deepEqual(await indicator.boundingBox(), initialIndicator, 'the compact indicator keeps its place and size');
    };
    if (ui.case === 'long-thread') {
      const scroller = page.getByTestId('bot-group-timeline');
      const transitions = ['viewing', 'executing', 'viewing', 'disconnected'];
      const last = scroller.locator(`[data-bot-group-message-id="m${ui.data.messages - 1}"]`);
      await last.waitFor();
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="bot-group-timeline"]');
        return el.scrollTop > 0 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
      });
      await scroller.hover();
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="bot-group-timeline"]');
        return el.scrollHeight - el.clientHeight === el.scrollTop;
      });
      const top = await scroller.evaluate(el => el.scrollTop);
      const tail = await last.boundingBox();
      const viewport = await scroller.boundingBox();
      assert.ok(tail.y + tail.height <= viewport.y + viewport.height, 'the last message is fully in view');
      for (const activity of transitions) {
        await changeActivity(activity);
        assert.equal(await scroller.evaluate(el => el.scrollTop), top, `${activity} preserves the bottom scroll position`);
        assert.equal(await scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop), 0, `${activity} stays pinned to the bottom`);
        assert.deepEqual(await last.boundingBox(), tail, `${activity} keeps the last message in place`);
      }
      await scroller.hover();
      await page.mouse.wheel(0, 180 - top);
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="bot-group-timeline"]');
        return el && Math.abs(el.scrollTop - 180) < 1;
      });
      const before = await scroller.evaluate((el) => el.scrollTop);
      for (const activity of transitions) {
        await changeActivity(activity);
        assert.equal(await scroller.evaluate(el => el.scrollTop), before, `${activity} keeps history position`);
      }
      await changeActivity('viewing');
      await ui.capture('history');
      return;
    }

    const draft = Array(definition.lines ?? 1).fill('Layout check only; never sent.').join('\n');
    const composer = page.locator('[data-chat-composer-stack]');
    const empty = await composer.boundingBox();
    await input.fill(draft);
    const send = composer.getByRole('button', { name: await ui.t('bots.send'), exact: true });
    await send.waitFor();
    const editing = await composer.boundingBox();
    if (definition.lines > 1) assert.ok(editing.y < empty.y, 'the multiline draft grows upward');
    for (const activity of ['viewing', 'executing', 'disconnected', 'viewing']) {
      await changeActivity(activity);
      assert.deepEqual(await composer.boundingBox(), editing, 'device changes leave the composer in place');
      assert.equal(await input.inputValue(), draft, 'the draft is preserved');
      assert.ok(await input.evaluate(el => document.activeElement === el), 'connection changes preserve typing focus');
      await assertReachable(input, 'input');
      await assertReachable(send, 'send');
      if (activity === 'executing' || activity === 'disconnected') await ui.capture(activity);
    }
    await ui.capture('connected');
    const request = page.locator('[data-device-status-tab="devices"]');
    for (const activation of ['click', 'Enter', 'Space']) {
      assert.equal(await page.locator('[data-device-status-tab]').count(), 0, 'no unsolicited device dialog');
      if (activation === 'click') {
        await indicator.click();
      } else {
        await page.keyboard.press('Tab');
        assert.ok(await indicator.evaluate(el => el !== document.activeElement), 'Tab moves off the indicator');
        await page.keyboard.press('Shift+Tab');
        assert.ok(await indicator.evaluate(el =>
          el === document.activeElement && el.matches(':focus-visible') && getComputedStyle(el).boxShadow !== 'none',
        ), 'the device indicator is a visible keyboard stop');
        await page.keyboard.press(activation);
      }
      await request.waitFor({ state: 'attached' });
      assert.equal(await ui.emit('dismissDeviceStatus'), 1);
      await request.waitFor({ state: 'detached' });
    }
    await input.focus();
    assert.equal(await input.inputValue(), draft, 'opening device management leaves the draft intact');
    assert.equal(await page.getByRole('dialog').count(), 0, 'no extra dialog appears in group chat');
  },
};

async function assertReachable(control, name) {
  assert.ok(await control.evaluate(el => {
    const r = el.getBoundingClientRect();
    return !el.matches(':disabled') && !el.closest('[inert]') &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), `${name} is enabled and clickable`);
}

export async function setDeviceActivity(page, activity, name = 'Mac Studio') {
  const connected = activity !== 'disconnected';
  const { listeners, label, sidebar } = await page.evaluate(({ activity, connected, name }) => {
    const { ctx, emit, t } = window.__uiPage;
    const listeners = emit('controlledState', {
      controllers: connected ? [{ deviceId: 'fixture', name, activity }] : [],
    });
    const primary = connected ? t('remoteDevice.indicator.tooltipOnline', { count: 1 }) : t('remoteDevice.indicator.tooltipNone');
    const detail = !connected ? t('remoteDevice.indicator.tooltipManage')
      : t(activity === 'executing' ? 'remoteDevice.indicator.tooltipExecutingOne' : 'remoteDevice.indicator.tooltipViewingOne', { name });
    return { listeners, label: `${primary} · ${detail}`, sidebar: ctx.data.sidebar };
  }, { activity, connected, name });
  assert.equal(listeners, 1, 'one shared subscription receives device activity');
  const region = page.locator(sidebar ? '[data-ui-frame="sidebar"]' : 'header[data-plugin-ui-element="header"]');
  const indicator = region.getByTestId(`device-connection-indicator-${sidebar ? 'sidebar' : 'header'}`);
  await region.getByRole('button', { name: label, exact: true }).waitFor();
  assert.equal(await indicator.getAttribute('aria-label'), label);
  assert.equal(await indicator.textContent(), connected ? '1' : '0');
  assert.equal(await indicator.evaluate(el => el.style.backgroundColor), '', 'a known controller has no new-device highlight');
  assert.equal(await indicator.locator('span[aria-hidden]').evaluate(el => el.style.backgroundColor),
    connected ? 'var(--status-bar-accent)' : 'var(--remote-status-disconnected)');
  assert.equal(await indicator.locator('.session-status-breathing').count(), activity === 'executing' ? 1 : 0);
  assert.equal(await page.locator('[data-testid^="device-connection-indicator-"]').count(), 1);
  assert.equal(await page.locator('[data-controlled-banner-chip], [data-controlled-banner]').count(), 0,
    'device status never appears over the group composer');
  await assertReachable(indicator, 'device status');
}
