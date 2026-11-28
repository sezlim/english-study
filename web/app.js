const KEY = "eng-study-v1";
const $ = (s) => document.querySelector(s);
let audio = null;
let items = [];
const byId = new Map();
let state = load();
let session = 0;
let activeTab = "commute";

let cQueue = [], cPos = -1;
let qQueue = [], qPos = -1;
let qStats = { right: 0, wrong: 0 };

// 묶어 듣기(백그라운드 연속 재생) 상태
let bundle = null; // { key, url, blob, segments: [{ item, start, end }], totalSec, count }
let bIdx = -1;
let bBuilding = false;
const mp3Cache = new Map(); // url -> { bytes: Uint8Array, duration: number }
const MP3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_SRS = [44100, 48000, 32000, 0];
const SILENCE_FRAME = (() => {
  // MPEG-1 Layer III, 64kbps CBR, 48kHz, Mono, 192 bytes = 24ms silence
  const f = new Uint8Array(192);
  f[0] = 0xff; f[1] = 0xfb; f[2] = 0x54; f[3] = 0xc4;
  return f;
})();
let unlockUrl = null;

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY)) || {};
    return { bookmarks: s.bookmarks || [], wrong: s.wrong || {}, correct: s.correct || {} };
  } catch {
    return { bookmarks: [], wrong: {}, correct: {} };
  }
}

function save() {
  localStorage.setItem(KEY, JSON.stringify(state));
}

const THEME_KEY = "eng-study-theme";

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("#theme").textContent = theme === "dark" ? "☀️" : "🌙";
  localStorage.setItem(THEME_KEY, theme);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  applyTheme(saved || system);
  $("#theme").addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });
}

function repeatCount() {
  const v = $("#repeat").value;
  return v === "inf" ? Infinity : Number(v);
}

function speed() {
  return Number($("#speed").value);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pool(value) {
  if (value === "bm") return items.filter((i) => state.bookmarks.includes(i.id));
  if (value === "wrong") return items.filter((i) => state.wrong[i.id]);
  if (value.startsWith("part:")) {
    const pid = value.slice(5);
    return items.filter((i) => i.part === pid);
  }
  return items;
}

function fillRange(sel, parts) {
  const opts = [["all", "전체"], ["bm", "북마크"], ["wrong", "틀린 문장"]];
  parts.forEach((p) => opts.push([`part:${p.part_id}`, `${p.part_id} (${p.count})`]));
  sel.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
}

function isBundleMode() {
  return $("#c-mode").value === "bundle";
}

function currentCommuteItem() {
  if (isBundleMode()) return bundle && bIdx >= 0 ? bundle.segments[bIdx]?.item : null;
  return cQueue[cPos] || null;
}

function stopAll() {
  session++;
  bBuilding = false;
  if (audio) {
    audio.pause();
    audio.onended = null;
    audio.loop = false;
  }
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  if ($("#c-start")) $("#c-start").textContent = "▶ 시작";
}

function playEnglish(item, token, done) {
  const R = repeatCount();
  let count = 0;
  audio.loop = false;
  audio.src = item.audio;
  audio.playbackRate = speed();
  audio.onended = () => {
    if (token !== session) return;
    count++;
    if (count < R) {
      setTimeout(() => {
        if (token === session) audio.play();
      }, 600);
    } else {
      done();
    }
  };
  audio.play().catch(() => {});
}

function speakKo(text, token, done) {
  if (!("speechSynthesis" in window)) return done();
  speechSynthesis.cancel();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (token === session) done();
  };
  const timer = setTimeout(finish, 15000);
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "ko-KR";
  u.rate = 1;
  u.onend = finish;
  u.onerror = finish;
  speechSynthesis.speak(u);
}

function toggleBm(item) {
  if (!item) return;
  const i = state.bookmarks.indexOf(item.id);
  if (i >= 0) state.bookmarks.splice(i, 1);
  else state.bookmarks.push(item.id);
  save();
  syncBm();
}

function syncBm() {
  const c = currentCommuteItem();
  const q = qQueue[qPos];
  $("#c-bm").textContent = c && state.bookmarks.includes(c.id) ? "★ 북마크" : "☆ 북마크";
  $("#q-bm").textContent = q && state.bookmarks.includes(q.id) ? "★ 북마크" : "☆ 북마크";
}

