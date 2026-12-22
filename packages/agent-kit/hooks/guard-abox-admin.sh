#!/bin/sh
# abox agent-kit: PreToolUse hook (matcher: Bash|Monitor|Edit|MultiEdit|Write|
# NotebookEdit).
#
# Refuses tool calls of the agent that would decide or widen what the agent itself may do:
#   - abox approvals approve|deny        (decisions on its own requests)
#   - abox policy edit                    (the policy of all agents)
#   - abox network allow                  (destinations for a sandbox, or with --permanent the policy)
#   - abox token create|revoke            (MCP tokens, that is, agent identities)
#   - abox secret set|rm|remove           (secrets in the keyring)
#   - abox host add|set|rm|remove|trust|forget-key|import-ssh-config (where sandboxes run, keys)
#   - abox create|run|agent|apply|setup|extend|template|exec|process ... --yes|-y (risks confirmed
#     on the human's behalf)
#   - writing abox's policy.yaml (Bash commands other than readers; Edit/Write of the file)
# These are the human's. abox itself treats every CLI call as the human, so without this hook an
# agent with a Bash tool could run them as if it were you.
#
# Only the command of Bash (and Monitor) and the path of a file tool are looked at. In the command,
# text in quotes that contains a space and the text of here-documents are data, not commands: a
# commit message or a PR body that mentions these commands is fine. What a shell is given to run
# (a here-document or here-string for sh, bash, ..., `sh -c '...'`, eval, echo ... | sh) is commands,
# though, and so are command substitutions ($(...), `...`), also inside double quotes and
# here-documents. Reading the policy file is fine. A command the guard cannot take apart (nested too
# deeply, or awk failed) is refused.
#
# This is an EXTRA HURDLE, NOT A SECURITY BOUNDARY: it works on the text of the command and is
# bypassed by anything that hides the words (a script file, an alias, a variable, a pattern, another
# binary or language). An agent that can run arbitrary commands as your user is not contained by abox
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
        gsub(/\\t/, "\t", s)
        gsub(/\\u0009/, "\t", s)
        gsub(/\\u0020/, " ", s)
        gsub(/\\u[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]/, "\002", s)
        gsub(/\\[rbf]/, "\002", s)
        gsub(/\\/, "", s)
        gsub(/\001/, "\\", s)
        printf "%s", s
      }'
}

