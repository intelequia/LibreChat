const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { FileContext, FileSources } = require('librechat-data-provider');

jest.mock('../connect', () => jest.fn());
jest.mock('mongoose', () => ({}));
jest.mock('@librechat/data-schemas', () => ({ createModels: jest.fn() }));
jest.mock('../clean-chats-files', () => ({
  ...jest.requireActual('../clean-chats-files'),
  deleteEligibleLocalFiles: jest.fn(),
}));
jest.mock('../int-clean-cron/cleanup-audit', () => ({
  ...jest.requireActual('../int-clean-cron/cleanup-audit'),
  openCleanupAudit: jest.fn(),
}));

const { createModels } = require('@librechat/data-schemas');
const { deleteEligibleLocalFiles } = require('../clean-chats-files');
const { openCleanupAudit } = require('../int-clean-cron/cleanup-audit');
const realFiles = jest.requireActual('../clean-chats-files');
const realAudit = jest.requireActual('../int-clean-cron/cleanup-audit');

const models = {
  Agent: { find: jest.fn() },
  Assistant: { find: jest.fn() },
  Conversation: { find: jest.fn(), countDocuments: jest.fn(), findOneAndDelete: jest.fn() },
  File: { find: jest.fn(), deleteOne: jest.fn() },
  Message: { find: jest.fn(), countDocuments: jest.fn(), deleteMany: jest.fn() },
  SharedLink: { countDocuments: jest.fn(), deleteMany: jest.fn() },
};
createModels.mockReturnValue(models);
const { cleanChats } = require('../clean-chats');

function query(value) {
  const result = { lean: async () => value };
  result.select = () => result;
  result.limit = () => result;
  return result;
}

