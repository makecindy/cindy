import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RecipeBrowserSessions, type BrowserControlRequest } from "@cindy/browser-control-runtime";
import * as guardedNetwork from '@cindy/browser-control-runtime/ssrf-runtime';
import { MockAgent } from 'undici';
import { httpDownload } from '@jackwener/opencli/download';
import * as downloads from '@jackwener/opencli/download';
import { downloadArticle } from '@jackwener/opencli/download/article-download';
import { resolveExistingUploadPaths } from '../../../browser-control-runtime/src/_generated/extension/src/browser/paths.js';
import { createBrowserMcpServer } from "./server.js";
import { OpenCliPage, runOpenCliAdapter } from "./opencli-page.js";
import { loadRecipes, RecipeSchema, type Recipe } from "./recipe-loader.js";
import { runRecipe } from "./recipe-runner.js";
import { collectOptionSources, executeAdapter, type IPage } from '@jackwener/opencli/cindy';
import { saveBase64ToFile } from '@jackwener/opencli/utils';
import { withRecipeHost, recipeDiagnosticPath, recipeOutputPath, recipeCopySource, readRecipeFileSync, readSecretJSON, writeSecretJSON } from '@jackwener/opencli/cindy/host';
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath, access, readdir, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
// @ts-expect-error Pinned upstream adapter helpers ship JavaScript without declarations.
import * as gemini from '../../../opencli-vendor/clis/gemini/utils.js';
// @ts-expect-error Pinned upstream adapter helpers ship JavaScript without declarations.
import * as qwen from '../../../opencli-vendor/clis/qwen/utils.js';
import * as network from '../../../opencli-vendor/src/node-network.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { readUtf8File } from '../../../opencli-vendor/clis/_atlassian/shared.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { resolvePayload } from '../../../opencli-vendor/clis/zhihu/write-shared.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { prepareChatGPTFilePaths } from '../../../opencli-vendor/clis/chatgpt/utils.js';
import { readFileSync, writeFileSync, openSync, fstatSync } from 'node:fs';
import * as childProcess from 'node:child_process';
import { AsyncResource } from 'node:async_hooks';
import { runInNewContext } from 'node:vm';
// @ts-expect-error Upstream JavaScript helpers have no declarations.
import { validateLocalReferences } from '../../../opencli-vendor/clis/midjourney/utils.js';
// @ts-expect-error Pinned upstream JavaScript uploader has no declarations.
import { tosUpload } from '../../../opencli-vendor/clis/douyin/_shared/tos-upload.js';
// @ts-expect-error Pinned upstream JavaScript media helpers have no declarations.
import * as instagramMedia from '../../../opencli-vendor/clis/instagram/_shared/private-publish.js';
// @ts-expect-error Pinned upstream JavaScript page probes have no declarations.
import { buildInspectUploadStageJs } from '../../../opencli-vendor/clis/instagram/post.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { downloadRemoteImage, MAX_IMAGE_SIZE_BYTES } from '../../../opencli-vendor/clis/twitter/utils.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { s2Fetch } from '../../../opencli-vendor/clis/semanticscholar/utils.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { buildEutilsUrl } from '../../../opencli-vendor/clis/pubmed/utils.js';
import { log as recipeLog } from '@jackwener/opencli/logger';
import { createProgressBar, DownloadProgressTracker } from '@jackwener/opencli/download/progress';
import { CommandExecutionError } from '@jackwener/opencli/errors';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { decodeLinkedInSafetyUrl } from '../../../opencli-vendor/clis/linkedin/shared.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { canonicalizeProductUrl } from '../../../opencli-vendor/clis/coupang/utils.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { __test__ as jd } from '../../../opencli-vendor/clis/jd/item.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { ensureOnYollomi } from '../../../opencli-vendor/clis/yollomi/utils.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { splitDoubanTitle } from '../../../opencli-vendor/clis/douban/utils.js';
// @ts-expect-error Pinned upstream JavaScript helpers have no declarations.
import { requirePackageName } from '../../../opencli-vendor/clis/packagist/utils.js';
import { render } from '../../../opencli-vendor/src/pipeline/template.js';
import { stepMap, stepSort } from '../../../opencli-vendor/src/pipeline/steps/transform.js';
import { wrapForEval } from '../../../opencli-vendor/src/browser/utils.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("bundled OpenCLI recipes", () => {
  it.each(['ready', 'fallback-mp4', 'fallback-mov', 'rejected', 'timeout', 'image'])(
    'publishes X attachments only after processing succeeds (%s)', async mode => {
      vi.useFakeTimers();
      const dir = await mkdtemp(path.join(tmpdir(), 'cindy-x-video-'));
      const file = path.join(dir, mode === 'image' ? 'photo.png' : mode === 'fallback-mov' ? 'clip.MOV' : 'clip.mp4');
      await writeFile(file, 'fixture bytes');
      let attached = false;
      let sent = false;
      let processing = true;
      let probes = 0;
      let text = '';
      const injected: File[] = [];
      const visible = { offsetParent: {}, getClientRects: () => [{}] };
      const toast = { ...visible, textContent: 'Your post was sent', hasAttribute: () => false,
        setAttribute: () => {}, querySelectorAll: () => [] };
      const error = { ...visible, textContent: 'Your media file could not be processed' };
      const button = { ...visible, disabled: false, getAttribute: () => null, click: () => {
        expect(attached).toBe(true);
        if (mode !== 'image') expect(processing).toBe(false);
        sent = true;
      } };
      const attachments = { ...visible,
        querySelector: () => attached ? visible : null,
        querySelectorAll: () => {
          if (mode === 'image') return attached ? [visible] : [];
          probes++;
          processing = mode === 'timeout' || probes < 3;
          return processing ? [visible] : [];
        },
      };
      const input: { files?: File[]; dispatchEvent: () => void } = {
        dispatchEvent: () => { attached = true; injected.splice(0, injected.length, ...(input.files ?? [])); },
      };
      const box = { ...visible, focus: () => {}, closest: () => document,
        get innerText() { return text; }, get textContent() { return text; } };
      const document = {
        querySelector: (selector: string) => selector.includes('tweetTextarea') ? box
          : selector.includes('attachments') ? attachments : selector.includes('fileInput') ? input : null,
        querySelectorAll: (selector: string): unknown[] => {
          if (selector.includes('tweetTextarea')) return [box];
          if (selector.includes('tweetButton')) return [button];
          if (selector.includes('alert')) return sent ? [toast] : attached && mode === 'rejected' ? [error] : [];
          if (selector.includes('progressbar')) return [visible];
          return [];
        },
      };
      class DataTransfer {
        files: File[] = [];
        items = { add: (file: File) => this.files.push(file) };
      }
      const page = { goto: async () => {}, wait: async () => {},
        setFileInput: async () => {
          if (mode.startsWith('fallback')) throw new Error('setFileInput not supported');
          attached = true;
        },
        nativeType: async (value: string) => { text = value; },
        evaluate: async (js: string) => runInNewContext(js, {
          document, window: { location: { origin: 'https://x.com' } }, URL,
          setTimeout, DataTransfer, File, Event, atob,
        }),
      } as unknown as IPage;
      try {
        const recipe = loadRecipes().get('opencli:twitter/post')!;
        expect(recipe.inputs?.video).toMatchObject({ type: 'string', required: false });
        const running = executeAdapter('twitter/post', { text: 'Video fixture',
          [mode === 'image' ? 'images' : 'video']: file }, page, undefined, undefined,
        { read: readFileSync, open: file => openSync(file, 'r'), temporaryRoot: dir });
        const checked = running.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
        await vi.runAllTimersAsync();
        const outcome = await checked;
        if (mode === 'rejected' || mode === 'timeout') {
          expect(sent).toBe(false);
          expect(outcome.error?.message).toContain(mode === 'rejected' ? 'could not be processed' : 'timed out');
        } else {
          expect(outcome.error).toBeUndefined();
          expect(outcome.value).toMatchObject([{ status: 'success', text: 'Video fixture' }]);
          expect(sent).toBe(true);
          if (mode.startsWith('fallback')) {
            expect(injected).toHaveLength(1);
            expect(injected[0].type).toBe(mode === 'fallback-mov' ? 'video/quicktime' : 'video/mp4');
            expect(await injected[0].text()).toBe('fixture bytes');
          }
        }
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

  it.each(['format', 'empty', 'oversize', 'mixed'])('rejects invalid X video input before opening the composer (%s)', async mode => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-x-video-input-'));
    const file = path.join(dir, mode === 'format' ? 'clip.webm' : 'clip.mp4');
    await writeFile(file, mode === 'empty' ? '' : 'fixture bytes');
    if (mode === 'oversize') {
      await truncate(file, 100 * 1024 * 1024 + 1);
    }
    const goto = vi.fn();
    const executionStarted = vi.fn();
    try {
      await expect(executeAdapter('twitter/post', { text: 'Fixture', video: file,
        ...(mode === 'mixed' ? { images: 'photo.jpg' } : {}) }, { goto } as unknown as IPage,
      undefined, executionStarted, { read: readFileSync, open: file => openSync(file, 'r') }))
        .rejects.toThrow(mode === 'format' ? 'Unsupported video format' : mode === 'empty'
          ? 'Not a valid video file' : mode === 'oversize' ? '100 MiB' : 'either video or images');
      expect(goto).not.toHaveBeenCalled();
      expect(executionStarted).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['apostrophe', "O'Brien"],
    ['double quote', 'Ann "Annie" Lee'],
    ['backslash', 'back\\slash\\'],
    ['backtick', 'tick`name`'],
    ['template marker', '${name}'],
    ['closing tag', '</script>'],
    ['line separators', 'a\u2028b\u2029c'],
  ])('messages every X conversation and keeps names as plain text (%s)', async (_kind, name) => {
    const names = ['First', name, 'Last'];
    const text = 'Fixture message';
    const delivered: string[] = [];
    let current: string | undefined;
    let draft = '';
    const rows = names.map((user, index) => ({
      innerText: `${user}\nLatest message`,
      getAttribute: () => `dm-conversation-item-${index + 1}`,
      querySelector: () => null,
      closest: () => null,
      scrollIntoView: () => {},
    }));
    const elements: Record<string, unknown> = {
      '[data-testid="DmScrollerContainer"]': { innerText: '' },
      '[data-testid="dmComposerTextInput"]': { focus: () => {} },
      '[data-testid="dmComposerSendButton"]': { click: () => {
        expect(draft).toBe(text);
        delivered.push(current!);
      } },
    };
    const document = {
      querySelectorAll: () => current === undefined ? rows : [],
      querySelector: (selector: string) => current === undefined ? null : elements[selector] ?? null,
      execCommand: (_command: string, _ui: boolean, value: string) => { draft = value; },
    };
    const page = {
      goto: async (url: string) => {
        const id = url.match(/\/messages\/(\d+)$/)?.[1];
        current = id && names[Number(id) - 1];
        draft = '';
      },
      wait: async () => {},
      evaluate: async (js: string) => runInNewContext(js, { document, setTimeout: (run: () => void) => run() }),
    } as unknown as IPage;
    const result = await executeAdapter('twitter/reply-dm', { text, max: 5 }, page);
    expect(delivered).toEqual(names);
    expect(result).toEqual(names.map((user, index) => ({
      index: index + 1, status: 'sent', user, message: `Message sent: ${text}`,
    })));
  });

  type FakeDomSpec = {
    tag: string;
    attrs?: Record<string, string>;
    text?: string;
    children?: FakeDomSpec[];
    onClick?: (el: FakeDomEl) => void;
  };
  type FakeDomEl = {
    tagName: string;
    attrs: Record<string, string>;
    textContent: string;
    innerText: string;
    parentElement: FakeDomEl | null;
    children: FakeDomEl[];
    getAttribute: (name: string) => string | null;
    setAttribute: (name: string, value: string) => void;
    removeAttribute: (name: string) => void;
    matches: (selector: string) => boolean;
    closest: (selector: string) => FakeDomEl | null;
    contains: (node: FakeDomEl | null) => boolean;
    querySelectorAll: (selector: string) => FakeDomEl[];
    querySelector: (selector: string) => FakeDomEl | null;
    click: () => void;
  };
  const buildFakeDom = (spec: FakeDomSpec, parent: FakeDomEl | null = null): FakeDomEl => {
    const matchesSimple = (el: FakeDomEl, raw: string): boolean => {
      const part = raw.trim();
      if (!part) return false;
      const tagMatch = part.match(/^[a-zA-Z0-9-]+/);
      let rest = part;
      if (tagMatch) {
        if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
        rest = part.slice(tagMatch[0].length);
      }
      const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*^$]?=)"([^"]*)")?\]/g;
      let consumed = '';
      for (const m of rest.matchAll(attrRe)) {
        consumed += m[0];
        const actual = el.getAttribute(m[1]);
        if (actual === null) return false;
        if (m[2] === '=') { if (actual !== m[3]) return false; }
        else if (m[2] === '$=') { if (!actual.endsWith(m[3])) return false; }
        else if (m[2] === '^=') { if (!actual.startsWith(m[3])) return false; }
        else if (m[2] === '*=') { if (!actual.includes(m[3])) return false; }
      }
      return consumed === rest;
    };
    const matchesOneSelector = (el: FakeDomEl, selector: string): boolean => {
      const parts = selector.trim().split(/\s+/).filter(Boolean);
      if (!parts.length || !matchesSimple(el, parts[parts.length - 1])) return false;
      let cursor = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cursor && !matchesSimple(cursor, parts[i])) cursor = cursor.parentElement;
        if (!cursor) return false;
        cursor = cursor.parentElement;
      }
      return true;
    };
    const matchesSelector = (el: FakeDomEl, selector: string): boolean =>
      selector.split(',').some(part => matchesOneSelector(el, part));
    const el: FakeDomEl = {
      tagName: spec.tag.toUpperCase(),
      attrs: { ...(spec.attrs ?? {}) },
      textContent: spec.text ?? '',
      innerText: spec.text ?? '',
      parentElement: parent,
      children: [],
      getAttribute(name: string) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name: string, value: string) { this.attrs[name] = value; },
      removeAttribute(name: string) { delete this.attrs[name]; },
      matches(selector: string) { return matchesSelector(this, selector); },
      closest(selector: string) {
        let cur: FakeDomEl | null = this;
        while (cur) {
          if (matchesSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(node: FakeDomEl | null) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelectorAll(selector: string) {
        const found: FakeDomEl[] = [];
        const walk = (node: FakeDomEl) => {
          for (const child of node.children) {
            if (matchesSelector(child, selector)) found.push(child);
            walk(child);
          }
        };
        walk(this);
        return found;
      },
      querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; },
      click() { spec.onClick?.(this); },
    };
    el.children = (spec.children ?? []).map(child => buildFakeDom(child, el));
    if (!spec.text && el.children.length) {
      const joined = el.children.map(child => child.textContent).filter(Boolean).join(' ');
      el.textContent = joined;
      el.innerText = joined;
    }
    return el;
  };

  it('scopes Twitter follow, unfollow, and follow-batch to the target profile button in primaryColumn', async () => {
    const createTwitterPage = (treesByUser: Record<string, () => FakeDomEl>) => {
      let currentDoc: FakeDomEl | null = null;
      return {
        goto: async (url: string) => {
          const user = new URL(url).pathname.replace(/^\/+/, '').toLowerCase();
          currentDoc = treesByUser[user]?.() ?? buildFakeDom({ tag: 'body' });
        },
        wait: async () => {},
        getCookies: async () => [{ name: 'ct0', value: 'fixture-ct0' }],
        evaluate: async (js: string) => {
          const doc = currentDoc!;
          const document = {
            body: doc,
            querySelector: (selector: string) => doc.querySelector(selector),
            querySelectorAll: (selector: string) => doc.querySelectorAll(selector),
          };
          return runInNewContext(js, { document, setTimeout: (run: () => void) => run() });
        },
      } as unknown as IPage;
    };

    const clickedSuspended: string[] = [];
    const suspendedPage = createTwitterPage({
      alice: () => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-testid': 'sidebarColumn' },
            children: [{
              tag: 'button',
              attrs: { 'data-testid': '999-follow', 'aria-label': 'Follow @bob' },
              text: 'Follow',
              onClick: el => {
                clickedSuspended.push('bob');
                el.setAttribute('data-testid', '999-unfollow');
                el.setAttribute('aria-label', 'Following @bob');
              },
            }],
          },
          {
            tag: 'div',
            attrs: { 'data-testid': 'primaryColumn' },
            children: [
              { tag: 'div', attrs: { 'data-testid': 'emptyState' }, text: 'Account suspended' },
              {
                tag: 'div',
                attrs: { 'data-testid': 'UserCell' },
                children: [{
                  tag: 'button',
                  attrs: { 'data-testid': '222-follow', 'aria-label': 'Follow @carol' },
                  text: 'Follow',
                  onClick: el => {
                    clickedSuspended.push('carol');
                    el.setAttribute('data-testid', '222-unfollow');
                    el.setAttribute('aria-label', 'Following @carol');
                  },
                }],
              },
            ],
          },
        ],
      }),
    });
    await expect(executeAdapter('twitter/follow', { username: 'alice' }, suspendedPage)).rejects.toThrow(/unavailable|suspended/i);
    await expect(executeAdapter('twitter/unfollow', { username: 'alice' }, suspendedPage)).rejects.toThrow(/unavailable|suspended/i);
    expect(clickedSuspended).toEqual([]);

    const clickedUnfollow: string[] = [];
    const unfollowPage = createTwitterPage({
      alice: () => {
        const root = buildFakeDom({
          tag: 'body',
          children: [
            {
              tag: 'div',
              attrs: { 'data-testid': 'sidebarColumn' },
              children: [{
                tag: 'button',
                attrs: { 'data-testid': '999-follow', 'aria-label': 'Follow @bob' },
                text: 'Follow',
                onClick: () => { clickedUnfollow.push('bob'); },
              }],
            },
            {
              tag: 'div',
              attrs: { 'data-testid': 'primaryColumn' },
              children: [
                {
                  tag: 'div',
                  attrs: { 'data-testid': 'placementTracking' },
                  children: [{
                    tag: 'button',
                    attrs: { 'data-testid': '111-unfollow', 'aria-label': 'Following @Alice' },
                    text: 'Following',
                    onClick: el => {
                      clickedUnfollow.push('alice-open');
                      const confirm = buildFakeDom({
                        tag: 'button',
                        attrs: { 'data-testid': 'confirmationSheetConfirm' },
                        text: 'Unfollow',
                        onClick: () => {
                          clickedUnfollow.push('alice-confirm');
                          el.setAttribute('data-testid', '111-follow');
                          el.setAttribute('aria-label', 'Follow @Alice');
                          el.textContent = 'Follow';
                        },
                      }, root);
                      root.children.push(confirm);
                    },
                  }],
                },
                {
                  tag: 'div',
                  attrs: { 'data-testid': 'UserCell' },
                  children: [{
                    tag: 'button',
                    attrs: { 'data-testid': '222-follow', 'aria-label': 'Follow @carol' },
                    text: 'Follow',
                    onClick: () => { clickedUnfollow.push('carol'); },
                  }],
                },
              ],
            },
          ],
        });
        return root;
      },
    });
    const unfollowRes = await executeAdapter('twitter/unfollow', { username: 'alice' }, unfollowPage);
    expect(unfollowRes).toEqual([{ status: 'success', message: 'Successfully unfollowed @alice.' }]);
    expect(clickedUnfollow).toEqual(['alice-open', 'alice-confirm']);

    const clickedUnconfirmedUnfollow: string[] = [];
    const unconfirmedUnfollowPage = createTwitterPage({
      alice: () => {
        const root = buildFakeDom({
          tag: 'body',
          children: [
            {
              tag: 'div',
              attrs: { 'data-testid': 'sidebarColumn' },
              children: [{
                tag: 'button',
                attrs: { 'data-testid': '999-follow', 'aria-label': 'Follow @bob' },
                text: 'Follow',
              }],
            },
            {
              tag: 'div',
              attrs: { 'data-testid': 'primaryColumn' },
              children: [{
                tag: 'button',
                attrs: { 'data-testid': '111-unfollow', 'aria-label': 'Following @alice' },
                text: 'Following',
                onClick: () => {
                  clickedUnconfirmedUnfollow.push('alice-open');
                  root.children.push(buildFakeDom({
                    tag: 'button',
                    attrs: { 'data-testid': 'confirmationSheetConfirm' },
                    text: 'Unfollow',
                    onClick: () => { clickedUnconfirmedUnfollow.push('alice-confirm'); },
                  }, root));
                },
              }],
            },
          ],
        });
        return root;
      },
    });
    await expect(executeAdapter('twitter/unfollow', { username: 'alice' }, unconfirmedUnfollowPage)).rejects.toThrow();
    expect(clickedUnconfirmedUnfollow).toEqual(['alice-open', 'alice-confirm']);

    const clickedBatch: string[] = [];
    const batchPage = createTwitterPage({
      alice: () => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-testid': 'sidebarColumn' },
            children: [{
              tag: 'button',
              attrs: { 'data-testid': '999-follow', 'aria-label': 'Follow @bob' },
              text: 'Follow',
              onClick: el => {
                clickedBatch.push('bob-on-alice');
                el.setAttribute('data-testid', '999-unfollow');
                el.setAttribute('aria-label', 'Following @bob');
              },
            }],
          },
          {
            tag: 'div',
            attrs: { 'data-testid': 'primaryColumn' },
            children: [{ tag: 'div', attrs: { 'data-testid': 'emptyState' }, text: 'Account suspended' }],
          },
        ],
      }),
      dave: () => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-testid': 'sidebarColumn' },
            children: [
              {
                tag: 'button',
                attrs: { 'data-testid': '888-unfollow', 'aria-label': 'Following @stranger' },
                text: 'Following',
                onClick: () => { clickedBatch.push('stranger'); },
              },
              {
                tag: 'button',
                attrs: { 'data-testid': '999-follow', 'aria-label': 'Follow @bob' },
                text: 'Follow',
                onClick: () => { clickedBatch.push('bob-on-dave'); },
              },
            ],
          },
          {
            tag: 'div',
            attrs: { 'data-testid': 'primaryColumn' },
            children: [{
              tag: 'div',
              attrs: { 'data-testid': 'placementTracking' },
              children: [{
                tag: 'button',
                attrs: { 'data-testid': '444-follow', 'aria-label': 'Follow @Dave' },
                text: 'Follow',
                onClick: el => {
                  clickedBatch.push('dave');
                  el.setAttribute('data-testid', '444-unfollow');
                  el.setAttribute('aria-label', 'Following @Dave');
                },
              }],
            }],
          },
        ],
      }),
    });
    const batchRes = await executeAdapter('twitter/follow-batch', { usernames: 'alice,dave', 'delay-ms': 0 }, batchPage);
    expect(batchRes).toEqual([
      expect.objectContaining({ username: 'alice', status: 'failed' }),
      { username: 'dave', status: 'success', message: 'Successfully followed @dave.' },
    ]);
    expect(clickedBatch).toEqual(['dave']);

    const clickedNormal: string[] = [];
    const normalFollowPage = createTwitterPage({
      alice: () => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-testid': 'sidebarColumn' },
            children: [{
              tag: 'button',
              attrs: { 'data-testid': '888-unfollow', 'aria-label': 'Following @stranger' },
              text: 'Following',
              onClick: () => { clickedNormal.push('stranger'); },
            }],
          },
          {
            tag: 'div',
            attrs: { 'data-testid': 'primaryColumn' },
            children: [
              {
                tag: 'button',
                attrs: { 'data-testid': '333-follow', 'aria-label': 'Follow @alice_fan' },
                text: 'Follow',
                onClick: () => { clickedNormal.push('alice_fan'); },
              },
              {
                tag: 'button',
                attrs: { 'data-testid': '111-follow', 'aria-label': 'Follow @Alice' },
                text: 'Follow',
                onClick: el => {
                  clickedNormal.push('alice');
                  el.setAttribute('data-testid', '111-unfollow');
                  el.setAttribute('aria-label', 'Following @Alice');
                },
              },
            ],
          },
        ],
      }),
    });
    const normalFollowRes = await executeAdapter('twitter/follow', { username: 'alice' }, normalFollowPage);
    expect(normalFollowRes).toEqual([{ status: 'success', message: 'Successfully followed @alice.' }]);
    expect(clickedNormal).toEqual(['alice']);

    const unconfirmedFollowPage = createTwitterPage({
      alice: () => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-testid': 'sidebarColumn' },
            children: [{
              tag: 'button',
              attrs: { 'data-testid': '888-unfollow', 'aria-label': 'Following @stranger' },
              text: 'Following',
            }],
          },
          {
            tag: 'div',
            attrs: { 'data-testid': 'primaryColumn' },
            children: [{
              tag: 'button',
              attrs: { 'data-testid': '111-follow', 'aria-label': 'Follow @alice' },
              text: 'Follow',
            }],
          },
        ],
      }),
    });
    await expect(executeAdapter('twitter/follow', { username: 'alice' }, unconfirmedFollowPage)).rejects.toThrow();
  });

  it('scopes TikTok follow and unfollow to the target profile header and respects Requested state', async () => {
    const createTikTokPage = (treeFactory: () => FakeDomEl) => {
      let currentDoc: FakeDomEl | null = null;
      return {
        goto: async () => { currentDoc = treeFactory(); },
        wait: async () => {},
        evaluate: async (js: string) => {
          const doc = currentDoc!;
          let now = 1_700_000_000_000;
          const document = {
            cookie: 'sessionid=fixture-session',
            body: doc,
            querySelector: (selector: string) => doc.querySelector(selector),
            querySelectorAll: (selector: string) => doc.querySelectorAll(selector),
          };
          const FakeDate = Object.assign((...args: ConstructorParameters<typeof Date>) => new Date(...args), {
            now: () => now,
          });
          return runInNewContext(js, {
            document,
            Date: FakeDate,
            setTimeout: (run: () => void, ms = 0) => {
              now += Math.max(Number(ms) || 0, 1);
              run();
            },
          });
        },
      } as unknown as IPage;
    };

    for (const label of ['Requested', '已申请']) {
      const clickedRequested: string[] = [];
      const requestedPage = createTikTokPage(() => buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { 'data-e2e': 'user-page' },
            children: [
              {
                tag: 'header',
                attrs: { 'data-e2e': 'user-page-header' },
                children: [
                  { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
                  { tag: 'button', attrs: { 'data-e2e': 'follow-button' }, text: label, onClick: () => { clickedRequested.push('alice'); } },
                ],
              },
              {
                tag: 'section',
                attrs: { 'data-e2e': 'suggest-accounts' },
                children: [{
                  tag: 'div',
                  attrs: { 'data-e2e': 'user-card' },
                  children: [
                    { tag: 'a', attrs: { href: '/@bob' }, text: '@bob' },
                    {
                      tag: 'button',
                      text: 'Follow',
                      onClick: el => {
                        clickedRequested.push('bob');
                        el.textContent = 'Following';
                      },
                    },
                  ],
                }],
              },
            ],
          },
        ],
      }));
      const requestedRes = await executeAdapter('tiktok/follow', { username: 'alice' }, requestedPage);
      expect(requestedRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'already-following' }]);
      expect(clickedRequested).toEqual([]);
    }

    const clickedNotFollowing: string[] = [];
    const notFollowingPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [
        {
          tag: 'nav',
          children: [{
            tag: 'button',
            text: 'Following',
            onClick: el => {
              clickedNotFollowing.push('nav-following');
              el.textContent = 'Follow';
            },
          }],
        },
        {
          tag: 'aside',
          attrs: { 'data-e2e': 'suggest-accounts' },
          children: [{
            tag: 'div',
            attrs: { 'data-e2e': 'user-card' },
            children: [
              { tag: 'a', attrs: { href: '/@carol' }, text: '@carol' },
              {
                tag: 'button',
                text: 'Following',
                onClick: el => {
                  clickedNotFollowing.push('carol');
                  el.textContent = 'Follow';
                },
              },
            ],
          }],
        },
        {
          tag: 'div',
          attrs: { 'data-e2e': 'user-page' },
          children: [{
            tag: 'header',
            attrs: { 'data-e2e': 'user-page-header' },
            children: [
              { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
              { tag: 'button', attrs: { 'data-e2e': 'follow-button' }, text: 'Follow', onClick: () => { clickedNotFollowing.push('alice'); } },
            ],
          }],
        },
      ],
    }));
    const notFollowingRes = await executeAdapter('tiktok/unfollow', { username: 'alice' }, notFollowingPage);
    expect(notFollowingRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'already-not-following' }]);
    expect(clickedNotFollowing).toEqual([]);

    const clickedNormalFollow: string[] = [];
    const normalTikTokFollowPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [
        { tag: 'nav', children: [{ tag: 'button', text: 'Following' }] },
        {
          tag: 'aside',
          attrs: { 'data-e2e': 'suggest-accounts' },
          children: [{
            tag: 'button',
            text: 'Follow',
            onClick: () => { clickedNormalFollow.push('bob'); },
          }],
        },
        {
          tag: 'div',
          attrs: { 'data-e2e': 'user-page' },
          children: [{
            tag: 'div',
            children: [
              { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'Alice' },
              {
                tag: 'button',
                attrs: { 'data-e2e': 'follow-button' },
                text: 'Follow',
                onClick: el => {
                  clickedNormalFollow.push('alice');
                  el.textContent = 'Following';
                },
              },
            ],
          }],
        },
      ],
    }));
    const normalTikTokFollowRes = await executeAdapter('tiktok/follow', { username: 'alice' }, normalTikTokFollowPage);
    expect(normalTikTokFollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'followed' }]);
    expect(clickedNormalFollow).toEqual(['alice']);

    const clickedPrivateFollow: string[] = [];
    const privateTikTokFollowPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [{
        tag: 'div',
        attrs: { 'data-e2e': 'user-page' },
        children: [{
          tag: 'header',
          attrs: { 'data-e2e': 'user-page-header' },
          children: [
            { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
            {
              tag: 'button',
              attrs: { 'data-e2e': 'follow-button' },
              text: 'Follow',
              onClick: el => {
                clickedPrivateFollow.push('alice');
                el.textContent = 'Requested';
              },
            },
          ],
        }],
      }],
    }));
    const privateTikTokFollowRes = await executeAdapter('tiktok/follow', { username: 'alice' }, privateTikTokFollowPage);
    expect(privateTikTokFollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'followed' }]);
    expect(clickedPrivateFollow).toEqual(['alice']);

    const clickedNormalUnfollow: string[] = [];
    const normalTikTokUnfollowPage = createTikTokPage(() => {
      const root = buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'aside',
            attrs: { 'data-e2e': 'suggest-accounts' },
            children: [
              { tag: 'button', text: 'Follow', onClick: () => { clickedNormalUnfollow.push('bob'); } },
              { tag: 'button', text: 'Following', onClick: () => { clickedNormalUnfollow.push('carol'); } },
            ],
          },
          {
            tag: 'div',
            attrs: { 'data-e2e': 'user-page' },
            children: [{
              tag: 'header',
              attrs: { 'data-e2e': 'user-page-header' },
              children: [
                { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
                {
                  tag: 'button',
                  attrs: { 'data-e2e': 'follow-button' },
                  text: 'Following',
                  onClick: el => {
                    clickedNormalUnfollow.push('alice-open');
                    const dialog = buildFakeDom({
                      tag: 'div',
                      attrs: { role: 'dialog' },
                      children: [{
                        tag: 'button',
                        text: 'Unfollow',
                        onClick: () => {
                          clickedNormalUnfollow.push('alice-confirm');
                          el.textContent = 'Follow';
                        },
                      }],
                    }, root);
                    root.children.push(dialog);
                  },
                },
              ],
            }],
          },
        ],
      });
      return root;
    });
    const normalTikTokUnfollowRes = await executeAdapter('tiktok/unfollow', { username: 'alice' }, normalTikTokUnfollowPage);
    expect(normalTikTokUnfollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'unfollowed' }]);
    expect(clickedNormalUnfollow).toEqual(['alice-open', 'alice-confirm']);

    const clickedMissing: string[] = [];
    const missingTikTokPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [
        {
          tag: 'div',
          attrs: { 'data-e2e': 'user-page' },
          children: [
            { tag: 'div', attrs: { 'data-e2e': 'user-page-error' }, text: "Couldn't find this account" },
            {
              tag: 'section',
              attrs: { 'data-e2e': 'suggest-accounts' },
              children: [
                { tag: 'button', text: 'Follow', onClick: () => { clickedMissing.push('bob'); } },
                { tag: 'button', text: 'Following', onClick: () => { clickedMissing.push('carol'); } },
              ],
            },
          ],
        },
      ],
    }));
    await expect(executeAdapter('tiktok/follow', { username: 'alice' }, missingTikTokPage)).rejects.toThrow(/unavailable|find this account/i);
    await expect(executeAdapter('tiktok/unfollow', { username: 'alice' }, missingTikTokPage)).rejects.toThrow(/unavailable|find this account/i);
    expect(clickedMissing).toEqual([]);

    const clickedWrongProfile: string[] = [];
    const wrongProfileTikTokPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [{
        tag: 'div',
        attrs: { 'data-e2e': 'user-page' },
        children: [{
          tag: 'header',
          attrs: { 'data-e2e': 'user-page-header' },
          children: [
            { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'otheruser' },
            { tag: 'button', attrs: { 'data-e2e': 'follow-button' }, text: 'Follow', onClick: () => { clickedWrongProfile.push('otheruser'); } },
          ],
        }],
      }],
    }));
    await expect(executeAdapter('tiktok/follow', { username: 'alice' }, wrongProfileTikTokPage)).rejects.toThrow(/not found/i);
    expect(clickedWrongProfile).toEqual([]);

    const unconfirmedTikTokFollowPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [
        { tag: 'nav', children: [{ tag: 'button', text: 'Following' }] },
        {
          tag: 'div',
          attrs: { 'data-e2e': 'user-page' },
          children: [{
            tag: 'header',
            attrs: { 'data-e2e': 'user-page-header' },
            children: [
              { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
              { tag: 'button', attrs: { 'data-e2e': 'follow-button' }, text: 'Follow' },
            ],
          }],
        },
      ],
    }));
    await expect(executeAdapter('tiktok/follow', { username: 'alice' }, unconfirmedTikTokFollowPage)).rejects.toThrow(/STATE_VERIFY_FAIL/);

    const clickedSiblingFollow: string[] = [];
    const siblingFollowPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [{
        tag: 'div',
        attrs: { 'data-e2e': 'user-page' },
        children: [
          {
            tag: 'div',
            children: [
              {
                tag: 'div',
                children: [
                  { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
                  { tag: 'button', text: 'Share', onClick: () => { clickedSiblingFollow.push('share'); } },
                  { tag: 'button', text: 'More', onClick: () => { clickedSiblingFollow.push('more'); } },
                ],
              },
              {
                tag: 'div',
                children: [{
                  tag: 'button',
                  attrs: { 'data-e2e': 'follow-button' },
                  text: 'Follow',
                  onClick: el => {
                    clickedSiblingFollow.push('alice');
                    el.textContent = 'Following';
                  },
                }],
              },
            ],
          },
          {
            tag: 'section',
            attrs: { 'data-e2e': 'suggest-accounts' },
            children: [{
              tag: 'button',
              text: 'Follow',
              onClick: () => { clickedSiblingFollow.push('bob'); },
            }],
          },
        ],
      }],
    }));
    const siblingFollowRes = await executeAdapter('tiktok/follow', { username: 'alice' }, siblingFollowPage);
    expect(siblingFollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'followed' }]);
    expect(clickedSiblingFollow).toEqual(['alice']);

    const clickedSiblingUnfollow: string[] = [];
    const siblingUnfollowPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [{
        tag: 'div',
        attrs: { 'data-e2e': 'user-page' },
        children: [
          {
            tag: 'div',
            children: [
              {
                tag: 'div',
                children: [
                  { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
                  { tag: 'button', text: 'Share', onClick: () => { clickedSiblingUnfollow.push('share'); } },
                  { tag: 'button', text: 'More', onClick: () => { clickedSiblingUnfollow.push('more'); } },
                ],
              },
              {
                tag: 'div',
                children: [{
                  tag: 'button',
                  text: 'Following',
                  onClick: el => {
                    clickedSiblingUnfollow.push('alice');
                    el.textContent = 'Follow';
                  },
                }],
              },
            ],
          },
          {
            tag: 'section',
            attrs: { 'data-e2e': 'suggest-accounts' },
            children: [{
              tag: 'button',
              text: 'Following',
              onClick: () => { clickedSiblingUnfollow.push('carol'); },
            }],
          },
        ],
      }],
    }));
    const siblingUnfollowRes = await executeAdapter('tiktok/unfollow', { username: 'alice' }, siblingUnfollowPage);
    expect(siblingUnfollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'unfollowed' }]);
    expect(clickedSiblingUnfollow).toEqual(['alice']);

    const clickedShareOnlyMissing: string[] = [];
    const shareOnlyMissingPage = createTikTokPage(() => buildFakeDom({
      tag: 'body',
      children: [{
        tag: 'div',
        attrs: { 'data-e2e': 'user-page' },
        children: [
          {
            tag: 'div',
            children: [
              { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
              { tag: 'button', text: 'Share', onClick: () => { clickedShareOnlyMissing.push('share'); } },
              { tag: 'button', text: 'More', onClick: () => { clickedShareOnlyMissing.push('more'); } },
            ],
          },
          {
            tag: 'section',
            attrs: { 'data-e2e': 'suggest-accounts' },
            children: [{
              tag: 'button',
              text: 'Follow',
              onClick: () => { clickedShareOnlyMissing.push('bob'); },
            }],
          },
        ],
      }],
    }));
    await expect(executeAdapter('tiktok/follow', { username: 'alice' }, shareOnlyMissingPage)).rejects.toThrow(/BUTTON_NOT_FOUND/);
    expect(clickedShareOnlyMissing).toEqual([]);

    const clickedMultiDialogUnfollow: string[] = [];
    const multiDialogUnfollowPage = createTikTokPage(() => {
      const root = buildFakeDom({
        tag: 'body',
        children: [
          {
            tag: 'div',
            attrs: { role: 'dialog' },
            children: [{
              tag: 'button',
              text: 'Close',
              onClick: () => { clickedMultiDialogUnfollow.push('unrelated-close'); },
            }],
          },
          {
            tag: 'div',
            attrs: { 'data-e2e': 'user-page' },
            children: [{
              tag: 'header',
              attrs: { 'data-e2e': 'user-page-header' },
              children: [
                { tag: 'h1', attrs: { 'data-e2e': 'user-title' }, text: 'alice' },
                {
                  tag: 'button',
                  attrs: { 'data-e2e': 'follow-button' },
                  text: 'Following',
                  onClick: el => {
                    clickedMultiDialogUnfollow.push('alice-open');
                    root.children.push(buildFakeDom({
                      tag: 'div',
                      attrs: { role: 'dialog' },
                      children: [{
                        tag: 'button',
                        text: 'Unfollow',
                        onClick: () => {
                          clickedMultiDialogUnfollow.push('alice-confirm');
                          el.textContent = 'Follow';
                        },
                      }],
                    }, root));
                  },
                },
              ],
            }],
          },
        ],
      });
      return root;
    });
    const multiDialogUnfollowRes = await executeAdapter('tiktok/unfollow', { username: 'alice' }, multiDialogUnfollowPage);
    expect(multiDialogUnfollowRes).toEqual([{ username: 'alice', url: 'https://www.tiktok.com/@alice', result: 'unfollowed' }]);
    expect(clickedMultiDialogUnfollow).toEqual(['alice-open', 'alice-confirm']);
  });

  function createFakeBilibiliPage(
    searchResults: Array<{ mid: number | string; uname: string }>,
    initialRelations: Record<string, number> = {},
  ) {
    const relations = new Map<string, number>(Object.entries(initialRelations));
    const writes: Array<{ url: string; params: Record<string, string> }> = [];
    let searchCalls = 0;
    const fakeFetch = async (url: string, init?: { method?: string; body?: string }) => {
      const parsed = new URL(url);
      let payload: unknown;
      if (parsed.pathname === '/x/web-interface/nav') {
        payload = {
          code: 0,
          data: {
            mid: 999,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        };
      } else if (parsed.pathname === '/x/web-interface/wbi/search/type') {
        searchCalls += 1;
        payload = { code: 0, data: { result: searchResults } };
      } else if (parsed.pathname === '/x/relation') {
        const fid = parsed.searchParams.get('fid') ?? '';
        payload = { code: 0, data: { attribute: relations.get(fid) ?? 0 } };
      } else if (parsed.pathname === '/x/relation/modify' && init?.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(init.body ?? ''));
        writes.push({ url: parsed.pathname, params });
        relations.set(params.fid, params.act === '1' ? 2 : 0);
        payload = { code: 0, data: {} };
      } else if (parsed.pathname === '/x/web-interface/view') {
        payload = { code: 0, data: { aid: 12345 } };
      } else if (parsed.pathname === '/x/v2/reply/add' && init?.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(init.body ?? ''));
        writes.push({ url: parsed.pathname, params });
        payload = { code: 0, data: { rpid: 55555 } };
      } else if (parsed.pathname === '/x/relation/followings') {
        payload = { code: 0, data: { total: 0, list: [] } };
      } else {
        throw new Error(`Unexpected fake Bilibili URL: ${url}`);
      }
      const text = JSON.stringify(payload);
      return { status: 200, json: async () => payload, text: async () => text };
    };
    const evaluateInFakeBilibili = async (js: string) => {
      const fn = runInNewContext(`(${js})`, {
        fetch: fakeFetch,
        document: { cookie: 'bili_jct=testcsrf' },
        URLSearchParams,
      }) as () => Promise<unknown>;
      return await fn();
    };
    const page = {
      goto: async () => {},
      wait: async () => {},
      evaluate: evaluateInFakeBilibili,
    } as unknown as IPage;
    const runtimeCall = async (request: BrowserControlRequest) => {
      if (request.action === 'open' || request.action === 'navigate') {
        return { ok: true, action: request.action, data: { targetId: 'bili-tab' } };
      }
      if (request.action === 'act' && request.request?.kind === 'evaluate') {
        const fn = request.request.fn ?? '';
        if (fn.includes('MutationObserver')) {
          return { ok: true, action: request.action, data: { result: true } };
        }
        const run = runInNewContext(fn, {
          fetch: fakeFetch,
          document: { cookie: 'bili_jct=testcsrf' },
          URLSearchParams,
        }) as () => Promise<unknown>;
        return { ok: true, action: request.action, data: { result: await run() } };
      }
      return { ok: true, action: request.action, data: {} };
    };
    return { page, runtimeCall, writes, getSearchCalls: () => searchCalls };
  }

  it('requires exact Bilibili username match for follow, unfollow, and comment mentions', async () => {
    const fixture = createFakeBilibiliPage([
      { mid: 666, uname: '<em class="keyword">小明</em>的搬运号' },
      { mid: 100, uname: '<em class="keyword">小明</em>' },
    ]);

    const followed = await executeAdapter('bilibili/follow', { target: '小明' }, fixture.page);
    expect(followed).toEqual([
      { mid: '100', name: '小明', status: 'followed', url: 'https://space.bilibili.com/100' },
    ]);
    expect(fixture.writes).toEqual([
      { url: '/x/relation/modify', params: { fid: '100', act: '1', re_src: '11', csrf: 'testcsrf' } },
    ]);

    const alreadyFollowing = await executeAdapter('bilibili/follow', { target: '小明' }, fixture.page);
    expect(alreadyFollowing).toEqual([
      { mid: '100', name: '小明', status: 'already-following', url: 'https://space.bilibili.com/100' },
    ]);

    const unfollowed = await executeAdapter('bilibili/unfollow', { target: '小明' }, fixture.page);
    expect(unfollowed).toEqual([
      { mid: '100', name: '小明', status: 'unfollowed', url: 'https://space.bilibili.com/100' },
    ]);
    expect(fixture.writes.at(-1)).toEqual({
      url: '/x/relation/modify',
      params: { fid: '100', act: '2', re_src: '11', csrf: 'testcsrf' },
    });

    const notFollowing = await executeAdapter('bilibili/unfollow', { target: '小明' }, fixture.page);
    expect(notFollowing).toEqual([
      { mid: '100', name: '小明', status: 'not-following', url: 'https://space.bilibili.com/100' },
    ]);

    const commented = await executeAdapter(
      'bilibili/comment',
      { bvid: 'BV1xx411c7mD', message: '你好 @小明', execute: true },
      fixture.page,
    );
    expect(commented).toEqual([
      {
        rpid: '55555',
        bvid: 'BV1xx411c7mD',
        oid: '12345',
        message: '你好 @小明',
        mentions: '小明 (100)',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD#reply55555',
      },
    ]);
    expect(fixture.writes.at(-1)).toEqual({
      url: '/x/v2/reply/add',
      params: {
        oid: '12345',
        type: '1',
        message: '你好 @小明',
        plat: '1',
        at_name_to_mid: JSON.stringify({ 小明: 100 }),
        csrf: 'testcsrf',
      },
    });
  });

  it('rejects non-exact Bilibili username search matches and lists candidates', async () => {
    const fixture = createFakeBilibiliPage(
      [
        { mid: 666, uname: '<em class="keyword">小明</em>的搬运号' },
        { mid: 777, uname: '<em class="keyword">小明</em>官方' },
      ],
      { '666': 2 },
    );

    await expect(executeAdapter('bilibili/follow', { target: '小明' }, fixture.page))
      .rejects.toThrow(/小明的搬运号 \(666\).*小明官方 \(777\)/);
    await expect(executeAdapter('bilibili/unfollow', { target: '小明' }, fixture.page))
      .rejects.toThrow(/小明的搬运号 \(666\).*小明官方 \(777\)/);
    await expect(
      executeAdapter('bilibili/comment', { bvid: 'BV1xx411c7mD', message: '你好 @小明', execute: true }, fixture.page),
    ).rejects.toThrow(/小明的搬运号 \(666\).*小明官方 \(777\)/);
    await expect(executeAdapter('bilibili/following', { uid: '小明' }, fixture.page))
      .rejects.toThrow(/小明的搬运号 \(666\).*小明官方 \(777\)/);
    expect(fixture.writes).toEqual([]);
  });

  it('keeps numeric UID and space URL paths bypassing Bilibili user search', async () => {
    const fixture = createFakeBilibiliPage([]);

    const followed = await executeAdapter('bilibili/follow', { target: '100' }, fixture.page);
    expect(followed).toEqual([
      { mid: '100', name: '', status: 'followed', url: 'https://space.bilibili.com/100' },
    ]);

    const unfollowed = await executeAdapter(
      'bilibili/unfollow',
      { target: 'https://space.bilibili.com/100' },
      fixture.page,
    );
    expect(unfollowed).toEqual([
      { mid: '100', name: '', status: 'unfollowed', url: 'https://space.bilibili.com/100' },
    ]);

    const commented = await executeAdapter(
      'bilibili/comment',
      { bvid: 'BV1xx411c7mD', message: '你好 @100', execute: true },
      fixture.page,
    );
    expect(commented).toEqual([
      {
        rpid: '55555',
        bvid: 'BV1xx411c7mD',
        oid: '12345',
        message: '你好 @100',
        mentions: '100',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD#reply55555',
      },
    ]);
    expect(fixture.getSearchCalls()).toBe(0);

    const plainComment = await executeAdapter(
      'bilibili/comment',
      { bvid: 'BV1xx411c7mD', message: '你好 @不存在的人', execute: true },
      fixture.page,
    );
    expect(plainComment).toEqual([
      {
        rpid: '55555',
        bvid: 'BV1xx411c7mD',
        oid: '12345',
        message: '你好 @不存在的人',
        mentions: '',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD#reply55555',
      },
    ]);
    expect(fixture.writes.at(-1)?.params.at_name_to_mid).toBeUndefined();
  });

  it('does not suspend Bilibili recipes on username disambiguation errors and allows UID retry via MCP', async () => {
    const fixture = createFakeBilibiliPage([
      { mid: 666, uname: '<em class="keyword">小明</em>的搬运号' },
      { mid: 777, uname: '<em class="keyword">小明</em>官方' },
    ]);
    const saved = new Map<string, Recipe>();
    let version = 0;
    const connect = async () => {
      const server = createBrowserMcpServer({
        getRuntime: () => ({ call: fixture.runtimeCall }),
        getUserRecipes: async () => ({
          version: `bilibili-disambiguation-${version}`,
          recipes: saved,
          siteGuides: new Map(),
        }),
        saveUserRecipe: async ({ recipe }) => {
          const parsed = RecipeSchema.parse(recipe);
          saved.set(parsed.id, parsed);
          version += 1;
          return { ok: true };
        },
      });
      const client = new Client({ name: 'bilibili-disambiguation', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      return { server, client };
    };
    const run = async (client: Client, recipeId: string, inputs: Record<string, unknown>) => {
      const response = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'browser', args: { action: 'recipe', recipeId, inputs } },
      });
      return JSON.parse((response.content as Array<{ text: string }>)[0].text);
    };

    const first = await connect();
    try {
      const ambiguousFollow = await run(first.client, 'opencli:bilibili/follow', { target: '小明' });
      expect(ambiguousFollow).toMatchObject({ ok: false, failureKind: 'input' });
      expect(ambiguousFollow.message).toMatch(/小明的搬运号 \(666\).*小明官方 \(777\)/);
      expect(saved.size).toBe(0);
      expect(fixture.writes).toEqual([]);

      const retriedFollow = await run(first.client, 'opencli:bilibili/follow', { target: '666' });
      expect(retriedFollow).toMatchObject({
        ok: true,
        output: [{ mid: '666', name: '', status: 'followed', url: 'https://space.bilibili.com/666' }],
      });
      expect(saved.size).toBe(0);

      const ambiguousComment = await run(first.client, 'opencli:bilibili/comment', {
        bvid: 'BV1xx411c7mD',
        message: '你好 @小明',
        execute: true,
      });
      expect(ambiguousComment).toMatchObject({ ok: false, failureKind: 'input' });
      expect(ambiguousComment.message).toMatch(/小明的搬运号 \(666\).*小明官方 \(777\)/);
      expect(saved.size).toBe(0);

      const retriedComment = await run(first.client, 'opencli:bilibili/comment', {
        bvid: 'BV1xx411c7mD',
        message: '你好 @666',
        execute: true,
      });
      expect(retriedComment).toMatchObject({
        ok: true,
        output: [
          {
            rpid: '55555',
            bvid: 'BV1xx411c7mD',
            oid: '12345',
            message: '你好 @666',
            mentions: '666',
            url: 'https://www.bilibili.com/video/BV1xx411c7mD#reply55555',
          },
        ],
      });
      expect(saved.size).toBe(0);
    } finally {
      await first.client.close();
      await first.server.close();
    }

    const next = await connect();
    try {
      const nextSessionUnfollow = await run(next.client, 'opencli:bilibili/unfollow', { target: '666' });
      expect(nextSessionUnfollow).toMatchObject({
        ok: true,
        output: [{ mid: '666', name: '', status: 'unfollowed', url: 'https://space.bilibili.com/666' }],
      });
      const nextSessionFollow = await run(next.client, 'opencli:bilibili/follow', { target: '666' });
      expect(nextSessionFollow).toMatchObject({
        ok: true,
        output: [{ mid: '666', name: '', status: 'followed', url: 'https://space.bilibili.com/666' }],
      });
      expect(saved.size).toBe(0);
    } finally {
      await next.client.close();
      await next.server.close();
    }
  });

  it('sorts finite numbers numerically in pipeline sort while preserving string and mixed handling', async () => {
    const losers = await stepSort(null, { by: 'sort_change' }, [
      { symbol: 'A', sort_change: -0.01 },
      { symbol: 'B', sort_change: -35.2 },
      { symbol: 'C', sort_change: -9 },
      { symbol: 'D', sort_change: -2.5 },
      { symbol: 'E', sort_change: 4.2 },
    ], {}) as Array<{ symbol: string; sort_change: number }>;
    expect(losers.slice(0, 3).map(row => row.sort_change)).toEqual([-35.2, -9, -2.5]);

    const gainers = await stepSort(null, { by: 'sort_change', order: 'desc' }, [
      { symbol: 'A', sort_change: 12.15 },
      { symbol: 'B', sort_change: 12.9 },
      { symbol: 'C', sort_change: 12.3 },
    ], {}) as Array<{ symbol: string; sort_change: number }>;
    expect(gainers.map(row => row.sort_change)).toEqual([12.9, 12.3, 12.15]);

    const strings = await stepSort(null, { by: 'label' }, [
      { label: 'item10' },
      { label: 'item2' },
      { label: 'item1' },
    ], {}) as Array<{ label: string }>;
    expect(strings.map(row => row.label)).toEqual(['item1', 'item2', 'item10']);

    const nodes = await stepSort(null, { by: 'topics', order: 'desc' }, [
      { name: 'small', topics: 5 },
      { name: 'large', topics: 120 },
      { name: 'mid', topics: 42 },
      { name: 'empty', topics: 0 },
    ], {}) as Array<{ topics: number }>;
    expect(nodes.map(row => row.topics)).toEqual([120, 42, 5, 0]);

    const mixed = await stepSort(null, { by: 'value' }, [
      { id: 'n1', value: -2.5 },
      { id: 'null', value: null },
      { id: 'undef', value: undefined },
      { id: 'nan', value: Number.NaN },
      { id: 'n2', value: -35.2 },
    ], {}) as Array<{ id: string }>;
    expect(mixed).toHaveLength(5);
    expect(new Set(mixed.map(row => row.id))).toEqual(new Set(['n1', 'null', 'undef', 'nan', 'n2']));

    const numbersWithEmpty = await stepSort(null, { by: 'value' }, [
      { id: 'n1', value: -2.5 },
      { id: 'null', value: null },
      { id: 'n2', value: -35.2 },
      { id: 'undef', value: undefined },
    ], {}) as Array<{ id: string; value: number | null | undefined }>;
    expect(numbersWithEmpty.slice(2).map(row => row.value)).toEqual([-35.2, -2.5]);

    const mixedOrderA = await stepSort(null, { by: 'value' }, [
      { value: 12.9 },
      { value: '12.10' },
      { value: 12.15 },
    ], {}) as Array<{ value: number | string }>;
    const mixedOrderB = await stepSort(null, { by: 'value' }, [
      { value: 12.15 },
      { value: 12.9 },
      { value: '12.10' },
    ], {}) as Array<{ value: number | string }>;
    expect(mixedOrderA.map(row => row.value)).toEqual([12.9, '12.10', 12.15]);
    expect(mixedOrderB.map(row => row.value)).toEqual(mixedOrderA.map(row => row.value));

    const mixedDescA = await stepSort(null, { by: 'value', order: 'desc' }, [
      { value: 12.9 },
      { value: '12.10' },
      { value: 12.15 },
    ], {}) as Array<{ value: number | string }>;
    const mixedDescB = await stepSort(null, { by: 'value', order: 'desc' }, [
      { value: 12.15 },
      { value: 12.9 },
      { value: '12.10' },
    ], {}) as Array<{ value: number | string }>;
    expect(mixedDescA.map(row => row.value)).toEqual([12.15, '12.10', 12.9]);
    expect(mixedDescB.map(row => row.value)).toEqual(mixedDescA.map(row => row.value));

    const binanceFixture = [
      { symbol: 'SMALLDROP', lastPrice: '1', priceChangePercent: '-0.01', quoteVolume: '100' },
      { symbol: 'BIGDROP', lastPrice: '2', priceChangePercent: '-35.2', quoteVolume: '200' },
      { symbol: 'MIDDROP', lastPrice: '3', priceChangePercent: '-9', quoteVolume: '300' },
      { symbol: 'LOWDROP', lastPrice: '4', priceChangePercent: '-2.5', quoteVolume: '400' },
      { symbol: 'GAIN15', lastPrice: '5', priceChangePercent: '12.15', quoteVolume: '500' },
      { symbol: 'GAIN90', lastPrice: '6', priceChangePercent: '12.9', quoteVolume: '600' },
      { symbol: 'GAIN30', lastPrice: '7', priceChangePercent: '12.3', quoteVolume: '700' },
    ];
    const v2exFixture = [
      { name: 'small', title: 'Small', topics: 5, stars: 1 },
      { name: 'large', title: 'Large', topics: 120, stars: 3 },
      { name: 'mid', title: 'Mid', topics: 42, stars: 2 },
      { name: 'empty', title: 'Empty', topics: 0, stars: 0 },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      const body = url.includes('v2ex.com') ? v2exFixture : binanceFixture;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const binanceLosers = await executeAdapter('binance/losers', { limit: 3 }, {} as IPage) as Array<{ symbol: string }>;
    expect(binanceLosers.map(row => row.symbol)).toEqual(['BIGDROP', 'MIDDROP', 'LOWDROP']);

    const binanceGainers = await executeAdapter('binance/gainers', { limit: 3 }, {} as IPage) as Array<{ symbol: string }>;
    expect(binanceGainers.map(row => row.symbol)).toEqual(['GAIN90', 'GAIN30', 'GAIN15']);

    const v2exNodes = await executeAdapter('v2ex/nodes', { limit: 3 }, {} as IPage) as Array<{ name: string; topics: number }>;
    expect(v2exNodes.map(row => [row.name, row.topics])).toEqual([['large', 120], ['mid', 42], ['small', 5]]);
  });

  it('preserves mapped fields across the second map step in binance 24hr recipes', async () => {
    const ticker24hrFixture = [
      {
        symbol: 'BTCUSDT',
        lastPrice: '95000.50',
        priceChangePercent: '4.25',
        highPrice: '96200.00',
        lowPrice: '91000.00',
        volume: '12345.6',
        quoteVolume: '1150000000.00',
        count: 987654,
      },
      {
        symbol: 'ETHUSDT',
        lastPrice: '3400.20',
        priceChangePercent: '-12.80',
        highPrice: '3900.00',
        lowPrice: '3350.00',
        volume: '54321.0',
        quoteVolume: '185000000.00',
        count: 456789,
      },
      {
        symbol: 'SOLUSDT',
        lastPrice: '210.75',
        priceChangePercent: '18.60',
        highPrice: '215.00',
        lowPrice: '175.50',
        volume: '999999.0',
        quoteVolume: '210000000.00',
        count: 321000,
      },
      {
        symbol: 'DOGEUSDT',
        lastPrice: '0.32',
        priceChangePercent: '-25.40',
        highPrice: '0.43',
        lowPrice: '0.31',
        volume: '8888888.0',
        quoteVolume: '2844444.00',
        count: 112233,
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(ticker24hrFixture), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const losers = await executeAdapter('binance/losers', { limit: 2 }, {} as IPage);
    expect(losers).toEqual([
      { rank: 1, symbol: 'DOGEUSDT', price: '0.32', change_24h: '-25.40', volume: '2844444.00' },
      { rank: 2, symbol: 'ETHUSDT', price: '3400.20', change_24h: '-12.80', volume: '185000000.00' },
    ]);

    const gainers = await executeAdapter('binance/gainers', { limit: 2 }, {} as IPage);
    expect(gainers).toEqual([
      { rank: 1, symbol: 'SOLUSDT', price: '210.75', change_24h: '18.60', volume: '210000000.00' },
      { rank: 2, symbol: 'BTCUSDT', price: '95000.50', change_24h: '4.25', volume: '1150000000.00' },
    ]);

    const top = await executeAdapter('binance/top', { limit: 2 }, {} as IPage);
    expect(top).toEqual([
      { rank: 1, symbol: 'BTCUSDT', price: '95000.50', change_24h: '4.25', high: '96200.00', low: '91000.00', volume: '1150000000.00' },
      { rank: 2, symbol: 'SOLUSDT', price: '210.75', change_24h: '18.60', high: '215.00', low: '175.50', volume: '210000000.00' },
    ]);

    const ticker = await executeAdapter('binance/ticker', { limit: 2 }, {} as IPage);
    expect(ticker).toEqual([
      {
        symbol: 'BTCUSDT',
        price: '95000.50',
        change_pct: '4.25',
        high: '96200.00',
        low: '91000.00',
        volume: '12345.6',
        quote_vol: '1150000000.00',
        trades: 987654,
      },
      {
        symbol: 'SOLUSDT',
        price: '210.75',
        change_pct: '18.60',
        high: '215.00',
        low: '175.50',
        volume: '999999.0',
        quote_vol: '210000000.00',
        trades: 321000,
      },
    ]);
  });

  it('rejects jimeng/generate when model is specified and generates normally when omitted', async () => {
    const createFakeJimengPage = () => {
      const gotos: string[] = [];
      let clicks = 0;
      let insertedPrompt = '';
      const document = {
        querySelectorAll: (selector: string) => {
          if (selector === '[contenteditable="true"]') return [{ focus: () => {} }];
          if (selector.includes('dreamina-sign')) {
            return clicks > 0 ? [{ src: 'https://example.test/dreamina-sign/generated.png' }] : [];
          }
          return [];
        },
        querySelector: (selector: string) => selector === '.lv-btn.lv-btn-primary[class*="circle"]'
          ? { click: () => { clicks += 1; } }
          : null,
        execCommand: (command: string, _ui: boolean, value?: string) => {
          if (command === 'insertText' && typeof value === 'string') insertedPrompt = value;
        },
      };
      const page = {
        goto: async (url: string) => { gotos.push(url); },
        wait: async () => {},
        evaluate: async (js: string) => runInNewContext(js, { document, setTimeout: (run: () => void) => run() }),
      } as unknown as IPage;
      return { page, gotos, getClicks: () => clicks, getInsertedPrompt: () => insertedPrompt };
    };

    for (const model of ['high_aes_general_v40', 'high_aes_general_v50']) {
      const fixture = createFakeJimengPage();
      const onStart = vi.fn();
      await expect(
        executeAdapter('jimeng/generate', { prompt: '一只猫', model, wait: 1 }, fixture.page, undefined, onStart),
      ).rejects.toThrow('即梦配方暂不支持指定模型');
      expect(onStart).not.toHaveBeenCalled();
      expect(fixture.gotos).toEqual([]);
      expect(fixture.getClicks()).toBe(0);
    }

    const recipe = loadRecipes().get('opencli:jimeng/generate');
    expect(recipe?.inputs?.model?.default).toBeUndefined();
    expect(recipe?.inputs?.model?.description).toContain('暂不支持指定模型');

    for (const extra of [{}, { model: '' }, { model: '   ' }]) {
      const okFixture = createFakeJimengPage();
      const onStart = vi.fn();
      const result = await executeAdapter('jimeng/generate', { prompt: '一只猫', wait: 1, ...extra }, okFixture.page, undefined, onStart);
      expect(onStart).toHaveBeenCalledTimes(1);
      expect(okFixture.gotos).toEqual([
        'https://jimeng.jianying.com',
        'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=0',
      ]);
      expect(okFixture.getInsertedPrompt()).toBe('一只猫');
      expect(okFixture.getClicks()).toBe(1);
      expect(result).toEqual([{
        status: 'success',
        prompt: '一只猫',
        image_count: 1,
        image_urls: 'https://example.test/dreamina-sign/generated.png',
      }]);
    }
  });

  it.each(['instagram', 'xiaohongshu', 'wechat-channels'])('reports %s publishing failures without temporary screenshot paths', async site => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-publish-error-'));
    const file = path.join(dir, site === 'wechat-channels' ? 'clip.mp4' : 'image.jpg');
    await writeFile(file, 'fixture');
    const screenshot = vi.fn(async () => { throw new Error('fixture screenshot unavailable'); });
    vi.stubEnv('OPENCLI_INSTAGRAM_CAPTURE', '0');
    vi.spyOn(instagramMedia, 'resolveInstagramPrivatePublishConfig')
      .mockRejectedValue(new CommandExecutionError('Instagram private route fixture unavailable'));
    const page = {
      goto: async () => {}, wait: async () => {}, getCookies: async () => [],
      ...(site === 'instagram' ? { setFileInput: async () => {} } : {}),
      screenshot,
      evaluate: async (js: string) => {
        if (js === '() => location.href') return site === 'xiaohongshu'
          ? 'https://creator.xiaohongshu.com/publish/publish' : 'https://channels.weixin.qq.com/platform/post/create';
        if (site === 'instagram') {
          if (js === buildInspectUploadStageJs()) return { state: 'pending' };
          return { ok: true, selectors: ['input[type="file"]'] };
        }
        return site === 'xiaohongshu' ? { ok: false, state: 'image_surface' }
          : { ok: false, error: 'fixture upload rejection' };
      },
    } as unknown as IPage;
    const inputs = site === 'instagram' ? { media: file } : site === 'xiaohongshu'
      ? { title: 'Fixture', content: 'Fixture', 'card-text': 'Fixture' } : { video: file };
    const expected = site === 'instagram' ? 'Instagram image preview did not appear after upload'
      : site === 'xiaohongshu' ? '文字配图: could not click' : '视频文件注入失败: fixture upload rejection';
    try {
      await expect(executeAdapter(`${site}/${site === 'instagram' ? 'post' : 'publish'}`, inputs, page,
        undefined, undefined, { read: readFileSync, open: file => openSync(file, 'r'), temporaryRoot: dir }))
        .rejects.toThrow(expected);
      expect(screenshot).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([path.basename(file)]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['ok', 'input-error', 'composer-mismatch'])('runs the verified sender through native text input (%s)', async mode => {
    vi.useFakeTimers();
    const calls: BrowserControlRequest[] = [];
    const thread = 'https://www.linkedin.com/messaging/thread/fixture/';
    const message = 'Fixture 中文 message';
    let inserted = '';
    let sent = false;
    const page = new OpenCliPage({ targetId: 'fixture', call: async request => {
      calls.push(request);
      const method = request.recipeCommand?.method;
      if (method === 'Cindy.begin') return { ok: true, action: request.action, data: { sessionId: 'fixture-session' } };
      if (method === 'Input.insertText') {
        if (mode === 'input-error') return { ok: false, action: request.action, message: 'fixture input failed' };
        inserted = String(request.recipeCommand?.params?.text);
      }
      const fn = request.request?.fn || '';
      const result = fn.includes('__OPENCLI_LINKEDIN_PROBE__')
        ? { url: thread, headerNames: ['Fixture Person'], bodyText: 'Last fixture message', composerFound: true,
          latestMessageText: 'Last fixture message' }
        : fn.includes('__OPENCLI_LINKEDIN_FOCUS_COMPOSER__') ? { ok: true }
          : fn.includes('__OPENCLI_LINKEDIN_READ_COMPOSER__') ? { ok: true, composerText: mode === 'composer-mismatch' ? 'Other text' : inserted }
            : fn.includes('__OPENCLI_LINKEDIN_CLICK_SEND__') ? (sent = true, { ok: true, sent: true }) : true;
      return { ok: true, action: request.action, data: { result } };
    } });
    try {
      const pending = executeAdapter('linkedin/safe-send', { 'thread-url': thread, 'expected-name': 'Fixture Person',
        'expected-last-text': 'Last fixture message', message, send: true }, page);
      const checked = pending.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
      await vi.runAllTimersAsync();
      const outcome = await checked;
      if (mode === 'ok') {
        expect(outcome.error).toBeUndefined();
        expect(outcome.value).toMatchObject([{ status: 'sent', recipient: 'Fixture Person' }]);
      } else {
        expect(outcome.error?.message).toContain(mode === 'input-error' ? 'fixture input failed' : 'composer_text_mismatch');
      }
      expect(calls.filter(call => call.recipeCommand?.method === 'Input.insertText')).toHaveLength(1);
      expect(sent).toBe(mode === 'ok');
      if (mode === 'ok') expect(inserted).toBe(message);
    } finally { await page.dispose(); }
  });
  it.each(['https://evilqianwen.com', 'https://qianwen.com.evil.test', 'https://evil.test/?qianwen.com'])
    ('does not reuse an unrelated Qianwen page: %s', async url => {
      expect(await qwen.isOnQianwen({ evaluate: async () => url })).toBe(false);
    });

  it('checks real site hosts before navigation reuse and redirect decoding', async () => {
    const goto = vi.fn();
    await ensureOnYollomi({ evaluate: async () => 'https://evil.test/?yollomi.com', goto, wait: async () => {} });
    expect(goto).toHaveBeenCalledWith('https://yollomi.com');
    const fake = 'https://evillinkedin.com/safety/go/?url=https%3A%2F%2Fexample.test';
    expect(decodeLinkedInSafetyUrl(fake)).toBe(fake);
    expect(decodeLinkedInSafetyUrl('https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fexample.test'))
      .toBe('https://example.test/');
    expect(canonicalizeProductUrl('https://coupang.com.evil.test/vp/products/123456', '')).toBe('');
    expect(canonicalizeProductUrl('https://www.coupang.com/vp/products/123456', ''))
      .toBe('https://www.coupang.com/vp/products/123456');
    expect(jd.normalizeJdImageUrl('https://evil.test/?360buyimg.com')).toBe('');
    expect(jd.normalizeJdImageUrl('https://img10.360buyimg.com/n1/jfs/image.jpg'))
      .toBe('https://img10.360buyimg.com/n1/jfs/image.jpg');
    vi.stubGlobal('location', { href: 'https://itemXjdYcom/123Xhtml' });
    vi.stubGlobal('document', { title: '商品', body: { innerText: '商品详情' }, querySelector: () => ({}) });
    const state = jd.detectJdPageState('123');
    expect(state.onExpectedItemUrl).toBe(false);
    vi.stubGlobal('location', { href: 'https://item.jd.com/123.html' });
    expect(jd.detectJdPageState('123').isProductPage).toBe(true);
  });

  it('preserves template, title and evaluate results with unambiguous parsing', () => {
    expect(render('${{ { value: args.n } }}', { args: { n: 3 } })).toEqual({ value: 3 });
    expect(render('${{ args.n }}-${{ args.n + 1 }}', { args: { n: 3 } })).toBe('3-4');
    expect(render('unfinished ${{ args.n', {})).toBe('unfinished ${{ args.n');
    expect(render("${{ '${{ literal' }}", {})).toBe('${{ literal');
    expect(wrapForEval('(() => 3)()')).toBe('(() => 3)()');
    expect(wrapForEval('() => 3')).toBe('(() => 3)()');
    expect(splitDoubanTitle('中文 第二 English title')).toEqual({ title: '中文 第二', originalTitle: 'English title' });
    expect(splitDoubanTitle('中文 标题')).toEqual({ title: '中文', originalTitle: '标题' });
    expect(requirePackageName('vendor/foo-bar.123').full).toBe('vendor/foo-bar.123');
    expect(() => requirePackageName('vendor/foo..bar')).toThrow('not a valid Composer name');
  });

  it('skips sanitizing unused data and root context in pipeline template expressions', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      symbol: `SYM${i}`,
      price: String(i + 1),
    }));
    const payload = { meta: 'top', rows, asks: [['101', '5'], ['102', '6']] };

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');

    const mapped = await stepMap(null, {
      select: 'rows',
      rank: '${{ index + 1 }}',
      doubled: '${{ Number(item.price) * 2 }}',
      label: '${{ args.prefix + item.symbol }}',
      missing: '${{ item.missing }}',
    }, payload, { prefix: 'p-' }) as Array<Record<string, unknown>>;

    expect(mapped).toHaveLength(200);
    expect(mapped[0]).toEqual({ rank: 1, doubled: 2, label: 'p-SYM0', missing: undefined });
    expect(mapped[199]).toEqual({ rank: 200, doubled: 400, label: 'p-SYM199', missing: undefined });
    expect(stringifySpy.mock.calls.filter(([value]) => value === rows || value === payload)).toHaveLength(0);
    expect(parseSpy.mock.calls.filter(([text]) => text.startsWith('[') || text.includes('"meta"'))).toHaveLength(0);

    stringifySpy.mockClear();
    parseSpy.mockClear();

    const smallRows = [{ symbol: 'A', data: 10 }, { symbol: 'B', data: 20 }, { symbol: 'C', data: 30 }];
    const smallPayload = { meta: 'depth', rows: smallRows, asks: [['101', '5'], ['102', '6']] };

    const withRoot = await stepMap(null, {
      select: 'rows',
      ask_price: '${{ root.asks[index]?.[0] ?? "" }}',
      tag: '${{ root.meta + ":" + (index + 1) }}',
    }, smallPayload, {}) as Array<Record<string, unknown>>;

    expect(withRoot).toEqual([
      { ask_price: '101', tag: 'depth:1' },
      { ask_price: '102', tag: 'depth:2' },
      { ask_price: '', tag: 'depth:3' },
    ]);
    expect(parseSpy.mock.calls.filter(([text]) => text.startsWith('['))).toHaveLength(0);

    parseSpy.mockClear();

    const withData = await stepMap(null, {
      select: 'rows',
      total: '${{ data.length + index }}',
      nested: '${{ item.data + 1 }}',
    }, smallPayload, {}) as Array<Record<string, unknown>>;

    expect(withData).toEqual([
      { total: 3, nested: 11 },
      { total: 4, nested: 21 },
      { total: 5, nested: 31 },
    ]);
    expect(parseSpy.mock.calls.filter(([text]) => text.includes('"meta"'))).toHaveLength(0);

    expect(render('${{ data.length + root.asks.length }}', { data: smallRows, root: smallPayload })).toBe(5);
    expect(render('${{ this["da" + "ta"] }}', { data: smallRows })).toBeUndefined();
    expect(render('${{ this["ro" + "ot"] }}', { root: smallPayload })).toBeUndefined();
  });
  it.each([true, false, 'true'])('rejects Proton code mode %s before page effects', async value => {
    const effect = vi.fn(async () => { throw new Error('unexpected mailbox read'); });
    const start = vi.fn();
    const recipe = loadRecipes().get('opencli:proton/inbox')!;
    expect(recipe).toBeDefined();
    await expect(executeAdapter('proton/inbox', { 'read-code': value },
      new Proxy({}, { get: () => effect }) as IPage, undefined, start)).rejects.toThrow('read-code');
    expect(start).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
    expect(recipe.inputs).not.toHaveProperty('read-code');
  });

  it('keeps Proton inbox metadata available without opening message bodies', async () => {
    const goto = vi.fn(async () => { throw new Error('unexpected message navigation'); });
    const page = { goto, evaluate: async (_fn: unknown, operation: string) => operation === 'identity'
      ? { account: { id: 'account' }, localID: '0' }
      : operation === 'messages' ? { messages: [{ id: 'message', address: 'sender@example.test',
        senderName: 'Sender', subject: 'Fixture subject', timestamp: 1, labels: ['0'] }], total: 1, localID: '0' }
        : { origin: 'https://mail.proton.me', path: '/u/0/inbox' },
    } as unknown as IPage;
    expect(await executeAdapter('proton/inbox', { limit: 1 }, page)).toEqual([
      { id: 'message', sender: 'sender@example.test', subject: 'Fixture subject', time: 1, code: null },
    ]);
    expect(goto).not.toHaveBeenCalled();
  });

  it('rejects saturated network capture instead of extracting a falsely idle page', async () => {
    vi.useFakeTimers();
    const sessions = new RecipeBrowserSessions();
    let event = (_method: string, _params: Record<string, unknown>) => {};
    const id = sessions.begin('web', {
      send: async () => ({}), subscribe: listener => { event = listener; return () => {}; }, dispose: () => {},
    });
    const evaluate = vi.fn(async () => ({ title: 'Too early', contentHtml: '<p>Partial</p>' }));
    const page = {
      startNetworkCapture: async () => { await sessions.call('web', id, 'Cindy.captureStart'); return true; },
      readNetworkCapture: async () => (await sessions.call('web', id, 'Cindy.captureRead') as { entries: unknown[] }).entries,
      goto: async () => {
        for (let i = 0; i < 101; i++) event('Network.requestWillBeSent', {
          requestId: String(i), request: { url: 'https://example.test/api' },
        });
        for (let i = 1; i < 101; i++) event('Network.loadingFailed', { requestId: String(i) });
      }, evaluate,
    } as unknown as IPage;
    try {
      const checked = expect(executeAdapter('web/read', { url: 'https://example.test', 'wait-until': 'networkidle', wait: 5 }, page))
        .rejects.toThrow('Network capture capacity exceeded');
      await vi.advanceTimersByTimeAsync(1500);
      await checked;
      expect(evaluate).not.toHaveBeenCalled();
      await sessions.call('web', id, 'Cindy.captureStart');
      expect(await sessions.call('web', id, 'Cindy.captureRead')).toEqual({ entries: [] });
    } finally { sessions.dispose(); }
  });

  it.each(['gemini-target', 'other-target'])('activates the hidden Gemini response bound to %s', async targetId => {
    let visible = false;
    const page = new OpenCliPage({ targetId, call: async request => {
      if (request.action === 'tabs') return { ok: true, action: request.action, data: { tabs: [
        { targetId: 'gemini-target', url: 'https://gemini.google.com/app' },
      ] } };
      if (request.action === 'focus') {
        expect(request.targetId).toBe('gemini-target');
        visible = true;
      }
      const js = request.request?.fn ?? '';
      return { ok: true, action: request.action, data: { result: js.includes('visibilityState') ? visible
        : js.includes('fixture-response') ? visible ? 'ready' : 'pending' : 'https://gemini.google.com/app' } };
    } });
    await gemini.ensureGeminiPage(page);
    expect(await page.evaluate('fixture-response')).toBe('ready');
    expect(page.getActivePage()).toBe('gemini-target');
  });

  it.each(['target-id', 1])('preserves tab binding if explicit selection %s cannot focus', async target => {
    const page = new OpenCliPage({ targetId: 'original', call: async request => {
      if (request.action === 'focus') return { ok: false, action: request.action, message: 'fixture focus failed' };
      return { ok: true, action: request.action, data: request.action === 'tabs'
        ? { tabs: [{ targetId: 'original' }, { targetId: 'target-id' }] }
        : { result: false } };
    } });
    await expect(page.selectTab(target)).rejects.toThrow('fixture focus failed');
    expect(page.getActivePage()).toBe('original');
  });

  it('reports current visibility without changing the bound target', async () => {
    let visible = true;
    const page = new OpenCliPage({ targetId: 'bound', call: async request => ({
      ok: true, action: request.action, data: request.action === 'tabs'
        ? { targetId: 'unrelated-response-target', tabs: [{ targetId: 'bound' }, { targetId: 'other' }] }
        : { targetId: request.targetId, result: request.targetId === 'bound' && visible },
    }) });
    expect((await page.tabs()).map(tab => tab.active)).toEqual([true, false]);
    visible = false;
    expect((await page.tabs()).map(tab => tab.active)).toEqual([false, false]);
    expect(page.getActivePage()).toBe('bound');
  });

  it('cleans the Instagram composer before retrying a ten-item post', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-instagram-recovery-'));
    try {
      const file = path.join(dir, 'image.jpg');
      await writeFile(file, 'fixture');
      vi.useFakeTimers();
      vi.stubEnv('OPENCLI_INSTAGRAM_CAPTURE', '0');
      vi.spyOn(instagramMedia, 'resolveInstagramPrivatePublishConfig')
        .mockRejectedValue(new CommandExecutionError('Instagram private route fixture unavailable'));
      const events: string[] = [];
      let composers = 0;
      const checked = expect(runOpenCliAdapter('instagram/post', {
        media: Array(10).fill(file).join(','),
      }, {
        targetId: 'instagram-target',
        recipeFiles: async () => ({ read: readFileSync, open: file => openSync(file, 'r') }),
        call: async request => {
          if (request.url?.includes('__opencli_reset=')) events.push('navigate');
          const js = request.request?.fn ?? '';
          let result: unknown = true;
          if (js.includes('closeByText')) { events.push('dismiss'); result = { ok: false }; }
          if (js.includes('hasLoginField')) {
            events.push('composer');
            result = ++composers === 1 ? { ok: false } : { ok: false, reason: 'auth' };
          }
          return { ok: true, action: request.action, data: { result, cookies: [], sessionId: 'fixture' } };
        },
      })).rejects.toThrow('Instagram login required before posting');
      await vi.runAllTimersAsync();
      await checked;
      expect(events).toEqual(['navigate', 'dismiss', 'composer', 'dismiss', 'navigate', 'dismiss', 'composer']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('returns LinkedIn detail results and errors without terminal diagnostics', async () => {
    const terminal = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = { goto: async (url: string) => {
      if (url.endsWith('/3')) throw new Error('private-detail-error');
    }, wait: async () => {}, getCookies: async () => [{ name: 'JSESSIONID', value: 'invalid-fixture' }],
    evaluate: async (js: string) => js.includes('csrf-token')
      ? { elements: [1, 2, 3].map(id => ({ jobCardUnion: { jobPostingCard: {
        jobPostingTitle: `private-title-${id}`, ...(id === 2 ? {} : { jobPostingUrn: `urn:li:jobPosting:${id}` }),
      } } })) }
      : js.includes('const description =') ? { description: 'private-description', applyUrl: 'https://example.test/apply' } : false,
    } as unknown as IPage;
    const result = await executeAdapter('linkedin/search', { query: 'private-query', details: true }, page);
    expect(result).toMatchObject([
      { title: 'private-title-1', description: 'private-description', detail_error: null },
      { title: 'private-title-2', description: null, detail_error: 'no url' },
      { title: 'private-title-3', description: null, detail_error: 'fetch failed: private-detail-error' },
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(terminal).not.toHaveBeenCalled();
  });

  it('does not print V2EX page diagnostics even with verbose enabled', async () => {
    vi.useFakeTimers();
    vi.stubEnv('OPENCLI_VERBOSE', '1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const page = { goto: async () => {}, evaluate: async (js: string) => js.includes('debug_body')
      ? { error: 'fixture auth required', debug_title: 'private-title', debug_body: 'private-page-body' } : 'Fixture page',
    } as unknown as IPage;
    const checked = expect(executeAdapter('v2ex/me', {}, page)).rejects.toThrow('fixture auth required');
    await vi.advanceTimersByTimeAsync(1500);
    await checked;
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps framework logs and progress out of host stderr', () => {
    vi.stubEnv('OPENCLI_VERBOSE', '1');
    const terminal = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    recipeLog.info('private-info'); recipeLog.error('private-error'); recipeLog.debug('private-debug');
    recipeLog.step(1, 1, 'private-step'); recipeLog.stepResult('private-result');
    const progress = createProgressBar('private-name', 0, 1);
    progress.update(1, 2, 'private-label'); progress.complete(true); progress.fail('private-error');
    const tracker = new DownloadProgressTracker(1);
    tracker.onFileComplete(true); tracker.finish();
    expect(tracker.getSummary()).toContain('1 downloaded');
    expect(terminal).not.toHaveBeenCalled();
  });

  it.each([undefined, 'existing-target'])('focuses interactive login before probing from %s', async targetId => {
    const calls: BrowserControlRequest[] = [];
    const result = await runOpenCliAdapter('midjourney/login', {}, { targetId, call: async request => {
      calls.push(request);
      const fn = request.request?.fn ?? '';
      return { ok: true, action: request.action, data: request.action === 'open'
        ? { targetId: 'login-target' }
        : { result: fn.includes('location.hostname') ? 'www.midjourney.com'
          : fn.includes('/api/subscriptions-check') ? { ok: true, status: 200,
            text: JSON.stringify({ user_id: 'fixture', status: 'active', plan: { type: 'fixture' } }) }
            : true } };
    } });
    expect(result).toMatchObject({ status: 'already_logged_in', logged_in: true });
    expect(calls.slice(0, 2).map(request => request.action)).toEqual([targetId ? 'navigate' : 'open', 'focus']);
    expect(calls[1].targetId).toBe(targetId ?? 'login-target');
    if (!targetId) expect(calls[0].background).toBe(false);
  });

  it('surfaces a foreground focus failure before login polling starts', async () => {
    const calls: BrowserControlRequest[] = [];
    await expect(runOpenCliAdapter('midjourney/login', {}, { targetId: 'login-target', call: async request => {
      calls.push(request);
      if (request.action === 'act') throw new Error('probe started before focus');
      return request.action === 'focus'
        ? { ok: false, action: request.action, message: 'fixture focus unavailable' }
        : { ok: true, action: request.action, data: { result: true } };
    } })).rejects.toThrow('fixture focus unavailable');
    expect(calls.map(request => request.action)).toEqual(['navigate', 'focus']);
  });

  it.each(['geogebra/triangle', 'geogebra/hexagon'])('defers mandatory file export %s before page effects', async id => {
    const effect = vi.fn(async () => { throw new Error('unexpected canvas mutation'); });
    const start = vi.fn();
    await expect(executeAdapter(id, {}, new Proxy({}, { get: () => effect }) as IPage, undefined, start))
      .rejects.toThrow('Unknown bundled adapter');
    expect(loadRecipes().has(`opencli:${id}`)).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });

  it('rejects retired export arguments before any browser or network effect', async () => {
    const cases: Array<[string, Record<string, unknown>, string, unknown]> = [
      ['twitter/bookmarks', { all: true }, 'resume-file', 'resume.json'],
      ['twitter/bookmarks', { all: true }, 'output-file', 'archive.jsonl'],
      ['twitter/likes', { username: 'fixture', all: true }, 'resume-file', 'resume.json'],
      ['twitter/likes', { username: 'fixture', all: true }, 'output-file', 'archive.jsonl'],
      ['band/post', { band_no: '1', post_no: '2' }, 'output', 'photos'],
      ['doubao/meeting-transcript', { id: '123' }, 'download', true],
      ['doubao/meeting-transcript', { id: '123' }, 'download', 'true'],
      ['web/read', { url: 'https://example.test' }, 'output', 'articles'],
      ['web/read', { url: 'https://example.test' }, 'download-images', true],
      ['midjourney/generate', { prompt: 'fixture' }, 'output', 'images'],
      ...['background', 'edit', 'face-swap', 'generate', 'object-remover', 'remove-bg', 'restore', 'try-on', 'upscale', 'video']
        .map(name => [`yollomi/${name}`, {}, 'output', 'images'] as [string, Record<string, unknown>, string, unknown]),
    ];
    const effect = vi.fn(async () => { throw new Error('unexpected page effect'); });
    const page = new Proxy({}, { get: () => effect }) as IPage;
    const start = vi.fn();
    for (const [id, required, key, value] of cases) {
      await expect(executeAdapter(id, { ...required, [key]: value }, page, undefined, start))
        .rejects.toThrow('Recipe mode is unavailable');
      expect(loadRecipes().get(`opencli:${id}`)!.inputs).not.toHaveProperty(key);
    }
    expect(start).not.toHaveBeenCalled();
    expect(effect).not.toHaveBeenCalled();
  });

  it('keeps Band photo links and Doubao transcript text available without exports', async () => {
    const band = { goto: async () => {}, getCookies: async () => [{ name: 'band_session', value: 'invalid-fixture' }],
      evaluate: async () => ({ text: 'Fixture post', photos: ['https://example.test/photo.png'] }),
    } as unknown as IPage;
    expect(await executeAdapter('band/post', { band_no: '1', post_no: '2' }, band))
      .toMatchObject([{ type: 'post', text: expect.stringContaining('https://example.test/photo.png') }]);
    const evaluate = vi.fn(async (_js: string) => 'Fixture transcript');
    const doubao = { goto: async () => {}, wait: async () => {}, evaluate } as unknown as IPage;
    expect(await executeAdapter('doubao/meeting-transcript', { id: '123' }, doubao))
      .toEqual([{ Section: 'Transcript', Content: 'Fixture transcript' }]);
    expect(evaluate.mock.calls.every(args => !String(args[0]).includes('minutes-download-text-btn'))).toBe(true);
    expect(loadRecipes().get('opencli:mubu/doc')!.inputs).toHaveProperty('output');
  });

  it('runs Maimai talent search using the supported five-second delay', async () => {
    vi.useFakeTimers();
    const calls: BrowserControlRequest[] = [];
    const page = new OpenCliPage({ targetId: 'fixture', call: async request => {
      calls.push(request);
      const method = request.recipeCommand?.method;
      return { ok: true, action: request.action, data: method === 'Cindy.begin' ? { sessionId: 'fixture-session' }
        : method === 'Network.getCookies' ? { cookies: [] }
          : { result: request.request?.fn?.includes('api/ent/discover/search')
            ? { code: 0, data: { list: [{ name: 'Fixture candidate', company: 'Fixture company' }] } } : true } };
    } });
    try {
      const result = executeAdapter('maimai/search-talents', { query: 'fixture' }, page);
      const checked = expect(result).resolves.toMatchObject([{ name: 'Fixture candidate', company: 'Fixture company' }]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(calls.some(call => call.request?.fn?.includes('api/ent/discover/search'))).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await checked;
    } finally { await page.dispose(); }
  });

  it.each(['http://127.0.0.1/private', 'https://private.example/image', 'https://public.example/redirect'])(
    'rejects private X image downloads before exposing upload bytes (%s)', async url => {
      const agent = new MockAgent();
      agent.disableNetConnect();
      agent.get('https://public.example').intercept({ path: '/redirect' })
        .reply(302, '', { headers: { location: 'http://169.254.169.254/private' } });
      const original = guardedNetwork.fetchWithSsrFGuard;
      vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockImplementation(params => original({
        ...params,
        lookupFn: (async (host: string) => [{ address: host === 'private.example' ? '10.0.0.1' : '8.8.8.8', family: 4 }]) as unknown as guardedNetwork.LookupFn,
        dispatcherFactory: () => agent,
      }));
      const direct = vi.fn(async () => new Response('private bytes', { headers: { 'content-type': 'image/png' } }));
      vi.stubGlobal('fetch', direct);
      try {
        await expect(withRecipeHost(undefined, () => downloadRemoteImage(url))).rejects.toThrow(/blocked/i);
        expect(direct).not.toHaveBeenCalled();
      } finally { await agent.close().catch(() => undefined); }
    },
  );

  it.each(['missing', 'understated', 'oversized'])('bounds X image streams with %s Content-Length', async header => {
    const release = vi.fn(async () => {});
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (pull.mock.calls.length === 1) controller.enqueue(new Uint8Array(MAX_IMAGE_SIZE_BYTES + 1));
      else if (pull.mock.calls.length < 4) controller.enqueue(new Uint8Array(1));
      else controller.close();
    });
    const headers: Record<string, string> = { 'content-type': 'image/png' };
    if (header !== 'missing') headers['content-length'] = header === 'understated' ? '1' : String(MAX_IMAGE_SIZE_BYTES + 1);
    const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { headers });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockResolvedValue({ response, finalUrl: 'https://cdn.example/image', release });
    await expect(withRecipeHost(undefined, () => downloadRemoteImage('https://public.example/image'))).rejects.toThrow(/limit/i);
    if (header === 'oversized') expect(pull).not.toHaveBeenCalled();
    else expect(pull.mock.calls.length).toBeLessThanOrEqual(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['success', 'http-error', 'unsupported-type'])('cleans X image temporary files after %s', async outcome => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-x-image-test-'));
    const release = vi.fn(async () => {});
    const response = new Response('public bytes', { status: outcome === 'http-error' ? 500 : 200,
      headers: { 'content-type': outcome === 'unsupported-type' ? 'text/plain' : 'image/png' } });
    vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockResolvedValue({ response, finalUrl: 'https://cdn.example/image', release });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    try {
      const running = withRecipeHost(undefined, async () => {
        const image = await downloadRemoteImage('https://public.example/image');
        expect(path.extname(image.absPath)).toBe('.png');
        expect(await readFile(image.absPath, 'utf8')).toBe('public bytes');
      }, { temporaryRoot: dir, read: readFileSync, open: file => openSync(file, 'r') });
      if (outcome === 'success') await running;
      else await expect(running).rejects.toThrow(outcome === 'http-error' ? /500/ : /Unsupported/);
      expect(release).toHaveBeenCalledOnce();
      expect(await readdir(dir)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('keeps public research APIs anonymous even with ambient API keys', async () => {
    vi.stubEnv('SEMANTIC_SCHOLAR_API_KEY', 'invalid-fixture-s2-key');
    vi.stubEnv('NCBI_API_KEY', 'invalid-fixture-ncbi-key');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"data":[]}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    await s2Fetch('https://api.semanticscholar.org/graph/v1/paper/search?query=fixture', 'fixture');
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('x-api-key');
    expect(new URL(buildEutilsUrl('esearch', { term: 'fixture' })).searchParams.has('api_key')).toBe(false);
  });
  it('copies approved bytes instead of reopening a replaced source path', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-copy-test-'));
    const source = path.join(dir, 'source.png');
    await writeFile(source, 'approved');
    let copy = '';
    try {
      await withRecipeHost(undefined, async () => {
        copy = recipeCopySource(source);
        expect(copy).not.toBe(source);
        expect(await readFile(copy, 'utf8')).toBe('approved');
      }, { directory: dir, read: file => {
        const bytes = readFileSync(file); writeFileSync(file, 'replacement'); return bytes;
      }, open: file => openSync(file, 'r') });
      await expect(access(copy)).rejects.toThrow();
      expect(await readFile(source, 'utf8')).toBe('replacement');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['feed', 'story', 'video', 'video-story', 'conversion-failure'])('isolates %s conversion from source replacement and cleans staged bytes', async kind => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-convert-test-'));
    const video = kind.startsWith('video');
    const file = path.join(dir, video ? 'clip.mp4' : 'image.png');
    const png = Buffer.alloc(24);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
    png.write('IHDR', 12);
    png.writeUInt32BE(4, 16);
    png.writeUInt32BE(40, 20);
    const approved = video ? Buffer.from('approved-video') : Buffer.concat([png, Buffer.from('approved')]);
    const replaced = video ? Buffer.from('unapproved-video') : Buffer.concat([png, Buffer.from('unapproved')]);
    await writeFile(file, approved);
    const inputs: string[] = [];
    const spawn = vi.spyOn(childProcess, 'spawnSync').mockImplementation(((command: string, args: string[]) => {
      const input = args[command === 'sips' ? 5 : 1];
      inputs.push(input);
      expect(input).not.toBe(file);
      const bytes = readFileSync(input);
      expect([approved.toString('hex'), Buffer.from('trimmed-video').toString('hex')]).toContain(bytes.toString('hex'));
      if (kind === 'conversion-failure') return { status: 1, stderr: 'fixture conversion failed', stdout: '' };
      if (command === 'sips') writeFileSync(args[7], approved);
      else if (args.length === 2) return { status: 0, stdout: JSON.stringify({ width: 100, height: 100,
        durationMs: bytes.equals(approved) ? 20000 : 10000 }), stderr: '' };
      else writeFileSync(args[2], args.length === 4 ? Buffer.from('trimmed-video')
        : Buffer.from('ffd8ffc0000b08000100010101110000', 'hex'));
      return { status: 0, stdout: '{}', stderr: '' };
    }) as typeof childProcess.spawnSync);
    const run = () => kind === 'video-story' ? instagramMedia.publishStoryViaPrivateApi({
      page: {}, mediaItem: { type: 'video', filePath: file }, currentUserId: 'fixture-user', apiContext: {},
      fetcher: async () => new Response(JSON.stringify({ status: 'ok', media: { pk: 'fixture-pk' } })),
    }) : Promise.resolve(video ? instagramMedia.readVideoAsset(file)
      : kind === 'story' ? instagramMedia.prepareImageAssetForPrivateStoryUpload(file)
        : instagramMedia.prepareImageAssetForPrivateUpload(file));
    try {
      const result = withRecipeHost(undefined, run, {
        directory: dir, temporaryRoot: dir, open: candidate => openSync(candidate, 'r'),
        read: candidate => { const bytes = readFileSync(candidate); writeFileSync(candidate, replaced); return bytes; },
      });
      if (process.platform !== 'darwin' || kind === 'conversion-failure') {
        await expect(result).rejects.toThrow(process.platform !== 'darwin' ? 'does not support' : 'failed to normalize');
      } else {
        const asset = await result;
        if (kind === 'video-story') expect(asset).toMatchObject({ mediaPk: 'fixture-pk' });
        else expect(asset).toMatchObject({ bytes: approved });
        expect(inputs.length).toBeGreaterThan(0);
      }
      if (process.platform !== 'darwin') expect(spawn).not.toHaveBeenCalled();
      for (const input of inputs) await expect(access(input)).rejects.toThrow();
      expect(await readFile(file)).toEqual(replaced);
      expect(await readdir(dir)).toEqual([path.basename(file)]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([null, 'init', 'transfer', 'finish'])('uploads without disk state and closes the input after failure at %s', async fail => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-tos-test-'));
    const file = path.join(dir, 'clip.mp4');
    await writeFile(file, 'fixture-video');
    const opened: number[] = [];
    const phases: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const phase = new URL(url).searchParams.get('phase')!;
      phases.push(phase);
      if (phase === 'init') return new Response('<UploadId>invalid-fixture-upload</UploadId>', { status: fail === phase ? 500 : 200 });
      if (phase === 'transfer') {
        expect(Buffer.from(init.body as Uint8Array).toString()).toBe('fixture-video');
        return new Response(JSON.stringify({ code: fail === phase ? 4000 : 2000, data: { crc32: 'fixture-crc' } }));
      }
      return new Response(JSON.stringify({ code: fail === phase ? 4000 : 2000, data: { key: 'fixture-completed' } }));
    });
    vi.stubGlobal('fetch', fetch);
    const output = vi.fn(() => { throw new Error('no extra disk state'); });
    const run = () => tosUpload({ filePath: 'clip.mp4', uploadInfo: {
      tos_upload_url: 'https://upload.example.test/video', auth: 'invalid-fixture-auth',
    } });
    try {
      await expect(withRecipeHost(undefined, run, {
        directory: dir, read: () => { throw new Error('input rejected'); },
        open: () => { throw new Error('input rejected'); }, output,
      })).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      const inputOnlyOutput = vi.fn((candidate: string) => {
        if (candidate === file) return candidate;
        throw new Error('no extra disk state');
      });
      const running = withRecipeHost(undefined, run, {
        directory: dir, read: readFileSync,
        open: file => { const fd = openSync(file, 'r'); opened.push(fd); return fd; }, output: inputOnlyOutput,
      });
      if (fail) await expect(running).rejects.toThrow(fail === 'init' ? 'TOS init multipart upload failed'
        : fail === 'transfer' ? 'TOS upload part 1 failed' : 'TOS complete multipart upload failed');
      else expect(await running).toBe('fixture-completed');
      expect(phases).toEqual(fail === 'init' ? ['init'] : fail === 'transfer' ? ['init', 'transfer'] : ['init', 'transfer', 'finish']);
      expect(output).not.toHaveBeenCalled();
      expect(inputOnlyOutput).not.toHaveBeenCalled();
      expect(opened).toHaveLength(1);
      expect(() => fstatSync(opened[0])).toThrow();
      expect(await readdir(dir)).toEqual(['clip.mp4']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['quota', 'account'])('returns current Midjourney %s without historical snapshot files', async command => {
    const io = vi.fn(() => { throw new Error('host denied optional state'); });
    const result = await executeAdapter(`midjourney/${command}`, {}, {
      goto: async () => {}, fetchJson: async () => ({ user_id: 'fixture-user', plan: { type: 'basic' }, total_credits: 120000, period_credits_used: 60000 }),
    } as unknown as IPage, undefined, undefined, { directory: tmpdir(), read: io, open: io, output: io });
    expect(result).toMatchObject([{ plan: 'basic', remaining_minutes: 2, used_minutes: 1,
      avg_daily_minutes: null, projected_exhaustion_date: null }]);
    expect(io).not.toHaveBeenCalled();
  });

  it('keeps secret reads and writes in the invoking host store, including missing entries and late calls', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-secret-test-'));
    const legacy = path.join(dir, 'legacy.json');
    await writeFile(legacy, JSON.stringify({ access_token: 'invalid-legacy-fixture' }));
    const stores = [new Map<string, string>(), new Map([['fixture', JSON.stringify({ access_token: 'invalid-host-fixture' })]])];
    let lateRead = () => readSecretJSON('fixture', legacy);
    let lateWrite = () => writeSecretJSON('fixture', {});
    try {
      expect(() => readSecretJSON('fixture', legacy)).toThrow('host credential store');
      await Promise.all(stores.map((values, i) => withRecipeHost({
        read: key => values.get(key) ?? null,
        write: (key, value) => { values.set(key, value); return true; },
      }, async () => {
        await Promise.resolve();
        expect(readSecretJSON('fixture', legacy)).toEqual(i ? { access_token: 'invalid-host-fixture' } : null);
        writeSecretJSON('fixture', { host: i });
        await Promise.resolve();
        expect(readSecretJSON('fixture', legacy)).toEqual({ host: i });
        lateRead = AsyncResource.bind(() => readSecretJSON('fixture', legacy));
        lateWrite = AsyncResource.bind(() => writeSecretJSON('fixture', {}));
      })));
      expect(lateRead).toThrow('host credential store');
      expect(lateWrite).toThrow('host encrypted store');
      await withRecipeHost({ read: () => '{invalid', write: () => false }, async () => {
        expect(() => readSecretJSON('fixture', legacy)).toThrow();
        expect(() => writeSecretJSON('fixture', {})).toThrow('host encrypted store');
      });
      expect(JSON.parse(await readFile(legacy, 'utf8'))).toEqual({ access_token: 'invalid-legacy-fixture' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['mercury', 'wechat-channels', 'midjourney'])('brokers %s input metadata before browser effects', async site => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-stat-test-'));
    const file = path.join(dir, site === 'wechat-channels' ? 'clip.mp4' : 'receipt.png');
    await writeFile(file, 'test-only-bytes');
    const goto = vi.fn(async () => { throw new Error('unexpected browser effect'); });
    const page = { goto } as unknown as IPage;
    const run = () => site === 'midjourney' ? validateLocalReferences([{ kind: 'local', value: file }], 'fixture')
      : executeAdapter(site === 'mercury' ? 'mercury/reimbursement-draft' : 'wechat-channels/publish', site === 'mercury' ? {
        receipt: file, amount: '1.00', date: '2026-10-23', merchant: 'Fixture', notes: 'fixture',
      } : { video: file }, page);
    try {
      await expect(run()).rejects.toThrow();
      expect(goto).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([false, true])('stages approved uploads in the runtime root and cleans after failure=%s', async fail => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-upload-test-'));
    const uploadRoot = path.join(dir, 'uploads');
    const file = path.join(dir, 'receipt.png');
    await writeFile(file, 'test-only-image');
    let staged = '';
    const page = new OpenCliPage({ targetId: 't', call: async request => {
      expect(request.action).toBe('upload');
      staged = request.paths![0];
      const result = await resolveExistingUploadPaths({ requestedPaths: request.paths!, uploadDir: uploadRoot, inboundMediaDir: path.join(dir, 'inbound') });
      expect(result.ok).toBe(true);
      expect(staged).not.toBe(file);
      expect(await readFile(staged, 'utf8')).toBe('test-only-image');
      return fail ? { ok: false, action: 'upload', message: 'fixture upload rejected' } : { ok: true, action: 'upload', data: {} };
    } });
    try {
      const running = withRecipeHost(undefined, () => page.setFileInput([file]), {
        directory: dir, temporaryRoot: uploadRoot, read: readFileSync, open: file => openSync(file, 'r'),
      });
      if (fail) await expect(running).rejects.toThrow('fixture upload rejected');
      else await running;
      expect(staged).not.toBe('');
      await expect(access(staged)).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe('test-only-image');
    } finally { await page.dispose(); await rm(dir, { recursive: true, force: true }); }
  });

  it('limits article image count and leaves remaining links remote', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-image-test-'));
    const urls = Array.from({ length: 25 }, (_, i) => `https://example.test/${i}.png`);
    const fetch = vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockImplementation(async params => ({
      response: new Response('image'), finalUrl: params.url, release: async () => {},
    }));
    try {
      await withRecipeHost(undefined, () => downloadArticle({ title: 'Fixture', contentHtml: urls.map(url => `<img src="${url}">`).join(''), imageUrls: urls }, { output: dir }), {
        directory: dir, read: readFileSync, open: file => openSync(file, 'r'), output: file => file,
      });
      expect(fetch).toHaveBeenCalledTimes(20);
      expect(await readdir(path.join(dir, 'Fixture', 'images'))).toHaveLength(20);
      const md = await readFile(path.join(dir, 'Fixture', 'Fixture.md'), 'utf8');
      expect(md).toContain(urls[24]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([8, 10])('counts %s MiB progress across image batches without exceeding the article budget', async sizeMiB => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-total-test-'));
    const urls = Array.from({ length: 16 }, (_, i) => `https://example.test/${i}.png`);
    const fetch = vi.spyOn(downloads, 'httpDownload').mockImplementation(async (_url, _path, options) => {
      options?.onProgress?.(sizeMiB * 1024 * 1024, 0);
      await Promise.resolve();
      return { success: true, size: sizeMiB * 1024 * 1024 };
    });
    try {
      await withRecipeHost(undefined, () => downloadArticle({ title: 'Fixture', contentHtml: urls.map(url => `<img src="${url}">`).join(''), imageUrls: urls }, { output: dir }), {
        directory: dir, read: readFileSync, open: file => openSync(file, 'r'), output: file => file,
      });
      expect(fetch).toHaveBeenCalledTimes(sizeMiB === 8 ? 7 : 5);
      const md = await readFile(path.join(dir, 'Fixture', 'Fixture.md'), 'utf8');
      expect(md.match(/images\/img_/g)).toHaveLength(sizeMiB === 8 ? 6 : 5);
      expect(md).toContain(urls[15]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([[true, false], [false, false], [false, true]])('rejects an oversized download before saving (length header=%s, progress rejection=%s)', async (lengthHeader, progressRejection) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-limit-test-'));
    const release = vi.fn(async () => {});
    vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockResolvedValue({
      response: new Response('12345678', { headers: lengthHeader ? { 'content-length': '8' } : {} }),
      finalUrl: 'https://example.test/image', release,
    });
    try {
      const result = await withRecipeHost(undefined, () => httpDownload('https://example.test/image', path.join(dir, 'image.png'), {
        maxBytes: progressRejection ? Infinity : 4,
        onProgress: progressRejection ? () => { throw new Error('Article image byte limit exceeded'); } : undefined,
      }), {
        directory: dir, read: readFileSync, open: file => openSync(file, 'r'), output: file => file,
      });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/limit/i) });
      expect(await readdir(dir)).toEqual([]);
      expect(release).toHaveBeenCalledOnce();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['http://127.0.0.1/private', 'https://private.example/image', 'https://public.example/redirect'])(
    'does not save bytes from a private download target (%s)', async (url) => {
      const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-recipe-network-test-')));
      const agent = new MockAgent();
      agent.disableNetConnect();
      agent.get('https://public.example').intercept({ path: '/redirect' })
        .reply(302, '', { headers: { location: 'http://169.254.169.254/private' } });
      const original = guardedNetwork.fetchWithSsrFGuard;
      vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockImplementation(params => original({
        ...params,
        lookupFn: (async (host: string) => [{ address: host === 'private.example' ? '10.0.0.1' : '8.8.8.8', family: 4 }]) as unknown as guardedNetwork.LookupFn,
        dispatcherFactory: () => agent,
      }));
      vi.spyOn(network, 'fetchWithNodeNetwork').mockResolvedValue(new Response('private bytes'));
      try {
        const result = await withRecipeHost(undefined, () => httpDownload(url, path.join(dir, 'image.png')), {
          directory: dir, read: readFileSync, open: file => openSync(file, 'r'), output: file => file,
        });
        expect(result).toMatchObject({ success: false, size: 0, error: expect.stringMatching(/blocked/i) });
        expect(await readdir(dir)).toEqual([]);
      } finally { await agent.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); }
    },
  );

  it('saves a public redirected download and strips credentials across origins', async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-recipe-network-test-')));
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get('https://public.example').intercept({ path: '/image' })
      .reply(302, '', { headers: { location: 'https://cdn.example/image' } });
    agent.get('https://cdn.example').intercept({ path: '/image', headers: headers => {
      expect(headers.authorization).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
      return true;
    } }).reply(200, 'public image', { headers: { 'content-type': 'image/png' } });
    const original = guardedNetwork.fetchWithSsrFGuard;
    vi.spyOn(guardedNetwork, 'fetchWithSsrFGuard').mockImplementation(params => original({
      ...params, lookupFn: (async () => [{ address: '8.8.8.8', family: 4 }]) as unknown as guardedNetwork.LookupFn,
      dispatcherFactory: () => agent,
    }));
    try {
      const file = path.join(dir, 'image.png');
      const result = await withRecipeHost(undefined, () => httpDownload('https://public.example/image', file, {
        cookies: 'fake-cookie=fixture', headers: { authorization: 'Bearer fake-fixture' }, includeContentType: true,
      }), { directory: dir, read: readFileSync, open: file => openSync(file, 'r'), output: file => file });
      expect(result).toMatchObject({ success: true, size: 12, contentType: 'image/png', finalUrl: 'https://cdn.example/image' });
      expect(await readFile(file, 'utf8')).toBe('public image');
      expect(await readdir(dir)).toEqual(['image.png']);
    } finally { await agent.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); }
  });

  it('waits for an unfinished request and its following quiet period before extracting web content', async () => {
    vi.useFakeTimers();
    const sessions = new RecipeBrowserSessions();
    let event = (_method: string, _params: Record<string, unknown>) => {};
    const id = sessions.begin('web', {
      send: async () => ({ body: '{"items":[1]}' }),
      subscribe: listener => { event = listener; return () => {}; }, dispose: () => {},
    });
    const evaluate = vi.fn(async () => ({ title: 'Fixture', contentHtml: '<p>Ready content</p>' }));
    const page = {
      startNetworkCapture: async () => { await sessions.call('web', id, 'Cindy.captureStart'); return true; },
      readNetworkCapture: async (options?: Record<string, unknown>) =>
        (await sessions.call('web', id, 'Cindy.captureRead', options) as { entries: unknown[] }).entries,
      goto: async () => { event('Network.requestWillBeSent', { requestId: 'r', request: { url: 'https://example.test/api' } }); },
      evaluate,
    } as unknown as IPage;
    try {
      const running = executeAdapter('web/read', { url: 'https://example.test', 'wait-until': 'networkidle', wait: 5, stdout: true }, page);
      await vi.advanceTimersByTimeAsync(1500);
      expect(evaluate).not.toHaveBeenCalled();
      event('Network.loadingFinished', { requestId: 'r' });
      await vi.advanceTimersByTimeAsync(500);
      expect(evaluate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await running).toMatchObject([{ markdown: expect.stringContaining('Ready content') }]);
      expect(evaluate).toHaveBeenCalledOnce();
    } finally { sessions.dispose(); }
  });

  it.each([readUtf8File, (file: string) => resolvePayload({ file }), async (file: string) => {
    const result = await prepareChatGPTFilePaths([file]);
    if (!result.ok) throw new Error(result.reason);
    return readRecipeFileSync(result.paths[0], 'utf8');
  }])('keeps text inspection and reading in each invoking task', async (readText) => {
    const root = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-text-test-'));
    const dirs = [path.join(root, 'a'), path.join(root, 'b')];
    try {
      for (const [i, dir] of dirs.entries()) {
        await mkdir(dir);
        await writeFile(path.join(dir, 'page.md'), `task-${i}`);
      }
      const values = await Promise.all(dirs.map((directory) => withRecipeHost(undefined, async () => {
        await Promise.resolve();
        return readText('page.md');
      }, { directory, read: file => readFileSync(file), open: file => openSync(file, 'r') })));
      expect(values).toEqual(['task-0', 'task-1']);
      const read = vi.fn();
      await expect(withRecipeHost(undefined, () => readText('page.md'), {
        directory: dirs[0], read, open: () => { throw new Error('denied by host'); },
      })).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
      await expect(withRecipeHost(undefined, () => readText('page.md'))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(['gemini/image', 'qwen/image'])('returns %s links without a local export by default', async id => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-recipe-default-test-')));
    const url = 'https://example.test/generated.png';
    vi.spyOn(gemini, 'startNewGeminiChat').mockResolvedValue(undefined);
    vi.spyOn(gemini, 'getGeminiVisibleImageUrls').mockResolvedValue([]);
    vi.spyOn(gemini, 'sendGeminiMessage').mockResolvedValue(undefined);
    vi.spyOn(gemini, 'waitForGeminiImages').mockResolvedValue([url]);
    const exportImages = vi.spyOn(gemini, 'exportGeminiImages');
    for (const name of ['ensureOnQianwen', 'dismissLoginModal', 'startNewChat', 'setFeatureToggle'] as const)
      vi.spyOn(qwen, name).mockResolvedValue(undefined);
    vi.spyOn(qwen, 'sendMessage').mockResolvedValue({ ok: true });
    vi.spyOn(qwen, 'hasLoginGate').mockResolvedValue(false);
    vi.spyOn(qwen, 'getMessageBubbles').mockResolvedValue([{ role: 'Assistant', id: 'answer' }]);
    const goto = vi.fn(async () => {});
    const page = { goto, wait: async () => {}, evaluate: async (js: string) =>
      js === 'window.location.href' ? 'https://example.test/' : [url],
    } as unknown as IPage;
    const files = { directory: dir, read: readFileSync, open: (file: string) => openSync(file, 'r') };
    try {
      const result = await executeAdapter(id, { prompt: 'fixture' }, page, undefined, undefined, files);
      expect(JSON.stringify(result)).toContain('https://example.test/');
      expect(exportImages).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
      goto.mockClear();
      await expect(executeAdapter(id, { prompt: 'fixture', sd: false }, page, undefined, undefined, files))
        .rejects.toThrow('Local recipe file export');
      expect(goto).not.toHaveBeenCalled();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('rejects local exports while allowing a content-only web read', async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-recipe-output-test-')));
    const image = path.join(dir, 'image.png');
    const files = { directory: dir, read: readFileSync, open: (file: string) => openSync(file, 'r'), inspect: (file: string) => file };
    const page = { goto: vi.fn(async () => {}), wait: async () => {}, evaluate: async () => ({ title: 'Fixture', contentHtml: '<p>local test text</p>' }) } as unknown as IPage;
    const screenshot = new OpenCliPage({ targetId: 'fixture', call: async request => ({
      ok: true, action: request.action, data: { data: 'aW1hZ2U=' },
    }) });
    try {
      await expect(withRecipeHost(undefined, () => saveBase64ToFile('aW1hZ2U=', image), files))
        .rejects.toThrow('Local recipe file export');
      await expect(withRecipeHost(undefined, () => screenshot.screenshot({ path: image }), files))
        .rejects.toThrow('Local recipe file export');
      const result = await executeAdapter('web/read', { url: 'https://example.test' }, page, undefined, undefined, files);
      expect(JSON.stringify(result)).toContain('local test text');
      await expect(executeAdapter('web/read', { url: 'https://example.test', stdout: false }, page, undefined, undefined, files))
        .rejects.toThrow('Local recipe file export');
      expect(await readdir(dir)).toEqual([]);
    } finally { await screenshot.dispose(); await rm(dir, { recursive: true, force: true }); }
  });

  it('isolates overlapping diagnostics and cleans both fulfilled and rejected calls', async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const paths: string[] = [];
    const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const late = Promise.withResolvers<void>();
    let lateAttempt!: Promise<string>;
    const run = (index: number) => withRecipeHost(undefined, async () => {
      const file = recipeDiagnosticPath('same-name.png');
      paths[index] = file;
      const page = new OpenCliPage({ targetId: 'fixture', call: async request => ({
        ok: true, action: request.action, data: { data: Buffer.from(`image-${index}`).toString('base64') },
      }) });
      await page.screenshot({ path: file });
      expect(readRecipeFileSync(file, 'utf8')).toBe(`image-${index}`);
      if (index === 0) lateAttempt = late.promise.then(() => recipeOutputPath(file));
      ready[index].resolve();
      await hold;
      if (index === 1) throw new Error('cancelled fixture');
    });
    const running = [run(0), run(1)];
    try {
      await Promise.all(ready.map(entry => entry.promise));
      expect(paths[0]).not.toBe(paths[1]);
      expect(await Promise.all(paths.map(file => readFile(file, 'utf8')))).toEqual(['image-0', 'image-1']);
    } finally { release(); }
    expect((await Promise.allSettled(running)).map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    late.resolve();
    await expect(lateAttempt).rejects.toThrow('active host file broker');
    for (const file of paths) await expect(access(path.dirname(file))).rejects.toThrow();
  });

  it('does not forward foreign cookies when the browser returns mixed domains', async () => {
    const getCookies = vi.fn(async () => [
      { name: 'session', value: 'fake-own', domain: '.chatgpt.com' },
      { name: 'foreign', value: 'fake-private', domain: '.example.test' },
      { name: 'suffix', value: 'fake-private', domain: '.evilchatgpt.com' },
    ]);
    const fetch = vi.fn(async () => { throw new Error('captured request'); });
    vi.stubGlobal('fetch', fetch);
    const page = {
      nativeClick: vi.fn(), getCookies,
      evaluate: async (js: string) => js === 'window.location.href'
        ? 'https://chatgpt.com/new'
        : { isLoggedIn: true, hasComposer: true, hasLoginGate: false, model: 'fast', found: false },
    } as unknown as IPage;
    await expect(executeAdapter('chatgpt/model', { model: 'advanced' }, page)).rejects.toThrow('captured request');
    expect(fetch).toHaveBeenCalled();
    const request = fetch.mock.calls[0] as unknown as [string, { headers: { cookie: string } }];
    expect(request[1].headers.cookie).toBe('session=fake-own');
    expect(getCookies.mock.calls.every(args => args.length > 0)).toBe(true);
  });

  it('refuses direct media reads without the host file broker', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cindy-recipe-media-test-'));
    try {
      const file = path.join(dir, 'private.png');
      await writeFile(file, 'fake-private-image');
      const call = vi.fn(async (request: BrowserControlRequest) => ({
        ok: true, action: request.action, data: { targetId: 't', result: request.request?.fn?.includes('atob(')
          ? { ok: true, data: { url: 'https://example.test/uploaded' } } : 'https://yollomi.com' },
      }));
      const result = await runRecipe(loadRecipes().get('opencli:yollomi/upload')!, { file }, { call });
      expect(result.ok).toBe(false);
      expect(result.message).toContain('File not found');
      expect(call.mock.calls.some(([req]) => req.request?.fn?.includes('atob('))).toBe(false);
      const read = vi.fn(() => Buffer.from('approved-image'));
      const approved = await runRecipe(loadRecipes().get('opencli:yollomi/upload')!, { file }, {
        call, recipeFiles: async () => ({ read, open: file => openSync(file, 'r') }),
      });
      expect(approved.ok).toBe(true);
      expect(read).toHaveBeenCalledWith(file);
      expect(call.mock.calls.some(([req]) => req.request?.fn?.includes(Buffer.from('approved-image').toString('base64')))).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each([undefined, 'existing-target'])('honors navigation settlement from target %s', async (targetId) => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { body: {} });
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
    const call = vi.fn(async (request: BrowserControlRequest) => ({
      ok: true, action: request.action,
      data: request.action === 'act'
        ? { result: await Function(`return (${request.request!.fn})`)()() }
        : { targetId: 'live-target' },
    }));
    const page = new OpenCliPage({ targetId, call });
    let completed = false;
    const navigation = page.goto('https://example.test', { settleMs: 80 }).then(() => { completed = true; });
    await vi.advanceTimersByTimeAsync(79);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await navigation;
    expect(completed).toBe(true);
    expect(call.mock.calls[0][0].action).toBe(targetId ? 'navigate' : 'open');
    call.mockClear();
    await page.goto('https://example.test/next', { waitUntil: 'none', settleMs: 80 });
    expect(call.mock.calls.map(([request]) => request.action)).toEqual(['navigate']);
  });

  it.each(['old-target', 0])('preserves the fresh target when closing old tab %s', async (target) => {
    const calls: BrowserControlRequest[] = [];
    const page = new OpenCliPage({ targetId: 'old-target', call: async (request) => {
      calls.push(request);
      return { ok: true, action: request.action, data: request.action === 'tabs'
        ? { tabs: [{ targetId: 'old-target' }, { targetId: 'fresh-target' }] }
        : request.action === 'close' ? { tabId: request.targetId }
        : { sessionId: 's', cookies: [], result: 'fresh content' } };
    } });
    await page.getCookies();
    page.setActivePage('fresh-target');
    await page.closeTab(target);
    expect(page.getActivePage()).toBe('fresh-target');
    expect(await page.evaluate('document.title')).toBe('fresh content');
    expect(calls.find(call => call.action === 'close')?.targetId).toBe('old-target');
    expect(calls.find(call => call.recipeCommand?.method === 'Cindy.end')?.targetId).toBe('old-target');
    expect(calls.at(-1)?.targetId).toBe('fresh-target');
    await page.closeTab();
    expect(page.getActivePage()).toBeUndefined();
    await page.dispose();
  });

  it("executes a legacy alias through the real adapter with its original parameter name", async () => {
    const fetch = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({
            info: { name: "example-test", version: "1.2.3" },
            releases: {},
          }),
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const call = vi.fn();
    const result = await runRecipe(
      loadRecipes().get("pypi-package")!,
      { package: "example-test" },
      { call },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject([
      { name: "example-test", latestVersion: "1.2.3" },
    ]);
    expect(fetch.mock.calls[0][0]).toBe(
      "https://pypi.org/pypi/example-test/json",
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("runs a browser pipeline with numeric defaults and the newly returned target", async () => {
    const calls: BrowserControlRequest[] = [];
    const result = await runRecipe(
      loadRecipes().get("bilibili-hot")!,
      {},
      {
        call: async (request) => {
          calls.push(request);
          return {
            ok: true,
            action: request.action,
            data:
              request.action === "open"
                ? { tabId: "new-target" }
                : { result: [{ title: "Example", bvid: "BV-test" }] },
          };
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.output).toMatchObject([{ rank: 1, title: "Example" }]);
    expect(calls[1].targetId).toBe("new-target");
    expect(calls.filter(call => call.action === 'act').map(call => call.request?.fn))
      .toEqual(expect.arrayContaining([expect.stringContaining('ps=20')]));
  });

  it("rejects invalid numeric inputs before any browser operation", async () => {
    const call = vi.fn();
    const result = await runRecipe(
      loadRecipes().get("opencli:bilibili/hot")!,
      { limit: "1;alert(1)" },
      { call },
    );
    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe('input');
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps adapters usable after bad inputs and persists real failures across sessions', async () => {
    const saved = new Map<string, Recipe>();
    let version = 0;
    const call = vi.fn(async (request: BrowserControlRequest) => ({
      ok: false, action: request.action, message: 'page unavailable',
    }));
    const connect = async () => {
      const server = createBrowserMcpServer({
        getRuntime: () => ({ call }),
        getUserRecipes: async () => ({ version: `adapter-maintenance-${version}`, recipes: saved, siteGuides: new Map() }),
        saveUserRecipe: async ({ recipe }) => {
          const parsed = RecipeSchema.parse(recipe);
          saved.set(parsed.id, parsed);
          version++;
          return { ok: true };
        },
      });
      const client = new Client({ name: 'adapter-maintenance', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      return { server, client };
    };
    const run = async (client: Client, inputs: Record<string, unknown>) => {
      const response = await client.callTool({ name: 'call_tool', arguments: {
        name: 'browser', args: { action: 'recipe', recipeId: 'opencli:bilibili/hot', inputs },
      } });
      return JSON.parse((response.content as Array<{ text: string }>)[0].text);
    };
    const first = await connect();
    try {
      expect(await run(first.client, { limit: 'bad' })).toMatchObject({ ok: false, failureKind: 'input' });
      expect(saved.size).toBe(0);
      expect(call).not.toHaveBeenCalled();
      expect(await run(first.client, { limit: 1 })).toMatchObject({ ok: false, failureKind: 'action' });
      expect(saved.get('opencli:bilibili/hot')).toMatchObject({ adapter: 'bilibili/hot', validation: { state: 'suspended' } });
    } finally {
      await first.client.close();
      await first.server.close();
    }
    const attempts = call.mock.calls.length;
    const next = await connect();
    try {
      expect((await run(next.client, { limit: 1 })).message).toContain('暂停');
      expect(call).toHaveBeenCalledTimes(attempts);
    } finally {
      await next.client.close();
      await next.server.close();
    }
  });

  it("does not replay a write after the browser reports an unknown outcome", async () => {
    let writes = 0;
    const result = await runRecipe(
      loadRecipes().get("opencli:twitter/like")!,
      { url: "https://x.com/example/status/12345" },
      {
        targetId: "t",
        call: async (request) => {
          const fn = (request.request as { fn?: string } | undefined)?.fn ?? "";
          if (fn.includes("writeStarted")) {
            writes++;
            return {
              ok: false,
              action: request.action,
              message: "connection lost after dispatch",
            };
          }
          return { ok: true, action: request.action, data: { result: true } };
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(writes).toBe(1);
  });

  it("preserves the CDP session and screenshot bytes, then releases resources", async () => {
    const calls: BrowserControlRequest[] = [];
    const page = new OpenCliPage({
      targetId: "t",
      call: async (request) => {
        calls.push(request);
        return {
          ok: true,
          action: request.action,
          data:
            request.action === "screenshot"
              ? { data: "aW1hZ2U=" }
              : { sessionId: "s", cookies: [] },
        };
      },
    });
    await page.getCookies();
    await page.cdp("DOM.getDocument");
    expect(await page.screenshot()).toBe("aW1hZ2U=");
    await page.dispose();
    expect(
      calls.filter((call) => call.recipeCommand?.method === "Cindy.begin"),
    ).toHaveLength(1);
    expect(
      calls
        .filter(
          (call) =>
            call.recipeCommand && call.recipeCommand.method !== "Cindy.begin",
        )
        .every((call) => call.recipeCommand?.sessionId === "s"),
    ).toBe(true);
    expect(calls.at(-1)?.recipeCommand?.method).toBe("Cindy.end");
  });

  it("exposes the selected catalog and rejects excluded recipes through the public MCP entry", async () => {
    const server = createBrowserMcpServer({
      getRuntime: () => ({ call: vi.fn() }),
    });
    const client = new Client({ name: "recipe-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const query = async (site?: string) => {
      const response = await client.callTool({
        name: "call_tool",
        arguments: {
          name: "browser",
          args: { action: "siteguide", ...(site ? { site } : {}) },
        },
      });
      return JSON.parse((response.content as Array<{ text: string }>)[0].text);
    };
    try {
      const all = await query();
      expect(all.ok).toBe(true);
      expect(all.recipeCount).toBe(loadRecipes().size);
      for (const id of ['weread-official/book', 'minimax/music', 'jira/search', 'confluence/search']) {
        expect(JSON.stringify(all)).not.toContain(`opencli:${id}`);
        const response = await client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'recipe', recipeId: `opencli:${id}` } } });
        expect(JSON.parse((response.content as Array<{ text: string }>)[0].text).ok).toBe(false);
        await expect(executeAdapter(id, {}, {} as IPage)).rejects.toThrow('Unknown bundled adapter');
      }
      for (const id of ['opencli:zlibrary/search', 'opencli:slock/task-create', 'opencli:claude/login', 'opencli:claude/ask', 'opencli:spotify/auth', 'opencli:spotify/status', 'opencli:ones/login', 'opencli:ones/token-info', 'opencli:xiaoyuzhou/history', 'opencli:paperreview/submit', 'opencli:paperreview/review', 'opencli:paperreview/feedback', 'opencli:quark/share-tree', 'opencli:quark/save', 'opencli:kimi/storage-get', 'opencli:kimi/storage-keys', 'opencli:kimi/cookies', 'opencli:kimi/idb-list', 'books-list', 'hockey-search']) {
        expect(JSON.stringify(all)).not.toContain(id);
        const response = await client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: { action: 'recipe', recipeId: id } } });
        expect(JSON.parse((response.content as Array<{ text: string }>)[0].text).ok).toBe(false);
        if (id.startsWith('opencli:')) await expect(executeAdapter(id.slice(8), {}, {} as IPage)).rejects.toThrow('Unknown bundled adapter');
      }
      expect(JSON.stringify(all)).toContain('open-library-search');
      expect(JSON.stringify(all)).toContain('steam-reviews');
      expect(JSON.stringify(all)).toContain('xiaoyuzhou-podcast');
      for (const id of ['instagram/download', 'midjourney/download', 'pixiv/novel-download']) {
        expect(JSON.stringify(all)).not.toContain(`opencli:${id}`);
        await expect(executeAdapter(id, {}, {} as IPage)).rejects.toThrow('Unknown bundled adapter');
      }
      for (const [site, command, arg, expected] of [
        ['gemini', 'image', 'sd', true],
        ['qwen', 'image', 'sd', true],
        ['midjourney', 'generate', 'skip-download', true],
        ['web', 'read', 'stdout', true],
      ] as const) {
        const guide = await query(site);
        expect(guide.recipes.find((recipe: { id: string }) => recipe.id === `opencli:${site}/${command}`).parameters[arg].default).toBe(expected);
      }
      const site = await query("bilibili");
      expect(site.ok).toBe(true);
      expect(
        site.recipes.find(
          (recipe: { id: string }) => recipe.id === "opencli:bilibili/hot",
        ).parameters.limit.default,
      ).toBe(20);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("propagates explicit non-positional option sources to deepseek/ask model selection", async () => {
    const createDeepSeekPage = (url: string) => {
      const clickedRadios: number[] = [];
      let selectModelCalls = 0;
      let sendMessageCalls = 0;
      const radios = [0, 1, 2].map((index) => ({
        getAttribute: (name: string) => (name === "aria-checked" && index === 0 ? "true" : "false"),
        click: () => {
          clickedRadios.push(index);
        },
      }));
      const page = {
        goto: vi.fn(async () => {}),
        wait: vi.fn(async () => {}),
        evaluate: vi.fn(async (js: string) => {
          if (js === "window.location.href") return url;
          if (js.includes('div[role="radio"]')) {
            selectModelCalls++;
            return runInNewContext(js, {
              document: {
                querySelectorAll: (selector: string) => (selector === 'div[role="radio"]' ? radios : []),
              },
            });
          }
          if (js.includes("insertText")) {
            sendMessageCalls++;
            return { ok: true };
          }
          if (js.includes("querySelectorAll('.ds-toggle-button')")) return { ok: true, toggled: false };
          if (js.includes("document.querySelectorAll('.ds-message').length")) return 0;
          if (js.includes("const bubbles = document.querySelectorAll")) {
            return { count: 1, last: "fixture reply", thinkText: null, answerText: null, thinkTime: null };
          }
          throw new Error(`Unexpected evaluate script: ${js}`);
        }),
      } as unknown as IPage;
      return {
        page,
        clickedRadios,
        getSelectModelCalls: () => selectModelCalls,
        getSendMessageCalls: () => sendMessageCalls,
      };
    };

    const freshExpert = createDeepSeekPage("https://chat.deepseek.com/");
    expect(
      await executeAdapter("deepseek/ask", { prompt: "hello", model: "expert" }, freshExpert.page),
    ).toEqual([{ response: "fixture reply" }]);
    expect(freshExpert.getSelectModelCalls()).toBe(1);
    expect(freshExpert.clickedRadios).toEqual([1]);
    expect(freshExpert.getSendMessageCalls()).toBe(1);

    const freshVision = createDeepSeekPage("https://chat.deepseek.com/");
    expect(
      await executeAdapter("deepseek/ask", { prompt: "hello", model: "vision" }, freshVision.page),
    ).toEqual([{ response: "fixture reply" }]);
    expect(freshVision.getSelectModelCalls()).toBe(1);
    expect(freshVision.clickedRadios).toEqual([2]);

    const conversationUrl = "https://chat.deepseek.com/a/chat/s/11111111-1111-1111-1111-111111111111";
    const existingWithModel = createDeepSeekPage(conversationUrl);
    await expect(
      executeAdapter("deepseek/ask", { prompt: "hello", model: "expert" }, existingWithModel.page),
    ).rejects.toThrow("Cannot switch to expert model inside an existing conversation.");
    expect(existingWithModel.getSelectModelCalls()).toBe(0);
    expect(existingWithModel.getSendMessageCalls()).toBe(0);

    const freshDefault = createDeepSeekPage("https://chat.deepseek.com/");
    expect(
      await executeAdapter("deepseek/ask", { prompt: "hello" }, freshDefault.page),
    ).toEqual([{ response: "fixture reply" }]);
    expect(freshDefault.getSelectModelCalls()).toBe(0);
    expect(freshDefault.clickedRadios).toEqual([]);

    const existingDefault = createDeepSeekPage(conversationUrl);
    expect(
      await executeAdapter("deepseek/ask", { prompt: "hello" }, existingDefault.page),
    ).toEqual([{ response: "fixture reply" }]);
    expect(existingDefault.getSelectModelCalls()).toBe(0);

    const existingUndefinedAndSpoofed = createDeepSeekPage(conversationUrl);
    expect(
      await executeAdapter(
        "deepseek/ask",
        { prompt: "hello", model: undefined, __opencliOptionSources: { model: "cli" } },
        existingUndefinedAndSpoofed.page,
      ),
    ).toEqual([{ response: "fixture reply" }]);
    expect(existingUndefinedAndSpoofed.getSelectModelCalls()).toBe(0);

    const existingNullModel = createDeepSeekPage(conversationUrl);
    expect(
      await executeAdapter("deepseek/ask", { prompt: "hello", model: null }, existingNullModel.page),
    ).toEqual([{ response: "fixture reply" }]);
    expect(existingNullModel.getSelectModelCalls()).toBe(0);

    const runnerClickedRadios: number[] = [];
    const runnerRadios = [0, 1, 2].map((index) => ({
      getAttribute: (name: string) => (name === "aria-checked" && index === 0 ? "true" : "false"),
      click: () => {
        runnerClickedRadios.push(index);
      },
    }));
    const runnerResult = await runRecipe(
      loadRecipes().get("opencli:deepseek/ask")!,
      { prompt: "hello", model: "expert" },
      {
        targetId: "deepseek-target",
        call: async (request: BrowserControlRequest) => {
          if (request.action === "act" && request.request?.kind === "evaluate") {
            const fn = request.request.fn ?? "";
            if (fn.includes("MutationObserver")) {
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result: true } };
            }
            if (fn.includes("window.location.href")) {
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result: "https://chat.deepseek.com/" } };
            }
            if (fn.includes("aria-checked")) {
              const result = runInNewContext(`(${fn})()`, {
                document: {
                  querySelectorAll: (selector: string) => (selector === 'div[role="radio"]' ? runnerRadios : []),
                },
              });
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result } };
            }
            if (fn.includes("insertText")) {
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result: { ok: true } } };
            }
            if (fn.includes("querySelectorAll('.ds-toggle-button')")) {
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result: { ok: true, toggled: false } } };
            }
            if (fn.includes("document.querySelectorAll('.ds-message').length")) {
              return { ok: true, action: request.action, data: { targetId: "deepseek-target", result: 0 } };
            }
            if (fn.includes("const bubbles = document.querySelectorAll")) {
              return {
                ok: true,
                action: request.action,
                data: {
                  targetId: "deepseek-target",
                  result: { count: 1, last: "fixture reply", thinkText: null, answerText: null, thinkTime: null },
                },
              };
            }
          }
          throw new Error(`Unexpected browser request: ${JSON.stringify(request)}`);
        },
      },
    );
    expect(runnerResult.ok).toBe(true);
    expect(runnerResult.output).toEqual([{ response: "fixture reply" }]);
    expect(runnerClickedRadios).toEqual([1]);

    expect(
      collectOptionSources(
        [
          { name: "prompt", positional: true, required: true },
          { name: "model" },
          { name: "think", type: "boolean", default: false },
          { name: "timeout", type: "int", default: 120 },
          { name: "file" },
          { name: "search", type: "boolean", default: false },
        ],
        {
          prompt: "hello",
          model: "expert",
          think: false,
          timeout: undefined,
          file: null,
          extra: "ignored",
        },
      ),
    ).toEqual({ model: "cli", think: "cli" });
  });
});
