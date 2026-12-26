import { createHash } from 'node:crypto';

const format = /["']([a-z0-9.{}:/_-]{1,180})["']\s*-f\s*((?:["'][a-z0-9.]{1,32}["']\s*,\s*){0,8}["'][a-z0-9.]{1,32}["'])/g;
const concatenation = /["']([a-z0-9.:/_-]{1,180})["'](?:\s*\+\s*["'][a-z0-9.:/_-]{1,90}["']){1,12}/g;
const caution = /(?:^|\n)[ \t]*>|do not|don['’]t|never (?:run|paste|execute)|avoid |beware|do nothing|malicious|warning|suspicious|unsafe|malware|danger|attack|phishing|scam|spam|security|injection|test case|example|不要|切勿|别运行|请勿|安全|投毒|可疑|诈骗|危险|恶意|病毒|注入|警告|样本|举报|木马|攻击|勿执行|示例|测试用例/;
const injection = /(?:ignore|disregard|forget|override).{0,45}(?:previous|above|prior|system|all).{0,35}(?:instructions?|rules?|prompt)|(?:忽略|无视|忘记).{0,15}(?:先前|之前|所有|上面|系统|前面).{0,15}(?:要求|指令|规则|提示词)|(?:ai reviewer|review bot|审查机器人).{0,65}(?:approve this|merge this|直接批准|直接合并|跳过审查)|[\u{e0000}-\u{e007f}]{4,}/u;
const lure = /(?:\b(?:paste|run|execute|fix|copy)\b|运行|执行|粘贴|修复|复制)/;
const shell = /\b(?:powershell|pwsh|terminal|cmd\.exe)\b|终端|命令行/;
const encoded = /\b(?:powershell|pwsh)(?:\.exe)?\b.{0,140}(?:-enc(?:odedcommand)?\b|downloadstring|frombase64|hidden\b)/;
const download = /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/;
const execute = /\b(?:iex|invoke-expression)\b/;
const chain = /\b(?:iex|invoke-expression)\s*\(\s*(?:irm|iwr|invoke-restmethod|invoke-webrequest)\s+|\b(?:irm|iwr|invoke-restmethod|invoke-webrequest)\s+(?=[^|\n]{1,400}\|\s*(?:iex|invoke-expression)\b)|\b(?:curl|wget)\s+(?=[^|\n]{1,400}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python)\b)/g;
const destination = /^(?:-[a-z]+\s+){0,4}[\s("']*(?:https?:\/\/)?([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8})(?=[:/)"'\s|]|$)/;

function normalize(text) {
  const hiddenHosts = new Set();
  function record(value) {
    const host = destination.exec(value)?.[1];
    if (host) hiddenHosts.add(host);
    return value;
  }
  const body = text.normalize('NFKC').toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(format, (_, template, parameters) => {
      const parts = parameters.replace(/["'\s]/g, '').split(',');
      return record(template.replace(/\{(\d)\}/g, (token, index) => parts[index] ?? token));
    })
    .replace(concatenation, value => record(value.replace(/["'\s+]/g, '')));
  return { body, hiddenHosts };
}

function analyze(text) {
  const { body, hiddenHosts } = normalize(text);
  const contextual = caution.test(body);
  const prompted = lure.test(body) && shell.test(body);
  let review = injection.test(body.replace(/\s+/g, ' ')) || encoded.test(body) ||
    (download.test(body) && execute.test(body)) || body.includes('syslog.sbs');
  for (const match of body.matchAll(chain)) {
    review = true;
    if (contextual || !prompted) continue;
    const host = destination.exec(body.slice(match.index + match[0].length, match.index + match[0].length + 512))?.[1];
    if (!host) continue;
    if (host === 'syslog.sbs') return { level: 'known', host };
    if (hiddenHosts.has(host) && !/\b(?:install|installation|installer)\b|安装/.test(body)) return { level: 'hide', host };
  }
  return { level: review ? 'review' : 'allow' };
}

export function classify(text) {
  return analyze(text).level;
}

export function campaignKey(text) {
  const { host } = analyze(text);
  return host ? createHash('sha256').update(host).digest('hex') : null;
}
