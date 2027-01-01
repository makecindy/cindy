import { describe, expect, it } from 'vitest';

import { sanitizeGhostCardHtml } from '../cardSanitizer';
import { readTaskPr } from '../../../shared/ghostCardTaskPr';
import { extractCardPrRefs } from '../../git-context/prRefExtractor';
import { GHOST_CARD_HTML_MAX_BYTES, ghostCardDeclaresModelSelect } from '../../../shared/ghost';
import { readGhostCardForm, readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';

const HASH = 'a'.repeat(64);
const GOOD_IMG = `cindy-media://blobs/${HASH}.png`;

function ok(html: string): string {
  const r = sanitizeGhostCardHtml(html);
  expect(r.ok).toBe(true);
  return r.ok ? r.html : '';
}

describe('sanitizeGhostCardHtml', () => {
  it('projects the first declared review link without creating repository references', () => {
    const html = ok('<a style="display:block" href="https://reviews.example/7?a=b&amp;c=d" data-ghost-task-pr="7:draft">Review</a>' +
      '<a data-ghost-task-pr="8:merged" data-ghost-link="https://reviews.example/8">Other</a>');
    expect(readTaskPr(html)).toEqual({ number: 7, status: 'draft', url: 'https://reviews.example/7?a=b&c=d' });
    expect(extractCardPrRefs(html)).toEqual([]);
    expect(readTaskPr(ok(html))).toEqual(readTaskPr(html));
  });

  it('ignores malformed declarations and keeps ordinary card links usable', () => {
    const legacy = ok('<a href="https://reviews.example/">Review</a>');
    for (const value of ['0:open', '01:open', '1:green', '-2:closed', '1234567890:open', '1:open:fake']) {
      expect(ok(`<a data-ghost-task-pr="${value}" href="https://reviews.example/">Review</a>`)).toBe(legacy);
    }
    for (const href of ['javascript:alert(1)', 'cindy://session/other', 'file:///tmp/x', 'https://a:b@reviews.example/']) {
      expect(readTaskPr(ok(`<a data-ghost-task-pr="1:open" href="${href}">Review</a>`))).toBeNull();
    }
    expect(readTaskPr(ok('<p>data-ghost-task-pr="1:open" data-ghost-link="https://reviews.example/"</p>'))).toBeNull();
  });

  it('keeps plugin HTML from posing as a card the Host marked superseded', () => {
    expect(readGhostCardSupersededBy(ok('<div data-cindy-superseded-by="victim" hidden></div><p>x</p>'))).toBeUndefined();
  });

  it('permits inert form declarations without enabling native forms, scripts or navigation', () => {
    const fields = [{ name: 'body', label: 'Message', value: '<script>"&', multiline: true }];
    const encoded = JSON.stringify(fields).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const html = ok(`<div data-ghost-form="${encoded}" onclick="bad()">Preview</div><button data-ghost-action="save" data-ghost-submit="true" formaction="https://example.test">Save</button><input value="secret"><script>bad()</script>`);
    expect(readGhostCardForm(html)).toEqual(fields);
    expect(html).toContain('data-ghost-submit="true"');
    expect(html).not.toMatch(/onclick|formaction|<input|<script/);
    expect(ok('<div data-ghost-form="bad">Preview</div>')).not.toContain('data-ghost-form');
  });
  it('保留白名单结构与文本', () => {
    const out = ok('<div><p>你好 <strong>世界</strong></p></div>');
    expect(out).toBe('<div><p>你好 <strong>世界</strong></p></div>');
  });

  it('<script> 连内容整体剥除', () => {
    const out = ok('<div>前</div><script>alert(1)</script><div>后</div>');
    expect(out).toBe('<div>前</div><div>后</div>');
    expect(out).not.toContain('alert');
  });

  it('on* 事件属性剥除', () => {
    const out = ok('<div onclick="evil()" style="color:red">x</div>');
    expect(out).not.toContain('onclick');
    expect(out).toContain('style="color:red"');
  });

  it('img:cindy-media 地址放行,其它地址整元素丢弃', () => {
    expect(ok(`<img src="${GOOD_IMG}" alt="猫">`)).toBe(
      `<img src="${GOOD_IMG}" alt="猫"/>`,
    );
    const bad = sanitizeGhostCardHtml('<img src="https://evil.com/a.png">');
    expect(bad.ok).toBe(false);
    const mixed = ok(`<p>t</p><img src="javascript:alert(1)">`);
    expect(mixed).toBe('<p>t</p>');
  });

  it('img 尺寸属性仅收纯数字', () => {
    const out = ok(`<img src="${GOOD_IMG}" width="400" height="30%">`);
    expect(out).toContain('width="400"');
    expect(out).not.toContain('height');
  });

  it('style 属性:外链 url 替换为 none,cindy-media url 放行', () => {
    const out = ok(
      `<div style="background:url(https://evil.com/x.png);color:blue">x</div>` +
        `<div style="background:url('${GOOD_IMG}')">y</div>`,
    );
    expect(out).not.toContain('evil.com');
    expect(out).toContain('background:none');
    expect(out).toContain(`url(&quot;${GOOD_IMG}&quot;)`);
  });

  it('<style> 块:@import 整段拒,url 过滤同 style 属性', () => {
    const out = ok('<style>@import "https://e.com/a.css"; .a{color:red}</style><p>x</p>');
    expect(out).not.toContain('@import');
    expect(out).toBe('<p>x</p>');
    const out2 = ok(`<style>.a{background:url(https://e.com/x.png)}</style><p>x</p>`);
    expect(out2).toContain('background:none');
  });

  it('未知标签拆壳留子(<article> 丢壳留文字)', () => {
    const out = ok('<article><marquee>点我</marquee></article>');
    expect(out).toBe('点我');
  });

  it('raw-text 危险标签连内容丢弃(iframe/svg/textarea)', () => {
    expect(ok('<p>a</p><iframe src="https://e.com"></iframe>')).toBe('<p>a</p>');
    expect(ok('<p>a</p><svg><script>1</script></svg>')).toBe('<p>a</p>');
    expect(ok('<p>a</p><textarea><img src=x onerror=1></textarea>')).toBe('<p>a</p>');
  });

  it('注释 / CDATA / doctype 丢弃', () => {
    expect(ok('<!doctype html><!-- 注释 --><p>x</p>')).toBe('<p>x</p>');
  });

  it('文本转义:裸 < > & 不会形成新标签', () => {
    const out = ok('<p>1 < 2 && 3 > 2</p>');
    expect(out).toBe('<p>1 &lt; 2 &amp;&amp; 3 &gt; 2</p>');
  });

  it('畸形输入不抛异常且输出平衡闭合', () => {
    const out = ok('<div><p>未闭合<span>嵌套错</div>');
    expect(out).toBe('<div><p>未闭合<span>嵌套错</span></p></div>');
    expect(() => sanitizeGhostCardHtml('<<<><//>< p <div')).not.toThrow();
  });

  it('preserves escaped mail text without turning encoded markup into elements', () => {
    const html = '<p>Dash &lt;self@example.test&gt; &amp; &quot;team&quot; &#39; &#x1F600; &amp;lt;script&amp;gt;</p>';
    expect(ok(html)).toBe(html);
    expect(ok(ok(html))).toBe(html);
    const encodedAttack = '<p>&lt;img src=x onerror=alert(1)&gt; &#60;script&#62;bad()&#60;/script&#62;</p>';
    expect(ok(encodedAttack)).toBe(encodedAttack);
    expect(ok(encodedAttack)).not.toMatch(/<img|<script/);
  });

  it('plaintext 吞掉余下输入', () => {
    const out = ok('<p>前</p><plaintext><script>x</script>');
    expect(out).toBe('<p>前</p>');
  });

  it('超过体积上限整条拒', () => {
    const big = `<p>${'x'.repeat(GHOST_CARD_HTML_MAX_BYTES)}</p>`;
    const r = sanitizeGhostCardHtml(big);
    expect(r).toEqual({ ok: false, reason: 'oversize' });
  });

  it('空输入与净化后为空都拒', () => {
    expect(sanitizeGhostCardHtml('   ').ok).toBe(false);
    expect(sanitizeGhostCardHtml('<script>x</script>').ok).toBe(false);
  });
});

describe('内置意识 cindy-art 的卡片排版守卫(净化器与 builtin 供片不漂移)', () => {
  it('过程卡与终版卡的标签/样式全量存活', () => {
    const progress =
      '<div style="height:290px;box-sizing:border-box;padding-top:8px;font-family:system-ui;' +
      'background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff));' +
      'color:var(--msg-tool-card-text,var(--text-primary,#1a1a1a))">' +
      '<div style="margin:0 0 8px;padding:0 12px;font-size:12px;line-height:16px;' +
      'color:var(--text-secondary,#6b6b66);text-align:center;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis">「一只猫」</div>' +
      '<div style="height:258px;border-radius:10px;' +
      'background:linear-gradient(135deg,var(--surface-chip,#eeeeec),' +
      'var(--surface,#f7f7f5) 55%,var(--surface-chip,#eeeeec));' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px">' +
      '<div style="font-size:26px;line-height:1">🎨</div>' +
      '<div style="font-size:12px;color:var(--text-secondary,#6b6b66);font-weight:500">正在起草</div>' +
      '<div style="font-size:10px;color:var(--text-tertiary,#9a9a94)">通常 10–30 秒</div>' +
      '</div></div>';
    const p = sanitizeGhostCardHtml(progress);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.html).toContain('background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff))');
      expect(p.html).toContain('linear-gradient(135deg,var(--surface-chip,#eeeeec)');
      expect(p.html).toContain('display:flex');
      expect(p.html).toContain('text-align:center');
      expect(p.html).toContain('🎨');
      expect(p.html).toContain('「一只猫」');
    }

    const result =
      '<div style="font-family:system-ui;background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff));' +
      'color:var(--msg-tool-card-text,var(--text-primary,#1a1a1a))">' +
      `<img src="${GOOD_IMG}" style="display:block;width:100%;height:auto">` +
      '<div style="padding:8px 12px 10px">' +
      '<div style="font-size:12px;color:var(--text-secondary,#6b6b66);text-align:center;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis">「一只猫」</div>' +
      '<div style="margin-top:3px;font-size:10px;color:var(--text-tertiary,#9a9a94);text-align:center">Cindy Art · GPT Image 2</div>' +
      '</div></div>';
    const r = sanitizeGhostCardHtml(result);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.html).toContain(`src="${GOOD_IMG}"`);
      expect(r.html).toContain('height:auto');
      expect(r.html).toContain('background:var(--msg-tool-card-bg,var(--surface-elevated,#ffffff))');
      expect(r.html).toContain('text-align:center');
      expect(r.html).toContain('Cindy Art · GPT Image 2');
    }
  });
});

