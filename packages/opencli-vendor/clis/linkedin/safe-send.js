import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { createHash } from 'node:crypto';
import { canonicalizeLinkedInThreadUrl, normalizeWhitespace, unwrapEvaluateResult } from './shared.js';

const LINKEDIN_DOMAIN = 'www.linkedin.com';

function normalizeName(value) {
  return normalizeWhitespace(value)
    .replace(/\s*[•·]\s*(?:1st|2nd|3rd\+?|degree connection).*$/i, '')
    .replace(/\s+LinkedIn.*$/i, '')
    .toLowerCase();
}

function hashText(value) {
  return createHash('sha256').update(normalizeWhitespace(value)).digest('hex');
}

function textContainsNormalized(haystack, needle) {
  const h = normalizeWhitespace(haystack).toLowerCase();
  const n = normalizeWhitespace(needle).toLowerCase();
  return !n || h.includes(n);
}

function resolveHeaderName(headerNames) {
  const names = (Array.isArray(headerNames) ? headerNames : [])
    .map(normalizeWhitespace)
    .filter(Boolean);
  if (names.length === 0) return { name: '', ambiguous: false };
  const uniqueNormalized = Array.from(new Set(names.map(normalizeName).filter(Boolean)));
  if (uniqueNormalized.length !== 1) {
    return { name: names.join(' | '), ambiguous: true };
  }
  return { name: names[0], ambiguous: false };
}

function resolveThreadMessageText(probe) {
  if (typeof probe?.messageText === 'string') return probe.messageText;
  return String(probe?.latestMessageText || '');
}

function assessThreadSafety(probe, expected) {
  const expectedName = normalizeWhitespace(expected.expectedName);
  const header = resolveHeaderName(probe?.headerNames);
  const actualName = header.name;
  const expectedThreadUrl = canonicalizeLinkedInThreadUrl(expected.threadUrl);
  const rawObservedUrl = normalizeWhitespace(probe?.url || '');
  const actualThreadUrl = canonicalizeLinkedInThreadUrl(rawObservedUrl);
  const observedUrl = actualThreadUrl || rawObservedUrl;
  const bodyText = String(probe?.bodyText || '');
  const threadMessageText = resolveThreadMessageText(probe);

  if (probe?.authRequired) {
    return { ok: false, blockReason: 'auth_required', expectedValue: expectedName, actualValue: actualName, observedUrl };
  }

  if (probe?.searchFailure || /we didn't find anything|no results found|no results for/i.test(bodyText)) {
    return { ok: false, blockReason: 'search_failure_visible', expectedValue: expectedName, actualValue: actualName, observedUrl };
  }

  if (!actualThreadUrl) {
    return { ok: false, blockReason: 'not_a_thread_url', expectedValue: expectedThreadUrl || normalizeWhitespace(expected.threadUrl), actualValue: rawObservedUrl, observedUrl };
  }

  if (!expectedThreadUrl || expectedThreadUrl !== actualThreadUrl) {
    return { ok: false, blockReason: 'thread_url_mismatch', expectedValue: expectedThreadUrl || normalizeWhitespace(expected.threadUrl), actualValue: actualThreadUrl, observedUrl: actualThreadUrl };
  }

  if (header.ambiguous || !actualName || normalizeName(actualName) !== normalizeName(expectedName)) {
    return { ok: false, blockReason: 'recipient_header_mismatch', expectedValue: expectedName, actualValue: actualName, observedUrl: actualThreadUrl };
  }

  if (!probe?.composerFound) {
    return { ok: false, blockReason: 'composer_not_found', expectedValue: expectedName, actualValue: actualName, observedUrl: actualThreadUrl };
  }

  const expectedLastHash = normalizeWhitespace(expected.expectedLastHash);
  if (expectedLastHash && expectedLastHash !== probe?.latestMessageHash) {
    return { ok: false, blockReason: 'latest_message_mismatch', expectedValue: expectedLastHash, actualValue: probe?.latestMessageHash || '', observedUrl: actualThreadUrl };
  }

  const expectedLastText = normalizeWhitespace(expected.expectedLastText);
  if (expectedLastText && !textContainsNormalized(threadMessageText, expectedLastText)) {
    return { ok: false, blockReason: 'latest_message_mismatch', expectedValue: expectedLastText, actualValue: probe?.latestMessageText || '', observedUrl: actualThreadUrl };
  }

  return { ok: true, blockReason: 'verified', expectedValue: expectedName, actualValue: actualName, observedUrl: actualThreadUrl };
}

