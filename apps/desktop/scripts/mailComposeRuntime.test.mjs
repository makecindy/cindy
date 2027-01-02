import assert from "node:assert/strict";
import fs from "node:fs";
import { URL } from "node:url";
import { webcrypto } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { test } from "vitest";
import { JSDOM } from 'jsdom';
import { isSyntheticTriggerText, syntheticTriggerKind } from "@cindy/maker-shared/synthetic-trigger";
import { parseMailCard, removeMailAttachment } from "@cindy/maker-shared/ghost-card-form";
import { MailCardService, renderMailCard } from "../src/main/cindy-brain/mailCards.ts";
import { GhostCardService } from "../src/main/cindy-brain/cardService.ts";
import { sanitizeGhostCardHtml } from "../src/main/cindy-brain/cardSanitizer.ts";

const source = fs.readFileSync(new URL("../src/main/cindy-brain/runtime/mailComposeRuntime.js", import.meta.url), "utf8");
const copy = (value) => JSON.parse(JSON.stringify(value));
const { DOMParser } = new JSDOM('').window;

function fixture({
  providerName = "QQ 邮箱",
  draftStorage = "server",
  shape = "imap",
  write,
  read,
  remove,
  selectAccount,
  appContext,
  supportsDelete = true,
  replyParent,
  readReplyQuote,
  autoSend = true,
  acceptCard = true,
  richText = false,
  allowCardRead = true,
  initialKv = {},
  initialCards = {},
  kvMaxBytes = Number.POSITIVE_INFINITY,
  recordLimits,
  continueAgent,
  sendCard,
  beforeLock,
} = {}) {
  let kv = copy(initialKv),
    hostRecordDoc = null,
    revision = 1,
    timerId = 0,
    clock = 100000,
    flow;
  let hostMessageHandler;
  let loseNextMutateResponse = false;
  let failNextCardPersist = false;
  let failNextRecordRead = false;
  let failReadAfterLostResponse = false;
  const cards = [],
    receipts = [],
    continuations = [],
    writes = [],
    reads = [],
    deletes = [],
    timers = new Map(),
    locks = new Map();
  const readRenderedCard = (callId) => {
    const stored = cards.findLast(c => c.draft && c.callId === callId);
    let draft = stored ? copy(stored.draft) : initialCards[callId] ? copy(initialCards[callId]) : null;
    if (!draft) return null;
    if (stored) {
      for (const update of cards.slice(cards.indexOf(stored) + 1)) {
        if (update.callId === callId && update.statusOnly) {
          const next = copy(update.statusOnly);
          draft = { ...draft, status: next.status, state: next.state };
          if (next.continueLabel) draft.continueLabel = next.continueLabel;
          else delete draft.continueLabel;
          if (next.pendingSend) draft.pendingSend = next.pendingSend;
          else delete draft.pendingSend;
          if (next.cancelLabel) draft.cancelLabel = next.cancelLabel;
          else delete draft.cancelLabel;
        }
      }
    }
    const parsed = parseMailCard(draft);
    if (!parsed) return null;
    return { callId, ghostId: 'mail-plugin', sessionId: 'sess', html: renderMailCard(parsed), height: 100, v: 2 };
  };
  const mailCardHost = new MailCardService({
    cards: new GhostCardService({
      hasCardSlot: () => false,
      sanitize: sanitizeGhostCardHtml,
      persist: async () => {},
      broadcast: () => {},
    }),
    read: async callId => readRenderedCard(callId),
    list: async () => [],
    persist: async () => {},
    broadcast: () => {},
    records: {
      readStrict: () => (hostRecordDoc ? copy(hostRecordDoc) : null),
      write: (_id, doc) => { hostRecordDoc = copy(doc); },
      remove: () => { hostRecordDoc = null; },
    },
    legacyKv: {
      readStrict: () => copy(kv),
      write: (_id, value) => {
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text, "utf8") > kvMaxBytes) throw new Error("KV_TOO_LARGE");
        kv = JSON.parse(text);
      },
    },
    recordLimits,
  });
  let current = {
    status: "read_back",
    draftId: "logical-draft",
    fingerprint: "revision-1",
    locator:
      shape === "imap"
        ? { folder: "草稿箱", uid: 42, uidValidity: "700" }
        : { id: "native-draft" },
    headers: {
      ...(replyParent ? { "in-reply-to": replyParent } : {}),
      from: "self@example.test",
      to: "David <david@example.test>",
      cc: "",
      bcc: "",
      subject: "Meeting",
    },
    editor: { editable: true, body: "Original", quote: "", ...(richText ? { format: 'html', bodyHtml: '<p style="color:red">Original</p>', quoteHtml: '' } : {}) },
    attachments: [],
  };
  const account = {
    ok: true,
    accountId: "account-a",
    accountEmail: "self@example.test",
  };
  const context = createContext({
    DOMParser,
    crypto: webcrypto,
    TextEncoder,
    Date: class extends Date { static now() { return clock; } },
    setTimeout(fn, delay) {
      const id = ++timerId;
      if (delay === 10000 && autoSend) queueMicrotask(fn);
      else timers.set(id, { fn, at: clock + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    navigator: {
      locks: {
        request(name, fn) {
          const start = () => {
            const next = (locks.get(name) || Promise.resolve()).then(fn);
            locks.set(
              name,
              next.catch(() => {}),
            );
            return next;
          };
          return beforeLock ? beforeLock(name, fn).then(start) : start();
        },
      },
    },
    async fetch(url, options = {}) {
      if (url === "/app-context") {
        if (appContext) await appContext();
        return {
          ok: true,
          json: async () => ({ context: { locale: "zh-CN" } }),
        };
      }
      assert.equal(url, "/kv");
      if (options.method === "PUT") {
        if (Buffer.byteLength(options.body, "utf8") > kvMaxBytes) {
          return { ok: false, status: 413, json: async () => ({ error: "KV_TOO_LARGE" }) };
        }
        kv = JSON.parse(options.body);
      }
      return { ok: true, json: async () => copy(kv) };
    },
    cindy: {
      onHostMessage(handler) { hostMessageHandler = handler; },
      async send(card) {
        if (sendCard) {
          const overridden = await sendCard(card);
          if (overridden !== undefined) return overridden;
        }
        if (card.type === 'card-action-ack') {
          receipts.push(copy(card));
          return { ok: true };
        }
        if (card.type === 'mail-draft-records') {
          if (card.op === 'read' && failNextRecordRead) {
            failNextRecordRead = false;
            throw new Error('record read unavailable');
          }
          const response = mailCardHost.handleRecords('mail-plugin', copy(card), () => true);
          if (loseNextMutateResponse && card.op === 'mutate') {
            loseNextMutateResponse = false;
            if (failReadAfterLostResponse) failNextRecordRead = true;
            throw new Error('record response lost');
          }
          return response;
        }
        if (card.type === 'mail-draft-read') {
          const stored = cards.findLast(c => c.draft && c.callId === card.callId);
          if (!stored || !allowCardRead) return { ok: false };
          const draft = copy(stored.draft);
          for (const update of cards.slice(cards.indexOf(stored) + 1)) {
            if (update.callId === card.callId && update.statusOnly) Object.assign(draft, copy(update.statusOnly));
          }
          return { ok: true, draft };
        }
        if (failNextCardPersist && card.type === 'mail-draft-update') {
          failNextCardPersist = false;
          return { ok: true };
        }
        cards.push(copy(card));
        return { ok: acceptCard || !(card.statusOnly?.pendingSend || card.draft?.pendingSend) };
      },
      agent: {
        async run(event) {
          continuations.push(copy(event));
          if (continueAgent) return continueAgent(copy(event), continuations.length);
          return { ok: true };
        },
      },
    },
  });
  runInContext(source, context);
  const adapter = {
    providerName,
    ...(readReplyQuote ? { readReplyQuote } : {}),
    draftStorage,
    richText,
    ...(supportsDelete ? { async deleteDraft(request) {
      deletes.push(copy(request));
      assert.deepEqual(copy(request.record.locator), current.locator);
      return remove ? remove(request) : { ok: true, data: { deleted: true, draftId: current.draftId } };
    } } : {}),
    async selectAccount(id) {
      if (selectAccount) {
        const result = await selectAccount(id);
        if (result) return result;
      }
      return id === account.accountId
        ? account
        : { ok: false, message: "账号不存在" };
    },
    async readDraft({ record, sourceCallId }) {
      reads.push({ record: copy(record), sourceCallId });
      if (read) {
        const result = await read();
        if (result) return result;
      }
      return { ok: true, data: { readBack: copy(current) } };
    },
    async writeDraft(request) {
      writes.push(copy(request));
      if (write) {
        const result = await write(request, writes.length);
        if (result) return result;
      }
      if (request.record.fingerprint !== current.fingerprint)
        return { ok: false, execution: 'not_executed', stale: copy(current), message: 'Changed' };
      assert.deepEqual(copy(request.record.locator), current.locator);
      assert.equal(request.record.fingerprint, current.fingerprint);
      if (request.send)
        return {
          ok: true,
          data: {
            sent: true,
            receipt:
              shape === "graph"
                ? { accepted: true, delivery_confirmed: false, status: 202 }
                : {
                    message_id: "<sent@example.test>",
                    accepted: ["david@example.test"],
                    rejected: [],
                  },
          },
        };
      current = {
        ...current,
        fingerprint: "revision-" + ++revision,
        locator:
          shape === "imap"
            ? { ...current.locator, uid: current.locator.uid + 1 }
            : current.locator,
        headers: {
          ...current.headers,
          ...Object.fromEntries(
            ["to", "cc", "bcc", "subject"].map((name) => [
              name,
              request.fields[name],
            ]),
          ),
        },
        editor: {
          ...current.editor,
          body: request.fields.body,
          quote: request.fields.quote,
          ...(richText ? { bodyHtml: request.fields.bodyHtml, quoteHtml: request.fields.quoteHtml } : {}),
        },
        ...(richText ? { attachments: [
          ...JSON.parse(request.fields.attachmentItems),
          ...request.attachments.map(({ filename, bytes, contentId }, index) => ({
            key: `part-${revision}-${index}`, filename, bytes, contentId,
          })),
        ] } : {}),
      };
      return { ok: true, data: { readBack: copy(current) } };
    },
  };
  function restart() {
    timers.clear();
    flow = context.cindyMail.register(adapter);
  }
  restart();
  const values = () => ({
    to: current.headers.to,
    cc: current.headers.cc,
    bcc: current.headers.bcc,
    subject: current.headers.subject,
    body: current.editor.body,
    quote: current.editor.quote,
    ...(richText ? { bodyHtml: current.editor.bodyHtml, quoteHtml: current.editor.quoteHtml, attachmentItems: JSON.stringify(current.attachments) } : {}),
  });
  const action = (operation) => {
    const card = cards.findLast((card) => card.draft);
    return `mail:${operation}:${card.draft.key}`;
  };
  return {
    cards,
    receipts,
    continuations,
    writes,
    reads,
    deletes,
    values,
    cardValues: () => Object.fromEntries(cards.findLast(c => c.draft).draft.fields.map(f => [f.name, f.value])),
    action,
    restart,
    current: () => copy(current),
    kv: () => copy(kv),
    records: () => copy(hostRecordDoc?.records ?? {}),
    loseNextRecordMutateResponse: () => { loseNextMutateResponse = true; },
    failReadAfterLostResponse: () => { failReadAfterLostResponse = true; },
    failNextCardPersist: () => { failNextCardPersist = true; },
    relocate: () => {
      current.locator = { ...current.locator, uid: current.locator.uid + 10 };
    },
    externalEdit: (fields = {}) => {
      current.fingerprint = 'external-' + ++revision;
      for (const [name, value] of Object.entries(fields)) {
        if (name === 'attachments') current.attachments = value;
        else if (name in current.headers) current.headers[name] = value;
        else current.editor[name] = value;
      }
    },
    present: (extra, callId = 'card-call') =>
      flow.present({ callId }, account, { ...copy(current), ...extra }),
    tool: (operation, extra = {}) =>
      flow.beforeTool({
        operation,
        account: account.accountId,
        draftId: current.draftId,
        readOnly: false,
        sourceCallId: "agent-call",
        ...extra,
      }),
    resolve: () => flow.resolveDraft(account.accountId, current.draftId),
    card: (operation, fields = values(), extra = {}) =>
      flow.handleCard({
        actionId: action(operation),
        callId: "card-call",
        userActionToken: "host-click-token",
        formChange: operation === "change",
        formValues: fields,
        ...extra,
      }),
    hostMessage: (message) => hostMessageHandler(message),
    waitCountdown: async () => {
      for (let i = 0; i < 300 && ![...timers.values()].some(t => t.at === clock + 10000); i++) await Promise.resolve();
      assert.ok([...timers.values()].some(t => t.at === clock + 10000), "countdown armed");
    },
    advance: async (ms) => {
      clock += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); await timer.fn(); }
    },
    flush: async () => {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        await timer.fn();
      }
    },
  };
}

