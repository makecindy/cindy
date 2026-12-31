import { ipcRenderer } from 'electron';
import { RSB_NOOPENER_HINT_CHANNEL } from '../shared/rsbNativePopup';

function isNewTabMouseClick(event: Event): boolean {
  if (!(event instanceof MouseEvent) || event.altKey) return false;
  if (event.type === 'auxclick') return event.button === 1;
  if (event.button !== 0) return false;
  const mac = /mac/i.test(navigator.platform || navigator.userAgent);
  if (mac && event.ctrlKey) return false;
  return event.shiftKey || (mac ? event.metaKey : event.ctrlKey);
}

function reportNoopener(event: Event): void {
  if (event.defaultPrevented) return;
  const newTabClick = isNewTabMouseClick(event);
  if (event.type === 'auxclick' && !newTabClick) return;
  if (event instanceof MouseEvent && event.type === 'click' && event.button !== 0) return;

  const form = event instanceof SubmitEvent && event.target instanceof HTMLFormElement ? event.target : null;
  const link = form ? null : event.composedPath().find(
    (node): node is HTMLAnchorElement | HTMLAreaElement =>
      node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement,
  );
  if (!form && (!link || !link.hasAttribute('href') || link.hasAttribute('download'))) return;
  const submitter = event instanceof SubmitEvent ? event.submitter : null;
  if (form && (submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get').toLowerCase() !== 'get') return;

  const element = form ?? link;
  if (!element) return;
  const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
  let frameName = '';
  if (newTabClick && !form) {
    if (rel.includes('opener') && !rel.includes('noopener') && !rel.includes('noreferrer')) return;
  } else {
    const target = submitter?.getAttribute('formtarget') ?? element.getAttribute('target')
      ?? document.querySelector<HTMLBaseElement>('base[target]')?.target ?? '';
    const blank = target.toLowerCase() === '_blank';
    if (!target || /^_(self|parent|top|unfencedtop)$/i.test(target)) return;
    if (!rel.includes('noopener') && !rel.includes('noreferrer') && (!blank || rel.includes('opener'))) return;
    frameName = blank ? '' : target;
  }

  const href = form
    ? (submitter?.getAttribute('formaction') ?? form.getAttribute('action')) || document.URL
    : link?.href;
  if (!href) return;
  const url = URL.parse(href, document.baseURI);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
  if (form) url.search = '';
  ipcRenderer.send(RSB_NOOPENER_HINT_CHANNEL, url.href, frameName, Boolean(form));
}

export function installBrowserPopupIntent(): void {
  const arm = (event: Event) => {
    window.removeEventListener(event.type, reportNoopener);
    window.addEventListener(event.type, reportNoopener, { once: true });
  };
  window.addEventListener('click', arm, true);
  window.addEventListener('auxclick', arm, true);
  window.addEventListener('submit', arm, true);
}
