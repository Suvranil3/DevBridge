import { parseArgs } from 'node:util';
import {
  runAntigravityProbe,
  type AntigravityProbeOptions,
  type AntigravityProbeResult,
} from '../adapters/antigravity/index.js';
import { APP_NAME, getPackageMetadata } from '../shared/index.js';
import {
  formatAntigravityHelpText,
  formatAntigravityProbeHelpText,
  formatHelpText,
} from './help.js';

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface CliRunOptions {
  readonly io?: CliIo;
  readonly signal?: AbortSignal;
  readonly runProbe?: (
    options: AntigravityProbeOptions,
  ) => Promise<AntigravityProbeResult>;
}

const defaultIo: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
};

function formatError(message: string): string {
  return `Error: ${message}\nRun "${APP_NAME} --help" for usage information.\n`;
}

function parseTimeoutMs(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid "--timeout" value "${raw}": expected a positive integer in milliseconds.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid "--timeout" value "${raw}": expected a positive integer in milliseconds.`);
  }
  return value;
}

async function runAntigravityProbeCommand(
  args: readonly string[],
  io: CliIo,
  signal: AbortSignal | undefined,
  runProbe: (
    options: AntigravityProbeOptions,
  ) => Promise<AntigravityProbeResult>,
): Promise<number> {
  if (args.includes('--')) {
    io.stderr(formatError("Unexpected argument '--'."));
    return 1;
  }

  const { values } = parseArgs({
    args: [...args],
    options: {
      help: { type: 'boolean', short: 'h' },
      prompt: { type: 'string', short: 'p' },
      cwd: { type: 'string', short: 'c' },
      model: { type: 'string', short: 'm' },
      timeout: { type: 'string', short: 't' },
      json: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help === true) {
    io.stdout(formatAntigravityProbeHelpText(getPackageMetadata()));
    return 0;
  }

  if (values.prompt === undefined || values.prompt.trim().length === 0) {
    io.stderr(formatError('Missing required option "--prompt <text>".'));
    return 1;
  }

  const jsonMode = values.json === true;
  let streamedAny = false;
  let lastChar = '';

  const probeOptions: AntigravityProbeOptions = {
    prompt: values.prompt,
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values.timeout !== undefined
      ? { timeoutMs: parseTimeoutMs(values.timeout) }
      : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(!jsonMode
      ? {
          onChunk: (text: string) => {
            if (text.length > 0) {
              streamedAny = true;
              lastChar = text.slice(-1);
              io.stdout(text);
            }
          },
        }
      : {}),
  };

  const result = await runProbe(probeOptions);

  if (jsonMode) {
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (streamedAny && lastChar !== '\n') {
    io.stdout('\n');
  }

  if (result.stopReason === 'cancelled') {
    return 1;
  }

  return 0;
}

async function runAntigravityCommand(
  args: readonly string[],
  io: CliIo,
  signal: AbortSignal | undefined,
  runProbe: (
    options: AntigravityProbeOptions,
  ) => Promise<AntigravityProbeResult>,
): Promise<number> {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    if (args.length > 1) {
      io.stderr(formatError(`Unexpected argument '${args[1]}'.`));
      return 1;
    }
    io.stdout(formatAntigravityHelpText(getPackageMetadata()));
    return 0;
  }

  const [subcommand, ...rest] = args;
  if (subcommand === 'probe') {
    return runAntigravityProbeCommand(rest, io, signal, runProbe);
  }

  io.stderr(formatError(`Unknown antigravity subcommand '${subcommand}'.`));
  return 1;
}

function isCliIo(value: CliRunOptions | CliIo): value is CliIo {
  return 'stdout' in value && typeof value.stdout === 'function';
}

/**
 * Executes the DevBridge CLI with the provided arguments and returns an exit code.
 */
export async function runCli(
  argv: readonly string[],
  optionsOrIo: CliRunOptions | CliIo = {},
): Promise<number> {
  const legacyIo = isCliIo(optionsOrIo);
  const io = legacyIo ? optionsOrIo : (optionsOrIo.io ?? defaultIo);
  const signal = legacyIo ? undefined : optionsOrIo.signal;
  const runProbe = legacyIo
    ? runAntigravityProbe
    : (optionsOrIo.runProbe ?? runAntigravityProbe);

  try {
    if (argv[0] === 'antigravity') {
      return await runAntigravityCommand(argv.slice(1), io, signal, runProbe);
    }

    if (argv.includes('--')) {
      io.stderr(formatError("Unexpected argument '--'."));
      return 1;
    }

    const { values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
      strict: true,
      allowPositionals: false,
    });

    const metadata = getPackageMetadata();

    if (values.help === true || argv.length === 0) {
      io.stdout(formatHelpText(metadata));
      return 0;
    }

    if (values.version === true) {
      io.stdout(`${metadata.name} ${metadata.version}\n`);
      return 0;
    }

    io.stderr(formatError('No valid command or option provided.'));
    return 1;
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'An unexpected error occurred.';
    io.stderr(formatError(message));
    return 1;
  }
}
