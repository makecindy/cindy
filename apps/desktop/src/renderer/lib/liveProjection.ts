const layout = `
html,body,#root{margin:0;overflow:hidden}
body{pointer-events:none!important}
*{scroll-behavior:auto!important;overflow-anchor:none!important}
[data-radix-popper-content-wrapper]{max-width:100vw;max-height:100vh}
html, body, #root, [data-plugin-ui-element="workspace"] { height: 100vh !important; width: 100vw !important; }
[data-plugin-ui-element="workspace"] { --docked-sidebar-max-width: min(calc(100vw * 0.18), 220px) !important; }
[data-scroll-container] :is(p, li, code, pre, td) { text-rendering: optimizeLegibility; }
.absolute:has(> .wallpaper-composer-zone) { inset-inline: 20px !important; min-width: 0 !important; }
.wallpaper-composer-zone { min-width: 0 !important; max-width: 100% !important; }
.wallpaper-composer-zone > *, [data-chat-composer-stack], [data-composer-status-row], [data-chat-input-root] {
  min-width: 0 !important; max-width: 100% !important; box-sizing: border-box !important;
}
.wallpaper-composer-zone > [style*="width"], [data-chat-composer-stack], [data-composer-status-row] {
  width: min(100%, 880px) !important;
}
[data-scroll-container] > div { max-width: 920px !important; }
[data-scroll-container] :is(p, li, td) { overflow-wrap: anywhere; }
[data-chat-input-root] [contenteditable] { overflow-wrap: anywhere; min-width: 0; }
[data-scroll-container] pre { white-space: pre-wrap; overflow-wrap: anywhere; }
[data-panel-drag-root="chat-main"] { min-width: 0 !important; }
[data-scroll-container] > div { padding-inline: 20px !important; box-sizing: border-box; }
@media (max-width: 1080px) {
  [data-scroll-container] > div { padding-inline: 12px !important; }
  [data-scroll-container] pre { overflow-wrap: anywhere; white-space: pre-wrap; }
}`;

const canvasProbeSize = 32;
const canvasConfirmMaxSide = 512;
const browserCanvasAttribute = 'data-live-projection-browser-canvas';

function isMirroredBrowserCanvas(node: Node) {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(browserCanvasAttribute);
}

function mirrorBrowserPanels(host: Document, view: Document) {
  const selector = '[data-pool-tab-id][data-pool-presentation="visible"] > webview';
  const panels = new Map<HTMLElement, { canvas: HTMLCanvasElement; busy: boolean }>();

  async function paint(source: HTMLElement, panel: { canvas: HTMLCanvasElement; busy: boolean }) {
    if (panel.busy) return;
    panel.busy = true;
    const { canvas } = panel;
    const current = () =>
      panels.get(source) === panel &&
      canvas.isConnected &&
      source.isConnected &&
      source.matches(selector) &&
      source.parentElement?.dataset.poolTabId === canvas.parentElement?.dataset.browserTabSlot;
    try {
      const tabId = source.parentElement?.dataset.poolTabId;
      if (!tabId) return;
      const { data } = await host.defaultView!.electronAPI.rsbBrowserBridge.captureScreenshotData({
        tabId,
      });
      if (!current()) return;
      const bytes = new Uint8Array(data);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      try {
        if (!current()) return;
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
      } finally {
        bitmap.close();
      }
    } catch {
      canvas.remove();
    } finally {
      panel.busy = false;
    }
  }

  function sync() {
    for (const [source, panel] of panels) {
      if (
        !source.isConnected ||
        !source.matches(selector) ||
        !panel.canvas.isConnected ||
        source.parentElement?.dataset.poolTabId !==
          panel.canvas.parentElement?.dataset.browserTabSlot
      ) {
        panel.canvas.remove();
        panels.delete(source);
      }
    }
    for (const source of host.querySelectorAll<HTMLElement>(selector)) {
      const id = source.parentElement?.dataset.poolTabId;
      if (!id || !host.defaultView?.electronAPI?.rsbBrowserBridge?.captureScreenshotData) continue;
      let panel = panels.get(source);
      if (!panel) {
        const slot = Array.from(view.querySelectorAll<HTMLElement>('[data-browser-tab-slot]')).find(
          (el) => el.dataset.browserTabSlot === id,
        );
        if (!slot) continue;
        const canvas = view.createElement('canvas');
        canvas.setAttribute(browserCanvasAttribute, '');
        canvas.style.cssText =
          'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none';
        slot.prepend(canvas);
        panel = { canvas, busy: false };
        panels.set(source, panel);
      }
      void paint(source, panel);
    }
  }
  sync();
  const timer = window.setInterval(sync, 300);
  return () => {
    window.clearInterval(timer);
    for (const panel of panels.values()) panel.canvas.remove();
    panels.clear();
  };
}

