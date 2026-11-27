const KEY = "eng-study-v1";
const $ = (s) => document.querySelector(s);
const audio = new Audio();
let items = [];
const byId = new Map();
let state = load();
let session = 0;
let activeTab = "commute";

let cQueue = [], cPos = -1;
let qQueue = [], qPos = -1;
let qStats = { right: 0, wrong: 0 };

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

function stopAll() {
  session++;
  audio.pause();
  audio.onended = null;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
}

function playEnglish(item, token, done) {
  const R = repeatCount();
  let count = 0;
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
  const c = cQueue[cPos];
  const q = qQueue[qPos];
  $("#c-bm").textContent = c && state.bookmarks.includes(c.id) ? "★ 북마크" : "☆ 북마크";
  $("#q-bm").textContent = q && state.bookmarks.includes(q.id) ? "★ 북마크" : "☆ 북마크";
}

// ── 출근길 모드 ──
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

function bind() {
  document.querySelectorAll(".tab-btn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $("#speed").addEventListener("change", () => (audio.playbackRate = speed()));

  $("#c-range").addEventListener("change", () => { stopAll(); cLoad(); });
  $("#c-start").addEventListener("click", () => { if (cPos < 0) cGo(1); cPlay(); });
  $("#c-next").addEventListener("click", () => { cGo(1); cPlay(); });
  $("#c-prev").addEventListener("click", () => { cGo(-1); cPlay(); });
  $("#c-replay").addEventListener("click", () => { if (cPos < 0) cGo(1); cPlay(); });
  $("#c-stop").addEventListener("click", () => { stopAll(); $("#c-status").textContent = "정지됨"; });
  $("#c-bm").addEventListener("click", () => toggleBm(cQueue[cPos]));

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
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    } else if (e.key === "ArrowRight") {
      if (activeTab === "commute") { cGo(1); cPlay(); }
      else if (activeTab === "quiz") qGo(1);
    } else if (e.key === "ArrowLeft") {
      if (activeTab === "commute") { cGo(-1); cPlay(); }
      else if (activeTab === "quiz") qGo(-1);
    } else if (e.key.toLowerCase() === "r") {
      if (activeTab === "commute") cPlay();
      else if (activeTab === "quiz") qListen();
    }
  });
}

async function init() {
  initTheme();
  const idx = await (await fetch("data/index.json")).json();
  const parts = await Promise.all(idx.parts.map((p) => fetch(p.file).then((r) => r.json())));
  items = parts.flatMap((p) => p.items);
  items.forEach((i) => byId.set(i.id, i));
  fillRange($("#c-range"), idx.parts);
  fillRange($("#q-range"), idx.parts);
  bind();
  qShowStats();
  if ("mediaSession" in navigator) {
    navigator.mediaSession.setActionHandler("nexttrack", () => {
      if (activeTab === "commute") { cGo(1); cPlay(); }
      else if (activeTab === "quiz") qGo(1);
    });
    navigator.mediaSession.setActionHandler("previoustrack", () => {
      if (activeTab === "commute") { cGo(-1); cPlay(); }
      else if (activeTab === "quiz") qGo(-1);
    });
  }
}

init();
