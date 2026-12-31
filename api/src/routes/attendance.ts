import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../db/pool';
import { validateGpsReport, haversineDistanceMeters } from '../utils/geo';
import { nearestWorkplace } from '../utils/workplaces';
import { requireAuth } from '../middleware/auth';
import { workdaysBetween, isHoliday } from '../utils/holidays';
import { classifyDay } from '../utils/attendanceKpi';
import { generateRandomCheckSlotsForUser } from '../jobs/scheduler';
import { sendNotification, fcmEnabled } from '../services/fcm';
import { buildApplicantLevelMap, levelOf, canApproveFor, getApproverProfileByUser } from '../utils/overtimeApproval';

const router = Router();
const GPS_MAX_ACCURACY_M = parseFloat(process.env.GPS_MAX_ACCURACY_M || '500');

function todayKST(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
}

function nowHHMM(): string {
  const s = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Seoul', hour12: false }).slice(0, 5);
  return s === '24:00' ? '00:00' : s; // 일부 환경에서 자정이 24:00으로 나오는 경우 방어
}
function yesterdayKST(): string {
  const d = new Date(todayKST() + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// 신청자(근로자)의 관리자 레벨: 이름(공백무시)+본인휴대(숫자만) 매칭으로 판정
//  director(본부장) > teamlead(팀장) > worker(일반)
async function applicantLevel(userId: string): Promise<'director' | 'teamlead' | 'worker'> {
  const { rows: u } = await pool.query('SELECT name, phone FROM users WHERE id=$1', [userId]);
  if (!u[0]) return 'worker';
  const name = String(u[0].name || '').replace(/\s/g, '');
  const ph = String(u[0].phone || '').replace(/\D/g, '');
  if (!ph) return 'worker';
  const { rows } = await pool.query(
    `SELECT roles FROM admin_devices
      WHERE replace(device_name,' ','')=$1
        AND regexp_replace(COALESCE(personal_phone,''),'\\D','','g')=$2`,
    [name, ph]
  );
  let director = false, teamlead = false;
  for (const r of rows) { const roles: string[] = r.roles || []; if (roles.includes('director')) director = true; if (roles.includes('teamlead')) teamlead = true; }
  if (director) return 'director';
  if (teamlead) return 'teamlead';
  return 'worker';
}

// 현재 '활성' 근무일: 오늘 출근했고 미퇴근이면 오늘. 아니면 어제 미퇴근 + 승인된 '자정 넘긴' 연장이
//  (연장종료+1시간) 창 안이면 어제(연장근무일). 그 외엔 오늘.
async function resolveActiveDate(userId: string): Promise<string> {
  const today = todayKST();
  const { rows: t } = await pool.query('SELECT check_in_time, check_out_time FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, today]);
  if (t[0]?.check_in_time && !t[0]?.check_out_time) return today;
  const y = yesterdayKST();
  const { rows: yr } = await pool.query('SELECT check_in_time, check_out_time FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, y]);
  if (yr[0]?.check_in_time && !yr[0]?.check_out_time) {
    const { rows: ot } = await pool.query(
      `SELECT to_char(start_time,'HH24:MI') AS s, to_char(end_time,'HH24:MI') AS e
         FROM overtime_requests WHERE user_id=$1 AND work_date=$2 AND status='approved'`, [userId, y]);
    if (ot[0] && ot[0].e <= ot[0].s) { // 종료<=시작 → 자정 넘김
      const { rows: w } = await pool.query(
        `SELECT (($1::date + interval '1 day' + $2::time + interval '1 hour') AT TIME ZONE 'Asia/Seoul') > now() AS ok`,
        [y, ot[0].e]);
      if (w[0]?.ok) return y;
    }
  }
  return today;
}

// POST /api/attendance/fcm-token — 근로자 기기의 푸시 토큰 등록/갱신
router.post('/fcm-token', requireAuth,
  [body('token').isString().notEmpty()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }
    await pool.query('UPDATE users SET fcm_token=$1 WHERE id=$2', [req.body.token, req.user.userId]);
    res.json({ success: true });
  }
);

// POST /api/attendance/check-in
router.post('/check-in', requireAuth,
  [body('lat').isFloat(), body('lng').isFloat(), body('accuracyM').isFloat({ min: 0 }), body('isMocked').isBoolean()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }

    const { lat, lng, accuracyM, isMocked } = req.body;
    const userId = req.user.userId;
    const date = todayKST();

    // GPS 유효성 (정확도 기준만 체크, 위치는 어디서든 허용)
    const gps = validateGpsReport({ lat, lng, accuracyM, isMocked, maxAccuracyM: GPS_MAX_ACCURACY_M });
    if (!gps.isValid) { res.status(403).json({ error: '위치 정보 검증에 실패했습니다.', reasons: gps.reasons }); return; }

    // 실제 출근(check_in_time)이 있을 때만 막는다.
    // 출근 인정 등으로 생성된 빈 행(check_in_time 없음)이면 그 행을 업데이트해 출근 처리한다.
    const existing = await pool.query(
      'SELECT id, check_in_time FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]
    );
    if (existing.rows[0]?.check_in_time) { res.status(409).json({ error: '오늘 이미 출근 처리되었습니다.' }); return; }

    // 지각 판정 기준 출근시각: 유동 근무자는 '오늘 등록 일정', 그 외는 고정 출근시각.
    //   유동 근무자가 당일 미등록 출근이면 기준이 없으므로 지각 판정하지 않는다('정상').
    const { rows: userRows } = await pool.query('SELECT scheduled_start, flex_schedule FROM users WHERE id=$1', [userId]);
    let baseStart: string | null = userRows[0]?.scheduled_start?.slice(0, 5) || '09:00';
    if (userRows[0]?.flex_schedule) {
      const { rows: ws } = await pool.query("SELECT to_char(start_time,'HH24:MI') AS s FROM worker_schedules WHERE user_id=$1 AND work_date=$2", [userId, date]);
      baseStart = ws[0]?.s ?? null;
    }
    const status = baseStart && nowHHMM() > baseStart ? '지각' : '정상';

    // 출근은 '빠르게': 위치만 저장하고 즉시 완료 응답. 거리·근무지 판정은 응답 후 비동기로 계산해
    // 관리자 화면에 반영한다. (거리 계산 전에는 distance/verified/place = NULL → '계산 중')
    let rows;
    if (existing.rows[0]) {
      // 기존 빈 행(출근 인정 등) → 실제 출근으로 업데이트
      ({ rows } = await pool.query(
        `UPDATE attendance_records
         SET check_in_time=now(), check_in_lat=$1, check_in_lng=$2,
             check_in_location_verified=NULL, check_in_distance_m=NULL, check_in_place=NULL, status=$3
         WHERE id=$4 RETURNING id, check_in_time, status`,
        [lat, lng, status, existing.rows[0].id]
      ));
    } else {
      try {
        ({ rows } = await pool.query(
          `INSERT INTO attendance_records (user_id, date, check_in_time, check_in_lat, check_in_lng,
             check_in_location_verified, check_in_distance_m, status)
           VALUES ($1,$2,now(),$3,$4,NULL,NULL,$5) RETURNING id, check_in_time, status`,
          [userId, date, lat, lng, status]
        ));
      } catch (e: any) {
        // 동시 요청 레이스: UNIQUE(user_id,date) 위반이면 이미 출근 처리된 것 → 중복 생성/500 대신 409.
        if (e?.code === '23505') { res.status(409).json({ error: '오늘 이미 출근 처리되었습니다.' }); return; }
        throw e;
      }
    }
    const recordId = rows[0].id;

    // 즉시 완료 응답 (근로자 대기 없음)
    res.status(201).json({ success: true, record: rows[0] });

    // ── 응답 후 처리(비동기): 거리·근무지 판정 + 랜덤슬롯 생성 ──
    (async () => {
      try {
        const n = await nearestWorkplace(lat, lng);
        await pool.query(
          `UPDATE attendance_records SET check_in_distance_m=$1, check_in_location_verified=$2, check_in_place=$3 WHERE id=$4`,
          [n.distanceM, n.withinAny, n.wpName, recordId]
        );
      } catch (e: any) { console.error('[출근 거리계산 실패]', e.message); }
      try {
        const { rows: slotRows } = await pool.query(
          'SELECT 1 FROM random_location_checks WHERE user_id=$1 AND date=$2 LIMIT 1', [userId, date]
        );
        if (slotRows.length === 0) {
          const { rows: u } = await pool.query(
            'SELECT id, scheduled_start, scheduled_end, lunch_start, lunch_end, flex_schedule FROM users WHERE id=$1', [userId]
          );
          // 유동 근무자는 등록일에만 05시 슬롯이 생성됨(미등록일 출근은 랜덤체크 없음) → 출근 시 강제 생성하지 않음
          if (u[0] && !u[0].flex_schedule) await generateRandomCheckSlotsForUser(u[0], date, true, true); // onlyFuture + force
        }
      } catch (e: any) { console.error('[출근 시 랜덤슬롯 생성 실패]', e.message); }
    })();
  }
);

// GET /api/attendance/workplaces — 외근 목적지 자동완성용 근무지 목록 (근로자 접근 가능)
router.get('/workplaces', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query('SELECT id, name FROM workplaces WHERE is_active=TRUE ORDER BY name');
  res.json({ workplaces: rows });
});

// POST /api/attendance/outing/start
router.post('/outing/start', requireAuth,
  [body('lat').isFloat(), body('lng').isFloat(), body('destination').notEmpty()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }

    const { lat, lng, destination, reason, workplaceId } = req.body;
    const userId = req.user.userId;
    const date = todayKST();

    const { rows: attRows } = await pool.query(
      'SELECT id, check_in_time, check_out_time FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]
    );
    if (!attRows[0]?.check_in_time) { res.status(409).json({ error: '출근 기록이 없습니다.' }); return; }
    if (attRows[0].check_out_time) { res.status(409).json({ error: '이미 퇴근 처리되었습니다.' }); return; }

    // 등록된 근무지를 목적지로 선택한 경우 거리 계산 (직접 입력이면 거리 없음)
    let wpId: string | null = null;
    let distanceM: number | null = null;
    if (workplaceId) {
      const { rows: wp } = await pool.query('SELECT id, lat, lng FROM workplaces WHERE id=$1 AND is_active=TRUE', [workplaceId]);
      if (wp[0]) { wpId = wp[0].id; distanceM = haversineDistanceMeters(lat, lng, wp[0].lat, wp[0].lng); }
    }

    // 이동 중이던(종료되지 않은) 외근은 자동 종료 후 새 외근 시작 (장소를 옮겨다니며 연속 외근 가능)
    await pool.query('UPDATE outing_records SET end_time=now() WHERE attendance_record_id=$1 AND end_time IS NULL', [attRows[0].id]);

    const { rows } = await pool.query(
      `INSERT INTO outing_records (attendance_record_id, user_id, start_time, start_lat, start_lng, destination, reason, workplace_id, distance_m)
       VALUES ($1,$2,now(),$3,$4,$5,$6,$7,$8) RETURNING id, start_time`,
      [attRows[0].id, userId, lat, lng, destination, reason || '', wpId, distanceM]
    );
    res.status(201).json({ success: true, outing: rows[0] });
  }
);

