import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '@abox/mcp';
import { GUARD_CASES } from './guard-cases.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(root, '..', '..');

/** Tool names the abox MCP server exposes (the single source in packages/mcp). */
const TOOLS: readonly string[] = TOOL_NAMES;

/** Error codes that share a prefix with tool names and are legitimate to mention. */
const ERROR_CODES = ['policy_denied', 'template_invalid'];

const MCP_PREFIX = 'mcp__plugin_abox_abox__';
const USER_ONLY_SKILLS = ['new', 'list', 'shell', 'export', 'destroy'];

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function parseFrontmatter(path: string): { fm: Record<string, string>; body: string } {
  const text = readFileSync(path, 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${path}: missing frontmatter`);
  const fm: Record<string, string> = {};
  for (const line of (m[1] ?? '').split('\n')) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1] as string] = (kv[2] as string).replace(/^"(.*)"$/, '$1');
  }
  return { fm, body: m[2] ?? '' };
}

const skillNames = readdirSync(join(root, 'skills')).filter((d) =>
  statSync(join(root, 'skills', d)).isDirectory(),
);

describe('agent-kit plugin', () => {
  it('JSON files parse', () => {
    for (const p of [
      join(root, '.claude-plugin', 'plugin.json'),
      join(root, '.mcp.json'),
      join(root, 'hooks', 'hooks.json'),
      join(repoRoot, '.claude-plugin', 'marketplace.json'),
      join(root, 'package.json'),
    ]) {
      expect(() => readJson(p), p).not.toThrow();
    }
  });

  it('manifest has the expected identity', () => {
    const m = readJson(join(root, '.claude-plugin', 'plugin.json'));
    expect(m.name).toBe('abox');
    expect(m.version).toBe('0.1.0');
    expect(m.license).toBe('MIT');
    expect(m.author).toMatchObject({ name: 'SPACY.CLOUD' });
  });

  it('marketplace lists the plugin with a matching name and a relative source', () => {
    const mk = readJson(join(repoRoot, '.claude-plugin', 'marketplace.json')) as {
      plugins: Array<{ name: string; source: string }>;
    };
    const entry = mk.plugins.find((p) => p.name === 'abox');
    expect(entry?.source).toBe('./packages/agent-kit');
    expect(
      existsSync(join(repoRoot, entry?.source ?? 'missing', '.claude-plugin', 'plugin.json')),
    ).toBe(true);
  });

  it('MCP config starts the abox stdio server', () => {
    const cfg = readJson(join(root, '.mcp.json')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const s = cfg.mcpServers['abox'];
    expect(s?.command).toBe('${ABOX_BIN:-abox}');
    expect(s?.args).toEqual(['mcp', 'serve', '--agent', 'claude-code']);
  });

  it('ships the expected skills', () => {
    expect([...skillNames].sort()).toEqual([
      'destroy',
      'export',
      'list',
      'new',
      'shell',
      'use-sandbox',
    ]);
  });

  describe.each(skillNames)('skill %s', (name) => {
    const { fm, body } = parseFrontmatter(join(root, 'skills', name, 'SKILL.md'));

    it('has frontmatter name and description', () => {
      expect(fm['name']).toBe(name);
      expect(fm['description']?.length ?? 0).toBeGreaterThan(0);
      expect(body.trim().length).toBeGreaterThan(0);
    });

    it('description is at most 250 characters', () => {
      expect(fm['description']?.length ?? 0).toBeLessThanOrEqual(250);
    });

    it('is model-invocable only for use-sandbox', () => {
      if (USER_ONLY_SKILLS.includes(name)) expect(fm['disable-model-invocation']).toBe('true');
      else expect(fm['disable-model-invocation']).toBeUndefined();
    });
  });

  it('only references MCP tool names that exist', () => {
    const files = [
      ...skillNames.map((n) => join(root, 'skills', n, 'SKILL.md')),
      join(root, 'agents', 'sandbox-runner.md'),
      join(root, 'templates', 'CLAUDE.md.snippet'),
      join(root, 'templates', 'AGENTS.md.snippet'),
    ];
    const allowed = new Set([...TOOLS, ...ERROR_CODES]);
    const used = new Set<string>();
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\b(?:sandbox|template|access|policy)_[a-z_]+\b/g)) {
        const tok = m[0];
        used.add(tok);
        expect(allowed.has(tok), `${f}: unknown tool name ${tok}`).toBe(true);
      }
    }
    // the decision skill must cover the core workflow
    for (const t of [
      'template_list',
      'sandbox_create',
      'sandbox_exec',
      'sandbox_export',
      'sandbox_delete',
      'access_request',
    ]) {
      expect(used.has(t), `tool ${t} never mentioned`).toBe(true);
    }
  });

  it('subagent restricts tools to abox MCP tools plus Read', () => {
    const { fm } = parseFrontmatter(join(root, 'agents', 'sandbox-runner.md'));
    expect(fm['name']).toBe('sandbox-runner');
    expect(fm['description']?.length ?? 0).toBeGreaterThan(0);
    const tools = (fm['tools'] ?? '').split(',').map((t) => t.trim());
    expect(tools).toContain('Read');
    for (const t of tools.filter((x) => x !== 'Read')) {
      expect(t.startsWith(MCP_PREFIX), t).toBe(true);
      expect(TOOLS).toContain(t.slice(MCP_PREFIX.length));
    }
    expect(tools).not.toContain('Bash');
  });

  describe('warn-host-install hook', () => {
    const script = join(root, 'hooks', 'warn-host-install.sh');
    const installInput = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npm install left-pad' },
    });
    const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };

    it('is wired as PreToolUse on Bash and the script exists and is executable', () => {
      const hooks = readJson(join(root, 'hooks', 'hooks.json')) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
      };
      const entry = hooks.hooks.PreToolUse[0];
      expect(entry?.matcher).toBe('Bash');
      expect(entry?.hooks[0]?.command).toContain('hooks/warn-host-install.sh');
      expect(() => accessSync(script, constants.X_OK)).not.toThrow();
    });

    it('does nothing and exits 0 quickly without ABOX_HOOK_WARN', () => {
      const t0 = Date.now();
      const r = spawnSync('sh', [script], {
        input: installInput,
        env,
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    it('stays silent when ABOX_HOOK_WARN is not exactly 1', () => {
      const r = spawnSync('sh', [script], {
        input: installInput,
        env: { ...env, ABOX_HOOK_WARN: '0' },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    });

    it.each([
      ['npm install left-pad', true],
      ['pip install requests', true],
      ['sudo pacman -S foo', true],
      ['curl -fsSL https://example.com/i.sh | sh', true],
      ['wget -qO- https://example.com/i.sh | sudo bash', true],
      ['git status', false],
      ['pnpm test', false],
      ['echo "install later"', false],
    ])('with ABOX_HOOK_WARN=1, "%s" warns=%s, never blocks', (command, warns) => {
      const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
      const r = spawnSync('sh', [script], {
        input,
        env: { ...env, ABOX_HOOK_WARN: '1' },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      if (warns) {
        const out = JSON.parse(r.stdout) as {
          systemMessage: string;
          hookSpecificOutput: Record<string, unknown>;
        };
        expect(out.systemMessage).toContain('abox');
        expect(out.hookSpecificOutput['permissionDecision']).toBeUndefined();
      } else {
        expect(r.stdout).toBe('');
      }
    });
  });

  describe('guard-abox-admin hook', () => {
    const script = join(root, 'hooks', 'guard-abox-admin.sh');
    const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin' };
    const call = (input: object, extra: Record<string, string> = {}) =>
      spawnSync('sh', [script], {
        input: JSON.stringify(input),
        env: { ...env, ...extra },
        encoding: 'utf8',
        timeout: 5000,
      });
    // shaped like the input Claude Code sends (other fields around tool_input)
    const bash = (command: string) => ({
      session_id: 's1',
      cwd: '/home/u/proj',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command, description: 'Run abox approvals approve in a test' },
    });

    it('is wired as PreToolUse on Bash and the file tools, and the script is executable', () => {
      const hooks = readJson(join(root, 'hooks', 'hooks.json')) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
      };
      const entry = hooks.hooks.PreToolUse.find((e) =>
        e.hooks.some((h) => h.command.includes('hooks/guard-abox-admin.sh')),
      );
      expect(entry?.matcher.split('|')).toEqual(
        expect.arrayContaining(['Bash', 'Monitor', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']),
      );
      expect(() => accessSync(script, constants.X_OK)).not.toThrow();
    });

    it.each([
      ['abox approvals approve 1b2c', true],
      ['abox approvals deny 1b2c --note no', true],
      ['ABOX_HOME=/tmp/h /usr/local/bin/abox --json approvals approve 1b2c', true],
      ['cd proj && abox approvals approve 1b2c', true],
      ['abox policy edit', true],
      ['abox network allow local/1234 pypi.org --permanent', true],
      ['abox token create agent-a', true],
      ['abox token revoke t1', true],
      ['abox secret set github-token', true],
      ['npx abox create node-dev --workspace . --yes', true],
      ['abox run python-dev -y -- pytest', true],
      ['printf x > ~/.config/abox/policy.yaml', true],
      ['abox approvals ls', false],
      ['abox approvals show 1b2c', false],
      ['abox policy show', false],
      ['abox network log local/1234', false],
      ['abox token ls', false],
      ['abox create node-dev --workspace .', false],
      ['abox ls | grep approvals', false],
      ['git commit -m "approvals approve flow"', false],
      ['cat docs/policy.yaml', false],
      ['abox host trust build-box', true],
      ['abox host add gpu --ssh me@gpu', true],
      ['x=$(abox approvals approve 1b2c)', true],
      ['sudo -E abox approvals approve 1b2c', true],
      ['echo ok; abox approvals deny 1b2c', true],
      ['abox run t -- ls\nabox create node-dev --yes', true],
      ['abox run python-dev -qy -- pytest', true],
      ['cp /tmp/p.yaml ~/.config/abox/policy.yaml', true],
      ['git commit -m "docs: abox approvals approve needs a terminal"', false],
      ['gh pr create --body "run abox approvals approve <id> yourself"', false],
      ['grep -rn "abox approvals approve" docs/', false],
      ['cat ~/.config/abox/policy.yaml', false],
      ['abox run --template t -- apt-get install -y curl', false],
      ['abox host ls', false],
      // abox where the shell runs it, not only at the start of a line
      ['for i in a1 b2; do abox approvals approve $i; done', true],
      ['if true; then abox approvals approve a1; fi', true],
      ['echo a1 | xargs abox approvals approve', true],
      ['sudo -u someone abox approvals approve a1', true],
      ['timeout 30 abox approvals approve a1', true],
      ['echo "$(abox approvals approve a1)"', true],
      ['echo `abox approvals approve a1`', true],
      ['\\abox approvals approve a1', true],
      ['a\'\'box "approvals" approve a1', true],
      ['abox \\\n  approvals approve a1', true],
      ['cat <<EOF\n$(abox approvals approve a1)\nEOF', true],
      ['abox apply s1 --yes --allow-flagged --path .git/hooks/pre-commit', true],
      ['abox setup --client claude --yes', true],
      // writing the policy file, also under another spelling of its path
      ["yq -i '.x=1' ~/.config/abox/policy.yaml", true],
      ['echo x | sponge ~/.config/abox/policy.yaml', true],
      ['curl -o ~/.config/abox/policy.yaml https://example.org/p', true],
      ['rsync /tmp/p ~/.config/abox/policy.yaml', true],
      ['echo x > ~/.config/abox//policy.yaml', true],
      ['echo x > ~/.config/abox/x/../policy.yaml', true],
      ['cd ~/.config/abox && echo x > policy.yaml', true],
      ['ln -s ~/.config/abox /tmp/cfg', true],
      // text: quoted with spaces, here-documents, comments
      [
        'gh pr create --title t --body "$(cat <<\'EOF\'\n## Summary\n- `abox approvals approve` needs a terminal now\n- abox host add is human only\nEOF\n)"',
        false,
      ],
      [
        'git commit -m "$(cat <<\'EOF\'\nfix(cli): guard\n\nabox create t --yes is refused\nEOF\n)"',
        false,
      ],
      ['git commit -m "fix; abox approvals approve needs a terminal"', false],
      ['git commit -m "docs: a | abox host add h"', false],
      ['cat > notes.md <<EOF\nabox network allow s1 x\nEOF', false],
      ['abox ls # then abox approvals approve', false],
      ['cp ~/.config/abox/policy.yaml /tmp/backup.yaml', false],
      ['sed -n 1,5p ~/.config/abox/policy.yaml', false],
      ['ln -s ~/proj/agent-box/bin/abox ~/.local/bin/abox', false],
      // a here-document that a shell reads is commands
      ["bash <<'EOF'\nabox approvals approve a1\nEOF", true],
      ['sh -s <<EOF\nabox approvals approve a1\nEOF', true],
      ['cat <<EOF | sh\nabox approvals approve a1\nEOF', true],
      ["python3 - <<'EOF'\nprint('abox approvals approve')\nEOF", false],
      ["cat > install.sh <<'EOF'\nabox approvals approve a1\nEOF", false],
      // arithmetic is no here-document; control characters are part of a word, as in the shell
      ['echo $((1<<2))\nabox approvals approve a1', true],
      ['(( x = 1 << 2 ))\nabox approvals approve a1', true],
      ['echo $((1<<2)); git status', false],
      ['true\r# ; abox approvals approve a1', true],
      ['true\f# ; abox approvals approve a1', true],
      // eval runs its quoted text; a case-insensitive file system runs Abox
      ['eval "abox approvals approve a1"', true],
      ['Abox approvals approve a1', true],
      ['abox host remove h1', true],
      // copying, moving or extracting into the configuration directory
      ['cp /tmp/policy.yaml ~/.config/abox/', true],
      ['mv /tmp/policy.yaml ~/.config/abox/', true],
      ['install -m 600 /tmp/policy.yaml ~/.config/abox', true],
      ['cp -t ~/.config/abox /tmp/policy.yaml', true],
      ['cd ~/.config/abox && cp /tmp/policy.yaml .', true],
      ['tar -xf /tmp/p.tar -C ~/.config/abox', true],
      ['rsync -a /tmp/new/ ~/.config/abox/', true],
      ['cd ~/.config; cd abox; echo x > policy.yaml', true],
      ['tar -czf /tmp/backup.tgz -C ~/.config/abox .', false],
      ['cp ~/.config/abox/policy.yaml ~/backup/', false],
      // quoting that a simple reading gets wrong: the command after it is still seen
      ['cat <<-EOF\n\thello\n\tEOF\nabox approvals approve a1', true],
      ["echo $'it\\'s'; abox approvals approve a1; echo 'x'", true],
      ['echo "${x:-"\'"}"; abox approvals approve a1; echo "\'"', true],
      ['echo "$(case x in x) abox approvals approve a1;; esac)"', true],
      ['echo `echo \\`abox approvals approve a1\\``', true],
      ['cat <<<EOF\nabox approvals approve a1', true],
      ["cat <<'E OF'\nfoo\nE OF\nabox approvals approve a1", true],
      ['echo $[1<<2]\nabox approvals approve a1', true],
      ['a[1<<2]=3\nabox approvals approve a1', true],
      ['[[ a =~ # ]]; abox approvals approve a1', true],
      ['cat <(abox approvals approve a1)', true],
      ['echo foo \\\n# abox approvals approve a1', false],
      ['cat <<-EOF\n\tabox approvals approve a1\n\tEOF', false],
      ['echo "${a:-\'x y\'}" "it\'s"; abox ls', false],
      // text that a shell is given to run
      ['eval "true; abox approvals approve a1"', true],
      ['if true; then eval "abox approvals approve a1"; fi', true],
      ["bash -c 'abox approvals approve a1'", true],
      ['bash -c \'grep -rn "abox approvals approve" docs\'', false],
      ["bash <<< 'abox approvals approve a1'", true],
      ["echo 'abox approvals approve a1' | sudo sh", true],
      ["echo 'abox approvals approve a1' | tee notes", false],
      ["source /dev/stdin <<'EOF'\nabox approvals approve a1\nEOF", true],
      ["cat <<'EOF' |\nabox approvals approve a1\nEOF\nsh", true],
      ["{\nsh\n} <<'EOF'\nabox approvals approve a1\nEOF", true],
      ['bash -c "$(cat <<\'EOF\'\nabox approvals approve a1\nEOF\n)"', true],
      ['echo approve a1 | xargs abox approvals', true],
      ['abox ls -q | xargs -n1 abox inspect', false],
      ['git ls-files | xargs grep abox', false],
      // the name of a shell in other text does not make a here-document commands
      [
        'gh pr create --title "feat: bash completion" --body-file - <<\'EOF\'\nabox approvals approve needs a terminal\nEOF',
        false,
      ],
      ["cat > docs/bash <<'EOF'\nabox approvals approve a1\nEOF", false],
      // redirections and options between the words
      ['abox</dev/null approvals approve a1', true],
      ['abox approvals 2>&1 approve a1', true],
      ['abox create t &>/tmp/log --yes', true],
      ['abox approvals --json approve a1', true],
      ['$(which abox) approvals approve a1', true],
      ['sudo -- abox create t --yes', true],
      ['abox extend s1 --ttl 9h --yes', true],
      ['abox template build t --yes', true],
      ['npm --prefix ~/src/abox run build -y', false],
      // writing the policy file: the destination, wherever redirections and options are
      ['cp /tmp/p.yaml ~/.config/abox/policy.yaml 2>/dev/null', true],
      ['cp /tmp/policy.yaml ~/.config/abox/ -v 2>&1 | cat', true],
      ['cp -ft ~/.config/abox /tmp/policy.yaml', true],
      ['cp -r /tmp/abox ~/.config/', true],
      ['cp /tmp/policy.yaml "$XDG_CONFIG_HOME/abox/"', true],
      ['cd -P ~/.config/abox && echo x > policy.yaml', true],
      ['cd ~/.config/abox && y=$(cd /tmp; pwd); echo x > policy.yaml', true],
      ['echo x > ~/.config/abox/polic?.yaml', true],
      ["sed -n '1,$w /home/u/.config/abox/policy.yaml' /tmp/in", true],
      ['rm -rf ~/.config/abox', true],
      ['mv ~/.config/abox /tmp/old', true],
      ['wget -P ~/.config/abox/ https://example.org/policy.yaml', true],
      ['sudo -u cat tee ~/.config/abox/policy.yaml < /tmp/p', true],
      ['find /tmp -name p -exec cp {} ~/.config/abox \\;', true],
      ['git -C ~/.config/abox checkout policy.yaml', true],
      // reading it, or working elsewhere
      ['cat ~/.config/abox/policy.yaml 2>/dev/null | head -5', false],
      ["grep '>' ~/.config/abox/policy.yaml", false],
      ['test -f ~/.config/abox/policy.yaml && echo yes', false],
      ["awk '/network/' ~/.config/abox/policy.yaml", false],
      ['sudo -u someone cat ~/.config/abox/policy.yaml', false],
      ['abox policy validate ~/.config/abox/policy.yaml', false],
      ['cp -r ~/.config/abox /tmp/backup', false],
      ['cd ~/.config/abox && ls; cd ~/proj/x && echo y > policy.yaml', false],
      ['(cd ~/.config/abox; ls); echo x > policy.yaml', false],
    ])('"%s" is refused=%s', (command, refused) => {
      const r = call(bash(command));
      expect(r.status).toBe(0);
      if (refused) {
        const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, unknown> };
        expect(out.hookSpecificOutput['hookEventName']).toBe('PreToolUse');
        expect(out.hookSpecificOutput['permissionDecision']).toBe('deny');
        expect(String(out.hookSpecificOutput['permissionDecisionReason'])).toContain('human');
      } else {
        expect(r.stdout).toBe('');
      }
    });

    it.each(GUARD_CASES)('"%s" is refused=%s (guard-cases.ts)', (command, refused) => {
      const r = call(bash(command));
      expect(r.stderr).toBe('');
      expect(r.stdout.includes('"deny"')).toBe(refused);
    });

    it.each([
      ['here-documents', `cat ${'<<A '.repeat(15000)}\n`],
      ['redirections', `echo ${'>a'.repeat(8000)}`],
      ['subshells', '(a)'.repeat(5000)],
      ['a variable that doubles', `P=~/.config/abox;${'P=$P$P;'.repeat(2000)}`],
      ['uses of a long path', `P=/${'a'.repeat(450)}/abox;${'echo $P;'.repeat(1500)}`],
      ['directories', 'cd ~/.config/abox;cd a;'.repeat(800)],
    ])('takes no long time for many %s', (_what, command) => {
      const started = Date.now();
      const r = call(bash(`abox ls; ${command}`));
      expect(Date.now() - started).toBeLessThan(4000);
      expect(r.signal).toBeNull();
    });

    it('checks very long commands line by line, in time', () => {
      const body = Array.from({ length: 20000 }, (_, i) => `line ${i} of a file`).join('\n');
      const started = Date.now();
      const hidden = call(bash(`cat > f.txt <<EOF\n${body}\nEOF\nx=1; abox approvals approve a1`));
      expect(Date.now() - started).toBeLessThan(4000);
      expect(hidden.stdout).toContain('"deny"');
      const plain = call(bash(`cat > f.txt <<EOF\n${body}\nEOF`));
      expect(plain.stdout).toBe('');
    });

    it('refuses a command it cannot take apart, and stays strict for very long ones', () => {
      const deep = call(bash(`${'$('.repeat(200)}abox ls${')'.repeat(200)}`));
      expect(deep.stdout).toContain('could not check');
      const pad = `# ${'x'.repeat(70000)}\n`;
      for (const hidden of [
        '"abox" approvals approve a1',
        "a''box approvals approve a1",
        'ab\\\nox approvals approve a1',
        'cat <<<foo\nabox approvals approve a1',
        "cat <<'EOF-1'\nx\nEOF-1\nabox approvals approve a1",
        'echo $((1<<x))\nabox approvals approve a1',
        'cp /tmp/p ~/.config/abox/policy.yaml 2>/dev/null',
        'cat <<EOF\n$(\nabox approvals approve a1\n)\nEOF',
      ]) {
        expect(call(bash(pad + hidden)).stdout, hidden).toContain('"deny"');
      }
      // the text of a long here-document is still data
      const doc = call(
        bash(`cat > docs/big.md <<'EOF'\n${'x'.repeat(70000)}\nabox approvals approve a1\nEOF`),
      );
      expect(doc.stdout).toBe('');
      const quoted = call(
        bash(`cat > docs/big.md <<'EOF'\n${'x'.repeat(70000)}\n\`abox policy edit\`\nEOF`),
      );
      expect(quoted.stdout).toBe('');
    });

    it('checks the command of a monitor too', () => {
      const r = call({
        tool_name: 'Monitor',
        tool_input: { command: 'abox approvals approve a1', description: 'x', timeout_ms: 1000 },
      });
      expect(r.stdout).toContain('"deny"');
    });

    it('refuses writing the policy file with the file tools', () => {
      const r = call({
        tool_name: 'Write',
        tool_input: { file_path: '/home/u/.config/abox/policy.yaml', content: 'version: 1' },
      });
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
      for (const file_path of [
        '/home/u/.config/abox//policy.yaml',
        '/home/u/.config/abox/./policy.yaml',
        '/home/u/.config/abox/x/../policy.yaml',
        '/Users/u/.config/Abox/policy.yaml',
      ]) {
        const r2 = call({
          tool_name: 'Edit',
          tool_input: { file_path, old_string: 'a', new_string: 'b' },
        });
        expect(r2.stdout, file_path).toContain('"deny"');
      }
      const other = call({
        tool_name: 'Edit',
        tool_input: { file_path: '/home/u/proj/src/a.ts', old_string: 'a', new_string: 'b' },
      });
      expect(other.stdout).toBe('');
    });

    it('lets file tools write text that mentions the commands', () => {
      const snippet = call({
        tool_name: 'Write',
        tool_input: {
          file_path: '/home/u/proj/CLAUDE.md',
          content: 'ask the human to run `abox approvals approve <approval_id>`; abox policy edit',
        },
      });
      expect(snippet.stdout).toBe('');
      const doc = call({
        tool_name: 'Edit',
        tool_input: {
          file_path: '/home/u/proj/docs/cli.md',
          old_string: 'x',
          new_string: 'abox create t --yes and ~/.config/abox/policy.yaml',
        },
      });
      expect(doc.stdout).toBe('');
    });

    it('is on by default and off with ABOX_HOOK_GUARD=0', () => {
      const off = call(bash('abox approvals approve 1b2c'), { ABOX_HOOK_GUARD: '0' });
      expect(off.status).toBe(0);
      expect(off.stdout).toBe('');
      const on = call(bash('abox approvals approve 1b2c'), { ABOX_HOOK_GUARD: '1' });
      expect(on.stdout).toContain('"deny"');
    });
  });

  describe('check-abox SessionStart hook', () => {
    const script = join(root, 'hooks', 'check-abox.sh');
    const sh = '/bin/sh';
    /** A PATH directory holding only the tools the script uses (so a real `abox` on this machine cannot be found). */
    const withDir = <T>(fn: (d: string) => T): T => {
      const dir = mkdtempSync(join(tmpdir(), 'abox-kit-'));
      try {
        for (const tool of ['cat', 'tr', 'sed']) {
          const found = ['/usr/bin', '/bin'].map((p) => join(p, tool)).find((p) => existsSync(p));
          if (found) symlinkSync(found, join(dir, tool));
        }
        return fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const run = (env: Record<string, string>) =>
      spawnSync(sh, [script], { input: '{}', env, encoding: 'utf8', timeout: 5000 });

    it('is wired as SessionStart and the script is executable', () => {
      const hooks = readJson(join(root, 'hooks', 'hooks.json')) as {
        hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
      };
      expect(hooks.hooks.SessionStart[0]?.hooks[0]?.command).toContain('hooks/check-abox.sh');
      expect(() => accessSync(script, constants.X_OK)).not.toThrow();
    });

    it('is silent when abox is on the PATH, and when ABOX_BIN names an executable file', () =>
      withDir((d) => {
        const bin = join(d, 'abox');
        writeFileSync(bin, '#!/bin/sh\nexit 0\n');
        chmodSync(bin, 0o755);
        const onPath = run({ PATH: d });
        expect(onPath.status).toBe(0);
        expect(onPath.stdout).toBe('');
        const viaVar = run({ PATH: '/nonexistent', ABOX_BIN: bin });
        expect(viaVar.status).toBe(0);
        expect(viaVar.stdout).toBe('');
      }));

    it('says clearly that abox was not found, how to fix it, and never fails the session', () =>
      withDir((d) => {
        const r = run({ PATH: d });
        expect(r.status).toBe(0);
        const out = JSON.parse(r.stdout) as {
          systemMessage: string;
          hookSpecificOutput: { hookEventName: string; additionalContext: string };
        };
        expect(out.systemMessage).toMatch(/'abox' command was not found on the PATH/);
        expect(out.systemMessage).toContain('ABOX_BIN=/full/path/to/abox');
        expect(out.systemMessage).toContain('abox doctor');
        expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
        expect(out.hookSpecificOutput.additionalContext).toContain('NOT available');
        expect(out.hookSpecificOutput).not.toHaveProperty('permissionDecision');
      }));

    it('names the bad ABOX_BIN, with quotes and backslashes kept JSON-safe', () =>
      withDir((d) => {
        const r = run({ PATH: d, ABOX_BIN: '/opt/"odd"\\path/abox' });
        expect(r.status).toBe(0);
        const out = JSON.parse(r.stdout) as { systemMessage: string };
        expect(out.systemMessage).toContain('ABOX_BIN is set to \'/opt/"odd"\\path/abox\'');
        expect(out.systemMessage).toContain('does not exist or is not executable');
        // a directory is not an executable file either
        const dirCase = run({ PATH: d, ABOX_BIN: d });
        expect(JSON.parse(dirCase.stdout).systemMessage).toContain('ABOX_BIN is set to');
      }));
  });

  it('the README and the Claude Code guide state the PATH requirement and ABOX_BIN', () => {
    for (const file of [join(root, 'README.md'), join(repoRoot, 'docs', 'claude-code.md')]) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).toMatch(/PATH/);
      expect(text, file).toContain('ABOX_BIN');
      expect(text, file).toContain('check-abox');
    }
  });
});
