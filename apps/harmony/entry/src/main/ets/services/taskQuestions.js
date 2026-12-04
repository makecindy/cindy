import util from '@ohos.util';
import cryptoFramework from '@ohos.security.cryptoFramework';
import { askAnswerError, buildAskUserFollowUpIndex, findAskQuestionContextTarget,
  formatAsyncQuestionReplyDisplay, formatAsyncQuestionSupplement } from './protocol.generated';
import { questionAnswer, questionField } from './taskModel';

// Typing in a question changes the form, not its source in the loaded history window.
const historyWindows = new WeakMap();
function questionWindow(rows) {
  const cached = historyWindows.get(rows);
  if (cached) return cached;
  const context = rows.flatMap(row => row.rangeRows?.length ? row.rangeRows : [row]).map(row => ({
    id: row.id, clientId: row.clientId || row.id, role: row.role, toolUseId: row.toolKey,
    text: row.role === 'assistant' ? (row.messageText ?? row.title) : undefined, imageRefs: row.questionImages,
    askUserRequestId: row.questionHistory?.requestId
  }));
  const window = { context, historySources: new Map(), activeSources: new Map() };
  historyWindows.set(rows, window);
  return window;
}

export function questionHistoryLinks(rows, queued = [], originId) {
  if (!rows.some(row => row.questionHistory)) return rows;
  const { context, historySources } = questionWindow(rows);
  const index = buildAskUserFollowUpIndex(context, queued);
  return rows.map(row => {
    const receipt = row.questionHistory;
    if (!receipt) return row;
    if (!historySources.has(row)) {
      historySources.set(row, findAskQuestionContextTarget(context, { persistId: row.id, messageClientId: row.clientId,
        requestId: receipt.requestId, questions: receipt.items.map(item => item.definition ?? { question: item.label }) }));
    }
    const source = historySources.get(row) || undefined;
    const followUp = receipt.requestId ? index.get(receipt.requestId) : undefined;
    const origin = receipt.pending && row.id === originId;
    return source || followUp || origin || receipt.source || receipt.followUp || receipt.origin
      ? { ...row, questionHistory: { ...receipt, source, followUp, origin } } : row;
  });
}

export function pendingQuestionLinks(rows, cards) {
  if (!cards.some(card => card.kind === 'ask_user_question')) return cards;
  const { context, activeSources } = questionWindow(rows);
  return cards.map(card => {
    if (card.kind !== 'ask_user_question') return card;
    let cached = activeSources.get(card.id);
    if (!cached || cached.persistId !== card.persistId || cached.identity !== card.formIdentity) {
      const source = findAskQuestionContextTarget(context, { requestId: card.id, persistId: card.persistId,
        questions: card.questions.map(q => ({ question: q.label, options: q.options.map(o => ({
          label: o.label, description: o.detail, preview: o.preview
        })) })), isPending: true });
      cached = { identity: card.formIdentity, persistId: card.persistId, source };
      activeSources.set(card.id, cached);
    }
    return cached.source || card.source ? { ...card, source: cached.source || undefined } : card;
  });
}

export function followUpField(item, drafts) {
  return questionField(item.definition, drafts.find(draft => draft.key === item.key)?.value);
}

export function editFollowUp(receipt, drafts, key, value, select) {
  const item = receipt.items.find(item => item.key === key && item.status === 'unanswered');
  if (!item?.definition) return drafts;
  const edits = new Map(drafts.map(draft => [draft.key, draft.value]));
  questionAnswer({ questions: [item.definition] }, edits, key, value, select);
  return Array.from(edits, ([key, value]) => ({ key, value }));
}

function followUpAnswers(receipt, drafts) {
  if (!receipt?.canFollowUp || receipt.origin) return;
  const questions = [], answers = Object.create(null);
  for (const { key, definition, status } of receipt.items) {
    if (status !== 'unanswered' || !definition) continue;
    const value = drafts.find(draft => draft.key === key)?.value?.trim();
    if (!value || (definition.multiSelect && value === '[]')) continue;
    if (askAnswerError(definition, value)) return;
    questions.push(definition);
    answers[key] = value;
  }
  return questions.length ? { questions, answers } : undefined;
}

export function canSubmitFollowUp(receipt, drafts) {
  return !!followUpAnswers(receipt, drafts);
}

export function questionFollowUpInput(receipt, drafts) {
  const valid = followUpAnswers(receipt, drafts);
  if (!valid) return;
  const { questions, answers } = valid;
  const hash = cryptoFramework.createMd('SHA256');
  hash.updateSync({ data: new util.TextEncoder().encodeInto(formatAsyncQuestionSupplement(questions, answers)) });
  const digest = Array.from(hash.digestSync().data, b => b.toString(16).padStart(2, '0')).join('');
  return { id: 'question-reply:followup:' + (receipt.requestId || 'history') + ':' + digest,
    text: formatAsyncQuestionReplyDisplay(questions, answers),
    modelText: formatAsyncQuestionSupplement(questions, answers, { late: true }) };
}
