// node tests/cutter/fps.js  (needs FFmpeg) → uneven timestamps are evened out, even movies are left alone, long parts stay within the limit
const fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm'),{execFileSync:x}=require('child_process');
vm.runInThisContext(fs.readFileSync(path.join(__dirname,'../../frontend/cutter/mp4.js'),'utf8')+';globalThis.M={parseMP4,range,cutMP4,splitRanges}');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'fps-'));let bad=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)bad++};
const make=(n,vf)=>{const f=path.join(D,n);x('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=s=320x180:r=30:d=20','-f','lavfi','-i','sine=d=20','-vf','settb=1/90000'+vf,'-enc_time_base','1/90000','-video_track_timescale','90000','-fps_mode','vfr','-c:v','libx264','-preset','veryfast','-g','60','-c:a','aac',f]);return f};
const rate=f=>x('ffprobe',['-v','error','-select_streams','v','-show_entries','stream=r_frame_rate','-of','csv=p=0',f]).toString().trim().split('/').reduce((a,b)=>a/b);
const fastest=f=>{const t=x('ffprobe',['-v','error','-select_streams','v','-show_entries','packet=pts_time','-of','csv=p=0',f]).toString().split('\n').filter(Boolean).map(parseFloat).sort((a,b)=>a-b);return 1/Math.min(...t.slice(1).map((v,i)=>v-t[i]))};
const packets=(f,s)=>x('ffmpeg',['-v','error','-i',f,'-map','0:'+s,'-c','copy','-f','md5','-']).toString();
(async()=>{for(const [n,vf,even] of [['even.mp4','',true],['uneven.mp4',",setpts='PTS-if(eq(mod(N,97),5),2990,0)+if(mod(N,3),400,0)'",false]]){
  const f=make(n,vf),out=path.join(D,'cut_'+n),m=await M.parseMP4(new Blob([fs.readFileSync(f)]));fs.writeFileSync(out,Buffer.from(await M.cutMP4(m,M.range(m,0,m.duration)).arrayBuffer()));
  ok(m.video.steadied===!even,n+(even?' is left alone':' is evened out'));ok(rate(out)<=120&&fastest(out)<=120.5,`${n}: source reads ${rate(f)} fps, cut reads ${rate(out)} fps`);ok(packets(f,'v')===packets(out,'v'),n+': pictures are unchanged')}
  const k=[];for(let t=0;t<13500;t+=7.3)k.push(t);const p=M.splitRanges({duration:13500,keys:k.map((_,i)=>i),keytimes:k},120);
  ok(p.length===2&&p.every(r=>r.end-r.start<=7200)&&p.at(-1).end===13500,'120-minute parts never exceed 120 minutes');
  fs.rmSync(D,{recursive:true});process.exit(bad?1:0)})();
