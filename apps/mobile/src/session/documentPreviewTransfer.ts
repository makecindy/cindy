import { useMemo, type RefObject } from "react";
import type { File } from "expo-file-system";
import type { WebView } from "react-native-webview";
import { useWebViewLifetime } from "./useWebViewLifetime";

const CHUNK_BYTES = 192 * 1024;
const REQUEST = "document-chunk:";
const RANGE = "document-range:";

export type DocumentPreviewData = string | { uri: string; size: number };

export async function readDocumentPreview(file: File, platform: string): Promise<DocumentPreviewData> {
  const size = file.size;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("INVALID_DOCUMENT_SIZE");
  if (platform !== "android" && size <= CHUNK_BYTES) return file.base64();
  return { uri: file.uri, size };
}

export function usesPdfRanges(data: DocumentPreviewData) {
  return typeof data !== "string" && data.size > 1024 * 1024;
}

async function readChunk(uri: string, position: number, length: number) {
  const fs = await import("expo-file-system/legacy");
  return fs.readAsStringAsync(uri, { encoding: fs.EncodingType.Base64, position, length });
}

export function useDocumentPreviewTransfer(
  data: DocumentPreviewData | null,
  html: string | null,
  web: RefObject<WebView | null>,
  ranges = false,
  attempt?: number,
) {
  const transfer = useMemo(
    () => ({ pending: false, position: 0 }),
    [data, html, ranges, attempt],
  );
  const renderer = useWebViewLifetime(transfer);

  function handleChunk(message: string, fail: () => void) {
    if (!data || typeof data === "string" || !message.startsWith(ranges ? RANGE : REQUEST)) return false;
    if (!renderer.isCurrent() || transfer.pending) return true;
    let position = transfer.position;
    let length = Math.min(CHUNK_BYTES, data.size - position);
    if (ranges) {
      const match = /^document-range:(\d{1,16}):(\d{1,6})$/.exec(message);
      if (!match) return true;
      position = Number(match[1]);
      length = Number(match[2]);
      if (!Number.isSafeInteger(position) || length <= 0 || length > CHUNK_BYTES || position > data.size - length) return true;
    } else if (position >= data.size || message !== REQUEST + position) return true;
    transfer.pending = true;
    void readChunk(data.uri, position, length)
      .then((base64) => {
        if (!renderer.isCurrent()) return;
        if (!ranges) transfer.position += length;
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

export function documentBlobScript(size: number, mime: string) {
  return `new Promise((resolve,reject)=>{
    const parts=[];
    let offset=0;
    const request=()=>window.ReactNativeWebView.postMessage('${REQUEST}'+offset);
    window.__cindyDocumentChunk=(position,encoded)=>{
      if(position!==offset)return;
      try{
        const raw=atob(encoded);
        if(raw.length!==Math.min(${CHUNK_BYTES},${size}-offset))throw new Error('INVALID_DOCUMENT_CHUNK');
        const bytes=new Uint8Array(raw.length);
        for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
        parts.push(new Blob([bytes]));
        offset+=raw.length;
        if(offset<${size}){request();return;}
        delete window.__cindyDocumentChunk;
        resolve(new Blob(parts,{type:${JSON.stringify(mime)}}));
      }catch(error){
        delete window.__cindyDocumentChunk;
        reject(error);
      }
    };
    request();
  })`;
}

export function pdfRangeScript(size: number) {
  return `(()=>{
    const ranges=[],size=${size},chunkSize=${CHUNK_BYTES};
    let current=null,closed=false;
    function request(){
      if(closed)return;
      if(!current){
        if(!ranges.length)return;
        const {begin,end}=ranges.shift();
        current={begin,end,position:begin,bytes:new Uint8Array(end-begin)};
      }
      const {position,end}=current;
      window.ReactNativeWebView.postMessage('${RANGE}'+position+':'+Math.min(chunkSize,end-position));
    }
    class LocalPdfRanges extends pdfjsLib.PDFDataRangeTransport{
      requestDataRange(begin,end){
        if(closed)return;
        if(!Number.isSafeInteger(begin)||!Number.isSafeInteger(end)||begin<0||begin>=end||end>size){
          this.abort();send({type:'error'});return;
        }
        ranges.push({begin,end});
        if(!current)request();
      }
      abort(){
        closed=true;current=null;ranges.length=0;delete window.__cindyDocumentChunk;
      }
    }
    const range=new LocalPdfRanges(size,null);
    window.__cindyDocumentChunk=(position,encoded)=>{
      if(!current||current.position!==position)return;
      try{
        const raw=atob(encoded);
        if(raw.length!==Math.min(chunkSize,current.end-position))throw new Error('INVALID_DOCUMENT_CHUNK');
        for(let i=0;i<raw.length;i++)current.bytes[position-current.begin+i]=raw.charCodeAt(i);
        current.position+=raw.length;
        if(current.position===current.end){
          const {begin,bytes}=current;
          range.onDataRange(begin,bytes);
          current=null;
        }
        request();
      }catch{range.abort();send({type:'error'});}
    };
    return {range,length:size,rangeChunkSize:chunkSize,disableStream:true,disableAutoFetch:true};
  })()`;
}
