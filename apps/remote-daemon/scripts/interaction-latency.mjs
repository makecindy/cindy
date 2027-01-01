import { NativeInputBridge } from '../src/platform/nativeInputBridge.ts';

export function interactionProbe(adapter) {
  const bridge = new NativeInputBridge({
    binaryPath: process.execPath,
    serveArgs: ['-e', `
      const lines = require('node:readline').createInterface({ input: process.stdin });
      lines.on('line', () => setTimeout(() => console.log('ok'), 20));
      console.log('ready');
    `],
    resolveDisplay: async id => ({ id, name: 'Probe', x: 0, y: 0, width: 640, height: 360 }),
  });
  let frames;
  let light = false;
  let timer;
  return {
    adapter: {
      ...adapter,
      async startInput(...args) {
        if (frames) await bridge.start(...args);
      },
      stopInput: (...args) => bridge.stop(...args),
      async injectInput(events, displayId) {
        adapter.injectInput(events, displayId);
        if (!frames) return true;
        const done = await bridge.inject(events, displayId);
        if (done && events.some(e => (e.kind === 'button' && !e.down) || (e.kind === 'scroll' && e.dy < 0))) {
          light = !light;
        }
        return done;
      },
      async resolveVideoSource(...args) {
        return frames ? { kind: 'external' } : adapter.resolveVideoSource(...args);
      },
      startVideoPump({ lease }, sink) {
        clearInterval(timer);
        timer = setInterval(() => sink.pushJpegFrame(lease, frames[Number(light)], 33), 33);
      },
      stopVideoPump() { clearInterval(timer); },
    },
    async prepare(page) {
      frames = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext('2d');
        return ['#222', '#eee'].map(color => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 640, 360);
          return canvas.toDataURL('image/jpeg').split(',')[1];
        });
      });
    },
    async measure(page) {
      return page.evaluate(async () => {
        const video = document.getElementById('video');
        const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const samples = { drag: [], scroll: [], batchedDrag: [], positionedScroll: [] };
        let sequence = 20;
        let bright = false;
        for (let sample = 0; sample < 16; sample++) {
          const drag = sample % 2 === 0;
          const batched = sample >= 12;
          const results = drag
            ? (batched ? samples.batchedDrag : samples.drag)
            : (batched ? samples.positionedScroll : samples.scroll);
          for (let i = 0; i < 32; i++) {
            if (i) await new Promise(resolve => setTimeout(resolve, 16));
            const event = drag
              ? (i === 0 || i === 31
                ? { kind: 'button', down: i === 0, button: 0, x: i / 31, y: 0.5 }
                : { kind: 'move', x: i / 31, y: 0.5 })
              : { kind: 'scroll', dx: 0, dy: i === 31 ? -6 : 12 };
            const events = [event];
            if (batched && (!drag || i === 31)) {
              events.unshift({ kind: 'move', x: drag ? 0.99 : 0.5, y: 0.5 });
            }
            const start = performance.now();
            window.__cindyDc.send(JSON.stringify({ sequence: ++sequence, events }));
            if (i !== 31) continue;
            bright = !bright;
            await new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error('No matching response frame')), 5000);
              function read() {
                ctx.drawImage(video, 0, 0, 1, 1);
                if ((ctx.getImageData(0, 0, 1, 1).data[0] > 128) !== bright) {
                  video.requestVideoFrameCallback(read);
                  return;
                }
                clearTimeout(timeout);
                results.push(Math.round(performance.now() - start));
                resolve();
              }
              video.requestVideoFrameCallback(read);
            });
          }
        }
        return samples;
      });
    },
  };
}
