import { describe, expect, it } from 'vitest';

import { __testing, homeUserName, redact } from '../redact';

const FAKE = {
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'ZmFrZS1zaWduYXR1cmUtZm9yLXRlc3Q'].join('.'),
  skAnt: ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-'),
  githubClassic: ['ghp', 'AbCdEfGhIjKlMnOpQrStUvWxYz01234567'].join('_'),
  githubPat: ['github', 'pat', '11ABCDEFG0abcdefghijkl', 'ABCDEFGHIJKLMNOP'].join('_'),
  aliyunAk: ['LTAI', '5tAbCdEfGhIjKlMnOpQr'].join(''),
  awsAk: ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
  googleKey: ['AIza', 'SyA1234567890abcdefghijklmnopqrstuvw'].join(''),
  slackBot: ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-'),
  pemBlock: [
    `-----BEGIN FAKE ${['PRIVATE', 'KEY'].join(' ')}-----`,
    'NOT-A-REAL-KEY-body-for-tests',
    `-----END FAKE ${['PRIVATE', 'KEY'].join(' ')}-----`,
  ].join('\n'),
} as const;

const CASES: Array<{ name: string; input: string; mustVanish: string[] }> = [
  {
    name: 'JWT',
    input: `auth ok token=${FAKE.jwt}`,
    mustVanish: [FAKE.jwt.split('.')[0], FAKE.jwt.split('.')[2]],
  },
  {
    name: 'Anthropic / OpenAI sk- key',
    input: `provider probe failed with key ${FAKE.skAnt}`,
    mustVanish: [FAKE.skAnt],
  },
  {
    name: 'GitHub token',
    input: `clone failed: ${FAKE.githubClassic}`,
    mustVanish: [FAKE.githubClassic],
  },
  {
    name: 'GitHub fine-grained PAT',
    input: `using ${FAKE.githubPat}`,
    mustVanish: [FAKE.githubPat],
  },
  {
    name: '阿里云 AccessKey',
    input: `oss put denied for ${FAKE.aliyunAk}`,
    mustVanish: [FAKE.aliyunAk],
  },
  {
    name: 'AWS AccessKey',
    input: `sts assume-role ${FAKE.awsAk} failed`,
    mustVanish: [FAKE.awsAk],
  },
  {
    name: 'Google API key',
    input: `maps request ${FAKE.googleKey} rejected`,
    mustVanish: [FAKE.googleKey],
  },
  {
    name: 'Slack token',
    input: `slack post failed ${FAKE.slackBot}`,
    mustVanish: [FAKE.slackBot],
  },
  {
    name: 'Authorization 整头',
    input: 'request headers Authorization: Bearer abcdef1234567890xyz',
    mustVanish: ['abcdef1234567890xyz'],
  },
  {
    name: 'Cookie 整头',
    input: 'Cookie: sid=deadbeefcafe; theme=dark',
    mustVanish: ['deadbeefcafe'],
  },
  {
    name: '独立 Bearer 令牌',
    input: 'retrying with Bearer sometokenvalue1234567890',
    mustVanish: ['sometokenvalue1234567890'],
  },
  {
    name: '裸 JSON 的敏感字段',
    input: '{"refresh_token":"rt_super_secret_value_here","ok":true}',
    mustVanish: ['rt_super_secret_value_here'],
  },
  {
    name: '被转义的 JSON 敏感字段（日志里最常见的形态）',
    input: 'body={\\"api_key\\":\\"ak_escaped_secret_value\\",\\"n\\":1}',
    mustVanish: ['ak_escaped_secret_value'],
  },
  {
    name: 'k=v 形态的密码',
    input: 'connect string user=admin password=Hunter2Hunter2 db=cindy',
    mustVanish: ['Hunter2Hunter2'],
  },
  {
    name: 'URL query 参数值（搜索关键词等用户输入常在这里）',
    input: 'GET https://example.com/search?q=my+private+question&lang=zh 200',
    mustVanish: ['my+private+question'],
  },
  {
    name: 'PEM 私钥块',
    input: FAKE.pemBlock,
    mustVanish: ['NOT-A-REAL-KEY-body-for-tests'],
  },
];