// ── MP3 프레임 파싱 & 묶음 생성 (백그라운드 연속 재생용) ──
function stripMp3Frames(arrayBuffer) {
  const buf = new Uint8Array(arrayBuffer);
  let i = 0;
  if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const size =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    i = 10 + size;
  }
  while (i + 4 <= buf.length && !(buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0)) i++;
  if (i + 4 > buf.length) return { bytes: new Uint8Array(0), duration: 0 };

  const end =
    buf.length >= 128 &&
    buf[buf.length - 128] === 0x54 &&
    buf[buf.length - 127] === 0x41 &&
    buf[buf.length - 126] === 0x47
      ? buf.length - 128
      : buf.length;

  const frameLenAt = (pos) => {
    const br = MP3_BITRATES[(buf[pos + 2] >> 4) & 0x0f] * 1000;
    const sr = MP3_SRS[(buf[pos + 2] >> 2) & 0x03];
    const pad = (buf[pos + 2] >> 1) & 0x01;
    if (!br || !sr) return { len: 0, sr: 48000 };
    return { len: Math.floor((144 * br) / sr) + pad, sr };
  };

  // 첫 프레임에 Xing / Info 헤더가 있으면 제거 (브라우저가 첫 문장 길이로 오인하는 것 방지)
  const first = frameLenAt(i);
  if (first.len > 0 && i + first.len <= end) {
    let hasMeta = false;
    const limit = Math.min(i + first.len - 4, i + 64);
    for (let p = i + 4; p <= limit; p++) {
      if (
        (buf[p] === 0x49 && buf[p + 1] === 0x6e && buf[p + 2] === 0x66 && buf[p + 3] === 0x6f) || // Info
        (buf[p] === 0x58 && buf[p + 1] === 0x69 && buf[p + 2] === 0x6e && buf[p + 3] === 0x67)    // Xing
      ) {
        hasMeta = true;
        break;
      }
    }
    if (hasMeta) i += first.len;
  }

  let pos = i;
  let frames = 0;
  let sr = 48000;
  while (pos + 4 <= end && buf[pos] === 0xff && (buf[pos + 1] & 0xe0) === 0xe0) {
    const f = frameLenAt(pos);
    if (!f.len || pos + f.len > end) break;
    sr = f.sr;
    pos += f.len;
    frames++;
  }
  return { bytes: buf.subarray(i, pos), duration: (frames * 1152) / sr };
}

function makeSilence(seconds) {
  const frames = Math.max(1, Math.round(seconds / 0.024));
  const out = new Uint8Array(frames * SILENCE_FRAME.length);
  for (let k = 0; k < frames; k++) out.set(SILENCE_FRAME, k * SILENCE_FRAME.length);
  return { bytes: out, duration: frames * 0.024 };
}

