const $=id=>document.getElementById(id), vid=$('video'), fileInput=$('file');
let movie=null,file=null,url=null,clips=[],busy=false,mode='manual',generation=0,previewEnd=null;
const fmt=n=>{n=Math.max(0,Math.floor(n||0));return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(x=>String(x).padStart(2,'0')).join(':')};
function parse(s){s=s.trim();if(/^\d+(\.\d+)?$/.test(s))return +s;let a=s.split(':');if(a.length<2||a.length>3||a.some(x=>!/^\d+(\.\d+)?$/.test(x)))return NaN;return a.reduce((n,x)=>n*60+ +x,0)}
function note(s,err=false){$('notice').textContent=s;$('notice').classList.toggle('error',err)}
const fpsNote=t=>{const f=+t.fps.toFixed(2)+' FPS';return t.steadied?f+' ✓ បានកែ FPS មិនស្មើឱ្យត្រឹមត្រូវ (មិនលើស 120 សម្រាប់ Facebook)':t.fps>MAX_FPS+.5?'⚠ '+f+' លើស 120។ Facebook អាចមិនទទួល។':f+' ✓'};
function setEnabled(v){['seek','start','end','setIn','setOut','minutes','trim','split'].forEach(id=>$(id).disabled=!v)}
function manualRange(){if(!movie)return null;let a=parse($('start').value),b=parse($('end').value);if(!Number.isFinite(a)||!Number.isFinite(b)||a<0||b<=a||a>=movie.duration||b>Math.ceil(movie.duration))return null;return range(movie,a,Math.min(b,movie.duration))}
function refresh(){let r=null;try{r=manualRange()}catch{};let duration=movie?.duration||0;$('selectedLength').textContent=r?fmt(r.end-r.start):'—';$('selection').style.left=(r?r.start/duration*100:0)+'%';$('selection').style.width=(r?(r.end-r.start)/duration*100:0)+'%';$('trim').disabled=!r||busy;$('parts').textContent='0';if(movie){let n=+$('minutes').value;if(n>=.1&&n<=1000){try{$('parts').textContent=splitRanges(movie,n).length;$('split').disabled=busy}catch{$('split').disabled=true}}else $('split').disabled=true}}
async function openFile(f){if(!f||busy)return;let g=++generation;movie=null;previewEnd=null;stopPreview();file=f;setEnabled(false);clips=[];$('saveNote').hidden=true;render();showStamp();vid.pause();if(url)URL.revokeObjectURL(url);url=f.remote?null:URL.createObjectURL(f);vid.src=url||f.src;vid.hidden=false;$('empty').hidden=true;$('fileInfo').textContent=f.name+' · '+(f.size/1024**2).toFixed(1)+' MB';note('កំពុងអានឯកសារ MP4…');
try{const m=await parseMP4(f);await InsertVideo.scan(m).catch(()=>{});m.whole=await InsertVideo.stampWhole(m).catch(()=>'codec');if(g!==generation)return;movie=m;$('start').value='00:00:00';$('end').value=fmt(Math.ceil(movie.duration));$('duration').textContent=fmt(movie.duration);$('seek').max=movie.duration;$('seek').step=.05;setEnabled(true);refresh();refreshPlan();$('outMode').value=m.video.sets?.varied?'facebook':'copy';outMode();note('រួចរាល់! ជ្រើសរើសពេលវេលា ឬបែងចែកជាភាគ។ '+movie.tracks.map(x=>x.codec).join(' / ')+' · '+fpsNote(movie.video));}catch(e){if(g===generation)note('មិនអាចកាត់បាន៖ '+e.message,true)}}
fileInput.onchange=()=>{openFile(fileInput.files[0]);fileInput.value=''};$('newFile').onclick=$('choose').onclick=()=>fileInput.click();$('empty').onclick=e=>{if(e.target!==$('choose'))fileInput.click()};let drop=$('drop');drop.ondragover=e=>{e.preventDefault();drop.classList.add('drag')};drop.ondragleave=()=>drop.classList.remove('drag');drop.ondrop=e=>{e.preventDefault();drop.classList.remove('drag');openFile(e.dataTransfer.files[0])};
vid.ontimeupdate=()=>{if(previewEnd!==null&&vid.currentTime>=previewEnd){vid.pause();previewEnd=null}$('current').textContent=fmt(vid.currentTime);$('seek').value=vid.currentTime};$('seek').oninput=()=>{previewEnd=null;vid.currentTime=+$('seek').value};$('setIn').onclick=()=>{$('start').value=fmt(vid.currentTime);refresh()};$('setOut').onclick=()=>{$('end').value=fmt(vid.currentTime);refresh()};
['start','end'].forEach(id=>$(id).oninput=refresh);
function tab(m){mode=m;for(let id of ['manual','auto','insert']){$(id+'Tab').classList.toggle('active',id===m);$(id+'Tab').setAttribute('aria-selected',id===m);$(id+'Panel').hidden=id!==m}$('planSection').hidden=m!=='insert';$('clipSection').hidden=$('outBox').hidden=$('stampBox').hidden=m==='insert';outMode();showStamp();if(m==='insert')refreshPlan();else stopPreview()}
$('manualTab').onclick=()=>tab('manual');$('insertTab').onclick=()=>tab('insert');$('autoTab').onclick=()=>tab('auto');
document.querySelectorAll('[data-min]').forEach(b=>b.onclick=()=>{$('minutes').value=b.dataset.min;updateMinutes()});function updateMinutes(){document.querySelectorAll('[data-min]').forEach(b=>b.classList.toggle('chosen',+b.dataset.min===+$('minutes').value));refresh()}$('minutes').oninput=updateMinutes;
/* Lossless cut, or a full conversion for Facebook. Chosen for the user when the movie changes its picture size half-way. */
const SHRINK=['medium','small'],SUFFIX={facebook:'_Facebook.mp4',medium:'_720p.mp4',small:'_540p.mp4'},converting=()=>$('outMode').value!=='copy',outName=c=>(converting()?c.name.replace(/\.mp4$/,SUFFIX[$('outMode').value]):c.name).replace(/\.mp4$/,stamp()?'_ad.mp4':'.mp4');
function outMode(){const copyOption=$('outMode').options[0],marks=stamp(),whole=!!marks&&!!movie?.whole;if(whole&&$('outMode').value==='copy')$('outMode').value='facebook';
  const level=$('outMode').value,fb=level!=='copy',mixed=!!movie?.video.sets?.varied;$('cutNote').hidden=mode==='insert'||fb;
  for(const o of $('outMode').options){o.dataset.name=o.dataset.name||o.textContent;const all=x=>InsertVideo.guessSize(movie,movie.duration,x);
    o.disabled=o===copyOption?whole:!!movie&&SHRINK.includes(o.value)&&all(o.value)>all('copy')*.9;o.textContent=o.dataset.name+(movie?o===copyOption&&whole?' · មិនអាចប្រើជាមួយពាណិជ្ជកម្មលើរឿងនេះ':o.disabled?' · មិនតូចជាងដើម':' · ≈ '+size(all(o.value)):'')}
  const list=clips.filter(c=>!c.off),seconds=list.length?list.reduce((n,c)=>n+c.r.end-c.r.start,0):movie?.duration,now=movie&&InsertVideo.guessSize(movie,seconds,level),was=movie&&InsertVideo.guessSize(movie,seconds,'copy');
  $('outNote').hidden=!movie||!fb&&!mixed&&!marks;
  $('outNote').textContent=(mixed?'⚠ ទំហំរូបភាពក្នុងវីដេអូនេះផ្លាស់ប្តូរនៅកណ្តាលរឿង។ '+(fb?'':'Facebook អាចមិនទទួលឯកសារ Lossless។ '):'')+(fb&&movie?(list.length?list.length+' ភាគដែលបានជ្រើស':'រឿងទាំងមូល')+' ប្រហែល '+size(now)+' (គុណភាពដើម '+size(was)+')។ '+(level==='facebook'?(now>was*1.1?'⚠ ឯកសារនេះធំជាងដើម។ ':''):'រូបភាពមិនច្បាស់ដូចដើមទេ។ ')+'ត្រូវបម្លែងរូបភាពទាំងអស់ ដូច្នេះចំណាយពេលយូរជាង។ សូមបើកផ្ទាំងនេះចោលរហូតដល់ចប់។':'')
    +(movie&&marks&&!fb?'⚡ បម្លែងតែផ្នែកដែលមានពាណិជ្ជកម្ម (ប្រហែល '+Math.ceil(InsertVideo.stampShare(movie,list.length?list.map(c=>c.r):[range(movie,0,movie.duration)],marks)*100)+'% នៃវីដេអូ)។ នៅសល់រក្សាគុណភាពដើម។':'')}
