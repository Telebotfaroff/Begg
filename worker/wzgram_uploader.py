import asyncio, json, os, sys, traceback, urllib.request, tempfile
from wzgram import Client

def log(message):
    print("[WZGram] " + str(message), file=sys.stderr, flush=True)

def emit(event, **values):
    print(json.dumps({"event":event, **values}, ensure_ascii=False), flush=True)

async def progress(current, total, job_id):
    emit("progress", job_id=job_id, current=int(current or 0), total=int(total or 0))

def prepare_thumbnail(source):
    if not source: return None, None
    if os.path.isfile(str(source)): return source, None
    if not str(source).startswith(("http://","https://")): return None, None
    temp_path=None
    try:
        req=urllib.request.Request(source,headers={"User-Agent":"Mozilla/5.0"})
        with urllib.request.urlopen(req,timeout=25) as response: data=response.read(4*1024*1024+1)
        if len(data)>4*1024*1024: return None,None
        from PIL import Image
        from io import BytesIO
        image=Image.open(BytesIO(data)).convert("RGB")
        image.thumbnail((320,320))
        handle=tempfile.NamedTemporaryFile(prefix="watchporn-thumb-",suffix=".jpg",delete=False)
        temp_path=handle.name
        handle.close()
        image.save(temp_path,"JPEG",quality=82,optimize=True)
        if os.path.getsize(temp_path)>200*1024: image.save(temp_path,"JPEG",quality=65,optimize=True)
        return temp_path,temp_path
    except Exception as exc:
        log("Thumbnail preparation skipped: "+str(exc))
        if temp_path:
            try: os.unlink(temp_path)
            except OSError: pass
        return None,None

async def main():
    missing=[k for k in ("API_ID","API_HASH","BOT_TOKEN") if not os.environ.get(k)]
    if missing: raise RuntimeError("Missing environment variables: "+", ".join(missing))
    os.environ.setdefault("WZGRAM_UPLOAD_POOL_BOT","3")
    os.environ.setdefault("WZGRAM_UPLOAD_RATE_BOT","12")
    app=Client(os.environ.get("WZGRAM_SESSION_NAME","watchporn_bot"),api_id=int(os.environ["API_ID"]),api_hash=os.environ["API_HASH"],bot_token=os.environ["BOT_TOKEN"],no_updates=True)
    await app.start()
    log("Connected to Telegram MTProto.")
    emit("ready")
    try:
        for line in sys.stdin:
            if not line.strip(): continue
            job=json.loads(line)
            job_id=str(job["jobId"])
            thumb_path=None
            try:
                log("Uploading "+job_id)
                thumb,thumb_path=prepare_thumbnail(job.get("thumbnail"))
                sent=await app.send_video(
                    chat_id=int(job["chatId"]),video=job["path"],caption=job.get("caption",""),
                    supports_streaming=True,duration=int(job.get("duration") or 0),
                    width=int(job.get("width") or 0),height=int(job.get("height") or 0),
                    thumb=thumb,progress=progress,progress_args=(job_id,)
                )
                emit("success",job_id=job_id,message_id=getattr(sent,"id",None))
            except Exception as exc:
                log("Upload failed: "+str(exc))
                emit("failure",job_id=job_id,error=str(exc))
            finally:
                if thumb_path:
                    try: os.unlink(thumb_path)
                    except OSError: pass
    finally:
        await app.stop()

if __name__=="__main__":
    try: asyncio.run(main())
    except Exception as exc:
        log("FATAL: "+str(exc))
        emit("fatal",error=str(exc),traceback=traceback.format_exc(limit=8))
        raise
