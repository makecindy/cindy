import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

/** Offline V8 graph inventory. Self sizes are additive; retaining paths are
 * witnesses; dominator sizes apply only to this non-weak graph. Weak edges are never ownership proof.
 * String contents are omitted even in the local summary. Raw snapshots stay private.
 */
export function analyzeHeap(snapshot, { marker = 'CindyMemoryPayload:', limit = 20 } = {}) {
  const { nodes, edges, strings } = snapshot, meta = snapshot.snapshot.meta;
  const nf = meta.node_fields, ef = meta.edge_fields, nw = nf.length, ew = ef.length;
  const ni = Object.fromEntries(nf.map((name, index) => [name, index]));
  const ei = Object.fromEntries(ef.map((name, index) => [name, index]));
  for (const name of ['type','name','id','self_size','edge_count']) assert(Number.isInteger(ni[name]), name);
  for (const name of ['type','name_or_index','to_node']) assert(Number.isInteger(ei[name]), name);
  assert(nodes.length % nw === 0 && edges.length % ew === 0, 'Malformed heap arrays');
  const count = nodes.length / nw, starts = new Uint32Array(count + 1);
  const types = meta.node_types[ni.type], edgeTypes = meta.edge_types[ei.type];
  const type = n => types[nodes[n * nw + ni.type]];
  const name = n => strings[nodes[n * nw + ni.name]] ?? '';
  const size = n => nodes[n * nw + ni.self_size];
  const display = n => /string/.test(type(n)) ? `(${type(n)} contents omitted)` : name(n).slice(0, 160);
  let offset = 0, totalSelfBytes = 0;
  const groups = new Map(), markers = [], largest = [];
  for (let n = 0; n < count; n++) {
    starts[n] = offset; offset += nodes[n * nw + ni.edge_count] * ew;
    const bytes = size(n); totalSelfBytes += bytes;
    const key = type(n) + ':' + display(n);
    const group = groups.get(key) ?? { type: type(n), name: display(n), count: 0, selfBytes: 0 };
    group.count++; group.selfBytes += bytes; groups.set(key, group);
    if (type(n) === 'string' && name(n).length > marker.length && name(n).startsWith(marker)) markers.push(n);
    // Bounded top list avoids sorting all graph nodes.
    if (largest.length < limit || bytes > size(largest.at(-1))) {
      largest.push(n); largest.sort((a,b) => size(b) - size(a)); largest.length = Math.min(limit, largest.length);
    }
  }
  starts[count] = offset; assert.equal(offset, edges.length, 'Edge count mismatch');
  const parent = new Int32Array(count).fill(-1), incoming = new Int32Array(count).fill(-1);
  const queue = new Uint32Array(count); let head = 0, tail = 1; queue[0] = 0; parent[0] = 0;
  while (head < tail) {
    const n = queue[head++];
    for (let e = starts[n]; e < starts[n+1]; e += ew) {
      const to = edges[e + ei.to_node] / nw;
      assert(Number.isInteger(to) && to >= 0 && to < count, 'Invalid edge destination');
      if (edgeTypes[edges[e + ei.type]] === 'weak' || parent[to] !== -1) continue;
      parent[to] = n; incoming[to] = e; queue[tail++] = to;
    }
  }
  const retained = dominatorSizes({count,starts,edges,ew,ei,nw,edgeTypes,size});
  const describe = n => ({ id: nodes[n*nw+ni.id], type:type(n), name:display(n), selfBytes:size(n),nonWeakGraphRetainedBytes:retained[n] });
  const witness = n => {
    if (parent[n] === -1) return { ...describe(n), path: null, reason:'no-nonweak-root-path' };
    const reverse = []; let current = n;
    while (current !== 0 && reverse.length < 80) {
      const e = incoming[current], kind = edgeTypes[edges[e+ei.type]], raw = edges[e+ei.name_or_index];
      reverse.push({ ...describe(current), via:kind === 'element' || kind === 'hidden' ? String(raw) : (strings[raw] ?? '').slice(0,160), edgeType:kind });
      current = parent[current];
    }
    return { ...describe(n), path:reverse.reverse(), pathTruncated:current !== 0 };
  };
  return {
    schema:'cindy-heap-inventory-v1', nodeCount:count, totalSelfBytes, nonWeakReachableNodes:tail,
    topGroups:[...groups.values()].sort((a,b)=>b.selfBytes-a.selfBytes).slice(0,limit),
    largestNodes:largest.map(witness),
    topDominators:Array.from({length:count},(_,n)=>n).filter(n=>n!==0 && type(n)!=='synthetic')
      .sort((a,b)=>(retained[b]??-1)-(retained[a]??-1)).slice(0,limit).map(witness),
    syntheticPayload:{count:markers.length,selfBytes:markers.reduce((sum,n)=>sum+size(n),0),examples:markers.slice(0,5).map(witness)},
    limitations:['V8 isolate graph only; excludes unrepresented native/GPU/other-isolate memory',
      'selfBytes is shallow size; nonWeakGraphRetainedBytes is dominator size in this graph, not whole-process exclusive memory',
      'non-weak root paths are reference witnesses; ephemeron/conditional edges need DevTools review',
      'snapshot collection may force GC; not natural recovery or a latency benchmark',
      'payload count excludes sliced/concatenated/external strings not named by full prefix'],
  };
}

