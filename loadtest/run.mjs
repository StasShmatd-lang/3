// Load test for Фото-охота: a whole hall of guests joins from the QR, shoots
// photos (with a peak where many upload at the same second), the hall screen
// and the host panel poll, the screen curates. Then consistency checks and
// cleanup (the test hunt is deleted). No dependencies: Node 20+ fetch.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";

const BASE = (process.env.BASE_URL || "").replace(/\/$/, "");
const MODE = process.env.MODE || "prod";
const GUESTS = Number(process.env.GUESTS || 250);
const PHOTOS = Number(process.env.PHOTOS || 2);
const PEAK = Number(process.env.PEAK || 150);
const GUEST_POLL_MS = Number(process.env.GUEST_POLL_MS || 8000);
const SCREEN_POLL_MS = 2000;
const HOST_POLL_MS = 4000;
const JOIN_SPREAD_MS = 20_000;
const PEAK_AT_MS = 40_000;
const UPLOAD_END_MS = 120_000;
const CHECKS_AT_MS = 130_000;
const END_MS = 160_000;
const MAX_GUESTS_LIMIT = 250;

if (!BASE) throw new Error("BASE_URL is required");

const PHOTOS_DATA = readdirSync("loadtest/photos")
  .filter((f) => f.endsWith(".jpg"))
  .sort()
  .map((f) => "data:image/jpeg;base64," + readFileSync(`loadtest/photos/${f}`).toString("base64"));
const BAD_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const t0 = Date.now();
const now = () => Date.now() - t0;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const sleepUntil = (t) => sleep(t - now());
const rand = (a, b) => a + Math.random() * (b - a);

