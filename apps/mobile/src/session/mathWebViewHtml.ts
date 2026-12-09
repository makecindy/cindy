import { lightColors, typeScale } from '@/theme/tokens';
import {
  MOBILE_KATEX_CSS,
  MOBILE_KATEX_JS,
} from '@/session/richContentAssets.generated';
export { MOBILE_KATEX_VERSION } from '@/session/richContentAssets.generated';

const KATEX_LOCAL_TIMEOUT_MS = 1000;

export function buildKatexLoaderJs(onReadyJs: string, onErrorJs = ''): string {
  return `
    (function () {
      var done = false;
      var timer = setTimeout(fail, ${KATEX_LOCAL_TIMEOUT_MS});
      function fail() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ${onErrorJs} } catch (error) { /* 保持源码展示 */ }
      }
      try {
        var style = document.createElement('style');
        style.textContent = ${serializeForScript(MOBILE_KATEX_CSS)};
        document.head.appendChild(style);
        var script = document.createElement('script');
        script.textContent = ${serializeForScript(MOBILE_KATEX_JS)};
        document.head.appendChild(script);
        if (!window.katex) { fail(); return; }
        try { ${onReadyJs} } catch (error) { fail(); return; }
        done = true;
        clearTimeout(timer);
      } catch (error) {
        fail();
      }
    })();
  `;
}

export interface MathWebViewColors {
  background?: string;
  textPrimary?: string;
  textSecondary?: string;
  errorColor?: string;
}

const SAFE_CSS_COLOR_RE =
  /^(transparent|#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9,.%\s/]*\))$/;

function safeCssColor(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed && SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

export const MATH_BASE_KATEX_EM = 1.08;
export const MATH_MIN_FIT_SCALE = 0.76;

export interface DisplayMathClassList {
  add(token: string): void;
  remove(token: string): void;
  contains(token: string): boolean;
}

export interface DisplayMathHtmlElementLike {
  scrollWidth?: number;
  getBoundingClientRect?: () => { width: number };
}

export interface DisplayMathKatexElementLike {
  style: { fontSize: string };
  scrollWidth?: number;
  querySelector?: (selector: string) => DisplayMathHtmlElementLike | null;
}

export interface DisplayMathContainerElementLike {
  classList: DisplayMathClassList;
}

export interface DisplayMathRootElementLike {
  clientWidth: number;
}

export function computeDisplayMathScale(
  availableWidth: number,
  naturalWidth: number,
): { fontSizeEm: string; ratio: number } | null {
  if (!(availableWidth > 0) || !(naturalWidth > availableWidth)) {
    return null;
  }
  const ratio = Math.max(MATH_MIN_FIT_SCALE, availableWidth / naturalWidth);
  return {
    ratio,
    fontSizeEm: `${(MATH_BASE_KATEX_EM * ratio).toFixed(4)}em`,
  };
}

export function shouldEnableDisplayMathOverflow(
  availableWidth: number,
  measuredWidthAfterScale: number,
): boolean {
  return availableWidth > 0 && measuredWidthAfterScale > availableWidth + 1;
}

export function measureDisplayFormulaWidth(
  displayEl: DisplayMathContainerElementLike | null,
  katexEl: DisplayMathKatexElementLike,
): number {
  const htmlEl = katexEl.querySelector ? katexEl.querySelector('.katex-html') : null;
  const hadOverflow = displayEl ? displayEl.classList.contains('katex-overflow') : false;
  if (displayEl && !hadOverflow) displayEl.classList.add('katex-overflow');
  let width = katexEl.scrollWidth || 0;
  if (htmlEl) {
    const rectW = htmlEl.getBoundingClientRect ? Math.ceil(htmlEl.getBoundingClientRect().width) : 0;
    width = Math.max(width, htmlEl.scrollWidth || 0, rectW);
  }
  if (displayEl && !hadOverflow) displayEl.classList.remove('katex-overflow');
  return width;
}

export function fitDisplayFormulaElement(
  rootEl: DisplayMathRootElementLike,
  displayEl: DisplayMathContainerElementLike | null,
  katexEl: DisplayMathKatexElementLike | null,
  paddingX = 16,
): void {
  if (!katexEl) return;
  if (displayEl) displayEl.classList.remove('katex-overflow');
  katexEl.style.fontSize = '';
  const available = rootEl.clientWidth - paddingX;
  const natural = measureDisplayFormulaWidth(displayEl, katexEl);
  const fit = computeDisplayMathScale(available, natural);
  if (!fit) return;
  katexEl.style.fontSize = fit.fontSizeEm;
  if (displayEl && shouldEnableDisplayMathOverflow(available, measureDisplayFormulaWidth(displayEl, katexEl))) {
    displayEl.classList.add('katex-overflow');
  }
}

export function buildMathWebViewHtml(
  latex: string,
  theme: MathWebViewColors = {},
  cachedMarkup?: string,
  captureMarkup = false,
  readingMultiplier = 1,
): string {
  const background = safeCssColor(theme.background, lightColors.surface);
  const textPrimary = safeCssColor(theme.textPrimary, lightColors.textPrimary);
  const textSecondary = safeCssColor(
    theme.textSecondary,
    lightColors.textSecondary,
  );
  const errorColor = safeCssColor(theme.errorColor, textSecondary);
  const trimmed = latex.trim();
  const serializedSource = serializeForScript(trimmed);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <style>
    html, body {
      margin: 0;
      padding: 0;
      background: ${background};
      color: ${textPrimary};
      font-size: ${typeScale.bodySmall * readingMultiplier}px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #root {
      box-sizing: border-box;
      width: 100%;
      padding: 10px 8px;
      overflow-x: auto;
      overflow-y: hidden;
      -webkit-overflow-scrolling: touch;
      text-align: center;
    }
    #root .katex-display {
      margin: 0;
      overflow: visible;
    }
    #root .katex-display > .katex {
      font-size: ${MATH_BASE_KATEX_EM}em;
      line-height: 1.3;
      white-space: nowrap;
    }
    #root .katex-display.katex-overflow {
      text-align: left;
    }
    #root .katex-display.katex-overflow > .katex {
      text-align: left;
      display: inline-block;
      min-width: 100%;
    }
    pre {
      margin: 0;
      text-align: left;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: ${typeScale.footnote * readingMultiplier}px;
      line-height: 1.45;
      color: ${textSecondary};
    }
  </style>