for (const providerName of ['Gmail', 'QQ 邮箱']) test(providerName + ': unchanged reads keep the existing card until an update is ready', async () => {
  const f = fixture({ providerName, richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const read = await f.tool('get');
  assert.equal(read.data.readBack.editor.body, 'Original');
  assert.equal(f.cards.length, 1);
  assert.equal(await f.tool('update'), null);
  assert.equal(f.cards.length, 1);
  f.externalEdit({ body: 'Updated text', bodyHtml: '', format: 'text' });
  await f.present();
  assert.equal(f.cards.length, 2);
  assert.notEqual(f.cards.at(-1).draft.key, key);
  assert.equal(f.cards.at(-1).draft.fields.find(f => f.name === 'body').value, 'Updated text');
  assert.equal(f.writes.length, 0);
});
test('a draft read in another task still presents its own card', async () => {
  const f = fixture({ allowCardRead: false });
  await f.present();
  await f.tool('get');
  assert.equal(f.cards.length, 2);
  assert.equal(f.cards.at(-1).callId, 'agent-call');
});

for (const quote of ['Updated <quote>\nSecond line', '']) test('editing the plain quote updates or clears its HTML alternative: ' + JSON.stringify(quote), async () => {
  const f = fixture({ richText: true });
  f.externalEdit({ quote: 'Original quote', quoteHtml: '<blockquote><b>Original quote</b></blockquote>' });
  await f.present();
  const values = f.values();
  await f.card('change', { ...values, quote: 'Intermediate' });
  await f.card('change', { ...values, quote });
  assert.ok((await f.tool('send')).ok);
  const sent = f.writes.find(x => x.send).fields;
  assert.equal(sent.quote, quote);
  assert.equal(sent.quoteHtml, quote ? '<div>Updated &lt;quote&gt;<br>Second line</div>' : '');
});
test('an omitted quote is visible and can be restored without sending; an intentional removal stays removed', async () => {
  const original = { quote: '\n\nSender wrote:\n> Original', quoteHtml: '<blockquote>Original</blockquote>' };
  const lookups = [];
  const f = fixture({ richText: true, replyParent: '<parent@example.test>',
    readReplyQuote: async request => { lookups.push(request); return original; } });
  await f.present();
  const card = () => f.cards.findLast(c => c.draft).draft;
  assert.match(card().fields.find(field => field.name === 'quote').label, /未附原文/);
  assert.ok(card().addQuoteLabel);
  assert.equal(lookups.length, 0);
  await f.card('quote', { ...f.values(), body: 'Edited here', bodyHtml: '<p>Edited here</p>' });
  await f.tool('get');
  assert.equal(lookups.length, 1);
  assert.equal(f.current().editor.quoteHtml, original.quoteHtml);
  assert.equal(f.current().editor.body, 'Edited here');
  assert.match(card().fields.find(field => field.name === 'quote').label, /已附原文/);
  assert.equal(f.writes.some(w => w.send), false);
  await f.card('change', { ...f.values(), quote: '', quoteHtml: '' });
  assert.ok((await f.tool('send')).ok);
  assert.equal(f.writes.filter(w => w.send).length, 1);
  assert.equal(f.writes.at(-1).fields.quoteHtml, '');
  assert.equal(lookups.length, 1);
});

test('an empty or unavailable optional original leaves pending card edits and a later explicit send usable', async () => {
  for (const lookup of [async () => null, async () => { throw new Error('offline'); }]) {
    const f = fixture({ richText: true, replyParent: '<parent@example.test>', readReplyQuote: lookup });
    await f.present();
    await f.card('quote', { ...f.values(), body: 'Keep my edit', bodyHtml: '<p>Keep my edit</p>' });
    assert.match(f.cards.at(-1).statusOnly.status, /原邮件/);
    await f.flush();
    assert.equal(f.current().editor.body, 'Keep my edit');
    assert.deepEqual(f.writes.map(w => w.send), [false]);
    assert.ok((await f.tool('send')).ok);
    assert.deepEqual(f.writes.map(w => w.send), [false, true]);
    assert.equal(f.writes.at(-1).fields.quote, '');
  }
});

test('a newly requested missing quote is saved and verified before the shared send countdown', async () => {
  const original = { quote: '\n\nSender wrote:\n> Source', quoteHtml: '<blockquote>Source</blockquote>' };
  const f = fixture({ richText: true, replyParent: '<parent@example.test>', readReplyQuote: async () => original });
  await f.present({ replyQuoteExpected: true });
  assert.ok((await f.tool('send')).ok);
  assert.deepEqual(f.writes.map(w => w.send), [false, true]);
  assert.equal(f.writes.at(-1).fields.quote, original.quote);
  assert.ok(f.cards.some(c => c.draft?.pendingSend || c.statusOnly?.pendingSend));
});

for (const losesAgain of [false, true]) test('a confirmed save that drops the quote is repaired only once: ' + losesAgain, async () => {
  const f = fixture({ richText: true, write: (request, number) => {
    if (request.send || (number > 1 && !losesAgain)) return;
    f.externalEdit({ body: request.fields.body, bodyHtml: request.fields.bodyHtml, quote: '', quoteHtml: '' });
    return { ok: true, data: { readBack: f.current() } };
  } });
  f.externalEdit({ quote: '\nPrior text', quoteHtml: '<b>Prior text</b>' });
  await f.present();
  await f.card('change', { ...f.values(), body: 'Edited', bodyHtml: '<div>Edited</div>' });
  const result = await f.tool('send');
  assert.equal(result.ok, !losesAgain);
  assert.equal(f.writes.filter(w => !w.send).length, 2);
  assert.equal(f.writes.filter(w => w.send).length, losesAgain ? 0 : 1);
  assert.equal(f.cards.some(c => Boolean(c.draft?.pendingSend || c.statusOnly?.pendingSend)), !losesAgain);
});

test('a provider that keeps reintroducing intentionally removed history cannot send it', async () => {
  const f = fixture({ richText: true, write: request => {
    if (!request.send) return { ok: true, data: { readBack: f.current() } };
  } });
  f.externalEdit({ quote: 'Prior text', quoteHtml: '<blockquote>Prior text</blockquote>' });
  await f.present();
  await f.card('change', { ...f.values(), quote: '', quoteHtml: '' });
  assert.equal((await f.tool('send')).ok, false);
  assert.deepEqual(f.writes.map(w => w.send), [false, false]);
  assert.ok(!f.cards.some(c => c.draft?.pendingSend || c.statusOnly?.pendingSend));
});

test('an adapter can return a custom quote inside the verified body without duplicating it on send', async () => {
  const f = fixture({ richText: true, write: request => {
    if (request.send) return;
    f.externalEdit({ body: request.fields.body + request.fields.quote, bodyHtml: request.fields.bodyHtml + request.fields.quoteHtml, quote: '', quoteHtml: '' });
    return { ok: true, data: { readBack: f.current() } };
  } });
  f.externalEdit({ quote: 'Custom history', quoteHtml: '<div>Custom history</div>' });
  await f.present();
  await f.card('change', { ...f.values(), subject: 'Edited' });
  assert.ok((await f.tool('send')).ok);
  assert.deepEqual(f.writes.map(w => w.send), [false, true]);
  assert.equal(f.writes.at(-1).fields.quote, 'Custom history');
  assert.equal(f.current().editor.body.split('Custom history').length, 2);
});

test('editing other fields preserves authored HTML quotes byte for byte', async () => {
  const f = fixture({ richText: true });
  const quoteHtml = '<blockquote style="color:red"><b>Original quote</b></blockquote>';
  f.externalEdit({ quote: 'Original quote', quoteHtml });
  await f.present();
  await f.card('change', { ...f.values(), subject: 'New subject' });
  assert.ok((await f.tool('send')).ok);
  assert.equal(f.writes.find(x => x.send).fields.quoteHtml, quoteHtml);
});

for (const providerName of ['Gmail', 'QQ 邮箱']) test(providerName + ': shared formatting repairs quoted documents before preview/save/send', async () => {
  const f = fixture({ providerName, richText: true });
  f.externalEdit({
    quote: '\nOriginal message',
    quoteHtml: '<br><br><div class="gmail_quote"><div>Sender wrote:</div><blockquote><!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body style="font-family:Georgia;background:#eee"><table width="600"><tr><td><img src="cid:card@test" width="544">原文</td></tr></table></body></html></blockquote></div>',
    attachments: [{ key: 'image-key', filename: 'image-1', mimeType: 'image/png', bytes: 123, contentId: 'card@test' }],
  });
  await f.present();
  const shown = Object.fromEntries(f.cards.findLast(c => c.draft).draft.fields.map(x => [x.name, x.value]));
  assert.doesNotMatch(shown.quoteHtml, /<!doctype|<\/?(?:html|head|body)\b/i);
  const doc = new DOMParser().parseFromString(shown.quoteHtml, 'text/html');
  assert.equal(doc.querySelector('blockquote [style]')?.style.fontFamily, 'Georgia');
  assert.equal(doc.querySelector('img')?.getAttribute('src'), 'cid:card@test');
  assert.equal(doc.querySelector('table')?.getAttribute('width'), '600');
  assert.equal(JSON.parse(shown.attachmentItems)[0].filename, 'image-1.png');
  assert.ok((await f.tool('send')).ok);
  assert.equal(f.writes.filter(x => !x.send).length, 1);
  assert.equal(f.writes.find(x => x.send).fields.quoteHtml, shown.quoteHtml);
  assert.equal(f.current().editor.quoteHtml, shown.quoteHtml);
});

test('shared send blocks broken inline images and permits an explicit correction', async () => {
  const f = fixture({ richText: true });
  f.externalEdit({ bodyHtml: '<p>Hello<img src="cid:missing@test"></p>' });
  await f.present();
  const blocked = await f.tool('send');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.execution, 'not_executed');
  assert.equal(f.writes.length, 0);
  assert.equal(await f.tool('update'), null);
  await f.card('change', { ...f.values(), bodyHtml: '<p>Hello</p>' });
  assert.ok((await f.tool('send')).ok);
});

test('shared formatting derives missing plain text and replaces a preview URL with its attachment CID', async () => {
  const f = fixture({ richText: true });
  f.externalEdit({ body: '', bodyHtml: '<html><body style="color:red"><p>Hello</p><p>World<img src="cindy-media://image"></p></body></html>',
    attachments: [{ key: 'image', filename: 'photo.png', mimeType: 'image/png', bytes: 123, contentId: 'photo@test', previewUrl: 'cindy-media://image' }] });
  await f.present();
  assert.ok((await f.tool('send')).ok);
  const sent = f.writes.find(x => x.send).fields;
  assert.match(sent.body, /Hello\n+World/);
  assert.match(sent.bodyHtml, /src="cid:photo@test"/);
  assert.doesNotMatch(sent.bodyHtml, /cindy-media:/);
});

for (const name of ['bodyHtml', 'quoteHtml']) for (const syntax of ['css', 'srcset'])
  for (const url of ['cid:missing@test', 'file:///private/image.png'])
    test(`shared send validates ${name} ${syntax} image ${url}`, async () => {
      const f = fixture({ richText: true });
      f.externalEdit({ [name]: syntax === 'css'
        ? `<style>.photo { background-image:url('${url}') }</style><p class="photo">Photo</p>`
        : `<picture><source srcset="https://example.test/photo.png 1x, ${url} 2x"><img src="https://example.test/photo.png"></picture>` });
      await f.present();
      if (name === 'bodyHtml') {
        const result = await f.tool('send');
        assert.equal(result.ok, false);
        assert.equal(result.execution, 'not_executed');
      } else await f.card('send', Object.fromEntries(f.cards.findLast(c => c.draft).draft.fields.map(x => [x.name, x.value])));
      assert.equal(f.writes.length, 0);
    });

test('a rejected card send reports its error without waiting for the countdown', async () => {
  const f = fixture({ richText: true, autoSend: false });
  f.externalEdit({ bodyHtml: '<p>Invalid image <img src="cid:missing@test"></p>' });
  await f.present();
  const clickId = 'send-click-0001';
  const fields = Object.fromEntries(f.cards.findLast(card => card.draft).draft.fields.map(field => [field.name, field.value]));
  await f.card('send', fields, { clickId });
  assert.equal(f.writes.length, 0);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].clickId, clickId);
  assert.equal(f.receipts[0].status, 'rejected');
  assert.ok(f.receipts[0].note);
  await f.card('send', fields);
  assert.equal(f.receipts.length, 1);
});

test('Send now answers its own click after the provider refuses the send', async () => {
  const note = 'Provider refused sending';
  const f = fixture({ autoSend: false, write: request => request.send
    ? { ok: false, execution: 'not_executed', message: note } : undefined });
  await f.present();
  const queued = f.card('send');
  await f.waitCountdown();
  await f.card('now', f.values(), { clickId: 'send-now-click' });
  await queued;
  assert.deepEqual(f.receipts, [{ type: 'card-action-ack', clickId: 'send-now-click', status: 'rejected', note }]);
});

test('shared formatting preserves styles and srcset descriptors while reconnecting image bytes', async () => {
  const f = fixture({ richText: true });
  const html = '<style>.photo{background:url("cindy-media://image")}</style><picture><source srcset="data:image/png;base64,AAAA 1x, cindy-media://image 2x"><img src="cid:photo@test"></picture>';
  f.externalEdit({ bodyHtml: html, quoteHtml: html,
    attachments: [{ key: 'image', filename: 'photo.png', mimeType: 'image/png', bytes: 123, contentId: 'photo@test', previewUrl: 'cindy-media://image' }] });
  await f.present();
  const shown = Object.fromEntries(f.cards.findLast(c => c.draft).draft.fields.map(x => [x.name, x.value]));
  for (const name of ['bodyHtml', 'quoteHtml']) {
    assert.doesNotMatch(shown[name], /cindy-media:/);
    const doc = new DOMParser().parseFromString(shown[name], 'text/html');
    assert.match(doc.querySelector('style').textContent, /url\("cid:photo@test"\)/);
    assert.equal(doc.querySelector('source').getAttribute('srcset'), 'data:image/png;base64,AAAA 1x, cid:photo@test 2x');
  }
  assert.ok((await f.tool('send')).ok);
  for (const name of ['bodyHtml', 'quoteHtml']) assert.equal(f.writes.find(x => x.send).fields[name], shown[name]);
});

test('a provider that reintroduces malformed HTML cannot proceed to sending', async () => {
  const f = fixture({ richText: true, write: request => {
    if (request.send) return;
    return { ok: true, data: { readBack: { ...request.readBack, fingerprint: 'saved-but-unformatted',
      editor: { ...request.readBack.editor, body: 'Changed', bodyHtml: '<html><body><p>Changed</p></body></html>' } } } };
  } });
  await f.present();
  await f.card('change', { ...f.values(), body: 'Changed', bodyHtml: '<p>Changed</p>' });
  const result = await f.tool('send');
  assert.equal(result.ok, false);
  assert.equal(result.format, true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].send, false);
});

test('formatting never restores text intentionally cleared in the plain editor', async () => {
  const f = fixture({ richText: true });
  f.externalEdit({ format: 'text' });
  await f.present();
  await f.card('change', { ...f.values(), body: '' });
  await f.flush();
  assert.equal(f.writes[0].fields.body, '');
});

for (const [providerName, shape] of [
  ["Gmail", "api"],
  ["QQ 邮箱", "imap"],
  ["163 邮箱", "imap"],
  ["iCloud Mail", "imap"],
  ["Yahoo Mail", "imap"],
  ["Outlook", "graph"],
]) {
  test(
    providerName +
      " adapter: edits, model read, card/model send race and receipt share one draft",
    async () => {
      const f = fixture({ providerName, shape });
      assert.equal(await f.present(), true);
      const fields = {
        ...f.values(),
        body: "Latest edit",
        cc: "copy@example.test",
      };
      await f.card("change", fields);
      assert.equal(f.writes.length, 0);
      const read = await f.tool("get");
      assert.equal(read.data.readBack.editor.body, fields.body);
      assert.equal(read.data.readBack.headers.cc, fields.cc);
      assert.equal(f.writes.length, 1);
      assert.equal((await f.resolve()).draftId, "logical-draft");
      if (shape === "imap") assert.equal((await f.resolve()).locator.uid, 43);
      await Promise.all([f.tool("send"), f.card("send", fields)]);
      assert.equal(f.writes.filter((request) => request.send).length, 1);
      const repeated = await f.tool("send");
      assert.equal(repeated.data.alreadySent, true);
      if (shape === "graph")
        assert.deepEqual(copy(repeated.data.receipt), {
          accepted: true,
          delivery_confirmed: false,
          status: 202,
        });
      else
        assert.deepEqual(copy(repeated.data.receipt.accepted), [
          "david@example.test",
        ]);
      assert.doesNotMatch(JSON.stringify(f.kv()), /Latest edit|copy@example/);
      assert.doesNotMatch(JSON.stringify(f.records()), /Latest edit|copy@example/);
      assert.ok(
        f.cards.some((card) => card.draft?.status.includes("已同步到 " + providerName)),
      );
    },
  );
}

test("an external locator change with identical content is adopted on read", async () => {
  const f = fixture();
  await f.present();
  f.relocate();
  await f.tool("get");
  assert.equal((await f.resolve()).locator.uid, 52);
  assert.equal((await f.tool("send")).ok, true);
  assert.equal(f.writes[0].record.locator.uid, 52);
});

test("card send alone continues with the provider receipt; model send does not start another turn", async () => {
  for (const entry of ["card", "model"]) {
    const f = fixture({ providerName: "Outlook", shape: "graph" });
    await f.present();
    if (entry === "card") await f.card("send");
    else await f.tool("send");
    assert.equal(f.continuations.length, entry === "card" ? 1 : 0);
    if (entry === "card") {
      assert.equal(f.continuations[0].userActionToken, "host-click-token");
      assert.equal(f.continuations[0].event.provider, "Outlook");
      assert.equal(f.continuations[0].event.receipt.delivery_confirmed, false);
      const request = f.continuations[0];
      const prompt = request.promptTemplate.replace(/\{\{user_message\}\}|\{\{event_json\}\}/g,
        key => key === "{{user_message}}" ? request.userMessage : JSON.stringify(request.event));
      assert.equal(isSyntheticTriggerText(prompt), true);
      assert.equal(syntheticTriggerKind(prompt), "generic");
      assert.ok(prompt.includes(JSON.stringify(request.event)));
      assert.ok(prompt.includes("不要重复发送"));
    }
  }
});

test("local storage is labeled honestly and still flushes edits before send", async () => {
  const f = fixture({
    providerName: "SMTP",
    draftStorage: "local",
    shape: "local",
  });
  await f.present();
  await f.card("change", { ...f.values(), body: "Local edit" });
  await f.flush();
  assert.ok(f.cards.at(-1).draft.status.includes("已保存到本地草稿"));
  assert.equal(
    f.cards.some((card) => /已同步到|正在同步到/.test(card.draft?.status)),
    false,
  );
  await f.tool("send");
  assert.equal(f.writes.at(-1).fields.body, "Local edit");
});

test('mailbox autosave waits for two idle seconds while publishing local edits immediately', async () => {
  const f = fixture({ write: async () => {
    assert.equal(f.cards.at(-1).draft.state, 'syncing');
  } });
  await f.present();
  await f.card('change', { ...f.values(), body: 'First' });
  await f.advance(1500);
  await f.card('change', { ...f.values(), body: 'Latest' });
  const pending = f.cards.at(-1).draft;
  assert.equal(pending.fields.find(field => field.name === 'body').value, 'Latest');
  assert.equal(pending.state, 'draft');
  assert.equal(pending.status, '修改已保留，等待同步');
  await f.advance(1999);
  assert.equal(f.writes.length, 0);
  await f.advance(1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.current().editor.body, 'Latest');
  assert.equal(f.cards.at(-1).draft.state, 'draft');
  assert.ok(f.cards.at(-1).draft.status.includes('已同步到'));
});

test('typing during an autosave gets a new idle period instead of an immediate second write', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ write: async (_, number) => {
    if (number === 1) { started(); await wait; }
  } });
  await f.present();
  await f.card('change', { ...f.values(), body: 'First' });
  const saving = f.advance(2000);
  await ready;
  await f.card('change', { ...f.values(), body: 'Still typing' });
  release();
  await saving;
  assert.equal(f.writes.length, 1);
  assert.equal(f.current().editor.body, 'First');
  assert.equal(f.cards.at(-1).draft.status, '修改已保留，等待同步');
  await f.advance(1999);
  assert.equal(f.writes.length, 1);
  await f.advance(1);
  assert.equal(f.writes.length, 2);
  assert.equal(f.current().editor.body, 'Still typing');
});

test('explicit send flushes pending edits without waiting for the autosave timer', async () => {
  const f = fixture();
  await f.present();
  await f.card('change', { ...f.values(), body: 'Ready to send' });
  assert.equal(f.writes.length, 0);
  assert.equal((await f.tool('send')).ok, true);
  assert.deepEqual(f.writes.map(request => [request.send, request.fields.body]), [
    [false, 'Ready to send'], [true, 'Ready to send'],
  ]);
  await f.advance(2000);
  assert.equal(f.writes.length, 2);
});

test('an autosave queued behind a slow write cannot bypass newer typing debounce', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ write: async (_, number) => {
    if (number === 1) { started(); await wait; }
  } });
  await f.present();
  await f.card('change', { ...f.values(), body: 'First' });
  const saving = f.advance(2000);
  await ready;
  await f.card('change', { ...f.values(), body: 'Second' });
  const queued = f.advance(2000);
  await f.card('change', { ...f.values(), body: 'Third' });
  release();
  await Promise.all([saving, queued]);
  assert.equal(f.writes.length, 1);
  await f.advance(1999);
  assert.equal(f.writes.length, 1);
  await f.advance(1);
  assert.equal(f.writes.length, 2);
  assert.equal(f.current().editor.body, 'Third');
});

test("a newer edit during IMAP save is saved to the replacement UID before send", async () => {
  let release, started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const f = fixture({
    write: async (_, number) => {
      if (number === 1) {
        started();
        await wait;
      }
    },
  });
  await f.present();
  await f.card("change", { ...f.values(), body: "First" });
  const saving = f.flush();
  await ready;
  await f.card("change", { ...f.values(), body: "Newest" });
  const sending = f.tool("send");
  release();
  await saving;
  assert.equal((await sending).ok, true);
  assert.deepEqual(
    f.writes.map((request) => request.record.locator.uid),
    [42, 43, 44],
  );
  assert.equal(f.writes.at(-1).fields.body, "Newest");
});

