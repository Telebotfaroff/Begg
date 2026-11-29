import asyncio
import json
import os
import sys
import tempfile
import traceback
import urllib.request
from wzgram import Client

def log(message):
    print("[WZGram] " + str(message), file=sys.stderr, flush=True)

def emit(event, **values):
    print(json.dumps({"event": event, **values}, ensure_ascii=False), flush=True)

async def progress(current, total, job_id):
    emit("progress", job_id=job_id, current=current, total=total)

def prepare_thumbnail(url):
    if not url or not str(url).startswith(("http://", "https://")):
        return url or None, None
    temp_path = None
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            return None, None
        from PIL import Image
        from io import BytesIO
        image = Image.open(BytesIO(data)).convert("RGB")
        image.thumbnail((320, 320))
        handle = tempfile.NamedTemporaryFile(prefix="begg-thumb-", suffix=".jpg", delete=False)
        temp_path = handle.name
        handle.close()
        image.save(temp_path, "JPEG", quality=82, optimize=True)
        if os.path.getsize(temp_path) > 200 * 1024:
            image.save(temp_path, "JPEG", quality=65, optimize=True)
        return temp_path, temp_path
    except Exception as exc:
        log("Thumbnail preparation skipped: " + str(exc))
        if temp_path:
            try: os.unlink(temp_path)
            except OSError: pass
        return None, None

async def main():
    log("Worker process launched.")
    log("Checking Telegram credentials.")
    required = ["API_ID", "API_HASH", "BOT_TOKEN"]
    missing = [key for key in required if not os.environ.get(key)]
    if missing:
        raise RuntimeError("Missing environment variables: " + ", ".join(missing))
    # Conservative defaults for bot-account big-file uploads to reduce FloodWaits.\n    os.environ.setdefault("WZGRAM_UPLOAD_POOL_BOT", "3")\n    os.environ.setdefault("WZGRAM_UPLOAD_RATE_BOT", "12")\n    log("Upload tuning: bot pool=" + os.environ["WZGRAM_UPLOAD_POOL_BOT"] + ", rate=" + os.environ["WZGRAM_UPLOAD_RATE_BOT"])\n    log("Import successful; creating WZGram client.")
    app = Client(
        os.environ.get("WZGRAM_SESSION_NAME", "begg_wzgram"),
        api_id=int(os.environ["API_ID"]),
        api_hash=os.environ["API_HASH"],
        bot_token=os.environ["BOT_TOKEN"],
        no_updates=True
    )
    log("Connecting to Telegram MTProto…")
    await app.start()
    log("WZGram connected; upload worker is ready.")
    emit("ready")
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            job = json.loads(line)
            job_id = str(job["jobId"])
            thumb_path = None
            try:
                log("Starting upload job " + job_id)
                thumb, thumb_path = prepare_thumbnail(job.get("thumbnail"))
                sent = await app.send_video(
                    chat_id=int(job["chatId"]), video=job["path"],
                    caption=job.get("caption", ""), supports_streaming=True,
                    duration=int(job.get("duration") or 0),
                    width=int(job.get("width") or 0),
                    height=int(job.get("height") or 0),
                    thumb=thumb,
                    progress=progress, progress_args=(job_id,)
                )
                emit("success", job_id=job_id, message_id=getattr(sent, "id", None))
                log("Upload job completed: " + job_id)
            except Exception as exc:
                log("Upload job failed: " + str(exc))
                emit("failure", job_id=job_id, error=str(exc))
            finally:
                if thumb_path:
                    try: os.unlink(thumb_path)
                    except OSError: pass
    finally:
        log("Stopping WZGram client.")
        await app.stop()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        log("FATAL: " + str(exc))
        emit("fatal", error=str(exc), traceback=traceback.format_exc(limit=8))
        raise
