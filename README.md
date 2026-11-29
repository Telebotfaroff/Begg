# BEGG

A Telegram-first Xfeed search and download bot. The bot UI and provider run on Node.js (grammY); media delivery uses WZGram, the Pyrogram-compatible MTProto client, in a small Python worker.

[Open BEGG directly in Google Colab](https://colab.research.google.com/github/Telebotfaroff/Begg/blob/main/BEGG_Colab.ipynb)

## Features

- Xfeed search and autocomplete provider
- Thumbnail cards with title, duration, uploader and Previous/Next controls
- Download button on each result
- Parallel aria2 downloads (up to 8 connections) for direct MP4 sources that advertise HTTP byte ranges
- Axios single-stream fallback when byte-range support is unavailable
- FFmpeg stream-copy/remux for HLS sources
- Live Telegram transfer cards: filename, size, progress bar, speed, ETA and elapsed time
- WZGram MTProto upload using API ID, API Hash and Bot Token
- One download worker and one upload worker; downloading overlaps an active upload
- Successful uploads remove their temporary video files

## Google Colab

Open BEGG_Colab.ipynb from the repository. Add BOT_TOKEN, API_ID and API_HASH when prompted, run setup, then start the bot.

The setup installs Node.js dependencies, FFmpeg and aria2. WZGram requires Python 3.10+ and is pinned to the verified upstream commit in requirements-wzgram.txt.

## Local setup

```bash
npm install
python -m pip install -r requirements-wzgram.txt
sudo apt-get update && sudo apt-get install -y ffmpeg aria2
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
| DOWNLOAD_CONNECTIONS | No | aria2 parallel connections, default 8 |

## Runtime flow

Search → result card → Download → resolve video page → parallel/direct or HLS download into Colab storage → WZGram upload → remove temporary file after successful upload.

A failed upload leaves the temporary file for recovery. Colab's ephemeral runtime storage is cleared when the runtime is discarded.

The same bot token is used by grammY for Bot API updates and by WZGram for MTProto media upload. API ID and API Hash are used by WZGram. Never commit .env, Telegram sessions or downloaded media.
