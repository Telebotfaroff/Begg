# BEGG · Telegram Automation

A private, Telegram-first video search and collection bot. Node.js (grammY) manages the bot and queues; WZGram handles MTProto delivery.

🚀 **[Open BEGG Telegram Bot in Google Colab](https://colab.research.google.com/github/Telebotfaroff/Begg/blob/telegram/BEGG_Colab.ipynb)**

**Botnext hosting:** see [BOTNEXT_DEPLOY.md](BOTNEXT_DEPLOY.md) for the Node.js + Python ZIP deployment setup.


## Current features

- Xfeed and JustPorn keyword search; WatchPorn keyword search\n- Thumbnail cards, title, duration and Previous/Next navigation
- Direct individual video-page URL inspection with available metadata and related-video lookup
- Related model/category/tag details where the source exposes them; browse related results and download any item
- Direct Xfeed category/performer, JustPorn category/model and WatchPorn listing page URL input\n- Paginated crawling with site-specific URL handling
- Individual video downloads
- **Download 3** quick batch action plus **Download All** controls for 10, 25, 50 or 100 results
- Paginated result collection with duplicate removal within each batch
- Up to 3 concurrent downloads with independent per-video progress messages
- Up to 2 or 3 simultaneous FileNext uploads (configurable), with a separate Telegram upload queue
- Concurrent batch processing with per-video download/upload status and temporary-file cleanup
- yt-dlp primary downloader with the existing Xfeed direct/HLS fallback
- WZGram MTProto uploader with video metadata and progress reporting
- Saved default upload destination: each user chooses Telegram, FileNext or both once; individual downloads and batches use it automatically
- Separate Telegram video-upload and FileNext share-link channels, configurable with `/channels`
- Channel permission validation; BEGG checks that it is an administrator before saving a channel
- PostgreSQL-persisted per-user channel settings and upload destination preferences
- Owner-only access management: /allow ID, /deny ID and /users; owner ID is fixed to 7367490186
- Source-site thumbnails extracted from lazy-loaded image attributes, Open Graph/Twitter metadata and video poster fields; thumbnails are fetched with the page Referer and displayed as Telegram result cards
- FileNext API integration with simple uploads for smaller files and chunked uploads for files over 90 MiB
- Dual delivery reuses one downloaded file and reports each destination's result independently
- Optional PostgreSQL persistence for batch history, discovered videos, jobs and source checkpoints
- Separate website-provider adapters under `src/providers/`

## Batch collection

Send `/start` to open the inline BEGG Control Center. Use **Search videos** to choose Xfeed, JustPorn or WatchPorn, or **Paste website URL** to inspect a supported page. After choosing a source, send a keyword or listing URL. You can also send a supported website URL or keyword directly without opening a command. Result cards include Previous/Next, Download, Download All and a Home button. You can also send a supported Xfeed, JustPorn or WatchPorn listing page URL directly. Send an individual `/video/` URL to inspect its metadata and browse related videos; choose Download on any result card to queue it. JustPorn category/model pages are supported; WatchPorn search and listing-page crawling use its own adapter. Open a result card and choose **Download 3** to queue up to three videos from the current search, or choose **Download All** and select 10, 25, 50 or 100 results. BEGG scans result pages, deduplicates video IDs, and processes up to three downloads concurrently. Each video has its own status message so progress updates do not overwrite one another.

The collection engine is provider-agnostic. Each provider is selected from the submitted page URL and uses the same collection and WZGram delivery pipeline. WatchHentai remains intentionally excluded until its website is fixed.

## FileNext uploads

Add `FILENEXT_API_KEY` to Colab Secrets or the hosting environment using a key created from the FileNext developer dashboard. It is optional when using Telegram-only delivery. Use `/channels` in Telegram to configure **six independent output channels**: each supported website (WatchPorn, JustPorn and Xfeed) gets one Telegram video channel for actual video files and one FileNext channel for thumbnail + title + FileNext link posts. BEGG detects the source website for every individual download and batch item, then routes both delivery types to that website's own channels. Add BEGG as an administrator in each channel first; the bot verifies administrator and posting permissions before accepting it. Per-website channel selections are saved in PostgreSQL when `DATABASE_URL` is configured; otherwise they last for the current runtime. The legacy `TELEGRAM_UPLOAD_CHANNEL_ID` and `FILENEXT_LINK_CHANNEL_ID` Colab Secrets remain as fallback defaults for websites without an individually configured channel. Set your default once with /destination. Individual downloads and batches then use that saved destination automatically; change it any time with /destination. BEGG downloads each video once; **Both** sends the same local file to WZGram and FileNext in parallel.

FileNext uploads use the simple multipart endpoint for files up to 90 MiB and the chunked API for larger files. Chunk parts are retried independently; if a chunked upload is interrupted, BEGG reports the FileNext upload ID so the upload can be resumed. Successful deliveries return the FileNext share URL in the bot status message. If one destination fails while the other succeeds, the local file is retained for a manual retry.

## PostgreSQL (Layerbase or any standard PostgreSQL)

Set these environment variables:

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | Recommended | PostgreSQL connection string |
| `DATABASE_SSL` | No | Set `true` if your provider requires TLS |
| `DB_POOL_MAX` | No | Connection pool size, default 5 |

On startup, BEGG creates its tables and indexes automatically. Tables include:

- `begg_batches` — batch configuration and counters
- `begg_videos` — deduplicated source video metadata
- `begg_jobs` — per-video job state and retry count
- `begg_source_checkpoints` — source/page monitoring checkpoints
- `begg_users` — Telegram user profile fields and first/last seen timestamps

Batch rows retain the requester, chat, source URL, search query, selected destination, pages scanned, reported result count, duplicate count and collection metadata. Video rows retain the full provider video object in JSONB alongside indexed title, URL, thumbnail, duration, uploader, studio, categories, tags and models. Job rows retain individual and batch job ownership, chat, source/video IDs, destination, Telegram status message ID, status, attempts, errors, download engine, file name/path/size/media dimensions, stage timestamps, delivery results and additional metadata. Existing databases are upgraded automatically with additive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` migrations.

If `DATABASE_URL` is absent, the current bot can still run, but batch history will not survive a runtime restart. PostgreSQL credentials belong in Colab Secrets or the hosting provider's environment settings, never in Git.

## Telegram and runtime configuration

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | Yes | Telegram bot token |
| `API_ID` | Yes | Telegram API ID |
| `API_HASH` | Yes | Telegram API Hash |
| `FILENEXT_API_KEY` | No | FileNext Developer API key; required only when FileNext is selected |
| `TELEGRAM_UPLOAD_CHANNEL_ID` | No | Telegram channel ID for actual video uploads; BEGG must be an administrator |
| `FILENEXT_LINK_CHANNEL_ID` | No | Telegram channel ID for FileNext share-link cards; BEGG must be an administrator |
| `ALLOWED_USERS` | No | Optional additional Telegram user IDs; owner ID 7367490186 is always enabled |
| `DEFAULT_UPLOAD_DESTINATION` | No | telegram, filenext or both (default: telegram) |
| `DOWNLOAD_DIR` | No | Temporary media directory |
| `DOWNLOAD_WORKERS` | No | Concurrent downloads, default 3 (maximum 3) |
| `WATCHPORN_DOWNLOAD_CONNECTIONS` | No | Parallel HTTP range connections per WatchPorn download, default 12 (maximum 16); CDN must support byte ranges |
| `FILENEXT_UPLOAD_WORKERS` | No | Simultaneous FileNext uploads, choose 2 or 3 (default 2) |
| `MAX_DOWNLOAD_MB` | No | Maximum download size, default 1800 |
| `SEARCH_RESULT_LIMIT` | No | Search cards retained, default 10 |
| `YTDLP_CONCURRENT_FRAGMENTS` | No | yt-dlp fragment concurrency, default 8 |

## Google Colab

Open the branch-specific notebook using the Colab link at the top of this README. Add `BOT_TOKEN`, `API_ID` and `API_HASH` in Colab Secrets, and enable notebook access for them. `DATABASE_URL` is optional; add it if you want persistent batch history, user access and preferences. Owner ID 7367490186 is built in. Run the cells from top to bottom.

The notebook installs Node.js dependencies, yt-dlp, FFmpeg, aria2 and the pinned WZGram worker requirements. It checks out the `telegram` branch.

## Local setup

```bash
npm install
python -m pip install -r requirements-wzgram.txt
sudo apt-get update && sudo apt-get install -y ffmpeg aria2
python -m pip install -U yt-dlp
cp .env.example .env
# Fill Telegram credentials and DATABASE_URL in .env
npm start
```

## Safety and operations

- Owner ID 7367490186 is always authorized. Open **Manage users** in the inline Control Center to grant or revoke access; slash-command aliases remain available.
- Access changes persist across restarts when DATABASE_URL is configured.
- Never commit `.env`, database credentials, Telegram sessions or downloaded media.
- Downloads are temporary and are removed after a successful Telegram upload.
- Batch downloads are capped at three active workers. FileNext uploads are independently capped by `FILENEXT_UPLOAD_WORKERS` (2 or 3); Telegram video uploads remain serialized to protect MTProto session stability.
