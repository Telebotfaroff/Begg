import axios from "axios";
import { xfeed } from "../src/providers/xfeed.js";

const result = await xfeed.search("lily phillips", 1, 5);
if (!result.videos.length) throw new Error("Xfeed search returned no video cards.");
console.log("Search:", result.query, "cards:", result.videos.length, "total:", result.total);
console.log(JSON.stringify(result.videos.map(({id,title,duration,uploader,thumbnail,url})=>({id,title,duration,uploader,thumbnail,url})),null,2));

const details = await xfeed.getVideo(result.videos[0]);
if (!details.directUrl && !details.hlsUrl) throw new Error("Video page found, but no direct MP4 or HLS URL was parsed.");
console.log("Video page:", details.url);
console.log("Direct MP4:", Boolean(details.directUrl));
console.log("HLS:", Boolean(details.hlsUrl));
console.log("Dimensions from page:", details.width || "unknown", "x", details.height || "unknown");

if (details.hlsUrl) {
  const manifest = await axios.get(details.hlsUrl, { timeout: 30000, headers: { "User-Agent": "Mozilla/5.0", Referer: "https://xfeed.com/" } });
  if (!String(manifest.data).includes("#EXTM3U")) throw new Error("HLS URL did not return an M3U8 manifest.");
  console.log("HLS manifest: HTTP", manifest.status, "bytes:", Buffer.byteLength(String(manifest.data)));
  console.log("Manifest header:", String(manifest.data).split(/\\r?\\n/)[0]);
}
if (details.thumbnail) {
  const thumb = await axios.head(details.thumbnail, { timeout: 20000, headers: { "User-Agent": "Mozilla/5.0", Referer: "https://xfeed.com/" } });
  console.log("Thumbnail:", thumb.status, thumb.headers["content-type"] || "unknown type");
}
