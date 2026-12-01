import asyncio, json, re
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright

BASE = "https://watchporn.to/"
OUT = Path("reports")
HTML = OUT / "html"
HTML.mkdir(parents=True, exist_ok=True)
REPORT = {"base": BASE, "pages": [], "video_candidates": [], "download_tests": [], "errors": []}

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(ignore_https_errors=True, accept_downloads=True)
        page = await context.new_page()
        async def capture(url, label):
            try:
                response = await page.goto(url, wait_until="domcontentloaded", timeout=60000)
                await page.wait_for_timeout(1800)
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
        videos = [a for a in anchors if internal(a) and re.search(r"/(video|videos|watch|scene)/",urlparse(a["href"]).path,re.I)]
        taxonomies = [a for a in anchors if internal(a) and re.search(r"/(category|categories|pornstar|pornstars|studio|studios)/",urlparse(a["href"]).path,re.I)]
        seen=set()
        for a in taxonomies:
            u=a["href"].split("#")[0]
            if u not in seen and len(seen)<6:
                seen.add(u)
                await capture(u,"taxonomy_"+str(len(seen)))
        if videos:
            vurl=videos[0]["href"]
            REPORT["video_candidates"]=videos[:20]
            await capture(vurl,"video_detail")
            evidence=await page.evaluate("""() => ({
              video:[...document.querySelectorAll('video')].map(v=>({src:v.currentSrc||v.src,poster:v.poster,duration:v.duration,html:v.outerHTML.slice(0,3000)})),
              sources:[...document.querySelectorAll('video source,source')].map(s=>({src:s.src,type:s.type})),
              iframes:[...document.querySelectorAll('iframe')].map(i=>({src:i.src,title:i.title})),
              links:[...document.querySelectorAll('a[href]')].map(a=>({text:(a.innerText||a.title||'').trim(),href:a.href,download:a.hasAttribute('download')})).filter(x=>/download|mp4|1080|720|play/i.test(x.text+' '+x.href)),
              buttons:[...document.querySelectorAll('button')].map(b=>({text:(b.innerText||'').trim(),html:b.outerHTML.slice(0,1000)})).filter(x=>/download/i.test(x.text+' '+x.html)),
              scripts:[...document.scripts].map(s=>s.src||s.textContent.slice(0,1500)).filter(x=>/mp4|m3u8|download|source|player/i.test(x))
            })""")
            REPORT["video_evidence"]=evidence
            (OUT/"video_evidence.json").write_text(json.dumps(evidence,indent=2),encoding="utf-8")
            for link in evidence["links"]:
                if "download" not in link["text"].lower() and "download" not in link["href"].lower(): continue
                try:
                    resp=await context.request.get(link["href"],headers={"Range":"bytes=0-1023"},timeout=45000)
                    body=await resp.body()
                    REPORT["download_tests"].append({"label":link["text"],"url":link["href"],"status":resp.status,"content_type":resp.headers.get("content-type"),"content_length":resp.headers.get("content-length"),"content_range":resp.headers.get("content-range"),"bytes_received":len(body),"signature_hex":body[:32].hex()})
                except Exception as e: REPORT["download_tests"].append({"label":link["text"],"url":link["href"],"error":str(e)})
        else:
            REPORT["errors"].append({"label":"video-discovery","error":"No video-detail URL matched homepage links; inspect homepage.html and refine patterns."})
        (OUT/"capture-report.json").write_text(json.dumps(REPORT,indent=2),encoding="utf-8")
        await browser.close()

asyncio.run(main())
