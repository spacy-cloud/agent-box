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
#   - abox create|run|agent|apply|setup ... --yes|-y (risks confirmed on the human's behalf)
#   - writing abox's policy.yaml (Bash commands other than readers; Edit/Write of the file)
# These are the human's. abox itself treats every CLI call as the human, so without this hook an
# agent with a Bash tool could run them as if it were you.
#
# Only the Bash command and the path of a file tool are looked at. In the command, text in quotes
# that contains a space and the text of here-documents are data, not commands: a commit message or
# a PR body that mentions these commands is fine. Command substitutions ($(...), `...`) count as
# commands wherever they are, also inside double quotes and here-documents. Reading the policy file
# is fine.
#
# This is an EXTRA HURDLE, NOT A SECURITY BOUNDARY: it works on the text of the command and is
# bypassed by anything that hides the words (a script file, an alias, a variable, `sh -c '...'`,
# another binary). An agent that can run arbitrary commands as your user is not contained by abox
# at all; see docs/security.md.
# On by default; ABOX_HOOK_GUARD=0 in the environment Claude Code runs in turns it off.
# Portable: POSIX sh, sed, grep -E and awk (GNU, BSD and BusyBox).

input=$(cat 2>/dev/null) || input=""

if [ "${ABOX_HOOK_GUARD:-1}" = "0" ]; then
  exit 0
fi

# The value of a JSON string field (first occurrence), decoded. Enough for a text match; not a
# JSON parser.
field() {
  printf '%s' "$input" | tr '\n' ' ' |
    sed -nE "s/^.*\"$1\"[[:space:]]*:[[:space:]]*\"(([^\"\\\\]|\\\\.)*)\".*$/\\1/p" |
    LC_ALL=C awk 'BEGIN { RS = "\001" }
      { s = s $0 }
      END {
        # linear in the length (gsub), also in awks that copy on every concatenation
        gsub(/\\\\/, "\001", s)
        gsub(/\\[nr]/, "\n", s)
        gsub(/\\u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/, " ", s)
        gsub(/\\[tbf]/, " ", s)
        gsub(/\\/, "", s)
        gsub(/\001/, "\\", s)
        printf "%s", s
      }'
}

