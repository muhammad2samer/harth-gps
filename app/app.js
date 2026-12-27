"use strict";
const $ = (id) => document.getElementById(id);
const DONUM = 2500; // Iraqi donum, m2
// Present only inside the Android app: records GPS with the screen off.
const native = window.HarthNative || null;
const KEY = { current: "harth-current", history: "harth-history" };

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
// Phone screens pack 2-3 dots per pixel: load pictures one level deeper at half size.
const SHARP = devicePixelRatio > 1.2 ? 1 : 0;
map.createPane("names").style.zIndex = 250;
function mapLayer(service, deepest, extra) {
  return L.tileLayer(ESRI + service + "/MapServer/tile/{z}/{y}/{x}", {
    tileSize: 256 >> SHARP, zoomOffset: SHARP, maxNativeZoom: deepest - SHARP, maxZoom: 20, crossOrigin: true,
    updateWhenZooming: false, keepBuffer: 1, ...extra, // few requests: field internet is slow
  }).addTo(map);
}
const photo = mapLayer("World_Imagery", 17, { className: "photo", attribution: "Esri, Maxar, Earthstar Geographics" });
mapLayer("Reference/World_Boundaries_and_Places", 14, { pane: "names" });

// Level 17 exists everywhere, 18 almost, 19 in places: ask once what this spot has.
let detailAt = null;
async function findDetail(lat, lon) {
  if (detailAt && map.distance(detailAt, [lat, lon]) < 3000) return;
  detailAt = [lat, lon];
  for (const level of [19, 18]) {
    const { x, y } = map.project([lat, lon], level).divideBy(256).floor();
    try {
      const url = `${ESRI}World_Imagery/MapServer/tilemap/${level}/${y - 1}/${x - 1}/3/3`;
      const answer = await (await fetch(url, { signal: AbortSignal.timeout(8000) })).json();
      if (!answer.data || answer.data.includes(0)) continue;
    } catch {
      detailAt = null; // no internet: try again with a later position
      return;
    }
    if (photo.options.maxNativeZoom !== level - SHARP) {
      photo.options.maxNativeZoom = level - SHARP;
      photo.redraw();
    }
    return;
  }
}
new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($("map"));

