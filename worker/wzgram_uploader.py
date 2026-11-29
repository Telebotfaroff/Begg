import asyncio
import json
import os
import sys
import tempfile
import traceback
import urllib.request
from wzgram import Client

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
    except Exception:
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                pass
        return None, None

async def main():
    app = Client(
        os.environ.get("WZGRAM_SESSION_NAME", "begg_wzgram"),
        api_id=int(os.environ["API_ID"]),
        api_hash=os.environ["API_HASH"],
        bot_token=os.environ["BOT_TOKEN"],
        no_updates=True
    )
    await app.start()
    emit("ready")
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            job = json.loads(line)
            job_id = str(job["jobId"])
            thumb_path = None
            try:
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
            except Exception as exc:
                emit("failure", job_id=job_id, error=str(exc))
            finally:
                if thumb_path:
                    try:
                        os.unlink(thumb_path)
                    except OSError:
                        pass
    finally:
        await app.stop()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        emit("fatal", error=str(exc), traceback=traceback.format_exc(limit=5))
        raise
