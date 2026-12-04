import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeObservationIndex } from './collection-observations.mjs';

/** Explicit originals only; never scan live userData or infer package inclusion from source. */
export async function ingestCollection({source,files,out,runId}) {
  const raw=await realpath(source);await mkdir(out,{recursive:true});
  const originals=path.join(out,'originals');await mkdir(originals,{recursive:true});
  const provenance=[];
  for(const name of files) {
    if(!/\.(jsonl|ndjson)$/.test(name)&&!['collector-manifest.json','export-manifest.json','retention.json'].includes(path.basename(name)))throw Error('Unsupported collection original');
    const input=await realpath(path.resolve(raw,name)),relative=path.relative(raw,input);
    if(relative.startsWith('..')||path.isAbsolute(relative))throw Error('Original outside explicit source');
    const destination=path.join(originals,relative);await mkdir(path.dirname(destination),{recursive:true});
    const hash=createHash('sha256');let bytes=0;
    await pipeline(createReadStream(input),new Transform({transform(chunk,_encoding,callback){hash.update(chunk);bytes+=chunk.length;callback(null,chunk);}}),createWriteStream(destination,{flags:'wx'}));
    provenance.push({file:relative.split(path.sep).join('/'),sha256:hash.digest('hex'),bytes});
  }
  await writeFile(path.join(out,'originals.json'),JSON.stringify({runId,source:raw,files:provenance},null,2)+'\n',{flag:'wx'});
  return writeObservationIndex({raw:originals,out,runId,files:provenance.filter(f=>/\.(jsonl|ndjson)$/.test(f.file)).map(f=>f.file)});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [request]=process.argv.slice(2);if(!request)throw Error('Usage: collection-ingest.mjs REQUEST_JSON');
  const config=JSON.parse((await readFile(request,'utf8')).replace(/^\uFEFF/,''));
  const result=await ingestCollection(config);console.log(JSON.stringify({files:result.files.length,records:result.files.reduce((n,f)=>n+f.observationRecords,0),issues:result.issueCount}));
}
