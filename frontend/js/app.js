/* AI Movie Studio Khmer — single page app (vanilla JS, no build step). */
"use strict";

const S = { system: null, projects: [], series: [], cur: null, curSeries: null, tab: "overview", jobs: [], exports: [],
  dirty: {}, video: null, lastJobState: {}, onlyIssues: false, pps: 40, selBlock: null, view: "project" };
window.LANG = localStorage.getItem("aim_lang") || "en";

// ------------------------------------------------------------------ helpers
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const $ = (s) => document.querySelector(s);
const fmt = (s) => { s = Math.max(0, +s || 0); const m = Math.floor(s / 60), r = (s - m * 60).toFixed(2).padStart(5, "0"); return `${m}:${r}`; };
const parseT = (v) => { const p = String(v).trim().split(":").map(Number); return p.reduce((a, b) => a * 60 + b, 0); };
const bytes = (n) => n > 1e9 ? (n / 1e9).toFixed(2) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : (n / 1e3).toFixed(0) + " KB";
function toast(msg, err) {
  const el = h("div", { class: "toast" + (err ? " err" : ""), text: msg });
  document.body.append(el); setTimeout(() => el.remove(), err ? 6000 : 2500);
}
async function api(method, path, body, raw) {
  const opt = { method, headers: {} };
  if (body instanceof FormData) opt.body = body;
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers["Content-Type"] = "application/json"; }
  const r = await fetch(path, opt);
  if (r.status === 401) { await login(); return api(method, path, body, raw); }
  if (!r.ok) {
    let d = r.statusText; try { d = (await r.json()).detail || d; } catch (e) { /* ignore */ }
    toast(typeof d === "string" ? d : JSON.stringify(d), true); throw new Error(d);
  }
  return raw ? r : r.json();
}
async function login() {
  const tok = prompt("App password / token:");
  if (tok) await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: tok }) });
}
const pid = () => S.cur && S.cur.id;
const mediaUrl = (kind, name) => `/api/projects/${pid()}/media/${kind}/${encodeURIComponent(name)}`;
const kv = (...pairs) => h("div", { class: "kv", style: "margin-top:10px" }, pairs.map((x) => (x instanceof Node ? x : h("span", { text: String(x) }))));
const field = (lbl, input) => h("div", {}, h("label", { text: lbl }), input);
function select(options, value, onchange, cls) {
  const s = h("select", { class: cls, onchange: (e) => onchange(e.target.value) });
  for (const o of options) { const [v, l] = Array.isArray(o) ? o : [o, o]; s.append(h("option", { value: v, text: l })); }
  s.value = value ?? ""; return s;
}
function voiceOptions(withDefault) {
  const vs = (S.system?.voices || []).map((v) => [v.id, `${v.name}`]);
  return withDefault ? [["", "— auto —"], ...vs] : vs;
}

// ------------------------------------------------------------------ boot
async function boot() {
  $("#langSel").value = LANG;
  $("#langSel").onchange = (e) => { LANG = e.target.value; localStorage.setItem("aim_lang", LANG); applyLang(); renderAll(); };
  $("#settingsBtn").onclick = openSettings;
  $("#menuBtn").onclick = () => $("#side").classList.toggle("open");
  applyLang();
  S.system = await api("GET", "/api/system");
  await refreshLists();
  const last = localStorage.getItem("aim_project");
  if (last && S.projects.find((p) => p.id === last)) await openProject(last); else renderAll();
  setInterval(pollJobs, 1500);
}
function applyLang() {
  document.body.classList.toggle("lang-km", LANG === "km");
  document.documentElement.lang = LANG;
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
}
async function refreshLists() {
  [S.projects, S.series] = await Promise.all([api("GET", "/api/projects"), api("GET", "/api/series")]);
}
async function openProject(id) {
  S.view = "project";
  S.cur = await api("GET", `/api/projects/${id}`);
  S.dirty = {};
  localStorage.setItem("aim_project", id);
  S.curSeries = S.cur.series_id ? await api("GET", `/api/series/${S.cur.series_id}`).catch(() => null) : null;
  S.exports = await api("GET", `/api/projects/${id}/exports`);
  if (S.cur.mode === "recap" && S.tab === "dialogue") S.tab = "recap";
  makeVideo();
  $("#side").classList.remove("open");
  renderAll();
  pollJobs();
}
async function reloadProject() {
  if (!pid()) return;
  S.cur = await api("GET", `/api/projects/${pid()}`);
  S.exports = await api("GET", `/api/projects/${pid()}/exports`);
  if (S.cur.series_id) S.curSeries = await api("GET", `/api/series/${S.cur.series_id}`).catch(() => null);
}
function makeVideo() {
  S.video = h("video", { controls: true, preload: "metadata", playsinline: true });
  if (S.cur?.source) S.video.src = `/api/projects/${pid()}/media/source`;
  S.video.addEventListener("timeupdate", onVideoTime);
}
let stopAt = null;
function onVideoTime() {
  const tt = S.video.currentTime;
  if (stopAt !== null && tt >= stopAt) { S.video.pause(); stopAt = null; }
  document.querySelectorAll("tr[data-sid]").forEach((tr) => {
    const s = +tr.dataset.start, e = +tr.dataset.end;
    tr.classList.toggle("current", tt >= s && tt < e);
  });
  drawTimeline();
}
function playRange(a, b) { S.video.currentTime = a; stopAt = b; S.video.play(); }

function renderAll() { renderSide(); renderMain(); }

// ------------------------------------------------------------------ video cutter
// The cutter is its own page in a frame. It is created once and only hidden afterwards, so an export
// keeps running while the user works on a project.
let cutterReady = null;
function loadCutter() {
  return (cutterReady ||= new Promise((resolve) => {
    const frame = h("iframe", { title: t("cutter"), allow: "fullscreen; screen-wake-lock", src: "cutter/index.html?v=1.1" });
    frame.addEventListener("load", () => resolve(frame.contentWindow), { once: true });
    $("#cutter").append(frame);
  }));
}
function openCutter() {
  S.view = "cutter";
  if (S.video) S.video.pause();
  $("#side").classList.remove("open");
  renderAll();
  return loadCutter();
}
async function openInCutter(url, name) {
  const cutter = await openCutter();
  try { if (!(await cutter.openStudioFile(url, name))) toast(t("cutter_busy"), true); }
  catch (e) { toast(e.message, true); }
}
const cutterButton = (url, name) => h("button", { class: "small", text: "✂ " + t("cutter_open"), onclick: () => openInCutter(url, name) });

// ------------------------------------------------------------------ sidebar
function renderSide() {
  const side = $("#side"); side.replaceChildren();
  side.append(h("button", { class: "primary", style: "width:100%", onclick: newProjectDialog, text: "+ " + t("new_project") }));
  side.append(h("div", { class: "pitem tool" + (S.view === "cutter" ? " active" : ""), role: "button", tabindex: 0, onclick: openCutter, onkeydown: (e) => { if (e.key === "Enter") openCutter(); } },
    h("div", { class: "name", text: "✂ " + t("cutter") }), h("div", { class: "muted", style: "font-size:12px", text: t("cutter_hint") })));
  side.append(h("h3", { text: t("projects") }));
  const list = h("div", { class: "plist" });
  for (const p of S.projects) {
    list.append(h("div", { class: "pitem" + (S.view === "project" && pid() === p.id ? " active" : ""), onclick: () => openProject(p.id) },
      h("div", { class: "name", text: p.name }),
      h("div", { class: "row", style: "gap:6px;margin-top:3px" },
        h("span", { class: "badge " + p.mode, text: p.mode === "dub" ? t("dub") : t("recap") }),
        p.source ? h("span", { class: "muted", style: "font-size:12px", text: fmt(p.source.duration) }) : null)));
  }
  side.append(list);
  side.append(h("h3", { text: t("series") }));
  const sl = h("div", { class: "plist" });
  for (const s of S.series) sl.append(h("div", { class: "pitem" }, h("div", { class: "name", text: s.name }),
    h("div", { class: "muted", style: "font-size:12px", text: `${s.characters} ${t("character").toLowerCase()}` })));
  side.append(sl);
  side.append(h("button", { style: "width:100%;margin-top:8px", text: "+ " + t("new_series"), onclick: async () => {
    const name = prompt(t("new_series")); if (!name) return;
    await api("POST", "/api/series", { name }); await refreshLists(); renderSide();
  } }));
  side.append(h("p", { class: "note", style: "margin-top:16px", text: t("rights") }));
}