</head>
<body>
  <div id="root"><pre>${escapeHtmlText(trimmed)}</pre></div>
  <script>
    var source = ${serializedSource};
    var root = document.getElementById('root');

    var BASE_KATEX_EM = ${MATH_BASE_KATEX_EM};
    var MIN_FIT_SCALE = ${MATH_MIN_FIT_SCALE};

    function measureFormulaWidth(displayEl, katexEl) {
      var htmlEl = katexEl.querySelector ? katexEl.querySelector('.katex-html') : null;
      var hadOverflow = displayEl ? displayEl.classList.contains('katex-overflow') : false;
      if (displayEl && !hadOverflow) displayEl.classList.add('katex-overflow');
      var w = katexEl.scrollWidth || 0;
      if (htmlEl) {
        var rectW = htmlEl.getBoundingClientRect ? Math.ceil(htmlEl.getBoundingClientRect().width) : 0;
        w = Math.max(w, htmlEl.scrollWidth || 0, rectW);
      }
      if (displayEl && !hadOverflow) displayEl.classList.remove('katex-overflow');
      return w;
    }

    function fitFormula() {
      var displayEl = root.querySelector('.katex-display');
      var katexEl = displayEl ? displayEl.querySelector('.katex') : root.querySelector('.katex');
      if (!katexEl) return;
      if (displayEl) displayEl.classList.remove('katex-overflow');
      katexEl.style.fontSize = '';
      var cs = window.getComputedStyle ? window.getComputedStyle(root) : null;
      var padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 16;
      var available = root.clientWidth - padX;
      var natural = measureFormulaWidth(displayEl, katexEl);
      if (available > 0 && natural > available) {
        var ratio = Math.max(MIN_FIT_SCALE, available / natural);
        katexEl.style.fontSize = (BASE_KATEX_EM * ratio).toFixed(4) + 'em';
        if (displayEl && measureFormulaWidth(displayEl, katexEl) > available + 1) {
          displayEl.classList.add('katex-overflow');
        }
      }
    }

    var lastSentHeight = 0;
    var lastSentStage = '';
    // stage 语义:'source' = 源码占位的过渡态高度;'katex' = KaTeX 成品的最终
    // 态高度。宿主组件对已有最终高度缓存的公式会忽略过渡态上报,重访零跳动。
    function reportHeight(stage) {
      if (!window.ReactNativeWebView) return;
      var height = Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight));
      // 滞回去抖:相近高度不重复上报(阈值与宿主同口径);stage 升级
      // (source → katex)即使高度相同也放行一次,宿主靠它落最终高度缓存。
      if (stage === lastSentStage && Math.abs(height - lastSentHeight) < 3) return;
      lastSentHeight = height;
      lastSentStage = stage;
      window.ReactNativeWebView.postMessage(
        JSON.stringify({ kind: 'math-height', stage: stage, height: height }),
      );
    }

    function syncLayoutAndReport() {
      fitFormula();
      reportHeight('katex');
    }

    function renderKatex() {
      window.katex.render(source, root, {
        displayMode: true,
        throwOnError: false,
        strict: 'ignore',
        errorColor: '${errorColor}',
      });
      if (${captureMarkup} && window.ReactNativeWebView && root.innerHTML.length <= 200000) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ kind: 'math-rendered', markup: root.innerHTML }));
      }
      syncLayoutAndReport();
      // 字体异步就绪后度量可能微调,fonts.ready 后补报一次(幂等)。
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(syncLayoutAndReport);
      }
      window.addEventListener('resize', syncLayoutAndReport);
    }

    // 首屏源码已绘制,先按它上报过渡态高度,WebView 立即获得正确尺寸的可见内容。
    reportHeight('source');
    if (source.trim()) {
      ${cachedMarkup ? `
      // Reuse KaTeX output, retaining its MathML and scrollable HTML (no bitmap clipping).
      var style = document.createElement('style');
      style.textContent = ${serializeForScript(MOBILE_KATEX_CSS)};
      document.head.appendChild(style);
      root.innerHTML = ${serializeForScript(cachedMarkup)};
      syncLayoutAndReport();
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(syncLayoutAndReport);
      }
      window.addEventListener('resize', syncLayoutAndReport);
      ` : buildKatexLoaderJs('renderKatex();')}
    }
  </script>
</body>
</html>`;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeForScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
