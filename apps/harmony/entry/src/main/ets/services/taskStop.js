import { isTransientRemoteError } from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

const STOP_SETTLE_MS = 5_000;
const START_WAIT_MS = 120_000;

function later(action, delay) {
  const timer = setTimeout(action, delay);
  timer?.unref?.();
  return timer;
}

export const stopFailure = error => isTransientRemoteError(error) ? feedbackError('stop_not_delivered') : error;

export function outgoingMessage(id) {
  let settle;
  const delivered = new Promise(resolve => { settle = resolve; });
  return { id, delivered, settle, sent: false };
}

export class StopRequest {
  constructor(send, changed) {
    this.send = send;
    this.changed = changed;
  }
  get visible() { return this.current?.visible === true; }
  async press(messages, now) {
    const request = this.current || { work: 0, messages: new Set() };
    this.current = request;
    request.visible = true;
    const work = messages.filter(message => !request.messages.has(message)).map(message => {
      request.messages.add(message);
      return this.follow(request, async () => {
        if (await message.delivered && this.current === request) await this.send();
      });
    });
    if (now) work.push(this.follow(request, this.send));
    await Promise.all(work);
  }
  async follow(request, action) {
    request.work++;
    this.refresh(request);
    try { await action(); }
    catch (error) {
      if (this.current !== request) return;
      request.visible = false;
      throw error;
    } finally {
      request.work--;
      this.refresh(request);
    }
  }
  refresh(request) {
    if (this.current !== request) return;
    clearTimeout(request.timer);
    if (!request.work) {
      if (request.visible) request.timer = later(() => { if (this.current === request) { this.end(); this.changed(); } }, STOP_SETTLE_MS);
      else this.end();
    }
    this.changed();
  }
  hide() {
    const request = this.current;
    if (!request) return undefined;
    const wasVisible = request.visible;
    request.visible = false;
    this.settle();
    return wasVisible && this.current === request ? request : undefined;
  }
  settle() { if (!this.current?.work) this.end(); }
  end() {
    clearTimeout(this.current?.timer);
    this.current = undefined;
  }
}

export class TaskStop {
  constructor(ws) {
    this.ws = ws;
    this.messages = new Map();
    this.request = new StopRequest(async () => {
      await ws.sendStop();
      this.clearStart();
    }, () => ws.show({}));
  }
  begin() {
    const message = outgoingMessage('');
    this.outgoing = message;
    message.hidden = this.request.hide();
    this.ws.show({});
    return message;
  }
  name(message, id) {
    const previous = this.messages.get(id);
    if (previous && previous !== message) previous.settle(false);
    message.id = id;
    this.messages.set(id, message);
  }
  dispatched(id) {
    const message = this.messages.get(id);
    if (!message) return;
    message.sent = true;
    message.tick = this.ws.runtimeTick;
  }
  arrived(id) {
    const message = this.messages.get(id);
    if (!message) return;
    const { ws } = this;
    this.messages.delete(id);
    if (this.outgoing === message) {
      this.outgoing = undefined;
      if (!ws.state.running && !ws.state.paused && message.tick === ws.runtimeTick) this.start();
    }
    message.settle(!(ws.queuePaused && ws.queuedItems?.some(row => row.clientId === id)));
  }
  uncertain(id, arrived = true) {
    const message = this.messages.get(id);
    if (!message) return;
    this.messages.delete(id);
    if (this.outgoing === message) this.outgoing = undefined;
    message.settle(arrived);
  }
  finish(message) {
    if (!message) return;
    if (!message.sent && message.hidden && this.request.current === message.hidden) {
      message.hidden.visible = true;
      this.ws.show({});
    }
    if (!message.sent) {
      if (this.messages.get(message.id) === message) this.messages.delete(message.id);
      message.settle(false);
    }
    if (this.outgoing !== message) return;
    this.outgoing = undefined;
    this.ws.show({});
  }
  start() {
    this.clearStart();
    const starting = { timer: later(() => {
      if (this.starting !== starting) return;
      this.clearStart();
      this.ws.show({});
    }, START_WAIT_MS) };
    this.starting = starting;
    return starting;
  }
  clearStart() {
    clearTimeout(this.starting?.timer);
    this.starting = undefined;
  }
  press() {
    const { running } = this.ws.state;
    const pending = [this.outgoing, this.resuming].filter(Boolean);
    return this.request.press(pending, running || !!this.starting || !this.outgoing);
  }
  resume() {
    this.request.end();
    this.resuming?.settle(false);
    const starting = this.start();
    starting.message = this.resuming = outgoingMessage('resume');
    return starting;
  }
  resumed(starting, delivered) {
    const message = starting?.message;
    if (!message) return;
    if (this.resuming === message) this.resuming = undefined;
    message.settle(delivered);
    this.ws.show({});
  }
  reset() {
    this.request.end();
    this.clearStart();
    this.outgoing = undefined;
    this.resuming?.settle(false);
    this.resuming = undefined;
    for (const message of this.messages.values()) message.settle(false);
    this.messages.clear();
  }
  observe(patch, previous) {
    const { state } = this.ws;
    if (patch.running !== undefined || patch.paused || patch.linked === false ||
        (patch.taskError && patch.taskError.rawError !== previous?.rawError)) this.clearStart();
    const active = !!state.running || !!this.starting || !!this.outgoing || !!this.resuming;
    if (!active) this.request.settle();
    state.sending = !!this.outgoing;
    state.stopping = !!state.linked && this.request.visible;
    state.stoppable = !!state.linked && !!state.task && active && !state.stopping;
  }
}
