import { WOL_WAKE_CHANNEL, parseWolProbeReply, parseWolWakeReply, parseWolPowerReply, resolveSupportedWolPowerActions,
  REMOTE_DESKTOP_CHANNEL, parseRemoteDesktopSessionsReply, parseRemoteDesktopStandaloneLockReply,
  DL_REMOTE_TERMINAL_CHANNEL, parseRemoteTerminalStatusReply, parseRemoteTerminalOpenReply, parseRemoteTerminalReadReply,
  parseRemoteTerminalPushPayload, AnsiTerminalBuffer } from './protocol.generated';
import { feedbackError } from './interfaceFeedback';

function unavailable() { throw feedbackError('action_unavailable'); }

export class DeviceControls {
  constructor(view, target) {
    this.view = view;
    this.app = view.app;
    this.target = target;
    this.actions = [];
  }
  guard() {
    this.view.guard();
    const row = this.view.rows.get(this.target);
    if (this.closed || this.view.kind !== 'devices' || !row || row.isSelf || row.remoteControlExplicitlyDisabled === true ||
      (row.remoteControlEnabled === false && (row.online === true || this.app.available(this.target))) ||
      !['darwin','win32','linux','macos','windows'].includes(row.platform)) unavailable();
  }
  call(host, channel, command, validate) {
    const check = () => {
      this.guard();
      if (!this.app.available(host)) unavailable();
      validate?.();
    };
    check();
    return this.app.settings.invokePeerWithOptions(host,channel,[command],{noResultCache:true,preSend:check});
  }
  async inspect() {
    this.guard();
    const sequence = this.sequence = (this.sequence || 0) + 1;
    const id = this.target;
    const online = this.app.available(id);
    let actions = [], proxy;
    const probe = host => this.call(host,WOL_WAKE_CHANNEL,{op:'probe'}).then(parseWolProbeReply).catch(() => null);
    if (online) {
      const [power,desktop,terminal] = await Promise.all([
        probe(id),
        this.call(id,REMOTE_DESKTOP_CHANNEL,{op:'sessions'}).then(parseRemoteDesktopSessionsReply).catch(()=>null),
        this.call(id,DL_REMOTE_TERMINAL_CHANNEL,{op:'status'}).then(parseRemoteTerminalStatusReply).catch(()=>null),
      ]);
      if (terminal?.enabled && terminal.version === 1) actions.push('terminal');
      if (desktop) actions.push('lock');
      if (power) actions.push(...resolveSupportedWolPowerActions(power.remotePowerEnabled,power.supportedPowerActions));
    } else if (!this.view.rows.get(id).online) {
      const others = this.app.state.devices.filter(d => d.id !== id && this.app.available(d.id));
      const results = await Promise.all(others.map(async d => {
        const reply = await probe(d.id);
        if (reply?.wakeableTargets.some(t => t.deviceId === id)) return d.id;
      }));
      proxy = results.find(other => other && this.app.available(other));
      if (proxy) actions = ['wake'];
    }
    this.guard();
    if (sequence !== this.sequence || this.app.available(id) !== online) return [];
    this.proxy = proxy;
    this.actions = actions;
    return actions;
  }
  async perform(action) {
    this.guard();
    if (this.pending || !this.actions.includes(action) || action === 'terminal') unavailable();
    const id = this.target, proxy = this.proxy;
    const check = () => {
      if (!this.actions.includes(action) || (action === 'wake' && (this.app.available(id) || this.proxy !== proxy))) unavailable();
    };
    this.pending = true;
    try {
      if (action === 'wake') {
        const reply = parseWolWakeReply(await this.call(proxy,WOL_WAKE_CHANNEL,{op:'wake',targetDeviceId:id},check));
        if (reply?.targetDeviceId !== id || reply.proxyDeviceId !== proxy) unavailable();
      } else if (action === 'lock') {
        if (!parseRemoteDesktopStandaloneLockReply(await this.call(id,REMOTE_DESKTOP_CHANNEL,{op:'lockScreen'},check))) unavailable();
      } else {
        const receipt = parseWolPowerReply(await this.call(id,WOL_WAKE_CHANNEL,{op:'power',action},check));
        if (receipt?.action !== action) unavailable();
      }
      this.guard();
    } finally { this.pending = false; }
  }
  terminal(notify) {
    this.guard();
    if (!this.actions.includes('terminal')) unavailable();
    this.console?.dispose();
    return this.console = new DeviceTerminal(this, notify);
  }
  dispose() { this.closed = true; this.console?.dispose(); }
}

