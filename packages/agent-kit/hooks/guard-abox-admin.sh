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
# (a here-document or here-string for sh, bash, ..., `sh -c '...'`, eval, echo ... | sh, a script
# written by the same command) is commands, though, and so are command substitutions ($(...),
# `...`), also inside double quotes and here-documents. Reading the policy file is fine; a variable,
# a loop, xargs or $(realpath ...) that stands for it is followed within the command. A command the guard cannot take apart (nested too
# deeply, or awk failed) is refused.
#
# This is an EXTRA HURDLE, NOT A SECURITY BOUNDARY: it works on the text of the command and is
# bypassed by anything that hides the words (a script file, an alias, a variable set elsewhere, a
# pattern, another binary or language). An agent that can run arbitrary commands as your user is not contained by abox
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
      # function f { ...; coproc NAME { ...
      if ((b == "function" || b == "coproc") && k + 2 <= to && A[k + 2] == "{") { k += 3; continue }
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
# A line starts with \005 and its nesting level (then | if it reads from a pipe); a line with only
# the level says that a subshell ended. A redirection is the word \004> (writes) or \004<
# followed by the file. White space in the quoted script of sed or awk is \006.
# The last line is \003END; before it, \003DEEP means the command was nested too deeply and
# \003OPEN that a quote, a here-document or a substitution did not end.
shell_commands() {
  LC_ALL=C awk "$awk_lib"'BEGIN { RS = "\001" }
    { s = s $0 }
    # Text is copied in runs, never one character at a time onto a growing string, and never by
    # taking the rest of the input (awks differ in what that costs): linear in the length of the
    # command, but for long here-documents in BWK awk. Nesting is limited, so that no awk runs out of stack.
    # white space in quoted text: part of the word (cut() decides what becomes of it)
    function enc(t) { gsub(/[ \t]/, "\006", t); gsub(/\n/, "\007", t); return t }
    function dec(t) { gsub(/\006/, " ", t); gsub(/\007/, "\n", t); return t }
    # text that a shell runs: taken apart after the command itself. The line \005+N marks where it
    # was found, \005=N where its commands start.
    function enq(t,    a) {
      qsize += length(t)
      if (gen >= 32 || qn >= 20000 || qsize > 1048576) { deep = 1; return }
      # a script that calls itself, also through another one, is not taken apart again
      for (a = gen ? qi : 0; a; a = QP[a]) if (Q[a] == t) return
      Q[++qn] = t; QG[qn] = gen + 1; QP[qn] = gen ? qi : 0
      printf "\005+%d\n", qn
    }
    function isshell(c) { return c ~ /^(sh|bash|dash|zsh|ksh|ash|mksh|busybox|fish|su|rbash|at|batch|[$]0|[$][{]?(shell|bash)([:-].*)?)[}]?$/ }
    # the shell that the command A[k..n] starts, itself or through another program (mise exec --
    # bash, find -exec sh); 0 if none
    function shellat(k, n,    j, c) {
      c = tolower(base(A[k]))
      if (isshell(c)) return (c != "busybox" || isshell(tolower(A[k + 1]))) ? k : 0
      if (c ~ /^(mise|rtx|asdf|nix|nix-shell|direnv|systemd-run|strace|ltrace|script|ssh|chronic|uv|poetry|pipenv|dotenv|op|doppler|infisical|watch|parallel|firejail|bwrap|runuser|setpriv|chrt|taskset|numactl|prlimit|unshare|nsenter|ts|tini|find|fd|entr|setarch|proot|fakeroot|dbus-run-session|xvfb-run|gosu|su-exec|tmux|screen)$/)
        for (j = k + 1; j <= n; j++) if (isshell(tolower(base(A[j])))) return j
      return 0
    }
    # what the shell A[j] runs: "c" the argument of -c (its index goes to carg), "s" what it reads,
    # "f" a script file
    function shellkind(j, n,    c, i, w) {
      c = tolower(base(A[j]))
      if (c == "busybox") j++
      if (c == "at" || c == "batch") return "s"
      for (i = j + 1; i <= n; i++) {
        w = A[i]
        if (w == "-n") return "f"
        if (w ~ /^-[A-Za-z]*c[A-Za-z]*$/) {
          for (i++; i <= n && A[i] ~ /^[-+]/; i++) if (A[i] ~ /^[-+][A-Za-z]*[oO]$/) i++
          carg = i
          return "c"
        }
        if (c == "su") continue
        if (w ~ /^-[A-Za-z]*s[A-Za-z]*$/ || w == "-" || w == "_" || w ~ /^\/(dev\/stdin|dev\/fd\/|proc\/self\/fd\/)/) return "s"
        if (w ~ /^([-+][A-Za-z]*[oO]|--rcfile|--init-file)$/) { i++; continue }
        if (w ~ /^[-+]/) continue
        # one that this very command writes: what it writes is commands
        return (file(w) in W) ? "w" : "f"
      }
      return "s"
    }
    # does the command that starts with this text run what it is given?
    function runs(t) { if (t != rtext) { rtext = t; rval = runs1(t) } return rval }
    function runs1(t,    m, n, i, k, c, r) {
      split("", SA); for (i in A) SA[i] = A[i]
      r = runs2(t)
      split("", A); for (i in SA) A[i] = SA[i]
      return r
    }
    function runs2(t,    m, n, i, k, c) {
      m = split(t, T, " "); n = 0
      for (i = 1; i <= m; i++) if (T[i] == "\004>" || T[i] == "\004<") i++; else if (T[i] != "\004=") A[++n] = T[i]
      k = cmdat(1, n)
      if (!k) return 0
      c = tolower(base(A[k]))
      if (c == "eval" || c == "trap" || ((c == "source" || c == ".") && k == n)) return 1
      k = shellat(k, n)
      return k && shellkind(k, n) != "f"
    }
    # `ssh host`, `sudo -s`: a shell that reads its input, without its name
    function bareshell(k, n, c,    j, w) {
      if (!k) {
        w = 0
        for (j = 1; j <= n; j++) { if (tolower(base(A[j])) ~ /^(sudo|doas)$/) w = 1; else if (w && A[j] ~ /^(-[A-Za-z]*[si][A-Za-z]*|--(shell|login))$/) return 1 }
        return 0
      }
      if (c != "ssh") return 0
      w = 0
      for (j = k + 1; j <= n; j++) {
        if (A[j] ~ /^-[A-Za-z]*[bcDEeFIiJLlmOopQRSWw]$/) j++
        else if (A[j] !~ /^-/) w++
      }
      return w == 1
    }
    # the name of a script, without what stands for the current directory
    function file(w) { while (sub(/^([$][{]?PWD[}]?|_|[.])\/+/, "", w)); return w }
    # remembered text, of limited size (files that are joined over and over would grow without end)
    function keep(t) { if (length(t) > 262144) { deep = 1; return "" } return t }
    # the command writes to (or, in a group, ends writing to) the file w
    function written(w, out, c,    j) {
      w = file(w)
      if (!(w in W)) W[w] = ""
      if (out != "") W[w] = keep(W[w] "\n" out)
      for (j = hfrom + 1; j <= hn; j++) HT[j] = w
      if (c ~ /^([}]|done|fi|esac)$/ || c == "") WA[w] = 1
    }
    # the script w runs: what was written to it, also in here-documents still to come
    function ran(w,    j) {
      w = file(w); enq(W[w]); WR[w] = 1
      if (w in WA) saidall()
    }
    function saidall(    i) { for (i = 1; i <= nsaid; i++) enq(SAID[i]); nsaid = 0 }
    # the simple command in cur ends, at the separator sep
    function cut(sep,    m, i, na, nr, w, k, c, hs, t, out, line, j, kind, reads) {
      if (cur !~ /[^ \t]/) {
        # ( ... ) | sh
        if (sep == "|" && last == ")") gpipe = 1
        cur = ""; tosh = 0; if (sep != "\n") last = sep
        return
      }
      m = split(cur, T, " "); line = cur; cur = ""
      na = 0; nr = 0; hs = ""
      for (i = 1; i <= m; i++) {
        w = T[i]
        if (w == "\004=") { hs = hs dec(T[++i]) "\n"; continue }
        if (w == "\004>" || w == "\004<") {
          if (i == m) break
          t = T[++i]; gsub(/[\006\007]/, "_", t)
          if (w == "\004<" && (file(t) in W)) hs = keep(hs W[file(t)] "\n")
          R[++nr] = w " " t; continue
        }
        A[++na] = w
      }
      if (nr > 200) { deep = 1; return }
      k = cmdat(1, na); c = k ? tolower(base(A[k])) : ""
      # what echo writes
      out = ""
      if (c ~ /^(eval|echo|printf)$/ && match(line, /(^|[ \t\/])(eval|echo|printf)[ \t]/)) {
        out = substr(line, RSTART + RLENGTH)
        gsub(/\004[<>=] *[^ \t]*/, " ", out)
        out = dec(out)
        if (c == "eval") sub(/^[ \t]*--[ \t]/, "", out)
        else { gsub(/\\n/, "\n", out); gsub(/\\t/, "\t", out) }
      }
      # does a shell read what goes into this command?
      kind = ""
      reads = tosh || bareshell(k, na, c) || ((c == "source" || c == ".") && A[k + 1] ~ /^(_|\/dev\/stdin)$/)
      j = k ? shellat(k, na) : 0
      # ssh joins its arguments: the shell there reads them again
      if (c == "ssh") {
        t = ""; m = 0
        for (i = k + 1; i <= na; i++) {
          if (!m && A[i] ~ /^-[A-Za-z]*[bcDEeFIiJLlmOopQRSWw]$/) i++
          else if (m || A[i] !~ /^-/) { if (m++) t = t dec(A[i]) " " }
        }
        if (t ~ /[ \t].*[ \t]/) enq(t)
        if (runs(t)) reads = 1
      }
      if (j) {
        kind = shellkind(j, na)
        if (kind == "c") {
          if (carg <= na) { t = dec(A[carg]); enq(t) } else t = ""
          # (the script may start a shell in turn)
          if (line ~ /xargs/ || t ~ /^_/ || t ~ /(^|[^A-Za-z.\/-])(sh|bash|dash|zsh|ksh|eval|source)([^A-Za-z.-]|$)/) reads = 1
          anysh = 1
        }
        if (kind == "s") reads = 1
      }
      if (kind == "w") { for (i = j + 1; i <= na && !(file(A[i]) in W); i++); if (i <= na) ran(A[i]) }
      else if (k && (file(A[k]) in W)) ran(A[k])
      else if ((c == "source" || c == ".") && (file(A[k + 1]) in W)) ran(A[k + 1])
      for (i = 1; i <= nr; i++) if (R[i] ~ /^\004>/ && (i == 1 || R[i] != R[i - 1])) written(substr(R[i], 4), out, c)
      if (c == "tee") for (i = k + 1; i <= na; i++) if (A[i] !~ /^-/) written(A[i], piped, c)
      hfrom = hn
      # cat script | sh
      if (c == "cat") for (i = k + 1; i <= na; i++) if (file(A[i]) in W) out = keep(out W[file(A[i])] "\n")
      if (k && (c == "-c" || c == "trap")) { for (i = k + 1; i < na && A[i] == "--"; i++); enq(dec(A[i])) }
      # sudo -s -- "command"; alias x="command"
      if (k > 1 && A[k] ~ /\006/) enq(dec(A[k]))
      if (c == "alias") for (i = k + 1; i <= na; i++) if (match(A[i], /^[^=]+=/)) enq(dec(substr(A[i], RLENGTH + 1)))
      if (c == "script") { for (i = k + 1; i < na; i++) if (A[i] ~ /^(-[A-Za-z]*c|--command)$/) { enq(dec(A[i + 1])); break } }
      if (c ~ /^(watch|tmux|screen|parallel|entr)$/) { for (i = k + 1; i <= na; i++) if (i != carg && A[i] ~ /[\006\007]/) enq(dec(A[i])) }
      carg = 0
      if (reads) {
        shline = 1; anysh = 1
        if (last == "|" && piped != "") enq(piped)
        # the group before the pipe: everything said so far
        if (last == "|" && gpipe) saidall()
        if (hs != "") enq(hs)
      }
      if (c == "eval" || c ~ /^[$_]/ || line ~ /xargs/) anysh = 1
      if (out != "" && (c == "eval" || ctx || tosh)) enq(out)
      # eval "$(cat)" <<EOF
      if (c == "eval") { if (out ~ /^[ \t]*_/) { shline = 1; if (hs != "") enq(hs) } out = "" }
      if (out != "") SAID[++nsaid] = out
      if (sep == "|") {
        # a filter hands on what it reads
        if (last == "|" && out == "") out = piped
        if (hs != "" && !reads) out = out "\n" hs
        if (c ~ /^([}]|done|fi|esac)$/) gpipe = 1
        piped = out
      } else { piped = ""; gpipe = 0 }
      tosh = 0
      # $(which abox) approvals ..., "$ABOX" approvals ...
      if (k && (c == "_" || c ~ /^[$][{]?abox/) && A[k + 1] ~ /^(-.*|approvals|policy|network|token|secret|host|create|run|agent|apply|setup|extend|template|exec|process)$/) A[k] = "abox"
      printf "\005%d%s%s", lev, (last == "|" ? "|" : ""), ((last == "|" || sep == "|" || sep == "&" ? "&" : "") (last == "&&" || last == "||" ? "?" : ""))
      for (i = 1; i <= na; i++) {
        w = A[i]
        if (w ~ /[\006\007]/) {
          if (w ~ /^([A-Za-z_][A-Za-z0-9_]*=)?[\/~$.].*policy\.ya?ml$/) gsub(/[\006\007]/, "_", w)
          else if (c ~ /^(g?sed|[gmn]?awk)$/) gsub(/\007/, "\006", w)
          else w = (match(w, /^[A-Za-z_][A-Za-z0-9_]*=/) ? substr(w, 1, RLENGTH) : "") "_"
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
    function subst(p, endch,    saved, sline, slast, spiped, slev, sctx, shb, sgp, stosh, shf) {
      if (++sd > 32) { deep = 1; return n + 1 }
      saved = cur; sline = shline; slast = last; spiped = piped; slev = lev; sctx = ctx; sgp = gpipe; stosh = tosh
      # the here-documents of the line around it start after that line
      shb = hb; hb = hn; shf = hfrom; hfrom = hn
      # what a shell or eval gets as an argument is commands: bash -c "$(cat <<EOF ...)"
      if (!ctx && runs(substr(saved, 1, 1000))) ctx = 1
      cur = ""; shline = 0; last = ""; piped = ""; gpipe = 0; tosh = 0; lev++
      p = scan(p, endch)
      cut("")
      if (hn > hb) { open = 1; hn = hb }
      hb = shb; hfrom = shf; cur = saved
      shline = sline; last = slast; piped = spiped; lev = slev; ctx = sctx; gpipe = sgp; tosh = stosh
      printf "\005%d\n", lev
      sd--
      return p
    }
    # `...` starting at p (after the backquote): one level of backslashes goes, then it is a command
    function backquoted(p,    q, t) {
      q = p
      # nothing in it that is read twice: like $(...)
      while (p <= n && !index("`\\#", substr(s, p, 1))) p++
      if (substr(s, p, 1) == "`") {
        t = substr(s, q, p - q)
        if (gsub(/"/, "", t) % 2 == 0 && gsub(/\047/, "", t) % 2 == 0) return subst(q, "`")
      }
      p = q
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
    # here-documents announced on the line that just ended (hb + 1 to hn), starting at p
    function heredocs(p,    k, e, cmp, sh, q, ends, lo, hi) {
      # a here-document that a shell reads is commands, quoted delimiter or not
      sh = shline || ctx
      # one with a substitution over several lines may announce others meanwhile
      lo = hb; hi = hn; hb = hn
      for (k = lo + 1; k <= hi; k++) {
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
        if (p > q) {
          cmp = substr(s, q, p - q)
          if (hstrip[k]) { sub(/^\t+/, "", cmp); gsub(/\n\t+/, "\n", cmp) }
          if (sh || hsh[k]) enq(cmp)
          else {
            SAID[++nsaid] = cmp
            if (k in HT) { if (HT[k] in WR) enq(cmp); W[HT[k]] = keep(W[HT[k]] "\n" cmp) }
            # cat <<EOF |, with the next command after the text
            if (last == "|") piped = piped "\n" cmp
          }
        }
        if (ends) p = e + 1
        delete HT[k]
      }
      hn = lo; hb = lo; hfrom = lo
      return p
    }
    # a here-document operator at p; returns the position after its delimiter
    function heredoc(p,    t, c, e) {
      if (hn - hb >= 500) { deep = 1; return n + 1 }
      p += 2; hn++; hstrip[hn] = 0; hquoted[hn] = 0
      # for a group or loop: commands if something in it runs what it reads
      hsh[hn] = anysh && ((cur ~ /^[ \t]*([}]|done|fi|esac)([ \t]|$)/) || (last == ")" && cur !~ /[^ \t]/))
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
    function inbrackets(    t) { t = substr(cur, 1, 200); return index(t, "[[") && t ~ /^[ \t]*((if|elif|while|until|then|else|do|time|!|[{])[ \t]+)*\[\[[ \t]/ && cur !~ /[ \t]\]\]([ \t]|$)/ }
    # a redirection at p (its first > or <): put into cur as a word of its own
    function redirection(p,    c, d, t, k) {
      c = substr(s, p, 1); d = substr(s, p + 1, 1)
      # the file descriptor before it: 2>, {fd}>
      t = substr(cur, length(cur) > 20 ? length(cur) - 19 : 1)
      if (index("0123456789}", substr(t, length(t))) && match(t, /(^|[ \t])([0-9]+|[{][A-Za-z_]+[}])$/)) cur = substr(cur, 1, length(cur) - RLENGTH) " "
      if (d == "(") {
        # tee >(sh)
        t = substr(s, p + 2, 200); sub(/[)|;&\n].*$/, "", t)
        t = c == ">" && runs(t)
        p = subst(p + 2, ")"); cur = cur "_"
        if (t) tosh = 1
        return p
      }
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
    # is a pattern of a case (from in or ;; to its parenthesis) expected here?
    function pattern(cb, depth) {
      if (cur ~ /^[ \t]*((if|elif|while|until|then|else|do|time|coproc|!|[{])[ \t]+)*case[ \t].*[ \t]in([ \t]|$)/ && !(ct > cb && CD[ct] == depth && CA[ct])) { CD[++ct] = depth; CA[ct] = 1; return 1 }
      return ct > cb && CD[ct] == depth && CA[ct]
    }
    function scan(p, endch,    c, d, depth, e, t, q, atword, arith, cb) {
      depth = 0; atword = 1; cb = ct; arith = endch == "))" || endch == "]"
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
        if (!arith && index("\n;&|()", c)) {
          if (ct > cb && CD[ct] == depth && cur ~ /^[ \t]*esac([ \t]|$)/) ct--
          # the pattern of a case has a ) too
          else if ((c == ")" || c == "(" || c == "\n") && pattern(cb, depth)) {
            if (c == ")") { cut(")"); CA[ct] = 0 }
            if (c == "\n") { cut("\n"); p++; if (hn > hb) p = heredocs(p); shline = 0 }
            else p++
            atword = 1; continue
          }
          if (c == ";" && ct > cb && CD[ct] == depth && index(";&", substr(s, p + 1, 1)) && p < n) CA[ct] = 1
        }
        if (endch == ")" && c == ")" && depth == 0) { cut(")"); ct = cb; return p + 1 }
        if (endch == "))" && c == ")" && depth == 0 && substr(s, p + 1, 1) == ")") { cut(")"); return p + 2 }
        if (endch == "]" && c == "]") { cut(")"); return p + 1 }
        if (endch == "`" && c == "`") { cut(")"); ct = cb; return p + 1 }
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
            if (t !~ /(^|[ \t])[A-Za-z_][A-Za-z0-9_]*\[[^] \t]*$/) { p = heredoc(p); if (substr(cur, length(cur)) != " ") cur = cur " "; atword = 1; continue }
            cur = cur "<<"; p += 2; atword = 0; continue
          }
          p = redirection(p); atword = 1; continue
        }
        if (c == "&" && !arith && substr(s, p + 1, 1) == ">") { cur = cur " "; p = redirection(p + 1); atword = 1; continue }
        if (c == "\n") {
          cut("\n"); p++
          if (hn > hb) p = heredocs(p)
          shline = 0
          atword = 1; continue
        }
        if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
          d = c
          if (c == "|" && substr(s, p + 1, 1) == "&") p++
          if ((c == "|" || c == "&") && substr(s, p + 1, 1) == c) { d = c c; p++ }
          cut(d)
          if (c == "(") { depth++; lev++ }
          if (c == ")" && depth > 0) { depth--; lev--; printf "\005%d\n", lev }
          p++; atword = 1; continue
        }
        # "#", "<" or "]" that start or end nothing
        cur = cur c; p++; atword = 0
      }
      if (endch != "") open = 1
      ct = cb
      return p
    }
    function whole(t, l) {
      s = t; n = length(s); cur = ""; hn = 0; hb = 0; sd = 0; lev = l; shline = 0; last = ""; piped = ""; ctx = 0
      ct = 0; anysh = 0; nsaid = 0; gpipe = 0; tosh = 0; hfrom = 0
      scan(1, "")
      if (hn > 0) open = 1
      cut("")
    }
    END {
      whole(s, 0)
      for (qi = 1; qi <= qn && !deep; qi++) { gen = QG[qi]; printf "\005=%d\n", qi; whole(Q[qi], 50) }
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
          # (a substitution may go over several lines)
          deep = 0
          if (!DD[k]) for (i++; i < j; i++) if (deep || L[i] ~ /[$][(]|`/) {
            emit(L[i])
            t = L[i]; deep += gsub(/[(]/, "", t) - gsub(/[)]/, "", t)
            if (gsub(/`/, "", t) % 2) deep = deep ? 0 : 1
            if (deep < 0) deep = 0
          }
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
    # a/./b/../c -> a/c
    function norm(w,    m, seg, st, top, k, o) {
      if (w !~ /\/(\/|\.\/|\.\.(\/|$)|\.$)/) return w
      m = split(w, seg, "/"); top = 0
      for (k = 1; k <= m; k++) {
        if (seg[k] == "" || seg[k] == ".") continue
        if (seg[k] == ".." && top > 0 && st[top] != "..") { top--; continue }
        st[++top] = seg[k]
      }
      o = ""
      for (k = 1; k <= top; k++) o = o (k > 1 || substr(w, 1, 1) == "/" ? "/" : "") st[k]
      return o
    }
    # a relative path, from the directory a cd went to; "" when that is of no interest
    function full(w) {
      if (!rel || w == "" || w ~ /^[\/~$_-]/ || w !~ /policy|abox|config|[*?{[]|^\.|\.\./) return ""
      return norm(tolower(cwd) "/" w)
    }
    function setcwd(w) { cwd = length(w) > 300 ? "" : w; rel = tolower(cwd) ~ /config|abox_home/; setv("PWD", rel ? cwd : "") }
    function change(w) { old = cwd; setcwd(w); setv("OLDPWD", old) }
    # may this pattern stand for policy.yaml? What is before and after the special characters tells.
    function hits(w,    a, z) {
      a = w; sub(/[*?{[].*$/, "", a)
      z = w; while (match(z, /[*?}]|\]/)) z = substr(z, RSTART + 1)
      if (a == w) return w ~ /^policy\.ya?ml$/
      return (a == "" || index("policy.yaml", a) == 1 || index("policy.yml", a) == 1) && (ends("policy.yaml", z) || ends("policy.yml", z))
    }
    # (compared as text: a word like [[ is no regular expression, and awk would stop at it)
    function ends(t, z) { return length(z) <= length(t) && substr(t, length(t) - length(z) + 1) == z }
    function globp(w) { return w ~ globre && hits(base(w)) }
    # the configuration directory
    # (every other word is told by a plain search: some awks take long for a regular expression)
    function isdir(w,    f) {
      w = tolower(w)
      if (index(w, "abox") && w ~ dirre && w !~ /^(\/var)?\/tmp\//) return 1
      f = full(w)
      return f != "" && f ~ dirre && f !~ /^(\/var)?\/tmp\//
    }
    # the policy file, also under a pattern that may match it
    function isp(w,    f) {
      w = tolower(w)
      if (index(w, "abox") && (w ~ re || globp(w))) return 1
      f = full(w)
      return f != "" && (f ~ filere || globp(f))
    }
    # ~/.config itself
    function iscfg(w,    f) {
      w = tolower(w); f = full(w)
      return w ~ cfgre || (f != "" && f ~ cfgre)
    }
    # --- names that stand for a path: variables, what a command writes ---
    function known(v) { v = tolower(v); return length(v) < 300 && (index(v, "abox") || index(v, "config") || index(v, "policy")) }
    function setv(name, v) { if (known(v)) { V[name] = v; if (name != "_") vn = 1 } else delete V[name] }
    # how near to the policy file a value is: the file, its directory or bare name, a part of the path
    function near(v) { return isp(v) ? 3 : isdir(v) || hits(tolower(v)) ? 2 : known(v) ? 1 : 0 }
    # the same where the assignment may not run, or runs in another shell: the value stays that is
    # nearer to the policy
    function assign(name, v) {
      if (name in V && (maybe || apart || BC[nest] || lev != VL[name] || BK[nest] != VB[name]) && near(v) < near(V[name])) return
      setv(name, v); VL[name] = lev; VB[name] = BK[nest]
    }
    # the blocks (if, loops, groups, case) around the simple command A[1..n]
    function blocks(k, n, c,    i, w) {
      for (i = 1; i <= n && (!k || i <= k); i++) {
        w = A[i]
        if (w ~ /^(if|while|until|[{]|for|select|case)$/) { nest++; BK[nest] = ++uid; BC[nest] = w == "case" }
        else if (w ~ /^(then|else|elif|do)$/) { if (nest) BK[nest] = ++uid }
        else if (i == k && w ~ /^(fi|done|esac|[}])$/ && nest) nest--
      }
    }
    # ${name...}: what is left of the value v
    function modified(v, m,    t) {
      if (m == "##*/") return base(v)
      if (m == "%/*") { sub(/\/[^\/]*$/, "", v); return v }
      if (substr(m, 1, 1) == "%") {
        t = m; sub(/^%%?/, "", t)
        if (t != "" && length(t) < length(v) && substr(v, length(v) - length(t) + 1) == t) return substr(v, 1, length(v) - length(t))
      }
      return v
    }
    function expand(w,    o, br, name, j, changed, v, rest) {
      if (length(w) > 4096) return w
      if (w == "!$") w = "$_"
      o = ""
      while (match(w, /[$][{]?[A-Za-z_][A-Za-z0-9_]*/)) {
        br = substr(w, RSTART + 1, 1) == "{"
        name = substr(w, RSTART + 1 + br, RLENGTH - 1 - br)
        rest = substr(w, RSTART + RLENGTH)
        if (name in V) {
          o = o substr(w, 1, RSTART - 1); v = V[name]
          w = rest; changed = 1
          if (br) { j = index(w, "}"); if (!j) j = length(w) + 1; v = modified(v, substr(w, 1, j - 1)); w = substr(w, j + 1) }
          # /tmp/backup/$f: a path below that directory
          o = o ((o ~ /\/$/ && o !~ /^(~|[$][{]?HOME[}]?)\/$/ && v ~ /^[\/~$]/) ? base(v) : v)
        } else if (br && rest ~ /^:?-[^}]*[}]/ && known(substr(rest, index(rest, "-") + 1, index(rest, "}") - index(rest, "-") - 1))) {
          # ${name:-default}
          # (put back: the default may hold another one)
          j = index(rest, "-"); v = substr(rest, j + 1, index(rest, "}") - j - 1)
          o = o substr(w, 1, RSTART - 1); w = v substr(rest, index(rest, "}") + 1); changed = 1
        } else { o = o substr(w, 1, RSTART + RLENGTH - 1); w = rest }
      }
      return changed ? norm(o w) : o w
    }
    # the path among A[i..n] that a command which only names files hands on
    function names(c, i, n,    j, d, pat, l) {
      d = ""; pat = ""
      for (j = i; j <= n; j++) {
        if (isp(A[j])) d = A[j]
        else if (isdir(A[j]) && d == "") d = A[j]
        if (A[j] ~ /^-i?name$/) pat = tolower(A[j + 1])
      }
      l = full(d); if (l != "") d = l
      if (c == "find" || c == "fd") {
        if (d == "") for (j = i; j <= n; j++) if (iscfg(A[j]) && pat ~ /^policy/) d = "~/.config/abox"
        if (d == "" || (pat != "" && !hits(pat))) return ""
        if (!isp(d)) d = d "/policy.yaml"
      }
      # (ls prints only the names in a directory)
      if (c == "ls" && d == "") { for (j = i; j <= n && A[j] ~ /^-/; j++); if (j > n && isdir(cwd)) d = cwd }
      if (c == "ls" && d != "" && !isp(d)) d = "policy.yaml"
      if (c == "dirname") sub(/\/[^\/]*$/, "", d)
      return d
    }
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
      # sudo -e: an editor
      for (j = i; j <= n && A[j] !~ /^(.*\/)?(sudo|doas)$/; j++);
      for (j++; j <= n && (!k || j <= k); j++) if (A[j] ~ /^(-[A-Za-z]*e|--edit)$/) return anyp(j + 1, n)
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
          # abox{,.bak}
          if (o ~ /[{].*,/ && (isdir(o) || isp(o))) from = 1
        }
        if (into != "") { if (nops) { if (base(to) == "abox") src = 1; if (isp(to) || isdir(to)) from = 1 }; to = into; nops++ }
        if ((c == "mv" || ex) && from) return 1
        return nops > 1 && (isdir(to) || isp(to) || (iscfg(to) && src))
      }
      if (c ~ /^(rm|rmdir|unlink|shred|trash|trash-put|truncate)$/) return anyp(k + 1, n) || anydir(k + 1, n)
      if (c ~ /^(tar|bsdtar|unzip|cpio)$/) {
        # extracting (not packing) into the directory
        ex = c == "unzip" || c == "cpio" || A[k + 1] ~ /^-?[A-Za-z]*x/; into = isdir(cwd)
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
        into = isdir(cwd); sub1 = ""
        for (j = k + 1; j <= n; j++) {
          if (A[j] == "-C") { into = isdir(A[++j]); continue }
          if (A[j] ~ /^--(git-dir|work-tree)$/) { if (isdir(A[++j])) into = 1; continue }
          if (A[j] ~ /^--work-tree=/ && isdir(val(A[j]))) into = 1
          if (A[j] == "-c" || A[j] == "--namespace") { j++; continue }
          if (A[j] ~ /^-/) continue
          sub1 = A[j]; break
        }
        if (sub1 !~ /^(checkout|restore|reset|apply|am|pull|merge|rebase|stash|switch|clean|mv|rm|revert|cherry-pick|clone|init|worktree)$/) return 0
        return into || anyp(j + 1, n) || anydir(j + 1, n)
      }
      if (c == "find") {
        from = names(c, k + 1, n) != ""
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
      if (c == "dd") { for (j = k + 1; j <= n; j++) if (A[j] ~ /^of=/ && isp(substr(A[j], 4))) return 1; return 0 }
      if (!anyp(k + 1, n)) return 0
      if (c ~ /^(cat|less|more|head|tail|grep|egrep|fgrep|rg|ag|diff|cmp|comm|wc|bat|batcat|file|stat|ls|eza|exa|tree|du|sha1sum|sha224sum|sha256sum|sha384sum|sha512sum|shasum|md5sum|md5|b2sum|cksum|od|hexdump|strings|open|xdg-open|code|test|\[|\[\[|jq|nl|tac|realpath|readlink|echo|printf|basename|dirname|for|case|cut|tr|column|yamllint|export|local|declare|typeset|readonly|return)$/) return 0
      if (c == "sort") { for (j = k + 1; j <= n; j++) if (A[j] ~ /^(-[A-Za-z]*o|--output)/) return 1; return 0 }
      if (c == "xxd") {
        # xxd in out
        nops = 0
        for (j = k + 1; j <= n; j++) { if (A[j] ~ /^-(c|cols|g|l|len|s|seek|o|n|R)$/) j++; else if (A[j] !~ /^-/) { nops++; w = A[j] } }
        return nops > 1 && isp(w)
      }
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
      at = 0
      re = ENVIRON["POLICY_RE"]
      home = "abox_home(:[^}[:space:]]*)?[}]?"
      dir = "(\\.config/abox|xdg_config_home[^[:space:]]*/abox)"
      # (all of ABOX_HOME is not the directory of the policy: tests make and remove their own)
      dirre = "(" dir "(/config)?([{*?[][^/]*)?|" home "/config)/?$|\\.config/[{][^/]*abox[^/]*$"
      filere = "(" dir "|" home ")/(config/)?policy\\.ya?ml$"
      globre = "(" dir "/(config/)?|" home "/config/)[^/]*[*?{[][^/]*$"
      cfgre = "(^|/)(\\.config|[$][{]?xdg_config_home[^/]*)/?$"
      human("approvals", "approve deny", "deciding on an approval")
      human("policy", "edit", "editing the abox policy")
      human("network", "allow", "allowing network destinations")
      human("token", "create revoke", "creating or revoking an MCP token")
      human("secret", "set rm remove", "changing a secret")
      human("host", "add set rm remove trust forget-key import-ssh-config", "changing abox hosts or their keys")
      split("create run agent apply setup extend template exec process", y, " ")
      for (i in y) yes[y[i]] = 1
      split("if while until { for select case then else elif do fi done esac }", y, " ")
      for (i in y) block[y[i]] = 1
    }
    function human(group, verbs, t,    v, i) { what[group] = t; split(verbs, v, " "); for (i in v) verb[group " " v[i]] = 1 }
    function found(t) { print t; exit }
    {
      f = 1; lev = 0; pipe = 0; apart = 0; maybe = 0
      if ($1 ~ /^\005/) {
        # a text that a shell runs starts in the directory where it was found
        w = substr($1, 2, 1)
        if (w == "+") { w = substr($1, 3); SN[w] = cwd; SM[w] = ((at + 1) in NM) ? NM[at + 1] : (at >= 50 ? qnm : ""); next }
        if (w == "=") { w = substr($1, 3); setcwd(SN[w]); qnm = SM[w]; at = 50; next }
        lev = substr($1, 2) + 0; f = 2; pipe = index($1, "|"); apart = index($1, "&"); maybe = index($1, "?")
        # a cd ends with the subshell it is in
        if (lev > at) for (; at < lev; at++) SV[at] = cwd
        else if (lev < at) { at = lev; setcwd(SV[lev]) }
        if (NF == 1) next
      }
      if (!pipe) delete NM[lev]
      # nothing here to look at: the common case
      low = tolower($0)
      nm = ((lev + 1) in NM) ? NM[lev + 1] : (lev >= 50 ? qnm : "")
      if (!rel && !vn && nm == "" && !index(low, "abox") && !index(low, "cd") && !index(low, "pushd") && !index(low, "popd") && !index(low, "config") && !index(low, "policy") && !index(low, "yes") && !($f in block) && !(lev in NM) && !(("_" in V) && low ~ /[$][{]?_|!/)) { delete YS[lev]; delete V["_"]; next }
      na = 0; nr = 0
      for (i = f; i <= NF; i++) {
        if ($i == "\004<") { i++; continue }
        w = $i
        if (w == "\004>") w = $(++i)
        if (index(w, "$") && (vn || ("_" in V) || index(w, "-"))) w = expand(w)
        # $(realpath ...)
        if (nm != "" && match(w, /[\047"][<>+ \006]*_[\047"\/]/)) w = substr(w, 1, RSTART + RLENGTH - 3) nm substr(w, RSTART + RLENGTH - 1)
        if (nm != "" && w ~ /^([A-Za-z_][A-Za-z0-9_]*=)?_(\/|$)/) { j = index(w, "=") ; if (substr(w, 1, j + 1) ~ /=_$|^_$/) w = substr(w, 1, j) nm substr(w, j + 2) }
        if ($(i - 1) == "\004>" && i > f) R[++nr] = w; else A[++na] = w
      }
      delete NM[lev + 1]
      k = cmdat(1, na); c = k ? tolower(base(A[k])) : ""

      # --- names for later ---
      blocks(k, na, c)
      decl = c ~ /^(export|local|declare|typeset|readonly)$/
      for (i = 1; i <= na && (decl || !k || i < k); i++)
        if (match(A[i], /^[A-Za-z_][A-Za-z0-9_]*[+]?=/)) {
          w = substr(A[i], 1, RLENGTH - 1); v = substr(A[i], RLENGTH + 1); sub(/[+]$/, "", w)
          # (for one command only: the value before stays)
          if (decl || !k || known(v)) assign(w, v)
        }
      if (c == "for" || c == "select") {
        w = ""
        for (i = k + 3; i <= na; i++) if (isp(A[i]) || (known(A[i]) && (w == "" || (index(A[i], "policy") && !isp(w))))) w = A[i]
        # (the list is set before the loop, where the loop itself is)
        # (a loop after && has the new value inside)
        nest--; maybe = 0; assign(A[k + 1], w); nest++
      }
      if (c == "read") for (i = k + 1; i <= na; i++) if (A[i] !~ /^-/) assign(A[i], (lev in NM) ? NM[lev] : "")
      if (lev in NM) {
        for (i = 1; i < k; i++) if (A[i] ~ /^(.*\/)?xargs$/) {
          w = 0
          for (j = k + 1; j <= na; j++) if (index(A[j], "{}")) { sub(/[{][}]/, NM[lev], A[j]); w = 1 }
          if (!w) A[++na] = NM[lev]
          break
        }
      }
      if (c ~ /^(echo|printf|ls|realpath|readlink|dirname|find|fd)$/) { w = names(c, k + 1, na); if (w != "") { NM[lev] = w; if (c == "printf" && A[k + 1] == "-v") setv(A[k + 2], w) } }
      if (c == "pwd" && rel) NM[lev] = cwd
      if (na) setv("_", A[na])

      # --- the admin commands: abox anywhere (npx abox, xargs abox, sudo -u joe abox) ---
      seen = 0; opts = 0; group = ""; sub1 = ""; xargs = 0; yesopt = 0
      # (for these it is text or a directory)
      text = c ~ /^(echo|printf|e?grep|fgrep|rg|ag|ack|find|fd|fdfind|ls|eza|tree|du|cat|tar|zip|sed|awk|cp|mv|mkdir|rsync)$/
      for (i = 1; i <= na; i++) {
        w = tolower(A[i]); b = base(w)
        if (b == "xargs") xargs = 1
        if (b == "abox" || b ~ /^abox\.[cm]?[jt]s$/ || w ~ /^@[a-z-]*\/?abox[a-z-]*\/cli(@.*)?$/) {
          if (text && !(i > 1 && A[i - 1] ~ /^-(exec|execdir|ok|okdir|x|X)$/)) continue
          seen = 1; group = ""; sub1 = ""
          # npm --prefix ~/src/abox run build -y: a directory
          opts = c != "git" && !(i > 1 && A[i - 1] ~ /^(-C|--prefix|--dir|--cwd|--directory|--git-dir|--work-tree|-w|--filter|-F|--workspace)$/)
          continue
        }
        if (!seen) continue
        # what follows -- is the command for the sandbox, not an option of abox
        if (w == "--") { opts = 0; continue }
        if (substr(w, 1, 1) == "-") {
          if (opts && w ~ /^(--yes|-[a-z]*y[a-z]*)$/) yesopt = 1
          continue
        }
        if (group != "" && (group " " w) in verb) found(what[group])
        group = (w in what) ? w : ""
        if (w in yes) sub1 = w
      }
      # yes | abox create ...
      if (pipe && (lev in YS)) yesopt = 1
      if (sub1 != "" && yesopt) found("confirming the risks or changes with --yes")
      if (c == "yes") YS[lev] = 1; else delete YS[lev]
      if (xargs && c == "abox" && (k == na || group != "")) found("running abox with arguments the guard cannot see")

      # --- writing the policy file ---
      # A command that names the policy file and is not a reader writes it (or may). A `cd` into
      # the configuration directory of abox makes a bare policy.yaml that file. A link to the
      # directory is refused too: through it the file has another name. So is a copy, move,
      # install, download or extraction into the directory itself, by name or as `.` after a `cd`.
      for (i = 1; i <= nr; i++) if (isp(R[i])) found("changing the abox policy file")
      # (one in a pipeline or in the background does not move the shell; but it may be in a group
      # there, and zsh runs the end of a pipeline itself: only the way into the directory counts)
      if (c == "popd") { if (!apart && ps) change(PS[ps--]); next }
      if (c == "cd" || c == "pushd") {
        for (k++; k <= na && A[k] ~ /^-./; k++);
        w = k <= na ? A[k] : "~"
        if (c == "pushd" && k > na && ps) { if (apart) next; w = PS[ps]; PS[ps] = cwd; change(w); next }
        if (c == "pushd" && !apart) PS[++ps] = cwd
        if (w == "-" || w ~ /^[$][{]?OLDPWD[}]?$/) { if (!apart) change(old); next }
        if (match(w, /^[$]([{]PWD[}]|PWD)/)) w = "." substr(w, RLENGTH + 1)
        # unknown: may be where it was
        if (w ~ /^(_|[$])/ && !(tolower(w) ~ /^[$][{]?(home|abox_home|xdg_config_home)/)) next
        w = (w ~ /^[\/~$]/ || cwd == "") ? w : norm(cwd "/" w)
        if (!apart || known(w)) change(w)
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
