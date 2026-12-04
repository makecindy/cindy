/** Byte-bounded JSONL reader. Oversized records are consumed and explicitly omitted, not truncated into JSON. */
export async function* collectionLines(input,maxBytes=4*1024*1024,{offsets=false}={}){
  let pieces=[],bytes=0,oversize=false,line=0,offset=0;
  for await(const chunk of input){
    let start=0;
    while(start<chunk.length){
      const newline=chunk.indexOf(10,start),end=newline<0?chunk.length:newline;
      const part=chunk.subarray(start,end);bytes+=part.length;
      if(bytes>maxBytes){oversize=true;pieces=[];}else if(!oversize)pieces.push(part);
      if(newline<0)break;
      line++;yield {line,oversize,text:oversize?'':Buffer.concat(pieces).toString('utf8'),...(offsets?{byteOffset:offset,byteLength:bytes}:{})};
      offset+=bytes+1;
      pieces=[];bytes=0;oversize=false;start=newline+1;
    }
  }
  if(bytes){line++;yield {line,oversize,text:oversize?'':Buffer.concat(pieces).toString('utf8'),...(offsets?{byteOffset:offset,byteLength:bytes}:{})};}
}
