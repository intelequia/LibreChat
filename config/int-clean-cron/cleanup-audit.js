const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { constants, promises: fs } = require('fs');
const path = require('path');

const dayMs = 86_400_000;
const defaultMaxBytes = 1_000_000_000;
const finalRecordBytes = 1024;
const dailyName = /^intelewriter-cleanup-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function readPositiveInteger(env, key, fallback) {
  const raw = env[key]?.trim();
  const value = raw ? Number(raw) : fallback;
  if ((raw && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return value;
}

function getCleanupAuditLimits(days, env = process.env) {
  const maxBytes = readPositiveInteger(env, 'CLEANUP_LOG_MAX_BYTES', defaultMaxBytes);
  return {
    maxBytes,
    dailyMaxBytes: Math.min(
      maxBytes,
      readPositiveInteger(env, 'CLEANUP_LOG_MAX_DAILY_BYTES', maxBytes),
    ),
    retentionDays: days,
  };
}

function getChatAuditEntry({ _id, conversationId, user }) {
  return {
    event: 'chat_deleted',
    chatId: conversationId,
    recordId: String(_id),
    ownerId: user == null ? null : String(user),
  };
}

function getFileAuditEntry({ event, fileRecord, sizeBytes, alreadyMissing }) {
  const entry = {
    event,
    fileId: fileRecord.file_id,
    recordId: String(fileRecord._id),
  };
  if (alreadyMissing === false) {
    return { ...entry, alreadyMissing };
  }
  const bytes = sizeBytes ?? fileRecord.bytes;
  return {
    ...entry,
    chatId: fileRecord.conversationId ?? null,
    ownerId: fileRecord.user == null ? null : String(fileRecord.user),
    filename:
      typeof fileRecord.filename === 'string' ? path.win32.basename(fileRecord.filename) : null,
    sizeBytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
    ...(alreadyMissing && { alreadyMissing }),
  };
}

async function openCleanupAudit({
  directory,
  maxBytes,
  dailyMaxBytes,
  retentionDays,
  startedAt = new Date(),
}) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = await fs.open(
    path.join(directory, '.cleanup-audit.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  let log;
  let writeFailed = false;
  async function close() {
    try {
      await log?.close();
    } finally {
      await lock.close();
    }
  }

  try {
    const result = spawnSync('flock', ['-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd],
    });
    if (result.status === 75) {
      throw new Error('Another cleanup run holds the audit lock');
    }
    if (result.status !== 0) {
      throw new Error('Cannot lock cleanup audit: check that flock is available');
    }

    const runId = randomUUID();
    const date = startedAt.toISOString().slice(0, 10);
    const today = Math.floor(startedAt.getTime() / dayMs);
    const name = `intelewriter-cleanup-${date}.jsonl`;
    const archives = [];
    let activeBytes = 0;
    let totalBytes = 0;

    for (const entry of await fs.readdir(directory)) {
      const fileDate = dailyName.exec(entry)?.[1];
      const time = Date.parse(fileDate);
      if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== fileDate) {
        continue;
      }
      const stats = await fs.lstat(path.join(directory, entry));
      if (!stats.isFile()) {
        if (entry === name) {
          throw new Error('The active cleanup audit log is not a regular file');
        }
        continue;
      }
      totalBytes += stats.size;
      if (entry === name) {
        activeBytes = stats.size;
        continue;
      }
      archives.push({ name: entry, day: time / dayMs, bytes: stats.size });
    }
    archives.sort((left, right) => left.day - right.day || left.name.localeCompare(right.name));

    async function removeOldest() {
      const archive = archives.shift();
      await fs.unlink(path.join(directory, archive.name));
      totalBytes -= archive.bytes;
    }

    while (archives.length && today - archives[0].day >= retentionDays) {
      await removeOldest();
    }

    function checkDailyCapacity(bytes) {
      if (activeBytes + bytes > dailyMaxBytes) {
        const error = new Error('Cleanup audit limit reached: not enough space for this UTC day');
        error.code = 'CLEANUP_AUDIT_FULL';
        throw error;
      }
    }

    async function makeRoom(bytes) {
      if (writeFailed) {
        throw new Error('Cannot continue after a cleanup audit write failed');
      }
      checkDailyCapacity(bytes);
      while (totalBytes + bytes > maxBytes && archives.length) {
        await removeOldest();
      }
    }

    function encode(entry) {
      return Buffer.from(
        `${JSON.stringify({ timestamp: new Date().toISOString(), runId, ...entry })}\n`,
      );
    }

    async function append(line) {
      try {
        await log.appendFile(line);
      } catch (error) {
        writeFailed = true;
        throw error;
      }
      activeBytes += line.length;
      totalBytes += line.length;
    }

    await makeRoom(finalRecordBytes);
    log = await fs.open(
      path.join(directory, name),
      constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    await log.chmod(0o600);
    if (activeBytes > 0) {
      const lastByte = Buffer.alloc(1);
      await log.read(lastByte, 0, 1, activeBytes - 1);
      if (lastByte[0] !== 10) {
        await makeRoom(1 + finalRecordBytes);
        await append(Buffer.from('\n'));
      }
    }

    return {
      close,
      async checkCapacity(entries) {
        let bytes = finalRecordBytes;
        for (const entry of entries) {
          bytes += encode(entry).length;
          checkDailyCapacity(bytes);
        }
        const { bsize, bavail } = await fs.statfs(directory, { bigint: true });
        if (bsize * bavail < BigInt(bytes)) {
          const error = new Error('Not enough free disk space to write the cleanup audit');
          error.code = 'CLEANUP_AUDIT_FULL';
          throw error;
        }
      },
      async record(entry) {
        const line = encode(entry);
        await makeRoom(line.length + finalRecordBytes);
        await append(line);
      },
      async recordDeletion(entry, remove, confirmed) {
        const line = encode(entry);
        await makeRoom(line.length + finalRecordBytes);
        const result = await remove();
        if (confirmed(result)) {
          await append(line);
        }
        return result;
      },
      async finish(entry) {
        const line = encode(entry);
        await makeRoom(line.length);
        await log.sync();
        await append(line);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { getChatAuditEntry, getCleanupAuditLimits, getFileAuditEntry, openCleanupAudit };