// Lengauer-Tarjan dominators, iterative DFS and path compression. A shared child
// must be charged to its common dominator, never to both apparent owners.
function dominatorSizes({count,starts,edges,ew,ei,nw,edgeTypes,size}) {
  const number=new Uint32Array(count),vertex=new Uint32Array(count+1),parent=new Uint32Array(count+1);
  const cursor=new Uint32Array(starts),stack=new Uint32Array(count);let depth=1,total=1;
  stack[0]=0;number[0]=1;vertex[1]=0;
  const strong=e=>edgeTypes[edges[e+ei.type]]!=='weak';
  while(depth){
    const n=stack[depth-1];let e=cursor[n];
    if(e>=starts[n+1]){depth--;continue;}cursor[n]+=ew;
    const to=edges[e+ei.to_node]/nw;
    if(!strong(e)||number[to])continue;
    number[to]=++total;vertex[total]=to;parent[total]=number[n];stack[depth++]=to;
  }
  const heads=new Int32Array(total+1).fill(-1),next=new Int32Array(edges.length/ew),from=new Uint32Array(edges.length/ew);
  let link=0;
  for(let n=0;n<count;n++)if(number[n])for(let e=starts[n];e<starts[n+1];e+=ew){
    const to=number[edges[e+ei.to_node]/nw];if(!strong(e)||!to)continue;
    from[link]=number[n];next[link]=heads[to];heads[to]=link++;
  }
  const semi=new Uint32Array(total+1),label=new Uint32Array(total+1),ancestor=new Uint32Array(total+1),idom=new Uint32Array(total+1);
  const bucket=new Uint32Array(total+1),bucketNext=new Uint32Array(total+1),compress=[];
  for(let n=1;n<=total;n++)semi[n]=label[n]=n;
  const evaluate=v=>{
    if(!ancestor[v])return label[v];
    let u=v;compress.length=0;
    while(ancestor[ancestor[u]]){compress.push(u);u=ancestor[u];}
    while(compress.length){u=compress.pop();const a=ancestor[u];if(semi[label[a]]<semi[label[u]])label[u]=label[a];ancestor[u]=ancestor[a];}
    return label[v];
  };
  for(let w=total;w>=2;w--){
    for(let e=heads[w];e!==-1;e=next[e])semi[w]=Math.min(semi[w],semi[evaluate(from[e])]);
    bucketNext[w]=bucket[semi[w]];bucket[semi[w]]=w;ancestor[w]=parent[w];
    for(let v=bucket[parent[w]];v;v=bucketNext[v]){const u=evaluate(v);idom[v]=semi[u]<semi[v]?u:parent[w];}
    bucket[parent[w]]=0;
  }
  for(let w=2;w<=total;w++)if(idom[w]!==semi[w])idom[w]=idom[idom[w]];
  const totals=new Float64Array(total+1);
  for(let n=1;n<=total;n++)totals[n]=size(vertex[n]);
  for(let n=total;n>=2;n--)totals[idom[n]]+=totals[n];
  return Array.from({length:count},(_,n)=>number[n]?totals[number[n]]:null);
}

if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const [file,out,marker]=process.argv.slice(2);
  assert(file&&out,'Usage: memory-heap-analysis.mjs PRIVATE_SNAPSHOT NEW_PRIVATE_SUMMARY_JSON');
  assert((await stat(file)).size<=512*1024*1024,'Snapshot exceeds bounded offline parser size');
  const bytes=await readFile(file);
  const summary={source:{file:path.resolve(file),bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},
    ...analyzeHeap(JSON.parse(bytes),marker?{marker}:{})};
  await writeFile(out,JSON.stringify(summary,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({summary:path.resolve(out),nodes:summary.nodeCount,selfBytes:summary.totalSelfBytes}));
}
