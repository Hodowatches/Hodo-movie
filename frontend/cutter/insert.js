/*
 * Insert Video engine: builds a real MP4 in which a short video plays at one or more points of a long movie.
 *
 * The movie is never loaded into memory and, whenever possible, never re-encoded:
 *   - movie video/audio packets are copied byte for byte from disk;
 *   - the short video is copied too when it matches the movie, otherwise only the short video is converted;
 *   - for an exact (non-keyframe) position, only the few seconds between the surrounding keyframes are re-encoded;
 *   - a movie that is not H.264 / AAC is re-encoded completely (slow, and the UI says so).
 *
 * H.264 pictures from different encoders share one track by giving each encoder's parameter sets their own ids
 * (SPS/PPS ids are rewritten in the parameter sets and slice headers), so the file has a single, standard avc1 entry.
 * Depends on the box helpers in mp4.js and on AAC_WORKER_SOURCE from aac-worker.js.
 */
const InsertVideo=(()=>{
'use strict';
const BLOCK=1024, MB=1024*1024;
class UserError extends Error{}                       // message is already in Khmer
const fail=msg=>{throw new UserError(msg)};
const aborted=()=>new DOMException('Cancelled','AbortError');
const check=signal=>{if(signal?.aborted)throw aborted()};

/* ───────────── bits ───────────── */
class BitReader{
  constructor(a){this.a=a;this.p=0;this.n=a.length*8}
  u1(){if(this.p>=this.n)throw Error('H.264 header is truncated');const v=this.a[this.p>>3]>>(7-(this.p&7))&1;this.p++;return v}
  u(n){let v=0;while(n--)v=v*2+this.u1();return v}
  ue(){let z=0;while(!this.u1())if(++z>32)throw Error('Invalid H.264 header');return 2**z-1+this.u(z)}
  se(){const k=this.ue();return k&1?(k+1)/2:-k/2}
}
class BitWriter{
  constructor(size){this.a=new Uint8Array(size);this.p=0}
  u1(v){if(v)this.a[this.p>>3]|=128>>(this.p&7);this.p++}
  u(v,n){for(let i=n-1;i>=0;i--)this.u1(Math.floor(v/2**i)&1)}
  ue(v){const n=Math.floor(Math.log2(v+1));this.u(0,n);this.u(v+1,n+1)}
  copy(r,end){while(r.p<end&&(this.p&7))this.u1(r.u1());                 // align the output, then move whole bytes
    const s=r.p&7;while(end-r.p>=8){const i=r.p>>3;this.a[this.p>>3]=s?(r.a[i]<<s|r.a[i+1]>>(8-s))&255:r.a[i];r.p+=8;this.p+=8}
    while(r.p<end)this.u1(r.u1())}
  align(v){while(this.p&7)this.u1(v)}
  done(){return this.a.subarray(0,(this.p+7)>>3)}
}
const unescapeNal=a=>{const o=new Uint8Array(a.length);let n=0,z=0;for(let i=0;i<a.length;i++){if(z>=2&&a[i]===3){z=0;continue}z=a[i]?0:z+1;o[n++]=a[i]}return o.subarray(0,n)};
const escapeNal=a=>{const o=new Uint8Array(a.length+(a.length>>1)+4);let n=0,z=0;for(let i=0;i<a.length;i++){if(z>=2&&a[i]<=3){o[n++]=3;z=0}z=a[i]?0:z+1;o[n++]=a[i]}return o.subarray(0,n)};
const lastBit=a=>{let i=a.length-1;while(i>0&&!a[i])i--;let p=i*8+7,v=a[i];while(!(v&1)){v>>=1;p--}return p};     // rbsp_stop_one_bit
const same=(a,b)=>a.length===b.length&&a.every((x,i)=>x===b[i]);

/* ───────────── H.264 parameter sets ───────────── */
const HIGH=new Set([100,110,122,244,44,83,86,118,128,138,139,134,135]);
const SAR=[[1,1],[1,1],[12,11],[10,11],[16,11],[40,33],[24,11],[20,11],[32,11],[80,33],[18,11],[15,11],[64,33],[160,99],[4,3],[3,2],[2,1]];
function parseSPS(nal){
  const a=unescapeNal(nal),r=new BitReader(a);r.u(8);
  const s={rbsp:a,profile:r.u(8),compat:r.u(8),level:r.u(8)};s.idStart=r.p;s.id=r.ue();s.idEnd=r.p;
  s.chroma=1;s.depth=8;s.planes=0;
  if(HIGH.has(s.profile)){s.chroma=r.ue();if(s.chroma===3)s.planes=r.u1();s.depth=Math.max(8+r.ue(),8+r.ue());r.u1();
    if(r.u1())for(let i=0;i<(s.chroma===3?12:8);i++)if(r.u1()){let last=8,next=8;for(let j=0;j<(i<6?16:64);j++){if(next)next=(last+r.se()+256)%256;last=next||last}}}
  s.frameNumBits=r.ue()+4;s.pocType=r.ue();
  if(s.pocType===0)s.pocBits=r.ue()+4;else if(s.pocType===1){s.deltaZero=r.u1();r.se();r.se();for(let n=r.ue();n--;)r.se()}
  s.refs=r.ue();r.u1();const w=(r.ue()+1)*16,hu=r.ue()+1;s.frameMbsOnly=r.u1();if(!s.frameMbsOnly)r.u1();r.u1();
  let c=[0,0,0,0];if(r.u1())c=[r.ue(),r.ue(),r.ue(),r.ue()];
  const cx=s.chroma===0||s.chroma===3?1:2,cy=(s.chroma===1?2:1)*(2-s.frameMbsOnly);
  s.width=w-cx*(c[0]+c[1]);s.height=hu*16*(2-s.frameMbsOnly)-cy*(c[2]+c[3]);
  s.vuiPos=r.p;s.sar=null;s.color=null;s.range=null;
  if(r.u1()){if(r.u1()){const i=r.u(8);s.sar=i===255?[r.u(16),r.u(16)]:SAR[i]||null}
    if(r.u1())r.u1();
    if(r.u1()){r.u(3);s.range=r.u1();if(r.u1())s.color=[r.u(8),r.u(8),r.u(8)]}}
  return s}
function parsePPS(nal){
  const a=unescapeNal(nal),r=new BitReader(a);r.u(8);const p={rbsp:a,id:r.ue(),sps:r.ue()};p.restStart=r.p;
  p.cabac=r.u1();p.bottomPoc=r.u1();p.groups=r.ue();if(p.groups)return p;
  p.l0=r.ue()+1;p.l1=r.ue()+1;p.weighted=r.u1();p.bipred=r.u(2);r.se();r.se();r.se();p.deblock=r.u1();r.u1();p.redundant=r.u1();return p}
function rewriteSPS(s,id,vui){                        // new id; vui (optional) replaces whatever the encoder wrote
  const w=new BitWriter(s.rbsp.length+64),r=new BitReader(s.rbsp),end=lastBit(s.rbsp);
  w.copy(r,s.idStart);w.ue(id);r.p=s.idEnd;
  if(!vui){w.copy(r,end+1);w.align(0);return escapeNal(w.done())}
  w.copy(r,s.vuiPos);w.u1(1);
  if(vui.sar){w.u1(1);w.u(255,8);w.u(vui.sar[0],16);w.u(vui.sar[1],16)}else w.u1(0);
  w.u1(0);
  if(vui.color||vui.range){w.u1(1);w.u(5,3);w.u1(vui.range||0);if(vui.color){w.u1(1);vui.color.forEach(x=>w.u(x,8))}else w.u1(0)}else w.u1(0);
  w.u1(0);w.u1(0);w.u1(0);w.u1(0);w.u1(0);              // chroma location, timing, NAL HRD, VCL HRD, pic_struct
  w.u1(1);w.u1(1);w.ue(0);w.ue(0);w.ue(15);w.ue(15);w.ue(0);w.ue(Math.max(1,s.refs));   // no frame reordering
  w.u1(1);w.align(0);return escapeNal(w.done())}
function rewritePPS(p,id,sps){const w=new BitWriter(p.rbsp.length+16),r=new BitReader(p.rbsp);w.copy(r,8);w.ue(id);w.ue(sps);r.p=p.restStart;w.copy(r,lastBit(p.rbsp)+1);w.align(0);return escapeNal(w.done())}
/* Changes pic_parameter_set_id in a slice. CABAC data must start on a byte boundary, so the whole header is parsed. */
function rewriteSlice(nal,set){
  const a=unescapeNal(nal),r=new BitReader(a),w=new BitWriter(a.length+16),type=a[0]&31,ref=a[0]>>5&3,idr=type===5;
  r.u(8);r.ue();const st=r.ue()%5,at=r.p,old=r.ue(),p=set.pps.get(old);if(!p||p.groups)throw Error('Unsupported H.264 slice');
  const s=set.sps.get(p.sps),after=r.p,isP=st===0||st===3,isB=st===1,isI=st===2||st===4;
  w.copy(Object.assign(new BitReader(a),{}),at);w.ue(p.newId);
  if(!p.cabac){r.p=after;w.copy(r,lastBit(a)+1);w.align(0);return escapeNal(w.done())}
  if(st>2)throw Error('Unsupported H.264 slice');
  if(s.planes)r.u(2);r.u(s.frameNumBits);let field=0;if(!s.frameMbsOnly){field=r.u1();if(field)r.u1()}
  if(idr)r.ue();
  if(s.pocType===0){r.u(s.pocBits);if(p.bottomPoc&&!field)r.se()}else if(s.pocType===1&&!s.deltaZero){r.se();if(p.bottomPoc&&!field)r.se()}
  if(p.redundant)r.ue();if(isB)r.u1();let l0=p.l0,l1=p.l1;
  if(!isI&&r.u1()){l0=r.ue()+1;if(isB)l1=r.ue()+1}
  if(!isI)for(let k=0;k<(isB?2:1);k++)if(r.u1())while(r.ue()!==3)r.ue();
  if(p.weighted&&isP||p.bipred===1&&isB){const c=s.planes?0:s.chroma;r.ue();if(c)r.ue();
    for(const n of isB?[l0,l1]:[l0])for(let i=0;i<n;i++){if(r.u1()){r.se();r.se()}if(c&&r.u1()){r.se();r.se();r.se();r.se()}}}
  if(ref){if(idr)r.u(2);else if(r.u1())for(let op;(op=r.ue())!==0;){if(op!==5)r.ue();if(op===3)r.ue()}}
  if(!isI)r.ue();r.se();if(p.deblock&&r.ue()!==1){r.se();r.se()}
  const end=r.p,data=end+7>>3;r.p=after;w.copy(r,end);w.align(1);
  const head=w.done(),out=new Uint8Array(head.length+a.length-data);out.set(head);out.set(a.subarray(data),head.length);return escapeNal(out)}
function parseAvcC(b){
  const o={raw:b,profile:b[1],compat:b[2],level:b[3],lengthSize:(b[4]&3)+1,sps:[],pps:[]};let p=6;
  const take=(n,to)=>{while(n--){const l=b[p]<<8|b[p+1];to.push(b.slice(p+2,p+2+l));p+=2+l}};
  take(b[5]&31,o.sps);take(b[p++],o.pps);return o}
function* nals(a,ls){for(let o=0;o+ls<=a.length;){let n=0;for(let i=0;i<ls;i++)n=n*256+a[o+i];o+=ls;if(o+n>a.length)throw Error('Invalid H.264 sample');if(n)yield a.subarray(o,o+n);o+=n}}
/* All parameter sets of the output track, with ids that never collide. */
class ParamSets{
  constructor(movie){this.sps=[];this.pps=[];this.spsIds=new Set();this.ppsIds=new Set();this.cache=new Map();this.lengthSize=movie?.lengthSize||4;this.movie=movie;
    this.profile=movie?.profile||0;this.level=movie?.level||0;this.compat=movie?movie.compat:255;
    movie?.sps.forEach(n=>{this.sps.push(n);this.spsIds.add(parseSPS(n).id)});movie?.pps.forEach(n=>{this.pps.push(n);this.ppsIds.add(parsePPS(n).id)})}
  add(avcc,vui){                                       // returns the id map needed by convert()
    const key=[...avcc.sps,...avcc.pps].map(n=>n.join()).join('|')+(vui?'v':'');let set=this.cache.get(key);if(set)return set;
    const free=(ids,max)=>{for(let i=0;i<=max;i++)if(!ids.has(i)){ids.add(i);return i}throw Error('Too many H.264 parameter sets')};
    set={sps:new Map(),pps:new Map(),ls:avcc.lengthSize,trivial:true};
    for(const n of avcc.sps){const s=parseSPS(n);s.newId=free(this.spsIds,31);set.sps.set(s.id,s);if(s.newId!==s.id)set.trivial=false;this.sps.push(rewriteSPS(s,s.newId,vui));
      this.profile=Math.max(this.profile,s.profile);this.level=Math.max(this.level,s.level);this.compat&=s.compat}
    for(const n of avcc.pps){const p=parsePPS(n);p.newId=free(this.ppsIds,255);set.pps.set(p.id,p);if(p.newId!==p.id)set.trivial=false;this.pps.push(rewritePPS(p,p.newId,set.sps.get(p.sps).newId))}
    this.cache.set(key,set);return set}
  convert(data,set){                                   // sample → sample with the new ids, slices only
    const out=[];for(const n of nals(data,set.ls)){const t=n[0]&31;if(t!==1&&t!==5){if(t>=2&&t<=4)throw Error('Unsupported H.264 slice');continue}
      const x=set.trivial?n:rewriteSlice(n,set),h=new Uint8Array(this.lengthSize);for(let i=0,l=x.length;i<h.length;i++)h[i]=l/2**(8*(h.length-1-i))&255;out.push(h,x)}
    return join(out)}
  avcC(){
    const list=a=>a.flatMap(n=>[new Uint8Array([n.length>>8,n.length&255]),n]);const m=this.movie;
    const parts=[new Uint8Array([1,this.profile,this.compat,this.level,0xfc|this.lengthSize-1,0xe0|this.sps.length]),...list(this.sps),new Uint8Array([this.pps.length]),...list(this.pps)];
    if(HIGH.has(this.profile))parts.push(new Uint8Array([0xfd,0xf8,0xf8,0]));
    return box('avcC',...parts)}
}

/* ───────────── track description ───────────── */
const hex=(n,l=2)=>n.toString(16).padStart(l,'0').toUpperCase();
function sampleEntry(t){                               // first stsd entry and its child boxes
  const e=boxes(t.stsd.body,8)[0],b=e.body,v=t.type==='vide'?0:b[8]<<8|b[9];
  const skip=t.type==='vide'?78:v===1?44:v===2?64:28;let kids=[];
  try{kids=boxes(b,skip)}catch{}
  const wave=kids.find(k=>k.type==='wave');if(wave)try{kids=kids.concat(boxes(wave.body))}catch{}
  return {type:e.type,body:b,version:v,kids,get:n=>kids.find(k=>k.type===n)?.body}}
function edits(t,movieScale){
  const ed=child(t.b,'edts'),el=ed&&child(ed,'elst');if(!el)return {delay:0,count:0};
  const a=el.body,v=a[0],n=u32(a,4);let delay=0,count=0;
  for(let i=0,p=8;i<n;i++,p+=v?20:12){const dur=v?u64(a,p):u32(a,p),neg=(v?i32(a,p+8):i32(a,p+4))<0;if(neg){if(!count)delay+=dur/movieScale}else count++}
  return {delay,count}}
function rotation(t){const a=child(t.b,'tkhd').body,o=a[0]===1?52:40,x=i32(a,o),y=i32(a,o+4);return y>0&&!x?90:y<0&&!x?270:x<0?180:0}
function videoInfo(m){
  if(m.vinfo)return m.vinfo;const t=m.video,e=sampleEntry(t),i={t,e,file:m.file,fourcc:e.type,rot:rotation(t),...edits(t,m.movie.scale)};
  const dv=new DataView(e.body.buffer,e.body.byteOffset);i.W=dv.getUint16(24);i.H=dv.getUint16(26);i.depth=8;
  const pasp=e.get('pasp');i.sar=pasp&&u32(pasp,0)&&u32(pasp,4)?[u32(pasp,0),u32(pasp,4)]:null;
  const colr=e.get('colr');if(colr&&['nclx','nclc'].includes(str(colr,0))){const d=new DataView(colr.buffer,colr.byteOffset);i.color=[4,6,8].map(o=>d.getUint16(o));i.range=str(colr,0)==='nclx'&&colr.length>10?colr[10]>>7:0}
  const avcC=e.get('avcC'),hvcC=e.get('hvcC'),av1C=e.get('av1C'),vpcC=e.get('vpcC');
  if(avcC&&['avc1','avc3'].includes(e.type)){i.avc=parseAvcC(avcC);i.desc=avcC;i.codec='avc1.'+hex(avcC[1])+hex(avcC[2])+hex(avcC[3]);i.name='H.264';
    if(i.avc.sps.length){const s=i.sps=parseSPS(i.avc.sps[0]);i.W=s.width;i.H=s.height;i.depth=s.depth;i.sar=i.sar||s.sar;if(s.color){i.color=s.color;i.range=s.range}else if(!i.color)i.range=s.range||0}}
  else if(hvcC){const b=hvcC,pr=b[1]&31;let c=u32(b,2),rev=0;for(let k=0;k<32;k++){rev=rev*2+(c&1);c>>>=1}const cons=[...b.subarray(6,12)];while(cons.length&&!cons.at(-1))cons.pop();
    i.desc=b;i.codec=`${e.type==='hev1'?'hev1':'hvc1'}.${['','A','B','C'][b[1]>>6]}${pr}.${rev.toString(16).toUpperCase()}.${b[1]&32?'H':'L'}${b[12]}${cons.map(x=>'.'+x.toString(16).toUpperCase()).join('')}`;i.depth=8+(b[17]&7);i.name='HEVC (H.265)'}
  else if(av1C){const p=av1C[1]>>5,l=av1C[1]&31,x=av1C[2];i.depth=x&64?(x&32?12:10):8;i.codec=`av01.${p}.${String(l).padStart(2,'0')}${x>>7?'H':'M'}.${String(i.depth).padStart(2,'0')}`;i.name='AV1'}
  else if(vpcC){i.depth=vpcC[6]>>4;i.codec=`${e.type}.${[vpcC[4],vpcC[5],i.depth].map(x=>String(x).padStart(2,'0')).join('.')}`;i.name='VP9'}
  else i.name=e.type;
  i.par=i.sar?i.sar[0]/i.sar[1]:1;i.matrix=i.color&&[1,5,6,7,9,10].includes(i.color[2])?i.color[2]:i.H>=720||i.W>=1280?1:6;i.range=i.range||0;
  i.fps=t.n/(t.dts[t.n]/t.scale)||30;let bytes=0;for(let k=0;k<t.n;k++)bytes+=t.sizes[k];i.bitrate=bytes*8/(t.dts[t.n]/t.scale)||0;
  let end=-Infinity;for(let k=Math.max(0,t.n-64);k<t.n;k++)end=Math.max(end,t.dts[k]+t.ct[k]+t.dur[k]);i.endTicks=end;i.end=i.delay+(end-t.origin)/t.scale;
  return m.vinfo=i}
const RATES=[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
function parseASC(a){
  const r=new BitReader(a),aot=()=>{const x=r.u(5);return x===31?32+r.u(6):x},freq=()=>{const x=r.u(4);return x===15?r.u(24):RATES[x]};
  const c={aot:aot(),rate:freq(),channels:r.u(4),sbr:false};
  if(c.aot===5||c.aot===29){c.sbr=true;freq();aot()}
  c.short=r.u1();if(!c.sbr){r.p=0;for(let p=16;p+11<=r.n;p++){r.p=p;if(r.u(11)===0x2b7){if(r.n-r.p>=6&&aot()===5&&r.n-r.p>=1&&r.u1())c.sbr=true;break}}}
  return c}
function esds(b){                                      // → {oti, asc}
  let p=4,o={};const len=()=>{let n=0,x;do{x=b[p++];n=n<<7|x&127}while(x&128);return n};
  while(p<b.length-1){const tag=b[p++],n=len();if(tag===3){const f=b[p+2];p+=3+(f&128?2:0)+(f&64?1+b[p+3]:0)+(f&32?2:0)}else if(tag===4){o.oti=b[p];p+=13}else{if(tag===5)o.asc=b.slice(p,p+n);p+=n}}
  return o}
function audioInfo(m){
  if(m.ainfo!==undefined)return m.ainfo;const t=m.tracks.find(x=>x.type==='soun'&&x.n);if(!t)return m.ainfo=null;
  const e=sampleEntry(t),i={t,e,file:m.file,...edits(t,m.movie.scale)};const dv=new DataView(e.body.buffer,e.body.byteOffset);
  i.channels=dv.getUint16(16);i.rate=dv.getUint16(24);i.name=e.type;
  if(e.type==='mp4a'&&e.get('esds')){const d=esds(e.get('esds'));if(d.oti===0x40||d.oti===0x67){i.name='AAC';i.asc=d.asc;const c=i.conf=parseASC(d.asc);i.desc=d.asc;i.codec='mp4a.40.'+c.aot;i.rate=c.rate;i.channels=c.channels||i.channels;
      i.plain=c.aot===2&&!c.sbr&&!c.short&&c.channels>0&&c.channels<7&&RATES.includes(c.rate)}
    else if(d.oti===0x6b||d.oti===0x69){i.name='MP3';i.codec='mp3'}}
  else if(e.type==='.mp3'){i.name='MP3';i.codec='mp3'}
  else if(e.type==='Opus'){i.name='Opus';i.codec='opus';i.rate=48000}
  else if(e.type==='fLaC'&&e.get('dfLa')){i.name='FLAC';i.codec='flac';i.desc=join([te.encode('fLaC'),e.get('dfLa').slice(4)])}
  else if(e.type==='sowt'&&e.version<2){i.name='PCM';i.codec='pcm-s16'}
  else if(e.type==='ac-3'||e.type==='ec-3')i.name=e.type==='ac-3'?'Dolby AC-3':'Dolby E-AC-3';
  let bytes=0;for(let k=0;k<t.n;k++)bytes+=t.sizes[k];i.bitrate=bytes*8/(t.dts[t.n]/t.scale)||0;i.end=i.delay+(t.dts[t.n]-t.origin)/t.scale;
  return m.ainfo=i}

/* ───────────── reading from disk ───────────── */
class Reader{                                          // small LRU of 4 MB pages; sequential reads stay cheap
  constructor(f){this.f=f;this.pages=new Map()}
  load(i){const p=this.f.slice(i*4*MB,(i+1)*4*MB).arrayBuffer().then(b=>new Uint8Array(b),()=>fail('មិនអាចអានឯកសារបានទេ។ សូមពិនិត្យថាឯកសារមិនត្រូវបានផ្លាស់ទី លុប ឬកែប្រែ។'));p.catch(()=>{});
    if(this.pages.size>7)this.pages.delete(this.pages.keys().next().value);this.pages.set(i,p);return p}
  page(i){let p=this.pages.get(i);if(p){this.pages.delete(i);this.pages.set(i,p)}else p=this.load(i);
    if(this.pages.has(i-1)&&!this.pages.has(i+1)&&(i+1)*4*MB<this.f.size)this.load(i+1);return p}      // read ahead while moving forward
  async get(o,n){const out=new Uint8Array(n);let d=0;while(d<n){const i=Math.floor((o+d)/(4*MB)),p=await this.page(i),s=o+d-i*4*MB,l=Math.min(n-d,p.length-s);if(l<=0)fail('ឯកសារវីដេអូមិនពេញលេញ ឬខូច។');out.set(p.subarray(s,s+l),d);d+=l}return out}
}
const readers=new WeakMap(),reader=f=>{let r=readers.get(f);if(!r)readers.set(f,r=new Reader(f));return r};
const readSample=(info,i)=>reader(info.file).get(info.t.offs[i],info.t.sizes[i]);
async function isIDR(info,i){                          // true only for a real IDR picture (safe to switch parameter sets)
  const c=info.idr||(info.idr=new Map());if(c.has(i))return c.get(i);const {t}=info,ls=info.avc.lengthSize,end=t.offs[i]+t.sizes[i];let o=t.offs[i],v=false;
  while(o+ls<end){const h=await reader(info.file).get(o,ls+1);let n=0;for(let k=0;k<ls;k++)n=n*256+h[k];const ty=h[ls]&31;if(ty>=1&&ty<=5){v=ty===5;break}o+=ls+n}
  c.set(i,v);return v}

async function startsIDR(info,i){                      // the same from a small read of its own, for looking far ahead; false when unsure
  const {t}=info,ls=info.avc.lengthSize,a=new Uint8Array(await info.file.slice(t.offs[i],t.offs[i]+Math.min(t.sizes[i],8192)).arrayBuffer());
  for(let o=0;o+ls<a.length;){let n=0;for(let k=0;k<ls;k++)n=n*256+a[o+k];const ty=a[o+ls]&31;if(ty>=1&&ty<=5)return ty===5;o+=ls+n}return false}

/* ───────────── codecs ───────────── */
/* A tiny async queue: producers push, one consumer waits. */
class Mailbox{constructor(){this.q=[];this.err=null;this.wake=null}
  push(x){this.q.push(x);this.ping()} fail(e){this.err=this.err||e;this.ping()} ping(){const w=this.wake;this.wake=null;w?.()}
  wait(){return new Promise(r=>{this.wake=r})}}
const codecFailure=(what,e)=>new UserError(`${what} (${e?.message||e})`);
async function* decode(kind,cfg,chunks,signal){        // chunks: async iterator of {type,timestamp,duration,data}
  const video=kind==='video',box_=new Mailbox(),Dec=video?VideoDecoder:AudioDecoder,Chunk=video?EncodedVideoChunk:EncodedAudioChunk;
  const what=video?'មិនអាចឌិកូដរូបភាពវីដេអូបានទេ':'មិនអាចឌិកូដសំឡេងបានទេ';
  const dec=new Dec({output:f=>box_.push(f),error:e=>box_.fail(codecFailure(what,e))});let ended=false,flushed=false;
  const stop=()=>box_.fail(aborted());signal?.addEventListener('abort',stop);dec.addEventListener('dequeue',()=>box_.ping());
  try{dec.configure(cfg);
    for(;;){check(signal);if(box_.err)throw box_.err;
      if(!ended&&box_.q.length<6&&dec.decodeQueueSize<12){const n=await chunks.next();if(n.done){ended=true;dec.flush().then(()=>{flushed=true;box_.ping()},e=>box_.fail(codecFailure(what,e)))}else dec.decode(new Chunk(n.value));continue}
      if(box_.q.length){yield box_.q.shift();continue}
      if(flushed)return;await box_.wait()}
  }finally{signal?.removeEventListener('abort',stop);box_.q.forEach(f=>f.close());box_.q=[];if(dec.state!=='closed')dec.close();chunks.return?.()}}
async function* encodeVideo(cfg,frames,signal){        // frames: {frame,key} → {data,key,config}
  const box_=new Mailbox();let last=null,count=0;const what='មិនអាចបង្កើតវីដេអូ H.264 បានទេ';
  const enc=new VideoEncoder({output:(c,meta)=>{if(meta?.decoderConfig?.description){const d=meta.decoderConfig.description;last=parseAvcC(new Uint8Array(d.buffer?d.buffer.slice(d.byteOffset,d.byteOffset+d.byteLength):d.slice(0)))}
    const data=new Uint8Array(c.byteLength);c.copyTo(data);box_.push({data,key:c.type==='key',avc:last})},error:e=>box_.fail(codecFailure(what,e))});
  const stop=()=>box_.fail(aborted());signal?.addEventListener('abort',stop);enc.addEventListener('dequeue',()=>box_.ping());
  try{enc.configure(cfg);
    for await(const {frame,key} of frames){try{check(signal);if(box_.err)throw box_.err;enc.encode(frame,{keyFrame:key||count===0});count++}finally{frame.close()}
      while(box_.q.length)yield box_.q.shift();
      while(enc.encodeQueueSize>5&&!box_.err)await box_.wait()}
    if(box_.err)throw box_.err;let done=false;enc.flush().then(()=>{done=true;box_.ping()},e=>box_.fail(codecFailure(what,e)));
    for(;;){if(box_.err)throw box_.err;if(box_.q.length){yield box_.q.shift();continue}if(done)break;await box_.wait()}
  }finally{signal?.removeEventListener('abort',stop);if(enc.state!=='closed')enc.close();frames.return?.()}}
async function videoEncoderConfig(W,H,fps,bitrate){
  const mbs=Math.ceil(W/16)*Math.ceil(H/16),rate=mbs*Math.max(fps,24);
  const level=[[1620,40500,30],[3600,108000,31],[5120,216000,32],[8192,245760,40],[8704,522240,42],[22080,589824,50],[36864,983040,51],[36864,2073600,52]].find(l=>mbs<=l[0]&&rate<=l[1])?.[2]||52;
  if('VideoEncoder' in window)for(const p of ['6400','4D00','42E0']){const c={codec:'avc1.'+p+hex(level),width:W,height:H,bitrate:Math.round(bitrate),framerate:Math.min(120,Math.max(1,Math.round(fps))),bitrateMode:'variable',latencyMode:'quality',avc:{format:'avc'}};
    try{if((await VideoEncoder.isConfigSupported(c)).supported)return c}catch{}}
  return null}
const colorSpace=i=>{const [matrix,primaries]=i.matrix===1?['bt709','bt709']:i.matrix>=9?['bt2020-ncl','bt2020']:['smpte170m','smpte170m'];return {matrix,primaries,transfer:'bt709',fullRange:!!i.range}};
const videoDecoderConfig=i=>i.codec?{codec:i.codec,...(i.desc?{description:i.desc}:{}),codedWidth:i.W,codedHeight:i.H,...(i.color?{}:{colorSpace:colorSpace(i)})}:null;   // untagged colours: state our assumption
const audioDecoderConfig=i=>i.codec?{codec:i.codec,sampleRate:i.rate,numberOfChannels:i.channels,...(i.desc?{description:i.desc}:{})}:null;
/* Without a hardware H.264 encoder every picture has to come back from the graphics card, which takes longer than all the rest:
   then the movie is decoded in software as well, when the browser can do that for its format. The pictures are the same.
   Otherwise (HEVC) Grabber brings them back faster than the browser does by itself. */
async function pickDecoder(info,encoder){
  if(info.soft!==undefined||!encoder)return;const slow=!(await VideoEncoder.isConfigSupported({...encoder,hardwareAcceleration:'prefer-hardware'}).catch(()=>({}))).supported;
  info.soft=slow&&await canDecode('VideoDecoder',{...videoDecoderConfig(info),hardwareAcceleration:'prefer-software'});info.grab=slow&&!info.soft&&info.depth===8&&info.matrix===1&&!info.range}
async function canDecode(kind,cfg){const D=window[kind];if(!cfg||!D)return false;try{return (await D.isConfigSupported(cfg)).supported}catch{return false}}

class AacEncoder{                                      // FFmpeg's AAC-LC encoder in a worker; same result in every browser
  constructor(rate,channels,bitrate){this.rate=rate;this.ch=channels;this.id=0;this.wait=new Map();const url=URL.createObjectURL(new Blob([AAC_WORKER_SOURCE],{type:'text/javascript'}));
    this.w=new Worker(url);this.fail=e=>{this.dead=e;this.wait.forEach(p=>p[1](e));this.wait.clear()};this.w.onerror=e=>this.fail(codecFailure('មិនអាចបើកកម្មវិធីបង្កើតសំឡេង AAC',e));
    this.w.onmessage=({data})=>{const p=this.wait.get(data.id);this.wait.delete(data.id);data.success?p?.[0](data.data):p?.[1](codecFailure('មិនអាចបង្កើតសំឡេង AAC',data.error))};
    this.ready=this.send({type:'init',data:{numberOfChannels:channels,sampleRate:rate,bitrate}}).then(r=>{URL.revokeObjectURL(url);this.ctx=r.ctx;this.asc=new Uint8Array(r.extradata)})}
  send(command){if(this.dead)return Promise.reject(this.dead);const id=this.id++,job=new Promise((a,b)=>{this.wait.set(id,[a,b]);this.w.postMessage({id,command})});job.catch(()=>{});return job}
  encode(pcm,block){const job=this.send({type:'encode',data:{ctx:this.ctx,audioData:pcm.buffer,timestamp:block*BLOCK}}).then(r=>r.packets);job.catch(()=>{});return job}
  flush(){return this.send({type:'flush',data:{ctx:this.ctx}}).then(r=>r.packets)}
  close(){this.w.terminate();this.fail(aborted())}
}
async function* encodeAudio(cfg,blocks,signal){        // Float32 interleaved 1024-frame blocks → {data, block}; block -1 is priming
  const enc=new AacEncoder(cfg.rate,cfg.channels,cfg.bitrate);try{await enc.ready;let i=0,jobs=[];const out=function*(r){for(const list of r)for(const p of list)yield {data:new Uint8Array(p.encodedData),block:Math.round(p.pts/BLOCK)}};
    for await(const b of blocks){check(signal);jobs.push(enc.encode(b,i++));if(jobs.length>=64){const r=await Promise.all(jobs);jobs=[];yield* out(r)}}
    jobs.push(enc.flush());yield* out(await Promise.all(jobs))
  }finally{enc.close();blocks.return?.()}}

/* ───────────── movies whose picture size changes inside the stream ───────────── */
function hevcSize(nal){
  const r=new BitReader(unescapeNal(nal));r.u(20);const layers=r.u(3);r.u1();r.p+=96;const has=[];
  for(let i=0;i<layers;i++)has.push([r.u1(),r.u1()]);if(layers)r.p+=2*(8-layers);for(const [p,l] of has)r.p+=(p?88:0)+(l?8:0);
  r.ue();const c=r.ue();if(c===3)r.u1();let W=r.ue(),H=r.ue();if(r.u1()){const x=c===1||c===2?2:1,y=c===1?2:1;W-=x*(r.ue()+r.ue());H-=y*(r.ue()+r.ue())}return {W,H}}
/* Reads the parameter sets stored in front of the keyframes. Result in track.sets: null when the format has none, else
   {hevc, ls, list:[{i, nals, W, H, stsd}], varied}: list holds every change, varied says that the picture size changes. */
async function scan(m){
  const t=m.video;if(t.sets!==undefined)return t.sets;const e=sampleEntry(t),hvcC=e.get('hvcC'),avcC=e.get('avcC'),conf=hvcC||avcC;t.sets=null;if(!conf)return null;
  const hevc=!!hvcC,ls=(conf[hevc?21:4]&3)+1,kinds=hevc?[32,33,34]:[7,8],spsKind=hevc?33:7,kind=n=>hevc?n[0]>>1&63:n[0]&31,first=Object.fromEntries(kinds.map(k=>[k,[]]));
  if(hevc){let p=23;for(let n=hvcC[22];n--;){const k=hvcC[p]&63;let c=hvcC[p+1]<<8|hvcC[p+2];p+=3;while(c--){const l=hvcC[p]<<8|hvcC[p+1];if(first[k])first[k].push(hvcC.slice(p+2,p+2+l));p+=2+l}}}
  else{const c=parseAvcC(avcC);first[7]=c.sps;first[8]=c.pps}
  const describe=(i,nals)=>{const s=nals[spsKind][0];if(!s)return {i,nals};const d=hevc?hevcSize(s):(({width:W,height:H})=>({W,H}))(parseSPS(s));
    const u=(...v)=>new Uint8Array(v),list=a=>a.flatMap(n=>[u(n.length>>8,n.length&255),n]);
    const c=hevc?box('hvcC',hvcC.slice(0,22),u(kinds.length),...kinds.flatMap(k=>[u(128|k,0,nals[k].length),...list(nals[k])]))
      :box('avcC',u(1,s[1],s[2],s[3],avcC[4],0xe0|nals[7].length),...list(nals[7]),u(nals[8].length),...list(nals[8]),...(HIGH.has(s[1])?[u(0xfc|parseSPS(s).chroma,0xf8|parseSPS(s).depth-8,0xf8|parseSPS(s).depth-8,0)]:[]));
    const head=e.body.slice(0,78);new DataView(head.buffer).setUint16(24,d.W);new DataView(head.buffer).setUint16(26,d.H);
    return {i,nals,...d,stsd:full('stsd',0,pack(1),box(e.type,head,c,...e.kids.filter(k=>k.type!=='hvcC'&&k.type!=='avcC').map(k=>k.raw)))}};
  /* the sets in front of keyframe i, reading only the first bytes of the sample */
  const inBand=async i=>{const end=t.offs[i]+t.sizes[i],found={};let o=t.offs[i],a=null,base=0;
    const need=async(p,n)=>{if(!a||p<base||p+n>base+a.length){base=p;a=new Uint8Array(await m.file.slice(p,Math.min(end,p+Math.max(n,2048))).arrayBuffer())}return a.subarray(p-base,p-base+n)};
    while(o+ls<end){const h=await need(o,ls+1);let n=0;for(let k=0;k<ls;k++)n=n*256+h[k];if(!n||o+ls+n>end)break;const k=kind(h.subarray(ls));if(hevc?k<32:k>=1&&k<=5)break;
      if(kinds.includes(k))(found[k]=found[k]||[]).push((await need(o+ls,n)).slice());o+=ls+n}
    return found};
  const list=[{...describe(0,first),stsd:null}],keys=m.keys,JOBS=16;let now=first;
  for(let at=0;at<keys.length;at+=JOBS){const got=await Promise.all(Array.from(keys.slice(at,at+JOBS),inBand));
    got.forEach((f,j)=>{const next={...now,...f};if(kinds.every(k=>next[k].length===now[k].length&&next[k].every((n,x)=>same(n,now[k][x]))))return;now=next;const d=describe(keys[at+j],next);if(d.i===0)list.length=0;list.push(d)})}
  const sized=list.filter(x=>x.W);return t.sets={hevc,ls,kinds,list,varied:sized.some(x=>x.W!==sized[0].W||x.H!==sized[0].H)}}
function annexB(sets,data,now){                        // length-prefixed sample → start codes, with the sets in force in front of a keyframe
  const start=new Uint8Array([0,0,0,1]),out=[],own=n=>sets.kinds.includes(sets.hevc?n[0]>>1&63:n[0]&31);
  if(now)for(const k of sets.kinds)for(const n of now.nals[k])out.push(start,n);
  for(const n of nals(data,sets.ls))if(!now||!own(n))out.push(start,n);return join(out)}

/* ───────────── pictures ───────────── */
/* Draws a picture into the movie's frame (aspect ratio, pixel shape, rotation and colour matrix all taken from the movie). */
class FrameFitter{
  constructor(from,to,fit){Object.assign(this,{from,to,fit});this.W=to.W;this.H=to.H;this.c=new OffscreenCanvas(this.W,this.H);this.g=this.c.getContext('2d',{willReadFrequently:true,alpha:false});this.g.imageSmoothingQuality='high'}
  convert(f,timestamp,duration){
    const {from:a,to:m,g,W,H}=this,turned=r=>r===90||r===270;
    const aw=f.visibleRect?f.visibleRect.width*a.par:f.displayWidth,ah=f.visibleRect?f.visibleRect.height:f.displayHeight;
    const dw=turned(m.rot)?H:W*m.par,dh=turned(m.rot)?W*m.par:H,uw=turned(a.rot)?ah:aw,uh=turned(a.rot)?aw:ah,s=(this.fit==='cover'?Math.max:Math.min)(dw/uw,dh/uh);
    g.setTransform(1,0,0,1,0,0);g.fillStyle='#000';g.fillRect(0,0,W,H);g.translate(W/2,H/2);g.scale(1/m.par,1);g.rotate(-m.rot*Math.PI/180);g.scale(s,s);g.rotate(a.rot*Math.PI/180);g.drawImage(f,-aw/2,-ah/2,aw,ah);
    return new VideoFrame(toI420(g.getImageData(0,0,W,H).data,W,H,m.matrix,m.range),{format:'I420',codedWidth:W,codedHeight:H,timestamp,duration,colorSpace:colorSpace(m)})}
}
function toI420(p,W,H,matrix,full){
  const [kr,kb]=matrix===1?[.2126,.0722]:matrix>=9?[.2627,.0593]:[.299,.114],kg=1-kr-kb,S=65536,ys=full?1:219/255,cs=full?1:224/255,yo=full?0:16;
  const yr=kr*ys*S|0,yg=kg*ys*S|0,yb=kb*ys*S|0,cb=cs*S/2/(1-kb)/4,cr=cs*S/2/(1-kr)/4;
  const ur=-kr*cb|0,ug=-kg*cb|0,ub=(1-kb)*cb|0,vr=(1-kr)*cr|0,vg=-kg*cr|0,vb=-kb*cr|0,yh=yo*S+S/2,ch=128*S+S/2;
  const cw=W>>1,out=new Uint8ClampedArray(W*H*3/2),U=W*H,V=U+cw*(H>>1);
  for(let y=0;y<H;y+=2){let i=y*W*4,j=i+W*4,o=y*W,q=o+W,c=(y>>1)*cw;
    for(let x=0;x<W;x+=2,i+=8,j+=8,o+=2,q+=2,c++){
      const r0=p[i],g0=p[i+1],b0=p[i+2],r1=p[i+4],g1=p[i+5],b1=p[i+6],r2=p[j],g2=p[j+1],b2=p[j+2],r3=p[j+4],g3=p[j+5],b3=p[j+6];
      out[o]=yr*r0+yg*g0+yb*b0+yh>>16;out[o+1]=yr*r1+yg*g1+yb*b1+yh>>16;out[q]=yr*r2+yg*g2+yb*b2+yh>>16;out[q+1]=yr*r3+yg*g3+yb*b3+yh>>16;
      const r=r0+r1+r2+r3,g=g0+g1+g2+g3,b=b0+b1+b2+b3;out[U+c]=ur*r+ug*g+ub*b+ch>>16;out[V+c]=vr*r+vg*g+vb*b+ch>>16}}
  return out}
/* A short WebM film with a clear background (VP8 or VP9, the coverage in a second stream next to each picture), made to lie over the
   movie like a picture. WebCodecs has no such films, so both streams are read here and decoded side by side.
   `width` and `height` are those of the part that is ever covered, at x, y in the film's own frame of fullW by fullH. */
class MovingAd{
  static async open(file){
    if(file.size>300*MB)fail('វីដេអូផ្សាយពាណិជ្ជកម្មនេះធំពេក។');const ad=new MovingAd();ad.moving=true;ad.kept=new Map();ad.read(new Uint8Array(await file.arrayBuffer()));
    if(!ad.list.length)fail('ឯកសារ WebM នេះខូច ឬមិនត្រូវបានគាំទ្រ។');if(ad.list.some(x=>!x.alpha))fail('វីដេអូ WebM នេះគ្មានផ្ទៃថ្លាទេ ដូច្នេះវានឹងបាំងរឿង។ សូមប្រើ WebM ដែលមានផ្ទៃថ្លា ឬប្រើ «បញ្ចូលវីដេអូ»។');
    const n=ad.count=ad.list.length,gaps=ad.list.slice(1).map((x,i)=>x.at-ad.list[i].at).sort((a,b)=>a-b),step=gaps.length?(ad.list[n-1].at-ad.list[0].at)/(n-1):1/30;ad.fps=1/step;ad.duration=n*step;
    if(!(step>0)||gaps[0]<=0||ad.duration>60.5)fail('វីដេអូផ្សាយពាណិជ្ជកម្មលើរឿងត្រូវខ្លីជាង 60 វិនាទី។');
    let x0=1e9,y0=1e9,x1=0,y1=0;for await(const f of ad.stream('alpha')){const {d,W,H}=f;ad.fullW=W;ad.fullH=H;for(let y=0,o=0;y<H;y++)for(let x=0;x<W;x++,o++)if(d[o]>6){if(x<x0)x0=x;if(x>=x1)x1=x+1;if(y<y0)y0=y;if(y>=y1)y1=y+1}}
    if(x1<=x0)fail('វីដេអូ WebM នេះថ្លាទាំងអស់។');x0&=~1;y0&=~1;Object.assign(ad,{x:x0,y:y0,width:x1-x0,height:y1-y0});return ad}
  read(a){                                             // the few Matroska elements that matter
    const num=(o,keep)=>{let l=1,m=128;while(l<=8&&!(a[o]&m)){l++;m>>=1}if(l>8)throw Error('Invalid WebM');let v=keep?a[o]:a[o]&m-1,open=(a[o]&m-1)===m-1;for(let i=1;i<l;i++){v=v*256+a[o+i];if(a[o+i]!==255)open=false}return [v,l,open]};
    const int=(o,e)=>{let v=0;for(;o<e;o++)v=v*256+a[o];return v},text=(o,e)=>String.fromCharCode(...a.subarray(o,e)).replace(/\0+$/,'');
    this.list=[];let scale=1e6,cluster=0,track=null,now={},group=null;const tracks=[];
    const block=(o,e,alpha)=>{const [t,l]=num(o),at=((a[o+l]<<8|a[o+l+1])<<16>>16);if(!track)track=tracks.find(x=>x.type===1);if(!track||t!==track.number||a[o+l+2]&6)return;this.list.push({at:(cluster+at)*scale/1e9,data:a.subarray(o+l+3,e),alpha})};
    const walk=(o,end)=>{while(o<end-1){const [id,l]=num(o,true),[size,k,open]=num(o+l),b=o+l+k,e=open?end:Math.min(end,b+size);o=e;
        if([0x18538067,0x1549A966,0x1654AE6B,0xE0,0x55B0,0x75A1,0xA6].includes(id))walk(b,e);
        else if(id===0x1F43B675){cluster=0;walk(b,e)}else if(id===0xAE){now={};walk(b,e);tracks.push(now)}
        else if(id===0xA0){group={};walk(b,e);if(group.block)block(...group.block,group.alpha);group=null}
        else if(id===0xE7)cluster=int(b,e);else if(id===0x2AD7B1)scale=int(b,e);else if(id===0xD7)now.number=int(b,e);else if(id===0x83)now.type=int(b,e);else if(id===0x86)now.codec=text(b,e);
        else if(id===0xB0)now.W=int(b,e);else if(id===0xBA)now.H=int(b,e);else if(id===0x55B1)now.matrix=int(b,e);else if(id===0x55B9)now.range=int(b,e)===2?1:0;
        else if(id===0xA3)block(b,e);else if(id===0xA1&&group)group.block=[b,e];else if(id===0xA5&&group)group.alpha=a.subarray(b,e)}};
    try{walk(0,a.length)}catch(e){if(!this.list.length)throw e}
    if(!track||!['V_VP8','V_VP9'].includes(track.codec)){this.list=[];return}this.track=track;this.list.sort((x,y)=>x.at-y.at)}
  async* stream(which,signal){                         // → {d, W, H, stride…}: the raw planes of every picture, in order
    const {track,list}=this,vp9=track.codec==='V_VP9',cfg={codec:vp9?'vp09.00.51.08':'vp8',codedWidth:track.W,codedHeight:track.H,hardwareAcceleration:'prefer-software'};
    if(!await canDecode('VideoDecoder',cfg))delete cfg.hardwareAcceleration;let i=0;
    async function* chunks(){for(const x of list){const data=x[which];yield {type:(vp9?!(data[0]&12):!(data[0]&1))?'key':'delta',timestamp:Math.round(x.at*1e6),data}}}
    for await(const f of decode('video',cfg,chunks(),signal)){try{
        if(f.format!=='I420')fail('ប្រភេទ WebM នេះមិនត្រូវបានគាំទ្រ។');const {width:W,height:H}=f.visibleRect,d=new Uint8Array(W*H*3/2+W+H),cw=W+1>>1,ch=H+1>>1;
        await f.copyTo(d,{layout:[{offset:0,stride:W},{offset:W*H,stride:cw},{offset:W*H+cw*ch,stride:cw}]});i++;yield {d,W,H,cw,u:W*H,v:W*H+cw*ch,matrix:f.colorSpace?.matrix}}finally{f.close()}}
    if(i!==this.count)fail('វីដេអូផ្សាយពាណិជ្ជកម្មនេះមិនអាចអានបានទាំងអស់។')}
  /* Every picture as a canvas of width × height, one after another; the canvas is used again for the next one. */
  async* pictures(signal){
    const {x:X,y:Y,width:n,height:m,track}=this,c=new OffscreenCanvas(n,m),g=c.getContext('2d',{willReadFrequently:true}),img=new ImageData(n,m),p=img.data,A=this.stream('alpha',signal);
    try{for await(const q of this.stream('data',signal)){const al=(await A.next()).value;if(!al)return;const {d,W,cw,u,v}=q;
        const hd=track.matrix?track.matrix===1:q.matrix?q.matrix==='bt709':q.H>=720,[kr,kb]=hd?[.2126,.0722]:[.299,.114],kg=1-kr-kb,ys=track.range?1:255/219,cs=track.range?1:255/224,yo=track.range?0:16;
        const rv=2*(1-kr)*cs,bu=2*(1-kb)*cs,gu=-bu*kb/kg,gv=-rv*kr/kg;
        for(let y=0,i=0;y<m;y++){const o=(y+Y)*W+X,h=(y+Y>>1)*cw;for(let x=0;x<n;x++,i+=4){const a=al.d[o+x];p[i+3]=a;if(!a)continue;const l=(d[o+x]-yo)*ys,k=h+(x+X>>1),U=d[u+k]-128,V=d[v+k]-128;p[i]=l+rv*V;p[i+1]=l+gu*U+gv*V;p[i+2]=l+bu*U}}
        g.putImageData(img,0,0);yield c}}finally{await A.return()}}
  close(){this.kept.clear();this.list=[]}
}
/* A picture or a MovingAd laid over the movie: {image, every, show, width, place}. It appears at every multiple of `every` seconds of the
   finished part and stays for `show` seconds; width is a share of the picture's width, place is [x, y] from 0 (left, top) to 1.
   Only the pixels under it change: they are blended in the movie's own YUV, the rest of the frame is copied as it is. */
class Stamp{
  constructor(o,info){Object.assign(this,{o,info,cache:new Map()})}
  at(sec){const {every,show,image}=this.o,k=Math.floor((sec+1e-3)/every),into=sec+1e-3-k*every;return k<1||into>=show?-1:image?.moving?Math.min(image.count-1,Math.floor(into*image.fps)):0}      // which of its pictures shows, -1: none
  windows(length){const w=[];for(let t=this.o.every;t<length-.05;t+=this.o.every)w.push([t,Math.min(length,t+this.o.show)]);return w}
  static box(o,w,h){                                   // where the picture goes in an upright frame of that size
    const s=Math.min(w*o.width/o.image.width,h/o.image.height),W=o.image.width*s,H=o.image.height*s,gap=Math.min(w,h)*.03,x=Math.min(gap,(w-W)/2),y=Math.min(gap,(h-H)/2);
    return {x:x+(w-W-2*x)*o.place[0],y:y+(h-H-2*y)*o.place[1],w:W,h:H}}
  /* The picture in the frame's pixels and colours, ready for blending. The colours are already multiplied by the coverage;
     A and C say how much of the movie is left (255: all of it). */
  painter(W,H){
    const {rot=0,par=1,matrix,range}=this.info,turned=rot%180,w=turned?H:W*par,h=turned?W*par:H,b=Stamp.box(this.o,w,h);
    const t=new DOMMatrix().translate(W/2,H/2).scale(1/par,1).rotate(-rot),at=[[0,0],[b.w,0],[0,b.h],[b.w,b.h]].map(([x,y])=>t.transformPoint({x:b.x-w/2+x,y:b.y-h/2+y}));
    const side=(k,max)=>{const v=at.map(p=>p[k]),lo=Math.max(0,Math.floor(Math.min(...v)+1e-6))&~1;return [lo,Math.max(lo,Math.min(max,Math.ceil(Math.max(...v)-1e-6)+1&~1))]},[x0,x1]=side('x',W),[y0,y1]=side('y',H),n=x1-x0,m=y1-y0,cw=n>>1,ch=m>>1;
    const c=new OffscreenCanvas(Math.max(1,n),Math.max(1,m)),g=c.getContext('2d',{willReadFrequently:true});g.imageSmoothingQuality='high';g.setTransform(new DOMMatrix().translate(-x0,-y0).multiply(t));
    const [kr,kb]=matrix===1?[.2126,.0722]:matrix>=9?[.2627,.0593]:[.299,.114],kg=1-kr-kb,ys=range?1:219/255,cs=range?1:224/255,yo=range?0:16,cu=cs/(2*(1-kb)),cv=cs/(2*(1-kr));
    const su=new Float32Array(cw*ch),sv=new Float32Array(cw*ch),sa=new Float32Array(cw*ch);
    return source=>{
      g.clearRect(-w,-h,2*w,2*h);g.drawImage(source,b.x-w/2,b.y-h/2,b.w,b.h);const p=g.getImageData(0,0,Math.max(1,n),Math.max(1,m)).data;su.fill(0);sv.fill(0);sa.fill(0);
      const Y=new Uint8Array(n*m),A=new Uint8Array(n*m).fill(255),U=new Uint8Array(cw*ch),V=new Uint8Array(cw*ch),C=new Uint8Array(cw*ch);
      for(let y=0,k=0,i=0;y<m;y++)for(let x=0;x<n;x++,k++,i+=4){const a=p[i+3];if(!a)continue;const f=a/255,l=kr*p[i]+kg*p[i+1]+kb*p[i+2],q=(y>>1)*cw+(x>>1);
        Y[k]=(yo+ys*l)*f+.5;A[k]=255-a;su[q]+=(128+cu*(p[i+2]-l))*f;sv[q]+=(128+cv*(p[i]-l))*f;sa[q]+=a}
      for(let q=0;q<cw*ch;q++){U[q]=su[q]/4+.5;V[q]=sv[q]/4+.5;C[q]=255-sa[q]/4+.5}
      return {x0,y0,n,m,cw,ch,Y,A,U,V,C}}}
  raster(W,H,signal){                                  // → a promise of one entry for each picture
    const {image,width,place}=this.o,{rot=0,par=1,matrix,range}=this.info,kept=image.kept||this.cache,key=[W,H,rot,par,matrix,range,width,place].join();let r=kept.get(key);if(r)return r;
    r=(async()=>{const paint=this.painter(W,H);if(!image.moving)return [paint(image)];const all=[];for await(const c of image.pictures(signal))all.push(paint(c));return all})();
    while(kept.size>1)kept.delete(kept.keys().next().value);kept.set(key,r);r.catch(()=>{if(kept.get(key)===r)kept.delete(key)});return r}
  async draw(frame,index,timestamp,duration,signal){   // → a new frame with the picture on it; the given frame stays open
    let f=frame,own=null;const {width:W,height:H}=f.visibleRect;
    if(!['I420','NV12'].includes(f.format)){const q={W,H,par:1,rot:0,matrix:this.info.matrix,range:this.info.range};f=own=(this.fitter?.W===W&&this.fitter.H===H?this.fitter:this.fitter=new FrameFitter({par:1,rot:0},q,'contain')).convert(f,timestamp,duration)}
    try{const list=await this.raster(W,H,signal),{x0,y0,n,m,cw,ch,Y,A,U,V,C}=list[Math.min(index,list.length-1)],d=new Uint8ClampedArray(f.allocationSize()),layout=await f.copyTo(d),[ly,lu,lv]=layout;
      for(let y=0,k=0;y<m;y++)for(let x=0,o=ly.offset+(y+y0)*ly.stride+x0;x<n;x++,k++,o++)if(A[k]<255)d[o]=((d[o]*A[k]+127)/255|0)+Y[k];
      const two=lv?1:2;for(let y=0,k=0;y<ch;y++)for(let x=0,o=lu.offset+(y+y0/2)*lu.stride+x0/2*two,q=lv?lv.offset+(y+y0/2)*lv.stride+x0/2:o+1;x<cw;x++,k++,o+=two,q+=two)if(C[k]<255){d[o]=((d[o]*C[k]+127)/255|0)+U[k];d[q]=((d[q]*C[k]+127)/255|0)+V[k]}
      return new VideoFrame(d,{format:f.format,codedWidth:W,codedHeight:H,layout,timestamp,duration,colorSpace:f.colorSpace,transfer:[d.buffer]})
    }finally{own?.close()}}
}
/* Brings decoded pictures from the graphics card into memory, several on their way at once, so nobody waits for a single one.
   A shader packs each picture as NV12 (BT.709, limited range) into an RGBA target, four bytes per pixel. */
class Grabber{
  static make(){try{return new Grabber()}catch(e){console.warn(e);return null}}
  constructor(){
    const gl=this.gl=new OffscreenCanvas(1,1).getContext('webgl2',{antialias:false,powerPreference:'high-performance'});if(!gl)throw Error('No WebGL 2');
    const shader=(type,code)=>{const s=gl.createShader(type);gl.shaderSource(s,'#version 300 es\n'+code);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(s));return s},prog=gl.createProgram();
    gl.attachShader(prog,shader(gl.VERTEX_SHADER,'void main(){gl_Position=vec4(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.,0,1);}'));
    gl.attachShader(prog,shader(gl.FRAGMENT_SHADER,`precision highp float;uniform sampler2D s;uniform ivec2 z;out vec4 o;const vec3 k=vec3(.2126,.7152,.0722);
      vec3 P(int x,int y){return texelFetch(s,min(ivec2(x,y),z-1),0).rgb;}
      float Y(int x,int y){return (16.+219.*dot(P(x,y),k))/255.;}
      vec2 C(int x,int y){vec3 r=(P(x,y)+P(x+1,y)+P(x,y+1)+P(x+1,y+1))/4.;float l=dot(r,k);return (128.+224.*vec2((r.b-l)/1.8556,(r.r-l)/1.5748))/255.;}
      void main(){ivec2 p=ivec2(gl_FragCoord.xy);int x=p.x*4,y=(p.y-z.y)*2;o=p.y<z.y?vec4(Y(x,p.y),Y(x+1,p.y),Y(x+2,p.y),Y(x+3,p.y)):vec4(C(x,y),C(x+2,y));}`));
    gl.linkProgram(prog);if(!gl.getProgramParameter(prog,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(prog));gl.useProgram(prog);this.z=gl.getUniformLocation(prog,'z');
    const texture=()=>{const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);return t};
    this.target=texture();gl.bindFramebuffer(gl.FRAMEBUFFER,gl.createFramebuffer());this.input=texture();this.free=[0,1,2,3].map(()=>({b:gl.createBuffer(),n:0}));this.W=this.H=0}
  start(f,pts){                                        // takes the frame over
    const {gl}=this,{width:W,height:H}=f.visibleRect,w=Math.ceil(W/4),h=H*3/2,g=this.free.pop();
    if(W!==this.W||H!==this.H){gl.bindTexture(gl.TEXTURE_2D,this.target);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,null);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,this.target,0);
      gl.viewport(0,0,w,h);gl.uniform2i(this.z,W,H);gl.bindTexture(gl.TEXTURE_2D,this.input);this.W=W;this.H=H}
    const plain=new VideoFrame(f,{displayWidth:W,displayHeight:H});gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,gl.RGBA,gl.UNSIGNED_BYTE,plain);plain.close();gl.drawArrays(gl.TRIANGLES,0,3);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER,g.b);if(g.n!==w*h*4)gl.bufferData(gl.PIXEL_PACK_BUFFER,g.n=w*h*4,gl.STREAM_READ);gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,0);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);
    const job={g,W,H,w,pts,at:f.timestamp,fence:gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0)};gl.flush();return job}
  async finish(j,signal){
    const {gl}=this;for(;;){check(signal);const s=gl.isContextLost()?gl.WAIT_FAILED:gl.clientWaitSync(j.fence,0,0);if(s===gl.WAIT_FAILED)throw Error('The graphics card was reset');if(s!==gl.TIMEOUT_EXPIRED)break;await turn()}
    const data=new Uint8Array(j.g.n);gl.deleteSync(j.fence);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,j.g.b);gl.getBufferSubData(gl.PIXEL_PACK_BUFFER,0,data);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);if(!this.ok){const e=gl.getError();if(e)throw Error('WebGL error '+e);this.ok=true}
    this.free.push(j.g);const stride=j.w*4;
    return {pts:j.pts,frame:new VideoFrame(data,{format:'NV12',codedWidth:j.W,codedHeight:j.H,timestamp:j.at,layout:[{offset:0,stride},{offset:stride*j.H,stride}],transfer:[data.buffer],colorSpace:colorSpace({matrix:1,range:0})})}}
  async* through(frames,signal){                       // {frame, pts} from the decoder → the same pictures in memory
    const jobs=[];try{for await(const x of frames){const r=x.frame.visibleRect;
        if(!r||r.width%2||r.height%2)throw Error('Unexpected picture size');try{jobs.push(this.start(x.frame,x.pts))}finally{x.frame.close()}
        if(!this.free.length)yield await this.finish(jobs.shift(),signal)}
      while(jobs.length)yield await this.finish(jobs.shift(),signal)
    }finally{for(const j of jobs){this.gl.deleteSync(j.fence);this.free.push(j.g)}}}
  close(){this.gl.getExtension('WEBGL_lose_context')?.loseContext()}
}
const turn=()=>new Promise(r=>{const c=new MessageChannel();c.port1.onmessage=()=>{c.port1.close();r()};c.port2.postMessage(0)});   // not slowed down in a tab that is not in front
/* Decodes samples a..b-1 and yields {frame, pts} in display order, pts in the track's own ticks. */
async function* movieFrames(info,a,b,signal,clean){                // clean: leave out pictures that are shown before the first one, they need pictures from before a
  const {t}=info,pts=new Map();
  const changing=t.sets?.list.length>1,cfg=videoDecoderConfig(info);if(info.soft)cfg.hardwareAcceleration='prefer-software';if(changing)delete cfg.description;     // then every keyframe carries its own parameter sets
  async function* chunks(){for(let i=a;i<b;i++){const p=t.dts[i]+t.ct[i];if(clean&&p<t.dts[a]+t.ct[a])continue;const us=Math.round((p-t.origin)/t.scale*1e6);pts.set(us,p);const key=t.keys?t.keys[lower(t.keys,i)]===i:true,data=await readSample(info,i);
    yield {type:key?'key':'delta',timestamp:us,duration:Math.round(t.dur[i]/t.scale*1e6),data:changing?annexB(t.sets,data,key&&setsAt(t,i)):data}}}
  for await(const frame of decode('video',cfg,chunks(),signal)){const p=pts.get(frame.timestamp);pts.delete(frame.timestamp);if(p===undefined){frame.close();continue}let given=false;try{yield {frame,pts:p};given=true}finally{if(!given)frame.close()}}}

