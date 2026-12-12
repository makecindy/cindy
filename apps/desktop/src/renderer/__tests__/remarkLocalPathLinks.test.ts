import { describe, it, expect } from 'vitest';
import type { Root, Link, Text, Paragraph, PhrasingContent } from 'mdast';
import remarkLocalPathLinks from '../components/chat/remarkLocalPathLinks';

const transform = (remarkLocalPathLinks as () => (tree: Root) => void)();

function textTree(value: string): Root {
  const text: Text = { type: 'text', value };
  const para: Paragraph = { type: 'paragraph', children: [text] };
  return { type: 'root', children: [para] };
}

function runOnText(value: string): PhrasingContent[] {
  const tree = textTree(value);
  transform(tree);
  return (tree.children[0] as Paragraph).children;
}

function linkUrls(children: PhrasingContent[]): string[] {
  return children.filter((c): c is Link => c.type === 'link').map((l) => l.url);
}

describe('remarkLocalPathLinks', () => {

  it('正文里的相对路径(带分隔符 + 扩展名)', () => {
    const out = runOnText('见 src/App.tsx 第 20 行');
    expect(linkUrls(out)).toEqual(['src/App.tsx']);
    expect((out[0] as Text).value).toBe('见 ');
    expect((out[2] as Text).value).toBe(' 第 20 行');
  });

  it('深层相对路径', () => {
    const out = runOnText('改的是 apps/desktop/src/main/pathResolver.ts 这个文件');
    expect(linkUrls(out)).toEqual(['apps/desktop/src/main/pathResolver.ts']);
  });

  it('Windows 绝对路径', () => {
    const out = runOnText('文件在 C:\\Users\\me\\proj\\app.tsx 里');
    expect(linkUrls(out)).toEqual(['C:\\Users\\me\\proj\\app.tsx']);
  });

  it('POSIX 绝对路径', () => {
    const out = runOnText('路径 /Users/me/proj/app.tsx 打开看看');
    expect(linkUrls(out)).toEqual(['/Users/me/proj/app.tsx']);
  });

  it('带 :line 行号后缀整体进 url,渲染层再拆', () => {
    const out = runOnText('见 src/App.tsx:42 那行');
    expect(linkUrls(out)).toEqual(['src/App.tsx:42']);
  });

  it('一段里多个路径都切出来', () => {
    const out = runOnText('对比 src/a.ts 和 src/b.ts');
    expect(linkUrls(out)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('剥两侧包裹标点:括号 / 句末逗号', () => {
    expect(linkUrls(runOnText('(见 src/App.tsx)'))).toEqual(['src/App.tsx']);
    expect(linkUrls(runOnText('改了 src/App.tsx,然后呢'))).toEqual(['src/App.tsx']);
    expect(linkUrls(runOnText('文件:src/App.tsx。完'))).toEqual(['src/App.tsx']);
  });

  it('含 CJK 目录名的相对路径', () => {
    const out = runOnText('在 docs/设计稿/index.md 里');
    expect(linkUrls(out)).toEqual(['docs/设计稿/index.md']);
  });

  it('./ ../ 锚点的相对路径(单层也认;`~/` 见下条,刻意不认)', () => {
    expect(linkUrls(runOnText('打开 ./foo.md 看'))).toEqual(['./foo.md']);
    expect(linkUrls(runOnText('在 ../sib/foo.json 里'))).toEqual(['../sib/foo.json']);
  });

  it('前面是 ASCII 冒号也认(文件:src/x.ts)', () => {
    expect(linkUrls(runOnText('文件:src/App.tsx。完'))).toEqual(['src/App.tsx']);
  });

  it('裸文件名(无分隔符)不动——正文里太歧义', () => {
    const out = runOnText('改一下 package.json 配置');
    expect(linkUrls(out)).toEqual([]);
  });

  it('普通带斜杠的词不动:and/or、读写比', () => {
    expect(linkUrls(runOnText('支持 and/or 两种'))).toEqual([]);
    expect(linkUrls(runOnText('读/写 比例'))).toEqual([]);
  });

  it('URL 不动(裸文本形态,无扩展名结尾且带 scheme)', () => {
    expect(linkUrls(runOnText('看 https://example.com/path/page 这个'))).toEqual([]);
  });

  it('目录(尾部分隔符)不动', () => {
    expect(linkUrls(runOnText('放在 src/components/ 下'))).toEqual([]);
  });

  it('`~/` 不动 —— 本仓任何一层都不展开 `~`', () => {
    expect(linkUrls(runOnText('日志在 ~/logs/app.log'))).toEqual([]);
    expect(linkUrls(runOnText('见 ~/a/b.ts 与 ~/c.md'))).toEqual([]);
    expect(linkUrls(runOnText('见 docs/a~1/b.ts'))).toEqual(['docs/a~1/b.ts']);
    expect(linkUrls(runOnText('见 src/old~.ts'))).toEqual(['src/old~.ts']);
  });

  it('未支持字符出现在**首个分隔符之前**时同样不动(白名单判据)', () => {
    expect(linkUrls(runOnText('见 foo(bar)/src/index.ts'))).toEqual([]);
    expect(linkUrls(runOnText('见 foo#bar/src/index.ts'))).toEqual([]);
    expect(linkUrls(runOnText('见 a%b/c.ts'))).toEqual([]);
    expect(linkUrls(runOnText('见(src/a.ts)'))).toEqual(['src/a.ts']);
    expect(linkUrls(runOnText('文件:src/App.tsx。完'))).toEqual(['src/App.tsx']);
    expect(linkUrls(runOnText('跑 --config=src/a.json'))).toEqual([]);
  });

  it('复合标点后的行号后缀截断同样拒绝', () => {
    expect(linkUrls(runOnText('见 src/a.ts:12.5'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts:12:foo'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts:12..5'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts:12::foo'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts:12:.:foo'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts...'))).toEqual(['src/a.ts']);
    expect(linkUrls(runOnText('见 src/a.ts.'))).toEqual(['src/a.ts']);
    expect(linkUrls(runOnText('见 src/a.ts:'))).toEqual(['src/a.ts']);
  });

  it('未支持字符把 token 断开时,不从中段起匹配', () => {
    expect(linkUrls(runOnText('见 packages/foo(bar)/src/index.ts'))).toEqual([]);
    expect(linkUrls(runOnText('见 docs/50%off/a.md'))).toEqual([]);
    expect(linkUrls(runOnText('见 docs/a#b/c.md'))).toEqual([]);
    expect(linkUrls(runOnText('改了 src/a.ts,src/b.ts'))).toEqual(['src/a.ts', 'src/b.ts']);
    expect(linkUrls(runOnText('见(src/a.ts)'))).toEqual(['src/a.ts']);
  });

  it('行号后缀被截断时整条拒绝,不留错误行号', () => {
    expect(linkUrls(runOnText('见 src/a.ts:12345678'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts:12foo'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.png:12 行'))).toEqual(['src/a.png:12']);
    expect(linkUrls(runOnText('见 src/a.ts:'))).toEqual(['src/a.ts']);
  });

  it('含空格路径的中段不动 —— 切出的后缀是错误目标', () => {
    expect(linkUrls(runOnText('日志在 C:\\Program Files\\Cindy\\app.log'))).toEqual([]);
    expect(linkUrls(runOnText('见 /Users/me/My Folder/a.txt'))).toEqual([]);
    expect(linkUrls(runOnText('修改了 src/a.ts src/b.ts'))).toEqual(['src/a.ts', 'src/b.ts']);
    expect(linkUrls(runOnText('解包 dist/app.tar.gz src/b.ts'))).toEqual(['dist/app.tar.gz', 'src/b.ts']);
    expect(linkUrls(runOnText('对比 src/a.ts 和 src/b.ts'))).toEqual(['src/a.ts', 'src/b.ts']);
    expect(linkUrls(runOnText('见 /etc src/a.ts'))).toEqual([]);
    expect(linkUrls(runOnText('C:\\Program\n见 src/a.ts'))).toEqual(['src/a.ts']);
  });

  it('右边界覆盖全部段内字符与分隔符,不切出错误前缀', () => {
    expect(linkUrls(runOnText('见 src/foo.ts/bar'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/file.tsx_backup'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/foo.ts~'))).toEqual([]);
    expect(linkUrls(runOnText('见 src/a.ts.'))).toEqual(['src/a.ts']);
    expect(linkUrls(runOnText('见 src/a.png:12 行'))).toEqual(['src/a.png:12']);
  });

  it('超长扩展名整条不动,**不得截断成前 10 个字符**', () => {
    expect(linkUrls(runOnText('打开 src/file.typescriptreact 看看'))).toEqual([]);
    expect(linkUrls(runOnText('见 a/b.abcdefghij'))).toEqual(['a/b.abcdefghij']);
    expect(linkUrls(runOnText('见 a/b.abcdefghijk'))).toEqual([]);
    expect(linkUrls(runOnText('解包 dist/app.tar.gz'))).toEqual(['dist/app.tar.gz']);
    expect(linkUrls(runOnText('见 src/a.png。'))).toEqual(['src/a.png']);
    expect(linkUrls(runOnText('见 src/a.png:12 行'))).toEqual(['src/a.png:12']);
  });

  it('已经在 link 里的文本不碰(避免嵌套链接)', () => {
    const inner: Text = { type: 'text', value: 'src/App.tsx' };
    const link: Link = { type: 'link', url: 'src/App.tsx', children: [inner] };
    const para: Paragraph = { type: 'paragraph', children: [link] };
    const tree: Root = { type: 'root', children: [para] };
    transform(tree);
    const kids = (tree.children[0] as Paragraph).children;
    expect(kids).toHaveLength(1);
    expect((kids[0] as Link).children).toHaveLength(1);
    expect(((kids[0] as Link).children[0] as Text).value).toBe('src/App.tsx');
  });

  it('已知限制:中文紧贴路径无空白边界时,前导中文会被并入 token', () => {
    expect(linkUrls(runOnText('见src/App.tsx'))).toEqual(['见src/App.tsx']);
  });

  it('已知限制:中文黏连两条真路径会吞成一个 token,两条都点不亮', () => {
    expect(linkUrls(runOnText('改了 a/b.ts和c/d.ts'))).toEqual(['a/b.ts和c/d.ts']);
  });

  it('负例:版本号 / 宽高比等会进 candidate,但靠 resolve 闸门兜底不变 chip', () => {
    expect(linkUrls(runOnText('比例 16/9.0 居中'))).toEqual(['16/9.0']);
    expect(linkUrls(runOnText('记作 a/b.c 即可'))).toEqual(['a/b.c']);
  });

  it('切出的 link 带 data-bare-path 标记(渲染层据此走「只加下划线」分支)', () => {
    const out = runOnText('见 src/App.tsx 第 20 行');
    const link = out.find((c): c is Link => c.type === 'link');
    expect(link, '未切出 link 节点').toBeDefined();
    expect(link!.data?.hProperties).toMatchObject({ 'data-bare-path': '' });
  });

  it('完全没有路径的句子原样不动', () => {
    const out = runOnText('这是一句普通的中文,没有任何路径。');
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('text');
  });
});
