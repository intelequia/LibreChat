const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const {
  getCleanupAuditLimits,
  getFileAuditEntry,
  openCleanupAudit,
} = require('../int-clean-cron/cleanup-audit');

describe('cleanup audit', () => {
  let directory;
  const startedAt = new Date('2026-12-17T06:00:00Z');
  const today = 'intelewriter-cleanup-2026-12-17.jsonl';

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-audit-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  function open(settings = {}) {
    return openCleanupAudit({
      directory,
      startedAt,
      ...getCleanupAuditLimits(365, {}),
      ...settings,
    });
  }

  async function readEntries() {
    const contents = await fs.readFile(path.join(directory, today), 'utf8');
    return contents.trimEnd().split('\n').filter(Boolean).map(JSON.parse);
  }

  it('defaults to the data retention interval and a one-gigabyte budget, with validated overrides', () => {
    expect(getCleanupAuditLimits(365, {})).toEqual({
      retentionDays: 365,
      maxBytes: 1_000_000_000,
      dailyMaxBytes: 1_000_000_000,
    });
    expect(
      getCleanupAuditLimits(365, {
        CLEANUP_LOG_MAX_BYTES: '4000',
        CLEANUP_LOG_MAX_DAILY_BYTES: '3000',
      }),
    ).toEqual({ retentionDays: 365, maxBytes: 4000, dailyMaxBytes: 3000 });
    expect(() => getCleanupAuditLimits(365, { CLEANUP_LOG_MAX_BYTES: 'unlimited' })).toThrow(
      'CLEANUP_LOG_MAX_BYTES',
    );
  });

  it('prunes expired days without touching unrelated files and appends successive runs to today', async () => {
    const expired = 'intelewriter-cleanup-2025-12-17.jsonl';
    const kept = 'intelewriter-cleanup-2025-12-18.jsonl';
    for (const filename of [expired, kept, 'other-service.log']) {
      await fs.writeFile(path.join(directory, filename), 'old\n');
    }
    for (const status of ['completed', 'no_data']) {
      const audit = await open();
      try {
        await audit.finish({ event: 'run_finished', status });
      } finally {
        await audit.close();
      }
    }
    expect(await fs.readdir(directory)).toEqual(
      expect.arrayContaining([kept, today, 'other-service.log']),
    );
    await expect(fs.stat(path.join(directory, expired))).rejects.toMatchObject({ code: 'ENOENT' });
    const entries = await readEntries();
    expect(entries.map(({ status }) => status)).toEqual(['completed', 'no_data']);
    expect(entries[0].runId).not.toBe(entries[1].runId);
    expect((await fs.stat(path.join(directory, today))).mode & 0o777).toBe(0o600);
  });

  it('evicts the oldest managed logs first without counting or deleting legacy logs', async () => {
    const oldest = 'intelewriter-cleanup-2026-12-15.jsonl';
    const newer = 'intelewriter-cleanup-2026-12-16.jsonl';
    const legacy = 'intelewriter-cleanup.log';
    for (const filename of [oldest, newer, legacy]) {
      await fs.writeFile(path.join(directory, filename), 'x'.repeat(800));
    }
    await fs.utimes(path.join(directory, legacy), startedAt, startedAt);
    const audit = await open({ maxBytes: 2500, dailyMaxBytes: 2500 });
    try {
      await audit.record({ event: 'run_started' });
      await audit.finish({ event: 'run_finished' });
    } finally {
      await audit.close();
    }
    const files = await fs.readdir(directory);
    expect(files).not.toContain(oldest);
    expect(files).toEqual(expect.arrayContaining([newer, legacy, today]));
    expect(await fs.readFile(path.join(directory, legacy), 'utf8')).toBe('x'.repeat(800));
  });

  it('refuses another writer and stops before an operation when there is no audit space', async () => {
    const audit = await open({ dailyMaxBytes: 1500 });
    const remove = jest.fn(async () => true);
    try {
      await expect(open()).rejects.toThrow('Another cleanup run');
      await expect(
        audit.checkCapacity([{ event: 'file_deleted', filename: 'x'.repeat(512) }]),
      ).rejects.toThrow('audit limit');
      await expect(
        audit.recordDeletion({ event: 'file_deleted', filename: 'x'.repeat(512) }, remove, Boolean),
      ).rejects.toThrow('audit limit');
      expect(remove).not.toHaveBeenCalled();
      await audit.finish({ event: 'run_finished', status: 'failed' });
    } finally {
      await audit.close();
    }
    expect(await readEntries()).toEqual([expect.objectContaining({ status: 'failed' })]);
    const next = await open();
    await next.close();
  });

  it('checks free filesystem space before cleanup and separates a prior interrupted line', async () => {
    const fragment = '{"event":"run_';
    await fs.writeFile(path.join(directory, today), fragment);
    const audit = await open();
    try {
      jest.spyOn(fs, 'statfs').mockResolvedValueOnce({ bsize: 4096n, bavail: 0n });
      await expect(audit.checkCapacity([])).rejects.toThrow('Not enough free disk space');
      await audit.finish({ event: 'run_finished', status: 'failed' });
    } finally {
      await audit.close();
    }
    const [prior, next] = (await fs.readFile(path.join(directory, today), 'utf8')).split('\n');
    expect(prior).toBe(fragment);
    expect(JSON.parse(next)).toMatchObject({ event: 'run_finished', status: 'failed' });
  });

  it('records only confirmed operations and includes an allowlist of file metadata', async () => {
    const fileRecord = {
      _id: 'rec1',
      file_id: 'file1',
      filename: 'folder\\monthly.csv',
      user: 'user1',
      conversationId: 'chat1',
      bytes: 42,
      filepath: '/uploads/user1/private-path',
      metadata: { token: 'not-for-audit' },
    };
    const deletion = getFileAuditEntry({ event: 'file_deleted', fileRecord, sizeBytes: 43 });
    const audit = await open();
    try {
      await audit.recordDeletion({ ...deletion, fileId: 'other' }, async () => false, Boolean);
      await audit.recordDeletion(deletion, async () => true, Boolean);
    } finally {
      await audit.close();
    }
    expect(await readEntries()).toEqual([
      {
        event: 'file_deleted',
        filename: 'monthly.csv',
        fileId: 'file1',
        recordId: 'rec1',
        chatId: 'chat1',
        ownerId: 'user1',
        sizeBytes: 43,
        timestamp: expect.any(String),
        runId: expect.any(String),
      },
    ]);
  });
});