// POST /api/attendance/outing/:outingId/end — 복귀(외근 종료)
// 기본 근무지 개념 제거 후: 위치가 함께 오면 '그날 출근했던 근무지' 기준으로 거리를 계산해
// 복귀 기록을 남긴다. (출근 근무지 = 출근 당시 가장 가까웠던 근무지)
router.post('/outing/:outingId/end', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const userId = req.user.userId;
  const { lat, lng } = req.body || {};
  const { rows } = await pool.query(
    'UPDATE outing_records SET end_time=now() WHERE id=$1 AND user_id=$2 AND end_time IS NULL RETURNING id, end_time, attendance_record_id',
    [req.params.outingId, userId]
  );
  if (!rows[0]) { res.status(404).json({ error: '진행 중인 외근 기록을 찾을 수 없습니다.' }); return; }

  // 위치가 오면 '출근했던 근무지'로 복귀 거리계산 후 복귀 기록 생성
  if (typeof lat === 'number' && typeof lng === 'number') {
    try {
      const arId = rows[0].attendance_record_id;
      const { rows: ar } = await pool.query('SELECT check_in_lat, check_in_lng FROM attendance_records WHERE id=$1', [arId]);
      if (ar[0]?.check_in_lat != null) {
        const ci = await nearestWorkplace(ar[0].check_in_lat, ar[0].check_in_lng); // 출근 당시 근무지
        if (ci.wpId && ci.wpLat != null && ci.wpLng != null) {
          const d = Math.round(haversineDistanceMeters(lat, lng, ci.wpLat, ci.wpLng) * 10) / 10;
          await pool.query(
            `INSERT INTO outing_records (attendance_record_id, user_id, start_time, end_time, start_lat, start_lng, destination, workplace_id, distance_m)
             VALUES ($1,$2,now(),now(),$3,$4,$5,$6,$7)`,
            [arId, userId, lat, lng, `${ci.wpName} 복귀`, ci.wpId, d]
          );
        }
      }
    } catch (e: any) { console.error('[복귀 거리계산 실패]', e.message); }
  }
  res.json({ success: true, outing: rows[0] });
});