/* ───────────── sound ───────────── */
function mix(ch,n,to){                                 // planar channels → interleaved with `to` channels
  const out=new Float32Array(n*to),k=ch.length;
  for(let c=0;c<to;c++){let src;
    if(k===to||(k>to&&to>2))src=ch[c];
    else if(k===1)src=c<2?ch[0]:null;
    else if(to===1){src=new Float32Array(n);const m=Math.min(k,3);for(let j=0;j<m;j++)for(let i=0;i<n;i++)src[i]+=ch[j][i]/m}
    else if(k>=5&&to===2){src=new Float32Array(n);const s=ch[k-2+c],o=ch[c],mid=ch[2];for(let i=0;i<n;i++)src[i]=(o[i]+.707*mid[i]+.707*s[i])/1.8}
    else src=ch[c]||null;
    if(src)for(let i=0,o=c;i<n;i++,o+=to)out[o]=src[i]}
  return out}
class Resampler{                                       // streaming windowed-sinc, interleaved in/out
  constructor(from,to,ch){this.r=from/to;this.ch=ch;this.half=Math.ceil(24*Math.max(1,this.r));this.cut=Math.min(1,to/from)*.97;this.buf=new Float32Array(this.half*ch);this.base=-this.half;this.n=0}
  push(x){const {ch}=this,b=new Float32Array(this.buf.length+x.length);b.set(this.buf);b.set(x,this.buf.length);this.buf=b;const have=this.base+b.length/ch,out=[];
    const h=this.half,cut=this.cut;for(;;){const pos=this.n*this.r,i0=Math.floor(pos);if(i0+h>=have)break;const acc=new Float64Array(ch);let sum=0;
      for(let k=i0-h+1;k<=i0+h;k++){const d=pos-k,w=.5+.5*Math.cos(Math.PI*d/h);if(Math.abs(d)>=h)continue;const z=Math.PI*d*cut,g=(Math.abs(z)<1e-9?1:Math.sin(z)/z)*w;sum+=g;const o=(k-this.base)*ch;for(let c=0;c<ch;c++)acc[c]+=g*b[o+c]}
      for(let c=0;c<ch;c++)out.push(acc[c]/sum);this.n++}
    const drop=Math.max(0,Math.floor(this.n*this.r)-h-this.base);if(drop){this.buf=this.buf.slice(drop*ch);this.base+=drop}return Float32Array.from(out)}
  end(){return this.push(new Float32Array((this.half+2)*this.ch))}
}
/* Yields {pos, ch:[Float32Array…], n, rate}. pos counts samples: from packet 0 (byPacket) or from presentation time 0. */
async function* decodeAudio(info,a,b,byPacket,signal){
  const {t}=info;async function* chunks(){for(let i=a;i<b;i++)yield {type:'key',timestamp:Math.round((byPacket?i*BLOCK/info.rate:info.delay+(t.dts[i]-t.origin)/t.scale)*1e6),duration:Math.round(t.dur[i]/t.scale*1e6),data:await readSample(info,i)}}
  let next=null;for await(const d of decode('audio',audioDecoderConfig(info),chunks(),signal)){
    const n=d.numberOfFrames,ch=[];for(let c=0;c<d.numberOfChannels;c++){const x=new Float32Array(n);d.copyTo(x,{planeIndex:c,format:'f32-planar'});ch.push(x)}
    const rate=d.sampleRate;let pos=Math.round(d.timestamp*rate/1e6);d.close();if(next!==null&&Math.abs(pos-next)<rate*.02)pos=next;next=pos+n;yield {pos,ch,n,rate}}}
