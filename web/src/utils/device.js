async function sha256(str) {
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return "f" + (h >>> 0).toString(16);
  }
}

function deviceRaw() {
  const n = navigator;
  return [
    n.userAgent, n.platform, n.language, n.hardwareConcurrency,
    screen.width + "x" + screen.height + "x" + (window.devicePixelRatio || 1),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ].join("|");
}

// 무작위 32자리 hex (지문 미사용 — 크롬 업데이트/확대·축소에도 불변).
function genRandomId() {
  try {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "r" + Date.now().toString(16) + Math.random().toString(16).slice(2, 12);
  }
}

// 기기 식별자는 최초 1회만 계산해 저장하고, 이후로는 저장값을 그대로 재사용한다.
// (WebView/OS 자동 업데이트로 userAgent가 바뀌어도 기기가 바뀌지 않도록 — DEVICE_MISMATCH 재발 방지)
//
// 관리자 페이지(admin.html)는 '현재값 동결' 방식:
//   - 지문으로 계산하지 않고, 최초 1회 식별자를 'att::adminDeviceId'에 저장해 영구 고정한다.
//   - 마이그레이션 안전: 이미 쓰던 att::deviceId(등록값)가 있으면 그 값을 그대로 승계하므로
//     기존 관리자는 재로그인이 필요 없다. 비어 있으면 기존과 동일한 지문값을 1회 승계(여전히 일치),
//     그래도 없으면 무작위로 발급한다. 한 번 저장된 뒤에는 크롬 업데이트/확대·축소에도 바뀌지 않는다.
// 근로자 페이지(index.html)는 기존 지문 방식을 그대로 유지한다(동작 변경 없음).
export async function getDeviceId() {
  const isAdmin = typeof window !== "undefined" && window.location &&
    window.location.pathname.includes("admin");

  if (isAdmin) {
    try {
      const stored = localStorage.getItem("att::adminDeviceId");
      if (stored) return stored;
    } catch { /* 무시 */ }
    let seed = null;
    try { seed = localStorage.getItem("att::deviceId"); } catch { /* 무시 */ }
    if (!seed) {
      try { seed = (await sha256("att::device::" + deviceRaw())).slice(0, 32); } catch { /* 무시 */ }
    }
    const id = seed || genRandomId();
    try { localStorage.setItem("att::adminDeviceId", id); } catch { /* 무시 */ }
    // 승계 근거 보존: att::deviceId가 비어 있었다면 같은 값으로 채워 둔다.
    try { if (!localStorage.getItem("att::deviceId")) localStorage.setItem("att::deviceId", id); } catch { /* 무시 */ }
    return id;
  }

  try {
    const stored = localStorage.getItem("att::deviceId");
    if (stored) return stored;
  } catch { /* 무시 */ }
  const id = (await sha256("att::device::" + deviceRaw())).slice(0, 32);
  try { localStorage.setItem("att::deviceId", id); } catch { /* 무시 */ }
  return id;
}

