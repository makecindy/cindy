<p align="right">
  <a href="CONTRIBUTING.md">简体中文</a> · <strong>English</strong>
</p>

# Contributing

Thank you for contributing code, documentation, and feedback to Cindy. This
repository is the open-source Cindy client: the desktop and mobile apps plus
their shared packages. The server is maintained in a separate repository and
is outside the scope of this repository.

## Before you start

- Read the installation section in [`README.md`](README.md), the "How we
  evaluate changes" section below, and the applicable
  [engineering rules](AGENTS.md). `AGENTS.md` lists core verification commands
  and guardrails; it is not a replacement for this contribution guide.
- Follow [`CODE_OF_CONDUCT.en.md`](CODE_OF_CONDUCT.en.md) when participating in
  the community. For ordinary usage questions, see [`SUPPORT.en.md`](SUPPORT.en.md).
- Do not commit credentials, tokens, authorization files, personal data, or
  generated local databases.
- The public repository pins only the public protocol submodule. Plugins are
  installed through SkillHub or manually. Do not put credentials in Git
  configuration or repository files.

## Finding code contributors

Find the change in [merged pull requests](https://github.com/makecindy/cindy/pulls?q=is%3Apr+is%3Amerged) and open the PR’s **Commits** tab to see who authored each commit. You can also browse the repository’s [commit history](https://github.com/makecindy/cindy/commits/main/).

Code contributions and feedback credits are tracked separately. Merging a PR or releasing the change does not automatically add code contributors to the [wall](CONTRIBUTORS.md).

## Crediting feedback

People who report bugs or suggest features on GitHub Issues, X, or Discord can confirm their preferred public credit in the original conversation. A nickname is enough for the wall. For Git co-authorship, supply a name and public commit email (a GitHub noreply address works). Omit the record for anonymous or unconfirmed credits.

In the implementation PR (a draft is fine), add `.github/feedback-credits/<this PR number>.json` with the confirmed public information. Optional `replyTo` requests a release reply in the agreed public thread. Use a Cindy issue, X post, or public Discord message permalink. Omit it for private conversations.

```json
{
  "change": "Restore messages when the phone returns to the foreground",
  "contributors": ["Reader", "River <river@example.invalid>"],
  "replyTo": "https://github.com/makecindy/cindy/issues/123"
}
```

Stage the record alongside the implementation and run `node scripts/feedback-credits.mjs commit "fix: restore mobile messages"`. It commits the staged changes, adds the co-author trailers and signs off as the committer. Other Git tools can supply the same trailers. The PR check verifies new credits. Preserve the commit body when merging.

Publishing a GitHub Release (including a beta) refreshes the [wall and website JSON](CONTRIBUTORS.md) and delivers requested replies. The workflow also reconciles daily. Entries use the first published tag containing the record. A later PR can correct a name or remove a record from the wall. Git retains its original history.

GitHub replies use the Actions token. X replies require a write-capable user token in the `FEEDBACK_X_USER_TOKEN` Actions secret. Discord replies require `FEEDBACK_DISCORD_TOKEN` with permission to read history and send to the channel. Publication precedes delivery. If a send has an uncertain outcome, check the thread and edit that PR’s receipt in `community-credits:deliveries.json`: set it to `{"status":"sent","id":"message ID"}` if delivered, or remove it after confirming no reply was sent, then run Feedback credits again.

## Getting the code and installing dependencies

Follow [`README.md`](README.md) and the scripts in `package.json` for cloning,
public submodules, Git LFS, and dependency installation.

## Development and verification

Desktop, mobile, and shared package dev/test scripts live in root `package.json`
and each workspace's `package.json`, with the core verification commands summarized
in [AGENTS.md](AGENTS.md). Every pull request must state the commands that were run
and their results. Do not rely on mocked unit tests alone: UI/interaction,
performance/memory, and cross-platform changes should include matching `ui:check`,
E2E, real-runtime, or benchmark verification as described in the
[development workflow](docs/dev-rules/development-workflow.md); explain why any
highly relevant check was not run.

## How we evaluate changes

We value every contributor's time and want to be upfront about how we weigh pull requests so effort goes toward changes that have a clear path to landing (see [`docs/dev-rules/development-workflow.md`](docs/dev-rules/development-workflow.md) for the full workflow notes):

- **Start from real need and reuse**: Before writing code, ask three questions: can the goal be reached without a code change? What is the smallest version that builds on what Cindy already has? And does it serve the shared experience of everyday users? Cindy is built for a broad audience, so we weigh user value against long-term maintenance cost—not diff size, test count, or rounds of iteration.
- **Keep core lean and let the ecosystem carry customization**: Any new IPC channels, settings, dependencies, or background overhead should be proportionate to the value they add. Vertical workflows, custom visuals, and playful touches belong in plugins, themes, or Skills, where they have more freedom and stay optional for users (see [`docs/product-rules/core-product-principles.md`](docs/product-rules/core-product-principles.md)).
- **Align early and respect everyone's time**: When a direction carries too much ongoing maintenance cost, or when making an edge feature feel "complete" pulls in heavy multi-platform glue and state machinery for a small slice of value, maintainers will explain the trade-off candidly and close the pull request early rather than asking for endless rework. If there is a focused, high-value improvement inside, we genuinely welcome it as a separate small pull request.
- **Respect history and shared design agreements**: Before changing existing interactions or behavior, check git history and recent related pull requests—many quiet details reflect past trade-offs. Keep the main UI calm and focused, and attach real before/after screenshots in both light and dark modes for UI changes. Product principles and [`DESIGN.md`](docs/design-rules/DESIGN.md) are shared repository agreements: if a guideline itself should change, discuss it separately rather than updating it inside a feature or fix pull request.
- **Review and CI flow for first-time contributors**: To keep shared CI capacity focused on aligned changes, maintainers approve full CI runs for first-time external pull requests once the direction and implementation look right. After pushing updates and running local checks, feel free to request re-review directly without waiting on `action_required`.

## Opening a pull request

1. Create a short-lived branch from the latest `main`. Before changing existing
   behavior or persistent hot paths, review the relevant git history, local
   conventions, and recent performance/memory fixes, and keep each pull request
   focused on one clear problem. When referencing an issue, verify that the
   original issue actually describes the same bug or requirement.
2. Use `<type>(<scope>): <short description>` for the pull request title, for
   example `docs(readme): clarify local mode`. See the
   [pull request template](.github/PULL_REQUEST_TEMPLATE.md) for available
   types.
3. Before opening a pull request, run `pnpm rules:changed` and independently
   self-review the full diff against the
   [development workflow](docs/dev-rules/development-workflow.md) and
   [REVIEW.md](REVIEW.md), confirming there are no credentials, unrelated
   generated files, or unintended submodule pointer changes.
4. Complete the [pull request template](.github/PULL_REQUEST_TEMPLATE.md),
   including scope, verification, risks, and rollback information.
5. When submitting a pull request from a personal fork, we recommend keeping
   `Allow edits from maintainers` enabled so maintainers and QA can collaborate
   on fixes directly in the original pull request branch. If the fork contains
   GitHub Actions workflows, GitHub labels the option
   `Allow edits and access to secrets by maintainers`; enabling it also lets
   upstream maintainers edit workflows in the fork, which can potentially
   reveal Actions secrets or grant access to other branches. Only enable it if
   you accept that permission scope.
6. Wait for review and CI (for first-time external contributors, maintainers
   approve full CI once the direction and implementation look right—after
   local verification passes, request re-review without waiting on
   `action_required`); do not push directly to `main`.

Encode recurring invariants, troubleshooting conclusions, and memory/performance
regression boundaries directly as executable tests, types, or static guards (such
as `scripts/check-engineering-guards.mjs`) rather than leaving them only in pull
request discussions or ad-hoc prose.

Small documentation fixes are welcome as pull requests. For larger changes to
architecture, protocols, database migrations, permissions, or user data,
please open an issue first to discuss scope and compatibility.

## Licensing of contributions (DCO)

This repository is licensed under [Apache-2.0](LICENSE). Per Section 5 of the
license, any contribution you intentionally submit for inclusion is accepted
under the Apache-2.0 terms — no separate CLA is required.

We do require every commit to carry a
[Developer Certificate of Origin](https://developercertificate.org/) sign-off
(DCO 1.1; the full text is in the [`DCO`](DCO) file at the repository root):
commit with `git commit -s`, which appends a
`Signed-off-by: Your Name <your@email>` trailer stating that you have the right
to submit the contribution under these terms. Both the name and the address in
the trailer must match the commit's author (or committer) — the trailer is a
statement about yourself and cannot be made on someone else's behalf. Do not
submit code you are not entitled to license (for example proprietary code copied
without permission).

The **DCO check** on every pull request (the
[DCO GitHub App](https://github.com/apps/dco)) validates each commit in the pull
request; merge commits and bot commits are exempt, and history from before the
DCO requirement is never examined. Check yourself locally with `pnpm check:dco`.

If a commit is missing its sign-off, **prefer pushing a remediation commit**: it
does not rewrite history, so review discussion already on the pull request stays
current. Its message must contain the following line verbatim, where the sha is
the full 40-character sha of the commit being signed off, and the remediation
commit itself must also carry your sign-off:

```bash
git commit --allow-empty -s -m "chore: add DCO sign-off for <short sha>" \
  -m "I, Your Name <your@email>, hereby add my Signed-off-by to this commit: <full 40-char sha>"
```

The author of both commits, and the name and address on that line, all have to
match exactly; one remediation commit may carry several such lines, one per
commit. To sign off on someone else's commit:

```text
On behalf of Author Name <author@email>, I, Your Name <your@email>, hereby add my Signed-off-by to this commit: <full 40-char sha>

Signed-off-by: Your Name <your@email>
```

Rewriting history is suitable only for a branch nobody else builds on and that is
not yet under review; it needs a force push and marks existing review comments
outdated:

```bash
# only the most recent commit is missing a sign-off
git commit --amend -s --no-edit

# several commits are missing sign-offs (<base> is the pull request base commit)
git rebase --signoff <base>

# update the pull request afterwards
git push --force-with-lease
```

Note that `pnpm check:dco` is deliberately more conservative than the gate on the
pull request: it only recognises direct sign-offs (not remediation commits) and it
does not exempt bot commits, since bot status depends on the GitHub account type
and cannot be determined offline. Passing locally therefore implies passing on the
pull request, but not the other way round — when using remediation, or when the
range contains bot commits, the DCO check on the pull request is the authority.

Git has no configuration option that signs commits off automatically
(`format.signOff` only affects `git format-patch` / `git am`). To set it up once,
install the prepare-commit-msg hook shipped with this repository. The hook itself
is [`.githooks/prepare-commit-msg`](.githooks/prepare-commit-msg) — an ordinary
shell script, so read it before installing. `pnpm dco:install-hook` copies it into
your local hooks directory; nothing is changed on the remote, and deleting the
installed copy uninstalls it. You can also point Git at the directory yourself
with `git config core.hooksPath .githooks` (that takes over the whole hooks
directory).

## Security issues

Report unpublicized vulnerabilities that can be exploited externally or across
users, real credentials, or directly exploitable details privately via
[`SECURITY.en.md`](SECURITY.en.md). Ordinary bugs, local single-user race
conditions, routine security hardening, and fixes for already-public issues can
go directly to public issues or pull requests.