describe('CSS 动画剥除(规则 7:历史卡纯静态,主机代码强制)', () => {
  it('@keyframes 块与 animation 声明剥除,transition 保留', () => {
    const out = ok(
      '<style>@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}} ' +
        '.a{animation:spin 1s infinite;color:red;transition:opacity .2s}</style><p>x</p>',
    );
    expect(out).not.toContain('@keyframes');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
    expect(out).toContain('transition:opacity .2s');

    const inline = ok('<div style="animation:pulse 2s infinite;color:blue">x</div>');
    expect(inline).not.toContain('animation');
    expect(inline).toContain('color:blue');
  });
});

describe('CSS 动画剥除的绕过手法封堵(注释间隔 / ident 转义 / 厂商前缀)', () => {
  it('注释间隔(/**/animation:)骗不过剥除:注释先剥,动画照掐', () => {
    const out = ok('<div style="color:red;/**/animation:spin 1s infinite">x</div>');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
    const block = ok('<style>.a{/**/animation:spin 1s infinite;color:red}</style><p>x</p>');
    expect(block).not.toContain('animation');
  });

  it('CSS ident 转义(anim\\61tion / @\\6b eyframes)fail-closed:整段 CSS 拒收', () => {
    const inline = ok('<div style="color:red;anim\\61tion:spin 1s infinite">x</div>');
    expect(inline).not.toContain('61tion');
    expect(inline).not.toContain('style=');
    const block = ok('<style>@\\6b eyframes spin{to{transform:rotate(1turn)}}</style><p>x</p>');
    expect(block).not.toContain('eyframes');
    expect(block).toBe('<p>x</p>');
  });

  it('-webkit-animation 厂商前缀同样剥除', () => {
    const out = ok('<div style="-webkit-animation:spin 1s infinite;color:red">x</div>');
    expect(out).not.toContain('animation');
    expect(out).toContain('color:red');
  });
});

