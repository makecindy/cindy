import illustration from '../../renderer/assets/splash/illustration.webp?inline';
import wordmark from '../../renderer/assets/splash/wordmark.png?inline';
import type { AwayGuardAppearance } from '../../shared/awayGuard';

export const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );

export const PRIVACY_SCREEN_BRIGHT_MS = 10_000;
export const PRIVACY_SCREEN_DRIFT_INTERVAL_MS = 90_000;
export const PRIVACY_SCREEN_DRIFT_POSITIONS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [6, -4],
  [-5, 5],
  [4, 6],
  [-6, -3],
  [3, -6],
  [-3, 3],
  [6, 2],
];

export function privacyScreenDriftCss(step: number): string {
  const count = PRIVACY_SCREEN_DRIFT_POSITIONS.length;
  const [x, y] = PRIVACY_SCREEN_DRIFT_POSITIONS[((step % count) + count) % count]!;
  return `.drift{--drift-x:${x}vw;--drift-y:${y}vh}`;
}

export function privacyScreenHtml(
  status: string,
  hint: string,
  appearance: AwayGuardAppearance = 'default',
  customImageDataUrl: string | null = null,
): string {
  if (appearance === 'black') {
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}
body{cursor:none}
</style></head><body></body></html>`;
  }
  if (appearance === 'custom' && customImageDataUrl) {
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}
body{cursor:none}
img{display:block;width:100%;height:100%;object-fit:cover;user-select:none;-webkit-user-drag:none}
</style></head><body><img src="${escapeHtml(customImageDataUrl)}" alt=""></body></html>`;
  }
  const brightS = PRIVACY_SCREEN_BRIGHT_MS / 1000;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000;color:#e5e5e5}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;cursor:none;display:grid;place-items:center;padding:40px}
.dim{animation:dim 1500ms ease-in-out ${brightS}s forwards}
.drift{transform:translate(var(--drift-x,0vw),var(--drift-y,0vh));transition:transform 2s ease-in-out}
main{width:min(1000px,80vw);display:flex;align-items:center;justify-content:center;gap:clamp(24px,4vw,72px)}
.hero{width:min(36vw,48vh,480px);height:auto;flex-shrink:0}
.copy{max-width:420px}
.wordmark{display:block;width:clamp(140px,15vw,200px);height:auto;margin-bottom:28px}
h1{font-size:clamp(20px,2vw,28px);font-weight:500;line-height:1.5;letter-spacing:-.02em;margin:0;text-wrap:balance}
p{font-size:14px;line-height:1.8;color:#a3a3a3;margin:16px 0 0;text-wrap:balance}
@keyframes dim{to{opacity:.3}}
@media(prefers-reduced-motion:reduce){.drift{transition:none}}
@media(max-aspect-ratio:1/1){main{flex-direction:column;gap:16px;text-align:center}.hero{width:min(60vw,40vh)}.wordmark{margin:0 auto 20px}.copy{max-width:80vw}h1{font-size:20px}}
</style></head><body><div class="dim"><div class="drift"><main>
<img class="hero" src="${illustration}" alt="">
<section class="copy"><img class="wordmark" src="${wordmark}" alt="Cindy">
<h1>${escapeHtml(status)}</h1><p>${escapeHtml(hint)}</p></section>
</main></div></div></body></html>`;
}