async function probeAudio(info){                       // what really comes out of the decoder (reveals hidden HE-AAC)
  if(info.probe)return info.probe;let r=null;for await(const d of decodeAudio(info,0,Math.min(info.t.n,8),true)){r={rate:d.rate,channels:d.ch.length,n:d.n}}
  if(!r)fail('មិនអាចឌិកូដសំឡេងនៃវីដេអូបានទេ។');return info.probe=r}

/* ───────────── planning ───────────── */
const REASONS={mixed:()=>'ទំហំរូបភាពក្នុងវីដេអូដើមផ្លាស់ប្តូរនៅកណ្តាលរឿង',codec:n=>`វីដេអូដើមជា ${n} មិនមែន H.264 8-bit`,gop:()=>'វីដេអូដើមគ្មាន Keyframe (IDR) នៅជិតចំណុចបញ្ចូល'};
function validate(m,ad){
  const v=videoInfo(m),a=videoInfo(ad),ms=audioInfo(m),as=audioInfo(ad);
  if([v,ms].some(i=>i&&i.count>1))fail('វីដេអូដើមមាន Edit list ស្មុគស្មាញ។ សូម Export វាឡើងវិញជា MP4 ធម្មតាជាមុនសិន។');
  if([a,as].some(i=>i&&i.count>1))fail('វីដេអូបញ្ចូលមាន Edit list ស្មុគស្មាញ។ សូម Export វាឡើងវិញជា MP4 ធម្មតាជាមុនសិន។');
  if(!a.t.n||!(a.end>0))fail('វីដេអូបញ្ចូលគ្មានរូបភាព។');
  return {v,a,ms,as}}
