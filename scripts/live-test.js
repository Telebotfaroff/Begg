import * as wh from "../src/providers/watchhentai.js";

const sampleSeries = "https://watchhentai.net/series/otonari-no-nie-id-01/";
const sampleEpisode = "https://watchhentai.net/videos/otonari-no-nie-episode-2-id-01/";
const sampleDownload = "https://watchhentai.net/download/otonari-no-nie-episode-2-id-01/";
const samplePlayer = "https://watchhentai.net/player/71700/1/mp4/";
const samplePlayerAlt = "https://watchhentai.net/player-alt/71700/1/mp4/";

const checks = [
  ["homepage", () => wh.getHomepage()],
  ["series archive", () => wh.getSeriesPage()],
  ["episodes archive", () => wh.getEpisodesPage()],
  ["series detail", () => wh.getSeriesDetails(sampleSeries)],
  ["episode detail", () => wh.getEpisodeDetails(sampleEpisode)],
  ["download page", () => wh.getDownloadDetails(sampleDownload)],
  ["primary player", () => wh.getPlayerDetails(samplePlayer)],
  ["alternate player", () => wh.getPlayerDetails(samplePlayerAlt)]
];

let failed = 0;
for (const [name, run] of checks) {
  try {
    const result = await run();
    const count = result.items?.length ?? result.episodes?.length ?? result.sources?.length ?? 0;
    console.log(JSON.stringify({name,ok:true,title:result.title||null,count,downloadUrl:result.downloadUrl||null,playerFrame:result.playerFrame||null}));
  } catch (error) {
    failed++;
    console.error(JSON.stringify({name,ok:false,error:error.message}));
  }
}

try {
  const episode = await wh.getEpisodeDetails(sampleEpisode);
  const download = episode.downloadPage ? await wh.getDownloadDetails(episode.downloadPage) : null;
  const player = await wh.getPlayerDetails(samplePlayer);
  const alternate = await wh.getPlayerDetails(samplePlayerAlt);
  console.log(JSON.stringify({
    name:"download/player extraction",
    ok:!!download?.downloadUrl && !!(player.sources?.[0]?.url || alternate.sources?.[0]?.url),
    downloadUrl:download?.downloadUrl || null,
    primarySourceCount:player.sources?.length || 0,
    alternateSourceCount:alternate.sources?.length || 0,
    primarySource:player.sources?.[0]?.url || null
  }));
  const candidates = [
    ["download button target",download?.downloadUrl],
    ["primary player source",player.sources?.[0]?.url],
    ["alternate player source",alternate.sources?.[0]?.url]
  ].filter(row=>row[1]);
  for (const [label,candidate] of candidates) {
    try {
      const axios = (await import("axios")).default;
      const response = await axios.get(candidate,{
        headers:{Range:"bytes=0-1048575",Referer:"https://watchhentai.net/"},
        responseType:"stream",timeout:25000,maxRedirects:8,validateStatus:()=>true
      });
      const chunks=[];
      let size=0;
      const firstChunk = await new Promise((resolve,reject)=>{
        response.data.on("data",chunk=>{
          chunks.push(chunk); size+=chunk.length;
          if(size>=64){response.data.destroy();resolve(Buffer.concat(chunks));}
        });
        response.data.on("end",()=>resolve(Buffer.concat(chunks)));
        response.data.on("error",err=>err.code==="ERR_STREAM_PREMATURE_CLOSE"?resolve(Buffer.concat(chunks)):reject(err));
      });
      const head=firstChunk.subarray(0,64);
      const isMp4=head.length>=8 && head.toString("ascii",4,8)==="ftyp";
      console.log(JSON.stringify({name:"media partial download",target:label,status:response.status,bytesReceived:firstChunk.length,isMp4,contentType:response.headers["content-type"]||null,contentRange:response.headers["content-range"]||null,finalUrl:response.request?.res?.responseUrl||candidate}));
      if(response.status>=400 || !isMp4) failed++;
    } catch(error) {
      failed++;
      console.error(JSON.stringify({name:"media partial download",target:label,ok:false,error:error.message}));
    }
  }
  if(!candidates.length) {
    failed++;
    console.error(JSON.stringify({name:"media partial download",ok:false,error:"No candidate media URL extracted"}));
  }

} catch(error) {
  failed++;
  console.error(JSON.stringify({name:"media HEAD check",ok:false,error:error.message}));
}
if (failed) process.exitCode=1;