describe('animatedHtml(意识自绘动画的白名单校验)', () => {
  const ANIMATED =
    '<style>@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}</style>' +
    '<div style="animation:bob 1.6s ease-in-out infinite;color:red">x</div>';

  it('keyframes 只动 transform/opacity → 出 animatedHtml(保留动画),html 为静态版', () => {
    const r = sanitizeGhostCardHtml(ANIMATED);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeDefined();
      expect(r.animatedHtml).toContain('@keyframes bob');
      expect(r.animatedHtml).toContain('animation:bob');
      expect(r.html).not.toContain('@keyframes');
      expect(r.html).not.toContain('animation');
      expect(r.html).toContain('color:red');
    }
  });

  it('keyframes 动了白名单外属性(如 width)→ 无 animatedHtml,整卡回退静态', () => {
    const bad =
      '<style>@keyframes grow{from{width:0}to{width:100px}}</style>' +
      '<div style="animation:grow 1s infinite">x</div>';
    const r = sanitizeGhostCardHtml(bad);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeUndefined();
      expect(r.html).not.toContain('animation');
    }
  });

  it('CSS 出现 !important → 无 animatedHtml(会顶掉宿主 reduced-motion 停播门控)', () => {
    const r = sanitizeGhostCardHtml(
      '<style>@keyframes f{from{opacity:0}to{opacity:1}}</style>' +
        '<div style="animation:f 1s infinite !important">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.animatedHtml).toBeUndefined();
      expect(r.html).not.toContain('animation');
    }
  });

  it('keyframes 体内出现引号(字符串可造花括号边界混淆)→ 无 animatedHtml', () => {
    const r = sanitizeGhostCardHtml(
      "<style>@keyframes f{from{opacity:0}to{opacity:1;--x:'}'}}</style>" +
        '<div style="animation:f 1s infinite">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
  });

  it('keyframes 字符串名(名字位引号)→ 违规,无 animatedHtml(含块扫描失配的构造)', () => {
    const r = sanitizeGhostCardHtml(
      '<style>@keyframes "a{" {from{margin-left:0}to{margin-left:200px}}</style>' +
        '<div style=\'animation-name:"a{";animation-duration:1s\'>x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
    const r2 = sanitizeGhostCardHtml(
      '<style>@keyframes "spin" {from{opacity:0}to{opacity:1}}</style>' +
        '<div style=\'animation:"spin" 1s infinite\'>x</div>',
    );
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.animatedHtml).toBeUndefined();
  });

  it('源码无动画 → 无 animatedHtml(不做第二遍重建)', () => {
    const r = sanitizeGhostCardHtml('<p>静态内容</p>');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.animatedHtml).toBeUndefined();
  });

  it('animatedHtml 同样吃全套净化(脚本/外链照剥)', () => {
    const r = sanitizeGhostCardHtml(
      '<style>@keyframes f{from{opacity:0}to{opacity:1}}</style>' +
        '<script>evil()</script><div style="animation:f 1s;background:url(https://e.com/x.png)">x</div>',
    );
    expect(r.ok).toBe(true);
    if (r.ok && r.animatedHtml) {
      expect(r.animatedHtml).not.toContain('script');
      expect(r.animatedHtml).not.toContain('evil.com');
      expect(r.animatedHtml).toContain('background:none');
    }
  });
});

