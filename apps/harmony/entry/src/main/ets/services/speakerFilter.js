import { SpeakerGate, SPEAKER_GATE_STRICTNESS_THRESHOLDS, isSpeakerGateStrictness, pcm16ToFloat,
  createOnnxSpeakerGateEngine, createOnnxSpeakerEnrollmentEngine, buildSpeakerEnrollment } from './protocol.generated';

export class SpeakerFilter {
  constructor(app) {
    this.app=app;
    this.pending=Promise.resolve();
    this.removals=new Set();
    this.retryCleanup=false;
  }
  supported() {
    const abis=this.app.native?.speaker?.abiList;
    return typeof abis==='string' && abis.split(/[,\s]+/).includes('arm64-v8a');
  }
  cleanup(owner) {
    const port=this.app.native?.speaker;
    if (!port) return Promise.resolve();
    this.pending=this.pending.then(async()=>{
      if (owner) this.removals.add(owner);
      try {
        const saved=await port.readCleanup?.() ?? [];
        if (!Array.isArray(saved) || saved.some(id=>typeof id!=='string' || !id)) throw Error('INVALID_CLEANUP');
        for (const id of saved) this.removals.add(id);
        this.retryCleanup=false;
      } catch {
        this.retryCleanup=true;
      }
      if (!this.removals.size) return;
      if (owner && !this.retryCleanup) {
        try { await port.saveCleanup?.([...this.removals]); } catch {}
      }
      for (const id of this.removals) {
        try {
          await port.write(id,undefined);
          this.removals.delete(id);
        } catch {}
      }
      if (!this.retryCleanup) {
        try { await port.saveCleanup?.([...this.removals]); } catch { this.retryCleanup=true; }
      }
    });
    return this.pending;
  }
  async ready(owner) {
    await this.pending;
    if (this.retryCleanup || this.removals.has(owner)) await this.cleanup();
    return !this.retryCleanup && !this.removals.has(owner);
  }
  cancel() {
    const session=this.page;
    this.page=undefined;
    this.resumePage=undefined;
    session?.cancel?.();
    session?.clips.splice(0);
  }
  setBackgrounded(backgrounded) {
    if (backgrounded) {
      const resume=this.page?.resume;
      this.cancel();
      this.resumePage=resume;
    } else {
      const resume=this.resumePage;
      this.resumePage=undefined;
      resume?.();
    }
  }
  begin(reopen) {
    this.cancel();
    const app=this.app, port=app.native.speaker, owner=app.session?.id, epoch=app.authEpoch;
    const current=()=>owner && app.session?.id===owner && app.authEpoch===epoch && !app.backgrounded;
    const resume=()=>{if (current()) reopen?.();};
    const session={clips:[],resume,guard:()=>{
      if (this.page!==session || !current()) throw Error('cancelled');
    }};
    this.page=session;
    const save=async value=>{
      const write=this.pending.then(async()=>{
        session.guard();
        if (this.retryCleanup || this.removals.has(owner)) throw Error('unavailable');
        await port.write(owner,value);
      });
      this.pending=write.catch(()=>{});
      await write;
      session.guard();
      session.profile=value;
    };
    const view=()=>({ready:!!session.models,enrolled:!!session.profile,enabled:!!session.profile?.enabled,
      canToggle:!!session.profile && (!!session.models || session.profile.enabled),
      level:session.profile?.level || 'standard',clips:session.clips.length});
    return {
      close:()=>{ if (this.page===session || this.resumePage===resume) this.cancel(); },
      stop:()=>session.finish?.(),
      run:async (action,value,started)=>{
        session.guard();
        if (!this.supported()) throw Error('unavailable');
        if (session.busy) throw Error('busy');
        session.busy=true;
        try {
          if (action==='load') {
            if (!await this.ready(owner)) throw Error('unavailable');
            session.guard();
            session.profile=await port.read(owner);
            session.guard();
            session.models=await port.ensureModels(app.context);
          } else if (action==='download') {
            session.models=await port.ensureModels(app.context,session);
          } else if (action==='record' && session.models && session.clips.length<3) {
            const clip=await port.record(app.context,session,started);
            session.guard();
            if (clip.byteLength<64000) throw Error('too_short');
            session.clips.push(clip);
          } else if (action==='reset') {
            session.clips.splice(0);
          } else if (action==='enroll' && session.clips.length===3) {
            const runner=await port.open(session.models);
            try {
              session.guard();
              const result=await buildSpeakerEnrollment(createOnnxSpeakerEnrollmentEngine(runner),session.clips.map(pcm16ToFloat));
              session.guard();
              if (!result.ok) {
                session.clips.splice(result.clipIndex ?? 0);
                return {...view(),failure:result.reason};
              }
              await save({embedding:result.embedding,level:session.profile?.level || 'standard',enabled:true});
              session.clips.splice(0);
            } finally { runner.close(); }
          } else if (action==='delete') {
            await save(undefined);
            session.clips.splice(0);
          } else if (action==='toggle' && session.profile && (session.models || value==='off')) {
            await save({...session.profile,enabled:value==='on'});
          } else if (action==='level' && session.profile && isSpeakerGateStrictness(value)) {
            await save({...session.profile,level:value});
          } else throw Error('unavailable');
          session.guard();
          return view();
        } finally { session.busy=false; }
      }
    };
  }
  async gate(onFiltered) {
    const app=this.app, port=app.native?.speaker, owner=app.session?.id, epoch=app.authEpoch;
    const current=()=>owner && owner===app.session?.id && app.authEpoch===epoch && !app.backgrounded;
    if (!this.supported() || !current()) return;
    if (!await this.ready(owner) || !current()) return;
    const profile=await port.read(owner);
    if (!profile?.enabled || !current()) return;
    const models=await port.ensureModels(app.context);
    if (!models || !current()) return;
    const runner=await port.open(models);
    if (!current()) { runner.close(); return; }
    const gate=new SpeakerGate({
      engine:createOnnxSpeakerGateEngine(runner),enrolledEmbedding:profile.embedding,
      ...SPEAKER_GATE_STRICTNESS_THRESHOLDS[profile.level],
      onDecision:decision=>{ if (!decision.accepted && current()) onFiltered?.(); }
    });
    return {
      begin:emit=>gate.begin((pcm,trace)=>{ if(current()) emit(pcm,trace); }),
      push:(pcm,trace)=>gate.push(pcm,trace),
      finish:()=>gate.finish(),
      abort:()=>{gate.abort();runner.close();}
    };
  }
}
