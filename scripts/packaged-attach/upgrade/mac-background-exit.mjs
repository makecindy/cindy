import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export async function classifyBackgroundExit(lines, pid) {
  if (!/^[1-9]\d*$/.test(pid)) throw new Error('Expected the old application PID');
  const instances = new Map();
  const results = [];
  for await (const line of lines) {
    const event = / loginwindow\[\d+:[\da-f]+\] \[com\.apple\.launchservices:quitsupport\] (applicationDeath|applicationExited): app=(\S+) "Cindy"(.*)$/.exec(line);
    if (!event) continue;
    const [, kind, instance, detail] = event;
    if (kind === 'applicationExited') {
      const state = instances.get(instance);
      instances.delete(instance);
      if (detail.startsWith(' pid=' + pid + ',') && detail.includes('fully exited including subordinate processes')) {
        results.push(state?.terminated ? 'btm-terminated-subordinates' : 'inconclusive');
      }
    } else if (detail.includes('has non-application coalition pids [')) {
      instances.set(instance, {
        shell: /\b\d+\/bash\b/.test(detail) && /\b\d+\/sleep\b/.test(detail),
        terminated: false,
      });
    } else if (detail.includes('not allowed by BTM so terminating its subordinates')) {
      const state = instances.get(instance);
      if (state?.shell) state.terminated = true;
    }
  }
  return results.length === 1 ? results[0] : 'inconclusive';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = createInterface({ input: process.stdin });
  console.log(await classifyBackgroundExit(lines, process.argv[2]));
}
