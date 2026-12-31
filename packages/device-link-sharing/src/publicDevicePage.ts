export const deviceShareInvitationHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
<title>Cindy · Shared device</title><link rel="stylesheet" href="./join.css"><script src="./join.js" defer></script></head>
<body><main><img class="brand" src="./mark.png" width="48" height="48" alt="Cindy"><h1 id="title">Cindy</h1>
<p id="intro">Open Cindy to review the device invitation.</p>
<div id="actions" hidden><a id="open">Open Cindy</a><button id="copy" type="button">Copy link</button>
<p id="status" role="status" aria-live="polite"></p></div>
<noscript>Enable JavaScript to open this invitation in Cindy.</noscript></main></body></html>`;

export const deviceShareInvitationScript = String.raw`(() => {
  'use strict';
  const language = (navigator.language || 'en').toLowerCase();
  const strings = {
    en: ['Shared device', 'Open Cindy to review this invitation, or paste the link in Remote connections.', 'Open Cindy', 'Copy link', 'Copied', 'Copy the link from the address bar.', 'Invalid invitation'],
    zh: ['共享设备', '打开 Cindy 确认邀请，或在「远程连接」中粘贴链接。', '打开 Cindy', '复制链接', '已复制', '请从地址栏复制链接。', '邀请链接无效'],
    tw: ['共享裝置', '開啟 Cindy 確認邀請，或在「遠端連線」中貼上連結。', '開啟 Cindy', '複製連結', '已複製', '請從網址列複製連結。', '邀請連結無效'],
    ja: ['共有デバイス', 'Cindy で招待を確認するか、リモート接続にリンクを貼り付けてください。', 'Cindy を開く', 'リンクをコピー', 'コピーしました', 'アドレスバーからリンクをコピーしてください。', '招待が無効です'],
    ko: ['공유 기기', 'Cindy에서 초대를 확인하거나 원격 연결에 링크를 붙여넣으세요.', 'Cindy 열기', '링크 복사', '복사됨', '주소 표시줄에서 링크를 복사하세요.', '잘못된 초대입니다']
  };
  const text = strings[language.startsWith('zh') && /tw|hk|hant/.test(language) ? 'tw' : language.slice(0, 2)] || strings.en;
  const el = id => document.getElementById(id);
  const url = new URL(location.href);
  const suffix = '/api/agent-net/device-share/join';
  const [token, hint, extra] = url.hash.slice(1).split('?');
  const app = hint === undefined ? 'cindy' : /^app=(cindy|cindycn|cindydev)$/.exec(hint)?.[1];
  el('title').textContent = text[0];
  if (url.username || url.password || url.search || !url.pathname.endsWith(suffix) || !app || extra !== undefined ||
      !/^an2\.[A-Za-z0-9_-]{1,4092}$/.test(token) || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    el('intro').textContent = text[6];
    return;
  }
  const server = url.origin + url.pathname.slice(0, -suffix.length);
  const scheme = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? app : 'cindy';
  el('intro').textContent = text[1];
  el('open').textContent = text[2];
  el('open').href = scheme + '://device-share/join?invitation=' + encodeURIComponent(token) + '&server=' + encodeURIComponent(server);
  el('copy').textContent = text[3];
  el('actions').hidden = false;
  el('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(url.href); el('status').textContent = text[4]; }
    catch { el('status').textContent = text[5]; }
  });
  try { location.href = el('open').href; } catch {}
})();`;
