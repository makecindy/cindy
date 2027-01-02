import {
  resolveScrollDelta,
  SCROLL_IN_PAGE_FN,
  type BrowserActRequest,
  type BrowserControlRequest,
  type BrowserElementQuery,
} from '@cindy/browser-control-runtime';
import type { WebContents } from 'electron';

import type { RsbBrowserAutomationActionKind } from '../../../shared/rsbBrowserBridge.js';

function readValidZoomFactor(target: unknown): number | null {
  try {
    const rawZoom = (target as { getZoomFactor?: () => number } | null | undefined)?.getZoomFactor?.();
    return typeof rawZoom === 'number' && Number.isFinite(rawZoom) && rawZoom > 0
      ? rawZoom
      : null;
  } catch {
    return null;
  }
}

export function resolveCursorCoordinateScale(
  wc: WebContents,
  ownerWebContents?: WebContents | null,
): number {
  const guestZoom = readValidZoomFactor(wc) ?? 1;
  const hostWc =
    ownerWebContents
    ?? (wc as unknown as {
      hostWebContents?: WebContents & { isDestroyed?: () => boolean };
    }).hostWebContents;
  const liveOwner =
    hostWc && (typeof hostWc.isDestroyed !== 'function' || !hostWc.isDestroyed())
      ? hostWc
      : null;
  const ownerZoom = readValidZoomFactor(liveOwner) ?? 1;
  return guestZoom / ownerZoom;
}

const EVALUATE_DOWNLOAD_ENVELOPE_KEY = '__cindyEvaluateDownloadEnvelope_v1';

const UNSAFE_JS_STRING_CHARS: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function encodeJsStringLiteral(value: string): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (ch) => UNSAFE_JS_STRING_CHARS[ch] ?? ch);
}

function buildEvaluateDownloadProbeRunner(cleanupKey: string): string {
  const keyLiteral = encodeJsStringLiteral(cleanupKey);
  return `function(runCandidate) {
    var mayStartDownload = false;
    var mark = function() { mayStartDownload = true; };
    var restores = [];
    var cleaned = false;
    var cleanupHost = typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : null);
    var cleanup = function() {
      if (cleaned) return;
      cleaned = true;
      if (cleanupHost) {
        try {
          if (cleanupHost[${keyLiteral}] === cleanup) delete cleanupHost[${keyLiteral}];
        } catch (_) {}
      }
      for (var i = restores.length - 1; i >= 0; i -= 1) {
        try { restores[i](); } catch (_) {}
      }
    };
    if (cleanupHost) {
      try {
        Object.defineProperty(cleanupHost, ${keyLiteral}, {
          value: cleanup,
          configurable: true,
          writable: true,
          enumerable: false,
        });
      } catch (_) {}
    }
    var patch = function(obj, key, wrap) {
      if (!obj) return;
      try {
        var orig = obj[key];
        if (typeof orig !== "function") return;
        var hasOwn = Object.prototype.hasOwnProperty.call(obj, key);
        var desc = hasOwn ? Object.getOwnPropertyDescriptor(obj, key) : null;
        if (desc && desc.writable === false && desc.configurable === false) {
          mark();
          return;
        }
        var wrapped = wrap(orig);
        obj[key] = wrapped;
        if (obj[key] !== wrapped) {
          mark();
          return;
        }
        restores.push(function() {
          try {
            if (obj[key] !== wrapped) return;
            if (hasOwn) obj[key] = orig;
            else delete obj[key];
          } catch (_) {}
        });
      } catch (_) {
        mark();
      }
    };
    var markAndForward = function(orig) {
      return function() {
        mark();
        return orig.apply(this, arguments);
      };
    };
    var host = typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : null);
    var pendingTimeouts = new Set();
    var pendingIntervals = new Set();
    var pendingRafs = new Set();
    var pendingIdleCallbacks = new Set();
    var pendingRequests = 0;
    var trackAsyncPromise = function(orig) {
      return function() {
        var ret = orig.apply(this, arguments);
        if (ret && typeof ret.then === "function") {
          pendingRequests += 1;
          var dec = function() {
            Promise.resolve().then(function() {
              pendingRequests = Math.max(0, pendingRequests - 1);
            });
          };
          ret.then(dec, dec);
        }
        return ret;
      };
    };
    var trackLoadEndTarget = function(orig) {
      return function() {
        pendingRequests += 1;
        var settled = false;
        var done = function() {
          if (settled) return;
          settled = true;
          pendingRequests = Math.max(0, pendingRequests - 1);
        };
        try {
          if (this && typeof this.addEventListener === "function") {
            this.addEventListener("loadend", done, { once: true });
          } else {
            mark();
            done();
          }
          return orig.apply(this, arguments);
        } catch (err) {
          done();
          throw err;
        }
      };
    };
    if (typeof HTMLElement !== "undefined") patch(HTMLElement.prototype, "click", markAndForward);
    if (typeof HTMLAnchorElement !== "undefined" && Object.prototype.hasOwnProperty.call(HTMLAnchorElement.prototype, "click")) {
      patch(HTMLAnchorElement.prototype, "click", markAndForward);
    }
    if (typeof EventTarget !== "undefined") {
      patch(EventTarget.prototype, "dispatchEvent", function(orig) {
        return function(ev) {
          if (ev && (ev.type === "click" || ev.type === "auxclick" || ev.type === "submit")) mark();
          return orig.apply(this, arguments);
        };
      });
    }
    if (typeof HTMLFormElement !== "undefined") {
      patch(HTMLFormElement.prototype, "submit", markAndForward);
      patch(HTMLFormElement.prototype, "requestSubmit", markAndForward);
    }
    if (typeof MessagePort !== "undefined") patch(MessagePort.prototype, "postMessage", markAndForward);
    if (typeof BroadcastChannel !== "undefined") patch(BroadcastChannel.prototype, "postMessage", markAndForward);
    if (typeof Worker !== "undefined") patch(Worker.prototype, "postMessage", markAndForward);
    if (typeof ServiceWorker !== "undefined") patch(ServiceWorker.prototype, "postMessage", markAndForward);
    if (host) {
      patch(host, "open", markAndForward);
      patch(host, "postMessage", markAndForward);
      patch(host, "setTimeout", function(orig) {
        return function() {
          var args = Array.prototype.slice.call(arguments);
          var cb = args[0];
          if (typeof cb !== "function") {
            mark();
            return orig.apply(this, args);
          }
          var done = false;
          var id;
          args[0] = function() {
            done = true;
            pendingTimeouts.delete(id);
            return cb.apply(this, arguments);
          };
          id = orig.apply(this, args);
          if (!done) pendingTimeouts.add(id);
          return id;
        };
      });
      patch(host, "clearTimeout", function(orig) {
        return function(id) {
          pendingTimeouts.delete(id);
          return orig.apply(this, arguments);
        };
      });
      patch(host, "setInterval", function(orig) {
        return function() {
          var id = orig.apply(this, arguments);
          pendingIntervals.add(id);
          return id;
        };
      });
      patch(host, "clearInterval", function(orig) {
        return function(id) {
          pendingIntervals.delete(id);
          return orig.apply(this, arguments);
        };
      });
      patch(host, "requestAnimationFrame", function(orig) {
        return function(cb) {
          if (typeof cb !== "function") {
            mark();
            return orig.apply(this, arguments);
          }
          var done = false;
          var id;
          id = orig.call(this, function() {
            done = true;
            pendingRafs.delete(id);
            return cb.apply(this, arguments);
          });
          if (!done) pendingRafs.add(id);
          return id;
        };
      });
      patch(host, "cancelAnimationFrame", function(orig) {
        return function(id) {
          pendingRafs.delete(id);
          return orig.apply(this, arguments);
        };
      });
      patch(host, "requestIdleCallback", function(orig) {
        return function() {
          var args = Array.prototype.slice.call(arguments);
          var cb = args[0];
          if (typeof cb !== "function") {
            mark();
            return orig.apply(this, args);
          }
          var done = false;
          var id;
          args[0] = function() {
            done = true;
            pendingIdleCallbacks.delete(id);
            return cb.apply(this, arguments);
          };
          id = orig.apply(this, args);
          if (!done) pendingIdleCallbacks.add(id);
          return id;
        };
      });
      patch(host, "cancelIdleCallback", function(orig) {
        return function(id) {
          pendingIdleCallbacks.delete(id);
          return orig.apply(this, arguments);
        };
      });
      patch(host, "fetch", trackAsyncPromise);
    }
    if (typeof Response !== "undefined" && Response.prototype) {
      patch(Response.prototype, "blob", trackAsyncPromise);
      patch(Response.prototype, "arrayBuffer", trackAsyncPromise);
      patch(Response.prototype, "text", trackAsyncPromise);
      patch(Response.prototype, "json", trackAsyncPromise);
      patch(Response.prototype, "bytes", trackAsyncPromise);
    }
    if (typeof Blob !== "undefined" && Blob.prototype) {
      patch(Blob.prototype, "arrayBuffer", trackAsyncPromise);
      patch(Blob.prototype, "text", trackAsyncPromise);
      patch(Blob.prototype, "bytes", trackAsyncPromise);
    }
    if (typeof FileReader !== "undefined" && FileReader.prototype) {
      patch(FileReader.prototype, "readAsDataURL", trackLoadEndTarget);
      patch(FileReader.prototype, "readAsArrayBuffer", trackLoadEndTarget);
      patch(FileReader.prototype, "readAsText", trackLoadEndTarget);
      patch(FileReader.prototype, "readAsBinaryString", trackLoadEndTarget);
    }
    if (typeof HTMLCanvasElement !== "undefined" && HTMLCanvasElement.prototype) {
      patch(HTMLCanvasElement.prototype, "toBlob", function(orig) {
        return function() {
          var args = Array.prototype.slice.call(arguments);
          var cb = args[0];
          if (typeof cb !== "function") {
            mark();
            return orig.apply(this, args);
          }
          pendingRequests += 1;
          var settled = false;
          var finish = function() {
            if (settled) return;
            settled = true;
            pendingRequests -= 1;
          };
          args[0] = function() {
            try {
              var cbResult = cb.apply(this, arguments);
              if (cbResult && typeof cbResult.then === "function") {
                var settleAfter = function() {
                  Promise.resolve().then(finish);
                };
                cbResult.then(settleAfter, settleAfter);
              } else {
                finish();
              }
              return cbResult;
            } catch (err) {
              finish();
              throw err;
            }
          };
          try {
            return orig.apply(this, args);
          } catch (err) {
            finish();
            throw err;
          }
        };
      });
    }
    if (typeof OffscreenCanvas !== "undefined" && OffscreenCanvas.prototype) {
      patch(OffscreenCanvas.prototype, "convertToBlob", trackAsyncPromise);
    }
    if (typeof URL !== "undefined") patch(URL, "createObjectURL", markAndForward);
    if (typeof XMLHttpRequest !== "undefined") {
      patch(XMLHttpRequest.prototype, "send", trackLoadEndTarget);
    }
    var initialHash = typeof location !== "undefined" && typeof location.hash === "string"
      ? location.hash
      : null;
    if (typeof window !== "undefined") {
      if (window.navigation && typeof window.navigation.addEventListener === "function") {
        var onNavigate = function() {
          mark();
        };
        try {
          window.navigation.addEventListener("navigate", onNavigate);
          restores.push(function() { window.navigation.removeEventListener("navigate", onNavigate); });
        } catch (_) {
          mark();
        }
      }
      if (typeof window.addEventListener === "function") {
        try {
          window.addEventListener("beforeunload", mark);
          restores.push(function() { window.removeEventListener("beforeunload", mark); });
        } catch (_) {}
      }
    }
    var inspectMutations = function(records) {
      if (!records) return;
      for (var i = 0; i < records.length; i += 1) {
        var rec = records[i];
        if (rec.type === "attributes") {
          var t = rec.target && rec.target.tagName;
          if (t === "IFRAME" || t === "OBJECT" || t === "EMBED") {
            mark();
            return;
          }
        } else if (rec.type === "childList" && rec.addedNodes) {
          for (var j = 0; j < rec.addedNodes.length; j += 1) {
            var n = rec.addedNodes[j];
            if (!n || n.nodeType !== 1) continue;
            var tag = n.tagName;
            if (tag === "IFRAME" || tag === "OBJECT" || tag === "EMBED" || tag === "META") {
              mark();
              return;
            }
            if (typeof n.querySelector === "function" && n.querySelector("iframe,object,embed,meta[http-equiv]")) {
              mark();
              return;
            }
          }
        }
      }
    };
    var observer = null;
    if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {
      try {
        observer = new MutationObserver(inspectMutations);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["src"],
        });
        restores.push(function() { observer.disconnect(); });
      } catch (_) {
        mark();
      }
    }
    return Promise.resolve().then(function() {
      return runCandidate();
    }).then(function(result) {
      return Promise.resolve().then(function() {
        return Promise.resolve().then(function() {
          if (observer) inspectMutations(observer.takeRecords());
          if (
            pendingTimeouts.size > 0
            || pendingIntervals.size > 0
            || pendingRafs.size > 0
            || pendingIdleCallbacks.size > 0
            || pendingRequests > 0
            || (initialHash !== null && typeof location !== "undefined" && location.hash !== initialHash)
          ) {
            mark();
          }
          cleanup();
          return { ${EVALUATE_DOWNLOAD_ENVELOPE_KEY}: true, value: result, mayStartDownload: mayStartDownload };
        });
      });
    }, function(err) {
      cleanup();
      throw err;
    });
  }`;
}