/* Finds where the movie can be opened at time t. exact:false → nearest IDR keyframe. */
async function locate(v,t,exact){
  const {t:tr}=v,n=tr.n,keys=tr.keys||{length:n,get:i=>i},key=i=>tr.keys?tr.keys[i]:i,pts=i=>tr.dts[i]+tr.ct[i],sec=p=>v.delay+(p-tr.origin)/tr.scale;
  const target=(t-v.delay)*tr.scale+tr.origin,end={b:n,c:n,j:0,pts:v.endTicks,time:v.end,ct:Math.max(0,v.endTicks-tr.dts[n])};
  const at=b=>({b,c:b,j:0,pts:pts(b),time:sec(pts(b)),ct:tr.ct[b]});
  if(target>=v.endTicks-tr.scale/v.fps/2)return end;
  let lo=0,hi=keys.length;while(lo<hi){const mid=lo+hi>>1;if(pts(key(mid))<=target)lo=mid+1;else hi=mid}
  const LIMIT=120*tr.scale;let k0=lo-1,k1=lo;
  while(k0>=0&&target-pts(key(k0))<LIMIT&&!await isIDR(v,key(k0)))k0--;
  while(k1<keys.length&&pts(key(k1))-target<LIMIT&&!await isIDR(v,key(k1)))k1++;
  const ok0=k0>=0&&target-pts(key(k0))<LIMIT&&await isIDR(v,key(k0)),atEnd=k1>=keys.length&&v.endTicks-target<LIMIT,ok1=atEnd||k1<keys.length&&pts(key(k1))-target<LIMIT;
  if(!ok0&&lo===0)return at(0);                        // before the first picture
  const after=atEnd?end:ok1?at(key(k1)):null;
  if(!exact){const c=[ok0&&at(key(k0)),after].filter(Boolean);if(!c.length)return null;return c.reduce((x,y)=>Math.abs(y.time-t)<Math.abs(x.time-t)?y:x)}
  if(!ok0||!after)return null;
  const b=key(k0),c=after.b,sorted=[];for(let i=b;i<c;i++)sorted.push(pts(i));sorted.sort((x,y)=>x-y);
  const half=tr.scale/v.fps/2;let j=sorted.findIndex(p=>p>=target-half);if(j<0)return after;if(j===0)return at(b);
  return {b,c,j,pts:sorted[j],time:sec(sorted[j]),ct:sorted[j]-tr.dts[b+j]}}