$('outMode').onchange=()=>{clips.forEach(c=>{c.off=c.done=false});outMode();render()};
const base=()=>file?.name.replace(/\.[^.]+$/,'')||'video';
$('trim').onclick=()=>{try{let r=manualRange();if(!r)return;clips.push({r,name:base()+'_clip_'+String(clips.length+1).padStart(2,'0')+'.mp4'});render();note('បានបន្ថែមវីដេអូខ្លីទៅក្នុងបញ្ជី។ ចុចទាញយកខាងក្រោម។')}catch(e){note(e.message,true)}};
$('split').onclick=()=>{try{let ranges=splitRanges(movie,+$('minutes').value);clips=ranges.map((r,i)=>({r,name:base()+'_Part_'+String(i+1).padStart(2,'0')+'.mp4'}));render();note('បង្កើតបញ្ជី '+clips.length+' ភាគរួចរាល់។ ចុច «ទាញយកទាំងអស់» រួចជ្រើស Folder តែម្តង (ឧ. Folder ថ្មីមួយក្នុង Drive D:)។')}catch(e){note(e.message,true)}};
$('clear').onclick=()=>{if(busy)return;clips=[];$('saveNote').hidden=true;render()};
/* A movie opened from AI Movie Studio is read over HTTP: fetch the clip's byte range once, then cut from that. */
async function cutMovie(m,r,extra){                    // extra: new pictures, addressed from 16 bytes after the end of the file
  if(!m.file.remote&&!extra)return cutMP4(m,r);const from=m.file.size+16;m={...m,end:from+(extra?.size||0)};let old=(a,b)=>m.file.slice(a,b);
  if(m.file.remote){let lo=Infinity,hi=0;for(const p of makePlan(m,r))for(const [a,b] of p.samples)if(a<from){lo=Math.min(lo,a);hi=Math.max(hi,b)}
    const part=lo<hi?await m.file.fetchRange(lo,hi):null;old=(a,b)=>part.slice(a-lo,b-lo)}
  const file={size:m.file.size,slice:(a,b)=>a>=from?extra.slice(a-from,b-from):old(a,b)};return cutMP4({...m,file},r)}