class DeviceTerminal {
  constructor(controls,notify) {
    this.controls = controls;
    this.notify = notify;
    this.buffer = new AnsiTerminalBuffer({cols:64,maxLines:500});
    this.cursor = 0;
    this.phase = 'statusConnecting';
  }
  call(request) {
    if (this.closed) unavailable();
    return this.controls.call(this.controls.target,DL_REMOTE_TERMINAL_CHANNEL,request,() => { if (this.closed) unavailable(); });
  }
  emit(phase) {
    if (this.closed) return;
    this.phase = phase;
    const output = this.buffer.snapshot().lines.map(line => line.spans.map(span => span.text).join('')).join('\n');
    this.notify(phase,output);
  }
  async start() {
    const opened = parseRemoteTerminalOpenReply(await this.call({op:'open',cols:64,rows:24}));
    if (!opened || opened.version !== 1) unavailable();
    if (this.closed) { this.release(opened.sessionId); return; }
    this.controls.guard();
    this.id = opened.sessionId;
    this.generation = opened.generation;
    const app = this.controls.app;
    this.push = (host,raw) => {
      if (this.closed || this.controls.target !== host) return;
      const event = parseRemoteTerminalPushPayload(raw);
      if (event?.sessionId !== this.id || event.generation !== this.generation) return;
      if (event.event.type === 'closed') { this.emit('statusDisconnected'); this.dispose(); }
      else this.read();
    };
    app.terminalPush = this.push;
    this.timer = setInterval(()=>this.read(),10000);
    await this.read();
  }
  async read() {
    if (this.closed) return;
    if (this.reading) { this.again = true; return; }
    this.reading = true;
    try {
      do {
        this.again = false;
        const reply = parseRemoteTerminalReadReply(await this.call({op:'read',sessionId:this.id,generation:this.generation,cursor:this.cursor}));
        if (this.closed) return;
        if (!reply || reply.sessionId !== this.id || reply.generation !== this.generation) unavailable();
        if (reply.resetRequired) { this.buffer.resetAll(); this.cursor = 0; }
        const previous = this.cursor;
        for (const part of reply.chunks) {
          if (part.seq > this.cursor) { this.buffer.append(part.data); this.cursor = part.seq; }
        }
        this.cursor = Math.max(this.cursor,reply.cursor);
        if (reply.hasMore && this.cursor > previous) this.again = true;
        if (reply.exit && !reply.hasMore) { this.emit('statusDisconnected'); this.dispose(); return; }
        this.emit('statusRunning');
      } while (this.again && !this.closed);
    } catch { this.emit('statusDisconnected'); this.dispose(); }
    finally { this.reading = false; }
  }
  async write(data) {
    if (!this.id || this.phase !== 'statusRunning' || !data || data.length > 4096) unavailable();
    await this.call({op:'write',sessionId:this.id,data});
    await this.read();
  }
  release(id) {
    const {view,app,target} = this.controls;
    const check = () => {
      if (!view.owner || app.session?.id !== view.owner || view.epoch !== app.authEpoch || app.client !== view.client ||
        !app.available(target) || !app.client?.isLinkReady?.(target)) unavailable();
    };
    try {
      check();
      app.settings.invokePeerWithOptions(target,DL_REMOTE_TERMINAL_CHANNEL,[{op:'close',sessionId:id}],
        {noResultCache:true,preSend:check}).catch(()=>{});
    } catch {}
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (this.controls.app.terminalPush === this.push) this.controls.app.terminalPush = undefined;
    if (this.id) this.release(this.id);
    this.buffer.resetAll();
  }
}