test("unknown/malformed send receipts never retry, including after a plugin restart", async () => {
  for (const write of [
    async () => {
      throw new Error("lost transport");
    },
    async () => ({ ok: true, data: {} }),
  ]) {
    const f = fixture({ write });
    await f.present();
    assert.equal((await f.tool("send")).execution, "unknown");
    f.restart();
    assert.equal((await f.tool("send")).execution, "unknown");
    assert.equal(f.writes.length, 1);
  }
});

test("read-only and wrong-card events cannot flush edits or send; restart reconnects the original draft", async () => {
  const f = fixture();
  await f.present();
  await f.card("send", f.values(), { callId: "other-call" });
  assert.equal(f.writes.length, 0);
  await f.card("change", { ...f.values(), body: "Pending edit" });
  assert.equal(
    (await f.tool("get", { readOnly: true })).execution,
    "not_executed",
  );
  assert.equal(
    (await f.tool("send", { readOnly: true })).execution,
    "not_executed",
  );
  assert.equal(f.writes.length, 0);
  await f.flush();
  f.restart();
  assert.equal((await f.tool("send")).ok, true);
  assert.equal(f.reads.length, 1);
  assert.equal(f.writes.at(-1).fields.body, 'Pending edit');
});

test('old cards reconnect after restart, keep the latest keystroke and save through the original identity', async () => {
  const f = fixture(); await f.present();
  const key = f.cards.at(-1).draft.key;
  f.restart(); f.relocate();
  await Promise.all([
    f.card('change', { ...f.values(), body: 'First' }),
    f.card('change', { ...f.values(), body: 'Latest typing' }),
  ]);
  await f.flush();
  assert.equal(f.reads.length, 1);
  assert.equal(f.current().editor.body, 'Latest typing');
  assert.equal(f.cards.at(-1).draft.key, key);
  assert.equal(f.writes.some(w => w.send), false);
});

test('restart with an external change preserves local typing and never overwrites or sends', async () => {
  const f = fixture(); await f.present(); const original = f.values();
  f.restart(); f.externalEdit({ body: 'Remote replacement' });
  await f.card('change', { ...original, body: 'Keep my unsynced edit' });
  await f.flush();
  assert.equal(f.writes.length, 0);
  assert.equal(f.cards.at(-1).draft.fields.find(f => f.name === 'body').value, 'Keep my unsynced edit');
  assert.equal(f.cards.at(-1).draft.state, 'error');
  assert.equal((await f.tool('send')).stale, true);
  assert.equal(f.writes.length, 0);
  const viewCount = f.cards.length;
  const read = await f.tool('get');
  assert.equal(read.data.cardEdits.body, 'Keep my unsynced edit');
  assert.equal(read.data.readBack.editor.body, 'Remote replacement');
  assert.equal(f.cards.length, viewCount);
  assert.match(f.cards.at(-1).draft.status, /正文/);
});

test('revision-only changes and one-sided edits reconnect without conflicts', async () => {
  for (const change of [{}, { subject: 'Remote subject' }]) {
    const f = fixture(); await f.present(); const original = f.values();
    f.restart(); f.externalEdit(change);
    await f.card('change', { ...original, body: 'Local typing' });
    await f.flush();
    assert.equal(f.current().editor.body, 'Local typing');
    assert.equal(f.current().headers.subject, change.subject || original.subject);
    assert.equal(f.cards.at(-1).draft.state, 'draft');
  }
});

test('restart restores unsynced card edits for model send and merges separate text ranges', async () => {
  const f = fixture(); await f.present();
  await f.card('change', { ...f.values(), body: 'Dear Original' });
  f.restart(); f.externalEdit({ body: 'Original wishes', cc: 'copy@example.test' });
  assert.equal((await f.tool('send')).ok, true);
  assert.equal(f.writes.at(-1).fields.body, 'Dear Original wishes');
  assert.equal(f.writes.at(-1).fields.cc, 'copy@example.test');
  assert.equal(f.writes.filter(w => w.send).length, 1);
});

test('a rejected stale save merges the latest typing and retries only a proven non-execution', async () => {
  const f = fixture(); await f.present();
  await f.card('change', { ...f.values(), body: 'Local typing' });
  f.externalEdit({ subject: 'Remote subject' });
  await f.flush();
  assert.equal(f.current().editor.body, 'Local typing');
  assert.equal(f.current().headers.subject, 'Remote subject');
  assert.equal(f.cards.at(-1).draft.state, 'draft');
  assert.equal(f.writes.length, 2);
});

test('mailbox changes during countdown get a fresh preview and full undo period', async () => {
  const f = fixture({ autoSend: false }); await f.present();
  const pending = f.tool('send'); await f.waitCountdown();
  f.externalEdit({ subject: 'Updated while waiting' });
  await f.advance(10000); await f.waitCountdown();
  assert.equal(f.writes.length, 1);
  assert.equal(f.cards.findLast(c => c.draft).draft.fields.find(f => f.name === 'subject').value, 'Updated while waiting');
  await f.card('cancel');
  assert.equal((await pending).cancelled, true);
  await f.advance(10000);
  assert.equal(f.writes.length, 1);
});

test('model send after restart previews remote-only changes before starting its countdown', async () => {
  const f = fixture({ autoSend: false }); await f.present(); f.restart();
  f.externalEdit({ subject: 'Latest remote subject' });
  const pending = f.tool('send'); await f.waitCountdown();
  assert.equal(f.writes.length, 0);
  assert.equal(f.cards.findLast(c => c.draft).draft.fields.find(f => f.name === 'subject').value, 'Latest remote subject');
  await f.card('cancel'); assert.equal((await pending).cancelled, true);
});

test('identical concurrent edits converge without rewriting; overlapping replacements remain a conflict', async () => {
  for (const remote of ['Same change', 'Other change']) {
    const f = fixture(); await f.present();
    await f.card('change', { ...f.values(), body: 'Same change' });
    f.externalEdit({ body: remote }); await f.flush();
    assert.equal(f.writes.length, 1);
    assert.equal(f.cards.at(-1).draft.state, remote === 'Same change' ? 'draft' : 'error');
  }
});

test('removing the last saved attachment persists across a local draft restart after typing', async () => {
  const f = fixture({ richText: true, draftStorage: 'local' });
  await f.present();
  const typed = { ...f.cardValues(), subject: 'Updated meeting' };
  await f.card('change', typed);
  await f.card('attach', typed, { mailAttachment: { filename: 'notes.txt', bytes: 12 } });
  await f.advance(2000);
  const saved = f.cardValues();
  const [file] = JSON.parse(saved.attachmentItems);
  assert.equal(file.filename, 'notes.txt');
  await f.card('change', removeMailAttachment(saved, 'attachmentItems', file.key));
  await f.advance(2000);
  assert.deepEqual(f.writes.map(w => [w.send, w.attachments.length, w.fields.attachmentItems]), [
    [false, 1, '[]'], [false, 0, '[]'],
  ]);
  assert.ok(f.writes.every(w => !('attachmentBase' in w.fields)));
  f.restart();
  const { readBack } = (await f.tool('get')).data;
  assert.deepEqual(readBack.attachments, []);
  assert.equal(readBack.headers.subject, typed.subject);
  assert.equal(readBack.headers.to, typed.to);
  assert.equal(readBack.editor.bodyHtml, typed.bodyHtml);
  assert.equal(f.cardValues().attachmentItems, '[]');
  assert.equal(f.writes.length, 2);
});

test('an older form cannot remove a saved file or restore a deleted file while typing', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const before = { ...f.cardValues(), subject: 'Edited' };
  await f.card('change', before);
  await f.card('attach', before, { mailAttachment: { filename: 'one.txt', bytes: 4 } });
  await f.flush();
  const withFile = f.cardValues();
  await f.card('change', { ...before, subject: 'From another view' });
  await f.flush();
  assert.equal(f.current().attachments[0].filename, 'one.txt');
  assert.equal(f.current().headers.subject, 'From another view');
  const [file] = JSON.parse(withFile.attachmentItems);
  await f.card('change', removeMailAttachment(f.cardValues(), 'attachmentItems', file.key));
  await f.flush();
  assert.deepEqual(f.current().attachments, []);
  await f.card('change', { ...withFile, subject: 'Later typing' });
  await f.flush();
  assert.deepEqual(f.current().attachments, []);
  assert.equal(f.current().headers.subject, 'Later typing');
});

test('removing an added file keeps the earlier attachments, inline image and typing during save', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture({ richText: true, write: async (_, number) => {
    if (number === 1) { started.resolve(); await release.promise; }
  } });
  const image = { key: 'logo', filename: 'logo.png', bytes: 10, contentId: 'image@test' };
  const original = { key: 'old', filename: 'first.txt', bytes: 20 };
  const bodyHtml = '<p>Original<img src="cid:image@test"></p>';
  f.externalEdit({ attachments: [image, original], bodyHtml });
  await f.present();
  await f.card('attach', f.cardValues(), { mailAttachment: { filename: 'second.txt', bytes: 30 } });
  const saving = f.advance(2000);
  await started.promise;
  await f.card('change', { ...f.cardValues(), subject: 'Typing during save' });
  release.resolve();
  await saving;
  const saved = f.cardValues();
  const added = JSON.parse(saved.attachmentItems).find(a => a.filename === 'second.txt');
  await f.card('change', removeMailAttachment(saved, 'attachmentItems', added.key));
  await f.advance(2000);
  assert.deepEqual(f.current().attachments, [image, original]);
  assert.equal(f.current().headers.subject, 'Typing during save');
  assert.equal(f.current().editor.bodyHtml, bodyHtml);
  assert.equal(f.writes.length, 2);
});

for (const rekeyed of [false, true]) test('a removal during upload protects new files with ' +
    (rekeyed ? 'reassigned' : 'stable') + ' provider keys', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const original = { key: 'old', filename: 'old.txt', bytes: 1 };
  const added = { filename: 'new.txt', bytes: 2 };
  const f = fixture({ richText: true, write: async (_, number) => {
    if (number !== 1) return;
    started.resolve();
    await release.promise;
    if (rekeyed) {
      f.externalEdit({ attachments: [{ ...original, key: 'replacement' }, { ...added, key: 'new' }] });
      return { ok: true, data: { readBack: f.current() } };
    }
  } });
  f.externalEdit({ attachments: [original] });
  await f.present();
  await f.card('attach', f.cardValues(), { mailAttachment: added });
  const saving = f.advance(2000);
  await started.promise;
  await f.card('change', removeMailAttachment(f.cardValues(), 'attachmentItems', 'old'));
  release.resolve();
  await saving;
  await f.advance(2000);
  if (rekeyed) {
    assert.equal(f.cards.at(-1).draft.state, 'error');
    assert.equal(f.writes.length, 1);
    f.restart();
    const result = await f.tool('get');
    assert.deepEqual(copy(result.data.conflicts), ['attachmentItems']);
    assert.deepEqual(f.current().attachments.map(file => file.filename), ['old.txt', 'new.txt']);
  } else {
    assert.deepEqual(f.current().attachments.map(file => file.filename), ['new.txt']);
    assert.deepEqual(f.writes.map(w => w.attachments.length), [1, 0]);
  }
});

test('a legacy card restores without a snapshot and uses the refreshed form after adding a file', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const legacy = f.cards.at(-1).draft;
  legacy.fields = legacy.fields.filter(field => field.name !== 'attachmentBase');
  const prior = f.cardValues();
  f.restart();
  await f.card('attach', prior, { mailAttachment: { filename: 'restored.txt', bytes: 9 } });
  await f.flush();
  const saved = f.cardValues();
  const [file] = JSON.parse(saved.attachmentItems);
  assert.equal(file.filename, 'restored.txt');
  await f.card('change', removeMailAttachment(saved, 'attachmentItems', file.key));
  await f.flush();
  assert.deepEqual(f.current().attachments, []);
  assert.equal(f.writes.length, 2);
});

test('rapid removals can continue but conflicting removals cannot restore a pending deletion', async () => {
  for (const consecutive of [true, false]) {
    const f = fixture({ richText: true });
    f.externalEdit({ attachments: [{ key: 'a', filename: 'a.txt' }, { key: 'b', filename: 'b.txt' }] });
    await f.present();
    const both = f.cardValues();
    const first = removeMailAttachment(both, 'attachmentItems', 'a');
    await f.card('change', first);
    await f.card('change', removeMailAttachment(consecutive ? first : both, 'attachmentItems', 'b'));
    await f.flush();
    if (consecutive) {
      assert.equal(f.writes.length, 1);
      assert.deepEqual(f.current().attachments, []);
    } else {
      assert.equal(f.cards.at(-1).draft.state, 'error');
      assert.equal(f.writes.length, 0);
    }
  }
});

test('a concurrent mailbox attachment change conflicts with removing a saved addition', async () => {
  const f = fixture({ richText: true });
  await f.present();
  await f.card('change', { ...f.cardValues(), subject: 'Edited' });
  await f.card('attach', f.cardValues(), { mailAttachment: { filename: 'one.txt', bytes: 4 } });
  await f.flush();
  const saved = f.cardValues();
  const [file] = JSON.parse(saved.attachmentItems);
  await f.card('change', removeMailAttachment(saved, 'attachmentItems', file.key));
  const remote = [file, { key: 'new', filename: 'remote.txt', bytes: 6 }];
  f.externalEdit({ attachments: remote });
  await f.flush();
  assert.equal(f.cards.at(-1).draft.state, 'error');
  assert.deepEqual(f.current().attachments, remote);
  assert.equal(f.cardValues().attachmentItems, '[]');
  assert.equal(f.writes.length, 2);
});