async function fetchMp3Frames(url) {
  if (mp3Cache.has(url)) return mp3Cache.get(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const parsed = stripMp3Frames(await res.arrayBuffer());
  if (mp3Cache.size > 400) mp3Cache.clear();
  mp3Cache.set(url, parsed);
  return parsed;
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function bundleKey() {
  return [$("#c-range").value, $("#c-bundle-min").value, $("#c-order").value, $("#repeat").value].join("|");
}

function clearBundle() {
  if (bundle?.url) URL.revokeObjectURL(bundle.url);
  bundle = null;
  bIdx = -1;
  $("#c-download").disabled = true;
}

function syncCommuteModeUI() {
  const isB = isBundleMode();
  $("#c-bundle-opts").hidden = !isB;
  $("#c-single-opts").hidden = isB;
  $("#c-bundle-actions").hidden = !isB;
  $("#c-player").hidden = !isB;
  if (isB) {
    $("#c-meta").textContent = bundle
      ? `${bundle.count}문장 묶음 준비됨 (총 ${formatTime(bundle.totalSec)})`
      : "시작을 누르면 MP3를 하나로 묶어 백그라운드에서도 끊김 없이 듣습니다";
  } else {
    $("#c-meta").textContent = "시작을 누르면 랜덤 문장을 듣습니다";
  }
}

function unlockAudio() {
  if (!unlockUrl) {
    const s = makeSilence(0.2);
    unlockUrl = URL.createObjectURL(new Blob([s.bytes], { type: "audio/mpeg" }));
  }
  audio.loop = false;
  audio.src = unlockUrl;
  audio.play().catch(() => {});
}

function updateBundleDisplay(force = false) {
  if (!bundle || !isBundleMode() || activeTab !== "commute") return;
  const t = audio.currentTime || 0;
  const segs = bundle.segments;
  let idx = bIdx;
  if (idx < 0 || idx >= segs.length || t < segs[idx].start || t >= segs[idx].end) {
    let lo = 0, hi = segs.length - 1;
    idx = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t < segs[mid].start) hi = mid - 1;
      else if (t >= segs[mid].end) lo = mid + 1;
      else { idx = mid; break; }
    }
  }
  const changed = idx !== bIdx || force;
  bIdx = idx;
  const seg = segs[idx];
  if (!seg) return;
  const item = seg.item;
  const stateLabel = audio.paused ? "⏸ 일시정지" : "🎧 백그라운드 연속 재생 중";
  $("#c-status").textContent = `${stateLabel} · ${formatTime(t)} / ${formatTime(bundle.totalSec)}`;
  if (changed) {
    $("#c-meta").textContent = `${item.id}번 · ${item.part} (${idx + 1}/${segs.length})`;
    $("#c-en").textContent = item.en;
    $("#c-ko").textContent = item.ko;
    $("#c-en").hidden = false;
    $("#c-ko").hidden = false;
    syncBm();
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${item.id}번 · ${item.en}`,
        artist: item.ko,
        album: `출근길 묶음 (${idx + 1}/${segs.length})`,
      });
    }
  }
}

function bJump(delta) {
  if (!bundle || !bundle.segments.length) return;
  const next = Math.max(0, Math.min(bundle.segments.length - 1, (bIdx < 0 ? 0 : bIdx) + delta));
  audio.currentTime = bundle.segments[next].start;
  updateBundleDisplay(true);
  if (audio.paused) audio.play().catch(() => {});
}

async function startBundle(forceRebuild = false) {
  if (bBuilding) return;
  const key = bundleKey();
  if (!forceRebuild && bundle && bundle.key === key) {
    if (audio.src !== bundle.url) {
      audio.src = bundle.url;
      audio.loop = $("#repeat").value === "inf";
      audio.playbackRate = speed();
      audio.onended = () => {
        $("#c-start").textContent = "▶ 다시 듣기";
        $("#c-status").textContent = `✅ 묶음 재생 완료 (${bundle.count}문장 · ${formatTime(bundle.totalSec)})`;
      };
      audio.play().catch(() => {});
      $("#c-start").textContent = "⏸ 일시정지";
    } else if (audio.paused) {
      audio.playbackRate = speed();
      audio.play().catch(() => {});
      $("#c-start").textContent = "⏸ 일시정지";
    } else {
      audio.pause();
      $("#c-start").textContent = "▶ 계속 듣기";
    }
    updateBundleDisplay(true);
    return;
  }

  const listPool = pool($("#c-range").value);
  if (!listPool.length) {
    $("#c-status").textContent = "선택한 범위에 문장이 없습니다";
    return;
  }

  stopAll();
  const token = session;
  bBuilding = true;
  unlockAudio();

  const ordered = $("#c-order").value === "random" ? shuffle(listPool) : [...listPool];
  const targetMin = Number($("#c-bundle-min").value);
  const repVal = $("#repeat").value;
  const rep = repVal === "inf" ? 1 : Number(repVal);
  // 범위 전체 선택 시 모바일 메모리 안전 상한(90분) 적용
  const maxSec = targetMin > 0 ? targetMin * 60 : 90 * 60;

  const picked = [];
  let est = 0;
  for (const it of ordered) {
    const segEst = (it.duration || 12) * rep + (rep - 1) * 0.4 + 0.8;
    if (picked.length > 0 && est + segEst > maxSec) break;
    picked.push(it);
    est += segEst;
  }

  $("#c-en").hidden = true;
  $("#c-ko").hidden = true;
  $("#c-meta").textContent = `${picked.length}문장 묶음 생성 중 (예상 ${formatTime(est)})`;
  $("#c-status").textContent = `📦 MP3 묶는 중... 0 / ${picked.length}`;
  $("#c-download").disabled = true;

  const gapRepeat = makeSilence(0.4);
  const gapItem = makeSilence(0.8);
  const fetched = new Array(picked.length);
  let doneCnt = 0;

  try {
    const BATCH = 8;
    for (let i = 0; i < picked.length; i += BATCH) {
      if (token !== session) return;
      const slice = picked.slice(i, i + BATCH);
      const res = await Promise.all(slice.map((it) => fetchMp3Frames(it.audio)));
      for (let j = 0; j < res.length; j++) fetched[i + j] = res[j];
      doneCnt += res.length;
      $("#c-status").textContent = `📦 MP3 묶는 중... ${doneCnt} / ${picked.length}`;
    }
    if (token !== session) return;

    const chunks = [];
    const segments = [];
    let cursor = 0;
    for (let i = 0; i < picked.length; i++) {
      const f = fetched[i];
      if (!f || !f.bytes.length) continue;
      const start = cursor;
      for (let r = 0; r < rep; r++) {
        chunks.push(f.bytes);
        cursor += f.duration;
        if (r + 1 < rep) {
          chunks.push(gapRepeat.bytes);
          cursor += gapRepeat.duration;
        }
      }
      chunks.push(gapItem.bytes);
      cursor += gapItem.duration;
      segments.push({ item: picked[i], start, end: cursor });
    }

    clearBundle();
    const blob = new Blob(chunks, { type: "audio/mpeg" });
    const url = URL.createObjectURL(blob);
    bundle = { key, url, blob, segments, totalSec: cursor, count: segments.length };
    bIdx = 0;
    bBuilding = false;
    $("#c-download").disabled = false;

    audio.loop = repVal === "inf";
    audio.src = url;
    audio.playbackRate = speed();
    audio.onended = () => {
      if (token !== session) return;
      $("#c-start").textContent = "▶ 다시 듣기";
      $("#c-status").textContent = `✅ 묶음 재생 완료 (${bundle.count}문장 · ${formatTime(bundle.totalSec)})`;
    };
    try {
      await audio.play();
      $("#c-start").textContent = "⏸ 일시정지";
    } catch {
      $("#c-start").textContent = "▶ 재생";
    }
    updateBundleDisplay(true);
  } catch (e) {
    bBuilding = false;
    $("#c-status").textContent = "MP3 묶기 실패: 네트워크를 확인해 주세요";
  }
}

function downloadBundle() {
  if (!bundle?.url) return;
  const a = document.createElement("a");
  a.href = bundle.url;
  const rangeName = $("#c-range").value.replace(/[^a-zA-Z0-9_-]/g, "_");
  a.download = `commute-${rangeName}-${bundle.count}문장.mp3`;
  a.click();
}

// ── 출근길 모드 (한 문장씩) ──
function cLoad() {
  cQueue = shuffle(pool($("#c-range").value));
  cPos = -1;
}

function cGo(delta) {
  if (!cQueue.length) cLoad();
  if (delta > 0 && cPos + 1 >= cQueue.length) cLoad();
  cPos = Math.max(0, Math.min(cQueue.length - 1, cPos + delta));
}

function cPlay() {
  if (!cQueue.length) {
    $("#c-status").textContent = "선택한 범위에 문장이 없습니다";
    return;
  }
  stopAll();
  const token = session;
  const item = cQueue[cPos];
  $("#c-meta").textContent = `${item.id}번 · ${item.part}`;
  $("#c-status").textContent = "🎧 영어 듣는 중";
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: `${item.id}번 문장`, artist: "영어 듣기 공부장" });
  }
  $("#c-en").hidden = true;
  $("#c-ko").hidden = true;
  syncBm();

  playEnglish(item, token, () => {
    $("#c-status").textContent = "🗣 한글 뜻을 듣고 영어를 떠올려 보세요";
    speakKo(item.ko, token, () => {
      $("#c-status").textContent = "";
      $("#c-en").textContent = item.en;
      $("#c-ko").textContent = item.ko;
      $("#c-en").hidden = false;
      $("#c-ko").hidden = false;
      setTimeout(() => {
        if (token === session && $("#c-auto").checked) {
          cGo(1);
          cPlay();
        }
      }, Number($("#c-think").value) * 1000);
    });
  });
}

// ── 문제 모드 ──
function qLoad() {
  const p = pool($("#q-range").value);
  qQueue = $("#q-order").value === "random" ? shuffle(p) : p;
  qPos = -1;
}

function qGo(delta) {
  if (!qQueue.length) qLoad();
  if (delta > 0 && qPos + 1 >= qQueue.length) qLoad();
  qPos = Math.max(0, Math.min(qQueue.length - 1, qPos + delta));
  qShow();
}

function qRevealed() {
  return !$("#q-ko").hidden;
}

function qSetRevealed(on) {
  $("#q-ko").hidden = !on;
  $("#q-reveal").textContent = on ? "정답 숨기기" : "정답 보기";
  $("#q-listen").disabled = !on;
  if (!on) stopAll();
}

function qShow() {
  stopAll();
  const item = qQueue[qPos];
  if (!item) {
    $("#q-en").textContent = "선택한 범위에 문장이 없습니다";
    $("#q-num").textContent = "";
    $("#q-pos").textContent = "";
    return;
  }
  $("#q-num").textContent = `${item.id}번 · ${item.part}`;
  $("#q-pos").textContent = `${qPos + 1} / ${qQueue.length}`;
  $("#q-en").textContent = item.en;
  $("#q-ko").textContent = item.ko;
  qSetRevealed(false);
  syncBm();
}

function qListen() {
  const item = qQueue[qPos];
  if (!item || !qRevealed()) return;
  stopAll();
  playEnglish(item, session, () => {});
}

function qAnswer(ok) {
  const item = qQueue[qPos];
  if (!item) return;
  if (ok) {
    state.correct[item.id] = (state.correct[item.id] || 0) + 1;
    delete state.wrong[item.id];
    qStats.right++;
  } else {
    state.wrong[item.id] = (state.wrong[item.id] || 0) + 1;
    qStats.wrong++;
  }
  save();
  qShowStats();
  qGo(1);
}

function qShowStats() {
  $("#q-stats").textContent = `이번 세션: 맞음 ${qStats.right} · 틀림 ${qStats.wrong}`;
}

// ── 기록 ──
function renderRecord() {
  const bm = items.filter((i) => state.bookmarks.includes(i.id));
  const wrong = items.filter((i) => state.wrong[i.id]);
  $("#r-stat").textContent =
    `전체 ${items.length}문장 · 맞춘 문장 ${Object.keys(state.correct).length} · ` +
    `오답 ${wrong.length} · 북마크 ${bm.length}`;
  $("#r-bm").innerHTML = bm.map((i) =>
    `<li>${i.en}<small>${i.id}번 · ${i.ko}</small></li>`).join("") || "<li>없음</li>";
  $("#r-wrong").innerHTML = wrong.map((i) =>
    `<li>${i.en}<small>${i.id}번 · ${i.ko} · 틀린 횟수 ${state.wrong[i.id]}</small></li>`).join("") || "<li>없음</li>";
}

function exportJson() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `eng-study-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function importJson(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const d = JSON.parse(reader.result);
      state.bookmarks = [...new Set([...state.bookmarks, ...(d.bookmarks || [])])];
      for (const [k, v] of Object.entries(d.wrong || {})) state.wrong[k] = Math.max(state.wrong[k] || 0, v);
      for (const [k, v] of Object.entries(d.correct || {})) state.correct[k] = Math.max(state.correct[k] || 0, v);
      save();
      renderRecord();
      alert("불러오기 완료");
    } catch {
      alert("올바른 JSON 파일이 아닙니다");
    }
  };
  reader.readAsText(file);
}