/* The ad can be copied unchanged only if one decoder can play both without noticing. */
async function adCopyable(v,a,points){
  const s=a.sps;if(!v.avc||!a.avc||!s||s.depth!==8||s.chroma!==1||a.W!==v.W||a.H!==v.H||a.rot!==v.rot||Math.abs(a.par-v.par)>.001||a.matrix!==v.matrix||a.range!==v.range||s.frameMbsOnly!==v.sps.frameMbsOnly)return false;
  const {t}=a,first=t.dts[0]+t.ct[0];if(a.delay>.001||Math.abs(first-t.origin)>1||!await isIDR(a,0))return false;
  if(points&&points.some(p=>p.ct/v.t.scale+1e-6<t.ct[0]/t.scale))return false;
  try{const set=new ParamSets().add(a.avc);set.trivial=false;for(const i of [0,1,2,3,t.n-1])if(i<t.n){const d=await readSample(a,i);for(const x of nals(d,a.avc.lengthSize)){const ty=x[0]&31;if(ty===1||ty===5)rewriteSlice(x,set);else if(ty===7&&!a.avc.sps.some(y=>same(y,x))||ty===8&&!a.avc.pps.some(y=>same(y,x)))return false}}}catch{return false}
  return true}
async function plan(m,ad,times,opt={}){
  const {v,a,ms,as}=validate(m,ad),exact=opt.exact!==false,duration=Math.max(v.end,ms?ms.end:0);
  const adDuration=Math.max(a.end,as?as.end:0);
  if(adDuration>600.5)fail('វីដេអូបញ្ចូលវែងពេក (លើស 10 នាទី)។ សូមជ្រើសវីដេអូខ្លីជាងនេះ។');
  if(!times.length)return {points:[],duration,adDuration,total:duration};
  let full=null,points=[];const list=[...times].sort((x,y)=>x-y);
  if(!v.avc||v.fourcc!=='avc1'||!v.sps||v.depth!==8||v.sps.chroma!==1)full='codec';
  if(!full&&(await scan(m))?.varied)full='mixed';
  const encoder=await videoEncoderConfig(v.W,v.H,Math.max(v.fps,a.fps),bitrateFor(v,a,full));
  for(const i of [v,a])await pickDecoder(i,encoder);
  let snapped=false;
  if(!full)for(const t of list){let p=await locate(v,t,exact&&encoder);if(!p&&!encoder)p=await locate(v,t,false);if(!p){full='gop';break}if(exact&&!encoder)snapped=true;points.push({req:t,...p})}
  if(full)points=list.map(t=>({req:t,time:Math.min(Math.max(t,0),v.end)}));
  const copyAd=!full&&await adCopyable(v,a,points),needEnc=full||!copyAd||points.some(p=>p.j);
  if(needEnc&&!encoder)fail('Browser នេះមិនអាចបង្កើតវីដេអូ H.264 បានទេ។ សូមប្រើ Google Chrome ឬ Microsoft Edge ជំនាន់ថ្មីលើកុំព្យូទ័រ។');
  if(full&&!await canDecode('VideoDecoder',videoDecoderConfig(v)))fail(`Browser នេះមិនអាចអានវីដេអូដើម (${v.name}) បានទេ។ សូមបម្លែងវាជា MP4 H.264 ជាមុនសិន។`);
  if(points.some(p=>p.j)&&!await canDecode('VideoDecoder',videoDecoderConfig(v)))fail('Browser នេះមិនអាចឌិកូដវីដេអូដើមបានទេ។ សូមជ្រើស «ត្រង់ Keyframe»។');
  if(!copyAd&&!await canDecode('VideoDecoder',videoDecoderConfig(a)))fail(`Browser នេះមិនអាចអានវីដេអូបញ្ចូល (${a.name}) បានទេ។ សូមបម្លែងវាជា MP4 H.264 ជាមុនសិន។`);
  // sound
  let audio=null;for(const [i,n] of [[ms,'វីដេអូដើម'],[as,'វីដេអូបញ្ចូល']])if(i&&!await canDecode('AudioDecoder',audioDecoderConfig(i)))fail(`Browser នេះមិនអាចអានសំឡេង${n} (${i.name}) បានទេ។ សូមបម្លែងសំឡេងជា AAC ជាមុនសិន។`);
  if(ms||as){const p=await probeAudio(ms||as);const copy=ms?ms.plain&&p.rate===ms.rate&&p.channels===ms.channels&&p.n===BLOCK&&!points.some(q=>q.time<ms.delay):true;
    const rate=RATES.includes(p.rate)&&p.rate<=48000?p.rate:48000;if(ms&&rate!==p.rate)fail('អត្រាសំឡេងនៃវីដេអូដើមមិនត្រូវបានគាំទ្រ។');const channels=Math.min(p.channels===7?6:p.channels,6);
    audio={mode:!ms?'silence':copy?'copy':'full',rate,channels,bitrate:Math.min(channels>2?384000:320000,Math.max(channels===1?112000:channels===2?192000:320000,ms?ms.bitrate*1.1:0))}}
  const adLen=audio?Math.ceil(adDuration*audio.rate/BLOCK-1e-3)*BLOCK/audio.rate:adDuration;
  points.forEach((p,i)=>{p.out=p.time+i*adLen;p.outEnd=p.out+adLen});
  const total=duration+points.length*adLen;
  const size=(full?bitrateFor(v,a,full)/8*v.end:v.bitrate/8*v.end)+(ms?ms.bitrate/8*ms.end:0)+points.length*adLen*((copyAd?a.bitrate:encoder?.bitrate||0)+192000)/8;
  return {m,ad,v,a,ms,as,points,full,reason:full&&REASONS[full](v.name+(v.depth>8?` ${v.depth}-bit`:'')),copyAd,encoder,audio,adLen,adDuration,duration,total,size,snapped,exact,fit:opt.fit||'contain'}}
function bitrateFor(v,a,full){const px=v.W*v.H*Math.min(60,Math.max(v.fps,a.fps)),floor=px*.1;return Math.min(40e6,Math.max(floor,full?v.bitrate*(v.avc?1.1:1.6):v.bitrate*1.5,1e6))}

/* ───────────── a part for Facebook ───────────── */
/* Converts one part completely: H.264 + AAC stereo, one picture size, a constant frame rate, upright, no edit tricks.
   Portrait and landscape movies become 1080×1920 / 1920×1080 or the same shape in a smaller size, never under 540 pixels. */
/* The small sizes are multiples of 16: some hardware encoders let a green line bleed in from the padding of other sizes. */
const LEVELS={facebook:{side:1080,step:2,sound:192000},medium:{side:720,step:16,sound:128000,density:.045,floor:.02,share:.8},small:{side:540,step:16,sound:96000,density:.04,floor:.025,share:.5}};
function facebookSize(v,side,step){
  const turn=v.rot%180,w=turn?v.H:v.W*v.par,h=turn?v.W*v.par:v.H,tall=h>=w;let a=Math.min(w,h),b=Math.max(w,h);if(Math.abs(b/a/(16/9)-1)<.02)b=a*16/9;
  let s=Math.min(1,side/a,side*16/9/b);if(a*s<540)s=Math.min(540/a,1920/b);const even=x=>Math.max(144,Math.round(x*s/step)*step);return tall?{W:even(a),H:even(b)}:{W:even(b),H:even(a)}}
