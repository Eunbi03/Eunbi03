// 근태관리대장 엑셀 생성 (exceljs 지연 로딩)
// 양식: 4인 1시트, 맑은 고딕, 제목 36pt 볼드/그 외 12pt, 지정 열너비·행높이·병합·서명란
// 옵션:
//   includeNote  — 각 날짜 아래에 '근무노트 + 외근' 행을 추가(2줄/일). 노트 없으면 'X'.
//   includeCount — 이름 아래에 '누락' 행 추가: "지각 N / 퇴근누락 N / 노트누락 N". 관리대상자(over)는 빨강.

const colL = (n) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const DOW = ["일", "월", "화", "수", "목", "금", "토"];
const pad = (n) => String(n).padStart(2, "0");

const thin = { style: "thin", color: { argb: "FF999999" } };
const borderAll = { top: thin, left: thin, right: thin, bottom: thin };
const borderNoRight = { top: thin, left: thin, bottom: thin };
const borderNoLeft = { top: thin, right: thin, bottom: thin };

// 근무노트 셀 텍스트: 노트 본문(없으면 'X') + 줄바꿈 후 "외근: HH:MM 장소"
function noteCellText(cell) {
  if (!cell || cell.off || cell.future) return "";
  const lines = [];
  const note = (cell.noteToday || "").trim();
  lines.push(note || "X");
  for (const o of (cell.outings || [])) {
    if (o && (o.start || o.dest)) lines.push(`외근: ${o.start || ""} ${o.dest || ""}`.trim());
  }
  return lines.join("\n");
}

// 근무노트 행 높이(px): 내용 길이에 맞춰 자동 추정. 병합 4열(너비 10×4) 기준으로 줄바꿈을 계산.
function noteRowHeight(text) {
  if (!text) return 21;
  const CPR = 40; // 한 줄에 들어가는 대략적인 '폭 단위'(한글=2, 영문/숫자=1)
  let total = 0;
  for (const seg of String(text).split("\n")) {
    let w = 0;
    for (const ch of seg) w += (ch.charCodeAt(0) > 127 ? 2 : 1);
    total += Math.max(1, Math.ceil(w / CPR));
  }
  return Math.max(21, Math.min(total * 15, 300)); // 줄당 15px, 최소 21·최대 300
}

