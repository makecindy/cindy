import util from '@ohos.util';

export const TextEncoder=globalThis.TextEncoder ?? class {
  encode(value='') {return value === '' ? new Uint8Array(0) : new util.TextEncoder().encodeInto(value);}
};
export const TextDecoder=globalThis.TextDecoder ?? class {
  constructor(encoding='utf-8',options) { this.decoder=util.TextDecoder.create(encoding,options); }
  decode(bytes=new Uint8Array()) { return this.decoder.decodeWithStream(new Uint8Array(bytes)); }
};