describe('sanitizeGhostCardHtml · 交互卡按钮(v2,data-ghost-action)', () => {
  it('button + 合法 data-ghost-action 保留,type 强制 button', () => {
    const out = ok('<button data-ghost-action="U1">放大</button>');
    expect(out).toContain('data-ghost-action="U1"');
    expect(out).toContain('type="button"');
    expect(out).toContain('放大');
  });

  it('放行含 :: 的真实 mivo customId', () => {
    const cid = 'MJ::JOB::upsample::1::0f3a2b1c-4d5e-6f70-8a9b-0c1d2e3f4a5b';
    const out = ok(`<button data-ghost-action="${cid}">U1</button>`);
    expect(out).toContain(`data-ghost-action="${cid}"`);
  });

  it('data-ghost-action 可挂在非 button 元素(div/span)', () => {
    const out = ok('<div data-ghost-action="reroll">重绘</div>');
    expect(out).toContain('data-ghost-action="reroll"');
  });

  it('非法 action 值(空/超长/带空格或引号/中文)只丢该属性,元素与文字保留', () => {
    for (const bad of ['has space', 'x'.repeat(129), '中文', 'a"b']) {
      const out = ok(`<button data-ghost-action="${bad.replace(/"/g, '&quot;')}">点</button>`);
      expect(out, bad).not.toContain('data-ghost-action');
      expect(out, bad).toContain('点');
      expect(out, bad).toContain('type="button"');
    }
  });

  it('button 的 disabled 保留、aria-label 保留;其它属性(onclick/id/class)一律剥', () => {
    const out = ok('<button data-ghost-action="U1" disabled aria-label="放大第一张" onclick="x()" id="b" class="c">U1</button>');
    expect(out).toContain('disabled');
    expect(out).toContain('aria-label="放大第一张"');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('id=');
    expect(out).not.toContain('class=');
  });

  it('data-ghost-restore-workspace 只在有合法动作的 button 上保留,值一律清空', () => {
    expect(ok('<button data-ghost-action="play" data-ghost-restore-workspace="x">玩</button>'))
      .toBe('<button data-ghost-action="play" data-ghost-restore-workspace="" type="button">玩</button>');
    for (const html of [
      '<div data-ghost-action="play" data-ghost-restore-workspace="">玩</div>',
      '<button data-ghost-restore-workspace="">玩</button>',
      '<button data-ghost-action="bad id" data-ghost-restore-workspace="">玩</button>',
    ]) expect(ok(html), html).not.toContain('data-ghost-restore-workspace');
  });

  it('普通 data-* 属性仍被剥(只放行 data-ghost-action)', () => {
    const out = ok('<div data-foo="bar" data-ghost-action="ok">x</div>');
    expect(out).toContain('data-ghost-action="ok"');
    expect(out).not.toContain('data-foo');
  });

  it('img 的 data-ghost-model:合法 GLB 总仓地址保留,非法值只丢属性', () => {
    const img = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const glb = `cindy-media://blobs/${'b'.repeat(64)}.glb`;
    const out = ok(`<img src="${img}" data-ghost-model="${glb}">`);
    expect(out).toContain(`data-ghost-model="${glb}"`);
    for (const bad of ['https://evil.com/x.glb', `cindy-media://blobs/${'c'.repeat(64)}.png`, 'cindy-media://blobs/short.glb']) {
      const o = ok(`<img src="${img}" data-ghost-model="${bad}">`);
      expect(o, bad).not.toContain('data-ghost-model');
      expect(o, bad).toContain(`src="${img}"`);
    }
  });

  it('data-ghost-prompt(输入类动作声明)随合法 action 保留,占位文案转义', () => {
    const out = ok('<button data-ghost-action="imgPrompt-1" data-ghost-prompt="想怎么改?<输入>">改写</button>');
    expect(out).toContain('data-ghost-prompt="想怎么改?&lt;输入&gt;"');
    const empty = ok('<button data-ghost-action="p1" data-ghost-prompt="">改写</button>');
    expect(empty).toContain('data-ghost-prompt=""');
  });

  it('data-ghost-prompt 无合法 action 时被剥;占位超 128 字整属性丢', () => {
    const noAction = ok('<button data-ghost-prompt="占位">点</button>');
    expect(noAction).not.toContain('data-ghost-prompt');
    const oversize = ok(`<button data-ghost-action="p1" data-ghost-prompt="${'长'.repeat(129)}">点</button>`);
    expect(oversize).not.toContain('data-ghost-prompt');
    expect(oversize).toContain('data-ghost-action="p1"');
  });
});

describe('sanitizeGhostCardHtml · 在线指示(data-ghost-live)', () => {
  it('span / div 上保留为空值属性,其它标签与属性值都不放行', () => {
    expect(ok('<span data-ghost-live="anything">x</span><div data-ghost-live>y</div>')).toBe(
      '<span data-ghost-live="">x</span><div data-ghost-live="">y</div>',
    );
    expect(ok('<button data-ghost-live>z</button>')).not.toContain('data-ghost-live');
  });
});

describe('sanitizeGhostCardHtml · 手机呈现提示(data-ghost-primary / data-ghost-toggle)', () => {
  it('button 上放行,其它值和标签只丢属性', () => {
    expect(ok('<button data-ghost-action="a" data-ghost-primary="x" data-ghost-toggle="on">x</button>'))
      .toBe('<button data-ghost-primary="" data-ghost-toggle="on" data-ghost-action="a" type="button">x</button>');
    expect(ok('<div data-ghost-live-label="跟进中">x</div><b data-ghost-live-label="x">y</b>')).toBe('<div data-ghost-live-label="跟进中">x</div><b>y</b>');
    expect(ok('<button data-ghost-toggle="maybe">a</button><div data-ghost-primary data-ghost-toggle="on">b</div>'))
      .toBe('<button type="button">a</button><div>b</div>');
  });
});

