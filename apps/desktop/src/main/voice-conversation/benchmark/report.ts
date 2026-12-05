import type {
  VoiceConductorBenchmarkReport,
  VoiceConductorModelReport,
} from './types.js';

function fmtMs(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '0ms';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function fmtPct(pct: number | null): string {
  return pct === null ? '-' : `${pct.toFixed(1)}%`;
}

function fmtUsd(usd: number | undefined): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '-';
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

function fmtCny(cny: number | undefined): string {
  if (typeof cny !== 'number' || !Number.isFinite(cny)) return '-';
  return cny < 0.1 ? `¥${cny.toFixed(3)}` : `¥${cny.toFixed(2)}`;
}

function fmtWilson(ci: readonly [number, number] | undefined): string {
  if (!ci) return '-';
  return `${ci[0].toFixed(1)}%–${ci[1].toFixed(1)}%`;
}

function fmtStyle(style: VoiceConductorModelReport['styleSummary']): string {
  if (!style || style.spokenTurns === 0) return '-';
  return `med ${style.medianChars}c / max ${style.maxChars}c (id=${style.idLeakTurns}, path=${style.pathLeakTurns})`;
}

function scoreLabel(model: VoiceConductorModelReport): string {
  if (model.connectError) return `CONNECT_ERR (0/${model.total - model.skipped})`;
  const runnable = model.gradedRunnable ?? (model.total - model.skipped);
  const parts: string[] = [];
  if (model.skipped > 0) parts.push(`${model.skipped} skipped`);
  if (model.infraFailures > 0) parts.push(`${model.infraFailures} infra`);
  const suffix = parts.length ? ` (${parts.join(', ')})` : '';
  return `${model.passed}/${runnable}${suffix}`;
}

function mdCell(raw: string): string {
  return raw.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function modelHeaderLabel(model: VoiceConductorModelReport): string {
  return model.runIndex !== undefined ? `${model.modelId} #${model.runIndex}` : model.modelId;
}

export function formatVoiceConductorMarkdown(report: VoiceConductorBenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# Voice Conductor Benchmark Report');
  lines.push('');
  lines.push(
    `- **Ran at**: ${report.ranAt}`,
    `- **Mode**: \`${report.mode}\` | **Target**: \`${report.targetKind}\` | **Runs**: ${report.runs}`,
  );

  if (report.aggregates?.length) {
    lines.push('');
    lines.push('## Multi-Run Stability Summary');
    lines.push('');
    lines.push(
      '| Model | Runs | Full Pass | Pass Rate (95% CI) | Held-out | Infra | P50 / P95 TTFB | Avg Run Cost | Est. 10m Call | Flaky Scenarios |',
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const agg of report.aggregates) {
      const ttfb =
        typeof agg.p50FirstAudioMs === 'number'
          ? `${fmtMs(agg.p50FirstAudioMs)} / ${fmtMs(agg.p95FirstAudioMs)}`
          : '-';
      const runCost =
        typeof agg.avgRunUsd === 'number'
          ? `${fmtUsd(agg.avgRunUsd)} (${fmtCny(agg.avgRunCny)})`
          : '-';
      const call10m =
        typeof agg.projected10MinUsd === 'number'
          ? `${fmtUsd(agg.projected10MinUsd)} (${fmtCny(agg.projected10MinCny)})`
          : '-';
      const heldOutStr =
        typeof agg.heldOutRunnable === 'number' && agg.heldOutRunnable > 0
          ? `${agg.heldOutPassed ?? 0}/${agg.heldOutRunnable} (${fmtPct(agg.heldOutPassRatePct ?? null)})`
          : '-';
      const flaky = Object.entries(agg.scenarioStability)
        .filter(([, s]) => s.flaky)
        .map(([id, s]) => `${id} (${s.passed}/${s.total})`)
        .join(', ');
      lines.push(
        `| \`${agg.modelId}\` | ${agg.runs} | ${agg.fullPassRuns}/${agg.runs} | **${agg.passRatePct.toFixed(1)}%** (${agg.totalPassed}/${agg.totalRunnable}, ${fmtWilson(agg.wilson95Pct)}) | ${heldOutStr} | ${agg.infraFailures} | ${ttfb} | ${runCost} | ${call10m} | ${flaky || 'none'} |`,
      );
    }
  }

  lines.push('');
  lines.push('## Model Summary');
  lines.push('');
  lines.push(
    '| Model | Protocol | Score (95% CI) | Held-out | Connect | Avg Turn (TTFB P50/P95) | Tools | Reply Style | Final Input / Cache Hit | Est. Cost (Run / 10m) |',
  );
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |');
  for (const m of report.models) {
    const thoughtsSuffix =
      m.tokens.totalThoughtsTokens > 0
        ? `, ${m.tokens.totalThoughtsTokens.toLocaleString()} thoughts`
        : '';
    const cacheStr =
      m.tokens.finalInputTokens > 0
        ? `${m.tokens.finalInputTokens.toLocaleString()} (${fmtPct(m.tokens.finalCacheHitPct)}${thoughtsSuffix})`
        : '-';
    const ttfbStr =
      typeof m.p50FirstAudioMs === 'number'
        ? `${fmtMs(m.avgTurnMs)} (${fmtMs(m.p50FirstAudioMs)}/${fmtMs(m.p95FirstAudioMs)})`
        : typeof m.avgFirstAudioMs === 'number'
          ? `${fmtMs(m.avgTurnMs)} (${fmtMs(m.avgFirstAudioMs)})`
          : fmtMs(m.avgTurnMs);
    const costStr = m.cost
      ? `${fmtUsd(m.cost.runUsd)} / ${fmtUsd(m.cost.projected10MinUsd)} (${fmtCny(m.cost.projected10MinCny)})`
      : '-';
    const heldOutStr =
      typeof m.heldOutRunnable === 'number' && m.heldOutRunnable > 0
        ? `${m.heldOutPassed ?? 0}/${m.heldOutRunnable} (${fmtPct(m.heldOutPassRatePct ?? null)})`
        : '-';
    const ciStr = m.gradedRunnable > 0 ? ` [${fmtWilson(m.wilson95Pct)}]` : '';
    lines.push(
      `| \`${modelHeaderLabel(m)}\` | \`${m.protocol}\` | **${scoreLabel(m)}**${ciStr} | ${heldOutStr} | ${fmtMs(m.connectMs)} | ${ttfbStr} | ${m.totalToolCalls} | ${mdCell(fmtStyle(m.styleSummary))} | ${cacheStr} | ${costStr} |`,
    );
  }

  const probedModels = report.models.filter((m) => m.protocolProbe);
  if (probedModels.length > 0) {
    lines.push('');
    lines.push('## Protocol Compatibility Matrix (S0)');
    lines.push('');
    lines.push('| Model | Default Client Compatible | Checks |');
    lines.push('| --- | --- | --- |');
    for (const m of probedModels) {
      const probe = m.protocolProbe!;
      const summary = probe.checks
        .map((c) => `${c.capability}=${c.supported ? 'OK' : `FAIL(${c.detail ?? 'err'})`}`)
        .join(' · ');
      lines.push(
        `| \`${mdCell(modelHeaderLabel(m))}\` | ${probe.compatibleWithDefaultClient ? '**YES**' : '**NO**'} | ${mdCell(summary)} |`,
      );
    }
  }

  const vadModels = report.models.filter((m) => m.audioVad);
  if (vadModels.length > 0) {
    lines.push('');
    lines.push('## Audio VAD Pause Resilience');
    lines.push('');
    lines.push('| Model | Configured Silence | Score | Cases |');
    lines.push('| --- | ---: | ---: | --- |');
    for (const m of vadModels) {
      const vad = m.audioVad!;
      const detail = vad.cases
        .map((c) => `${c.pauseMs}ms:${c.ok ? 'PASS' : `FAIL(splits=${c.observedSplits})`}`)
        .join(', ');
      lines.push(
        `| \`${modelHeaderLabel(m)}\` | ${vad.configuredSilenceMs}ms | **${vad.passed}/${vad.total}** | ${detail} |`,
      );
    }
  }

  if (report.models.length > 0) {
    lines.push('');
    lines.push('## Scenario Matrix');
    lines.push('');
    const header = ['Scenario', ...report.models.map((m) => `\`${modelHeaderLabel(m)}\``)];
    lines.push(`| ${header.join(' | ')} |`);
    lines.push(`| ${header.map(() => '---').join(' | ')} |`);

    const scenarioIds = report.models[0].turns.map((t) => ({ id: t.id, title: t.title }));
    for (const s of scenarioIds) {
      const cells = [`**${s.id}** ${s.title}`];
      for (const m of report.models) {
        const turn = m.turns.find((t) => t.id === s.id);
        if (!turn) {
          cells.push('-');
        } else if (turn.skipped) {
          cells.push(`SKIP (${turn.skipReason ?? 'n/a'})`);
        } else if (turn.infraFailure) {
          cells.push(mdCell(`INFRA (${turn.infraFailure})`));
        } else {
          const icon = turn.pass ? 'PASS' : 'FAIL';
          const tools = turn.toolCalls.length
            ? turn.toolCalls.map((tc) => tc.name).join('→')
            : '0 tools';
          const failedChecks = turn.checks
            .filter((c) => !c.ok)
            .map((c) => c.label)
            .join('; ');
          const extra = failedChecks ? ` · ${failedChecks}` : '';
          cells.push(mdCell(`${icon} (${fmtMs(turn.durationMs)}, ${tools})${extra}`));
        }
      }
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  for (const m of report.models) {
    lines.push('');
    lines.push(`## Transcript & Tool Trace — \`${modelHeaderLabel(m)}\``);
    if (m.connectError) {
      lines.push('');
      lines.push(`> Connect/Handshake Error: \`${m.connectError}\``);
    }
    if (m.disconnected) {
      lines.push('');
      lines.push(
        `> Disconnected: \`${m.disconnected.reason}\` (recoverable=${m.disconnected.recoverable}, errorType=${m.disconnected.errorType ?? 'none'})`,
      );
    }
    if (m.cost) {
      lines.push('');
      lines.push(
        `- **Estimated Cost** (${m.cost.sourceLabel}): run ${fmtUsd(m.cost.runUsd)} (${fmtCny(m.cost.runCny)}), est. 5m call ${fmtUsd(m.cost.projected5MinUsd)} (${fmtCny(m.cost.projected5MinCny)}), est. 10m call ${fmtUsd(m.cost.projected10MinUsd)} (${fmtCny(m.cost.projected10MinCny)}) @ ${m.cost.assumedCacheHitPct}% cache`,
      );
    }
    for (const t of m.turns) {
      if (t.skipped) continue;
      lines.push('');
      lines.push(
        `### ${t.pass ? '[PASS]' : '[FAIL]'} ${t.id} — ${t.title} (${fmtMs(t.durationMs)})`,
      );
      lines.push(`- **Prompt**: ${t.prompt}`);
      lines.push(
        `- **Tools**: ${
          t.toolCalls.length
            ? t.toolCalls
                .map((tc) => `\`${tc.name}(${JSON.stringify(tc.args)})\``)
                .join(' → ')
            : '(none)'
        }`,
      );
      lines.push(
        `- **Spoken**: ${t.transcripts.length ? t.transcripts.join(' / ') : '(empty)'}`,
      );
      if (t.errors.length) {
        lines.push(`- **Errors**: ${t.errors.join(', ')}`);
      }
      const failedChecks = t.checks.filter((c) => !c.ok);
      if (failedChecks.length) {
        lines.push(
          `- **Failed checks**: ${failedChecks
            .map((c) => (c.detail ? `${c.label} (${c.detail})` : c.label))
            .join(' | ')}`,
        );
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function formatVoiceConductorTerminal(report: VoiceConductorBenchmarkReport): string {
  const lines: string[] = [];
  lines.push(
    `\n=== Voice Conductor Benchmark (${report.mode}, target=${report.targetKind}, runs=${report.runs}) ===`,
  );
  if (report.aggregates?.length) {
    lines.push('\nMulti-Run Stability:');
    for (const agg of report.aggregates) {
      const ttfb =
        typeof agg.p50FirstAudioMs === 'number'
          ? `  TTFB P50/P95: ${fmtMs(agg.p50FirstAudioMs)}/${fmtMs(agg.p95FirstAudioMs)}`
          : '';
      const flaky = Object.entries(agg.scenarioStability)
        .filter(([, s]) => s.flaky)
        .map(([id, s]) => `${id}(${s.passed}/${s.total})`)
        .join(', ');
      const heldOutStr =
        typeof agg.heldOutRunnable === 'number' && agg.heldOutRunnable > 0
          ? `  Held-out: ${agg.heldOutPassed ?? 0}/${agg.heldOutRunnable} (${fmtPct(agg.heldOutPassRatePct ?? null)})`
          : '';
      const infraStr = agg.infraFailures > 0 ? `  Infra: ${agg.infraFailures}` : '';
      lines.push(
        `  ${agg.modelId}: ${agg.passRatePct.toFixed(1)}% [${fmtWilson(agg.wilson95Pct)}] (${agg.totalPassed}/${agg.totalRunnable}, full-pass ${agg.fullPassRuns}/${agg.runs})${heldOutStr}${infraStr}${ttfb}${flaky ? `  Flaky: ${flaky}` : ''}`,
      );
    }
  }
  for (const m of report.models) {
    const thoughtsSuffix =
      m.tokens.totalThoughtsTokens > 0
        ? ` / ${m.tokens.totalThoughtsTokens} thoughts`
        : '';
    const cacheStr =
      m.tokens.finalInputTokens > 0
        ? `${m.tokens.finalInputTokens} in / ${fmtPct(m.tokens.finalCacheHitPct)} cached${thoughtsSuffix}`
        : 'n/a';
    const ttfbStr =
      typeof m.p50FirstAudioMs === 'number'
        ? `, TTFB p50=${fmtMs(m.p50FirstAudioMs)} p95=${fmtMs(m.p95FirstAudioMs)}`
        : typeof m.avgFirstAudioMs === 'number'
          ? `, avg TTFB ${fmtMs(m.avgFirstAudioMs)}`
          : '';
    const costStr = m.cost
      ? `  Cost: ${fmtUsd(m.cost.runUsd)} (est 10m ${fmtUsd(m.cost.projected10MinUsd)}/${fmtCny(m.cost.projected10MinCny)})`
      : '';
    const heldOutStr =
      typeof m.heldOutRunnable === 'number' && m.heldOutRunnable > 0
        ? `  Held-out: ${m.heldOutPassed ?? 0}/${m.heldOutRunnable}`
        : '';
    const ciStr = m.gradedRunnable > 0 ? ` [95% CI ${fmtWilson(m.wilson95Pct)}]` : '';
    const styleStr = m.styleSummary.spokenTurns > 0 ? `  Style: ${fmtStyle(m.styleSummary)}` : '';
    lines.push(
      `\nModel: ${modelHeaderLabel(m)} [${m.protocol}, voice=${m.voice}]  Score: ${scoreLabel(m)}${ciStr}${heldOutStr}  Total: ${fmtMs(m.totalDurationMs)} (connect ${fmtMs(m.connectMs)}, avg turn ${fmtMs(m.avgTurnMs)}${ttfbStr})  Tools: ${m.totalToolCalls}${styleStr}  Tokens: ${cacheStr}${costStr}`,
    );
    if (m.connectError) {
      lines.push(`  [CONNECT_ERROR] ${m.connectError}`);
    }
    if (m.protocolProbe) {
      const p = m.protocolProbe;
      lines.push(
        `  [S0 PROBE] defaultClientCompatible=${p.compatibleWithDefaultClient} :: ${p.checks
          .map((c) => `${c.capability}=${c.supported ? 'OK' : `FAIL(${c.detail ?? 'err'})`}`)
          .join(' | ')}`,
      );
    }
    if (m.audioVad) {
      const v = m.audioVad;
      lines.push(
        `  [AUDIO VAD] ${v.passed}/${v.total} (threshold=${v.configuredSilenceMs}ms) :: ${v.cases
          .map((c) => `${c.pauseMs}ms=${c.ok ? 'PASS' : `FAIL(splits=${c.observedSplits})`}`)
          .join(' | ')}`,
      );
    }
    for (const t of m.turns) {
      if (t.skipped) {
        lines.push(`  [SKIP] ${t.id} ${t.title} (${t.skipReason ?? 'protocol'})`);
        continue;
      }
      const status = t.infraFailure ? 'INFRA' : t.pass ? 'PASS' : 'FAIL';
      const tools = t.toolCalls.length
        ? t.toolCalls.map((tc) => tc.name).join('->')
        : 'none';
      const spoken = t.transcripts.join(' / ').slice(0, 96);
      const turnTtfb =
        typeof t.firstAudioMs === 'number' ? `, ttfb=${fmtMs(t.firstAudioMs)}` : '';
      lines.push(
        `  [${status}] ${t.id} (${fmtMs(t.durationMs)}${turnTtfb}, tools=${tools}) ${t.title}`,
      );
      if (spoken) lines.push(`         Spoken: ${spoken}`);
      for (const c of t.checks) {
        if (!c.ok) {
          lines.push(`         MISS  : ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
        }
      }
      if (t.errors.length) {
        lines.push(`         ERROR : ${t.errors.join(', ')}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}