// POST /api/attendance/check-out
router.post('/check-out', requireAuth,
  [
    body('lat').isFloat(), body('lng').isFloat(), body('accuracyM').isFloat({ min: 0 }), body('isMocked').isBoolean(),
  ],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }

    const {
      lat, lng, accuracyM, isMocked,
      workNoteIn, workNoteInWorkplaceId, workNoteInEdited,
      workNoteOut, workNoteOutWorkplaceId,
      workNoteField, workNoteToday,
    } = req.body;
    const userId = req.user.userId;
    const date = await resolveActiveDate(userId); // 자정 넘긴 연장 시 어제(연장근무일) 기록으로

    const gps = validateGpsReport({ lat, lng, accuracyM, isMocked, maxAccuracyM: GPS_MAX_ACCURACY_M });
    if (!gps.isValid) { res.status(403).json({ error: '위치 정보 검증에 실패했습니다.', reasons: gps.reasons }); return; }

    const { rows: attRows } = await pool.query('SELECT * FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]);
    if (!attRows[0]?.check_in_time) { res.status(409).json({ error: '출근 기록이 없습니다.' }); return; }
    const record = attRows[0];
    if (record.check_out_time) { res.status(409).json({ error: '이미 퇴근 처리되었습니다.' }); return; }

    // 신버전 앱 식별: 새 퇴근 화면은 workNoteInEdited(불리언)를 항상 보낸다.
    //  구버전 앱(이 필드 없음)은 장소 id를 못 보내므로, 기존처럼 '가장 가까운 근무지'로 채워 호환을 유지한다.
    const isNewClient = (workNoteInEdited !== undefined) || (workNoteInWorkplaceId != null) || (workNoteOutWorkplaceId != null);

    // 퇴근 장소/거리:
    //  - 신버전: 등록 근무지를 고른 경우에만 '퇴근 시점 GPS' 기준 거리 계산, 미등록(직접입력·외근지)이면 거리 없음.
    //  - 구버전: 가장 가까운 등록 근무지 + 거리(기존 동작 유지).
    let coPlace: string | null;
    let coDist: number | null;
    let coVerified: boolean;
    if (isNewClient) {
      coPlace = (workNoteOut || '').trim() || null;
      coDist = null;
      coVerified = false;
      if (workNoteOutWorkplaceId) {
        const { rows: wp } = await pool.query('SELECT name, lat, lng, radius_m FROM workplaces WHERE id=$1 AND is_active=TRUE', [workNoteOutWorkplaceId]);
        if (wp[0]) {
          coPlace = wp[0].name;
          coDist = haversineDistanceMeters(lat, lng, wp[0].lat, wp[0].lng);
          coVerified = coDist <= (wp[0].radius_m || 300);
        }
      }
    } else {
      const nOut = await nearestWorkplace(lat, lng);
      coPlace = nOut.wpName;
      coDist = nOut.distanceM;
      coVerified = nOut.withinAny;
    }

    // 출근 장소 교정(근로자가 노트에서 출근 장소를 바꾼 경우에만): '출근 당시 GPS' 기준으로 재계산.
    if (workNoteInEdited) {
      let ciPlace: string | null = (workNoteIn || '').trim() || null;
      let ciDist: number | null = null;
      let ciVerified = false;
      if (workNoteInWorkplaceId) {
        const { rows: wp } = await pool.query('SELECT name, lat, lng, radius_m FROM workplaces WHERE id=$1 AND is_active=TRUE', [workNoteInWorkplaceId]);
        if (wp[0] && record.check_in_lat != null && record.check_in_lng != null) {
          ciPlace = wp[0].name;
          ciDist = haversineDistanceMeters(record.check_in_lat, record.check_in_lng, wp[0].lat, wp[0].lng);
          ciVerified = ciDist <= (wp[0].radius_m || 300);
        }
      }
      await pool.query(
        'UPDATE attendance_records SET check_in_place=$1, check_in_distance_m=$2, check_in_location_verified=$3 WHERE id=$4',
        [ciPlace, ciDist, ciVerified, record.id]
      );
    }

    // 조퇴 판정 기준 퇴근시각: 유동 근무자는 '해당일 등록 일정', 그 외는 고정 퇴근시각.
    //   유동 근무자가 미등록일 출근이면 기준이 없어 조퇴 판정하지 않는다.
    const { rows: userRows } = await pool.query('SELECT scheduled_end, flex_schedule FROM users WHERE id=$1', [userId]);
    let baseEnd: string | null;
    if (userRows[0]?.flex_schedule) {
      const { rows: ws } = await pool.query("SELECT to_char(end_time,'HH24:MI') AS e FROM worker_schedules WHERE user_id=$1 AND work_date=$2", [userId, date]);
      baseEnd = ws[0]?.e ?? null;
    } else {
      baseEnd = record.temp_time_change_status === 'approved' && record.temp_time_change_requested_end
        ? record.temp_time_change_requested_end.slice(0, 5)
        : userRows[0]?.scheduled_end?.slice(0, 5) || '18:00';
    }
    // 자정 넘긴 연장으로 '어제' 기록에 퇴근하는 경우(새벽 퇴근)엔 조퇴로 보지 않는다.
    const isOvernightCheckout = date !== todayKST();
    const isEarlyLeave = !isOvernightCheckout && baseEnd != null && nowHHMM() < baseEnd;
    const newStatus = isEarlyLeave ? (record.status === '지각' ? '지각조퇴' : '조퇴') : record.status;

    const workMinutes = Math.round((Date.now() - new Date(record.check_in_time).getTime()) / 60000);

    // 진행 중인 외출 기록 자동 종료
    await pool.query('UPDATE outing_records SET end_time=now() WHERE attendance_record_id=$1 AND end_time IS NULL', [record.id]);

    const { rows } = await pool.query(
      `UPDATE attendance_records
       SET check_out_time=now(), check_out_lat=$1, check_out_lng=$2, check_out_is_field=FALSE,
           check_out_distance_m=$3, check_out_location_verified=$11, check_out_place=$12,
           work_note_in=COALESCE(NULLIF($4,''), work_note_in),
           work_note_out=COALESCE(NULLIF($5,''), work_note_out),
           work_note_field=COALESCE(NULLIF($6,''), work_note_field),
           work_note_today=COALESCE(NULLIF($7,''), work_note_today),
           daily_report=COALESCE(NULLIF($7,''), daily_report),
           status=$8, work_minutes=$9
       WHERE id=$10 AND check_out_time IS NULL RETURNING id, check_out_time, status`,
      [lat, lng, coDist, workNoteIn || '', workNoteOut || '', workNoteField || '', workNoteToday || '', newStatus, workMinutes, record.id, coVerified, coPlace]
    );
    // 동시 요청 레이스 방어: 위 가드와 SELECT 사이에 다른 요청이 먼저 퇴근 처리했으면 0행 → 덮어쓰지 않고 중단.
    if (!rows[0]) { res.status(409).json({ error: '이미 퇴근 처리되었습니다.' }); return; }
    res.json({ success: true, record: rows[0], message: '오늘 하루 수고하셨습니다.' });
  }
);