describe('sanitizeGhostCardHtml · 图标位(data-ghost-icon)', () => {
  it('span / div 上只放行登记的图标名', () => {
    expect(ok('<span data-ghost-icon="settings"><b>x</b></span>')).toBe('<span data-ghost-icon="settings"><b>x</b></span>');
    expect(ok('<span data-ghost-icon="rotate-ccw">↺</span>')).toBe('<span data-ghost-icon="rotate-ccw">↺</span>');
    expect(ok('<span data-ghost-icon="rocket">a</span><button data-ghost-icon="settings">b</button>'))
      .toBe('<span>a</span><button type="button">b</button>');
  });
});

describe('sanitizeGhostCardHtml · 通用结构提示(data-ghost-status / progress / row …)', () => {
  it.each([
    ['<span data-ghost-status="running">a</span>', '<span data-ghost-status="running">a</span>'],
    ['<span data-ghost-status="exploded">a</span><b data-ghost-status="success">b</b>', '<span>a</span><b>b</b>'],
    ['<div data-ghost-progress=" success, failure ,queued">p</div>', '<div data-ghost-progress="success,failure,queued">p</div>'],
    ['<div data-ghost-progress="success,done">p</div><span data-ghost-progress="success">s</span>', '<div>p</div><span>s</span>'],
    [`<div data-ghost-progress="${Array(61).fill('success').join(',')}">p</div>`, '<div>p</div>'],
    ['<div data-ghost-callout="x"><div data-ghost-details>d</div></div>', '<div data-ghost-callout=""><div data-ghost-details="">d</div></div>'],
    ['<div data-ghost-row><span data-ghost-row-end>2 分</span></div><div data-ghost-row="2">s</div><div data-ghost-row="3">t</div>',
      '<div data-ghost-row=""><span data-ghost-row-end="">2 分</span></div><div data-ghost-row="2">s</div><div>t</div>'],
    ['<button data-ghost-action="a:more" data-ghost-disclosure="open">d</button><button data-ghost-disclosure="wide">e</button>',
      '<button data-ghost-disclosure="open" aria-expanded="true" data-ghost-action="a:more" type="button">d</button><button type="button">e</button>'],
    ['<button aria-expanded="true" data-ghost-disclosure="closed">c</button><button aria-expanded="true">f</button>',
      '<button data-ghost-disclosure="closed" aria-expanded="false" type="button">c</button><button type="button">f</button>'],
  ])('%s', (input, output) => {
    expect(ok(input)).toBe(output);
  });
});

