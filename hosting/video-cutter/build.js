// node hosting/video-cutter/build.js <outDir> → the Video Cutter as a static website (no server needed)
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const root = path.join(__dirname, "../.."), out = path.resolve(process.argv[2] || path.join(root, "data/video-cutter-site")), page = path.join(out, "index.html");
fs.mkdirSync(out, { recursive: true });
execFileSync(process.execPath, [path.join(root, "scripts/build_cutter.js"), page], { stdio: "inherit" });

const swap = (s, a, b) => { if (s.split(a).length !== 2) throw Error("Expected exactly one match: " + a); return s.replace(a, () => b); };
const sample = `
<script>
/* Website only: a button that loads two small sample videos, so a visitor can try an export at once */
$('sample').onclick=async()=>{if(busy)return;const b=$('sample');b.disabled=true;try{const get=async n=>{const r=await fetch(n);if(!r.ok)throw Error('HTTP '+r.status);return new File([await r.blob()],n,{type:'video/mp4'})};
  const [m,a]=await Promise.all([get('sample_movie.mp4'),get('sample_ad.mp4')]);await openFile(m);await openAd(a);times=[];addTime(20);tab('insert')}catch(e){note('មិនអាចបើកវីដេអូគំរូ៖ '+e.message,true)}finally{b.disabled=false}};
</script></body></html>`;
let html = fs.readFileSync(page, "utf8");
html = swap(html, '<button id="newFile" class="primary">', '<button id="sample" class="secondary">▷ សាកជាមួយវីដេអូគំរូ</button><button id="newFile" class="primary">');
html = swap(html, "</style>", ".intro{gap:12px;flex-wrap:wrap}.intro>div{flex:1 1 320px}\n</style>");
html = swap(html, "</body></html>", sample);
html = swap(html, "</footer>", '<br><a href="licenses.txt" style="color:inherit">Licenses</a></footer>');
fs.writeFileSync(page, html);

for (const f of fs.readdirSync(path.join(__dirname, "samples"))) fs.copyFileSync(path.join(__dirname, "samples", f), path.join(out, f));
const lic = path.join(root, "frontend/cutter/licenses");
fs.writeFileSync(path.join(out, "licenses.txt"), fs.readdirSync(lic).map((f) => fs.readFileSync(path.join(lic, f), "utf8")).join("\n\n"));
