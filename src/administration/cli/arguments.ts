import { parseArgs } from 'node:util';
import { isWorkspaceModality } from '../../identity/domain/workspace-modality.js';

export class UsageError extends Error {
  constructor(message = 'Comando inválido') {
    super(message);
    this.name = 'UsageError';
  }
}

const OPTIONS = ['alias', 'email', 'modality'] as const;
type Option = (typeof OPTIONS)[number];

const COMMANDS = {
  bootstrap: ['alias', 'email'],
  'workspace create': ['alias', 'modality'],
  'facilitator create': ['email'],
  'facilitator disable': ['email'],
  'facilitator enable': ['email'],
  'facilitator reset': ['email'],
  'membership grant': ['alias', 'email'],
  'membership revoke': ['alias', 'email'],
  'customer create': ['alias', 'email'],
} as const satisfies Record<string, readonly Option[]>;

/** Reconciliação e bloqueio de integridade (DEV-044): executados pelo módulo de reconciliação, não pela administração. */
const INTEGRITY_COMMANDS = ['reconcile', 'integrity list', 'integrity release'] as const;

export type CommandName = keyof typeof COMMANDS;
export type IntegrityCommandName = (typeof INTEGRITY_COMMANDS)[number];

export interface Command {
  readonly name: CommandName;
  readonly alias: string;
  readonly email: string;
  /** Só em `workspace create`: SHARED ou ISOLATED. O bootstrap cria ISOLATED. */
  readonly modality: string;
}

/** `integrity release` libera a conta informada ou o congelamento do workspace, com justificativa. */
export type IntegrityCommand =
  | { readonly name: 'reconcile' | 'integrity list'; readonly alias: string }
  | { readonly name: 'integrity release'; readonly alias: string; readonly account: string | null; readonly justification: string };

export type ParsedCommand = Command | IntegrityCommand;

export function isIntegrityCommand(command: ParsedCommand): command is IntegrityCommand {
  return (INTEGRITY_COMMANDS as readonly string[]).includes(command.name);
}

export const USAGE = [
  'Uso:',
  ...Object.entries(COMMANDS).map(([name, options]) => `  ${name} ${options.map((o) => (o === 'modality' ? '--modality SHARED|ISOLATED' : `--${o} <${o}>`)).join(' ')}`),
  '  reconcile --alias <alias>',
  '  integrity list --alias <alias>',
  '  integrity release --alias <alias> (--account <conta> | --workspace) --justification <texto>',
  'O bootstrap cria o workspace como ISOLATED. A modalidade não muda depois da criação.',
  'A senha é pedida no terminal, sem eco, ou lida da entrada padrão (uma linha). Não há opção para informá-la.',
  'A liberação roda uma reconciliação nova e só libera se o escopo estiver consistente.',
].join('\n');

/** Estrito: comando e opções exatos, sem repetição. As mensagens nunca repetem o que foi recebido. */
export function parseCommand(args: readonly string[]): ParsedCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        alias: { type: 'string', multiple: true },
        email: { type: 'string', multiple: true },
        modality: { type: 'string', multiple: true },
        account: { type: 'string', multiple: true },
        justification: { type: 'string', multiple: true },
        workspace: { type: 'boolean', multiple: true },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    throw new UsageError();
  }
  const name = parsed.positionals.join(' ');
  const count = (option: Option | 'account' | 'justification' | 'workspace'): number => parsed.values[option]?.length ?? 0;
  if ((INTEGRITY_COMMANDS as readonly string[]).includes(name)) {
    const release = name === 'integrity release';
    const scopes = count('account') + count('workspace');
    if (count('alias') !== 1 || count('email') !== 0 || count('modality') !== 0 || count('justification') !== (release ? 1 : 0) || scopes !== (release ? 1 : 0)) {
      throw new UsageError();
    }
    const alias = parsed.values.alias?.[0] ?? '';
    if (release) {
      return { name: 'integrity release', alias, account: parsed.values.account?.[0] ?? null, justification: parsed.values.justification?.[0] ?? '' };
    }
    return { name: name as 'reconcile' | 'integrity list', alias };
  }
  if (!Object.hasOwn(COMMANDS, name) || count('account') + count('justification') + count('workspace') !== 0) {
    throw new UsageError();
  }
  const expected: readonly string[] = COMMANDS[name as CommandName];
  for (const option of OPTIONS) {
    if (count(option) !== (expected.includes(option) ? 1 : 0)) {
      throw new UsageError();
    }
  }
  const modality = parsed.values.modality?.[0] ?? '';
  if (expected.includes('modality') && !isWorkspaceModality(modality)) {
    throw new UsageError();
  }
  return { name: name as CommandName, alias: parsed.values.alias?.[0] ?? '', email: parsed.values.email?.[0] ?? '', modality };
}
