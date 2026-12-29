import { cli } from '@jackwener/opencli/registry';

function isFacebookHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'facebook.com' || host.endsWith('.facebook.com');
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function resolveGroupTarget(raw) {
    const input = String(raw ?? '').trim();
    if (!input) {
        throw new Error('Facebook group ID or URL is required');
    }
    let parsed = null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
        parsed = new URL(input);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Invalid Facebook group URL protocol: ${parsed.protocol}`);
        }
        if (!isFacebookHost(parsed.hostname)) {
            throw new Error(`Expected a facebook.com group URL, got host: ${parsed.hostname}`);
        }
    } else if (/^(?:[a-z0-9-]+\.)*facebook\.com(?:\/|$)/i.test(input)) {
        parsed = new URL(`https://${input}`);
        if (!isFacebookHost(parsed.hostname)) {
            throw new Error(`Expected a facebook.com group URL, got host: ${parsed.hostname}`);
        }
    }

    if (parsed) {
        const segments = parsed.pathname.split('/').filter(Boolean);
        if (segments.length < 2 || segments[0].toLowerCase() !== 'groups') {
            throw new Error('Facebook group URL must include /groups/<group>');
        }
        const group = safeDecode(segments[1]).trim();
        if (!group) {
            throw new Error('Facebook group URL is missing a group identifier');
        }
        return {
            group,
            url: `https://www.facebook.com/groups/${encodeURIComponent(group)}`,
        };
    }

    if (input.includes(':')) {
        throw new Error(`Invalid Facebook group ID or URL: ${input}`);
    }
    const trimmed = input.replace(/^\/+/, '').replace(/^groups\/+/i, '');
    const group = trimmed.split(/[/?#]/)[0].trim();
    if (!group) {
        throw new Error('Facebook group ID or URL is required');
    }
    return {
        group,
        url: `https://www.facebook.com/groups/${encodeURIComponent(group)}`,
    };
}

function buildJoinGroupScript(target) {
    return `(async () => {
  const target = ${JSON.stringify(target)};
  const EXCLUDED_SELECTOR = 'aside, nav, article, [role="complementary"], [role="navigation"], [role="tablist"], [role="dialog"], [role="feed"]';
  const SUGGESTION_RE = /suggested groups|suggested for you|related groups|similar groups|推荐小组|推荐群组|为你推荐|可能感兴趣的小组/i;
  const RESERVED_GROUP_SEGS = new Set(['feed', 'discover', 'joins', 'create', 'search']);
  const JOINED_EXACT = new Set(['已加入', 'joined', '成员', 'member']);
  const JOIN_EXACT = new Set(['加入小组', '加入群组', 'join group']);
  const PENDING_EXACT = new Set(['requested', '已请求']);
  const PENDING_PHRASES = [
    '待批准', '等待批准', '已申请', '已发送', '取消请求', '取消申请',
    'pending', 'cancel request', 'cancel join request', 'awaiting approval',
  ];
  const OTHER_HEADER_EXACT = new Set(['邀请', 'invite', '分享', 'share']);

  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const labelsOf = (el) => [clean(el.textContent), clean(el.getAttribute('aria-label'))]
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  const isJoined = (el) => labelsOf(el).some((t) => JOINED_EXACT.has(t));
  const isJoinGroup = (el) => labelsOf(el).some((t) => JOIN_EXACT.has(t));
  const isPending = (el) => labelsOf(el).some((t) =>
    PENDING_EXACT.has(t) || PENDING_PHRASES.some((phrase) => t.includes(phrase))
  );
  const isHeaderAction = (el) => isJoined(el) || isPending(el) || isJoinGroup(el)
    || labelsOf(el).some((t) => OTHER_HEADER_EXACT.has(t));
  const isDisabledOrHidden = (el) => el.hasAttribute('disabled')
    || el.getAttribute('aria-disabled') === 'true'
    || el.hasAttribute('hidden')
    || el.getAttribute('aria-hidden') === 'true'
    || Boolean(el.closest('[hidden], [aria-hidden="true"]'));

  const isFbHost = (host) => {
    const h = String(host || '').toLowerCase();
    return h === 'facebook.com' || h.endsWith('.facebook.com');
  };

  const safeDecodeLocal = (value) => {
    try { return decodeURIComponent(value); } catch { return value; }
  };

  const extractGroupSlug = (href) => {
    if (!href) return null;
    try {
      const parsed = new URL(href, window.location.href);
      if (!isFbHost(parsed.hostname)) return null;
      const segs = parsed.pathname.split('/').filter(Boolean);
      if (segs.length < 2 || segs[0].toLowerCase() !== 'groups') return null;
      return safeDecodeLocal(segs[1]).trim().toLowerCase() || null;
    } catch {
      return null;
    }
  };

  const wantedSlug = String(target.group).toLowerCase();
  const matchesTargetGroupHref = (href) => extractGroupSlug(href) === wantedSlug;
  const isOtherGroupHref = (href) => {
    const slug = extractGroupSlug(href);
    return Boolean(slug) && !RESERVED_GROUP_SEGS.has(slug) && slug !== wantedSlug;
  };

  const isSuggestionContainer = (el) => {
    if (SUGGESTION_RE.test(clean(el.getAttribute('aria-label')))) return true;
    return Array.from(el.querySelectorAll('h2, h3, h4, [role="heading"]'))
      .some((heading) => SUGGESTION_RE.test(clean(heading.textContent)));
  };

  const findGroupAnchor = (main) => {
    const h1 = Array.from(main.querySelectorAll('h1'))
      .find((el) => !isDisabledOrHidden(el) && !el.closest(EXCLUDED_SELECTOR) && clean(el.textContent));
    if (h1) return h1;

    const groupLink = Array.from(main.querySelectorAll('a[href]')).find((link) =>
      !isDisabledOrHidden(link) && !link.closest(EXCLUDED_SELECTOR) && matchesTargetGroupHref(link.getAttribute('href'))
    );
    if (groupLink) return groupLink;

    const header = Array.from(main.querySelectorAll('header'))
      .find((el) => !isDisabledOrHidden(el) && !el.closest(EXCLUDED_SELECTOR));
    return header || null;
  };

  const belongsToAnotherOrSuggestion = (btn, scope, anchor) => {
    let cur = btn.parentElement;
    while (cur && cur !== scope) {
      if (anchor && cur.contains(anchor)) break;
      if (cur.matches(EXCLUDED_SELECTOR)) return true;
      if (isSuggestionContainer(cur)) return true;
      const links = Array.from(cur.querySelectorAll('a[href]'));
      if (links.some((a) => isOtherGroupHref(a.getAttribute('href')))) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const collectHeaderButtons = (scope, anchor) => {
    return Array.from(scope.querySelectorAll('[role="button"], button')).filter((btn) =>
      !isDisabledOrHidden(btn)
      && !btn.closest(EXCLUDED_SELECTOR)
      && !belongsToAnotherOrSuggestion(btn, scope, anchor)
    );
  };

  const locateHeader = () => {
    const main = document.querySelector('[role="main"], main');
    if (!main) return null;
    const anchor = findGroupAnchor(main);
    if (!anchor) return null;
    const resolveName = (scope) => {
      if (anchor.tagName === 'H1' || anchor.tagName === 'A') {
        const text = clean(anchor.textContent);
        if (text) return text;
      }
      const h1 = scope.querySelector('h1');
      return clean(h1 && h1.textContent) || target.group;
    };
    if (anchor.tagName === 'HEADER') {
      return {
        groupName: resolveName(anchor),
        buttons: collectHeaderButtons(anchor, anchor),
      };
    }
    let scope = null;
    let cur = anchor.parentElement;
    while (cur && cur !== main) {
      if (cur.matches(EXCLUDED_SELECTOR)) return null;
      const buttons = collectHeaderButtons(cur, anchor);
      if (buttons.some(isHeaderAction)) {
        scope = cur;
        break;
      }
      if (cur.tagName === 'HEADER') {
        scope = cur;
        break;
      }
      cur = cur.parentElement;
    }
    const effectiveScope = scope || main;
    return {
      groupName: resolveName(effectiveScope),
      buttons: collectHeaderButtons(effectiveScope, anchor),
    };
  };

  const header = locateHeader();
  if (!header) {
    return [{ status: 'Join button not found', group: target.group }];
  }
  const { groupName, buttons } = header;

  if (buttons.some(isJoined)) {
    return [{ status: 'Already a member', group: groupName }];
  }
  if (buttons.some(isPending)) {
    return [{ status: 'Join request pending', group: groupName }];
  }

  const joinBtn = buttons.find(isJoinGroup);
  if (!joinBtn) {
    return [{ status: 'Join button not found', group: groupName }];
  }

  joinBtn.click();
  await new Promise((r) => setTimeout(r, 1500));

  const after = locateHeader();
  const afterButtons = after ? after.buttons : [];
  if (afterButtons.some(isJoined)) {
    return [{ status: 'Joined group', group: groupName }];
  }
  if (afterButtons.some(isPending)) {
    return [{ status: 'Join request sent', group: groupName }];
  }
  return [{ status: 'Join request not confirmed', group: groupName }];
})()`;
}

cli({
    site: 'facebook',
    name: 'join-group',
    access: 'write',
    description: 'Join a Facebook group',
    domain: 'www.facebook.com',
    args: [
        {
            name: 'group',
            required: true,
            positional: true,
            help: `Group ID or URL path (e.g. '1876150192925481' or group name)`,
        },
    ],
    columns: ['status', 'group'],
    validateArgs: (args) => {
        resolveGroupTarget(args.group);
    },
    func: async (page, args) => {
        const target = resolveGroupTarget(args.group);
        await page.goto(target.url, { settleMs: 3000 });
        const result = await page.evaluate(buildJoinGroupScript(target));
        if (typeof result === 'string') {
            try {
                return JSON.parse(result);
            } catch {
                return result;
            }
        }
        return result;
    },
});