/* Output size, frame rate and bit rates of one level. The smaller levels stay below the movie's own bit rate, so the file really shrinks. */
function partShape(m,level='facebook'){
  const src=videoInfo(m),t=src.t,L=LEVELS[level],usual=t.scale/t.dur.slice().sort()[t.n>>1];
  const rate=RATES_FPS.filter(([a,b])=>a/b>23.9&&a/b<=60).reduce((x,y)=>Math.abs(Math.log(y[0]/y[1]/usual))<Math.abs(Math.log(x[0]/x[1]/usual))-1e-4?y:x),fps=rate[0]/rate[1];
  const hdr=src.depth>8||src.matrix>=9,v={...src,...facebookSize(src,L.side,L.step),rot:0,par:1,sar:null,fps,...(hdr?{color:[1,1,1],matrix:1,range:0}:{})},px=v.W*v.H*fps;
  return {v,rate,fps,sound:L.sound,bitrate:L.share?Math.max(px*L.floor,Math.min(px*L.density,src.bitrate*L.share)):Math.min(8e6,Math.max(px*.05,src.bitrate*(src.avc?1.3:2.2),6e5))}}
/* Expected bytes for that many seconds; level 'copy' is the lossless cut. */
function guessSize(m,seconds,level){const a=audioInfo(m);if(level==='copy')return (videoInfo(m).bitrate+(a?a.bitrate:0))/8*seconds;const p=partShape(m,level);return (p.bitrate+(a?p.sound:0))/8*seconds}
async function planPart(m,r,level='facebook',stamp){
  const src=videoInfo(m),ms=audioInfo(m),t=src.t;if([src,ms].some(i=>i&&i.count>1))fail('វីដេអូដើមមាន Edit list ស្មុគស្មាញ។ សូម Export វាឡើងវិញជា MP4 ធម្មតាជាមុនសិន។');
  await scan(m);if(!await canDecode('VideoDecoder',videoDecoderConfig(src)))fail(`Browser នេះមិនអាចអានវីដេអូដើម (${src.name}) បានទេ។ សូមសាក Google Chrome ឬ Microsoft Edge ជំនាន់ថ្មី។`);
  const {v,rate,fps,bitrate,sound}=partShape(m,level);
  const from=r.a?r.start+src.delay:0,to=r.b===m.keys.length?Math.max(src.end,from+1/fps):r.end+src.delay,frames=Math.max(1,Math.round((to-from)*fps)),total=frames/fps;
  const encoder=await videoEncoderConfig(v.W,v.H,fps,bitrate);
  if(!encoder)fail('Browser នេះមិនអាចបង្កើតវីដេអូ H.264 បានទេ។ សូមប្រើ Google Chrome ឬ Microsoft Edge ជំនាន់ថ្មីលើកុំព្យូទ័រ។');
  await pickDecoder(src,encoder);
  let audio=null,input=null;if(ms){if(!await canDecode('AudioDecoder',audioDecoderConfig(ms)))fail(`Browser នេះមិនអាចអានសំឡេងវីដេអូដើម (${ms.name}) បានទេ។ សូមបម្លែងសំឡេងជា AAC ជាមុនសិន។`);
    input=(await probeAudio(ms)).rate;audio={mode:'full',rate:input===44100?44100:48000,channels:2,bitrate:sound}}
  return {part:true,full:'part',stamp:stamp&&new Stamp(stamp,{matrix:v.matrix,range:v.range}),m,src,v,ms,audio,input,a:{t:{n:0}},points:[],adLen:0,encoder,rate,frames,from,total,first:m.keys[r.a],last:r.b===m.keys.length?t.n:m.keys[r.b],size:(encoder.bitrate+(audio?sound:0))/8*total}}
async function* partVideo(p,sets,signal){
  const {src,v,frames:N}=p,{t}=src,fps=v.fps,us=k=>Math.round(k/fps*1e6),fitter=new FrameFitter(src,v,Math.abs(Math.log((src.rot%180?src.H/src.W/src.par:src.W*src.par/src.H)/(v.W/v.H)))<.03?'cover':'contain');
  const square=Math.abs(src.par-1)<.01;                    // 404:405 pixels and the like count as square: nobody sees it, and the fast way stays open
  const crop=f=>!src.rot&&square&&src.depth===8&&src.matrix===v.matrix&&f.visibleRect&&f.visibleRect.width>=v.W&&f.visibleRect.height>=v.H&&f.visibleRect.width-v.W<=8&&f.visibleRect.height-v.H<=8;
  /* A larger picture of the same shape goes to the encoder as it is: it scales frames itself, much faster than a canvas. */
  const shrink=(f,k)=>{const q=f.visibleRect;if(src.rot||!square||src.depth>8||src.matrix!==v.matrix||!q||fitter.fit!=='cover')return null;const two=x=>Math.floor(x/2)*2,wide=q.width*v.H>q.height*v.W;
    const w=wide?two(q.height*v.W/v.H):two(q.width),h=wide?two(q.height):two(q.width*v.H/v.W);if(w<=v.W||h<=v.H)return null;const mid=x=>x>>2<<1;
    return new VideoFrame(f,{timestamp:us(k),duration:us(1),visibleRect:{x:q.x+mid(q.width-w),y:q.y+mid(q.height-h),width:w,height:h},displayWidth:w,displayHeight:h})};
  const make=(f,k)=>{if(!crop(f))return shrink(f,k)||fitter.convert(f,us(k),us(1));const q=f.visibleRect,mid=x=>x>>2<<1;        // a few spare rows are cut off, without touching the rest
    return new VideoFrame(f,{timestamp:us(k),duration:us(1),visibleRect:{x:q.x+mid(q.width-v.W),y:q.y+mid(q.height-v.H),width:v.W,height:v.H},displayWidth:v.W,displayHeight:v.H})};
  const gop=Math.round(2*fps),pts=i=>t.dts[i]+t.ct[i],place=x=>Math.min(N,Math.round((src.delay+(x-t.origin)/t.scale-p.from)*fps));
  /* The part is cut at keyframes into pieces of about ten seconds, and two pieces are converted side by side. */
  const pieces=[{a:p.first,k:0,since:-Infinity}];
  for(let i=t.keys?lower(t.keys,p.first+1):p.first+1;i<(t.keys?t.keys.length:p.last);i++){const x=t.keys?t.keys[i]:i,last=pieces.at(-1),k=place(pts(x));if(x>=p.last)break;
    if(k-last.k<10*fps||N-k<2*fps||src.avc&&!await startsIDR(src,x))continue;let b=x+1;while(b<p.last&&pts(b)<pts(x))b++;      // pictures shown before the keyframe but stored after it belong to the piece before
    Object.assign(last,{b:b>x+1?b:x,end:k,until:pts(x)});pieces.push({a:x,k,since:pts(x)})}
  Object.assign(pieces.at(-1),{b:p.last,end:N,until:Infinity});
  const grabbers=[];
  async function* frames(s,stop){let held=null,ready=null,marked=null,drawn=-1,k=s.k;const grab=src.grab&&!s.retried?grabbers.pop()||Grabber.make():null;
    const until=async function*(end){for(;k<end;k++){if(!ready){ready=make(held,k);held.close();held=null}const show=p.stamp?p.stamp.at(k/fps):-1;if(show>=0&&show!==drawn){marked?.close();marked=null;marked=await p.stamp.draw(ready,show,us(k),us(1),stop);drawn=show}yield {frame:new VideoFrame(show>=0?marked:ready,{timestamp:us(k),duration:us(1)}),key:(k-s.k)%gop===0}}};
    const all=movieFrames(src,s.a,s.b,stop,true);
    try{for await(const {frame,pts} of grab?grab.through(all,stop):all){if(pts<s.since||pts>=s.until){frame.close();continue}
        if(held||ready)try{yield* until(Math.min(s.end,place(pts)))}catch(e){frame.close();throw e}
        held?.close();ready?.close();marked?.close();ready=marked=null;drawn=-1;held=frame}
      if(held||ready)yield* until(s.end);if(grab)grabbers.push(grab)}finally{held?.close();ready?.close();marked?.close();if(grab&&!grabbers.includes(grab))grab.close()}}
  const own=new AbortController(),stop=own.signal,cancel=()=>own.abort();signal?.addEventListener('abort',cancel);if(signal?.aborted)cancel();
  let width=(navigator.hardwareConcurrency||2)>=4?2:1,running=0,next=0,now=0,n=0;
  const work=async s=>{running++;s.out=new Mailbox();
    try{for await(const e of encodeVideo(p.encoder,frames(s,stop),stop)){s.out.push(e)}s.done=true;s.out.ping()}
    catch(e){if(s.taken||s.again||stop.aborted)s.out.fail(e);else{width=1;s.again=true;s.out.q=[]}}      // e.g. no room for a second hardware encoder: once more, alone
    finally{running--;fill()}};
  const fill=()=>{if(stop.aborted)return;const again=pieces.find(s=>s?.again&&!s.retried);if(again){if(!running){again.retried=true;const old=again.out;work(again);old.ping()}return}
    while(running<width&&next<pieces.length&&next<now+4)work(pieces[next++])};
  try{for(;now<pieces.length;now++){const s=pieces[now];fill();let k=0;
      for(;;){check(signal);if(s.out.err)throw s.out.err;if(s.out.q.length){s.taken=true;const e=s.out.q.shift();k++;yield {...encodedSample(sets,v,e),dur:p.rate[1]*p.mul,ct:0};continue}if(s.done)break;await s.out.wait()}
      n+=k;pieces[now]=null}
  }finally{signal?.removeEventListener('abort',cancel);own.abort();grabbers.forEach(g=>g.close())}
  if(n!==N)fail('ការបម្លែងវីដេអូមិនពេញលេញ។ សូមព្យាយាមម្តងទៀត។')}
/* ───────────── a picture over a part that is otherwise copied ───────────── */
/* '' when only the groups of pictures under the stamp need converting, otherwise why the whole part must be converted. */
async function stampWhole(m){const v=videoInfo(m),varied=(await scan(m))?.list?.length>1;
  return !v.avc||v.fourcc!=='avc1'||!v.sps||v.depth!==8||v.sps.chroma!==1?'codec':varied||v.count>1?'mixed':''}
/* About how much of these parts has to be converted, 0..1. */
function stampShare(m,ranges,stamp){let part=0,all=0;const s=new Stamp(stamp,{});for(const r of ranges){all+=r.end-r.start;let done=0;
    for(const [a,b] of s.windows(r.end-r.start)){const i=Math.max(r.a,lower(m.keytimes,r.start+a+1e-3)-1),j=Math.min(r.b,lower(m.keytimes,r.start+b-1e-3)),from=Math.max(done,boundary(m,i)),to=boundary(m,j);if(to>from){part+=to-from;done=to}}}
  return all?Math.min(1,part/all):0}
/* Converts just those groups. Returns the movie with its index pointing at the new pictures, and the new pictures themselves in `extra`,
   which count as bytes from file.size+16 on: cutMP4 then copies old and new alike. */
async function stampCopy(m,r,o,{signal,onProgress}={}){
  const v=videoInfo(m),{t}=v,stamp=new Stamp(o,v),start=m.keytimes[r.a],sec=p=>(p-t.origin)/t.scale-start,at=k=>k<m.keys.length?m.keys[k]:t.n;
  const blocked=()=>fail('មិនអាចដាក់រូបភាពក្នុងវីដេអូនេះដោយរក្សាគុណភាពដើមបានទេ។ សូមជ្រើស «សម្រាប់ Facebook» ក្នុងបញ្ជីប្រភេទឯកសារ។');
  const groups=[];for(const [a,b] of stamp.windows(r.end-r.start)){
    let i=Math.max(r.a,lower(m.keytimes,start+a+1e-3)-1),j=Math.min(r.b,lower(m.keytimes,start+b-1e-3));if(j<=i)j=i+1;
    while(!await startsIDR(v,at(i))){if(i<=r.a)blocked();i--}
    while(j<r.b&&!await startsIDR(v,at(j)))j++;
    const g=groups.at(-1);if(g&&at(i)<g.c){g.c=Math.max(g.c,at(j));continue}groups.push({b:at(i),c:at(j)})}
  if(!groups.length)return {movie:m,extra:null};
  const encoder=await videoEncoderConfig(v.W,v.H,v.fps,bitrateFor(v,{fps:0},null));if(!encoder||!await canDecode('VideoDecoder',videoDecoderConfig(v)))blocked();await pickDecoder(v,encoder);
  const own=new AbortController(),cancel=()=>own.abort();signal?.addEventListener('abort',cancel);if(signal?.aborted)cancel();
  const sets=new ParamSets(v.avc),t2={...t,sizes:t.sizes.slice(),ct:t.ct.slice(),offs:t.offs.slice(),sets:null},total=groups.reduce((n,g)=>n+g.c-g.b,0),keys=new Set(t.keys||[]);let done=0,next=0;
  const convert=async g=>{const pts=[],data=[];g.size=0;
    async function* frames(){for await(const {frame,pts:x} of movieFrames(v,g.b,g.c,own.signal)){const key=!t.keys||keys.has(g.b+pts.length);pts.push(x);const show=stamp.at(sec(x));if(show<0){yield {frame,key};continue}
        let f;try{f=await stamp.draw(frame,show,frame.timestamp,frame.duration||undefined,own.signal)}finally{frame.close()}yield {frame:f,key}}}
    let i=g.b;for await(const e of encodeVideo(encoder,frames(),own.signal)){const s=encodedSample(sets,v,e);if(i>=g.c||(!t.keys||keys.has(i))&&!s.key)blocked();data.push(s.data);t2.sizes[i]=s.size;t2.offs[i]=g.size;t2.ct[i]=pts[i-g.b]-t.dts[i];g.size+=s.size;i++;onProgress?.(++done/total)}
    if(i!==g.c)blocked();g.blob=new Blob(data)};
  const lane=async()=>{while(next<groups.length)await convert(groups[next++])};
  try{const lanes=Array.from({length:(navigator.hardwareConcurrency||2)>=4?2:1},lane);try{await Promise.all(lanes)}catch(e){cancel();await Promise.allSettled(lanes);check(signal);throw e}}finally{signal?.removeEventListener('abort',cancel)}
  let base=m.file.size+16;for(const g of groups){for(let i=g.b;i<g.c;i++)t2.offs[i]+=base;base+=g.size}
  const e=sampleEntry(t),whole=e.body.subarray(0,78);t2.stsd={...t.stsd,raw:full('stsd',0,pack(1),box(e.type,whole,sets.avcC(),...e.kids.filter(k=>k.type!=='avcC').map(k=>k.raw)))};
  return {movie:{...m,video:t2,tracks:m.tracks.map(x=>x===t?t2:x),vinfo:null},extra:new Blob(groups.map(g=>g.blob))}}
async function* partAudio(p,signal){
  const {audio,input,ms}=p,{rate}=audio,blocks=Math.ceil(p.total*rate/BLOCK);
  async function* pcm(){let left=blocks+2,buf=new Float32Array(BLOCK*2),fill=0;const rs=rate===input?null:new Resampler(input,rate,2),src=moviePcm({ms,audio:{mode:'full',rate:input,channels:2}},Math.round(p.from*input),signal);
    try{for(let done=false;left&&!done;){const n=await src.next();done=n.done;let x=done?rs?rs.end():new Float32Array(0):rs?rs.push(n.value):n.value;
        while(x.length&&left){const l=Math.min(x.length,buf.length-fill);buf.set(x.subarray(0,l),fill);fill+=l;x=x.subarray(l);if(fill===buf.length){yield buf;left--;buf=new Float32Array(BLOCK*2);fill=0}}}
      while(left-->0){yield buf;buf=new Float32Array(BLOCK*2)}}finally{await src.return()}}
  let n=0;for await(const e of encodeAudio(audio,pcm(),signal)){if(e.block>=blocks)break;n++;yield {data:e.data,size:e.data.length,dur:BLOCK,ct:0,key:true}}
  if(n!==blocks+1)throw Error('Audio encoder returned no data')}

