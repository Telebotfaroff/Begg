# BEGG · WatchHentai provider

Independent provider implementation for the `watchhentai` branch.

## Site structure confirmed from captured HTML

- Homepage: `/`
- Series archive: `/series/`, paginated as `/series/page/{n}/`
- Episodes archive: `/videos/`, paginated as `/videos/page/{n}/`
- Series detail: `/series/{slug}/`
- Episode detail: `/videos/{slug}/`
- Download page: `/download/{slug}/`
- Primary player: `/player/{postId}/1/mp4/`
- Alternate player: `/player-alt/{postId}/1/mp4/`

The site is WordPress with Dooplay-style post types:
- `tvshows` for series
- `episodes` for individual episodes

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

All methods return normalized JSON objects. Pagination URLs are returned from the page's rel=next/prev tags.

## Download resolution

The episode page links to a dedicated `/download/{slug}/` page. The initial HTML contains a `data-download-url` attribute under `.dl-gate`; the provider extracts it without needing to wait for the countdown UI.

The player endpoints contain an obfuscated MP4 URL. `getPlayerDetails()` extracts and decodes the player source. The decoder is isolated so it can be validated against live player HTML before it is used as a fallback.

## Google Colab download and Telegram upload

Open [WatchHentai_Download_Test.ipynb](colab/WatchHentai_Download_Test.ipynb) in Google Colab. The notebook resolves an episode's Download button, downloads the MP4 to temporary Colab storage, validates it with the MP4 signature and `ffprobe`, and includes an optional Telegram upload cell.

Telegram upload uses Pyrogram over MTProto. At runtime, enter your Telegram API ID, API hash, bot token, and destination chat ID (or channel username). The notebook prompts for credentials rather than storing them in the notebook. The bot must be able to post in the destination chat.

## Google Colab download and Telegram upload

Open [WatchHentai_Download_Test.ipynb](colab/WatchHentai_Download_Test.ipynb) in Google Colab. After the MP4 download and validation steps, the optional Telegram upload cell uses **WZGram MTProto**, not Pyrogram. It installs the pinned WZGram commit used by BEGG, starts the branch-local `worker/wzgram_uploader.py`, and streams upload progress back to the notebook. Enter `API_ID`, `API_HASH`, `BOT_TOKEN`, and a numeric destination chat ID when prompted. The bot must be able to post in that chat.

## Development

```bash
npm install
npm test
npm run test:live
```

`npm run test:live` checks homepage, series archive, episode archive, sample series, episode, download page, and both player endpoints. It reports extraction results and checks HTTP response headers for the candidate media URL; it does not download the full video.
