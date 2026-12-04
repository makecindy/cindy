// Isolated Electron API observation only: no Cindy bootstrap/accounts/database.
const {app,BrowserWindow,session}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const out=process.argv[2];
app.setPath('userData',path.join(out,'profile'));
let win,externalRequests=0;
const report={schema:'cindy-resource-role-fixture-v1',status:'started',scope:'isolated-electron-api-fixture-not-cindy-desktop',
  platform:process.platform,arch:process.arch,version:process.versions.electron,mainPid:process.pid,
  modelRequests:0,externalRequests:0,samples:[],workload:'blank idle 1s then fixed canvas/renderer CPU 1s',
  limitations:['not-full-Cindy-Desktop','short-functional-not-steady-idle-or-formal','working-set-not-exclusive-memory']};
const roles={Browser:'main',Tab:'renderer',GPU:'gpu',Utility:'utility',Zygote:'other','Sandbox helper':'other',
  'Pepper Plugin':'other','Pepper Plugin Broker':'other'};
const sample=phase=>{
  const start=performance.now();const rows=app.getAppMetrics();const end=performance.now();
  report.samples.push({phase,atMs:(start+end)/2,startedAtMs:start,endedAtMs:end,
    processes:rows.map(p=>({pid:p.pid,nativeType:p.type,role:roles[p.type]??null,
      createdAt:Number.isFinite(p.creationTime)?p.creationTime:null,
      cpuSeconds:Number.isFinite(p.cpu?.cumulativeCPUUsage)?p.cpu.cumulativeCPUUsage:null,
      workingSetBytes:Number.isFinite(p.memory?.workingSetSize)?p.memory.workingSetSize*1024:null}))});
};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
  session.defaultSession.webRequest.onBeforeRequest((details,cb)=>{
    if(!details.url.startsWith('data:')&&!details.url.startsWith('about:')){externalRequests++;cb({cancel:true});}else cb({});
  });
  win=new BrowserWindow({show:false,width:640,height:480,webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,
    nodeIntegration:false,backgroundThrottling:false}});
  win.on('closed',()=>{win=null;});
  await win.loadURL('data:text/html,<canvas width="600" height="400"></canvas>');
  // Startup warm period belongs to neither idle nor active window.
  await wait(350);
  for(let i=0;i<6;i++){sample('idle');if(i<5)await wait(200);}
  sample('active');
  const action=win.webContents.executeJavaScript(`new Promise(resolve=>{const start=performance.now();let frames=0;
    const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
    function tick(){const until=performance.now()+4;let value=0;while(performance.now()<until)value+=Math.sqrt(value+1);
      ctx.fillStyle='rgb('+((frames*7)%255)+',40,80)';ctx.fillRect(0,0,600,400);frames++;
      if(performance.now()-start<1000)requestAnimationFrame(tick);else resolve({frames,elapsedMs:performance.now()-start});}tick();})`);
  for(let i=0;i<6;i++){await wait(200);sample('active');}
  report.operation=await action;report.status='completed';
}).catch(()=>{report.status='failed';report.reason='fixture-or-api-failed';}).finally(()=>{
  report.externalRequests=externalRequests;
  fs.writeFileSync(path.join(out,'capture.json'),JSON.stringify(report,null,2),{flag:'wx'});
  if(win&&!win.isDestroyed())win.destroy();app.quit();
});