function newProjectDialog() {
  const name = h("input", { placeholder: "Episode 1", value: "" });
  let mode = "dub", series = "";
  const m = modal(h("h2", { text: t("new_project") }),
    field(t("name"), name),
    h("div", { class: "row", style: "margin-top:10px" },
      field(t("mode"), select([["dub", t("dub")], ["recap", t("recap")]], mode, (v) => (mode = v))),
      field(t("series"), select([["", t("none")], ...S.series.map((s) => [s.id, s.name])], "", (v) => (series = v)))),
    h("div", { class: "row", style: "margin-top:16px;justify-content:flex-end" },
      h("button", { text: t("cancel"), onclick: () => m.remove() }),
      h("button", { class: "primary", text: t("create"), onclick: async () => {
        const p = await api("POST", "/api/projects", { name: name.value || "Untitled", mode, series_id: series });
        m.remove(); await refreshLists(); S.tab = "overview"; await openProject(p.id);
      } })));
  name.focus();
}
function modal(...kids) {
  const m = h("div", { class: "modal", onclick: (e) => { if (e.target === m) m.remove(); } }, h("div", { class: "box" }, ...kids));
  document.body.append(m); return m;
}

// ------------------------------------------------------------------ main / tabs
function renderMain() {
  const main = $("#main"); main.replaceChildren();
  main.classList.toggle("hidden", S.view === "cutter");
  $("#cutter").classList.toggle("hidden", S.view !== "cutter");
  if (S.view === "cutter") return;
  if (!S.cur) { main.append(h("div", { class: "card" }, h("h2", { text: "AI Movie Studio Khmer" }), h("p", { class: "muted", text: t("choose_project") }), h("p", { class: "note", text: t("rights") }))); return; }
  const p = S.cur;
  const tabs = p.mode === "dub" ? ["overview", "dialogue", "characters", "timeline", "export"] : ["overview", "recap", "dialogue", "characters", "export"];
  if (!tabs.includes(S.tab)) S.tab = "overview";
  main.append(h("div", { class: "row", style: "margin-bottom:8px" },
    h("h2", { style: "margin:0", text: p.name }), h("span", { class: "badge " + p.mode, text: p.mode === "dub" ? t("dub") : t("recap") }),
    h("div", { class: "spacer" }),
    h("button", { class: "small danger", text: t("delete"), onclick: async () => {
      if (!confirm(`Delete project "${p.name}" and all its files?`)) return;
      await api("DELETE", `/api/projects/${p.id}`); S.cur = null; localStorage.removeItem("aim_project"); await refreshLists(); renderAll();
    } })));
  const bar = h("div", { class: "tabs" });
  const labels = { overview: t("overview"), dialogue: t("dialogue"), characters: t("characters"), timeline: t("timeline"), recap: t("recap_tab"), export: t("export") };
  for (const k of tabs) bar.append(h("button", { class: S.tab === k ? "active" : "", text: labels[k], onclick: () => { S.tab = k; renderMain(); } }));
  main.append(bar);
  if (!S.system.settings.keys.GEMINI_API_KEY) main.append(h("div", { class: "note warn", style: "margin-bottom:12px", text: t("gemini_needed") }));
  ({ overview: renderOverview, dialogue: renderDialogue, characters: renderCharacters, timeline: renderTimeline, recap: renderRecap, export: renderExport })[S.tab](main);
}

const stageDone = (k) => !!(S.cur.stages?.[k]?.done);
async function runJob(pipeline, params) {
  await saveDirty();
  await api("POST", `/api/projects/${pid()}/jobs`, { pipeline, params: params || {} });
  toast(pipeline + " queued"); pollJobs();
}

function renderOverview(main) {
  const p = S.cur;
  const left = h("div", {}), right = h("div", {});
  main.append(h("div", { class: "workspace" }, left, right));
  const vcard = h("div", { class: "card" });
  if (p.source) {
    vcard.append(S.video);
    vcard.append(kv(
      "File", h("span", { text: p.source.name }), "Duration", fmt(p.source.duration),
      "Video", `${p.source.width}×${p.source.height} @ ${p.source.fps} fps (${p.source.vcodec})`,
      "Audio", p.source.has_audio ? `${p.source.acodec} ${p.source.sample_rate} Hz × ${p.source.channels}` : "—",
      "Language", p.detected_lang || "—", "ASR", p.asr_engine_used || "—"));
  }
  if (p.source && /\.(mp4|m4v|mov)$/i.test(p.source.name)) vcard.append(h("div", { class: "row", style: "margin-top:10px" }, cutterButton(`/api/projects/${pid()}/media/source`, p.source.name)));
  vcard.append(uploadBox());
  left.append(vcard);

  // pipeline
  const st = h("div", { class: "card" }, h("h2", { text: p.mode === "dub" ? t("run_all") : t("analyze") }));
  const stages = h("div", { class: "stages" });
  const S_ = (key, title, desc, btn) => h("div", { class: "stage" + (stageDone(key) ? " done" : "") }, h("div", { class: "dot" }),
    h("div", { style: "flex:1" }, h("div", { class: "title", text: title }), h("div", { class: "desc", text: desc })), btn);
  const has = !!p.source;
  if (p.mode === "dub") {
    stages.append(
      S_("transcribe", t("step_transcribe"), `${p.segments.length} segments · ${Object.keys(p.speakers || {}).length} speakers`, h("button", { class: "small", disabled: !has, text: "▶", onclick: () => runJob("transcribe", { force_asr: stageDone("transcribe") }) })),
      S_("translate", t("step_translate"), `${p.segments.filter((s) => s.km).length}/${p.segments.length} · Gemini`, h("button", { class: "small", disabled: !p.segments.length, text: "▶", onclick: () => runJob("translate") })),
      S_("tts", t("step_tts"), `${p.segments.filter((s) => s.tts).length} clips`, h("button", { class: "small", disabled: !p.segments.length, text: "▶", onclick: () => runJob("tts") })),
      S_("mix", t("step_mix"), `${(p.sync_warnings || []).length} warnings`, h("button", { class: "small", disabled: !stageDone("tts"), text: "▶", onclick: () => runJob("mix") })),
      S_("render", t("step_render"), p.stages.render?.file || "", h("button", { class: "small", disabled: !stageDone("mix"), text: "▶", onclick: () => runJob("render_dub") })));
    st.append(stages, h("div", { class: "row", style: "margin-top:12px" },
      h("button", { class: "primary", disabled: !has, text: "⚡ " + t("run_all"), onclick: () => runJob("dub_all") }),
      h("button", { disabled: !p.segments.length, text: "Voices → Mix → Render", onclick: () => runJob("dub_from_text") })));
  } else {
    stages.append(
      S_("transcribe", t("step_transcribe"), `${p.segments.length} segments`, null),
      S_("scenes", t("step_scenes"), `${p.scenes.length} scenes`, null),
      S_("recap_script", t("step_script"), p.recap ? `${p.recap.blocks.length} blocks` : "", null),
      S_("recap_render", t("step_recap_render"), p.stages.recap_render?.file || "", null));
    st.append(stages, h("div", { class: "row", style: "margin-top:12px" },
      h("button", { class: "primary", disabled: !has, text: "⚡ " + t("analyze"), onclick: () => runJob("recap_analyze") }),
      h("button", { disabled: !p.recap?.blocks?.length, text: t("step_recap_render"), onclick: () => runJob("recap_render") })));
  }
  right.append(st, projectSettingsCard());
}