function buildProbeCleanupExpression(cleanupKey: string): string {
  const keyLiteral = encodeJsStringLiteral(cleanupKey);
  return `(() => {
    var host = typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : null);
    if (!host) return false;
    var fn = host[${keyLiteral}];
    if (typeof fn === "function") {
      try { fn(); } catch (_) {}
      return true;
    }
    return false;
  })()`;
}

const PROBE_CLEANUP_FUNCTION_DECLARATION = `function(cleanupKey) {
  var host = typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : null);
  if (!host) return false;
  var fn = host[cleanupKey];
  if (typeof fn === "function") {
    try { fn(); } catch (_) {}
    return true;
  }
  return false;
}`;

function buildProbedEvaluateExpression(fnSource: string, cleanupKey: string): string {
  return `(() => {
    var candidate = (0, eval)("(" + ${encodeJsStringLiteral(fnSource)} + ")");
    if (typeof candidate !== "function") {
      throw new Error("evaluate source did not produce a function");
    }
    return (${buildEvaluateDownloadProbeRunner(cleanupKey)})(function() { return candidate(); });
  })()`;
}

function buildProbedCallFunctionOnDeclaration(cleanupKey: string): string {
  return `function(fnSource) {
    var candidate = (0, eval)("(" + fnSource + ")");
    if (typeof candidate !== "function") {
      throw new Error("evaluate source did not produce a function");
    }
    var target = this;
    return (${buildEvaluateDownloadProbeRunner(cleanupKey)})(function() { return candidate(target); });
  }`;
}

export interface RsbAutomationCursorSignal {
  x: number;
  y: number;
  action: RsbBrowserAutomationActionKind;
  pressed?: boolean;
}

interface AutomationLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface DebuggerTransport {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
}

interface AxValue {
  value?: unknown;
}

interface RawAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface SnapshotRef {
  role: string;
  name?: string;
  value?: string;
  backendDOMNodeId: number;
}

interface SnapshotTreeNode extends SnapshotRef {
  nodeId: string;
  children: number[];
  depth: number;
  ref?: string;
  url?: string;
}

interface ResolvedNode {
  objectId: string;
  backendDOMNodeId?: number;
}

export interface RsbSnapshotResult {
  format: 'ai' | 'aria';
  targetId: string;
  url: string;
  snapshot?: string;
  refs?: Record<string, SnapshotRef>;
  resources?: Array<{
    kind: string;
    url: string;
    label?: string;
  }>;
  barrier?: {
    kind: 'human-verification';
    evidence: string[];
  };
  nodes?: Array<{
    ref?: string;
    role: string;
    name?: string;
    value?: string;
    backendDOMNodeId: number;
  }>;
  stats: {
    lines: number;
    chars: number;
    refs: number;
    interactive: number;
  };
}

export interface RsbActResult {
  tabId: string;
  kind: BrowserActRequest['kind'];
  [key: string]: unknown;
}

export interface HumanVerificationBarrier {
  kind: 'human-verification';
  evidence: string[];
}

interface PageInspection {
  resources: Array<{ kind: string; url: string; label?: string }>;
  barrier?: HumanVerificationBarrier;
}

