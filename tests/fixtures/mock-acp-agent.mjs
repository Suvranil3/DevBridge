import { Readable, Writable } from 'node:stream';
import {
  PROTOCOL_VERSION,
  agent,
  methods,
  ndJsonStream,
} from '@agentclientprotocol/sdk';

const mode = process.argv[2] ?? 'success';

if (mode === 'crash-with-stderr') {
  process.stderr.write('simulated fatal startup failure\n');
  process.exit(42);
}

const server = agent({ name: 'mock-agy-stdio' })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'mock-agy-stdio', version: '0.0.1' },
    agentCapabilities: {
      sessionCapabilities: {
        close: {},
      },
    },
  }))
  .onRequest(methods.agent.session.new, () => ({
    sessionId: 'stdio-session-1',
  }))
  .onRequest(methods.agent.session.close, () => ({}))
  .onRequest(methods.agent.session.prompt, async ({ params, client, signal }) => {
    if (mode === 'hang') {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    }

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
        content: { type: 'text', text: 'from stdio mock!' },
      },
    });

    return { stopReason: 'end_turn' };
  });

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

server.connect(stream);