function requireStringArg(args, key, label = key) {
  const value = normalizeWhitespace(args[key]);
  if (!value) throw new ArgumentError(`${label} is required`);
  return value;
}

function requireLinkedInThreadUrl(value, label) {
  const url = canonicalizeLinkedInThreadUrl(value);
  if (!url) throw new ArgumentError(`${label} must be an exact https://www.linkedin.com/messaging/thread/<id>/ URL`);
  return url;
}

function buildThreadProbeScript() {
  return String.raw`(() => {
    const marker = '__OPENCLI_LINKEDIN_PROBE__';
    void marker;
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
    const text = document.body ? (document.body.innerText || '') : '';
    const authRequired = /\b(sign in|log in|join linkedin)\b/i.test(text)
      || /linkedin\.com\/(login|checkpoint|authwall)/i.test(location.href)
      || /captcha|verification required/i.test(text);
    const searchFailure = /we didn't find anything|no results found|no results for/i.test(text);

    const isExcludedContainer = (el) => {
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest(
        '.msg-conversations-container, .msg-conversation-listitem, .msg-conversation-card, '
        + '.msg-overlay-container, .msg-overlay-conversation-bubble, .msg-overlay-list-bubble, '
        + 'aside, nav'
      ));
    };
    const threadRoot = Array.from(
      document.querySelectorAll('.msg-thread, .msg-thread-detail, .msg-convo-wrapper'),
    ).find((el) => !isExcludedContainer(el)) || null;
    const isExcludedHeaderRegion = (el) => {
      if (isExcludedContainer(el)) return true;
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest(
        '.msg-s-message-list, .msg-s-message-list-content, .msg-s-message-list__event, .msg-s-event-listitem, [data-event-urn], .msg-form'
      ));
    };
    const HIDDEN_A11Y_SELECTOR = '.visually-hidden, .sr-only, .a11y-text';
    const isHiddenA11yNode = (node) => Boolean(
      node && typeof node.closest === 'function' && node.closest(HIDDEN_A11Y_SELECTOR) === node,
    );
    const isAriaHiddenNode = (node) => Boolean(
      node && typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true',
    );
    const collectTextWithout = (node, shouldSkip) => {
      if (!node || shouldSkip(node)) return '';
      if (node.nodeType === 3) return String(node.nodeValue || node.textContent || '');
      if (node.childNodes && node.childNodes.length > 0) {
        return Array.from(node.childNodes).map((child) => collectTextWithout(child, shouldSkip)).join('');
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        return [node.text || '', ...node.children.map((child) => collectTextWithout(child, shouldSkip))]
          .filter(Boolean)
          .join(' ');
      }
      return String(node.innerText || node.textContent || '');
    };
    const isConnectionBadgeText = (value) => /^(?:[•·]\s*)?(?:(?:1st|2nd|3rd\+?)(?:\s+degree\s+connection)?|degree\s+connection)$/i.test(clean(value));
    const stripConnectionBadge = (value) => clean(value).replace(/\s*[•·]\s*(?:1st|2nd|3rd\+?|degree connection).*$/i, '').trim();
    const readHeaderText = (el) => {
      if (!el) return '';
      if (typeof el.querySelector === 'function' && el.querySelector(HIDDEN_A11Y_SELECTOR)) {
        const visibleText = clean(collectTextWithout(el, isHiddenA11yNode));
        if (visibleText) return visibleText;
      }
      if (typeof el.querySelectorAll === 'function') {
        const ariaHiddenTexts = Array.from(el.querySelectorAll('span[aria-hidden="true"]'))
          .filter((node) => !node.closest || !node.closest(HIDDEN_A11Y_SELECTOR))
          .map((node) => stripConnectionBadge(node.innerText || node.textContent))
          .filter((value) => value && !isConnectionBadgeText(value) && /[\p{L}\p{N}]/u.test(value));
        if (ariaHiddenTexts.length > 0) {
          const ariaHiddenText = clean(ariaHiddenTexts.join(' '));
          const nonAriaHiddenText = clean(
            collectTextWithout(el, (node) => isHiddenA11yNode(node) || isAriaHiddenNode(node)),
          );
          if (!nonAriaHiddenText || nonAriaHiddenText.toLowerCase().includes(ariaHiddenText.toLowerCase())) {
            return ariaHiddenText;
          }
        }
      }
      return clean(
        el.innerText || el.textContent || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : ''),
      );
    };
    const headerRoot = threadRoot || document;
    const headerSelectorGroups = [
      ['.msg-entity-lockup__entity-title'],
      ['.msg-thread__link-to-profile'],
      threadRoot
        ? [
          '.msg-title-bar h1',
          '.msg-title-bar h2',
          '.msg-thread__top-card h1',
          '.msg-thread__top-card h2',
          '.msg-thread__header h1',
          '.msg-thread__header h2',
          'header h1',
          'header h2',
        ]
        : [
          '.msg-title-bar h1',
          '.msg-title-bar h2',
          '.msg-thread__top-card h1',
          '.msg-thread__top-card h2',
          '.msg-thread__header h1',
          '.msg-thread__header h2',
          '.msg-thread-detail header h1',
          '.msg-thread-detail header h2',
          '.msg-thread header h1',
          '.msg-thread header h2',
          '.msg-convo-wrapper header h1',
          '.msg-convo-wrapper header h2',
        ],
    ];
    const headerCandidates = [];
    for (const group of headerSelectorGroups) {
      for (const selector of group) {
        for (const el of Array.from(headerRoot.querySelectorAll(selector)).slice(0, 8)) {
          if (isExcludedHeaderRegion(el)) continue;
          const value = readHeaderText(el);
          if (value && value.length <= 120 && !/^(message|messaging|send|profile|view profile)$/i.test(value)) {
            headerCandidates.push(value);
          }
        }
      }
      if (headerCandidates.length > 0) break;
    }

    const composer = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], div.msg-form__contenteditable[contenteditable="true"], [aria-label*="Write a message" i]'))
      .find((el) => !el.closest('[aria-hidden="true"]') && el.offsetParent !== null);

    const isExcludedMessageRegion = (el) => {
      if (isExcludedContainer(el)) return true;
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest('.msg-form'));
    };
    const messageRoot = threadRoot || document;
    const messageText = Array.from(
      messageRoot.querySelectorAll('.msg-s-message-list__event, .msg-s-event-listitem, [data-event-urn], .msg-s-message-group__meta, .msg-s-message-list-content'),
    )
      .filter((el) => !isExcludedMessageRegion(el))
      .map((el) => clean(el.innerText || el.textContent))
      .filter(Boolean)
      .join('\n');
    const sourceLines = messageText ? messageText.split(/\n+/).map(clean).filter(Boolean) : [];
    const lastMeaningfulLine = [...sourceLines].reverse().find((line) => !/^(send|reply|write a message|press enter to send)$/i.test(line)) || '';

    return {
      url: location.href,
      title: document.title || '',
      headerNames: Array.from(new Set(headerCandidates)).slice(0, 10),
      bodyText: text,
      messageText,
      composerFound: Boolean(composer),
      composerText: composer ? clean(composer.innerText || composer.textContent) : '',
      authRequired,
      searchFailure,
      latestMessageText: lastMeaningfulLine,
      latestMessageHash: '',
    };
  })()`;
}

