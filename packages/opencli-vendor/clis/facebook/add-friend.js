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
    let parsed = null;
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
    }

    if (parsed) {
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
        if (segments[0].toLowerCase() === 'people' && segments.length >= 3) {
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
            profileId: null,
            url: `https://www.facebook.com/${encodeURIComponent(username)}`,
        };
    }

    const trimmed = input.replace(/^\/+/, '');
    if (/^profile\.php\?/i.test(trimmed)) {
        const relative = new URL(`https://www.facebook.com/${trimmed}`);
        const id = (relative.searchParams.get('id') || '').trim();
        if (!id) {
            throw new Error('Facebook profile.php input is missing an id parameter');
        }
        return {
            username: id,
            profileId: id,
            url: `https://www.facebook.com/profile.php?id=${encodeURIComponent(id)}`,
        };
    }
    if (input.includes(':')) {
        throw new Error(`Invalid Facebook username or profile URL: ${input}`);
    }
    const firstSegment = trimmed.split(/[/?#]/)[0].replace(/^@/, '').trim();
    if (!firstSegment) {
        throw new Error('Facebook username or profile URL is required');
    }
    return {
        username: firstSegment,
        profileId: null,
        url: `https://www.facebook.com/${encodeURIComponent(firstSegment)}`,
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
    'login', 'recover', 'hashtag', 'search', 'sharer', 'dialog', 'photo',
    'photos', 'video', 'videos', 'reel', 'reels', 'stories', 'posts',
    'permalink.php', 'l.php', 'pages', 'ads', 'business', 'legal', 'about',
    'terms', 'cookies', 'directory', 'places', 'notes', 'live', 'fundraise',
    'saved', 'memories', 'onthisday',
  ]);
  const FRIENDS_EXACT = new Set(['好友', 'friends', 'friend', '已是好友']);
  const ADD_EXACT = new Set(['加好友', '添加好友', 'add friend']);
  const PENDING_EXACT = new Set(['requested', '已请求']);
  const PENDING_PHRASES = [
    '已发送', '取消请求', '取消好友请求', '待确认',
    'pending', 'cancel request', 'cancel friend request',
    'friend request sent', 'request sent',
  ];
  const OTHER_HEADER_EXACT = new Set([
    '发消息', 'message', '关注', 'follow', '已关注', 'following',
    '回应', 'respond', '回复',
  ]);

  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
  const labelsOf = (el) => [clean(el.textContent), clean(el.getAttribute('aria-label'))]
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  const isFriends = (el) => labelsOf(el).some((t) => FRIENDS_EXACT.has(t));
  const isAddFriend = (el) => labelsOf(el).some((t) => ADD_EXACT.has(t));
  const isPending = (el) => labelsOf(el).some((t) =>
    PENDING_EXACT.has(t) || PENDING_PHRASES.some((phrase) => t.includes(phrase))
  );
  const isHeaderAction = (el) => isFriends(el) || isPending(el) || isAddFriend(el)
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

  const matchesTargetProfileHref = (href) => {
    if (!href) return false;
    try {
      const parsed = new URL(href, window.location.href);
      if (!isFbHost(parsed.hostname)) return false;
      const path = parsed.pathname.replace(/\\/+$/, '').toLowerCase();
      if (target.profileId) {
        if (path === '/profile.php') {
          return (parsed.searchParams.get('id') || '').trim() === target.profileId;
        }
        const segs = path.split('/').filter(Boolean);
        return segs[0] === 'people' && segs.length >= 3 && safeDecodeLocal(segs[2]) === target.profileId.toLowerCase();
      }
      const wanted = '/' + String(target.username).toLowerCase();
      return path === wanted || path.startsWith(wanted + '/');
    } catch {
      return false;
    }
  };

  const isOtherProfileHref = (href) => {
    if (!href || matchesTargetProfileHref(href)) return false;
    try {
      const parsed = new URL(href, window.location.href);
      if (!isFbHost(parsed.hostname)) return false;
      const path = parsed.pathname.replace(/\\/+$/, '').toLowerCase();
      if (!path || path === '/') return false;
      if (path === '/profile.php') return Boolean((parsed.searchParams.get('id') || '').trim());
      const segs = path.split('/').filter(Boolean);
      if (segs.length === 0) return false;
      if (segs[0] === 'people') return segs.length >= 3;
      return !RESERVED_PATHS.has(segs[0]);
    } catch {
      return false;
    }
  };

  const isSuggestionContainer = (el) => {
    if (SUGGESTION_RE.test(clean(el.getAttribute('aria-label')))) return true;
    return Array.from(el.querySelectorAll('h2, h3, h4, [role="heading"]'))
      .some((heading) => SUGGESTION_RE.test(clean(heading.textContent)));
  };

  const findProfileAnchor = (main) => {
    const h1 = Array.from(main.querySelectorAll('h1'))
      .find((el) => !isDisabledOrHidden(el) && !el.closest(EXCLUDED_SELECTOR) && clean(el.textContent));
    if (h1) return h1;

    const mediaLink = Array.from(main.querySelectorAll('a[aria-label][href]')).find((link) => {
      if (isDisabledOrHidden(link) || link.closest(EXCLUDED_SELECTOR)) return false;
      const image = link.querySelector('[role="img"][aria-label]');
      return matchesTargetProfileHref(link.getAttribute('href'))
        && Boolean(image)
        && clean(link.getAttribute('aria-label')) === clean(image.getAttribute('aria-label'));
    });
    if (mediaLink) return mediaLink;

    const profileLink = Array.from(main.querySelectorAll('a[href]')).find((link) =>
      !isDisabledOrHidden(link) && !link.closest(EXCLUDED_SELECTOR) && matchesTargetProfileHref(link.getAttribute('href'))
    );
    if (profileLink) return profileLink;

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
      if (links.some((a) => isOtherProfileHref(a.getAttribute('href')))) return true;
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

  const addBtn = buttons.find(isAddFriend);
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
