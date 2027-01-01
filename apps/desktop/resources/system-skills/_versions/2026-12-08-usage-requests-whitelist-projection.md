Project usage.requests[] rows to a unified whitelist flat shape per maintainer contract review.

The host now projects Pi/CC/ACP segment rows into one canonical flat row
{ inputTokens?, outputTokens?, cacheReadTokens?, cacheCreationTokens?,
cacheCreate1hTokens?, reasoningTokens?, model?, modelConfirmed?, complete?,
requestBoundaryUnknown? }: Pi/CC cacheCreateTokens renames to
cacheCreationTokens (same key as the parent aggregate), ACP row.usage counts
and row.usageModel flatten into the row, and engine-internal fields (id,
priceVariant, costUsd, requestModel, and any unknown future fields) are
dropped so engine field evolution no longer leaks into the plugin contract.
