import { describe, expect, it } from 'vitest';

import { parseOmnibox } from '../parseOmnibox';

describe('parseOmnibox', () => {
  it('returns about:blank for empty / whitespace-only input', () => {
    expect(parseOmnibox('')).toBe('about:blank');
    expect(parseOmnibox('   ')).toBe('about:blank');
    expect(parseOmnibox('\t\n')).toBe('about:blank');
  });

  it('passes explicit URL schemes through unchanged', () => {
    expect(parseOmnibox('https://github.com')).toBe('https://github.com');
    expect(parseOmnibox('http://example.com')).toBe('http://example.com');
    expect(parseOmnibox('about:blank')).toBe('about:blank');
    expect(parseOmnibox('file:///tmp/foo.html')).toBe('file:///tmp/foo.html');
    expect(parseOmnibox('ftp://files.example.com')).toBe('ftp://files.example.com');
    expect(parseOmnibox('data:text/html,<h1>hi</h1>')).toBe('data:text/html,<h1>hi</h1>');
  });

  it('scheme detection is case-insensitive', () => {
    expect(parseOmnibox('HTTPS://github.com')).toBe('HTTPS://github.com');
    expect(parseOmnibox('Http://example.com')).toBe('Http://example.com');
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(parseOmnibox('  https://github.com  ')).toBe('https://github.com');
    expect(parseOmnibox('  github.com  ')).toBe('https://github.com');
  });

  it('adds https:// prefix to bare domains (contains a dot)', () => {
    expect(parseOmnibox('github.com')).toBe('https://github.com');
    expect(parseOmnibox('react.dev')).toBe('https://react.dev');
    expect(parseOmnibox('docs.python.org/3/library/json.html')).toBe(
      'https://docs.python.org/3/library/json.html',
    );
    expect(parseOmnibox('foo.bar')).toBe('https://foo.bar');
  });

  it('adds https:// prefix to bare IPv4', () => {
    expect(parseOmnibox('1.1.1.1')).toBe('https://1.1.1.1');
    expect(parseOmnibox('127.0.0.1')).toBe('https://127.0.0.1');
    expect(parseOmnibox('192.168.1.1:8080')).toBe('https://192.168.1.1:8080');
    expect(parseOmnibox('192.168.1.1:8080/a.b')).toBe('https://192.168.1.1:8080/a.b');
  });

  it('adds https:// prefix to localhost / host:port without dot', () => {
    expect(parseOmnibox('localhost:3000')).toBe('https://localhost:3000');
    expect(parseOmnibox('myhost:8080')).toBe('https://myhost:8080');
    expect(parseOmnibox('c:8080')).toBe('https://c:8080');
  });

  it('falls through to Google search for plain words (no dot, no port)', () => {
    expect(parseOmnibox('react')).toBe('https://www.google.com/search?q=react');
    expect(parseOmnibox('javascript')).toBe(
      'https://www.google.com/search?q=javascript',
    );
    expect(parseOmnibox('OpenAI')).toBe('https://www.google.com/search?q=OpenAI');
  });

  it('treats any input with whitespace as a search query', () => {
    expect(parseOmnibox('react hooks tutorial')).toBe(
      'https://www.google.com/search?q=react%20hooks%20tutorial',
    );
    expect(parseOmnibox('如何 写 javascript')).toBe(
      'https://www.google.com/search?q=' +
        encodeURIComponent('如何 写 javascript'),
    );
  });

  it('encodes special chars properly when going to search', () => {
    expect(parseOmnibox('a+b')).toBe('https://www.google.com/search?q=a%2Bb');
    expect(parseOmnibox('foo&bar')).toBe('https://www.google.com/search?q=foo%26bar');
  });

  it('CJK queries without dot/host shape go to search', () => {
    expect(parseOmnibox('黑神话悟空')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('黑神话悟空'),
    );
  });

  it('odd inputs: only dots, port-only colon, fall back to search', () => {
    expect(parseOmnibox('...')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('...'),
    );
    expect(parseOmnibox('foo:bar')).toBe('https://www.google.com/search?q=foo%3Abar');
  });

  it('"hello:world" without port-shaped suffix goes to search', () => {
    expect(parseOmnibox('hello:world')).toBe(
      'https://www.google.com/search?q=hello%3Aworld',
    );
  });

  it('supports Chrome-style Ctrl+Enter completion for bare labels only', () => {
    expect(parseOmnibox('taptap', { ctrlEnter: true })).toBe('https://www.taptap.com');
    expect(parseOmnibox('  github  ', { ctrlEnter: true })).toBe('https://www.github.com');
    expect(parseOmnibox('taptap.cn', { ctrlEnter: true })).toBe('https://taptap.cn');
    expect(parseOmnibox('docs/python', { ctrlEnter: true })).toBe(
      'https://www.google.com/search?q=docs%2Fpython',
    );
    expect(parseOmnibox('react hooks', { ctrlEnter: true })).toBe(
      'https://www.google.com/search?q=react%20hooks',
    );
  });

  it('converts Windows drive absolute paths to file: URLs', () => {
    expect(parseOmnibox('C:/Users/alice/.codex/v1/x.html')).toBe(
      'file:///C:/Users/alice/.codex/v1/x.html',
    );
    expect(parseOmnibox('C:\\Users\\alice\\.codex\\v1\\x.html')).toBe(
      'file:///C:/Users/alice/.codex/v1/x.html',
    );
    expect(parseOmnibox('c:/Users/alice/x.html')).toBe('file:///C:/Users/alice/x.html');
    expect(parseOmnibox('c:\\Users\\alice\\x.html')).toBe('file:///C:/Users/alice/x.html');
    expect(parseOmnibox('  D:\\dir/sub\\a.html  ')).toBe('file:///D:/dir/sub/a.html');
    expect(parseOmnibox('C:\\')).toBe('file:///C:/');
    expect(parseOmnibox('c:/')).toBe('file:///C:/');
    expect(parseOmnibox('C:\\Users\\alice\\my folder\\report #1?v=2 100%.html')).toBe(
      'file:///C:/Users/alice/my%20folder/report%20%231%3Fv%3D2%20100%25.html',
    );
    expect(parseOmnibox('c:/用户/页面 #1.html')).toBe(
      'file:///C:/%E7%94%A8%E6%88%B7/%E9%A1%B5%E9%9D%A2%20%231.html',
    );
    expect(parseOmnibox('C:/Users/alice/x.html', { ctrlEnter: true })).toBe(
      'file:///C:/Users/alice/x.html',
    );
  });

  it('converts Windows UNC paths to file: URLs and rejects invalid UNC inputs', () => {
    expect(parseOmnibox('\\\\host\\share\\a.html')).toBe('file://host/share/a.html');
    expect(parseOmnibox('\\\\FILESERVER\\My Share\\report #1?x=1.html')).toBe(
      'file://fileserver/My%20Share/report%20%231%3Fx%3D1.html',
    );
    expect(parseOmnibox('\\\\192.168.1.10\\public\\index.html')).toBe(
      'file://192.168.1.10/public/index.html',
    );
    expect(parseOmnibox('\\\\host\\share')).toBe('file://host/share');
    expect(parseOmnibox('\\\\host\\share/sub\\a.html')).toBe('file://host/share/sub/a.html');
    expect(parseOmnibox('\\\\.\\COM1.txt')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('\\\\.\\COM1.txt'),
    );
    expect(parseOmnibox('\\\\server.local')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('\\\\server.local'),
    );
    expect(parseOmnibox('\\\\a[b]\\share\\a.html')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('\\\\a[b]\\share\\a.html'),
    );
  });

  it('converts POSIX absolute paths to file: URLs while preserving non-path slash inputs', () => {
    expect(parseOmnibox('/Users/x/a.html')).toBe('file:///Users/x/a.html');
    expect(parseOmnibox('/etc/hosts')).toBe('file:///etc/hosts');
    expect(parseOmnibox('/Users/a b/report #1?x=1 100%.html')).toBe(
      'file:///Users/a%20b/report%20%231%3Fx%3D1%20100%25.html',
    );
    expect(parseOmnibox('/tmp/a\\b.html')).toBe('file:///tmp/a%5Cb.html');
    expect(parseOmnibox('/tmp/10:30.html')).toBe('file:///tmp/10%3A30.html');
    expect(parseOmnibox('/')).toBe('https://www.google.com/search?q=%2F');
    expect(parseOmnibox('/ foo')).toBe('https://www.google.com/search?q=%2F%20foo');
    expect(parseOmnibox('//example.com/a.html')).not.toMatch(/^file:/i);
  });

  it('does not treat multi-line text or bare drive-like colons as file: URLs', () => {
    expect(parseOmnibox('/Users/x/a.html\nsecond')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('/Users/x/a.html\nsecond'),
    );
    expect(parseOmnibox('C:\\Users\\x\\a.html\nsecond')).toBe(
      'https://www.google.com/search?q=' + encodeURIComponent('C:\\Users\\x\\a.html\nsecond'),
    );
    expect(parseOmnibox('a:b')).toBe('https://www.google.com/search?q=a%3Ab');
  });

  describe('host:port with path/query/hash', () => {
    const searchUrl = (query: string) =>
      'https://www.google.com/search?q=' + encodeURIComponent(query);

    it.each([
      ['localhost:3000/', 'https://localhost:3000/'],
      ['localhost:3000/dashboard?tab=1#top', 'https://localhost:3000/dashboard?tab=1#top'],
      ['localhost:3000?tab=1', 'https://localhost:3000?tab=1'],
      ['localhost:3000#section', 'https://localhost:3000#section'],
      ['myhost:18080/api/v1', 'https://myhost:18080/api/v1'],
      ['intranet/page:2026', 'https://intranet/page:2026'],
      ['[::1]:3000/dashboard?a=1', 'https://[::1]:3000/dashboard?a=1'],
      ['user@localhost:3000/home', 'https://user@localhost:3000/home'],
      ['localhost:3000/文档/搜索?q=测试#章节', 'https://localhost:3000/文档/搜索?q=测试#章节'],
    ])('opens host:port with suffix %j', (input, expected) => {
      expect(parseOmnibox(input)).toBe(expected);
    });

    it.each([
      ['react hooks', searchUrl('react hooks')],
      ['localhost:123456/path', searchUrl('localhost:123456/path')],
      ['localhost:/path', searchUrl('localhost:/path')],
      [':3000/a', searchUrl(':3000/a')],
      ['a:b/c', searchUrl('a:b/c')],
      ['user:pass@localhost:3000/home', searchUrl('user:pass@localhost:3000/home')],
      ['javascript:alert(1)', searchUrl('javascript:alert(1)')],
    ])('still searches for %j', (input, expected) => {
      expect(parseOmnibox(input)).toBe(expected);
    });
  });
});
