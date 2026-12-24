import illustration from '../../renderer/assets/splash/illustration.webp?inline';
import wordmark from '../../renderer/assets/splash/wordmark.png?inline';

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

const COVER_URL = /^cindy-media:\/\/client-wallpaper\/[0-9a-f]{64}\.webp$/;

export function privacyScreenDriftCss(step: number, photo = false): string {
  const count = PRIVACY_SCREEN_DRIFT_POSITIONS.length;
  const [x, y] = PRIVACY_SCREEN_DRIFT_POSITIONS[((step % count) + count) % count]!;
  const scale = photo ? 0.25 : 1;
  return `.drift{--drift-x:${x * scale}vw;--drift-y:${y * scale}vh}`;
}

export function privacyScreenHtml(status: string, hint: string, background?: string): string {
  const cover = background && COVER_URL.test(background) ? background : '';
  const photo = Boolean(cover);
  const brightS = PRIVACY_SCREEN_BRIGHT_MS / 1000;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cindy-media:; style-src 'unsafe-inline'">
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
body.photo{display:block;padding:0}
body.photo .art{position:absolute;inset:-7vh -7vw;background-position:center;background-size:cover;animation:art 240s ease-in-out ${photo ? 'infinite' : 'none'}}
body.photo .scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.34),rgba(0,0,0,.1) 42%,rgba(0,0,0,.76))}
body.photo .dim{position:fixed;inset:0;overflow:hidden}
body.photo .drift{position:absolute;inset:0;display:flex;align-items:flex-end;padding:min(9vh,72px) min(9vw,96px)}
body.photo main{width:min(560px,72vw);flex-direction:column;align-items:flex-start;text-align:left}
body.photo .hero{display:none}
body.photo .wordmark{margin:0 0 22px}
body.photo .copy{max-width:none}
body.photo h1{text-shadow:0 1px 12px #0008}
body.photo p{color:#d4d4d4;text-shadow:0 1px 10px #0008}
@keyframes art{0%,100%{transform:scale(1.1) translate(0,0)}50%{transform:scale(1.12) translate(-1vw,1.2vh)}}
@media(prefers-reduced-motion:reduce){body.photo .art{animation:none}body.photo .drift{transition:none}}
</style></head><body${photo ? ' class="photo"' : ''}><div class="dim">${photo ? `<div class="art" style="background-image:url('${cover}')"></div><div class="scrim"></div>` : ''}<div class="drift"><main>
<img class="hero" src="${illustration}" alt="">
<section class="copy"><img class="wordmark" src="${wordmark}" alt="Cindy">
<h1>${escapeHtml(status)}</h1><p>${escapeHtml(hint)}</p></section>
</main></div></div></body></html>`;
}
