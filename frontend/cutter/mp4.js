/* Browser-side MP4 sample-table remuxer. No codec or network dependencies. */
const td=new TextDecoder(), te=new TextEncoder();
const u32=(a,o)=>new DataView(a.buffer,a.byteOffset,a.byteLength).getUint32(o);
const i32=(a,o)=>new DataView(a.buffer,a.byteOffset,a.byteLength).getInt32(o);
const u64=(a,o)=>Number(new DataView(a.buffer,a.byteOffset,a.byteLength).getBigUint64(o));
const str=(a,o,n=4)=>td.decode(a.subarray(o,o+n));
const pack=(...v)=>{let a=new Uint8Array(v.length*4),d=new DataView(a.buffer);v.forEach((x,j)=>d.setUint32(j*4,x));return a};
const big=(...v)=>{let a=new Uint8Array(v.length*8),d=new DataView(a.buffer);v.forEach((x,j)=>d.setBigUint64(j*8,BigInt(Math.round(x))));return a};
const join=(parts)=>{let a=new Uint8Array(parts.reduce((n,p)=>n+p.length,0)),o=0;for(let p of parts){a.set(p,o);o+=p.length}return a};
const box=(type,...p)=>join([pack(8+p.reduce((n,x)=>n+x.length,0)),te.encode(type),...p]);
const full=(type,ver,...p)=>box(type,pack(ver<<24),...p);
function boxes(a,start=0,end=a.length){let arr=[];for(let o=start;o+8<=end;){let s=u32(a,o),h=8,t=str(a,o+4);if(s===1){s=u64(a,o+8);h=16}if(!s)s=end-o;if(s<h||o+s>end)throw Error('Invalid MP4 box: '+t);arr.push({type:t,raw:a.subarray(o,o+s),body:a.subarray(o+h,o+s)});o+=s}return arr}
const child=(b,t)=>boxes(b.body).find(x=>x.type===t);
const children=b=>boxes(b.body);
const words=v=>{let a=new Uint8Array(v.length*4),d=new DataView(a.buffer);for(let i=0;i<v.length;i++)d.setUint32(i*4,v[i]);return a};
const runTable=(type,v,arr)=>{let runs=[];for(let x of arr){if(runs.length&&runs.at(-1)[1]===x)runs.at(-1)[0]++;else runs.push([1,x])}let out=new Uint8Array(4+runs.length*8),d=new DataView(out.buffer);d.setUint32(0,runs.length);for(let i=0;i<runs.length;i++){d.setUint32(4+i*8,runs[i][0]);d.setUint32(8+i*8,runs[i][1])}return full(type,v,out)};
const table=(b,columns)=>{let a=b.body,n=u32(a,4),r=[];for(let i=0;i<n;i++){let row=[];for(let j=0;j<columns;j++)row.push(u32(a,8+4*(i*columns+j)));r.push(row)}return r};
function timeInfo(b){let a=b.body,v=a[0],o=v===1?20:12;return {scale:u32(a,o),duration:v===1?u64(a,o+4):u32(a,o+4)}}
/* Some movies use a very fine movie clock (45158400 ticks a second). Lengths then overflow 32-bit fields after 95 seconds, and an
   hour-long part claims to last under a second, so sites refuse it. Finished files use an ordinary clock instead. */
