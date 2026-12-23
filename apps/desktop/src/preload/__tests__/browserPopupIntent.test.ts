// @vitest-environment jsdom

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RSB_NOOPENER_HINT_CHANNEL } from '../../shared/rsbNativePopup';
import { installBrowserPopupIntent } from '../browserPopupIntent';

const send = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ ipcRenderer: { send } }));

describe('embedded browser popup intent', () => {
  beforeAll(installBrowserPopupIntent);
  beforeEach(() => {
    send.mockClear();
    document.body.replaceChildren();
  });

  function clickLink(target: string, rel: string, cancel = false) {
    const link = document.createElement('a');
    link.target = target;
    link.rel = rel;
    link.href = 'https://example.com/help?q=1';
    const child = document.createElement('span');
    link.append(child);
    document.body.append(link);
    if (cancel) window.addEventListener('click', (event) => event.preventDefault(), { once: true });
    child.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }

  it('reports implicit and explicit noopener links, including nested clicks', () => {
    clickLink('_BLANK', '');
    expect(send).toHaveBeenCalledExactlyOnceWith(RSB_NOOPENER_HINT_CHANNEL, 'https://example.com/help?q=1', '', false);
    clickLink('docs', 'external NoReferrer');
    expect(send).toHaveBeenLastCalledWith(RSB_NOOPENER_HINT_CHANNEL, 'https://example.com/help?q=1', 'docs', false);
  });

  it('honors the final page decision and explicit opener links', () => {
    clickLink('_blank', '', true);
    clickLink('_blank', 'opener');
    clickLink('_self', 'noopener');
    clickLink('signin', '');
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the submitter GET destination without guessing the submitted query or replaying POST', () => {
    const form = document.createElement('form');
    const submitter = document.createElement('button');
    form.method = 'post';
    submitter.setAttribute('formtarget', '_blank');
    submitter.setAttribute('formaction', 'https://example.com/search?old=1');
    form.append(submitter);
    document.body.append(form);
    const submit = () => form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, submitter }));
    submit();
    expect(send).not.toHaveBeenCalled();
    submitter.setAttribute('formmethod', 'get');
    submit();
    expect(send).toHaveBeenCalledExactlyOnceWith(RSB_NOOPENER_HINT_CHANNEL, 'https://example.com/search', '', true);
  });
});
