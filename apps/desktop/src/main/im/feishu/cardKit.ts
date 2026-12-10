import { createHash } from 'node:crypto';
import type { CardText, FeishuCard, FeishuCardAction, FeishuCardField, FeishuCardFields, FeishuCardRequest } from '@cindy/slack-hook-protocol';
import { FeishuApiError, rewriteCindySessionUrl, rewriteFeishuSessionLinks, type FeishuIM } from '@cindy/im';

type Element = Record<string, unknown>;
const streamElement = 'cindy_stream';
const tags = { input: 'input', select: 'select_static', multiSelect: 'multi_select_static', person: 'select_person',
  people: 'multi_select_person', date: 'date_picker', time: 'picker_time', datetime: 'picker_datetime', checkbox: 'checker' };
function fieldKey(card: FeishuCard, form: string, name: string) {
  const forms = card.forms ?? [];
  if (!name.startsWith('cindy_') && !forms.some(f => f.name === name || f.name !== form && f.fields.some(field => field.name === name))) return name;
  const group = forms.findIndex(f => f.name === form);
  return 'cindy_field_' + group + '_' + forms[group]!.fields.findIndex(f => f.name === name);
}
export function nativeFormFields(card: FeishuCard, action: FeishuCardAction, raw: Record<string, unknown>): FeishuCardFields | null {
  const form = card.forms?.find(f => f.name === action.form);
  const fields: FeishuCardFields = Object.create(null);
  for (const [key, original] of Object.entries(raw)) {
    const f = form?.fields.find(f => fieldKey(card, form.name, f.name) === key);
    if (!f) return null;
    let value = original;
    if (typeof value === 'string' && ['date', 'time', 'datetime'].includes(f.type)) value = value.replace(/ [+-](?:0\d|1[0-4])[0-5]\d$/, '');
    const person = (v: unknown) => typeof v === 'object' && v !== null && 'open_id' in v ? v.open_id : v;
    if (f.type === 'person') value = person(value);
    if (f.type === 'people' && Array.isArray(value)) value = value.map(person);
    if (typeof value !== 'string' && typeof value !== 'boolean' && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) return null;
    fields[f.name] = value;
  }
  return fields;
}
export function renderFeishuCard(
  card: FeishuCard,
  cardId: string,
  revision: number,
  streaming: boolean,
  consumed: string[] = [],
  status?: CardText,
  shareBaseUrl?: string | null,
) {
  const locales = new Set<string>();
  function text(t: CardText, tag = 'plain_text') {
    const map = (value: string) => (tag === 'markdown' ? rewriteFeishuSessionLinks(value, shareBaseUrl) : value);
    if (typeof t === 'string') return { tag, content: map(t) };
    const i18n = tag === 'markdown'
      ? Object.fromEntries(Object.entries(t.i18n).map(([locale, value]) => [locale, map(value)]))
      : t.i18n;
    Object.keys(i18n).forEach(locale => locales.add(locale));
    return { tag, content: map(t.text), i18n_content: i18n };
  }
  function field(form: string, f: FeishuCardField): Element {
    const component = { tag: tags[f.type], name: fieldKey(card, form, f.name), required: Boolean(f.required) };
    if (f.type === 'checkbox') return { ...component, text: text(f.label), checked: false };
    return { ...component, placeholder: text(f.label),
      ...(f.options ? { options: f.options.map(o => ({ value: o.value, text: text(o.label) })) } : {}) };
  }
  const elements: Element[] = [];
  const button = (a: FeishuCardAction) => ({
    tag: 'button', text: text(a.label), disabled: a.mode === 'once' && consumed.includes(a.name),
    ...(a.form ? { form_action_type: 'submit', name: ['cindy_form', cardId, revision, card.actions!.indexOf(a)].join('_') }
      : { behaviors: [{ type: 'callback', value: { id: 'cindy:card', cardId, revision, action: a.name } }] }),
  });
  if (card.markdown !== undefined || streaming) elements.push({ ...text(card.markdown ?? '', 'markdown'), element_id: streamElement });
  if (!streaming) {
    for (const l of card.links ?? []) {
      const url = rewriteCindySessionUrl(l.url, shareBaseUrl) ?? l.url;
      elements.push({ tag: 'button', text: text(l.label), behaviors: [{ type: 'open_url', default_url: url }] });
    }
    for (const a of card.actions ?? []) if (!a.form) elements.push(button(a));
    for (const f of card.forms ?? []) elements.push({ tag: 'form', name: f.name,
      elements: [...f.fields.map(v => field(f.name, v)), ...(card.actions ?? []).filter(a => a.form === f.name).map(button)] });
    if (status) elements.push(text(status, 'markdown'));
  }
  const header = card.title !== undefined ? { title: text(card.title) } : undefined;
  return { schema: '2.0', config: { update_multi: true, streaming_mode: streaming,
    ...(locales.size ? { locales: [...new Set(['zh_cn', ...locales])] } : {}) }, ...(header ? { header } : {}), body: { elements } };
}
export interface CardEntity {
  entityId?: string;
  messageId?: string;
  chatId?: string;
}
type Target = { chatId: string; replyTo?: string; thread?: boolean };
export async function applyCardKit(
  im: Pick<FeishuIM, 'callApi'> & { getShareBaseUrl?: () => string | null }, target: Target, state: CardEntity, req: FeishuCardRequest,
  save: () => Promise<void>, assertCurrent: () => void, consumed: string[], sequence: number,
) {
  const root = '/open-apis/cardkit/v1/cards';
  const shareBaseUrl = im.getShareBaseUrl?.() ?? null;
  const api: typeof im.callApi = async args => {
    assertCurrent();
    try {
      return await im.callApi(args);
    } catch (err) {
      if (args.path.startsWith(root) && err instanceof FeishuApiError && err.missingCardWritePermission) {
        throw new Error('CARD_PERMISSION_MISSING_PERSONAL_APP');
      }
      throw err;
    }
  };
  const native = (key: string, response: Record<string, unknown>) => {
    const v = (response.data as Record<string, unknown> | undefined)?.[key];
    if (typeof v !== 'string' || !v) throw new Error('CARD_PROVIDER_RECEIPT_MISSING');
    return v;
  };
  const json = (card: FeishuCard, streaming: boolean) => ({ type: 'card_json',
    data: JSON.stringify(renderFeishuCard(card, req.cardId, req.revision, streaming, consumed, undefined, shareBaseUrl)) });
  if (req.op === 'create') {
    if (!state.entityId) {
      state.entityId = native('card_id', await api({ path: root, method: 'POST', data: json(req.card, !!req.streaming) }));
      await save();
    }
    if (!state.messageId) {
      const content = JSON.stringify({ type: 'card', data: { card_id: state.entityId } });
      const message = { msg_type: 'interactive', content, uuid: req.operationId };
      const reply = target.replyTo;
      const res = await api(reply
        ? { path: '/open-apis/im/v1/messages/' + encodeURIComponent(reply) + '/reply', method: 'POST',
            data: { ...message, reply_in_thread: !!target.thread } }
        : { path: '/open-apis/im/v1/messages', method: 'POST',
            params: { receive_id_type: target.chatId.startsWith('ou_') ? 'open_id' : 'chat_id' },
            data: { ...message, receive_id: target.chatId } });
      state.messageId = native('message_id', res);
      const returnedChat = (res.data as { chat_id?: string } | undefined)?.chat_id;
      state.chatId = returnedChat || (target.chatId.startsWith('oc_') ? target.chatId : undefined);
      if (!state.chatId) {
        const sent = await api({ path: '/open-apis/im/v1/messages/' + encodeURIComponent(state.messageId), method: 'GET' });
        const chatId = (sent.data as { items?: { chat_id?: string }[] } | undefined)?.items?.[0]?.chat_id;
        if (!chatId) throw new Error('CARD_PROVIDER_RECEIPT_MISSING');
        state.chatId = chatId;
      }
      await save();
    }
    return;
  }
  if (!state.entityId || !state.messageId) throw new Error('CARD_UNAVAILABLE');
  const endpoint = root + '/' + encodeURIComponent(state.entityId);
  const seq = sequence;
  if (req.op === 'update') {
    await api({ path: endpoint, method: 'PUT', data: { card: json(req.card, false), sequence: seq, uuid: req.operationId } });
    return;
  }
  await api({ path: endpoint + '/elements/' + streamElement + '/content', method: 'PUT',
    data: { content: rewriteFeishuSessionLinks(req.text, shareBaseUrl), sequence: seq, uuid: req.operationId } });
  if (req.op === 'close') {
    await api({ path: endpoint + '/settings', method: 'PATCH', data: { sequence: seq + 1,
      uuid: createHash('sha256').update(req.operationId + '/close').digest('hex').slice(0, 32),
      settings: JSON.stringify({ config: { streaming_mode: false } }) } });
  }
}