# Turns a shell command into one simple command per line, as the shell would run them:
# line continuations joined, comments dropped, quotes and backslashes removed, quoted text with
# white space replaced by `_` (it is an argument, not a command name), here-document bodies
# dropped, and every command substitution ($(...) and `...`, also inside double quotes and
# unquoted here-documents) put on a line of its own. Separators: ; & | ( ) and line breaks.
shell_commands() {
  LC_ALL=C awk 'BEGIN { RS = "\001" }
    { s = s $0 }
    # Linear in the length of the command: text is copied in runs, never one character at a time
    # onto a growing string, and never by taking the rest of the input (awks differ in what that
    # costs).
    function word(t) { if (t ~ /[[:space:]]/) return " _ "; return t }
    function cut() { if (cur ~ /[^[:space:]]/) print cur; cur = "" }
    # position of the next ch at or after p (n + 1 if none)
    function upto(p, ch) { while (p <= n && substr(s, p, 1) != ch) p++; return p }
    # a command substitution starting at p (after "$(" or "`"); returns the position after it
    function subst(p, endch,    saved) {
      saved = cur; cur = ""
      p = scan(p, endch)
      cut()
      cur = saved "_"
      return p
    }
    # double-quoted text (endch "\"") or one unquoted here-document line (endch "\n")
    function quoted(p, endch,    c, t, q) {
      t = ""
      while (p <= n) {
        q = p
        while (p <= n) {
          c = substr(s, p, 1)
          if (c == endch || c == "\\" || c == "$" || c == "`") break
          p++
        }
        if (p > q) t = t substr(s, q, p - q)
        if (p > n) break
        if (c == endch) { p++; break }
        if (c == "\\") {
          c = substr(s, p + 1, 1)
          if (c == "\n") { p += 2; continue }
          if (endch == "\"" && c != "$" && c != "`" && c != "\"" && c != "\\") t = t "\\"
          t = t c; p += 2; continue
        }
        if (c == "$" && substr(s, p + 1, 1) == "(") { p = subst(p + 2, ")"); t = t "_"; continue }
        if (c == "`") { p = subst(p + 1, "`"); t = t "_"; continue }
        t = t c; p++
      }
      qtext = t
      return p
    }
    # here-documents announced on the line that just ended, starting at p
    function heredocs(p,    k, e, cmp) {
      for (k = 1; k <= hn; k++) {
        while (p <= n) {
          e = upto(p, "\n")
          cmp = substr(s, p, e - p)
          if (hstrip[k]) sub(/^\t+/, "", cmp)
          if (cmp == hdelim[k]) { p = e + 1; break }
          if (hquoted[k]) p = e + 1
          else p = quoted(p, "\n")
        }
      }
      hn = 0
      return p
    }
    # commands from p until endch (")" or "`"; "" for the whole text)
    function scan(p, endch,    c, d, depth, e, t, q, atword) {
      depth = 0; atword = 1
      while (p <= n) {
        q = p
        while (p <= n) {
          c = substr(s, p, 1)
          if (index("\\\047\"$`#<\n;&|()", c)) break
          p++
        }
        if (p > q) {
          cur = cur substr(s, q, p - q)
          d = substr(s, p - 1, 1)
          atword = (d == " " || d == "\t")
        }
        if (p > n) break
        if (endch == "`" && c == "`") return p + 1
        if (endch == ")" && c == ")" && depth == 0) { cut(); return p + 1 }
        if (c == "\\") {
          d = substr(s, p + 1, 1)
          if (d != "\n") cur = cur d
          p += 2; atword = 0; continue
        }
        if (c == "\047") {
          e = upto(p + 1, "\047")
          cur = cur word(substr(s, p + 1, e - p - 1))
          p = e + 1; atword = 0; continue
        }
        if (c == "\"") { p = quoted(p + 1, "\""); cur = cur word(qtext); atword = 0; continue }
        if (c == "$" && substr(s, p + 1, 1) == "(") { p = subst(p + 2, ")"); atword = 0; continue }
        if (c == "`") { p = subst(p + 1, "`"); atword = 0; continue }
        if (c == "#" && atword) { p = upto(p, "\n"); continue }
        if (c == "<" && substr(s, p + 1, 1) == "<" && substr(s, p + 2, 1) != "<") {
          p += 2; hn++; hstrip[hn] = 0; hquoted[hn] = 0
          if (substr(s, p, 1) == "-") { hstrip[hn] = 1; p++ }
          while (substr(s, p, 1) == " " || substr(s, p, 1) == "\t") p++
          t = ""
          while (p <= n) {
            c = substr(s, p, 1)
            if (c ~ /[[:space:];&|()<>]/) break
            if (c == "\047" || c == "\"") {
              hquoted[hn] = 1
              e = upto(p + 1, c)
              t = t substr(s, p + 1, e - p - 1)
              p = e + 1; continue
            }
            if (c == "\\") { hquoted[hn] = 1; t = t substr(s, p + 1, 1); p += 2; continue }
            t = t c; p++
          }
          hdelim[hn] = t; cur = cur " _ "; atword = 1; continue
        }
        if (c == "\n") {
          cut(); p++
          if (hn > 0) p = heredocs(p)
          atword = 1; continue
        }
        if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
          if (c == "(") depth++
          if (c == ")" && depth > 0) depth--
          cut(); p++; atword = 1; continue
        }
        # "$", "#" or "<" that start nothing
        cur = cur c; p++; atword = 0
      }
      return p
    }
    END {
      n = length(s); cur = ""; hn = 0
      scan(1, "")
      cut()
    }'
}

# Makes paths comparable: // and /./ and dir/../ collapse, case is ignored by the callers.
normalize_paths() {
  sed -e 's#//*#/#g' -e ':a' -e 's#/\./#/#g' -e 'ta' -e ':b' -e 's#/[^/[:space:]]*[^./[:space:]][^/[:space:]]*/\.\./#/#' -e 'tb'
}

policy_file_re='(abox|abox_home[^[:space:]"]*)/(config/)?policy\.ya?ml'

tool=$(field tool_name)
what=""