function buildFocusComposerScript() {
  return String.raw`(() => {
    const marker = '__OPENCLI_LINKEDIN_FOCUS_COMPOSER__';
    void marker;
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
    const composer = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], div.msg-form__contenteditable[contenteditable="true"], [aria-label*="Write a message" i]'))
      .find((el) => !el.closest('[aria-hidden="true"]') && el.offsetParent !== null);
    if (!composer) return { ok: false, error: 'composer_not_found', composerText: '' };
    composer.focus();
    composer.innerHTML = '';
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
    return { ok: true, composerText: clean(composer.innerText || composer.textContent) };
  })()`;
}

function buildReadComposerScript() {
  return String.raw`(() => {
    const marker = '__OPENCLI_LINKEDIN_READ_COMPOSER__';
    void marker;
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
    const composer = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"], div.msg-form__contenteditable[contenteditable="true"], [aria-label*="Write a message" i]'))
      .find((el) => !el.closest('[aria-hidden="true"]') && el.offsetParent !== null);
    return { ok: Boolean(composer), composerText: composer ? clean(composer.innerText || composer.textContent) : '' };
  })()`;
}

function buildClickSendScript() {
  return String.raw`(() => {
    const marker = '__OPENCLI_LINKEDIN_CLICK_SEND__';
    void marker;
    const buttons = Array.from(document.querySelectorAll('button'));
    const send = buttons.find((button) => {
      const text = (button.innerText || button.textContent || button.getAttribute('aria-label') || '').trim().toLowerCase();
      return text === 'send' || text === 'send message';
    });
    if (!send) return { ok: false, error: 'send_button_not_found', sent: false };
    if (send.disabled || send.getAttribute('aria-disabled') === 'true') return { ok: false, error: 'send_button_disabled', sent: false };
    send.click();
    return { ok: true, sent: true };
  })()`;
}

