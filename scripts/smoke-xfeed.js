import { xfeed } from "../src/providers/xfeed.js";

const result = await xfeed.search("lily phillips", 1, 5);
if (!result.videos.length) throw new Error("Xfeed search returned no video cards.");
console.log("Search:", result.query, "cards:", result.videos.length, "total:", result.total);
console.log(JSON.stringify(result.videos.map(({id,title,duration,uploader,thumbnail,url})=>({id,title,duration,uploader,thumbnail,url})),null,2));

const details = await xfeed.getVideo(result.videos[0]);
if (!details.directUrl && !details.hlsUrl) {
  throw new Error("Video page was found, but no direct MP4 or HLS URL was parsed.");
}
console.log("Video page:", details.url);
console.log("Direct MP4:", Boolean(details.directUrl));
console.log("HLS:", Boolean(details.hlsUrl));
console.log("Dimensions:", details.width || "unknown", "x", details.height || "unknown");
