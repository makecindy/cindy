/**
 * prPublishFallback.test.ts — Turn-end fallback for missed `cindy-github` `pr_card(published: true)`.
 *
 * 测试价值
 * - 生产入口与可观察结果：调用 isGhPrCreateCommand、TurnPrPublishTracker 与 runPublishedPrCardFallback；
 *   验证正常完成且通过 `gh pr create` 创建了 GitHub PR 却漏调 `pr_card` 的轮次会补调
 *   `cindy-github` `pr_card(published: true)`（附带 session_context 与 cardService 登记/收口），
 *   而普通 PR 链接、已调 `pr_card`、失败/中断轮次、远程会话、插件未就绪或切号后均不误触发。
 * - Bug／规则依据：真实长轮次任务创建 PR #12736 后跳过 `pr_card(published: true)` 导致自动跟进未启动。
 * - 现有覆盖缺口：相邻测试（assistantReplyHook.test.ts、prRefsStore.test.ts）只测回复重写与链接提取，
 *   未覆盖 `gh pr create` 强信号追踪与漏调 `pr_card` 的 turn-end 兜底编排。
 * - 最小失败输入：轮次内 exec 执行 `gh pr create` 输出 PR URL 后直接 `done`，不调 `pr_card`。
 * - tier：unit（纯内存依赖注入，无真实网络/子进程/Electron）。
 */

import { describe, it, expect, vi } from 'vitest';
import {
  isGhPrCreateCommand,
  isPrPublishFallbackTurnOrigin,
  TurnPrPublishTracker,
  runPublishedPrCardFallback,
  type PrPublishFallbackDeps,
  type PrPublishFallbackSessionSnapshot,
  type PrPublishFallbackTarget,
} from '../prPublishFallback.js';
import { isPrPublishFallbackEligibleRow } from '../subscriptionGateway.js';

describe('isGhPrCreateCommand', () => {
  it.each([
    ['gh pr create --base main --head fix/a --title "fix"', true],
    ['git push -u origin fix/a && gh pr create --fill', true],
    ['PR_URL=$(gh pr create --base main --head fix/a)', true],
    ['PR_URL="$(gh pr create --base main --head fix/a)"', true],
    ['$pr = gh pr create --fill', true],
    ["/bin/zsh -lc \"cat > /tmp/pr.md <<'EOF'\nbody\nEOF\ngh pr create --base main --body-file /tmp/pr.md\"", true],
    ['/bin/zsh -lc \'GH_HOST=github.com gh pr create --base main\'', true],
    ['pwsh -Command "gh pr create --fill"', true],
    [
      "bash -euo pipefail <<'BASH'\nPR_URL=\"$(gh pr create --repo octo/app --base main --head fix/a --title \"fix(a): b\" --body \"$(cat <<'EOF'\nTested --dry-run locally\nEOF\n)\")\"\necho \"$PR_URL\"\nBASH",
      true,
    ],
    ["bash -euo pipefail <<-'BASH'\n\tgh pr create --fill\n\tBASH", true],
    ['cd /repo && /opt/homebrew/bin/zsh -e -o pipefail <<EOF\ngh pr create --fill\nEOF', true],
    ["env FOO=1 bash -s -- arg1 <<'BASH'\ngh pr create --fill\nBASH", true],
    ["bash -euo pipefail 0<<'BASH'\ngh pr create --fill\nBASH", true],
    ['bash <<BASH\nPR_URL="\\$(gh pr create --fill)"\nBASH', true],
    ['bash <<\'BASH\'\nPR_URL="\\$(gh pr create --fill)"\nBASH', false],
    ["bash </dev/null <<'BASH' 3</dev/null\ngh pr create --fill\nBASH", true],
    ["bash <<'BASH' </dev/null\ngh pr create --fill\nBASH\ngh pr view 42 --json url", false],
    ["bash <<'BASH' 0<&-\ngh pr create --fill\nBASH", false],
    ["bash <<'BASH' <<<':'\ngh pr create --fill\nBASH", false],
    ["bash <<BASH\ncat <<'DATA'\n# continued \\\nBASH\ngh pr create --fill\nDATA\nBASH", false],
    ["/bin/zsh -lc \"bash -euo pipefail <<'BASH'\ngh pr create --fill\nBASH\"", true],
    ["cd /repo && bash -lc 'gh pr create --fill'", true],
    ['(cd /repo && gh pr create --repo octo/app --fill)', true],
    ['gh pr create --title "fix --dry-run handling" --body "supports -h and --help"', true],
    ['GH_TOKEN="my token" gh pr create --fill', true],
    ['FOO="a b" bash -e <<\'BASH\'\ngh pr create --fill\nBASH', true],
    ['C:\\Tools\\gh.exe pr create --fill', true],
    ['gh pr view https://github.com/makecindy/cindy/pull/12736', false],
    ['gh pr checks https://github.com/makecindy/cindy/pull/12736', false],
    ['gh pr create --help', false],
    ['gh pr create --dry-run --title "test"', false],
    ['echo "gh pr create --base main"', false],
    ['echo "line1\ngh pr create --fill"', false],
    ["echo '$(gh pr create --fill)'", false],
    ['echo "\\$(gh pr create --fill)"', false],
    ['arr=(gh pr create --fill)', false],
    ['echo "$(gh pr create --fill"', false],
    ["cat <<'EOF'\nExample:\ngh pr create --fill\nhttps://github.com/makecindy/cindy/pull/12736\nEOF", false],
    ['cat <<-EOF\n\tgh pr create --fill\n\tEOF', false],
    ["bash -n <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash -o noexec <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash --noexec <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash --help <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash -c 'echo ok' <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash script.sh <<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash -euo pipefail 3<<'BASH'\ngh pr create --fill\nBASH", false],
    ["bash -euo pipefail <<'BASH'\ncat <<'EOF'\ngh pr create --fill\nEOF\nBASH", false],
    ["bash -euo pipefail <<'BASH'\n# gh pr create --fill\necho \"gh pr create --fill\"\nBASH", false],
    ["bash -euo pipefail <<'BASH'\ngh pr create --dry-run --fill\nBASH", false],
    ["python3 <<'EOF'\n# gh pr create --fill\nEOF", false],
    ["tee script.sh <<'EOF'\ngh pr create --fill\nEOF", false],
    ['# gh pr create --fill', false],
    ['git grep "gh pr create"', false],
  ])('command %j -> %s', (command, expected) => {
    expect(isGhPrCreateCommand(command)).toBe(expected);
  });
});

