import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The live stream of a compaction: the boundary carries the numbers, then the
 * summary arrives as a synthetic user message. Only the transcript copy of
 * that row carries `isCompactSummary`, so the runtime has to recognise it from
 * the boundary to fold it into the compaction row instead of showing the whole
 * summary as a user bubble.
 */

const SESSION_ID = 'claude-compact-live-1';
const NATIVE_ID = 'native-compact-live-1';

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const boundary = () => ({
  type: 'system',
  subtype: 'compact_boundary',
  session_id: NATIVE_ID,
  uuid: 'boundary-1',
  compact_metadata: { trigger: 'auto', pre_tokens: 335_402, post_tokens: 10_120, duration_ms: 142_000 },
});
const summary = (text = 'This session is being continued from a previous conversation that ran out of context.') => ({
  type: 'user',
  session_id: NATIVE_ID,
  parent_tool_use_id: null,
  uuid: 'summary-1',
  isReplay: false,
  isSynthetic: true,
  message: { role: 'user', content: text },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });

async function runStream(messages: Array<Record<string, unknown>>): Promise<NormalizedMessage[]> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-compact-live-'));
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => { for await (const _message of prompt) { /* the CLI reads its stdin */ } })();
    const iterator = (async function* () {
      for (const message of messages) {
        yield message;
      }
    })();
    return Object.assign(iterator, {
      interrupt: async () => {},
      stopTask: async () => {},
    });
  };
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    await queryClaudeSDK('hello', { sessionId: SESSION_ID, cwd }, writer as never, context);
    return sent;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test('the summary after a compact boundary is a folded assistant row, not a user bubble', async () => {
  const sent = await runStream([init(), boundary(), summary(), result()]);

  const row = sent.find((message) => (message.content ?? '').startsWith('This session is being continued'));
  assert.ok(row, 'the summary reached the client');
  assert.equal(row.role, 'assistant');
  assert.equal(row.isCompactSummary, true);
});

test('a synthetic user message with no boundary before it stays a user row', async () => {
  const sent = await runStream([init(), summary('Synthetic note without a compaction.'), result()]);

  const row = sent.find((message) => (message.content ?? '').startsWith('Synthetic note'));
  assert.ok(row, 'the message reached the client');
  assert.equal(row.role, 'user');
  assert.equal(row.isCompactSummary, undefined);
});