async function probeThread(page) {
  const result = unwrapEvaluateResult(await page.evaluate(buildThreadProbeScript()));
  const latestText = normalizeWhitespace(result?.latestMessageText || '');
  return {
    ...(result || {}),
    latestMessageText: latestText,
    latestMessageHash: latestText ? hashText(latestText) : '',
  };
}

cli({
  site: 'linkedin',
  name: 'safe-send',
  access: 'write',
  description: 'Fail-closed LinkedIn message sender that verifies exact thread, recipient, and latest message before filling/sending',
  domain: LINKEDIN_DOMAIN,
  strategy: Strategy.UI,
  browser: true,
  args: [
    { name: 'thread-url', required: true, help: 'Exact LinkedIn messaging thread URL to open and verify' },
    { name: 'expected-name', required: true, help: 'Expected visible recipient name in the active thread header' },
    { name: 'message', required: true, help: 'Message body to send or dry-run' },
    { name: 'expected-last-text', help: 'Substring expected in the currently visible latest conversation context' },
    { name: 'expected-last-hash', help: 'SHA-256 hash of expected latest visible message text' },
    { name: 'send', type: 'bool', default: false, help: 'Actually click Send. Default is dry-run verification only.' },
    { name: 'screenshot', type: 'bool', default: false, help: 'Capture a screenshot during verification' },
  ],
  columns: ['status', 'recipient', 'reason', 'thread_url', 'message_chars', 'screenshot'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for linkedin safe-send');

    const threadUrl = requireLinkedInThreadUrl(requireStringArg(args, 'thread-url', '--thread-url'), '--thread-url');
    const expectedName = requireStringArg(args, 'expected-name', '--expected-name');
    const message = requireStringArg(args, 'message', '--message');

    await page.goto('https://www.linkedin.com/messaging/');
    await page.wait(4);
    await page.goto(threadUrl);
    // LinkedIn messaging often renders the shell first and hydrates the active
    // thread header/messages a few seconds later. Wait long enough for the
    // recipient header to appear so we fail closed on a real mismatch, not on
    // a premature blank DOM snapshot.
    await page.wait(12);

    let beforeProbe = await probeThread(page);
    const expectedLastText = normalizeWhitespace(args['expected-last-text']);
    for (let attempt = 0; expectedLastText && attempt < 6 && !textContainsNormalized(resolveThreadMessageText(beforeProbe), expectedLastText); attempt += 1) {
      await page.wait(2);
      beforeProbe = await probeThread(page);
    }

    const safety = assessThreadSafety(beforeProbe, {
      expectedName,
      threadUrl,
      expectedLastText: args['expected-last-text'],
      expectedLastHash: args['expected-last-hash'],
    });

    if (safety.blockReason === 'auth_required') {
      throw new AuthRequiredError(LINKEDIN_DOMAIN, 'LinkedIn safe-send requires an active signed-in LinkedIn browser session.');
    }

    if (!safety.ok) {
      const observed = [
        `Expected ${safety.expectedValue}; actual ${safety.actualValue || 'not_visible'} at ${safety.observedUrl || 'url_not_available'}`,
        `Observed headers: ${(beforeProbe.headerNames || []).join(' | ') || 'no_visible_headers'}`,
        `Title: ${beforeProbe.title || 'title_not_available'}`,
        `Body: ${normalizeWhitespace(beforeProbe.bodyText || '').slice(0, 500)}`,
      ].join('\n');
      throw new CommandExecutionError(
        `LinkedIn safe-send blocked: ${safety.blockReason}`,
        observed,
      );
    }

    let screenshot = '';
    if (args.screenshot && typeof page.screenshot === 'function') {
      screenshot = await page.screenshot({ fullPage: false });
    }

    if (!args.send) {
      return [{
        status: 'verified_dry_run',
        recipient: safety.actualValue,
        reason: safety.blockReason,
        thread_url: safety.observedUrl,
        message_chars: message.length,
        screenshot: screenshot ? 'captured' : '',
      }];
    }

    const focus = unwrapEvaluateResult(await page.evaluate(buildFocusComposerScript()));
    if (!focus?.ok) throw new CommandExecutionError(`LinkedIn safe-send blocked: ${focus?.error || 'composer_focus_failed'}`);

    await page.insertText(message);
    await page.wait(0.6 + Math.random() * 0.8);

    const composer = unwrapEvaluateResult(await page.evaluate(buildReadComposerScript()));
    if (!composer?.ok || normalizeWhitespace(composer.composerText) !== normalizeWhitespace(message)) {
      throw new CommandExecutionError(
        'LinkedIn safe-send blocked: composer_text_mismatch',
        `Composer text did not exactly match intended message for ${expectedName}.`,
      );
    }

    const afterFillProbe = await probeThread(page);
    const afterFillSafety = assessThreadSafety(afterFillProbe, {
      expectedName,
      threadUrl,
      expectedLastText: args['expected-last-text'],
      expectedLastHash: args['expected-last-hash'],
    });
    if (!afterFillSafety.ok) {
      throw new CommandExecutionError(`LinkedIn safe-send blocked after fill: ${afterFillSafety.blockReason}`);
    }

    const sent = unwrapEvaluateResult(await page.evaluate(buildClickSendScript()));
    if (!sent?.ok || !sent.sent) {
      throw new CommandExecutionError(`LinkedIn safe-send blocked: ${sent?.error || 'send_click_failed'}`);
    }

    await page.wait(0.8 + Math.random() * 1.2);
    return [{
      status: 'sent',
      recipient: safety.actualValue,
      reason: safety.blockReason,
      thread_url: safety.observedUrl,
      message_chars: message.length,
      screenshot: screenshot ? 'captured' : '',
    }];
  },
});

export const __test__ = {
  normalizeName,
  hashText,
  assessThreadSafety,
};
