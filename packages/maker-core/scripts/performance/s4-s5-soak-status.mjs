/** Read-only live status; incomplete journal tail is reported without modifying it. */
import {readFile} from 'node:fs/promises';
import path from 'node:path';
const directory=path.resolve(process.argv[2]);
const text=await readFile(path.join(directory,'journal.jsonl'),'utf8');
const complete=text.endsWith('\n');const lines=text.split('\n');lines.pop();
const events=lines.filter(Boolean).map(JSON.parse),samples=events.filter(e=>e.type==='sample').map(e=>e.data),last=samples.at(-1);
const phases=Object.fromEntries([...new Set(samples.map(s=>s.phase))].map(phase=>[phase,samples.filter(s=>s.phase===phase).length]));
const identities=samples.map(s=>JSON.stringify(s.processes.map(p=>({role:p.role,pid:p.pid,createdAt:p.createdAt}))));
const done=events.filter(e=>e.type==='cycle');
console.log(JSON.stringify({completeJournalTail:complete,lastReceiptUtc:events.at(-1)?.atUtc,phase:last?.phase,latestPlannedMinute:last?.plannedMs/60000,operationAttempts:events.filter(e=>e.type==='cycle-start').length,operationCompleted:done.filter(e=>e.data.status==='completed').length,operationOtherTerminals:done.filter(e=>e.data.status!=='completed').length,failureEvents:events.filter(e=>e.type==='failure').length,samples:samples.length,phases,sameProcessIdentities:new Set(identities).size===1,pids:[last?.mainPid,last?.rendererPid],ended:events.some(e=>e.type==='end')}));