function el(tag,txt,cls){let n=document.createElement(tag);if(txt)n.textContent=txt;if(cls)n.className=cls;return n}
function render(){let list=$('clipList');list.replaceChildren();$('listEmpty').hidden=clips.length>0;$('exportCount').textContent=clips.length+' ភាគ';$('clear').disabled=!clips.length||busy;saveTools();clips.forEach((c,i)=>{let row=el('div',null,'clip-row'),pick=el('input'),icon=el('div','▤','clip-icon'),meta=el('div');meta.append(el('strong',c.name),el('small',fmt(c.r.start)+' – '+fmt(c.r.end)+' · '+fmt(c.r.end-c.r.start)));let actions=el('div',null,'clip-actions'),preview=el('button','មើល'),download=el('button',c.progress||(c.done?'ទាញយកម្ដងទៀត':converting()||stamp()?'⚙ បម្លែង និងរក្សាទុក':'↓ ទាញយក'));if(c.progress)c.button=download;if(c.done)download.classList.add('done');pick.type='checkbox';pick.checked=!c.off;pick.disabled=busy;pick.setAttribute('aria-label','ជ្រើស '+c.name);pick.onchange=()=>{c.off=!pick.checked;saveTools()};download.disabled=!!exporter?.batch;
preview.onclick=()=>{previewEnd=c.r.end;previewStart=c.r.start;vid.currentTime=c.r.start;vid.play().catch(()=>{});window.scrollTo({top:0,behavior:'smooth'})};download.onclick=async()=>{if(exporter&&exporter.clip===c){exporter.abort();return}if(busy||stampWrong())return;if(converting()||stamp())return convertPart(c);busy=true;download.disabled=true;download.textContent='កំពុងកាត់…';$('newFile').disabled=true;refresh();await new Promise(r=>setTimeout(r,50));try{let blob=await cutMovie(movie,c.r),link=URL.createObjectURL(blob),a=el('a');a.href=link;a.download=c.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(link),120000);c.done=true;note('ឯកសារ '+c.name+' បានត្រៀមទាញយក ('+(blob.size/1024**2).toFixed(1)+' MB)។')}catch(e){note('កាត់មិនបាន៖ '+e.message,true)}finally{busy=false;$('newFile').disabled=false;refresh();render()}};actions.append(preview,download);row.append(pick,icon,meta,actions);list.append(row)})}

/* ───────────── picture ad ───────────── */
const STAMP_IDS=['stampChoose','stampRemove','stampEvery','stampShow','stampPlace','stampWidth'];
let stampImage=null,stampMoved=false,stampJob=0,previewStart=0;
const stampValues=()=>{const every=+$('stampEvery').value*60,show=stampImage?.moving?stampImage.duration:+$('stampShow').value;return every>=15&&every<=36000&&show>=.5&&show<every?{image:stampImage,every,show,width:+$('stampWidth').value/100,place:$('stampPlace').value.split(',').map(Number)}:null};
const stampWrong=()=>{const wrong=!!stampImage&&!stampValues();if(wrong){note('សូមកែ «រៀងរាល់» និង «បង្ហាញ» របស់ពាណិជ្ជកម្មលើរឿង ជាមុនសិន។',true);$('stampBox').scrollIntoView({behavior:'smooth',block:'center'})}return wrong};
function stamp(){return stampImage&&mode!=='insert'?stampValues():null}
function stampChanged(){const ok=!!stampValues();$('stampOptions').hidden=$('stampRemove').hidden=$('stampThumb').hidden=!stampImage;$('stampSize').textContent=$('stampWidth').value+'%';
  $('stampError').hidden=!stampImage||ok;$('stampError').textContent='«រៀងរាល់» ត្រូវមានយ៉ាងតិច 0.25 នាទី ហើយ «បង្ហាញ» ត្រូវខ្លីជាងវា។';
  if(stampImage)$('stampInfo').textContent=stampImage.width+'×'+stampImage.height+(ok?' · រៀងរាល់ '+$('stampEvery').value+' នាទី · '+$('stampShow').value+' វិនាទី':'');else{$('stampName').textContent='មិនទាន់ជ្រើស';$('stampInfo').textContent='បង្ហាញលើរឿង រៀងរាល់ 1 នាទី'}
  clips.forEach(c=>{c.off=c.done=false});outMode();render();showStamp()}
/* A film made for a wide picture keeps its own place there; on a tall one it goes across the bottom, or its words would be tiny. */
function placeFilm(){const a=stampImage;if(!a?.moving||stampMoved)return;const third=x=>x<.4?'0':x>.6?'1':'0.5',tall=vid.videoHeight>vid.videoWidth;
  $('stampWidth').value=tall?95:Math.min(100,Math.max(10,Math.round(a.width/a.fullW*20)*5));$('stampPlace').value=(tall?'0.5':third((a.x+a.width/2)/a.fullW))+','+third((a.y+a.height/2)/a.fullH);if($('stampPlace').selectedIndex<0)$('stampPlace').value='0.5,1'}
async function openStamp(f){if(!f||busy)return;const g=++stampJob,refuse=s=>{if(g===stampJob){note(s,true);stampChanged()}};let image,thumb=f;$('stampInfo').textContent='កំពុងអាន…';
  try{const h=new Uint8Array(await f.slice(0,12).arrayBuffer()),film=h[0]===0x1A&&h[1]===0x45&&h[2]===0xDF&&h[3]===0xA3;
    if(['ftyp','moov','wide','mdat','free'].includes(String.fromCharCode(...h.subarray(4,8))))return refuse('Browser មិនអាចប្រើឯកសារ MOV ឬ MP4 ជាពាណិជ្ជកម្មផ្ទៃថ្លាបានទេ។ សូមជ្រើសឯកសារដែលមានចុង .webm (ឧ. telegram_ad_overlay.webm)។');
    if(film){image=await InsertVideo.MovingAd.open(f);let n=0;for await(const c of image.pictures()){if(++n>image.count/2){const s=new OffscreenCanvas(132,132),k=Math.min(132/c.width,132/c.height);s.getContext('2d').drawImage(c,66-c.width*k/2,66-c.height*k/2,c.width*k,c.height*k);thumb=await s.convertToBlob();break}}}
    else image=await createImageBitmap(f)}
  catch(e){console.warn(e);return refuse(e instanceof InsertVideo.UserError?e.message:'មិនអាចអានឯកសារនេះបានទេ។ សូមជ្រើស PNG, JPG ឬ WebM ផ្ទៃថ្លា។')}
  if(g!==stampJob||busy){image.close();if(g===stampJob)stampChanged();return}
  const before=stampImage;before?.close();stampImage=image;for(const x of [$('stampStill'),$('stampFilm'),$('stampThumb')]){if(x.src)URL.revokeObjectURL(x.src);x.removeAttribute('src')}
  $('stampThumb').src=URL.createObjectURL(thumb);const view=image.moving?$('stampFilm'):$('stampStill');view.src=URL.createObjectURL(f);$('stampStill').hidden=!!image.moving;$('stampFilm').hidden=!image.moving;
  if(image.moving){stampMoved=false;$('stampShow').value=+image.duration.toFixed(2);placeFilm()}else if(before?.moving){$('stampShow').value=5;$('stampWidth').value=50;$('stampPlace').value='0.5,1'}
  $('stampShow').disabled=!!image.moving;$('stampName').textContent=f.name;stampChanged()}
