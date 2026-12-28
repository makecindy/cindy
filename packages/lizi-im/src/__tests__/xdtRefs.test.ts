import { describe, it, expect } from 'vitest';

import {
  classifyXdtOnly,
  collectXdtFileLinks,
  collectXdtFileRefs,
  collectXdtImageRefs,
  collectXdtImageUrls,
  normalizeXdtAbsPath,
  stripXdtFileLinks,
  stripXdtForStreaming,
  stripXdtImageLinks,
  transformXdtRefs,
  xdtFileUrlToAbsPath,
} from '../xdtRefs.js';

const LEGACY = 'xdt-image://feishu-media-images/tok.png';
const BLOB = `cindy-media://blobs/${'a'.repeat(64)}.png`;

describe('collectXdtImageUrls(双协议)', () => {
  it('同时收集老 xdt-image 与新 cindy-media,去重', () => {
    const text = `看图 ![a](${LEGACY}) 和 ![b](${BLOB}) 再来一遍 ![c](${BLOB})`;
    expect(collectXdtImageUrls(text)).toEqual([LEGACY, BLOB]);
  });
});

describe('stripXdtForStreaming(双协议)', () => {
  it('cindy-media 图片引用同样打占位,不露裸 URL', () => {
    const out = stripXdtForStreaming(`前文 ![猫](${BLOB}) 后文`);
    expect(out).not.toContain('cindy-media://');
    expect(out).toContain('🖼️ 猫');
  });
});

describe('classifyXdtOnly(双协议)', () => {
  it('纯 cindy-media 图片正文归类 image-only(流式期出友好占位)', () => {
    expect(classifyXdtOnly(`![x](${BLOB})`)).toBe('image-only');
    expect(classifyXdtOnly(`![x](${BLOB}) 还有文字`)).toBe('mixed-or-text');
  });
});

describe('xdtFileUrlToAbsPath(Windows 盘符,规则 15)', () => {
  it('剥掉盘符路径的多余前导斜杠,Unix 路径不受影响', () => {
    expect(xdtFileUrlToAbsPath('xdt-file:///C:\\Users\\x\\f.txt')).toBe('C:\\Users\\x\\f.txt');
    expect(xdtFileUrlToAbsPath('xdt-file:///C:/Users/x/f.txt')).toBe('C:/Users/x/f.txt');
    expect(xdtFileUrlToAbsPath('xdt-file:///home/u/f.txt')).toBe('/home/u/f.txt');
  });
});

