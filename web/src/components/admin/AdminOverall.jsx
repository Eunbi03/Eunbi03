import { useState, useEffect, useRef } from "react";
import { C, S } from "../../styles.js";
import * as api from "../../api/client.js";
import { downloadAttendanceRegister } from "../../utils/excelReport.js";
import { useIsMobile } from "../../utils/useIsMobile.js";

const COL = {
  black: "#3a3a3a", gray: "#787878", lgray: "#eeeeee",
  blue: "#2f6d8f", red: "#cb6156", lred: "#fff0f0", white: "#ffffff",
};
const DOW = ["일", "월", "화", "수", "목", "금", "토"];
const HEADER_BG = "#d8e8f0"; // 가로/세로 헤더 배경
const ROW_H = 44;            // 헤더와 데이터 행 높이 동일
const BORDER = "#787878";    // 표 세로/외곽 테두리
const HBORDER = "#3a3a3a";   // 표 가로 구분선

function WarnIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" style={{ verticalAlign: "middle" }} aria-label="누락">
      <circle cx="12" cy="12" r="10" fill="#cb6156" />
      <rect x="10.7" y="6" width="2.6" height="8" rx="1.3" fill="#fff" />
      <circle cx="12" cy="17.2" r="1.5" fill="#fff" />
    </svg>
  );
}


const pad = (n) => String(n).padStart(2, "0");

