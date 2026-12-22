/* Runs only inside AI Movie Studio: opens a project's movie straight from the studio, without downloading it first.
   The standalone Khmer_Video_Cutter.html is built without this file. */
"use strict";
document.documentElement.classList.add('in-studio');

/* Looks like a File to the cutter, but reads the byte ranges it needs from the studio's own server. */
class StudioFile{
  constructor(src,name,size){Object.assign(this,{src,name,size,remote:true})}
  async fetchRange(a,b){
    a=Math.min(a,this.size);b=Math.min(b,this.size);if(b<=a)return new Blob([]);
    const r=await fetch(this.src,{headers:{Range:`bytes=${a}-${b-1}`},cache:'no-store'});
    if(r.status!==206)throw Error('Studio file is not available ('+r.status+')');
    const blob=await r.blob();if(blob.size!==b-a)throw Error('Incomplete studio file');return blob}
  slice(a=0,b=this.size){return {arrayBuffer:async()=>(await this.fetchRange(a,b)).arrayBuffer()}}
}

/* Called by the studio page. Returns false while an export or cut is running, so it is never interrupted. */
async function openStudioFile(src,name){
  if(busy||exporter)return false;
  const r=await fetch(src,{headers:{Range:'bytes=0-0'},cache:'no-store'}),size=+(r.headers.get('content-range')||'').split('/')[1];
  if(r.status!==206||!size)throw Error('Studio file is not available ('+r.status+')');
  if(busy||exporter)return false;
  await openFile(new StudioFile(src,name,size));return true}
