# Botnext deployment · BEGG

Deploy the `telegram` branch as a long-running Node.js + Python bot.

## ZIP preparation

Download the ZIP from the **telegram** branch. Upload the repository contents as a ZIP in Botnext. Keep the repository root at the ZIP root (so `package.json`, `requirements.txt`, `Procfile`, `src/` and `worker/` are visible immediately).

Do not include `node_modules/`, `.venv/`, `.env`, local Telegram sessions, or downloaded media. Botnext's ZIP upload limit is 50 MB.

## Runtime

- **Select Python 3.12** in Botnext. Do not select Node.js; Botnext only permits one runtime per service.
- Start command: `python scripts/botnext_start.py` (also declared in `Procfile`)
- Python packages: Botnext installs them from `requirements.txt`.
- The bootstrap downloads a portable Node.js 22 runtime, installs production packages from `package.json`, then starts `src/index.js`.
- The service needs outbound HTTPS access to `nodejs.org` and the npm registry on its first boot.
- FFmpeg and ffprobe: supplied by the `ffmpeg-ffprobe-static` npm dependency
- aria2c: optional. BEGG automatically falls back to a single HTTP stream if aria2c is unavailable or a CDN does not support byte ranges.

The WZGram worker and yt-dlp are launched through Python. If Botnext's Python executable is not named `python`, set `PYTHON` to its executable name/path (for example `python3`).

## Required environment variables

| Variable | Value |
|---|---|
| `BOT_TOKEN` | Telegram bot token |
| `API_ID` | Telegram API ID |
| `API_HASH` | Telegram API hash |
| `DOWNLOAD_DIR` | `/app/begg-storage` (or a writable Botnext path) |

## Optional environment variables

| Variable | Suggested value |
|---|---|
| `PYTHON` | `python` or `python3`, only if needed |
| `DOWNLOAD_WORKERS` | `3` |
| `FILENEXT_UPLOAD_WORKERS` | `2` |
| `DEFAULT_UPLOAD_DESTINATION` | `telegram`, `filenext`, or `both` |
| `FILENEXT_API_KEY` | FileNext developer API key, if using FileNext |
| `DATABASE_URL` | PostgreSQL URL, if persistence is required |
| `DATABASE_SSL` | `true` only if your database requires TLS |
| `ALLOWED_USERS` | Additional Telegram user IDs, if required |
| `TELEGRAM_UPLOAD_CHANNEL_ID` | Telegram video destination, if using a channel |
| `FILENEXT_LINK_CHANNEL_ID` | FileNext-link destination, if using a channel |

The owner ID is already built into BEGG. Add the bot as an administrator in any configured output channels.

## Storage and uptime

BEGG writes temporary downloads to `DOWNLOAD_DIR` and removes completed temporary files as part of its normal delivery flow. Confirm that the Botnext service has enough writable storage for the largest file being processed. A restart or ephemeral filesystem can discard in-progress downloads.

Use a persistent PostgreSQL database if batch history, user settings, and channel configuration must survive service restarts. Without `DATABASE_URL`, BEGG can still start, but those database-backed records are not persistent.

## First deployment check

After uploading, select Python 3.12, set the start command to `python scripts/botnext_start.py`, add the required environment variables, deploy, then inspect Logs. A healthy startup should show the bootstrap downloading Node.js, installing npm dependencies, bot initialization, and WZGram worker becoming ready. If startup fails, capture the first error from Logs; never share `BOT_TOKEN` or `API_HASH` in screenshots.