const outScale=m=>m.movie.scale>90000||m.movie.scale<100?1000:m.movie.scale;
function movieHeader(m,ticks){let a=m.mv.body.slice();new DataView(a.buffer).setUint32(a[0]===1?20:12,outScale(m));return durationBox({type:'mvhd',body:a},ticks,'mvhd')}
function editList(ticks,start){let wide=ticks>0xffffffff||start>0x7fffffff;return box('edts',full('elst',wide?1:0,pack(1),wide?big(ticks,start):pack(ticks,start),pack(0x00010000)))}
function durationBox(b,ticks,kind){let a=b.body.slice(),v=a[0],o=kind==='tkhd'?(v===1?28:20):(v===1?24:16),d=new DataView(a.buffer);if(v===1)d.setBigUint64(o,BigInt(Math.round(ticks)));else d.setUint32(o,Math.min(0xffffffff,Math.round(ticks)));return box(b.type,a)}
const containers=new Set(['moov','trak','mdia','minf','stbl']);
function track(b,movieScale){let md=child(b,'mdia'),mi=child(md,'minf'),st=child(mi,'stbl'),stsd=child(st,'stsd'),mdhd=child(md,'mdhd'),type=str(child(md,'hdlr').body,8),info=timeInfo(mdhd),scale=info.scale;
if(!['vide','soun'].includes(type))return null;
let sz=child(st,'stsz');if(!sz)throw Error('Unsupported sample size table');let fixed=u32(sz.body,4),n=u32(sz.body,8);
if(n>18000000)throw Error('Too many samples for this browser');
let sizes=new Uint32Array(n),dur=new Uint32Array(n),ct=new Int32Array(n),dts=new Float64Array(n+1),offs=new Float64Array(n);
for(let i=0;i<n;i++)sizes[i]=fixed||u32(sz.body,12+4*i);
let k=0;for(let [count,delta] of table(child(st,'stts'),2))for(let j=0;j<count;j++){if(k>=n)throw Error('Invalid timestamp table');dur[k]=delta;dts[k+1]=dts[k]+delta;k++}
if(k!==n)throw Error('Incomplete timestamp table');
let ctbox=child(st,'ctts');if(ctbox){k=0;for(let [count,x] of table(ctbox,2))for(let j=0;j<count&&k<n;j++)ct[k++]=ctbox.body[0]===1?x|0:x}
let offsets=child(st,'co64')||child(st,'stco'),num=u32(offsets.body,4),maps=table(child(st,'stsc'),3);if(maps.some(r=>r[2]!==1))throw Error('Multiple sample descriptions are not supported');
k=0;let m=0;for(let i=0;i<num;i++){while(m+1<maps.length&&maps[m+1][0]<=i+1)m++;let o=offsets.type==='co64'?u64(offsets.body,8+i*8):u32(offsets.body,8+i*4);for(let j=0;j<maps[m][1]&&k<n;j++){offs[k]=o;o+=sizes[k++]}}if(k!==n)throw Error('Incomplete chunk table');
let ss=child(st,'stss'),keys=ss?table(ss,1).map(x=>x[0]-1):null;
let origin=0,ed=child(b,'edts'),el=ed&&child(ed,'elst');if(el){let a=el.body,v=a[0],count=u32(a,4),p=8;for(let j=0;j<count;j++){let dt=v?u64(a,p):u32(a,p),mt=v?Number(new DataView(a.buffer,a.byteOffset,a.byteLength).getBigInt64(p+8)):i32(a,p+4);if(mt>=0){origin=mt;break}p+=v?20:12}}
return {b,md,mi,st,stsd,mdhd,type,scale,n,sizes,dur,ct,dts,offs,keys,origin,codec:str(stsd.body,12)}
}
/* Facebook refuses a video whose frame rate reads above 120. Some movies have uneven timestamps (two pictures almost at the
   same moment), which makes a 30 fps movie read as 240 fps or more, and a lossless cut would carry that over. Such a track is
   put on an even grid: only the times in the index change, by a fraction of a picture, never the pictures themselves. */