/* ---------- stats ---------- */
const stats = new Map();
const errorsTimeline = [];
const checks = [];
function rec(name, ms, ok, errKey, bytes) {
  let s = stats.get(name);
  if (!s) stats.set(name, (s = { n: 0, ok: 0, lat: [], errs: new Map(), bytes: 0, maxBytes: 0 }));
  s.n++;
  s.lat.push(ms);
  s.bytes += bytes;
  s.maxBytes = Math.max(s.maxBytes, bytes);
  if (ok) s.ok++;
  else {
    s.errs.set(errKey, (s.errs.get(errKey) || 0) + 1);
    if (errorsTimeline.length < 400) errorsTimeline.push({ t: Math.round(now() / 1000), name, err: errKey });
  }
}
function check(name, pass, detail = "") {
  checks.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} ${detail}`);
}
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function call(name, path, { body, token, method, record = true } = {}) {
  const started = performance.now();
  let status = 0;
  let text = "";
  let headers = new Headers();
  try {
    const res = await fetch(BASE + path, {
      method: method ?? (body !== undefined ? "POST" : "GET"),
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    headers = res.headers;
    text = await res.text();
  } catch (e) {
    status = -1;
    text = String(e?.cause?.code || e?.name || e);
  }
  const ms = performance.now() - started;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    /* not json */
  }
  const ok = status >= 200 && status < 300;
  if (record) rec(name, ms, ok, ok ? "" : `${status} ${data?.error ?? text.slice(0, 80)}`, text.length);
  return { ok, status, data, ms, headers, text };
}

async function fetchImage(name, url) {
  const started = performance.now();
  try {
    const res = await fetch(BASE + url, { signal: AbortSignal.timeout(30_000) });
    const buf = await res.arrayBuffer();
    const ms = performance.now() - started;
    rec(name, ms, res.ok, res.ok ? "" : `${res.status}`, buf.byteLength);
    return { ok: res.ok, cache: res.headers.get("x-vercel-cache") || "", bytes: buf.byteLength };
  } catch (e) {
    rec(name, performance.now() - started, false, `-1 ${e?.cause?.code || e?.name}`, 0);
    return { ok: false, cache: "", bytes: 0 };
  }
}

/* ---------- scenario ---------- */
const missionsText = [
  "Селфи с коллегой из другого отдела",
  "Найди что-то зелёное",
  "Самая смешная поза",
  "Кадр с логотипом",
  "Фото «мы уже легенды»",
];
const created = await call("create", "/api/events", {
  body: { title: `Нагрузочный тест Claude (${MODE})`, missions: missionsText.map((text) => ({ text })) },
});
if (!created.ok) {
  console.error("create failed", created.status, created.text.slice(0, 300));
  process.exit(1);
}
const { eventId, hostToken, screenToken } = created.data;
const missions = created.data.state.missions;
console.log("event", eventId);

let joinedOk = 0;
let uploadsOk = 0;
let staleOwnPolls = 0;
let guestPollOk = 0;
const guests = [];
const deletedSubs = new Set();
let screenMaxPhotos = 0;
let screenPhotoCountDrops = 0;

// Hall screen: poll, download every new photo once (like the browser does).
const seenImg = new Set();
const imgQueue = [];
const cacheHeaders = new Map();
let screenLast = null;
const screenLoop = (async () => {
  let lastCount = 0;
  while (now() < END_MS) {
    const r = await call("state:screen", `/api/state?eventId=${eventId}`, { token: screenToken });
    if (r.ok) {
      screenLast = r.data;
      const c = r.data.photoCount;
      if (c < lastCount - deletedSubs.size) screenPhotoCountDrops++;
      lastCount = c;
      screenMaxPhotos = Math.max(screenMaxPhotos, c);
      for (const rub of r.data.rubrics)
        for (const p of rub.photos)
          if (!seenImg.has(p.photo)) {
            seenImg.add(p.photo);
            imgQueue.push(p.photo);
          }
    }
    await sleep(SCREEN_POLL_MS);
  }
})();
const imgWorkers = Array.from({ length: 6 }, async () => {
  while (now() < END_MS + 5000) {
    const url = imgQueue.shift();
    if (!url) {
      await sleep(300);
      continue;
    }
    const r = await fetchImage("img", url);
    cacheHeaders.set(r.cache, (cacheHeaders.get(r.cache) || 0) + 1);
  }
});

const hostLoop = (async () => {
  while (now() < END_MS) {
    await call("state:host", `/api/state?eventId=${eventId}`, { token: hostToken });
    await sleep(HOST_POLL_MS);
  }
})();

async function guestLife(i) {
  await sleep(rand(0, JOIN_SPREAD_MS));
  const r = await call("join", "/api/guest/join", { body: { eventId, name: `Гость ${i + 1}` } });
  if (!r.ok) return;
  joinedOk++;
  const g = { i, token: r.data.guestToken, id: r.data.guestId, uploaded: new Map() };
  guests.push(g);
  const joinedAt = now();

  const pollLoop = (async () => {
    await sleep(rand(0, GUEST_POLL_MS));
    while (now() < END_MS) {
      const sentAt = now();
      const p = await call("state:guest", `/api/state?eventId=${eventId}`, { token: g.token });
      if (p.ok) {
        guestPollOk++;
        const mine = new Set(p.data.mySubmissions.map((s) => s.id));
        for (const [subId, doneAt] of g.uploaded)
          if (doneAt < sentAt && !deletedSubs.has(subId) && !mine.has(subId)) staleOwnPolls++;
      }
      await sleep(GUEST_POLL_MS);
    }
  })();

  const times = [];
  const first = i < PEAK ? Math.max(PEAK_AT_MS + rand(0, 1000), joinedAt + 2000) : rand(joinedAt + 5000, UPLOAD_END_MS - 30_000);
  times.push(first);
  for (let k = 1; k < PHOTOS; k++) times.push(rand(times[k - 1] + 5000, UPLOAD_END_MS));
  for (let k = 0; k < PHOTOS; k++) {
    await sleepUntil(times[k]);
    const u = await call("submit", "/api/guest/submit", {
      token: g.token,
      body: { eventId, missionId: missions[k].id, photo: PHOTOS_DATA[(i + k) % PHOTOS_DATA.length] },
    });
    if (u.ok) {
      uploadsOk++;
      const sub = u.data.state.mySubmissions.find((s) => s.missionId === missions[k].id);
      if (sub) g.uploaded.set(sub.id, now());
      else check(`guest ${i} upload answer contains the photo`, false);
    }
  }
  await pollLoop;
}

const lives = Array.from({ length: GUESTS }, (_, i) => guestLife(i));

/* ---------- edge-case checks after the upload wave ---------- */
await sleepUntil(CHECKS_AT_MS);
{
  const withPhoto = guests.filter((g) => g.uploaded.size > 0);
  // duplicate photo for the same mission
  if (withPhoto[0]) {
    const g = withPhoto[0];
    const r = await call("edge", "/api/guest/submit", {
      token: g.token,
      body: { eventId, missionId: missions[0].id, photo: PHOTOS_DATA[0] },
      record: false,
    });
    check("duplicate photo for same mission is refused", !r.ok && /Уже есть фото/.test(r.data?.error || ""), `${r.status} ${r.data?.error}`);
  }
  // non-JPEG
  if (guests[0]) {
    const r = await call("edge", "/api/guest/submit", {
      token: guests[0].token,
      body: { eventId, missionId: missions[4].id, photo: BAD_IMAGE },
      record: false,
    });
    check("PNG / non-JPEG refused", r.status === 400, `${r.status} ${r.data?.error}`);
  }
  // wrong token
  {
    const r = await call("edge", `/api/state?eventId=${eventId}`, { token: "not-a-real-token", record: false });
    check("unknown token gets 403", r.status === 403, `${r.status}`);
  }
  // guest limit
  if (joinedOk >= MAX_GUESTS_LIMIT) {
    const r = await call("edge", "/api/guest/join", { body: { eventId, name: "Лишний гость" }, record: false });
    check("guest #251 refused (limit 250)", !r.ok && /Лимит гостей/.test(r.data?.error || ""), `${r.status} ${r.data?.error}`);
  }
  // curate from the screen: star 5, delete 3; the guest then re-shoots the deleted mission
  const shots = (screenLast?.rubrics ?? []).flatMap((r) => r.photos);
  let starOk = 0;
  for (const s of shots.slice(0, 5)) {
    const r = await call("curate", "/api/host", {
      token: screenToken,
      body: { action: "curate", eventId, submissionId: s.id, curate: "star" },
    });
    if (r.ok) starOk++;
  }
  check("star 5 photos from the screen", starOk === Math.min(5, shots.length), `${starOk}`);
  const toDelete = shots.slice(5, 8);
  let delOk = 0;
  for (const s of toDelete) {
    const r = await call("curate", "/api/host", {
      token: screenToken,
      body: { action: "curate", eventId, submissionId: s.id, curate: "delete" },
    });
    if (r.ok) {
      delOk++;
      deletedSubs.add(s.id);
    }
  }
  check("delete 3 photos from the screen", delOk === toDelete.length, `${delOk}`);
  // owner of a deleted photo can shoot that mission again
  let reshootOk = 0;
  let reshootTried = 0;
  for (const s of toDelete) {
    const owner = guests.find((g) => g.uploaded.has(s.id));
    if (!owner) continue;
    reshootTried++;
    const r = await call("submit", "/api/guest/submit", {
      token: owner.token,
      body: { eventId, missionId: s.missionId, photo: PHOTOS_DATA[1] },
    });
    if (r.ok) {
      reshootOk++;
      uploadsOk++;
      const sub = r.data.state.mySubmissions.find((x) => x.missionId === s.missionId);
      if (sub) owner.uploaded.set(sub.id, now());
    }
  }
  check("guest can re-shoot a deleted mission", reshootOk === reshootTried, `${reshootOk}/${reshootTried}`);
  // CDN: a second fetch of the same photo should come from Vercel's cache
  const again = shots.slice(10, 30);
  let hits = 0;
  for (const s of again) {
    const r = await fetchImage("img:repeat", s.photo);
    if (r.cache === "HIT") hits++;
  }
  if (MODE === "prod") check("repeat photo fetch served from Vercel CDN", hits >= again.length * 0.8, `${hits}/${again.length} HIT`);
}

await Promise.all(lives);
await screenLoop;
await hostLoop;
await Promise.all(imgWorkers);

/* ---------- final consistency ---------- */
const fin = await call("state:host", `/api/state?eventId=${eventId}`, { token: hostToken });
const liveSubs = fin.data?.submissions?.filter((s) => s.status !== "rejected").length ?? -1;
check("host sees every guest that joined", fin.data?.guestCount === joinedOk, `${fin.data?.guestCount} vs ${joinedOk}`);
check(
  "host sees every successful upload (no lost photos)",
  liveSubs === uploadsOk - deletedSubs.size,
  `${liveSubs} vs ${uploadsOk - deletedSubs.size}`,
);
const scr = await call("state:screen", `/api/state?eventId=${eventId}`, { token: screenToken });
check("screen shows the same number of photos", scr.data?.photoCount === liveSubs, `${scr.data?.photoCount} vs ${liveSubs}`);
check("guest polls never missed the guest's own photo", staleOwnPolls === 0, `${staleOwnPolls} stale of ${guestPollOk}`);

/* ---------- cleanup ---------- */
const del = await call("destroy", "/api/host", { token: hostToken, body: { action: "destroy", eventId } });
check("test hunt deleted", del.ok, `${del.status} ${del.data?.error ?? ""}`);
const gone = await call("edge", `/api/state?eventId=${eventId}`, { token: hostToken, record: false });
check("deleted hunt is gone", gone.status === 404, `${gone.status}`);

/* ---------- report ---------- */
const rows = [...stats.entries()].map(([name, s]) => ({
  name,
  n: s.n,
  ok: s.ok,
  errRate: s.n ? (((s.n - s.ok) / s.n) * 100).toFixed(1) + "%" : "-",
  p50: Math.round(pct(s.lat, 50)),
  p95: Math.round(pct(s.lat, 95)),
  p99: Math.round(pct(s.lat, 99)),
  max: Math.round(Math.max(...s.lat)),
  avgKB: s.n ? (s.bytes / s.n / 1024).toFixed(1) : "0",
  maxKB: (s.maxBytes / 1024).toFixed(1),
  errs: [...s.errs.entries()].map(([k, v]) => `${v}× ${k}`).join("; "),
}));
const totalReq = rows.reduce((a, r) => a + r.n, 0);
let md = `# Load test ${MODE} — ${new Date().toISOString()}\n\n`;
md += `Base: ${BASE}\nGuests: ${GUESTS} (joined ${joinedOk}), photos/guest: ${PHOTOS}, peak: ${PEAK} uploads within ~1 s at t=${PEAK_AT_MS / 1000}s, guest poll ${GUEST_POLL_MS} ms\n`;
md += `Uploads ok: ${uploadsOk}, max photos on screen: ${screenMaxPhotos}, total requests: ${totalReq}, duration ${Math.round(now() / 1000)} s\n`;
md += `Image cache header counts: ${JSON.stringify(Object.fromEntries(cacheHeaders))}\n\n`;
md += `| endpoint | n | ok | err | p50 ms | p95 | p99 | max | avg KB | max KB | errors |\n|---|---|---|---|---|---|---|---|---|---|---|\n`;
for (const r of rows)
  md += `| ${r.name} | ${r.n} | ${r.ok} | ${r.errRate} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.avgKB} | ${r.maxKB} | ${r.errs} |\n`;
md += `\n## Checks\n`;
for (const c of checks) md += `- ${c.pass ? "✅" : "❌"} ${c.name} — ${c.detail}\n`;
md += `\n## Error timeline (first 400)\n`;
for (const e of errorsTimeline) md += `- t=${e.t}s ${e.name}: ${e.err}\n`;
mkdirSync("results", { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
writeFileSync(`results/${MODE}-${stamp}.md`, md);
console.log(md);
