import { ipcRenderer } from 'electron';
import { RSB_NOOPENER_HINT_CHANNEL } from '../shared/rsbNativePopup';

function reportNoopener(event: Event): void {
  if (event.defaultPrevented || (event instanceof MouseEvent && event.button !== 0)) return;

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
  const target = submitter?.getAttribute('formtarget') ?? element.getAttribute('target')
    ?? document.querySelector<HTMLBaseElement>('base[target]')?.target ?? '';
  const blank = target.toLowerCase() === '_blank';
  if (!target || /^_(self|parent|top|unfencedtop)$/i.test(target)) return;
  const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
  if (!rel.includes('noopener') && !rel.includes('noreferrer') && (!blank || rel.includes('opener'))) return;

  const href = form
    ? (submitter?.getAttribute('formaction') ?? form.getAttribute('action')) || document.URL
    : link?.href;
  if (!href) return;
  const url = URL.parse(href, document.baseURI);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
  if (form) url.search = '';
  ipcRenderer.send(RSB_NOOPENER_HINT_CHANNEL, url.href, blank ? '' : target, Boolean(form));
}

export function installBrowserPopupIntent(): void {
  const arm = (event: Event) => {
    window.removeEventListener(event.type, reportNoopener);
    window.addEventListener(event.type, reportNoopener, { once: true });
  };
  window.addEventListener('click', arm, true);
  window.addEventListener('submit', arm, true);
}
