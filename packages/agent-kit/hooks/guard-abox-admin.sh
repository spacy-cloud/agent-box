#!/bin/sh
# abox agent-kit: PreToolUse hook (matcher: Bash|Edit|MultiEdit|Write|NotebookEdit).
#
# Refuses tool calls of the agent that would decide or widen what the agent itself may do:
#   - abox approvals approve|deny        (decisions on its own requests)
#   - abox policy edit                    (the policy of all agents)
#   - abox network allow                  (destinations for a sandbox, or with --permanent the policy)
#   - abox token create|revoke            (MCP tokens, that is, agent identities)
#   - abox secret set|rm|remove           (secrets in the keyring)
#   - abox create|run|agent ... --yes|-y  (risks confirmed on the human's behalf)
#   - writing abox's policy.yaml directly
# These are the human's. abox itself treats every CLI call as the human, so without this hook an
# agent with a Bash tool could run them as if it were you.
#
# This is an EXTRA HURDLE, NOT A SECURITY BOUNDARY: it works on a text match of the command and is
# bypassed by anything that hides the words (a script file, an alias, another binary). An agent that
# can run arbitrary commands as your user is not contained by abox at all; see docs/security.md.
# On by default; ABOX_HOOK_GUARD=0 in the environment Claude Code runs in turns it off.

input=$(cat 2>/dev/null) || input=""

if [ "${ABOX_HOOK_GUARD:-1}" = "0" ]; then
  exit 0
fi

# `abox` as a word (also /path/to/abox, npx abox), then anything but a command separator, then the
# subcommand.
pre='(^|[^[:alnum:]_.-])abox[^;&|]*[[:space:]]'
approvals_re="${pre}approvals[[:space:]]+(approve|deny)([^[:alnum:]_-]|\$)"
policy_re="${pre}policy[[:space:]]+edit([^[:alnum:]_-]|\$)"
network_re="${pre}network[[:space:]]+allow([^[:alnum:]_-]|\$)"
token_re="${pre}token[[:space:]]+(create|revoke)([^[:alnum:]_-]|\$)"
secret_re="${pre}secret[[:space:]]+(set|rm|remove)([^[:alnum:]_-]|\$)"
yes_re="${pre}(create|run|agent)[[:space:]][^;&|]*[[:space:]](--yes|-y)([^[:alnum:]_-]|\$)"
policy_file_re='(abox|ABOX_HOME[^[:space:]"]*)/(config/)?policy\.yaml'

what=""
if printf '%s' "$input" | grep -Eq "$approvals_re"; then
  what="deciding on an approval"
elif printf '%s' "$input" | grep -Eq "$policy_re"; then
  what="editing the abox policy"
elif printf '%s' "$input" | grep -Eq "$network_re"; then
  what="allowing network destinations"
elif printf '%s' "$input" | grep -Eq "$token_re"; then
  what="creating or revoking an MCP token"
elif printf '%s' "$input" | grep -Eq "$secret_re"; then
  what="changing a secret"
elif printf '%s' "$input" | grep -Eq "$yes_re"; then
  what="confirming the risks of a sandbox with --yes"
elif printf '%s' "$input" | grep -Eq "$policy_file_re"; then
  what="changing the abox policy file"
fi

if [ -z "$what" ]; then
  exit 0
fi

reason="abox: $what is for the human, not for an agent. Use the abox MCP tools (access_request for more access) and ask the human to decide in a terminal or in the abox app."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
exit 0
