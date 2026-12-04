import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {runUi} from './candidate-ui.mjs';

// The full action UUID stays in the receipts. Reserve a short, private profile
// path so Chromium export and the profile's nested Git files fit on Windows.
export async function createNavigationHome(out) {
  const work = path.join(out, 'work');
  await mkdir(work, {recursive:true});
  return mkdtemp(path.join(work, 'n-'));
}

export async function collectNavigation({ctx,root,dest,modes}) {
  const id=randomUUID(),base=path.join(dest,'navigation');
  const options={id,base,repo:root,manifest:ctx['package-build'],source:ctx['test-profile'],
    ownedHome:await createNavigationHome(ctx.out)};
  const files=[],actions=[];
  await runUi({...options,mode:'open-local'});
  try {
    for (const mode of modes) {
      await runUi({...options,mode});
      const prefix={history:'history-', 'buddy-open':'buddy-open-',update:'buddy-pin-', 'history-cycles':'cycles-'}[mode];
      const names=(await readdir(base)).filter(n=>n.startsWith(id+'-'+prefix));
      assert.equal(names.length,1);
      const file=path.join(base,names[0]), bytes=await readFile(file), receipt=JSON.parse(bytes);
      if (mode==='history-cycles') {
        assert.equal(receipt.samples.length,12);
        assert(receipt.samples.every(a=>a.status==='ok' && Number.isFinite(a.route) && a.first>=a.route));
        actions.push({mode,file:names[0],intervalsMs:receipt.samples.map(a=>a.first-a.route)});
      } else {
        const trace=await readFile(receipt.raw);
        assert.equal(createHash('sha256').update(trace).digest('hex'),receipt.sha256);
        if (receipt.partial !== false || receipt.dropped !== 0 || receipt.incomplete !== 0 || receipt.droppedSpans !== 0) {
          const status = JSON.parse(trace).chromium?.exportStatus ?? 'unreported';
          assert.fail(`${mode} trace ${receipt.traceId}: partial=${receipt.partial}, droppedEvents=${receipt.dropped}, incompleteSpans=${receipt.incomplete}, droppedSpans=${receipt.droppedSpans}, chromiumExport=${status}`);
        }
        const result=receipt.result;
        if(mode==='history')assert(result.correctRoute && result.rows===1800 && result.first.visible==='visible');
        if(mode==='buddy-open')assert(result.route.endsWith('/'+result.id));
        if(mode==='update')assert.equal(result.readback,'取消置顶');
        const archived=path.join(base,mode+'-trace.json');
        await writeFile(archived,trace,{flag:'wx'});
        files.push({file:archived,sha256:receipt.sha256});
        actions.push({mode,file:names[0],trace:path.basename(archived),sha256:receipt.sha256,reportId:receipt.traceId});
      }
      files.push({file,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
  } finally {await runUi({...options,mode:'close'});}
  const summary=path.join(base,'operations.json');
  await writeFile(summary,JSON.stringify({kind:'candidate-local-navigation-v1',runId:ctx.runId,actions}),{flag:'wx'});
  return [...files,{file:summary}];
}
