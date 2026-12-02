#!/usr/bin/env bash
#
# pr-check: a pull request body or a commit message checked before it is published.
#
#   trellis pr-check --body <file>                 a pull request body
#   trellis pr-check --commit <file>               a commit message (the commit-msg hook)
#   trellis pr-check --has-setback --body <file>   exit 0 when the body carries a valid **Setback**
#   --issue <n>, with --body or --commit            the issue of the text, in place of the branch's
#
# Both: no long dash, no AI attribution (Co-Authored-By, "Generated with", a session link), no bare
# #N that GitHub would link by mistake (a reference goes after a keyword such as Closes, Refs or
# See, or inside parentheses, or in backticks when it is not a reference).
# A bare #N is accepted with style.bareReference = allow.
# A body: the sections of project.locale (en: **Summary**, **Verification**; es: **Resumen**,
# **Verificación**), or the ones of pr.section in their place; a **Setback** (es: **Retroceso**) that says what regresses, its cost and why it
# was accepted, required when the branch has the ratchet's escape (ratchet-loosened). The names
# live in lib/locale.mjs. A section is a heading or a bold label with its whole name, outside code and
# comments, and what a **Setback** says is outside them too.
# The body of a cycle pull request, the one of an issue branch (git.issueBranch) into the integration
# branch with tracker.kind = github, also closes the branch's issue (`Closes #n`), has one line
# `Lesson: none`, `Lesson: local: <what>` or `Lesson: framework: <what>` (es: `Lección: ninguna`,
# `local`, `marco`) outside code, and carries
# **Before merging** and **After merging** (es: **Antes de mezclar**, **Después de mezclar**), each
# `none` (es: `nada`) or a list. With pr.action, each item of those two that is not inside another and is
# not `none` starts with one of its values, after the bullet, the check box and a backtick. In CI the two branches are GITHUB_HEAD_REF and GITHUB_BASE_REF;
# locally the head is the checked-out branch and the base is assumed to be the integration branch.
# With --issue <n> a body is judged as the one of the cycle pull request of #n, whatever the branch and
# the base: it is how a text is checked from outside its branch. It needs tracker.kind = github. The
# ratchet's escape stays the one of the checked-out branch.
# A commit: `type(scope): message (#n)` on the first line when tracker.kind = github, the same
# without (#n) otherwise; on an issue branch <n>-..., the #n is that issue, and with --issue the #n is the one given,
# whatever the branch. Merge, revert, fixup!
# and squash! messages that git writes are not judged.
# After it, also when it fails, the check of the project (lib/project-check.sh): command.pullRequestCheck
# on a body, command.commitCheck on a commit whose shape is judged, with the message as git will write it.
#
# Read-only. On failure every miss is printed and the exit is 1. A body that passes everything, the
# private names and the check of the project included, is said on the standard output: `pr-check: ok`.

set -uo pipefail

TRELLIS_ROOT="${TRELLIS_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
# shellcheck source=../lib/config.sh
. "$TRELLIS_ROOT/lib/config.sh"
# shellcheck source=../lib/project-check.sh
. "$TRELLIS_ROOT/lib/project-check.sh"

usage='usage: trellis pr-check --body <file> [--issue <n>] | --commit <file> [--issue <n>] | --has-setback --body <file>'
mode=''
file=''
setback=false
issue='-'
while [ $# -gt 0 ]; do
  # `shift 2` shifts nothing when the value is missing, and the loop would not end.
  case "$1" in
    --body | --commit | --issue) [ $# -ge 2 ] || { printf '%s\n' "$usage" >&2; exit 2; } ;;
  esac
  case "$1" in
    --body) mode='body'; file="$2"; shift 2 ;;
    --commit) mode='commit'; file="$2"; shift 2 ;;
    --issue)
      [[ "$2" =~ ^[1-9][0-9]*$ ]] || { printf '%s\n' "$usage" >&2; exit 2; }
      issue="$2"; shift 2 ;;
    --has-setback) setback=true; shift ;;
    *) printf '%s\n' "$usage" >&2; exit 2 ;;
  esac
done
[ -n "$mode" ] && [ -f "$file" ] || { printf '%s\n' "$usage" >&2; exit 2; }
[ "$setback" = true ] && { [ "$mode" != 'body' ] || [ "$issue" != '-' ]; } && { printf '%s\n' "$usage" >&2; exit 2; }
[ "$issue" = '-' ] || [ "$(tc_get tracker.kind)" = 'github' ] || { printf 'pr-check: --issue needs tracker.kind = github\n' >&2; exit 2; }

branch="$(git branch --show-current 2>/dev/null || true)"
loosened=''
[ -n "$branch" ] && loosened="$(git config --get "branch.${branch}.ratchet-loosened" 2>/dev/null || true)"

integration="$(tc_get git.integrationBranch)"
issue_regex="$(tc_get git.issueBranch)"
head="$branch"
base="$integration"
if [ -n "${GITHUB_HEAD_REF:-}" ]; then
  head="$GITHUB_HEAD_REF"
  base="${GITHUB_BASE_REF:-}"
fi
cycle='-'
if [ "$(tc_get tracker.kind)" = 'github' ] && [ "$base" = "$integration" ] && [ -n "$head" ] && [[ "$head" =~ $issue_regex ]]; then
  cycle="$head"
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/trellis-pr-check.XXXXXX")" || exit 1
trap 'rm -rf "$tmp"' EXIT
status=0
node "$TRELLIS_ROOT/scripts/pr-check.mjs" "$mode" "$file" "$setback" "${branch:--}" "${loosened:-false}" "$cycle" "$tmp/message" "$issue" || status=$?
[ "$setback" = false ] || exit "$status"
if [ "$mode" = 'body' ]; then
  bash "$TRELLIS_ROOT/scripts/private-names.sh" --file "$file" || status=1
  project_check pullRequestCheck pr-check "$file" || status=1
  [ "$status" -ne 0 ] || printf 'pr-check: ok\n'
elif [ -f "$tmp/message" ]; then
  project_check commitCheck pr-check "$tmp/message" || status=1
fi
exit "$status"
