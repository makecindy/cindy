import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { browserFetch } from './_shared/browser-fetch.js';
import { requireObjectEvaluateResult } from './_shared/evaluate-result.js';

const CREATOR_MANAGE_URL = 'https://creator.douyin.com/creator-micro/content/manage';
const WORK_LIST_URL = '/janus/douyin/creator/pc/work_list?status=0&count=20&max_cursor=0&scene=star_atlas&device_platform=android&aid=1128';

function readAwemeId(raw) {
    const value = String(raw ?? '').trim();
    if (!value) {
        throw new ArgumentError('douyin delete aweme_id cannot be empty');
    }
    if (!/^\d+$/.test(value)) {
        throw new ArgumentError('douyin delete aweme_id must be a numeric id');
    }
    return value;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function deleteViaCreatorManage(page, workId) {
    await page.goto(CREATOR_MANAGE_URL);
    await sleep(3000);
    await sleep(3000);
    const result = requireObjectEvaluateResult(await page.evaluate(`
    (async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const targetId = ${JSON.stringify(String(workId))};
      const textOf = (node) => (node && (node.innerText || node.textContent) || '').trim();
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();

      const titleOfItem = (entry) => normalize(entry && (entry.desc || entry.caption || entry.title || entry.item_title) || '');
      const idsOfItem = (entry) => [entry && entry.aweme_id, entry && entry.item_id]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean);
      const regexMeta = new Set('.*+?^$(){}[]|\\\\'.split(''));
      const escapeRegExp = (value) => Array.from(value, (ch) => (regexMeta.has(ch) ? '\\\\' + ch : ch)).join('');
      const hasBoundedToken = (text, id) => {
        if (!text || !id) return false;
        const escaped = escapeRegExp(id);
        const pattern = /^[0-9]+$/.test(id)
          ? new RegExp('(?:^|[^0-9])' + escaped + '(?:$|[^0-9])')
          : new RegExp('(?:^|[^A-Za-z0-9_~.-])' + escaped + '(?:$|[^A-Za-z0-9_~.-])');
        return pattern.test(text);
      };
      const extractStyleUrls = (styleText) => {
        const text = String(styleText || '');
        const urls = [];
        const regex = /url\\(\\s*(?:"([^"]+)"|'([^']+)'|([^)\\s'"]+))\\s*\\)/gi;
        let match;
        while ((match = regex.exec(text)) !== null) {
          const found = match[1] || match[2] || match[3];
          if (found) urls.push(found);
        }
        return urls;
      };

      async function loadTarget() {
        const res = await fetch(${JSON.stringify(WORK_LIST_URL)}, { credentials: 'include' });
        const payload = await res.json();
        const list = Array.isArray(payload.aweme_list) ? payload.aweme_list : [];
        const matches = list
          .map((entry, index) => ({ entry, index }))
          .filter(({ entry }) => String(entry.aweme_id || '') === targetId || String(entry.item_id || '') === targetId);
        if (matches.length === 0) {
          return { ok: false, reason: 'not_found', status_code: payload.status_code, count: list.length };
        }
        if (matches.length !== 1) {
          return { ok: false, reason: 'target_not_unique', count: matches.length };
        }
        const { entry: item, index } = matches[0];
        const title = titleOfItem(item);
        const targetIds = Array.from(new Set([targetId, ...idsOfItem(item)]));
        const otherIds = Array.from(new Set(
          list
            .filter((_, i) => i !== index)
            .flatMap((entry) => idsOfItem(entry))
            .filter((id) => !targetIds.includes(id))
        ));
        const titleCountInList = title
          ? list.filter((entry) => titleOfItem(entry) === title).length
          : 0;
        return { ok: true, item, index, listCount: list.length, title, targetIds, otherIds, titleCountInList };
      }

      function visibleWorkCards() {
        const candidates = Array.from(document.querySelectorAll('[class*="video-card"]'))
          .filter((element) => {
            const text = normalize(textOf(element));
            return text.includes('删除作品') && text.includes('继续编辑');
          });
        return candidates.filter((candidate) => !candidates.some((other) => other !== candidate && other.contains(candidate)));
      }

      const isTitleElement = (element) => {
        const tag = String(element.tagName || '').toUpperCase();
        if (/^H[1-6]$/.test(tag)) return true;
        const className = typeof element.getAttribute === 'function'
          ? String(element.getAttribute('class') || '')
          : String(element.className || '');
        const testId = typeof element.getAttribute === 'function'
          ? String(element.getAttribute('data-testid') || '')
          : '';
        const combined = className + ' ' + testId;
        return /(?:^|[^a-z])(?:title|caption|desc(?:ription)?)(?:$|[^a-z])|(?:Title|Caption|Desc(?:ription)?)(?:$|[^a-z])/.test(combined);
      };

      function cardTitleValues(card) {
        const values = [];
        const addValue = (raw) => {
          const normalized = normalize(raw);
          if (normalized) values.push(normalized);
        };
        if (card && typeof card.getAttribute === 'function') {
          addValue(card.getAttribute('data-title'));
        }
        if (card && card.dataset) {
          addValue(card.dataset.title);
        }
        const elements = card && typeof card.querySelectorAll === 'function'
          ? Array.from(card.querySelectorAll('*'))
          : [];
        for (const element of elements) {
          if (!element) continue;
          const tag = String(element.tagName || '').toUpperCase();
          const role = typeof element.getAttribute === 'function' ? String(element.getAttribute('role') || '') : '';
          const closestButton = typeof element.closest === 'function' ? element.closest('button,[role="button"]') : null;
          const isButton = tag === 'BUTTON' || role === 'button'
            || Boolean(closestButton && closestButton !== card && (typeof card.contains !== 'function' || card.contains(closestButton)));
          if (isButton) continue;
          if (typeof element.getAttribute === 'function') {
            addValue(element.getAttribute('data-title'));
          }
          if (element.dataset) {
            addValue(element.dataset.title);
          }
          if (!isTitleElement(element)) continue;
          if (typeof element.getAttribute === 'function') {
            addValue(element.getAttribute('title'));
          }
          addValue(textOf(element));
        }
        return values;
      }

      function inspectCard(card, target) {
        const targetIdSet = new Set(target.targetIds);
        const otherIdSet = new Set(target.otherIds);
        let matchedTargetId = false;
        let matchedOtherId = false;

        const checkExplicitId = (raw) => {
          const value = String(raw ?? '').trim();
          if (!value) return;
          if (targetIdSet.has(value)) {
            matchedTargetId = true;
          } else {
            matchedOtherId = true;
          }
        };

        const checkUrl = (rawUrl) => {
          const value = String(rawUrl ?? '').trim();
          if (!value) return;
          let parsed;
          try {
            parsed = new URL(value, 'https://creator.douyin.com');
          } catch {
            return;
          }
          const checkSearchParams = (params) => {
            for (const key of ['aweme_id', 'item_id', 'work_id', 'group_id', 'modal_id']) {
              for (const paramValue of params.getAll(key)) {
                checkExplicitId(paramValue);
              }
            }
            for (const paramValue of params.getAll('id')) {
              const idValue = String(paramValue ?? '').trim();
              if (!idValue) continue;
              if (targetIdSet.has(idValue)) {
                matchedTargetId = true;
              } else if (otherIdSet.has(idValue)) {
                matchedOtherId = true;
              }
            }
          };
          checkSearchParams(parsed.searchParams);
          const hashQueryIndex = parsed.hash ? parsed.hash.indexOf('?') : -1;
          if (hashQueryIndex !== -1) {
            checkSearchParams(new URLSearchParams(parsed.hash.slice(hashQueryIndex + 1)));
          }
          const pathAndHash = parsed.pathname + (parsed.hash || '');
          let decoded = pathAndHash;
          try {
            decoded = decodeURIComponent(pathAndHash);
          } catch {}
          const videoPathMatch = decoded.match(/\\/(?:video|note)\\/([0-9]+)(?:$|[/?#])/);
          if (videoPathMatch) {
            checkExplicitId(videoPathMatch[1]);
          }
          for (const id of targetIdSet) {
            if (hasBoundedToken(pathAndHash, id) || (decoded !== pathAndHash && hasBoundedToken(decoded, id))) {
              matchedTargetId = true;
            }
          }
          for (const id of otherIdSet) {
            if (hasBoundedToken(pathAndHash, id) || (decoded !== pathAndHash && hasBoundedToken(decoded, id))) {
              matchedOtherId = true;
            }
          }
        };

        const nodes = [card, ...(typeof card.querySelectorAll === 'function' ? Array.from(card.querySelectorAll('*')) : [])];
        for (const el of nodes) {
          if (!el) continue;
          if (typeof el.getAttribute === 'function') {
            checkExplicitId(el.getAttribute('data-aweme-id'));
            checkExplicitId(el.getAttribute('data-work-id'));
            checkExplicitId(el.getAttribute('data-item-id'));
            checkExplicitId(el.getAttribute('data-group-id'));
            checkExplicitId(el.getAttribute('data-modal-id'));
            checkUrl(el.getAttribute('href'));
            checkUrl(el.getAttribute('src'));
            checkUrl(el.getAttribute('data-src'));
            checkUrl(el.getAttribute('poster'));
            for (const url of extractStyleUrls(el.getAttribute('style'))) checkUrl(url);
          }
          if (el.dataset) {
            checkExplicitId(el.dataset.awemeId);
            checkExplicitId(el.dataset.workId);
            checkExplicitId(el.dataset.itemId);
            checkExplicitId(el.dataset.groupId);
            checkExplicitId(el.dataset.modalId);
          }
          if (typeof el.href === 'string') checkUrl(el.href);
          if (typeof el.src === 'string') checkUrl(el.src);
          if (typeof el.poster === 'string') checkUrl(el.poster);
          if (el.style && typeof el.style.backgroundImage === 'string') {
            for (const url of extractStyleUrls(el.style.backgroundImage)) checkUrl(url);
          }
        }

        const matchedTitle = Boolean(target.title) && !matchedOtherId && cardTitleValues(card).includes(target.title);
        return { card, matchedTargetId, matchedOtherId, matchedTitle };
      }

      const target = await loadTarget();
      if (!target.ok) return target;

      const allTab = Array.from(document.querySelectorAll('button,[role="button"],span,div'))
        .find((element) => /^全部作品$/.test(normalize(textOf(element))));
      allTab?.click();
      await sleep(1000);
      let lastFailure = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const cards = visibleWorkCards();
        if (cards.length > 0) {
          const inspected = cards.map((card) => inspectCard(card, target));
          const idMatches = inspected.filter((entry) => entry.matchedTargetId);
          if (idMatches.length > 1 || idMatches.some((entry) => entry.matchedOtherId)) {
            return { ok: false, reason: 'card_match_not_unique', matchBy: 'id', matchCount: idMatches.length, aweme_id: target.item.aweme_id, item_id: target.item.item_id, cardCount: cards.length };
          }
          let matchedCard = idMatches.length === 1 ? idMatches[0].card : null;
          if (!matchedCard) {
            if (inspected.some((entry) => entry.matchedOtherId)) {
              lastFailure = { ok: false, reason: 'card_not_found', aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title, cardCount: cards.length, listCount: target.listCount };
              if (cards.length >= target.listCount) return lastFailure;
            } else if (!target.title) {
              lastFailure = { ok: false, reason: 'card_identity_unverifiable', aweme_id: target.item.aweme_id, item_id: target.item.item_id, cardCount: cards.length, listCount: target.listCount };
              if (cards.length >= target.listCount) return lastFailure;
            } else if (target.titleCountInList > 1) {
              lastFailure = { ok: false, reason: 'card_match_not_unique', matchBy: 'title', listTitleCount: target.titleCountInList, aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title, cardCount: cards.length, listCount: target.listCount };
              if (cards.length >= target.listCount) return lastFailure;
            } else {
              const titleMatches = inspected.filter((entry) => entry.matchedTitle);
              if (titleMatches.length > 1) {
                return { ok: false, reason: 'card_match_not_unique', matchBy: 'title', matchCount: titleMatches.length, aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title, cardCount: cards.length };
              }
              if (titleMatches.length === 1) {
                if (cards.length >= target.listCount) {
                  matchedCard = titleMatches[0].card;
                } else {
                  lastFailure = { ok: false, reason: 'card_list_incomplete', aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title, cardCount: cards.length, listCount: target.listCount };
                }
              } else {
                lastFailure = { ok: false, reason: 'card_not_found', aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title, cardCount: cards.length, listCount: target.listCount };
              }
            }
          }
          if (matchedCard) {
            const card = matchedCard;
            const deleteButton = Array.from(card.querySelectorAll('button,[role="button"],span,div'))
              .find((element) => /^删除作品$/.test(normalize(textOf(element))));
            if (!deleteButton) return { ok: false, reason: 'delete_button_not_found', aweme_id: target.item.aweme_id, item_id: target.item.item_id, index: target.index, cardCount: cards.length };
            deleteButton.click();
            await sleep(800);
            const confirmButton = Array.from(document.querySelectorAll('button,[role="button"]'))
              .find((element) => ['确定', '确认', '删除'].includes(normalize(textOf(element))));
            if (!confirmButton) return { ok: false, reason: 'confirm_button_not_found', aweme_id: target.item.aweme_id, item_id: target.item.item_id };
            confirmButton.click();
            for (let wait = 0; wait < 20; wait += 1) {
              await sleep(500);
              const after = await loadTarget();
              if (!after.ok && after.reason === 'not_found') {
                return { ok: true, aweme_id: target.item.aweme_id, item_id: target.item.item_id, title: target.title };
              }
            }
            return { ok: false, reason: 'delete_not_confirmed', aweme_id: target.item.aweme_id, item_id: target.item.item_id };
          }
        }
        await sleep(500);
      }
      return lastFailure || { ok: false, reason: 'card_not_found', aweme_id: target.item.aweme_id, item_id: target.item.item_id, index: target.index, listCount: target.listCount };
    })()
  `), '抖音后台管理删除响应异常');

    if (!result?.ok) {
        throw new CommandExecutionError(`抖音后台管理删除失败: ${JSON.stringify(result)}`);
    }
    return result;
}

async function findWorkListItem(page, workId) {
    const data = await browserFetch(page, 'GET', `https://creator.douyin.com${WORK_LIST_URL}`, { timeoutMs: 8000 });
    const list = data.data?.work_list ?? data.aweme_list ?? data.work_list ?? [];
    if (!Array.isArray(list)) {
        throw new CommandExecutionError('抖音作品列表响应缺少 work_list/aweme_list');
    }
    return list.find((entry) => String(entry.aweme_id || '') === workId || String(entry.item_id || '') === workId) || null;
}

cli({
    site: 'douyin',
    name: 'delete',
    access: 'write',
    description: '删除作品（优先使用创作者后台作品管理；找不到时回退到旧删除接口）',
    domain: 'creator.douyin.com',
    strategy: Strategy.COOKIE,
    siteSession: 'persistent',
    args: [
        { name: 'aweme_id', required: true, positional: true, help: '作品 ID / item_id' },
    ],
    columns: ['status'],
    func: async (page, kwargs) => {
        const awemeId = readAwemeId(kwargs.aweme_id);
        try {
            const deleted = await deleteViaCreatorManage(page, awemeId);
            return [{ status: `✅ 已通过后台管理删除 ${deleted.aweme_id || awemeId}` }];
        } catch (fallbackError) {
            const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
            if (!fallbackMessage.includes('"reason":"not_found"')) {
                throw fallbackError;
            }
        }

        const before = await findWorkListItem(page, awemeId);
        if (!before) {
            throw new CommandExecutionError(`抖音作品 ${awemeId} 未在作品列表中找到，未执行删除`);
        }
        const url = 'https://creator.douyin.com/web/api/media/aweme/delete/?aid=1128';
        await browserFetch(page, 'POST', url, { body: { aweme_id: awemeId }, timeoutMs: 8000 });
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            await sleep(500);
            const after = await findWorkListItem(page, awemeId);
            if (!after) {
                return [{ status: `✅ 已删除 ${awemeId}` }];
            }
        }
        throw new CommandExecutionError(`抖音作品 ${awemeId} 删除后仍在作品列表中，删除未确认`);
    },
});