$('stampChoose').onclick=()=>$('stampFile').click();$('stampFile').onchange=()=>{openStamp($('stampFile').files[0]);$('stampFile').value=''};
$('stampRemove').onclick=()=>{if(busy)return;stampJob++;if(stampImage?.moving){$('stampShow').value=5;$('stampShow').disabled=false;$('stampWidth').value=50;$('stampPlace').value='0.5,1'}stampImage?.close();stampImage=null;stampMoved=false;stampChanged()};
$('stampDrop').ondragover=e=>{e.preventDefault();$('stampDrop').classList.add('drag')};$('stampDrop').ondragleave=()=>$('stampDrop').classList.remove('drag');$('stampDrop').ondrop=e=>{e.preventDefault();$('stampDrop').classList.remove('drag');openStamp(e.dataTransfer.files[0])};
for(const id of ['stampEvery','stampShow','stampPlace','stampWidth'])$(id).oninput=()=>{if(id==='stampPlace'||id==='stampWidth')stampMoved=true;stampChanged()};
vid.addEventListener('loadedmetadata',()=>{if(stampImage?.moving&&!busy){placeFilm();stampChanged()}});
/* Shows the picture over the preview: always while paused, so that its place and size can be judged, otherwise at its times. */
function showStamp(){const now=vid.currentTime-(previewEnd===null?0:previewStart),film=$('stampFilm'),o=stamp(),view=$('stampView'),W=vid.videoWidth,H=vid.videoHeight,on=!!o&&!!movie&&!!W&&(vid.paused||new InsertVideo.Stamp(o,{}).at(now)>=0);
  $('stampTry').disabled=!o||!movie||movie.duration<=o.every;view.hidden=!on;if(!on){film.pause();return}const s=Math.min(vid.clientWidth/W,vid.clientHeight/H),b=InsertVideo.Stamp.box(o,W*s,H*s);
  view.style.left=vid.offsetLeft+(vid.clientWidth-W*s)/2+b.x+'px';view.style.top=vid.offsetTop+(vid.clientHeight-H*s)/2+b.y+'px';view.style.width=b.w+'px';view.style.height=b.h+'px';
  const a=stampImage,k=b.w/a.width,inner=a.moving?film:$('stampStill');inner.style.left=-(a.x||0)*k+'px';inner.style.top=-(a.y||0)*k+'px';inner.style.width=(a.fullW||a.width)*k+'px';inner.style.height=(a.fullH||a.height)*k+'px';if(!a.moving)return;
  const showing=new InsertVideo.Stamp(o,{}).at(now)>=0,at=showing?now%o.every:a.duration/2;if(Math.abs(film.currentTime-at)>(vid.paused?.02:.25))film.currentTime=at;if(vid.paused)film.pause();else if(film.paused)film.play().catch(()=>{})}
for(const n of ['loadedmetadata','play','pause','seeked','timeupdate'])vid.addEventListener(n,showStamp);window.addEventListener('resize',showStamp);
$('stampTry').onclick=()=>{const o=stamp();if(!o||!movie)return;previewStart=0;previewEnd=Math.min(movie.duration,o.every+o.show+2);vid.currentTime=Math.max(0,o.every-2);vid.play().catch(()=>{});$('drop').scrollIntoView({behavior:'smooth',block:'center'})};

/* ───────────── Insert Video ───────────── */
const PRESETS=[600,1800,3600,5400,7200],KHMER_ERRORS=[[/fragmented/i,'ឯកសារនេះជា MP4 ប្រភេទ Fragmented ដែលមិនគាំទ្រ។ សូម Export វាឡើងវិញជា MP4 ធម្មតា។'],[/No playable video track/i,'ឯកសារនេះគ្មានរូបភាពវីដេអូ។'],[/Invalid MP4|Invalid sample|Incomplete|truncated/i,'ឯកសារ MP4 នេះខូច ឬមិនពេញលេញ។'],[/Multiple sample descriptions/i,'ឯកសារនេះផ្គុំពីវីដេអូច្រើនប្រភេទ។ សូម Export វាឡើងវិញជា MP4 ធម្មតា។'],[/index is too large|Too many samples/i,'វីដេអូនេះវែងពេកសម្រាប់ Browser។']];
let ad=null,adBlobUrl=null,times=[],planned=null,planJob=0,exporter=null,results=[],preview=null,adJob=0;
const clock=n=>{const t=Math.round(Math.max(0,n)*10)/10,f=Math.round(t*10)%10;return fmt(t+1e-6)+(f?'.'+f:'')};
const khmerError=e=>{if(e instanceof InsertVideo.UserError)return e.message;if(e?.name==='QuotaExceededError')return 'ទំហំផ្ទុកក្នុងឧបករណ៍មិនគ្រប់គ្រាន់។';if(e?.name==='NotReadableError'||e?.name==='NotFoundError')return 'មិនអាចអានឯកសារបានទេ។ សូមជ្រើសឯកសារម្តងទៀត។';if(e?.name==='NotAllowedError'||e?.name==='NoModificationAllowedError')return 'គ្មានសិទ្ធិរក្សាទុកនៅទីនោះទេ។ សូមជ្រើស Folder ផ្សេង។';return KHMER_ERRORS.find(([r])=>r.test(e?.message))?.[1]||e?.message||String(e)};
const validTime=t=>Number.isFinite(t)&&t>=0&&(!movie||t<=movie.duration);
function timeError(s){$('timeError').textContent=s||'';$('timeError').hidden=!s}
function addTime(t){if(!Number.isFinite(t)||t<0)return timeError('សូមសរសេរពេលវេលាជា HH:MM:SS ឧ. 00:10:00');
  if(movie&&t>movie.duration)return timeError('ពេល '+fmt(t)+' លើសពីរយៈពេលរឿង ('+fmt(movie.duration)+')');
  if(times.some(x=>Math.abs(x.t-t)<.5))return timeError('ពេល '+fmt(t)+' មានក្នុងបញ្ជីរួចហើយ');
  timeError();times.push({t,text:clock(t)});sortTimes();$('newTime').value='';renderTimes();refreshPlan()}
