import type { PackageMetadata } from '../shared/index.js';

/**
 * Formats the top-level CLI help message for display on stdout.
 */
export function formatHelpText(metadata: PackageMetadata): string {
  return [
    `${metadata.name} v${metadata.version}`,
    metadata.description,
    '',
    'Usage:',
    `  ${metadata.name} [options]`,
    `  ${metadata.name} <command> [subcommand] [options]`,
    '',
    'Commands:',
    '  antigravity probe   Run a read-only ACP prompt probe via Antigravity',
    '',
    'Options:',
    '  -h, --help          Show this help message and exit',
    '  -v, --version       Show the CLI version and exit',
    '',
    'Examples:',
    `  ${metadata.name} --help`,
    `  ${metadata.name} --version`,
    `  ${metadata.name} antigravity probe --prompt "Hello Antigravity"`,
    '',
  ].join('\n');
}

/**
 * Formats help text for the `antigravity` command group.
 */
export function formatAntigravityHelpText(metadata: PackageMetadata): string {
  return [
    `${metadata.name} antigravity`,
    'Interact with the Antigravity ACP adapter.',
    '',
    'Usage:',
    `  ${metadata.name} antigravity <subcommand> [options]`,
    '',
    'Subcommands:',
    '  probe   Initialize an ACP v1 session and send a read-only text prompt',
    '',
    'Options:',
    '  -h, --help   Show this help message and exit',
    '',
    'Examples:',
    `  ${metadata.name} antigravity probe --prompt "Hello Antigravity"`,
    '',
  ].join('\n');
}

/**
 * Formats help text for the `antigravity probe` subcommand.
 */
export function formatAntigravityProbeHelpText(
  metadata: PackageMetadata,
): string {
  return [
    `${metadata.name} antigravity probe`,
    'Launch Antigravity ACP in sandbox mode, create a session, and stream a text prompt response.',
    '',
    'Usage:',
    `  ${metadata.name} antigravity probe --prompt <text> [options]`,
    '',
    'Options:',
    '  -p, --prompt <text>    Text prompt to send to the Antigravity ACP session (required)',
    '  -c, --cwd <path>       Workspace directory for the ACP session (default: current directory)',
    '  -m, --model <model>    Optional model ID or display name (when supported by agent)',
    '  -t, --timeout <ms>     Timeout in milliseconds (default: 60000)',
    '      --json             Output full structured probe metadata as JSON',
    '  -h, --help             Show this help message and exit',
    '',
    'Examples:',
    `  ${metadata.name} antigravity probe --prompt "Hello Antigravity"`,
    '',
  ].join('\n');
}
