# BEGG · Telegram Automation

A private, Telegram-first video search and collection bot. Node.js (grammY) manages the bot and queues; WZGram handles MTProto delivery.

[Open BEGG in Google Colab](https://colab.research.google.com/github/Telebotfaroff/Begg/blob/telegram/BEGG_Colab.ipynb)

## Current features

- Xfeed and JustPorn keyword search; WatchPorn keyword search\n- Thumbnail cards, title, duration and Previous/Next navigation
- Direct Xfeed category/performer, JustPorn category/model and WatchPorn listing page URL input\n- Paginated crawling with site-specific URL handling
- Individual video downloads
- **Download All** batch controls: collect and process 10, 25, 50 or 100 results
- Paginated result collection with duplicate removal within each batch
- Sequential download → validation → Telegram upload → temporary-file cleanup
- yt-dlp primary downloader with the existing Xfeed direct/HLS fallback
- WZGram MTProto uploader with video metadata and progress reporting
- Optional PostgreSQL persistence for batch history, discovered videos, jobs and source checkpoints
- Separate website-provider adapters under `src/providers/`

## Batch collection

Search with `/search keyword` for Xfeed, `/search justporn: keyword` for JustPorn, or `/search watchporn: keyword` for WatchPorn. You can also send a supported Xfeed, JustPorn or WatchPorn listing page URL directly. JustPorn category/model pages are supported; WatchPorn search and listing-page crawling use its own adapter. Open a result card and choose **Download All**, then select the batch size. BEGG scans result pages, deduplicates video IDs, and processes the selected results sequentially.

The collection engine is provider-agnostic. Each provider is selected from the submitted page URL and uses the same collection and WZGram delivery pipeline. WatchHentai remains intentionally excluded until its website is fixed.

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

If `DATABASE_URL` is absent, the current bot can still run, but batch history will not survive a runtime restart. PostgreSQL credentials belong in Colab Secrets or the hosting provider's environment settings, never in Git.

## Telegram and runtime configuration

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | Yes | Telegram bot token |
| `API_ID` | Yes | Telegram API ID |
| `API_HASH` | Yes | Telegram API Hash |
| `ALLOWED_USERS` | Yes | Your Telegram numeric user ID (comma-separated IDs if needed) |
| `DOWNLOAD_DIR` | No | Temporary media directory |
| `MAX_DOWNLOAD_MB` | No | Maximum download size, default 1800 |
| `SEARCH_RESULT_LIMIT` | No | Search cards retained, default 10 |
| `YTDLP_CONCURRENT_FRAGMENTS` | No | yt-dlp fragment concurrency, default 8 |

## Google Colab

Open the branch-specific notebook above. Add `BOT_TOKEN`, `API_ID`, `API_HASH` and (recommended) `DATABASE_URL` in Colab Secrets, and enable notebook access for them. Run the cells from top to bottom.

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

- `ALLOWED_USERS` is mandatory; the bot refuses to start without an allowlist.
- Never commit `.env`, database credentials, Telegram sessions or downloaded media.
- Downloads are temporary and are removed after a successful Telegram upload.
- The current batch runner is sequential by design; worker tuning and automatic scheduled monitoring will be added as separate stages.