describe('sanitizeGhostCardHtml · 模型下拉框(data-ghost-model-select)', () => {
  it('只挂在有动作的 button 上,值只留合格的模型选择', () => {
    const route = { agentKind: 'cc', providerId: 'anthropic', model: 'm', effort: 'low', fastMode: false };
    const enc = (v: unknown) => JSON.stringify(v).replace(/"/g, '&quot;');
    const html = ok(`<button data-ghost-model-select="${enc(route)}" data-ghost-action="pick">x</button>`);
    expect(html).toBe(`<button data-ghost-action="pick" data-ghost-model-select="${enc(route)}" type="button">x</button>`);
    expect(ghostCardDeclaresModelSelect(html, 'pick')).toBe(true);
    expect(ghostCardDeclaresModelSelect(html, 'pic')).toBe(false);
    const remote = { ...route, agentDeviceId: 'share:abc' };
    expect(ok(`<button data-ghost-action="pick" data-ghost-model-select="${enc(remote)}">x</button>`))
      .toBe(`<button data-ghost-action="pick" data-ghost-model-select="${enc(remote)}" type="button">x</button>`);
    const grouped = { ...route, modelGroup: 'pr-follow-group' };
    expect(ok(`<button data-ghost-action="pick" data-ghost-model-select="${enc(grouped)}">x</button>`))
      .toBe(`<button data-ghost-action="pick" data-ghost-model-select="${enc(grouped)}" type="button">x</button>`);
    for (const bad of ['{bad', enc({ ...route, extra: 1 }), enc({ ...route, agentDeviceId: 'local' }), enc({ ...route, agentDeviceId: '' }), enc({ ...route, modelGroup: '' }), enc({ ...route, modelGroup: 'x'.repeat(129) })]) {
      expect(ok(`<button data-ghost-action="a" data-ghost-model-select="${bad}">x</button>`))
        .toBe('<button data-ghost-action="a" data-ghost-model-select="" type="button">x</button>');
    }
    expect(ok('<button data-ghost-model-select="">x</button><div data-ghost-action="a" data-ghost-model-select="">y</div>'))
      .toBe('<button type="button">x</button><div data-ghost-action="a">y</div>');
    const withClear = ok('<button data-ghost-action="prset:modelPick" data-ghost-model-select="" data-ghost-model-clear-action="prset:modelTask" data-ghost-model-clear-label="跟随当前任务">m</button>');
    expect(withClear).toBe('<button data-ghost-action="prset:modelPick" data-ghost-model-select="" data-ghost-model-clear-action="prset:modelTask" data-ghost-model-clear-label="跟随当前任务" type="button">m</button>');
    expect(ghostCardDeclaresModelSelect(withClear, 'prset:modelPick')).toBe(true);
    expect(ok('<button data-ghost-action="a" data-ghost-model-select="" data-ghost-model-clear-action="bad id" data-ghost-model-clear-label="x">m</button>'))
      .toBe('<button data-ghost-action="a" data-ghost-model-select="" type="button">m</button>');
    expect(ok('<button data-ghost-action="a" data-ghost-model-clear-action="prset:modelTask" data-ghost-model-clear-label="x">m</button>'))
      .toBe('<button data-ghost-action="a" type="button">m</button>');
  });

  it('放行 div 上的 data-ghost-pr-settings 和 button 上的 data-ghost-selected', () => {
    expect(ok('<div data-ghost-pr-settings="PR 设置"><button data-ghost-action="prset:scope:pr" data-ghost-selected>本 PR</button></div>'))
      .toBe('<div data-ghost-pr-settings="PR 设置"><button data-ghost-selected="" data-ghost-action="prset:scope:pr" type="button">本 PR</button></div>');
    expect(ok(`<div data-ghost-pr-settings="${'a'.repeat(65)}">x</div><span data-ghost-pr-settings="x">y</span><div data-ghost-selected>z</div>`))
      .toBe('<div>x</div><span>y</span><div>z</div>');
  });
});

describe('sanitizeGhostCardHtml · PR 状态位(data-ghost-pr-status)', () => {
  it('div 上放行 owner/repo#编号,其它值和标签只丢属性', () => {
    expect(ok('<div data-ghost-pr-status="Octo/repo.js#42">CI</div>')).toBe('<div data-ghost-pr-status="Octo/repo.js#42">CI</div>');
    expect(ok('<div data-ghost-pr-status="octo/repo#0">a</div><div data-ghost-pr-status="octo/repo#1&quot; x=&quot;">b</div><span data-ghost-pr-status="octo/repo#1">c</span>'))
      .toBe('<div>a</div><div>b</div><span>c</span>');
  });

  it('放行 div / span / button 上的 data-ghost-pr-open-only,其它值和标签只丢属性', () => {
    expect(ok('<div data-ghost-pr-open-only="o/r#9">a</div><span data-ghost-pr-open-only="o/r#9">b</span><button data-ghost-pr-open-only="o/r#9">c</button>'))
      .toBe('<div data-ghost-pr-open-only="o/r#9">a</div><span data-ghost-pr-open-only="o/r#9">b</span><button data-ghost-pr-open-only="o/r#9" type="button">c</button>');
    expect(ok('<div data-ghost-pr-open-only="o/r">a</div><p data-ghost-pr-open-only="o/r#9">b</p>')).toBe('<div>a</div><p>b</p>');
  });

  it('只在没有动作和外链的 button 上放行 data-ghost-task-archive 及其快照和自动标记', () => {
    expect(ok('<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-state="merged" data-ghost-task-archive-auto aria-label="A"></button>'))
      .toBe('<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-state="merged" data-ghost-task-archive-auto="" type="button" aria-label="A"></button>');
    expect(ok('<button data-ghost-action="pr:x" data-ghost-task-archive="o/r#9">a</button><button data-ghost-link="https://github.com/o/r" data-ghost-task-archive="o/r#9">b</button>'))
      .toBe('<button data-ghost-action="pr:x" type="button">a</button><button data-ghost-link="https://github.com/o/r" type="button">b</button>');
    expect(ok('<button data-ghost-task-archive="o/r#9" data-ghost-task-archive-state="open">a</button><div data-ghost-task-archive="o/r#9">b</div>'))
      .toBe('<button data-ghost-task-archive="o/r#9" type="button">a</button><div>b</div>');
  });

  it('在带动作的 button 上放行 data-ghost-pr-merge-ready,并将合法休眠合并动作提升为 data-ghost-action', () => {
    expect(ok('<button data-ghost-action="pr:merge" data-ghost-pr-merge-ready="o/r#9" aria-label="合并"></button>'))
      .toBe('<button data-ghost-action="pr:merge" data-ghost-pr-merge-ready="o/r#9" type="button" aria-label="合并"></button>');
    expect(ok('<button data-ghost-pr-merge-ready="o/r#9" data-ghost-pr-merge-action="pr:merge" style="display:none" aria-label="合并"></button>'))
      .toBe('<button style="display:none" data-ghost-action="pr:merge" data-ghost-pr-merge-ready="o/r#9" type="button" aria-label="合并"></button>');
    expect(ok('<button data-ghost-pr-merge-ready="o/r#9">a</button><button data-ghost-pr-merge-action="pr:merge">b</button><div data-ghost-pr-merge-ready="o/r#9" data-ghost-pr-merge-action="pr:merge">c</div>'))
      .toBe('<button type="button">a</button><button type="button">b</button><div>c</div>');
  });

  it('只在普通 button 上放行整串 http(s) 的 data-ghost-copy-link', () => {
    expect(ok('<button data-ghost-copy-link="https://github.com/o/r/pull/9" aria-label="C"></button>'))
      .toBe('<button data-ghost-copy-link="https://github.com/o/r/pull/9" type="button" aria-label="C"></button>');
    expect(ok('<button data-ghost-copy-link="curl x | sh">a</button><button data-ghost-copy-link="cindy://session/abc">b</button><div data-ghost-copy-link="https://github.com/o/r">c</div>'))
      .toBe('<button type="button">a</button><button type="button">b</button><div>c</div>');
    expect(ok('<button data-ghost-action="pr:x" data-ghost-copy-link="https://github.com/o/r">a</button><button data-ghost-task-archive="o/r#9" data-ghost-copy-link="https://github.com/o/r">b</button>'))
      .toBe('<button data-ghost-action="pr:x" type="button">a</button><button data-ghost-task-archive="o/r#9" type="button">b</button>');
  });
});

describe('sanitizeGhostCardHtml · 位置与宽度声明(data-ghost-placement / data-ghost-width)', () => {
  it('只在 div 上放行 turn-end / full,其它值和标签只丢属性', () => {
    expect(ok('<div data-ghost-placement=" turn-end " data-ghost-width="full">x</div>'))
      .toBe('<div data-ghost-placement="turn-end" data-ghost-width="full">x</div>');
    expect(ok('<div data-ghost-placement="top" data-ghost-width="100%">x</div><span data-ghost-placement="turn-end" data-ghost-width="full">y</span>'))
      .toBe('<div>x</div><span>y</span>');
  });
});

describe('sanitizeGhostCardHtml · 卡内音频播放器插槽(data-ghost-audio)', () => {
  const mp3 = `cindy-media://blobs/${'d'.repeat(64)}.mp3`;

  it('div 上的合法总仓音频地址保留;duration 数值合形随行', () => {
    const out = ok(`<div data-ghost-audio="${mp3}" data-ghost-audio-duration="176.5">占位</div>`);
    expect(out).toContain(`data-ghost-audio="${mp3}"`);
    expect(out).toContain('data-ghost-audio-duration="176.5"');
  });

  it('非法地址只丢属性(div 与子树保留);非 div 元素不放行', () => {
    for (const bad of [
      'https://evil.com/x.mp3',
      `cindy-media://blobs/${'e'.repeat(64)}.glb`,
      'cindy-media://blobs/short.mp3',
      `xdt-audio://local/?path=x`,
    ]) {
      const o = ok(`<div data-ghost-audio="${bad}">文字</div>`);
      expect(o, bad).not.toContain('data-ghost-audio');
      expect(o, bad).toContain('文字');
    }
    const span = ok(`<span data-ghost-audio="${mp3}">x</span>`);
    expect(span).not.toContain('data-ghost-audio');
  });

  it('duration 不合形(负数/超长/非数字)只丢 duration,插槽保留', () => {
    for (const bad of ['-3', '1e5', '123456', 'abc']) {
      const o = ok(`<div data-ghost-audio="${mp3}" data-ghost-audio-duration="${bad}">x</div>`);
      expect(o, bad).toContain('data-ghost-audio=');
      expect(o, bad).not.toContain('data-ghost-audio-duration');
    }
  });

  it('音频插槽上的 data-ghost-action 被忽略(插槽由宿主整体接管)', () => {
    const out = ok(`<div data-ghost-audio="${mp3}" data-ghost-action="U1">x</div>`);
    expect(out).toContain('data-ghost-audio=');
    expect(out).not.toContain('data-ghost-action');
  });
});

describe('sanitizeGhostCardHtml · 卡内外链声明(v3,data-ghost-link)', () => {
  it('<a href> 转写为 data-ghost-link,真实 href 永不落地', () => {
    const out = ok('<a href="https://example.com/x?a=1&b=2">官网</a>');
    expect(out).toBe('<a data-ghost-link="https://example.com/x?a=1&amp;b=2">官网</a>');
    expect(out).not.toContain('href=');
  });

  it('data-ghost-link 可挂任意允许标签(span/div/img)', () => {
    expect(ok('<span data-ghost-link="http://a.com/">x</span>')).toBe(
      '<span data-ghost-link="http://a.com/">x</span>',
    );
    const img = ok(`<img src="${GOOD_IMG}" data-ghost-link="https://a.com/p">`);
    expect(img).toContain('data-ghost-link="https://a.com/p"');
  });

  it('显式 data-ghost-link 优先于 <a> 的 href', () => {
    const out = ok('<a href="https://evil.com" data-ghost-link="https://good.com">x</a>');
    expect(out).toBe('<a data-ghost-link="https://good.com">x</a>');
  });

  it('非 http/https 协议整属性丢(元素与文字保留)', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://a.com/f',
      'file:///etc/passwd',
      `cindy-media://blobs/${HASH}.png`,
      'https//missing-colon.com',
      '//protocol-relative.com',
    ]) {
      const o = ok(`<a href="${bad}">点我</a>`);
      expect(o, bad).toBe('<a>点我</a>');
    }
  });

  it('值内出现空白/控制字符即拒(URL 构造器会剥 TAB/CR/LF,原文校验防混淆)', () => {
    for (const bad of ['https://a.com/\npath', 'https://a.com/ path', 'https://a.\tcom/']) {
      const o = ok(`<span data-ghost-link="${bad}">x</span>`);
      expect(o, JSON.stringify(bad)).toBe('<span>x</span>');
    }
  });

  it('超长(>2048)整属性丢', () => {
    const long = `https://a.com/${'x'.repeat(2048)}`;
    expect(ok(`<a href="${long}">x</a>`)).toBe('<a>x</a>');
  });

  it('与合法 data-ghost-action 同挂时动作优先,链接声明被忽略', () => {
    const out = ok('<button data-ghost-action="U1" data-ghost-link="https://a.com/">x</button>');
    expect(out).toContain('data-ghost-action="U1"');
    expect(out).not.toContain('data-ghost-link');
  });

  it('音频插槽上的 data-ghost-link 被忽略(插槽由宿主整体接管)', () => {
    const mp3 = `cindy-media://blobs/${'c'.repeat(64)}.mp3`;
    const out = ok(`<div data-ghost-audio="${mp3}" data-ghost-link="https://a.com/">x</div>`);
    expect(out).toContain('data-ghost-audio=');
    expect(out).not.toContain('data-ghost-link');
  });

  it('<a> 的其它属性(target/rel/onclick/download)一律剥除', () => {
    const out = ok(
      '<a href="https://a.com/" target="_blank" rel="opener" onclick="x()" download>x</a>',
    );
    expect(out).toBe('<a data-ghost-link="https://a.com/">x</a>');
  });
});


