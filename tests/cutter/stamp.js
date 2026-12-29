// node tests/cutter/stamp.js <built index.html> [screenshot dir] → a PNG shown at every interval: lossless parts, converted parts, a rotated movie, a movie that must be converted, and the page itself
const {chromium}=require('playwright'),{execFileSync:x}=require('child_process'),fs=require('fs'),os=require('os'),path=require('path');
const D=fs.mkdtempSync(path.join(os.tmpdir(),'st-')),f=n=>path.join(D,n),ff=(...a)=>x('ffmpeg',['-v','error','-y',...a]),sh=(c,...a)=>x('sh',['-c',c,...a],{maxBuffer:1e9}).toString().trim();
let bad=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)bad++};
const errors=n=>sh('ffmpeg -v warning -i "$0" -f null - 2>&1',f(n)),frames=n=>sh('ffmpeg -v error -i "$0" -map 0:v -f framemd5 - | grep -v "^#"',f(n)).split('\n').map(l=>l.split(',').map(s=>s.trim())),sound=n=>sh('ffmpeg -v error -i "$0" -map 0:a -c copy -f md5 -',f(n));
const EVERY=15,SHOW=3,on=t=>t>=EVERY-.001&&(t+.001)%EVERY<SHOW;
// PSNR against the source with ffmpeg's own overlay; `from` is where the part starts in the source, `pre` prepares the source picture
const psnr=(out,src,from,pre,W,H,w,px)=>+sh(`ffmpeg -hide_banner -i "$0" -ss ${from} -i "$1" -i "$2" -lavfi "[1:v]setpts=PTS-STARTPTS,${pre}format=yuv420p[m];[2:v]scale=${w}:-1:flags=lanczos,format=yuva420p,scale=out_color_matrix=bt709[p];[m][p]overlay=${px}:format=yuv420:enable='gte(t,${EVERY}-0.001)*lt(mod(t+0.001,${EVERY}),${SHOW})':eof_action=repeat[r];[0:v]setpts=PTS-STARTPTS,format=yuv420p[q];[q][r]psnr=shortest=1" -f null - 2>&1 | grep -o "average:[0-9.a-z]*"`,f(out),f(src),f('ad.png')).split(':')[1].replace('inf','99');
(async()=>{
  const tags=['-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709'],src=(s,d)=>['-f','lavfi','-i',`testsrc2=s=${s}:r=24:d=${d}`,'-f','lavfi','-i',`sine=440:d=${d}`,'-vf','format=gbrp,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',...tags,'-c:a','aac'];
  ff(...src('720x1282',80),'-c:v','libx264','-preset','veryfast','-crf','20','-bf','3','-g','72',f('movie.mp4'));
  ff(...src('640x360',40),'-c:v','libx264','-preset','veryfast','-g','48',f('flat.mp4'));ff('-display_rotation','90','-i',f('flat.mp4'),'-c','copy',f('turned.mp4'));
  ff(...src('608x1080',20),'-c:v','libx265','-preset','ultrafast','-x265-params','log-level=none','-tag:v','hvc1',f('hevc.mp4'));
  ff('-f','lavfi','-i',"color=red:s=400x200,format=rgba,geq=r='255':g='X/400*255':b='40':a='if(lt(hypot(X-200,Y-100),95),255,if(lt(Y,40),128,0))'",'-frames:v','1',f('ad.png'));
  const b=await chromium.launch(),p=await b.newPage({viewport:{width:1280,height:1100}});p.setDefaultTimeout(60000);p.on('pageerror',e=>ok(false,'page error '+e.message));await p.addInitScript(()=>{delete window.showSaveFilePicker;delete window.showDirectoryPicker});
  await p.goto('file://'+path.resolve(process.argv[2]));
  const open=async n=>{await p.setInputFiles('#file',f(n));await p.waitForFunction(n=>movie&&file.name===n&&!$('minutes').disabled,n)};
  await open('movie.mp4');const plain=await p.evaluate(async()=>{const r=range(movie,0,movie.duration);return (await cutMovie(movie,r)).size});
  await p.setInputFiles('#stampFile',f('ad.png'));await p.waitForSelector('#stampOptions:not([hidden])');ok(await p.inputValue('#stampEvery')==='1'&&await p.inputValue('#stampShow')==='5','starts with every 1 minute, 5 seconds');
  ok(await p.evaluate(()=>!$('stampView').hidden),'the picture shows over the paused preview');if(process.argv[3]){await p.evaluate(()=>{vid.currentTime=5});await p.waitForTimeout(400);await p.screenshot({path:path.join(process.argv[3],'stamp.png'),fullPage:true})}
  await p.fill('#stampShow','90');ok(!await p.isHidden('#stampError'),'a picture that stays longer than the interval is refused');
  await p.fill('#stampEvery',String(EVERY/60));await p.fill('#stampShow',String(SHOW));ok(await p.isHidden('#stampError'),'valid again');
  ok(/%/.test(await p.textContent('#outNote')),'note: '+await p.textContent('#outNote'));
  await p.click('#autoTab');await p.fill('#minutes','0.6');await p.click('#split');
  const save=async(i,out)=>{const d=p.waitForEvent('download'),t=Date.now();await p.locator('.clip-actions button:last-child').nth(i).click();const g=await d;await g.saveAs(f(out));await p.waitForFunction(()=>!busy);return [g.suggestedFilename(),(Date.now()-t)/1000]};
  const starts=await p.evaluate(()=>clips.map(c=>[c.r.start,c.r.end]));
  for(const i of [0,1]){const n=`copy${i}.mp4`,[name,sec]=await save(i,n),[a,e]=starts[i];ok(/_ad\.mp4$/.test(name),`${name}, ${sec} s`);ok(!errors(n),'plays without errors '+errors(n).slice(0,200));
    ff('-ss',String(a+.001),'-i',f('movie.mp4'),'-t',String(e-a),'-c','copy',f('ref.mp4'));const got=frames(n),all=frames('movie.mp4').slice(Math.round(a*24),Math.round(e*24));
    ok(got.length===all.length&&got.every((q,k)=>+q[2]-+got[0][2]===+all[k][2]-+all[0][2]),`all ${got.length} pictures at the right times`);
    const same=got.map((q,k)=>q[5]===all[k][5]),missing=got.filter((q,k)=>on(k/24)&&same[k]).length,kept=same.filter(Boolean).length;ok(!missing&&kept>got.length*.5,`${kept} pictures are still the original ones, every picture under the ad is new`);
    const q=psnr(n,'movie.mp4',a,'',720,1282,360,'(W-w)/2:H-h-22');ok(q>38,'like ffmpeg\'s overlay, PSNR '+q)}
  const len=await p.evaluate(async()=>{const o=range(movie,0,movie.duration),x=await InsertVideo.stampCopy(movie,o,stamp());const z=await cutMovie(x.movie,o,x.extra);return [z.size,x.extra.size]});ok(len[0]>plain*.5,`whole movie ${plain} → ${len[0]} bytes, new pictures ${len[1]}`);
  await p.evaluate(async()=>{const o=range(movie,0,movie.duration);const a=el('a');a.href=URL.createObjectURL(await cutMovie(movie,o));a.download='p.mp4';window.dl=()=>a.click()});const dl=p.waitForEvent('download');await p.evaluate(()=>dl());await (await dl).saveAs(f('plain.mp4'));
  const w=p.waitForEvent('download');await p.evaluate(async()=>{const o=range(movie,0,movie.duration),x=await InsertVideo.stampCopy(movie,o,stamp());sendDownload(await cutMovie(x.movie,o,x.extra),'w.mp4')});await (await w).saveAs(f('w.mp4'));ok(sound('plain.mp4')===sound('w.mp4'),'the sound is untouched');
  for(const [level,W,H] of [['facebook',720,1280],['small',544,960]]){await p.selectOption('#outMode',level);const [name,sec]=await save(0,level+'.mp4');const g=await p.evaluate(()=>movie.duration);ok(!errors(level+'.mp4'),`${name}, ${sec} s, no errors`);
    const q=psnr(level+'.mp4','movie.mp4',0,level==='facebook'?'crop=720:1280:0:0,':'crop=720:1270:0:6,scale=544:960,',W,H,W/2,`(W-w)/2:H-h-${Math.round(W*.03)}`);ok(q>(level==='facebook'?35:28),level+': like ffmpeg\'s overlay, PSNR '+q)}
  await p.selectOption('#outMode','copy');await open('turned.mp4');await p.selectOption('#stampPlace','0,0');await p.click('#manualTab');await p.click('#trim');await save(0,'turned_ad.mp4');ok(!errors('turned_ad.mp4'),'rotated movie plays without errors');
  const t=psnr('turned_ad.mp4','turned.mp4',0,'',360,640,180,'11:11');ok(t>33,'rotated movie: the picture is upright and in the right corner, PSNR '+t);
  await open('hevc.mp4').catch(()=>{});ok(await p.evaluate(()=>$('outMode').options[0].disabled&&$('outMode').value==='facebook'),'HEVC: lossless is off with a picture ad');
  await p.click('#stampRemove');ok(await p.evaluate(()=>!$('outMode').options[0].disabled&&$('stampOptions').hidden&&$('stampView').hidden),'without the picture it is back');
  await b.close();if(process.env.KEEP)console.log(D);else fs.rmSync(D,{recursive:true});console.log(bad?bad+' FAILED':'ALL PASS');process.exit(bad?1:0)})().catch(e=>{console.log(e);process.exit(1)});
