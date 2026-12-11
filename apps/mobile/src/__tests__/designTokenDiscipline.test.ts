import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { iconSize, iconStroke, radius } from '@/theme/tokens';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', 'app'];
const EXEMPT = [
  /__tests__/,
  /\.test\./,
  /^src\/theme\//,
  /^app\/listperf\.tsx$/,
  /^src\/debug\//,
  /richContentAssets\.generated\.ts$/,
];
const COLOR_EXEMPT = [/Html\.ts$/i, /src\/session\/ImageLightbox\.tsx$/, /src\/session\/NativeVideoPlayer\.tsx$/];

const ALLOWLIST: Array<{ file: string; snippet: string; reason: string }> = [
  { file: 'src/session/MobileComposerInputRow.tsx', snippet: 'borderRadius: 0', reason: 'Unframed child delegates its contour to native glass' },
  { file: 'src/session/CompanionGlanceSheet.tsx', snippet: 'borderRadius: 26', reason: '近况 inset grouped 卡片对齐系统 sheet Section 的 26pt 圆角(原型 r1.1)' },
  {
    file: 'src/session/MobileComposerInputRow.tsx',
    snippet: 'borderRadius: 30',
    reason: 'composer 多行形态组件几何(desktop-first 测试钉死)',
  },
  {
    file: 'src/session/HomeListVisuals.tsx',
    snippet: 'size={9}',
    reason: 'Pencil 微徽标,徽标容器几何依赖 9px',
  },
  {
    file: 'src/session/HomeListVisuals.tsx',
    snippet: '? 19 : iconSize.lg',
    reason: 'Claude logo 视觉重量偏小的 +1px 光学补偿',
  },
  {
    file: 'app/sessions/[sessionId].tsx',
    snippet: 'size={10}',
    reason: '停止按钮实心 Square(填充块语义,非阶梯图标)',
  },
  {
    file: 'app/sessions/[sessionId].tsx',
    snippet: 'strokeWidth={0}',
    reason: '实心填充图标,零描边为语义本身',
  },
  {
    file: 'app/files/[sessionId].tsx',
    snippet: 'borderRadius: 2',
    reason: '文档缩略图卡刻意 2px 锐角(iOS Files 风格)',
  },
  {
    file: 'src/session/ComposerAttachmentTray.tsx',
    snippet: 'size={10} strokeWidth={2.5}',
    reason: '标注角标微徽标几何(红底 12px 徽标内画笔,阶梯档过大)',
  },
  {
    file: 'src/session/HomeSurface.tsx',
    snippet: 'borderRadius: 0',
    reason: '显式方角覆盖,非漂移(通栏布局回退恢复,用户改稿 2026-07-21)',
  },
  {
    file: 'src/session/RemoteSourceMark.tsx',
    snippet: 'strokeWidth={1.4}',
    reason: '远程标记波纹:16 单位 viewBox 内的图形几何(移植桌面同值,随图标缩放),非阶梯图标描边',
  },
  {
    file: 'src/widgets/UsageQuotaColumns.tsx',
    snippet: 'strokeWidth={source.emphasized ? 1.25 : 1}',
    reason: '额度管管壁:对齐小组件的 1pt 细线(强调态 1.25pt),图形几何,非阶梯图标描边',
  },
  {
    file: 'src/widgets/UsageQuotaColumns.tsx',
    snippet: 'strokeWidth={1}',
    reason: '额度管「恢复到多少」的斜纹与虚线水位:对齐小组件的 1pt 细线,图形几何,非阶梯图标描边',
  },
  {
    file: 'src/widgets/UsageWidgetGuide.tsx',
    snippet: 'strokeWidth={3.5}',
    reason: '小组件指引图例的余量环:环带宽度即描边宽度,图形几何,非阶梯图标描边',
  },
];

function collectFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) {
        const rel = relative(ROOT, p).split(sep).join('/');
        if (!EXEMPT.some((re) => re.test(rel))) files.push(rel);
      }
    }
  };
  SCAN_DIRS.forEach((d) => walk(join(ROOT, d)));
  return files;
}

const allowlistHits = new Map<(typeof ALLOWLIST)[number], number>(
  ALLOWLIST.map((entry) => [entry, 0]),
);

function allowlisted(rel: string, line: string): boolean {
  let hit = false;
  for (const entry of ALLOWLIST) {
    if (rel.endsWith(entry.file) && line.includes(entry.snippet)) {
      allowlistHits.set(entry, (allowlistHits.get(entry) ?? 0) + 1);
      hit = true;
    }
  }
  return hit;
}

const files = collectFiles();

describe('design token discipline (iconSize / iconStroke / radius / colors)', () => {
  it('forbids literal icon size / strokeWidth / borderRadius in components', () => {
    const violations: string[] = [];
    for (const rel of files) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      src.split('\n').forEach((raw, i) => {
        const line = raw;
        if (allowlisted(rel, line)) return;
        if (/\bsize=\{(?:[^}]*[^\w.])?\d/.test(line)) {
          violations.push(
            `${rel}:${i + 1} literal icon size -> use iconSize token`,
          );
        }
        if (/strokeWidth=\{[^}]*\d/.test(line)) {
          violations.push(
            `${rel}:${i + 1} literal strokeWidth -> use iconStroke token`,
          );
        }
        if (/borderRadius:\s*\d/.test(line)) {
          violations.push(
            `${rel}:${i + 1} literal borderRadius -> use radius token`,
          );
        }
        if (
          /(?:typeScale|lineHeight|iconSize|iconStroke|radius)\.\w+\s*[-+*]\s*\d/.test(
            line,
          )
        ) {
          violations.push(
            `${rel}:${i + 1} token arithmetic -> use an existing ladder step or extend tokens.ts`,
          );
        }
      });
    }
    expect(violations).toEqual([]);

    const stale = ALLOWLIST.filter(
      (entry) => (allowlistHits.get(entry) ?? 0) === 0,
    ).map(
      (entry) => `stale allowlist entry: ${entry.file} :: ${entry.snippet}`,
    );
    expect(stale).toEqual([]);
  });

  it('forbids literal hex / rgba colors in components (use theme colors)', () => {
    const violations: string[] = [];
    for (const rel of files) {
      if (COLOR_EXEMPT.some((re) => re.test(rel))) continue;
      const src = readFileSync(join(ROOT, rel), 'utf8');
      src.split('\n').forEach((line, i) => {
        if (/olor(:\s*|=\{?\s*)['"`](#[0-9a-fA-F]|rgba?\()/.test(line)) {
          violations.push(
            `${rel}:${i + 1} literal color -> use useTheme().colors / token`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('token ladders stay sorted and collision-free', () => {
    const sizes = Object.values(iconSize);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
    expect(new Set(sizes).size).toBe(sizes.length);

    const strokes = Object.values(iconStroke);
    expect([...strokes].sort((a, b) => a - b)).toEqual(strokes);
    expect(new Set(strokes).size).toBe(strokes.length);

    const radii = Object.values(radius);
    expect([...radii].sort((a, b) => a - b)).toEqual(radii);
    expect(new Set(radii).size).toBe(radii.length);
  });
});
