import type { BotGroupMessageView } from '../../../shared/botGroupChat';

const symbols = {
  offer: '📋',
  apply: '🙋',
  assign: '🤝',
  deliver: '📦',
  revise: '↩️',
  accept: '✅',
  publish: '📣',
};

export type HandoffAction = keyof typeof symbols;
const actions = Object.keys(symbols) as HandoffAction[];

export function handoffHeading(action: HandoffAction, label: string) {
  return symbols[action] + ' · ' + label;
}

function actionOf(text: string) {
  const action = actions.find(key => text.startsWith(handoffHeading(key, '')));
  if (!action) return;
  if (action === 'offer' || action === 'deliver' || action === 'revise' || action === 'publish') {
    if (!text.includes('\n') || !text.slice(text.indexOf('\n')).trim()) return;
  }
  return action;
}

export type HandoffMessage = Pick<BotGroupMessageView,
  'id' | 'kind' | 'authorKind' | 'authorBotId' | 'authorName' | 'content' | 'quote' | 'sequence' | 'threadRootId' |
  'deleted' | 'edited' | 'maskAttribution' | 'threadShare' | 'entryMode'> & { pending?: boolean };

export function handoffSource(row: HandoffMessage) {
  return row.kind === 'message' && row.authorKind === 'user' && !!row.authorBotId && !row.pending
    && !row.deleted && !row.threadRootId && !row.maskAttribution && !row.threadShare && row.entryMode !== 'topic';
}

interface Work {
  root: string;
  title: string;
  assigneeName?: string;
  creator: string;
  assignee?: string;
  applications: Map<string, HandoffMessage>;
  latest: string;
  stage: HandoffAction;
  version: number;
}

export interface HandoffRow {
  title: string;
  assigneeName?: string;
  stage: HandoffAction;
  version: number;
  actions: HandoffAction[];
}

export function handoffRows(messages: readonly HandoffMessage[], self: string) {
  const workByMessage = new Map<string, Work>();
  const rows = new Map<string, HandoffRow>();
  for (const row of messages) {
    if (!handoffSource(row) || row.edited || !row.quote || row.quote.originalDeleted || !row.authorBotId) continue;
    const action = actionOf(row.content);
    const actor = row.authorBotId;
    const target = row.quote.messageId;
    if (action === 'offer') {
      workByMessage.set(row.id, {
        root: row.id, title: row.content.slice(row.content.indexOf('\n') + 1).trim().split('\n', 1)[0] ?? '',
        creator: actor, applications: new Map(), latest: row.id, stage: action, version: 0,
      });
      continue;
    }
    const work = workByMessage.get(target);
    if (!work || !action) continue;
    if (action === 'apply') {
      if (work.stage !== 'offer' || target !== work.root || actor === work.creator || work.applications.has(actor)) continue;
      work.applications.set(actor, row);
      workByMessage.set(row.id, work);
      continue;
    }
    if (action === 'assign') {
      if (actor !== work.creator || work.stage !== 'offer') continue;
      const applicant = [...work.applications].find(([, message]) => message.id === target);
      if (!applicant) continue;
      work.assignee = applicant[0];
      work.assigneeName = applicant[1].authorName;
    } else {
      if (target !== work.latest) continue;
      if (action === 'deliver') {
        if (actor !== work.assignee || (work.stage !== 'assign' && work.stage !== 'revise')) continue;
        work.version++;
      } else if (actor !== work.creator || work.stage !== (action === 'publish' ? 'accept' : 'deliver')) continue;
    }
    work.latest = row.id;
    work.stage = action;
    workByMessage.set(row.id, work);
  }
  for (const work of new Set(workByMessage.values())) {
    const { stage, version, root, creator, latest, applications, title, assigneeName } = work;
    const next: HandoffAction[] = [];
    if (stage === 'offer') {
      if (creator === self) {
        for (const { id } of applications.values()) rows.set(id, { title, stage: 'apply', version, actions: ['assign'] });
      } else if (!applications.has(self)) next.push('apply');
    } else if ((stage === 'assign' || stage === 'revise') && self === work.assignee) next.push('deliver');
    else if (stage === 'deliver' && self === creator) next.push('accept', 'revise');
    else if (stage === 'accept' && self === creator) next.push('publish');
    rows.set(root, { title, stage, version, assigneeName, actions: [] });
    rows.set(latest, { title, stage, version, assigneeName, actions: next });
  }
  return rows;
}
