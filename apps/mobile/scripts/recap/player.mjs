import { prepareYearRecap, storyFrames, storyWords, cursorPosition } from '@usage/recapStory';
import { buildYearRecaps, recapScenes, sceneDuration } from '@usage/yearRecap';
import { recapThemes } from '@usage/recapThemes';
import { createRecapMovie } from '@usage/recapMovie';
import { encodeRecap } from '@usage/recapExport';
import { rankTimes, startScrub } from '@usage/recapGestures';
import { createUsageModelResolver } from '@shared/usageModelLabel';

const resolveModel = createUsageModelResolver(RECAP_MODELS);
const byId = (id) => document.getElementById(id);
const emit = (message) => window.ReactNativeWebView.postMessage(JSON.stringify(message));
const fail = () => emit({ type: 'error' });
const clock = (ms) => Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');
const pauseFrame = () => new Promise((r) => requestAnimationFrame(r));
const makeCanvas = () => document.createElement('canvas');
function classifyExportError(error) {
  const text = error instanceof Error ? error.message : String(error ?? '');
  if (/insecure context/i.test(text)) return 'insecure-context';
  if (/VideoEncoder is not available|AudioEncoder is not available/i.test(text))
    return 'encoder-unavailable';
  if (/encoder configuration|not supported|unsupported/i.test(text)) return 'codec-unsupported';
  if (/timeout/i.test(text)) return 'timeout';
  if (/memory|alloc/i.test(text)) return 'oom';
  return 'unknown';
}