describe('redact', () => {
  it.each(CASES)('抹掉 $name', ({ input, mustVanish }) => {
    const out = redact(input);
    for (const secret of mustVanish) {
      expect(out).not.toContain(secret);
    }
  });

  it('邮箱只保留首字母与域名', () => {
    const out = redact('login failed for carol.smith@example.com');
    expect(out).not.toContain('carol.smith');
    expect(out).toContain('c***@example.com');
  });

  it('家目录用户名段被抹掉，路径其余部分保留供排查', () => {
    const out = redact('workdir /Users/somebody/projects/cindy scan failed');
    expect(out).not.toContain('somebody');
    expect(out).toContain('projects/cindy');
  });

  it('Windows 家目录同样被抹掉', () => {
    const out = redact('open C:\\Users\\someone\\AppData\\Roaming\\Cindy failed');
    expect(out).not.toContain('someone');
    expect(out).toContain('AppData');
  });

  it('Linux 家目录同样被抹掉', () => {
    const out = redact('read /home/devuser/.config/cindy failed');
    expect(out).not.toContain('devuser');
    expect(out).toContain('.config/cindy');
  });

  it('注入的 homeDir 用户名在非标准路径位置也被抹掉', () => {
    const out = redact('custom path D:\\Work\\zhangsan\\cache broke', 'C:\\Users\\zhangsan');
    expect(out).not.toContain('zhangsan');
  });

  it('过短的用户名不做全文替换（避免把随处可见的短串乱换）', () => {
    const out = redact('ab initio parsing of abc failed', '/Users/ab');
    expect(out).toContain('ab initio');
  });

  it('普通基础设施日志不被误伤（over-redact 有代价，但不能到不可读）', () => {
    const input =
      'update check: current=1.2.3 latest=1.2.4 channel=stable elapsed=812ms status=200';
    expect(redact(input)).toBe(input);
  });

  it('同一段文本里的多个秘密都被抹掉（规则之间不互相遮挡）', () => {
    const bearer = 'tok_aaaaaaaaaaaa';
    const out = redact(`Authorization: Bearer ${bearer} | key=${FAKE.skAnt} | user=dave@x.io`);
    expect(out).not.toContain(bearer);
    expect(out).not.toContain(FAKE.skAnt);
    expect(out).not.toContain('dave@x.io');
  });

  it('规则是无状态的：同一输入连续跑两次结果一致（正则 lastIndex 不串）', () => {
    const input = `token=${FAKE.jwt} and again ${FAKE.skAnt}`;
    expect(redact(input)).toBe(redact(input));
  });

  describe('⚠️ 敏感字段名后面跟鉴权 scheme：凭证本体必须一起抹掉', () => {
    const OPAQUE = 'AbCdEf0123456789opaqueTokenBody';
    const FIELD_FORMS = [
      `authorization=Bearer ${OPAQUE}`,
      `token: Bearer ${OPAQUE}`,
      `access_token=Bearer ${OPAQUE}`,
      `credential=Basic ${OPAQUE}`,
      `secret: Token ${OPAQUE}`,
      `api_key=ApiKey ${OPAQUE}`,
      `token=bearer ${OPAQUE}.sig_part-2`,
    ];

    it.each(FIELD_FORMS)('%s', (input) => {
      const out = redact(`req failed: ${input}`);
      expect(out).not.toContain(OPAQUE);
    });

    it('AWS4-HMAC-SHA256 这类带逗号空格的凭证也整段抹掉（分隔符处收手就会漏）', () => {
      const out = redact(
        `authorization=AWS4-HMAC-SHA256 Credential=${FAKE.awsAk}/20260804, Signature=${OPAQUE}`,
      );
      expect(out).not.toContain(OPAQUE);
      expect(out).not.toContain(FAKE.awsAk);
    });

    it('规则顺序被写死：auth-scheme 必须排在 sensitive-field-kv 之前', () => {
      const names = __testing.RULES.map((r) => r.name);
      expect(names.indexOf('sensitive-field-auth-scheme')).toBeLessThan(
        names.indexOf('sensitive-field-kv'),
      );
    });

    it('不误伤没有 scheme 的普通 kv（值仍按原规则取到空白为止）', () => {
      const out = redact('update check: token=abc123 channel=stable elapsed=812ms');
      expect(out).toContain('channel=stable');
      expect(out).toContain('elapsed=812ms');
    });
  });

  describe('⚠️ util.format 渲染的带引号敏感值：连引号带内容一起抹掉', () => {
    const SECRET = 'opaqueSecretValue0123456789';
    const FORMS = [
      `metadata { token: '${SECRET}' }`,
      `ctx { password: "${SECRET}" }`,
      `probe { refresh_token: '${SECRET}' }`,
      `hdr { client_secret: '${SECRET}' }`,
      `obj { api_key: '${SECRET}', ok: true }`,
      `cookie { session_key: 'Bearer ${SECRET} extra' }`,
    ];

    it.each(FORMS)('%s', (input) => {
      expect(redact(input)).not.toContain(SECRET);
    });

    it('值里含转义引号也吃到正确的闭合引号', () => {
      expect(redact(`{ token: 'ab\\'cd${SECRET}' }`)).not.toContain(SECRET);
    });

    it('规则顺序：quoted 在 kv 之前、auth-scheme 之后', () => {
      const names = __testing.RULES.map((r) => r.name);
      expect(names.indexOf('sensitive-field-auth-scheme')).toBeLessThan(
        names.indexOf('sensitive-field-quoted'),
      );
      expect(names.indexOf('sensitive-field-quoted')).toBeLessThan(
        names.indexOf('sensitive-field-kv'),
      );
    });

    it('不误伤非敏感字段的带引号值', () => {
      const out = redact(`{ channel: 'stable', mode: 'fast' }`);
      expect(out).toContain("channel: 'stable'");
      expect(out).toContain("mode: 'fast'");
    });
  });

  describe('⚠️ 引号包起来的字段名（含 x-api-key 等带前缀/连字符的头）', () => {
    const KEY = 'opaqueApiKeyValue0123456789';
    const FORMS = [
      `{ 'x-api-key': '${KEY}' }`,
      `"x-api-key":"${KEY}"`,
      `headers { "x-api-key": "${KEY}", "content-type": "application/json" }`,
      `log \\"x-api-key\\":\\"${KEY}\\" tail`,
      `{ 'authorization': '${KEY}' }`,
      `{ "x-goog-api-key": "${KEY}" }`,
      `{ 'refresh-token': '${KEY}' }`,
    ];
    it.each(FORMS)('%s', (input) => {
      expect(redact(input)).not.toContain(KEY);
    });

    it('键名不带引号仍走原有规则（不回归）', () => {
      expect(redact(`x-api-key: ${KEY}`)).not.toContain(KEY);
      expect(redact(`token=${KEY}`)).not.toContain(KEY);
    });

    it('不误伤引号包起来的非敏感键', () => {
      const out = redact(`{ 'x-request-id': 'req-123', 'content-type': 'text/plain' }`);
      expect(out).toContain('req-123');
      expect(out).toContain('text/plain');
    });
  });
  describe('⚠️ 带前缀的字段名、命令行参数与常见令牌', () => {
    const SECRET = 'ZZfakeValue0123456789abcdefXY';
    const FORMS = [
      `ANTHROPIC_AUTH_TOKEN=${SECRET}`,
      `OPENAI_API_KEY=${SECRET}`,
      `export DB_PASSWORD=${SECRET}`,
      `authToken: ${SECRET}`,
      `ctx { botToken: '${SECRET}' }`,
      `userPassword="${SECRET}"`,
      `AWS_SECRET_ACCESS_KEY=${SECRET}`,
      `PROXY_AUTHORIZATION=Bearer ${SECRET}`,
      `--token ${SECRET}`,
      `--token=${SECRET}`,
      `cli --api-key ${SECRET} --verbose`,
      `cli --password "${SECRET} tail"`,
      `args: [ '--auth-token', '${SECRET}' ]`,
      `args ["--token","${SECRET}"]`,
      `args [\\"--token\\",\\"${SECRET}\\"]`,
      `clone failed: ${['glpat', SECRET].join('-')}`,
      `probe ${['ya29', SECRET].join('.')}`,
      `publish ${['npm', SECRET + SECRET].join('_')}`,
    ];

    it.each(FORMS)('%s', (input) => {
      expect(redact(input)).not.toContain(SECRET);
    });

    it('保留字段名和其余参数供排查', () => {
      expect(redact(`OPENAI_API_KEY=${SECRET} region=us`)).toBe(
        'OPENAI_API_KEY=<redacted:sensitive-field> region=us',
      );
      expect(redact(`cli --token ${SECRET} --verbose`)).toBe(
        'cli --token <redacted:sensitive-field> --verbose',
      );
    });

    it.each([
      'auth state hasToken=true hasRefreshToken=false',
      'usage totalTokens=1200 tokenCount: 88 maxOutputTokens=4096',
      'env npm_config_registry=https://registry.npmjs.org',
      'cli --token --verbose',
      'monkey=1 keyboard: us',
    ])('不误伤状态与计数：%s', (input) => {
      expect(redact(input)).toBe(input);
    });
  });
});

