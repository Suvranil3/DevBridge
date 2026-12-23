import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
} from '@agentclientprotocol/sdk';
import {
  AntigravityAcpError,
  AntigravityCancelledError,
  AntigravityTimeoutError,
  DEFAULT_AGY_ARGS,
  DEFAULT_AGY_COMMAND,
  resolvePermissionDenial,
  runAntigravityProbe,
} from '../dist/adapters/antigravity/index.js';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const mockStdioAgentPath = fileURLToPath(
  new URL('./fixtures/mock-acp-agent.mjs', import.meta.url),
);

function createFakeChildProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = (signal = 'SIGTERM') => {
    child.killed = true;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    queueMicrotask(() => {
      child.emit('exit', null, signal);
    });
    return true;
  };
  return child;
}

describe('Antigravity ACP client', () => {
  it('completes initialize, session/new, prompt delivery, streaming, and session/close', async () => {
    const observed = {
      initializeParams: null,
      newSessionParams: null,
      promptParams: null,
      closedSessionId: null,
    };

    const mockAgent = agent({ name: 'mock-agent' })
      .onRequest(methods.agent.initialize, ({ params }) => {
        observed.initializeParams = params;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: { name: 'antigravity-mock', version: '1.2.3' },
          agentCapabilities: {
            sessionCapabilities: {
              close: {},
            },
          },
        };
      })
      .onRequest(methods.agent.session.new, ({ params }) => {
        observed.newSessionParams = params;
        return {
          sessionId: 'sess-123',
        };
      })
      .onRequest(methods.agent.session.close, ({ params }) => {
        observed.closedSessionId = params.sessionId;
        return {};
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        observed.promptParams = params;

        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'internal reasoning' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Hello ' },
          },
        });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Antigravity!' },
          },
        });

        return { stopReason: 'end_turn' };
      });

    const streamedChunks = [];
    const result = await runAntigravityProbe({
      prompt: 'Hello Antigravity',
      cwd: repoRoot,
      target: mockAgent,
      onChunk: (chunk) => streamedChunks.push(chunk),
    });

    assert.equal(observed.initializeParams.protocolVersion, 1);
    assert.equal(
      observed.initializeParams.clientCapabilities.fs.readTextFile,
      false,
    );
    assert.equal(
      observed.initializeParams.clientCapabilities.fs.writeTextFile,
      false,
    );
    assert.equal(
      observed.initializeParams.clientCapabilities.terminal,
      false,
    );
    assert.equal(observed.newSessionParams.cwd, repoRoot);
    assert.deepEqual(observed.newSessionParams.mcpServers, []);
    assert.equal(observed.promptParams.sessionId, 'sess-123');
    assert.deepEqual(observed.promptParams.prompt, [
      { type: 'text', text: 'Hello Antigravity' },
    ]);
    assert.equal(observed.closedSessionId, 'sess-123');

    assert.deepEqual(streamedChunks, ['Hello ', 'Antigravity!']);
    assert.equal(result.responseText, 'Hello Antigravity!');
    assert.equal(result.sessionId, 'sess-123');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.protocolVersion, 1);
    assert.equal(result.permissionDenials, 0);
  });

  it('denies unsupported file-write and shell-execution permission and tool requests', async () => {
    const outcomes = [];
    let writeRejected = false;
    let terminalRejected = false;

    const mockAgent = agent({ name: 'permission-test-agent' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'sess-perm',
      }))
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        const writePerm = await client.request(
          methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'tc-write',
              kind: 'edit',
              title: 'Write file',
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        );
        outcomes.push(writePerm.outcome);

        const execPerm = await client.request(
          methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'tc-exec',
              kind: 'execute',
              title: 'Run shell command',
            },
            options: [
              { optionId: 'allow-only', name: 'Allow', kind: 'allow_once' },
            ],
          },
        );
        outcomes.push(execPerm.outcome);

        try {
          await client.request(methods.client.fs.writeTextFile, {
            sessionId: params.sessionId,
            path: '/tmp/blocked.txt',
            content: 'nope',
          });
        } catch (err) {
          writeRejected = err instanceof RequestError;
        }

        try {
          await client.request(methods.client.terminal.create, {
            sessionId: params.sessionId,
            command: 'echo',
            args: ['nope'],
          });
        } catch (err) {
          terminalRejected = err instanceof RequestError;
        }

        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Read-only fallback' },
          },
        });

        return { stopReason: 'end_turn' };
      });

    const deniedToolCalls = [];
    const result = await runAntigravityProbe({
      prompt: 'Attempt write and exec',
      target: mockAgent,
      onPermissionDenied: (req) => deniedToolCalls.push(req.toolCall.toolCallId),
    });

    assert.deepEqual(outcomes, [
      { outcome: 'selected', optionId: 'deny' },
      { outcome: 'cancelled' },
    ]);
    assert.equal(writeRejected, true);
    assert.equal(terminalRejected, true);
    assert.deepEqual(deniedToolCalls, ['tc-write', 'tc-exec']);
    assert.equal(result.permissionDenials, 2);
    assert.equal(result.responseText, 'Read-only fallback');
  });

  it('resolvePermissionDenial prefers reject_once, then reject_always, then cancelled', () => {
    assert.deepEqual(
      resolvePermissionDenial({
        sessionId: 's1',
        toolCall: { toolCallId: 't1' },
        options: [
          { optionId: 'a', name: 'Allow', kind: 'allow_once' },
          { optionId: 'r2', name: 'Reject Always', kind: 'reject_always' },
          { optionId: 'r1', name: 'Reject Once', kind: 'reject_once' },
        ],
      }),
      { outcome: { outcome: 'selected', optionId: 'r1' } },
    );

    assert.deepEqual(
      resolvePermissionDenial({
        sessionId: 's1',
        toolCall: { toolCallId: 't2' },
        options: [
          { optionId: 'r2', name: 'Reject Always', kind: 'reject_always' },
        ],
      }),
      { outcome: { outcome: 'selected', optionId: 'r2' } },
    );

    assert.deepEqual(
      resolvePermissionDenial({
        sessionId: 's1',
        toolCall: { toolCallId: 't3' },
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
      }),
      { outcome: { outcome: 'cancelled' } },
    );
  });

  it('supports optional model selection via session/options and configOptions', async () => {
    let receivedConfigOptions = null;

    const mockAgent = agent({ name: 'model-agent' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          sessionCapabilities: {
            options: {},
          },
        },
      }))
      .onRequest(methods.agent.session.options, () => ({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'default-model',
            options: [
              { value: 'default-model', name: 'Default Model' },
              { value: 'gemini-hydrogen', name: 'Gemini Hydrogen' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.new, ({ params }) => {
        receivedConfigOptions = params.configOptions ?? null;
        return { sessionId: 'sess-model' };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ok' },
          },
        });
        return { stopReason: 'end_turn' };
      });

    const result = await runAntigravityProbe({
      prompt: 'Ping',
      model: 'Gemini Hydrogen',
      target: mockAgent,
    });

    assert.deepEqual(receivedConfigOptions, [
      { configId: 'model', value: 'gemini-hydrogen' },
    ]);
    assert.equal(result.responseText, 'ok');
  });

  it('cancels in-flight prompt cleanly when AbortSignal aborts', async () => {
    let receivedCancelNotification = false;
    let cancelReceivedResolve;
    const cancelReceived = new Promise((resolve) => {
      cancelReceivedResolve = resolve;
    });
    let promptStartedResolve;
    const promptStarted = new Promise((resolve) => {
      promptStartedResolve = resolve;
    });

    const mockAgent = agent({ name: 'cancel-agent' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'sess-cancel',
      }))
      .onNotification(methods.agent.session.cancel, ({ params }) => {
        if (params.sessionId === 'sess-cancel') {
          receivedCancelNotification = true;
          cancelReceivedResolve();
        }
      })
      .onRequest(methods.agent.session.prompt, async ({ signal }) => {
        promptStartedResolve();
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          });
        });
        return { stopReason: 'cancelled' };
      });

    const controller = new AbortController();
    const probePromise = runAntigravityProbe({
      prompt: 'Wait forever',
      target: mockAgent,
      signal: controller.signal,
      timeoutMs: 5000,
    });

    await promptStarted;
    controller.abort();

    await assert.rejects(
      () => probePromise,
      (err) => err instanceof AntigravityCancelledError && err.code === 'CANCELLED',
    );
    await Promise.race([
      cancelReceived,
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    assert.equal(receivedCancelNotification, true);
  });

  it('fails immediately when AbortSignal is already aborted without spawning', async () => {
    let spawned = false;
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hello',
          signal: controller.signal,
          spawnProcess: () => {
            spawned = true;
            return createFakeChildProcess();
          },
        }),
      (err) => err instanceof AntigravityCancelledError && err.code === 'CANCELLED',
    );

    assert.equal(spawned, false);
  });

  it('times out stalled requests with AntigravityTimeoutError', async () => {
    const mockAgent = agent({ name: 'timeout-agent' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => ({
        sessionId: 'sess-timeout',
      }))
      .onRequest(methods.agent.session.prompt, async ({ signal }) => {
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
        return { stopReason: 'cancelled' };
      });

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Stall',
          target: mockAgent,
          timeoutMs: 50,
        }),
      (err) => err instanceof AntigravityTimeoutError && err.code === 'TIMEOUT',
    );
  });

  it('terminates stalled session/new requests on timeout and cancellation', async () => {
    const neverRespondingSessionAgent = agent({ name: 'stalled-session-new-timeout' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => new Promise(() => {}));

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Stall on session/new',
          target: neverRespondingSessionAgent,
          timeoutMs: 50,
        }),
      (err) => err instanceof AntigravityTimeoutError && err.code === 'TIMEOUT',
    );

    let sessionNewStartedResolve;
    const sessionNewStarted = new Promise((resolve) => {
      sessionNewStartedResolve = resolve;
    });

    const cancelableSessionAgent = agent({ name: 'stalled-session-new-cancel' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => {
        sessionNewStartedResolve();
        return new Promise(() => {});
      });

    const controller = new AbortController();
    const probePromise = runAntigravityProbe({
      prompt: 'Cancel on session/new',
      target: cancelableSessionAgent,
      signal: controller.signal,
      timeoutMs: 5000,
    });

    await sessionNewStarted;
    controller.abort();

    await assert.rejects(
      () => probePromise,
      (err) => err instanceof AntigravityCancelledError && err.code === 'CANCELLED',
    );
  });

  it('launches default command with shell: false and stdio pipes, and rejects --dangerously-skip-permissions', async () => {
    const spawnCalls = [];

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hi',
          args: ['acp', '--dangerously-skip-permissions'],
          spawnProcess: () => {
            throw new Error('should not spawn');
          },
        }),
      (err) => err instanceof AntigravityAcpError && err.code === 'INVALID_INPUT',
    );

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hi',
          cwd: repoRoot,
          spawnProcess: (command, args, opts) => {
            spawnCalls.push({ command, args, opts });
            const child = createFakeChildProcess();
            queueMicrotask(() => {
              const err = new Error('spawn ENOENT');
              child.emit('error', err);
            });
            return child;
          },
        }),
      (err) => err instanceof AntigravityAcpError && err.code === 'SPAWN_ERROR',
    );

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].command, DEFAULT_AGY_COMMAND);
    assert.deepEqual(spawnCalls[0].args, [...DEFAULT_AGY_ARGS]);
    assert.equal(spawnCalls[0].opts.shell, false);
    assert.deepEqual(spawnCalls[0].opts.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(spawnCalls[0].opts.cwd, repoRoot);
  });

  it('communicates over real stdio subprocess pipes and cleans up on timeout', async () => {
    const result = await runAntigravityProbe({
      prompt: 'Hello stdio',
      command: process.execPath,
      args: [mockStdioAgentPath, 'success'],
      cwd: repoRoot,
      timeoutMs: 5000,
    });

    assert.equal(result.sessionId, 'stdio-session-1');
    assert.equal(result.responseText, 'Hello from stdio mock!');
    assert.equal(result.stopReason, 'end_turn');

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hang over stdio',
          command: process.execPath,
          args: [mockStdioAgentPath, 'hang'],
          cwd: repoRoot,
          timeoutMs: 120,
        }),
      (err) => err instanceof AntigravityTimeoutError && err.code === 'TIMEOUT',
    );
  });

  it('captures stderr and exit code when subprocess exits unexpectedly', async () => {
    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Crash',
          command: process.execPath,
          args: [mockStdioAgentPath, 'crash-with-stderr'],
          cwd: repoRoot,
          timeoutMs: 5000,
        }),
      (err) =>
        err instanceof AntigravityAcpError &&
        err.code === 'PROCESS_EXIT' &&
        err.exitCode === 42 &&
        err.message.includes('simulated fatal startup failure'),
    );
  });

  it('rejects unsupported protocol versions and agent JSON-RPC errors', async () => {
    const badVersionAgent = agent({ name: 'bad-version' }).onRequest(
      methods.agent.initialize,
      () => ({ protocolVersion: 99 }),
    );

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hello',
          target: badVersionAgent,
        }),
      (err) =>
        err instanceof AntigravityAcpError &&
        err.code === 'PROTOCOL_ERROR' &&
        err.message.includes('99'),
    );

    const failingSessionAgent = agent({ name: 'fail-session' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
      }))
      .onRequest(methods.agent.session.new, () => {
        throw RequestError.authRequired(undefined, 'Authentication required');
      });

    await assert.rejects(
      () =>
        runAntigravityProbe({
          prompt: 'Hello',
          target: failingSessionAgent,
        }),
      (err) =>
        err instanceof AntigravityAcpError &&
        err.code === 'PROTOCOL_ERROR' &&
        err.message.includes('Authentication required'),
    );
  });
});
