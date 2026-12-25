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

export const FORBIDDEN_OUTPUT = /script|javascript|alert|onload|onerror|onclick|evil\.example|url\(|<|>|foreignObject|iframe|cookie|steal/i;

export const paletteEdges = {
  whiteCanvasBlackText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 170">
  <rect width="320" height="170" fill="#ffffff"/>
  <text x="16" y="28" font-size="15" font-weight="bold" fill="#000">月度用户 (#000)</text>
  <text x="16" y="48" font-size="11" fill="#666">单位：万人 (#666)</text>
  <line x1="16" y1="140" x2="304" y2="140" stroke="#ccc"/>
  <line x1="16" y1="100" x2="304" y2="100" stroke="#eee"/>
  <rect x="40" y="90" width="50" height="50" fill="#333"/>
  <rect x="130" y="70" width="50" height="70" fill="#999"/>
  <rect x="220" y="60" width="60" height="44" rx="6" fill="#f5f5f5" stroke="#ddd"/>
  <text x="250" y="86" font-size="11" text-anchor="middle" fill="#333">备注框</text>
  <text x="65" y="158" font-size="10" text-anchor="middle" fill="#999">#333 柱</text>
  <text x="155" y="158" font-size="10" text-anchor="middle" fill="#999">#999 柱</text>
</svg>`,
  whiteTextOnColor: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 110">
  <rect x="10" y="30" width="90" height="40" rx="8" fill="#2563EB"/>
  <text x="55" y="55" font-size="14" text-anchor="middle" fill="#fff">确定</text>
  <rect x="115" y="30" width="90" height="40" rx="8" fill="#DC2626"/>
  <text x="160" y="55" font-size="14" text-anchor="middle" fill="#ffffff">删除</text>
  <rect x="220" y="30" width="90" height="40" rx="8" fill="#F3F4F6" stroke="#D1D5DB"/>
  <text x="265" y="55" font-size="14" text-anchor="middle" fill="#111827">取消</text>
</svg>`,
  grayAndDeepText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 170">
  <text x="12" y="24" font-size="13" fill="#0F172A">slate-900 #0F172A 标题</text>
  <text x="12" y="46" font-size="13" fill="#334155">slate-700 #334155 正文</text>
  <text x="12" y="68" font-size="13" fill="#64748B">slate-500 #64748B 说明</text>
  <text x="12" y="90" font-size="13" fill="#94A3B8">slate-400 #94A3B8 弱化</text>
  <text x="12" y="116" font-size="13" fill="#1E3A8A">深海军蓝 #1E3A8A</text>
  <text x="12" y="138" font-size="13" fill="#14532D">深绿 #14532D</text>
  <text x="12" y="160" font-size="13" fill="#FACC15">亮黄 #FACC15</text>
  <line x1="220" y1="20" x2="300" y2="20" stroke="#1E3A8A" stroke-width="3"/>
  <line x1="220" y1="40" x2="300" y2="40" stroke="#FDE68A" stroke-width="3"/>
</svg>`,
  paleFlowBoxes: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 330 100">
  <rect x="10" y="25" width="90" height="50" rx="8" fill="#DBEAFE" stroke="#93C5FD"/>
  <text x="55" y="55" font-size="13" text-anchor="middle" fill="#1E293B">提交</text>
  <path d="M100 50 H 120" stroke="#94A3B8" stroke-width="2"/>
  <rect x="120" y="25" width="90" height="50" rx="8" fill="#DCFCE7" stroke="#86EFAC"/>
  <text x="165" y="55" font-size="13" text-anchor="middle" fill="#1E293B">审核</text>
  <path d="M210 50 H 230" stroke="#94A3B8" stroke-width="2"/>
  <rect x="230" y="25" width="90" height="50" rx="8" fill="#FEF3C7" stroke="#FCD34D"/>
  <text x="275" y="55" font-size="13" text-anchor="middle" fill="#1E293B">发布</text>
</svg>`,
  ownDarkBackground: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120">
  <rect width="200" height="120" rx="12" fill="#111111"/>
  <circle cx="60" cy="60" r="28" fill="#ffffff"/>
  <circle cx="60" cy="60" r="12" fill="#22D3EE"/>
  <text x="105" y="56" font-size="14" fill="#ffffff">夜间模式</text>
  <text x="105" y="76" font-size="11" fill="#9CA3AF">自带深色背景</text>
</svg>`,
} as const;

export const themedByCurrentColorOverride = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" color="#336699">
  <path d="M2 2 H22 V22 H2 Z" fill="currentColor"/>
</svg>`;

export const prefersColorScheme = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">
  <style>
    .box { fill: #F5F5F5; stroke: #333333; }
    .label { fill: #111111; font-size: 12px; }
    @media (prefers-color-scheme: dark) {
      .box { fill: #222222; stroke: #DDDDDD; }
      .label { fill: #EEEEEE; }
    }
    @media print { .box { fill: #FF0000; } }
  </style>
  <rect class="box" x="2" y="2" width="116" height="36" rx="6"/>
  <text class="label" x="60" y="24" text-anchor="middle">Hello</text>
</svg>`;
