import { useState, useEffect } from "react";
import * as api from "../api/client.js";
import { getNativeAppVersion, openStore } from "../utils/appUpdate.js";

// 권장 업데이트 팝업(네이티브 앱 전용).
//  - 앱 시작 시 설치 버전 < 서버 최신버전이면 표시.
//  - '나중에'는 이번 실행에서만 닫음 → 다음 앱 실행 때 다시 뜸(업데이트 전까지 반복 노출).
//  - 웹(브라우저)에서는 표시하지 않음.
export default function UpdateGate() {
  const [state, setState] = useState(null); // { info, platform }
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      const nv = await getNativeAppVersion();
      if (!nv || nv.build == null) return; // 웹이거나 버전을 못 읽음 → 표시 안 함
      let info;
      try { info = await api.getAppVersionInfo(); } catch { return; }
      const latest = nv.platform === "ios" ? (info.latestIos || info.latestAndroid) : info.latestAndroid;
      if (alive && latest && nv.build < latest) setState({ info, platform: nv.platform });
    })();
    return () => { alive = false; };
  }, []);

  if (!state || dismissed) return null;

  return (
    <div style={ST.backdrop} role="dialog" aria-modal="true">
      <div style={ST.card}>
        <div style={ST.title}>새 버전이 나왔어요</div>
        <div style={ST.body}>더 안정적인 사용을 위해 최신 버전으로 업데이트를 권장합니다.</div>
        <div style={ST.row}>
          <button style={ST.later} onClick={() => setDismissed(true)}>나중에</button>
          <button style={ST.update} onClick={() => openStore(state.info, state.platform)}>업데이트</button>
        </div>
      </div>
    </div>
  );
}

const ST = {
  backdrop: {
    position: "fixed", inset: 0, zIndex: 99999,
    background: "rgba(0,0,0,0.5)",
    display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
  },
  card: {
    width: "100%", maxWidth: 340, background: "#fff", color: "#1a1a1a",
    borderRadius: 16, padding: "24px 20px 16px", boxShadow: "0 12px 40px rgba(0,0,0,0.3)",
    fontFamily: "inherit",
  },
  title: { fontSize: 18, fontWeight: 700, marginBottom: 10, textAlign: "center" },
  body: { fontSize: 14, lineHeight: 1.6, color: "#444", textAlign: "center", marginBottom: 20 },
  row: { display: "flex", gap: 8 },
  later: {
    flex: 1, padding: "12px 0", borderRadius: 10, border: "1px solid #ddd",
    background: "#f5f5f5", color: "#555", fontSize: 15, fontWeight: 600, cursor: "pointer",
  },
  update: {
    flex: 1, padding: "12px 0", borderRadius: 10, border: "none",
    background: "#2563eb", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer",
  },
};
