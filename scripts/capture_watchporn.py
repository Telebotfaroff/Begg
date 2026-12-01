import asyncio, json, re, urllib.request
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright

BASE = "https://watchporn.to/"
OUT = Path("reports")
HTML = OUT / "html"
HTML.mkdir(parents=True, exist_ok=True)
REPORT = {"base": BASE, "pages": [], "video_candidates": [], "taxonomy_candidates": [], "download_tests": [], "errors": []}

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(ignore_https_errors=True, accept_downloads=True)
        page = await context.new_page()

        async def capture(url, label):
            try:
                response = await page.goto(url, wait_until="domcontentloaded", timeout=60000)
                await page.wait_for_timeout(1500)
                (HTML / (label + ".html")).write_text(await page.content(), encoding="utf-8")
                REPORT["pages"].append({"label":label,"url":page.url,"status":response.status if response else None,"title":await page.title(),"file":label+".html"})
                return True
            except Exception as e:
                REPORT["errors"].append({"label":label,"url":url,"error":str(e)})
                return False

        await capture(BASE, "homepage")
        anchors = await page.locator("a[href]").evaluate_all("els => els.map(a => ({href:a.href,text:(a.innerText||a.title||'').trim()}))")
        host = urlparse(BASE).netloc
        internal = lambda a: urlparse(a["href"]).netloc in ("",host) and a["href"].startswith("http")
        videos = [a for a in anchors if internal(a) and re.search(r"/video/\d+/",urlparse(a["href"]).path,re.I)]
        taxonomy_patterns = {
            "categories": r"/categories/",
            "models": r"/models/",
            "sites": r"/sites/",
            "latest": r"/latest-updates/",
            "top-rated": r"/top-rated/",
            "most-popular": r"/most-popular/"
        }
        selected = {}
        for label, pattern in taxonomy_patterns.items():
            match = next((a for a in anchors if internal(a) and re.search(pattern,urlparse(a["href"]).path,re.I)),None)
            if match: selected[label]=match["href"]
        for i,(label,url) in enumerate(selected.items(),1):
            REPORT["taxonomy_candidates"].append({"label":label,"url":url})
            await capture(url,"taxonomy_"+label)

        if videos:
            vurl=videos[0]["href"]
            REPORT["video_candidates"]=videos[:20]
            await capture(vurl,"video_detail")
            html=await page.content()
            evidence=await page.evaluate("""() => ({
              title:document.querySelector('meta[property="og:title"]')?.content || document.title,
              description:document.querySelector('meta[property="og:description"]')?.content || document.querySelector('meta[name="description"]')?.content || '',
              thumbnail:document.querySelector('meta[property="og:image"]')?.content || document.querySelector('meta[name="twitter:image"]')?.content || '',
              canonical:document.querySelector('link[rel="canonical"]')?.href || location.href,
              video:[...document.querySelectorAll('video')].map(v=>({src:v.currentSrc||v.src,poster:v.poster,duration:v.duration,html:v.outerHTML.slice(0,2000)})),
              sources:[...document.querySelectorAll('video source,source')].map(s=>({src:s.src,type:s.type})),
              iframes:[...document.querySelectorAll('iframe')].map(i=>({src:i.src,title:i.title})),
              links:[...document.querySelectorAll('a[href]')].map(a=>({text:(a.innerText||a.title||'').trim(),href:a.href,download:a.hasAttribute('download')})).filter(x=>/download|mp4|1080|720|play/i.test(x.text+' '+x.href)),
              scripts:[...document.scripts].map(s=>s.src||s.textContent).filter(x=>/video_url|video_alt_url|mp4|m3u8|player/i.test(x))
            })""")
            # KVS-style player configuration exposes expiring, quality-specific get_file URLs.
            candidates=[]
            for key in ("video_url","video_alt_url"):
                m=re.search(r"\\b"+key+r"\\s*:\\s*['\"]([^'\"]+)",html)
                if m: candidates.append({"quality":"720p" if key=="video_url" else "1080p","url":m.group(1)})
            evidence["download_candidates"]=candidates
            REPORT["video_evidence"]=evidence
            (OUT/"video_evidence.json").write_text(json.dumps(evidence,indent=2),encoding="utf-8")

            # Test only a small byte range; never download the complete video in CI.
            cookies=await context.cookies("https://watchporn.to/")
            cookie_header="; ".join(c["name"]+"="+c["value"] for c in cookies)
            for candidate in candidates:
                try:
                    req=urllib.request.Request(candidate["url"],headers={
                        "Range":"bytes=0-1023","Referer":vurl,"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
                        "Cookie":cookie_header
                    })
                    with urllib.request.urlopen(req,timeout=35) as response:
                        body=response.read(1024)
                        REPORT["download_tests"].append({"quality":candidate["quality"],"url":candidate["url"],"status":response.status,"content_type":response.headers.get("Content-Type"),"content_range":response.headers.get("Content-Range"),"content_length":response.headers.get("Content-Length"),"bytes_read":len(body),"signature_hex":body[:32].hex(),"looks_like_mp4":len(body)>=8 and body[4:8]==b"ftyp"})
                except Exception as e:
                    REPORT["download_tests"].append({"quality":candidate["quality"],"url":candidate["url"],"error":str(e)})
            if not candidates:
                REPORT["errors"].append({"label":"download-extraction","error":"No video_url/video_alt_url found in player configuration."})
        else:
            REPORT["errors"].append({"label":"video-discovery","error":"No /video/{id}/{slug}/ link matched homepage anchors."})
        (OUT/"capture-report.json").write_text(json.dumps(REPORT,indent=2),encoding="utf-8")
        await browser.close()

asyncio.run(main())
