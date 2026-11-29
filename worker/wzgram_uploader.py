import json
import os
import sys
import traceback
from wzgram import Client

def emit(event, **values):
    print(json.dumps({"event": event, **values}, ensure_ascii=False), flush=True)

def progress(current, total, job_id):
    emit("progress", job_id=job_id, current=current, total=total)

def main():
    app = Client(
        os.environ.get("WZGRAM_SESSION_NAME", "begg_wzgram"),
        api_id=int(os.environ["API_ID"]),
        api_hash=os.environ["API_HASH"],
        bot_token=os.environ["BOT_TOKEN"]
    )
    app.start()
    emit("ready")
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            job = json.loads(line)
            job_id = str(job["jobId"])
            try:
                sent = app.send_video(
                    chat_id=int(job["chatId"]), video=job["path"],
                    caption=job.get("caption", ""), supports_streaming=True,
                    duration=int(job.get("duration") or 0) or None,
                    width=int(job.get("width") or 0) or None,
                    height=int(job.get("height") or 0) or None,
                    thumb=job.get("thumbnail") or None,
                    progress=progress, progress_args=(job_id,)
                )
                emit("success", job_id=job_id, message_id=getattr(sent, "id", None))
            except Exception as exc:
                emit("failure", job_id=job_id, error=str(exc))
    finally:
        app.stop()

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit("fatal", error=str(exc), traceback=traceback.format_exc(limit=5))
        raise
