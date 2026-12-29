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

function resolveProfileTarget(raw) {
    const input = String(raw ?? '').trim();
    if (!input) {
        throw new Error('Facebook username or profile URL is required');
    }
    let parsed;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
        parsed = new URL(input);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Invalid Facebook profile URL protocol: ${parsed.protocol}`);
        }
        if (!isFacebookHost(parsed.hostname)) {
            throw new Error(`Expected a facebook.com profile URL, got host: ${parsed.hostname}`);
        }
    } else if (/^(?:[a-z0-9-]+\.)*facebook\.com(?:\/|$)/i.test(input)) {
        parsed = new URL(`https://${input}`);
        if (!isFacebookHost(parsed.hostname)) {
            throw new Error(`Expected a facebook.com profile URL, got host: ${parsed.hostname}`);
        }
    } else {
        if (input.startsWith('//') || input.includes(':')) {
            throw new Error(`Invalid Facebook username or profile URL: ${input}`);
        }
        parsed = new URL(`https://www.facebook.com/${input.replace(/^\/+/, '')}`);
    }

    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (pathname.toLowerCase() === '/profile.php') {
        const id = (parsed.searchParams.get('id') || '').trim();
        if (!id) {
            throw new Error('Facebook profile.php URL is missing an id parameter');
        }
        return {
            username: id,
            profileId: id,
            url: `https://www.facebook.com/profile.php?id=${encodeURIComponent(id)}`,
        };
    }
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
        throw new Error('Facebook profile URL is missing a username');
    }
    if (segments[0].toLowerCase() === 'people') {
        if (segments.length < 3) {
            throw new Error('Facebook people profile URL must include /people/<name>/<id>');
        }
        const namePart = safeDecode(segments[1]).trim();
        const idPart = safeDecode(segments[2]).trim();
        if (!namePart || !idPart) {
            throw new Error('Facebook profile URL is missing a profile identifier');
        }
        return {
            username: idPart,
            profileId: idPart,
            url: `https://www.facebook.com/people/${encodeURIComponent(namePart)}/${encodeURIComponent(idPart)}`,
        };
    }
    const username = safeDecode(segments[0]).replace(/^@/, '').trim();
    if (!username) {
        throw new Error('Facebook profile URL is missing a username');
    }
    return {
        username,
        profileId: /^\d+$/.test(username) ? username : null,
        url: `https://www.facebook.com/${encodeURIComponent(username)}`,
    };
}