function uploadBox() {
  const input = h("input", { type: "file", accept: "video/*,.mkv,.ts,.flv", class: "hidden" });
  const bar = h("div", { class: "bar hidden" }, h("div"));
  const label = h("div", { class: "muted", text: t("upload_hint") });
  const box = h("div", { class: "upload", style: "margin-top:10px", onclick: () => input.click() }, label, h("div", { class: "muted", style: "font-size:12px;margin-top:4px", text: t("rights") }), bar);
  box.addEventListener("dragover", (e) => { e.preventDefault(); box.style.borderColor = "var(--accent)"; });
  box.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) doUpload(e.dataTransfer.files[0]); });
  input.onchange = () => input.files[0] && doUpload(input.files[0]);
  async function doUpload(file) {
    if (S.cur.source && !confirm("Replace the current video? Existing transcript and renders of this project will be reset.")) return;
    bar.classList.remove("hidden");
    const CH = 8 * 1024 * 1024;
    let off = (await api("GET", `/api/projects/${pid()}/upload`)).received;
    if (off > file.size) off = 0;
    while (off < file.size) {
      const chunk = file.slice(off, off + CH);
      let r, tries = 0;
      for (;;) {
        try {
          r = await fetch(`/api/projects/${pid()}/upload`, { method: "PUT", body: chunk, headers: { "x-upload-offset": off, "x-upload-total": file.size, "x-file-name": file.name } });
          if (r.status === 409) { off = (await r.json()).received; break; }
          if (!r.ok) throw new Error((await r.json()).detail);
          off = (await r.json()).received; break;
        } catch (e) {
          if (++tries > 5) { toast("Upload failed: " + e.message, true); return; }
          await new Promise((res) => setTimeout(res, 1000 * 2 ** tries));
        }
      }
      bar.firstChild.style.width = (off / file.size * 100).toFixed(1) + "%";
      label.textContent = `${t("uploading")} ${bytes(off)} / ${bytes(file.size)}`;
    }
    toast("Upload complete");
    await reloadProject(); await refreshLists(); makeVideo(); renderAll();
  }
  return h("div", {}, box, input);
}

async function patchSettings(obj) {
  S.cur = await api("PATCH", `/api/projects/${pid()}`, { settings: obj });
}
function projectSettingsCard() {
  const st = S.cur.settings;
  const num = (key, min, max, step) => h("input", { type: "number", min, max, step, value: st[key], onchange: (e) => patchSettings({ [key]: +e.target.value }) });
  const card = h("div", { class: "card" }, h("h2", { text: t("project_settings") }));
  card.append(h("div", { class: "grid" },
    field(t("source_lang"), select([["auto", t("auto")], ["zh", "中文 Chinese"], ["en", "English"], ["ja", "日本語 Japanese"], ["ko", "한국어 Korean"], ["vi", "Tiếng Việt Vietnamese"], ["th", "ไทย Thai"], ["yue", "粵語 Cantonese"]], st.source_lang, (v) => patchSettings({ source_lang: v }))),
    field(t("asr_engine"), select([["", t("default")], ["sensevoice", "SenseVoice (local)"], ["whisper", "Whisper (local)"], ["groq", "Groq Whisper (cloud)"]], st.asr_engine, (v) => patchSettings({ asr_engine: v }))),
    field(t("tts_provider"), select([["", t("default")], ...S.system.tts_providers.map((x) => [x.id, x.name])], st.tts_provider, (v) => patchSettings({ tts_provider: v }))),
    field(t("male_voice"), select(voiceOptions(), st.default_male_voice, (v) => patchSettings({ default_male_voice: v }))),
    field(t("female_voice"), select(voiceOptions(), st.default_female_voice, (v) => patchSettings({ default_female_voice: v }))),
    field(t("narrator"), select(voiceOptions(), st.narrator_voice, (v) => patchSettings({ narrator_voice: v }))),
    field(t("rate"), num("tts_rate", -50, 50, 1)), field(t("volume"), num("tts_volume", -50, 50, 1)), field(t("pitch"), num("tts_pitch", -50, 50, 1)),
    field(t("separation"), select([["off", t("sep_off")], ["spleeter", "Spleeter (fast)"], ["uvr", "UVR MDX (best, slow)"]].filter(([k]) => k === "off" || S.system.models.separation?.[k]), st.separation, (v) => patchSettings({ separation: v }))),
    field(t("music_volume"), num("music_volume", 0, 1.5, 0.05)),
    field(t("bg_volume"), num("bg_volume", 0, 1, 0.05)), field(t("max_tempo"), num("max_atempo", 1, 2, 0.05)),
    field(t("ducking"), h("input", { type: "checkbox", checked: st.ducking, onchange: (e) => patchSettings({ ducking: e.target.checked }) })),
    field(t("diarize"), h("input", { type: "checkbox", checked: st.diarize, onchange: (e) => patchSettings({ diarize: e.target.checked }) })),
    field(t("series"), select([["", t("none")], ...S.series.map((s) => [s.id, s.name])], S.cur.series_id, async (v) => { S.cur = await api("PATCH", `/api/projects/${pid()}`, { series_id: v }); await reloadProject(); renderMain(); }))));
  return card;
}

