/**
 * Generic checks every variant receives, evaluated inside the page. Errors fail the
 * variant; warnings are reported for the agent to judge against the screenshots.
 */
export function pageAudit() {
  const describe = (el) => {
    const testId = el.getAttribute('data-testid');
    const classes =
      typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).slice(0, 3).join('.')
        : '';
    return `${el.tagName.toLowerCase()}${testId ? `[data-testid="${testId}"]` : ''}${classes ? `.${classes}` : ''}`;
  };
  const text = (el) =>
    (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  const clipped = [];
  const truncatedWithoutTitle = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (clipped.length + truncatedWithoutTitle.length >= 40) break;
    if (!el.getClientRects().length) continue;
    if (![...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()))
      continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.opacity === '0') continue;
    // Standard screen-reader-only text is intentionally clipped, not visually truncated.
    // Keep auditing ordinary clipped labels, including elements with an sr-only class
    // that is not actually hidden by CSS.
    if (style.position === 'absolute' && parseFloat(style.width) <= 1
      && parseFloat(style.height) <= 1 && style.clip === 'rect(0px, 0px, 0px, 0px)') continue;
    const overflowX = el.scrollWidth > el.clientWidth + 1 && /hidden|clip/.test(style.overflowX);
    const clamped = style.webkitLineClamp && style.webkitLineClamp !== 'none';
    const overflowY =
      !clamped && el.scrollHeight > el.clientHeight + 2 && /hidden|clip/.test(style.overflowY);
    const item = { element: describe(el), text: text(el) };
    if (overflowX && style.textOverflow === 'ellipsis') {
      if (!el.closest('[title]')) truncatedWithoutTitle.push(item);
    } else if (overflowX || overflowY) clipped.push({ ...item, axis: overflowX ? 'x' : 'y' });
  }
  // Model fields (ModelSelector triggerVariant="field") are at least 200px unless the whole row they sit
  // in is narrower (MODEL_FIELD_MIN_WIDTH_PX): a squeezed field means its row should have wrapped.
  const narrowModelFields = [];
  for (const field of document.body.querySelectorAll('[data-model-field]')) {
    const box = field.getBoundingClientRect();
    if (!box.width) continue;
    let row = field.parentElement;
    while (row && row.getBoundingClientRect().width <= box.width + 1) row = row.parentElement;
    if (!row) continue;
    const style = getComputedStyle(row);
    const room = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (box.width + 0.5 < Math.min(200, room))
      narrowModelFields.push(`${field.getAttribute('aria-label') || describe(field)} is ${Math.round(box.width)}px (row ${Math.round(room)}px)`);
  }
  // Single-line Cindy Buttons (fixed height) should neither wrap into cramped lines nor
  // overflow their pill frame when localized copy grows longer than the container.
  const wrappedOrOverflowingButtons = [];
  for (const btn of document.body.querySelectorAll('.cindy-button')) {
    if (wrappedOrOverflowingButtons.length >= 20) break;
    const rect = btn.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(btn);
    if (style.visibility === 'hidden' || style.opacity === '0' || style.display === 'none') continue;
    const overflowX = btn.scrollWidth > btn.clientWidth + 2;
    const overflowY = btn.scrollHeight > btn.clientHeight + 2;
    let wrapped = false;
    if (style.whiteSpace !== 'nowrap' && rect.height <= 38) {
      const btnWalker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
      while (btnWalker.nextNode()) {
        const node = btnWalker.currentNode;
        const raw = node.textContent;
        if (!raw || !raw.trim()) continue;
        const startIdx = raw.search(/\S/);
        const endIdx = raw.search(/\S\s*$/) + 1;
        if (startIdx < 0 || endIdx <= startIdx) continue;
        const range = document.createRange();
        range.setStart(node, startIdx);
        range.setEnd(node, endIdx);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
        const lines = [];
        for (const r of rects) {
          const mid = r.top + r.height / 2;
          if (!lines.some((y) => Math.abs(y - mid) < r.height * 0.6)) lines.push(mid);
        }
        if (lines.length > 1) {
          wrapped = true;
          break;
        }
      }
    }
    if (wrapped || overflowX || overflowY) {
      const reasons = [];
      if (wrapped) reasons.push('wrapped');
      if (overflowX) reasons.push('overflow-x');
      if (overflowY) reasons.push('overflow-y');
      wrappedOrOverflowingButtons.push({
        element: describe(btn),
        text: text(btn),
        reasons: reasons.join(','),
      });
    }
  }
  const runtime = window.__uiPage;
  // Three or more segments read as a key on their own; two-segment text (`bots.send`, but also
  // `example.com`) counts only when it is an actual translation key.
  const rawKeys = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode() && rawKeys.length < 20) {
    const value = walker.currentNode.textContent.trim();
    if (!/^[a-z][a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]+)+$/.test(value)) continue;
    const knownKey = runtime.isTranslationKey?.(value);
    // Version badges are data, not unresolved translation keys. A known key
    // still wins, so this exception cannot hide an actual requested translation.
    if (!knownKey && /^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value)) continue;
    if (/(\.[^.]+){2,}/.test(value) || knownKey) rawKeys.push(value);
  }
  return {
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
    narrowModelFields,
    rawKeys,
    clipped,
    truncatedWithoutTitle,
    wrappedOrOverflowingButtons,
    missingTranslations: runtime.missingTranslations.slice(0, 50),
    mutations: runtime.mutations.slice(),
    hostMissing: runtime.hostMissing.slice(),
  };
}

export function auditOutcome(audit) {
  const errors = [];
  if (audit.horizontalOverflow) errors.push('page overflows horizontally');
  if (audit.narrowModelFields?.length)
    errors.push(`model field narrower than 200px: ${audit.narrowModelFields.join('; ')}`);
  if (audit.rawKeys.length) errors.push(`untranslated keys rendered: ${audit.rawKeys.join(', ')}`);
  if (audit.mutations.length)
    errors.push(`host mutations attempted: ${audit.mutations.join(', ')}`);
  const warnings = [
    ...audit.clipped.map((item) => `clipped text (${item.axis}) ${item.element}: "${item.text}"`),
    ...audit.truncatedWithoutTitle.map(
      (item) => `truncated without title ${item.element}: "${item.text}"`,
    ),
    ...(audit.wrappedOrOverflowingButtons ?? []).map(
      (item) => `button ${item.reasons} ${item.element}: "${item.text}"`,
    ),
    ...audit.missingTranslations.map((entry) => `missing translation ${entry}`),
  ];
  return { errors, warnings };
}