// POST /api/attendance/recheck-in — 재출근: 당일 '퇴근'만 취소하고 다시 근무중 상태로.
//  · 출근시각(check_in_time)·지각판정은 그대로 유지 → 집계/리포트 코드 영향 없음(하루 1행 모델 유지).
//  · 퇴근 관련 필드와 work_minutes만 비우고, 조퇴/지각조퇴 상태는 정상/지각으로 되돌린다.
//  · 근무노트(work_note_today)에 '**HH:MM 퇴근하여 HH:MM 재출근'을 자동 추가.
//    (최종 퇴근 시 OutForm이 기존 노트를 미리 채워 다시 저장하므로 이 기록은 보존됨)
router.post('/recheck-in', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const userId = req.user.userId;
  const date = await resolveActiveDate(userId);

  const { rows: attRows } = await pool.query('SELECT * FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]);
  const record = attRows[0];
  if (!record?.check_in_time) { res.status(409).json({ error: '출근 기록이 없습니다.' }); return; }
  if (!record.check_out_time) { res.status(409).json({ error: '퇴근 상태가 아닙니다.' }); return; }

  // 상태 되돌림: 조퇴→정상, 지각조퇴→지각 (지각·정상은 유지)
  const revertedStatus = record.status === '조퇴' ? '정상'
    : record.status === '지각조퇴' ? '지각'
      : record.status;

  // 근무노트 자동 기록: '**HH:MM 퇴근하여 HH:MM 재출근'
  const outHHMM = new Date(record.check_out_time).toLocaleTimeString('en-GB', { timeZone: 'Asia/Seoul', hour12: false }).slice(0, 5);
  const marker = `**${outHHMM} 퇴근하여 ${nowHHMM()} 재출근`;
  const prev = (record.work_note_today || '').trim();
  const newNote = prev ? `${prev}\n${marker}` : marker;

  const { rows } = await pool.query(
    `UPDATE attendance_records
       SET check_out_time=NULL, check_out_lat=NULL, check_out_lng=NULL, check_out_is_field=FALSE,
           check_out_distance_m=NULL, check_out_location_verified=NULL, check_out_place=NULL,
           work_minutes=NULL, status=$1,
           work_note_today=$2, daily_report=$2
     WHERE id=$3 AND check_out_time IS NOT NULL
     RETURNING id, check_in_time, status`,
    [revertedStatus, newNote, record.id]
  );
  // 레이스 방어: 가드와 UPDATE 사이에 다른 요청이 처리했으면 0행
  if (!rows[0]) { res.status(409).json({ error: '퇴근 상태가 아닙니다.' }); return; }
  res.json({ success: true, record: rows[0], message: '재출근 처리되었습니다.' });
});

// PUT /api/attendance/work-note — 당일 근무노트 상시 작성/수정 (출근 후 언제든, 퇴근 후에도 당일 내 수정 가능)
router.put('/work-note', requireAuth,
  [
    body('workNoteToday').notEmpty().withMessage('오늘 한 업무를 입력해주세요.'),
  ],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }

    const { workNoteToday, workNoteField } = req.body;
    const userId = req.user.userId;
    const date = await resolveActiveDate(userId); // 자정 넘긴 연장 시 어제 기록

    const { rows: attRows } = await pool.query('SELECT id, check_in_time FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]);
    if (!attRows[0]?.check_in_time) { res.status(409).json({ error: '출근 기록이 없습니다.' }); return; }

    const { rows } = await pool.query(
      `UPDATE attendance_records
       SET work_note_today=$1, daily_report=$1,
           work_note_field=COALESCE(NULLIF($2,''), work_note_field)
       WHERE id=$3 RETURNING work_note_today, work_note_field`,
      [workNoteToday, workNoteField || '', attRows[0].id]
    );
    res.json({ success: true, noteToday: rows[0].work_note_today, noteField: rows[0].work_note_field });
  }
);