test('HTML style and typing changes merge while preview-only attachment changes do not conflict', async () => {
  const f = fixture({ richText: true });
  const file = { key: 'image', filename: 'image.png', mimeType: 'image/png', bytes: 20, contentId: 'image@cindy.local', previewUrl: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' };
  f.externalEdit({ attachments: [file] }); await f.present();
  const values = f.values();
  f.restart();
  f.externalEdit({ bodyHtml: '<p style="color:blue">Original</p>', attachments: [{ ...file, contentId: '<image@cindy.local>', previewUrl: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png' }] });
  await f.card('change', { ...values, body: 'Dear Original', bodyHtml: '<p style="color:red">Dear Original</p>' });
  await f.flush();
  assert.equal(f.current().editor.bodyHtml, '<p style="color:blue">Dear Original</p>');
  assert.equal(f.current().editor.body, 'Dear Original');
  assert.equal(f.current().attachments.length, 1);
  assert.equal(f.cards.at(-1).draft.state, 'draft');
});

test('typing across autosaves merges document HTML against its outgoing fragment', async () => {
  const f = fixture({ richText: true }); await f.present();
  const values = f.values();
  for (const text of ['Original.', 'Original..', 'Original...']) {
    await f.card('change', { ...values, body: text,
      bodyHtml: `<html><head></head><body><p style="color:red">${text}</p></body></html>` });
    await f.flush();
    assert.equal(f.current().editor.body, text);
    assert.equal(f.current().editor.bodyHtml, `<div><p style="color:red">${text}</p></div>`);
    assert.equal(f.cards.at(-1).draft.state, 'draft');
  }
  assert.equal(f.writes.length, 3);
});

test('restoring a formatting-only conflict preserves unsaved typing without sending', async () => {
  const f = fixture({ richText: true }); await f.present();
  const base = { ...f.values(), body: 'Original.',
    bodyHtml: '<html><head></head><body><p>Original.</p></body></html>' };
  const local = { ...base, body: 'Original...', bodyHtml: base.bodyHtml.replace('Original.', 'Original...') };
  const card = f.cards.at(-1).draft;
  card.baseValues = base;
  card.fields.forEach(field => { field.value = local[field.name]; });
  card.state = 'error'; card.status = 'Conflict';
  f.externalEdit({ body: base.body, bodyHtml: '<div><p>Original.</p></div>' });
  f.restart();
  await f.card('change', local); await f.flush();
  assert.equal(f.current().editor.bodyHtml, '<div><p>Original...</p></div>');
  assert.equal(f.cards.at(-1).draft.state, 'draft');
  assert.equal(f.writes.some(w => w.send), false);
});

test('normalizing HTML still refuses overlapping mailbox edits and preserves the local card', async () => {
  const f = fixture({ richText: true }); await f.present();
  const values = f.values();
  await f.card('change', { ...values, body: 'Local',
    bodyHtml: '<html><body><p style="color:red">Local</p></body></html>' });
  f.externalEdit({ body: 'Remote', bodyHtml: '<p style="color:red">Remote</p>' });
  await f.flush();
  assert.equal(f.current().editor.body, 'Remote');
  assert.equal(f.cards.at(-1).draft.state, 'error');
  assert.equal(f.cards.at(-1).draft.fields.find(f => f.name === 'body').value, 'Local');
  assert.equal(f.writes.length, 1);
});


test('unknown writes allow inspecting the mailbox without unlocking or repeating the write', async () => {
  const f = fixture({ write: async () => { throw new Error('lost response'); } });
  await f.present();
  assert.equal((await f.tool('send')).execution, 'unknown');
  const unknownCardCount = f.cards.length;
  await f.card('cancel', undefined, { formValues: undefined });
  await f.card('now', undefined, { formValues: undefined });
  assert.equal(f.cards.length, unknownCardCount);
  f.restart();
  assert.equal((await f.tool('get')).ok, true);
  assert.equal(f.cards.at(-1).draft.state, 'unconfirmed');
  assert.equal((await f.tool('send')).execution, 'unknown');
  assert.equal(f.writes.length, 1);
});

test("send waits ten seconds; cancel retains draft; send-now and concurrent requests send once", async () => {
  for (const entry of ["card", "model"]) {
    const f = fixture({ autoSend: false });
    await f.present();
    const pending = entry === "card" ? f.card("send") : f.tool("send");
    await f.waitCountdown();
    assert.equal(f.writes.length, 0);
    await f.advance(9999);
    assert.equal(f.writes.length, 0);
    await f.card("cancel", undefined, { formValues: undefined });
    await pending;
    await f.advance(1);
    assert.equal(f.writes.length, 0);
    assert.equal(f.cards.at(-1).draft.state, "draft");
    assert.equal(f.continuations.length, 0);

    const retry = entry === "card" ? f.card("send") : f.tool("send");
    await f.waitCountdown();
    const duplicate = f.tool("send");
    await f.card("now", undefined, { formValues: undefined });
    await Promise.all([retry, duplicate]);
    await f.advance(10000);
    assert.equal(f.writes.filter(w => w.send).length, 1);
    assert.equal(f.continuations.length, entry === "card" ? 1 : 0);
  }
});
test("expiry sends exactly once and restart never resumes a waiting send", async () => {
  const f = fixture({ autoSend: false });
  await f.present();
  const pending = f.tool("send");
  await f.waitCountdown();
  await f.advance(9999);
  assert.equal(f.writes.length, 0);
  await f.advance(1);
  assert.equal((await pending).data.sent, true);
  assert.equal(f.writes.length, 1);
  const sentCardCount = f.cards.length;
  await f.card('cancel', undefined, { formValues: undefined });
  await f.card('now', undefined, { formValues: undefined });
  assert.equal(f.cards.length, sentCardCount);
  assert.equal(f.writes.length, 1);

  const restarted = fixture({ autoSend: false });
  await restarted.present();
  void restarted.tool("send");
  await restarted.waitCountdown();
  restarted.restart();
  await restarted.advance(10000);
  assert.equal(restarted.writes.length, 0);
  const freshSend = restarted.tool('send');
  await restarted.waitCountdown();
  assert.equal(restarted.writes.length, 0);
  await restarted.card('cancel');
  assert.equal((await freshSend).execution, 'not_executed');
  assert.equal(restarted.writes.length, 0);
});
for (const action of ['cancel', 'now']) test(`stale countdown ${action} restores the draft after restart without sending`, async () => {
  const f = fixture({ autoSend: false });
  await f.present();
  void f.tool('send');
  await f.waitCountdown();
  const latest = f.cards.at(-1).draft || f.cards.at(-1).statusOnly;
  assert.equal(latest.state, 'sending');
  assert.ok(latest.pendingSend);
  f.restart();
  await f.card(action, undefined, { formValues: undefined });
  assert.equal(f.reads.length, 1);
  assert.equal(f.cards.at(-1).draft.state, 'draft');
  assert.equal(f.cards.at(-1).draft.pendingSend, undefined);
  await f.advance(10000);
  assert.equal(f.writes.length, 0);
  const fresh = f.tool('send');
  await f.waitCountdown();
  await f.card('cancel', undefined, { formValues: undefined });
  assert.equal((await fresh).execution, 'not_executed');
  assert.equal(f.writes.length, 0);
});
test("a rejected countdown card or a draft without a presented card cannot send", async () => {
  const f = fixture({ acceptCard: false });
  assert.equal((await f.tool("send")).execution, "not_executed");
  await f.present();
  assert.equal((await f.tool("send")).execution, "not_executed");
  assert.equal(f.writes.length, 0);
});

test('card/model deletion discards unsaved edits once and stays terminal after restart', async () => {
  const f = fixture();
  await f.present();
  assert.equal(f.cards.at(-1).draft.deleteLabel, '删除草稿');
  await f.card('change', { ...f.values(), body: 'Discard this edit' });
  await Promise.all([f.card('delete'), f.tool('delete')]);
  await f.flush();
  assert.equal(f.writes.length, 0);
  assert.equal(f.deletes.length, 1);
  assert.equal(f.cards.at(-1).statusOnly.state, 'deleted');
  await f.card('change', { ...f.values(), body: 'Late change' });
  f.restart();
  assert.equal((await f.tool('delete')).data.alreadyDeleted, true);
  assert.equal((await f.tool('send')).execution, 'not_executed');
  assert.equal(f.deletes.length, 1);
  assert.equal(f.continuations.length, 0);
});

test('delete cancels the send countdown and no expiry can send the draft', async () => {
  const f = fixture({ autoSend: false });
  await f.present();
  const sending = f.tool('send');
  await f.waitCountdown();
  assert.equal((await f.tool('delete')).data.deleted, true);
  assert.equal((await sending).cancelled, true);
  await f.advance(10000);
  assert.equal(f.writes.length, 0);
  assert.equal(f.deletes.length, 1);
});

test('delete waits for an in-flight save and uses its replacement IMAP UID', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ write: async () => { started(); await wait; } });
  await f.present();
  await f.card('change', { ...f.values(), body: 'Saving' });
  const saving = f.flush();
  await ready;
  const deleting = f.tool('delete');
  release();
  await saving;
  assert.equal((await deleting).ok, true);
  assert.equal(f.deletes[0].record.locator.uid, 43);
  assert.equal(f.cards.at(-1).statusOnly.state, 'deleted');
});

test('old cards delete the latest draft after restart, without saving or sending edits', async () => {
  for (const fields of [{}, { bodyHtml: '<p>Updated</p>', attachments: [{ key: 'image', filename: 'card.png', bytes: 42 }] }]) {
    const f = fixture({ richText: true });
    await f.present();
    f.externalEdit(fields);
    f.relocate();
    f.restart();
    await f.card('delete');
    assert.equal(f.deletes.length, 1);
    assert.equal(f.deletes[0].record.fingerprint, f.current().fingerprint);
    assert.equal(f.cards.at(-1).statusOnly.state, 'deleted');
    assert.equal(f.writes.length, 0);
  }
});

test('delete reports progress before slow reads and failed preparation stays retryable', async () => {
  let fail = true;
  const f = fixture({ read: async () => {
    assert.equal(f.cards.at(-1).statusOnly.state, 'deleting');
    if (fail) throw new Error('Read failed');
  } });
  await f.present();
  await f.card('delete');
  assert.equal(f.deletes.length, 0);
  assert.equal(f.cards.at(-1).statusOnly.state, 'error');
  assert.equal(Object.values(f.records())[0].state, 'draft');
  assert.equal(f.kv().mailDraftCards, undefined);
  fail = false;
  await f.card('delete');
  assert.equal(f.deletes.length, 1);
  assert.equal(f.cards.at(-1).statusOnly.state, 'deleted');
});

test('readonly or mismatched drafts are not deleted; unknown deletion is never replayed', async () => {
  const readonly = fixture();
  await readonly.present();
  assert.equal((await readonly.tool('delete', { readOnly: true })).execution, 'not_executed');
  assert.equal(readonly.deletes.length, 0);
  const mismatch = fixture({ read: async () => ({ ok: true, data: { readBack: { status: 'read_back', draftId: 'another-draft' } } }) });
  await mismatch.present();
  await mismatch.card('delete');
  assert.equal(mismatch.deletes.length, 0);
  assert.equal(mismatch.cards.at(-1).statusOnly.state, 'error');
  for (const remove of [async () => { throw new Error('lost response'); }, async () => ({ ok: true, data: {} })]) {
    const f = fixture({ remove });
    await f.present();
    assert.equal((await f.tool('delete')).execution, 'unknown');
    assert.equal(f.cards.at(-1).statusOnly.state, 'unconfirmed');
    f.restart();
    assert.equal((await f.tool('delete')).execution, 'unknown');
    assert.equal((await f.tool('send')).execution, 'unknown');
    assert.equal(f.deletes.length, 1);
    assert.equal(f.writes.length, 0);
  }
  const legacy = fixture({ supportsDelete: false });
  await legacy.present();
  assert.equal(legacy.cards.at(-1).draft.deleteLabel, undefined);
  assert.equal(await legacy.tool('delete'), null);
});

test('clicking Send during rich-text sync shows cancellable preparing state immediately, avoids duplicate writes, and enters countdown cleanly', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({
    richText: true,
    autoSend: false,
    write: async (request, number) => {
      if (!request.send && number === 1) { started(); await wait; }
    },
  });
  await f.present();
  const edited = {
    ...f.values(),
    body: 'Updated body',
    bodyHtml: '<html><head></head><body><p style="color:red">Updated body</p></body></html>',
  };
  await f.card('change', edited);
  const saving = f.advance(2000);
  await ready;
  assert.equal(f.cards.at(-1).draft.state, 'syncing');

  const firstSend = f.card('send', edited);
  for (let i = 0; i < 50 && f.cards.at(-1).statusOnly?.state !== 'sending'; i++) await Promise.resolve();
  const preparing = f.cards.at(-1).statusOnly;
  assert.equal(preparing?.state, 'sending');
  assert.equal(preparing?.cancelLabel, '撤销');
  assert.match(preparing?.status || '', /正在同步草稿/);

  const secondSend = f.card('send', edited);
  const beforeRelease = f.cards.length;
  release();
  await saving;
  await f.waitCountdown();

  assert.equal(f.writes.filter(w => !w.send).length, 1);
  assert.equal(f.writes.filter(w => w.send).length, 0);
  const transitions = f.cards.slice(beforeRelease);
  assert.equal(transitions.some(c => (c.draft?.state || c.statusOnly?.state) === 'draft'), false);
  assert.ok(f.cards.at(-1).draft?.pendingSend || f.cards.at(-1).statusOnly?.pendingSend);

  await f.advance(10000);
  await Promise.all([firstSend, secondSend]);
  assert.equal(f.writes.filter(w => w.send).length, 1);
  assert.equal(f.continuations.length, 1);
});

test('cancelling a preparing send during an in-flight sync cancels sending while letting the draft save finish', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({
    autoSend: false,
    write: async (request, number) => {
      if (!request.send && number === 1) { started(); await wait; }
    },
  });
  await f.present();
  await f.card('change', { ...f.values(), body: 'Keep saving' });
  const saving = f.advance(2000);
  await ready;

  const sending = f.card('send', { ...f.values(), body: 'Keep saving' });
  for (let i = 0; i < 50 && f.cards.at(-1).statusOnly?.state !== 'sending'; i++) await Promise.resolve();
  assert.equal(f.cards.at(-1).statusOnly?.cancelLabel, '撤销');

  await f.card('cancel', undefined, { formValues: undefined });
  assert.equal(f.cards.at(-1).draft.state, 'syncing');

  release();
  await saving;
  await sending;
  assert.equal(f.cards.at(-1).draft.state, 'draft');
  assert.equal(f.current().editor.body, 'Keep saving');
  assert.equal(f.writes.filter(w => w.send).length, 0);
  assert.equal(f.cards.some(c => Boolean(c.draft?.pendingSend || c.statusOnly?.pendingSend)), false);
});

test('a slower change event never clobbers an immediate Send, and Send retries transient not_executed save errors', async () => {
  let failSave = true;
  const f = fixture({
    autoSend: false,
    write: async (request) => {
      if (!request.send && failSave) {
        return { ok: false, execution: 'not_executed', message: 'Temporary network error' };
      }
    },
  });
  await f.present();
  const edited = { ...f.values(), body: 'Quick edit' };
  const change = f.card('change', edited);
  const send = f.card('send', edited);
  await Promise.all([change, send]);
  assert.equal(f.cards.at(-1).draft.state, 'error');
  assert.equal(f.writes.length, 1);

  failSave = false;
  const retry = f.card('send', edited);
  await f.waitCountdown();
  assert.equal(f.writes.filter(w => !w.send).length, 2);
  const retryCountdown = f.cards.at(-1).draft || f.cards.at(-1).statusOnly;
  assert.equal(retryCountdown?.state, 'sending');
  assert.ok(retryCountdown?.pendingSend);
  await f.advance(10000);
  await retry;
  assert.equal(f.writes.filter(w => w.send).length, 1);
});

test('prepare() restores a retryable error state when runMailDraft fails early after showing preparingSend', async () => {
  let rejectAccount = false;
  const f = fixture({
    autoSend: false,
    selectAccount: async () => (rejectAccount ? { ok: false, message: 'Gmail 账号未授权' } : undefined),
  });
  await f.present();
  const edited = { ...f.values(), body: 'Unsaved before account drop' };
  await f.card('change', edited);

  rejectAccount = true;
  await f.card('send', edited);
  assert.ok(f.cards.some(c => c.statusOnly?.state === 'sending' && c.statusOnly?.cancelLabel === '撤销'));
  const afterFailure = f.cards.at(-1).statusOnly;
  assert.equal(afterFailure?.state, 'error');
  assert.equal(afterFailure?.status, 'Gmail 账号未授权');
  assert.equal(afterFailure?.cancelLabel, undefined);
  assert.equal(afterFailure?.pendingSend, undefined);
  assert.equal(f.writes.length, 0);

  rejectAccount = false;
  const retry = f.card('send', edited);
  await f.waitCountdown();
  assert.equal(f.writes.filter(w => !w.send).length, 1);
  const recoverCountdown = f.cards.at(-1).draft || f.cards.at(-1).statusOnly;
  assert.equal(recoverCountdown?.state, 'sending');
  assert.ok(recoverCountdown?.pendingSend);
  await f.advance(10000);
  await retry;
  assert.equal(f.writes.filter(w => w.send).length, 1);

  let holdSaveCopy = false;
  let releaseSaveCopy;
  let failQueuedSelect = false;
  let saveCalls = 0;
  const f2 = fixture({
    autoSend: false,
    selectAccount: async () => (failQueuedSelect ? { ok: false, message: 'Gmail 账号过期' } : undefined),
    appContext: async () => {
      if (!holdSaveCopy) return;
      holdSaveCopy = false;
      await new Promise((resolve) => { releaseSaveCopy = resolve; });
    },
    write: async (request) => {
      if (!request.send) saveCalls++;
    },
  });
  await f2.present();
  const edited2 = { ...f2.values(), body: 'Syncing before queued selectAccount drops' };
  await f2.card('change', edited2);
  holdSaveCopy = true;
  const autosave = f2.advance(2000);
  while (!releaseSaveCopy) await new Promise((r) => setImmediate(r));

  const queuedSend = f2.card('send', edited2);
  for (let i = 0; i < 50 && f2.cards.at(-1).statusOnly?.state !== 'sending'; i++) await Promise.resolve();
  assert.equal(f2.cards.at(-1).statusOnly?.cancelLabel, '撤销');

  failQueuedSelect = true;
  releaseSaveCopy();
  await autosave;
  await queuedSend;
  assert.equal(saveCalls, 1);
  const unlocked = f2.cards.at(-1).statusOnly;
  assert.equal(unlocked?.state, 'error');
  assert.equal(unlocked?.status, 'Gmail 账号过期');
  assert.equal(unlocked?.cancelLabel, undefined);
  assert.equal(unlocked?.pendingSend, undefined);
});

test('delayed mailCopy inside showMailDraft never overwrites a live send countdown or cancelled draft', async () => {
  const heldContexts = [];
  let holdAfter = -1;
  let armHoldAfterOnSelect = -1;
  const f = fixture({
    autoSend: false,
    selectAccount: async () => {
      if (armHoldAfterOnSelect >= 0) {
        holdAfter = armHoldAfterOnSelect;
        armHoldAfterOnSelect = -1;
      }
      return undefined;
    },
    appContext: async () => {
      if (holdAfter < 0) return;
      if (holdAfter > 0) { holdAfter--; return; }
      holdAfter = -1;
      await new Promise((resolve) => heldContexts.push(resolve));
    },
  });
  await f.present();

  const edited = { ...f.values(), body: 'Delayed change publish' };
  armHoldAfterOnSelect = 0;
  const changePromise = f.card('change', edited);
  while (heldContexts.length === 0) await new Promise((r) => setImmediate(r));

  const sendPromise = f.card('send', edited);
  await f.waitCountdown();
  const countdownUpdate = f.cards.at(-1).draft || f.cards.at(-1).statusOnly;
  assert.equal(countdownUpdate?.state, 'sending');
  assert.ok(countdownUpdate?.pendingSend);

  heldContexts.shift()();
  await changePromise;
  const afterStaleChange = f.cards.at(-1).draft || f.cards.at(-1).statusOnly;
  assert.equal(afterStaleChange?.state, 'sending');
  assert.ok(afterStaleChange?.pendingSend);

  await f.card('cancel');
  await sendPromise;
  assert.equal(f.cards.at(-1).draft?.state, 'draft');

  let selectCount = 0;
  const heldSelects = [];
  const f2 = fixture({
    autoSend: false,
    selectAccount: async () => {
      selectCount++;
      if (selectCount === 1) {
        await new Promise((resolve) => heldSelects.push(resolve));
      }
      return undefined;
    },
  });
  await f2.present();
  const send2 = f2.card('send', f2.values());
  while (heldSelects.length === 0) await new Promise((r) => setImmediate(r));

  await f2.card('cancel');
  assert.equal(f2.cards.at(-1).draft?.state, 'draft');
  const countAfterCancel = f2.cards.length;

  heldSelects.shift()();
  await send2;
  assert.equal(f2.cards.length, countAfterCancel);
  assert.equal(f2.cards.at(-1).draft?.state, 'draft');
  assert.equal(f2.writes.filter(w => w.send).length, 0);
});

