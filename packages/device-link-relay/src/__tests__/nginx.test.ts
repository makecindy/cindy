import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  files: new Map<string, string>(),
  tests: 0,
  failTest: 0,
  signals: [] as number[],
  masterPid: '123',
  crashAt: '',
  crashBefore: false,
  crashed: false,
}));
const missing = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
vi.mock('node:fs', () => ({
  default: {
    statSync: (file: string) => {
      if (h.crashed) throw new Error('simulated process termination');
      if (!h.files.has(file)) throw missing();
      return {
        size: Buffer.byteLength(h.files.get(file)!),
        mode: 0o100644,
        uid: 0,
        gid: 0,
      };
    },
    existsSync: (file: string) => h.files.has(file),
    readFileSync: (file: string) => {
      if (!h.files.has(file)) throw missing();
      return h.files.get(file)!;
    },
    realpathSync: (file: string) => file,
    writeFileSync: (file: string, value: string) => {
      if (h.crashed) throw new Error('simulated process termination');
      h.files.set(file, value);
    },
    renameSync: (from: string, to: string) => {
      if (h.crashed || (to === h.crashAt && h.crashBefore)) {
        h.crashed = true;
        throw new Error('simulated process termination');
      }
      h.files.set(to, h.files.get(from)!);
      h.files.delete(from);
      if (to === h.crashAt) {
        h.crashed = true;
        throw new Error('simulated process termination');
      }
    },
    chownSync: () => {},
    mkdirSync: () => {},
    rmSync: (file: string, options?: { recursive?: boolean }) => {
      if (h.crashed) throw new Error('simulated process termination');
      for (const key of h.files.keys()) if (key === file || (options?.recursive && key.startsWith(`${file}/`))) h.files.delete(key);
    },
    readdirSync: () => [h.masterPid],
    readlinkSync: () => '/usr/sbin/nginx',
  },
}));
vi.mock('node:child_process', () => ({
  execFileSync: (binary: string, args: string[]) => {
    if (binary === 'ss') return 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:47820 0.0.0.0:*';
    if (args.includes('-T'))
      return [...h.files]
        .filter(([file]) => file.startsWith('/etc/nginx/') || file.endsWith('/http.conf'))
        .map(([file, text]) => `# configuration file ${file}:\n${text}\n`)
        .join('\n');
    if (++h.tests === h.failTest) throw new Error('invalid configuration');
    return '';
  },
}));
vi.mock('node:crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  createPrivateKey: (value: string) => value,
  X509Certificate: class {
    validTo = '2099-01-01';
    subjectAltName = 'DNS:website.example.test, DNS:www.example.test';
    subject = 'CN=website.example.test';
    constructor(private readonly cert: string) {}
    checkIP(address: string) {
      return address === '203.0.113.10';
    }
    checkHost(address: string) {
      return address === 'relay.example.test';
    }
    checkPrivateKey(key: string) {
      return this.cert === `test-cert-${key}`;
    }
  },
}));

import { manageNginx, planNginx } from '../nginx';

const main = '/etc/nginx/nginx.conf';
const site = '/etc/nginx/conf.d/website.conf';
const root = '/etc/cindy-relay/nginx';
const originalMain = 'events {}\nhttp { include /etc/nginx/conf.d/*.conf; }';
const originalSite = `server { listen 80 default_server; server_name website.example.test;
  return 301 https://$host$request_uri;
  location ^~ /.well-known/acme-challenge/ { root /var/www/acme; try_files $uri =404; }
}
server { listen 443 ssl default_server; server_name website.example.test;
  ssl_certificate /website/cert.pem; ssl_certificate_key /website/key.pem;
  root /website/public; location / { try_files $uri $uri/ /index.html; }
}`;

function plan(files: Map<string, string>) {
  return planNginx({
    main,
    files,
    address: '203.0.113.10',
    port: 47821,
    challengePort: 47822,
    ipv6: true,
    existingCertificate: true,
    certificateNames: () => [],
  });
}

it('preserves quoted JSON log delimiters and the following site patch anchor (#12427)', () => {
  const logFormat = `log_format site_total escape=json '{'
    '"uri":"$request_uri"'
    '}';\n`;
  const https = `server { listen 443 ssl; server_name 203.0.113.10;
    add_header X-Separator ";";
    return 200 '}';
  }`;
  const files = new Map([[main, originalMain], [site, logFormat + https]]);

  const { patches } = plan(files);
  const sitePatch = patches.find((patch) => patch.file === site);
  expect(sitePatch?.before).toBe(https);
  expect(sitePatch?.after).toContain('add_header X-Separator ";";');
  expect(sitePatch?.after).toContain("return 200 '}'; }");
  expect(sitePatch?.after).toContain('proxy_pass http://127.0.0.1:47821;');
});

it.each([
  ['events {} http { log_format json "{"', 'Invalid Nginx directive'],
  ['events {} http { log_format json "{";', 'Unclosed Nginx block'],
  ['events {} http { log_format json "{" }', 'Invalid Nginx directive'],
  ['events {} http { log_format json "{', 'Invalid Nginx token'],
  ['events {} http {} }', 'Invalid Nginx directive'],
])('rejects malformed configuration (%s)', (source, error) => {
  expect(() => plan(new Map([[main, source]]))).toThrow(error);
});

function material(key: string) {
  h.files.set('/var/lib/cindy-relay/tls/material.json', JSON.stringify({ cert: `test-cert-${key}`, key }));
}
function prepare(existingCertificate = false) {
  return manageNginx('prepare', {
    address: '203.0.113.10',
    ipv6: true,
    existingCertificate,
  });
}

