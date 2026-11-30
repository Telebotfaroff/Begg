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
  const player = episode.playerFrame ? await wh.getPlayerDetails(episode.playerFrame) : await wh.getPlayerDetails(samplePlayer);
  const candidate = download?.downloadUrl || player.sources?.[0]?.url;
  if (candidate) {
    const axios = (await import("axios")).default;
    const response = await axios.head(candidate,{timeout:20000,maxRedirects:5,validateStatus:()=>true});
    console.log(JSON.stringify({name:"media HEAD check",ok:response.status>=200&&response.status<400,status:response.status,contentType:response.headers["content-type"]||null,contentLength:response.headers["content-length"]||null,acceptRanges:response.headers["accept-ranges"]||null,url:response.request?.res?.responseUrl||candidate}));
    if (response.status>=400) failed++;
  } else {
    console.log(JSON.stringify({name:"media HEAD check",ok:false,error:"No candidate media URL extracted"}));
    failed++;
  }
} catch(error) {
  failed++;
  console.error(JSON.stringify({name:"media HEAD check",ok:false,error:error.message}));
}
if (failed) process.exitCode=1;
