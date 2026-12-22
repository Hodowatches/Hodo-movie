// node studio.js http://127.0.0.1:8000 movie.mp4 ad.mp4 outDir → drives the Video Cutter inside a running studio.
// Creates a project and leaves it there, so point it at a throwaway DATA_DIR.
const { chromium } = require("playwright"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const [base, movie, ad, O] = process.argv.slice(2);
const sha = (f) => crypto.createHash("sha1").update(fs.readFileSync(f)).digest("hex");
let bad = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) bad++; };
(async () => {
  const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1440, height: 900 } }), p = await ctx.newPage(), errs = [];
  p.setDefaultTimeout(90000);
  p.on("pageerror", (e) => errs.push(e.message)); p.on("console", (m) => m.type() === "error" && errs.push(m.text()));
  p.on("dialog", (d) => d.accept());
  // The save dialog is replaced by a file in the browser's private storage; everything after it is real.
  await ctx.addInitScript(() => { window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle("saved.mp4", { create: true }); });
  await p.goto(base);
  await p.selectOption("#langSel", "km");
  await p.click(".pitem.tool");
  const c = p.frameLocator("#cutter iframe"), frame = async () => (await p.locator("#cutter iframe").elementHandle()).contentFrame();
  await c.locator("#manualTab").waitFor();
  ok(await p.locator("#main").isHidden(), "cutter opens without any project");
  ok(await c.locator("body > header").isHidden(), "only the studio header is shown");
  const grab = async (i, n) => { const d = p.waitForEvent("download"); await c.locator("#clipList .clip-row").nth(i).getByRole("button").nth(1).click(); const f = path.join(O, n); await (await d).saveAs(f); return f; };
  const cut = async (tag) => {
    await c.locator("#manualTab").click(); await c.locator("#start").fill("00:00:30"); await c.locator("#end").fill("00:01:15"); await c.locator("#trim").click();
    const a = await grab(0, tag + "_trim.mp4");
    await c.locator("#autoTab").click(); await c.locator("#minutes").fill("1"); await c.locator("#split").click();
    const n = await c.locator("#clipList .clip-row").count(); return [a, await grab(n - 1, tag + "_last.mp4"), n];
  };
  await c.locator("#file").setInputFiles(movie); await (await frame()).waitForFunction(() => movie);
  const local = await cut("local");
  // project → upload → open the project's movie in the cutter
  await p.locator("#side button.primary").click(); await p.locator(".modal input").fill("Cutter test"); await p.locator(".modal button.primary").click();
  await p.locator("#main .upload").waitFor();
  ok(await p.locator("#cutter").isHidden(), "opening a project hides the cutter");
  await p.locator("#main .upload + input").setInputFiles(movie);
  await p.locator("#main button", { hasText: "✂" }).click();
  await (await frame()).waitForFunction(() => movie && file.remote);
  ok(await c.locator("#video").evaluate((v) => new Promise((r) => { if (v.readyState) r(v.duration > 100); v.onloadedmetadata = () => r(v.duration > 100); })), "project movie plays in the cutter");
  const remote = await cut("remote");
  ok(local[2] === remote[2] && sha(local[0]) === sha(remote[0]) && sha(local[1]) === sha(remote[1]), "trim and split of the project movie match the same file chosen from disk");
  // insert + export, leaving the cutter while it runs
  await c.locator("#insertTab").click(); await c.locator("#adFile").setInputFiles(ad);
  for (const t of ["00:01:00", "00:02:00"]) { await c.locator("#newTime").fill(t); await c.locator("#addTime").click(); }
  await (await frame()).waitForFunction(() => !document.querySelector("#export").disabled);
  await p.screenshot({ path: O + "/studio_insert.png" });
  const plan = await (await frame()).evaluate(() => ({ adLen: planned.adLen, points: planned.points.map((x) => ({ time: x.time })) }));
  await c.locator("#export").click(); await (await frame()).waitForFunction(() => exporter);
  await p.locator(".pitem:not(.tool)").first().click(); await p.locator("#main .upload").waitFor();
  await p.locator("#main button", { hasText: "✂" }).click();
  const interrupted = await (await frame()).evaluate(() => !exporter && !results.length);
  ok(!interrupted, "export survives leaving the cutter and trying to open another movie");
  await (await frame()).waitForFunction(() => !busy);
  ok(await (await frame()).evaluate(() => results.length === 1 && results[0].saved), "export finished: " + await c.locator("#planMethod").textContent());
  const save = async (n) => { const d = p.waitForEvent("download"); await (await frame()).evaluate(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(results[0].file); a.download = "x.mp4"; a.click(); }); await (await d).saveAs(path.join(O, n)); };
  await save("studio_disk.mp4"); fs.writeFileSync(O + "/studio.log", JSON.stringify(plan));
  // browsers without a save dialog
  await (await frame()).evaluate(() => { delete window.showSaveFilePicker; results = []; });
  await c.locator("#export").click(); await (await frame()).waitForFunction(() => !busy && results.length);
  await save("studio_blob.mp4"); ok(true, "export without a save dialog finished");
  await p.setViewportSize({ width: 390, height: 844 }); await p.screenshot({ path: O + "/studio_phone.png" });
  ok(await (await frame()).evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling on a phone-size window");
  ok(!errs.length, "no page errors " + errs);
  await b.close(); console.log(bad ? bad + " FAILED" : "ALL PASS"); process.exit(bad ? 1 : 0);
})().catch((e) => { console.log(e); process.exit(1); });
