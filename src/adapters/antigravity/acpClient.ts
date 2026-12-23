import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { homedir } from 'node:os';
import path, { join } from 'node:path';
import { Readable, Writable, type Readable as NodeReadable, type Writable as NodeWritable } from 'node:stream';
import type {
  ReadableStream as WebReadableStream,
  WritableStream as WebWritableStream,
} from 'node:stream/web';
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type AgentApp,
  type AgentCapabilities,
  type ClientContext,
  type Implementation,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionUpdate,
  type StopReason,
  type Stream,
} from '@agentclientprotocol/sdk';
import { APP_NAME, getPackageMetadata } from '../../shared/index.js';

export const DEFAULT_AGY_COMMAND = join(homedir(), '.local', 'bin', 'agy');
export const DEFAULT_AGY_ARGS = ['acp', '--sandbox', '--stdio'] as const;
export const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 16 * 1024;
const PROCESS_TERMINATE_GRACE_MS = 500;

export type AntigravityAcpErrorCode =
  | 'INVALID_INPUT'
  | 'SPAWN_ERROR'
  | 'PROCESS_EXIT'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'PROTOCOL_ERROR';

export class AntigravityAcpError extends Error {
  readonly code: AntigravityAcpErrorCode;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly stderr: string | undefined;

  constructor(
    code: AntigravityAcpErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      exitCode?: number | null | undefined;
      exitSignal?: NodeJS.Signals | null | undefined;
      stderr?: string | undefined;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AntigravityAcpError';
    this.code = code;
    this.exitCode = options?.exitCode ?? null;
    this.exitSignal = options?.exitSignal ?? null;
    this.stderr = options?.stderr;
  }
}

export class AntigravityTimeoutError extends AntigravityAcpError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(
      'TIMEOUT',
      message ?? `Antigravity ACP operation timed out after ${timeoutMs}ms.`,
    );
    this.name = 'AntigravityTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class AntigravityCancelledError extends AntigravityAcpError {
  constructor(message = 'Antigravity ACP operation was cancelled.') {
    super('CANCELLED', message);
    this.name = 'AntigravityCancelledError';
  }
}

export type SpawnAcpProcess = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    shell: false;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
) => ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable>;

export interface AntigravityProbeOptions {
  readonly prompt: string;
  readonly cwd?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly model?: string;
  readonly clientInfo?: Implementation;
  readonly onChunk?: (text: string) => void;
  readonly onUpdate?: (update: SessionUpdate) => void;
  readonly onPermissionDenied?: (request: RequestPermissionRequest) => void;
  readonly target?: Stream | AgentApp;
  readonly spawnProcess?: SpawnAcpProcess;
}

export interface AntigravityProbeResult {
  readonly protocolVersion: number;
  readonly agentInfo: Implementation | null | undefined;
  readonly agentCapabilities: AgentCapabilities | undefined;
  readonly sessionId: string;
  readonly stopReason: StopReason;
  readonly responseText: string;
  readonly chunks: readonly string[];
  readonly permissionDenials: number;
  readonly configOptions: readonly SessionConfigOption[] | null | undefined;
}

interface ProcessTracker {
  readonly child: ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable>;
  readonly getStderr: () => string;
  readonly getProcessError: () => AntigravityAcpError | undefined;
  readonly waitForExit: (timeoutMs: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    shell: false;
    stdio: ['pipe', 'pipe', 'pipe'];
  },
): ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable> {
  return spawn(command, [...args], options);
}

function assertSafeArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (
      arg === '--dangerously-skip-permissions' ||
      arg.startsWith('--dangerously-skip-permissions=')
    ) {
      throw new AntigravityAcpError(
        'INVALID_INPUT',
        'Refusing to launch Antigravity ACP with --dangerously-skip-permissions.',
      );
    }
  }
}

