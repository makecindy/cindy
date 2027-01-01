import { SESSION_DEEP_LINK_RE_SOURCE } from './deepLink';

export const SESSION_LINK_DROP_MIME = 'application/x-cindy-session-link';
export const SESSION_LINK_DROP_TARGET_SELECTOR =
  '[data-split-group-composer-drop-target]';

const SESSION_LINK_RE = new RegExp(`^${SESSION_DEEP_LINK_RE_SOURCE}$`);

export function readSessionLinkDrop(dataTransfer: Pick<DataTransfer, 'getData'> | null): string | null {
  const href = dataTransfer?.getData(SESSION_LINK_DROP_MIME).trim() ?? '';
  return SESSION_LINK_RE.test(href) ? href : null;
}

export function isSessionLinkDropTarget(target: EventTarget | null): boolean {
  const element = typeof Element !== 'undefined' && target instanceof Element ? target : null;
  return Boolean(element?.closest(SESSION_LINK_DROP_TARGET_SELECTOR));
}
