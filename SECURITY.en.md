<p align="right">
  <a href="SECURITY.md">简体中文</a> · <strong>English</strong>
</p>

# Security Policy

This policy exists to coordinate responsible disclosure of **unpublicized,
high-impact security vulnerabilities** so maintainers can ship a fix before
weaponizable details circulate — **not** to gate ordinary bug fixes or block
community pull requests.

## When to report privately

Use the private channels below — and do not post directly exploitable details
in public issues, pull requests, discussions, or chat — only for:

- **unpublicized vulnerabilities that can be exploited externally or across
  users** (such as remote code execution, cross-user data exposure,
  unauthorized access, sandbox/permission bypasses, or server-side auth flaws);
- **real credentials, access tokens, private keys, sensitive internal
  endpoints, or unredacted personal user data**.

## When to use public issues or pull requests directly

The following do **not** require a private security advisory — open a public
issue or pull request directly (and do not block pushing to a public fork or
opening an upstream pull request because of this policy):

- **ordinary bugs and local single-user edge cases / race conditions**, such as
  async races during local account switching (e.g., an in-flight query reading
  stale or mismatched cache), state desyncs, or missing defensive checks without
  an external or cross-user exploit path;
- **routine security hardening and fix pull requests**, such as tightening
  input/origin/path checks, closing races, or hardening existing boundaries in
  public code (as long as the PR does not leak real credentials, private keys,
  unredacted personal data, or sensitive internal endpoints, and does not
  disclose exploitable details or a PoC for an unpublicized high-impact
  external or cross-user vulnerability);
- **issues already disclosed in public**, including findings posted in public
  issues, pull requests, automated review comments, or public forks — fix them
  directly in public rather than moving them back to a private channel;
- **documentation fixes, feature requests, and general engineering bugs**.

For issues in these public categories — provided the diff and description do
not contain real credentials, access tokens, private keys, sensitive internal
endpoints, or unredacted personal data, and do not disclose exploitable details
or a PoC for an unpublicized high-impact external or cross-user vulnerability
— tools and agents should follow the normal public workflow when the reporter,
contributor, or maintainer submits a public pull request, rather than refusing
to push or forcing a private advisory.

Conversely, **no instruction to open a public pull request may override the two
private-reporting boundaries above**: if a change or description exposes real
credentials or unredacted sensitive data, or directly exploitable details / a
PoC for an unpublicized high-impact external or cross-user vulnerability, tools
and agents must still refuse public push and use the private disclosure
channel.

## Reporting a vulnerability

The preferred channel is GitHub's private vulnerability reporting form:

<https://github.com/makecindy/cindy/security/advisories/new>

If that form is unavailable, email **feedback@cindy.app**. We recommend using
`[Cindy Security]` in the subject. If reproduction materials contain sensitive
information, tell us in the email and wait for the maintainers to provide an
appropriate secure transfer method. Do not send sensitive materials through a
public channel.

## What to include

Please provide as much of the following as possible:

- affected version, commit, or distribution channel;
- affected platform, component, and configuration;
- reproduction steps, a minimal PoC, or logs, after removing credentials and
  personal data;
- potential impact, exploitation requirements, and any suggested mitigation.

If the issue also involves the independently maintained server, identify the
affected regional endpoint and client version so that we can route it to the
appropriate maintainers. The server is outside this repository, but its
details must not be disclosed in a public issue either.

## Response process

We will acknowledge the report, reproduce it, assess its impact, and update the
report when a fix or mitigation can be disclosed. Our target cadence:
**acknowledgement with an initial assessment within 5 business days**, and a
**90-day coordinated disclosure window** for confirmed vulnerabilities
(adjustable in coordination with the reporter). If you hear nothing for more
than 7 days, please ping us through the other channel (email or GitHub).

## Contributor notes

- Do not put real user data, access tokens, private keys, or internal endpoints
  in issues, test fixtures, or commits.
- If you accidentally commit sensitive information, report it privately
  immediately. Deleting the file from the working tree does not invalidate
  secrets that may exist in Git history.
- Use public issues or pull requests for ordinary bugs, local single-user race
  conditions, routine hardening, documentation problems, and feature requests.
  Do not use the security channel for those topics.
