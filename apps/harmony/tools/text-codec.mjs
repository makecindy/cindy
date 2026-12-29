import util from '@ohos.util';

// Ark's encodeInto returns the encoded bytes. The web codec's encodeInto writes
// into a second argument, so let portable session lanes use their encode branch.
export const TextEncoder=globalThis.TextEncoder ?? class {
  encode(value='') {return new util.TextEncoder().encodeInto(value);}
};
export const TextDecoder=globalThis.TextDecoder ?? class {
  constructor(encoding='utf-8',options) { this.decoder=util.TextDecoder.create(encoding,options); }
  decode(bytes=new Uint8Array()) { return this.decoder.decodeWithStream(new Uint8Array(bytes)); }
};
