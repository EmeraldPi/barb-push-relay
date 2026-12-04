#!/usr/bin/env bash
set -euo pipefail

while IFS= read -r tag; do
  [[ -z "$tag" ]] && continue
  git diff --exit-code --no-renames --diff-filter=MD "$tag" HEAD -- wire/fixtures/v1/
done < <(git tag --list 'relay-v*')
