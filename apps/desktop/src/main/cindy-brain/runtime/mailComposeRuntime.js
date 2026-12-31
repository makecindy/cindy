var cindyMail = (function () {
  "use strict";
  function formatMailFields(input, additions, format) {
    const fields = { ...input };
    if (typeof fields.bodyHtml !== 'string') return { fields };
    const items = JSON.parse(fields.attachmentItems || '[]');
    const files = [...items, ...(additions || [])];
    const cid = value => (value || '').replace(/^<|>$/g, '');
    const ids = files.map(f => cid(f.contentId)).filter(Boolean);
    let issue = new Set(ids).size !== ids.length ? 'duplicateImage' : undefined;
    const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
      'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/pdf': 'pdf', 'text/plain': 'txt' };
    let renamed = false;
    for (const file of items) {
      const extension = extensions[(file.mimeType || '').toLowerCase()];
      if (extension && !/\.[^./\\]+$/.test(file.filename || '')) {
        file.filename = (file.filename || 'attachment') + '.' + extension;
        renamed = true;
      }
    }
    if (renamed) fields.attachmentItems = JSON.stringify(items);
    for (const name of ['bodyHtml', 'quoteHtml']) {
      const source = fields[name] || '';
      if (!source) continue;
      const doc = new DOMParser().parseFromString(source, 'text/html');
      const fullDocument = /<!doctype\s|<\/?(?:html|head|body)(?:\s|>)/i.test(source);
      let changed = fullDocument;
      if (fullDocument) {
        const container = name === 'quoteHtml' ? doc.body.querySelector('blockquote') || doc.body : doc.body;
        const wrapper = doc.createElement('div');
        for (const element of [doc.documentElement, doc.body])
          for (const attr of element.attributes) {
            if (attr.name === 'style') wrapper.style.cssText += ';' + attr.value;
            else wrapper.setAttribute(attr.name, attr.value);
          }
        for (const [attr, prop] of [['bgcolor', 'background-color'], ['text', 'color']])
          if (doc.body.hasAttribute(attr) && !wrapper.style.getPropertyValue(prop))
            wrapper.style.setProperty(prop, doc.body.getAttribute(attr));
        if (doc.body.hasAttribute('background') && !wrapper.style.backgroundImage)
          wrapper.style.backgroundImage = 'url(' + JSON.stringify(doc.body.getAttribute('background')) + ')';
        doc.querySelectorAll('meta, base, title').forEach(node => node.remove());
        while (container.firstChild) wrapper.appendChild(container.firstChild);
        for (const node of [...doc.head.childNodes].reverse())
          if (node.nodeType === 8 || node.nodeName === 'STYLE') wrapper.prepend(node);
        container.appendChild(wrapper);
      }
      const checkImage = value => {
        value = value.trim();
        const match = files.find(f => f.previewUrl === value && cid(f.contentId));
        if (match) return 'cid:' + cid(match.contentId);
        if (/^cid:/i.test(value)) {
          let id = value.slice(4);
          try { id = decodeURIComponent(id); } catch (_) { }
          if (!ids.includes(cid(id))) issue ||= 'missingImage';
        } else if (/^(?:cindy-media|xdt-image|blob|file):/i.test(value)) issue ||= 'localImage';
        return value;
      };
      const checkCss = value => value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi,
        (all, doubleQuoted, singleQuoted, bare) => {
          const url = doubleQuoted ?? singleQuoted ?? bare, next = checkImage(url);
          return next === url.trim() ? all : 'url("' + next + '")';
        });
      const checkSrcset = value => {
        let position = 0, copied = 0, output = '';
        while (position < value.length) {
          while (/[\t\n\f\r ,]/.test(value[position] || '') && position < value.length) position++;
          const start = position;
          while (position < value.length && !/[\t\n\f\r ]/.test(value[position])) position++;
          const token = value.slice(start, position), url = token.replace(/,+$/, '');
          if (!url) break;
          output += value.slice(copied, start) + checkImage(url);
          copied = start + url.length;
          if (token.endsWith(',')) continue;
          let depth = 0;
          while (position < value.length) {
            const char = value[position++];
            if (char === '(') depth++;
            else if (char === ')') depth = Math.max(0, depth - 1);
            else if (char === ',' && !depth) break;
          }
        }
        return output + value.slice(copied);
      };
      for (const element of doc.querySelectorAll('[src], [srcset], [background], [style], style')) {
        for (const attr of ['src', 'background']) if (element.hasAttribute(attr)) {
          const before = element.getAttribute(attr), after = checkImage(before);
          if (before !== after) { element.setAttribute(attr, after); changed = true; }
        }
        for (const attr of ['style', 'srcset']) if (element.hasAttribute(attr)) {
          const before = element.getAttribute(attr);
          const after = attr === 'style' ? checkCss(before) : checkSrcset(before);
          if (before !== after) { element.setAttribute(attr, after); changed = true; }
        }
        if (element.nodeName === 'STYLE') {
          const before = element.textContent, after = checkCss(before);
          if (before !== after) { element.textContent = after; changed = true; }
        }
      }
      if (changed) {
        for (const node of [...doc.head.childNodes].reverse())
          if (node.nodeType === 8 || node.nodeName === 'STYLE') doc.body.prepend(node);
        fields[name] = doc.body.innerHTML;
      }
      const plain = name === 'bodyHtml' ? 'body' : 'quote';
      if (format !== 'text' && !fields[plain]?.trim()) {
        const textRoot = doc.body.cloneNode(true);
        textRoot.querySelectorAll('style, script, title').forEach(n => n.remove());
        textRoot.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
        textRoot.querySelectorAll('p, div, tr, li, blockquote, h1, h2, h3, h4').forEach(n => n.append('\n'));
        fields[plain] = (plain === 'quote' ? '\n\n' : '') + textRoot.textContent.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      }
    }
    if (Object.entries(fields).some(([name, value]) => typeof value !== 'string' || value.length > (name.endsWith('Html') ? 64000 : 16000))) issue ||= 'formatTooLarge';
    return { fields, issue };
  }
  function create(adapter) {
    if (
      !adapter ||
      typeof adapter.providerName !== "string" ||
      !adapter.providerName ||
      !["server", "local"].includes(adapter.draftStorage) ||
      ["selectAccount", "readDraft", "writeDraft"].some(
        (name) => typeof adapter[name] !== "function",
      )
    ) {
      throw new Error(
        "Mail compose requires an account/read/write adapter and explicit draft storage.",
      );
    }
    async function mailCopy() {
      var provider = adapter.providerName;
      var locale = "en";
      try {
        var response = await fetch("/app-context");
        var data = await response.json();
        locale = data.context.locale;
      } catch (_) {
      }
      return locale === "zh-CN"
        ? {
            from: "发件人",
            to: "收件人",
            cc: "抄送",
            bcc: "密送",
            subject: "主题",
            body: "正文",
            quote: "引用内容",
            quoteIncluded: "已附原文",
            quoteOmitted: "未附原文",
            addingQuote: "正在添加引用",
            removingQuote: "正在移除引用",
            addQuote: "未附原文 · 添加引用",
            senderQuote: "已引用 {sender} 的原邮件",
            quoteInBody: "请在正文中核对原文引用",
            quoteUnavailable: "无法读取原邮件，请重新核对草稿。",
            quoteEmpty: "原邮件没有可引用的正文。",
            quoteMismatch: "邮箱保存的引用与草稿不一致，请核对后发送。",
            attachmentItems: "附件",
            send: "发送",
            delete: "删除草稿",
            deleting: "正在删除草稿…",
            deleted: "草稿已删除",
            deleteFailed: "未能删除草稿，请重试。",
            countdown: "{seconds} 秒后发送",
            cancel: "撤销",
            sendNow: "立即发送",
            cancelled: "已撤销发送，草稿已保留。",
            saved:
              adapter.draftStorage === "server"
                ? "已同步到 " + provider
                : "已保存到本地草稿",
            syncing:
              adapter.draftStorage === "server"
                ? "正在同步到 " + provider + "…"
                : "正在保存本地草稿…",
            preparingSend:
              adapter.draftStorage === "server"
                ? "正在同步草稿，随后发送…"
                : "正在保存本地草稿，随后发送…",
            waiting: "修改已保留，等待同步",
            sending: "正在发送…",
            sent: "邮件已发送",
            busy: "正在处理…",
            failed: "未能完成，请先核对邮箱中的草稿和已发送邮件。",
            unavailable:
              "此草稿无法在卡片中完整编辑，请通过邮箱插件重新读取并核对。",
            missing: "草稿卡片已失效，请让助手重新读取这份草稿。",
            recoveryConflict: "{fields}有两处修改无法自动合并。卡片上的编辑已保留，请核对后再发送。",
            continued: "已交给助手继续处理",
            continue: "继续处理",
            continueFailed: "邮件已发送，但未能继续任务。可点击“继续处理”。",
            review: "草稿已更新，请检查后再发送。",
            duplicateImage: "正文图片引用重复，请让助手重新关联图片后再发送。",
            missingImage: "正文中的图片缺少对应附件，请补上图片或删除该图片后再发送。",
            localImage: "正文图片仍使用本地地址，请将图片作为内嵌附件插入后再发送。",
            formatTooLarge: "整理后的邮件超过编辑大小上限，请让助手缩减内容后再发送。",
            formatNotRetained: "邮箱插件未保留整理后的邮件格式，草稿已保留，请让助手检查插件后再发送。",
          }
        : {
            from: "From",
            to: "To",
            cc: "Cc",
            bcc: "Bcc",
            subject: "Subject",
            body: "Message",
            quote: "Quoted message",
            quoteIncluded: "Original message included",
            quoteOmitted: "Original message not included",
            addingQuote: "Adding quote",
            removingQuote: "Removing quote",
            addQuote: "Original message not included · Add quote",
            senderQuote: "Original message from {sender} included",
            quoteInBody: "Check the quoted history in the message body",
            quoteUnavailable: "Could not read the original message. Check the draft again.",
            quoteEmpty: "The original message has no quotable body.",
            quoteMismatch: "The saved quote differs from the draft. Review it before sending.",
            attachmentItems: "Attachments",
            send: "Send",
            delete: "Delete draft",
            deleting: "Deleting draft…",
            deleted: "Draft deleted",
            deleteFailed: "Could not delete the draft. Please try again.",
            countdown: "Sending in {seconds}s",
            cancel: "Undo",
            sendNow: "Send now",
            cancelled: "Send cancelled. Draft retained.",
            saved:
              adapter.draftStorage === "server"
                ? "Synced to " + provider
                : "Saved to local draft",
            syncing:
              adapter.draftStorage === "server"
                ? "Syncing to " + provider + "…"
                : "Saving local draft…",
            preparingSend:
              adapter.draftStorage === "server"
                ? "Syncing draft before sending…"
                : "Saving local draft before sending…",
            waiting: "Changes retained, waiting to sync",
            sending: "Sending…",
            sent: "Message sent",
            busy: "Working…",
            failed:
              "Unable to complete. Check the draft and Sent folder in your mailbox before taking further action.",
            unavailable:
              "This draft cannot be edited in full here. Read and review it through the mail plugin.",
            missing:
              "This draft card is no longer available. Ask the assistant to read the saved draft again.",
            recoveryConflict: "Conflicting edits in {fields}. Your card edits are retained; review them before sending.",
            continued: "Handed back to the assistant",
            continue: "Continue",
            continueFailed:
              "Message sent, but the task could not continue. Select Continue.",
            review: "Draft updated. Review it before sending.",
            duplicateImage: "Inline images have duplicate references. Ask the assistant to reconnect them before sending.",
            missingImage: "An inline image has no matching attachment. Add the image or remove it before sending.",
            localImage: "An image still uses a local address. Insert it as an inline attachment before sending.",
            formatTooLarge: "The formatted message exceeds the editor size limit. Ask the assistant to shorten it before sending.",
            formatNotRetained: "The mail plugin did not retain the formatted content. The draft is saved; ask the assistant to check the plugin before sending.",
          };
    }
    const mailEdits = new Map();
    function validBaseValues(candidate) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return false;
      const entries = Object.entries(candidate);
      if (!entries.length || entries.length > 16) return false;
      if (!["to", "cc", "bcc", "subject", "body"].every((name) => Object.prototype.hasOwnProperty.call(candidate, name))) return false;
      if (entries.some(([name, value]) => typeof value !== "string" || value.length > (name === "bodyHtml" || name === "quoteHtml" ? 64000 : 16000))) return false;
      return JSON.stringify(candidate).length <= 200000;
    }
    async function mailRecords(change, protectedKey) {
      return navigator.locks.request(
        adapter.storageLock || "mail-compose-records",
        async function () {
          var loaded;
          try {
            loaded = await cindy.send({ type: "mail-draft-records", op: "read" });
          } catch (_) {
            loaded = null;
          }
          if (!loaded || loaded.ok !== true || !loaded.records || typeof loaded.records !== "object" || Array.isArray(loaded.records))
            throw Object.assign(new Error("草稿卡片状态无法读取，请检查邮箱。"), { code: "MAIL_KV_READ_FAILED" });
          var records = loaded.records;
          if (!change) return records;
          var beforeKeys = Object.keys(records);
          var beforeSnapshot = new Map(beforeKeys.map(function (id) { return [id, JSON.stringify(records[id])]; }));
          var result = change(records);
          var now = Date.now();
          var upsert = {};
          var remove = [];
          for (const [id, rec] of Object.entries(records)) {
            if (!beforeSnapshot.has(id) || beforeSnapshot.get(id) !== JSON.stringify(rec)) {
              if (id === protectedKey && rec && typeof rec === "object") {
                rec.updatedAt = now;
              }
              upsert[id] = rec;
            }
          }
          for (const id of beforeKeys) {
            if (!Object.prototype.hasOwnProperty.call(records, id)) {
              remove.push(id);
            }
          }
          if (!Object.keys(upsert).length && !remove.length) return result;
          var saved;
          try {
            saved = await cindy.send({
              type: "mail-draft-records",
              op: "mutate",
              upsert: upsert,
              remove: remove,
              ...(protectedKey ? { protectedKey: protectedKey } : {}),
            });
          } catch (_) {
            saved = null;
          }
          if (!saved || saved.ok !== true)
            throw Object.assign(
              new Error("草稿卡片状态无法保存，邮件未再次发送，请先检查邮箱。"),
              { code: "MAIL_KV_WRITE_FAILED" },
            );
          return result;
        },
      );
    }
    const restoringSends = new Map();
    function findEditByCallId(callId) {
      for (const edit of mailEdits.values()) if (edit.callId === callId) return edit;
    }
    async function mailStatus(callId, text, action, working, sourceCallId, state, pendingSend, cancelLabel) {
      const targetEdit = findEditByCallId(callId);
      const resolvedState = state || (working ? "sending" : "error");
      const preparingOwner =
        resolvedState === "sending" && !pendingSend && cancelLabel
          ? targetEdit?.pendingSend
          : undefined;
      const shown = await cindy.send({ type: "mail-draft-update", callId,
        ...(sourceCallId ? { sourceCallId } : {}),
        statusOnly: { status: text, state: resolvedState, pendingSend,
          ...(cancelLabel ? { cancelLabel } : {}),
          ...(action ? { continueLabel: action } : {}) } });
      if (shown?.ok && targetEdit) {
        targetEdit.preparingCard = preparingOwner;
        targetEdit.restoredPreparing = undefined;
      }
      return shown;
    }
    function isLiveDraft(key, edit) {
      return mailEdits.get(key) === edit && !edit.sent && !edit.sending && !edit.deleting && !edit.pendingSend;
    }
    function draftValues(readBack) {
      const values = Object.fromEntries(['to', 'cc', 'bcc', 'subject'].map(name => [name, readBack.headers[name] || '']));
      Object.assign(values, { body: readBack.editor.body || '', quote: readBack.editor.quote || '' });
      if (adapter.richText) Object.assign(values, {
        bodyHtml: readBack.editor.bodyHtml || '<div>' + values.body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</div>',
        quoteHtml: readBack.editor.quoteHtml || '',
        attachmentItems: JSON.stringify(readBack.attachments.map(a => ({ key: a.key, filename: a.filename, bytes: a.bytes, contentId: a.contentId || '', mimeType: a.mimeType, previewUrl: a.previewUrl }))),
      });
      return values;
    }
    function attachmentKey(file) {
      return JSON.stringify([file?.path ?? null, file?.filename ?? null, file?.bytes ?? null, file?.sha256 ?? null, file?.contentId ?? null]);
    }
    function mergeInlineIntent(record, current) {
      if (!Array.isArray(record?.pendingAttachments) || !Array.isArray(current?.pendingAttachments)) return;
      const byKey = new Map(current.pendingAttachments.map(attachment => [attachmentKey(attachment), attachment]));
      record.pendingAttachments = record.pendingAttachments.map(attachment => {
        const live = byKey.get(attachmentKey(attachment));
        if (!live || typeof live !== 'object' || typeof attachment !== 'object') return attachment;
        if (live.inlineInserted === true) {
          if (attachment.inlineInserted === true && attachment.inlineRemoved === undefined) return attachment;
          const { inlineRemoved, ...rest } = attachment;
          return { ...rest, inlineInserted: true };
        }
        if (live.inlineRemoved === true) {
          if (attachment.inlineInserted === undefined && attachment.inlineRemoved === true) return attachment;
          const { inlineInserted, ...rest } = attachment;
          return { ...rest, inlineRemoved: true };
        }
        if (attachment.inlineInserted === undefined && attachment.inlineRemoved === undefined) return attachment;
        const { inlineInserted, inlineRemoved, ...rest } = attachment;
        return rest;
      });
    }
    function hasQuote(fields) {
      return Boolean(fields?.quote?.trim() || fields?.quoteHtml?.trim());
    }
    function quoteParent(readBack) {
      return readBack.headers['in-reply-to'] || '';
    }
    function validQuote(quote) {
      return quote && typeof quote.quote === 'string' && quote.quote.length <= 16000 &&
        (!adapter.richText || (typeof quote.quoteHtml === 'string' && quote.quoteHtml.length <= 64000)) && hasQuote(quote);
    }
    function comparable(name, value) {
      if (name !== 'attachmentItems') return (value || '').replace(/\r\n/g, '\n');
      return JSON.stringify(JSON.parse(value || '[]').map(a =>
        [a.key, (a.contentId || '').replace(/^<|>$/g, ''), a.filename, a.bytes]).sort());
    }
    function removedAttachmentKeys(before, after) {
      const original = JSON.parse(before), kept = new Set(JSON.parse(after).map(file => file.key));
      const remaining = original.filter(file => kept.has(file.key));
      if (remaining.length === original.length ||
          comparable('attachmentItems', JSON.stringify(remaining)) !== comparable('attachmentItems', after)) return;
      return new Set(original.filter(file => !kept.has(file.key)).map(file => file.key));
    }
    function attachmentInputBase(edit, displayed, incoming) {
      const current = edit.fields.attachmentItems;
      if (displayed !== current && current === edit.inputFields?.attachmentItems &&
          displayed === draftValues(edit.readBack).attachmentItems && removedAttachmentKeys(current, incoming)) return current;
      return displayed;
    }
    function sameFields(a, b) {
      return Object.keys(b).every(name => comparable(name, a[name]) === comparable(name, b[name]));
    }
    function mergeText(base, local, remote) {
      function range(next) {
        let start = 0, end = base.length, last = next.length;
        while (start < end && start < last && base[start] === next[start]) start++;
        while (end > start && last > start && base[end - 1] === next[last - 1]) { end--; last--; }
        return { start, end, text: next.slice(start, last) };
      }
      const a = range(local), b = range(remote);
      if ((a.start === b.start && (a.start === a.end || b.start === b.end)) ||
          !(a.end <= b.start || b.end <= a.start)) return undefined;
      let result = base;
      for (const edit of [a, b].sort((x, y) => y.start - x.start))
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
      return result;
    }
    function mergeFields(base, local, remote) {
      if (adapter.richText) {
        if (base) base = formatMailFields(base, [], 'text').fields;
        local = formatMailFields(local, [], 'text').fields;
        remote = formatMailFields(remote, [], 'text').fields;
      }
      const fields = { ...remote }, conflicts = [];
      for (const name of Object.keys(remote)) {
        const l = local[name] ?? '', r = remote[name], b = base?.[name];
        if (comparable(name, l) === comparable(name, r)) continue;
        if (b !== undefined && comparable(name, l) === comparable(name, b)) continue;
        if (b !== undefined && comparable(name, r) === comparable(name, b)) { fields[name] = l; continue; }
        let merged;
        if (b !== undefined && ['body', 'quote', 'bodyHtml', 'quoteHtml'].includes(name))
          merged = mergeText(b.replace(/\r\n/g, '\n'), l.replace(/\r\n/g, '\n'), r.replace(/\r\n/g, '\n'));
        if (merged !== undefined && merged.length <= (name.endsWith('Html') ? 64000 : 16000)) fields[name] = merged;
        else { fields[name] = l; conflicts.push(name); }
      }
      return { fields, conflicts };
    }
    async function conflictError(conflicts) {
      if (!conflicts.length) return undefined;
      const copy = await mailCopy();
      const labels = [...new Set(conflicts.map(n => copy[n.replace(/Html$/, '')] || n))];
      return { ok: false, execution: 'not_executed', stale: true, conflicts,
        message: copy.recoveryConflict.replace('{fields}', labels.join(' / ')) };
    }
    async function restoreMailDraft(key, callId, sourceCallId, options) {
      const restoreSend = options?.forSend
        ? restoringSends.get(key) || { cancelled: false, published: false }
        : undefined;
      if (restoreSend) restoringSends.set(key, restoreSend);
      return navigator.locks.request('mail-restore:' + key, async function () {
        try {
          if (mailEdits.has(key)) return restoreSend?.cancelled ? 'cancelled' : true;
          const record = (await mailRecords())[key];
          if (!record || record.callId !== callId || record.state !== 'draft') return false;
          const saved = await cindy.send({ type: 'mail-draft-read', callId, ...(sourceCallId ? { sourceCallId } : {}) });
          const card = saved?.ok && saved.draft;
          if (!card || card.key !== key || card.accountId !== record.account || card.draftId !== record.draftId) return false;
          let restoreCopy;
          if (restoreSend && !restoreSend.cancelled) {
            restoreCopy = await mailCopy();
            if (!restoreSend.cancelled) {
              const shown = await mailStatus(callId, restoreCopy.preparingSend, "", true, sourceCallId, "sending", undefined, restoreCopy.cancel);
              if (shown?.ok) restoreSend.published = true;
            }
          }
          let account, result;
          try {
            account = await adapter.selectAccount(record.account);
            if (!account.ok) throw new Error('Mail account unavailable');
            result = await adapter.readDraft({ record: { ...record }, sourceCallId });
          } catch (error) {
            if (restoreSend?.published) {
              const copy = restoreCopy || await mailCopy();
              await mailStatus(callId, copy.failed, "", false, sourceCallId, "error");
            }
            throw error;
          }
          const readBack = result?.ok && result.data?.readBack;
          if (!readBack || readBack.status !== 'read_back' || readBack.draftId !== record.draftId || !readBack.editor) {
            if (restoreSend?.published) {
              const copy = restoreCopy || await mailCopy();
              await mailStatus(callId, copy.failed, "", false, sourceCallId, "error");
            }
            throw new Error('Mail draft unavailable');
          }
          const remote = draftValues(readBack);
          const local = { ...remote, ...Object.fromEntries(card.fields.filter(f => f.name !== 'attachmentBase').map(f => [f.name, f.value])) };
          const base = card.baseValues;
          const merged = mergeFields(base, local, remote);
          const active = await mailRecords(records => {
            const current = records[key];
            if (!current || current.callId !== callId || current.state !== 'draft' || current.fingerprint !== record.fingerprint) return false;
            current.locator = readBack.locator;
            current.fingerprint = readBack.fingerprint;
            return true;
          }, key);
          if (!active) {
            if (restoreSend?.published) {
              const copy = restoreCopy || await mailCopy();
              await mailStatus(callId, copy.failed, "", false, sourceCallId, "error");
            }
            return false;
          }
          const pendingAttachments = Array.isArray(record.pendingAttachments) ? record.pendingAttachments : [];
          if (pendingAttachments.length) {
            let restoredHtml = typeof merged.fields.bodyHtml === 'string' ? merged.fields.bodyHtml : '';
            for (const attachment of pendingAttachments) {
              if (!attachment || typeof attachment !== 'object') continue;
              const contentId = attachment.contentId;
              if (typeof contentId !== 'string' || !contentId) continue;
              const escapedCid = contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (attachment.inlineRemoved === true) {
                restoredHtml = restoredHtml.replace(new RegExp('<p><img\\b[^>]*\\bsrc="cid:' + escapedCid + '"[^>]*></p>|<img\\b[^>]*\\bsrc="cid:' + escapedCid + '"[^>]*>', 'g'), '');
                continue;
              }
              if (attachment.inlineInserted !== true) continue;
              if (new RegExp('<img\\b[^>]*\\bsrc="cid:' + escapedCid + '"').test(restoredHtml)) continue;
              const alt = String(attachment.filename || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
              restoredHtml += '<p><img src="cid:' + contentId + '" alt="' + alt + '" style="max-width:100%"></p>';
            }
            if (restoredHtml !== merged.fields.bodyHtml) merged.fields.bodyHtml = restoredHtml;
          }
          const restoredAdditions = pendingAttachments.map(attachment => {
            if (!attachment || typeof attachment !== 'object' ||
                (!('inlineInserted' in attachment) && !('inlineRemoved' in attachment))) return attachment;
            const { inlineInserted, inlineRemoved, ...rest } = attachment;
            return rest;
          });
          mailEdits.set(key, { fields: merged.fields, revision: sameFields(merged.fields, remote) && !pendingAttachments.length ? 0 : 1,
            savedRevision: 0, savedAttachments: new Set(), callId, readBack, error: await conflictError(merged.conflicts),
            ...(pendingAttachments.length ? { additions: restoredAdditions } : {}),
            inputFields: local, conflictBase: merged.conflicts.length ? base : undefined,
            ...(restoreSend?.published && !restoreSend.cancelled ? { restoredPreparing: true } : {}) });
          return restoreSend?.cancelled ? 'cancelled' : true;
        } finally {
          if (restoreSend && restoringSends.get(key) === restoreSend) restoringSends.delete(key);
        }
      });
    }
    async function showMailDraft(
      message,
      account,
      readBack,
      note,
      settledKey,
      edits,
      renderOnly,
      unconfirmed,
      sendView,
      canPublish,
      resolvedCopy,
    ) {
      var copy = resolvedCopy || await mailCopy();
      if (canPublish && !canPublish()) return false;
      if (!readBack || readBack.status !== "read_back") return false;
      var editor = readBack.editor;
      const originalValues = editor ? draftValues(readBack) : {};
      let quoteError;
      if (!renderOnly && editor && readBack.replyQuoteExpected && !hasQuote(originalValues) &&
          !editor.quoteInBody && quoteParent(readBack) && adapter.readReplyQuote) {
        try {
          const original = await adapter.readReplyQuote({ record: { account: account.accountId, draftId: readBack.draftId }, readBack });
          if (original !== null && !validQuote(original)) throw new Error('Invalid reply quote');
          if (original) edits = { ...originalValues, quote: original.quote, ...(adapter.richText ? { quoteHtml: original.quoteHtml } : {}) };
        } catch (_) { quoteError = copy.quoteUnavailable; note = quoteError; }
      }
      const formatted = editor && adapter.richText && !renderOnly ? formatMailFields(edits || originalValues, undefined, editor.format) : undefined;
      if (formatted) {
        edits = formatted.fields;
        if (formatted.issue) note = copy[formatted.issue];
        else if (!sameFields(edits, originalValues)) note ||= copy.waiting;
      }
      var fields = ["to", "cc", "bcc", "subject", "body", "quote"].map(
        function (name) {
          return {
            name: name,
            label: copy[name],
            value: originalValues[name] || '',
            ...(name === "body" || name === "quote" ? { multiline: true } : {}),
            ...(name === "to" || name === "cc" ? { row: "recipients" } : {}),
            ...(["to", "cc", "bcc"].includes(name)
              ? { kind: "recipients" }
              : {}),
            ...(name === "quote" || (name === "bcc" && !readBack.headers.bcc)
              ? { collapsed: true }
              : {}),
          };
        },
      );
      if (adapter.richText === true && editor) {
        if (editor.format !== 'text') fields.find(f => f.name === 'body').kind = 'hidden';
        fields.push({ name: 'bodyHtml', label: copy.body, kind: editor.format === 'text' ? 'hidden' : 'mail-html', value: originalValues.bodyHtml });
        fields.push({ name: 'quoteHtml', label: copy.quote, kind: 'hidden', value: originalValues.quoteHtml });
        fields.push({ name: 'attachmentItems', label: 'Attachments', kind: 'mail-attachments', value: originalValues.attachmentItems });
      }
      if (edits)
        fields.forEach(function (field) {
          field.value = edits[field.name];
        });
      var values = Object.fromEntries(fields.map((f) => [f.name, f.value]));
      var key = renderOnly ? settledKey : crypto.randomUUID();
      if (!editor || (!editor.editable && !adapter.richText) || fields.some(f => typeof f.value !== 'string' || f.value.length > (f.name.endsWith('Html') ? 64000 : 16000))) return false;
      if (adapter.richText && validBaseValues({ ...values, attachmentBase: values.attachmentItems })) {
        const snapshot = { name: 'attachmentBase', label: 'Attachments', kind: 'hidden', value: values.attachmentItems };
        if (JSON.stringify([...fields, snapshot]).length <= 200000) fields.push(snapshot);
      }
      const activeEdit = mailEdits.get(key);
      const parent = quoteParent(readBack);
      const displayed = hasQuote(values);
      if (activeEdit && hasQuote(originalValues)) activeEdit.lastQuote =
        { parent, quote: originalValues.quote, quoteHtml: originalValues.quoteHtml };
      const previousQuote = activeEdit?.lastQuote?.parent === parent && activeEdit.lastQuote;
      const canAddQuote = !editor.quoteInBody && !displayed && !hasQuote(originalValues) && (previousQuote || (parent && typeof adapter.readReplyQuote === 'function'));
      const quoteField = fields.find(f => f.name === 'quote');
      if (displayed !== hasQuote(originalValues)) quoteField.label = displayed ? copy.addingQuote : copy.removingQuote;
      else if (displayed) {
        const sender = editor.quoteSender;
        quoteField.label = typeof sender === 'string' && sender.length <= 80 && sender.trim() && !/[\r\n]/.test(sender)
          ? copy.senderQuote.replace('{sender}', () => sender) : copy.quoteIncluded;
      } else if (parent || previousQuote) quoteField.label = editor.quoteInBody ? copy.quoteInBody : copy.quoteOmitted;
      else fields = fields.filter(f => f !== quoteField);
      const candidateBase = activeEdit?.error?.stale && !activeEdit.conflictBase ? undefined : (activeEdit?.conflictBase || originalValues);
      let safeBaseValues;
      if (validBaseValues(candidateBase)) safeBaseValues = candidateBase;
      else if (candidateBase && adapter.richText) {
        const normalizedBase = formatMailFields(candidateBase, [], 'text').fields;
        if (validBaseValues(normalizedBase)) safeBaseValues = normalizedBase;
      }
      var draft = { accountId: account.accountId, draftId: readBack.draftId, key,
        ...(safeBaseValues ? { baseValues: safeBaseValues } : {}),
        from: readBack.headers.from || account.accountEmail, fields,
        attachments: readBack.attachments.map(a => a.filename || a.mimeType || ""),
        ...(readBack.images ? { images: readBack.images } : {}),
        state: sendView ? sendView.state : unconfirmed ? "unconfirmed" : note === copy.syncing ? "syncing" : note && note !== copy.waiting ? "error" : "draft",
        status: sendView ? sendView.status : note || copy.saved, sendLabel: copy.send, sendingLabel: copy.sending, fromLabel: copy.from,
        ...(sendView?.cancelLabel ? { cancelLabel: sendView.cancelLabel } : {}),
        ...(sendView?.pendingSend ? { pendingSend: sendView.pendingSend } : {}),
        ...(canAddQuote ? { addQuoteLabel: copy.addQuote } : {}),
        ...(typeof adapter.deleteDraft === "function" ? { deleteLabel: copy.delete } : {}) };
      if (!renderOnly)
        await mailRecords(function (records) {
          if (
            Object.keys(records).some(function (id) {
              return (
                id !== settledKey &&
                records[id].account === account.accountId &&
                records[id].draftId === readBack.draftId &&
                records[id].state !== "draft"
              );
            })
          ) {
            throw Object.assign(new Error("此草稿有待核对的操作，请先检查邮箱。"), { code: "MAIL_DRAFT_PENDING" });
          }
          Object.keys(records).forEach(function (id) {
            if (
              records[id].account === account.accountId &&
              records[id].draftId === readBack.draftId
            ) {
              cancelMailSend(id);
              clearTimeout(mailEdits.get(id)?.timer);
              mailEdits.delete(id);
              delete records[id];
            }
          });
          records[key] = {
            account: account.accountId,
            draftId: readBack.draftId,
            fingerprint: readBack.fingerprint,
            locator: readBack.locator,
            callId: message.callId,
            state: "draft",
          };
        }, key);
      if (!renderOnly)
        mailEdits.set(key, {
          fields: values,
          revision: sameFields(values, originalValues) ? 0 : 1,
          savedRevision: 0,
          savedAttachments: new Set(),
          callId: message.callId,
          readBack: readBack,
          ...(hasQuote(originalValues) ? { lastQuote: { parent, quote: originalValues.quote, quoteHtml: originalValues.quoteHtml } } : {}),
          ...(quoteError ? { error: { ok: false, execution: 'not_executed', quote: true, message: quoteError } } : {}),
          ...(formatted?.issue ? { error: { ok: false, execution: 'not_executed', format: true, message: copy[formatted.issue] } } : {}),
        });
      if (canPublish && !canPublish()) return false;
      const preparingOwner =
        renderOnly && sendView?.state === "sending" && !sendView.pendingSend && sendView.cancelLabel
          ? activeEdit?.pendingSend
          : undefined;
      const presented = await cindy.send({ type: "mail-draft-update", callId: message.callId,
        ...(message.sourceCallId ? { sourceCallId: message.sourceCallId } : {}), draft });
      if (presented?.ok && renderOnly && activeEdit) {
        activeEdit.preparingCard = preparingOwner;
        activeEdit.restoredPreparing = undefined;
      }
      const created = !renderOnly && mailEdits.get(key);
      if (presented?.ok && created && !created.error && created.revision !== created.savedRevision)
        scheduleMailSave(key, message.callId, copy.failed);
      return presented?.ok === true;
    }
    async function continueMailTask(message, record, copy, key) {
      var result;
      try {
        if (
          message.userActionToken &&
          cindy.agent &&
          typeof cindy.agent.run === "function"
        )
          result = await cindy.agent.run({
            mode: "continue",
            userActionToken: message.userActionToken,
            promptTemplate: "[UI_ACTION_TRIGGER]{{user_message}}\n{{event_json}}",
            userMessage:
              "用户已在邮件草稿卡片点击发送，邮箱服务已接受发送请求。请根据回执继续原任务，不要重复发送，也不要把接受请求说成已送达。用户可能修改过草稿；需要描述实际邮件内容时，通过此邮箱插件读取已发送邮件，不沿用之前的草稿。",
            event: {
              provider: adapter.providerName,
              account: record.account,
              draftId: record.draftId,
              receipt: record.receipt,
            },
          });
      } catch (_) {
      }
      const continued = Boolean(result && result.ok);
      const shown = await mailStatus(
        message.callId,
        continued
          ? copy.sent + " · " + copy.continued
          : copy.continueFailed,
        continued
          ? ""
          : copy.continue,
        false, undefined, "sent",
      );
      if (key) {
        try {
          await mailRecords(function (records) {
            const current = records[key];
            if (!current || current.callId !== message.callId) return;
            current.state = "sent";
            if (record.receipt && !current.receipt) current.receipt = record.receipt;
            if (continued && shown?.ok) current.continuePending = false;
            else if (!continued) current.continuePending = true;
          }, key);
        } catch (_) {
        }
      }
    }
    function scheduleMailSave(key, callId, failureMessage) {
      const edit = mailEdits.get(key);
      clearTimeout(edit.timer);
      const timer = setTimeout(() => runMailDraft(key, false, undefined, timer)
        .catch(() => (isLiveDraft(key, edit) ? mailStatus(callId, failureMessage) : undefined)), 2000);
      edit.timer = timer;
    }
    async function runMailDraft(key, send, sourceCallId, autosaveTimer, pendingSend, runContext, resolvedCopy) {
      return navigator.locks.request("mail-compose:" + key, async function () {
        var record = (await mailRecords())[key];
        if (!record)
          return {
            ok: false,
            execution: "not_executed",
            message: "草稿卡片已失效，请重新读取。",
          };
        if (record.state === "deleted" || mailEdits.get(key)?.deleting)
          return { ok: false, execution: "not_executed", message: "草稿已删除或正在删除，不能保存或发送。" };
        if (record.state === "sent")
          return {
            ok: true,
            data: {
              ...record.receipt,
              receipt: record.receipt,
              sent: true,
              alreadySent: true,
              draftId: record.draftId,
            },
          };
        if (record.state !== "draft")
          return {
            ok: false,
            execution: "unknown",
            message: "之前操作的结果尚未确认，请先检查邮箱，未再次发送。",
          };
        var selected = await adapter.selectAccount(record.account);
        if (!selected.ok) {
          if (send) {
            const currentEdit = mailEdits.get(key);
            if (currentEdit) currentEdit.sending = false;
            const copy = resolvedCopy || await mailCopy();
            await mailStatus(record.callId, selected.message || copy.failed, "", false, sourceCallId, "error");
          }
          return {
            ok: false,
            execution: "not_executed",
            message: selected.message,
          };
        }
        if (runContext) {
          runContext.record = record;
          runContext.account = selected;
        }
        var edit = mailEdits.get(key);
        if (!edit)
          return {
            ok: false,
            execution: "not_executed",
            message: "请重新读取草稿后再操作。",
          };
        if (pendingSend && edit.pendingSend !== pendingSend)
          return { ok: false, execution: "not_executed", cancelled: true };
        if (autosaveTimer !== undefined && edit.timer !== autosaveTimer)
          return { ok: true, deferred: true };
        clearTimeout(edit.timer);
        edit.timer = undefined;
        if (edit.error) return edit.error;
        var result;
        var rebased = false;
        var quoteRepaired = false;
        const canPublishActive = () => mailEdits.get(key) === edit && !edit.sent && !edit.deleting;
        try {
        do {
          if (adapter.richText) {
            const formatted = formatMailFields(edit.fields, edit.additions, edit.readBack.editor.format);
            if (!sameFields(formatted.fields, edit.fields)) { edit.fields = formatted.fields; edit.revision++; }
            if (formatted.issue) {
              const copy = resolvedCopy || await mailCopy();
              const err = { ok: false, execution: 'not_executed', format: true, message: copy[formatted.issue] };
              edit.error = err;
              await showMailDraft({ callId: record.callId, sourceCallId }, selected, edit.readBack, err.message, key, edit.fields, true, false, undefined, () => canPublishActive() && edit.error === err, copy);
              return err;
            }
          }
          var revision = edit.revision;
          var fields = { ...edit.fields };
          var additions = (edit.additions || []).slice();
          var sending = send && revision === edit.savedRevision;
          if (!send && revision === edit.savedRevision)
            return {
              ok: true,
              data: { draftId: record.draftId, readBack: edit.readBack },
            };
          if (sending) edit.sending = true;
          else edit.syncing = true;
          record.state = "pending";
          await mailRecords(function (records) {
            mergeInlineIntent(record, records[key]); records[key] = record;
          }, key);
          if (sending) {
            const copy = resolvedCopy || await mailCopy();
            await showMailDraft(
              { callId: record.callId, sourceCallId },
              selected,
              edit.readBack,
              undefined,
              key,
              fields,
              true,
              false,
              { state: "sending", status: copy.sending },
              () => canPublishActive() && edit.sending,
              copy,
            );
          } else {
            const copy = resolvedCopy || await mailCopy();
            const preparingPending = edit.pendingSend?.phase === "preparing" ? edit.pendingSend : undefined;
            const preparing = Boolean(preparingPending);
            await showMailDraft({ callId: record.callId, sourceCallId }, selected,
              edit.readBack, preparing ? undefined : copy.syncing, key, edit.fields, true, false,
              preparing ? { state: "sending", status: copy.preparingSend, cancelLabel: copy.cancel } : undefined,
              preparing
                ? () => canPublishActive() && edit.pendingSend === preparingPending && preparingPending.phase === "preparing"
                : () => isLiveDraft(key, edit) && edit.revision === revision,
              copy);
          }
          var response = undefined;
          try {
            response = await adapter.writeDraft({
              record: { ...record },
              account: selected,
              fields: fields,
              attachments: additions,
              readBack: edit.readBack,
              send: sending,
              sourceCallId: sourceCallId,
            });
          } catch (_) {
          } finally {
            if (!sending) edit.syncing = false;
          }
          result = response || {
            ok: false,
            execution: "unknown",
            message: "无法确认邮箱操作结果，请先检查邮箱，未再次发送。",
          };
          if (
            result.ok &&
            (sending
              ? result.data?.sent !== true ||
                !result.data.receipt ||
                typeof result.data.receipt !== "object" ||
                Array.isArray(result.data.receipt)
              : result.data?.readBack?.status !== "read_back" ||
                result.data.readBack.draftId !== record.draftId)
          ) {
            result = {
              ok: false,
              execution: "unknown",
              message: "邮箱返回的操作回执不完整，请核对邮箱，未再次发送。",
            };
          }
          if (!result.ok) {
            edit.sending = false;
            if (!rebased && result.execution === 'not_executed' && result.stale) {
              let latest = typeof result.stale === 'object' ? result.stale : undefined;
              if (!latest) {
                const fetched = await adapter.readDraft({ record: { ...record }, sourceCallId });
                latest = fetched?.ok && fetched.data?.readBack;
              }
              if (latest?.status === 'read_back' && latest.draftId === record.draftId && latest.editor) {
                const base = draftValues(edit.readBack), remote = draftValues(latest);
                const merged = mergeFields(base, edit.fields, remote);
                edit.inputFields = { ...edit.fields };
                edit.fields = merged.fields;
                edit.conflictBase = merged.conflicts.length ? base : undefined;
                edit.readBack = latest;
                edit.revision++;
                edit.savedRevision = sameFields(merged.fields, remote) ? edit.revision : edit.revision - 1;
                record.fingerprint = latest.fingerprint;
                record.locator = latest.locator;
                record.state = 'draft';
                await mailRecords(records => { mergeInlineIntent(record, records[key]); records[key] = record; }, key);
                edit.error = await conflictError(merged.conflicts);
                if (!edit.error) {
                  rebased = true;
                  if (sending && !sameFields(fields, merged.fields)) {
                    await showMailDraft({ callId: record.callId, sourceCallId }, selected, latest, undefined, key, edit.fields, true, false, undefined, canPublishActive);
                    return { ok: true, restartCountdown: true };
                  }
                  result = { ok: true, data: { draftId: record.draftId, readBack: latest } };
                  continue;
                }
                result = edit.error;
              }
            }
            edit.error = result;
            if (result.execution === "not_executed") {
              if (additions.length && !result.stale) {
                edit.additions = (edit.additions || []).filter(a => !additions.includes(a));
                if (Array.isArray(record.pendingAttachments)) {
                  const failedKeys = new Set(additions.map(attachmentKey));
                  const remaining = record.pendingAttachments.filter(a => !failedKeys.has(attachmentKey(a)));
                  if (remaining.length) record.pendingAttachments = remaining;
                  else delete record.pendingAttachments;
                }
                for (const file of additions) if (file.contentId) {
                  edit.fields.bodyHtml = edit.fields.bodyHtml.replace(new RegExp('<p><img src="cid:' + file.contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"[^>]*></p>', 'g'), '');
                }
              }
              record.state = "draft";
              await mailRecords(function (records) {
                mergeInlineIntent(record, records[key]); records[key] = record;
              }, key);
            }
            await showMailDraft(
              { callId: record.callId, sourceCallId: sourceCallId },
              selected,
              edit.readBack,
              result.message,
              key,
              edit.fields,
              true,
              false,
              undefined,
              () => canPublishActive() && edit.error === result,
            );
            return result;
          }
          if (result.data.sent) {
            record.state = "sent";
            record.receipt = result.data.receipt;
            record.continuePending = !sourceCallId;
            delete record.pendingAttachments;
            try {
              await mailRecords(function (records) {
                mergeInlineIntent(record, records[key]); records[key] = record;
              }, key);
            } catch (_) {
            }
            edit.sent = true;
            if (sourceCallId)
              await mailStatus(
                record.callId,
                (await mailCopy()).sent,
                "",
                false,
                sourceCallId, "sent",
              );
            return result;
          }
          const previousParent = quoteParent(edit.readBack);
          const clearingQuote = hasQuote(edit.readBack.editor) && !hasQuote(fields);
          edit.readBack = result.data.readBack;
          edit.conflictBase = undefined;
          const sameParent = previousParent === quoteParent(edit.readBack);
          if (sameParent && hasQuote(fields) && !hasQuote(edit.readBack.editor) &&
              comparable('body', edit.readBack.editor.body) === comparable('body', fields.body + fields.quote) &&
              (!adapter.richText || comparable('bodyHtml', edit.readBack.editor.bodyHtml) === comparable('bodyHtml', fields.bodyHtml + fields.quoteHtml))) {
            edit.readBack = { ...edit.readBack, editor: { ...edit.readBack.editor, body: fields.body, quote: fields.quote,
              ...(adapter.richText ? { bodyHtml: fields.bodyHtml, quoteHtml: fields.quoteHtml } : {}) } };
          }
          const observed = draftValues(edit.readBack);
          let attachmentConflict = false;
          if (adapter.richText && additions.length && edit.fields.attachmentItems !== fields.attachmentItems) {
            const removed = removedAttachmentKeys(fields.attachmentItems, edit.fields.attachmentItems);
            if (removed && removedAttachmentKeys(observed.attachmentItems, fields.attachmentItems)) {
              edit.fields.attachmentItems = JSON.stringify(JSON.parse(observed.attachmentItems).filter(file => !removed.has(file.key)));
            } else if (comparable('attachmentItems', observed.attachmentItems) !== comparable('attachmentItems', fields.attachmentItems)) {
              attachmentConflict = true;
            }
          }
          const lostQuote = hasQuote(fields) && (!sameParent || (fields.quote && !observed.quote) || (fields.quoteHtml && !observed.quoteHtml));
          for (const file of additions) edit.savedAttachments?.add(file);
          if (Array.isArray(record.pendingAttachments)) {
            const savedKeys = new Set(additions.map(attachmentKey));
            const remaining = record.pendingAttachments.filter(a => !savedKeys.has(attachmentKey(a)));
            if (remaining.length) record.pendingAttachments = remaining;
            else delete record.pendingAttachments;
          }
          if (attachmentConflict || lostQuote || (clearingQuote && hasQuote(observed))) {
            record.fingerprint = edit.readBack.fingerprint;
            record.locator = edit.readBack.locator;
            record.state = 'draft';
            await mailRecords(records => { mergeInlineIntent(record, records[key]); records[key] = record; }, key);
            if (attachmentConflict) {
              edit.additions = (edit.additions || []).filter(a => !additions.includes(a));
              edit.conflictBase = fields;
              const err = await conflictError(['attachmentItems']);
              edit.error = err;
              await showMailDraft({ callId: record.callId, sourceCallId }, selected, edit.readBack, err.message, key, edit.fields, true, false, undefined, () => canPublishActive() && edit.error === err);
              return err;
            }
            if (!quoteRepaired && sameParent && !edit.readBack.editor.quoteInBody && comparable('body', fields.body) === comparable('body', observed.body) &&
                (!adapter.richText || comparable('bodyHtml', fields.bodyHtml) === comparable('bodyHtml', observed.bodyHtml))) {
              quoteRepaired = true;
              edit.additions = (edit.additions || []).filter(a => !additions.includes(a));
              if (adapter.richText && edit.fields.attachmentItems === fields.attachmentItems) edit.fields.attachmentItems = observed.attachmentItems;
              continue;
            }
            if (edit.revision === revision) {
              if (lostQuote) edit.lastQuote = sameParent ? { parent: previousParent, quote: fields.quote, quoteHtml: fields.quoteHtml } : undefined;
              edit.fields = observed;
              edit.savedRevision = revision;
            }
            const err = { ok: false, execution: 'not_executed', quote: true, message: (await mailCopy()).quoteMismatch };
            edit.error = err;
            await showMailDraft({ callId: record.callId, sourceCallId }, selected, edit.readBack, err.message, key, observed, true, false, undefined, () => canPublishActive() && edit.error === err);
            return err;
          }
          if (adapter.richText) {
            edit.additions = (edit.additions || []).filter(a => !additions.includes(a));
            if (edit.fields.attachmentItems === fields.attachmentItems) edit.fields.attachmentItems = observed.attachmentItems;
            if (edit.fields.bodyHtml === fields.bodyHtml) edit.fields.bodyHtml = edit.readBack.editor.bodyHtml || '';
            if (edit.fields.quote === fields.quote) edit.fields.quoteHtml = edit.readBack.editor.quoteHtml || '';
          }
          edit.savedRevision = revision;
          record.fingerprint = edit.readBack.fingerprint;
          record.locator = edit.readBack.locator;
          record.state = "draft";
          if (runContext) {
            runContext.record = record;
            runContext.account = selected;
          }
          await mailRecords(function (records) {
            mergeInlineIntent(record, records[key]); records[key] = record;
          }, key);
          if (adapter.richText) {
            const actual = draftValues(edit.readBack), verified = formatMailFields(actual, undefined, edit.readBack.editor.format);
            if (verified.issue || !sameFields(verified.fields, actual)) {
              const err = { ok: false, execution: 'not_executed', format: true, message: (await mailCopy()).formatNotRetained };
              edit.error = err;
              await showMailDraft({ callId: record.callId, sourceCallId }, selected, edit.readBack, err.message, key, edit.fields, true, false, undefined, () => canPublishActive() && edit.error === err);
              return err;
            }
          }
          if (autosaveTimer !== undefined && edit.timer) break;
        } while (send || edit.savedRevision !== edit.revision);
        } finally {
          edit.syncing = false;
        }
        if (isLiveDraft(key, edit)) {
          const finishedRevision = edit.revision;
          const finishedSavedRevision = edit.savedRevision;
          await showMailDraft(
            { callId: record.callId, sourceCallId: sourceCallId },
            selected,
            edit.readBack,
            finishedSavedRevision !== finishedRevision ? (await mailCopy()).waiting : undefined,
            key,
            edit.fields,
            true,
            false,
            undefined,
            () => isLiveDraft(key, edit) && edit.revision === finishedRevision && edit.savedRevision === finishedSavedRevision,
          );
        }
        return result;
      });
    }
    async function deleteMailDraft(key, sourceCallId) {
      if (typeof adapter.deleteDraft !== "function")
        return { ok: false, execution: "not_executed", message: "此邮箱插件尚不支持删除草稿。" };
      const edit = mailEdits.get(key);
      if (edit?.sending)
        return { ok: false, execution: "not_executed", message: "邮件正在发送，不能删除草稿。" };
      cancelMailSend(key, { ok: false, execution: "not_executed", cancelled: true,
        message: "用户已删除草稿，发送已取消。不要自动重新创建或发送。" });
      if (edit) { edit.deleting = true; clearTimeout(edit.timer); edit.timer = undefined; }
      return navigator.locks.request("mail-compose:" + key, async function () {
        const record = (await mailRecords())[key], copy = await mailCopy();
        if (!record || record.state === "sent") {
          if (edit) edit.deleting = false;
          return { ok: false, execution: "not_executed", message: "草稿不存在或已发送，不能删除。" };
        }
        if (record.state === "deleted")
          return { ok: true, data: { deleted: true, alreadyDeleted: true, draftId: record.draftId } };
        if (record.state !== "draft")
          return { ok: false, execution: "unknown", message: "之前操作结果尚未确认，请先检查邮箱，未执行删除。" };
        let result, deleteStarted = false;
        try {
          await mailStatus(record.callId, copy.deleting, "", true, sourceCallId, "deleting");
          const account = await adapter.selectAccount(record.account);
          if (!account.ok) result = { ...account, execution: "not_executed" };
          else {
            const latest = await adapter.readDraft({ record: { ...record }, sourceCallId });
            if (!latest?.ok || latest.data?.readBack?.status !== "read_back" ||
                latest.data.readBack.draftId !== record.draftId)
              result = { ok: false, execution: "not_executed", message: latest?.message || copy.deleteFailed };
            else {
              record.locator = latest.data.readBack.locator;
              record.fingerprint = latest.data.readBack.fingerprint;
              record.state = "pending";
              await mailRecords(records => { mergeInlineIntent(record, records[key]); records[key] = record; }, key);
              deleteStarted = true;
              result = await adapter.deleteDraft({ record: { ...record }, account, sourceCallId });
              if (result?.ok && result.data?.deleted !== true) result = undefined;
            }
          }
        } catch (_) {
          if (!deleteStarted) result = { ok: false, execution: "not_executed", message: copy.deleteFailed };
        }
        result ||= { ok: false, execution: "unknown", message: "无法确认草稿是否已删除，请先检查邮箱，不要重复操作。" };
        record.state = result.ok ? "deleted" : result.execution === "not_executed" ? "draft" : "pending";
        if (result.ok) delete record.pendingAttachments;
        if (edit) {
          edit.deleting = record.state !== "draft";
          if (!result.ok) edit.error = result;
          if (result.ok) edit.additions = [];
        }
        await mailRecords(records => { mergeInlineIntent(record, records[key]); records[key] = record; }, key);
        await mailStatus(record.callId, result.ok ? copy.deleted : result.message || copy.failed,
          "", false, sourceCallId, result.ok ? "deleted" : record.state === "draft" ? "error" : "unconfirmed");
        return result;
      });
    }
    function cancelMailSend(key, result) {
      const edit = mailEdits.get(key), pending = edit?.pendingSend;
      if (!pending || pending.phase === "sending") return false;
      pending.phase = "cancelled";
      clearTimeout(pending.timer);
      edit.pendingSend = undefined;
      pending.resolve(result || { ok: false, execution: "not_executed", cancelled: true,
        message: "用户已撤销发送，草稿已保留。不要自动重试发送，等待用户新的指示。" });
      return true;
    }
    function requestMailSend(key, sourceCallId, initialCopy) {
      const edit = mailEdits.get(key);
      if (!edit || edit.sent) return runMailDraft(key, true, sourceCallId, undefined, undefined, undefined, initialCopy);
      if (edit.pendingSend) return edit.pendingSend.promise.then(result =>
        result.ok && result.data?.sent ? { ...result, data: { ...result.data, alreadySent: true } } : result);
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const pending = { promise, resolve, phase: "preparing", sourceCallId };
      edit.pendingSend = pending;
      pending.finish = async function (finishCopy) {
        if (edit.pendingSend !== pending || pending.phase !== "waiting") return;
        pending.phase = "sending";
        edit.sending = true;
        clearTimeout(pending.timer);
        try {
          const result = await runMailDraft(key, true, sourceCallId, undefined, undefined, undefined, finishCopy);
          if (result.restartCountdown) {
            edit.sending = false;
            pending.phase = 'preparing';
            await prepare(finishCopy);
            return;
          }
          if (!result.ok) edit.sending = false;
          resolve(result);
          return result;
        }
        catch (_) {
          edit.sending = false;
          const result = { ok: false, execution: "unknown", message: "无法确认发送结果，请核对邮箱，不要重复发送。" };
          resolve(result);
          return result;
        } finally {
          if (edit.pendingSend === pending && pending.phase === 'sending') edit.pendingSend = undefined;
        }
      };
      async function prepare(copyOverride) {
        const canPublishPreparing = () =>
          mailEdits.get(key) === edit &&
          edit.pendingSend === pending &&
          pending.phase === "preparing" &&
          !edit.sent &&
          !edit.deleting;
        try {
          let rejectedAdmission;
          while (attachmentAdmissionsByKey.get(key)?.size) {
            const admissions = [...attachmentAdmissionsByKey.get(key)];
            pending.waitingAttachments = true;
            let outcomes;
            try {
              outcomes = await Promise.all(admissions);
            } finally {
              pending.waitingAttachments = false;
            }
            if (edit.pendingSend !== pending || pending.phase !== 'preparing') return;
            rejectedAdmission = pending.attachmentFailure ?? outcomes.find(result => result?.accepted !== true);
            delete pending.attachmentFailure;
            if (rejectedAdmission) break;
          }
          if (!rejectedAdmission && pending.attachmentFailure) {
            rejectedAdmission = pending.attachmentFailure;
            delete pending.attachmentFailure;
          }
          if (rejectedAdmission) {
            if (edit.pendingSend !== pending || pending.phase !== 'preparing') return;
            edit.pendingSend = undefined;
            let failure = rejectedAdmission;
            try {
              const failCopy = copyOverride || initialCopy || await mailCopy();
              failure = rejectedAdmission ?? { ok: false, execution: 'not_executed', message: failCopy.failed };
              if (mailEdits.get(key) === edit && !edit.sent && !edit.deleting && !edit.pendingSend)
                await mailStatus(edit.callId, failure.message || failCopy.failed, "", false, sourceCallId, "error");
            } finally {
              resolve(failure ?? { ok: false, execution: 'not_executed', message: '' });
            }
            return;
          }
          if (edit.restoredPreparing) {
            edit.preparingCard = pending;
            edit.restoredPreparing = undefined;
          }
          const copy = copyOverride || initialCopy || await mailCopy();
          if (!canPublishPreparing()) return;
          const needsSync = !edit.error && (edit.syncing || edit.revision !== edit.savedRevision);
          if (needsSync && !edit.error && edit.preparingCard !== pending) {
            await mailStatus(edit.callId, copy.preparingSend, "", true, sourceCallId, "sending", undefined, copy.cancel);
            if (!canPublishPreparing()) return;
          }
          const runContext = {};
          const saved = await runMailDraft(key, false, sourceCallId, undefined, pending, runContext, copy);
          if (edit.pendingSend !== pending) return;
          if (!saved.ok || saved.data?.sent) {
            const wasPreparingCard = edit.preparingCard === pending;
            edit.pendingSend = undefined;
            if (wasPreparingCard) {
              if (edit.preparingCard === pending && !edit.pendingSend && !edit.deleting) {
                if (saved.data?.sent) {
                  await mailStatus(edit.callId, copy.sent, "", false, sourceCallId, "sent");
                } else if (!edit.sent) {
                  const failedState = saved.execution === "unknown" ? "unconfirmed" : "error";
                  await mailStatus(edit.callId, saved.message || copy.failed, "", false, sourceCallId, failedState);
                }
              }
            }
            resolve(saved);
            return;
          }
          const record = runContext.record || (await mailRecords())[key];
          const account = runContext.account || (record && await adapter.selectAccount(record.account));
          if (edit.pendingSend !== pending) return;
          const deadline = Date.now() + 10000;
          const shown = account?.ok && await showMailDraft(
            { callId: edit.callId, sourceCallId },
            account,
            edit.readBack,
            undefined,
            key,
            edit.fields,
            true,
            false,
            {
              state: "sending",
              status: copy.countdown.replace("{seconds}", "10"),
              pendingSend: { deadline, label: copy.countdown, cancelLabel: copy.cancel, sendNowLabel: copy.sendNow },
            },
            canPublishPreparing,
            copy,
          );
          if (edit.pendingSend !== pending) return;
          if (!shown) throw new Error("Countdown card unavailable");
          pending.phase = "waiting";
          pending.timer = setTimeout(pending.finish, 10000);
        } catch (_) {
          if (edit.pendingSend === pending) {
            const catchRevision = edit.revision;
            cancelMailSend(key, { ok: false, execution: "not_executed", message: "无法展示发送倒计时，邮件未发送。请重新读取草稿。" });
            const copy = await mailCopy();
            if (isLiveDraft(key, edit) && edit.revision === catchRevision) {
              await mailStatus(edit.callId, copy.failed, "", false, sourceCallId, "error");
            }
          }
        }
      }
      void prepare();
      return promise;
    }
    const attachmentAdmissionsByKey = new Map();
    async function handleMailCard(message) {
      var match = /^mail:(change|send|continue|cancel|now|attach|image|delete|quote):([a-f0-9-]{36})$/.exec(
        message.actionId || "",
      );
      if (!match || (message.formChange === true) !== (match[1] === "change"))
        return;
      if (!['attach', 'image'].includes(match[1]) || !message.mailAttachment)
        return handleMailCardInner(message);
      const admissionKey = match[2];
      const admissions = attachmentAdmissionsByKey.get(admissionKey) ?? new Set();
      attachmentAdmissionsByKey.set(admissionKey, admissions);
      let settleAdmission;
      const admission = new Promise(resolve => { settleAdmission = resolve; });
      admissions.add(admission);
      const existingPending = mailEdits.get(admissionKey)?.pendingSend;
      if (existingPending && !existingPending.waitingAttachments) cancelMailSend(admissionKey);
      let outcome;
      try {
        outcome = await handleMailCardInner(message);
        return outcome;
      } finally {
        let result = outcome;
        try {
          if (!result) {
            let message = '';
            try {
              message = (await mailCopy()).failed;
            } catch {}
            result = { ok: false, execution: 'not_executed', message };
          }
          if (result.accepted !== true) {
            const currentEdit = mailEdits.get(admissionKey);
            if (currentEdit?.pendingSend?.waitingAttachments)
              currentEdit.pendingSend.attachmentFailure ??= result;
          }
        } finally {
          settleAdmission(result ?? { ok: false, execution: 'not_executed', message: '' });
          admissions.delete(admission);
          if (!admissions.size) attachmentAdmissionsByKey.delete(admissionKey);
        }
      }
    }
    async function handleMailCardInner(message) {
      var match = /^mail:(change|send|continue|cancel|now|attach|image|delete|quote):([a-f0-9-]{36})$/.exec(
        message.actionId || "",
      );
      if (!match || (message.formChange === true) !== (match[1] === "change"))
        return;
      var key = match[2];
      var edit = mailEdits.get(key);
      if (!edit && match[1] === 'cancel' && restoringSends.has(key)) {
        restoringSends.get(key).cancelled = true;
      }
      if (!edit && ['change', 'send', 'attach', 'image', 'quote', 'cancel', 'now'].includes(match[1])) {
        const restored = await restoreMailDraft(key, message.callId, undefined, { forSend: match[1] === 'send' });
        if (restored === 'cancelled' && match[1] === 'send') return;
        edit = mailEdits.get(key);
      }
      if (edit?.deleting && match[1] !== "delete") return;
      if (
        ["change", "send", "attach", "image", "quote"].includes(match[1]) &&
        edit &&
        edit.callId === message.callId &&
        (!message.formValues ||
          ["to", "cc", "bcc", "subject", "body"].some(
            (name) => typeof message.formValues[name] !== "string",
          ) ||
          (edit.fields.quote && typeof message.formValues.quote !== "string"))
      ) {
        const copy = await mailCopy();
        if (isLiveDraft(key, edit)) await mailStatus(message.callId, copy.unavailable);
        return;
      }
      let formChanged = false;
      if (
        ["change", "send", "attach", "image", "quote"].includes(match[1]) &&
        edit &&
        edit.callId === message.callId &&
        !edit.sent &&
        !edit.sending &&
        message.formValues &&
        Object.keys(message.formValues).some(
          (name) => name !== 'attachmentBase' && message.formValues[name] !== edit.fields[name],
        )
      ) {
        const { attachmentBase, ...submitted } = message.formValues;
        const incoming = { ...edit.fields, ...submitted };
        let base = edit.error?.stale ? edit.conflictBase : edit.inputFields || edit.fields;
        if (adapter.richText && !edit.error?.stale && attachmentBase !== undefined) {
          base = { ...base, attachmentItems: attachmentInputBase(edit, attachmentBase, incoming.attachmentItems) };
        }
        const merged = mergeFields(base, incoming, edit.error?.stale ? draftValues(edit.readBack) : edit.fields);
        if (adapter.richText && incoming.quote !== base?.quote && incoming.quoteHtml === base?.quoteHtml) {
          merged.fields.quoteHtml = merged.fields.quote
            ? '<div>' + merged.fields.quote.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n?|\n/g, '<br>') + '</div>'
            : '';
        }
        const current = adapter.richText ? formatMailFields(edit.fields, [], 'text').fields : edit.fields;
        const changed = !sameFields(merged.fields, current) ||
          Boolean(merged.conflicts.length) !== Boolean(edit.error?.stale);
        if (changed) {
          formChanged = true;
          cancelMailSend(key);
          edit.conflictBase = merged.conflicts.length ? base : undefined;
          edit.fields = merged.fields;
          edit.inputFields = incoming;
          edit.revision++;
          if (!edit.error?.quote || incoming.quote !== base?.quote) {
            if (!edit.error || edit.error.execution === 'not_executed') edit.error = await conflictError(merged.conflicts);
          }
        }
      }
      let actionRevision = edit?.revision;
      const [records, copy] = await Promise.all([mailRecords(), mailCopy()]);
      var record = records[key];
      if (!record || record.callId !== message.callId) return;
      if (match[1] === "delete") { await deleteMailDraft(key); return; }
      if (record.state === "deleted") return;
      if (match[1] === "continue" && record.state === "sent") {
        await continueMailTask(message, record, copy, key);
        return;
      }
      if (!edit) {
        await mailStatus(record.callId, copy.missing);
        return;
      }
      if (
        formChanged &&
        adapter.richText &&
        typeof edit.fields.bodyHtml === 'string' &&
        Array.isArray(record.pendingAttachments)
      ) {
        const bodyHtml = edit.fields.bodyHtml;
        const recordCallId = record.callId;
        await mailRecords(records => {
          const current = records[key];
          if (!current || current.callId !== recordCallId || !Array.isArray(current.pendingAttachments)) return;
          const reconciled = current.pendingAttachments.map(attachment => {
            if (!attachment || typeof attachment !== 'object' || typeof attachment.contentId !== 'string') return attachment;
            const escapedCid = attachment.contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const inserted = new RegExp('<img\\b[^>]*\\bsrc="cid:' + escapedCid + '"').test(bodyHtml);
            if (inserted) {
              if (attachment.inlineInserted === true && attachment.inlineRemoved === undefined) return attachment;
              const { inlineInserted: _inserted, inlineRemoved: _removed, ...rest } = attachment;
              return { ...rest, inlineInserted: true };
            }
            if (attachment.inlineInserted === true) {
              const { inlineInserted: _inserted, ...rest } = attachment;
              return { ...rest, inlineRemoved: true };
            }
            return attachment;
          });
          if (reconciled.some((attachment, index) => attachment !== current.pendingAttachments[index])) {
            current.pendingAttachments = reconciled;
          }
        }, key);
      }
      if (edit.error?.stale) {
        const staleError = edit.error;
        const selected = await adapter.selectAccount(record.account);
        if (selected.ok) await showMailDraft({ callId: record.callId }, selected, edit.readBack, staleError.message, key, edit.fields, true, false, undefined, () => isLiveDraft(key, edit) && edit.error === staleError);
        return;
      }
      if (
        match[1] === "change" &&
        (record.state === "sent" || edit.sent || edit.sending)
      )
        return;
      if (match[1] === "cancel" || match[1] === "now") {
        if (edit.sent || edit.sending) return;
        if (match[1] === "now") {
          if (record.state !== "draft") return;
          if (edit.pendingSend) {
            return edit.pendingSend.finish(copy);
          } else {
            const selected = await adapter.selectAccount(record.account);
            if (selected.ok) await showMailDraft({ callId: record.callId },
              selected, edit.readBack, undefined, key, edit.fields, true, false, undefined, () => isLiveDraft(key, edit) && edit.revision === actionRevision, copy);
          }
          return;
        }
        const cancellingPreparing = edit.pendingSend?.phase === "preparing";
        if (!cancellingPreparing && record.state !== "draft") return;
        if (cancelMailSend(key) || !edit.pendingSend) {
          const selected = await adapter.selectAccount(record.account);
          if (!isLiveDraft(key, edit)) return;
          const cancelSyncing = edit.syncing;
          const cancelRevision = edit.revision;
          const cancelSavedRevision = edit.savedRevision;
          const cancelError = edit.error;
          const note = cancelError ? cancelError.message : cancelSyncing ? copy.syncing : cancelSavedRevision !== cancelRevision ? copy.waiting : undefined;
          if (selected.ok) {
            await showMailDraft({ callId: record.callId },
              selected, edit.readBack, note, key, edit.fields, true, false, undefined,
              () => isLiveDraft(key, edit) && edit.syncing === cancelSyncing && edit.revision === cancelRevision && edit.savedRevision === cancelSavedRevision && edit.error === cancelError,
              copy);
          } else {
            await mailStatus(record.callId, selected.message || copy.failed, "", false, undefined, "error");
          }
          if (isLiveDraft(key, edit) && !edit.syncing && edit.savedRevision !== edit.revision && !edit.timer && !edit.error)
            scheduleMailSave(key, record.callId, copy.failed);
        }
        return;
      }
      if (match[1] === 'quote') {
        if (record.state !== 'draft' || edit.sent || edit.sending || edit.deleting || hasQuote(edit.fields) || edit.readBack.editor.quoteInBody) return;
        cancelMailSend(key);
        let lookupNote;
        await navigator.locks.request('mail-compose:' + key, async () => {
          if (mailEdits.get(key) !== edit || edit.sent || edit.sending || edit.deleting || edit.error?.stale ||
              (edit.error && !edit.error.quote) || hasQuote(edit.fields)) return;
          const before = edit.readBack;
          const parent = quoteParent(before);
          try {
            const original = edit.lastQuote?.parent === parent ? edit.lastQuote :
              parent && await adapter.readReplyQuote?.({ record: { ...record }, readBack: before });
            if (mailEdits.get(key) !== edit || edit.deleting || edit.readBack !== before || hasQuote(edit.fields)) return;
            if (!validQuote(original)) throw new Error(original === null ? copy.quoteEmpty : copy.quoteUnavailable);
            edit.fields.quote = original.quote;
            if (adapter.richText) edit.fields.quoteHtml = original.quoteHtml;
            edit.inputFields = { ...edit.fields };
            edit.error = undefined;
            edit.revision++;
            actionRevision = edit.revision;
          } catch (error) {
            lookupNote = error?.message === copy.quoteEmpty ? copy.quoteEmpty : copy.quoteUnavailable;
          }
        });
        if (!isLiveDraft(key, edit)) return;
        if (lookupNote || edit.error) {
          await mailStatus(record.callId, lookupNote || edit.error.message, '', false, undefined, edit.error ? 'error' : 'draft');
          if (!edit.error && edit.savedRevision !== edit.revision) scheduleMailSave(key, record.callId, copy.failed);
          return;
        }
      }
      if (['attach', 'image'].includes(match[1]) && adapter.richText && !edit.sent && !edit.sending && message.mailAttachment) {
        if (!edit.pendingSend?.waitingAttachments) cancelMailSend(key);
        if (edit.error && edit.error.execution !== 'not_executed')
          return { ok: false, execution: edit.error.execution || 'unknown', message: edit.error.message || copy.failed };
        if (edit.error) edit.error = undefined;
        clearTimeout(edit.timer);
        edit.timer = undefined;
        const recordFailure = (state) => state === 'pending'
          ? { ok: false, execution: 'unknown', message: "之前操作的结果尚未确认，请先检查邮箱，未再次发送。" }
          : { ok: false, execution: 'not_executed', message: copy.failed };
        const liveForAttachment = () =>
          mailEdits.get(key) === edit && !edit.sent && !edit.sending && !edit.deleting &&
          (!edit.pendingSend || edit.pendingSend.waitingAttachments === true);
        if (record.state !== 'draft' && !edit.syncing) {
          const refreshed = await navigator.locks.request("mail-compose:" + key, async () => (await mailRecords())[key]);
          if (!liveForAttachment())
            return { ok: false, execution: 'not_executed', message: copy.failed };
          if (refreshed && refreshed.state !== 'draft' && !edit.syncing) {
            edit.error = recordFailure(refreshed.state);
            return edit.error;
          }
          if (refreshed) record = refreshed;
        }
        var selected = await adapter.selectAccount(record.account);
        if (!liveForAttachment())
          return { ok: false, execution: 'not_executed', message: copy.failed };
        if (edit.error) {
          const currentError = edit.error;
          const currentRevision = edit.revision;
          if (selected.ok)
            await showMailDraft({ callId: record.callId }, selected, edit.readBack, currentError.message, key, edit.fields, true, false, undefined, () => liveForAttachment() && edit.error === currentError && edit.revision === currentRevision);
          return { ok: false, execution: currentError.execution || 'not_executed', message: currentError.message || copy.failed };
        }
        if (!selected.ok) {
          if (!edit.syncing && edit.savedRevision !== edit.revision && !edit.error)
            scheduleMailSave(key, record.callId, copy.failed);
          await showMailDraft({ callId: record.callId }, { accountId: record.account, accountEmail: edit.readBack.headers.from || '' }, edit.readBack, selected.message || copy.failed, key, edit.fields, true, false, undefined, () => liveForAttachment(), copy);
          return { ok: false, execution: 'not_executed', message: selected.message || copy.failed };
        }
        let nextBodyHtml = edit.fields.bodyHtml;
        const attachmentCid = message.mailAttachment.contentId?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const attachmentCidPattern = attachmentCid
          ? new RegExp('<p><img src="cid:' + attachmentCid + '"[^>]*></p>', 'g')
          : undefined;
        const attachmentImagePattern = attachmentCid
          ? new RegExp('<img\\b[^>]*\\bsrc="cid:' + attachmentCid + '"[^>]*>', 'g')
          : undefined;
        if (message.mailAttachment.contentId) {
          const alt = message.mailAttachment.filename.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
          nextBodyHtml = (nextBodyHtml || '').replace(attachmentCidPattern, '');
          nextBodyHtml += '<p><img src="cid:' + message.mailAttachment.contentId + '" alt="' + alt + '" style="max-width:100%"></p>';
          if (nextBodyHtml.length > 64000) {
            const tooLargeRevision = edit.revision;
            const tooLargeError = { ok: false, execution: 'not_executed', message: copy.formatTooLarge || copy.failed };
            if (!edit.syncing && edit.savedRevision !== edit.revision && !edit.error)
              scheduleMailSave(key, record.callId, copy.failed);
            await showMailDraft({ callId: record.callId }, selected, edit.readBack, tooLargeError.message, key, edit.fields, true, false, undefined, () => liveForAttachment() && edit.error === undefined && edit.revision === tooLargeRevision);
            return tooLargeError;
          }
        }
        const previousBodyHtml = edit.fields.bodyHtml;
        const previousRevision = edit.revision;
        edit.additions = [...(edit.additions || []), message.mailAttachment];
        edit.fields.bodyHtml = nextBodyHtml;
        edit.revision++;
        const attachmentRevision = edit.revision;
        const discardUnsavedAttachment = () => {
          if (mailEdits.get(key) !== edit) return;
          if (edit.revision === attachmentRevision) edit.revision = Math.max(previousRevision, edit.savedRevision);
          edit.additions = (edit.additions || []).filter(a => a !== message.mailAttachment);
          if (edit.fields.bodyHtml === nextBodyHtml) edit.fields.bodyHtml = previousBodyHtml;
          if (attachmentImagePattern && typeof edit.fields.bodyHtml === 'string')
            edit.fields.bodyHtml = edit.fields.bodyHtml.replace(attachmentImagePattern, '');
        };
        const rollbackAttachment = async (note) => {
          if (!liveForAttachment()) return;
          if (edit.revision === attachmentRevision) edit.revision = Math.max(previousRevision, edit.savedRevision);
          edit.additions = (edit.additions || []).filter(a => a !== message.mailAttachment);
          if (edit.fields.bodyHtml === nextBodyHtml) edit.fields.bodyHtml = previousBodyHtml;
          if (attachmentImagePattern && typeof edit.fields.bodyHtml === 'string')
            edit.fields.bodyHtml = edit.fields.bodyHtml.replace(attachmentImagePattern, '');
          if (!edit.syncing && edit.savedRevision !== edit.revision && !edit.error)
            scheduleMailSave(key, record.callId, copy.failed);
          await showMailDraft({ callId: record.callId }, selected, edit.readBack, note, key, edit.fields, true, false, undefined, () => liveForAttachment(), copy);
        };
        const cleanupPendingReference = async () => {
          let cleanupFailed = false;
          await navigator.locks.request("mail-compose:" + key, async () => {
            await mailRecords(records => {
              const current = records[key];
              if (!current || !Array.isArray(current.pendingAttachments)) return;
              const remaining = current.pendingAttachments.filter(a => attachmentKey(a) !== attachmentKey(message.mailAttachment));
              if (remaining.length) current.pendingAttachments = remaining;
              else delete current.pendingAttachments;
            }, key);
          }).catch(() => { cleanupFailed = true; });
          return !cleanupFailed;
        };
        const persistUnconfirmedPending = async () => {
          await navigator.locks.request("mail-compose:" + key, async () => {
            await mailRecords(records => {
              const current = records[key];
              if (!current || current.callId !== record.callId || current.state !== 'draft' ||
                  !Array.isArray(current.pendingAttachments) ||
                  !current.pendingAttachments.some(a => attachmentKey(a) === attachmentKey(message.mailAttachment))) return;
              current.state = 'pending';
            }, key);
          }).catch(() => {});
        };
        const failPendingCleanup = async () => {
          await persistUnconfirmedPending();
          edit.error = recordFailure('pending');
          return edit.error;
        };
        const settleComposeWrites = async () => {
          await navigator.locks.request("mail-compose:" + key, async () => {}).catch(() => {});
        };
        let waitingShown = false;
        try {
          waitingShown = await showMailDraft(
            { callId: record.callId },
            selected,
            edit.readBack,
            copy.waiting,
            key,
            edit.fields,
            true,
            false,
            undefined,
            () => liveForAttachment() && !edit.error && edit.revision === attachmentRevision,
          );
        } catch {
          await settleComposeWrites();
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          if (liveForAttachment()) {
            discardUnsavedAttachment();
            if (!edit.syncing && edit.savedRevision !== edit.revision && !edit.error)
              scheduleMailSave(key, record.callId, copy.failed);
            try {
              await showMailDraft(
                { callId: record.callId },
                selected,
                edit.readBack,
                copy.failed,
                key,
                edit.fields,
                true,
                false,
                undefined,
                () => liveForAttachment(),
                copy,
              );
            } catch {}
          }
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (edit.savedAttachments?.has(message.mailAttachment))
          return { ok: true, accepted: true };
        if (!liveForAttachment()) {
          await settleComposeWrites();
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          discardUnsavedAttachment();
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (!waitingShown && liveForAttachment() && !edit.error && !edit.savedAttachments?.has(message.mailAttachment) && (
          edit.revision === attachmentRevision || Boolean(message.mailAttachment.contentId)
        )) {
          let failedRecord = null;
          await navigator.locks.request("mail-compose:" + key, async () => {
            if (!liveForAttachment() || edit.savedAttachments?.has(message.mailAttachment)) return;
            const records = await mailRecords().catch(() => null);
            failedRecord = records?.[key] ?? null;
          }).catch(() => {});
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          if (!liveForAttachment()) {
            discardUnsavedAttachment();
            return { ok: false, execution: 'not_executed', message: copy.failed };
          }
          if (failedRecord && failedRecord.state !== 'draft') {
            edit.error = recordFailure(failedRecord.state);
            return edit.error;
          }
          const storedPending = Array.isArray(failedRecord?.pendingAttachments) ? failedRecord.pendingAttachments : [];
          if (storedPending.some(a => attachmentKey(a) === attachmentKey(message.mailAttachment))) {
            scheduleMailSave(key, record.callId, copy.failed);
            return { ok: true, accepted: true };
          }
          await rollbackAttachment(copy.failed);
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        let currentRecord;
        try {
          currentRecord = await navigator.locks.request("mail-compose:" + key, async () => (await mailRecords())[key]);
        } catch (error) {
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          if (!liveForAttachment()) {
            discardUnsavedAttachment();
            return { ok: false, execution: 'not_executed', message: copy.failed };
          }
          await rollbackAttachment(copy.failed);
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (edit.savedAttachments?.has(message.mailAttachment))
          return { ok: true, accepted: true };
        if (!liveForAttachment()) {
          discardUnsavedAttachment();
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (currentRecord && currentRecord.state !== 'draft') {
          edit.error = recordFailure(currentRecord.state);
          return edit.error;
        }
        if (edit.error) {
          if (edit.revision === attachmentRevision)
            edit.revision = Math.max(previousRevision, edit.savedRevision);
          edit.additions = (edit.additions || []).filter(a => a !== message.mailAttachment);
          if (edit.fields.bodyHtml === nextBodyHtml) edit.fields.bodyHtml = previousBodyHtml;
          if (attachmentImagePattern && typeof edit.fields.bodyHtml === 'string')
            edit.fields.bodyHtml = edit.fields.bodyHtml.replace(attachmentImagePattern, '');
          const currentError = edit.error;
          await showMailDraft({ callId: record.callId }, selected, edit.readBack, currentError.message, key, edit.fields, true, false, undefined, () => liveForAttachment(), copy);
          return { ok: false, execution: currentError.execution || 'not_executed', message: currentError.message || copy.failed };
        }
        if (!(edit.additions || []).includes(message.mailAttachment) && !edit.savedAttachments?.has(message.mailAttachment))
          return { ok: false, execution: 'not_executed', message: copy.failed };
        let handoff = 'pending';
        try {
          await navigator.locks.request("mail-compose:" + key, async () => {
            await mailRecords(function (records) {
              if (mailEdits.get(key) !== edit) { handoff = 'closed'; return; }
              if (edit.savedAttachments?.has(message.mailAttachment)) { handoff = 'saved'; return; }
              if (edit.error) { handoff = 'error'; return; }
              if (!(edit.additions || []).includes(message.mailAttachment)) { handoff = 'dropped'; return; }
              const current = records[key];
              if (!current || current.callId !== record.callId || current.state !== 'draft') { handoff = 'unavailable'; return; }
              const pending = Array.isArray(current.pendingAttachments) ? current.pendingAttachments : [];
              if (!pending.some(a => attachmentKey(a) === attachmentKey(message.mailAttachment))) {
                const contentId = message.mailAttachment.contentId;
                let inlineInserted = false;
                if (typeof contentId === 'string' && contentId && typeof edit.fields.bodyHtml === 'string') {
                  const escapedCid = contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  inlineInserted = new RegExp('<img\\b[^>]*\\bsrc="cid:' + escapedCid + '"').test(edit.fields.bodyHtml);
                }
                const pendingAttachment = inlineInserted
                  ? { ...message.mailAttachment, inlineInserted: true }
                  : typeof contentId === 'string' && contentId
                    ? { ...message.mailAttachment, inlineRemoved: true }
                    : message.mailAttachment;
                current.pendingAttachments = [...pending, pendingAttachment];
              }
            });
          });
        } catch (error) {
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          if (!liveForAttachment()) {
            discardUnsavedAttachment();
            if (!await cleanupPendingReference()) return failPendingCleanup();
            return { ok: false, execution: 'not_executed', message: copy.failed };
          }
          let failedRecord = null;
          let recoveryReadFailed = false;
          await navigator.locks.request("mail-compose:" + key, async () => {
            if (!liveForAttachment() || edit.savedAttachments?.has(message.mailAttachment)) return;
            try {
              const records = await mailRecords();
              failedRecord = records?.[key] ?? null;
            } catch {
              recoveryReadFailed = true;
            }
          }).catch(() => { recoveryReadFailed = true; });
          if (edit.savedAttachments?.has(message.mailAttachment))
            return { ok: true, accepted: true };
          if (!liveForAttachment()) {
            discardUnsavedAttachment();
            if (!await cleanupPendingReference()) return failPendingCleanup();
            return { ok: false, execution: 'not_executed', message: copy.failed };
          }
          if (recoveryReadFailed) {
            const cleaned = await cleanupPendingReference();
            if (edit.savedAttachments?.has(message.mailAttachment))
              return { ok: true, accepted: true };
            if (!cleaned) {
              await persistUnconfirmedPending();
              if (edit.savedAttachments?.has(message.mailAttachment))
                return { ok: true, accepted: true };
            }
            discardUnsavedAttachment();
            edit.error = recordFailure('pending');
            await showMailDraft({ callId: record.callId }, selected, edit.readBack, edit.error.message, key, edit.fields, true, false, undefined, () => liveForAttachment(), copy);
            return edit.error;
          }
          if (failedRecord && failedRecord.state !== 'draft') {
            edit.error = recordFailure(failedRecord.state);
            return edit.error;
          }
          const storedPending = Array.isArray(failedRecord?.pendingAttachments) ? failedRecord.pendingAttachments : [];
          if (storedPending.some(a => attachmentKey(a) === attachmentKey(message.mailAttachment))) {
            scheduleMailSave(key, record.callId, copy.failed);
            return { ok: true, accepted: true };
          }
          await rollbackAttachment(copy.failed);
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (edit.savedAttachments?.has(message.mailAttachment))
          return { ok: true, accepted: true };
        if (!liveForAttachment()) {
          discardUnsavedAttachment();
          if (handoff === 'pending' && !await cleanupPendingReference()) return failPendingCleanup();
          return { ok: false, execution: 'not_executed', message: copy.failed };
        }
        if (handoff === 'saved')
          return { ok: true, accepted: true };
        if (handoff === 'error') {
          const currentError = edit.error;
          if (edit.revision === attachmentRevision) edit.revision = Math.max(previousRevision, edit.savedRevision);
          edit.additions = (edit.additions || []).filter(a => a !== message.mailAttachment);
          if (edit.fields.bodyHtml === nextBodyHtml) edit.fields.bodyHtml = previousBodyHtml;
          if (attachmentImagePattern && typeof edit.fields.bodyHtml === 'string')
            edit.fields.bodyHtml = edit.fields.bodyHtml.replace(attachmentImagePattern, '');
          await showMailDraft({ callId: record.callId }, selected, edit.readBack, currentError?.message || copy.failed, key, edit.fields, true, false, undefined, () => liveForAttachment(), copy);
          return { ok: false, execution: currentError?.execution || 'not_executed', message: currentError?.message || copy.failed };
        }
        if (handoff !== 'pending')
          return { ok: false, execution: 'not_executed', message: copy.failed };
        scheduleMailSave(key, record.callId, copy.failed);
        return { ok: true, accepted: true };
      }
      if (["change", "attach", "image", "quote"].includes(match[1])) {
        if (match[1] === "change" && !formChanged && (edit.syncing || edit.savedRevision === edit.revision)) return;
        const canPublishEdit = () => isLiveDraft(key, edit) && edit.revision === actionRevision;
        if (!canPublishEdit()) return;
        clearTimeout(edit.timer);
        var selected = await adapter.selectAccount(record.account);
        if (!canPublishEdit()) return;
        if (selected.ok)
          await showMailDraft(
            { callId: record.callId },
            selected,
            edit.readBack,
            copy.waiting,
            key,
            edit.fields,
            true,
            false,
            undefined,
            canPublishEdit,
          );
        if (!canPublishEdit()) return;
        scheduleMailSave(key, record.callId, copy.failed);
        if (['attach', 'image'].includes(match[1]))
          return { ok: false, execution: 'not_executed', message: copy.failed };
        return;
      }
      clearTimeout(edit.timer);
      if (edit.error?.execution === 'not_executed' && !edit.error.stale && !edit.error.format && !edit.error.quote) {
        edit.error = undefined;
      }
      var result = await requestMailSend(key, undefined, copy);
      if (result.ok && result.data.sent && !result.data.alreadySent) {
        record = { ...record, state: "sent", receipt: result.data.receipt, continuePending: true };
        await continueMailTask(message, record, copy, key);
      }
      return result;
    }
    async function beforeTool(args) {
      var { operation, account, draftId, sourceCallId, readOnly } = args;
      if (!["get", "send", "update", "delete"].includes(operation))
        throw new Error("Unsupported draft operation");
      var records = await mailRecords();
      var key = Object.keys(records).find(
        (id) =>
          records[id].account === account && records[id].draftId === draftId,
      );
      if (!key) return operation === "send" ? { ok: false, execution: "not_executed",
        message: "请先读取草稿并展示卡片，再通过公共邮件流程发送。" } : null;
      if (operation === "get" && records[key].state === "pending") {
        const latest = await adapter.readDraft({ record: { ...records[key] }, sourceCallId });
        if (latest?.ok && latest.data?.readBack?.status === "read_back" && sourceCallId && readOnly === false) {
          const selected = await adapter.selectAccount(account);
          if (selected.ok) latest.data.draftCard = await showMailDraft(
            { callId: sourceCallId }, selected, latest.data.readBack,
            (await mailCopy()).failed, key, undefined, true, true,
          );
        }
        return latest || { ok: false, execution: "not_executed", message: "无法读取当前草稿，请稍后再试。" };
      }
      if (readOnly !== false) {
        if (
          operation !== "get" ||
          mailEdits.get(key)?.revision !== mailEdits.get(key)?.savedRevision
        )
          return {
            ok: false,
            execution: "not_executed",
            message: "只读任务不能同步或发送草稿。",
          };
        return null;
      }
      if (operation === "delete" && typeof adapter.deleteDraft === "function")
        return deleteMailDraft(key, sourceCallId);
      if (records[key].state === "deleted")
        return { ok: false, execution: "not_executed", message: "草稿已删除，不能继续操作。" };
      if (!mailEdits.has(key)) {
        const record = records[key];
        if (record.state === "sent" || record.state === "pending")
          return runMailDraft(key, operation === "send", sourceCallId);
        if (!await restoreMailDraft(key, record.callId, sourceCallId)) {
          if (operation === 'get') return null;
          return { ok: false, execution: 'not_executed', message: '暂时无法连接原草稿，请稍后再试。' };
        }
      }
      if (operation !== "send") cancelMailSend(key);
      if (operation === 'update' && (mailEdits.get(key)?.error?.stale || mailEdits.get(key)?.error?.format || mailEdits.get(key)?.error?.quote)) return null;
      var result = operation === "send" ? await requestMailSend(key, sourceCallId) :
        operation === "get" &&
        mailEdits.get(key)?.error?.execution === "not_executed"
          ? { ok: true }
          : await runMailDraft(key, operation === "send", sourceCallId);
      if (operation === "get" && result.ok) {
        var record = (await mailRecords())[key];
        var latest = await adapter.readDraft({
          record: { ...record },
          sourceCallId,
        });
        if (!latest)
          return {
            ok: false,
            execution: "not_executed",
            message: "无法读取当前草稿，请稍后再试。",
          };
        const edit = mailEdits.get(key);
        if (edit?.error?.stale && latest.ok) return { ...latest, data: { ...latest.data,
          cardEdits: { ...edit.fields }, conflicts: edit.error.conflicts || [] } };
        if (
          latest.ok &&
          latest.data.readBack?.status === "read_back" &&
          sourceCallId
        ) {
          const saved = await cindy.send({ type: 'mail-draft-read', callId: record.callId, sourceCallId });
          const currentEdit = mailEdits.get(key);
          if (saved?.ok && saved.draft?.key === key && currentEdit &&
              currentEdit.revision === currentEdit.savedRevision &&
              currentEdit.readBack.editor?.format === latest.data.readBack.editor?.format &&
              sameFields(currentEdit.fields, draftValues(latest.data.readBack))) {
            currentEdit.readBack = latest.data.readBack;
            await mailRecords(records => {
              if (records[key]?.fingerprint !== record.fingerprint) return;
              records[key].fingerprint = latest.data.readBack.fingerprint;
              records[key].locator = latest.data.readBack.locator;
            }, key);
            return latest;
          }
          var selected = await adapter.selectAccount(account);
          if (selected.ok)
            await showMailDraft(
              { callId: sourceCallId }, selected, latest.data.readBack,
            );
        }
        return latest;
      }
      return operation === "send" || !result.ok ? result : null;
    }
    async function handleMailCardWithReceipt(message) {
      const pickAction = /^mail:(attach|image):/.test(message.actionId);
      const clickId = /^mail:(send|now):/.test(message.actionId) || pickAction ? message.clickId : undefined;
      let result;
      try {
        result = await handleMailCard(message);
      } catch (_) {
        const note = (await mailCopy()).failed;
        result = { ok: false, message: note };
        await mailStatus(message.callId, note).catch(() => {});
      }
      if (!clickId) return;
      const rejected = pickAction ? result?.accepted !== true : result?.ok === false && !result.cancelled;
      await cindy.send({ type: 'card-action-ack', clickId, status: rejected ? 'rejected' : pickAction ? 'accepted' : 'done',
        ...(rejected && result?.message ? { note: result.message } : {}) }).catch(() => {});
    }
    cindy.onHostMessage(async function (message) {
      if (message?.type !== "event" || message.name !== "card-action" || !message.actionId?.startsWith("mail:")) return;
      await handleMailCardWithReceipt(message);
    });
    return {
      present: (message, account, snapshot) =>
        showMailDraft(message, account, snapshot),
      beforeTool,
      resolveDraft: async function (account, draftId) {
        return (
          Object.values(await mailRecords()).find(
            (record) =>
              record.account === account && record.draftId === draftId,
          ) || null
        );
      },
      handleCard: handleMailCardWithReceipt,
    };
  }
  return { version: 1, sendGraceMs: 10000, register: create };
})();