const MAX_FPS=120,RATES_FPS=[[24000,1001],[24,1],[25,1],[30000,1001],[30,1],[48,1],[50,1],[60000,1001],[60,1],[90,1],[100,1],[120000,1001],[120,1]];
function steadyFrames(t){
  const n=t.n;t.fps=t.dts[n]?n*t.scale/t.dts[n]:0;t.steadied=false;if(n<2)return;
  let lo=Infinity,hi=0;for(let i=0;i<n-1;i++){lo=Math.min(lo,t.dur[i]);hi=Math.max(hi,t.dur[i])}
  const pts=new Float64Array(n),order=new Uint32Array(n);for(let i=0;i<n;i++){pts[i]=t.dts[i]+t.ct[i]-t.origin;order[i]=i}order.sort((a,b)=>pts[a]-pts[b]||a-b);
  const gaps=new Float64Array(n-1);for(let i=1;i<n;i++)gaps[i-1]=pts[order[i]]-pts[order[i-1]];
  const sorted=gaps.slice().sort();if(hi-lo<=2&&sorted[0]>=t.scale/MAX_FPS-2)return;          // already even (rounding aside)
  const usual=t.scale/sorted[n-1>>1],from=RATES_FPS.findIndex(([a,b])=>a/b>=usual*.985),slot=new Float64Array(n);
  for(let r=Math.max(0,from);from>=0&&r<RATES_FPS.length;r++){
    const [num,den]=RATES_FPS[r],f=num/den/t.scale,limit=Math.max(1.5,num/den*.05);let last=-Infinity,ok=true;       // never more than 50 ms or 1.5 pictures away
    for(let i=0;i<n;i++){const want=pts[order[i]]*f,k=Math.max(last+1,Math.round(want));if(k-want>limit){ok=false;break}slot[i]=last=k}
    if(!ok)continue;
    const at=new Float64Array(n);for(let i=0;i<n;i++)at[order[i]]=slot[i];
    let delay=0;for(let i=0;i<n;i++)delay=Math.max(delay,slot[i]-at[i]);                          // pictures are decoded in order and never after they are shown
    const m=Math.ceil(12000/num),scale=num*m,D=den*m,end=Math.max(1,Math.round(t.dur[order[n-1]]*f));
    for(let i=0;i<n;i++){t.dts[i]=(slot[i]-slot[0])*D;t.ct[i]=(at[i]-slot[i]+delay)*D}
    for(let i=0;i<n;i++)t.dur[i]=i<n-1?t.dts[i+1]-t.dts[i]:end*D;t.dts[n]=t.dts[n-1]+t.dur[n-1];
    t.origin=(delay-slot[0])*D;t.scale=scale;t.fps=n*scale/t.dts[n];t.steadied=true;
    const a=t.mdhd.body.slice();new DataView(a.buffer).setUint32(a[0]===1?20:12,scale);t.mdhd={type:'mdhd',raw:box('mdhd',a),body:a};return}
}
async function parseMP4(file){let o=0,ftyp=null,moov=null;while(o+8<=file.size){let head=new Uint8Array(await file.slice(o,o+16).arrayBuffer());let n=u32(head,0),t=str(head,4);if(n===1)n=u64(head,8);if(!n)n=file.size-o;if(n<8||n>file.size-o)throw Error('Invalid MP4 file');if(t==='ftyp')ftyp=new Uint8Array(await file.slice(o,o+n).arrayBuffer());if(t==='moov'){if(n>150e6)throw Error('MP4 index is too large');moov=boxes(new Uint8Array(await file.slice(o,o+n).arrayBuffer()))[0]}o+=n}
if(!moov||!ftyp)throw Error('Please choose a standard MP4 file (not fragmented MP4).');
if(child(moov,'mvex'))throw Error('Fragmented MP4 is not supported. Use a standard MP4.');
let mv=child(moov,'mvhd'),movie=timeInfo(mv),tracks=children(moov).filter(b=>b.type==='trak').map(b=>track(b,movie.scale)).filter(Boolean),video=tracks.find(t=>t.type==='vide');if(!video||video.n===0)throw Error('No playable video track');
steadyFrames(video);
let keys=video.keys||Array.from({length:video.n},(_,i)=>i);if(!keys.length)throw Error('No video keyframes');
let keytimes=keys.map(i=>Math.max(0,(video.dts[i]+video.ct[i]-video.origin)/video.scale));
let duration=movie.duration/movie.scale||video.dts[video.n]/video.scale;
return {file,ftyp,moov,mv,movie,tracks,video,keys,keytimes,duration}
}
function lower(a,x){let l=0,r=a.length;while(l<r){let m=(l+r)>>1;if(a[m]<x)l=m+1;else r=m}return l}
function nearest(m,t){if(t<=0)return 0;if(t>=m.duration-.01)return m.keys.length;let i=lower(m.keytimes,t);if(i===0)return 0;if(i>=m.keys.length)return m.keys.length-1;return t-m.keytimes[i-1]<=m.keytimes[i]-t?i-1:i}
function boundary(m,k){return k===m.keys.length?m.duration:m.keytimes[k]}
function range(m,from,to){let a=nearest(m,from),b=nearest(m,to);if(b<=a)b=Math.min(m.keys.length,a+1);if(a>=b)throw Error('Select a longer range');return {a,b,start:boundary(m,a),end:boundary(m,b)}}
/* A part normally ends at the keyframe nearest to the wanted time. From one hour up the length is usually a site's limit
   (Facebook, 120 minutes), so a part then ends at the last keyframe that keeps it within that length. */
const STRICT=3600;
function splitRanges(m,minutes){let list=[],step=minutes*60,last=0,strict=step>=STRICT;for(let t=step;t<m.duration;t=strict?boundary(m,last)+step:t+step){let k=strict?Math.max(last+1,lower(m.keytimes,t+1e-6)-1):nearest(m,t);if(k>last&&k<m.keys.length){list.push({a:last,b:k,start:boundary(m,last),end:boundary(m,k)});last=k}if(list.length>5000)throw Error('Choose a longer part length')}if(last<m.keys.length)list.push({a:last,b:m.keys.length,start:boundary(m,last),end:m.duration});return list}
/* Some movies are joined from pieces whose picture size differs, and announce each new size only inside the stream. InsertVideo.scan
   lists those changes in track.sets; a part must start with the description that is in force there, not the movie's first one. */