window.loadRecap = async ({ history, year, locale, source, partial, reduced, copy, connections }) => {
  const t = RECAP_LABELS[locale] || RECAP_LABELS[locale.startsWith('zh') ? 'zh-CN' : 'en'];
  const canvas = byId('canvas'),
    progress = byId('progress'),
    selector = byId('year');
  const validKinds = new Set(['codex', 'claude-code', 'acp', 'pi', 'auxiliary', 'media']);
  for (const row of history.modelDaily) {
    Object.assign(row, resolveModel(row.model));
    if (!validKinds.has(row.agentKind)) row.agentKind = '';
  }
  const years = buildYearRecaps(history);
  for (const item of years) selector.add(new Option(t.watch.replace('{{year}}', item.year), item.year));
  selector.disabled = years.length === 1;
  selector.setAttribute('aria-label', t.year);
  const words = storyWords((k) => t[k.split('.').pop()]);
  let data,
    scenes,
    theme = 'story',
    movie,
    offsets,
    total,
    elapsed = 0,
    paused = reduced,
    frame,
    previous,
    job,
    portrait = true,
    version = 0;
  const music = byId('music'),
    sheet = byId('sheet'),
    cards = byId('cards'),
    choose = byId('choose');
  music.checked = true;
  byId('musicLabel').textContent = t.music;
  byId('previous').ariaLabel = t.prev;
  byId('next').ariaLabel = t.next;
  byId('templates').textContent = copy.templates;
  byId('done').textContent = copy.done;
  choose.ariaLabel = copy.templates;
  byId('aspect').onclick = () => {
    portrait = !portrait;
    void setTheme(theme).catch(fail);
  };
  function title() {
    return [
      data.desk?.partial && !partial ? source + ' · ' + t.partial : source,
      data.first.replaceAll('-', '.') + ' – ' + data.through.replaceAll('-', '.'),
      t.includesCache,
    ].join('   /   ');
  }
  function locate(ms) {
    return Math.max(
      0,
      offsets.findLastIndex((v) => v <= ms),
    );
  }
  function draw() {
    if (!movie) return;
    const index = locate(elapsed);
    movie.draw(scenes[index], index, elapsed - offsets[index], title(), scenes.length);
    progress.value = elapsed;
    const label = scenes[index].title;
    if (byId('chapter').textContent !== label) byId('chapter').textContent = label;
    progress.ariaLabel = label;
    byId('clock').textContent = clock(elapsed) + ' / ' + clock(total);
    const symbol = paused ? (elapsed >= total ? '↻' : '▶') : 'Ⅱ';
    const button = byId('toggle');
    if (button.textContent !== symbol) button.textContent = symbol;
    button.ariaLabel = paused ? (elapsed >= total ? t.replay : t.play) : t.pause;
    byId('previous').disabled = index === 0;
    byId('next').disabled = index === scenes.length - 1;
  }
  function update() {
    cancelAnimationFrame(frame);
    draw();
    if (!paused && movie && !document.hidden && !job) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  function tick(now) {
    elapsed = Math.min(total, elapsed + Math.max(0, now - previous));
    previous = now;
    if (elapsed >= total) paused = true;
    draw();
    if (!paused) frame = requestAnimationFrame(tick);
  }
  function pause() {
    paused = true;
    update();
  }
  function toggle() {
    if (elapsed >= total) elapsed = 0;
    paused = !paused;
    update();
  }
  function step(delta) {
    const next = Math.max(0, Math.min(scenes.length - 1, locate(elapsed) + delta));
    elapsed = offsets[next] + (paused ? Math.round(sceneDuration(scenes[next]) / 2) : 0);
    update();
  }
  const broken = new Set();
  async function setTheme(name) {
    const revision = ++version;
    cancelAnimationFrame(frame);
    movie?.dispose?.();
    movie = null;
    theme = name;
    choose.textContent = t[name] + '  ⌃';
    byId('aspect').textContent = portrait ? t.portrait : t.landscape;
    canvas.style.aspectRatio = portrait ? '4/5' : '8/5';
    try {
      const instance = await createRecapMovie(canvas, data, portrait, theme);
      if (revision !== version) {
        instance.dispose?.();
        return;
      }
      movie = instance;
      update();
    } catch (e) {
      if (revision !== version) return;
      if (name === 'mountains') throw e;
      broken.add(name);
      await setTheme('mountains');
    }
  }
  async function changeYear(value) {
    data = prepareYearRecap(years.find((row) => row.year === value) || years[0], history, connections);
    selector.value = data.year;
    if (!data.story && theme === 'story') theme = 'mountains';
    scenes = storyFrames(data, recapScenes(data, locale, t), words, locale);
    total = elapsed = 0;
    offsets = scenes.map((scene) => {
      const start = total;
      total += sceneDuration(scene);
      return start;
    });
    progress.max = total;
    await setTheme(theme);
  }
  selector.onchange = () => changeYear(Number(selector.value)).catch(fail);
  byId('toggle').onclick = toggle;
  byId('previous').onclick = () => step(-1);
  byId('next').onclick = () => step(1);
  progress.oninput = () => {
    elapsed = Number(progress.value);
    pause();
  };
  document.onvisibilitychange = () => {
    if (document.hidden) pause();
  };
  window.pauseRecap = pause;
  let touch;
  canvas.onpointerdown = (e) => {
    if (!e.isPrimary || !movie) return;
    const index = locate(elapsed),
      chapter = scenes[index].chapter;
    const series = chapter?.kind === 'timeline' ? (chapter.visits ?? data.story) : undefined;
    const times =
      series?.dayTimes ??
      rankTimes(theme, chapter?.kind === 'models' ? data.story?.modelRoll.times : undefined);
    const rect = canvas.getBoundingClientRect();
    const point = (p) => ({
      x: ((p.clientX - rect.left) * (portrait ? 400 : 800)) / rect.width,
      y: ((p.clientY - rect.top) * 500) / rect.height - (portrait ? 0 : 38),
    });
    const move = times?.length
      ? startScrub(
          theme,
          series?.timeline,
          times.length,
          portrait ? 400 : 496,
          cursorPosition(times, elapsed - offsets[index]),
          point(e),
          !!chapter.visits,
        )
      : null;
    canvas.setPointerCapture(e.pointerId);
    touch = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      wasPaused: paused,
      at: performance.now(),
      move,
      point,
      times,
      index,
    };
    pause();
  };
  canvas.onpointermove = (e) => {
    const g = touch;
    if (g?.id !== e.pointerId || Math.hypot(g.x - e.clientX, g.y - e.clientY) < 7) return;
    if (g.move) {
      elapsed = offsets[g.index] + g.times[g.move(g.point(e))];
      g.scrubbed = true;
      update();
    }
  };
  canvas.onpointercancel = () => {
    touch = null;
  };
  canvas.onpointerup = (e) => {
    const g = touch;
    if (g?.id !== e.pointerId) return;
    touch = null;
    const dx = e.clientX - g.x,
      dy = e.clientY - g.y;
    if (dy < -42 && Math.abs(dy) > Math.abs(dx)) {
      choose.click();
      return;
    }
    if (g.scrubbed) return;
    if (Math.abs(dx) > 32) {
      paused = g.wasPaused;
      step(dx < 0 ? 1 : -1);
      return;
    }
    if (performance.now() - g.at < 320) {
      paused = g.wasPaused;
      toggle();
    }
  };
  byId('done').onclick = () => {
    sheet.hidden = true;
    choose.focus();
  };
  choose.onclick = async () => {
    pause();
    sheet.hidden = false;
    cards.replaceChildren();
    byId('done').focus();
    for (const name of recapThemes) {
      if ((name === 'story' && !data.story) || broken.has(name)) continue;
      const item = document.createElement('button'),
        thumb = makeCanvas();
      item.setAttribute('aria-pressed', String(name === theme));
      item.append(thumb, document.createTextNode(t[name]));
      item.onclick = () => {
        sheet.hidden = true;
        choose.focus();
        setTheme(name).catch(fail);
      };
      cards.append(item);
    }
    for (const item of [...cards.children]) {
      if (!item.isConnected || sheet.hidden) return;
      const target = item.firstChild;
      const name = recapThemes.find((k) => t[k] === item.textContent);
      let preview;
      try {
        preview = await createRecapMovie(target, data, true, name, true);
        preview.draw({ title: '', value: '', note: '' }, 0, 1950, '');
      } catch {
        broken.add(name);
        item.remove();
      } finally {
        preview?.dispose?.();
      }
      await pauseFrame();
    }
  };
  let resume;
  window.ackRecap = (id) => {
    if (job?.id === id) resume?.();
  };
  window.cancelRecap = () => {
    job?.abort();
    resume?.();
  };
  window.exportRecap = async (kind, id) => {
    const post = (msg) => emit({ ...msg, id });
    if (!movie || job) {
      post({ type: 'error', stage: 'guard', code: 'unknown' });
      return;
    }
    pause();
    job = new AbortController();
    job.id = id;
    const { signal } = job;
    let stage = kind === 'poster' ? 'poster' : 'encode';
    document.body.inert = true;
    try {
      let blob;
      if (kind === 'poster') {
        const temp = makeCanvas(),
          poster = await createRecapMovie(temp, data, portrait, theme);
        try {
          const last = scenes.at(-1);
          poster.draw(last, scenes.length - 1, sceneDuration(last) / 2, title(), scenes.length);
          blob = await new Promise((done) => temp.toBlob(done, 'image/png'));
        } finally {
          poster.dispose?.();
        }
      } else {
        const output = await encodeRecap({
          data,
          scenes,
          source: title(),
          portrait,
          theme,
          music: music.checked,
          signal,
          progress: (value) => post({ type: 'progress', value }),
        });
        blob = output.blob;
      }
      stage = 'empty';
      if (!blob?.size) throw Error('Empty');
      signal.throwIfAborted();
      stage = 'transfer';
      post({ type: 'start', year: data.year, size: blob.size, mime: blob.type });
      for (let at = 0; at < blob.size; at += 192 * 1024) {
        const chunk = await new Promise((ok, no) => {
          const reader = new FileReader();
          reader.onload = () => ok(reader.result.split(',')[1]);
          reader.onerror = no;
          reader.readAsDataURL(blob.slice(at, at + 192 * 1024));
        });
        signal.throwIfAborted();
        await new Promise((ok, no) => {
          const timer = setTimeout(() => no(Error('timeout')), 15000);
          resume = () => {
            clearTimeout(timer);
            ok();
          };
          post({ type: 'chunk', chunk });
        });
      }
      signal.throwIfAborted();
      post({ type: 'end' });
    } catch (error) {
      post(
        signal.aborted
          ? { type: 'cancelled' }
          : { type: 'error', stage, code: classifyExportError(error) },
      );
    } finally {
      job = resume = null;
      document.body.inert = false;
    }
  };
  window.onpagehide = () => {
    cancelAnimationFrame(frame);
    window.cancelRecap();
    movie?.dispose?.();
  };
  await changeYear(year);
  emit({ type: 'ready' });
};
