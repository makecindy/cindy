import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

/** Check producer continuity against the frozen export, never infer rotate order from filenames. */
export async function verifyCollectionContinuity(raw,files,producerRanges) {
  const receipts=[],io={bytesRead:0,filesRead:0,boundary:'continuity-manifest-and-retention-api-read'};
  for(const directory of new Set(files.map(f=>path.dirname(f.file)))){
    const name=path.join(directory,'export-manifest.json');
    try {
      const absolute=path.join(raw,name);
      if((await stat(absolute)).size>4*1024*1024)throw Error('manifest-memory-budget');
      const manifestBytes=await readFile(absolute);io.bytesRead+=manifestBytes.length;io.filesRead++;
      const manifest=JSON.parse(manifestBytes.toString('utf8'));
      if(!Array.isArray(manifest.continuity)){receipts.push({file:name,status:'unverified',missingReason:'producer-continuity-manifest-missing'});continue;}
      const receipt={file:name,status:'verified',frozen:manifest.frozen===true,producers:[],retention:manifest.retention??null,
        drops:{count:manifest.dropped??manifest.drops??null,sinkId:manifest.sinkId??null,ranges:manifest.droppedRanges??null,rangesTruncated:manifest.droppedRangesTruncated??null}};
      receipt.collectionIntegrity={invalid:manifest.invalid??null,transitionDropped:manifest.transitionDropped??null,failed:manifest.failed??null,rendererDrained:manifest.rendererDrained??null,rendererCoverage:manifest.rendererCoverage??null,sdkDiagnostics:manifest.sdkDiagnostics??null,engineSdkDiagnostics:manifest.engineSdkDiagnostics??null,recorderSdkDiagnostics:manifest.recorderSdkDiagnostics??null,sdkRejections:manifest.sdkRejections??null};
      receipt.collectionIntegrity.rendererDrain=manifest.rendererDrain??null;
      if(!receipt.frozen){receipt.status='partial';receipt.missingReason='continuity-window-not-frozen';}
      for(const row of files.filter(f=>path.dirname(f.file)===directory)){
        const declared=manifest.files?.find(f=>f.file===path.basename(row.file));
        if(!declared||declared.sha256!==row.sha256)throw Error('continuity-original-hash-mismatch');
        if(declared.partial)receipt.status='partial';
      }
      const retention=manifest.files?.find(f=>f.file==='retention.json');
      if(retention){
        const location=path.join(raw,directory,'retention.json');if((await stat(location)).size>1024*1024)throw Error('retention-memory-budget');
        const bytes=await readFile(location);io.bytesRead+=bytes.length;io.filesRead++;if(createHash('sha256').update(bytes).digest('hex')!==retention.sha256)throw Error('retention-hash-mismatch');
        receipt.retentionReceipt={file:path.join(directory,'retention.json'),sha256:retention.sha256,data:JSON.parse(bytes.toString('utf8'))};
      }
      for(const declared of manifest.continuity){
        const observed=producerRanges.filter(r=>path.dirname(r.file)===directory&&r.producerId===declared.producerId&&r.clockDomain===declared.clockDomain);
        const ranges=observed.flatMap(r=>r.ranges).sort((a,b)=>a[0]-b[0]),merged=[];
        let overlap=false;
        for(const range of ranges){const last=merged.at(-1);if(last&&range[0]<=last[1])overlap=true;if(last&&range[0]<=last[1]+1)last[1]=Math.max(last[1],range[1]);else merged.push([...range]);}
        const count=observed.reduce((n,r)=>n+r.count,0),first=merged[0]?.[0]??null,last=merged.at(-1)?.[1]??null;
        const rangesMatch=Array.isArray(declared.sequenceRanges)&&JSON.stringify(merged)===JSON.stringify(declared.sequenceRanges);
        const match=!overlap&&rangesMatch&&observed.every(r=>!r.truncated)&&count===declared.count&&first===declared.first&&last===declared.last;
        const gaps=merged.slice(1).map((r,i)=>[merged[i][1]+1,r[0]-1]);
        receipt.producers.push({producerId:declared.producerId,clockDomain:declared.clockDomain,count,first,last,ranges:merged,overlap,
          status:match?'range-count-matched':'mismatch-or-bounded',rangesMatch,internalGaps:gaps,declaredInternalGaps:declared.internalGaps??null,
          lossConclusion:'not-inferred; requires drop/eviction receipts',retainedPrefix:'unknown-before-first-retained-sequence'});
        if(!match)receipt.status='partial';
      }
      const undeclared=producerRanges.filter(r=>path.dirname(r.file)===directory&&!manifest.continuity.some(d=>d.producerId===r.producerId&&d.clockDomain===r.clockDomain));
      if(undeclared.length){receipt.status='partial';receipt.undeclaredProducers=undeclared.map(({producerId,clockDomain,file})=>({producerId,clockDomain,file}));}
      receipts.push(receipt);
    }catch(error){if(error.code!=='ENOENT')receipts.push({file:name,status:'unverified',missingReason:error.code??error.message});}
  }
  return {io,scope:'producer-counter-lifetime',crossFile:receipts.length&&receipts.every(r=>r.status==='verified')?'manifest-ranges-verified':'unverified-or-partial',receipts};
}

export function recordProducerRange(rows,file,event,maxSeries){
  const producerId=event.sequenceScope??event.attributes?.producerId;
  if(!producerId||event.sequence===undefined)return;
  const key=JSON.stringify([file,producerId,event.clockDomain]);
  let row=rows.get(key);
  if(!row){if(rows.size>=maxSeries)return;row={file,producerId,clockDomain:event.clockDomain,count:0,ranges:[],truncated:false};rows.set(key,row);}
  row.count++;
  const last=row.ranges.at(-1);
  if(last&&event.sequence===last[1]+1)last[1]=event.sequence;
  else if(row.ranges.length<256)row.ranges.push([event.sequence,event.sequence]);
  else row.truncated=true;
}