const sortTimes=()=>times.sort((a,b)=>(Number.isFinite(a.t)?a.t:1e9)-(Number.isFinite(b.t)?b.t:1e9));
function renderTimes(){
  $('timePresets').replaceChildren(...PRESETS.map(t=>{const b=el('button',fmt(t)),has=times.some(x=>x.t===t);b.classList.toggle('chosen',has);b.setAttribute('aria-pressed',has);b.disabled=!!exporter||!has&&!!movie&&t>movie.duration;if(b.disabled&&!exporter)b.title='លើសរយៈពេលរឿង';b.onclick=()=>{if(has){times=times.filter(x=>x.t!==t);timeError();renderTimes();refreshPlan()}else addTime(t)};return b}));
  $('timeList').replaceChildren(...times.map((x,i)=>{const row=el('div',null,'time-row'),input=el('input'),see=el('button','▶ មើល'),del=el('button','លុប');input.value=x.text;input.setAttribute('aria-label','ពេលបញ្ចូលទី '+(i+1));input.classList.toggle('bad',!validTime(x.t));
    input.onchange=()=>{const t=parse(input.value);x.text=input.value;x.t=t;if(!Number.isFinite(t))timeError('សូមសរសេរពេលវេលាជា HH:MM:SS ឧ. 00:10:00');else if(!validTime(t))timeError('ពេល '+fmt(t)+' លើសពីរយៈពេលរឿង ('+fmt(movie.duration)+')');else if(times.some(y=>y!==x&&Math.abs(y.t-t)<.5)){timeError('ពេល '+fmt(t)+' មានក្នុងបញ្ជីរួចហើយ');x.t=NaN}else{timeError();x.text=clock(t)}sortTimes();renderTimes();refreshPlan()};
    see.disabled=!movie||!ad||!validTime(x.t)||!!exporter;see.onclick=()=>previewInsert(x.t);del.onclick=()=>{times=times.filter(y=>y!==x);timeError();renderTimes();refreshPlan()};del.setAttribute('aria-label','លុបពេល '+x.text);input.disabled=del.disabled=!!exporter;row.append(el('span',String(i+1)),input,see,del);return row}))}
async function openAd(f){if(!f||exporter)return;const g=++adJob;ad=null;planned=null;stopPreview();if(adBlobUrl)URL.revokeObjectURL(adBlobUrl);adBlobUrl=URL.createObjectURL(f);$('adVideo').src=$('overlay').src=adBlobUrl;$('adVideo').hidden=false;$('adName').textContent=f.name;$('adInfo').textContent='កំពុងអាន…';refreshPlan();
  try{const m=await parseMP4(f);if(g!==adJob)return;const v=InsertVideo.videoInfo(m),a=InsertVideo.audioInfo(m),turn=v.rot%180;ad=m;$('adInfo').textContent=clock(Math.max(v.end,a?a.end:0))+' · '+(turn?v.H+'×'+v.W:v.W+'×'+v.H)+' · '+v.name+(a?' / '+a.name:' / គ្មានសំឡេង');renderTimes();refreshPlan()}
  catch(e){if(g===adJob){$('adInfo').textContent='មិនអាចប្រើបាន';planMessage('មិនអាចអានវីដេអូខ្លីបានទេ៖ '+khmerError(e),true)}}}
function planMessage(s,err=false){$('planMethod').hidden=!s;$('planMethod').textContent=s||'';$('planMethod').classList.toggle('error',err)}
async function refreshPlan(){
  if(exporter)return;const job=++planJob;planned=null;$('export').disabled=true;$('finalLength').textContent='—';$('planBar').replaceChildren();$('planList').replaceChildren();renderTimes();
  const missing=[!movie&&'វីដេអូដើម',!ad&&'វីដេអូខ្លី',!times.length&&'ពេលវេលាបញ្ចូល'].filter(Boolean);$('planInfo').textContent=missing.length?'ត្រូវការ៖ '+missing.join(' · '):'';if(missing.length){if(movie||ad)planMessage('');return}
  if(times.some(x=>!validTime(x.t))){planMessage('មានពេលវេលាមិនត្រឹមត្រូវក្នុងបញ្ជី។ សូមកែ ឬលុបវា។',true);return}
  $('planInfo').textContent='កំពុងគណនា…';
  try{const p=await InsertVideo.plan(movie,ad,times.map(x=>x.t),{exact:$('cutMode').value==='exact',fit:$('fitMode').value});if(job!==planJob)return;planned=p;showPlan(p);$('export').disabled=busy}
  catch(e){if(job===planJob){$('planInfo').textContent='';planMessage(khmerError(e),true)}}}