describe('chat cleanup audit integration', () => {
  const startedAt = new Date('2026-12-17T06:00:00Z');
  const first = { _id: 'doc1', conversationId: 'old-chat', user: 'user1', tenantId: 'tenant1' };
  const changed = { _id: 'doc2', conversationId: 'old-chat', user: 'user2', tenantId: 'tenant2' };
  let directory;
  let settings;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clean-chats-'));
    settings = {};
    openCleanupAudit.mockImplementation((options) =>
      realAudit.openCleanupAudit({ ...options, directory, startedAt, ...settings }),
    );
    deleteEligibleLocalFiles.mockImplementation((records, options) =>
      realFiles.deleteEligibleLocalFiles(records, {
        ...options,
        uploadsPath: path.join(directory, 'uploads'),
        imagesPath: path.join(directory, 'images'),
      }),
    );
    models.Agent.find.mockImplementation(() => query([]));
    models.Assistant.find.mockImplementation(() => query([]));
    models.Conversation.find.mockImplementation((filter) =>
      query(filter.isArchived ? [] : [first, changed]),
    );
    models.Conversation.countDocuments.mockImplementation(async (filter) =>
      filter.isArchived ? 0 : 2,
    );
    models.Conversation.findOneAndDelete.mockImplementation(({ _id }) =>
      query(_id === first._id ? first : null),
    );
    models.File.find.mockImplementation(() => query([]));
    models.File.deleteOne.mockResolvedValue({ deletedCount: 1 });
    models.Message.find.mockImplementation(() => query([]));
    models.Message.countDocuments.mockResolvedValue(3);
    models.Message.deleteMany.mockResolvedValue({ deletedCount: 2 });
    models.SharedLink.countDocuments.mockResolvedValue(1);
    models.SharedLink.deleteMany.mockResolvedValue({ deletedCount: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function entries() {
    const text = await fs.readFile(
      path.join(directory, 'intelewriter-cleanup-2026-12-17.jsonl'),
      'utf8',
    );
    return text.trimEnd().split('\n').map(JSON.parse);
  }

  it('audits only acknowledged chats and scopes dependent removals to that owner and tenant', async () => {
    expect(await cleanChats(['365', '-y'])).toBe(0);
    const scope = { conversationId: 'old-chat', user: 'user1', tenantId: 'tenant1' };
    expect(models.Conversation.findOneAndDelete).toHaveBeenCalledWith({
      ...scope,
      _id: 'doc1',
      updatedAt: { $lt: expect.any(Date) },
      $or: [{ isArchived: { $exists: false } }, { isArchived: false }],
    });
    expect(models.Message.deleteMany.mock.calls).toEqual([[{ $or: [scope] }]]);
    expect(models.SharedLink.deleteMany.mock.calls).toEqual([[{ $or: [scope] }]]);
    expect(await entries()).toEqual([
      expect.objectContaining({ event: 'run_started', retentionDays: 365 }),
      expect.objectContaining({
        event: 'chat_deleted',
        chatId: 'old-chat',
        ownerId: 'user1',
        recordId: 'doc1',
      }),
      expect.objectContaining({
        event: 'run_finished',
        status: 'completed',
        chatsDeleted: 1,
        messagesDeleted: 2,
        sharedLinksDeleted: 1,
      }),
    ]);
  });

  it('records a failed run and leaves all domain data untouched when the batch will not fit', async () => {
    settings.dailyMaxBytes = 1500;
    expect(await cleanChats(['365', '-y'])).toBe(1);
    expect(models.Conversation.findOneAndDelete).not.toHaveBeenCalled();
    expect(models.Message.deleteMany).not.toHaveBeenCalled();
    expect(models.SharedLink.deleteMany).not.toHaveBeenCalled();
    expect(models.File.deleteOne).not.toHaveBeenCalled();
    expect(await entries()).toEqual([
      expect.objectContaining({ event: 'run_started' }),
      expect.objectContaining({
        event: 'run_finished',
        status: 'failed',
        reason: 'audit_capacity',
      }),
    ]);
  });

  it('distinguishes confirmed physical and metadata-only deletions and preserves retained files', async () => {
    const uploads = path.join(directory, 'uploads');
    const old = new Date('2024-01-01T00:00:00Z');
    await fs.mkdir(uploads);
    for (const name of ['report.csv', 'retained.csv']) {
      const location = path.join(uploads, name);
      await fs.writeFile(location, 'data\n');
      await fs.utimes(location, old, old);
    }
    const file = {
      ...first,
      _id: 'file-doc',
      file_id: 'file1',
      filename: 'report.csv',
      filepath: '/uploads/report.csv',
      updatedAt: old,
      bytes: 42,
      context: FileContext.message_attachment,
      source: FileSources.local,
    };
    const missing = {
      ...file,
      _id: 'missing-doc',
      file_id: 'file2',
      filename: 'missing.csv',
      filepath: '/uploads/missing.csv',
    };
    const retained = {
      ...file,
      ...changed,
      _id: 'retained-doc',
      file_id: 'file3',
      filename: 'retained.csv',
      filepath: '/uploads/retained.csv',
    };
    models.File.find.mockImplementation(() => query([file, missing, retained]));
    expect(await cleanChats(['365', '-y'])).toBe(0);
    expect((await entries()).filter(({ event }) => event.startsWith('file_'))).toEqual([
      expect.objectContaining({
        event: 'file_deleted',
        filename: 'report.csv',
        ownerId: 'user1',
        fileId: 'file1',
        sizeBytes: 5,
      }),
      expect.objectContaining({
        event: 'file_record_deleted',
        fileId: 'file1',
        alreadyMissing: false,
      }),
      expect.objectContaining({
        event: 'file_record_deleted',
        fileId: 'file2',
        alreadyMissing: true,
        filename: 'missing.csv',
        ownerId: 'user1',
        sizeBytes: 42,
      }),
    ]);
    expect(models.File.deleteOne.mock.calls).toEqual([
      [{ _id: 'file-doc' }],
      [{ _id: 'missing-doc' }],
    ]);
    await expect(fs.stat(path.join(uploads, 'report.csv'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readFile(path.join(uploads, 'retained.csv'), 'utf8')).toBe('data\n');
  });

  it('records days with no eligible data', async () => {
    models.Conversation.countDocuments.mockResolvedValue(0);
    models.Conversation.find.mockImplementation(() => query([]));
    expect(await cleanChats(['365', '-y'])).toBe(0);
    expect(await entries()).toEqual([
      expect.objectContaining({ event: 'run_started' }),
      expect.objectContaining({ event: 'run_finished', status: 'no_data' }),
    ]);
  });

  it('retains the confirmed records on partial failure without exposing the exception', async () => {
    models.Message.deleteMany.mockRejectedValueOnce(new Error('synthetic private detail'));
    expect(await cleanChats(['365', '-y'])).toBe(1);
    const records = await entries();
    expect(records).toEqual([
      expect.objectContaining({ event: 'run_started' }),
      expect.objectContaining({ event: 'chat_deleted', recordId: 'doc1' }),
      expect.objectContaining({ event: 'run_finished', status: 'failed', reason: 'cleanup_error' }),
    ]);
    expect(JSON.stringify(records)).not.toContain('synthetic private detail');
  });
});
