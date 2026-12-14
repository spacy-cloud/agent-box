import { describe, expect, it } from 'vitest';
import { classifyChange, type ChangeInfo, type ContentReader } from '../flagged.js';

const none: ContentReader = {
  oldContent: async () => undefined,
  newContent: async () => undefined,
};
const reasons = async (path: string, status: ChangeInfo['status'] = 'added'): Promise<string[]> =>
  (await classifyChange({ path, status, newMode: '100644' }, none)).map((f) => f.reason);

describe('flagged paths: configuration of coding agents on the host', () => {
  it('flags agent configuration that runs commands or steers the agent, also in subfolders', async () => {
    for (const p of [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/commands/x.md',
      'sub/.claude/agents/a.md',
      '.mcp.json',
      'pkg/.mcp.json',
      '.cursor/mcp.json',
      '.cursor/rules/a.mdc',
      '.codex/config.toml',
      '.gemini/settings.json',
      '.windsurf/rules/a.md',
      '.roo/mcp.json',
      '.continue/config.yaml',
      '.amazonq/mcp.json',
      'CLAUDE.md',
      'claude.local.md',
      'docs/CLAUDE.md',
      'AGENTS.md',
      'packages/x/AGENTS.md',
      'GEMINI.md',
      '.cursorrules',
      '.windsurfrules',
      '.clinerules',
      '.github/copilot-instructions.md',
      '.github/instructions/a.instructions.md',
      '.aider.conf.yml',
    ]) {
      expect(await reasons(p), p).not.toEqual([]);
    }
  });

  it('also flags a modified file, not only an added one', async () => {
    expect((await reasons('.claude/settings.json', 'modified')).join()).toMatch(/hooks/);
  });

  it('leaves ordinary files alone', async () => {
    for (const p of ['README.md', 'docs/agents.txt', 'src/claude.ts', 'mcp.json', 'my.claude/x']) {
      expect(await reasons(p), p).toEqual([]);
    }
  });

  it('flags a symlink in place of a configuration directory', async () => {
    const link = async (path: string, target: string): Promise<string> =>
      (
        await classifyChange(
          { path, status: 'added', newMode: '120000', symlinkTarget: target },
          none,
        )
      )
        .map((f) => f.reason)
        .join('\n');
    expect(await link('.claude', 'tools/agentcfg')).toMatch(
      /symlink in place of a directory, points to "tools\/agentcfg": Claude Code/,
    );
    expect(await link('sub/.cursor', '../x')).toMatch(/Cursor configuration/);
    expect(await link('.github/workflows', '../ci')).toMatch(/CI workflow/);
    expect(await link('.github', 'gh')).toMatch(/symlink named like a configuration/);
    expect(await link('docs/latest', 'v2')).toBe('');
  });

  it('a deleted agent file is not flagged (nothing runs from it)', async () => {
    expect(await reasons('.mcp.json', 'deleted')).toEqual([]);
  });
});
