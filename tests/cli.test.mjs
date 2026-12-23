import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli/index.js';

const cliEntrypoint = fileURLToPath(
  new URL('../dist/index.js', import.meta.url),
);
const packageJsonPath = fileURLToPath(
  new URL('../package.json', import.meta.url),
);
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

function runCliProcess(args) {
  return spawnSync(process.execPath, [cliEntrypoint, ...args], {
    encoding: 'utf8',
    shell: false,
  });
}

describe('devbridge CLI', () => {
  it('prints version and exits 0 for --version and -v', () => {
    for (const flag of ['--version', '-v']) {
      const result = runCliProcess([flag]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
      assert.equal(
        result.stdout.trim(),
        `${packageJson.name} ${packageJson.version}`,
      );
    }
  });

  it('prints help and exits 0 for --help, -h, and no arguments', () => {
    for (const args of [['--help'], ['-h'], []]) {
      const result = runCliProcess(args);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
      assert.match(result.stdout, /Usage:/);
      assert.match(result.stdout, /--help/);
      assert.match(result.stdout, /--version/);
      assert.match(result.stdout, /antigravity probe/);
      assert.match(result.stdout, new RegExp(packageJson.description));
    }
  });

  it('prints antigravity and probe subcommand help and exits 0', () => {
    for (const args of [
      ['antigravity'],
      ['antigravity', '--help'],
      ['antigravity', 'probe', '--help'],
    ]) {
      const result = runCliProcess(args);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
      assert.match(result.stdout, /Usage:/);
      assert.match(result.stdout, /probe/);
    }
  });

  it('rejects unknown options and invalid antigravity arguments with exit code 1', () => {
    for (const args of [
      ['--unknown'],
      ['-x'],
      ['unexpected-command'],
      ['--'],
      ['antigravity', 'unknown'],
      ['antigravity', 'probe'],
      ['antigravity', 'probe', '--prompt', '   '],
      ['antigravity', 'probe', '--prompt', 'hi', '--timeout', 'not-a-number'],
      ['antigravity', 'probe', '--prompt', 'hi', '--unknown'],
    ]) {
      const result = runCliProcess(args);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^Error:/);
      assert.match(result.stderr, /--help/);
    }
  });

  it('streams probe chunks and supports --json via runCli', async () => {
    const stdoutParts = [];
    const stderrParts = [];
    let capturedOptions;

    const exitCode = await runCli(
      ['antigravity', 'probe', '--prompt', 'Hello Antigravity'],
      {
        io: {
          stdout: (text) => stdoutParts.push(text),
          stderr: (text) => stderrParts.push(text),
        },
        runProbe: async (opts) => {
          capturedOptions = opts;
          opts.onChunk?.('Hello ');
          opts.onChunk?.('world');
          return {
            protocolVersion: 1,
            agentInfo: { name: 'mock', version: '1.0.0' },
            agentCapabilities: undefined,
            sessionId: 's1',
            stopReason: 'end_turn',
            responseText: 'Hello world',
            chunks: ['Hello ', 'world'],
            permissionDenials: 0,
            configOptions: undefined,
          };
        },
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(capturedOptions.prompt, 'Hello Antigravity');
    assert.equal(stdoutParts.join(''), 'Hello world\n');
    assert.equal(stderrParts.join(''), '');

    const jsonStdout = [];
    const jsonExitCode = await runCli(
      ['antigravity', 'probe', '--prompt', 'Hello', '--json'],
      {
        io: {
          stdout: (text) => jsonStdout.push(text),
          stderr: () => {},
        },
        runProbe: async () => ({
          protocolVersion: 1,
          agentInfo: { name: 'mock', version: '1.0.0' },
          agentCapabilities: undefined,
          sessionId: 's2',
          stopReason: 'end_turn',
          responseText: 'OK',
          chunks: ['OK'],
          permissionDenials: 0,
          configOptions: undefined,
        }),
      },
    );

    assert.equal(jsonExitCode, 0);
    const parsed = JSON.parse(jsonStdout.join(''));
    assert.equal(parsed.sessionId, 's2');
    assert.equal(parsed.responseText, 'OK');
  });

  it('executes directly via Node.js shebang', () => {
    const result = spawnSync(cliEntrypoint, ['--version'], {
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(
      result.stdout.trim(),
      `${packageJson.name} ${packageJson.version}`,
    );
  });
});