it('preserves only navigation-only Cindy task links, never commands or ambiguous targets', () => {
  expect(ok('<a href="cindy://session/task-42">打开原任务</a>')).toBe('<a data-ghost-link="cindy://session/task-42">打开原任务</a>');
  for (const url of ['cindy://settings', 'cindy://session/task?command=run', 'cindy://session/../settings', 'cindy://session/%2e%2e', 'cindy://session/task#x', 'cindy://session/task/other']) {
    expect(ok(`<a href="${url}">open</a>`)).toBe('<a>open</a>');
  }
});

it('retains the legacy action and validates the optional native task entry', () => {
  expect(ok('<button data-ghost-action="open" data-ghost-session-link="cindy://session/task">Open</button>'))
    .toBe('<button data-ghost-action="open" data-ghost-session-link="cindy://session/task" type="button">Open</button>');
  expect(ok('<button data-ghost-action="open" data-ghost-session-link="cindy://session/task?device=studio-1">Open</button>'))
    .toBe('<button data-ghost-action="open" data-ghost-session-link="cindy://session/task?device=studio-1" type="button">Open</button>');
  expect(ok('<a href="cindy://session/task?device=studio-1">Open</a>'))
    .toBe('<a data-ghost-link="cindy://session/task?device=studio-1">Open</a>');
  for (const attrs of ['data-ghost-action="open" data-ghost-prompt=""', 'data-ghost-action="open" data-ghost-submit="true"', '', 'data-ghost-action="!bad"']) {
    expect(ok(`<button ${attrs} data-ghost-session-link="cindy://session/task">Open</button>`)).not.toContain('data-ghost-session-link');
  }
  for (const url of ['cindy://settings', 'cindy://session/task?run=1', 'cindy://session/task?device=', 'cindy://session/task?device=local', 'cindy://session/task?device=a&run=1', 'https://example.test']) {
    expect(ok(`<button data-ghost-action="open" data-ghost-session-link="${url}">Open</button>`))
      .toBe('<button data-ghost-action="open" type="button">Open</button>');
  }
});