# awk functions shared by the parser and the checks: which word of a simple command is the command.
# The words are A[1..n], as written.
awk_lib='
  # (without the test, some awks look for the slash from every position of a long word)
  function base(w) { if (index(w, "/")) sub(/^.*\//, "", w); return w }
  # does this option of a wrapper take the next word as its value?
  function takes(b, o) {
    if (b == "sudo" || b == "doas") return o ~ /^(-[A-Za-z]*[uUghpCrtTDR]|--(user|group|host|prompt|chdir|chroot|role|type|other-user|close-from|command-timeout))$/
    if (b == "env") return o ~ /^(-[uCS]|--(unset|chdir))$/
    if (b == "timeout") return o ~ /^(-[ks]|--(kill-after|signal))$/
    if (b == "nice") return o ~ /^(-n|--adjustment)$/
    if (b == "ionice") return o ~ /^(-[cnp]|--(class|classdata))$/
    if (b == "stdbuf") return o ~ /^(-[ioe]|--(input|output|error))$/
    if (b == "xargs") return o ~ /^(-[InLPsdEa]|--(max-args|max-procs|delimiter|arg-file|max-lines|max-chars))$/
    if (b == "flock") return o ~ /^(-[wE]|--(timeout|wait|conflict-exit-code))$/
    if (b == "time") return o ~ /^(-[of]|--(output|format))$/
    if (b == "exec") return o ~ /^-[cl]*a$/
    return 0
  }
  # index of the command word in A[from..to], after assignments, shell keywords, wrappers and
  # the options of these; 0 if there is none
  function cmdat(from, to,    k, b, o) {
    k = from
    while (k <= to) {
      if (A[k] ~ /^[A-Za-z_][A-Za-z0-9_]*(\[[^]]*\])?[+]?=/) { k++; continue }
      b = tolower(base(A[k]))
      if (b !~ /^(do|then|else|elif|if|while|until|!|[{]|time|builtin|command|nohup|setsid|exec|coproc|sudo|doas|env|timeout|nice|ionice|stdbuf|xargs|flock|unbuffer|caffeinate)$/) return k
      k++
      while (k <= to && A[k] ~ /^-./) {
        o = A[k++]
        if (o == "--") break
        if (takes(b, o)) k++
      }
      if (b == "timeout" || b == "flock") k++
    }
    return 0
  }
'

# Turns a shell command into one simple command per line, as the shell would run them: line
# continuations joined, comments dropped, quotes and backslashes removed, quoted text with white
# space replaced by `_` (it is an argument, not a command name), and every command substitution
# ($(...) and `...`, also inside double quotes and unquoted here-documents), process substitution
# and arithmetic put on a line of its own. Separators: ; & | ( ) and line breaks.
# Text that a shell runs is taken apart as well: what eval, `sh -c` and `echo ... | sh` get, and
# here-documents and here-strings that a shell reads. Other here-document bodies are dropped.
# A line starts with \005 and its nesting level; a redirection is the word \004> (writes) or \004<
# followed by the file. White space in the quoted script of sed or awk is \006.
# The last line is \003END; before it, \003DEEP means the command was nested too deeply and
# \003OPEN that a quote, a here-document or a substitution did not end.
shell_commands() {
  LC_ALL=C awk "$awk_lib"'BEGIN { RS = "\001" }
    { s = s $0 }
    # Linear in the length of the command: text is copied in runs, never one character at a time
    # onto a growing string, and never by taking the rest of the input (awks differ in what that
    # costs). Nesting is limited, so that no awk runs out of stack.
    # white space in quoted text: part of the word (cut() decides what becomes of it)
    function enc(t) { gsub(/[ \t]/, "\006", t); gsub(/\n/, "\007", t); return t }
    function dec(t) { gsub(/\006/, " ", t); gsub(/\007/, "\n", t); return t }
    # text that a shell runs: taken apart after the command itself
    function enq(t) {
      qsize += length(t)
      if (gen >= 32 || qn >= 20000 || qsize > 1048576) { deep = 1; return }
      Q[++qn] = t; QG[qn] = gen + 1
    }
    function isshell(c) { return c ~ /^(sh|bash|dash|zsh|ksh|ash|mksh|busybox|fish|su|rbash)$/ }
    # does the command that starts with this text run what it is given?
    function runs(t,    n, k, c) {
      n = split(t, A, " "); k = cmdat(1, n)
      if (!k) return 0
      c = tolower(base(A[k]))
      return isshell(c) || c == "eval"
    }
    # the simple command in cur ends, at the separator sep
    function cut(sep,    m, i, na, nr, w, k, c, hs, t, out, line) {
      if (cur !~ /[^ \t]/) { cur = ""; if (sep != "\n") last = sep; return }
      m = split(cur, T, " "); line = cur; cur = ""
      na = 0; nr = 0; hs = ""
      for (i = 1; i <= m; i++) {
        w = T[i]
        if (w == "\004=") { hs = hs dec(T[++i]) "\n"; continue }
        if (w == "\004>" || w == "\004<") {
          if (i == m) break
          t = T[++i]; gsub(/[\006\007]/, "_", t)
          R[++nr] = w " " t; continue
        }
        A[++na] = w
      }
      k = cmdat(1, na); c = k ? tolower(base(A[k])) : ""
      if (isshell(c) || ((c == "source" || c == ".") && A[k + 1] == "/dev/stdin")) {
        shline = 1
        if (last == "|" && piped != "") enq(piped)
        if (hs != "") enq(hs)
        for (i = k + 1; i < na; i++) if (A[i] ~ /^-[A-Za-z]*c$/) { enq(dec(A[i + 1])); break }
      }
      # the arguments of eval, and what echo hands to the next command of a pipeline
      out = (sep == "|" && last == "|" && c ~ /^(cat|tee)$/) ? piped : ""
      if ((c == "eval" || (sep == "|" && c ~ /^(echo|printf)$/)) && match(line, /(^|[ \t\/])(eval|echo|printf)[ \t]/)) {
        out = substr(line, RSTART + RLENGTH)
        gsub(/\004[<>=] *[^ \t]*/, " ", out)
        out = dec(out)
      }
      if (c == "eval") { enq(out); out = "" }
      piped = out
      # $(which abox) approvals ..., "$ABOX" approvals ...
      if (k && (c == "_" || c ~ /^[$][{]?abox/) && A[k + 1] ~ /^(-.*|approvals|policy|network|token|secret|host|create|run|agent|apply|setup|extend|template|exec|process)$/) A[k] = "abox"
      printf "\005%d", lev
      for (i = 1; i <= na; i++) {
        w = A[i]
        if (w ~ /[\006\007]/) {
          if (w ~ /^[\/~$.].*policy\.ya?ml$/) gsub(/[\006\007]/, "_", w)
          else if (c ~ /^(g?sed|[gmn]?awk)$/) gsub(/\007/, "\006", w)
          else w = "_"
        }
        printf " %s", w
      }
      for (i = 1; i <= nr; i++) printf " %s", R[i]
      printf "\n"
      last = sep
    }
    # position of the next ch at or after p (n + 1 if none)
    function upto(p, ch) {
      while (p <= n && substr(s, p, 1) != ch) p++
      if (p > n) open = 1
      return p
    }
    # a command substitution or arithmetic starting at p; returns the position after it
    function subst(p, endch,    saved, sline, slast, spiped, slev, sctx) {
      if (++sd > 32) { deep = 1; return n + 1 }
      saved = cur; sline = shline; slast = last; spiped = piped; slev = lev; sctx = ctx
      # what a shell or eval gets as an argument is commands: bash -c "$(cat <<EOF ...)"
      if (!ctx && runs(substr(saved, 1, 1000))) ctx = 1
      cur = ""; shline = 0; last = ""; piped = ""; lev++
      p = scan(p, endch)
      cut("")
      cur = saved
      shline = sline; last = slast; piped = spiped; lev = slev; ctx = sctx
      sd--
      return p
    }
    # `...` starting at p (after the backquote): one level of backslashes goes, then it is a command
    function backquoted(p,    q, t) {
      q = p
      while (p <= n) {
        c0 = substr(s, p, 1)
        if (c0 == "\\") { p += 2; continue }
        if (c0 == "`") break
        p++
      }
      if (p > n) open = 1
      t = substr(s, q, p - q)
      gsub(/\\\\/, "\001", t); gsub(/\\`/, "`", t); gsub(/\\[$]/, "$", t); gsub(/\001/, "\\", t)
      enq(t)
      return p + 1
    }
    # \047 ... \047 with backslash escapes, as in $\047...\047 (from p, after the quote)
    function ansi(p,    t, q, c) {
      t = ""
      while (p <= n) {
        q = p
        while (p <= n) { c = substr(s, p, 1); if (c == "\\" || c == "\047") break; p++ }
        if (p > q) t = t substr(s, q, p - q)
        if (p > n) { open = 1; break }
        if (c == "\047") { p++; break }
        c = substr(s, p + 1, 1); p += 2
        t = t (c == "n" ? "\n" : (c == "t" ? "\t" : c))
      }
      qtext = t
      return p
    }
    # ${...} from p (after the brace); dq: inside double quotes, where a single quote is text
    function brace(p, dq,    t, q, c, e) {
      if (++sd > 32) { deep = 1; return n + 1 }
      t = "${"
      while (p <= n) {
        q = p
        while (p <= n) { c = substr(s, p, 1); if (index("\\\047\"$`}", c)) break; p++ }
        if (p > q) t = t substr(s, q, p - q)
        if (p > n) break
        if (c == "}") break
        if (c == "\\") { t = t substr(s, p + 1, 1); p += 2; continue }
        if (c == "\047" && !dq) { e = upto(p + 1, "\047"); t = t substr(s, p + 1, e - p - 1); p = e + 1; continue }
        if (c == "\"") { p = quoted(p + 1, "\""); t = t qtext; continue }
        if (c == "$" || c == "`") { p = dollar(p, dq); t = t qtext; continue }
        t = t c; p++
      }
      if (p > n) open = 1
      sd--
      qtext = t "}"
      return p + 1
    }
    # what starts with the $ or ` at p; its replacement text goes to qtext
    function dollar(p, dq,    d) {
      if (substr(s, p, 1) == "`") { p = backquoted(p + 1); qtext = "_"; return p }
      d = substr(s, p + 1, 1)
      if (d == "(") {
        if (substr(s, p + 2, 1) == "(") p = subst(p + 3, "))"); else p = subst(p + 2, ")")
        qtext = "_"
        return p
      }
      if (d == "[") { p = subst(p + 2, "]"); qtext = "_"; return p }
      if (d == "{") return brace(p + 2, dq)
      if (!dq && d == "\047") return ansi(p + 2)
      if (!dq && d == "\"") return quoted(p + 2, "\"")
      qtext = "$"
      return p + 1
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
        if (p > n) { if (endch == "\"") open = 1; break }
        if (c == endch) { p++; break }
        if (c == "\\") {
          c = substr(s, p + 1, 1)
          if (c == "\n") { p += 2; continue }
          if (endch == "\"" && c != "$" && c != "`" && c != "\"" && c != "\\") t = t "\\"
          t = t c; p += 2; continue
        }
        p = dollar(p, 1); t = t qtext
      }
      qtext = t
      return p
    }
    # here-documents announced on the line that just ended, starting at p
    function heredocs(p,    k, e, cmp, sh, q, ends) {
      # a here-document that a shell reads is commands, quoted delimiter or not
      sh = shline || ctx || last == "|"
      for (k = 1; k <= hn; k++) {
        q = p; ends = 0
        while (p <= n) {
          e = p
          while (e <= n && substr(s, e, 1) != "\n") e++
          cmp = substr(s, p, e - p)
          if (hstrip[k]) sub(/^\t+/, "", cmp)
          if (cmp == hdelim[k]) { ends = 1; break }
          if (sh || hsh[k] || hquoted[k]) p = e + 1
          else p = quoted(p, "\n")
        }
        if (!ends) open = 1
        if (sh || hsh[k]) {
          cmp = substr(s, q, p - q)
          if (hstrip[k]) { sub(/^\t+/, "", cmp); gsub(/\n\t+/, "\n", cmp) }
          enq(cmp)
        }
        if (ends) p = e + 1
      }
      hn = 0
      return p
    }
    # a here-document operator at p; returns the position after its delimiter
    function heredoc(p,    t, c, e) {
      p += 2; hn++; hstrip[hn] = 0; hquoted[hn] = 0
      # for a group or loop, which may well run what it reads
      hsh[hn] = (cur ~ /^[ \t]*([}]|done|fi|esac)([ \t]|$)/) || (last == ")" && cur !~ /[^ \t]/)
      if (substr(s, p, 1) == "-") { hstrip[hn] = 1; p++ }
      while (substr(s, p, 1) == " " || substr(s, p, 1) == "\t") p++
      t = ""
      while (p <= n) {
        c = substr(s, p, 1)
        if (c ~ /[ \t\n;&|()<>]/) break
        if (c == "\047" || c == "\"") {
          hquoted[hn] = 1
          e = upto(p + 1, c)
          t = t substr(s, p + 1, e - p - 1)
          p = e + 1; continue
        }
        if (c == "\\") { hquoted[hn] = 1; t = t substr(s, p + 1, 1); p += 2; continue }
        t = t c; p++
      }
      hdelim[hn] = t
      return p
    }
    # in [[ ... ]]?
    function inbrackets(    t) { t = substr(cur, 1, 200); return index(t, "[[") && t ~ /(^|[ \t])\[\[[ \t]/ }
    # a redirection at p (its first > or <): put into cur as a word of its own
    function redirection(p,    c, d, t, k) {
      c = substr(s, p, 1); d = substr(s, p + 1, 1)
      # the file descriptor before it: 2>, {fd}>
      t = substr(cur, length(cur) > 20 ? length(cur) - 19 : 1)
      if (index("0123456789}", substr(t, length(t))) && match(t, /(^|[ \t])([0-9]+|[{][A-Za-z_]+[}])$/)) cur = substr(cur, 1, length(cur) - RLENGTH) " "
      if (d == "(") { p = subst(p + 2, ")"); cur = cur "_"; return p }
      if (c == "<" && d == "<") { cur = cur " \004= "; return p + 3 }
      if (d == "&") {
        k = p + 2
        while (substr(s, k, 1) ~ /^[0-9-]$/) k++
        if (k > p + 2 && (k > n || substr(s, k, 1) ~ /[ \t\n;&|()<>]/)) { cur = cur " "; return k }
        cur = cur " \004" c " "
        return p + 2
      }
      if (c == "<" && d == ">") c = ">"
      cur = cur " \004" c " "
      return p + ((d == ">" || (d == "|" && c == ">")) ? 2 : 1)
    }
    # commands from p until endch (")", "))" or "]"; "" for the whole text)
    function scan(p, endch,    c, d, depth, e, t, q, atword, arith, cases) {
      depth = 0; atword = 1; cases = 0; arith = endch == "))" || endch == "]"
      while (p <= n) {
        q = p
        while (p <= n) {
          c = substr(s, p, 1)
          if (index("\\\047\"$`#<>\n;&|()]", c)) break
          p++
        }
        if (p > q) {
          t = substr(s, q, p - q)
          cur = cur t
          d = substr(t, length(t), 1)
          atword = (d == " " || d == "\t")
        }
        if (p > n) break
        if (endch == ")" && c == ")" && depth == 0) {
          # the pattern of a case has a ) too
          if (cur ~ /(^|[ \t])case[ \t].*[ \t]in([ \t]|$)/) cases++
          else if (cases && cur ~ /(^|[ \t])esac[ \t]*$/) cases--
          if (!cases) { cut(")"); return p + 1 }
        }
        if (endch == "))" && c == ")" && depth == 0 && substr(s, p + 1, 1) == ")") { cut(")"); return p + 2 }
        if (endch == "]" && c == "]") { cut(")"); return p + 1 }
        if (c == "\\") {
          d = substr(s, p + 1, 1); p += 2
          if (d != "\n") { cur = cur enc(d); atword = 0 }
          continue
        }
        if (c == "\047") {
          e = upto(p + 1, "\047")
          cur = cur enc(substr(s, p + 1, e - p - 1))
          p = e + 1; atword = 0; continue
        }
        if (c == "\"") { p = quoted(p + 1, "\""); cur = cur enc(qtext); atword = 0; continue }
        if (c == "$" || c == "`") { p = dollar(p, 0); cur = cur enc(qtext); atword = 0; continue }
        if (c == "(" && atword && !arith && substr(s, p + 1, 1) == "(") { cut("("); p = subst(p + 2, "))"); continue }
        if (c == "#" && atword && !arith) {
          # in [[ ... ]] it is text
          if (!inbrackets()) { while (p <= n && substr(s, p, 1) != "\n") p++; continue }
        }
        if ((c == "<" || c == ">") && !arith && !inbrackets()) {
          if (c == "<" && substr(s, p + 1, 1) == "<" && substr(s, p + 2, 1) != "<") {
            # a[1<<2]=3 is arithmetic
            t = substr(cur, length(cur) > 200 ? length(cur) - 199 : 1)
            if (t !~ /(^|[ \t])[A-Za-z_][A-Za-z0-9_]*\[[^] \t]*$/) { p = heredoc(p); cur = cur " "; atword = 1; continue }
            cur = cur "<<"; p += 2; atword = 0; continue
          }
          p = redirection(p); atword = 1; continue
        }
        if (c == "&" && !arith && substr(s, p + 1, 1) == ">") { cur = cur " "; p = redirection(p + 1); atword = 1; continue }
        if (c == "\n") {
          if (endch == ")" && depth == 0 && cur ~ /(^|[ \t])case[ \t].*[ \t]in[ \t]*$/) cases++
          cut("\n"); p++
          if (hn > 0) p = heredocs(p)
          shline = 0
          atword = 1; continue
        }
        if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
          d = c
          if (c == "|" && substr(s, p + 1, 1) == "&") p++
          if ((c == "|" || c == "&") && substr(s, p + 1, 1) == c) { d = c c; p++ }
          cut(d)
          if (c == "(") { depth++; lev++ }
          if (c == ")" && depth > 0) { depth--; lev-- }
          p++; atword = 1; continue
        }
        # "#", "<" or "]" that start or end nothing
        cur = cur c; p++; atword = 0
      }
      if (endch != "") open = 1
      return p
    }
    function whole(t, l) {
      s = t; n = length(s); cur = ""; hn = 0; sd = 0; lev = l; shline = 0; last = ""; piped = ""; ctx = 0
      scan(1, "")
      if (hn > 0) open = 1
      cut("")
    }
    END {
      whole(s, 0)
      for (qi = 1; qi <= qn && !deep; qi++) { gen = QG[qi]; whole(Q[qi], 50); delete Q[qi] }
      if (deep) print "\003DEEP"
      if (open) print "\003OPEN"
      print "\003END"
    }'
}

# The same for a command that shell_commands does not take apart (very long: some awks need time
# quadratic in the length for that) or did not get to the end of a quote in. Here-document bodies
# are left out (unless a shell reads them, they hold a command substitution, or their last line is
# missing), line continuations joined, quotes and backslashes dropped, then every line is split at
# the separators: stricter than taking the command apart (a comment or a quoted text counts), but
# linear.
coarse_commands() {
  LC_ALL=C awk '
    BEGIN {
      q = "\047"
      op = "<<-?[ \t]*(\"[^\"]*\"|" q "[^" q "]*" q "|[^ \t;&|()<>\"" q "]+)"
      shre = "(^|[ \t;&|(`/])(sh|bash|dash|zsh|ksh|ash|mksh|busybox|fish|su)([ \t<;&|)]|$)|/dev/stdin|[|][ \t]*$"
    }
    {
      L[NR] = $0; at[$0] = NR
      if (substr($0, 1, 1) == "\t") { t = $0; sub(/^\t+/, "", t); tabbed[t] = NR }
    }
    END {
      for (i = 1; i <= NR; i++) {
        l = L[i]
        nd = 0
        if (index(l, "<<") && l !~ shre) {
          t = l
          gsub(/<<</, " ", t)
          while (match(t, op)) {
            d = substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH)
            strip = d ~ /^<<-/
            sub(/^<<-?[ \t]*/, "", d)
            data = d ~ /^["\047\\]/
            gsub(/["\047\\]/, "", d)
            if (at[d] > i || (strip && tabbed[d] > i)) { D[++nd] = d; DS[nd] = strip; DD[nd] = data }
          }
        }
        emit(l)
        for (k = 1; k <= nd; k++) {
          for (j = i + 1; j <= NR; j++) {
            l = L[j]
            if (l == D[k]) break
            if (DS[k]) { t = l; sub(/^\t+/, "", t); if (t == D[k]) break }
          }
          if (j > NR) break
          if (!DD[k]) for (i++; i < j; i++) if (L[i] ~ /[$][(]|`/) emit(L[i])
          i = j
        }
      }
    }
    # a line continuation: the next line goes on the same output line
    function emit(l) { if (substr(l, length(l)) == "\\") printf "%s", substr(l, 1, length(l) - 1); else print l }' |
    tr -d "\"'\\\\" | tr '\t' ' ' |
    sed -E "s/[0-9]*[<>]&[0-9-]+/ /g; s/(^| )[0-9]+([<>])/ \\2/g; s/<<<?-?/ /g; s/&?>[>|&]?/ ${mark4}> /g; s/</ ${mark4}< /g" |
    tr ';&|()`' '\n\n\n\n\n\n'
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

# Reads simple commands (one per line, see shell_commands) and prints what the first one that is
# the human's would do; nothing if there is none.
refused() {
  POLICY_RE="$policy_file_re" LC_ALL=C awk "$awk_lib"'
    # --- the policy file and its directory ---
    # the configuration directory (or, after a cd there, the current one)
    # (every other word is told by a plain search: some awks take long for a regular expression)
    function isdir(w) {
      w = tolower(w)
      if (!cdabox && !cdcfg && !index(w, "abox")) return 0
      return w ~ dirre || (cdabox && w ~ /^(\.|(\.\/)?config)?\/?$/ && w != "") || (cdcfg && w ~ /^(\.\/)?abox(\/config)?\/?$/)
    }
    # the policy file, also under a pattern that may match it
    function isp(w) {
      w = tolower(w)
      if (!cdabox && !index(w, "abox")) return 0
      return w ~ re || w ~ globre || (cdabox && w ~ /^(\.\/)?(config\/)?(policy\.ya?ml$|p?[^\/]*[*?{[])/)
    }
    # ~/.config itself
    function iscfg(w) { return tolower(w) ~ /(^|\/)(\.config|[$][{]?xdg_config_home[^\/]*)\/?$/ }
    # an option with its value attached: only the value
    function val(w) { if (w ~ /^--[a-z-]+=/) sub(/^[^=]*=/, "", w); else if (w ~ /^-[A-Za-z][\/~$.]/) w = substr(w, 3); return w }
    function anyp(i, n) { for (; i <= n; i++) if (isp(A[i])) return 1; return 0 }
    function anydir(i, n) { for (; i <= n; i++) if (isdir(A[i]) || (substr(A[i], 1, 1) == "-" && isdir(val(A[i])))) return 1; return 0 }
    # does an option of a copying command take the next word?
    function optval(c, o) {
      if (c == "install") return o ~ /^(-[mogS]|--(mode|owner|group|suffix))$/
      if (c == "rsync") return o ~ /^(-[efTBM]|--(rsh|exclude|include|filter|files-from|exclude-from|include-from|temp-dir|backup-dir|suffix|chmod|chown|log-file))$/
      if (c == "scp") return o ~ /^-[iPoFclSJ]$/
      return o ~ /^(-S|--suffix)$/
    }
    # does the simple command A[i..n] write the policy file?
    function writes(i, n,    k, c, j, w, o, to, nops, src, from, ex, into, sub1) {
      k = cmdat(i, n)
      if (!k) return 0
      c = tolower(base(A[k]))
      if (c == "ln") return anydir(k + 1, n) || anyp(k + 1, n)
      if (c ~ /^(cp|mv|install|rsync|scp|rclone)$/) {
        to = ""; nops = 0; src = 0; from = 0; ex = 0; into = ""
        for (j = k + 1; j <= n; j++) {
          o = A[j]
          if (o == "--") continue
          if (c != "rsync" && c != "scp" && c != "rclone") {
            if (o ~ /^-[A-Za-z]*t$/ || o == "--target-directory") { into = A[++j]; continue }
            if (o ~ /^--target-directory=/) { into = val(o); continue }
            if (o ~ /^-[A-Za-z]*t[\/~$.]/) { into = o; sub(/^-[A-Za-z]*t/, "", into); continue }
          }
          if (o ~ /^-./) { if (o == "--remove-source-files") ex = 1; if (optval(c, o)) j++; continue }
          if (nops) { if (base(to) == "abox" || to ~ /(^|\/)abox\/$/) src = 1; if (isp(to) || isdir(to)) from = 1 }
          to = o; nops++
        }
        if (into != "") { if (nops) { if (base(to) == "abox") src = 1; if (isp(to) || isdir(to)) from = 1 }; to = into; nops++ }
        if ((c == "mv" || ex) && from) return 1
        return nops > 1 && (isdir(to) || isp(to) || (iscfg(to) && src))
      }
      if (c ~ /^(rm|rmdir|unlink|shred|trash|trash-put|truncate)$/) return anyp(k + 1, n) || anydir(k + 1, n)
      if (c ~ /^(tar|bsdtar|unzip|cpio)$/) {
        # extracting (not packing) into the directory
        ex = c == "unzip" || c == "cpio" || A[k + 1] ~ /^-?[A-Za-z]*x/; into = cdabox
        for (j = k + 1; j <= n; j++) {
          o = A[j]
          if (o ~ /^(-[A-Za-z]*x[A-Za-z]*|--extract|--get)$/) ex = 1
          if (o ~ /^(-[A-Za-z]*C|--directory|-d)$/) into = isdir(A[j + 1])
          if (o ~ /^--directory=/ || o ~ /^-C./) into = isdir(val(o))
        }
        return (ex && into) || anyp(k + 1, n)
      }
      if (c ~ /^(wget|curl|aria2c)$/) return anyp(k + 1, n) || anydir(k + 1, n)
      if (c == "git") {
        into = cdabox; sub1 = ""
        for (j = k + 1; j <= n; j++) {
          if (A[j] == "-C") { into = isdir(A[++j]); continue }
          if (A[j] == "-c" || A[j] ~ /^--(git-dir|work-tree|namespace)$/) { j++; continue }
          if (A[j] ~ /^-/) continue
          sub1 = A[j]; break
        }
        if (sub1 !~ /^(checkout|restore|reset|apply|am|pull|merge|rebase|stash|switch|clean|mv|rm|revert|cherry-pick|clone|init|worktree)$/) return 0
        return into || anyp(j + 1, n) || anydir(j + 1, n)
      }
      if (c == "find") {
        from = anyp(k + 1, n) || anydir(k + 1, n)
        for (j = k + 1; j <= n; j++) {
          if (from && A[j] == "-delete") return 1
          if (A[j] ~ /^-fprint/ && isp(A[j + 1])) return 1
          if (A[j] ~ /^-(exec|execdir|ok|okdir)$/) {
            for (o = j + 1; o <= n && A[o] != ";" && A[o] != "+"; o++) if (from && A[o] ~ /[{][}]/) A[o] = "~/.config/abox/policy.yaml"
            if (writes(j + 1, o - 1)) return 1
            j = o
          }
        }
        return 0
      }
      if (c == "abox") {
        for (j = k + 1; j <= n && A[j] ~ /^-/; j++);
        if (A[j] == "policy") { for (j++; j <= n && A[j] ~ /^-/; j++); if (A[j] ~ /^(show|validate)$/) return 0 }
      }
      if (!anyp(k + 1, n)) return 0
      if (c ~ /^(cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|diff|cmp|comm|wc|bat|batcat|file|stat|ls|eza|exa|tree|du|sha1sum|sha224sum|sha256sum|sha384sum|sha512sum|shasum|md5sum|md5|b2sum|cksum|od|hexdump|strings|open|xdg-open|code|test|\[|\[\[|jq|nl|tac|realpath|readlink|echo|printf|basename|dirname|for|case|cut|tr|column|yamllint|export|local|declare|typeset|readonly|return)$/) return 0
      if (c == "sort") { for (j = k + 1; j <= n; j++) if (A[j] ~ /^(-[A-Za-z]*o|--output)/) return 1; return 0 }
      if (c == "xxd") {
        # xxd in out
        nops = 0
        for (j = k + 1; j <= n; j++) { if (A[j] ~ /^-(c|cols|g|l|len|s|seek|o|n|R)$/) j++; else if (A[j] !~ /^-/) { nops++; w = A[j] } }
        return nops > 1 && isp(w)
      }
      if (c == "dd") { for (j = k + 1; j <= n; j++) if (A[j] ~ /^of=/ && isp(A[j])) return 1; return 0 }
      if (c ~ /^(g?sed|yq|perl|ruby|[gmn]?awk)$/) {
        for (j = k + 1; j <= n; j++) {
          w = A[j]
          if (c ~ /awk$/) {
            if (w == "-i" && A[j + 1] ~ /^inplace/) return 1
            if (w ~ />/ && isp(w)) return 1
          } else {
            if (w ~ /^--in-?place/) return 1
            if (c == "yq" ? w ~ /^-[a-zA-Z]*i/ : (c == "ruby" || c == "perl" ? w ~ /^-[a-zA-Z0-9]*i/ : w ~ /^-[nrsuzE]*i/)) return 1
            # the w command of a sed script
            if (c ~ /sed$/ && isp(w) && (w ~ /\006/ || w ~ /^[0-9$w,]/) && tolower(w) ~ /w\006*[^\006]*policy\.ya?ml/) return 1
          }
        }
        return 0
      }
      return 1
    }
    BEGIN {
      re = ENVIRON["POLICY_RE"]
      dir = "(\\.config/abox|abox_home(:[^}[:space:]]*)?[}]?|xdg_config_home[^[:space:]]*/abox)"
      dirre = dir "(/config)?/?$"
      globre = dir "/(config/)?(p[^/[:space:]]*)?[*?{[][^/[:space:]]*$"
      human("approvals", "approve deny", "deciding on an approval")
      human("policy", "edit", "editing the abox policy")
      human("network", "allow", "allowing network destinations")
      human("token", "create revoke", "creating or revoking an MCP token")
      human("secret", "set rm remove", "changing a secret")
      human("host", "add set rm remove trust forget-key import-ssh-config", "changing abox hosts or their keys")
      split("create run agent apply setup extend template exec process", y, " ")
      for (i in y) yes[y[i]] = 1
    }
    function human(group, verbs, t,    v, i) { what[group] = t; split(verbs, v, " "); for (i in v) verb[group " " v[i]] = 1 }
    function found(t) { print t; exit }
    {
      # nothing here to look at: the common case
      low = tolower($0)
      if (!cdabox && !cdcfg && !index(low, "abox") && !index(low, "cd") && !index(low, "pushd")) next
      lev = 0; f = 1; na = 0; nr = 0
      if ($1 ~ /^\005/) { lev = substr($1, 2) + 0; f = 2 }
      for (i = f; i <= NF; i++) {
        if ($i == "\004<") { i++; continue }
        if ($i == "\004>") { R[++nr] = $(++i); continue }
        A[++na] = $i
      }
      # a cd ends with the subshell it is in
      if (lev < cdlev) { cdabox = 0; cdcfg = 0; cdlev = 0 }

      # --- the admin commands: abox anywhere (npx abox, xargs abox, sudo -u joe abox) ---
      seen = 0; opts = 0; group = ""; sub1 = ""; xargs = 0
      for (i = 1; i <= na; i++) {
        w = tolower(A[i]); b = base(w)
        if (b == "xargs") xargs = 1
        if (b == "abox") {
          seen = 1; group = ""; sub1 = ""
          # npm --prefix ~/src/abox run build -y: a directory
          opts = !(i > 1 && A[i - 1] ~ /^(-C|--prefix|--dir|--cwd|--directory|--git-dir|--work-tree|-w)$/)
          continue
        }
        if (!seen) continue
        # what follows -- is the command for the sandbox, not an option of abox
        if (w == "--") { opts = 0; continue }
        if (substr(w, 1, 1) == "-") {
          if (opts && sub1 != "" && w ~ /^(--yes|-[a-z]*y[a-z]*)$/) found("confirming the risks or changes with --yes")
          continue
        }
        if (group != "" && (group " " w) in verb) found(what[group])
        group = (w in what) ? w : ""
        if (w in yes) sub1 = w
      }
      k = cmdat(1, na); c = k ? tolower(base(A[k])) : ""
      if (xargs && c == "abox" && (k == na || group != "")) found("running abox with arguments the guard cannot see")

      # --- writing the policy file ---
      # A command that names the policy file and is not a reader writes it (or may). A `cd` into
      # the configuration directory of abox makes a bare policy.yaml that file. A link to the
      # directory is refused too: through it the file has another name. So is a copy, move,
      # install, download or extraction into the directory itself, by name or as `.` after a `cd`.
      for (i = 1; i <= nr; i++) if (isp(R[i])) found("changing the abox policy file")
      if (c == "cd" || c == "pushd") {
        for (k++; k <= na && A[k] ~ /^-./; k++);
        w = k <= na ? tolower(A[k]) : "~"
        if (isdir(w)) { cdabox = 1; cdcfg = 0; cdlev = lev }
        else if (iscfg(w) || (cdabox && w ~ /^\.\.\/?$/)) { cdabox = 0; cdcfg = 1; cdlev = lev }
        # (a cd in a subshell or substitution does not move the shell around it)
        else if (lev <= cdlev && (w !~ /^_$|[$]/ || w ~ /^[$][{]?home/)) { cdabox = 0; cdcfg = 0; cdlev = 0 }
        next
      }
      if (writes(1, na)) found("changing the abox policy file")
    }'
}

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
  Bash | Monitor)
    command=$(field command)
    mark=$(printf '\003')
    mark4=$(printf '\004')
    parsed=""
    unparsed=""
    coarse=1
    # Every rule needs the word abox (quotes, backslashes and line breaks may be in it): without it
    # there is nothing to take apart.
    if ! printf '%s' "$command" | tr -d "\"'\\\\\n" | grep -iq abox; then
      exit 0
    fi
    if [ "${#command}" -le 65536 ]; then
      parsed=$(printf '%s' "$command" | shell_commands)
      case "$parsed" in
        *"${mark}DEEP"*) unparsed="nested too deeply" ;;
        # a quote or a substitution that does not end: the guard may have read the command
        # differently from the shell, so it is checked both ways
        *"${mark}OPEN"*"${mark}END") ;;
        *"${mark}END") coarse="" ;;
        *) unparsed="awk failed" ;;
      esac
    fi
    if [ -n "$unparsed" ]; then
      what="running a command the guard could not check ($unparsed)"
    else
      what=$({
        printf '%s\n' "$parsed" | grep -v "$mark"
        [ -z "$coarse" ] || printf '%s\n' "$command" | coarse_commands
      } | tr '\t' ' ' | normalize_paths | refused)
    fi
    ;;
esac

if [ -z "$what" ]; then
  exit 0
fi

reason="abox: $what is for the human, not for an agent. Use the abox MCP tools (access_request for more access) and ask the human to decide in a terminal or in the abox app."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
exit 0