export function projectLiveView(host: Document, view: Document) {
  let stopped = false;
  const nodes = new WeakMap<Node, Node>([
    [host.body, view.body],
    [host.documentElement, view.documentElement],
  ]);
  const scrollers = new Set<Element>();
  const canvases = new Set<HTMLCanvasElement>();
  const ignored =
    /^(script|noscript|iframe|object|embed|webview|audio|video|animate|animateTransform|set|link|base|meta|style|template|foreignobject)$/i;
  const forbidden = /^(on|srcdoc|autoplay|autofocus|formaction|action|nonce|integrity|value$)/i;
  function attrs(src: Element, dest: Element) {
    for (const attr of Array.from(dest.attributes)) {
      if (!src.hasAttribute(attr.name)) dest.removeAttribute(attr.name);
    }
    for (const attr of Array.from(src.attributes)) {
      const { name, value } = attr;
      if (
        forbidden.test(name) ||
        name === 'srcset' ||
        name === 'is' ||
        (name.endsWith('href') && !value.startsWith('#'))
      )
        continue;
      if (name === 'src' && src.localName !== 'img') continue;
      if (dest.getAttribute(name) !== value) {
        try {
          dest.setAttributeNS(attr.namespaceURI, name, value);
        } catch {
          continue;
        }
      }
    }
    if (src.localName === 'input') {
      const input = src as HTMLInputElement;
      (dest as HTMLInputElement).checked = input.checked;
      (dest as HTMLInputElement).value = ['password', 'file', 'hidden'].includes(input.type)
        ? ''
        : input.value;
    }
    if (src === host.body) (dest as HTMLElement).inert = true;
    if (src.localName === 'textarea')
      (dest as HTMLTextAreaElement).value = (src as HTMLTextAreaElement).value;
  }
  function create(n: Node): Node | undefined {
    if (n.nodeType === Node.TEXT_NODE) {
      const text = view.createTextNode(n.nodeValue ?? '');
      nodes.set(n, text);
      return text;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const src = n as Element;
    if (
      src.id === 'browser-webview-pool' ||
      src.hasAttribute('data-pool-tab-id') ||
      ignored.test(src.localName) ||
      src.localName.includes('-')
    )
      return;
    const dest = view.createElementNS(src.namespaceURI, src.localName);
    nodes.set(n, dest);
    attrs(src, dest);
    if (src.hasAttribute('data-scroll-container') || src.scrollTop || src.scrollLeft)
      scrollers.add(src);
    if (src.localName === 'canvas') canvases.add(src as HTMLCanvasElement);
    reconcile(n, dest);
    return dest;
  }
  function reconcile(src: Node, dest: Node) {
    let next = dest.firstChild;
    while (next && isMirroredBrowserCanvas(next)) next = next.nextSibling;
    for (const child of Array.from(src.childNodes)) {
      const item = nodes.get(child) ?? create(child);
      if (!item) continue;
      if (item !== next) dest.insertBefore(item, next);
      next = item.nextSibling;
      while (next && isMirroredBrowserCanvas(next)) next = next.nextSibling;
    }
    while (next) {
      const after = next.nextSibling;
      if (!isMirroredBrowserCanvas(next)) dest.removeChild(next);
      next = after;
    }
  }
  function styles() {
    const rules = view.createElement('style');
    rules.textContent = layout;
    const sheets = Array.from(
      host.head.querySelectorAll('style,link[rel="stylesheet"]'),
      (sheet) => {
        const copy = view.createElement(sheet.localName);
        if (sheet.localName === 'link') {
          copy.setAttribute('rel', 'stylesheet');
          copy.setAttribute('href', (sheet as HTMLLinkElement).href);
        } else copy.textContent = sheet.textContent;
        if (sheet.hasAttribute('media')) copy.setAttribute('media', sheet.getAttribute('media')!);
        return copy;
      },
    );
    view.head.replaceChildren(...sheets, rules);
  }
  function scroll() {
    for (const src of scrollers) {
      const dest = nodes.get(src) as HTMLElement | undefined;
      if (!src.isConnected || !dest?.isConnected) {
        scrollers.delete(src);
        continue;
      }
      dest.scrollLeft = src.scrollLeft;
      const range = src.scrollHeight - src.clientHeight;
      const max = dest.scrollHeight - dest.clientHeight;
      const chat = src.hasAttribute('data-scroll-container');
      if (chat && range - src.scrollTop < 12) {
        dest.scrollTop = max;
        continue;
      }
      if (chat) {
        const top = src.getBoundingClientRect().top;
        const row = Array.from(
          src.querySelectorAll('[data-render-item-key]:not([data-message-placeholder])'),
        ).find((e) => e.getBoundingClientRect().bottom > top);
        const copy = row && (nodes.get(row) as HTMLElement | undefined);
        if (row && copy) {
          const rect = row.getBoundingClientRect();
          dest.scrollTop +=
            copy.getBoundingClientRect().top -
            dest.getBoundingClientRect().top -
            ((rect.top - top) * copy.offsetHeight) / Math.max(1, rect.height);
          continue;
        }
      }
      dest.scrollTop = range > 0 ? (max * src.scrollTop) / range : 0;
    }
    view.querySelectorAll<HTMLElement>('[data-radix-popper-content-wrapper]').forEach((el) => {
      const r = el.getBoundingClientRect();
      const dx = Math.min(0, view.documentElement.clientWidth - r.right - 4);
      const dy = Math.min(0, view.documentElement.clientHeight - r.bottom - 4);
      if (dx || dy)
        el.style.transform =
          'translate(' + Math.max(0, r.x + dx) + 'px,' + Math.max(0, r.y + dy) + 'px)';
    });
  }
  let dirty = false;
  let scheduled = 0;
  const changes = new Map<Node, Set<string>>();
  function flush() {
    scheduled = 0;
    if (stopped || !host.body?.isConnected) return;
    if (dirty) {
      styles();
      dirty = false;
    }
    for (const [node, types] of changes) {
      const dest = nodes.get(node);
      if (!dest || !node.isConnected) continue;
      if (types.has('characterData')) dest.nodeValue = node.nodeValue;
      if (types.has('attributes')) attrs(node as Element, dest as Element);
      if (types.has('childList')) reconcile(node, dest);
    }
    changes.clear();
    scroll();
  }
  function queue() {
    if (!stopped && !scheduled) scheduled = window.setTimeout(flush, 48);
  }
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (host.head.contains(r.target)) {
        dirty = true;
        continue;
      }
      const set = changes.get(r.target) ?? new Set<string>();
      set.add(r.type);
      changes.set(r.target, set);
    }
    queue();
  });
  function onScroll(e: Event) {
    if ((e.target as Node)?.nodeType === 1) scrollers.add(e.target as Element);
    queue();
  }
  function onInput(e: Event) {
    if (e.target) {
      const target = e.target as Node;
      const set = changes.get(target) ?? new Set<string>();
      set.add('attributes');
      changes.set(target, set);
      queue();
    }
  }
  view.addEventListener('load', queue, true);
  styles();
  attrs(host.documentElement, view.documentElement);
  attrs(host.body, view.body);
  reconcile(host.body, view.body);

  scroll();
  observer.observe(host.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  host.addEventListener('scroll', onScroll, true);
  host.addEventListener('input', onInput, true);
  const stopPanels = mirrorBrowserPanels(host, view);
  let probe: HTMLCanvasElement | undefined;
  function readsVisible(source: HTMLCanvasElement, width: number, height: number): boolean {
    probe ??= view.createElement('canvas');
    probe.width = width;
    probe.height = height;
    const context = probe.getContext('2d', { willReadFrequently: true });
    if (!context) return true;
    context.clearRect(0, 0, width, height);
    context.drawImage(source, 0, 0, source.width, source.height, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    for (let index = 3; index < data.length; index += 4) if (data[index]) return true;
    return false;
  }
  function confirmSize(source: HTMLCanvasElement): [number, number] {
    const scale = Math.min(1, canvasConfirmMaxSide / Math.max(source.width, source.height));
    return [Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale))];
  }
  function hasVisiblePixels(source: HTMLCanvasElement): boolean {
    try {
      return (
        readsVisible(source, canvasProbeSize, canvasProbeSize) ||
        readsVisible(source, ...confirmSize(source))
      );
    } catch {
      return true;
    }
  }
  const tick = window.setInterval(() => {
    for (const canvas of canvases) {
      if (!canvas.isConnected) {
        canvases.delete(canvas);
        continue;
      }
      const copy = nodes.get(canvas) as HTMLCanvasElement;
      if (canvas.width && canvas.height && copy?.isConnected) {
        const context = copy.getContext('2d');
        if (hasVisiblePixels(canvas)) context?.clearRect(0, 0, copy.width, copy.height);
        context?.drawImage(canvas, 0, 0);
      }
    }
  }, 120);
  view.defaultView?.addEventListener('resize', queue);
  void view.fonts?.ready.then(queue);
  return () => {
    stopped = true;
    stopPanels();
    observer.disconnect();
    host.removeEventListener('scroll', onScroll, true);
    host.removeEventListener('input', onInput, true);
    view.removeEventListener('load', queue, true);
    view.defaultView?.removeEventListener('resize', queue);
    window.clearInterval(tick);
    window.clearTimeout(scheduled);
  };
}
