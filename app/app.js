"use strict";
const $ = (id) => document.getElementById(id);
const DONUM = 2500; // Iraqi donum, m2
// Present only inside the Android app: records GPS with the screen off.
const native = window.HarthNative || null;
const KEY = { width: "harth-width", current: "harth-current", history: "harth-history" };

function load(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
const donum = (m2) => (m2 / DONUM).toFixed(2);

let job = null; // {tracker, running, activeMs, since, startedAt, demo, land, done}
let here = null; // latest position {lat, lon, accuracy}, real or demo
let demoTimer = null, ticker = null, wakeLock = null;
let lastFixAt = 0, lastSave = 0, nextArea = 0;

/* ---------- map ---------- */
const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
const map = L.map("map", { zoomControl: false, preferCanvas: true, minZoom: 1, maxZoom: 20, worldCopyJump: true })
  .setView([25, 44], innerWidth < 700 ? 1 : 2);
// Rural imagery is often missing above level 17, so closer zooms enlarge that level.
L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", {
  maxNativeZoom: 17, maxZoom: 20, crossOrigin: true, attribution: "Esri, Maxar, Earthstar Geographics",
}).addTo(map);
L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
  maxNativeZoom: 17, maxZoom: 20, crossOrigin: true,
}).addTo(map);
new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($("map"));

const shape = L.polygon([], { color: "#ffd21f", weight: 3, fillColor: "#ff8a00", fillOpacity: 0.45, interactive: false }).addTo(map);
const track = L.polyline([], { color: "#fff", weight: 1.5, opacity: 0.8, interactive: false }).addTo(map);
const halo = L.circle([0, 0], { radius: 0, stroke: false, fillColor: "#2467c9", fillOpacity: 0.2, interactive: false });
const marker = L.circleMarker([0, 0], { radius: 10, color: "#fff", weight: 4, fillColor: "#2467c9", fillOpacity: 1, interactive: false });

let follow = true, arrived = false, flying = false;
function setFollow(on) {
  follow = on;
  $("locate").classList.toggle("on", on);
}
map.on("dragstart", () => setFollow(false));

function flyHere() {
  if (!here) return;
  const zoom = here.accuracy > 3000 ? 11 : here.accuracy > 300 ? 14 : 18;
  flying = true;
  const done = () => { flying = false; };
  map.once("moveend", done);
  setTimeout(done, 6000);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) map.setView([here.lat, here.lon], zoom, { animate: false });
  else map.flyTo([here.lat, here.lon], zoom, { duration: arrived ? 1 : 3 });
  arrived = true;
}
$("locate").onclick = () => {
  setFollow(true);
  if (here) flyHere();
  else {
    if (native && denied) native.openSettings(); // Android stops asking after two refusals
    watchLocation(); // asks again if permission was refused before
  }
};

function showHere() {
  const at = [here.lat, here.lon];
  halo.setLatLng(at).setRadius(here.accuracy).addTo(map);
  marker.setLatLng(at).addTo(map).bringToFront();
  if (!follow || flying) return;
  if (!arrived) flyHere();
  else map.setView(at, map.getZoom(), { animate: true });
}

function drawJob() {
  const t = job.tracker;
  shape.setLatLngs(job.rings);
  track.setLatLngs(t.lines.map((line) => line.map((p) => t.unproject(p[0], p[1]))));
}
function clearDrawing() {
  shape.setLatLngs([]);
  track.setLatLngs([]);
}
function fitShape() {
  const b = shape.getBounds();
  if (!b.isValid()) return;
  setFollow(false);
  arrived = true;
  map.fitBounds(b, { padding: [30, 30], maxZoom: 19, animate: false });
}

