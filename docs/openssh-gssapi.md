# System OpenSSH and Kerberos / GSSAPI

When adding or editing a remote machine, choose **System OpenSSH / GSSAPI** to use the system `ssh` executable. This supports hosts that require Kerberos authentication and disable public key authentication. SSH agent and identity file modes continue to use the existing SSH transport.

Before connecting, sign in using your organization's usual Kerberos login or `kinit`, and verify that terminal `ssh user@host` works. Cindy uses noninteractive authentication, so password and passphrase prompts must be completed in the terminal. A valid Kerberos ticket is required when a new connection is established, including after network recovery.

System OpenSSH reads the local SSH configuration for the host alias, including `Match`, `ProxyJump`, and `ProxyCommand`. Cindy supplies the configured destination, user, and port. GSSAPI authentication is enabled and credential delegation is disabled. The authentication selection is stored as `# xdt-maker:auth=openssh` in Cindy's managed SSH configuration.

The connection uses a private temporary control socket and OpenSSH connection multiplexing. Remote commands, command input, separate stdout and stderr, exit status, PTY streams, and loopback remote port forwarding use the authenticated connection. Disconnecting closes its processes, forwards, and control socket. Existing reconnect and execution admission checks apply to both transports.

Host verification is required twice: OpenSSH must accept the host using its `known_hosts`, then Cindy must accept the same public key using its own host trust store. OpenSSH uses strict host checking; verify a new host in the terminal first. The current implementation requires a regular public host key stored in a readable known-hosts file. Host certificates and keys provided only through `KnownHostsCommand` are not supported and fail closed. OpenSSH and its multiplexing support must be installed and available on `PATH`; validation was performed on macOS.

Expired Kerberos credentials, missing OpenSSH, host key rejection, and connection deadlines produce controlled diagnostics. Raw SSH authentication output and private keys are not logged.

For development, run the SSH package tests and type check:

```sh
pnpm --filter @cindy/maker-remote-ssh test
pnpm --filter @cindy/maker-remote-ssh build
```