function validateOptions(options: AntigravityProbeOptions): {
  prompt: string;
  cwd: string;
  command: string;
  args: readonly string[];
  timeoutMs: number;
} {
  if (typeof options.prompt !== 'string' || options.prompt.trim().length === 0) {
    throw new AntigravityAcpError(
      'INVALID_INPUT',
      'Prompt must be a non-empty string.',
    );
  }

  const cwd = path.resolve(options.cwd ?? process.cwd());
  if (!path.isAbsolute(cwd)) {
    throw new AntigravityAcpError(
      'INVALID_INPUT',
      `Workspace cwd must be an absolute path: ${cwd}`,
    );
  }

  const command = options.command ?? DEFAULT_AGY_COMMAND;
  if (command.trim().length === 0) {
    throw new AntigravityAcpError(
      'INVALID_INPUT',
      'ACP command path must be a non-empty string.',
    );
  }

  const args = options.args ?? DEFAULT_AGY_ARGS;
  assertSafeArgs(args);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new AntigravityAcpError(
      'INVALID_INPUT',
      `Timeout must be a positive finite number of milliseconds (got ${String(timeoutMs)}).`,
    );
  }

  return {
    prompt: options.prompt,
    cwd,
    command,
    args,
    timeoutMs,
  };
}

/**
 * Resolves an incoming ACP `session/request_permission` request by explicitly
 * denying it. Unsupported file-write, shell-execution, and interactive tool
 * permissions are never approved by this read-only bridge.
 */
export function resolvePermissionDenial(
  request: RequestPermissionRequest,
): RequestPermissionResponse {
  const rejectOption =
    request.options.find((option) => option.kind === 'reject_once') ??
    request.options.find((option) => option.kind === 'reject_always');

  if (rejectOption !== undefined) {
    return {
      outcome: {
        outcome: 'selected',
        optionId: rejectOption.optionId,
      },
    };
  }

  return {
    outcome: {
      outcome: 'cancelled',
    },
  };
}

function flattenSelectOptions(
  configOption: SessionConfigOption,
): readonly SessionConfigSelectOption[] {
  if (configOption.type !== 'select') {
    return [];
  }

  const flattened: SessionConfigSelectOption[] = [];
  for (const item of configOption.options) {
    if ('options' in item) {
      flattened.push(...item.options);
    } else {
      flattened.push(item);
    }
  }
  return flattened;
}

function normalizeModelToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

function findMatchingModelOption(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  requestedModel: string,
): { configId: string; value: string } | undefined {
  if (!configOptions) {
    return undefined;
  }

  const modelConfig =
    configOptions.find((option) => option.category === 'model') ??
    configOptions.find((option) => option.id === 'model');

  if (!modelConfig || modelConfig.type !== 'select') {
    return undefined;
  }

  const choices = flattenSelectOptions(modelConfig);
  const exactLower = requestedModel.trim().toLowerCase();
  const normalizedRequested = normalizeModelToken(requestedModel);

  const match =
    choices.find(
      (choice) =>
        choice.value.toLowerCase() === exactLower ||
        choice.name.toLowerCase() === exactLower,
    ) ??
    choices.find(
      (choice) =>
        normalizeModelToken(choice.value) === normalizedRequested ||
        normalizeModelToken(choice.name) === normalizedRequested,
    );

  if (!match) {
    const available = choices
      .map((choice) => `${choice.value} (${choice.name})`)
      .join(', ');
    throw new AntigravityAcpError(
      'PROTOCOL_ERROR',
      `Requested model "${requestedModel}" is not available. Available models: ${available || 'none'}.`,
    );
  }

  return { configId: modelConfig.id, value: match.value };
}

function formatStderrSuffix(stderr: string): string {
  const trimmed = stderr.trim();
  return trimmed.length > 0 ? ` Stderr: ${trimmed}` : '';
}

