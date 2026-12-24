# Shared task offline retention

This package provides the state transitions for an optional host offline policy.
It does not run a presence monitor or start a timer. Existing callers of
`closeHostedByDevice` still close shares immediately.

## Integrating a presence service

1. Verify the owner and original host device before calling
   `setOfflineRetention(actor, sharedTaskId, minutes, permanent)`. The default
   is zero minutes with permanent retention off. The checkbox overrides the
   saved duration (0–1,440 minutes) without discarding it. The host must opt in
   while the task is active.
2. At the existing offline timeout, call
   `reconcileHostedTasks(actor, affectedIds, readPresence)` for that device.
   Capture the IDs at disconnect so a delayed event cannot affect new shares.
   Read current presence inside the transaction from a trusted source scoped to
   that account, device and network. If presence is unknown, throw and retry.
   An offline result carries the original disconnect time in Unix milliseconds.
3. Reconcile again on authenticated reconnect before serving task access, and
   at expiry for timed shares even if the host never returns. Include suspended tasks in restart
   scans. Repeated offline events preserve the first deadline. The service
   returns changed IDs for access invalidation and notifications after commit.
4. Keep explicit stops, logout, device removal and revocation on the forced
   closure path. Never accept presence or timestamps from a guest or host request.

## Client negotiation

Enable `sharedTaskOfflineRetention` on the relay only after connecting the
presence lifecycle. The original host's detail response then includes
`offlineRetention: { minutes, permanent }`. The desktop exposes the controls
only for this response. The certified host submits both fields to
`POST /shared-tasks/:id/offline-retention`. A verified read confirms the
write. Older services omit the field and see no new requests.

## Storage and access

Suspended entries reserve their existing task and guest slots. Lists retain the
entry until the deadline or indefinitely when explicitly selected. Permanent
shares have no deadline. Detail reads are temporarily unavailable. Joining, inviting, connecting
and using previous grants are blocked. Members may leave and owners may remove
members. A timely reconnect keeps the remaining member IDs, requires a fresh
grant and invalidates invitations issued before suspension.

Repository adapters must persist the optional retention fields and the
`suspended` status. Their active scans and quota counts must include suspended
entries. Authorization must require `active` and the current member version.
Enable the option only after all readers and writers support these rules.
Before rolling back, disable opt-in and explicitly close outstanding suspended
shares. A client must never recreate sharing from a cached member list.
