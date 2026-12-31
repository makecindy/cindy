import vm from 'node:vm';

import { SsrFBlockedError } from '@cindy/browser-control-runtime/ssrf-runtime';
import { describe, expect, it } from 'vitest';

import { fetchWebPage, htmlToText, WEB_FETCH_PAGE_CHARS, type GuardedFetch } from '../webFetch';

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? '').join('');
}

function fakeFetch(routes: Record<string, () => Response>): { fetch: GuardedFetch; hops: string[]; released: number } {
  const state = { hops: [] as string[], released: 0 };
  const fetch: GuardedFetch = async (url) => {
    state.hops.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected ${url}`);
    return { response: route(), release: async () => { state.released += 1; } };
  };
  return { fetch, get hops() { return state.hops; }, get released() { return state.released; } };
}

const html = (body: string, headers: Record<string, string> = {}) => () => new Response(body, {
  headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
});

describe('htmlToText', () => {
  it('keeps headings, links, lists and code blocks and drops scripts, styles and markup', () => {
    const { title, text: out } = htmlToText([
      '<html><head><title>Guide &amp; Notes</title><style>p{color:red}</style></head><body>',
      '<script>alert(1)</script><!-- note -->',
      '<h1>Install</h1><p>Run   the\n installer from <a href="/download?a=1&amp;b=2">the site</a>.</p>',
      '<ul><li>One</li><li>Two &lt;b&gt;</li></ul>',
      '<pre><code>npm  install\n  cindy</code></pre>',
      '<p>Bad <a href="javascript:alert(1)">link</a> and <a href="#top">anchor</a>; caf&eacute;&nbsp;&#x263A; &Uuml;ber &AMP; &#1;</p>',
      '<p>Unclosed <a href="https://x.example/">tail',
      '</body></html>',
    ].join(''), new URL('https://docs.example.com/guide/'));
    expect(title).toBe('Guide & Notes');
    expect(out).toContain('# Install');
    expect(out).toContain('Run the installer from [the site](https://docs.example.com/download?a=1&b=2).');
    expect(out).toContain('- One\n- Two <b>');
    expect(out).toContain('```\nnpm  install\n  cindy\n```');
    expect(out).toContain('Bad link and anchor; café ☺ Über &');
    expect(out).toContain('Unclosed tail');
    expect(out).not.toMatch(/alert|color:red|note|x\.example|[\u0001-\u0004]/);
  });

  it('keeps the layout of tables, line breaks, images, nested markup and preformatted text', () => {
    const { title, text: out } = htmlToText([
      '<!doctype html><html><head><meta charset="utf-8"><title>价格 <!-- 2026 --> 表</title></head><body>',
      '<h2 class="t">价格</h2><table><tr><th>项</th><th>价</th></tr><tr><td>甲</td><td>&yen;5</td></tr></table>',
      '<p>第一行<br>第二行<br/>a &lt; b</p><hr><blockquote><b>粗</b><i>斜</i></blockquote>',
      '<p><img src="x.png" alt="图 &amp; 注"><img src="y.png"><A HREF=\'/z\'><img alt=logo></A></p>',
      '<pre class="c">\n\n  <span>if</span> (a &lt; b)<br>    go();   \n\n</pre>',
      '<details-menu>菜单</details-menu><svg><title>icon</title><path d="M0"/></svg><p>尾</p>',
    ].join('\n'), new URL('https://docs.example.com/guide/'));
    expect(title).toBe('价格 表');
    expect(out).toBe([
      '## 价格', '', '项 | 价 |', '', '甲 | ¥5 |', '', '第一行', '第二行', 'a < b', '', '---', '', '粗斜', '',
      '[image: 图 & 注] [[image: logo]](https://docs.example.com/z)', '', '```', '  if (a < b)', '    go();', '```', '', '菜单', '', '尾',
    ].join('\n'));
  });

  it('ends comments and scripts where a browser does', () => {
    const page = (inner: string) => htmlToText(`<p>before</p>${inner}<p>after</p>`).text;
    for (const inner of [
      '<!-- <script> secret -->',
      '<!-->',
      '<!-- secret --!>',
      '<script>const open = "<!-- secret";</script>',
      '<script><!--\nwrite("<script>secret</script>");\n//--></script>',
      '<style><!-- .secret {}</style>',
      '<svg><!-- </svg> --><text>secret</text></svg>',
      '<script>secret</script\n>',
    ]) {
      expect(page(inner)).toMatch(/^before\s+after$/);
    }
    expect(htmlToText('<title>The <script> tag</title><p>after</p>')).toEqual({ title: 'The tag', text: 'after' });
  });

  it('reads complete attributes before looking for hidden elements', () => {
    for (const attributes of [
      'title="The <script> tag"',
      "title='a > b <!-- <style>'",
      'id=x data-example=<template',
      'id=abc"def',
      'title="unfinished',
    ]) {
      expect(htmlToText(`<div ${attributes}>Article</div><p>Tail</p>`).text).toBe('Article\n\nTail');
    }
    expect(htmlToText('<a href="#<b>section</b>">Section</a>').text).toBe('Section');
    expect(htmlToText('<p>Use &lt;script&gt; here</p>').text).toBe('Use <script> here');
  });

  it('tracks nested templates without interpreting text children as markup', () => {
    for (const name of ['script', 'style', 'textarea', 'title', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes']) {
      const child = `<${name}>const open = "<!--";</${name}>`;
      expect(htmlToText(`<template>${child}</template><p>Article</p>`).text).toBe('Article');
      expect(htmlToText(`<template><template>${child}</template>hidden</template>Tail`).text).toBe('Tail');
    }
    expect(htmlToText('<textarea><script> example</textarea><p>Tail</p>').text).toBe('<script> example\nTail');
    expect(htmlToText('<template><script>"</template>"</script>hidden</template>Tail').text).toBe('Tail');
  });

  it('treats HTML noframes contents as raw text', () => {
    expect(htmlToText('<noframes><script>example</noframes><p>Article</p>').text).toBe('<script>example\nArticle');
    expect(htmlToText('<template><noframes><script>example</noframes></template><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<noframes><script>hidden</script>Article</noframes>', undefined, true).text).toBe('Article');
  });

  it('skips XHTML processing instructions before the root and inside the body', () => {
    const page = '<html><head><title>Guide</title></head><body><p>Article</p></body></html>';
    const instruction = '<?note <script> ?>';
    const expected = { title: 'Guide', text: 'Article' };
    expect(htmlToText(instruction + page, undefined, true)).toEqual(expected);
    expect(htmlToText(page.replace('<body>', '<body>' + instruction), undefined, true)).toEqual(expected);
    expect(htmlToText('<?xml version="1.0"?>' + page, undefined, true)).toEqual(expected);
  });

  it('skips quoted identifiers and the internal subset of an XHTML doctype', () => {
    const doctype = [
      '<!DOCTYPE html SYSTEM "a>b" [',
      '<!-- ]> --><?note ]> ?>',
      '<!ENTITY sample "]> <script>">',
      "<!ENTITY other '<style>'>",
      ']>',
    ].join('');
    const page = '<html><head><title>Guide</title></head><body>Article</body></html>';
    expect(htmlToText(doctype + page, undefined, true)).toEqual({ title: 'Guide', text: 'Article' });
    expect(htmlToText('<!DOCTYPE html SYSTEM "a>b<script>"><p>Article</p>', undefined, true).text).toBe('Article');
  });

  it('ends HTML bogus comments and doctypes at the first greater-than sign', () => {
    expect(htmlToText('<?php echo "<script>" ?>正文').text).toBe('" ?>正文');
    expect(htmlToText('<!foo <script>>正文').text).toBe('>正文');
    expect(htmlToText('</ <script>>正文').text).toBe('>正文');
    expect(htmlToText('<!DOCTYPE html SYSTEM "a>b">正文').text).toBe('b">正文');
  });

  it('keeps declarations separate from raw text and hidden elements', () => {
    expect(htmlToText('<script>if (a <? b) {}</script>正文').text).toBe('正文');
    expect(htmlToText('<style>body::before { content: "<!" }</style>正文').text).toBe('正文');
    for (const prefix of ['<?note>', '<!note>', '</ ?>']) {
      const hidden = '<script>secret</script><style>secret</style><template>secret</template>';
      expect(htmlToText(prefix + hidden + '正文').text).toBe('正文');
    }
    expect(htmlToText('<template><?note </template> ?>secret</template>正文', undefined, true).text).toBe('正文');
  });

  it('stops at EOF for unfinished declarations and instructions', () => {
    for (const tail of ['<?note', '<!unknown', '</ ']) {
      expect(htmlToText('Before' + tail).text).toBe('Before');
    }
    for (const tail of ['<?note >secret', '<!DOCTYPE html [<!ENTITY x "secret">', '<!DOCTYPE html SYSTEM "secret>']) {
      expect(htmlToText('Before' + tail, undefined, true).text).toBe('Before');
    }
  });

  it('respects CDATA and self-closing elements throughout XHTML', () => {
    const script = '<script><![CDATA[const s = "<!--<script>";]]></script>';
    expect(htmlToText(`${script}<p>Article</p>`, undefined, true).text).toBe('Article');
    const nested = '<template><script/><style><![CDATA[</template>]]></style></template>';
    expect(htmlToText(`${nested}Article<script/>Tail<script>hidden</script>`, undefined, true).text).toBe('ArticleTail');
  });

  it('uses XML comment endings only in XHTML pages', () => {
    for (const comment of ['<!--> <script> -->', '<!---> <script> -->', '<!-- --!> <script> -->']) {
      expect(htmlToText(`${comment}<p>Article</p>`, undefined, true).text).toBe('Article');
    }
    for (const tail of ['<!--> secret', '<!---> secret', '<!-- secret --!> tail']) {
      expect(htmlToText(`Before${tail}`, undefined, true).text).toBe('Before');
    }
    expect(htmlToText('Before<!--> secret').text).toBe('Before secret');
    expect(htmlToText('Before<!---> secret').text).toBe('Before secret');
    expect(htmlToText('Before<!-- secret --!> tail').text).toBe('Before tail');
  });

  it('uses HTML text rules at SVG and MathML integration points', () => {
    const script = '<script>const s = "<!--";</script>';
    for (const [root, child] of [
      ['svg', 'foreignObject'], ['svg', 'desc'], ['svg', 'title'],
      ['math', 'mtext'], ['math', 'mi'], ['math', 'annotation-xml encoding="text/html"'],
    ]) {
      const html = `<${root}><${child}>${script}</${child.split(' ')[0]}></${root}><p>Article</p>`;
      expect(htmlToText(html).text).toBe('Article');
    }
    const nested = '<svg><foreignObject><svg><script/></svg></foreignObject><![CDATA[<!--]]></svg>';
    expect(htmlToText(`${nested}<p>Article</p>`).text).toBe('Article');
  });

  it('tracks HTML descendants inside SVG and MathML HTML integration points', () => {
    for (const page of [
      '<svg><desc><desc></desc><textarea><!--</textarea></desc></svg><p>Article</p>',
      '<svg><foreignObject><foreignObject></foreignObject><textarea><!--</textarea></foreignObject></svg><p>Article</p>',
      '<svg><desc><span><desc></desc><textarea><!--</textarea></span></desc></svg><p>Article</p>',
      '<svg><desc><canvas><desc></desc><textarea><!--</textarea></canvas></desc></svg><p>Article</p>',
      '<svg><desc><p><button><desc>x</p></desc><textarea><!--</textarea></button></p></desc></svg><p>Article</p>',
      '<math><annotation-xml encoding="text/html"><annotation-xml></annotation-xml><textarea><!--</textarea></annotation-xml></math><p>Article</p>',
    ]) {
      expect(htmlToText(page).text).toBe('Article');
    }
  });

  it('keeps the paragraph after a CDATA declaration at an HTML integration point', () => {
    const page = '<svg><foreignObject><![CDATA[<!--]]></foreignObject></svg><p>Article</p>';
    expect(htmlToText(page).text).toBe('Article');
    expect(htmlToText('<math><mtext><![CDATA[<!--]]></mtext></math>Tail').text).toBe('Tail');
  });

  it('ends a CDATA-like comment at the first greater-than sign in HTML', () => {
    const page = '<svg><foreignObject><p><![CDATA[<!--]]></p></foreignObject></svg><p>Article</p>';
    expect(htmlToText(page).text).toBe('Article');
    expect(htmlToText('<p><![CDATA[<!-->Article</p>').text).toBe('Article');
    expect(htmlToText('<p><![CDATA[a > b]]></p>', undefined, true).text).toBe('a > b');
  });

  it('keeps trailing slashes in unquoted attribute values', () => {
    const page = '<svg><foreignObject data-x=y/><script>const s="<!--";</script></foreignObject></svg><p>Article</p>';
    expect(htmlToText(page).text).toBe('Article');
    expect(htmlToText('<svg x=y/><text>hidden</text></svg>Tail').text).toBe('Tail');
  });

  it('recognizes self-closing flags outside attribute values in HTML and XHTML', () => {
    for (const tag of ['<svg/>', '<svg />', '<svg x=y />', '<svg x="y"/>', "<svg x='y'/>"]) {
      expect(htmlToText(`${tag}<script>"<!--"</script>Tail`).text).toBe('Tail');
    }
    expect(htmlToText('<svg><foreignObject x="y"/><script/></svg>Tail').text).toBe('Tail');
    for (const tag of ['<script/>', '<script />', '<script src="x/"/>', "<script src='x/' />"]) {
      expect(htmlToText(`${tag}Tail`, undefined, true).text).toBe('Tail');
    }
  });

  it('inherits the surrounding foreign namespace outside integration points', () => {
    const section = '<![CDATA[> <!--]]>';
    expect(htmlToText(`<svg><math><mi>${section}</mi></math></svg>Tail`).text).toBe('Tail');
    expect(htmlToText(`<math><svg><desc>${section}</desc></svg></math>Tail`).text).toBe('Tail');
  });

  it('bounds unfinished comment markers inside a closed foreign script', () => {
    const page = '<svg><math><mtext><script>let x="<!--"</script></mtext></math></svg><p>Article</p>';
    expect(htmlToText(page).text).toBe('Article');
    expect(htmlToText('Before<svg><script><!-- secret').text).toBe('Before');
    expect(htmlToText('<svg><script><!-- </script></svg>secret --></script></svg>Tail').text).toBe('Tail');
  });

  it('keeps MathML children in foreign content at text integration points', () => {
    for (const child of ['mglyph', 'malignmark']) {
      const page = `<math><mi><${child}><script/></${child}></mi></math><p>Article</p>`;
      expect(htmlToText(page).text).toBe('Article');
      expect(htmlToText(`<math><mtext><${child}/><script>"<!--"</script></mtext></math>Tail`).text).toBe('Tail');
    }
  });

  it('reads annotation-xml encoding from actual attributes only', () => {
    for (const attributes of [
      'title=" encoding=\'text/html\'"',
      'title=foo/encoding="text/html"',
      '=encoding="text/html"',
      'encoding="text/plain" encoding="text/html"',
    ]) {
      const page = `<math><annotation-xml ${attributes}><script/></annotation-xml></math><p>Article</p>`;
      expect(htmlToText(page).text).toBe('Article');
    }
    for (const attributes of [
      'x="y"encoding="text/html"',
      'encoding="text&#x2f;html"',
      'encoding="text/html" encoding="text/plain"',
    ]) {
      const page = `<math><annotation-xml ${attributes}><script>const s = "<!--";</script></annotation-xml></math><p>Article</p>`;
      expect(htmlToText(page).text).toBe('Article');
    }
  });

  it('decodes annotation-xml encoding with HTML attribute character references', () => {
    for (const encoding of [
      'text&sol;html',
      'application&sol;xhtml&plus;xml',
      'text&#47html',
      'text&#x2fhtml',
      'text&#0000000047;html',
      'text&#X0000002F;html',
      'text&sol;ht&#x6d;l',
    ]) {
      const page = `<math><annotation-xml encoding="${encoding}"><textarea><!--</textarea></annotation-xml></math><p>Article</p>`;
      expect(htmlToText(page).text).toBe('Article');
    }
    for (const encoding of [
      'text&Sol;html',
      'text&solhtml',
      'application&sol;xhtml&plusxml',
      'text&#0;/html',
      'text&#1;/html',
      'text&#38;sol;html',
    ]) {
      const page = `<math><annotation-xml encoding="${encoding}"><script/></annotation-xml></math><p>Article</p>`;
      expect(htmlToText(page).text).toBe('Article');
    }
  });

  it('switches to SVG directly under MathML annotation-xml', () => {
    const svg = '<svg><foreignObject><textarea><!--</textarea></foreignObject></svg>';
    for (const inner of [svg, `<mrow></mrow>${svg}`, `<mrow/>${svg}`, '<svg/><script/>']) {
      expect(htmlToText(`<math><annotation-xml>${inner}</annotation-xml></math><p>Article</p>`).text).toBe('Article');
    }
    expect(htmlToText('<math><annotation-xml><svg><p>Article</p>').text).toBe('Article');
  });

  it('applies MathML direct-child exceptions only when the current node matches', () => {
    for (const child of ['mglyph', 'malignmark']) {
      expect(htmlToText(`<math><mtext><span><${child}><textarea><!--</textarea></${child}></span></mtext></math><p>Article</p>`).text).toBe('Article');
    }
    expect(htmlToText('<math><mtext><span><canvas>hidden</canvas><mglyph><textarea><!--</textarea></mglyph></span></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><svg><span><mglyph><textarea><!--</textarea></mglyph></span></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><img src=x><mglyph><script/></mglyph></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><span>x</span><mglyph><script/></mglyph></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><p>a<p>b</p><mglyph><script/></mglyph></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><mtext>inner</mtext><script>const s = "<!--";</script></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><annotation-xml><mrow><svg><foreignObject><script/></foreignObject></svg></mrow></annotation-xml></math><p>Article</p>').text).toBe('Article');
  });

  it('pops inline descendants when implicitly closing paragraphs in button scope', () => {
    for (const body of [
      '<p><span>a<p>b</p>',
      '<p><span><b>a</b><div>b</div>',
      '<p><span>a<hr>',
      '<p><span>a<ul><li>b</li></ul>',
      '<p><span>a<xmp>b</xmp>',
    ]) {
      expect(htmlToText(`<math><mtext>${body}<mglyph><script/></mglyph></mtext></math><p>Article</p>`).text).toBe('Article');
    }
    expect(htmlToText('<math><mtext><p><button><div>b</div><mglyph><textarea><!--</textarea></mglyph></button></p></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><p><button>x</p><mglyph><textarea><!--</textarea></mglyph></button></p></mtext></math><p>Article</p>').text).toBe('Article');
  });

  it('tracks foreign ancestors when closing misnested integration points', () => {
    for (const page of [
      '<math><mrow><mtext></mrow><script/></math><p>Article</p>',
      '<math><mrow><mtext><span>a</span></mrow><script/></math><p>Article</p>',
      '<math><mrow><script>x</mrow><script/></math><p>Article</p>',
      '<svg><g><foreignObject></g><script/></svg><p>Article</p>',
      '<svg><g><foreignObject><template>secret</g>still</template></foreignObject></g></svg><p>Article</p>',
      '<math><mrow><mtext><mrow></mrow><textarea><!--</textarea></mtext></mrow></math><p>Article</p>',
    ]) {
      expect(htmlToText(page).text).toBe('Article');
    }
  });

  it('implicitly closes headings and list items inside HTML integration points', () => {
    for (const body of [
      '<h1>a<h2>b</h2>',
      '<h1>a<h2>b</h1>',
      '<li><span>a<li>b</li>',
      '<dd><span>a<dt>b</dt>',
    ]) {
      expect(htmlToText(`<math><mtext>${body}<mglyph><script/></mglyph></mtext></math><p>Article</p>`).text).toBe('Article');
    }
    expect(htmlToText('<math><mtext><h1><table><tr><td>a</h2><mglyph><textarea><!--</textarea></mglyph></td></tr></table></h1></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><li><ul><li>a</li></ul><mglyph><textarea><!--</textarea></mglyph></li></mtext></math><p>Article</p>').text).toBe('Article');
  });

  it('implicitly closes in-scope buttons, anchors, nobr and options inside HTML integration points', () => {
    for (const body of [
      '<button>a<button>b</button>',
      '<button><span>a<button>b</button>',
      '<a href="x">a<a href="y">b</a>',
      '<a href="x"><span>a<a href="y">b</a>',
      '<nobr>a<nobr>b</nobr>',
      '<nobr><span>a<nobr>b</nobr>',
      '<option>a<option>b</option>',
    ]) {
      expect(htmlToText(`<math><mtext>${body}<mglyph><script/></mglyph></mtext></math><p>Article</p>`).text).toBe('Article');
    }
    expect(htmlToText('<math><mtext><button><table><tr><td><button>b</button><mglyph><textarea><!--</textarea></mglyph></td></tr></table></button></mtext></math><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<math><mtext><a href="x"><table><tr><td><a href="y">b</a><mglyph><textarea><!--</textarea></mglyph></td></tr></table></a></mtext></math><p>Article</p>').text).toBe('Article');
  });

  it('leaves foreign content only for font tags with presentation attributes', () => {
    for (const attributes of ['color=red', 'FACE="serif"', 'size', "id='x' size=3"]) {
      const page = `<svg><font ${attributes}><textarea><!--</textarea></font></svg><p>Article</p>`;
      expect(htmlToText(page).text).toBe('<!--\nArticle');
    }
    for (const attributes of ['data-color=red', 'title="a size=3"', 'id=face']) {
      expect(htmlToText(`<svg><font ${attributes}>hidden</font></svg>Tail`).text).toBe('Tail');
    }
  });

  it('keeps HTML plaintext literal through the end of the page', () => {
    const example = 'Example: <script>function foo() {} Article';
    expect(htmlToText('<plaintext>' + example).text).toBe(example);
    const literal = '<script>Article</script></plaintext><!-- note -->&amp;';
    expect(htmlToText('<PLAINTEXT>' + literal).text).toBe(literal);
    expect(htmlToText('<plaintext><script>hidden</script>Tail</plaintext>', undefined, true).text).toBe('Tail');
    expect(htmlToText('<template><plaintext>hidden').text).toBe('');
  });

  it('forgets descendant openings when their hidden parent closes', () => {
    const page = '<object><canvas>fallback</object><p>Article</p></canvas><p>Tail</p>';
    expect(htmlToText(page).text).toBe('Article\n\nTail');
    expect(htmlToText('<svg><template>fallback</svg><p>Article</p>').text).toBe('Article');
    expect(htmlToText('<template><object><template></object>hidden</template>Tail').text).toBe('Tail');
    expect(htmlToText('<canvas><math></canvas></math><script>"<!--"</script>Tail').text).toBe('Tail');
  });

  it('returns to HTML at a paragraph outside a nested foreign root', () => {
    for (const name of ['svg', 'math']) {
      const page = `<${name}><canvas><${name}></${name}><p>Article</p></canvas><p>Tail</p>`;
      expect(htmlToText(page).text).toBe('Article\n\nTail');
      expect(htmlToText(page, undefined, true).text).toBe('Tail');
    }
    expect(htmlToText('<template><svg><p>hidden</p></template>Tail').text).toBe('Tail');
  });

  it('only treats ASCII whitespace as a tag separator', () => {
    for (const space of ['\u00a0', '\u2003', '\u000b']) {
      expect(htmlToText(`<script>const s = "<!--<script${space}>";</script><p>Article</p>`).text).toBe('Article');
      expect(htmlToText(`<script>"</script${space}>" hidden</script>Tail`).text).toBe('Tail');
      expect(htmlToText(`<head${space}>Article</head>`).text).toBe('Article');
      expect(htmlToText(`<style>body{content:"</style${space}>"}</style>Tail`).text).toBe('Tail');
    }
  });

  it('keeps unfinished scripts, styles, templates and comments out of the text', () => {
    for (const open of ['<script>', '<script src="x">', '<style>', '<template>', '<!--', '<SCRIPT\n']) {
      expect(htmlToText(`<p>before</p>${open} secret <b>secret</b>`).text).toBe('before');
    }
    expect(htmlToText('<svg-icon></svg-icon><template-list>shown</template-list><svg>shown').text).toBe('shownshown');
  });

  it('drops reserved marker characters from the page', () => {
    expect(htmlToText('<pre>code</pre><p>a\u00040\u0004b \u0001c\u0002d\u0003</p>').text).toBe('```\ncode\n```\n\na0b cd');
  });

  it('converts large malformed pages without stalling', () => {
    const size = 512 * 1024;
    const fill = (part: string) => part.repeat(Math.ceil(size / part.length));
    const names = ['script', 'style', 'template', 'svg', 'title', 'head', 'pre', 'a', 'h1', 'li', 'hr', 'td', 'div', 'img'];
    const pages = [
      ...['<', '<!--', ...names.map((name) => `<${name}`), ...names.map((name) => `<${name}>`), ...names.map((name) => `</${name} `)].map(fill),
      `${fill('<p')}<a>`,
      `<pre>${fill(' ')}x</pre>`,
      fill('<a href="http://[&lt;">'),
      fill('<svg><foreignObject><template></svg></template>'),
      fill('<object><canvas></object></canvas>'),
      fill('<svg></canvas>'),
      fill('<math><mi><mglyph><script/></mglyph></mi></math>'),
      fill('<math><annotation-xml title=" encoding=\'text/html\'"><script/></annotation-xml></math>'),
      fill('<math><annotation-xml><svg><foreignObject><textarea><!--</textarea></foreignObject></svg></annotation-xml></math>'),
      fill('<math><mtext><span><mglyph><textarea><!--</textarea></mglyph></span></mtext></math>'),
      '<math><mtext>' + '<span>'.repeat(40_000) + '</x>'.repeat(60_000),
      '<math><annotation-xml encoding="text&#' + '0'.repeat(200_000) + '47;html"><textarea><!--</textarea></annotation-xml></math>',
      fill('<math><mtext><p><span>a<p>b</p><mglyph><script/></mglyph></mtext></math>'),
      '<math><mtext><p><button>' + '<div>'.repeat(80_000),
      fill('<svg><desc><desc></desc><textarea><!--</textarea></desc></svg>'),
      '<svg><desc>' + '<desc>'.repeat(40_000) + '</x>'.repeat(60_000),
      fill('<math><mrow><mtext></mrow><script/></math>'),
      fill('<math><mtext><h1>a<h2>b</h2><mglyph><script/></mglyph></mtext></math>'),
      fill('<noframes><script>example</noframes>'),
      fill('<math><mtext><button>a<button>b</button><mglyph><script/></mglyph></mtext></math>'),
      '<svg>' + '<g>'.repeat(60_000) + '</x>'.repeat(60_000),
      fill('<svg><font color=red><textarea><!--</textarea>'),
      '<plaintext>' + fill('<script>&amp;'),
      fill('<svg><foreignObject data-x=y/><![CDATA[<!--]]></foreignObject></svg>'),
      fill('<![CDATA['),
      ...['<?', '<!', '</ '].flatMap((part) => [fill(part), fill(part) + '>']),
      fill('<svg><script>"<!--"</script></svg>'),
      fill('<div title="a > b">'),
      fill('<div title="unfinished>'),
      fill('<template><template><script>ok</script></template></template>'),
      fill('\u0001'),
      `<pre>${fill('x')}</pre>${fill('\u00040\u0004')}`,
      fill(`<a href="//${Array.from({ length: 5_000 }, (_, index) => String.fromCharCode(0x4e00 + index)).join('')}/">x</a>`),
    ];
    const longBase = new URL(`https://example.com/${'d/'.repeat(8_000)}`);
    const run = () => {
      for (const page of pages) htmlToText(page);
      htmlToText(fill('<?'), undefined, true);
      htmlToText(fill('<?') + '?>', undefined, true);
      htmlToText(fill('<!-->'), undefined, true);
      htmlToText(fill('<!--> <script> -->'), undefined, true);
      return htmlToText(fill('<a href=x>x</a>'), longBase).text.length;
    };
    expect(vm.runInNewContext('run()', { run }, { timeout: 15_000 })).toBeLessThan(40 * 1024 * 1024);
  }, 30_000);
});