function showPlan(p){
  const bar=$('planBar'),list=$('planList'),seg=(cls,len)=>{const i=el('i',null,cls);i.style.flex=len+' 0 0';bar.append(i)};
  const row=(cls,title,sub,from,to)=>{const r=el('div',null,'plan-row '+cls),d=el('div');d.append(el('span',title),el('small',sub));r.append(el('i'),d,el('b',clock(from)+' – '+clock(to)));list.append(r)};
  let at=0;const story=(from,to,shift)=>{if(to-from<.02)return;seg('story',to-from);row('story','រឿងដើម','ពីពេល '+clock(from)+' ដល់ '+clock(to)+' ក្នុងរឿងដើម',from+shift,to+shift)};
  p.points.forEach((x,i)=>{story(at,x.time,i*p.adLen);at=x.time;seg('ad',p.adLen);const moved=Math.abs(x.time-x.req)>.1;row('ad','វីដេអូបញ្ចូល ទី '+(i+1),'បញ្ចូលនៅពេល '+clock(x.time)+' នៃរឿងដើម'+(moved?' (បងសុំ '+clock(x.req)+' → រំកិលទៅ Keyframe)':''),x.out,x.outEnd)});story(at,p.duration,p.points.length*p.adLen);
  $('finalLength').textContent=clock(p.total);$('planInfo').textContent=clock(p.duration)+' + '+p.points.length+' × '+clock(p.adDuration)+' = '+clock(p.total)+' · ប្រហែល '+size(p.size);
  const s=[];if(p.full)s.push('⚠ '+p.reason+'។ ត្រូវបម្លែងរូបភាពរឿងទាំងមូល ដូច្នេះ Export អាចចំណាយពេលយូរ (អាចយូរស្មើរយៈពេលរឿង)។');else s.push('⚡ លឿន៖ រូបភាពរឿងដើមត្រូវបានចម្លងដោយមិនបម្លែង (Lossless)។',p.copyAd?'វីដេអូខ្លីក៏ត្រូវគ្នា មិនបម្លែងដែរ។':'មានតែវីដេអូខ្លីប៉ុណ្ណោះដែលត្រូវបម្លែងឱ្យត្រូវនឹងរឿងដើម។');
  if(p.points.some(x=>x.j))s.push('នៅចំណុចបញ្ចូល មានតែរូបភាពប៉ុន្មានវិនាទីដែលត្រូវបម្លែងឡើងវិញ ដើម្បីឱ្យត្រង់ពេល។');if(p.snapped)s.push('Browser នេះមិនអាចបញ្ចូលត្រង់ពេលពិតប្រាកដបានទេ ដូច្នេះប្រើ Keyframe ជិតបំផុត។');
  if(p.audio?.mode==='full')s.push('សំឡេងរឿងដើមត្រូវបម្លែងជា AAC ('+p.ms.name+')។');planMessage(s.join(' '))}
/* Saves every ticked part, one after another, into one folder that is chosen once. Nothing in that folder is ever overwritten. */
function saveTools(){outMode();const n=clips.filter(c=>!c.off).length,batch=exporter?.batch;$('pickBox').hidden=clips.length<2;$('pickAll').checked=n>0&&n===clips.length;$('pickAll').indeterminate=n>0&&n<clips.length;$('pickAll').disabled=busy;
  $('saveAll').disabled=batch?false:busy||!n;$('saveAll').textContent=batch?'✕ បោះបង់ទាំងអស់':(converting()||stamp()?'⚙ បម្លែង និងរក្សាទុក ':'↓ ទាញយក ')+(n===clips.length?'ទាំងអស់':'ដែលបានជ្រើស')+(n?' ('+n+')':'')}
$('pickAll').onchange=()=>{const off=!$('pickAll').checked;clips.forEach(c=>{c.off=off});render()};
async function freeName(dir,name){for(let i=1;;i++){const n=i===1?name:name.replace(/(\.mp4)?$/,' ('+i+')$1');try{await dir.getFileHandle(n)}catch(e){if(e.name==='NotFoundError')return n;if(e.name!=='TypeMismatchError')throw e}}}
function sendDownload(file,name){const link=URL.createObjectURL(file),a=el('a');a.href=link;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(link),3600000)}
/* The lossless cut; with a picture ad only the seconds under the picture are converted first. */
async function copyPart(r,signal,progress){const o=stamp();if(!o)return cutMovie(movie,r);const x=await InsertVideo.stampCopy(movie,r,o,{signal,onProgress:v=>progress(v*.9)});return cutMovie(x.movie,r,x.extra)}
async function writeFile(handle,file,signal,progress){const w=await handle.createWritable();
  try{for(let o=0;o<file.size;o+=32*1024**2){signal.throwIfAborted();await w.write(file.slice(o,o+32*1024**2));progress(Math.min(1,o/file.size))}signal.throwIfAborted();await w.close()}catch(e){await w.abort().catch(()=>{});throw e}
  if((await handle.getFile()).size!==file.size)throw Error('Output check failed')}
