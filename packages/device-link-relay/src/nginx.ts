import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

const ROOT = '/etc/cindy-relay/nginx';
const STATE = `${ROOT}/state.json`;
const PENDING = `${ROOT}/pending.json`;
const HTTP = `${ROOT}/http.conf`;
const DATA = '/var/lib/cindy-relay';
const API = '/api/device-link/';
const CHALLENGE = '/.well-known/acme-challenge/';
const CHALLENGE_PATTERN = '^/[.]well-known/acme-challenge/';
const API_PATTERN = '^/api/(?:device-link|agent-net)/';
const BEGIN = '# BEGIN Cindy relay';
const END = '# END Cindy relay';

interface Directive {
  file: string;
  name: string;
  args: string[];
  start: number;
  end: number;
  open?: number;
  children?: Directive[];
}

export interface NginxPatch {
  file: string;
  before: string;
  after: string;
}
export interface NginxPlan {
  patches: NginxPatch[];
  activatePatches: NginxPatch[];
  httpServer: string | null;
  tlsServer: string | null;
  existingCertificate: boolean;
}

function parse(file: string, source: string): Directive[] {
  const tokens: Array<{ kind: 'word' | '{' | '}' | ';'; value: string; start: number; end: number }> = [];
  const fail = (reason: string, offset: number, directive?: string): never => {
    const prefix = source.slice(0, offset);
    const line = prefix.split('\n').length;
    const column = offset - prefix.lastIndexOf('\n');
    const name = directive && /^[a-z_][a-z0-9_]{0,63}$/i.test(directive)
      ? ` (directive: ${directive})` : '';
    throw new Error(`${reason} at ${JSON.stringify(file)}:${line}:${column}${name}`);
  };
  let i = 0;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i++;
      continue;
    }
    if (source[i] === '#') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    const start = i;
    const char = source[i];
    if (char === '{' || char === '}' || char === ';') {
      tokens.push({ kind: char, value: char, start, end: ++i });
      continue;
    }
    let value = '';
    let quote = '';
    while (i < source.length) {
      const c = source[i];
      if (c === '\\' && i + 1 < source.length) {
        value += source[i + 1];
        i += 2;
        continue;
      }
      if (quote) {
        if (c === quote) quote = '';
        else value += c;
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        i++;
        continue;
      }
      if (c === '$' && source[i + 1] === '{') {
        const end = source.indexOf('}', i + 2);
        if (end < 0) fail('Unclosed Nginx variable', i);
        value += source.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      if (/\s/.test(c) || '{};#'.includes(c)) break;
      value += c;
      i++;
    }
    if (quote || i === start) fail('Invalid Nginx token', start);
    tokens.push({ kind: 'word', value, start, end: i });
  }
  let cursor = 0;
  function block(nested: boolean, opening?: { start: number; value: string }): Directive[] {
    const nodes: Directive[] = [];
    while (cursor < tokens.length && tokens[cursor].kind !== '}') {
      const first = tokens[cursor++];
      if (first.kind !== 'word') fail('Invalid Nginx directive', first.start);
      const args: string[] = [];
      while (cursor < tokens.length && tokens[cursor].kind === 'word') args.push(tokens[cursor++].value);
      const delimiter = tokens[cursor++];
      if (!delimiter || delimiter.kind === '}') fail('Invalid Nginx directive', first.start, first.value);
      const node: Directive = {
        file,
        name: first.value,
        args,
        start: first.start,
        end: delimiter.end,
      };
      if (delimiter.kind === '{') {
        node.open = delimiter.end;
        node.children = block(true, first);
        node.end = tokens[cursor - 1].end;
      }
      nodes.push(node);
    }
    if (nested && tokens[cursor++]?.kind !== '}') fail('Unclosed Nginx block', opening?.start ?? source.length, opening?.value);
    if (!nested && cursor < tokens.length) fail('Invalid Nginx directive', tokens[cursor].start);
    return nodes;
  }
  return block(false);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function included(pattern: string, files: Map<string, string>, main: string): string[] {
  const absolute = path.posix.resolve(path.posix.dirname(main), pattern);
  if (absolute.includes('[')) {
    if (!path.posix.matchesGlob) throw new Error('Cannot safely expand the Nginx include pattern');
    return [...files.keys()].filter((file) => path.posix.matchesGlob(path.posix.normalize(file), absolute));
  }
  const match = new RegExp(
    `^${absolute
      .split('*')
      .map((part) => part.split('?').map(escapeRegex).join('[^/]'))
      .join('[^/]*')}$`,
  );
  return [...files.keys()].filter((file) => match.test(path.posix.normalize(file)));
}

function children(nodes: Directive[], files: Map<string, string>, main: string, seen: string[] = []): Directive[] {
  return nodes.flatMap((node) => {
    if (node.name !== 'include') return [node];
    return included(node.args[0] ?? '', files, main).flatMap((file) => {
      if (seen.includes(file)) throw new Error('Recursive Nginx include');
      return children(parse(file, files.get(file)!), files, main, [...seen, file]);
    });
  });
}

