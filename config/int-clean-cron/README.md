# Intelewriter Chat Cleanup Audit

Deploy installs the cron entry with `setup-cron.sh` when `api` starts. The job still runs at 06:00 in the container's time zone. The main image includes `flock`, which prevents concurrent cleanup runs using the same audit directory. To install the updated entry, recreate `api` with the new image.

## Daily Files

The audit writes to `logs/intelewriter-cleanup-YYYY-MM-DD.jsonl` by the UTC date on which the run started. Deploy mounts that directory as `./cron-logs`. Runs on the same UTC date append to the same file with different `runId` values. Each event also has its own UTC timestamp.

| Event | Information |
| --- | --- |
| `chat_deleted` | ID of the chat and its owner, plus the MongoDB record ID. Written only if MongoDB confirms the deletion. |
| `file_deleted` | Name without path, actual bytes, owner ID and file ID; chat ID when available. Written only after the local file is unlinked. |
| `file_record_deleted` | Confirmed MongoDB metadata removal. `alreadyMissing: true` means the file was already absent and its size, when known, comes from MongoDB. Otherwise the file details are in the matching `file_deleted` entry. |
| `run_started` / `run_finished` | Cleanup cutoff and run outcome. A completed run includes counts of chats, messages, links and files. A day with nothing eligible has a `no_data` outcome. |

Logs are owner-readable and writable (`0600`). They do not include chat titles, messages, full storage paths or raw errors. Archived chats, files in use and unverified attachments remain protected.

## Retention And Limits

Set these in the `.env` mounted at `/app/.env`:

```dotenv
CLEAN_DATA_INTERVAL=365
CLEANUP_LOG_MAX_BYTES=1000000000
# Optional, no greater than the total budget; defaults to the total budget:
# CLEANUP_LOG_MAX_DAILY_BYTES=1000000000
```

`CLEAN_DATA_INTERVAL` sets the age of data eligible for deletion (minimum 30 days) and the number of UTC audit dates to retain, including the current date. An explicit day count in the manual CLI overrides both for that run. Expired days are removed when cleanup runs. If the total limit is reached earlier, the oldest audit days are removed first. At 1,000 audit lines/day and 300 bytes/line, 365 days take roughly 110 MB; 1 GB allows about 2.74 MB/day over that period. These estimates depend on line counts and lengths, not on deleted file sizes.

The quota applies only to the daily JSONL files, not to Docker, Winston or other logs. The old `intelewriter-cleanup.log` and its archives are no longer written or rotated by the job and are left unchanged. If a smaller limit is set below the size of the current daily file, the job preserves that file and can prune it on a later UTC day.

Before removing anything, cleanup checks available space for a conservative estimate of the entire batch. If the batch cannot fit in the current day's remaining budget or available disk space, it stops without deleting data. Check for `status: failed` and `reason: audit_capacity`, and adjust the limit or free space before retrying. The scheduled job sends a short failure notice to Docker logs. A missing `run_finished` or an incomplete JSON line indicates an interrupted run. MongoDB, local files and the audit are not one transaction; after an interruption or I/O error, check the confirmed entries and investigate before rerunning.

## Inspect An Audit

From the Deploy directory, with read permission on the audit files:

```sh
audit="./cron-logs/intelewriter-cleanup-$(date -u +%F).jsonl"
jq -c 'select(.event == "chat_deleted") | {chatId, ownerId}' "$audit"
jq -c 'select(.event == "file_deleted") | {filename, sizeBytes, ownerId}' "$audit"
jq -c 'select(.event == "run_finished")' "$audit"
```

To review a manual cleanup with confirmation, use `docker compose exec api node /app/config/clean-chats.js`. It performs real deletions if confirmed. Outside the container, the CLI requires Node.js and util-linux `flock`.