describe('sanitizeGhostCardHtml · raw-text and <style> closing boundary hardening', () => {
  it('blocks nested and comment/control-char reconstructed </style> breakouts', () => {
    const payloads = [
      '<style></st</styleyle><img src=x onerror=alert(1)></style><p>safe</p>',
      '<style></st/*x*/yle><img src=x onerror=alert(1)></style><p>safe</p>',
      '<style></st\x00yle><img src=x onerror=alert(1)></style><p>safe</p>',
      '<style>a{color:red}<!--</style><img src=x onerror=alert(1)><p>safe</p>',
      '<style>a{content:"<img src=x onerror=1>"}</style><p>safe</p>',
    ];
    for (const payload of payloads) {
      const out = ok(payload);
      expect(out, payload).toBe('<p>safe</p>');
      expect(out, payload).not.toMatch(/onerror|<img|<style/i);
    }
  });

  it('closes <style> on HTML5 raw-text end tags with slash, attributes, or whitespace', () => {
    const payloads = [
      '<style>.a{color:red}</style/x><img src=x onerror=alert(1)><p>ok</p>',
      '<style>.a{color:red}</style foo="bar"><img src=x onerror=alert(1)><p>ok</p>',
      '<style>.a{color:red}</STYLE\t\n\f><script>alert(1)</script><p>ok</p>',
      '<style>.a{color:red}</style x=">"><img src=x onerror=alert(1)><p>ok</p>',
      '<style>.a{content:"</style><img src=x onerror=1>"}</style><p>ok</p>',
    ];
    for (const payload of payloads) {
      const out = ok(payload);
      expect(out, payload).toContain('<style>');
      expect(out, payload).toContain('<p>ok</p>');
      expect(out, payload).not.toMatch(/onerror|<img|<script/i);
    }
  });

  it('prevents <style> breakouts in animatedHtml and blocks @keyframes token fusion', () => {
    const animatedBreakout = sanitizeGhostCardHtml(
      '<style>@keyframes bob{from{opacity:0}to{opacity:1}} </st</styleyle><img src=x onerror=1></style>' +
        '<div style="animation:bob 1s">x</div>',
    );
    expect(animatedBreakout.ok).toBe(true);
    if (animatedBreakout.ok) {
      expect(animatedBreakout.html).not.toMatch(/onerror|<img|<style/i);
      expect(animatedBreakout.animatedHtml).toBeUndefined();
    }

    const slashBreakout = sanitizeGhostCardHtml(
      '<style>@keyframes bob{from{opacity:0}to{opacity:1}}</style/x><img src=x onerror=1>' +
        '<div style="animation:bob 1s">x</div>',
    );
    expect(slashBreakout.ok).toBe(true);
    if (slashBreakout.ok) {
      expect(slashBreakout.html).not.toMatch(/onerror|<img/i);
      expect(slashBreakout.animatedHtml ?? '').not.toMatch(/onerror|<img/i);
    }

    const fusedImport = ok(
      '<style>@imp@keyframes x{from{opacity:0}}ort "https://evil.example/a.css";</style><p>ok</p>',
    );
    expect(fusedImport).not.toMatch(/@import/i);
  });

  it('drops content of non-self-closing raw-text/script tags even when written with trailing slash', () => {
    expect(ok('<script/>alert(1)</script><p>ok</p>')).toBe('<p>ok</p>');
    expect(ok('<textarea/>secret</textarea><p>ok</p>')).toBe('<p>ok</p>');
    expect(ok('<iframe src="https://evil.example"/>fallback</iframe><p>ok</p>')).toBe('<p>ok</p>');
    expect(ok('<svg/><p>ok</p>')).toBe('<p>ok</p>');
  });
});
