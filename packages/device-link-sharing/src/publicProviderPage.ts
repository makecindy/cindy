import { invitationCss } from './publicTaskPage.js';

export const providerShareInvitationHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
<title>Cindy · Provider share</title><link rel="stylesheet" href="./join.css"><script src="./join.js" defer></script></head>
<body><main><img class="brand" src="./mark.png" width="48" height="48" alt="Cindy"><h1 id="title">Opening Cindy</h1>
<p id="intro">Continue in Cindy on your computer to review this provider share.</p>
<div id="actions" hidden><a id="open">Open Cindy</a>
<p id="fallback"><span id="fallbackBefore"></span> <button id="copy" type="button">Copy link</button></p>
<p id="alternate" hidden><a id="alternateOpen"></a></p>
<p id="status" role="status" aria-live="polite"></p>
<p class="download"><a id="download" href="https://cindy.app" rel="noreferrer">Download Cindy</a></p></div>
<noscript>Enable JavaScript to open this link in Cindy.</noscript></main></body></html>`;

export const providerShareInvitationCss = invitationCss;

export const providerShareInvitationScript = String.raw`(() => {
  'use strict';
  const copy = {
    'en': ['Opening Cindy','Continue in Cindy on this computer to review the provider share.','Open Cindy','Copy link','Download Cindy','This share link is invalid. Ask the sharer for a new link.','Link unavailable','Link copied. In Cindy, go to Settings → Providers → Providers Shared with Me and paste the link.','Copy failed. Copy the link from your browser address bar.','Link copied. Open it in a browser on your computer.','Didn’t open?','Review the provider share in Cindy','If Cindy didn’t open, copy the link and paste it in Cindy at Settings → Providers → Providers Shared with Me. Share links expire 24 hours after they are created.'],
    'zh-CN': ['正在打开 Cindy','在这台电脑上的 Cindy 中继续，查看这个供应商分享。','打开 Cindy','复制链接','下载 Cindy','分享链接无效，请向分享者获取新的链接。','链接无效','链接已复制。前往 Cindy → 设置 → 模型供应商 →「分享给我的供应商」，粘贴链接即可。','复制失败，请从浏览器地址栏复制链接。','链接已复制。请在电脑的浏览器中打开。','没有打开？','在 Cindy 中查看供应商分享','如果 Cindy 没有打开，请复制链接，粘贴到 Cindy → 设置 → 模型供应商 →「分享给我的供应商」。分享链接生成后 24 小时内有效。'],
    'zh-TW': ['正在開啟 Cindy','在這台電腦上的 Cindy 中繼續，查看這個供應商分享。','開啟 Cindy','複製連結','下載 Cindy','分享連結無效，請向分享者取得新的連結。','連結無效','連結已複製。前往 Cindy → 設定 → 模型供應商 →「分享給我的供應商」，貼上連結即可。','複製失敗，請從瀏覽器網址列複製連結。','連結已複製。請在電腦的瀏覽器中開啟。','沒有開啟？','在 Cindy 中查看供應商分享','如果 Cindy 沒有開啟，請複製連結，貼到 Cindy → 設定 → 模型供應商 →「分享給我的供應商」。分享連結產生後 24 小時內有效。'],
    'ja': ['Cindy を開いています','このコンピューターの Cindy で、プロバイダーの共有を確認してください。','Cindy を開く','リンクをコピー','Cindy をダウンロード','共有リンクが無効です。共有者に新しいリンクを依頼してください。','リンクが無効です','リンクをコピーしました。Cindy → 設定 → プロバイダー →「共有されたプロバイダー」でリンクを貼り付けてください。','コピーできませんでした。ブラウザーのアドレスバーからリンクをコピーしてください。','リンクをコピーしました。コンピューターのブラウザーで開いてください。','開きませんでしたか？','Cindy でプロバイダーの共有を確認','Cindy が開かない場合は、リンクをコピーして Cindy → 設定 → プロバイダー →「共有されたプロバイダー」に貼り付けてください。共有リンクの有効期限は作成から 24 時間です。'],
    'ko': ['Cindy를 여는 중','이 컴퓨터의 Cindy에서 제공자 공유를 확인하세요.','Cindy 열기','링크 복사','Cindy 다운로드','유효하지 않은 공유 링크입니다. 공유한 사람에게 새 링크를 요청하세요.','유효하지 않은 링크','링크를 복사했습니다. Cindy → 설정 → 제공자 → \'나에게 공유된 제공자\'에서 링크를 붙여넣으세요.','복사하지 못했습니다. 브라우저 주소창에서 링크를 복사하세요.','링크를 복사했습니다. 컴퓨터의 브라우저에서 여세요.','열리지 않나요?','Cindy에서 제공자 공유 확인','Cindy가 열리지 않으면 링크를 복사해 Cindy → 설정 → 제공자 → \'나에게 공유된 제공자\'에 붙여넣으세요. 공유 링크는 생성 후 24시간 동안 유효합니다.']
  };
  const language = (navigator.language || 'en').toLowerCase();
  const locale = language.startsWith('zh') ? (/tw|hk|hant/.test(language) ? 'zh-TW' : 'zh-CN') : language.startsWith('ja') ? 'ja' : language.startsWith('ko') ? 'ko' : 'en';
  const text = copy[locale];
  const el = id => document.getElementById(id);
  document.documentElement.lang = locale;
  document.title = 'Cindy · ' + text[0];
  ['title', 'intro', 'open', 'copy', 'download'].forEach((id, index) => { el(id).textContent = text[index]; });
  const page = new URL(location.href);
  const [token, hint, extra] = page.hash.slice(1).split('?');
  const app = hint === undefined ? 'cindy' : /^app=(cindy|cindycn|cindydev)$/.exec(hint)?.[1];
  const suffix = '/provider-share/join';
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !app || extra !== undefined || page.search || !page.pathname.endsWith(suffix) || (page.protocol !== 'https:' && !(page.protocol === 'http:' && loopback))) {
    el('title').textContent = text[6];
    el('intro').textContent = text[5];
    document.title = 'Cindy';
    return;
  }
  const server = page.origin + page.pathname.slice(0, -suffix.length);
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const mobileCopy = {
    'en': ['Continue in the Cindy app to review this provider share.', 'If Cindy didn’t open, tap Open Cindy. You can also open the link on a computer.', 'Open Cindy Global', 'Open Cindy Mainland China'],
    'zh-CN': ['在 Cindy App 中查看并接收这个供应商分享。', '如果没有自动跳转，请点「打开 Cindy」。也可以在电脑上打开该链接。', '打开 Cindy 国际版', '打开 Cindy 中国大陆版'],
    'zh-TW': ['在 Cindy App 中查看並接受這個供應商分享。', '如果沒有自動跳轉，請點「開啟 Cindy」。也可以在電腦上開啟此連結。', '開啟 Cindy 國際版', '開啟 Cindy 中國大陸版'],
    'ja': ['Cindy アプリでプロバイダーの共有を確認してください。', '自動で開かない場合は「Cindy を開く」をタップしてください。コンピューターでもリンクを開けます。', 'Cindy グローバル版を開く', 'Cindy 中国本土版を開く'],
    'ko': ['Cindy 앱에서 제공자 공유를 확인하세요.', '자동으로 열리지 않으면 Cindy 열기를 누르세요. 컴퓨터에서도 링크를 열 수 있습니다.', 'Cindy 글로벌 버전 열기', 'Cindy 중국 본토 버전 열기']
  }[locale];
  el('download').href = app === 'cindycn' ? 'https://cindy.com.cn' : 'https://cindy.app';
  if (mobile) el('intro').textContent = mobileCopy[0];
  el('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(server + suffix + page.hash);
      el('status').textContent = text[mobile ? 9 : 7];
    }
    catch { el('status').textContent = text[8]; }
  });
  el('fallbackBefore').textContent = text[10];
  const launchUrl = scheme => scheme + '://provider-share/join?invitation=' + encodeURIComponent(token) + '&server=' + encodeURIComponent(server);
  el('open').href = launchUrl(mobile ? app : 'cindy');
  if (mobile) {
    const alternate = app === 'cindycn' ? 'cindy' : 'cindycn';
    el('alternateOpen').href = launchUrl(alternate);
    el('alternateOpen').textContent = mobileCopy[alternate === 'cindy' ? 2 : 3];
    el('alternate').hidden = false;
  }
  el('actions').hidden = false;
  // Browsers may require a gesture for custom protocols. The visible link always remains available.
  try { location.href = el('open').href; } catch { /* The user can retry with the button. */ }
  // A remaining page is not proof of failure. Offer a neutral next step without claiming success.
  setTimeout(() => {
    el('title').textContent = text[11];
    el('intro').textContent = mobile ? mobileCopy[1] : text[12];
    document.title = 'Cindy · ' + text[11];
  }, 1500);
})();`;
