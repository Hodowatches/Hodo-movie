// node scripts/build_cutter.js [out.html] → the Video Cutter as one HTML file that opens with a double-click, without the studio
const fs = require("fs"), path = require("path");
const src = (f) => fs.readFileSync(path.join(__dirname, "../frontend/cutter", f), "utf8");
const out = process.argv[2] || path.join(__dirname, "../data/Khmer_Video_Cutter.html");
const css = src("style.css").replace(/@font-face\{[^}]*\}\n?/g, "");
let html = src("index.html").replace('<script src="studio.js"></script>', "")
  .replace('<link rel="stylesheet" href="style.css">', () => "<style>\n" + css + "</style>");
for (const f of ["mp4.js", "aac-worker.js", "insert.js", "app.js"]) html = html.replace(`<script src="${f}"></script>`, () => `<script>\n${src(f)}</script>`);
if (/<script src=|<link rel="stylesheet"/.test(html)) throw Error("Something was not inlined");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log(out, (html.length / 1e6).toFixed(2) + " MB");
