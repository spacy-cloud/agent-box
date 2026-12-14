#!/bin/sh
# abox agent-kit: PreToolUse hook (matcher: Bash|Edit|MultiEdit|Write|NotebookEdit).
#
# Refuses tool calls of the agent that would decide or widen what the agent itself may do:
#   - abox approvals approve|deny        (decisions on its own requests)
#   - abox policy edit                    (the policy of all agents)
#   - abox network allow                  (destinations for a sandbox, or with --permanent the policy)
#   - abox token create|revoke            (MCP tokens, that is, agent identities)
#   - abox secret set|rm|remove           (secrets in the keyring)
#   - abox host add|set|rm|remove|trust|forget-key|import-ssh-config (where sandboxes run, keys)
#   - abox create|run|agent|apply|setup ... --yes|-y (risks confirmed on the human's behalf)
#   - writing abox's policy.yaml (Bash commands other than readers; Edit/Write of the file)
# These are the human's. abox itself treats every CLI call as the human, so without this hook an
# agent with a Bash tool could run them as if it were you.
#
# Only the Bash command and the path of a file tool are looked at. In the command, text in quotes
# that contains a space and the text of here-documents are data, not commands: a commit message or
# a PR body that mentions these commands is fine. A here-document on a line that runs a shell
# (sh, bash, ...) is commands, though, and command substitutions ($(...), `...`) count as commands
# wherever they are, also inside double quotes and here-documents. Reading the policy file is fine.
# A command the guard cannot take apart (nested too deeply, or awk failed) is refused.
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
        # a line break and the blanks separate words; other control characters are part of a word
        # for the shell (\002 stands for them)
        gsub(/\\\\/, "\001", s)
        gsub(/\\n/, "\n", s)
        gsub(/\\u000[aA]/, "\n", s)
        gsub(/\\t/, " ", s)
        gsub(/\\u00(09|20)/, " ", s)
        gsub(/\\u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/, "\002", s)
        gsub(/\\[rbf]/, "\002", s)
        gsub(/\\/, "", s)
        gsub(/\001/, "\\", s)
        printf "%s", s
      }'
}