describe('TurnPrPublishTracker', () => {
  it('returns newly created GitHub PR when turn completes without pr_card', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'codex',
      data: {
        toolUseId: 'exec-1',
        toolName: 'exec',
        input: { command: "/bin/zsh -lc 'gh pr create --base main --head fix/relink --title fix'" },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'codex',
      data: {
        toolUseId: 'exec-1',
        fullText: 'https://github.com/makecindy/cindy/pull/12736\n',
        isError: false,
      },
    });

    const unhandled = tracker.finishTurn(true);
    expect(unhandled).toEqual([
      {
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 12736,
        url: 'https://github.com/makecindy/cindy/pull/12736',
      },
    ]);
    // Subsequent turn starts clean.
    expect(tracker.finishTurn(true)).toEqual([]);
  });

  it('suppresses fallback when cindy-github pr_card succeeded after gh pr create', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'bash-1', toolName: 'Bash', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['bash-1'], summary: 'https://github.com/makecindy/cindy/pull/12736' },
    });
    tracker.handleEvent({
      type: 'tool_use',
      data: {
        toolUseId: 'ghost-1',
        toolName: 'mcp__cindy__ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'pr_card',
          args: { repo: 'makecindy/cindy', pr: '12736', published: true },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['ghost-1'], summary: '{"ok":true,"result":{"card_id":"c1","follow_state":"active"}}' },
    });

    expect(tracker.finishTurn(true)).toEqual([]);
  });

  it('does not suppress fallback when only a pre-publish ask pr_card ran before gh pr create', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      data: {
        toolUseId: 'ask-card',
        toolName: 'mcp__cindy__ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'pr_card',
          args: { repo: 'makecindy/cindy', head: 'fix/a', base: 'main' },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['ask-card'], summary: '{"ok":true,"result":{"card_id":"c1","stage":"ask"}}' },
    });
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'create-1', toolName: 'Bash', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['create-1'], summary: 'https://github.com/makecindy/cindy/pull/42' },
    });

    expect(tracker.finishTurn(true).map((r) => r.prNumber)).toEqual([42]);
  });

  it('ignores non-create commands, failed creates, failed pr_card, and interrupted turns', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    // Ordinary gh pr view is not creation
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'v1', toolName: 'Bash', input: { command: 'gh pr view 12736' } },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['v1'], summary: 'https://github.com/makecindy/cindy/pull/12736' },
    });
    // Failed gh pr create
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'c-err', toolName: 'Bash', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      data: {
        toolUseId: 'c-err',
        fullText: '<tool_use_error>pull request already exists: https://github.com/makecindy/cindy/pull/99</tool_use_error>',
        isError: true,
      },
    });
    expect(tracker.finishTurn(true)).toEqual([]);

    // Interrupted turn discards created PR
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'c-ok', toolName: 'Bash', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['c-ok'], summary: 'https://github.com/makecindy/cindy/pull/100' },
    });
    expect(tracker.finishTurn(false)).toEqual([]);

    // Failed pr_card after create does NOT mask fallback
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'c-ok2', toolName: 'Bash', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['c-ok2'], summary: 'https://github.com/makecindy/cindy/pull/101' },
    });
    tracker.handleEvent({
      type: 'tool_use',
      data: {
        toolUseId: 'g-err',
        toolName: 'mcp:cindy:ghost_call',
        input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '101', published: true } },
      },
    });
    tracker.handleEvent({
      type: 'tool_result',
      data: { toolUseIds: ['g-err'], summary: '{"ok":false,"errorCode":"INTERNAL"}' },
    });
    expect(tracker.finishTurn(true).map((r) => r.prNumber)).toEqual([101]);
  });

  it('tracks PowerShell tool creations and preserves tool_result_full failure over follow-up summary', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    // Claude Code on Windows emits toolName: "PowerShell" with input.command
    tracker.handleEvent({
      type: 'tool_use',
      source: 'claude-code',
      data: {
        toolUseId: 'ps-1',
        toolName: 'PowerShell',
        input: { command: 'gh pr create --fill' },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'claude-code',
      data: {
        toolUseId: 'ps-1',
        fullText: 'https://github.com/makecindy/cindy/pull/202\n',
        isError: false,
      },
    });
    // Codex emits tool_result_full(isError: true) followed by a plain summary tool_result("failed"/"completed")
    tracker.handleEvent({
      type: 'tool_use',
      source: 'codex',
      data: {
        toolUseId: 'ghost-fail',
        toolName: 'mcp:cindy:ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'pr_card',
          args: { repo: 'makecindy/cindy', pr: '202', published: true },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'codex',
      data: {
        toolUseId: 'ghost-fail',
        fullText: '{"ok":false,"errorCode":"INTERNAL"}',
        isError: true,
      },
    });
    tracker.handleEvent({
      type: 'tool_result',
      source: 'codex',
      data: {
        toolUseIds: ['ghost-fail'],
        summary: 'completed',
      },
    });
    // Failed gh pr create followed by a summary with a PR URL must also stay failed
    tracker.handleEvent({
      type: 'tool_use',
      source: 'codex',
      data: { toolUseId: 'ps-fail', toolName: 'PowerShell', input: { command: 'gh pr create --fill' } },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'codex',
      data: { toolUseId: 'ps-fail', fullText: 'already exists', isError: true },
    });
    tracker.handleEvent({
      type: 'tool_result',
      source: 'codex',
      data: { toolUseIds: ['ps-fail'], summary: 'https://github.com/makecindy/cindy/pull/203' },
    });

    expect(tracker.finishTurn(true).map((r) => r.prNumber)).toEqual([202]);
  });

  // 回归依据：PR #14054 / #14011 轮次内执行 gh pr create 后误传 pr_card(published: false) 且未交接，
  // 回执 auto_follow=true 却无 follow_state/follow_handoff/existing_task/todo，旧追踪器直接静默抑制兜底。
  // 最小失败输入：gh pr create 成功 + pr_card(published: false) 返回 auto_follow:true 无跟进态且无交接 → finishTurn 应返回该 PR。
  it('triggers fallback when post-create pr_card omitted published=true and left auto_follow unhandled without handoff', () => {
    const unhandledReceipt = JSON.stringify({
      ok: true,
      result: {
        card_id: '0f260910-b025-46cf-ae6b-3f676f2e431c',
        stage: 'open',
        settings: { auto_rename: true, auto_follow: true },
        pr: {
          number: 14054,
          title: 'fix(settings)',
          url: 'https://github.com/makecindy/cindy/pull/14054',
          state: 'open',
          draft: false,
        },
        next: '卡片已更新。',
      },
    });

    for (const prCardArgs of [
      { repo: 'makecindy/cindy', pr: '14054', published: false },
      { repo: 'makecindy/cindy', pr: '14054' },
    ]) {
      const tracker = new TurnPrPublishTracker();
      tracker.beginTurn();
      tracker.handleEvent({
        type: 'tool_use',
        source: 'codex',
        data: { toolUseId: 'create-1', toolName: 'exec', input: { command: 'gh pr create --fill' } },
      });
      tracker.handleEvent({
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'create-1', fullText: 'https://github.com/makecindy/cindy/pull/14054\n', isError: false },
      });
      tracker.handleEvent({
        type: 'tool_use',
        source: 'codex',
        data: {
          toolUseId: 'card-1',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'cindy-github', namespace: null, tool: 'pr_card', args: prCardArgs },
        },
      });
      tracker.handleEvent({
        type: 'tool_result_full',
        source: 'codex',
        data: { toolUseId: 'card-1', fullText: unhandledReceipt, isError: false },
      });
      expect(tracker.finishTurn(true).map((r) => r.prNumber)).toEqual([14054]);
    }
  });

  it('suppresses fallback for published: false when a real handoff/schedule ran or card reported handled/opt-out state', () => {
    const baseUnhandledReceipt = JSON.stringify({
      ok: true,
      result: {
        card_id: 'c1',
        stage: 'open',
        settings: { auto_follow: true },
        pr: { number: 14054, url: 'https://github.com/makecindy/cindy/pull/14054', state: 'open', draft: false },
      },
    });

    // 1. Handed off via cindy_helper send_to_session or scheduled via cindy_scheduler schedule_create for the same PR
    for (const handoffEvent of [
      {
        toolName: 'mcp:cindy_helper:call_tool',
        input: { name: 'send_to_session', args: { message: 'Follow https://github.com/makecindy/cindy/pull/14054' } },
      },
      {
        toolName: 'mcp:cindy_scheduler:call_tool',
        input: { name: 'schedule_create', args: { name: 'PR #14054', prompt: 'Follow makecindy/cindy#14054' } },
      },
    ]) {
      const tracker = new TurnPrPublishTracker();
      tracker.beginTurn();
      tracker.handleEvent({ type: 'tool_use', data: { toolUseId: 'c1', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
      tracker.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c1'], summary: 'https://github.com/makecindy/cindy/pull/14054' } });
      tracker.handleEvent({
        type: 'tool_use',
        data: { toolUseId: 'g1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14054', published: false } } },
      });
      tracker.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'g1', fullText: baseUnhandledReceipt, isError: false } });
      tracker.handleEvent({ type: 'tool_use', data: { toolUseId: 'h1', ...handoffEvent } });
      tracker.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'h1', fullText: '{"ok":true}', isError: false } });
      expect(tracker.finishTurn(true)).toEqual([]);
    }

    // 2. Card already reports auto_follow off, draft, existing_task, follow_state, or follow_handoff
    for (const resultOverrides of [
      { settings: { auto_follow: false } },
      { stage: 'draft', pr: { number: 14054, draft: true, state: 'open' } },
      { disposition: 'existing_task' },
      { follow_state: 'active' },
      { follow_handoff: { recommended: true, reason: 'setting' } },
    ]) {
      const tracker = new TurnPrPublishTracker();
      tracker.beginTurn();
      tracker.handleEvent({ type: 'tool_use', data: { toolUseId: 'c1', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
      tracker.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c1'], summary: 'https://github.com/makecindy/cindy/pull/14054' } });
      tracker.handleEvent({
        type: 'tool_use',
        data: { toolUseId: 'g1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14054', published: false } } },
      });
      tracker.handleEvent({
        type: 'tool_result_full',
        data: {
          toolUseId: 'g1',
          fullText: JSON.stringify({
            ok: true,
            result: {
              card_id: 'c1',
              stage: 'open',
              settings: { auto_follow: true },
              pr: { number: 14054, state: 'open', draft: false },
              ...resultOverrides,
            },
          }),
          isError: false,
        },
      });
      expect(tracker.finishTurn(true)).toEqual([]);
    }
  });

  // 回归依据：同一轮内无关的 send_to_session / schedule_create、指向其他 PR 或失败的交接调用，
  // 不能抑制当前新创建 PR 的自动跟进兜底；多 PR 同轮创建时也必须按 PR 粒度判定。
  // 最小失败输入：gh pr create #14054 + unhandled pr_card(published: false) + 无关 send_to_session/schedule_create → finishTurn 仍应返回 #14054。
  it('does not let unrelated, other-PR, or failed handoffs suppress fallback and scopes multi-PR handling per PR', () => {
    const unhandledReceipt = (num: number) =>
      JSON.stringify({
        ok: true,
        result: {
          card_id: `card-${num}`,
          stage: 'open',
          settings: { auto_follow: true },
          pr: {
            number: num,
            url: `https://github.com/makecindy/cindy/pull/${num}`,
            state: 'open',
            draft: false,
          },
        },
      });

    for (const nonMatchingHandoff of [
      {
        toolName: 'mcp:cindy_helper:call_tool',
        input: { name: 'send_to_session', args: { message: 'Summarize today standup notes' } },
        result: '{"ok":true}',
        isError: false,
      },
      {
        toolName: 'mcp:cindy_helper:call_tool',
        input: { name: 'send_to_session', args: { message: 'Follow https://github.com/makecindy/cindy/pull/99999' } },
        result: '{"ok":true}',
        isError: false,
      },
      {
        toolName: 'mcp:cindy_scheduler:call_tool',
        input: { name: 'schedule_create', args: { name: 'Daily digest', prompt: 'Check inbox' } },
        result: '{"ok":true}',
        isError: false,
      },
      {
        toolName: 'mcp:cindy_helper:call_tool',
        input: { name: 'send_to_session', args: { message: 'Follow https://github.com/makecindy/cindy/pull/14054' } },
        result: '{"ok":false,"error":"session not found"}',
        isError: false,
      },
    ]) {
      const tracker = new TurnPrPublishTracker();
      tracker.beginTurn();
      tracker.handleEvent({ type: 'tool_use', data: { toolUseId: 'c1', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
      tracker.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c1'], summary: 'https://github.com/makecindy/cindy/pull/14054' } });
      tracker.handleEvent({
        type: 'tool_use',
        data: { toolUseId: 'g1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14054', published: false } } },
      });
      tracker.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'g1', fullText: unhandledReceipt(14054), isError: false } });
      tracker.handleEvent({ type: 'tool_use', data: { toolUseId: 'h1', toolName: nonMatchingHandoff.toolName, input: nonMatchingHandoff.input } });
      tracker.handleEvent({
        type: 'tool_result_full',
        data: { toolUseId: 'h1', fullText: nonMatchingHandoff.result, isError: nonMatchingHandoff.isError },
      });
      expect(tracker.finishTurn(true).map((r) => r.prNumber)).toEqual([14054]);
    }

    // Two PRs created in one turn: handing off #14054 leaves #14055 eligible for fallback.
    const multiHandoff = new TurnPrPublishTracker();
    multiHandoff.beginTurn();
    multiHandoff.handleEvent({ type: 'tool_use', data: { toolUseId: 'c1', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
    multiHandoff.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c1'], summary: 'https://github.com/makecindy/cindy/pull/14054' } });
    multiHandoff.handleEvent({ type: 'tool_use', data: { toolUseId: 'c2', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
    multiHandoff.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c2'], summary: 'https://github.com/makecindy/cindy/pull/14055' } });
    multiHandoff.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'g1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14054', published: false } } },
    });
    multiHandoff.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'g1', fullText: unhandledReceipt(14054), isError: false } });
    multiHandoff.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'g2', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14055', published: false } } },
    });
    multiHandoff.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'g2', fullText: unhandledReceipt(14055), isError: false } });
    multiHandoff.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'h1', toolName: 'mcp:cindy_helper:call_tool', input: { name: 'send_to_session', args: { message: 'Follow https://github.com/makecindy/cindy/pull/14054' } } },
    });
    multiHandoff.handleEvent({ type: 'tool_result_full', data: { toolUseId: 'h1', fullText: '{"ok":true}', isError: false } });
    expect(multiHandoff.finishTurn(true).map((r) => r.prNumber)).toEqual([14055]);

    // Two PRs created in one turn: calling pr_card(published: true) for #14054 must not hide missed #14055.
    const multiCard = new TurnPrPublishTracker();
    multiCard.beginTurn();
    multiCard.handleEvent({ type: 'tool_use', data: { toolUseId: 'c1', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
    multiCard.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c1'], summary: 'https://github.com/makecindy/cindy/pull/14054' } });
    multiCard.handleEvent({ type: 'tool_use', data: { toolUseId: 'c2', toolName: 'Bash', input: { command: 'gh pr create --fill' } } });
    multiCard.handleEvent({ type: 'tool_result', data: { toolUseIds: ['c2'], summary: 'https://github.com/makecindy/cindy/pull/14055' } });
    multiCard.handleEvent({
      type: 'tool_use',
      data: { toolUseId: 'g1', toolName: 'mcp:cindy:ghost_call', input: { ghost_id: 'cindy-github', tool: 'pr_card', args: { repo: 'makecindy/cindy', pr: '14054', published: true } } },
    });
    multiCard.handleEvent({
      type: 'tool_result_full',
      data: { toolUseId: 'g1', fullText: JSON.stringify({ ok: true, result: { card_id: 'card-14054', follow_state: 'active' } }), isError: false },
    });
    expect(multiCard.finishTurn(true).map((r) => r.prNumber)).toEqual([14055]);
  });
  // 回归（makecindy/cindy#13988）：Antigravity ACP 把命令串当作 toolName、acpKind='execute'、入参键为 CommandLine，
  // 且 git push + gh pr create 输出超长被截断到文件（tool_result 不含 PR URL），PR 链接只在后续助手回复中出现。
  it('detects ACP execute tool with CommandLine input and resolves truncated PR URL from post-create reply', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    // Unrelated earlier PR lookup must not be mistaken for a newly created PR.
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'view-1',
        toolName: 'gh pr view 13922',
        acpKind: 'execute',
        input: { CommandLine: 'gh pr view 13922 -R makecindy/cindy' },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'view-1',
        fullText: 'url: https://github.com/makecindy/cindy/pull/13922\n',
        isError: false,
      },
    });
    // ACP emits command title as toolName + acpKind='execute' + PascalCase CommandLine
    const createCmd =
      'cd /repo && git push -u origin feat/realtime-voice-harness && gh pr create -R makecindy/cindy --base main --head feat/realtime-voice-harness --title "feat"';
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'call_7533359278294970946',
        toolName: createCmd,
        acpKind: 'execute',
        input: { CommandLine: createCmd, WaitMsBeforeAsync: 10000 },
      },
    });
    // Truncated git push output without the trailing PR URL
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'call_7533359278294970946',
        fullText: 'The tool\'s output was truncated due to being too long.\nEnumerating objects: 365, done.\nResolving deltas: 69% (99/143)',
        isError: false,
      },
    });
    tracker.handleEvent({
      type: 'text',
      source: 'acp',
      data: {
        text: 'PR 已提交：[makecindy/cindy#13988](https://github.com/makecindy/cindy/pull/13988)，已合入 https://github.com/makecindy/cindy/pull/13922 的修复。',
        isFinal: true,
        isFullText: true,
      },
    });

    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 13988,
        url: 'https://github.com/makecindy/cindy/pull/13988',
      },
    ]);
  });

  it('does not classify a PR verified after truncated create as pre-existing', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({ type: 'tool_use', source: 'acp', data: {
      toolUseId: 'create', toolName: 'gh pr create -R makecindy/cindy', acpKind: 'execute',
      input: { CommandLine: 'gh pr create -R makecindy/cindy' },
    } });
    tracker.handleEvent({ type: 'tool_result_full', source: 'acp', data: {
      toolUseId: 'create', fullText: 'truncated output', isError: false,
    } });
    tracker.handleEvent({ type: 'tool_use', source: 'acp', data: {
      toolUseId: 'view', toolName: 'gh pr view --json url', acpKind: 'execute',
      input: { CommandLine: 'gh pr view --json url -R makecindy/cindy' },
    } });
    tracker.handleEvent({ type: 'tool_result_full', source: 'acp', data: {
      toolUseId: 'view', fullText: '{"url":"https://github.com/makecindy/cindy/pull/14122"}', isError: false,
    } });
    tracker.handleEvent({ type: 'text', source: 'acp', data: {
      text: 'Published https://github.com/makecindy/cindy/pull/14122', isFinal: true,
    } });
    expect(tracker.finishTurn(true).map(ref => ref.prNumber)).toEqual([14122]);
  });

  it('recognizes ACP mcpToolName for pr_card suppression and falls back to toolName when execute input is empty', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    // Initial ACP tool_use may carry command only in toolName (or arrive via acpInputPatch)
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'acp-create-1',
        toolName: 'gh pr create -R makecindy/cindy --fill',
        acpKind: 'execute',
        input: {},
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'acp-create-1',
        fullText: 'https://github.com/makecindy/cindy/pull/14001\n',
        isError: false,
      },
    });
    // ACP pr_card may show a display title as toolName while placing canonical name in mcpToolName
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'acp-card-1',
        toolName: 'Render PR Card',
        mcpToolName: 'mcp:cindy:ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'pr_card',
          args: { repo: 'makecindy/cindy', pr: '14001', published: true },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'acp-card-1',
        fullText: '{"ok":true,"result":{"card_id":"c-acp","follow_state":"active"}}',
        isError: false,
      },
    });

    expect(tracker.finishTurn(true)).toEqual([]);
  });

  it('stays conservative when truncated create has ambiguous reply URLs or failed create', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'ambig-1',
        toolName: 'gh pr create -R makecindy/cindy --fill',
        acpKind: 'execute',
        input: { CommandLine: 'gh pr create -R makecindy/cindy --fill' },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: { toolUseId: 'ambig-1', fullText: 'truncated output...', isError: false },
    });
    // Two brand-new PR URLs in the same repo -> ambiguous, must not guess
    tracker.handleEvent({
      type: 'done',
      source: 'acp',
      data: {
        result: 'See https://github.com/makecindy/cindy/pull/501 and https://github.com/makecindy/cindy/pull/502',
      },
    });
    expect(tracker.finishTurn(true)).toEqual([]);

    // Failed create with reply mentioning a PR URL must not trigger
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'fail-acp',
        toolName: 'gh pr create --fill',
        acpKind: 'execute',
        input: { CommandLine: 'gh pr create --fill' },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: { toolUseId: 'fail-acp', fullText: 'HTTP 422', isError: true },
    });
    tracker.handleEvent({
      type: 'text',
      source: 'acp',
      data: { text: 'Existing PR: https://github.com/makecindy/cindy/pull/503', isFinal: true },
    });
    expect(tracker.finishTurn(true)).toEqual([]);
  });

  // 回归依据：PR #14180 在 ACP 会话中经 cindy-github call_tool(create_pull_request) 建 PR 且漏调 pr_card，
  // 原 TurnPrPublishTracker 只识别 shell `gh pr create`，导致漏卡兜底不触发。
  // 覆盖缺口：缺少插件 create_pull_request 完整 JSON、PR 正文含其他 PR 链接、ACP 截断回退、错误返回与非 /bin shell 路径测试。
  // 最小失败输入：cindy-github call_tool(name: 'create_pull_request') 返回新 PR 后直接 done，不调 pr_card（tier: unit）。
  it('tracks cindy-github call_tool(create_pull_request), including PR body links, ACP truncation, and error payloads', () => {
    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-1',
        toolName: 'mcp__cindy__ghost_call',
        mcpToolName: 'mcp:cindy:ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'call_tool',
          args: {
            name: 'create_pull_request',
            args: { owner: 'makecindy', repo: 'cindy', title: 'fix', head: 'feat/a', base: 'main' },
          },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-1',
        fullText: JSON.stringify({
          ok: true,
          result: {
            data: {
              number: 14180,
              html_url: 'https://github.com/makecindy/cindy/pull/14180',
              body: 'Supersedes https://github.com/makecindy/cindy/pull/14000',
            },
          },
        }),
        isError: false,
      },
    });
    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 14180,
        url: 'https://github.com/makecindy/cindy/pull/14180',
      },
    ]);

    // Truncated ACP tool_result falls back cleanly to assistant final reply scoped by targetRepo
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-trunc',
        toolName: 'mcp__cindy__ghost_call',
        mcpToolName: 'mcp:cindy:ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'call_tool',
          args: {
            name: 'create_pull_request',
            args: { owner: 'makecindy', repo: 'cindy', title: 'fix', head: 'feat/b', base: 'main' },
          },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-trunc',
        summary: 'The tool output was truncated before html_url...',
        isError: false,
      },
    });
    tracker.handleEvent({
      type: 'text',
      source: 'acp',
      data: { text: '已发 PR：https://github.com/makecindy/cindy/pull/14181', isFinal: true },
    });
    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 14181,
        url: 'https://github.com/makecindy/cindy/pull/14181',
      },
    ]);

    // Plugin error payload (`ok: false`) must NOT trigger fallback even if reply mentions a PR URL
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-err',
        toolName: 'mcp__cindy__ghost_call',
        input: {
          ghost_id: 'cindy-github',
          tool: 'call_tool',
          args: {
            name: 'create_pull_request',
            args: { owner: 'makecindy', repo: 'cindy', title: 'fix', head: 'feat/c', base: 'main' },
          },
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'gh-create-err',
        fullText: '{"ok":false,"errorCode":"INTERNAL","message":"Validation Failed"}',
        isError: false,
      },
    });
    tracker.handleEvent({
      type: 'text',
      source: 'acp',
      data: { text: 'Related PR: https://github.com/makecindy/cindy/pull/14182', isFinal: true },
    });
    expect(tracker.finishTurn(true)).toEqual([]);
  });

  it('unwraps non-/bin shell wrapper paths and Codex commandActions for gh pr create', () => {
    expect(isGhPrCreateCommand("/opt/homebrew/bin/zsh -lc 'gh pr create --fill'")).toBe(true);
    expect(isGhPrCreateCommand('"/Users/dev/Application Support/runtime/zsh" -lc \'gh pr create --fill\'')).toBe(true);
    expect(isGhPrCreateCommand("/bin/echo /bin/zsh -c 'gh pr create --fill'")).toBe(false);

    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'codex',
      data: {
        toolUseId: 'codex-exec-1',
        toolName: 'exec',
        input: {
          command: "/Users/dev/Application Support/runtime/zsh -lc 'gh pr create --repo makecindy/cindy --fill'",
          commandActions: [{ type: 'unknown', command: 'gh pr create --repo makecindy/cindy --fill' }],
        },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'codex',
      data: {
        toolUseId: 'codex-exec-1',
        fullText: 'https://github.com/makecindy/cindy/pull/14192\n',
        isError: false,
      },
    });
    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 14192,
        url: 'https://github.com/makecindy/cindy/pull/14192',
      },
    ]);
  });

  // 回归依据：ACP 会话中以 `bash -euo pipefail <<'BASH'` 包裹 `PR_URL="$(gh pr create --repo ... --body "$(cat <<'EOF'...)")"`
  // 建 PR 后未调 `pr_card`，旧解析器把 shell stdin heredoc 整段跳过且未剥离双引号赋值 `VAR="$(`，导致漏卡兜底静默失效。
  // 最小失败输入：execute 工具运行 `bash -euo pipefail <<'BASH'` 内嵌 `PR_URL="$(gh pr create ...)"` 并直接结束轮次（tier: unit）。
  it('tracks gh pr create inside executable shell heredocs and double-quoted command substitutions with targetRepo', () => {
    const cmd = [
      "bash -euo pipefail <<'BASH'",
      'WT="/repo/worktree"',
      'cd "$WT"',
      'PR_URL="$(gh pr create \\',
      '  --repo octo/app \\',
      '  --base release/demo \\',
      '  --head fix/bundle-id \\',
      '  --title "fix(demo): set standalone bundle id" \\',
      '  --body "$(cat <<\'EOF\'',
      '- Verified --dry-run and -h flags locally',
      'EOF',
      ')")"',
      'echo "PR_URL=$PR_URL"',
      'gh pr view "$PR_URL" --repo octo/app --json number,url',
      'BASH',
    ].join('\n');

    const tracker = new TurnPrPublishTracker();
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'heredoc-create-1',
        toolName: cmd,
        acpKind: 'execute',
        input: { CommandLine: cmd },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'heredoc-create-1',
        fullText: 'PR_URL=https://github.com/octo/app/pull/605\n{"number":605,"url":"https://github.com/octo/app/pull/605"}\n',
        isError: false,
      },
    });
    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'octo',
        repo: 'app',
        prNumber: 605,
        url: 'https://github.com/octo/app/pull/605',
      },
    ]);

    // Truncated stdout falls back cleanly using targetRepo extracted from inside heredoc + "$(...)"
    tracker.beginTurn();
    tracker.handleEvent({
      type: 'tool_use',
      source: 'acp',
      data: {
        toolUseId: 'heredoc-create-trunc',
        toolName: cmd,
        acpKind: 'execute',
        input: { CommandLine: cmd },
      },
    });
    tracker.handleEvent({
      type: 'tool_result_full',
      source: 'acp',
      data: {
        toolUseId: 'heredoc-create-trunc',
        fullText: 'The tool output was truncated...',
        isError: false,
      },
    });
    tracker.handleEvent({
      type: 'text',
      source: 'acp',
      data: {
        text: 'Published https://github.com/octo/app/pull/605 (related: https://github.com/octo/other/pull/99)',
        isFinal: true,
      },
    });
    expect(tracker.finishTurn(true)).toEqual([
      {
        owner: 'octo',
        repo: 'app',
        prNumber: 605,
        url: 'https://github.com/octo/app/pull/605',
      },
    ]);
  });
});