// ------------------------------------------------------------------ dialogue editor
function markDirty(seg, key, val) { (S.dirty[seg.id] ||= { id: seg.id })[key] = val; seg[key] = val; }
async function saveDirty() {
  const rows = Object.values(S.dirty);
  if (!rows.length || !pid()) return;
  S.dirty = {};
  const segs = await api("PUT", `/api/projects/${pid()}/segments`, rows);
  S.cur.segments = segs;
}
function fitBadge(s) {
  if (s.tts_error) return h("span", { class: "badge bad", title: s.tts_error, text: "TTS error" });
  if (!s.fit) return s.tts ? h("span", { class: "badge", text: `${s.tts.duration.toFixed(1)}s` }) : null;
  const m = { ok: ["ok", "fit_ok"], tempo: ["warn", "fit_tempo"], extended: ["ok", "fit_extended"], overflow: ["bad", "fit_overflow"] }[s.fit.status] || ["", s.fit.status];
  return h("span", { class: "badge " + m[0], title: s.fit.warning || `tempo ×${s.fit.tempo}`, text: `${t(m[1])} ×${s.fit.tempo}` });
}
function renderDialogue(main) {
  const p = S.cur;
  const left = h("div", {}), right = h("div", {});
  main.append(h("div", { class: "workspace dlg" }, left, right));
  left.append(h("div", { class: "card" }, S.video, (p.sync_warnings || []).length ? h("div", { class: "note warn", style: "margin-top:10px" },
    `${p.sync_warnings.length} ${t("warnings")}:`, h("ul", {}, p.sync_warnings.slice(0, 20).map((w) => h("li", { text: `${w.id}: ${w.message}` })))) : null));
  const speakers = Object.keys(p.speakers || {});
  const card = h("div", { class: "card" });
  const srtIn = h("input", { type: "file", accept: ".srt", class: "hidden" });
  let srtTarget = "km";
  srtIn.onchange = async () => {
    const fd = new FormData(); fd.append("target", srtTarget); fd.append("file", srtIn.files[0]);
    await api("POST", `/api/projects/${pid()}/import-srt`, fd); await reloadProject(); renderMain();
  };
  card.append(h("div", { class: "row", style: "margin-bottom:10px" },
    h("h2", { style: "margin:0", text: t("dialogue") }), h("span", { class: "muted", text: `${p.segments.length}` }), h("div", { class: "spacer" }),
    h("label", { class: "row", style: "margin:0" }, h("input", { type: "checkbox", checked: S.onlyIssues, onchange: (e) => { S.onlyIssues = e.target.checked; renderMain(); } }), t("only_issues")),
    h("button", { class: "small", text: t("import_srt") + " (KM)", onclick: () => { srtTarget = "km"; srtIn.click(); } }),
    h("button", { class: "small", text: t("import_srt") + " (orig)", onclick: () => { srtTarget = "original"; srtIn.click(); } }),
    h("button", { class: "small", text: "+ " + t("add_line"), onclick: async () => {
      const at = S.video.currentTime || 0;
      await api("PUT", `/api/projects/${pid()}/segments`, [{ start: at, end: at + 2, text: "", km: "", speaker: speakers[0] || "SPK_0" }]);
      await reloadProject(); renderMain();
    } }),
    h("button", { class: "primary small", text: t("save_edits"), onclick: async () => { await saveDirty(); toast(t("saved")); renderMain(); } }), srtIn));
  const tb = h("tbody");
  const rows = p.segments.filter((s) => !S.onlyIssues || s.km_status === "bad" || s.fit?.status === "overflow" || s.tts_error || !s.km);
  for (const s of rows) {
    const km = h("textarea", { class: "km", rows: 2, value: s.km || "", oninput: (e) => markDirty(s, "km", e.target.value) });
    const st = h("input", { class: "t", value: fmt(s.start), onchange: (e) => markDirty(s, "start", parseT(e.target.value)) });
    const en = h("input", { class: "t", value: fmt(s.end), onchange: (e) => markDirty(s, "end", parseT(e.target.value)) });
    const issues = h("div", { class: "issues" }, (s.km_issues || []).map((i) => h("span", { class: "badge " + (i.startsWith("latin") ? "warn" : "bad"), text: i })),
      (s.flags || []).map((f) => h("span", { class: "badge warn", text: f })));
    const audio = s.tts ? h("button", { class: "small ghost", title: "Play Khmer voice", text: "🔊", onclick: () => new Audio(mediaUrl("tts", s.tts.file)).play() }) : null;
    tb.append(h("tr", { "data-sid": s.id, "data-start": s.start, "data-end": s.end, class: s.fit?.status === "overflow" ? "overflow" : "" },
      h("td", {}, st, h("br"), en, h("div", { class: "muted", style: "font-size:11px", text: `${(s.end - s.start).toFixed(2)}s · ${s.id}` })),
      h("td", {}, select(speakers.map((k) => [k, (p.speakers[k].label || k)]), s.speaker, (v) => markDirty(s, "speaker", v)),
        h("div", { style: "margin-top:4px" }, select(voiceOptions(true), s.voice || "", (v) => markDirty(s, "voice", v)))),
      h("td", { class: "wide orig", text: s.text }),
      h("td", { class: "wide", style: "min-width:260px" }, km, issues),
      h("td", {}, fitBadge(s), h("div", { class: "row", style: "gap:4px;margin-top:4px" },
        h("button", { class: "small ghost", title: "Play original", text: "▶", onclick: () => playRange(s.start, s.end) }),
        h("button", { class: "small", title: "Generate / regenerate this voice", text: t("gen_voice"), onclick: async (e) => {
          e.target.disabled = true;
          try { await saveDirty(); const r = await api("POST", `/api/projects/${pid()}/segments/${s.id}/tts`);
            new Audio(mediaUrl("tts", r.file)).play(); if (!r.fits) toast(`Voice ${r.duration}s is longer than the ${r.slot}s slot can hold`, true);
            await reloadProject(); renderMain(); } finally { e.target.disabled = false; }
        } }), audio,
        h("button", { class: "small ghost danger", title: t("del_line"), text: "✕", onclick: async () => {
          if (!confirm(t("del_line") + "?")) return; await saveDirty();
          await api("PUT", `/api/projects/${pid()}/segments?replace=true`, S.cur.segments.filter((x) => x.id !== s.id).map((x) => ({ id: x.id, start: x.start, end: x.end })));
          await reloadProject(); renderMain();
        } })))));
  }
  card.append(h("div", { class: "segwrap" }, h("table", { class: "seg" }, h("thead", {}, h("tr", {},
    [t("time"), t("speaker") + " / " + t("voice"), t("original"), t("khmer"), t("status")].map((x) => h("th", { text: x })))), tb)));
  right.append(card);
}