describe('linear managed-media parser', () => {
  it('preserves source offsets while parsing image and file refs', () => {
    const file = 'xdt-file:///tmp/report.txt';
    const text = `before ![chart](${BLOB}) [report](${file}) after`;

    expect(collectXdtImageRefs(text)).toEqual([
      {
        alt: 'chart',
        url: BLOB,
        start: text.indexOf('!['),
        end: text.indexOf(')') + 1,
      },
    ]);
    expect(collectXdtFileLinks(text)).toEqual([
      { alt: 'report', absPath: '/tmp/report.txt' },
    ]);
    expect(stripXdtFileLinks(stripXdtImageLinks(text))).toBe('before   after');
  });

  it('handles long near-matches without regex backtracking', () => {
    const nearImage = `![${'![\\\\'.repeat(20_000)}`;
    const nearUrl = `![](xdt-image://${'![](xdt-image://'.repeat(20_000)}`;

    expect(collectXdtImageUrls(nearImage)).toEqual([]);
    expect(collectXdtImageUrls(nearUrl)).toEqual([]);
    expect(stripXdtForStreaming(nearImage)).toBe(nearImage);
    expect(stripXdtForStreaming(nearUrl)).toBe(nearUrl);
  });

  it('大量嵌套未闭合候选 + 单个尾括号仍是线性(#1856 review 第三轮: 畸形恢复曾退化成 Θ(n²))', () => {
    const nested = '[a](xdt-file://x'.repeat(200_000) + ')';

    expect(collectXdtFileRefs(nested)).toEqual([
      {
        alt: 'a',
        url: 'xdt-file://x',
        start: nested.lastIndexOf('['),
        end: nested.length,
      },
    ]);
    expect(stripXdtForStreaming(nested).endsWith('[📎 a · 准备发送...]')).toBe(true);
  }, 2_000);

  it('URL 段密集非起点方括号 + 单个尾括号: 照常收下, 不逐个重扫', () => {
    const url = `xdt-file://${'[x]'.repeat(30_000)}`;
    const dense = `[a](${url})`;

    expect(collectXdtFileRefs(dense)).toEqual([{ alt: 'a', url, start: 0, end: dense.length }]);
    expect(stripXdtForStreaming(dense)).toBe('[📎 a · 准备发送...]');
  });

  it('still finds a valid ref after malformed Markdown', () => {
    const text = `broken [ prefix ![chart](${BLOB})`;

    expect(collectXdtImageUrls(text)).toEqual([BLOB]);
    expect(stripXdtImageLinks(text)).toBe('broken [ prefix ');
  });

  it('未闭合 file 引用在前不吞后续合法 image(#1856 review P2 回归)', () => {
    const text = `[bad](xdt-file://unterminated ![good](${BLOB}) 尾巴`;

    expect(collectXdtImageUrls(text)).toEqual([BLOB]);
    expect(collectXdtFileRefs(text)).toEqual([]);
    expect(stripXdtImageLinks(text)).toBe('[bad](xdt-file://unterminated  尾巴');
    expect(transformXdtRefs(text, { image: ({ alt }) => `<${alt}>` })).toBe(
      '[bad](xdt-file://unterminated <good> 尾巴',
    );
  });

  it('未闭合 image 引用在前不吞后续合法 file(同根因对称面)', () => {
    const file = 'xdt-file:///tmp/r.txt';
    const text = `![bad](xdt-image://unterminated [report](${file})`;

    expect(collectXdtImageUrls(text)).toEqual([]);
    expect(collectXdtFileLinks(text)).toEqual([{ alt: 'report', absPath: '/tmp/r.txt' }]);
    expect(stripXdtFileLinks(text)).toBe('![bad](xdt-image://unterminated ');
  });

  it('URL 里的方括号文件名保留(#1856 review P1: 畸形恢复判据收窄到"真引用起点")', () => {
    expect(collectXdtFileLinks('[f](xdt-file:///tmp/a[1].txt)')).toEqual([
      { alt: 'f', absPath: '/tmp/a[1].txt' },
    ]);
    expect(collectXdtFileLinks('[f](xdt-file:///tmp/a%5B1%5D.txt)')).toEqual([
      { alt: 'f', absPath: '/tmp/a[1].txt' },
    ]);
  });

  it('方括号文件名的中文 alt 引用同样收集(Codex 原例)', () => {
    expect(collectXdtFileLinks('[报告](xdt-file:///tmp/report[final].pdf)')).toEqual([
      { alt: '报告', absPath: '/tmp/report[final].pdf' },
    ]);
  });

  it('image URL 含方括号也保留(两类引用同一判据)', () => {
    expect(collectXdtImageUrls('![a](xdt-image://x[1].png)')).toEqual(['xdt-image://x[1].png']);
  });

  it('URL 段先出现非起点方括号、后跟真引用: 仍在真起点处恢复', () => {
    const text = `[bad](xdt-file://unterminated [note] ![good](${BLOB})`;

    expect(collectXdtImageUrls(text)).toEqual([BLOB]);
    expect(collectXdtFileRefs(text)).toEqual([]);
    expect(stripXdtImageLinks(text)).toBe('[bad](xdt-file://unterminated [note] ');
  });

  it('supports CommonMark angle-bracketed destinations from rich answer image projection', () => {
    const file = 'xdt-file:///tmp/report(1).pdf';
    const chart = 'cindy-media://blobs/chart(1).png';
    const text = `![chart](<${chart}>) [report](<${file}>) ![bad](<cindy-media://oops) ![ok](<${LEGACY}>)`;

    expect(collectXdtImageUrls(text)).toEqual([chart, LEGACY]);
    expect(collectXdtFileLinks(text)).toEqual([{ alt: 'report', absPath: '/tmp/report(1).pdf' }]);
    const streamed = stripXdtForStreaming(`看图 ![猫](<${BLOB}>)`);
    expect(streamed).toContain('🖼️ 猫');
    expect(streamed).not.toContain('cindy-media://');
  });
});

