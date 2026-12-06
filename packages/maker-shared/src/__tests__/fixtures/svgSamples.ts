/** SVG replies as models write them, plus limits and hostile input, for the ```svg fence. */

export const flowchartWithArrows = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 160" width="520" height="160">
  <title>Order flow</title>
  <defs>
    <marker id="arrow" markerWidth="10" markerHeight="7" refX="10" refY="3.5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#333"/>
    </marker>
  </defs>
  <rect x="10" y="50" width="120" height="60" rx="8" fill="#E3F2FD" stroke="#1976D2" stroke-width="2"/>
  <text x="70" y="85" text-anchor="middle" font-size="14" fill="#333">Start</text>
  <rect x="200" y="50" width="120" height="60" rx="8" fill="#E8F5E9" stroke="#388E3C" stroke-width="2"/>
  <text x="260" y="85" text-anchor="middle" font-size="14" fill="#333">Process</text>
  <rect x="390" y="50" width="120" height="60" rx="8" fill="#FFF3E0" stroke="#F57C00" stroke-width="2"/>
  <text x="450" y="85" text-anchor="middle" font-size="14" fill="#333">Done</text>
  <line x1="130" y1="80" x2="196" y2="80" stroke="#333" stroke-width="2" marker-end="url(#arrow)"/>
  <path d="M320
           80 L386 80" stroke="#333" stroke-width="2" fill="none" marker-end="url(#arrow)"/>
</svg>`;

export const architectureWithUseAndStyle = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 220">
  <style>
    .node { fill: #ffffff; stroke: #555; stroke-width: 1.5px; }
    .label { font-size: 12px; font-weight: bold; text-anchor: middle; fill: #222; }
    .link { stroke: #999; stroke-dasharray: 4 2; fill: none; }
    svg > g .nested { fill: red; }
  </style>
  <defs>
    <symbol id="server" viewBox="0 0 40 30">
      <rect class="node" x="0" y="0" width="40" height="30" rx="4"/>
      <line x1="6" y1="10" x2="34" y2="10" stroke="#555"/>
    </symbol>
    <g id="db"><ellipse cx="0" cy="0" rx="20" ry="6" fill="#ddd" stroke="#555"/></g>
  </defs>
  <g transform="translate(20 20)">
    <use href="#server" x="0" y="0" width="80" height="60"/>
    <use xlink:href="#server" x="140" y="0" width="80" height="60"/>
    <use href="#db" x="300" y="120"/>
    <text class="label" x="40" y="80">Web</text>
    <text class="label" x="180" y="80">API</text>
    <path class="link" d="M80,30 L140,30"/>
    <polyline class="link" points="220,30 300,30 300,114"/>
  </g>
</svg>`;

export const donutChart = `<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
  <circle cx="100" cy="100" r="70" fill="none" stroke="#4CAF50" stroke-width="30" stroke-dasharray="220 440" transform="rotate(-90 100 100)"/>
  <circle cx="100" cy="100" r="70" fill="none" stroke="#FF9800" stroke-width="30" stroke-dasharray="120 440" stroke-dashoffset="-220" transform="rotate(-90 100 100)"/>
  <circle cx="100" cy="100" r="70" fill="none" stroke="#F44336" stroke-width="30" stroke-dasharray="100 440" stroke-dashoffset="-340" transform="rotate(-90 100 100)"/>
  <text x="100" y="100" text-anchor="middle" dominant-baseline="middle" font-size="20" font-weight="600">68%</text>
</svg>`;

export const barChart = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200">
  <line x1="40" y1="170" x2="290" y2="170" stroke="#ccc"/>
  <rect x="60" y="70" width="40" height="100" fill="#2196F3"/>
  <rect x="130" y="40" width="40" height="130" fill="#2196F3"/>
  <rect x="200" y="100" width="40" height="70" fill="#2196F3"/>
  <text x="80" y="188" text-anchor="middle" font-size="11" fill="#666">Q1</text>
  <text x="150" y="188" text-anchor="middle" font-size="11" fill="#666">Q2</text>
  <text x="220" y="188" text-anchor="middle" font-size="11" fill="#666">Q3</text>
</svg>`;

export const monochromeIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
  <polyline points="9 22 9 12 15 12 15 22"/>
</svg>`;