function listens(node: Directive, port: number, files: Map<string, string>, main: string): boolean {
  return serverListeners(node, files, main).some((d) => endpoint(d, port) !== null);
}

function serverListeners(node: Directive, files: Map<string, string>, main: string): Directive[] {
  const declared = children(node.children ?? [], files, main).filter((d) => d.name === 'listen');
  return declared.length ? declared : [{ ...node, name: 'listen', args: ['80'] }];
}

interface ListenGroup {
  endpoint: string;
  entries: Array<{ server: Directive; listen: Directive }>;
  defaultServer?: Directive;
}

function endpoint(listen: Directive, port: number): string | null {
  if (listen.name !== 'listen' || listen.args.includes('quic')) return null;
  const value = listen.args[0];
  if (value === String(port) || value === `*:${port}`) return `0.0.0.0:${port}`;
  if (port === 80) {
    if (value === '*') return '0.0.0.0:80';
    if (isIP(value) === 4) return `${value}:80`;
    if (value?.startsWith('[') && value.endsWith(']') && isIP(value.slice(1, -1)) === 6) return `${value}:80`;
  }
  if (value?.endsWith(`:${port}`) && (value.startsWith('[') || isIP(value.slice(0, value.lastIndexOf(':'))))) return value;
  return null;
}

function destinations(servers: Directive[], port: number, addresses: string[], files: Map<string, string>, main: string): ListenGroup[] {
  const groups = new Map<string, ListenGroup>();
  for (const server of servers)
    for (const listen of serverListeners(server, files, main)) {
      const socket = endpoint(listen, port);
      if (!socket) continue;
      const group = groups.get(socket) ?? { endpoint: socket, entries: [] };
      group.entries.push({ server, listen });
      if (!group.defaultServer || listen.args.some((a) => a === 'default_server' || a === 'default')) group.defaultServer = server;
      groups.set(socket, group);
    }
  const targets = new Map<string, ListenGroup>();
  for (const address of addresses) {
    const v6 = isIP(address) === 6;
    const specific = v6 ? `[${address}]:${port}` : `${address}:${port}`;
    const wildcard = v6 ? `[::]:${port}` : `0.0.0.0:${port}`;
    const hasFamily = [...groups.keys()].some((socket) => socket.startsWith('[') === v6);
    const group = groups.get(specific) ?? groups.get(wildcard) ?? { endpoint: hasFamily ? specific : wildcard, entries: [] };
    targets.set(group.endpoint, group);
  }
  return [...targets.values()];
}

function selected(
  servers: Directive[],
  port: number,
  address: string,
  files: Map<string, string>,
  main: string,
  fallback?: Directive,
): Directive[] {
  const candidates = servers.filter((s) => listens(s, port, files, main));
  const names = (s: Directive) =>
    children(s.children ?? [], files, main)
      .filter((d) => d.name === 'server_name')
      .flatMap((d) => d.args);
  const exact = candidates.filter((s) => names(s).some((n) => n.toLowerCase() === address.toLowerCase()));
  if (exact.length) return exact;
  const wildcard = candidates.filter((s) =>
    names(s).some(
      (n) =>
        (n.startsWith('*.') && address.endsWith(n.slice(1))) ||
        (n.endsWith('.*') && address.startsWith(n.slice(0, -1))) ||
        (n.startsWith('.') && (address === n.slice(1) || address.endsWith(n))),
    ),
  );
  if (wildcard.length) {
    const score = (s: Directive) => Math.max(...names(s).map((n) => n.length));
    const longest = Math.max(...wildcard.map(score));
    return wildcard.filter((s) => score(s) === longest);
  }
  if (candidates.some((s) => names(s).some((n) => n.startsWith('~')))) throw new Error('Nginx regex server names require an exact address');
  if (fallback) return [fallback];
  const defaults = candidates.filter((s) =>
    children(s.children ?? [], files, main).some(
      (d) => d.name === 'listen' && d.args.some((a) => a === 'default_server' || a === 'default'),
    ),
  );
  return defaults.length ? defaults : candidates.slice(0, 1);
}

function marked(text: string): string {
  return `${BEGIN}\n${text}\n${END}`;
}

function redirectsPlainHttp(node: Directive, files: Map<string, string>, main: string): boolean {
  if (node.name !== 'if') return false;
  const condition = /^\(\s*\$(scheme|https|http_x_forwarded_proto)\s+(!?=)\s+([^\s$()]*)\s*\)$/.exec(node.args.join(' '));
  if (!condition) return false;
  const [, variable, operator, value] = condition;
  const actual = variable === 'scheme' ? 'http' : '';
  if (operator === '=' ? actual !== value : actual === value) return false;
  return children(node.children ?? [], files, main).some(
    (d) => d.name === 'return' && /^(?:30[12378]$|https?:\/\/|\$scheme)/.test(d.args[0]),
  );
}