describe('fetchWebPage', () => {
  it('upgrades http, follows redirects on the same site and returns the page text', async () => {
    const fake = fakeFetch({
      'https://example.com/a': () => new Response(null, { status: 301, headers: { location: 'https://www.example.com/b' } }),
      'https://www.example.com/b': html('<title>B</title><p>Body text</p>'),
    });
    const result = await fetchWebPage(fake.fetch, { url: new URL('http://example.com/a'), startIndex: 0, allowPrivateNetwork: false });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toBe('URL: https://www.example.com/b\nTitle: B\n\nBody text');
    expect(fake.hops).toEqual(['https://example.com/a', 'https://www.example.com/b']);
    expect(fake.released).toBe(2);
  });

  it('hands redirects to another host back to the agent instead of following them', async () => {
    const fake = fakeFetch({
      'https://example.com/go': () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/' } }),
    });
    const result = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/go'), startIndex: 0, allowPrivateNetwork: false });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('redirected to a different host: http://169.254.169.254/latest/');
    expect(fake.hops).toEqual(['https://example.com/go']);
  });

  it('keeps http and the private network only for an approved address', async () => {
    const approvals: unknown[] = [];
    const fetch: GuardedFetch = async (url, _init, _before, approval) => {
      approvals.push({ url, ...approval });
      return { response: new Response('plain', { headers: { 'content-type': 'text/plain' } }), release: async () => {} };
    };
    await fetchWebPage(fetch, { url: new URL('http://10.0.0.5/wiki'), startIndex: 0, allowPrivateNetwork: true });
    expect(approvals).toEqual([{ url: 'http://10.0.0.5/wiki', targetUrl: 'http://10.0.0.5/wiki', allowHttp: true, allowPrivateNetwork: true }]);
  });

  it('explains private-network blocks, HTTP errors, loops and non-text content', async () => {
    const blocked: GuardedFetch = async () => {
      throw new SsrFBlockedError('Blocked: resolves to private/internal/special-use IP address');
    };
    const privateResult = await fetchWebPage(blocked, { url: new URL('https://intranet.example/'), startIndex: 0, allowPrivateNetwork: false });
    expect(privateResult.isError).toBe(true);
    expect(text(privateResult)).toContain('private network');

    const fake = fakeFetch({
      'https://example.com/404': () => new Response('nope', { status: 404, statusText: 'Not Found' }),
      'https://example.com/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
      'https://example.com/logo.png': () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } }),
    });
    const notFound = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/404'), startIndex: 0, allowPrivateNetwork: false });
    expect(text(notFound)).toBe('https://example.com/404 returned HTTP 404 Not Found.');
    const loop = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/loop'), startIndex: 0, allowPrivateNetwork: false });
    expect(text(loop)).toContain('loop');
    const image = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/logo.png'), startIndex: 0, allowPrivateNetwork: false });
    expect(image.isError).toBe(true);
    expect(text(image)).toContain('image/png, not a text page');
  });

  it('accepts self-closing scripts only in XHTML pages', async () => {
    const body = '<html><head><script src="a.js"/></head><body><p>Body text</p></body></html>';
    const fake = fakeFetch({
      'https://example.com/xhtml': html(body, { 'content-type': 'application/xhtml+xml' }),
      'https://example.com/html': html(body),
    });
    const read = async (path: string) => text(await fetchWebPage(fake.fetch, { url: new URL(path, 'https://example.com'), startIndex: 0, allowPrivateNetwork: false }));
    expect(await read('/xhtml')).toBe('URL: https://example.com/xhtml\n\nBody text');
    expect(await read('/html')).toBe('URL: https://example.com/html\n\n(The page has no text.)');
  });

  it('returns long pages in parts and decodes the declared charset', async () => {
    const long = 'x'.repeat(WEB_FETCH_PAGE_CHARS + 10);
    const fake = fakeFetch({
      'https://example.com/long': () => new Response(long, { headers: { 'content-type': 'text/plain' } }),
      'https://example.com/latin': () => new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), { headers: { 'content-type': 'text/plain; charset=iso-8859-1' } }),
    });
    const first = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/long'), startIndex: 0, allowPrivateNetwork: false });
    expect(text(first)).toContain(`Characters 0–${WEB_FETCH_PAGE_CHARS} of ${WEB_FETCH_PAGE_CHARS + 10}. Call WebFetch again with start_index=${WEB_FETCH_PAGE_CHARS}`);
    const rest = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/long'), startIndex: WEB_FETCH_PAGE_CHARS, allowPrivateNetwork: false });
    expect(text(rest).endsWith('\n\nxxxxxxxxxx')).toBe(true);
    const latin = await fetchWebPage(fake.fetch, { url: new URL('https://example.com/latin'), startIndex: 0, allowPrivateNetwork: false });
    expect(text(latin)).toBe('URL: https://example.com/latin\n\ncafé');
  });
});