const setsAt=(t,i)=>t.sets?.list.findLast(x=>x.i<=i);
function makePlan(m,r){let plan=[];for(let t of m.tracks){let a,b;if(t===m.video){a=m.keys[r.a];b=r.b===m.keys.length?t.n:m.keys[r.b]}else{let start=t.origin+r.start*t.scale,end=t.origin+r.end*t.scale;a=Math.max(0,lower(t.dts,start)-1);if(t.dts[a+1]<=start)a++;b=Math.min(t.n,lower(t.dts,end))}if(b<=a||a>=t.n)continue;
let samples=[],bytes=0,base=t.dts[a],minPts=Infinity,maxPts=-Infinity;
for(let i=a;i<b;i++){let p=t.dts[i]-base+t.ct[i];minPts=Math.min(minPts,p);maxPts=Math.max(maxPts,p+t.dur[i]);let o=t.offs[i],s=t.sizes[i];if(o+s>(m.end||m.file.size))throw Error('Invalid sample offset');if(samples.length&&samples.at(-1)[1]===o)samples.at(-1)[1]=o+s;else samples.push([o,o+s]);bytes+=s}
let edit=t===m.video?Math.max(0,minPts):Math.max(0,t.origin+r.start*t.scale-base);let playTicks=Math.max(1,Math.min(maxPts-edit,(r.end-r.start)*t.scale));let movieTicks=Math.round(playTicks/t.scale*outScale(m));
plan.push({t,a,b,samples,bytes,mediaDuration:t.dts[b]-base,edit:Math.round(edit),movieTicks})}return plan}
/* Lays the parts out like a normal MP4: about one second of picture, then the same second of sound, and so on.
   Sites that look at the start of an upload need both there. Fills p.chunks and returns the byte ranges to copy, in order. */
function interleave(plan){let at=0,ranges=[],lanes=plan.map(p=>{p.chunks=[];return {p,i:p.a}});
for(let until=1;lanes.some(l=>l.i<l.p.b);until++)for(let l of lanes){let {t,a,b,edit}=l.p,limit=t.dts[a]+edit+until*t.scale,first=l.i,start=at;
  while(l.i<b&&(t.dts[l.i]<limit)){let o=t.offs[l.i],s=t.sizes[l.i++],last=ranges.at(-1);if(last&&last[1]===o)last[1]=o+s;else ranges.push([o,o+s]);at+=s}
  if(l.i>first)l.p.chunks.push([start,l.i-first])}
return ranges}
function outputTrack(p,offset){let {t,a,b}=p,n=b-a,runs=[];p.chunks.forEach(([,count],i)=>{if(!runs.length||runs.at(-1)[1]!==count)runs.push([i+1,count,1])});
let newSt=[setsAt(t,a)?.stsd||t.stsd.raw,runTable('stts',0,t.dur.subarray(a,b))];
if(t.ct.subarray(a,b).some(x=>x!==0)){newSt.push(runTable('ctts',t.ct.subarray(a,b).some(x=>x<0)?1:0,t.ct.subarray(a,b)))}
newSt.push(full('stsc',0,pack(runs.length),words(runs.flat())),full('stsz',0,pack(0,n),words(t.sizes.subarray(a,b))),full('co64',0,pack(p.chunks.length),(()=>{let out=new Uint8Array(p.chunks.length*8),d=new DataView(out.buffer);p.chunks.forEach(([at],i)=>d.setBigUint64(i*8,BigInt(offset+at)));return out})()));
if(t.keys){let keys=t.keys.filter(k=>k>=a&&k<b).map(k=>k-a+1);newSt.push(full('stss',0,pack(keys.length),words(keys)))}
let st=box('stbl',...newSt),mi=box('minf',...children(t.mi).map(x=>x.type==='stbl'?st:x.raw)),md=box('mdia',...children(t.md).map(x=>x.type==='minf'?mi:x.type==='mdhd'?durationBox(t.mdhd,p.mediaDuration,'mdhd'):x.raw));
let ed=editList(p.movieTicks,p.edit);
return box('trak',...children(t.b).filter(x=>!['edts','tref','udta'].includes(x.type)).flatMap(x=>x.type==='mdia'?[md]:x.type==='tkhd'?[durationBox(x,p.movieTicks,'tkhd'),ed]:[x.raw]))}
function cutMP4(m,r){let plan=makePlan(m,r);let bytes=plan.reduce((a,p)=>a+p.bytes,0),duration=Math.max(...plan.map(p=>p.movieTicks));if(!bytes)throw Error('No video samples in the selected section');let ranges=interleave(plan);let header=bytes+8>0xffffffff?join([pack(1),te.encode('mdat'),big(bytes+16)]):join([pack(bytes+8),te.encode('mdat')]);
function moov(start){return box('moov',movieHeader(m,duration),...plan.map(p=>outputTrack(p,start)))}
let preliminary=moov(0),final=moov(m.ftyp.length+preliminary.length+header.length),parts=[m.ftyp,final,header];for(let [a,b] of ranges)parts.push(m.file.slice(a,b));return new Blob(parts,{type:'video/mp4'})}