export async function downloadAttendanceRegister({ year, month, daysInMonth, dow, workers }, opts = {}) {
  const includeNote = !!opts.includeNote;
  const includeCount = !!opts.includeCount;
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();

  // 4명씩 시트 분할
  const groups = [];
  for (let i = 0; i < workers.length; i += 4) groups.push(workers.slice(i, i + 4));
  if (groups.length === 0) groups.push([]);

  groups.forEach((group, gi) => {
    const ws = wb.addWorksheet(groups.length > 1 ? `근태관리대장 ${gi + 1}` : "근태관리대장");

    // 열 너비: A=3.16, B=5.83, C=6, D~S(4..19)=10
    ws.getColumn(1).width = 3.16;
    ws.getColumn(2).width = 5.83;
    ws.getColumn(3).width = 6;
    for (let c = 4; c <= 19; c++) ws.getColumn(c).width = 10;

    // 레이아웃(옵션별 행 위치)
    const countRow = includeCount ? 6 : null;      // '누락' 요약 행
    const headerRow = includeCount ? 7 : 6;         // 날짜/출근… 헤더 행
    const dayRowStart = headerRow + 1;              // 데이터 시작
    const rowsPerDay = includeNote ? 2 : 1;
    const lastDayRow = dayRowStart + daysInMonth * rowsPerDay - 1;
    const sumRow = lastDayRow + 1;

    const GRAY = "FFDADADA";
    const RED = "FFCC0000";
    const set = (addr, value, o = {}) => {
      const cell = ws.getCell(addr);
      cell.value = value;
      cell.font = { name: "맑은 고딕", size: o.size || 12, bold: !!o.bold, color: o.color ? { argb: o.color } : undefined };
      cell.alignment = { vertical: o.valign || "middle", horizontal: o.align || "center", wrapText: true };
      if (!o.noBorder) cell.border = o.border || borderAll;
      if (o.fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: o.fill } };
      return cell;
    };
    const merge = (range) => ws.mergeCells(range);

    // 행 높이
    ws.getRow(1).height = 19;
    ws.getRow(2).height = 58.8;
    ws.getRow(3).height = 25.25;
    ws.getRow(4).height = 18;
    ws.getRow(5).height = 18;
    if (countRow) ws.getRow(countRow).height = 22;
    ws.getRow(headerRow).height = 19;
    for (let r = dayRowStart; r <= sumRow + 2; r++) ws.getRow(r).height = 42;
    // (근무노트 행 높이는 아래 일자 루프에서 내용 길이에 맞춰 개별 설정)

    // 1행: 담당/팀장/본부장
    set("Q1", "담당", { bold: true });
    set("R1", "팀장", { bold: true });
    set("S1", "본부장", { bold: true });

    // 2행: 제목 + 서명란
    merge("D2:P2");
    set("D2", `${month}월 근태관리대장`, { size: 36, bold: true, noBorder: true });
    set("Q2", "", {}); set("R2", "", {}); set("S2", "", {});

    // 4~5행: 구분 / 이름 / 비고
    merge("A4:C5");
    set("A4", "구분", { bold: true, fill: GRAY });
    for (let g = 0; g < 4; g++) {
      const start = 4 + g * 4;
      const c0 = colL(start), c3 = colL(start + 3);
      merge(`${c0}4:${c3}4`);
      merge(`${c0}5:${c3}5`);
      const w = group[g];
      set(`${c0}4`, w ? w.name : "", { bold: true, fill: GRAY });
      set(`${c0}5`, w ? (w.remark || "") : "", { fill: GRAY });
    }

    // (옵션) 누락 요약 행: 지각/퇴근누락/노트누락 — 관리대상자(over)는 빨강
    if (countRow) {
      merge(`A${countRow}:C${countRow}`);
      set(`A${countRow}`, "누락", { bold: true, fill: GRAY });
      for (let g = 0; g < 4; g++) {
        const start = 4 + g * 4;
        const c0 = colL(start), c3 = colL(start + 3);
        merge(`${c0}${countRow}:${c3}${countRow}`);
        const w = group[g];
        // 근무노트 제외 대상은 '노트누락'을 빼고 지각/퇴근누락만 표시
        const txt = !w ? ""
          : w.noteExempt
            ? `지각 ${w.lateDays ?? 0} / 퇴근누락 ${w.missingOutDays ?? 0}`
            : `지각 ${w.lateDays ?? 0} / 퇴근누락 ${w.missingOutDays ?? 0} / 노트누락 ${w.noteMissing ?? 0}`;
        set(`${c0}${countRow}`, txt, { bold: true, color: w && w.over ? RED : undefined });
      }
    }

    // 헤더 행: 날짜/요일/출근·출근지·퇴근·퇴근지 (4회 반복)
    merge(`A${headerRow}:B${headerRow}`);
    set(`A${headerRow}`, "날짜", { bold: true, fill: GRAY });
    set(`C${headerRow}`, "요일", { bold: true, fill: GRAY });
    const heads = ["출근", "출근지", "퇴근", "퇴근지"];
    for (let g = 0; g < 4; g++) {
      const start = 4 + g * 4;
      for (let k = 0; k < 4; k++) set(`${colL(start + k)}${headerRow}`, heads[k], { bold: true, fill: GRAY });
    }

    // 데이터: 일자별
    for (let d = 1; d <= daysInMonth; d++) {
      const timeRow = dayRowStart + (d - 1) * rowsPerDay;
      const noteRow = timeRow + 1;

      // 날짜/요일 (근무노트 포함 시 2행에 걸쳐 병합)
      if (includeNote) { merge(`A${timeRow}:A${noteRow}`); merge(`B${timeRow}:B${noteRow}`); merge(`C${timeRow}:C${noteRow}`); }
      set(`A${timeRow}`, pad(month), { bold: true, fill: GRAY, border: borderNoRight });
      set(`B${timeRow}`, `/ ${pad(d)}`, { bold: true, fill: GRAY, border: borderNoLeft, align: "left" });
      set(`C${timeRow}`, DOW[dow[d - 1]], { bold: true, fill: GRAY, border: borderNoRight });

      let noteRowH = 21; // 이 날 4명 중 가장 긴 노트에 맞춘 행 높이
      for (let g = 0; g < 4; g++) {
        const start = 4 + g * 4;
        const w = group[g];
        const cell = w ? w.days[d - 1] : null;
        let inV = "", inP = "", outV = "", outP = "";
        if (cell) {
          if (cell.leave) { inV = cell.leave; }
          else if (cell.off) { /* 비근무일 공란 */ }
          else if (cell.bothMissing) { inV = "미출근"; }
          else {
            inV = cell.checkIn || (cell.missingIn ? "미출근" : "");
            inP = cell.checkInPlace || "";
            outV = cell.checkOut || (cell.missingOut ? "누락" : "");
            outP = cell.checkOutPlace || "";
          }
        }
        set(`${colL(start)}${timeRow}`, inV, {});
        set(`${colL(start + 1)}${timeRow}`, inP, {});
        set(`${colL(start + 2)}${timeRow}`, outV, {});
        set(`${colL(start + 3)}${timeRow}`, outP, {});

        // (옵션) 근무노트 행: 근로자 4열 병합, 노트 + 외근 (배경 #F2F2F2, 상단 정렬)
        if (includeNote) {
          const c0 = colL(start), c3 = colL(start + 3);
          merge(`${c0}${noteRow}:${c3}${noteRow}`);
          const txt = noteCellText(cell);
          set(`${c0}${noteRow}`, txt, { size: 11, align: "left", valign: "top", fill: "FFF2F2F2" });
          noteRowH = Math.max(noteRowH, noteRowHeight(txt));
        }
      }
      // 노트 행 높이를 내용 길이에 맞춰 설정
      if (includeNote) ws.getRow(noteRow).height = noteRowH;
    }

    // 합계 3행
    const labels = ["합계", "총휴가 횟수", "총출퇴근기록"];
    const vals = (w) => [w?.workedDays ?? "", w?.leaveCount ?? "", w?.clockCount ?? ""];
    for (let i = 0; i < 3; i++) {
      const row = sumRow + i;
      merge(`A${row}:C${row}`);
      set(`A${row}`, labels[i], { bold: true, fill: GRAY });
      for (let g = 0; g < 4; g++) {
        const start = 4 + g * 4;
        const c0 = colL(start), c3 = colL(start + 3);
        merge(`${c0}${row}:${c3}${row}`);
        set(`${c0}${row}`, group[g] ? vals(group[g])[i] : "", { bold: true });
      }
    }
  });

  const suffix = includeNote && includeCount ? "_근무노트및카운팅" : includeNote ? "_근무노트" : includeCount ? "_카운팅" : "";
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${year}년_${pad(month)}월_근태관리대장${suffix}.xlsx`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}