describe('截断的带引号敏感值', () => {
  const secret = 'fake-secret-value';
  const lines = `${secret}\\nline`.repeat(2_000);

  it.each([
    ['字段名', `token: "${lines}`],
    ['带引号的键', `{"token":"${lines}`],
    ['命令行参数', `tool --token "${lines}`],
    ['转义引号里的命令行参数', `[\\"--api-key\\",\\"${lines}`],
    ['Windows 路径', `tool --password "${'C\\dir'.repeat(2_000)}`],
  ])('缺少闭合引号且转义符很多时仍能很快处理完：%s', (_name, text) => {
    const start = performance.now();
    redact(text);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it.each([
    ['token: "C:\\\\secret-dir\\" tail', 'token=<redacted:sensitive-field> tail'],
    ['{"token":"secret\\\\"} tail', '{"token":<redacted:sensitive-field>} tail'],
    ['tool --token "secret\\" tail', 'tool --token <redacted:sensitive-field> tail'],
  ])('值以反斜杠结尾时仍连同引号一起抹掉：%s', (text, expected) => {
    expect(redact(text)).toBe(expected);
  });
});

describe('homeUserName', () => {
  it.each([
    ['/Users/sam', 'sam'],
    ['/home/dev', 'dev'],
    ['C:\\Users\\Admin', 'Admin'],
    ['C:\\Users\\Admin\\', 'Admin'],
  ])('%s → %s', (input, expected) => {
    expect(homeUserName(input)).toBe(expected);
  });

  it('空值返回 null', () => {
    expect(homeUserName(undefined)).toBeNull();
    expect(homeUserName('')).toBeNull();
  });
});