function startSubprocessTracker(
  spawnFn: SpawnAcpProcess,
  command: string,
  args: readonly string[],
  cwd: string,
  onFatalProcessError: (error: AntigravityAcpError) => void,
): ProcessTracker {
  const child = spawnFn(command, args, {
    cwd,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuffer = '';
  let stderrBytes = 0;
  let processError: AntigravityAcpError | undefined;
  let exited = false;
  let resolveExit: (() => void) | undefined;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  child.stderr.on('data', (chunk: Buffer | string) => {
    if (stderrBytes >= MAX_STDERR_BYTES) {
      return;
    }
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = text.slice(0, remaining);
    stderrBuffer += slice;
    stderrBytes += Buffer.byteLength(slice, 'utf8');
  });

  child.stdin.on('error', () => {
    // Ignore broken-pipe errors while tearing down the child process.
  });

  child.on('error', (err: Error) => {
    exited = true;
    resolveExit?.();
    if (!processError) {
      processError = new AntigravityAcpError(
        'SPAWN_ERROR',
        `Failed to launch Antigravity ACP subprocess (${command}): ${err.message}`,
        { cause: err, stderr: stderrBuffer || undefined },
      );
      onFatalProcessError(processError);
    }
  });

  child.on('exit', (code, signal) => {
    exited = true;
    resolveExit?.();
    if (!processError) {
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${String(code)}`;
      processError = new AntigravityAcpError(
        'PROCESS_EXIT',
        `Antigravity ACP subprocess ${detail} unexpectedly.${formatStderrSuffix(stderrBuffer)}`,
        {
          exitCode: code,
          exitSignal: signal,
          stderr: stderrBuffer || undefined,
        },
      );
      onFatalProcessError(processError);
    }
  });

  const waitForExit = async (waitMs: number): Promise<void> => {
    if (exited || child.exitCode !== null || child.signalCode !== null) {
      await exitPromise;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  };

  const cleanup = async (): Promise<void> => {
    try {
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Ignore cleanup errors on stdin.
    }

    if (exited || child.exitCode !== null || child.signalCode !== null) {
      await exitPromise;
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }

    const forceKillTimer = setTimeout(() => {
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process may have exited concurrently.
        }
      }
    }, PROCESS_TERMINATE_GRACE_MS);
    forceKillTimer.unref();

    await exitPromise;
    clearTimeout(forceKillTimer);
  };

  return {
    child,
    getStderr: () => stderrBuffer,
    getProcessError: () => processError,
    waitForExit,
    cleanup,
  };
}

function createClientApp(
  onPermissionDenied: (request: RequestPermissionRequest) => void,
): ReturnType<typeof client> {
  return client({ name: APP_NAME })
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      onPermissionDenied(params);
      return resolvePermissionDenial(params);
    })
    .onRequest(methods.client.fs.writeTextFile, () => {
      throw RequestError.invalidRequest(
        undefined,
        'File write operations are not permitted by DevBridge.',
      );
    })
    .onRequest(methods.client.fs.readTextFile, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Client file read operations are disabled by DevBridge.',
      );
    })
    .onRequest(methods.client.terminal.create, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Shell/terminal execution is not permitted by DevBridge.',
      );
    })
    .onRequest(methods.client.terminal.output, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Shell/terminal execution is not permitted by DevBridge.',
      );
    })
    .onRequest(methods.client.terminal.waitForExit, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Shell/terminal execution is not permitted by DevBridge.',
      );
    })
    .onRequest(methods.client.terminal.kill, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Shell/terminal execution is not permitted by DevBridge.',
      );
    })
    .onRequest(methods.client.terminal.release, () => {
      throw RequestError.invalidRequest(
        undefined,
        'Shell/terminal execution is not permitted by DevBridge.',
      );
    });
}

function toWebNdJsonStream(
  child: ChildProcessByStdio<NodeWritable, NodeReadable, NodeReadable>,
): Stream {
  const output = Writable.toWeb(
    child.stdin,
  ) as unknown as globalThis.WritableStream<Uint8Array>;
  const input = Readable.toWeb(
    child.stdout,
  ) as unknown as globalThis.ReadableStream<Uint8Array>;
  // Type reference ensures compatibility with Node's web stream declarations.
  void (undefined as unknown as WebReadableStream<Uint8Array> | undefined);
  void (undefined as unknown as WebWritableStream<Uint8Array> | undefined);
  return ndJsonStream(output, input);
}

async function resolveInitialSessionRequest(
  agent: ClientContext,
  cwd: string,
  agentCapabilities: AgentCapabilities | undefined,
  requestedModel: string | undefined,
  cancellationSignal: AbortSignal,
): Promise<NewSessionRequest> {
  const request: NewSessionRequest = {
    cwd,
    mcpServers: [],
  };

  if (
    requestedModel !== undefined &&
    agentCapabilities?.sessionCapabilities?.options !== undefined &&
    agentCapabilities.sessionCapabilities.options !== null
  ) {
    const preview = await agent.request(
      methods.agent.session.options,
      { cwd },
      { cancellationSignal, stopWaitingOnCancel: true },
    );
    const matched = findMatchingModelOption(preview.configOptions, requestedModel);
    if (matched) {
      request.configOptions = [
        {
          configId: matched.configId,
          value: matched.value,
        },
      ];
    }
  }

  return request;
}

/**
 * Runs a single read-only ACP v1 probe against Antigravity (or a provided mock
 * ACP target) by initializing, opening a workspace session, sending a text-only
 * prompt, streaming chunks, and cleanly shutting down.
 */
export async function runAntigravityProbe(
  options: AntigravityProbeOptions,
): Promise<AntigravityProbeResult> {
  const { prompt, cwd, command, args, timeoutMs } = validateOptions(options);

  if (options.signal?.aborted) {
    throw new AntigravityCancelledError();
  }

  const metadata = getPackageMetadata();
  const clientInfo: Implementation = options.clientInfo ?? {
    name: APP_NAME,
    version: metadata.version,
  };

  const operationAbort = new AbortController();
  let activeAbortError: AntigravityAcpError | undefined;
  let permissionDenials = 0;

  const clientApp = createClientApp((permissionRequest) => {
    permissionDenials += 1;
    options.onPermissionDenied?.(permissionRequest);
  });

  let tracker: ProcessTracker | undefined;
  let connection: ReturnType<typeof clientApp.connect> | undefined;
  let activeSessionId: string | undefined;
  let activeAgent: ClientContext | undefined;
  let pendingCancelNotification: Promise<void> | undefined;

  const abortWithError = (err: AntigravityAcpError): void => {
    if (!activeAbortError) {
      activeAbortError = err;
    }
    if (activeAgent && activeSessionId && !pendingCancelNotification) {
      pendingCancelNotification = activeAgent
        .notify(methods.agent.session.cancel, { sessionId: activeSessionId })
        .catch(() => {});
    }
    if (!operationAbort.signal.aborted) {
      operationAbort.abort(err);
    }
  };

  const onExternalAbort = (): void => {
    abortWithError(new AntigravityCancelledError());
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutTimer = setTimeout(() => {
    abortWithError(new AntigravityTimeoutError(timeoutMs));
  }, timeoutMs);
  timeoutTimer.unref();

  try {
    let connectTarget: Stream | AgentApp;
    if (options.target !== undefined) {
      connectTarget = options.target;
    } else {
      const spawnFn = options.spawnProcess ?? defaultSpawnProcess;
      tracker = startSubprocessTracker(spawnFn, command, args, cwd, (err) => {
        connection?.close(err);
      });
      connectTarget = toWebNdJsonStream(tracker.child);
    }

    connection =
      'readable' in connectTarget
        ? clientApp.connect(connectTarget)
        : clientApp.connect(connectTarget);
    const agent = connection.agent;
    activeAgent = agent;

    const requestOptions = {
      cancellationSignal: operationAbort.signal,
      stopWaitingOnCancel: true,
    } as const;

    const initResponse = await agent.request(
      methods.agent.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
        clientInfo,
      },
      requestOptions,
    );

    if (initResponse.protocolVersion !== PROTOCOL_VERSION) {
      throw new AntigravityAcpError(
        'PROTOCOL_ERROR',
        `Unsupported ACP protocol version ${String(initResponse.protocolVersion)}; expected ${String(PROTOCOL_VERSION)}.`,
      );
    }

    const initialSessionRequest = await resolveInitialSessionRequest(
      agent,
      cwd,
      initResponse.agentCapabilities,
      options.model,
      operationAbort.signal,
    );

    const session = await agent
      .buildSession(initialSessionRequest)
      .start(requestOptions);

    try {
      activeSessionId = session.sessionId;
      let configOptions = session.newSessionResponse.configOptions;

      if (
        options.model !== undefined &&
        initialSessionRequest.configOptions === undefined
      ) {
        const matched = findMatchingModelOption(configOptions, options.model);
        if (!matched) {
          throw new AntigravityAcpError(
            'PROTOCOL_ERROR',
            `Agent does not advertise selectable model options for "${options.model}".`,
          );
        }
        const updated = await agent.request(
          methods.agent.session.setConfigOption,
          {
            sessionId: session.sessionId,
            configId: matched.configId,
            value: matched.value,
          },
          requestOptions,
        );
        configOptions = updated.configOptions;
      }

      const chunks: string[] = [];
      const promptPromise = session.prompt(prompt, requestOptions);

      let stopReason: StopReason | undefined;
      while (stopReason === undefined) {
        const message = await session.nextUpdate();
        if (message.kind === 'stop') {
          stopReason = message.stopReason;
          break;
        }

        options.onUpdate?.(message.update);
        if (
          message.update.sessionUpdate === 'agent_message_chunk' &&
          message.update.content.type === 'text'
        ) {
          const text = message.update.content.text;
          chunks.push(text);
          options.onChunk?.(text);
        }
      }

      await promptPromise;

      if (
        initResponse.agentCapabilities?.sessionCapabilities?.close !== undefined &&
        initResponse.agentCapabilities.sessionCapabilities.close !== null
      ) {
        await agent
          .request(
            methods.agent.session.close,
            { sessionId: session.sessionId },
            requestOptions,
          )
          .catch(() => {});
      }

      return {
        protocolVersion: initResponse.protocolVersion,
        agentInfo: initResponse.agentInfo,
        agentCapabilities: initResponse.agentCapabilities,
        sessionId: session.sessionId,
        stopReason,
        responseText: chunks.join(''),
        chunks,
        permissionDenials,
        configOptions,
      };
    } finally {
      session.dispose();
    }
  } catch (error: unknown) {
    if (pendingCancelNotification !== undefined) {
      await pendingCancelNotification;
    }
    if (activeAbortError) {
      throw activeAbortError;
    }
    if (tracker && !tracker.getProcessError()) {
      // Child stdout EOF can arrive just before Node emits the process 'exit' event.
      await tracker.waitForExit(150);
    }
    const processErr = tracker?.getProcessError();
    if (processErr) {
      throw processErr;
    }
    if (error instanceof AntigravityAcpError) {
      throw error;
    }
    const stderrSuffix = tracker ? formatStderrSuffix(tracker.getStderr()) : '';
    const message = error instanceof Error ? error.message : String(error);
    throw new AntigravityAcpError(
      'PROTOCOL_ERROR',
      `Antigravity ACP probe failed: ${message}${stderrSuffix}`,
      {
        cause: error,
        stderr: tracker?.getStderr() || undefined,
      },
    );
  } finally {
    clearTimeout(timeoutTimer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    if (pendingCancelNotification !== undefined) {
      await pendingCancelNotification;
    }
    connection?.close();
    if (tracker) {
      await tracker.cleanup();
    }
  }
}
