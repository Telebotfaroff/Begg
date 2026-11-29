import axios from "axios";
import {createWriteStream,mkdirSync,statSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {pipeline} from "node:stream/promises";
import {Transform} from "node:stream";
import {spawn} from "node:child_process";

const safeName=value=>String(value||"video").normalize("NFKD").replace(/[^\\w.-]+/g,"_").replace(/^_+|_+$/g,"").slice(0,90)||"video";

function runFfmpeg(url,outputPath,durationSeconds,onProgress,maxBytes){
 return new Promise((resolve,reject)=>{
  const child=spawn("ffmpeg",["-y","-hide_banner","-loglevel","error","-progress","pipe:1","-nostats","-headers","User-Agent: Mozilla/5.0\\r\\nReferer: https://xfeed.com/\\r\\n","-i",url,"-c","copy","-bsf:a","aac_adtstoasc","-fs",String(maxBytes),outputPath],{stdio:["ignore","pipe","pipe"]});
  let stderr="",buffer="";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data",chunk=>{
   buffer+=chunk;
   const lines=buffer.split("\n");buffer=lines.pop()||"";
   for(const line of lines){
    if(!line.startsWith("out_time_ms="))continue;
    const current=Math.floor(Number(line.slice(12))/1000000);
    if(Number.isFinite(current)&&current>=0)onProgress({current,total:Number(durationSeconds)||0,unit:"time"});
   }
  });
  child.stderr.on("data",chunk=>{stderr+=chunk.toString();});
  child.on("error",reject);
  child.on("close",code=>code===0?resolve():reject(new Error("ffmpeg failed: "+stderr.slice(-1200))));
 });
}

async function probeVideo(filePath){
 return new Promise(resolve=>{
  const child=spawn("ffprobe",["-v","error","-show_entries","format=duration:stream=codec_type,width,height","-of","json",filePath],{stdio:["ignore","pipe","ignore"]});
  let output="";
  child.stdout.on("data",chunk=>{output+=chunk.toString();});
  child.on("error",()=>resolve({}));
  child.on("close",code=>{
   if(code!==0)return resolve({});
   try{const data=JSON.parse(output),stream=(data.streams||[]).find(item=>item.codec_type==="video")||{};resolve({duration:Number(data.format?.duration)||0,width:Number(stream.width)||undefined,height:Number(stream.height)||undefined});}
   catch{resolve({});}
  });
 });
}

export async function downloadVideo(video,directory=process.env.DOWNLOAD_DIR||"/content/begg-storage",onProgress=()=>{}){
 mkdirSync(directory,{recursive:true});
 const filename=safeName(video.title)+"-"+(video.id||randomUUID())+".mp4";
 const outputPath=join(directory,filename);
 const maxBytes=Number(process.env.MAX_DOWNLOAD_MB||1800)*1024*1024;
 try{
  if(video.directUrl){
   const response=await axios.get(video.directUrl,{responseType:"stream",timeout:60000,maxContentLength:maxBytes,headers:{"User-Agent":"Mozilla/5.0",Referer:"https://xfeed.com/"}});
   const length=Number(response.headers["content-length"]||0);
   if(length&&length>maxBytes){response.data.destroy();throw new Error("Video exceeds MAX_DOWNLOAD_MB.");}
   let received=0,lastUpdate=0;
   const meter=new Transform({transform(chunk,encoding,callback){
    received+=chunk.length;
    if(received>maxBytes)return callback(new Error("Download exceeded MAX_DOWNLOAD_MB."));
    const now=Date.now();
    if(now-lastUpdate>1500){lastUpdate=now;onProgress({current:received,total:length,unit:"bytes"});}
    callback(null,chunk);
   }});
   await pipeline(response.data,meter,createWriteStream(outputPath));
  }else if(video.hlsUrl){
   await runFfmpeg(video.hlsUrl,outputPath,video.durationSeconds,onProgress,maxBytes);
  }else throw new Error("No direct MP4 or HLS URL was found for this video.");
  const size=statSync(outputPath).size;
  if(!size)throw new Error("Downloaded file is empty.");
  if(size>=maxBytes)throw new Error("Download reached MAX_DOWNLOAD_MB and may be incomplete.");
  const metadata=await probeVideo(outputPath);
  return{path:outputPath,size,filename,metadata};
 }catch(error){try{unlinkSync(outputPath);}catch{}throw error;}
}
