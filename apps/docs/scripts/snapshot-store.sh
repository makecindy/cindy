#!/usr/bin/env bash
# The output branch contains guide data and review cursors and no executable source.
set -euo pipefail
ref=refs/heads/automation/docs-generated
dir=apps/docs/.sync
mkdir -p "$dir"
case "${1:-}" in
  read)
    remote=$(git ls-remote --refs origin "$ref")
    parent=${remote%%[[:space:]]*}
    if [[ -n "$parent" ]]; then
      git fetch -q --no-tags --depth=1 origin "$parent"
      git show "$parent:guides.json" > "$dir/guides.json"
      git show "$parent:reviewed" > "$dir/reviewed"
      git show "$parent:through" > "$dir/last-through"
    else
      echo '[]' > "$dir/guides.json"
      node -p "require('./apps/docs/sync-state.json').lastSyncedCommit" > "$dir/reviewed"
      echo 1970-01-01T00:00:00Z > "$dir/last-through"
    fi
    printf 'parent=%s\n' "$parent"
    ;;
  publish)
    parent=${2:-}
    head=$(git rev-parse HEAD)
    remote=$(git ls-remote --refs origin "$ref")
    test "${remote%%[[:space:]]*}" = "$parent" || { echo 'Snapshot advanced; retry from its new cursor.' >&2; exit 1; }
    parents=()
    if [[ -n "$parent" ]]; then
      git fetch -q --no-tags --depth=1 origin "$parent"
      parents=(-p "$parent")
    fi
    pages=$(git hash-object -w "$dir/active.json")
    marker=$(printf '%s\n' "$head" | git hash-object -w --stdin)
    cutoff=$(git hash-object -w "$dir/through")
    tree=$(printf '100644 blob %s\tguides.json\n100644 blob %s\treviewed\n100644 blob %s\tthrough\n' "$pages" "$marker" "$cutoff" | git mktree)
    commit=$(git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit-tree "$tree" "${parents[@]}" -m "Update generated guides through $head" \
      -m 'Signed-off-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>')
    git push origin "$commit:$ref"
    ;;
  *) echo 'Expected read or publish [previous snapshot commit]' >&2; exit 2 ;;
esac
