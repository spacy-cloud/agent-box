#!/bin/sh
# abox agent-kit: PreToolUse hook (matcher: Bash|Edit|MultiEdit|Write|NotebookEdit).
#
# Refuses tool calls of the agent that would decide or widen what the agent itself may do:
#   - abox approvals approve|deny        (decisions on its own requests)
#   - abox policy edit                    (the policy of all agents)
#   - abox network allow                  (destinations for a sandbox, or with --permanent the policy)
#   - abox token create|revoke            (MCP tokens, that is, agent identities)
#   - abox secret set|rm|remove           (secrets in the keyring)
#   - abox host add|set|rm|trust|forget-key|import-ssh-config (where sandboxes run, trusted keys)
#   - abox create|run|agent ... --yes|-y  (risks confirmed on the human's behalf)
#   - writing abox's policy.yaml (Bash commands that write it; Edit/Write of the file)
# These are the human's. abox itself treats every CLI call as the human, so without this hook an
# agent with a Bash tool could run them as if it were you.
#
# Only the Bash command and the path of a file tool are looked at: writing a document or a commit
# message that mentions these commands is fine, and so is reading the policy file.
#
# This is an EXTRA HURDLE, NOT A SECURITY BOUNDARY: it works on a text match of the command and is
# bypassed by anything that hides the words (a script file, an alias, a variable, `sh -c '...'`,
# another binary). An agent that can run arbitrary commands as your user is not contained by abox
# at all; see docs/security.md.
# On by default; ABOX_HOOK_GUARD=0 in the environment Claude Code runs in turns it off.

input=$(cat 2>/dev/null) || input=""

if [ "${ABOX_HOOK_GUARD:-1}" = "0" ]; then
  exit 0
fi

# The value of a JSON string field (first occurrence), with \" \\ \/ unescaped and \n \t \r as
# line breaks or spaces (portable sed: GNU and BSD). Enough for a text match; not a JSON parser.
field() {
  printf '%s' "$input" | tr '\n' ' ' |
    sed -nE "s/^.*\"$1\"[[:space:]]*:[[:space:]]*\"(([^\"\\\\]|\\\\.)*)\".*$/\\1/p" |
    sed -e 's/\\[nr]/\
/g' -e 's/\\t/ /g; s/\\"/"/g; s/\\\//\//g; s/\\\\/\\/g'
}

tool=$(field tool_name)

# A file tool: only the path counts.
policy_file_re='(abox|ABOX_HOME[^[:space:]"]*)/(config/)?policy\.yaml'
case "$tool" in
  Edit | MultiEdit | Write | NotebookEdit)
    path=$(field file_path)
    [ -n "$path" ] || path=$(field notebook_path)
    if printf '%s' "$path" | grep -Eq "$policy_file_re"; then
      what="changing the abox policy file"
    else
      exit 0
    fi
    ;;
  Bash) ;;
  *) exit 0 ;;
esac

if [ -z "${what:-}" ]; then
  # One command per line: split at ; & | and line breaks, so `^` is the start of a command.
  cmds=$(field command | tr ';&|' '\n\n\n')

  # `abox` in command position: after optional VAR=value, sudo/env/npx/exec/..., and a path.
  pre='^[[:space:]]*[({`]*[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=)?(\$\([[:space:]]*)?([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*((sudo|env|exec|command|nohup|time|npx|bunx|pnpm|yarn|npm[[:space:]]+exec|pnpm[[:space:]]+exec|-[^[:space:]]*)[[:space:]]+)*([^[:space:]]*/)?abox[[:space:]]([^[:space:]]*[[:space:]]+)*'
  end='([^[:alnum:]_-]|$)'
  approvals_re="${pre}approvals[[:space:]]+(approve|deny)${end}"
  policy_re="${pre}policy[[:space:]]+edit${end}"
  network_re="${pre}network[[:space:]]+allow${end}"
  token_re="${pre}token[[:space:]]+(create|revoke)${end}"
  secret_re="${pre}secret[[:space:]]+(set|rm|remove)${end}"
  host_re="${pre}host[[:space:]]+(add|set|rm|trust|forget-key|import-ssh-config)${end}"
  yes_re="${pre}(create|run|agent)[[:space:]](.*[[:space:]])?(--yes|-[[:alpha:]]*y[[:alpha:]]*)([[:space:]]|$)"
  # what follows ` -- ` is the command for the sandbox, not an option of abox
  cmds_opts=$(printf '%s\n' "$cmds" | sed -E 's/[[:space:]]--([[:space:]].*)?$//')
  # a Bash command that writes the policy file (reading it is fine)
  write_re="(>[[:space:]]*[^[:space:]]*|(^|[[:space:]])(tee|cp|mv|rm|ln|install|truncate|dd|sed|perl|python3?|node|vi|vim|nvim|nano|emacs|ed|chmod|chown)[[:space:]].*)${policy_file_re}"

  what=""
  if printf '%s\n' "$cmds" | grep -Eq "$approvals_re"; then
    what="deciding on an approval"
  elif printf '%s\n' "$cmds" | grep -Eq "$policy_re"; then
    what="editing the abox policy"
  elif printf '%s\n' "$cmds" | grep -Eq "$network_re"; then
    what="allowing network destinations"
  elif printf '%s\n' "$cmds" | grep -Eq "$token_re"; then
    what="creating or revoking an MCP token"
  elif printf '%s\n' "$cmds" | grep -Eq "$secret_re"; then
    what="changing a secret"
  elif printf '%s\n' "$cmds" | grep -Eq "$host_re"; then
    what="changing abox hosts or their keys"
  elif printf '%s\n' "$cmds_opts" | grep -Eq "$yes_re"; then
    what="confirming the risks of a sandbox with --yes"
  elif printf '%s\n' "$cmds" | grep -Eq "$write_re"; then
    what="changing the abox policy file"
  fi
fi

if [ -z "$what" ]; then
  exit 0
fi

reason="abox: $what is for the human, not for an agent. Use the abox MCP tools (access_request for more access) and ask the human to decide in a terminal or in the abox app."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
exit 0
