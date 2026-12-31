import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { GripVertical, Pause, Play, Pencil, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { MAX_RECORDING_MS, recordingControlsBounds, recordingControlsTipSide, type RegionCaptureBegin } from '../../../shared/regionCapture';
import type { RegionScreenshotBitmap } from '../../../shared/regionScreenshot';
import { bitmapToImageData, type RegionScreenshotOverlayBridge } from './bridge';
import { CaptureRecorder } from './captureRecorder';
import { RecordingAudioToggle } from './RecordingAudioToggle';
import { SCREENSHOT_INK } from './screenshotColors';
import { nativeAudioStream } from '../remote-desktop/nativeAudioStream';
import type { RecordingAudioOptions } from '../../../shared/recordingAudio';

const FIRST_FRAME_FINISH_TIMEOUT_MS = 5000;

type Phase = 'ready' | 'preparing' | 'countdown' | 'capturing' | 'paused' | 'finishing' | 'done';
type Point = { x: number; y: number };
type Mark = { kind: 'pen' | 'arrow' | 'rect'; points: Point[] };

export function LiveCapturePanel({ begin, token, bridge, audioOptions }: { begin: RegionCaptureBegin; token: string; bridge: RegionScreenshotOverlayBridge; audioOptions: RecordingAudioOptions }) {
  const { t } = useTranslation();
  const preview = useRef<HTMLCanvasElement>(null);
  const runtime = useRef({
    phase: (begin.mode === 'video' ? 'ready' : 'countdown') as Phase, countdownUntil: 0,
    audio: null as Awaited<ReturnType<typeof nativeAudioStream>> | null, audioFailed: false, audioChanging: false,
    active: true, inFlight: null as Promise<void> | null, recorder: null as CaptureRecorder | null,
    endFirstFrameWait: null as (() => void) | null,
    canvas: null as HTMLCanvasElement | null,
    ctx: null as CanvasRenderingContext2D | null,
    imageData: undefined as ImageData | undefined,
    bitmap: begin.first, marks: [] as Mark[], draft: null as Mark | null,
    elapsed: 0, lastDisplayedSecond: -1, startedAt: 0,
  });
  const [phase, setPhase] = useState<Phase>(runtime.current.phase);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [countdown, setCountdown] = useState(3);
  const [expanded, setExpanded] = useState(false);
  const layout = begin.recordingLayout!;
  const [controls, setControls] = useState(layout.controls);
  const tipSide = recordingControlsTipSide(controls, begin.selection);
  const drag = useRef<{ pointerId: number; x: number; y: number; left: number; top: number; point: Point } | null>(null);
  const controlsRequest = useRef(0);
  const [tool, setTool] = useState<Mark['kind'] | null>(null);
  const [result, setResult] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [saving, setSaving] = useState(false);
  const [audioChanging, setAudioChanging] = useState(false);
  const [systemAudio, setSystemAudio] = useState(audioOptions.system);
  const [microphone, setMicrophone] = useState(audioOptions.microphone);
  const currentTime = () => runtime.current.elapsed + (runtime.current.phase === 'capturing' ? performance.now() - runtime.current.startedAt : 0);
  const changePhase = (next: Phase) => { runtime.current.phase = next; setPhase(next); };

  function stopAudio() {
    runtime.current.audio?.stop(); runtime.current.audio = null;
    if (begin.mode === 'video') void bridge.stopAudio(token).catch(() => {});
  }

  async function suspendAudio() {
    const audio = runtime.current.audio;
    if (audio) await Promise.all([audio.pause(), bridge.stopAudio(token)]);
  }

  async function start() {
    const state = runtime.current;
    if (state.phase !== 'ready') return;
    changePhase('preparing'); setError('');
    try {
      const error = await bridge.startAudio(token, { system: systemAudio, microphone });
      if (!state.active) return;
      if (error) { setError(error); changePhase('ready'); return; }
      if (systemAudio || microphone) {
        const audio = await nativeAudioStream(
          () => bridge.readAudio(token),
          () => state.active && !['ready', 'done', 'finishing'].includes(state.phase),
          () => {
            if (state.active && (state.phase === 'capturing' || state.phase === 'paused')) {
              state.audioFailed = true;
              state.elapsed = currentTime(); state.recorder?.pause(state.elapsed);
              changePhase('paused'); setError('audioInterrupted');
              void bridge.holdCapture(token).catch(() => {});
              stopAudio();
            } else if (state.active && state.phase === 'countdown') {
              setError('audioFailed'); changePhase('ready'); stopAudio();
            }
          },
        );
        if (!state.active) { audio.stop(); return; }
        state.audio = audio;
      }
      state.countdownUntil = performance.now() + 3000;
      setCountdown(3); changePhase('countdown');
    } catch {
      stopAudio();
      if (state.active) { setError('audioFailed'); changePhase('ready'); }
    }
  }

  function paint(bitmap: RegionScreenshotBitmap, pointer: Point | null = null) {
    const state = runtime.current;
    if (!state.canvas) {
      state.canvas = document.createElement('canvas');
      state.ctx = state.canvas.getContext('2d', begin.mode === 'gif' ? { willReadFrequently: true } : { alpha: false })!;
    }
    const canvas = state.canvas;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) { canvas.width = bitmap.width; canvas.height = bitmap.height; }
    const ctx = state.ctx!;
    state.imageData = bitmapToImageData(bitmap, state.imageData);
    ctx.putImageData(state.imageData, 0, 0);
    if (state.marks.length || state.draft) {
      ctx.strokeStyle = SCREENSHOT_INK.red;
      ctx.lineWidth = Math.max(2, bitmap.width / 350);
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      const markCount = state.marks.length + (state.draft ? 1 : 0);
      for (let i = 0; i < markCount; i++) {
        const mark = i < state.marks.length ? state.marks[i] : state.draft!;
        const points = mark.points;
        const first = points[0], last = points[points.length - 1];
        if (!first || !last) continue;
        const x0 = first.x * bitmap.width, y0 = first.y * bitmap.height;
        const x1 = last.x * bitmap.width, y1 = last.y * bitmap.height;
        ctx.beginPath();
        if (mark.kind === 'rect') ctx.rect(x0, y0, x1 - x0, y1 - y0);
        else {
          ctx.moveTo(x0, y0);
          if (mark.kind === 'arrow') {
            ctx.lineTo(x1, y1);
            const angle = Math.atan2(y1 - y0, x1 - x0), length = ctx.lineWidth * 5;
            for (const delta of [-0.5, 0.5]) { ctx.moveTo(x1, y1); ctx.lineTo(x1 - length * Math.cos(angle + delta), y1 - length * Math.sin(angle + delta)); }
          } else {
            for (let j = 1; j < points.length; j++) ctx.lineTo(points[j].x * bitmap.width, points[j].y * bitmap.height);
          }
        }
        ctx.stroke();
      }
    }
    if (pointer) {
      ctx.fillStyle = SCREENSHOT_INK.white; ctx.strokeStyle = SCREENSHOT_INK.black; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(pointer.x, pointer.y); ctx.lineTo(pointer.x + 5, pointer.y + 19); ctx.lineTo(pointer.x + 9, pointer.y + 12); ctx.lineTo(pointer.x + 16, pointer.y + 11); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
    const target = preview.current;
    if (target) {
      if (target.width !== bitmap.width || target.height !== bitmap.height) {
        target.width = bitmap.width; target.height = bitmap.height;
      }
      target.getContext('2d')!.drawImage(canvas, 0, 0);
    }
  }

  async function sample() {
    const state = runtime.current;
    const frame = await bridge.liveFrame(token, false);
    if (!state.active || !frame) return;
    if (state.phase !== 'capturing' && !state.endFirstFrameWait) return;
    {
      state.bitmap = frame.image;
      paint(frame.image, frame.cursor);
      if (!state.recorder) {
        state.startedAt = performance.now(); state.elapsed = 0; state.lastDisplayedSecond = -1;
        state.recorder = new CaptureRecorder(state.canvas!, begin.mode === 'gif' ? 'gif' : 'mp4', () => { setStatus('limit'); void finish(); }, undefined, state.audio?.track);
      }
      const now = currentTime();
      await state.recorder.add(now, !!state.endFirstFrameWait);
      if (!state.active || state.phase !== 'capturing') return;
      const wholeSecond = Math.floor(now / 1000);
      if (wholeSecond !== state.lastDisplayedSecond) {
        state.lastDisplayedSecond = wholeSecond;
        setElapsed(wholeSecond * 1000);
      }
      if (now >= MAX_RECORDING_MS) { setStatus('limit'); queueMicrotask(() => void finish()); }
    }
  }

  useEffect(() => {
    const state = runtime.current;
    state.active = true; state.countdownUntil = performance.now() + 3000;
    paint(begin.first);
    if (begin.mode === 'video') void start();
    let timer: ReturnType<typeof setTimeout>;
    const frameInterval = begin.mode === 'video' ? 33 : 100;
    const tick = async () => {
      if (!state.active) return;
      const tickStarted = performance.now();
      if (state.phase === 'countdown') {
        const remaining = Math.max(0, Math.ceil((state.countdownUntil - tickStarted) / 1000));
        setCountdown(remaining);
        if (!remaining) {
          state.startedAt = performance.now(); changePhase('capturing');
          timer = setTimeout(tick, 150);
          return;
        }
      }
      if (state.phase === 'capturing') {
        state.inFlight = sample().catch(async () => {
          if (state.endFirstFrameWait) {
            state.recorder?.dispose();
            state.recorder = null;
          }
          if (!state.active || state.phase !== 'capturing') return;
          await pause('captureFailed');
        });
        await state.inFlight;
        state.inFlight = null;
      }
      if (state.active) timer = setTimeout(tick, Math.max(0, frameInterval - (performance.now() - tickStarted)));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      if (event.repeat) return;
      if (state.phase === 'ready' || state.phase === 'preparing' || state.phase === 'countdown') {
        bridge.cancel(token);
      } else if (state.phase === 'capturing' || state.phase === 'paused') {
        void finish();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    timer = setTimeout(tick, 250);
    return () => { state.active = false; state.endFirstFrameWait?.(); clearTimeout(timer); window.removeEventListener('keydown', onKeyDown); state.recorder?.dispose(); stopAudio(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { if (expanded) paint(runtime.current.bitmap); }, [expanded]);

  async function pause(reason = '') {
    const state = runtime.current;
    if (state.audioChanging || state.audioFailed || !['capturing', 'paused'].includes(state.phase)) return;
    state.audioChanging = true; setAudioChanging(true);
    try {
      if (state.phase === 'capturing') {
        state.elapsed = currentTime(); state.recorder?.pause(state.elapsed); changePhase('paused'); setStatus('paused'); setError(reason);
        await Promise.all([suspendAudio(), bridge.holdCapture(token).catch(() => {})]);
      } else {
        const audio = state.audio;
        if (audio) {
          const error = await bridge.startAudio(token, { system: systemAudio, microphone });
          if (!state.active || state.phase !== 'paused' || state.audio !== audio) {
            await bridge.stopAudio(token); return;
          }
          if (error) { setError(error); return; }
          await audio.resume();
          if (!state.active || state.phase !== 'paused' || state.audio !== audio) { stopAudio(); return; }
        }
        state.startedAt = performance.now(); state.recorder?.resume(); changePhase('capturing'); setError(''); setStatus('recording');
      }
    } catch {
      if (state.active && state.phase === 'paused') { state.audioFailed = true; setError('audioInterrupted'); }
      stopAudio();
    } finally {
      state.audioChanging = false;
      if (state.active) setAudioChanging(false);
    }
  }

  async function finish() {
    const state = runtime.current;
    if (state.phase !== 'capturing' && state.phase !== 'paused') return;
    const firstFrame = state.phase === 'capturing' && !state.recorder ? state.inFlight : null;
    const at = currentTime();
    state.elapsed = at; setElapsed(at);
    state.recorder?.pause(at);
    changePhase('finishing');
    const audioPaused = suspendAudio().catch(() => {});
    if (firstFrame) {
      await new Promise<void>((resolve) => {
        const endWait = () => {
          clearTimeout(timer);
          state.endFirstFrameWait = null;
          resolve();
        };
        const timer = setTimeout(() => {
          state.recorder?.dispose();
          state.recorder = null;
          endWait();
        }, FIRST_FRAME_FINISH_TIMEOUT_MS);
        state.endFirstFrameWait = endWait;
        void firstFrame.then(endWait, endWait);
      });
    } else {
      await state.inFlight;
    }
    await audioPaused;
    if (!state.active) return;
    try {
      await bridge.holdCapture(token);
      {
        if (!state.recorder) { setError('captureFailed'); changePhase('done'); return; }
        const bytes = await state.recorder.finish(at);
        if (!state.active) return;
        setResult(bytes);
        changePhase('done'); setStatus('done');
        await previewRecording(bytes);
      }
    } catch { if (state.active) { setError('encodeFailed'); changePhase('done'); } }
    finally { state.recorder?.dispose(); stopAudio(); }
  }

  async function previewRecording(bytes: Uint8Array<ArrayBuffer>) {
    try {
      const opened = await bridge.previewRecording(token, bytes, begin.mode === 'gif' ? 'gif' : 'mp4');
      if (!opened && runtime.current.active) setError('previewUnavailable');
    } catch { if (runtime.current.active) setError('previewUnavailable'); }
  }

  async function saveRecording() {
    if (!result) return;
    setSaving(true);
    try {
      if (await bridge.saveRecording(token, result, begin.mode === 'gif' ? 'gif' : 'mp4')) setStatus('saved');
    } catch { setError('exportFailed'); }
    finally { if (runtime.current.active) setSaving(false); }
  }

  function point(event: PointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  }

  async function moveControls(nextExpanded: boolean, point?: Point, dragging = false) {
    const next = recordingControlsBounds(begin.selection, layout.viewport, nextExpanded, point, layout.area);
    if (!next) { setError('annotationNoRoom'); return; }
    const request = ++controlsRequest.current;
    setControls(next); setExpanded(nextExpanded);
    try {
      const accepted = await bridge.recordingControls(token, nextExpanded, point, dragging);
      if (accepted && runtime.current.active && request === controlsRequest.current) setControls(accepted);
    } catch { if (runtime.current.active) setError('captureFailed'); }
  }

  function dragPoint(event: PointerEvent<HTMLButtonElement>): Point | null {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return null;
    return { x: start.left + event.clientX - start.x, y: start.top + event.clientY - start.y };
  }

  function endDrag(event: PointerEvent<HTMLButtonElement>, finalPoint?: Point | null) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    drag.current = null;
    void moveControls(expanded, finalPoint ?? start.point);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return <div className="pointer-events-none fixed inset-0 select-none text-12 text-[var(--text-primary)]">
    <div className="absolute border-2 border-[var(--focus-ring)]" style={{ left: begin.selection.x - 2, top: begin.selection.y - 2, width: begin.selection.width + 4, height: begin.selection.height + 4 }} />
    {phase === 'countdown' && <div className="absolute flex items-center justify-center" style={{ left: begin.selection.x, top: begin.selection.y, width: begin.selection.width, height: begin.selection.height }}>
      <span role="status" aria-label={t('regionScreenshot.live.countdown', { count: countdown })} className="flex h-40 w-40 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] font-semibold leading-none tabular-nums shadow-[shadow:var(--shadow-menu)]" style={{ fontSize: 64 }}>{countdown}</span>
    </div>}
    <section aria-label={t('regionScreenshot.live.video')} className="pointer-events-auto absolute flex flex-col gap-1 overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2" style={{ left: controls.x, top: controls.y, width: controls.width, height: controls.height }}>
    <div className="flex shrink-0 items-center gap-1">
      <button type="button" aria-label={t('regionScreenshot.moveToolbar')} className="flex h-7 min-w-0 flex-1 touch-none cursor-grab items-center gap-1 rounded-full text-left hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] active:cursor-grabbing"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.preventDefault();
          drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: controls.x, top: controls.y, point: controls };
          event.currentTarget.setPointerCapture(event.pointerId);
          void moveControls(expanded, controls, true);
        }}
        onPointerMove={(event) => { const point = dragPoint(event); if (point && drag.current) { drag.current.point = point; void moveControls(expanded, point, true); } }}
        onPointerUp={(event) => endDrag(event, dragPoint(event))}
        onPointerCancel={(event) => endDrag(event)}
        onLostPointerCapture={(event) => endDrag(event)}
        onKeyDown={(event) => { const delta = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] }[event.key]; if (delta) { event.preventDefault(); void moveControls(expanded, { x: controls.x + delta[0], y: controls.y + delta[1] }); } }}>
        <span className="flex w-7 shrink-0 justify-center"><GripVertical size={14} /></span>
        {phase !== 'ready' && phase !== 'preparing' && <><span className="text-[var(--text-secondary)]">{begin.mode === 'gif' ? 'GIF' : 'MP4'}</span>
        <span className="whitespace-nowrap font-medium tabular-nums">{`${Math.floor(elapsed / 60_000)}:${String(Math.floor(elapsed / 1000) % 60).padStart(2, '0')}`} / 5:00</span></>}
      </button>
      {(phase === 'ready' || phase === 'preparing') && <>
        <RecordingAudioToggle compact source="system" enabled={systemAudio} onChange={setSystemAudio} disabled={phase === 'preparing'} error={error === 'systemAudioFailed' ? error : undefined} />
        <RecordingAudioToggle compact source="microphone" enabled={microphone} onChange={setMicrophone} disabled={phase === 'preparing'} error={error === 'microphoneFailed' ? error : undefined} />
        <Button size="xs" variant="cta" disabled={phase === 'preparing'} onClick={() => void start()}><Play size={14} />{t('regionScreenshot.live.start')}</Button>
      </>}
      {(phase === 'capturing' || phase === 'paused') && <>
        <Tip text={t('regionScreenshot.live.annotate')} side={tipSide}><Button size="sm" variant="secondary" tone={expanded ? 'default' : 'quiet'} className="w-7 px-0" aria-label={t('regionScreenshot.live.annotate')} aria-pressed={expanded} onClick={() => void moveControls(!expanded)}><Pencil size={14} /></Button></Tip>
        <Tip text={t(`regionScreenshot.live.${phase === 'capturing' ? 'pause' : 'resume'}`)} side={tipSide}><Button size="sm" variant="secondary" tone="quiet" className="w-7 px-0" disabled={audioChanging || runtime.current.audioFailed} aria-label={t(`regionScreenshot.live.${phase === 'capturing' ? 'pause' : 'resume'}`)} onClick={() => void pause()}>{phase === 'capturing' ? <Pause size={14} /> : <Play size={14} />}</Button></Tip>
      </>}
      {(phase === 'capturing' || phase === 'paused' || phase === 'finishing') && <Button size="xs" variant="cta" disabled={phase === 'finishing'} onClick={() => void finish()}><Square size={12} />{t(`regionScreenshot.live.${phase === 'finishing' ? 'finishing' : 'finish'}`)}</Button>}
      {phase === 'done' && result && <>
        <Button size="xs" variant="secondary" onClick={() => void previewRecording(result)}>{t('regionScreenshot.live.preview')}</Button>
        <Button size="xs" variant="cta" disabled={saving} onClick={() => void saveRecording()}>{t('regionScreenshot.save')}</Button>
      </>}
      <Tip text={t('regionScreenshot.cancel')} side={tipSide}><Button size="sm" variant="secondary" tone="quiet" className="w-7 px-0" disabled={saving || phase === 'finishing'} aria-label={t('regionScreenshot.cancel')} onClick={() => bridge.cancel(token)}><X size={14} /></Button></Tip>
    </div>
    <p role={error ? 'alert' : 'status'} className={`truncate ${error ? 'text-[var(--text-danger)]' : 'text-[var(--text-secondary)]'}`} title={error ? t(`regionScreenshot.live.${error}`) : undefined}>{t(`regionScreenshot.live.${error || (phase === 'ready' ? 'audioHint' : phase === 'preparing' ? 'preparingAudio' : phase === 'countdown' ? 'countdownHint' : phase === 'finishing' ? 'finishing' : status || (phase === 'paused' ? 'paused' : phase === 'done' ? 'done' : 'recording'))}`)}</p>
    {expanded && <><div className="flex min-h-12 flex-1 items-center justify-center overflow-hidden">
      <canvas ref={preview} aria-label={t('regionScreenshot.live.preview')} className="block max-h-full max-w-full" style={{ objectFit: 'contain', cursor: tool ? 'crosshair' : 'default' }}
        onPointerDown={(event) => {
          if (!tool || phase === 'done' || phase === 'finishing') return;
          event.currentTarget.setPointerCapture(event.pointerId);
          runtime.current.draft = { kind: tool, points: [point(event)] };
        }}
        onPointerMove={(event) => {
          const draft = runtime.current.draft;
          if (!draft) return;
          if (draft.points.length < 4000) draft.points.push(point(event));
          paint(runtime.current.bitmap);
        }}
        onPointerUp={() => {
          const state = runtime.current;
          if (state.draft && state.marks.length < 100) state.marks.push(state.draft);
          state.draft = null; paint(state.bitmap);
        }} onPointerCancel={() => { runtime.current.draft = null; paint(runtime.current.bitmap); }} />
    </div>
      <div className="flex flex-wrap gap-1">
        {(['pen', 'arrow', 'rect'] as const).map((kind) => <Button key={kind} size="xs" variant="secondary" tone={tool === kind ? 'default' : 'quiet'} aria-pressed={tool === kind} onClick={() => setTool(tool === kind ? null : kind)}>{t(`regionScreenshot.tools.${kind}`)}</Button>)}
        <Button size="xs" variant="secondary" tone="quiet" onClick={() => { runtime.current.marks.pop(); paint(runtime.current.bitmap); }}>{t('regionScreenshot.undo')}</Button>
      </div>
    </>}
    </section>
  </div>;
}