// GET /api/attendance/today
router.get('/today', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const date = await resolveActiveDate(req.user.userId); // 자정 넘긴 연장 시 어제 기록을 활성으로
  const [{ rows: attRows }, { rows: userRows }] = await Promise.all([
    pool.query(`SELECT * FROM attendance_records WHERE user_id=$1 AND date=$2`, [req.user.userId, date]),
    pool.query(`SELECT u.scheduled_start, u.scheduled_end, u.irregular_worker, u.flex_schedule, w.name AS workplace_name, w.radius_m
                FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id WHERE u.id=$1`, [req.user.userId]),
  ]);

  const flexSchedule = !!userRows[0]?.flex_schedule;
  // 유동 근무자: 오늘(활성일) 등록한 근무 일정이 있으면 그 시간을 사용
  let flexToday: { start: string; end: string } | null = null;
  if (flexSchedule) {
    const { rows: ws } = await pool.query(
      `SELECT to_char(start_time,'HH24:MI') AS s, to_char(end_time,'HH24:MI') AS e
         FROM worker_schedules WHERE user_id=$1 AND work_date=$2`, [req.user.userId, date]);
    if (ws[0]) flexToday = { start: ws[0].s, end: ws[0].e };
  }

  const schedule = {
    start: flexSchedule ? (flexToday?.start ?? null) : (userRows[0]?.scheduled_start?.slice(0, 5) || '09:00'),
    end: flexSchedule ? (flexToday?.end ?? null) : (userRows[0]?.scheduled_end?.slice(0, 5) || '18:00'),
    workplaceName: userRows[0]?.workplace_name || null,
    radiusM: userRows[0]?.radius_m || 300,
  };

  // 알림용: 비정기 근무자 여부 + 오늘이 근무일인지
  //  유동 근무자: 오늘 등록 일정이 있어야 근무일. 그 외: 주말·공휴일 제외 평일.
  const irregularWorker = !!userRows[0]?.irregular_worker;
  const [yy, mm, dd] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(yy, mm - 1, dd, 12)).getUTCDay();
  const isWorkday = flexSchedule ? !!flexToday : (dow !== 0 && dow !== 6 && !isHoliday(date));

  const att = attRows[0];
  if (!att) { res.json({ record: null, schedule, irregularWorker, isWorkday, flexSchedule }); return; }

  const { rows: outingRows } = await pool.query(
    `SELECT id, start_time, end_time, destination, reason, start_lat, start_lng
     FROM outing_records WHERE attendance_record_id=$1 ORDER BY start_time`,
    [att.id]
  );

  const record = {
    id: att.id,
    date: att.date,
    checkIn: att.check_in_time ? {
      time: att.check_in_time,
      lat: att.check_in_lat, lng: att.check_in_lng,
      distanceM: att.check_in_distance_m,
      within: att.check_in_location_verified,
      place: att.check_in_place,
    } : null,
    checkOut: att.check_out_time ? {
      time: att.check_out_time,
      lat: att.check_out_lat, lng: att.check_out_lng,
      distanceM: att.check_out_distance_m,
      within: att.check_out_location_verified,
      place: att.check_out_place,
    } : null,
    outings: outingRows.map((o: any) => ({
      id: o.id,
      startTime: o.start_time,
      endTime: o.end_time,
      destination: o.destination,
      reason: o.reason,
      startLocation: o.start_lat ? { lat: o.start_lat, lng: o.start_lng } : null,
    })),
    workMinutes: att.work_minutes ? Math.round(Number(att.work_minutes)) : null,
    status: att.status,
    leaveType: att.leave_type,
    timeChangeStatus: att.temp_time_change_status,
    noteIn: att.work_note_in,
    noteOut: att.work_note_out,
    noteField: att.work_note_field,
    noteToday: att.work_note_today,
  };
  res.json({ record, schedule, irregularWorker, isWorkday, flexSchedule });
});

// GET /api/attendance/weekly-summary
router.get('/weekly-summary', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const today = todayKST();
  // 이번 주 '일요일'(KST) ~ 오늘(KST). Postgres date_trunc('week')는 월요일 기준이라 일요일이 빠지고,
  //  CURRENT_DATE는 DB(UTC) 기준이라 KST 이른 아침에 오늘이 누락된다. 화면이 그리는 일~토 주와 동일하게
  //  일요일 시작일을 JS(KST)로 계산해 쿼리 범위로 넘긴다.
  const [y, mo, dy] = today.split('-').map(Number);
  const todayDow = new Date(Date.UTC(y, mo - 1, dy, 12)).getUTCDay(); // 0=일
  const weekStart = new Date(Date.UTC(y, mo - 1, dy - todayDow, 12)).toISOString().slice(0, 10);
  const { rows: uRows } = await pool.query('SELECT note_exempt, flex_schedule FROM users WHERE id=$1', [req.user.userId]);
  const noteExempt = !!uRows[0]?.note_exempt;
  const flex = !!uRows[0]?.flex_schedule;
  const { rows } = await pool.query(
    `SELECT date::text AS date, check_in_time, check_out_time, work_minutes, status, leave_type, work_note_today, daily_report
     FROM attendance_records WHERE user_id=$1 AND date>=$2 AND date<=$3 ORDER BY date`,
    [req.user.userId, weekStart, today]
  );

  const recByDate: Record<string, any> = {};
  for (const r of rows) recByDate[r.date] = r;
  // 유동 근무자: 이번 주 등록 일정일을 근무일로
  const flexSet = new Set<string>();
  if (flex) {
    const { rows: ws } = await pool.query("SELECT work_date::text AS d FROM worker_schedules WHERE user_id=$1 AND work_date>=$2 AND work_date<=$3", [req.user.userId, weekStart, today]);
    for (const x of ws) flexSet.add(x.d);
  }

  // 이번 주 일~토 (KST) 7일 (위에서 계산한 y/mo/dy/todayDow 재사용)
  const weekDates: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d2 = new Date(Date.UTC(y, mo - 1, dy - todayDow + i, 12));
    weekDates.push(d2.toISOString().slice(0, 10));
  }

  let totalWorkMinutes = 0, lateDays = 0, earlyLeaveDays = 0, leaveDays = 0;
  let workedDays = 0, missingIn = 0, missingOut = 0, missingNote = 0;

  const days = weekDates.map((date) => {
    const dow = new Date(date + 'T12:00:00Z').getUTCDay();
    const isWeekend = dow === 0 || dow === 6;
    const isFuture = date > today;
    const isToday = date === today;
    const isWorkday = flex ? flexSet.has(date) : (!isWeekend && !isHoliday(date));
    const r = recByDate[date];
    const k = classifyDay(r, noteExempt);

    const base: any = { date, dow, isToday, isFuture, isWorkday, off: !isWorkday, leaveType: r?.leave_type ?? null };

    if (k.isLeave) { leaveDays++; return { ...base, leave: true }; }

    if (!k.present) {
      // 근무일 미출근 → 더 이상 '출근누락'으로 집계하지 않음(중립 '미출근'). 노트누락도 집계 안 함.
      return { ...base, present: false, missing: false, absent: isWorkday && !isFuture, noteMiss: false };
    }

    const m = r.work_minutes ? Math.round(Number(r.work_minutes)) : 0;
    workedDays++;
    totalWorkMinutes += m;
    if (k.isLate) lateDays++;
    if (k.isEarlyLeave) earlyLeaveDays++;
    // 오늘은 아직 근무 중 → 퇴근·노트 누락은 다음날부터 집계(당일엔 세지도, 표시하지도 않음).
    if (k.missingOut && !isToday) missingOut++;
    if (k.missingNote && !isToday) missingNote++;
    return {
      ...base, off: false, present: true, minutesWorked: m,  // 실제 출근일은 비근무일이어도 근무로 표시
      checkInTime: r.check_in_time, checkOutTime: r.check_out_time,
      late: k.isLate, noOut: k.missingOut && !isToday, noteMiss: k.missingNote && !isToday,
    };
  });

  res.json({ workedDays, leaveDays, lateDays, earlyLeaveDays, missingIn, missingOut, missingNote, totalWorkMinutes, days });
});