describe('裸链接地址按括号配对收尾', () => {
  const fileUrls = (text: string) => collectXdtFileRefs(text).map((ref) => ref.url);

  it.each(['报告(1).pdf', 'a(b(c)).pdf', '(a)(b).pdf', '报告 (1) 终稿.pdf'])('完整保留文件名 %s', (name) => {
    const url = `xdt-file:///out/${name}`;
    const link = `[${name}](${url})`;
    const text = `详见 ${link} 收工`;
    expect(collectXdtFileRefs(text)).toEqual([{ alt: name, url, start: 3, end: 3 + link.length }]);
    expect(stripXdtFileLinks(text)).toBe('详见  收工');
  });

  it.each([
    ['（见 ', '）'],
    ['(see ', ')'],
  ])('外层括号 %s…%s 不并入地址', (before, after) => {
    for (const url of ['xdt-file:///a.pdf', 'xdt-file:///a(1).pdf']) {
      const text = `${before}[a](${url})${after}`;
      expect(fileUrls(text)).toEqual([url]);
      expect(stripXdtFileLinks(text)).toBe(`${before}${after}`);
    }
  });

  it('同一段里的多个附件和图片各自收尾', () => {
    const text = '[a](xdt-file:///a(1).pdf)、![图](xdt-image://x(1).png)、[b](xdt-file:///b(c(2)).pdf)、[c](xdt-file:///c.pdf)';
    expect(fileUrls(text)).toEqual(['xdt-file:///a(1).pdf', 'xdt-file:///b(c(2)).pdf', 'xdt-file:///c.pdf']);
    expect(collectXdtImageUrls(text)).toEqual(['xdt-image://x(1).png']);
    expect(stripXdtFileLinks(stripXdtImageLinks(text))).toBe('、、、');
  });

  it.each(['xdt-image://图(1).png', 'cindy-media://blobs/a(b(c)).png'])('图片链接 %s 同样完整保留', (url) => {
    const text = `看图 ![alt](${url}) 完`;
    expect(collectXdtImageUrls(text)).toEqual([url]);
    expect(stripXdtImageLinks(text)).toBe('看图  完');
  });

  it.each([
    ['缺右括号', '[a](xdt-file:///a(1.pdf) 收工', 'xdt-file:///a(1.pdf', ' 收工'],
    ['多右括号', '[a](xdt-file:///a1).pdf) 收工', 'xdt-file:///a1', '.pdf) 收工'],
    ['多层缺一个', '[a](xdt-file:///a(b(c).pdf) 收工', 'xdt-file:///a(b(c', '.pdf) 收工'],
    ['下一行另有右括号', '[a](xdt-file:///a(1.pdf)\n1) 收工', 'xdt-file:///a(1.pdf', '\n1) 收工'],
    ['换行后才出现右括号', '[a](xdt-file:///a\n(1).pdf) 收工', 'xdt-file:///a\n(1', '.pdf) 收工'],
  ])('括号不配对时在首个右括号收尾, 且不影响后续链接: %s', (_case, broken, url, rest) => {
    expect(fileUrls(broken)).toEqual([url]);
    expect(stripXdtFileLinks(broken)).toBe(rest);
    const next = 'xdt-file:///b(2).pdf';
    const text = `${broken} [b](${next})`;
    expect(fileUrls(text)).toEqual([url, next]);
    expect(stripXdtFileLinks(text)).toBe(`${rest} `);
  });

  it('尖括号写法不参与括号配对, 可与裸链接混用', () => {
    const angled = ['xdt-file:///a (1).pdf', 'xdt-file:///a(1.pdf', 'xdt-file:///a1).pdf'];
    const bare = 'xdt-file:///b(1).pdf';
    const text = `${angled.map((url) => `[a](<${url}>)`).join('')}[b](${bare})`;
    expect(fileUrls(text)).toEqual([...angled, bare]);
    expect(stripXdtFileLinks(text)).toBe('');
  });

  it('大量括号与重复的不配对链接保持线性', () => {
    const nested = `xdt-file:///${'('.repeat(200_000)}${')'.repeat(200_000)}.pdf`;
    expect(fileUrls(`[a](${nested})`)).toEqual([nested]);
    expect(fileUrls(`[a](xdt-file:///${'('.repeat(400_000)}`)).toEqual([]);
    expect(fileUrls('[a](xdt-file:///x(1)'.repeat(100_000))).toHaveLength(100_000);
    expect(fileUrls('[a](xdt-file:///x(1)[n]\n'.repeat(100_000))).toHaveLength(100_000);
  }, 2_000);
});

describe('collectXdtFileRefs(hook 出站收敛,#1855)', () => {
  it('按源顺序返回未解码 URL,不去重(URL 维度记账由调用方做)', () => {
    const file = 'xdt-file:///tmp/a%20b.txt';
    const text = `一份 [报告](${file}) 再引一次 [同一份](${file})`;
    const refs = collectXdtFileRefs(text);
    expect(refs.map((r) => r.url)).toEqual([file, file]);
    expect(refs.map((r) => r.alt)).toEqual(['报告', '同一份']);
    expect(refs[0].start).toBe(text.indexOf('[报告]'));
  });

  it('图片语法 + xdt-file 协议不算文件引用(与个人渠道收口同口径)', () => {
    expect(collectXdtFileRefs('![f](xdt-file:///tmp/x.txt)')).toEqual([]);
  });
});

describe('transformXdtRefs(收口正文改写共享原语)', () => {
  it('图片/文件各自按引用逐个替换,缺省的类别原样保留', () => {
    const file = 'xdt-file:///tmp/r.txt';
    const text = `头 ![猫](${BLOB}) 中 [报告](${file}) 尾`;
    expect(
      transformXdtRefs(text, {
        image: ({ alt }) => `<img:${alt}>`,
        file: ({ alt }) => `<file:${alt}>`,
      }),
    ).toBe('头 <img:猫> 中 <file:报告> 尾');
    expect(transformXdtRefs(text, { image: () => '' })).toBe(`头  中 [报告](${file}) 尾`);
    expect(transformXdtRefs(text, {})).toBe(text);
  });
});

describe('normalizeXdtAbsPath(Windows 前缀归一化唯一实现)', () => {
  it('剥掉盘符路径前导斜杠,Unix 绝对路径不动', () => {
    expect(normalizeXdtAbsPath('/C:\\Users\\x\\f.txt')).toBe('C:\\Users\\x\\f.txt');
    expect(normalizeXdtAbsPath('//C:/Users/x/f.txt')).toBe('C:/Users/x/f.txt');
    expect(normalizeXdtAbsPath('/home/u/f.txt')).toBe('/home/u/f.txt');
  });
});
