# BEGG · WatchPorn

Independent WatchPorn source branch. Telegram bot is the primary runtime; GitHub Actions is used for source inspection and download-flow tests. No dependency on `main`, `Justp`, or `watchhentai`.

Source: https://watchporn.to/

The capture workflow records the homepage, linked category/performer/studio pages, a representative video page, and download/player evidence. Bot implementation follows after the site's real download structure is confirmed. WZGram will handle MTProto uploads, with ffprobe/ffmpeg metadata and thumbnails.