function usesOwnCaptures(node: Directive): boolean {
  const direct = (args: string[]) => args.every((arg) => !/\$(?![1-9])/.test(arg));
  if (node.name === 'rewrite') return direct(node.args.slice(1));
  if (node.children?.length !== 1) return false;
  const [handler] = node.children;
  if (handler.children || !direct(handler.args)) return false;
  if (node.name === 'if') {
    return handler.name === 'return' && /^\(\s*\$\w+\s+~\*?\s+/.test(node.args.join(' '));
  }
  if (node.name !== 'location' || !['return', 'alias'].includes(handler.name)) return false;
  const [modifier] = node.args;
  return node.args.length === 1 ? modifier.startsWith('~') : node.args.length === 2 && ['~', '~*'].includes(modifier);
}

function readsPriorCaptures(
  directives: Directive[],
  redirect: Directive,
  http: Directive[],
  files: Map<string, string>,
  main: string,
): boolean {
  const references = new Set<string>();
  const reads = (arg: string): boolean => {
    for (const [, name] of arg.matchAll(/\$\{?(\w+)/g)) {
      if (/^[1-9]/.test(name)) return true;
      references.add(name.toLowerCase());
    }
    return false;
  };
  const limitKeys = new Map<string, string>();
  const logFormats = new Map<string, string[]>();
  const producers = new Map<string, Directive>();
  for (const node of http) {
    if (node.name === 'log_format' && node.args.length > 1) {
      logFormats.set(node.args[0].toLowerCase(), node.args.slice(1));
    }
    if (node.name === 'limit_req_zone' || node.name === 'limit_conn_zone') {
      const zone = node.args.slice(1).find((arg) => arg.startsWith('zone='))?.match(/^zone=(.+):[^:]+$/)?.[1];
      if (zone) limitKeys.set(zone, node.args[0]);
    }
    if ((node.name === 'map' || node.name === 'split_clients') && node.args.length === 2) {
      producers.set(node.args[1].replace(/^\$\{?|\}$/g, '').toLowerCase(), node);
    }
  }
  const scan = (node: Directive, seen: string[] = []): boolean => {
    const scoped = !seen.length && usesOwnCaptures(node);
    if (scoped && node.name === 'rewrite') return false;
    if (node.name === 'limit_req' || node.name === 'limit_conn') {
      const zone = node.name === 'limit_conn' ? node.args[0] : node.args.find((arg) => arg.startsWith('zone='))?.slice(5);
      if (zone && reads(limitKeys.get(zone) ?? '')) return true;
    }
    if (node.name === 'access_log' && node.args[0] !== 'off') {
      const format = node.args[1]?.toLowerCase();
      if (format && logFormats.get(format)?.some(reads)) return true;
    }
    if (node.args.some(reads)) return true;
    if (scoped || !node.children) return false;
    const ancestors = [...seen, node.file];
    return children(node.children, files, main, ancestors).some((child) => scan(child, ancestors));
  };
  for (const node of directives) {
    if (node.start < redirect.start && ['if', 'set', 'rewrite', 'return', 'break'].includes(node.name)) continue;
    if (scan(node)) return true;
  }
  const headerMode = directives.find((node) => node.name === 'add_header_inherit')?.args[0]
    ?? http.find((node) => node.name === 'add_header_inherit')?.args[0];
  const inheritHeaders = headerMode === 'merge' || (headerMode !== 'off' && !directives.some((node) => node.name === 'add_header'));
  const local = new Set(directives.map((node) => node.name));
  for (const node of http) {
    if (node.children || ['log_format', 'limit_req_zone', 'limit_conn_zone'].includes(node.name)) continue;
    if (node.name === 'add_header' && !inheritHeaders) continue;
    if (['root', 'limit_req', 'limit_conn', 'access_log', 'proxy_set_header'].includes(node.name) && local.has(node.name)) continue;
    if (scan(node)) return true;
  }
  for (const name of references) {
    const source = producers.get(name);
    if (!source?.children) continue;
    if (reads(source.args[0])) return true;
    if (source.name !== 'map') continue;
    for (const entry of children(source.children, files, main)) {
      const prefix = files.get(entry.file)?.slice(entry.start, entry.start + 2) ?? '';
      if (entry.name.startsWith('~') && !/^["']?\\/.test(prefix)) continue;
      if (entry.args.some(reads)) return true;
    }
  }
  return false;
}

function location(port: number, tls: boolean): string {
  const routes = [API, '/api/agent-net/'].map((prefix) => `location ^~ ${prefix} {
    proxy_pass ${prefix === API && tls ? 'https' : 'http'}://127.0.0.1:${prefix === API ? port : 3348};
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $cindy_relay_connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    proxy_intercept_errors off;
    error_page 502 =502 @cindy_relay_unavailable;
    recursive_error_pages off;
    client_max_body_size 0;
    auth_basic off;
    access_log off;
    error_log /dev/null;
}`).join('\n');
  return `${routes}\nlocation @cindy_relay_unavailable {
    access_log off;
    error_log /dev/null;
    recursive_error_pages off;
    return 502;
}`;
}

export function planNginx(options: {
  main: string;
  files: Map<string, string>;
  address: string;
  port: number;
  challengePort: number;
  ipv6: boolean;
  existingCertificate: boolean;
  certificateNames: (files: string[]) => string[];
  resolvedAddresses?: string[];
}): NginxPlan {
  const { main, files, address, port, challengePort } = options;
  if (!/^[a-zA-Z0-9.:-]+$/.test(address)) throw new Error('Invalid relay address');
  const http = parse(main, files.get(main) ?? '').find((d) => d.name === 'http' && d.children);
  if (!http) throw new Error('Nginx HTTP configuration not found');
  const httpDirectives = children(http.children!, files, main);
  const servers = httpDirectives.filter((d) => d.name === 'server' && d.children);
  const addresses = options.resolvedAddresses ?? (isIP(address) ? [address] : ['0.0.0.0']);
  if (!addresses.length || addresses.some((ip) => !isIP(ip))) throw new Error('Relay address did not resolve to an IP');
  const httpSockets = destinations(servers, 80, addresses, files, main);
  const httpsSockets = destinations(servers, 443, addresses, files, main);
  const selectSocket = (group: ListenGroup, port: number, name = address) =>
    selected([...new Set(group.entries.map((e) => e.server))], port, name, files, main, group.defaultServer);
  const httpServers = [...new Set(httpSockets.flatMap((g) => selectSocket(g, 80)))];
  const httpsServers = [...new Set(httpsSockets.flatMap((g) => selectSocket(g, 443)))];
  const existingCertificate = options.existingCertificate && httpsServers.length > 0;
  const patches: NginxPatch[] = [];
  const activatePatches: NginxPatch[] = [];
  const insert = (node: Directive, body: string) => {
    const before = files.get(node.file)!.slice(node.start, node.open);
    patches.push({
      file: node.file,
      before,
      after: `${before}\n${marked(body)}\n`,
    });
  };
  insert(http, `include ${HTTP};`);

  const versions = new Map<string, string>();
  const patchServer = (server: Directive, transform: (body: string) => string, deferred = false) => {
    const key = `${server.file}:${server.start}`;
    const original = files.get(server.file)!.slice(server.start, server.end);
    const before = versions.get(key) ?? original;
    const offset = before.indexOf('{') + 1;
    let body = before.slice(offset, -1);
    const direct = parse('body', body);
    for (const d of [...direct].reverse()) {
      if (d.name !== 'include') continue;
      const expanded = children([d], files, main)
        .map((n) => files.get(n.file)!.slice(n.start, n.end))
        .join('\n');
      body = body.slice(0, d.start) + expanded + body.slice(d.end);
    }
    const after = before.slice(0, offset) + transform(body) + '}';
    versions.set(key, after);
    (deferred ? activatePatches : patches).push({
      file: server.file,
      before,
      after,
    });
  };
  const exemptRedirect = (body: string, directives: Directive[], d: Directive, pattern: string): string => {
    const replace = (rule: string) => body.slice(0, d.start) + rule + body.slice(d.end);
    if (d.name === 'return') return replace(`if ($uri !~ "${pattern}") { ${body.slice(d.start, d.end)} }`);
    if (d.name !== 'if' || !/^\( ?\$http_x_forwarded_proto != https ?\)$/.test(d.args.join(' '))) return body;
    const redirect = d.children?.find((child) => child.name === 'return' && child.args[0] === '301');
    if (!redirect) return body;
    const proto = '$cindy_relay_forwarded_proto';
    const captureAtRisk = readsPriorCaptures(directives, d, httpDirectives, files, main);
    const variableConflict = [...files.values()].some((text) => /\$\{?cindy_relay_forwarded_proto\b/i.test(text));
    if (d.children?.length !== 1 || captureAtRisk || variableConflict) {
      throw new Error('Cannot safely preserve the Nginx conditional redirect');
    }
    return replace(`set ${proto} $http_x_forwarded_proto;
if ($uri ~ "${pattern}") { set ${proto} https; }
if (${proto} != https) { ${body.slice(redirect.start, redirect.end)} }`);
  };
  const routeApi = (body: string, tls: boolean): string => {
    body = body.replaceAll(`if ($uri !~ "^${CHALLENGE}")`, 'if ($uri !~ "^/(?:api/(?:device-link|agent-net)/|[.]well-known/acme-challenge/)")');
    const directives = parse('body', body);
    if (directives.some((d) => d.name === 'location' && d.args.some((a) => a.startsWith(API) || a === '/api/device-link' || a.startsWith('/api/agent-net')))) {
      throw new Error('The existing site already serves the Cindy relay API path');
    }
    for (const d of directives.reverse()) body = exemptRedirect(body, directives, d, API_PATTERN);
    return `${body}\n${marked(location(port, tls))}\n`;
  };
  let httpServer: string | null = null;
  let tlsServer: string | null = null;
  if (existingCertificate) {
    for (const server of httpsServers) patchServer(server, (body) => routeApi(body, false));
  } else {
    const challenge = `location ^~ ${CHALLENGE} {
    proxy_pass http://127.0.0.1:${challengePort};
    proxy_set_header Host $http_host;
    proxy_intercept_errors on;
    error_page 404 502 503 504 = @cindy_relay_existing_acme;
}`;
    for (const server of httpServers) {
      patchServer(server, (body) => {
        const directives = parse('body', body);
        const oldChallenges = directives.filter((d) => d.name === 'location' && d.args.includes(CHALLENGE));
        if (oldChallenges.length > 1) throw new Error('Ambiguous Nginx ACME locations');
        let fallback = 'try_files $uri =404;';
        const old = oldChallenges[0];
        if (old) {
          if (old.children?.some((d) => !['root', 'try_files', 'default_type', 'allow', 'deny', 'add_header'].includes(d.name))) {
            throw new Error('The existing ACME handler cannot be preserved automatically');
          }
          fallback = body.slice(old.open, old.end - 1);
          body = body.slice(0, old.start) + body.slice(old.end);
        }
        body += `\n${marked(`${challenge}\nlocation @cindy_relay_existing_acme { ${fallback} }`)}\n`;
        const staged = parse('body', body);
        for (const directive of staged.reverse()) {
          const rewritten = exemptRedirect(body, staged, directive, CHALLENGE_PATTERN);
          if (rewritten === body && redirectsPlainHttp(directive, files, main)) {
            throw new Error(
              'A server-level Nginx if redirect may block HTTP-01. Move the redirect into a location that excludes /.well-known/acme-challenge/ and retry.',
            );
          }
          body = rewritten;
        }
        return body;
      });
    }
    httpServer =
      httpSockets
        .filter((g) => !g.entries.length)
        .map(
          (g) =>
            `server {\nlisten ${g.endpoint};\nserver_name ${address};\n${challenge}\nlocation @cindy_relay_existing_acme { return 404; }\n}\n`,
        )
        .join('') || null;

    const cloneBody = (source: Directive | undefined, relay: boolean): string => {
      if (!source) return '';
      let body = files.get(source.file)!.slice(source.open, source.end - 1);
      if (source.children?.some((d) => d.name === 'include'))
        body = children(source.children, files, main)
          .map((d) => files.get(d.file)!.slice(d.start, d.end))
          .join('\n');
      const directives = parse('clone', body);
      for (const d of directives.reverse()) {
        if (
          ['listen', 'server_name', ...(relay ? ['ssl_certificate', 'ssl_certificate_key', 'ssl_reject_handshake'] : [])].includes(d.name)
        ) {
          body = body.slice(0, d.start) + body.slice(d.end);
        } else if (relay && (d.name === 'return' || d.name === 'if')) {
          body = exemptRedirect(body, directives, d, API_PATTERN);
        } else if (relay && d.name === 'location' && d.args.some((a) => a.startsWith(API) || a.startsWith('/api/agent-net')))
          throw new Error('The default site already serves the relay API path');
      }
      return body;
    };
    const certificateNames = (server: Directive) => {
      let certificates = children(server.children ?? [], files, main).filter((d) => d.name === 'ssl_certificate');
      if (!certificates.length) certificates = httpDirectives.filter((d) => d.name === 'ssl_certificate');
      return options.certificateNames(certificates.map((d) => path.posix.resolve(path.posix.dirname(main), d.args[0])));
    };

    const defaults = new Map(httpsSockets.filter((g) => g.defaultServer).map((g) => [g.endpoint, g.defaultServer!]));
    for (const server of new Set(defaults.values())) {
      patchServer(
        server,
        (body) => {
          for (const d of [...parse('body', body)].reverse()) {
            const socket = endpoint(d, 443);
            if (!socket || defaults.get(socket) !== server) continue;
            let value = body.slice(d.start, d.end).replace(/\bdefault_server\b|\bdefault\b/g, '');
            if (!isIP(address)) value = value.slice(0, -1) + ' default_server;';
            body = body.slice(0, d.start) + value + body.slice(d.end);
          }
          return body;
        },
        true,
      );
    }
    for (const group of httpsSockets) {
      const source = selectSocket(group, 443)[0] ?? httpServers[0];
      const body = cloneBody(source, true);
      const defaultFlag = isIP(address) ? ' default_server' : '';
      const protocol = ['http2', 'proxy_protocol'].filter((flag) => group.entries.some((e) => e.listen.args.includes(flag))).join(' ');
      const listen = `listen ${group.endpoint} ssl${defaultFlag}${protocol ? ` ${protocol}` : ''};\n`;
      if (isIP(address) && group.defaultServer) {
        const original = group.defaultServer;
        const declared = children(original.children ?? [], files, main)
          .filter((d) => d.name === 'server_name')
          .flatMap((d) => d.args);
        const names = certificateNames(original).filter(
          (name) => name !== address && !declared.includes(name) && selectSocket(group, 443, name).includes(original),
        );
        if (names.length)
          tlsServer =
            (tlsServer ?? '') +
            `server {\n${listen.replace(' default_server', '')}server_name ${names.join(' ')};\n${cloneBody(original, false)}\n}\n`;
      }
      tlsServer =
        (tlsServer ?? '') +
        `server {\n${listen}server_name ${address};\nssl_certificate __CINDY_CERT__/fullchain.pem;\nssl_certificate_key __CINDY_CERT__/key.pem;\n${body}\n${location(port, true)}\n}\n`;
    }
  }
  return { patches, activatePatches, httpServer, tlsServer, existingCertificate };
}

interface NginxInstance {
  binary: string;
  args: string[];
  pid: number;
}
interface Saved extends NginxPlan {
  address: string;
  port: number;
  challengePort: number;
  nginx: NginxInstance;
  certDir?: string;
}
interface Snapshot {
  files: Array<{ file: string; text: string | null; mode: number }>;
  previous: Saved | null;
  expected: Record<string, string>;
  accepted: Record<string, string[]>;
}

let transaction: { backup: Snapshot; persistent: boolean } | null = null;

function fingerprint(text: string | null): string {
  return text === null ? 'absent' : createHash('sha256').update(text).digest('hex');
}

function beginTransaction(backup: Snapshot, persistent: boolean): void {
  transaction = { backup, persistent };
  if (persistent) atomicWrite(PENDING, JSON.stringify(backup));
}

function read(file: string): string | null {
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) throw new Error('Nginx configuration file is too large');
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function atomicWrite(file: string, text: string | null, mode = 0o600): void {
  if ((file === PENDING || file === STATE) && text !== null && Buffer.byteLength(text) > 4 * 1024 * 1024)
    throw new Error('Nginx deployment metadata is too large');
  if (text === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.cindy-${randomUUID()}.tmp`;
  try {
    const stat = fs.existsSync(target) ? fs.statSync(target) : null;
    fs.writeFileSync(temporary, text, {
      mode: stat ? stat.mode & 0o777 : mode,
      flag: 'wx',
    });
    if (stat) fs.chownSync(temporary, stat.uid, stat.gid);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function write(file: string, text: string | null, mode = 0o600): void {
  const backup = transaction?.backup;
  if (backup?.files.some((f) => f.file === file)) {
    const current = fingerprint(read(file));
    if (!backup.accepted[file]?.includes(current)) throw new Error('Nginx configuration changed during deployment; backup retained');
    const after = fingerprint(text);
    backup.accepted[file] = [...new Set([...backup.accepted[file], after])];
    backup.expected[file] = after;
    if (transaction?.persistent) atomicWrite(PENDING, JSON.stringify(backup));
  }
  atomicWrite(file, text, mode);
}

function run(binary: string, args: string[]): string {
  try {
    return execFileSync(binary, args, {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error('Nginx configuration validation failed; previous configuration retained');
  }
}

function discover(): NginxInstance {
  const instances: NginxInstance[] = [];
  for (const entry of fs.readdirSync('/proc').filter((e) => /^\d+$/.test(e))) {
    let title: string;
    try {
      title = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch {
      continue;
    }
    if (!title.startsWith('nginx: master process ')) continue;
    const binary = fs.readlinkSync(`/proc/${entry}/exe`);
    const args: string[] = [];
    for (const flag of ['-c', '-p']) {
      const match = new RegExp(`(?:^|\\s)${flag}\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))`).exec(title);
      if (match) args.push(flag, match[1] ?? match[2] ?? match[3]);
    }
    instances.push({ binary, args, pid: Number(entry) });
  }
  if (instances.length !== 1) throw new Error('Exactly one native Nginx master process is required');
  return instances[0];
}

function reload(nginx: NginxInstance): void {
  const current = discover();
  if (current.binary !== nginx.binary || JSON.stringify(current.args) !== JSON.stringify(nginx.args))
    throw new Error('Nginx installation changed; previous configuration retained');
  run(current.binary, [...current.args, '-t']);
  process.kill(current.pid, 'SIGHUP');
}

function snapshot(files: string[], previous: Saved | null): Snapshot {
  const backup = {
    previous: structuredClone(previous),
    files: [...new Set(files)].map((file) => ({
      file,
      text: read(file),
      mode: fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600,
    })),
    expected: {} as Record<string, string>,
    accepted: {} as Record<string, string[]>,
  };
  for (const f of backup.files) {
    const before = fingerprint(f.text);
    backup.expected[f.file] = before;
    backup.accepted[f.file] = [before];
  }
  return backup;
}

function restore(saved: Snapshot): void {
  for (const f of saved.files) {
    const accepted = transaction?.backup.accepted[f.file] ?? saved.accepted[f.file];
    if (!accepted?.includes(fingerprint(read(f.file)))) throw new Error('Nginx configuration changed during deployment; backup retained');
  }
  for (const f of saved.files) write(f.file, f.text, f.mode);
  write(STATE, saved.previous ? JSON.stringify(saved.previous) : null);
}

function assertPendingUnchanged(): void {
  const backup = JSON.parse(read(PENDING) ?? 'null') as Snapshot | null;
  for (const [file, expected] of Object.entries(backup?.expected ?? {})) {
    if (fingerprint(read(file)) !== expected) throw new Error('Nginx configuration changed during deployment; backup retained');
  }
}

function replacePatches(patches: NginxPatch[], reverse: boolean): void {
  for (const patch of reverse ? [...patches].reverse() : patches) {
    const before = reverse ? patch.after : patch.before;
    const after = reverse ? patch.before : patch.after;
    const text = read(patch.file);
    if (text === null || !text.includes(before) || text.indexOf(before) !== text.lastIndexOf(before)) {
      throw new Error('Nginx configuration changed; refusing to overwrite other edits');
    }
    write(
      patch.file,
      text.replace(before, () => after),
      0o644,
    );
  }
}

function httpConfig(state: Saved, certDir?: string): string {
  const map = 'map $http_upgrade $cindy_relay_connection_upgrade { default upgrade; "" close; }\n';
  return map + (state.httpServer ?? '') + (certDir ? (state.tlsServer ?? '').replaceAll('__CINDY_CERT__', certDir) : '');
}

export function manageNginx(
  action: string,
  options: {
    address?: string;
    ipv6?: boolean;
    existingCertificate?: boolean;
    resolvedAddresses?: string[];
  } = {},
): {
  existingCertificate?: boolean;
  port?: number;
  challengePort?: number;
} {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) throw new Error('Nginx deployment requires Linux root');
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const lock = `${ROOT}/operation.lock`;
  try {
    if (fs.existsSync(lock)) {
      const pid = Number(read(lock));
      let active = true;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') active = false;
        else throw error;
      }
      if (active) throw new Error('Nginx deployment is already running');
      fs.rmSync(lock);
    }
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch {
    throw new Error('Nginx deployment is already running');
  }
  try {
    return manageLocked(action, options);
  } finally {
    transaction = null;
    fs.rmSync(lock, { force: true });
  }
}

function manageLocked(
  action: string,
  options: { address?: string; ipv6?: boolean; existingCertificate?: boolean; resolvedAddresses?: string[] },
): {
  existingCertificate?: boolean;
  port?: number;
  challengePort?: number;
} {
  if ((action === 'prepare' || action === 'remove') && read(PENDING)) manageLocked('rollback', {});
  if (action === 'renew' && read(PENDING)) return {};
  const saved = JSON.parse(read(STATE) ?? 'null') as Saved | null;
  if (action === 'prepare') {
    if (!options.address) throw new Error('Relay address required');
    const nginx = discover();
    const dump = run(nginx.binary, [...nginx.args, '-T']);
    const names = [...dump.matchAll(/^# configuration file (.+):\r?$/gm)].map((m) => m[1]);
    const main = names[0];
    if (!main) throw new Error('Nginx active configuration not found');
    const files = new Map(names.filter((f) => f !== HTTP).map((f) => [f, read(f)!]));
    if (saved)
      for (const p of [...saved.patches].reverse()) {
        const text = files.get(p.file);
        if (text === undefined || !text.includes(p.after)) throw new Error('Managed Nginx configuration changed');
        files.set(
          p.file,
          text.replace(p.after, () => p.before),
        );
      }
    const used = ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((file) =>
      (read(file) ?? '').split('\n').flatMap((line) => {
        const fields = line.trim().split(/\s+/);
        return fields[3] === '0A' ? [Number.parseInt(fields[1].split(':')[1], 16)] : [];
      }),
    );
    let port = saved?.port ?? 47820;
    let challengePort = saved?.challengePort ?? 47821;
    if (used.includes(port) || used.includes(challengePort)) {
      port = 47820;
      while (used.includes(port) && port < 47920) port++;
      challengePort = port + 1;
      while (used.includes(challengePort) && challengePort < 47921) challengePort++;
      if (port >= 47920 || challengePort >= 47921) throw new Error('No free relay loopback ports');
    }
    const existingCertificate = !!options.existingCertificate && (!saved || saved.existingCertificate || saved.address !== options.address);
    const plan = planNginx({
      main,
      files,
      address: options.address,
      port,
      challengePort,
      ipv6: !!options.ipv6,
      existingCertificate,
      resolvedAddresses: options.resolvedAddresses,
      certificateNames: (certificates) =>
        certificates.flatMap((file) => {
          if (file.includes('$')) throw new Error('Dynamic Nginx certificate paths cannot be preserved automatically');
          const cert = new X509Certificate(fs.readFileSync(file));
          const names = [...(cert.subjectAltName ?? '').matchAll(/(?:^|,\s*)DNS:([a-zA-Z0-9*_.-]+)(?=,|$)/g)].map((m) => m[1]);
          const cn = /^CN=([a-zA-Z0-9*_.-]+)$/m.exec(cert.subject)?.[1];
          return names.length ? names : cn ? [cn] : [];
        }),
    });
    const snapshotFiles = [
      ...plan.patches.map((p) => p.file),
      ...plan.activatePatches.map((p) => p.file),
      ...(saved?.patches.map((p) => p.file) ?? []),
      HTTP,
      '/etc/systemd/system/cindy-relay.service',
    ];
    const backup = snapshot(snapshotFiles, saved);
    beginTransaction(backup, true);
    try {
      if (saved) replacePatches(saved.patches, true);
      replacePatches(plan.patches, false);
      const state: Saved = {
        ...plan,
        address: options.address,
        port,
        challengePort,
        nginx,
      };
      write(HTTP, httpConfig(state), 0o644);
      reload(nginx);
      write(STATE, JSON.stringify(state));
      return {
        existingCertificate: plan.existingCertificate,
        port,
        challengePort,
      };
    } catch (error) {
      restore(backup);
      reload(nginx);
      write(PENDING, null);
      throw error;
    }
  }
  if (action === 'rollback') {
    const pending = JSON.parse(read(PENDING) ?? 'null') as Snapshot | null;
    if (pending) {
      beginTransaction(pending, true);
      restore(pending);
      reload(pending.previous?.nginx ?? saved?.nginx ?? discover());
      write(PENDING, null);
    }
    return {};
  }
  if (!saved) return {};
  if (action === 'configure-service') {
    const pending = JSON.parse(read(PENDING) ?? 'null') as Snapshot | null;
    if (!pending) throw new Error('Nginx deployment transaction not found');
    assertPendingUnchanged();
    beginTransaction(pending, true);
    const unit = read('/etc/systemd/system/cindy-relay.service.new');
    if (!unit) throw new Error('Relay service unit not staged');
    write('/etc/systemd/system/cindy-relay.service', unit, 0o644);
    return {};
  }
  if (action === 'commit') {
    assertPendingUnchanged();
    write(PENDING, null);
    return {};
  }
  if (action === 'remove') {
    const backup = snapshot([...saved.patches.map((p) => p.file), HTTP], saved);
    beginTransaction(backup, true);
    try {
      replacePatches(saved.patches, true);
      write(HTTP, '');
      reload(saved.nginx);
    } catch (error) {
      restore(backup);
      reload(saved.nginx);
      throw error;
    }
    fs.rmSync(ROOT, { recursive: true, force: true });
    return {};
  }
  if (action !== 'activate' && action !== 'renew') throw new Error('Unknown Nginx action');
  if (action === 'activate') assertPendingUnchanged();
  if (saved.existingCertificate) return {};
  const material = JSON.parse(read(`${DATA}/tls/material.json`) ?? '{}') as {
    cert: string;
    key: string;
  };
  const cert = new X509Certificate(material.cert);
  const matches = isIP(saved.address) ? cert.checkIP(saved.address) : cert.checkHost(saved.address);
  if (!matches || !cert.checkPrivateKey(createPrivateKey(material.key)) || Date.parse(cert.validTo) <= Date.now())
    throw new Error('Relay TLS material is invalid');
  const hash = createHash('sha256').update(material.cert).update(material.key).digest('hex');
  const certDir = `${ROOT}/tls/${hash}`;
  if (saved.certDir === certDir) return {};
  const backup = snapshot([...saved.patches.map((p) => p.file), ...saved.activatePatches.map((p) => p.file), HTTP], saved);
  const pending = action === 'activate' ? (JSON.parse(read(PENDING) ?? 'null') as Snapshot | null) : null;
  beginTransaction(pending ?? backup, !!pending);
  try {
    write(`${certDir}/fullchain.pem`, material.cert);
    write(`${certDir}/key.pem`, material.key);
    if (!saved.certDir) {
      for (const patch of saved.activatePatches) {
        replacePatches([patch], false);
      }
      saved.patches.push(...saved.activatePatches);
      saved.activatePatches = [];
    }
    write(HTTP, httpConfig(saved, certDir), 0o644);
    reload(saved.nginx);
    saved.certDir = certDir;
    write(STATE, JSON.stringify(saved));
  } catch (error) {
    restore(backup);
    reload(saved.nginx);
    throw error;
  }
  return {};
}
