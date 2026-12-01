# BEGG · WatchPorn

Independent Telegram bot source for [WatchPorn](https://watchporn.to/). This branch has its own implementation and does not import or depend on `main`, `Justp`, or `watchhentai`.

## What the GitHub workflow discovered

- Homepage: `/`
- New videos: `/latest-updates/`
- Top rated: `/top-rated/`
- Most viewed: `/most-popular/`
- Categories: `/categories/{slug}/`
- Performers: `/models/{slug}/`
- Studios: `/sites/{slug}/`
- Video detail: `/video/{id}/{slug}/`
- The player config contains fresh `video_url` (720p) and `video_alt_url` (1080p) `get_file` URLs. These are time-limited; the provider extracts them from the current video page.

The HTML capture workflow saves the homepage, taxonomy pages, a representative video page, and a small HTTP Range test report as a GitHub Actions artifact.

## Telegram bot

The bot is the primary runtime. Send it a WatchPorn video page URL. It will:

1. Parse the video page and extract the current quality-specific MP4 URL.
2. Download the video to temporary storage using up to 8 parallel HTTP Range connections by default (configurable with `DOWNLOAD_WORKERS`, capped at 12), retrying failed segments up to 3 times, with a single-stream fallback when byte ranges are unavailable. The bot prompts you to choose 720p or 1080p (when available) using Telegram inline buttons.
3. Use ffprobe to read duration and dimensions.
4. Generate a JPEG thumbnail with ffmpeg.
5. Upload through the standalone WZGram MTProto worker with streaming metadata.
6. Show live download and upload progress in the same Telegram status message, including percentage, transferred size, and speed.
7. Remove the temporary video and thumbnail.

Only one job runs at a time to avoid uncontrolled temporary-storage growth.

## Configuration

Copy `.env.example` to `.env` and fill in:

- `BOT_TOKEN`
- `API_ID` and `API_HASH`
- `ALLOWED_USER_IDS` (comma-separated; blank allows any Telegram user)
- `DESTINATION_CHAT_ID` (optional; blank uploads back to the requesting chat)
- `DOWNLOAD_WORKERS` (optional; defaults to 8, maximum 12; lower it if the source throttles parallel requests)

## Run with Docker

```bash
docker build -t begg-watchporn .
docker run --restart unless-stopped --env-file .env -v watchporn-data:/var/tmp/begg-watchporn begg-watchporn
```

Or run directly with Node.js 22+, Python 3, ffmpeg, and the packages in `requirements-wzgram.txt`:

```bash
npm install
pip install -r requirements-wzgram.txt
npm start
```

An optional Google Colab launcher is available at [`colab/WatchPorn_Telegram_Uploader.ipynb`](colab/WatchPorn_Telegram_Uploader.ipynb). It only clones this branch, installs dependencies, reads Telegram credentials from Colab Secrets (or securely prompts for missing required values), sets `DOWNLOAD_WORKERS=8`, and starts `src/bot.js`. All search, browsing, selection, download, and upload controls belong in the Telegram bot; the notebook has no manual video URL or upload steps. Colab must remain connected while the bot is running.
