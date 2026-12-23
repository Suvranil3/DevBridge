# DevBridge

**Secure AI-to-IDE Communication and Orchestration Bridge**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%5E24.0.0%20%7C%7C%20%5E26.0.0-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.1%20Strict%20ESM-3178C6.svg)](tsconfig.json)
[![ACP v1](https://img.shields.io/badge/Protocol-ACP%20v1-6f42c1.svg)](https://agentclientprotocol.com)

DevBridge is a TypeScript ESM CLI and orchestration bridge built to connect external developer tooling with local AI IDE agent servers over the [Agent Client Protocol (ACP)](https://agentclientprotocol.com). Its current milestone delivers a hardened, read-only ACP v1 client for the Antigravity CLI (`agy`) with strict capability restrictions, explicit permission denial, real-time response streaming, and deterministic subprocess cleanup.

---

## Problem Statement

Connecting external clients—such as browser extensions, automation runners, or lightweight developer tools—to local AI coding agents introduces sharp security and reliability challenges:

- **Unsafe execution defaults**: Ad-hoc wrappers frequently invoke shells (`shell: true`) or bypass safety checks (`--dangerously-skip-permissions`), exposing local filesystems and terminals to unintended side effects.
- **Unstructured process management**: Spawning CLI agents without proper JSON-RPC framing, timeouts, cooperative cancellation, or signal cleanup leaves orphaned subprocesses and stalled workflows.
- **Protocol drift**: Integrating directly with private or unstable agent flags couples tools tightly to a single CLI rather than using a standard, typed protocol.

DevBridge addresses these gaps by building on the official `@agentclientprotocol/sdk` stable ACP v1 contract with strict TypeScript types, zero shell interpolation, and deny-by-default client capabilities.

---

## Key Features (Currently Implemented)

- **Strict TypeScript ESM CLI Foundation**: Executable Node.js CLI (`devbridge`) built with `NodeNext` ESM modules, strict type checking (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), and zero runtime dependencies beyond `@agentclientprotocol/sdk`.
- **Antigravity ACP v1 Client (`src/adapters/antigravity/acpClient.ts`)**:
  - Launches `$HOME/.local/bin/agy acp --sandbox --stdio` directly with `shell: false` and stdio pipes.
  - Performs the ACP v1 `initialize` handshake and verifies protocol version `1`.
  - Creates a workspace-scoped session (`session/new`) and optionally selects a model via `session/options` or `session/set_config_option`.
  - Sends text-only prompts (`session/prompt`) and streams `agent_message_chunk` text updates in real time.
  - Gracefully closes sessions (`session/close`) when supported and disposes active session routing in a `finally` block.
- **Defense-in-Depth Permission Enforcement**:
  - Rejects `--dangerously-skip-permissions` before spawning any subprocess.
  - Advertises read-only client capabilities (`fs.readTextFile: false`, `fs.writeTextFile: false`, `terminal: false`).
  - Denies all `session/request_permission` requests and rejects direct `fs/*` and `terminal/*` client requests.
- **Robust Failure, Timeout, and Cancellation Handling**:
  - Typed error hierarchy (`AntigravityAcpError`, `AntigravityTimeoutError`, `AntigravityCancelledError`).
  - Configurable timeouts and `AbortSignal` / `SIGINT` / `SIGTERM` cooperative cancellation (`session/cancel` and `$/cancel_request` with `stopWaitingOnCancel: true`).
  - Bounded `stderr` diagnostic capture (`16 KiB`) and guaranteed subprocess cleanup (`SIGTERM` with `500 ms` `SIGKILL` escalation).
- **Automated Test Suite**: Mock-based unit and integration tests using Node's built-in `node:test` runner, covering both in-process `agent()` streams and real stdio subprocess pipes.

---

## Architecture Overview

```mermaid
flowchart LR
    CLI["DevBridge CLI (src/cli)"] --> Adapter["Antigravity ACP Client (src/adapters/antigravity)"]
    Adapter -->|"Readable.toWeb / Writable.toWeb + ndJsonStream"| SDK["@agentclientprotocol/sdk (ACP v1)"]
    SDK -->|"JSON-RPC 2.0 over stdio (shell: false)"| AGY["Antigravity Server (agy acp --sandbox --stdio)"]
    Adapter -.->|"Deny fs/*, terminal/*, permissions"| SDK
    Core["Core Orchestration Placeholder (src/core)"] -.->|"Planned"| CLI
```

### How the Antigravity ACP Integration Works

1. **Validation & Guardrails**: `runAntigravityProbe` validates the prompt, resolves the workspace `cwd` to an absolute path, validates `timeoutMs`, checks for pre-aborted signals, and refuses `--dangerously-skip-permissions`.
2. **Subprocess & Stream Setup**: Spawns the `agy` binary with `shell: false` and `['pipe', 'pipe', 'pipe']` stdio, wrapping `stdin` and `stdout` with Node's Web Stream adapters and `ndJsonStream`.
3. **ACP v1 Handshake (`initialize`)**: Connects a `ClientApp` configured with deny-only permission and filesystem/terminal handlers, sending `protocolVersion: 1` and disabled `fs`/`terminal` capabilities.
4. **Session Creation (`session/new`)**: Uses `agent.buildSession(request).start(requestOptions)` with `cancellationSignal` and `stopWaitingOnCancel: true` so stalled session creation can be cancelled or timed out cleanly.
5. **Prompt & Streaming (`session/prompt` / `session/update`)**: Sends a text content block, reads `session.nextUpdate()` until the `stop` message arrives, forwards `agent_message_chunk` text chunks to `onChunk`, and collects the complete response.
6. **Teardown**: Closes the ACP session if supported, calls `session.dispose()` in the inner `finally`, and clears timers, removes signal listeners, closes the JSON-RPC connection, and terminates the subprocess in the outer `finally`.

---

## Security & Permission-Handling Approach

DevBridge treats the AI agent boundary as untrusted by default during read-only probes:

- **No Shell Execution**: Subprocesses are launched directly via `node:child_process` `spawn` with `shell: false`.
- **No Permission Bypass**: Passing `--dangerously-skip-permissions` throws an `INVALID_INPUT` error prior to process creation.
- **Disabled Client Capabilities**: The client advertises `fs: { readTextFile: false, writeTextFile: false }` and `terminal: false` during `initialize`.
- **Active Request Denial**:
  - `session/request_permission` requests are answered via `resolvePermissionDenial`, selecting `reject_once`, falling back to `reject_always`, or returning `{ outcome: 'cancelled' }` if no reject option is offered.
  - Direct client-side `fs/write_text_file`, `fs/read_text_file`, and `terminal/*` requests throw `RequestError.invalidRequest`.

---

## Technology Stack

- **Runtime**: Node.js (`^24.0.0 || ^26.0.0`), ESM (`"type": "module"`)
- **Language**: TypeScript (`^7.1.2`) with `NodeNext`, `ES2022`, `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`
- **Protocol SDK**: `@agentclientprotocol/sdk` (`^2.16.0`, stable ACP v1 client API)
- **CLI & Testing**: Node built-ins (`node:util` `parseArgs`, `node:test`, `node:assert/strict`, `node:child_process`, `node:stream`)

---

## Project Directory Structure

```text
DevBridge/
├── package.json
├── package-lock.json
├── tsconfig.json
├── LICENSE
├── README.md
├── src/
│   ├── index.ts                          # Executable CLI entrypoint (#!/usr/bin/env node)
│   ├── cli/
│   │   ├── help.ts                       # Top-level and subcommand help formatting
│   │   ├── index.ts                      # CLI barrel exports
│   │   └── run.ts                        # Argument parsing and command dispatch
│   ├── adapters/
│   │   └── antigravity/
│   │       ├── acpClient.ts              # Sandboxed ACP v1 client, streaming, cancellation
│   │       └── index.ts                  # Adapter exports
│   ├── core/
│   │   └── index.ts                      # Placeholder for future core orchestration
│   └── shared/
│       ├── index.ts                      # Shared exports
│       └── metadata.ts                   # Package metadata loader
└── tests/
    ├── acpClient.test.mjs                # Mock ACP client, streaming, permission, & failure tests
    ├── cli.test.mjs                      # CLI flags, help, validation, & streaming tests
    └── fixtures/
        └── mock-acp-agent.mjs            # Mock stdio ACP server for subprocess tests
```

---

## Prerequisites & Installation (Ubuntu / Linux)

### Prerequisites

- **Node.js**: `24.x` or `26.x` (tested on `v24.20.0` with npm `11.19.0`)
- **Git**
- **Antigravity CLI (`agy`)**: Required only for live `devbridge antigravity probe` runs (installed at `~/.local/bin/agy`). Build, typecheck, and automated tests run without `agy`.

### Installation

```bash
git clone https://github.com/Suvranil3/DevBridge.git
cd DevBridge
npm install
npm run build
```

Optional global/local link for invoking `devbridge` directly from your shell:

```bash
npm link
```

---

## Build, Typecheck, Test, and Run Commands

```bash
# Type-check TypeScript sources without emitting files
npm run typecheck

# Compile src/ to dist/ (with source maps, declarations, and executable entrypoint)
npm run build

# Run the automated test suite (node --test)
npm test

# Remove compiled dist/ artifacts
npm run clean

# Audit npm dependencies
npm audit
```

---

## CLI Usage Examples

Display top-level help or version:

```bash
./dist/index.js --help
./dist/index.js --version
```

Display Antigravity command and `probe` subcommand help:

```bash
./dist/index.js antigravity --help
./dist/index.js antigravity probe --help
```

Send a read-only prompt and stream the response to `stdout`:

```bash
./dist/index.js antigravity probe --prompt "Hello Antigravity"
```

Request a specific model, workspace directory, timeout, and structured JSON output:

```bash
./dist/index.js antigravity probe \
  --prompt "Reply exactly: DevBridge is successfully connected to Antigravity." \
  --model "Gemini Hydrogen" \
  --cwd /path/to/workspace \
  --timeout 60000 \
  --json
```

---

## Verified Test & Probe Results

Verified locally on Node.js `v24.20.0`:

- **Typecheck & Build**: `npm run typecheck` and `npm run build` exit with code `0`.
- **Automated Tests (`npm test`)**: `18/18` tests passing across `2` suites (`12` in `tests/acpClient.test.mjs`, `6` in `tests/cli.test.mjs`), covering ACP initialization, session creation, prompt delivery, streaming chunks, permission denial, optional model selection, `AbortSignal` cancellation, timeouts (including stalled `session/new`), subprocess spawn safety, stdio pipes, crash/stderr reporting, and CLI argument handling.
- **Security Audit (`npm audit`)**: `0` vulnerabilities reported.
- **Live Read-Only ACP Probe**: Verified against `Antigravity ACP Server` `1.6.3` (`protocolVersion: 1`, model `gemini-4-hydrogen` / `Gemini Hydrogen`, `stopReason: "end_turn"`, `permissionDenials: 0`).

---

## Current Limitations

- **Chrome Extension & Browser Integration Not Implemented**: Browser messaging, extension UI, and Chrome-to-IDE bridging are not implemented yet.
- **Core Orchestration Placeholder**: `src/core/index.ts` is currently a placeholder module reserved for upcoming bridge orchestration logic.
- **Read-Only Single-Prompt Probe Only**: The CLI currently supports single-turn read-only text probes (`antigravity probe`); multi-turn sessions, interactive authentication, and policy-controlled file/terminal capabilities are not yet implemented.
- **Linux-Oriented Default Binary Path**: `DEFAULT_AGY_COMMAND` defaults to `$HOME/.local/bin/agy`, though callers can override `command` programmatically.

---

## Roadmap

- Implement core session orchestration and message routing in `src/core/`.
- Add multi-turn session lifecycle management and structured event streaming.
- Introduce configurable, auditable permission policies for controlled workspace capabilities.
- Build the Chrome extension and secure local native-messaging / bridge transport.
- Add configurable binary discovery (`PATH` / environment variable) and CLI `--command` override.

---

## Contributing

Contributions, bug reports, and design feedback are welcome:

1. Fork the repository and create a feature branch from `main`.
2. Ensure changes follow the strict TypeScript configuration (`npm run typecheck`) and build cleanly (`npm run build`).
3. Add or update automated tests in `tests/` and verify `npm test` passes.
4. Do not introduce unnecessary dependencies or commit secrets or generated `dist/` / `node_modules/` artifacts.

---

## License

This project is licensed under the **MIT License**. See [LICENSE](LICENSE) for full details.