# Turns a shell command into one simple command per line, as the shell would run them:
# line continuations joined, comments dropped, quotes and backslashes removed, quoted text with
# white space replaced by `_` (it is an argument, not a command name), here-document bodies
# dropped unless the line that announces them runs a shell, and every command substitution
# ($(...) and `...`, also inside double quotes and unquoted here-documents) and arithmetic
# ($((...)), ((...))) put on a line of its own. Separators: ; & | ( ) and line breaks.
# The last line is \003END; \003DEEP before it means the command was nested too deeply.
shell_commands() {
  LC_ALL=C awk 'BEGIN { RS = "\001" }
    { s = s $0 }
    # Linear in the length of the command: text is copied in runs, never one character at a time
    # onto a growing string, and never by taking the rest of the input (awks differ in what that
    # costs). Nesting is limited, so that no awk runs out of stack.
    # quoted text: data, unless it is what eval runs
    function word(t) {
      # (only the start of the command is looked at: cur can be long)
      w0 = substr(cur, 1, 16); sub(/^[[:space:]]+/, "", w0)
      if (w0 ~ /^eval[[:space:]]/) { print t; return " _ " }
      if (t ~ /[[:space:]]/) return " _ "
      return t
    }
    function cut() { if (cur ~ /[^[:space:]]/) print cur; cur = "" }
    # position of the next ch at or after p (n + 1 if none)
    function upto(p, ch) { while (p <= n && substr(s, p, 1) != ch) p++; return p }
    # a command substitution or arithmetic starting at p; returns the position after it
    function subst(p, endch,    saved) {
      if (++sd > 32) { deep = 1; return n + 1 }
      saved = cur; cur = ""
      p = scan(p, endch)
      cut()
      cur = saved "_"
      sd--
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
        if (c == "$" && substr(s, p + 1, 2) == "((") { p = subst(p + 3, "))"); t = t "_"; continue }
        if (c == "$" && substr(s, p + 1, 1) == "(") { p = subst(p + 2, ")"); t = t "_"; continue }
        if (c == "`") { p = subst(p + 1, "`"); t = t "_"; continue }
        t = t c; p++
      }
      qtext = t
      return p
    }
    # here-documents announced on the line that just ended (its text: line), starting at p
    function heredocs(p, line,    k, e, cmp, sh) {
      # a here-document that a shell reads is commands, quoted delimiter or not
      sh = line ~ /(^|[[:space:];&|(`\/])(sh|bash|dash|zsh|ksh|ash|mksh|busybox)([[:space:]<;&|)]|$)/
      for (k = 1; k <= hn; k++) {
        while (p <= n) {
          e = upto(p, "\n")
          cmp = substr(s, p, e - p)
          if (hstrip[k]) sub(/^\t+/, "", cmp)
          if (cmp == hdelim[k]) { p = e + 1; break }
          if (sh) { inhd++; p = scan(p, "\n"); inhd-- }
          else if (hquoted[k]) p = e + 1
          else p = quoted(p, "\n")
        }
      }
      hn = 0
      return p
    }
    # commands from p until endch (")", "))", "`" or "\n"; "" for the whole text)
    function scan(p, endch,    c, d, depth, e, t, q, atword, line) {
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
        if (endch == "))" && c == ")" && depth == 0 && substr(s, p + 1, 1) == ")") { cut(); return p + 2 }
        if (endch == "\n" && c == "\n") { cut(); return p + 1 }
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
        if (c == "$" && substr(s, p + 1, 2) == "((") { p = subst(p + 3, "))"); atword = 0; continue }
        if (c == "$" && substr(s, p + 1, 1) == "(") { p = subst(p + 2, ")"); atword = 0; continue }
        if (c == "`") { p = subst(p + 1, "`"); atword = 0; continue }
        if (c == "(" && atword && substr(s, p + 1, 1) == "(") { cut(); p = subst(p + 2, "))"); cut(); continue }
        if (c == "#" && atword) { p = upto(p, "\n"); continue }
        if (c == "<" && substr(s, p + 1, 1) == "<" && substr(s, p + 2, 1) != "<" && endch != "))" && !inhd) {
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
          line = substr(s, lstart, p - lstart)
          cut(); p++
          if (hn > 0) p = heredocs(p, line)
          lstart = p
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
      n = length(s); cur = ""; hn = 0; sd = 0; inhd = 0; lstart = 1
      scan(1, "")
      cut()
      if (deep) print "\003DEEP"
      print "\003END"
    }'
}

# Makes paths comparable: // and /./ and dir/../ collapse (case is ignored by the callers).
# Words are joined by one space. Linear: every word is split once and printed piece by piece.
normalize_paths() {
  LC_ALL=C awk '{
    for (i = 1; i <= NF; i++) {
      if (i > 1) printf " "
      w = $i
      if (w !~ /\/(\/|\.\/|\.\.(\/|$)|\.$)/) { printf "%s", w; continue }
      m = split(w, seg, "/"); top = 0
      for (k = 1; k <= m; k++) {
        if (seg[k] == "" || seg[k] == ".") continue
        if (seg[k] == ".." && top > 0 && st[top] != "..") { top--; continue }
        st[++top] = seg[k]
      }
      if (substr(w, 1, 1) == "/") printf "/"
      else if (top == 0) printf "."
      for (k = 1; k <= top; k++) printf "%s%s", (k > 1 ? "/" : ""), st[k]
      if (top > 0 && substr(w, length(w), 1) == "/") printf "/"
    }
    printf "\n"
  }'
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
    mark=$(printf '\003')
    if [ "${#command}" -le 65536 ]; then
      parsed=$(printf '%s' "$command" | shell_commands)
      case "$parsed" in
        *"${mark}DEEP${mark}END" | *"${mark}DEEP
${mark}END") unparsed="nested too deeply" ;;
        *"${mark}END") unparsed="" ;;
        *) unparsed="awk failed" ;;
      esac
      cmds=$(printf '%s\n' "$parsed" | grep -v "$mark" | tr '\t' ' ' | normalize_paths)
    else
      # Very long commands (a file written through a here-document, say) are not taken apart:
      # some awks need time quadratic in the length for that. Here-document bodies are left out
      # line by line (unless a shell reads them or they hold a command substitution), line
      # continuations joined and quotes and backslashes dropped, then every line is checked:
      # stricter than taking the command apart (a comment or a quoted text counts), but linear.
      unparsed=""
      cmds=$(printf '%s\n' "$command" | LC_ALL=C awk '
        BEGIN {
          q = "\047"
          op = "<<-?[[:space:]]*[\"" q "]?[A-Za-z_][A-Za-z0-9_]*[\"" q "]?"
          shre = "(^|[[:space:];&|(`/])(sh|bash|dash|zsh|ksh|ash|mksh|busybox)([[:space:]<;&|)]|$)"
        }
        {
          if (skip != "") {
            l = $0
            if (strip) sub(/^\t+/, "", l)
            if (l == skip) { skip = ""; next }
            if ($0 !~ /\$\(|`/) next
          } else if (match($0, op) && $0 !~ shre) {
            d = substr($0, RSTART, RLENGTH)
            strip = d ~ /^<<-/
            sub(/^<<-?[[:space:]]*/, "", d)
            gsub("[\"" q "]", "", d)
            skip = d
          }
          # a line continuation: the next line goes on the same output line
          if (sub(/\\$/, "")) printf "%s", $0
          else print
        }' | tr -d "\"'\\\\" | tr '\t;&|()`' ' \n\n\n\n\n\n' | normalize_paths)
    fi
    abox='(^|[[:space:]/])abox[[:space:]]+([^[:space:]]+[[:space:]]+)*'
    end='([^[:alnum:]_-]|$)'
    # what follows ` -- ` is the command for the sandbox, not an option of abox
    cmds_opts=$(printf '%s\n' "$cmds" | sed -E 's/[[:space:]]--([[:space:]].*)?$//')
    if [ -n "$unparsed" ]; then
      what="running a command the guard could not check ($unparsed)"
    elif printf '%s\n' "$cmds" | grep -Eiq "${abox}approvals[[:space:]]+(approve|deny)${end}"; then
      what="deciding on an approval"
    elif printf '%s\n' "$cmds" | grep -Eiq "${abox}policy[[:space:]]+edit${end}"; then
      what="editing the abox policy"
    elif printf '%s\n' "$cmds" | grep -Eiq "${abox}network[[:space:]]+allow${end}"; then
      what="allowing network destinations"
    elif printf '%s\n' "$cmds" | grep -Eiq "${abox}token[[:space:]]+(create|revoke)${end}"; then
      what="creating or revoking an MCP token"
    elif printf '%s\n' "$cmds" | grep -Eiq "${abox}secret[[:space:]]+(set|rm|remove)${end}"; then
      what="changing a secret"
    elif printf '%s\n' "$cmds" |
      grep -Eiq "${abox}host[[:space:]]+(add|set|rm|remove|trust|forget-key|import-ssh-config)${end}"; then
      what="changing abox hosts or their keys"
    elif printf '%s\n' "$cmds_opts" |
      grep -Eiq "${abox}(create|run|agent|apply|setup)([[:space:]].*)?[[:space:]](--yes|-[[:alpha:]]*y[[:alpha:]]*)([[:space:]]|$)"; then
      what="confirming the risks or changes with --yes"
    else
      # A command that names the policy file and is not a reader writes it (or may). A `cd` into
      # abox's configuration directory makes a bare policy.yaml that file. A link to the
      # directory is refused too: through it the file has another name. So is a copy, move,
      # install or extraction into the directory itself, by name or as `.` after a `cd` there.
      writes=$(printf '%s\n' "$cmds" | POLICY_RE="$policy_file_re" awk '
        function base(w) { sub(/.*\//, "", w); return w }
        # the configuration directory (or, after a cd there, the current one)
        function isdir(w) {
          w = tolower(w)
          return w ~ dirre || (cdabox && w ~ /^\.\/?$/) || (cdcfg && w ~ /^abox(\/config)?\/?$/)
        }
        BEGIN {
          re = ENVIRON["POLICY_RE"]
          dirre = "(\\.config\\/abox|abox_home[^[:space:]]*)(\\/config)?\\/?$"
        }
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
          if ((cmd == "cd" || cmd == "pushd") && first) {
            w = tolower($(first + 1))
            if (isdir(w)) cdabox = 1
            cdcfg = w ~ /(^|\/)\.config\/?$/
          }
          if (cmd == "ln") {
            for (k = first + 1; k <= NF; k++) if (isdir($k)) { print "w"; exit }
          }
          if (cmd ~ /^(cp|mv|install|rsync|scp|rclone)$/ && NF > first + 1) {
            if (isdir($NF)) { print "w"; exit }
            for (k = first + 1; k < NF; k++) {
              w = tolower($k)
              if ((w == "-t" || w == "--target-directory") && isdir($(k + 1))) { print "w"; exit }
              if (w ~ /^--target-directory=/ && isdir(substr($k, 20))) { print "w"; exit }
            }
          }
          if (cmd ~ /^(tar|bsdtar|unzip|cpio)$/) {
            # extracting (not packing) into the directory
            ex = cmd == "unzip" || cmd == "cpio" || tolower($(first + 1)) ~ /^-?[a-z]*x/ || line ~ /(^|[[:space:]])(-[a-z]*x[a-z]*|--extract|--get)([[:space:]]|$)/
            into = cdabox
            for (k = first + 1; k < NF; k++) {
              w = tolower($k)
              if (w == "-c" || w == "--directory" || w == "-d") into = isdir($(k + 1))
            }
            for (k = first + 1; k <= NF; k++) if (tolower($k) ~ /^--directory=/ && isdir(substr($k, 13))) into = 1
            if (ex && into) { print "w"; exit }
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