/* ───────────── output file ───────────── */
class DiskSink{                                        // writes straight to the file the user picked
  constructor(handle){this.handle=handle;this.buf=new Uint8Array(4*MB);this.n=0;this.pos=0}
  async open(){this.w=await this.handle.createWritable()}
  async bytes(a){for(let o=0;o<a.length;){const l=Math.min(a.length-o,this.buf.length-this.n);this.buf.set(a.subarray(o,o+l),this.n);this.n+=l;o+=l;if(this.n===this.buf.length)await this.flush()}this.pos+=a.length}
  async flush(){if(this.n){await this.w.write(this.buf.slice(0,this.n));this.n=0}}
  async ref(f,a,b){const r=reader(f);for(let o=a;o<b;){const l=Math.min(4*MB,b-o);await this.bytes(await r.get(o,l));o+=l}}
  async start(ftyp,reserve){this.ftyp=ftyp;this.reserve=reserve;await this.bytes(ftyp);await this.bytes(new Uint8Array(reserve));this.mdat=this.pos;await this.bytes(new Uint8Array(16))}
  async finish(moov){const size=this.pos-this.mdat,index=moov(0);let gap=this.reserve-index.length;const inside=gap===0||gap>=8;if(!inside)await this.bytes(index);
    await this.flush();if(inside){await this.w.write({type:'write',position:this.ftyp.length,data:index})}else gap=this.reserve;
    if(gap>=8)await this.w.write({type:'write',position:this.ftyp.length+this.reserve-gap,data:join([pack(gap),te.encode('free')])});
    await this.w.write({type:'write',position:this.mdat,data:join([pack(1),te.encode('mdat'),big(size)])});await this.w.close();this.w=null;return this.handle.getFile()}
  async abort(){try{await this.w?.abort()}catch{}}
}
class BlobSink{                                        // for browsers without a save dialog; movie bytes stay on disk as references
  constructor(){this.parts=[];this.pending=[];this.pend=0;this.pos=0}
  async open(){}
  seal(){if(this.pend){this.parts.push(new Blob(this.pending));this.pending=[];this.pend=0}}
  async bytes(a){this.pending.push(a);this.pend+=a.length;this.pos+=a.length;if(this.pend>8*MB)this.seal()}
  async ref(f,a,b){if(f.remote)return DiskSink.prototype.ref.call(this,f,a,b);if(b-a<4096)return this.bytes(await reader(f).get(a,b-a));this.seal();this.parts.push(f.slice(a,b));this.pos+=b-a}
  async start(ftyp){this.ftyp=ftyp}
  async finish(moov){this.seal();const n=this.ftyp.length+moov(0).length+16;return new Blob([this.ftyp,moov(n),pack(1),te.encode('mdat'),big(this.pos+16),...this.parts],{type:'video/mp4'})}
  async abort(){this.parts=[];this.pending=[]}
}
class Track{                                           // collects the sample table while data is being written
  constructor(scale){Object.assign(this,{scale,dur:[],ct:[],size:[],sync:[],chunks:[],per:[],ticks:0,allKey:true})}
  add(s){this.dur.push(s.dur);this.ct.push(s.ct);this.size.push(s.size);if(s.key)this.sync.push(this.size.length);else this.allKey=false;this.ticks+=s.dur}
  stbl(stsd,base){
    const words=a=>{const o=new Uint8Array(a.length*4),d=new DataView(o.buffer);for(let i=0;i<a.length;i++)d.setUint32(i*4,a[i]);return o},runs=[];this.per.forEach((n,i)=>{if(!runs.length||runs.at(-1)[1]!==n)runs.push([i+1,n,1])});
    const kids=[stsd,runTable('stts',0,this.dur)];if(this.ct.some(x=>x))kids.push(runTable('ctts',this.ct.some(x=>x<0)?1:0,this.ct));
    kids.push(full('stsc',0,pack(runs.length),words(runs.flat())),full('stsz',0,pack(0,this.size.length),words(this.size)));
    const off=new Uint8Array(this.chunks.length*8),d=new DataView(off.buffer);this.chunks.forEach((x,i)=>d.setBigUint64(i*8,BigInt(x+base)));kids.push(full('co64',0,pack(this.chunks.length),off));
    if(!this.allKey)kids.push(full('stss',0,pack(this.sync.length),words(this.sync)));return box('stbl',...kids)}
}
const u16=(...v)=>new Uint8Array(v.flatMap(x=>[x>>8&255,x&255]));
function elst(delay,start,dur){const v=Math.max(delay,start,dur)>0x7fffffff?1:0,rows=[],empty=d=>v?join([big(d),new Uint8Array(8).fill(255),pack(0x10000)]):pack(d,-1,0x10000);
  const media=(d,m)=>v?join([big(d),big(m),pack(0x10000)]):pack(d,m,0x10000);if(delay>0)rows.push(empty(delay));rows.push(media(dur,start));return box('edts',full('elst',v,pack(rows.length),...rows))}
const hdlr=(type,name)=>full('hdlr',0,pack(0),te.encode(type),new Uint8Array(12),te.encode(name),new Uint8Array(1));
const mdhd=(scale,ticks)=>full('mdhd',1,big(0,0),pack(scale),big(ticks),u16(0x55c4,0));
const dinf=()=>box('dinf',full('dref',0,pack(1),box('url ',pack(1))));
function mp4a(asc,channels,rate,bitrate){
  const d=(tag,...p)=>{const b=join(p);return join([new Uint8Array([tag,0x80,0x80,0x80,b.length]),b])};
  const es=d(3,new Uint8Array([0,1,0]),d(4,new Uint8Array([0x40,0x15,0,0,0]),pack(bitrate,bitrate),d(5,asc)),d(6,new Uint8Array([2])));
  return full('stsd',0,pack(1),box('mp4a',new Uint8Array(6),u16(1),new Uint8Array(8),u16(channels,16,0,0,rate>65535?0:rate,0),full('esds',0,es)))}
function avc1(v,avcC){
  const kids=[avcC];if(v.sar&&v.par!==1)kids.push(box('pasp',pack(...v.sar)));if(v.color)kids.push(box('colr',te.encode('nclx'),u16(...v.color),new Uint8Array([v.range?128:0])));
  return full('stsd',0,pack(1),box('avc1',new Uint8Array(6),u16(1),new Uint8Array(16),u16(v.W,v.H),pack(0x480000,0x480000,0),u16(1),new Uint8Array(32),u16(24,0xffff),...kids))}
function tkhd(old,id,ticks,audio){const a=new Uint8Array(96),d=new DataView(a.buffer);a[0]=1;a[3]=3;d.setUint32(20,id);d.setBigUint64(28,BigInt(Math.round(ticks)));
  if(audio){d.setUint16(46,1);d.setUint16(48,0x100);d.setUint32(52,0x10000);d.setUint32(68,0x10000);d.setUint32(84,0x40000000)}else{const o=old[0]===1?52:40;a.set(old.subarray(o,o+44),52)}
  return box('tkhd',a)}

/* ───────────── streams of output samples ───────────── */
/* Keeps converted samples; large ones go to Blobs so memory stays small. */
class Stash{constructor(){this.list=[];this.open=[];this.n=0}
  add(s){this.list.push(s);this.open.push(s);this.n+=s.data.length;if(this.n>8*MB)this.seal()}
  seal(){if(!this.open.length)return;const f=new Blob(this.open.map(s=>s.data));let o=0;for(const s of this.open){s.f=f;s.o=o;o+=s.size;delete s.data}this.open=[];this.n=0}}
const vuiFor=v=>({sar:v.par!==1?v.sar:null,color:v.color||null,range:v.range});
function encodedSample(sets,v,e){
  if(!e.avc)fail('Browser មិនបានផ្តល់ព័ត៌មាន H.264 ត្រឹមត្រូវ។ សូមធ្វើបច្ចុប្បន្នភាព Chrome ឬ Edge។');
  if(!e.avc.ok){const s=parseSPS(e.avc.sps[0]);if(s.width!==v.W||s.height!==v.H)fail('Browser បង្កើតទំហំវីដេអូមិនត្រូវ។ សូមធ្វើបច្ចុប្បន្នភាព Chrome ឬ Edge។');e.avc.ok=true}
  const data=sets.convert(e.data,e.avc.set||(e.avc.set=sets.add(e.avc,vuiFor(v))));return {data,size:data.length,key:e.key}}
/* Converts the ad once: yields samples with pts/dur in seconds from the start of the ad. */
async function convertAd(p,sets,signal,progress){
  const {a,v}=p,{t}=a,fitter=new FrameFitter(a,v,p.fit),direct=a.W===v.W&&a.H===v.H&&a.rot===v.rot&&Math.abs(a.par-v.par)<.001&&a.matrix===v.matrix&&a.range===v.range&&a.depth===8,times=[],stash=new Stash();
  async function* frames(){let held=null,lastKey=-9;
    const emit=function*(x,first){const at=first?0:x.at,us=Math.round(at*1e6);times.push(at);const key=at-lastKey>=2;if(key)lastKey=at;let f;
      try{f=direct?new VideoFrame(x.frame,{timestamp:us,duration:Math.round(1e6/a.fps)}):fitter.convert(x.frame,us,Math.round(1e6/a.fps))}finally{x.frame.close()}yield {frame:f,key}};
    let first=true;try{for await(const {frame,pts} of movieFrames(a,0,t.n,signal)){const at=a.delay+(pts-t.origin)/t.scale;
      if(at>=p.adLen){frame.close();continue}
      if(at<=1e-6&&held){held.frame.close();held=null}             // pictures hidden by the edit list
      if(held){const h=held;held=null;yield* emit(h,first);first=false}held={frame,at}}
      if(held){const h=held;held=null;yield* emit(h,first)}}finally{held?.frame.close()}}
  let n=0;for await(const e of encodeVideo(p.encoder,frames(),signal)){stash.add(encodedSample(sets,v,e));n++;progress(Math.min(1,n/t.n))}
  if(!n||n!==times.length)fail('ការបម្លែងវីដេអូបញ្ចូលមិនពេញលេញ។ សូមព្យាយាមម្តងទៀត។');stash.seal();
  return stash.list.map((s,i)=>({...s,at:times[i]}))}
/* Re-encodes one group of pictures of the movie so that it can be opened between two keyframes. */
async function convertWindow(p,sets,b,c,splits,signal){
  const {v}=p,{t}=v,pts=[];async function* frames(){for await(const {frame,pts:x} of movieFrames(v,b,c,signal)){const key=splits.includes(pts.length);pts.push(x);yield {frame,key}}}
  const out=[];for await(const e of encodeVideo(p.encoder,frames(),signal))out.push(encodedSample(sets,v,e));
  if(out.length!==c-b||splits.some(j=>!out[j]?.key))fail('មិនអាចកាត់ត្រង់ពេលនេះបានទេ។ សូមជ្រើស «ត្រង់ Keyframe» ហើយ Export ម្តងទៀត។');
  return out.map((s,j)=>({...s,dur:t.dur[b+j],ct:pts[j]-t.dts[b+j]}))}
async function* videoSamples(p,sets,ctx,signal){       // {dur,ct,size,key,data|f,o} with ticks in ctx.scale
  const {v,a,points}=p,{t}=v,{mul,scale}=ctx,L=i=>Math.round((i+1)*p.adLen*scale)-Math.round(i*p.adLen*scale);
  const ad=p.copyAd?null:await convertAd(p,sets,signal,x=>ctx.phase('ad',x));
  async function* insertion(i,ct){const len=L(i);
    if(ad)for(let k=0;k<ad.length;k++){const s=ad[k],from=Math.round(s.at*scale),to=k+1<ad.length?Math.round(ad[k+1].at*scale):len;yield {...s,dur:to-from,ct}}
    else{const {t:q}=a,set=sets.add(a.avc),r=scale/q.scale,c0=q.ct[0];for(let k=0;k<q.n;k++){const from=Math.round(q.dts[k]*r),to=k+1<q.n?Math.round(q.dts[k+1]*r):len,data=sets.convert(await readSample(a,k),set);
      yield {data,size:data.length,key:q.keys?q.keys[lower(q.keys,k)]===k:true,dur:Math.max(1,to-from),ct:ct+Math.round((q.dts[k]+q.ct[k]-c0)*r)-from}}}}
  if(p.full){yield* fullVideo(p,sets,ctx,insertion,signal);return}
  const keySet=t.keys&&new Set(t.keys);function* copy(from,to){for(let i=from;i<to;i++)yield {f:v.file,o:t.offs[i],size:t.sizes[i],dur:t.dur[i]*mul,ct:t.ct[i]*mul,key:!keySet||keySet.has(i)}}
  let at=0;for(let i=0;i<points.length;){const {b,c}=points[i];yield* copy(at,b);at=b;
    if(!points[i].j){yield* insertion(i,Math.round(points[i].ct*mul));i++;continue}
    let e=i;while(e<points.length&&points[e].b===b&&points[e].j)e++;
    const win=await convertWindow(p,sets,b,c,points.slice(i,e).map(x=>x.j),signal);let j=0;
    for(;i<e;i++){for(;j<points[i].j;j++)yield {...win[j],dur:win[j].dur*mul,ct:win[j].ct*mul};yield* insertion(i,Math.round(points[i].ct*mul))}
    for(;j<win.length;j++)yield {...win[j],dur:win[j].dur*mul,ct:win[j].ct*mul};at=c}
  yield* copy(at,t.n)}
async function* fullVideo(p,sets,ctx,insertion,signal){ // whole movie through the encoder; one encoder per stretch
  const {v,points}=p,{t}=v,{scale}=ctx,src=movieFrames(v,0,t.n,signal),fitter=v.depth>8?new FrameFitter({...v,rot:0,par:1},{...v,rot:0,par:1},'contain'):null;
  const sec=x=>v.delay+(x-t.origin)/t.scale,half=.5/v.fps;let next=null,first=true;
  const pull=async()=>{const n=await src.next();if(n.done)next=null;else next={frame:n.value.frame,at:sec(n.value.pts)}};
  try{await pull();
    for(let i=0;i<=points.length;i++){const stop=i<points.length?points[i].time:Infinity,start=i?points[i-1].time:0,times=[];
      const frames=async function*(){let lastKey=-9;while(next&&next.at<stop-half){const x=next;next=null;let f;
          if(x.at<-half&&t.n>1){x.frame.close();await pull();continue}
          const at=first?0:Math.max(x.at,times.length?times.at(-1)+1e-4:start);first=false;const key=at-lastKey>=2;if(key)lastKey=at;times.push(at);
          const us=Math.round(at*1e6);try{f=fitter?fitter.convert(x.frame,us,Math.round(1e6/v.fps)):new VideoFrame(x.frame,{timestamp:us,duration:Math.round(1e6/v.fps)})}finally{x.frame.close()}
          await pull();yield {frame:f,key}}};
      let k=0,held=null;const end=i<points.length?Math.max(points[i].time,0):v.end;
      let ticks=Math.round(start*scale);const out=(s,to)=>{const e=Math.round(to*scale),d=Math.max(1,e-ticks);ticks+=d;return {...s,ct:0,dur:d}};
      if(next&&next.at<stop-half)for await(const e of encodeVideo(p.encoder,frames(),signal)){if(held)yield out(held,times[k]);held=encodedSample(sets,v,e);k++}
      if(held)yield out(held,Math.max(end,times.at(-1)+1e-3));
      if(i<points.length)yield* insertion(i,0)}
  }finally{next?.frame.close();await src.return()}}

