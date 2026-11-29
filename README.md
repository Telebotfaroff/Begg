# BEGG

A Telegram-first Xfeed and JustPorn search and download bot. The bot UI and provider run on Node.js (grammY); media delivery uses WZGram, the Pyrogram-compatible MTProto client, in a small Python worker.

[Open BEGG directly in Google Colab](https://colab.research.google.com/github/Telebotfaroff/Begg/blob/Justp/BEGG_Colab.ipynb)

## Features

- Xfeed search and autocomplete provider
- JustPorn search provider using its KVS listing pages and video-page metadata
- Browse JustPorn categories and model pages with paginated video listings
- Interactive bulk selection: toggle individual videos, select current view, select all loaded, clear selection, and load more website pages
- Bulk download queue reuses the existing single-download → WZGram upload pipeline, with one download and one upload worker
- Thumbnail cards with title, duration, uploader and Previous/Next controls
- Download button on each result
- yt-dlp primary downloader for Xfeed and JustPorn video pages and media URLs
- Concurrent DASH/HLS fragments, retries, resume support and MP4 remuxing through yt-dlp
- Custom aria2/Axios/FFmpeg Xfeed downloader retained as automatic fallback
- Live Telegram transfer cards: filename, size, progress bar, speed, ETA and elapsed time
- WZGram MTProto upload using API ID, API Hash and Bot Token
- Conservative big-file upload pacing (3 bot upload workers, adaptive rate 12) to reduce Telegram FloodWait retries
- One download worker and one upload worker; downloading overlaps an active upload
- Successful uploads remove their temporary video files

## Google Colab

Open the [Justp Colab notebook](https://colab.research.google.com/github/Telebotfaroff/Begg/blob/Justp/BEGG_Colab.ipynb). It explicitly clones/checks out and updates only the `Justp` branch. Add BOT_TOKEN, API_ID and API_HASH in Colab Secrets, run setup, then start the bot.

Telegram commands:

- `/search keyword` — search Xfeed
- `/justporn keyword` — search JustPorn
- `/categories` — browse categories and select videos for bulk download
- `/models` — browse models and select videos for bulk download
- `/start` — open the bot
- `/help` — show commands

The setup installs Node.js dependencies, yt-dlp, FFmpeg and aria2. WZGram requires Python 3.10+ and is pinned to the verified upstream commit in requirements-wzgram.txt.

## Local setup

```bash
npm install
python -m pip install -r requirements-wzgram.txt
sudo apt-get update && sudo apt-get install -y ffmpeg aria2
python -m pip install -U yt-dlp
cp .env.example .env
# Fill BOT_TOKEN, API_ID and API_HASH in .env
npm start
```

## Environment

| Variable | Required | Description |
|---|---|---|
| BOT_TOKEN | Yes | Telegram bot token |
| API_ID | Yes | Telegram API ID |
| API_HASH | Yes | Telegram API Hash |
| ALLOWED_USERS | No | Comma-separated Telegram user IDs |
| DOWNLOAD_DIR | No | Temporary download directory |
| MAX_DOWNLOAD_MB | No | Maximum download size, default 1800 |
| SEARCH_RESULT_LIMIT | No | Result cards retained, default 10 |
| YTDLP_CONCURRENT_FRAGMENTS | No | yt-dlp concurrent media fragments, default 8 (max 16) |
| DOWNLOAD_CONNECTIONS | No | aria2 fallback parallel connections, default 8 |

## Runtime flow

Search (/search for Xfeed, /justporn for JustPorn) → result card → Download → resolve the selected provider's video page → download into Colab storage → WZGram upload → remove temporary file after successful upload. For JustPorn bulk jobs, browse /categories or /models, open a collection, select videos with inline buttons, optionally load more website pages, then queue the selection. The queue processes each selected video through the same downloader and uploader workers.

A failed upload leaves the temporary file for recovery. Colab's ephemeral runtime storage is cleared when the runtime is discarded.

The same bot token is used by grammY for Bot API updates and by WZGram for MTProto media upload. API ID and API Hash are used by WZGram. Never commit .env, Telegram sessions or downloaded media.
