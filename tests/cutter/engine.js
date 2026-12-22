// node engine.js movie.mp4 ad.mp4 "10,60" out.mp4 [json options] [disk]   → runs the real export engine in Chromium
const {chromium}=require('playwright'),fs=require('fs'),path=require('path'),http=require('http');
(async()=>{const [movie,ad,times,out,opt='{}',mode='blob']=process.argv.slice(2),src=path.join(__dirname,'../../frontend/cutter');
const fd=mode==='server'?fs.openSync(out,'w+'):0;   // 'server': a stand-in for the save dialog that writes to a real file, with no browser quota
const srv=http.createServer((q,r)=>{const u=new URL(q.url,'http://x');
  if(u.pathname==='/w'){let o=+u.searchParams.get('pos');q.on('data',d=>{fs.writeSync(fd,d,0,d.length,o);o+=d.length});return q.on('end',()=>r.end())}
  if(u.pathname==='/r'){const a=+u.searchParams.get('a'),b=Buffer.alloc(Math.max(0,Math.min(+u.searchParams.get('b'),fs.fstatSync(fd).size)-a));fs.readSync(fd,b,0,b.length,a);return r.end(b)}
  if(u.pathname==='/size')return r.end(''+fs.fstatSync(fd).size);const f=q.url.slice(1);if(!f||f==='favicon.ico'){r.setHeader('content-type','text/html');return r.end('<input type=file id=m><input type=file id=a><script src=mp4.js></script><script src=aac-worker.js></script><script src=insert.js></script>')}r.setHeader('content-type','text/javascript; charset=utf-8');fs.createReadStream(path.join(src,path.basename(f))).pipe(r)}).listen(0);
const b=await chromium.launch(),p=await b.newPage();p.setDefaultTimeout(0);p.on('console',m=>console.log('  page:',m.text()));p.on('pageerror',e=>console.log('  ERR',e.message));
await p.goto('http://localhost:'+srv.address().port+'/');await p.setInputFiles('#m',movie);await p.setInputFiles('#a',ad);
const dl=mode==='server'?null:p.waitForEvent('download');
const r=await p.evaluate(async([times,opt,mode])=>{try{const t0=performance.now(),m=await parseMP4(document.querySelector('#m').files[0]),a=await parseMP4(document.querySelector('#a').files[0]);
  const plan=await InsertVideo.plan(m,a,times,opt);const t1=performance.now();
  const remote={async createWritable(){let at=0;return {async write(x){const pos=x.type?x.position:at,d=x.type?x.data:x;await fetch('/w?pos='+pos,{method:'POST',body:d});if(!x.type)at+=d.length},async close(){},async abort(){}}},
    async getFile(){return {size:+await(await fetch('/size')).text(),slice:(a,b)=>({arrayBuffer:async()=>(await fetch(`/r?a=${a}&b=${b}`)).arrayBuffer()})}}};
  const h=mode==='server'?remote:mode==='disk'?await(await navigator.storage.getDirectory()).getFileHandle('o.mp4',{create:true}):null;let peak=0;
  const res=await InsertVideo.run(plan,h?new InsertVideo.DiskSink(h):new InsertVideo.BlobSink(),{onProgress(){peak=Math.max(peak,performance.memory.usedJSHeapSize)}});
  if(mode!=='server'){const l=document.createElement('a');l.href=URL.createObjectURL(res.file);l.download='o.mp4';l.click()}
  return {planMs:t1-t0|0,seconds:res.seconds,duration:res.duration,total:plan.total,adLen:plan.adLen,copyAd:plan.copyAd,full:plan.full,audio:plan.audio,enc:plan.encoder?.codec,size:res.file.size,heapMB:peak/1e6|0,points:plan.points.map(x=>({req:x.req,time:x.time,out:x.out,j:x.j}))}}catch(e){return {error:e.message,stack:e.stack}}},[times.split(',').map(Number),JSON.parse(opt),mode]);
if(r.error){console.log('FAILED',r.error,r.stack);process.exit(1)}
if(dl)await(await dl).saveAs(out);console.log(JSON.stringify(r));await b.close();srv.close()})().catch(e=>{console.log(e);process.exit(1)});
