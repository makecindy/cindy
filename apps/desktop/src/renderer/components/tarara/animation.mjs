export const actions = ['peek', 'chin', 'pat', 'scarf', 'bump', 'snow', 'friends', 'nap'];
class TararaArt {
  constructor(node) {
    this.shadowRoot = node.attachShadow({ mode: 'open' });
  }
  connectedCallback() {
    this.shadowRoot.innerHTML = `
<style>
:host{position:absolute;display:block;width:86px;left:18.5px;top:14.66px;pointer-events:none}
svg{display:block;width:100%;overflow:visible}
.breath{transform-origin:83px 128px;animation:none}
.tail{transform-origin:116px 30px;animation:swing 3s ease-in-out infinite alternate}
.eyes{transform-origin:80px 96px;animation:blink 5s infinite}
.look{transform:translate(var(--dx,0px),var(--dy,0px));transition:transform .2s}
.shut,.wink,.joy,.heart,.dots,.zzz{opacity:0}
.dots circle{animation:pulse .8s infinite alternate}
.zzz{animation:rise 2.6s infinite alternate}
.heart{animation:rise 1.1s infinite alternate}
@keyframes swing{to{transform:rotate(-9deg)}}
@keyframes blink{0%,38%,42%,90%,94%,100%{transform:scaleY(1)}40%,92%{transform:scaleY(.03)}}
@keyframes rise{to{transform:translate(5px,-9px)}}
@keyframes pulse{to{opacity:.12}}
.temper{opacity:0}

.glee,.grump,.snooze{opacity:0}
@keyframes drift{50%{transform:translateY(1.8px) rotate(-1deg)}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>
<svg viewBox="0 0 200 160" aria-hidden="true" stroke="#404f4e" stroke-linecap="round" stroke-linejoin="round" stroke-width="5" fill="#e8b54b">
<defs>
<g id="fist">
<path  d="M-13 0C-14-8-8-13 0-13C6-13 10-10 11-6Q17-5 14 2C12 10 6 13 0 13Q-12 13-13 0Z"/>
<path fill="#143c96" opacity=".16" stroke="none" d="M-9 4Q1 10 11 1Q8 11 0 10Q-6 10-9 4"/>
</g>
</defs>
<clipPath id="sleeveClip"><rect x="-120" y="-150" width="500" height="288"/></clipPath><g id="actor"><g id="upper" clip-path="url(#ledge)"><g class="back"><g class="tail"><path d="M115 44Q151 36 152 90Q171 93 166 113Q181 135 157 143Q141 150 125 126Z"/><path d="M152 94Q140 99 143 112" stroke="#b77d36" stroke-width="3" fill="none"/></g>
</g>
<clipPath id="edge"><rect x="-80" y="-120" width="400" height="257"/></clipPath>
<g clip-path="url(#edge)">
<g class="coat">
<path fill="#ec4543" d="M97 121Q125 108 140 124L154 143L141 154L104 147Z"/>
<path class="shirt" fill="#d73140"/>
<path fill="#b22034" stroke="none" d="M55 125L110 129L94 141L75 149L58 139Z"/>
<path d="M81 143L81 181" stroke="#ac2733" stroke-width="3"/>
<g fill="#ffd66d" stroke="none"><circle cx="85" cy="149" r="3.5"/><circle cx="85" cy="163" r="3.5"/></g>
</g></g>
<g id="collar"><path d="M47 118 C45 99 117 97 117 118 L113 130 Q78 140 48 130Z" fill="#b92334"/></g><g class="head"><g class="breath">
<path fill="#7895c9" d="M82 37C109-7 151 0 143 32C175 24 185 64 150 69Z"/>
<path fill="#fae6d2" d="M26 81C17 112 33 133 78 133C122 133 149 119 141 79L95 44L50 53Z"/>
<g stroke="none" fill="#f6c1a5"><ellipse cx="44" cy="106" rx="11" ry="6"/><ellipse cx="110" cy="106" rx="11" ry="6"/></g>
<g class="eyes"><g class="look" stroke="#5682ac" stroke-width="8"><path d="M58 87l-2 18M99 87l-2 18"/></g></g>
<path class="shut" d="M44 97q11 18 23 0m19 0q11 18 23 0" stroke="#5283b3" stroke-width="5.5" fill="none"/>
<path class="glee" d="M44 101Q45 77 55 81Q65 81 65 100M86 99Q88 79 98 80Q109 80 110 99" fill="none" stroke="#587a9a" stroke-width="5.6"/>
<path class="mouth" d="M74 109L82 111L75 116Z" fill="#fff9e6" stroke="#bc8038" stroke-width="3"/>
<path class="joy" d="M65 110L87 107Q92 124 78 126Q68 126 65 110Z" fill="#efaa82" stroke="#ad7144" stroke-width="3"/>
<path class="snooze" d="M72 116Q77 109 84 113Q85 120 75 120Z" fill="#fff9ef" stroke="#d69782" stroke-width="3"/>
<path class="grump" d="M45 79Q55 80 64 84 M91 84Q101 80 108 79 M71 115Q78 108 85 115" stroke="#965143" stroke-width="3.6" fill="none"/>
<path fill="#449d91" d="M116 75L143 78Q145 131 116 124Q107 117 116 75Z" stroke="none"/>
<path stroke="none" d="M20 90Q6 60 26 48C8 29 19 5 32 8Q40 10 39 31Q91 4 134 42Q172 74 141 113L116 80Q104 75 96 59Q84 70 77 86Q64 88 59 65L37 87Q33 111 43 122Q36 133 23 119Q13 109 20 90"/>
<path fill="#fad45c" stroke="none" d="M23 45C9 20 26 1 34 13L39 32Q71 12 113 31L84 49Q56 35 23 45"/>
<path d="M43 122Q36 133 23 119Q13 109 20 90Q6 60 26 48C8 29 19 5 32 8Q40 10 39 31Q58 19 86 21M134 42Q161 63 146 102Q142 127 118 126" fill="none"/>
<path d="M59 64Q64 87 77 86Q84 71 96 58Q101 75 111 80M58 51Q62 29 74 33" fill="none" stroke="#ad753a" stroke-width="4"/>
<path d="M24 71Q23 65 28 67L42 77Q45 79 41 82L27 94Q22 97 23 90Z" fill="#45998d" stroke="none"/>
<path d="M111 78L126 65Q130 62 132 68L139 91Z" fill="#e3ddab" stroke="none"/>
</g></g>
<g class="wrap" id="frontScarf">
<path d="M89 125L96 150L110 145L106 122" fill="#d8343c" stroke="#973536" stroke-width="3"/>
<path id="fold" fill="#fc5049" stroke-width="4"/>
<path d="M52 125Q73 132 100 122Q75 138 58 131Z" fill="#cc3038" stroke="none"/>
</g>
</g><g class="sleeveL" clip-path="url(#sleeveClip)"></g><g class="sleeveR" clip-path="url(#sleeveClip)"></g>
<g class="left" fill="#fffef8"><use href="#fist" transform="translate(46 141)"/></g>
<g class="hand" fill="#4984e6"><use href="#fist" transform="translate(118 141) scale(-1 1)"/></g>
</g><defs>
<g id="love" fill="#fa6881" stroke="#fffaf3" stroke-width="2.5"><path d="M0 10C-29-8-10-22 0-10C10-22 29-8 0 10Z"/></g>
<clipPath id="ledge"><rect x="-120" y="-150" width="500" height="288"/></clipPath>
</defs>
<path id="reach" stroke="#222331" stroke-width="10" fill="none"/><g id="kit" fill="#222331" stroke="#222331" stroke-width="3">
<path id="curl" d="M14-17C54-12 39 17 23 8" fill="none" stroke-width="9"/>
<path d="M-18-2Q-21-35 7-26Q22-24 24-2Z"/>
<g id="catHead">
<path d="M-20-36L-19-59L-9-47Q0-50 10-47L19-59L20-33Q20-19 0-19Q-20-19-20-36"/>
<g id="catEyes" stroke="none" fill="#fff"><circle cx="-9" cy="-34" r="5"/><circle cx="9" cy="-34" r="5"/><g id="cp" fill="#171727"><ellipse cx="-9" cy="-34" rx="2.5" ry="4"/><ellipse cx="9" cy="-34" rx="2.5" ry="4"/></g></g>
<path d="M-13-21Q0-15 13-21" fill="none" stroke="#ee4450"/><circle cy="-18" r="3" stroke="none" fill="#ffe2a1"/>
</g><rect x="-17" y="-10" rx="4" width="8" height="13"/><rect id="paw" x="4" y="-10" rx="4" width="8" height="13"/>
</g>
<g id="lamb" stroke="#484860" stroke-width="3.3">
<g fill="#616079"><ellipse cx="-15" cy="-2" rx="6" ry="5"/><ellipse cx="14" cy="-2" rx="6" ry="5"/></g>
<g id="wool">
<path fill="#fff9ee" d="M-26-21Q-35-35-20-38Q-16-50-3-45Q10-51 16-40Q30-41 27-26Q34-15 25-8Q26 3 13 0Q3 6-5 1Q-18 6-22-6Q-34-8-26-21Z"/>
<path fill="#585774" d="M-15-25Q-33-26-28-37Q-20-38-13-31ZM6-31Q18-42 23-34Q22-26 10-24Z"/>
<path fill="#55546d" stroke="none" d="M-22-18Q-21-32-7-30Q9-33 13-20C19 1-24 2-22-18"/>
<path fill="#fff9ee" stroke="none" d="M-17-33Q-15-24-7-29Q1-23 7-30L6-37Z"/>
<path id="sheepEyes" stroke="#fffaf2" stroke-width="4" d="M-12-20v8m14-8v8"/>
<path fill="#ffcf49" stroke="#a86b32" d="M-10-44Q-19-62-11-58L-5-54Q0-68 6-54Q19-63 14-51L10-44Q0-40-10-44Z"/>
</g></g>
<g id="yarn" stroke="#a93843" stroke-width="2.5"><circle r="12" fill="#fa6259"/><path d="M-9-5Q0 0 9-5M-10 0Q0 6 10 0M-7 8Q-2-2-6-9" fill="none"/></g>
<g id="cursor" fill="#fffaf3" stroke="#475250" stroke-width="3"><path d="M0 0L-10-9Q-14-15-8-16L-2-12V-30Q2-36 6-30V-20Q10-23 14-18Q20-20 22-15Q29-15 27-6Q26 7 19 9V14H4V7Z"/></g>
<g id="floating"><use href="#love"/><use href="#love" transform="translate(22 -20) scale(.57)"/></g>
<g id="puff" fill="none" stroke="#c44d46" stroke-width="4"><path d="M1-9Q1-2 8-2M1 9Q1 2 8 2M-1-9Q-1-2-8-2M-1 9Q-1 2-8 2"/></g>
<g id="snowfall" stroke="#fff" stroke-width="3" fill="#fff"></g>
<path class="temper" stroke="#ed615d" stroke-width="4" fill="none" d="M0 17q0 7-7 7m16-7q0 7 7 7M-7 32q7 0 7 7m9 0q0-7 7-7"/>
<g class="ball" visibility="hidden" stroke="#5891c5" stroke-width="2">
<circle r="14" fill="white"/><path d="M-12 1Q1 15 12-2Q10 10 1 12Q-9 12-12 1" stroke="none" fill="#b9e6ff"/><path d="M-8-5l3-3m11 6h1" stroke="#d3edff"/>
</g>
<g class="flakes" fill="white" stroke="#78b5e6" stroke-width="1" opacity="0"></g>
<path class="heart" d="M-14 24C-39 8 -23 -5 -14 6C-2 -6 12 9 -14 24" fill="#ff708b" stroke="#fff" stroke-width="2"/>
<g class="dots" fill="#4677b8" stroke="white" stroke-width="1.5"><circle cx="157" cy="12" r="4"/><circle cx="169" cy="12" r="4" style="animation-delay:-.3s"/><circle cx="181" cy="12" r="4" style="animation-delay:-.6s"/></g>
<path class="zzz" stroke="#4565aa" fill="none" d="M-16 27h10L-16 38h10M-6 8h13L-6 22h13"/>
</svg>`;
    const q = (s) => this.shadowRoot.querySelector(s);
    const svg = (tag, parent, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const k in attrs) el.setAttribute(k, attrs[k]);
      parent.append(el);
      return el;
    };
    this.head = q('.head');
    this.coat = q('.coat');
    this.shirt = q('.shirt');
    this.wrap = q('.wrap');
    this.back = q('.back');
    this.snow = q('.ball');
    this.flakes = q('.flakes');
    this.flakes.replaceChildren();
    this.bits = Array.from({ length: 16 }, (_, i) => svg('circle', this.flakes, { r: 1.5 + (i % 4) }));
    this.arms = [-1, 1].map((s) => {
      const g = q(s < 0 ? '.left' : '.hand'),
        layer = q(s < 0 ? '.sleeveL' : '.sleeveR');
      layer.replaceChildren();
      const lines = ['#404f4e', '#d73140', '#fa6151'].map((stroke, i) =>
        svg('path', layer, { stroke, 'stroke-width': [26, 16, 16][i], fill: 'none' }),
      );
      return { g, lines, s };
    });
  }
  draw(m, t, prev) {
    const ease = () => 0,
      angry = false,
      rub = false;
    let p = this.action;
    this.pose = p;
    const [dx, dy, angle] = p;

    const cheer = m === 'happy' || m === 'done';
    const pop = cheer ? ease(90, 490) - ease(930, 1480) : 0;
    const wind = angry ? ease(350, 980) - ease(1080, 1550) : 0;
    const reach = angry ? ease(1000, 1310) - ease(1390, 2010) : 0;
    const rubLift = rub ? ease(180, 770) - ease(2170, 2840) : 0;
    const h = (this.lift || 0) + 34 * pop + 13 * wind + 6 * reach + 3 * rubLift;
    const tx = dx;
    const body = 'translate(' + tx + ' ' + -h + ')';
    const head = 'translate(' + (dx + wind * 3 - reach * 3) + ' ' + (-8 - h) + ') rotate(' + angle + ' 82 128)';
    this.head.setAttribute('transform', head);
    this.back.setAttribute('transform', head);
    this.coat.setAttribute('transform', body);
    this.wrap.setAttribute('transform', body);
    this.shadowRoot.querySelector('#collar').setAttribute('transform', body);
    const sleeves = [];
    for (const { s, g, lines } of this.arms) {
      const up = cheer ? ease(120, 565) - ease(840, 1360) : 0;
      const raise = s < 0 && this.bump ? this.bump : this.raise;
      const throwOut = s > 0 ? reach : 0;
      const angleA = 0.72 - 0.72 * raise - (s < 0 ? 0.18 * this.bump : 0);
      const length = 17 + 13 * up + 10 * raise + 7 * throwOut;
      const ex = 82 + s * (24 + length * Math.cos(angleA)),
        ey = 129 + length * Math.sin(angleA);
      sleeves.push([ex, ey]);
      const X = ex + tx,
        Y = ey - h;
      let x = s < 0 ? p[3] : p[5],
        y = s < 0 ? p[4] : p[6];
      if (cheer) {
        const fore = ease(60, 460) - ease(940, 1390);
        const a = 2.5 - 1.48 * fore + 0.08 * up * Math.cos(t / 107);
        const r = 14 + 17 * fore;
        x = X + s * r * Math.cos(a);
        y = Y - r * Math.sin(a);
        x += (82 + s * 36 - x) * (1 - fore);
        y += (141 - y) * (1 - fore);
      } else if (angry && s > 0) {
        y -= wind * 6;
      }
      const vx = x - X,
        vy = y - Y,
        span = Math.hypot(vx, vy);
      const inset = Math.min(0.8, 12 / Math.max(1, span));
      const d = 'M' + X + ' ' + Y + ' L' + x + ' ' + y;
      lines[0].setAttribute('d', 'M' + (X + vx * inset) + ' ' + (Y + vy * inset) + ' L' + x + ' ' + y);
      lines[1].setAttribute(
        'd',
        'M' +
          (X - s * 7) +
          ' ' +
          (Y - 1) +
          ' Q' +
          X +
          ' ' +
          Y +
          ' ' +
          (X + vx * 0.25) +
          ' ' +
          (Y + vy * 0.25) +
          ' L' +
          x +
          ' ' +
          y,
      );
      lines[2].setAttribute('d', 'M' + (X + vx * 0.63) + ' ' + (Y + vy * 0.63) + ' L' + x + ' ' + y);
      g.setAttribute(
        'transform',
        'translate(' + x + ' ' + y + ') rotate(' + s * up * 30 + ') translate(' + -(82 + s * 36) + ' -141)',
      );
      if (s > 0) {
        this.bx = x;
        this.by = y;
      }
    }
    const [[l, a], [r, b]] = sleeves;
    this.shirt.setAttribute(
      'd',
      'M46 185 Q54 154 51 141 L' +
        l +
        ' ' +
        (a + 10) +
        ' C' +
        (l - 14) +
        ' ' +
        (a + 10) +
        ' ' +
        (l - 14) +
        ' ' +
        (a - 10) +
        ' ' +
        l +
        ' ' +
        (a - 10) +
        ' L56 116 Q82 104 108 116 L' +
        r +
        ' ' +
        (b - 10) +
        ' C' +
        (r + 14) +
        ' ' +
        (b - 10) +
        ' ' +
        (r + 14) +
        ' ' +
        (b + 10) +
        ' ' +
        r +
        ' ' +
        (b + 10) +
        ' L113 141 Q110 156 118 185Z',
    );
    this.snow.setAttribute('visibility', 'hidden');
    this.flakes.setAttribute('opacity', 0);
  }
}

