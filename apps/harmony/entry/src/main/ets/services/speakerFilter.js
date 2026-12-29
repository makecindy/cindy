import { SpeakerGate, SPEAKER_GATE_STRICTNESS_THRESHOLDS, isSpeakerGateStrictness, pcm16ToFloat,
  createOnnxSpeakerGateEngine, createOnnxSpeakerEnrollmentEngine, buildSpeakerEnrollment } from './protocol.generated';

// Recording and profile mutations belong to the settings page which initiated them.
export class SpeakerFilter {
  constructor(app) { this.app=app; this.pending=Promise.resolve(); }
  cancel() {
    const session=this.page;
    this.page=undefined;
    session?.cancel?.();
    session?.clips.splice(0);
  }
  begin() {
    this.cancel();
    const app=this.app, port=app.native.speaker, owner=app.session?.id, epoch=app.authEpoch;
    const session={clips:[],guard:()=>{
      if (!owner || this.page!==session || app.session?.id!==owner || app.authEpoch!==epoch || app.backgrounded) throw Error('cancelled');
    }};
    this.page=session;
    const save=async value=>{
      const write=this.pending.then(async()=>{ session.guard(); await port.write(owner,value); });
      this.pending=write.catch(()=>{});
      await write;
      session.guard();
      session.profile=value;
    };
    const view=()=>({ready:!!session.models,enrolled:!!session.profile,enabled:!!session.profile?.enabled,
      level:session.profile?.level || 'standard',clips:session.clips.length});
    return {
      close:()=>{ if (this.page===session) this.cancel(); },
      stop:()=>session.finish?.(),
      run:async (action,value,started)=>{
        session.guard();
        if (session.busy) throw Error('busy');
        session.busy=true;
        try {
          if (action==='load') {
            await this.pending;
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
    if (!port || !current()) return;
    await this.pending;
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