async function saveParts(list){
  let dir=null,lock=null;const say=(s,err)=>{$('saveNote').hidden=!s;$('saveNote').textContent=s;$('saveNote').classList.toggle('field-error',!!err)};
  if('showDirectoryPicker' in window)try{dir=await showDirectoryPicker({id:'cutter-parts',mode:'readwrite'})}catch(e){if(e.name!=='AbortError')say('មិនអាចប្រើ Folder នេះបានទេ៖ '+khmerError(e),true);return}
  if(busy)return;const fb=converting(),job=exporter=new AbortController();job.batch=true;stopPreview();vid.pause();
  const total=list.reduce((n,c)=>n+c.r.end-c.r.start,0),began=performance.now(),failed=[];let past=0,saved=0;
  list.forEach(c=>{c.progress='រង់ចាំ…'});setBusy(true);$('progressBox').hidden=true;$('outMode').disabled=true;navigator.wakeLock?.request('screen').then(l=>{if(exporter===job)lock=l;else l.release()},()=>{});
  try{for(const [i,c] of list.entries()){
      const length=c.r.end-c.r.start,show=x=>{const all=(past+length*x)/total,gone=(performance.now()-began)/1000;c.progress=Math.floor(x*100)+'%';if(c.button)c.button.textContent=c.progress;
        say('ភាគ '+(i+1)+'/'+list.length+' · សរុប '+Math.floor(all*100)+'%'+(all>.01&&gone>5?' · នៅសល់ប្រហែល '+fmt(gone/all*(1-all)):'')+' · សូមកុំបិទផ្ទាំងនេះ។')};show(0);
      let name=outName(c),handle=null;
      try{
        if(dir){name=await freeName(dir,name);handle=await dir.getFileHandle(name,{create:true})}
        if(fb){const r=await InsertVideo.run(await InsertVideo.planPart(movie,c.r,$('outMode').value,stamp()),handle?new InsertVideo.DiskSink(handle):new InsertVideo.BlobSink(),{signal:job.signal,onProgress:({value})=>show(value)});if(!handle)sendDownload(r.file,name)}
        else{const file=await copyPart(c.r,job.signal,show);job.signal.throwIfAborted();
          if(handle){await writeFile(handle,file,job.signal,x=>show(stamp()?.9+x*.1:x))}
          else{sendDownload(file,name);await new Promise(r=>setTimeout(r,800))}}
        c.done=true;c.off=true;saved++;c.progress='✓ រួចរាល់';
      }catch(e){if(handle)await dir.removeEntry(name).catch(()=>{});           // only the unfinished file made just above
        if(job.signal.aborted)throw e;console.error(e);failed.push(c.name+' ('+khmerError(e)+')');c.progress='✕ មិនបាន';if(['QuotaExceededError','NotAllowedError'].includes(e.name))break}
      if(c.button)c.button.textContent=c.progress;past+=length}
    say((saved?'✓ បានរក្សាទុក '+saved+'/'+list.length+' ភាគ'+(dir?' ក្នុង Folder «'+dir.name+'»':'')+' · ចំណាយពេល '+fmt((performance.now()-began)/1000)+'។ ':'')+(failed.length?'⚠ មិនបាន៖ '+failed.join(' · '):''),!!failed.length)
  }catch(e){if(job.signal.aborted)say('បានបោះបង់។ បានរក្សាទុករួច '+saved+'/'+list.length+' ភាគ។');else{console.error(e);say(khmerError(e),true)}}
  finally{exporter=null;lock?.release();list.forEach(c=>{delete c.progress;delete c.button});$('outMode').disabled=false;setBusy(false);refreshPlan()}}
$('saveAll').onclick=()=>{if(exporter?.batch){exporter.abort();return}const list=clips.filter(c=>!c.off);if(!busy&&movie&&list.length&&!stampWrong())saveParts(list)};
/* One part converted for Facebook, written straight to the chosen file. The part's own button shows the progress and cancels. */
async function convertPart(c){
  const name=outName(c);let handle=null,lock=null;
  if('showSaveFilePicker' in window){try{handle=await showSaveFilePicker({suggestedName:name,types:[{description:'MP4',accept:{'video/mp4':['.mp4']}}]})}catch(e){if(e.name==='AbortError')return}
    if(handle&&handle.name===movie.file.name){const o=await handle.getFile().catch(()=>null);if(o&&o.size===movie.file.size&&o.lastModified===movie.file.lastModified){note('សូមកុំរក្សាទុកជាន់លើវីដេអូដើម។ សូមដាក់ឈ្មោះផ្សេង។',true);return}}}
  if(busy)return;const job=exporter=new AbortController();job.clip=c;stopPreview();vid.pause();const began=performance.now(),say=s=>{c.progress=s;if(c.button)c.button.textContent=s};say('✕ បោះបង់ · 0%');setBusy(true);$('progressBox').hidden=true;$('outMode').disabled=true;
  navigator.wakeLock?.request('screen').then(l=>{if(exporter===job)lock=l;else l.release()},()=>{});note('កំពុងបម្លែង '+c.name+'… សូមកុំបិទផ្ទាំងនេះ។');
  try{const progress=value=>{const gone=(performance.now()-began)/1000;say('✕ បោះបង់ · '+Math.floor(value*100)+'%'+(value>.01&&gone>5?' · នៅសល់ '+fmt(gone/value*(1-value)):''))};let r,shape;
    if(converting()){const p=await InsertVideo.planPart(movie,c.r,$('outMode').value,stamp());shape=p.v.W+'×'+p.v.H+' · H.264';r=await InsertVideo.run(p,handle?new InsertVideo.DiskSink(handle):new InsertVideo.BlobSink(),{signal:job.signal,onProgress:({value})=>progress(value)})}
    else{const f=await copyPart(c.r,job.signal,progress);if(handle)await writeFile(handle,f,job.signal,x=>progress(.9+x*.1));r={file:f,seconds:(performance.now()-began)/1000};shape='គុណភាពដើម + ពាណិជ្ជកម្ម'}
    if(!handle){const link=URL.createObjectURL(r.file),a=el('a');a.href=link;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(link),3600000)}
    c.done=true;note('✓ '+(handle?handle.name:name)+' រួចរាល់ · '+shape+' · '+size(r.file.size)+' · ចំណាយពេល '+fmt(r.seconds))}
  catch(e){if(job.signal.aborted)note('បានបោះបង់ការបម្លែង។');else{console.error(e);note('បម្លែងមិនបាន៖ '+khmerError(e),true)}}
  finally{exporter=null;lock?.release();delete c.progress;delete c.button;$('outMode').disabled=false;setBusy(false);refreshPlan()}}