describe('PR publish fallback session & turn eligibility', () => {
  it.each([
    [{ source: 'desktop', orcaRole: null }, true],
    [{ source: 'desktop', orcaRole: 'worker' }, true],
    [{ source: 'desktop', orcaRole: 'lead' }, true],
    [{ source: 'shared', orcaRole: 'worker' }, true],
    [{ source: 'plugin', orcaRole: null }, true],
    [{ source: 'feishu', orcaRole: null }, false],
    [{ source: 'scheduler', orcaRole: 'lead' }, false],
    [{ source: 'learn', orcaRole: null }, false],
    [{ source: 'review', orcaRole: null }, false],
  ])('isPrPublishFallbackEligibleRow(%j) -> %s', (row, expected) => {
    expect(isPrPublishFallbackEligibleRow(row)).toBe(expected);
  });

  it.each([
    [undefined, true], ['user', true], ['orca', true], ['session', true], ['scheduler', false], ['goal', false],
  ])('isPrPublishFallbackTurnOrigin(%j) -> %s', (kind, expected) => {
    expect(isPrPublishFallbackTurnOrigin(kind)).toBe(expected);
  });
});

describe('runPublishedPrCardFallback', () => {
  const samplePr = {
    owner: 'makecindy',
    repo: 'cindy',
    prNumber: 12736,
    url: 'https://github.com/makecindy/cindy/pull/12736',
  };

  function makeDeps(overrides: Partial<PrPublishFallbackDeps> = {}) {
    const target: PrPublishFallbackTarget = {
      instanceId: 'cindy-github',
      logicalGhostId: 'cindy-github',
      wantsSessionContext: true,
    };
    const snapshot: PrPublishFallbackSessionSnapshot = {
      workingDir: '/Users/test/repo',
      remoteHostId: null,
      workdirIsReadOnly: false,
    };
    const registerCardCall = vi.fn();
    const finalizeCardCall = vi.fn();
    const callPrCard = vi.fn(async () => ({ ok: true, result: { follow_state: 'active' } }));
    const deps: PrPublishFallbackDeps = {
      isCurrent: () => true,
      getSessionSnapshot: vi.fn(async () => snapshot),
      resolveGithubTarget: vi.fn(async () => target),
      buildSessionContext: vi.fn((sid) => ({ session_id: sid, workdir_is_local: true, workdir_is_read_only: false })),
      registerCardCall,
      finalizeCardCall,
      callPrCard,
      createCallId: () => 'fallback-call-1',
      log: { info: vi.fn(), warn: vi.fn() },
      ...overrides,
    };
    return { deps, registerCardCall, finalizeCardCall, callPrCard };
  }

  it('registers call, passes published=true and session_context, and always finalizes', async () => {
    const { deps, registerCardCall, finalizeCardCall, callPrCard } = makeDeps();
    await runPublishedPrCardFallback(deps, 'sess-1', [samplePr]);

    expect(registerCardCall).toHaveBeenCalledWith('fallback-call-1', expect.objectContaining({ instanceId: 'cindy-github' }), 'sess-1');
    expect(callPrCard).toHaveBeenCalledWith({
      instanceId: 'cindy-github',
      callId: 'fallback-call-1',
      sessionId: 'sess-1',
      args: {
        repo: 'makecindy/cindy',
        pr: '12736',
        published: true,
        session_context: { session_id: 'sess-1', workdir_is_local: true, workdir_is_read_only: false },
      },
    });
    expect(finalizeCardCall).toHaveBeenCalledWith('fallback-call-1');
  });

  it('skips remote SSH sessions, unavailable plugin targets, and stale owners without dispatching', async () => {
    const remote = makeDeps({
      getSessionSnapshot: vi.fn(async () => ({
        workingDir: '/remote/repo',
        remoteHostId: 'ssh-1',
        workdirIsReadOnly: false,
      })),
    });
    await runPublishedPrCardFallback(remote.deps, 'sess-remote', [samplePr]);
    expect(remote.callPrCard).not.toHaveBeenCalled();

    const noPlugin = makeDeps({ resolveGithubTarget: vi.fn(async () => null) });
    await runPublishedPrCardFallback(noPlugin.deps, 'sess-no-plugin', [samplePr]);
    expect(noPlugin.callPrCard).not.toHaveBeenCalled();

    const staleOwner = makeDeps({ isCurrent: () => false });
    await runPublishedPrCardFallback(staleOwner.deps, 'sess-stale', [samplePr]);
    expect(staleOwner.callPrCard).not.toHaveBeenCalled();
  });

  it('finalizes card call and stays fail-open when pr_card throws', async () => {
    const { deps, finalizeCardCall } = makeDeps({
      callPrCard: vi.fn(async () => { throw new Error('sandbox timeout'); }),
    });
    await expect(runPublishedPrCardFallback(deps, 'sess-err', [samplePr])).resolves.toBeUndefined();
    expect(finalizeCardCall).toHaveBeenCalledWith('fallback-call-1');
    expect(deps.log?.warn).toHaveBeenCalled();
  });

  // 回归依据：兜底补调 pr_card 后原先仅入 ghost_cards 无消息流锚点，聊天区看不到 PR 卡片。
  // 最小失败输入：finalizeCardCall 返回 true 时必须调用 anchorFallbackCard；未出卡或切号时不调用（tier: unit）。
  it('anchors the fallback PR card into chat only when pr_card succeeded with a rendered card', async () => {
    const anchorFallbackCard = vi.fn(async () => undefined);
    const withCard = makeDeps({
      finalizeCardCall: vi.fn(() => true),
      anchorFallbackCard,
    });
    await runPublishedPrCardFallback(withCard.deps, 'sess-1', [samplePr]);
    expect(anchorFallbackCard).toHaveBeenCalledOnce();
    expect(anchorFallbackCard).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      callId: 'fallback-call-1',
      target: expect.objectContaining({ instanceId: 'cindy-github' }),
      repo: 'makecindy/cindy',
      prNumber: 12736,
      result: { follow_state: 'active' },
    });

    anchorFallbackCard.mockClear();
    const withoutCard = makeDeps({
      finalizeCardCall: vi.fn(() => false),
      anchorFallbackCard,
    });
    await runPublishedPrCardFallback(withoutCard.deps, 'sess-1', [samplePr]);
    expect(anchorFallbackCard).not.toHaveBeenCalled();
  });
});
