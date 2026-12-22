import type { Command } from 'commander';
import { Option } from 'commander';
import {
  CLAUDE_TEMPLATE,
  WORKSPACE_MODES,
  type AgentCheckResult,
  type CreateSandboxRequest,
  type WorkspaceMode,
} from '@abox/core';
import type { Cli } from '../cli.js';
import { CliError, CliExit } from '../errors.js';
import { safe } from '../format.js';
import { resolveSandboxId } from '../ids.js';
import { invalid } from '../parse.js';
import { requireTerminal, runTerminal } from './run.js';

/**
 * Was `value` (what commander gave the optional [sandbox]) written after "--"? Commander hands the
 * first operand after "--" to [sandbox] when no sandbox was named: in "abox agent claude -- 'fix
 * the bug'" the prompt is an argument for claude, not a sandbox name.
 */
function afterDashDash(cmd: Command, value: string): boolean {
  let root: Command = cmd;
  while (root.parent) root = root.parent;
  // `rawArgs` is set by commander's parse but not in its typings; without it the old behaviour stays
  const raw = (root as Command & { rawArgs?: unknown }).rawArgs;
  if (!Array.isArray(raw)) return false;
  const args = raw as string[];
  const dd = args.indexOf('--');
  if (dd < 0) return false;
  const at = args.lastIndexOf('claude', dd);
  return !args.slice(at + 1, dd).includes(value);
}

/** One line for the human: bypass on, or which condition failed. */
export function describeAgentMode(cli: Cli, r: AgentCheckResult): string {
  if (r.bypass) {
    return cli.style(
      'yellow',
      'claude: bypass mode on - no permission prompts inside this sandbox',
    );
  }
  return `claude: normal mode with permission prompts (${r.condition}: ${safe(r.reason)})`;
}

export function registerAgent(program: Command, cli: Cli): void {
  const agent = program
    .command('agent')
    .description('Run an agent (Claude Code) inside a sandbox, started by you');

  agent
    .command('claude')
    .description(
      'Start Claude Code in a sandbox terminal: without permission prompts only when the sandbox meets every condition (container, copied workspace, allowlist with api.anthropic.com, abox token secret, non-root user); otherwise in normal mode, and it says which condition failed',
    )
    .argument(
      '[sandbox]',
      'sandbox id or name; without it a new sandbox is created from the claude-code template',
    )
    .argument('[args...]', 'arguments for claude (put "--" before them, e.g. "-- -c")')
    .option('--no-bypass', 'start Claude in normal mode with prompts even when bypass is allowed')
    .option(
      '--check',
      'only say whether Claude would run in bypass mode, and why not; start nothing',
    )
    .option(
      '-w, --workspace <path>',
      'new sandbox: the project directory (default: an empty workspace)',
    )
    .addOption(
      new Option(
        '--mode <mode>',
        'new sandbox: how the workspace is delivered (default: worktree)',
      ).choices([...WORKSPACE_MODES]),
    )
    .option('--template <name>', 'new sandbox: the template', CLAUDE_TEMPLATE)
    .option('--name <name>', 'new sandbox: its name')
    .option('-y, --yes', 'new sandbox: confirm the token secret and risky settings without asking')
    .action(
      async (
        sandboxArg: string | undefined,
        rest: string[],
        o: {
          bypass: boolean;
          check?: boolean;
          workspace?: string;
          mode?: WorkspaceMode;
          template: string;
          name?: string;
          yes?: boolean;
        },
        cmd: Command,
      ) => {
        // "abox agent claude -- -c": commander hands the first operand after "--" to [sandbox]
        let ref = sandboxArg;
        let args = rest ?? [];
        if (ref !== undefined && (ref.startsWith('-') || afterDashDash(cmd, ref))) {
          args = [ref, ...args];
          ref = undefined;
        }
        if (ref && (o.workspace || o.mode || o.name || o.template !== CLAUDE_TEMPLATE)) {
          throw invalid(
            '--workspace, --mode, --name and --template are for a new sandbox',
            'Leave out the sandbox to create one, or leave out these options to use the existing one.',
          );
        }
        if (o.mode && o.mode !== 'empty' && !o.workspace) {
          throw invalid(
            `--mode ${o.mode} needs a project directory`,
            'Add --workspace <path> (for example "-w .").',
          );
        }
        const rt = await cli.rt();

        if (o.check) {
          if (!ref) throw invalid('--check needs a sandbox', 'Name the sandbox to check.');
          const id = await resolveSandboxId(cli, ref);
          const r = await rt.abox.checkAgent(cli.caller(), id, 'claude');
          cli.success(r, () =>
            [describeAgentMode(cli, r), ...(r.warnings ?? []).map((w) => `warning: ${safe(w)}`)]
              .map((l) => `${l}\n`)
              .join(''),
          );
          return;
        }
        requireTerminal(cli, 'abox agent claude');

        let id: string;
        if (ref) {
          id = await resolveSandboxId(cli, ref);
        } else {
          const workspace: NonNullable<CreateSandboxRequest['workspace']> = o.workspace
            ? { path: cli.resolvePath(o.workspace), ...(o.mode ? { mode: o.mode } : {}) }
            : { mode: 'empty' };
          const req: CreateSandboxRequest = {
            template: o.template,
            ...(o.name ? { name: o.name } : {}),
            ...(cli.globals.host ? { host: cli.globals.host } : {}),
            workspace,
            projectDir: cli.projectDir(),
          };
          const signal = cli.abortSignal();
          const r = await cli.confirmed(
            (caller) =>
              rt.abox.createSandbox(caller, req, {
                signal,
                onProgress: (line: string) => cli.info(`  ${safe(line)}`),
              }),
            { yes: o.yes },
          );
          if (r.status === 'pending_approval') {
            throw new CliError('approval_required', r.message, {
              hint: `Approve with "abox approvals approve ${r.approvalId}" and repeat the command.`,
              details: { approvalId: r.approvalId, reasons: r.reasons, risks: r.risks },
            });
          }
          for (const w of r.warnings) cli.warn(safe(w));
          id = r.sandbox.id;
          cli.info(`created ${id} (${safe(r.sandbox.name)}) from ${safe(r.sandbox.template)}`);
        }

        const stdout = cli.io.stdout;
        const session = await rt.abox.startAgent(cli.caller(), id, {
          agent: 'claude',
          cols: stdout.columns || 80,
          rows: stdout.rows || 24,
          args,
          bypass: o.bypass !== false,
        });
        cli.err(`${describeAgentMode(cli, session)}\n`);
        for (const w of session.warnings ?? []) cli.warn(safe(w));
        const code = await runTerminal(cli, session);
        if (code !== 0) throw new CliExit(code);
      },
    );
}
