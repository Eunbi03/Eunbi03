import { useState, useEffect } from "react";
import { C, S } from "../styles.js";
import { useIsMobile } from "../utils/useIsMobile.js";
import AdminOverall from "./admin/AdminOverall.jsx";
import AdminStaff from "./admin/AdminStaff.jsx";
import AdminIndividual from "./admin/AdminIndividual.jsx";
import AdminSettings from "./admin/AdminSettings.jsx";
import AdminLog from "./admin/AdminLog.jsx";
import AdminMessage from "./admin/AdminMessage.jsx";
import AdminApprovals from "./admin/AdminApprovals.jsx";
import AdminInactive from "./admin/AdminInactive.jsx";
import * as api from "../api/client.js";

const BASE_TABS = [
  { key: "overall",    label: "전체 현황" },
  { key: "staff",      label: "근로자 관리" },
  { key: "individual", label: "개별 리포트" },
  { key: "settings",   label: "설정" },
];

const FILTER_FOCUS = "#0e6ca5"; // 공통 필터 포커스 색

// 포커스 시 테두리 굵어지고 #0e6ca5 로 바뀌는 공통 필터 셀렉트
function FilterSelect({ disabled, value, onChange, isMobile, children }) {
  const [focus, setFocus] = useState(false);
  const style = {
    ...S.select, flex: "1 1 100px", padding: isMobile ? "7px 10px" : "9px 12px", fontSize: isMobile ? 12 : 14,
    borderColor: disabled ? "#3a3a3a" : focus ? FILTER_FOCUS : C.lineAdmin,
    background: disabled ? "#eeeeee" : "#fff", color: disabled ? "#787878" : C.ink,
    outline: "none",
    boxShadow: focus && !disabled ? `inset 0 0 0 1px ${FILTER_FOCUS}` : "none",
  };
  return (
    <select style={style} disabled={disabled} value={value} onChange={onChange}
      onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}>
      {children}
    </select>
  );
}

