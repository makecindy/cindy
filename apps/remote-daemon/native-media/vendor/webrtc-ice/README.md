Vendored copy of `webrtc-ice` 0.17.4, patched locally in `src/`:

- `src/agent/agent_config.rs` and `src/agent/agent_internal.rs`: relay candidate writes get a
  5 second bound instead of 100 ms, because the first write to a peer address waits for the
  TURN CreatePermission transaction.
