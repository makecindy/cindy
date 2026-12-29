import type { ThemeColors } from '@/theme';

export function recapDocument(script: string, input: object, colors: ThemeColors) {
  const seed = JSON.stringify(input).replaceAll('<', '\\u003c');
  return `<!doctype html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; media-src blob:; worker-src blob:">
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;color:${colors.textPrimary};background:${colors.surface};font:14px system-ui;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;overscroll-behavior:none}
main{display:flex;height:100dvh;flex-direction:column;gap:12px;max-width:760px;margin:auto;padding:0 16px 8px}
nav,footer,section,header{display:flex;align-items:center;justify-content:space-between;gap:8px}
button,select{min-height:40px;border:0;color:inherit;background:none;font:inherit;font-weight:600}
button:active{opacity:.55}button:disabled{opacity:.36}
select{max-width:68%;font-size:18px;opacity:1;padding:0}
article{min-height:0;flex:1;display:grid;place-items:center;container-type:size}
#canvas{display:block;touch-action:none;width:auto;height:auto;max-width:100cqw;max-height:100cqh;border-radius:18px}
#clock{font-size:12px;color:${colors.textSecondary};font-variant-numeric:tabular-nums;white-space:nowrap}
#chapter{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
#progress{display:block;width:100%;height:28px;accent-color:${colors.cta};margin:0;touch-action:none}
footer button,nav button,#done{border-radius:24px;background:${colors.surfaceChip};padding:0 14px}
#choose{max-width:42%;font-size:13px}
footer{gap:4px}
footer #previous,footer #next{font-size:26px;padding:0;min-width:36px;background:none}
#toggle{padding:0;width:44px;height:44px;background:${colors.cta};color:${colors.ctaText};font-weight:800}
label{display:flex;align-items:center;max-width:29%;font-size:12px}
#music{accent-color:${colors.cta};width:17px;height:17px;flex-shrink:0}
aside{position:fixed;inset:0;background:${colors.surface};overflow:auto;padding:12px}
#cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(135px,42%),1fr));gap:10px;margin-top:12px}
#cards button{border-radius:16px;text-align:left;padding:6px 6px 10px;overflow:hidden;background:${colors.surfaceChip};border:2px solid transparent}
#cards [aria-pressed=true]{border-color:${colors.cta}}
#cards canvas{display:block;width:100%;aspect-ratio:4/5;border-radius:10px;margin-bottom:6px}
@media(max-height:470px){main{gap:2px}nav,footer{height:38px}#toggle{width:36px;height:36px}#progress{height:18px}}
</style></head><body>
<main><nav><select id="year"></select><button id="aspect"></button></nav>
<article><canvas id="canvas"></canvas></article>
<div><section><span id="chapter"></span><span id="clock"></span></section>
<input id="progress" type="range" min="0" value="0" step="1"></div>
<footer><button id="choose"></button><button id="previous">‹</button><button id="toggle"></button><button id="next">›</button><label><input id="music" type="checkbox"><span id="musicLabel"></span></label></footer>
</main><aside id="sheet" hidden><header><b id="templates"></b><button id="done"></button></header><div id="cards"></div></aside>
<script>${script.replace(/<\/script/gi, '<\\/script')}</script>
<script>Promise.resolve().then(()=>window.loadRecap(${seed})).catch(()=>window.ReactNativeWebView.postMessage('{"type":"error"}'))</script>
</body></html>`;
}
