import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The synchronizer resolves `os.homedir()` for the Claude folder, so HOME has to
// point at the fixture home before any module is imported.
const fixtureHome = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-home-'));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;

const { ClaudeSessionSynchronizer } = await import(
  '@/modules/providers/list/claude/claude-session-synchronizer.provider.js'
);
const { closeConnection, initializeDatabase, sessionsDb } = await import('@/modules/database/index.js');

process.on('exit', () => {
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = previousUserProfile;
  }
});

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-sync-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const PROJECT_PATH = '/workspace/demo-project';

/**
 * Writes one Claude transcript under the fixture home and returns its path.
 *
 * The file's modification time is set separately from the rows, so a test can
 * tell which of the two the indexed `updated_at` came from.
 */
async function writeTranscript(
  sessionId: string,
  rows: Record<string, unknown>[],
  modifiedAt: Date
): Promise<string> {
  const projectDirectory = path.join(fixtureHome, '.claude', 'projects', 'demo-project');
  await mkdir(projectDirectory, { recursive: true });
  const filePath = path.join(projectDirectory, `${sessionId}.jsonl`);
  await writeFile(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
  await utimes(filePath, modifiedAt, modifiedAt);
  return filePath;
}

test('indexes a Claude session with the last conversation timestamp, not the file mtime', async () => {
  await withIsolatedDatabase(async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const lastMessageAt = '2026-12-18T09:38:32.000Z';
    const filePath = await writeTranscript(
      sessionId,
      [
        {
          type: 'user',
          sessionId,
          cwd: PROJECT_PATH,
          timestamp: '2026-12-18T09:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          sessionId,
          cwd: PROJECT_PATH,
          timestamp: lastMessageAt,
          message: { role: 'assistant', content: 'hi' },
        },
        // Bookkeeping rows an idle CLI appends without a timestamp: they move
        // the mtime but say nothing about the conversation.
        { type: 'permission-mode', sessionId, permissionMode: 'acceptEdits' },
        { type: 'artifact-autoreact-ledger', sessionId },
        // Meta rows are not conversation either, even when they carry a time.
        {
          type: 'user',
          sessionId,
          isMeta: true,
          timestamp: '2026-12-19T10:00:00.000Z',
          message: { role: 'user', content: '<local-command-caveat>' },
        },
      ],
      new Date('2026-12-20T00:47:01.000Z')
    );

    const indexed = await new ClaudeSessionSynchronizer().synchronizeFile(filePath);
    assert.equal(indexed, sessionId);

    const row = sessionsDb.getSessionByProviderSessionId(sessionId);
    assert.equal(row?.updated_at, lastMessageAt);
  });
});

test('falls back to the file mtime when a transcript has no conversation row', async () => {
  await withIsolatedDatabase(async () => {
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const modifiedAt = new Date('2026-12-20T00:47:01.000Z');
    const filePath = await writeTranscript(
      sessionId,
      [
        // A transcript with no conversation row still carries the session and
        // project on its bookkeeping rows.
        {
          type: 'permission-mode',
          sessionId,
          cwd: PROJECT_PATH,
          permissionMode: 'acceptEdits',
        },
        { type: 'artifact-autoreact-ledger', sessionId },
      ],
      modifiedAt
    );

    await new ClaudeSessionSynchronizer().synchronizeFile(filePath);

    const row = sessionsDb.getSessionByProviderSessionId(sessionId);
    assert.equal(row?.updated_at, modifiedAt.toISOString());
  });
});
