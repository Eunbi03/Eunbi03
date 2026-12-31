import { useState, useEffect } from "react";
import { C, S } from "../../styles.js";
import * as api from "../../api/client.js";
import { useIsMobile } from "../../utils/useIsMobile.js";

const COL = {
  black: "#3a3a3a", gray: "#787878", lgray: "#eeeeee",
  blue: "#2f6d8f", red: "#cb6156", lred: "#fef5f5", white: "#ffffff",
};

export default function AdminInactive({ filters, currentUser }) {
  const isMobile = useIsMobile(760);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState("");
  const [busyId, setBusyId] = useState(null);

  const load = () => {
    setLoading(true);
    api.getInactiveUsers()
      .then((d) => setUsers(d.users || []))
      .catch((e) => setMsg(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(); }, []);

  // 상단 공통 필터(법인/본부/팀/직급) 적용
  const visible = users.filter((u) => {
    if (filters.corp && u.corp !== filters.corp) return false;
    if (filters.division && u.division !== filters.division) return false;
    if (filters.team && u.team !== filters.team) return false;
    if (filters.position && u.position !== filters.position) return false;
    return true;
  });

  // 법인 > 본부 > 팀을 한 줄 라벨로 묶어 그룹화 (등장 순서 유지)
  const groups = [];
  const gIndex = {};
  for (const u of visible) {
    const label = [u.corp, u.division, u.team].filter(Boolean).join(" > ") || "미지정";
    if (!(label in gIndex)) { gIndex[label] = { label, members: [] }; groups.push(gIndex[label]); }
    gIndex[label].members.push(u);
  }

  const handleDelete = async (u) => {
    if (!confirm(`${u.name} 님을 근로자에서 삭제하시겠습니까?\n(소프트 삭제 — 재접속 시 복구되지 않으며, 명단에서 제외됩니다.)`)) return;
    setBusyId(u.id); setMsg("");
    try {
      await api.deleteInactiveUser(u.id);
      setUsers((list) => list.filter((x) => x.id !== u.id));
      setMsg(`${u.name} 님을 삭제했습니다.`);
    } catch (e) { setMsg(e.message); }
    finally { setBusyId(null); }
  };

  if (loading) return <div style={S.empty}>불러오는 중…</div>;

  return (
    <div>
      <div style={{ fontSize: isMobile ? 12 : 13, color: COL.gray, marginBottom: 14, lineHeight: 1.5 }}>
        최근 <b style={{ color: COL.black }}>7일을 초과</b>하여 타임카드 접속 이력이 없는 근로자입니다.
        퇴사자 등 더 이상 관리가 필요 없는 인원을 정리하는 용도이며, 삭제는 소프트 삭제로 처리됩니다.
        해당 근로자가 다시 접속하면 이 목록에서 자동으로 사라집니다.
      </div>

      {msg && <div style={{ ...S.busy, marginBottom: 10, whiteSpace: "pre-wrap" }}>{msg}</div>}

      {groups.map((g) => (
        <div key={g.label} style={{ marginBottom: 14 }}>
          <div style={{ fontSize: isMobile ? 13 : 14, fontWeight: 800, color: COL.blue, padding: "4px 2px", borderBottom: `2px solid ${C.lineAdmin}`, marginBottom: 8 }}>
            {g.label} <span style={{ fontWeight: 400, color: COL.gray }}>({g.members.length})</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {g.members.map((u) => (
              <div key={u.id} style={{ border: `1px solid ${C.lineAdmin}`, borderRadius: 12, background: "#fff", padding: isMobile ? "11px 14px" : "12px 18px", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ fontWeight: 800, fontSize: isMobile ? 14 : 16, color: COL.black }}>{u.name}</span>
                  <span style={{ fontSize: isMobile ? 12 : 14, color: COL.gray, marginLeft: 8 }}>
                    {[u.position, [u.corp, u.division, u.team].filter(Boolean).join(" · ")].filter(Boolean).join(" / ")}
                  </span>
                </div>
                <span style={{ fontSize: isMobile ? 12 : 13, fontWeight: 700, color: COL.red, background: COL.lred, padding: "3px 10px", borderRadius: 10, whiteSpace: "nowrap" }}>
                  마지막 접속: {u.days_inactive}일 전
                </span>
                <button onClick={() => handleDelete(u)} disabled={busyId === u.id}
                  style={{ border: `1px solid ${COL.red}`, borderRadius: 8, padding: "7px 16px", fontSize: isMobile ? 12 : 13, fontWeight: 700, background: "#fff", color: COL.red, cursor: "pointer", opacity: busyId === u.id ? 0.5 : 1, whiteSpace: "nowrap", flexShrink: 0 }}>
                  {busyId === u.id ? "삭제 중…" : "삭제"}
                </button>
              </div>
            ))}
          </div>
        </div>
      ))}

      {visible.length === 0 && <div style={S.empty}>장기 미접속 근로자가 없습니다.</div>}
    </div>
  );
}