case "$tool" in
  Edit | MultiEdit | Write | NotebookEdit)
    # A file tool: only the path counts.
    path=$(field file_path)
    [ -n "$path" ] || path=$(field notebook_path)
    if printf '%s\n' "$path" | normalize_paths | grep -Eiq "$policy_file_re"; then
      what="changing the abox policy file"
    fi
    ;;
  Bash)
    command=$(field command)
    if [ "${#command}" -le 65536 ]; then
      cmds=$(printf '%s' "$command" | shell_commands | tr '\t' ' ' | normalize_paths)
    else
      # Very long commands (a file written through a here-document, say) are not taken apart:
      # some awks need time quadratic in the length for that. Their lines are checked as they
      # are, which is stricter (quoted text counts too) but stays linear.
      cmds=$(printf '%s\n' "$command" | tr '\t;&|()`' ' \n\n\n\n\n\n' | normalize_paths)
    fi
    abox='(^|[[:space:]/])abox[[:space:]]+([^[:space:]]+[[:space:]]+)*'
    end='([^[:alnum:]_-]|$)'
    # what follows ` -- ` is the command for the sandbox, not an option of abox
    cmds_opts=$(printf '%s\n' "$cmds" | sed -E 's/[[:space:]]--([[:space:]].*)?$//')
    if printf '%s\n' "$cmds" | grep -Eq "${abox}approvals[[:space:]]+(approve|deny)${end}"; then
      what="deciding on an approval"
    elif printf '%s\n' "$cmds" | grep -Eq "${abox}policy[[:space:]]+edit${end}"; then
      what="editing the abox policy"
    elif printf '%s\n' "$cmds" | grep -Eq "${abox}network[[:space:]]+allow${end}"; then
      what="allowing network destinations"
    elif printf '%s\n' "$cmds" | grep -Eq "${abox}token[[:space:]]+(create|revoke)${end}"; then
      what="creating or revoking an MCP token"
    elif printf '%s\n' "$cmds" | grep -Eq "${abox}secret[[:space:]]+(set|rm|remove)${end}"; then
      what="changing a secret"
    elif printf '%s\n' "$cmds" |
      grep -Eq "${abox}host[[:space:]]+(add|set|rm|trust|forget-key|import-ssh-config)${end}"; then
      what="changing abox hosts or their keys"
    elif printf '%s\n' "$cmds_opts" |
      grep -Eq "${abox}(create|run|agent|apply|setup)([[:space:]].*)?[[:space:]](--yes|-[[:alpha:]]*y[[:alpha:]]*)([[:space:]]|$)"; then
      what="confirming the risks or changes with --yes"
    else
      # A command that names the policy file and is not a reader writes it (or may). A `cd` into
      # abox's configuration directory makes a bare policy.yaml that file. A link to the
      # directory is refused too: through it the file has another name.
      writes=$(printf '%s\n' "$cmds" | POLICY_RE="$policy_file_re" awk '
        function base(w) { sub(/.*\//, "", w); return w }
        BEGIN { re = ENVIRON["POLICY_RE"] }
        {
          line = tolower($0)
          if (cdabox) bare = line ~ /(^|[[:space:]>\/])policy\.ya?ml([[:space:]]|$)/; else bare = 0
          # the command: the first word after wrappers, options, assignments and counts
          cmd = ""; first = 0
          for (k = 1; k <= NF; k++) {
            w = tolower($k)
            if (w ~ /^(sudo|doas|env|exec|command|builtin|nohup|time|timeout|nice|ionice|stdbuf|xargs|do|then|else|elif|if|while|until|!|\{|\})$/) continue
            if (w ~ /^-/ || w ~ /^[a-z_][a-z0-9_]*=/ || w ~ /^[0-9.]+[smhd]?$/) continue
            cmd = base(w); first = k; break
          }
          if ((cmd == "cd" || cmd == "pushd") && first && tolower($(first + 1)) ~ /(\.config\/abox|abox_home[^[:space:]]*)(\/config)?\/?$/) cdabox = 1
          if (cmd == "ln") {
            for (k = first + 1; k <= NF; k++) if (tolower($k) ~ /(\.config\/abox|abox_home[^[:space:]]*)(\/config)?\/?$/) { print "w"; exit }
          }
          if (line !~ re && !bare) next
          if (line ~ ">[[:space:]]*[^[:space:]]*" re || (bare && line ~ />[[:space:]]*policy\.ya?ml/)) { print "w"; exit }
          if (cmd ~ /^(cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|diff|cmp|wc|bat|file|stat|ls|sha1sum|sha256sum|md5sum|b2sum|cksum|od|xxd|hexdump|strings|open|xdg-open|code)$/) next
          if (cmd ~ /^(sed|yq|perl|ruby)$/) { if (line !~ /(^|[[:space:]])(-[a-z]*i[^[:space:]]*|--in-?place[^[:space:]]*)([[:space:]]|$)/) next }
          if (cmd ~ /^(cp|rsync|scp|install)$/) { if (tolower($NF) !~ re && !(bare && tolower($NF) ~ /policy\.ya?ml$/)) next }
          print "w"; exit
        }')
      if [ -n "$writes" ]; then
        what="changing the abox policy file"
      fi
    fi
    ;;
esac

if [ -z "$what" ]; then
  exit 0
fi

reason="abox: $what is for the human, not for an agent. Use the abox MCP tools (access_request for more access) and ask the human to decide in a terminal or in the abox app."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
exit 0