const shape = L.polygon([], { stroke: false, color: "#ffd21f", weight: 4, fillColor: "#ffd21f", fillOpacity: 0.22, interactive: false }).addTo(map);
const track = L.polyline([], { color: "#ffd21f", weight: 4, interactive: false }).addTo(map); // the path driven
const missing = L.polyline([], { color: "#fff", weight: 2.5, dashArray: "4 9", interactive: false }).addTo(map); // still to drive
const startDot = L.circleMarker([0, 0], { radius: 7, color: "#23190f", weight: 3, fillColor: "#ffd21f", fillOpacity: 1, interactive: false });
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
  else map.flyTo([here.lat, here.lon], zoom, { duration: arrived ? 1 : 2 });
  arrived = true;
  if (here.accuracy <= 3000) findDetail(here.lat, here.lon);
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
  if (job.done) {
    showOutline(job.ring);
    return;
  }
  const path = t.points.map((p) => t.unproject(p[0], p[1]));
  if (path.length && t.position) path.push(t.unproject(t.position[0], t.position[1]));
  shape.setStyle({ stroke: false }).setLatLngs(job.ring);
  track.setLatLngs(path);
  missing.setLatLngs(path.length > 2 && !job.closed ? [path[path.length - 1], path[0]] : []);
  if (path.length) startDot.setLatLng(path[0]).addTo(map);
}
/** The finished plot: one clean outline, nothing else. */
function showOutline(ring) {
  clearDrawing();
  shape.setStyle({ stroke: true }).setLatLngs(ring);
}
function clearDrawing() {
  shape.setLatLngs([]);
  track.setLatLngs([]);
  missing.setLatLngs([]);
  startDot.remove();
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
  if (result === "fast") gps("bad", "قفزة بالـ GPS، ما أحسبها");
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
$("start").onclick = () => {
  if (!window.isSecureContext || (denied && !native)) { watchLocation(); return; }
  if (native) {
    native.clear();
    if (!startRecording()) return;
  }
  openJob({ tracker: new FieldTracker(), activeMs: 0, startedAt: Date.now(), demo: false });
  resume();
};
$("demo").onclick = () => {
  openJob({ tracker: new FieldTracker(), activeMs: 0, startedAt: Date.now(), demo: true });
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
  job = { seq: 0, running: false, since: 0, land: 0, ring: [], closed: false, done: false, gapsShown: data.tracker.gaps, ...data };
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
  $("pause").textContent = "كمّل";
  persist();
  refresh(true);
  if (native && !job.demo) watchLocation();
}
$("pause").onclick = () => {
  if (job.running) pause();
  else if (!native || job.demo || startRecording()) resume();
};

$("finish").onclick = async () => {
  if (!(await ask("خلصت حدود القطعة؟", "إي، خلصت"))) return;
  pause();
  job.tracker.finish();
  job.done = true;
  refresh(true);
  const open = !job.closed && job.land > 0 ? "الحدود ما انسدت، فسديتها بخط مستقيم من آخر نقطة للبداية. " : "";
  message(open || null);
  if (!job.demo && !job.land) { // too short to enclose anything
    localStorage.removeItem(KEY.current);
    message("المشي قليل وما طلعت مساحة. افتر على حدود القطعة كلها.");
  } else if (!job.demo) {
    const ring = job.ring.map((p) => [Number(p[0].toFixed(7)), Number(p[1].toFixed(7))]);
    const item = { at: job.startedAt, land: Math.round(job.land), distance: Math.round(job.tracker.distance), ms: job.activeMs, ring };
    // The unfinished copy is dropped only once the result is safely stored.
    if (save(KEY.history, [item, ...(load(KEY.history) || [])])) {
      localStorage.removeItem(KEY.current);
      message(open + "انحفظت القطعة، تلكاها بـ «قطعي».");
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
      message("الموبايل وقّف الحساب. اضغط «كمّل»، وخلي بطارية التطبيق «غير مقيدة» من الإعدادات.");
      return;
    }
  }
  if (!native && !job.demo && Date.now() - heardAt > 15000) watchLocation();
  if (!job.demo && Date.now() - lastFixAt > 12000) gps("bad", "ماكو إشارة GPS");
  const n = job.tracker.gaps;
  if (n !== job.gapsShown) {
    job.gapsShown = n;
    message(`الإشارة انقطعت ${n === 1 ? "مرة" : n + " مرات"}، ووصلت مكان الانقطاع بخط مستقيم.${native ? "" : " خلي الشاشة مفتوحة."}`, 15);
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
    const field = job.tracker.field();
    job.land = field.area;
    job.ring = field.ring;
    if (field.closed && !job.closed && job.running) message("انسدت الحدود. إذا كملت القطعة اضغط «خلصت».", 15);
    job.closed = field.closed;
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
  $("dist").textContent = Math.round(distance).toLocaleString("en-US");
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
      if (!(await ask("تحذف هذه القطعة؟ ما يرجع بعدين.", "إي، احذفها"))) return;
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
  showOutline(it.ring || it.rings);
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
    // Answer from the tap itself: the dialog's "close" event never comes if the
    // screen is switched off right after it.
    const answer = (value) => () => { resolve(value); d.close(); };
    $("yes").onclick = answer(true);
    $("no").onclick = answer(false);
    d.oncancel = answer(false); // back button
    d.showModal();
  });
}

// One lap round a pretend 50 x 100 m plot (2 donum) at 20x speed.
function startDemo() {
  const t = job.tracker;
  if (!job.path) {
    job.path = [];
    for (let d = 0; d <= 300; d += 2) {
      job.path.push(d <= 50 ? [d, 0] : d <= 150 ? [50, d - 50] : d <= 200 ? [200 - d, 100] : [0, 300 - d]);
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
    for (let i = 0; i < 2 && job.step < job.path.length; i++, job.step++) {
      here = job.at(job.path[job.step]);
      t.addFix({ ...here, speed: 2, time: job.step * 1000 });
    }
    showHere();
    refresh(false);
    if (job.step >= job.path.length) {
      pause();
      $("pause").disabled = true;
      message("خلصت التجربة. مساحة القطعة الوهمية 2 دونم بالضبط، قارنها بالرقم جوه.");
    }
  }, 100);
}

/* ---------- start-up ---------- */
setFollow(true);
watchLocation();
const unfinished = load(KEY.current);
if (unfinished && unfinished.tracker && (unfinished.tracker.origin || unfinished.recorder)) {
  const rec = native && unfinished.recorder;
  openJob({ tracker: FieldTracker.fromJSON(unfinished.tracker), activeMs: unfinished.activeMs, startedAt: unfinished.startedAt, demo: false, seq: rec ? rec.seq : 0 });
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
    $("pause").textContent = "كمّل";
    message("هذه قطعة ما خلصت من المرة السابقة. اضغط «كمّل» أو «خلصت».");
    fitShape();
  }
} else if (native && native.recording()) native.stop();
if (native) $("keepOpen").textContent = "تكدر تطفي الشاشة أو تفتح برنامج ثاني، والحساب يستمر. حتى ما يوقفه الموبايل، خلي بطارية التطبيق «غير مقيدة» ولا تشغل وضع توفير الطاقة.";
if (!native && "serviceWorker" in navigator && window.isSecureContext && location.protocol !== "file:") navigator.serviceWorker.register("sw.js").catch(() => {});