test('losslessly migrates oversized legacy /kv mailDraftCards into host storage and frees /kv', async () => {
  const prefilled = {
    accountNicknames: { gmail_account: { 'account-a': 'Work' } },
    mailDraftCards: {},
  };
  for (let i = 0; i < 270; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    prefilled.mailDraftCards[id] = {
      account: 'account-a',
      draftId: `r-legacy-sent-${i}`,
      fingerprint: 'f'.repeat(64),
      callId: `call-legacy-${i}`,
      state: 'sent',
      receipt: { messageId: `msg-${i}`, threadId: `thr-${i}` },
    };
  }
  const pendingKey = '11111111-1111-4111-8111-111111111111';
  prefilled.mailDraftCards[pendingKey] = {
    account: 'account-a',
    draftId: 'r-pending-write',
    fingerprint: 'p'.repeat(64),
    callId: 'call-pending',
    state: 'pending',
  };
  assert.ok(Buffer.byteLength(JSON.stringify(prefilled), 'utf8') > 64 * 1024);

  const f = fixture({ initialKv: prefilled, kvMaxBytes: 64 * 1024, shape: 'native' });
  const ok1 = await f.present({ draftId: 'r-live-1', fingerprint: 'live-1' });
  assert.equal(ok1, true);
  const liveKey1 = f.cards.at(-1).draft.key;

  const ok2 = await f.present({ draftId: 'r-live-2', fingerprint: 'live-2' });
  assert.equal(ok2, true);
  const liveKey2 = f.cards.at(-1).draft.key;

  const afterKv = f.kv();
  assert.equal(afterKv.mailDraftCards, undefined, 'mailDraftCards must be removed from /kv after migration');
  assert.deepEqual(afterKv.accountNicknames, prefilled.accountNicknames, 'unrelated KV keys must remain intact');
  assert.ok(Buffer.byteLength(JSON.stringify(afterKv), 'utf8') < 1024);

  const stored = f.records();
  assert.equal(Object.keys(stored).length, 273);
  assert.equal(stored[pendingKey]?.state, 'pending', 'pending writes must never be evicted');
  assert.equal(stored[liveKey1]?.draftId, 'r-live-1', 'live drafts must be preserved');
  assert.equal(stored[liveKey2]?.draftId, 'r-live-2', 'newly written draft must be preserved');
  assert.equal(stored['00000000-0000-4000-8000-000000000000']?.draftId, 'r-legacy-sent-0');
  assert.ok(typeof stored[liveKey2].updatedAt === 'number');
});

test('many open drafts never overflow /kv and preserve unsynced card edits across restart', async () => {
  const mailDraftCards = Object.fromEntries(Array.from({ length: 260 }, (_, index) => [
    '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
    { account: 'account-a', draftId: 'other-' + index, fingerprint: 'd'.repeat(64), callId: 'other-' + index, state: 'draft', updatedAt: 200000 },
  ]));
  const f = fixture({ initialKv: { accountNicknames: { 'account-a': 'Work' }, mailDraftCards }, kvMaxBytes: 64 * 1024 });
  assert.equal(await f.present(), true);
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Keep my typing' });
  assert.equal(f.writes.length, 0);
  f.restart();
  assert.equal(await f.present({ draftId: 'new-draft' }, 'new-card-call'), true);
  assert.equal(f.kv().mailDraftCards, undefined);
  assert.ok(f.records()[key]);
  assert.equal((await f.tool('get')).data.readBack.editor.body, 'Keep my typing');
});

test('sent card awaiting Continue survives host pruning across restart and becomes prunable after Continue succeeds', async () => {
  let allowContinue = false;
  const f = fixture({
    shape: 'native',
    recordLimits: { softMaxEntries: 4, softMaxBytes: 64 * 1024, hardMaxBytes: 512 * 1024 },
    continueAgent: async () => (allowContinue ? { ok: true } : { ok: false }),
  });
  assert.equal(await f.present({ draftId: 'draft-need-continue', fingerprint: 'revision-1' }, 'continue-call'), true);
  const continueKey = f.cards.at(-1).draft.key;
  await f.card('send', f.values(), { callId: 'continue-call', actionId: `mail:send:${continueKey}` });
  assert.equal(f.continuations.length, 1);
  assert.equal(f.cards.at(-1).statusOnly?.continueLabel, '继续处理');
  assert.equal(f.records()[continueKey]?.continuePending, true);

  f.restart();
  for (let i = 0; i < 6; i++) {
    const draftId = `settled-${i}`;
    f.externalEdit({});
    assert.equal(await f.present({ draftId }, `settled-call-${i}`), true);
    const settledRes = await f.tool('send', { draftId, sourceCallId: `tool-send-${i}` });
    assert.equal(settledRes.ok, true);
  }
  assert.ok(f.records()[continueKey], 'sent card awaiting Continue must survive host pruning');
  assert.equal(f.records()[continueKey].continuePending, true);

  allowContinue = true;
  await f.card('continue', f.values(), { callId: 'continue-call', actionId: `mail:continue:${continueKey}` });
  assert.equal(f.continuations.length, 2);
  assert.equal(f.continuations.at(-1).event.draftId, 'draft-need-continue');
  assert.equal(f.continuations.at(-1).event.receipt.message_id, '<sent@example.test>');
  assert.equal(f.cards.at(-1).statusOnly?.continueLabel, undefined);
  assert.equal(f.records()[continueKey]?.continuePending, false);

  for (let i = 0; i < 4; i++) {
    assert.equal(await f.present({ draftId: `live-after-continue-${i}` }, `after-continue-call-${i}`), true);
  }
  assert.equal(f.records()[continueKey], undefined, 'completed Continue record becomes eligible for pruning');
});

test('migrated legacy sent card with visible Continue button survives host pruning and still continues', async () => {
  const legacyContinueKey = '77777777-7777-4777-8777-777777777777';
  const legacyCard = {
    accountId: 'account-a',
    draftId: 'legacy-sent-continue',
    key: legacyContinueKey,
    from: 'self@example.test',
    fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: '' })),
    attachments: [],
    state: 'sent',
    status: '邮件已发送，但未能继续任务。可点击“继续处理”。',
    sendLabel: '发送',
    fromLabel: '发件人',
    continueLabel: '继续处理',
  };
  const legacyKv = {
    mailDraftCards: {
      [legacyContinueKey]: {
        account: 'account-a',
        draftId: 'legacy-sent-continue',
        callId: 'legacy-continue-call',
        state: 'sent',
        receipt: { message_id: '<legacy@example.test>' },
        updatedAt: 1,
      },
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [
        `88888888-8888-4888-8888-${String(i).padStart(12, '0')}`,
        { account: 'account-a', draftId: `legacy-done-${i}`, callId: `legacy-done-call-${i}`, state: 'sent', receipt: { id: i }, updatedAt: 10 + i },
      ])),
    },
  };
  const f = fixture({
    initialKv: legacyKv,
    initialCards: { 'legacy-continue-call': legacyCard },
    recordLimits: { softMaxEntries: 4, softMaxBytes: 64 * 1024, hardMaxBytes: 512 * 1024 },
  });
  assert.equal(await f.present({ draftId: 'fresh-draft' }, 'fresh-call'), true);
  assert.equal(f.kv().mailDraftCards, undefined);
  assert.equal(f.records()[legacyContinueKey]?.continuePending, true);

  await f.card('continue', f.values(), { callId: 'legacy-continue-call', actionId: `mail:continue:${legacyContinueKey}` });
  assert.equal(f.continuations.length, 1);
  assert.equal(f.continuations[0].event.draftId, 'legacy-sent-continue');
  assert.equal(f.continuations[0].event.receipt.message_id, '<legacy@example.test>');
  assert.equal(f.records()[legacyContinueKey]?.continuePending, false);
});

test('restores unsynced edits when a full HTML baseline only fits after formatting', async () => {
  const f = fixture({ richText: true, shape: 'native' });
  const padding = 'x'.repeat(63850);
  const metaHeader = '<meta name="generator" content="' + 'm'.repeat(300) + '">';
  const fullDoc = `<!DOCTYPE html><html><head><title>Newsletter</title>${metaHeader}</head><body><p>${padding}</p></body></html>`;
  assert.ok(fullDoc.length > 64000);
  f.externalEdit({ body: 'Summary', bodyHtml: fullDoc });

  assert.equal(await f.present(), true);
  const draft = parseMailCard(f.cards.at(-1).draft);
  assert.ok(draft);
  const values = Object.fromEntries(draft.fields.map(field => [field.name, field.value]));
  const edited = { ...values, subject: 'Local subject', body: 'Local body', bodyHtml: '<p>Local body</p>' };
  await f.card('change', edited);
  assert.equal(f.writes.length, 0);
  const unsynced = parseMailCard(f.cards.at(-1).draft);
  assert.equal(unsynced?.state, 'draft');

  f.restart();
  f.externalEdit({ cc: 'copy@example.test' });
  assert.equal((await f.tool('send')).ok, true);
  const sent = f.writes.find(write => write.send);
  assert.equal(sent?.fields.subject, edited.subject);
  assert.equal(sent.fields.body, edited.body);
  assert.equal(sent.fields.bodyHtml, edited.bodyHtml);
  assert.equal(sent.fields.cc, 'copy@example.test');
  assert.equal(unsynced.baseValues?.bodyHtml, values.bodyHtml);
});

test('a missing baseline preserves local content and blocks writes across repeated restarts', async () => {
  const f = fixture({ richText: true });
  const largeHtml = '<p>' + '"'.repeat(53000) + '</p>';
  f.externalEdit({ bodyHtml: largeHtml, quote: 'Original quote', quoteHtml: largeHtml });
  assert.equal(await f.present(), true);
  const edited = { ...f.values(), subject: 'Local subject', body: 'Local body', bodyHtml: '<p>Local body</p>' };
  await f.card('change', edited);
  const draft = parseMailCard(f.cards.at(-1).draft);
  assert.equal(draft?.state, 'draft');
  assert.equal(draft.baseValues, undefined);
  f.externalEdit({ subject: 'Remote subject' });

  for (let restart = 0; restart < 2; restart++) {
    f.restart();
    assert.equal((await f.tool('send')).stale, true);
    const read = await f.tool('get');
    assert.equal(read.data.cardEdits.subject, edited.subject);
    assert.equal(read.data.cardEdits.bodyHtml, edited.bodyHtml);
    assert.equal(read.data.readBack.headers.subject, 'Remote subject');
    assert.equal(f.writes.length, 0);
  }
});

test('clean Send enters countdown atomically without intermediate flash, and Send Now never flashes back to draft', async () => {
  let selectCalls = 0;
  const f = fixture({
    autoSend: false,
    selectAccount: async () => { selectCalls++; return undefined; },
  });
  await f.present();
  const beforeSend = f.cards.length;
  selectCalls = 0;

  const sendPromise = f.card('send', f.values());
  await f.waitCountdown();
  const sendTransitions = f.cards.slice(beforeSend);
  assert.equal(sendTransitions.length, 1);
  assert.equal(selectCalls, 1);
  assert.equal(sendTransitions[0].draft?.state, 'sending');
  assert.ok(sendTransitions[0].draft?.pendingSend);

  const beforeNow = f.cards.length;
  await f.card('now', undefined, { formValues: undefined });
  await sendPromise;
  const nowTransitions = f.cards.slice(beforeNow);
  assert.equal(nowTransitions.some(c => (c.draft?.state || c.statusOnly?.state) === 'draft'), false);
  assert.equal(nowTransitions[0].draft?.state, 'sending');
  assert.equal(nowTransitions[0].draft?.pendingSend, undefined);
  assert.equal(nowTransitions[0].draft?.status, '正在发送…');
  assert.equal(f.writes.filter(w => w.send).length, 1);
});

test('cold-plugin Send shows cancellable preparingSend before slow readDraft, supports cancel, and recovers on failure', async () => {
  let releaseRead;
  let readStarted;
  const onReadStart = () => new Promise((resolve) => { readStarted = resolve; });
  let failRead = false;
  const f = fixture({
    autoSend: false,
    read: async () => {
      readStarted?.();
      await new Promise((resolve) => { releaseRead = resolve; });
      if (failRead) return { ok: false, message: 'Mailbox timeout' };
      return undefined;
    },
  });
  await f.present();

  f.restart();
  let readGate = onReadStart();
  const sendCancelled = f.card('send', f.values());
  await readGate;
  assert.equal(f.cards.at(-1).statusOnly?.state, 'sending');
  assert.equal(f.cards.at(-1).statusOnly?.cancelLabel, '撤销');
  const cancelPromise = f.card('cancel', undefined, { formValues: undefined });
  releaseRead();
  await Promise.all([sendCancelled, cancelPromise]);
  assert.equal(f.cards.at(-1).draft?.state, 'draft');
  assert.equal(f.writes.length, 0);

  f.restart();
  failRead = true;
  readGate = onReadStart();
  const sendFailed = f.card('send', f.values());
  await readGate;
  assert.equal(f.cards.at(-1).statusOnly?.state, 'sending');
  releaseRead();
  await sendFailed;
  assert.equal(f.cards.at(-1).statusOnly?.state, 'error');
  assert.equal(f.writes.length, 0);
});

test('account failure during Send Now recovers card to retryable error state', async () => {
  let rejectAccount = false;
  const f = fixture({
    autoSend: false,
    selectAccount: async () => (rejectAccount ? { ok: false, message: '账号授权已过期' } : undefined),
  });
  await f.present();
  const sendPromise = f.card('send', f.values());
  await f.waitCountdown();

  rejectAccount = true;
  await f.card('now', undefined, { formValues: undefined });
  await sendPromise;
  assert.equal(f.cards.at(-1).statusOnly?.state, 'error');
  assert.equal(f.cards.at(-1).statusOnly?.status, '账号授权已过期');
  assert.equal(f.writes.length, 0);

  rejectAccount = false;
  const retry = f.card('send', f.values());
  await f.waitCountdown();
  await f.card('now', undefined, { formValues: undefined });
  await retry;
  assert.equal(f.writes.filter(w => w.send).length, 1);
});

test('an accepted attachment reports its own click receipt and a rejected one is explicit', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const clickId = 'attach-click-0001';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId,
    formValues: f.cardValues(),
    mailAttachment: { filename: 'notes.txt', bytes: 12 },
  });
  assert.deepEqual(f.receipts, [{ type: 'card-action-ack', clickId, status: 'accepted' }]);
  await f.advance(2000);
  assert.equal(f.current().attachments[0]?.filename, 'notes.txt');
  const rejectedId = 'attach-click-0002';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: rejectedId,
    formValues: {},
  });
  assert.deepEqual(f.receipts.at(-1), { type: 'card-action-ack', clickId: rejectedId, status: 'rejected' });
});

test('an attachment click is rejected when account selection fails before saving', async () => {
  let rejectAccount = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => (rejectAccount ? { ok: false, message: 'Gmail 账号未授权' } : undefined),
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  rejectAccount = true;
  const clickId = 'attach-select-fail-0001';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId,
    formValues: f.cardValues(),
    mailAttachment: { filename: 'notes.txt', bytes: 12 },
  });
  assert.deepEqual(f.receipts.at(-1), {
    type: 'card-action-ack', clickId, status: 'rejected', note: 'Gmail 账号未授权',
  });
  await f.advance(2000);
  assert.equal(f.writes.filter(w => !w.send).length, 0);
});

test('a rejected attachment keeps an earlier unsaved edit scheduled for autosave', async () => {
  let rejectAccount = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => (rejectAccount ? { ok: false, message: 'Gmail 账号未授权' } : undefined),
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const typed = { ...f.cardValues(), subject: '保存中的主题' };
  await f.card('change', typed);
  rejectAccount = true;
  const clickId = 'attach-select-fail-keep-save';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId,
    formValues: typed,
    mailAttachment: { filename: 'notes.txt', bytes: 12 },
  });
  assert.deepEqual(f.receipts.at(-1), {
    type: 'card-action-ack', clickId, status: 'rejected', note: 'Gmail 账号未授权',
  });
  rejectAccount = false;
  await f.advance(2000);
  assert.equal(f.writes.filter(w => !w.send).length, 1);
  assert.equal(f.current().headers.subject, '保存中的主题');
  assert.equal(f.current().attachments.length, 0);
  const retryId = 'attach-select-retry';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: retryId,
    formValues: f.cardValues(),
    mailAttachment: { filename: 'notes.txt', bytes: 12 },
  });
  assert.deepEqual(f.receipts.at(-1), { type: 'card-action-ack', clickId: retryId, status: 'accepted' });
  await f.advance(2000);
  assert.equal(f.current().attachments.filter(a => a.filename === 'notes.txt').length, 1);
});

test('a rejected attachment during an in-flight autosave still saves the newer edit', async () => {
  let rejectAccount = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const f = fixture({
    richText: true,
    selectAccount: async () => (rejectAccount ? { ok: false, message: 'Gmail 账号未授权' } : undefined),
    write: async (request, count) => {
      if (count === 1 && !request.send) {
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'First edit' });
  const saving = f.advance(2000);
  await writeStarted.promise;
  await f.card('change', { ...f.cardValues(), subject: 'Newer edit' });
  rejectAccount = true;
  const clickId = 'attach-select-fail-during-save';
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId,
    formValues: f.cardValues(),
    mailAttachment: { filename: 'notes.txt', bytes: 12 },
  });
  assert.deepEqual(f.receipts.at(-1), {
    type: 'card-action-ack', clickId, status: 'rejected', note: 'Gmail 账号未授权',
  });
  releaseWrite.resolve();
  await saving;
  await f.advance(2000);
  assert.equal(f.current().headers.subject, 'Newer edit');
});

