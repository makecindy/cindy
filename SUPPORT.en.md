<p align="right">
  <a href="SUPPORT.md">简体中文</a> · <strong>English</strong>
</p>

# Support

Cindy is an open-source client. The community can help confirm reproducible
issues and discuss improvements, but one-to-one troubleshooting for every
custom environment or commercial support is not guaranteed.

## Where to start

- Installation, dependencies, and development setup: read
  [README.md](README.md) and [CONTRIBUTING.en.md](CONTRIBUTING.en.md).
- Unpublicized high-impact security vulnerabilities, real credentials, or
  directly exploitable details: follow [SECURITY.en.md](SECURITY.en.md) and
  report privately (ordinary bugs, local races, and routine hardening go to
  public issues or pull requests).
- Ordinary bugs: open a GitHub issue with the version, platform, reproduction
  steps, and redacted logs.
- Feature requests: use the feature request template and describe the use case
  and expected outcome.
- Usage questions: open an issue with the “Usage question / 使用问题” form.

Do not post real user data, access tokens, private keys, or internal addresses
in public issues, discussions, or logs.

## An automation reports `xdt-node requires a Node executable on PATH`

Cindy Desktop could not find a standalone Node executable. The pre-run check did
not start. Record the command, working directory and timeout. Test changes on a
copy of the automation with a harmless main task.

- **Preserve the script's Node behavior.** On the execution computer, run
  `node -p "process.execPath"` in a terminal. Replace the leading `xdt-node`
  with that absolute path, quoted for the local shell. Keep the remaining
  arguments, quoting and working directory. For example, on macOS use
  `'/actual/path/to/node' 'scripts/my check.mjs'`. This route requires installing
  standalone Node if it is absent. Recheck the path after a version manager update.
- **Without standalone Node.** For a single CommonJS `.cjs` file that explicitly
  exits and does not require the full host environment, try
  `cindy-node-script "/absolute/path/to/check.cjs"` on the copy. Read context
  through the `process.stdin` stream. Use standalone Node for scripts that read
  file descriptor 0 directly, use `.mjs`, take Node options or rely on shell expressions.

**Verify the migration.** Have a probe read `runId` from stdin and write it to a
temporary marker. Trigger the copy twice, once with exit 0 and once with exit 2.
Check that each marker identifies the current run, the main task runs after 0,
and the run is skipped with no main task after 2. Test the original script's
pass and skip conditions on the copy before changing the original automation.
