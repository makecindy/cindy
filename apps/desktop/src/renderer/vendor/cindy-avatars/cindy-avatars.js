// Cindy 2.5D Layered Paper Puppet Avatar Engine (Zero-Dependency ES Module)
// Auto-generated from build_cindy_companions_studio.py — 26 pure-vector companions.

export const AVATAR_STATES = ['idle', 'thinking', 'coding', 'done', 'oops'];

export const STATE_META = {
  idle:     { label: '待机中', short: '待机', en: 'Idle',     dot: '#62e6fe' },
  thinking: { label: '思考中', short: '思考', en: 'Thinking', dot: '#fdde43' },
  coding:   { label: '干活中', short: '干活', en: 'Coding',   dot: '#72df7b' },
  done:     { label: '已完成', short: '完成', en: 'Done',     dot: '#fa6756' },
  oops:     { label: '报错啦', short: '报错', en: 'Oops',     dot: '#ff4343' },
};

// Harmonized breathing & action cadence multipliers across all 26 companions
export const TEMPO_SCALE = {
  idle: {
    cindy: 1.18, cat: 1.15, cactus: 0.92, dex: 1.00, tiko: 0.92, jett: 1.04, inko: 1.09, sonar: 1.14,
    fenn: 0.96, pingo: 0.90, hoot: 1.04, snap: 1.00, ticky: 0.72, bubu: 0.92, mochi: 0.92, clicky: 0.94, pipo: 0.94, chai: 1.04,
    leo: 1.02, roy: 1.06, vera: 1.04, miles: 1.00, lux: 0.96, tome: 0.94, mailo: 0.96, spinny: 1.00,
  },
  thinking: {
    cindy: 1.00, cat: 1.00, cactus: 0.95, dex: 0.95, tiko: 0.72, jett: 0.98, inko: 0.98, sonar: 1.05,
    fenn: 0.96, pingo: 0.94, hoot: 0.98, snap: 0.98, ticky: 0.85, bubu: 0.95, mochi: 0.95, clicky: 0.95, pipo: 0.95, chai: 1.00,
    leo: 0.98, roy: 0.98, vera: 0.98, miles: 0.96, lux: 0.96, tome: 0.96, mailo: 0.96, spinny: 0.96,
  },
  coding: {
    cindy: 0.95, cat: 0.95, cactus: 0.65, dex: 0.62, tiko: 0.55, jett: 0.72, inko: 0.78, sonar: 1.00,
    fenn: 0.75, pingo: 0.65, hoot: 0.78, snap: 0.95, ticky: 0.58, bubu: 0.68, mochi: 0.65, clicky: 0.66, pipo: 0.66, chai: 0.92,
    leo: 0.88, roy: 0.90, vera: 0.88, miles: 0.86, lux: 0.78, tome: 0.72, mailo: 0.78, spinny: 0.85,
  },
  done: {
    cindy: 0.90, cat: 0.90, cactus: 0.85, dex: 0.85, tiko: 0.82, jett: 0.88, inko: 0.90, sonar: 0.95,
    fenn: 0.88, pingo: 0.86, hoot: 0.88, snap: 0.90, ticky: 0.82, bubu: 0.88, mochi: 0.88, clicky: 0.86, pipo: 0.88, chai: 0.92,
    leo: 0.90, roy: 0.90, vera: 0.90, miles: 0.90, lux: 0.88, tome: 0.88, mailo: 0.88, spinny: 0.90,
  },
  oops: {
    cindy: 0.48, cat: 0.48, cactus: 0.48, dex: 0.48, tiko: 0.50, jett: 0.50, inko: 0.50, sonar: 0.52,
    fenn: 0.50, pingo: 0.50, hoot: 0.52, snap: 0.50, ticky: 0.46, bubu: 0.50, mochi: 0.50, clicky: 0.48, pipo: 0.50, chai: 0.52,
    leo: 0.50, roy: 0.50, vera: 0.50, miles: 0.52, lux: 0.50, tome: 0.50, mailo: 0.50, spinny: 0.50,
  },
};

const SONAR_ARC = '<path fill="none" stroke-linecap="round"/>';
const SONAR_TWO_ARCS = SONAR_ARC.repeat(2);
const SONAR_THREE_ARCS = SONAR_ARC.repeat(3);
const effectTemplates = new WeakMap();

function effectNodes(host, template) {
  if (effectTemplates.get(host) !== template) {
    host.innerHTML = template;
    effectTemplates.set(host, template);
  }
  return host.children;
}

function clearEffect(host) {
  if (!host.firstChild) return;
  host.replaceChildren();
  effectTemplates.delete(host);
}

const LUX_STAR_KEYS = [1, 2, 3, 4, 5].map(i => [`lux-bgs-${i}`, `lux-fgs-${i}`]);

const PARTNERS = [
  {
    id: 'cindy',
    no: '#00',
    clientAvatarIndex: 0,
    name: 'Cindy',
    sub: '珊瑚红底 · 蓝橙双边光短发 · 垂坠>耳环 · 奶油开衫',
    refUri: '',
    copy: {
      idle:     '微风轻拂短发，正安静看着你待命中',
      thinking: '微微侧头思索，> 耳环轻轻晃动…',
      coding:   '眼神专注锁定，全速推进方案中！',
      done:     '轻扬眉眼收官，这份成果漂亮极了 ✨',
      oops:     '哎呀微微一怔，马上帮你排查定位',
    },
    bubble: {
      idle:     '嗨～我是 Cindy，今天先推进哪一步？',
      thinking: '等我顺一下细节，马上给出最干净的解法…',
      coding:   '交给我吧，节奏稳稳的！',
      done:     '全部细节校准完成，快看看效果吧 ✨',
      oops:     '别急，一个小波动，这就把它修好！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="c3-bg-${uid}" x1="0.06" y1="0" x2="0.94" y2="1">
            <stop offset="0%" stop-color="#f73056"/>
            <stop offset="50%" stop-color="#ee244d"/>
            <stop offset="100%" stop-color="#e21944"/>
          </linearGradient>
          <radialGradient id="c3-bg-glow-${uid}" cx="15%" cy="20%" r="60%">
            <stop offset="0%" stop-color="#ff4e6e" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#ee244d" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="c3-skin-${uid}" x1="0.18" y1="0.08" x2="0.88" y2="0.95">
            <stop offset="0%" stop-color="#fff2ec"/>
            <stop offset="64%" stop-color="#fde4db"/>
            <stop offset="100%" stop-color="#f4cbc1"/>
          </linearGradient>
          <linearGradient id="c3-neck-${uid}" x1="0.22" y1="0" x2="0.82" y2="1">
            <stop offset="0%" stop-color="#f7ccc3"/>
            <stop offset="54%" stop-color="#fde5dc"/>
            <stop offset="100%" stop-color="#fff1ea"/>
          </linearGradient>
          <radialGradient id="c3-blush-${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#f49a96" stop-opacity="0.20"/>
            <stop offset="100%" stop-color="#f49a96" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="c3-hair-${uid}" x1="0.14" y1="0.04" x2="0.88" y2="0.96">
            <stop offset="0%" stop-color="#30364f"/>
            <stop offset="48%" stop-color="#252a3f"/>
            <stop offset="100%" stop-color="#1b1f31"/>
          </linearGradient>
          <linearGradient id="c3-hair-world-${uid}" gradientUnits="userSpaceOnUse" x1="22" y1="2" x2="124" y2="160">
            <stop offset="0%" stop-color="#30364f"/>
            <stop offset="48%" stop-color="#252a3f"/>
            <stop offset="100%" stop-color="#1b1f31"/>
          </linearGradient>
          <linearGradient id="c3-hair-cyan-${uid}" x1="0" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#55d8ff"/>
            <stop offset="48%" stop-color="#2cbaff"/>
            <stop offset="100%" stop-color="#158be6"/>
          </linearGradient>
          <linearGradient id="c3-hair-coral-${uid}" x1="0.22" y1="0" x2="0.82" y2="1">
            <stop offset="0%" stop-color="#ff8573"/>
            <stop offset="50%" stop-color="#ff625a"/>
            <stop offset="100%" stop-color="#eb444b"/>
          </linearGradient>
          <!-- Exact 1:1 2D warm chestnut -> amber -> glowing honey-gold iris -->
          <linearGradient id="c3-iris-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#421d12"/>
            <stop offset="30%" stop-color="#753418"/>
            <stop offset="56%" stop-color="#c46c1e"/>
            <stop offset="78%" stop-color="#f5b836"/>
            <stop offset="100%" stop-color="#ffe672"/>
          </linearGradient>
          <linearGradient id="c3-cardigan-${uid}" x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stop-color="#faf4ed"/>
            <stop offset="100%" stop-color="#ece0d4"/>
          </linearGradient>
          <clipPath id="c3-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <!-- Exact 1:1 gentle +16deg near eye & upward-flicked far eye sclera clips -->
          <clipPath id="c3-eyel-clip-${uid}">
            <path d="M 117.6 83.0 C 123.6 79.4, 135.4 80.2, 143.0 90.0 C 140.4 95.2, 131.6 97.2, 123.0 94.8 C 118.8 93.0, 117.4 88.2, 117.6 83.0 Z"/>
          </clipPath>
          <clipPath id="c3-eyer-clip-${uid}">
            <path d="M 159.2 105.0 C 160.2 99.8, 165.4 96.2, 170.6 97.6 C 172.0 98.4, 172.2 100.4, 171.2 103.2 C 170.0 105.8, 168.2 108.2, 166.2 110.2 C 164.8 111.6, 163.2 111.8, 161.4 110.6 C 159.8 109.4, 159.0 107.4, 159.2 105.0 Z"/>
          </clipPath>
        </defs>

        <g clip-path="url(#c3-clip-${uid})">
          <!-- Vivid Cindy Crimson-Rose Backdrop (1:1 Ref Match) -->
          <rect width="200" height="200" fill="url(#c3-bg-${uid})"/>
          <rect width="200" height="200" fill="url(#c3-bg-glow-${uid})"/>

          <g class="c3-root" transform="translate(0, 0)">
            <!-- LAYER 1: EXACT 1:1 WIND-SWEPT MATTE SLATE-NAVY BACK HAIR + CYAN LEFT & CORAL RIGHT RIMS -->
            <g class="c3-hair-back" transform="translate(108, 108) rotate(0) translate(-108, -108)">
              <!-- 3 signature floating cyan wind wisps on far-left -->
              <path d="M 14 57 C 13 42, 26 30, 48 23 C 58 20, 66 15, 74 7 C 63 21, 50 28, 34 34 C 21 39, 15 47, 14 57 Z"
                    fill="#3ac8ff"/>
              <path d="M 3 86 C 4 72, 16 62, 34 55 C 44 51, 52 46, 61 39 C 48 52, 36 59, 21 66 C 11 70, 6 77, 3 86 Z"
                    fill="#34c4ff"/>
              <path d="M 6 119 C 5 109, 11 99, 24 92 C 16 101, 11 109, 9 118 Z"
                    fill="#2bb8ff"/>

              <!-- Main voluminous left billowing dark slate-navy bob silhouette with graceful curved lower locks -->
              <path d="M 96 -2
                       C 72 4, 52 16, 36 36
                       C 24 49, 14 63, 9 77
                       C 16 72, 22 68, 28 65
                       C 15 74, 6 84, 2 93
                       C 10 96, 18 96, 26 94
                       C 12 103, 5 115, 11 129
                       C 14 122, 18 115, 25 110
                       C 17 122, 17 136, 28 146
                       C 29 140, 32 135, 37 131
                       C 33 142, 37 154, 50 160
                       C 49 154, 51 148, 55 144
                       C 55 154, 60 163, 71 168
                       C 77 162, 82 154, 87 144
                       L 124 104 L 120 6 C 110 2, 102 0, 96 -2 Z"
                    fill="url(#c3-hair-world-${uid})"/>

              <!-- Left electric sky-blue / cyan outer sweeping rim locks + inner diagonal cyan blade -->
              <path d="M 95 -2
                       C 74 3, 55 15, 38 35
                       C 27 48, 17 61, 11 74
                       C 23 65, 35 55, 45 46
                       L 38 59
                       C 50 48, 62 36, 74 26
                       L 67 34
                       C 78 23, 89 12, 102 1 Z"
                    fill="url(#c3-hair-cyan-${uid})"/>
              <!-- Iconic inner diagonal cyan blade cutting across upper-left dark hair -->
              <path d="M 103 31 C 89 43, 75 51, 59 56 C 72 48, 86 38, 103 31 Z"
                    fill="#34c2ff" opacity="0.96"/>
              <path d="M 2 93
                       C 16 87, 32 77, 48 67
                       L 40 80
                       C 50 76, 59 73, 68 71
                       C 52 82, 34 90, 17 94
                       C 10 95, 5 94, 2 93 Z"
                    fill="#34c2ff"/>
              <path d="M 11 129 C 5 114, 10 100, 29 88 C 36 84, 42 82, 47 80 C 33 90, 22 102, 17 115 C 14 121, 12 125, 11 129 Z"
                    fill="#26b0fc"/>
              <path d="M 28 146 C 18 136, 18 122, 31 108 C 27 120, 26 132, 33 142 C 31 144, 29 145, 28 146 Z"
                    fill="#22baff"/>
              <path d="M 50 160 C 38 153, 34 140, 44 125 C 42 138, 44 149, 53 156 C 52 158, 51 159, 50 160 Z"
                    fill="url(#c3-hair-cyan-${uid})"/>
              <path d="M 71 168 C 61 162, 56 151, 61 138 C 62 149, 66 158, 74 163 C 73 165, 72 167, 71 168 Z"
                    fill="#215eb8" opacity="0.88"/>

              <!-- Smooth layered C-curved interior cel-shading color blocks (seamless flow into curved hair-ends!) -->
              <path d="M 72 82 C 53 91, 38 104, 30 123 C 38 111, 49 101, 66 94 C 55 106, 46 119, 43 135 C 48 124, 57 113, 72 104 Z"
                    fill="#181c2e" opacity="0.60"/>
              <path d="M 68 104 C 55 115, 48 129, 47 146 C 53 137, 60 129, 68 122 L 68 145 C 63 149, 58 153, 55 157 C 60 148, 64 138, 66 126 Z"
                    fill="#171b2c" opacity="0.54"/>
              <path d="M 58 88 C 45 98, 37 112, 37 126 C 38 134, 43 141, 51 146 C 46 136, 45 125, 49 114 C 53 104, 59 96, 66 90 Z"
                    fill="#2c334c" opacity="0.50"/>
              <path d="M 70 96 C 60 107, 55 120, 56 133 C 58 141, 63 147, 71 151 C 65 142, 63 131, 65 119 C 67 110, 71 102, 76 96 Z"
                    fill="#2b324b" opacity="0.46"/>

              <!-- Right back hair mass (TRUE full 1:1 anatomical skull crown -> whorl (163,23) -> lush right-of-eye mass -> naturally cropped by avatar circle!) -->
              <path d="M 116 -3
                       C 138 -3, 155 7, 164 23
                       C 179 34, 190 52, 195 75
                       C 198 90, 199 103, 196 116
                       C 194 126, 190 134, 183.5 138.5
                       C 188.0 131.0, 190.0 122.0, 189.2 112.0
                       C 188.0 122.0, 185.0 130.0, 180.5 135.5
                       C 184.5 144.0, 186.8 156.0, 185.0 171.0
                       C 181.5 174.5, 177.0 175.5, 173.0 173.5
                       C 176.5 166.0, 178.5 157.5, 178.5 148.5
                       C 172.0 161.0, 163.5 170.5, 152.0 173.5
                       C 156.0 165.5, 159.0 156.5, 160.0 147.5
                       C 152.0 158.5, 142.5 165.0, 132.5 166.5
                       C 135.0 159.5, 135.5 153.0, 134.0 148.0
                       C 127.0 152.0, 121.0 154.0, 115.0 154.0
                       L 116 132 L 126 22 Z"
                    fill="url(#c3-hair-world-${uid})"/>

              <!-- Lush sculpted matte dark-navy & shadow color blocks inside right-of-eye hair mass (NO thin flat blue strip!) -->
              <!-- Deep shadow crease curving right along the right forehead/eye/cheek contour -->
              <path d="M 176.0 54.0
                       C 178.5 72.0, 177.5 92.0, 172.5 112.0
                       C 169.5 123.0, 164.5 133.0, 158.0 141.0
                       C 166.5 135.0, 173.5 124.5, 177.5 111.5
                       C 181.5 93.0, 181.5 73.0, 178.5 54.0 Z"
                    fill="#171b2d" opacity="0.72"/>
              <!-- Full plush matte mid-slate volume swell right beside the right eye -->
              <path d="M 177.5 46.0
                       C 184.0 64.0, 187.5 84.0, 186.0 106.0
                       C 184.5 118.5, 180.0 129.0, 172.5 137.5
                       C 178.5 127.0, 181.5 115.5, 182.0 102.5
                       C 182.5 84.0, 179.8 65.5, 175.0 49.0 Z"
                    fill="#2d344e" opacity="0.58"/>
              <!-- Crisp dark inner parting separating main right side-lock from outer coral-hooked crescent -->
              <path d="M 183.5 64.0
                       C 188.8 82.0, 190.5 101.0, 188.0 119.0
                       C 186.5 127.5, 183.5 134.0, 179.0 139.0
                       C 184.5 132.0, 187.5 123.5, 189.2 113.0
                       C 191.5 96.0, 189.8 78.5, 185.2 63.0 Z"
                    fill="#161a2b" opacity="0.76"/>
              <!-- Staggered lower-right cel-shadow pockets -->
              <path d="M 140 140 C 144 150, 144 159, 138 165 C 146 160, 153 153, 157 143 L 151 136 Z" fill="#171b2b" opacity="0.70"/>
              <path d="M 159 147 C 161 156, 158 166, 151 172 C 161 167, 170 160, 175 148 L 168 141 Z" fill="#171b2b" opacity="0.66"/>
              <path d="M 173 142 C 176 152, 176 163, 171 172 C 178 165, 183 155, 184 142 L 179 136 Z" fill="#171b2b" opacity="0.60"/>

              <!-- UNIFIED TRUE-SCALE OUTER CORAL CROWN RIM + FULL WHORL AHOGE + RIGHT SHOULDER (drawn at true 1:1 full size, naturally framed by avatar circle!) -->
              <path d="M 124.0 -4.0
                       C 143.0 -2.0, 156.5 7.5, 163.5 20.5
                       C 165.5 13.0, 163.5 6.0, 157.0 1.5
                       C 166.5 4.0, 172.0 12.5, 168.5 22.5
                       C 173.0 19.5, 176.5 16.0, 178.5 13.0
                       C 177.5 18.5, 174.5 23.0, 169.5 25.5
                       C 180.5 33.5, 189.0 46.0, 194.5 63.0
                       C 188.5 52.0, 181.2 42.2, 173.0 34.5
                       L 176.2 44.0
                       C 171.2 35.5, 165.5 29.0, 159.5 24.5
                       C 153.5 13.0, 141.5 3.5, 124.0 -4.0 Z"
                    fill="#ff7b6b"/>
              <!-- Dramatic mid-right stepped coral highlight blade + lush sweeping outer coral hook to (183.5, 138.5) -->
              <path d="M 181.5 56.0
                       C 186.5 64.5, 190.2 73.5, 192.5 82.0
                       C 190.5 72.5, 188.5 63.0, 186.0 54.0
                       C 194.0 68.5, 198.2 86.5, 197.5 105.5
                       C 196.8 119.5, 192.2 132.0, 183.5 138.5
                       C 189.2 130.0, 192.8 118.5, 193.2 105.0
                       C 193.5 92.5, 191.2 80.5, 187.2 70.0
                       L 188.8 79.5
                       C 186.2 71.0, 183.8 63.0, 181.5 56.0 Z"
                    fill="url(#c3-hair-coral-${uid})"/>
              <!-- Iconic glowing inner coral crescent peeking between main right lock & outer curved hook -->
              <path d="M 187.8 83.0
                       C 191.5 96.0, 191.5 111.0, 186.8 124.5
                       C 185.0 129.5, 182.2 133.8, 179.0 137.0
                       C 182.8 131.5, 185.8 124.8, 187.4 117.0
                       C 189.2 106.0, 189.0 94.5, 187.8 83.0 Z"
                    fill="#ff685e" opacity="0.94"/>
              <!-- Lower-right back bob warm coral outer sweep & curled tip rims -->
              <path d="M 180.5 135.5
                       C 185.2 145.5, 187.2 158.0, 185.0 171.0
                       C 182.0 174.2, 178.5 175.0, 175.0 173.8
                       C 180.0 166.5, 182.5 156.0, 182.2 145.0
                       C 181.8 141.5, 181.2 138.2, 180.5 135.5 Z"
                    fill="#ff7266"/>
              <path d="M 152 173.5 C 163.5 170.5, 173.0 161.0, 178.5 147.0 C 175.0 160.0, 168.0 169.5, 160.5 174.5 C 156.5 175.0, 153.5 174.5, 152 173.5 Z"
                    fill="#ff655b" opacity="0.92"/>
              <path d="M 132.5 166.5 C 142.5 163.5, 151.5 156.0, 157.5 144.0 C 154.5 155.5, 147.5 164.0, 139.5 167.5 Z"
                    fill="#f25754" opacity="0.78"/>
            </g>

            <!-- LAYER 2: EXACT 1:1 PROPORTIONED NECK + JAW SHADOW + WARM CREAM RIBBED CARDIGAN & SLATE-BLUE STRAP -->
            <g class="c3-body">
              <path d="M 84 122 L 128 136
                       C 120 146, 114 156, 115 167
                       C 118 174, 130 182, 150 202
                       L 50 202
                       C 62 184, 71 169, 78 154
                       C 82 144, 84 133, 84 122 Z"
                    fill="url(#c3-neck-${uid})"/>
              <!-- Crisp warm-peach cast shadow under chin & jawline -->
              <path d="M 85 128 L 128 138 C 120 148, 115 156, 114 162 C 102 155, 91 147, 83 139 Z"
                    fill="#efb8ae" opacity="0.78"/>
              <path d="M 81 145 C 77 156, 72 164, 66 170" fill="none" stroke="#9a645e" stroke-width="0.95" stroke-linecap="round" opacity="0.78"/>
              <path d="M 94 176 C 104 179, 114 182, 124 186" fill="none" stroke="#e4a89e" stroke-width="1.20" stroke-linecap="round" opacity="0.68"/>

              <!-- Deep slate-blue inner tank strap on right chest -->
              <path d="M 124 173 C 134 179, 143 188, 151 202 L 138 202 C 131 191, 124 182, 117 175 Z"
                    fill="#405878"/>
              <path d="M 123 174 C 132 180, 140 189, 147 202 L 143 202 C 137 191, 130 182, 121 175 Z"
                    fill="#5c799e" opacity="0.75"/>
              <path d="M 117 175 C 124 182, 131 191, 138 202" fill="none" stroke="#293952" stroke-width="1.35"/>

              <!-- Right warm cream-ivory knit cardigan edge (seamlessly tucked into right neck base!) -->
              <path d="M 114 170 C 132 170.5, 149 175.5, 163 184 C 170 189, 175 195, 180 202 L 150 202 C 141 189, 129 178, 114 170 Z"
                    fill="url(#c3-cardigan-${uid})"/>
              <path d="M 115 170.5 C 132 172, 147 177, 159 186" fill="none" stroke="#d4c3b4" stroke-width="1.25"/>

              <!-- Left warm cream-ivory ribbed knit cardigan (raised ~7px to 1:1 reference shoulder & collar proportion!) -->
              <path d="M 26 202 C 36 184, 50 171, 67 168.5 C 84 169.5, 102 180, 121 202 Z"
                    fill="#f0e4d8"/>
              <path d="M 34 202 C 43 185, 55 173, 68 169.5 C 84 170.5, 100 181, 118 202 L 100 202 C 86 186, 73 178, 61 179 C 51 180, 42 189, 34 202 Z"
                    fill="#fbf5ee"/>
              <g stroke="#d8c7b8" stroke-width="1.45" stroke-linecap="round">
                <line x1="46" y1="181" x2="53" y2="188"/>
                <line x1="57" y1="173" x2="63" y2="182"/>
                <line x1="69" y1="171.5" x2="73" y2="182"/>
                <line x1="80" y1="174.5" x2="83" y2="186"/>
                <line x1="91" y1="180.5" x2="92" y2="192"/>
                <line x1="101" y1="188" x2="101" y2="200"/>
              </g>
              <path d="M 34 190 C 49 183, 66 184, 83 195" fill="none" stroke="#dfd0c2" stroke-width="1.4" stroke-linecap="round" opacity="0.80"/>
              <path d="M 26 202 C 36 184, 50 171, 67 168.5 C 84 169.5, 102 180, 121 202"
                    fill="none" stroke="#c9b6a6" stroke-width="1.15"/>
              <path d="M 29 202 C 39 185, 52 173, 67 169.5" fill="none" stroke="#ffffff" stroke-width="1.4" opacity="0.75"/>
            </g>

            <!-- LAYER 2B: SEAMLESS NECK-OVERLAPPING CURVED BOB LOCK (shares exact world-space gradient & hairBack rig transform!) -->
            <g class="c3-hair-front-neck" transform="translate(108, 108) rotate(0) skewX(0) translate(-108, -108)">
              <!-- Soft warm-peach cast shadow on neck skin right beneath the draping curved hair-end -->
              <path d="M 78.5 142.5 C 83.2 146.5, 88.0 148.5, 92.8 147.8 C 87.8 150.5, 81.8 150.2, 76.2 146.2 Z"
                    fill="#e5a59b" opacity="0.42"/>
              <!-- Seamless curved lock flowing out of left back hair (exact same world-space gradient!) & draping cleanly over left neck edge -->
              <path d="M 76.0 112.0
                       C 72.5 122.5, 74.0 132.5, 80.5 139.2
                       C 84.5 143.0, 89.2 144.8, 94.0 144.2
                       C 90.0 146.2, 86.8 146.6, 84.5 146.0
                       C 86.5 147.2, 88.2 148.2, 89.8 149.2
                       C 82.8 149.0, 76.0 146.4, 70.6 141.2
                       C 64.5 135.2, 62.5 124.5, 66.5 112.0 Z"
                    fill="url(#c3-hair-world-${uid})"/>
              <!-- Continuous soft matte slate facet continuing smoothly from left bob into the draping lock -->
              <path d="M 71.0 120.0 C 71.8 131.0, 77.2 139.5, 88.5 144.2 C 79.5 141.2, 74.0 133.5, 73.0 121.5 Z"
                    fill="#2b324b" opacity="0.44"/>
              <!-- Subtle cool indigo lower-edge rim blending naturally with lower-left cobalt tips -->
              <path d="M 67.8 128.0 C 71.2 137.5, 78.2 144.8, 89.8 149.2 C 81.8 145.8, 75.0 139.8, 70.5 131.5 Z"
                    fill="#244a8e" opacity="0.58"/>
            </g>

            <!-- LAYER 3: HEAD RIG (PIVOTED AT UPPER NECK 110, 134 — EXACT 1:1 FACE, EYES, FIVE FEATURES & HAIR) -->
            <g class="c3-head" transform="translate(110, 134) rotate(0) translate(-110, -134)">
              <!-- 3A. Exact 1:1 Macro-Calibrated Right Face Profile:
                   convex forehead arc (177.8,87.0) -> sleek upper-cheek inward slope (171.2,106 -> 165.2,122.5)
                   -> plush LOWER-CHEEK bulge right at mouth level (164.6,129.0 -> 161.4,134.8 -> 156.4,139.8)
                   -> crisp dainty POINTED CHIN (139.0, 149.8)! -->
              <path d="M 88.0 98.0
                       C 88.2 112.0, 91.5 123.5, 101.0 131.5
                       C 107.2 135.8, 112.8 138.2, 118.2 139.8
                       C 125.6 144.8, 133.2 148.3, 137.4 149.6
                       C 138.8 150.0, 139.8 149.9, 141.2 149.1
                       C 146.2 146.0, 151.2 142.8, 154.6 139.5
                       C 159.0 135.6, 162.0 131.8, 162.6 127.6
                       C 163.2 123.8, 163.8 120.4, 165.6 116.6
                       C 167.4 112.0, 169.8 107.4, 172.4 102.2
                       C 175.6 96.4, 177.8 91.6, 177.8 86.2
                       C 177.8 78.8, 175.6 70.5, 172.2 60.5
                       C 166.0 44.5, 144.0 34.5, 116.5 43.0
                       C 96.5 51.0, 87.0 71.5, 88.0 98.0 Z"
                    fill="url(#c3-skin-${uid})"/>
              <!-- Subtle sculptural lower-cheek & right-forehead rim warm peach shade (matches macro close-up!) -->
              <path d="M 165.6 116.6
                       C 163.8 120.4, 163.2 123.8, 162.6 127.6
                       C 162.0 131.8, 159.0 135.6, 154.6 139.5
                       C 151.2 142.8, 146.2 146.0, 141.2 149.1
                       C 139.8 149.9, 138.8 150.0, 137.4 149.6
                       C 142.4 146.8, 148.6 142.2, 153.0 138.2
                       C 157.2 134.4, 160.0 130.6, 160.6 126.8
                       C 161.2 123.4, 162.2 120.0, 165.6 116.6 Z"
                    fill="#f1c2b8" opacity="0.34"/>
              <!-- Soft warm shadow hugging right forehead/temple hairline -->
              <path d="M 172.2 60.5 C 175.6 70.5, 177.8 78.8, 177.8 86.2 C 177.8 90.0, 176.6 93.4, 174.8 97.2 C 175.6 92.6, 175.8 88.0, 175.4 82.6 C 174.8 75.0, 173.2 67.5, 170.5 61.0 Z"
                    fill="#efb8ae" opacity="0.32"/>
              <!-- Ultra-subtle natural warm-peach cheek tint & bangs cast shadows (synced +1.5px down with bangs & eyes) -->
              <g transform="translate(0, 1.5)">
                <ellipse cx="127" cy="105" rx="13.0" ry="6.8" fill="url(#c3-blush-${uid})"/>
                <ellipse cx="156.8" cy="122.0" rx="6.4" ry="4.5" fill="url(#c3-blush-${uid})"/>
                <path d="M 114 67 C 126 70, 138 69, 149 62 C 144 71, 134 76, 118 75 Z" fill="#ebbeb5" opacity="0.36"/>
                <path d="M 159 54 C 157 69, 150 83, 139 91 C 151 87, 161 76, 166 60 Z" fill="#ebbeb5" opacity="0.30"/>
                <path d="M 111.5 96.0 C 116.5 107.0, 123.0 115.5, 131.5 120.5 C 121.5 117.5, 114.5 110.5, 110.0 101.5 Z" fill="#e8b6ad" opacity="0.38"/>
              </g>
              <!-- Warm-peach jaw/side-cheek shadow in the skin ribbon between ear-strand and main side-lock -->
              <path d="M 90.0 105.0 C 93.8 117.5, 99.2 128.5, 108.5 138.2 C 102.2 135.5, 95.2 127.0, 90.5 116.2 Z" fill="#e8a89f" opacity="0.46"/>
              <!-- Crisp delicate warm-terracotta macro face line: left jaw -> POINTED CHIN -> subtle LOWER-CHEEK curve -> sleek upper slope -> right forehead arc -->
              <path d="M 104.5 127.8
                       C 111.8 135.2, 119.8 141.2, 128.0 145.6
                       C 132.6 148.0, 136.0 149.4, 137.4 149.6
                       C 138.8 150.0, 139.8 149.9, 141.2 149.1
                       C 146.2 146.0, 151.2 142.8, 154.6 139.5
                       C 159.0 135.6, 162.0 131.8, 162.6 127.6
                       C 163.2 123.8, 163.8 120.4, 165.6 116.6
                       C 167.4 112.0, 169.8 107.4, 172.4 102.2
                       C 175.6 96.4, 177.8 91.6, 177.8 86.2
                       C 177.8 80.5, 176.4 74.2, 174.0 66.8"
                    fill="none" stroke="#b6716a" stroke-width="0.92" stroke-linecap="round" stroke-linejoin="round" opacity="0.76"/>

              <!-- 3B. Exposed Ear (x: 69.5..89.8, y: 78.5..109.2) -->
              <g class="c3-ear">
                <path d="M 89.0 85.5
                         C 84.8 77.8, 74.8 77.2, 70.6 84.0
                         C 67.2 89.8, 69.4 98.8, 75.4 104.8
                         C 79.4 108.6, 83.2 110.8, 87.2 109.2
                         C 89.6 107.2, 90.4 101.2, 89.8 93.5 Z"
                      fill="#ffdfd7" stroke="#bc7872" stroke-width="0.88"/>
                <path d="M 85.2 86.2 C 81.2 81.4, 74.6 82.0, 73.4 87.6 C 72.4 92.2, 75.6 97.6, 80.6 101.0"
                      fill="none" stroke="#df958e" stroke-width="1.80" stroke-linecap="round"/>
                <path d="M 86.2 91.5 C 82.4 88.8, 77.8 90.6, 77.6 94.8 C 77.5 98.4, 81.0 101.0, 84.8 100.8 Z"
                      fill="#eca29a" opacity="0.84"/>
                <path d="M 85.2 95.0 C 83.0 94.6, 82.0 96.2, 83.0 98.4" fill="none" stroke="#fff2ec" stroke-width="1.35" stroke-linecap="round"/>
              </g>

              <!-- 3B-2. Slender dark ear-side lock rooted seamlessly under temple hair, passing DIRECTLY BEHIND the ">" earring & sweeping down-right across neck -->
              <g class="c3-sub-ear-lock">
                <path d="M 94.8 78.5
                         C 90.4 89.2, 87.2 101.6, 86.4 114.6
                         C 85.8 123.6, 87.8 132.8, 93.2 141.2
                         C 98.8 150.0, 107.2 156.2, 118.4 160.4
                         C 108.4 154.4, 100.8 147.0, 95.8 138.2
                         C 91.2 129.8, 89.6 121.2, 90.2 112.2
                         C 91.0 102.2, 93.4 93.8, 97.6 85.5 Z"
                      fill="#23283d"/>
              </g>

              <!-- 3C. Iconic Dangling Glossy Silver/White ">" Earring (pivoted at earlobe 84.5, 107.0) -->
              <g class="c3-earring" transform="translate(84.5, 107.0) rotate(0) translate(-84.5, -107.0)">
                <circle cx="84.5" cy="107.0" r="2.1" fill="#d8dce6" stroke="#686c7c" stroke-width="0.55"/>
                <circle cx="83.9" cy="106.4" r="1.15" fill="#ffffff"/>
                <ellipse cx="84.4" cy="110.6" rx="1.05" ry="1.80" fill="none" stroke="#585c6c" stroke-width="1.25"/>
                <ellipse cx="84.4" cy="110.6" rx="1.00" ry="1.75" fill="none" stroke="#f5f7fc" stroke-width="0.72"/>
                <ellipse cx="84.4" cy="113.5" rx="1.05" ry="1.80" fill="none" stroke="#585c6c" stroke-width="1.25"/>
                <ellipse cx="84.4" cy="113.5" rx="1.00" ry="1.75" fill="none" stroke="#e4e8f2" stroke-width="0.72"/>
                <ellipse cx="84.4" cy="116.3" rx="1.00" ry="1.60" fill="none" stroke="#585c6c" stroke-width="1.20"/>
                <ellipse cx="84.4" cy="116.3" rx="0.95" ry="1.55" fill="none" stroke="#f5f7fc" stroke-width="0.68"/>
                <path d="M 79.6 117.0 L 91.0 123.6 L 79.4 130.8 L 79.2 127.0 L 85.8 123.6 L 79.4 120.5 Z"
                      fill="#a4aab9" transform="translate(0.85, 0.95)"/>
                <path d="M 79.6 117.0 L 91.0 123.6 L 79.4 130.8 L 79.2 127.0 L 85.8 123.6 L 79.4 120.5 Z"
                      fill="#ffffff" stroke="#525668" stroke-width="0.55" stroke-linejoin="round"/>
              </g>

              <!-- 3D. EXACT 1:1 EYES (GENTLE +16deg TILT, BIG ROUND CHESTNUT-GOLD IRIS, ROUND PUPIL, CRISP CAT-EYE WINGS!), MINIMAL NOSE & DAINTY MOUTH -->
              <g class="c3-face" transform="translate(0, 0)">
                <g transform="translate(0, 4.0)">
                <g class="c3-eyes-open">
                  <!-- NEAR EYE (#19 CLEAN LUMINOUS VECTOR STYLE x #20 1:1 SIZE/POSITION: smooth embracing lash, ZERO jagged spikes, luminous butter-yellow glow!) -->
                  <path d="M 117.6 83.0 C 123.6 79.4, 135.4 80.2, 143.0 90.0 C 140.4 95.2, 131.6 97.2, 123.0 94.8 C 118.8 93.0, 117.4 88.2, 117.6 83.0 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#c3-eyel-clip-${uid})">
                    <!-- Airy subtle upper sclera shadow (#19 cleanliness!) -->
                    <path d="M 116 79.5 L 145 84.5 L 142.5 89.2 C 134.5 84.2, 125.0 82.8, 117.6 85.4 Z" fill="#dfd7e8" opacity="0.32"/>
                    <!-- Luminous jewel iris in #19 rendering style (soft translucent rim, two-layer butter-yellow dome, crisp catchlights!) -->
                    <g class="c3-iris-l" transform="translate(128.5, 89.0) rotate(12)">
                      <ellipse cx="0" cy="0" rx="7.4" ry="7.6" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.70"/>
                      <ellipse cx="0" cy="3.9" rx="5.2" ry="3.2" fill="#ffea78" opacity="0.95"/>
                      <ellipse cx="0" cy="4.8" rx="3.5" ry="1.95" fill="#fff6ae" opacity="0.92"/>
                      <ellipse cx="0.1" cy="-0.3" rx="2.1" ry="2.6" fill="#49201f"/>
                      <!-- #19-style crisp proportionate starry catchlights -->
                      <ellipse cx="4.3" cy="-2.9" rx="1.75" ry="1.28" transform="rotate(14 4.3 -2.9)" fill="#ffffff"/>
                      <circle cx="2.2" cy="-4.0" r="0.60" fill="#ffffff"/>
                      <circle cx="-3.6" cy="-3.2" r="0.80" fill="#ffffff"/>
                      <ellipse cx="-6.0" cy="-1.0" rx="1.05" ry="0.45" transform="rotate(6 -6.0 -1.0)" fill="#ffffff"/>
                      <ellipse cx="-5.8" cy="1.1" rx="1.15" ry="0.50" transform="rotate(-6 -5.8 1.1)" fill="#ffffff"/>
                    </g>
                  </g>
                  <!-- #19-style clean coral-rose double eyelid crease with soft inner fold -->
                  <path d="M 118.4 78.2 C 127.8 75.4, 138.6 77.6, 145.6 84.4 L 144.4 87.4 C 139.0 81.0, 128.8 77.2, 118.4 78.4 Z"
                        fill="#f4a0a2" opacity="0.44"/>
                  <path d="M 118.6 78.2 C 128.0 75.6, 138.4 77.8, 145.4 84.6" fill="none" stroke="#e27f84" stroke-width="0.88" stroke-linecap="round" opacity="0.88"/>
                  <!-- Warm crimson-mahogany outer-corner bevel & underside glow (1:1 图1!) -->
                  <path d="M 111.8 79.4
                           C 114.6 81.8, 116.8 85.4, 118.8 89.6
                           C 117.6 86.2, 117.6 83.2, 120.2 81.6
                           C 125.6 79.6, 134.8 80.6, 143.6 91.2
                           C 141.6 87.6, 136.4 82.6, 128.4 80.6
                           C 122.4 79.4, 117.6 80.6, 111.8 79.4 Z"
                        fill="#862a22" opacity="0.72"/>
                  <!-- 1:1 图1 VELVETY CALLIGRAPHIC UPPER EYELINER (balanced fuller thickness ~3.2px, crisp cat-eye outer wing + subtle double-flick + feathered inner tail!) -->
                  <path d="M 118.2 88.2
                           C 116.8 85.6, 115.6 83.2, 114.4 81.6
                           L 111.8 79.4
                           C 113.8 79.6, 115.6 79.4, 117.0 79.0
                           L 115.0 77.3
                           C 117.0 77.7, 118.8 77.9, 120.4 77.8
                           C 122.2 77.4, 124.0 77.1, 125.8 77.1
                           L 124.8 76.0
                           C 126.2 76.6, 127.6 77.1, 129.0 77.3
                           C 134.6 78.2, 139.6 80.8, 143.4 85.2
                           L 145.4 86.6
                           L 144.0 87.2
                           C 144.6 88.6, 145.0 90.0, 145.0 91.4
                           C 143.4 88.6, 140.4 85.4, 136.2 83.0
                           C 131.4 80.6, 125.8 80.4, 121.2 82.0
                           C 119.0 83.0, 118.2 85.4, 118.2 88.2 Z"
                        fill="#271417"/>
                  <!-- 1:1 图1 clean dark-mahogany lower eyelid line + delicate micro lower-lash tufts -->
                  <path d="M 119.6 91.0
                           C 124.2 95.2, 130.2 97.4, 136.2 97.4
                           C 131.0 98.2, 124.6 96.2, 119.6 91.6 Z"
                        fill="#632e2a" opacity="0.88"/>
                  <g fill="#68302a" opacity="0.82">
                    <path d="M 121.0 92.2 L 119.7 92.8 L 121.8 93.2 Z"/>
                    <path d="M 124.2 94.6 L 123.2 95.6 L 125.2 95.4 Z"/>
                    <path d="M 127.8 96.3 L 127.2 97.5 L 129.0 96.8 Z"/>
                    <path d="M 131.6 97.2 L 131.4 98.3 L 132.8 97.4 Z"/>
                  </g>

                  <!-- FAR EYE (#19 CLEAN LUMINOUS STYLE x sleek slanted right sclera & tilted down-right lower lid!) -->
                  <path d="M 159.2 105.0 C 160.2 99.8, 165.4 96.2, 170.6 97.6 C 172.0 98.4, 172.2 100.4, 171.2 103.2 C 170.0 105.8, 168.2 108.2, 166.2 110.2 C 164.8 111.6, 163.2 111.8, 161.4 110.6 C 159.8 109.4, 159.0 107.4, 159.2 105.0 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#c3-eyer-clip-${uid})">
                    <path d="M 158.8 96.3 L 174.5 97.3 L 172.8 102.6 C 169.8 99.4, 165.6 99.0, 159.6 102.8 Z" fill="#dfd7e8" opacity="0.32"/>
                    <g class="c3-iris-r" transform="translate(163.0, 104.0) rotate(30)">
                      <ellipse cx="0" cy="0" rx="4.4" ry="7.1" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.60" stroke-opacity="0.70"/>
                      <ellipse cx="0" cy="3.8" rx="3.2" ry="2.55" fill="#ffea78" opacity="0.95"/>
                      <ellipse cx="0" cy="4.7" rx="2.2" ry="1.60" fill="#fff6ae" opacity="0.92"/>
                      <ellipse cx="0.1" cy="-1.0" rx="1.4" ry="2.35" fill="#49201f"/>
                      <ellipse cx="2.7" cy="-2.6" rx="1.30" ry="0.98" transform="rotate(10 2.7 -2.6)" fill="#ffffff"/>
                      <circle cx="0.9" cy="-3.5" r="0.58" fill="#ffffff" opacity="0.92"/>
                      <circle cx="-1.6" cy="-3.3" r="0.50" fill="#ffffff"/>
                      <ellipse cx="-3.3" cy="0.3" rx="0.78" ry="0.36" fill="#ffffff"/>
                    </g>
                  </g>
                  <!-- #19-style clean coral-rose double eyelid crease -->
                  <path d="M 162.4 94.2 C 166.2 92.4, 170.4 92.6, 173.6 95.0" fill="none" stroke="#e27f84" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <!-- Warm crimson-mahogany outer-right underside glow matching near eye -->
                  <path d="M 159.4 104.2 C 160.6 98.2, 166.0 94.8, 173.2 96.6 C 174.6 97.4, 175.4 99.6, 173.6 104.0 L 175.2 104.8 C 173.6 105.6, 171.8 107.2, 169.8 108.6 C 171.2 105.0, 171.6 101.6, 170.4 99.2 C 166.6 96.8, 161.6 99.2, 159.8 104.6 Z"
                        fill="#862a22" opacity="0.68"/>
                  <!-- 1:1 MATCHED FAR-EYE VELVETY UPPER EYELINER (moderately fuller ~2.9px arch + crisp upturned outer wing, snug along slanted right sclera!) -->
                  <path d="M 159.0 104.2
                           C 160.2 97.6, 166.0 93.8, 172.8 95.6
                           L 175.6 94.6
                           C 174.8 96.0, 174.2 97.0, 174.2 98.0
                           L 175.8 97.8
                           C 174.8 99.4, 174.2 100.8, 173.6 102.2
                           C 172.6 104.8, 171.2 107.0, 169.4 108.8
                           C 171.0 105.4, 171.8 101.8, 170.6 99.4
                           C 169.6 97.4, 166.4 96.8, 163.2 98.4
                           C 161.0 99.6, 159.8 102.0, 159.5 104.4 Z"
                        fill="#271417"/>
                  <!-- Clean tapered far lower lid angled DOWN-RIGHT (+34deg) + 2 tiny micro accents -->
                  <path d="M 159.8 108.4
                           C 161.2 110.2, 162.8 111.4, 164.8 112.0
                           C 165.6 112.2, 166.2 111.8, 166.6 111.2
                           C 165.6 112.4, 164.2 112.6, 162.4 111.6
                           C 161.0 110.8, 160.1 109.6, 159.8 108.4 Z"
                        fill="#632e2a" opacity="0.88"/>
                  <g fill="#68302a" opacity="0.78">
                    <path d="M 161.6 110.6 L 161.2 111.5 L 162.4 111.2 Z"/>
                    <path d="M 163.8 111.7 L 163.6 112.6 L 164.6 112.0 Z"/>
                  </g>
                </g>

                <!-- BLINK EYES -->
                <!-- THINKING EYES (#08-inspired half-lidded pondering upward gaze in #19 luminous style, aligned to 3/4 eye plane!) -->
                <g class="c3-eyes-think" opacity="0">
                  <!-- Near eye: bright curious upward-right jewel iris with natural tilted upper lid -->
                  <path d="M 117.6 83.0 C 123.6 79.4, 135.4 80.2, 143.0 90.0 C 140.4 95.2, 131.6 97.2, 123.0 94.8 C 118.8 93.0, 117.4 88.2, 117.6 83.0 Z" fill="#ffffff"/>
                  <g clip-path="url(#c3-eyel-clip-${uid})">
                    <g class="c3-think-irisl" transform="translate(131.4, 87.6) rotate(12)">
                      <ellipse cx="0" cy="0" rx="6.6" ry="6.8" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.6" stroke-opacity="0.7"/>
                      <ellipse cx="0" cy="3.6" rx="4.4" ry="2.4" fill="#ffea78" opacity="0.95"/>
                      <ellipse cx="0.2" cy="0.2" rx="2.3" ry="2.6" fill="#3a1918"/>
                      <ellipse cx="-2.4" cy="-0.8" rx="1.8" ry="1.35" transform="rotate(-12 -2.4 -0.8)" fill="#ffffff"/>
                      <circle cx="2.8" cy="1.8" r="0.85" fill="#ffffff"/>
                    </g>
                    <!-- Natural angled pondering upper lid aligned to Cindy's +17deg eye socket -->
                    <path d="M 113 74 L 147 80 L 145 90.4 C 135.4 84.6, 125.0 81.6, 114.8 82.6 Z" fill="#fff0ea"/>
                  </g>
                  <path d="M 118.6 78.8 C 127.8 76.8, 137.4 79.2, 144.4 85.8" fill="none" stroke="#e27f84" stroke-width="0.9" stroke-linecap="round" opacity="0.85"/>
                  <path d="M 114.6 82.0 C 124.8 80.8, 135.6 83.8, 144.2 90.4 L 143.2 91.8 C 134.8 85.8, 124.6 83.0, 115.6 84.0 Z" fill="#271417"/>
                  <path d="M 119.8 91.6 C 124.4 95.4, 130.2 97.4, 136.0 97.4" fill="none" stroke="#632e2a" stroke-width="0.9" stroke-linecap="round" opacity="0.85"/>

                  <!-- Far eye: matching sparkling upward-right jewel iris & parallel tilted upper lid -->
                  <path d="M 159.2 105.0 C 160.2 99.8, 165.4 96.2, 170.6 97.6 C 172.0 98.4, 172.2 100.4, 171.2 103.2 C 170.0 105.8, 168.2 108.2, 166.2 110.2 C 164.8 111.6, 163.2 111.8, 161.4 110.6 C 159.8 109.4, 159.0 107.4, 159.2 105.0 Z" fill="#ffffff"/>
                  <g clip-path="url(#c3-eyer-clip-${uid})">
                    <g class="c3-think-irisr" transform="translate(164.6, 102.6) rotate(30)">
                      <ellipse cx="0" cy="0" rx="4.2" ry="6.2" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.55" stroke-opacity="0.7"/>
                      <ellipse cx="0" cy="3.2" rx="2.8" ry="2.0" fill="#ffea78" opacity="0.95"/>
                      <ellipse cx="0.2" cy="-0.2" rx="1.5" ry="2.2" fill="#3a1918"/>
                      <ellipse cx="-1.3" cy="-0.8" rx="1.25" ry="0.95" fill="#ffffff"/>
                    </g>
                    <path d="M 157 93 L 176 96 L 174 103.4 C 168.6 99.8, 163.4 99.2, 158.2 101.2 Z" fill="#fff0ea"/>
                  </g>
                  <path d="M 161.8 94.8 C 165.8 93.4, 170.0 94.2, 173.4 97.2" fill="none" stroke="#e27f84" stroke-width="0.85" stroke-linecap="round" opacity="0.82"/>
                  <path d="M 158.6 100.4 C 163.6 98.4, 168.8 99.4, 173.8 103.2 L 172.8 104.6 C 168.2 101.0, 163.6 100.2, 159.2 101.8 Z" fill="#271417"/>
                  <path d="M 160.0 108.6 C 161.6 110.6, 163.8 111.8, 166.0 111.6" fill="none" stroke="#632e2a" stroke-width="0.85" stroke-linecap="round" opacity="0.85"/>
                </g>

                <g class="c3-eyes-blink" opacity="0">
                  <path d="M 115.6 87.4 Q 127.8 95.8, 141.6 94.6" fill="none" stroke="#271417" stroke-width="2.4" stroke-linecap="round"/>
                  <path d="M 159.2 104.4 Q 165.8 110.0, 172.6 106.8" fill="none" stroke="#271417" stroke-width="2.0" stroke-linecap="round"/>
                </g>
                <!-- HAPPY EYES (done — both smiling crescents centered inside Cindy's real eye sockets along her +23deg 3/4 eye plane!) -->
                <g class="c3-eyes-happy" opacity="0">
                  <!-- Soft happy rosy anime cheek hatches -->
                  <g stroke="#ff8da0" stroke-width="1.05" stroke-linecap="round" opacity="0.58">
                    <line x1="122.0" y1="104.5" x2="120.0" y2="107.8"/><line x1="125.8" y1="105.5" x2="123.8" y2="108.8"/><line x1="129.5" y1="106.6" x2="127.5" y2="109.8"/>
                    <line x1="160.5" y1="116.0" x2="158.8" y2="119.0"/><line x1="163.8" y1="116.8" x2="162.1" y2="119.8"/>
                  </g>
                  <g transform="translate(0, 4.8)">
                    <!-- Near eye: sweet smiling crescent centered on open-eye vertical middle -->
                    <path d="M 114.6 83.4 C 122.4 79.0, 134.8 80.0, 141.4 91.6 C 134.0 83.6, 122.8 82.4, 116.0 85.0 Z" fill="#271417"/>
                    <path d="M 116.0 84.4 Q 131.2 79.2, 141.0 91.4" fill="none" stroke="#271417" stroke-width="1.8" stroke-linecap="round"/>
                    <path d="M 119.4 78.6 C 127.8 76.2, 136.8 78.4, 143.2 84.8" fill="none" stroke="#e27f84" stroke-width="0.88" stroke-linecap="round" opacity="0.84"/>
                    <!-- Far eye: parallel foreshortened smiling crescent centered on far open-eye middle -->
                    <path d="M 159.0 99.8 C 163.2 95.6, 169.4 96.4, 173.4 103.0 C 169.0 99.0, 163.6 98.4, 159.4 100.8 Z" fill="#271417"/>
                    <path d="M 159.4 100.0 Q 167.6 95.2, 172.8 103.2" fill="none" stroke="#271417" stroke-width="1.65" stroke-linecap="round"/>
                    <path d="M 161.8 94.6 C 165.8 92.8, 170.2 93.6, 173.6 97.4" fill="none" stroke="#e27f84" stroke-width="0.82" stroke-linecap="round" opacity="0.80"/>
                  </g>
                </g>
                <!-- SURPRISED EYES (oops — preserves Cindy's real 1:1 anime eye shape & velvety lashes with startled shrunk irises!) -->
                <g class="c3-eyes-oops" opacity="0">
                  <path d="M 117.2 82.6 C 123.6 78.6, 135.8 79.4, 143.4 90.2 C 140.8 96.0, 131.4 98.2, 122.4 95.6 C 118.2 93.6, 116.8 88.2, 117.2 82.6 Z" fill="#ffffff"/>
                  <ellipse cx="129.2" cy="88.4" rx="4.6" ry="4.9" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.6"/>
                  <ellipse cx="129.2" cy="88.4" rx="1.6" ry="2.0" fill="#3a1918"/>
                  <circle cx="131.2" cy="86.6" r="1.25" fill="#ffffff"/>
                  <path d="M 113.8 81.2 C 123.0 77.0, 135.2 77.8, 144.8 90.8 C 135.2 82.6, 123.4 80.8, 117.6 86.2 Z" fill="#271417"/>
                  <path d="M 119.6 91.6 C 124.2 96.0, 130.6 98.0, 137.0 97.8" fill="none" stroke="#632e2a" stroke-width="0.9" stroke-linecap="round" opacity="0.85"/>
                  <path d="M 159.0 105.2 C 160.0 99.2, 165.6 95.4, 171.2 97.2 C 172.8 98.2, 173.0 100.6, 171.8 103.8 C 170.4 106.8, 168.4 109.2, 166.2 111.0 C 163.4 112.4, 159.4 109.8, 159.0 105.2 Z" fill="#ffffff"/>
                  <ellipse cx="163.8" cy="103.6" rx="3.0" ry="4.5" transform="rotate(26 163.8 103.6)" fill="url(#c3-iris-${uid})" stroke="#7d3626" stroke-width="0.55"/>
                  <ellipse cx="163.8" cy="103.6" rx="1.1" ry="1.8" transform="rotate(26 163.8 103.6)" fill="#3a1918"/>
                  <circle cx="165.2" cy="101.8" r="0.95" fill="#ffffff"/>
                  <path d="M 159.0 104.4 C 160.4 97.6, 166.2 94.0, 173.6 96.4 C 170.2 98.4, 164.8 98.8, 159.8 104.6 Z" fill="#271417"/>
                  <path d="M 160.2 109.2 C 161.8 111.2, 164.2 112.2, 166.6 111.8" fill="none" stroke="#632e2a" stroke-width="0.85" stroke-linecap="round" opacity="0.85"/>
                </g>

                <!-- Exact 1:1 balanced anime nose (kept cleanly spaced above mouth) -->
                <g transform="translate(0, -1.6)">
                <path d="M 157.0 111.3 C 158.0 113.2, 159.0 114.8, 160.6 116.1 C 158.6 115.9, 157.0 114.9, 156.1 113.2 C 155.9 112.2, 156.3 111.5, 157.0 111.3 Z"
                      fill="#ffffff" opacity="0.72"/>
                <path d="M 157.9 111.7 C 158.6 113.4, 159.6 114.9, 160.7 116.1 C 160.8 116.9, 159.8 118.0, 158.8 118.8"
                      fill="none" stroke="#d48c84" stroke-width="0.78" stroke-linecap="round" stroke-linejoin="round" opacity="0.78"/>
                </g>
                </g>

                <!-- Exact 1:1 dainty cool serene mouth (142.8..150.6, y=126.8) -->
                <g class="c3-mouth-norm">
                  <path d="M 143.0 126.6 C 145.8 126.2, 148.4 126.4, 150.4 127.5 C 149.2 128.6, 146.4 128.7, 144.4 127.7 Z" fill="#e2847f" opacity="0.88"/>
                  <path d="M 142.8 126.5 C 145.6 126.0, 148.4 126.3, 150.6 127.6" fill="none" stroke="#a65752" stroke-width="1.00" stroke-linecap="round"/>
                  <path d="M 145.8 129.3 C 147.0 129.5, 148.2 129.5, 149.2 129.2" fill="none" stroke="#e4aba4" stroke-width="0.80" stroke-linecap="round" opacity="0.68"/>
                </g>
                <g class="c3-mouth-happy" opacity="0">
                  <path d="M 142.4 126.4 Q 147.2 131.6, 152.2 126.8" fill="none" stroke="#a65752" stroke-width="1.55" stroke-linecap="round"/>
                </g>
                <g class="c3-mouth-think" opacity="0">
                  <!-- Soft pondering anime blush hatches -->
                  <g stroke="#ff8da0" stroke-width="1.05" stroke-linecap="round" opacity="0.62">
                    <line x1="122.5" y1="103.5" x2="120.5" y2="106.8"/><line x1="126.2" y1="104.5" x2="124.2" y2="107.8"/><line x1="129.8" y1="105.6" x2="127.8" y2="108.8"/>
                    <line x1="160.5" y1="115.2" x2="158.8" y2="118.2"/><line x1="163.8" y1="116.0" x2="162.1" y2="119.0"/>
                  </g>
                  <path d="M 142.4 127.8 Q 146.6 124.6, 150.8 127.4" fill="none" stroke="#b84a56" stroke-width="1.75" stroke-linecap="round"/>
                </g>
                <g class="c3-mouth-coding" opacity="0">
                  <!-- Dainty, natural confident anime smile matching 1:1 lip proportions (subtle gentle lift, zero exaggerated hook!) -->
                  <path d="M 142.4 125.9 C 145.0 127.8, 148.2 128.2, 150.8 127.3 C 149.2 128.9, 145.8 128.9, 143.6 127.4 Z" fill="#e2847f" opacity="0.72"/>
                  <path d="M 142.2 125.8 C 144.8 127.9, 148.2 128.3, 151.0 127.3" fill="none" stroke="#a65752" stroke-width="1.15" stroke-linecap="round"/>
                  <path d="M 145.4 129.6 C 146.7 129.9, 148.0 129.8, 149.0 129.4" fill="none" stroke="#e4aba4" stroke-width="0.80" stroke-linecap="round" opacity="0.68"/>
                </g>
                <g class="c3-mouth-oops" opacity="0">
                  <ellipse cx="147.0" cy="128.0" rx="2.3" ry="2.9" fill="#e6767a" stroke="#8a3d42" stroke-width="1.05"/>
                </g>
              </g>

              <!-- 3E. EXACT 1:1 NATURAL CURVED SWEEPING BANGS (SILKY CRESCENT ARCS FROM MACRO CLOSE-UP!) -->
              <g class="c3-bangs" transform="translate(0, 0)">
                <g transform="translate(0, 1.5)">
                <!-- Soft deep-slate inner depth strands behind foreground curved bangs -->
                <path d="M 96.5 68.5 C 91.5 78.5, 88.2 88.5, 86.2 98.5 C 90.2 90.5, 93.8 81.5, 98.5 73.5 Z" fill="#181c2c"/>
                <path d="M 122 50 C 114 61, 108 73, 107 84 C 111 74, 117 64, 125 54 Z" fill="#1a1e30"/>
                <path d="M 164 44 C 163.0 62, 158.0 78, 141.5 88.5 C 154.0 82.0, 163.5 67.0, 169 48 Z" fill="#1a1e30"/>

                <!-- Main sculpted matte slate-navy crown dome with 1:1 ASYMMETRIC CENTER BANG (dominant broad left-curling hero sweep + high short hook + tiny step + razor-thin right branch!) -->
                <path d="M 78 34
                         C 95 7, 114 -2, 132 2
                         C 145 5, 154 14, 160 25
                         C 172 38, 179 52, 177.8 68.5
                         C 177.2 67.2, 176.6 66.5, 176.0 66.5
                         C 174.0 74.2, 169.5 84.0, 163.2 92.0
                         C 160.5 95.2, 157.8 97.4, 155.2 98.4
                         C 160.2 93.4, 165.4 85.4, 168.5 76.5
                         C 164.8 85.2, 157.5 93.0, 148.2 96.4
                         C 144.8 97.5, 141.6 97.8, 138.8 97.2
                         C 146.2 93.4, 151.4 87.8, 153.8 81.2
                         C 149.2 86.6, 143.2 90.4, 136.5 91.8
                         C 145.2 87.2, 151.6 80.8, 154.8 72.8
                         C 149.4 79.6, 142.2 84.0, 133.2 85.4
                         C 150.5 78.8, 159.2 66.5, 160.8 46.5
                         C 155.5 58.2, 145.5 68.2, 130.5 72.2
                         C 138.8 66.2, 144.2 58.8, 146.2 50.5
                         C 141.2 60.5, 131.2 68.8, 116.5 72.2
                         C 124.2 66.0, 128.8 59.2, 130.5 52.5
                         C 123.6 62.2, 116.8 70.2, 113.4 79.8
                         C 112.0 87.4, 112.6 96.4, 113.6 104.8
                         C 112.2 113.6, 112.0 123.4, 113.8 133.0
                         C 116.2 144.4, 122.2 155.0, 132.8 163.8
                         C 124.4 160.2, 117.4 154.2, 112.0 145.6
                         C 113.6 149.8, 116.0 153.8, 119.2 157.4
                         C 112.2 152.0, 106.8 143.8, 103.8 133.6
                         C 101.2 124.4, 100.8 114.4, 101.6 103.6
                         C 99.4 112.8, 98.2 123.0, 99.8 133.8
                         C 102.2 145.2, 108.4 154.2, 118.4 161.2
                         C 106.8 154.6, 100.0 145.2, 97.0 133.2
                         C 94.8 122.2, 94.6 107.5, 96.2 88.6
                         C 92.6 93.2, 88.4 97.8, 84.2 102.2
                         C 86.2 94.0, 87.8 86.4, 86.0 80.6
                         C 80.5 76.8, 71.5 81.2, 63.0 90.0
                         C 66.0 72.0, 70.0 51.0, 78.0 34.0 Z"
                      fill="url(#c3-hair-${uid})"/>

                <!-- Silky internal matte tonal sculpting INSIDE the dominant broad sweeping center bang -->
                <path d="M 166.0 42.0
                         C 165.2 62.0, 157.8 80.5, 142.5 94.8
                         C 154.0 88.8, 163.2 77.2, 168.6 61.0
                         C 169.8 53.8, 169.0 47.0, 166.0 42.0 Z"
                      fill="#2d344e" opacity="0.60"/>
                <path d="M 163.0 46.0
                         C 161.5 62.0, 155.8 75.5, 146.5 85.2
                         C 153.2 77.2, 158.8 65.0, 161.6 49.0 Z"
                      fill="#191d30" opacity="0.50"/>
                <path d="M 171.4 48.0
                         C 170.4 61.5, 167.2 73.5, 161.2 84.5
                         C 166.2 76.5, 169.8 65.5, 171.8 53.0 Z"
                      fill="#191d30" opacity="0.46"/>

                <!-- Left forehead soft parallel curved wisps skimming gently over left eyebrow (lush sweeping bow curve!) -->
                <path d="M 152.5 47.0 C 149.2 58.2, 142.2 67.2, 130.5 72.2 C 139.8 68.5, 148.0 60.8, 154.5 50.2 Z" fill="#2d344c"/>
                <path d="M 144.2 44.0 C 139.5 55.8, 130.8 65.8, 116.5 72.2 C 128.2 68.2, 138.2 59.5, 145.8 48.2 Z" fill="#2f364f"/>
                <path d="M 133.0 44.0 C 126.2 55.8, 117.8 64.8, 108.2 71.2 C 117.8 66.8, 126.8 58.2, 135.0 47.2 Z" fill="#2a3047"/>

                <!-- Seamless 2D anime color-block bridging (色块衔接) strictly INSIDE the organic multi-curve side-lock! -->
                <!-- 1. Continuous soft matte mid-slate facet flowing organically down the curved belly of Hero Core -->
                <path d="M 108.8 64.5 C 103.8 79.5, 102.2 99.0, 104.4 119.2 C 106.8 135.2, 114.2 148.8, 127.6 160.2 C 120.2 151.2, 114.2 140.2, 110.6 127.4 C 106.8 112.2, 106.8 93.2, 111.4 72.0 Z" fill="#2e3550" opacity="0.56"/>
                <!-- 2. Upper-left temple diagonal shadow ribbon welding crown hair seamlessly into the front-ear & Strand 1 root -->
                <path d="M 105.0 48.0 C 98.2 60.5, 92.6 73.8, 88.6 88.2 C 93.0 77.0, 99.2 64.2, 107.6 51.5 Z" fill="#1a1f32" opacity="0.68"/>
                <!-- 3. Sweeping dark crescent seam flowing from crown into the Strand 2 / Main Lock parting -->
                <path d="M 123.2 36.5 C 111.8 52.8, 104.4 71.2, 101.0 91.5 C 99.6 101.8, 100.6 113.0, 103.6 123.5 C 102.0 111.2, 102.0 98.8, 104.4 86.5 C 108.2 68.2, 115.6 52.0, 125.6 39.0 Z" fill="#181c2e" opacity="0.64"/>
                <!-- 4. Sculpted curved inner-right shadow flank tucked strictly INSIDE the main hair contour (ZERO cheek bleed!) -->
                <path d="M 112.4 72.5 C 109.4 85.5, 109.4 103.5, 110.6 122.8 C 112.2 137.2, 118.0 149.2, 128.4 159.8 C 121.2 148.8, 115.6 136.4, 113.2 122.0 C 111.6 104.2, 111.6 86.5, 113.2 74.5 Z" fill="#181c2e" opacity="0.64"/>
                <!-- Cheek Wisp A (图2 upper cheek sweep): airy razor-fine crescent flaring horizontally across the cheek -->
                <path d="M 112.6 90.2
                         C 116.4 103.2, 124.4 113.4, 138.2 119.4
                         C 126.4 115.4, 118.4 107.2, 112.2 96.2 Z"
                      fill="#23283d"/>
                <!-- Cheek Wisp B (图2 lower jawline filament): longer, steeper ultra-thin S-filament hugging the jaw with a delicate skin gap -->
                <path d="M 114.2 102.2
                         C 120.0 114.0, 125.4 127.4, 128.4 140.2
                         C 129.4 144.4, 130.0 147.6, 130.6 150.0
                         C 129.4 147.2, 128.4 144.0, 127.0 139.8
                         C 123.6 127.4, 118.4 114.6, 113.2 105.4 Z"
                      fill="#21263a"/>

                <!-- 2 iconic muted cool slate-blue curved highlight blades strictly in UPPER hair above ear & bangs (ZERO neon purple, ZERO blue stripe on cheek lock!) -->
                <path d="M 84 78 C 88 58, 96 43, 110 33 C 101 47, 94 61, 89 78 Z" fill="#3d518a" opacity="0.92"/>
                <path d="M 121.5 62.5 C 131.5 57.5, 141.0 50.5, 149.5 42.0 C 144.2 51.5, 136.0 58.8, 125.5 63.2 Z" fill="#425694" opacity="0.90"/>

                <!-- Soft curved dark parting creases radiating organically from true 1:1 crown whorl (162, 24) -->
                <path d="M 108 40 C 126 23, 145 18, 161 23 C 146 23, 129 31, 114 46 Z" fill="#171b2b" opacity="0.54"/>
                <path d="M 134 52 C 146 39, 155 31, 162 24 C 158 37, 150 51, 140 64 Z" fill="#171b2b" opacity="0.44"/>
                <path d="M 162 24 C 169 40, 169 58, 161 74 C 165 58, 165 42, 160 26 Z" fill="#171b2b" opacity="0.42"/>

                <!-- Sleek glowing crimson-coral inner parting slit terminating cleanly at the dark-hair temple vertex (176.0, 67.2) — ZERO dangling tip on bare forehead! -->
                <path d="M 163.5 26.0 C 173.8 39.5, 178.0 54.0, 176.0 67.2 C 176.2 54.5, 171.6 40.5, 161.2 28.0 Z" fill="#ff4c50" opacity="0.94"/>
                </g>
              </g>

              <!-- 3F. EXACT 1:1 SLEEK SLATE-NAVY BROWS-OVER-HAIR -->
              <g class="c3-brows" transform="translate(0, 0)">
                <g transform="translate(0, 3.4)">
                <path d="M 117.5 70.0
                         C 129.8 68.8, 143.0 71.4, 153.5 78.2
                         C 154.0 79.0, 153.6 80.1, 152.5 80.2
                         C 142.4 73.8, 129.8 71.0, 117.5 71.2 Z"
                      fill="#2b2e44" opacity="0.95"/>
                <path d="M 167.3 86.6
                         C 171.6 85.4, 175.4 87.0, 177.2 91.6
                         C 176.9 92.4, 176.0 92.6, 175.4 92.0
                         C 173.4 88.6, 170.6 87.4, 167.3 87.8 Z"
                      fill="#2b2e44" opacity="0.95"/>
                </g>
              </g>

              <g class="c3-spark" opacity="0" transform="translate(178, 134)">
                <path d="M 0 -7 L 1.8 -1.8 L 7 0 L 1.8 1.8 L 0 7 L -1.8 1.8 L -7 0 L -1.8 -1.8 Z" fill="#ffe66d"/>
              </g>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return {
        tx: 0, ty: 0, headRot: 0, hairRot: 0, hairSkew: 0,
        earRot: 0, fxX: 0, fxY: 0, bangX: 0, bangY: 0, bangRot: 0,
      };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.c3-root'),
        hairBack: host.querySelector('.c3-hair-back'),
        hairNeck: host.querySelector('.c3-hair-front-neck'),
        head: host.querySelector('.c3-head'),
        earring: host.querySelector('.c3-earring'),
        face: host.querySelector('.c3-face'),
        bangs: host.querySelector('.c3-bangs'),
        brows: host.querySelector('.c3-brows'),
        eyesOpen: host.querySelector('.c3-eyes-open'),
        irisL: host.querySelector('.c3-iris-l'),
        irisR: host.querySelector('.c3-iris-r'),
        eyesThink: host.querySelector('.c3-eyes-think'),
        thinkIrisL: host.querySelector('.c3-think-irisl'),
        thinkIrisR: host.querySelector('.c3-think-irisr'),
        eyesBlink: host.querySelector('.c3-eyes-blink'),
        eyesHappy: host.querySelector('.c3-eyes-happy'),
        eyesOops: host.querySelector('.c3-eyes-oops'),
        mouthNorm: host.querySelector('.c3-mouth-norm'),
        mouthHappy: host.querySelector('.c3-mouth-happy'),
        mouthThink: host.querySelector('.c3-mouth-think'),
        mouthCoding: host.querySelector('.c3-mouth-coding'),
        mouthOops: host.querySelector('.c3-mouth-oops'),
        spark: host.querySelector('.c3-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));
      const breeze = Math.sin(t * 2.1) + Math.sin(t * 3.7) * 0.35;

      let tTx = mx * 0.9;
      let tTy = Math.sin(t * 1.8) * 0.85 + my * 0.55;
      let tHeadRot = mx * 1.75 + Math.sin(t * 1.5) * 0.65 + pokeWave * 3.0;
      let tHairRot = tHeadRot * 0.90 + breeze * 0.72 + pokeWave * 0.9;
      let tHairSkew = breeze * 0.42;
      let tEarRot = -tHeadRot * 1.45 + Math.sin(t * 2.1 - 0.9) * 4.8 + pokeWave * 13;
      let tFxX = mx * 0.72;
      let tFxY = my * 0.42;
      let tBangX = mx * 0.32;
      let tBangY = my * 0.16;
      let tBangRot = breeze * 0.45 + mx * 0.18;

      if (st === 'thinking') {
        // #08-inspired graceful upward-thinking head tilt (hairBack + hairNeck + head + bangs unified 1:1, ZERO separation!)
        tHeadRot = -5.4 + Math.sin(t * 1.35) * 1.4;
        tTy = -1.2 + Math.sin(t * 1.5) * 1.0;
        tFxX = 0.9 + Math.sin(t * 1.2) * 0.35;
        tFxY = -0.9;
        tBangX = 0;
        tBangY = 0;
        tHairRot = tHeadRot + Math.sin(t * 1.6) * 0.65;
        tBangRot = Math.sin(t * 1.6) * 0.35;
        tEarRot = -tHeadRot * 1.25 + Math.sin(t * 1.8 - 0.6) * 4.2;
      } else if (st === 'coding') {
        // Focused lean-in coding posture: snappy typing-cadence nod, code-scanning gaze, hair bounce & ">" earring swing!
        const beat = Math.abs(Math.sin(t * 6.4));
        tTx = 2.0 + Math.sin(t * 3.2) * 1.8;
        tTy = 1.6 + beat * 4.2;
        tHeadRot = 5.2 + Math.sin(t * 6.4) * 3.0;
        tFxX = 1.0 + Math.sin(t * 3.2) * 0.75;
        tFxY = 1.1 + beat * 0.65;
        tBangX = 0;
        tBangY = 0;
        tHairRot = tHeadRot + Math.sin(t * 6.4 - 0.5) * 2.0;
        tHairSkew = Math.sin(t * 6.4 - 0.4) * 2.2;
        tBangRot = Math.sin(t * 6.4 - 0.3) * 1.8;
        tEarRot = -tHeadRot * 1.4 + Math.sin(t * 6.4 - 0.55) * 24.0;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 4.8));
        tTy = -hop * 2.2;
        tHeadRot = -1.4 + hop * 2.1;
        tHairRot = tHeadRot * 0.92 + Math.sin(t * 4.8) * 1.0;
        tBangRot = Math.sin(t * 4.8) * 0.50;
        tEarRot = Math.sin(t * 5.2 - 0.7) * 9.0;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 28) * 1.5;
        tTx = sh;
        tHeadRot = -1.5 + sh * 0.75;
        tHairRot = tHeadRot * 0.95;
        tBangRot = -sh * 0.25;
        tEarRot = -sh * 3.6;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 15 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.hairRot += (tHairRot - s.hairRot) * k;
      s.hairSkew += (tHairSkew - s.hairSkew) * k;
      s.earRot += (tEarRot - s.earRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;
      s.bangX += (tBangX - s.bangX) * k; s.bangY += (tBangY - s.bangY) * k;
      s.bangRot += (tBangRot - s.bangRot) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.1) > 3.96);
      const browLift = st === 'oops' ? -1.15 : st === 'done' ? -0.8 : st === 'thinking' ? -1.35 : (st === 'coding' ? (1.7 + Math.sin(t * 6.4) * 0.35) : 0);
      const scanPh = (t * 0.92) % 1;
      const codeScanX = scanPh < 0.82 ? (-2.0 + (scanPh / 0.82) * 4.1) : (2.1 - ((scanPh - 0.82) / 0.18) * 4.1);
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)})`);
        const hairXf = `translate(110, 134) rotate(${s.hairRot.toFixed(2)}) skewX(${s.hairSkew.toFixed(2)}) translate(-110, -134)`;
        r.hairBack.setAttribute('transform', hairXf);
        if (r.hairNeck) r.hairNeck.setAttribute('transform', hairXf);
        r.head.setAttribute('transform', `translate(110, 134) rotate(${s.headRot.toFixed(2)}) translate(-110, -134)`);
        r.earring.setAttribute('transform', `translate(84.5, 107.0) rotate(${s.earRot.toFixed(2)}) translate(-84.5, -107.0)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.bangs.setAttribute('transform', `translate(${s.bangX.toFixed(2)}, ${s.bangY.toFixed(2)}) translate(136, 22) rotate(${s.bangRot.toFixed(2)}) translate(-136, -22)`);
        if (r.brows) r.brows.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${(s.fxY + browLift).toFixed(2)})`);
        const isThink = (st === 'thinking') && !isBlink;
        r.eyesOpen.setAttribute('opacity',  (st !== 'done' && st !== 'oops' && !isThink && !isBlink) ? '1' : '0');
        r.eyesThink.setAttribute('opacity', isThink ? '1' : '0');
        const igx = st === 'coding' ? codeScanX : (s.fxX * 0.45);
        const igy = st === 'coding' ? (1.45 + Math.sin(t * 6.4) * 0.30) : (s.fxY * 0.35);
        r.irisL.setAttribute('transform', `translate(${(128.5 + igx).toFixed(2)}, ${(89.0 + igy).toFixed(2)}) rotate(12)`);
        r.irisR.setAttribute('transform', `translate(${(163.0 + igx * 0.55).toFixed(2)}, ${(104.0 + igy * 0.80).toFixed(2)}) rotate(30)`);
        const tgx = Math.sin(t * 1.6) * 0.9;
        r.thinkIrisL.setAttribute('transform', `translate(${(131.4 + tgx).toFixed(2)}, 87.6) rotate(12)`);
        r.thinkIrisR.setAttribute('transform', `translate(${(164.6 + tgx * 0.55).toFixed(2)}, 102.6) rotate(30)`);
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity',  st === 'oops' ? '1' : '0');
        r.mouthNorm.setAttribute('opacity',  (st !== 'done' && st !== 'oops' && st !== 'thinking' && st !== 'coding') ? '1' : '0');
        r.mouthThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        if (r.mouthCoding) r.mouthCoding.setAttribute('opacity', st === 'coding' ? '1' : '0');
        r.mouthHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mouthOops.setAttribute('opacity',  st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#c9183e" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#ffffff" stroke="#c9183e" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(36, 44) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(168, 144) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'leo',
    no: '#01',
    clientAvatarIndex: 1,
    name: 'Leo',
    sub: '暖奶黄底 · 蓬松棕红短发 · 细圆框眼镜 · 深蓝开衫',
    refUri: '',
    copy: {
      idle:     '扶稳圆框眼镜，温和笑着随时待命',
      thinking: '微微眯眼镜片泛光，灵感正在飞速串联…',
      coding:   '镜片微光一闪，专注梳理逻辑与代码！',
      done:     '俏皮眨眼微笑收工，整套方案条理清晰 ✨',
      oops:     '哎呀眼镜滑歪了一点，立刻重新校准！',
    },
    bubble: {
      idle:     '嗨～我是 Leo，有什么复杂问题想一起拆解吗？',
      thinking: '让我顺一遍上下文，很快给你清晰结论…',
      coding:   '思路通了，正在把细节一条条写稳！',
      done:     '搞定啦，重点和步骤都帮你整理清爽了 ✨',
      oops:     '稍等我扶一下眼镜，这处小异常马上修好！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <!-- Exact 1:1 warm creamy apricot backdrop (#fce3c3 -> #fde0b8 -> #fed9a4) -->
          <linearGradient id="leo-bg-${uid}" x1="0.15" y1="0" x2="0.85" y2="1">
            <stop offset="0%" stop-color="#fce3c3"/>
            <stop offset="55%" stop-color="#fde0b8"/>
            <stop offset="100%" stop-color="#fed9a4"/>
          </linearGradient>
          <linearGradient id="leo-skin-${uid}" x1="0.22" y1="0.08" x2="0.80" y2="0.95">
            <stop offset="0%" stop-color="#fff0e4"/>
            <stop offset="58%" stop-color="#fedcc6"/>
            <stop offset="100%" stop-color="#f7cab3"/>
          </linearGradient>
          <linearGradient id="leo-neck-${uid}" x1="0.25" y1="0.05" x2="0.75" y2="0.95">
            <stop offset="0%" stop-color="#fad2bc"/>
            <stop offset="48%" stop-color="#fedcc6"/>
            <stop offset="100%" stop-color="#ffe7d6"/>
          </linearGradient>
          <linearGradient id="leo-hair-${uid}" x1="0.15" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#ad5944"/>
            <stop offset="48%" stop-color="#96493a"/>
            <stop offset="100%" stop-color="#76362c"/>
          </linearGradient>
          <linearGradient id="leo-hair-mid-${uid}" x1="0.1" y1="0.1" x2="0.9" y2="0.9">
            <stop offset="0%" stop-color="#ba654e"/>
            <stop offset="52%" stop-color="#9e4e3e"/>
            <stop offset="100%" stop-color="#803b31"/>
          </linearGradient>
          <linearGradient id="leo-hair-dk-${uid}" x1="0.2" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#7c3a30"/>
            <stop offset="55%" stop-color="#642c26"/>
            <stop offset="100%" stop-color="#4e211e"/>
          </linearGradient>
          <!-- #00-style 5-stop luminous chestnut -> amber -> glowing honey-gold iris gradient -->
          <linearGradient id="leo-iris-${uid}" x1="0.45" y1="0" x2="0.55" y2="1">
            <stop offset="0%" stop-color="#3f1a11"/>
            <stop offset="30%" stop-color="#733317"/>
            <stop offset="56%" stop-color="#c46b1d"/>
            <stop offset="78%" stop-color="#f5b836"/>
            <stop offset="100%" stop-color="#ffe672"/>
          </linearGradient>
          <linearGradient id="leo-lip-${uid}" x1="0.3" y1="0" x2="0.6" y2="1">
            <stop offset="0%" stop-color="#ea8b79"/>
            <stop offset="55%" stop-color="#f4a18f"/>
            <stop offset="100%" stop-color="#f9bfb0"/>
          </linearGradient>
          <linearGradient id="leo-lip-line-${uid}" x1="0" y1="0.7" x2="1" y2="0.2">
            <stop offset="0%" stop-color="#4c231e"/>
            <stop offset="16%" stop-color="#a84e41"/>
            <stop offset="48%" stop-color="#ca6251"/>
            <stop offset="80%" stop-color="#9e483c"/>
            <stop offset="100%" stop-color="#4f241f"/>
          </linearGradient>
          <linearGradient id="leo-coat-${uid}" x1="0.12" y1="0" x2="0.88" y2="1">
            <stop offset="0%" stop-color="#374060"/>
            <stop offset="52%" stop-color="#2c3350"/>
            <stop offset="100%" stop-color="#22273f"/>
          </linearGradient>
          <linearGradient id="leo-placket-${uid}" x1="0" y1="0" x2="1" y2="0.2">
            <stop offset="0%" stop-color="#3b4466"/>
            <stop offset="50%" stop-color="#2f3654"/>
            <stop offset="100%" stop-color="#252b44"/>
          </linearGradient>
          <radialGradient id="leo-blush-${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#f69484" stop-opacity="0.42"/>
            <stop offset="100%" stop-color="#f69484" stop-opacity="0"/>
          </radialGradient>
          <clipPath id="leo-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <!-- Exact 1:1 macro-measured sclera clips (left: 61..78.5 x 91.5..103.3, right: 96..120.2 x 76.2..89.6) -->
          <clipPath id="leo-eyel-${uid}">
            <path d="M 60.4 97.6 C 61.6 92.6, 66.8 90.2, 72.4 90.8 C 76.0 91.2, 78.4 93.4, 78.6 96.8 C 78.2 99.6, 74.6 102.6, 69.0 103.3 C 64.6 103.6, 61.4 101.2, 60.4 97.6 Z"/>
          </clipPath>
          <clipPath id="leo-eyer-${uid}">
            <path d="M 96.0 88.2 C 98.0 80.2, 105.0 75.4, 113.2 75.8 C 117.2 76.2, 119.8 77.6, 120.4 79.4 C 119.6 83.6, 114.6 87.8, 106.8 89.4 C 101.6 90.0, 97.6 89.4, 96.0 88.2 Z"/>
          </clipPath>
          <!-- Half-lidded analytical thinking sclera clips (~34% lowered for sharp clever look, not sleepy!) -->
          <clipPath id="leo-think-eyel-${uid}">
            <path d="M 60.4 97.6 C 64.2 93.4, 71.8 91.8, 78.6 95.4 C 78.2 99.6, 74.6 102.6, 69.0 103.3 C 64.6 103.6, 61.4 101.2, 60.4 97.6 Z"/>
          </clipPath>
          <clipPath id="leo-think-eyer-${uid}">
            <path d="M 96.0 88.2 C 101.6 81.4, 111.4 77.8, 120.4 79.4 C 119.6 83.8, 114.6 87.8, 106.8 89.4 C 101.6 90.0, 97.6 89.4, 96.0 88.2 Z"/>
          </clipPath>
          <!-- Round glasses lens clips for sweeping anime thinking reflection -->
          <clipPath id="leo-lens-l-${uid}">
            <ellipse cx="66.2" cy="100.3" rx="14.9" ry="14.3" transform="rotate(-18 66.2 100.3)"/>
          </clipPath>
          <clipPath id="leo-lens-r-${uid}">
            <ellipse cx="106.8" cy="87.3" rx="16.2" ry="15.5" transform="rotate(-18 106.8 87.3)"/>
          </clipPath>
        </defs>

        <g clip-path="url(#leo-clip-${uid})">
          <rect width="200" height="200" fill="url(#leo-bg-${uid})"/>

          <g class="leo-root" transform="translate(0, 0)">
            <!-- LAYER 1: VOLUMINOUS AIRY FEATHERED BACK HAIR + VIVID SKY-BLUE LEFT & CORAL-SALMON RIGHT RIMS -->
            <g class="leo-hair-back" transform="translate(104, 138) rotate(0) translate(-104, -138)">
              <!-- FLOATING AIRY SKY-BLUE OUTER LEFT STRANDS (1:1 Ref: peeking outside main bob with airy gaps!) -->
              <path d="M 78 4.5 C 57 9.5, 42 20, 38 35 C 43 26, 54 16, 74 8.5 Z" fill="#32c5ff"/>
              <path d="M 60 22 C 39 32, 23 47, 17 65 C 23 53, 35 40, 56 28 Z" fill="#2cc2ff"/>
              <path d="M 41 44 C 21 61, 9.5 79, 10.5 99 C 14 85, 24 68, 41 52 Z" fill="#28bfff"/>
              <path d="M 33 82 C 18 98, 15 114, 24 127 C 20 115, 23 101, 35 88 Z" fill="#32c5ff"/>

              <!-- FLOATING AIRY CORAL-SALMON OUTER RIGHT STRANDS (1:1 Ref: 3 bouncy S-waves!) -->
              <path d="M 105 7.5 C 127 8, 147 16, 157 34 C 159 38, 159 42, 157 45 C 153 33, 145 23, 134 16.5 C 124 11.5, 114 9.5, 105 9.5 Z" fill="#ff7060"/>
              <path d="M 149 34 C 166 41, 178 52, 180.5 66 C 181 70, 179.5 73.5, 177 75 C 176 64, 170 54, 161 46 C 155 41, 149 38, 145 36 Z" fill="#ff6b5b"/>
              <path d="M 164 64 C 181 71, 191.5 82, 190 93 C 189 98, 186 101, 182 101.5 C 185 95, 184 87, 179 80 C 174 74, 168 70, 161 67 Z" fill="#ff6a5a"/>
              <path d="M 176 93 C 183 103, 180 116, 168 126 C 163 130, 157 134, 150 137 C 160 128, 170 117, 172 106 C 173 100, 173 96, 171 93 Z" fill="#ff7060"/>
              <path d="M 157 121 C 156 130, 149 138, 140 143 C 147 136, 152 129, 154 122 Z" fill="#ff7866"/>

              <!-- Solid crown parting bridge so backdrop never peeks through top crown -->
              <ellipse cx="96" cy="20" rx="11" ry="8" fill="#7d3a30"/>
              <!-- Deep under-hair shadow base behind neck & jaw (TRIMMED HIGH so bottom tips flare outward with crisp air gaps!) -->
              <path d="M 44 82 C 38 100, 48 118, 62 128 C 72 135, 86 139, 98 138 C 116 139, 134 134, 148 122 C 162 110, 170 94, 164 74 C 156 50, 135 28, 98 24 C 63 22, 48 52, 44 82 Z"
                    fill="url(#leo-hair-dk-${uid})"/>

              <!-- EXACT 2-UNIT GRID OUTWARD-FLICKED POINTED BOTTOM HAIR TIPS (外翻尖角，绝非圆滚滚内扣!) -->
              <!-- Left Tip L1: Outer-left curved wing with sky-blue rim flaring cleanly out-right to (62, 138) -->
              <path d="M 42 106 C 37 119, 41 131, 51 136 C 55 138.2, 60 138.8, 63.5 137.8 C 56 135.5, 50.5 129.5, 49.5 119.5 C 49 113.5, 50 108, 52 103 Z"
                    fill="#873e33"/>
              <!-- Left Tip L2: Drops below cheek & FLICKS OUTWARD LEFT to sharp pointed tip (61.5, 144.8)! -->
              <path d="M 60 120 C 62 131, 63 139, 61.5 144.8 C 66.5 142.2, 69.5 136.5, 69.5 127.5 L 66 118 Z"
                    fill="#7d382e"/>
              <!-- Left Tip L3: Drops below jaw & FLICKS OUTWARD LEFT to crisp pointed tip (67.2, 148.2)! -->
              <path d="M 68 126 C 71 136, 70.5 143.5, 67.2 148.2 C 73.5 146.5, 77.5 141.0, 77.5 132.0 L 73 124 Z"
                    fill="#72332a"/>
              <!-- Left Tip L4: ICONIC S-CURVE OUTWARD-LEFTWARD FLICK right above blue shoulder to (78.2, 152.2)! -->
              <path d="M 80 132 C 83.5 141.5, 82.8 148.0, 78.2 152.2 C 84.8 151.8, 89.2 147.0, 89.0 137.5 L 85 130 Z"
                    fill="#652c24"/>
              <!-- Left Tip L5: Small crisp inner nape tip beside left neck (96.0, 150.2) -->
              <path d="M 88 136 C 89.5 144.5, 92.2 149.2, 96.2 150.2 C 95.8 146.0, 95.8 141.2, 95.2 136.5 Z"
                    fill="#592620"/>

              <!-- Right Tip R1: OUTWARD-RIGHTWARD coral-rimmed flick below ear to sharp tip (157.5, 138.2)! -->
              <path d="M 149 116 C 147.5 126.5, 150.5 134.0, 157.5 138.2 C 151.5 138.5, 146.0 135.2, 143.2 128.5 C 141.5 124.2, 142.0 119.5, 144.5 115.0 Z"
                    fill="#8c4135"/>
              <path d="M 152.0 118.0 C 149.8 126.8, 151.5 133.8, 157.5 138.2 C 153.5 134.5, 152.0 128.0, 153.8 119.5 Z"
                    fill="#ff7261"/>
              <!-- Right Tip R2: OUTWARD-RIGHTWARD coral-rimmed lower flick to sharp tip (144.0, 146.2)! -->
              <path d="M 139.5 126 C 137.5 135.5, 139.2 142.5, 144.2 146.2 C 139.0 146.5, 135.2 142.8, 134.2 136.0 C 133.6 132.0, 134.6 128.0, 136.5 124.5 Z"
                    fill="#78362c"/>
              <path d="M 140.2 128.5 C 138.4 136.5, 139.8 142.8, 144.2 146.2 C 141.2 142.5, 140.2 136.5, 141.6 129.5 Z"
                    fill="#ff7563"/>
              <!-- Right Tip R3: Crisp inner-nape downward flick beside right neck to (135.8, 149.2) -->
              <path d="M 134.0 132 C 132.8 140.5, 133.4 146.5, 135.8 149.2 C 132.5 147.8, 131.0 143.5, 131.2 136.5 Z"
                    fill="#5d2822"/>

              <!-- MAIN FLUFFY LAYERED LEFT OUTER BOB VOLUME (lifted cleanly above outward-flicked bottom tips!) -->
              <path d="M 96 14
                       C 88 2.5, 72 5, 59 15
                       C 47 24, 37 36, 29 49
                       C 21 62, 16 76, 15 90
                       C 19 80, 26 69, 34 61
                       C 24 76, 19 92, 21 108
                       C 22 116, 27 123, 35 126
                       C 30.5 118, 31.5 108, 38.5 97
                       C 38.5 110, 44 121, 55 128
                       C 61 131, 66 130, 69 125
                       C 64 118, 62 108, 66 94
                       L 94 50 Z"
                    fill="url(#leo-hair-${uid})" stroke="#642d25" stroke-width="0.7" stroke-linejoin="round"/>
              <!-- Left mid-outer billowing curl reaching x=14..18 at y=76..98 -->
              <path d="M 62 22 C 44 32, 28 48, 20 66 C 15 78, 15 90, 19 100 C 20 88, 26 75, 36 62 C 46 49, 57 37, 70 28 Z"
                    fill="url(#leo-hair-mid-${uid})" stroke="#682f27" stroke-width="0.65"/>
              <!-- Left lower bouncy outward tail -->
              <path d="M 48 56 C 32 71, 21 88, 22 107 C 23 116, 28 123, 36 127 C 31.5 118, 33.5 105, 42.5 92 C 50.5 79, 56 68, 60 57 Z"
                    fill="#95483a" stroke="#642d25" stroke-width="0.65"/>
              <!-- LUMINOUS ON-TOP SKY-BLUE RIM LIGHT RIBBONS ALONG OUTER LEFT FOLDS (1:1 Ref!) -->
              <path d="M 64 17 C 50 26, 38 38, 31 52 C 37 42, 48 30, 64 21 Z" fill="#46ccff" opacity="0.92"/>
              <path d="M 42 46 C 30 61, 23 76, 22 92 C 25 79, 32 64, 44 50 Z" fill="#3ec9ff" opacity="0.90"/>
              <path d="M 39.2 112 C 38.2 122, 42.5 131.5, 52.0 136.5 C 46.2 130.5, 42.8 122.0, 42.5 113.0 Z" fill="#38c7ff" opacity="0.95"/>

              <!-- MAIN FLUFFY LAYERED RIGHT OUTER BOB VOLUME (3 distinct bouncy S-waves, trimmed cleanly above outward R1/R2!) -->
              <!-- Wave 1: Upper-right puffy dome -->
              <path d="M 96 14
                       C 108 6.5, 130 10, 145 21
                       C 155 29, 161 40, 162 51
                       C 153 41, 140 33, 124 28
                       L 98 26 Z"
                    fill="url(#leo-hair-${uid})" stroke="#642d25" stroke-width="0.7" stroke-linejoin="round"/>
              <!-- Wave 2: Plump mid-right billow -->
              <path d="M 108 18
                       C 131 20, 152 31, 167 46
                       C 176 55, 179 65, 176 74
                       C 170 65, 159 56, 145 48
                       C 132 41, 118 33, 104 24 Z"
                    fill="url(#leo-hair-mid-${uid})" stroke="#662e26" stroke-width="0.68" stroke-linejoin="round"/>
              <!-- Wave 3: Far-right fluffy flicked wing (sweeping cleanly into outward lower tips!) -->
              <path d="M 126 43
                       C 148 52, 169 65, 182 79
                       C 188 86, 189 92, 185 98
                       C 183 89, 175 82, 164 76
                       C 174 86, 177 98, 171 110
                       C 165 120, 155 127, 144 130
                       C 152 121, 156 111, 154 100
                       C 151 86, 142 73, 128 60 Z"
                    fill="url(#leo-hair-${uid})" stroke="#642d25" stroke-width="0.7" stroke-linejoin="round"/>
              <!-- Right lower bouncy curl curving into outward-flicking R1 -->
              <path d="M 150 76 C 165 88, 170 103, 161 118 C 156 126, 148 131, 140 133 C 149 125, 155 115, 156 104 C 157 93, 155 84, 148 78 Z"
                    fill="#94473a" stroke="#622c24" stroke-width="0.65"/>
              <!-- LUMINOUS ON-TOP CORAL-SALMON RIM HIGHLIGHTS ON RIGHT WAVES -->
              <path d="M 128 14 C 142 20, 153 31, 158 44 C 151 33, 140 23, 126 17 Z" fill="#ff7664" opacity="0.72"/>
              <path d="M 142 36 C 158 44, 170 55, 175 68 C 167 57, 156 46, 140 40 Z" fill="#f7735f" opacity="0.72"/>
              <path d="M 156 66 C 171 75, 181 86, 182 97 C 176 87, 167 77, 154 70 Z" fill="#f7735f" opacity="0.70"/>
              <path d="M 164 100 C 167 110, 161 121, 150 129 C 158 120, 163 110, 162 101 Z" fill="#f77965" opacity="0.68"/>

              <!-- Top airy crown flyaways & parting silhouette -->
              <path d="M 96 14 C 93 5, 86 1.5, 76 3.5 C 84 5, 90 9, 93 15 Z" fill="#a65441"/>
              <path d="M 101 13 C 103 6, 99 1.5, 91 1.5 C 96 4, 99 8, 98 14 Z" fill="#9a4b3c"/>
              <path d="M 104 14 C 113 7, 127 7, 138 13 C 126 10, 114 11, 106 16 Z" fill="#af5c47"/>

              <!-- Warm sunlit sienna highlight ribbons across crown & mid hair -->
              <path d="M 74 16 C 56 26, 41 42, 32 61 C 41 46, 55 31, 74 21 Z" fill="#c97659" opacity="0.58"/>
              <path d="M 114 19 C 134 25, 150 38, 161 55 C 148 42, 133 31, 114 24 Z" fill="#ca775a" opacity="0.55"/>
            </g>

            <!-- LAYER 2: SLENDER NECK, CHIN SHADOW, CREAM INNER TEE & DEEP NAVY CARDIGAN WITH CURVED ROLLED COLLAR -->
            <g class="leo-body">
              <!-- Neck base (clean lineless anime shading — exact 2-unit grid coordinates!) -->
              <path d="M 96.0 137 L 96.6 153 C 96.2 158.5, 92.0 162.0, 86.0 165.0 L 86 204 L 150 204 L 146 165 C 138 162, 134.5 157, 132.5 148 C 130.8 139, 131.5 125, 133.5 113 Z"
                    fill="url(#leo-neck-${uid})"/>
              <!-- Layer A: Broad sculpted warm coral-salmon cast chin shadow on neck (exact 2-unit grid: belly at 105.5, 157.8!) -->
              <path d="M 95.8 138.2
                       L 96.6 152.2
                       C 98.8 155.8, 102.5 157.8, 105.8 157.8
                       C 109.2 157.6, 112.6 154.0, 116.8 146.5
                       C 122.4 136.8, 128.4 125.0, 133.2 112.2
                       L 124.0 124.0
                       L 103.2 140.4 Z"
                    fill="#e49686" opacity="0.92"/>
              <!-- Layer B: Sculpted deep warm chocolate-umber under-chin occlusion wedge (thickest 3.2px under pointed chin, tapering cleanly to 0!) -->
              <path d="M 95.8 138.4
                       C 99.2 142.2, 102.0 143.6, 104.2 143.5
                       C 107.2 143.2, 111.0 139.6, 116.2 134.0
                       C 118.4 131.6, 120.2 129.4, 121.6 127.2
                       C 116.6 132.2, 110.8 136.8, 106.4 139.2
                       C 104.6 140.1, 103.8 140.4, 103.2 140.4
                       C 101.2 140.2, 98.6 139.4, 95.8 138.4 Z"
                    fill="#6e4036" opacity="0.94"/>
              <!-- SCULPTED COLOR-BLOCK COLLARBONES (ZERO wire lines — exact 2-unit grid shapes!) -->
              <!-- Left collarbone sculpted tapered warm coral-peach shadow block (91.5,166.8 -> razor point 112.2,179.2!) -->
              <path d="M 91.5 166.8
                       C 98.8 168.8, 106.4 172.0, 112.2 179.2
                       C 106.4 175.4, 99.0 172.0, 92.0 170.0 Z"
                    fill="#eba392" opacity="0.88"/>
              <!-- Unified right cylindrical neck shadow + right collar shadow + right collarbone sculpted color block (1:1 Image 2!) -->
              <path d="M 131.6 124.0
                       C 130.4 138.0, 130.2 152.5, 131.6 164.0
                       C 132.2 168.2, 133.6 170.8, 135.2 172.2
                       C 129.6 173.4, 125.0 175.4, 121.0 180.0
                       C 126.4 177.2, 132.8 175.8, 140.2 175.5
                       L 145.4 175.4
                       L 144.2 167.0
                       C 139.2 163.5, 135.8 159.5, 134.2 152.5
                       C 132.8 143.0, 132.8 133.0, 133.4 123.0 Z"
                    fill="#eea896" opacity="0.88"/>
              <!-- Subtle deeper collarbone crest accent tucked along right collarbone ridge -->
              <path d="M 121.4 179.6 C 126.4 176.0, 132.2 174.2, 141.0 173.8 C 134.2 175.4, 127.8 176.8, 121.4 179.6 Z"
                    fill="#e29382" opacity="0.62"/>

              <!-- Cream crew-neck inner tee inside V-neck -->
              <path d="M 92 176 Q 118 193 145 178 L 145 204 L 92 204 Z" fill="#f6ede3"/>
              <path d="M 93 179 Q 118 195 144 180" fill="none" stroke="#dfd0c2" stroke-width="1.6" stroke-linecap="round"/>
              <path d="M 94 184 Q 118 199 143 185" fill="none" stroke="#eadcd0" stroke-width="1.5" stroke-linecap="round"/>

              <!-- Deep navy ribbed V-neck cardigan — LEFT shoulder & body WITH ROUNDED CURVED COLLAR TAB -->
              <path d="M 10 204
                       C 14 188, 21 171, 31 158
                       C 39 149, 50 147.5, 62 150
                       C 68 151.5, 73 153.5, 77 155
                       C 82 153.2, 88.5 152.8, 93.8 154.5
                       C 96.2 155.4, 96.2 157.8, 94.0 159.5
                       C 92.2 160.8, 91.0 161.8, 90.8 164.0
                       C 92.2 177.5, 96.8 191.5, 102 204 Z"
                    fill="url(#leo-coat-${uid})"/>
              <!-- Vivid sky-blue rim highlight hugging ENTIRE left cardigan shoulder -->
              <path d="M 10.5 202 C 14.5 186, 22 169, 32 157 C 40 148, 51 147, 65 150 C 53 149.5, 43 151, 36 159 C 26 170, 19 187, 15 202 Z"
                    fill="#34c5ff"/>
              <path d="M 52 168 C 61 178, 65 190, 67 204" fill="none" stroke="#1e243a" stroke-width="1.4" opacity="0.65"/>
              <path d="M 41 180 C 46 188, 49 196, 51 204" fill="none" stroke="#1e243a" stroke-width="1.1" opacity="0.45"/>
              <!-- Left ribbed V-neck placket WITH CURVED ROLLED NECK COLLAR LIP -->
              <path d="M 75.5 155.0
                       C 81.5 153.2, 88.5 152.8, 93.8 154.5
                       C 96.2 155.4, 96.2 157.8, 94.0 159.5
                       C 92.2 160.8, 91.2 162.0, 91.2 164.2
                       C 92.8 177.5, 97.2 191.5, 102.0 204
                       L 87.0 204
                       C 83.2 188.5, 79.2 172.0, 75.5 155.0 Z"
                    fill="url(#leo-placket-${uid})"/>
              <path d="M 77.0 155.2 C 82.5 153.6, 88.8 153.4, 93.6 155.0" fill="none" stroke="#515c84" stroke-width="1.0" stroke-linecap="round" opacity="0.65"/>
              <path d="M 75.5 155.0 C 79.2 172.0, 83.2 188.5, 87.0 204" fill="none" stroke="#1e243a" stroke-width="1.35"/>
              <path d="M 94.0 159.5 C 91.8 161.2, 91.2 162.5, 91.2 164.5 C 92.8 177.5, 97.2 191.5, 102.0 204" fill="none" stroke="#1c2136" stroke-width="1.35"/>
              <g stroke="#20263d" stroke-width="1.15" stroke-linecap="round" opacity="0.78">
                <path d="M 78.2 159.2 Q 85.0 158.2 91.8 159.5" fill="none"/>
                <line x1="79.0" y1="164.5" x2="91.5" y2="165.8"/>
                <line x1="80.2" y1="170" x2="92.8" y2="171.4"/>
                <line x1="81.5" y1="175.5" x2="94.2" y2="177.0"/>
                <line x1="82.8" y1="181" x2="95.6" y2="182.5"/>
                <line x1="84.2" y1="186.5" x2="97.2" y2="188.0"/>
                <line x1="85.5" y1="192" x2="98.8" y2="193.5"/>
                <line x1="86.8" y1="197.5" x2="100.4" y2="199.0"/>
              </g>

              <!-- Deep navy ribbed V-neck cardigan — RIGHT shoulder & body WITH SOFT CONCAVE NECK COLLAR CURVE -->
              <path d="M 137 204
                       C 141 190, 144.2 178.5, 144.0 172.0
                       C 143.8 168.0, 140.2 164.5, 136.0 162.2
                       C 134.8 161.4, 135.2 159.8, 137.4 159.8
                       C 143.2 159.8, 149.8 161.4, 155.8 163.8
                       C 165.0 167.2, 173.5 170.5, 180.5 175.0
                       C 188.0 180.5, 192.0 190.5, 194 204 Z"
                    fill="url(#leo-coat-${uid})"/>
              <!-- Vivid coral-salmon rim highlight hugging right cardigan shoulder -->
              <path d="M 155 163.5 C 169 167, 181 173.5, 188 182.5 C 192 188.5, 193.5 195, 194 203 L 189.5 203 C 188.5 196, 186.5 189, 182.5 183 C 177 175.5, 167 170, 153 165.5 Z"
                    fill="#ff6e5e"/>
              <!-- Right ribbed V-neck placket wrapping smoothly around right side of neck -->
              <path d="M 136.0 162.2
                       C 134.8 161.4, 135.2 159.8, 137.4 159.8
                       C 143.2 159.8, 149.8 161.4, 155.8 163.8
                       C 157.8 166.0, 158.2 169.5, 157.2 174.5
                       L 151.0 204
                       L 137.0 204
                       C 141.0 190, 144.2 178.5, 144.0 172.0
                       C 143.8 168.0, 140.2 164.5, 136.0 162.2 Z"
                    fill="url(#leo-placket-${uid})"/>
              <path d="M 137.4 160.4 C 143.2 160.5, 149.2 162.0, 154.8 164.2" fill="none" stroke="#515c84" stroke-width="1.0" stroke-linecap="round" opacity="0.65"/>
              <path d="M 136.0 162.2 C 140.2 164.5, 143.8 168.0, 144.0 172.0 C 144.2 178.5, 141.0 190.0, 137.0 204" fill="none" stroke="#1c2136" stroke-width="1.35"/>
              <path d="M 155.8 163.8 C 157.8 166.0, 158.2 169.5, 157.2 174.5 L 151.0 204" fill="none" stroke="#1e243a" stroke-width="1.35"/>
              <g stroke="#20263d" stroke-width="1.15" stroke-linecap="round" opacity="0.78">
                <path d="M 141.0 164.8 Q 147.8 164.8 155.2 167.2" fill="none"/>
                <line x1="143.6" y1="171.2" x2="156.2" y2="173.4"/>
                <line x1="143.2" y1="177.0" x2="155.2" y2="179.2"/>
                <line x1="142.2" y1="182.8" x2="154.2" y2="185.0"/>
                <line x1="141.0" y1="188.5" x2="153.0" y2="190.6"/>
                <line x1="139.8" y1="194.2" x2="151.8" y2="196.2"/>
                <line x1="138.6" y1="199.6" x2="150.6" y2="201.6"/>
              </g>
            </g>

            <!-- LAYER 2B: BELOW-EAR NAPE HAIR LOCKS OVERLAPPING ONTO RIGHT SIDE OF NECK (1:1 Image 1 & 3!) -->
            <g class="leo-hair-neck" transform="translate(104, 138) rotate(0) translate(-104, -138)">
              <!-- Upper curved lock sweeping from behind lower right ear across right neck skin to sharp tip (126.5, 129.5) -->
              <path d="M 150.5 116.0
                       C 145.5 123.5, 138.8 128.5, 131.5 129.8
                       C 129.2 130.2, 127.5 130.0, 126.2 129.2
                       C 130.2 132.6, 136.0 133.5, 142.2 130.6
                       C 147.2 128.2, 151.0 123.5, 153.2 117.8 Z"
                    fill="#8c4235"/>
              <!-- Subtle warm sunlit top highlight & darker companion edge on overlapping lock 1 -->
              <path d="M 149.2 118.2 C 144.8 124.2, 138.8 128.4, 131.8 129.8 C 136.8 130.0, 142.5 127.6, 147.6 122.2 Z"
                    fill="#a85543" opacity="0.72"/>
              <path d="M 142.0 121.0 C 138.2 125.2, 133.8 127.2, 129.5 126.8 C 133.2 128.5, 137.8 127.5, 141.8 124.0 Z"
                    fill="#6c3128" opacity="0.82"/>
              <!-- Lower curved lock sweeping across right neck edge to sharp delicate tip (125.8, 141.2) -->
              <path d="M 141.0 127.2
                       C 138.2 133.5, 134.2 138.2, 129.2 140.5
                       C 127.8 141.1, 126.6 141.4, 125.6 141.2
                       C 129.2 142.6, 133.8 141.6, 137.6 138.0
                       C 140.4 135.2, 142.2 131.5, 143.0 127.8 Z"
                    fill="#78362c"/>
            </g>

            <!-- LAYER 3: HEAD GROUP (EXACT -20.5° TILTED FACE, EAR, SWINGING EARRING, EYES, BANGS, GLASSES) -->
            <g class="leo-head" transform="translate(104, 138) rotate(0) translate(-104, -138)">
              <!-- Exposed right ear -->
              <path d="M 134 81 C 139 74.5, 149 75, 152.5 82.5 C 155 88.5, 150.5 99, 143 104.5 C 139 107, 135 105.5, 133 102 Z"
                    fill="url(#leo-skin-${uid})" stroke="#7c4f44" stroke-width="1.05" stroke-linejoin="round"/>
              <path d="M 136 86 C 141 80, 148 80.5, 148.5 86 C 149 90.5, 145 96, 140 99 C 137 98, 136 93, 139 90 C 141.5 88, 144.5 88.5, 144 92"
                    fill="#eaaea0" opacity="0.62"/>
              <path d="M 137.5 85 C 141.5 80.5, 147.5 81, 148.2 86" fill="none" stroke="#9e675a" stroke-width="0.9" stroke-linecap="round"/>
              <path d="M 138.5 91.5 C 141.5 92, 143 95, 140.5 98" fill="none" stroke="#9e675a" stroke-width="0.85" stroke-linecap="round"/>

              <!-- Swinging faceted gold diamond earring -->
              <g class="leo-earring" transform="translate(140.8, 102.6) rotate(0) translate(-140.8, -102.6)">
                <circle cx="140.8" cy="102.8" r="1.65" fill="#fbd75f" stroke="#855a20" stroke-width="0.7"/>
                <line x1="140.8" y1="104.4" x2="140.8" y2="105.6" stroke="#855a20" stroke-width="0.8"/>
                <polygon points="140.8,105.3 137.0,111.4 140.8,110.8" fill="#ffed8c"/>
                <polygon points="140.8,105.3 144.6,111.4 140.8,110.8" fill="#f3c040"/>
                <polygon points="137.0,111.4 140.8,117.7 140.8,110.8" fill="#dda02b"/>
                <polygon points="144.6,111.4 140.8,117.7 140.8,110.8" fill="#b7781c"/>
                <polygon points="140.8,105.3 144.6,111.4 140.8,117.7 137.0,111.4" fill="none" stroke="#7c521c" stroke-width="0.72" stroke-linejoin="round"/>
              </g>

              <!-- Exact 1:1 -20.5° face silhouette: FULL SOFT CHEEKS tapering into CRISP DELICATE POINTED V-CHIN (103.2, 140.4), lineless cel-shaded! -->
              <path d="M 79 44
                       C 99 42, 122 52, 134 74
                       C 136.2 85, 135.4 96.5, 133.2 107.2
                       C 130.4 117.5, 124.8 125.6, 116.4 132.6
                       C 111.2 136.8, 106.6 139.4, 103.2 140.4
                       C 98.8 139.8, 91.6 137.2, 82.8 133.0
                       C 73.6 128.4, 66.8 122.0, 62.6 113.2
                       C 59.6 106.0, 58.0 96.5, 59.0 85.0
                       C 60.2 70.0, 69.0 48.0, 79 44 Z"
                    fill="url(#leo-skin-${uid})"/>
              <!-- Subtle warm-peach lower-cheek & jaw plane transition (NO single black outline summarizing the chin shadow!) -->
              <path d="M 61.8 109.5 C 65.2 120.2, 72.4 127.8, 83.2 133.0 C 91.8 137.0, 98.8 139.6, 103.2 140.2 C 97.6 138.6, 89.2 134.8, 80.2 129.6 C 71.2 124.2, 65.0 117.4, 61.8 109.5 Z"
                    fill="#f4c2ae" opacity="0.28"/>
              <!-- Ultra-delicate warm-terracotta micro edge strictly where skin meets hair/ear (fading out cleanly at chin shadow!) -->
              <path d="M 61.2 109.5 C 65.0 119.5, 71.5 127.0, 81.8 132.4 C 87.2 135.2, 92.0 137.2, 95.8 138.6"
                    fill="none" stroke="#9e6456" stroke-width="0.62" stroke-linecap="round" opacity="0.48"/>
              <path d="M 121.4 127.6 C 127.6 121.2, 131.6 113.5, 133.4 106.0 C 134.2 102.5, 134.6 99.5, 134.6 97.0"
                    fill="none" stroke="#b37566" stroke-width="0.62" stroke-linecap="round" opacity="0.45"/>
              <!-- Soft hair cast shadows along forehead & temples -->
              <path d="M 79 44 C 92 43, 106 49, 118 60 C 107 52, 95 49, 82 51 Z" fill="#efc1ad" opacity="0.58"/>
              <path d="M 124 68 C 132 78, 134 92, 131 106 C 130 92, 127 80, 121 71 Z" fill="#efb9a4" opacity="0.45"/>

              <!-- FACE FEATURES GROUP (2.5D parallax) -->
              <g class="leo-face" transform="translate(0, 0)">
                <!-- Soft warm peach cheek blush glows + 3 delicate diagonal hatches per cheek -->
                <ellipse cx="69.5" cy="110.0" rx="9.5" ry="5.5" transform="rotate(-19 69.5 110.0)" fill="url(#leo-blush-${uid})"/>
                <ellipse cx="112.5" cy="95.0" rx="10.5" ry="6.0" transform="rotate(-19 112.5 95.0)" fill="url(#leo-blush-${uid})"/>
                <g stroke="#ea9184" stroke-width="1.0" stroke-linecap="round" opacity="0.68">
                  <line x1="65.2" y1="112.6" x2="67.0" y2="108.6"/>
                  <line x1="68.8" y1="111.7" x2="70.6" y2="107.7"/>
                  <line x1="72.4" y1="110.7" x2="74.2" y2="106.7"/>
                  <line x1="108.4" y1="97.4" x2="110.2" y2="93.4"/>
                  <line x1="112.0" y1="96.3" x2="113.8" y2="92.3"/>
                  <line x1="115.6" y1="95.2" x2="117.4" y2="91.2"/>
                </g>

                <!-- EYEBROWS (slender, graceful, smoothly tapered dark auburn arcs, individually rigged!) -->
                <g class="leo-brows" transform="translate(0, 0)">
                  <path class="leo-brow-l" d="M 55.2 84.6 C 60.5 80.0, 66.8 78.2, 72.8 78.6 C 67.2 79.4, 61.5 81.5, 55.8 85.0 Z" fill="#5b2d24"/>
                  <path class="leo-brow-r" d="M 84.8 70.4 C 93.4 63.6, 105.8 61.4, 117.6 64.4 C 106.2 62.8, 94.4 65.0, 85.5 71.3 Z" fill="#5b2d24"/>
                </g>

                <!-- EYES OPEN (#00 CLEAN LUMINOUS VECTOR EXPRESSION x LEO 1:1 EXACT MACRO SIZE!) -->
                <g class="leo-eyes-open" opacity="1">
                  <!-- LEFT EYE (exact macro sclera: 60.4..78.6 x 90.8..103.3!) -->
                  <path d="M 60.4 97.6 C 61.6 92.6, 66.8 90.2, 72.4 90.8 C 76.0 91.2, 78.4 93.4, 78.6 96.8 C 78.2 99.6, 74.6 102.6, 69.0 103.3 C 64.6 103.6, 61.4 101.2, 60.4 97.6 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#leo-eyel-${uid})">
                    <!-- #00-style airy subtle lavender-cool upper sclera cast shadow -->
                    <path d="M 59.0 92.5 L 80.5 89.5 L 79.5 94.8 C 73.2 92.0, 66.4 92.8, 60.4 96.8 Z" fill="#dfd7e8" opacity="0.38"/>
                    <!-- #00-style luminous jewel iris (exact macro center 72.6, 96.4, rx=6.2, ry=6.5!) -->
                    <g class="leo-irisl" transform="translate(0, 0)">
                      <g transform="translate(70.1, 96.8) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="6.2" ry="6.5" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.72"/>
                        <!-- Deep velvety upper iris shadow arc -->
                        <path d="M -6.2 -1.2 C -4.0 -6.4, 4.0 -6.4, 6.2 -1.2 C 3.4 -2.2, -3.4 -2.2, -6.2 -1.2 Z" fill="#3a170f" opacity="0.72"/>
                        <!-- #00-style two-layer luminous butter-yellow lower glow dome -->
                        <ellipse cx="0.0" cy="3.1" rx="4.5" ry="2.75" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="3.8" rx="3.0" ry="1.65" fill="#ffea85" opacity="0.88"/>
                        <!-- Rich warm mahogany-espresso pupil (centered directly at camera!) -->
                        <ellipse cx="0.0" cy="-0.1" rx="2.35" ry="2.55" fill="#421c18"/>
                        <!-- Crisp proportionate starry catchlights (1:1 macro top-center + left-rim bite!) -->
                        <circle cx="1.2" cy="-2.8" r="1.45" fill="#ffffff"/>
                        <circle cx="-4.7" cy="-0.5" r="0.92" fill="#ffffff" opacity="0.94"/>
                        <circle cx="-3.2" cy="-3.2" r="0.52" fill="#ffffff" opacity="0.92"/>
                        <ellipse cx="3.8" cy="2.0" rx="0.82" ry="0.45" transform="rotate(-12 3.8 2.0)" fill="#fff8d0" opacity="0.88"/>
                      </g>
                    </g>
                  </g>
                  <!-- #00-style soft coral-rose double eyelid crease -->
                  <path d="M 59.8 90.2 C 64.8 86.2, 72.2 85.4, 78.2 89.2 L 77.6 90.4 C 72.2 87.2, 65.4 87.6, 60.2 91.0 Z"
                        fill="#f4a0a2" opacity="0.40"/>
                  <path d="M 60.0 90.2 C 65.0 86.4, 72.2 85.6, 78.0 89.2" fill="none" stroke="#d97a7e" stroke-width="0.82" stroke-linecap="round" opacity="0.85"/>
                  <!-- #00-style warm crimson-mahogany lash underside glow -->
                  <path d="M 56.2 94.0 C 60.4 90.8, 67.6 88.0, 74.6 89.4 C 77.4 90.2, 79.0 92.6, 79.2 95.6 C 77.6 92.8, 74.4 91.2, 69.8 91.2 C 65.2 91.4, 61.6 94.2, 60.6 98.0 C 59.6 96.4, 58.2 95.0, 56.2 94.0 Z"
                        fill="#862a22" opacity="0.62"/>
                  <!-- Velvety sculpted thick dark-espresso upper lash ribbon (exact macro thickness 2.8px + sleek outer flick!) -->
                  <path d="M 59.8 97.6
                           C 59.2 95.8, 58.0 94.8, 55.6 93.8
                           C 57.6 93.4, 59.2 92.8, 60.4 92.0
                           L 58.6 90.6
                           C 60.8 90.6, 62.6 90.2, 64.4 89.6
                           C 68.4 88.2, 73.2 88.2, 76.6 90.6
                           C 78.2 91.8, 79.0 93.6, 79.2 95.8
                           C 77.8 93.0, 74.6 91.0, 70.4 91.0
                           C 65.8 91.0, 62.0 93.4, 60.8 97.6 Z"
                        fill="#2b1617"/>
                  <!-- #00-style clean dark-mahogany lower eyelid line + 2 delicate micro lower-lash ticks -->
                  <path d="M 61.8 100.8 C 65.2 103.6, 70.8 103.8, 75.4 101.2 C 71.2 104.2, 65.2 104.2, 61.8 101.4 Z"
                        fill="#66302a" opacity="0.88"/>
                  <g fill="#6a322c" opacity="0.78">
                    <path d="M 63.4 102.2 L 62.4 103.4 L 64.4 102.8 Z"/>
                    <path d="M 66.2 103.2 L 65.6 104.4 L 67.2 103.4 Z"/>
                  </g>

                  <!-- RIGHT EYE (exact macro sclera: 96.0..120.4 x 75.8..89.6!) -->
                  <path d="M 96.0 88.2 C 98.0 80.2, 105.0 75.4, 113.2 75.8 C 117.2 76.2, 119.8 77.6, 120.4 79.4 C 119.6 83.6, 114.6 87.8, 106.8 89.4 C 101.6 90.0, 97.6 89.4, 96.0 88.2 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#leo-eyer-${uid})">
                    <!-- #00-style airy subtle lavender-cool upper sclera cast shadow -->
                    <path d="M 94.5 84.0 L 122.0 74.2 L 121.0 79.8 C 113.8 76.6, 104.8 78.2, 96.6 86.2 Z" fill="#dfd7e8" opacity="0.38"/>
                    <!-- #00-style luminous jewel iris (exact macro center 110.4, 82.0, rx=6.7, ry=7.0!) -->
                    <g class="leo-irisr" transform="translate(0, 0)">
                      <g transform="translate(108.2, 82.4) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="6.7" ry="7.0" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.72"/>
                        <!-- Deep velvety upper iris shadow arc -->
                        <path d="M -6.7 -1.3 C -4.3 -6.9, 4.3 -6.9, 6.7 -1.3 C 3.6 -2.4, -3.6 -2.4, -6.7 -1.3 Z" fill="#3a170f" opacity="0.72"/>
                        <!-- #00-style two-layer luminous butter-yellow lower glow dome -->
                        <ellipse cx="0.0" cy="3.4" rx="4.9" ry="2.95" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="4.2" rx="3.25" ry="1.80" fill="#ffea85" opacity="0.88"/>
                        <!-- Rich warm mahogany-espresso pupil (centered directly at camera!) -->
                        <ellipse cx="0.0" cy="-0.1" rx="2.55" ry="2.75" fill="#421c18"/>
                        <!-- Crisp proportionate starry catchlights (1:1 macro top-center + left-rim bite!) -->
                        <circle cx="1.4" cy="-3.0" r="1.55" fill="#ffffff"/>
                        <circle cx="-5.1" cy="-0.5" r="0.96" fill="#ffffff" opacity="0.94"/>
                        <circle cx="-3.4" cy="-3.4" r="0.56" fill="#ffffff" opacity="0.92"/>
                        <ellipse cx="4.1" cy="2.2" rx="0.88" ry="0.48" transform="rotate(-12 4.1 2.2)" fill="#fff8d0" opacity="0.88"/>
                      </g>
                    </g>
                  </g>
                  <!-- #00-style soft coral-rose double eyelid crease -->
                  <path d="M 96.6 80.2 C 102.4 72.8, 111.8 70.2, 119.4 72.4 L 118.8 73.6 C 111.8 71.8, 103.0 74.2, 97.2 81.2 Z"
                        fill="#f4a0a2" opacity="0.42"/>
                  <path d="M 96.8 80.2 C 102.6 73.0, 111.8 70.4, 119.2 72.4" fill="none" stroke="#d97a7e" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <!-- #00-style warm crimson-mahogany lash underside glow -->
                  <path d="M 95.4 87.6 C 97.8 78.6, 105.4 73.4, 114.6 73.8 C 118.6 74.2, 121.6 75.8, 123.6 75.4 C 122.2 77.6, 121.0 79.4, 120.2 80.6 C 119.4 78.2, 116.4 76.2, 111.6 76.2 C 104.8 76.2, 99.0 80.4, 96.4 88.2 Z"
                        fill="#862a22" opacity="0.62"/>
                  <!-- Velvety sculpted thick dark-espresso upper lash ribbon (exact macro thickness 3.0px + graceful integrated wings!) -->
                  <path d="M 95.2 87.8
                           C 96.8 80.4, 101.6 75.4, 107.6 73.6
                           C 110.2 72.8, 112.8 72.6, 115.2 73.0
                           L 116.8 71.6
                           C 116.8 72.6, 117.2 73.2, 118.2 73.6
                           L 121.8 72.2
                           C 120.8 73.8, 120.4 74.6, 121.2 75.2
                           L 124.2 74.8
                           C 122.8 76.4, 121.6 78.0, 120.4 80.0
                           C 119.4 77.8, 116.6 76.0, 112.4 76.0
                           C 105.6 76.0, 99.6 80.0, 96.4 88.0 Z"
                        fill="#2b1617"/>
                  <!-- #00-style clean dark-mahogany lower eyelid line + delicate micro lower-lash ticks -->
                  <path d="M 103.5 89.6 C 110.5 89.2, 116.4 86.2, 120.0 81.2 C 116.8 86.8, 110.8 89.8, 103.5 90.0 Z"
                        fill="#66302a" opacity="0.88"/>
                  <g fill="#6a322c" opacity="0.78">
                    <path d="M 117.2 84.8 L 118.4 85.6 L 116.4 85.8 Z"/>
                    <path d="M 114.2 87.2 L 115.2 88.2 L 113.2 87.8 Z"/>
                  </g>
                </g>

                <!-- EYES THINKING (sharp ~34% half-lidded analytical gaze — seamless skin tone + shifting amber irises!) -->
                <g class="leo-eyes-think" opacity="0">
                  <!-- Left sharp half-lidded eye -->
                  <path d="M 60.4 97.6 C 64.2 93.4, 71.8 91.8, 78.6 95.4 C 78.2 99.6, 74.6 102.6, 69.0 103.3 C 64.6 103.6, 61.4 101.2, 60.4 97.6 Z" fill="#ffffff"/>
                  <g clip-path="url(#leo-think-eyel-${uid})">
                    <path d="M 59.0 92.2 L 80.5 90.0 L 79.5 95.8 C 73.2 93.2, 66.4 94.0, 60.4 97.4 Z" fill="#dcd3e6" opacity="0.44"/>
                    <g class="leo-think-irisl" transform="translate(0, 0)">
                      <g transform="translate(70.0, 96.8) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="6.1" ry="6.4" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.72"/>
                        <path d="M -6.1 -1.1 C -3.9 -6.2, 3.9 -6.2, 6.1 -1.1 C 3.3 -2.1, -3.3 -2.1, -6.1 -1.1 Z" fill="#3a170f" opacity="0.75"/>
                        <ellipse cx="0.0" cy="3.1" rx="4.4" ry="2.7" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="3.7" rx="2.9" ry="1.6" fill="#ffea85" opacity="0.90"/>
                        <ellipse cx="0.0" cy="0.0" rx="2.25" ry="2.45" fill="#421c18"/>
                        <circle cx="1.2" cy="-2.4" r="1.40" fill="#ffffff"/>
                        <circle cx="-4.4" cy="-0.2" r="0.86" fill="#ffffff" opacity="0.94"/>
                      </g>
                    </g>
                  </g>
                  <!-- Seamless double-eyelid crease (zero dark skin patch!) -->
                  <path d="M 60.4 91.6 C 65.4 88.2, 72.4 87.4, 78.2 90.4" fill="none" stroke="#d97a7e" stroke-width="0.82" stroke-linecap="round" opacity="0.85"/>
                  <!-- Sleek calm narrowed espresso upper lash -->
                  <path d="M 57.4 95.8 C 62.8 92.4, 71.8 90.4, 79.2 95.0 C 78.8 96.2, 78.0 96.8, 77.2 96.4 C 71.2 92.8, 64.0 94.0, 60.2 97.8 Z" fill="#2b1617"/>
                  <path d="M 61.8 100.8 C 65.2 103.6, 70.8 103.8, 75.4 101.2 C 71.2 104.2, 65.2 104.2, 61.8 101.4 Z" fill="#66302a" opacity="0.88"/>

                  <!-- Right sharp half-lidded eye -->
                  <path d="M 96.0 88.2 C 101.6 81.4, 111.4 77.8, 120.4 79.4 C 119.6 83.8, 114.6 87.8, 106.8 89.4 C 101.6 90.0, 97.6 89.4, 96.0 88.2 Z" fill="#ffffff"/>
                  <g clip-path="url(#leo-think-eyer-${uid})">
                    <path d="M 94.8 84.4 L 122.0 76.2 L 121.0 81.4 C 113.8 79.0, 104.8 81.2, 96.6 87.4 Z" fill="#dcd3e6" opacity="0.44"/>
                    <g class="leo-think-irisr" transform="translate(0, 0)">
                      <g transform="translate(108.0, 82.8) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="6.6" ry="6.9" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.72"/>
                        <path d="M -6.6 -1.2 C -4.2 -6.7, 4.2 -6.7, 6.6 -1.2 C 3.5 -2.3, -3.5 -2.3, -6.6 -1.2 Z" fill="#3a170f" opacity="0.75"/>
                        <ellipse cx="0.0" cy="3.3" rx="4.8" ry="2.9" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="4.0" rx="3.2" ry="1.75" fill="#ffea85" opacity="0.90"/>
                        <ellipse cx="0.0" cy="0.0" rx="2.45" ry="2.65" fill="#421c18"/>
                        <circle cx="1.35" cy="-2.6" r="1.50" fill="#ffffff"/>
                        <circle cx="-4.8" cy="-0.2" r="0.92" fill="#ffffff" opacity="0.94"/>
                      </g>
                    </g>
                  </g>
                  <!-- Seamless double-eyelid crease -->
                  <path d="M 97.0 80.6 C 103.0 74.8, 112.0 72.6, 119.6 74.6" fill="none" stroke="#d97a7e" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <!-- Sleek calm narrowed espresso upper lash with subtle outer wing -->
                  <path d="M 95.4 87.8 C 101.2 80.0, 111.6 76.0, 122.4 77.6 L 123.6 78.8 C 122.0 79.8, 121.0 80.2, 120.0 80.4 C 111.4 78.8, 102.2 81.8, 96.2 88.6 Z" fill="#2b1617"/>
                  <path d="M 103.5 89.6 C 110.5 89.2, 116.4 86.2, 120.0 81.2 C 116.8 86.8, 110.8 89.8, 103.5 90.0 Z" fill="#66302a" opacity="0.88"/>
                </g>

                <!-- EYES BLINK -->
                <g class="leo-eyes-blink" opacity="0">
                  <path d="M 60.5 98.2 Q 69.8 101.8 78.6 96.2" fill="none" stroke="#351916" stroke-width="2.4" stroke-linecap="round"/>
                  <path d="M 96.5 87.4 Q 108.5 89.8 120.5 79.8" fill="none" stroke="#351916" stroke-width="2.6" stroke-linecap="round"/>
                </g>

                <!-- EYES HAPPY (done — charming WINK: left amber eye sparkling open + right near eye winking in sculpted smile arc!) -->
                <g class="leo-eyes-happy" opacity="0">
                  <!-- Left eye: wide-open sparkling amber jewel eye meeting camera with warm smile -->
                  <path d="M 60.4 97.6 C 61.6 92.6, 66.8 90.2, 72.4 90.8 C 76.0 91.2, 78.4 93.4, 78.6 96.8 C 78.2 99.6, 74.6 102.6, 69.0 103.3 C 64.6 103.6, 61.4 101.2, 60.4 97.6 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#leo-eyel-${uid})">
                    <path d="M 59.0 92.5 L 80.5 89.5 L 79.5 94.8 C 73.2 92.0, 66.4 92.8, 60.4 96.8 Z" fill="#dfd7e8" opacity="0.34"/>
                    <g transform="translate(70.1, 96.6) rotate(-18)">
                      <ellipse cx="0" cy="0" rx="6.3" ry="6.6" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.65" stroke-opacity="0.72"/>
                      <path d="M -6.3 -1.3 C -4.0 -6.5, 4.0 -6.5, 6.3 -1.3 C 3.4 -2.3, -3.4 -2.3, -6.3 -1.3 Z" fill="#3a170f" opacity="0.70"/>
                      <ellipse cx="0.0" cy="3.2" rx="4.6" ry="2.8" fill="#f8c846" opacity="0.94"/>
                      <ellipse cx="0.0" cy="3.9" rx="3.1" ry="1.7" fill="#ffea85" opacity="0.92"/>
                      <ellipse cx="0.0" cy="-0.1" rx="2.35" ry="2.55" fill="#421c18"/>
                      <!-- Extra-bright cheerful starry catchlights for lively wink! -->
                      <circle cx="1.3" cy="-2.8" r="1.65" fill="#ffffff"/>
                      <circle cx="-4.6" cy="-0.4" r="1.05" fill="#ffffff" opacity="0.96"/>
                      <circle cx="-3.1" cy="-3.2" r="0.60" fill="#ffffff" opacity="0.94"/>
                      <ellipse cx="3.8" cy="2.1" rx="0.95" ry="0.52" transform="rotate(-12 3.8 2.1)" fill="#fff8d0" opacity="0.92"/>
                    </g>
                  </g>
                  <path d="M 60.0 90.2 C 65.0 86.4, 72.2 85.6, 78.0 89.2" fill="none" stroke="#d97a7e" stroke-width="0.82" stroke-linecap="round" opacity="0.85"/>
                  <path d="M 59.8 97.6 C 59.2 95.8, 58.0 94.8, 55.6 93.8 C 57.6 93.4, 59.2 92.8, 60.4 92.0 L 58.6 90.6 C 60.8 90.6, 62.6 90.2, 64.4 89.6 C 68.4 88.2, 73.2 88.2, 76.6 90.6 C 78.2 91.8, 79.0 93.6, 79.2 95.8 C 77.8 93.0, 74.6 91.0, 70.4 91.0 C 65.8 91.0, 62.0 93.4, 60.8 97.6 Z"
                        fill="#2b1617"/>
                  <path d="M 61.8 100.8 C 65.2 103.6, 70.8 103.8, 75.4 101.2 C 71.2 104.2, 65.2 104.2, 61.8 101.4 Z" fill="#66302a" opacity="0.88"/>

                  <!-- Right near eye: playful sculpted velvety winking crescent centered right on eye socket (96..121, y=82.5)! -->
                  <path d="M 97.4 81.2 C 103.2 75.0, 111.8 72.6, 119.2 74.8" fill="none" stroke="#d97a7e" stroke-width="0.86" stroke-linecap="round" opacity="0.84"/>
                  <path d="M 95.8 87.2
                           C 101.4 79.2, 111.2 76.2, 120.4 80.2
                           L 123.2 79.4
                           C 122.0 81.2, 120.8 82.0, 119.8 82.2
                           C 111.4 79.0, 102.6 81.6, 97.2 88.0
                           C 96.2 88.4, 95.4 87.8, 95.8 87.2 Z"
                        fill="#2b1617"/>
                  <path d="M 96.8 87.4 Q 108.0 78.2, 120.2 81.2" fill="none" stroke="#2b1617" stroke-width="1.9" stroke-linecap="round"/>
                </g>

                <!-- EYES OOPS (1:1 anime startled eyes — wide bright whites + shrunk trembling amber irises + crisp lashes, ZERO cartoon X!) -->
                <g class="leo-eyes-oops" opacity="0">
                  <!-- Left eye wide startled -->
                  <path d="M 60.4 97.6 C 61.6 92.4, 66.8 90.0, 72.4 90.6 C 76.2 91.0, 78.6 93.4, 78.8 96.8 C 78.4 100.0, 74.6 102.8, 69.0 103.5 C 64.4 103.8, 61.2 101.4, 60.4 97.6 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#leo-eyel-${uid})">
                    <path d="M 59.0 92.2 L 80.5 89.2 L 79.5 93.8 C 73.2 91.6, 66.4 92.4, 60.4 96.2 Z" fill="#dfd7e8" opacity="0.34"/>
                    <g class="leo-oops-irisl" transform="translate(0, 0)">
                      <g transform="translate(70.2, 96.8) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="4.2" ry="4.4" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.6" stroke-opacity="0.80"/>
                        <path d="M -4.2 -0.8 C -2.8 -4.3, 2.8 -4.3, 4.2 -0.8 C 2.2 -1.5, -2.2 -1.5, -4.2 -0.8 Z" fill="#3a170f" opacity="0.72"/>
                        <ellipse cx="0.0" cy="2.1" rx="2.9" ry="1.7" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="0.0" rx="1.55" ry="1.7" fill="#3a1714"/>
                        <circle cx="1.0" cy="-1.8" r="1.15" fill="#ffffff"/>
                        <circle cx="-2.8" cy="0.2" r="0.62" fill="#ffffff" opacity="0.92"/>
                      </g>
                    </g>
                  </g>
                  <path d="M 60.0 89.6 C 65.0 85.8, 72.2 85.0, 78.0 88.6" fill="none" stroke="#d97a7e" stroke-width="0.82" stroke-linecap="round" opacity="0.85"/>
                  <path d="M 59.8 97.6 C 59.2 95.8, 58.0 94.8, 55.6 93.8 C 57.6 93.4, 59.2 92.8, 60.4 92.0 L 58.6 90.6 C 60.8 90.6, 62.6 90.2, 64.4 89.6 C 68.4 88.2, 73.2 88.2, 76.6 90.6 C 78.2 91.8, 79.0 93.6, 79.2 95.8 C 77.8 93.0, 74.6 91.0, 70.4 91.0 C 65.8 91.0, 62.0 93.4, 60.8 97.6 Z"
                        fill="#2b1617"/>
                  <path d="M 61.8 100.8 C 65.2 103.6, 70.8 103.8, 75.4 101.2 C 71.2 104.2, 65.2 104.2, 61.8 101.4 Z" fill="#66302a" opacity="0.88"/>

                  <!-- Right eye wide startled -->
                  <path d="M 96.0 88.2 C 98.0 80.0, 105.0 75.2, 113.2 75.6 C 117.2 76.0, 119.8 77.6, 120.4 79.4 C 119.6 83.8, 114.6 88.0, 106.8 89.6 C 101.6 90.2, 97.6 89.6, 96.0 88.2 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#leo-eyer-${uid})">
                    <path d="M 94.5 83.6 L 122.0 73.8 L 121.0 79.0 C 113.8 76.0, 104.8 77.6, 96.6 85.6 Z" fill="#dfd7e8" opacity="0.34"/>
                    <g class="leo-oops-irisr" transform="translate(0, 0)">
                      <g transform="translate(108.4, 82.4) rotate(-18)">
                        <ellipse cx="0" cy="0" rx="4.5" ry="4.7" fill="url(#leo-iris-${uid})" stroke="#7d3626" stroke-width="0.6" stroke-opacity="0.80"/>
                        <path d="M -4.5 -0.9 C -3.0 -4.6, 3.0 -4.6, 4.5 -0.9 C 2.4 -1.6, -2.4 -1.6, -4.5 -0.9 Z" fill="#3a170f" opacity="0.72"/>
                        <ellipse cx="0.0" cy="2.2" rx="3.1" ry="1.8" fill="#f8c846" opacity="0.92"/>
                        <ellipse cx="0.0" cy="0.0" rx="1.65" ry="1.8" fill="#3a1714"/>
                        <circle cx="1.1" cy="-1.9" r="1.22" fill="#ffffff"/>
                        <circle cx="-3.0" cy="0.2" r="0.66" fill="#ffffff" opacity="0.92"/>
                      </g>
                    </g>
                  </g>
                  <path d="M 96.8 79.6 C 102.6 72.4, 111.8 69.8, 119.2 71.8" fill="none" stroke="#d97a7e" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <path d="M 95.2 87.8 C 96.8 80.4, 101.6 75.4, 107.6 73.6 C 110.2 72.8, 112.8 72.6, 115.2 73.0 L 116.8 71.6 C 116.8 72.6, 117.2 73.2, 118.2 73.6 L 121.8 72.2 C 120.8 73.8, 120.4 74.6, 121.2 75.2 L 124.2 74.8 C 122.8 76.4, 121.6 78.0, 120.4 80.0 C 119.4 77.8, 116.6 76.0, 112.4 76.0 C 105.6 76.0, 99.6 80.0, 96.4 88.0 Z"
                        fill="#2b1617"/>
                  <path d="M 103.5 89.6 C 110.5 89.2, 116.4 86.2, 120.0 81.2 C 116.8 86.8, 110.8 89.8, 103.5 90.0 Z" fill="#66302a" opacity="0.88"/>
                </g>

                <!-- DAINTY NOSE (with subtle translucent vertical nose-bridge highlight matching macro Ref!) -->
                <ellipse cx="83.6" cy="103.6" rx="0.72" ry="2.2" transform="rotate(-14 83.6 103.6)" fill="#fffbf7" opacity="0.82"/>
                <path d="M 85.4 103.2 C 84.5 105.8, 84.9 107.5, 86.5 108.8" fill="none" stroke="#c38778" stroke-width="0.88" stroke-linecap="round"/>
                <path d="M 85.6 104.4 C 87.1 105.6, 87.7 107.2, 86.6 108.6 C 85.6 107.5, 85.2 105.8, 85.6 104.4 Z" fill="#f1baa8" opacity="0.50"/>

                <!-- MOUTHS (1:1 MACRO RESTORED LIPS: plump translucent coral-peach lower lip, soft upper blush, color-graded smile crease & gloss highlight!) -->
                <g class="leo-m-norm" opacity="1">
                  <!-- Soft warm upper-lip blush warmth right along upper smile crease -->
                  <path d="M 89.2 119.8 C 95.6 118.2, 102.2 115.6, 107.6 112.4 C 102.6 116.4, 96.0 119.2, 89.2 120.2 Z"
                        fill="#e68978" opacity="0.52"/>
                  <!-- Full plump pillowy translucent coral-peach lower lip (macro bounds: x=89.0..107.0, y=114.0..123.0!) -->
                  <path d="M 89.0 120.3
                           C 90.0 122.2, 92.8 123.2, 96.6 122.5
                           C 101.0 121.6, 104.8 118.4, 107.0 114.0
                           C 101.8 117.0, 95.4 119.4, 89.0 120.3 Z"
                        fill="url(#leo-lip-${uid})" opacity="0.94"/>
                  <!-- Soft pale-cream lip sheen + crisp glossy highlight dot at macro (95.8, 120.4) -->
                  <path d="M 93.6 119.6 C 95.6 119.1, 97.6 118.4, 99.4 117.6" fill="none" stroke="#ffe4da" stroke-width="1.05" stroke-linecap="round" opacity="0.65"/>
                  <ellipse cx="95.8" cy="120.4" rx="1.25" ry="0.68" transform="rotate(-16 95.8 120.4)" fill="#fff2eb" opacity="0.88"/>
                  <!-- Color-graded delicate smile crease (dark espresso corners, soft warm coral-terracotta middle!) -->
                  <path d="M 87.4 120.3 C 91.5 120.0, 96.8 118.6, 102.2 116.2 C 105.0 114.9, 107.0 113.7, 108.4 112.5"
                        fill="none" stroke="url(#leo-lip-line-${uid})" stroke-width="1.22" stroke-linecap="round"/>
                  <!-- Subtle crisp dark corner accents matching macro (87.4..90.2) & upturned (105.8..108.4) -->
                  <path d="M 87.5 120.3 C 88.4 120.3, 89.2 120.2, 90.0 120.0" fill="none" stroke="#5d2b24" stroke-width="1.10" stroke-linecap="round"/>
                  <path d="M 105.6 114.6 C 106.8 113.8, 107.7 113.1, 108.4 112.4" fill="none" stroke="#50251f" stroke-width="1.15" stroke-linecap="round"/>
                </g>
                <g class="leo-m-think" opacity="0">
                  <!-- Soft pursed analytical mouth ('hmm...' slight upward-right tuck + warm peach lower lip cushion!) -->
                  <path d="M 92.2 119.5 C 94.8 121.4, 99.2 120.8, 103.8 117.6 C 100.2 118.4, 95.8 119.4, 92.2 119.5 Z" fill="url(#leo-lip-${uid})" opacity="0.90"/>
                  <ellipse cx="97.2" cy="119.6" rx="1.15" ry="0.55" transform="rotate(-16 97.2 119.6)" fill="#fff2eb" opacity="0.82"/>
                  <path d="M 91.2 119.4 C 95.2 118.8, 98.8 117.0, 102.0 116.4 C 103.6 116.1, 104.8 116.5, 105.6 117.0" fill="none" stroke="#6c342c" stroke-width="1.45" stroke-linecap="round"/>
                </g>
                <g class="leo-m-coding" opacity="0">
                  <path d="M 89.5 119.8 Q 98.5 118.4 107.5 113.8" fill="none" stroke="#784037" stroke-width="1.4" stroke-linecap="round"/>
                </g>
                <g class="leo-m-happy" opacity="0">
                  <path d="M 88.5 119.8 C 94.5 124.2, 105.0 120.6, 108.8 113.4 C 102.8 117.4, 94.8 119.6, 88.5 119.8 Z" fill="#e5786c" stroke="#784037" stroke-width="1.15" stroke-linejoin="round"/>
                </g>
                <g class="leo-m-oops" opacity="0">
                  <!-- Painterly flustered anime open mouth (soft curved arch + warm tongue tint + glossy lower lip rim!) -->
                  <path d="M 92.6 121.2 C 93.4 116.8, 97.6 114.6, 102.0 115.6 C 103.4 116.0, 104.2 117.4, 103.6 119.2 C 101.6 118.4, 96.4 119.6, 92.6 121.2 Z"
                        fill="#b84a45" stroke="#682d26" stroke-width="1.15" stroke-linejoin="round"/>
                  <path d="M 94.4 119.8 C 96.8 117.8, 100.2 117.2, 102.6 118.4 C 100.4 119.2, 97.2 119.8, 94.4 119.8 Z" fill="#eb8a82" opacity="0.88"/>
                  <path d="M 93.8 121.6 C 96.8 122.4, 100.4 121.4, 103.0 119.8 C 100.2 120.4, 96.8 121.0, 93.8 121.6 Z" fill="url(#leo-lip-${uid})" opacity="0.86"/>
                </g>
              </g>

              <!-- LAYER 4: FRONT FLUFFY LAYERED BANGS (UP-THEN-DOWN ARCHED CROWN ROOT + EXTRA-WIDE CURVED MAIN BANG TO BRIDGE!) -->
              <g class="leo-bangs" transform="translate(0, 0)">
                <!-- Deep arched inverted-U crown-parting root shadow cavity (soft curved hairline arch matching Ref, zero flat bottom!) -->
                <path d="M 84 44 C 84 31, 88.5 22, 95 21.5 C 101.5 22, 105.5 30, 106.5 41 C 102 38.5, 97.8 39.2, 94.6 42.5 C 93.2 40.5, 89.2 41.0, 84 44 Z"
                      fill="#54221c"/>
                <!-- Subtle dark root recess lines defining the upward lift on left & right of the parting -->
                <path d="M 94.5 23 C 91.5 28, 88.5 34, 86.5 41" fill="none" stroke="#461b16" stroke-width="1.0" stroke-linecap="round" opacity="0.75"/>
                <path d="M 96.5 24 C 100.0 29, 103.5 35, 106.0 42" fill="none" stroke="#461b16" stroke-width="0.95" stroke-linecap="round" opacity="0.70"/>

                <!-- Left crown-to-temple sweeping side-bangs (lifting UP from crown first, then cascading smoothly!) -->
                <path d="M 92 20
                         C 80 14, 62 24, 48 46
                         C 39 61, 36 81, 41 103
                         C 43.5 92, 46.5 80, 52.5 68
                         C 51.5 79, 51.5 92, 54.5 103
                         C 54.5 88, 57.5 73, 64 58
                         C 70 45, 79 31, 92 20 Z"
                      fill="url(#leo-hair-${uid})" stroke="#6b3128" stroke-width="0.60" stroke-linejoin="round"/>
                <!-- Delicate dark-auburn left inner framing strand beside left eye -->
                <path d="M 55 56 C 47 70, 46 86, 51 103 C 49 88, 51 74, 57 61 Z" fill="#77372d"/>

                <!-- ① SLENDER LEFT-TOP BRANCHING STRANDS (peeling cleanly off left belly of wide arched main bang over left brow!) -->
                <path d="M 60.5 49.0 C 56.2 59.0, 55.5 70.5, 58.8 80.8 C 60.0 84.8, 62.0 87.8, 64.2 89.2 C 61.8 83.2, 60.5 74.2, 61.5 64.2 C 62.2 57.2, 63.8 52.2, 65.5 48.2 Z"
                      fill="#9a4b3c" stroke="#6b3128" stroke-width="0.46"/>
                <path d="M 65.8 56.0 C 63.4 64.5, 63.8 73.2, 67.6 80.5 C 69.0 83.2, 70.8 85.2, 72.6 86.5 C 70.2 81.0, 68.5 73.5, 68.4 65.2 C 68.3 61.2, 68.8 58.2, 69.6 55.6 Z"
                      fill="#a2503f" stroke="#6b3128" stroke-width="0.44"/>

                <!-- ② MAIN CENTER BANG: ROOTS SPRING UPWARD FIRST (apex y=17.5!), EXTRA-WIDE PLUMP UPPER ARCH (x=57.5..92),
                     DEEPLY CURVED SWEEP TAPERING TO SHARP TIP RIGHT AT GLASSES BRIDGE CENTER (86.2, 91.6)! -->
                <path d="M 94.5 27.5
                         C 90.5 18.5, 81.5 16.0, 71.5 20.5
                         C 62.0 24.8, 56.8 36.2, 57.5 50.5
                         C 58.2 61.8, 63.5 72.5, 71.5 81.2
                         C 76.2 86.2, 81.2 89.6, 86.2 91.6
                         C 82.0 85.4, 78.6 76.8, 77.8 66.2
                         C 77.0 54.0, 80.5 41.0, 88.2 31.2
                         C 90.5 28.4, 92.8 27.5, 94.5 27.5 Z"
                      fill="url(#leo-hair-${uid})" stroke="#683027" stroke-width="0.54" stroke-linejoin="round"/>
                <!-- Luminous warm terracotta-sienna curved highlight along lower-left slope to glasses bridge -->
                <path d="M 65.8 57.5 C 68.4 68.5, 74.8 79.8, 84.4 89.4 C 77.4 78.4, 72.2 67.8, 69.2 57.0 Z"
                      fill="#df805c" opacity="0.90"/>
                <!-- Broad sunlit warm sheen arching UP & OVER the lifted upper root wave (accentuates up-then-down volume!) -->
                <path d="M 88.5 21.5 C 79.5 18.8, 69.2 24.0, 63.2 35.5 C 61.0 40.0, 60.0 45.2, 60.2 50.5 C 62.5 41.2, 68.5 31.5, 77.5 26.2 C 81.8 23.6, 85.5 22.4, 88.5 21.5 Z"
                      fill="#cd785a" opacity="0.62"/>
                <!-- Delicate root shadow tuck near upper-left of main bang separating it softly from side-bang -->
                <path d="M 73.5 23.5 C 66.2 29.5, 61.5 38.5, 60.2 48.5 C 62.5 39.5, 67.5 31.0, 75.5 24.8 Z"
                      fill="#6c3027" opacity="0.45"/>

                <!-- ③ CENTER-FOREHEAD STANDALONE STRAND (THICK TOP -> SHARP POINTED TIP, deeper C-curve & slightly shorter!) -->
                <path d="M 90.2 32.5
                         C 83.4 39.0, 78.4 48.0, 78.2 58.0
                         C 78.0 66.8, 81.2 75.2, 86.8 81.6
                         C 87.6 82.5, 88.4 83.2, 89.2 83.6
                         C 86.4 78.4, 84.4 71.8, 84.0 64.2
                         C 83.6 54.6, 85.6 44.8, 89.0 36.4
                         C 89.5 34.8, 89.9 33.5, 90.2 32.5 Z"
                      fill="#b55d49"/>
                <!-- Soft luminous warm salmon-peach highlight following the deeper, shorter C-curve -->
                <path d="M 89.2 34.4 C 83.4 41.0, 79.2 49.5, 79.0 59.0 C 78.8 64.8, 80.2 70.6, 82.8 75.6 C 81.4 69.5, 81.0 63.2, 81.8 56.8 C 82.8 48.8, 85.5 41.2, 89.2 34.4 Z"
                      fill="#de8268" opacity="0.82"/>

                <!-- Tiny central parting hair tuft peeking cleanly inside the lifted crown arch (1:1 zoomed Ref!) -->
                <path d="M 96.2 22.8 C 94.6 26.2, 93.8 29.8, 94.2 33.2 C 95.6 30.2, 97.4 27.6, 99.2 25.4 Z"
                      fill="#9e4e3e"/>

                <!-- LAYER 4B: RIGHT SIDEBURN LOCKS EMERGING UNDER RIGHT BANG AT UPPER-LEFT OF EAR & CURVING LEFTWARD (1:1 2-unit grid!) -->
                <!-- Companion lower-outer sideburn lock (behind main lock, curving smoothly LEFTWARD to 121.0, 118.2!) -->
                <path d="M 132.4 85.0
                         C 134.8 93.5, 134.4 103.5, 130.6 111.5
                         C 128.0 115.4, 124.6 117.6, 121.0 118.2
                         C 125.6 115.6, 129.0 111.4, 131.0 105.5
                         C 132.8 100.0, 133.0 93.2, 131.6 86.2 Z"
                      fill="#863f33"/>
                <!-- Main front sideburn lock (starts at upper-left of ear 122..133, y=77..80, curves DECISIVELY LEFTWARD to 118.8, 110.2!) -->
                <path d="M 122.4 77.5
                         C 125.2 84.5, 126.6 92.2, 125.8 98.8
                         C 125.0 104.2, 122.6 108.0, 118.8 110.2
                         C 124.4 109.2, 128.6 105.4, 130.6 99.2
                         C 132.6 93.0, 133.4 85.4, 133.0 78.2 Z"
                      fill="#9b4c3c"/>
                <!-- Subtle warm-terracotta sheen & under-bang root shadow on main leftward-curving sideburn -->
                <path d="M 124.8 84.5 C 126.8 91.5, 127.0 98.5, 123.6 105.2 C 126.2 99.5, 127.4 92.5, 126.6 84.5 Z"
                      fill="#ba624c" opacity="0.58"/>
                <path d="M 122.4 77.5 L 133.0 78.2 C 132.6 81.8, 131.6 84.6, 129.8 86.4 C 128.4 82.8, 125.8 80.2, 122.4 77.5 Z"
                      fill="#5f2922" opacity="0.72"/>
                <!-- Delicate micro wisp curving lightly across lower-front rim of right ear -->
                <path d="M 131.8 92.5 C 134.2 95.4, 136.6 97.2, 139.0 97.8 C 136.6 96.4, 134.4 94.2, 132.6 91.4 Z"
                      fill="#96493a"/>

                <!-- LAYER 4C: RIGHT SIDE-BANG FROM CROWN (SPRINGS UPWARD FIRST OVER 108,16 -> SWEEPS DOWN SMOOTHLY OVER TEMPLE & EAR TOP!) -->
                <path d="M 96.2 26.5
                         C 98.5 17.8, 108.2 14.5, 120.5 19.5
                         C 133.0 24.8, 144.2 35.8, 153.5 51.0
                         C 160.2 62.0, 164.5 74.5, 165.0 87.5
                         C 158.0 79.0, 148.8 73.2, 137.8 73.8
                         C 131.2 74.2, 125.8 76.2, 121.6 77.8
                         C 118.4 71.8, 112.8 64.5, 106.8 55.5
                         C 101.8 48.0, 98.6 39.5, 96.8 31.2 Z"
                      fill="url(#leo-hair-${uid})"/>
                <!-- Deep sculpted upward-arched crown fold & mid-bang diagonal crease shadows (reinforcing up-then-down volume!) -->
                <path d="M 98.2 26.0 C 102.5 20.5, 109.5 20.5, 118.2 26.8 C 126.2 32.5, 134.0 41.2, 141.0 51.5 C 132.0 41.2, 122.5 32.8, 113.5 27.6 C 107.2 24.0, 102.0 24.2, 98.2 26.0 Z"
                      fill="#5a2620" opacity="0.82"/>
                <path d="M 101.0 34.0 C 111.5 42.5, 124.0 54.5, 138.0 64.8 C 143.5 68.8, 148.5 71.2, 152.5 72.5 C 144.2 70.6, 134.5 66.2, 124.2 58.2 C 115.2 51.2, 107.5 42.8, 101.0 34.0 Z"
                      fill="#5d2721" opacity="0.78"/>
                <!-- Deep temple-to-ear underside shadow right behind glasses temple arm (gives crisp depth over ear top!) -->
                <path d="M 118.5 69.5 C 126.5 72.8, 135.5 74.0, 145.5 76.2 C 151.0 77.5, 155.5 80.5, 158.5 84.5 C 152.0 78.2, 143.5 75.5, 134.2 76.2 C 128.5 76.6, 123.8 77.6, 120.8 78.5 Z"
                      fill="#54221d" opacity="0.86"/>
                <!-- Delicate slender inner-edge eyebrow-skimming wisp peeling cleanly off right bang edge (106,56 -> 122,74!) -->
                <path d="M 105.5 54.0 C 110.2 62.5, 115.8 69.2, 122.2 74.0 C 117.2 67.5, 112.5 60.5, 108.5 52.8 Z"
                      fill="#a45240"/>
                <!-- Warm sunlit sienna sheen arching UP & OVER the lifted right crown wave -->
                <path d="M 100.5 20.5 C 110.2 16.2, 123.5 19.5, 135.5 29.8 C 141.5 35.0, 146.5 41.2, 150.2 47.8 C 143.5 39.2, 135.2 31.2, 125.0 25.5 C 116.5 20.8, 107.5 19.2, 100.5 20.5 Z"
                      fill="#cb7659" opacity="0.60"/>
                <path d="M 104.5 31.5 C 116.5 39.5, 129.0 50.8, 140.5 62.5 C 129.5 52.5, 117.2 42.2, 104.5 35.2 Z"
                      fill="#c47054" opacity="0.52"/>
                <!-- Subtle arched crown whorl flow line on left -->
                <path d="M 94.5 23.5 C 84.0 16.5, 70.0 21.0, 57.5 36.5" fill="none" stroke="#5d2822" stroke-width="0.88" stroke-linecap="round"/>
              </g>

              <!-- LAYER 5: ULTRA-FINE ANTIQUE-GOLD WIRE ROUND GLASSES (in front of bangs, 1:1 Ref!) -->
              <g class="leo-glasses" transform="translate(86, 93) rotate(0) translate(-86, -93)">
                <!-- Subtle translucent lens tint -->
                <ellipse cx="66.2" cy="100.3" rx="15.5" ry="14.9" transform="rotate(-18 66.2 100.3)" fill="#ffffff" opacity="0.08"/>
                <ellipse cx="106.8" cy="87.3" rx="16.8" ry="16.1" transform="rotate(-18 106.8 87.3)" fill="#ffffff" opacity="0.08"/>
                <!-- Subtle glass reflection glint -->
                <g class="leo-glint" opacity="0.45">
                  <path d="M 55.5 92.2 L 62.5 87.6" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" opacity="0.48"/>
                  <path d="M 96.0 77.8 L 103.5 73.2" stroke="#ffffff" stroke-width="1.7" stroke-linecap="round" opacity="0.48"/>
                </g>
                <!-- THINKING SIGNATURE: Clipped sweeping diagonal anime lens flash (high readability even at 28px/44px!) -->
                <g class="leo-lens-flash" opacity="0">
                  <g clip-path="url(#leo-lens-l-${uid})">
                    <ellipse class="leo-lens-glow-l" cx="66.2" cy="100.3" rx="15.5" ry="14.9" fill="#fffaf0" opacity="0.22"/>
                    <g class="leo-sweep-l" transform="translate(0, 0)">
                      <path d="M 52 124 L 74 74 L 82.5 77.5 L 60.5 127.5 Z" fill="#ffffff" opacity="0.86"/>
                      <path d="M 46 121 L 68 71 L 71.2 72.4 L 49.2 122.4 Z" fill="#fff3cf" opacity="0.72"/>
                    </g>
                  </g>
                  <g clip-path="url(#leo-lens-r-${uid})">
                    <ellipse class="leo-lens-glow-r" cx="106.8" cy="87.3" rx="16.8" ry="16.1" fill="#fffaf0" opacity="0.22"/>
                    <g class="leo-sweep-r" transform="translate(0, 0)">
                      <path d="M 92 112 L 116 60 L 125.0 63.8 L 101.0 115.8 Z" fill="#ffffff" opacity="0.88"/>
                      <path d="M 85.5 109 L 109.5 57 L 113.0 58.6 L 89.0 110.6 Z" fill="#fff3cf" opacity="0.74"/>
                    </g>
                  </g>
                </g>
                <!-- Tiny oval nose pads tucked inside inner rims -->
                <ellipse cx="80.6" cy="98.0" rx="1.15" ry="2.2" transform="rotate(-22 80.6 98.0)" fill="#fff5e6" fill-opacity="0.45" stroke="#927d57" stroke-width="0.72"/>
                <ellipse cx="92.5" cy="94.4" rx="1.15" ry="2.2" transform="rotate(-12 92.5 94.4)" fill="#fff5e6" fill-opacity="0.45" stroke="#927d57" stroke-width="0.72"/>
                <!-- Delicate curved wire bridge -->
                <path d="M 80.8 94.6 C 83.2 91.6, 87.4 90.8, 90.5 91.8" fill="none" stroke="#8e7852" stroke-width="1.35" stroke-linecap="round"/>
                <!-- Left outer hinge & short temple tip -->
                <path d="M 50.8 102.2 L 46.8 103.5" fill="none" stroke="#8e7852" stroke-width="1.55" stroke-linecap="round"/>
                <circle cx="50.4" cy="102.3" r="1.05" fill="#c0aa7c" stroke="#7d6846" stroke-width="0.5"/>
                <!-- Right outer hinge & slender temple arm running cleanly to ear top -->
                <path d="M 122.8 79.8 L 138.2 76.2" fill="none" stroke="#8e7852" stroke-width="1.45" stroke-linecap="round"/>
                <path d="M 122.8 79.4 L 137.8 75.9" fill="none" stroke="#d9c89d" stroke-width="0.45" opacity="0.68"/>
                <circle cx="122.6" cy="79.9" r="1.05" fill="#c0aa7c" stroke="#7d6846" stroke-width="0.5"/>
                <!-- Thin circular antique-gold rims + champagne inner sheen -->
                <ellipse cx="66.2" cy="100.3" rx="15.5" ry="14.9" transform="rotate(-18 66.2 100.3)" fill="none" stroke="#8e7852" stroke-width="1.42"/>
                <ellipse cx="66.2" cy="100.3" rx="15.1" ry="14.5" transform="rotate(-18 66.2 100.3)" fill="none" stroke="#d9c89d" stroke-width="0.45" opacity="0.68"/>
                <ellipse cx="106.8" cy="87.3" rx="16.8" ry="16.1" transform="rotate(-18 106.8 87.3)" fill="none" stroke="#8e7852" stroke-width="1.42"/>
                <ellipse cx="106.8" cy="87.3" rx="16.4" ry="15.7" transform="rotate(-18 106.8 87.3)" fill="none" stroke="#d9c89d" stroke-width="0.45" opacity="0.68"/>
              </g>
            </g>

            <!-- LAYER 6: DYNAMIC FX (SPARKLES ON DONE) -->
            <g class="leo-fx"></g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, headRot: 0, hairRot: 0, earRot: 0, fxX: 0, fxY: 0, glassRot: 0, glassY: 0, browL: 0, browR: 0 };
    },
    bindRig(svg) {
      return {
        root: svg.querySelector('.leo-root'),
        hairBack: svg.querySelector('.leo-hair-back'),
        hairNeck: svg.querySelector('.leo-hair-neck'),
        head: svg.querySelector('.leo-head'),
        earring: svg.querySelector('.leo-earring'),
        face: svg.querySelector('.leo-face'),
        bangs: svg.querySelector('.leo-bangs'),
        brows: svg.querySelector('.leo-brows'),
        browL: svg.querySelector('.leo-brow-l'),
        browR: svg.querySelector('.leo-brow-r'),
        glasses: svg.querySelector('.leo-glasses'),
        glint: svg.querySelector('.leo-glint'),
        lensFlash: svg.querySelector('.leo-lens-flash'),
        sweepL: svg.querySelector('.leo-sweep-l'),
        sweepR: svg.querySelector('.leo-sweep-r'),
        lensGlowL: svg.querySelector('.leo-lens-glow-l'),
        lensGlowR: svg.querySelector('.leo-lens-glow-r'),
        eyesOpen: svg.querySelector('.leo-eyes-open'),
        eyesThink: svg.querySelector('.leo-eyes-think'),
        eyesBlink: svg.querySelector('.leo-eyes-blink'),
        eyesHappy: svg.querySelector('.leo-eyes-happy'),
        eyesOops: svg.querySelector('.leo-eyes-oops'),
        irisL: svg.querySelector('.leo-irisl'),
        irisR: svg.querySelector('.leo-irisr'),
        thinkIrisL: svg.querySelector('.leo-think-irisl'),
        thinkIrisR: svg.querySelector('.leo-think-irisr'),
        oopsIrisL: svg.querySelector('.leo-oops-irisl'),
        oopsIrisR: svg.querySelector('.leo-oops-irisr'),
        mNorm: svg.querySelector('.leo-m-norm'),
        mThink: svg.querySelector('.leo-m-think'),
        mCoding: svg.querySelector('.leo-m-coding'),
        mHappy: svg.querySelector('.leo-m-happy'),
        mOops: svg.querySelector('.leo-m-oops'),
        fx: svg.querySelector('.leo-fx'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      let tTx = mx * 1.4, tTy = my * 0.9 + Math.sin(t * 1.8) * 1.0;
      let tHeadRot = mx * 2.2 + Math.sin(t * 1.45) * 1.1 + pokeWave * 3.6;
      let tHairRot = tHeadRot * 0.86 + Math.sin(t * 1.45 - 0.55) * 1.0;
      let tEarRot = -tHeadRot * 1.45 + Math.sin(t * 2.3 - 0.8) * 3.6 + pokeWave * 8.0;
      let tFxX = mx * 2.2, tFxY = my * 1.4;
      let tGlassRot = mx * 1.6;
      let tGlassY = 0;
      let tBrowL = 0, tBrowR = 0;
      let sweepProg = -1, flashAlpha = 0;

      if (st === 'thinking') {
        // Signature 2.4s hand-free "半眯睿智眼 + 镜片斜扫高光 + 挑眉沉思" acting cycle!
        const cyc = (t % 2.4) / 2.4;
        const gleamPulse = (cyc > 0.40 && cyc < 0.76)
          ? Math.sin(((cyc - 0.40) / 0.36) * Math.PI)
          : 0;
        const gleamEase = gleamPulse * gleamPulse;
        tHeadRot = -4.2 + Math.sin(t * 1.5) * 1.6 + gleamEase * 2.6;
        tTy = -0.9 + Math.sin(t * 1.5) * 0.8 - gleamEase * 1.0;
        tFxX = 0.9 + Math.sin(t * 1.25) * 0.6;
        tFxY = -0.8;
        // Subtle glasses poise lift synchronized with the diagonal anime lens flash
        tGlassY = 1.0 - gleamEase * 3.0;
        tGlassRot = -1.0 + gleamEase * 2.2;
        tHairRot = tHeadRot * 0.92;
        tEarRot = 5.6 + Math.sin(t * 2.0) * 3.8 + gleamEase * 10.5;
        // Asymmetric analytical brows: left lowers in focus, right arches thoughtfully up
        tBrowL = 1.6 - gleamEase * 0.5;
        tBrowR = -2.8 - gleamEase * 0.8;
        // Diagonal anime lens reflection sweeps cleanly across both round lenses!
        if (cyc > 0.42 && cyc < 0.82) {
          sweepProg = (cyc - 0.42) / 0.40;
          flashAlpha = Math.sin(sweepProg * Math.PI);
        }
      } else if (st === 'coding') {
        const beat = Math.abs(Math.sin(t * 6.2));
        tTx = 1.0 + Math.sin(t * 3.1) * 1.3;
        tTy = 1.2 + beat * 2.4;
        tHeadRot = 2.4 + Math.sin(t * 6.2) * 1.8;
        tFxX = 0.7 + Math.sin(t * 3.1) * 0.7;
        tFxY = 0.8 + beat * 0.4;
        tGlassY = -0.5;
        tBrowL = 1.3; tBrowR = 1.3;
        tHairRot = tHeadRot * 0.9;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 4.8));
        tTy = -hop * 2.5;
        tHeadRot = -1.8 + hop * 2.6;
        tBrowL = -1.4; tBrowR = 0.6;
        tHairRot = tHeadRot * 0.92;
        tEarRot = Math.sin(t * 5.0 - 0.6) * 9.5;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 22) * 0.95;
        tTx = sh;
        tTy = 0.6 + Math.abs(Math.sin(t * 6.0)) * 0.7;
        tHeadRot = -3.2 + sh * 0.65;
        // Signature flustered crooked slipping round glasses!
        tGlassRot = -7.6 + Math.sin(t * 14) * 1.1;
        tGlassY = 3.5 + Math.sin(t * 6.0) * 0.5;
        tBrowL = -1.6; tBrowR = -1.8;
        tHairRot = tHeadRot * 0.95;
        tEarRot = -sh * 4.5 + Math.sin(t * 8.0) * 4.2;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 14 : 12));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.hairRot += (tHairRot - s.hairRot) * k;
      s.earRot += (tEarRot - s.earRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;
      s.glassRot += (tGlassRot - s.glassRot) * k;
      s.glassY += (tGlassY - s.glassY) * k;
      s.browL += (tBrowL - s.browL) * k;
      s.browR += (tBrowR - s.browR) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.3) > 4.16);
      const isThink = (st === 'thinking') && !isBlink;
      const scanPh = (t * 0.95) % 1;
      const igx = st === 'coding' ? (scanPh < 0.8 ? -1.8 + (scanPh / 0.8) * 3.6 : 1.8 - ((scanPh - 0.8) / 0.2) * 3.6)
                : (s.fxX * 0.8);
      const igy = st === 'coding' ? 0.9 : (s.fxY * 0.7);
      // Clear analytical side-to-side / upward iris tracking during half-lidded thinking
      const tgx = Math.sin(t * 1.45) * 2.5 + 0.5;
      const tgy = -1.0 + Math.cos(t * 2.4) * 0.5;
      const ogx = Math.sin(t * 18) * 0.55;
      const ogy = Math.cos(t * 15) * 0.45;
      const swX = sweepProg >= 0 ? (-26 + sweepProg * 54) : -40;
      const swY = sweepProg >= 0 ? (-8 + sweepProg * 16) : -12;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)})`);
        r.hairBack.setAttribute('transform', `translate(104, 138) rotate(${s.hairRot.toFixed(2)}) translate(-104, -138)`);
        if (r.hairNeck) r.hairNeck.setAttribute('transform', `translate(104, 138) rotate(${s.hairRot.toFixed(2)}) translate(-104, -138)`);
        r.head.setAttribute('transform', `translate(104, 138) rotate(${s.headRot.toFixed(2)}) translate(-104, -138)`);
        if (r.earring) r.earring.setAttribute('transform', `translate(140.8, 102.6) rotate(${s.earRot.toFixed(2)}) translate(-140.8, -102.6)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        if (r.bangs) r.bangs.setAttribute('transform', `translate(${(s.fxX * 1.15).toFixed(2)}, ${(s.fxY * 0.85).toFixed(2)})`);
        // Worried 八字眉 tilt on oops, smooth vertical shift otherwise
        if (r.browL) r.browL.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browL.toFixed(2)}) translate(64, 81) rotate(-11) translate(-64, -81)`
          : `translate(0, ${s.browL.toFixed(2)})`);
        if (r.browR) r.browR.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browR.toFixed(2)}) translate(101, 66) rotate(12) translate(-101, -66)`
          : `translate(0, ${s.browR.toFixed(2)})`);
        r.glasses.setAttribute('transform', `translate(${(86 + s.fxX * 1.05).toFixed(2)}, ${(93 + s.fxY * 1.05 + s.glassY).toFixed(2)}) rotate(${s.glassRot.toFixed(2)}) translate(-86, -93)`);
        r.glint.setAttribute('opacity', st === 'coding' ? (0.50 + 0.38 * Math.abs(Math.sin(t * 3.4))).toFixed(2) : (st === 'thinking' ? (0.35 + flashAlpha * 0.55).toFixed(2) : '0.45'));
        if (r.lensFlash) {
          r.lensFlash.setAttribute('opacity', st === 'thinking' ? Math.max(0.06, flashAlpha * 0.98).toFixed(2) : '0');
          if (r.sweepL) r.sweepL.setAttribute('transform', `translate(${swX.toFixed(1)}, ${swY.toFixed(1)})`);
          if (r.sweepR) r.sweepR.setAttribute('transform', `translate(${(swX - 4).toFixed(1)}, ${(swY - 1.5).toFixed(1)})`);
          if (r.lensGlowL) r.lensGlowL.setAttribute('opacity', (0.05 + flashAlpha * 0.34).toFixed(2));
          if (r.lensGlowR) r.lensGlowR.setAttribute('opacity', (0.05 + flashAlpha * 0.34).toFixed(2));
        }
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isThink && !isBlink) ? '1' : '0');
        if (r.eyesThink) r.eyesThink.setAttribute('opacity', isThink ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.irisL.setAttribute('transform', `translate(${igx.toFixed(2)}, ${igy.toFixed(2)})`);
        r.irisR.setAttribute('transform', `translate(${igx.toFixed(2)}, ${igy.toFixed(2)})`);
        if (r.thinkIrisL) r.thinkIrisL.setAttribute('transform', `translate(${tgx.toFixed(2)}, ${tgy.toFixed(2)})`);
        if (r.thinkIrisR) r.thinkIrisR.setAttribute('transform', `translate(${tgx.toFixed(2)}, ${tgy.toFixed(2)})`);
        if (r.oopsIrisL) r.oopsIrisL.setAttribute('transform', `translate(${ogx.toFixed(2)}, ${ogy.toFixed(2)})`);
        if (r.oopsIrisR) r.oopsIrisR.setAttribute('transform', `translate(${ogx.toFixed(2)}, ${ogy.toFixed(2)})`);
        r.mNorm.setAttribute('opacity', (st === 'idle') ? '1' : '0');
        r.mThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        r.mCoding.setAttribute('opacity', st === 'coding' ? '1' : '0');
        r.mHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.65 + 0.55 * Math.abs(Math.sin(t * 5.0));
          const sc2 = 0.65 + 0.55 * Math.abs(Math.cos(t * 5.0));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -14 L4.4 -4.4 L14 0 L4.4 4.4 L0 14 L-4.4 4.4 L-14 0 L-4.4 -4.4 Z" fill="#ff6d5d" stroke="#ffffff" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#34c5ff" stroke="#ffffff" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(34, 44) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(166, 146) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'roy',
    no: '#02',
    clientAvatarIndex: 2,
    name: 'Roy',
    sub: '天蓝渐变底 · 1:1 飘逸银灰背头 · 锐利狭长眉眼与下颌线 · 深蓝立领外套',
    refUri: '',
    copy: {
      idle:     '眼神沉稳淡定，随时准备帮你兜底决策',
      thinking: '轻挑浓眉权衡全局，正在锁定最优方案…',
      coding:   '目光锐利如鹰，稳准狠推进核心实现！',
      done:     '帅气眨眼一笑，稳稳拿捏全场 ✨',
      oops:     '眉头一皱察觉异常，马上带你稳住局面',
    },
    bubble: {
      idle:     '放心交给我，我是 Roy，直接说你的目标吧。',
      thinking: '先看全局架构，别急，马上给你最稳的路径…',
      coding:   '核心模块推进中，节奏完全在掌控里。',
      done:     '干净利落，全部验收通过！✨',
      oops:     '有点小状况，稳住别慌，我来排查定位。',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="roy-bg-${uid}" x1="0.1" y1="0.04" x2="0.9" y2="0.96">
            <stop offset="0%" stop-color="#90bdf2"/>
            <stop offset="50%" stop-color="#76a3f8"/>
            <stop offset="100%" stop-color="#5e86fc"/>
          </linearGradient>
          <linearGradient id="roy-hair-hi-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.92">
            <stop offset="0%" stop-color="#d4ccd8"/>
            <stop offset="55%" stop-color="#c3bac8"/>
            <stop offset="100%" stop-color="#a8a0b0"/>
          </linearGradient>
          <linearGradient id="roy-hair-mid-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#bcb6c4"/>
            <stop offset="60%" stop-color="#9895a8"/>
            <stop offset="100%" stop-color="#747589"/>
          </linearGradient>
          <linearGradient id="roy-hair-dk-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#7e7d91"/>
            <stop offset="100%" stop-color="#585a6e"/>
          </linearGradient>
          <linearGradient id="roy-hair-coral-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#ffd0ce"/>
            <stop offset="52%" stop-color="#fca0a2"/>
            <stop offset="100%" stop-color="#f7797d"/>
          </linearGradient>
          <linearGradient id="roy-jacket-${uid}" x1="0.1" y1="0.0" x2="0.9" y2="1.0">
            <stop offset="0%" stop-color="#3c4e84"/>
            <stop offset="56%" stop-color="#2e3d6b"/>
            <stop offset="100%" stop-color="#202a4d"/>
          </linearGradient>
          <linearGradient id="roy-sweat-${uid}" x1="0.2" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#8ce8ff"/>
            <stop offset="45%" stop-color="#3bc9ff"/>
            <stop offset="100%" stop-color="#159cf5"/>
          </linearGradient>
          <clipPath id="roy-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="roy-eyel-${uid}">
            <path d="M 102.0 65.8 C 110.2 65.6, 119.2 67.2, 126.0 72.4 C 124.2 74.6, 115.6 73.2, 108.4 70.2 C 105.2 68.8, 103.2 67.2, 102.0 65.8 Z"/>
          </clipPath>
          <clipPath id="roy-eyer-${uid}">
            <path d="M 140.0 78.4 C 144.8 78.6, 148.8 80.6, 151.0 83.8 C 148.4 85.8, 143.6 84.4, 140.4 81.0 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#roy-clip-${uid})">
          <rect width="200" height="200" fill="url(#roy-bg-${uid})"/>

          <g class="roy-root" transform="translate(0, 0)">
            <!-- LAYER 1: SINUOUS HIGH-CURVE ICE-CYAN & LILAC-SILVER WINDSWEPT BACK HAIR (1:1 6x-Grid Sculpt, zero harsh outlines!) -->
            <g class="roy-hair-back">
              <!-- A. High-curvature luminous ice-cyan outer wave tips (each curving down-left then hooking/curling gracefully UPWARD!) -->
              <!-- Tip 0: Airy top-left crown tuft arching high & lifting cleanly toward (62, 13) -->
              <path d="M 98 4 C 82 2.5, 69 6.0, 61.5 13.5 C 68.5 8.5, 78.5 7.2, 92.0 8.5 Z" fill="#8ef1ff"/>
              <path d="M 96 4.2 C 83 3.2, 72 6.2, 64.5 12.0 C 72.0 7.5, 81.5 6.8, 93.0 7.8 Z" fill="#d4effc" opacity="0.82"/>
              <!-- Tip 1: Top-left sweeping ice-cyan arch with upturned airy tip -->
              <path d="M 74 14 C 60 12.5, 48 16.0, 39.5 24.5 C 48.0 18.8, 58.0 17.5, 70.0 19.5 Z" fill="#78eeff"/>
              <!-- Tip 2: Upper-left long sickle curve dipping cleanly to (29, 41) -->
              <path d="M 66 17 C 48 20, 35 29, 29 41 C 37 31, 49 25, 65 24 Z" fill="#6beaff"/>
              <path d="M 62 20 C 48 22, 38 30, 32 39 C 40 31, 50 27, 62 26 Z" fill="#a8f6ff" opacity="0.82"/>
              <!-- Tip 3: Iconic mid-upper upward-curling wave hook shooting out to (20, 48)! -->
              <path d="M 58 31 C 46 37, 36 46, 29 51 C 25 53, 21.5 51.5, 19.5 47.5 C 24.5 56.5, 34.5 58.0, 47.0 50.5 C 53.0 46.8, 57.5 41.5, 61.5 36.0 Z" fill="#5ce6ff"/>
              <path d="M 55 34 C 44 40, 35 48, 27 52 C 24 53, 21 51, 19.5 47.5 C 23.5 54.0, 32.0 54.5, 44.5 47.5 Z" fill="#9df5ff" opacity="0.88"/>
              <!-- Auxiliary upward-curling mini cyan flick above Tip 3 -->
              <path d="M 48 31 C 39 36, 33 42, 29 46 C 36 43, 42 39, 49 36 Z" fill="#82f0ff"/>
              <!-- Tip 4: Graceful mid-left downward C-curve sweeping to (25, 70) -->
              <path d="M 52 49 C 38 55, 29 63, 25 71 C 33 65, 42 60, 52 58 Z" fill="#63e8ff"/>
              <path d="M 49 52 C 38 57, 31 63, 27 69 C 34 64, 41 60, 49 58 Z" fill="#a2f5ff" opacity="0.80"/>
              <!-- Tip 5: Iconic ear-level upward-curling ocean wave hook sweeping out to (20, 72)! -->
              <path d="M 50 61 C 40 69, 32 75, 26 75.5 C 23 75.8, 20.8 74.2, 19.5 71.5 C 23.5 78.8, 32.5 80.2, 43.0 74.2 C 47.5 71.5, 51.0 68.0, 54.0 64.5 Z" fill="#58e5ff"/>
              <path d="M 47 64 C 38 71, 31 76, 24.5 75.5 C 22.0 75.2, 20.5 73.8, 19.5 71.5 C 23.0 77.2, 31.0 78.0, 41.5 72.2 Z" fill="#9ef5ff" opacity="0.90"/>
              <!-- Tip 6: Lower-left clustered sweeping ice-cyan curls behind jaw & nape -->
              <path d="M 45 75 C 36 81, 30 88, 28 94 C 34 89, 40 84, 46 81 Z" fill="#5ce6ff"/>
              <path d="M 46 80 C 38 89, 36 96, 38 103 C 41 96, 44 90, 49 85 Z" fill="#72ecff"/>
              <path d="M 49 91 C 42 99, 36 105, 31 106 C 36 110, 43 108, 49 101 Z" fill="#5ee7ff"/>
              <path d="M 48 101 C 41 109, 37 115, 35 120 C 40 116, 45 111, 50 106 Z" fill="#74edff"/>

              <!-- B. Deep cool-plum-slate inner volume locks (gives rich 3D depth behind curved silver waves!) -->
              <path d="M 96 8
                       C 74 8, 52 17, 36 35
                       C 46 30, 56 28, 66 28
                       C 49 34, 36 45, 29 52
                       C 38 52, 47 48, 56 44
                       C 42 54, 33 63, 29 69
                       C 38 68, 46 65, 54 61
                       C 41 71, 34 79, 32 88
                       C 38 85, 44 80, 49 75
                       C 41 86, 38 97, 40 107
                       C 44 101, 48 96, 52 92
                       C 44 102, 41 113, 45 123
                       C 52 114, 59 104, 66 94
                       L 142 54 C 136 22, 118 8, 96 8 Z"
                    fill="#69697f"/>

              <!-- C. Soft lineless curved lilac-silver S-waves layered smoothly over deep slate (NO harsh cartoon outlines!) -->
              <path d="M 96 12
                       C 74 12, 55 21, 41 35
                       C 52 29, 65 26, 80 26
                       C 65 33, 50 42, 36 49
                       C 31 51.5, 27 52, 24 50.5
                       C 30 56, 41 55, 56 47
                       C 45 55, 36 62, 32 68
                       C 42 65, 53 60, 66 53
                       L 106 31 Z"
                    fill="#b9b1c2"/>
              <!-- Silky bright-lilac directional curve ribbons inside upper-left hair -->
              <path d="M 76 16 C 60 20, 48 27, 40 35 C 50 30, 62 25, 78 23 Z" fill="#d2cad8" opacity="0.84"/>
              <path d="M 62 41 C 49 46, 39 51, 29 51 C 39 55, 50 51, 64 45 Z" fill="#cec6d5" opacity="0.82"/>
              <!-- Curved ear-level & nape lilac-silver locks -->
              <path d="M 60 56
                       C 47 64, 37 72, 27 74.5
                       C 34 78.5, 44 76.5, 54 69.5
                       C 45 79, 39 88, 38 96
                       C 44 90, 50 84, 57 78
                       C 48 91, 43 103, 44 115
                       C 49 107, 55 98, 62 89 Z"
                    fill="#b3abb9"/>
              <!-- Crisp deep-slate curved shadow grooves slicing between silver S-locks -->
              <path d="M 62 31 C 50 37, 40 44, 33 49 C 43 45, 53 40, 66 36 Z" fill="#6f6e84" opacity="0.85"/>
              <path d="M 55 58 C 45 64, 38 70, 32 73 C 40 71, 48 67, 57 62 Z" fill="#6c6b80" opacity="0.82"/>
            </g>

            <!-- LAYER 2: SCULPTED NECK & UPTURNED NAVY COLLAR JACKET (1:1 Ref!) -->
            <g class="roy-body">
              <!-- Back inside of tall right collar -->
              <path d="M 22 126 C 30 119, 44 120, 56 124 L 166 146 C 173 148, 174 152, 169 158 L 146 184 L 22 162 Z"
                    fill="#1e2847"/>
              <!-- Luminous coral-pink rim along top-right collar tip & shoulder -->
              <path d="M 122 138 L 168 148 C 173 150, 172 154, 166 160 L 144 182 L 152 178 L 171 157 C 175 152, 174 147, 166 144 L 122 135 Z"
                    fill="#ff8489"/>

              <!-- Neck & chest skin with 1:1 pure-flat bright warm-peach skin (#fcc7aa) + harmonized cel-shaded shadow blocks -->
              <path d="M 59 95 L 47 136 L 70 178 C 88 188, 110 190, 126 184 L 124 179 C 119 175, 114 171, 114 166 C 115.5 156, 118.8 146, 122.2 138 Z"
                    fill="#fcc7aa"/>
              <!-- 1:1 Neck cel-shading shadow blocks (soft warm-apricot & muted mauve-brown matching ref!) -->
              <!-- Left neck outer vertical triangle shade -->
              <path d="M 62.0 120.5 L 68.5 135.2 L 62.8 138.2 Z" fill="#e8ab90"/>
              <!-- Mid-tier jaw cast shadow + sharp left sternocleidomastoid spike -->
              <path d="M 71.0 113.5 L 122.2 138.2 L 116.5 144.8 C 113.0 149.2, 109.2 152.2, 106.0 151.8 C 102.5 151.2, 99.0 146.5, 95.0 141.0 C 89.5 133.5, 84.5 128.0, 81.2 125.0 L 84.8 144.8 C 80.2 134.5, 76.2 124.5, 71.0 113.5 Z"
                    fill="#c48976"/>
              <!-- Deepest core jaw shadow directly beneath jawline -->
              <path d="M 71.0 113.5 C 86.0 125.0, 106.0 135.5, 122.2 138.2 L 115.2 145.2 C 108.0 138.5, 97.5 131.5, 86.0 124.2 C 79.5 120.2, 74.5 117.2, 71.0 113.5 Z"
                    fill="#78534f"/>
              <!-- Throat / Adam's-apple teardrop shadow block -->
              <path d="M 114.8 150.2 C 110.5 153.0, 106.2 156.5, 104.2 159.5 C 103.5 162.5, 103.8 166.2, 104.5 168.5 C 107.8 164.5, 111.5 159.0, 114.8 150.2 Z"
                    fill="#e6a78c"/>
              <!-- Lower-left collar edge shadow wedge -->
              <path d="M 76.5 161.0 C 81.0 164.5, 85.0 170.0, 88.5 176.2 L 75.2 170.5 Z" fill="#cb8d79"/>
              <!-- Lower-center sternocleidomastoid diagonal shadow streaks -->
              <path d="M 88.5 152.5 L 105.0 181.5 L 98.5 180.5 L 91.5 167.5 L 90.0 175.0 Z" fill="#e8ab90"/>
              <!-- Lower-right neck base shadow curving into crew-neck collar -->
              <path d="M 113.8 167.5 C 116.0 171.8, 121.0 176.0, 124.2 182.2 C 121.0 183.5, 116.5 183.2, 113.2 179.5 C 112.5 176.5, 112.8 172.0, 113.8 167.5 Z"
                    fill="#c48774"/>
              <!-- Crisp dark contour along right edge of neck -->
              <path d="M 122.2 138.2 C 118.4 149.5, 114.6 162.0, 113.4 175.0 C 113.2 177.2, 113.6 178.8, 114.4 179.8"
                    fill="none" stroke="#4b3235" stroke-width="1.45" stroke-linecap="round"/>

              <!-- Charcoal inner crewneck tee -->
              <path d="M 72 173 C 92 186.5, 114 188.5, 130 179 L 144 206 L 68 206 Z" fill="#2d2c3a"/>
              <path d="M 74 179 C 94 191, 114 193, 132 183 L 136 193 C 114 201, 92 199, 72 187 Z" fill="#21202c"/>

              <!-- Right jacket shoulder & lapel -->
              <path d="M 122 140 L 166 150 C 170 151, 169 154, 164 159 L 146 177 L 196 196 L 204 212 L 136 212 L 118 166 Z"
                    fill="url(#roy-jacket-${uid})"/>
              <!-- Coral highlight wedge on far-right shoulder -->
              <path d="M 152 172 L 194 190 L 200 198 L 168 186 L 184 184 Z" fill="#ff8185"/>

              <!-- Left jacket shoulder & crisp upturned collar -->
              <path d="M -6 172 L 22 152 L 32 150 L 25 126 C 42 132, 62 139, 77 146 C 80 148, 80 151, 79 155 L 76 176 L 96 206 L -6 206 Z"
                    fill="url(#roy-jacket-${uid})"/>
              <!-- Sky-cyan rim light along top of left collar & left shoulder -->
              <path d="M 24 125 C 40 130, 58 136, 75 144 L 74 147 C 56 140, 39 134, 24 129 Z" fill="#67ddff"/>
              <path d="M -4 168 L 24 151 L 28 154 L -2 174 Z" fill="#67ddff"/>
              <!-- Crisp lower-left lapel flap & snap stud -->
              <path d="M 74 176 L 94 206 L 74 206 L 62 186 Z" fill="#3a4c82"/>
              <path d="M 74 176 L 62 186 L 74 206" fill="none" stroke="#5c74b0" stroke-width="1.6" stroke-linejoin="round"/>
              <circle cx="74" cy="187" r="2.5" fill="#8999c4"/>
              <!-- Jacket fold shadow -->
              <path d="M 28 150 L 58 184 L 46 206 L 34 206 L 44 184 L 22 154 Z" fill="#1d2745" opacity="0.65"/>
            </g>

            <!-- LAYER 3: HEAD GROUP (1:1 50/50-CALIBRATED FOREHEAD, RIGHT CONTOUR, EAR, FEATURES & RISING-ARCH HAIR!) -->
            <g class="roy-head">
              <!-- 1:1 NAPE HAIR TAILS OVERLAPPING FRONT OF NECK (drawn ABOVE roy-body neck so curved silver wisps gracefully drape over neck skin!) -->
              <g class="roy-nape-front">
                <!-- Soft cast shadow under main neck-overlapping hair wisp -->
                <path d="M 52.0 91.0 C 53.5 99.5, 56.5 107.2, 62.0 113.2 C 57.0 111.5, 53.2 106.5, 50.2 98.0 Z" fill="#d99c84" opacity="0.58"/>
                <!-- Main curved lilac-silver nape wisp sweeping right-downward OVER left neck edge to (61.2, 112.5)! -->
                <path d="M 48.0 84.0
                         C 52.2 88.5, 55.2 96.2, 57.5 103.5
                         C 59.0 107.8, 60.2 110.8, 61.5 112.8
                         C 57.2 110.5, 53.8 106.2, 50.8 100.2
                         C 48.5 95.5, 47.0 90.0, 46.5 84.5 Z"
                      fill="#b2a9ba"/>
                <!-- Deep plum-slate inner shadow edge along neck-draping wisp -->
                <path d="M 50.0 86.0 C 53.4 92.5, 55.8 100.5, 59.8 111.5 C 55.5 107.8, 52.2 101.5, 49.5 92.5 Z" fill="#77748b" opacity="0.80"/>
                <!-- Lower long curved nape tendril draping down to left collar edge & curling gently inward to (53.2, 126.2)! -->
                <path d="M 47.2 95.5
                         C 50.2 103.5, 51.2 113.0, 50.8 121.0
                         C 50.8 123.8, 51.8 125.8, 53.2 127.0
                         C 50.0 125.0, 47.8 120.5, 46.6 113.5
                         C 45.5 107.2, 45.2 101.0, 45.8 95.5 Z"
                      fill="#958fa4"/>
                <path d="M 46.5 100.5 C 47.2 109.0, 48.5 118.5, 52.2 126.2 C 49.0 123.0, 46.8 116.5, 45.8 107.5 Z" fill="#6d6b80" opacity="0.72"/>
              </g>

              <!-- Sculpted masculine 3/4 face WITH pure flat cel skin (#fcc7aa) & 1:1 anatomical jaw/chin & right contour:
                   ear-lobe join (70.0,97.6) -> rounded jaw angle (71.6,113.8) -> crisp jaw taper -> sleek flat-curved chin (128.0,139.0 -> 133.2,138.0 -> 135.4,134.0) -->
              <path d="M 69.8 97.6
                       C 70.4 103.0, 71.0 108.5, 71.4 112.4
                       C 71.6 114.2, 72.5 115.2, 74.2 116.3
                       C 88.0 125.0, 105.5 133.8, 121.0 138.2
                       C 125.8 139.2, 129.8 139.3, 132.4 138.4
                       C 134.2 137.6, 135.0 136.0, 135.5 133.8
                       C 136.3 129.2, 137.8 124.8, 140.2 119.5
                       C 144.2 110.8, 148.4 102.2, 150.2 95.8
                       C 151.0 92.2, 150.8 88.2, 150.0 84.8
                       C 150.4 83.4, 151.4 82.2, 153.0 80.8
                       C 154.8 79.4, 156.2 78.2, 157.0 77.2
                       C 156.8 75.0, 155.8 71.8, 154.8 67.8
                       C 153.6 62.5, 152.8 56.5, 151.4 51.5
                       C 150.2 47.8, 148.2 45.2, 145.0 43.8
                       C 140.0 34.5, 126.0 26.0, 106.0 26.0
                       C 82.0 26.0, 67.0 42.0, 67.0 66.0 Z"
                    fill="#fcc7aa"/>
              <!-- 1:1 segmented contour: crisp deep warm-brown jaw line tapering lighter under bearded chin, sunlit coral-red cheek/forehead! -->
              <path d="M 69.8 97.6
                       C 70.4 103.0, 71.0 108.5, 71.4 112.4
                       C 71.6 114.2, 72.5 115.2, 74.2 116.3
                       C 88.0 125.0, 104.0 133.0, 118.0 137.2"
                    fill="none" stroke="#533d40" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Softer finer chin-bottom arc beneath stubble (eliminates heavy clunky chin outline!) -->
              <path d="M 118.0 137.2
                       C 123.5 138.8, 129.0 139.3, 132.4 138.4
                       C 134.2 137.6, 135.0 136.0, 135.5 133.8"
                    fill="none" stroke="#855c55" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Sunlit lower-right cheek & cheekbone outward bulge -> chin taper (#f8756e) -->
              <path d="M 135.5 133.8
                       C 136.3 129.2, 137.8 124.8, 140.2 119.5
                       C 144.2 110.8, 148.4 102.2, 150.2 95.8
                       C 151.0 92.2, 150.8 88.2, 150.0 84.8"
                    fill="none" stroke="#f8756e" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Deep inward eye-socket recess from cheek top (150.0,84.8) back up to brow-ridge peak (157.0,77.2) -->
              <path d="M 150.0 84.8
                       C 150.4 83.4, 151.4 82.2, 153.0 80.8
                       C 154.8 79.4, 156.2 78.2, 157.0 77.2"
                    fill="none" stroke="#583c42" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Sunlit forehead contour flowing smoothly from top hairline (143.2,43.8) down to brow-ridge peak (157.0,77.2) (#f8756e) -->
              <path d="M 157.0 77.2
                       C 156.8 75.0, 155.8 71.8, 154.8 67.8
                       C 153.6 62.5, 152.8 56.5, 151.4 51.5
                       C 150.0 47.5, 147.8 44.8, 143.2 43.8"
                    fill="none" stroke="#f8756e" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Crisp anime cheekbone accent slash (matches ref #e29e86) -->
              <path d="M 85.8 78.2 L 92.6 85.0" stroke="#e29e86" stroke-width="1.2" stroke-linecap="round"/>

              <!-- 1:1 ANATOMICAL SCULPTED ANIME EAR (10x-grid exact silhouette, helix groove, concha bowl, tragus notch & lobe cast shadow!) -->
              <g class="roy-ear">
                <!-- Cast shadow underneath earlobe & narrow dark shadow tucking down behind jaw edge -->
                <path d="M 58.2 95.5 C 62.0 98.8, 66.8 99.4, 70.0 97.6 L 71.2 110.2 L 69.8 103.5 C 67.2 104.2, 62.5 103.2, 59.5 99.5 Z" fill="#b87968"/>
                <path d="M 68.5 98.0 L 70.2 97.6 L 71.2 110.0 L 69.5 103.2 Z" fill="#704c4a" opacity="0.82"/>
                <!-- Sleek tapered masculine ear silhouette (top peak 60.5,62.6 -> outer rim 48.4,78.2 -> tapered lobe 63.8,98.8 -> jaw join 69.8,97.6) -->
                <path d="M 70.2 70.5
                         C 67.2 65.0, 63.5 62.5, 59.8 62.6
                         C 55.2 62.8, 51.2 67.5, 49.0 74.5
                         C 47.8 78.8, 48.8 83.2, 52.8 88.5
                         C 56.8 93.8, 60.5 98.8, 64.5 98.9
                         C 66.8 99.0, 68.6 98.4, 69.8 97.6
                         L 71.8 94.5 Z"
                      fill="#fcc7aa"/>
                <!-- Delicate soft warm-brown upper outer contour (matches ref's light upper rim, NOT heavy!) -->
                <path d="M 69.5 69.8 C 66.8 64.8, 63.2 62.5, 59.8 62.6 C 55.2 62.8, 51.2 67.5, 49.0 74.5 C 47.8 78.8, 48.8 83.2, 52.8 88.5 C 55.2 91.8, 57.6 94.6, 59.8 96.5"
                      fill="none" stroke="#9d6e61" stroke-width="1.05" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- Crisper darker earlobe-to-jaw bottom contour -->
                <path d="M 59.8 96.5 C 61.8 98.2, 63.4 98.9, 65.0 98.9 C 67.0 98.9, 68.6 98.3, 69.8 97.6"
                      fill="none" stroke="#533d40" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- 1. Outer helix inner shadow groove & scapha tail -->
                <path d="M 66.8 73.5 C 64.5 67.2, 60.2 65.5, 56.2 67.4 C 52.5 69.2, 50.8 74.2, 51.6 79.2 C 52.5 83.8, 55.5 87.2, 59.2 88.4 C 55.8 85.8, 53.6 82.0, 53.4 77.6 C 53.2 73.2, 55.2 69.5, 58.6 68.8 C 61.5 68.2, 64.2 70.0, 66.0 74.0 Z"
                      fill="#dc997f"/>
                <path d="M 65.2 71.2 C 62.8 66.8, 58.8 65.6, 55.5 67.8 C 52.8 69.6, 51.4 73.4, 51.4 77.2"
                      fill="none" stroke="#b57463" stroke-width="1.0" stroke-linecap="round"/>
                <!-- 2. Soft upper triangular fossa shade -->
                <path d="M 56.2 70.0 C 59.2 68.8, 63.0 69.8, 65.0 73.2 C 62.2 73.8, 59.0 73.4, 56.8 71.8 Z" fill="#e6a78d" opacity="0.88"/>
                <!-- 3. Sculpted bean-shaped concha cavity WITH crisp protruding tragus notch! -->
                <path d="M 65.6 74.8
                         C 61.2 74.6, 57.0 77.5, 56.8 81.8
                         C 56.6 85.8, 59.8 89.0, 64.2 89.2
                         C 66.2 89.3, 68.0 88.8, 68.8 87.5
                         C 69.2 86.2, 67.8 84.5, 66.2 83.2
                         C 64.8 82.0, 64.2 81.2, 64.8 80.0
                         C 65.6 78.6, 66.4 77.2, 65.6 74.8 Z"
                      fill="#da9379"/>
                <!-- Deepest shadow tucked inside lower ear canal / under tragus (#aa6b5b) -->
                <path d="M 65.6 75.0 C 66.6 77.4, 65.6 79.0, 64.4 80.4 C 63.6 81.4, 64.4 82.6, 66.2 84.0 C 67.8 85.2, 69.0 86.4, 68.6 88.0 C 67.5 89.4, 65.2 89.2, 63.4 88.2 C 65.4 87.8, 66.6 86.6, 66.2 85.2 C 65.6 83.8, 63.0 82.4, 63.0 80.6 C 63.0 79.0, 64.8 77.4, 65.6 75.0 Z"
                      fill="#a86858"/>
                <!-- Fine inner antihelix contour line along left edge of concha -->
                <path d="M 64.8 75.2 C 60.5 75.2, 57.2 77.8, 57.0 81.8 C 56.8 85.2, 59.5 88.2, 63.2 88.8"
                      fill="none" stroke="#b3715f" stroke-width="0.95" stroke-linecap="round"/>
                <!-- Subtle tragus ridge highlight stroke -->
                <path d="M 66.8 76.2 C 65.4 78.2, 63.8 79.6, 63.8 81.2 C 63.8 82.4, 65.6 83.8, 67.2 85.2"
                      fill="none" stroke="#9e6253" stroke-width="0.95" stroke-linecap="round"/>
              </g>

              <!-- 1:1 SCULPTED LAYERED SILVER TEMPLE LOCKS & FEATHERED SIDEBURN (matches ref #b8aebc/#cdc3ce cool-lilac silver & crisp angled hair strands!) -->
              <g class="roy-sideburn">
                <!-- A. Upper temple sweeping silver locks seamlessly joining crown & ear top -->
                <path d="M 56.5 57.5
                         L 99.0 39.5
                         L 93.8 45.2
                         L 97.6 44.2
                         L 88.8 52.0
                         L 93.4 50.4
                         L 81.8 59.2
                         L 86.2 57.6
                         L 77.2 66.2
                         L 81.6 64.5
                         L 74.5 71.5
                         L 71.5 69.8
                         C 68.5 65.2, 64.2 62.6, 59.8 62.5
                         C 57.5 62.5, 56.2 60.5, 56.5 57.5 Z"
                      fill="#b5abb9"/>
                <!-- Bright sunlit lilac-silver curved temple transitions (#cdc3ce, curving gently without parallel bars!) -->
                <path d="M 55.5 56.5 C 66.5 55.8, 79.5 51.0, 95.0 40.5 C 86.5 49.5, 76.0 56.2, 62.0 59.5 Z" fill="#cec5d1"/>
                <path d="M 60.5 62.2 C 70.5 60.5, 80.5 56.5, 90.5 49.5 C 83.2 57.0, 74.8 62.0, 65.5 64.8 Z" fill="#c7becb"/>
                <!-- Soft organic dark-slate shadow pockets tucked cleanly between temple silver locks -->
                <path d="M 61.0 58.2 C 71.5 56.2, 82.5 51.2, 93.5 43.8 C 85.2 51.5, 75.5 57.2, 64.5 60.6 Z" fill="#7c778b" opacity="0.72"/>
                <path d="M 64.0 63.5 C 71.5 61.8, 78.8 58.5, 86.2 53.5 C 80.5 59.6, 74.6 63.8, 68.2 66.4 Z" fill="#746f83" opacity="0.82"/>
                <path d="M 68.2 66.2 L 72.2 70.2 L 70.4 70.8 L 67.2 67.2 Z" fill="#645f73"/>

                <!-- B. Sleek tapered feathered sideburn along cheek in front of ear (leaves clean 2px skin gap ahead of tragus!) -->
                <path d="M 71.5 68.2
                         L 82.2 64.8
                         L 78.2 70.6
                         L 81.2 69.2
                         L 76.4 75.8
                         L 79.4 74.4
                         L 74.8 81.2
                         L 77.4 79.8
                         L 72.8 87.6
                         L 73.5 83.2
                         L 72.0 85.4
                         L 72.6 79.8
                         L 71.6 81.2
                         L 72.2 75.8
                         L 71.2 76.8
                         L 71.8 71.8 Z"
                      fill="#bab0be"/>
                <!-- Subtle cool-gray root depth along left edge of sideburn -->
                <path d="M 71.5 68.2 L 75.2 67.5 L 73.6 76.0 L 72.8 85.0 L 71.6 81.0 L 71.5 72.0 Z" fill="#9a93a6" opacity="0.52"/>
                <!-- Delicate fine hair-strand hatching inside feathered sideburn (matches ref's soft 40-deg hair ticks!) -->
                <g stroke="#7d778c" stroke-width="0.72" stroke-linecap="round" opacity="0.85">
                  <path d="M 80.5 66.4 L 74.2 70.2"/>
                  <path d="M 79.6 70.5 L 73.6 74.2"/>
                  <path d="M 78.4 74.8 L 73.4 78.0"/>
                  <path d="M 76.8 79.2 L 73.0 81.8"/>
                  <path d="M 75.2 83.2 L 72.8 85.0"/>
                  <path d="M 77.2 65.4 L 72.5 68.4"/>
                </g>
              </g>

              <!-- FACE FEATURES (50/50-calibrated 1:1 placement!) -->
              <g class="roy-face">
                <!-- 1:1 Clean fine warm-brown stubble ticks along jaw, mustache & soul-patch -->
                <g stroke="#9b746b" stroke-width="0.75" stroke-linecap="round" opacity="0.52">
                  <!-- Jawline edge stubble row (hugging refined chin arc!) -->
                  <path d="M 73.5 96 L 77.0 94.5 M 73.8 100.5 L 77.8 98.5 M 73.8 105.5 L 78.2 103.0 M 74.2 110.2 L 79.2 107.2 M 77.5 114.2 L 82.5 110.8 M 82.0 117.6 L 87.0 113.8 M 86.8 120.8 L 91.5 116.5 M 91.8 124.0 L 96.2 119.2 M 97.0 127.0 L 101.2 121.8 M 102.2 129.8 L 106.0 124.2 M 107.6 132.2 L 111.0 126.5 M 113.0 134.4 L 116.0 128.5 M 118.4 136.4 L 121.0 130.2 M 123.6 137.8 L 125.8 131.2 M 128.4 138.4 L 130.4 131.8 M 132.4 137.8 L 134.2 131.4"/>
                  <!-- Secondary upper-jaw & chin stubble ticks -->
                  <path d="M 80.5 103.2 L 84.5 100.8 M 82.8 108.5 L 87.2 105.5 M 88.5 113.2 L 93.0 109.6 M 95.2 117.5 L 99.2 113.5 M 102.5 121.5 L 106.0 117.2 M 110.0 125.0 L 113.0 120.4 M 117.5 128.2 L 120.0 123.2 M 124.8 130.4 L 126.8 125.2 M 131.2 131.0 L 132.8 125.8"/>
                  <!-- Refined mustache arch ticks -->
                  <path d="M 98.5 103.5 L 101.5 100.8 M 102.5 101.2 L 105.5 98.8 M 106.8 100.2 L 109.5 98.0 M 111.5 100.0 L 113.8 97.8 M 116.2 100.4 L 118.4 98.2 M 121.0 101.2 L 123.0 99.0 M 125.6 102.4 L 127.6 100.2 M 130.2 103.8 L 132.0 101.8 M 134.4 105.5 L 136.0 103.6 M 138.0 107.6 L 139.4 105.8"/>
                  <!-- Compact soul-patch cluster under lower lip -->
                  <path d="M 121.5 115.6 L 123.2 119.2 M 124.2 116.2 L 125.8 120.0 M 126.8 116.8 L 128.2 120.6 M 129.4 117.4 L 130.4 121.2 M 131.8 118.0 L 132.4 121.4"/>
                </g>

                <!-- 1:1 Sculpted masculine nose (10x-grid calibrated tip (145.3,92.8), under-tip hook (136.5,100.2) & fine crescent nostril!) -->
                <path d="M 144.8 93.2 L 141.4 98.2 L 138.2 99.6 L 140.4 96.4 Z" fill="#b47564" opacity="0.88"/>
                <!-- Upper nose-root shadow anchor -->
                <path d="M 139.5 76.2 L 140.6 81.2" fill="none" stroke="#452f35" stroke-width="1.35" stroke-linecap="round"/>
                <!-- Luminous coral-red nose bridge contour matching ref (#eb6d63) -->
                <path d="M 140.6 81.2 L 145.3 92.8" fill="none" stroke="#eb6d63" stroke-width="1.35" stroke-linecap="round"/>
                <!-- Under-nose tip contour transitioning to clean warm brown (#5c3c3c) with exact lower hook -->
                <path d="M 145.3 92.8 C 144.6 94.2, 142.8 95.6, 140.8 97.2 L 136.5 100.2" fill="none" stroke="#5c3c3c" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- Sleek refined crescent nostril (10x-grid exact: thinner & warm-brown!) -->
                <path d="M 128.4 95.8 C 130.8 94.6, 133.4 94.6, 135.2 95.6" fill="none" stroke="#5c3b3a" stroke-width="1.25" stroke-linecap="round"/>

                <!-- 1:1 Brow-bone / glabella sculpted bone lines & eye-socket shadows -->
                <!-- Left brow-bone upper crease (warm terracotta stroke + soft inner bone shade) -->
                <path d="M 136.3 55.8 C 138.2 59.8, 139.3 63.6, 139.0 66.8 C 138.8 68.0, 138.2 68.8, 137.8 69.2 C 138.2 66.5, 137.6 62.5, 136.3 55.8 Z"
                      fill="#d98f75" opacity="0.52"/>
                <path d="M 136.3 55.8 C 138.2 59.8, 139.4 63.8, 138.8 68.2" fill="none" stroke="#bd7764" stroke-width="1.3" stroke-linecap="round"/>
                <!-- Right brow-bone upper vertical ridge sweeping down into nose-root corner (key masculine bone line!) -->
                <path d="M 145.0 62.4 C 145.2 65.2, 145.1 67.6, 144.8 69.5" fill="none" stroke="#bd7764" stroke-width="1.2" stroke-linecap="round"/>
                <path d="M 144.8 68.6 C 144.4 70.8, 143.3 72.2, 142.0 73.4 L 139.6 76.2" fill="none" stroke="#3c2a32" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- Sculpted orbital socket shadows under brows (calibrated soft warm-apricot shade matching ref!) -->
                <path d="M 119.5 64.5 L 136.5 70.0 L 130.5 73.8 L 125.0 69.2 Z" fill="#d4927a" opacity="0.72"/>
                <path d="M 139.8 75.2 L 154.0 77.2 L 151.6 79.0 L 145.6 77.8 L 140.2 77.0 Z" fill="#b47663" opacity="0.86"/>
                <!-- Subtle lower-left eyelid under-eye shadow wedge -->
                <path d="M 119.8 76.8 L 128.0 75.2 L 124.8 77.2 Z" fill="#ca866f" opacity="0.78"/>

                <!-- 1:1 BALANCED SLEEK WOLF EYES (10x-grid exact height, medium-bold 2.3px wedge lash & aligned right eye!) -->
                <g class="roy-eyes-open">
                  <!-- Near Left Eye: fuller balanced almond opening + medium-bold crisp dark lash wedge -->
                  <path d="M 102.0 65.8 C 110.2 65.6, 119.2 67.2, 126.0 72.4 C 124.2 74.6, 115.6 73.2, 108.4 70.2 C 105.2 68.8, 103.2 67.2, 102.0 65.8 Z" fill="#fef4f1"/>
                  <g clip-path="url(#roy-eyel-${uid})">
                    <g class="roy-irisl">
                      <!-- Warm-brown iris centered to look directly at camera (cx=114.4, balanced sclera on both sides!) -->
                      <ellipse cx="114.4" cy="69.2" rx="5.0" ry="4.6" fill="#8e5c5b"/>
                      <!-- Deep cool-brown upper iris shadow band -->
                      <path d="M 108.8 65.2 L 120.0 66.2 L 119.8 69.5 L 108.8 68.8 Z" fill="#463138"/>
                      <!-- Compact crisp pupil looking straight at camera -->
                      <circle cx="114.4" cy="69.2" r="1.65" fill="#26191e"/>
                      <!-- Sharp bright specular glint -->
                      <path d="M 116.8 69.2 L 118.8 69.8 L 118.2 71.5 L 116.4 70.8 Z" fill="#ffffff"/>
                      <circle cx="111.2" cy="68.5" r="0.65" fill="#f7e6e4" opacity="0.82"/>
                    </g>
                    <!-- Soft mauve-rose upper sclera shadow cast by upper lash -->
                    <path d="M 101.5 65.0 C 110.2 64.6, 119.2 66.2, 126.6 71.8 L 126.0 73.4 C 118.6 68.6, 110.2 67.4, 102.0 67.5 Z" fill="#bc9297" opacity="0.56"/>
                  </g>
                  <!-- Medium-bold sculpted upper lash wedge (2.3px solid middle tapering to sharp outer/inner tips!) -->
                  <path d="M 100.8 65.2 C 110.4 64.0, 119.8 65.6, 128.0 71.6 C 127.0 71.6, 125.8 71.0, 124.8 70.2 C 125.6 71.4, 126.2 72.6, 126.2 73.8 C 124.4 71.4, 121.8 69.4, 118.8 68.2 C 113.0 66.4, 106.8 66.4, 102.6 67.0 Z" fill="#2b1e25"/>
                  <!-- Outer-left angled lower corner + ultra-clean warm lower lid + coral inner tear-duct accent -->
                  <path d="M 101.8 66.2 L 108.6 70.2" fill="none" stroke="#5d4042" stroke-width="1.35" stroke-linecap="round"/>
                  <path d="M 108.6 70.2 C 114.8 72.6, 120.8 74.0, 125.2 74.6" fill="none" stroke="#b67668" stroke-width="1.0" stroke-linecap="round"/>
                  <path d="M 123.6 73.0 L 125.8 74.6 L 125.2 71.8 Z" fill="#df6160" opacity="0.84"/>
                  <!-- Crisp angled upper eyelid crease -->
                  <path d="M 114.0 62.4 C 119.6 63.6, 124.8 66.6, 128.8 70.6" fill="none" stroke="#9e6759" stroke-width="1.15" stroke-linecap="round"/>

                  <!-- Far Right Eye: centered iris looking directly at camera matching near eye! -->
                  <path d="M 140.0 78.4 C 144.8 78.6, 148.8 80.6, 151.0 83.8 C 148.4 85.8, 143.6 84.4, 140.4 81.0 Z" fill="#fef4f1"/>
                  <g clip-path="url(#roy-eyer-${uid})">
                    <g class="roy-irisr">
                      <!-- Centered iris (cx=145.4, cy=81.4) directly meeting camera gaze! -->
                      <ellipse cx="145.4" cy="81.4" rx="3.5" ry="3.7" fill="#885756"/>
                      <path d="M 141.6 78.0 L 149.2 79.2 L 149.0 81.6 L 141.6 80.8 Z" fill="#442f36"/>
                      <circle cx="145.4" cy="81.4" r="1.35" fill="#26191e"/>
                      <path d="M 146.6 81.4 L 148.0 82.0 L 147.6 83.3 L 146.2 82.7 Z" fill="#ffffff"/>
                      <circle cx="143.2" cy="80.8" r="0.55" fill="#ffffff" opacity="0.85"/>
                    </g>
                    <path d="M 139.8 77.8 C 144.6 77.8, 149.0 79.8, 151.6 83.4 L 151.0 84.6 C 148.4 81.2, 144.4 79.6, 140.2 79.6 Z" fill="#bc9297" opacity="0.54"/>
                  </g>
                  <!-- Medium-bold solid sculpted upper lash wedge with crisp outer wing (2.1px solid middle!) -->
                  <path d="M 139.8 77.4 C 144.8 77.2, 149.4 79.2, 153.4 84.2 C 151.6 84.2, 150.2 83.6, 149.2 82.6 C 147.2 80.4, 144.2 79.2, 140.0 79.2 Z" fill="#2b1e25"/>
                  <path d="M 140.8 81.4 C 143.6 83.8, 146.6 85.0, 148.8 85.4" fill="none" stroke="#a96b5d" stroke-width="1.0" stroke-linecap="round"/>
                  <path d="M 148.4 85.2 L 150.4 84.0" fill="none" stroke="#df6160" stroke-width="1.0" stroke-linecap="round"/>
                  <path d="M 141.2 76.6 C 145.2 76.8, 148.6 78.0, 150.6 79.6" fill="none" stroke="#9e6759" stroke-width="1.05" stroke-linecap="round"/>
                  <path d="M 142.0 83.6 C 144.2 85.2, 146.4 86.0, 147.8 86.2" fill="none" stroke="#c8846e" stroke-width="0.95" stroke-linecap="round"/>
                </g>

                <!-- BLINK (aligned 1:1 with Roy's 3/4 sloping eye sockets!) -->
                <g class="roy-eyes-blink" opacity="0">
                  <path d="M 101.8 66.8 Q 114.2 73.2, 126.0 73.6" fill="none" stroke="#2b1e25" stroke-width="2.5" stroke-linecap="round"/>
                  <path d="M 140.2 80.4 Q 145.8 84.8, 151.4 84.4" fill="none" stroke="#2b1e25" stroke-width="2.3" stroke-linecap="round"/>
                </g>

                <!-- DONE HAPPY CHARISMATIC WINK (near left eye confident wink crescent + far right eye sharp & sparkling open!) -->
                <g class="roy-eyes-happy" opacity="0">
                  <!-- Near Left Eye: charismatic roguish winking crescent aligned 1:1 with Roy's 3/4 wolf-eye socket -->
                  <path d="M 111.5 63.4 C 117.5 64.2, 122.8 66.8, 126.8 70.6" fill="none" stroke="#9e6759" stroke-width="1.08" stroke-linecap="round" opacity="0.88"/>
                  <path d="M 101.6 67.6
                           C 109.2 64.6, 118.2 66.2, 126.2 73.4
                           C 125.4 74.2, 124.4 74.2, 123.6 73.6
                           C 117.2 68.4, 109.4 66.8, 102.4 69.2
                           C 101.4 69.2, 101.0 68.2, 101.6 67.6 Z"
                        fill="#2b1e25"/>
                  <path d="M 107.6 71.8 C 113.2 73.4, 118.8 74.6, 123.4 75.4" fill="none" stroke="#c07e6b" stroke-width="0.95" stroke-linecap="round" opacity="0.72"/>
                  <!-- Far Right Eye: sharp confident open wolf eye meeting camera with crisp glint -->
                  <path d="M 140.0 78.4 C 144.8 78.6, 148.8 80.6, 151.0 83.8 C 148.4 85.8, 143.6 84.4, 140.4 81.0 Z" fill="#fef4f1"/>
                  <g clip-path="url(#roy-eyer-${uid})">
                    <ellipse cx="145.4" cy="81.4" rx="3.5" ry="3.7" fill="#885756"/>
                    <path d="M 141.6 78.0 L 149.2 79.2 L 149.0 81.6 L 141.6 80.8 Z" fill="#442f36"/>
                    <circle cx="145.4" cy="81.4" r="1.35" fill="#26191e"/>
                    <path d="M 146.5 81.2 L 148.2 81.9 L 147.7 83.4 L 146.1 82.7 Z" fill="#ffffff"/>
                    <circle cx="143.1" cy="80.7" r="0.65" fill="#ffffff" opacity="0.90"/>
                    <path d="M 139.8 77.8 C 144.6 77.8, 149.0 79.8, 151.6 83.4 L 151.0 84.6 C 148.4 81.2, 144.4 79.6, 140.2 79.6 Z" fill="#bc9297" opacity="0.48"/>
                  </g>
                  <path d="M 139.8 77.4 C 144.8 77.2, 149.4 79.2, 153.4 84.2 C 151.6 84.2, 150.2 83.6, 149.2 82.6 C 147.2 80.4, 144.2 79.2, 140.0 79.2 Z" fill="#2b1e25"/>
                  <path d="M 140.8 81.4 C 143.6 83.8, 146.6 85.0, 148.8 85.4" fill="none" stroke="#a96b5d" stroke-width="1.0" stroke-linecap="round"/>
                  <path d="M 148.4 85.2 L 150.4 84.0" fill="none" stroke="#df6160" stroke-width="1.0" stroke-linecap="round"/>
                  <path d="M 141.2 76.6 C 145.2 76.8, 148.6 78.0, 150.6 79.6" fill="none" stroke="#9e6759" stroke-width="1.05" stroke-linecap="round"/>
                  <path d="M 142.0 83.6 C 144.2 85.2, 146.4 86.0, 147.8 86.2" fill="none" stroke="#c8846e" stroke-width="0.95" stroke-linecap="round"/>
                </g>

                <!-- OOPS MATURE ALERT FLUSTER (1:1 handsome wolf eyes with contracted alert irises + lineless cheek sweat drop, ZERO goofy cartoon > O!) -->
                <g class="roy-eyes-oops" opacity="0">
                  <!-- Near Left Eye: sharp widened almond opening with contracted alert dark-brown iris -->
                  <path d="M 101.6 65.4 C 110.2 65.0, 119.4 66.8, 126.4 72.4 C 124.2 75.0, 115.2 73.6, 108.0 70.4 C 104.8 68.8, 102.8 67.2, 101.6 65.4 Z" fill="#fef4f1"/>
                  <g clip-path="url(#roy-eyel-${uid})">
                    <g transform="translate(115.0, 69.5)">
                      <ellipse cx="0" cy="0" rx="3.7" ry="3.5" fill="#8e5c5b"/>
                      <path d="M -3.7 -3.0 L 3.7 -2.4 L 3.5 0.2 L -3.7 -0.4 Z" fill="#463138"/>
                      <circle cx="0" cy="0" r="1.35" fill="#22161b"/>
                      <circle cx="1.6" cy="-0.4" r="0.85" fill="#ffffff"/>
                    </g>
                    <path d="M 101.5 64.6 C 110.2 64.2, 119.2 65.8, 126.6 71.4 L 126.0 72.8 C 118.6 68.0, 110.2 66.8, 102.0 67.0 Z" fill="#bc9297" opacity="0.48"/>
                  </g>
                  <path d="M 100.8 65.0 C 110.4 63.8, 119.8 65.4, 128.0 71.6 C 127.0 71.6, 125.8 71.0, 124.8 70.2 C 125.6 71.4, 126.2 72.6, 126.2 73.8 C 124.4 71.4, 121.8 69.4, 118.8 68.2 C 113.0 66.4, 106.8 66.4, 102.6 67.0 Z" fill="#2b1e25"/>
                  <path d="M 101.8 66.2 L 108.6 70.4 C 114.8 72.8, 120.8 74.2, 125.2 74.8" fill="none" stroke="#9d6458" stroke-width="1.05" stroke-linecap="round"/>
                  <path d="M 114.0 62.2 C 119.6 63.4, 124.8 66.4, 128.8 70.4" fill="none" stroke="#9e6759" stroke-width="1.15" stroke-linecap="round"/>

                  <!-- Far Right Eye: sharp widened opening with contracted alert iris, strictly inside right cheek -->
                  <path d="M 140.0 78.2 C 144.8 78.2, 149.0 80.4, 151.2 83.8 C 148.4 86.0, 143.4 84.6, 140.2 81.0 Z" fill="#fef4f1"/>
                  <g clip-path="url(#roy-eyer-${uid})">
                    <g transform="translate(145.6, 81.6)">
                      <ellipse cx="0" cy="0" rx="2.65" ry="2.8" fill="#885756"/>
                      <path d="M -2.7 -2.4 L 2.7 -1.8 L 2.5 0.2 L -2.7 -0.3 Z" fill="#442f36"/>
                      <circle cx="0" cy="0" r="1.05" fill="#22161b"/>
                      <circle cx="1.1" cy="-0.3" r="0.65" fill="#ffffff"/>
                    </g>
                    <path d="M 139.8 77.6 C 144.6 77.6, 149.0 79.6, 151.6 83.2 L 151.0 84.2 C 148.4 80.8, 144.4 79.2, 140.2 79.2 Z" fill="#bc9297" opacity="0.46"/>
                  </g>
                  <path d="M 139.8 77.2 C 144.8 77.0, 149.4 79.0, 153.2 84.0 C 151.6 84.0, 150.2 83.4, 149.2 82.4 C 147.2 80.2, 144.2 79.0, 140.0 79.0 Z" fill="#2b1e25"/>
                  <path d="M 140.8 81.4 C 143.6 83.8, 146.6 85.0, 148.8 85.4" fill="none" stroke="#a96b5d" stroke-width="1.0" stroke-linecap="round"/>

                  <!-- Sleek lineless translucent ice-blue anime sweat drop cleanly on left temple/cheek skin (NEVER pasted over hair!) -->
                  <g class="roy-sweat">
                    <path d="M 91.5 72.5 C 91.5 72.5, 97.4 82.2, 97.4 86.8 C 97.4 90.4, 94.8 93.2, 91.5 93.2 C 88.2 93.2, 85.6 90.4, 85.6 86.8 C 85.6 82.2, 91.5 72.5, 91.5 72.5 Z"
                          fill="url(#roy-sweat-${uid})" opacity="0.92"/>
                    <ellipse cx="89.6" cy="85.2" rx="1.5" ry="3.0" transform="rotate(-12 89.6 85.2)" fill="#ffffff" opacity="0.92"/>
                  </g>
                </g>

                <!-- 1:1 SCULPTED ANGULAR DARK-CHARCOAL EYEBROWS (50/50-locked to brow-ridge peak!) -->
                <g class="roy-brows">
                  <path class="roy-brow-l" d="M 95.5 56.2 L 113.0 53.2 L 138.2 66.2 L 136.5 69.8 L 112.2 58.2 L 95.5 58.2 Z" fill="#42343c"/>
                  <path class="roy-brow-r" d="M 143.6 71.2 L 155.4 73.2 L 156.8 77.2 L 154.8 78.2 L 142.6 75.0 Z" fill="#42343c"/>
                </g>

                <!-- MOUTH STATES (1:1 refined wavy lip line: thin graceful center, subtle upper-lip arch near right, crisp tapered corners!) -->
                <g class="roy-m-norm">
                  <!-- Soft faint upper corner dimple accent -->
                  <path d="M 105.6 103.3 C 106.8 102.6, 108.0 102.7, 109.0 103.3" fill="none" stroke="#c07b69" stroke-width="0.9" stroke-linecap="round"/>
                  <!-- Main thin graceful wavy lip contour (NOT flat, NOT thick!) -->
                  <path d="M 105.8 103.9 C 108.5 105.8, 114.2 106.4, 121.2 107.6 C 126.5 108.4, 130.6 109.7, 132.8 110.6 C 134.2 110.2, 135.4 110.3, 136.6 111.4 C 137.4 112.4, 138.2 113.2, 139.2 112.6"
                        fill="none" stroke="#6b403c" stroke-width="0.95" stroke-linecap="round" stroke-linejoin="round"/>
                  <!-- Delicate crisp tapered corner weights (left corner dimple + right corner dip) -->
                  <path d="M 105.5 103.8 C 106.8 104.9, 108.4 105.5, 110.4 105.9" fill="none" stroke="#3c262b" stroke-width="1.3" stroke-linecap="round"/>
                  <path d="M 136.6 111.5 C 137.4 112.5, 138.2 113.3, 139.3 112.6" fill="none" stroke="#3c262b" stroke-width="1.3" stroke-linecap="round"/>
                </g>
                <path class="roy-m-think" d="M 110 108.5 Q 124 109.2, 137 112.2" fill="none" stroke="#5c3631" stroke-width="1.45" stroke-linecap="round" opacity="0"/>
                <path class="roy-m-coding" d="M 108 107.5 Q 123 109.8, 138 112.8" fill="none" stroke="#5c3631" stroke-width="1.5" stroke-linecap="round" opacity="0"/>
                <path class="roy-m-happy" d="M 105 103.5 Q 122 114.5, 139.5 112.5" fill="none" stroke="#5c3631" stroke-width="1.65" stroke-linecap="round" opacity="0"/>
                <g class="roy-m-oops" opacity="0">
                  <!-- Tense mature uneven grimace ('唔…') with subtle lower-lip shadow -->
                  <path d="M 107.5 111.4 C 113.5 109.2, 120.5 111.6, 127.0 110.2 C 131.0 109.4, 134.5 111.0, 137.0 113.2" fill="none" stroke="#4f2c28" stroke-width="1.55" stroke-linecap="round"/>
                  <path d="M 118.5 115.2 C 122.0 115.8, 125.8 115.6, 128.8 114.6" fill="none" stroke="#c07f6c" stroke-width="1.15" stroke-linecap="round" opacity="0.72"/>
                </g>
              </g>

              <!-- LAYER 4: FOUNTAIN-ARCH HAIR RISING UP FROM HAIRLINE PART (140,44) THEN CURVING GRACEFULLY TO BOTH SIDES (1:1 8x-Grid Sculpt!) -->
              <g class="roy-bangs">
                <!-- A. RIGHT-SIDE FOUNTAIN CURLS (rises UP from part (140,44), arches HIGH & WIDE right, then curls INWARD at every tip!) -->
                <!-- A0. Deep slate temple volume strictly OUTSIDE right forehead (144,44)->(151,50)->(155,65)->(157.4,77.2)->behind eye-socket (150.8,86.2) -->
                <path d="M 140.5 43.8
                         C 146.5 34.0, 154.5 31.0, 162.5 38.0
                         C 169.5 44.5, 173.5 57.0, 171.5 72.0
                         C 169.5 79.5, 164.5 85.0, 158.0 87.5
                         C 161.2 80.5, 162.2 73.5, 160.2 66.5
                         C 159.8 75.5, 157.0 83.2, 150.8 86.2
                         C 154.5 83.0, 157.0 79.8, 157.4 77.2
                         C 156.8 73.5, 155.4 68.5, 154.5 63.5
                         C 153.4 57.5, 152.5 52.5, 151.2 49.8
                         C 149.8 46.8, 147.6 44.6, 143.5 43.8 Z"
                      fill="#6c6d82"/>

                <!-- A1. Top-most upward-shooting coral crescent spike (shoots UP from part to apex (149,6) then sweeps down-right in a wide C-arc!) -->
                <path d="M 143.5 38.0
                         C 150.0 25.0, 153.5 14.0, 148.5 5.8
                         C 158.5 10.5, 164.5 20.5, 162.2 31.5
                         C 158.0 32.0, 151.0 34.5, 143.5 38.0 Z"
                      fill="#ff8784"/>
                <path d="M 143.5 38.0
                         C 149.2 26.5, 152.5 17.0, 150.5 10.0
                         C 156.5 14.5, 160.2 22.8, 157.5 31.8
                         C 153.5 32.8, 148.5 35.0, 143.5 38.0 Z"
                      fill="#ffccc8"/>

                <!-- A2. Upper-right wide arching C-curl (rises from part (140,43) -> arches high to (166,27) -> curls down & inward to (172,46)!) -->
                <path d="M 140.5 43.5
                         C 146.5 32.0, 156.5 26.5, 166.5 27.5
                         C 174.5 28.5, 177.5 36.5, 172.2 46.5
                         C 173.8 39.0, 170.5 33.8, 163.5 32.8
                         C 156.2 31.8, 148.5 36.0, 140.5 43.5 Z"
                      fill="#ff8480"/>
                <path d="M 140.5 43.5
                         C 147.2 33.8, 156.5 29.8, 164.8 31.2
                         C 171.2 32.4, 173.5 37.8, 171.0 44.5
                         C 170.5 39.2, 166.8 35.8, 160.2 35.8
                         C 153.5 35.8, 147.2 38.8, 140.5 43.5 Z"
                      fill="#8b889c"/>

                <!-- A3. Main outer billowing sickle wave (arches UP-RIGHT from (141,43) to (163,34) -> swings wide to (179,60) -> curls INWARD to (174,74)!) -->
                <path d="M 141.0 43.5
                         C 148.5 34.0, 158.5 31.5, 166.8 37.5
                         C 176.2 44.2, 181.2 56.5, 179.2 66.5
                         C 178.0 71.0, 175.8 73.8, 173.5 75.0
                         C 176.2 69.0, 176.5 60.5, 171.5 52.0
                         C 166.2 43.2, 157.5 38.5, 147.5 41.2
                         C 145.0 42.0, 143.0 42.8, 141.0 43.5 Z"
                      fill="url(#roy-hair-coral-${uid})"/>
                <!-- Silky pale-blush inner ribbon hugging A3 curve -->
                <path d="M 142.5 42.8
                         C 149.8 35.2, 158.8 33.8, 166.2 40.2
                         C 173.8 46.8, 177.8 57.5, 175.8 68.5
                         C 175.0 59.5, 171.0 50.2, 163.8 44.2
                         C 157.2 38.8, 149.5 39.0, 142.5 42.8 Z"
                      fill="#ffd4d0" opacity="0.88"/>

                <!-- A4. Full-bodied mid-right silver-to-coral inward-curling wave (arches from (141,44) -> curves wide through (170,56) -> hooks inward to (165,84)!) -->
                <path d="M 141.2 43.8
                         C 149.5 37.5, 159.5 39.2, 166.5 47.8
                         C 173.5 56.5, 174.5 70.5, 167.5 82.5
                         C 166.5 84.0, 165.2 85.0, 164.0 85.6
                         C 168.5 76.0, 169.0 64.5, 162.8 54.5
                         C 157.8 46.5, 150.0 43.2, 141.2 43.8 Z"
                      fill="#c8c0ce"/>
                <!-- Coral rim hugging outer edge of A4 -->
                <path d="M 164.5 46.0 C 172.5 55.2, 174.2 69.2, 166.5 83.2 C 170.5 71.2, 169.8 58.2, 161.8 48.0 Z" fill="#ff9c98" opacity="0.86"/>

                <!-- A5. Iconic long graceful lower-right inward-hooking coral tendril (curves out around (166,76) -> hooks inward to (154,96)!) -->
                <path d="M 157.5 55.0
                         C 166.5 63.5, 169.5 76.5, 164.2 87.5
                         C 161.2 92.8, 157.5 95.5, 153.8 96.5
                         C 157.5 92.5, 160.2 87.2, 161.2 80.5
                         C 162.2 72.5, 160.5 64.5, 155.5 57.0 Z"
                      fill="#ff8f8b"/>
                <path d="M 156.5 56.0 C 163.5 64.5, 165.5 75.5, 160.5 86.2 C 162.2 76.5, 161.2 67.5, 155.2 58.2 Z" fill="#a8a2b4" opacity="0.72"/>
                <!-- Delicate inner companion coral curl near eye-socket (159,66 -> 153,88) -->
                <path d="M 159.2 65.0 C 162.2 73.5, 160.5 82.0, 153.5 88.2 C 157.5 81.5, 158.8 74.5, 157.2 67.0 Z" fill="#ff9e96" opacity="0.88"/>

                <!-- A6. Crisp rising fountain stem springing UP from hairline part (140,44) -> arching cleanly into right locks! -->
                <path d="M 140.2 44.0
                         C 143.5 34.5, 148.5 24.5, 156.5 18.5
                         C 158.5 22.5, 156.5 28.0, 152.0 33.0
                         C 147.8 37.5, 144.2 41.2, 140.2 44.0 Z"
                      fill="#dcd5e2"/>
                <path d="M 140.2 44.0 C 142.8 34.0, 145.5 24.0, 144.5 14.5 C 149.2 19.5, 150.5 27.5, 146.8 35.5 C 144.8 39.2, 142.5 42.0, 140.2 44.0 Z"
                      fill="#cfc7d6"/>

                <!-- B. UNIFIED SEAMLESS CROWN & LEFT HAIR COLOR BLOCKS (1:1 Ref: flowing upturned wispy tips, ZERO straight parallel strands!) -->
                <!-- B1. Deep plum-slate hairline root shadow & crown under-layer (#6f6b80) -->
                <path d="M 140.2 44.0
                         C 138.0 38.5, 136.0 35.2, 134.0 34.0
                         L 132.5 38.0
                         C 129.5 34.8, 126.2 33.2, 123.0 33.0
                         L 124.2 36.5
                         C 118.0 34.2, 110.0 34.8, 100.5 38.8
                         C 90.0 43.2, 79.0 49.5, 69.0 56.5
                         C 56.0 57.5, 44.5 55.5, 36.5 50.2
                         C 44.0 34.0, 62.0 16.0, 90.0 5.5
                         C 112.0 0.2, 132.0 2.8, 144.5 18.0
                         C 145.5 27.0, 143.5 36.5, 140.2 44.0 Z"
                      fill="#6f6b80"/>

                <!-- B2. Single cohesive mid lilac-silver crown body with staggered UPTURNED flowing plumes (#b8b0be) -->
                <path d="M 140.2 43.2
                         C 143.8 32.0, 144.8 20.5, 141.2 12.2
                         C 135.5 3.2, 123.0 0.8, 109.5 4.2
                         C 99.5 6.8, 91.5 9.8, 84.5 11.2
                         C 91.0 6.8, 86.5 3.8, 76.5 6.2
                         C 70.0 7.8, 65.5 10.5, 62.5 13.5
                         C 68.5 11.5, 75.5 12.0, 81.0 14.8
                         C 71.0 18.2, 62.0 18.5, 54.0 15.6
                         C 60.5 24.5, 73.5 29.2, 88.5 28.0
                         C 74.0 30.8, 59.0 33.0, 46.5 37.8
                         C 53.5 39.2, 61.5 38.8, 70.5 36.2
                         C 58.0 44.5, 45.5 50.8, 34.5 48.8
                         C 44.5 56.5, 61.5 56.8, 78.5 49.2
                         C 92.5 42.5, 105.0 34.2, 118.0 31.2
                         C 129.0 29.2, 136.5 33.8, 140.2 43.2 Z"
                      fill="#b8b0be"/>

                <!-- B3. Sculptural curved shadow grooves (NO parallel lines: varied angles, open airy silver body, upturned tips!) -->
                <!-- Groove 1: Soft curved top-right crown dome shadow hugging round skull volume -->
                <path d="M 105.5 6.6 C 117.0 3.8, 128.0 6.5, 136.5 17.2 C 127.8 9.8, 117.5 8.0, 105.5 9.2 Z" fill="#7c768a" opacity="0.88"/>
                <!-- Groove 2: Upper-crown curved boomerang comma (arches UP-RIGHT then hooks smoothly into right crown!) -->
                <path d="M 86.5 21.8 C 97.0 13.5, 111.5 9.5, 123.5 12.4 C 128.5 13.6, 131.8 17.0, 133.2 21.8 C 128.5 17.0, 121.5 15.4, 112.0 16.8 C 102.2 18.2, 94.0 21.0, 86.5 21.8 Z" fill="#746f83"/>
                <!-- Groove 3: Deep concave-up wave trough under iconic upturned left crest (scoops down to y=30 then flicks UP to tip 54.5,16.2!) -->
                <path d="M 54.5 16.2 C 64.5 27.2, 81.5 31.5, 97.5 28.4 C 102.8 27.4, 107.0 25.2, 110.5 22.2 C 102.5 25.2, 93.0 26.8, 81.5 26.0 C 70.0 25.2, 60.8 21.8, 54.5 16.2 Z" fill="#716c81"/>
                <!-- Groove 4: Short organic outer-left tucked pocket (ONLY near outer edge — keeps mid-crown silver open & painterly, ZERO parallel stripes!) -->
                <path d="M 46.8 38.2 C 53.5 41.2, 62.5 40.5, 71.0 36.2 C 64.0 38.2, 55.5 39.2, 46.8 38.2 Z" fill="#7a7488" opacity="0.78"/>
                <!-- Groove 5: Soft upturned underside shadow beneath lower-mid wing tip (scoops cleanly under y=56 then curls UP to tip 35,49.4!) -->
                <path d="M 35.0 49.4 C 45.0 57.0, 61.5 57.6, 76.0 51.2 C 81.5 48.8, 86.2 45.8, 90.0 42.5 C 83.2 46.5, 75.5 50.2, 66.5 52.8 C 54.5 56.2, 43.8 54.8, 35.0 49.4 Z" fill="#777286" opacity="0.86"/>

                <!-- B4. Broad luminous lilac-silver highlight plumes — every tip lifts & flares UPWARD gracefully! -->
                <!-- Highlight 1: Top crown dome sunlit crest arching smoothly from (143,17) over (117,2) -> flicking up-left -->
                <path d="M 86.0 7.2 C 100.5 2.0, 118.5 0.8, 132.5 6.8 C 137.5 9.0, 141.0 13.0, 143.0 17.5 C 138.0 11.2, 129.5 6.8, 117.5 5.2 C 105.5 3.8, 95.5 5.2, 86.0 7.2 Z" fill="#d8d0dd"/>
                <!-- Highlight 2: Iconic bold upturned upper-left feather crest (full concave-up sweep lifting airily UP to 54,15.6!) -->
                <path d="M 54.0 15.6 C 65.5 22.8, 81.5 24.2, 98.0 17.2 C 110.0 12.2, 121.5 10.2, 132.5 17.8 C 122.5 7.5, 108.5 6.8, 94.5 12.2 C 79.5 18.2, 66.2 20.5, 54.0 15.6 Z" fill="#d4cbd8"/>
                <!-- Soft icy-sky catchlight kissing just the upturned tip of Highlight 2 -->
                <path d="M 54.0 15.6 C 59.8 19.0, 66.5 20.0, 73.0 19.0 C 66.2 18.4, 60.0 17.4, 54.0 15.6 Z" fill="#b4e8ff" opacity="0.86"/>
                <!-- Highlight 3: Lush open mid-crown silver swell curving gracefully out from right crown & softening outward -->
                <path d="M 134.5 25.5 C 126.0 16.5, 112.5 15.8, 98.5 22.2 C 88.0 27.2, 77.5 32.2, 64.5 33.8 C 75.5 35.0, 88.0 31.8, 100.5 26.2 C 114.0 20.5, 124.5 19.5, 134.5 25.5 Z" fill="#d0c8d6" opacity="0.92"/>
                <!-- Highlight 4: Broad sweeping lower-mid wing plume (arcs down-left then CURVES UPWARD & AIRILY into fluttering tip 35.5,48.8!) -->
                <path d="M 105.0 32.0 C 93.5 38.8, 81.5 47.8, 65.5 52.2 C 53.0 55.6, 42.5 54.0, 35.5 48.8 C 45.8 51.8, 57.5 51.0, 70.0 46.2 C 83.2 41.2, 94.2 35.8, 105.0 32.0 Z" fill="#d5cdd9"/>
                <!-- Soft icy-sky tip accent on the upturned wing tip (35.5, 48.8) -->
                <path d="M 35.5 48.8 C 40.8 51.6, 47.2 52.4, 53.5 51.5 C 47.2 51.0, 41.2 50.0, 35.5 48.8 Z" fill="#a8e4ff" opacity="0.82"/>
                <!-- Sunlit coral-pink rim accent hugging top-right crown arch -->
                <path d="M 124.0 3.2 C 134.5 4.8, 142.8 11.8, 146.5 22.2 C 143.2 14.5, 136.5 8.2, 126.0 5.2 Z" fill="#ff8f8c" opacity="0.88"/>

                <!-- E. ICONIC FOUNTAIN-ARCHING HANGING SILVER BANG STRAND + COMPANION FOREHEAD WISP (clean color blocks, zero harsh outlines!) -->
                <g class="roy-strand">
                  <!-- Small delicate inner forehead wisp hugging inside edge of main strand -->
                  <path d="M 116.2 31.5 C 113.0 36.0, 111.5 42.0, 111.6 48.8 C 113.4 43.2, 115.2 38.0, 118.2 33.8 Z"
                        fill="#c3bccb"/>
                  <!-- Main iconic hanging silver lock: rises UP from hairline part (140,42) to high arch (128,14) then sweeps gracefully down-left across left brow! -->
                  <path d="M 140.0 42.2
                           C 143.0 26.8, 137.5 14.0, 126.5 14.5
                           C 114.5 15.5, 105.0 32.0, 100.5 54.0
                           C 99.0 61.5, 98.0 67.5, 97.8 72.8
                           C 103.0 60.5, 107.2 48.5, 112.5 36.5
                           C 118.8 23.5, 126.5 18.2, 132.5 20.5
                           C 136.5 22.0, 138.8 29.5, 140.0 42.2 Z"
                        fill="#d2cad8"/>
                  <path d="M 132.5 19.5 C 120.0 23.5, 110.5 38.5, 101.0 66.0 C 107.5 48.5, 115.5 32.5, 130.5 22.0 Z" fill="#9a95ab" opacity="0.52"/>
                  <!-- Delicate hairline edge separation only where strand crosses skin -->
                  <path d="M 112.5 36.5 C 107.2 48.5, 103.0 60.5, 97.8 72.8" fill="none" stroke="#858096" stroke-width="0.65" stroke-linecap="round"/>
                </g>
              </g>
            </g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, headRot: 0, hairRot: 0, strandRot: 0, fxX: 0, fxY: 0, browL: 0, browR: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.roy-root'),
        hairBack: host.querySelector('.roy-hair-back'),
        head: host.querySelector('.roy-head'),
        strand: host.querySelector('.roy-strand'),
        face: host.querySelector('.roy-face'),
        browL: host.querySelector('.roy-brow-l'),
        browR: host.querySelector('.roy-brow-r'),
        eyesOpen: host.querySelector('.roy-eyes-open'),
        irisL: host.querySelector('.roy-irisl'),
        irisR: host.querySelector('.roy-irisr'),
        eyesBlink: host.querySelector('.roy-eyes-blink'),
        eyesHappy: host.querySelector('.roy-eyes-happy'),
        eyesOops: host.querySelector('.roy-eyes-oops'),
        sweat: host.querySelector('.roy-sweat'),
        mNorm: host.querySelector('.roy-m-norm'),
        mThink: host.querySelector('.roy-m-think'),
        mCoding: host.querySelector('.roy-m-coding'),
        mHappy: host.querySelector('.roy-m-happy'),
        mOops: host.querySelector('.roy-m-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));
      const breeze = Math.sin(t * 2.0) + Math.sin(t * 3.5) * 0.3;

      let tTx = mx * 1.0;
      let tTy = Math.sin(t * 1.85) * 1.0 + my * 0.55;
      let tHeadRot = mx * 1.6 + Math.sin(t * 1.35) * 0.65 + pokeWave * 3.5;
      let tHairRot = tHeadRot * 0.90 + breeze * 0.65;
      let tStrandRot = breeze * 2.0 - tHeadRot * 0.5 + pokeWave * 7.0;
      let tFxX = mx * 1.0;
      let tFxY = my * 0.55;
      let tBrowL = 0, tBrowR = 0;

      if (st === 'thinking') {
        tHeadRot = -4.2 + Math.sin(t * 1.3) * 1.3;
        tTy = -1.2 + Math.sin(t * 1.45) * 0.9;
        tFxX = -1.4 + Math.sin(t * 1.1) * 0.6;
        tFxY = -0.9;
        tBrowL = -3.8;
        tBrowR = 0.8;
        tHairRot = tHeadRot * 0.92;
        tStrandRot = 4.2 + Math.sin(t * 1.8) * 1.8;
      } else if (st === 'coding') {
        const beat = Math.abs(Math.sin(t * 5.8));
        tTx = 1.4 + Math.sin(t * 2.9) * 1.4;
        tTy = 1.5 + beat * 2.8;
        tHeadRot = 3.2 + Math.sin(t * 5.8) * 1.9;
        tBrowL = 2.4;
        tBrowR = 2.4;
        tHairRot = tHeadRot * 0.92;
        tStrandRot = Math.sin(t * 5.8 - 0.4) * 3.6;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 4.4));
        tTy = -hop * 2.4;
        tHeadRot = -1.8 + hop * 2.6;
        tBrowL = 0.6; tBrowR = -2.2;
        tHairRot = tHeadRot * 0.92;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 20) * 0.65;
        tTx = -1.0 + sh;
        tTy = 0.8 + Math.sin(t * 3.2) * 0.5;
        tHeadRot = -2.2 + sh * 0.55;
        tBrowL = 2.6; tBrowR = 1.6;
        tHairRot = tHeadRot * 0.94;
        tStrandRot = -sh * 2.4 + Math.sin(t * 3.6) * 2.2;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 13 : 10));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.hairRot += (tHairRot - s.hairRot) * k;
      s.strandRot += (tStrandRot - s.strandRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;
      s.browL += (tBrowL - s.browL) * k; s.browR += (tBrowR - s.browR) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.6) > 4.46);
      const scanPh = (t * 0.88) % 1;
      const igx = st === 'coding' ? (scanPh < 0.8 ? -2.2 + (scanPh / 0.8) * 4.4 : 2.2 - ((scanPh - 0.8) / 0.2) * 4.4)
                : st === 'thinking' ? (-2.2 + Math.sin(t * 1.2) * 0.8) : (s.fxX * 0.85);
      const igy = st === 'coding' ? 0.8 : st === 'thinking' ? -1.4 : (s.fxY * 0.65);

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)})`);
        r.hairBack.setAttribute('transform', `translate(96, 134) rotate(${s.hairRot.toFixed(2)}) translate(-96, -134)`);
        r.head.setAttribute('transform', `translate(96, 134) rotate(${s.headRot.toFixed(2)}) translate(-96, -134)`);
        if (r.strand) r.strand.setAttribute('transform', `translate(132, 18) rotate(${s.strandRot.toFixed(2)}) translate(-132, -18)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.browL.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browL.toFixed(2)}) translate(118, 60) rotate(6.5) translate(-118, -60)`
          : `translate(0, ${s.browL.toFixed(2)})`);
        r.browR.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browR.toFixed(2)}) translate(149, 74) rotate(-6.5) translate(-149, -74)`
          : `translate(0, ${s.browR.toFixed(2)})`);
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.irisL.setAttribute('transform', `translate(${igx.toFixed(2)}, ${igy.toFixed(2)})`);
        r.irisR.setAttribute('transform', `translate(${(igx * 0.75).toFixed(2)}, ${igy.toFixed(2)})`);
        if (r.sweat && st === 'oops') {
          const swP = (t % 1.8) / 1.8;
          const swY = swP * 5.2;
          const swOp = swP < 0.15 ? (swP / 0.15) : (swP > 0.78 ? (1 - swP) / 0.22 : 1);
          r.sweat.setAttribute('transform', `translate(0, ${swY.toFixed(2)})`);
          r.sweat.setAttribute('opacity', swOp.toFixed(2));
        }
        r.mNorm.setAttribute('opacity', st === 'idle' ? '1' : '0');
        r.mThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        r.mCoding.setAttribute('opacity', st === 'coding' ? '1' : '0');
        r.mHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.65 + 0.55 * Math.abs(Math.sin(t * 4.8));
          const sc2 = 0.65 + 0.55 * Math.abs(Math.cos(t * 4.8));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -14 L4.4 -4.4 L14 0 L4.4 4.4 L0 14 L-4.4 4.4 L-14 0 L-4.4 -4.4 Z" fill="#ffe2ab" stroke="#2b4578" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#ffffff" stroke="#2b4578" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(30, 38) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(170, 128) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'cat',
    no: '#03',
    clientAvatarIndex: 3,
    name: '黑猫',
    sub: '暖杏底 · 歪头酷萌 · 红项圈银牌 · 左蓝右红光',
    refUri: '',
    copy: {
      idle:     '喵，安静陪在你旁边',
      thinking: '竖起耳朵听你细说…',
      coding:   '盯紧屏幕，同步推进中…',
      done:     '搞定啦，过来蹭蹭头！',
      oops:     '炸毛警报，先查这里！',
    },
    bubble: {
      idle:     '不用说话，我一直在。',
      thinking: '嗯？这个细节有意思…',
      coding:   '节奏稳稳的，继续！',
      done:     '哼哼，漂亮收尾～',
      oops:     '喵！这里冒红点了！',
    },
    createSVG(uid) {
      return `<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="cat-bg-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#fbe3c5"/>
            <stop offset="55%" stop-color="#fddfba"/>
            <stop offset="100%" stop-color="#fedaa6"/>
          </linearGradient>
          <radialGradient id="cat-fur-${uid}" gradientUnits="userSpaceOnUse" cx="-4" cy="-42" r="98">
            <stop offset="0%" stop-color="#28252e"/>
            <stop offset="68%" stop-color="#1d1b22"/>
            <stop offset="100%" stop-color="#16151b"/>
          </radialGradient>
          <linearGradient id="cat-ear-pink-l-${uid}" x1="0.2" y1="0" x2="0.8" y2="1">
            <stop offset="0%" stop-color="#ffaa9e"/>
            <stop offset="100%" stop-color="#f68378"/>
          </linearGradient>
          <linearGradient id="cat-ear-pink-r-${uid}" x1="0.8" y1="0" x2="0.2" y2="1">
            <stop offset="0%" stop-color="#ffaa9e"/>
            <stop offset="100%" stop-color="#f68378"/>
          </linearGradient>
          <radialGradient id="cat-iris-${uid}" cx="50%" cy="62%" r="58%">
            <stop offset="0%" stop-color="#ffca74"/>
            <stop offset="34%" stop-color="#e85834"/>
            <stop offset="72%" stop-color="#6e1c1a"/>
            <stop offset="100%" stop-color="#2a0c0f"/>
          </radialGradient>
          <linearGradient id="cat-collar-${uid}" x1="0" y1="0" x2="1" y2="0.4">
            <stop offset="0%" stop-color="#ff3b4c"/>
            <stop offset="50%" stop-color="#f02437"/>
            <stop offset="100%" stop-color="#c9182b"/>
          </linearGradient>
          <linearGradient id="cat-tag-${uid}" x1="0.2" y1="0" x2="0.8" y2="1">
            <stop offset="0%" stop-color="#f5f5f7"/>
            <stop offset="58%" stop-color="#d6d7db"/>
            <stop offset="100%" stop-color="#b8bac0"/>
          </linearGradient>

          <!-- Exact OpenCV-traced Black Cat body (extended cleanly to y=218 so root parallax never shows bottom edge!), ears & wide-cheeked fluffy head -->
          <path id="cat-body-path-${uid}"
                d="M 54 148 C 44 154, 37 161, 37 168 L 46 165 C 36 175, 31 190, 29 218 L 160 218
                   C 158 196, 155 186, 151 178 L 156 176 C 152 167, 148 161, 144 157 L 149 155
                   C 145 150, 140 147, 134 146 Z"/>
          <path id="cat-ear-l-path-${uid}"
                d="M -18 8 C -23 -12, -16 -46, 1 -55 C 13 -56, 26 -30, 35 -10 C 16 -2, -4 3, -18 8 Z"/>
          <path id="cat-ear-r-path-${uid}"
                d="M 14.7 13.2 C 25.6 -4.3, 29.4 -38.8, 16.1 -52.6 C 4.9 -57.2, -15.5 -36.5, -30.2 -20.3 C -14.6 -6.8, 2.9 4.1, 14.7 13.2 Z"/>
          <!-- Wide-cheeked fluffy cat face (mochi cheeks wider on left/right, 2 curved left fur tufts + 1 right cheek tuft + 1 crown tuft, pivot 98,144) -->
          <path id="cat-head-path-${uid}"
                d="M -52 -74
                   C -46 -86, -24 -95, -5 -95.5
                   L 6 -98.5 C 5 -96.2, 6 -95.0, 9 -94.8
                   C 22 -94.0, 33 -89.0, 44 -83.5
                   C 56 -76.0, 62 -56.0, 61 -38.0
                   C 62.5 -29.0, 62.5 -22.5, 62 -18.5
                   L 65.5 -15.8 C 61.5 -13.0, 59.5 -11.5, 58.5 -10.5
                   C 57.2 -4.5, 53.5 0.0, 46.5 2.4
                   C 38.5 5.2, 26.0 9.8, 15.0 11.2
                   C 4.5 12.2, -5.0 12.0, -13.0 10.8
                   C -24.5 9.0, -35.5 3.8, -46.5 -4.5
                   C -54.5 -10.5, -60.5 -17.5, -63.5 -26.5
                   C -65.0 -31.5, -65.0 -36.5, -64.0 -40.0
                   L -69.2 -47.2 C -65.5 -46.8, -62.5 -48.5, -59.5 -52.5
                   C -56.5 -56.5, -54.5 -60.5, -54.0 -64.0
                   L -59.0 -71.2 C -55.5 -70.8, -53.2 -72.0, -52 -74 Z"/>
        </defs>

        <rect width="200" height="200" fill="url(#cat-bg-${uid})"/>

        <g class="cat-root">
          <!-- LAYER 1: Chest & Shoulders (follows head gently + inner neck bridge so head NEVER detaches at extreme mouse angles!) -->
          <g class="cat-body">
            <use href="#cat-body-path-${uid}" fill="#1dc0ff" transform="translate(-4.0, -0.8)"/>
            <use href="#cat-body-path-${uid}" fill="#fa4652" transform="translate(3.6, 0.2)"/>
            <use href="#cat-body-path-${uid}" fill="url(#cat-fur-${uid})"/>
            <!-- Hidden inner dark neck bridge tucked behind chin & collar: guarantees zero background gap during head tilt/parallax -->
            <ellipse cx="98" cy="148" rx="40" ry="15" fill="url(#cat-fur-${uid})"/>
          </g>

          <!-- LAYER 2: Full Vivid Cindy-Red Collar + Independent Swinging Silver Tag (UNDER cat-head, NEVER on top of head/whiskers, full 9.5px visible below chin!) -->
          <g class="cat-collar">
            <!-- Soft underside collar shadow on chest -->
            <path d="M 52 149 C 70 164, 118 166, 143 155 L 141 162 C 118 174, 70 172, 52 157 Z" fill="#7d0b19" opacity="0.48"/>
            <!-- Full-width bright red collar band sitting cleanly beneath the tapered chin (y=155.5..165.5 at center) -->
            <path d="M 52 141 C 70 154, 118 156, 142 146 C 143 151, 142 155, 139 158 C 115 170, 70 167, 52 152 C 50 148, 50 144, 52 141 Z"
                  fill="url(#cat-collar-${uid})"/>
            <!-- Crisp upper highlight sheen along collar -->
            <path d="M 56 146 C 74 159, 115 161, 137 151" fill="none" stroke="#ff7c88" stroke-width="1.6" stroke-linecap="round" opacity="0.72"/>
            <!-- Independent Swinging Silver Round Tag (center 98.5, 178.4) -->
            <g class="cat-tag" transform="translate(98.5, 160)">
              <rect x="-2.3" y="-7.0" width="4.6" height="11.8" rx="2.3" fill="#ebecf0" stroke="#9ea0a8" stroke-width="0.7"/>
              <circle cx="0" cy="5.8" r="3.4" fill="none" stroke="#e4e5e9" stroke-width="2.1"/>
              <circle cx="0" cy="18.4" r="11.3" fill="#141318" opacity="0.22" transform="translate(0, 1.4)"/>
              <circle cx="0" cy="18.4" r="11.1" fill="url(#cat-tag-${uid})" stroke="#f9f9fb" stroke-width="1.1"/>
              <line x1="-5.2" y1="18.4" x2="5.2" y2="18.4" stroke="#8a8c94" stroke-width="2.0" stroke-linecap="round"/>
            </g>
          </g>

          <!-- LAYER 3: Tilted Head Bone (physically ABOVE collar, chin ends cleanly at y=155.8 leaving full 9.5px red collar visible!) -->
          <g class="cat-head" transform="translate(98, 144)">
            <!-- BACK RIM PASS (outer-only cyan-blue left & coral-red right rims, zero internal seams!) -->
            <g class="cat-ear-l-rim" transform="translate(-35, -74)">
              <use href="#cat-ear-l-path-${uid}" fill="#1dc0ff" transform="translate(-3.8, -1.2)"/>
              <use href="#cat-ear-l-path-${uid}" fill="#fa4652" transform="translate(3.2, -1.0)"/>
            </g>
            <g class="cat-ear-r-rim" transform="translate(46.0, -61.2)">
              <use href="#cat-ear-r-path-${uid}" fill="#1dc0ff" transform="translate(-3.2, -1.2)"/>
              <use href="#cat-ear-r-path-${uid}" fill="#fa4652" transform="translate(3.8, -0.8)"/>
            </g>
            <use href="#cat-head-path-${uid}" fill="#1dc0ff" transform="translate(-4.0, -0.5)"/>
            <use href="#cat-head-path-${uid}" fill="#fa4652" transform="translate(3.6, -1.6)"/>

            <!-- FRONT SEAMLESS FILL PASS (solid matte black head + seamless overlapping ears!) -->
            <use href="#cat-head-path-${uid}" fill="url(#cat-fur-${uid})"/>

            <!-- Left Tall Ear Fill -->
            <g class="cat-ear-l" transform="translate(-35, -74)">
              <use href="#cat-ear-l-path-${uid}" fill="url(#cat-fur-${uid})"/>
              <path d="M -11 -4 C -15 -20, -9 -40, 2 -46 C 10 -47, 18 -29, 23 -15 C 12 -10, -1 -7, -11 -4 Z"
                    fill="url(#cat-ear-pink-l-${uid})"/>
              <path d="M -14 4 C -9 -8, -1 -14, 5 -13 L -1 -20 C 7 -21, 15 -18, 22 -14 L 18 -24 C 24 -21, 30 -16, 34 -10 L 24 8 Z"
                    fill="url(#cat-fur-${uid})"/>
            </g>

            <!-- Right Tall Upright Ear Fill (mirrors left ear along head tilt axis) -->
            <g class="cat-ear-r" transform="translate(46.0, -61.2)">
              <use href="#cat-ear-r-path-${uid}" fill="url(#cat-fur-${uid})"/>
              <path d="M 11.7 -0.4 C 20.5 -14.4, 20.9 -35.2, 12.3 -44.3 C 5.0 -47.8, -8.2 -33.1, -17.2 -21.3 C -8.3 -13.2, 3.1 -6.3, 11.7 -0.4 Z"
                    fill="url(#cat-ear-pink-r-${uid})"/>
              <path d="M 12.1 8.2 C 11.0 -4.8, 5.3 -13.0, -0.7 -13.9 L 7.1 -18.7 C -0.2 -22.1, -8.7 -21.7, -16.6 -20.1 L -9.7 -28.4 C -16.3 -27.4, -23.6 -24.5, -29.2 -20.0 L -25.3 0.2 Z"
                    fill="url(#cat-fur-${uid})"/>
            </g>

            <!-- LAYER 4: 2.5D Parallax Face Group (ALL features rotated along the exact +11.0 deg head-tilt axis!) -->
            <g class="cat-face">
              <g transform="translate(1.8, -32.4) rotate(11.0)">
                <!-- Open Big Glossy Amber-Crimson Eyes (tilted naturally +11 deg with the head!) -->
                <g class="cat-eyes-open">
                  <!-- Left eye (local -27.5, -0.5 -> global 72.1, 106.2) -->
                  <g transform="translate(-27.5, -0.5)">
                    <ellipse cx="0" cy="0" rx="12.5" ry="12.1" fill="#ffffff"/>
                    <ellipse cx="0.6" cy="0.3" rx="9.9" ry="9.7" fill="url(#cat-iris-${uid})"/>
                    <!-- Glowing warm amber bottom crescent tilted with head! -->
                    <ellipse cx="0.5" cy="5.5" rx="5.4" ry="2.6" fill="#ffd87a" opacity="0.72"/>
                    <circle cx="0.8" cy="-0.4" r="4.5" fill="#1b0709"/>
                    <circle cx="-3.1" cy="-3.8" r="2.75" fill="#ffffff"/>
                    <circle cx="3.6" cy="3.4" r="1.05" fill="#ffffff" opacity="0.9"/>
                  </g>
                  <!-- Right eye (local +28.0, +0.2 -> global 127.6, 117.0) -->
                  <g transform="translate(28.0, 0.2)">
                    <ellipse cx="0" cy="0" rx="11.8" ry="11.5" fill="#ffffff"/>
                    <ellipse cx="-0.4" cy="0.3" rx="9.3" ry="9.1" fill="url(#cat-iris-${uid})"/>
                    <ellipse cx="-0.2" cy="5.2" rx="5.0" ry="2.4" fill="#ffd87a" opacity="0.72"/>
                    <circle cx="-0.3" cy="-0.4" r="4.3" fill="#1b0709"/>
                    <circle cx="-3.1" cy="-3.6" r="2.6" fill="#ffffff"/>
                    <circle cx="3.3" cy="3.2" r="1.0" fill="#ffffff" opacity="0.9"/>
                  </g>
                </g>

                <!-- Thoughtful Pondering Eyes (Thinking — irises glance up-right with gentle curious lid!) -->
                <g class="cat-eyes-think" opacity="0">
                  <g transform="translate(-27.5, -0.5)">
                    <ellipse cx="0" cy="0" rx="12.5" ry="11.6" fill="#ffffff"/>
                    <ellipse cx="2.2" cy="-2.2" rx="9.2" ry="9.0" fill="url(#cat-iris-${uid})"/>
                    <ellipse cx="2.0" cy="2.6" rx="4.8" ry="2.2" fill="#ffd87a" opacity="0.72"/>
                    <circle cx="2.4" cy="-2.8" r="4.1" fill="#1b0709"/>
                    <circle cx="-1.2" cy="-5.4" r="2.5" fill="#ffffff"/>
                    <path d="M -13.2 -5.5 Q 0 -1.5, 13.2 -5.5 L 13.2 -13.5 L -13.2 -13.5 Z" fill="#1e1c22"/>
                  </g>
                  <g transform="translate(28.0, 0.2)">
                    <ellipse cx="0" cy="0" rx="11.8" ry="11.0" fill="#ffffff"/>
                    <ellipse cx="1.8" cy="-2.2" rx="8.6" ry="8.4" fill="url(#cat-iris-${uid})"/>
                    <ellipse cx="1.6" cy="2.4" rx="4.5" ry="2.1" fill="#ffd87a" opacity="0.72"/>
                    <circle cx="2.0" cy="-2.8" r="3.9" fill="#1b0709"/>
                    <circle cx="-1.2" cy="-5.2" r="2.4" fill="#ffffff"/>
                    <path d="M -12.6 -5.2 Q 0 -1.4, 12.6 -5.2 L 12.6 -13.0 L -12.6 -13.0 Z" fill="#1e1c22"/>
                  </g>
                </g>

                <!-- Cool Locked-in Hunter Focus Eyes (Coding — sleek confident lids + active screen-scanning amber irises!) -->
                <g class="cat-eyes-coding" opacity="0">
                  <g transform="translate(-27.5, -0.5)">
                    <ellipse cx="0" cy="0" rx="12.5" ry="11.2" fill="#ffffff"/>
                    <g class="cat-coding-irisl">
                      <ellipse cx="0.6" cy="0.8" rx="9.2" ry="9.0" fill="url(#cat-iris-${uid})"/>
                      <ellipse cx="0.5" cy="5.4" rx="5.0" ry="2.3" fill="#ffd87a" opacity="0.82"/>
                      <ellipse cx="0.8" cy="0.2" rx="3.4" ry="4.8" fill="#1b0709"/>
                      <circle cx="-2.6" cy="-2.8" r="2.5" fill="#ffffff"/>
                    </g>
                    <!-- Cool inward-slanted focused upper lid -->
                    <path d="M -13.6 -8.8 L 13.6 -3.0 L 13.6 -13.5 L -13.6 -13.5 Z" fill="#1e1c22"/>
                    <path d="M -13.0 -8.4 L 13.0 -2.8" fill="none" stroke="#1dc0ff" stroke-width="1.0" stroke-linecap="round" opacity="0.55"/>
                  </g>
                  <g transform="translate(28.0, 0.2)">
                    <ellipse cx="0" cy="0" rx="11.8" ry="10.6" fill="#ffffff"/>
                    <g class="cat-coding-irisr">
                      <ellipse cx="-0.4" cy="0.8" rx="8.7" ry="8.5" fill="url(#cat-iris-${uid})"/>
                      <ellipse cx="-0.2" cy="5.0" rx="4.7" ry="2.2" fill="#ffd87a" opacity="0.82"/>
                      <ellipse cx="-0.3" cy="0.2" rx="3.2" ry="4.6" fill="#1b0709"/>
                      <circle cx="-2.6" cy="-2.6" r="2.4" fill="#ffffff"/>
                    </g>
                    <path d="M 13.0 -8.4 L -13.0 -2.8 L -13.0 -13.0 L 13.0 -13.0 Z" fill="#1e1c22"/>
                    <path d="M 12.4 -8.0 L -12.4 -2.6" fill="none" stroke="#fa4652" stroke-width="1.0" stroke-linecap="round" opacity="0.55"/>
                  </g>
                </g>

                <!-- Soft Blink (tilted +11 deg with head!) -->
                <g class="cat-eyes-blink" opacity="0">
                  <path d="M -38.5 0 Q -27.5 6.8, -16.5 0" fill="none" stroke="#f7d5b8" stroke-width="3.0" stroke-linecap="round"/>
                  <path d="M 17.5 0.4 Q 28.0 7.0, 38.5 0.4" fill="none" stroke="#f7d5b8" stroke-width="3.0" stroke-linecap="round"/>
                </g>

                <!-- Affectionate Head-Rub Wink (Done & Poke — tilted +11 deg!) -->
                <g class="cat-eyes-wink" opacity="0">
                  <path d="M -38.5 0.8 Q -27.5 -10.5, -16.5 0.8" fill="none" stroke="#ffdfb8" stroke-width="3.4" stroke-linecap="round"/>
                  <g transform="translate(28.0, 0.2)">
                    <ellipse cx="0" cy="0" rx="11.6" ry="11.3" fill="#ffffff"/>
                    <ellipse cx="-0.4" cy="0.3" rx="9.1" ry="8.9" fill="url(#cat-iris-${uid})"/>
                    <ellipse cx="-0.2" cy="5.0" rx="4.9" ry="2.3" fill="#ffd87a" opacity="0.75"/>
                    <circle cx="-0.3" cy="-0.4" r="4.1" fill="#1b0709"/>
                    <circle cx="-3.0" cy="-3.5" r="2.7" fill="#ffffff"/>
                  </g>
                </g>

                <!-- Oops Surprised Wide Eyes (tilted +11 deg!) -->
                <g class="cat-eyes-oops" opacity="0">
                  <g transform="translate(-27.5, -0.5)">
                    <circle cx="0" cy="0" r="13.2" fill="#ffffff"/>
                    <circle cx="0" cy="0" r="6.8" fill="url(#cat-iris-${uid})"/>
                    <circle cx="0" cy="0" r="2.9" fill="#1b0709"/>
                    <circle cx="-2.2" cy="-2.6" r="1.9" fill="#ffffff"/>
                  </g>
                  <g transform="translate(28.0, 0.2)">
                    <circle cx="0" cy="0" r="12.5" fill="#ffffff"/>
                    <circle cx="0" cy="0" r="6.5" fill="url(#cat-iris-${uid})"/>
                    <circle cx="0" cy="0" r="2.8" fill="#1b0709"/>
                    <circle cx="-2.2" cy="-2.6" r="1.9" fill="#ffffff"/>
                  </g>
                </g>

                <!-- Pink Triangle Nose & Signature White "八" Muzzle Pads (aligned symmetrically along the +11 deg head-tilt axis!) -->
                <g transform="translate(0, 10.6)">
                  <path d="M -4.8 -1.8 Q 0 -3.4, 4.8 -1.8 Q 3.8 1.6, 0 2.0 Q -3.8 1.6, -4.8 -1.8 Z" fill="#fea099"/>
                  <path d="M -0.4 1.8 C -4.6 3.0, -8.4 6.0, -7.2 8.2 C -5.8 10.0, -2.6 7.6, -0.3 5.2 Z" fill="#ffffff"/>
                  <path d="M 0.4 1.8 C 4.6 3.0, 8.4 6.0, 7.2 8.2 C 5.8 10.0, 2.6 7.6, 0.3 5.2 Z" fill="#ffffff"/>
                </g>
              </g>

              <!-- Crisp Curved White Whiskers (emanating naturally from wide plump cheeks!) -->
              <g class="cat-whiskers-l" transform="translate(-31, -22)">
                <path d="M 0 -2 Q -22 -12, -45 -7" fill="none" stroke="#ffffff" stroke-width="2.0" stroke-linecap="round"/>
                <path d="M 0 3 Q -23 -2, -46 6" fill="none" stroke="#ffffff" stroke-width="1.95" stroke-linecap="round"/>
                <path d="M 1 8 Q -20 8, -40 18" fill="none" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" opacity="0.92"/>
              </g>
              <g class="cat-whiskers-r" transform="translate(33, -12)">
                <path d="M 0 -2 Q 22 -2, 43 8" fill="none" stroke="#ffffff" stroke-width="2.0" stroke-linecap="round"/>
                <path d="M -1 3 Q 20 8, 39 20" fill="none" stroke="#ffffff" stroke-width="1.95" stroke-linecap="round"/>
                <path d="M -3 8 Q 16 15, 31 28" fill="none" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" opacity="0.92"/>
              </g>
            </g>
          </g>

          <!-- LAYER 5: Cute Alternating Matte-Black Cat Paws (Coding Bongo-Cat Typing Paws — 100% Cat, ZERO human hands!) -->
          <g class="cat-paws-coding" opacity="0">
            <!-- Left typing black cat paw (electric-cyan left rim + soft pink paw beans!) -->
            <g class="cat-paw-l" transform="translate(56, 186)">
              <path d="M -19 26 C -21 4, -17 -14, 0 -16 C 17 -14, 21 4, 19 26 Z" fill="#1dc0ff" transform="translate(-3.4, -1.2)"/>
              <path d="M -19 26 C -21 4, -17 -14, 0 -16 C 17 -14, 21 4, 19 26 Z" fill="url(#cat-fur-${uid})"/>
              <!-- Subtle cute coral-pink cat paw beans -->
              <ellipse cx="0" cy="-1.5" rx="6.4" ry="4.6" fill="#ff9e94" opacity="0.92"/>
              <circle cx="-7.2" cy="-7.6" r="2.7" fill="#ff9e94" opacity="0.92"/>
              <circle cx="0"    cy="-9.6" r="2.8" fill="#ff9e94" opacity="0.92"/>
              <circle cx="7.2"  cy="-7.6" r="2.7" fill="#ff9e94" opacity="0.92"/>
            </g>
            <!-- Right typing black cat paw (vivid coral-red right rim + soft pink paw beans!) -->
            <g class="cat-paw-r" transform="translate(144, 188)">
              <path d="M -19 26 C -21 4, -17 -14, 0 -16 C 17 -14, 21 4, 19 26 Z" fill="#fa4652" transform="translate(3.4, -1.2)"/>
              <path d="M -19 26 C -21 4, -17 -14, 0 -16 C 17 -14, 21 4, 19 26 Z" fill="url(#cat-fur-${uid})"/>
              <ellipse cx="0" cy="-1.5" rx="6.4" ry="4.6" fill="#ff9e94" opacity="0.92"/>
              <circle cx="-7.2" cy="-7.6" r="2.7" fill="#ff9e94" opacity="0.92"/>
              <circle cx="0"    cy="-9.6" r="2.8" fill="#ff9e94" opacity="0.92"/>
              <circle cx="7.2"  cy="-7.6" r="2.7" fill="#ff9e94" opacity="0.92"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    bindRig(host) {
      return {
        root: host.querySelector('.cat-root'),
        head: host.querySelector('.cat-head'),
        earL: host.querySelector('.cat-ear-l'),
        earR: host.querySelector('.cat-ear-r'),
        earLRim: host.querySelector('.cat-ear-l-rim'),
        earRRim: host.querySelector('.cat-ear-r-rim'),
        face: host.querySelector('.cat-face'),
        tag: host.querySelector('.cat-tag'),
        whiskL: host.querySelector('.cat-whiskers-l'),
        whiskR: host.querySelector('.cat-whiskers-r'),
        pawsCoding: host.querySelector('.cat-paws-coding'),
        pawL: host.querySelector('.cat-paw-l'),
        pawR: host.querySelector('.cat-paw-r'),
        eyesOpen: host.querySelector('.cat-eyes-open'),
        eyesThink: host.querySelector('.cat-eyes-think'),
        eyesCoding: host.querySelector('.cat-eyes-coding'),
        codingIrisL: host.querySelector('.cat-coding-irisl'),
        codingIrisR: host.querySelector('.cat-coding-irisr'),
        eyesBlink: host.querySelector('.cat-eyes-blink'),
        eyesWink: host.querySelector('.cat-eyes-wink'),
        eyesOops: host.querySelector('.cat-eyes-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    initPuppetState() {
      return {
        tx: 0, ty: 0, rot: 0, sx: 1, sy: 1,
        earL: 0, earR: 0, earRVel: 0, tagRot: 0,
        fxX: 0, fxY: 0, whisk: 0,
        blinkTimer: 2.9, blinkDur: 0,
      };
    },
    updatePuppet(inst, t, dt) {
      const s = inst.anim, st = inst.state, poke = inst.poke || 0;
      const mx = inst.mouseX, my = inst.mouseY;

      s.blinkTimer -= dt;
      if (s.blinkTimer <= 0) {
        s.blinkDur = 0.14;
        s.blinkTimer = 2.6 + Math.random() * 2.8;
      }
      if (s.blinkDur > 0) s.blinkDur -= dt;

      let tx = 0, ty = 0, rot = 0, sx = 1, sy = 1;
      let earL = 0, earR = 0, tagRot = 0, whisk = 0;

      if (st === 'idle') {
        ty = Math.sin(t * 2.0) * 1.6;
        rot = Math.sin(t * 1.15) * 2.0;
        // Soft, continuous breathing lag on both upright ears (subtle phase offset for organic feel)
        earL = Math.sin(t * 2.0 - 0.55) * 1.8 + Math.sin(t * 1.15 - 0.4) * 1.2;
        earR = -Math.sin(t * 2.0 - 0.65) * 1.8 - Math.sin(t * 1.15 - 0.5) * 1.2;
        tagRot = Math.sin(t * 2.0 - 0.6) * 4.5;
        whisk = Math.sin(t * 2.4) * 1.5;
      } else if (st === 'thinking') {
        ty = -1.2 + Math.sin(t * 1.6) * 1.8;
        rot = 9.5 + Math.sin(t * 1.4) * 2.4;
        earL = -6.5 + Math.sin(t * 2.0 - 0.5) * 2.4;
        earR = 6.5 - Math.sin(t * 2.0 - 0.6) * 2.4;
        tagRot = -6.5 + Math.sin(t * 1.6) * 4.0;
        whisk = Math.sin(t * 3.8) * 3.0;
      } else if (st === 'coding') {
        // Natural feline ear choreography (3.6s cycle): smooth ease-in-out alternating swivel-and-listen, attentive perk hold, zero jitter!
        const cyc = (t / 3.6) % 1;
        const ss = x => { const c = Math.max(0, Math.min(1, x)); return c * c * (3 - 2 * c); };
        const pulse = (a, b, holdEnd, d) => cyc < a ? 0 : (cyc < b ? ss((cyc - a) / (b - a)) : (cyc < holdEnd ? 1 : (cyc < d ? 1 - ss((cyc - holdEnd) / (d - holdEnd)) : 0)));
        const listenL = pulse(0.02, 0.14, 0.24, 0.36);   // Left ear smoothly turns outward to listen, pauses, returns
        const listenR = pulse(0.34, 0.46, 0.56, 0.68);   // Right ear smoothly turns outward to listen, pauses, returns
        const perkBoth = pulse(0.68, 0.78, 0.88, 0.98);  // Both ears softly perk inward/alert together
        const tapWave = Math.sin(t * 9.5);
        ty = -Math.abs(tapWave) * 2.2;
        rot = Math.sin(t * 4.75) * 3.2 + (listenR - listenL) * 2.0;
        sx = 1.018; sy = 0.986;
        earL = -listenL * 10.5 + perkBoth * 5.2 + Math.sin(t * 1.8) * 0.9;
        earR =  listenR * 10.5 - perkBoth * 5.2 - Math.sin(t * 1.8 + 0.6) * 0.9;
        tagRot = Math.sin(t * 4.75 - 0.5) * 7.5 + (listenL - listenR) * 3.0;
        whisk = Math.sin(t * 4.75) * 2.6 + perkBoth * 1.6;
      } else if (st === 'done') {
        const rub = Math.sin(t * 3.2);
        tx = Math.sin(t * 1.6) * 3.0;
        ty = -3.6 + rub * 2.4;
        rot = -5.0 + Math.sin(t * 1.6) * 5.0;
        sx = 1.03; sy = 0.97;
        earL = -6.5 + Math.sin(t * 3.2 - 0.5) * 2.2;
        earR = 6.5 - Math.sin(t * 3.2 - 0.6) * 2.2;
        tagRot = Math.sin(t * 3.2 - 0.7) * 11;
        whisk = Math.sin(t * 4.2) * 3.0;
      } else if (st === 'oops') {
        tx = Math.sin(t * 34) * 3.2;
        ty = -2.4 + Math.abs(Math.sin(t * 17)) * 1.5;
        rot = Math.sin(t * 24) * 3.2;
        earL = 6.5 + Math.sin(t * 26) * 3.0;
        earR = -6.5 - Math.sin(t * 26) * 3.0;
        tagRot = Math.sin(t * 24) * 16;
        whisk = Math.sin(t * 30) * 4.5;
      }

      if (poke > 0) {
        const w = Math.sin(poke * Math.PI);
        ty -= w * 5.0;
        rot -= w * 6.5;
        sx += Math.sin(poke * 12) * poke * 0.06;
        sy -= Math.sin(poke * 12) * poke * 0.05;
        earL -= w * 6.5;
        earR += w * 6.5;
        tagRot += Math.sin(poke * 18) * poke * 22;
      }

      const k = Math.min(1, dt * 11);
      // Apply full translation to cat-root (body+collar+head together!) while pinning head to neck pivot (98,144) so head NEVER detaches!
      s.tx += (tx + mx * 3.6 - s.tx) * k;
      s.ty += (ty + my * 2.4 - s.ty) * k;
      s.rot += (rot + mx * 4.2 - s.rot) * k;
      s.sx += (sx - s.sx) * k;
      s.sy += (sy - s.sy) * k;
      const earK = st === 'coding' ? Math.min(1, dt * 9.5) : Math.min(1, dt * 7.5);
      s.earL += (earL - mx * 2.8 - s.earL) * earK;
      s.earR += (earR - mx * 2.8 - s.earR) * (earK * 0.96);
      s.tagRot += (tagRot - mx * 9.0 - s.tagRot) * k;
      s.fxX += (mx * 5.4 + (st === 'coding' ? Math.sin(t * 1.75) * 2.6 : 0) - s.fxX) * k;
      s.fxY += (my * 3.8 + (st === 'thinking' ? -2.2 : 0) - s.fxY) * k;
      s.whisk += (whisk - s.whisk) * k;

      const isWink = (st === 'done') || (poke > 0.22);
      const isBlink = s.blinkDur > 0 && st !== 'oops' && !isWink;
      const isThink = (st === 'thinking') && !isWink && !isBlink;
      const isCoding = (st === 'coding') && !isWink && !isBlink;
      const catScanPh = (t * 0.85) % 1;
      const catScanX = catScanPh < 0.80 ? (-2.6 + (catScanPh / 0.80) * 5.2) : (2.6 - ((catScanPh - 0.80) / 0.20) * 5.2);
      const tapL = st === 'coding' ? Math.max(0, Math.sin(t * 9.5)) : 0;
      const tapR = st === 'coding' ? Math.max(0, -Math.sin(t * 9.5)) : 0;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)})`);
        r.head.setAttribute('transform', `translate(98, 144) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        const earLT = `translate(-35, -74) rotate(${s.earL.toFixed(2)})`;
        const earRT = `translate(46.0, -61.2) rotate(${s.earR.toFixed(2)})`;
        r.earL.setAttribute('transform', earLT);
        r.earLRim.setAttribute('transform', earLT);
        r.earR.setAttribute('transform', earRT);
        r.earRRim.setAttribute('transform', earRT);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.tag.setAttribute('transform', `translate(98.5, 160) rotate(${s.tagRot.toFixed(2)})`);
        r.whiskL.setAttribute('transform', `translate(-31, -22) rotate(${s.whisk.toFixed(2)})`);
        r.whiskR.setAttribute('transform', `translate(33, -12) rotate(${(-s.whisk).toFixed(2)})`);
        if (r.pawsCoding) r.pawsCoding.setAttribute('opacity', st === 'coding' ? '1' : '0');
        if (r.pawL && st === 'coding') {
          const ly = 186 - tapL * 18.0;
          const lrot = -10 + tapL * 18;
          const lsx = 1 + (1 - tapL) * 0.08, lsy = 1 - (1 - tapL) * 0.06;
          r.pawL.setAttribute('transform', `translate(54, ${ly.toFixed(1)}) rotate(${lrot.toFixed(1)}) scale(${lsx.toFixed(3)}, ${lsy.toFixed(3)})`);
        }
        if (r.pawR && st === 'coding') {
          const ry = 188 - tapR * 18.0;
          const rrot = 10 - tapR * 18;
          const rsx = 1 + (1 - tapR) * 0.08, rsy = 1 - (1 - tapR) * 0.06;
          r.pawR.setAttribute('transform', `translate(146, ${ry.toFixed(1)}) rotate(${rrot.toFixed(1)}) scale(${rsx.toFixed(3)}, ${rsy.toFixed(3)})`);
        }
        r.eyesOpen.setAttribute('opacity',  (st !== 'oops' && !isWink && !isBlink && !isThink && !isCoding) ? '1' : '0');
        r.eyesThink.setAttribute('opacity', isThink ? '1' : '0');
        if (r.eyesCoding) r.eyesCoding.setAttribute('opacity', isCoding ? '1' : '0');
        if (r.codingIrisL && isCoding) r.codingIrisL.setAttribute('transform', `translate(${catScanX.toFixed(2)}, 0)`);
        if (r.codingIrisR && isCoding) r.codingIrisR.setAttribute('transform', `translate(${catScanX.toFixed(2)}, 0)`);
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesWink.setAttribute('opacity',  isWink ? '1' : '0');
        r.eyesOops.setAttribute('opacity',  (st === 'oops' && !isWink) ? '1' : '0');

        if (st === 'thinking') {
          const y1 = 27 + Math.sin(t * 4.8) * 3.2;
          const y2 = 21 + Math.sin(t * 4.8 + 1.15) * 3.6;
          const y3 = 27 + Math.sin(t * 4.8 + 2.3) * 3.2;
          const fx = effectNodes(r.fx, `
            <circle cx="104" r="4.0" fill="#1dc0ff" stroke="#ffffff" stroke-width="1.3"/>
            <circle cx="118" r="5.1" fill="#f32b3c" stroke="#ffffff" stroke-width="1.4"/>
            <circle cx="132" r="4.0" fill="#fdde43" stroke="#ffffff" stroke-width="1.3"/>`);
          fx[0].setAttribute('cy', y1.toFixed(1));
          fx[1].setAttribute('cy', y2.toFixed(1));
          fx[2].setAttribute('cy', y3.toFixed(1));
        } else if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#f32b3c" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#1dc0ff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(170, 58) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(32, 46) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else if (st === 'oops') {
          const dsy = (t * 20) % 15;
          const fx = effectNodes(r.fx, `<path fill="#1dc0ff"/>`);
          fx[0].setAttribute('d', `M 174 ${(56 + dsy).toFixed(1)} Q 179 ${(64 + dsy).toFixed(1)}, 174 ${(69 + dsy).toFixed(1)} Q 169 ${(64 + dsy).toFixed(1)}, 174 ${(56 + dsy).toFixed(1)} Z`);
          fx[0].setAttribute('opacity', (1 - dsy / 15).toFixed(2));
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'fenn',
    no: '#04',
    clientAvatarIndex: 4,
    name: 'Fenn · 耳廓狐',
    sub: '雾蓝浅冰渐变 · 1:1 实测头型倾角 · 超大绒耳 + 杏仁狐眼 · 红蓝轮廓光',
    refUri: '',
    copy: {
      idle:     '竖着超大耳朵灵敏听风待命中',
      thinking: '一耳高竖一耳微倾，细细捕捉线索…',
      coding:   '大耳朵一弹一弹，全速跟进任务',
      done:     '耳朵欢快张开，精准完成任务！',
      oops:     '哎呀一惊！大耳朵啪地往两边压平',
    },
    bubble: {
      idle:     '风吹草动我都能听见，随时叫我～',
      thinking: '等等，让我竖起耳朵再听仔细点',
      coding:   '收到信号！这就飞速帮你把活儿办妥',
      done:     '稳稳拿下啦，夸夸我的大耳朵吧 ✨',
      oops:     '吓我一跳！先稳住，我马上排查',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#6c97c4"/>
            <stop offset="54%" stop-color="#8eb6dc"/>
            <stop offset="100%" stop-color="#bcdaf5"/>
          </linearGradient>
          <linearGradient id="fur-${uid}" x1="0.18" y1="0.06" x2="0.86" y2="0.95">
            <stop offset="0%" stop-color="#fbb167"/>
            <stop offset="55%" stop-color="#f3984e"/>
            <stop offset="100%" stop-color="#e37c39"/>
          </linearGradient>
          <linearGradient id="earback-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#dc7a38"/>
            <stop offset="100%" stop-color="#c66126"/>
          </linearGradient>
          <linearGradient id="earin-${uid}" x1="0.18" y1="0.08" x2="0.86" y2="0.92">
            <stop offset="0%" stop-color="#ffebd8"/>
            <stop offset="52%" stop-color="#fcc7a5"/>
            <stop offset="100%" stop-color="#f39f79"/>
          </linearGradient>
          <linearGradient id="cream-${uid}" x1="0.2" y1="0.06" x2="0.8" y2="0.96">
            <stop offset="0%" stop-color="#fff9f0"/>
            <stop offset="76%" stop-color="#feefe0"/>
            <stop offset="100%" stop-color="#fae1c8"/>
          </linearGradient>
          <linearGradient id="navy-${uid}" x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stop-color="#3558a8"/>
            <stop offset="60%" stop-color="#28468c"/>
            <stop offset="100%" stop-color="#1e366e"/>
          </linearGradient>
          <linearGradient id="iris-${uid}" x1="0.3" y1="0" x2="0.58" y2="1">
            <stop offset="0%" stop-color="#3a1608"/>
            <stop offset="46%" stop-color="#873a11"/>
            <stop offset="82%" stop-color="#e8821c"/>
            <stop offset="100%" stop-color="#ffd25a"/>
          </linearGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="fenn-eyel-${uid}">
            <path d="M -14 -20 C -3 -26, 13 -22, 18 -3 C 19 0, 19 2, 17 2 C 5 2, -6 0, -12 -7 C -16 -12, -16 -17, -14 -20 Z"/>
          </clipPath>
          <clipPath id="fenn-eyer-${uid}">
            <path d="M 34 -3 C 37 -11, 46 -12, 47 -4 C 48 2, 45 8, 39 8 C 35 8, 33 3, 34 -3 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- ROOT PIVOT AT (100, 128) — EXACT 1:1 PIXEL COORDINATES FROM REF! -->
          <g class="fenn-root" transform="translate(100, 128)">
            <!-- LAYER 1: SLEEK SHOULDER, HANDSOME VISIBLE NECK, 4-TUFT CREAM CHEST & LOWER-SLUNG BANDANA -->
            <g class="fenn-body">
              <!-- Blue left rim on wide sweeping furry shoulder (exact ref spikes at -70,+32 and -76,+56!) -->
              <path d="M -70 76 C -72 68, -71 62, -71 58 L -76 58 C -75 46, -69 38, -62 32 L -70 33 C -66 22, -52 14, -30 14 L -24 76 Z"
                    fill="#47ccff" transform="translate(-2.4, 0)"/>
              <!-- Coral right rim on sleek curved right chest (exact ref x=146 => +46!) -->
              <path d="M 22 24 C 38 36, 46 54, 46.5 76 L 26 76 Z"
                    fill="#fb5c58" transform="translate(2.4, 0)"/>
              <!-- Main warm amber sleek body & sweeping left shoulder (ZERO dark stroke!) -->
              <path d="M -70 76
                       C -72 68, -71 62, -71 58
                       L -76 58
                       C -74 46, -68 38, -60 32
                       L -69 33
                       C -64 21, -50 14, -30 14
                       L 18 22
                       C 36 32, 46 52, 46.5 76 Z"
                    fill="url(#fur-${uid})"/>

              <!-- SLEEK NATURAL NECK PEEK (subtle ~3.5-4px neck cleanly bridging chin & bandana, zero gap on mouse tilt!) -->
              <path d="M -20 11 L 17 11 C 16 21, 15 28, 15 36 L -18 36 C -18 27, -19 19, -20 11 Z"
                    fill="#f3caa6"/>
              <path d="M 9 13 L 20 15 C 19.5 23, 19 29, 19 35 L 8 35 C 9 27, 9 20, 9 13 Z"
                    fill="#e28742"/>

              <!-- EXACT 4-TUFT FLOWING CREAM CHEST FUR -->
              <path d="M -28 31
                       C -36 37, -43 43, -43 45
                       L -35 45
                       C -39 51, -39 58, -38 61
                       L -31 57
                       C -31 64, -28 70, -25 76
                       L 6 76
                       C 10 70, 12 63, 12 56
                       L 18 60
                       C 19 52, 16 44, 10 38
                       C -2 46, -16 44, -28 31 Z"
                    fill="url(#cream-${uid})"/>

              <!-- DEEP NAVY BANDANA SLIGHTLY LOWERED FOR A CLEAN SLIM NECK PEEK (~3.5-4px) -->
              <g class="fenn-bandana">
                <g class="fenn-scarf-tail" transform="translate(12, 31)">
                  <path d="M 0 0 C 18 0, 32 9, 43 24 C 28 21, 13 15, -2 7 Z" fill="#fb5c58" transform="translate(2.2, 0.4)"/>
                  <path d="M 0 -2 C 17 -2, 31 8, 42 23 C 27 20, 12 14, -2 6 Z" fill="url(#navy-${uid})"/>
                  <path d="M 1 -5 C 14 -12, 25 -14, 32 -10 C 26 -1, 15 2, 1 2 Z" fill="#fb5c58" transform="translate(2.0, 0)"/>
                  <path d="M 0 -5 C 13 -12, 24 -14, 31 -10 C 25 -1, 14 2, 0 2 Z" fill="#2d4fa0"/>
                </g>
                <!-- Balanced collar showing just a sleek ~3.5-4px peek of neck under jaw/chin -->
                <path d="M -30 14.5
                         C -18 24, -4 28, 11 27
                         C 16 26.4, 20.5 23.8, 23 21.5
                         C 22.5 27.5, 16 34.8, 9 38.8
                         C 1 45.5, -5 54.5, -6 54.5
                         C -17 46.5, -30 31.2, -30 14.5 Z"
                      fill="url(#navy-${uid})"/>
                <path d="M -9 34 C 0 32, 6 30, 10 28" fill="none" stroke="#1a2f63" stroke-width="1.9" stroke-linecap="round" opacity="0.65"/>
                <path d="M -4 41 C 2 37, 8 34, 11 32" fill="none" stroke="#1a2f63" stroke-width="1.7" stroke-linecap="round" opacity="0.55"/>
                <ellipse cx="12" cy="31" rx="6.6" ry="5.6" fill="#3256a8"/>
                <path d="M 7 35 C 11 37, 15 36, 18 33" fill="none" stroke="#1a2f63" stroke-width="1.8" stroke-linecap="round" opacity="0.6"/>
              </g>
            </g>

            <!-- LAYER 2: FULL-SIZE 3/4 TILTED HEAD (+14.5deg EYE AXIS) + EXACT GIANT EARS -->
            <g class="fenn-head" transform="translate(0, 0)">
              <!-- LEFT GIANT FENNEC EAR (pivot -34,-22 => canvas 66,106; tip at 51,6 => -15,-100!) -->
              <g class="fenn-ear-l" transform="translate(-34, -22)">
                <!-- Electric blue left rim + coral upper-right rim -->
                <path d="M 0 0 C -14 -4, -32 -10, -36 -14 L -42 -16 L -34 -22 C -48 -40, -47 -76, -24 -98 C -18 -103, -12 -103, -6 -98 C 16 -76, 34 -46, 40 -26 Z"
                      fill="#47ccff" transform="translate(-2.6, -0.5)"/>
                <path d="M -16 -102 C -8 -101, 16 -76, 38 -30 L 34 -24 C 14 -64, -8 -90, -18 -98 Z"
                      fill="#fb5c58" transform="translate(1.8, -0.8)"/>
                <!-- Warm amber outer ear (root anchored deeper behind skull so ZERO gap can ever open!) -->
                <path d="M -2 12 C -14 2, -32 -10, -36 -14 L -41 -16 L -33 -22 C -47 -40, -46 -76, -23 -97 C -17 -102, -11 -102, -5 -97 C 16 -75, 34 -46, 40 -26 L 34 10 Z"
                      fill="url(#fur-${uid})"/>
                <!-- Cream inner rim + lush peach inner ear cavity -->
                <path d="M 2 -4 C -16 -10, -35 -28, -37 -56 C -38 -78, -28 -97, -18 -98 C -10 -98, 14 -68, 28 -26 Z"
                      fill="#fff6ec"/>
                <path d="M 0 -7 C -16 -12, -33 -30, -34 -56 C -35 -75, -26 -92, -18 -93 C -11 -93, 12 -64, 24 -26 Z"
                      fill="url(#earin-${uid})"/>
                <!-- 4 bold spiky cream inner ear tufts sweeping inward from right edge -->
                <path d="M 28 -24
                         L 2 -6 L 6 -16 L -12 -20
                         L 2 -28 L -14 -36
                         L 0 -44 L -12 -54
                         L 2 -58 L -6 -70
                         C 8 -58, 20 -38, 28 -24 Z"
                      fill="#fff7ee"/>
              </g>

              <!-- RIGHT GIANT FENNEC EAR (pivot +38,-20 => canvas 138,108; tip at 186,20 => +48,-88!) -->
              <g class="fenn-ear-r" transform="translate(38, -20)">
                <!-- Blue-rimmed crown fur tuft on top-left of right ear (canvas 116,52) -->
                <path d="M -34 -36 C -28 -48, -20 -55, -13 -58 L -18 -46 Z" fill="#47ccff" transform="translate(-2.4, -0.8)"/>
                <!-- Coral-red outer right rim -->
                <path d="M -34 -34 C -8 -54, 24 -75, 45 -88 C 52 -91, 53 -78, 49 -60 C 43 -26, 31 2, 10 20 Z"
                      fill="#fb5c58" transform="translate(2.5, -0.5)"/>
                <!-- Deeper amber outer right ear (root anchored deeper behind skull so ZERO gap can ever open!) -->
                <path d="M -36 10 L -34 -34 C -28 -46, -20 -53, -14 -56 L -18 -44 C 4 -60, 26 -75, 44 -87 C 51 -90, 52 -78, 48 -60 C 42 -26, 30 2, 9 20 Z"
                      fill="url(#earback-${uid})"/>
                <!-- Cream inner border + peach ear cavity -->
                <path d="M -10 -12 C 10 -44, 34 -74, 44 -82 C 49 -84, 49 -72, 46 -56 C 40 -26, 28 -2, 8 14 Z"
                      fill="#fff6ec"/>
                <path d="M -6 -10 C 12 -40, 34 -68, 42 -76 C 46 -78, 46 -68, 43 -54 C 38 -26, 26 -4, 8 11 Z"
                      fill="url(#earin-${uid})"/>
                <!-- 4 spiky cream inner ear tufts along left inner edge -->
                <path d="M 8 12
                         L 22 2 L 14 -4 L 26 -14
                         L 16 -20 L 28 -30
                         L 18 -36 L 28 -48
                         C 16 -38, 2 -20, -8 -8 Z"
                      fill="#fff7ee"/>
              </g>

              <!-- FULL-SIZE DOWN-RIGHT 3/4 FOX HEAD (EXACT REF TILT & CHUBBY LOWER CHEEK!) -->
              <!-- Blue left cheek fur rim + coral right snout rim -->
              <path d="M -46 -16 L -58 -14 L -48 -5 L -54 2 L -42 8 L -46 13 C -36 16, -28 18, -22 18 L -14 6 Z"
                    fill="#47ccff" transform="translate(-2.4, 0.4)"/>
              <path d="M 42 -14 C 48 -6, 48 2, 44 7 C 49 12, 49 17, 43 21 C 34 24, 20 25, 6 23 L 14 10 Z"
                    fill="#fb5c58" transform="translate(2.4, 0.5)"/>

              <!-- Warm amber head dome sloping gracefully DOWN-RIGHT toward the cute snout! -->
              <path d="M -36 -20
                       C -24 -39, -4 -51, 14 -52
                       C 17 -52, 19 -50, 21 -46
                       C 24 -52, 29 -49, 35 -42
                       C 45 -32, 50 -16, 46 -2
                       C 44 4, 49 10, 47 16
                       C 44 21, 30 24.5, 10 23.5
                       C -14 22, -36 17, -54 2
                       L -48 -5 L -57 -14 L -43 -16
                       L -47 -22 L -36 -20 Z"
                    fill="url(#fur-${uid})"/>

              <!-- EXACT CREAM LOWER FACE: CHUBBY ROUND DOWN-RIGHT CHEEK + ARCHED BROW BLAZES + CUTE POINTED SNOUT! -->
              <path d="M -44 -10
                       C -34 -12, -26 -10, -24 -18
                       C -14 -30, 2 -32, 13 -24
                       C 16 -22, 16 -27, 15 -31
                       C 22 -24, 24 -12, 23 2
                       C 28 3, 30 0, 32 -8
                       C 36 -18, 42 -22, 46 -14
                       C 48 -8, 47 0, 44 7
                       C 48 11, 48 16, 42 20
                       C 33 23, 18 24.5, 4 22.5
                       C -14 20, -32 15, -44 10
                       L -37 5 L -48 0 L -36 -4 Z"
                    fill="url(#cream-${uid})"/>

              <!-- Warm amber bridge sloping DOWN-RIGHT cleanly between big front eye & small back eye straight to snout! -->
              <path d="M 16 -22 C 25 -17, 32 -5, 34 8 C 35 12, 38 14, 41 14 C 32 15, 24 11, 18 2 C 16 -5, 16 -14, 16 -22 Z"
                    fill="url(#fur-${uid})" opacity="0.96"/>

              <!-- FACE GROUP: HUGE LUSH FRONT EYE + SMALLER LOWER BACK EYE + LOW CUTE NOSE & SMILE! -->
              <g class="fenn-face">
                <g class="f-eye-normal">
                  <!-- FRONT (LEFT) EYE — HUGE, LUSH, CLIPPED ALMOND IRIS (100% PIXEL-LOCKED TO REF!) -->
                  <path d="M -14 -20 C -3 -26, 13 -22, 18 -3 C 19 0, 19 2, 17 2 C 5 2, -6 0, -12 -7 C -16 -12, -16 -17, -14 -20 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#fenn-eyel-${uid})">
                    <ellipse cx="-1.8" cy="-11.6" rx="11.4" ry="12.2" fill="url(#iris-${uid})"/>
                    <ellipse cx="-1.5" cy="-12.2" rx="6.6" ry="7.2" fill="#2b1005"/>
                    <circle cx="2.6" cy="-16.4" r="3.3" fill="#ffffff"/>
                    <circle cx="-5.8" cy="-6.4" r="1.4" fill="#ffe699"/>
                  </g>
                  <!-- Subtle warm-brown bottom iris rim curve -->
                  <path d="M -12 -9 C -10 -1, 1 2, 8 -3" fill="none" stroke="#5c240c" stroke-width="1.2" stroke-linecap="round" opacity="0.65"/>
                  <!-- Iconic thick swooping upper wing lash plunging cleanly down right edge to (+19, +2) -->
                  <path d="M -19 -24
                           C -12 -21, -3 -26, 7 -21
                           C 15 -16, 19 -7, 19 2
                           C 17 -4, 14 -13, 6 -18
                           C -2 -22, -10 -19, -12 -15
                           C -15 -18, -17 -21, -19 -24 Z"
                        fill="#1e0c06"/>

                  <!-- BACK (RIGHT) EYE — SMALLER, NARROWER & SLIGHTLY LOWER (+1.5,+1.5) CLIPPED ALMOND IRIS! -->
                  <path d="M 34 -3 C 37 -11, 46 -12, 47 -4 C 48 2, 45 8, 39 8 C 35 8, 33 3, 34 -3 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#fenn-eyer-${uid})">
                    <ellipse cx="38.2" cy="-1.4" rx="5.8" ry="8.4" transform="rotate(8 38.2 -1.4)" fill="url(#iris-${uid})"/>
                    <ellipse cx="38.0" cy="-2.0" rx="3.2" ry="4.6" transform="rotate(8 38.0 -2.0)" fill="#2b1005"/>
                    <circle cx="40.0" cy="-5.4" r="1.9" fill="#ffffff"/>
                  </g>
                  <path d="M 33 -3 C 36 -11, 45 -12, 51 -9 C 48 -7, 45 -8, 41 -7 C 37 -6, 35 -4, 33 -3 Z"
                        fill="#1e0c06"/>
                </g>

                <g class="f-eye-think" opacity="0">
                  <!-- Left fox almond eye with calm half-dropped lid & scanning amber iris -->
                  <path d="M -14 -20 C -3 -26, 13 -22, 18 -3 C 19 0, 19 2, 17 2 C 5 2, -6 0, -12 -7 C -16 -12, -16 -17, -14 -20 Z" fill="#ffffff"/>
                  <g clip-path="url(#fenn-eyel-${uid})">
                    <g class="f-think-irisl">
                      <ellipse cx="1.2" cy="-12.2" rx="10.4" ry="11.2" fill="url(#iris-${uid})"/>
                      <ellipse cx="1.6" cy="-12.6" rx="5.8" ry="6.4" fill="#2b1005"/>
                      <circle cx="5.0" cy="-16.2" r="2.8" fill="#ffffff"/>
                    </g>
                    <!-- Calm drooping fox-fur upper eyelid -->
                    <path d="M -18 -27 L 22 -27 L 22 -11.5 Q 2 -14.5, -18 -11.5 Z" fill="#f3984e"/>
                    <path d="M -16 -12 Q 2 -15, 19 -11.5" fill="none" stroke="#1e0c06" stroke-width="2.6" stroke-linecap="round"/>
                  </g>
                  <!-- Right fox eye with matching half-dropped lid & scanning iris -->
                  <path d="M 34 -3 C 37 -11, 46 -12, 47 -4 C 48 2, 45 8, 39 8 C 35 8, 33 3, 34 -3 Z" fill="#ffffff"/>
                  <g clip-path="url(#fenn-eyer-${uid})">
                    <g class="f-think-irisr">
                      <ellipse cx="40.0" cy="-1.6" rx="5.4" ry="7.6" transform="rotate(8 40.0 -1.6)" fill="url(#iris-${uid})"/>
                      <ellipse cx="40.2" cy="-1.8" rx="3.1" ry="4.4" fill="#2b1005"/>
                      <circle cx="42.0" cy="-4.2" r="1.5" fill="#ffffff"/>
                    </g>
                    <path d="M 30 -14 L 51 -14 L 51 -2.8 Q 41 -4.8, 30 -2.2 Z" fill="#f3984e"/>
                    <path d="M 32 -2.4 Q 41 -4.8, 49 -2.8" fill="none" stroke="#1e0c06" stroke-width="2.2" stroke-linecap="round"/>
                  </g>
                </g>
                <g class="f-eye-blink" opacity="0">
                  <path d="M -15 -10 Q 1 -2, 17 -7" fill="none" stroke="#1e0c06" stroke-width="3.2" stroke-linecap="round"/>
                  <path d="M 33 -2 Q 40 3, 47 -3" fill="none" stroke="#1e0c06" stroke-width="2.8" stroke-linecap="round"/>
                </g>
                <g class="f-eye-happy" opacity="0">
                  <path d="M -15 -8 Q 1 -22, 17 -5" fill="none" stroke="#1e0c06" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 33 -1 Q 40 -11, 47 -2" fill="none" stroke="#1e0c06" stroke-width="3.2" stroke-linecap="round"/>
                </g>
                <g class="f-eye-oops" opacity="0">
                  <!-- Flustered fennec > < squint eyes (character-fitted, NO generic bug-eyes!) -->
                  <path d="M -13 -20 L 9 -10 L -11 0" fill="none" stroke="#1e0c06" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 48 -11 L 33 -2 L 48 6" fill="none" stroke="#1e0c06" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
                  <ellipse cx="-14" cy="4" rx="7.5" ry="4.0" fill="#ff7b82" opacity="0.52"/>
                  <ellipse cx="46" cy="9" rx="5.0" ry="3.0" fill="#ff7b82" opacity="0.48"/>
                </g>

                <!-- CUTE LOW-SET NOSE (tucked directly under back eye at +38,+13.5) & SWEET COY SMILE / WORRIED OOPS MOUTH -->
                <path d="M 34.2 12.2 C 36.2 10.6, 40.4 10.8, 41.4 12.8 C 41.6 14.8, 38.8 16.4, 36.4 15.8 C 34.2 15.2, 33.4 13.4, 34.2 12.2 Z"
                      fill="#23120c"/>
                <path class="f-mouth-norm" d="M 15.4 13.8 C 18.4 17.4, 22.8 18.5, 27.2 17.8" fill="none" stroke="#2c1710" stroke-width="1.55" stroke-linecap="round"/>
                <path class="f-mouth-oops" opacity="0" d="M 13.5 18.2 Q 17.5 13.8, 21.5 17.4 Q 25.5 20.6, 29.5 16.0" fill="none" stroke="#2c1710" stroke-width="2.1" stroke-linecap="round"/>
              </g>
            </g>

            <!-- FX -->
            <g class="fenn-spark" opacity="0" transform="translate(56, -86)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff7d6" stroke="#fb6e5b" stroke-width="1.2"/>
            </g>
            <g class="fenn-sweat" opacity="0" transform="translate(-44, -36)">
              <path d="M 0 -16 C 9.5 -2, 12.5 8, 0 14 C -12.5 8, -9.5 -2, 0 -16 Z" fill="#2bd4ff" stroke="#ffffff" stroke-width="3.2" stroke-linejoin="round" paint-order="stroke"/>
              <path d="M 0 -15.2 C 9.0 -2, 11.8 7.5, 0 13.2 C -11.8 7.5, -9.0 -2, 0 -15.2 Z" fill="none" stroke="#145599" stroke-width="1.5"/>
              <path d="M -3.5 -3 C -5.5 2, -4.5 7, -1.5 9" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" opacity="0.92"/>
              <circle cx="3.2" cy="5.5" r="1.6" fill="#ffffff" opacity="0.88"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, headRot: 0, earL: 0, earR: 0, scarfRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.fenn-root'),
        head: host.querySelector('.fenn-head'),
        earL: host.querySelector('.fenn-ear-l'),
        earR: host.querySelector('.fenn-ear-r'),
        scarfTail: host.querySelector('.fenn-scarf-tail'),
        face: host.querySelector('.fenn-face'),
        eyeNorm: host.querySelector('.f-eye-normal'),
        eyeThink: host.querySelector('.f-eye-think'),
        thinkIrisL: host.querySelector('.f-think-irisl'),
        thinkIrisR: host.querySelector('.f-think-irisr'),
        eyeBlink: host.querySelector('.f-eye-blink'),
        eyeHappy: host.querySelector('.f-eye-happy'),
        eyeOops: host.querySelector('.f-eye-oops'),
        mouthNorm: host.querySelector('.f-mouth-norm'),
        mouthOops: host.querySelector('.f-mouth-oops'),
        spark: host.querySelector('.fenn-spark'),
        sweat: host.querySelector('.fenn-sweat'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.2;
      let tTy = Math.sin(t * 2.4) * 2.0;
      let tRot = inst.mouseX * 1.8 + Math.sin(t * 1.6) * 1.0;
      let tHeadRot = inst.mouseX * 3.0 + Math.sin(t * 1.9) * 1.5;
      let tSx = 1 + Math.sin(t * 2.4 - 0.5) * 0.014 + pw * 0.1;
      let tSy = 1 - Math.sin(t * 2.4 - 0.5) * 0.014 - pw * 0.1;
      let tEarL = Math.sin(t * 2.8) * 3.0 + (Math.sin(t * 0.9) > 0.92 ? -6.5 : 0);
      let tEarR = -Math.sin(t * 2.5 + 0.8) * 2.8;
      let tScarf = Math.sin(t * 3.2) * 5.0;
      let faceX = inst.mouseX * 3.2;
      let faceY = inst.mouseY * 1.8;

      if (st === 'thinking') {
        tHeadRot = -2.4 + Math.sin(t * 1.5) * 1.2;
        tEarL = -3.2 + Math.sin(t * 2.6) * 1.4;
        tEarR = 3.5 + Math.sin(t * 2.1 + 1.0) * 1.4;
        tScarf = -4 + Math.sin(t * 2.0) * 4.5;
        faceX = -3.6 + Math.sin(t * 1.6) * 1.8;
        faceY = -2.2;
      } else if (st === 'coding') {
        tTy = Math.abs(Math.sin(t * 7.5)) * -3.6;
        tHeadRot = Math.sin(t * 7.5) * 2.2;
        tEarL = -2.2 + Math.sin(t * 11) * 2.2;
        tEarR = 2.2 - Math.sin(t * 11) * 2.2;
        tScarf = Math.sin(t * 9) * 11;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.4));
        tTy = -hop * 8.5;
        tSx = 1 + (1 - hop) * 0.05;
        tSy = 1 - (1 - hop) * 0.04 + hop * 0.04;
        tEarL = -3.0 - hop * 2.0;
        tEarR = 3.0 + hop * 2.0;
        tScarf = Math.sin(t * 8) * 12;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 24) * 2.6;
        tTy = 1.5;
        tEarL = -4.8 + Math.sin(t * 18) * 1.6;
        tEarR = 4.4 - Math.sin(t * 18) * 1.6;
        tHeadRot = Math.sin(t * 20) * 2.8;
      }

      const k = Math.min(1, dt * 11);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.headRot += (tHeadRot - s.headRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.earL += (tEarL - s.earL) * k; s.earR += (tEarR - s.earR) * k;
      s.scarfRot += (tScarf - s.scarfRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.3) > 4.14;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(128 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, 0) rotate(${s.headRot.toFixed(2)})`);
        r.earL.setAttribute('transform', `translate(-34, -22) rotate(${s.earL.toFixed(2)})`);
        r.earR.setAttribute('transform', `translate(38, -20) rotate(${s.earR.toFixed(2)})`);
        r.scarfTail.setAttribute('transform', `translate(12, 31) rotate(${s.scarfRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && !blink) ? '1' : '0');
        r.eyeThink.setAttribute('opacity', (st === 'thinking' && !blink) ? '1' : '0');
        const scanX = st === 'thinking' ? Math.sin(t * 2.0) * 3.2 : 0;
        r.thinkIrisL.setAttribute('transform', `translate(${scanX.toFixed(2)}, 0)`);
        r.thinkIrisR.setAttribute('transform', `translate(${(scanX * 0.55).toFixed(2)}, 0)`);
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (r.mouthNorm) r.mouthNorm.setAttribute('opacity', st === 'oops' ? '0' : '1');
        if (r.mouthOops) r.mouthOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        r.sweat.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'oops') {
          const swSlide = ((t * 14) % 12) - 4;
          const swSc = 0.94 + Math.sin(t * 7.5) * 0.08;
          r.sweat.setAttribute('transform', `translate(-46, ${(-38 + swSlide).toFixed(1)}) scale(${swSc.toFixed(2)})`);
        }
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#e85a47" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#ffffff" stroke="#2f5aa8" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 48) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'vera',
    no: '#05',
    clientAvatarIndex: 5,
    name: 'Vera',
    sub: '珊瑚红底 · 淡紫层次短发低丸子 · 清澈蓝眼 · 深藏青领口',
    refUri: '',
    copy: {
      idle:     '微微仰眸望着远方，发丝轻拂安静待命',
      thinking: '蓝眸灵动转盼推敲，侧边低丸子跟着轻快晃动…',
      coding:   '眼神清亮专注，细腻打磨每一处细节！',
      done:     '轻扬笑眼点亮收尾，温柔又利落 ✨',
      oops:     '呀地轻轻一怔，别担心我马上帮你顺好',
    },
    bubble: {
      idle:     '你好呀～我是 Vera，今天想一起创作点什么？',
      thinking: '我在细细琢磨更好的表达，马上回复你…',
      coding:   '正在认真润色和打磨细节，很快就好！',
      done:     '完成啦，每一处衔接都很柔和自然 ✨',
      oops:     '哎呀出了点小插曲，这就帮你轻巧修好！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <!-- Exact 1:1 vivid coral-red backdrop -->
          <linearGradient id="vera-bg-${uid}" x1="0.1" y1="0.04" x2="0.9" y2="0.96">
            <stop offset="0%" stop-color="#fa5e4d"/>
            <stop offset="55%" stop-color="#f55142"/>
            <stop offset="100%" stop-color="#ee473a"/>
          </linearGradient>
          <linearGradient id="vera-skin-${uid}" x1="0.18" y1="0.10" x2="0.82" y2="0.94">
            <stop offset="0%" stop-color="#fff4ee"/>
            <stop offset="62%" stop-color="#fde3da"/>
            <stop offset="100%" stop-color="#f6cfc3"/>
          </linearGradient>
          <linearGradient id="vera-neck-${uid}" x1="0.2" y1="0.05" x2="0.8" y2="0.95">
            <stop offset="0%" stop-color="#f9d8cc"/>
            <stop offset="55%" stop-color="#fde5dc"/>
            <stop offset="100%" stop-color="#fff0e8"/>
          </linearGradient>
          <!-- Exact 1:1 sunlit lavender -> periwinkle -> muted violet hair gradients -->
          <linearGradient id="vera-hair-${uid}" x1="0.14" y1="0.04" x2="0.88" y2="0.96">
            <stop offset="0%" stop-color="#c8adef"/>
            <stop offset="48%" stop-color="#ac8cd9"/>
            <stop offset="100%" stop-color="#8969bb"/>
          </linearGradient>
          <linearGradient id="vera-hair-mid-${uid}" x1="0.12" y1="0.08" x2="0.88" y2="0.92">
            <stop offset="0%" stop-color="#d2baf5"/>
            <stop offset="52%" stop-color="#b494e0"/>
            <stop offset="100%" stop-color="#9271c4"/>
          </linearGradient>
          <linearGradient id="vera-hair-dk-${uid}" x1="0.15" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#7658a8"/>
            <stop offset="55%" stop-color="#5a4287"/>
            <stop offset="100%" stop-color="#44316b"/>
          </linearGradient>
          <!-- #00-style 5-stop luminous steel-navy -> cerulean -> ice-sky iris gradient -->
          <linearGradient id="vera-iris-${uid}" x1="0.45" y1="0" x2="0.55" y2="1">
            <stop offset="0%" stop-color="#20304a"/>
            <stop offset="32%" stop-color="#3a5b85"/>
            <stop offset="60%" stop-color="#6494c0"/>
            <stop offset="82%" stop-color="#9cc6e8"/>
            <stop offset="100%" stop-color="#d2ebfc"/>
          </linearGradient>
          <linearGradient id="vera-coat-${uid}" x1="0.15" y1="0" x2="0.85" y2="1">
            <stop offset="0%" stop-color="#415488"/>
            <stop offset="55%" stop-color="#314170"/>
            <stop offset="100%" stop-color="#253259"/>
          </linearGradient>
          <linearGradient id="vera-lip-lo-${uid}" x1="0.3" y1="0" x2="0.6" y2="1">
            <stop offset="0%" stop-color="#efa69e"/>
            <stop offset="55%" stop-color="#f6bdb6"/>
            <stop offset="100%" stop-color="#fbd5cf" stop-opacity="0.72"/>
          </linearGradient>
          <linearGradient id="vera-lip-up-${uid}" x1="0.4" y1="1" x2="0.5" y2="0">
            <stop offset="0%" stop-color="#efa7a0"/>
            <stop offset="70%" stop-color="#f7c4bd" stop-opacity="0.75"/>
            <stop offset="100%" stop-color="#fce0da" stop-opacity="0"/>
          </linearGradient>
          <linearGradient id="vera-lip-line-${uid}" x1="0" y1="0.6" x2="1" y2="0.4">
            <stop offset="0%" stop-color="#762b2d"/>
            <stop offset="18%" stop-color="#a84145"/>
            <stop offset="50%" stop-color="#be4c50"/>
            <stop offset="82%" stop-color="#9c3c40"/>
            <stop offset="100%" stop-color="#7e2f32"/>
          </linearGradient>
          <radialGradient id="vera-blush-${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#f59894" stop-opacity="0.46"/>
            <stop offset="100%" stop-color="#f59894" stop-opacity="0"/>
          </radialGradient>
          <clipPath id="vera-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <!-- Exact 1:1 2-unit macro sclera clips (left far eye: 48.0..59.6 x 71.4..83.2, right near eye: 76.5..100.2 x 62.2..75.8) -->
          <clipPath id="vera-eyel-${uid}">
            <path d="M 48.0 78.0 C 48.6 73.2, 51.6 71.4, 55.4 72.2 C 57.6 72.8, 59.0 74.4, 59.6 76.4 C 58.6 80.2, 55.8 83.0, 52.4 83.2 C 49.4 83.2, 48.0 80.8, 48.0 78.0 Z"/>
          </clipPath>
          <clipPath id="vera-eyer-${uid}">
            <path d="M 76.5 69.8 C 79.2 64.2, 85.6 62.2, 92.6 63.6 C 96.6 64.6, 99.4 67.2, 100.2 70.2 C 98.0 73.8, 92.6 75.8, 86.0 75.8 C 80.8 75.6, 77.6 73.2, 76.5 69.8 Z"/>
          </clipPath>
          <!-- Dreamy half-lidded contemplative thinking sclera clips (~34% lowered, clear blue gaze!) -->
          <clipPath id="vera-think-eyel-${uid}">
            <path d="M 48.0 78.0 C 50.2 74.6, 55.2 74.0, 59.6 76.4 C 58.6 80.2, 55.8 83.0, 52.4 83.2 C 49.4 83.2, 48.0 80.8, 48.0 78.0 Z"/>
          </clipPath>
          <clipPath id="vera-think-eyer-${uid}">
            <path d="M 76.5 69.8 C 81.5 65.6, 92.2 65.4, 100.2 69.8 C 98.0 73.8, 92.6 75.8, 86.0 75.8 C 80.8 75.6, 77.6 73.2, 76.5 69.8 Z"/>
          </clipPath>
        </defs>

        <g clip-path="url(#vera-clip-${uid})">
          <rect width="200" height="200" fill="url(#vera-bg-${uid})"/>

          <g class="vera-root" transform="translate(0, 0)">
            <!-- LAYER 1: BACK HAIR, WINDSWEPT LEFT FLYAWAYS & FLUFFY LOW MESSY BUN (1:1 Grid!) -->
            <g class="vera-hair-back" transform="translate(104, 142) rotate(0) translate(-104, -142)">
              <!-- UPPER-LEFT MULTI-STRAND WIND-SWEPT FLYAWAYS WITH CORAL AIR SLITS (1:1 2-unit grid!) -->
              <!-- Strand 1: Topmost floating crown arch (pale lilac -> sky-blue tip at 49.5,17.0, coral air slit underneath!) -->
              <path d="M 96 9.0 C 86 2.2, 72 2.0, 60 7.2 C 55 9.5, 51.5 13.0, 49.5 17.0 C 54.5 12.2, 62.5 8.2, 73.5 6.8 C 82.0 5.8, 89.5 7.5, 95.5 11.2 Z" fill="#63d6ff"/>
              <path d="M 96 9.0 C 87 2.4, 75 2.0, 65 5.2 C 74 4.8, 84 6.2, 95.5 11.2 Z" fill="#ddb7eb" opacity="0.88"/>
              <!-- Strand 2: Upper-left sky-blue flying spire peeling cleanly out to (30.0, 38.5) -->
              <path d="M 90 10.5 C 72 9.2, 52 16.5, 38 28.5 C 34.2 31.8, 31.5 35.2, 30.0 38.5 C 35.2 33.2, 42.5 27.5, 51.5 23.0 C 64.5 16.5, 77.5 13.5, 89.5 13.2 Z" fill="#59d4ff"/>
              <!-- Strand 3: Far-left sweeping sky-blue wing reaching (17.5, 67.0) -> delicate tip (21.0, 77.5) -->
              <path d="M 68 14.5 C 48 24.5, 30 41.0, 20.8 58.0 C 17.2 64.8, 17.0 71.5, 21.0 77.5 C 19.6 71.2, 20.6 64.2, 25.0 56.8 C 33.5 43.2, 48.0 29.5, 67.5 19.2 Z" fill="#59d4ff"/>
              <!-- Strand 4: Lower-mid sweeping sky-blue curved arc reaching (20.8, 82.0) -> inward tip (25.2, 95.8) with coral air gap! -->
              <path d="M 41.5 46.0 C 31.0 56.5, 22.8 69.5, 20.8 81.5 C 20.0 87.5, 21.5 92.2, 25.2 95.8 C 23.2 90.8, 22.8 84.8, 24.8 78.2 C 27.8 68.5, 34.5 58.5, 43.2 49.5 Z" fill="#58d3ff"/>
              <path d="M 41.5 49.0 C 33.0 58.5, 26.2 69.5, 24.2 80.5 C 27.2 72.5, 33.2 62.5, 42.5 53.0 Z" fill="#b497e3" opacity="0.76"/>
              <!-- Strand 5: Inner mid-left separated lavender lock with electric sky-blue outer rim (29.2, 84.5 -> 36.5, 99.5) -->
              <path d="M 41.5 56.5 C 33.8 64.5, 29.0 74.5, 29.2 84.5 C 29.4 91.2, 32.0 96.2, 36.5 99.5 C 34.2 93.8, 33.8 86.8, 35.8 78.5 C 37.5 71.0, 40.5 64.0, 44.2 58.5 Z" fill="#bca2ea"/>
              <path d="M 41.2 57.5 C 33.8 65.5, 29.0 75.0, 29.2 84.8 C 29.4 91.2, 32.0 96.2, 36.5 99.5 C 33.2 94.5, 31.5 88.5, 31.6 81.8 C 31.8 73.8, 35.2 65.8, 41.8 59.0 Z" fill="#58d3ff"/>

              <!-- SOFT CORAL-PINK OUTER RIGHT CROWN RIM CRESCENT -->
              <path d="M 108 6.5 C 132 10.0, 152 26.0, 164 52.0 C 169 63.0, 171 75.0, 169 87.0 C 168 72.0, 162 54.0, 150 37.0 C 138 22.0, 123 12.5, 108 9.0 Z" fill="#ff9489"/>

              <!-- Deep plum-violet under-hair shadow (trimmed cleanly above left cheek/chin so coral backdrop breathes behind left lock!) -->
              <path d="M 46 58 C 44 74, 48 92, 58 104 C 72 118, 96 124, 118 128 C 138 128, 154 118, 160 94 C 165 68, 154 32, 122 16 C 88 4, 56 26, 46 58 Z"
                    fill="url(#vera-hair-dk-${uid})"/>

              <!-- INTERLACING 4-STRAND LEFT SIDEBURN CASCADE (scaled up ~1.13x from temple anchor 44,96 for fuller presence!) -->
              <g transform="translate(44, 96) scale(1.13, 1.11) translate(-44, -96)">
              <!-- 1. Outermost airy sky-blue flick curving sharply out-left to (21.0, 110.8) -->
              <path d="M 41.5 94.0 C 35.2 102.5, 28.5 108.5, 21.0 110.8 C 29.8 111.2, 36.8 107.2, 42.8 98.5 Z" fill="#5ad4ff"/>
              <path d="M 41.5 96.5 C 36.5 103.5, 31.2 108.0, 25.0 110.2 C 32.0 109.2, 37.8 105.2, 42.5 98.8 Z" fill="#b497e3" opacity="0.72"/>

              <!-- 2. Outer-left floating sky-blue curved wisp dipping cleanly to (37.2, 136.0) with coral air gap -->
              <path d="M 39.2 100.5
                       C 33.2 109.5, 30.8 120.5, 32.6 129.5
                       C 33.5 133.0, 35.2 135.2, 37.2 136.2
                       C 35.0 132.2, 34.0 126.5, 34.8 119.5
                       C 35.6 112.5, 37.8 106.2, 41.0 101.2 Z"
                    fill="#57d3ff"/>

              <!-- 3. INTERLACING LOCK B (BEHIND / INNER): starts beside left cheek, passes BEHIND Lock A, curves down-right to (59.8, 154.2) with bright sky-blue rim! -->
              <path d="M 42.5 84.0
                       C 40.5 98.0, 40.2 114.0, 41.2 128.5
                       C 42.4 140.5, 48.2 149.8, 59.8 154.2
                       C 51.8 148.5, 47.2 138.8, 47.0 125.5
                       C 46.8 117.5, 49.0 112.0, 51.4 107.0
                       C 49.0 101.0, 47.5 93.0, 47.5 84.0 Z"
                    fill="#9578c7"/>
              <!-- Deeper violet cheek-side volume shade along inner edge of Lock B -->
              <path d="M 46.8 92.0 C 46.5 101.0, 47.8 108.5, 50.8 107.5 C 48.4 113.5, 46.8 120.5, 46.8 128.0 C 45.2 118.0, 44.8 105.0, 45.2 92.0 Z"
                    fill="#785cad" opacity="0.82"/>
              <!-- Electric sky-blue backlit outer rim hugging lower half of Lock B below the crossing -->
              <path d="M 41.2 127.5 C 42.0 139.8, 47.8 149.5, 59.8 154.2 C 50.2 148.2, 44.8 139.2, 43.2 127.5 Z"
                    fill="#59d4ff"/>
              <!-- Soft cast shadow dropped by Lock A onto Lock B right at the X-crossing (y=128..135) -->
              <path d="M 42.0 128.0 C 44.2 130.5, 46.2 133.0, 47.6 135.2 C 47.0 131.8, 46.5 128.5, 46.2 125.5 Z"
                    fill="#6c509e" opacity="0.62"/>

              <!-- 4. INTERLACING LOCK A (IN FRONT / CROSSING OVER LOCK B!): sweeps from outer left (38,98) diagonally OVER Lock B to crisp rightward tip (62.5, 140.2)! -->
              <path d="M 39.2 96.5
                       C 36.6 106.5, 36.8 116.8, 40.4 125.5
                       C 44.4 134.2, 52.2 139.5, 62.5 140.2
                       C 54.0 137.2, 47.6 131.0, 44.2 122.2
                       C 41.4 114.5, 41.2 105.5, 42.8 97.2 Z"
                    fill="#c8b1f0"/>
              <!-- Soft sunlit pale-lilac outer edge sheen on crossing Lock A -->
              <path d="M 38.8 102.0 C 37.2 111.5, 38.4 120.5, 43.2 128.2 C 40.2 120.2, 39.2 111.2, 40.4 102.2 Z"
                    fill="#dec8fc" opacity="0.72"/>
              </g>
              <!-- Inner delicate lavender tail curling gently right under chin to (72, 153) -->
              <path d="M 74 126 C 75 136, 73 145, 67 152 C 74 148, 79 140, 81 129 Z" fill="#9a7bce"/>
              <path d="M 74 128 C 75 137, 72 146, 67 152 C 72 147, 76 139, 77 130 Z" fill="#7ddbff" opacity="0.78"/>
              <!-- Small dark nape wisps behind right neck below ear -->
              <path d="M 122 114 C 122 125, 125 134, 132 140 C 129 132, 128 124, 130 116 Z" fill="#5b4388"/>
              <path d="M 128 118 C 130 129, 134 137, 141 142 C 137 133, 136 125, 136 118 Z" fill="#7054a4"/>

              <!-- FLUFFY LOW MESSY LAVENDER BUN (lifted & aerated with feathery coral-lit wisps, 1:1 Ref!) -->
              <g class="vera-bun" transform="translate(140, 128) rotate(0) translate(-140, -128)">
                <!-- Airy feathery radiating outer wispy bun strands -->
                <path d="M 154 94 C 165 84, 176 82, 184 88 C 175 88, 167 93, 159 100 Z" fill="#e694a4"/>
                <path d="M 161 97 C 174 91, 185 96, 189 106 C 181 101, 172 100, 163 105 Z" fill="#c993db"/>
                <path d="M 167 106 C 180 105, 188 115, 185 128 C 181 118, 175 113, 165 112 Z" fill="#dd92b6"/>
                <path d="M 167 118 C 178 123, 181 135, 173 145 C 173 136, 169 128, 161 124 Z" fill="#b986d6"/>
                <path d="M 158 129 C 166 139, 163 149, 153 152 C 156 144, 155 137, 149 132 Z" fill="#8b6abd"/>
                <path d="M 146 133 C 148 142, 143 149, 136 150 C 141 144, 142 138, 140 133 Z" fill="#6f53a4"/>
                <!-- Deep plum-violet bun core mass -->
                <path d="M 141 104 C 153 92, 172 95, 178 111 C 182 126, 173 144, 157 146 C 143 147, 133 135, 135 119 C 136 112, 138 107, 141 104 Z"
                      fill="url(#vera-hair-dk-${uid})"/>
                <!-- Coiled sculpted lavender bun ribbon layers -->
                <path d="M 146 101 C 160 94, 175 101, 178 116 C 180 126, 173 137, 163 142 C 169 132, 171 120, 165 110 C 160 103, 152 101, 146 101 Z"
                      fill="url(#vera-hair-mid-${uid})"/>
                <path d="M 143 112 C 153 102, 168 105, 172 117 C 175 128, 168 140, 155 142 C 162 135, 165 125, 160 117 C 155 111, 148 110, 143 112 Z"
                      fill="url(#vera-hair-${uid})"/>
                <path d="M 139 123 C 145 116, 157 117, 162 126 C 165 134, 159 142, 149 143 C 154 138, 156 131, 152 125 C 148 121, 143 121, 139 123 Z"
                      fill="#7f5fb3"/>
                <!-- Sunlit lilac & coral-pink bun edge highlights -->
                <path d="M 156 100 C 167 102, 175 112, 176 124 C 172 114, 165 106, 155 104 Z" fill="#dbc2fa" opacity="0.72"/>
                <path d="M 167 102 C 176 109, 181 121, 175 134 C 176 122, 173 111, 166 105 Z" fill="#ff9ca2" opacity="0.68"/>
                <path d="M 147 109 C 157 108, 165 115, 165 126 M 143 120 C 151 119, 157 125, 156 134"
                      fill="none" stroke="#483370" stroke-width="1.0" stroke-linecap="round" opacity="0.80"/>
              </g>

              <!-- MAIN UPPER-CROWN & RIGHT SWEEPING BACK HAIR VOLUME (left edge trimmed cleanly inside separated Strands 2-5!) -->
              <path d="M 96 12
                       C 82 6.5, 62 14.5, 48 28.5
                       C 38 38.5, 32 51.0, 32 64.0
                       C 35 55.5, 40 48.0, 46 42.5
                       C 39 54.5, 36 68.0, 39 82.0
                       L 68 62.0
                       L 118 32.0
                       C 138 42.0, 152 64.0, 156 96.0
                       C 162 84.0, 166 68.0, 162 50.0
                       C 156 26.0, 134 9.0, 106 8.5
                       C 101 8.5, 98 10.0, 96 12 Z"
                    fill="url(#vera-hair-${uid})"/>
              <!-- Top airy wispy flyaway strands arcing off crown (1:1 Panel 1!) -->
              <path d="M 96 12 C 88 2.0, 72 1.5, 58 9.0 C 71 5.0, 84 6.5, 93 13.5 Z" fill="#c7acee"/>
              <path d="M 100 11.5 C 106 4.0, 118 3.5, 128 9.5 C 118 7.0, 108 8.0, 102 13.0 Z" fill="#d3b4ec"/>
            </g>

            <!-- LAYER 2: SLENDER NECK, SCULPTED COLLARBONE COLOR BLOCKS, DEEP LEFT SHADOW & STANDING RIGHT COLLAR (1:1 2-unit grid!) -->
            <g class="vera-body">
              <!-- Slender upright neck & chest base -->
              <path d="M 74 125 L 82 146 C 84 156, 84 164, 72 174 L 56 204 L 138 204 L 128 156 C 122 148, 118 134, 120 112 Z"
                    fill="url(#vera-neck-${uid})"/>
              <!-- Sculpted warm coral-peach cast jaw shadow on upper neck -->
              <path d="M 72 126
                       C 78 131, 82 138, 84 147
                       C 92 136, 104 125, 118 114
                       L 119 109
                       L 94 119
                       Z"
                    fill="#ec9f94" opacity="0.90"/>
              <!-- Soft vertical peach cylindrical shading along right neck edge -->
              <path d="M 118 118 C 116 132, 118 144, 123 151 L 127 151 C 121 143, 120 131, 121 116 Z" fill="#f3b6aa" opacity="0.72"/>

              <!-- SCULPTED COLLARBONE & NECK-TENDON COLOR BLOCKS (1:1 2-unit grid!) -->
              <!-- 1. Left lapel cast shadow + left clavicle peach block hugging inner V-neck -->
              <path d="M 84.5 162.5
                       C 82.0 168.0, 77.5 172.5, 72.5 176.2
                       C 67.5 180.0, 64.5 185.0, 63.0 189.5
                       L 68.2 192.0
                       C 68.5 186.5, 70.5 181.2, 74.5 177.2
                       C 77.0 176.5, 79.4 177.0, 81.2 178.2
                       C 80.2 175.8, 78.0 174.6, 75.5 174.5
                       C 79.5 171.5, 83.2 167.8, 85.0 163.5 Z"
                    fill="#f1b0a3" opacity="0.88"/>
              <!-- 2. Sculpted Y-shaped neck tendon + right clavicle color block (97.5,158 -> 92.5,170 -> sharp tip 85.2,175.8!) -->
              <path d="M 97.6 157.8
                       C 95.8 163.5, 94.0 167.8, 92.4 170.0
                       C 90.0 172.4, 87.6 174.2, 85.2 175.8
                       C 88.8 174.6, 92.6 172.8, 96.2 171.2
                       C 99.0 170.0, 101.6 169.5, 104.0 169.2
                       L 103.5 167.4
                       C 100.8 168.0, 98.2 168.6, 95.6 169.0
                       C 96.2 165.4, 96.8 161.6, 97.6 157.8 Z"
                    fill="#eda598" opacity="0.92"/>
              <path d="M 96.4 162.5 C 95.2 166.2, 93.8 169.0, 91.2 171.4 C 93.6 170.5, 95.6 168.8, 96.4 162.5 Z"
                    fill="#e29385" opacity="0.62"/>
              <!-- Crisp delicate left neck contour line (stops cleanly behind standing left collar!) -->
              <path d="M 75.5 129.0 C 81.2 135.5, 84.2 146.5, 84.8 158.0 C 85.0 162.5, 84.6 166.0, 82.8 169.0"
                    fill="none" stroke="#5c4764" stroke-width="1.05" stroke-linecap="round"/>

              <!-- Pale lavender-white inner crew tee inside V-neck (60..84, y=184..204) -->
              <path d="M 56 188 C 66 192, 76 191, 88 184 L 84 204 L 54 204 Z" fill="#eceaf4"/>
              <path d="M 60 190 C 68 193, 76 192, 86 186" fill="none" stroke="#cdc9de" stroke-width="1.7" stroke-linecap="round"/>

              <!-- DEEP INDIGO-NAVY LEFT SHOULDER & STANDING LAPEL WITH DEEP DARK-NAVY INNER SHADOW BLOCK (1:1 Grid!) -->
              <!-- Left outer shoulder base (steps down below left collar notch at 65,168!) -->
              <path d="M 38 186
                       C 44 178, 54 171, 65 168
                       C 71 161, 77 156, 84 153
                       L 85.5 162.5
                       C 81 169, 73 175, 67 182
                       C 64 187, 61 193, 59 202
                       L 38 202 Z"
                    fill="url(#vera-coat-${uid})"/>
              <!-- Bright electric sky-blue backlit rim hugging left shoulder AND stepped rising left collar! -->
              <path d="M 37.5 185.5 C 43.5 177.2, 53.5 170.2, 64.5 167.0 C 70.5 160.2, 76.8 155.0, 83.8 152.2 L 84.4 155.0 C 78.2 157.8, 72.5 162.5, 66.8 169.2 C 56.2 172.2, 47.0 178.8, 41.2 187.0 Z"
                    fill="#4ecbff"/>
              <!-- Crisp sky-blue diagonal lapel fold highlight line separating shoulder & lapel -->
              <path d="M 65.5 168.5 C 60.5 175.5, 56.0 183.5, 52.0 192.5" fill="none" stroke="#53cdff" stroke-width="1.35" stroke-linecap="round" opacity="0.88"/>
              <!-- DEEP DARK-NAVY SHADOW BLOCK INSIDE LEFT COLLAR (x=58..85.5, y=155..200 — 1:1 User Request!) -->
              <path d="M 84.0 155.2
                       C 77.5 159.0, 71.5 164.5, 66.8 171.2
                       C 63.0 177.0, 59.5 185.0, 56.5 198.0
                       L 59.8 200.0
                       C 62.5 191.0, 65.5 184.5, 69.2 179.5
                       C 74.0 173.5, 81.2 168.2, 85.4 162.8
                       Z"
                    fill="#1b264a"/>
              <!-- Subtle deep shadow pocket gradient on upper-left collar wall -->
              <path d="M 84.0 155.5 C 79.0 159.2, 74.5 164.0, 71.0 169.5 L 75.5 171.5 C 79.5 168.0, 83.0 165.0, 85.4 162.8 Z"
                    fill="#141d3a" opacity="0.82"/>

              <!-- DEEP INDIGO-NAVY RIGHT STANDING COLLAR (稍微立起来!) + STEPPED RIGHT SHOULDER (1:1 2-unit grid!) -->
              <!-- Step 1: Outer stepped right shoulder completely filling behind curved standing collar seam (zero gap!) -->
              <path d="M 82 204
                       C 96 184, 110 166, 126 157
                       L 146 161
                       C 154 165, 161 171, 165 180
                       L 166 204 Z"
                    fill="url(#vera-coat-${uid})"/>
              <!-- Coral-salmon outer rim hugging stepped right shoulder (146,161 -> 164,179) -->
              <path d="M 145.5 160.2 C 154.5 164.2, 161.5 170.5, 165.8 179.5 L 163.0 180.8 C 159.0 172.5, 152.5 166.8, 144.2 162.8 Z"
                    fill="#ff877a"/>
              <!-- Bold sculpted dark-navy fabric fold shadow wedge inside right chest -->
              <path d="M 134 173.5 C 122 181.0, 111 190.5, 102 204 L 116 204 C 121 192.5, 127 182.5, 134 173.5 Z"
                    fill="#212e57" opacity="0.88"/>

              <!-- Step 2: STANDING RIGHT COLLAR BAND RISING ABOVE SHOULDER (122,148 -> crest 134,144 -> back drop 148,162!) -->
              <path d="M 74 204
                       C 88 182, 104 162, 121 148.5
                       C 127 145.0, 135 144.2, 140.5 146.8
                       C 143.5 150.2, 146.2 155.8, 148.2 161.8
                       C 138.0 158.8, 127.5 160.2, 118.0 166.8
                       C 107.0 174.5, 96.5 187.5, 86.5 204 Z"
                    fill="url(#vera-coat-${uid})"/>
              <!-- Soft sunlit lighter slate-blue + subtle rosy-coral bounce on standing collar crest -->
              <path d="M 122 149.2 C 129 146.0, 136 146.0, 140 148.8 C 142.5 152.0, 144.8 156.2, 146.5 160.5 C 138 157.8, 129 158.8, 120 164.0 C 128 156.5, 133 152.0, 122 149.2 Z"
                    fill="#5c6294" opacity="0.52"/>
              <!-- Bright coral-salmon rim highlight tracing the standing collar crest & vertical back drop (1:1 Grid!) -->
              <path d="M 120.5 148.0
                       C 127.5 143.8, 136.0 143.2, 141.5 146.2
                       C 144.8 150.0, 147.6 155.6, 149.6 161.8
                       L 146.6 162.2
                       C 144.8 156.4, 142.2 151.2, 139.2 148.0
                       C 134.5 145.8, 127.2 146.5, 121.5 149.5 Z"
                    fill="#ff8d80"/>
              <!-- Crisp deep dark-navy underside fold crease defining the 3D stepped lip of the standing collar! -->
              <path d="M 147.2 161.6 C 137.5 158.5, 127.0 160.0, 117.5 166.8 C 106.5 174.6, 96.0 187.8, 86.2 204"
                    fill="none" stroke="#1a2444" stroke-width="1.65" stroke-linecap="round"/>
              <!-- Subtle deep shadow immediately under the standing collar lip -->
              <path d="M 146.8 162.0 C 137.0 159.2, 127.0 161.0, 117.5 168.0 C 108.0 175.0, 99.0 186.5, 90.0 202.0 C 98.5 188.5, 108.5 177.2, 119.0 169.8 C 128.5 163.2, 137.8 161.2, 146.8 162.0 Z"
                    fill="#1c2748" opacity="0.72"/>
              <!-- Clean inner V-neck lapel edge -->
              <path d="M 74.5 204 C 88.5 182, 104.2 162, 121.0 148.5" fill="none" stroke="#1d2747" stroke-width="1.25" stroke-linecap="round"/>
            </g>

            <!-- LAYER 3: HEAD GROUP (EXACT 1:1 3/4 UPWARD-GAZING FACE, SOFT CHEEK, EAR, STEEL-BLUE EYES & LAYERED LAVENDER BANGS) -->
            <g class="vera-head" transform="translate(104, 142) rotate(0) translate(-104, -142)">
              <!-- Exposed right ear (exact 2-unit grid: x=119..143, y=83.5..109.5!) -->
              <path d="M 119 89 C 125 83.2, 137 82.8, 141.8 88.5 C 145 93.2, 141.5 103.5, 133.5 108.5 C 128 111.2, 122 110.2, 119 107.2 Z"
                    fill="url(#vera-skin-${uid})" stroke="#6f4f66" stroke-width="1.05" stroke-linejoin="round"/>
              <!-- Sculpted warm-rose inner ear helix & concha shadows -->
              <path d="M 122 93 C 127 87.2, 136.5 87.2, 137.8 93.0 C 138.8 97.8, 134.5 103.5, 128.5 105.5 C 124.5 104.5, 123.5 99.5, 126.5 96.5 C 129.0 94.5, 132.5 95.0, 132.2 98.5"
                    fill="#eaaba2" opacity="0.72"/>
              <path d="M 123.5 92.2 C 128.0 87.6, 136.0 87.8, 137.4 93.2" fill="none" stroke="#9d6d76" stroke-width="0.95" stroke-linecap="round"/>
              <path d="M 125.0 97.8 C 128.2 98.2, 129.8 101.2, 127.0 104.2" fill="none" stroke="#9d6d76" stroke-width="0.9" stroke-linecap="round"/>

              <!-- EXACT 1:1 SUB-PIXEL LEFT FACE PROFILE: subtle orbital dip (47.6,86) -> gentle soft cheek swell (46.8,97) -> sleek inward tuck to crisp chin (62.8,126.4)! -->
              <path d="M 79 28
                       C 96 30, 114 45, 121 68
                       C 124 81, 122.5 96, 118.5 108.5
                       C 113.5 113.5, 102.0 119.0, 88.5 123.0
                       C 78.5 125.8, 70.2 127.0, 64.2 126.6
                       C 61.2 126.4, 59.6 124.6, 57.6 121.2
                       C 54.6 116.4, 51.2 111.4, 48.4 106.0
                       C 47.0 103.0, 46.6 99.5, 46.7 95.8
                       C 46.8 92.5, 47.5 89.2, 47.6 86.0
                       C 47.6 82.8, 47.2 79.5, 46.6 76.0
                       C 46.6 67.8, 51.2 54.0, 62.5 40.5
                       C 68.5 32.5, 73.5 28.5, 79 28 Z"
                    fill="url(#vera-skin-${uid})"/>
              <!-- Luminous cream-white rim highlight hugging the left cheek & taut jaw slope (1:1 macro Ref!) -->
              <path d="M 47.5 92.5 C 47.2 97.5, 47.6 102.2, 49.4 106.5 C 51.8 111.8, 55.2 116.8, 58.6 121.8 C 59.8 123.6, 61.2 124.8, 63.0 125.4 C 60.4 124.0, 57.6 119.5, 54.6 114.2 C 51.4 108.5, 48.8 102.5, 48.6 96.5 C 48.5 94.8, 48.2 93.4, 47.5 92.5 Z"
                    fill="#fffdf9" opacity="0.88"/>
              <!-- Crisp delicate sub-pixel S-curve left cheek-to-chin contour (subtle cheek protrusion -> sleek inward tuck -> delicate chin corner!) -->
              <path d="M 47.0 78.5
                       C 47.5 82.0, 47.7 85.5, 47.5 88.8
                       C 47.2 92.0, 46.7 95.2, 46.8 98.5
                       C 47.0 102.5, 48.4 106.5, 51.0 111.2
                       C 53.8 116.2, 56.8 120.5, 59.2 123.8
                       C 60.6 125.6, 62.0 126.4, 64.6 126.7
                       C 69.2 127.2, 73.6 127.6, 76.8 129.8"
                    fill="none" stroke="#483b56" stroke-width="1.12" stroke-linecap="round" stroke-linejoin="round"/>

              <!-- FACE FEATURES GROUP (2.5D parallax) -->
              <g class="vera-face" transform="translate(0, 0)">
                <!-- Soft warm rose cheek blush glows + delicate diagonal blush hatches (1:1 Panel 3!) -->
                <ellipse cx="49.5" cy="87.5" rx="6.2" ry="4.0" transform="rotate(-12 49.5 87.5)" fill="url(#vera-blush-${uid})"/>
                <ellipse cx="90.5" cy="84.5" rx="11.5" ry="6.2" transform="rotate(-8 90.5 84.5)" fill="url(#vera-blush-${uid})"/>
                <g stroke="#f09b96" stroke-width="1.05" stroke-linecap="round" opacity="0.72">
                  <line x1="46.4" y1="88.5" x2="47.6" y2="85.6"/>
                  <line x1="49.4" y1="88.0" x2="50.6" y2="85.1"/>
                  <line x1="85.5" y1="86.2" x2="87.2" y2="82.8"/>
                  <line x1="89.4" y1="86.0" x2="91.1" y2="82.6"/>
                  <line x1="93.3" y1="85.8" x2="95.0" y2="82.4"/>
                </g>

                <!-- EYEBROWS (exact 2-unit grid: graceful soft arch, individually rigged for expressive thinking!) -->
                <g class="vera-brows" transform="translate(0, 0)">
                  <path class="vera-brow-l" d="M 46.8 66.2 C 49.4 62.4, 52.6 61.2, 56.2 62.4 C 53.0 63.0, 50.2 64.2, 47.4 66.8 Z" fill="#5d4972"/>
                  <path class="vera-brow-r" d="M 71.8 56.6 C 79.8 51.8, 91.2 52.0, 102.8 58.2 C 91.2 54.0, 80.6 54.2, 72.6 57.6 Z" fill="#5b466f"/>
                </g>

                <!-- EYES OPEN (EXACT 1:1 2-UNIT GRID: parallel serene upward-left gaze, wide outer-right sclera, crisp single catchlight!) -->
                <g class="vera-eyes-open" opacity="1">
                  <!-- LEFT EYE (far eye, tucked cleanly inside face edge: 48.0..59.6 x 71.4..83.2) -->
                  <path d="M 48.0 78.0 C 48.6 73.2, 51.6 71.4, 55.4 72.2 C 57.6 72.8, 59.0 74.4, 59.6 76.4 C 58.6 80.2, 55.8 83.0, 52.4 83.2 C 49.4 83.2, 48.0 80.8, 48.0 78.0 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#vera-eyel-${uid})">
                    <path d="M 47.2 73.4 L 60.4 71.4 L 59.8 75.6 C 55.8 73.2, 51.2 73.6, 48.0 77.4 Z" fill="#d6d2ea" opacity="0.42"/>
                    <g class="vera-irisl" transform="translate(0, 0)">
                      <!-- Positioned at (54.5, 77.2) rx=4.25 ry=5.05 -> exact 1:1 parallel upward-left gaze! -->
                      <g transform="translate(54.5, 77.2) rotate(-5)">
                        <ellipse cx="0" cy="0" rx="4.25" ry="5.05" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.60" stroke-opacity="0.78"/>
                        <path d="M -4.25 -0.8 C -2.8 -5.0, 2.8 -5.0, 4.25 -0.8 C 2.2 -1.6, -2.2 -1.6, -4.25 -0.8 Z" fill="#233654" opacity="0.78"/>
                        <ellipse cx="0.0" cy="2.4" rx="3.1" ry="2.0" fill="#89b5db" opacity="0.90"/>
                        <ellipse cx="0.0" cy="3.0" rx="1.9" ry="1.15" fill="#c3dff5" opacity="0.88"/>
                        <ellipse cx="0.1" cy="-0.4" rx="1.65" ry="1.95" fill="#223450"/>
                        <!-- Clean single crisp upper-left-center catchlight (1:1 Ref!) -->
                        <circle cx="-0.35" cy="-1.95" r="0.92" fill="#ffffff"/>
                        <circle cx="-1.8" cy="1.6" r="0.45" fill="#e4f3ff" opacity="0.55"/>
                      </g>
                    </g>
                  </g>
                  <!-- Soft warm-rose upper lid shade & double eyelid crease -->
                  <path d="M 48.2 70.2 C 51.4 68.2, 55.4 68.4, 58.6 70.6 C 55.6 69.2, 51.6 69.0, 48.6 71.2 Z" fill="#eca099" opacity="0.48"/>
                  <path d="M 48.2 70.2 C 51.4 68.0, 55.4 68.2, 58.6 70.6" fill="none" stroke="#a57882" stroke-width="0.82" stroke-linecap="round" opacity="0.88"/>
                  <!-- Soft plum-indigo underside lash glow -->
                  <path d="M 47.0 78.2 C 48.0 72.6, 51.4 70.4, 55.8 71.4 C 58.2 72.2, 59.6 74.0, 59.8 76.2 C 58.4 73.8, 55.8 72.4, 52.4 72.4 C 49.6 72.6, 48.2 75.0, 48.0 78.4 Z"
                        fill="#5d4975" opacity="0.52"/>
                  <!-- Velvety sculpted dark-charcoal upper lash ribbon tucked neatly inside left temple -->
                  <path d="M 47.8 78.6
                           C 47.2 77.4, 46.4 76.4, 45.4 75.6
                           C 46.6 75.4, 47.4 75.0, 48.0 74.4
                           L 47.0 72.8
                           C 48.2 72.8, 49.0 72.6, 49.8 72.0
                           L 49.6 70.4
                           C 51.0 70.8, 52.4 70.6, 54.4 71.0
                           C 57.2 71.6, 59.2 73.6, 59.8 76.2
                           C 58.4 73.8, 55.8 72.2, 52.6 72.2
                           C 49.8 72.2, 48.2 74.8, 47.8 78.6 Z"
                        fill="#231e2e"/>
                  <path d="M 52.0 70.8 L 51.6 69.2 L 53.0 70.6 Z" fill="#231e2e"/>
                  <!-- Clean subtle lower lash line -->
                  <path d="M 49.4 82.4 C 52.0 83.6, 55.4 83.4, 58.2 81.0 C 55.4 83.8, 51.8 84.0, 49.4 82.8 Z"
                        fill="#5c4b6e" opacity="0.80"/>

                  <!-- RIGHT EYE (EXACT 1:1 2-UNIT GRID: iris at 86.4, 69.3 rx=6.0 ry=6.3 -> wide bright outer-right sclera & sleek bottom lid at y=75.8!) -->
                  <path d="M 76.5 69.8 C 79.2 64.2, 85.6 62.2, 92.6 63.6 C 96.6 64.6, 99.4 67.2, 100.2 70.2 C 98.0 73.8, 92.6 75.8, 86.0 75.8 C 80.8 75.6, 77.6 73.2, 76.5 69.8 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#vera-eyer-${uid})">
                    <path d="M 75.6 66.4 L 101.6 64.0 L 100.4 69.4 C 94.6 65.2, 85.8 64.6, 76.8 69.2 Z" fill="#d6d2ea" opacity="0.42"/>
                    <g class="vera-irisr" transform="translate(0, 0)">
                      <!-- Positioned at (86.4, 69.3) rx=6.0 ry=6.3: 3.9px white on inner-left, 7.8px wide white triangle on outer-right -> exact dreamy up-left gaze! -->
                      <g transform="translate(86.4, 69.3) rotate(-4)">
                        <ellipse cx="0" cy="0" rx="6.0" ry="6.3" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.62" stroke-opacity="0.78"/>
                        <path d="M -6.0 -1.0 C -3.9 -6.2, 3.9 -6.2, 6.0 -1.0 C 3.1 -2.0, -3.1 -2.0, -6.0 -1.0 Z" fill="#233654" opacity="0.78"/>
                        <ellipse cx="0.0" cy="2.9" rx="4.4" ry="2.55" fill="#8ab6dc" opacity="0.90"/>
                        <ellipse cx="0.0" cy="3.5" rx="2.8" ry="1.45" fill="#c4e0f6" opacity="0.88"/>
                        <ellipse cx="-0.05" cy="-0.5" rx="2.3" ry="2.45" fill="#223450"/>
                        <!-- Clean single crisp upper-left-center catchlight + subtle lower iris reflection (1:1 Ref!) -->
                        <circle cx="-1.3" cy="-2.05" r="1.08" fill="#ffffff"/>
                        <circle cx="-2.8" cy="1.8" r="0.55" fill="#e4f3ff" opacity="0.55"/>
                      </g>
                    </g>
                  </g>
                  <!-- Warm rosy-peach inner-upper lid blush & sleek double eyelid crease -->
                  <path d="M 76.6 65.0 C 78.6 61.6, 82.8 60.2, 88.0 60.4 C 83.2 61.6, 79.4 63.2, 77.2 66.4 Z" fill="#eb9f96" opacity="0.58"/>
                  <path d="M 76.8 64.2 C 82.6 59.8, 91.2 59.8, 98.4 64.4" fill="none" stroke="#a57882" stroke-width="0.86" stroke-linecap="round" opacity="0.88"/>
                  <!-- Warm dark-wine outer corner notch (exact ref 98.2..102.0 x 70.0..72.0!) -->
                  <path d="M 98.2 71.8 C 99.6 70.8, 100.6 70.0, 101.8 70.2 L 100.8 71.6 C 99.8 72.0, 99.0 72.2, 98.2 71.8 Z" fill="#5c2d2e" opacity="0.88"/>
                  <!-- Soft plum-indigo underside lash glow -->
                  <path d="M 75.8 69.8 C 78.6 63.0, 85.8 60.8, 93.8 62.6 C 98.0 63.6, 101.2 66.6, 103.6 69.4 C 102.0 70.2, 100.8 70.8, 100.0 71.2 C 99.2 68.0, 96.0 65.0, 90.8 64.2 C 84.4 63.4, 79.2 65.8, 76.6 70.4 Z"
                        fill="#5d4975" opacity="0.54"/>
                  <!-- Velvety smooth sculpted dark-charcoal upper lash arch + sleek horizontal-winged outer tail -->
                  <path d="M 75.6 70.0
                           C 78.0 63.8, 84.2 61.2, 91.6 62.2
                           C 96.4 62.8, 100.2 65.4, 103.4 68.8
                           L 105.0 70.4
                           C 103.0 70.8, 101.2 70.8, 100.0 71.0
                           C 98.8 67.6, 95.6 64.8, 90.8 63.8
                           C 84.8 62.8, 79.6 65.4, 76.6 70.4 Z"
                        fill="#231e2e"/>
                  <!-- 5 crisp delicate micro upper-lash wisps matching exact grid positions -->
                  <path d="M 78.6 65.0 L 77.2 63.6 L 79.8 64.0 Z M 81.8 62.8 L 80.8 61.0 L 83.2 62.0 Z M 87.2 61.6 L 86.8 59.8 L 88.6 61.4 Z M 94.8 63.0 L 96.4 61.6 L 96.2 63.6 Z M 99.6 66.2 L 101.8 65.4 L 100.8 67.2 Z"
                        fill="#231e2e"/>
                  <!-- Clean subtle lower eyelid line hugging y=75.8 + delicate outer micro-lash tick -->
                  <path d="M 79.6 75.0 C 85.4 76.4, 93.0 75.8, 98.8 71.6 C 93.4 76.4, 85.2 77.0, 79.6 75.4 Z"
                        fill="#5c4b6e" opacity="0.78"/>
                  <path d="M 96.4 73.6 L 97.8 74.6 L 95.6 74.4 Z" fill="#5c4b6e" opacity="0.72"/>
                </g>

                <!-- EYES THINKING (dreamy ~34% half-lidded poetic contemplation — seamless porcelain skin + drifting sapphire irises!) -->
                <g class="vera-eyes-think" opacity="0">
                  <!-- Left far half-lidded eye -->
                  <path d="M 48.0 78.0 C 50.2 74.6, 55.2 74.0, 59.6 76.4 C 58.6 80.2, 55.8 83.0, 52.4 83.2 C 49.4 83.2, 48.0 80.8, 48.0 78.0 Z" fill="#ffffff"/>
                  <g clip-path="url(#vera-think-eyel-${uid})">
                    <path d="M 47.2 74.0 L 60.4 72.8 L 59.8 77.2 C 55.8 75.2, 51.2 75.6, 48.0 78.6 Z" fill="#d0cce8" opacity="0.46"/>
                    <g class="vera-think-irisl" transform="translate(0, 0)">
                      <g transform="translate(54.2, 77.6) rotate(-5)">
                        <ellipse cx="0" cy="0" rx="4.25" ry="5.0" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.60" stroke-opacity="0.78"/>
                        <path d="M -4.25 -0.8 C -2.8 -4.9, 2.8 -4.9, 4.25 -0.8 C 2.2 -1.6, -2.2 -1.6, -4.25 -0.8 Z" fill="#233654" opacity="0.78"/>
                        <ellipse cx="0.0" cy="2.3" rx="3.1" ry="2.0" fill="#89b5db" opacity="0.92"/>
                        <ellipse cx="0.0" cy="2.9" rx="1.9" ry="1.15" fill="#c3dff5" opacity="0.90"/>
                        <ellipse cx="0.1" cy="-0.3" rx="1.65" ry="1.9" fill="#223450"/>
                        <circle cx="-0.35" cy="-1.75" r="0.92" fill="#ffffff"/>
                      </g>
                    </g>
                  </g>
                  <!-- Seamless rose double-lid crease (zero dark skin patch!) -->
                  <path d="M 48.4 71.8 C 51.6 69.8, 55.4 70.0, 58.6 72.2" fill="none" stroke="#a57882" stroke-width="0.82" stroke-linecap="round" opacity="0.86"/>
                  <!-- Softly arched velvety charcoal upper lash -->
                  <path d="M 46.2 76.8 C 49.4 73.6, 55.2 73.0, 60.0 76.2 C 59.2 77.2, 58.4 77.4, 57.6 77.0 C 54.0 74.8, 50.0 75.2, 47.8 78.4 Z" fill="#231e2e"/>
                  <path d="M 49.4 82.4 C 52.0 83.6, 55.4 83.4, 58.2 81.0 C 55.4 83.8, 51.8 84.0, 49.4 82.8 Z" fill="#5c4b6e" opacity="0.80"/>

                  <!-- Right near half-lidded eye -->
                  <path d="M 76.5 69.8 C 81.5 65.6, 92.2 65.4, 100.2 69.8 C 98.0 73.8, 92.6 75.8, 86.0 75.8 C 80.8 75.6, 77.6 73.2, 76.5 69.8 Z" fill="#ffffff"/>
                  <g clip-path="url(#vera-think-eyer-${uid})">
                    <path d="M 75.6 66.8 L 101.6 65.4 L 100.4 70.4 C 94.6 67.2, 85.8 66.8, 76.8 70.2 Z" fill="#d0cce8" opacity="0.46"/>
                    <g class="vera-think-irisr" transform="translate(0, 0)">
                      <g transform="translate(86.2, 70.0) rotate(-4)">
                        <ellipse cx="0" cy="0" rx="6.0" ry="6.2" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.62" stroke-opacity="0.78"/>
                        <path d="M -6.0 -1.0 C -3.8 -6.0, 3.8 -6.0, 6.0 -1.0 C 3.0 -2.0, -3.0 -2.0, -6.0 -1.0 Z" fill="#233654" opacity="0.78"/>
                        <ellipse cx="0.0" cy="2.9" rx="4.3" ry="2.5" fill="#89b5db" opacity="0.92"/>
                        <ellipse cx="0.0" cy="3.6" rx="2.7" ry="1.45" fill="#c3dff5" opacity="0.90"/>
                        <ellipse cx="0.1" cy="-0.3" rx="2.25" ry="2.45" fill="#223450"/>
                        <circle cx="-0.45" cy="-2.0" r="1.22" fill="#ffffff"/>
                      </g>
                    </g>
                  </g>
                  <!-- Seamless rose double-lid crease -->
                  <path d="M 78.2 63.8 C 84.2 60.8, 92.4 61.4, 99.6 65.4" fill="none" stroke="#a57882" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <!-- Dreamy gracefully arched velvety charcoal upper lash with outer wing -->
                  <path d="M 75.8 69.6 C 81.4 64.4, 92.4 64.2, 101.8 69.6 L 103.2 70.6 C 101.2 71.0, 100.2 71.0, 99.4 70.6 C 91.8 66.4, 82.0 66.4, 76.6 70.4 Z" fill="#231e2e"/>
                  <path d="M 79.6 75.0 C 85.4 76.4, 93.0 75.8, 98.8 71.6 C 93.4 76.4, 85.2 77.0, 79.6 75.4 Z" fill="#5c4b6e" opacity="0.78"/>
                </g>

                <!-- EYES BLINK (aligned strictly inside Vera's left cheek edge & exact eye sockets!) -->
                <g class="vera-eyes-blink" opacity="0">
                  <path d="M 48.0 77.6 Q 53.6 81.2 59.4 76.8" fill="none" stroke="#282236" stroke-width="2.2" stroke-linecap="round"/>
                  <path d="M 76.8 70.8 Q 88.4 75.8 100.4 70.6" fill="none" stroke="#282236" stroke-width="2.4" stroke-linecap="round"/>
                </g>

                <!-- EYES HAPPY (done — 1:1 eye-socket aligned: lowered ~3.5px onto real iris centers & strictly inside left face contour!) -->
                <g class="vera-eyes-happy" opacity="0">
                  <!-- Left far smiling crescent centered cleanly over iris (54.5, 77.2), strictly inside x>=48.0 -->
                  <path d="M 49.0 73.2 C 51.8 71.2, 55.4 71.4, 58.2 73.4" fill="none" stroke="#a57882" stroke-width="0.80" stroke-linecap="round" opacity="0.82"/>
                  <path d="M 48.0 79.6
                           C 50.6 74.6, 55.6 74.2, 59.4 78.2
                           C 59.2 79.0, 58.6 79.2, 58.0 78.8
                           C 55.2 76.2, 51.4 76.4, 48.8 80.2
                           C 48.2 80.4, 47.8 80.0, 48.0 79.6 Z"
                        fill="#231e2e"/>
                  <path d="M 48.4 79.6 Q 53.4 74.6, 58.8 78.4" fill="none" stroke="#231e2e" stroke-width="1.65" stroke-linecap="round"/>
                  <!-- Right near smiling crescent centered cleanly over iris (86.4, 69.3) with dainty outer lash flick -->
                  <path d="M 79.0 64.8 C 84.6 62.2, 92.2 62.8, 98.4 66.4" fill="none" stroke="#a57882" stroke-width="0.84" stroke-linecap="round" opacity="0.84"/>
                  <path d="M 76.8 72.6
                           C 82.0 66.2, 92.4 65.8, 100.0 71.6
                           L 102.0 71.8
                           C 100.8 72.8, 99.8 73.2, 98.8 72.8
                           C 92.0 68.4, 82.8 68.6, 78.0 73.4
                           C 77.2 73.6, 76.5 73.2, 76.8 72.6 Z"
                        fill="#231e2e"/>
                  <path d="M 77.6 72.8 Q 88.2 66.4, 99.6 72.0" fill="none" stroke="#231e2e" stroke-width="1.80" stroke-linecap="round"/>
                </g>

                <!-- EYES OOPS (1:1 clean anime startled/flustered eyes — shrunk trembling sapphire irises + clean lashes, ZERO tears & ZERO cartoon X!) -->
                <g class="vera-eyes-oops" opacity="0">
                  <!-- Left far startled eye -->
                  <path d="M 48.0 78.0 C 48.6 73.2, 51.6 71.4, 55.4 72.2 C 57.6 72.8, 59.0 74.4, 59.6 76.4 C 58.6 80.2, 55.8 83.0, 52.4 83.2 C 49.4 83.2, 48.0 80.8, 48.0 78.0 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#vera-eyel-${uid})">
                    <path d="M 47.2 73.4 L 60.4 71.4 L 59.8 75.4 C 55.8 73.2, 51.2 73.6, 48.0 77.2 Z" fill="#d6d2ea" opacity="0.38"/>
                    <g class="vera-oops-irisl" transform="translate(0, 0)">
                      <g transform="translate(54.2, 77.2) rotate(-5)">
                        <ellipse cx="0" cy="0" rx="3.4" ry="4.1" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.58" stroke-opacity="0.78"/>
                        <path d="M -3.4 -0.7 C -2.2 -4.0, 2.2 -4.0, 3.4 -0.7 C 1.8 -1.3, -1.8 -1.3, -3.4 -0.7 Z" fill="#233654" opacity="0.76"/>
                        <ellipse cx="0.0" cy="1.9" rx="2.4" ry="1.5" fill="#9bc8ec" opacity="0.94"/>
                        <ellipse cx="0.1" cy="-0.3" rx="1.25" ry="1.5" fill="#223450"/>
                        <circle cx="-0.4" cy="-1.5" r="0.95" fill="#ffffff"/>
                      </g>
                    </g>
                  </g>
                  <path d="M 48.2 70.0 C 51.4 67.8, 55.4 68.0, 58.6 70.4" fill="none" stroke="#a57882" stroke-width="0.82" stroke-linecap="round" opacity="0.88"/>
                  <path d="M 47.8 78.6 C 47.2 77.4, 46.4 76.4, 45.4 75.6 C 46.6 75.4, 47.4 75.0, 48.0 74.4 L 47.0 72.8 C 48.2 72.8, 49.0 72.6, 49.8 72.0 L 49.6 70.4 C 51.0 70.8, 52.4 70.6, 54.4 71.0 C 57.2 71.6, 59.2 73.6, 59.8 76.2 C 58.4 73.8, 55.8 72.2, 52.6 72.2 C 49.8 72.2, 48.2 74.8, 47.8 78.6 Z"
                        fill="#231e2e"/>
                  <path d="M 49.4 82.4 C 52.0 83.6, 55.4 83.4, 58.2 81.0 C 55.4 83.8, 51.8 84.0, 49.4 82.8 Z" fill="#5c4b6e" opacity="0.80"/>

                  <!-- Right near startled eye -->
                  <path d="M 76.5 69.8 C 79.2 64.2, 85.6 62.2, 92.6 63.6 C 96.6 64.6, 99.4 67.2, 100.2 70.2 C 98.0 73.8, 92.6 75.8, 86.0 75.8 C 80.8 75.6, 77.6 73.2, 76.5 69.8 Z"
                        fill="#ffffff"/>
                  <g clip-path="url(#vera-eyer-${uid})">
                    <path d="M 75.6 66.2 L 101.6 63.8 L 100.4 69.0 C 94.6 65.0, 85.8 64.4, 76.8 69.0 Z" fill="#d6d2ea" opacity="0.38"/>
                    <g class="vera-oops-irisr" transform="translate(0, 0)">
                      <g transform="translate(86.8, 69.2) rotate(-4)">
                        <ellipse cx="0" cy="0" rx="4.75" ry="5.0" fill="url(#vera-iris-${uid})" stroke="#384d72" stroke-width="0.60" stroke-opacity="0.78"/>
                        <path d="M -4.75 -0.8 C -3.0 -4.8, 3.0 -4.8, 4.75 -0.8 C 2.4 -1.6, -2.4 -1.6, -4.75 -0.8 Z" fill="#233654" opacity="0.76"/>
                        <ellipse cx="0.0" cy="2.3" rx="3.4" ry="2.0" fill="#9bc8ec" opacity="0.94"/>
                        <ellipse cx="0.1" cy="-0.3" rx="1.75" ry="1.95" fill="#223450"/>
                        <circle cx="-0.5" cy="-1.8" r="1.25" fill="#ffffff"/>
                      </g>
                    </g>
                  </g>
                  <path d="M 78.0 61.6 C 84.4 58.6, 93.0 59.2, 100.0 63.4" fill="none" stroke="#a57882" stroke-width="0.86" stroke-linecap="round" opacity="0.86"/>
                  <path d="M 75.6 69.8 C 78.6 63.2, 85.4 61.0, 93.4 62.6 C 97.6 63.6, 100.6 66.2, 102.6 68.4 L 103.6 69.2 C 101.6 69.8, 100.4 70.2, 99.6 70.2 C 98.2 67.2, 95.2 64.8, 91.2 64.2 C 84.6 63.4, 79.4 65.8, 76.8 70.4 Z"
                        fill="#231e2e"/>
                  <path d="M 79.6 75.0 C 85.4 76.4, 93.0 75.8, 98.8 71.6 C 93.4 76.4, 85.2 77.0, 79.6 75.4 Z" fill="#5c4b6e" opacity="0.78"/>
                </g>

                <!-- DAINTY 3/4 UPWARD NOSE (exact Panel 3: 59.6,82.2 -> 58.2,86.2 -> 60.4,89.2) -->
                <ellipse cx="57.8" cy="84.8" rx="0.65" ry="1.8" transform="rotate(-12 57.8 84.8)" fill="#fffbf8" opacity="0.78"/>
                <path d="M 59.6 82.4 C 58.2 84.8, 58.0 86.8, 60.4 89.2" fill="none" stroke="#996d70" stroke-width="0.95" stroke-linecap="round"/>
                <path d="M 59.8 83.6 C 61.2 85.2, 61.6 87.2, 60.4 89.0 C 59.4 87.6, 59.0 85.6, 59.8 83.6 Z" fill="#f1bdb4" opacity="0.48"/>

                <!-- SERENE SCULPTED MACRO LIPS (5-layer 1:1 Ref: Cupid's-bow upper lip, plump translucent lower lip, under-shadow, gloss dot & graded berry crease!) -->
                <g class="vera-m-norm" opacity="1">
                  <!-- 1. Soft double-peaked Cupid's-bow upper lip cushion -->
                  <path d="M 59.8 101.1
                           C 60.6 99.3, 61.8 98.4, 62.8 98.7
                           C 63.6 99.0, 64.2 98.9, 65.4 98.4
                           C 67.2 97.9, 69.8 98.8, 72.8 100.2
                           C 68.4 99.6, 63.6 99.8, 59.8 101.1 Z"
                        fill="url(#vera-lip-up-${uid})" opacity="0.92"/>
                  <!-- 2. Plump translucent rose-peach lower lip pillow (fuller on left-center, tapering smoothly up-right!) -->
                  <path d="M 59.8 101.4
                           C 60.6 103.6, 63.0 104.5, 65.8 104.0
                           C 68.8 103.4, 71.2 101.8, 73.4 100.5
                           C 68.8 100.0, 63.8 100.1, 59.8 101.4 Z"
                        fill="url(#vera-lip-lo-${uid})" opacity="0.95"/>
                  <!-- 3. Whisper-soft under-lip shadow hint for subtle 3D pillowing -->
                  <path d="M 61.4 103.7 C 63.2 104.5, 65.4 104.4, 67.2 103.8 C 65.2 104.0, 63.2 104.0, 61.4 103.7 Z"
                        fill="#e39d95" opacity="0.42"/>
                  <!-- 4. Soft lip-surface sheen + crisp luminous white-cream lower-lip specular dot (1:1 macro Ref!) -->
                  <ellipse cx="64.8" cy="101.4" rx="2.2" ry="0.55" transform="rotate(-6 64.8 101.4)" fill="#ffebe6" opacity="0.52"/>
                  <ellipse cx="66.0" cy="102.3" rx="0.72" ry="0.48" transform="rotate(-8 66.0 102.3)" fill="#fffcf9" opacity="0.94"/>
                  <!-- 5. Weight- & color-graded lip parting crease (plump dark-wine corners, softer translucent berry-rose arch in middle!) -->
                  <path d="M 59.3 101.7
                           C 60.4 100.7, 62.4 99.8, 65.6 99.6
                           C 68.6 99.4, 71.4 99.8, 74.0 100.1
                           C 74.3 100.2, 74.2 100.8, 73.7 100.9
                           C 71.4 100.9, 68.6 100.4, 65.6 100.5
                           C 62.6 100.6, 61.0 101.4, 60.0 102.3
                           C 59.4 102.6, 58.9 102.1, 59.3 101.7 Z"
                        fill="url(#vera-lip-line-${uid})"/>
                </g>
                <g class="vera-m-think" opacity="0">
                  <!-- Awake playful off-center pondering pout ('hmm~' subtle curious wave shifted gently right!) -->
                  <path d="M 63.4 100.4 C 65.2 98.5, 68.8 98.4, 71.8 99.8 C 69.2 99.6, 66.0 99.8, 63.4 100.4 Z" fill="url(#vera-lip-up-${uid})" opacity="0.90"/>
                  <path d="M 63.4 100.8 C 64.4 103.4, 67.4 104.2, 70.4 102.8 C 71.8 102.0, 72.4 100.8, 71.8 99.8 C 69.2 100.0, 66.0 100.2, 63.4 100.8 Z" fill="url(#vera-lip-lo-${uid})" opacity="0.96"/>
                  <ellipse cx="68.2" cy="101.8" rx="0.78" ry="0.48" fill="#fffcf9" opacity="0.95"/>
                  <path d="M 62.6 101.2 C 64.8 99.6, 67.0 100.6, 69.2 100.2 C 70.8 99.8, 72.0 99.0, 72.8 98.6" fill="none" stroke="#88343c" stroke-width="1.42" stroke-linecap="round"/>
                </g>
                <g class="vera-m-coding" opacity="0">
                  <path d="M 60.2 100.8 Q 66.8 101.8 73.6 99.6" fill="none" stroke="#7d484b" stroke-width="1.35" stroke-linecap="round"/>
                </g>
                <g class="vera-m-happy" opacity="0">
                  <path d="M 59.6 100.4 C 64.5 105.6, 72.0 104.2, 74.8 99.4 C 70.0 100.6, 64.5 100.8, 59.6 100.4 Z"
                        fill="#e68286" stroke="#7d484b" stroke-width="1.15" stroke-linejoin="round"/>
                </g>
                <g class="vera-m-oops" opacity="0">
                  <!-- Sculpted painterly anime flustered wavy-open mouth ('呀…') matching Vera's delicate lip style -->
                  <path d="M 61.2 103.0 C 62.2 98.8, 65.8 97.4, 69.6 98.8 C 71.2 99.4, 72.0 100.8, 71.4 102.4 C 68.8 101.4, 64.2 101.8, 61.2 103.0 Z"
                        fill="#bf525a" stroke="#6d343b" stroke-width="1.10" stroke-linejoin="round"/>
                  <path d="M 62.8 101.8 C 65.0 100.2, 68.2 100.0, 70.4 101.4 C 68.4 102.0, 65.2 102.2, 62.8 101.8 Z" fill="#f0959a" opacity="0.88"/>
                  <path d="M 62.4 103.6 C 65.2 104.5, 68.4 104.0, 70.6 102.6 C 68.0 103.0, 65.0 103.2, 62.4 103.6 Z" fill="url(#vera-lip-lo-${uid})" opacity="0.86"/>
                </g>
              </g>

              <!-- LAYER 4: FRONT LAYERED LAVENDER BANGS, COHESIVE CROWN SWEEP INTO BUN & LONG CHEEK-FRAMING LOCKS (1:1 Ref!) -->
              <g class="vera-bangs" transform="translate(0, 0)">
                <!-- NATURAL MULTI-ZONE WARM CORAL-PEACH FOREHEAD CAST SHADOWS (directly under crown parting, diagonal hairline, bangs gaps & right hair curtain!) -->
                <!-- 1. Broad warm-peach crown parting & diagonal hairline cast shadow (exact 2-unit grid: 70.5,57 -> 83.5,31 -> 90.5,33!) -->
                <path d="M 70.2 57.0
                         C 72.6 47.2, 78.0 37.8, 84.4 31.2
                         C 86.2 29.8, 87.4 29.6, 90.2 31.8
                         L 91.2 34.4
                         C 88.6 33.8, 86.0 34.8, 82.8 38.0
                         C 78.0 42.6, 73.8 49.4, 71.2 58.0 Z"
                      fill="#ec9d90" opacity="0.86"/>
                <!-- Soft feathered inner forehead glow melting the hairline shadow into sunlit skin -->
                <path d="M 70.8 59.0 C 74.0 49.0, 79.6 39.8, 86.4 34.2 C 88.2 33.4, 89.8 33.6, 91.0 35.0 C 87.0 36.8, 81.8 42.0, 77.2 49.2 C 74.2 53.8, 72.2 57.8, 71.0 61.6 Z"
                      fill="#f4b5a8" opacity="0.54"/>
                <!-- 2. Right forehead edge cast shadow tucked along the descending right hair curtain -->
                <path d="M 88.4 33.0 C 88.8 43.0, 91.8 53.2, 98.4 62.6 L 101.2 61.0 C 95.4 52.4, 92.0 42.4, 91.2 32.4 Z"
                      fill="#efa79a" opacity="0.78"/>
                <!-- 3. Warm peach cast shadow above left eyebrow & inside skin slits between center bangs -->
                <path d="M 47.2 69.5 C 47.8 61.6, 51.8 53.6, 58.2 47.6 L 60.6 51.2 C 55.8 56.4, 52.6 62.6, 50.4 69.0 Z"
                      fill="#efa598" opacity="0.80"/>
                <path d="M 58.2 51.5 C 57.4 58.2, 58.2 64.6, 61.2 69.8 L 64.2 68.2 C 61.8 63.2, 61.4 57.2, 62.6 51.4 Z"
                      fill="#eca092" opacity="0.82"/>
                <path d="M 65.8 55.8 C 65.0 62.4, 67.4 68.6, 72.8 73.2 C 70.0 68.4, 68.8 62.4, 69.8 55.2 Z"
                      fill="#f0aba0" opacity="0.58"/>

                <!-- PROMINENT ARCHED DARK-VIOLET UNDER-BANGS PARTING CAVITY (left edge tucked cleanly behind Lock 2 -> ZERO pale gap; crisp V-notch at 86.8,29.8!) -->
                <path d="M 70.0 46.5
                         C 72.5 34.5, 79.0 23.0, 88.8 19.8
                         C 91.2 19.0, 92.8 19.8, 93.2 21.8
                         C 92.2 26.2, 91.2 29.8, 90.2 32.5
                         C 88.8 31.2, 87.6 30.2, 86.8 29.8
                         C 87.4 30.8, 87.6 31.4, 87.4 31.8
                         C 85.4 31.0, 83.2 31.2, 80.8 33.0
                         C 77.4 35.8, 74.0 40.5, 70.0 46.5 Z"
                      fill="#4c3878"/>
                <!-- Deeper recessed crown-arch depth core inside the dark cavity -->
                <path d="M 75.5 36.5 C 79.5 27.5, 85.2 21.6, 91.6 20.6 C 91.0 25.0, 90.0 28.4, 88.8 30.8 C 86.2 29.4, 82.0 30.4, 75.5 36.5 Z"
                      fill="#3d2c64" opacity="0.72"/>

                <!-- Left sweeping layered multi-strand bangs (right edge traces cleanly ABOVE/LEFT of dark cavity so cavity stays 100% open!) -->
                <path d="M 95 14
                         C 81 10.5, 62 19.5, 48 36.5
                         C 39 47.5, 34 60.5, 35.5 74.5
                         C 37.5 66.0, 41.0 58.0, 46.5 51.5
                         C 44.0 60.5, 44.5 69.5, 48.0 75.5
                         C 48.2 64.5, 52.0 53.5, 59.0 44.0
                         C 56.5 54.0, 56.5 63.5, 60.5 71.5
                         C 61.5 61.5, 66.0 50.0, 72.5 39.0
                         C 78.5 28.5, 85.0 20.5, 95 14 Z"
                      fill="url(#vera-hair-${uid})"/>
                <!-- Strand 6: Inner temple lavender lock curling cleanly inward to left cheek edge (47.2, 89.6) -->
                <path d="M 48.5 44.0
                         C 40.2 52.5, 35.2 63.5, 36.5 73.8
                         C 37.8 81.5, 41.8 87.2, 47.5 89.6
                         C 43.2 84.5, 41.2 77.5, 42.2 69.2
                         C 43.2 60.2, 46.8 51.8, 52.5 45.0 Z"
                      fill="#c2a9ef"/>
                <!-- 3 Sculpted deep-violet layered shadow wedges carving the upper-left crown into distinct silky tiers (1:1 Grid!) -->
                <path d="M 94.5 14.5 C 83.5 10.5, 70.5 15.2, 59.5 25.5 C 55.2 29.5, 51.8 33.8, 49.5 38.2 C 55.8 32.5, 63.2 26.2, 71.8 21.2 C 79.8 16.5, 87.8 14.8, 95.0 17.5 Z"
                      fill="#624998" opacity="0.82"/>
                <path d="M 63.0 36.5 C 55.2 44.5, 48.8 54.0, 44.5 64.5 C 48.8 56.8, 54.5 48.5, 61.5 41.2 Z"
                      fill="#6d52a3" opacity="0.72"/>
                <path d="M 45.5 52.5 C 40.5 61.0, 38.8 70.5, 41.2 79.5 C 40.8 71.5, 42.5 63.0, 47.2 55.2 Z"
                      fill="#674d9c" opacity="0.68"/>
                <!-- CENTER BANGS: BALANCED MODERATE-FULL TOP -> CRISP POINTED HOOKED TIPS (right border meets dark cavity seamlessly with zero gap!) -->
                <!-- Lock 1: Left-mid curved bang (moderate ~6.5px upper body tapering cleanly to sharp curved tip 63.6, 74.4) -->
                <path d="M 72.5 28.0
                         C 61.5 37.5, 54.8 49.5, 55.2 60.5
                         C 55.5 67.2, 58.6 72.0, 63.6 74.4
                         C 60.8 69.8, 59.8 63.4, 61.2 55.8
                         C 62.8 47.2, 67.2 38.2, 75.5 29.5 Z"
                      fill="#ad8ddf"/>
                <!-- Lock 2: MAIN CENTER BANG — seamlessly overlaps left edge of dark cavity while leaving cavity arch open, curving to sharp pointed tip (72.2, 75.0)! -->
                <path d="M 88.5 16.5
                         C 73.5 24.0, 61.2 38.5, 59.8 53.5
                         C 59.0 62.8, 63.0 70.8, 72.2 75.0
                         C 68.0 69.2, 66.6 61.8, 68.5 52.8
                         C 71.0 41.2, 77.6 29.2, 87.2 20.6
                         C 89.0 19.0, 90.2 18.0, 91.2 17.5 Z"
                      fill="url(#vera-hair-mid-${uid})"/>
                <!-- Subtle soft shadow crease separating Lock 1 & Lock 2 cleanly without harsh gaps -->
                <path d="M 65.5 42.5 C 61.5 49.5, 59.8 57.0, 60.8 64.5 C 60.8 57.5, 62.8 50.2, 67.2 43.2 Z"
                      fill="#7d5fb0" opacity="0.52"/>
                <!-- Lock 3: RIGHT-EDGE COMPANION TIP — merges seamlessly into Lock 2 right below dark cavity, curving cleanly to sharp hooked tip (74.2, 71.0)! -->
                <path d="M 78.2 33.5
                         C 72.4 42.2, 68.4 51.0, 67.8 58.0
                         C 67.4 63.6, 69.4 68.4, 74.2 71.0
                         C 71.4 66.4, 70.6 60.8, 71.8 53.8
                         C 73.2 46.2, 76.2 39.0, 80.2 33.0 Z"
                      fill="#be9fea"/>
                <path d="M 84 18 C 70 25, 57 38, 49 54 C 57 41, 69 29, 85 21 Z" fill="#dcc4fb" opacity="0.68"/>

                <!-- SILKY RIGHT CROWN HAIR SWEEPING SMOOTHLY DOWN-RIGHT & TUCKING CLEANLY BEHIND THE EAR (1:1 2-unit grid!) -->
                <path d="M 92 14
                         C 113 9.5, 138 19.5, 154 40
                         C 164 54, 167 72, 162 96
                         C 158 104, 152 110, 145 113
                         C 148 100, 146 88, 139 83
                         C 133 80, 126 83, 120 88
                         C 116 80, 112 72, 105 64
                         C 98 56, 92 48, 90 36
                         C 89 28, 90 21, 92 14 Z"
                      fill="url(#vera-hair-mid-${uid})"/>
                <!-- Subtle silky forehead-edge separation crease sweeping down-right -->
                <path d="M 95.5 34.0 C 97.5 46.5, 102.5 57.0, 109.5 66.0 C 103.5 55.5, 99.0 45.0, 97.2 33.5 Z"
                      fill="#8364b8" opacity="0.72"/>
                <!-- Silky tapered curved hair-flow shadow wedges following the down-right tuck behind the ear (1:1 Grid!) -->
                <path d="M 98.5 19.5 C 107.0 24.5, 114.5 32.5, 119.5 42.0 C 113.5 34.0, 105.8 27.0, 97.8 21.5 Z"
                      fill="#624996" opacity="0.80"/>
                <path d="M 113.5 45.0 C 125.0 54.0, 138.0 66.5, 149.5 82.0 C 152.5 86.2, 154.0 90.2, 153.5 94.5 C 149.2 85.5, 141.0 75.5, 130.0 64.5 C 122.5 57.0, 117.0 50.5, 113.5 45.0 Z"
                      fill="#684e9c" opacity="0.76"/>
                <path d="M 131.0 46.0 C 142.5 56.0, 151.5 69.5, 157.0 86.0 C 154.5 72.0, 146.0 58.5, 133.5 47.5 Z"
                      fill="#6d52a2" opacity="0.65"/>
                <!-- Sculpted tuck-behind-ear shadow mass curving cleanly over top & back of ear into low bun -->
                <path d="M 116.5 64.0
                         C 125.5 72.5, 135.5 78.5, 144.5 84.5
                         C 149.5 88.5, 152.5 94.5, 152.0 103.5
                         C 148.5 93.5, 143.5 86.2, 136.8 83.2
                         C 130.5 80.5, 124.2 84.2, 119.8 89.2
                         C 118.5 81.5, 117.0 72.5, 116.5 64.0 Z"
                      fill="#5a438a" opacity="0.84"/>
                <!-- Deep snug ear-top crease shadow where hair tucks behind ear helix -->
                <path d="M 120.2 88.5 C 124.5 83.2, 131.5 81.2, 138.2 83.2 C 132.5 83.2, 126.2 85.2, 121.5 89.8 Z"
                      fill="#463270" opacity="0.88"/>
                <!-- Broad sunlit lilac sheen arching smoothly down-right across the silky hair dome -->
                <path d="M 105 15.5 C 123 19.5, 140 31.5, 152 49 C 140 35.5, 124 24.5, 105 19.5 Z" fill="#dec7fc" opacity="0.72"/>
                <path d="M 96 27 C 107 38, 118 52, 128 67 C 117 55, 106 42, 96 32 Z" fill="#d5bbf8" opacity="0.58"/>

                <!-- 4 DISTINCT CURVATURE-GRADED SIDEBURN STRANDS EMERGING FROM UPPER-LEFT OF EAR (1:1 2-unit grid!) -->
                <!-- Strand ① (Innermost, shortest, STRONGEST leftward hook -> sharp tip 97.0, 98.2!) -->
                <path d="M 108.2 65.5
                         C 108.2 76.5, 106.4 85.8, 102.6 92.2
                         C 100.8 95.2, 98.8 97.2, 96.8 98.4
                         C 101.2 96.4, 105.0 92.8, 107.8 87.2
                         C 110.6 81.6, 111.8 74.5, 112.0 67.2 Z"
                      fill="#b99ae5"/>

                <!-- Strand ② (Second from left, MEDIUM length, GRACEFUL sweeping leftward crescent -> sharp tip 91.0, 111.5!) -->
                <path d="M 111.5 69.5
                         C 111.8 83.0, 109.4 95.0, 103.5 103.5
                         C 99.8 108.2, 95.6 110.6, 90.8 111.6
                         C 97.2 110.5, 102.8 107.2, 107.4 101.2
                         C 112.4 94.4, 115.2 84.6, 115.8 73.2 Z"
                      fill="url(#vera-hair-mid-${uid})"/>
                <path d="M 111.8 75.0 C 111.6 86.2, 108.8 96.2, 102.8 104.2 C 107.8 97.4, 111.4 87.6, 113.2 76.2 Z"
                      fill="#d3bcf8" opacity="0.58"/>

                <!-- Strand ③ (Third from left, LONGEST, GENTLE sweeping arc crossing jaw & upper neck -> fine tip 92.5, 139.2!) -->
                <path d="M 114.6 75.5
                         C 115.2 91.5, 113.2 108.0, 108.5 121.0
                         C 104.8 129.8, 99.2 135.8, 92.5 139.4
                         C 100.2 135.6, 106.8 129.2, 111.6 119.5
                         C 116.2 107.2, 118.2 92.0, 118.0 77.5 Z"
                      fill="url(#vera-hair-${uid})"/>
                <!-- Subtle under-ear root shadow + sunlit left edge on longest Strand ③ -->
                <path d="M 114.6 75.5 L 118.0 77.5 C 117.8 83.2, 117.2 88.0, 115.8 91.5 C 115.4 86.5, 114.8 81.2, 114.6 75.5 Z"
                      fill="#6e53a3" opacity="0.58"/>
                <path d="M 115.2 86.0 C 115.2 99.5, 112.6 112.8, 107.6 123.5 C 111.8 113.8, 115.0 100.8, 116.4 87.2 Z"
                      fill="#d5bef8" opacity="0.55"/>

                <!-- Strand ④ (Rightmost, curves gently OUT over front of ear lobe then INWARD LEFT below ear -> fine tip 109.0, 136.8!) -->
                <path d="M 118.2 82.8
                         C 121.4 93.0, 123.5 104.5, 122.6 115.0
                         C 121.6 124.2, 116.8 132.2, 109.0 136.8
                         C 117.8 133.2, 123.4 125.4, 125.0 115.2
                         C 126.2 104.2, 124.2 92.5, 121.0 83.5 Z"
                      fill="#a484d6"/>
                <!-- Soft root shadow where Strand ④ emerges at upper-left corner of ear -->
                <path d="M 118.2 82.8 L 121.0 83.5 C 122.4 87.8, 123.4 91.8, 123.8 95.2 C 121.6 91.2, 119.6 86.8, 118.2 82.8 Z"
                      fill="#694e9e" opacity="0.65"/>

                <!-- Subtle crown whorl flow accent -->
                <path d="M 94 15 C 82 14, 68 21, 56 35 M 97 15 C 112 16, 128 26, 142 44"
                      fill="none" stroke="#5b448a" stroke-width="0.86" stroke-linecap="round" opacity="0.76"/>
              </g>
            </g>

            <!-- LAYER 5: DYNAMIC FX (SPARKLES ON DONE) -->
            <g class="vera-fx"></g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, headRot: 0, hairRot: 0, hairSkew: 0, bunRot: 0, fxX: 0, fxY: 0, browL: 0, browR: 0 };
    },
    bindRig(svg) {
      return {
        root: svg.querySelector('.vera-root'),
        hairBack: svg.querySelector('.vera-hair-back'),
        bun: svg.querySelector('.vera-bun'),
        head: svg.querySelector('.vera-head'),
        face: svg.querySelector('.vera-face'),
        bangs: svg.querySelector('.vera-bangs'),
        brows: svg.querySelector('.vera-brows'),
        browL: svg.querySelector('.vera-brow-l'),
        browR: svg.querySelector('.vera-brow-r'),
        eyesOpen: svg.querySelector('.vera-eyes-open'),
        eyesThink: svg.querySelector('.vera-eyes-think'),
        eyesBlink: svg.querySelector('.vera-eyes-blink'),
        eyesHappy: svg.querySelector('.vera-eyes-happy'),
        eyesOops: svg.querySelector('.vera-eyes-oops'),
        irisL: svg.querySelector('.vera-irisl'),
        irisR: svg.querySelector('.vera-irisr'),
        thinkIrisL: svg.querySelector('.vera-think-irisl'),
        thinkIrisR: svg.querySelector('.vera-think-irisr'),
        oopsIrisL: svg.querySelector('.vera-oops-irisl'),
        oopsIrisR: svg.querySelector('.vera-oops-irisr'),
        mNorm: svg.querySelector('.vera-m-norm'),
        mThink: svg.querySelector('.vera-m-think'),
        mCoding: svg.querySelector('.vera-m-coding'),
        mHappy: svg.querySelector('.vera-m-happy'),
        mOops: svg.querySelector('.vera-m-oops'),
        fx: svg.querySelector('.vera-fx'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));
      const breeze = Math.sin(t * 2.0) + Math.sin(t * 3.5) * 0.3;

      let tTx = mx * 1.0;
      let tTy = Math.sin(t * 1.9) * 1.0 + my * 0.6;
      let tHeadRot = mx * 1.8 + Math.sin(t * 1.45) * 0.75 + pokeWave * 4.2;
      let tHairRot = tHeadRot * 0.9 + breeze * 0.65;
      let tHairSkew = breeze * 0.45;
      let tBunRot = -tHeadRot * 0.8 + breeze * 2.6 + pokeWave * 9;
      let tFxX = mx * 0.95;
      let tFxY = my * 0.55;
      let tBrowL = 0, tBrowR = 0;

      // Awake 2-stop "左思右想" (weighing Option A up-right <-> Option B up-left) stepped gaze-and-tilt beat!
      const thCyc = (t % 2.8) / 2.8;
      // Smooth hold at +1 (up-right), crisp glide to -1 (up-left), smooth hold, crisp glide back
      const smooth01 = v => { const c = Math.max(0, Math.min(1, v)); return c * c * (3 - 2 * c); };
      const weighSide = thCyc < 0.40 ? 1
                      : thCyc < 0.52 ? (1 - 2 * smooth01((thCyc - 0.40) / 0.12))
                      : thCyc < 0.88 ? -1
                      : (-1 + 2 * smooth01((thCyc - 0.88) / 0.12));

      if (st === 'thinking') {
        // Wide-awake, alert & curious "左思右想" (bright open eyes darting up-right <-> up-left + curious brow + bouncy bun!)
        tHeadRot = 0.6 - weighSide * 4.6 + Math.sin(t * 2.2) * 0.7;
        tTy = -1.2 - Math.abs(weighSide) * 0.6 + Math.sin(t * 2.4) * 0.6;
        tFxX = weighSide * 1.4;
        tFxY = -1.3;
        // Lively breezy lavender & sky-blue hair sway following each curious tilt
        tHairRot = tHeadRot * 0.92 + Math.sin(t * 2.4 - 0.35) * 1.1;
        tHairSkew = -weighSide * 1.6 + Math.sin(t * 2.4) * 1.2;
        // Fluffy low lavender bun bounces playfully opposite the head-cock!
        tBunRot = weighSide * 9.8 + Math.sin(t * 2.6 - 0.5) * 3.8;
        // Inquisitive awake asymmetric brows (right brow arches curiously high, left subtly focuses!)
        tBrowL = weighSide > 0 ? 1.1 : -1.5;
        tBrowR = weighSide > 0 ? -3.0 : -0.8;
      } else if (st === 'coding') {
        const beat = Math.abs(Math.sin(t * 6.0));
        tTx = -1.4 + Math.sin(t * 3.0) * 1.5;
        tTy = 1.6 + beat * 3.2;
        tHeadRot = -3.8 + Math.sin(t * 6.0) * 2.2;
        tFxY = 1.0 + beat * 0.4;
        tBrowL = 1.5; tBrowR = 1.5;
        tHairRot = tHeadRot * 0.92;
        tBunRot = Math.sin(t * 6.0 - 0.5) * 7.5;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 4.7));
        tTy = -hop * 2.8;
        tHeadRot = 2.0 - hop * 3.0;
        tBrowL = -1.4; tBrowR = -1.4;
        tHairRot = tHeadRot * 0.92;
        tBunRot = Math.sin(t * 4.7) * 6.5;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 21) * 0.85;
        tTx = sh;
        tTy = 0.6 + Math.abs(Math.sin(t * 5.2)) * 0.7;
        tHeadRot = 2.6 + sh * 0.6;
        tBrowL = -1.6; tBrowR = -1.8;
        tHairRot = tHeadRot * 0.94;
        tHairSkew = sh * 0.9;
        tBunRot = -sh * 3.8 + Math.sin(t * 6.5) * 4.5;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 14 : 12));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.hairRot += (tHairRot - s.hairRot) * k;
      s.hairSkew += (tHairSkew - s.hairSkew) * k;
      s.bunRot += (tBunRot - s.bunRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;
      s.browL += (tBrowL - s.browL) * k; s.browR += (tBrowR - s.browR) * k;

      // Crisp normal blink only — NEVER sleepy/half-closed in thinking!
      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.0) > 3.87);
      const scanPh = (t * 0.92) % 1;
      // In thinking, wide-awake vivid blue irises dart crisply UP-RIGHT (+4.0, -2.5) <-> UP-LEFT (-1.8, -2.3)!
      const igx = st === 'coding' ? (scanPh < 0.8 ? -2.2 + (scanPh / 0.8) * 4.4 : 2.2 - ((scanPh - 0.8) / 0.2) * 4.4)
                : st === 'thinking' ? (1.1 + weighSide * 3.0)
                : (s.fxX * 0.85);
      const igy = st === 'coding' ? 1.1
                : st === 'thinking' ? (-2.35 - Math.abs(weighSide) * 0.25)
                : (s.fxY * 0.75);
      const ogx = Math.sin(t * 17) * 0.52;
      const ogy = Math.cos(t * 14) * 0.42;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)})`);
        r.hairBack.setAttribute('transform', `translate(104, 142) rotate(${s.hairRot.toFixed(2)}) skewX(${s.hairSkew.toFixed(2)}) translate(-104, -142)`);
        r.bun.setAttribute('transform', `translate(140, 128) rotate(${s.bunRot.toFixed(2)}) translate(-140, -128)`);
        r.head.setAttribute('transform', `translate(104, 142) rotate(${s.headRot.toFixed(2)}) translate(-104, -142)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        if (r.bangs) r.bangs.setAttribute('transform', `translate(${(s.fxX * 1.15).toFixed(2)}, ${(s.fxY * 0.85).toFixed(2)})`);
        // Worried 八字眉 tilt on oops, smooth vertical shift otherwise
        if (r.browL) r.browL.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browL.toFixed(2)}) translate(51, 64) rotate(-13) translate(-51, -64)`
          : `translate(0, ${s.browL.toFixed(2)})`);
        if (r.browR) r.browR.setAttribute('transform', st === 'oops'
          ? `translate(0, ${s.browR.toFixed(2)}) translate(87, 55) rotate(13) translate(-87, -55)`
          : `translate(0, ${s.browR.toFixed(2)})`);
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        if (r.eyesThink) r.eyesThink.setAttribute('opacity', '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.irisL.setAttribute('transform', `translate(${(igx * 0.65).toFixed(2)}, ${igy.toFixed(2)})`);
        r.irisR.setAttribute('transform', `translate(${igx.toFixed(2)}, ${igy.toFixed(2)})`);
        if (r.oopsIrisL) r.oopsIrisL.setAttribute('transform', `translate(${(ogx * 0.8).toFixed(2)}, ${ogy.toFixed(2)})`);
        if (r.oopsIrisR) r.oopsIrisR.setAttribute('transform', `translate(${ogx.toFixed(2)}, ${ogy.toFixed(2)})`);
        r.mNorm.setAttribute('opacity', st === 'idle' ? '1' : '0');
        r.mThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        r.mCoding.setAttribute('opacity', st === 'coding' ? '1' : '0');
        r.mHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.58 * Math.abs(Math.sin(t * 5.0));
          const sc2 = 0.62 + 0.58 * Math.abs(Math.cos(t * 5.0));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -14 L4.4 -4.4 L14 0 L4.4 4.4 L0 14 L-4.4 4.4 L-14 0 L-4.4 -4.4 Z" fill="#ffe86b" stroke="#c9183e" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#ffffff" stroke="#c9183e" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(36, 44) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(166, 152) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'pingo',
    no: '#06',
    clientAvatarIndex: 6,
    name: 'Pingo · 红帽企鹅',
    sub: '明亮天蓝渐变 · 半身大头特写 · 斜扣针织红帽 · 3/4 奶凶大眼 · 小头像清晰',
    refUri: '',
    copy: {
      idle:     '戴着红毛球帽稳稳摇摆待命中',
      thinking: '歪歪红帽，小翅膀背着琢磨方案…',
      coding:   '短翅膀飞快扑扇，埋头狂冲进度！',
      done:     '欢呼一跳，红毛球都弹起来啦！',
      oops:     '哎呀一滑！毛线帽差点蹦飞出去',
    },
    bubble: {
      idle:     '别看我小，干活可坚定啦！',
      thinking: '嗯…让我把这步逻辑捋一捋',
      coding:   '扑棱扑棱！全速推进，马上搞定',
      done:     '完美通关，耶！红帽给你点个赞 ✨',
      oops:     '冰面打滑啦，给我两秒扶正！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.08" y1="0.02" x2="0.92" y2="0.98">
            <stop offset="0%" stop-color="#56bdfc"/>
            <stop offset="56%" stop-color="#76c6fb"/>
            <stop offset="100%" stop-color="#9ad0fc"/>
          </linearGradient>
          <linearGradient id="char-${uid}" x1="0.16" y1="0.10" x2="0.86" y2="0.92">
            <stop offset="0%" stop-color="#3b3431"/>
            <stop offset="62%" stop-color="#302a28"/>
            <stop offset="100%" stop-color="#25201f"/>
          </linearGradient>
          <linearGradient id="belly-${uid}" x1="0.2" y1="0.06" x2="0.8" y2="0.96">
            <stop offset="0%" stop-color="#fffef9"/>
            <stop offset="76%" stop-color="#fcf4ec"/>
            <stop offset="100%" stop-color="#f6eae0"/>
          </linearGradient>
          <linearGradient id="hat-${uid}" x1="0.12" y1="0.04" x2="0.88" y2="0.96">
            <stop offset="0%" stop-color="#ff543d"/>
            <stop offset="58%" stop-color="#f83f2e"/>
            <stop offset="100%" stop-color="#e02a22"/>
          </linearGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- ROOT PIVOT AT (100, 120) — EXACT 1:1 MEASURED COORDINATES (dx=x-100, dy=y-120)! -->
          <g class="pingo-root" transform="translate(95, 152) scale(1.22)">
            <!-- BODY RIM SILHOUETTE OFFSETS FIRST (SO WINGS BLEND SEAMLESSLY WITH ZERO ARMPIT SEAM!) -->
            <path d="M -60 -22 C -54 -48, -30 -64, 4 -66 C 38 -64, 58 -44, 60 -16 C 64 16, 62 48, 42 60 C 28 65, -28 65, -42 60 C -62 48, -64 14, -60 -22 Z"
                  fill="#68e0ff" transform="translate(-2.6, 0.2)"/>
            <path d="M -60 -22 C -54 -48, -30 -64, 4 -66 C 38 -64, 58 -44, 60 -16 C 64 16, 62 48, 42 60 C 28 65, -28 65, -42 60 C -62 48, -64 14, -60 -22 Z"
                  fill="#fc6b60" transform="translate(2.6, 0.2)"/>

            <!-- SHORT SLEEK LINELESS FLIPPERS (seamless blend into charcoal body!) -->
            <g class="pingo-wing-l" transform="translate(-54, -8)">
              <path d="M 4 -8 C -12 -2, -26 14, -27 26 C -26 34, -16 34, -4 23 C 4 15, 10 4, 4 -8 Z" fill="#68e0ff" transform="translate(-2.4, 0.4)"/>
              <path d="M 8 -10 C -12 -2, -26 14, -27 26 C -26 34, -16 34, -4 23 C 6 14, 14 2, 8 -10 Z" fill="url(#char-${uid})"/>
            </g>
            <g class="pingo-wing-r" transform="translate(55, -8)">
              <path d="M -4 -8 C 12 -2, 26 14, 25 27 C 24 35, 14 35, 3 23 C -5 15, -10 4, -4 -8 Z" fill="#fc6b60" transform="translate(2.4, 0.4)"/>
              <path d="M -8 -10 C 12 -2, 26 14, 25 27 C 24 35, 14 35, 3 23 C -6 14, -14 2, -8 -10 Z" fill="url(#char-${uid})"/>
            </g>

            <!-- MAIN CHUBBY CHARCOAL PENGUIN BODY (EXACT REF BOUNDS: x=-63..+63, y=-66..+65 + LEFT HIP NOTCH!) -->
            <path d="M -59 -24
                     L -54 -25 L -60 -12 L -55 -13
                     C -62 8, -62 24, -63 31
                     L -58 26
                     C -56 50, -40 62, -16 64
                     C 2 65, 22 65, 38 61
                     C 56 54, 64 36, 62 4
                     C 62 -24, 54 -50, 26 -62
                     C -6 -70, -46 -56, -59 -24 Z"
                  fill="url(#char-${uid})"/>

            <!-- HUGE FLUFFY SPIKY CREAM BELLY (EXACT REF: x=52.6..154.1 => -47.4..+54.1, y=98..184.2 => -22..+64.2!) -->
            <path d="M -41 -20
                     C -24 -22, -4 -17, 14 -16
                     C 28 -16, 40 -22, 48 -18
                     L 52 -13 L 45 -11 L 52 -6 L 44 -6
                     C 52 2, 55 12, 54 18
                     L 48 15 L 54 24
                     C 54 46, 36 64, 4 64.5
                     C -28 64.5, -48 48, -48 24
                     L -42 15 L -48 18
                     C -48 6, -42 -4, -30 -8
                     L -42 -11 L -36 -14 L -44 -17 Z"
                  fill="url(#belly-${uid})"/>

            <!-- CHUNKY 3-TOED LINELESS BROWN FEET (FRONT LAYER: L x=57..88 => -43..-12, R x=112..151 => +12..+51, y=168..188.6 => +48..+68.6!) -->
            <g class="pingo-foot-l" transform="translate(-28, 65)">
              <path d="M -16 4 C -17 -6, -6 -12, 4 -11 C 14 -10, 18 -3, 16 4 C 13 10, 6 10, 2 7 C -1 10, -7 10, -9 6 C -13 9, -17 8, -16 4 Z"
                    fill="#68e0ff" transform="translate(-2.0, 0.2)"/>
              <path d="M -16 4 C -17 -6, -6 -12, 4 -11 C 14 -10, 18 -3, 16 4 C 13 10, 6 10, 2 7 C -1 10, -7 10, -9 6 C -13 9, -17 8, -16 4 Z"
                    fill="#553224"/>
              <ellipse cx="-8" cy="4.5" rx="3.8" ry="5.5" transform="rotate(16 -8 4.5)" fill="#8d5b3e"/>
              <ellipse cx="1"  cy="5.5" rx="4.0" ry="5.8" fill="#8d5b3e"/>
            </g>
            <g class="pingo-foot-r" transform="translate(28, 65)">
              <path d="M 16 4 C 17 -6, 6 -12, -4 -11 C -14 -10, -18 -3, -16 4 C -13 10, -6 10, -2 7 C 1 10, 7 10, 9 6 C 13 9, 17 8, 16 4 Z"
                    fill="#fc6b60" transform="translate(2.0, 0.2)"/>
              <path d="M 16 4 C 17 -6, 6 -12, -4 -11 C -14 -10, -18 -3, -16 4 C -13 10, -6 10, -2 7 C 1 10, 7 10, 9 6 C 13 9, 17 8, 16 4 Z"
                    fill="#553224"/>
              <ellipse cx="8"  cy="4.5" rx="3.8" ry="5.5" transform="rotate(-16 8 4.5)" fill="#8d5b3e"/>
              <ellipse cx="-1" cy="5.5" rx="4.0" ry="5.8" fill="#8d5b3e"/>
            </g>

            <!-- FACE GROUP (EXACT 3/4 RIGHT-SHIFTED EYES & BEAK: L EYE -20,-33; BEAK +11.5,-29; R EYE +36.3,-35!) -->
            <g class="pingo-face" transform="translate(0, 0)">
              <g class="p-eye-normal">
                <!-- LEFT EYE: x=65.6..94.4 (-34.4..-5.6, cx=-20), y=72.5..101.6 (-47.5..-18.4, cy=-33) -->
                <ellipse cx="-20.0" cy="-33.0" rx="14.6" ry="15.0" fill="#fffdf9"/>
                <ellipse cx="-14.5" cy="-36.0" rx="8.0" ry="8.6" fill="#231c1a"/>
                <circle cx="-11.4" cy="-38.6" r="2.6" fill="#ffffff"/>
                <!-- Steep fierce-cute charcoal brow cut slanting from (-36,-50) down to (-4,-36) -->
                <path d="M -38 -52 L -2 -36 L -5 -55 Z" fill="#302a28"/>
                <path d="M -31 -49 L -5 -37" stroke="#181312" stroke-width="2.4" stroke-linecap="round"/>

                <!-- RIGHT EYE: x=125.2..147.4 (+25.2..+47.4, cx=+36.3), y=67.8..101.6 (-52.2..-18.4) -->
                <ellipse cx="36.2" cy="-33.5" rx="11.6" ry="15.2" fill="#fffdf9"/>
                <ellipse cx="32.4" cy="-36.0" rx="6.8" ry="8.2" fill="#231c1a"/>
                <circle cx="33.8" cy="-38.6" r="2.2" fill="#ffffff"/>
                <!-- Steep fierce-cute charcoal brow cut on right -->
                <path d="M 52 -52 L 22 -36 L 26 -56 Z" fill="#302a28"/>
                <!-- Iconic bright white diagonal triangular brow glint ABOVE right eye (ref y=67.8 => -52.2!) -->
                <path d="M 28 -40 L 39 -52 L 43 -48 L 28 -39 Z" fill="#fffdf9"/>
                <path d="M 24 -36 L 46 -48" stroke="#181312" stroke-width="2.4" stroke-linecap="round"/>
              </g>
              <g class="p-eye-think" opacity="0">
                <!-- Cute curious round skyward-gazing eyes (NO angry brow cuts!) -->
                <ellipse cx="-20.0" cy="-32.5" rx="14.2" ry="14.6" fill="#fffdf9"/>
                <ellipse cx="36.2" cy="-33.0" rx="11.4" ry="14.8" fill="#fffdf9"/>
                <g class="p-think-pupils">
                  <ellipse cx="-16.8" cy="-39.0" rx="7.2" ry="7.6" fill="#231c1a"/>
                  <circle cx="-13.8" cy="-41.6" r="2.5" fill="#ffffff"/>
                  <ellipse cx="34.2" cy="-39.2" rx="6.2" ry="7.2" fill="#231c1a"/>
                  <circle cx="35.8" cy="-41.8" r="2.1" fill="#ffffff"/>
                </g>
                <!-- Soft curious tiny white arched brow highlights -->
                <path d="M -29 -50 Q -20 -53.5, -11 -49.5" fill="none" stroke="#fffdf9" stroke-width="2.2" stroke-linecap="round" opacity="0.85"/>
                <path d="M 27 -50 Q 36 -53.5, 44 -49.5" fill="none" stroke="#fffdf9" stroke-width="2.2" stroke-linecap="round" opacity="0.85"/>
              </g>
              <g class="p-eye-blink" opacity="0">
                <path d="M -31 -32 Q -20 -25, -9 -32" fill="none" stroke="#fffdf9" stroke-width="3.4" stroke-linecap="round"/>
                <path d="M 26 -32 Q 36 -25, 46 -32" fill="none" stroke="#fffdf9" stroke-width="3.4" stroke-linecap="round"/>
              </g>
              <g class="p-eye-happy" opacity="0">
                <path d="M -31 -30 Q -20 -42, -9 -30" fill="none" stroke="#fffdf9" stroke-width="3.8" stroke-linecap="round"/>
                <path d="M 26 -30 Q 36 -42, 46 -30" fill="none" stroke="#fffdf9" stroke-width="3.8" stroke-linecap="round"/>
              </g>
              <g class="p-eye-oops" opacity="0">
                <!-- Penguin dizzy spiral eyes (NO generic bug-eyes!) -->
                <ellipse cx="-20.0" cy="-32.5" rx="14.2" ry="14.2" fill="#fffdf9"/>
                <g class="p-spiral-l" transform="translate(-20, -32.5)">
                  <path d="M 0 0 C 0 -3.2, 3.8 -3.6, 4.4 -0.4 C 5.2 4.2, -1.6 6.8, -5.8 3.6 C -10.2 0.2, -8.8 -8.2, -1.2 -9.8 C 5.8 -11.2, 11.2 -4.8, 10.0 2.6" fill="none" stroke="#1e1817" stroke-width="2.9" stroke-linecap="round"/>
                </g>
                <ellipse cx="36.2" cy="-32.8" rx="11.4" ry="14.2" fill="#fffdf9"/>
                <g class="p-spiral-r" transform="translate(36.2, -32.8)">
                  <path d="M 0 0 C 0 -2.8, -3.2 -3.2, -3.6 -0.2 C -4.2 3.8, 1.4 6.2, 4.8 3.2 C 8.4 0, 7.2 -7.4, 1.0 -9.0 C -4.8 -10.2, -9.0 -4.2, -8.0 2.4" fill="none" stroke="#1e1817" stroke-width="2.6" stroke-linecap="round"/>
                </g>
              </g>

              <!-- 2-TONE DIAMOND BEAK (EXACT REF: x=101.2..121.8 => +1.2..+21.8, y=84.9..97.1 => -35.1..-22.9!) -->
              <g class="pingo-beak" transform="translate(11.5, -29.0)">
                <path class="pingo-beak-top" d="M -10.8 0 C -5 -6.8, 5 -6.8, 10.8 0 C 5 1.8, -5 1.8, -10.8 0 Z" fill="#ffc036"/>
                <ellipse class="pingo-beak-open" opacity="0" cx="0" cy="1.8" rx="7.2" ry="5.6" fill="#7a1d26"/>
                <path class="pingo-beak-bot" d="M -10.8 0 C -5 1.8, 5 1.8, 10.8 0 C 5 6.8, -5 6.8, -10.8 0 Z" fill="#f3741b"/>
              </g>
            </g>

            <!-- EXACT 1:1 ASYMMETRIC TILTED RIBBED RED BEANIE + BIG 9-SPIKE POM-POM! -->
            <!-- Hat pivot at (0, -64) => canvas (100, 56) -->
            <g class="pingo-hat" transform="translate(0, -64)">
              <!-- BIG FLUFFY 9-SPIKE POM-POM (ref x=55.9..101.2 => -44..+1, y=6.2..42 => -50..-14 relative to hat!) -->
              <g class="pingo-pom" transform="translate(-22, -30)">
                <!-- Blue left rim on spiky pom-pom -->
                <path d="M -4 -20 L 2 -14 L 8 -20 L 12 -12 L 19 -14 L 18 -4 L 24 0 L 16 6 L 10 14 L -6 14 L -18 18 L -17 10 L -24 10 L -19 2 L -25 -2 L -18 -8 L -22 -14 L -14 -15 L -15 -21 Z"
                      fill="#7ae4ff" transform="translate(-2.4, -0.6)"/>
                <!-- Main fluffy spiky coral-red pom-pom -->
                <path d="M -4 -20 L 2 -14 L 8 -20 L 12 -12 L 19 -14 L 18 -4 L 24 0 L 16 6 L 10 14 L -6 14 L -18 18 L -17 10 L -24 10 L -19 2 L -25 -2 L -18 -8 L -22 -14 L -14 -15 L -15 -21 Z"
                      fill="#ff4230"/>
                <!-- Darker red jagged base shadow where pom-pom attaches to crown -->
                <path d="M -12 8 L -6 2 L 0 7 L 6 1 L 12 6 L 14 14 L -12 14 Z" fill="#d4261f" opacity="0.72"/>
              </g>

              <!-- Clean open outer rim strokes on beanie (NEVER covers face!) -->
              <path d="M -62 37 C -63 14, -46 -14, -18 -25 C -8 -29, 2 -29, 10 -28"
                    fill="none" stroke="#7ae4ff" stroke-width="3.6" stroke-linecap="round"/>
              <path d="M 10 -28 C 36 -24, 56 -4, 58 24 C 58 29, 56 32, 53 30"
                    fill="none" stroke="#fc6b60" stroke-width="3.0" stroke-linecap="round"/>

              <!-- Beanie upper dome (x=-50..+50, peaking at y=-29 => canvas y=27!) -->
              <path d="M -52 10 C -46 -18, -18 -30, 8 -28 C 34 -26, 52 -8, 54 14 C 30 -2, -26 -2, -52 10 Z"
                    fill="url(#hat-${uid})"/>
              <!-- Crisp curved dome knit seams radiating from pom-pom -->
              <path d="M -26 -14 C -28 -4, -28 2, -30 8 M -8 -26 C -6 -16, -6 -10, -7 -4 M 12 -26 C 14 -16, 15 -10, 15 -4 M 32 -16 C 35 -6, 36 0, 36 6"
                    fill="none" stroke="#c8221d" stroke-width="2.6" stroke-linecap="round" opacity="0.62"/>

              <!-- THICK ASYMMETRIC ROLLED KNIT CUFF: dips low left (-62,+41 => canvas 38,97!), arcs over brow (+6,+2 => canvas 106,58!), ends right (+57,+29 => canvas 157,85!) -->
              <path d="M -62 34
                       C -61 10, -32 -10, 6 -11
                       C 38 -12, 58 4, 58 24
                       C 58 31, 55 33, 52 27
                       C 42 10, 22 2, 4 2
                       C -24 2, -46 18, -55 38
                       C -58 45, -63 42, -62 34 Z"
                    fill="url(#hat-${uid})"/>
              <!-- Upper cuff crease line -->
              <path d="M -56 20 C -44 -2, -16 -12, 12 -11 C 36 -10, 52 2, 56 16"
                    fill="none" stroke="#c8221d" stroke-width="2.4" stroke-linecap="round" opacity="0.62"/>
              <!-- 7 crisp vertical knit ribs curving around the thick rolled cuff -->
              <path d="M -51 16 L -48 28 M -38 5 L -35 18 M -21 -4 L -18 8 M -2 -9 L 0 3 M 16 -9 L 17 3 M 33 -4 L 33 8 M 46 4 L 46 17"
                    fill="none" stroke="#c8221d" stroke-width="2.5" stroke-linecap="round" opacity="0.62"/>
              <!-- Soft top-edge highlight on rolled cuff -->
              <path d="M -46 8 C -26 -6, 14 -10, 44 2" fill="none" stroke="#ff8672" stroke-width="2.2" stroke-linecap="round" opacity="0.55"/>
            </g>

            <!-- DONE SPARKLES -->
            <g class="pingo-spark" opacity="0" transform="translate(58, -74)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff9d6" stroke="#f4493c" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, wingL: 0, wingR: 0, hatY: 0, hatRot: 0, pomRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.pingo-root'),
        wingL: host.querySelector('.pingo-wing-l'),
        wingR: host.querySelector('.pingo-wing-r'),
        hat: host.querySelector('.pingo-hat'),
        pom: host.querySelector('.pingo-pom'),
        face: host.querySelector('.pingo-face'),
        beak: host.querySelector('.pingo-beak'),
        eyeNorm: host.querySelector('.p-eye-normal'),
        eyeThink: host.querySelector('.p-eye-think'),
        thinkPupils: host.querySelector('.p-think-pupils'),
        eyeBlink: host.querySelector('.p-eye-blink'),
        eyeHappy: host.querySelector('.p-eye-happy'),
        eyeOops: host.querySelector('.p-eye-oops'),
        spiralL: host.querySelector('.p-spiral-l'),
        spiralR: host.querySelector('.p-spiral-r'),
        beakTop: host.querySelector('.pingo-beak-top'),
        beakOpen: host.querySelector('.pingo-beak-open'),
        beakBot: host.querySelector('.pingo-beak-bot'),
        spark: host.querySelector('.pingo-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.4;
      let tTy = Math.sin(t * 2.8) * 2.0;
      let tRot = inst.mouseX * 2.2 + Math.sin(t * 2.2) * 2.0;
      let tSx = 1 + Math.sin(t * 2.8 - 0.5) * 0.016 + pw * 0.11;
      let tSy = 1 - Math.sin(t * 2.8 - 0.5) * 0.016 - pw * 0.11;
      let tWingL = Math.sin(t * 3.6) * 7;
      let tWingR = -Math.sin(t * 3.6) * 7;
      let tHatY = Math.abs(pw) * 1.8;
      let tHatRot = inst.mouseX * 2.2 + Math.sin(t * 2.2 - 0.4) * 2.0 + pw * 3.5;
      let tPomRot = Math.sin(t * 4.4) * 5.5 + pw * 20;
      let faceX = inst.mouseX * 3.6;
      let faceY = inst.mouseY * 2.0;

      if (st === 'thinking') {
        // Upright penguin gazing skyward while red beanie pom-pom bounces rhythmically (hat stays snugly seated!)
        tRot = Math.sin(t * 1.3) * 1.0;
        const bobble = Math.abs(Math.sin(t * 2.8));
        tHatY = -bobble * 1.4;
        tHatRot = Math.sin(t * 2.8) * 1.8;
        tPomRot = Math.sin(t * 2.8 - 0.5) * 18;
        tSx = 1 + Math.sin(t * 2.8) * 0.024;
        tSy = 1 - Math.sin(t * 2.8) * 0.022;
        tWingL = 12 + Math.sin(t * 2.8) * 5;
        tWingR = -10;
        faceX = Math.sin(t * 1.5) * 2.2; faceY = -2.2;
      } else if (st === 'coding') {
        tRot = Math.sin(t * 9) * 4.6;
        tTy = -Math.abs(Math.sin(t * 9)) * 4.0;
        tWingL = -20 + Math.sin(t * 18) * 16;
        tWingR = 20 - Math.sin(t * 18) * 16;
        tPomRot = Math.sin(t * 14) * 13;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.6));
        tTy = -hop * 9.5;
        tWingL = 34 + hop * 15;
        tWingR = -34 - hop * 15;
        tHatY = -hop * 1.5;
        tPomRot = Math.sin(t * 12) * 13;
      } else if (st === 'oops') {
        // Penguin hunches snugly inside its red beanie (ZERO hat detachment!), shivering & flapping flippers!
        tTx = Math.sin(t * 26) * 2.6;
        tTy = 3.2;
        tRot = Math.sin(t * 14) * 4.2;
        tSx = 1.045;
        tSy = 0.945;
        tHatY = 2.6 + Math.sin(t * 18) * 0.7;
        tHatRot = Math.sin(t * 14) * 2.2;
        tPomRot = Math.sin(t * 22) * 24;
        tWingL = 22 + Math.sin(t * 24) * 18;
        tWingR = -22 - Math.sin(t * 24) * 18;
      }

      const k = Math.min(1, dt * 11);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.wingL += (tWingL - s.wingL) * k; s.wingR += (tWingR - s.wingR) * k;
      s.hatY += (tHatY - s.hatY) * k; s.hatRot += (tHatRot - s.hatRot) * k;
      s.pomRot += (tPomRot - s.pomRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.1) > 3.95;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(95 + s.tx).toFixed(2)}, ${(152 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.22).toFixed(3)}, ${(s.sy * 1.22).toFixed(3)})`);
        r.wingL.setAttribute('transform', `translate(-54, -8) rotate(${s.wingL.toFixed(2)})`);
        r.wingR.setAttribute('transform', `translate(55, -8) rotate(${s.wingR.toFixed(2)})`);
        r.hat.setAttribute('transform', `translate(0, ${(-64 + s.hatY).toFixed(2)}) rotate(${s.hatRot.toFixed(2)})`);
        r.pom.setAttribute('transform', `translate(-22, -30) rotate(${s.pomRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && !blink) ? '1' : '0');
        r.eyeThink.setAttribute('opacity', (st === 'thinking' && !blink) ? '1' : '0');
        const pGx = st === 'thinking' ? Math.sin(t * 1.8) * 3.0 : 0;
        const pGy = st === 'thinking' ? Math.cos(t * 1.8) * 1.2 : 0;
        r.thinkPupils.setAttribute('transform', `translate(${pGx.toFixed(2)}, ${pGy.toFixed(2)})`);
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'oops') {
          const spin = (t * 280) % 360;
          if (r.spiralL) r.spiralL.setAttribute('transform', `translate(-20, -32.5) rotate(${spin.toFixed(1)})`);
          if (r.spiralR) r.spiralR.setAttribute('transform', `translate(36.2, -32.8) rotate(${(-spin).toFixed(1)})`);
          const squawk = 1.6 + Math.abs(Math.sin(t * 14)) * 2.2;
          if (r.beakTop) r.beakTop.setAttribute('transform', `translate(0, ${(-squawk * 0.65).toFixed(1)})`);
          if (r.beakBot) r.beakBot.setAttribute('transform', `translate(0, ${(squawk * 1.1).toFixed(1)})`);
          if (r.beakOpen) r.beakOpen.setAttribute('opacity', '1');
        } else {
          if (r.beakTop) r.beakTop.setAttribute('transform', '');
          if (r.beakBot) r.beakBot.setAttribute('transform', '');
          if (r.beakOpen) r.beakOpen.setAttribute('opacity', '0');
        }
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#e8453a" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#ffffff" stroke="#2f5aa8" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 48) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'miles',
    no: '#07',
    clientAvatarIndex: 7,
    name: 'Miles',
    sub: '暖杏渐变底 · 1:1 酷智半眯眼水豚 · 灵动圆耳 · 三点高光小橘子',
    refUri: '',
    copy: {
      idle:     '稳稳顶着小橘子半眯着眼，情绪稳定随时待命',
      thinking: '头顶小橘子一弹一接，圆耳轻抖思路正在飞转…',
      coding:   '头肩沉稳不动声色，高效稳步把任务推到底！',
      done:     '单耳轻弹一下头顶橘子微晃，淡淡认可收工 ✨',
      oops:     '头顶小橘子微微一歪，依旧稳如泰山马上修好',
    },
    bubble: {
      idle:     '我是 Miles。别慌，天大的需求都能稳稳接住。',
      thinking: '嗯…听懂了，圆耳一动思路已经理顺。',
      coding:   '稳步推进中，头顶橘子纹丝不动。',
      done:     '搞定，很稳 ✨',
      oops:     '小波动，橘子差点晃了一下，这就给你扶正。',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="mil-bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#fde1c3"/>
            <stop offset="52%" stop-color="#fed5ae"/>
            <stop offset="100%" stop-color="#fdb882"/>
          </linearGradient>
          <linearGradient id="mil-fur-${uid}" x1="0.22" y1="0.12" x2="0.72" y2="0.96">
            <stop offset="0%" stop-color="#cc845c"/>
            <stop offset="55%" stop-color="#c37b56"/>
            <stop offset="100%" stop-color="#b46f4e"/>
          </linearGradient>
          <linearGradient id="mil-orange-${uid}" x1="0.28" y1="0.06" x2="0.68" y2="0.96">
            <stop offset="0%" stop-color="#ff9024"/>
            <stop offset="58%" stop-color="#fd7413"/>
            <stop offset="100%" stop-color="#e05209"/>
          </linearGradient>
          <clipPath id="mil-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="mil-left-${uid}"><rect x="-20" y="-20" width="128" height="245"/></clipPath>
          <clipPath id="mil-right-${uid}"><rect x="104" y="-20" width="120" height="245"/></clipPath>
          <clipPath id="mil-body-clip-${uid}">
            <path d="M -6 218
                     L -2 190
                     C 3 175, 8 164, 15 151
                     L 10 150
                     C 14 140, 20 130, 26 121
                     L 22 121
                     C 26 111, 31 100, 38 90
                     L 33 90
                     C 38 82, 43 76, 48 72
                     L 44 71
                     C 51 64, 59 58, 69 53
                     C 80 48, 96 47, 114 48
                     C 132 50, 148 59, 163 72
                     C 172 80, 175 94, 173 111
                     C 171 126, 165 137, 155 144
                     C 164 150, 172 158, 178 166
                     L 173 165
                     C 181 176, 187 188, 193 203
                     L 198 218 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#mil-clip-${uid})">
          <rect width="200" height="200" fill="url(#mil-bg-${uid})"/>

          <g class="mil-root" transform="translate(0, 0)">
            <!-- LAYER 1: RIGHT EAR (peeks snugly behind right side of crown/orange, anchored at (134, 57)) -->
            <g class="mil-ear-r">
              <path d="M 122 52 C 127 41, 142 38, 146 47 C 148 53, 145 61, 140 64 Z"
                    transform="translate(4.6, -0.9)" fill="#fd614f"/>
              <path d="M 122 52 C 127 41, 142 38, 146 47 C 148 53, 145 61, 140 64 Z"
                    fill="#8c543e" stroke="#4e281b" stroke-width="2.6" stroke-linejoin="round"/>
              <path d="M 128 53 C 132 46, 140 44, 142 50 C 143 54, 141 59, 137 60 Z" fill="#63382a"/>
            </g>

            <!-- LAYER 2: LEFT EAR (signature crisp flick ear, anchored at (66, 59)) -->
            <g class="mil-ear-l">
              <path d="M 55 68 C 46 60, 47 40, 61 38 C 70 37, 77 44, 81 51 C 73 56, 64 62, 55 68 Z"
                    transform="translate(-4.8, -1.4)" fill="#1cc4fe"/>
              <path d="M 55 68 C 46 60, 47 40, 61 38 C 70 37, 77 44, 81 51 C 73 56, 64 62, 55 68 Z"
                    transform="translate(2.0, -1.2)" fill="#fd614f"/>
              <path d="M 55 68 C 46 60, 47 40, 61 38 C 70 37, 77 44, 81 51 C 73 56, 64 62, 55 68 Z"
                    fill="#955b45" stroke="#4a261b" stroke-width="2.7" stroke-linejoin="round"/>
              <path d="M 58 65 C 52 57, 53 45, 61 44 C 67 44, 71 50, 72 56 C 67 59, 62 62, 58 65 Z" fill="#6b3d2f"/>
              <path d="M 53 56 C 51 47, 57 41, 65 42" fill="none" stroke="#b07259" stroke-width="2.0" stroke-linecap="round" opacity="0.65"/>
            </g>

            <!-- LAYER 3: UNIFIED 1:1 CAPYBARA SILHOUETTE WITH RAZOR-CLEAN CYAN LEFT & CORAL RIGHT RIMS -->
            <g clip-path="url(#mil-left-${uid})">
              <path d="M -6 218 L -2 190 C 3 175, 8 164, 15 151 L 10 150 C 14 140, 20 130, 26 121 L 22 121 C 26 111, 31 100, 38 90 L 33 90 C 38 82, 43 76, 48 72 L 44 71 C 51 64, 59 58, 69 53 C 80 48, 96 47, 114 48 L 114 218 Z"
                    transform="translate(-5.2, -1.3)" fill="#1cc4fe"/>
            </g>
            <g clip-path="url(#mil-right-${uid})">
              <path d="M 104 48 C 128 49, 148 59, 163 72 C 172 80, 175 94, 173 111 C 171 126, 165 137, 155 144 C 164 150, 172 158, 178 166 L 173 165 C 181 176, 187 188, 193 203 L 198 218 L 104 218 Z"
                    transform="translate(5.0, -0.8)" fill="#fd614f"/>
            </g>

            <!-- Main seamless caramel-cocoa body fill -->
            <path d="M -6 218
                     L -2 190
                     C 3 175, 8 164, 15 151
                     L 10 150
                     C 14 140, 20 130, 26 121
                     L 22 121
                     C 26 111, 31 100, 38 90
                     L 33 90
                     C 38 82, 43 76, 48 72
                     L 44 71
                     C 51 64, 59 58, 69 53
                     C 80 48, 96 47, 114 48
                     C 132 50, 148 59, 163 72
                     C 172 80, 175 94, 173 111
                     C 171 126, 165 137, 155 144
                     C 164 150, 172 158, 178 166
                     L 173 165
                     C 181 176, 187 188, 193 203
                     L 198 218 Z"
                  fill="url(#mil-fur-${uid})"/>

            <!-- INTERIOR FACE & CEL-SHADOW FEATURES (clipped seamlessly to body silhouette, shifts cleanly in 2.5D!) -->
            <g clip-path="url(#mil-body-clip-${uid})">
              <g class="mil-face">
                <!-- Crisp warm sunlit forehead highlight strip (1:1 ref match!) -->
                <path d="M 116 50 C 136 53, 154 62, 166 76 C 154 66, 136 58, 116 54.5 Z" fill="#ea9f72" opacity="0.82"/>

                <!-- Iconic bold under-chin cel shadow crescent (#9b5c42) -->
                <path d="M 88 140 C 102 156, 126 164, 146 157 C 153 154, 158 149, 160 144 C 148 149, 128 150, 108 146 C 98 144, 92 142, 88 140 Z"
                      fill="#9b5c42"/>

                <!-- Large smooth vertical-oval snout patch (#9c614c, lineless!) -->
                <path d="M 148 70 C 166 71, 176 88, 174 112 C 172 132, 159 144, 141 143 C 122 142, 114 126, 115 106 C 116 85, 130 69, 148 70 Z"
                      fill="#9d614c"/>
                <!-- Subtle lighter highlight on top-left of snout -->
                <ellipse cx="144" cy="80" rx="14" ry="5.5" fill="#aa6c55" opacity="0.52"/>

                <!-- Two exact asymmetric nostrils -->
                <ellipse cx="137.5" cy="89" rx="6.4" ry="3.5" transform="rotate(14 137.5 89)" fill="#361912"/>
                <ellipse cx="164.5" cy="88.5" rx="4.7" ry="3.2" transform="rotate(-24 164.5 88.5)" fill="#361912"/>

                <!-- Slender vertical philtrum & iconic inverted-Y capybara mouth -->
                <path d="M 154.6 102 C 154.2 112, 153.2 121, 151.6 127.5" fill="none" stroke="#361912" stroke-width="1.75" stroke-linecap="round"/>
                <path d="M 139.5 133.2 C 145.5 132.4, 150.2 129.8, 151.8 125.5 C 153.4 129.8, 156.2 132.0, 159.5 133.2"
                      fill="none" stroke="#361912" stroke-width="2.9" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- Crisp triangular dark notch right at the inverted-Y split (1:1 ink detail!) -->
                <path d="M 151.8 123.5 L 155.2 130.5 L 147.8 130.5 Z" fill="#361912"/>


                <!-- ICONIC 1:1 COOL HALF-LIDDED SINGLE EYE (x=73..102, y=70..77) -->
                <g class="mil-eyes-chill">
                  <!-- Sleek dark half-lidded eye wedge -->
                  <path d="M 75.5 71.5 L 99.5 73.2 C 95.5 76.2, 86.5 78.2, 79.5 76.8 C 76.8 76.0, 75.5 74.0, 75.5 71.5 Z" fill="#29140e"/>
                  <!-- Sharp crisp flat-arched upper eyelid bar -->
                  <path d="M 73.5 71.4 C 82 70.4, 94 70.6, 102.5 74.2" fill="none" stroke="#29140e" stroke-width="3.4" stroke-linecap="round"/>
                  <!-- Iconic crisp white horizontal catchlight inside left-center of slit -->
                  <ellipse class="mil-glint" cx="85.2" cy="73.2" rx="3.1" ry="1.35" fill="#fffaf2"/>
                </g>

                <!-- BLINK -->
                <g class="mil-eyes-blink" opacity="0">
                  <path d="M 74 73.8 Q 88 76.8, 102 74.0" fill="none" stroke="#29140e" stroke-width="3.4" stroke-linecap="round"/>
                </g>

                <!-- DONE: COOL UNDERSTATED APPRECIATIVE HALF-SMILE EYE -->
                <g class="mil-eyes-done" opacity="0">
                  <path d="M 74.5 74.5 Q 88 67.8, 101.5 74.2" fill="none" stroke="#29140e" stroke-width="3.6" stroke-linecap="round"/>
                  <ellipse cx="88" cy="83.5" rx="7.5" ry="3.8" fill="#fd614f" opacity="0.34"/>
                </g>

                <!-- OOPS: CHILL DEADPAN SQUINT + LINELESS SKY-BLUE SWEAT DROP -->
                <g class="mil-eyes-oops" opacity="0">
                  <path d="M 74 73.4 L 101.5 73.4" fill="none" stroke="#29140e" stroke-width="4.0" stroke-linecap="round"/>
                  <path d="M 65 65 C 65 65, 70.5 73.5, 70.5 77.2 C 70.5 80.4, 68.0 82.8, 65 82.8 C 62.0 82.8, 59.5 80.4, 59.5 77.2 C 59.5 73.5, 65 65, 65 65 Z" fill="#1cc4fe"/>
                  <ellipse cx="63.4" cy="76.0" rx="1.5" ry="2.8" fill="#ffffff" opacity="0.9"/>
                </g>
              </g>
            </g>

            <!-- CRISP 1:1 TAPERED DARK SILHOUETTE: left side + crown + upper forehead (NO dark stroke on right snout cheek!) -->
            <path d="M -2 190
                     C 3 175, 8 164, 15 151
                     L 10 150
                     C 14 140, 20 130, 26 121
                     L 22 121
                     C 26 111, 31 100, 38 90
                     L 33 90
                     C 38 82, 43 76, 48 72
                     L 44 71
                     C 51 64, 59 58, 69 53
                     C 80 48, 96 47, 114 48
                     C 131 50, 146 58, 160 70"
                  fill="none" stroke="#4a261b" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>
            <!-- Subtle tapered forehead ink tip fading into sunlit right snout -->
            <path d="M 157 67.5 C 161 71, 165 75.5, 167.5 80 C 164.5 76.2, 160.5 72.2, 156 69.2 Z" fill="#4a261b"/>
            <!-- Tapered lower-jaw contour emerging smoothly from lower-right snout into bold chin curve -->
            <path d="M 167.5 127.5 C 164 136.5, 156.5 144.5, 144 147.8 C 138 149.2, 132 149.2, 126.5 148.2 C 135 147.8, 144 146.2, 151.5 142.8 C 159.5 139.0, 164.5 133.5, 167.5 127.5 Z"
                  fill="#4a261b"/>
            <!-- Right chest silhouette stroke below chin tuck -->
            <path d="M 155 144
                     C 164 150, 172 158, 178 166
                     L 173 165
                     C 181 176, 187 188, 193 203"
                  fill="none" stroke="#4a261b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
            <!-- Subtle dark fur-shadow ticks inside the 4 left jagged tufts (exact 2D painting detail!) -->
            <path d="M 48 72 L 56 67 M 38 90 L 44 86 M 26 121 L 31 118 M 15 151 L 20 148"
                  stroke="#4a261b" stroke-width="1.9" stroke-linecap="round" opacity="0.72"/>

            <!-- LAYER 4: ICONIC 1:1 PLUMP MANDARIN ORANGE WITH 3 SPECULAR DROPS & CURVED STEM -->
            <!-- Contact shadow stays on crown and shrinks/fades dynamically when orange hops up! -->
            <ellipse class="mil-org-shadow" cx="107" cy="50.5" rx="19" ry="3.2" fill="#5e321f" opacity="0.45"/>
            <g class="mil-orange">
              <!-- Left cyan & right coral dual outer rim around orange -->
              <g clip-path="url(#mil-left-${uid})">
                <path d="M 107 15.5 C 122 15.5, 131.5 24, 131 35.5 C 130.5 44.5, 123 50.5, 107 50.5 C 91 50.5, 83.5 44.5, 83 35.5 C 82.5 24, 92 15.5, 107 15.5 Z"
                      transform="translate(-4.6, -1.4)" fill="#1cc4fe"/>
              </g>
              <g clip-path="url(#mil-right-${uid})">
                <path d="M 107 15.5 C 122 15.5, 131.5 24, 131 35.5 C 130.5 44.5, 123 50.5, 107 50.5 C 91 50.5, 83.5 44.5, 83 35.5 C 82.5 24, 92 15.5, 107 15.5 Z"
                      transform="translate(4.6, -1.1)" fill="#fd614f"/>
              </g>
              <!-- Plump mandarin body -->
              <path d="M 107 15.5 C 122 15.5, 131.5 24, 131 35.5 C 130.5 44.5, 123 50.5, 107 50.5 C 91 50.5, 83.5 44.5, 83 35.5 C 82.5 24, 92 15.5, 107 15.5 Z"
                    fill="url(#mil-orange-${uid})" stroke="#4e281b" stroke-width="2.6" stroke-linejoin="round"/>
              <!-- Subtle warm lower shade band inside orange -->
              <path d="M 86 38 C 91 46, 102 48.5, 114 47.5 C 123 46.5, 128 42, 129.5 36 C 128 44, 120 49, 107 49 C 94 49, 87 44, 86 38 Z"
                    fill="#d94a08" opacity="0.55"/>
              <!-- 3 signature glossy cream-white specular drops (1:1 placement!) -->
              <ellipse cx="120.5" cy="25.2" rx="5.0" ry="2.5" transform="rotate(44 120.5 25.2)" fill="#fff8eb"/>
              <ellipse cx="114.2" cy="28.0" rx="2.5" ry="1.8" transform="rotate(36 114.2 28.0)" fill="#fff8eb"/>
              <circle cx="124.2" cy="33.4" r="1.65" fill="#fff8eb"/>
              <!-- Stem dimple & chunky curved brown stem leaning slightly left -->
              <ellipse cx="106.5" cy="18.2" rx="4.4" ry="1.7" fill="#5e2d14"/>
              <path d="M 105.0 18.2 C 104.5 14.5, 103.5 12.2, 101.6 10.6 C 103.4 8.4, 107.2 8.4, 108.6 10.6 C 108.0 13.0, 108.4 15.8, 109.2 18.2 Z"
                    fill="#613722" stroke="#4a261b" stroke-width="2.1" stroke-linejoin="round"/>
            </g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, earL: 0, earR: 0, orgRot: 0, orgY: 0, orgSx: 1, orgSy: 1, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.mil-root'),
        earL: host.querySelector('.mil-ear-l'),
        earR: host.querySelector('.mil-ear-r'),
        face: host.querySelector('.mil-face'),
        orange: host.querySelector('.mil-orange'),
        orgShadow: host.querySelector('.mil-org-shadow'),
        glint: host.querySelector('.mil-glint'),
        eyesChill: host.querySelector('.mil-eyes-chill'),
        eyesBlink: host.querySelector('.mil-eyes-blink'),
        eyesDone: host.querySelector('.mil-eyes-done'),
        eyesOops: host.querySelector('.mil-eyes-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      // Signature Miles quick crisp ear-flick pulse (short sharp flick, immediate snap-back!)
      const flickCycle = (t * 0.68) % 1;
      const quickFlick = flickCycle < 0.13 ? Math.sin((flickCycle / 0.13) * Math.PI) : 0;

      let tTx = mx * 0.85;
      let tTy = Math.sin(t * 1.75) * 1.1 + my * 0.55;
      let tRot = mx * 1.1 + Math.sin(t * 1.25) * 0.4 + pokeWave * 2.4;
      let tEarL = -quickFlick * 16.0 + pokeWave * 17.0;
      let tEarR = quickFlick * 5.0;
      let tOrgRot = -tRot * 0.8 + pokeWave * 8.5;
      let tOrgY = -Math.abs(pokeWave) * 3.8;
      let tOrgSx = 1, tOrgSy = 1;
      let tFxX = mx * 1.6;
      let tFxY = my * 0.9;

      if (st === 'thinking') {
        // Rhythmic orange pop-up & catch on crown (0..0.62 parabolic airtime, 0.62..0.78 soft squash catch + crisp ear flick, 0.78..1.0 chill beat)
        const cyc = (t * 0.88) % 1;
        const hopDir = Math.floor(t * 0.88) % 2 === 0 ? 1 : -1;
        let hop = 0, catchSq = 0, earSnap = 0;
        if (cyc < 0.62) {
          const u = cyc / 0.62;
          hop = Math.sin(u * Math.PI);
          tOrgSx = 1 - hop * 0.04;
          tOrgSy = 1 + hop * 0.06;
        } else if (cyc < 0.78) {
          const u = (cyc - 0.62) / 0.16;
          catchSq = Math.sin(u * Math.PI);
          earSnap = catchSq;
          tOrgSx = 1 + catchSq * 0.08;
          tOrgSy = 1 - catchSq * 0.09;
        }
        // Subtle head dip as orange pops up so total visual lift is ~12px while staying 100% inside the circular frame!
        tTy = 6.2 + catchSq * 2.4 - hop * 0.4;
        tRot = -2.2 + hop * (hopDir * 1.6) + catchSq * 1.2;
        tOrgY = -hop * 13.4 + catchSq * 1.4;
        tOrgRot = hop * (hopDir * 14.0);
        tEarL = -earSnap * 24.0 - hop * 4.0;
        tEarR = earSnap * 9.0;
        tFxX = 1.6 + hop * (hopDir * 1.0);
        tFxY = -1.2 - hop * 2.2;
      } else if (st === 'coding') {
        const beat = Math.abs(Math.sin(t * 5.2));
        tTy = 0.8 + beat * 1.8;
        tRot = 1.4 + Math.sin(t * 5.2) * 1.0;
        tEarL = -Math.abs(Math.sin(t * 5.2)) * 9.0;
        tEarR = Math.abs(Math.cos(t * 5.2)) * 5.0;
        tFxX = 1.2 + Math.sin(t * 2.8) * 1.2;
        tOrgRot = Math.sin(t * 5.2 - 0.5) * 2.8;
      } else if (st === 'done') {
        const df = (t * 1.25) % 1;
        const dFlick = df < 0.17 ? Math.sin((df / 0.17) * Math.PI) : 0;
        tTy = -Math.abs(Math.sin(t * 3.8)) * 1.8;
        tEarL = -dFlick * 24.0;
        tOrgY = -dFlick * 3.0;
        tOrgRot = Math.sin(t * 3.8) * 4.5;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 22) * 1.3;
        tTx = sh;
        tRot = -1.4 + sh * 0.6;
        tEarL = -9.0;
        tEarR = 7.0;
        tOrgRot = -11.5 + Math.sin(t * 16) * 4.2;
        tOrgY = -0.6;
      }

      const k = Math.min(1, dt * 15);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k;
      s.earL += (tEarL - s.earL) * Math.min(1, dt * 25);
      s.earR += (tEarR - s.earR) * Math.min(1, dt * 22);
      const ko = Math.min(1, dt * 20);
      s.orgRot += (tOrgRot - s.orgRot) * ko;
      s.orgY += (tOrgY - s.orgY) * ko;
      s.orgSx += (tOrgSx - s.orgSx) * ko;
      s.orgSy += (tOrgSy - s.orgSy) * ko;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.9) > 4.76);
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${s.tx.toFixed(2)}, ${s.ty.toFixed(2)}) rotate(${s.rot.toFixed(2)} 104 168)`);
        r.earL.setAttribute('transform', `translate(66, 59) rotate(${s.earL.toFixed(2)}) translate(-66, -59)`);
        r.earR.setAttribute('transform', `translate(134, 57) rotate(${s.earR.toFixed(2)}) translate(-134, -57)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.orange.setAttribute('transform', `translate(107, ${(50 + s.orgY).toFixed(2)}) rotate(${s.orgRot.toFixed(2)}) scale(${s.orgSx.toFixed(3)}, ${s.orgSy.toFixed(3)}) translate(-107, -50)`);
        if (r.orgShadow) {
          const lift = Math.max(0, -s.orgY);
          const shSc = Math.max(0.42, 1 - lift * 0.055);
          const shOp = Math.max(0.14, 0.45 - lift * 0.028);
          r.orgShadow.setAttribute('transform', `translate(107, 50.5) scale(${shSc.toFixed(2)}, ${shSc.toFixed(2)}) translate(-107, -50.5)`);
          r.orgShadow.setAttribute('opacity', shOp.toFixed(2));
        }
        r.eyesChill.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (r.glint) {
          const gx = st === 'coding' ? Math.sin(t * 4.5) * 3.0 : (st === 'thinking' ? 4.2 : (s.fxX * 0.8));
          const gy = st === 'thinking' ? Math.max(-1.0, s.orgY * 0.1) : 0;
          r.glint.setAttribute('cx', (85.2 + gx).toFixed(1));
          r.glint.setAttribute('cy', (73.2 + gy).toFixed(1));
        }
        if (st === 'done') {
          const sc = 0.65 + 0.55 * Math.abs(Math.sin(t * 4.6));
          const fx = effectNodes(r.fx, `<g><path d="M0 -13 L4.1 -4.1 L13 0 L4.1 4.1 L0 13 L-4.1 4.1 L-13 0 L-4.1 -4.1 Z" fill="#fd614f" stroke="#ffffff" stroke-width="2.2" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(32, 38) scale(${sc.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'hoot',
    no: '#08',
    clientAvatarIndex: 8,
    name: 'Hoot · 酷萌猫头鹰',
    sub: '湛蓝柔天渐变 · 半身大头特写 · 毛绒耳羽与下巴绒毛 · 高低酷萌金眼',
    refUri: '',
    copy: {
      idle:     '半睁酷萌金眼，稳稳俯瞰全局',
      thinking: '歪着脑袋审视细节，洞悉一切…',
      coding:   '快速连点确认，条理清晰推进中',
      done:     '羽翼一振，稳稳交付零差错！',
      oops:     '双眼瞬间瞪圆！耳羽笔直竖起',
    },
    bubble: {
      idle:     '别慌，一切都在我视野里～',
      thinking: '让我换个角度把这问题看透',
      coding:   '节奏稳得很，马上给你精准结论',
      done:     '早说过稳妥的，看看成果吧 ✨',
      oops:     '嚯！居然有隐藏坑，立刻抓出来',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.10" y1="0.00" x2="0.90" y2="1.00">
            <stop offset="0%" stop-color="#5588fe"/>
            <stop offset="52%" stop-color="#6ca2fd"/>
            <stop offset="100%" stop-color="#92c5f7"/>
          </linearGradient>
          <linearGradient id="owl-${uid}" x1="0.16" y1="0.06" x2="0.86" y2="0.94">
            <stop offset="0%" stop-color="#a25b3a"/>
            <stop offset="56%" stop-color="#945032"/>
            <stop offset="100%" stop-color="#7c3e23"/>
          </linearGradient>
          <linearGradient id="wingup-${uid}" x1="0.14" y1="0.08" x2="0.86" y2="0.94">
            <stop offset="0%" stop-color="#a85c3d"/>
            <stop offset="100%" stop-color="#8b482c"/>
          </linearGradient>
          <linearGradient id="winglo-${uid}" x1="0.2" y1="0.05" x2="0.8" y2="0.95">
            <stop offset="0%" stop-color="#864728"/>
            <stop offset="100%" stop-color="#6c361c"/>
          </linearGradient>
          <!-- Brighter ivory-cream facial disc (clearly lighter than the warm-apricot belly!) -->
          <linearGradient id="face-${uid}" x1="0.25" y1="0.04" x2="0.78" y2="0.96">
            <stop offset="0%" stop-color="#fff0e3"/>
            <stop offset="68%" stop-color="#fce5d0"/>
            <stop offset="100%" stop-color="#f7dac0"/>
          </linearGradient>
          <!-- Richer, deeper warm peach-apricot belly (darker than face so fluffy cream chin tufts POP!) -->
          <linearGradient id="belly-${uid}" x1="0.3" y1="0.02" x2="0.7" y2="0.98">
            <stop offset="0%" stop-color="#e8b891"/>
            <stop offset="28%" stop-color="#f0c49e"/>
            <stop offset="76%" stop-color="#ecc09a"/>
            <stop offset="100%" stop-color="#dfa97e"/>
          </linearGradient>
          <radialGradient id="gold-${uid}" cx="46%" cy="54%" r="58%">
            <stop offset="0%" stop-color="#fff463"/>
            <stop offset="55%" stop-color="#fdd935"/>
            <stop offset="100%" stop-color="#eea114"/>
          </radialGradient>
          <!-- Exact non-elliptical half-lidded crescent clip for Hoot's cool left eye -->
          <clipPath id="hoot-eyel-${uid}">
            <path d="M -38.8 11.4
                     C -29.0 8.8, -19.5 6.4, -10.0 6.8
                     C -9.2 14.6, -15.4 22.0, -24.4 22.2
                     C -32.8 22.4, -38.8 17.6, -38.8 11.4 Z"/>
          </clipPath>
          <!-- Exact non-elliptical asymmetric almond-egg clip for Hoot's wide-open right eye (leaves thick 4.5px upper-left brow & thin 1.5px lower rim!) -->
          <clipPath id="hoot-eyer-${uid}">
            <path d="M 13.7 -1.6
                     C 14.2 -8.6, 19.0 -16.8, 28.4 -19.2
                     C 33.4 -20.2, 36.8 -16.0, 37.3 -8.0
                     C 37.8 -0.6, 34.6 5.6, 27.2 7.0
                     C 19.6 8.2, 13.4 4.2, 13.7 -1.6 Z"/>
          </clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- BALANCED HALF-BODY BUST (SLIGHTLY FULLER 1.12 SCALE WITH CLEAN TOP MARGIN & ALL 3 BELLY CRESCENTS!) -->
          <g class="hoot-root" transform="translate(100, 138) scale(1.12)">
            <!-- LOWER BODY ELECTRIC-BLUE LEFT & CORAL-RED RIGHT RIM GLOWS (SMOOTH TAPERED SHOULDERS, ZERO CORNERS!) -->
            <path d="M -46 -18 C -60 12, -58 52, -36 70 C -18 78, 18 78, 36 70 C 58 52, 60 12, 46 -18 Z"
                  fill="#52d6ff" transform="translate(-2.8, 0.4)"/>
            <path d="M -46 -18 C -60 12, -58 52, -36 70 C -18 78, 18 78, 36 70 C 58 52, 60 12, 46 -18 Z"
                  fill="#fb685a" transform="translate(2.8, 0.4)"/>

            <!-- LAYERED 2-TIER PLUMP SCALLOPED WINGS (BALANCED PROPORTION, ZERO OVER-BULK!) -->
            <g class="hoot-wing-l" transform="translate(-54, 4)">
              <!-- Electric-blue left wing rim -->
              <path d="M 10 -20
                       C -4 -12, -16 0, -21 12
                       C -24 19, -25 25, -22 26
                       C -19 26, -16 23, -15 21
                       C -19 30, -19 41, -15 44
                       C -12 45, -9 42, -8 39
                       C -8 48, -4 56, 2 57
                       C 8 56, 14 46, 18 32 Z"
                    fill="#52d6ff" transform="translate(-2.6, 0.2)"/>
              <!-- Lower deeper-chestnut primary wing feathers -->
              <path d="M 8 -6
                       C -6 6, -18 22, -17 38
                       C -16 44, -13 46, -10 43
                       C -9 51, -4 59, 3 60
                       C 9 59, 15 48, 19 32 Z"
                    fill="url(#winglo-${uid})"/>
              <!-- Upper warm-chestnut rounded shoulder feather scallops -->
              <path d="M 12 -22
                       C -2 -16, -12 -8, -16 -2
                       L -10 -2
                       C -18 6, -24 17, -23 25
                       C -20 27, -15 22, -12 16
                       C -13 24, -11 32, -6 33
                       C -1 32, 6 22, 15 8 Z"
                    fill="url(#wingup-${uid})"/>
            </g>

            <g class="hoot-wing-r" transform="translate(54, 4)">
              <!-- Coral-red right wing rim -->
              <path d="M -10 -20
                       C 4 -12, 16 0, 21 12
                       C 24 19, 25 25, 22 26
                       C 19 26, 16 23, 15 21
                       C 19 30, 19 41, 15 44
                       C 12 45, 9 42, 8 39
                       C 8 48, 4 56, -2 57
                       C -8 56, -14 46, -18 32 Z"
                    fill="#fb685a" transform="translate(2.6, 0.2)"/>
              <!-- Lower deeper-chestnut primary wing feathers -->
              <path d="M -8 -6
                       C 6 6, 18 22, 17 38
                       C 16 44, 13 46, 10 43
                       C 9 51, 4 59, -3 60
                       C -9 59, -15 48, -19 32 Z"
                    fill="url(#winglo-${uid})"/>
              <!-- Upper warm-chestnut rounded shoulder feather scallops -->
              <path d="M -12 -22
                       C 2 -16, 12 -8, 16 -2
                       L 10 -2
                       C 18 6, 24 17, 23 25
                       C 20 27, 15 22, 12 16
                       C 13 24, 11 32, 6 33
                       C 1 32, -6 22, -15 8 Z"
                    fill="url(#wingup-${uid})"/>
            </g>

            <!-- SMOOTH ROUND-PEAR OWL TORSO (TAPERED SHOULDERS TUCKED CLEANLY UNDER HEAD, ZERO SHARP CORNERS!) -->
            <path d="M -46 -18
                     C -58 12, -56 52, -35 70
                     C -16 78, 16 78, 35 70
                     C 56 52, 58 12, 46 -18 Z"
                  fill="url(#owl-${uid})"/>

            <!-- CLEAN WARM-APRICOT EGG BELLY (DEEPER THAN FACE, ZERO FLOATING SHADOW BAR!) + 3 ARCHED CRESCENTS -->
            <ellipse cx="0.5" cy="33" rx="45.5" ry="44.5" fill="url(#belly-${uid})"/>
            <!-- Exact 3 crescent feather arches -->
            <path d="M -29.5 21.5 C -22.5 9.0, -7.0 9.0, -0.8 21.5 C -9.4 15.0, -21.0 15.0, -29.5 21.5 Z" fill="#b47857"/>
            <path d="M 4.2 21.5 C 10.5 9.0, 26.0 9.0, 32.8 21.5 C 24.5 15.0, 12.8 15.0, 4.2 21.5 Z" fill="#b47857"/>
            <path d="M -13.2 38.5 C -5.8 25.0, 9.0 25.0, 16.2 38.5 C 7.0 31.6, -3.8 31.6, -13.2 38.5 Z" fill="#b07352"/>

            <!-- LAYER 2: TILTED ASYMMETRIC FLUFFY OWL HEAD (NATURAL 1:1 HEAD-TO-BODY RATIO!) -->
            <g class="hoot-head" transform="translate(0, -40)">
              <!-- HEAD DOME ELECTRIC-BLUE LEFT RIM & CORAL-RED RIGHT RIM (FOLLOWING FLUFFY CHEEK TUFTS!) -->
              <path d="M -62 12
                       C -66 -20, -40 -50, 9 -54
                       C 22 -55, 38 -46, 48 -32
                       C 61 -16, 66 0, 64 12
                       L 69 16 L 62 21
                       L 66 26 L 55 29
                       C 40 34, -40 34, -56 26
                       L -65 22 L -60 16
                       L -67 11 Z"
                    fill="#52d6ff" transform="translate(-2.8, -0.5)"/>
              <path d="M -62 12
                       C -66 -20, -40 -50, 9 -54
                       C 22 -55, 38 -46, 48 -32
                       C 61 -16, 66 0, 64 12
                       L 69 16 L 62 21
                       L 66 26 L 55 29
                       C 40 34, -40 34, -56 26
                       L -65 22 L -60 16
                       L -67 11 Z"
                    fill="#fb685a" transform="translate(2.8, -0.2)"/>

              <!-- LEFT SEAMLESS DOUBLE-HORN EAR TUFT (grows organically out of brown crown with zero seam!) -->
              <g class="hoot-tuft-l" transform="translate(-52, -16)">
                <path d="M 22 -4 C 8 -2, -8 -2, -21 -8 C -16 1, -10 7, -6 9 L -18 9 C -12 16, -2 19, 14 19 Z"
                      fill="#52d6ff" transform="translate(-2.4, -0.4)"/>
                <path d="M 24 -4 C 8 -2, -8 -2, -21 -8 C -16 1, -10 7, -6 9 L -18 9 C -12 16, -2 19, 16 19 Z"
                      fill="url(#owl-${uid})"/>
              </g>

              <!-- RIGHT TALL DOUBLE-HORN CROWN TUFT -->
              <g class="hoot-tuft-r" transform="translate(20, -46)">
                <path d="M -14 22 C -7 7, -1 -8, 0 -21 C 5 -16, 10 -8, 12 2 Z" fill="#52d6ff" transform="translate(-1.8, -0.4)"/>
                <path d="M -10 22 C -3 7, 0 -10, 0 -21 C 8 -14, 12 -4, 11 4 L 19 -9 C 22 2, 20 14, 12 24 Z" fill="#fb685a" transform="translate(2.4, -0.4)"/>
                <path d="M -14 24 C -6 7, -1 -9, 0 -21 C 8 -14, 12 -4, 11 4 L 19 -9 C 22 2, 20 14, 12 26 Z" fill="url(#owl-${uid})"/>
              </g>

              <!-- MAIN ASYMMETRIC FLUFFY-EDGED OWL HEAD DOME (RUFFLED FEATHER TUFTS ALL AROUND CHEEKS!) -->
              <path d="M -61 12
                       L -67 11 L -59 17
                       L -65 23 L -54 27
                       C -40 32, -18 32, 0 31
                       C 20 32, 42 32, 55 29
                       L 66 26 L 61 20
                       L 69 16 L 63 11
                       C 66 -2, 61 -16, 48 -32
                       C 38 -45, 23 -55, 9 -54
                       C -40 -50, -66 -18, -61 12 Z"
                    fill="url(#owl-${uid})"/>

              <!-- ICONIC ASYMMETRIC HEART-SHAPED CREAM FACIAL DISC WITH EXACT DOUBLE-ZIG FOREHEAD NOTCH & FLUFFY CHIN FRINGE! -->
              <path d="M -52 2
                       L -58 -3 L -46 -5
                       L -53 -11 L -41 -11
                       C -28 -14, -14 -10, -2.0 2.0
                       L 0.6 -1.4 L 4.0 1.0
                       C 7.5 -14, 15 -31, 28 -41
                       L 27 -31 L 41 -33
                       C 50 -23, 56 -11, 55 3
                       L 59 6 L 52 11
                       L 57 16 L 48 20
                       C 45 25, 40 29, 34 31
                       L 28 37.5 L 22 33
                       L 10 40.5 L 5 35
                       L -7 41.5 L -12 34.5
                       L -24 40.0 L -28 33
                       L -40 34.0 L -41 27
                       C -47 25, -51 21, -55 17
                       L -50 13 L -57 8 Z"
                    fill="url(#face-${uid})"/>

              <!-- FACE GROUP: CALLIGRAPHIC NON-ELLIPTICAL EYES + BOLD VARIABLE BROW LINES + EXACT 2-TONE BEAK -->
              <g class="hoot-face">
                <g class="h-eye-normal">
                  <!-- LEFT EYE: ASYMMETRIC HALF-LIDDED EYE WITH BOLD TAPERED CALLIGRAPHIC BROW WEDGE! -->
                  <path d="M -45.8 12.8
                           C -34.0 8.2, -22.8 4.4, -14.2 3.2
                           C -10.8 2.8, -8.2 4.2, -7.2 6.6
                           C -8.6 6.6, -9.2 7.2, -9.2 8.4
                           C -8.4 16.0, -14.8 23.6, -24.6 23.8
                           C -34.2 24.0, -40.6 18.6, -41.4 12.6
                           Z"
                        fill="#2d150a"/>
                  <g clip-path="url(#hoot-eyel-${uid})">
                    <ellipse cx="-24.0" cy="15.2" rx="16.2" ry="11.6" fill="url(#gold-${uid})"/>
                    <!-- Soft warm amber shadow cast by the thick upper brow/lid -->
                    <path d="M -42 10.6 C -30 7.6, -18 5.2, -7 5.2 L -7 10.2 C -18 9.8, -30 12.2, -42 15.2 Z" fill="#d98914" opacity="0.48"/>
                    <!-- Glossy dark espresso pupil tucked snugly under the thick upper brow -->
                    <ellipse cx="-18.2" cy="10.8" rx="8.8" ry="8.0" fill="#2c1308"/>
                    <ellipse cx="-20.6" cy="13.8" rx="4.4" ry="3.4" fill="#6b3113" opacity="0.58"/>
                    <!-- Exact twin highlights: crisp white dot + tilted warm-cream pill oval on lower-left pupil rim! -->
                    <circle cx="-14.8" cy="8.2" r="2.1" fill="#ffffff"/>
                    <ellipse cx="-23.2" cy="12.8" rx="2.2" ry="1.05" transform="rotate(-22 -23.2 12.8)" fill="#fff7be"/>
                  </g>

                  <!-- RIGHT EYE: ASYMMETRIC NON-ELLIPTICAL ALMOND-EGG WITH BOLD 4.8px CALLIGRAPHIC UPPER-LEFT BROW & CAT-EYE FLICK! -->
                  <path d="M 11.9 -2.6
                           C 11.7 -11.6, 16.6 -22.0, 27.4 -23.8
                           C 32.0 -24.5, 35.6 -23.2, 37.2 -22.2
                           L 34.8 -19.2
                           C 38.6 -14.6, 39.6 -7.0, 38.4 0.6
                           C 36.8 6.8, 30.2 9.4, 23.0 8.6
                           C 15.6 7.8, 12.1 3.2, 11.9 -2.6 Z"
                        fill="#2d150a"/>
                  <g clip-path="url(#hoot-eyer-${uid})">
                    <ellipse cx="25.4" cy="-6.2" rx="13.2" ry="15.0" transform="rotate(18 25.4 -6.2)" fill="url(#gold-${uid})"/>
                    <!-- Warm amber shadow band tucked right underneath the thick upper-left brow -->
                    <path d="M 12.0 -2.0 C 13.0 -11.2, 18.8 -19.6, 29.8 -21.0 L 32.0 -16.8 C 22.8 -15.4, 17.6 -8.4, 15.8 0.4 Z"
                          fill="#d88914" opacity="0.50"/>
                    <!-- Glossy dark espresso pupil tucked HIGH up-right, leaving wide golden bottom-left & crisp slim upper-right amber arc! -->
                    <ellipse cx="27.6" cy="-10.6" rx="7.6" ry="10.0" transform="rotate(16 27.6 -10.6)" fill="#2c1308"/>
                    <ellipse cx="25.0" cy="-6.2" rx="4.0" ry="4.6" transform="rotate(16 25.0 -6.2)" fill="#6d3314" opacity="0.58"/>
                    <!-- Exact twin highlights: crisp white dot + tilted warm-cream pill oval straddling left edge of pupil! -->
                    <circle cx="29.4" cy="-15.8" r="2.45" fill="#ffffff"/>
                    <ellipse cx="21.4" cy="-10.0" rx="2.3" ry="1.15" transform="rotate(-28 21.4 -10.0)" fill="#fff7be"/>
                  </g>
                </g>

                <g class="h-eye-blink" opacity="0">
                  <path d="M -39 14 Q -24 21, -10 10" fill="none" stroke="#2c160c" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 13 -6 Q 25 3, 38 -9" fill="none" stroke="#2c160c" stroke-width="3.6" stroke-linecap="round"/>
                </g>
                <g class="h-eye-happy" opacity="0">
                  <path d="M -38 15 Q -24 3, -10 11" fill="none" stroke="#2c160c" stroke-width="4.0" stroke-linecap="round"/>
                  <path d="M 13 -5 Q 25 -18, 38 -7" fill="none" stroke="#2c160c" stroke-width="4.0" stroke-linecap="round"/>
                </g>
                <g class="h-eye-oops" opacity="0">
                  <!-- Cool-owl baffled asymmetric wince (left tight > wince + right narrowed skeptical golden owl eye, NO bug-eyes!) -->
                  <path d="M -39 5 L -11 14 L -37 22" fill="none" stroke="#2d150a" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 11.9 -2.6 C 12.2 -10.8, 17.6 -19.2, 27.6 -20.8 C 33.4 -21.6, 37.6 -17.6, 38.4 -10.0 C 39.2 -2.4, 35.4 6.4, 25.0 7.4 C 16.4 8.2, 11.8 3.2, 11.9 -2.6 Z" fill="#2d150a"/>
                  <ellipse cx="25.2" cy="-5.8" rx="11.2" ry="11.8" transform="rotate(18 25.2 -5.8)" fill="url(#gold-${uid})"/>
                  <ellipse cx="26.0" cy="-6.8" rx="5.2" ry="6.6" transform="rotate(16 26.0 -6.8)" fill="#2c1308"/>
                  <circle cx="28.2" cy="-9.2" r="2.0" fill="#ffffff"/>
                  <!-- Dramatic baffled owl upper lid & furrow across right eye -->
                  <path d="M 7 -15 L 43 -22 L 42 -11 C 32 -14, 20 -13, 10 -8 Z" fill="#fde9d8"/>
                  <path d="M 9 -9 C 19 -14, 31 -15, 42 -11" fill="none" stroke="#2d150a" stroke-width="4.4" stroke-linecap="round"/>
                </g>

                <!-- EXACT 1:1 REF 2-TONE CURVED KITE BEAK (DARKER LEFT FACET #64311e, LIGHTER RIGHT FACET #925338!) -->
                <path d="M 3.6 7.4 C 8.4 8.8, 11.7 11.6, 11.7 15.0 C 11.7 18.8, 11.2 21.8, 10.2 24.4 C 6.2 21.8, 2.2 18.4, 0.8 15.6 C 1.0 12.6, 2.2 9.6, 3.6 7.4 Z" fill="#64311e"/>
                <path d="M 3.6 7.4 C 8.4 8.8, 11.7 11.6, 11.7 15.0 C 11.7 18.8, 11.2 21.8, 10.2 24.4 C 8.2 19.2, 6.2 13.4, 3.6 7.4 Z" fill="#925338"/>
              </g>
            </g>

            <!-- DONE SPARK -->
            <g class="hoot-spark" opacity="0" transform="translate(56, -78)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff7c4" stroke="#5588fe" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, headRot: 0, wingL: 0, wingR: 0, tuft: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.hoot-root'),
        head: host.querySelector('.hoot-head'),
        wingL: host.querySelector('.hoot-wing-l'),
        wingR: host.querySelector('.hoot-wing-r'),
        tuftL: host.querySelector('.hoot-tuft-l'),
        tuftR: host.querySelector('.hoot-tuft-r'),
        face: host.querySelector('.hoot-face'),
        eyeNorm: host.querySelector('.h-eye-normal'),
        eyeBlink: host.querySelector('.h-eye-blink'),
        eyeHappy: host.querySelector('.h-eye-happy'),
        eyeOops: host.querySelector('.h-eye-oops'),
        spark: host.querySelector('.hoot-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 2.6;
      let tTy = Math.sin(t * 2.2) * 1.8;
      let tRot = inst.mouseX * 1.4;
      let tHeadRot = inst.mouseX * 3.6 + Math.sin(t * 1.6) * 1.5;
      let tSx = 1 + Math.sin(t * 2.2 - 0.5) * 0.014 + pw * 0.08;
      let tSy = 1 - Math.sin(t * 2.2 - 0.5) * 0.014 - pw * 0.08;
      let tWingL = Math.sin(t * 2.2) * 2.4;
      let tWingR = -Math.sin(t * 2.2) * 2.4;
      let tTuft = Math.sin(t * 3.0) * 2.8;
      let faceX = inst.mouseX * 3.0;
      let faceY = inst.mouseY * 1.7;

      if (st === 'thinking') {
        tHeadRot = -4.5 + Math.sin(t * 1.4) * 2.0;
        tTuft = 3.5 + Math.sin(t * 2.2) * 1.2;
        tWingL = 4; tWingR = -4;
        faceX = -3.6 + Math.sin(t * 1.6) * 2.4;
        faceY = -1.6;
      } else if (st === 'coding') {
        tTy = Math.abs(Math.sin(t * 6.8)) * -3.0;
        tHeadRot = Math.sin(t * 6.8) * 3.6;
        tWingL = 8 + Math.sin(t * 12) * 5;
        tWingR = -8 - Math.sin(t * 12) * 5;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.2));
        tTy = -hop * 6.5;
        tHeadRot = 2;
        tWingL = 16 + hop * 9;
        tWingR = -16 - hop * 9;
      } else if (st === 'oops') {
        // Signature owl confused sideways head-tilt + ruffled ear tufts & twitching wings!
        tTx = Math.sin(t * 22) * 2.2;
        tHeadRot = -13.5 + Math.sin(t * 12) * 3.2;
        tTuft = 9.5 + Math.sin(t * 18) * 3.0;
        tWingL = 16 + Math.sin(t * 16) * 6;
        tWingR = -16 - Math.sin(t * 16) * 6;
      }

      const k = Math.min(1, dt * 11);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.headRot += (tHeadRot - s.headRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.wingL += (tWingL - s.wingL) * k; s.wingR += (tWingR - s.wingR) * k;
      s.tuft += (tTuft - s.tuft) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.6) > 4.46;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(138 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.12).toFixed(3)}, ${(s.sy * 1.12).toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, -40) rotate(${s.headRot.toFixed(2)})`);
        r.wingL.setAttribute('transform', `translate(-54, 4) rotate(${s.wingL.toFixed(2)})`);
        r.wingR.setAttribute('transform', `translate(54, 4) rotate(${s.wingR.toFixed(2)})`);
        r.tuftL.setAttribute('transform', `translate(-52, -16) rotate(${(-s.tuft).toFixed(2)})`);
        r.tuftR.setAttribute('transform', `translate(20, -46) rotate(${s.tuft.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !blink) ? '1' : '0');
        r.eyeNorm.setAttribute('transform', st === 'thinking' ? 'translate(0, 14) scale(1, 0.80) translate(0, -14)' : '');
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#3d518a" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#62e6fe" stroke="#3d518a" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 48) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'sonar',
    no: '#09',
    clientAvatarIndex: 9,
    name: 'Sonar · 鲸鱼伙伴',
    sub: '晴空暖粉底 · 紫蓝半透目镜 · 声波纹像素格 · 轻划上浮',
    refUri: '',
    copy: {
      idle:     '戴着半透声纳目镜，轻划胸鳍巡航中',
      thinking: '目镜侧灯闪烁，声波定向探测脉络…',
      coding:   '高频声纳波形跳动，精准锁定目标！',
      done:     '轻盈跃起，声波信号全部对齐！',
      oops:     '回波太强！收鳍稳住声纳频率',
    },
    bubble: {
      idle:     '滴滴——目镜已就绪，要扫哪里？',
      thinking: '正在听回声，马上拼出全貌…',
      coding:   'Ping! Ping! 波形全速扫描中',
      done:     '全部回响对齐，稳稳收工 ✨',
      oops:     '哎呀撞到回波了，马上校准！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0" x2="0.94" y2="1">
            <stop offset="0%" stop-color="#87cefc"/>
            <stop offset="52%" stop-color="#c3d4fd"/>
            <stop offset="100%" stop-color="#fdebd9"/>
          </linearGradient>
          <linearGradient id="whale-${uid}" x1="0.1" y1="0.1" x2="0.9" y2="0.9">
            <stop offset="0%" stop-color="#40428f"/>
            <stop offset="55%" stop-color="#3a3782"/>
            <stop offset="100%" stop-color="#4d409c"/>
          </linearGradient>
          <linearGradient id="visor-${uid}" x1="0.05" y1="0.1" x2="0.95" y2="0.9">
            <stop offset="0%" stop-color="#2994ff" stop-opacity="0.88"/>
            <stop offset="48%" stop-color="#7656e6" stop-opacity="0.82"/>
            <stop offset="100%" stop-color="#a56df2" stop-opacity="0.78"/>
          </linearGradient>
          <linearGradient id="visor-rim-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="45%" stop-color="#5ce8ff"/>
            <stop offset="100%" stop-color="#d2b4ff"/>
          </linearGradient>
          <linearGradient id="belly-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#fffafe"/>
            <stop offset="68%" stop-color="#f8eefa"/>
            <stop offset="100%" stop-color="#e3d2f4"/>
          </linearGradient>
          <radialGradient id="s-iris-${uid}" cx="50%" cy="66%" r="58%">
            <stop offset="0%" stop-color="#e8c2ff"/>
            <stop offset="44%" stop-color="#9a56eb"/>
            <stop offset="76%" stop-color="#4e228f"/>
            <stop offset="100%" stop-color="#220e4a"/>
          </radialGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <!-- Exact 1:1 cute rounded high-dome anime eye opening matching close-up ref -->
          <clipPath id="s-eye-clip-${uid}">
            <path d="M -9.2 4.0 C -9.4 -3.6, -4.6 -7.6, 0.4 -7.4 C 5.8 -7.2, 9.6 -2.4, 9.4 4.2 C 5.4 5.8, -5.0 5.8, -9.2 4.0 Z"/>
          </clipPath>
          <!-- Flowing S-wave crescent flipper clip matching close-up ref -->
          <path id="sonar-fin-shape-${uid}"
                d="M -2 -14
                   C 10 -6, 17 8, 13 22
                   C 9 36, -6 45, -24 51
                   C -34 54, -41 59, -45 57
                   C -49 55, -49 46, -44 37
                   C -36 22, -22 14, -8 9
                   C 2 5, 4 -4, -2 -14 Z"/>
          <clipPath id="sonar-fin-clip-${uid}">
            <use href="#sonar-fin-shape-${uid}"/>
          </clipPath>

          <!-- MASTER STREAMLINED WHALE BODY + SOFT WAVE DORSAL FIN + SWEEPING U-ARC TAIL PEDUNCLE -->
          <path id="sonar-body-shape-${uid}"
                d="M -86 -27
                   C -82 -44, -64 -52, -41 -50
                   C -20 -48, -6 -32, 8 -25
                   C 17 -26, 26 -32, 35 -27.5
                   C 31 -18, 36 -8, 49 -7
                   C 58 -6, 62 -13, 64 -20
                   C 67 -25, 70 -25, 73 -22
                   C 73 5, 64 26, 51 35
                   C 36 47, 16 52, -6 49
                   C -30 45, -56 29, -73 4
                   C -82 -10, -87 -20, -86 -27 Z"/>
          <clipPath id="sonar-body-clip-${uid}">
            <use href="#sonar-body-shape-${uid}"/>
          </clipPath>
          <!-- Soft fluid S-curved two-lobed whale fluke silhouette (exact petal/wave inflection curves!) -->
          <path id="sonar-fluke-shape-${uid}"
                d="M -5 5
                   C -6 -1, -14 -4, -24 -8
                   C -33 -12, -39 -19, -42 -28
                   C -34 -24, -24 -29.5, -14 -26
                   C -10 -24.5, -8 -22, -7 -20
                   C -6 -30, 0 -37, 8 -40
                   C 14 -42, 18 -44, 21 -48
                   C 25 -36, 24 -20, 16 -9
                   C 10 -2, 6 0, 4 6 Z"/>
          <clipPath id="sonar-fluke-clip-${uid}">
            <use href="#sonar-fluke-shape-${uid}"/>
          </clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <!-- Bright abstract sky-blue to warm cream-peach gradient (NO ocean, NO bubbles!) -->
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- Subtle active sonar pulse arcs radiating ahead of Sonar's visor -->
          <g class="sonar-waves"></g>

          <!-- ORIGINAL 1:1 SONAR WHALE SHAPE AT 1.21x: unmodified whale body, flipper & tail lifted slightly and enlarged! -->
          <g class="sonar-root" transform="translate(108, 137) rotate(-3) scale(1.21)">

            <!-- 1. SOFT FLUID S-CURVED TWO-LOBED WHALE FLUKE TAIL PIVOTED AT RISING TAIL WRIST (68, -22)! -->
            <g class="sonar-tail" transform="translate(68, -22)">
              <!-- Soft luminous pink-white outer contour rim hugging the lush S-curves -->
              <use href="#sonar-fluke-shape-${uid}" fill="#ffffff" transform="translate(2.2, 2.2)"/>
              <use href="#sonar-fluke-shape-${uid}" fill="#f6cffc" transform="translate(1.4, 1.5)"/>
              <!-- Soft coral-salmon upper petal rim rising along BOTH S-curved upper wave crests -->
              <path d="M -42 -28
                       C -34 -25, -24 -32, -13 -28
                       C -9 -26.5, -7.5 -24, -7 -22
                       C -6 -32.5, 0 -39.5, 8 -42.5
                       C 14 -44.5, 18 -47, 21.5 -50.5
                       C 22.8 -46, 22 -42, 19 -38
                       C 11 -35, -1 -28, -7 -16
                       C -14 -21, -28 -20, -40 -24 Z"
                    fill="#ff7b82"/>
              <!-- Main deep-indigo two-lobed whale fluke with clipped internal bevel ribbons -->
              <g clip-path="url(#sonar-fluke-clip-${uid})">
                <rect x="-48" y="-54" width="78" height="66" fill="url(#whale-${uid})"/>
                <!-- Graceful tapered coral-red inner highlight along both top S-curves -->
                <path d="M -42 -28
                         C -34 -24, -24 -29.5, -14 -26
                         C -10 -24.5, -8 -22, -7 -20
                         C -6 -30, 0 -37, 8 -40
                         C 14 -42, 18 -44, 21 -48
                         L 20 -43
                         C 16 -39, 12 -37, 6 -35
                         C -1 -32, -5 -26, -7 -16
                         C -10 -20, -14 -22, -20 -23
                         C -28 -24, -36 -22, -41 -25 Z"
                      fill="#f86e7c" opacity="0.92"/>
                <!-- Flowing periwinkle-violet inner bevel curving gracefully along lower-left & outer-right edges -->
                <path d="M -41 -25 C -33 -14, -22 -9, -11 -4 C -6 -2, -4 1, -4 5 L -12 5 L -44 -20 Z" fill="#7c6dd8" opacity="0.82"/>
                <path d="M 3 5 C 7 -1, 13 -6, 18 -16 C 22 -24, 23 -34, 21 -46 L 28 -44 L 26 8 L 0 8 Z" fill="#7c6dd8" opacity="0.88"/>
                <!-- Soft luminous lilac inner edge along outer-right trailing sweep -->
                <path d="M 4 6 C 9 0, 15 -6, 20 -16 C 23 -24, 24 -34, 22 -46 L 28 -44 L 26 10 L 2 10 Z" fill="#f3c4fc" opacity="0.72"/>
              </g>
            </g>

            <!-- 2. SEAMLESS ONE-PIECE WHALE BODY + DORSAL FIN + RISING TAIL PEDUNCLE (NO MOUTH!) -->
            <g class="sonar-body">
              <!-- Crisp white/lilac outer sticker rim along sweeping belly & tail curve -->
              <use href="#sonar-body-shape-${uid}" fill="#ffffff" transform="translate(1.4, 2.8)"/>
              <g clip-path="url(#sonar-body-clip-${uid})">
                <rect x="-92" y="-60" width="176" height="122" fill="url(#whale-${uid})"/>

                <!-- Sweeping lavender-violet mid-flank ribbon flowing along entire lower U-arc up into tail wrist -->
                <path d="M -10 38 C 18 42, 42 32, 56 14 C 66 0, 70 -14, 71 -26 L 84 -24 L 82 60 L -18 60 Z" fill="#7262d4"/>
                <!-- Soft pink-lilac bottom glow band hugging the outer sweeping curve -->
                <path d="M -4 44 C 24 47, 46 37, 60 20 C 69 7, 73 -10, 74 -24 L 86 -22 L 84 64 L -12 64 Z" fill="#f0b6f6"/>

                <!-- Plump luminous cream-white belly on left snout/chest with subtle baleen grooves (clean snout, NO mouth!) -->
                <path d="M -86 -27 C -68 -36, -40 -14, -14 8 C -2 20, 0 36, -8 49 C -34 45, -62 28, -76 2 C -84 -12, -87 -21, -86 -27 Z"
                      fill="url(#belly-${uid})"/>
                <path d="M -70 -16 C -60 6, -42 24, -18 36" fill="none" stroke="#e2d0ec" stroke-width="2.0" stroke-linecap="round" opacity="0.82"/>
                <path d="M -58 -12 C -48 8, -32 24, -12 32" fill="none" stroke="#e2d0ec" stroke-width="1.8" stroke-linecap="round" opacity="0.68"/>
                <path d="M -46 -6  C -36 10, -22 22, -8 28" fill="none" stroke="#e2d0ec" stroke-width="1.5" stroke-linecap="round" opacity="0.52"/>

                <!-- Unbroken coral-salmon upper back, dorsal fin crest & deep U-saddle rim climbing into tail wrist -->
                <path d="M -12 -39
                         C 0 -31, 6 -27, 14 -26
                         C 22 -27, 29 -31, 35 -27.5
                         C 33 -19, 36 -11, 48 -7
                         C 56 -6, 61 -13, 63 -21
                         L 66 -20
                         C 63 -9, 57 -1, 45 -2
                         C 33 -5, 28 -14, 29 -23
                         C 23 -25, 16 -21, 8 -20
                         C -2 -23, -10 -31, -18 -37 Z"
                      fill="#f86e7c"/>
              </g>

              <!-- ICONIC GLOWING CYAN HEARTBEAT WAVEFORM + 5 CYAN-TO-MAGENTA PIXEL SQUARES ON FLANK! -->
              <g class="sonar-flank-fx">
                <path class="sonar-pulse-line" d="M -16 -5 L -11 -5 L -8 -13 L -5 2 L -1 -9 L 2 -4 L 8 -2"
                      fill="none" stroke="#3ef2ff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
                <!-- 5 crisp floating pixel blocks following the flank curve -->
                <rect x="14" y="5"  width="4.4" height="4.4" rx="0.8" fill="#3ef2ff"/>
                <rect x="20" y="5"  width="4.4" height="4.4" rx="0.8" fill="#4aa2ff"/>
                <rect x="18" y="10" width="4.4" height="4.4" rx="0.8" fill="#3ef2ff"/>
                <rect x="24" y="9"  width="4.4" height="4.4" rx="0.8" fill="#7c70ff"/>
                <rect x="30" y="13" width="4.4" height="4.4" rx="0.8" fill="#f272ff"/>
              </g>

              <!-- 3. ICONIC TRANSLUCENT PURPLE-BLUE CYBER VISOR HELMET + SPARKLY PURPLE EYE + CYAN LED BAR! -->
              <g class="sonar-visor">
                <!-- Visor glossy dark-violet backing & translucent lens -->
                <path d="M -86 -27
                         C -80 -45, -60 -52, -38 -48
                         C -22 -44, -10 -34, -5 -26
                         C -4 -21, -9 -13, -15 -11
                         C -28 -10, -40 -13, -50 -20
                         C -62 -29, -76 -35, -86 -27 Z"
                      fill="url(#visor-${uid})" stroke="url(#visor-rim-${uid})" stroke-width="2.2" stroke-linejoin="round"/>
                <!-- Glossy white-cyan specular arc on top-left of visor -->
                <path d="M -79 -37 C -64 -48, -44 -48, -28 -40" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round" opacity="0.76"/>
                <path d="M -67 -37 C -54 -43, -40 -42, -30 -37" fill="none" stroke="#c8f6ff" stroke-width="1.6" stroke-linecap="round" opacity="0.58"/>

                <!-- Glowing Cyan 2x4 LED Equalizer Grid on Right Temple of Visor! -->
                <g class="sonar-led-grid" transform="translate(-12.5, -24.5) rotate(20)">
                  <rect x="0" y="0"   width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="3.4" y="0" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="0" y="3.2" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="3.4" y="3.2" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="0" y="6.4" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="3.4" y="6.4" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="0" y="9.6" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                  <rect x="3.4" y="9.6" width="2.6" height="2.2" rx="0.5" fill="#5cf4ff"/>
                </g>

                <!-- CUTE STARRY PURPLE HIGH-DOME WHALE EYE INSIDE VISOR (1:1 close-up ref: plush arched lash + wing + 3 sparkles!) -->
                <g class="sonar-face" transform="translate(-29, -24)">
                  <!-- Soft cute curved eyebrow floating cleanly above dome -->
                  <path d="M -7.8 -10.8 C -3.4 -13.6, 3.2 -13.0, 7.0 -10.2" fill="none" stroke="#312062" stroke-width="1.8" stroke-linecap="round" opacity="0.88"/>
                  <g class="s-eye-open">
                    <!-- High-arched cute dome sclera with soft flat-curved lower edge -->
                    <path d="M -9.2 4.0 C -9.4 -3.6, -4.6 -7.6, 0.4 -7.4 C 5.8 -7.2, 9.6 -2.4, 9.4 4.2 C 5.4 5.8, -5.0 5.8, -9.2 4.0 Z" fill="#ffffff"/>
                    <!-- Big juicy sparkling purple iris filling full height (zero staring white above/below!) -->
                    <g clip-path="url(#s-eye-clip-${uid})">
                      <ellipse cx="-0.4" cy="-0.6" rx="6.6" ry="6.8" fill="url(#s-iris-${uid})"/>
                      <!-- Velvet deep-indigo upper shade -->
                      <path d="M -10 -8 L 10 -8 L 10 -2.6 C 3 -4.6, -4 -4.4, -10 -2.4 Z" fill="#210d48" opacity="0.44"/>
                      <!-- Rich dark pupil -->
                      <circle cx="-0.4" cy="-0.4" r="2.9" fill="#1f0d42"/>
                      <!-- Luminous lower-iris orchid crescent -->
                      <path d="M -4.2 2.4 C -1.8 4.8, 1.8 4.8, 3.8 2.4" fill="none" stroke="#eac8ff" stroke-width="1.5" stroke-linecap="round" opacity="0.9"/>
                      <!-- Signature 3-sparkle starry catchlights matching ref! -->
                      <circle cx="-1.6" cy="-3.4" r="2.1" fill="#ffffff"/>
                      <circle cx="-4.2" cy="-1.2" r="0.95" fill="#ffffff"/>
                      <circle cx="1.6"  cy="2.2"  r="0.95" fill="#ffffff"/>
                    </g>
                    <!-- Plush arched dark-plum upper lash wrapping around dome with cute flicked outer wing! -->
                    <path d="M -9.8 4.2
                             C -10.2 -4.0, -5.0 -8.8, 0.6 -8.6
                             C 6.0 -8.4, 9.6 -3.8, 10.2 1.8
                             C 11.4 2.2, 12.6 2.0, 13.4 1.2
                             C 12.6 3.0, 11.2 4.0, 9.6 4.4
                             C 9.2 -0.6, 5.8 -6.0, 0.4 -6.2
                             C -4.2 -6.4, -8.2 -2.6, -8.6 4.0 Z"
                          fill="#24134a"/>
                  </g>
                  <g class="s-eye-blink" opacity="0">
                    <path d="M -8.5 1.8 Q 0 5.4, 8.8 1.6" fill="none" stroke="#241a4a" stroke-width="2.6" stroke-linecap="round"/>
                  </g>
                  <g class="s-eye-happy" opacity="0">
                    <path d="M -8.2 2.4 Q 0 -5.2, 8.6 2.0" fill="none" stroke="#241a4a" stroke-width="2.8" stroke-linecap="round"/>
                  </g>
                  <g class="s-eye-oops" opacity="0">
                    <circle cx="0" cy="-0.4" r="7.2" fill="#ffffff"/>
                    <circle cx="0" cy="-0.4" r="4.4" fill="url(#s-iris-${uid})"/>
                    <circle cx="-1.6" cy="-2.0" r="1.8" fill="#ffffff"/>
                  </g>
                </g>
              </g>
            </g>

            <!-- 4. GRACEFUL FLOWING S-CURVE PADDLING FLIPPER (exact close-up ref: white shoulder curl + sky-blue leading rim + two-tone indigo + soft pink underside!) -->
            <g class="sonar-fin" transform="translate(-4, 10)">
              <!-- Crisp soft pink-lilac underside outer rim sweeping into rounded tip -->
              <use href="#sonar-fin-shape-${uid}" fill="#f6c4f8" transform="translate(1.2, 2.2)"/>
              <!-- Pure crisp white leading-edge & upper-shoulder crescent glow -->
              <use href="#sonar-fin-shape-${uid}" fill="#ffffff" transform="translate(-2.4, -0.4)"/>
              <!-- Clipped two-tone indigo flipper body + sky-blue leading highlight + crisp trailing white fold -->
              <g clip-path="url(#sonar-fin-clip-${uid})">
                <!-- Lit royal periwinkle-indigo upper plane -->
                <rect x="-54" y="-20" width="76" height="84" fill="#4b44b4"/>
                <!-- Deep rich navy-indigo lower shaded plane curving smoothly across middle of flipper -->
                <path d="M 16 4 C 12 18, -2 24, -14 34 C -24 42, -32 50, -40 58 L 20 62 L 22 4 Z" fill="#2c2b72"/>
                <!-- Crisp sky-blue inner leading highlight ribbon along top-left edge down to tip -->
                <path d="M -2 -14
                         C 4 -4, 2 5, -8 9
                         C -22 14, -36 22, -44 37
                         C -49 46, -49 55, -45 57
                         L -41 55
                         C -43 47, -41 38, -34 29
                         C -25 18, -14 13, -3 9
                         C 5 6, 7 -3, 1 -13 Z"
                      fill="#74c8ff" opacity="0.92"/>
                <!-- Soft pink-white glowing inner rim hugging the bottom-right trailing edge -->
                <path d="M 14 6 C 16 18, 12 31, -4 41 C -16 48, -30 51, -44 56 L -44 62 L 20 62 L 20 6 Z" fill="#f9d0fa" opacity="0.88"/>
                <!-- Pure white outer right-shoulder crescent curl & top-left highlight crease -->
                <path d="M 11 4 C 15 16, 11 29, 0 38 C 9 28, 12 16, 8 4 Z" fill="#ffffff" opacity="0.92"/>
              </g>
              <!-- Delicate tapering white shoulder-fold curl smoothly blending flipper into belly -->
              <path d="M -4 -16 C 5 -7, 6 4, -5 10 C -18 15, -34 23, -44 38 C -48 45, -49 53, -45 57 C -49 52, -48 43, -43 35 C -33 20, -18 12, -5 7 C 3 3, 2 -6, -4 -16 Z"
                    fill="#ffffff" opacity="0.96"/>
            </g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, finRot: 0, tailRot: 0, fxX: -29, fxY: -24 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.sonar-root'),
        fin: host.querySelector('.sonar-fin'),
        tail: host.querySelector('.sonar-tail'),
        face: host.querySelector('.sonar-face'),
        waves: host.querySelector('.sonar-waves'),
        ledGrid: host.querySelector('.sonar-led-grid'),
        pulseLine: host.querySelector('.sonar-pulse-line'),
        eyeOpen: host.querySelector('.s-eye-open'),
        eyeBlink: host.querySelector('.s-eye-blink'),
        eyeHappy: host.querySelector('.s-eye-happy'),
        eyeOops: host.querySelector('.s-eye-oops'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      // Buoyant gentle paddle-and-glide rhythm (轻划、上浮、收鳍!) hugging bottom circular rim
      const glide = Math.sin(t * 2.1);
      let tTx = inst.mouseX * 2.4 + Math.cos(t * 1.4) * 1.6;
      let tTy = glide * 2.4;
      let tRot = inst.mouseX * 2.0 + Math.cos(t * 2.1) * 2.0;
      let tSx = 1 + Math.sin(t * 2.1 - 0.5) * 0.014 + pokeWave * 0.08;
      let tSy = 1 - Math.sin(t * 2.1 - 0.5) * 0.014 - pokeWave * 0.08;
      let tFinRot = Math.sin(t * 2.1 - 0.9) * 10;
      let tTailRot = Math.sin(t * 2.1 - 1.3) * 5.5;
      let faceX = -29 + inst.mouseX * 2.4;
      let faceY = -24 + inst.mouseY * 1.5;

      if (st === 'thinking') {
        tTy = -3.6 + Math.sin(t * 1.8) * 2.4;
        tRot = -3.6 + Math.sin(t * 1.6) * 1.6;
        tFinRot = -8 + Math.sin(t * 2.4) * 6;
        tTailRot = Math.sin(t * 2.4) * 4.5;
      } else if (st === 'coding') {
        tTy = Math.sin(t * 4.2) * 2.8 - 2.0;
        tRot = Math.cos(t * 4.2) * 2.4;
        tFinRot = Math.sin(t * 7.0) * 13;
        tTailRot = Math.sin(t * 7.0 - 0.8) * 8.0;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.0));
        tTy = -hop * 9.0 - 1.5;
        tRot = -3.6 + hop * 6.2;
        tFinRot = -14 + hop * 18;
        tTailRot = Math.sin(t * 10) * 9.5;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 32) * 3.4;
        tTx = sh;
        tRot = 4.2 + sh * 0.75;
        tFinRot = -16;
        tTailRot = -9 + sh * 1.5;
      }

      const k = Math.min(1, dt * 12);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.finRot += (tFinRot - s.finRot) * k; s.tailRot += (tTailRot - s.tailRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.0) > 3.86);
      const ledOp = (st === 'coding' || st === 'thinking') ? (0.55 + 0.45 * Math.sin(t * 14)) : (0.75 + 0.25 * Math.sin(t * 3));

      // Subtle active Sonar pulse arcs radiating ahead of Sonar's visor into upper sky (NO bubbles!)
      const rate = (st === 'coding' || st === 'done') ? 1.35 : (st === 'thinking' ? 1.0 : 0.6);
      const waves = [];
      const numWaves = (st === 'idle') ? 2 : 3;
      for (let i = 0; i < numWaves; i++) {
        const phase = (t * rate + i / numWaves) % 1;
        const rad = 18 + phase * 46;
        const op = Math.sin(phase * Math.PI) * (st === 'idle' ? 0.48 : 0.82);
        const col = (st === 'oops') ? '#f86e7c' : (i % 2 === 0 ? '#3ef2ff' : '#f86e7c');
        const sw = (3.4 - phase * 1.2).toFixed(2);
        const cx = 48 + s.tx * 0.5, cy = 82 + s.ty * 0.5;
        const a1 = Math.PI * 1.04, a2 = Math.PI * 1.58;
        const x1 = cx + Math.cos(a1) * rad, y1 = cy + Math.sin(a1) * rad;
        const x2 = cx + Math.cos(a2) * rad, y2 = cy + Math.sin(a2) * rad;
        waves.push({ d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rad.toFixed(1)} ${rad.toFixed(1)} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`, col, sw, opacity: op.toFixed(2) });
      }

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(108 + s.tx).toFixed(2)}, ${(137 + s.ty).toFixed(2)}) rotate(${(-3 + s.rot).toFixed(2)}) scale(${(s.sx * 1.21).toFixed(3)}, ${(s.sy * 1.21).toFixed(3)})`);
        r.fin.setAttribute('transform', `translate(-4, 10) rotate(${s.finRot.toFixed(2)})`);
        r.tail.setAttribute('transform', `translate(68, -22) rotate(${s.tailRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        const arcs = effectNodes(r.waves, numWaves === 2 ? SONAR_TWO_ARCS : SONAR_THREE_ARCS);
        for (let i = 0; i < numWaves; i++) {
          const arc = arcs[i];
          arc.setAttribute('d', waves[i].d);
          arc.setAttribute('stroke', waves[i].col);
          arc.setAttribute('stroke-width', waves[i].sw);
          arc.setAttribute('opacity', waves[i].opacity);
        }
        r.ledGrid.setAttribute('opacity', ledOp.toFixed(2));
        r.pulseLine.setAttribute('opacity', ledOp.toFixed(2));
        r.eyeOpen.setAttribute('opacity',  (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyeBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity',  st === 'oops' ? '1' : '0');
      }
    },
  },
  {
    id: 'snap',
    no: '#10',
    clientAvatarIndex: 10,
    name: 'Snap · 复古相机',
    sub: '深藏蓝渐变 · 无黑边立体阴影奶白机身 · 多层深邃金属蓝眸镜头 · 珊瑚红快门',
    refUri: '',
    copy: {
      idle:     '大镜头水汪汪眨眼，随时准备抓拍灵感',
      thinking: '镜头缓缓变焦，寻找最佳构图角度…',
      coding:   '咔嚓咔嚓连拍！珊瑚快门高频出片',
      done:     '闪光灯一亮，完美定格最佳瞬间！',
      oops:     '哎呀手抖失焦！马上重新对焦稳住',
    },
    bubble: {
      idle:     '看镜头～随时帮你定格好点子',
      thinking: '滋滋对焦中…这帧构图还能更绝',
      coding:   '咔嚓！咔嚓！素材全套连拍完毕',
      done:     '成片超惊艳，快来看看这一帧 ✨',
      oops:     '镜头起雾啦，擦一下立刻继续！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.12" y1="0.04" x2="0.88" y2="0.96">
            <stop offset="0%" stop-color="#2f4c8c"/>
            <stop offset="52%" stop-color="#4568ab"/>
            <stop offset="100%" stop-color="#6c92c8"/>
          </linearGradient>
          <linearGradient id="body-${uid}" x1="0.12" y1="0.05" x2="0.92" y2="0.95">
            <stop offset="0%" stop-color="#fef7f2"/>
            <stop offset="68%" stop-color="#fceee8"/>
            <stop offset="100%" stop-color="#f4d6ca"/>
          </linearGradient>
          <linearGradient id="snap-upper-${uid}" x1="0" y1="0" x2="1" y2="0.3">
            <stop offset="0%" stop-color="#faebe3"/>
            <stop offset="78%" stop-color="#f5e1d8"/>
            <stop offset="100%" stop-color="#edd0c5"/>
          </linearGradient>
          <!-- Rich high-contrast cylindrical metal shading (feet) -->
          <linearGradient id="metal-h-${uid}" x1="0" y1="0.18" x2="1" y2="0.82">
            <stop offset="0%" stop-color="#7c6d7e"/>
            <stop offset="28%" stop-color="#efe5ea"/>
            <stop offset="44%" stop-color="#fcf7f9"/>
            <stop offset="66%" stop-color="#b9a9b7"/>
            <stop offset="100%" stop-color="#6b5d6f"/>
          </linearGradient>
          <!-- Dedicated deeper cool-pewter metallic gradient for left shutter base (pixel-matched to ref!) -->
          <linearGradient id="snap-collar-${uid}" x1="0" y1="0.15" x2="1" y2="0.85">
            <stop offset="0%" stop-color="#9e8d9a"/>
            <stop offset="20%" stop-color="#ebdadd"/>
            <stop offset="34%" stop-color="#c3b1bc"/>
            <stop offset="56%" stop-color="#948193"/>
            <stop offset="82%" stop-color="#857384"/>
            <stop offset="100%" stop-color="#6f5e70"/>
          </linearGradient>
          <!-- Dedicated deeper cool-pewter metallic gradient for right mode dial (pixel-matched to ref!) -->
          <linearGradient id="snap-dial-${uid}" x1="0" y1="0.15" x2="1" y2="0.85">
            <stop offset="0%" stop-color="#6d5d6f"/>
            <stop offset="28%" stop-color="#968394"/>
            <stop offset="44%" stop-color="#d8c6cd"/>
            <stop offset="62%" stop-color="#917e90"/>
            <stop offset="100%" stop-color="#665668"/>
          </linearGradient>
          <linearGradient id="metal-${uid}" x1="0.18" y1="0.02" x2="0.82" y2="0.98">
            <stop offset="0%" stop-color="#f8eff2"/>
            <stop offset="42%" stop-color="#b8a8b7"/>
            <stop offset="100%" stop-color="#65576b"/>
          </linearGradient>
          <!-- Prism 3D side wall deep cool slate-plum -->
          <linearGradient id="prism-side-${uid}" x1="0.15" y1="0.0" x2="0.85" y2="1.0">
            <stop offset="0%" stop-color="#87788a"/>
            <stop offset="55%" stop-color="#6f6174"/>
            <stop offset="100%" stop-color="#5c5062"/>
          </linearGradient>
          <!-- Lens bezel 3-step depth: dark outer plum-slate -> bright silver bevel -> deep inner barrel -->
          <linearGradient id="bezel-dark-${uid}" x1="0.2" y1="0.0" x2="0.82" y2="1.0">
            <stop offset="0%" stop-color="#7b6d80"/>
            <stop offset="48%" stop-color="#64576a"/>
            <stop offset="100%" stop-color="#4e4356"/>
          </linearGradient>
          <linearGradient id="bezel-silver-${uid}" x1="0.18" y1="0.04" x2="0.84" y2="0.96">
            <stop offset="0%" stop-color="#fffbfd"/>
            <stop offset="32%" stop-color="#ebe0e7"/>
            <stop offset="72%" stop-color="#bbaab8"/>
            <stop offset="100%" stop-color="#968597"/>
          </linearGradient>
          <linearGradient id="bezel-in-${uid}" x1="0.15" y1="0.08" x2="0.85" y2="0.92">
            <stop offset="0%" stop-color="#564c66"/>
            <stop offset="45%" stop-color="#6a5e7a"/>
            <stop offset="85%" stop-color="#8b7d97"/>
            <stop offset="100%" stop-color="#cbbcc8"/>
          </linearGradient>
          <linearGradient id="lens-${uid}" x1="0.45" y1="0.0" x2="0.55" y2="1.0">
            <stop offset="0%" stop-color="#2260b4"/>
            <stop offset="42%" stop-color="#49b4f6"/>
            <stop offset="74%" stop-color="#7ee0fc"/>
            <stop offset="100%" stop-color="#cef8ff"/>
          </linearGradient>
          <linearGradient id="iris-${uid}" x1="0.4" y1="0.0" x2="0.6" y2="1.0">
            <stop offset="0%" stop-color="#173876"/>
            <stop offset="55%" stop-color="#1c5290"/>
            <stop offset="100%" stop-color="#2d9de0"/>
          </linearGradient>
          <linearGradient id="shutter-${uid}" x1="0.22" y1="0.04" x2="0.78" y2="0.96">
            <stop offset="0%" stop-color="#ff785c"/>
            <stop offset="46%" stop-color="#fa442c"/>
            <stop offset="82%" stop-color="#cf261b"/>
            <stop offset="100%" stop-color="#9e1915"/>
          </linearGradient>
          <linearGradient id="strap-${uid}" x1="0.18" y1="0.0" x2="0.85" y2="1.0">
            <stop offset="0%" stop-color="#763c42"/>
            <stop offset="52%" stop-color="#522328"/>
            <stop offset="100%" stop-color="#2d1216"/>
          </linearGradient>
          <clipPath id="snap-body-clip-${uid}">
            <path d="M -56 -49
                     L -31 -49
                     C -26 -62, -21 -76, -13 -81.5
                     C -6 -85.2, 13 -85.2, 22 -80.5
                     C 28 -76.5, 32 -62, 36 -49
                     L 56 -49
                     C 67 -49, 73 -41, 72.5 -29
                     L 66.5 39
                     C 65.5 49.5, 58 55.5, 46 55.5
                     L -55 55.5
                     C -67 55.5, -73.5 48, -73.5 36
                     L -73.5 -31
                     C -73.5 -42, -67 -49, -56 -49 Z"/>
          </clipPath>
          <clipPath id="snap-glass-clip-${uid}"><circle cx="-10.4" cy="3.0" r="35.4"/></clipPath>
          <clipPath id="snap-left-${uid}"><rect x="-105" y="-105" width="108" height="210"/></clipPath>
          <clipPath id="snap-right-${uid}"><rect x="-4" y="-105" width="112" height="210"/></clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <g class="snap-root" transform="translate(93.5, 139.0) rotate(8) scale(1.12)">
            <!-- TWO STUBBY TAPERED SILVER-CREAM TRIPOD FEET (WITH BODY CONTACT SHADOWS) -->
            <path d="M -42 53 L -22 53 L -28 74.5 C -30.5 79.0, -47.5 79.2, -50.5 73.5 Z"
                  transform="translate(-2.4, 0.2)" fill="#35e4ff"/>
            <path d="M 31 53 L 51 53 L 53.5 67.0 C 53.5 71.5, 38.5 72.0, 35.0 67.5 Z"
                  transform="translate(2.3, 0.2)" fill="#fb6354"/>
            <g class="snap-feet">
              <path d="M -42 53 L -22 53 L -28 74.5 C -30.5 79.0, -47.5 79.2, -50.5 73.5 Z" fill="url(#metal-h-${uid})"/>
              <path d="M -41 55 L -35 55 L -41.5 73 C -43.5 75, -46 74, -46 72 Z" fill="#ffffff" opacity="0.62"/>
              <path d="M -42.5 53 L -22 53 L -23.5 59.5 L -44.2 59.5 Z" fill="#685a6c" opacity="0.48"/>
              <path d="M 31 53 L 51 53 L 53.5 67.0 C 53.5 71.5, 38.5 72.0, 35.0 67.5 Z" fill="url(#metal-h-${uid})"/>
              <path d="M 38.5 55 L 44.5 55 L 45.5 66.5 C 44.5 68.5, 41 68.5, 40 66.5 Z" fill="#ffffff" opacity="0.56"/>
              <path d="M 31 53 L 51 53 L 52 59 L 32.2 59 Z" fill="#685a6c" opacity="0.48"/>
            </g>

            <!-- TOP HOTSHOE NUB (TOP-RIGHT OF VIEWFINDER, RICH METALLIC DEPTH) -->
            <path d="M 2 -83 L 4 -90 C 6 -92.5, 19 -92.5, 22 -89.5 L 25 -81 Z"
                  transform="translate(2.2, 0.2)" fill="#fb6354"/>
            <path d="M 2 -83 L 4 -90 C 6 -92.5, 19 -92.5, 22 -89.5 L 25 -81 Z" fill="url(#metal-${uid})"/>
            <path d="M 5 -89.8 C 9 -91.6, 16 -91.6, 20 -89.4 L 19 -86.2 C 14 -87.4, 8 -87.4, 5 -86.6 Z" fill="#fbf4f6" opacity="0.90"/>
            <path d="M 3 -84.2 L 23.5 -83.2 L 24.5 -80.5 L 2.2 -81.5 Z" fill="#5e5163" opacity="0.52"/>

            <!-- CORAL-RED DOME SHUTTER BUTTON + COOL PEWTER METALLIC COLLAR (1:1 REF DEPTH) -->
            <g class="snap-shutter">
              <ellipse cx="-44.2" cy="-64.2" rx="11.6" ry="7.3" transform="translate(-2.4, -0.4)" fill="#35e4ff"/>
              <path d="M -60 -55.0 C -60 -58.6, -30 -58.6, -30 -55.0 L -29 -47 L -61 -47 Z"
                    transform="translate(-2.4, -0.3)" fill="#35e4ff"/>
              <!-- Red dome with deep lower shadow -->
              <ellipse cx="-44.2" cy="-64.2" rx="11.6" ry="7.3" fill="url(#shutter-${uid})"/>
              <ellipse cx="-48.2" cy="-67.0" rx="3.5" ry="1.8" transform="rotate(-14 -48.2 -67.0)" fill="#ffffff" opacity="0.95"/>
              <!-- Deeper cool-pewter metallic collar (matches ref #948193 / #857384!) -->
              <path d="M -60 -55.0 C -60 -58.6, -30 -58.6, -30 -55.0 L -29 -47 L -61 -47 Z" fill="url(#snap-collar-${uid})"/>
              <!-- Deep occlusion shadow cast by red button onto top of collar -->
              <ellipse cx="-44.2" cy="-57.1" rx="11.4" ry="1.9" fill="#574859" opacity="0.62"/>
              <!-- Tight left-center specular glint (does not wash out the pewter body!) -->
              <ellipse cx="-51.2" cy="-55.8" rx="4.6" ry="1.4" fill="#fff7f9" opacity="0.88"/>
              <!-- Darker lower pewter band + base contact shadow against cream body -->
              <path d="M -60.6 -51.4 L -29.4 -51.4 L -29 -46.8 L -61 -46.8 Z" fill="#6d5d6f" opacity="0.65"/>
            </g>

            <!-- TOP-RIGHT COOL PEWTER MODE DIAL (1:1 REF DEPTH) -->
            <g>
              <path d="M 36 -56 C 36 -63, 66 -63, 66 -56 L 67 -46 L 35 -46 Z"
                    transform="translate(2.4, 0.2)" fill="#fb6354"/>
              <path d="M 36 -56 C 36 -63, 66 -63, 66 -56 L 67 -46 L 35 -46 Z" fill="url(#snap-dial-${uid})"/>
              <!-- Tight dome specular glint at top-center only -->
              <ellipse cx="49.5" cy="-59.2" rx="4.4" ry="1.6" fill="#fff8fa" opacity="0.90"/>
              <!-- Deep lower pewter cylindrical shadow band (matches ref #8c7c88 -> #948692!) -->
              <path d="M 35.4 -54.5 Q 51 -53.4, 66.6 -54.5 L 67 -46 L 35 -46 Z" fill="#6b5b6e" opacity="0.72"/>
            </g>

            <!-- LEFT METALLIC HALF-DOME STRAP LUG -->
            <ellipse cx="-73.5" cy="-15" rx="9.2" ry="11.2" transform="translate(-2.4, 0.0)" fill="#35e4ff"/>
            <ellipse cx="-73.5" cy="-15" rx="9.2" ry="11.2" fill="url(#metal-${uid})"/>
            <ellipse cx="-76.0" cy="-19.5" rx="3.5" ry="2.2" transform="rotate(-22 -76.0 -19.5)" fill="#ffffff" opacity="0.78"/>
            <path d="M -73.5 -25 C -76 -18, -76 -10, -73.5 -4 L -70 -5 L -70 -24 Z" fill="#5d4f60" opacity="0.35"/>

            <!-- RIGHT CHUNKY CURVED LEATHER STRAP RIBBON (SWINGS FROM EYELET!) -->
            <g class="snap-strap">
              <path d="M 69 -11
                       C 77 -10, 84 -3, 88 9
                       C 93.5 21, 95.5 34, 91.5 45
                       C 86.5 56, 72 62, 50 58.5
                       L 49 49.0
                       C 66 51.5, 76.5 46.5, 79.5 37.5
                       C 82 28.5, 80.5 16.5, 75.5 6.5
                       C 73 1.5, 70 -3, 67.5 -6 Z"
                    transform="translate(2.4, 0.4)" fill="#fb6354"/>
              <path d="M 69 -11
                       C 77 -10, 84 -3, 88 9
                       C 93.5 21, 95.5 34, 91.5 45
                       C 86.5 56, 72 62, 50 58.5
                       L 49 49.0
                       C 66 51.5, 76.5 46.5, 79.5 37.5
                       C 82 28.5, 80.5 16.5, 75.5 6.5
                       C 73 1.5, 70 -3, 67.5 -6 Z"
                    fill="url(#strap-${uid})"/>
              <!-- Deeper underside shadow where strap tucks beneath camera -->
              <path d="M 85 45 C 80 54, 68 59.5, 50 58.5 L 49 49.5 C 63 51, 73 48, 78 41 Z" fill="#240e12" opacity="0.58"/>
            </g>

            <!-- MAIN RETRO CREAM BODY + INTEGRATED VIEWFINDER PRISM (100% LINELESS!) -->
            <path d="M -56 -49 L -31 -49 C -26 -62, -21 -76, -13 -81.5 C -6 -85.2, 13 -85.2, 22 -80.5 C 28 -76.5, 32 -62, 36 -49 L 56 -49 C 67 -49, 73 -41, 72.5 -29 L 66.5 39 C 65.5 49.5, 58 55.5, 46 55.5 L -55 55.5 C -67 55.5, -73.5 48, -73.5 36 L -73.5 -31 C -73.5 -42, -67 -49, -56 -49 Z"
                  transform="translate(-2.5, 0.2)" fill="#35e4ff" clip-path="url(#snap-left-${uid})"/>
            <path d="M 12 -84 C 24 -83, 35 -77, 40 -68 L 43 -49 L 56 -49 C 67 -49, 73 -41, 72.5 -29 L 66.5 39 C 65.5 49.5, 58 55.5, 46 55.5 L 0 55.5 L 0 -84 Z"
                  transform="translate(2.5, 0.4)" fill="#fb6354" clip-path="url(#snap-right-${uid})"/>
            <!-- 3D Prism Right Side Wall (deep cool slate-plum bevel!) -->
            <path d="M 14 -83.2 C 24 -82.2, 34 -76.5, 38.5 -67 L 43 -48 L 28 -48 L 14 -83.2 Z" fill="url(#prism-side-${uid})"/>
            <!-- Cream Body Shell -->
            <path d="M -56 -49
                     L -31 -49
                     C -26 -62, -21 -76, -13 -81.5
                     C -6 -85.2, 13 -85.2, 22 -80.5
                     C 28 -76.5, 32 -62, 36 -49
                     L 56 -49
                     C 67 -49, 73 -41, 72.5 -29
                     L 66.5 39
                     C 65.5 49.5, 58 55.5, 46 55.5
                     L -55 55.5
                     C -67 55.5, -73.5 48, -73.5 36
                     L -73.5 -31
                     C -73.5 -42, -67 -49, -56 -49 Z"
                  fill="url(#body-${uid})"/>
            <g clip-path="url(#snap-body-clip-${uid})">
              <rect x="-80" y="-88" width="160" height="64" fill="url(#snap-upper-${uid})" opacity="0.65"/>
              <!-- Crisp 3D warm shading along right wall & bottom belly -->
              <path d="M 52 -49 L 76 -49 L 76 58 L 44 58 C 54 46, 58 20, 59 -15 C 60 -34, 57 -44, 52 -49 Z" fill="#eabcb0" opacity="0.50"/>
              <path d="M -75 45 L 75 45 L 75 60 L -75 60 Z" fill="#e8bfb3" opacity="0.44"/>
              <!-- Subtle cast shadow around right eyelet protrusion -->
              <ellipse cx="64.5" cy="-6.5" rx="11" ry="13.5" fill="#b89da4" opacity="0.40"/>
            </g>
            <!-- Recessed Metallic Trapezoid Viewfinder Plate (with subtle inner depth bevel!) -->
            <path d="M -20.5 -51.5 C -23.5 -51.5, -24.5 -54.5, -23 -58 L -16.5 -72 C -14.8 -75.5, -11.5 -77, -7.5 -77 L 10.5 -77 C 14.5 -77, 17.8 -75.2, 19.2 -71.5 L 24.5 -57.5 C 25.8 -54.2, 24.5 -51.5, 21.5 -51.5 Z"
                  fill="#a693a2"/>
            <path d="M -20.5 -51.5 C -23.5 -51.5, -24.5 -54.5, -23 -58 L -16.5 -72 C -14.8 -75.5, -11.5 -77, -7.5 -77 L 10.5 -77 L 10 -74.2 L -7 -74.2 C -10.5 -74.2, -13 -73, -14.5 -70 L -20.5 -56.5 C -21.5 -54.5, -21 -52.5, -19.5 -51.5 Z"
                  fill="#8c7a8a" opacity="0.52"/>

            <!-- RIGHT METALLIC DONUT EYELET RING (WITH DEEP SHADOW & HOLE) -->
            <g class="snap-eyelet">
              <ellipse cx="69.5" cy="-9.0" rx="10.2" ry="12.0" transform="translate(2.3, 0.2)" fill="#fb6354"/>
              <ellipse cx="69.5" cy="-9.0" rx="10.2" ry="12.0" fill="url(#metal-${uid})"/>
              <ellipse cx="68.6" cy="-10.2" rx="7.6" ry="9.2" fill="#ece2e7" opacity="0.68"/>
              <ellipse cx="69.8" cy="-9.0" rx="6.3" ry="7.6" fill="#cfc1ca"/>
              <ellipse cx="70.4" cy="-9.0" rx="4.5" ry="5.6" fill="#3a2c35"/>
              <path d="M 69.5 -10.5 C 74.5 -9.5, 79 -4, 82 3 L 73 6.5 C 71.2 0.5, 68.8 -4.5, 68.2 -9.0 Z" fill="#522328"/>
            </g>

            <!-- GIANT HERO MULTI-LAYER BLUE LENS (BOLD DARK OUTER RING + BRIGHT SILVER RIM + DEEP INNER BARREL!) -->
            <g class="snap-lens">
              <!-- Soft cast shadow onto cream body -->
              <circle cx="-6.2" cy="5.0" r="51.2" fill="#a88b94" opacity="0.42"/>
              <!-- 1. Bold dark plum-slate outer bezel rim (crisp lens silhouette against cream body!) -->
              <circle cx="-8.4" cy="2.2" r="50.4" fill="url(#bezel-dark-${uid})"/>
              <!-- 2. Bright gleaming silver-white bevel ring -->
              <circle cx="-8.6" cy="2.2" r="46.4" fill="url(#bezel-silver-${uid})"/>
              <!-- 3. Deep cool-plum inner recessed barrel ring -->
              <circle cx="-9.2" cy="2.4" r="42.2" fill="url(#bezel-in-${uid})"/>
              <!-- 4. Deep midnight-navy optical recess -->
              <circle cx="-10.2" cy="2.8" r="37.8" fill="#0c1b3e"/>
              <!-- 5. Luminous sky-to-ice-cyan outer lens glass -->
              <circle cx="-10.4" cy="3.0" r="35.4" fill="url(#lens-${uid})"/>
              <!-- Soft bright pale-cyan lower-right curved glass sheen -->
              <path d="M 15.2 13.0 A 29 29 0 0 1 -7.5 30.2" fill="none" stroke="#e9fcff" stroke-width="4.4" stroke-linecap="round" opacity="0.82"/>

              <g clip-path="url(#snap-glass-clip-${uid})">
                <g class="snap-pupil">
                  <circle cx="-10.2" cy="0.0" r="23.2" fill="url(#iris-${uid})"/>
                  <circle cx="-10.2" cy="-0.2" r="10.5" fill="#0c1d40"/>
                  <!-- Big tilted oval catchlight upper-left -->
                  <ellipse cx="-19.5" cy="-13.1" rx="7.8" ry="6.2" transform="rotate(-36 -19.5 -13.1)" fill="#ffffff"/>
                  <!-- Small round dot catchlight right below-right of oval -->
                  <circle cx="-12.7" cy="-5.1" r="2.1" fill="#ffffff"/>
                  <!-- Iconic 4-point star sparkle upper-right -->
                  <g class="snap-star" transform="translate(3.4, -19.2)">
                    <path d="M 0 -8.2 C 0.5 -2.6, 2.2 -0.6, 7.2 0 C 2.2 0.6, 0.5 2.6, 0 8.2 C -0.5 2.6, -2.2 0.6, -7.2 0 C -2.2 -0.6, -0.5 -2.6, 0 -8.2 Z" fill="#ffffff"/>
                  </g>
                </g>
              </g>
              <path class="snap-happy" opacity="0" d="M -28 4 Q -10.4 -14, 7.2 4" fill="none" stroke="#ffffff" stroke-width="5.0" stroke-linecap="round"/>
              <g class="snap-oops" opacity="0">
                <circle cx="-10.4" cy="3.0" r="34.0" fill="#fc5263" opacity="0.24"/>
                <path d="M -21 -8 L 0.2 13.2 M 0.2 -8 L -21 13.2" fill="none" stroke="#ffffff" stroke-width="5.2" stroke-linecap="round"/>
                <circle cx="-10.4" cy="2.6" r="24.5" fill="none" stroke="#ff8b96" stroke-width="2.4" stroke-dasharray="6 5"/>
              </g>
            </g>

            <!-- SHUTTER FLASH BURST -->
            <g class="snap-flash" opacity="0" transform="translate(-10.4, 3.0)">
              <circle cx="0" cy="0" r="52" fill="#fffdf0" opacity="0.62"/>
              <path d="M 0 -62 L 9.5 -13.5 L 62 0 L 9.5 13.5 L 0 62 L -9.5 13.5 L -62 0 L -9.5 -13.5 Z" fill="#ffffff" opacity="0.94"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 8, sx: 1, sy: 1, shutY: 0, pupX: 0, pupY: 0, pupScale: 1, strapRot: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.snap-root'),
        shutter: host.querySelector('.snap-shutter'),
        strap: host.querySelector('.snap-strap'),
        pupil: host.querySelector('.snap-pupil'),
        star: host.querySelector('.snap-star'),
        happy: host.querySelector('.snap-happy'),
        oops: host.querySelector('.snap-oops'),
        flash: host.querySelector('.snap-flash'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.5;
      let tTy = Math.sin(t * 2.5) * 2.0;
      let tRot = 8 + inst.mouseX * 2.8 + Math.sin(t * 1.9) * 1.4;
      let tSx = 1 + Math.sin(t * 2.5 - 0.5) * 0.014 + pw * 0.09;
      let tSy = 1 - Math.sin(t * 2.5 - 0.5) * 0.014 - pw * 0.09;
      let tShutY = poke > 0.45 ? 4.8 : 0;
      let tPupX = inst.mouseX * 4.8;
      let tPupY = inst.mouseY * 3.8;
      let tPupScale = 1 + Math.sin(t * 2.1) * 0.035;
      let tStrap = Math.sin(t * 2.6) * 4.5;
      let flashOp = poke > 0.72 ? (poke - 0.72) * 3.0 : 0;

      if (st === 'thinking') {
        tRot = 8.0 + Math.sin(t * 1.4) * 0.9;
        tPupScale = 0.80 + Math.sin(t * 3.6) * 0.18;
        tPupX = Math.sin(t * 1.9) * 5.5;
        tPupY = -1.8 + Math.cos(t * 1.9) * 1.8;
        tStrap = Math.sin(t * 1.8) * 4.0;
      } else if (st === 'coding') {
        const beat = (t * 2.6) % 1;
        const click = beat < 0.18 ? 1 : 0;
        tShutY = click * 5.2;
        tTy = click * 2.6;
        tSx = 1 + click * 0.045; tSy = 1 - click * 0.045;
        flashOp = beat < 0.12 ? 0.72 : 0;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.2));
        tTy = -hop * 7.5;
        tRot = 5 + Math.sin(t * 5.2) * 3.5;
        flashOp = 0.20 + 0.25 * Math.max(0, Math.sin(t * 6));
      } else if (st === 'oops') {
        tTx = Math.sin(t * 26) * 3.4;
        tRot = 13 + Math.sin(t * 20) * 4.5;
        tPupScale = 0.62;
        tShutY = -2.5;
      }

      const k = Math.min(1, dt * 12);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.shutY += (tShutY - s.shutY) * k;
      s.pupX += (tPupX - s.pupX) * k; s.pupY += (tPupY - s.pupY) * k;
      s.pupScale += (tPupScale - s.pupScale) * k;
      s.strapRot += (tStrap - s.strapRot) * k;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(93.5 + s.tx).toFixed(2)}, ${(139.0 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.12).toFixed(3)}, ${(s.sy * 1.12).toFixed(3)})`);
        r.shutter.setAttribute('transform', `translate(0, ${s.shutY.toFixed(2)})`);
        r.strap.setAttribute('transform', `rotate(${s.strapRot.toFixed(2)} 70 -9)`);
        r.pupil.setAttribute('transform', `translate(${(-10.2 + s.pupX).toFixed(2)}, ${(-0.2 + s.pupY).toFixed(2)}) scale(${s.pupScale.toFixed(3)}) translate(10.2, 0.2)`);
        r.pupil.setAttribute('opacity', (st === 'done' || st === 'oops') ? '0.20' : '1');
        r.happy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.oops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.flash.setAttribute('opacity', Math.min(1, flashOp).toFixed(2));
        if (st === 'thinking') {
          const br = 28 + Math.sin(t * 3.6) * 6.0;
          const arm = 15.5;
          const cx = 82 + s.pupX * 0.6, cy = 142 + s.pupY * 0.6;
          const op = (0.86 + 0.14 * Math.abs(Math.sin(t * 3.6))).toFixed(2);
          const d = `M ${(cx - br).toFixed(1)} ${(cy - br + arm).toFixed(1)} L ${(cx - br).toFixed(1)} ${(cy - br).toFixed(1)} L ${(cx - br + arm).toFixed(1)} ${(cy - br).toFixed(1)} `
                  + `M ${(cx + br - arm).toFixed(1)} ${(cy - br).toFixed(1)} L ${(cx + br).toFixed(1)} ${(cy - br).toFixed(1)} L ${(cx + br).toFixed(1)} ${(cy - br + arm).toFixed(1)} `
                  + `M ${(cx - br).toFixed(1)} ${(cy + br - arm).toFixed(1)} L ${(cx - br).toFixed(1)} ${(cy + br).toFixed(1)} L ${(cx - br + arm).toFixed(1)} ${(cy + br).toFixed(1)} `
                  + `M ${(cx + br - arm).toFixed(1)} ${(cy + br).toFixed(1)} L ${(cx + br).toFixed(1)} ${(cy + br).toFixed(1)} L ${(cx + br).toFixed(1)} ${(cy + br - arm).toFixed(1)}`;
          const fx = effectNodes(r.fx, `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
            <path stroke="#18274c" stroke-width="11.8" opacity="0.82"/>
            <path stroke="#ffe23b" stroke-width="7.4"/>
          </g>`);
          fx[0].setAttribute('opacity', op);
          fx[0].children[0].setAttribute('d', d);
          fx[0].children[1].setAttribute('d', d);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'dex',
    no: '#11',
    clientAvatarIndex: 11,
    name: 'Dex · 电脑伙伴',
    sub: '天蓝底 · 白壳深蓝屏 · 冰蓝发光眼 · 左蓝右红光',
    refUri: '',
    copy: {
      idle:     '第一行代码随时待命',
      thinking: '正在推演最优算法…',
      coding:   '终端全速编译运行中…',
      done:     'Build Passed! 零报错',
      oops:     '捕获到 1 个异常，定位中',
    },
    bubble: {
      idle:     '今天写点什么好玩的？',
      thinking: '等我算完这几个分支…',
      coding:   'npm run dev 跑起来了！',
      done:     '全部跑通，稳得一批 ✨',
      oops:     '报错别慌，陪你一行行找',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#9cc2ef"/>
            <stop offset="55%" stop-color="#7faef8"/>
            <stop offset="100%" stop-color="#6c9dfc"/>
          </linearGradient>
          <linearGradient id="shell-${uid}" x1="0.1" y1="0" x2="0.95" y2="1">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="65%" stop-color="#edf0fe"/>
            <stop offset="100%" stop-color="#dce0f7"/>
          </linearGradient>
          <linearGradient id="side-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#6d92d6"/>
            <stop offset="100%" stop-color="#486eb5"/>
          </linearGradient>
          <linearGradient id="screen-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#2b2e45"/>
            <stop offset="100%" stop-color="#1c1e2e"/>
          </linearGradient>
          <filter id="glow-${uid}" x="-35%" y="-35%" width="170%" height="170%">
            <feGaussianBlur stdDeviation="2.6" result="b"/>
            <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="scrclip-${uid}"><rect x="-42" y="-36" width="88" height="68" rx="12"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>
          <circle cx="102" cy="96" r="78" fill="#d8ebff" opacity="0.24"/>
          <g class="fx-layer"></g>

          <ellipse class="dex-shadow" cx="100" cy="176" rx="68" ry="11" fill="#3a63b8" opacity="0.34"/>

          <g class="dex-root" transform="translate(100, 168)">
            <g class="dex-base">
              <path d="M -78 -24 L -56 -24 L -56 2 L -75 2 Z" fill="url(#side-${uid})"/>
              <path d="M -56 -24 L 68 -24 C 74 -24, 77 -20, 77 -14 L 77 -4 C 77 1, 73 4, 67 4 L -56 4 Z" fill="url(#shell-${uid})"/>
              <path d="M -73 3 L 68 3" stroke="#8ad9ff" stroke-width="3" stroke-linecap="round" opacity="0.8"/>
              <path d="M -77 -22 L -75 1" stroke="#7ce4ff" stroke-width="3.2" stroke-linecap="round"/>
              <path d="M 76 -21 L 76 -2" stroke="#fc5263" stroke-width="3.4" stroke-linecap="round"/>
              <rect x="-42" y="-15" width="46" height="8" rx="3.5" fill="#1f2030"/>
              <rect x="-26" y="-13" width="14" height="4" rx="1.5" fill="#3a405e"/>
              <circle cx="48" cy="-11" r="7.5" fill="#cfd6ec"/>
              <circle class="dex-led" cx="48" cy="-11" r="4.2" fill="#62e6fe"/>
            </g>

            <g class="dex-head" transform="translate(0, -24)">
              <rect x="-74" y="-3" width="148" height="5" rx="2" fill="#5e80c2" opacity="0.55"/>
              <path d="M -74 -2 L -60 -100 C -58 -108, -51 -112, -43 -112 L -52 -2 Z" fill="url(#side-${uid})"/>
              <path d="M -74 -2 L -56 -2 L -46 -112 L -58 -104 Z" fill="url(#side-${uid})"/>
              <path d="M -56 -2 L -48 -102 C -47 -109, -41 -113, -34 -113 L 54 -113 C 62 -113, 68 -107, 69 -99 L 76 -2 Z"
                    fill="url(#shell-${uid})"/>
              <path d="M -73 -4 L -60 -99 C -58 -107, -51 -111, -42 -112"
                    fill="none" stroke="#7ce4ff" stroke-width="4.0" stroke-linecap="round"/>
              <path d="M -28 -113 L 54 -113 C 62 -113, 68 -107, 69 -99 L 76 -3"
                    fill="none" stroke="#fc5263" stroke-width="4.2" stroke-linecap="round"/>

              <g class="dex-bezel" transform="translate(10, -58)">
                <rect x="-47" y="-41" width="98" height="78" rx="16" fill="#cad6f6"/>
                <rect x="-44" y="-38" width="92" height="72" rx="13" fill="url(#screen-${uid})"/>
                <path d="M -40 -36 L 38 -36" stroke="#8fd5ff" stroke-width="2.2" stroke-linecap="round" opacity="0.65"/>

                <g clip-path="url(#scrclip-${uid})">
                  <path d="M 8 -38 L 46 -38 L 46 6 L -6 -38 Z" fill="#89b8ff" opacity="0.11"/>
                  <rect class="dex-screen-tint" x="-44" y="-38" width="92" height="72" fill="#fc5263" opacity="0"/>

                  <g class="dex-face" filter="url(#glow-${uid})">
                    <g class="eyes-open">
                      <g class="eye-l" transform="translate(-17, -1)">
                        <path d="M -13 -6 C -5 -5, 4 -1, 10 3 C 6 8, -5 8, -12 3 C -15 0, -15 -5, -13 -6 Z" fill="#c2f0ff"/>
                      </g>
                      <g class="eye-r" transform="translate(21, -1)">
                        <path d="M 13 -6 C 5 -5, -4 -1, -10 3 C -6 8, 5 8, 12 3 C 15 0, 15 -5, 13 -6 Z" fill="#c2f0ff"/>
                      </g>
                    </g>
                    <g class="eyes-happy" opacity="0">
                      <path d="M -29 2 Q -17 -12, -5 2" fill="none" stroke="#c2f0ff" stroke-width="5.2" stroke-linecap="round"/>
                      <path d="M 9 2 Q 21 -12, 33 2" fill="none" stroke="#c2f0ff" stroke-width="5.2" stroke-linecap="round"/>
                    </g>
                    <g class="eyes-oops" opacity="0">
                      <path d="M -25 -9 L -9 7 M -9 -9 L -25 7" stroke="#ff7a84" stroke-width="4.6" stroke-linecap="round"/>
                      <path d="M 13 -9 L 29 7 M 29 -9 L 13 7" stroke="#ff7a84" stroke-width="4.6" stroke-linecap="round"/>
                    </g>
                    <g class="dex-screen-fx"></g>
                  </g>
                </g>
              </g>
            </g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { sx: 1, sy: 1, rot: 0, headY: -24, headRot: 0, tx: 0, ty: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.dex-root'),
        head: host.querySelector('.dex-head'),
        bezel: host.querySelector('.dex-bezel'),
        face: host.querySelector('.dex-face'),
        eyeL: host.querySelector('.eye-l'),
        eyeR: host.querySelector('.eye-r'),
        eyesOpen: host.querySelector('.eyes-open'),
        eyesHappy: host.querySelector('.eyes-happy'),
        eyesOops: host.querySelector('.eyes-oops'),
        led: host.querySelector('.dex-led'),
        tint: host.querySelector('.dex-screen-tint'),
        scrFx: host.querySelector('.dex-screen-fx'),
        shadow: host.querySelector('.dex-shadow'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tSx = 1 + Math.sin(t * 2.4) * 0.016 + pokeWave * 0.12;
      let tSy = 1 - Math.sin(t * 2.4) * 0.016 - pokeWave * 0.12;
      let tRot = inst.mouseX * 3.2;
      let tHeadRot = inst.mouseX * 3.5 + Math.sin(t * 1.5) * 1.4;
      let tHeadY = -24 + Math.sin(t * 2.4) * 1.6;
      let tTx = inst.mouseX * 3.5;
      let tTy = 0;
      let faceX = inst.mouseX * 7.5;
      let faceY = inst.mouseY * 4.5;
      let ledCol = '#62e6fe';
      let tintOp = 0;

      if (st === 'thinking') {
        tHeadRot = -6.5 + Math.sin(t * 2.0) * 2.0;
        tHeadY = -26 + Math.sin(t * 2.4) * 2.2;
        faceX = 5 + Math.sin(t * 1.8) * 3;
        faceY = -4;
        ledCol = '#fdde43';
      } else if (st === 'coding') {
        const beat = Math.sin(t * 16);
        tHeadY = -24 + beat * 2.4;
        tHeadRot = Math.sin(t * 8) * 2.4;
        tSy = 1 + beat * 0.028;
        tSx = 1 - beat * 0.022;
        faceY = -5 + beat * 1.2;
        ledCol = (Math.sin(t * 18) > 0) ? '#62e6fe' : '#72df7b';
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 6.4));
        tTy = -hop * 12;
        tHeadY = -24 - hop * 4;
        tSy = 1 + (hop - 0.4) * 0.08;
        tSx = 1 - (hop - 0.4) * 0.06;
        ledCol = '#fc5263';
      } else if (st === 'oops') {
        const shake = Math.sin(t * 38) * 5.5;
        tTx = shake;
        tHeadRot = shake * 1.1;
        ledCol = (Math.sin(t * 24) > 0) ? '#ff4343' : '#551a22';
        tintOp = 0.16 + Math.abs(Math.sin(t * 14)) * 0.12;
      }

      const k = Math.min(1, dt * 12);
      s.sx += (tSx - s.sx) * k;
      s.sy += (tSy - s.sy) * k;
      s.rot += (tRot - s.rot) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.headY += (tHeadY - s.headY) * k;
      s.tx += (tTx - s.tx) * k;
      s.ty += (tTy - s.ty) * k;
      s.fxX += (faceX - s.fxX) * k;
      s.fxY += (faceY - s.fxY) * k;

      const blink = (st !== 'done' && st !== 'oops' && (t % 3.9) > 3.76) ? 0.14 : 1;
      const squint = st === 'coding' ? 0.68 : (st === 'thinking' ? 0.82 : 1);

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(168 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, ${s.headY.toFixed(2)}) rotate(${s.headRot.toFixed(2)})`);
        r.bezel.setAttribute('transform', `translate(${(10 + inst.mouseX * 2.4).toFixed(2)}, ${(-58 + inst.mouseY * 1.6).toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeL.setAttribute('transform', `translate(-17, -1) scale(1, ${(blink * squint).toFixed(3)})`);
        r.eyeR.setAttribute('transform', `translate(21, -1) scale(1, ${(blink * squint).toFixed(3)})`);
        r.eyesOpen.setAttribute('opacity', (st === 'done' || st === 'oops') ? '0' : '1');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.led.setAttribute('fill', ledCol);
        r.tint.setAttribute('opacity', tintOp.toFixed(2));
        r.shadow.setAttribute('rx', (68 + s.ty * 0.8).toFixed(1));

        if (st === 'thinking') {
          const p = Math.floor(t * 5) % 3;
          const dots = effectNodes(r.scrFx, '<circle cx="-12" cy="20"/><circle cx="2" cy="20"/><circle cx="16" cy="20"/>');
          for (let i = 0; i < 3; i++) {
            dots[i].setAttribute('r', i === p ? '4.2' : '2.8');
            dots[i].setAttribute('fill', i === p ? '#fc5263' : '#7ce4ff');
            dots[i].setAttribute('opacity', i === p ? '1' : '0.65');
          }
          const by = 22 + Math.sin(t * 4.5) * 4;
          const fx = effectNodes(r.fx, `<circle cx="152" r="5" fill="#ffffff" opacity="0.85"/><circle cx="166" r="3.5" fill="#fc5263"/>`);
          fx[0].setAttribute('cy', by.toFixed(1));
          fx[1].setAttribute('cy', (by - 8).toFixed(1));
        } else if (st === 'coding') {
          const w1 = 22 + Math.sin(t * 12) * 14;
          const w2 = 30 + Math.cos(t * 14) * 16;
          const cur = (Math.floor(t * 8) % 2 === 0) ? 1 : 0.2;
          const scrFx = effectNodes(r.scrFx, `
            <rect x="-32" y="14" height="4" rx="2" fill="#62e6fe" opacity="0.9"/>
            <rect x="-32" y="22" height="4" rx="2" fill="#fc5263" opacity="0.9"/>
            <rect y="21" width="4" height="6" rx="1" fill="#ffffff"/>`);
          scrFx[0].setAttribute('width', w1.toFixed(1));
          scrFx[1].setAttribute('width', w2.toFixed(1));
          scrFx[2].setAttribute('x', (-29 + w2).toFixed(1));
          scrFx[2].setAttribute('opacity', cur);
          clearEffect(r.fx);
        } else if (st === 'done') {
          effectNodes(r.scrFx, `<path d="M -8 18 Q 2 25, 12 18" fill="none" stroke="#7ce4ff" stroke-width="3.2" stroke-linecap="round"/>`);
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#fc5263" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#ffffff" stroke="#2e6cf6" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(158, 36) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(38, 42) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else if (st === 'oops') {
          effectNodes(r.scrFx, `<rect x="-20" y="16" width="44" height="5" rx="2.5" fill="#ff6a76" opacity="0.85"/>`);
          const jy = Math.sin(t * 28) * 2;
          const fx = effectNodes(r.fx, `<text x="150" fill="#fc5263" font-size="24" font-weight="900" font-family="ui-monospace,monospace">!</text>`);
          fx[0].setAttribute('y', (42 + jy).toFixed(1));
        } else {
          clearEffect(r.scrFx);
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'tiko',
    no: '#12',
    clientAvatarIndex: 12,
    name: 'Tiko · 幽灵伙伴',
    sub: '暮紫渐变 · 圆球头小幽灵 · 结扣红围巾 · 大圆手快敲',
    refUri: '',
    copy: {
      idle:     '圆滚滚飘在键盘上方待命',
      thinking: '微微侧飘，琢磨灵感中…',
      coding:   '大圆手交替快敲，轻轻左右漂浮',
      done:     '轻盈起跳，任务全部搞定！',
      oops:     '哎呀一抖！轻轻稳住浮姿',
    },
    bubble: {
      idle:     '哒哒哒，随时一起写点好玩的',
      thinking: '嘘…让我飘着想个巧办法',
      coding:   '哒哒哒哒！飞速敲完这一段',
      done:     '搞定啦，快来看看效果 ✨',
      oops:     '差点吓飞，已经稳住了！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.08" y1="0" x2="0.92" y2="1">
            <stop offset="0%" stop-color="#a78ec0"/>
            <stop offset="50%" stop-color="#7c6aa2"/>
            <stop offset="100%" stop-color="#564882"/>
          </linearGradient>
          <linearGradient id="white-${uid}" x1="0.18" y1="0.08" x2="0.82" y2="0.95">
            <stop offset="0%" stop-color="#fcfaff"/>
            <stop offset="68%" stop-color="#f5effd"/>
            <stop offset="100%" stop-color="#ece3fa"/>
          </linearGradient>
          <linearGradient id="scarf-${uid}" x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stop-color="#f74a50"/>
            <stop offset="60%" stop-color="#ea3840"/>
            <stop offset="100%" stop-color="#cc2431"/>
          </linearGradient>
          <linearGradient id="scarfsh-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#c6222f"/>
            <stop offset="100%" stop-color="#9e1827"/>
          </linearGradient>
          <radialGradient id="iris-${uid}" cx="50%" cy="62%" r="55%">
            <stop offset="0%" stop-color="#695396"/>
            <stop offset="65%" stop-color="#3e2d62"/>
            <stop offset="100%" stop-color="#2c1f48"/>
          </radialGradient>
          <linearGradient id="kb-edge-${uid}" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="#76c2ff"/>
            <stop offset="54%" stop-color="#a5a2e6"/>
            <stop offset="100%" stop-color="#ff6e82"/>
          </linearGradient>

          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>

          <!-- MASTER SPHERICAL ROUND HEAD CLIP -->
          <ellipse id="tiko-head-shape-${uid}" cx="0" cy="0" rx="44.5" ry="43.5"/>
          <clipPath id="tiko-head-clip-${uid}">
            <use href="#tiko-head-shape-${uid}"/>
          </clipPath>

          <!-- MASTER LOWER CLOUD-BELLY + COMPACT GRACEFUL S-CURVE RIGHT TAIL CLIP (tucked so Tiko sits dead-center!) -->
          <path id="tiko-body-shape-${uid}"
                d="M -46 -13
                   C -66 -4, -75 11, -74 25
                   C -72 39, -58 47, -42 48
                   C -26 49, -18 52, -7 51
                   C 8 50, 22 44, 35 40
                   C 46 37, 53 29, 57 22
                   C 60 17, 62 15, 63 16
                   C 60 10, 54 8, 48 10
                   C 42 12, 38 6, 33 -4
                   L -46 -13 Z"/>
          <clipPath id="tiko-body-clip-${uid}">
            <use href="#tiko-body-shape-${uid}"/>
          </clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- 1. SLEEK GLOWING FLOATING KEYBOARD BAR -->
          <g class="tiko-kb" transform="translate(100, 174)">
            <rect x="-64" y="-6" width="128" height="12" rx="6" fill="#463f6d" stroke="url(#kb-edge-${uid})" stroke-width="2.4"/>
            <rect x="-54" y="-3" width="16" height="4" rx="2" fill="#9cd8ff" opacity="0.92"/>
            <rect x="-34" y="-3" width="16" height="4" rx="2" fill="#b4bef5" opacity="0.88"/>
            <rect x="-14" y="-3" width="28" height="4" rx="2" fill="#d4caf8" opacity="0.88"/>
            <rect x="18"  y="-3" width="16" height="4" rx="2" fill="#f79aa8" opacity="0.92"/>
            <rect x="38"  y="-3" width="16" height="4" rx="2" fill="#ff6b7c" opacity="0.96"/>
            <g class="kb-sparks"></g>
          </g>

          <!-- 2. UNIFIED FLOATING GHOST ROOT dead-centered at (107, 118) -->
          <g class="tiko-root" transform="translate(107, 118)">
            <!-- 2A. PLUMP CLOUD-BELLY LOWER BODY + COMPACT S-CURVE RIGHT TAIL -->
            <g class="tiko-lower">
              <g clip-path="url(#tiko-body-clip-${uid})">
                <rect x="-82" y="-18" width="156" height="76" fill="url(#white-${uid})"/>
                <path d="M -62 46
                         C -62 30, -45 22, -31 28
                         C -20 33, -15 41, -4 41
                         C 8 41, 18 28, 32 25
                         C 44 23, 52 16, 64 15
                         L 66 56 L -74 56 Z"
                      fill="#bdb6e0"/>
                <path d="M -46 -14 C -68 -4, -77 11, -76 26 L -71 25 C -71 12, -62 -1, -43 -10 Z"
                      fill="#5cb8ff"/>
              </g>
            </g>

            <!-- 2B. BIG PERFECTLY ROUND SPHERICAL WHITE HEAD (3-ellipse exact crescent rim: ZERO gap, ZERO step!) -->
            <g class="tiko-head" transform="translate(-6, -47)">
              <g clip-path="url(#tiko-head-clip-${uid})">
                <ellipse cx="0" cy="0" rx="46" ry="45" fill="#5cb8ff"/>
                <ellipse cx="9" cy="-1.5" rx="46" ry="46" fill="#f64a52"/>
                <ellipse cx="-0.3" cy="2.8" rx="41.3" ry="41.2" fill="url(#white-${uid})"/>
              </g>

              <g class="tiko-face">
                <g class="t-eye-normal">
                  <path d="M -34 8 C -22 9, -11 16, -6 31 C -18 32, -29 22, -34 8 Z" fill="url(#iris-${uid})"/>
                  <circle cx="-16.5" cy="21" r="3.4" fill="#ffffff"/>
                  <circle cx="-19.5" cy="25.2" r="1.35" fill="#ffffff"/>
                  <path d="M 34 8 C 22 9, 11 16, 6 31 C 18 32, 29 22, 34 8 Z" fill="url(#iris-${uid})"/>
                  <circle cx="16.5" cy="21" r="3.4" fill="#ffffff"/>
                  <circle cx="19.5" cy="25.2" r="1.35" fill="#ffffff"/>
                </g>
                <g class="t-eye-blink" opacity="0">
                  <path d="M -31 19 Q -19 25, -8 21" fill="none" stroke="#2c1f48" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 8 21 Q 19 25, 31 19"   fill="none" stroke="#2c1f48" stroke-width="3.6" stroke-linecap="round"/>
                </g>
                <g class="t-eye-happy" opacity="0">
                  <path d="M -30 24 Q -19 11, -8 24" fill="none" stroke="#2c1f48" stroke-width="4.0" stroke-linecap="round"/>
                  <path d="M 8 24 Q 19 11, 30 24"   fill="none" stroke="#2c1f48" stroke-width="4.0" stroke-linecap="round"/>
                </g>
                <g class="t-eye-oops" opacity="0">
                  <circle cx="-18" cy="20" r="8.8" fill="url(#iris-${uid})"/>
                  <circle cx="-16" cy="18" r="3.2" fill="#ffffff"/>
                  <circle cx="18"  cy="20" r="8.8" fill="url(#iris-${uid})"/>
                  <circle cx="20"  cy="18" r="3.2" fill="#ffffff"/>
                </g>
              </g>
            </g>

            <!-- 2C. PLUSH CORAL-RED SCARF WRAP + CHUNKY CENTER KNOT + FLOWING RIGHT RIBBON -->
            <g class="tiko-scarf">
              <g class="tiko-scarf-tail" transform="translate(-9, 3)">
                <path d="M 5 3 C 11 14, 18 21, 27 21 C 34 20, 40 16, 46 17 C 37 11, 24 9, 10 -1 Z" fill="url(#scarfsh-${uid})"/>
                <path d="M 6 -3 C 17 3, 28 1, 38 5 C 45 8, 49 13, 50 19 C 41 16, 32 21, 22 19 C 15 17, 10 11, 4 3 Z" fill="url(#scarf-${uid})"/>
              </g>
              <path d="M -45 -22
                       C -42 -11, -26 -2, -9 -1
                       C 10 -1, 28 -11, 33 -27
                       C 40 -22, 43 -13, 39 -4
                       C 34 6, 16 11, -7 10
                       C -29 9, -46 0, -49 -10
                       C -51 -15, -49 -20, -45 -22 Z"
                    fill="url(#scarf-${uid})"/>
              <path d="M -39 -12 C -24 -2, -6 0, 26 -11" fill="none" stroke="#ba1d2b" stroke-width="2.6" stroke-linecap="round" opacity="0.45"/>
              <g class="tiko-knot" transform="translate(-9, 3)">
                <ellipse cx="0" cy="0" rx="9.5" ry="8.8" fill="url(#scarf-${uid})"/>
                <path d="M -4 -8 C -1 -3, -1 3, -4 8" fill="none" stroke="#b91d2b" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/>
                <path d="M -8 5 C -4 9, 4 9, 8 4"      fill="none" stroke="#a61826" stroke-width="2.0" stroke-linecap="round" opacity="0.65"/>
              </g>
            </g>

            <!-- 2D. NIMBLE PORCELAIN NUB-HANDS -->
            <g class="tiko-hand-l" transform="translate(-34, 42)">
              <ellipse cx="0" cy="0" rx="11" ry="9.5" transform="rotate(-10)" fill="#fbf6ff" stroke="#85c8ff" stroke-width="2.2"/>
            </g>
            <g class="tiko-hand-r" transform="translate(34, 40)">
              <ellipse cx="0" cy="0" rx="11" ry="9.5" transform="rotate(10)" fill="#fbf6ff" stroke="#f57888" stroke-width="2.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, headRot: 0, tailRot: 0, kbY: 0, hlY: 0, hrY: 0, hlRot: 0, hrRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.tiko-root'),
        head: host.querySelector('.tiko-head'),
        kb: host.querySelector('.tiko-kb'),
        kbSparks: host.querySelector('.kb-sparks'),
        scarfTail: host.querySelector('.tiko-scarf-tail'),
        face: host.querySelector('.tiko-face'),
        handL: host.querySelector('.tiko-hand-l'),
        handR: host.querySelector('.tiko-hand-r'),
        eyeNorm: host.querySelector('.t-eye-normal'),
        eyeBlink: host.querySelector('.t-eye-blink'),
        eyeHappy: host.querySelector('.t-eye-happy'),
        eyeOops: host.querySelector('.t-eye-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.8 + Math.sin(t * 1.8) * 2.4;
      let tTy = Math.sin(t * 2.6) * 3.4;
      let tRot = inst.mouseX * 2.0 + Math.sin(t * 1.8) * 1.3;
      let tHeadRot = inst.mouseX * 2.6 + Math.sin(t * 1.8) * 1.3;
      let tSx = 1 + Math.sin(t * 2.6 - 0.5) * 0.016 + pokeWave * 0.11;
      let tSy = 1 - Math.sin(t * 2.6 - 0.5) * 0.016 - pokeWave * 0.11;
      let tTailRot = Math.sin(t * 3.8) * 6.0;
      let tKbY = Math.sin(t * 2.5) * 1.6;
      let tHlY = Math.sin(t * 8) * 3.2;
      let tHrY = -Math.sin(t * 8) * 3.2;
      let tHlRot = Math.sin(t * 8) * 5;
      let tHrRot = -Math.sin(t * 8) * 5;
      let faceX = inst.mouseX * 4.5;
      let faceY = inst.mouseY * 2.5;

      if (st === 'thinking') {
        tTx = Math.sin(t * 1.4) * 2.0;
        tTy = -5.5 + Math.sin(t * 1.8) * 2.8;
        tHeadRot = -2.2 + Math.sin(t * 1.4) * 1.2;
        tTailRot = -4.0 + Math.sin(t * 2.0) * 4.5;
        tHlY = -7.5 + Math.sin(t * 2.4) * 2.2;
        tHrY = -9.5 + Math.sin(t * 2.4 + 1.8) * 2.2;
        tHlRot = -8; tHrRot = 10;
        faceX = 3.8 + Math.sin(t * 1.5) * 1.6; faceY = -3.0;
      } else if (st === 'coding') {
        const tap = Math.sin(t * 26);
        tTx = Math.sin(t * 4.2) * 6.5;
        tTy = Math.sin(t * 8.4) * 2.0 - 1.0;
        tRot = Math.cos(t * 4.2) * 2.2;
        tHeadRot = Math.cos(t * 4.2) * 2.4;
        tHlY = tap * 8.8;
        tHrY = -tap * 8.8;
        tHlRot = tap * 12;
        tHrRot = -tap * 12;
        tKbY = Math.abs(tap) * 2.0;
        tTailRot = Math.sin(t * 10) * 9.5;
        faceX = Math.sin(t * 4.2) * 2.2;
        faceY = 2.4;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.8));
        tTx = Math.sin(t * 2.8) * 3.2;
        tTy = -hop * 10.5;
        tHeadRot = Math.sin(t * 2.8) * 3.4;
        tHlY = -13 - hop * 5;
        tHrY = -13 - hop * 5;
        tHlRot = -16; tHrRot = 16;
        tTailRot = 7 + Math.sin(t * 9.5) * 8;
        faceY = -1.8;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 34) * 4.6;
        tTx = sh;
        tTy = -4.0;
        tHeadRot = sh * 1.1;
        tHlY = -12; tHrY = -12;
        tHlRot = -18; tHrRot = 18;
        tTailRot = -10 + Math.sin(t * 24) * 7;
      }

      const k = Math.min(1, dt * 14);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.headRot += (tHeadRot - s.headRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.tailRot += (tTailRot - s.tailRot) * k;
      s.kbY += (tKbY - s.kbY) * k;
      s.hlY += (tHlY - s.hlY) * k; s.hrY += (tHrY - s.hrY) * k;
      s.hlRot += (tHlRot - s.hlRot) * k; s.hrRot += (tHrRot - s.hrRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 3.7) > 3.56);

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(107 + s.tx).toFixed(2)}, ${(118 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        r.head.setAttribute('transform', `translate(-6, -47) rotate(${s.headRot.toFixed(2)})`);
        r.kb.setAttribute('transform', `translate(100, ${(174 + s.kbY).toFixed(2)})`);
        r.scarfTail.setAttribute('transform', `translate(-9, 3) rotate(${s.tailRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.handL.setAttribute('transform', `translate(-34, ${(42 + s.hlY).toFixed(2)}) rotate(${s.hlRot.toFixed(2)})`);
        r.handR.setAttribute('transform', `translate(34, ${(40 + s.hrY).toFixed(2)}) rotate(${s.hrRot.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity',  (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyeNorm.setAttribute('transform', st === 'thinking' ? 'translate(0, 20) scale(1, 0.72) translate(0, -20)' : '');
        r.eyeBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity',  st === 'oops' ? '1' : '0');

        if (st === 'coding') {
          const sx1 = Math.sin(t * 26) > 0 ? -34 : 34;
          const col1 = Math.sin(t * 26) > 0 ? '#76c2ff' : '#ff6b7c';
          const kbSparks = effectNodes(r.kbSparks, `<circle cy="-12" r="4.5" opacity="0.92"/><circle cy="-18" r="2.2" fill="#ffffff" opacity="0.88"/>`);
          kbSparks[0].setAttribute('cx', sx1);
          kbSparks[0].setAttribute('fill', col1);
          kbSparks[1].setAttribute('cx', sx1 + 8);
        } else if (st === 'done') {
          effectNodes(r.kbSparks, `<circle cx="-20" cy="-11" r="3" fill="#76c2ff"/><circle cx="22" cy="-11" r="3" fill="#ff6b7c"/>`);
        } else if (st === 'oops') {
          effectNodes(r.kbSparks, `<path d="M -6 -11 L 0 -21 L 6 -11" fill="none" stroke="#ff6b7c" stroke-width="2.6" stroke-linecap="round"/>`);
        } else {
          clearEffect(r.kbSparks);
        }
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ff5569" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#2ac4ff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(158, 40) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(38, 44) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'inko',
    no: '#13',
    clientAvatarIndex: 13,
    name: 'Inko · 章鱼伙伴',
    sub: '暖粉紫渐变 · 白框眼镜琥珀眼 · 粉斑卷触手 · </> 代码卡',
    refUri: '',
    copy: {
      idle:     '卷着 </> 代码卡，触手各自待命中',
      thinking: '微蹙浓眉，侧触手轻卷构思架构…',
      coding:   '前触手稳托 </> 卡片，双侧触手同步开发！',
      done:     '代码卡片完美出炉，触手欢呼！',
      oops:     '卡片晃了一下！四条触手赶紧托住',
    },
    bubble: {
      idle:     '画图、写码、排卡片，交给我一起搞定',
      thinking: '嗯…这段 </> 结构还能更优雅',
      coding:   '多条触手并行输出中！',
      done:     '整套代码卡都排好啦 ✨',
      oops:     '哎呀差点手滑，稳稳接住了！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.08" y1="0.05" x2="0.92" y2="0.95">
            <stop offset="0%" stop-color="#fcf1f2"/>
            <stop offset="52%" stop-color="#fae9dc"/>
            <stop offset="100%" stop-color="#f9dbc0"/>
          </linearGradient>
          <radialGradient id="inko-head-grad-${uid}" cx="45%" cy="42%" r="60%">
            <stop offset="0%" stop-color="#8e46bc"/>
            <stop offset="60%" stop-color="#7533a2"/>
            <stop offset="100%" stop-color="#572182"/>
          </radialGradient>
          <linearGradient id="inko-tent-l-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#9148be"/>
            <stop offset="60%" stop-color="#7332a0"/>
            <stop offset="100%" stop-color="#542080"/>
          </linearGradient>
          <linearGradient id="inko-tent-r-${uid}" x1="1" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#8e45bc"/>
            <stop offset="60%" stop-color="#71309d"/>
            <stop offset="100%" stop-color="#521e7e"/>
          </linearGradient>
          <linearGradient id="inko-rim-top-${uid}" x1="0" y1="0.3" x2="1" y2="0.2">
            <stop offset="0%" stop-color="#42d0ff"/>
            <stop offset="44%" stop-color="#56c4ff"/>
            <stop offset="58%" stop-color="#f07cc8"/>
            <stop offset="80%" stop-color="#ff8b76"/>
            <stop offset="100%" stop-color="#f26a82"/>
          </linearGradient>
          <radialGradient id="inko-amber-${uid}" cx="50%" cy="62%" r="54%">
            <stop offset="0%" stop-color="#ffe768"/>
            <stop offset="48%" stop-color="#ff9b18"/>
            <stop offset="85%" stop-color="#b63e0d"/>
            <stop offset="100%" stop-color="#4e1828"/>
          </radialGradient>
          <linearGradient id="inko-tent-lit-l-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#b458e4"/>
            <stop offset="52%" stop-color="#923bc4"/>
            <stop offset="100%" stop-color="#6a259c"/>
          </linearGradient>
          <linearGradient id="inko-tent-lit-r-${uid}" x1="0.9" y1="0.05" x2="0.1" y2="0.95">
            <stop offset="0%" stop-color="#b255e2"/>
            <stop offset="52%" stop-color="#8e38c0"/>
            <stop offset="100%" stop-color="#662298"/>
          </linearGradient>
          <linearGradient id="inko-tent-dark-${uid}" x1="0.2" y1="0.1" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#612c97"/>
            <stop offset="58%" stop-color="#4b1d7d"/>
            <stop offset="100%" stop-color="#3a1264"/>
          </linearGradient>
          <linearGradient id="inko-rim-leg-l-${uid}" x1="0.05" y1="0.25" x2="0.95" y2="0.35">
            <stop offset="0%" stop-color="#5ef0ff"/>
            <stop offset="42%" stop-color="#79ecff"/>
            <stop offset="68%" stop-color="#e299ff"/>
            <stop offset="100%" stop-color="#ff72c2"/>
          </linearGradient>
          <linearGradient id="inko-rim-leg-r-${uid}" x1="0.05" y1="0.25" x2="0.95" y2="0.45">
            <stop offset="0%" stop-color="#ff76c4"/>
            <stop offset="55%" stop-color="#ff8498"/>
            <stop offset="100%" stop-color="#ff8d78"/>
          </linearGradient>
          <radialGradient id="inko-sucker-${uid}" cx="34%" cy="30%" r="68%">
            <stop offset="0%" stop-color="#ffe4f7"/>
            <stop offset="35%" stop-color="#ff96dd"/>
            <stop offset="80%" stop-color="#eb66bd"/>
            <stop offset="100%" stop-color="#c9449a"/>
          </radialGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <ellipse id="inko-head-shape-${uid}" cx="0" cy="0" rx="53" ry="49"/>
          <clipPath id="inko-head-clip-${uid}">
            <use href="#inko-head-shape-${uid}"/>
          </clipPath>
          <!-- Sleek half-hooded wise almond eye openings for Inko (zero wide-eyed stare!) -->
          <clipPath id="inko-eye-l-clip-${uid}">
            <path d="M -29.8 -1.4 C -23.2 -2.8, -14.6 -0.4, -10.0 3.8 C -13.2 8.2, -22.8 8.6, -28.0 4.8 C -29.6 3.2, -30.2 0.8, -29.8 -1.4 Z"/>
          </clipPath>
          <clipPath id="inko-eye-r-clip-${uid}">
            <path d="M 29.8 -1.4 C 23.2 -2.8, 14.6 -0.4, 10.0 3.8 C 13.2 8.2, 22.8 8.6, 28.0 4.8 C 29.6 3.2, 30.2 0.8, 29.8 -1.4 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- UNIFIED INKO ROOT anchored at (100, 108) -->
          <g class="inko-root" transform="translate(100, 130) scale(1.18)">

            <!-- 1. UPPER-LEFT ORGANIC SPIRAL-CURLED TENTACLE (high sweeping taper + big inward spiral coil, non-symmetric) -->
            <g class="inko-arm-l" transform="translate(-44, -6)">
              <!-- Clean outer-only cyan-to-pink rim arc (zero bleed into inner spiral pocket) -->
              <path d="M 10 22 C -16 26, -42 15, -43.5 -8 C -45 -31, -36 -54, -21 -59 C -11 -62, -5 -54, -8 -45" fill="none" stroke="url(#inko-rim-leg-l-${uid})" stroke-width="5.6" stroke-linecap="round"/>
              <!-- Clean bright orchid-purple outer band -->
              <path d="M 12 22 C -15 26, -42 15, -43.5 -8 C -45 -31, -36 -54, -21 -59 C -10 -62, -4 -53, -9 -43 C -12 -37, -19 -36, -22 -41 C -24 -44, -22 -48, -19 -48 C -26 -46, -29 -36, -27 -23 C -25 -9, -18 4, -8 10 C -1 14, 6 13, 12 10 Z" fill="#9d41d1"/>
              <!-- Clean deep royal-violet inner curved band & spiral curl tip -->
              <path d="M 12 22 C -8 24, -31 14, -34 -7 C -37 -27, -30 -47, -17 -50 C -11 -51, -6 -46, -9 -41 C -12 -37, -19 -36, -22 -41 C -24 -44, -22 -48, -19 -48 C -26 -46, -29 -36, -27 -23 C -25 -9, -18 4, -8 10 C -1 14, 6 13, 12 10 Z" fill="#522184"/>
              <!-- Clean flat rosy-pink oval spots seated inside deep-violet inner band -->
              <ellipse cx="-29.8" cy="-19.0" rx="2.9" ry="4.7" transform="rotate(14 -29.8 -19.0)" fill="#ff8dd4"/>
              <ellipse cx="-26.2" cy="-2.5"  rx="3.3" ry="5.1" transform="rotate(-18 -26.2 -2.5)" fill="#ff8dd4"/>
            </g>

            <!-- 2. UPPER-RIGHT LOWER PLAYFUL SPIRAL-CURLED TENTACLE (distinctly lower, wider & tighter coil, non-symmetric) -->
            <g class="inko-arm-r" transform="translate(44, 2)">
              <!-- Clean outer-only pink-to-coral rim arc (zero bleed into inner spiral pocket) -->
              <path d="M -10 22 C 16 26, 42 17, 44.5 -3 C 46.5 -22, 38 -41, 25 -42 C 16 -43, 11 -35, 13 -26" fill="none" stroke="url(#inko-rim-leg-r-${uid})" stroke-width="5.6" stroke-linecap="round"/>
              <!-- Clean bright orchid-purple outer band -->
              <path d="M -12 22 C 15 26, 42 17, 44.5 -3 C 46.5 -22, 38 -41, 25 -42 C 15 -43, 10 -33, 14 -24 C 17 -18, 24 -18, 27 -23 C 29 -26, 27 -30, 24 -29 C 30 -27, 32 -18, 28 -7 C 23 4, 14 11, 2 13 C -4 14, -8 13, -12 11 Z" fill="#9d41d1"/>
              <!-- Clean deep royal-violet inner curved band & tight spiral coil -->
              <path d="M -12 22 C 8 24, 30 16, 34 -2 C 37 -18, 31 -33, 21 -34 C 15 -34, 12 -29, 14 -24 C 17 -18, 24 -18, 27 -23 C 29 -26, 27 -30, 24 -29 C 30 -27, 32 -18, 28 -7 C 23 4, 14 11, 2 13 C -4 14, -8 13, -12 11 Z" fill="#522184"/>
              <!-- Single clean flat rosy-pink oval spot for organic left/right rhythm difference -->
              <ellipse cx="30.0" cy="-3.5" rx="3.2" ry="5.0" transform="rotate(18 30.0 -3.5)" fill="#ff8dd4"/>
            </g>

            <!-- 3. BIG ROUND AMETHYST-VIOLET OCTOPUS HEAD (centered at (0, -30) -> img (100, 78)) -->
            <g class="inko-head" transform="translate(0, -30)">
              <g clip-path="url(#inko-head-clip-${uid})">
                <!-- Exact seamless outer cyan->pink->coral gradient rim -->
                <ellipse cx="0" cy="0" rx="54" ry="50" fill="url(#inko-rim-top-${uid})"/>
                <!-- Luminous amethyst-violet dome leaving razor-smooth colorful top crescent -->
                <ellipse cx="-0.4" cy="3.8" rx="49.2" ry="46.2" fill="url(#inko-head-grad-${uid})"/>

                <!-- ROSY-ORCHID ORGANIC BLOTCHES & BROW SWOOSH ON UPPER-RIGHT CROWN! -->
                <path d="M -10 -30 C 4 -40, 26 -39, 36 -28 C 22 -34, 6 -34, -10 -30 Z" fill="#ef74d6" opacity="0.84"/>
                <path d="M 1 -16 C 1 -26, 17 -31, 27 -24 C 34 -18, 31 -7, 23 -9 C 16 -10, 14 -14, 7 -11 C 2 -9, 1 -12, 1 -16 Z" fill="#ef74d6"/>
                <ellipse cx="38" cy="-8" rx="6.5" ry="9.5" transform="rotate(-18 38 -8)" fill="#ef74d6"/>
                <path d="M -10 13 C -4 0, 12 -4, 24 0 C 12 1, 2 6, -10 13 Z" fill="#ef74d6" opacity="0.88"/>
              </g>

              <!-- CONFIDENT FACE: SHARP EYEBROWS + GOLDEN-AMBER EYES + SLEEK WHITE OVAL SPECTACLES -->
              <g class="inko-face" transform="translate(0, 24)">
                <!-- Expressive WISE, HALF-HOODED golden-amber eyes (bold winged upper lash clearly peeking above glasses!) -->
                <g class="inko-eyes">
                  <g class="i-eye-open">
                    <!-- Left sleek wise eye -->
                    <path d="M -29.8 -1.4 C -23.2 -2.8, -14.6 -0.4, -10.0 3.8 C -13.2 8.2, -22.8 8.6, -28.0 4.8 C -29.6 3.2, -30.2 0.8, -29.8 -1.4 Z" fill="#fbf7ff"/>
                    <g clip-path="url(#inko-eye-l-clip-${uid})">
                      <ellipse cx="-19.2" cy="2.8" rx="6.6" ry="6.4" fill="url(#inko-amber-${uid})"/>
                      <!-- Deep confident upper-lid shadow slicing firmly across top of iris -->
                      <path d="M -32 -5 L -8 1 L -8 4.8 C -15 1.4, -24 0.0, -32 0.8 Z" fill="#1b0b32" opacity="0.58"/>
                      <circle cx="-18.8" cy="2.8" r="2.7" fill="#18082e"/>
                      <!-- Warm golden lower crescent glow -->
                      <path d="M -23.0 5.2 C -20.6 7.4, -17.0 7.4, -15.2 5.4" fill="none" stroke="#fff08a" stroke-width="1.5" stroke-linecap="round" opacity="0.92"/>
                      <!-- Crisp focused catchlight -->
                      <circle cx="-16.4" cy="1.8" r="1.55" fill="#ffffff"/>
                      <circle cx="-21.4" cy="5.2" r="0.8" fill="#ffffff" opacity="0.9"/>
                    </g>
                    <!-- Bold winged confident upper eyeliner sitting clearly ABOVE the white spectacle rim! -->
                    <path d="M -36.5 -7.4 C -29.2 -4.8, -20.0 -3.2, -9.2 3.2 L -10.2 5.0 C -16.8 0.4, -24.2 -1.6, -30.4 -0.4 C -33.0 -2.0, -35.2 -4.6, -36.5 -7.4 Z" fill="#18082e"/>
                    <path d="M -27.8 5.0 C -22.6 8.4, -15.2 8.2, -10.4 4.6" fill="none" stroke="#361858" stroke-width="1.2" stroke-linecap="round" opacity="0.74"/>

                    <!-- Right sleek wise eye -->
                    <path d="M 29.8 -1.4 C 23.2 -2.8, 14.6 -0.4, 10.0 3.8 C 13.2 8.2, 22.8 8.6, 28.0 4.8 C 29.6 3.2, 30.2 0.8, 29.8 -1.4 Z" fill="#fbf7ff"/>
                    <g clip-path="url(#inko-eye-r-clip-${uid})">
                      <ellipse cx="19.2" cy="2.8" rx="6.6" ry="6.4" fill="url(#inko-amber-${uid})"/>
                      <path d="M 32 -5 L 8 1 L 8 4.8 C 15 1.4, 24 0.0, 32 0.8 Z" fill="#1b0b32" opacity="0.58"/>
                      <circle cx="18.8" cy="2.8" r="2.7" fill="#18082e"/>
                      <path d="M 23.0 5.2 C 20.6 7.4, 17.0 7.4, 15.2 5.4" fill="none" stroke="#fff08a" stroke-width="1.5" stroke-linecap="round" opacity="0.92"/>
                      <circle cx="21.0" cy="1.8" r="1.55" fill="#ffffff"/>
                      <circle cx="16.2" cy="5.2" r="0.8" fill="#ffffff" opacity="0.9"/>
                    </g>
                    <!-- Bold winged confident upper eyeliner sitting clearly ABOVE the white spectacle rim! -->
                    <path d="M 36.5 -7.4 C 29.2 -4.8, 20.0 -3.2, 9.2 3.2 L 10.2 5.0 C 16.8 0.4, 24.2 -1.6, 30.4 -0.4 C 33.0 -2.0, 35.2 -4.6, 36.5 -7.4 Z" fill="#18082e"/>
                    <path d="M 27.8 5.0 C 22.6 8.4, 15.2 8.2, 10.4 4.6" fill="none" stroke="#361858" stroke-width="1.2" stroke-linecap="round" opacity="0.74"/>
                  </g>
                  <g class="i-eye-blink" opacity="0">
                    <path d="M -30 3 Q -19 7.5, -9 3.5" fill="none" stroke="#1d0d36" stroke-width="3.0" stroke-linecap="round"/>
                    <path d="M 9 3.5 Q 19 7.5, 30 3"   fill="none" stroke="#1d0d36" stroke-width="3.0" stroke-linecap="round"/>
                  </g>
                  <g class="i-eye-happy" opacity="0">
                    <path d="M -29 5 Q -19 -4, -9 5" fill="none" stroke="#1d0d36" stroke-width="3.2" stroke-linecap="round"/>
                    <path d="M 9 5 Q 19 -4, 29 5"   fill="none" stroke="#1d0d36" stroke-width="3.2" stroke-linecap="round"/>
                  </g>
                  <g class="i-eye-oops" opacity="0">
                    <circle cx="-19" cy="3.2" r="6.2" fill="url(#inko-amber-${uid})"/>
                    <circle cx="-19" cy="3.2" r="2.4" fill="#1d0d36"/>
                    <circle cx="-16.8" cy="1.2" r="1.8" fill="#ffffff"/>
                    <circle cx="19" cy="3.2" r="6.2" fill="url(#inko-amber-${uid})"/>
                    <circle cx="19" cy="3.2" r="2.4" fill="#1d0d36"/>
                    <circle cx="21.2" cy="1.2" r="1.8" fill="#ffffff"/>
                  </g>
                </g>

                <!-- Sharp confident furrowed dark eyebrows lifted cleanly above glasses -->
                <path d="M -33 -17 C -22 -12, -13 -6.5, -7.5 -2.5 C -15.5 -6, -24.5 -10, -33 -17 Z" fill="#1d0d36"/>
                <path d="M 33 -17 C 22 -12, 13 -6.5, 7.5 -2.5 C 15.5 -6, 24.5 -10, 33 -17 Z" fill="#1d0d36"/>

                <!-- ICONIC WHITE-FRAMED SLEEK OVAL SPECTACLES (original clean balanced position!) -->
                <g class="inko-glasses">
                  <!-- Soft lavender under-rim shadow for crisp 3D frame depth -->
                  <g transform="translate(0, 0.8)" opacity="0.72">
                    <path d="M -32.8 3.0 L -35.6 2.2 L -39.6 -9.8" fill="none" stroke="#c7b8e6" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
                    <path d="M 32.8 3.0 L 35.6 2.2 L 39.6 -9.8"   fill="none" stroke="#c7b8e6" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
                    <ellipse cx="-19.4" cy="5.2" rx="13.6" ry="5.9" transform="rotate(9 -19.4 5.2)" fill="none" stroke="#c7b8e6" stroke-width="2.3"/>
                    <ellipse cx="19.4"  cy="5.2" rx="13.6" ry="5.9" transform="rotate(-9 19.4 5.2)" fill="none" stroke="#c7b8e6" stroke-width="2.3"/>
                    <path d="M -5.8 7.0 Q 0 4.4, 5.8 7.0" fill="none" stroke="#c7b8e6" stroke-width="2.3" stroke-linecap="round"/>
                  </g>
                  <!-- Subtle translucent lens tint + diagonal highlight gleam -->
                  <ellipse cx="-19.4" cy="5.2" rx="13.0" ry="5.3" transform="rotate(9 -19.4 5.2)" fill="#ffffff" fill-opacity="0.10"/>
                  <ellipse cx="19.4"  cy="5.2" rx="13.0" ry="5.3" transform="rotate(-9 19.4 5.2)" fill="#ffffff" fill-opacity="0.10"/>
                  <path d="M -27.2 2.8 L -23.6 7.8" stroke="#ffffff" stroke-width="1.2" stroke-linecap="round" opacity="0.38"/>
                  <path d="M 12.6 3.4 L 16.0 8.0"   stroke="#ffffff" stroke-width="1.2" stroke-linecap="round" opacity="0.38"/>
                  <!-- Pure crisp white spectacle rims, arched bridge, hinges & sleek upward temple arms -->
                  <path d="M -32.8 3.0 L -35.6 2.2 L -39.6 -9.8" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 32.8 3.0 L 35.6 2.2 L 39.6 -9.8"   fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
                  <ellipse cx="-19.4" cy="5.2" rx="13.6" ry="5.9" transform="rotate(9 -19.4 5.2)" fill="none" stroke="#ffffff" stroke-width="2.1"/>
                  <ellipse cx="19.4"  cy="5.2" rx="13.6" ry="5.9" transform="rotate(-9 19.4 5.2)" fill="none" stroke="#ffffff" stroke-width="2.1"/>
                  <path d="M -5.8 7.0 Q 0 4.4, 5.8 7.0" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round"/>
                </g>
              </g>
            </g>

            <!-- 4. FOREGROUND LINKED GROUP: </> CODE WINDOW CARD + TWO CHUNKY FRONT CURLING TENTACLES! -->
            <g class="inko-card-group" transform="translate(0, 32)">
              <!-- Broad plush lower tentacles in matching 4-color graphic palette -->
              <g class="inko-lower-flow">
                <path d="M -68 -2 C -70 24, -44 42, -10 42 C 12 42, 26 32, 30 20 L -32 8 Z" fill="url(#inko-rim-leg-l-${uid})" transform="translate(-1.8, 1.4)"/>
                <path d="M -68 -2 C -70 24, -44 42, -10 42 C 12 42, 26 32, 30 20 L -32 8 Z" fill="#9d41d1"/>
                <path d="M 68 -2 C 70 24, 44 42, 10 42 C -12 42, -26 32, -30 20 L 32 8 Z" fill="url(#inko-rim-leg-r-${uid})" transform="translate(1.8, 1.4)"/>
                <path d="M 68 -2 C 70 24, 44 42, 10 42 C -12 42, -26 32, -30 20 L 32 8 Z" fill="#9d41d1"/>
                <!-- Clean deep royal-violet cast shadow directly beneath the </> card -->
                <path d="M -52 12 C -42 30, -18 34, 0 34 C 18 34, 42 30, 52 12 L 38 14 C 24 25, -24 25, -38 14 Z" fill="#522184"/>
              </g>
              <!-- Right foreground chunky tentacle cradling bottom-right of card (4 clean graphic colors!) -->
              <g class="inko-leg-r" transform="translate(39, 8)">
                <path d="M -34 18 C -20 34, 16 36, 34 16 C 48 0, 44 -22, 24 -28 C 8 -33, -4 -21, -2 -7 C 0 1, 9 4, 14 0 C 15 10, -12 20, -34 18 Z"
                      fill="url(#inko-rim-leg-r-${uid})" transform="translate(2.2, -1.8)"/>
                <path d="M -34 18 C -20 34, 16 36, 34 16 C 48 0, 44 -22, 24 -28 C 8 -33, -4 -21, -2 -7 C 0 1, 9 4, 14 0 C 15 10, -12 20, -34 18 Z"
                      fill="#9d41d1"/>
                <path d="M 14 0 C 9 4, 0 1, -1 -6 C -2 -17, 11 -22, 22 -14 C 32 -6, 31 10, 19 20 C 6 29, -14 27, -34 18 C -12 21, 14 12, 14 0 Z"
                      fill="#522184"/>
                <ellipse cx="17.5" cy="4.0"  rx="4.4" ry="6.5" transform="rotate(14 17.5 4.0)" fill="#ff8dd4"/>
                <ellipse cx="10.0" cy="16.5" rx="4.8" ry="7.1" transform="rotate(52 10.0 16.5)" fill="#ff8dd4"/>
              </g>

              <!-- ICONIC </> CODE WINDOW CARD (ref: x=64..132, y=124..164 -> card-local x=-34..34, y=-20..20) -->
              <g class="inko-card-body" transform="scale(1.26, 1.18)">
                <!-- Soft periwinkle 3D card edge -->
                <rect x="-35" y="-21" width="70" height="42" rx="9" fill="#d0ddf7"/>
                <rect x="-33" y="-19" width="66" height="38" rx="8" fill="#ffffff"/>
                <!-- Sky-blue window title bar + 3 crisp white dots -->
                <path d="M -33 -11 C -33 -16, -29 -19, -25 -19 L 25 -19 C 29 -19, 33 -16, 33 -11 L 33 -7 L -33 -7 Z" fill="#63b6f4"/>
                <circle cx="-22" cy="-13" r="2.2" fill="#ffffff"/>
                <circle cx="-14.5" cy="-13" r="2.2" fill="#ffffff"/>
                <circle cx="-7" cy="-13" r="2.2" fill="#ffffff"/>

                <!-- BOLD AMETHYST-VIOLET </> CODE GLYPH! -->
                <g class="inko-card-code">
                  <path d="M -9 -1 L -18 5.5 L -9 12" fill="none" stroke="#622b9e" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 3 -3 L -3 14"             fill="none" stroke="#622b9e" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 9 -1 L 18 5.5 L 9 12"     fill="none" stroke="#622b9e" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>
                </g>
                <path class="inko-card-check" d="M -9 6 L -2 12.5 L 11 -1" fill="none" stroke="#2fb878" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round" opacity="0"/>
              </g>

              <!-- Left foreground chunky spiral tentacle curling RIGHT OVER upper-left of the </> card (4 clean graphic colors!) -->
              <g class="inko-leg-l" transform="translate(-46, 8)">
                <path d="M 32 18 C 12 34, -22 34, -36 12 C -46 -4, -38 -26, -18 -32 C 0 -37, 16 -23, 14 -7 C 12 2, 2 5, -3 1 C -5 10, 12 18, 32 18 Z"
                      fill="url(#inko-rim-leg-l-${uid})" transform="translate(-2.4, -2.2)"/>
                <path d="M 32 18 C 12 34, -22 34, -36 12 C -46 -4, -38 -26, -18 -32 C 0 -37, 16 -23, 14 -7 C 12 2, 2 5, -3 1 C -5 10, 12 18, 32 18 Z"
                      fill="#9d41d1"/>
                <path d="M -3 1 C 2 5, 11 2, 12 -6 C 12 -18, -2 -23, -15 -15 C -26 -7, -26 11, -15 22 C -4 30, 14 28, 32 18 C 12 22, -4 14, -3 1 Z"
                      fill="#522184"/>
                <ellipse cx="-6.8" cy="-4.8" rx="5.1" ry="7.3" transform="rotate(36 -6.8 -4.8)" fill="#ff8dd4"/>
              </g>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { sx: 1, sy: 1, tx: 0, ty: 0, headRot: 0, armLRot: 0, armRRot: 0, cardY: 0, cardRot: 0, fxX: 0, fxY: 24 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.inko-root'),
        head: host.querySelector('.inko-head'),
        face: host.querySelector('.inko-face'),
        armL: host.querySelector('.inko-arm-l'),
        armR: host.querySelector('.inko-arm-r'),
        legL: host.querySelector('.inko-leg-l'),
        legR: host.querySelector('.inko-leg-r'),
        card: host.querySelector('.inko-card-group'),
        cardCode: host.querySelector('.inko-card-code'),
        cardCheck: host.querySelector('.inko-card-check'),
        eyeOpen: host.querySelector('.i-eye-open'),
        eyeBlink: host.querySelector('.i-eye-blink'),
        eyeHappy: host.querySelector('.i-eye-happy'),
        eyeOops: host.querySelector('.i-eye-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tSx = 1 + Math.sin(t * 2.2) * 0.016 + pokeWave * 0.10;
      let tSy = 1 - Math.sin(t * 2.2) * 0.016 - pokeWave * 0.10;
      let tTx = inst.mouseX * 3.0;
      let tTy = Math.sin(t * 2.2) * 2.2;
      let tHeadRot = inst.mouseX * 2.6 + Math.sin(t * 1.5) * 1.3;
      let tArmLRot = Math.sin(t * 2.4) * 5.0;
      let tArmRRot = Math.cos(t * 3.0) * 6.0;
      let tCardY = Math.sin(t * 2.2 + 0.6) * 1.8;
      let tCardRot = Math.sin(t * 1.7) * 1.5;
      let faceX = inst.mouseX * 3.8;
      let faceY = 24 + inst.mouseY * 2.2;

      if (st === 'thinking') {
        tHeadRot = -2.0 + Math.sin(t * 1.4) * 1.1;
        tArmLRot = 12 + Math.sin(t * 2.4) * 3.5;
        tArmRRot = -8 + Math.sin(t * 1.9) * 2.5;
        tCardY = -7.5 + Math.sin(t * 2.0) * 1.6;
        tCardRot = -6.5 + Math.sin(t * 1.7) * 2.2;
        faceX = 3.0 + Math.sin(t * 1.6) * 1.5; faceY = 22.0;
      } else if (st === 'coding') {
        tHeadRot = Math.sin(t * 5.2) * 2.2;
        tArmLRot = -6 + Math.sin(t * 9.0) * 9;
        tArmRRot = 10 + Math.sin(t * 14.0) * 12;
        tCardY = -3.8 + Math.sin(t * 8.0) * 2.2;
        tCardRot = Math.sin(t * 4.0) * 3.2;
        faceY = 25.5;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.6));
        tTy = -hop * 9.0;
        tArmLRot = -14 - hop * 10;
        tArmRRot = 14 + hop * 10;
        tCardY = -6.5 - hop * 3.2;
        tCardRot = Math.sin(t * 5.6) * 3.6;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 34) * 4.2;
        tTx = sh;
        tHeadRot = sh * 1.1;
        tArmLRot = -16 + sh * 2;
        tArmRRot = 16 + sh * 2;
        tCardRot = 9 + sh * 1.1;
      }

      const k = Math.min(1, dt * 13);
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.armLRot += (tArmLRot - s.armLRot) * k;
      s.armRRot += (tArmRRot - s.armRRot) * k;
      s.cardY += (tCardY - s.cardY) * k;
      s.cardRot += (tCardRot - s.cardRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 3.9) > 3.76);
      const codeScale = st === 'coding' ? (1 + Math.sin(t * 12) * 0.08) : 1;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(130 + s.ty).toFixed(2)}) scale(${(s.sx * 1.18).toFixed(3)}, ${(s.sy * 1.18).toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, -30) rotate(${s.headRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.armL.setAttribute('transform', `translate(-44, -6) rotate(${s.armLRot.toFixed(2)})`);
        r.armR.setAttribute('transform', `translate(44, 2) rotate(${s.armRRot.toFixed(2)})`);
        r.legL.setAttribute('transform', `translate(-46, 8) rotate(${(Math.sin(t * 2.8) * 3.0).toFixed(2)})`);
        r.legR.setAttribute('transform', `translate(39, 8) rotate(${(-Math.sin(t * 2.8 + 1) * 3.0).toFixed(2)})`);
        r.card.setAttribute('transform', `translate(0, ${(32 + s.cardY).toFixed(2)}) rotate(${s.cardRot.toFixed(2)})`);
        r.cardCode.setAttribute('opacity', st === 'done' ? '0' : '1');
        r.cardCode.setAttribute('transform', `scale(${codeScale.toFixed(3)})`);
        r.cardCheck.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOpen.setAttribute('opacity',  (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyeOpen.setAttribute('transform', st === 'thinking' ? 'translate(0, 2.8) scale(1, 0.72) translate(0, -2.8)' : '');
        r.eyeBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity',  st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ff5569" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#2ac4ff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(158, 40) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(38, 44) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'jett',
    no: '#14',
    clientAvatarIndex: 14,
    name: 'Jett · 蘑菇伙伴',
    sub: '一体钟形菇伞 · 红框猫眼墨镜 · 高领银扣插兜披风',
    refUri: '',
    copy: {
      idle:     '双手插兜，戴着猫眼墨镜巡逻中',
      thinking: '微微压低猫眼墨镜思考中…',
      coding:   '插兜晃脑，顺手写点彩蛋',
      done:     '拉下墨镜 Wink 验收完成！',
      oops:     '伞帽一抖！双手插兜稳住了',
    },
    bubble: {
      idle:     '小意思，交给我玩成彩蛋',
      thinking: '有意思，这里藏着彩蛋…',
      coding:   '注入一个小惊喜进去！',
      done:     '彩蛋埋好了，去试试 😉',
      oops:     '哈？差点翻车，稳住了',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0" y1="0" x2="0.15" y2="1">
            <stop offset="0%" stop-color="#8bbcf6"/>
            <stop offset="55%" stop-color="#a5cef9"/>
            <stop offset="100%" stop-color="#c3e0fd"/>
          </linearGradient>
          <linearGradient id="cap-${uid}" x1="0.16" y1="0.06" x2="0.86" y2="0.92">
            <stop offset="0%" stop-color="#35315c"/>
            <stop offset="58%" stop-color="#2a2648"/>
            <stop offset="100%" stop-color="#1f1c38"/>
          </linearGradient>
          <linearGradient id="under-${uid}" x1="0.08" y1="0.2" x2="0.92" y2="0.85">
            <stop offset="0%" stop-color="#0b62f8"/>
            <stop offset="68%" stop-color="#0850e4"/>
            <stop offset="100%" stop-color="#053ec4"/>
          </linearGradient>
          <linearGradient id="face-${uid}" x1="0.3" y1="0.05" x2="0.7" y2="0.98">
            <stop offset="0%" stop-color="#ffe6dd"/>
            <stop offset="72%" stop-color="#fee0d6"/>
            <stop offset="100%" stop-color="#f6ccbf"/>
          </linearGradient>
          <linearGradient id="cloak-${uid}" x1="0.06" y1="0.1" x2="0.94" y2="0.9">
            <stop offset="0%" stop-color="#2a264b"/>
            <stop offset="62%" stop-color="#282446"/>
            <stop offset="100%" stop-color="#322343"/>
          </linearGradient>
          <linearGradient id="lining-${uid}" x1="0" y1="0.2" x2="1" y2="0.8">
            <stop offset="0%" stop-color="#d62834"/>
            <stop offset="55%" stop-color="#f44246"/>
            <stop offset="100%" stop-color="#ff5a5e"/>
          </linearGradient>
          <radialGradient id="clasp-${uid}" cx="35%" cy="30%" r="70%">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="55%" stop-color="#dde5f3"/>
            <stop offset="100%" stop-color="#8f9fb8"/>
          </radialGradient>

          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>

          <!-- MASTER UNIFIED FLARED BELL CLOAK SILHOUETTE -->
          <path id="cloak-shape-${uid}"
                d="M -43 -58
                   C -29 -57, -16 -51, -8 -45
                   C 2 -51, 18 -57, 36 -58
                   C 38 -58, 38 -54, 36 -50
                   L 31 -43
                   C 44 -34, 58 -23, 58 -15
                   C 58 -7, 45 0, 12 1
                   L -20 1
                   C -45 0, -58 -7, -58 -16
                   C -58 -24, -46 -35, -36 -44
                   L -43 -54
                   C -45 -56, -45 -58, -43 -58 Z"/>
          <clipPath id="cloak-clip-${uid}">
            <use href="#cloak-shape-${uid}"/>
          </clipPath>

          <!-- MASTER UNIFIED BELL UMBRELLA CAP SILHOUETTE -->
          <path id="cap-shape-${uid}"
                d="M -81 -29
                   C -81 -52, -62 -72, -41 -83
                   C -25 -91, -12 -100, 6 -100
                   C 28 -100, 44 -86, 56 -66
                   C 67 -48, 84 -32, 85 -16
                   C 85 -9, 80 -4, 71 -5
                   C 52 -6, 26 -19, 0 -30
                   C -24 -40, -48 -46, -65 -41
                   C -74 -38, -81 -34, -81 -29 Z"/>
          <clipPath id="cap-clip-${uid}">
            <use href="#cap-shape-${uid}"/>
          </clipPath>

          <clipPath id="lensL-${uid}">
            <path d="M -39 -12 C -26 -11, -12 -7, -3 -2 C -6 9, -18 13, -29 9 C -37 6, -40 -4, -39 -12 Z"/>
          </clipPath>
          <clipPath id="lensR-${uid}">
            <path d="M 3 -2 C 12 -7, 26 -11, 39 -12 C 40 -4, 37 6, 29 9 C 18 13, 6 9, 3 -2 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- UNIFIED ROOT anchored at cloak base (98, 187) -->
          <g class="jett-root" transform="translate(98.5, 209.0) scale(1.095)">
            <!-- 1. HIGH-COLLAR FLARED BELL CLOAK (100% clip-locked, flush edges!) -->
            <g class="jett-cloak">
              <g clip-path="url(#cloak-clip-${uid})">
                <rect x="-66" y="-66" width="132" height="76" fill="url(#cloak-${uid})"/>

                <!-- Flush electric-blue left rim light -->
                <path d="M -44 -59 L -36 -44 C -47 -34, -59 -23, -59 -15 C -59 -7, -45 0, -22 1
                         L -22 -2 C -42 -4, -53 -10, -53 -16 C -53 -23, -43 -33, -31 -43 L -39 -57 Z"
                      fill="#0b5cf2"/>

                <!-- Bottom-right curled coral-red inner cape lining -->
                <path d="M 8 2 C 30 2, 54 -4, 60 -16 C 60 -21, 56 -22, 50 -20 C 37 -14, 22 -6, 6 0 Z"
                      fill="url(#lining-${uid})"/>

                <!-- Open inverted-V peach-cream stem + crisp coral-red slit piping -->
                <path d="M -8 -43 L 6 3 L -22 3 Z" fill="url(#face-${uid})"/>
                <path d="M -21 2 L -8 -43 L 5 2"
                      fill="none" stroke="#f44246" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>

                <!-- Continuous coral-red upper collar rim -->
                <path d="M -45 -58 C -29 -56, -16 -50, -8 -44 C 2 -50, 18 -56, 37 -58"
                      fill="none" stroke="#f44246" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M 36 -58 L 31 -43"
                      fill="none" stroke="#f44246" stroke-width="3.6" stroke-linecap="round"/>

                <!-- HANDS-IN-POCKETS (双手插兜) -->
                <g class="jett-pockets">
                  <path d="M -36 -18 C -37 -27, -25 -30, -21 -22 C -20 -17, -24 -13, -29 -12 C -33 -13, -36 -15, -36 -18 Z"
                        fill="#fee0d6"/>
                  <path d="M 6 -22 C 9 -30, 22 -27, 22 -18 C 22 -15, 19 -13, 14 -12 C 9 -13, 5 -17, 6 -22 Z"
                        fill="#fee0d6"/>
                </g>
              </g>

              <!-- Minimal glossy silver double-button clasp (O===O) -->
              <g class="jett-clasp">
                <rect x="-18" y="-44.6" width="20" height="3.2" rx="1.6" fill="#dce5f2"/>
                <circle cx="-17" cy="-43" r="4.8" fill="url(#clasp-${uid})"/>
                <circle cx="1"   cy="-43" r="4.8" fill="url(#clasp-${uid})"/>
              </g>
            </g>

            <!-- 2. UNIFIED HEAD GROUP (blue underside + face + cat-eye shades + seamless bell cap) -->
            <g class="jett-head" transform="translate(0, -65)">
              <!-- 2A. SMOOTH ELECTRIC ROYAL-BLUE HOLLOW UMBRELLA UNDERSIDE (100% airtight behind cap!) -->
              <g class="jett-cap-under">
                <path d="M -81 -30
                         C -79 -10, -58 0, -34 -2
                         L 30 4
                         C 54 5, 73 0, 82 -10
                         L 78 -24
                         C 48 -46, -28 -68, -76 -48
                         Z"
                      fill="url(#under-${uid})"/>
              </g>

              <!-- 2B. CHUBBY PEACH-CREAM FACE -->
              <g class="jett-face">
                <path d="M -42 -14
                         C -43 -31, 35 -31, 36 -12
                         C 37 6, 25 17, -4 19
                         C -32 17, -43 6, -42 -14 Z"
                      fill="url(#face-${uid})"/>

                <!-- Cool Eyes revealed when Jett lowers shades -->
                <g class="jett-eyes" opacity="0">
                  <g class="j-eye-peek">
                    <ellipse cx="-20" cy="-7" rx="4.4" ry="5.0" fill="#25223c"/>
                    <circle cx="-18.6" cy="-8.6" r="1.6" fill="#ffffff"/>
                    <ellipse cx="11" cy="-7" rx="4.4" ry="5.0" fill="#25223c"/>
                    <circle cx="12.4" cy="-8.6" r="1.6" fill="#ffffff"/>
                  </g>
                  <g class="j-eye-wink" opacity="0">
                    <ellipse cx="-20" cy="-7" rx="4.4" ry="5.0" fill="#25223c"/>
                    <circle cx="-18.6" cy="-8.6" r="1.6" fill="#ffffff"/>
                    <path d="M 4 -6 Q 11 -13, 18 -6" fill="none" stroke="#25223c" stroke-width="3.0" stroke-linecap="round"/>
                  </g>
                </g>

                <!-- Minimal Cute Smile -->
                <path class="jett-mouth" d="M -10 8 Q -4 14, 2 8" fill="none" stroke="#2a2648" stroke-width="2.5" stroke-linecap="round"/>

                <!-- POINTED CAT-EYE RED-FRAMED SUNGLASSES -->
                <g class="jett-shades" transform="translate(-4, -7)">
                  <path d="M -39 -12 C -26 -11, -12 -7, -3 -2 C -6 9, -18 13, -29 9 C -37 6, -40 -4, -39 -12 Z"
                        fill="#25223c"/>
                  <g clip-path="url(#lensL-${uid})">
                    <polygon class="shades-glint-l" points="-24,-15 -14,-15 -28,15 -38,15" fill="#777d9a" opacity="0.62"/>
                  </g>
                  <path d="M -39 -12 C -26 -11, -12 -7, -3 -2 C -6 9, -18 13, -29 9 C -37 6, -40 -4, -39 -12 Z"
                        fill="none" stroke="#f44246" stroke-width="3.2" stroke-linejoin="round"/>

                  <path d="M 3 -2 C 12 -7, 26 -11, 39 -12 C 40 -4, 37 6, 29 9 C 18 13, 6 9, 3 -2 Z"
                        fill="#25223c"/>
                  <g clip-path="url(#lensR-${uid})">
                    <polygon class="shades-glint-r" points="18,-15 28,-15 14,15 4,15" fill="#777d9a" opacity="0.62"/>
                  </g>
                  <path d="M 3 -2 C 12 -7, 26 -11, 39 -12 C 40 -4, 37 6, 29 9 C 18 13, 6 9, 3 -2 Z"
                        fill="none" stroke="#f44246" stroke-width="3.2" stroke-linejoin="round"/>

                  <path d="M -4 -2 Q 0 -4.8, 4 -2" fill="none" stroke="#f44246" stroke-width="3.8" stroke-linecap="round"/>
                </g>
              </g>

              <!-- 2C. SEAMLESS ONE-PIECE BELL UMBRELLA MUSHROOM CAP (100% clip-locked!) -->
              <g class="jett-cap" transform="translate(0, 0)">
                <g clip-path="url(#cap-clip-${uid})">
                  <rect x="-90" y="-108" width="184" height="114" fill="url(#cap-${uid})"/>

                  <!-- Flush electric-blue left outer rim -->
                  <path d="M -83 -28 C -83 -53, -63 -73, -41 -84 C -25 -92, -12 -101, 6 -101
                           L 6 -96 C -11 -96, -23 -87, -38 -79 C -57 -69, -75 -51, -76 -28 Z"
                        fill="#0b5cf2"/>

                  <!-- Flush coral-red right outer rim -->
                  <path d="M 14 -101 C 34 -99, 49 -84, 60 -65 C 71 -46, 87 -31, 87 -15 C 87 -8, 82 -3, 73 -3
                           L 72 -9 C 78 -9, 81 -12, 80 -17 C 79 -31, 64 -45, 53 -63 C 42 -81, 29 -94, 14 -96 Z"
                        fill="#f44246"/>

                  <!-- 3 Smooth Blush-Cream Polka Spots -->
                  <ellipse cx="-47" cy="-64" rx="9.2"  ry="6.6"  transform="rotate(-26 -47 -64)" fill="#fee0d6"/>
                  <ellipse cx="-1"  cy="-76" rx="23.0" ry="15.0" transform="rotate(-14 -1 -76)"  fill="#fee0d6"/>
                  <ellipse cx="47"  cy="-44" rx="17.8" ry="13.4" transform="rotate(24 47 -44)"   fill="#fee0d6"/>

                  <!-- ONE Continuous Smooth Coral-Red Front Brim Band -->
                  <path d="M -84 -28
                           C -77 -37, -64 -45, -45 -44
                           C -20 -42, 16 -28, 56 -11
                           C 67 -6, 78 -6, 86 -14"
                        fill="none" stroke="#f44246" stroke-width="6.2" stroke-linecap="round"/>
                </g>
              </g>
            </g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { sx: 1, sy: 1, rot: 0, tx: 0, ty: 0, headRot: 0, capY: 0, capRot: 0, shadesY: -7, shadesRot: 0, fxX: 0, fxY: 0, pockY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.jett-root'),
        head: host.querySelector('.jett-head'),
        capUnder: host.querySelector('.jett-cap-under'),
        cap: host.querySelector('.jett-cap'),
        face: host.querySelector('.jett-face'),
        shades: host.querySelector('.jett-shades'),
        pockets: host.querySelector('.jett-pockets'),
        eyes: host.querySelector('.jett-eyes'),
        eyePeek: host.querySelector('.j-eye-peek'),
        eyeWink: host.querySelector('.j-eye-wink'),
        mouth: host.querySelector('.jett-mouth'),
        glintL: host.querySelector('.shades-glint-l'),
        glintR: host.querySelector('.shades-glint-r'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tSx = 1 + Math.sin(t * 2.3) * 0.016 + pokeWave * 0.10;
      let tSy = 1 - Math.sin(t * 2.3) * 0.016 - pokeWave * 0.10;
      let tRot = inst.mouseX * 2.8 + Math.sin(t * 1.4) * 1.2;
      let tTx = inst.mouseX * 2.8;
      let tTy = Math.sin(t * 2.3) * 1.3;
      let tHeadRot = inst.mouseX * 2.6 + Math.sin(t * 1.8) * 1.4;
      let tCapY = Math.sin(t * 2.3 - 0.35) * 0.9 - pokeWave * 1.4;
      let tCapRot = Math.sin(t * 1.8) * 0.9;
      let tShadesY = -7;
      let tShadesRot = 0;
      let tPockY = Math.sin(t * 2.3 + 0.4) * 0.7;
      let faceX = inst.mouseX * 3.4;
      let faceY = inst.mouseY * 1.8;
      let mouthD = 'M -10 8 Q -4 14, 2 8';

      if (st === 'thinking') {
        tHeadRot = -5.5 + Math.sin(t * 1.7) * 1.6;
        tShadesY = 0.5;
        tShadesRot = -2.2;
        mouthD = 'M -8 9 Q -4 8.2, 1 9.5';
      } else if (st === 'coding') {
        const beat = Math.sin(t * 13);
        tCapY = beat * 1.2;
        tHeadRot = Math.sin(t * 6.5) * 2.4;
        tPockY = beat * 1.7;
        tSy = 1 + beat * 0.022;
        tSx = 1 - beat * 0.018;
        mouthD = 'M -11 7.5 Q -4 14.5, 3 7.5';
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.8));
        tTy = -hop * 7.5;
        tCapY = -hop * 1.1;
        tPockY = -hop * 1.8;
        tShadesY = 1.5;
        tShadesRot = 2.8;
        mouthD = 'M -11 7.5 Q -4 16, 3 7.5';
      } else if (st === 'oops') {
        const sh = Math.sin(t * 34) * 4.2;
        tTx = sh;
        tHeadRot = sh * 0.95;
        tCapY = -0.8 + Math.abs(Math.sin(t * 17)) * 1.2;
        tShadesY = -0.5;
        tShadesRot = 8.5;
        tPockY = -1.2;
        mouthD = 'M -8 11 Q -4 6.5, 0 11';
      }

      const k = Math.min(1, dt * 12);
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.rot += (tRot - s.rot) * k; s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.headRot += (tHeadRot - s.headRot) * k;
      s.capY += (tCapY - s.capY) * k; s.capRot += (tCapRot - s.capRot) * k;
      s.shadesY += (tShadesY - s.shadesY) * k; s.shadesRot += (tShadesRot - s.shadesRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;
      s.pockY += (tPockY - s.pockY) * k;

      const showEyes = (st === 'thinking' || st === 'done' || st === 'oops') ? '1' : '0';
      const glintShift = st === 'coding' ? Math.sin(t * 8) * 10 : Math.sin(t * 1.4) * 2.5;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(98.5 + s.tx).toFixed(2)}, ${(209.0 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.095).toFixed(3)}, ${(s.sy * 1.095).toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, -65) rotate(${s.headRot.toFixed(2)})`);
        const capXform = `translate(0, ${s.capY.toFixed(2)}) rotate(${s.capRot.toFixed(2)})`;
        r.cap.setAttribute('transform', capXform);
        r.capUnder.setAttribute('transform', capXform);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.shades.setAttribute('transform', `translate(-4, ${s.shadesY.toFixed(2)}) rotate(${s.shadesRot.toFixed(2)})`);
        r.pockets.setAttribute('transform', `translate(0, ${s.pockY.toFixed(2)})`);
        r.eyes.setAttribute('opacity', showEyes);
        r.eyePeek.setAttribute('opacity', st === 'done' ? '0' : '1');
        r.eyeWink.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mouth.setAttribute('d', mouthD);
        r.glintL.setAttribute('transform', `translate(${glintShift.toFixed(1)}, 0)`);
        r.glintR.setAttribute('transform', `translate(${glintShift.toFixed(1)}, 0)`);
      }
    },
  },
  {
    id: 'ticky',
    no: '#15',
    clientAvatarIndex: 15,
    name: 'Ticky · 双铃闹钟',
    sub: '正红珊瑚渐变 · 大天蓝表身 · 金提梁双铃 · V字指针奶凶眉',
    refUri: '',
    copy: {
      idle:     '滴答滴答准点报时，精神满满待命中',
      thinking: '指针慢半拍轻抬，认真核对时间轴…',
      coding:   '双铃高频抖动，进入全速倒计时冲刺！',
      done:     '叮铃铃大功告成！一秒都不曾耽误',
      oops:     '叮铃铃铃警报拉响！发现紧急异常',
    },
    bubble: {
      idle:     '滴答滴答，交给我绝不拖延一秒！',
      thinking: '嘀…让我算算最优的排期节奏',
      coding:   '冲刺计时中！每分钟都在稳步推进',
      done:     '叮铃铃！准时交付，漂亮收官 ✨',
      oops:     '警报响啦！快跟我一起把坑按住',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.04" y1="0.04" x2="0.96" y2="0.96">
            <stop offset="0%" stop-color="#da022b"/>
            <stop offset="52%" stop-color="#eb313e"/>
            <stop offset="100%" stop-color="#fd6050"/>
          </linearGradient>
          <linearGradient id="shell-${uid}" x1="0.14" y1="0.08" x2="0.88" y2="0.92">
            <stop offset="0%" stop-color="#64d1fe"/>
            <stop offset="48%" stop-color="#4bc1fa"/>
            <stop offset="86%" stop-color="#3bb1f2"/>
            <stop offset="100%" stop-color="#35a6eb"/>
          </linearGradient>
          <radialGradient id="shell-shade-${uid}" cx="0.54" cy="0.46" r="0.56">
            <stop offset="72%" stop-color="#35a5eb" stop-opacity="0"/>
            <stop offset="100%" stop-color="#2286d6" stop-opacity="0.34"/>
          </radialGradient>
          <linearGradient id="bell-l-${uid}" x1="0.22" y1="0.05" x2="0.72" y2="0.98">
            <stop offset="0%" stop-color="#ffe7aa"/>
            <stop offset="46%" stop-color="#fdcb83"/>
            <stop offset="82%" stop-color="#f6a463"/>
            <stop offset="100%" stop-color="#eb8f52"/>
          </linearGradient>
          <linearGradient id="bell-r-${uid}" x1="0.30" y1="0.05" x2="0.82" y2="0.98">
            <stop offset="0%" stop-color="#ffe7aa"/>
            <stop offset="46%" stop-color="#fdcb83"/>
            <stop offset="82%" stop-color="#f6a463"/>
            <stop offset="100%" stop-color="#ea8c50"/>
          </linearGradient>
          <linearGradient id="handle-g-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#ffe5a5"/>
            <stop offset="48%" stop-color="#f7bc73"/>
            <stop offset="100%" stop-color="#e38d4b"/>
          </linearGradient>
          <linearGradient id="knob-cap-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#ffe6aa"/>
            <stop offset="45%" stop-color="#f8be75"/>
            <stop offset="100%" stop-color="#e38c4c"/>
          </linearGradient>
          <linearGradient id="knob-stem-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#cc6f39"/>
            <stop offset="35%" stop-color="#eba15f"/>
            <stop offset="100%" stop-color="#e39252"/>
          </linearGradient>
          <radialGradient id="dial-${uid}" cx="50%" cy="46%" r="54%">
            <stop offset="0%" stop-color="#fffaf1"/>
            <stop offset="76%" stop-color="#fdf0e3"/>
            <stop offset="100%" stop-color="#f9e6d4"/>
          </radialGradient>
          <linearGradient id="foot-g-${uid}" x1="0.35" y1="0.05" x2="0.65" y2="0.98">
            <stop offset="0%" stop-color="#693d33"/>
            <stop offset="58%" stop-color="#4e2921"/>
            <stop offset="100%" stop-color="#351814"/>
          </linearGradient>
          <linearGradient id="iris-amber-${uid}" x1="0.5" y1="0.12" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#2b100b"/>
            <stop offset="56%" stop-color="#481c11"/>
            <stop offset="78%" stop-color="#c6511d"/>
            <stop offset="93%" stop-color="#f59134"/>
            <stop offset="100%" stop-color="#ffad44"/>
          </linearGradient>
          <linearGradient id="hub-gold-${uid}" x1="0.4" y1="0" x2="0.6" y2="1">
            <stop offset="0%" stop-color="#ffe2a6"/>
            <stop offset="60%" stop-color="#f7b76e"/>
            <stop offset="100%" stop-color="#e28f4d"/>
          </linearGradient>
          <clipPath id="tck-left-${uid}"><rect x="-110" y="-130" width="110" height="230"/></clipPath>
          <clipPath id="tck-right-${uid}"><rect x="0" y="-130" width="110" height="230"/></clipPath>
          <clipPath id="tck-mouth-clip-${uid}">
            <path d="M 0 7.4 C 2.7 7.4, 4.2 9.4, 4.2 12.2 C 4.2 15.2, 2.5 17.0, 0 17.0 C -2.5 17.0, -4.2 15.2, -4.2 12.2 C -4.2 9.4, -2.7 7.4, 0 7.4 Z"/>
          </clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- FLAT ELLIPSE GROUND SHADOW (1:1 REF) -->
          <!-- Close portrait: ground shadow and feet stay outside the composition. -->

          <g class="ticky-root" transform="translate(98.5, 141.5) scale(1.14)">
            <!-- TALL GOLDEN ARCH HANDLE WITH LEFT CYAN RIM & CREAM HIGHLIGHT -->
            <g class="ticky-handle">
              <path d="M -39.0 -78.5 C -34.5 -84.5, -31.5 -93.8, -22.5 -98.2 C -14.5 -101.8, -6.5 -102.4, 1.5 -102.4 C 9.8 -102.4, 17.8 -101.4, 25.5 -97.6 C 34.0 -93.5, 37.0 -84.0, 41.5 -78.5"
                    transform="translate(-1.4, -0.3)" clip-path="url(#tck-left-${uid})"
                    fill="none" stroke="#53f0ff" stroke-width="6.8" stroke-linecap="round"/>
              <path d="M -39.0 -78.5 C -34.5 -84.5, -31.5 -93.8, -22.5 -98.2 C -14.5 -101.8, -6.5 -102.4, 1.5 -102.4 C 9.8 -102.4, 17.8 -101.4, 25.5 -97.6 C 34.0 -93.5, 37.0 -84.0, 41.5 -78.5"
                    fill="none" stroke="url(#handle-g-${uid})" stroke-width="6.6" stroke-linecap="round"/>
              <!-- Upper highlight ribbon on arch -->
              <path d="M -29.0 -92.5 C -22.5 -99.2, -11.5 -103.8, 1.5 -103.8 C 14.0 -103.8, 25.0 -99.2, 31.5 -92.5"
                    fill="none" stroke="#fff3c9" stroke-width="2.0" stroke-linecap="round" opacity="0.88"/>
            </g>

            <!-- CENTER TOP T-KNOB / STRIKER -->
            <g class="ticky-knob">
              <rect x="-1.7" y="-70.8" width="6.0" height="12.0" rx="2.0" fill="url(#knob-stem-${uid})"/>
              <rect x="-8.0" y="-78.0" width="18.6" height="8.4" rx="4.2" fill="url(#knob-cap-${uid})"/>
              <path d="M -4.8 -76.0 L 7.4 -76.0" stroke="#fff7dc" stroke-width="2.1" stroke-linecap="round" opacity="0.92"/>
            </g>

            <!-- TWIN PLUMP GOLDEN BELLS (BEHIND BLUE SHELL, DARK CAVITIES RESTING ON TOP OF BLUE RIM!) -->
            <g class="ticky-bell-l" transform="translate(-35.2, -55.2) rotate(-23.5)">
              <!-- Cyan outer rim light hugging left curve of left bell & finial -->
              <g transform="translate(-1.3, -0.1)">
                <path d="M -27.2 1.0 C -28.8 -30.5, 28.4 -30.5, 27.0 1.0 Q 0 -2.4, -27.2 1.0 Z" fill="#54f3ff"/>
                <circle cx="-1.6" cy="-28.6" r="4.9" fill="#54f3ff"/>
              </g>
              <!-- Dark bell underside opening (peeks cleanly above the round blue bezel!) -->
              <ellipse cx="-0.2" cy="3.0" rx="25.6" ry="6.8" fill="#461e18"/>
              <!-- Plump golden dome -->
              <path d="M -27.2 1.0 C -28.8 -30.5, 28.4 -30.5, 27.0 1.0 Q 0 -2.4, -27.2 1.0 Z" fill="url(#bell-l-${uid})"/>
              <!-- Warm lower-outer shading plane -->
              <path d="M -26.2 0.4 C -24.0 -11.0, -15.8 -18.5, -7.2 -20.8 C -17.4 -12.5, -19.4 -3.2, -17.0 0.4 Z" fill="#f39c5d" opacity="0.46"/>
              <!-- Big creamy glossy highlight oval on upper-inner dome -->
              <ellipse cx="7.0" cy="-15.5" rx="8.0" ry="4.2" transform="rotate(6 7.0 -15.5)" fill="#fff8e8" opacity="0.92"/>
              <!-- Finial collar & round knob -->
              <ellipse cx="-1.6" cy="-24.0" rx="5.2" ry="2.2" fill="#e59352"/>
              <circle cx="-1.6" cy="-28.6" r="4.8" fill="url(#bell-l-${uid})"/>
              <ellipse cx="-2.6" cy="-30.2" rx="2.0" ry="1.3" fill="#fff9ea" opacity="0.92"/>
            </g>

            <g class="ticky-bell-r" transform="translate(38.0, -55.2) rotate(23.5)">
              <!-- Dark bell underside opening -->
              <ellipse cx="0.2" cy="3.0" rx="25.6" ry="6.8" fill="#461e18"/>
              <!-- Plump golden dome -->
              <path d="M -27.0 1.0 C -28.4 -30.5, 28.8 -30.5, 27.2 1.0 Q 0 -2.4, -27.0 1.0 Z" fill="url(#bell-r-${uid})"/>
              <!-- Warm lower-outer peach shading -->
              <path d="M 26.2 0.4 C 24.0 -11.0, 15.8 -18.5, 7.2 -20.8 C 17.4 -12.5, 19.4 -3.2, 17.0 0.4 Z" fill="#ef9254" opacity="0.52"/>
              <!-- Big creamy glossy highlight oval on upper-inner dome -->
              <ellipse cx="-7.0" cy="-15.5" rx="8.0" ry="4.2" transform="rotate(-6 -7.0 -15.5)" fill="#fff8e8" opacity="0.92"/>
              <!-- Finial collar & round knob -->
              <ellipse cx="1.6" cy="-24.0" rx="5.2" ry="2.2" fill="#e59352"/>
              <circle cx="1.6" cy="-28.6" r="4.8" fill="url(#bell-r-${uid})"/>
              <ellipse cx="0.6" cy="-30.2" rx="2.0" ry="1.3" fill="#fff9ea" opacity="0.92"/>
            </g>

            <!-- COMIC ROSY-WHITE VIBRATION ARCS (1:1 REF POSITION) -->
            <g class="ticky-ring-fx" opacity="0.90">
              <path d="M -65.6 -79.2 Q -73.0 -72.2, -72.8 -65.2" fill="none" stroke="#ffe4e2" stroke-width="2.1" stroke-linecap="round"/>
              <path d="M -61.8 -74.6 Q -66.5 -70.2, -66.8 -65.6" fill="none" stroke="#ffe4e2" stroke-width="1.9" stroke-linecap="round"/>
              <path d="M 64.0 -86.5 Q 71.8 -80.8, 73.0 -74.0" fill="none" stroke="#ffe4e2" stroke-width="2.1" stroke-linecap="round"/>
              <path d="M 61.5 -80.8 Q 66.2 -77.2, 67.6 -72.8" fill="none" stroke="#ffe4e2" stroke-width="1.9" stroke-linecap="round"/>
            </g>

            <!-- TWO CHUNKY ROUNDED-CAPSULE DARK BROWN FEET WITH TIGHT CYAN RIM & SPECULAR -->
            <g display="none" transform="translate(-35.0, 57.4) rotate(34)">
              <rect x="-9.4" y="-11.6" width="17.2" height="23.4" rx="8.6" fill="#56ecff" opacity="0.88"/>
              <rect x="-8.6" y="-11.8" width="17.4" height="23.8" rx="8.7" fill="url(#foot-g-${uid})"/>
              <ellipse cx="-2.4" cy="-1.6" rx="2.8" ry="5.4" fill="#a8725e" opacity="0.76"/>
            </g>
            <g display="none" transform="translate(35.8, 57.4) rotate(-34)">
              <rect x="-8.6" y="-11.8" width="17.4" height="23.8" rx="8.7" fill="url(#foot-g-${uid})"/>
              <ellipse cx="2.4" cy="-1.6" rx="2.8" ry="5.4" fill="#9c6958" opacity="0.68"/>
            </g>

            <!-- LARGE GLOSSY SKY-BLUE CLOCK BODY WITH CYAN LEFT RIM & CORAL RIGHT RIM -->
            <ellipse cx="0.5" cy="0.8" rx="65.2" ry="62.6" fill="#fa7a72" opacity="0.78" clip-path="url(#tck-right-${uid})"/>
            <ellipse cx="-0.6" cy="0.5" rx="65.0" ry="62.6" fill="url(#shell-${uid})"/>
            <ellipse cx="-0.6" cy="0.5" rx="65.0" ry="62.6" fill="url(#shell-shade-${uid})"/>
            <!-- Crisp glowing cyan crescent along left bezel (tapers cleanly above feet!) -->
            <path d="M -48.0 41.0 A 64.5 62.1 0 0 1 -46.5 -40.0" fill="none" stroke="#5cf4ff" stroke-width="3.6" stroke-linecap="round" opacity="0.90"/>
            <!-- Iconic glossy white curved pill highlight at upper-right bezel (exact 1:1 arc) -->
            <path d="M 40.5 -41.0 Q 47.0 -35.0, 51.2 -28.4" fill="none" stroke="#f2fdff" stroke-width="4.4" stroke-linecap="round" opacity="0.94"/>

            <!-- WARM CREAM CLOCK DIAL + 4 BOLD CHARCOAL HOUR DOTS -->
            <ellipse cx="-0.6" cy="-0.4" rx="50.4" ry="48.5" fill="url(#dial-${uid})"/>
            <path d="M -38.5 -30.5 A 50.0 48.0 0 0 1 37.3 -30.5" fill="none" stroke="#ebd5c1" stroke-width="1.8" opacity="0.65"/>
            <circle cx="0.5"   cy="-42.2" r="2.45" fill="#2a2527"/>
            <circle cx="43.8"  cy="-2.4"  r="2.40" fill="#2a2527"/>
            <circle cx="0.1"   cy="40.2"  r="2.55" fill="#2a2527"/>
            <circle cx="-45.2" cy="-2.4"  r="2.40" fill="#2a2527"/>

            <!-- FACE GROUP (EYES, BLUSH WITH 3 HATCHES, MOUTH, V-HANDS + GOLDEN HUB) -->
            <g class="ticky-face" transform="translate(0, 0)">
              <!-- Soft coral-pink oval blushes with 3 diagonal pale hatch lines -->
              <g>
                <ellipse cx="-32.6" cy="12.2" rx="9.4" ry="6.2" fill="#f58a7b" opacity="0.76"/>
                <path d="M -36.8 14.3 L -35.0 9.9 M -33.4 14.3 L -31.6 9.9 M -30.0 14.3 L -28.2 9.9"
                      fill="none" stroke="#ffd9c8" stroke-width="1.45" stroke-linecap="round" opacity="0.88"/>
              </g>
              <g>
                <ellipse cx="31.8" cy="12.2" rx="9.4" ry="6.2" fill="#f58a7b" opacity="0.76"/>
                <path d="M 27.6 14.3 L 29.4 9.9 M 31.0 14.3 L 32.8 9.9 M 34.4 14.3 L 36.2 9.9"
                      fill="none" stroke="#ffd9c8" stroke-width="1.45" stroke-linecap="round" opacity="0.88"/>
              </g>

              <!-- NORMAL BIG EXPRESSIVE ANIME EYES (WHITE SCLERA + AMBER-BROWN IRIS + EYELID ARCH) -->
              <g class="tck-eye-normal">
                <!-- Left eye -->
                <ellipse cx="-22.6" cy="-4.0" rx="13.4" ry="12.4" fill="#ffffff"/>
                <ellipse cx="-21.4" cy="-4.2" rx="8.9" ry="9.8" fill="url(#iris-amber-${uid})"/>
                <ellipse cx="-21.4" cy="-5.0" rx="4.3" ry="4.7" fill="#200c07"/>
                <circle cx="-22.6" cy="-9.7" r="2.45" fill="#ffffff"/>
                <circle cx="-17.2" cy="-1.7" r="1.15" fill="#ffffff"/>
                <path d="M -36.2 -0.5 C -36.6 -11.5, -29.2 -17.5, -18.0 -15.8" fill="none" stroke="#2c1d1a" stroke-width="2.0" stroke-linecap="round"/>

                <!-- Right eye -->
                <ellipse cx="22.6" cy="-4.0" rx="13.4" ry="12.4" fill="#ffffff"/>
                <ellipse cx="21.4" cy="-4.2" rx="8.9" ry="9.8" fill="url(#iris-amber-${uid})"/>
                <ellipse cx="21.4" cy="-5.0" rx="4.3" ry="4.7" fill="#200c07"/>
                <circle cx="19.5" cy="-9.4" r="2.45" fill="#ffffff"/>
                <circle cx="25.7" cy="-1.6" r="1.15" fill="#ffffff"/>
                <path d="M 36.2 -0.5 C 36.6 -11.5, 29.2 -17.5, 18.0 -15.8" fill="none" stroke="#2c1d1a" stroke-width="2.0" stroke-linecap="round"/>
              </g>
              <g class="tck-eye-blink" opacity="0">
                <path d="M -31.5 -3.0 Q -22.5 3.5, -13.5 -3.0" fill="none" stroke="#281610" stroke-width="3.4" stroke-linecap="round"/>
                <path d="M 13.5 -3.0 Q 22.5 3.5, 31.5 -3.0" fill="none" stroke="#281610" stroke-width="3.4" stroke-linecap="round"/>
              </g>
              <g class="tck-eye-happy" opacity="0">
                <path d="M -31.5 -1.5 Q -22.5 -12.5, -13.5 -1.5" fill="none" stroke="#281610" stroke-width="3.8" stroke-linecap="round"/>
                <path d="M 13.5 -1.5 Q 22.5 -12.5, 31.5 -1.5" fill="none" stroke="#281610" stroke-width="3.8" stroke-linecap="round"/>
              </g>
              <g class="tck-eye-oops" opacity="0">
                <circle cx="-22.0" cy="-4.0" r="11.2" fill="#ffffff" stroke="#281610" stroke-width="2.6"/>
                <circle cx="-22.0" cy="-4.0" r="4.0" fill="#281610"/>
                <circle cx="22.0" cy="-4.0" r="11.2" fill="#ffffff" stroke="#281610" stroke-width="2.6"/>
                <circle cx="22.0" cy="-4.0" r="4.0" fill="#281610"/>
              </g>

              <!-- Cute tiny open oval mouth with maroon interior & coral tongue -->
              <g clip-path="url(#tck-mouth-clip-${uid})">
                <rect x="-5" y="7" width="10" height="11" fill="#6d1921"/>
                <ellipse cx="0" cy="14.6" rx="4.5" ry="3.8" fill="#fb7778"/>
              </g>

              <!-- BOLD CHARCOAL V-HANDS AS FIERCE-CUTE BROWS + GOLDEN CENTER PIN -->
              <g class="ticky-hand-l" transform="translate(0.3, -6.6)">
                <line x1="0" y1="0" x2="-28.3" y2="-19.5" stroke="#2a2526" stroke-width="7.2" stroke-linecap="round"/>
              </g>
              <g class="ticky-hand-r" transform="translate(0.3, -6.6)">
                <line x1="0" y1="0" x2="28.3" y2="-19.5" stroke="#2a2526" stroke-width="7.2" stroke-linecap="round"/>
              </g>
              <circle cx="0.3" cy="-6.6" r="6.2" fill="#2a2526"/>
              <circle cx="0.3" cy="-6.6" r="3.0" fill="url(#hub-gold-${uid})"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, bellJit: 0, handL: 0, handR: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.ticky-root'),
        bellL: host.querySelector('.ticky-bell-l'),
        bellR: host.querySelector('.ticky-bell-r'),
        ringFx: host.querySelector('.ticky-ring-fx'),
        handL: host.querySelector('.ticky-hand-l'),
        handR: host.querySelector('.ticky-hand-r'),
        face: host.querySelector('.ticky-face'),
        eyeNorm: host.querySelector('.tck-eye-normal'),
        eyeBlink: host.querySelector('.tck-eye-blink'),
        eyeHappy: host.querySelector('.tck-eye-happy'),
        eyeOops: host.querySelector('.tck-eye-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      const tickWave = Math.sin(t * 4.2);
      let tTx = inst.mouseX * 3.2;
      let tTy = Math.abs(tickWave) * -1.6;
      let tRot = inst.mouseX * 2.2 + tickWave * 2.0;
      let tSx = 1 + pw * 0.11;
      let tSy = 1 - pw * 0.11;
      let tBell = pw * 11;
      let tHandL = tickWave * 3.5;
      let tHandR = -tickWave * 3.5;
      let faceX = inst.mouseX * 3.4;
      let faceY = inst.mouseY * 2.0;
      let ringOp = Math.max(0.84, Math.min(1, 0.84 + poke * 0.16));

      if (st === 'thinking') {
        tRot = Math.sin(t * 1.4) * 1.0;
        tHandL = 16 + Math.sin(t * 2.4) * 24;
        tHandR = -16 + Math.cos(t * 3.8) * 18;
        tBell = Math.sin(t * 3.8) * 3.0;
        faceX = Math.sin(t * 2.4) * 4.2; faceY = -2.4;
        ringOp = 0.28;
      } else if (st === 'coding') {
        tRot = Math.sin(t * 14) * 3.8;
        tTy = -Math.abs(Math.sin(t * 14)) * 3.2;
        tBell = Math.sin(t * 28) * 8.5;
        tHandL = Math.sin(t * 10) * 9;
        tHandR = Math.cos(t * 10) * 9;
        ringOp = 0.96;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 6.0));
        tTy = -hop * 9;
        tBell = Math.sin(t * 26) * 10;
        tHandL = 20; tHandR = -20;
        ringOp = 1.0;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 32) * 4.0;
        tRot = Math.sin(t * 28) * 7.0;
        tBell = Math.sin(t * 38) * 15;
        tHandL = -15; tHandR = 15;
        ringOp = 1.0;
      }

      const k = Math.min(1, dt * 13);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.bellJit += (tBell - s.bellJit) * k;
      s.handL += (tHandL - s.handL) * k; s.handR += (tHandR - s.handR) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.0) > 3.86;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(98.5 + s.tx).toFixed(2)}, ${(141.5 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.14).toFixed(3)}, ${(s.sy * 1.14).toFixed(3)})`);
        r.bellL.setAttribute('transform', `translate(-35.2, -55.2) rotate(${(-23.5 + s.bellJit).toFixed(2)})`);
        r.bellR.setAttribute('transform', `translate(38.0, -55.2) rotate(${(23.5 - s.bellJit).toFixed(2)})`);
        r.ringFx.setAttribute('opacity', ringOp.toFixed(2));
        r.handL.setAttribute('transform', `translate(0.3, -6.6) rotate(${s.handL.toFixed(2)})`);
        r.handR.setAttribute('transform', `translate(0.3, -6.6) rotate(${s.handR.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !blink) ? '1' : '0');
        r.eyeNorm.setAttribute('transform', st === 'thinking' ? 'translate(0, -4) scale(1, 0.74) translate(0, 4)' : '');
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        clearEffect(r.fx);
      }
    },
  },
  {
    id: 'lux',
    no: '#16',
    clientAvatarIndex: 16,
    name: 'Lux',
    sub: '珊瑚红底五小星 · 1:1 零黑边斜倾黄星 · 深蓝星扣斜挎包 · 酷萌星星眼',
    refUri: '',
    copy: {
      idle:     '斜挎深蓝星扣小包酷酷站定，半眯星星眼随时待命',
      thinking: '周围五颗小星缓缓绕转闪烁，酷萌眼眸斜挑寻觅妙招…',
      coding:   '化身流星斜俯冲刺，小蓝包轻掀、星流在身后呼啸划过！',
      done:     '欢快离地一跃弯眼星辉全开，任务漂亮收官 ✨',
      oops:     '哎呀微微后仰小包一甩，马上稳住星轨！',
    },
    bubble: {
      idle:     '我是 Lux，包里装满好点子，随时可以出发。',
      thinking: '等我转转星角，这就把最亮的方案掏出来…',
      coding:   '星力全开加速处理中，马上交付！',
      done:     '搞定！比星星还亮眼 ✨',
      oops:     '哎呀差点偏航，立刻拉回正轨！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="lux-bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#fc6050"/>
            <stop offset="54%" stop-color="#ee2f39"/>
            <stop offset="100%" stop-color="#d6062b"/>
          </linearGradient>
          <linearGradient id="lux-star-${uid}" x1="0.16" y1="0.06" x2="0.86" y2="0.95">
            <stop offset="0%" stop-color="#ffe680"/>
            <stop offset="52%" stop-color="#fdd46a"/>
            <stop offset="100%" stop-color="#f9c252"/>
          </linearGradient>
          <linearGradient id="lux-bag-${uid}" x1="0.1" y1="0.0" x2="0.9" y2="1.0">
            <stop offset="0%" stop-color="#285da8"/>
            <stop offset="55%" stop-color="#1e4f8f"/>
            <stop offset="100%" stop-color="#143a6e"/>
          </linearGradient>
          <linearGradient id="lux-sweat-${uid}" x1="0.2" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#8ce8ff"/>
            <stop offset="45%" stop-color="#3bc9ff"/>
            <stop offset="100%" stop-color="#159cf5"/>
          </linearGradient>
          <clipPath id="lux-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="lux-left-${uid}"><rect x="-20" y="-20" width="112" height="240"/></clipPath>
          <clipPath id="lux-right-${uid}"><rect x="84" y="-20" width="140" height="240"/></clipPath>
          <clipPath id="lux-star-clip-${uid}">
            <path d="M 84 12
                     C 90 12, 108 36, 118 53
                     C 138 47, 168 42, 171 49
                     C 174 56, 156 80, 145 96
                     C 158 114, 172 138, 168 146
                     C 164 153, 136 144, 120 140
                     C 104 158, 78 187, 70 185
                     C 62 183, 61 142, 59 111
                     C 38 100, 15 88, 18 81
                     C 21 73, 48 64, 69 60
                     C 72 36, 78 12, 84 12 Z"/>
          </clipPath>
        </defs>
        <g clip-path="url(#lux-clip-${uid})">
          <rect width="200" height="200" fill="url(#lux-bg-${uid})"/>

          <!-- CLEAN BOLD SHOOTING-STAR SPEED TRAILS (active in coding only, crisp at 28px!) -->
          <g class="lux-trails" opacity="0">
            <path class="lux-tr-1" d="M 168 24 L 46 74" stroke="#fff2a8" stroke-width="5.5" stroke-linecap="round" opacity="0.72"/>
            <path class="lux-tr-2" d="M 192 108 L 76 156" stroke="#ffdf73" stroke-width="6.5" stroke-linecap="round" opacity="0.78"/>
            <path class="lux-tr-3" d="M 134 156 L 24 198" stroke="#7fe0ff" stroke-width="4.8" stroke-linecap="round" opacity="0.65"/>
          </g>
          <!-- EXACT 5 LINELESS YELLOW BACKGROUND MINI STARS (twinkle & gently orbit in thinking!) -->
          <g class="lux-bg-stars">
            <g class="lux-bgs-1" transform="translate(52, 38) rotate(-8)">
              <path d="M 0 -5.6 L 1.7 -1.8 L 5.6 -1.5 L 2.5 1.1 L 3.4 5.0 L 0 2.9 L -3.4 5.0 L -2.5 1.1 L -5.6 -1.5 L -1.7 -1.8 Z" fill="#fddd69"/>
            </g>
            <g class="lux-bgs-2" transform="translate(135, 23) rotate(6)">
              <path d="M 0 -11.4 L 3.4 -3.8 L 11.4 -3.1 L 5.2 2.2 L 7.0 10.2 L 0 5.9 L -7.0 10.2 L -5.2 2.2 L -11.4 -3.1 L -3.4 -3.8 Z" fill="#fddd69"/>
            </g>
            <g class="lux-bgs-3" transform="translate(176, 90) rotate(-6)">
              <path d="M 0 -9.6 L 2.9 -3.2 L 9.6 -2.6 L 4.4 1.9 L 5.9 8.6 L 0 5.0 L -5.9 8.6 L -4.4 1.9 L -9.6 -2.6 L -2.9 -3.2 Z" fill="#fddd69"/>
            </g>
            <g class="lux-bgs-4" transform="translate(27, 118) rotate(8)">
              <path d="M 0 -11.2 L 3.4 -3.7 L 11.2 -3.0 L 5.1 2.2 L 6.9 10.0 L 0 5.8 L -6.9 10.0 L -5.1 2.2 L -11.2 -3.0 L -3.4 -3.7 Z" fill="#fddd69"/>
            </g>
            <g class="lux-bgs-5" transform="translate(139, 162) rotate(-10)">
              <path d="M 0 -8.8 L 2.7 -2.9 L 8.8 -2.4 L 4.0 1.7 L 5.4 7.9 L 0 4.6 L -5.4 7.9 L -4.0 1.7 L -8.8 -2.4 L -2.7 -2.9 Z" fill="#fddd69"/>
            </g>
          </g>


          <!-- MAIN 1:1 LINELESS LEANING STAR ROOT (pivots around (96, 102)) -->
          <g class="lux-root" transform="translate(0, 0)">
            <!-- RAZOR-CLEAN LEFT CYAN (#58d1fe) & RIGHT CORAL (#fd5242) OUTER RIMS -->
            <g clip-path="url(#lux-left-${uid})">
              <path d="M 84 12 C 90 12, 108 36, 118 53 C 138 47, 168 42, 171 49 C 174 56, 156 80, 145 96 C 158 114, 172 138, 168 146 C 164 153, 136 144, 120 140 C 104 158, 78 187, 70 185 C 62 183, 61 142, 59 111 C 38 100, 15 88, 18 81 C 21 73, 48 64, 69 60 C 72 36, 78 12, 84 12 Z"
                    transform="translate(-4.0, -1.2)" fill="#58d1fe"/>
            </g>
            <g clip-path="url(#lux-right-${uid})">
              <path d="M 84 12 C 90 12, 108 36, 118 53 C 138 47, 168 42, 171 49 C 174 56, 156 80, 145 96 C 158 114, 172 138, 168 146 C 164 153, 136 144, 120 140 C 104 158, 78 187, 70 185 C 62 183, 61 142, 59 111 C 38 100, 15 88, 18 81 C 21 73, 48 64, 69 60 C 72 36, 78 12, 84 12 Z"
                    transform="translate(4.2, 1.0)" fill="#fd5242"/>
            </g>

            <!-- MAIN PLUMP GOLDEN STAR BODY (100% lineless!) -->
            <path d="M 84 12
                     C 90 12, 108 36, 118 53
                     C 138 47, 168 42, 171 49
                     C 174 56, 156 80, 145 96
                     C 158 114, 172 138, 168 146
                     C 164 153, 136 144, 120 140
                     C 104 158, 78 187, 70 185
                     C 62 183, 61 142, 59 111
                     C 38 100, 15 88, 18 81
                     C 21 73, 48 64, 69 60
                     C 72 36, 78 12, 84 12 Z"
                  fill="url(#lux-star-${uid})"/>

            <!-- Soft matte inner edge bevels (upper pale-cream glint + subtle warm amber lower shade) -->
            <g clip-path="url(#lux-star-clip-${uid})">
              <path d="M 20 82 C 30 74, 52 66, 71 62 C 75 40, 80 16, 85 14 C 91 16, 107 39, 117 56 C 136 50, 166 46, 170 51"
                    fill="none" stroke="#fff4bc" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.72"/>
              <path d="M 145 96 C 156 114, 168 136, 166 144 C 158 149, 134 140, 118 136 C 102 154, 78 182, 70 182"
                    fill="none" stroke="#f0ab3c" stroke-width="5.2" stroke-linecap="round" opacity="0.42"/>
              <!-- Soft cast shadow from crossbody strap onto star belly -->
              <path d="M 148 97 C 126 95, 100 112, 80 136" fill="none" stroke="#e5a034" stroke-width="8.5" stroke-linecap="round" opacity="0.42"/>
            </g>

            <!-- 1:1 LINELESS NAVY CROSSBODY SATCHEL STRAP & POUCH -->
            <g class="lux-bag">
              <!-- Curved strap sweeping cleanly from right notch (149, 98) down to pouch top-right (80, 135) -->
              <path d="M 149 98 C 131 94, 106 110, 82 135 L 77 128 C 103 101, 130 86, 149 91 Z" fill="#1e508f"/>
              <path d="M 149 98 C 131 94, 106 110, 82 135" fill="none" stroke="#0e3161" stroke-width="2.2" stroke-linecap="round" opacity="0.75"/>

              <!-- Plump rounded navy satchel pouch (pivots cleanly at strap anchor (78, 130)!) -->
              <g class="lux-pouch">
                <!-- Cyan left rim on satchel -->
                <path d="M 48 128 C 58 125, 75 124, 83 128 C 87 132, 85 154, 82 162 C 79 167, 54 169, 44 167 C 37 165, 37 148, 40 137 C 42 132, 44 129, 48 128 Z"
                      transform="translate(-3.4, 0.2)" fill="#58d1fe"/>
                <!-- Main pouch body -->
                <path d="M 48 128 C 58 125, 75 124, 83 128 C 87 132, 85 154, 82 162 C 79 167, 54 169, 44 167 C 37 165, 37 148, 40 137 C 42 132, 44 129, 48 128 Z"
                      fill="url(#lux-bag-${uid})"/>
                <!-- Subtle deeper underside crease right under flap -->
                <path d="M 41 150 C 52 153, 68 152, 76 146 L 78 153 C 68 158, 52 159, 41 155 Z" fill="#0d2e5c" opacity="0.82"/>
                <!-- Top flap plane (pops/flaps slightly in coding!) -->
                <g class="lux-flap">
                  <path d="M 48 128 C 58 125, 74 124, 81 128 C 81 138, 79 146, 73 150 C 65 153, 47 154, 41 151 C 38 147, 40 135, 48 128 Z"
                        fill="#23579e"/>
                  <path d="M 47 130 C 57 127.5, 70 127, 77 129.5" fill="none" stroke="#457ec9" stroke-width="1.8" stroke-linecap="round" opacity="0.65"/>
                  <path d="M 58 135.5 L 60.4 141.0 L 66.4 141.6 L 61.9 145.6 L 63.1 151.4 L 58 148.4 L 52.9 151.4 L 54.1 145.6 L 49.6 141.6 L 55.6 141.0 Z"
                        fill="#fddd69"/>
                </g>
              </g>
            </g>

            <!-- 1:1 COOL HALF-LIDDED STARRY EYES & 3-DASH BLUSH (ZERO MOUTH!) -->
            <g class="lux-face">
              <!-- 3-dash slanted coral-peach blush marks -->
              <g stroke="#fa9669" stroke-width="2.1" stroke-linecap="round" opacity="0.88">
                <path d="M 63 102 L 66 97.5 M 67.5 102.5 L 70.5 98 M 72 103 L 75 98.5"/>
                <path d="M 134 86.5 L 137 82 M 138.5 87 L 141.5 82.5 M 143 87.5 L 146 83"/>
              </g>

              <!-- COOL HALF-LIDDED NON-HUMAN EYES WITH INNER STAR SPARKLE -->
              <g class="lux-eyes-cool">
                <g class="lux-eyel">
                  <path d="M 79.5 86.5 L 94.5 82.2 C 96.5 95.0, 80.5 99.5, 79.5 86.5 Z" fill="#3b2110"/>
                  <path d="M 71 89.2 L 95 82.2" stroke="#3b2110" stroke-width="3.6" stroke-linecap="round"/>
                  <path class="lux-glint-l" d="M 89.6 83.8 L 90.6 86.0 L 93.0 86.4 L 91.1 88.0 L 91.6 90.4 L 89.6 89.1 L 87.6 90.4 L 88.1 88.0 L 86.2 86.4 L 88.6 86.0 Z" fill="#fff7cc"/>
                </g>
                <g class="lux-eyer">
                  <path d="M 119.5 75.5 L 134.5 71.2 C 136.5 84.0, 120.5 88.5, 119.5 75.5 Z" fill="#3b2110"/>
                  <path d="M 112 78.0 L 135 71.0" stroke="#3b2110" stroke-width="3.6" stroke-linecap="round"/>
                  <path class="lux-glint-r" d="M 129.4 72.8 L 130.4 75.0 L 132.8 75.4 L 130.9 77.0 L 131.4 79.4 L 129.4 78.1 L 127.4 79.4 L 127.9 77.0 L 126.0 75.4 L 128.4 75.0 Z" fill="#fff7cc"/>
                </g>
              </g>

              <!-- BLINK -->
              <g class="lux-eyes-blink" opacity="0">
                <path d="M 72 89 Q 84 91, 95 84" fill="none" stroke="#3b2110" stroke-width="3.6" stroke-linecap="round"/>
                <path d="M 113 78 Q 124 80, 135 73" fill="none" stroke="#3b2110" stroke-width="3.6" stroke-linecap="round"/>
              </g>

              <!-- DONE HAPPY ^ ^ (NO MOUTH!) -->
              <g class="lux-eyes-done" opacity="0">
                <path d="M 73 91 Q 83 78, 95 85" fill="none" stroke="#3b2110" stroke-width="4.2" stroke-linecap="round"/>
                <path d="M 113 80 Q 123 67, 135 74" fill="none" stroke="#3b2110" stroke-width="4.2" stroke-linecap="round"/>
              </g>

              <!-- OOPS > < + BIG BOLD LINELESS SKY-BLUE SWEAT DROP (NO MOUTH!) -->
              <g class="lux-eyes-oops" opacity="0">
                <path d="M 75 83 L 92 86 L 78 96" fill="none" stroke="#3b2110" stroke-width="4.0" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M 131 68 L 116 78 L 133 81" fill="none" stroke="#3b2110" stroke-width="4.0" stroke-linecap="round" stroke-linejoin="round"/>
                <g class="lux-sweat">
                  <path d="M 115 36 C 115 36, 125.5 51, 125.5 58 C 125.5 64.2, 120.8 69, 115 69 C 109.2 69, 104.5 64.2, 104.5 58 C 104.5 51, 115 36, 115 36 Z"
                        fill="url(#lux-sweat-${uid})"/>
                  <ellipse cx="111.8" cy="55.5" rx="2.6" ry="5.0" transform="rotate(-10 111.8 55.5)" fill="#ffffff" opacity="0.92"/>
                </g>
              </g>
            </g>
          </g>
          <!-- FRONT-ORBIT MINI STARS (active in thinking only: pass cleanly IN FRONT of Lux with crisp warm contrast!) -->
          <g class="lux-front-stars">
            <g class="lux-fgs-1" opacity="0"><path d="M 0 -7.6 L 2.3 -2.5 L 7.6 -2.0 L 3.4 1.5 L 4.6 6.8 L 0 3.9 L -4.6 6.8 L -3.4 1.5 L -7.6 -2.0 L -2.3 -2.5 Z" fill="#fff9d6" stroke="#d93b34" stroke-width="1.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g class="lux-fgs-2" opacity="0"><path d="M 0 -10.8 L 3.2 -3.6 L 10.8 -2.9 L 4.9 2.1 L 6.6 9.6 L 0 5.6 L -6.6 9.6 L -4.9 2.1 L -10.8 -2.9 L -3.2 -3.6 Z" fill="#fff9d6" stroke="#d93b34" stroke-width="1.8" stroke-linejoin="round" paint-order="stroke"/></g>
            <g class="lux-fgs-3" opacity="0"><path d="M 0 -9.6 L 2.9 -3.2 L 9.6 -2.6 L 4.4 1.9 L 5.9 8.6 L 0 5.0 L -5.9 8.6 L -4.4 1.9 L -9.6 -2.6 L -2.9 -3.2 Z" fill="#fff9d6" stroke="#d93b34" stroke-width="1.8" stroke-linejoin="round" paint-order="stroke"/></g>
            <g class="lux-fgs-4" opacity="0"><path d="M 0 -10.6 L 3.2 -3.5 L 10.6 -2.8 L 4.8 2.1 L 6.5 9.5 L 0 5.5 L -6.5 9.5 L -4.8 2.1 L -10.6 -2.8 L -3.2 -3.5 Z" fill="#fff9d6" stroke="#d93b34" stroke-width="1.8" stroke-linejoin="round" paint-order="stroke"/></g>
            <g class="lux-fgs-5" opacity="0"><path d="M 0 -8.8 L 2.7 -2.9 L 8.8 -2.4 L 4.0 1.7 L 5.4 7.9 L 0 4.6 L -5.4 7.9 L -4.0 1.7 L -8.8 -2.4 L -2.7 -2.9 Z" fill="#fff9d6" stroke="#d93b34" stroke-width="1.7" stroke-linejoin="round" paint-order="stroke"/></g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sc: 1, bagRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.lux-root'),
        shadow: host.querySelector('.lux-shadow'),
        pouch: host.querySelector('.lux-pouch'),
        flap: host.querySelector('.lux-flap'),
        glintL: host.querySelector('.lux-glint-l'),
        glintR: host.querySelector('.lux-glint-r'),
        face: host.querySelector('.lux-face'),
        ...Object.fromEntries(LUX_STAR_KEYS.flat().map(key => [key, host.querySelector(`.${key}`)])),
        trails: host.querySelector('.lux-trails'),
        eyesCool: host.querySelector('.lux-eyes-cool'),
        eyesBlink: host.querySelector('.lux-eyes-blink'),
        eyesDone: host.querySelector('.lux-eyes-done'),
        eyesOops: host.querySelector('.lux-eyes-oops'),
        sweat: host.querySelector('.lux-sweat'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      let tTx = mx * 1.4;
      let tTy = Math.sin(t * 2.1) * 2.6 + my * 0.9;
      let tRot = Math.sin(t * 1.55) * 2.2 + mx * 2.4 + pokeWave * 10.0;
      let tSc = 1 + Math.sin(t * 2.1) * 0.012 + Math.abs(pokeWave) * 0.045;
      let tBagRot = Math.sin(t * 2.1 - 0.6) * 4.5 - pokeWave * 14.0;
      let tFxX = mx * 2.0;
      let tFxY = my * 1.2;

      if (st === 'thinking') {
        tRot = -6.5 + Math.sin(t * 1.6) * 2.6;
        tTy = -1.5 + Math.sin(t * 1.8) * 2.2;
        tSc = 0.88;
        tFxX = Math.cos(t * 2.35) * 3.4;
        tFxY = -2.2 + Math.sin(t * 2.35) * 1.2;
        tBagRot = 8.5 + Math.sin(t * 1.8) * 3.5;
      } else if (st === 'coding') {
        // Shooting-star forward-right cruise glide + aerodynamic thruster pulse + trailing satchel swing!
        const pulse = Math.sin(t * 7.2);
        const beat = Math.abs(pulse);
        tTx = 3.5 + Math.cos(t * 3.6) * 2.4;
        tTy = 2.0 - beat * 3.2 + Math.sin(t * 3.6) * 1.2;
        tRot = 13.5 + pulse * 3.8;
        tSc = 0.96 + beat * 0.024;
        tBagRot = 15.5 + Math.sin(t * 7.2 - 0.5) * 7.5;
        tFxX = 3.2 + Math.sin(t * 5.0) * 1.4;
        tFxY = -1.6;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.2));
        tTy = -hop * 7.8;
        tRot = Math.sin(t * 5.2) * 8.5;
        tSc = 1.01 + hop * 0.035;
        tBagRot = -Math.sin(t * 5.2 - 0.5) * 11.0;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 26) * 2.2;
        tTx = sh;
        tRot = 7.5 + sh * 1.6;
        tBagRot = -15.0 - sh * 3.2;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 14 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sc += (tSc - s.sc) * k;
      s.bagRot += (tBagRot - s.bagRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.1) > 3.96);
      const baseStars = [
        [52, 38, -8], [135, 23, 6], [176, 90, -6], [27, 118, 8], [139, 162, -10]
      ];
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(96 + s.tx).toFixed(2)}, ${(102 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sc.toFixed(3)}) translate(-96, -102)`);
        if (r.shadow) {
          const lift = Math.max(0, -s.ty);
          const shSc = Math.max(0.65, 1 - lift * 0.038);
          r.shadow.setAttribute('transform', `translate(86, 179) scale(${shSc.toFixed(2)}, ${shSc.toFixed(2)}) translate(-86, -179)`);
        }
        r.pouch.setAttribute('transform', `translate(78, 130) rotate(${s.bagRot.toFixed(2)}) translate(-78, -130)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyesCool.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (r.sweat && st === 'oops') {
          r.sweat.setAttribute('transform', `translate(0, ${(Math.sin(t * 4.5) * 2.2).toFixed(2)})`);
        }
        if (r.flap) {
          const flapLift = st === 'coding' ? (-Math.abs(Math.sin(t * 7.2)) * 3.2) : 0;
          const flapRot = st === 'coding' ? (-10 * Math.abs(Math.sin(t * 7.2))) : 0;
          r.flap.setAttribute('transform', `translate(62, ${(128 + flapLift).toFixed(2)}) rotate(${flapRot.toFixed(1)}) translate(-62, -128)`);
        }
        if (r.glintL && r.glintR) {
          const gsc = st === 'coding' ? (1.15 + 0.35 * Math.abs(Math.sin(t * 7.2))) : 1.0;
          r.glintL.setAttribute('transform', `translate(89.6, 87.0) scale(${gsc.toFixed(2)}) translate(-89.6, -87.0)`);
          r.glintR.setAttribute('transform', `translate(129.4, 76.0) scale(${gsc.toFixed(2)}) translate(-129.4, -76.0)`);
        }
        // Animate the 5 background mini stars: calm twinkle (idle), orbital shimmer (thinking), high-speed shooting-star warp stream (coding!), joyful pop (done)!
        if (r.trails) {
          if (st === 'coding') {
            const trSlide = ((t * 2.2) % 1) * 48 - 18;
            r.trails.setAttribute('opacity', '1');
            r.trails.setAttribute('transform', `translate(${(-trSlide).toFixed(1)}, ${(trSlide * 0.42).toFixed(1)})`);
          } else {
            r.trails.setAttribute('opacity', '0');
          }
        }
        const streamLanes = [
          [148, 8, 0.0], [202, 42, 0.2], [204, 132, 0.42], [188, 162, 0.64], [116, 10, 0.82]
        ];
        for (let i = 0; i < LUX_STAR_KEYS.length; i++) {
          const [backgroundKey, foregroundKey] = LUX_STAR_KEYS[i];
          const el = r[backgroundKey];
          const fg = r[foregroundKey];
          if (!el) continue;
          const [bx, by, br] = baseStars[i];
          if (st === 'thinking') {
            const ang = t * 2.35 + (i * Math.PI * 2) / 5;
            const ca = Math.cos(ang);
            const sa = Math.sin(ang); // >= 0 sweeps IN FRONT of Lux, < 0 behind Lux!
            const ox = 100 + ca * 84;
            const oy = 98 + sa * 36 - ca * 20; // crisp tilted Saturn-ring halo!
            const sc = 0.82 + (sa + 1) * 0.22; // 0.82 back -> 1.26 front!
            const xf = `translate(${ox.toFixed(1)}, ${oy.toFixed(1)}) rotate(${(br + t * 110).toFixed(1)}) scale(${sc.toFixed(2)})`;
            if (sa >= 0 && fg) {
              el.setAttribute('opacity', '0');
              fg.setAttribute('opacity', '1');
              fg.setAttribute('transform', xf);
            } else {
              if (fg) fg.setAttribute('opacity', '0');
              el.setAttribute('opacity', '0.92');
              el.setAttribute('transform', xf);
            }
          } else if (st === 'coding') {
            if (fg) fg.setAttribute('opacity', '0');
            el.setAttribute('opacity', '1');
            const [sx, sy, ph0] = streamLanes[i];
            const prog = (t * 1.35 + ph0) % 1;
            const ox = sx - prog * 215;
            const oy = sy + prog * 92;
            const sc = 0.92 + Math.sin(prog * Math.PI) * 0.35;
            el.setAttribute('transform', `translate(${ox.toFixed(1)}, ${oy.toFixed(1)}) rotate(-23) scale(${(sc * 1.25).toFixed(2)}, ${(sc * 0.82).toFixed(2)})`);
          } else if (st === 'done') {
            if (fg) fg.setAttribute('opacity', '0');
            el.setAttribute('opacity', '1');
            const sc = 0.88 + 0.36 * Math.abs(Math.sin(t * 5.2 + i * 1.1));
            el.setAttribute('transform', `translate(${bx}, ${(by - Math.abs(Math.sin(t * 5.2 + i)) * 5).toFixed(1)}) rotate(${(br + Math.sin(t * 5.2 + i) * 24).toFixed(1)}) scale(${sc.toFixed(2)})`);
          } else {
            if (fg) fg.setAttribute('opacity', '0');
            el.setAttribute('opacity', '1');
            const sc = 0.92 + 0.12 * Math.sin(t * 2.4 + i * 1.3);
            el.setAttribute('transform', `translate(${bx}, ${(by + Math.sin(t * 2.0 + i) * 2.2).toFixed(1)}) rotate(${(br + Math.sin(t * 1.8 + i) * 6).toFixed(1)}) scale(${sc.toFixed(2)})`);
          }
        }
        clearEffect(r.fx);
      }
    },
  },
  {
    id: 'bubu',
    no: '#17',
    clientAvatarIndex: 17,
    name: 'Bubu · 嘟嘟水壶',
    sub: '暖杏橘蜜金渐变 · 粉蓝梯形圆壶身 · 粗炭黑拱形提手 · 丝滑白蒸汽',
    refUri: '',
    copy: {
      idle:     '慢悠悠冒着暖白小蒸汽，开心待命中',
      thinking: '微微斜着壶身咕嘟咕嘟酝酿好主意…',
      coding:   '壶盖哒哒轻颤，全速烧水出蒸汽！',
      done:     '嘟嘟鸣笛一跳！热气腾腾全部完工',
      oops:     '噗嗤扑锅啦！壶盖蹦起来快扶稳',
    },
    bubble: {
      idle:     '咕嘟咕嘟，随时帮你把进度加热～',
      thinking: '别急，好点子正在壶里慢慢焖熟',
      coding:   '火力全开！壶盖哒哒响，马上出锅',
      done:     '嘟——搞定啦，趁热验收成果吧 ✨',
      oops:     '哎呀沸过头了，先降降温再重来！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0.06" x2="0.94" y2="0.94">
            <stop offset="0%" stop-color="#ea8c5e"/>
            <stop offset="52%" stop-color="#fdb180"/>
            <stop offset="100%" stop-color="#ffe2ab"/>
          </linearGradient>
          <linearGradient id="kettle-${uid}" x1="0.28" y1="0.02" x2="0.72" y2="1.0">
            <stop offset="0%" stop-color="#a4dbfd"/>
            <stop offset="46%" stop-color="#88c2ef"/>
            <stop offset="88%" stop-color="#649ed8"/>
            <stop offset="100%" stop-color="#5f96d1"/>
          </linearGradient>
          <radialGradient id="bubu-rshade-${uid}" cx="0.88" cy="0.68" r="0.46">
            <stop offset="0%" stop-color="#958bb8" stop-opacity="0.52"/>
            <stop offset="55%" stop-color="#7c98cc" stop-opacity="0.22"/>
            <stop offset="100%" stop-color="#7c98cc" stop-opacity="0"/>
          </radialGradient>
          <radialGradient id="bubu-lshade-${uid}" cx="0.12" cy="0.62" r="0.38">
            <stop offset="0%" stop-color="#60d8ff" stop-opacity="0.32"/>
            <stop offset="100%" stop-color="#60d8ff" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="bubu-lid-${uid}" x1="0.3" y1="0" x2="0.7" y2="1">
            <stop offset="0%" stop-color="#a2d8fd"/>
            <stop offset="65%" stop-color="#8bc4ef"/>
            <stop offset="100%" stop-color="#7cb5e4"/>
          </linearGradient>
          <linearGradient id="bubu-grip-${uid}" x1="0.45" y1="0" x2="0.55" y2="1">
            <stop offset="0%" stop-color="#4d4345"/>
            <stop offset="42%" stop-color="#383133"/>
            <stop offset="100%" stop-color="#252021"/>
          </linearGradient>
          <linearGradient id="handle-${uid}" x1="0.2" y1="0" x2="0.8" y2="1">
            <stop offset="0%" stop-color="#42383a"/>
            <stop offset="100%" stop-color="#292324"/>
          </linearGradient>
          <linearGradient id="bubu-steam-${uid}" x1="0.18" y1="0.08" x2="0.86" y2="0.92">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="62%" stop-color="#fff8f7"/>
            <stop offset="100%" stop-color="#fdeae6"/>
          </linearGradient>
          <clipPath id="bubu-body-clip-${uid}">
            <path d="M -41 -44
                     C -46 -41, -51 -33, -53 -25
                     C -59 -31, -65 -38, -70.5 -44.5
                     C -75 -46.5, -86 -43.5, -90.5 -38.5
                     C -86.5 -31.5, -80.5 -24, -77.5 -12
                     C -74.8 2, -72.5 10, -64.0 16.5
                     C -65.5 27, -66.0 38, -62.0 44.5
                     C -57.5 50, -42 51.5, -14 51.8
                     C 16 51.8, 37 49.5, 46 45.5
                     C 53.5 41, 56 26, 56.2 4
                     C 56.2 -16, 51 -35, 42 -44 Z"/>
          </clipPath>
          <clipPath id="bubu-left-${uid}"><rect x="-110" y="-130" width="112" height="210"/></clipPath>
          <clipPath id="bubu-right-${uid}"><rect x="-4" y="-130" width="115" height="210"/></clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <g class="bubu-root" transform="translate(103.0, 154.5) rotate(9) scale(0.98)">
            <!-- SILKY WHITE SPIRAL STEAM PUFF EMERGING FROM SPOUT (1:1 REF) -->
            <g class="bubu-steam">
              <path d="M -81.0 -44.8
                       C -85.5 -49.5, -89.2 -54.5, -88.5 -59.5
                       C -88.0 -63.5, -83.2 -66.5, -79.2 -71.0
                       C -76.5 -74.0, -77.5 -80.2, -82.5 -81.2
                       C -87.0 -82.0, -90.2 -78.8, -88.2 -76.5
                       C -86.2 -74.2, -82.8 -76.5, -82.0 -73.2
                       C -81.4 -70.0, -87.5 -68.0, -93.0 -70.8
                       C -97.5 -73.0, -98.0 -80.2, -93.8 -86.2
                       C -89.2 -92.5, -78.5 -94.0, -70.5 -88.2
                       C -63.0 -86.8, -56.2 -81.2, -55.8 -73.8
                       C -55.4 -66.0, -61.5 -60.0, -71.0 -58.5
                       C -76.2 -56.0, -79.0 -50.2, -81.0 -44.8 Z"
                    fill="url(#bubu-steam-${uid})"/>
            </g>

            <!-- BACK C-HANDLE (RIGHT) WITH CORAL RIM -->
            <path d="M 53.5 -19.5 C 77.0 -14.5, 76.2 15.5, 53.0 21.0"
                  transform="translate(2.3, 0.2)" fill="none" stroke="#fb6d5b" stroke-width="8.6" stroke-linecap="round"/>
            <path d="M 53.5 -19.5 C 77.0 -14.5, 76.2 15.5, 53.0 21.0"
                  fill="none" stroke="url(#handle-${uid})" stroke-width="8.6" stroke-linecap="round"/>

            <!-- TOP ARCHED CARRY HANDLE + CHUNKY PILLOWY GRIP BAR WITH CHROMATIC RIMS (1:1 REF) -->
            <g clip-path="url(#bubu-left-${uid})">
              <path d="M -44.2 -48 C -45.5 -64, -45.5 -78, -43.5 -86 C -41.0 -94.5, -34.5 -101, -24 -103.5 L 6 -102.5"
                    transform="translate(-2.3, -0.5)" fill="none" stroke="#38e8ff" stroke-width="8.8" stroke-linecap="round"/>
              <path d="M -23.5 -114.2 C -10 -115.2, 12 -114.2, 26.5 -109.6 C 34.0 -107.0, 35.0 -93.0, 27.5 -89.0 C 16.0 -87.5, -10 -92.2, -24.5 -93.0 C -33.0 -93.4, -33.2 -113.2, -23.5 -114.2 Z"
                    transform="translate(-2.3, -0.5)" fill="#38e8ff"/>
            </g>
            <g clip-path="url(#bubu-right-${uid})">
              <path d="M -6 -103 L 20 -100 C 33 -97.5, 42.5 -92.5, 45.2 -82 C 46.8 -74, 46.2 -62, 45.5 -46"
                    transform="translate(2.4, 0.5)" fill="none" stroke="#fb6d5b" stroke-width="8.8" stroke-linecap="round"/>
              <path d="M -23.5 -114.2 C -10 -115.2, 12 -114.2, 26.5 -109.6 C 34.0 -107.0, 35.0 -93.0, 27.5 -89.0 C 16.0 -87.5, -10 -92.2, -24.5 -93.0 C -33.0 -93.4, -33.2 -113.2, -23.5 -114.2 Z"
                    transform="translate(2.4, 0.5)" fill="#fb6d5b"/>
            </g>
            <path d="M -44.2 -48 C -45.5 -64, -45.5 -78, -43.5 -86 C -41.0 -94.5, -34.5 -101, -24 -103.5 L 20 -100 C 33 -97.5, 42.5 -92.5, 45.2 -82 C 46.8 -74, 46.2 -62, 45.5 -46"
                  fill="none" stroke="url(#handle-${uid})" stroke-width="8.8" stroke-linecap="round"/>
            <path d="M -23.5 -114.2 C -10 -115.2, 12 -114.2, 26.5 -109.6 C 34.0 -107.0, 35.0 -93.0, 27.5 -89.0 C 16.0 -87.5, -10 -92.2, -24.5 -93.0 C -33.0 -93.4, -33.2 -113.2, -23.5 -114.2 Z"
                  fill="url(#bubu-grip-${uid})"/>

            <!-- KETTLE LID DOME + MUSHROOM CHARCOAL KNOB (RATTLES AROUND COLLAR!) -->
            <g class="bubu-lid">
              <path d="M -36.0 -49.5 C -30.5 -64.2, -15 -68.5, 0 -68.2 C 16 -68.0, 31 -63.8, 36 -49.5 Z"
                    transform="translate(-2.1, -0.3)" fill="#38e8ff" clip-path="url(#bubu-left-${uid})"/>
              <path d="M -36.0 -49.5 C -30.5 -64.2, -15 -68.5, 0 -68.2 C 16 -68.0, 31 -63.8, 36 -49.5 Z"
                    transform="translate(2.2, 0.3)" fill="#fb6d5b" clip-path="url(#bubu-right-${uid})"/>
              <path d="M -36.0 -49.5 C -30.5 -64.2, -15 -68.5, 0 -68.2 C 16 -68.0, 31 -63.8, 36 -49.5 Z"
                    fill="url(#bubu-lid-${uid})"/>
              <path d="M -6.2 -67.2 L -5.0 -72.8 L 7.4 -72.5 L 8.2 -67.0 Z" fill="#252021"/>
              <ellipse cx="1.4" cy="-75.2" rx="10.8" ry="6.1" transform="rotate(2 1.4 -75.2)" fill="url(#bubu-grip-${uid})"/>
            </g>

            <!-- PLUMP BELL-TRAPEZOID SKY-BLUE BODY + INTEGRATED UPTURNED LEFT SPOUT -->
            <path d="M -41 -44
                     C -46 -41, -51 -33, -53 -25
                     C -59 -31, -65 -38, -70.5 -44.5
                     C -75 -46.5, -86 -43.5, -90.5 -38.5
                     C -86.5 -31.5, -80.5 -24, -77.5 -12
                     C -74.8 2, -72.5 10, -64.0 16.5
                     C -65.5 27, -66.0 38, -62.0 44.5
                     C -57.5 50, -42 51.5, -14 51.8
                     C 16 51.8, 37 49.5, 46 45.5
                     C 53.5 41, 56 26, 56.2 4
                     C 56.2 -16, 51 -35, 42 -44 Z"
                  transform="translate(-2.2, 0.2)" fill="#35e8ff" clip-path="url(#bubu-left-${uid})"/>
            <path d="M -41 -44
                     C -46 -41, -51 -33, -53 -25
                     C -59 -31, -65 -38, -70.5 -44.5
                     C -75 -46.5, -86 -43.5, -90.5 -38.5
                     C -86.5 -31.5, -80.5 -24, -77.5 -12
                     C -74.8 2, -72.5 10, -64.0 16.5
                     C -65.5 27, -66.0 38, -62.0 44.5
                     C -57.5 50, -42 51.5, -14 51.8
                     C 16 51.8, 37 49.5, 46 45.5
                     C 53.5 41, 56 26, 56.2 4
                     C 56.2 -16, 51 -35, 42 -44 Z"
                  transform="translate(2.5, 0.5)" fill="#fb6d5b" clip-path="url(#bubu-right-${uid})"/>
            <path d="M -41 -44
                     C -46 -41, -51 -33, -53 -25
                     C -59 -31, -65 -38, -70.5 -44.5
                     C -75 -46.5, -86 -43.5, -90.5 -38.5
                     C -86.5 -31.5, -80.5 -24, -77.5 -12
                     C -74.8 2, -72.5 10, -64.0 16.5
                     C -65.5 27, -66.0 38, -62.0 44.5
                     C -57.5 50, -42 51.5, -14 51.8
                     C 16 51.8, 37 49.5, 46 45.5
                     C 53.5 41, 56 26, 56.2 4
                     C 56.2 -16, 51 -35, 42 -44 Z"
                  fill="url(#kettle-${uid})"/>
            <g clip-path="url(#bubu-body-clip-${uid})">
              <rect x="-95" y="-50" width="160" height="110" fill="url(#bubu-rshade-${uid})"/>
              <rect x="-95" y="-50" width="160" height="110" fill="url(#bubu-lshade-${uid})"/>
              <path d="M -53 -25 C -47 -12, -48 6, -64.0 16.5 C -56 11, -54.5 -6, -58.5 -19 Z" fill="#66a2d8" opacity="0.38"/>
            </g>
            <!-- Spout rim + elliptical dark opening -->
            <ellipse cx="-82.6" cy="-41.3" rx="10.4" ry="3.8" transform="rotate(-19 -82.6 -41.3)" fill="#7ee0ff"/>
            <ellipse cx="-82.4" cy="-41.5" rx="8.4" ry="2.4" transform="rotate(-19 -82.4 -41.5)" fill="#272325"/>

            <!-- BLACK COLLAR BAND + RIVET BRACKETS + PALE-GREY RIVET DOTS (1:1 REF) -->
            <ellipse cx="-43.2" cy="-47.2" rx="7.6" ry="9.4" transform="translate(-2.2, -0.3)" fill="#38e8ff"/>
            <ellipse cx="45.5"  cy="-46.0" rx="7.6" ry="9.4" transform="translate(2.3, 0.3)"  fill="#fb6d5b"/>
            <path d="M -41 -50.2 L 42 -49.8 L 43 -43.2 L -42 -43.4 Z" fill="url(#handle-${uid})"/>
            <ellipse cx="-43.2" cy="-47.2" rx="7.6" ry="9.4" fill="url(#handle-${uid})"/>
            <ellipse cx="45.5"  cy="-46.0" rx="7.6" ry="9.4" fill="url(#handle-${uid})"/>
            <ellipse cx="-42.0" cy="-47.2" rx="2.3" ry="3.5" fill="#d6cdd2"/>
            <ellipse cx="46.2"  cy="-46.0" rx="2.3" ry="3.5" fill="#d6cdd2"/>

            <!-- FACE GROUP (PIXEL-CALIBRATED 1:1 RELATIVE POSITIONS + BLUSH SLASHES) -->
            <g class="bubu-face">
              <ellipse cx="-34.5" cy="0.5"  rx="8.6" ry="6.0" transform="rotate(-1 -34.5 0.5)"  fill="#fdb49d"/>
              <ellipse cx="33.1"  cy="-1.1" rx="8.4" ry="5.8" transform="rotate(-1 33.1 -1.1)" fill="#fdb49d"/>
              <g stroke="#ec8269" stroke-width="1.9" stroke-linecap="round">
                <line x1="-37.3" y1="2.4" x2="-35.0" y2="-2.0"/>
                <line x1="-32.7" y1="2.3" x2="-30.4" y2="-2.1"/>
                <line x1="29.5"  y1="0.8" x2="31.8"  y2="-3.6"/>
                <line x1="34.1"  y1="0.7" x2="36.4"  y2="-3.7"/>
              </g>

              <g class="b-eye-normal" fill="none" stroke="#221d1c" stroke-width="3.3" stroke-linecap="round">
                <path d="M -33.6 -9.3 C -29.8 -19.0, -18.8 -19.5, -14.2 -10.4"/>
                <path d="M 13.4 -11.4 C 17.0 -20.0, 28.0 -20.0, 32.4 -11.3"/>
              </g>
              <g class="b-eye-think" opacity="0">
                <circle cx="-23.8" cy="-14.0" r="5.6" fill="#221d1c"/>
                <circle cx="-25.6" cy="-15.8" r="2.0" fill="#ffffff"/>
                <circle cx="22.8"  cy="-15.2" r="5.6" fill="#221d1c"/>
                <circle cx="21.0"  cy="-17.0" r="2.0" fill="#ffffff"/>
              </g>
              <g class="b-eye-oops" opacity="0">
                <circle cx="-23.8" cy="-14.0" r="8.2" fill="#ffffff" stroke="#221d1c" stroke-width="2.9"/>
                <circle cx="-23.8" cy="-14.0" r="3.0" fill="#221d1c"/>
                <circle cx="22.8"  cy="-15.2" r="8.2" fill="#ffffff" stroke="#221d1c" stroke-width="2.9"/>
                <circle cx="22.8"  cy="-15.2" r="3.0" fill="#221d1c"/>
              </g>

              <path class="bubu-mouth" d="M -5.4 -2.8 Q -0.1 0.5, 5.4 -3.4" fill="none" stroke="#231e1f" stroke-width="2.4" stroke-linecap="round"/>
            </g>

            <!-- DONE SPARKLES -->
            <g class="bubu-spark" opacity="0" transform="translate(56, -78)">
              <path d="M 0 -9 L 2.2 -2.2 L 9 0 L 2.2 2.2 L 0 9 L -2.2 2.2 L -9 0 L -2.2 -2.2 Z" fill="#fff9d6" stroke="#fb6e5b" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 9, sx: 1, sy: 1, lidY: 0, lidRot: 0, steamY: 0, steamScale: 1, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.bubu-root'),
        lid: host.querySelector('.bubu-lid'),
        steam: host.querySelector('.bubu-steam'),
        face: host.querySelector('.bubu-face'),
        mouth: host.querySelector('.bubu-mouth'),
        eyeNorm: host.querySelector('.b-eye-normal'),
        eyeThink: host.querySelector('.b-eye-think'),
        eyeOops: host.querySelector('.b-eye-oops'),
        spark: host.querySelector('.bubu-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.2;
      let tTy = Math.sin(t * 2.6) * 1.8;
      let tRot = 9 + inst.mouseX * 2.6 + Math.sin(t * 2.0) * 1.6;
      let tSx = 1 + Math.sin(t * 2.6 - 0.5) * 0.015 + pw * 0.10;
      let tSy = 1 - Math.sin(t * 2.6 - 0.5) * 0.015 - pw * 0.10;
      let tLidY = -pw * 6;
      let tLidRot = Math.sin(t * 2.6) * 1.6;
      let tSteamY = -((t * 10) % 10) * 0.35;
      let tSteamScale = 0.96 + Math.sin(t * 3.0) * 0.07;
      let faceX = inst.mouseX * 3.4;
      let faceY = inst.mouseY * 2.0;

      if (st === 'thinking') {
        tRot = 8.8 + Math.sin(t * 1.4) * 1.0;
        tLidY = -3.0 + Math.sin(t * 2.2) * 1.4;
        tLidRot = -6.0 + Math.sin(t * 2.0) * 2.2;
        tSteamScale = 1.10 + Math.sin(t * 2.2) * 0.12;
        faceX = -2.6 + Math.sin(t * 1.5) * 1.6; faceY = -2.2;
      } else if (st === 'coding') {
        tTy = -Math.abs(Math.sin(t * 10)) * 3.2;
        tLidY = -Math.abs(Math.sin(t * 18)) * 5.2;
        tLidRot = Math.sin(t * 18) * 6.5;
        tSteamScale = 1.08 + Math.sin(t * 9) * 0.12;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.6));
        tTy = -hop * 7.5;
        tLidY = -hop * 5.0;
        tSteamScale = 1.14;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 28) * 3.4;
        tRot = 13 + Math.sin(t * 22) * 5;
        tLidY = -9 + Math.sin(t * 20) * 2.5;
        tLidRot = 11;
        tSteamScale = 1.16;
      }

      const k = Math.min(1, dt * 11);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.lidY += (tLidY - s.lidY) * k; s.lidRot += (tLidRot - s.lidRot) * k;
      s.steamY += (tSteamY - s.steamY) * k; s.steamScale += (tSteamScale - s.steamScale) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(103.0 + s.tx).toFixed(2)}, ${(154.5 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 0.98).toFixed(3)}, ${(s.sy * 0.98).toFixed(3)})`);
        r.lid.setAttribute('transform', `translate(0, ${s.lidY.toFixed(2)}) rotate(${s.lidRot.toFixed(2)} 0 -50)`);
        r.steam.setAttribute('transform', `translate(-81, ${(-45 + s.steamY).toFixed(2)}) scale(${s.steamScale.toFixed(3)}) translate(81, 45)`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'thinking' && st !== 'oops') ? '1' : '0');
        r.eyeThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.mouth.setAttribute('d', st === 'done' ? 'M -8.5 -4.0 Q 0 6.5, 8.5 -4.2' : (st === 'oops' ? 'M -6.0 1.2 Q 0 -5.2, 6.0 1.0' : (st === 'thinking' ? 'M -4.2 -2.2 Q 0 -1.8, 4.2 -2.8' : 'M -5.4 -2.8 Q -0.1 0.5, 5.4 -3.4')));
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#fff4a3" stroke="#d94f30" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#62e6fe" stroke="#2e548a" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 40) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 46) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'cactus',
    no: '#18',
    clientAvatarIndex: 18,
    name: '仙人掌伙伴',
    sub: '暖杏底 · 绿身红花 · 左蓝右红光',
    refUri: '',
    copy: {
      idle:     '随时待命，点我试试',
      thinking: '正在梳理最佳方案…',
      coding:   '火力全开写代码中…',
      done:     '全部跑通，开花庆祝！',
      oops:     '这里有个小刺卡住了',
    },
    bubble: {
      idle:     '有刺，但很靠谱！',
      thinking: '嗯…让我盘一下逻辑',
      coding:   '刷刷刷，快跑通了！',
      done:     '搞定！开花庆祝 ✨',
      oops:     '哎呀！等我修一下',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#fcece7"/>
            <stop offset="55%" stop-color="#fde2c5"/>
            <stop offset="100%" stop-color="#fed9a7"/>
          </linearGradient>
          <linearGradient id="body-${uid}" x1="0.1" y1="0.1" x2="0.95" y2="0.9">
            <stop offset="0%" stop-color="#a5ca6f"/>
            <stop offset="55%" stop-color="#8eb358"/>
            <stop offset="100%" stop-color="#70934a"/>
          </linearGradient>
          <linearGradient id="pot-${uid}" x1="0" y1="0" x2="1" y2="0.4">
            <stop offset="0%" stop-color="#ff7966"/>
            <stop offset="65%" stop-color="#f2644e"/>
            <stop offset="100%" stop-color="#cf4b39"/>
          </linearGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>
          <circle cx="104" cy="108" r="76" fill="#fff4e4" opacity="0.42"/>
          <g class="fx-layer"></g>

          <g class="rig-root" transform="translate(100, 178)">
            <g class="rig-arm-l" transform="translate(-32, -62)">
              <path d="M 8 6 C -16 6, -34 -4, -34 -26 L -34 -50 C -34 -64, -14 -64, -14 -50 L -14 -24 C -14 -16, -6 -12, 10 -12 Z"
                    fill="url(#body-${uid})"/>
              <path d="M -32 -49 L -32 -26 C -32 -7, -18 2, 0 4"
                    fill="none" stroke="#62e6fe" stroke-width="3.6" stroke-linecap="round" opacity="0.92"/>
              <path d="M -35 -36 L -40 -38 M -25 -59 L -26 -64" stroke="#d9c095" stroke-width="2" stroke-linecap="round"/>
            </g>

            <g class="rig-arm-r" transform="translate(36, -42)">
              <path d="M -8 -16 C 14 -18, 28 -8, 26 12 C 25 22, 12 24, 9 13 C 7 5, 2 2, -10 2 Z"
                    fill="#87ab54"/>
              <path d="M 6 -14 C 21 -12, 27 -2, 25 12"
                    fill="none" stroke="#fa6756" stroke-width="3.4" stroke-linecap="round"/>
              <path d="M 27 0 L 32 1" stroke="#d9c095" stroke-width="2" stroke-linecap="round"/>
            </g>

            <g class="rig-body">
              <path d="M -38 8 C -44 -28, -46 -88, -36 -116 C -26 -144, 24 -146, 38 -116 C 50 -88, 46 -26, 38 8 Z"
                    fill="url(#body-${uid})"/>
              <path d="M -18 -128 C -23 -88, -22 -36, -16 4" fill="none" stroke="#789c4d" stroke-width="2.4" opacity="0.45"/>
              <path d="M 16 -128 C 22 -88, 22 -36, 16 4" fill="none" stroke="#789c4d" stroke-width="2.4" opacity="0.45"/>
              <path d="M -36 -114 C -44 -86, -42 -28, -37 4" fill="none" stroke="#62e6fe" stroke-width="4.2" stroke-linecap="round" opacity="0.92"/>
              <path d="M 35 -116 C 47 -86, 45 -28, 37 4" fill="none" stroke="#fa6756" stroke-width="4.2" stroke-linecap="round" opacity="0.94"/>
              <path d="M 43 -95 L 49 -98 M 46 -68 L 52 -69 M -41 -62 L -46 -63" stroke="#d8be92" stroke-width="2" stroke-linecap="round"/>
            </g>

            <g class="rig-flower" transform="translate(-26, -124)">
              <g transform="rotate(-24)">
                <ellipse cx="-14" cy="-2" rx="14" ry="11" fill="#fc6253"/>
                <ellipse cx="14" cy="-3" rx="14" ry="11" fill="#fa5749"/>
                <ellipse cx="0" cy="-14" rx="12" ry="14" fill="#ff7060"/>
                <ellipse cx="-9" cy="10" rx="11" ry="9" fill="#e54c3e"/>
                <ellipse cx="10" cy="9" rx="11" ry="9" fill="#eb5344"/>
                <path d="M -25 -6 C -26 -14, -18 -20, -10 -20" fill="none" stroke="#62e6fe" stroke-width="2.6" stroke-linecap="round"/>
                <circle cx="0" cy="-2" r="7.5" fill="#fdde43"/>
                <circle cx="-2" cy="-4" r="2.2" fill="#fff7b2"/>
              </g>
            </g>

            <g class="rig-face" transform="translate(2, -80)">
              <g class="eyes-open">
                <g class="eye-l" transform="translate(-17, -2) rotate(-7)">
                  <ellipse cx="0" cy="0" rx="9.5" ry="11.5" fill="#1b1a24"/>
                  <circle cx="3.2" cy="-3.5" r="3.4" fill="#ffffff"/>
                  <circle cx="-2.5" cy="4.2" r="1.4" fill="#62e6fe" opacity="0.7"/>
                </g>
                <g class="eye-r" transform="translate(17, 1) rotate(7)">
                  <ellipse cx="0" cy="0" rx="9.5" ry="11.5" fill="#1b1a24"/>
                  <circle cx="3.2" cy="-3.5" r="3.4" fill="#ffffff"/>
                  <circle cx="-2.5" cy="4.2" r="1.4" fill="#fa6756" opacity="0.7"/>
                </g>
              </g>
              <g class="eyes-happy" opacity="0">
                <path d="M -25 2 Q -17 -10, -8 1" fill="none" stroke="#1b1a24" stroke-width="4.2" stroke-linecap="round"/>
                <path d="M 8 3 Q 17 -9, 25 2" fill="none" stroke="#1b1a24" stroke-width="4.2" stroke-linecap="round"/>
              </g>
              <g class="eyes-oops" opacity="0">
                <path d="M -23 -7 L -11 5 M -11 -7 L -23 5" stroke="#1b1a24" stroke-width="3.8" stroke-linecap="round"/>
                <path d="M 11 -5 L 23 7 M 23 -5 L 11 7" stroke="#1b1a24" stroke-width="3.8" stroke-linecap="round"/>
              </g>
              <path class="mouth" d="M -6 14 Q 0 21, 7 14" fill="none" stroke="#22212b" stroke-width="3.2" stroke-linecap="round"/>
            </g>

            <g class="rig-pot" transform="translate(0, 6)">
              <rect x="-56" y="-8" width="112" height="32" rx="11" fill="url(#pot-${uid})"/>
              <path d="M -54 -2 L -54 14" stroke="#62e6fe" stroke-width="3.5" stroke-linecap="round" opacity="0.85"/>
              <rect x="-46" y="10" width="92" height="22" rx="6" fill="#d95240"/>
            </g>
          </g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { sx: 1, sy: 1, rot: 0, tx: 0, ty: 0, armL: 0, armR: 0, flw: 0, fxX: 2, fxY: -80 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.rig-root'),
        armL: host.querySelector('.rig-arm-l'),
        armR: host.querySelector('.rig-arm-r'),
        flower: host.querySelector('.rig-flower'),
        face: host.querySelector('.rig-face'),
        eyeL: host.querySelector('.eye-l'),
        eyeR: host.querySelector('.eye-r'),
        eyesOpen: host.querySelector('.eyes-open'),
        eyesHappy: host.querySelector('.eyes-happy'),
        eyesOops: host.querySelector('.eyes-oops'),
        mouth: host.querySelector('.mouth'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tSx = 1 + Math.sin(t * 2.6) * 0.02 + pokeWave * 0.14;
      let tSy = 1 - Math.sin(t * 2.6) * 0.02 - pokeWave * 0.14;
      let tRot = inst.mouseX * 4.5 + Math.sin(t * 1.4) * 1.8;
      let tTx = inst.mouseX * 4;
      let tTy = Math.sin(t * 2.6) * 1.8;
      let tArmL = Math.sin(t * 2.2) * 5;
      let tArmR = Math.cos(t * 2.2) * 5;
      let tFlw = Math.sin(t * 2.8 - 0.6) * 6 + pokeWave * 18;
      let faceX = 2 + inst.mouseX * 8;
      let faceY = -80 + inst.mouseY * 5;
      let mouthD = 'M -6 14 Q 0 21, 7 14';

      if (st === 'thinking') {
        tRot = -8 + Math.sin(t * 1.8) * 2.5;
        tArmL = -16 + Math.sin(t * 2.5) * 4;
        tArmR = 10;
        tFlw = t * 28;
        faceX = -3 + Math.sin(t * 1.6) * 3;
        faceY = -84;
        mouthD = 'M -4 16 Q 1 15, 5 17';
      } else if (st === 'coding') {
        const beat = Math.sin(t * 15);
        tSy = 1 + beat * 0.035;
        tSx = 1 - beat * 0.025;
        tRot = Math.sin(t * 7.5) * 3.2;
        tArmL = -12 + beat * 14;
        tArmR = 8 - beat * 16;
        tFlw = beat * 10;
        faceY = -78 + beat * 1.5;
        mouthD = 'M -5 15 Q 0 18, 5 15';
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 6.2));
        tTy = -hop * 14;
        tSy = 1 + (hop - 0.4) * 0.1;
        tSx = 1 - (hop - 0.4) * 0.08;
        tArmL = -24 + Math.sin(t * 12) * 12;
        tArmR = -35 - Math.sin(t * 12) * 12;
        tFlw = Math.sin(t * 10) * 16;
        mouthD = 'M -8 13 Q 0 24, 8 13';
      } else if (st === 'oops') {
        const shake = Math.sin(t * 36) * 5;
        tTx = shake;
        tRot = shake * 1.2;
        tArmL = 22;
        tArmR = 26;
        tFlw = -28 + Math.sin(t * 20) * 8;
        mouthD = 'M -6 19 Q 0 13, 6 19';
      }

      const k = Math.min(1, dt * 11);
      s.sx += (tSx - s.sx) * k;
      s.sy += (tSy - s.sy) * k;
      s.rot += (tRot - s.rot) * k;
      s.tx += (tTx - s.tx) * k;
      s.ty += (tTy - s.ty) * k;
      s.armL += (tArmL - s.armL) * k;
      s.armR += (tArmR - s.armR) * k;
      s.flw += (tFlw - s.flw) * k;
      s.fxX += (faceX - s.fxX) * k;
      s.fxY += (faceY - s.fxY) * k;

      const blink = (st !== 'done' && st !== 'oops' && (t % 3.6) > 3.46) ? 0.12 : 1;
      const squint = st === 'coding' ? 0.72 : (st === 'thinking' ? 0.85 : 1);
      const flwScale = st === 'done' ? (1.16 + Math.sin(t * 10) * 0.08) : 1;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(178 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        r.armL.setAttribute('transform', `translate(-32, -62) rotate(${s.armL.toFixed(2)})`);
        r.armR.setAttribute('transform', `translate(36, -42) rotate(${s.armR.toFixed(2)})`);
        r.flower.setAttribute('transform', `translate(-26, -124) rotate(${s.flw.toFixed(2)}) scale(${flwScale.toFixed(3)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeL.setAttribute('transform', `translate(-17, -2) rotate(-7) scale(1, ${(blink * squint).toFixed(3)})`);
        r.eyeR.setAttribute('transform', `translate(17, 1) rotate(7) scale(1, ${(blink * squint).toFixed(3)})`);
        r.eyesOpen.setAttribute('opacity', (st === 'done' || st === 'oops') ? '0' : '1');
        r.eyesHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.mouth.setAttribute('d', mouthD);

        if (st === 'thinking') {
          const y1 = 28 + Math.sin(t * 5) * 4, y2 = 22 + Math.sin(t * 5 + 1.2) * 4, y3 = 28 + Math.sin(t * 5 + 2.4) * 4;
          const fx = effectNodes(r.fx, `<circle cx="144" r="4.5" fill="#62e6fe"/><circle cx="158" r="5.5" fill="#fa6756"/><circle cx="172" r="4.5" fill="#fdde43"/>`);
          fx[0].setAttribute('cy', y1.toFixed(1));
          fx[1].setAttribute('cy', y2.toFixed(1));
          fx[2].setAttribute('cy', y3.toFixed(1));
        } else if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#fa6756" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#1dc0ff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(154, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(42, 46) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else if (st === 'oops') {
          const dy = (t * 22) % 16;
          const fx = effectNodes(r.fx, `<path fill="#62e6fe"/>`);
          fx[0].setAttribute('d', `M 152 ${(46 + dy).toFixed(1)} Q 157 ${(54 + dy).toFixed(1)}, 152 ${(60 + dy).toFixed(1)} Q 147 ${(54 + dy).toFixed(1)}, 152 ${(46 + dy).toFixed(1)} Z`);
          fx[0].setAttribute('opacity', (1 - dy / 16).toFixed(2));
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'tome',
    no: '#19',
    clientAvatarIndex: 19,
    name: 'Tome',
    sub: '暖奶黄底 · 1:1 零黑边深蓝金角魔法书 · 尖头红金搭扣 · 灵动双眉大眼',
    refUri: '',
    copy: {
      idle:     '晃着红丝带书签轻轻站稳，大眼睛好奇待命',
      thinking: '挑起小眉轻弹搭扣翻动书页，正在检索典籍思索中…',
      coding:   '小短靴哒哒快跑，书页飞速检索与撰写中！',
      done:     '欢快离地一跃红书签高高甩起，完美结章 ✨',
      oops:     '哎呀书页一抖搭扣弹松了，马上重新翻顺！',
    },
    bubble: {
      idle:     '你好！我是魔法书 Tome，想查资料还是写文档都交给我～',
      thinking: '哗啦啦翻页检索中，马上从书库里找最准的答案…',
      coding:   '哒哒哒赶工中，这一章很快就写好！',
      done:     '合上金扣，完美收官 ✨',
      oops:     '哎呀书签打了个结，这就帮你整理顺溜！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="tom-bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#fdefe8"/>
            <stop offset="56%" stop-color="#fde8d3"/>
            <stop offset="100%" stop-color="#fedca8"/>
          </linearGradient>
          <!-- Smooth cyan-left -> coral-right outer rim halo (zero black outer outline!) -->
          <linearGradient id="tom-rim-${uid}" x1="0.06" y1="0.35" x2="0.94" y2="0.45">
            <stop offset="0%" stop-color="#2ec5ff"/>
            <stop offset="42%" stop-color="#4bb8fa"/>
            <stop offset="62%" stop-color="#f2737c"/>
            <stop offset="100%" stop-color="#fd5856"/>
          </linearGradient>
          <linearGradient id="tom-cover-${uid}" x1="0.1" y1="0.05" x2="0.88" y2="0.95">
            <stop offset="0%" stop-color="#2c3e68"/>
            <stop offset="55%" stop-color="#25355a"/>
            <stop offset="100%" stop-color="#1d2a49"/>
          </linearGradient>
          <linearGradient id="tom-spine-${uid}" x1="0.0" y1="0.5" x2="1.0" y2="0.5">
            <stop offset="0%" stop-color="#2e426e"/>
            <stop offset="55%" stop-color="#243458"/>
            <stop offset="100%" stop-color="#192540"/>
          </linearGradient>
          <linearGradient id="tom-page-${uid}" x1="0.0" y1="0.0" x2="1.0" y2="1.0">
            <stop offset="0%" stop-color="#fff4e5"/>
            <stop offset="60%" stop-color="#fae9d2"/>
            <stop offset="100%" stop-color="#efd7b8"/>
          </linearGradient>
          <linearGradient id="tom-gold-${uid}" x1="0.1" y1="0.0" x2="0.9" y2="1.0">
            <stop offset="0%" stop-color="#ffd982"/>
            <stop offset="55%" stop-color="#fcc562"/>
            <stop offset="100%" stop-color="#e59e38"/>
          </linearGradient>
          <linearGradient id="tom-red-${uid}" x1="0.1" y1="0.0" x2="0.9" y2="1.0">
            <stop offset="0%" stop-color="#f75d59"/>
            <stop offset="60%" stop-color="#df4346"/>
            <stop offset="100%" stop-color="#bc2d34"/>
          </linearGradient>
          <linearGradient id="tom-sweat-${uid}" x1="0.2" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#8ce8ff"/>
            <stop offset="45%" stop-color="#3bc9ff"/>
            <stop offset="100%" stop-color="#159cf5"/>
          </linearGradient>
          <clipPath id="tom-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="tom-eyel-clip-${uid}">
            <ellipse cx="74" cy="68" rx="13.2" ry="16.5" transform="rotate(14 74 68)"/>
          </clipPath>
          <clipPath id="tom-eyer-clip-${uid}">
            <ellipse cx="117" cy="83" rx="12.6" ry="15.8" transform="rotate(14 117 83)"/>
          </clipPath>
        </defs>
        <g clip-path="url(#tom-clip-${uid})">
          <rect width="200" height="200" fill="url(#tom-bg-${uid})"/>

          <!-- Half-body close-up framing: bleeds naturally off circular bottom edge -->

          <!-- MAIN BOOK ROOT (1:1 200x200 world coords, pivots around (96, 106)) -->
          <g class="tom-root" transform="translate(0, 0)">
            <!-- LAYER 1: TWO CUTE ROUNDED STUBBY BOOTS -->
            <g class="tom-foot-l">
              <path d="M 53 148 L 69 152 L 60 177 C 56 184, 46 185, 40 179 C 34 173, 36 164, 43 161 L 48 159 Z"
                    transform="translate(-3.0, 0.5)" fill="#35c4fe"/>
              <path d="M 53 148 L 69 152 L 60 177 C 56 184, 46 185, 40 179 C 34 173, 36 164, 43 161 L 48 159 Z"
                    fill="#272836"/>
              <path d="M 53 148 L 69 152 L 66 159 L 50 155 Z" fill="#171822" opacity="0.72"/>
              <ellipse cx="44.5" cy="166.5" rx="4.6" ry="2.2" transform="rotate(-32 44.5 166.5)" fill="#6b6e85" opacity="0.65"/>
            </g>
            <g class="tom-foot-r">
              <path d="M 107 161 L 125 165 L 128 171 C 136 174, 138 182, 132 186 C 125 190, 114 188, 111 180 L 107 161 Z"
                    transform="translate(2.8, 0.5)" fill="#fd5a58"/>
              <path d="M 107 161 L 125 165 L 128 171 C 136 174, 138 182, 132 186 C 125 190, 114 188, 111 180 L 107 161 Z"
                    fill="#272836"/>
              <path d="M 107 161 L 125 165 L 126 172 L 109 168 Z" fill="#171822" opacity="0.72"/>
              <ellipse cx="128" cy="177.5" rx="4.4" ry="2.1" transform="rotate(28 128 177.5)" fill="#6b6e85" opacity="0.65"/>
            </g>

            <!-- LAYER 2: UNIFIED LINELESS 1:1 SPELLBOOK BODY -->
            <g class="tom-book">
              <!-- Smooth continuous cyan-to-coral outer halo (zero black outline!) -->
              <path d="M 52 8
                       C 56 6, 62 6, 68 8
                       L 156 29
                       C 162 31, 165 35, 164 41
                       L 175 45
                       C 182 48, 184 53, 182 60
                       L 152 170
                       C 149 176, 144 178, 136 176
                       L 28 148
                       C 16 144, 11 134, 15 122
                       L 47 16
                       C 48 12, 50 9, 52 8 Z"
                    fill="url(#tom-rim-${uid})"/>

              <!-- Back hardcover board (peeking cleanly behind right & bottom pages!) -->
              <path d="M 157 40 L 173 46 C 178 48, 180 53, 178 59 L 148 167 C 146 172, 142 174, 136 172 L 32 145 C 21 142, 16 134, 19 124 L 46 38 Z"
                    fill="#1d2945"/>

              <!-- Curved thick warm-cream page block (right side + bottom gutter!) -->
              <path d="M 154 42 L 170 50 C 173 52, 174 55, 173 59 L 145 162 C 144 166, 140 168, 135 167 L 35 142 C 26 139, 23 132, 26 127 L 32 124 L 130 148 L 154 42 Z"
                    fill="url(#tom-page-${uid})"/>
              <!-- Soft inner shadow cast by front cover onto pages -->
              <path d="M 32 125 L 128 148 L 156 42 L 160 45 L 133 153 L 28 129 Z" fill="#cbb69d" opacity="0.58"/>
              <!-- Delicate curved page-stack layer lines (right & bottom) -->
              <path d="M 161 48 L 136 155 M 166 51 L 141 159" stroke="#dcc7ae" stroke-width="1.5" stroke-linecap="round"/>
              <path d="M 29 131 L 134 157 M 31 136 L 136 162" stroke="#dcc7ae" stroke-width="1.5" stroke-linecap="round"/>
              <!-- Articulated fluttering cream page leaf fanning smoothly out of the right page block in thinking! -->
              <g class="tom-page-flip" opacity="0">
                <path d="M 154 44 C 174 44, 186 52, 188 64 L 164 154 C 156 152, 145 152, 132 148 Z"
                      fill="#fffaf0" stroke="#e4cda9" stroke-width="1.8" stroke-linejoin="round"/>
                <path d="M 158 62 L 176 68 M 154 78 L 172 84 M 150 94 L 168 100" stroke="#d8bfa0" stroke-width="2.0" stroke-linecap="round"/>
              </g>

              <!-- CORAL-RED NOTCHED RIBBON BOOKMARK (anchored snugly into bottom pages at (88, 141)) -->
              <g class="tom-ribbon">
                <path d="M 81 140 L 99 144 L 91 174 L 83 166 L 76 173 C 75 160, 77 148, 81 140 Z"
                      fill="url(#tom-red-${uid})" stroke="#4c1922" stroke-width="1.7" stroke-linejoin="round"/>
                <!-- Subtle shadow right where ribbon exits pages -->
                <path d="M 81 140 L 99 144 L 97.5 149 L 79.8 145 Z" fill="#8f2128" opacity="0.45"/>
              </g>

              <!-- ROUNDED LEFT LEATHER SPINE + 3 GOLDEN SPINE BANDS -->
              <path d="M 52 13 C 55 10, 60 10, 65 11 L 31 128 C 24 128, 19 131, 18 135 C 16 131, 16 127, 18 122 L 49 18 C 50 15, 51 14, 52 13 Z"
                    fill="url(#tom-spine-${uid})"/>
              <!-- 3 curved gold spine bands (exact 1:1 grid placement!) -->
              <path d="M 41 33 C 46 30, 52 30, 56 33 L 55 37 C 51 34.5, 45 34.5, 40 37.5 Z" fill="url(#tom-gold-${uid})"/>
              <path d="M 32 64 C 37 61, 43 61, 47 64 L 46 68 C 42 65.5, 36 65.5, 31 68.5 Z" fill="url(#tom-gold-${uid})"/>
              <path d="M 22 96 C 27 93, 33 93, 37 96 L 36 100 C 32 97.5, 26 97.5, 21 100.5 Z" fill="url(#tom-gold-${uid})"/>

              <!-- FRONT DEEP-NAVY HARDCOVER (exact 1:1 3/4 tilt, lineless!) -->
              <path d="M 65 11
                       L 154 32
                       C 159 33.5, 161 37.5, 159.5 43
                       L 131 144
                       C 129.5 149, 125.5 151, 120 149.5
                       L 31 128
                       C 27 127, 26 124, 27.5 119
                       L 58 16
                       C 59.5 12, 62 10.5, 65 11 Z"
                    fill="url(#tom-cover-${uid})"/>
              <!-- Spine hinge groove line -->
              <path d="M 62 14 L 30 124" stroke="#18233d" stroke-width="2.2" stroke-linecap="round" opacity="0.85"/>

              <!-- CONTINUOUS THIN GOLD INNER BORDER + 4 SCALLOPED GOLD CORNER PLATES WITH RIVETS -->
              <path d="M 67 16 L 152 36 L 126 143 L 35 122 Z"
                    fill="none" stroke="url(#tom-gold-${uid})" stroke-width="2.1" stroke-linejoin="round"/>
              <!-- Top-Left gold corner plate -->
              <path d="M 66 14 L 77 17 C 79 18, 78 21, 75 23 C 72 25, 70 28, 67 28 L 64 31 L 60 30 Z"
                    fill="url(#tom-gold-${uid})"/>
              <circle cx="68.5" cy="19.2" r="1.5" fill="#c9852a"/>
              <!-- Top-Right gold corner plate -->
              <path d="M 154 35 L 143 32 C 140 31.5, 139 34, 141 37 C 143 40, 145 43, 146 47 L 149 52 L 152 50 Z"
                    fill="url(#tom-gold-${uid})"/>
              <circle cx="150.2" cy="39.0" r="1.5" fill="#c9852a"/>
              <!-- Bottom-Left gold corner plate -->
              <path d="M 33 123 L 45 126 C 48 126.5, 49 124, 47 121 C 45 118, 43 115, 42 111 L 39 107 L 36 109 Z"
                    fill="url(#tom-gold-${uid})"/>
              <circle cx="37.8" cy="119.8" r="1.5" fill="#c9852a"/>
              <!-- Bottom-Right gold corner plate -->
              <path d="M 127 144 L 115 141 C 112 140.5, 112 137.5, 115 135 C 118 133, 121 130, 123 127 L 127 125 L 131 127 Z"
                    fill="url(#tom-gold-${uid})"/>
              <circle cx="123.5" cy="139.2" r="1.5" fill="#c9852a"/>

              <!-- POINTED CHEVRON CORAL-RED CLASP STRAP + GOLD NOSE TRIM & SNAP BUTTON -->
              <g class="tom-clasp">
                <!-- Soft cast shadow under clasp on pages -->
                <path d="M 142 96 L 166 104 L 162 122 L 138 112 Z" fill="#825e52" opacity="0.34"/>
                <!-- Outer gold chevron trim nose -->
                <path d="M 143 85 C 149 85, 168 92, 173 96 C 177 99, 176 111, 171 117 C 167 121, 162 120, 160 116 L 161 112 L 140 107 C 136 106, 131 99, 132 95 C 132 91, 138 85, 143 85 Z"
                      fill="url(#tom-gold-${uid})"/>
                <!-- Inner vibrant coral-red strap body -->
                <path d="M 145 87.5 L 171 96.5 C 175 98, 175 109, 170 115.5 C 167 119, 163 119, 161 115 L 162 109 L 141 104.5 C 138 103.5, 134.5 98.5, 135 95.5 C 135.5 92.5, 140.5 87.5, 145 87.5 Z"
                      fill="url(#tom-red-${uid})"/>
                <!-- Round gold snap button -->
                <circle cx="143.5" cy="96.5" r="4.0" fill="url(#tom-gold-${uid})"/>
                <circle cx="142.3" cy="95.3" r="1.4" fill="#fff2b8" opacity="0.85"/>
              </g>

              <!-- 1:1 SOULFUL FACE ON FRONT COVER (with cute twin eyebrows + tilted blush!) -->
              <g class="tom-face">
                <!-- Tiny tilted warm-coral blush dashes -->
                <ellipse cx="58" cy="82" rx="4.4" ry="1.9" transform="rotate(18 58 82)" fill="#fe967c"/>
                <ellipse cx="122" cy="103" rx="4.2" ry="1.8" transform="rotate(12 122 103)" fill="#fe967c"/>

                <!-- Delicate twin eyebrows (animate expressively!) -->
                <path class="tom-brow-l" d="M 75 41 Q 83 36, 91 41" fill="none" stroke="#161f36" stroke-width="2.6" stroke-linecap="round"/>
                <path class="tom-brow-r" d="M 119 52 Q 126 51, 130 58" fill="none" stroke="#161f36" stroke-width="2.6" stroke-linecap="round"/>

                <!-- OPEN HUGE EXPRESSIVE EYES -->
                <g class="tom-eyes-open">
                  <!-- Left eye -->
                  <ellipse cx="74" cy="68" rx="13.2" ry="16.5" transform="rotate(14 74 68)" fill="#ffffff"/>
                  <g clip-path="url(#tom-eyel-clip-${uid})">
                    <g class="tom-pupill">
                      <ellipse cx="79" cy="66" rx="8.4" ry="10.8" transform="rotate(14 79 66)" fill="#2d1f21"/>
                      <circle cx="77.2" cy="61.0" r="2.9" fill="#ffffff"/>
                    </g>
                  </g>
                  <path d="M 65 57 C 71 50.5, 81 51, 86 57.5" fill="none" stroke="#1a1d2b" stroke-width="2.8" stroke-linecap="round"/>

                  <!-- Right eye -->
                  <ellipse cx="117" cy="83" rx="12.6" ry="15.8" transform="rotate(14 117 83)" fill="#ffffff"/>
                  <g clip-path="url(#tom-eyer-clip-${uid})">
                    <g class="tom-pupilr">
                      <ellipse cx="121.5" cy="81" rx="8.0" ry="10.2" transform="rotate(14 121.5 81)" fill="#2d1f21"/>
                      <circle cx="119.8" cy="76.2" r="2.7" fill="#ffffff"/>
                    </g>
                  </g>
                  <path d="M 108 72 C 114 66, 124 66.5, 129 73" fill="none" stroke="#1a1d2b" stroke-width="2.8" stroke-linecap="round"/>
                </g>

                <!-- BLINK -->
                <g class="tom-eyes-blink" opacity="0">
                  <path d="M 62 67 Q 74 76, 86 71" fill="none" stroke="#ffffff" stroke-width="4.0" stroke-linecap="round"/>
                  <path d="M 105 82 Q 117 91, 129 86" fill="none" stroke="#ffffff" stroke-width="4.0" stroke-linecap="round"/>
                </g>

                <!-- DONE HAPPY ^ ^ -->
                <g class="tom-eyes-done" opacity="0">
                  <path d="M 62 70 Q 75 54, 86 74" fill="none" stroke="#ffffff" stroke-width="4.4" stroke-linecap="round"/>
                  <path d="M 105 85 Q 118 69, 129 89" fill="none" stroke="#ffffff" stroke-width="4.4" stroke-linecap="round"/>
                </g>

                <!-- OOPS > < + BIG BOLD LINELESS SKY-BLUE SWEAT DROP (crystal clear at 28px!) -->
                <g class="tom-eyes-oops" opacity="0">
                  <path d="M 64 58 L 82 69 L 62 76" fill="none" stroke="#ffffff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 127 77 L 108 82 L 124 94" fill="none" stroke="#ffffff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                  <g class="tom-sweat">
                    <path d="M 134 38 C 134 38, 145 54, 145 61.5 C 145 68.2, 140 73, 134 73 C 128 73, 123 68.2, 123 61.5 C 123 54, 134 38, 134 38 Z"
                          fill="url(#tom-sweat-${uid})"/>
                    <ellipse cx="130.6" cy="59.0" rx="2.8" ry="5.4" transform="rotate(-10 130.6 59.0)" fill="#ffffff" opacity="0.92"/>
                  </g>
                </g>
              </g>
            </g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, ribRot: 0, claspRot: 0, fl: 0, fr: 0, browL: 0, browR: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.tom-root'),
        shadow: host.querySelector('.tom-shadow'),
        book: host.querySelector('.tom-book'),
        ribbon: host.querySelector('.tom-ribbon'),
        clasp: host.querySelector('.tom-clasp'),
        pageFlip: host.querySelector('.tom-page-flip'),
        footL: host.querySelector('.tom-foot-l'),
        footR: host.querySelector('.tom-foot-r'),
        browL: host.querySelector('.tom-brow-l'),
        browR: host.querySelector('.tom-brow-r'),
        eyesOpen: host.querySelector('.tom-eyes-open'),
        pupilL: host.querySelector('.tom-pupill'),
        pupilR: host.querySelector('.tom-pupilr'),
        eyesBlink: host.querySelector('.tom-eyes-blink'),
        eyesDone: host.querySelector('.tom-eyes-done'),
        eyesOops: host.querySelector('.tom-eyes-oops'),
        sweat: host.querySelector('.tom-sweat'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      let tTx = mx * 1.4;
      let tTy = Math.sin(t * 2.1) * 2.2 + my * 0.9;
      let tRot = Math.sin(t * 1.5) * 1.8 + mx * 2.0 + pokeWave * 8.0;
      let tRib = Math.sin(t * 2.3 - 0.5) * 8.0 - pokeWave * 16.0;
      let tClasp = Math.sin(t * 2.1) * 1.5 - pokeWave * 10.0;
      let tFl = Math.sin(t * 2.1) * 3.0;
      let tFr = -Math.sin(t * 2.1) * 3.0;
      let tBrowL = 0, tBrowR = 0;
      let tFxX = mx * 2.0, tFxY = my * 1.4;

      if (st === 'thinking') {
        // Book leans back inquisitively, clasp flaps open/shut rhythmically as pages flip inside its mind!
        const flipPulse = Math.abs(Math.sin(t * 3.6));
        tRot = -6.0 + Math.sin(t * 1.4) * 2.2;
        tTy = -2.4 + Math.sin(t * 1.6) * 1.8;
        tClasp = -26.0 * (0.45 + 0.55 * flipPulse);
        tRib = Math.sin(t * 2.2) * 14.0;
        tBrowL = -3.8;
        tBrowR = 1.6;
        tFxX = -2.6 + Math.sin(t * 1.4) * 1.2;
        tFxY = -4.2;
      } else if (st === 'coding') {
        const step = Math.sin(t * 10.5);
        tTy = -Math.abs(step) * 4.5 + 1.0;
        tRot = 2.0 + step * 4.5;
        tFl = step * 18.0;
        tFr = -step * 18.0;
        tRib = -step * 16.0;
        tClasp = Math.abs(step) * 5.0;
        tBrowL = 1.8; tBrowR = 1.8;
        tFxX = Math.sin(t * 4.6) * 3.6;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.0));
        tTy = -hop * 7.2;
        tRot = Math.sin(t * 5.0) * 6.5;
        tFl = -hop * 14.0;
        tFr = hop * 14.0;
        tRib = Math.sin(t * 6.2) * 24.0;
        tBrowL = -2.4; tBrowR = -2.4;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 26) * 2.2;
        tTx = sh;
        tRot = 6.5 + sh * 1.4;
        tClasp = -18.0 + Math.sin(t * 20) * 7.0;
        tRib = 22.0 + Math.sin(t * 20) * 9.0;
        tFl = -12.0; tFr = 12.0;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 15 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.ribRot += (tRib - s.ribRot) * k;
      s.claspRot += (tClasp - s.claspRot) * k;
      s.fl += (tFl - s.fl) * k; s.fr += (tFr - s.fr) * k;
      s.browL += (tBrowL - s.browL) * k; s.browR += (tBrowR - s.browR) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.1) > 3.96);
      const px = st === 'coding' ? Math.sin(t * 5.0) * 3.4 : (st === 'thinking' ? s.fxX : s.fxX * 1.0);
      const py = st === 'thinking' ? s.fxY : (st === 'coding' ? 1.0 : s.fxY * 0.9);

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(97 + s.tx).toFixed(2)}, ${(132 + s.ty).toFixed(2)}) scale(1.16) rotate(${s.rot.toFixed(2)}) translate(-96, -96)`);
        if (r.shadow) {
          const lift = Math.max(0, -s.ty);
          const shSc = Math.max(0.68, 1 - lift * 0.032);
          r.shadow.setAttribute('transform', `translate(94, 184) scale(${shSc.toFixed(2)}, ${shSc.toFixed(2)}) translate(-94, -184)`);
        }
        r.ribbon.setAttribute('transform', `translate(89, 142) rotate(${s.ribRot.toFixed(2)}) translate(-89, -142)`);
        r.clasp.setAttribute('transform', `translate(166, 102) rotate(${s.claspRot.toFixed(2)}) translate(-166, -102)`);
        if (r.pageFlip) {
          if (st === 'thinking') {
            const ph = (t * 1.45) % 1;
            const fan = Math.sin(ph * Math.PI);
            const ang = -14 + fan * 22;
            const sx = 0.25 + fan * 0.85;
            r.pageFlip.setAttribute('opacity', (0.25 + fan * 0.75).toFixed(2));
            r.pageFlip.setAttribute('transform', `translate(144, 96) rotate(${ang.toFixed(1)}) scale(${sx.toFixed(2)}, 1) translate(-144, -96)`);
          } else {
            r.pageFlip.setAttribute('opacity', '0');
          }
        }
        r.footL.setAttribute('transform', `translate(60, 152) rotate(${s.fl.toFixed(2)}) translate(-60, -152)`);
        r.footR.setAttribute('transform', `translate(116, 164) rotate(${s.fr.toFixed(2)}) translate(-116, -164)`);
        if (r.browL) r.browL.setAttribute('transform', `translate(0, ${s.browL.toFixed(2)})`);
        if (r.browR) r.browR.setAttribute('transform', `translate(0, ${s.browR.toFixed(2)})`);
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.pupilL.setAttribute('transform', `translate(${px.toFixed(2)}, ${py.toFixed(2)})`);
        r.pupilR.setAttribute('transform', `translate(${px.toFixed(2)}, ${py.toFixed(2)})`);
        if (r.sweat && st === 'oops') {
          r.sweat.setAttribute('transform', `translate(0, ${(Math.sin(t * 4.5) * 2.2).toFixed(2)})`);
        }
        if (st === 'done') {
          const sc1 = 0.65 + 0.55 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.65 + 0.55 * Math.abs(Math.cos(t * 5.2));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -13 L4.1 -4.1 L13 0 L4.1 4.1 L0 13 L-4.1 4.1 L-13 0 L-4.1 -4.1 Z" fill="#fd5a56" stroke="#ffffff" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#35c4fe" stroke="#ffffff" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(26, 36) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(174, 152) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'mochi',
    no: '#20',
    clientAvatarIndex: 20,
    name: 'Mochi · 柴犬剑客',
    sub: '柔薰紫暖粉渐变 · 无黑边饱满圆柴脸 · 领结藏青围巾 · 玩具木刀',
    refUri: '',
    copy: {
      idle:     '背着小木刀摇着尾巴，自信待命中',
      thinking: '微微歪头轻眨豆豆眉，沉着构思招式…',
      coding:   '柴尾高速摇摆，一刀切开复杂难题！',
      done:     '收刀欢快一跳！柴式自信微笑交付',
      oops:     '哎呀一惊！尖耳向后一撇稳住阵脚',
    },
    bubble: {
      idle:     '汪！背好小木刀，随时为你开路～',
      thinking: '嗯…这一招先收势想想破局点',
      coding:   '唰唰唰！杂乱需求一剑理顺',
      done:     '漂亮收刀！快揉揉我圆滚滚的脸 ✨',
      oops:     '险些绊倒，马上重整阵脚搞定！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#895693"/>
            <stop offset="56%" stop-color="#bd88a9"/>
            <stop offset="100%" stop-color="#f8c8c1"/>
          </linearGradient>
          <linearGradient id="shiba-${uid}" x1="0.16" y1="0.06" x2="0.86" y2="0.94">
            <stop offset="0%" stop-color="#fca953"/>
            <stop offset="58%" stop-color="#f39038"/>
            <stop offset="100%" stop-color="#df7426"/>
          </linearGradient>
          <linearGradient id="earp-${uid}" x1="0.2" y1="0.1" x2="0.8" y2="0.9">
            <stop offset="0%" stop-color="#f9c2a8"/>
            <stop offset="100%" stop-color="#ee9d80"/>
          </linearGradient>
          <linearGradient id="cream-${uid}" x1="0.2" y1="0.06" x2="0.8" y2="0.94">
            <stop offset="0%" stop-color="#fffbf6"/>
            <stop offset="76%" stop-color="#fef2e6"/>
            <stop offset="100%" stop-color="#f8e3cf"/>
          </linearGradient>
          <linearGradient id="navy-${uid}" x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stop-color="#3558a8"/>
            <stop offset="56%" stop-color="#274587"/>
            <stop offset="100%" stop-color="#1a3166"/>
          </linearGradient>
          <radialGradient id="blush-${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#fa9482" stop-opacity="0.72"/>
            <stop offset="65%" stop-color="#fa9482" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#fa9482" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="iris-${uid}" x1="0.3" y1="0" x2="0.6" y2="1">
            <stop offset="0%" stop-color="#2c1309"/>
            <stop offset="56%" stop-color="#4e1e0a"/>
            <stop offset="86%" stop-color="#d86f1e"/>
            <stop offset="100%" stop-color="#f8b24c"/>
          </linearGradient>
          <linearGradient id="neckshad-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#ecc4a7"/>
            <stop offset="40%" stop-color="#f4d3bc"/>
            <stop offset="76%" stop-color="#f9e2d0"/>
            <stop offset="100%" stop-color="#fcede0"/>
          </linearGradient>
          <clipPath id="mochi-head-clip-${uid}">
            <path d="M 0 -60
                     C 28 -60, 50 -44, 56.5 -24
                     C 61.5 -10, 65 -4, 64.5 4
                     C 63.5 25, 38 42.5, 0 42.5
                     C -38 42.5, -63.5 25, -64.5 4
                     C -65 -4, -61.5 -10, -56.5 -24
                     C -50 -44, -28 -60, 0 -60 Z"/>
          </clipPath>
          <!-- Rim clip follows outer cheeks seamlessly into collar while keeping center chin/neck 100% clear! -->
          <clipPath id="mochi-rim-clip-${uid}">
            <path d="M -80 -75 L 80 -75 L 80 42 L 43 42 C 41 20, 30 14, 0 14 C -30 14, -41 20, -43 42 L -80 42 Z"/>
          </clipPath>
          <clipPath id="mochi-eyel-clip-${uid}">
            <ellipse cx="-27" cy="-12.5" rx="12.2" ry="10.8" transform="rotate(-6 -27 -12.5)"/>
          </clipPath>
          <clipPath id="mochi-eyer-clip-${uid}">
            <ellipse cx="25.5" cy="-10.5" rx="12.0" ry="11.0" transform="rotate(6 25.5 -10.5)"/>
          </clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <g class="mochi-root" transform="translate(102, 124) scale(0.97)">
            <!-- CURLED FLUFFY CREAM-AND-ORANGE SHIBA TAIL (LOWER LEFT, LINELESS!) -->
            <g class="mochi-tail" transform="translate(-62, 54)">
              <circle cx="-11" cy="0" r="24" fill="#4bcfff" transform="translate(-2.6, 0.2)"/>
              <circle cx="-11" cy="0" r="24" fill="#fff7ee"/>
              <circle cx="-5" cy="4" r="15" fill="#f39038"/>
              <circle cx="-2" cy="6" r="8" fill="#d97125"/>
            </g>

            <!-- TOY WOODEN KATANA HILT WITH 3 WARM-BROWN DIAMOND WRAPS (1:1 REF!) -->
            <g class="mochi-katana" transform="translate(-63, 18) rotate(-35)">
              <!-- Electric blue outer rim -->
              <rect x="-10" y="-42" width="20" height="44" rx="7" fill="#4bcfff" transform="translate(-2.6, -0.8)"/>
              <!-- Cream-gold grip -->
              <rect x="-9" y="-41" width="18" height="42" rx="6.5" fill="#f7ca86"/>
              <!-- Top rounded pommel cap -->
              <path d="M -9 -34 C -9 -42, 9 -42, 9 -34 Z" fill="#c97828"/>
              <ellipse cx="-2" cy="-37" rx="4.5" ry="2.2" fill="#ffd99c" opacity="0.72"/>
              <!-- 3 crisp warm-brown diamond wraps -->
              <path d="M 0 -30 L 6.2 -24 L 0 -18 L -6.2 -24 Z" fill="#ba6b24"/>
              <path d="M 0 -19 L 6.2 -13 L 0 -7 L -6.2 -13 Z" fill="#ba6b24"/>
              <path d="M 0 -8  L 6.2 -2  L 0 4  L -6.2 -2  Z" fill="#ba6b24"/>
              <!-- Lower wooden handle neck + golden oval handguard (tsuba) -->
              <rect x="-6" y="4" width="12" height="16" fill="#9c511a"/>
              <ellipse cx="0" cy="3" rx="17" ry="6.5" fill="#b86720"/>
              <ellipse cx="0" cy="1" rx="17" ry="6.2" fill="#f2b252"/>
            </g>

            <!-- CHEST, EXPOSED CREAM NECK COLLAR & EXACT V-NECK NAVY KIMONO WRAP (1:1 REF!) -->
            <g class="mochi-body">
              <!-- Blue left / coral right outer rim along shoulders & arms -->
              <path d="M -68 86 C -66 56, -58 28, -46 10 L 44 10 C 56 28, 65 56, 66 86 Z" fill="#4bcfff" transform="translate(-2.8, 0)"/>
              <path d="M -68 86 C -66 56, -58 28, -46 10 L 44 10 C 56 28, 65 56, 66 86 Z" fill="#fb5c58" transform="translate(2.8, 0)"/>
              <!-- Warm Shiba orange shoulders & arms (visible on lower left & right sides!) -->
              <path d="M -68 86 C -66 56, -58 28, -46 10 L 44 10 C 56 28, 65 56, 66 86 Z" fill="url(#shiba-${uid})"/>
              <!-- Lower cream chest fur (peeks out cleanly below navy V-shawl sides!) -->
              <path d="M -45 86 C -47 64, -44 38, -42 10 L 42 10 C 45 38, 48 64, 46 86 Z" fill="url(#cream-${uid})"/>
              <!-- Smooth airbrushed shaded exposed neck inside V-collar (tucked deep behind chin — ZERO seam/sliver!) -->
              <path d="M -46 8 L 46 8 L 46 48 L -46 48 Z" fill="url(#neckshad-${uid})"/>

              <!-- Electric blue left / coral right rim ONLY along outer navy shoulder drapes (zero top-edge leak!) -->
              <path d="M -50 12 C -64 28, -67 44, -56 52 C -46 62, -34 74, -25 86 L -18 86 L -48 12 Z" fill="#4bcfff" transform="translate(-2.4, 0.4)"/>
              <path d="M 45 12 C 57 26, 60 39, 54 51 C 48 61, 36 74, 27 86 L 20 86 L 43 12 Z" fill="#fb5c58" transform="translate(2.4, 0.4)"/>

              <!-- Deep navy V-NECK samurai wrap / haori collar (peaks tucked cleanly behind cheeks — ZERO gap!) -->
              <path d="M -49 10
                       C -34 22, -14 36, 9 44
                       C 25 36, 36 25, 44 10
                       C 55 22, 58 37, 54 49
                       C 48 60, 36 73, 27 86
                       L -25 86
                       C -34 73, -46 60, -56 49
                       C -65 42, -62 26, -49 10 Z"
                    fill="url(#navy-${uid})"/>

              <!-- Crisp darker navy folded V-neck inner collar edge -->
              <path d="M -49 10 C -34 22, -14 36, 9 44 C 25 36, 36 25, 44 10"
                    fill="none" stroke="#182d5e" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" opacity="0.76"/>
              <!-- Soft shoulder fold shading & kimono V-crossover seam line descending down-left -->
              <path d="M 10 47 L -10 86 L -2 86 L 17 47 Z" fill="#162854" opacity="0.86"/>
              <path d="M -56 41 C -34 52, -10 54, 7 49" fill="none" stroke="#182c5b" stroke-width="2.2" stroke-linecap="round" opacity="0.52"/>
              <path d="M 50 42 C 36 51, 22 53, 12 49" fill="none" stroke="#182c5b" stroke-width="2.2" stroke-linecap="round" opacity="0.48"/>
              <!-- Subtle soft top-light sheen on left & right draped collar folds -->
              <path d="M -47 22 C -34 32, -16 40, -2 44 C -18 45, -38 38, -53 31 Z" fill="#466fc7" opacity="0.28"/>
              <path d="M 43 24 C 35 33, 24 40, 15 44 C 27 44, 41 37, 49 32 Z" fill="#466fc7" opacity="0.24"/>

              <!-- Signature rounded navy bowtie knot right at the V-neck apex! -->
              <g transform="translate(9, 47)">
                <!-- Soft cast shadow under knot -->
                <ellipse cx="0" cy="3.5" rx="22" ry="6.5" fill="#13244b" opacity="0.45"/>
                <!-- Left puffy loop -->
                <path d="M -3 -4.5 C -14 -7.5, -24 -5.2, -23 1.5 C -22 7.5, -13 8.2, -3 4.2 Z" fill="#3258ad" stroke="#172a57" stroke-width="1.8" stroke-linejoin="round"/>
                <!-- Right puffy loop -->
                <path d="M 3 -4.5 C 14 -7.5, 22.5 -5.2, 21.5 1.5 C 20.5 7.5, 12 8.2, 3 4.2 Z" fill="#3258ad" stroke="#172a57" stroke-width="1.8" stroke-linejoin="round"/>
                <!-- Inner loop sheen -->
                <ellipse cx="-13" cy="-1.2" rx="6.5" ry="2.1" fill="#527cd6" opacity="0.38"/>
                <ellipse cx="12" cy="-1.2" rx="6.0" ry="2.1" fill="#527cd6" opacity="0.36"/>
                <!-- Center knot button -->
                <circle cx="0" cy="0" r="6.3" fill="#2c50a1" stroke="#172a57" stroke-width="1.8"/>
                <ellipse cx="-1.5" cy="-2.2" rx="3.0" ry="1.6" fill="#5b86e0" opacity="0.45"/>
              </g>
            </g>

            <!-- NON-ELLIPTICAL CHUBBY-CHEEK SHIBA HEAD + OUTWARD-FLARED EARS (1:1 REF!) -->
            <g class="mochi-head" transform="translate(0, -20)">
              <!-- Left Shiba ear (clearly flared OUTWARD-LEFT ~17 deg, softly tucked at temple base!) -->
              <g class="mochi-ear-l" transform="translate(-36, -54)">
                <path d="M -18 24 C -24 4, -25 -18, -15 -31 C -6 -38, 12 -22, 24 -4 L 18 20 Z" fill="#4bcfff" transform="translate(-3.4, -1.2)"/>
                <path d="M -18 24 C -24 4, -25 -18, -15 -31 C -6 -38, 12 -22, 24 -4 L 18 20 Z" fill="#fb5c58" transform="translate(2.0, -0.8)"/>
                <path d="M -18 24 C -24 4, -25 -18, -15 -31 C -6 -38, 12 -22, 24 -4 L 18 20 Z" fill="url(#shiba-${uid})"/>
                <path d="M -13 18 C -18 2, -19 -14, -11 -23 C -3 -28, 10 -15, 17 3 L 13 16 Z" fill="#fff7ee"/>
                <path d="M -9 15 C -12 3, -13 -9, -7 -15 C -1 -18, 7 -8, 11 5 L 8 14 Z" fill="url(#earp-${uid})"/>
              </g>
              <!-- Right Shiba ear (clearly flared OUTWARD-RIGHT ~21 deg, softly tucked at temple base!) -->
              <g class="mochi-ear-r" transform="translate(35, -54)">
                <path d="M 20 24 C 28 4, 30 -20, 17 -33 C 7 -40, -13 -22, -25 -4 L -18 20 Z" fill="#fb5c58" transform="translate(3.4, -1.2)"/>
                <path d="M 20 24 C 28 4, 30 -20, 17 -33 C 7 -40, -13 -22, -25 -4 L -18 20 Z" fill="url(#shiba-${uid})"/>
                <path d="M 15 18 C 22 2, 23 -15, 13 -25 C 4 -30, -10 -15, -18 3 L -13 16 Z" fill="#fff7ee"/>
                <path d="M 11 15 C 15 3, 16 -10, 9 -16 C 2 -19, -7 -8, -12 5 L -8 14 Z" fill="url(#earp-${uid})"/>
              </g>

              <!-- Blue left / coral right rim clipped cleanly so ZERO stray line ever leaks under the chin! -->
              <g clip-path="url(#mochi-rim-clip-${uid})">
                <path d="M 0 -60
                         C 28 -60, 50 -44, 56.5 -24
                         C 61.5 -10, 65 -4, 64.5 4
                         C 63.5 25, 38 42.5, 0 42.5
                         C -38 42.5, -63.5 25, -64.5 4
                         C -65 -4, -61.5 -10, -56.5 -24
                         C -50 -44, -28 -60, 0 -60 Z"
                      fill="#4bcfff" transform="translate(-3.0, -0.3)"/>
                <path d="M 0 -60
                         C 28 -60, 50 -44, 56.5 -24
                         C 61.5 -10, 65 -4, 64.5 4
                         C 63.5 25, 38 42.5, 0 42.5
                         C -38 42.5, -63.5 25, -64.5 4
                         C -65 -4, -61.5 -10, -56.5 -24
                         C -50 -44, -28 -60, 0 -60 Z"
                      fill="#fb5c58" transform="translate(3.0, -0.2)"/>
              </g>

              <!-- Silky round chestnut-bun Shiba head (ZERO flat walls or square jaw corners — exact 1:1 REF curve!) -->
              <path d="M 0 -60
                       C 28 -60, 50 -44, 56.5 -24
                       C 61.5 -10, 65 -4, 64.5 4
                       C 63.5 25, 38 42.5, 0 42.5
                       C -38 42.5, -63.5 25, -64.5 4
                       C -65 -4, -61.5 -10, -56.5 -24
                       C -50 -44, -28 -60, 0 -60 Z"
                    fill="url(#shiba-${uid})"/>

              <!-- Exact 1:1 ref cream facial mask (gently arched cheeks + soft nose-bridge swell, clipped to head!) -->
              <g clip-path="url(#mochi-head-clip-${uid})">
                <path d="M -70 -2
                         C -58 -12, -42 -13.5, -27 -9.5
                         C -20 -7.5, -15 -5.5, -9 -7.2
                         C -5 -8.4, 1 -8.2, 6 -6.2
                         C 13 -3.5, 20 -3.5, 29 -6.8
                         C 42 -11.5, 57 -8.5, 70 3
                         L 70 48 L -70 48 Z"
                      fill="url(#cream-${uid})"/>
              </g>

              <!-- Two iconic floating cream oval Shiba bean eyebrows (snug above inner eye arches) -->
              <ellipse cx="-18.5" cy="-27.5" rx="9.6" ry="5.6" transform="rotate(26 -18.5 -27.5)" fill="#fff8ef"/>
              <ellipse cx="17.5"  cy="-26.5" rx="9.6" ry="5.6" transform="rotate(-24 17.5 -26.5)" fill="#fff8ef"/>

              <!-- FACE GROUP -->
              <g class="mochi-face">
                <!-- Soft airbrushed radial blush circles tucked right under outer eye corners -->
                <ellipse cx="-41" cy="4" rx="14.5" ry="8.8" fill="url(#blush-${uid})"/>
                <ellipse cx="37"  cy="6" rx="14.5" ry="8.8" fill="url(#blush-${uid})"/>

                <g class="m-eye-normal">
                  <!-- Left expressive Shiba eye (white sclera on outer-left, warm amber lower iris!) -->
                  <ellipse cx="-27" cy="-12.5" rx="12.2" ry="10.8" transform="rotate(-6 -27 -12.5)" fill="#ffffff"/>
                  <g clip-path="url(#mochi-eyel-clip-${uid})">
                    <circle cx="-24.2" cy="-12.0" r="9.4" fill="url(#iris-${uid})"/>
                    <circle cx="-24.0" cy="-12.8" r="5.2" fill="#230e06"/>
                    <circle cx="-27.6" cy="-16.2" r="2.7" fill="#ffffff"/>
                    <circle cx="-20.4" cy="-7.6" r="1.1" fill="#ffd885" opacity="0.55"/>
                  </g>
                  <!-- Tapered dark brown upper eyelid hood -->
                  <path d="M -39.5 -10.5 C -39.2 -21.2, -24.8 -25.8, -15.8 -17.2 C -15.2 -16.6, -15.8 -15.4, -16.8 -16.0 C -24.8 -22.2, -36.2 -19.0, -37.6 -10.2 C -37.8 -9.2, -39.5 -9.4, -39.5 -10.5 Z" fill="#28130a"/>

                  <!-- Right expressive Shiba eye (2px lower subtle tilt, white sclera on outer-right!) -->
                  <ellipse cx="25.5" cy="-10.5" rx="12.0" ry="11.0" transform="rotate(6 25.5 -10.5)" fill="#ffffff"/>
                  <g clip-path="url(#mochi-eyer-clip-${uid})">
                    <circle cx="22.7" cy="-10.0" r="9.4" fill="url(#iris-${uid})"/>
                    <circle cx="22.5" cy="-10.8" r="5.2" fill="#230e06"/>
                    <circle cx="19.1" cy="-14.2" r="2.7" fill="#ffffff"/>
                    <circle cx="26.1" cy="-5.6" r="1.1" fill="#ffd885" opacity="0.55"/>
                  </g>
                  <!-- Tapered dark brown upper eyelid hood -->
                  <path d="M 13.9 -15.0 C 22.1 -23.8, 37.5 -20.2, 37.9 -8.6 C 37.9 -7.6, 36.3 -7.4, 36.1 -8.4 C 34.5 -17.4, 22.9 -20.2, 15.1 -13.8 C 14.1 -13.2, 13.3 -14.2, 13.9 -15.0 Z" fill="#28130a"/>
                </g>
                <g class="m-eye-think" opacity="0">
                  <!-- Serene samurai meditation closed eyes (gentle downward U curves, calm & distinct from happy ^^!) -->
                  <path d="M -36 -13 Q -25 -4.5, -14 -13.5" fill="none" stroke="#28130a" stroke-width="3.4" stroke-linecap="round"/>
                  <path d="M -33 -11.5 Q -25 -7.5, -17 -12" fill="none" stroke="#c86b3a" stroke-width="1.3" stroke-linecap="round" opacity="0.55"/>
                  <path d="M 14 -12 Q 25 -3.5, 36 -11.5" fill="none" stroke="#28130a" stroke-width="3.4" stroke-linecap="round"/>
                  <path d="M 17 -10.5 Q 25 -6.5, 33 -10" fill="none" stroke="#c86b3a" stroke-width="1.3" stroke-linecap="round" opacity="0.55"/>
                </g>
                <g class="m-eye-coding" opacity="0">
                  <!-- Cool determined samurai Shiba eyes (bold angled warrior hoods + blazing amber focus!) -->
                  <ellipse cx="-26.5" cy="-11.5" rx="11.6" ry="9.2" transform="rotate(-6 -26.5 -11.5)" fill="#ffffff"/>
                  <circle cx="-23.5" cy="-11.0" r="8.0" fill="url(#iris-${uid})"/>
                  <circle cx="-23.0" cy="-11.5" r="4.4" fill="#230e06"/>
                  <circle cx="-26.4" cy="-14.4" r="2.5" fill="#ffffff"/>
                  <path d="M -39.5 -17.5 L -14.2 -12.8 L -15.5 -19.5 C -23.5 -24.5, -35.0 -23.0, -39.5 -17.5 Z" fill="#f39038"/>
                  <path d="M -39.2 -17.2 L -14.2 -12.6" fill="none" stroke="#28130a" stroke-width="3.6" stroke-linecap="round"/>
                  <ellipse cx="25.0" cy="-9.5" rx="11.4" ry="9.4" transform="rotate(6 25.0 -9.5)" fill="#ffffff"/>
                  <circle cx="22.0" cy="-9.0" r="8.0" fill="url(#iris-${uid})"/>
                  <circle cx="21.5" cy="-9.5" r="4.4" fill="#230e06"/>
                  <circle cx="18.6" cy="-12.4" r="2.5" fill="#ffffff"/>
                  <path d="M 38.5 -15.5 L 13.2 -10.8 L 14.5 -17.5 C 22.5 -22.5, 34.0 -21.0, 38.5 -15.5 Z" fill="#f39038"/>
                  <path d="M 38.2 -15.2 L 13.2 -10.6" fill="none" stroke="#28130a" stroke-width="3.6" stroke-linecap="round"/>
                </g>
                <g class="m-eye-blink" opacity="0">
                  <path d="M -36 -12 Q -27 -5, -18 -12" fill="none" stroke="#28130a" stroke-width="3.2" stroke-linecap="round"/>
                  <path d="M 16.5 -10 Q 25.5 -3, 34.5 -10" fill="none" stroke="#28130a" stroke-width="3.2" stroke-linecap="round"/>
                </g>
                <g class="m-eye-happy" opacity="0">
                  <path d="M -36 -10 Q -27 -20, -18 -10" fill="none" stroke="#28130a" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 16.5 -8 Q 25.5 -18, 34.5 -8" fill="none" stroke="#28130a" stroke-width="3.6" stroke-linecap="round"/>
                </g>
                <g class="m-eye-oops" opacity="0">
                  <!-- Defeated Samurai Shiba: cobalt manga forehead gloom stripes (|||) + slanted deadpan-stunned eyes (NO bug-eyes!) -->
                  <g opacity="0.86">
                    <path d="M -38 -52 C -14 -58, 14 -58, 38 -52 L 34 -26 C 12 -30, -12 -30, -34 -26 Z" fill="#2c488f" opacity="0.28"/>
                    <g stroke="#243e82" stroke-width="3.0" stroke-linecap="round">
                      <line x1="-22" y1="-53" x2="-22" y2="-32"/>
                      <line x1="-8" y1="-55" x2="-8" y2="-29"/>
                      <line x1="6" y1="-55" x2="6" y2="-29"/>
                      <line x1="20" y1="-53" x2="20" y2="-32"/>
                    </g>
                  </g>
                  <!-- Worried slanted flat-bar samurai Shiba eyes -->
                  <path d="M -39 -10 L -15 -14" fill="none" stroke="#28130a" stroke-width="4.4" stroke-linecap="round"/>
                  <path d="M -36 -18 L -18 -21" fill="none" stroke="#7c3e26" stroke-width="2.2" stroke-linecap="round" opacity="0.72"/>
                  <path d="M 14 -12 L 38 -8" fill="none" stroke="#28130a" stroke-width="4.4" stroke-linecap="round"/>
                  <path d="M 17 -19 L 35 -16" fill="none" stroke="#7c3e26" stroke-width="2.2" stroke-linecap="round" opacity="0.72"/>
                </g>

                <!-- Glossy black button nose + gentle wide :3 Shiba smile / worried oops grimace -->
                <path d="M -13 -1.8 C -9 -6.2, 1 -6.2, 5 -1.8 C 6.2 3.2, 1.5 7.4, -4 7.4 C -9.5 7.4, -14.2 3.2, -13 -1.8 Z" fill="#21120d"/>
                <ellipse cx="-7.2" cy="-2.8" rx="3.0" ry="1.4" transform="rotate(-12 -7.2 -2.8)" fill="#ffffff" opacity="0.48"/>
                <g class="m-mouth-norm">
                  <line x1="-4" y1="6.4" x2="-4" y2="12.2" stroke="#5c3526" stroke-width="2.3" stroke-linecap="round"/>
                  <path d="M -21.5 11.8 C -17.5 17.8, -8.8 17.5, -4 12.2 C 0.8 18.0, 9.8 18.8, 14.5 13.0" fill="none" stroke="#5c3526" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
                </g>
                <g class="m-mouth-oops" opacity="0">
                  <path d="M -17 16.5 Q -10.5 11.5, -4 15.8 Q 2.5 20.0, 9.5 14.8" fill="none" stroke="#5c3526" stroke-width="2.8" stroke-linecap="round"/>
                </g>
              </g>
            </g>

            <!-- BOLD RAZOR-TAPERED SAMURAI SWORD SLASH CRESCENT (sweeps diagonally on left katana side, NEVER over forehead!) -->
            <g class="mochi-slash" opacity="0">
              <path d="M -78 46 C -98 2, -92 -56, -42 -96 C -76 -54, -80 -2, -62 38 Z" fill="#4bcfff"/>
              <path d="M -73 36 C -90 -2, -84 -52, -44 -90 C -72 -52, -76 -4, -62 30 Z" fill="#fff9e2"/>
              <path d="M -52 -78 L -48 -88 L -44 -78 L -34 -74 L -44 -70 L -48 -60 L -52 -70 L -62 -74 Z" fill="#ffffff"/>
            </g>

            <!-- DONE SPARK -->
            <g class="mochi-spark" opacity="0" transform="translate(58, -72)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff7d6" stroke="#784f7b" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, headRot: 0, earL: 0, earR: 0, tailRot: 0, swordRot: -35, swordX: 0, swordY: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.mochi-root'),
        head: host.querySelector('.mochi-head'),
        earL: host.querySelector('.mochi-ear-l'),
        earR: host.querySelector('.mochi-ear-r'),
        tail: host.querySelector('.mochi-tail'),
        katana: host.querySelector('.mochi-katana'),
        slash: host.querySelector('.mochi-slash'),
        face: host.querySelector('.mochi-face'),
        eyeNorm: host.querySelector('.m-eye-normal'),
        eyeThink: host.querySelector('.m-eye-think'),
        eyeCoding: host.querySelector('.m-eye-coding'),
        eyeBlink: host.querySelector('.m-eye-blink'),
        eyeHappy: host.querySelector('.m-eye-happy'),
        eyeOops: host.querySelector('.m-eye-oops'),
        mouthNorm: host.querySelector('.m-mouth-norm'),
        mouthOops: host.querySelector('.m-mouth-oops'),
        spark: host.querySelector('.mochi-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.2;
      let tTy = Math.sin(t * 2.5) * 2.0;
      let tRot = inst.mouseX * 1.8;
      let tHeadRot = inst.mouseX * 3.5 + Math.sin(t * 1.8) * 1.6;
      let tSx = 1 + Math.sin(t * 2.5 - 0.5) * 0.015 + pw * 0.09;
      let tSy = 1 - Math.sin(t * 2.5 - 0.5) * 0.015 - pw * 0.09;
      let tEarL = Math.sin(t * 3.0) * 3.0;
      let tEarR = -Math.sin(t * 2.8) * 3.0;
      let tTail = Math.sin(t * 6.5) * 9;
      let tSword = -35 + Math.sin(t * 2.5) * 3;
      let tSwordX = 0, tSwordY = 0;
      let slashOp = 0, slashRot = 0, slashSc = 1;
      let faceX = inst.mouseX * 3.8;
      let faceY = inst.mouseY * 2.2;

      if (st === 'thinking') {
        // Zen samurai meditation: steady upright posture, slow deep breathing, ears fused & calm, wooden katana gently poised
        const zen = Math.sin(t * 1.5);
        tTy = zen * 2.6;
        tSx = 1 + zen * 0.025;
        tSy = 1 - zen * 0.022;
        tHeadRot = Math.sin(t * 1.1) * 1.2;
        tEarL = -1.8 + zen * 1.2;
        tEarR = 1.8 - zen * 1.2;
        tSword = -22 + Math.sin(t * 1.5) * 3.5;
        tTail = Math.sin(t * 1.5) * 5;
        faceX = 0; faceY = zen * 1.2;
      } else if (st === 'coding') {
        // Creative Samurai Shiba Iaido Slash Combo: wind-up crouch -> snappy katana draw-slash + cyan-gold crescent arc -> bouncy follow-through!
        const cyc = (t * 0.85) % 1;
        if (cyc < 0.34) {
          const u = cyc / 0.34;
          const ease = u * u;
          tTx = -2.5 * ease;
          tTy = 3.8 * ease;
          tRot = -3.4 * ease;
          tHeadRot = -5.5 * ease;
          tSx = 1 + 0.055 * ease;
          tSy = 1 - 0.055 * ease;
          tEarL = -4.5 * ease;
          tEarR = 4.5 * ease;
          tSwordX = -8 * ease;
          tSwordY = -6 * ease;
          tSword = -35 - 28 * ease;
          tTail = Math.sin(t * 22) * 18;
          faceX = -2.2 * ease; faceY = 1.6 * ease;
        } else if (cyc < 0.66) {
          const u = (cyc - 0.34) / 0.32;
          const snap = Math.sin(Math.min(1, u * 1.6) * Math.PI * 0.5);
          tTx = -2.5 + 8.0 * snap;
          tTy = 3.8 - 9.4 * snap;
          tRot = -3.4 + 8.6 * snap;
          tHeadRot = -5.5 + 13.5 * snap;
          tSx = 0.96 + 0.03 * (1 - snap);
          tSy = 1.05 - 0.02 * (1 - snap);
          tEarL = 5.0 * snap;
          tEarR = -5.0 * snap;
          tSwordX = -8 + 4 * snap;
          tSwordY = -6 - 16 * snap;
          tSword = -63 + 56 * snap;
          tTail = Math.sin(t * 26) * 24;
          faceX = 3.2 * snap; faceY = -1.2 * snap;
          slashOp = Math.sin(u * Math.PI) * 0.98;
          slashRot = -14 + u * 26;
          slashSc = 0.90 + u * 0.14;
        } else {
          const u = (cyc - 0.66) / 0.34;
          const settle = 1 - u;
          tTx = 5.5 * settle;
          tTy = -5.6 * settle + Math.sin(u * Math.PI) * 2.2;
          tRot = 5.2 * settle;
          tHeadRot = 8.0 * settle;
          tEarL = 4.0 * settle;
          tEarR = -4.0 * settle;
          tSwordX = -4 * settle;
          tSwordY = -22 * settle;
          tSword = -35 + 28 * settle;
          tTail = Math.sin(t * 20) * 18;
          faceX = 3.2 * settle; faceY = -1.2 * settle;
        }
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.6));
        tTy = -hop * 8.5;
        tTail = Math.sin(t * 18) * 18;
        tEarL = -4.0; tEarR = 4.0;
        tSword = -27 - hop * 9;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 24) * 2.4;
        tTy = 4.0;
        tHeadRot = -2.5 + Math.sin(t * 16) * 2.2;
        tEarL = -16 + Math.sin(t * 16) * 2.5;
        tEarR = 16 - Math.sin(t * 16) * 2.5;
        tSword = -52 + Math.sin(t * 28) * 6.0;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 18 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.headRot += (tHeadRot - s.headRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.earL += (tEarL - s.earL) * k; s.earR += (tEarR - s.earR) * k;
      s.tailRot += (tTail - s.tailRot) * k;
      s.swordRot += (tSword - s.swordRot) * k;
      s.swordX += (tSwordX - s.swordX) * k;
      s.swordY += (tSwordY - s.swordY) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.2) > 4.06;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(102 + s.tx).toFixed(2)}, ${(124 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 0.97).toFixed(3)}, ${(s.sy * 0.97).toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, -20) rotate(${s.headRot.toFixed(2)})`);
        r.earL.setAttribute('transform', `translate(-36, -54) rotate(${s.earL.toFixed(2)})`);
        r.earR.setAttribute('transform', `translate(35, -54) rotate(${s.earR.toFixed(2)})`);
        r.tail.setAttribute('transform', `translate(-62, 54) rotate(${s.tailRot.toFixed(2)})`);
        r.katana.setAttribute('transform', `translate(${(-63 + s.swordX).toFixed(2)}, ${(18 + s.swordY).toFixed(2)}) rotate(${s.swordRot.toFixed(2)})`);
        if (r.slash) {
          r.slash.setAttribute('opacity', slashOp.toFixed(2));
          r.slash.setAttribute('transform', `rotate(${slashRot.toFixed(1)}) scale(${slashSc.toFixed(3)})`);
        }
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && st !== 'coding' && !blink) ? '1' : '0');
        r.eyeThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        if (r.eyeCoding) r.eyeCoding.setAttribute('opacity', (st === 'coding' && !blink) ? '1' : '0');
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (r.mouthNorm) r.mouthNorm.setAttribute('opacity', st === 'oops' ? '0' : '1');
        if (r.mouthOops) r.mouthOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#784f7b" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#62e6fe" stroke="#784f7b" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 48) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'clicky',
    no: '#21',
    clientAvatarIndex: 21,
    name: 'Clicky · 兔耳鼠标',
    sub: '浅蓝柔紫渐变 · 高耸粉嫩兔耳 · 奶白鼠标主角 · 珊瑚滚轮鼻',
    refUri: '',
    copy: {
      idle:     '竖着长长白兔耳，静静停在桌角待命',
      thinking: '一只兔耳轻轻耷拉，滚轮慢滑找线索…',
      coding:   '哒哒连点狂滚中！珊瑚滚轮发亮冲刺',
      done:     '兔耳高高竖起连蹦两下，完美点击确认！',
      oops:     '哎呀连点误触！长兔耳惊得向两侧炸开',
    },
    bubble: {
      idle:     '点一下我就蹦过来，随时听候差遣～',
      thinking: '咕噜咕噜滚轮中，马上翻到关键位置',
      coding:   '哒哒哒！精准定位并点击搞定',
      done:     '确认无误，叮咚一声直接通过 ✨',
      oops:     '差点滑过头啦，马上撤回重来！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#99c1f1"/>
            <stop offset="56%" stop-color="#8c88ca"/>
            <stop offset="100%" stop-color="#805092"/>
          </linearGradient>
          <linearGradient id="mouse-${uid}" x1="0.16" y1="0.06" x2="0.86" y2="0.94">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="72%" stop-color="#fcf5f8"/>
            <stop offset="100%" stop-color="#f1e4f3"/>
          </linearGradient>
          <linearGradient id="wheel-${uid}" x1="0.1" y1="0" x2="0.9" y2="1">
            <stop offset="0%" stop-color="#ff7a66"/>
            <stop offset="100%" stop-color="#e53e35"/>
          </linearGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- MINIMAL SIMPLIFIED TILTED KEYBOARD SILHOUETTE BEHIND -->
          <g class="clicky-kb" transform="translate(100, 108) rotate(11)">
            <rect x="-86" y="-38" width="172" height="76" rx="18" fill="#d3d6fc" opacity="0.76"/>
          </g>

          <!-- HERO PLUMP BUNNY-EARED MOUSE (1:1 FULL HEIGHT!) -->
          <g class="clicky-root" transform="translate(99, 126) scale(0.96)">
            <!-- TALL SCULPTED BUNNY EARS REACHING TOP EDGE -->
            <g class="clicky-ear-l" transform="translate(-14, -54) rotate(-14)">
              <path d="M 0 -68 C 16 -68, 22 -36, 18 4 L -18 4 C -24 -34, -18 -68, 0 -68 Z"
                    fill="url(#mouse-${uid})" stroke="#2c1c26" stroke-width="3.4" stroke-linejoin="round"/>
              <path d="M 0 -54 C 9 -54, 12 -30, 10 0 L -10 0 C -13 -28, -10 -54, 0 -54 Z" fill="#ffb0aa"/>
              <path d="M -18 -32 C -20 -52, -12 -66, -2 -68" fill="none" stroke="#5ac9fb" stroke-width="3.0" stroke-linecap="round" opacity="0.88"/>
            </g>
            <g class="clicky-ear-r" transform="translate(18, -50) rotate(28)">
              <path d="M 0 -58 C 14 -58, 19 -30, 15 4 L -15 4 C -20 -28, -15 -58, 0 -58 Z"
                    fill="url(#mouse-${uid})" stroke="#2c1c26" stroke-width="3.4" stroke-linejoin="round"/>
              <path d="M 0 -45 C 7 -45, 10 -24, 8 0 L -8 0 C -11 -22, -8 -45, 0 -45 Z" fill="#ffb0aa"/>
              <path d="M 4 -56 C 14 -50, 18 -30, 15 -8" fill="none" stroke="#fb6e5b" stroke-width="2.8" stroke-linecap="round" opacity="0.84"/>
            </g>

            <!-- PEAR-EGG PORCELAIN MOUSE BODY (x:-52..52, y:-60..66) -->
            <path d="M 0 -60 C 33 -60, 52 -26, 52 16 C 52 50, 32 66, 0 66 C -32 66, -52 50, -52 16 C -52 -26, -33 -60, 0 -60 Z"
                  fill="url(#mouse-${uid})" stroke="#2c1c26" stroke-width="3.6"/>
            <!-- Subtle electric-blue left / coral right outer glow -->
            <path d="M -52 18 C -52 -20, -36 -50, -10 -58" fill="none" stroke="#5ac9fb" stroke-width="3.4" stroke-linecap="round" opacity="0.88"/>
            <path d="M 12 -58 C 36 -50, 52 -20, 52 18 C 52 46, 36 60, 16 64" fill="none" stroke="#fb6e5b" stroke-width="3.2" stroke-linecap="round" opacity="0.80"/>

            <!-- Curved vertical mouse-button seam + glossy curved side thumb buttons -->
            <path d="M -2 -58 Q 2 -28, 5 -2" fill="none" stroke="#2c1c26" stroke-width="2.6" stroke-linecap="round"/>
            <path d="M -48 -18 C -42 -16, -42 8, -48 12 C -50 12, -52 -16, -48 -18 Z" fill="#291f24"/>
            <path d="M -49 18 C -44 20, -44 32, -48 34 C -51 34, -52 20, -49 18 Z" fill="#291f24"/>
            <path d="M 47 -16 C 41 -12, 42 12, 49 16 C 52 14, 51 -14, 47 -16 Z" fill="#291f24"/>

            <!-- TILTED CORAL SCROLL WHEEL NOSE -->
            <g class="clicky-wheel" transform="translate(2, -32) rotate(-6)">
              <rect x="-8.5" y="-16" width="17" height="32" rx="8.5" fill="url(#wheel-${uid})" stroke="#2c1c26" stroke-width="2.8"/>
              <line x1="-4.5" y1="-7" x2="4.5" y2="-7" stroke="#ffc6bc" stroke-width="2.2" stroke-linecap="round" opacity="0.88"/>
              <line x1="-4.5" y1="0"  x2="4.5" y2="0"  stroke="#ffc6bc" stroke-width="2.2" stroke-linecap="round" opacity="0.88"/>
              <line x1="-4.5" y1="7"  x2="4.5" y2="7"  stroke="#ffc6bc" stroke-width="2.2" stroke-linecap="round" opacity="0.88"/>
            </g>

            <!-- KAWAII ANIME EYES & SOFT PINK BLUSH -->
            <g class="clicky-face" transform="translate(2, 16)">
              <ellipse cx="-28" cy="14" rx="8.0" ry="4.8" fill="#fb8a82" opacity="0.62"/>
              <ellipse cx="28"  cy="14" rx="8.0" ry="4.8" fill="#fb8a82" opacity="0.62"/>

              <g class="c-eye-normal">
                <circle cx="-18" cy="0" r="10.2" fill="#29150e"/>
                <circle cx="-18" cy="3.2" r="5.8" fill="#b45b26"/>
                <circle cx="-21.2" cy="-3.4" r="3.4" fill="#ffffff"/>
                <circle cx="-15" cy="5.2" r="1.4" fill="#ffd9a8"/>
                <circle cx="18" cy="0" r="10.2" fill="#29150e"/>
                <circle cx="18" cy="3.2" r="5.8" fill="#b45b26"/>
                <circle cx="14.8" cy="-3.4" r="3.4" fill="#ffffff"/>
                <circle cx="21" cy="5.2" r="1.4" fill="#ffd9a8"/>
              </g>
              <g class="c-eye-think" opacity="0">
                <!-- Digital focused loading eyes: full round dark-espresso eyes with glowing amber-cyan loading arc inside -->
                <circle cx="-18" cy="0" r="10.2" fill="#29150e"/>
                <circle cx="-18" cy="0" r="6.0" fill="none" stroke="#62e6fe" stroke-width="2.2" stroke-dasharray="14 24" stroke-linecap="round" class="c-spin-l"/>
                <circle cx="-18" cy="0" r="2.2" fill="#ffd9a8"/>
                <circle cx="18" cy="0" r="10.2" fill="#29150e"/>
                <circle cx="18" cy="0" r="6.0" fill="none" stroke="#62e6fe" stroke-width="2.2" stroke-dasharray="14 24" stroke-linecap="round" class="c-spin-r"/>
                <circle cx="18" cy="0" r="2.2" fill="#ffd9a8"/>
              </g>
              <g class="c-eye-blink" opacity="0">
                <path d="M -26 1 Q -18 7, -10 1" fill="none" stroke="#29150e" stroke-width="3.4" stroke-linecap="round"/>
                <path d="M 10 1 Q 18 7, 26 1" fill="none" stroke="#29150e" stroke-width="3.4" stroke-linecap="round"/>
              </g>
              <g class="c-eye-happy" opacity="0">
                <path d="M -26 3 Q -18 -7, -10 3" fill="none" stroke="#29150e" stroke-width="3.8" stroke-linecap="round"/>
                <path d="M 10 3 Q 18 -7, 26 3" fill="none" stroke="#29150e" stroke-width="3.8" stroke-linecap="round"/>
              </g>
              <g class="c-eye-oops" opacity="0">
                <!-- Frozen-mouse bunny error gag: left tight > wince + right spinning coral-red glitch ring (NO bug-eyes!) -->
                <path d="M -27 -8 L -11 0 L -27 8" fill="none" stroke="#29150e" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                <circle cx="18" cy="0" r="10.4" fill="#29150e"/>
                <circle cx="18" cy="0" r="6.4" fill="none" stroke="#ff424e" stroke-width="2.6" stroke-dasharray="15 24" stroke-linecap="round" class="c-err-spin"/>
                <circle cx="18" cy="0" r="2.2" fill="#ffe6d8"/>
              </g>
            </g>

            <!-- DONE SPARKLE -->
            <g class="clicky-spark" opacity="0" transform="translate(56, -54)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff9d6" stroke="#784f7b" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, kbX: 0, earL: -14, earR: 28, wheelY: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.clicky-root'),
        kb: host.querySelector('.clicky-kb'),
        earL: host.querySelector('.clicky-ear-l'),
        earR: host.querySelector('.clicky-ear-r'),
        wheel: host.querySelector('.clicky-wheel'),
        face: host.querySelector('.clicky-face'),
        eyeNorm: host.querySelector('.c-eye-normal'),
        eyeThink: host.querySelector('.c-eye-think'),
        spinL: host.querySelector('.c-spin-l'),
        spinR: host.querySelector('.c-spin-r'),
        eyeBlink: host.querySelector('.c-eye-blink'),
        eyeHappy: host.querySelector('.c-eye-happy'),
        eyeOops: host.querySelector('.c-eye-oops'),
        errSpin: host.querySelector('.c-err-spin'),
        spark: host.querySelector('.clicky-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 5.0;
      let tTy = Math.sin(t * 2.8) * 2.6;
      let tRot = inst.mouseX * 3.0 + Math.sin(t * 2.0) * 1.6;
      let tSx = 1 + Math.sin(t * 2.8 - 0.5) * 0.016 + pw * 0.12;
      let tSy = 1 - Math.sin(t * 2.8 - 0.5) * 0.016 - pw * 0.12;
      let tKbX = -inst.mouseX * 4.0;
      let tEarL = -14 + Math.sin(t * 3.2) * 4.5;
      let tEarR = 28 - Math.sin(t * 2.8) * 4.5;
      let tWheelY = Math.sin(t * 3.5) * 1.2;
      let faceX = inst.mouseX * 4.2;
      let faceY = inst.mouseY * 2.4;

      if (st === 'thinking') {
        // Grounded flat mouse: zero tilt, ears rock-solid (+-2 deg), rhythmic scroll wheel + loading spinner eyes!
        tRot = 0;
        tEarL = -14.5 + Math.sin(t * 3.2) * 2.0;
        tEarR = 28.0 - Math.sin(t * 3.2) * 2.0;
        tWheelY = Math.sin(t * 4.2) * 4.6;
        faceX = 0; faceY = -1.2 + Math.sin(t * 4.2) * 1.2;
      } else if (st === 'coding') {
        tTy = -Math.abs(Math.sin(t * 11)) * 4.4;
        tEarL = -14 + Math.sin(t * 14) * 4.0;
        tEarR = 28 - Math.sin(t * 14) * 4.0;
        tWheelY = Math.sin(t * 20) * 3.2;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 6.0));
        tTy = -hop * 11;
        tEarL = -10.5 - hop * 3.5;
        tEarR = 24.5 + hop * 3.5;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 28) * 3.2;
        tEarL = -22 + Math.sin(t * 18) * 3.5;
        tEarR = 54 + Math.sin(t * 18) * 5.0;
        tWheelY = Math.sin(t * 32) * 3.6;
      }

      const k = Math.min(1, dt * 12);
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.kbX += (tKbX - s.kbX) * k;
      s.earL += (tEarL - s.earL) * k; s.earR += (tEarR - s.earR) * k;
      s.wheelY += (tWheelY - s.wheelY) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.0) > 3.86;
      for (const r of inst.rigs) {
        r.kb.setAttribute('transform', `translate(${(100 + s.kbX).toFixed(2)}, 108) rotate(11)`);
        r.root.setAttribute('transform', `translate(${(99 + s.tx).toFixed(2)}, ${(126 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 0.96).toFixed(3)}, ${(s.sy * 0.96).toFixed(3)})`);
        r.earL.setAttribute('transform', `translate(-14, -54) rotate(${s.earL.toFixed(2)})`);
        r.earR.setAttribute('transform', `translate(18, -50) rotate(${s.earR.toFixed(2)})`);
        r.wheel.setAttribute('transform', `translate(2, ${(-32 + s.wheelY).toFixed(2)}) rotate(-6)`);
        r.face.setAttribute('transform', `translate(${(2 + s.fxX).toFixed(2)}, ${(16 + s.fxY).toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && !blink) ? '1' : '0');
        r.eyeThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        const sp = (t * 240) % 360;
        r.spinL.setAttribute('transform', `rotate(${sp.toFixed(1)} -18 0)`);
        r.spinR.setAttribute('transform', `rotate(${sp.toFixed(1)} 18 0)`);
        if (r.errSpin) r.errSpin.setAttribute('transform', `rotate(${((t * 340) % 360).toFixed(1)} 18 0)`);
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.62 + 0.60 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.62 + 0.60 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 10).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 10).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -16.5 L5.2 -5.2 L16.5 0 L5.2 5.2 L0 16.5 L-5.2 5.2 L-16.5 0 L-5.2 -5.2 Z" fill="#ffe86b" stroke="#6e4488" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -12.5 L4.0 -4.0 L12.5 0 L4.0 4.0 L0 12.5 L-4.0 4.0 L-12.5 0 L-4.0 -4.0 Z" fill="#ffffff" stroke="#6e4488" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(160, 42) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(36, 48) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'mailo',
    no: '#22',
    clientAvatarIndex: 22,
    name: 'Mailo',
    sub: '珊瑚红底 · 1:1 零黑边深蓝邮筒 · 探头信封 · 双爱心信笺',
    refUri: '',
    copy: {
      idle:     '叼着米白信封眨巴水灵大眼，随时准备收发消息',
      thinking: '信笺绕着邮筒一圈圈飞转，大眼睛跟着追看思索中…',
      coding:   '投信口哐哐吞吐加急信件，全速投递处理中！',
      done:     '顶盖欢快一弹信封高高探出，已准时送达 ✨',
      oops:     '哎呀信封卡歪了一角，马上抖顺重新寄出！',
    },
    bubble: {
      idle:     '叮咚～我是邮筒 Mailo，有新消息随时投给我！',
      thinking: '正在仔细分拣信件内容，马上给你回信…',
      coding:   '加急派送处理中，一封封稳稳发出！',
      done:     '全部精准投递完毕，请查收 ✨',
      oops:     '哎呀信口差点卡纸，这就帮你顺畅发出去！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="mlo-bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#fa6957"/>
            <stop offset="52%" stop-color="#f65548"/>
            <stop offset="100%" stop-color="#f13f3c"/>
          </linearGradient>
          <!-- Sculpted cylindrical cast-iron deep navy (zero black outline!) -->
          <linearGradient id="mlo-cyl-${uid}" x1="0.0" y1="0.5" x2="1.0" y2="0.5">
            <stop offset="0%" stop-color="#172b47"/>
            <stop offset="16%" stop-color="#12223a"/>
            <stop offset="32%" stop-color="#22375a"/>
            <stop offset="68%" stop-color="#283f64"/>
            <stop offset="88%" stop-color="#344a6e"/>
            <stop offset="100%" stop-color="#203252"/>
          </linearGradient>
          <linearGradient id="mlo-dome-${uid}" x1="0.08" y1="0.06" x2="0.92" y2="0.92">
            <stop offset="0%" stop-color="#253b5e"/>
            <stop offset="38%" stop-color="#354e74"/>
            <stop offset="76%" stop-color="#284066"/>
            <stop offset="100%" stop-color="#172844"/>
          </linearGradient>
          <linearGradient id="mlo-ring-${uid}" x1="0.0" y1="0.5" x2="1.0" y2="0.5">
            <stop offset="0%" stop-color="#1a2f4f"/>
            <stop offset="22%" stop-color="#152742"/>
            <stop offset="52%" stop-color="#2a4269"/>
            <stop offset="85%" stop-color="#3f5a85"/>
            <stop offset="100%" stop-color="#283d61"/>
          </linearGradient>
          <linearGradient id="mlo-iris-${uid}" x1="0.5" y1="0.0" x2="0.5" y2="1.0">
            <stop offset="0%" stop-color="#110e15"/>
            <stop offset="55%" stop-color="#1e151a"/>
            <stop offset="84%" stop-color="#472d29"/>
            <stop offset="100%" stop-color="#5c3b34"/>
          </linearGradient>
          <radialGradient id="mlo-blush-${uid}" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#ff6b5c" stop-opacity="0.95"/>
            <stop offset="70%" stop-color="#fb5e51" stop-opacity="0.72"/>
            <stop offset="100%" stop-color="#fb5e51" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="mlo-sweat-${uid}" x1="0.2" y1="0.05" x2="0.85" y2="0.95"><stop offset="0%" stop-color="#8ce8ff"/><stop offset="45%" stop-color="#3bc9ff"/><stop offset="100%" stop-color="#159cf5"/></linearGradient>
          <clipPath id="mlo-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
          <clipPath id="mlo-left-${uid}"><rect x="-30" y="-130" width="128" height="270"/></clipPath>
          <clipPath id="mlo-right-${uid}"><rect x="-4" y="-130" width="130" height="270"/></clipPath>
          <clipPath id="mlo-eyel-clip-${uid}"><ellipse cx="-21" cy="8" rx="11.2" ry="12.2"/></clipPath>
          <clipPath id="mlo-eyer-clip-${uid}"><ellipse cx="27" cy="7" rx="11.2" ry="12.2"/></clipPath>
        </defs>
        <g clip-path="url(#mlo-clip-${uid})">
          <rect width="200" height="200" fill="url(#mlo-bg-${uid})"/>

          <!-- BACK LAYER: 2 LINELESS FLOATING CREAM ENVELOPES (plus back-arc orbit in thinking!) -->
          <g class="mlo-env-l" transform="translate(26, 106) rotate(28)">
            <rect x="-15" y="-10.5" width="30" height="21" rx="2.8" fill="#fdf1e4"/>
            <path d="M -14.5 -9.5 L 0 2.5 L 14.5 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M -13.5 9 L -4.5 0.5 M 13.5 9 L 4.5 0.5" stroke="#e8cbb9" stroke-width="1.2" stroke-linecap="round"/>
            <path d="M 8.5 5.2 C 8.5 3.6, 6.4 3.4, 6.4 4.8 C 6.4 6.2, 8.5 7.6, 8.5 7.6 C 8.5 7.6, 10.6 6.2, 10.6 4.8 C 10.6 3.4, 8.5 3.6, 8.5 5.2 Z" fill="#f75d50"/>
          </g>
          <g class="mlo-env-r" transform="translate(173, 129) rotate(-22)">
            <rect x="-15.5" y="-10.5" width="31" height="21" rx="2.8" fill="#fdf1e4"/>
            <path d="M -15 -9.5 L 0 2.5 L 15 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M -14 9 L -4.5 0.5 M 14 9 L 4.5 0.5" stroke="#e8cbb9" stroke-width="1.2" stroke-linecap="round"/>
            <path d="M 9.0 5.0 C 9.0 3.4, 6.9 3.2, 6.9 4.6 C 6.9 6.0, 9.0 7.4, 9.0 7.4 C 9.0 7.4, 11.1 6.0, 11.1 4.6 C 11.1 3.2, 9.0 3.4, 9.0 5.0 Z" fill="#f75d50"/>
          </g>
          <!-- 3rd envelope (back-arc copy, active in thinking orbit only) -->
          <g class="mlo-env-c-b" opacity="0">
            <rect x="-15" y="-10.5" width="30" height="21" rx="2.8" fill="#fdf1e4"/>
            <path d="M -14.5 -9.5 L 0 2.5 L 14.5 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M 8.5 5.2 C 8.5 3.6, 6.4 3.4, 6.4 4.8 C 6.4 6.2, 8.5 7.6, 8.5 7.6 C 8.5 7.6, 10.6 6.2, 10.6 4.8 C 10.6 3.4, 8.5 3.6, 8.5 5.2 Z" fill="#f75d50"/>
          </g>

          <!-- MAIN POSTBOX ROOT (centered cleanly at (99, 100), slight -1.2deg vintage tilt!) -->
          <g class="mlo-root" transform="translate(99, 100)">
            <!-- LAYER 1: MAIN LINELESS POSTBOX BODY + DUAL RIM SILHOUETTE -->
            <g class="mlo-body">
              <!-- Razor-clean left cyan (#3cc4fe) & right coral (#ff7b6b) outer offset bands -->
              <g clip-path="url(#mlo-left-${uid})">
                <path d="M -52 -44 L 47 -44 L 48 -23 C 51 -22, 51 -15, 47 -14 L 51 58 C 56 61, 56 69, 51 71 L 58 88 C 36 104, -36 104, -58 88 L -51 71 C -56 69, -56 61, -51 58 L -50 -14 C -54 -15, -54 -22, -50 -23 Z"
                      transform="translate(-4.8, 0.2)" fill="#43c4fe"/>
              </g>
              <g clip-path="url(#mlo-right-${uid})">
                <path d="M -52 -44 L 47 -44 L 48 -23 C 51 -22, 51 -15, 47 -14 L 51 58 C 56 61, 56 69, 51 71 L 58 88 C 36 104, -36 104, -58 88 L -51 71 C -56 69, -56 61, -51 58 L -50 -14 C -54 -15, -54 -22, -50 -23 Z"
                      transform="translate(3.8, 0.2)" fill="#ff7669"/>
              </g>

              <!-- Flared lower cast-iron plinth foot (extends smoothly into circular bottom, zero black stroke!) -->
              <path d="M -52 67 L 52 67 L 60 88 C 36 106, -36 106, -60 88 Z" fill="url(#mlo-cyl-${uid})"/>
              <path d="M -52 67 L -28 67 L -32 95 C -44 92, -54 88, -60 85 Z" fill="#13233d" opacity="0.72"/>
              <path d="M 38 69 L 47 69 L 54 86 C 50 88, 46 90, 42 91 Z" fill="#3a5278" opacity="0.65"/>

              <!-- Main lower cylinder drum (y=-16..62) -->
              <path d="M -50 -16 L 47 -16 L 51 62 C 26 70, -26 70, -51 62 Z" fill="url(#mlo-cyl-${uid})"/>
              <!-- Crisp left shadow edge + subtle vertical inner rim reflection -->
              <path d="M -50 -16 L -34 -16 L -34 65 L -51 62 Z" fill="#12223a" opacity="0.72"/>
              <path d="M -47.2 -12 L -47.2 58" stroke="#3c5e91" stroke-width="2.1" stroke-linecap="round" opacity="0.68"/>
              <!-- Signature enamelled vertical white-lavender metallic reflection on right edge! -->
              <path d="M 43.5 -12 L 46.8 57" stroke="#d5d4e2" stroke-width="2.9" stroke-linecap="round" opacity="0.88"/>
              <!-- Soft cast shadow from mid torus ring -->
              <path d="M -50 -16 C -20 -11, 20 -11, 47 -16 L 47.4 -9.5 C 20 -5, -20 -5, -50 -9.5 Z" fill="#0d192c" opacity="0.68"/>

              <!-- Base molded torus ring (y=57..71, lineless!) -->
              <path d="M -52 57 C -24 65, 24 65, 52 57 C 56 59, 56 67, 52 70 C 24 78, -24 78, -52 70 C -56 67, -56 59, -52 57 Z"
                    fill="url(#mlo-ring-${uid})"/>
              <path d="M -49 60 C -22 67, 22 67, 49 60" fill="none" stroke="#4f6d99" stroke-width="2.0" stroke-linecap="round" opacity="0.72"/>
              <path d="M 28 63.2 C 38 62, 46 60.5, 52 58.2" fill="none" stroke="#d8d8e6" stroke-width="2.4" stroke-linecap="round" opacity="0.92"/>
              <path d="M -52 67 C -24 75, 24 75, 52 67 L 52 71 C 24 79, -24 79, -52 71 Z" fill="#0e1b30" opacity="0.75"/>

              <!-- Upper mail-slot drum (extends to y=-60 tucked behind cap so tilt/lift NEVER shows a gap!) -->
              <path d="M -50 -60 L 47 -60 L 48 -18 L -50 -18 Z" fill="url(#mlo-cyl-${uid})"/>
              <path d="M -50 -60 L -34 -60 L -34 -18 L -50 -18 Z" fill="#12223a" opacity="0.68"/>
              <path d="M -47.2 -42 L -47.2 -22" stroke="#3c5e91" stroke-width="2.0" stroke-linecap="round" opacity="0.65"/>
              <path d="M 43.2 -42 L 43.6 -22" stroke="#d5d4e2" stroke-width="2.9" stroke-linecap="round" opacity="0.88"/>
              <!-- Upper neck cast shadow -->
              <path d="M -50 -46 L 47 -46 L 47 -39 C 18 -43, -18 -43, -50 -39 Z" fill="#0c1729" opacity="0.72"/>

              <!-- Mid belly molded torus ring (y=-23..-13, lineless!) -->
              <path d="M -51 -23 C -22 -18, 22 -18, 48 -23 C 52 -21, 52 -15, 48 -13 C 22 -8, -22 -8, -51 -13 C -55 -15, -55 -21, -51 -23 Z"
                    fill="url(#mlo-ring-${uid})"/>
              <path d="M -49 -20.5 C -22 -16.5, 22 -16.5, 47 -20.5" fill="none" stroke="#5372a0" stroke-width="2.0" stroke-linecap="round" opacity="0.76"/>
              <path d="M 30 -18.5 C 39 -19.5, 45 -20.8, 49.5 -22.2" fill="none" stroke="#dadbe8" stroke-width="2.3" stroke-linecap="round" opacity="0.92"/>
              <path d="M -51 -15.5 C -22 -11, 22 -11, 48 -15.5 L 48 -12.5 C 22 -8, -22 -8, -51 -12.5 Z" fill="#0d192c" opacity="0.78"/>

              <!-- RAISED MAIL-SLOT BEZEL & RECESSED OPENING (lineless!) -->
              <rect x="-32" y="-44" width="69" height="20" rx="6.5" fill="#2d456b"/>
              <path d="M -27 -43.2 L 32 -43.2" stroke="#5b7aa8" stroke-width="1.8" stroke-linecap="round" opacity="0.8"/>
              <rect x="-32" y="-31" width="69" height="7.5" rx="3.5" fill="#13233d" opacity="0.65"/>
              <rect x="-27.5" y="-39.5" width="60" height="11.5" rx="4.2" fill="#09111f"/>

              <!-- PEEKING LINELESS CREAM ENVELOPE (exact 1:1 angle & fold!) -->
              <g class="mlo-letter">
                <!-- Soft cast shadow under envelope onto navy body -->
                <path d="M -10 -31 L 24 -34 L 35 -22 L 4 -15 Z" transform="translate(0, 4.0)" fill="#0a1322" opacity="0.45"/>
                <path d="M -10 -33.5 L 20 -36.5 L 34 -24.5 L 4.5 -17.5 Z" fill="#fdf1e4"/>
                <path d="M -9 -33 L 13 -25.8 L 20 -35.8" fill="none" stroke="#d2a892" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M 4.5 -18.2 L 10 -25.5 M 32.5 -24.8 L 16 -27.2" stroke="#ebd1c0" stroke-width="1.2" stroke-linecap="round"/>
              </g>

              <!-- 1:1 SOULFUL LINELESS KAWAII FACE (big dark coffee irises + white outer sclera crescents + glowing coral blush!) -->
              <g class="mlo-face">
                <ellipse cx="-27" cy="24" rx="9.0" ry="4.8" fill="url(#mlo-blush-${uid})"/>
                <ellipse cx="34" cy="23" rx="9.0" ry="4.8" fill="url(#mlo-blush-${uid})"/>

                <!-- OPEN SOULFUL EYES (exact 1:1 white outer-bottom crescent sclera + espresso-chestnut iris!) -->
                <g class="mlo-eyes-open">
                  <!-- Left eye -->
                  <ellipse cx="-21" cy="8" rx="11.2" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#mlo-eyel-clip-${uid})">
                    <g class="mlo-irisl">
                      <circle cx="-18.6" cy="6.2" r="9.8" fill="url(#mlo-iris-${uid})"/>
                      <circle cx="-21.4" cy="2.2" r="3.3" fill="#ffffff"/>
                      <circle cx="-14.4" cy="11.0" r="1.75" fill="#ffffff"/>
                    </g>
                  </g>
                  <!-- Right eye -->
                  <ellipse cx="27" cy="7" rx="11.2" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#mlo-eyer-clip-${uid})">
                    <g class="mlo-irisr">
                      <circle cx="24.6" cy="5.2" r="9.8" fill="url(#mlo-iris-${uid})"/>
                      <circle cx="22.0" cy="1.2" r="3.3" fill="#ffffff"/>
                      <circle cx="28.8" cy="10.0" r="1.75" fill="#ffffff"/>
                    </g>
                  </g>
                </g>

                <!-- BLINK -->
                <g class="mlo-eyes-blink" opacity="0">
                  <path d="M -31 9 Q -21 15.5, -11 9" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 17 8 Q 27 14.5, 37 8" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/>
                </g>

                <!-- DONE HAPPY ^ ^ -->
                <g class="mlo-eyes-done" opacity="0">
                  <path d="M -31 11 Q -21 -2, -11 11" fill="none" stroke="#ffffff" stroke-width="4.0" stroke-linecap="round"/>
                  <path d="M 17 10 Q 27 -3, 37 10" fill="none" stroke="#ffffff" stroke-width="4.0" stroke-linecap="round"/>
                </g>

                <!-- OOPS > < + BIG BOLD LINELESS SKY-BLUE SWEAT DROP (super readable at 44px & 28px!) -->
                <g class="mlo-eyes-oops" opacity="0">
                  <path d="M -29 1 L -13 8 L -28 15" fill="none" stroke="#ffffff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M 35 0 L 19 7 L 34 14" fill="none" stroke="#ffffff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                  <g class="mlo-sweat">
                    <path d="M 48 -31 C 48 -31, 59.5 -14.5, 59.5 -7.0 C 59.5 -0.2, 54.4 4.8, 48 4.8 C 41.6 4.8, 36.5 -0.2, 36.5 -7.0 C 36.5 -14.5, 48 -31, 48 -31 Z"
                          fill="url(#mlo-sweat-${uid})"/>
                    <ellipse cx="44.4" cy="-9.5" rx="3.0" ry="5.6" transform="rotate(-12 44.4 -9.5)" fill="#ffffff" opacity="0.92"/>
                    <circle cx="51.2" cy="-1.5" r="2.0" fill="#ffffff" opacity="0.72"/>
                  </g>
                </g>

                <!-- Cute tiny mouth states -->
                <path class="mlo-m-norm" d="M -1.5 16.5 Q 4.0 22.8, 9.5 16.5" fill="none" stroke="#0b1424" stroke-width="2.9" stroke-linecap="round"/>
                <path class="mlo-m-done" d="M -4.5 15.5 Q 4.0 28.0, 12.5 15.5 Z" fill="#fb6658" opacity="0"/>
                <path class="mlo-m-oops" d="M -4 19.5 Q 0 15.5, 4 19.5 Q 8 23.5, 12 18.5" fill="none" stroke="#0b1424" stroke-width="2.8" stroke-linecap="round" opacity="0"/>
              </g>
            </g>

            <!-- LAYER 2: ARTICULATED LINELESS GRAND DOME CAP + NECK COLLARS (1:1 Ref!) -->
            <g class="mlo-cap">
              <!-- Outer cyan left / coral right rim silhouette on cap -->
              <g clip-path="url(#mlo-left-${uid})">
                <path d="M -64 -62 C -54 -84, -26 -93, 0 -93 C 26 -93, 52 -84, 62 -64 C 65 -60, 64 -55, 58 -54 C 58 -48, 55 -44, 48 -42 L -52 -42 C -58 -44, -62 -49, -62 -55 C -66 -56, -67 -59, -64 -62 Z"
                      transform="translate(-4.8, -1.2)" fill="#43c4fe"/>
              </g>
              <g clip-path="url(#mlo-right-${uid})">
                <path d="M -64 -62 C -54 -84, -26 -93, 0 -93 C 26 -93, 52 -84, 62 -64 C 65 -60, 64 -55, 58 -54 C 58 -48, 55 -44, 48 -42 L -52 -42 C -58 -44, -62 -49, -62 -55 C -66 -56, -67 -59, -64 -62 Z"
                      transform="translate(3.8, -0.6)" fill="#ff7669"/>
              </g>

              <!-- Lower tucked neck collar -->
              <path d="M -54 -48 C -24 -54, 24 -54, 51 -48 C 53 -44, 52 -40, 48 -39 C 22 -45, -22 -45, -52 -39 C -56 -40, -56 -44, -54 -48 Z"
                    fill="#1d3152"/>
              <path d="M -52 -42 C -22 -48, 22 -48, 49 -42" fill="none" stroke="#476591" stroke-width="1.8" stroke-linecap="round" opacity="0.72"/>

              <!-- Stepped middle cap fascia -->
              <path d="M -62 -61 C -26 -69, 26 -69, 59 -62 C 60 -54, 57 -48, 51 -47 C 22 -54, -22 -54, -56 -47 C -61 -48, -63 -54, -62 -61 Z"
                    fill="url(#mlo-ring-${uid})"/>
              <path d="M -62 -61 L -44 -61 L -42 -48 L -56 -47 C -61 -48, -63 -54, -62 -61 Z" fill="#12223a" opacity="0.72"/>
              <path d="M -56 -50 C -22 -57, 22 -57, 52 -50" fill="none" stroke="#0e1a2e" stroke-width="3.2" stroke-linecap="round" opacity="0.82"/>

              <!-- Rounded cast-iron cupola dome -->
              <path d="M -63 -65 C -52 -86, -24 -93, 0 -93 C 24 -93, 50 -86, 60 -67 C 26 -74, -26 -74, -63 -65 Z"
                    fill="url(#mlo-dome-${uid})"/>
              <!-- Crisp pale-lavender specular crescent on upper-right of dome (1:1!) -->
              <path d="M 4 -90 C 23 -89, 39 -83, 49 -75 C 38 -78, 22 -83, 4 -88 Z" fill="#d8d8e6" opacity="0.92"/>
              <!-- Wide protruding brim lip -->
              <path d="M -65 -64 C -28 -74, 28 -74, 62 -66 C 65 -63, 64 -58, 60 -57 C 26 -65, -26 -65, -62 -56 C -66 -57, -67 -61, -65 -64 Z"
                    fill="#263d61"/>
              <!-- Crisp silver-white brim highlight sweeping right -->
              <path d="M -59 -64 C -24 -73, 26 -73, 58 -65.5" fill="none" stroke="#4f6c96" stroke-width="2.0" stroke-linecap="round" opacity="0.75"/>
              <path d="M 22 -69.5 C 38 -68.8, 51 -67.2, 61 -63.5 C 51 -64.8, 38 -66.5, 22 -67.8 Z" fill="#dadbe8" opacity="0.95"/>
              <path d="M -62 -58 C -26 -67, 26 -67, 60 -59 L 59 -56.2 C 26 -64.2, -26 -64.2, -61 -55.2 Z" fill="#0d182b" opacity="0.8"/>
            </g>
          </g>
          <!-- FRONT LAYER: ORBITING ENVELOPES PASSING IN FRONT OF POSTBOX IN THINKING STATE -->
          <g class="mlo-orbit-front">
            <g class="mlo-env-l-f" opacity="0">
              <rect x="-15" y="-10.5" width="30" height="21" rx="2.8" fill="#fff6ec"/>
              <path d="M -14.5 -9.5 L 0 2.5 L 14.5 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M -13.5 9 L -4.5 0.5 M 13.5 9 L 4.5 0.5" stroke="#e8cbb9" stroke-width="1.2" stroke-linecap="round"/>
              <path d="M 8.5 5.2 C 8.5 3.6, 6.4 3.4, 6.4 4.8 C 6.4 6.2, 8.5 7.6, 8.5 7.6 C 8.5 7.6, 10.6 6.2, 10.6 4.8 C 10.6 3.4, 8.5 3.6, 8.5 5.2 Z" fill="#f75d50"/>
            </g>
            <g class="mlo-env-r-f" opacity="0">
              <rect x="-15.5" y="-10.5" width="31" height="21" rx="2.8" fill="#fff6ec"/>
              <path d="M -15 -9.5 L 0 2.5 L 15 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M -14 9 L -4.5 0.5 M 14 9 L 4.5 0.5" stroke="#e8cbb9" stroke-width="1.2" stroke-linecap="round"/>
              <path d="M 9.0 5.0 C 9.0 3.4, 6.9 3.2, 6.9 4.6 C 6.9 6.0, 9.0 7.4, 9.0 7.4 C 9.0 7.4, 11.1 6.0, 11.1 4.6 C 11.1 3.2, 9.0 3.4, 9.0 5.0 Z" fill="#f75d50"/>
            </g>
            <g class="mlo-env-c-f" opacity="0">
              <rect x="-15" y="-10.5" width="30" height="21" rx="2.8" fill="#fff6ec"/>
              <path d="M -14.5 -9.5 L 0 2.5 L 14.5 -9.5" fill="none" stroke="#d4ac96" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M 8.5 5.2 C 8.5 3.6, 6.4 3.4, 6.4 4.8 C 6.4 6.2, 8.5 7.6, 8.5 7.6 C 8.5 7.6, 10.6 6.2, 10.6 4.8 C 10.6 3.4, 8.5 3.6, 8.5 5.2 Z" fill="#f75d50"/>
            </g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: -1.2, capY: 0, capRot: 0, letY: 0, letRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.mlo-root'),
        cap: host.querySelector('.mlo-cap'),
        letter: host.querySelector('.mlo-letter'),
        envL: host.querySelector('.mlo-env-l'),
        envR: host.querySelector('.mlo-env-r'),
        envCB: host.querySelector('.mlo-env-c-b'),
        envLF: host.querySelector('.mlo-env-l-f'),
        envRF: host.querySelector('.mlo-env-r-f'),
        envCF: host.querySelector('.mlo-env-c-f'),
        sweat: host.querySelector('.mlo-sweat'),
        face: host.querySelector('.mlo-face'),
        irisL: host.querySelector('.mlo-irisl'),
        irisR: host.querySelector('.mlo-irisr'),
        eyesOpen: host.querySelector('.mlo-eyes-open'),
        eyesBlink: host.querySelector('.mlo-eyes-blink'),
        eyesDone: host.querySelector('.mlo-eyes-done'),
        eyesOops: host.querySelector('.mlo-eyes-oops'),
        mNorm: host.querySelector('.mlo-m-norm'),
        mDone: host.querySelector('.mlo-m-done'),
        mOops: host.querySelector('.mlo-m-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      let tTx = mx * 1.2;
      let tTy = Math.sin(t * 2.1) * 1.5 + my * 0.7;
      let tRot = -1.2 + Math.sin(t * 1.5) * 1.4 + mx * 1.8 + pokeWave * 6.5;
      let tCapY = -Math.abs(pokeWave) * 4.5;
      let tCapRot = pokeWave * 7.0;
      let tLetY = Math.sin(t * 2.4) * 1.5;
      let tLetRot = Math.sin(t * 2.0) * 2.6;
      let tFxX = mx * 1.6;
      let tFxY = my * 1.0;

      if (st === 'thinking') {
        tRot = -4.5 + Math.sin(t * 1.4) * 1.8;
        tCapY = -2.2 + Math.sin(t * 1.6) * 1.0;
        tCapRot = -3.8;
        tLetY = -3.4 + Math.sin(t * 2.5) * 2.4;
        tLetRot = Math.sin(t * 2.5) * 5.0;
        tFxX = 2.2; tFxY = -2.2;
      } else if (st === 'coding') {
        const pump = Math.abs(Math.sin(t * 6.6));
        tTy = 1.6 - pump * 3.2;
        tRot = -1.2 + Math.sin(t * 6.6) * 3.8;
        tCapY = -pump * 3.2;
        tLetY = -pump * 5.6;
        tLetRot = Math.sin(t * 6.6) * 8.5;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.0));
        tTy = -hop * 3.6;
        tRot = -1.2 + Math.sin(t * 5.0) * 5.5;
        tCapY = -hop * 3.6;
        tCapRot = Math.sin(t * 5.0) * 4.5;
        tLetY = -4.5 - hop * 3.0;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 26) * 2.0;
        tTx = sh;
        tRot = 3.5 + sh * 1.3;
        tCapRot = 4.8 + sh * 1.0;
        tCapY = -0.6;
        tLetRot = -16.0;
        tLetY = 2.0;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 15 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k;
      s.capY += (tCapY - s.capY) * k; s.capRot += (tCapRot - s.capRot) * k;
      s.letY += (tLetY - s.letY) * k; s.letRot += (tLetRot - s.letRot) * k;
      s.fxX += (tFxX - s.fxX) * k; s.fxY += (tFxY - s.fxY) * k;

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.3) > 4.16);
      const orbitA = t * 2.15;
      // Track whichever envelope is currently sweeping across the front of the postbox in thinking!
      let trackX = 0;
      if (st === 'thinking') {
        for (let i = 0; i < 3; i++) {
          const a = orbitA + (i * Math.PI * 2) / 3;
          if (Math.sin(a) > 0.15) trackX = Math.cos(a) * 3.8;
        }
      }
      const gx = st === 'coding' ? Math.sin(t * 4.5) * 2.4 : (st === 'thinking' ? trackX : s.fxX * 0.9);
      const gy = st === 'thinking' ? (1.2 + Math.sin(t * 2.15) * 1.1) : s.fxY * 0.8;

      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(99 + s.tx).toFixed(2)}, ${(103 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(0.965)`);
        r.cap.setAttribute('transform', `translate(0, ${s.capY.toFixed(2)}) rotate(${s.capRot.toFixed(2)} 0 -46)`);
        r.letter.setAttribute('transform', `translate(0, ${s.letY.toFixed(2)}) rotate(${s.letRot.toFixed(2)} 8 -28)`);

        if (st === 'thinking') {
          // 3 envelopes orbiting cleanly around the postbox in a tilted 2.5D ring (true front/back occlusion!)
          const pairs = [[r.envL, r.envLF], [r.envR, r.envRF], [r.envCB, r.envCF]];
          for (let i = 0; i < 3; i++) {
            const a = orbitA + (i * Math.PI * 2) / 3;
            const ca = Math.cos(a);
            const sa = Math.sin(a); // > 0 in front of postbox, < 0 behind postbox
            const ox = 100 + ca * 76;
            const oy = 122 + sa * 24 - ca * 13; // tilted orbit plane around cylinder!
            const sc = 0.86 + (sa + 1) * 0.15;  // 0.86 in back -> 1.16 in front
            const rot = -10 + ca * 18;
            const xf = `translate(${ox.toFixed(1)}, ${oy.toFixed(1)}) rotate(${rot.toFixed(1)}) scale(${sc.toFixed(2)})`;
            const [elB, elF] = pairs[i];
            if (sa >= 0) {
              if (elB) elB.setAttribute('opacity', '0');
              if (elF) { elF.setAttribute('opacity', '1'); elF.setAttribute('transform', xf); }
            } else {
              if (elF) elF.setAttribute('opacity', '0');
              if (elB) { elB.setAttribute('opacity', '0.94'); elB.setAttribute('transform', xf); }
            }
          }
        } else {
          if (r.envLF) r.envLF.setAttribute('opacity', '0');
          if (r.envRF) r.envRF.setAttribute('opacity', '0');
          if (r.envCF) r.envCF.setAttribute('opacity', '0');
          if (r.envCB) r.envCB.setAttribute('opacity', '0');
          r.envL.setAttribute('opacity', '1');
          r.envR.setAttribute('opacity', '1');
          r.envL.setAttribute('transform', `translate(26, ${(106 + Math.sin(t * 2.2) * 5.0).toFixed(1)}) rotate(${(28 + Math.sin(t * 1.8) * 6).toFixed(1)})`);
          r.envR.setAttribute('transform', `translate(173, ${(129 + Math.cos(t * 2.2) * 5.0).toFixed(1)}) rotate(${(-22 + Math.cos(t * 1.8) * 6).toFixed(1)})`);
        }
        if (r.sweat && st === 'oops') {
          const swY = Math.sin(t * 4.5) * 2.2;
          r.sweat.setAttribute('transform', `translate(0, ${swY.toFixed(2)})`);
        }
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.irisL.setAttribute('transform', `translate(${gx.toFixed(2)}, ${gy.toFixed(2)})`);
        r.irisR.setAttribute('transform', `translate(${gx.toFixed(2)}, ${gy.toFixed(2)})`);
        r.mNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops') ? '1' : '0');
        r.mDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.65 + 0.55 * Math.abs(Math.sin(t * 5.0));
          const sc2 = 0.65 + 0.55 * Math.abs(Math.cos(t * 5.0));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -13 L4.1 -4.1 L13 0 L4.1 4.1 L0 13 L-4.1 4.1 L-13 0 L-4.1 -4.1 Z" fill="#ffe86b" stroke="#c9183e" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#ffffff" stroke="#c9183e" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(28, 36) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(172, 46) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'pipo',
    no: '#23',
    clientAvatarIndex: 23,
    name: 'Pipo · 奶酪小鼠',
    sub: '暖橘夕橙渐变 · 半身大耳特写 · 精致耳根绒毛与三指小手 · 金奶酪',
    refUri: '',
    copy: {
      idle:     '抱着小奶酪眨巴大眼睛，乖巧待命中',
      thinking: '轻捧奶酪微微歪头，细细盘算细节…',
      coding:   '小爪飞快咔哧咔哧啃进任务进度！',
      done:     '高高举起金奶酪欢呼，完美交差啦！',
      oops:     '哎呀一吓！紧紧抱住奶酪圆耳大张',
    },
    bubble: {
      idle:     '吱吱～帮你守好每一块关键细节！',
      thinking: '唔…让我再仔细尝尝这个思路',
      coding:   '咔哧咔哧！一块一块全部啃完啦',
      done:     '圆满搞定，这块金奶酪分你一半 ✨',
      oops:     '吱！差点把奶酪碰掉，马上稳住！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.06" y1="0.04" x2="0.94" y2="0.96">
            <stop offset="0%" stop-color="#fcb982"/>
            <stop offset="54%" stop-color="#fb9663"/>
            <stop offset="100%" stop-color="#f6774e"/>
          </linearGradient>
          <linearGradient id="mouse-${uid}" x1="0.16" y1="0.08" x2="0.86" y2="0.94">
            <stop offset="0%" stop-color="#c4aebc"/>
            <stop offset="56%" stop-color="#b49eb0"/>
            <stop offset="100%" stop-color="#9e899e"/>
          </linearGradient>
          <linearGradient id="pipocheek-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stop-color="#f7e3dc"/>
            <stop offset="72%" stop-color="#f5dfd7"/>
            <stop offset="100%" stop-color="#efd4ca"/>
          </linearGradient>
          <linearGradient id="earp-${uid}" x1="0.2" y1="0.08" x2="0.8" y2="0.92">
            <stop offset="0%" stop-color="#ffc1c4"/>
            <stop offset="100%" stop-color="#fba0aa"/>
          </linearGradient>
          <linearGradient id="cheese-${uid}" x1="0.15" y1="0.05" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#ffea92"/>
            <stop offset="64%" stop-color="#ffd96b"/>
            <stop offset="100%" stop-color="#f7b744"/>
          </linearGradient>
          <linearGradient id="iris-${uid}" x1="0.3" y1="0" x2="0.6" y2="1">
            <stop offset="0%" stop-color="#271007"/>
            <stop offset="56%" stop-color="#471c0a"/>
            <stop offset="84%" stop-color="#e27a1c"/>
            <stop offset="100%" stop-color="#ffb83e"/>
          </linearGradient>
          <clipPath id="pipo-head-clip-${uid}">
            <path d="M -4 -47
                     C 3 -48, 10 -43, 14 -39
                     C 32 -34, 44 -20, 47 -1
                     L 60 9 L 52 15 L 58 21 L 54 24
                     C 54 35, 36 45.5, 0 46.5
                     C -36 45.5, -54 35, -54 24
                     L -58 21 L -52 15 L -60 9 L -47 -1
                     C -44 -20, -32 -35, -14 -40
                     L -16 -44 C -10 -44, -6 -42, -4 -47 Z"/>
          </clipPath>
          <!-- Head rim clip: hugs outer cheek tufts & wide chubby lower cheeks smoothly down to shoulders, clear of temples & center chin! -->
          <clipPath id="pipo-head-rim-clip-${uid}">
            <path d="M -75 -2 L 75 -2 L 75 41 L 34 41 C 28 22, 18 18, 0 18 C -18 18, -28 22, -34 41 L -75 41 Z"/>
          </clipPath>
          <clipPath id="pipo-earl-cyan-${uid}">
            <rect x="-60" y="-75" width="60" height="115"/>
          </clipPath>
          <clipPath id="pipo-earl-coral-${uid}">
            <rect x="-4" y="-75" width="44" height="80"/>
          </clipPath>
          <clipPath id="pipo-eyel-clip-${uid}">
            <ellipse cx="-21.2" cy="-1.2" rx="11.8" ry="12.2"/>
          </clipPath>
          <clipPath id="pipo-eyer-clip-${uid}">
            <ellipse cx="23.2" cy="-0.4" rx="11.8" ry="12.2"/>
          </clipPath>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- HALF-BODY BUST FRAMING (LOWERED SO FULL GIANT MOUSE EARS STAY 100% UNCLIPPED FOR 28PX RECOGNITION, CHEESE & FINGERS VISIBLE!) -->
          <g class="pipo-root" transform="translate(100, 145) scale(1.10)">
            <!-- SILKY BABY-PINK TAIL SWEEPING AROUND BOTTOM LEFT + SOFT PURPLE UNDERSIDE SHADOW (1:1 REF!) -->
            <g class="pipo-tail" transform="translate(-42, 62)">
              <!-- Electric cyan outer left/bottom rim on pink tail -->
              <path d="M 6 -16 C -16 -12, -32 0, -28 14 C -24 27, 4 31, 44 25 C 48 24, 48 20, 42 19 C 10 21, -14 16, -15 7 C -16 -1, -4 -6, 10 -8 Z"
                    fill="#4bcfff" transform="translate(-2.6, 0.4)"/>
              <!-- Soft purple-lavender ground/belly shadow tucked inside tail curve -->
              <ellipse cx="42" cy="14" rx="45" ry="13" fill="#8c7491" opacity="0.88"/>
              <!-- Silky baby-pink curling tail -->
              <path d="M 6 -16 C -16 -12, -32 0, -28 14 C -24 27, 4 31, 44 25 C 48 24, 48 20, 42 19 C 10 21, -14 16, -15 7 C -16 -1, -4 -6, 10 -8 Z"
                    fill="#ffb7c2"/>
            </g>

            <!-- COMPACT CHUBBY PEAR-SHAPED SEATED BODY (NARROWER NECK UNDER CHEEKS, GRADUALLY WIDENING DOWNWARD ROUND & CUTE!) -->
            <g class="pipo-body">
              <!-- Electric cyan left / coral right outer rim along body sides -->
              <path d="M -32 14 C -37 22, -43 31, -46 39 L -50 43 L -46 47 C -52 61, -42 78, -16 81 L 16 81 C 42 78, 52 61, 46 47 L 50 43 L 46 39 C 43 31, 37 22, 32 14 Z"
                    fill="#4bcfff" transform="translate(-2.8, 0.2)"/>
              <path d="M -32 14 C -37 22, -43 31, -46 39 L -50 43 L -46 47 C -52 61, -42 78, -16 81 L 16 81 C 42 78, 52 61, 46 47 L 50 43 L 46 39 C 43 31, 37 22, 32 14 Z"
                    fill="#fb5c58" transform="translate(2.8, 0.2)"/>
              <!-- Main pear-shaped lavender-gray body: tucked narrower under cheeks, smoothly widening into plump round bottom -->
              <path d="M -32 14 C -37 22, -43 31, -46 39 L -50 43 L -46 47 C -52 61, -42 78, -16 81 L 16 81 C 42 78, 52 61, 46 47 L 50 43 L 46 39 C 43 31, 37 22, 32 14 Z"
                    fill="url(#mouse-${uid})"/>
              <!-- Soft arm-fold contour curves following the rounded pear shoulders -->
              <path d="M -39 34 C -44 43, -40 52, -28 53" fill="none" stroke="#8e7d94" stroke-width="2.2" stroke-linecap="round" opacity="0.56"/>
              <path d="M 39 34 C 44 43, 40 52, 28 53" fill="none" stroke="#8e7d94" stroke-width="2.2" stroke-linecap="round" opacity="0.56"/>
              <!-- Warm cream oval belly sitting cleanly below cheese and between feet -->
              <ellipse cx="0" cy="59" rx="34" ry="22" fill="#fcf3ec"/>

              <!-- TWO PLUMP 3-TOED CREAM FEET (CRISP ARCHED SEAM + 2 TOE CREASES EACH!) -->
              <g transform="translate(-21, 73)">
                <path d="M -13 4 C -14 -4, -8 -10, 0 -10 C 8 -10, 14 -4, 13 4 C 11 8, -11 8, -13 4 Z"
                      fill="#fef5ee" stroke="#96849b" stroke-width="1.8" stroke-linejoin="round"/>
                <path d="M -4.2 6.8 L -3.6 -0.8 M 4.2 6.8 L 3.6 -0.8" stroke="#96849b" stroke-width="2.1" stroke-linecap="round"/>
              </g>
              <g transform="translate(21, 73)">
                <path d="M -13 4 C -14 -4, -8 -10, 0 -10 C 8 -10, 14 -4, 13 4 C 11 8, -11 8, -13 4 Z"
                      fill="#fef5ee" stroke="#96849b" stroke-width="1.8" stroke-linejoin="round"/>
                <path d="M -4.2 6.8 L -3.6 -0.8 M 4.2 6.8 L 3.6 -0.8" stroke="#96849b" stroke-width="2.1" stroke-linecap="round"/>
              </g>
            </g>

            <!-- HEAD + GIANT LUSH TEARDROP PINK EARS + CHEEK TUFTS + GLOSSY EYES (1:1 REF!) -->
            <g class="pipo-head" transform="translate(0, -24)">
              <!-- Left giant lush teardrop ear (cyan left/top-left rim + coral upper-inner slope rim!) -->
              <g class="pipo-ear-l" transform="translate(-36, -18)">
                <g clip-path="url(#pipo-earl-cyan-${uid})">
                  <path d="M 22 -14 C 18 -38, 2 -60, -16 -62 C -35 -64, -47 -44, -46 -21 C -45 2, -31 18, -10 22 C 6 24, 24 8, 22 -14 Z"
                        fill="#4bcfff" transform="translate(-2.8, -0.8)"/>
                </g>
                <g clip-path="url(#pipo-earl-coral-${uid})">
                  <path d="M 22 -14 C 18 -38, 2 -60, -16 -62 C -35 -64, -47 -44, -46 -21 C -45 2, -31 18, -10 22 C 6 24, 24 8, 22 -14 Z"
                        fill="#fb5c58" transform="translate(2.4, -0.8)"/>
                </g>
                <!-- Lavender-gray ear outer shell -->
                <path d="M 22 -14 C 18 -38, 2 -60, -16 -62 C -35 -64, -47 -44, -46 -21 C -45 2, -31 18, -10 22 C 6 24, 24 8, 22 -14 Z"
                      fill="url(#mouse-${uid})"/>
                <!-- Huge lush baby-pink inner ear cup -->
                <path d="M 15 -14 C 12 -33, -1 -51, -15 -53 C -30 -55, -39 -38, -38 -19 C -37 0, -25 12, -8 15 C 4 17, 17 4, 15 -14 Z"
                      fill="url(#earp-${uid})"/>
                <!-- Balanced ref-proportioned cream ear-to-head fur tufts (exact sweet spot ~9.5% of ear inner!) -->
                <path d="M 11.5 -36
                         C 10.5 -26, 8 -19, 4.5 -14.5
                         C -1 -15.2, -7 -14.2, -11.5 -10.8
                         C -7.2 -9.8, -4 -8, -2.5 -6
                         C -9.2 -5, -15 -0.8, -19.8 5.2
                         C -12.2 5.4, -3.5 4.6, 5 3.2
                         L 17 -4 L 14.5 -24 Z"
                      fill="#fdf3ed"/>
              </g>

              <!-- Right giant lush teardrop ear (full coral top/outer rim + huge pink cup + balanced ear-to-head fur tufts!) -->
              <g class="pipo-ear-r" transform="translate(36, -18)">
                <path d="M -22 -14 C -18 -38, -2 -60, 16 -62 C 35 -64, 47 -44, 46 -21 C 45 2, 31 18, 10 22 C -6 24, -24 8, -22 -14 Z"
                      fill="#fb5c58" transform="translate(2.8, -0.8)"/>
                <path d="M -22 -14 C -18 -38, -2 -60, 16 -62 C 35 -64, 47 -44, 46 -21 C 45 2, 31 18, 10 22 C -6 24, -24 8, -22 -14 Z"
                      fill="#fb5c58" transform="translate(-2.0, -1.0)"/>
                <!-- Lavender-gray ear outer shell -->
                <path d="M -22 -14 C -18 -38, -2 -60, 16 -62 C 35 -64, 47 -44, 46 -21 C 45 2, 31 18, 10 22 C -6 24, -24 8, -22 -14 Z"
                      fill="url(#mouse-${uid})"/>
                <!-- Huge lush baby-pink inner ear cup -->
                <path d="M -15 -14 C -12 -33, 1 -51, 15 -53 C 30 -55, 39 -38, 38 -19 C 37 0, 25 12, 8 15 C -4 17, -17 4, -15 -14 Z"
                      fill="url(#earp-${uid})"/>
                <!-- Balanced ref-proportioned cream ear-to-head fur tufts (exact sweet spot ~9.5% of ear inner!) -->
                <path d="M -11.5 -36
                         C -10.5 -26, -8 -19, -4.5 -14.5
                         C 1 -15.2, 7 -14.2, 11.5 -10.8
                         C 7.2 -9.8, 4 -8, 2.5 -6
                         C 9.2 -5, 15 -0.8, 19.8 5.2
                         C 12.2 5.4, 3.5 4.6, -5 3.2
                         L -17 -4 L -14.5 -24 Z"
                      fill="#fdf3ed"/>
              </g>

              <!-- Crisp coral highlight strictly along the top of the 2 overlapping crown tufts between the ears -->
              <path d="M -16 -44 C -10 -46, -6 -44, -4 -48 C 3 -48, 10 -44, 15 -39" fill="none" stroke="#fb5c58" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
              <!-- Blue left / coral right rim on cheek tufts & wider plump lower cheeks (cleanly clear of temples/ears and center chin!) -->
              <g clip-path="url(#pipo-head-rim-clip-${uid})">
                <path d="M -4 -47
                         C 3 -48, 10 -43, 14 -39
                         C 32 -34, 44 -20, 47 -1
                         L 60 9 L 52 15 L 58 21 L 54 24
                         C 54 35, 36 45.5, 0 46.5
                         C -36 45.5, -54 35, -54 24
                         L -58 21 L -52 15 L -60 9 L -47 -1
                         C -44 -20, -32 -35, -14 -40
                         L -16 -44 C -10 -44, -6 -42, -4 -47 Z"
                      fill="#4bcfff" transform="translate(-2.8, 0.2)"/>
                <path d="M -4 -47
                         C 3 -48, 10 -43, 14 -39
                         C 32 -34, 44 -20, 47 -1
                         L 60 9 L 52 15 L 58 21 L 54 24
                         C 54 35, 36 45.5, 0 46.5
                         C -36 45.5, -54 35, -54 24
                         L -58 21 L -52 15 L -60 9 L -47 -1
                         C -44 -20, -32 -35, -14 -40
                         L -16 -44 C -10 -44, -6 -42, -4 -47 Z"
                      fill="#fb5c58" transform="translate(2.8, -0.4)"/>
              </g>

              <!-- Pear-shaped fluffy lavender-gray mouse head: narrower upper forehead -> clearly WIDER plump lower cheeks + rounded chin! -->
              <path d="M -4 -47
                       C 3 -48, 10 -43, 14 -39
                       C 32 -34, 44 -20, 47 -1
                       L 60 9 L 52 15 L 58 21 L 54 24
                       C 54 35, 36 45.5, 0 46.5
                       C -36 45.5, -54 35, -54 24
                       L -58 21 L -52 15 L -60 9 L -47 -1
                       C -44 -20, -32 -35, -14 -40
                       L -16 -44 C -10 -44, -6 -42, -4 -47 Z"
                    fill="url(#mouse-${uid})"/>
              <!-- Subtle overlapping crown-tuft shadow crease matching macro ref -->
              <path d="M -15 -41 C -9 -42, -4 -40, 0 -37 C -6 -38, -11 -38, -15 -37 Z" fill="#9a859a" opacity="0.52"/>
              <path d="M -4 -47 C -1 -44, 2 -41, 4 -38 C 0 -40, -3 -42, -6 -42 Z" fill="#9a859a" opacity="0.38"/>

              <!-- Sculpted INSET rosy-cream lower cheek mask (synced 1:1 to BOTH eye bottoms +4.5px AND nose/muzzle +3px!) -->
              <g clip-path="url(#pipo-head-clip-${uid})">
                <path d="M -51.5 17.4
                         C -45.5 10.6, -37.0 10.4, -27.5 15.2
                         C -20.5 18.6, -13.5 19.2, -7.5 17.6
                         C -2.5 16.4, 4.5 16.4, 9.5 17.6
                         C 15.5 19.2, 22.5 18.8, 29.5 15.6
                         C 38.5 11.0, 46.5 11.2, 52.0 18.0
                         C 49.5 17.6, 46.5 18.0, 44.5 19.4
                         C 47.8 21.6, 49.4 24.8, 48.6 28.8
                         C 46.8 36.8, 30.5 44.8, 0 45.6
                         C -30.5 44.8, -46.8 36.8, -48.6 28.6
                         C -49.4 24.6, -47.6 21.2, -44.2 19.0
                         C -46.4 17.6, -49.2 17.0, -51.5 17.4 Z"
                      fill="url(#pipocheek-${uid})"/>
              </g>

              <!-- FACE GROUP (1:1 REF EYE SIZE & SPACING + SYNCED NOSE & :3 MUZZLE RELATIVE TO CREAM CHEEKS!) -->
              <g class="pipo-face">
                <g class="pi-eye-normal">
                  <!-- Left glossy mouse eye (1:1 big juicy size, gap/eyeW=0.99, clean ~4.5px lavender band below!) -->
                  <ellipse cx="-21.2" cy="-1.2" rx="11.8" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#pipo-eyel-clip-${uid})">
                    <circle cx="-18.7" cy="-0.1" r="9.8" fill="url(#iris-${uid})"/>
                    <circle cx="-18.7" cy="-1.5" r="5.6" fill="#210d05"/>
                    <circle cx="-22.0" cy="-5.3" r="3.2" fill="#ffffff"/>
                    <circle cx="-14.4" cy="-6.0" r="1.15" fill="#ffffff" opacity="0.88"/>
                  </g>
                  <!-- Bold sculpted espresso upper-to-side eye outline -->
                  <path d="M -32.8 4.6
                           C -35.4 -3.2, -32.2 -14.8, -21.0 -15.2
                           C -10.2 -15.6, -7.2 -5.0, -9.8 3.2
                           C -10.2 4.2, -11.4 3.8, -11.2 2.6
                           C -9.6 -3.8, -12.2 -12.2, -21.0 -12.2
                           C -29.8 -12.2, -32.6 -3.4, -31.2 4.2
                           C -31.0 5.2, -32.4 5.4, -32.8 4.6 Z"
                        fill="#220e07"/>

                  <!-- Right glossy mouse eye (1px playful tilt, 1:1 big juicy size, clean ~4.5px lavender band below!) -->
                  <ellipse cx="23.2" cy="-0.4" rx="11.8" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#pipo-eyer-clip-${uid})">
                    <circle cx="20.7" cy="0.7" r="9.8" fill="url(#iris-${uid})"/>
                    <circle cx="20.7" cy="-0.7" r="5.6" fill="#210d05"/>
                    <circle cx="17.4" cy="-4.5" r="3.2" fill="#ffffff"/>
                    <circle cx="25.0" cy="-5.2" r="1.15" fill="#ffffff" opacity="0.88"/>
                  </g>
                  <!-- Bold sculpted espresso upper-to-side eye outline -->
                  <path d="M 11.6 4.0
                           C 9.2 -4.2, 12.2 -14.8, 23.0 -14.4
                           C 34.2 -14.0, 37.4 -2.4, 34.8 5.4
                           C 34.4 6.2, 33.0 6.0, 33.2 5.0
                           C 34.6 -2.6, 31.8 -11.4, 23.0 -11.4
                           C 14.2 -11.4, 11.6 -3.0, 13.2 3.4
                           C 13.4 4.6, 12.0 5.0, 11.6 4.0 Z"
                        fill="#220e07"/>
                </g>
                <g class="pi-eye-think" opacity="0">
                  <!-- Full round mouse eyes with curious upward-right pondering gaze + cozy rosy munching cheeks! -->
                  <ellipse cx="-21.2" cy="-1.2" rx="11.8" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#pipo-eyel-clip-${uid})">
                    <g class="pi-think-irisl">
                      <circle cx="-17.5" cy="-5.2" r="8.6" fill="url(#iris-${uid})"/>
                      <circle cx="-17.2" cy="-6.2" r="4.8" fill="#210d05"/>
                      <circle cx="-19.8" cy="-9.2" r="2.8" fill="#ffffff"/>
                    </g>
                  </g>
                  <path d="M -32.8 4.6 C -35.4 -3.2, -32.2 -14.8, -21.0 -15.2 C -10.2 -15.6, -7.2 -5.0, -9.8 3.2 C -10.2 4.2, -11.4 3.8, -11.2 2.6 C -9.6 -3.8, -12.2 -12.2, -21.0 -12.2 C -29.8 -12.2, -32.6 -3.4, -31.2 4.2 C -31.0 5.2, -32.4 5.4, -32.8 4.6 Z" fill="#220e07"/>
                  <ellipse cx="23.2" cy="-0.4" rx="11.8" ry="12.2" fill="#ffffff"/>
                  <g clip-path="url(#pipo-eyer-clip-${uid})">
                    <g class="pi-think-irisr">
                      <circle cx="25.2" cy="-4.6" r="8.6" fill="url(#iris-${uid})"/>
                      <circle cx="25.5" cy="-5.6" r="4.8" fill="#210d05"/>
                      <circle cx="23.0" cy="-8.6" r="2.8" fill="#ffffff"/>
                    </g>
                  </g>
                  <path d="M 34.8 5.4 C 37.4 -2.4, 34.2 -14.0, 23.0 -14.4 C 12.2 -14.8, 9.2 -4.2, 11.8 4.0 C 12.2 5.0, 13.4 4.6, 13.2 3.4 C 11.6 -3.0, 14.2 -11.4, 23.0 -11.4 C 31.8 -11.4, 34.6 -2.6, 33.2 5.0 C 33.0 6.0, 34.4 6.2, 34.8 5.4 Z" fill="#220e07"/>
                  <!-- Cozy puffed munching cheeks -->
                  <ellipse cx="-26" cy="14" rx="7.2" ry="4.5" fill="#ff9fb0" opacity="0.52"/>
                  <ellipse cx="28" cy="14.5" rx="7.2" ry="4.5" fill="#ff9fb0" opacity="0.52"/>
                </g>
                <g class="pi-eye-blink" opacity="0">
                  <path d="M -31.5 -1 Q -21.2 7, -10.8 -1" fill="none" stroke="#220e07" stroke-width="3.4" stroke-linecap="round"/>
                  <path d="M 12.8 -0.2 Q 23.2 7.8, 33.5 -0.2" fill="none" stroke="#220e07" stroke-width="3.4" stroke-linecap="round"/>
                </g>
                <g class="pi-eye-coding" opacity="0">
                  <!-- Eager focused munch-eyes gazing happily down at the golden cheese + glowing rosy cheeks! -->
                  <g class="pi-cheeks-coding">
                    <ellipse cx="-38.5" cy="14.0" rx="11.5" ry="7.2" fill="#ff7f8e" opacity="0.62"/>
                    <ellipse cx="40.5"  cy="14.5" rx="11.5" ry="7.2" fill="#ff7f8e" opacity="0.62"/>
                  </g>
                  <g transform="translate(-21.2, -1.2)">
                    <ellipse cx="0" cy="0" rx="12.2" ry="11.4" fill="#ffffff"/>
                    <circle cx="1.6" cy="2.6" r="9.0" fill="url(#iris-${uid})"/>
                    <circle cx="1.8" cy="2.4" r="5.0" fill="#220e07"/>
                    <circle cx="-1.6" cy="-1.2" r="3.1" fill="#ffffff"/>
                    <circle cx="4.2" cy="5.0" r="1.4" fill="#ffe694"/>
                    <path d="M -12.6 -2.2 C -11.5 -12.8, 11.5 -12.8, 12.6 -2.2 C 8.5 -8.0, -8.5 -8.0, -12.6 -2.2 Z" fill="#220e07"/>
                  </g>
                  <g transform="translate(23.2, -0.4)">
                    <ellipse cx="0" cy="0" rx="12.2" ry="11.4" fill="#ffffff"/>
                    <circle cx="-1.6" cy="2.6" r="9.0" fill="url(#iris-${uid})"/>
                    <circle cx="-1.8" cy="2.4" r="5.0" fill="#220e07"/>
                    <circle cx="-4.8" cy="-1.2" r="3.1" fill="#ffffff"/>
                    <circle cx="1.2" cy="5.0" r="1.4" fill="#ffe694"/>
                    <path d="M -12.6 -2.2 C -11.5 -12.8, 11.5 -12.8, 12.6 -2.2 C 8.5 -8.0, -8.5 -8.0, -12.6 -2.2 Z" fill="#220e07"/>
                  </g>
                </g>
                <g class="pi-eye-happy" opacity="0">
                  <path d="M -31.5 1 Q -21.2 -10, -10.8 1" fill="none" stroke="#220e07" stroke-width="3.8" stroke-linecap="round"/>
                  <path d="M 12.8 1.8 Q 23.2 -9.2, 33.5 1.8" fill="none" stroke="#220e07" stroke-width="3.8" stroke-linecap="round"/>
                </g>
                <g class="pi-eye-oops" opacity="0">
                  <!-- Adorable teary-eyed mouse crisis ("my cheese cracked!!"): natural dark mouse eyes + worried brows + BOLD vibrant cyan brimming tear pools & cascading teardrops (readable even at 44px/28px!) -->
                  <path d="M -34 -16 Q -23 -22, -12 -13" fill="none" stroke="#3c2640" stroke-width="3.6" stroke-linecap="round"/>
                  <path d="M 36 -15 Q 25 -21, 14 -12" fill="none" stroke="#3c2640" stroke-width="3.6" stroke-linecap="round"/>
                  <ellipse cx="-21.2" cy="-1.2" rx="11.6" ry="12.0" fill="#220e07"/>
                  <ellipse cx="-21.2" cy="1.8" rx="8.8" ry="7.6" fill="url(#iris-${uid})" opacity="0.88"/>
                  <circle cx="-21.2" cy="-2.2" r="5.0" fill="#210d05"/>
                  <circle cx="-24.8" cy="-5.8" r="3.6" fill="#ffffff"/>
                  <!-- Bold lineless glossy azure-cyan tear pool + shimmering white wave inside left eye -->
                  <path d="M -33.6 1.8 C -32.2 12.8, -10.2 12.8, -9.2 1.8 C -15.0 6.8, -27.4 6.8, -33.6 1.8 Z" fill="#24ccff" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round" paint-order="stroke"/>
                  <ellipse cx="-21.2" cy="6.4" rx="6.2" ry="2.3" fill="#ffffff" opacity="0.95"/>
                  <!-- Glossy tear ribbon + plump lineless crystal teardrop rolling down left cheek -->
                  <path d="M -31.8 5.0 C -36.0 10.0, -37.2 16.5, -35.8 23.0" fill="none" stroke="#36d4ff" stroke-width="4.4" stroke-linecap="round" opacity="0.82"/>
                  <g class="pi-tear-l" transform="translate(-37, 17)">
                    <path d="M 0 -9.5 C 5.8 -1.2, 7.6 5.0, 0 8.8 C -7.6 5.0, -5.8 -1.2, 0 -9.5 Z" fill="#24ccff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/>
                    <path d="M 0 -5.2 C 3.4 0.0, 4.4 3.8, 0 6.2 C -4.4 3.8, -3.4 0.0, 0 -5.2 Z" fill="#8ae8ff" opacity="0.58"/>
                    <ellipse cx="-2.0" cy="1.8" rx="1.7" ry="3.1" transform="rotate(-14 -2.0 1.8)" fill="#ffffff" opacity="0.96"/>
                  </g>
                  <ellipse cx="23.2" cy="-0.4" rx="11.6" ry="12.0" fill="#220e07"/>
                  <ellipse cx="23.2" cy="2.6" rx="8.8" ry="7.6" fill="url(#iris-${uid})" opacity="0.88"/>
                  <circle cx="23.2" cy="-1.4" r="5.0" fill="#210d05"/>
                  <circle cx="19.6" cy="-5.0" r="3.6" fill="#ffffff"/>
                  <!-- Bold lineless glossy azure-cyan tear pool + shimmering white wave inside right eye -->
                  <path d="M 11.2 2.6 C 12.2 13.6, 34.2 13.6, 35.6 2.6 C 29.4 7.6, 17.0 7.6, 11.2 2.6 Z" fill="#24ccff" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round" paint-order="stroke"/>
                  <ellipse cx="23.2" cy="7.2" rx="6.2" ry="2.3" fill="#ffffff" opacity="0.95"/>
                  <!-- Glossy tear ribbon + plump lineless crystal teardrop rolling down right cheek -->
                  <path d="M 33.8 5.8 C 38.0 10.8, 39.2 17.3, 37.8 23.8" fill="none" stroke="#36d4ff" stroke-width="4.4" stroke-linecap="round" opacity="0.82"/>
                  <g class="pi-tear-r" transform="translate(39, 18)">
                    <path d="M 0 -9.5 C 5.8 -1.2, 7.6 5.0, 0 8.8 C -7.6 5.0, -5.8 -1.2, 0 -9.5 Z" fill="#24ccff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"/>
                    <path d="M 0 -5.2 C 3.4 0.0, 4.4 3.8, 0 6.2 C -4.4 3.8, -3.4 0.0, 0 -5.2 Z" fill="#8ae8ff" opacity="0.58"/>
                    <ellipse cx="-2.0" cy="1.8" rx="1.7" ry="3.1" transform="rotate(-14 -2.0 1.8)" fill="#ffffff" opacity="0.96"/>
                  </g>
                </g>

                <!-- Synced 1:1 pure snow-white butterfly :3 muzzle (exact 19.6px width, straddling lavender & cream boundary +3px below nose!) -->
                <g class="pipo-muzzle">
                  <path d="M -9.2 14.8 C -8.2 19.8, -1.6 20.2, 1.0 16.8 C 3.6 20.2, 10.2 19.8, 11.2 14.8 C 7.6 12.8, -5.6 12.8, -9.2 14.8 Z"
                        fill="#e2cac2" opacity="0.54"/>
                  <path d="M 1.0 12.0
                           C -1.5 11.2, -5.8 12.4, -8.4 14.6
                           C -9.8 15.8, -9.0 18.4, -6.6 19.2
                           C -3.4 20.2, -0.5 18.6, 1.0 16.2
                           C 2.5 18.6, 5.4 20.2, 8.6 19.2
                           C 11.0 18.4, 11.8 15.8, 10.4 14.6
                           C 7.8 12.4, 3.5 11.2, 1.0 12.0 Z"
                        fill="#ffffff"/>
                </g>
                <!-- Synced 2-tone baby-pink button nose nestled right at lower eye level (exact 10.2px width!) -->
                <path d="M -4.0 9.6 C -2.2 7.2, 4.2 7.2, 6.0 9.6 C 6.7 12.2, 4.0 14.6, 1.0 14.6 C -2.0 14.6, -4.7 12.2, -4.0 9.6 Z" fill="#f37f8f"/>
                <path d="M -3.8 9.6 C -2.1 7.4, 4.1 7.4, 5.8 9.6 C 5.4 11.4, 3.4 12.4, 1.0 12.4 C -1.4 12.4, -3.4 11.4, -3.8 9.6 Z" fill="#fcb3b4"/>
                <ellipse cx="0.6" cy="9.0" rx="2.6" ry="1.05" fill="#ffd8dc" opacity="0.68"/>
              </g>
            </g>

            <!-- TILTED GOLDEN SWISS CHEESE WEDGE + SCULPTED 3-FINGERED CREAM PAWS GRIPPING CHEESE (1:1 REF!) -->
            <g class="pipo-cheese" transform="translate(2, 26)">
              <!-- Cheese wedge pointing up-right with exact 2 circular holes & golden bottom crust -->
              <path d="M -21 16 L 20 16 L 19 8 L 12 -14 C 10.8 -18.5, 6.5 -19.2, 3.0 -16.2 L -21 0 Z" fill="url(#cheese-${uid})"/>
              <path d="M -21 13.2 L 20 13.2 L 20 16.4 L -21 16.4 Z" fill="#f2a630"/>
              <circle cx="-5.6" cy="4.0"  r="4.6" fill="#eea22d"/>
              <circle cx="7.4"  cy="-5.2" r="3.1" fill="#eea22d"/>
              <g class="pipo-cheese-crack" opacity="0">
                <path d="M 3.2 -15.0 L -1.5 -5.8 L 4.2 -0.5 L -2.8 7.5 L 1.6 15.6" fill="none" stroke="#fff7d6" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M 3.2 -15.0 L -1.5 -5.8 L 4.2 -0.5 L -2.8 7.5 L 1.6 15.6" fill="none" stroke="#7d4310" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
              </g>

              <!-- Left sculpted 3-fingered cream paw wrapping around left edge of cheese -->
              <g class="pipo-hand-l">
                <path d="M -31 10
                         C -31 2, -25 -2, -18 -1.5
                         C -13 -1.2, -9.5 1.8, -10.5 5.2
                         C -9.2 7.2, -9.2 10.2, -11.0 12.0
                         C -10.0 14.8, -11.8 18.2, -16.8 19.2
                         C -24.5 20.6, -31 16.5, -31 10 Z"
                      fill="#fef5ee" stroke="#9b89a0" stroke-width="1.6" stroke-linejoin="round"/>
                <!-- 2 crisp curved finger-separation creases sculpting 3 distinct plump fingers! -->
                <path d="M -18.5 5.4 Q -14.2 5.8, -10.8 6.4" fill="none" stroke="#96849b" stroke-width="2.0" stroke-linecap="round"/>
                <path d="M -18.5 11.8 Q -14.4 12.2, -11.2 12.8" fill="none" stroke="#96849b" stroke-width="2.0" stroke-linecap="round"/>
              </g>

              <!-- Right sculpted 3-fingered cream paw wrapping around right edge of cheese -->
              <g class="pipo-hand-r">
                <path d="M 30 10.5
                         C 30 2.5, 24 -1.5, 17 -1.0
                         C 12 -0.6, 8.5 2.4, 9.5 5.8
                         C 8.2 7.8, 8.2 10.8, 10.0 12.6
                         C 9.0 15.4, 10.8 18.8, 15.8 19.6
                         C 23.5 21.0, 30 17.0, 30 10.5 Z"
                      fill="#fef5ee" stroke="#9b89a0" stroke-width="1.6" stroke-linejoin="round"/>
                <!-- 2 crisp curved finger-separation creases sculpting 3 distinct plump fingers! -->
                <path d="M 17.5 6.0 Q 13.2 6.4, 9.8 7.0" fill="none" stroke="#96849b" stroke-width="2.0" stroke-linecap="round"/>
                <path d="M 17.5 12.4 Q 13.4 12.8, 10.2 13.4" fill="none" stroke="#96849b" stroke-width="2.0" stroke-linecap="round"/>
              </g>
            </g>

            <!-- DONE SPARK -->
            <g class="pipo-spark" opacity="0" transform="translate(58, -70)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff9d6" stroke="#f3b23e" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, headRot: 0, earL: 0, earR: 0, cheeseY: 0, cheeseRot: 0, handLY: 0, handRY: 0, tailRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.pipo-root'),
        head: host.querySelector('.pipo-head'),
        earL: host.querySelector('.pipo-ear-l'),
        earR: host.querySelector('.pipo-ear-r'),
        cheese: host.querySelector('.pipo-cheese'),
        cheeseCrack: host.querySelector('.pipo-cheese-crack'),
        handL: host.querySelector('.pipo-hand-l'),
        handR: host.querySelector('.pipo-hand-r'),
        muzzle: host.querySelector('.pipo-muzzle'),
        tail: host.querySelector('.pipo-tail'),
        face: host.querySelector('.pipo-face'),
        eyeNorm: host.querySelector('.pi-eye-normal'),
        eyeThink: host.querySelector('.pi-eye-think'),
        eyeCoding: host.querySelector('.pi-eye-coding'),
        cheeksCoding: host.querySelector('.pi-cheeks-coding'),
        thinkIrisL: host.querySelector('.pi-think-irisl'),
        thinkIrisR: host.querySelector('.pi-think-irisr'),
        eyeBlink: host.querySelector('.pi-eye-blink'),
        eyeHappy: host.querySelector('.pi-eye-happy'),
        eyeOops: host.querySelector('.pi-eye-oops'),
        tearL: host.querySelector('.pi-tear-l'),
        tearR: host.querySelector('.pi-tear-r'),
        spark: host.querySelector('.pipo-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.2;
      let tTy = Math.sin(t * 2.6) * 2.0;
      let tRot = inst.mouseX * 1.8;
      let tHeadRot = inst.mouseX * 3.2 + Math.sin(t * 1.9) * 1.5;
      let tSx = 1 + Math.sin(t * 2.6 - 0.5) * 0.015 + pw * 0.10;
      let tSy = 1 - Math.sin(t * 2.6 - 0.5) * 0.015 - pw * 0.10;
      let tEarL = Math.sin(t * 2.8) * 3.0;
      let tEarR = -Math.sin(t * 2.8) * 3.0;
      let tCheeseY = Math.sin(t * 2.6) * 1.4;
      let tCheeseRot = 0;
      let tHandLY = 0, tHandRY = 0;
      let tTail = Math.sin(t * 3.5) * 5;
      let faceX = inst.mouseX * 3.6;
      let faceY = inst.mouseY * 2.0;

      if (st === 'thinking') {
        // Playful cheese-munching cadence (nibble-nibble-pause) while gazing skyward for ideas; ears rock-solid (+-2 deg)!
        const cycle = (t * 1.1) % 1;
        const nibble = cycle < 0.55 ? Math.abs(Math.sin(cycle * Math.PI * 3.6)) : 0;
        tHeadRot = Math.sin(t * 1.3) * 1.4;
        tSx = 1 + nibble * 0.032;
        tSy = 1 - nibble * 0.026;
        tCheeseY = -7.0 - nibble * 3.4;
        tEarL = -1.6 - nibble * 1.8;
        tEarR = 1.6 + nibble * 1.8;
        faceX = Math.sin(t * 1.4) * 1.4; faceY = -0.8 + nibble * 1.2;
      } else if (st === 'coding') {
        // Creative High-Speed Cheese-Chomping Frenzy: lifts golden cheese high to mouth, rocks it left-right with nimble alternating paws, chubby puffing cheeks & bouncy ears!
        const chomp = Math.abs(Math.sin(t * 16.0));
        const rock = Math.sin(t * 5.8);
        tTy = 1.2 - chomp * 2.8;
        tSx = 1.03 + chomp * 0.055;
        tSy = 0.97 - chomp * 0.045;
        tHeadRot = rock * 5.2;
        tCheeseY = -12.5 - chomp * 4.0;
        tCheeseRot = -rock * 11.5;
        tHandLY = Math.sin(t * 16.0) * 3.6;
        tHandRY = -Math.sin(t * 16.0) * 3.6;
        tEarL = -2.2 - chomp * 3.4 + rock * 2.2;
        tEarR = 2.2 + chomp * 3.4 + rock * 2.2;
        tTail = Math.sin(t * 18.0) * 15;
        faceX = rock * 2.2; faceY = 1.6 + chomp * 1.8;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.8));
        tTy = -hop * 5.5;
        tCheeseY = -6 - hop * 3.5;
        tTail = Math.sin(t * 14) * 12;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 24) * 2.2;
        tTy = 2.0;
        tEarL = -10 + Math.sin(t * 18) * 3.0;
        tEarR = 10 - Math.sin(t * 18) * 3.0;
        tCheeseY = -3.5;
        tCheeseRot = Math.sin(t * 22) * 8.5;
        tHandLY = Math.sin(t * 26) * 2.2;
        tHandRY = -Math.sin(t * 26) * 2.2;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 18 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.headRot += (tHeadRot - s.headRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.earL += (tEarL - s.earL) * k; s.earR += (tEarR - s.earR) * k;
      s.cheeseY += (tCheeseY - s.cheeseY) * k;
      s.cheeseRot += (tCheeseRot - s.cheeseRot) * k;
      s.handLY += (tHandLY - s.handLY) * k;
      s.handRY += (tHandRY - s.handRY) * k;
      s.tailRot += (tTail - s.tailRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.3) > 4.16;
      const chompWave = st === 'coding' ? Math.abs(Math.sin(t * 16.0)) : 0;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(100 + s.tx).toFixed(2)}, ${(145 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${(s.sx * 1.10).toFixed(3)}, ${(s.sy * 1.10).toFixed(3)})`);
        r.head.setAttribute('transform', `translate(0, -24) rotate(${s.headRot.toFixed(2)})`);
        r.earL.setAttribute('transform', `translate(-36, -18) rotate(${s.earL.toFixed(2)})`);
        r.earR.setAttribute('transform', `translate(36, -18) rotate(${s.earR.toFixed(2)})`);
        r.cheese.setAttribute('transform', `translate(2, ${(26 + s.cheeseY).toFixed(2)}) rotate(${s.cheeseRot.toFixed(2)})`);
        if (r.cheeseCrack) r.cheeseCrack.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (r.handL) r.handL.setAttribute('transform', `translate(0, ${s.handLY.toFixed(2)})`);
        if (r.handR) r.handR.setAttribute('transform', `translate(0, ${s.handRY.toFixed(2)})`);
        if (r.muzzle) {
          const msy = 1 + chompWave * 0.24;
          const msx = 1 + chompWave * 0.10;
          r.muzzle.setAttribute('transform', `translate(1, 15.5) scale(${msx.toFixed(3)}, ${msy.toFixed(3)}) translate(-1, -15.5)`);
        }
        if (r.cheeksCoding) {
          const cs = 1 + chompWave * 0.22;
          r.cheeksCoding.setAttribute('transform', `translate(1, 14) scale(${cs.toFixed(3)}, ${(0.95 + chompWave * 0.16).toFixed(3)}) translate(-1, -14)`);
        }
        r.tail.setAttribute('transform', `translate(-42, 62) rotate(${s.tailRot.toFixed(2)})`);
        r.face.setAttribute('transform', `translate(${s.fxX.toFixed(2)}, ${s.fxY.toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'thinking' && st !== 'coding' && !blink) ? '1' : '0');
        r.eyeThink.setAttribute('opacity', (st === 'thinking' && !blink) ? '1' : '0');
        if (r.eyeCoding) r.eyeCoding.setAttribute('opacity', (st === 'coding' && !blink) ? '1' : '0');
        const gx = st === 'thinking' ? Math.sin(t * 1.6) * 2.2 : 0;
        r.thinkIrisL.setAttribute('transform', `translate(${gx.toFixed(2)}, 0)`);
        r.thinkIrisR.setAttribute('transform', `translate(${gx.toFixed(2)}, 0)`);
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'oops') {
          const td1 = (t * 1.45) % 1;
          const td2 = (t * 1.45 + 0.5) % 1;
          const sc1 = 0.85 + Math.sin(td1 * Math.PI) * 0.25;
          const sc2 = 0.85 + Math.sin(td2 * Math.PI) * 0.25;
          if (r.tearL) r.tearL.setAttribute('transform', `translate(${(-35.5 - td1 * 2.5).toFixed(1)}, ${(12 + td1 * 14).toFixed(1)}) scale(${sc1.toFixed(2)})`);
          if (r.tearR) r.tearR.setAttribute('transform', `translate(${(37.5 + td2 * 2.5).toFixed(1)}, ${(13 + td2 * 14).toFixed(1)}) scale(${sc2.toFixed(2)})`);
        }
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.72 + 0.62 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.72 + 0.62 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 12).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 12).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -20.5 L6.4 -6.4 L20.5 0 L6.4 6.4 L0 20.5 L-6.4 6.4 L-20.5 0 L-6.4 -6.4 Z" fill="#2ee3ff" stroke="#ffffff" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -16.0 L5.0 -5.0 L16.0 0 L5.0 5.0 L0 16.0 L-5.0 5.0 L-16.0 0 L-5.0 -5.0 Z" fill="#ffe838" stroke="#5a2638" stroke-width="3.0" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(154, 34) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(46, 36) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'chai',
    no: '#24',
    clientAvatarIndex: 24,
    name: 'Chai · 暖心茶杯',
    sub: '珊瑚红柔粉渐变 · 金边奶白瓷茶杯与茶碟 · 小花马卡龙 · 天蓝茶雾',
    refUri: '',
    copy: {
      idle:     '袅袅升起天蓝茶雾，温润陪伴待命中',
      thinking: '轻轻晃动杯中热茶，细品灵感香气…',
      coding:   '茶雾欢快盘旋，舒心稳步推进任务！',
      done:     '轻脆一碰杯！端上一杯满分开工好茶',
      oops:     '哎呀差点洒茶！赶紧扶稳小茶碟',
    },
    bubble: {
      idle:     '先喝口热茶歇歇，剩下的交给我～',
      thinking: '慢慢泡透，好主意自然会浮上来',
      coding:   '温度刚刚好，正顺顺当当往前推',
      done:     '圆满端茶奉上，请慢用这份成果 ✨',
      oops:     '晃了一下别紧张，一滴都没洒出来！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg-${uid}" x1="0.45" y1="0.00" x2="0.55" y2="1.00">
            <stop offset="0%" stop-color="#fcbaab"/>
            <stop offset="52%" stop-color="#fc776c"/>
            <stop offset="100%" stop-color="#f44943"/>
          </linearGradient>
          <linearGradient id="cup-${uid}" x1="0.18" y1="0.08" x2="0.86" y2="0.96">
            <stop offset="0%" stop-color="#fffdfb"/>
            <stop offset="68%" stop-color="#faf0ea"/>
            <stop offset="100%" stop-color="#eedcd5"/>
          </linearGradient>
          <linearGradient id="saucer-${uid}" x1="0.15" y1="0.10" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#fffbf8"/>
            <stop offset="62%" stop-color="#f8ece6"/>
            <stop offset="100%" stop-color="#edd9d1"/>
          </linearGradient>
          <linearGradient id="tea-${uid}" x1="0.25" y1="0.05" x2="0.75" y2="0.95">
            <stop offset="0%" stop-color="#f6e3dc"/>
            <stop offset="55%" stop-color="#f9ebe6"/>
            <stop offset="100%" stop-color="#f2ded6"/>
          </linearGradient>
          <linearGradient id="gold-${uid}" x1="0.05" y1="0.2" x2="0.95" y2="0.8">
            <stop offset="0%" stop-color="#d78d34"/>
            <stop offset="32%" stop-color="#f4be58"/>
            <stop offset="54%" stop-color="#ffe188"/>
            <stop offset="78%" stop-color="#ebb04a"/>
            <stop offset="100%" stop-color="#cf862f"/>
          </linearGradient>
          <linearGradient id="spoon-${uid}" x1="0.10" y1="0.05" x2="0.90" y2="0.95">
            <stop offset="0%" stop-color="#d8dfe9"/>
            <stop offset="48%" stop-color="#adb7c7"/>
            <stop offset="100%" stop-color="#7c8799"/>
          </linearGradient>
          <linearGradient id="spoonbowl-${uid}" x1="0.15" y1="0.10" x2="0.85" y2="0.95">
            <stop offset="0%" stop-color="#7e899b"/>
            <stop offset="46%" stop-color="#b4bece"/>
            <stop offset="100%" stop-color="#dde4ee"/>
          </linearGradient>
          <linearGradient id="scone-top-${uid}" x1="0.2" y1="0.05" x2="0.8" y2="0.95">
            <stop offset="0%" stop-color="#fad082"/>
            <stop offset="60%" stop-color="#f0ad4c"/>
            <stop offset="100%" stop-color="#da882d"/>
          </linearGradient>
          <linearGradient id="steam-b-${uid}" x1="0.3" y1="1" x2="0.7" y2="0">
            <stop offset="0%" stop-color="#a2e0ff" stop-opacity="0.88"/>
            <stop offset="52%" stop-color="#a9e2ff"/>
            <stop offset="100%" stop-color="#c6eeff"/>
          </linearGradient>
          <linearGradient id="steam-w-${uid}" x1="0.3" y1="1" x2="0.7" y2="0">
            <stop offset="0%" stop-color="#dff4ff" stop-opacity="0.75"/>
            <stop offset="45%" stop-color="#f6fbff"/>
            <stop offset="100%" stop-color="#ffffff"/>
          </linearGradient>
          <clipPath id="clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#clip-${uid})">
          <rect width="200" height="200" fill="url(#bg-${uid})"/>

          <!-- 1:1 REF ELLIPTICAL SAUCER RESTORED — PURE TRANSLATION SO ORIGINAL SAUCER CURVE HUGS BOTTOM CIRCLE RIM -->
          <g class="chai-root" transform="translate(103, 122)">
            <!-- LAYER 1: ORIGINAL 1:1 ELLIPTICAL PORCELAIN SAUCER + 2 SUGAR CUBES + GOLDEN SCONE + SILVER SPOON -->
            <g class="chai-saucer">
              <!-- Soft crimson-coral drop shadow beneath saucer -->
              <ellipse cx="-3" cy="54.5" rx="79" ry="35.5" fill="#cf332f" opacity="0.38"/>
              <!-- Electric cyan left outer rim along saucer -->
              <path d="M -3 15.5 A 78 32.5 0 0 0 -3 80.5 L -3 74 A 71 27 0 0 1 -3 21.5 Z"
                    fill="#52ceff" transform="translate(-2.8, 0.3)"/>
              <!-- Coral-red subtle right outer rim along saucer -->
              <path d="M -3 15.5 A 78 32.5 0 0 1 -3 80.5 L -3 74 A 71 27 0 0 0 -3 21.5 Z"
                    fill="#fa554e" transform="translate(2.0, 0.3)"/>

              <!-- Thick 3D porcelain saucer lower rim + gleaming golden outer lip + porcelain plate -->
              <ellipse cx="-3" cy="51.2" rx="78" ry="32.5" fill="#ecd7cf"/>
              <ellipse cx="-3" cy="47.8" rx="78" ry="32.2" fill="url(#gold-${uid})"/>
              <ellipse cx="-3" cy="47.2" rx="75.2" ry="30.0" fill="url(#saucer-${uid})"/>
              <!-- Recessed inner saucer bowl & soft teacup cast shadow -->
              <ellipse cx="-3" cy="48.0" rx="62.5" ry="23.5" fill="#f1ddd5"/>
              <ellipse cx="-3" cy="49.5" rx="57.5" ry="20.5" fill="#f5e4dd"/>
              <ellipse cx="-4" cy="52" rx="35" ry="11.5" fill="#ddc3ba" opacity="0.72"/>

              <!-- Left 3D isometric white sugar cube -->
              <g transform="translate(-55, 42)">
                <ellipse cx="0" cy="11.5" rx="12.5" ry="4.5" fill="#d9beb5" opacity="0.62"/>
                <!-- Top diamond face (brightest snow white) -->
                <polygon points="0,-10 11.5,-5 0,0.5 -11.5,-5" fill="#ffffff"/>
                <!-- Front-left face (warm porcelain white) -->
                <polygon points="-11.5,-5 0,0.5 0,12.5 -11.5,7" fill="#f7ede8"/>
                <!-- Front-right shaded face (soft warm stone) -->
                <polygon points="0,0.5 11.5,-5 11.5,7 0,12.5" fill="#e2d4ce"/>
              </g>

              <!-- Plump golden-apricot scalloped scone / biscuit on right -->
              <g transform="translate(49, 47)">
                <ellipse cx="0" cy="12" rx="20.5" ry="7.2" fill="#d5b3a6" opacity="0.68"/>
                <!-- Lower golden cake base & rim -->
                <path d="M -18.5 3 C -19 11, -11 16, 0 16 C 11 16, 19 11, 18.5 3 Z" fill="#d9842c"/>
                <path d="M -18.5 1.5 C -19 9, -11 14, 0 14 C 11 14, 19 9, 18.5 1.5 Z" fill="#f9c871"/>
                <!-- Soft middle cream/cake band -->
                <path d="M -18.5 -1 C -15 3.5, -8 4.5, 0 4.5 C 8 4.5, 15 3.5, 18.5 -1 L 18.5 3.5 C 14 7.5, 7 8.5, 0 8.5 C -7 8.5, -14 7.5, -18.5 3.5 Z" fill="#f5be63"/>
                <!-- Scalloped domed golden top crust (zero dark stroke!) -->
                <path d="M -19 -2.5
                         C -19 -11.5, -10.5 -16, 0 -16
                         C 10.5 -16, 19 -11.5, 19 -2.5
                         C 19 0.5, 15.5 2.5, 12.2 1.8
                         C 9.5 4.2, 4.5 4.6, 0 3.2
                         C -4.5 4.6, -9.5 4.2, -12.2 1.8
                         C -15.5 2.5, -19 0.5, -19 -2.5 Z"
                      fill="#dc882f"/>
                <path d="M -18.2 -3.8
                         C -18.2 -11.8, -10 -15.8, 0 -15.8
                         C 10 -15.8, 18.2 -11.8, 18.2 -3.8
                         C 18.2 -1.2, 14.8 0.6, 11.8 0.0
                         C 9.0 2.4, 4.2 2.8, 0 1.5
                         C -4.2 2.8, -9.0 2.4, -11.8 0.0
                         C -14.8 0.6, -18.2 -1.2, -18.2 -3.8 Z"
                      fill="url(#scone-top-${uid})"/>
                <!-- 3 iconic pale-butter pastry highlights on top -->
                <ellipse cx="-4.5" cy="-10.8" rx="4.6" ry="2.2" transform="rotate(-8 -4.5 -10.8)" fill="#ffebba" opacity="0.88"/>
                <ellipse cx="4.8" cy="-9.2" rx="3.2" ry="1.6" transform="rotate(10 4.8 -9.2)" fill="#ffebba" opacity="0.82"/>
                <ellipse cx="-9.5" cy="-6.8" rx="2.4" ry="1.2" fill="#ffebba" opacity="0.72"/>
              </g>

              <!-- Right 3D isometric white sugar cube tucked beside scone & spoon -->
              <g transform="translate(24, 58)">
                <ellipse cx="0" cy="9.2" rx="10.5" ry="3.8" fill="#d7bcb3" opacity="0.62"/>
                <polygon points="0,-8.5 10,-4 0,0.8 -10,-4" fill="#ffffff"/>
                <polygon points="-10,-4 0,0.8 0,10.5 -10,5.8" fill="#f7ede8"/>
                <polygon points="0,0.8 10,-4 10,5.8 0,10.5" fill="#e1d3cd"/>
              </g>

              <!-- Glossy sculpted silver teaspoon resting in front of saucer -->
              <g class="chai-spoon">
                <!-- Soft shadow under spoon -->
                <path d="M -53 56 C -42 68, -22 68, -14 63 C -2 63, 20 68, 36 72 C 42 73, 44 68, 38 66 C 22 63, 0 58, -16 58 C -26 51, -46 50, -53 56 Z"
                      fill="#c9aeb0" opacity="0.45"/>
                <!-- Lower metallic thickness of handle & bowl -->
                <path d="M -55 54 C -57 62, -44 69.5, -28 67.5 C -20 66.5, -16 63.5, -11 63.2 C 4 63.8, 22 69.5, 34 71.8 C 40 72.8, 43 69.5, 41.5 66.5 C 40 63.8, 36 63.0, 28 62.0 C 12 60.0, -4 58.2, -16 58.2 C -21 53.0, -34 48.0, -46 49.0 C -52 49.5, -54.5 51.5, -55 54 Z"
                      fill="#747f92"/>
                <!-- Main polished silver spoon silhouette -->
                <path d="M -54.5 52.8 C -56.2 60.5, -43.5 67.8, -28 65.8 C -20 64.8, -16 62.0, -11 61.8 C 4 62.2, 22 67.8, 34 69.8 C 39.5 70.6, 42.2 67.8, 41 65.2 C 39.6 62.8, 35.5 62.0, 28 61.0 C 12 59.0, -4 57.5, -16 57.5 C -21 52.2, -34 47.4, -46 48.2 C -51.8 48.6, -54 50.6, -54.5 52.8 Z"
                      fill="url(#spoon-${uid})"/>
                <!-- Concave inner spoon bowl -->
                <ellipse cx="-37.5" cy="57.0" rx="15.5" ry="7.2" transform="rotate(14 -37.5 57.0)" fill="url(#spoonbowl-${uid})"/>
                <!-- Crisp glossy white specular highlights on spoon bowl & handle top edge -->
                <ellipse cx="-34.5" cy="54.2" rx="7.2" ry="2.6" transform="rotate(16 -34.5 54.2)" fill="#ffffff" opacity="0.88"/>
                <path d="M -18 58.6 C -4 58.6, 16 61.6, 36 65.2" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" opacity="0.78"/>
              </g>
            </g>

            <!-- LAYER 2: GOLDEN-RIMMED PORCELAIN CUP + PEDESTAL FOOT + SCULPTED RIGHT HANDLE + 3 PASTEL FLOWERS + KAWAII FACE -->
            <!-- Pivot at pedestal foot base (-4, 48) -> cup_local = (ref_x - 96, ref_y - 148) -->
            <g class="chai-cup" transform="translate(-4, 48)">
              <!-- SCULPTED PLUMP RIGHT EAR-HANDLE (ref x=138..181, y=73..134 -> cup_local x=42..85, y=-75..-14) -->
              <g class="chai-handle">
                <!-- Coral-red right outer rim along handle -->
                <path d="M 48 -67 C 66 -78, 86 -70, 86 -49 C 86 -28, 66 -18, 44 -15 C 39 -14, 38 -25, 44 -27 C 59 -30, 72 -36, 72 -49 C 72 -60, 61 -63, 48 -53 Z"
                      fill="#fa554e" transform="translate(2.8, 0.2)"/>
                <!-- Main porcelain handle body -->
                <path d="M 48 -67 C 66 -78, 86 -70, 86 -49 C 86 -28, 66 -18, 44 -15 C 39 -14, 38 -25, 44 -27 C 59 -30, 72 -36, 72 -49 C 72 -60, 61 -63, 48 -53 Z"
                      fill="url(#cup-${uid})"/>
                <!-- Soft inner handle shading -->
                <path d="M 52 -56 C 63 -62, 74 -58, 74 -48 C 74 -36, 61 -30, 46 -27 C 58 -26, 76 -33, 76 -48 C 76 -61, 64 -66, 52 -56 Z"
                      fill="#e5d0c8" opacity="0.75"/>
                <!-- Crisp glossy white shoulder highlight on top of handle -->
                <path d="M 62 -69 C 70 -71, 77 -67, 79 -60" fill="none" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" opacity="0.88"/>
              </g>

              <!-- FLARED PORCELAIN PEDESTAL FOOT + CURVED UNDER-BOWL SHADOW + BOTTOM GOLD RING (EXACT 1:1 MACRO REF!) -->
              <g class="chai-foot">
                <!-- Soft contact shadow grounding the gold foot ring onto the saucer -->
                <ellipse cx="0.5" cy="7.0" rx="28.5" ry="6.2" fill="#d9bcb2" opacity="0.55"/>
                <!-- Outer gold rim hugging the left, bottom, and right of the flared pedestal foot -->
                <path d="M -25.5 -6.5
                         C -28.8 -2.0, -30.0 2.0, -27.0 5.5
                         C -20.5 11.2, 21.5 11.2, 28.0 5.5
                         C 31.0 2.0, 29.8 -2.0, 26.5 -6.5 Z"
                      fill="url(#gold-${uid})"/>
                <!-- Main porcelain pedestal foot body sitting cleanly inside the gold ring -->
                <path d="M -23.5 -7.5
                         C -26.0 -2.5, -26.8 0.8, -24.5 3.6
                         C -18.5 8.6, 19.5 8.6, 25.5 3.6
                         C 27.8 0.8, 27.0 -2.5, 24.5 -7.5 Z"
                      fill="#faf0ea"/>
                <!-- Clear curved warm-taupe under-bowl cast shadow sweeping across upper half of pedestal foot (1:1 macro ref!) -->
                <path d="M -24.2 -7.2
                         C -16.0 -1.0, 17.0 -1.0, 25.2 -7.2
                         C 26.0 -5.2, 26.2 -3.4, 25.5 -2.2
                         C 17.2 3.8, -16.2 3.8, -24.5 -2.2
                         C -25.2 -3.4, -25.0 -5.2, -24.2 -7.2 Z"
                      fill="#e0c7be" opacity="0.92"/>
              </g>

              <!-- CUP BODY CYAN LEFT RIM & CORAL TOP-RIGHT RIM -->
              <path d="M -60 -82 C -58 -52, -48 -14, -22 -4 L -10 -4 C -36 -14, -46 -52, -48 -82 Z"
                    fill="#52ceff" transform="translate(-2.8, -0.4)"/>
              <path d="M -60 -82 C -60 -94, -33 -100, 0 -100 C 33 -100, 60 -94, 60 -82 Z"
                    fill="#52ceff" transform="translate(-2.4, -1.6)"/>
              <path d="M 0 -100 C 34 -100, 60 -93, 60 -81 L 52 -81 C 52 -90, 28 -96, 0 -96 Z"
                    fill="#fa554e" transform="translate(2.4, -1.6)"/>

              <!-- GRACEFUL TULIP-CURVED PORCELAIN CUP BOWL (100% LINELESS, ref x=36..155, y=64..145) -->
              <path d="M -60 -81
                       C -58 -48, -46 -12, -22 -5
                       C -8 -1, 8 -1, 22 -5
                       C 46 -12, 58 -48, 60 -81 Z"
                    fill="url(#cup-${uid})"/>

              <!-- WIDE PORCELAIN OPENING + MILKY-BLUSH TEA + CRISP FRONT GOLD LIP (ref y=50..85 -> cup_local -98..-63) -->
              <ellipse cx="0" cy="-81" rx="60" ry="17.5" fill="#fffaf7"/>
              <ellipse cx="0" cy="-80.5" rx="54.5" ry="14.2" fill="url(#tea-${uid})"/>
              <!-- Swirling milky tea vortex (visible while stirring in coding mode!) -->
              <g class="chai-tea-swirl" opacity="0">
                <g transform="translate(0, -80.5) scale(1, 0.27)">
                  <g class="chai-swirl-spin">
                    <path d="M 0 0 C 12 -6, 24 4, 20 18 C 14 34, -18 36, -32 18 C -42 2, -32 -28, -4 -36 C 24 -42, 46 -22, 44 6"
                          fill="none" stroke="#fff7f0" stroke-width="5.2" stroke-linecap="round" opacity="0.88"/>
                    <path d="M 0 0 C -10 8, -22 -2, -16 -16 C -10 -28, 16 -30, 28 -14"
                          fill="none" stroke="#a2e0ff" stroke-width="3.2" stroke-linecap="round" opacity="0.65"/>
                  </g>
                </g>
              </g>
              <!-- Crisp glossy white liquid reflection oval on upper-left milk-tea surface (1:1 ref!) -->
              <ellipse cx="-24" cy="-88.5" rx="8.8" ry="3.8" transform="rotate(-8 -24 -88.5)" fill="#ffffff" opacity="0.92"/>
              <!-- MAGIC SELF-STIRRING SILVER TEASPOON (hops from saucer into cup during coding & orbits in 3D!) -->
              <g class="chai-stir-spoon" opacity="0" transform="translate(0, -80)">
                <!-- Soft splash ring where spoon enters tea -->
                <ellipse cx="0" cy="1" rx="11" ry="3.4" fill="none" stroke="#fffaf5" stroke-width="2.4" opacity="0.85"/>
                <!-- Polished upright silver handle dipping into the milky tea -->
                <path d="M -3.5 2 L -4.8 -42 C -5.4 -51, 5.4 -51, 4.8 -42 L 3.5 2 Z" fill="#747f92" transform="translate(1.2, 0.5)"/>
                <path d="M -3.4 2 L -4.6 -42 C -5.2 -50.5, 5.2 -50.5, 4.6 -42 L 3.4 2 Z" fill="url(#spoon-${uid})"/>
                <path d="M -1.5 -2 L -2.0 -42" fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round" opacity="0.9"/>
                <ellipse cx="0" cy="-43.5" rx="3.0" ry="4.5" fill="#ffffff" opacity="0.45"/>
              </g>
              <!-- Iconic front-lip golden rim stripe (brightest across front curve, tapering around left & right corners!) -->
              <path d="M -60 -82.5
                       C -60 -69.5, -33 -62.5, 0 -62.5
                       C 33 -62.5, 60 -69.5, 60 -82.5
                       C 60 -73.0, 33 -66.5, 0 -66.5
                       C -33 -66.5, -60 -73.0, -60 -82.5 Z"
                    fill="url(#gold-${uid})"/>

              <!-- 3 DAINTY 5-PETAL PASTEL FLOWERS AT EXACT 1:1 REF POSITIONS -->
              <!-- Top-left sky-blue 5-petal flower (ref 54, 96 -> cup_local -42, -52) -->
              <g transform="translate(-42, -52) rotate(-10)">
                <ellipse cx="0" cy="-5.2" rx="3.0" ry="4.2" fill="#77bef0"/>
                <ellipse cx="4.9" cy="-1.6" rx="3.0" ry="4.2" transform="rotate(72 4.9 -1.6)" fill="#77bef0"/>
                <ellipse cx="3.1" cy="4.2" rx="3.0" ry="4.2" transform="rotate(144 3.1 4.2)" fill="#77bef0"/>
                <ellipse cx="-3.1" cy="4.2" rx="3.0" ry="4.2" transform="rotate(216 -3.1 4.2)" fill="#77bef0"/>
                <ellipse cx="-4.9" cy="-1.6" rx="3.0" ry="4.2" transform="rotate(288 -4.9 -1.6)" fill="#77bef0"/>
                <circle cx="0" cy="0" r="2.2" fill="#fffaf6"/>
              </g>
              <!-- Top-right coral-pink 5-petal flower (ref 135, 95 -> cup_local 39, -53) -->
              <g transform="translate(39, -53) rotate(12)">
                <ellipse cx="0" cy="-5.4" rx="3.1" ry="4.4" fill="#f7857a"/>
                <ellipse cx="5.1" cy="-1.7" rx="3.1" ry="4.4" transform="rotate(72 5.1 -1.7)" fill="#f7857a"/>
                <ellipse cx="3.2" cy="4.4" rx="3.1" ry="4.4" transform="rotate(144 3.2 4.4)" fill="#f7857a"/>
                <ellipse cx="-3.2" cy="4.4" rx="3.1" ry="4.4" transform="rotate(216 -3.2 4.4)" fill="#f7857a"/>
                <ellipse cx="-5.1" cy="-1.7" rx="3.1" ry="4.4" transform="rotate(288 -5.1 -1.7)" fill="#f7857a"/>
                <circle cx="0" cy="0" r="2.3" fill="#fffaf6"/>
              </g>
              <!-- Bottom-right sky-blue 5-petal flower (ref 124, 129 -> cup_local 28, -19) -->
              <g transform="translate(28, -19) rotate(22) scale(0.86)">
                <ellipse cx="0" cy="-5.2" rx="3.0" ry="4.2" fill="#77bef0"/>
                <ellipse cx="4.9" cy="-1.6" rx="3.0" ry="4.2" transform="rotate(72 4.9 -1.6)" fill="#77bef0"/>
                <ellipse cx="3.1" cy="4.2" rx="3.0" ry="4.2" transform="rotate(144 3.1 4.2)" fill="#77bef0"/>
                <ellipse cx="-3.1" cy="4.2" rx="3.0" ry="4.2" transform="rotate(216 -3.1 4.2)" fill="#77bef0"/>
                <ellipse cx="-4.9" cy="-1.6" rx="3.0" ry="4.2" transform="rotate(288 -4.9 -1.6)" fill="#77bef0"/>
                <circle cx="0" cy="0" r="2.2" fill="#fffaf6"/>
              </g>

              <!-- KAWAII FACE AT EXACT 1:1 REF POSITION (ref center 95, 110 -> cup_local -1, -38) -->
              <g class="chai-face" transform="translate(-1, -38)">
                <!-- Crisp coral-pink pill blushes tucked below outer eyes -->
                <ellipse cx="-26.5" cy="7.8" rx="5.2" ry="2.9" fill="#f47b74"/>
                <ellipse cx="26.5"  cy="7.8" rx="5.2" ry="2.9" fill="#f47b74"/>

                <g class="ch-eye-normal">
                  <circle cx="-18" cy="0" r="5.9" fill="#3a1e15"/>
                  <circle cx="-19.8" cy="-2.2" r="2.0" fill="#ffffff"/>
                  <circle cx="18" cy="0" r="5.9" fill="#3a1e15"/>
                  <circle cx="16.2" cy="-2.2" r="2.0" fill="#ffffff"/>
                </g>
                <g class="ch-eye-blink" opacity="0">
                  <path d="M -23.5 0.5 Q -18 5.5, -12.5 0.5" fill="none" stroke="#3a1e15" stroke-width="2.8" stroke-linecap="round"/>
                  <path d="M 12.5 0.5 Q 18 5.5, 23.5 0.5" fill="none" stroke="#3a1e15" stroke-width="2.8" stroke-linecap="round"/>
                </g>
                <g class="ch-eye-coding" opacity="0">
                  <!-- Sparkly energetic brewing eyes with upbeat rosy energy! -->
                  <circle cx="-18" cy="-0.6" r="6.2" fill="#3a1e15"/>
                  <circle cx="-20.0" cy="-2.8" r="2.3" fill="#ffffff"/>
                  <circle cx="-15.4" cy="1.6" r="1.15" fill="#ffe694"/>
                  <circle cx="18" cy="-0.6" r="6.2" fill="#3a1e15"/>
                  <circle cx="16.0" cy="-2.8" r="2.3" fill="#ffffff"/>
                  <circle cx="20.6" cy="1.6" r="1.15" fill="#ffe694"/>
                </g>
                <g class="ch-eye-happy" opacity="0">
                  <path d="M -23.5 2.5 Q -18 -5.0, -12.5 2.5" fill="none" stroke="#3a1e15" stroke-width="3.2" stroke-linecap="round"/>
                  <path d="M 12.5 2.5 Q 18 -5.0, 23.5 2.5" fill="none" stroke="#3a1e15" stroke-width="3.2" stroke-linecap="round"/>
                </g>
                <g class="ch-eye-oops" opacity="0">
                  <circle cx="-18" cy="0" r="6.8" fill="#ffffff" stroke="#3a1e15" stroke-width="2.4"/>
                  <circle cx="-18" cy="0" r="2.6" fill="#3a1e15"/>
                  <circle cx="18" cy="0" r="6.8" fill="#ffffff" stroke="#3a1e15" stroke-width="2.4"/>
                  <circle cx="18" cy="0" r="2.6" fill="#3a1e15"/>
                </g>

                <!-- Dainty curved warm dark-brown little U-smile -->
                <path d="M -4.8 6.5 Q 0 11.4, 4.8 6.5" fill="none" stroke="#3a1e15" stroke-width="2.6" stroke-linecap="round"/>
              </g>
            </g>

            <!-- LAYER 3: SCULPTED CALLIGRAPHIC TWO-TONE SKY-BLUE & WHITE S-CURVED STEAM WISP (EXACT 1:1 REF S-CURVE!) -->
            <!-- Pivot at (-5, -26) = ref (95, 74) -->
            <g class="chai-steam" transform="translate(-5, -26)">
              <!-- Full tapered S-ribbon (sky-blue left side looping gracefully left at upper belly -> curling right at top tip!) -->
              <path d="M -5 2
                       C -16 -10, -6 -20, 2 -27
                       C 8 -32, -16 -34, -17 -46
                       C -18 -58, -4 -66, 12 -66
                       C 20 -66, 22 -70, 14 -73
                       C 24 -74, 28 -66, 19 -59
                       C 10 -52, 7 -47, 18 -37
                       C 28 -27, 22 -14, 7 -6
                       C -1 -1, -3 3, -5 2 Z"
                    fill="url(#steam-b-${uid})"/>
              <!-- Crisp snow-white right half parallel ribbon inside the S-wisp (exact 1:1 ref look!) -->
              <path d="M -3 0
                       C -8 -9, 3 -18, 9 -24
                       C 16 -31, -3 -35, -5 -45
                       C -7 -54, 4 -62, 15 -64
                       C 21 -65, 22 -69, 16 -72
                       C 24 -73, 27 -65.5, 18 -59
                       C 9 -52, 7 -47, 18 -37
                       C 28 -27, 21 -14, 7 -6
                       C 0 -2, -1 1, -3 0 Z"
                    fill="url(#steam-w-${uid})"/>
            </g>

            <!-- DONE SPARK -->
            <g class="chai-spark" opacity="0" transform="translate(58, -68)">
              <path d="M 0 -10 L 2.5 -2.5 L 10 0 L 2.5 2.5 L 0 10 L -2.5 2.5 L -10 0 L -2.5 -2.5 Z" fill="#fff9d6" stroke="#f4493c" stroke-width="1.2"/>
            </g>
          </g>
        </g>
        <g class="fx-layer"></g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, cupRot: 0, steamY: 0, steamX: 0, steamSx: 1, steamSy: 1, steamRot: 0, fxX: 0, fxY: 0 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.chai-root'),
        saucerSpoon: host.querySelector('.chai-spoon'),
        cup: host.querySelector('.chai-cup'),
        teaSwirl: host.querySelector('.chai-tea-swirl'),
        swirlSpin: host.querySelector('.chai-swirl-spin'),
        stirSpoon: host.querySelector('.chai-stir-spoon'),
        steam: host.querySelector('.chai-steam'),
        face: host.querySelector('.chai-face'),
        eyeNorm: host.querySelector('.ch-eye-normal'),
        eyeCoding: host.querySelector('.ch-eye-coding'),
        eyeBlink: host.querySelector('.ch-eye-blink'),
        eyeHappy: host.querySelector('.ch-eye-happy'),
        eyeOops: host.querySelector('.ch-eye-oops'),
        spark: host.querySelector('.chai-spark'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pw = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;

      let tTx = inst.mouseX * 3.0;
      let tTy = Math.sin(t * 2.3) * 1.8;
      let tRot = inst.mouseX * 1.6 + Math.sin(t * 1.7) * 1.1;
      let tCupRot = inst.mouseX * 1.8 + Math.sin(t * 2.0) * 1.2;
      let tSx = 1 + Math.sin(t * 2.3 - 0.5) * 0.013 + pw * 0.09;
      let tSy = 1 - Math.sin(t * 2.3 - 0.5) * 0.013 - pw * 0.09;
      let tSteamY = Math.sin(t * 2.6) * 3.8;
      let tSteamX = Math.sin(t * 2.0) * 3.2;
      let tSteamSx = 1, tSteamSy = 1, tSteamRot = 0;
      let faceX = inst.mouseX * 3.4;
      let faceY = inst.mouseY * 1.8;

      if (st === 'thinking') {
        tCupRot = Math.sin(t * 1.3) * 1.0;
        tSteamX = Math.sin(t * 2.0) * 5.5;
        tSteamY = -4.5 - ((t * 8) % 10) * 0.48;
        faceX = -3.2 + Math.sin(t * 1.5) * 1.6; faceY = -2.0;
      } else if (st === 'coding') {
        // Creative Self-Stirring Hot Brew: silver teaspoon hops into cup & orbits in 3D, creamy vortex swirls, blue-white steam billows energetically & cup rocks to the stir beat!
        const stir = t * 5.4;
        tTy = -Math.abs(Math.sin(stir)) * 3.2;
        tRot = Math.sin(stir) * 1.8;
        tCupRot = Math.sin(stir) * 5.6;
        tSx = 1.02 + Math.sin(stir * 2) * 0.025;
        tSy = 0.98 - Math.sin(stir * 2) * 0.025;
        tSteamX = Math.cos(stir) * 6.5;
        tSteamY = -6.0 + Math.sin(stir * 1.5) * 5.5;
        tSteamSx = 1.04 + Math.sin(stir) * 0.10;
        tSteamSy = 1.14 + Math.cos(stir * 1.5) * 0.14;
        tSteamRot = Math.sin(stir) * 7.5;
        faceX = Math.cos(stir) * 3.0;
        faceY = -1.2 + Math.sin(stir * 2) * 1.2;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.4));
        tTy = -hop * 5.5;
        tCupRot = Math.sin(t * 5.4) * 3.8;
        tSteamY = -3 - hop * 2.8;
      } else if (st === 'oops') {
        tTx = Math.sin(t * 24) * 2.6;
        tCupRot = 7 + Math.sin(t * 18) * 4.0;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 14 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.rot += (tRot - s.rot) * k; s.cupRot += (tCupRot - s.cupRot) * k;
      s.sx += (tSx - s.sx) * k; s.sy += (tSy - s.sy) * k;
      s.steamY += (tSteamY - s.steamY) * k; s.steamX += (tSteamX - s.steamX) * k;
      s.steamSx += (tSteamSx - s.steamSx) * k; s.steamSy += (tSteamSy - s.steamSy) * k;
      s.steamRot += (tSteamRot - s.steamRot) * k;
      s.fxX += (faceX - s.fxX) * k; s.fxY += (faceY - s.fxY) * k;

      const blink = (t % 4.4) > 4.26;
      const stirAng = t * 5.4;
      const spX = Math.cos(stirAng) * 28.0;
      const spY = -80.0 + Math.sin(stirAng) * 5.2;
      const spRot = Math.cos(stirAng) * 18.0;
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(103 + s.tx).toFixed(2)}, ${(122 + s.ty).toFixed(2)}) rotate(${s.rot.toFixed(2)}) scale(${s.sx.toFixed(3)}, ${s.sy.toFixed(3)})`);
        if (r.saucerSpoon) r.saucerSpoon.setAttribute('opacity', st === 'coding' ? '0' : '1');
        r.cup.setAttribute('transform', `translate(-4, 48) rotate(${s.cupRot.toFixed(2)})`);
        if (r.teaSwirl) r.teaSwirl.setAttribute('opacity', st === 'coding' ? '1' : '0');
        if (r.swirlSpin && st === 'coding') r.swirlSpin.setAttribute('transform', `rotate(${((t * 210) % 360).toFixed(1)})`);
        if (r.stirSpoon) {
          r.stirSpoon.setAttribute('opacity', st === 'coding' ? '1' : '0');
          if (st === 'coding') {
            r.stirSpoon.setAttribute('transform', `translate(${spX.toFixed(2)}, ${spY.toFixed(2)}) rotate(${spRot.toFixed(2)})`);
          }
        }
        r.steam.setAttribute('transform', `translate(${(-5 + s.steamX).toFixed(2)}, ${(-26 + s.steamY).toFixed(2)}) rotate(${s.steamRot.toFixed(2)}) scale(${s.steamSx.toFixed(3)}, ${s.steamSy.toFixed(3)})`);
        r.face.setAttribute('transform', `translate(${(-1 + s.fxX).toFixed(2)}, ${(-38 + s.fxY).toFixed(2)})`);
        r.eyeNorm.setAttribute('opacity', (st !== 'done' && st !== 'oops' && st !== 'coding' && !blink) ? '1' : '0');
        r.eyeNorm.setAttribute('transform', st === 'thinking' ? 'scale(1, 0.72)' : '');
        if (r.eyeCoding) r.eyeCoding.setAttribute('opacity', (st === 'coding' && !blink) ? '1' : '0');
        r.eyeBlink.setAttribute('opacity', (st !== 'done' && st !== 'oops' && blink) ? '1' : '0');
        r.eyeHappy.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyeOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.spark.setAttribute('opacity', '0');
        if (st === 'done') {
          const sc1 = 0.72 + 0.62 * Math.abs(Math.sin(t * 5.2));
          const sc2 = 0.72 + 0.62 * Math.abs(Math.cos(t * 5.2));
          const r1 = (Math.sin(t * 5.2) * 12).toFixed(1);
          const r2 = (-Math.cos(t * 5.2) * 12).toFixed(1);
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -20.5 L6.4 -6.4 L20.5 0 L6.4 6.4 L0 20.5 L-6.4 6.4 L-20.5 0 L-6.4 -6.4 Z" fill="#ffe838" stroke="#ffffff" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke"/></g>
            <g><path d="M0 -16.0 L5.0 -5.0 L16.0 0 L5.0 5.0 L0 16.0 L-5.0 5.0 L-16.0 0 L-5.0 -5.0 Z" fill="#3ee0ff" stroke="#ffffff" stroke-width="3.4" stroke-linejoin="round" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(156, 38) rotate(${r1}) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(42, 42) rotate(${r2}) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
  {
    id: 'spinny',
    no: '#25',
    clientAvatarIndex: 25,
    name: 'Spinny',
    sub: '天蓝渐变底 · 炭黑黑胶唱片机 · 暖杏萌脸盘心 · 银白唱臂',
    refUri: '',
    copy: {
      idle:     '黑胶盘轻轻左右来回微晃，暖杏盘心露着呆萌表情待命',
      thinking: '黑胶盘带着盘心表情一起丝滑旋转思考中…',
      coding:   '唱针稳稳落槽，唱片顺滑提速踩着节拍全速推进！',
      done:     '欢快律动收尾，完美一曲播毕 ✨',
      oops:     '哎呀唱针跳了一下格，晕乎乎马上重新对准音轨！',
    },
    bubble: {
      idle:     '嘿～我是黑胶唱片机 Spinny，想听哪段节奏随时点歌！',
      thinking: '嗞嗞…搓一下盘找最对味的节拍，马上来…',
      coding:   '节拍锁定，正在丝滑加速输出中！',
      done:     '一曲圆满落幕，节奏超丝滑 ✨',
      oops:     '哎呀跳针啦！等我把唱臂扶稳马上接着播！',
    },
    createSVG(uid) {
      return `
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <!-- Exact 1:1 ref sky-blue vertical backdrop (#97bff3 -> #7da9f8 -> #6494fd) -->
          <linearGradient id="spn-bg-${uid}" x1="0.45" y1="0" x2="0.55" y2="1">
            <stop offset="0%" stop-color="#97bff3"/>
            <stop offset="50%" stop-color="#7da9f8"/>
            <stop offset="100%" stop-color="#6494fd"/>
          </linearGradient>
          <!-- Seamless dual cyan (left/bottom-left) <-> coral-red (top-right/right/bottom-right) silhouette rim glow -->
          <linearGradient id="spn-rim-${uid}" x1="0.14" y1="0.64" x2="0.72" y2="0.34">
            <stop offset="0%" stop-color="#3cd6ff"/>
            <stop offset="44%" stop-color="#45d2ff"/>
            <stop offset="55%" stop-color="#ff6266"/>
            <stop offset="100%" stop-color="#ff5a5f"/>
          </linearGradient>
          <!-- Lighter cool matte slate-graphite turntable deck (clearly separated from jet-black vinyl!) -->
          <linearGradient id="spn-deck-${uid}" x1="0.12" y1="0.06" x2="0.88" y2="0.94">
            <stop offset="0%" stop-color="#53596b"/>
            <stop offset="52%" stop-color="#414656"/>
            <stop offset="100%" stop-color="#333846"/>
          </linearGradient>
          <!-- Deep jet piano-black vinyl record gradient (high contrast against lighter slate-graphite deck!) -->
          <linearGradient id="spn-vinyl-${uid}" x1="0.16" y1="0.10" x2="0.86" y2="0.90">
            <stop offset="0%" stop-color="#1c1e26"/>
            <stop offset="48%" stop-color="#0d0e13"/>
            <stop offset="100%" stop-color="#171920"/>
          </linearGradient>
          <!-- Brushed cool-silver metallic gradient for tonearm & knobs -->
          <linearGradient id="spn-arm-${uid}" x1="0.1" y1="0.05" x2="0.9" y2="0.95">
            <stop offset="0%" stop-color="#ffffff"/>
            <stop offset="48%" stop-color="#dde2eb"/>
            <stop offset="100%" stop-color="#a5aebc"/>
          </linearGradient>
          <linearGradient id="spn-knob-side-${uid}" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#a8b0be"/>
            <stop offset="55%" stop-color="#7c8494"/>
            <stop offset="100%" stop-color="#535a68"/>
          </linearGradient>
          <linearGradient id="spn-label-${uid}" x1="0.2" y1="0.1" x2="0.85" y2="0.9">
            <stop offset="0%" stop-color="#ffead4"/>
            <stop offset="68%" stop-color="#fee3c8"/>
            <stop offset="100%" stop-color="#f7d1ae"/>
          </linearGradient>
          <clipPath id="spn-clip-${uid}"><circle cx="100" cy="100" r="100"/></clipPath>
        </defs>
        <g clip-path="url(#spn-clip-${uid})">
          <rect width="200" height="200" fill="url(#spn-bg-${uid})"/>

          <g class="spn-root" transform="translate(109, 133) scale(1.16)">
            <!-- 1:1 CALIBRATED TURNTABLE DECK AT EXACT +23.8deg TILT (bbox x=[13,186], y=[13,186]) -->
            <g class="spn-deck" transform="rotate(23.8)">
              <!-- 1. SEAMLESS OUTER DUAL-COLOR RIM GLOW (wraps deck + 3D skirt + rubber feet + overhanging vinyl disc!) -->
              <g fill="url(#spn-rim-${uid})">
                <rect x="-73.2" y="-72.6" width="149.0" height="142.0" rx="19.2"/>
                <circle cx="-21.2" cy="-8.6" r="64.0"/>
                <ellipse cx="-47.5" cy="65.8" rx="11.8" ry="6.6"/>
                <ellipse cx="53.5" cy="65.0" rx="10.8" ry="6.2"/>
              </g>

              <!-- 2. TWO CHUNKY ROUNDED RUBBER FEET (EXACT MEASURED LEFT (-47.5,65.8) & RIGHT (53.5,65.0)!) -->
              <g stroke="#0e1015" stroke-width="2.1">
                <ellipse cx="-47.5" cy="65.6" rx="9.6" ry="4.6" fill="#2a2d37"/>
                <path d="M -56.4 65.0 A 9.6 4.6 0 0 0 -38.6 65.0 A 9.6 3.5 0 0 1 -56.4 65.0 Z" fill="#171920" stroke="none"/>
                <ellipse cx="53.5" cy="64.8" rx="8.8" ry="4.4" fill="#2a2d37"/>
                <path d="M 45.2 64.2 A 8.8 4.4 0 0 0 61.8 64.2 A 8.8 3.3 0 0 1 45.2 64.2 Z" fill="#171920" stroke="none"/>
              </g>

              <!-- 3. 3D CHUNKY TURNTABLE CHASSIS (DARK 10.5px BOTTOM SKIRT + SATIN TOP FACE + BEVEL!) -->
              <rect x="-70.0" y="-69.5" width="142.5" height="136.0" rx="16.5" fill="#171920" stroke="#0d0f14" stroke-width="2.4"/>
              <rect x="-69.0" y="-68.5" width="140.5" height="127.0" rx="15.8" fill="#242731"/>
              <rect x="-70.0" y="-69.5" width="142.5" height="125.5" rx="16.0" fill="url(#spn-deck-${uid})" stroke="#101218" stroke-width="2.4"/>
              <!-- Crisp inner deck bevel & upper-left sheen edge -->
              <rect x="-65.8" y="-65.2" width="134.0" height="116.8" rx="13.0" fill="none" stroke="#6d748a" stroke-width="1.5" opacity="0.62"/>
              <path d="M -52 -66.8 L 54 -66.8" stroke="#8088a0" stroke-width="1.5" stroke-linecap="round" opacity="0.62"/>
              <path d="M -52 54.4 L 54 54.4" stroke="#62697e" stroke-width="1.5" stroke-linecap="round" opacity="0.68"/>

              <!-- 4. FOUR RECESSED CORNER SCREWS (EXACT 1:1 POSITIONS!) -->
              <g>
                <circle cx="-56.5" cy="-56.5" r="2.7" fill="#171920" stroke="#484e5e" stroke-width="1.1"/>
                <circle cx="58.5" cy="-56.5" r="2.7" fill="#171920" stroke="#484e5e" stroke-width="1.1"/>
                <circle cx="-56.5" cy="43.5" r="2.7" fill="#171920" stroke="#484e5e" stroke-width="1.1"/>
                <circle cx="58.5" cy="43.5" r="2.7" fill="#171920" stroke="#484e5e" stroke-width="1.1"/>
              </g>

              <!-- 5. TWO 3D CYLINDRICAL SILVER KNOBS (BOTTOM-RIGHT: small upper (53.0, 3.2) & big lower (46.0, 26.4)) -->
              <g>
                <circle cx="53.0" cy="5.4" r="7.8" fill="#12141a" opacity="0.88"/>
                <path d="M 47.4 3.2 L 47.4 6.2 A 5.6 5.6 0 0 0 58.6 6.2 L 58.6 3.2 Z" fill="url(#spn-knob-side-${uid})" stroke="#12141a" stroke-width="1.9" stroke-linejoin="round"/>
                <circle cx="53.0" cy="3.2" r="5.6" fill="url(#spn-arm-${uid})" stroke="#12141a" stroke-width="1.9"/>
                <path d="M 49.4 0.8 A 4.2 4.2 0 0 1 55.2 -0.2" fill="none" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" opacity="0.9"/>
              </g>
              <g>
                <circle cx="46.0" cy="29.4" r="11.0" fill="#12141a" opacity="0.88"/>
                <path d="M 37.8 26.4 L 37.8 30.8 A 8.2 8.2 0 0 0 54.2 30.8 L 54.2 26.4 Z" fill="url(#spn-knob-side-${uid})" stroke="#12141a" stroke-width="2.1" stroke-linejoin="round"/>
                <circle cx="46.0" cy="26.4" r="8.2" fill="url(#spn-arm-${uid})" stroke="#12141a" stroke-width="2.1"/>
                <path d="M 40.6 22.8 A 6.4 6.4 0 0 1 49.5 21.0" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" opacity="0.9"/>
              </g>

              <!-- 6. HUGE OVERHANGING VINYL PLATTER & DISC (EXACT CENTER (-21.2, -8.6), R=61.2 — HIGH-CONTRAST JET BLACK + METALLIC RIM!) -->
              <g transform="translate(-21.2, -8.6)">
                <!-- Subtle drop shadow grounding platter above lighter slate-graphite deck -->
                <circle cx="1.2" cy="2.2" r="61.6" fill="#090a0e" opacity="0.52"/>
                <circle cx="0" cy="0" r="61.2" fill="#0d0e13" stroke="#08090d" stroke-width="2.2"/>
                <!-- Crisp metallic pewter-silver platter rim separating disc from chassis even at 28px! -->
                <circle cx="0" cy="0" r="59.0" fill="none" stroke="#838da6" stroke-width="2.2" opacity="0.90"/>
                <circle cx="0" cy="0" r="57.2" fill="url(#spn-vinyl-${uid})" stroke="#090a0e" stroke-width="1.4"/>
                <!-- High-contrast rotating vinyl gray groove arcs & glossy silver-gray reflection bars (super clear spin!) -->
                <g class="spn-disc">
                  <!-- Crisp medium-light gray broken groove rings so spin motion reads instantly -->
                  <circle cx="0" cy="0" r="52.2" fill="none" stroke="#6a748c" stroke-width="1.7" stroke-dasharray="30 24 14 34" stroke-linecap="round" opacity="0.82"/>
                  <circle cx="0" cy="0" r="44.0" fill="none" stroke="#636d85" stroke-width="1.55" stroke-dasharray="22 28 12 30" stroke-linecap="round" opacity="0.76"/>
                  <circle cx="0" cy="0" r="35.2" fill="none" stroke="#5e6880" stroke-width="1.45" stroke-dasharray="18 26 10 24" stroke-linecap="round" opacity="0.72"/>
                  <!-- Bright high-contrast glossy silver-gray curved reflection bars (asymmetric pair for unmistakable 360deg spin!) -->
                  <path d="M -46.8 -10.8 A 48.0 48.0 0 0 1 -10.8 -46.8" fill="none" stroke="#c8d2e8" stroke-width="5.2" stroke-linecap="round" opacity="0.88"/>
                  <path d="M -38.2 -12.8 A 40.2 40.2 0 0 1 -12.8 -38.2" fill="none" stroke="#acb7d0" stroke-width="3.0" stroke-linecap="round" opacity="0.74"/>
                  <circle cx="-4.2" cy="-47.8" r="2.2" fill="#e2e9f8" opacity="0.88"/>
                  <path d="M 14.2 45.6 A 47.8 47.8 0 0 0 45.6 14.2" fill="none" stroke="#b4bfd8" stroke-width="4.4" stroke-linecap="round" opacity="0.74"/>
                  <path d="M 15.6 37.0 A 40.2 40.2 0 0 0 37.0 15.6" fill="none" stroke="#98a4be" stroke-width="2.6" stroke-linecap="round" opacity="0.62"/>
                </g>

                <!-- 7. WARM CREAM-APRICOT CENTER LABEL & KAWAII FACE (EXACT R=26.2, COUNTER-ROTATED -23.8deg UPRIGHT!) -->
                <g class="spn-label" transform="rotate(-23.8)">
                  <circle cx="0" cy="0" r="26.2" fill="url(#spn-label-${uid})" stroke="#13151b" stroke-width="2.1"/>

                  <!-- Exact measured coral-salmon oval blush cheeks -->
                  <ellipse cx="-17.4" cy="3.7" rx="3.7" ry="2.5" fill="#f57f73" opacity="0.90"/>
                  <ellipse cx="17.0" cy="3.5" rx="3.7" ry="2.6" fill="#f57f73" opacity="0.90"/>

                  <!-- EXACT 1:1 KAWAII VERTICAL OVAL EYES WITH CRISP WHITE UPPER-LEFT CATCHLIGHTS! -->
                  <g class="spn-eyes-open">
                    <ellipse cx="-11.7" cy="-3.7" rx="2.35" ry="4.5" fill="#1b1818"/>
                    <ellipse cx="-12.2" cy="-5.6" rx="0.85" ry="1.35" fill="#ffffff"/>
                    <ellipse cx="11.7" cy="-3.7" rx="2.35" ry="4.5" fill="#1b1818"/>
                    <ellipse cx="11.2" cy="-5.6" rx="0.85" ry="1.35" fill="#ffffff"/>
                  </g>
                  <g class="spn-eyes-blink" opacity="0">
                    <path d="M -14.5 -3.5 L -8.8 -3.5 M 8.8 -3.5 L 14.5 -3.5" stroke="#1b1818" stroke-width="2.6" stroke-linecap="round"/>
                  </g>
                  <g class="spn-eyes-done" opacity="0">
                    <path d="M -14.8 -1.8 Q -11.7 -7.8, -8.6 -1.8" fill="none" stroke="#1b1818" stroke-width="2.8" stroke-linecap="round"/>
                    <path d="M 8.6 -1.8 Q 11.7 -7.8, 14.8 -1.8" fill="none" stroke="#1b1818" stroke-width="2.8" stroke-linecap="round"/>
                  </g>
                  <g class="spn-eyes-oops" opacity="0">
                    <path d="M -14.2 -7.2 L -9.0 -3.7 L -14.2 -0.2" fill="none" stroke="#1b1818" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
                    <path d="M 14.2 -7.2 L 9.0 -3.7 L 14.2 -0.2" fill="none" stroke="#1b1818" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
                  </g>

                  <!-- Exact 1:1 idle short horizontal dash mouth (w=7.4 at y=+3.9) + state variants -->
                  <path class="spn-m-norm" d="M -3.7 3.9 L 3.7 3.9" fill="none" stroke="#1b1818" stroke-width="2.2" stroke-linecap="round"/>
                  <path class="spn-m-think" d="M -4.2 4.0 Q -2.1 2.4, 0 4.0 T 4.2 4.0" fill="none" stroke="#1b1818" stroke-width="2.1" stroke-linecap="round" opacity="0"/>
                  <path class="spn-m-done" d="M -4.8 2.6 Q 0 9.4, 4.8 2.6 Z" fill="#f57f73" stroke="#1b1818" stroke-width="1.9" stroke-linejoin="round" opacity="0"/>
                  <circle class="spn-m-oops" cx="0" cy="4.4" r="2.8" fill="#f57f73" stroke="#1b1818" stroke-width="1.9" opacity="0"/>
                </g>
              </g>

              <!-- 8. DEEP CIRCULAR TONEARM PIVOT WELL (CENTER (40.8, -45.5)) -->
              <g>
                <circle cx="40.8" cy="-45.5" r="16.8" fill="#191b22" stroke="#101218" stroke-width="2.0"/>
                <circle cx="40.8" cy="-45.5" r="12.2" fill="#2c303c" stroke="#13151b" stroke-width="1.8"/>
                <circle cx="40.8" cy="-45.5" r="8.2" fill="#14161c"/>
              </g>

              <!-- 9. ARTICULATED SCULPTED 3D SILVER CURVED TONEARM (EXACT 1:1 COUNTERWEIGHT (41.2,-50.5) -> HEADSHELL (15.4, 5.4)!) -->
              <g class="spn-arm">
                <path d="M 38.8 -39.0 C 37.8 -25.0, 32.5 -9.5, 18.0 5.5" fill="none" stroke="#0c0e13" stroke-width="7.2" stroke-linecap="round" opacity="0.48"/>
                <path d="M 38.8 -42.0 C 37.8 -28.0, 32.2 -12.5, 18.2 2.6" fill="none" stroke="#12141a" stroke-width="7.4" stroke-linecap="round"/>
                <path d="M 38.8 -42.0 C 37.8 -28.0, 32.2 -12.5, 18.2 2.6" fill="none" stroke="url(#spn-arm-${uid})" stroke-width="4.4" stroke-linecap="round"/>
                <path d="M 37.6 -40.5 C 36.8 -27.5, 31.4 -13.0, 18.4 1.4" fill="none" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round" opacity="0.9"/>

                <!-- 3D 2-Part Silver Counterweight & Gimbal Assembly (exact measured Rear Cap (42.7,-60.3) + Gimbal (40.8,-49.2)!) -->
                <g transform="translate(41.0, -50.2) rotate(10)">
                  <rect x="-7.4" y="-17.5" width="14.8" height="9.4" rx="4.4" fill="url(#spn-knob-side-${uid})" stroke="#12141a" stroke-width="2.0"/>
                  <rect x="-6.6" y="-17.2" width="13.2" height="5.8" rx="2.9" fill="url(#spn-arm-${uid})"/>
                  <rect x="-6.0" y="-9.0" width="12.0" height="3.2" rx="1.4" fill="#3b4150" stroke="#12141a" stroke-width="1.4"/>
                  <rect x="-8.8" y="-6.6" width="17.6" height="13.2" rx="6.0" fill="url(#spn-knob-side-${uid})" stroke="#12141a" stroke-width="2.1"/>
                  <rect x="-7.8" y="-6.2" width="15.6" height="8.6" rx="4.2" fill="url(#spn-arm-${uid})"/>
                  <path d="M -5.0 -4.2 L 4.6 -4.2" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" opacity="0.92"/>
                </g>

                <!-- 3D Beveled Silver Rectangular Headshell at exact measured (15.4, 5.4) -->
                <g transform="translate(15.4, 5.4) rotate(-46)">
                  <rect x="-10.0" y="-3.2" width="20.0" height="10.6" rx="3.5" fill="url(#spn-knob-side-${uid})" stroke="#12141a" stroke-width="2.1"/>
                  <rect x="-10.0" y="-5.6" width="20.0" height="9.6" rx="3.3" fill="url(#spn-arm-${uid})" stroke="#12141a" stroke-width="2.0"/>
                  <path d="M -6.8 -3.8 L 6.6 -3.8" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" opacity="0.9"/>
                  <circle cx="-4.0" cy="-0.8" r="1.7" fill="#181b22"/>
                </g>
              </g>
            </g>
          </g>
          <g class="fx-layer"></g>
        </g>
      </svg>`;
    },
    initPuppetState() {
      return { tx: 0, ty: 0, deckRot: 23.8, discAngle: 0, labelSpin: 0, armRot: 0, sc: 1 };
    },
    bindRig(host) {
      return {
        root: host.querySelector('.spn-root'),
        deck: host.querySelector('.spn-deck'),
        disc: host.querySelector('.spn-disc'),
        label: host.querySelector('.spn-label'),
        arm: host.querySelector('.spn-arm'),
        eyesOpen: host.querySelector('.spn-eyes-open'),
        eyesBlink: host.querySelector('.spn-eyes-blink'),
        eyesDone: host.querySelector('.spn-eyes-done'),
        eyesOops: host.querySelector('.spn-eyes-oops'),
        mNorm: host.querySelector('.spn-m-norm'),
        mThink: host.querySelector('.spn-m-think'),
        mDone: host.querySelector('.spn-m-done'),
        mOops: host.querySelector('.spn-m-oops'),
        fx: host.querySelector('.fx-layer'),
      };
    },
    updatePuppet(inst, t, dt) {
      const st = inst.state;
      const poke = inst.poke || 0;
      const pokeWave = poke > 0.01 ? Math.sin(poke * Math.PI * 3.5) * poke : 0;
      const s = inst.anim;
      const mx = Math.max(-1, Math.min(1, inst.mouseX));
      const my = Math.max(-1, Math.min(1, inst.mouseY));

      let tTx = mx * 1.4;
      let tTy = Math.sin(t * 2.0) * 1.6 + my * 0.8;
      let tDeckRot = 23.8 + Math.sin(t * 1.5) * 1.2 + mx * 2.0 + pokeWave * 6.5;
      let tArmRot = Math.sin(t * 2.0) * 1.3 - pokeWave * 7.5;
      let tSc = 1 + Math.abs(pokeWave) * 0.035;
      let spinSpeed = 0; // idle rocks gently left-right instead of full 360 spin!

      if (st === 'thinking') {
        // Steady unmistakable turntable spin — vinyl disc AND center face label revolve together!
        spinSpeed = 148;
        tDeckRot = 21.5 + Math.sin(t * 1.8) * 1.8;
        tArmRot = -6.5 + Math.sin(t * 3.4) * 3.0;
      } else if (st === 'coding') {
        const beat = Math.abs(Math.sin(t * 6.4));
        spinSpeed = 165;
        tTy = -beat * 3.0 + 0.8;
        tDeckRot = 23.8 + Math.sin(t * 6.4) * 3.2;
        tSc = 1 + beat * 0.025;
        tArmRot = 2.0 + Math.sin(t * 6.4) * 2.2;
      } else if (st === 'done') {
        const hop = Math.abs(Math.sin(t * 5.2));
        spinSpeed = 125;
        tTy = -hop * 5.0;
        tDeckRot = 23.8 + Math.sin(t * 5.2) * 5.5;
        tSc = 1.015 + hop * 0.03;
        tArmRot = -4.0 + Math.sin(t * 5.2) * 3.6;
      } else if (st === 'oops') {
        const sh = Math.sin(t * 26) * 2.0;
        spinSpeed = Math.sin(t * 18) * 140;
        tTx = sh;
        tDeckRot = 27.5 + sh * 1.4;
        tArmRot = -16.0 + Math.sin(t * 22) * 5.5;
      }

      const k = Math.min(1, dt * (st === 'coding' ? 14 : 11));
      s.tx += (tTx - s.tx) * k; s.ty += (tTy - s.ty) * k;
      s.deckRot += (tDeckRot - s.deckRot) * k;
      s.armRot += (tArmRot - s.armRot) * k;
      s.sc += (tSc - s.sc) * k;
      if (st === 'idle') {
        // Cozy left-right back-and-forth rock (+/-18deg) when idle — never a full 360 spin!
        const targetDisc = Math.sin(t * 1.9) * 18.0;
        const dDiff = ((targetDisc - s.discAngle + 540) % 360) - 180;
        s.discAngle = (s.discAngle + dDiff * Math.min(1, dt * 8) + 360) % 360;
      } else {
        s.discAngle = (s.discAngle + spinSpeed * dt) % 360;
      }
      if (st === 'thinking') {
        // Center face rotates in exact 1:1 lockstep with the full-360 spinning vinyl disc!
        s.labelSpin = (s.labelSpin + spinSpeed * dt) % 360;
      } else {
        // Smoothly unwind face back to upright along shortest arc when leaving thinking
        const diff = ((0 - s.labelSpin + 540) % 360) - 180;
        s.labelSpin = (s.labelSpin + diff * Math.min(1, dt * 10) + 360) % 360;
      }

      const isBlink = (st !== 'done' && st !== 'oops' && (t % 4.2) > 4.06);
      for (const r of inst.rigs) {
        r.root.setAttribute('transform', `translate(${(109 + s.tx).toFixed(2)}, ${(133 + s.ty).toFixed(2)}) scale(${(s.sc * 1.16).toFixed(3)})`);
        r.deck.setAttribute('transform', `rotate(${s.deckRot.toFixed(2)})`);
        r.disc.setAttribute('transform', `rotate(${s.discAngle.toFixed(1)})`);
        const faceTilt = (st === 'idle' ? Math.sin(t * 1.9) * 3.5 : st === 'thinking' ? 0 : st === 'coding' ? Math.sin(t * 6.4) * 3.5 : st === 'oops' ? Math.sin(t * 20) * 9 : 0);
        r.label.setAttribute('transform', `rotate(${(-s.deckRot + faceTilt + s.labelSpin).toFixed(2)})`);
        r.arm.setAttribute('transform', `translate(40.5, -44.0) rotate(${s.armRot.toFixed(2)}) translate(-40.5, 44.0)`);
        r.eyesOpen.setAttribute('opacity', (st !== 'done' && st !== 'oops' && !isBlink) ? '1' : '0');
        r.eyesBlink.setAttribute('opacity', isBlink ? '1' : '0');
        r.eyesDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.eyesOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        r.mNorm.setAttribute('opacity', (st === 'idle' || st === 'coding') ? '1' : '0');
        r.mThink.setAttribute('opacity', st === 'thinking' ? '1' : '0');
        r.mDone.setAttribute('opacity', st === 'done' ? '1' : '0');
        r.mOops.setAttribute('opacity', st === 'oops' ? '1' : '0');
        if (st === 'done') {
          const sc1 = 0.65 + 0.55 * Math.abs(Math.sin(t * 5.0));
          const sc2 = 0.65 + 0.55 * Math.abs(Math.cos(t * 5.0));
          const fx = effectNodes(r.fx, `
            <g><path d="M0 -13 L4.1 -4.1 L13 0 L4.1 4.1 L0 13 L-4.1 4.1 L-13 0 L-4.1 -4.1 Z" fill="#ffe2ab" stroke="#223760" stroke-width="2.2" paint-order="stroke"/></g>
            <g><path d="M0 -11 L3.5 -3.5 L11 0 L3.5 3.5 L0 11 L-3.5 3.5 L-11 0 L-3.5 -3.5 Z" fill="#ffffff" stroke="#223760" stroke-width="2.0" paint-order="stroke"/></g>`);
          fx[0].setAttribute('transform', `translate(34, 42) scale(${sc1.toFixed(2)})`);
          fx[1].setAttribute('transform', `translate(166, 152) scale(${sc2.toFixed(2)})`);
        } else {
          clearEffect(r.fx);
        }
      }
    },
  },
];

// ============================================================
// BUILD PARTNER CARDS (PURE VECTOR 2.5D PUPPETS)
// ============================================================

export { PARTNERS };

export const PARTNER_IDS = PARTNERS.map(p => p.id);
export const PARTNER_MAP = Object.fromEntries(PARTNERS.map(p => [p.id, p]));
export const PARTNER_BY_CLIENT_INDEX = Object.fromEntries(
  PARTNERS.filter(p => p.clientAvatarIndex !== null && p.clientAvatarIndex !== undefined)
    .map(p => [p.clientAvatarIndex, p.id])
);
export const PARTNERS_META = PARTNERS.map(({ id, no, clientAvatarIndex, name, sub, copy, bubble }) => ({
  id, no, clientAvatarIndex: clientAvatarIndex ?? null, name, sub, copy, bubble,
}));

/**
 * Maps real Cindy Agent / Chat lifecycle events into avatar states + settle behavior.
 *
 * Supported events:
 * - 'idle' | 'reset' | 'aborted' | 'stopped' | 'waiting'  -> idle (immediate)
 * - 'user_sent' | 'thinking' | 'reasoning' | 'planning'   -> thinking
 * - 'coding' | 'tool_call' | 'tool_running' | 'streaming' | 'executing' -> coding
 * - 'done' | 'completed' | 'success'                      -> done (auto-settle to idle in 3600ms)
 * - 'oops' | 'error' | 'failed' | 'timeout'               -> oops (auto-settle to idle in 5200ms)
 */
export function mapAgentEventToAvatarState(event) {
  switch (event) {
    case 'user_sent':
    case 'thinking':
    case 'reasoning':
    case 'planning':
      return { state: 'thinking', settleMs: 0 };
    case 'coding':
    case 'tool_call':
    case 'tool_running':
    case 'streaming':
    case 'executing':
      return { state: 'coding', settleMs: 0 };
    case 'done':
    case 'completed':
    case 'success':
      return { state: 'done', settleMs: 3600 };
    case 'oops':
    case 'error':
    case 'failed':
    case 'timeout':
      return { state: 'oops', settleMs: 5200 };
    case 'idle':
    case 'reset':
    case 'aborted':
    case 'stopped':
    case 'waiting':
    default:
      return { state: 'idle', settleMs: 0 };
  }
}

let uidSeq = 1;
let sharedRafId = null;
let sharedDue = Infinity;
let sharedScheduler = null;
let sharedVisibilityBound = false;
let sharedFocusBound = false;
const activeDrivers = new Set();

function isDocHidden() {
  return typeof document !== 'undefined' && Boolean(document.hidden);
}

function isDocFocused() {
  if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return true;
  return document.hasFocus();
}

function toIntervalMs(rate) {
  if (rate === undefined || rate === null) return 0;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return 1000 / rate;
}

function wrapRigElement(el) {
  if (!el) return el;
  const attrCache = Object.create(null);
  return {
    setAttribute(name, value) {
      const next = String(value);
      if (attrCache[name] === next) return;
      attrCache[name] = next;
      el.setAttribute(name, next);
    },
    get children() {
      return el.children;
    },
    get firstChild() {
      return el.firstChild;
    },
    set innerHTML(value) {
      el.innerHTML = value;
    },
    replaceChildren() {
      el.replaceChildren();
    },
  };
}

function wrapRig(rig) {
  const wrapped = {};
  for (const key of Object.keys(rig)) {
    wrapped[key] = wrapRigElement(rig[key]);
  }
  return wrapped;
}

function runSharedTick(now) {
  sharedRafId = null;
  sharedDue = Infinity;
  sharedScheduler = null;
  const snapshot = Array.from(activeDrivers);
  for (const driver of snapshot) {
    if (!activeDrivers.has(driver)) continue;
    driver.step(now);
  }
  syncSharedTicker();
}

function syncSharedTicker() {
  if (typeof requestAnimationFrame === 'undefined') return;
  let due = Infinity;
  let scheduler = null;
  let wantsVisibility = false;
  let wantsFocus = false;
  for (const driver of activeDrivers) {
    if (driver.needsVisibility()) wantsVisibility = true;
    if (driver.needsFocus()) wantsFocus = true;
    const next = driver.nextFrame();
    if (next < due) {
      due = next;
      scheduler = driver.frameScheduler;
    }
  }
  if (typeof document !== 'undefined') {
    if (wantsVisibility && !sharedVisibilityBound) {
      document.addEventListener('visibilitychange', syncSharedTicker);
      sharedVisibilityBound = true;
    } else if (!wantsVisibility && sharedVisibilityBound) {
      document.removeEventListener('visibilitychange', syncSharedTicker);
      sharedVisibilityBound = false;
    }
  }
  if (typeof window !== 'undefined') {
    if (wantsFocus && !sharedFocusBound) {
      window.addEventListener('focus', syncSharedTicker);
      window.addEventListener('blur', syncSharedTicker);
      sharedFocusBound = true;
    } else if (!wantsFocus && sharedFocusBound) {
      window.removeEventListener('focus', syncSharedTicker);
      window.removeEventListener('blur', syncSharedTicker);
      sharedFocusBound = false;
    }
  }
  if (due === sharedDue && scheduler === sharedScheduler) return;
  if (sharedRafId !== null) {
    if (sharedScheduler) sharedScheduler.cancel(sharedRafId);
    else if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(sharedRafId);
    sharedRafId = null;
  }
  sharedDue = due;
  sharedScheduler = scheduler;
  if (due !== Infinity) {
    sharedRafId = scheduler ? scheduler.requestAt(runSharedTick, due) : requestAnimationFrame(runSharedTick);
  }
}

const initialClocks = Object.fromEntries(PARTNER_IDS.map((id, i) => [id, i * 0.42]));

function pruneSlots(slots) {
  for (let i = slots.length - 1; i >= 0; i--) {
    if (!slots[i].host.isConnected) slots.splice(i, 1);
  }
}

export function createCindyAvatarHub(options = {}) {
  const {
    parallax = true,
    pauseWhenHidden = true,
    pauseIdleWhenUnfocused = false,
    frameScheduler = null,
    fps = 24,
    idleFps = 12,
    defaultState = 'idle',
  } = options;
  const activeIntervalMs = toIntervalMs(fps);
  const idleIntervalMs = toIntervalMs(idleFps);
  let destroyed = false;
  let lastTs = null;
  let lastRenderTs = null;
  let forceRender = false;
  let parallaxEnabled = Boolean(parallax);
  let pointerBound = false;
  let mouseX = 0;
  let mouseY = 0;

  const states = Object.create(null);
  const animState = Object.create(null);
  const clocks = Object.create(null);
  const pokes = Object.create(null);
  const settleTimers = {};
  const mounted = new Map();
  const listeners = new Set();

  function notify(pid) {
    const st = states[pid] || 'idle';
    for (const fn of listeners) {
      try { fn(pid, st, STATE_META[st]); } catch {}
    }
  }

  function onPointerMove(e) {
    if (!parallaxEnabled) return;
    mouseX = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
    mouseY = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
  }

  function syncPointerListener() {
    if (typeof window === 'undefined') return;
    const shouldBind = !destroyed && parallaxEnabled;
    if (shouldBind && !pointerBound) {
      window.addEventListener('pointermove', onPointerMove, { passive: true });
      pointerBound = true;
    } else if (!shouldBind && pointerBound) {
      window.removeEventListener('pointermove', onPointerMove);
      pointerBound = false;
    }
  }

  syncPointerListener();

  function hasActiveNonIdleSlot() {
    for (const [pid, slots] of mounted) {
      if (slots.live.length && (states[pid] !== 'idle' || pokes[pid] > 0)) return true;
    }
    return false;
  }

  const driver = {
    frameScheduler,
    needsVisibility() {
      return !destroyed && pauseWhenHidden && mounted.size > 0;
    },
    needsFocus() {
      return !destroyed && pauseIdleWhenUnfocused && mounted.size > 0;
    },
    nextFrame() {
      if (destroyed || !mounted.size) return Infinity;
      const active = hasActiveNonIdleSlot();
      if ((pauseWhenHidden && isDocHidden()) || (pauseIdleWhenUnfocused && !active && !isDocFocused())) {
        lastTs = null;
        lastRenderTs = null;
        return Infinity;
      }
      if (forceRender || lastRenderTs === null) return 0;
      return lastRenderTs + (active ? activeIntervalMs : idleIntervalMs);
    },
    step(now) {
      if (destroyed) {
        activeDrivers.delete(driver);
        return;
      }
      for (const [pid, slots] of mounted) {
        pruneSlots(slots.live);
        pruneSlots(slots.calm);
        if (!slots.live.length && !slots.calm.length) mounted.delete(pid);
      }
      if (!mounted.size) {
        activeDrivers.delete(driver);
        return;
      }
      const due = driver.nextFrame();
      if (now + 0.001 < due) return;
      const intervalMs = hasActiveNonIdleSlot() ? activeIntervalMs : idleIntervalMs;
      if (!forceRender && intervalMs > 0 && lastRenderTs === null) {
        lastTs = now;
        lastRenderTs = now;
        return;
      }
      forceRender = false;
      const dt = lastTs === null ? 0.016 : Math.min(0.12, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      lastRenderTs = due > 0 && now - due < intervalMs ? due : now;

      const mx = parallaxEnabled ? mouseX : 0;
      const my = parallaxEnabled ? mouseY : 0;

      for (const [pid, slots] of mounted) {
        if (pokes[pid] > 0) pokes[pid] = Math.max(0, pokes[pid] - dt * 1.6);
        const st = states[pid];
        clocks[pid] += dt * (TEMPO_SCALE[st]?.[pid] ?? 1.0);
        if (slots.live.length) {
          PARTNER_MAP[pid].updatePuppet({
            id: pid,
            state: st,
            poke: pokes[pid],
            mouseX: mx,
            mouseY: my,
            rigs: slots.live.map(s => s.rig),
            anim: animState[pid],
          }, clocks[pid], dt);
        }
        for (const item of slots.calm) {
          PARTNER_MAP[pid].updatePuppet({
            id: pid,
            state: 'idle',
            poke: 0,
            mouseX: mx * 0.5,
            mouseY: my * 0.5,
            rigs: [item.rig],
            anim: item.anim,
          }, clocks[pid], dt);
        }
      }
    },
  };

  function ensureRunning(immediate = false) {
    if (destroyed) return;
    if (immediate) forceRender = true;
    if (!mounted.size) {
      activeDrivers.delete(driver);
      syncSharedTicker();
      return;
    }
    if (!activeDrivers.has(driver)) {
      lastTs = null;
      activeDrivers.add(driver);
    }
    syncSharedTicker();
  }

  function normalizePartnerId(pid) {
    return PARTNER_MAP[pid] ? pid : 'cindy';
  }

  function setState(partnerId, nextState, opts = {}) {
    const pid = normalizePartnerId(partnerId);
    const valid = AVATAR_STATES.includes(nextState) ? nextState : 'idle';
    if (settleTimers[pid]) {
      clearTimeout(settleTimers[pid]);
      delete settleTimers[pid];
    }
    states[pid] = valid;
    if (opts.poke !== false && valid !== 'idle') {
      pokes[pid] = Math.max(pokes[pid] ?? 0, 0.45);
    }
    if (opts.settleMs && opts.settleMs > 0) {
      settleTimers[pid] = setTimeout(() => {
        delete settleTimers[pid];
        states[pid] = 'idle';
        notify(pid);
        ensureRunning(true);
      }, opts.settleMs);
    }
    notify(pid);
    ensureRunning(true);
  }

  function dispatchEvent(partnerId, agentEvent, overrides = {}) {
    const mapped = mapAgentEventToAvatarState(agentEvent);
    setState(partnerId, mapped.state, {
      settleMs: overrides.settleMs !== undefined ? overrides.settleMs : mapped.settleMs,
      poke: overrides.poke,
    });
    return mapped.state;
  }

  function poke(partnerId, strength = 1.0) {
    const pid = normalizePartnerId(partnerId);
    pokes[pid] = Math.max(pokes[pid] ?? 0, Math.min(1.0, Math.max(0.1, strength)));
    ensureRunning(true);
  }

  function pokeAll(strength = 1.0) {
    for (const pid of PARTNER_IDS) pokes[pid] = Math.max(pokes[pid] ?? 0, strength);
    ensureRunning(true);
  }

  function mount(hostEl, partnerId, opts = {}) {
    if (!hostEl) throw new Error('CindyAvatarHub.mount: hostEl is required');
    const mode = opts.mode === 'calm' ? 'calm' : 'live';
    const pokeOnClick = opts.pokeOnClick !== false;
    let currentPid = normalizePartnerId(partnerId);
    let slotRecord = null;
    let clickHandler = null;

    function detach() {
      if (clickHandler) {
        hostEl.removeEventListener('click', clickHandler);
        clickHandler = null;
      }
      if (!slotRecord) return;
      const slots = mounted.get(currentPid);
      if (slots) {
        const list = slots[mode];
        const idx = list.indexOf(slotRecord);
        if (idx !== -1) list.splice(idx, 1);
        if (!slots.live.length && !slots.calm.length) mounted.delete(currentPid);
      }
      slotRecord = null;
      ensureRunning();
    }

    function attach(pid) {
      detach();
      currentPid = normalizePartnerId(pid);
      const p = PARTNER_MAP[currentPid];
      const uid = `${mode === 'calm' ? 'c' : 'l'}-${currentPid}-${uidSeq++}`;
      hostEl.innerHTML = p.createSVG(uid);
      const svg = hostEl.querySelector('svg');
      if (svg) {
        svg.style.width = '100%';
        svg.style.height = '100%';
        svg.style.display = 'block';
      }
      if (opts.size) {
        const px = typeof opts.size === 'number' ? `${opts.size}px` : opts.size;
        hostEl.style.width = px;
        hostEl.style.height = px;
      }
      const rig = wrapRig(p.bindRig(hostEl));
      states[currentPid] ??= defaultState;
      clocks[currentPid] ??= initialClocks[currentPid];
      pokes[currentPid] ??= 0;
      const anim = mode === 'calm' ? p.initPuppetState() : (animState[currentPid] ??= p.initPuppetState());
      slotRecord = { host: hostEl, rig, anim };
      if (!mounted.has(currentPid)) mounted.set(currentPid, { live: [], calm: [] });
      mounted.get(currentPid)[mode].push(slotRecord);
      if (pokeOnClick) {
        hostEl.style.cursor = 'pointer';
        clickHandler = () => poke(currentPid, 1.0);
        hostEl.addEventListener('click', clickHandler);
      }
      p.updatePuppet({
        id: currentPid,
        state: mode === 'calm' ? 'idle' : (states[currentPid] || 'idle'),
        poke: 0,
        mouseX: 0,
        mouseY: 0,
        rigs: [rig],
        anim,
      }, clocks[currentPid], 0.016);
      lastTs = null;
      lastRenderTs = null;
      ensureRunning();
    }

    attach(currentPid);

    return {
      get partnerId() { return currentPid; },
      setPartner(nextPid) {
        if (normalizePartnerId(nextPid) !== currentPid) attach(nextPid);
      },
      setState(nextState, stateOpts) {
        setState(currentPid, nextState, stateOpts);
      },
      dispatchEvent(agentEvent, overrides) {
        return dispatchEvent(currentPid, agentEvent, overrides);
      },
      poke(strength = 1.0) {
        poke(currentPid, strength);
      },
      unmount() {
        detach();
        hostEl.innerHTML = '';
      },
    };
  }

  return {
    mount,
    setState,
    getState: (pid) => states[normalizePartnerId(pid)] ?? defaultState,
    dispatchEvent,
    poke,
    pokeAll,
    setParallax(enabled) {
      parallaxEnabled = Boolean(enabled);
      if (!parallaxEnabled) { mouseX = 0; mouseY = 0; }
      syncPointerListener();
    },
    onStateChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    destroy() {
      destroyed = true;
      activeDrivers.delete(driver);
      syncSharedTicker();
      for (const k of Object.keys(settleTimers)) {
        clearTimeout(settleTimers[k]);
        delete settleTimers[k];
      }
      syncPointerListener();
      mounted.clear();
      listeners.clear();
    },
  };
}

let _defaultHub = null;
export function getDefaultCindyAvatarHub() {
  if (!_defaultHub) _defaultHub = createCindyAvatarHub();
  return _defaultHub;
}

/**
 * Convenience one-liner for mounting a single avatar onto any DOM element.
 * Shares a single global hub so mounting 20+ avatars still runs in 1 rAF loop.
 */
export function mountCindyAvatar(hostEl, partnerId, options = {}) {
  const hub = options.hub || getDefaultCindyAvatarHub();
  if (options.state && options.mode !== 'calm') {
    hub.setState(partnerId, options.state, { poke: false });
  }
  return hub.mount(hostEl, partnerId, options);
}