/* ---------- location ---------- */
let watchId = null, heardAt = 0; // heardAt: last position of any quality, or last restart
function watchLocation() {
  if (!("geolocation" in navigator) || !window.isSecureContext) {
    gps("bad", "الموقع ما يشتغل");
    message("الـ GPS يحتاج تفتح البرنامج من رابط يبدأ بـ https.");
    return;
  }
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  gps("", "أدور على موقعك");
  heardAt = Date.now();
  watchId = navigator.geolocation.watchPosition(onPosition, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

let denied = false;
function onPosition(pos) {
  if (job && (job.demo || (native && job.running))) return;
  const c = pos.coords;
  heardAt = Date.now();
  if (denied) { denied = false; message(null); }
  const fix = { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, speed: c.speed, time: pos.timestamp };
  const result = job && job.running ? job.tracker.addFix(fix) : null;
  if (c.accuracy <= 20) lastFixAt = Date.now();
  showFix(fix, result);
}
function showFix(fix, result) {
  here = fix;
  showHere();
  const metres = Math.round(fix.accuracy);
  if (result === "fast") gps("bad", "سرعة عالية، ما أحسبها حراثة");
  else if (fix.accuracy > 20) gps("bad", `الإشارة ضعيفة (${metres.toLocaleString("en-US")} م)`);
  else gps("good", `الموقع مضبوط (${metres} م)`);
}

/** Android: adds every fix recorded since the last look, including hours with the screen off. */
function takeRecorded() {
  let fix = null, result = null;
  for (;;) {
    const list = JSON.parse(native.fixes(job.seq));
    if (!list.length) break;
    job.seq += list.length;
    for (const [lat, lon, accuracy, speed, time] of list) {
      fix = { lat, lon, accuracy, speed, time };
      result = job.tracker.addFix(fix);
      if (accuracy <= 20) lastFixAt = time;
    }
  }
  if (fix) showFix(fix, result);
  return fix;
}
function onGpsError(err) {
  if (job && (job.demo || (native && job.running))) return;
  if (err.code === 1) {
    if (job && job.running) pause();
    denied = true;
    gps("bad", "الموقع مقفول");
    message(native ? "اسمح للتطبيق يستعمل موقعك «الدقيق»، وبعدين اضغط زر الموقع." : "اسمح للبرنامج يستعمل موقعك من إعدادات المتصفح، وبعدين اضغط زر الموقع.");
  } else gps("bad", "ماكو إشارة GPS");
}
function gps(kind, text) {
  $("dot").className = kind;
  $("gps").textContent = text;
}
let messageTimer = null;
function message(text, seconds) { // seconds: hide by itself, so it does not cover the map
  clearTimeout(messageTimer);
  if (seconds) messageTimer = setTimeout(() => message(null), seconds * 1000);
  $("msg").hidden = !text;
  $("msg").textContent = text || "";
}

/* ---------- setup ---------- */
function readWidth() {
  const text = $("width").value.trim()
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[٫,،]/g, ".");
  const w = Number(text);
  return text && w >= 0.5 && w <= 20 ? Math.round(w * 100) / 100 : null;
}
function bump(by) {
  const w = Math.min(20, Math.max(0.5, (readWidth() ?? 2.5) + by));
  $("width").value = String(Math.round(w * 10) / 10);
}
$("wider").onclick = () => bump(0.1);
$("narrower").onclick = () => bump(-0.1);

$("start").onclick = () => {
  const w = readWidth();
  if (!w) { message("اكتب عرض الشغل بالمتر، من 0.5 إلى 20."); $("width").focus(); return; }
  if (!window.isSecureContext || (denied && !native)) { watchLocation(); return; }
  save(KEY.width, w);
  if (native) {
    native.clear();
    if (!startRecording()) return;
  }
  openJob({ tracker: new PlowTracker(w), activeMs: 0, startedAt: Date.now(), demo: false });
  resume();
};
$("demo").onclick = () => {
  openJob({ tracker: new PlowTracker(readWidth() || 2.5), activeMs: 0, startedAt: Date.now(), demo: true });
  resume();
};

function startRecording() {
  const answer = native.start();
  if (answer === "ok") return true;
  message(answer === "gps" ? "شغّل الموقع (GPS) بالموبايل، وبعدين اضغط الزر مرة ثانية."
    : answer === "permission" ? "اسمح للتطبيق يستعمل موقعك «الدقيق»، وبعدين اضغط الزر مرة ثانية."
    : "ما بدا الحساب. اضغط الزر مرة ثانية.");
  return false;
}

/* ---------- working ---------- */
function openJob(data) {
  job = { seq: 0, running: false, since: 0, land: 0, rings: [], done: false, gapsShown: data.tracker.gaps, ...data };
  nextArea = 0;
  $("setup").hidden = true;
  $("work").hidden = false;
  $("actions").hidden = false;
  $("back").hidden = true;
  $("pause").disabled = false;
  message(null);
  refresh(true);
}

function resume(since = Date.now()) {
  job.running = true;
  job.since = since;
  lastFixAt = Date.now();
  $("pause").textContent = "وقف مؤقت";
  message(null);
  setFollow(true);
  if (job.demo) startDemo();
  else {
    if (native) {
      if (watchId !== null) navigator.geolocation.clearWatch(watchId);
      watchId = null;
    } else {
      watchLocation();
      keepScreenOn();
    }
    if (here) flyHere();
  }
  clearInterval(ticker);
  ticker = setInterval(tick, 1000);
  tick();
}

function pause() {
  if (!job.running) return;
  if (native && !job.demo) {
    native.stop();
    takeRecorded();
  }
  job.running = false;
  job.activeMs += Date.now() - job.since;
  job.tracker.breakLine();
  clearInterval(demoTimer);
  clearInterval(ticker);
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
  $("pause").textContent = "كمّل الحراثة";
  persist();
  refresh(true);
  if (native && !job.demo) watchLocation();
}
$("pause").onclick = () => {
  if (job.running) pause();
  else if (!native || job.demo || startRecording()) resume();
};

$("finish").onclick = async () => {
  if (!(await ask("خلصت الحراثة؟", "إي، خلصت"))) return;
  pause();
  job.done = true;
  refresh(true);
  message(null);
  if (!job.demo && !job.tracker.distance) localStorage.removeItem(KEY.current); // nothing was ploughed
  else if (!job.demo) {
    const rings = job.rings.map((r) => r.map((p) => [Number(p[0].toFixed(6)), Number(p[1].toFixed(6))]));
    const item = { at: job.startedAt, land: Math.round(job.land), distance: Math.round(job.tracker.distance), ms: job.activeMs, width: job.tracker.width, rings };
    // The unfinished copy is dropped only once the result is safely stored.
    if (save(KEY.history, [item, ...(load(KEY.history) || [])])) {
      localStorage.removeItem(KEY.current);
      message("انحفظ الشغل، تلكاه بـ «أشغالي».");
    } else message("ما كدرت أحفظ النتيجة بالموبايل. اكتبها عندك قبل ما ترجع.");
  }
  $("actions").hidden = true;
  $("back").hidden = false;
  fitShape();
};
$("back").onclick = () => {
  const wasDemo = job && job.demo;
  job = null;
  clearDrawing();
  message(null);
  $("work").hidden = true;
  $("setup").hidden = false;
  if (native) watchLocation();
  if (wasDemo) { here = null; marker.remove(); halo.remove(); }
  setFollow(true);
  if (here) flyHere();
  else { arrived = false; watchLocation(); }
};

function tick() {
  if (!job || !job.running) return;
  // A location watch can go silent for good; start a new one rather than lose the job.
  if (native && !job.demo) {
    takeRecorded();
    if (!native.recording()) { // the phone stopped it
      pause();
      message("الموبايل وقّف الحساب. اضغط «كمّل الحراثة»، وخلي بطارية التطبيق «غير مقيدة» من الإعدادات.");
      return;
    }
  }
  if (!native && !job.demo && Date.now() - heardAt > 15000) watchLocation();
  if (!job.demo && Date.now() - lastFixAt > 12000) gps("bad", "ماكو إشارة GPS");
  const n = job.tracker.gaps;
  if (n !== job.gapsShown) {
    job.gapsShown = n;
    message(`الإشارة انقطعت ${n === 1 ? "مرة" : n + " مرات"}، والمشي وقت الانقطاع ما انحسب.${native ? "" : " خلي الشاشة مفتوحة."}`, 15);
  }
  if (Date.now() - lastSave > 5000) persist();
  refresh(false);
}

function persist() {
  if (!job || job.demo || job.done) return;
  lastSave = Date.now();
  const activeMs = job.activeMs + (job.running ? Date.now() - job.since : 0);
  const recorder = native && { seq: job.seq, running: job.running, since: job.since, before: job.activeMs };
  if (!save(KEY.current, { tracker: job.tracker, activeMs, startedAt: job.startedAt, recorder })) {
    message("ذاكرة المتصفح ممتلئة. لا تسد البرنامج قبل ما تخلص.");
  }
}

function refresh(force) {
  const now = performance.now();
  if (force || now >= nextArea) {
    const land = job.tracker.land();
    job.land = land.area;
    job.rings = land.rings;
    drawJob();
    const took = performance.now() - now;
    nextArea = performance.now() + Math.max(job.demo ? 150 : 900, took * 20); // spare the battery on big fields
  }
  showFacts(job.land, job.tracker.distance, job.activeMs + (job.running ? Date.now() - job.since : 0), job.tracker.speed);
}
function showFacts(land, distance, ms, speed) {
  const min = Math.floor(ms / 60000);
  $("area").textContent = donum(land);
  $("m2").textContent = Math.round(land).toLocaleString("en-US");
  $("dist").textContent = (distance / 1000).toFixed(2);
  $("time").textContent = Math.floor(min / 60) + ":" + String(min % 60).padStart(2, "0");
  $("speed").textContent = (speed * 3.6).toFixed(1);
}

/* ---------- history ---------- */
$("openHistory").onclick = () => { listHistory(); $("history").showModal(); };
$("openHelp").onclick = () => $("help").showModal();
document.querySelectorAll("[data-close]").forEach((b) => { b.onclick = () => b.closest("dialog").close(); });

function listHistory() {
  const items = load(KEY.history) || [];
  $("none").hidden = items.length > 0;
  $("list").replaceChildren(...items.map((it) => {
    const li = document.createElement("li");
    const show = document.createElement("button");
    show.className = "show";
    const area = document.createElement("b");
    area.textContent = donum(it.land) + " دونم";
    const date = document.createElement("span");
    date.textContent = new Date(it.at).toLocaleDateString("ar-IQ-u-nu-latn", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    show.append(area, date);
    show.onclick = () => { $("history").close(); showOld(it); };
    const del = document.createElement("button");
    del.className = "del";
    del.textContent = "حذف";
    del.onclick = async () => {
      if (!(await ask("تحذف هذا الشغل؟ ما يرجع بعدين.", "إي، احذفه"))) return;
      save(KEY.history, (load(KEY.history) || []).filter((x) => x.at !== it.at));
      listHistory();
    };
    li.append(show, del);
    return li;
  }));
}
function showOld(it) {
  $("setup").hidden = true;
  $("work").hidden = false;
  $("actions").hidden = true;
  $("back").hidden = false;
  showFacts(it.land, it.distance, it.ms, it.ms ? it.distance / (it.ms / 1000) : 0);
  shape.setLatLngs(it.rings);
  map.invalidateSize({ pan: false });
  fitShape();
}

/* ---------- screen, dialogs, demo ---------- */
async function keepScreenOn() {
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (job && job.running && !job.demo) wakeLock = lock;
    else lock.release();
  } catch {
    if (job && job.running && document.visibilityState === "visible") {
      message("ما كدرت أخلي الشاشة مفتوحة. طفّي القفل التلقائي من إعدادات الموبايل.", 10);
    }
  }
}
document.addEventListener("visibilitychange", () => {
  if (!job) return;
  if (document.visibilityState === "hidden") persist();
  else if (native) tick(); // catch up with what was recorded meanwhile
  else if (job.running && !job.demo) keepScreenOn(); // the browser drops the lock when hidden
});
addEventListener("pagehide", persist);

function ask(text, yes) {
  const d = $("ask");
  $("askText").textContent = text;
  $("yes").textContent = yes;
  return new Promise((resolve) => {
    d.returnValue = "";
    $("yes").onclick = () => d.close("yes");
    $("no").onclick = () => d.close("");
    d.onclose = () => resolve(d.returnValue === "yes");
    d.showModal();
  });
}

// A pretend 50 x 100 m field (2 donum) beside the user, ploughed at 40x speed.
function startDemo() {
  const t = job.tracker, w = t.width;
  if (!job.path) {
    job.path = [];
    const n = Math.max(1, Math.ceil((50 - w) / w - 1e-9) + 1);
    for (let i = 0; i < n; i++) {
      const x = Math.min(w / 2 + i * w, 50 - w / 2);
      for (let y = 0; y <= 100; y += 2) job.path.push([x, i % 2 ? 100 - y : y]);
    }
    job.step = 0;
    job.from = here && here.accuracy < 3000 ? here : { lat: 33.05, lon: 44.35 };
    const perLon = 111320 * Math.cos((job.from.lat * Math.PI) / 180);
    job.at = ([x, y]) => ({ lat: job.from.lat + y / 111000, lon: job.from.lon + x / perLon, accuracy: 3 });
    here = job.at(job.path[0]);
    map.setView([here.lat, here.lon], 18, { animate: false });
    arrived = true;
  }
  gps("good", "تجربة: حركة وهمية مسرّعة");
  clearInterval(demoTimer);
  demoTimer = setInterval(() => {
    for (let i = 0; i < 4 && job.step < job.path.length; i++, job.step++) {
      here = job.at(job.path[job.step]);
      t.addFix({ ...here, speed: 2, time: job.step * 1000 });
    }
    showHere();
    refresh(false);
    if (job.step >= job.path.length) {
      pause();
      $("pause").disabled = true;
      message("خلصت التجربة. مساحة الحقل الوهمي 2 دونم بالضبط، قارنها بالرقم جوه.");
    }
  }, 100);
}

/* ---------- start-up ---------- */
$("width").value = load(KEY.width) || "";
setFollow(true);
watchLocation();
const unfinished = load(KEY.current);
if (unfinished && unfinished.tracker && (unfinished.tracker.origin || unfinished.recorder)) {
  const rec = native && unfinished.recorder;
  openJob({ tracker: PlowTracker.fromJSON(unfinished.tracker), activeMs: unfinished.activeMs, startedAt: unfinished.startedAt, demo: false, seq: rec ? rec.seq : 0 });
  if (rec && rec.running) {
    job.activeMs = rec.before;
    const last = takeRecorded();
    if (native.recording()) resume(rec.since); // the app was closed but the recorder kept going
    else {
      job.activeMs = last ? rec.before + Math.max(0, last.time - rec.since) : unfinished.activeMs;
      job.tracker.breakLine();
      persist();
      refresh(true);
    }
  }
  if (!job.running) {
    $("pause").textContent = "كمّل الحراثة";
    message("هذا شغل ما خلص من المرة السابقة. اضغط «كمّل الحراثة» أو «خلصت».");
    fitShape();
  }
} else if (native && native.recording()) native.stop();
if (native) $("keepOpen").textContent = "تكدر تطفي الشاشة أو تفتح برنامج ثاني، والحساب يستمر. حتى ما يوقفه الموبايل، خلي بطارية التطبيق «غير مقيدة» ولا تشغل وضع توفير الطاقة.";
if (!native && "serviceWorker" in navigator && window.isSecureContext && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});