function buildAddFriendScript(target) {
    return `(async () => {
  const target = ${JSON.stringify(target)};
  const EXCLUDED_SELECTOR = 'aside, nav, article, [role="complementary"], [role="navigation"], [role="tablist"], [role="dialog"], [role="feed"]';
  const SUGGESTION_RE = /people you may know|你可能认识的人|suggested for you|为你推荐|recommended|推荐好友|你可能认识/i;
  const RESERVED_PATHS = new Set([
    'help', 'policies', 'privacy', 'settings', 'friends', 'groups', 'events',
    'watch', 'marketplace', 'gaming', 'bookmarks', 'notifications', 'messages',
    'login', 'recover', 'checkpoint', 'home.php', 'index.php', 'hashtag',
    'search', 'sharer', 'dialog', 'photo', 'photos', 'video', 'videos',
    'reel', 'reels', 'stories', 'posts', 'permalink.php', 'l.php', 'pages',
    'ads', 'business', 'legal', 'about', 'terms', 'cookies', 'directory',
    'places', 'notes', 'live', 'fundraise', 'saved', 'memories', 'onthisday',
  ]);
  const FRIENDS_EXACT = new Set(['好友', 'friends', 'friend', '已是好友']);
  const ADD_EXACT = new Set(['加好友', '添加好友', 'add friend']);
  const PENDING_EXACT = new Set(['requested', '已请求']);
  const PENDING_PHRASES = [
    '已发送', '取消请求', '取消好友请求', '待确认',
    'pending', 'cancel request', 'cancel friend request',
    'friend request sent', 'request sent',
  ];

  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const labelsOf = (el) => [clean(el.textContent), clean(el.getAttribute('aria-label'))]
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  const isFriends = (el) => labelsOf(el).some((t) => FRIENDS_EXACT.has(t));
  const isAddFriend = (el) => labelsOf(el).some((t) => ADD_EXACT.has(t));
  const isPending = (el) => labelsOf(el).some((t) =>
    PENDING_EXACT.has(t) || PENDING_PHRASES.some((phrase) => t.includes(phrase))
  );
  const isRelationshipAction = (el) => isFriends(el) || isPending(el) || isAddFriend(el);
  const isHidden = (el) => el.hasAttribute('hidden')
    || el.getAttribute('aria-hidden') === 'true'
    || Boolean(el.closest('[hidden], [aria-hidden="true"]'));
  const isDisabled = (el) => el.hasAttribute('disabled')
    || el.getAttribute('aria-disabled') === 'true';

  const isFbHost = (host) => {
    const h = String(host || '').toLowerCase();
    return h === 'facebook.com' || h.endsWith('.facebook.com');
  };

  const safeDecodeLocal = (value) => {
    try { return decodeURIComponent(value); } catch { return value; }
  };

  const extractProfileIdentity = (rawUrl) => {
    if (!rawUrl) return null;
    try {
      const parsed = new URL(rawUrl, window.location.href);
      if (!isFbHost(parsed.hostname)) return null;
      const path = parsed.pathname.replace(/\\/+$/, '').toLowerCase();
      if (!path || path === '/') return null;
      if (path === '/profile.php') {
        const id = (parsed.searchParams.get('id') || '').trim().toLowerCase();
        return id ? { id, slug: null } : null;
      }
      const segs = path.split('/').filter(Boolean);
      if (segs.length === 0) return null;
      if (segs[0] === 'people') {
        const id = segs.length >= 3 ? safeDecodeLocal(segs[2]).trim().toLowerCase() : '';
        return id ? { id, slug: null } : null;
      }
      const seg0 = safeDecodeLocal(segs[0]).trim().toLowerCase();
      if (!seg0 || RESERVED_PATHS.has(seg0)) return null;
      return { id: /^\\d+$/.test(seg0) ? seg0 : null, slug: seg0 };
    } catch {
      return null;
    }
  };

  const resolvedIdentity = extractProfileIdentity(window.location.href);
  const targetIdLower = target.profileId ? String(target.profileId).toLowerCase() : null;
  const targetUserLower = String(target.username).toLowerCase();

  const matchesTargetProfileHref = (href) => {
    const linkIdentity = extractProfileIdentity(href);
    if (!linkIdentity) return false;
    if (targetIdLower && (linkIdentity.id === targetIdLower || linkIdentity.slug === targetIdLower)) {
      return true;
    }
    if (linkIdentity.slug === targetUserLower) {
      return true;
    }
    if (resolvedIdentity) {
      if (resolvedIdentity.id && (linkIdentity.id === resolvedIdentity.id || linkIdentity.slug === resolvedIdentity.id)) {
        return true;
      }
      if (resolvedIdentity.slug && linkIdentity.slug === resolvedIdentity.slug) {
        return true;
      }
    }
    return false;
  };

  const isOtherProfileHref = (href) => {
    if (!href || matchesTargetProfileHref(href)) return false;
    return Boolean(extractProfileIdentity(href));
  };

  const isSuggestionContainer = (el) => {
    if (SUGGESTION_RE.test(clean(el.getAttribute('aria-label')))) return true;
    return Array.from(el.querySelectorAll('h2, h3, h4, [role="heading"]'))
      .some((heading) => SUGGESTION_RE.test(clean(heading.textContent)));
  };

  const findProfileAnchor = (main) => {
    const h1 = Array.from(main.querySelectorAll('h1'))
      .find((el) => !isHidden(el) && !el.closest(EXCLUDED_SELECTOR) && clean(el.textContent));
    if (h1) return h1;

    const mediaLink = Array.from(main.querySelectorAll('a[aria-label][href]')).find((link) => {
      if (isHidden(link) || link.closest(EXCLUDED_SELECTOR)) return false;
      const image = link.querySelector('[role="img"][aria-label]');
      return matchesTargetProfileHref(link.getAttribute('href'))
        && Boolean(image)
        && clean(link.getAttribute('aria-label')) === clean(image.getAttribute('aria-label'));
    });
    if (mediaLink) return mediaLink;

    const profileLink = Array.from(main.querySelectorAll('a[href]')).find((link) =>
      !isHidden(link) && !link.closest(EXCLUDED_SELECTOR) && matchesTargetProfileHref(link.getAttribute('href'))
    );
    if (profileLink) return profileLink;

    const header = Array.from(main.querySelectorAll('header'))
      .find((el) => !isHidden(el) && !el.closest(EXCLUDED_SELECTOR));
    return header || null;
  };

  const belongsToAnotherOrSuggestion = (btn, scope, anchor) => {
    let cur = btn.parentElement;
    while (cur && cur !== scope) {
      if (anchor && cur.contains(anchor)) break;
      if (cur.matches(EXCLUDED_SELECTOR)) return true;
      if (isSuggestionContainer(cur)) return true;
      const links = Array.from(cur.querySelectorAll('a[href]'));
      if (links.some((a) => isOtherProfileHref(a.getAttribute('href')))) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const collectHeaderButtons = (scope, anchor) => {
    return Array.from(scope.querySelectorAll('[role="button"], button')).filter((btn) =>
      !isHidden(btn)
      && !btn.closest(EXCLUDED_SELECTOR)
      && !belongsToAnotherOrSuggestion(btn, scope, anchor)
    );
  };

  const locateHeaderButtons = () => {
    const main = document.querySelector('[role="main"], main');
    if (!main) return null;
    const anchor = findProfileAnchor(main);
    if (!anchor) return null;
    if (anchor.tagName === 'HEADER') {
      return collectHeaderButtons(anchor, anchor);
    }
    let scope = null;
    let cur = anchor.parentElement;
    while (cur && cur !== main) {
      if (cur.matches(EXCLUDED_SELECTOR)) return null;
      const buttons = collectHeaderButtons(cur, anchor);
      if (buttons.some(isRelationshipAction)) {
        scope = cur;
        break;
      }
      if (cur.tagName === 'HEADER') {
        scope = cur;
        break;
      }
      cur = cur.parentElement;
    }
    return collectHeaderButtons(scope || main, anchor);
  };

  const buttons = locateHeaderButtons();
  if (!buttons) {
    return [{ status: 'Add Friend button not found', username: target.username }];
  }
  if (buttons.some(isFriends)) {
    return [{ status: 'Already friends', username: target.username }];
  }
  if (buttons.some(isPending)) {
    return [{ status: 'Friend request pending', username: target.username }];
  }

  const addBtn = buttons.find((btn) => isAddFriend(btn) && !isDisabled(btn));
  if (!addBtn) {
    return [{ status: 'Add Friend button not found', username: target.username }];
  }

  addBtn.click();
  await new Promise((r) => setTimeout(r, 1500));

  const afterButtons = locateHeaderButtons() || [];
  if (afterButtons.some(isPending) || afterButtons.some(isFriends)) {
    return [{ status: 'Friend request sent', username: target.username }];
  }
  return [{ status: 'Friend request not confirmed', username: target.username }];
})()`;
}

cli({
    site: 'facebook',
    name: 'add-friend',
    access: 'write',
    description: 'Send a friend request on Facebook',
    domain: 'www.facebook.com',
    args: [
        {
            name: 'username',
            required: true,
            positional: true,
            help: 'Facebook username or profile URL',
        },
    ],
    columns: ['status', 'username'],
    validateArgs: (args) => {
        resolveProfileTarget(args.username);
    },
    func: async (page, args) => {
        const target = resolveProfileTarget(args.username);
        await page.goto(target.url, { settleMs: 3000 });
        const result = await page.evaluate(buildAddFriendScript(target));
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