// ── 공통 ──
function switchTab(name) {
  stopAll();
  activeTab = name;
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === `tab-${name}`));
  if (name === "record") renderRecord();
}

function cNextAction() {
  if (isBundleMode()) {
    if (bundle) bJump(1);
    else startBundle();
  } else {
    cGo(1);
    cPlay();
  }
}

function cPrevAction() {
  if (isBundleMode()) {
    if (bundle) bJump(-1);
    else startBundle();
  } else {
    cGo(-1);
    cPlay();
  }
}

function cReplayAction() {
  if (isBundleMode()) {
    if (bundle) bJump(0);
    else startBundle();
  } else {
    if (cPos < 0) cGo(1);
    cPlay();
  }
}

function bind() {
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#speed").addEventListener("change", () => (audio.playbackRate = speed()));
  $("#repeat").addEventListener("change", () => {
    if (isBundleMode() && bundle) audio.loop = $("#repeat").value === "inf";
  });

  $("#c-mode").addEventListener("change", () => {
    stopAll();
    syncCommuteModeUI();
    $("#c-status").textContent = "";
    $("#c-en").hidden = true;
    $("#c-ko").hidden = true;
    syncBm();
  });

  const onBundleOptChange = () => {
    stopAll();
    cLoad();
    if (isBundleMode()) {
      $("#c-status").textContent = "설정이 변경되었습니다. 시작을 누르면 새로 묶습니다";
    }
  };
  $("#c-range").addEventListener("change", onBundleOptChange);
  $("#c-bundle-min").addEventListener("change", onBundleOptChange);
  $("#c-order").addEventListener("change", onBundleOptChange);

  $("#c-start").addEventListener("click", () => {
    if (isBundleMode()) startBundle(false);
    else { if (cPos < 0) cGo(1); cPlay(); }
  });
  $("#c-next").addEventListener("click", cNextAction);
  $("#c-prev").addEventListener("click", cPrevAction);
  $("#c-replay").addEventListener("click", cReplayAction);
  $("#c-stop").addEventListener("click", () => {
    stopAll();
    if (isBundleMode() && bundle) {
      audio.currentTime = 0;
      bIdx = 0;
    }
    $("#c-status").textContent = "정지됨";
  });
  $("#c-bm").addEventListener("click", () => toggleBm(currentCommuteItem()));
  $("#c-rebuild").addEventListener("click", () => startBundle(true));
  $("#c-download").addEventListener("click", downloadBundle);

  audio.addEventListener("loadedmetadata", () => (audio.playbackRate = speed()));
  audio.addEventListener("timeupdate", () => updateBundleDisplay(false));
  audio.addEventListener("play", () => {
    audio.playbackRate = speed();
    if (isBundleMode() && bundle && activeTab === "commute") {
      $("#c-start").textContent = "⏸ 일시정지";
      updateBundleDisplay(true);
    }
  });
  audio.addEventListener("pause", () => {
    if (isBundleMode() && bundle && activeTab === "commute" && !audio.ended) {
      $("#c-start").textContent = "▶ 계속 듣기";
      updateBundleDisplay(true);
    }
  });

  $("#q-range").addEventListener("change", () => { qLoad(); qGo(1); });
  $("#q-order").addEventListener("change", () => { qLoad(); qGo(1); });
  $("#q-next").addEventListener("click", () => qGo(1));
  $("#q-prev").addEventListener("click", () => qGo(-1));
  $("#q-listen").addEventListener("click", qListen);
  $("#q-reveal").addEventListener("click", () => qSetRevealed(!qRevealed()));
  $("#q-ok").addEventListener("click", () => qAnswer(true));
  $("#q-ng").addEventListener("click", () => qAnswer(false));
  $("#q-bm").addEventListener("click", () => toggleBm(qQueue[qPos]));

  $("#r-export").addEventListener("click", exportJson);
  $("#r-import").addEventListener("change", (e) => e.target.files[0] && importJson(e.target.files[0]));
  $("#r-reset").addEventListener("click", () => {
    if (!confirm("북마크, 오답, 기록을 모두 지웁니다. 계속할까요?")) return;
    state = { bookmarks: [], wrong: {}, correct: {} };
    save();
    renderRecord();
  });

  document.addEventListener("keydown", (e) => {
    if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
    if (e.code === "Space") {
      if (e.target.tagName === "BUTTON") return;
      e.preventDefault();
      if (activeTab === "commute" && isBundleMode() && !bundle) startBundle(false);
      else if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    } else if (e.key === "ArrowRight") {
      if (activeTab === "commute") cNextAction();
      else if (activeTab === "quiz") qGo(1);
    } else if (e.key === "ArrowLeft") {
      if (activeTab === "commute") cPrevAction();
      else if (activeTab === "quiz") qGo(-1);
    } else if (e.key.toLowerCase() === "r") {
      if (activeTab === "commute") cReplayAction();
      else if (activeTab === "quiz") qListen();
    }
  });
}

async function init() {
  audio = $("#c-player");
  initTheme();
  const idx = await (await fetch("data/index.json")).json();
  const parts = await Promise.all(idx.parts.map((p) => fetch(p.file).then((r) => r.json())));
  items = parts.flatMap((p) => p.items);
  items.forEach((i) => byId.set(i.id, i));
  fillRange($("#c-range"), idx.parts);
  fillRange($("#q-range"), idx.parts);
  bind();
  syncCommuteModeUI();
  qShowStats();
  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("play", () => {
      if (activeTab === "commute" && isBundleMode() && !bundle) startBundle(false);
      else audio.play().catch(() => {});
    });
    navigator.mediaSession.setActionHandler("pause", () => audio.pause());
    navigator.mediaSession.setActionHandler("nexttrack", () => {
      if (activeTab === "commute") cNextAction();
      else if (activeTab === "quiz") qGo(1);
    });
    navigator.mediaSession.setActionHandler("previoustrack", () => {
      if (activeTab === "commute") cPrevAction();
      else if (activeTab === "quiz") qGo(-1);
    });
  }
}

init();
