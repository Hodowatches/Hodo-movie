// node ui.js original.html dist.html mediaDir outDir → drives the real page like a user
const {chromium}=require('playwright'),fs=require('fs'),path=require('path'),url=require('url');
const [orig,dist,M,O]=process.argv.slice(2),U=f=>url.pathToFileURL(path.resolve(f)).href,sha=f=>require('child_process').execFileSync('ffmpeg',['-v','error','-i',f,'-map','0','-c','copy','-f','streamhash','-hash','md5','-']).toString();
let bad=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)bad++};
(async()=>{const b=await chromium.launch();
const open=async(f,w=1360,h=900)=>{const p=await b.newPage({viewport:{width:w,height:h},deviceScaleFactor:1});p.setDefaultTimeout(60000);p.errs=[];p.on('pageerror',e=>p.errs.push(e.message));p.on('console',m=>m.type()==='error'&&p.errs.push(m.text()));await p.addInitScript(()=>{delete window.showSaveFilePicker});await p.goto(U(f));return p};
const cutAll=async(f,tag)=>{const p=await open(f);await p.setInputFiles('#file',M+'/movie.mp4');await p.waitForFunction(()=>!document.querySelector('#trim').disabled);
  const out=[],get=async i=>{const d=p.waitForEvent('download');await p.locator('#clipList .clip-row').nth(i).getByRole('button').nth(1).click();const x=await d,n=O+'/'+tag+'_'+x.suggestedFilename();await x.saveAs(n);out.push(n)};
  await p.fill('#start','00:00:30');await p.fill('#end','00:01:15');await p.click('#trim');await get(0);
  await p.click('#autoTab');await p.fill('#minutes','1');await p.click('#split');const n=await p.locator('#clipList .clip-row').count();await get(0);await get(n-1);await p.close();return {n,out,errs:p.errs}};
const [A,B]=await Promise.all([cutAll(orig,'old'),cutAll(dist,'new')]);
ok(A.n===B.n&&A.n>2,'automatic split makes '+B.n+' parts, same as the original app');A.out.forEach((f,i)=>ok(sha(f)===sha(B.out[i]),'same picture and sound data as the original app: '+path.basename(B.out[i])));ok(!B.errs.length,'no page errors '+B.errs);
const p=await open(dist);await p.click('#insertTab');await p.screenshot({path:O+'/ui0.png',fullPage:true});
await p.setInputFiles('#adFile',M+'/ad.mp4');await p.setInputFiles('#file',M+'/movie.mp4');await p.waitForFunction(()=>movie&&ad);
ok(await p.locator('#timePresets button').nth(0).isDisabled(),'preset 00:10:00 is disabled for a 3-minute movie');
const add=async t=>{await p.fill('#newTime',t);await p.click('#addTime')};
await add('00:05:00');ok((await p.textContent('#timeError')).includes('00:05:00'),'position outside the movie is refused');
await add('abc');ok(await p.locator('#timeError').isVisible(),'invalid time is refused');
await add('00:02:00');await add('00:00:30');await add('00:01:00');await add('00:00:30');ok((await p.locator('.time-row').count())===3,'duplicate time refused, 3 positions listed');
const vals=()=>p.locator('.time-row input').evaluateAll(a=>a.map(x=>x.value).join());ok(await vals()==='00:00:30,00:01:00,00:02:00','positions are sorted: '+await vals());
await p.locator('.time-row input').nth(0).fill('00:01:30');await p.locator('.time-row input').nth(0).blur();ok(await vals()==='00:01:00,00:01:30,00:02:00','edited and re-sorted: '+await vals());
await p.locator('.time-row').nth(1).getByRole('button').nth(1).click();ok(await vals()==='00:01:00,00:02:00','removed: '+await vals());
await p.waitForFunction(()=>!document.querySelector('#export').disabled);ok((await p.locator('.plan-row').count())===5,'planned timeline has 5 rows, final '+await p.textContent('#finalLength'));
await p.screenshot({path:O+'/ui1.png',fullPage:true});
await p.locator('.time-row').nth(0).getByRole('button').nth(0).click();await p.waitForFunction(()=>!document.querySelector('#overlay').hidden,null,{timeout:15000});ok(await p.evaluate(()=>vid.paused&&Math.abs(vid.currentTime-60)<.4),'preview pauses the movie and shows the short video');
await p.evaluate(()=>{overlay.currentTime=15.8});await p.waitForFunction(()=>document.querySelector('#overlay').hidden&&!vid.paused&&vid.currentTime>60,null,{timeout:15000});ok(true,'preview resumes the movie');
// cancel, then export for real
await p.click('#export');await p.waitForTimeout(700);await p.screenshot({path:O+'/ui2.png',fullPage:true});await p.click('#cancel');await p.waitForFunction(()=>!busy);ok((await p.textContent('#planMethod')).includes('បោះបង់'),'cancel stops the export');
await p.click('#export');await p.waitForFunction(()=>!busy&&results.length,null,{timeout:90000});const d=p.waitForEvent('download');await p.locator('#resultList button').nth(1).click();const x=await d;await x.saveAs(O+'/ui_export.mp4');ok(true,'exported and downloaded '+x.suggestedFilename());
await p.screenshot({path:O+'/ui3.png',fullPage:true});
// play the result in the browser across both joins
const play=await p.evaluate(async()=>{const v=document.createElement('video');v.muted=true;v.src=URL.createObjectURL(results[0].file);document.body.append(v);await new Promise((a,b)=>{v.onloadedmetadata=a;v.onerror=()=>b(Error(v.error.message))});const r=[];for(const t of [59,75.6]){v.currentTime=t;await new Promise(a=>v.onseeked=a);await v.play();await new Promise(a=>setTimeout(a,2500));v.pause();r.push(v.currentTime-t)}const q=v.getVideoPlaybackQuality();v.remove();return {r,err:v.error,drop:q.droppedVideoFrames,d:v.duration}});
ok(!play.err&&play.r.every(x=>x>1.8),'result plays through the joins '+JSON.stringify(play));
await p.setInputFiles('#adFile',{name:'bad.mp4',mimeType:'video/mp4',buffer:Buffer.from('not a video at all, sorry')});await p.waitForFunction(()=>document.querySelector('#planMethod').classList.contains('error'));ok(true,'broken file message: '+await p.textContent('#planMethod'));
ok(!p.errs.length,'no page errors '+p.errs);
// save-dialog path: the dialog itself is replaced by a handle in the browser's private storage, everything after it is real
const srv=require('http').createServer((q,r)=>{r.setHeader('content-type','text/html; charset=utf-8');fs.createReadStream(dist).pipe(r)}).listen(0),s=await b.newPage();s.setDefaultTimeout(60000);
await s.addInitScript(()=>{window.showSaveFilePicker=async()=>(await navigator.storage.getDirectory()).getFileHandle('saved.mp4',{create:true})});await s.goto('http://localhost:'+srv.address().port);
await s.click('#insertTab');await s.setInputFiles('#file',M+'/movie.mp4');await s.setInputFiles('#adFile',M+'/adsame.mp4');await s.fill('#newTime','00:01:00');await s.click('#addTime');await s.selectOption('#cutMode','key');await s.waitForFunction(()=>!document.querySelector('#export').disabled);
await s.click('#export');await s.waitForFunction(()=>!busy&&results.length);ok(await s.evaluate(()=>results[0].saved&&results[0].file.size>5e7),'saves straight to disk: '+await s.textContent('#planMethod'));srv.close();
const q=await open(dist,390,844);await q.click('#insertTab');await q.screenshot({path:O+'/ui_phone.png',fullPage:true});ok(await q.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scrolling on a phone-size window');
await b.close();console.log(bad?bad+' FAILED':'ALL PASS');process.exit(bad?1:0)})().catch(e=>{console.log(e);process.exit(1)});
