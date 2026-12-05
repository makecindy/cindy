<p align="right">
  <a href="CONTRIBUTING.md">简体中文</a> · <strong>English</strong>
</p>

# Contributing

Thank you for contributing code, documentation, and feedback to Cindy. This
repository is the open-source Cindy client: the desktop and mobile apps plus
their shared packages. The server is maintained in a separate repository and
is outside the scope of this repository.

## Before you start

- Follow [`docs/dev-rules/environment-setup.md`](docs/dev-rules/environment-setup.md)
  for supported tool versions and installation steps.
- Read the installation section in [`README.md`](README.md) and the
  applicable [engineering rules](AGENTS.md). `AGENTS.md` contains detailed
  engineering constraints; it is not a replacement for this contribution guide.
- Follow [`CODE_OF_CONDUCT.en.md`](CODE_OF_CONDUCT.en.md) when participating in
  the community. For ordinary usage questions, see [`SUPPORT.en.md`](SUPPORT.en.md).
- Do not commit credentials, tokens, authorization files, personal data, or
  generated local databases.
- The public repository pins only the public protocol submodule. Plugins are
  installed through SkillHub or manually. Do not put credentials in Git
  configuration or repository files.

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

Follow [Development environment and dependency setup](docs/dev-rules/environment-setup.md)
for cloning, public submodules, Git LFS, and dependency installation. That
document is the single source of truth for installation commands; this guide
does not duplicate them.

## Development and verification

### Desktop

See [Desktop development, launch, and verification](docs/dev-rules/desktop-development.md)
for startup, region selection, safe restarts, and verification commands.

### iOS and Android

See [Mobile development, simulators, and verification](docs/dev-rules/mobile-development.md)
for simulators, native rebuilds, and verification commands.

### HarmonyOS phones

Open `apps/harmony` in DevEco Studio. The [native HarmonyOS development guide](docs/dev-rules/harmony-development.md) covers dependencies, emulator installation, signed-device checks and public test evidence.

### Verification

Choose checks according to the risk-tiering principles in [AGENTS.md](AGENTS.md).
Use the client-specific commands defined by the respective development
rules. When a change touches the database, protocol, endpoints, mobile scopes,
or another specialized area, read the applicable rules and run their checks as
well. Every pull request must state the commands that were run and their results;
explain why any highly relevant check was not run.

## Opening a pull request

1. Create a short-lived branch from the latest `main` and keep each pull
   request focused on one clear problem.
2. Use `<type>(<scope>): <short description>` for the pull request title, for
   example `docs(readme): clarify local mode`. See the
   [pull request template](.github/PULL_REQUEST_TEMPLATE.md) for available
   types.
3. Review the complete diff and confirm that it contains no credentials,
   unrelated generated files, or unintended submodule pointer changes.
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
6. Wait for CI and review; do not push directly to `main`.

If your change comes with troubleshooting conclusions, design rationale, or
operating procedures that the next person will also need, put them in the
relevant `docs/` page or test, not only in the pull request discussion or your
personal notes. The
[development workflow rules](docs/dev-rules/development-workflow.md#4-项目知识放在哪里)
(in Chinese) list where each kind of knowledge belongs.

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