async function adPcm(p,signal){                        // the ad's sound in the output format, exactly adLen long
  const {rate,channels}=p.audio,len=Math.round(p.adLen*rate),out=new Int16Array(len*channels);if(!p.as)return out;
  const put=(x,at)=>{for(let i=0;i<x.length;i++){const o=at*channels+i;if(o>=0&&o<out.length)out[o]=Math.max(-32768,Math.min(32767,Math.round(x[i]*32767)))}};
  let rs=null,at=0,exp=null;for await(const d of decodeAudio(p.as,0,p.as.t.n,false,signal)){let x=mix(d.ch,d.n,channels);
    if(exp===null||d.pos!==exp){if(rs){put(rs.end(),at)}at=Math.round(d.pos*rate/d.rate);rs=d.rate===rate?null:new Resampler(d.rate,rate,channels);if(exp===null&&!rs)at=d.pos}
    exp=d.pos+d.n;if(rs)x=rs.push(x);put(x,at);at+=x.length/channels}
  if(rs)put(rs.end(),at);
  const fade=Math.round(rate*.003);for(let i=0;i<fade;i++)for(let c=0;c<channels;c++){out[i*channels+c]*=i/fade;out[(len-1-i)*channels+c]*=i/fade}   // no click at the joins
  return out}
/* The movie's sound from sample position `from` on, as interleaved blocks; silence where the movie has none. */
async function* moviePcm(p,from,signal){
  const {ms,audio}=p,{channels}=audio;if(!ms)return;const {t}=ms,byPacket=audio.mode==='copy';
  let first=byPacket?Math.floor(from/BLOCK):lower(t.dts,(from/audio.rate-ms.delay)*t.scale+t.origin)-1;first=Math.max(0,first-6);if(first>=t.n)return;
  let at=from;for await(const d of decodeAudio(ms,first,t.n,byPacket,signal)){if(d.pos+d.n<=at)continue;let x=mix(d.ch,d.n,channels),pos=d.pos;
    while(pos>at){const gap=Math.min(pos-at,audio.rate);yield new Float32Array(gap*channels);at+=gap}
    yield x.subarray((at-pos)*channels);at=pos+d.n}}
async function* audioSamples(p,ctx,signal){
  const {audio,ms,points,adLen}=p,{rate,channels,mode}=audio,t=ms?.t,N=Math.round(adLen*rate/BLOCK),n=mode==='copy'?t.n:0,ad=await adPcm(p,signal);
  /* insertion points as sample positions in the movie's sound */
  const X=points.map(q=>{if(mode!=='copy')return Math.max(0,Math.round(q.time*rate));const u=(q.time-ms.delay)*t.scale+t.origin;if(u<=0)return 0;
    if(u>=t.dts[t.n])return t.n*BLOCK+Math.round((u-t.dts[t.n])/t.scale*rate);const i=lower(t.dts,u+1e-6)-1;return i*BLOCK+Math.min(BLOCK-1,Math.round((u-t.dts[i])/t.scale*rate))});
  const pieces=[];let mv=0,out=0;X.forEach(x=>{pieces.push({movie:true,from:mv,out,len:x-mv});out+=x-mv;pieces.push({out,len:N*BLOCK});out+=N*BLOCK;mv=x});pieces.push({movie:true,from:mv,out,len:Infinity});
  const own=mode==='copy'?n:Math.ceil((mode==='full'?ms.end:p.duration)*rate/BLOCK),blocks=Math.max(own,Math.ceil(X.at(-1)/BLOCK))+N*points.length;
  const pad=points.length&&X.at(-1)>n*BLOCK&&mode==='copy';
  async function* pcm(firstBlock,lastBlock){           // output sound for blocks [firstBlock,lastBlock)
    let pos=firstBlock*BLOCK,buf=new Float32Array(BLOCK*channels),fill=0;const end=lastBlock*BLOCK;let gen=null,src=null,rest=null;
    try{while(pos<end){check(signal);const need=Math.min(BLOCK-fill,end-pos);let got=need;
      if(pos<0)got=Math.min(need,-pos);else{const q=pieces.find(x=>pos>=x.out&&pos<x.out+x.len);got=Math.min(need,q.out+q.len-pos);
        if(q.movie){if(src!==q){await gen?.return();gen=moviePcm(p,q.from+pos-q.out,signal);src=q;rest=null}
          while(!rest||!rest.length){const r=await gen.next();if(r.done){rest=null;break}rest=r.value}
          if(rest){got=Math.min(got,rest.length/channels);buf.set(rest.subarray(0,got*channels),fill*channels);rest=rest.subarray(got*channels)}}
        else{const o=(pos-q.out)*channels;for(let i=0;i<got*channels;i++)buf[fill*channels+i]=ad[o+i]/32768}}
      fill+=got;pos+=got;if(fill===BLOCK){yield buf;buf=new Float32Array(BLOCK*channels);fill=0}}
    }finally{await gen?.return()}}
  /* which output blocks must be encoded; everything else is copied */
  let windows=[];if(mode==='full')windows=[[-1,blocks]];else{
    pieces.forEach(q=>{if(!q.movie)windows.push([Math.floor(q.out/BLOCK)-3,Math.ceil((q.out+q.len)/BLOCK)+2])});
    if(pad)windows.push([n+N*X.filter(x=>x<=n*BLOCK).length-3,n+N*X.filter(x=>x<=n*BLOCK).length+2]);
    windows=windows.map(([a,b])=>[Math.max(0,a),Math.min(blocks,b)]).sort((a,b)=>a[0]-b[0]).reduce((r,w)=>{if(r.length&&w[0]<=r.at(-1)[1]+40)r.at(-1)[1]=Math.max(r.at(-1)[1],w[1]);else r.push(w);return r},[])}
  let quiet=null;const silent=async()=>{if(!quiet){async function* z(){for(let i=0;i<8;i++)yield new Float32Array(BLOCK*channels)}for await(const e of encodeAudio(audio,z(),signal))if(e.block===4)quiet=e.data}return quiet};
  const as=ctx.audioScale;let ticks=0,made=0;const dur=()=>{made++;const e=Math.round(made*BLOCK*as/rate),d=e-ticks;ticks=e;return d};
  const shift=b=>{let s=0;for(const q of pieces)if(!q.movie&&q.out+q.len<=b*BLOCK+BLOCK-1)s+=N;return s};
  /* A copied and an encoded packet join cleanly only if both use the same (long or short) window at the join,
     so each join may move by up to SLACK blocks to a place where they agree. */
  const SLACK=16,movieBlock=async(b,s)=>b-s<n?readSample(ms,b-s):silent(),joins=(left,right)=>{const a=aacWindow(left),b=aacWindow(right);return a<0||b<0||(a===0||a===3)===(b===0||b===1)};
  async function* copy(from,to){const s=shift(from);for(let b=from;b<to;b++){const i=b-s;if(i<n)yield {f:ms.file,o:t.offs[i],size:t.sizes[i],dur:as===t.scale?t.dur[i]:dur(),ct:0,key:true};else{const d=await silent();yield {data:d,size:d.length,dur:dur(),ct:0,key:true}}}}
  const made_=d=>({data:d,size:d.length,dur:dur(),ct:0,key:true});let at=mode==='full'?-1:0;
  for(const [w0,w1] of windows){
    const lo=Math.max(at,w0-SLACK),hi=Math.min(blocks,w1+SLACK),lead=lo-4;let head=[],started=false,last=null;
    for await(const e of encodeAudio(audio,pcm(lead,hi+2),signal)){const b=lead+e.block;if(b<lo)continue;if(b>=hi)break;
      if(!started){head.push(e.data);if(b<w0)continue;let k=head.length-1;                       // head[k] is output block lo+k
        if(mode!=='full'&&w0>at){const s=shift(lo);while(k>0&&!joins(await movieBlock(lo+k-1,s),head[k]))k--;if(!k)k=head.length-1}
        yield* copy(at,lo+k);for(;k<head.length;k++)yield made_(last=head[k]);head=null;started=true;at=b+1;continue}
      if(b>=w1&&mode!=='full'&&joins(last,await movieBlock(b,shift(b))))break
      yield made_(last=e.data);at=b+1}
    if(!started)throw Error('Audio encoder returned no data')}
  yield* copy(at,blocks)}
/* window_sequence of an AAC packet: 0 long, 1 start, 2 short, 3 stop; -1 when it cannot be told from the first bits */
function aacWindow(d){const r=new BitReader(d.subarray(0,8));const id=r.u(3);r.u(4);if(id===0||id===3)r.u(8);else if(id===1){if(!r.u1())r.u(8)}else return -1;r.u1();return r.u(2)}

/* ───────────── export ───────────── */
async function run(p,sink,{signal,onProgress}={}){
  const {v,ms,audio,m}=p,t=v.t,started=performance.now(),mul=p.part?p.mul=Math.ceil(12000/p.rate[0]):p.full?1:t.scale<10000?Math.ceil(10000/t.scale):1,scale=p.part?p.rate[0]*mul:p.full?90000:t.scale*mul;
  const ctx={mul,scale,audioScale:audio?audio.mode==='copy'?ms.t.scale:audio.rate:0,phase:(phase,x)=>onProgress?.({phase,value:x})};
  const sets=new ParamSets(p.full?null:v.avc),V=new Track(scale),A=audio&&new Track(ctx.audioScale);
  const runsOf=a=>{let r=1;for(let i=1;i<a.length;i++)if(a[i]!==a[i-1])r++;return r};
  const extra=Math.ceil((p.a.t.n+4)*p.points.length),frames=p.part?p.frames:t.n+extra,ap=audio?Math.ceil(p.total*audio.rate/BLOCK)+64:0;
  const reserve=65536+frames*4+ap*4+(p.full?frames*8:(runsOf(t.ct)+runsOf(t.dur))*8+extra*12+p.points.length*8000)+(ms&&!p.full?runsOf(ms.t.dur)*8:0)+(p.part?frames:t.keys?.length||t.n)*4+Math.ceil(p.total+8)*2*24;
  const ftyp=box('ftyp',te.encode('isom'),pack(512),te.encode('isomiso2avc1mp41'));
  let vs=null,as=null;
  try{
    await sink.open();await sink.start(ftyp,reserve);
    vs=p.part?partVideo(p,sets,signal):videoSamples(p,sets,ctx,signal);as=audio?p.part?partAudio(p,signal):audioSamples(p,ctx,signal):null;
    let run_=null;const flush=async()=>{if(run_){const r=run_;run_=null;await sink.ref(r.f,r.a,r.b)}};
    const put=async s=>{if(s.f){if(run_&&run_.f===s.f&&run_.b===s.o)run_.b+=s.size;else{await flush();run_={f:s.f,a:s.o,b:s.o+s.size}}}else{await flush();await sink.bytes(s.data)}};
    const lane=(it,tr)=>({it,tr,time:()=>tr.ticks/tr.scale,done:false});const lanes=[lane(vs,V)];if(as)lanes.push(lane(as,A));
    for(let until=1;lanes.some(l=>!l.done);until++){
      for(const l of lanes){if(l.done||l.time()>=until)continue;let n=0;await flush();const at=sink.pos;
        while(l.time()<until){const x=await l.it.next();if(x.done){l.done=true;break}await put(x.value);l.tr.add(x.value);n++}
        if(n){l.tr.chunks.push(at);l.tr.per.push(n)}}
      check(signal);ctx.phase('write',Math.min(.999,lanes[0].time()/p.total));if(until%20===0)await turn()}
    await flush();check(signal);
    const ms_=outScale(m),mt=x=>Math.round(x*ms_),added=p.points.length*p.adLen;
    const vStart=p.full?0:t.origin*mul,vPlay=p.full?V.ticks/scale:Math.max(0,v.end-v.delay)+added,vDelay=p.full?0:v.delay;
    const aStart=!audio?0:audio.mode==='copy'?ms.t.origin:audio.mode==='full'?BLOCK:0,aDelay=audio?.mode==='copy'?ms.delay:0,aPlay=audio?p.part?p.total:(A.ticks-aStart)/ctx.audioScale:0;
    const total=Math.max(vDelay+vPlay,aDelay+aPlay);
    const asc=audio&&(ms&&audio.mode==='copy'?ms.asc:ascFor(audio.rate,audio.channels));
    const old=p.part?join([new Uint8Array(40),pack(0x10000,0,0,0,0x10000,0,0,0,0x40000000,v.W*65536,v.H*65536)]):child(t.b,'tkhd').body,plainStart=!p.full&&!v.count&&!v.delay&&!t.origin;
    const vTrak=base=>box('trak',tkhd(old,1,mt(vDelay+vPlay)),...(plainStart?[]:[elst(mt(vDelay),vStart,mt(vPlay))]),box('mdia',mdhd(scale,V.ticks),hdlr('vide','VideoHandler'),box('minf',box('vmhd',pack(1),new Uint8Array(8)),dinf(),V.stbl(avc1(v,sets.avcC()),base))));
    const aTrak=base=>box('trak',tkhd(null,2,mt(aDelay+aPlay),true),elst(mt(aDelay),aStart,mt(aPlay)),box('mdia',mdhd(ctx.audioScale,A.ticks),hdlr('soun','SoundHandler'),box('minf',full('smhd',0,new Uint8Array(4)),dinf(),A.stbl(mp4a(asc,audio.channels,audio.rate,Math.round(audio.bitrate)),base))));
    const mvhd=()=>{const a=new Uint8Array(108),d=new DataView(a.buffer);d.setUint32(16,ms_);d.setBigUint64(20,BigInt(mt(total)));a.set(pack(0x10000),28);d.setUint16(32,0x100);d.setUint32(44,0x10000);d.setUint32(60,0x10000);d.setUint32(76,0x40000000);d.setUint32(104,3);return full('mvhd',1,a)};
    ctx.phase('finish',1);
    const file=await sink.finish(base=>box('moov',mvhd(),vTrak(base),...(A?[aTrak(base)]:[])));
    const back=await parseMP4(file),want=[V,A].filter(Boolean);       // read the finished file back before calling it done
    if(back.tracks.length!==want.length||back.tracks.some((x,i)=>x.n!==want[i].size.length||x.offs[x.n-1]+x.sizes[x.n-1]>file.size)||Math.abs(back.duration-p.total)>1)throw Error('Output check failed');
    return {file,duration:back.duration,seconds:(performance.now()-started)/1000}
  }catch(e){await sink.abort();throw e}
  finally{await Promise.allSettled([vs?.return(),as?.return()])}}
function ascFor(rate,ch){const i=RATES.indexOf(rate);return new Uint8Array([2<<3|i>>1,(i&1)<<7|ch<<3])}
async function support(){return {
  save:'showSaveFilePicker' in window,encode:!!await videoEncoderConfig(1280,720,30,4e6),decode:await canDecode('VideoDecoder',{codec:'avc1.640028'}),
  audio:await canDecode('AudioDecoder',{codec:'mp4a.40.2',sampleRate:48000,numberOfChannels:2})}}
return {plan,planPart,Stamp,MovingAd,stampWhole,stampShare,stampCopy,guessSize,scan,run,support,DiskSink,BlobSink,UserError,videoInfo,audioInfo,_test:{parseSPS,parseAvcC,rewriteSlice,ParamSets}}
})();
