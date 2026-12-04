import { randomBytes } from 'node:crypto';
import { installForegroundTurnReply } from './foreground-turn-reply.mjs';

// For the centralized Desktop driver. The caller owns one isolated recording and
// one controlled submission, and supplies the engine from its created session.
export async function prepareDesktopReplyAttempt(electronApp, page, { sessionId, engine, attempt }) {
  const marker = randomBytes(16).toString('hex');
  const observationKey = randomBytes(16).toString('hex');
  const native = await electronApp.browserWindow(page);
  async function windowState() {
    return native.evaluate(win => ({ visible: win.isVisible(), focused: win.isFocused(), minimized: win.isMinimized() }));
  }
  try {
    await page.evaluate(installForegroundTurnReply, { sessionId, engine, marker, attempt });
  } catch (error) {
    await native.dispose();
    throw error;
  }
  let before = null;
  return {
    marker, observationKey,
    async start() {
      before = await windowState();
      await page.evaluate(() => window.__foregroundTurnReply.start());
    },
    async finish() {
      try {
        const after = await windowState().catch(() => null);
        const receipt = await page.evaluate(() => window.__foregroundTurnReply.finish());
        const nativeChecks = [before, after].every(s => s?.visible && s.focused && !s.minimized);
        return { ...receipt, observationKey, nativeBefore: before, nativeAfter: after,
          foregroundSampledPresentationMs: nativeChecks && receipt.focusAtDom && receipt.visibleAtDom &&
            receipt.inViewport && receipt.visibilityChanges === 0 ? receipt.submitToMarkerPresentationMs : null };
      } finally { await native.dispose(); }
    },
  };
}
