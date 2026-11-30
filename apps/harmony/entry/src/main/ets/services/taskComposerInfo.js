import { emptyRateHistory, recordRunningTokenRate, receiveTokenSpeedSnapshot, recordTokenSpeed,
  RATE_SAMPLE_FRESH_MS, formatDuration, formatCompactTokens } from './protocol.generated';

export class TaskRunMetrics {
  constructor(startedAt) {
    this.start = startedAt;
    this.history = emptyRateHistory(startedAt);
    this.usage = 0;
  }
  update(data) {
    if (Number.isFinite(data.tokenUsage) && data.tokenUsage > 0) this.usage = data.tokenUsage;
    const speed = receiveTokenSpeedSnapshot(data.tokenSpeed, this.speed);
    if (speed) {
      this.speed = speed;
      this.history = recordTokenSpeed(this.history, { startedAt: this.start, speed });
    } else if (data.generationReliable === false) {
      this.speed = undefined;
      this.history = emptyRateHistory(this.start);
    } else if (Number.isFinite(data.outputTokens) && Number.isFinite(data.generationDurationMs)) {
      this.history = recordRunningTokenRate(this.history, { startedAt: this.start, outputTokens: data.outputTokens,
        generationDurationMs: data.generationDurationMs, generationReliable: true });
    }
  }
  snapshot() {
    const history = this.history, speed = this.speed;
    if (this.sampleSource !== history.samples) {
      this.sampleSource = history.samples;
      this.sampleRates = history.samples.map(sample => sample.rate);
    }
    const samples = this.sampleRates;
    return { samples, latest: speed?.measurement?.latest?.rate ?? history.latestRate, average: speed?.measurement?.average ?? speed?.average,
      peak: history.peak || speed?.peak, output: speed?.totalOutputTokens ?? speed?.tokens ?? history.lastReport?.outputTokens, since: this.start, tokens: this.usage, rate: this.history.latestRate,
      until: (this.history.latestSampleAt ?? 0) + RATE_SAMPLE_FRESH_MS };
  }
}

export function runMetricsText(info, now) {
  if (!info) return '';
  const elapsed = formatDuration(Math.max(0, now - info.since));
  const rate = info.rate > 0 && info.until >= now ? Number(info.rate.toFixed(1)) + ' tok/s' : '';
  const usage = rate || (info.tokens > 0 ? formatCompactTokens(info.tokens) + ' tokens' : '');
  return usage ? elapsed + ' · ' + usage : elapsed;
}

// Only a foreground-observed completion can spend a prediction. Opening history
// or reconnecting to an ambiguous outcome only reads that revision's host cache.
export class TaskPrompt {
  constructor(ws, scope, memory) {
    this.ws = ws;
    this.memory = memory;
    this.scope = scope;
  }
  cancel() {
    clearTimeout(this.timer);
    this.attempt = null;
    this.timer = undefined;
  }
  consume() {
    this.memory.set(this.scope, { ...this.memory.get(this.scope), dismissed: this.revision });
    this.prompt = '';
    this.cancel();
  }
  observe(s) {
    const revision = s.completionRevision;
    if (!s.promptEnabled || !s.linked || !s.task || !s.taskTools || !this.ws.ready || this.ws.botSession || !s.agent || s.taskCompanion || !this.ws.promptVisible) {
      this.cancel();
      this.running = false;
      this.liveStart = undefined;
      return '';
    }
    if (s.running) {
      if (!this.running) {
        this.cancel();
        this.prompt = '';
        this.liveStart = revision || 0;
      }
      this.running = true;
      return '';
    }
    this.running = false;
    if (revision !== this.revision) {
      this.cancel();
      this.revision = revision;
      this.prompt = '';
    }
    if (!revision) return '';
    if (s.terminalError) { this.consume(); this.liveStart = undefined; return ''; }
    const entry = this.memory.get(this.scope) || {};
    if (entry.dismissed === revision) return '';
    const blocked = s.draft?.trim() || s.attachments.length || s.cards.length || s.voice || s.delivery || s.editingMessage ||
      s.pendingUploads?.length || s.transfer || s.queuedInputs || s.paused;
    if (blocked) {
      if (this.attempt && !this.attempt.sent) this.cancel();
      return '';
    }
    if (this.prompt || this.attempt) return this.prompt || '';
    const paid = this.liveStart !== undefined && revision > this.liveStart && entry.paid !== revision;
    const version = this.ws.version;
    const attempt = this.attempt = { sent: false };
    let retry = 0;
    const read = async () => {
      if (this.attempt !== attempt || this.ws.version !== version) return;
      attempt.sent = true;
      if (paid) {
        this.liveStart = undefined;
        this.memory.set(this.scope, { ...this.memory.get(this.scope), paid: revision });
      }
      try {
        const result = await this.ws.invoke('maker:predict-prompt', [{ sessionId: s.task, agentKind: s.agent,
          turnGen: 0, completionRevision: revision, cacheOnly: !paid }], version);
        if (this.attempt !== attempt || this.ws.version !== version) return;
        if (typeof result?.prompt === 'string' && result.prompt.trim()) {
          this.prompt = result.prompt.trim();
          this.ws.show({});
        } else if (!paid && retry < 3) this.timer = setTimeout(read, [1000, 3000, 5000][retry++]);
      } catch { /* Only a later link generation may retry an ambiguous request. */ }
    };
    this.timer = setTimeout(read, 500);
    return '';
  }
}
