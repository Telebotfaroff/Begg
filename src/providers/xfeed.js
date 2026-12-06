import axios from "axios";
import * as cheerio from "cheerio";
const BASE = "https://xfeed.com/";
const http = axios.create({baseURL:BASE,timeout:30000,headers:{"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36","Accept-Language":"en-US,en;q=0.9"},maxRedirects:5});
function extractAssignedObject(html,variable){
 const marker="window."+variable,at=html.indexOf(marker); if(at<0)return null;
 const equals=html.indexOf("=",at+marker.length),start=html.indexOf("{",equals+1); if(start<0)return null;
 let depth=0,quote=null,escaped=false;
 for(let i=start;i<html.length;i++){const ch=html[i];if(quote){if(escaped)escaped=false;else if(ch==="\\")escaped=true;else if(ch===quote)quote=null;continue;}if(ch==='"'||ch==="'"){quote=ch;continue;}if(ch==="{")depth++;if(ch==="}"&&--depth===0){try{return JSON.parse(html.slice(start,i+1));}catch{return null;}}}
 return null;
}
function durationSeconds(value){if(typeof value==="number")return value;if(!value)return null;const raw=String(value);if(/^\d+$/.test(raw))return Number(raw);const parts=raw.split(":").map(Number);if(parts.some(Number.isNaN))return null;return parts.reduce((n,p)=>n*60+p,0);}
function displayDuration(value){if(value===null||value===undefined||value==="")return "";const raw=String(value);if(!/^\d+$/.test(raw))return raw;const seconds=Number(raw),hours=Math.floor(seconds/3600),minutes=Math.floor((seconds%3600)/60),remaining=seconds%60;return hours?String(hours)+":"+String(minutes).padStart(2,"0")+":"+String(remaining).padStart(2,"0"):String(minutes).padStart(2,"0")+":"+String(remaining).padStart(2,"0");}
function thumbnailFromId(id){const v=String(id||"");if(!/^\d{6,}$/.test(v))return "";return "https://ixf3d.cachefly.net/"+v.slice(0,2)+"/"+v.slice(2,4)+"/"+v.slice(4,6)+"/"+v+"1.jpg";}
function normalizeVideo(item,fallback={}){const id=String(item.id??item.video_id??item.videoId??fallback.id??"");const page=item.u||item.url||item.href||fallback.url||(id?"/video/"+id:"");const thumb=item.img||item.thumb||item.thumbnail||item.thumbnail_url||item.tn||fallback.thumbnail||thumbnailFromId(id);const duration=item.d??item.duration??fallback.duration??"";return{id,url:page?new URL(page,BASE).toString():"",title:String(item.t??item.title??item.name??fallback.title??"Untitled video"),duration:displayDuration(duration),durationSeconds:durationSeconds(duration),uploader:String(item.un??item.uploader??item.username??fallback.uploader??""),thumbnail:thumb?new URL(thumb,BASE).toString():"",views:item.views??item.v??null,raw:item};}
function videosFromBootstrap(html){for(const variable of ["VIDEOS_JSON","INDEX_JSON"]){const root=extractAssignedObject(html,variable);if(!root)continue;const found=[];const visit=value=>{if(!value||typeof value!=="object")return;if(Array.isArray(value)){value.forEach(visit);return;}if(Array.isArray(value.videos))found.push(...value.videos);for(const [key,child]of Object.entries(value))if(key!=="videos")visit(child);};visit(root);if(found.length)return found;}return[];}
function videosFromCards(html){const $=cheerio.load(html),results=[],seen=new Set();$("a[href*='/video/'], [data-video]").each((_,element)=>{const node=$(element),anchor=node.is("a")?node:node.find("a[href*='/video/']").first(),href=anchor.attr("href")||"",id=node.attr("data-video")||anchor.attr("data-video")||href.match(/\/video\/([^/?#]+)/)?.[1];if(!id||seen.has(String(id)))return;seen.add(String(id));const card=node.closest(".horizontallen, .verticallen, .video, .thumb, .item").length?node.closest(".horizontallen, .verticallen, .video, .thumb, .item"):node,image=card.find(".img, img").first();results.push(normalizeVideo({id,u:href||"/video/"+id,t:card.find(".thumb-title, .title").first().text().trim()||anchor.attr("title")||anchor.text().trim(),un:card.find(".nickname, .username").first().text().trim(),d:card.find(".kr.time, .time, .duration").first().text().trim(),img:image.attr("data-bg")||image.attr("data-webp")||image.attr("data-original")||image.attr("data-lazy-src")||image.attr("data-src")||image.attr("src")||(image.attr("srcset")||"").split(",")[0].trim().split(/\\s+/)[0]||""}));});return results;}
export class XfeedProvider{
 async search(query,page=1,limit=10){const clean=String(query||"").trim().replace(/\s+/g," ");if(!clean)throw new Error("Enter a search term.");const slug=clean.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"");const path=page>1?slug+"?pn="+encodeURIComponent(page):slug;const response=await http.get(path),html=String(response.data);let videos=videosFromBootstrap(html).map(item=>normalizeVideo(item));if(!videos.length)videos=videosFromCards(html);const unique=new Map();for(const video of videos)if(video.id&&!unique.has(video.id))unique.set(video.id,video);const total=html.match(/window\.VIDEOS_FOUND\s*=\s*['"]?([\d,]+)/);return{query:clean,page,total:total?Number(total[1].replace(/,/g,"")):null,videos:[...unique.values()].slice(0,limit),sourceUrl:response.request?.res?.responseUrl||new URL(path,BASE).toString()};}
 async collectPage(pageUrl,page=1,limit=10){
  let target;
  try { target = new URL(pageUrl); } catch { throw new Error("Enter a valid website page URL."); }
  if (!["xfeed.com","www.xfeed.com"].includes(target.hostname.toLowerCase())) {
   throw new Error("This page URL is not supported by the Xfeed adapter.");
  }
  if (page > 1) target.searchParams.set("pn",String(page));
  else target.searchParams.delete("pn");
  const {data}=await http.get(target.toString()),html=String(data);
  let videos=videosFromBootstrap(html).map(item=>normalizeVideo(item));
  if(!videos.length)videos=videosFromCards(html);
  const unique=new Map();
  for(const video of videos)if(video.id&&!unique.has(video.id))unique.set(video.id,video);
  const totalMatch=html.match(/window\.VIDEOS_FOUND\s*=\s*['"]?([\d,]+)/);
  return {page,total:totalMatch?Number(totalMatch[1].replace(/,/g,"")):null,videos:[...unique.values()].slice(0,limit),sourceUrl:target.toString()};
 }
 async suggestions(query){const first=String(query||"").trim().charAt(0).toLowerCase();if(!first)return[];const{data}=await http.get("suggest.cgi",{params:{js:1,v3:first}});return(Array.isArray(data)?data:[]).map(item=>({query:String(item.q||""),count:Number(item.n||0)}));}
 async getVideo(video){const target=video.url||new URL("/video/"+encodeURIComponent(video.id),BASE).toString();const{data}=await http.get(target),html=String(data),info=extractAssignedObject(html,"VIDEO_INFO")||{},embed=html.match(/window\.EMBED_URL\s*=\s*"([^"]+)"/),$=cheerio.load(html);const title=info.title||$(".video-info__title h2.video-title").first().text().trim()||video.title,thumbnail=video.thumbnail||$("meta[property='og:image']").attr("content")||$("meta[name='twitter:image']").attr("content")||$("video").attr("poster")||"",directUrl=info.d_url||"",hlsUrl=info.embed_url||embed?.[1]||"";return{...video,title,duration:displayDuration(info.duration??video.duration??""),durationSeconds:Number(info.duration??video.durationSeconds??0)||video.durationSeconds,directUrl:directUrl?new URL(directUrl,BASE).toString():"",hlsUrl:hlsUrl?new URL(hlsUrl,BASE).toString():"",thumbnail:thumbnail?new URL(thumbnail,BASE).toString():"",width:Number(info.width||0)||undefined,height:Number(info.height||0)||undefined};}
}
export const xfeed=new XfeedProvider();
