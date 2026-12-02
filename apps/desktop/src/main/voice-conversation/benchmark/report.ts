import type {
  VoiceConductorBenchmarkReport,
  VoiceConductorModelReport,
} from './types.js';

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function fmtPct(pct: number | null): string {
  return pct === null ? '-' : `${pct.toFixed(1)}%`;
}

function scoreLabel(model: VoiceConductorModelReport): string {
  const runnable = model.total - model.skipped;
  const suffix = model.skipped > 0 ? ` (${model.skipped} skipped)` : '';
  return `${model.passed}/${runnable}${suffix}`;
}

export function formatVoiceConductorMarkdown(report: VoiceConductorBenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# Voice Conductor Benchmark Report');
  lines.push('');
  lines.push(
    `- **Ran at**: ${report.ranAt}`,
    `- **Mode**: \`${report.mode}\` | **Target**: \`${report.targetKind}\``,
  );
  lines.push('');
  lines.push('## Model Summary');
  lines.push('');
  lines.push(
    '| Model | Protocol | Score | Connect | Total Time | Avg Turn (TTFB) | Tools | Final Input / Cache Hit |',
  );
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const m of report.models) {
    const thoughtsSuffix =
      m.tokens.totalThoughtsTokens > 0
        ? `, ${m.tokens.totalThoughtsTokens.toLocaleString()} thoughts`
        : '';
    const cacheStr =
      m.tokens.finalInputTokens > 0
        ? `${m.tokens.finalInputTokens.toLocaleString()} (${fmtPct(m.tokens.finalCacheHitPct)}${thoughtsSuffix})`
        : '-';
    const turnStr =
      typeof m.avgFirstAudioMs === 'number'
        ? `${fmtMs(m.avgTurnMs)} (${fmtMs(m.avgFirstAudioMs)})`
        : fmtMs(m.avgTurnMs);
    lines.push(
      `| \`${m.modelId}\` | \`${m.protocol}\` | **${scoreLabel(m)}** | ${fmtMs(m.connectMs)} | ${fmtMs(m.totalDurationMs)} | ${turnStr} | ${m.totalToolCalls} | ${cacheStr} |`,
    );
  }

  if (report.models.length > 0) {
    lines.push('');
    lines.push('## Scenario Matrix');
    lines.push('');
    const header = ['Scenario', ...report.models.map((m) => `\`${m.modelId}\``)];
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
          cells.push(`${icon} (${fmtMs(turn.durationMs)}, ${tools})${extra}`);
        }
      }
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  for (const m of report.models) {
    lines.push('');
    lines.push(`## Transcript & Tool Trace — \`${m.modelId}\``);
    if (m.disconnected) {
      lines.push('');
      lines.push(
        `> Disconnected: \`${m.disconnected.reason}\` (recoverable=${m.disconnected.recoverable}, errorType=${m.disconnected.errorType ?? 'none'})`,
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
    `\n=== Voice Conductor Benchmark (${report.mode}, target=${report.targetKind}) ===`,
  );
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
      typeof m.avgFirstAudioMs === 'number' ? `, avg TTFB ${fmtMs(m.avgFirstAudioMs)}` : '';
    lines.push(
      `\nModel: ${m.modelId} [${m.protocol}]  Score: ${scoreLabel(m)}  Total: ${fmtMs(m.totalDurationMs)} (connect ${fmtMs(m.connectMs)}, avg turn ${fmtMs(m.avgTurnMs)}${ttfbStr})  Tools: ${m.totalToolCalls}  Tokens: ${cacheStr}`,
    );
    for (const t of m.turns) {
      if (t.skipped) {
        lines.push(`  [SKIP] ${t.id} ${t.title} (${t.skipReason ?? 'protocol'})`);
        continue;
      }
      const status = t.pass ? 'PASS' : 'FAIL';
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
