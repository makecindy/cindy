#!/usr/bin/env bash
set -euo pipefail
dir=apps/docs/.sync
since=$(cat "$dir/last-through")
if [[ "$since" = 1970-01-01T00:00:00Z ]]; then
  since=$(git show -s --format=%ct "$(cat "$dir/reviewed")")
  since=$(date -u -d "@$since" +%FT%TZ)
fi
until=$(date -u +%FT%TZ)
echo "$until" > "$dir/through"
gh api --paginate -X GET "repos/$GITHUB_REPOSITORY/issues" -f labels=question -f state=closed \
  -f since="$since" -F per_page=100 | jq -s --arg since "$since" --arg until "$until" \
  'add | map(select((has("pull_request") | not) and .state_reason != "not_planned" and .updated_at > $since and .updated_at <= $until))' > "$dir/questions.json"
jq -r '.[] | select(.comments > 0) | .number' "$dir/questions.json" > "$dir/question-numbers"
: > "$dir/answers.jsonl"
while read -r number; do
  gh api --paginate "repos/$GITHUB_REPOSITORY/issues/$number/comments?per_page=100" | \
    jq -sc --argjson number "$number" --slurpfile issues "$dir/questions.json" \
    'add | map(select(.author_association == "MEMBER" or .author_association == "OWNER" or .author_association == "COLLABORATOR") | .body) | select(length > 0) | {number:$number, title:($issues[0][] | select(.number == $number) | .title), answers:.}' >> "$dir/answers.jsonl"
done < "$dir/question-numbers"
if [[ -s "$dir/answers.jsonl" ]]; then echo answered=true; else echo answered=false; fi
echo "seen=$(jq 'length > 0' "$dir/questions.json")"
