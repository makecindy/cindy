export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "img-src data:",
  "media-src data:",
  "font-src data:",
  "style-src 'unsafe-inline' data:",
  "script-src 'unsafe-inline' data:",
  "worker-src 'none'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "webrtc 'block'",
].join("; ");

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;

export const HTML_SNAPSHOT_CSP = HTML_PREVIEW_CSP.replace(
  "img-src data:",
  "img-src 'self' data:",
)
  .replace("media-src data:", "media-src 'self' data:")
  .replace("font-src data:", "font-src 'self' data:")
  .replace(
    "style-src 'unsafe-inline' data:",
    "style-src 'self' 'unsafe-inline' data:",
  )
  .replace(
    "script-src 'unsafe-inline' data:",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' data:",
  )
  .replace("connect-src 'none'", "connect-src 'self'");

const DEVICE_SURFACE_GUARD =
  "<script>(function(){" +
  "var freeze=function(o,k){try{Object.defineProperty(o,k," +
  "{value:undefined,writable:false,configurable:false});}catch(e){}};" +
  "var both=function(k){freeze(navigator,k);" +
  "try{freeze(Navigator.prototype,k);}catch(e){}};" +
  "try{" +
  "['mediaDevices','getUserMedia','webkitGetUserMedia','mozGetUserMedia']" +
  ".forEach(both);" +
  "['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel']" +
  ".forEach(function(k){freeze(window,k);});" +
  "if(typeof MediaDevices!=='undefined'&&MediaDevices.prototype)" +
  "{freeze(MediaDevices.prototype,'getUserMedia');}" +
  "['HTMLIFrameElement','HTMLFrameElement','HTMLObjectElement','HTMLEmbedElement']" +
  ".forEach(function(n){try{var C=window[n];if(C&&C.prototype){" +
  "['contentWindow','contentDocument'].forEach(function(k){" +
  "try{Object.defineProperty(C.prototype,k," +
  "{get:function(){return null;},configurable:false});}catch(e){}});" +
  "}}catch(e){}});" +
  "}catch(e){}})();</scr" +
  "ipt>";

const CSP_PROLOG = `<!doctype html>${CSP_META}${DEVICE_SURFACE_GUARD}`;

export function withHtmlPreviewCsp(html: string): string {
  if (html.charCodeAt(0) === 0xfeff)
    return `\uFEFF${CSP_PROLOG}${html.slice(1)}`;
  return `${CSP_PROLOG}${html}`;
}

export function withSnapshotHtmlCsp(html: string): string {
  const prolog = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_SNAPSHOT_CSP}">${DEVICE_SURFACE_GUARD}`;
  return html.charCodeAt(0) === 0xfeff
    ? `\uFEFF${prolog}${html.slice(1)}`
    : `${prolog}${html}`;
}