export function mountTarara(container) {
  const host = document.createElement('div');

  container.append(host);
  const g = new TararaArt(host);
  g.connectedCallback();
  let disposed = false;
  let hidden = document.hidden;
  const r = g.shadowRoot,
    q = (id) => r.querySelector('#' + id),
    T = (id, v) => q(id).setAttribute('transform', v),
    P = (id, x, y, a = 0, k = 1) => T(id, 'translate(' + x + ' ' + y + ') rotate(' + a + ') scale(' + k + ')'),
    V = (id, n) => (q(id).style.opacity = n);
  let seed = 32491;
  function randSnow() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  const flakes = [];
  for (const [cx, arrival, num, spread] of [
    [-7, -0.29, 5, 42],
    [140, -0.12, 3, 52],
    [15, 0.075, 7, 61],
    [94, 0.21, 2, 43],
    [148, 0.35, 7, 50],
    [29, 0.56, 3, 56],
    [93, 0.72, 4, 84],
  ]) {
    for (let j = 0; j < num; j++) {
      const f = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      const depth = randSnow();
      f.setAttribute('r', 1.2 + depth * 2.35);
      f.setAttribute('stroke', 'none');
      q('snowfall').append(f);
      flakes.push({
        f,
        x: cx + (randSnow() - 0.5) * spread,
        start: arrival + randSnow() * 0.19,
        speed: 144 + 115 * depth + randSnow() * 28,
        depth,
        phase: randSnow() * 6.28,
      });
    }
  }
  const kit = q('kit'),
    face = q('catHead');
  kit.replaceChildren();
  kit.innerHTML =
    '<path id="tail3" fill="none" stroke-width="8"/><path id="torso"/><path id="legL" stroke-width="10" fill="none"/><path id="legR" stroke-width="10" fill="none"/><ellipse id="padL" rx="4.2" ry="4.6"/><ellipse id="padR" rx="4.2" ry="4.6"/>';
  kit.append(face);
  face.insertAdjacentHTML(
    'beforeend',
    '<path id="contented" d="M-14-33q5-7 10 0M4-33q5-7 10 0" fill="none" stroke="white" stroke-width="2.4"/>',
  );
  face.insertAdjacentHTML(
    'beforeend',
    '<g id="cap" fill="white" stroke="#9cc7da" stroke-width="1.3"><path d="M-16-45Q-18-51-11-51Q-5-60 2-55Q12-58 14-50Q21-50 18-43Q13-40 10-44Q7-37 3-44Q-3-42-7-46Q-14-42-16-45Z"/><circle cx="15" cy="-36" r="2"/></g>',
  );
  r.querySelector('svg').insertAdjacentHTML(
    'beforeend',
    '<g id="ball6" stroke="none"><circle r="13" fill="#b4dcf2" stroke="#6086a2" stroke-width="2.4"/><path d="M-12 1A12 12 0 1 1 12-2Q1 13-12 1" fill="white"/><circle cx="5" cy="-3" r="2" fill="#d6efff"/></g><g id="spray6" fill="#fff" stroke="#a4ccdf" stroke-width="1">' +
      Array.from({ length: 25 }, (_, j) => '<circle id="dot' + j + '" r="' + (1.5 + (j % 4)) + '"/>').join('') +
      '</g>',
  );
  function kitty(i, t, A, E) {
    V('cap', 0);
    q('contented').setAttribute('d', 'M-14-33q5-7 10 0M4-33q5-7 10 0');
    if (i === 1 || i === 3) return;
    const sin = Math.sin,
      pi = Math.PI;
    let x = -41,
      y = 137,
      nx = 0,
      ny = -21,
      angle = 0,
      lx = -12,
      ly = -2,
      rx = 8,
      ry = -2,
      tail = 0,
      eye = 1.3,
      ey = 0,
      squint = 0,
      side = -1;
    if (i === 0) {
      let duck = A(0.17, 0.32, 0.4, 0.54),
        rise = A(0.43, 0.53, 0.63, 0.76),
        tilt = A(0.55, 0.65, 0.74, 0.88);
      ny += 12 * duck - 12 * rise;
      nx = 6 * duck + 4 * rise;
      angle = 12 * duck + 19 * tilt - 6 * rise;
      ey = 1.5 * duck;
      tail = 17 * rise - 6 * duck;
      side = 1;
    } else if (i === 2) {
      let up = A(0.49, 0.61, 0.75, 0.87),
        rub = sin((t - 0.61) * pi * 14) * up;
      nx = 5 * up + 3 * rub;
      ny -= 11 * up + 2 * rub;
      angle = 7 * up + 9 * rub;
      tail = 18 * up;
      ey = -1.4;
      eye = 1.6 - 1.5 * up;
      squint = A(0.56, 0.6, 0.77, 0.82);
    } else if (i === 4) {
      let k = A(0.16, 0.403, 0.49, 0.73),
        hit = A(0.4, 0.445, 0.47, 0.53);
      x = -36;
      nx = 7 * k;
      ny -= 5 * k;
      angle = -9 * k + 5 * hit;
      rx = 8 + 26 * k + 2 * hit;
      ry = -2 - 19 * k - 4 * sin(pi * k);
      tail = 13 * k;
      squint = A(0.42, 0.46, 0.56, 0.63);
    } else if (i === 5) {
      const hit = A(0.47, 0.54, 0.58, 0.655),
        shake = 0.76 * sin((t - 0.65) * pi * 23) * A(0.62, 0.67, 0.758, 0.81),
        look = A(0.775, 0.84, 0.91, 0.995);
      x = -47;
      nx = -4 * hit + 3 * shake + 3 * look;
      ny += 10 * hit - 3 * look;
      angle = -9 * hit + 18 * shake + 15 * look;
      tail = 19 * hit + 9 * Math.abs(shake);
      side = 1;
      squint = A(0.45, 0.48, 0.76, 0.8);
      ey = -1.9 * A(0.24, 0.39, 0.48, 0.5);
      eye = 1.6;
      V('cap', A(0.465, 0.48, 0.658, 0.707));
      q('contented').setAttribute('d', 'M-14-37l8 4-8 3M14-37l-8 4 8 3');
    } else {
      let wind = A(0.03, 0.105, 0.115, 0.18),
        tap = A(0.106, 0.186, 0.205, 0.35),
        wait = A(0.27, 0.55, 0.64, 0.89),
        catchIt = A(0.76, 0.917, 0.938, 1);
      nx = 6 * tap - 3 * wind + 5 * catchIt;
      ny += 5 * tap - 4 * wait + 4 * catchIt;
      angle = 14 * tap - 8 * wait - 7 * wind + 10 * catchIt;
      rx += 13 * tap + 8 * catchIt;
      ry += 6 * tap - 11 * wind + 7 * catchIt;
      eye = 1.9;
      ey = 1.2;
      tail = 16 * wind + 13 * wait + 6 * catchIt;
    }
    V('kit', 1);
    P('kit', -15, y, 0, 0.86);
    side = 1;
    const hip = side * 12,
      base = -10,
      ex = side * (33 + 3 * Math.sin(2 * pi * t)),
      end = -12 - tail;
    const set = (id, d) => q(id).setAttribute('d', d);
    set(
      'tail3',
      'M' + hip + ' ' + base + ' C' + side * 31 + ' -1 ' + side * 43 + ' ' + (-3 - tail) + ' ' + ex + ' ' + end,
    );
    set(
      'torso',
      'M-18 -1 Q-22 ' +
        (ny - 3 - Math.max(0, nx - 7)) +
        ' ' +
        nx +
        ' ' +
        (ny - 5) +
        ' Q' +
        (nx + 18) +
        ' ' +
        (ny - 5) +
        ' 20 -1Z',
    );
    for (const [id, s, px, py] of [
      ['L', -1, lx, ly],
      ['R', 1, rx, ry],
    ]) {
      const sx = nx * 0.65 + s * 7,
        sy = ny * 0.68;
      const elbowX = (sx + px) / 2 - 2,
        elbowY = (sy + py) / 2 + Math.min(6, Math.abs(px - sx) * 0.35);
      set('leg' + id, 'M' + sx + ' ' + sy + ' Q' + elbowX + ' ' + elbowY + ' ' + px + ' ' + py);
      P('pad' + id, px, py);
    }
    T('catHead', 'translate(' + nx + ' ' + (ny + 21) + ') rotate(' + angle + ' 0 -21)');
    P('cp', eye, ey);
    V('contented', +(squint > 0.5));
    V('catEyes', +(squint <= 0.5));
    T(
      'catEyes',
      'translate(0 -34) scale(1 ' +
        (1 - 0.96 * A(0.085, 0.105, 0.12, 0.14) * (i === 6 ? 0 : 1)) +
        ') translate(0 34)',
    );
  }

  q('actor').ownerSVGElement.insertAdjacentHTML(
    'beforeend',
    '<g id="sigh" stroke="#486796" fill="none" stroke-width="4"><path id="zz1" d="M-6-6H6L-6 6H6"/><path id="zz2" d="M-6-6H6L-6 6H6"/></g><g id="mouse" fill="#26334a" stroke="#fff" stroke-width="2.5"><path d="M0 0L1 26L8 19L14 30L19 27L13 16L23 15Z"/></g>',
  );
  const step = ([i, t]) => {
    V('sigh', 0);
    V('mouse', 0);

    const cs = Math.cos,
      sn = Math.sin,
      tau = 2 * Math.PI,
      loop = sn(t * tau),
      E = (a, b) => 0.5 - 0.5 * cs(Math.PI * Math.max(0, Math.min(1, (t - a) / (b - a)))),
      A = (a, b, c, d) => E(a, b) - E(c, d),
      v = A(0.07, 0.28, 0.72, 0.94),
      w = A(0.19, 0.38, 0.65, 0.82);
    let p = [0, 0, 0, 46, 141, 118, 141],
      dx = 0,
      dy = 0,
      closed = false,
      smile = false,
      blush = 0;
    g.lift = 0;
    g.raise = 0;
    V('ball6', 0);
    V('spray6', 0);
    for (let id of ['kit', 'lamb', 'cursor', 'floating', 'puff', 'yarn', 'snowfall']) V(id, 0);
    V('actor', 1);
    T('actor', 'translate(' + ([1, 3].includes(i) ? -13 : i >= 6 ? -5 : 2) + ' 0) scale(.915 1)');
    r.querySelector('.mouth').style.visibility = i === 3 && v > 0.74 ? 'hidden' : 'visible';
    T('upper', '');
    g.bump = 0;
    V('reach', 0);
    const lamb = (x, y, a = 0) => {
      V('lamb', 1);
      P('lamb', x - 8, y, 0, 1.06);
      T('wool', 'rotate(' + a + ' 0 -12)');
      T('sheepEyes', 'translate(0 -16) scale(1 ' + (1 - 0.94 * A(0.37, 0.39, 0.4, 0.42)) + ') translate(0 16)');
    };
    const heart = (x, y, b) => {
      V('floating', b);
      P('floating', x, y, loop * 5, 0.8);
    };
    if (i === 0) {
      p[2] = 4 * v;
      dx = 6 * (A(0.38, 0.48, 0.62, 0.72) - A(0.13, 0.22, 0.31, 0.45));
      q('upper').setAttribute('clip-path', 'url(#ledge)');
      p[1] = 45 * v;
      g.raise = 0;
      g.lift = 0;
    } else if (i === 1) {
      lamb(148, 137, (-10 + 3 * loop) * v);
      p = [3 * v, 0, 7 * v, 46 + 3 * v, 141 - 29 * v, 118 - 6 * v, 141 - 20 * v];
      g.raise = 0.5 * v;
      dx = 4 * v;
      closed = t > 0.48 && t < 0.6;
      heart(141, 57 - 13 * w, w);
    } else if (i === 2) {
      p = [-3 * v, 3 * v, (-6 + 3 * sn(3 * tau * t)) * v, 46, 141, 118, 141];
      V('cursor', A(0.02, 0.18, 0.8, 0.97));
      P('cursor', 103 + 57 * (1 - v) + 18 * sn(3 * tau * t) * v, 24 - 27 * (1 - v) + 4 * sn(6 * tau * t), -25);
      const move = E(0.34, 0.56),
        fade = A(0.015, 0.12, 0.79, 0.94);
      V('cursor', fade);
      P(
        'cursor',
        (95 + 12 * sn(31 * t)) * (1 - move) + (-17 + 4 * sn((t - 0.61) * 44)) * move,
        20 + 58 * move - 27 * sn(Math.PI * move) + 3 * sn(41 * t),
        -25,
      );
      closed = t > 0.12 && t < 0.44;
      dx = -5 * move * fade;
      blush = v;
      heart(14, 60 - 24 * w, A(0.63, 0.72, 0.79, 0.94));
    } else if (i === 3) {
      lamb(148, 137, -10 * v);
      p = [0, 1 * v, -2 * v, 46 + 5 * v, 141 - 26 * v, 118 - 6 * v, 141 - 26 * v];
      g.raise = 0.75 * v;
      V('snowfall', A(0.02, 0.18, 0.8, 0.98));
      for (const { f, x, start, speed, phase, depth } of flakes) {
        const y = -34 + (t - start) * speed,
          fx = x + 9 * sn(t * 7 + phase) + 12 * sn(t * 5 - 0.5);
        const fade = Math.max(0, Math.min(1, (y + 34) / 16, (146 - y) / 20, (fx + 42) / 16, (178 - fx) / 14));
        f.setAttribute(
          'opacity',
          fade * (0.52 + 0.48 * depth) * (fx > 32 && fx < 123 && y > 65 && y < 112 ? 0.24 : 1),
        );
        f.setAttribute('cx', fx);
        f.setAttribute('cy', y);
      }
      closed = t > 0.41 && t < 0.62;
      dx = 3 * loop;
    } else if (i === 4) {
      const tap = A(0.15, 0.395, 0.48, 0.74),
        boop = A(0.4, 0.44, 0.46, 0.55),
        k = A(0.12, 0.42, 0.5, 0.78);
      g.bump = tap;
      g.lift = 9 * tap;

      p = [-4 * tap, 0, -8 * tap, 46 - 18 * tap + 2 * boop, 141 - 26 * tap - 4 * sn(Math.PI * tap), 118, 141];
      smile = t > 0.41 && t < 0.72;
      dx = -4 * tap;
      dy = 3 * tap;
      heart(5, 68 - 21 * A(0.42, 0.7, 0.8, 0.93), A(0.4, 0.5, 0.64, 0.84));
    } else if (i === 5) {
      const mad = A(0.015, 0.09, 0.35, 0.47);
      blush = mad;
      V('puff', mad);
      P('puff', 155 + 1.5 * sn(44 * t), -4 + 2 * sn(39 * t), 12 * sn(30 * t), 1.02 + 0.1 * sn(40 * t));
      const prep = A(0.045, 0.21, 0.241, 0.33),
        reach = A(0.24, 0.345, 0.365, 0.55),
        lean = A(0.24, 0.34, 0.405, 0.56),
        oops = A(0.49, 0.56, 0.68, 0.77);
      g.bump = 0.58 * prep + 0.98 * reach;
      g.lift = 4 * prep + 9 * lean + 3 * oops;
      p = [
        4 * prep - 5 * lean,
        0,
        6 * prep - 9 * lean + 6 * oops,
        46 - 1 * prep - 25 * reach,
        141 - 35 * prep - 29 * reach,
        118,
        141 - 6 * oops,
      ];
      dx = -5;
      dy = -3 * A(0.29, 0.4, 0.43, 0.49);
      smile = t > 0.793 && t < 0.945;
      closed = t > 0.493 && t < 0.542;
      heart(5, 59 - 20 * E(0.79, 0.95), A(0.79, 0.85, 0.91, 0.99));
      const u = Math.min(1, Math.max(0, (t - 0.345) / 0.125)),
        size = E(0.04, 0.14);
      P(
        'ball6',
        (2 + 0.915 * p[3] - 9 * size) * (1 - u) - 15 * u,
        (p[4] - 17 * size) * (1 - u) + 83 * u - 35 * 4 * u * (1 - u),
        0,
        size,
      );
      V('ball6', +(t < 0.47));
      V('spray6', 1);
      for (let j = 0; j < 25; j++) {
        const late = j >= 15,
          z = Math.min(1, Math.max(0, (t - (late ? 0.665 : 0.465)) / (0.15 + 0.017 * (j % 5)))),
          theta = j * 2.4;
        let x = -12 + Math.cos(theta) * (6 + z * (9 + 3 * (j % 4))),
          y = 90 + Math.sin(theta) * 9 - (16 + (j % 6) * 6) * 4 * z * (1 - z) + z * 44;
        P('dot' + j, x, y, 0, 1 - 0.65 * z);
        V('dot' + j, z > 0 ? 1 - z * z : 0);
      }
    } else if (i === 7) {
      const arm = A(0.068, 0.156, 0.303, 0.39),
        rub = A(0.15, 0.18, 0.286, 0.315),
        sleep = A(0.346, 0.488, 0.738, 0.806);
      const bob = sn(5 * tau * t),
        beat = sn(18 * tau * (t - 0.15)),
        wake = A(0.748, 0.804, 0.81, 0.88);
      const nod = A(0.388, 0.43, 0.439, 0.477);
      g.bump = 0.89 * arm;
      g.lift = 1.5 * arm - (13 + 2 * bob) * sleep - 4 * nod + 6 * wake;
      p = [
        -2 * arm - 2 * sleep,
        0,
        -6 * arm - 8 * sleep + 3 * wake,
        46 + 6 * arm - 10 * sn(arm * Math.PI) + rub * beat * 4,
        141 - 44 * arm + 2.5 * rub * cs(18 * tau * (t - 0.15)),
        118,
        141,
      ];
      closed = (t > 0.133 && t < 0.326) || (t > 0.374 && t < 0.767) || (t > 0.84 && t < 0.862);
      dx = 4 * wake;
      dy = 3 * arm;
      blush = arm;
      lamb(148, 137, -7 * sleep);
      V('sigh', A(0.435, 0.5, 0.737, 0.76));
      for (let n = 0; n < 2; n++) {
        const z = ((t + 1 - 0.44) * 5 + n * 0.5) % 1;
        const id = 'zz' + (n + 1);
        P(id, 4 - 23 * z, 60 - 55 * z, -9 + 20 * z, 0.7 + 0.65 * z);
        V(id, Math.sin(z * Math.PI));
      }
      V('mouse', 0);
      P(
        'mouse',
        166 - 38 * E(0.717, 0.795) + 28 * E(0.86, 0.951),
        14 + 45 * E(0.72, 0.796) - 38 * E(0.87, 0.947),
        -9,
        0.91,
      );
    } else if (i === 8) {
      lamb(148, 137, 0);
    } else {
      const hop = A(0.47, 0.59, 0.61, 0.74),
        run = E(0.18, 0.63) - E(0.64, 0.92),
        swat = A(0.08, 0.17, 0.24, 0.36);
      lamb(148 - 1 * hop, 137 - 37 * hop, -13 * hop);
      V('yarn', 1);
      P('yarn', 5 + 144 * run, 146 - 8 * Math.abs(sn(run * 3 * Math.PI)), run * 870, 0.88);
      p[2] = (-8 + 16 * run) * v;
      dx = -4 + 8 * run;
      dy = 3;
      smile = t > 0.57 && t < 0.83;
      heart(142, 43, A(0.55, 0.65, 0.72, 0.89));
    }
    if (i !== 8) g.lift += 1.15 * (1 - cs(t * tau)) - p[1];
    const pull = i === 3 ? v : 0;
    q('fold').setAttribute(
      'd',
      'M46 ' +
        (116 - 10 * pull) +
        ' Q77 ' +
        (125 - 25 * pull) +
        ' 114 ' +
        (114 - 11 * pull) +
        ' Q120 119 113 130 Q92 132 72 142 Q57 139 45 129 Q41 120 46 ' +
        (116 - 10 * pull) +
        'Z',
    );
    kitty(i, t, A, E);
    g.action = p;
    g.draw('idle', t * 4000, null);
    const sty = (sel, op) => (r.querySelector(sel).style.opacity = op);
    sty('.eyes', closed || smile ? 0 : 1);
    sty('.shut', closed ? 1 : 0);
    sty('.mouth', smile || (false && t > 0.09 && t < 0.5) ? 0 : 1);
    sty('.glee', smile ? 1 : 0);
    sty('.joy', smile ? 1 : 0);
    sty('.grump', false && t > 0.09 && t < 0.5 ? 1 : 0);
    softLook(dx / 6, dy / 5);
    r.querySelector('[fill="#f6c1a5"]').setAttribute('opacity', 0.7 + blush * 0.3);
    for (const el of r.querySelectorAll('.tail,.eyes'))
      for (const anim of el.getAnimations()) {
        anim.pause();
        anim.currentTime = el.matches('.tail') ? 6000 * t : i === 5 || i === 7 ? 0 : 5000 * t;
      }
    const mouths = [
      'M68.8 109 Q71 116 77 110 Q83 116 85.2 109',
      'M70 109 Q76 117 84 109',
      'M70 112 Q79 114 83 108 M81 107.5 Q84 107 85 110',
      'M77 106.5 C83 106.5 83 116 77 116 C71 116 71 106.5 77 106.5Z',
      'M65 110L87 107Q92 124 78 126Q68 126 65 110Z',
      'M63 107 Q77 111 91 107 Q88 122 77 122 Q66 122 63 107Z',
    ];
    const a = [
      v > 0.09 ? 'E' : 'A',
      'A',
      t > 0.52 && t < 0.89 ? 'C' : 'A',
      'C',
      smile ? 'B' : 'A',
      t > 0.42 && t < 0.77 ? 'E' : smile ? 'D' : 'A',
      smile ? 'F' : 'A',
      t > 0.754 && t < 0.846 ? 'E' : t > 0.11 && t < 0.75 ? 'C' : 'A',
      'A',
    ][i];
    const mouth = r.querySelector('.mouth'),
      joy = 'BF'.includes(a);
    mouth.setAttribute('d', mouths['ACDEBF'.indexOf(a)]);
    mouth.setAttribute('fill', joy ? '#efaa82' : a === 'E' ? '#ffbca5' : 'none');
    mouth.setAttribute('stroke', joy ? '#ad7144' : '#9e5642');
    mouth.setAttribute('stroke-width', { A: 3.2, C: 3.3, D: 2.8, E: 2.6, B: 3, F: 3 }[a]);
    const madFace = i === 5 ? A(0.02, 0.075, 0.38, 0.465) : 0;
    sty('.joy', 0);
    sty('.mouth', madFace > 0.42 ? 0 : 1);
    sty('.grump', madFace > 0.42 ? 1 : 0);
    if (i === 5 && madFace > 0.42)
      r.querySelector('.look').style.transform = 'translate(-1px,3px) scaleY(.84) translateY(17px)';
    const cheeks = r.querySelector('[fill="#f6c1a5"]');
    for (const blush of cheeks.children) {
      blush.setAttribute('ry', 6 + madFace * 3);
      blush.setAttribute('fill', madFace > 0.2 ? '#ff9986' : '#f6c1a5');
    }
    if (i === 7) {
      const nap = A(0.4, 0.49, 0.741, 0.786);
      T('catHead', 'translate(0 ' + 7 * nap + ') rotate(' + -6 * nap + ' 0 -21)');
      V('catEyes', +(nap < 0.6));
      V('contented', +(nap >= 0.6));
      q('contented').setAttribute('d', 'M-14-33q5 5 10 0M4-33q5 5 10 0');
      T('sheepEyes', 'translate(0 -16) scale(1 ' + (1 - 0.9 * nap) + ') translate(0 16)');
      if (t > 0.765) softLook(A(0.765, 0.81, 0.9, 1), -A(0.765, 0.81, 0.9, 1));
    }
    if (i === 8) {
      const a = t * tau;
      for (let n = 0; n < 3; n++) {
        angles[2 * n] = -Math.sin(a - [0.16, 0.08, 0.26][n]);
        angles[2 * n + 1] = -Math.cos(a - [0.16, 0.08, 0.26][n]);
      }
      pose();
      V('mouse', 1);
      P('mouse', 66 - 93 * sn(a), 50 - 67 * cs(a), -8, 0.84);
    }
  };
  let typing = false;
  let ready = false,
    active = -1,
    clock = 0,
    frame = 0,
    timer = 0,
    activity = 'idle',
    reduced = false,
    taps = [];
  let lastInput = 0;
  const busy = () => ['running', 'waiting'].includes(activity);
  let gazeFrame = 0,
    relax = 0,
    tx = 0,
    ty = 0,
    previous = 0;
  const angles = [0, 0, 0, 0, 0, 0];
  function haltGaze() {
    cancelAnimationFrame(gazeFrame);
    clearTimeout(relax);
    gazeFrame = previous = tx = ty = 0;
    angles.fill(0);
  }
  function softLook(x, y) {
    const k = Math.max(1, Math.hypot(x, y));
    r.querySelector('.look').style.cssText =
      'transition:none;transform:translate(' + (1.4 * x) / k + 'px,' + (0.8 * y) / k + 'px)';
  }
  function pose() {
    const [x, y, c, d, s, h] = angles;
    for (const el of [g.head, g.back])
      el.setAttribute('transform', 'translate(0 -8) rotate(' + 6.5 * x + ' 82 128)');
    softLook(x, y);
    T('catHead', 'rotate(' + 16 * c + ' 0 -21)');
    P('cp', 2.1 * c, 1.45 * d);
    T('wool', 'rotate(' + 12 * s + ' 0 -12)');
    P('sheepEyes', 3 * s, 2.4 * h);
  }
  function idlePose() {
    step([6, 0]);
    V('yarn', 0);
    pose();
  }
  function trackFrame(now) {
    gazeFrame = 0;
    if (active !== -1 || !ready || hidden || reduced) return;
    const dt = previous ? Math.min(64, now - previous) : 17;
    previous = now;
    let more = false;
    for (let j = 0; j < 6; j++) {
      const target = j % 2 ? ty : tx,
        delta = target - angles[j];
      angles[j] += delta * (1 - Math.exp(-dt / [160, 160, 66, 66, 172, 172][j]));
      if (Math.abs(delta) > 0.003) more = true;
      else angles[j] = target;
    }
    pose();
    if (more) gazeFrame = requestAnimationFrame(trackFrame);
    else previous = 0;
  }
  function home() {
    tx = ty = 0;
    if (!gazeFrame) gazeFrame = requestAnimationFrame(trackFrame);
  }
  function watch(e) {
    if (active !== -1 || reduced || !Number.isFinite(e.x) || !Number.isFinite(e.y)) return;
    tx = Math.tanh((e.x - 50) / 78);
    ty = Math.tanh((e.y - 52) / 58);
    clearTimeout(relax);
    relax = setTimeout(home, 1750);
    if (!gazeFrame) gazeFrame = requestAnimationFrame(trackFrame);
    scheduleIdle();
  }
  let mode = 'idle',
    resume = null,
    pending = 0,
    held = false;
  const status = () => (busy() ? 'busy' : typing ? 'typing' : 'idle');
  function scheduleIdle() {
    clearTimeout(timer);
    if (ready && !reduced && !hidden && active < 0 && !held && status() === 'idle')
      timer = setTimeout(() => play(7, 'sleep'), Math.max(0, lastInput + 60000 - performance.now()));
  }
  function stop() {
    haltGaze();
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    active = -1;
    mode = 'idle';
  }
  function normal() {
    const saved = resume;
    resume = null;
    stop();
    if (!ready || hidden) return;
    const state = status();
    if (state === 'idle') {
      idlePose();
      scheduleIdle();
      return;
    }
    if (saved && state === saved.mode) play(saved.id, state, saved.ms);
    else play(state === 'busy' ? 1 : 0, state);
  }
  function finish() {
    if (mode === 'busy' && busy() && !reduced) return play(active === 1 ? 6 : 1, 'busy');
    if (mode === 'typing' && typing && !busy() && !reduced) return play(active === 0 ? 4 : 0, 'typing');
    normal();
  }
  function manual(id) {
    if (id < 0) return;
    if ((mode === 'typing' || mode === 'busy') && status() === mode)
      resume = { mode, id: active, ms: performance.now() - clock };
    play(id, 'manual');
  }
  function play(id, kind, offset = 0) {
    if (!ready || hidden) return;
    stop();
    mode = kind;
    active = id;
    clock = performance.now() - offset;
    if (reduced) {
      step([id, [0.15, 0.55, 0.28, 0.47, 0.45, 0.58, 0.61, 0.6][id]]);
      if (kind === 'manual') timer = setTimeout(normal, 1500);
      return;
    }
    const duration = id === 7 ? 8000 : kind === 'typing' ? 2050 : 4000;
    let last = -100;
    function tick(now) {
      if (active !== id || mode !== kind) return;
      const ms = now - clock;
      if (ms >= duration && kind !== 'sleep') {
        finish();
        return;
      }
      if (ms - last >= (kind === 'sleep' && ms > 4000 ? 80 : 32)) {
        const t = kind === 'sleep' && ms >= 4000 ? 0.5 + (0.2 * ((ms - 4000) % 2400)) / 2400 : ms / duration;
        step([id, t]);
        last = ms;
      }
      frame = requestAnimationFrame(tick);
    }
    tick(performance.now());
  }
  function clearTaps() {
    clearTimeout(pending);
    taps = [];
  }
  function tap(double) {
    const now = performance.now();
    clearTimeout(pending);
    taps = taps.filter((v) => now - v <= 1500);
    taps.push(now);
    if (taps.length === 4) {
      clearTaps();
      manual(5);
      return;
    }
    if (double || (taps.length > 1 && now - taps[taps.length - 2] <= 320)) {
      if (active !== 4 || mode !== 'manual') manual(4);
    } else pending = setTimeout(() => manual(2), 330);
  }
  idlePose();
  function receive(e) {
    if (disposed) return;
    if (!e) return;
    if (e.kind === 'layout') {
      const pref = !!e.reducedMotion || matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!ready || reduced !== pref || activity !== e.activity) {
        ready = true;
        reduced = pref;
        activity = e.activity;
        lastInput = performance.now();
        normal();
      }
      return;
    }
    if (!ready) return;
    if (e.kind === 'activity') {
      const was = busy();
      activity = e.state;
      if (was !== busy()) {
        lastInput = performance.now();
        typing = false;
        resume = null;
        if (mode !== 'manual') normal();
      }
      return;
    }
    if (hidden) return;
    if (
      ['pointer', 'enter', 'down', 'tap', 'doubletap', 'menu', 'typing', 'drop', 'drag', 'dragstart'].includes(
        e.kind,
      )
    ) {
      lastInput = performance.now();
      if (mode === 'sleep') {
        if ((e.kind === 'pointer' || e.kind === 'enter') && lastInput - clock >= 3050) play(7, 'wake', 5920);
        else normal();
      }
    }
    switch (e.kind) {
      case 'pointer':
      case 'enter':
        watch(e);
        break;
      case 'down':
      case 'dragstart':
        held = true;
        clearTimeout(timer);
        if (e.kind === 'dragstart') clearTaps();
        break;
      case 'up':
        held = false;
        if (active < 0) scheduleIdle();
        break;
      case 'tap':
      case 'doubletap':
        held = false;
        tap(e.kind === 'doubletap');
        break;
      case 'menu':
        held = false;
        clearTaps();
        manual(actions.indexOf(e.id));
        break;
      case 'drop':
        held = false;
        clearTaps();
        manual(3);
        break;
      case 'leave':
      case 'cancel':
        held = false;
        clearTimeout(relax);
        if (e.kind === 'cancel') clearTaps();
        if (active < 0) {
          home();
          scheduleIdle();
        }
        break;
      case 'typing':
        typing = true;
        if (!busy() && mode !== 'typing' && mode !== 'manual') normal();
        break;
      case 'typingend':
        typing = false;
        if (mode === 'typing' && reduced) normal();
        else if (active < 0) scheduleIdle();
        break;
    }
  }
  function visibility(next) {
    if (next === hidden || disposed) return;
    hidden = next;
    host.style.display = hidden ? 'none' : '';
    clearTaps();
    held = typing = false;
    resume = null;
    if (hidden) stop();
    else if (ready) {
      lastInput = performance.now();
      normal();
    }
  }

  return {
    receive,
    visibility,
    dispose() {
      disposed = true;
      ready = false;
      clearTaps();
      stop();

      host.remove();
    },
  };
}
