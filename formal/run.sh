#!/usr/bin/env bash
# Runs every ProVerif model in formal/ and compares the results with
# expected.txt. Needs `proverif` on PATH (2.05 or later).
#   formal/run.sh            all models
#   formal/run.sh history.pv one model
set -euo pipefail
cd "$(dirname "$0")"
command -v proverif >/dev/null || { echo "proverif not found (see formal/README.md)"; exit 2; }

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
fail=0
echo "| Model | Query | Result | Expected |" >>"$summary"
echo "|---|---|---|---|" >>"$summary"

while read -r file rest; do
  [[ -z "$file" || "$file" == \#* ]] && continue
  if [[ $# -gt 0 && " $* " != *" $file "* ]]; then continue; fi
  read -r -a want <<<"$rest"
  echo "== $file"
  log="$(mktemp)"
  start=$(date +%s)
  if ! proverif "$file" >"$log" 2>&1; then
    tail -n 30 "$log"; echo "!! proverif failed on $file"; fail=1; continue
  fi
  echo "   ($(( $(date +%s) - start ))s)"
  mapfile -t lines < <(sed -n '/^Verification summary:/,$p' "$log" | grep -E '^(Query|Observational|Non-interference|Equivalence)' || true)
  if [[ ${#lines[@]} -ne ${#want[@]} ]]; then
    cat "$log" | tail -n 40
    echo "!! $file: ${#lines[@]} results, expected.txt lists ${#want[@]}"; fail=1; continue
  fi
  for i in "${!lines[@]}"; do
    l="${lines[$i]}"
    case "$l" in
      *" is true.") got=true ;;
      *" is false.") got=false ;;
      *) got="unknown" ;;
    esac
    mark="ok"; [[ "$got" == "${want[$i]}" ]] || { mark="MISMATCH"; fail=1; }
    printf '   %-8s %-5s (expected %-5s) %s\n' "$mark" "$got" "${want[$i]}" "$l"
    q="${l#Query }"; q="${q% is *}"
    echo "| $file | \`${q//|/\\|}\` | $got | ${want[$i]} |" >>"$summary"
  done
  rm -f "$log"
done < expected.txt

if [[ $fail -ne 0 ]]; then echo "Some results differ from expected.txt"; exit 1; fi
echo "All results match expected.txt"