const size=b=>b>=1024**3?(b/1024**3).toFixed(2)+' GB':(b/1024**2).toFixed(1)+' MB';
function setBusy(v){busy=v;['newFile','adChoose','useNow','addTime','newTime','cutMode','fitMode',...STAMP_IDS].forEach(id=>$(id).disabled=v);if(stampImage?.moving)$('stampShow').disabled=true;$('export').disabled=v||!planned;$('progressBox').hidden=!v;refresh();renderTimes();render()}
$('export').onclick=async()=>{
  if(!planned||busy)return;const p=planned,name=base()+'_inserted.mp4';let handle=null,sink;stopPreview();vid.pause();$('adVideo').pause();
  if('showSaveFilePicker' in window){try{handle=await showSaveFilePicker({suggestedName:name,types:[{description:'MP4',accept:{'video/mp4':['.mp4']}}]})}catch(e){if(e.name==='AbortError')return}
    if(handle)for(const f of [movie.file,ad.file]){if(handle.name===f.name){const o=await handle.getFile().catch(()=>null);if(o&&o.size===f.size&&o.lastModified===f.lastModified){planMessage('សូមកុំរក្សាទុកជាន់លើវីដេអូដើម។ សូមដាក់ឈ្មោះផ្សេង។',true);return}}}}
  if(busy||planned!==p)return;sink=handle?new InsertVideo.DiskSink(handle):new InsertVideo.BlobSink();exporter=new AbortController();setBusy(true);
  let lock=null,phase='',began=0;navigator.wakeLock?.request('screen').then(l=>{if(exporter)lock=l;else l.release()},()=>{});
  const label={ad:'កំពុងបម្លែងវីដេអូខ្លី…',write:'កំពុងបង្កើតឯកសារ MP4…',finish:'កំពុងបញ្ចប់ និងពិនិត្យឯកសារ…'};
  const show=({phase:f,value})=>{if(f!==phase){phase=f;began=performance.now()}const gone=(performance.now()-began)/1000,left=value>.03&&gone>4?gone/value*(1-value):0;$('progressText').textContent=label[f]+(left>2?' នៅសល់ប្រហែល '+fmt(left):'');$('progressPct').textContent=Math.floor(value*100)+'%';$('progressBar').style.width=value*100+'%'};
  show({phase:p.copyAd?'write':'ad',value:0});$('planSection').scrollIntoView({behavior:'smooth',block:'start'});
  try{const r=await InsertVideo.run(p,sink,{signal:exporter.signal,onProgress:show});results.unshift({name:handle?handle.name:name,file:r.file,duration:r.duration,saved:!!handle});planMessage('✓ Export រួចរាល់ក្នុង '+fmt(r.seconds)+'។ '+(handle?'ឯកសារ '+handle.name+' ត្រូវបានរក្សាទុកក្នុង Folder ដែលបងជ្រើស។':'ចុច «ទាញយក» ខាងក្រោម។'))}
  catch(e){if(exporter.signal.aborted)planMessage('បានបោះបង់ការ Export។');else{console.error(e);planMessage('Export មិនបាន៖ '+khmerError(e),true)}}
  finally{exporter=null;lock?.release();setBusy(false);renderResults()}};
$('cancel').onclick=()=>{exporter?.abort();$('progressText').textContent='កំពុងបោះបង់…'};
window.addEventListener('beforeunload',e=>{if(exporter)e.preventDefault()});
function renderResults(){$('resultList').replaceChildren(...results.map(r=>{const row=el('div',null,'clip-row'),meta=el('div'),act=el('div',null,'clip-actions'),see=el('button','មើល');meta.append(el('strong',r.name),el('small',clock(r.duration)+' · '+size(r.file.size)+(r.saved?' · បានរក្សាទុក':'')));
  see.onclick=()=>{const w=URL.createObjectURL(r.file);if(!window.open(w,'_blank'))planMessage('Browser បានបិទផ្ទាំងថ្មី។ សូមបើកឯកសារពី Folder របស់បង។',true)};act.append(see);
  if(!r.saved){const d=el('button','↓ ទាញយក','done');d.onclick=()=>{const a=el('a'),l=URL.createObjectURL(r.file);a.href=l;a.download=r.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(l),3600000)};act.append(d)}row.append(el('div','✓','clip-icon'),meta,act);return row}))}
/* Preview of one insertion: 3 seconds of the movie, the short video, then the movie again. */
function stopPreview(){if(!preview)return;cancelAnimationFrame(preview.raf);preview=null;$('overlay').pause();$('overlay').hidden=true;vid.pause()}
function previewInsert(t){stopPreview();previewEnd=null;$('adVideo').pause();const me=preview={raf:0},o=$('overlay');vid.currentTime=Math.max(0,t-3);window.scrollTo({top:0,behavior:'smooth'});o.currentTime=0;
  const watch=(done,next)=>{const f=()=>{if(preview!==me)return;if(done())next();else me.raf=requestAnimationFrame(f)};f()};
  const story=()=>vid.play().catch(()=>{});story();
  watch(()=>!vid.seeking&&vid.currentTime>=Math.min(t,vid.duration-.05),()=>{vid.pause();o.hidden=false;o.play().catch(()=>{});watch(()=>o.ended,()=>{o.hidden=true;if(t>=vid.duration-.1){stopPreview();return}story();watch(()=>vid.currentTime>=t+4||vid.ended,stopPreview)})})}
$('adChoose').onclick=()=>$('adFile').click();$('adFile').onchange=()=>{openAd($('adFile').files[0]);$('adFile').value=''};
$('adDrop').ondragover=e=>{e.preventDefault();$('adDrop').classList.add('drag')};$('adDrop').ondragleave=()=>$('adDrop').classList.remove('drag');$('adDrop').ondrop=e=>{e.preventDefault();$('adDrop').classList.remove('drag');openAd(e.dataTransfer.files[0])};
$('useNow').onclick=()=>{if(movie)addTime(Math.round(vid.currentTime*10)/10);else timeError('សូមជ្រើសវីដេអូដើមជាមុនសិន')};$('addTime').onclick=()=>addTime(parse($('newTime').value));$('newTime').onkeydown=e=>{if(e.key==='Enter')$('addTime').click()};
$('cutMode').onchange=$('fitMode').onchange=refreshPlan;renderTimes();
InsertVideo.support().then(s=>{const ok=s.encode&&s.decode&&s.audio;$('compat').textContent=(ok?'✓ Browser នេះអាច Export បាន។ ':'⚠ Browser នេះមិនគាំទ្រពេញលេញ។ សូមប្រើ Google Chrome ឬ Microsoft Edge ជំនាន់ថ្មីលើកុំព្យូទ័រ។ ')+(s.save?'ឯកសារធំៗត្រូវបានសរសេរផ្ទាល់ទៅ Folder ដែលបងជ្រើស។ ':'')+'វីដេអូមិនត្រូវបាន Upload ទៅណាទេ។'});