// ------------------------------------------------------------------ speakers & characters
function renderCharacters(main) {
  const p = S.cur;
  const counts = {};
  p.segments.forEach((s) => (counts[s.speaker] = (counts[s.speaker] || 0) + 1));
  const chars = S.curSeries?.characters || [];
  const spCard = h("div", { class: "card" }, h("h2", { text: t("speaker") }));
  const tb = h("tbody");
  for (const [k, v] of Object.entries(p.speakers || {})) {
    const upd = (obj) => api("PUT", `/api/projects/${pid()}/speakers`, { [k]: obj }).then((sp) => (S.cur.speakers = sp));
    const first = p.segments.find((s) => s.speaker === k);
    tb.append(h("tr", {}, h("td", {}, h("b", { text: k }), h("div", { class: "muted", style: "font-size:12px", text: `${counts[k] || 0} lines` })),
      h("td", {}, h("input", { value: v.label || "", placeholder: "label", onchange: (e) => upd({ label: e.target.value }) })),
      h("td", {}, select([["male", t("male")], ["female", t("female")], ["child", t("child")]], v.gender, (g) => upd({ gender: g })),
        h("div", { class: "muted", style: "font-size:11px", text: v.gender_source === "estimated" ? "estimated from pitch" : "" })),
      h("td", {}, select([["", t("none")], ...chars.map((c) => [c.id, `${c.khmer_name || c.original_name}`])], v.character_id, (c) => upd({ character_id: c }))),
      h("td", {}, select(voiceOptions(true), v.voice || "", (vv) => upd({ voice: vv }))),
      h("td", {}, first ? h("button", { class: "small ghost", text: "▶", onclick: () => { S.tab = "dialogue"; renderMain(); setTimeout(() => playRange(first.start, first.end), 100); } }) : null)));
  }
  spCard.append(h("table", { class: "seg" }, h("thead", {}, h("tr", {}, ["ID", "Label", t("gender"), t("character"), t("voice"), ""].map((x) => h("th", { text: x })))), tb));
  main.append(spCard);

  const card = h("div", { class: "card" });
  if (!S.curSeries) {
    card.append(h("p", { class: "muted", text: t("no_series") }),
      select([["", "—"], ...S.series.map((s) => [s.id, s.name])], "", async (v) => { await api("PATCH", `/api/projects/${pid()}`, { series_id: v }); await reloadProject(); renderMain(); }));
    main.append(card); return;
  }
  const ser = S.curSeries;
  card.append(h("div", { class: "row" }, h("h2", { style: "margin:0", text: `${t("series")}: ${ser.name}` }), h("div", { class: "spacer" }),
    h("button", { class: "small", disabled: !p.segments.length, text: "✨ " + t("suggest"), onclick: async (e) => {
      e.target.disabled = true;
      try {
        const sug = await api("POST", `/api/projects/${pid()}/glossary/suggest`);
        const have = new Set(ser.characters.map((c) => c.original_name));
        sug.characters.filter((c) => !have.has(c.original_name)).forEach((c) => ser.characters.push({ ...c, voice: "" }));
        const ht = new Set(ser.glossary.map((g) => g.source));
        sug.glossary.filter((g) => !ht.has(g.source)).forEach((g) => ser.glossary.push(g));
        toast(`${sug.characters.length} characters, ${sug.glossary.length} terms suggested — review and Save`); renderMain();
      } finally { e.target.disabled = false; }
    } }),
    h("button", { class: "primary small", text: t("save"), onclick: async () => { S.curSeries = await api("PUT", `/api/series/${ser.id}`, ser); await refreshLists(); toast(t("saved")); renderAll(); } })));
  const ct = h("tbody");
  ser.characters.forEach((c, i) => {
    const inp = (k, cls) => h("input", { class: cls, value: c[k] || "", oninput: (e) => (c[k] = e.target.value) });
    ct.append(h("tr", {}, h("td", {}, inp("original_name")), h("td", {}, inp("khmer_name", "km")),
      h("td", {}, select([["male", t("male")], ["female", t("female")], ["unknown", "?"]], c.gender || "unknown", (v) => (c.gender = v))),
      h("td", {}, select(["child", "young", "adult", "elder"], c.age || "adult", (v) => (c.age = v))),
      h("td", {}, select(["main", "supporting", "minor", "antagonist"], c.role || "supporting", (v) => (c.role = v))),
      h("td", {}, inp("relationships")), h("td", {}, inp("vocabulary", "km")),
      h("td", {}, select(voiceOptions(true), c.voice || "", (v) => (c.voice = v)), " ",
        h("button", { class: "small ghost", text: "🔊", onclick: () => previewVoice(c.voice || (c.gender === "female" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural"), `សួស្តី ខ្ញុំឈ្មោះ ${c.khmer_name || ""}។`) })),
      h("td", {}, h("button", { class: "small ghost danger", text: "✕", onclick: () => { ser.characters.splice(i, 1); renderMain(); } }))));
  });
  card.append(h("h3", { text: t("character") }), h("div", { style: "overflow:auto" }, h("table", { class: "seg" }, h("thead", {}, h("tr", {},
    [t("character_name_orig"), t("character_name_km"), t("gender"), t("age"), t("role"), t("relationships"), t("vocabulary"), t("voice"), ""].map((x) => h("th", { text: x })))), ct)),
    h("button", { class: "small", style: "margin-top:6px", text: "+ " + t("add_character"), onclick: () => { ser.characters.push({ original_name: "", khmer_name: "", gender: "male", age: "adult", role: "supporting" }); renderMain(); } }));
  const gt = h("tbody");
  ser.glossary.forEach((g, i) => gt.append(h("tr", {}, h("td", {}, h("input", { value: g.source, oninput: (e) => (g.source = e.target.value) })),
    h("td", {}, h("input", { class: "km", value: g.khmer, oninput: (e) => (g.khmer = e.target.value) })),
    h("td", {}, h("button", { class: "small ghost danger", text: "✕", onclick: () => { ser.glossary.splice(i, 1); renderMain(); } })))));
  card.append(h("h3", { text: t("glossary") }), h("table", { class: "seg" }, h("thead", {}, h("tr", {}, [t("source_term"), t("khmer_term"), ""].map((x) => h("th", { text: x })))), gt),
    h("button", { class: "small", style: "margin-top:6px", text: "+ " + t("add_term"), onclick: () => { ser.glossary.push({ source: "", khmer: "" }); renderMain(); } }),
    h("h3", { text: t("plot_summary") }), h("textarea", { rows: 3, value: ser.plot_summary || "", oninput: (e) => (ser.plot_summary = e.target.value) }));
  main.append(card);
}
async function previewVoice(voice, text, provider) {
  const r = await api("POST", "/api/tts/preview", { voice, text, provider }, true);
  const url = URL.createObjectURL(await r.blob()); new Audio(url).play();
}

// ------------------------------------------------------------------ timeline
let tl = { canvas: null, peaks: null, drag: null };
async function renderTimeline(main) {
  const p = S.cur;
  main.append(h("div", { class: "card" }, h("div", { style: "max-width:720px" }, S.video)));
  const canvas = h("canvas", { height: 190 });
  tl.canvas = canvas;
  const zoom = h("input", { type: "range", min: 5, max: 200, value: S.pps, oninput: (e) => { S.pps = +e.target.value; sizeTimeline(); } });
  const card = h("div", { class: "card" }, h("div", { class: "row", style: "margin-bottom:8px" }, h("h2", { style: "margin:0", text: t("timeline") }),
    h("span", { class: "muted", text: "Drag green voice blocks to correct timing · click to seek" }), h("div", { class: "spacer" }), "Zoom", zoom,
    h("button", { class: "primary small", text: t("step_mix"), onclick: () => runJob("mix") })),
  h("div", { class: "timeline" }, canvas),
  h("div", { class: "row muted", style: "font-size:12px;margin-top:6px" }, "▇ original audio  ", h("span", { style: "color:#60a5fa", text: "▇ source dialogue" }),
    h("span", { style: "color:#22d3a6", text: "▇ Khmer voice (fitted)" }), h("span", { style: "color:#ef4444", text: "▇ overflow" })));
  main.append(card);
  canvas.addEventListener("mousedown", tlDown); window.addEventListener("mousemove", tlMove); window.addEventListener("mouseup", tlUp);
  tl.peaks = null;
  const kind = stageDone("mix") ? "mix" : "bg48k";
  api("GET", `/api/projects/${p.id}/waveform?kind=${kind}&points=4000`).then((d) => { tl.peaks = d.peaks; drawTimeline(); }).catch(() => {});
  sizeTimeline();
}
function sizeTimeline() {
  if (!tl.canvas || !S.cur?.source) return;
  tl.canvas.width = Math.max(600, Math.ceil(S.cur.source.duration * S.pps));
  drawTimeline();
}
function drawTimeline() {
  const c = tl.canvas; if (!c || !c.isConnected) return;
  const g = c.getContext("2d"), W = c.width, H = c.height, pps = S.pps, dur = S.cur.source?.duration || 1;
  g.fillStyle = "#0d0b1c"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#6b6799"; g.font = "11px sans-serif";
  const step = pps > 60 ? 1 : pps > 20 ? 5 : pps > 8 ? 10 : 30;
  for (let s = 0; s < dur; s += step) { const x = s * pps; g.fillRect(x, 0, 1, 8); g.fillText(fmt(s).replace(/\.\d+$/, ""), x + 3, 10); }
  if (tl.peaks?.length) {
    g.fillStyle = "#3b3470"; const n = tl.peaks.length;
    for (let i = 0; i < n; i++) { const x = i / n * dur * pps, a = tl.peaks[i] * 34; g.fillRect(x, 50 - a, Math.max(1, dur * pps / n), a * 2); }
  }
  const colors = ["#60a5fa", "#f472b6", "#fbbf24", "#a78bfa", "#34d399", "#fb923c"];
  const spk = Object.keys(S.cur.speakers || {});
  for (const s of S.cur.segments) {
    const ci = Math.max(0, spk.indexOf(s.speaker)) % colors.length;
    g.fillStyle = colors[ci]; g.globalAlpha = 0.75; g.fillRect(s.start * pps, 96, (s.end - s.start) * pps, 26); g.globalAlpha = 1;
    if (s.fit) {
      const x = (tl.drag?.seg === s ? tl.drag.x : (s.start + (s.offset || 0))) * pps;
      g.fillStyle = s.fit.status === "overflow" ? "#ef4444" : "#22d3a6";
      g.fillRect(x, 132, s.fit.out_dur * pps, 26);
      g.fillStyle = "#0b0a14"; if (pps > 25) g.fillText(s.id, x + 3, 149);
    } else if (s.tts) {
      g.fillStyle = "#14705a"; g.fillRect((s.start + (s.offset || 0)) * pps, 132, s.tts.duration * pps, 26);
    }
  }
  if (S.video) { g.fillStyle = "#fff"; g.fillRect(S.video.currentTime * pps, 0, 2, H); }
}
function tlHit(e) {
  const r = tl.canvas.getBoundingClientRect(); const x = e.clientX - r.left, y = e.clientY - r.top;
  return { tsec: x / S.pps, y };
}
function tlDown(e) {
  const { tsec, y } = tlHit(e);
  if (y >= 132 && y <= 158) {
    const seg = S.cur.segments.find((s) => (s.fit || s.tts) && tsec >= s.start + (s.offset || 0) && tsec <= s.start + (s.offset || 0) + (s.fit?.out_dur || s.tts.duration));
    if (seg) { tl.drag = { seg, x0: e.clientX, base: seg.start + (seg.offset || 0), x: seg.start + (seg.offset || 0) }; return; }
  }
  S.video.currentTime = tsec;
}
function tlMove(e) { if (!tl.drag) return; tl.drag.x = Math.max(0, tl.drag.base + (e.clientX - tl.drag.x0) / S.pps); drawTimeline(); }
async function tlUp() {
  if (!tl.drag) return;
  const { seg, x } = tl.drag; tl.drag = null;
  const off = +(x - seg.start).toFixed(3);
  if (Math.abs(off - (seg.offset || 0)) < 0.01) return;
  seg.offset = off;
  await api("PUT", `/api/projects/${pid()}/segments`, [{ id: seg.id, offset: off }]);
  toast(`${seg.id}: offset ${off >= 0 ? "+" : ""}${off}s — re-run Sync & mix`);
  drawTimeline();
}

// ------------------------------------------------------------------ recap editor
function renderRecap(main) {
  const p = S.cur, st = p.settings;
  const rc = p.recap || (p.scenes.length ? (p.recap = { title_km: "", blocks: [], unused_scenes: [], warnings: [] }) : { blocks: [], warnings: [] });
  const top = h("div", { class: "card" }, h("div", { class: "grid" },
    field(t("style"), select(S.system.styles, st.narration_style, (v) => patchSettings({ narration_style: v }))),
    field(t("target_minutes"), h("input", { type: "number", min: 0.5, max: 30, step: 0.5, value: st.recap_target_minutes, onchange: (e) => patchSettings({ recap_target_minutes: +e.target.value }) })),
    field(t("narrator"), select(voiceOptions(), st.narrator_voice, (v) => patchSettings({ narrator_voice: v }))),
    field("Scene sensitivity", h("input", { type: "number", min: 0.1, max: 0.8, step: 0.05, value: st.scene_threshold, onchange: (e) => patchSettings({ scene_threshold: +e.target.value }) }))),
  h("div", { class: "row", style: "margin-top:12px" },
    h("button", { class: "primary", disabled: !p.source, text: "⚡ " + t("analyze"), onclick: () => runJob("recap_analyze") }),
    h("button", { disabled: !p.recap, text: "↻ " + t("step_script"), onclick: () => runJob("recap_analyze", { force_script: true }) }),
    h("button", { class: "teal", disabled: !rc.blocks.length, text: "🎬 " + t("step_recap_render"), onclick: async () => { await saveRecap(rc); runJob("recap_render"); } }),
    h("button", { text: t("save"), disabled: !p.scenes.length, onclick: async () => { await saveRecap(rc); toast(t("saved")); renderMain(); } })),
  rc.warnings?.length ? h("div", { class: "note warn", style: "margin-top:10px" }, rc.warnings.map((w) => h("div", { text: w }))) : null,
  h("p", { class: "muted", style: "font-size:12px", text: "The AI may only narrate events visible in the frames or present in the dialogue; blocks that cite no real scene are removed automatically. Review every block before exporting." }));
  main.append(top);
  if (!p.scenes.length) return;  // after scene detection the user can also write blocks manually (no Gemini needed)
  const left = h("div", {}), right = h("div", {});
  main.append(h("div", { class: "workspace rc" }, left, right));
  left.append(h("div", { class: "card" }, field("Title", h("input", { class: "km", style: "width:100%", value: rc.title_km || "", oninput: (e) => (rc.title_km = e.target.value) }))));
  const byId = Object.fromEntries(p.scenes.map((s) => [s.id, s]));
  rc.blocks.forEach((b, i) => {
    const thumbs = h("div", { class: "thumbs" }, b.scene_ids.map((id) => byId[id] ? h("div", { class: "thumb sel", title: `${fmt(byId[id].start)}–${fmt(byId[id].end)}`, onclick: () => playRange(byId[id].start, byId[id].end) },
      h("img", { src: mediaUrl("keyframes", byId[id].thumb), loading: "lazy" }), h("span", { text: `#${id}` })) : null));
    left.append(h("div", { class: "block" + (S.selBlock === b.id ? " sel" : ""), style: S.selBlock === b.id ? "border-color:var(--accent2)" : "" },
      h("div", { class: "row", style: "margin-bottom:6px" },
        h("span", { class: "badge " + (b.kind === "hook" ? "recap" : ""), text: `${i + 1}. ${b.kind === "hook" ? t("hook") : t("story")}` }),
        b.tts ? h("span", { class: "badge", text: `${b.tts.duration.toFixed(1)}s` }) : null,
        b.clip_shortfall > 0 ? h("span", { class: "badge warn", text: `footage short by ${b.clip_shortfall}s (last frame held)` }) : null,
        (b.issues || []).map((x) => h("span", { class: "badge bad", text: x })),
        h("div", { class: "spacer" }),
        h("button", { class: "small ghost", text: "▲", onclick: () => { if (i) { [rc.blocks[i - 1], rc.blocks[i]] = [rc.blocks[i], rc.blocks[i - 1]]; renderMain(); } } }),
        h("button", { class: "small ghost", text: "▼", onclick: () => { if (i < rc.blocks.length - 1) { [rc.blocks[i + 1], rc.blocks[i]] = [rc.blocks[i], rc.blocks[i + 1]]; renderMain(); } } }),
        h("button", { class: "small", text: t("scenes") + "…", onclick: () => { S.selBlock = S.selBlock === b.id ? null : b.id; renderMain(); } }),
        b.tts ? h("button", { class: "small ghost", text: "🔊", onclick: () => new Audio(mediaUrl("tts", b.tts.file)).play() }) : null,
        h("button", { class: "small ghost danger", text: "✕", onclick: () => { rc.blocks.splice(i, 1); renderMain(); } })),
      h("textarea", { class: "km", rows: 3, value: b.text_km, oninput: (e) => (b.text_km = e.target.value) }),
      h("div", { class: "muted", style: "font-size:12px;margin:4px 0", text: `${t("evidence")}: ${b.evidence || "—"}` }), thumbs));
  });
  left.append(h("button", { text: "+ " + t("add_block"), onclick: () => { rc.blocks.push({ id: "", kind: "story", text_km: "", scene_ids: [], evidence: "manual" }); renderMain(); } }));
  // scene gallery
  const used = new Set(rc.blocks.flatMap((b) => b.scene_ids));
  const sel = rc.blocks.find((b) => b.id === S.selBlock);
  right.append(h("div", { class: "card", style: "position:sticky;top:60px" }, S.video,
    h("h3", { text: sel ? `${t("scenes")} → block ${rc.blocks.indexOf(sel) + 1} (click to toggle)` : `${t("scenes")} (${p.scenes.length}) · ${t("unused")}: ${p.scenes.length - used.size}` }),
    h("div", { class: "thumbs", style: "max-height:50vh;overflow:auto" }, p.scenes.map((sc) => h("div", {
      class: "thumb" + (sel?.scene_ids.includes(sc.id) ? " sel" : "") + (used.has(sc.id) ? "" : " unused"), title: `${fmt(sc.start)}–${fmt(sc.end)}`,
      onclick: () => { if (sel) { const k = sel.scene_ids.indexOf(sc.id); k >= 0 ? sel.scene_ids.splice(k, 1) : sel.scene_ids.push(sc.id); sel.clips = null; renderMain(); } else playRange(sc.start, sc.end); },
    }, h("img", { src: mediaUrl("keyframes", sc.thumb), loading: "lazy" }), h("span", { text: `#${sc.id} ${fmt(sc.start).replace(/\.\d+$/, "")}` }))))));
}
async function saveRecap(rc) {
  S.cur.recap = await api("PUT", `/api/projects/${pid()}/recap`, { title_km: rc.title_km, blocks: rc.blocks.map((b) => ({ ...b, clips: b.clips || undefined })) });
}

// ------------------------------------------------------------------ export
function renderExport(main) {
  const p = S.cur, st = p.settings, sub = st.subtitles, wm = st.watermark;
  const card = h("div", { class: "card" }, h("h2", { text: t("export") }));
  card.append(h("div", { class: "grid" },
    field(t("layout"), select([["16:9", "16:9 YouTube"], ["9:16", "9:16 TikTok / Reels"], ["1:1", "1:1 Facebook"], ["source", "Source ratio"]], st.layout, (v) => patchSettings({ layout: v }))),
    field(t("resolution"), select([["720", "720p"], ["1080", "1080p Full HD"]], String(st.resolution), (v) => patchSettings({ resolution: +v }))),
    field(t("fit"), select([["blur", t("blur")], ["crop", t("crop")], ["pad", t("pad")]], st.fit, (v) => patchSettings({ fit: v })))));
  card.append(h("h3", { text: t("subtitles") }), h("div", { class: "grid" },
    field(t("burn"), h("input", { type: "checkbox", checked: sub.enabled, onchange: (e) => patchSettings({ subtitles: { enabled: e.target.checked } }) })),
    field(t("font_size"), h("input", { type: "number", min: 16, max: 120, value: sub.font_size, onchange: (e) => patchSettings({ subtitles: { font_size: +e.target.value } }) })),
    field(t("color"), h("input", { type: "color", value: sub.color, onchange: (e) => patchSettings({ subtitles: { color: e.target.value } }) })),
    field(t("outline"), h("input", { type: "number", min: 0, max: 10, value: sub.outline, onchange: (e) => patchSettings({ subtitles: { outline: +e.target.value } }) })),
    field(t("outline") + " " + t("color"), h("input", { type: "color", value: sub.outline_color, onchange: (e) => patchSettings({ subtitles: { outline_color: e.target.value } }) })),
    field(t("position"), select([["bottom", t("bottom")], ["middle", t("middle")], ["top", t("top")]], sub.position, (v) => patchSettings({ subtitles: { position: v } }))),
    field("Margin", h("input", { type: "number", min: 0, max: 600, value: sub.margin_v, onchange: (e) => patchSettings({ subtitles: { margin_v: +e.target.value } }) })),
    field(t("box"), h("input", { type: "checkbox", checked: sub.box, onchange: (e) => patchSettings({ subtitles: { box: e.target.checked } }) }))),
  h("div", { class: "km", style: `margin-top:8px;padding:14px;border-radius:8px;background:#333;text-align:center;font-weight:700;font-size:${Math.max(14, sub.font_size / 2)}px;color:${sub.color};-webkit-text-stroke:${sub.outline / 3}px ${sub.outline_color};paint-order:stroke`, text: "សួស្តី! នេះជាអក្សររត់ខ្មែរ" }));
  const assetIn = (kind) => { const i = h("input", { type: "file", accept: kind === "logo" ? "image/*" : "video/*", class: "hidden" });
    i.onchange = async () => { const fd = new FormData(); fd.append("kind", kind); fd.append("file", i.files[0]); await api("POST", `/api/projects/${pid()}/assets`, fd); await reloadProject(); renderMain(); toast(kind + " uploaded"); }; return i; };
  const li = assetIn("logo"), ii = assetIn("intro"), oi = assetIn("outro");
  card.append(h("h3", { text: t("watermark") + " · " + t("intro") + " · " + t("outro") }), h("div", { class: "grid" },
    field(t("watermark"), h("div", { class: "row" }, h("button", { class: "small", text: wm.file ? "✓ " + wm.file : t("upload_logo"), onclick: () => li.click() }), wm.file ? h("button", { class: "small ghost", text: "✕", onclick: () => patchSettings({ watermark: { file: "" } }).then(renderMain) }) : null, li)),
    field(t("position"), select(["top-left", "top-right", "bottom-left", "bottom-right", "center"], wm.position, (v) => patchSettings({ watermark: { position: v } }))),
    field(t("opacity"), h("input", { type: "number", min: 0, max: 1, step: 0.05, value: wm.opacity, onchange: (e) => patchSettings({ watermark: { opacity: +e.target.value } }) })),
    field(t("scale"), h("input", { type: "number", min: 0.03, max: 0.5, step: 0.01, value: wm.scale, onchange: (e) => patchSettings({ watermark: { scale: +e.target.value } }) })),
    field(t("intro"), h("div", { class: "row" }, h("button", { class: "small", text: st.intro ? "✓ " + st.intro : "Upload", onclick: () => ii.click() }), st.intro ? h("button", { class: "small ghost", text: "✕", onclick: () => patchSettings({ intro: "" }).then(renderMain) }) : null, ii)),
    field(t("outro"), h("div", { class: "row" }, h("button", { class: "small", text: st.outro ? "✓ " + st.outro : "Upload", onclick: () => oi.click() }), st.outro ? h("button", { class: "small ghost", text: "✕", onclick: () => patchSettings({ outro: "" }).then(renderMain) }) : null, oi))));
  card.append(h("div", { class: "row", style: "margin-top:16px" },
    h("button", { class: "teal", text: "🎬 " + t("render_mp4"), onclick: () => runJob(p.mode === "dub" ? (stageDone("mix") ? "render_dub" : "dub_from_text") : "recap_render") }),
    h("button", { text: "🎵 " + t("export_audio"), onclick: () => runJob("export_audio") }),
    h("button", { text: "📄 " + t("export_text"), onclick: async () => { await api("POST", `/api/projects/${pid()}/exports/text`); S.exports = await api("GET", `/api/projects/${pid()}/exports`); renderMain(); } })));
  main.append(card);
  const files = h("div", { class: "card" }, h("h2", { text: t("files") }));
  const preview = h("video", { controls: true, class: "hidden", style: "max-width:640px" });
  for (const f of S.exports) {
    files.append(h("div", { class: "row", style: "padding:6px 0;border-top:1px solid var(--line)" },
      h("span", { style: "flex:1;overflow-wrap:anywhere", text: f.name }), h("span", { class: "muted", text: bytes(f.size) }),
      /\.(mp4|mp3|wav)$/.test(f.name) ? h("button", { class: "small ghost", text: "▶", onclick: () => { preview.src = mediaUrl("exports", f.name); preview.classList.remove("hidden"); preview.play(); } }) : null,
      /\.mp4$/.test(f.name) ? cutterButton(mediaUrl("exports", f.name), `${p.name}_${f.name}`) : null,
      h("a", { href: mediaUrl("exports", f.name), download: f.name }, h("button", { class: "small", text: t("download") })),
      h("button", { class: "small ghost danger", text: "✕", onclick: async () => { await api("DELETE", `/api/projects/${pid()}/exports/${encodeURIComponent(f.name)}`); S.exports = await api("GET", `/api/projects/${pid()}/exports`); renderMain(); } })));
  }
  files.append(preview);
  main.append(files);
}

// ------------------------------------------------------------------ jobs panel
async function pollJobs() {
  if (!pid()) { $("#jobs").replaceChildren(); return; }
  let jobs; try { jobs = await fetch(`/api/jobs?project_id=${pid()}`).then((r) => r.json()); } catch (e) { return; }
  if (!Array.isArray(jobs)) return;
  let changed = false;
  for (const j of jobs) {
    const prev = S.lastJobState[j.id];
    if (prev && prev !== j.status && !["running", "queued"].includes(j.status)) changed = true;
    if (prev === "running" && j.status === "running" && j.step !== S.lastJobState[j.id + ":step"]) changed = true;
    S.lastJobState[j.id] = j.status; S.lastJobState[j.id + ":step"] = j.step;
  }
  const age = (j) => Date.now() / 1000 - (j.finished || j.updated || 0);
  const show = jobs.filter((j) => ["running", "queued", "paused"].includes(j.status) || (["failed", "interrupted"].includes(j.status) && age(j) < 180) || age(j) < 15).slice(0, 4);
  const box = $("#jobs"); box.replaceChildren();
  if (show.length) box.append(h("button", { class: "small", style: "align-self:flex-end", text: `${t("jobs")} (${show.length}) ${S.jobsCollapsed ? "▴" : "▾"}`, onclick: () => { S.jobsCollapsed = !S.jobsCollapsed; pollJobs(); } }));
  for (const j of S.jobsCollapsed ? [] : show) {
    const cls = { done: "ok", failed: "bad", paused: "warn", interrupted: "warn", cancelled: "" }[j.status] ?? "";
    box.append(h("div", { class: "job" },
      h("div", { class: "hdr" }, h("b", { text: j.pipeline }), h("span", { class: "badge " + cls, text: j.status }), h("div", { class: "spacer" }),
        j.status === "running" || j.status === "queued" ? h("button", { class: "small", text: t("pause"), onclick: () => api("POST", `/api/jobs/${j.id}/pause`).then(pollJobs) }) : null,
        ["paused", "interrupted", "failed"].includes(j.status) ? h("button", { class: "small", text: t("resume"), onclick: () => api("POST", `/api/jobs/${j.id}/resume`).then(pollJobs) }) : null,
        ["running", "queued", "paused", "interrupted", "failed"].includes(j.status) ? h("button", { class: "small danger", text: "✕", title: t("cancel"), onclick: () => api("POST", `/api/jobs/${j.id}/cancel`).then(pollJobs) }) : null),
      h("div", { class: "bar", style: "margin-top:6px" }, h("div", { style: `width:${(j.progress * 100).toFixed(1)}%` })),
      h("div", { class: "msg", text: `${(j.progress * 100).toFixed(0)}% · ${j.step || ""} · ${j.error || j.message || ""}` }),
      j.warnings?.length ? h("details", {}, h("summary", { text: `${t("warnings")} (${j.warnings.length})` }), h("pre", { text: j.warnings.join("\n") })) : null,
      h("details", {}, h("summary", { text: t("log") }), h("pre", { text: (j.log || []).slice(-30).map((l) => l.msg).join("\n") }))));
  }
  if (changed) {
    await reloadProject();
    if (!document.activeElement || !["TEXTAREA", "INPUT"].includes(document.activeElement.tagName) || !Object.keys(S.dirty).length) renderMain();
  }
}

// ------------------------------------------------------------------ settings modal
async function openSettings() {
  S.system = await api("GET", "/api/system");
  const sv = S.system.settings, vals = { ...sv.values };
  const keyIn = (k) => h("input", { type: "password", autocomplete: "off", placeholder: sv.keys[k] ? "•••••• " + t("configured") : t("missing"), oninput: (e) => (vals[k] = e.target.value) });
  const txt = (k) => h("input", { value: sv.values[k] || "", placeholder: sv.defaults[k] || "", oninput: (e) => (vals[k] = e.target.value) });
  const ks = ["GEMINI_API_KEY", "GROQ_API_KEY", "AZURE_SPEECH_KEY"];
  const keyInputs = Object.fromEntries(ks.map((k) => [k, keyIn(k)]));
  const modelsList = h("div", { class: "muted", style: "font-size:12px" });
  const m = S.system.models;
  const voiceText = h("input", { class: "km", style: "width:100%", value: "សួស្តី! ខ្ញុំជាអ្នកនិទានរឿងខ្មែរ។" });
  let voice = "km-KH-PisethNeural", prov = "";
  const box = modal(h("h2", { text: t("settings") }),
    h("h3", { text: t("api_keys") }),
    h("div", { class: "grid" }, ks.map((k) => field(`${k} ${sv.keys[k] ? "✓" : "✗"}`, keyInputs[k])),
      field("AZURE_SPEECH_REGION", txt("AZURE_SPEECH_REGION")), field("GEMINI_MODEL", txt("GEMINI_MODEL")), field("GEMINI_VISION_MODEL", txt("GEMINI_VISION_MODEL"))),
    h("div", { class: "row", style: "margin-top:6px" }, h("button", { class: "small", disabled: !sv.keys.GEMINI_API_KEY, text: "List Gemini models", onclick: async () => { const r = await api("GET", "/api/gemini/models"); modelsList.textContent = r.models.join(", "); } }), modelsList),
    h("h3", { text: "Defaults & performance" }),
    h("div", { class: "grid" },
      field("ASR_ENGINE", select([["", "sensevoice"], ["sensevoice", "sensevoice"], ["whisper", "whisper"], ["groq", "groq"]], sv.values.ASR_ENGINE, (v) => (vals.ASR_ENGINE = v))),
      field("TTS_PROVIDER", select([["", "edge"], ...S.system.tts_providers.map((x) => [x.id, x.name])], sv.values.TTS_PROVIDER, (v) => (vals.TTS_PROVIDER = v))),
      field("MAX_CONCURRENT_JOBS (restart)", txt("MAX_CONCURRENT_JOBS")), field("TTS_WORKERS", txt("TTS_WORKERS")), field("TRANSLATE_WORKERS", txt("TRANSLATE_WORKERS")), field("MAX_ATEMPO", txt("MAX_ATEMPO"))),
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:12px" }, h("button", { text: t("close"), onclick: () => box.remove() }),
      h("button", { class: "primary", text: t("save"), onclick: async () => {
        for (const k of ks) if (!vals[k]) delete vals[k];
        await api("PUT", "/api/settings", vals); S.system = await api("GET", "/api/system"); box.remove(); toast(t("saved")); renderMain();
      } })),
    h("h3", { text: t("test_voice") }),
    h("div", { class: "row" }, voiceText),
    h("div", { class: "row", style: "margin-top:6px" }, select(voiceOptions(), voice, (v) => (voice = v)), select([["", "default"], ...S.system.tts_providers.map((x) => [x.id, x.name])], "", (v) => (prov = v)),
      h("button", { class: "small", text: "▶ " + t("test_voice"), onclick: () => previewVoice(voice, voiceText.value, prov) })),
    h("h3", { text: t("models") }),
    kv("FFmpeg", S.system.ffmpeg || "NOT FOUND", "Video encoder", S.system.encoder, "Silero VAD", m.silero_vad ? "✓" : "✗ missing",
      "SenseVoice", m.sensevoice ? "✓" : "✗ missing", "Whisper", m.whisper || "✗ missing", "Speaker ID (CAM++)", m.speaker_embedding ? "✓" : "✗ missing",
      "Voice removal", Object.entries(m.separation || {}).map(([k, v]) => `${k} ${v ? "✓" : "✗"}`).join("  "), "Groq", m.groq ? "✓ key set" : "no key"),
    h("h3", { text: t("costs") }),
    h("div", { class: "note" }, Object.entries(S.system.costs).map(([k, v]) => h("div", { style: "margin-bottom:4px" }, h("b", { text: k + ": " }), v)),
      h("div", { text: "Keys are kept in data/secrets.env on the server (never sent back to the browser)." })),
    h("p", { class: "note", text: S.system.tts_providers.map((p) => `${p.name}: ${p.note}`).join("  ·  ") }));
  void box;
}

boot();