// 관리대상 행: 검은 가로선(td 하단)은 유지하고, 빨간 하이라이트는 위아래 간격을 두고 뜬 안쪽 블록으로.
// 노트 누락 빨간줄은 그 안쪽 블록 하단(=간격에 맞춘 위치)에 표시.
const OVER_GAP = 4;
function cellTd(over, height, isMobile) {
  return {
    position: "relative", // 안쪽 블록의 절대 위치 기준
    padding: 0, borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`,
    verticalAlign: "middle", minWidth: isMobile ? 34 : 36, height,
  };
}
function cellInner(over, fs) {
  return {
    // 절대 위치로 셀 실제 높이에서 위아래 OVER_GAP 만큼 인셋 → 행 높이와 무관하게 항상 세로 가운데.
    // 배경만 관리대상=빨강 / 그 외=투명. 검은 가로선과 사이에 간격이 생김.
    position: "absolute", top: OVER_GAP, bottom: OVER_GAP, left: 0, right: 0,
    boxSizing: "border-box", display: "flex", flexDirection: "column",
    alignItems: "center", justifyContent: "center", textAlign: "center",
    lineHeight: 1.25, fontSize: fs, padding: "1px 2px",
    background: over ? COL.lred : "transparent",
  };
}
// 노트누락 하단 빨간 바 (좌우 여백 포함)
function NoteBar() {
  return <span style={{ position: "absolute", left: 4, right: 4, bottom: 0, height: 2, background: COL.red, borderRadius: 1 }} />;
}
function Cell({ cell, isMobile, over, height }) {
  const fs = isMobile ? 10 : 12;
  const td = cellTd(over, height, isMobile);
  const inner = cellInner(over && !cell?.future, fs); // 미래 날짜는 관리대상 하이라이트 제외
  const noteMiss = !!cell?.noteMiss;
  if (!cell || cell.off) return <td style={td}><div style={{ ...inner, color: COL.gray }}>-</div></td>;
  // 연차만 파란색, 그 외 인정(출근/퇴근/노트 등)은 #3a3a3a 일반
  if (cell.leave) return (
    <td style={td}><div style={{ ...inner, color: cell.leave === "연차" ? COL.blue : COL.black, fontWeight: cell.leave === "연차" ? 700 : 400 }}>
      {cell.leave.split("+").map((part, i) => <div key={i}>{i > 0 ? "+" + part : part}</div>)}
      {noteMiss && <NoteBar />}
    </div></td>
  );
  return (
    <td style={td}>
      <div style={inner}>
        <div style={{ color: cell.late ? COL.red : COL.black, fontWeight: cell.late ? 700 : 400, fontVariantNumeric: "tabular-nums" }}>
          {cell.missingIn ? <span style={{ color: COL.gray, fontWeight: 400 }}>미출근</span> : (cell.checkIn || "")}
        </div>
        <div style={{ color: COL.black, fontVariantNumeric: "tabular-nums" }}>
          {cell.missingOut ? <WarnIcon /> : (cell.checkOut || "")}
        </div>
        {noteMiss && <NoteBar />}
      </div>
    </td>
  );
}

export default function AdminOverall({ filters, onDirectActive }) {
  const isMobile = useIsMobile();
  const now = new Date();
  const [ym, setYm] = useState({ year: now.getFullYear(), month: now.getMonth() + 1 });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);

  // 인원 직접 입력
  const [directOn, setDirectOn] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [selected, setSelected] = useState([]); // [{id,name,corp,division,team,workplace_name}]
  const [popup, setPopup] = useState(null);      // 동명이인 후보 목록
  const monthRef = useRef(null);

  const shiftMonth = (delta) => setYm((v) => {
    let m = v.month + delta, y = v.year;
    if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
    return { year: y, month: m };
  });

  const load = () => {
    setLoading(true);
    const params = { year: ym.year, month: ym.month, page };
    if (selected.length) params.userIds = selected.map((s) => s.id).join(",");
    else { if (filters.corp) params.corp = filters.corp; if (filters.division) params.division = filters.division; if (filters.team) params.team = filters.team; if (filters.position) params.position = filters.position; }
    api.getMonthlyOverview(params).then(setData).catch(() => setData(null)).finally(() => setLoading(false));
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [ym, page, filters, selected]);
  useEffect(() => { setPage(1); }, [ym, filters, selected]);
  // 직접 입력으로 인원을 선택하면(엔터 후) 상단 카테고리 필터를 비활성화하도록 상위에 알림
  useEffect(() => { onDirectActive?.(selected.length > 0); }, [selected]); // eslint-disable-line
  useEffect(() => () => onDirectActive?.(false), []); // 언마운트 시 해제

  const doSearch = async () => {
    const name = nameInput.trim(); if (!name) return;
    try {
      const d = await api.searchWorkers(name);
      const found = d.workers || [];
      if (found.length === 0) { alert("해당 이름의 근로자을 찾을 수 없습니다."); return; }
      if (found.length === 1) { addSelected(found[0]); setNameInput(""); return; }
      setPopup(found);
    } catch (e) { alert(e.message); }
  };
  const addSelected = (w) => { setSelected((s) => (s.some((x) => x.id === w.id) ? s : [...s, w])); setPopup(null); setNameInput(""); };
  const removeSelected = (id) => setSelected((s) => s.filter((x) => x.id !== id));

  const [downloading, setDownloading] = useState(false);
  const [dlModal, setDlModal] = useState(false);   // 다운로드 옵션 모달
  const [dlNote, setDlNote] = useState(false);     // 근무노트 포함
  const [dlCount, setDlCount] = useState(false);   // 누락 카운팅 포함
  const handleDownload = async () => {
    setDownloading(true);
    try {
      const params = { year: ym.year, month: ym.month, full: 1 };
      if (selected.length) params.userIds = selected.map((s) => s.id).join(",");
      else { if (filters.corp) params.corp = filters.corp; if (filters.division) params.division = filters.division; if (filters.team) params.team = filters.team; if (filters.position) params.position = filters.position; }
      const d = await api.getMonthlyOverview(params);
      if (!d?.workers?.length) { alert("다운로드할 근로자이 없습니다."); return; }
      await downloadAttendanceRegister(d, { includeNote: dlNote, includeCount: dlCount });
      setDlModal(false);
    } catch (e) { alert("다운로드 실패: " + e.message); }
    finally { setDownloading(false); }
  };

  const dim = data?.daysInMonth || new Date(ym.year, ym.month, 0).getDate();
  const periodText = `${ym.year}. ${pad(ym.month)}. 01. ~ ${pad(ym.month)}. ${pad(dim)}.`;

  return (
    <div>
      {/* 기간 + 인원 직접 입력 + 다운로드 */}
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        <span style={{ fontWeight: 400, color: COL.black, fontSize: isMobile ? 14 : 16 }}>조회 기간</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8, border: `1px solid #bb8414`, borderRadius: 8, padding: "0 10px", height: 40, boxSizing: "border-box", background: "#fff", position: "relative" }}>
          <button onClick={() => (monthRef.current?.showPicker ? monthRef.current.showPicker() : monthRef.current?.focus())} title="연월 선택" style={{ border: "none", background: "transparent", cursor: "pointer", padding: 0, display: "flex", alignItems: "center" }}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={COL.black} strokeWidth="2" strokeLinecap="round"><rect x="3" y="4.5" width="18" height="17" rx="2"/><line x1="3" y1="9.5" x2="21" y2="9.5"/><line x1="8" y1="2.5" x2="8" y2="6.5"/><line x1="16" y1="2.5" x2="16" y2="6.5"/></svg>
          </button>
          <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 400, color: COL.black, fontSize: isMobile ? 13 : 15 }}>{periodText}</span>
          <input ref={monthRef} type="month" value={`${ym.year}-${pad(ym.month)}`}
            onChange={(e) => { const [y, m] = e.target.value.split("-").map(Number); if (y && m) setYm({ year: y, month: m }); }}
            style={{ width: 1, height: 1, opacity: 0, position: "absolute", left: 8, bottom: 0, pointerEvents: "none" }} />
          <div style={{ display: "flex", flexDirection: "column", marginLeft: 2 }}>
            <button onClick={() => shiftMonth(1)} aria-label="다음 달" style={{ border: "none", background: "transparent", cursor: "pointer", color: COL.black, lineHeight: 0.8, fontSize: 11 }}>▲</button>
            <button onClick={() => shiftMonth(-1)} aria-label="지난 달" style={{ border: "none", background: "transparent", cursor: "pointer", color: COL.black, lineHeight: 0.8, fontSize: 11 }}>▼</button>
          </div>
        </div>

        <div onClick={() => setDirectOn(true)}
          style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", border: `1px solid ${directOn ? COL.blue : COL.black}`, borderRadius: 8, padding: "0 10px", minHeight: 40, boxSizing: "border-box", background: directOn ? "#fff" : COL.lgray, flex: "1 1 220px", cursor: "text" }}>
          {selected.map((s) => (
            <span key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: COL.blue, color: "#fff", borderRadius: 999, padding: "2px 8px", fontSize: 12 }}>
              {s.name}<button onClick={(e) => { e.stopPropagation(); removeSelected(s.id); }} style={{ border: "none", background: "transparent", color: "#fff", cursor: "pointer", fontSize: 13, lineHeight: 1, padding: 0 }}>×</button>
            </span>
          ))}
          <input value={nameInput} placeholder={selected.length ? "" : "인원 직접 입력"}
            onFocus={() => setDirectOn(true)}
            onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") doSearch(); }}
            style={{ flex: 1, minWidth: 80, border: "none", outline: "none", background: "transparent", color: directOn ? COL.black : COL.gray, fontSize: 14 }} />
          {directOn && (selected.length > 0 || nameInput) && (
            <button onClick={(e) => { e.stopPropagation(); setSelected([]); setNameInput(""); setDirectOn(false); }} style={{ border: "none", background: "transparent", color: COL.gray, cursor: "pointer", fontSize: 13 }}>초기화</button>
          )}
        </div>

        <button onClick={() => setDlModal(true)} disabled={downloading}
          style={{ border: "none", borderRadius: 8, padding: "9px 18px", fontSize: 14, fontWeight: 700, background: COL.blue, color: "#fff", cursor: "pointer", opacity: downloading ? 0.6 : 1 }}>{downloading ? "생성 중…" : "다운로드"}</button>
      </div>

      {/* 다운로드 양식 선택 모달 */}
      {dlModal && (
        <div onClick={() => !downloading && setDlModal(false)}
          style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div onClick={(e) => e.stopPropagation()}
            style={{ width: "100%", maxWidth: 340, background: "#fff", borderRadius: 14, padding: "22px 20px 16px", boxShadow: "0 12px 40px rgba(0,0,0,0.25)" }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: COL.black, marginBottom: 4 }}>근태관리대장 다운로드</div>
            <div style={{ fontSize: 13, color: COL.gray, marginBottom: 14 }}>{ym.year}년 {ym.month}월</div>
            <label style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", cursor: "pointer", fontSize: 15, color: COL.black }}>
              <input type="checkbox" checked={dlNote} onChange={(e) => setDlNote(e.target.checked)} style={{ width: 18, height: 18 }} />
              근무노트 포함 <span style={{ color: COL.gray, fontSize: 12 }}>(근무노트·외근)</span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", cursor: "pointer", fontSize: 15, color: COL.black }}>
              <input type="checkbox" checked={dlCount} onChange={(e) => setDlCount(e.target.checked)} style={{ width: 18, height: 18 }} />
              누락 카운팅 포함 <span style={{ color: COL.gray, fontSize: 12 }}>(지각·퇴근누락·노트누락)</span>
            </label>
            <div style={{ fontSize: 12, color: COL.gray, margin: "6px 0 16px" }}>아무것도 선택하지 않으면 기본 보고양식으로 받습니다.</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setDlModal(false)} disabled={downloading}
                style={{ flex: 1, padding: "11px 0", borderRadius: 9, border: "1px solid #ddd", background: "#f5f5f5", color: COL.black, fontSize: 15, fontWeight: 600, cursor: "pointer" }}>취소</button>
              <button onClick={handleDownload} disabled={downloading}
                style={{ flex: 1, padding: "11px 0", borderRadius: 9, border: "none", background: COL.blue, color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer", opacity: downloading ? 0.6 : 1 }}>{downloading ? "생성 중…" : "다운로드"}</button>
            </div>
          </div>
        </div>
      )}

      {/* 동명이인 팝업 */}
      {popup && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(30,36,48,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200, padding: 16 }} onClick={() => setPopup(null)}>
          <div style={{ ...S.loginCard, maxWidth: 420, width: "100%", margin: 0 }} onClick={(e) => e.stopPropagation()}>
            <p style={S.h1}>동명이인 선택</p>
            <p style={{ fontSize: 13, color: C.inkSoft }}>같은 이름의 근로자이 여러 명입니다. 선택해주세요.</p>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {popup.map((w) => (
                <button key={w.id} onClick={() => addSelected(w)}
                  style={{ textAlign: "left", border: `1px solid ${C.lineAdmin}`, background: "#fff", borderRadius: 10, padding: "10px 14px", cursor: "pointer" }}>
                  <div style={{ fontWeight: 700, color: C.ink }}>{w.name}</div>
                  <div style={{ fontSize: 12, color: C.inkSoft }}>{[w.corp, w.division, w.team, w.workplace_name].filter(Boolean).join(" · ")}</div>
                </button>
              ))}
            </div>
            <button style={{ ...S.subGhost, width: "100%", marginTop: 8 }} onClick={() => setPopup(null)}>취소</button>
          </div>
        </div>
      )}

      {/* 그리드 */}
      {loading ? <div style={S.empty}>불러오는 중…</div>
        : !data || data.workers.length === 0 ? <div style={S.empty}>조회된 근로자이 없습니다.</div>
        : (
          <>
            <div style={{ overflowX: "auto", border: `1px solid ${BORDER}`, borderRadius: 0 }}>
              <table style={{ borderCollapse: "collapse", width: "100%", background: "#fff" }}>
                <thead>
                  <tr style={{ height: ROW_H }}>
                    <th style={{ position: "sticky", left: 0, zIndex: 2, background: HEADER_BG, padding: "6px 8px", fontSize: isMobile ? 11 : 13, color: COL.black, borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`, minWidth: isMobile ? 54 : 70 }}>구분</th>
                    {Array.from({ length: dim }, (_, i) => {
                      const d = i + 1; const dow = data.dow[i];
                      const isRed = dow === 0 || dow === 6 || !!data.holidays[`${ym.year}-${pad(ym.month)}-${pad(d)}`];
                      return (
                        <th key={d} style={{ padding: "4px 2px", fontSize: isMobile ? 10 : 12, borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`, color: isRed ? COL.red : COL.black, background: HEADER_BG }}>
                          <div>{d}</div><div style={{ fontWeight: 400 }}>{DOW[dow]}</div>
                        </th>
                      );
                    })}
                    <th colSpan={2} style={{ padding: "4px 8px", fontSize: isMobile ? 11 : 13, color: COL.black, background: HEADER_BG, borderLeft: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}` }}>합계</th>
                  </tr>
                </thead>
                <tbody>
                  {data.workers.map((w) => (
                    <tr key={w.id} style={{ height: ROW_H, background: "#fff" }}>
                      <td style={{ position: "sticky", left: 0, zIndex: 1, background: HEADER_BG, padding: "4px 8px", textAlign: "center", fontSize: isMobile ? 11 : 13, fontWeight: 700, color: COL.black, borderRight: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`, whiteSpace: "nowrap" }}>{w.name}</td>
                      {w.days.map((cell, i) => <Cell key={i} cell={cell} isMobile={isMobile} over={w.over} height={ROW_H} />)}
                      <td style={{ position: "relative", padding: 0, borderLeft: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`, verticalAlign: "middle", height: ROW_H }}>
                        <div style={{ ...cellInner(w.over, isMobile ? 11 : 13), flexDirection: "row", fontWeight: 800, padding: "4px 6px" }}>
                          <span style={{ color: w.over ? COL.red : COL.black }}>{w.lateMissing}</span>
                          <span style={{ color: COL.black }}>/{w.workedDays}</span>
                        </div>
                      </td>
                      <td style={{ position: "relative", padding: 0, borderLeft: `1px solid ${BORDER}`, borderBottom: `1px solid ${HBORDER}`, verticalAlign: "middle", height: ROW_H }}>
                        <div style={{ ...cellInner(w.over, isMobile ? 11 : 13), fontWeight: 700, color: w.over ? COL.red : COL.black, padding: "4px 6px" }}>
                          {w.noteMissing || "-"}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {/* 세로 합계: 해당일 출근 인원 */}
                  <tr style={{ height: ROW_H, background: COL.lgray, borderTop: `1px solid ${BORDER}` }}>
                    <td style={{ position: "sticky", left: 0, zIndex: 1, background: COL.lgray, padding: "4px 8px", textAlign: "center", verticalAlign: "middle", fontSize: isMobile ? 11 : 13, fontWeight: 800, color: COL.black, borderRight: `1px solid ${BORDER}` }}>합계</td>
                    {data.dayTotals.map((n, i) => (
                      <td key={i} style={{ padding: "4px 2px", textAlign: "center", verticalAlign: "middle", fontSize: isMobile ? 11 : 13, fontWeight: 700, color: COL.black, borderRight: `1px solid ${BORDER}`, fontVariantNumeric: "tabular-nums" }}>{n || "-"}</td>
                    ))}
                    <td colSpan={2} style={{ padding: "4px 6px", textAlign: "center", verticalAlign: "middle", fontSize: isMobile ? 11 : 13, fontWeight: 800, color: COL.black, borderLeft: `1px solid ${BORDER}`, fontVariantNumeric: "tabular-nums" }}>
                      {data.dayTotals.reduce((a, b) => a + b, 0)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {data.pagination.pages > 1 && (
              <div style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 6, marginTop: 16 }}>
                <button style={{ ...S.miniBtn, color: C.inkSoft }} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>‹</button>
                {Array.from({ length: data.pagination.pages }, (_, i) => i + 1).map((n) => (
                  <button key={n} onClick={() => setPage(n)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 15, fontWeight: n === page ? 800 : 400, color: n === page ? COL.blue : C.inkSoft, minWidth: 24 }}>{n}</button>
                ))}
                <button style={{ ...S.miniBtn, color: C.inkSoft }} disabled={page >= data.pagination.pages} onClick={() => setPage((p) => Math.min(data.pagination.pages, p + 1))}>›</button>
              </div>
            )}
          </>
        )}
    </div>
  );
}