// GET /api/attendance/monthly-summary
router.get('/monthly-summary', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const today = todayKST();
  const { rows: muRows } = await pool.query('SELECT note_exempt, flex_schedule FROM users WHERE id=$1', [req.user.userId]);
  const noteExempt = !!muRows[0]?.note_exempt;
  const flex = !!muRows[0]?.flex_schedule;
  const monthStart = today.slice(0, 7) + '-01';
  const { rows } = await pool.query(
    `SELECT date::text AS date, work_minutes, status, leave_type, check_in_time, check_out_time, work_note_today, daily_report FROM attendance_records
     WHERE user_id=$1 AND date>=$2 AND date<=$3`,
    [req.user.userId, monthStart, today]
  );
  const recByDate: Record<string, any> = {};
  for (const r of rows) recByDate[r.date] = r;

  // 근무일: 그 외=평일(공휴일 제외). 유동=이번 달 등록일(+실제 기록일) ≤ 오늘.
  let workdays = workdaysBetween(monthStart, today);
  if (flex) {
    const { rows: ws } = await pool.query('SELECT work_date::text AS d FROM worker_schedules WHERE user_id=$1 AND work_date>=$2 AND work_date<=$3', [req.user.userId, monthStart, today]);
    workdays = [...new Set([...ws.map((x: any) => x.d), ...rows.filter((r: any) => r.check_in_time || r.leave_type).map((r: any) => r.date)])].sort();
  }
  let totalWorkMinutes = 0, lateDays = 0, earlyLeaveDays = 0, leaveDays = 0;
  let workedDays = 0, missingIn = 0, missingOut = 0, missingNote = 0;

  for (const day of workdays) {
    const r = recByDate[day];
    const k = classifyDay(r, noteExempt);
    if (k.isLeave) { leaveDays++; continue; }
    if (!k.present) { continue; } // 근무일 미출근 → 집계 제외(중립 '미출근')
    workedDays++;
    totalWorkMinutes += r.work_minutes ? Math.round(Number(r.work_minutes)) : 0;
    if (k.isLate) lateDays++;
    if (k.isEarlyLeave) earlyLeaveDays++;
    // 오늘은 아직 근무 중 → 퇴근·노트 누락은 다음날부터 집계.
    if (k.missingOut && day !== today) missingOut++;
    if (k.missingNote && day !== today) missingNote++;
  }
  res.json({ workedDays, leaveDays, lateDays, earlyLeaveDays, missingIn, missingOut, missingNote, totalWorkMinutes });
});

// GET /api/attendance/history
router.get('/history', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const userId = req.user.userId;
  const toDate = (req.query.to as string) || todayKST();
  const d = new Date(toDate + 'T00:00:00+09:00');
  d.setDate(d.getDate() - 89);
  const fromDate = (req.query.from as string) || d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });

  const { rows } = await pool.query(
    `SELECT date::text AS date, check_in_time, check_out_time, work_minutes, status,
            leave_type, work_note_in, work_note_out, work_note_field, work_note_today,
            check_in_distance_m, check_out_distance_m
     FROM attendance_records WHERE user_id=$1 AND date>=$2 AND date<=$3
     ORDER BY date DESC`,
    [userId, fromDate, toDate]
  );

  const recByDate: Record<string, any> = {};
  for (const r of rows) recByDate[r.date] = r;

  // Include all workdays (even without records) + weekend days that have records
  const wdays = workdaysBetween(fromDate, toDate);
  const wdaySet = new Set(wdays);
  const weekendWithRec = Object.keys(recByDate).filter(date => !wdaySet.has(date)).sort();
  const allDays = [...wdays, ...weekendWithRec].sort().reverse(); // newest first

  const records = allDays.map((date) => {
    const r = recByDate[date];
    if (!r) return { date, checkIn: null, checkOut: null, workMinutes: null, status: null, leaveType: null, noteIn: null, noteOut: null, noteField: null, noteToday: null };
    return {
      date: r.date,
      checkIn: r.check_in_time ? { time: r.check_in_time, distanceM: r.check_in_distance_m } : null,
      checkOut: r.check_out_time ? { time: r.check_out_time, distanceM: r.check_out_distance_m } : null,
      workMinutes: r.work_minutes ? Math.round(Number(r.work_minutes)) : null,
      status: r.status,
      leaveType: r.leave_type,
      noteIn: r.work_note_in,
      noteOut: r.work_note_out,
      noteField: r.work_note_field,
      noteToday: r.work_note_today,
    };
  });
  res.json({ records });
});

// POST /api/attendance/time-change-request
router.post('/time-change-request', requireAuth,
  [body('requestedEnd').matches(/^\d{2}:\d{2}$/), body('reason').notEmpty()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }
    const { requestedEnd, reason } = req.body;
    const { rows } = await pool.query(
      `UPDATE attendance_records SET temp_time_change_requested_end=$1, temp_time_change_reason=$2,
         temp_time_change_status='pending', temp_time_change_at=now()
       WHERE user_id=$3 AND date=$4 RETURNING id`,
      [requestedEnd, reason, req.user.userId, todayKST()]
    );
    if (!rows[0]) { res.status(404).json({ error: '오늘 출근 기록이 없습니다.' }); return; }
    res.status(201).json({ success: true });
  }
);

// ── 연장 근무 신청 (근로자) ─────────────────────────────────────────
// 규칙: 신청·삭제 = 연장일 '당일 이전'만, 수정 = 연장일 +2일까지(수정 시 재승인 → pending)
const OT_TIME = /^\d{2}:\d{2}$/;
function daysBetweenKST(dateStr: string): number {
  // (work_date - today) in days, KST 자정 기준
  const today = todayKST();
  const a = new Date(today + 'T00:00:00Z').getTime();
  const b = new Date(dateStr + 'T00:00:00Z').getTime();
  return Math.round((b - a) / 86400000);
}

// 해당일의 '본래 퇴근시각'(HH:MM): 유동 근무자는 그날 등록 일정의 종료, 없으면 고정 퇴근시각.
async function effectiveEndHHMM(userId: string, date: string): Promise<string> {
  const { rows: u } = await pool.query('SELECT scheduled_end, flex_schedule FROM users WHERE id=$1', [userId]);
  if (u[0]?.flex_schedule) {
    const { rows: ws } = await pool.query("SELECT to_char(end_time,'HH24:MI') AS e FROM worker_schedules WHERE user_id=$1 AND work_date=$2", [userId, date]);
    if (ws[0]) return ws[0].e;
  }
  return u[0]?.scheduled_end ? String(u[0].scheduled_end).slice(0, 5) : '18:00';
}

