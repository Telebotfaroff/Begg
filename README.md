# BEGG · WatchHentai bot

Independent WatchHentai project on the `watchhentai` branch.

## Telegram bot (primary runtime)

The main workflow is Telegram long polling. Send the bot an episode URL from `https://watchhentai.net/videos/...`:

1. Resolve the episode's Download button and direct download URL.
2. Download the MP4 to temporary local storage.
3. Read the actual duration, width and height using `ffprobe`.
4. Generate a JPEG thumbnail using `ffmpeg`.
5. Upload through the branch-local WZGram MTProto worker with metadata and thumbnail.
6. Remove temporary video and thumbnail files.

The bot uses grammY for Telegram Bot API updates and WZGram for MTProto media uploads. It does not use Pyrogram.

## Run locally or on a worker host

Requirements: Node.js 20+, Python 3, ffmpeg/ffprobe.

```bash
npm install
pip install -r requirements-wzgram.txt
cp .env.example .env
# Fill BOT_TOKEN, API_ID and API_HASH in .env
npm start
```

Set `ALLOWED_USER_IDS` to a comma-separated allowlist for a private bot. If empty, anyone can use it. Set `DESTINATION_CHAT_ID` to force uploads into one channel; otherwise the bot replies in the chat where the URL was sent.

For container deployment, build with the included Dockerfile. Run as a persistent background worker (not a serverless request function). Attach persistent disk only if you want downloads to survive restarts; the default temporary storage is cleaned after each job.

## Google Colab tester

The Colab notebook remains available for manual provider/download testing. It is not required for normal bot operation.

## Provider API

```js
import * as watchhentai from "./src/providers/watchhentai.js";
await watchhentai.getHomepage();
await watchhentai.getSeriesPage(1);
await watchhentai.getEpisodesPage(1);
await watchhentai.getSeriesDetails("https://watchhentai.net/series/...");
await watchhentai.getEpisodeDetails("https://watchhentai.net/videos/...");
await watchhentai.getDownloadDetails("https://watchhentai.net/download/...");
await watchhentai.getPlayerDetails("https://watchhentai.net/player/...");
await watchhentai.search("query");
```

## GitHub Actions

`npm test` runs provider tests. `npm run test:live` checks the live HTML and candidate download/player endpoints.