test('a rejected attachment does not restore an attachment consumed by an in-flight save', async () => {
  let failAccount = false;
  let writeCount = 0;
  const aStarted = Promise.withResolvers();
  const aRelease = Promise.withResolvers();
  const bStarted = Promise.withResolvers();
  const aSaved = Promise.withResolvers();
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (failAccount) {
        bStarted.resolve();
        await aSaved.promise;
        return { ok: false, message: 'Gmail 账号未授权' };
      }
      return null;
    },
    write: async (request) => {
      if (writeCount++ === 0 && request.attachments.some(a => a.filename === 'a.txt')) {
        aStarted.resolve();
        await aRelease.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-a',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'a.txt', bytes: 10, contentId: 'cid-a' },
  });
  const saving = f.advance(2000);
  await aStarted.promise;
  failAccount = true;
  const pendingB = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-b',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.txt', bytes: 6, contentId: 'cid-b' },
  });
  await bStarted.promise;
  aRelease.resolve();
  await saving;
  aSaved.resolve();
  await pendingB;
  await f.advance(2000);
  assert.deepEqual(
    f.receipts.find(receipt => receipt.clickId === 'attach-b'),
    { type: 'card-action-ack', clickId: 'attach-b', status: 'rejected', note: 'Gmail 账号未授权' },
  );
  assert.deepEqual(f.current().attachments.map(a => a.filename), ['a.txt']);
  assert.equal(f.current().editor.bodyHtml.includes('cid-a'), true);
  assert.equal(f.current().editor.bodyHtml.includes('cid-b'), false);
});

test('an attachment discarded by a fresh draft present is reported rejected', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let gate = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (gate) {
        gate = false;
        started.resolve();
        await release.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-replaced',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'gone.txt', bytes: 6 },
  });
  await started.promise;
  await f.present();
  release.resolve();
  await pending;
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-replaced')?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.current().attachments.some(a => a.filename === 'gone.txt'), false);
});

test('a queued attachment stays accepted when another edit advances the revision', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let gate = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (gate) {
        gate = false;
        started.resolve();
        await release.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-race',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'race.txt', bytes: 8 },
  });
  await started.promise;
  await f.card('change', { ...f.cardValues(), subject: 'Other edit' });
  release.resolve();
  await pending;
  assert.deepEqual(f.receipts.find(receipt => receipt.clickId === 'attach-race'), {
    type: 'card-action-ack', clickId: 'attach-race', status: 'accepted',
  });
  await f.advance(2000);
  assert.equal(f.current().attachments[0]?.filename, 'race.txt');
  assert.equal(f.current().headers.subject, 'Other edit');
});

test('an attachment selection rejects and keeps the conflict banner when an autosave reports a conflict', async () => {
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectStarted.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
    write: async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return undefined;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Local conflict' });
  const saving = f.advance(2000);
  await writeStarted.promise;
  holdSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-conflict',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'conflict.txt', bytes: 9 },
  });
  await selectStarted.promise;
  f.externalEdit({ body: 'Remote conflict' });
  releaseWrite.resolve();
  await saving;
  releaseSelect.resolve();
  await pending;
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-conflict')?.status, 'rejected');
  assert.equal(f.cards.at(-1).draft?.state, 'error');
  assert.match(f.cards.at(-1).draft?.status ?? '', /正文/);
  await f.advance(2000);
  assert.equal(f.current().attachments.some(a => a.filename === 'conflict.txt'), false);
});

test('an attachment pick is rejected when the previous save result is unconfirmed', async () => {
  const f = fixture({
    richText: true,
    write: async () => { throw new Error('lost response'); },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Unconfirmed edit' });
  await f.advance(2000);
  assert.equal(f.writes.length, 1);
  assert.equal(f.cards.at(-1).draft?.state, 'error');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-unconfirmed',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'blocked.txt', bytes: 7 },
  });
  const receipt = f.receipts.find(receipt => receipt.clickId === 'attach-unconfirmed');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /无法确认邮箱操作结果/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.cards.at(-1).draft?.state, 'error');
});

test('a send waits for an in-flight attachment pick and includes the file', async () => {
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectStarted.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  holdSelect = true;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-before-send',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'early.txt', bytes: 9 },
  });
  await selectStarted.promise;
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  releaseSelect.resolve();
  await attach;
  await sending;
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-before-send')?.status, 'accepted');
  const sendWrites = f.writes.filter(write => write.send);
  assert.equal(sendWrites.length, 1);
  assert.ok(f.writes.some(write => write.attachments.some(file => file.filename === 'early.txt')));
  assert.match(sendWrites[0]?.fields.attachmentItems ?? '', /early\.txt/);
});

test('concurrent attachment picks both complete before a waiting send', async () => {
  const selections = [];
  let armed = 2;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armed > 0) {
        armed--;
        const gate = Promise.withResolvers();
        selections.push(gate);
        await gate.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const attach = filename => f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-' + filename,
    formValues: f.cardValues(),
    mailAttachment: { filename, bytes: 5 },
  });
  const first = attach('one.txt');
  while (selections.length < 1) await new Promise(resolve => setImmediate(resolve));
  const second = attach('two.txt');
  while (selections.length < 2) await new Promise(resolve => setImmediate(resolve));
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  selections[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  selections[1].resolve();
  await Promise.all([first, second, sending]);
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-one.txt')?.status, 'accepted');
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-two.txt')?.status, 'accepted');
  const sendWrites = f.writes.filter(write => write.send);
  assert.equal(sendWrites.length, 1);
  assert.match(sendWrites[0]?.fields.attachmentItems ?? '', /one\.txt/);
  assert.match(sendWrites[0]?.fields.attachmentItems ?? '', /two\.txt/);
});

test('a send waiting for attachment selection can be cancelled by an edit', async () => {
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdSelect = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectStarted.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-cancel-wait',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'wait.txt', bytes: 6 },
  });
  await selectStarted.promise;
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  await f.card('change', { ...f.cardValues(), subject: 'Edited while waiting' });
  releaseSelect.resolve();
  await attach;
  const result = await sending;
  assert.equal(result.cancelled, true);
  assert.equal(f.writes.filter(write => write.send).length, 0);
});

test('an oversized image rejection keeps an earlier accepted attachment scheduled for autosave', async () => {
  const f = fixture({ richText: true });
  f.externalEdit({ bodyHtml: '<p>' + 'a'.repeat(63940) + '</p>' });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-small',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'a.txt', bytes: 6 },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-small')?.status, 'accepted');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-large',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'large.png', bytes: 6, contentId: 'cid-large' },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-large')?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].attachments.map((file) => file.filename), ['a.txt']);
  assert.equal(f.current().attachments.some((file) => file.filename === 'a.txt'), true);
  assert.equal(f.current().editor.bodyHtml.includes('cid-large'), false);
});

test('an attachment pick is rejected while the draft record is pending after a failed syncing card', async () => {
  let failSyncing = false;
  const f = fixture({
    richText: true,
    sendCard: (card) => {
      if (failSyncing && card.type === 'mail-draft-update' && card.draft?.state === 'syncing') {
        failSyncing = false;
        throw new Error('status unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'Pending' });
  failSyncing = true;
  await f.advance(2000);
  assert.equal(f.records()[key].state, 'pending');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-pending-record',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'late.txt', bytes: 6 },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-pending-record')?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.writes.length, 0);
  assert.equal(f.current().attachments.length, 0);
});

test('an accepted attachment survives a runtime restart before the debounce save', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-restart',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'saved.txt', bytes: 5 },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-restart')?.status, 'accepted');
  assert.equal(f.writes.length, 0);
  f.restart();
  const result = await f.tool('get');
  assert.equal(result?.ok, true);
  assert.equal(f.current().attachments.some((file) => file.filename === 'saved.txt'), true);
  assert.equal(f.writes.length, 1);
});

test('an attachment pick is rejected when an in-flight autosave fails during its waiting render', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let holdSyncing = false;
  let failSyncing = false;
  const syncingStarted = Promise.withResolvers();
  const releaseSyncing = Promise.withResolvers();
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: async (card) => {
      if (card.type === 'mail-draft-update' && card.draft?.state === 'syncing' && holdSyncing) {
        holdSyncing = false;
        syncingStarted.resolve();
        await releaseSyncing.promise;
        if (failSyncing) throw new Error('status unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'Pending' });
  holdSyncing = true;
  failSyncing = true;
  const saving = f.advance(2000);
  await syncingStarted.promise;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-render-pending',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'late.txt', bytes: 6 },
  });
  await renderHeld.promise;
  releaseSyncing.resolve();
  await saving;
  heldRender.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-render-pending')?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.writes.length, 0);
  assert.equal(f.current().attachments.length, 0);
});

test('a failed pending-attachment persist cleans the card and keeps earlier autosave armed', async () => {
  let failRecordMutate = false;
  const f = fixture({
    richText: true,
    sendCard: (card) => {
      if (failRecordMutate && card.type === 'mail-draft-records' && card.op === 'mutate') {
        failRecordMutate = false;
        throw new Error('record storage unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-first',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'first.txt', bytes: 5 },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-first')?.status, 'accepted');
  failRecordMutate = true;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-image-fails',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-image-fails')?.status, 'rejected');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), false);
  await f.advance(2000);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].attachments.map((file) => file.filename), ['first.txt']);
  assert.equal(f.current().attachments.some((file) => file.filename === 'first.txt'), true);
});

test('an attachment pick cleans the card when the post-render record read fails', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let failRecordRead = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: (card) => {
      if (failRecordRead && card.type === 'mail-draft-records' && card.op === 'read') {
        failRecordRead = false;
        throw new Error('record read unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-read-fails',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  failRecordRead = true;
  heldRender.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-read-fails')?.status, 'rejected');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), false);
  await f.advance(2000);
  assert.equal(f.writes.length, 0);
});

test('an attachment pick is rejected when its waiting card is not published', async () => {
  let blockWaiting = false;
  const f = fixture({
    richText: true,
    sendCard: (card) => {
      if (blockWaiting && card.type === 'mail-draft-update' && card.draft?.status === '修改已保留，等待同步') {
        blockWaiting = false;
        return { ok: false };
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  blockWaiting = true;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-waiting-unpublished',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  assert.deepEqual(
    f.receipts.find((item) => item.clickId === 'attach-waiting-unpublished'),
    { type: 'card-action-ack', clickId: 'attach-waiting-unpublished', status: 'rejected', note: '未能完成，请先核对邮箱中的草稿和已发送邮件。' },
  );
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), false);
  assert.equal(f.records()['card-call']?.pendingAttachments, undefined);
  await f.advance(2000);
  assert.equal(f.writes.some((write) => write.attachments.some((file) => file.filename === 'b.png')), false);
});

test('a flushed inline image stays accepted when the post-render record read fails', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let failRecordRead = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: (card) => {
      if (failRecordRead && card.type === 'mail-draft-records' && card.op === 'read') {
        failRecordRead = false;
        throw new Error('record read unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-flush-read-fail',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  await f.tool('get');
  failRecordRead = true;
  heldRender.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-flush-read-fail')?.status, 'accepted');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), true);
  await f.advance(2000);
  assert.equal(f.writes.filter((write) => write.attachments.some((file) => file.filename === 'b.png')).length, 1);
});

test('a failed waiting-card publication waits for an in-flight save of the inline image', async () => {
  const waitingSendStarted = Promise.withResolvers();
  const releaseWaiting = Promise.withResolvers();
  let blockWaiting = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  let gateWrite = false;
  const f = fixture({
    richText: true,
    sendCard: async (card) => {
      if (blockWaiting && card.type === 'mail-draft-update' && card.draft?.status === '修改已保留，等待同步') {
        blockWaiting = false;
        waitingSendStarted.resolve();
        await releaseWaiting.promise;
        return { ok: false };
      }
    },
    write: async (request) => {
      if (request.send) return null;
      if (gateWrite && request.attachments.some((file) => file.filename === 'b.png')) {
        gateWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  blockWaiting = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-wait-inflight-save',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await waitingSendStarted.promise;
  gateWrite = true;
  const getting = f.tool('get');
  await writeStarted.promise;
  releaseWaiting.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  releaseWrite.resolve();
  await getting;
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-wait-inflight-save')?.status, 'accepted');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), true);
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'b.png').length, 1);
  assert.equal(f.writes.filter((write) => write.attachments.some((file) => file.filename === 'b.png')).length, 1);
});

test('a superseded inline image render is rejected when the newer edit drops its markup', async () => {
  const held = [];
  let holdAfter = -1;
  let armOnSelect = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armOnSelect) {
        armOnSelect = false;
        holdAfter = 0;
      }
      return null;
    },
    appContext: async () => {
      if (holdAfter < 0) return;
      if (holdAfter > 0) { holdAfter--; return; }
      holdAfter = -1;
      await new Promise((resolve) => held.push(resolve));
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-stale-image',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  while (held.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await f.card('change', { ...f.cardValues(), subject: 'New subject' });
  held.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-stale-image')?.status, 'rejected');
  const shown = f.cards.findLast((card) => card.draft).draft.fields;
  assert.equal(shown.find((field) => field.name === 'subject').value, 'New subject');
  assert.equal(shown.find((field) => field.name === 'bodyHtml').value.includes('cid-b'), false);
  await f.advance(2000);
  assert.equal(f.writes.some((write) => write.attachments.some((file) => file.filename === 'b.png')), false);
  assert.equal(f.current().attachments.some((file) => file.filename === 'b.png'), false);
});

test('a superseded inline image render is rejected when the newer edit keeps its markup', async () => {
  const held = [];
  let holdAfter = -1;
  let armOnSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armOnSelect) {
        armOnSelect = false;
        holdAfter = 0;
      }
      return null;
    },
    appContext: async () => {
      if (holdAfter < 0) return;
      if (holdAfter > 0) { holdAfter--; return; }
      holdAfter = -1;
      await new Promise((resolve) => held.push(resolve));
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'Prepared' });
  armOnSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-stale-image-kept',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  while (held.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await f.card('change', { ...f.cardValues(), subject: 'New subject' });
  held.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-stale-image-kept')?.status, 'rejected');
  const shown = f.cards.findLast((card) => card.draft).draft.fields;
  assert.equal(shown.find((field) => field.name === 'subject').value, 'New subject');
  await f.advance(2000);
  assert.equal(f.writes.some((write) => write.attachments.some((file) => file.filename === 'b.png')), false);
  assert.equal(f.records()['card-call']?.pendingAttachments, undefined);
});

test('refreshes a pending record snapshot after an autosave settles before rejecting an attachment', async () => {
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const selectEntered = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdWrite = false;
  let holdSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectEntered.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
    write: async (request) => {
      if (holdWrite && request.fields.subject === 'Changed') {
        holdWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'Changed' });
  holdWrite = true;
  const saving = f.advance(2000);
  await writeStarted.promise;
  holdSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-stale-pending',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await selectEntered.promise;
  releaseWrite.resolve();
  await saving;
  releaseSelect.resolve();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-stale-pending')?.status, 'accepted');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), true);
  await f.advance(2000);
  assert.equal(f.current().attachments.some((file) => file.filename === 'b.png'), true);
});

test('an attachment pick reconciles a save that starts during failed pending storage', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let queueGetOnRecordRead = false;
  let getting;
  let holdPendingMutation = false;
  const pendingMutationEntered = Promise.withResolvers();
  const releasePendingMutation = Promise.withResolvers();
  let f;
  f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: async (card) => {
      if (queueGetOnRecordRead && card.type === 'mail-draft-records' && card.op === 'read') {
        queueGetOnRecordRead = false;
        getting = f.tool('get');
      }
      if (card.type === 'mail-draft-records' && card.op === 'mutate' &&
          JSON.stringify(card.upsert).includes('pendingAttachments')) {
        if (holdPendingMutation) {
          holdPendingMutation = false;
          pendingMutationEntered.resolve();
          await releasePendingMutation.promise;
        }
        throw new Error('record storage unavailable');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-save-race',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  queueGetOnRecordRead = true;
  holdPendingMutation = true;
  heldRender.shift()();
  await pendingMutationEntered.promise;
  releasePendingMutation.resolve();
  await pending;
  await getting;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-save-race')?.status, 'accepted');
  assert.equal(f.current().attachments.filter((file) => file.filename === 'b.png').length, 1);
  assert.equal(f.writes.filter((write) => write.send).length, 0);
});

test('a tool get save failure after the post-render record check rejects the attachment', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let queueGet = false;
  let getting;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    write: async (request) => {
      if (request.attachments.some((file) => file.filename === 'race.txt'))
        return { ok: false, execution: 'not_executed', message: '保存失败' };
      return null;
    },
    sendCard: (card) => {
      if (queueGet && card.type === 'mail-draft-update' && card.draft?.status === '修改已保留，等待同步') {
        queueGet = false;
        getting = f.tool('get');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-get-save-error',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'race.txt', bytes: 8 },
  });
  await renderHeld.promise;
  queueGet = true;
  heldRender.shift()();
  await pending;
  await getting;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-get-save-error');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /保存失败/);
  assert.equal(f.records()['card-call']?.pendingAttachments, undefined);
  await f.advance(2000);
  assert.equal(f.current().attachments.some((file) => file.filename === 'race.txt'), false);
});

test('a rejected attachment admission fails a waiting send', async () => {
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let first = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (first) {
        first = false;
        selectStarted.resolve();
        await releaseSelect.promise;
        return { ok: false, message: '账号暂时不可用' };
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-reject-wait',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'rejected.txt', bytes: 6 },
  });
  await selectStarted.promise;
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  releaseSelect.resolve();
  await attach;
  const result = await sending;
  assert.equal(result.ok, false);
  assert.equal(result.message, '账号暂时不可用');
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-reject-wait')?.status, 'rejected');
  assert.equal(f.writes.filter(write => write.send).length, 0);
});

test('a thrown attachment rejection stays registered while its failure card is prepared', async () => {
  const copyStarted = Promise.withResolvers();
  const releaseCopy = Promise.withResolvers();
  let throwSelect = false;
  let holdCopy = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (throwSelect) {
        throwSelect = false;
        throw new Error('账号选择失败');
      }
      return null;
    },
    appContext: async () => {
      if (!holdCopy) return;
      holdCopy = false;
      copyStarted.resolve();
      await releaseCopy.promise;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  throwSelect = true;
  holdCopy = true;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-thrown-wait',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'thrown.txt', bytes: 6 },
  });
  await copyStarted.promise;
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  releaseCopy.resolve();
  await attach;
  const result = await sending;
  assert.equal(result.ok, false);
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-thrown-wait')?.status, 'rejected');
  assert.equal(f.writes.filter(write => write.send).length, 0);
});

