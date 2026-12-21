import { useMemo, type RefObject } from "react";
import type { File } from "expo-file-system";
import type { WebView } from "react-native-webview";
import { useWebViewLifetime } from "./useWebViewLifetime";

const CHUNK_BYTES = 192 * 1024;
const REQUEST = "document-chunk:";

export type DocumentPreviewData = string | { uri: string; size: number };

export async function readDocumentPreview(
  file: File,
  platform: string,
  maxBytes: number,
): Promise<DocumentPreviewData> {
  const size = file.size;
  if (size > maxBytes) throw new Error("PREVIEW_TOO_LARGE");
  if (platform !== "android") return file.base64();
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("INVALID_DOCUMENT_SIZE");
  return { uri: file.uri, size };
}

async function readChunk(uri: string, position: number, length: number) {
  const fs = await import("expo-file-system/legacy");
  return fs.readAsStringAsync(uri, { encoding: fs.EncodingType.Base64, position, length });
}

export function useDocumentPreviewTransfer(
  data: DocumentPreviewData | null,
  html: string | null,
  web: RefObject<WebView | null>,
  uri: string,
  retry: number,
) {
  const transfer = useMemo(
    () => ({ pending: false, position: 0 }),
    [uri, retry, data, html],
  );
  const renderer = useWebViewLifetime(transfer);

  function handleChunk(message: string, fail: () => void) {
    if (!data || typeof data === "string" || !message.startsWith(REQUEST)) return false;
    if (!renderer.isCurrent() || transfer.pending) return true;
    const { position } = transfer;
    if (position >= data.size || message !== REQUEST + position) return true;
    const length = Math.min(CHUNK_BYTES, data.size - position);
    transfer.pending = true;
    void readChunk(data.uri, position, length)
      .then((base64) => {
        if (!renderer.isCurrent()) return;
        transfer.position += length;
        transfer.pending = false;
        web.current?.injectJavaScript(
          `window.__cindyDocumentChunk?.(${position},${JSON.stringify(base64)});true;`,
        );
      })
      .catch(fail);
    return true;
  }

  return { ...renderer, handleChunk };
}

export function documentChunkScript(size: number) {
  return `new Promise((resolve,reject)=>{
    const bytes=new Uint8Array(${size});
    let offset=0;
    const request=()=>window.ReactNativeWebView.postMessage('${REQUEST}'+offset);
    window.__cindyDocumentChunk=(position,encoded)=>{
      if(position!==offset)return;
      try{
        const raw=atob(encoded);
        if(raw.length!==Math.min(${CHUNK_BYTES},bytes.length-offset))throw new Error('INVALID_DOCUMENT_CHUNK');
        for(let i=0;i<raw.length;i++)bytes[offset++]=raw.charCodeAt(i);
        if(offset<bytes.length){request();return;}
        delete window.__cindyDocumentChunk;
        resolve(bytes);
      }catch(error){
        delete window.__cindyDocumentChunk;
        reject(error);
      }
    };
    request();
  })`;
}
