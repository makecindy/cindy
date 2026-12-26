# POSIX scope launcher

Compile with `cc -std=c99 -Wall -Wextra -Werror -O2 launcher.c -o launcher`. Run `python3 test.py` on Linux or macOS; the test compiles into a temporary directory.

## Subcommand mode

Spawn `launcher program [args...]` detached in a new session, with stdin, stdout and stderr configured for the program and fd 3 as a private, bidirectional stream socket. The launcher requires its process ID to equal its process group ID. The program inherits standard streams but not fd 3. Do not expose fd 3 to other processes. Do not signal the launcher's process group from the parent.

The launcher first sends `anchor PID` on fd 3, identifying the process-group leader. It then sends `spawn PID` when the exec-error pipe closes without an error, or `exec-error ERRNO` on exec failure, followed by `exit CODE` or `signal NUMBER` for the root process. An exec-error pipe can also close if the child dies before exec. Setup failures send `error pipe`, `error fcntl`, or `error fork` and exit 125 when possible. A failed exec also produces `exit 127`. Stderr is reserved for the program. EOF before a complete expected message or malformed messages is an error for the parent. Lines are at most 95 bytes including newline; parents must enforce this bound.

Before reporting the root status, the anchor steps out of the group to probe for remaining members. If the group is already empty, the anchor stays outside it, appends ` empty` to the status line (for example `exit 3 empty`), and exits. The adapter publishes that status when the control channel closes so the owner can check the group immediately. Without the suffix the adapter publishes the status immediately and the anchor continues monitoring the group until it empties.

Send the single byte `K` to request group cleanup. The anchor kills its own group including itself. Any other control input, control EOF, or control write failure also triggers cleanup. Keep reading the control socket until the desired root status arrives. Closing it deliberately triggers cleanup. Even with the `empty` suffix, the parent must observe the control channel close and the original process group disappear before confirming release. A reused group number or unreaped zombie can delay confirmation but must never be used to send a signal. If the anchor dies unexpectedly, remaining group members may survive and release remains unconfirmed. Descendants that deliberately leave the group are outside this scope. A blocked control reader can delay cleanup, so the parent must continuously drain the socket.

## Anchor mode

Spawn `launcher --anchor` with `detached: false` and a private, bidirectional fd 3. The launcher calls `setpgid(0, 0)` and sends `ready PID\n` only after it is the group leader. The parent can then arrange for a worker in the same session to join that group with `setpgid`; descendants inherit the group. Do not attempt to join before `ready`, or after the anchor has exited. `error setpgid\n`, EOF, or launcher exit before readiness indicates setup failure. The anchor does not spawn or report the status of the worker. The exact invocation `launcher --anchor` is reserved for this mode.

Send the single byte `K` or close fd 3 to clean up. Any other input or control error also triggers cleanup. The anchor signals its own group with SIGKILL, including itself. The parent must not signal the group by a saved PID. Launcher exit confirms only its own termination; observe workers separately. Processes outside the group are not covered, and a worker that leaves the group escapes cleanup. Keep fd 3 private so that unrelated processes cannot delay EOF.