export function deviceLabel() {
  const ua = navigator.userAgent;
  let os = "기기";
  if (/iPhone|iPad|iPod/.test(ua)) os = "iPhone/iPad";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/.test(ua)) os = "Mac";
  else if (/Linux/.test(ua)) os = "Linux";
  let br = "브라우저";
  if (/Edg\//.test(ua)) br = "Edge";
  else if (/Chrome\//.test(ua)) br = "Chrome";
  else if (/Firefox\//.test(ua)) br = "Firefox";
  else if (/Safari\//.test(ua)) br = "Safari";
  return `${os} · ${br}`;
}

// 위치 수집은 Capacitor Geolocation 플러그인 사용
// (네이티브 앱에서는 실제 GPS + 런타임 권한 요청, 웹에서는 navigator.geolocation로 자동 대체)
import { Geolocation } from "@capacitor/geolocation";

let _watchId = null;
let _lastPos = null;
let _autoStopTimer = null;
let _watchStarting = false; // watch 등록이 진행 중인지(동기 가드) — 중복 등록·누수 방지

// 위치 권한이 없으면 요청한다.
async function ensurePermission() {
  try {
    const s = await Geolocation.checkPermissions();
    if (s.location !== "granted" && s.coarseLocation !== "granted") {
      await Geolocation.requestPermissions();
    }
  } catch { /* 웹 등에서 무시 */ }
}

// 출근 중 GPS 상시 감지 (랜덤 위치 확인용).
// autoStopAtMs: 이 시각(타임스탬프, ms)이 되면 자동으로 감지를 종료한다.
//   (퇴근 버튼을 누르지 않아도 기본 퇴근시간+2시간에 GPS가 꺼지도록)
export async function startLocationWatch(autoStopAtMs = null) {
  // 자동 종료 예약(있으면 갱신)
  if (_autoStopTimer !== null) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }
  if (typeof autoStopAtMs === "number") {
    const delay = autoStopAtMs - Date.now();
    // 이미 지난 시각이면(예: 기본 퇴근+2시간 이후 출근) 즉시 종료하지 않고 그냥 감지를 유지
    if (delay > 0) _autoStopTimer = setTimeout(() => { stopLocationWatch(); }, delay);
  }
  // 이미 감지 중이거나 '시작하는 중'이면 watch를 중복 등록하지 않는다.
  //  (await 전에 동기 플래그를 세워, 같은 틱에 두 번 호출돼도 watch가 하나만 생기게 — 누수 방지)
  if (_watchId !== null || _watchStarting) return;
  _watchStarting = true;
  await ensurePermission();
  try {
    const id = await Geolocation.watchPosition(
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
      (p) => { if (p) _lastPos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy), t: Date.now() }; }
    );
    // 등록 도중 stopLocationWatch가 불렸으면(_watchStarting=false) 방금 만든 watch를 즉시 정리한다.
    if (!_watchStarting) { try { await Geolocation.clearWatch({ id }); } catch { /* 무시 */ } return; }
    _watchId = id;
  } catch { /* 무시 */ }
  finally { _watchStarting = false; }
}

export async function stopLocationWatch() {
  _watchStarting = false; // 시작 중이던 watch도 정리되도록 신호
  if (_autoStopTimer !== null) { clearTimeout(_autoStopTimer); _autoStopTimer = null; }
  if (_watchId !== null) {
    try { await Geolocation.clearWatch({ id: _watchId }); } catch { /* 무시 */ }
    _watchId = null; _lastPos = null;
  }
}

export async function checkLocationPermission() {
  try {
    const s = await Geolocation.checkPermissions();
    if (s.location === "granted" || s.coarseLocation === "granted") return "granted";
    if (s.location === "denied") return "denied";
    return "prompt";
  } catch { return "unknown"; }
}

// 정확도가 기준(desiredAccuracy) 이내가 될 때까지 최대 maxWaitMs 동안 재시도하며
// 가장 정확한 위치를 잡아서 반환한다. (한 번에 저장 실패 방지)
export async function getLocation(opts = {}) {
  const desiredAccuracy = opts.desiredAccuracy ?? 500; // m — 이 이내면 즉시 사용
  const maxWaitMs = opts.maxWaitMs ?? 6000;
  const maxAgeMs = opts.maxAgeMs ?? 30000; // 이보다 오래된 캐시 위치는 신뢰하지 않고 새로 측정
  await ensurePermission();

  // 상시 감지(watch) 캐시는 '충분히 최신(maxAgeMs 이내)'일 때만 사용.
  //  (운전 중 급히 들어와 출근을 찍으면 이전 위치가 남아 '멀리서 찍음'으로 오인되는 문제 방지)
  const now = Date.now();
  let best = (_lastPos && now - (_lastPos.t || 0) <= maxAgeMs) ? { ..._lastPos } : null;
  if (best && best.acc <= desiredAccuracy) return best;

  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      // maximumAge: 0 → OS 캐시가 아닌 '지금 위치'를 강제로 측정
      const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 8000, maximumAge: 0 });
      const loc = { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy), t: Date.now() };
      if (!best || loc.acc < best.acc) best = loc;
      if (loc.acc <= desiredAccuracy) return loc; // 기준 충족 → 즉시 반환
    } catch { /* 실패 시 잠시 후 재시도 */ }
    await new Promise((r) => setTimeout(r, 800));
  }
  // 새 위치를 끝내 못 잡았으면(신호 없음 등) 최후수단으로 오래된 캐시라도 반환 → 출근 자체가 막히는 것 방지
  if (!best && _lastPos) best = { ..._lastPos };
  return best;
}

export const locText = (loc) => (loc ? `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}` : "위치 없음");
export const mapUrl = (loc) => (loc ? `https://www.google.com/maps?q=${loc.lat},${loc.lng}` : null);