const INTERACTIVE_ROLES = new Set([
  'alertdialog',
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);

const STRUCTURAL_ROLES = new Set([
  'generic',
  'group',
  'list',
  'none',
  'presentation',
  'rootwebarea',
]);

const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const MAX_SNAPSHOT_REFS = 2_000;
const EFFICIENT_SNAPSHOT_MAX_CHARS = 8_000;
const EFFICIENT_SNAPSHOT_DEPTH = 6;

function axText(value: AxValue | undefined): string {
  const raw = value?.value;
  if (raw === undefined || raw === null) return '';
  return typeof raw === 'string' ? raw : String(raw);
}

function finiteNonNegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} requires a non-negative finite number`);
  }
  return value;
}

function positiveInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function escapeSnapshotText(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replace(/\s+/g, ' ').trim();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface LayoutMetricsViewport {
  clientWidth?: unknown;
  clientHeight?: unknown;
}

interface LayoutMetricsResult {
  cssVisualViewport?: LayoutMetricsViewport;
  cssLayoutViewport?: LayoutMetricsViewport;
  visualViewport?: LayoutMetricsViewport;
  layoutViewport?: LayoutMetricsViewport;
}

export async function assertNonZeroGuestViewport(
  send: DebuggerTransport['sendCommand'],
): Promise<void> {
  let raw: unknown;
  try {
    raw = await send('Page.getLayoutMetrics');
  } catch {
    return;
  }
  if (!raw || typeof raw !== 'object') return;
  const metrics = raw as LayoutMetricsResult;
  const viewport =
    metrics.cssVisualViewport ??
    metrics.visualViewport ??
    metrics.cssLayoutViewport ??
    metrics.layoutViewport;
  if (!viewport || typeof viewport !== 'object') return;
  const width = viewport.clientWidth;
  const height = viewport.clientHeight;
  if (typeof width !== 'number' || typeof height !== 'number') return;
  if (width <= 0 || height <= 0) {
    throw new Error(
      `embedded browser viewport has zero size (${width}x${height}); input was not delivered`,
    );
  }
}

function getDebugger(wc: WebContents): DebuggerTransport {
  const candidate = (wc as unknown as { debugger?: DebuggerTransport }).debugger;
  if (!candidate) {
    throw new Error('webContents debugger is unavailable');
  }
  return candidate;
}

function buildSnapshotTree(nodes: RawAxNode[]): { tree: SnapshotTreeNode[]; roots: number[] } {
  const tree: SnapshotTreeNode[] = [];
  const byId = new Map<string, number>();
  for (const raw of nodes) {
    const nodeId = raw.nodeId;
    const backendDOMNodeId = raw.backendDOMNodeId;
    if (
      raw.ignored === true ||
      typeof nodeId !== 'string' ||
      nodeId === '' ||
      typeof backendDOMNodeId !== 'number' ||
      backendDOMNodeId <= 0
    ) {
      continue;
    }
    byId.set(nodeId, tree.length);
    tree.push({
      nodeId,
      role: axText(raw.role).toLowerCase() || 'unknown',
      name: axText(raw.name) || undefined,
      value: axText(raw.value) || undefined,
      backendDOMNodeId,
      children: [],
      depth: 0,
    });
  }

  const rawById = new Map(
    nodes
      .filter((node): node is RawAxNode & { nodeId: string } => typeof node.nodeId === 'string')
      .map((node) => [node.nodeId, node]),
  );
  const childIndexes = new Set<number>();
  const visibleChildren = (rawId: string, seen = new Set<string>()): number[] => {
    if (seen.has(rawId)) return [];
    seen.add(rawId);
    const raw = rawById.get(rawId);
    const result: number[] = [];
    for (const childId of raw?.childIds ?? []) {
      const childIndex = byId.get(childId);
      if (childIndex !== undefined) {
        result.push(childIndex);
      } else {
        result.push(...visibleChildren(childId, new Set(seen)));
      }
    }
    return result;
  };
  for (let index = 0; index < tree.length; index += 1) {
    tree[index].children = visibleChildren(tree[index].nodeId);
    for (const childIndex of tree[index].children) childIndexes.add(childIndex);
  }

  const roots = tree.map((_node, index) => index).filter((index) => !childIndexes.has(index));
  const stack = (roots.length > 0 ? roots : tree.length > 0 ? [0] : []).map((index) => ({
    index,
    depth: 0,
  }));
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const node = tree[current.index];
    node.depth = current.depth;
    for (const child of node.children.toReversed()) {
      stack.push({ index: child, depth: current.depth + 1 });
    }
  }
  return { tree, roots };
}

function shouldReference(node: SnapshotTreeNode): boolean {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  return Boolean(node.name) && !STRUCTURAL_ROLES.has(node.role);
}

function shouldRender(node: SnapshotTreeNode, req: BrowserControlRequest): boolean {
  if (typeof req.depth === 'number' && node.depth > req.depth) return false;
  if (req.interactive === true) return INTERACTIVE_ROLES.has(node.role);
  if (req.compact === true && STRUCTURAL_ROLES.has(node.role) && !node.name && !node.ref) {
    return false;
  }
  return true;
}

function renderSnapshotTree(
  tree: SnapshotTreeNode[],
  roots: number[],
  req: BrowserControlRequest,
): string[] {
  const lines: string[] = [];
  const visit = (index: number): void => {
    const node = tree[index];
    if (!node) return;
    if (shouldRender(node, req)) {
      const name = node.name ? ` "${escapeSnapshotText(node.name)}"` : '';
      const ref = node.ref ? ` [ref=${node.ref}]` : '';
      const value = node.value ? ` value="${escapeSnapshotText(node.value)}"` : '';
      const url = node.url ? ` [url=${node.url}]` : '';
      lines.push(`${'  '.repeat(node.depth)}- ${node.role}${name}${ref}${value}${url}`);
    }
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return lines;
}

function truncateSnapshotLines(lines: string[], maxChars: number | undefined): string[] {
  if (maxChars === undefined || maxChars === 0) return lines;
  if (maxChars <= 0) return [];
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    const added = line.length + (out.length > 0 ? 1 : 0);
    if (used + added > maxChars) break;
    out.push(line);
    used += added;
  }
  return out;
}

function visibleRefs(
  refs: Record<string, SnapshotRef>,
  lines: string[],
): Record<string, SnapshotRef> {
  const rendered = lines.join('\n');
  return Object.fromEntries(
    Object.entries(refs).filter(([ref]) => rendered.includes(`[ref=${ref}]`)),
  );
}

async function resolveHref(
  send: DebuggerTransport['sendCommand'],
  backendDOMNodeId: number,
): Promise<string | undefined> {
  const resolved = (await send('DOM.resolveNode', { backendNodeId: backendDOMNodeId })) as {
    object?: { objectId?: string };
  };
  const objectId = resolved.object?.objectId;
  if (!objectId) return undefined;
  try {
    const result = (await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function() { return typeof this.href === "string" ? this.href : ""; }',
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    return typeof result.result?.value === 'string' && result.result.value !== ''
      ? result.result.value
      : undefined;
  } finally {
    await releaseObject(send, objectId);
  }
}

async function releaseObject(
  send: DebuggerTransport['sendCommand'],
  objectId: string | undefined,
): Promise<void> {
  if (!objectId) return;
  await send('Runtime.releaseObject', { objectId }).catch(() => undefined);
}

async function inspectPage(
  send: DebuggerTransport['sendCommand'],
  includeResources: boolean,
): Promise<PageInspection> {
  const evaluated = (await send('Runtime.evaluate', {
    expression: `(() => {
      const normalize = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
      const pageText = normalize(document.body?.innerText || "").slice(0, 6000);
      const title = normalize(document.title);
      const evidence = [];
      const titleMatch = /(verify you are human|checking your browser|just a moment|unusual traffic|captcha|人机验证|安全验证|访问验证)/i.test(title);
      if (titleMatch) {
        evidence.push("page title indicates manual verification");
      }
      const challengeSelector = [
        '[data-sitekey]',
        'iframe[src*="captcha" i]',
        'iframe[src*="challenge" i]',
        '[id*="captcha" i]',
        '[class*="captcha" i]',
      ].join(",");
      const verificationControl = [...document.querySelectorAll(challengeSelector)].find((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width >= 20 && rect.height >= 20 && style.visibility !== "hidden" && style.display !== "none";
      });
      if (verificationControl) {
        evidence.push("page contains a verification control");
      }
      const textMatch = /(verify you are human|checking your browser|unusual traffic|complete the security check|i['’]?m not a robot|人机验证|安全验证|访问验证)/i.test(pageText);
      if (textMatch) {
        evidence.push("page text asks for a manual check");
      }
      const verificationBlocked = titleMatch || Boolean(verificationControl && textMatch);

      const resources = [];
      if (${JSON.stringify(includeResources)}) {
        const seen = new Set();
        const add = (kind, raw, label) => {
          if (resources.length >= 200) return;
          let url;
          try {
            url = new URL(String(raw || ""), document.baseURI);
          } catch {
            return;
          }
          if (!["http:", "https:"].includes(url.protocol)) return;
          const href = url.href;
          if (seen.has(href)) return;
          seen.add(href);
          const item = { kind, url: href };
          const text = normalize(label);
          if (text) item.label = text.slice(0, 200);
          resources.push(item);
        };
        document.querySelectorAll('img[src],video[src],audio[src],source[src],a[download][href],link[rel~="stylesheet"][href],link[rel~="icon"][href],link[rel="manifest"][href]').forEach((element) => {
          const tag = element.tagName.toLowerCase();
          const rel = normalize(element.getAttribute("rel")).toLowerCase();
          const kind = tag === "img"
            ? "image"
            : tag === "video" || tag === "source" && element.parentElement?.tagName.toLowerCase() === "video"
              ? "video"
              : tag === "audio" || tag === "source" && element.parentElement?.tagName.toLowerCase() === "audio"
                ? "audio"
                : tag === "a"
                  ? "download"
                  : rel.includes("stylesheet")
                    ? "stylesheet"
                    : "link";
          add(kind, element.getAttribute("src") || element.getAttribute("href"), element.getAttribute("alt") || element.getAttribute("download") || element.getAttribute("title"));
        });
      }
      return {
        resources,
        ...(verificationBlocked ? { barrier: { kind: "human-verification", evidence: [...new Set(evidence)] } } : {}),
      };
    })()`,
    awaitPromise: true,
    returnByValue: true,
  })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
  if (evaluated.exceptionDetails) {
    throw new Error(evaluated.exceptionDetails.text ?? 'page inspection failed');
  }
  const value = evaluated.result?.value;
  if (!value || typeof value !== 'object') return { resources: [] };
  const raw = value as {
    resources?: unknown;
    barrier?: { kind?: unknown; evidence?: unknown };
  };
  const resources: PageInspection['resources'] = [];
  if (Array.isArray(raw.resources)) {
    for (const entry of raw.resources.slice(0, 200)) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as { kind?: unknown; url?: unknown; label?: unknown };
      if (typeof item.kind !== 'string' || typeof item.url !== 'string') continue;
      if (item.url.length > 4096) continue;
      try {
        const parsed = new URL(item.url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        if (parsed.username || parsed.password) continue;
      } catch {
        continue;
      }
      resources.push({
        kind: item.kind.slice(0, 32),
        url: item.url,
        ...(typeof item.label === 'string' && item.label !== ''
          ? { label: item.label.slice(0, 200) }
          : {}),
      });
    }
  }
  const evidence = Array.isArray(raw.barrier?.evidence)
    ? raw.barrier.evidence.filter((item): item is string => typeof item === 'string').slice(0, 8)
    : [];
  return {
    resources,
    ...(evidence.length > 0 ? { barrier: { kind: 'human-verification', evidence } } : {}),
  };
}

async function resolveSelector(
  send: DebuggerTransport['sendCommand'],
  selector: string,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  options?: { allowHidden?: boolean },
): Promise<ResolvedNode> {
  return resolveElementQuery(send, { css: selector }, timeoutMs, options);
}

async function resolveFrameRoot(
  send: DebuggerTransport['sendCommand'],
  selector: string,
  timeoutMs?: number,
): Promise<{ frameId: string; nodeId?: number }> {
  const frame = await resolveSelector(send, selector, timeoutMs);
  try {
    const described = (await send('DOM.describeNode', {
      backendNodeId: frame.backendDOMNodeId,
      depth: 1,
    })) as {
      node?: {
        frameId?: string;
        contentDocument?: { frameId?: string; nodeId?: number };
      };
    };
    const frameId = described.node?.contentDocument?.frameId ?? described.node?.frameId;
    if (!frameId) throw new Error(`frame selector did not resolve to an iframe: ${selector}`);
    return {
      frameId,
      ...(described.node?.contentDocument?.nodeId
        ? { nodeId: described.node.contentDocument.nodeId }
        : {}),
    };
  } finally {
    await releaseObject(send, frame.objectId);
  }
}

async function resolveSelectorInFrame(
  send: DebuggerTransport['sendCommand'],
  frameNodeId: number,
  selector: string,
): Promise<ResolvedNode> {
  const queried = (await send('DOM.querySelector', {
    nodeId: frameNodeId,
    selector,
  })) as { nodeId?: number };
  if (!queried.nodeId) throw new Error(`selector not found in frame: ${selector}`);
  const described = (await send('DOM.describeNode', {
    nodeId: queried.nodeId,
  })) as { node?: { backendNodeId?: number } };
  if (!described.node?.backendNodeId) {
    throw new Error(`selector could not be resolved in frame: ${selector}`);
  }
  return {
    objectId: '',
    backendDOMNodeId: described.node.backendNodeId,
  };
}

async function resolveElementQuery(
  send: DebuggerTransport['sendCommand'],
  query: BrowserElementQuery,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  options?: { allowHidden?: boolean },
): Promise<ResolvedNode> {
  if (query.index !== undefined && (!Number.isInteger(query.index) || query.index < 0)) {
    throw new Error('element query index must be a non-negative integer');
  }
  const hasLookupField = [
    query.css,
    query.role,
    query.name,
    query.text,
    query.label,
    query.placeholder,
    query.testId,
  ].some((value) => typeof value === 'string' && value !== '');
  if (!hasLookupField) {
    throw new Error('element query requires at least one field');
  }
  const boundedTimeout = positiveInt(timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
  const allowHidden = options?.allowHidden === true;
  const evaluated = (await send('Runtime.evaluate', {
    expression: `(() => {
      const query = ${JSON.stringify(query)};
      const deadline = Date.now() + ${boundedTimeout};
      const normalize = (value) => String(value ?? "").replace(/\\s+/g, " ").trim();
      const equals = (actual, expected) => {
        const left = normalize(actual);
        const right = normalize(expected);
        return query.exact === true ? left === right : left.toLowerCase().includes(right.toLowerCase());
      };
      const implicitRole = (element) => {
        const explicit = element.getAttribute("role");
        if (explicit) return explicit.toLowerCase();
        const tag = element.tagName.toLowerCase();
        if (tag === "article") return "article";
        if (tag === "aside") return "complementary";
        if (tag === "header") return element.closest("article,aside,main,nav,section") ? "generic" : "banner";
        if (tag === "footer") return element.closest("article,aside,main,nav,section") ? "generic" : "contentinfo";
        if (tag === "form") return "form";
        if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") return "heading";
        if (tag === "img") return element.getAttribute("alt") === "" ? "presentation" : "img";
        if (tag === "main") return "main";
        if (tag === "nav") return "navigation";
        if (tag === "section") return element.getAttribute("aria-label") ? "region" : "generic";
        if (tag === "table") return "table";
        if (tag === "tr") return "row";
        if (tag === "td" || tag === "th") return element.tagName === "TH" ? "columnheader" : "cell";
        if (tag === "li") return "listitem";
        if (tag === "ul" || tag === "ol") return "list";
        if (tag === "output") return "status";
        if (tag === "button") return "button";
        if (tag === "a" && element.hasAttribute("href")) return "link";
        if (tag === "select") return element.multiple ? "listbox" : "combobox";
        if (tag === "textarea") return "textbox";
        if (tag === "option") return "option";
        if (tag === "input") {
          const type = String(element.type || "text").toLowerCase();
          if (["button", "submit", "reset", "image"].includes(type)) return "button";
          if (type === "checkbox") return "checkbox";
          if (type === "radio") return "radio";
          if (type === "range") return "slider";
          if (type === "number") return "spinbutton";
          if (type === "search") return "searchbox";
          if (!["hidden", "file"].includes(type)) return "textbox";
        }
        return "";
      };
      const labelText = (element) => {
        if (element.labels?.length) {
          return Array.from(element.labels).map((label) => label.textContent || "").join(" ");
        }
        const id = element.getAttribute("id");
        if (id) {
          const escaped = globalThis.CSS?.escape ? CSS.escape(id) : id.replace(/["\\\\]/g, "\\\\$&");
          const label = document.querySelector('label[for="' + escaped + '"]');
          if (label) return label.textContent || "";
        }
        return element.closest("label")?.textContent || "";
      };
      const accessibleName = (element) => {
        const labelledBy = element.getAttribute("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
          if (normalize(text)) return text;
        }
        return element.getAttribute("aria-label")
          || labelText(element)
          || element.getAttribute("alt")
          || element.getAttribute("title")
          || (element instanceof HTMLInputElement ? element.value : "")
          || element.textContent
          || "";
      };
      const visible = (element) => {
        if (!element.isConnected) return false;
        if (${JSON.stringify(allowHidden)} && element instanceof HTMLInputElement && element.type === "file") {
          return !element.disabled && element.getAttribute("aria-disabled") !== "true";
        }
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const matches = (element) => {
        if (query.role && implicitRole(element) !== String(query.role).toLowerCase()) return false;
        if (query.name && !equals(accessibleName(element), query.name)) return false;
        if (query.text && !equals(element.textContent, query.text)) return false;
        if (query.label && !equals(labelText(element), query.label)) return false;
        if (query.placeholder && !equals(element.getAttribute("placeholder"), query.placeholder)) return false;
        if (query.testId && element.getAttribute("data-testid") !== query.testId) return false;
        return visible(element);
      };
      return new Promise((resolve, reject) => {
        const poll = () => {
          let candidates;
          try {
            candidates = Array.from(document.querySelectorAll(query.css || "*")).filter(matches);
            const hasNarrowingField = Boolean(
              query.css || query.role || query.name || query.label || query.placeholder || query.testId
            );
            if (query.text && !hasNarrowingField) {
              candidates = candidates.filter((element) => (
                !Array.from(element.children).some((child) => (
                  visible(child) && equals(child.textContent, query.text)
                ))
              ));
            }
          } catch (error) {
            reject(error);
            return;
          }
          const index = Number.isInteger(query.index) ? query.index : null;
          if (index !== null && candidates[index]) {
            resolve(candidates[index]);
            return;
          }
          if (index === null && candidates.length === 1) {
            resolve(candidates[0]);
            return;
          }
          if (index === null && candidates.length > 1) {
            reject(new Error("element query matched " + candidates.length + " elements; provide index"));
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error("element query timed out"));
            return;
          }
          setTimeout(poll, 100);
        };
        poll();
      });
    })()`,
    awaitPromise: true,
    returnByValue: false,
    timeout: boundedTimeout + 1_000,
  })) as {
    result?: { objectId?: string; subtype?: string };
    exceptionDetails?: {
      text?: string;
      exception?: { description?: string; value?: unknown };
    };
  };
  if (evaluated.exceptionDetails) {
    const details = evaluated.exceptionDetails;
    const message =
      details.exception?.description ??
      (typeof details.exception?.value === 'string' ? details.exception.value : undefined) ??
      details.text ??
      'element query failed';
    throw new Error(message);
  }
  const objectId = evaluated.result?.objectId;
  if (!objectId || evaluated.result?.subtype === 'null') {
    throw new Error('element query did not resolve to an element');
  }
  const described = (await send('DOM.describeNode', { objectId })) as {
    node?: { backendNodeId?: number };
  };
  return { objectId, backendDOMNodeId: described.node?.backendNodeId };
}

async function resolveRef(
  send: DebuggerTransport['sendCommand'],
  target: SnapshotRef,
): Promise<ResolvedNode> {
  const resolved = (await send('DOM.resolveNode', {
    backendNodeId: target.backendDOMNodeId,
  })) as { object?: { objectId?: string } };
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    throw new Error('snapshot ref is stale; take a new snapshot');
  }
  return { objectId, backendDOMNodeId: target.backendDOMNodeId };
}

async function callOnNode<T>(
  send: DebuggerTransport['sendCommand'],
  objectId: string,
  functionDeclaration: string,
  args?: unknown[],
): Promise<T> {
  const result = (await send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration,
    arguments: args?.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  })) as {
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'page script failed',
    );
  }
  return result.result?.value as T;
}

async function scrollWithinPage(
  send: DebuggerTransport['sendCommand'],
  target: ResolvedNode | undefined,
  deltaX: number,
  deltaY: number,
): Promise<unknown> {
  if (target) {
    return callOnNode(
      send,
      target.objectId,
      `function(dx, dy) { return (${SCROLL_IN_PAGE_FN})(this, null, dx, dy); }`,
      [deltaX, deltaY],
    );
  }
  const evaluated = (await send('Runtime.evaluate', {
    expression: `(${SCROLL_IN_PAGE_FN})(null, null, ${deltaX}, ${deltaY})`,
    returnByValue: true,
  })) as {
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (evaluated.exceptionDetails) {
    throw new Error(
      evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        'page scroll failed',
    );
  }
  return evaluated.result?.value;
}

async function withReleasedNode<T>(
  send: DebuggerTransport['sendCommand'],
  resolve: () => Promise<ResolvedNode>,
  body: (node: ResolvedNode) => Promise<T>,
): Promise<T> {
  const node = await resolve();
  try {
    return await body(node);
  } finally {
    await releaseObject(send, node.objectId);
  }
}

async function fillNode(
  send: DebuggerTransport['sendCommand'],
  target: ResolvedNode,
  value: unknown,
  declaredType?: string,
): Promise<void> {
  await callOnNode(
    send,
    target.objectId,
    `function(value, declaredType) {
      const type = String(declaredType || (
        this instanceof HTMLInputElement ? this.type : ""
      )).toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (!(this instanceof HTMLInputElement)) {
          throw new Error("checkbox/radio fill target is not an input");
        }
        const checked = value === true || value === 1 || value === "1" || value === "true";
        if (this.checked !== checked) {
          const setter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            "checked",
          )?.set;
          if (setter) setter.call(this, checked);
          else this.checked = checked;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return;
      }
      const text = value === undefined || value === null ? "" : String(value);
      if (this instanceof HTMLSelectElement) {
        const selected = Array.from(this.options).find((option) => (
          option.value === text || option.label === text
        ));
        if (!selected) throw new Error("select option not found");
        this.value = selected.value;
      } else if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(this),
          "value",
        )?.set;
        if (setter) setter.call(this, text);
        else this.value = text;
      } else if (this instanceof HTMLElement && this.isContentEditable) {
        this.textContent = text;
      } else {
        throw new Error("fill target is not editable");
      }
      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }`,
    [value, declaredType],
  );
}

async function focusNode(
  send: DebuggerTransport['sendCommand'],
  node: ResolvedNode,
  requireEditable = false,
): Promise<void> {
  const result = await callOnNode<{ ok: boolean; reason?: string }>(
    send,
    node.objectId,
    `function(requireEditable) {
      if (!(this instanceof HTMLElement) && !(this instanceof SVGElement)) {
        return { ok: false, reason: "target is not an element" };
      }
      if ("disabled" in this && this.disabled) {
        return { ok: false, reason: "target is disabled" };
      }
      if (requireEditable && "readOnly" in this && this.readOnly) {
        return { ok: false, reason: "target is read-only" };
      }
      if (requireEditable) {
        const textInput = this instanceof HTMLInputElement
          && [
            "date", "datetime-local", "email", "month", "number", "password",
            "search", "tel", "text", "time", "url", "week",
          ].includes(this.type);
        const editable = textInput
          || this instanceof HTMLTextAreaElement
          || (this instanceof HTMLElement && this.isContentEditable);
        if (!editable) return { ok: false, reason: "target is not editable" };
      }
      this.scrollIntoView({ block: "center", inline: "center" });
      if (typeof this.focus === "function") this.focus();
      return { ok: true };
    }`,
    [requireEditable],
  );
  if (!result?.ok) throw new Error(result?.reason ?? 'unable to focus target');
}

async function selectEditableContents(
  send: DebuggerTransport['sendCommand'],
  node: ResolvedNode,
): Promise<void> {
  await callOnNode(
    send,
    node.objectId,
    `function() {
      if (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) {
        this.select();
        return;
      }
      if (this instanceof HTMLElement && this.isContentEditable) {
        const selection = this.ownerDocument.defaultView?.getSelection();
        const range = this.ownerDocument.createRange();
        range.selectNodeContents(this);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    }`,
  );
}

async function waitForActionable(
  send: DebuggerTransport['sendCommand'],
  node: ResolvedNode,
  options: { editable?: boolean; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
  const result = await callOnNode<{ ok: boolean; reason?: string }>(
    send,
    node.objectId,
    `function(options) {
      const deadline = Date.now() + options.timeoutMs;
      const inspect = () => {
        if (!(this instanceof Element) || !this.isConnected) return "target is detached";
        const style = getComputedStyle(this);
        const rect = this.getBoundingClientRect();
        if (
          style.display === "none"
          || style.visibility === "hidden"
          || style.visibility === "collapse"
          || rect.width <= 0
          || rect.height <= 0
        ) return "target is not visible";
        if (("disabled" in this && this.disabled) || this.getAttribute("aria-disabled") === "true") {
          return "target is disabled";
        }
        if (options.editable) {
          if ("readOnly" in this && this.readOnly) return "target is read-only";
          const textInput = this instanceof HTMLInputElement
            && [
              "date", "datetime-local", "email", "month", "number", "password",
              "search", "tel", "text", "time", "url", "week",
            ].includes(this.type);
          const editable = textInput
            || this instanceof HTMLTextAreaElement
            || (this instanceof HTMLElement && this.isContentEditable);
          if (!editable) return "target is not editable";
        }
        return "";
      };
      return new Promise((resolve) => {
        const poll = () => {
          const reason = inspect();
          if (!reason) {
            this.scrollIntoView({ block: "center", inline: "center" });
            resolve({ ok: true });
            return;
          }
          if (Date.now() >= deadline) {
            resolve({ ok: false, reason });
            return;
          }
          setTimeout(poll, 100);
        };
        poll();
      });
    }`,
    [{ editable: options.editable === true, timeoutMs }],
  );
  if (!result?.ok) throw new Error(result?.reason ?? 'target is not actionable');
}

let actionTicketSequence = 0;

async function stampActionTarget(
  send: DebuggerTransport['sendCommand'],
  node: ResolvedNode,
): Promise<string> {
  actionTicketSequence += 1;
  const ticket = `rsb-${Date.now().toString(36)}-${actionTicketSequence.toString(36)}`;
  await callOnNode(
    send,
    node.objectId,
    `function(ticket) {
      Reflect.set(this, Symbol.for("cindy.rsb.action-target"), ticket);
      return true;
    }`,
    [ticket],
  );
  return ticket;
}

async function centerOfNode(
  send: DebuggerTransport['sendCommand'],
  node: ResolvedNode,
  options: { focus?: boolean } = {},
): Promise<{ x: number; y: number }> {
  if (options.focus !== false) await focusNode(send, node);
  const box = (await send('DOM.getBoxModel', {
    ...(node.backendDOMNodeId
      ? { backendNodeId: node.backendDOMNodeId }
      : { objectId: node.objectId }),
  })) as { model?: { content?: number[]; border?: number[] } };
  const quad = box.model?.content ?? box.model?.border;
  if (!quad || quad.length < 8) throw new Error('target has no visible box');
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2,
  };
}

function mouseButton(value: unknown): 'left' | 'right' | 'middle' {
  if (value === undefined || value === 'left') return 'left';
  if (value === 'right' || value === 'middle') return value;
  throw new Error('button must be left, right, or middle');
}

function modifierMask(modifiers: unknown, platform: NodeJS.Platform = process.platform): number {
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const raw of modifiers) {
    if (typeof raw !== 'string') continue;
    switch (raw.toLowerCase()) {
      case 'alt':
        mask |= 1;
        break;
      case 'control':
      case 'ctrl':
        mask |= 2;
        break;
      case 'meta':
      case 'command':
      case 'cmd':
        mask |= 4;
        break;
      case 'controlormeta':
        mask |= platform === 'darwin' ? 4 : 2;
        break;
      case 'shift':
        mask |= 8;
        break;
    }
  }
  return mask;
}

type TranslatedInputMethod =
  'Input.dispatchKeyEvent' | 'Input.dispatchMouseEvent' | 'Input.insertText';

type NativeEditCommand = 'selectAll' | 'copy' | 'cut' | 'paste' | 'undo' | 'redo';

interface TranslatedInputCommand {
  method: TranslatedInputMethod;
  params: Record<string, unknown>;
  targetTicket?: string;
}

interface TranslatedInputResult {
  ok: boolean;
  error?: string;
  observed?: boolean;
  defaultPrevented?: boolean;
}

type InputDispatcher = (
  method: TranslatedInputMethod,
  params: Record<string, unknown>,
  targetTicket?: string,
) => Promise<TranslatedInputResult>;

type NativeKeyDispatcher = (
  type: 'keyDown' | 'keyUp' | 'char',
  keyCode: string,
  modifiers: string[],
) => Promise<void>;

function translateInputCommand(
  command: TranslatedInputCommand,
): TranslatedInputResult | Promise<TranslatedInputResult> {
  const params = command.params;
  const numberParam = (value: unknown, name: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${name} must be a finite number`);
    }
    return value;
  };
  const stringParam = (value: unknown, name: string): string => {
    if (typeof value !== 'string') throw new Error(`${name} must be a string`);
    return value;
  };
  const eventWindow = (element: Element): Window & typeof globalThis =>
    element.ownerDocument.defaultView ?? window;
  const modifiers = (
    mask: number,
  ): Pick<KeyboardEventInit, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'> => {
    const enabled = (value: number): boolean => Math.floor(mask / value) % 2 === 1;
    return {
      altKey: enabled(1),
      ctrlKey: enabled(2),
      metaKey: enabled(4),
      shiftKey: enabled(8),
    };
  };
  const mouseButton = (button: unknown): number => {
    switch (button) {
      case undefined:
      case 'none':
      case 'left':
        return 0;
      case 'middle':
        return 1;
      case 'right':
        return 2;
      case 'back':
        return 3;
      case 'forward':
        return 4;
      default:
        throw new Error(`unsupported mouse button: ${String(button)}`);
    }
  };
  const carriesTicket = (element: Element | null): boolean => {
    if (!command.targetTicket) return true;
    let current = element;
    while (current) {
      const currentWindow = current.ownerDocument.defaultView ?? window;
      const symbol = currentWindow.Symbol.for('cindy.rsb.action-target');
      if (Reflect.get(current, symbol) === command.targetTicket) return true;
      const root = current.getRootNode();
      current =
        current.parentElement ?? (root instanceof currentWindow.ShadowRoot ? root.host : null);
    }
    return false;
  };
  const requireTicket = (element: Element | null): void => {
    if (!carriesTicket(element)) {
      throw new Error('page changed the action target before input was dispatched');
    }
  };
  const pointTarget = (
    root: Document | ShadowRoot,
    x: number,
    y: number,
  ): { target: Element; x: number; y: number } | null => {
    const rootWindow =
      ('defaultView' in root ? root.defaultView : root.ownerDocument.defaultView) ?? window;
    const target = root.elementFromPoint(x, y);
    if (!(target instanceof rootWindow.Element)) return null;
    if (target.shadowRoot) {
      const nested = target.shadowRoot.elementFromPoint(x, y);
      if (nested instanceof rootWindow.Element) return { target: nested, x, y };
    }
    if (target instanceof rootWindow.HTMLIFrameElement) {
      try {
        const frameDocument = target.contentDocument;
        if (frameDocument) {
          const bounds = target.getBoundingClientRect();
          return pointTarget(frameDocument, x - bounds.left, y - bounds.top) ?? { target, x, y };
        }
      } catch {
        throw new Error('cross-origin iframe input is not supported');
      }
    }
    return { target, x, y };
  };
  const dispatchMouse = (target: Element, type: string, init: MouseEventInit): boolean =>
    target.dispatchEvent(new (eventWindow(target).MouseEvent)(type, init));
  const mouseInit = (target: Element, x: number, y: number): MouseEventInit => ({
    ...modifiers(Number(params.modifiers ?? 0)),
    bubbles: true,
    button: mouseButton(params.button),
    buttons: Number(params.buttons ?? 0),
    cancelable: true,
    clientX: x,
    clientY: y,
    composed: true,
    detail: Number(params.clickCount ?? 0),
    screenX: x,
    screenY: y,
    view: eventWindow(target),
  });
  const isFocusable = (element: Element): element is HTMLElement => {
    if (!(element instanceof eventWindow(element).HTMLElement)) return false;
    if (element.isContentEditable || element.tabIndex >= 0) return true;
    if (element.tagName === 'A') return element.hasAttribute('href');
    return ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName);
  };
  const focusMouseTarget = (target: Element): void => {
    let focusTarget: HTMLElement | null = null;
    if (target instanceof eventWindow(target).HTMLLabelElement && target.control) {
      focusTarget = target.control;
    } else {
      for (let current: Element | null = target; current; current = current.parentElement) {
        if (isFocusable(current)) {
          focusTarget = current;
          break;
        }
      }
    }
    if (!focusTarget) return;
    try {
      focusTarget.focus({ preventScroll: true });
    } catch {
      focusTarget.focus();
    }
  };
  const stateRoot = globalThis as typeof globalThis & {
    __cindyRsbInputTranslationState?: {
      mousePress?: { button: unknown; moved: boolean; x: number; y: number } | null;
      keyObservers?: Map<string, Promise<{ observed: boolean; defaultPrevented: boolean }>>;
      keyObserverTargets?: Map<string, Element>;
    };
  };
  const state = (stateRoot.__cindyRsbInputTranslationState ??= {});
  const translateMouse = (): void => {
    const type = stringParam(params.type, 'type');
    const screenX = numberParam(params.x, 'x');
    const screenY = numberParam(params.y, 'y');
    const resolved = pointTarget(document, screenX, screenY);
    if (!resolved) throw new Error(`no element found at point ${screenX},${screenY}`);
    const { target, x, y } = resolved;
    requireTicket(target);
    const init = mouseInit(target, x, y);
    if (type === 'mouseMoved') {
      if (Number(params.buttons ?? 0) !== 0 && state.mousePress) {
        state.mousePress.moved = true;
      }
      dispatchMouse(target, 'pointermove', init);
      dispatchMouse(target, 'mousemove', init);
      return;
    }
    if (type === 'mousePressed') {
      state.mousePress = {
        button: params.button ?? 'left',
        moved: false,
        x: screenX,
        y: screenY,
      };
      const pointerAllowed = dispatchMouse(target, 'pointerdown', init);
      const mouseAllowed = dispatchMouse(target, 'mousedown', init);
      if (pointerAllowed && mouseAllowed) focusMouseTarget(target);
      return;
    }
    if (type === 'mouseReleased') {
      dispatchMouse(target, 'pointerup', init);
      dispatchMouse(target, 'mouseup', init);
      const pressed = state.mousePress;
      state.mousePress = null;
      if (
        !pressed ||
        pressed.moved ||
        pressed.button !== (params.button ?? 'left') ||
        Math.abs(pressed.x - screenX) > 1 ||
        Math.abs(pressed.y - screenY) > 1
      ) {
        return;
      }
      if (params.button === 'right') {
        dispatchMouse(target, 'contextmenu', init);
        return;
      }
      if (params.button === 'middle') {
        dispatchMouse(target, 'auxclick', init);
        return;
      }
      dispatchMouse(target, 'click', init);
      if (Number(params.clickCount ?? 0) >= 2) {
        dispatchMouse(target, 'dblclick', init);
      }
      return;
    }
    throw new Error(`unsupported mouse event type: ${type}`);
  };
  const deepestActiveElement = (root: Document | ShadowRoot): Element | null => {
    const active = root.activeElement;
    if (!active) return null;
    if (active instanceof eventWindow(active).HTMLIFrameElement) {
      try {
        const frameDocument = active.contentDocument;
        if (frameDocument) return deepestActiveElement(frameDocument) ?? active;
      } catch {
        throw new Error('cross-origin iframe input is not supported');
      }
    }
    return active.shadowRoot ? (deepestActiveElement(active.shadowRoot) ?? active) : active;
  };
  const isDirectTextControl = (
    element: Element,
  ): element is HTMLInputElement | HTMLTextAreaElement => {
    const view = eventWindow(element);
    if (element instanceof view.HTMLTextAreaElement) return true;
    return (
      element instanceof view.HTMLInputElement &&
      ['password', 'search', 'tel', 'text', 'url'].includes(element.type)
    );
  };
  const isStructuredValueControl = (element: Element): element is HTMLInputElement =>
    element instanceof eventWindow(element).HTMLInputElement &&
    ['date', 'datetime-local', 'month', 'time', 'week'].includes(element.type);
  const isValueTextControl = (element: Element): element is HTMLInputElement =>
    element instanceof eventWindow(element).HTMLInputElement &&
    (['email', 'number'].includes(element.type) || isStructuredValueControl(element));
  const isContentEditable = (element: Element): element is HTMLElement =>
    element instanceof eventWindow(element).HTMLElement && element.isContentEditable;
  const editableElement = (): Element | null => {
    const active = deepestActiveElement(document);
    return active &&
      (isDirectTextControl(active) || isValueTextControl(active) || isContentEditable(active))
      ? active
      : null;
  };
  const createInputEvent = (element: Element, type: string, init: InputEventInit): Event => {
    const view = eventWindow(element);
    return typeof view.InputEvent === 'function'
      ? new view.InputEvent(type, init)
      : new view.Event(type, {
          bubbles: init.bubbles,
          cancelable: init.cancelable,
          composed: init.composed,
        });
  };
  const insertText = (
    element: Element | null,
    text: string,
    inputType = 'insertText',
    beforeInputDispatched = false,
  ): void => {
    if (!element) throw new Error('no editable element is focused');
    if (!beforeInputDispatched) {
      const beforeInput = createInputEvent(element, 'beforeinput', {
        bubbles: true,
        cancelable: true,
        composed: true,
        data: text,
        inputType,
      });
      if (!element.dispatchEvent(beforeInput)) return;
    }
    if (isDirectTextControl(element)) {
      const start = element.selectionStart ?? element.value.length;
      const end = element.selectionEnd ?? element.value.length;
      element.setRangeText(text, start, end, 'end');
    } else if (isStructuredValueControl(element)) {
      element.value = text;
    } else if (isValueTextControl(element)) {
      if (element.ownerDocument.execCommand?.('insertText', false, text)) return;
      element.value += text;
    } else if (isContentEditable(element)) {
      const selection = eventWindow(element).getSelection();
      let range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range || !element.contains(range.commonAncestorContainer)) {
        range = element.ownerDocument.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
      }
      range.deleteContents();
      const node = element.ownerDocument.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      throw new Error('focused element is not editable');
    }
    element.dispatchEvent(
      createInputEvent(element, 'input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        data: text,
        inputType,
      }),
    );
  };
  const deleteText = (element: Element | null, direction: 'backward' | 'forward'): void => {
    if (!element) return;
    const inputType = direction === 'forward' ? 'deleteContentForward' : 'deleteContentBackward';
    const beforeInput = createInputEvent(element, 'beforeinput', {
      bubbles: true,
      cancelable: true,
      composed: true,
      data: null,
      inputType,
    });
    if (!element.dispatchEvent(beforeInput)) return;
    if (isDirectTextControl(element)) {
      const value = element.value;
      let start = element.selectionStart ?? value.length;
      let end = element.selectionEnd ?? value.length;
      if (start === end) {
        if (direction === 'forward') end = Math.min(value.length, end + 1);
        else start = Math.max(0, start - 1);
      }
      element.setRangeText('', start, end, 'end');
    } else if (isValueTextControl(element)) {
      if (element.ownerDocument.execCommand?.(direction === 'forward' ? 'forwardDelete' : 'delete'))
        return;
      if (direction === 'backward') element.value = element.value.slice(0, -1);
    } else {
      return;
    }
    element.dispatchEvent(
      createInputEvent(element, 'input', {
        bubbles: true,
        cancelable: false,
        composed: true,
        data: null,
        inputType,
      }),
    );
  };
  const keyCode = (key: string): number => {
    const known: Record<string, number> = {
      Backspace: 8,
      Tab: 9,
      Enter: 13,
      Escape: 27,
      ArrowLeft: 37,
      ArrowUp: 38,
      ArrowRight: 39,
      ArrowDown: 40,
      Delete: 46,
    };
    return known[key] ?? (key.length === 1 ? (key.toUpperCase().codePointAt(0) ?? 0) : 0);
  };
  const runEditCommand = (
    target: Element,
    commandName: string,
    pasteText?: string,
  ): void => {
    const targetDoc = target.ownerDocument;
    const view = eventWindow(target);
    if (commandName === 'selectAll') {
      requireTicket(target);
      if (deepestActiveElement(target.ownerDocument) !== target) {
        throw new Error('page changed the action target before input was dispatched');
      }
      if (targetDoc.execCommand?.('selectAll')) return;
      const activeEditable = editableElement();
      if (
        activeEditable &&
        (activeEditable instanceof view.HTMLInputElement ||
          activeEditable instanceof view.HTMLTextAreaElement)
      ) {
        activeEditable.select();
        return;
      }
      if (activeEditable && isContentEditable(activeEditable)) {
        let host: HTMLElement = activeEditable;
        while (host.parentElement && isContentEditable(host.parentElement)) {
          host = host.parentElement;
        }
        const selection = view.getSelection();
        const range = targetDoc.createRange();
        range.selectNodeContents(host);
        selection?.removeAllRanges();
        selection?.addRange(range);
        return;
      }
      if (targetDoc.body) {
        const selection = view.getSelection();
        const range = targetDoc.createRange();
        range.selectNodeContents(targetDoc.body);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      return;
    }
    if (commandName === 'paste') {
      if (typeof pasteText === 'string') {
        let pasteEvent: Event;
        if (
          typeof view.ClipboardEvent === 'function' &&
          typeof view.DataTransfer === 'function'
        ) {
          const dataTransfer = new view.DataTransfer();
          dataTransfer.setData('text/plain', pasteText);
          pasteEvent = new view.ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
            clipboardData: dataTransfer,
          });
        } else {
          pasteEvent = new view.Event('paste', {
            bubbles: true,
            cancelable: true,
            composed: true,
          });
        }
        if (!target.dispatchEvent(pasteEvent)) return;
        if (pasteText.length === 0) return;
        if (
          (target instanceof view.HTMLInputElement || target instanceof view.HTMLTextAreaElement) &&
          (target.readOnly || target.disabled)
        ) return;
        requireTicket(target);
        if (deepestActiveElement(target.ownerDocument) !== target) {
          throw new Error('page changed the action target before input was dispatched');
        }
        const beforeInput = createInputEvent(target, 'beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          data: pasteText,
          inputType: 'insertFromPaste',
        });
        if (!target.dispatchEvent(beforeInput)) return;
        requireTicket(target);
        if (deepestActiveElement(target.ownerDocument) !== target) {
          throw new Error('page changed the action target before input was dispatched');
        }
        if (typeof targetDoc.execCommand === 'function') {
          targetDoc.execCommand('insertText', false, pasteText);
          return;
        }
        const activeEditable = target;
        if (
          activeEditable &&
          (isDirectTextControl(activeEditable) ||
            isValueTextControl(activeEditable) ||
            isContentEditable(activeEditable))
        ) {
          if (
            (activeEditable instanceof view.HTMLInputElement ||
              activeEditable instanceof view.HTMLTextAreaElement) &&
            (activeEditable.readOnly || activeEditable.disabled)
          ) return;
          insertText(activeEditable, pasteText, 'insertFromPaste', true);
        }
        return;
      }
      targetDoc.execCommand?.('paste');
      return;
    }
    if (
      commandName === 'copy' ||
      commandName === 'cut' ||
      commandName === 'undo' ||
      commandName === 'redo'
    ) {
      requireTicket(target);
      if (deepestActiveElement(target.ownerDocument) !== target) {
        throw new Error('page changed the action target before input was dispatched');
      }
      targetDoc.execCommand?.(commandName);
    }
  };
  const armKeyObserver = (
    target: Element,
    observeKeyId: string,
    expectedKey: string,
    expectedModifierMask: number,
  ): void => {
    const targetWin = eventWindow(target);
    const expectedMod = modifiers(expectedModifierMask);
    const expectedLower = expectedKey.toLowerCase();
    const expectedCode = `Key${expectedKey.toUpperCase()}`;
    const observers = (state.keyObservers ??= new Map());
    const observerTargets = (state.keyObserverTargets ??= new Map());
    let resolveObserver!: (value: { observed: boolean; defaultPrevented: boolean }) => void;
    const pending = new Promise<{ observed: boolean; defaultPrevented: boolean }>((resolve) => {
      resolveObserver = resolve;
    });
    let settled = false;
    const detachListener = (): void => {
      try {
        targetWin.removeEventListener('keydown', onKeyDown, true);
      } catch {
      }
    };
    const settle = (value: { observed: boolean; defaultPrevented: boolean }): void => {
      if (settled) return;
      settled = true;
      resolveObserver(value);
      globalThis.setTimeout(() => {
        if (observers.get(observeKeyId) === pending) {
          observers.delete(observeKeyId);
          if (!value.observed) observerTargets.delete(observeKeyId);
        }
      }, 1_000);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.altKey !== expectedMod.altKey ||
        event.ctrlKey !== expectedMod.ctrlKey ||
        event.metaKey !== expectedMod.metaKey ||
        event.shiftKey !== expectedMod.shiftKey
      ) {
        return;
      }
      if (event.key.toLowerCase() !== expectedLower && event.code !== expectedCode) {
        return;
      }
      detachListener();
      globalThis.clearTimeout(timeoutId);
      globalThis.setTimeout(() => {
        settle({ observed: true, defaultPrevented: event.defaultPrevented });
      }, 0);
    };
    const timeoutId = globalThis.setTimeout(() => {
      detachListener();
      settle({ observed: false, defaultPrevented: false });
    }, 200);
    observers.set(observeKeyId, pending);
    observerTargets.set(observeKeyId, target);
    targetWin.addEventListener('keydown', onKeyDown, true);
  };
  const translateKey = (): TranslatedInputResult | Promise<TranslatedInputResult> => {
    const type = stringParam(params.type, 'type');
    const key = stringParam(params.key, 'key');
    if (type === 'awaitObserved') {
      const observeKeyId = stringParam(params.observeKeyId, 'observeKeyId');
      const pending = state.keyObservers?.get(observeKeyId);
      state.keyObservers?.delete(observeKeyId);
      if (!pending) return { ok: true, observed: false, defaultPrevented: false };
      return pending.then((result) => {
        if (!result.observed || result.defaultPrevented) {
          state.keyObserverTargets?.delete(observeKeyId);
        }
        return { ok: true, ...result };
      });
    }
    const observeKeyId = typeof params.observeKeyId === 'string' ? params.observeKeyId : undefined;
    const target =
      (observeKeyId ? state.keyObserverTargets?.get(observeKeyId) : undefined) ??
      deepestActiveElement(document) ??
      document.body ??
      document.documentElement;
    requireTicket(target);
    if (type === 'validate') {
      if (typeof params.observeKeyId === 'string') {
        armKeyObserver(target, params.observeKeyId, key, Number(params.modifiers ?? 0));
      }
      return { ok: true };
    }
    if (type === 'editCommand') {
      const commandName = stringParam(params.command, 'command');
      try {
        runEditCommand(
          target,
          commandName,
          typeof params.pasteText === 'string' ? params.pasteText : undefined,
        );
      } finally {
        if (observeKeyId) state.keyObserverTargets?.delete(observeKeyId);
      }
      return { ok: true };
    }
    const code = keyCode(key);
    const init: KeyboardEventInit & { keyCode: number; which: number } = {
      ...modifiers(Number(params.modifiers ?? 0)),
      bubbles: true,
      cancelable: true,
      code: typeof params.code === 'string' ? params.code : '',
      composed: true,
      key,
      keyCode: code,
      which: code,
    };
    const makeKeyboardEvent = (eventType: string): KeyboardEvent => {
      const event = new (eventWindow(target).KeyboardEvent)(eventType, init);
      for (const [name, value] of [
        ['keyCode', code],
        ['which', code],
        ['charCode', eventType === 'keypress' ? code : 0],
      ] as const) {
        try {
          Object.defineProperty(event, name, { get: () => value });
        } catch {
        }
      }
      return event;
    };
    if (type === 'keyUp') {
      target.dispatchEvent(makeKeyboardEvent('keyup'));
      return { ok: true };
    }
    if (type !== 'keyDown' && type !== 'rawKeyDown' && type !== 'char') {
      throw new Error(`unsupported key event type: ${type}`);
    }
    if (type !== 'char' && !target.dispatchEvent(makeKeyboardEvent('keydown'))) return { ok: true };
    if (params.editCommand === 'selectAll') {
      if (deepestActiveElement(document) !== target) {
        throw new Error('page changed the action target before input was dispatched');
      }
      requireTicket(target);
      runEditCommand(target, 'selectAll');
      return { ok: true };
    }
    const text = typeof params.text === 'string' ? params.text : '';
    if (text) {
      if (target.dispatchEvent(makeKeyboardEvent('keypress'))) {
        insertText(editableElement(), text);
      }
      return { ok: true };
    }
    if (typeof params.command === 'string') {
      runEditCommand(
        target,
        params.command,
        typeof params.pasteText === 'string' ? params.pasteText : undefined,
      );
      return { ok: true };
    }
    const activeEditable = editableElement();
    if (key === 'Backspace') deleteText(activeEditable, 'backward');
    else if (key === 'Delete') deleteText(activeEditable, 'forward');
    else if (key === 'Enter') {
      if (
        activeEditable &&
        (activeEditable instanceof eventWindow(activeEditable).HTMLTextAreaElement ||
          isContentEditable(activeEditable))
      ) {
        insertText(activeEditable, '\n', 'insertLineBreak');
      } else if (
        activeEditable &&
        activeEditable instanceof eventWindow(activeEditable).HTMLInputElement
      ) {
        activeEditable.form?.requestSubmit();
      }
    }
    return { ok: true };
  };
  try {
    switch (command.method) {
      case 'Input.dispatchMouseEvent':
        translateMouse();
        break;
      case 'Input.dispatchKeyEvent':
        return translateKey();
      case 'Input.insertText':
        {
          const target = editableElement();
          requireTicket(target);
          insertText(target, stringParam(params.text, 'text'));
        }
        break;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function dispatchTranslatedInput(
  wc: WebContents,
  method: TranslatedInputMethod,
  params: Record<string, unknown>,
  targetTicket?: string,
): Promise<TranslatedInputResult> {
  const source = `(${translateInputCommand.toString()})(${JSON.stringify({
    method,
    params,
    ...(targetTicket ? { targetTicket } : {}),
  } satisfies TranslatedInputCommand)});`;
  const userGesture =
    (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') ||
    (method === 'Input.dispatchKeyEvent' &&
      (params.type === 'editCommand' || typeof params.command === 'string'));
  const result = (await wc.executeJavaScript(source, userGesture)) as TranslatedInputResult;
  if (result?.ok !== true) {
    throw new Error(result?.error ?? `failed to translate ${method}`);
  }
  return result;
}

function nativeKeyCode(key: string): string | undefined {
  const known: Record<string, string> = {
    Backspace: 'BACKSPACE',
    Tab: 'TAB',
    Escape: 'ESCAPE',
    ArrowLeft: 'LEFT',
    ArrowUp: 'UP',
    ArrowRight: 'RIGHT',
    ArrowDown: 'DOWN',
    Delete: 'DELETE',
    Enter: 'ENTER',
    Home: 'HOME',
    End: 'END',
    PageUp: 'PAGEUP',
    PageDown: 'PAGEDOWN',
    Insert: 'INSERT',
  };
  return known[key];
}

function nativeModifiers(mask: number): string[] {
  return [
    ...(mask & 1 ? ['alt'] : []),
    ...(mask & 2 ? ['control'] : []),
    ...(mask & 4 ? ['meta'] : []),
    ...(mask & 8 ? ['shift'] : []),
  ];
}

async function dispatchClick(
  dispatchInput: InputDispatcher,
  x: number,
  y: number,
  request: BrowserActRequest,
  targetTicket?: string,
): Promise<void> {
  const button = mouseButton(request.button);
  const clickCount = request.doubleClick === true ? 2 : 1;
  const modifiers = modifierMask(request.modifiers);
  for (let count = 1; count <= clickCount; count += 1) {
    await dispatchInput(
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: count,
        modifiers,
      },
      targetTicket,
    );
    if (typeof request.delayMs === 'number' && request.delayMs > 0) {
      await delay(Math.min(request.delayMs, 5_000));
    }
    await dispatchInput(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: count,
        modifiers,
      },
      targetTicket,
    );
  }
}

function parseKey(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): { key: string; modifiers: number } {
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts.pop();
  if (!key) throw new Error('key required');
  return { key, modifiers: modifierMask(parts, platform) };
}

function platformEditCommand(
  key: string,
  modifiers: number,
  platform: NodeJS.Platform = process.platform,
): NativeEditCommand | undefined {
  if (key.length !== 1) return undefined;
  const lower = key.toLowerCase();
  const primary = platform === 'darwin' ? 4 : 2;
  if (modifiers === primary) {
    switch (lower) {
      case 'a':
        return 'selectAll';
      case 'c':
        return 'copy';
      case 'x':
        return 'cut';
      case 'v':
        return 'paste';
      case 'z':
        return 'undo';
      case 'y':
        return platform === 'darwin' ? undefined : 'redo';
    }
  }
  if (modifiers === (primary | 8) && lower === 'z') {
    return 'redo';
  }
  return undefined;
}

let keyObserverSequence = 0;

async function dispatchKey(
  dispatchInput: InputDispatcher,
  rawKey: string,
  targetTicket?: string,
  nativeDispatch?: NativeKeyDispatcher,
  delayMs?: number,
  options?: {
    platform?: NodeJS.Platform;
    readClipboardText?: () => string;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const { key, modifiers } = parseKey(rawKey, platform);
  const selectAll = platform === 'darwin' && modifiers === 4 && key.toLowerCase() === 'a';
  const explicitPlatform = options?.platform !== undefined;
  const keyCode =
    nativeKeyCode(key) ?? (modifiers !== 0 && key.length === 1 ? key.toUpperCase() : undefined);
  if (nativeDispatch && keyCode && (!selectAll || explicitPlatform)) {
    const modifierNames = nativeModifiers(modifiers);
    const macEditCommand =
      platform === 'darwin' ? platformEditCommand(key, modifiers, platform) : undefined;
    const observeKeyId = macEditCommand
      ? `rsb-key-${(keyObserverSequence += 1).toString(36)}`
      : undefined;
    await dispatchInput(
      'Input.dispatchKeyEvent',
      {
        type: 'validate',
        key,
        ...(observeKeyId ? { modifiers, observeKeyId } : {}),
      },
      targetTicket,
    );
    await nativeDispatch('keyDown', keyCode, modifierNames);
    try {
      if (key === 'Enter' && (modifiers & 7) === 0) {
        await dispatchInput('Input.dispatchKeyEvent', { type: 'validate', key }, targetTicket);
        await nativeDispatch('char', '\r', modifierNames);
      } else if (macEditCommand && observeKeyId) {
        const observed = await dispatchInput(
          'Input.dispatchKeyEvent',
          { type: 'awaitObserved', key, observeKeyId },
          targetTicket,
        );
        if (observed.observed === true && observed.defaultPrevented !== true) {
          const pasteText =
            macEditCommand === 'paste' ? options?.readClipboardText?.() : undefined;
          await dispatchInput(
            'Input.dispatchKeyEvent',
            {
              type: 'editCommand',
              key,
              command: macEditCommand,
              ...(typeof pasteText === 'string' ? { pasteText } : {}),
              observeKeyId,
            },
            targetTicket,
          );
        }
      }
      if (delayMs && delayMs > 0) await delay(Math.min(delayMs, 5_000));
    } finally {
      await nativeDispatch('keyUp', keyCode, modifierNames);
    }
    return;
  }
  const text = key.length === 1 && modifiers === 0 ? key : undefined;
  const fallbackEditCommand = platformEditCommand(key, modifiers, platform);
  const fallbackPasteText =
    fallbackEditCommand === 'paste' ? options?.readClipboardText?.() : undefined;
  const eventKey = selectAll ? { key: 'a', code: 'KeyA' } : { key };
  await dispatchInput(
    'Input.dispatchKeyEvent',
    {
      type: 'keyDown',
      ...eventKey,
      ...(selectAll ? { editCommand: 'selectAll' } : {}),
      ...(text ? { text } : {}),
      ...(fallbackEditCommand && !selectAll ? { command: fallbackEditCommand } : {}),
      ...(typeof fallbackPasteText === 'string' ? { pasteText: fallbackPasteText } : {}),
      modifiers,
    },
    targetTicket,
  );
  if (delayMs && delayMs > 0) await delay(Math.min(delayMs, 5_000));
  await dispatchInput(
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      ...eventKey,
      modifiers,
    },
    targetTicket,
  );
}

export class RsbWebviewAutomation {
  private readonly refsByTab = new Map<string, Map<string, SnapshotRef>>();
  private readonly resourcesByTab = new Map<string, Set<string>>();
  private readonly barriersByTab = new Map<string, HumanVerificationBarrier>();
  private readonly ownedDebuggerLeases = new Map<DebuggerTransport, number>();
  private disposed = false;

  constructor(private readonly logger: AutomationLogger) {}

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const transport of this.ownedDebuggerLeases.keys()) {
      try {
        if (transport.isAttached()) transport.detach();
      } catch (err) {
        this.logger.warn('failed to detach embedded browser debugger during dispose', err);
      }
    }
    this.ownedDebuggerLeases.clear();
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error('embedded browser control generation was replaced');
    }
  }

  private async withDebugger<T>(
    wc: WebContents,
    body: (send: DebuggerTransport['sendCommand']) => Promise<T>,
  ): Promise<T> {
    this.assertActive();
    const transport = getDebugger(wc);
    const existingLeases = this.ownedDebuggerLeases.get(transport);
    const ownsAttachment = existingLeases !== undefined || !transport.isAttached();
    if (!transport.isAttached()) transport.attach('1.3');
    if (ownsAttachment) {
      this.ownedDebuggerLeases.set(transport, (existingLeases ?? 0) + 1);
    }
    const send: DebuggerTransport['sendCommand'] = async (method, params) => {
      this.assertActive();
      const result = params === undefined
        ? await transport.sendCommand(method)
        : await transport.sendCommand(method, params);
      this.assertActive();
      return result;
    };
    try {
      return await body(send);
    } finally {
      if (ownsAttachment) {
        const remaining = (this.ownedDebuggerLeases.get(transport) ?? 1) - 1;
        if (remaining > 0) {
          this.ownedDebuggerLeases.set(transport, remaining);
        } else {
          this.ownedDebuggerLeases.delete(transport);
          if (!this.disposed && transport.isAttached()) transport.detach();
        }
      }
    }
  }

  forgetTab(tabId: string): void {
    this.refsByTab.delete(tabId);
    this.resourcesByTab.delete(tabId);
    this.barriersByTab.delete(tabId);
  }

  getHumanVerificationBarrier(tabId: string): HumanVerificationBarrier | undefined {
    const barrier = this.barriersByTab.get(tabId);
    return barrier ? { kind: barrier.kind, evidence: [...barrier.evidence] } : undefined;
  }

  async snapshot(
    tabId: string,
    wc: WebContents,
    req: BrowserControlRequest,
  ): Promise<RsbSnapshotResult> {
    if (req.labels === true) {
      throw new Error('snapshot labels are unavailable in the embedded browser backend');
    }
    const snapshotReq =
      req.mode === 'efficient'
        ? {
            ...req,
            interactive: req.interactive ?? true,
            compact: req.compact ?? true,
            depth: req.depth ?? EFFICIENT_SNAPSHOT_DEPTH,
            maxChars: req.maxChars ?? EFFICIENT_SNAPSHOT_MAX_CHARS,
          }
        : req;
    return this.withDebugger(wc, async (send) => {
      let inspection: PageInspection = { resources: [] };
      try {
        inspection = await inspectPage(send, snapshotReq.urls === true);
      } catch (err) {
        this.logger.warn('failed to inspect page state', { tabId, err });
      }
      this.resourcesByTab.delete(tabId);
      if (inspection.resources.length > 0) {
        this.resourcesByTab.set(
          tabId,
          new Set(inspection.resources.map((resource) => resource.url)),
        );
      }
      if (inspection.barrier) {
        this.refsByTab.set(tabId, new Map());
        this.barriersByTab.set(tabId, inspection.barrier);
        return {
          format: snapshotReq.snapshotFormat ?? 'ai',
          targetId: tabId,
          url: wc.getURL(),
          ...(inspection.resources.length > 0 ? { resources: inspection.resources } : {}),
          barrier: inspection.barrier,
          stats: { lines: 0, chars: 0, refs: 0, interactive: 0 },
        };
      }
      this.barriersByTab.delete(tabId);
      await send('Accessibility.enable');
      let response: { nodes?: RawAxNode[] };
      const frame =
        typeof snapshotReq.frame === 'string' && snapshotReq.frame !== ''
          ? await resolveFrameRoot(send, snapshotReq.frame, snapshotReq.timeoutMs)
          : undefined;
      if (typeof snapshotReq.selector === 'string' && snapshotReq.selector !== '') {
        const selected = frame?.nodeId
          ? await resolveSelectorInFrame(send, frame.nodeId, snapshotReq.selector)
          : frame
            ? undefined
            : await resolveSelector(send, snapshotReq.selector, snapshotReq.timeoutMs);
        if (!selected) {
          throw new Error('frame document is unavailable for selector-scoped snapshot');
        }
        try {
          response = (await send('Accessibility.getPartialAXTree', {
            backendNodeId: selected.backendDOMNodeId,
            fetchRelatives: true,
          })) as { nodes?: RawAxNode[] };
        } finally {
          await releaseObject(send, selected.objectId);
        }
      } else {
        response = (await send(
          'Accessibility.getFullAXTree',
          frame ? { frameId: frame.frameId } : undefined,
        )) as { nodes?: RawAxNode[] };
      }

      const { tree, roots } = buildSnapshotTree(
        Array.isArray(response.nodes) ? response.nodes : [],
      );
      const refs: Record<string, SnapshotRef> = {};
      let refNumber = 1;
      const refOrder = tree
        .map((_node, index) => index)
        .toSorted(
          (left, right) =>
            Number(INTERACTIVE_ROLES.has(tree[right].role)) -
            Number(INTERACTIVE_ROLES.has(tree[left].role)),
        );
      for (const index of refOrder) {
        const node = tree[index];
        if (!shouldReference(node) || refNumber > MAX_SNAPSHOT_REFS) continue;
        const ref = `e${refNumber}`;
        refNumber += 1;
        node.ref = ref;
        refs[ref] = {
          role: node.role,
          ...(node.name ? { name: node.name } : {}),
          ...(node.value ? { value: node.value } : {}),
          backendDOMNodeId: node.backendDOMNodeId,
        };
      }

      if (snapshotReq.urls === true) {
        await Promise.all(
          tree
            .filter((node) => node.role === 'link' && node.ref)
            .map(async (node) => {
              try {
                node.url = await resolveHref(send, node.backendDOMNodeId);
              } catch (err) {
                this.logger.warn('failed to resolve snapshot link URL', { tabId, err });
              }
            }),
        );
      }

      const rawLines = renderSnapshotTree(tree, roots, snapshotReq);
      const lines = truncateSnapshotLines(rawLines, snapshotReq.maxChars);
      const visible = visibleRefs(refs, lines);
      this.refsByTab.set(tabId, new Map(Object.entries(visible)));
      const snapshot = lines.join('\n');
      const format = snapshotReq.snapshotFormat ?? 'ai';
      const stats = {
        lines: lines.length,
        chars: snapshot.length,
        refs: Object.keys(visible).length,
        interactive: Object.values(visible).filter((ref) => INTERACTIVE_ROLES.has(ref.role)).length,
      };
      if (format === 'aria') {
        const limit = positiveInt(req.limit, tree.length || 1, tree.length || 1);
        return {
          format,
          targetId: tabId,
          url: wc.getURL(),
          ...(inspection.resources.length > 0 ? { resources: inspection.resources } : {}),
          nodes: tree.slice(0, limit).map((node) => ({
            ...(node.ref && visible[node.ref] ? { ref: node.ref } : {}),
            role: node.role,
            ...(node.name ? { name: node.name } : {}),
            ...(node.value ? { value: node.value } : {}),
            backendDOMNodeId: node.backendDOMNodeId,
          })),
          stats,
        };
      }
      return {
        format,
        targetId: tabId,
        url: wc.getURL(),
        ...(inspection.resources.length > 0 ? { resources: inspection.resources } : {}),
        snapshot,
        refs: visible,
        stats,
      };
    });
  }

  assertResource(tabId: string, url: string): void {
    if (!this.resourcesByTab.get(tabId)?.has(url)) {
      throw new Error('resource is not present in the latest page resource list');
    }
  }

  async evaluate(
    tabId: string,
    wc: WebContents,
    request: Pick<BrowserActRequest, 'fn' | 'ref' | 'timeoutMs'>,
    options?: { onDownloadActivity?: (mayStartDownload: boolean) => void },
  ): Promise<unknown> {
    if (typeof request.fn !== 'string' || request.fn === '') {
      throw new Error('evaluate.fn (JS expression source) required');
    }
    const fnSource = request.fn;
    const timeoutMs = positiveInt(request.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
    const trackDownloadActivity = typeof options?.onDownloadActivity === 'function';
    const probeCleanupKey = trackDownloadActivity
      ? `__cindyEvalProbeCleanup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
      : '';
    return this.withDebugger(wc, async (send) => {
      let probeAttempted = false;
      let probeCleaned = false;
      try {
        let response: {
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        } | undefined;
        if (request.ref) {
          const snapshotRef = this.refsByTab.get(tabId)?.get(request.ref);
          if (!snapshotRef) {
            throw new Error(`unknown or stale snapshot ref: ${request.ref}; take a new snapshot`);
          }
          const target = await resolveRef(send, snapshotRef);
          try {
            probeAttempted = trackDownloadActivity;
            response = (await send('Runtime.callFunctionOn', {
              objectId: target.objectId,
              functionDeclaration: trackDownloadActivity
                ? buildProbedCallFunctionOnDeclaration(probeCleanupKey)
                : `function(fnSource) {
              var candidate = eval("(" + fnSource + ")");
              if (typeof candidate !== "function") {
                throw new Error("evaluate source did not produce a function");
              }
              return Promise.resolve(candidate(this));
            }`,
              arguments: [{ value: fnSource }],
              awaitPromise: true,
              returnByValue: true,
              timeout: timeoutMs,
            })) as typeof response;
          } finally {
            const rawVal = response && !response.exceptionDetails ? response.result?.value : undefined;
            const hasEnvelope = Boolean(
              rawVal
              && typeof rawVal === 'object'
              && Object.prototype.hasOwnProperty.call(rawVal, EVALUATE_DOWNLOAD_ENVELOPE_KEY)
              && typeof (rawVal as { mayStartDownload?: unknown }).mayStartDownload === 'boolean',
            );
            if (trackDownloadActivity && !hasEnvelope) {
              await send('Runtime.callFunctionOn', {
                objectId: target.objectId,
                functionDeclaration: PROBE_CLEANUP_FUNCTION_DECLARATION,
                arguments: [{ value: probeCleanupKey }],
                returnByValue: true,
                timeout: 1_000,
              }).catch(() => undefined);
              probeCleaned = true;
            }
            await releaseObject(send, target.objectId);
          }
        } else {
          probeAttempted = trackDownloadActivity;
          response = (await send('Runtime.evaluate', {
            expression: trackDownloadActivity
              ? buildProbedEvaluateExpression(fnSource, probeCleanupKey)
              : `(() => {
            var candidate = eval("(" + ${JSON.stringify(fnSource)} + ")");
            if (typeof candidate !== "function") {
              throw new Error("evaluate source did not produce a function");
            }
            return Promise.resolve(candidate());
          })()`,
            awaitPromise: true,
            returnByValue: true,
            timeout: timeoutMs,
          })) as typeof response;
        }
        if (response?.exceptionDetails) {
          throw new Error(
            response.exceptionDetails.exception?.description ??
              response.exceptionDetails.text ??
              'evaluate failed',
          );
        }
        const rawValue = response?.result?.value;
        if (trackDownloadActivity) {
          if (
            rawValue
            && typeof rawValue === 'object'
            && Object.prototype.hasOwnProperty.call(rawValue, EVALUATE_DOWNLOAD_ENVELOPE_KEY)
            && typeof (rawValue as { mayStartDownload?: unknown }).mayStartDownload === 'boolean'
          ) {
            probeCleaned = true;
            const envelope = rawValue as { value?: unknown; mayStartDownload: boolean };
            options.onDownloadActivity?.(envelope.mayStartDownload);
            return envelope.value;
          }
          options.onDownloadActivity?.(true);
        }
        return rawValue;
      } finally {
        if (probeAttempted && !probeCleaned) {
          await send('Runtime.evaluate', {
            expression: buildProbeCleanupExpression(probeCleanupKey),
            returnByValue: true,
            timeout: 1_000,
          }).catch(() => undefined);
        }
      }
    });
  }

  async setFiles(
    tabId: string,
    wc: WebContents,
    req: Pick<
      BrowserControlRequest,
      'paths' | 'ref' | 'inputRef' | 'element' | 'query' | 'timeoutMs'
    >,
  ): Promise<{ tabId: string; uploadedFiles: number }> {
    return this.withDebugger(wc, async (send) => {
      let target: ResolvedNode;
      if (req.query && typeof req.query === 'object') {
        target = await resolveElementQuery(send, req.query, req.timeoutMs, { allowHidden: true });
      } else if (typeof req.element === 'string' && req.element !== '') {
        target = await resolveSelector(send, req.element, req.timeoutMs, { allowHidden: true });
      } else {
        const ref = req.inputRef ?? req.ref;
        if (typeof ref !== 'string' || ref === '') {
          throw new Error('upload requires inputRef, ref, element, or query');
        }
        const snapshotRef = this.refsByTab.get(tabId)?.get(ref);
        if (!snapshotRef) {
          throw new Error(`unknown or stale snapshot ref: ${ref}; take a new snapshot`);
        }
        target = await resolveRef(send, snapshotRef);
      }

      try {
        const readiness = await callOnNode<{
          ok: boolean;
          reason?: string;
          multiple?: boolean;
        }>(
          send,
          target.objectId,
          `function() {
            if (!(this instanceof HTMLInputElement) || this.type !== "file") {
              return { ok: false, reason: "upload target is not a file input" };
            }
            if (!this.isConnected) return { ok: false, reason: "upload target is detached" };
            if (this.disabled || this.getAttribute("aria-disabled") === "true") {
              return { ok: false, reason: "upload target is disabled" };
            }
            return { ok: true, multiple: this.multiple };
          }`,
        );
        if (!readiness?.ok) {
          throw new Error(readiness?.reason ?? 'upload target is not ready');
        }
        const paths = req.paths ?? [];
        if (paths.length > 1 && readiness.multiple !== true) {
          throw new Error('upload target accepts only one file');
        }
        await send('DOM.setFileInputFiles', {
          files: paths,
          objectId: target.objectId,
        });
        return {
          tabId,
          uploadedFiles: paths.length,
        };
      } finally {
        await releaseObject(send, target.objectId);
      }
    });
  }

  async act(
    tabId: string,
    wc: WebContents,
    request: BrowserActRequest,
    options?: {
      nativeKeyDispatch?: NativeKeyDispatcher;
      platform?: NodeJS.Platform;
      readClipboardText?: () => string;
      waitForNetworkIdle?: (timeoutMs: number) => Promise<void>;
      onCursor?: (signal: RsbAutomationCursorSignal) => void;
      ownerWebContents?: WebContents | null;
    },
  ): Promise<RsbActResult> {
    const emitCursor = (
      x: number,
      y: number,
      action: RsbBrowserAutomationActionKind,
      pressed?: boolean,
    ): void => {
      if (!options?.onCursor) return;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const scale = resolveCursorCoordinateScale(wc, options.ownerWebContents);
      options.onCursor({
        x: Math.max(0, x * scale),
        y: Math.max(0, y * scale),
        action,
        ...(pressed !== undefined ? { pressed } : {}),
      });
    };
    const emitCursorForNode = async (
      send: DebuggerTransport['sendCommand'],
      node: ResolvedNode,
      action: RsbBrowserAutomationActionKind,
      pressed?: boolean,
    ): Promise<void> => {
      if (!options?.onCursor) return;
      try {
        const point = await centerOfNode(send, node, { focus: false });
        emitCursor(point.x, point.y, action, pressed);
      } catch {
      }
    };
    return this.withDebugger(wc, async (send) => {
      const dispatchInput: InputDispatcher = async (method, params, targetTicket) => {
        this.assertActive();
        const result = await dispatchTranslatedInput(wc, method, params, targetTicket);
        this.assertActive();
        return result;
      };
      const resolveTarget = async (
        ref = request.ref,
        selector = request.selector,
        query = request.query,
      ): Promise<ResolvedNode> => {
        if (query && typeof query === 'object') {
          return resolveElementQuery(send, query, request.timeoutMs);
        }
        if (typeof selector === 'string' && selector !== '') {
          return resolveSelector(send, selector, request.timeoutMs);
        }
        if (typeof ref !== 'string' || ref === '') {
          throw new Error(`${request.kind} requires ref, selector, or query`);
        }
        const target = this.refsByTab.get(tabId)?.get(ref);
        if (!target) throw new Error(`unknown or stale snapshot ref: ${ref}; take a new snapshot`);
        return resolveRef(send, target);
      };

      switch (request.kind) {
        case 'saveResource':
          throw new Error('saveResource must be handled by the browser artifact manager');
        case 'click': {
          return withReleasedNode(send, resolveTarget, async (target) => {
            await waitForActionable(send, target, { timeoutMs: request.timeoutMs });
            const ticket = await stampActionTarget(send, target);
            const point = await centerOfNode(send, target);
            emitCursor(point.x, point.y, 'click', true);
            try {
              await dispatchClick(dispatchInput, point.x, point.y, request, ticket);
            } finally {
              emitCursor(point.x, point.y, 'click', false);
            }
            return { tabId, kind: request.kind, ...point };
          });
        }
        case 'clickCoords': {
          const x = finiteNonNegative(request.x, 'clickCoords.x');
          const y = finiteNonNegative(request.y, 'clickCoords.y');
          emitCursor(x, y, 'click', true);
          try {
            await dispatchClick(dispatchInput, x, y, request);
          } finally {
            emitCursor(x, y, 'click', false);
          }
          return { tabId, kind: request.kind, x, y };
        }
        case 'fill': {
          if (Array.isArray(request.fields) && request.fields.length > 0) {
            let filled = 0;
            for (const rawField of request.fields) {
              if (!rawField || typeof rawField !== 'object') {
                throw new Error('fill.fields entries must be objects');
              }
              const field = rawField as Record<string, unknown>;
              if (typeof field.ref !== 'string' || field.ref === '') {
                throw new Error('fill.fields[].ref required');
              }
              const fieldRef = field.ref;
              await withReleasedNode(
                send,
                () => resolveTarget(fieldRef, undefined, undefined),
                async (target) => {
                  await waitForActionable(send, target, { timeoutMs: request.timeoutMs });
                  await emitCursorForNode(send, target, 'fill', false);
                  await fillNode(
                    send,
                    target,
                    field.value,
                    typeof field.type === 'string' ? field.type : undefined,
                  );
                },
              );
              filled += 1;
            }
            return { tabId, kind: request.kind, filled };
          }
          return withReleasedNode(send, resolveTarget, async (target) => {
            await waitForActionable(send, target, {
              editable: true,
              timeoutMs: request.timeoutMs,
            });
            await focusNode(send, target, true);
            await emitCursorForNode(send, target, 'fill', false);
            if (typeof request.text !== 'string') throw new Error('fill.text required');
            await fillNode(send, target, request.text);
            if (request.submit === true) {
              const ticket = await stampActionTarget(send, target);
              await dispatchKey(dispatchInput, 'Enter', ticket);
            }
            return { tabId, kind: request.kind, textLength: request.text.length };
          });
        }
        case 'type': {
          return withReleasedNode(send, resolveTarget, async (target) => {
            await waitForActionable(send, target, {
              editable: true,
              timeoutMs: request.timeoutMs,
            });
            await focusNode(send, target, true);
            await emitCursorForNode(send, target, 'type', false);
            const ticket = await stampActionTarget(send, target);
            if (typeof request.text !== 'string') throw new Error('type.text required');
            const structured = await callOnNode<boolean>(
              send,
              target.objectId,
              `function() {
                return this instanceof HTMLInputElement
                  && ["date", "datetime-local", "month", "time", "week"].includes(this.type);
              }`,
            );
            if (structured) {
              await fillNode(send, target, request.text);
            } else if (request.slowly === true) {
              const perCharacterDelay = Math.min(request.delayMs ?? 50, 1_000);
              for (const character of Array.from(request.text)) {
                await dispatchInput('Input.insertText', { text: character }, ticket);
                if (perCharacterDelay > 0) await delay(perCharacterDelay);
              }
            } else {
              await selectEditableContents(send, target);
              await dispatchInput('Input.insertText', { text: request.text }, ticket);
            }
            if (request.submit === true) await dispatchKey(dispatchInput, 'Enter', ticket);
            return { tabId, kind: request.kind, textLength: request.text.length };
          });
        }
        case 'press': {
          let ticket: string | undefined;
          if (request.ref || request.selector || request.query) {
            return withReleasedNode(send, resolveTarget, async (target) => {
              await waitForActionable(send, target, { timeoutMs: request.timeoutMs });
              await focusNode(send, target);
              const targetTicket = await stampActionTarget(send, target);
              if (typeof request.key !== 'string' || request.key === '') {
                throw new Error('press.key required');
              }
              await dispatchKey(
                dispatchInput,
                request.key,
                targetTicket,
                options?.nativeKeyDispatch,
                request.delayMs,
                {
                  platform: options?.platform,
                  readClipboardText: options?.readClipboardText,
                },
              );
              return { tabId, kind: request.kind, key: request.key };
            });
          }
          if (typeof request.key !== 'string' || request.key === '') {
            throw new Error('press.key required');
          }
          await dispatchKey(
            dispatchInput,
            request.key,
            ticket,
            options?.nativeKeyDispatch,
            request.delayMs,
            {
              platform: options?.platform,
              readClipboardText: options?.readClipboardText,
            },
          );
          return { tabId, kind: request.kind, key: request.key };
        }
        case 'scroll': {
          const { direction, deltaX, deltaY } = resolveScrollDelta(request);
          const located = Boolean(request.ref || request.selector || request.query);
          const scrolled = located
            ? await withReleasedNode(send, resolveTarget, async (target) => {
                await emitCursorForNode(send, target, 'scroll', false);
                return scrollWithinPage(send, target, deltaX, deltaY);
              })
            : await scrollWithinPage(send, undefined, deltaX, deltaY);
          return {
            tabId,
            kind: request.kind,
            direction,
            deltaX,
            deltaY,
            ...(scrolled && typeof scrolled === 'object' ? scrolled as Record<string, unknown> : {}),
          };
        }
        case 'hover': {
          return withReleasedNode(send, resolveTarget, async (target) => {
            await waitForActionable(send, target, { timeoutMs: request.timeoutMs });
            const ticket = await stampActionTarget(send, target);
            const point = await centerOfNode(send, target, { focus: false });
            emitCursor(point.x, point.y, 'hover', false);
            await dispatchInput(
              'Input.dispatchMouseEvent',
              {
                type: 'mouseMoved',
                x: point.x,
                y: point.y,
                modifiers: modifierMask(request.modifiers),
              },
              ticket,
            );
            return { tabId, kind: request.kind, ...point };
          });
        }
        case 'drag': {
          let startTarget: ResolvedNode | undefined;
          let endTarget: ResolvedNode | undefined;
          try {
            const resolvedStart = await resolveTarget(request.startRef, undefined);
            startTarget = resolvedStart;
            const resolvedEnd = await resolveTarget(request.endRef, undefined);
            endTarget = resolvedEnd;
            const start = await centerOfNode(send, resolvedStart);
            const end = await centerOfNode(send, resolvedEnd);
            await assertNonZeroGuestViewport(send);
            let lastCursorX = start.x;
            let lastCursorY = start.y;
            emitCursor(start.x, start.y, 'drag', true);
            try {
              await send('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: start.x,
                y: start.y,
              });
              await send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: start.x,
                y: start.y,
                button: 'left',
                clickCount: 1,
              });
              for (let step = 1; step <= 8; step += 1) {
                const ratio = step / 8;
                const nextX = start.x + (end.x - start.x) * ratio;
                const nextY = start.y + (end.y - start.y) * ratio;
                if (step === 4 || step === 8) {
                  lastCursorX = nextX;
                  lastCursorY = nextY;
                  emitCursor(nextX, nextY, 'drag', true);
                }
                await send('Input.dispatchMouseEvent', {
                  type: 'mouseMoved',
                  x: nextX,
                  y: nextY,
                  button: 'left',
                  buttons: 1,
                });
              }
              lastCursorX = end.x;
              lastCursorY = end.y;
              await send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: end.x,
                y: end.y,
                button: 'left',
                clickCount: 1,
              });
            } finally {
              emitCursor(lastCursorX, lastCursorY, 'drag', false);
            }
            return { tabId, kind: request.kind, start, end };
          } finally {
            await releaseObject(send, startTarget?.objectId);
            await releaseObject(send, endTarget?.objectId);
          }
        }
        case 'select': {
          return withReleasedNode(send, resolveTarget, async (target) => {
            await waitForActionable(send, target, { timeoutMs: request.timeoutMs });
            await emitCursorForNode(send, target, 'select', false);
            const values = Array.isArray(request.values)
              ? request.values.filter((value): value is string => typeof value === 'string')
              : [];
            if (values.length === 0) throw new Error('select.values required');
            const selected = await callOnNode<string[]>(
              send,
              target.objectId,
              `function(values) {
              if (!(this instanceof HTMLSelectElement)) throw new Error("target is not a select element");
              if (values.length > 1 && !this.multiple) {
                throw new Error("target select does not accept multiple values");
              }
              const missing = values.filter((value) => (
                !Array.from(this.options).some((option) => (
                  option.value === value || option.label === value
                ))
              ));
              if (missing.length > 0) {
                throw new Error("select options not found: " + missing.join(", "));
              }
              for (const option of this.options) {
                option.selected = values.includes(option.value) || values.includes(option.label);
              }
              this.dispatchEvent(new Event("input", { bubbles: true }));
              this.dispatchEvent(new Event("change", { bubbles: true }));
              return Array.from(this.selectedOptions, option => option.value);
            }`,
              [values],
            );
            return { tabId, kind: request.kind, values: selected };
          });
        }
        case 'resize': {
          if (request.width === undefined && request.height === undefined) {
            await send('Emulation.clearDeviceMetricsOverride');
            return { tabId, kind: request.kind, reset: true };
          }
          const width = positiveInt(request.width, 0, 16_384);
          const height = positiveInt(request.height, 0, 16_384);
          if (width <= 0 || height <= 0) throw new Error('resize width and height required');
          await send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: false,
          });
          return { tabId, kind: request.kind, width, height };
        }
        case 'wait': {
          const waitDeadline =
            Date.now() +
            positiveInt(request.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS);
          const timeMs = Math.min(
            typeof request.timeMs === 'number' && request.timeMs >= 0 ? request.timeMs : 0,
            MAX_WAIT_TIMEOUT_MS,
          );
          if (timeMs > 0) await delay(timeMs);
          const timeoutMs = positiveInt(
            request.timeoutMs,
            DEFAULT_WAIT_TIMEOUT_MS,
            MAX_WAIT_TIMEOUT_MS,
          );
          const hasCondition = Boolean(
            request.selector ||
            request.url ||
            request.loadState ||
            request.text ||
            request.textGone ||
            request.fn,
          );
          if (hasCondition) {
            const params = {
              selector: request.selector,
              url: request.url,
              loadState: request.loadState,
              text: request.text,
              textGone: request.textGone,
              fn: request.fn,
              timeoutMs,
            };
            const result = (await send('Runtime.evaluate', {
              expression: `(() => {
                const params = ${JSON.stringify(params)};
                const deadline = Date.now() + params.timeoutMs;
                let predicate;
                if (params.fn) {
                  predicate = eval("(" + params.fn + ")");
                  if (typeof predicate !== "function") throw new Error("wait.fn did not produce a function");
                }
                const matches = async () => {
                  if (params.selector) {
                    const element = document.querySelector(params.selector);
                    if (!element) return false;
                    const style = getComputedStyle(element);
                    const rect = element.getBoundingClientRect();
                    if (
                      style.display === "none"
                      || style.visibility === "hidden"
                      || style.visibility === "collapse"
                      || rect.width <= 0
                      || rect.height <= 0
                    ) return false;
                  }
                  if (params.url && location.href !== params.url && !location.href.includes(params.url)) return false;
                  if (params.text && !(document.body?.innerText || "").includes(params.text)) return false;
                  if (params.textGone && (document.body?.innerText || "").includes(params.textGone)) return false;
                  if (params.loadState === "load" && document.readyState !== "complete") return false;
                  if (params.loadState === "domcontentloaded" && document.readyState === "loading") return false;
                  if (params.loadState === "networkidle" && document.readyState !== "complete") return false;
                  if (predicate && !await Promise.resolve(predicate())) return false;
                  return true;
                };
                return new Promise((resolve, reject) => {
                  const poll = async () => {
                    try {
                      if (await matches()) return resolve({ url: location.href, readyState: document.readyState });
                      if (Date.now() >= deadline) return reject(new Error("wait timed out"));
                      setTimeout(poll, 100);
                    } catch (error) {
                      reject(error);
                    }
                  };
                  void poll();
                });
              })()`,
              awaitPromise: true,
              returnByValue: true,
              timeout: timeoutMs + 1_000,
            })) as {
              result?: { value?: unknown };
              exceptionDetails?: { exception?: { description?: string }; text?: string };
            };
            if (result.exceptionDetails) {
              throw new Error(
                result.exceptionDetails.exception?.description ??
                  result.exceptionDetails.text ??
                  'wait failed',
              );
            }
            if (request.loadState === 'networkidle') {
              const remainingMs = waitDeadline - Date.now();
              if (remainingMs <= 0) throw new Error('wait timed out');
              await options?.waitForNetworkIdle?.(remainingMs);
            }
            return { tabId, kind: request.kind, waitedMs: timeMs, state: result.result?.value };
          }
          return { tabId, kind: request.kind, waitedMs: timeMs };
        }
        case 'evaluate':
        case 'close':
          throw new Error(`${request.kind} is handled by the backend`);
      }
    });
  }
}