test('an attachment pick registered before initial reads still blocks an overlapping send', async () => {
  const contextStarted = Promise.withResolvers();
  const releaseContext = Promise.withResolvers();
  let holdContext = false;
  const f = fixture({
    richText: true,
    appContext: async () => {
      if (holdContext) {
        holdContext = false;
        contextStarted.resolve();
        await releaseContext.promise;
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  holdContext = true;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-early',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'early-register.txt', bytes: 9 },
  });
  await contextStarted.promise;
  const sending = f.tool('send');
  await new Promise(resolve => setImmediate(resolve));
  releaseContext.resolve();
  await attach;
  await sending;
  const sendWrites = f.writes.filter(write => write.send);
  assert.equal(sendWrites.length, 1);
  assert.match(sendWrites[0]?.fields.attachmentItems ?? '', /early-register\.txt/);
});

test('an attachment pick rejects when a non-stale save error arrives during selection', async () => {
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectStarted.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
    write: async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return { ok: false, execution: 'not_executed', message: '保存失败' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Local edit' });
  const saving = f.advance(2000);
  await writeStarted.promise;
  holdSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-save-error',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'unwritten.txt', bytes: 9 },
  });
  await selectStarted.promise;
  releaseWrite.resolve();
  await saving;
  releaseSelect.resolve();
  await pending;
  const receipt = f.receipts.find(receipt => receipt.clickId === 'attach-save-error');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /保存失败/);
  assert.equal(f.cards.at(-1).draft?.state, 'error');
  await f.advance(2000);
  assert.equal(f.current().attachments.some(file => file.filename === 'unwritten.txt'), false);
});

test('an attachment render does not republish a stale card after a concurrent edit', async () => {
  const held = [];
  let holdAfter = -1;
  let armOnSelect = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armOnSelect) {
        armOnSelect = false;
        holdAfter = 0;
      }
      return null;
    },
    appContext: async () => {
      if (holdAfter < 0) return;
      if (holdAfter > 0) { holdAfter--; return; }
      holdAfter = -1;
      await new Promise((resolve) => held.push(resolve));
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-stale-render',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'race.txt', bytes: 8 },
  });
  while (held.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await f.card('change', { ...f.cardValues(), subject: 'New subject' });
  held.shift()();
  await pending;
  assert.deepEqual(f.receipts.find((receipt) => receipt.clickId === 'attach-stale-render'), {
    type: 'card-action-ack', clickId: 'attach-stale-render', status: 'accepted',
  });
  const shown = f.cards.findLast((card) => card.draft).draft.fields;
  assert.equal(shown.find((field) => field.name === 'subject').value, 'New subject');
  await f.advance(2000);
  assert.equal(f.current().headers.subject, 'New subject');
  assert.equal(f.current().attachments[0]?.filename, 'race.txt');
});

test('an attachment click cancels an already-armed send before its initial reads', async () => {
  const contextStarted = Promise.withResolvers();
  const releaseContext = Promise.withResolvers();
  let holdContext = false;
  const f = fixture({
    richText: true,
    autoSend: false,
    appContext: async () => {
      if (holdContext) {
        holdContext = false;
        contextStarted.resolve();
        await releaseContext.promise;
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const sending = f.tool('send');
  await f.waitCountdown();
  holdContext = true;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-during-countdown',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'late.txt', bytes: 6 },
  });
  await contextStarted.promise;
  await f.advance(10000);
  releaseContext.resolve();
  const sendResult = await sending;
  await attach;
  assert.equal(sendResult.cancelled, true);
  assert.equal(f.writes.filter(write => write.send).length, 0);
  assert.equal(f.receipts.find(receipt => receipt.clickId === 'attach-during-countdown')?.status, 'accepted');
  await f.advance(2000);
  assert.equal(f.current().attachments[0]?.filename, 'late.txt');
});

test('a save-error rejection render does not republish after a concurrent edit', async () => {
  const held = [];
  let armHold = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let holdSelect = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (holdSelect) {
        holdSelect = false;
        selectStarted.resolve();
        await releaseSelect.promise;
      }
      return null;
    },
    appContext: async () => {
      if (!armHold) return;
      armHold = false;
      await new Promise((resolve) => held.push(resolve));
    },
    write: async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return { ok: false, execution: 'unknown', message: '结果未知' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Local edit' });
  const saving = f.advance(2000);
  await writeStarted.promise;
  holdSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-save-error-stale',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'rejected.txt', bytes: 6 },
  });
  await selectStarted.promise;
  releaseWrite.resolve();
  await saving;
  armHold = true;
  releaseSelect.resolve();
  while (held.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await f.card('change', { ...f.cardValues(), subject: 'New subject' });
  held.shift()();
  await pending;
  const shown = f.cards.findLast((card) => card.draft).draft.fields;
  assert.equal(shown.find((field) => field.name === 'subject').value, 'New subject');
});

test('an attachment pick rejected by a save error during its waiting render is not accepted', async () => {
  const held = [];
  let holdAfter = -1;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const f = fixture({
    richText: true,
    appContext: async () => {
      if (holdAfter < 0) return;
      if (holdAfter > 0) { holdAfter--; return; }
      holdAfter = -1;
      await new Promise((resolve) => held.push(resolve));
    },
    write: async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return { ok: false, execution: 'not_executed', message: '保存失败' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.values(), body: 'Local edit' });
  const saving = f.advance(2000);
  await writeStarted.promise;
  holdAfter = 1;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-save-error-render',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'race.txt', bytes: 8 },
  });
  while (held.length === 0) await new Promise((resolve) => setImmediate(resolve));
  releaseWrite.resolve();
  await saving;
  held.shift()();
  await pending;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-save-error-render');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /保存失败/);
  assert.equal(f.writes.filter((write) => write.send).length, 0);
  await f.advance(2000);
  assert.equal(f.current().attachments.some((file) => file.filename === 'race.txt'), false);
});

test('a rolled-back attachment keeps its revision above completed save progress', async () => {
  let armWriteHold = false;
  let armRenderOnSelect = false;
  let holdRender = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const renderHeld = Promise.withResolvers();
  const held = [];
  let formatFail = true;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRenderOnSelect) {
        armRenderOnSelect = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => held.push(resolve));
    },
    write: async (request) => {
      if (request.send) return null;
      if (armWriteHold) {
        armWriteHold = false;
        writeStarted.resolve();
        await releaseWrite.promise;
        return null;
      }
      if (!formatFail || !request.attachments.some((a) => a.filename === 'first.txt')) return null;
      f.externalEdit({
        body: 'Changed',
        bodyHtml: '<html><body><p>Changed</p></body></html>',
        attachments: [
          ...JSON.parse(request.fields.attachmentItems),
          ...request.attachments.map((a, index) => ({ key: 'part-first-' + index, filename: a.filename, bytes: a.bytes, contentId: a.contentId })),
        ],
      });
      return { ok: true, data: { readBack: f.current() } };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), body: 'Typed', bodyHtml: '<p>Typed</p>' });
  armWriteHold = true;
  const saving = f.advance(2000);
  await writeStarted.promise;
  armRenderOnSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-rolled-back',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'first.txt', bytes: 8, contentId: 'cid-first' },
  });
  await renderHeld.promise;
  releaseWrite.resolve();
  await saving;
  held.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-rolled-back')?.status, 'accepted');
  formatFail = false;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-after-rollback',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'second.txt', bytes: 7 },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-after-rollback')?.status, 'accepted');
  await f.advance(2000);
  assert.deepEqual(f.current().attachments.map((a) => a.filename), ['first.txt', 'second.txt']);
});

test('an attachment flushed away during its waiting render is reported rejected', async () => {
  let armRenderOnSelect = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const held = [];
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRenderOnSelect) {
        armRenderOnSelect = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => held.push(resolve));
    },
    write: (request) => request.attachments.some((a) => a.filename === 'lost.txt')
      ? { ok: false, execution: 'not_executed', message: '保存失败' }
      : null,
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRenderOnSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-flushed-away',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'lost.txt', bytes: 6 },
  });
  await renderHeld.promise;
  await f.tool('get');
  await f.card('change', { ...f.cardValues(), subject: 'New subject' });
  await f.advance(2000);
  held.shift()();
  await pending;
  assert.deepEqual(
    f.receipts.find((item) => item.clickId === 'attach-flushed-away'),
    { type: 'card-action-ack', clickId: 'attach-flushed-away', status: 'rejected', note: '未能完成，请先核对邮箱中的草稿和已发送邮件。' },
  );
  assert.equal(f.current().attachments.some((file) => file.filename === 'lost.txt'), false);
});

test('a flushed attachment pick stays accepted when an in-flight save persists it during a body conflict', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let gateWrite = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    write: async (request) => {
      if (request.send) return null;
      if (gateWrite && request.attachments.some((a) => a.filename === 'b.png')) {
        gateWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), subject: 'Prepared' });
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-flush-conflict',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  gateWrite = true;
  const flushing = f.tool('get');
  await writeStarted.promise;
  await f.card('change', {
    ...f.cardValues(),
    bodyHtml: '<p style="color:red">Original</p><p>Conflicting body</p>',
  });
  heldRender.shift()();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  releaseWrite.resolve();
  await flushing;
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-flush-conflict')?.status, 'accepted');
  assert.equal(f.current().attachments.some((file) => file.filename === 'b.png'), true);
});

test('a rejected attachment settles a waiting send when recovery rendering throws', async () => {
  const selectStarted = Promise.withResolvers();
  const releaseSelect = Promise.withResolvers();
  let first = true;
  let failStatus = false;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (first) {
        first = false;
        selectStarted.resolve();
        await releaseSelect.promise;
        return { ok: false, message: '账号暂时不可用' };
      }
      return null;
    },
    sendCard: (card) => {
      if (failStatus && card.type === 'mail-draft-update' && card.statusOnly) throw new Error('status unavailable');
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-failure-render',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'rejected.txt', bytes: 6 },
  });
  await selectStarted.promise;
  const sending = f.tool('send');
  await new Promise((resolve) => setImmediate(resolve));
  failStatus = true;
  releaseSelect.resolve();
  await attach;
  let settled = false;
  sending.then(() => { settled = true; });
  for (let i = 0; i < 100 && !settled; i++) await Promise.resolve();
  assert.equal(settled, true);
  const result = await sending;
  assert.equal(result.ok, false);
  assert.equal(result.message, '账号暂时不可用');
  assert.equal(f.writes.filter((write) => write.send).length, 0);
});

test('a flushed inline image stays accepted when an unrelated attachment conflict occurs', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let gateWrite = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const original = { key: 'old', filename: 'old.txt', bytes: 1 };
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    write: async (request) => {
      if (request.send) return null;
      if (gateWrite && request.attachments.some((a) => a.filename === 'b.png')) {
        gateWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
        f.externalEdit({
          attachments: [
            { ...original, key: 'replacement' },
            { key: 'new', filename: 'b.png', bytes: 6, contentId: 'cid-b' },
          ],
        });
        return { ok: true, data: { readBack: f.current() } };
      }
      return null;
    },
  });
  f.externalEdit({ attachments: [original] });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-conflict-persisted',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  gateWrite = true;
  const flushing = f.tool('get');
  await writeStarted.promise;
  await f.card('change', removeMailAttachment(f.cardValues(), 'attachmentItems', 'old'));
  releaseWrite.resolve();
  await flushing;
  heldRender.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-conflict-persisted')?.status, 'accepted');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), true);
  assert.equal(f.current().attachments.some((file) => file.filename === 'b.png'), true);
});

test('a flushed inline image stays accepted when a successful save hits a quote mismatch', async () => {
  let armRender = false;
  let holdRender = false;
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  let gateWrite = false;
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    write: async (request) => {
      if (request.send) return null;
      if (gateWrite && request.attachments.some((a) => a.filename === 'b.png')) {
        gateWrite = false;
        writeStarted.resolve();
        await releaseWrite.promise;
        return {
          ok: true,
          data: {
            readBack: {
              ...f.current(),
              fingerprint: 'quote-mismatch-saved',
              headers: { ...f.current().headers, 'in-reply-to': 'other-parent' },
              editor: { ...f.current().editor, bodyHtml: request.fields.bodyHtml, quote: '', quoteHtml: '' },
              attachments: [{ key: 'new', filename: 'b.png', bytes: 6, contentId: 'cid-b' }],
            },
          },
        };
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', {
    ...f.cardValues(),
    quote: 'Quoted text',
    quoteHtml: '<p>Quoted text</p>',
  });
  armRender = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-quote-mismatch',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'b.png', bytes: 6, contentId: 'cid-b' },
  });
  await renderHeld.promise;
  gateWrite = true;
  const flushing = f.tool('get');
  await writeStarted.promise;
  releaseWrite.resolve();
  await flushing;
  heldRender.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-quote-mismatch')?.status, 'accepted');
  assert.equal(f.cardValues().bodyHtml.includes('cid-b'), true);
});

test('a rejected attachment is removed from a newer edit and does not duplicate on retry', async () => {
  const renderHeld = Promise.withResolvers();
  const held = [];
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  let armWriteHold = false;
  let armRenderOnSelect = false;
  let holdRender = false;
  let writeCount = 0;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRenderOnSelect) {
        armRenderOnSelect = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => held.push(resolve));
    },
    write: async (request) => {
      if (request.send) return null;
      if (armWriteHold) {
        armWriteHold = false;
        writeStarted.resolve();
        await releaseWrite.promise;
        return { ok: false, execution: 'not_executed', message: '保存失败' };
      }
      return null;
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), body: 'Typed', bodyHtml: '<p>Typed</p>' });
  armWriteHold = true;
  const saving = f.advance(2000);
  await writeStarted.promise;
  armRenderOnSelect = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-rejected-newer',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'rejected.txt', bytes: 6, contentId: 'cid-rejected' },
  });
  await renderHeld.promise;
  await f.card('change', {
    ...f.cardValues(),
    subject: 'New subject',
    bodyHtml: '<p>Caption <img src="cid:cid-rejected"></p>',
  });
  releaseWrite.resolve();
  await saving;
  held.shift()();
  await pending;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-rejected-newer')?.status, 'rejected');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-rejected-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'rejected.txt', bytes: 6, contentId: 'cid-retry' },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-rejected-retry')?.status, 'accepted');
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'rejected.txt').length, 1);
  assert.equal(f.current().editor.bodyHtml.includes('cid-rejected'), false);
  assert.equal(f.current().editor.bodyHtml.includes('Caption'), true);
  assert.equal(f.current().editor.bodyHtml.split('cid-retry').length - 1, 1);
  assert.equal(f.current().headers.subject, 'New subject');
});

test('a rejected attachment that cancelled a send restores the draft view', async () => {
  let rejectAccount = false;
  const f = fixture({
    richText: true,
    autoSend: false,
    selectAccount: async () => (rejectAccount ? { ok: false, message: 'Gmail 账号未授权' } : undefined),
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  const sending = f.tool('send');
  await f.waitCountdown();
  rejectAccount = true;
  const attach = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-cancel-rejected',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'late.txt', bytes: 6 },
  });
  const sendResult = await sending;
  await attach;
  assert.equal(sendResult.cancelled, true);
  assert.deepEqual(f.receipts.find((item) => item.clickId === 'attach-cancel-rejected'), {
    type: 'card-action-ack', clickId: 'attach-cancel-rejected', status: 'rejected', note: 'Gmail 账号未授权',
  });
  const last = f.cards.at(-1);
  assert.equal(last.draft?.state, 'error');
  assert.equal(last.draft?.pendingSend, undefined);
});

test('a handoff error rolls back the unsaved attachment markup before rejecting', async () => {
  let holdRecordRead = false;
  let holdToolRead = false;
  const recordReadHeld = Promise.withResolvers();
  const releaseRecordRead = Promise.withResolvers();
  const toolReadHeld = Promise.withResolvers();
  const releaseToolRead = Promise.withResolvers();
  const f = fixture({
    richText: true,
    sendCard: async (card) => {
      if (card.type !== 'mail-draft-records' || card.op !== 'read') return;
      if (holdRecordRead) {
        holdRecordRead = false;
        recordReadHeld.resolve();
        await releaseRecordRead.promise;
      } else if (holdToolRead) {
        holdToolRead = false;
        toolReadHeld.resolve();
        await releaseToolRead.promise;
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.card('change', { ...f.cardValues(), body: 'Local change', bodyHtml: '<p>Local change</p>' });
  holdRecordRead = true;
  holdToolRead = true;
  const pending = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-handoff-error',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'handoff.txt', bytes: 8, contentId: 'cid-handoff' },
  });
  await recordReadHeld.promise;
  f.externalEdit({ body: 'Remote conflict', bodyHtml: '<p>Remote conflict</p>' });
  const getting = f.tool('get');
  await new Promise((resolve) => setImmediate(resolve));
  releaseRecordRead.resolve();
  await toolReadHeld.promise;
  await new Promise((resolve) => setImmediate(resolve));
  releaseToolRead.resolve();
  await pending;
  await getting;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-handoff-error');
  assert.equal(receipt?.status, 'rejected');
  const shown = f.cards.findLast((card) => card.draft).draft.fields;
  const bodyHtml = shown.find((field) => field.name === 'bodyHtml')?.value ?? '';
  assert.equal(bodyHtml.includes('cid-handoff'), false);
});

test('a committed pending handoff with a lost response is accepted and saved once', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  f.loseNextRecordMutateResponse();
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-response',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-once' },
  });
  const receipt = f.receipts.find((item) => item.clickId === 'attach-lost-response');
  assert.equal(receipt?.status, 'accepted');
  await f.advance(2000);
  assert.equal(f.records()[key]?.pendingAttachments, undefined);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'once.txt').length, 1);
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'once.txt').length, 1);
});