beforeEach(() => {
  h.files = new Map([
    [main, originalMain],
    [site, originalSite],
    ['/website/cert.pem', 'original-website-cert'],
    ['/site/cert.pem', 'original-website-cert'],
    ['/proc/net/tcp', '0: 00000000:0050 00000000:0000 0A\n1: 00000000:BACC 00000000:0000 0A\n'],
    ['/proc/123/cmdline', 'nginx: master process /usr/sbin/nginx -c /etc/nginx/nginx.conf'],
  ]);
  h.tests = 0;
  h.masterPid = '123';
  h.failTest = 0;
  h.signals = [];
  h.crashAt = '';
  h.crashed = false;
  h.crashBefore = false;
  const real = process;
  vi.stubGlobal('process', {
    ...real,
    platform: 'linux',
    getuid: () => 0,
    kill: (pid: number, signal: string | number) => {
      if (signal === 0) throw Object.assign(new Error('no process'), { code: 'ESRCH' });
      h.signals.push(pid);
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['# header\r\nserver {\r\n  proxy_set_header Authorization private-test-token\r\n}', 'Invalid Nginx directive', 3, 3, 'proxy_set_header'],
  ['# header\nserver {\n  set $secret "private-test-token', 'Invalid Nginx token', 3, 15, null],
  ['# header\nserver {\n  set $secret ${private-test-token', 'Unclosed Nginx variable', 3, 15, null],
  ['# header\nserver {\n  set $secret private-test-token;', 'Unclosed Nginx block', 2, 1, 'server'],
] as const)('reports safe source coordinates for %s', (source, reason, line, column, directive) => {
  h.files.set(site, source);
  let message = '';
  try { prepare(); } catch (error) { message = (error as Error).message; }
  expect(message).toContain(`${reason} at ${JSON.stringify(site)}:${line}:${column}`);
  if (directive) expect(message).toContain(`(directive: ${directive})`);
  expect(message).not.toContain('private-test-token');
  expect(h.signals).toEqual([]);
});

it('preserves quoted log format delimiters before a server in an included file (#12427)', () => {
  const format = `log_format site_total escape=json '{' # comment with }
    '"uri":"$request_uri"' "}" ";";\n`;
  h.files.set(site, format + originalSite);
  prepare();
  expect(h.files.get(site)).toContain(format + 'server {');
  material('site-total');
  manageNginx('activate');
  expect(h.files.get(`${root}/http.conf`)).toContain('proxy_pass https://127.0.0.1:47821;');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(format + originalSite);
});

const conditionalRedirect = 'if ($http_x_forwarded_proto != https) { return 301 https://$host$request_uri; }';

it.each([
  [conditionalRedirect.replace('return 301', 'return 302'), ''],
  ['if ( $https != "on" ) { return 302 /secure; }', ''],
  ['include snippets/redirect.conf;', 'if ($scheme = http) { return 308 https://$host$request_uri; }'],
  ['if ($http_x_forwarded_proto != https) { include snippets/redirect.conf; }', 'return https://private.example.test;'],
  ['if ($http_x_forwarded_proto != https) { include snippets/redirect.conf; }', 'return 301 https://$host$request_uri;'],
  [`${conditionalRedirect} include snippets/redirect.conf;`, 'if ($scheme = http) { return 308 /secure; }'],
  [`if ($https != on) { return 302 /secure; } ${conditionalRedirect}`, ''],
])('rejects a server redirect before applying HTTP-01 configuration (%s)', (rule, snippet) => {
  h.files.set(site, `server { listen 80 default_server; ${rule} }`);
  if (snippet) h.files.set('/etc/nginx/snippets/redirect.conf', snippet);
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(
    new Error('A server-level Nginx if redirect may block HTTP-01. Move the redirect into a location that excludes /.well-known/acme-challenge/ and retry.'),
  );
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('isolates captures in another HTTP site and restores both sites on rollback', () => {
  const other = 'server { listen 80; server_name other.example.test; location ~ ^/(.+) { return 200 "$1"; } }';
  const original = `server { listen 80 default_server; ${conditionalRedirect} }\n${other}`;
  h.files.set(site, original);
  prepare();
  expect(h.files.get(site)).toContain(other);
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https) { return 301 https://$host$request_uri; }');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(original);
  expect(h.files.get(main)).toBe(originalMain);
});

it('preserves unrelated conditions, location redirects and other HTTP sites', () => {
  const other = `server { listen 80; server_name other.example.test; ${conditionalRedirect} }`;
  const rules = `if ($http_x_forwarded_proto = https) { return 301 /secure; }
    if ($scheme != http) { return 302 /other; }
    if ($uri = /legacy) { return 308 /current; }
    if ($scheme = http) { return 403; }
    location / { ${conditionalRedirect} }`;
  const source = `server { listen 80 default_server; ${rules} }\n${other}`;
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain(rules);
  expect(h.files.get(site)).toContain(other);
  expect(h.files.get(site)).toContain('proxy_pass http://127.0.0.1:47822;');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
});

it('leaves conditional HTTP redirects alone when reusing a trusted certificate', () => {
  const source = originalSite.replace('return 301 https://$host$request_uri;', conditionalRedirect);
  h.files.set(site, source);
  expect(prepare(true).existingCertificate).toBe(true);
  expect(h.files.get(site)).toContain(conditionalRedirect);
  expect(h.files.get(site)).not.toContain('cindy_relay_existing_acme');
});

it('preserves the original website and ACME webroot through certificate rotation, upgrade and removal', () => {
  const prepared = prepare();
  expect(prepared).toEqual({
    port: 47821,
    challengePort: 47822,
    existingCertificate: false,
  });
  expect(h.files.get(site)).toContain('if ($uri !~ "^/[.]well-known/acme-challenge/") { return 301 https://$host$request_uri; }');
  expect(h.files.get(site)).toContain('location @cindy_relay_existing_acme {  root /var/www/acme; try_files $uri =404;');
  expect(h.files.get(site)).toContain('ssl_certificate /website/cert.pem;');
  material('key-one');
  manageNginx('activate');
  manageNginx('commit');
  const beforeRenewal = h.files.get(`${root}/http.conf`)!;
  expect(beforeRenewal).toContain('root /website/public; location / { try_files $uri $uri/ /index.html; }');
  expect(beforeRenewal).toContain('proxy_pass https://127.0.0.1:47821;');
  expect(beforeRenewal).toContain('server_name 203.0.113.10;');
  material('key-two');
  h.masterPid = '456';
  h.files.set('/proc/456/cmdline', h.files.get('/proc/123/cmdline')!);
  manageNginx('renew');
  expect(h.signals.at(-1)).toBe(456);
  expect(h.files.get(`${root}/http.conf`)).not.toBe(beforeRenewal);
  prepare();
  manageNginx('activate');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(main)).toBe(originalMain);
  expect(h.files.get(site)).toBe(originalSite);
  expect(h.files.has(`${root}/state.json`)).toBe(false);
});

it('exempts HTTP-01 from a conditional HTTPS redirect across redeploy and removal (#20929)', () => {
  const redirect = 'return 301 https://$host$request_uri;';
  const original = originalSite.replace(redirect, `if ($http_x_forwarded_proto != "https") { ${redirect} }`);
  h.files.set(site, original);
  prepare();
  const staged = h.files.get(site)!;
  expect(staged).toContain('if ($uri ~ "^/[.]well-known/acme-challenge/")');
  expect(staged).toContain(redirect);
  material('key-one');
  manageNginx('activate');
  manageNginx('commit');
  prepare();
  expect(h.files.get(site)).toBe(staged);
  manageNginx('activate');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(original);
});

it('refuses to rewrite a conditional redirect with additional effects before applying patches', () => {
  const original = 'server { listen 80; if ($http_x_forwarded_proto != https) { set $flag 1; return 301 https://$host$request_uri; } }';
  h.files.set(site, original);
  expect(() => prepare()).toThrow(/conditional redirect/);
  expect(h.files.get(site)).toBe(original);
  expect(h.files.get(main)).toBe(originalMain);
});

it('keeps unrelated conditions intact and exempts only relay APIs in the cloned TLS site', () => {
  const unrelated = 'if ($arg_preview) { return 301 /preview; }';
  const original = `server { listen 80; ${unrelated} if ($http_x_forwarded_proto != https) { return 301 https://$host$request_uri; } }`;
  const result = plan(new Map([[main, originalMain], [site, original]]));
  expect(result.patches.find((patch) => patch.file === site)?.after).toContain(unrelated);
  expect(result.tlsServer).toContain(unrelated);
  expect(result.tlsServer).toContain('if ($uri ~ "^/api/(?:device-link|agent-net)/")');
  expect(result.tlsServer).not.toContain('acme-challenge');
});

it('refuses to clear numbered captures used by a conditional redirect', () => {
  h.files.set(site, `server { listen 80;
    if ($host ~ ^([^.]+)) { set $tenant $1; }
    if ($http_x_forwarded_proto != https) { return 301 https://$host/$1; }
  }`);
  expect(() => prepare()).toThrow(/conditional redirect/);
});

const tenantCapture = 'if ($host ~ ^([^.]+)) { set $saved $1; }';
const tenantLocation = 'location /catalog { return 200 "tenant=$1"; }';
const includedLocation = 'location /catalog { include snippets/catalog.conf; }';
const skuLocation = 'location ~ ^/sku/([a-z]+)$ { return 200 "sku=$1"; }';
const blogLocation = 'location ~ ^/blog/(.+)$ { return 200 "post=$1"; }';

it.each([
  ['HTTP before', '80', false, true, blogLocation],
  ['HTTP after', '80', false, false, 'location ~* ^/sku/(.+)$ { return 200 "sku=$1"; }'],
  ['existing TLS before', '443 ssl', true, true, blogLocation],
  ['existing TLS after', '443 ssl', true, false, skuLocation],
  ['cloned TLS before', '443 ssl', false, true, skuLocation],
  ['cloned TLS after', '443 ssl', false, false, 'location ~*^/two/(.+)/(.+)$ { return 200 "$2-$1"; }'],
] as const)('keeps captures returned by the matching regex location (%s)', (_, listen, existingCertificate, before, location) => {
  const rules = before ? `${location} ${conditionalRedirect}` : `${conditionalRedirect} ${location}`;
  const certificate = listen === '80' ? '' : 'ssl_certificate /site/cert.pem; ssl_certificate_key /site/key.pem;';
  const source = `server { listen ${listen}; ${certificate} ${tenantCapture} ${rules} }`;
  h.files.set(site, source);
  expect(prepare(existingCertificate).existingCertificate).toBe(existingCertificate);
  if (listen === '80') {
    expect(h.files.get(site)).toContain(location);
    expect(h.files.get(site)).toContain('if ($uri ~ "^/[.]well-known/acme-challenge/")');
  }
  if (!existingCertificate) material('key-one');
  manageNginx('activate');
  const tls = h.files.get(existingCertificate ? site : `${root}/http.conf`);
  expect(tls).toContain(location);
  expect(tls).toContain('if ($uri ~ "^/api/(?:device-link|agent-net)/")');
  manageNginx('rollback');
  expect(h.files.get(main)).toBe(originalMain);
  expect(h.files.get(site)).toBe(source);
});

it.each([
  ['HTTP before', '80', `${tenantLocation} ${conditionalRedirect}`, false],
  ['HTTP after', '80', `${conditionalRedirect} ${tenantLocation}`, false],
  ['include before', '80', `${includedLocation} ${conditionalRedirect}`, false],
  ['include after', '80', `${conditionalRedirect} ${includedLocation}`, false],
  ['include range', '80', `location /catalog { include snippets/tenant[0-9].conf; } ${conditionalRedirect}`, false],
  ['inherited root', '80', `root /var/www/$1; ${conditionalRedirect}`, false],
  ['sibling', '80', `${skuLocation} ${tenantLocation} ${conditionalRedirect}`, false],
  ['regex include', '80', `location ~ ^/sku/(.+)$ { include snippets/catalog.conf; } ${conditionalRedirect}`, false],
  ['nested regex', '80', `location / { ${skuLocation} } ${conditionalRedirect}`, false],
  ['indirect value', '80', `location ~ ^/sku/(.+)$ { return 200 "$host=$1"; } ${conditionalRedirect}`, false],
  ['extra rewrite', '80', `location ~ ^/sku/(.+)$ { set $v $1; return 200 $v; } ${conditionalRedirect}`, false],
  ['existing TLS', '443 ssl', `${includedLocation} ${conditionalRedirect}`, true],
  ['cloned TLS', '443 ssl', `${includedLocation} ${conditionalRedirect}`, false],
] as const)('rejects a late numbered capture before applying a conditional redirect (%s)', (_, listen, rules, existingCertificate) => {
  h.files.set(site, `server { listen ${listen}; ${tenantCapture} ${rules} }`);
  h.files.set('/etc/nginx/snippets/catalog.conf', 'include snippets/catalog/*.conf;');
  h.files.set('/etc/nginx/snippets/catalog/result.conf', 'return 200 "tenant=$1";');
  h.files.set('/etc/nginx/snippets/tenant1.conf', 'return 200 "tenant=$1";');
  const before = new Map(h.files);
  expect(() => prepare(existingCertificate)).toThrow('Cannot safely preserve the Nginx conditional redirect');
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('preserves captures saved before a redirect and ignores comments and unrelated sites', () => {
  const source = `server { listen 80 default_server; ${tenantCapture}
    ${includedLocation}
    ${conditionalRedirect}
    # $1 is already saved
  }
  server { listen 80; server_name other.example.test; location / { include snippets/catalog/other/result.conf; } }`;
  h.files.set(site, source);
  h.files.set('/etc/nginx/snippets/catalog.conf', 'include snippets/catalog/*.conf;');
  h.files.set('/etc/nginx/snippets/catalog/result.conf', 'return 200 "tenant=$saved";');
  h.files.set('/etc/nginx/snippets/catalog/other/result.conf', 'return 200 "tenant=$1";');
  expect(prepare().existingCertificate).toBe(false);
  expect(h.files.get(site)).toContain('if ($uri ~ "^/[.]well-known/acme-challenge/")');
  expect(h.files.get(site)).toContain(includedLocation);
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
});

it('detects recursive includes across nested location blocks when checking captures', () => {
  h.files.set(site, `server { listen 80; ${includedLocation} ${conditionalRedirect} }`);
  h.files.set('/etc/nginx/snippets/catalog.conf', 'location /catalog/sub { include snippets/catalog.conf; }');
  expect(() => prepare()).toThrow('Recursive Nginx include');
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('rejects a conditional redirect when the preserved HTTP-01 fallback uses a numbered capture', () => {
  const source = originalSite
    .replace('return 301 https://$host$request_uri;', `if ($host ~ ^([^.]+)) { set $tenant $1; } ${conditionalRedirect}`)
    .replace('root /var/www/acme;', 'root /var/www/acme/$1;');
  h.files.set(site, source);
  const before = new Map(h.files);
  expect(() => prepare()).toThrow('Cannot safely preserve the Nginx conditional redirect');
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it.each([
  ['direct', 'return 200 "tenant=$1";'],
  ['included', 'include snippets/tenant.conf;'],
])('rejects %s capture references in a location declared before a conditional redirect', (_, handler) => {
  if (handler.startsWith('include')) h.files.set('/etc/nginx/snippets/tenant.conf', 'return 200 "tenant=$1";');
  h.files.set(site, `server { listen 80;
    if ($host ~ ^([^.]+)) { set $matched 1; }
    location / { ${handler} }
    ${conditionalRedirect}
  }`);
  const before = new Map(h.files);
  expect(() => prepare()).toThrow('Cannot safely preserve the Nginx conditional redirect');
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('rejects an existing variable used by the conditional redirect guard', () => {
  h.files.set(site, `server { listen 80; set $cindy_relay_forwarded_proto original;
    if ($http_x_forwarded_proto != https) { return 301 https://$host$request_uri; }
  }`);
  expect(() => prepare()).toThrow(/conditional redirect/);
});

it('keeps HTTP validation working when one server block listens on both 80 and 443', () => {
  h.files.set(
    site,
    'server { listen 80; listen 443 ssl; server_name 203.0.113.10; ssl_certificate /site/cert.pem; ssl_certificate_key /site/key.pem; return 301 https://www.example.test$request_uri; }',
  );
  const original = h.files.get(site);
  prepare();
  expect(h.files.get(site)).toContain('proxy_pass http://127.0.0.1:47822;');
  expect(h.files.get(site)).toContain('ssl_certificate /site/cert.pem;');
  material('key-one');
  manageNginx('activate');
  expect(h.files.get(site)).toContain('ssl_certificate /site/cert.pem;');
  expect(h.files.get(`${root}/http.conf`)).toContain('server_name website.example.test www.example.test;');
  expect(h.files.get(`${root}/http.conf`)).toContain('proxy_pass https://127.0.0.1:47821;');
  manageNginx('commit');
  material('key-two');
  manageNginx('renew');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(original);
});

it('uses the already trusted website certificate without replacing or requesting one', () => {
  prepare(true);
  expect(h.files.get(site)).toContain('proxy_pass http://127.0.0.1:47821;');
  expect(h.files.get(site)).toContain('ssl_certificate /website/cert.pem;');
  expect(h.files.get(site)).not.toContain('cindy_relay_existing_acme');
  manageNginx('activate');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(originalSite);
});

it('opens HTTP validation before requesting a certificate when Nginx only serves HTTPS', () => {
  const httpsOnly = originalSite.slice(originalSite.indexOf('server { listen 443'));
  h.files.set(site, httpsOnly);
  prepare();
  const beforeCertificate = h.files.get(`${root}/http.conf`)!;
  expect(beforeCertificate).toContain('listen 0.0.0.0:80;');
  expect(beforeCertificate).toContain('proxy_pass http://127.0.0.1:47822;');
  expect(beforeCertificate).not.toContain('listen 443');
  material('key-one');
  manageNginx('activate');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(httpsOnly);
});

it('restores the complete original configuration after failed validation and automatically recovers an interrupted deployment', () => {
  h.failTest = 1;
  expect(() => prepare()).toThrow('previous configuration retained');
  expect(h.files.get(main)).toBe(originalMain);
  expect(h.files.get(site)).toBe(originalSite);
  h.failTest = 0;
  prepare();
  prepare();
  material('key-one');
  manageNginx('activate');
  manageNginx('rollback');
  expect(h.files.get(main)).toBe(originalMain);
  expect(h.files.get(site)).toBe(originalSite);
});

it('rejects a conflicting API route before changing the site', () => {
  const conflict = 'server { listen 443 ssl; server_name 203.0.113.10; location /api/device-link/ { return 418; } }';
  h.files.set(site, conflict);
  expect(() => prepare(true)).toThrow('already serves');
  expect(h.files.get(main)).toBe(originalMain);
  expect(h.files.get(site)).toBe(conflict);
});

it('retains the backup and administrator edits made while the certificate was being requested', () => {
  prepare();
  const edited = h.files.get(site)! + '\n# administrator edit\n';
  h.files.set(site, edited);
  material('key-one');
  expect(() => manageNginx('activate')).toThrow('configuration changed');
  expect(() => manageNginx('rollback')).toThrow('configuration changed');
  expect(h.files.get(site)).toBe(edited);
  expect(h.files.has(`${root}/pending.json`)).toBe(true);
});

it('restores a separate HTTPS file after activation fails and preserves other certificate aliases on retry', () => {
  const tlsFile = '/etc/nginx/conf.d/tls.conf';
  const originalTls =
    'server { listen 443 ssl; server_name relay.example.test www.example.test; ssl_certificate /site/cert.pem; ssl_certificate_key /site/key.pem; root /website/public; }';
  const originalHttp = 'server { listen 80; server_name relay.example.test; return 301 https://$host$request_uri; }';
  h.files.set(site, originalHttp);
  h.files.set(tlsFile, originalTls);
  const domain = () => manageNginx('prepare', { address: 'relay.example.test' });
  domain();
  material('key-one');
  h.failTest = h.tests + 1;
  expect(() => manageNginx('activate')).toThrow('previous configuration retained');
  expect(h.files.get(tlsFile)).toBe(originalTls);
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(originalHttp);
  h.failTest = 0;
  domain();
  manageNginx('activate');
  expect(h.files.get(tlsFile)).toContain('server_name relay.example.test www.example.test;');
  expect(h.files.get(tlsFile)).toContain('ssl_certificate /site/cert.pem;');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(tlsFile)).toBe(originalTls);
});

it('keeps the implicit TLS default when adding a domain relay', () => {
  const implicit = originalSite.replace('443 ssl default_server', '443 ssl').replace('server_name website.example.test;', 'server_name _;');
  h.files.set(site, implicit);
  manageNginx('prepare', { address: 'relay.example.test', resolvedAddresses: ['203.0.113.10'] });
  material('key-one');
  manageNginx('activate');
  expect(h.files.get(site)).toContain('listen 443 ssl default_server;');
  expect(h.files.get(site)).toContain('ssl_certificate /website/cert.pem;');
  expect(h.files.get(`${root}/http.conf`)).toContain('listen 0.0.0.0:443 ssl;');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(implicit);
});

it.each([
  ['', '203.0.113.10'],
  ['listen 203.0.113.10;', '203.0.113.10'],
  ['listen [2001:db8::10];', '2001:db8::10'],
])('preserves the HTTP website with a default listen port (%s)', (listen, resolved) => {
  const implicit = originalSite.replace('listen 80 default_server;', listen);
  h.files.set(site, implicit);
  manageNginx('prepare', { address: 'relay.example.test', resolvedAddresses: [resolved] });
  expect(h.files.get(site)).toContain('proxy_pass http://127.0.0.1:47822;');
  expect(h.files.get(`${root}/http.conf`)).not.toContain('proxy_pass http://127.0.0.1:47822;');
  material('key-one');
  manageNginx('activate');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(implicit);
});

it('uses the matching specific socket and leaves other IP defaults and HTTP sites intact', () => {
  const unrelated =
    'server { listen 203.0.113.11:80; server_name _; return 200 other-http; }\nserver { listen 203.0.113.11:443 ssl; server_name a.example.test; }\nserver { listen 203.0.113.11:443 ssl default_server; server_name _; }';
  const targeted =
    'server { listen 203.0.113.10:443 ssl default_server; server_name website.example.test; ssl_certificate /website/cert.pem; ssl_certificate_key /website/key.pem; }';
  h.files.set(site, targeted + '\n' + unrelated);
  prepare();
  expect(h.files.get(site)).toContain(unrelated);
  material('key-one');
  manageNginx('activate');
  expect(h.files.get(site)).toContain(unrelated);
  expect(h.files.get(`${root}/http.conf`)).toContain('listen 203.0.113.10:443 ssl default_server;');
  expect(h.files.get(`${root}/http.conf`)).toContain('listen 203.0.113.10:80;');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(targeted + '\n' + unrelated);
});

it.each(['203.0.113.10', 'relay.example.test'])('opens an unbound port on a wildcard for a NAT public address (%s)', (address) => {
  const httpOnly = originalSite.slice(0, originalSite.indexOf('server { listen 443'));
  h.files.set(site, httpOnly);
  manageNginx('prepare', { address, resolvedAddresses: ['203.0.113.10'] });
  material('key-one');
  manageNginx('activate');
  expect(h.files.get(`${root}/http.conf`)).toContain('listen 0.0.0.0:443 ssl');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(httpOnly);
});

it('keeps a shared server name on HTTP and unrelated TLS sockets when replacing only the target certificate', () => {
  const shared = 'server { listen 203.0.113.10:80; listen 203.0.113.10:443 ssl; listen 203.0.113.11:443 ssl; server_name relay.example.test; ssl_certificate /site/cert.pem; ssl_certificate_key /site/key.pem; root /website/public; }';
  const other = 'server { listen 203.0.113.11:443 ssl default_server; server_name _; }';
  h.files.set(site, other + '\n' + shared);
  manageNginx('prepare', { address: 'relay.example.test', resolvedAddresses: ['203.0.113.10'] });
  material('key-one');
  manageNginx('activate');
  expect(h.files.get(site)).toContain('server_name relay.example.test;');
  expect(h.files.get(site)).toContain(other);
  expect(h.files.get(`${root}/http.conf`)).toContain('listen 203.0.113.10:443 ssl;');
  expect(h.files.get(`${root}/http.conf`)).not.toContain('listen 203.0.113.11:443');
  manageNginx('commit');
  manageNginx('remove');
  expect(h.files.get(site)).toBe(other + '\n' + shared);
});

it.each([
  ['prepare', true],
  ['prepare', false],
  ['activate', false],
  ['remove', false],
] as const)(
  'recovers termination during %s (before rename: %s) without mistaking its own writes for administrator edits',
  (phase, before) => {
    if (phase !== 'prepare') {
      prepare();
      material('key-one');
    }
    if (phase === 'remove') {
      manageNginx('activate');
      manageNginx('commit');
    }
    h.crashAt = phase === 'prepare' ? site : `${root}/http.conf`;
    h.crashBefore = before;
    expect(() => (phase === 'prepare' ? prepare() : manageNginx(phase))).toThrow('simulated process termination');
    h.crashed = false;
    h.crashAt = '';
    prepare();
    material('key-one');
    manageNginx('activate');
    manageNginx('commit');
    manageNginx('remove');
    expect(h.files.get(site)).toBe(originalSite);
    expect(h.files.get(main)).toBe(originalMain);
  },
);

it('retains administrator changes made after a process terminates during prepare', () => {
  h.crashAt = site;
  expect(() => prepare()).toThrow('simulated process termination');
  h.crashed = false;
  h.crashAt = '';
  const edited = h.files.get(site)! + '\n# administrator change after interruption\n';
  h.files.set(site, edited);
  expect(() => prepare()).toThrow('configuration changed');
  expect(h.files.get(site)).toBe(edited);
  expect(h.files.has(`${root}/pending.json`)).toBe(true);
});

it('journals the staged service unit and restores the previous unit when deployment rolls back', () => {
  const unit = '/etc/systemd/system/cindy-relay.service';
  h.files.set(unit, '[Service]\nExecStart=previous-relay\n');
  prepare();
  h.files.set(`${unit}.new`, '[Service]\nExecStart=new-relay\n');
  manageNginx('configure-service');
  expect(h.files.get(unit)).toContain('ExecStart=new-relay');
  material('key-one');
  manageNginx('activate');
  manageNginx('rollback');
  expect(h.files.get(unit)).toBe('[Service]\nExecStart=previous-relay\n');
  expect(h.files.get(site)).toBe(originalSite);
});

it('exempts HTTP-01 from the exact conditional redirect of the default HTTP site and restores it (#21020)', () => {
  const source = `server { listen 80 default_server; ${conditionalRedirect} }`;
  h.files.set(site, source);
  prepare();
  const staged = h.files.get(site)!;
  expect(staged).toContain(`set $cindy_relay_forwarded_proto $http_x_forwarded_proto;
if ($uri ~ "^/[.]well-known/acme-challenge/") { set $cindy_relay_forwarded_proto https; }
if ($cindy_relay_forwarded_proto != https) { return 301 https://$host$request_uri; }`);
  expect(staged).not.toContain(conditionalRedirect);
  expect(staged).toContain('proxy_pass http://127.0.0.1:47822;');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
  expect(h.files.get(main)).toBe(originalMain);
});

it('refuses to clear numbered captures used by the preserved HTTP-01 fallback', () => {
  const source = originalSite
    .replace('return 301 https://$host$request_uri;', `if ($host ~ ^([^.]+)) { set $tenant $1; } ${conditionalRedirect}`)
    .replace('root /var/www/acme;', 'root /var/www/acme/$1;');
  h.files.set(site, source);
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

const siteTenantCapture = 'if ($host ~ ^([^.]+)) { set $tenant $1; }';

it.each([
  ['an inherited root before the condition', `root /var/www/acme/$1; ${siteTenantCapture} ${conditionalRedirect}`, '', ''],
  ['a quoted braced root after the condition', `${siteTenantCapture} ${conditionalRedirect} root "/var/www/acme/\${1}";`, '', ''],
  ['an included location rule', `${siteTenantCapture} ${conditionalRedirect} location /tenant/ { include snippets/tenant.conf; }`, "alias '/srv/$1/';", ''],
  ['an HTTP-level root', `${siteTenantCapture} ${conditionalRedirect}`, '', "root '/var/www/acme/$1';"],
])('refuses to clear numbered captures read by %s', (_name, rules, snippet, httpRule) => {
  h.files.set(
    site,
    originalSite.replace('return 301 https://$host$request_uri;', rules).replace('root /var/www/acme; try_files', 'try_files'),
  );
  if (snippet) h.files.set('/etc/nginx/snippets/tenant.conf', snippet);
  if (httpRule) h.files.set(main, originalMain.replace('http {', `http { ${httpRule}`));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('keeps the conditional redirect exemption when captures are read before it or by their own regex', () => {
  const rules = `${siteTenantCapture} root /var/www/acme/$tenant; ${conditionalRedirect}
  rewrite ^/old/(.*)$ /new/$1 permanent;
  if ($request_uri ~ ^/p/([0-9]+)) { return 301 /post/$1; }
  location ~ ^/u/([^/]+)/ { alias /srv/users/$1/; }`;
  const source = originalSite.replace('return 301 https://$host$request_uri;', rules);
  h.files.set(site, source);
  prepare();
  const staged = h.files.get(site)!;
  expect(staged).toContain('if ($cindy_relay_forwarded_proto != https) { return 301 https://$host$request_uri; }');
  expect(staged).toContain(`${siteTenantCapture} root /var/www/acme/$tenant;`);
  expect(staged).toContain('location ~ ^/u/([^/]+)/ { alias /srv/users/$1/; }');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
});

it('preserves matches that clear a prior capture even without creating new groups', () => {
  const rules = `${siteTenantCapture} ${conditionalRedirect}
  rewrite ^/old/ /new/$1 permanent;
  if ($uri ~ ^/p/) { return 301 /post/$1; }
  location ~ ^/u/ { alias /srv/users/$1/; }`;
  const source = originalSite.replace('return 301 https://$host$request_uri;', rules);
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https)');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
});

function mappedAcmeSite(acmeRoot: string) {
  return originalSite
    .replace('return 301 https://$host$request_uri;', `${siteTenantCapture} ${conditionalRedirect}`)
    .replace('root /var/www/acme;', acmeRoot);
}

it.each([
  ['a lazy map value', 'map $scheme $acme_root { default /var/www/acme/$1; }', 'root $acme_root;', {}],
  [
    'a braced map chain in an included file',
    '',
    'root ${acme_root};',
    { '/etc/nginx/conf.d/acme-map.conf': 'map $scheme $acme_base { default /var/www/acme/$1; }\nmap $host $acme_root { default ${acme_base}/challenge; }' },
  ],
  ['a map input', 'map "$1" $acme_root { default /var/www/acme; }', 'root $acme_root;', {}],
  ['an included map entry', 'map $scheme $acme_root { include snippets/acme-map.conf; }', 'root $acme_root;', { '/etc/nginx/snippets/acme-map.conf': 'default /var/www/acme/$1;' }],
  ['a cyclic map', 'map $acme_b $acme_a { default $acme_b; } map $acme_a $acme_b { default /var/www/acme/$1; }', 'root $acme_a;', {}],
  ['an escaped literal map key', 'map $host $acme_root { \\~literal /var/www/acme/$1; default /var/www/acme; }', 'root $acme_root;', {}],
  ['a quoted escaped literal map key', 'map $host $acme_root { "\\~literal" /var/www/acme/$1; default /var/www/acme; }', 'root $acme_root;', {}],
] as const)('refuses to clear numbered captures read through %s', (_name, httpRules, acmeRoot, extra) => {
  h.files.set(main, originalMain.replace('http {', `http { ${httpRules}`));
  h.files.set(site, mappedAcmeSite(acmeRoot));
  for (const [file, text] of Object.entries(extra)) h.files.set(file, text);
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('ignores unused maps, maps read only by other servers and map captures of their own regex', () => {
  const maps = `map $scheme $unused_root { default /var/www/$1; }
    map $scheme $other_root { default /var/www/$1; }
    map $host $acme_root { ~^([^.]+)[.] /var/www/acme/$1; default /var/www/acme; }`;
  const mainSource = originalMain.replace('http {', `http { ${maps}`);
  const source = `${mappedAcmeSite('root $acme_root;')}\nserver { listen 80; server_name other.example.test; root $other_root; }`;
  h.files.set(main, mainSource);
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https) { return 301 https://$host$request_uri; }');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
  expect(h.files.get(main)).toBe(mainSource);
});

it('checks an inherited header when the server merges its own headers', () => {
  h.files.set(main, originalMain.replace('http {', 'http { add_header X-Observed "tenant-[$1]" always;'));
  h.files.set(site, mappedAcmeSite('root /var/www/acme;').replace(
    'server_name website.example.test;',
    'server_name website.example.test; add_header_inherit merge; add_header X-Site relay;',
  ));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('only scans HTTP-level captures that the rewritten server still inherits', () => {
  const capturedMain = originalMain.replace('http {', 'http { root /var/www/$1;');
  const https = (root: string) => `server { listen 443 ssl; server_name 203.0.113.10; ${root} ${siteTenantCapture} ${conditionalRedirect} }`;
  const reused = plan(new Map([[main, capturedMain], [site, https('root /srv/relay;')]]));
  expect(reused.existingCertificate).toBe(true);
  expect(reused.patches.find((patch) => patch.file === site)?.after).toContain('if ($uri ~ "^/api/(?:device-link|agent-net)/")');
  expect(() => plan(new Map([[main, capturedMain], [site, https('')]]))).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  h.files.set(main, capturedMain);
  h.files.set(site, mappedAcmeSite('root /var/www/acme;').replace('server_name website.example.test;', 'server_name website.example.test; root /srv/site;'));
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https)');
});

it('only scans HTTP-level proxy headers when the TLS server inherits them', () => {
  const config = originalMain.replace('http {', 'http { proxy_set_header X-Tenant $1;');
  const https = (headers: string) => `server { listen 443 ssl; server_name 203.0.113.10; ${headers} ${siteTenantCapture} ${conditionalRedirect}
    location / { proxy_pass http://127.0.0.1:8080; } }`;
  const reused = plan(new Map([[main, config], [site, https('proxy_set_header X-Other fixed;')]]));
  expect(reused.existingCertificate).toBe(true);
  expect(reused.patches.find((patch) => patch.file === site)?.after).toContain('if ($cindy_relay_forwarded_proto != https)');
  expect(() => plan(new Map([[main, config], [site, https('')]]))).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
});

it.each([
  ['default replacement', '', 'add_header X-Site relay;'],
  ['explicit replacement', 'add_header_inherit merge;', 'add_header_inherit on; add_header X-Site relay;'],
  ['disabled inheritance', '', 'add_header_inherit off;'],
])('disregards inactive HTTP headers with %s', (_name, httpMode, serverRules) => {
  const config = originalMain.replace('http {', `http { ${httpMode} add_header X-Observed "tenant-[$1]" always;`);
  const source = mappedAcmeSite('root /var/www/acme;').replace('server_name website.example.test;', `server_name website.example.test; ${serverRules}`);
  h.files.set(main, config);
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https)');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
  expect(h.files.get(main)).toBe(config);
});

it.each([
  ['a braced capture', '', 'root "/var/www/acme/${1}";'],
  ['a header merged by HTTP settings', 'add_header_inherit merge; add_header X-Observed "$1";', 'add_header X-Site relay;'],
  ['a map used as a regex input', 'map $scheme $lookup { default $1; }', 'if ($lookup ~ ^(.+)) { return 301 /post/$1; }'],
  ['a negated match', '', 'if ($request_uri !~ ^/old/) { return 301 /post/$1; }'],
])('leaves configuration intact for %s', (_name, httpRules, rules) => {
  h.files.set(main, originalMain.replace('http {', `http { ${httpRules}`));
  h.files.set(site, mappedAcmeSite('root /var/www/acme;').replace(conditionalRedirect, `${conditionalRedirect} ${rules}`));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow('Cannot safely preserve the Nginx conditional redirect');
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

const limitZones = 'limit_req_zone $1 zone=tenant_req:1m rate=1r/s; limit_conn_zone $1 zone=tenant_conn:1m; '
  + 'limit_req_zone $binary_remote_addr zone=plain_req:1m rate=5r/s; ';
const otherServer = (directive: string) => `\nserver { listen 80; server_name other.example.test; ${directive} }`;
const limitedSite = (serverDirective: string, locationRule = '') => mappedAcmeSite('root /var/www/acme;')
  .replace('server_name website.example.test;', `server_name website.example.test; ${serverDirective} location /assets/ { ${locationRule} }`);

it.each([
  ['zones that no server references', '', ''],
  ['zones read only by another server', '', otherServer('limit_req zone=tenant_req; limit_conn tenant_conn 2;')],
  ['an unrelated zone of the same limit type', 'limit_req zone=plain_req burst=5;', ''],
] as const)('keeps numbered-capture limit zones that the selected site does not use: %s', (_name, serverDirective, extra) => {
  const mainSource = originalMain.replace('http {', `http { ${limitZones}`);
  const source = limitedSite(serverDirective) + extra;
  h.files.set(main, mainSource);
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https) { return 301 https://$host$request_uri; }');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
  expect(h.files.get(main)).toBe(mainSource);
});

it.each([
  ['a server limit_req', '', 'limit_req zone=tenant_req burst=5;', ''],
  ['a server limit_conn', '', 'limit_conn tenant_conn 2;', ''],
  ['an inherited http limit_req', 'limit_req zone=tenant_req;', '', ''],
  ['an inherited http limit_conn', 'limit_conn tenant_conn 2;', '', ''],
  ['its own location limit_req', '', '', 'limit_req zone=tenant_req;'],
  ['its own location limit_conn', '', '', 'limit_conn tenant_conn 2;'],
] as const)('refuses to clear numbered captures read by %s', (_name, httpDirective, serverDirective, locationRule) => {
  h.files.set(main, originalMain.replace('http {', `http { ${limitZones}${httpDirective}`));
  h.files.set(site, limitedSite(serverDirective, locationRule));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it.each([
  ['an unused declaration', 'limit_req_zone "$1" zone=unrelated:1m rate=1r/s;', ''],
  ['a request override', 'limit_req zone=tenant_req;', 'limit_req zone=plain_req;'],
  ['a connection override', 'limit_conn tenant_conn 2;', 'limit_conn plain_conn 3;'],
] as const)('allows existing TLS reuse with %s outside the effective limits', (_, inherited, local) => {
  const http = originalMain.replace('http {', 'http { ' + limitZones
    + 'limit_conn_zone $binary_remote_addr zone=plain_conn:1m; ' + inherited);
  const https = `server { listen 443 ssl; server_name 203.0.113.10; ${local} ${siteTenantCapture} ${conditionalRedirect} }`;
  const reused = plan(new Map([[main, http], [site, https]]));
  expect(reused.existingCertificate).toBe(true);
  expect(reused.patches.find((patch) => patch.file === site)?.after).toContain('if ($cindy_relay_forwarded_proto != https)');
});

it('follows numbered captures through a limit zone key in an included location', () => {
  const http = originalMain.replace('http {', 'http { map $host $zone_id { default $1; } limit_req_zone $zone_id zone=selected:1m rate=1r/s;');
  const https = `server { listen 443 ssl; server_name 203.0.113.10; ${siteTenantCapture} ${conditionalRedirect}
    location / { include snippets/limits.conf; } }`;
  expect(() => plan(new Map([[main, http], [site, https], ['/etc/nginx/snippets/limits.conf', 'limit_req burst=2 zone=selected;']]))).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
});

it('rejects a request limit whose key reads a split variable through a map', () => {
  const rules = 'split_clients "$1" $lane { 50% a; * b; } map $host $pool_key { default $lane; } '
    + 'limit_req_zone $pool_key zone=keyed:1m rate=1r/s;';
  const http = originalMain.replace('http {', 'http { ' + rules);
  const https = `server { listen 443 ssl; server_name 203.0.113.10; ${siteTenantCapture} ${conditionalRedirect}
    limit_req zone=keyed; }`;
  expect(() => plan(new Map([[main, http], [site, https]]))).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
});

it('refuses to clear numbered captures read directly by split_clients', () => {
  h.files.set(main, originalMain.replace('http {', 'http { split_clients "$1" $acme_root { 50% /var/www/acme/one; * /var/www/acme/two; }'));
  h.files.set(site, mappedAcmeSite('root $acme_root;'));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it('refuses to clear numbered captures read by split_clients through a map', () => {
  const maps = `map $host $split_source { default $1; }
    split_clients $split_source $acme_root { 50% /var/www/acme/one; * /var/www/acme/two; }`;
  h.files.set(main, originalMain.replace('http {', `http { ${maps}`));
  h.files.set(site, mappedAcmeSite('root $acme_root;'));
  const before = new Map(h.files);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files).toEqual(before);
  expect(h.tests).toBe(0);
  expect(h.signals).toEqual([]);
});

it.each([
  ['directly', 'split_clients "$1" $unused_split { 50% /var/www/acme/one; * /var/www/acme/two; }'],
  ['through a map', 'map $host $split_source { default $1; } split_clients $split_source $unused_split { 50% /var/www/acme/one; * /var/www/acme/two; }'],
] as const)('allows unreferenced split_clients to read numbered captures %s', (_name, rules) => {
  const source = mappedAcmeSite('root /var/www/acme;');
  h.files.set(main, originalMain.replace('http {', `http { ${rules} log_format other $unused_split;`));
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https)');
  manageNginx('rollback');
  expect(h.files.get(site)).toBe(source);
});

it.each(['http', 'server', 'location'] as const)('checks a capture-dependent log format used at %s scope', (scope) => {
  const log = 'access_log /var/log/nginx/site.log captures;';
  const format = 'split_clients "$1" $lane { 50% a; * b; } log_format captures $lane;';
  h.files.set(main, originalMain.replace('http {', `http { ${format} ${scope === 'http' ? log : ''}`));
  const serverLog = scope === 'location' ? `location /logged { ${log} }` : scope === 'server' ? log : '';
  const source = mappedAcmeSite('root /var/www/acme;')
    .replace(conditionalRedirect, `${conditionalRedirect} ${serverLog}`);
  h.files.set(site, source);
  expect(() => prepare()).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  expect(h.files.get(site)).toBe(source);
});

it('ignores an inherited log format when logging is disabled for the target server', () => {
  const logging = 'log_format captures $1; access_log /var/log/nginx/site.log captures;';
  h.files.set(main, originalMain.replace('http {', `http { ${logging}`));
  const source = mappedAcmeSite('root /var/www/acme;').replace(conditionalRedirect, `${conditionalRedirect} access_log off;`);
  h.files.set(site, source);
  prepare();
  expect(h.files.get(site)).toContain('if ($cindy_relay_forwarded_proto != https)');
});

it('keeps a referenced split_clients fed by non-numeric input', () => {
  const mainSource = originalMain.replace('http {', 'http { split_clients "client-$host" $acme_root { 50% /var/www/acme/one; * /var/www/acme/two; }');
  const source = `server { listen 443 ssl; server_name 203.0.113.10; root $acme_root; ${siteTenantCapture} ${conditionalRedirect} }`;
  const result = plan(new Map([[main, mainSource], [site, source]]));
  expect(result.patches.find((patch) => patch.file === site)?.after).toContain('if ($cindy_relay_forwarded_proto != https)');
});

it('refuses to clear numbered captures read by a zone-prefixed limit key', () => {
  for (const [declaration, use] of [
    ['limit_req_zone zone=$1 zone=tenant_req:1m rate=1r/s;', 'limit_req zone=tenant_req;'],
    ['limit_conn_zone zone=$1 zone=tenant_conn:1m;', 'limit_conn tenant_conn 2;'],
  ] as const) {
    const http = originalMain.replace('http {', `http { ${declaration}`);
    const https = `server { listen 443 ssl; server_name 203.0.113.10; ${siteTenantCapture} ${conditionalRedirect} ${use} }`;
    expect(() => plan(new Map([[main, http], [site, https]]))).toThrow(/Cannot safely preserve the Nginx conditional redirect/);
  }
});

it('allows unused zone-prefixed limit keys that read numbered captures', () => {
  for (const declaration of [
    'limit_req_zone zone=$1 zone=tenant_req:1m rate=1r/s;',
    'limit_conn_zone zone=$1 zone=tenant_conn:1m;',
  ] as const) {
    const http = originalMain.replace('http {', `http { ${declaration}`);
    const https = `server { listen 443 ssl; server_name 203.0.113.10; ${siteTenantCapture} ${conditionalRedirect} }`;
    const reused = plan(new Map([[main, http], [site, https]]));
    expect(reused.existingCertificate).toBe(true);
    expect(reused.patches.find((patch) => patch.file === site)?.after).toContain('if ($cindy_relay_forwarded_proto != https)');
  }
});