// 연장근무 신청(대기) 발생 시 담당 승인자(팀장/본부장)의 근로자앱으로 푸시.
//  일반 근로자 신청 → 담당 팀의 팀장 / 팀장 신청 → 담당 본부의 본부장. 본부장 신청(자동승인)은 알림 없음.
async function notifyOvertimeApprovers(userId: string): Promise<void> {
  if (!fcmEnabled()) return;
  try {
    const { rows: a } = await pool.query('SELECT name, team, division FROM users WHERE id=$1', [userId]);
    if (!a[0]) return;
    const lvl = await applicantLevel(userId);
    if (lvl === 'director') return; // 자동승인 → 알림 대상 아님
    const targetRole = lvl === 'worker' ? 'teamlead' : 'director';
    const scopeCol = lvl === 'worker' ? 'scope_teams' : 'scope_divisions';
    const scopeVal = lvl === 'worker' ? a[0].team : a[0].division;
    if (!scopeVal) return;
    // 담당 승인자 admin_device ↔ 그 사람의 근로자 계정(이름+본인휴대) → fcm_token
    const { rows } = await pool.query(
      `SELECT DISTINCT uu.fcm_token
         FROM admin_devices ad
         JOIN users uu ON replace(uu.name,' ','')=replace(ad.device_name,' ','')
                      AND regexp_replace(uu.phone,'\\D','','g')=regexp_replace(COALESCE(ad.personal_phone,''),'\\D','','g')
        WHERE $1 = ANY(ad.roles) AND $2 = ANY(ad.${scopeCol})
          AND uu.is_active=TRUE AND uu.fcm_token IS NOT NULL`,
      [targetRole, scopeVal]
    );
    const msg = `${a[0].name}님이 연장 근무 신청 승인을 기다리고 있습니다.`;
    for (const r of rows) await sendNotification(r.fcm_token, 'TimeCard', msg);
  } catch (e: any) { console.error('[연장 승인 알림 실패]', e.message); }
}

// GET /api/attendance/approver-status — 내가 승인자(팀장/본부장)인지 + 승인 대기 건수
router.get('/approver-status', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const prof = await getApproverProfileByUser(req.user.userId);
  if (!prof.isApprover) { res.json({ isApprover: false, pendingCount: 0 }); return; }
  const { rows } = await pool.query(
    `SELECT u.name AS worker_name, u.phone, u.team, u.division
       FROM overtime_requests o JOIN users u ON u.id=o.user_id
      WHERE o.status='pending' AND u.is_active=TRUE`
  );
  const map = await buildApplicantLevelMap();
  let pendingCount = 0;
  for (const r of rows) if (canApproveFor(prof, levelOf(map, r), r)) pendingCount++;
  res.json({ isApprover: true, pendingCount });
});

// GET /api/attendance/overtime — 내 연장근무 신청 목록(예정·최근)
router.get('/overtime', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query(
    `SELECT id, work_date::text AS work_date, to_char(start_time,'HH24:MI') AS start_time,
            to_char(end_time,'HH24:MI') AS end_time, place, workplace_id, purpose, status, reject_reason
       FROM overtime_requests WHERE user_id=$1
      ORDER BY work_date DESC, start_time`,
    [req.user.userId]
  );
  res.json({ overtime: rows });
});

