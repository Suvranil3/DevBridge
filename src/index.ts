#!/usr/bin/env node

import { runCli } from './cli/index.js';

const abortController = new AbortController();

const handleSignal = (): void => {
  abortController.abort();
};

process.once('SIGINT', handleSignal);
process.once('SIGTERM', handleSignal);

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    signal: abortController.signal,
  });
} catch (error: unknown) {
  const message =
    error instanceof Error ? error.message : 'An unexpected fatal error occurred.';
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
} finally {
  process.off('SIGINT', handleSignal);
  process.off('SIGTERM', handleSignal);
}
