#!/usr/bin/env bash
#
# measure: the ratchets the project declares in trellis.config, each a number its command measures
# against its limit.
#
#   trellis measure [<name>]
#
# A [ratchet "<name>"] has `run`, a shell command whose last line of output is an integer, run from
# the top level with nothing interpolated; exactly one of `max` (a ceiling) or `min` (a floor), an
# integer; and `watch`, the files the measurement reads, which `trellis ratchet` judges. A number
# better than its limit passes and prints the line that tightens the limit, to commit in the same
# pull request. Without a name every ratchet runs, in the order of the config, though one fails.
#
# Exit codes: 0 every one within its limit, or none declared; 1 one past its limit, a command that
# fails or whose last line is no integer, or a declaration without run or without exactly one
# integer limit; 2 a usage error, or a name that is not declared.

set -uo pipefail

TRELLIS_ROOT="${TRELLIS_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
# shellcheck source=../lib/config.sh
. "$TRELLIS_ROOT/lib/config.sh"

usage() { printf 'usage: trellis measure [<name>]\n' >&2; exit 2; }
[ $# -le 1 ] || usage
case "${1:-}" in -*) usage ;; esac

top="$(git rev-parse --show-toplevel 2>/dev/null)" || top="$(pwd)"
names="$(tc_subsections ratchet)"
if [ -n "${1:-}" ]; then
  printf '%s\n' "$names" | grep -qxF -- "$1" || { printf 'measure: no [ratchet "%s"] declared\n' "$1" >&2; exit 2; }
  names="$1"
fi
if [ -z "$names" ]; then
  echo 'measure: no [ratchet] declared'
  exit 0
fi

# At most 18 digits: a longer one is past the integers of the shell's tests.
is_int() { [[ "$1" =~ ^-?[0-9]{1,18}$ ]]; }
config="$(tc_config_file)"

status=0
fail() { printf 'measure: %s\n' "$1" >&2; status=1; }
while IFS= read -r name; do
  run="$(tc_get "ratchet.$name.run")"
  max="$(tc_get "ratchet.$name.max")"
  min="$(tc_get "ratchet.$name.min")"
  if [ -z "$run" ]; then
    fail "[ratchet \"$name\"] has no run"
    continue
  fi
  if { [ -n "$max" ] && [ -n "$min" ]; } || { [ -z "$max" ] && [ -z "$min" ]; }; then
    fail "[ratchet \"$name\"] wants exactly one of max or min"
    continue
  fi
  limit="$max$min"
  if ! is_int "$limit"; then
    fail "[ratchet \"$name\"]: the limit $limit is no integer"
    continue
  fi
  # Its stdin is not the list of names the loop reads.
  out="$(cd "$top" && bash -c "$run" </dev/null)"
  code=$?
  if [ "$code" -ne 0 ]; then
    fail "$name: $run exited $code"
    [ -z "$out" ] || printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /' >&2
    continue
  fi
  last="$(printf '%s\n' "$out" | tail -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  if ! is_int "$last"; then
    fail "$name: the last line of $run is no integer: $(printf '%s\n' "$out" | tail -n 1)"
    continue
  fi
  if [ -n "$max" ]; then
    kind=max
    if [ "$last" -gt "$limit" ]; then fail "$name: $last, over its max $limit"; continue; fi
    better=$([ "$last" -lt "$limit" ] && echo true)
  else
    kind=min
    if [ "$last" -lt "$limit" ]; then fail "$name: $last, under its min $limit"; continue; fi
    better=$([ "$last" -gt "$limit" ] && echo true)
  fi
  if [ "$better" = true ]; then
    printf "measure: %s: %s, better than its %s %s; tighten it in this pull request: git config -f '%s' ratchet.%s.%s %s\n" \
      "$name" "$last" "$kind" "$limit" "$config" "$name" "$kind" "$last"
  else
    printf 'measure: %s: %s, at its %s\n' "$name" "$last" "$kind"
  fi
done <<< "$names"
exit "$status"