// POST /api/attendance/overtime — 신청 (연장일 당일 이전만)
router.post('/overtime', requireAuth,
  [body('workDate').matches(/^\d{4}-\d{2}-\d{2}$/), body('startTime').matches(OT_TIME),
   body('endTime').matches(OT_TIME), body('place').notEmpty(), body('purpose').notEmpty()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }
    const { workDate, startTime, endTime, place, purpose, workplaceId } = req.body;
    const d0 = daysBetweenKST(workDate);
    if (d0 < 0) { res.status(400).json({ error: '지난 날짜에는 신청할 수 없습니다.' }); return; }
    if (d0 === 0) {
      // 당일: 본래 근무 종료시간(정규 퇴근) 전까지만 신청 가능 (유동 근무자는 그날 등록 종료 기준)
      const se = await effectiveEndHHMM(req.user.userId, workDate);
      if (nowHHMM() >= se) { res.status(400).json({ error: '연장 근무 신청은 본래 근무시간 이내(정규 퇴근 전)에만 가능합니다.' }); return; }
    }
    // 종료<시작은 자정을 넘긴 연장(허용). 같은 시각(0시간)만 차단.
    if (endTime === startTime) { res.status(400).json({ error: '종료 시간과 시작 시간이 같을 수 없습니다.' }); return; }
    // 본부장(상위 없음) 신청은 자동 승인
    const lvl = await applicantLevel(req.user.userId);
    const autoApprove = lvl === 'director';
    try {
      const { rows } = await pool.query(
        `INSERT INTO overtime_requests (user_id, work_date, start_time, end_time, place, workplace_id, purpose, status, decided_by_name, decided_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [req.user.userId, workDate, startTime, endTime, String(place).trim(), workplaceId || null, String(purpose).trim(),
         autoApprove ? 'approved' : 'pending', autoApprove ? '자동 승인' : null, autoApprove ? new Date() : null]
      );
      if (!autoApprove) void notifyOvertimeApprovers(req.user.userId); // 담당 팀장/본부장에게 승인 대기 알림
      res.status(201).json({ success: true, id: rows[0].id, autoApproved: autoApprove });
    } catch (e: any) {
      if (e.code === '23505') { res.status(409).json({ error: '해당 날짜에 이미 연장 근무 신청이 있습니다.' }); return; }
      throw e;
    }
  }
);

// PUT /api/attendance/overtime/:id — 수정 (연장일 +2일까지, 수정 시 재승인)
router.put('/overtime/:id', requireAuth,
  [body('startTime').matches(OT_TIME), body('endTime').matches(OT_TIME), body('place').notEmpty(), body('purpose').notEmpty()],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }
    const { startTime, endTime, place, purpose, workplaceId } = req.body;
    // 종료<시작은 자정을 넘긴 연장(허용). 같은 시각(0시간)만 차단.
    if (endTime === startTime) { res.status(400).json({ error: '종료 시간과 시작 시간이 같을 수 없습니다.' }); return; }
    const { rows: cur } = await pool.query('SELECT work_date::text AS work_date FROM overtime_requests WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
    if (!cur[0]) { res.status(404).json({ error: '신청 내역을 찾을 수 없습니다.' }); return; }
    if (daysBetweenKST(cur[0].work_date) < -2) { res.status(400).json({ error: '수정은 연장일 +2일까지만 가능합니다.' }); return; }
    const lvl = await applicantLevel(req.user.userId);
    const autoApprove = lvl === 'director';
    await pool.query(
      `UPDATE overtime_requests
         SET start_time=$1, end_time=$2, place=$3, workplace_id=$4, purpose=$5,
             status=$8, reject_reason=NULL, decided_by=NULL, decided_by_name=$9, decided_at=$10, updated_at=now()
       WHERE id=$6 AND user_id=$7`,
      [startTime, endTime, String(place).trim(), workplaceId || null, String(purpose).trim(), req.params.id, req.user.userId,
       autoApprove ? 'approved' : 'pending', autoApprove ? '자동 승인' : null, autoApprove ? new Date() : null]
    );
    if (!autoApprove) void notifyOvertimeApprovers(req.user.userId); // 수정 재승인 → 담당 승인자 알림
    res.json({ success: true });
  }
);

// DELETE /api/attendance/overtime/:id — 삭제 (연장일 당일 이전만)
router.delete('/overtime/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { rows: cur } = await pool.query('SELECT work_date::text AS work_date FROM overtime_requests WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
  if (!cur[0]) { res.status(404).json({ error: '신청 내역을 찾을 수 없습니다.' }); return; }
  const dd = daysBetweenKST(cur[0].work_date);
  if (dd < 0) { res.status(400).json({ error: '연장 근무일이 지나 삭제할 수 없습니다.' }); return; }
  if (dd === 0) {
    const se = await effectiveEndHHMM(req.user.userId, cur[0].work_date);
    if (nowHHMM() >= se) { res.status(400).json({ error: '삭제는 본래 근무시간 이내(정규 퇴근 전)에만 가능합니다.' }); return; }
  }
  await pool.query('DELETE FROM overtime_requests WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
  res.json({ success: true });
});

// ── 유동 근무시간: 근무 관리(근로자 본인 일정) ────────────────────────────
// 등록·수정·삭제 허용 범위: 내일(+1) ~ +30일. 오늘·과거 불가. 유동 근무시간 대상자만.
const FLEX_MIN_DAYS = 1, FLEX_MAX_DAYS = 30;
async function isFlexWorker(userId: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT flex_schedule FROM users WHERE id=$1', [userId]);
  return !!rows[0]?.flex_schedule;
}

// GET /api/attendance/schedules?from=&to= — 내 근무 일정 목록
router.get('/schedules', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { from, to } = req.query;
  const params: any[] = [req.user.userId];
  let where = 'user_id=$1';
  if (from) { params.push(from); where += ` AND work_date>=$${params.length}`; }
  if (to)   { params.push(to);   where += ` AND work_date<=$${params.length}`; }
  const { rows } = await pool.query(
    `SELECT id, work_date::text AS work_date, to_char(start_time,'HH24:MI') AS start_time,
            to_char(end_time,'HH24:MI') AS end_time
       FROM worker_schedules WHERE ${where} ORDER BY work_date`, params);
  res.json({ schedules: rows });
});

// POST /api/attendance/schedules — 여러 날 일괄 등록/갱신 (upsert)
//   body: { schedules: [{ workDate, startTime, endTime }, ...] }
router.post('/schedules', requireAuth, async (req: Request, res: Response): Promise<void> => {
  if (!(await isFlexWorker(req.user.userId))) { res.status(403).json({ error: '유동 근무시간 대상자만 근무 일정을 등록할 수 있습니다.' }); return; }
  const list: any[] = Array.isArray(req.body.schedules) ? req.body.schedules : [];
  if (!list.length) { res.status(400).json({ error: '등록할 일정이 없습니다.' }); return; }
  let success = 0; const failed: any[] = [];
  for (const s of list) {
    const workDate = String(s.workDate || '');
    const startTime = String(s.startTime || ''), endTime = String(s.endTime || '');
    if (!OT_TIME.test(startTime) || !OT_TIME.test(endTime)) { failed.push({ workDate, reason: '시간 형식 오류' }); continue; }
    if (endTime <= startTime) { failed.push({ workDate, reason: '퇴근 시간이 출근 시간보다 늦어야 합니다.' }); continue; }
    const d = daysBetweenKST(workDate);
    if (Number.isNaN(d) || d < FLEX_MIN_DAYS || d > FLEX_MAX_DAYS) { failed.push({ workDate, reason: '내일~+30일만 등록할 수 있습니다.' }); continue; }
    try {
      await pool.query(
        `INSERT INTO worker_schedules (user_id, work_date, start_time, end_time)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, work_date) DO UPDATE SET start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time, updated_at=now()`,
        [req.user.userId, workDate, startTime, endTime]);
      success++;
    } catch (e: any) { failed.push({ workDate, reason: e.message }); }
  }
  res.status(201).json({ success, failed });
});

// PUT /api/attendance/schedules/:id — 한 건 수정
router.put('/schedules/:id', requireAuth,
  [body('startTime').matches(OT_TIME), body('endTime').matches(OT_TIME)],
  async (req: Request, res: Response): Promise<void> => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) { res.status(400).json({ errors: errors.array() }); return; }
    const { startTime, endTime } = req.body;
    if (endTime <= startTime) { res.status(400).json({ error: '퇴근 시간이 출근 시간보다 늦어야 합니다.' }); return; }
    const { rows: cur } = await pool.query('SELECT work_date::text AS work_date FROM worker_schedules WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
    if (!cur[0]) { res.status(404).json({ error: '일정을 찾을 수 없습니다.' }); return; }
    const d = daysBetweenKST(cur[0].work_date);
    if (d < FLEX_MIN_DAYS || d > FLEX_MAX_DAYS) { res.status(400).json({ error: '내일~+30일 일정만 수정할 수 있습니다.' }); return; }
    await pool.query('UPDATE worker_schedules SET start_time=$1, end_time=$2, updated_at=now() WHERE id=$3 AND user_id=$4',
      [startTime, endTime, req.params.id, req.user.userId]);
    res.json({ success: true });
  }
);

// DELETE /api/attendance/schedules/:id — 한 건 삭제
router.delete('/schedules/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { rows: cur } = await pool.query('SELECT work_date::text AS work_date FROM worker_schedules WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
  if (!cur[0]) { res.status(404).json({ error: '일정을 찾을 수 없습니다.' }); return; }
  const d = daysBetweenKST(cur[0].work_date);
  if (d < FLEX_MIN_DAYS || d > FLEX_MAX_DAYS) { res.status(400).json({ error: '내일~+30일 일정만 삭제할 수 있습니다.' }); return; }
  await pool.query('DELETE FROM worker_schedules WHERE id=$1 AND user_id=$2', [req.params.id, req.user.userId]);
  res.json({ success: true });
});

export default router;