export default function AdminApp({ user }) {
  const isMobile = useIsMobile();
  // 최신 권한을 서버에서 받아 반영(재로그인 없이 새로고침만으로 권한 변경 적용)
  const [perm, setPerm] = useState({ isAuthorityHolder: !!user?.isAuthorityHolder, permissions: user?.permissions || [], roles: user?.roles || [] });
  useEffect(() => {
    api.getMyPerms().then((d) => setPerm({ isAuthorityHolder: !!d.isAuthorityHolder, permissions: d.permissions || [], roles: d.roles || [] })).catch(() => {});
  }, []);
  const effUser = { ...user, isAuthorityHolder: perm.isAuthorityHolder, permissions: perm.permissions, roles: perm.roles };
  const isAuthority = perm.isAuthorityHolder;
  // 자율 메시지 발송: 근로자관리 쓰기(staff) 또는 권한자 (일반은 읽기 전용이라 불가)
  const canMsg = isAuthority || (!(perm.roles || []).includes("general") && (perm.permissions || []).includes("staff"));
  // 연장근무 승인 관리: 팀장·본부장 또는 권한자
  const canApprove = isAuthority || (perm.roles || []).includes("director") || (perm.roles || []).includes("teamlead");
  // 미사용자 관리: 설정 권한 보유자(인사 역할 + settings 권한) 또는 권한자 (hasPerm('settings')와 동일)
  const canInactive = isAuthority || ((perm.roles || []).includes("hr") && (perm.permissions || []).includes("settings"));
  // 탭 구성: 개별 리포트 오른쪽에 '승인 관리'(팀장·본부장), 설정 앞에 '미사용자 관리'(설정 권한), 맨 끝 '로그'(권한자)
  const TABS = (() => {
    const arr = [...BASE_TABS];
    if (canApprove) {
      const i = arr.findIndex((t) => t.key === "individual");
      arr.splice(i + 1, 0, { key: "approvals", label: "승인 관리" });
    }
    if (canInactive) {
      const si = arr.findIndex((t) => t.key === "settings");
      arr.splice(si, 0, { key: "inactive", label: "미사용자 관리" });
    }
    if (isAuthority) arr.push({ key: "log", label: "로그" });
    return arr;
  })();
  const [tab, setTab] = useState("overall");
  // 같은 탭을 다시 누르면 해당 페이지를 리마운트(초기화)하기 위한 카운터
  const [reloadNonce, setReloadNonce] = useState(0);
  const clickTab = (key) => {
    if (key === tab) { setReloadNonce((n) => n + 1); }   // 같은 탭 → 첫 화면으로 새로고침
    else { setTab(key); }
  };

  // 공통 필터: 설정의 조직 마스터 데이터 기반 (법인/본부·팀/직급)
  const [corps, setCorps] = useState([]);          // [name]
  const [divisions, setDivisions] = useState([]);  // [{name, teams:[{name}]}]
  const [positions, setPositions] = useState([]);  // [name]
  const [filters, setFilters] = useState({ corp: "", division: "", team: "", position: "" });
  const [directActive, setDirectActive] = useState(false); // 전체현황 인원 직접입력 시 필터 비활성화

  useEffect(() => {
    // 필터 선택지는 본인 권한 범위로 제한해 받는다(조직도 노출 방지).
    api.getFilterOptions().then((d) => {
      setCorps((d.corporations || []).map((c) => c.name));
      setDivisions(d.divisions || []);
      setPositions((d.positions || []).map((p) => p.name));
    }).catch(() => {});
  }, []);

  // 팀→본부 매핑 (팀 선택 시 본부 자동 지정)
  const teamToDivision = {};
  divisions.forEach((d) => (d.teams || []).forEach((t) => { teamToDivision[t.name] = d.name; }));
  // 팀 후보: 본부 선택 시 해당 본부의 팀만, 아니면 전체
  const teamOptions = filters.division
    ? ((divisions.find((d) => d.name === filters.division)?.teams) || []).map((t) => t.name)
    : divisions.flatMap((d) => (d.teams || []).map((t) => t.name));

  const setF = (key, val) => {
    setFilters((f) => {
      const next = { ...f, [key]: val };
      if (key === "team" && val) next.division = teamToDivision[val] || f.division; // 팀→본부 자동
      if (key === "division") next.team = ""; // 본부 바꾸면 팀 초기화
      return next;
    });
  };

  const showFilter = tab !== "settings" && tab !== "log";

  return (
    <div style={{ maxWidth: 1600, margin: "0 auto", padding: 0 }}>
      {/* 탭 */}
      <div style={{ display: "flex", gap: 4, overflowX: "auto", padding: "12px 0 6px", borderBottom: `1px solid ${C.lineAdmin}`, marginBottom: 12 }}>
        {TABS.map((t) => (
          <button key={t.key}
            style={{ flexShrink: 0, border: "none", borderRadius: 8, padding: isMobile ? "7px 16px" : "8px 20px", fontSize: isMobile ? 13 : 15, fontWeight: tab === t.key ? 800 : 400,
              background: tab === t.key ? "#2f6d8f" : "transparent", color: tab === t.key ? "#fff" : C.inkSoft, cursor: "pointer" }}
            onClick={() => clickTab(t.key)}
          >{t.label}</button>
        ))}
        {/* 오른쪽: 메시지 발송(권한 필요) + 설명서(외부 링크) */}
        <div style={{ marginLeft: "auto", display: "flex", gap: 4, flexShrink: 0 }}>
          {canMsg && (tab === "staff" || tab === "message") && (
            <button onClick={() => clickTab("message")}
              style={{ flexShrink: 0, borderRadius: 8, padding: isMobile ? "7px 14px" : "8px 18px", fontSize: isMobile ? 13 : 15,
                fontWeight: tab === "message" ? 800 : 700, cursor: "pointer", whiteSpace: "nowrap",
                border: tab === "message" ? "none" : `1px solid ${C.lineAdmin}`,
                background: tab === "message" ? "#2f6d8f" : "transparent", color: tab === "message" ? "#fff" : C.inkSoft }}
            >✉️ 메시지 발송</button>
          )}
          <a href="https://timecard-neon.vercel.app/" target="_blank" rel="noopener noreferrer"
            style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 4,
              border: `1px solid ${C.lineAdmin}`, borderRadius: 8, padding: isMobile ? "7px 14px" : "8px 18px",
              fontSize: isMobile ? 13 : 15, fontWeight: 700, color: C.inkSoft, background: "transparent",
              cursor: "pointer", textDecoration: "none", whiteSpace: "nowrap" }}
          >📘 설명서</a>
        </div>
      </div>

      {/* 필터: 법인 / 본부 / 팀 / 직급 */}
      {showFilter && (
        <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
          {(() => {
            const disabled = tab === "overall" && directActive;
            return (
              <>
                <FilterSelect isMobile={isMobile} disabled={disabled} value={filters.corp} onChange={(e) => setF("corp", e.target.value)}>
                  <option value="">전체 법인</option>
                  {corps.map((c) => <option key={c} value={c}>{c}</option>)}
                </FilterSelect>
                <FilterSelect isMobile={isMobile} disabled={disabled} value={filters.division} onChange={(e) => setF("division", e.target.value)}>
                  <option value="">전체 본부</option>
                  {divisions.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
                </FilterSelect>
                <FilterSelect isMobile={isMobile} disabled={disabled} value={filters.team} onChange={(e) => setF("team", e.target.value)}>
                  <option value="">전체 팀</option>
                  {teamOptions.map((t) => <option key={t} value={t}>{t}</option>)}
                </FilterSelect>
                <FilterSelect isMobile={isMobile} disabled={disabled} value={filters.position} onChange={(e) => setF("position", e.target.value)}>
                  <option value="">전체 직급</option>
                  {positions.map((p) => <option key={p} value={p}>{p}</option>)}
                </FilterSelect>
              </>
            );
          })()}
        </div>
      )}

      {tab === "overall"    && <AdminOverall    key={`overall-${reloadNonce}`}    filters={filters} onDirectActive={setDirectActive} />}
      {tab === "staff"      && <AdminStaff      key={`staff-${reloadNonce}`}      filters={filters} currentUser={effUser} />}
      {tab === "individual" && <AdminIndividual key={`individual-${reloadNonce}`} filters={filters} currentUser={effUser} />}
      {tab === "approvals"  && <AdminApprovals  key={`approvals-${reloadNonce}`}  currentUser={effUser} />}
      {tab === "inactive"   && <AdminInactive   key={`inactive-${reloadNonce}`}   filters={filters} currentUser={effUser} />}
      {tab === "settings"   && <AdminSettings   key={`settings-${reloadNonce}`}   currentUser={effUser} />}
      {tab === "log"        && <AdminLog        key={`log-${reloadNonce}`} />}
      {tab === "message"    && <AdminMessage    key={`message-${reloadNonce}`}    filters={filters} currentUser={effUser} />}
    </div>
  );
}