export const gradientIllustration = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#87CEEB"/>
      <stop offset="100%" stop-color="#ffffff"/>
    </linearGradient>
    <radialGradient id="sun"><stop offset="0" style="stop-color:#FFD54F"/><stop offset="1" stop-color="#FF8F00"/></radialGradient>
    <filter id="shadow"><feDropShadow dx="2" dy="2" stdDeviation="3"/></filter>
  </defs>
  <rect width="300" height="200" fill="url(#sky)"/>
  <circle cx="230" cy="60" r="30" fill="url(#sun)" filter="url(#shadow)"/>
  <path d="M0 160 Q 75 110 150 160 T 300 160 V200 H0 Z" fill="#66BB6A"/>
</svg>`;

export const multiColorChart = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 120">
  <polyline points="10,100 60,60 110,80 160,30 210,50" fill="none" stroke="#3F51B5" stroke-width="2"/>
  <polyline points="10,90 60,95 110,50 160,70 210,20" fill="none" stroke="#9C27B0" stroke-width="2"/>
  <polyline points="10,70 60,40 110,90 160,60 210,80" fill="none" stroke="#009688" stroke-width="2"/>
  <text x="10" y="15" font-size="10"><tspan fill="#3F51B5">North</tspan> <tspan fill="#9C27B0">South</tspan></text>
  <text x="200" y="110" font-size="10" text-anchor="end">
    <tspan x="200" dy="0">Line one</tspan>
    <tspan x="200" dy="12">Line two</tspan>
  </text>
</svg>`;

export const noViewBox = `<svg xmlns="http://www.w3.org/2000/svg">
  <rect x="20" y="30" width="100" height="40" fill="#333"/>
  <circle cx="200" cy="80" r="20" stroke="#000" fill="none"/>
</svg>`;

export const noSize = `<svg xmlns="http://www.w3.org/2000/svg"><g transform="translate(5 5)"><rect width="10" height="10"/></g></svg>`;

export const notSvg = `this is not an svg at all, just <b>text</b>`;

export const emptySvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>Nothing</title></svg>`;

export function tooManyShapes(count = 2049): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${'<circle cx="1" cy="1" r="1"/>'.repeat(count)}</svg>`;
}

export function tooLarge(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><desc>${'x'.repeat(130 * 1024)}</desc><rect width="1" height="1"/></svg>`;
}

export function deepNesting(levels = 40): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${'<g>'.repeat(levels)}<rect width="1" height="1"/>${'</g>'.repeat(levels)}</svg>`;
}

/** Each level uses the previous one 5 times: 1 + 5 + 25 + 125 + 625 expansions. */
export const useExplosion = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
  <defs>
    <g id="a0"><rect width="1" height="1"/></g>
    <g id="a1"><use href="#a0"/><use href="#a0"/><use href="#a0"/><use href="#a0"/><use href="#a0"/></g>
    <g id="a2"><use href="#a1"/><use href="#a1"/><use href="#a1"/><use href="#a1"/><use href="#a1"/></g>
    <g id="a3"><use href="#a2"/><use href="#a2"/><use href="#a2"/><use href="#a2"/><use href="#a2"/></g>
    <g id="a4"><use href="#a3"/><use href="#a3"/><use href="#a3"/><use href="#a3"/><use href="#a3"/></g>
  </defs>
  <use href="#a4"/>
</svg>`;

export const malicious = {
  script: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(document.cookie)</script><rect width="5" height="5" fill="#000"/></svg>`,
  onload: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><rect width="5" height="5" onclick="alert(2)" onmouseover="steal()"/></svg>`,
  javascriptLink: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="javascript:alert(1)"><rect width="5" height="5"/></a><a xlink:href="javascript:alert(2)"><circle cx="5" cy="5" r="2"/></a></svg>`,
  foreignObject: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><iframe src="https://evil.example/x"></iframe><img src="x" onerror="alert(1)"/></div></foreignObject><rect width="5" height="5"/></svg>`,
  externalImage: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image href="https://evil.example/track.png" width="10" height="10"/><use href="https://evil.example/sprite.svg#icon"/><rect width="5" height="5"/></svg>`,
  styleUrl: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@import url(https://evil.example/a.css); .x { fill: url(https://evil.example/p.svg#g); stroke: #f00 }</style><rect class="x" width="5" height="5" style="fill: url('https://evil.example/q#r'); background: url(javascript:alert(1))"/></svg>`,
  useCycle: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g id="loop"><rect width="2" height="2"/><use href="#loop"/></g><use id="u1" href="#u2"/><use id="u2" href="#u1"/></svg>`,
  deepNesting: deepNesting(200),
  breakout: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/><img src="x" onerror="alert(1)"></svg>`,
} as const;

/** Strings no conversion output may contain, whatever the input. */
export const FORBIDDEN_OUTPUT = /script|javascript|alert|onload|onerror|onclick|evil\.example|url\(|<|>|foreignObject|iframe|cookie|steal/i;