test('a lost handoff response with a failed recovery read stays unconfirmed and avoids duplicates', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  f.loseNextRecordMutateResponse();
  f.failReadAfterLostResponse();
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-read',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-once' },
  });
  const receipt = f.receipts.find((item) => item.clickId === 'attach-lost-read');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /尚未确认/);
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-read-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-retry' },
  });
  const retry = f.receipts.find((item) => item.clickId === 'attach-lost-read-retry');
  assert.equal(retry?.status, 'rejected');
  assert.match(retry?.note ?? '', /尚未确认/);
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'once.txt').length, 0);
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-read-restored-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-retry-restored' },
  });
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'once.txt').length, 1);
});

test('a saved attachment is accepted when its waiting render resumes during deletion', async () => {
  const waitingHeld = Promise.withResolvers();
  const releaseWaiting = Promise.withResolvers();
  const deleteReadHeld = Promise.withResolvers();
  const releaseDeleteRead = Promise.withResolvers();
  let gateWaiting = false;
  let waitingCalls = 0;
  let armDeleteRead = false;
  const f = fixture({
    richText: true,
    appContext: async () => {
      if (!gateWaiting) return;
      if (++waitingCalls !== 2) return;
      gateWaiting = false;
      waitingHeld.resolve();
      await releaseWaiting.promise;
    },
    read: async () => {
      if (!armDeleteRead) return;
      armDeleteRead = false;
      deleteReadHeld.resolve();
      await releaseDeleteRead.promise;
      return { ok: false, execution: 'not_executed', message: '删除未执行' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  gateWaiting = true;
  const attaching = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-saved-deleting',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'saved.txt', bytes: 5, contentId: 'cid-saved' },
  });
  await waitingHeld.promise;
  assert.equal((await f.tool('get'))?.ok, true);
  armDeleteRead = true;
  const deleting = f.tool('delete', { sourceCallId: 'delete-call' });
  await deleteReadHeld.promise;
  releaseWaiting.resolve();
  await attaching;
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-saved-deleting')?.status, 'accepted');
  releaseDeleteRead.resolve();
  await deleting;
  assert.equal(f.current().attachments.filter((file) => file.filename === 'saved.txt').length, 1);
});

test('a failed pending cleanup keeps the edit unconfirmed and blocks retry', async () => {
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  const deleteReadHeld = Promise.withResolvers();
  const releaseDeleteRead = Promise.withResolvers();
  let armRender = false;
  let holdRender = false;
  let armDeleteOnRead = false;
  let armDeleteRead = false;
  let failCleanup = false;
  let deleting;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: async (card) => {
      if (armDeleteOnRead && card.type === 'mail-draft-records' && card.op === 'read') {
        armDeleteOnRead = false;
        armDeleteRead = true;
        deleting = f.tool('delete', { sourceCallId: 'delete-call' });
      }
      if (card.type !== 'mail-draft-records' || card.op !== 'mutate') return;
      const text = JSON.stringify(card.upsert);
      if (failCleanup && !text.includes('pendingAttachments')) {
        failCleanup = false;
        return { ok: false };
      }
    },
    read: async () => {
      if (!armDeleteRead) return;
      armDeleteRead = false;
      deleteReadHeld.resolve();
      await releaseDeleteRead.promise;
      return { ok: false, execution: 'not_executed', message: '删除未执行' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const attaching = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-cleanup-fail',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pending-fail.txt', bytes: 5, contentId: 'cid-pf' },
  });
  await renderHeld.promise;
  armDeleteOnRead = true;
  heldRender.shift()();
  await deleteReadHeld.promise;
  failCleanup = true;
  releaseDeleteRead.resolve();
  await deleting;
  await attaching;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-cleanup-fail');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /尚未确认/);
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-cleanup-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pending-fail.txt', bytes: 5, contentId: 'cid-pf-retry' },
  });
  const retry = f.receipts.find((item) => item.clickId === 'attach-cleanup-retry');
  assert.equal(retry?.status, 'rejected');
  assert.match(retry?.note ?? '', /尚未确认/);
  assert.equal(f.writes.filter((write) => !write.send).length, 0);
  assert.equal(f.records()[key]?.state, 'pending');
  f.restart();
  assert.equal((await f.tool('get'))?.ok, true);
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-cleanup-retry-restored',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pending-fail.txt', bytes: 5, contentId: 'cid-pf-retry-restored' },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-cleanup-retry-restored')?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'pending-fail.txt').length, 0);
});

test('a lost handoff response during deletion reconciles the pending reference for retry', async () => {
  const renderHeld = Promise.withResolvers();
  const heldRender = [];
  const deleteReadHeld = Promise.withResolvers();
  const releaseDeleteRead = Promise.withResolvers();
  let armRender = false;
  let holdRender = false;
  let armDeleteOnRead = false;
  let armDeleteRead = false;
  let deleting;
  const f = fixture({
    richText: true,
    selectAccount: async () => {
      if (armRender) {
        armRender = false;
        holdRender = true;
      }
      return null;
    },
    appContext: async () => {
      if (!holdRender) return;
      holdRender = false;
      renderHeld.resolve();
      await new Promise((resolve) => heldRender.push(resolve));
    },
    sendCard: async (card) => {
      if (armDeleteOnRead && card.type === 'mail-draft-records' && card.op === 'read') {
        armDeleteOnRead = false;
        armDeleteRead = true;
        deleting = f.tool('delete');
      }
    },
    read: async () => {
      if (!armDeleteRead) return;
      armDeleteRead = false;
      deleteReadHeld.resolve();
      await releaseDeleteRead.promise;
      return { ok: false, execution: 'not_executed', message: '删除未执行' };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armRender = true;
  const attaching = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-deleting',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'late.txt', bytes: 4, contentId: 'cid-late' },
  });
  await renderHeld.promise;
  f.loseNextRecordMutateResponse();
  armDeleteOnRead = true;
  heldRender.shift()();
  await deleteReadHeld.promise;
  releaseDeleteRead.resolve();
  await deleting;
  await attaching;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-lost-deleting');
  assert.equal(receipt?.status, 'rejected');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-deleting-retry',
    formValues: f.values(),
    mailAttachment: { filename: 'late.txt', bytes: 4, contentId: 'cid-late-retry' },
  });
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'late.txt').length, 1);
});

test('deleting a draft clears its pending attachment references', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-delete-pending',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pending.txt', bytes: 7, contentId: 'cid-pending' },
  });
  assert.ok(f.records()[key]?.pendingAttachments?.length);
  const result = await f.tool('delete');
  assert.equal(result?.ok, true);
  assert.equal(f.records()[key]?.state, 'deleted');
  assert.equal(f.records()[key]?.pendingAttachments, undefined);
});

test('a lost waiting-card write still restores pending inline image markup after restart', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  f.failNextCardPersist();
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-card-persist',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pic.png', bytes: 7, contentId: 'cid-lost-card' },
  });
  assert.equal(f.receipts.find((item) => item.clickId === 'attach-lost-card-persist')?.status, 'accepted');
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  await f.advance(2000);
  assert.equal(f.current().editor.bodyHtml.includes('cid-lost-card'), true);
  assert.equal(f.current().attachments.some((file) => file.filename === 'pic.png'), true);
});

test('a restored pending inline image stays removed after the user deletes its markup', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-image-remove',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pic.png', bytes: 7, contentId: 'cid-removed' },
  });
  await f.card('change', { ...f.cardValues(), bodyHtml: '<p>Original</p>' });
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  await f.advance(2000);
  assert.equal(f.current().editor.bodyHtml.includes('cid-removed'), false);
});

test('a failed card write while removing inline markup still stays removed after restart', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-removed-stale-card',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pic.png', bytes: 7, contentId: 'cid-removed-stale-card' },
  });
  f.failNextCardPersist();
  await f.card('change', { ...f.cardValues(), bodyHtml: '<p>Original</p>' });
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineRemoved, true);
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineInserted, undefined);
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  await f.advance(2000);
  assert.equal(f.current().editor.bodyHtml.includes('cid-removed-stale-card'), false);
  assert.equal(f.current().attachments.some((file) => file.filename === 'pic.png'), true);
});

test('removing inline markup while a stale conflict is unresolved stays removed after restart', async () => {
  const f = fixture({ richText: true });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-stale-conflict',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pic.png', bytes: 7, contentId: 'cid-stale-conflict' },
  });
  await f.card('change', { ...f.cardValues(), subject: 'Local subject' });
  f.externalEdit({ subject: 'Remote subject' });
  await f.flush();
  assert.equal(f.cards.at(-1).draft?.state, 'error');
  await f.card('change', { ...f.cardValues(), bodyHtml: '<p>Original</p>' });
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineRemoved, true);
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineInserted, undefined);
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  assert.equal(JSON.stringify(read?.data?.cardEdits ?? {}).includes('cid-stale-conflict'), false);
});

test('a lost handoff response with failed recovery and cleanup keeps the record pending', async () => {
  let failCleanup = false;
  const f = fixture({
    richText: true,
    sendCard: (card) => {
      if (!failCleanup || card.type !== 'mail-draft-records' || card.op !== 'mutate') return;
      if (!JSON.stringify(card.upsert).includes('pendingAttachments')) {
        failCleanup = false;
        return { ok: false };
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  f.loseNextRecordMutateResponse();
  f.failReadAfterLostResponse();
  failCleanup = true;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-read-cleanup',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-once-cleanup' },
  });
  const receipt = f.receipts.find((item) => item.clickId === 'attach-lost-read-cleanup');
  assert.equal(receipt?.status, 'rejected');
  assert.match(receipt?.note ?? '', /尚未确认/);
  assert.equal(f.records()[key]?.state, 'pending');
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-lost-read-cleanup-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'once.txt', bytes: 5, contentId: 'cid-retry-cleanup' },
  });
  const retry = f.receipts.find((item) => item.clickId === 'attach-lost-read-cleanup-retry');
  assert.equal(retry?.status, 'rejected');
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'once.txt').length, 0);
});

test('an image removed before handoff stays removed after a failed removal card write', async () => {
  let armHold = false;
  const waitingHeld = Promise.withResolvers();
  const releaseWaiting = Promise.withResolvers();
  let f;
  f = fixture({
    richText: true,
    sendCard: async (card) => {
      if (!armHold || card.type !== 'mail-draft-update' || card.draft?.state !== 'draft') return;
      if (!card.draft.fields?.some((field) => String(field.value ?? '').includes('cid-remove-before-handoff'))) return;
      armHold = false;
      f.cards.push(copy(card));
      waitingHeld.resolve();
      await releaseWaiting.promise;
      return { ok: true };
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  armHold = true;
  const picking = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-remove-before-handoff',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'pic.png', bytes: 7, contentId: 'cid-remove-before-handoff' },
  });
  await waitingHeld.promise;
  f.failNextCardPersist();
  await f.card('change', { ...f.cardValues(), bodyHtml: '<p>Original</p>' });
  releaseWaiting.resolve();
  await picking;
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineRemoved, true);
  assert.equal(f.records()[key]?.pendingAttachments?.[0]?.inlineInserted, undefined);
  f.restart();
  const read = await f.tool('get');
  assert.equal(read?.ok, true);
  await f.advance(2000);
  assert.equal(f.current().editor.bodyHtml.includes('cid-remove-before-handoff'), false);
  assert.equal(f.current().attachments.some((file) => file.filename === 'pic.png'), true);
});

test('a save completed while pending cleanup waits is accepted as the handoff outcome', async () => {
  let armRecoveryRead = false;
  let getting;
  let key;
  let expectCleanupRequests = false;
  let heldFirst;
  const releaseFirst = Promise.withResolvers();
  let f;
  f = fixture({
    richText: true,
    beforeLock: async (name) => {
      if (!expectCleanupRequests || name !== 'mail-compose:' + key) return;
      if (!heldFirst) {
        heldFirst = true;
        await releaseFirst.promise;
      } else {
        releaseFirst.resolve();
      }
    },
    sendCard: async (card) => {
      if (card.type !== 'mail-draft-records') return;
      if (card.op === 'mutate' && JSON.stringify(card.upsert).includes('pendingAttachments')) {
        armRecoveryRead = true;
        return;
      }
      if (card.op === 'read' && armRecoveryRead) {
        armRecoveryRead = false;
        expectCleanupRequests = true;
        getting = f.tool('get');
      }
    },
  });
  await f.present();
  key = f.cards.at(-1).draft.key;
  f.loseNextRecordMutateResponse();
  f.failReadAfterLostResponse();
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-save-during-cleanup',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'during-cleanup.txt', bytes: 5, contentId: 'cid-during-cleanup' },
  });
  await getting;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-save-during-cleanup');
  assert.equal(receipt?.status, 'accepted');
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'during-cleanup.txt').length, 1);
});

test('a saved pick wins before the recovery liveness rollback', async () => {
  let key;
  let recoveryHeld = false;
  let deleteHeld = false;
  const recoveryRequested = Promise.withResolvers();
  const releaseRecovery = Promise.withResolvers();
  const deleteRequested = Promise.withResolvers();
  const releaseDelete = Promise.withResolvers();
  let f;
  f = fixture({
    richText: true,
    remove: async () => ({ ok: false, execution: 'not_executed', message: '删除未执行' }),
    beforeLock: async (name, fn) => {
      if (name !== 'mail-compose:' + key) return;
      const source = String(fn);
      if (!recoveryHeld && source.includes('recoveryReadFailed')) {
        recoveryHeld = true;
        recoveryRequested.resolve();
        await releaseRecovery.promise;
        return;
      }
      if (recoveryHeld && !deleteHeld && source.includes('deleteStarted')) {
        deleteHeld = true;
        deleteRequested.resolve();
        await releaseDelete.promise;
      }
    },
  });
  await f.present();
  key = f.cards.at(-1).draft.key;
  f.loseNextRecordMutateResponse();
  const attaching = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:attach:' + key,
    callId: 'card-call',
    clickId: 'attach-saved-before-liveness',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'saved-before-liveness.txt', bytes: 5, contentId: 'cid-saved-before-liveness' },
  });
  await recoveryRequested.promise;
  await f.tool('get');
  const deleting = f.tool('delete', { sourceCallId: 'delete-during-recovery' });
  await deleteRequested.promise;
  releaseRecovery.resolve();
  await attaching;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-saved-before-liveness');
  assert.equal(receipt?.status, 'accepted');
  releaseDelete.resolve();
  await deleting;
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'saved-before-liveness.txt').length, 1);
});

test('a rejected waiting-card render rolls back the unsaved pick', async () => {
  let failWaiting = false;
  const f = fixture({
    richText: true,
    sendCard: async (card) => {
      if (failWaiting && card.type === 'mail-draft-update' &&
          JSON.stringify(card.draft?.fields ?? []).includes('cid-throw-waiting')) {
        failWaiting = false;
        f.cards.push(copy(card));
        throw new Error('waiting card reply lost');
      }
    },
  });
  await f.present();
  const key = f.cards.at(-1).draft.key;
  failWaiting = true;
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-throw-waiting',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'throw-waiting.png', bytes: 7, contentId: 'cid-throw-waiting' },
  });
  const first = f.receipts.find((item) => item.clickId === 'attach-throw-waiting');
  assert.equal(first?.status, 'rejected');
  await f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-throw-waiting-retry',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'throw-waiting.png', bytes: 7, contentId: 'cid-throw-waiting-retry' },
  });
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'throw-waiting.png').length, 1);
  assert.equal(f.current().editor.bodyHtml.includes('src="cid:cid-throw-waiting"'), false);
});

test('an in-flight upload settles before an inactive pick is discarded', async () => {
  const waitingHeld = Promise.withResolvers();
  const releaseWaiting = Promise.withResolvers();
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const deleteRequested = Promise.withResolvers();
  let key;
  let heldWaiting = false;
  let f;
  f = fixture({
    richText: true,
    remove: async () => ({ ok: false, execution: 'not_executed', message: '删除未执行' }),
    beforeLock: async (name, fn) => {
      if (name === 'mail-compose:' + key && String(fn).includes('deleteStarted')) deleteRequested.resolve();
    },
    write: async (request) => {
      if (request.attachments.some((file) => file.filename === 'inflight.png')) {
        writeStarted.resolve();
        await releaseWrite.promise;
      }
    },
    sendCard: async (card) => {
      if (!heldWaiting && card.type === 'mail-draft-update' &&
          JSON.stringify(card.draft?.fields ?? []).includes('cid-inflight')) {
        heldWaiting = true;
        waitingHeld.resolve();
        await releaseWaiting.promise;
        return { ok: true };
      }
    },
  });
  await f.present();
  key = f.cards.at(-1).draft.key;
  const attaching = f.hostMessage({
    type: 'event',
    name: 'card-action',
    actionId: 'mail:image:' + key,
    callId: 'card-call',
    clickId: 'attach-inflight',
    formValues: f.cardValues(),
    mailAttachment: { filename: 'inflight.png', bytes: 7, contentId: 'cid-inflight' },
  });
  await waitingHeld.promise;
  const getting = f.tool('get');
  await writeStarted.promise;
  const deleting = f.tool('delete', { sourceCallId: 'delete-inflight' });
  await deleteRequested.promise;
  releaseWaiting.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  releaseWrite.resolve();
  await attaching;
  await getting;
  await deleting;
  const receipt = f.receipts.find((item) => item.clickId === 'attach-inflight');
  assert.equal(receipt?.status, 'accepted');
  await f.advance(2000);
  assert.equal(f.current().attachments.filter((file) => file.filename === 'inflight.png').length, 1);
});
