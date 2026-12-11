import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';


const src = readFileSync(
  resolve(__dirname, '..', 'components', 'new-chat', 'AttachmentTypeThumb.tsx'),
  'utf8',
).replace(/\r\n/g, '\n');

const tileSrc = readFileSync(resolve(__dirname, '..', 'components', 'ui', 'file-type-tile.tsx'), 'utf8');

describe('AttachmentTypeThumb — 缩略图取用契约', () => {
  it('按 2x 边长要图,retina 下不糊', () => {
    expect(src).toMatch(/size: THUMB_PX \* 2/);
  });

  it('缓存只用于消闪烁,每次挂载仍向 main 复核(文件被覆盖时不会一直显示旧图)', () => {
    const effect = src.slice(src.indexOf('useEffect(() => {'), src.indexOf('if (thumb) {'));
    expect(effect).toMatch(/const cached = thumbCache\.get\(filePath\) \?\? null;\s*\n\s*setThumb\(cached\)/);
    expect(effect).not.toMatch(/if \(cached\)[\s\S]{0,80}return;/);
    expect(effect).toMatch(/getFileThumbnail/);
    expect(effect).toMatch(/thumbCache\.delete\(filePath\)/);
  });

  it('renderer 缓存有上限(长会话里拖入的文件数没有上限)', () => {
    expect(src).toMatch(/const THUMB_CACHE_LIMIT = \d+/);
    expect(src).toMatch(/function rememberThumb[\s\S]*thumbCache\.delete\(oldest\.value\)/);
    expect(src).not.toMatch(/thumbMisses/);
  });

  it('粘贴产生的 clipboard:// 伪路径不去问系统缩略图', () => {
    expect(src).toMatch(/startsWith\('clipboard:\/\/'\)/);
  });

  it('缩略图失败静默回落图标,不弹错', () => {
    expect(src).toMatch(/catch \(err\)[\s\S]*log\.debug\('file thumbnail unavailable'/);
    expect(src).toMatch(/cancelled = true/);
    expect(src).toMatch(/if \(!cancelled\) setThumb\(next\)/);
  });

  it('复核时把当前字节数回传给卡片(file.size 只是拖入那一刻的快照)', () => {
    expect(src).toMatch(/onByteSize\?: \(bytes: number\) => void/);
    expect(src).toMatch(/if \(result\) onByteSizeRef\.current\?\.\(result\.byteSize\)/);
    expect(src).toMatch(/const onByteSizeRef = useRef\(onByteSize\)/);
  });

  it('窗口重新获得焦点时复核(附件挂在托盘期间文件可能被改写)', () => {
    expect(src).toMatch(/window\.addEventListener\('focus'/);
    expect(src).toMatch(/\}, \[filePath, revalidateTick\]\)/);
  });

  it('焦点复核走模块级单例 + 节流,不是每张卡各挂一个监听', () => {
    expect(src).toMatch(/const revalidateSubscribers = new Set<\(\) => void>\(\)/);
    expect(src).toMatch(/if \(focusListenerBound \|\| typeof window === 'undefined'\) return/);
    expect(src).toMatch(/const REVALIDATE_MIN_INTERVAL_MS = [\d_]+/);
    expect(src).toMatch(/window\.addEventListener\('focus', requestRevalidate\)/);
    expect(src).toMatch(/revalidateSubscribers\.delete\(notify\)/);
  });

  it('广播分批铺开,不一次性唤醒全部卡片', () => {
    const fn = src.slice(src.indexOf('function broadcastRevalidate'), src.indexOf('function requestRevalidate'));
    expect(src).toMatch(/const REVALIDATE_BATCH_SIZE = \d+/);
    expect(fn).toMatch(/queue\.splice\(0, REVALIDATE_BATCH_SIZE\)/);
    expect(fn).toMatch(/setTimeout\(pump, REVALIDATE_BATCH_GAP_MS\)/);
    expect(fn).toMatch(/revalidateSubscribers\.has\(notify\)/);
  });

  it('节流带 trailing 补播,不吞掉窗口内的最新一次改动', () => {
    const fn = src.slice(src.indexOf('function requestRevalidate'), src.indexOf('function ensureFocusListener'));
    expect(fn).toMatch(/if \(trailingTimer\) return;/);
    expect(fn).toMatch(/trailingTimer = setTimeout\([\s\S]*broadcastRevalidate\(\)/);
    expect(fn).toMatch(/REVALIDATE_MIN_INTERVAL_MS - elapsed/);
    expect(fn).toMatch(/clearTimeout\(trailingTimer\)/);
  });

  it('角标标签渲染尺寸不低于 10px(DESIGN.md §3 Micro Label 下限)', () => {
    expect(tileSrc).toMatch(/<svg width="32" height="32" viewBox="0 0 32 32"/);
    expect(tileSrc).toMatch(/fontSize="10"/);
  });

  it('保留系统缩略图,无缩略图时使用统一文件卡', () => {
    expect(src).toContain('if (thumb)');
    expect(src).toContain('<FileTypeTile name={file.name} mimeType={file.mimeType} />');
    expect(src).toMatch(/objectFit: thumb\.isIcon \? 'contain' : 'cover'/);
    expect(src).toMatch(/outline: thumb\.isIcon \? undefined : '1px solid var\(--border-default\)'/);
    expect(src).not.toMatch(/boxShadow/);
  });

  it('焦点复核请求跳过正缓存(挂载首取仍走缓存消闪烁)', () => {
    expect(src).toMatch(/revalidate: revalidateTick > 0/);
  });

  it('图标型判定采样四边中点与四角,解码失败按内容图处理', () => {
    const fn = src.slice(src.indexOf('async function looksLikeIconBitmap'), src.indexOf('// ── 组件'));
    expect((fn.match(/\[[^\]]*\],/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(fn).toMatch(/samples\.every\(\(\[x, y\]\) => alphaAt\(x, y\) < 8\)/);
    expect(fn).toMatch(/catch \{\s*return false;\s*\}/);
  });

  it('自绘图标的颜色全部走注册 token,组件里不写死任何 hex', () => {
    expect(tileSrc).toMatch(/fill="var\(--surface-elevated\)"/);
    expect(tileSrc).toMatch(/stroke="var\(--text-placeholder\)"/);
    const accentBlock = tileSrc;
    expect(accentBlock).toMatch(/pdf: 'var\(--file-badge-pdf\)'/);
    expect(accentBlock).toMatch(/code: 'var\(--file-badge-code\)'/);
    expect(tileSrc).toContain("'var(--file-badge-fg)'");
    const literals = tileSrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(literals.match(/#[0-9A-Fa-f]{3,8}\b/g) ?? []).toEqual([]);
  });

  it('角标字重不超过 500(DESIGN.md §3 Weight restraint:No bold)', () => {
    expect(tileSrc).toMatch(/fontWeight="500"/);
    expect(tileSrc).not.toMatch(/fontWeight="[6-9]\d\d"/);
  });
});
