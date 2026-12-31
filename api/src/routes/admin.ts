import { Router, Request, Response } from 'express';
import bcrypt from 'bcrypt';
import { pool } from '../db/pool';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { workdaysBetween, refreshHolidayCache } from '../utils/holidays';
import { classifyDay, leaveCountsAsCheckIn, leaveCountsAsCheckOut, leaveCountsAsNote } from '../utils/attendanceKpi';
import { generateRandomCheckSlotsForUser } from '../jobs/scheduler';
import jwt from 'jsonwebtoken';
import { buildIndividualReport } from '../services/reportBuilder';
import { sendReportLink, sendAdminDeviceInvite, sendFreeMessage } from '../services/reportSender';
import { invalidateTemplateCache } from '../services/messageTemplates';
import { VALID_PERMS, VALID_ROLES, normalizePerms, normalizeRoles } from '../utils/permissions';
import { buildApplicantLevelMap, levelOf, canApproveFor } from '../utils/overtimeApproval';
import { haversineDistanceMeters } from '../utils/geo';
import multer from 'multer';

const router = Router();
// 자율 메시지 첨부 업로드 (메모리 저장, 20MB 제한)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const ALLOWED_ATTACH = new Set(['application/pdf', 'image/png', 'image/jpeg']);
router.use(requireAuth, requireAdmin);

// 유지해야 하는 최소 권한자 그룹(관리자명) 수
const MIN_AUTHORITY_GROUPS = 3;

// 관리자 요청마다 '이 기기'의 등록·승인 여부와 권한(권한자/권한키/권한팀)을 한 번에 읽어 붙인다.
// - 삭제/승인취소된 기기는 접근토큰이 남아 있어도 즉시 차단(재로그인 필요)
// - 세부 쓰기 권한(permissions)은 엔드포인트별로 requirePerm으로 확인한다.
router.use(async (req: Request, res: Response, next): Promise<void> => {
  // 구버전 토큰(기기정보 없음)은 권한 없이 읽기전용으로 제한(권한 상승 방지). 재로그인 시 정상 권한.
  if (!req.user.deviceId) { (req as any).adminDevice = { isAuthority: false, permissions: [], roles: [], scopeTeams: [], scopeDivisions: [], scopeCorps: [] }; next(); return; }
  try {
    const { rows } = await pool.query(
      'SELECT is_approved, is_authority, permissions, roles, scope_teams, scope_divisions, scope_corps, device_name FROM admin_devices WHERE user_id=$1 AND device_id=$2',
      [req.user.userId, req.user.deviceId]
    );
    const d = rows[0];
    if (!d || !d.is_approved) {
      res.status(401).json({ error: '기기 등록이 해제되었습니다. 다시 로그인해주세요.' });
      return;
    }
    const roles: string[] = d.roles || [];
    // 역할별로 해당 범위 컬럼만 유효하게 적용.
    const rawTeams: string[] = (roles.includes('teamlead') || roles.includes('general')) ? (d.scope_teams || []) : [];
    const scopeTeams = rawTeams.filter((t) => t && t !== '전체');
    const scopeDivisions = roles.includes('director') ? (d.scope_divisions || []) : [];
    const scopeCorps = roles.includes('hr') ? (d.scope_corps || []) : [];
    (req as any).adminDevice = {
      isAuthority: !!d.is_authority,
      permissions: d.permissions || [],
      roles,
      deviceName: d.device_name || null,
      scopeTeams, scopeDivisions, scopeCorps,
    };
    next();
  } catch (e) { next(e as any); }
});

// 관리자 작업 기록(감사 로그). 실패해도 본 작업에는 영향 없음.
async function logAudit(req: Request, action: string, entity: string, targetName?: string | null, detail?: string | null): Promise<void> {
  try {
    const ad = (req as any).adminDevice;
    await pool.query(
      'INSERT INTO audit_logs (admin_name, device_id, action, entity, target_name, detail) VALUES ($1,$2,$3,$4,$5,$6)',
      [ad?.deviceName || null, req.user.deviceId || null, action, entity, targetName || null, detail || null]
    );
  } catch (e: any) { console.error('[audit]', e.message); }
}

// 이 요청을 보낸 기기가 '권한자'인지 (미들웨어에서 붙인 req.adminDevice 사용)
async function reqIsAuthority(req: Request): Promise<boolean> {
  return !!(req as any).adminDevice?.isAuthority;
}

// 세부 "쓰기" 권한 보유 여부. 권한자는 전부 허용.
//  - 'general'(일반) 역할은 읽기 전용 → 모든 쓰기 차단.
//  - 'settings'(설정) 쓰기는 hr 역할 또는 권한자만 유효.
function hasPerm(req: Request, key: string): boolean {
  const ad = (req as any).adminDevice;
  if (!ad) return false;
  if (ad.isAuthority) return true;
  const roles: string[] = ad.roles || [];
  if (roles.length === 0) return false;         // 보류(역할 없음) = 아무것도 못 함(읽기도 불가)
  if (roles.includes('general')) return false;  // 일반 = 읽기 전용
  const p: string[] = ad.permissions || [];
  if (key === 'settings') return roles.includes('hr') && p.includes('settings');
  return p.includes(key);
}

// 리포트 발송 권한: hr(인적자원팀) 역할 또는 권한자만. (쓰기 권한 키와 무관한 별도 규칙)
function canSendReport(req: Request): boolean {
  const ad = (req as any).adminDevice;
  if (!ad) return false;
  return !!ad.isAuthority || (ad.roles || []).includes('hr');
}
// 권한 없으면 403 응답 후 false 반환.
function requirePerm(req: Request, res: Response, key: string): boolean {
  if (hasPerm(req, key)) return true;
  res.status(403).json({ error: '권한이 없습니다. 권한자에게 문의하세요.' });
  return false;
}
// 라우트 미들웨어로 쓰는 권한 가드
function needPerm(key: string) {
  return (req: Request, res: Response, next: any): void => {
    if (hasPerm(req, key)) { next(); return; }
    res.status(403).json({ error: '권한이 없습니다. 권한자에게 문의하세요.' });
  };
}
const permStaff = needPerm('staff');
const permSettings = needPerm('settings');

// 로그인한 관리자 기기의 열람 범위.
//  all=true  → 전체 열람(권한자).
//  all=false → teams(팀)·divisions(본부)·corps(법인)의 합집합. 모두 비면 아무것도 보지 못함(보류).
function getScope(req: Request): { all: boolean; teams: string[]; divisions: string[]; corps: string[] } {
  const ad = (req as any).adminDevice;
  if (ad?.isAuthority) return { all: true, teams: [], divisions: [], corps: [] };
  return {
    all: false,
    teams: ad?.scopeTeams || [],
    divisions: ad?.scopeDivisions || [],
    corps: ad?.scopeCorps || [],
  };
}

// 열람 범위를 SQL 조건으로. alias는 users 테이블 별칭(예: 'u'). params에 값을 push하고 조건 문자열 반환.
//  전체 열람 = 'TRUE', 범위 없음(보류) = 'FALSE'.
function scopeClause(req: Request, alias: string, params: any[]): string {
  const s = getScope(req);
  if (s.all) return 'TRUE';
  const ors: string[] = [];
  if (s.teams.length)     { params.push(s.teams);     ors.push(`${alias}.team = ANY($${params.length})`); }
  if (s.divisions.length) { params.push(s.divisions); ors.push(`${alias}.division = ANY($${params.length})`); }
  if (s.corps.length)     { params.push(s.corps);     ors.push(`${alias}.corp = ANY($${params.length})`); }
  return ors.length ? '(' + ors.join(' OR ') + ')' : 'FALSE';
}

// 근로자 한 명(행)이 열람 범위 안인지 판정.
function workerRowInScope(req: Request, row: { team?: string | null; division?: string | null; corp?: string | null }): boolean {
  const s = getScope(req);
  if (s.all) return true;
  if (row.team && s.teams.includes(row.team)) return true;
  if (row.division && s.divisions.includes(row.division)) return true;
  if (row.corp && s.corps.includes(row.corp)) return true;
  return false;
}

// 대상 직원이 권한 범위 안인지 확인. 범위 밖이면 403 응답 후 false 반환.
async function assertWorkerInScope(req: Request, res: Response, workerId: string): Promise<boolean> {
  const s = getScope(req);
  if (s.all) return true; // 권한자/전체 → 제한 없음
  const { rows } = await pool.query('SELECT team, division, corp FROM users WHERE id=$1', [workerId]);
  if (!rows[0] || !workerRowInScope(req, rows[0])) {
    res.status(403).json({ error: '권한 범위 밖 근로자입니다.' }); return false;
  }
  return true;
}

// 직원 신규 등록/재활성화 시 당일 남은 랜덤 확인 슬롯을 생성한다(실패해도 등록은 진행).
async function generateTodaySlots(
  userId: string, scheduledStart?: string, scheduledEnd?: string, lunchStart?: string, lunchEnd?: string,
  irregular?: boolean,
): Promise<void> {
  if (irregular) return; // 비정기 근무자는 랜덤 확인 대상이 아니므로 생성하지 않음
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
    await generateRandomCheckSlotsForUser(
      {
        id: userId,
        scheduled_start: scheduledStart || '09:00',
        scheduled_end: scheduledEnd || '18:00',
        lunch_start: lunchStart || '12:00',
        lunch_end: lunchEnd || '13:00',
      },
      today,
      true, // 이미 지난 시각은 제외
    );
  } catch (err: any) {
    console.error(`[랜덤체크 당일생성 실패] user=${userId}:`, err.message);
  }
}

// ── 근무지(Workplaces) CRUD ─────────────────────────────────────

// 카카오 로컬 API: 주소 → 좌표
async function geocodeAddress(address: string): Promise<{ lat: number; lng: number; road: string; zone: string } | null> {
  const key = process.env.KAKAO_REST_KEY;
  if (!key || !address) return null;
  const url = `https://dapi.kakao.com/v2/local/search/address.json?query=${encodeURIComponent(address)}`;
  const resp = await fetch(url, { headers: { Authorization: `KakaoAK ${key}` } });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    console.error('[카카오 지오코딩 오류]', resp.status, body);
    throw new Error(`카카오 API 오류 (${resp.status})${body ? ': ' + body.slice(0, 200) : ''}`);
  }
  const data: any = await resp.json();
  const doc = data.documents?.[0];
  if (!doc) return null;
  return {
    lat: parseFloat(doc.y), lng: parseFloat(doc.x),
    road: doc.road_address?.address_name || doc.address_name || address,
    zone: doc.road_address?.zone_no || '',
  };
}

router.get('/geocode', async (req: Request, res: Response): Promise<void> => {
  const address = (req.query.address as string) || '';
  if (!address) { res.status(400).json({ error: '주소가 필요합니다.' }); return; }
  if (!process.env.KAKAO_REST_KEY) { res.status(500).json({ error: '카카오 API 키가 설정되지 않았습니다.' }); return; }
  try {
    const g = await geocodeAddress(address);
    if (!g) { res.status(404).json({ error: '주소를 찾을 수 없습니다.' }); return; }
    res.json(g);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// 거래처명 + 지점명 → 표시/매칭용 name 조합
const wpFullName = (client: string, branch: string) => (branch ? `${client} ${branch}` : client);

router.get('/workplaces', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query(
    `SELECT id, name, client_name, branch_name, lat, lng, radius_m, address, postal_code, detail_address, is_active, created_at
       FROM workplaces WHERE is_active=TRUE
      ORDER BY client_name, (branch_name IS NULL) DESC, branch_name, name`
  );
  res.json({ workplaces: rows });
});

// name(조합) 중복 검사 (활성 근무지 대상). excludeId는 수정 시 자기 자신 제외.
async function workplaceDupCheck(name: string, address: string, excludeId?: string): Promise<{ name: boolean; address: boolean }> {
  const { rows } = await pool.query(
    `SELECT name, address FROM workplaces WHERE is_active=TRUE ${excludeId ? 'AND id<>$3' : ''}
       AND (name=$1 OR (address IS NOT NULL AND address=$2))`,
    excludeId ? [name, address || '', excludeId] : [name, address || '']
  );
  return { name: rows.some((r: any) => r.name === name), address: !!address && rows.some((r: any) => r.address === address) };
}

router.post('/workplaces', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const clientName = (req.body.clientName ?? req.body.name ?? '').trim();
  const branchName = (req.body.branchName ?? '').trim();
  const { lat, lng, radiusM, address, postalCode, detailAddress } = req.body;
  if (!clientName || lat == null || lng == null) { res.status(400).json({ error: '거래처명, 좌표는 필수입니다.' }); return; }
  const name = wpFullName(clientName, branchName);
  const dup = await workplaceDupCheck(name, address);
  if (dup.name || dup.address) { res.status(409).json({ error: '중복', dup }); return; }
  // 참고반경은 거래처 공통: 같은 거래처가 이미 있으면 그 반경을 따른다.
  const { rows: ex } = await pool.query('SELECT radius_m FROM workplaces WHERE is_active=TRUE AND client_name=$1 LIMIT 1', [clientName]);
  const radius = ex[0] ? ex[0].radius_m : (radiusM || 300);
  const { rows } = await pool.query(
    `INSERT INTO workplaces (name, client_name, branch_name, lat, lng, radius_m, address, postal_code, detail_address)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [name, clientName, branchName || null, lat, lng, radius, address || null, postalCode || null, detailAddress || null]
  );
  await logAudit(req, '추가', '근무지', name);
  res.status(201).json({ workplace: rows[0] });
});

// 거래처 단위 수정: 거래처명 + 참고반경을 그 거래처의 모든 지점에 일괄 적용
router.put('/workplaces/client', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const oldClientName = (req.body.oldClientName ?? '').trim();
  const clientName = (req.body.clientName ?? '').trim();
  const radiusM = parseInt(req.body.radiusM, 10) || 300;
  if (!oldClientName || !clientName) { res.status(400).json({ error: '거래처명이 필요합니다.' }); return; }
  const { rows: before } = await pool.query('SELECT radius_m FROM workplaces WHERE is_active=TRUE AND client_name=$1 LIMIT 1', [oldClientName]);
  if (!before[0]) { res.status(404).json({ error: '거래처를 찾을 수 없습니다.' }); return; }
  await pool.query(
    `UPDATE workplaces
        SET client_name=$1, radius_m=$2,
            name = CASE WHEN branch_name IS NOT NULL AND branch_name<>'' THEN $1||' '||branch_name ELSE $1 END
      WHERE is_active=TRUE AND client_name=$3`,
    [clientName, radiusM, oldClientName]
  );
  const cparts: string[] = [];
  if (oldClientName !== clientName) cparts.push(`(거래처명)${oldClientName}->${clientName}`);
  if (String(before[0].radius_m ?? '') !== String(radiusM)) cparts.push(`(참고 반경)${before[0].radius_m}->${radiusM}`);
  await logAudit(req, '수정', '근무지', clientName, cparts.join(', ') || null);
  res.json({ success: true });
});

// 단일 행(지점 또는 단일 근무지) 수정: 지점명/주소(좌표)/상세주소. (거래처명·반경은 /client에서)
router.put('/workplaces/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { rows: curRows } = await pool.query(
    'SELECT client_name, branch_name, name, radius_m, address, detail_address FROM workplaces WHERE id=$1', [req.params.id]
  );
  const cur = curRows[0];
  if (!cur) { res.status(404).json({ error: '근무지를 찾을 수 없습니다.' }); return; }
  const clientName = (req.body.clientName !== undefined ? String(req.body.clientName) : (cur.client_name || '')).trim();
  const branchName = (req.body.branchName !== undefined ? String(req.body.branchName) : (cur.branch_name || '')).trim();
  const radiusM = req.body.radiusM !== undefined ? (parseInt(req.body.radiusM, 10) || 300) : cur.radius_m;
  const { lat, lng, address, postalCode, detailAddress } = req.body;
  const name = wpFullName(clientName, branchName);
  // 중복 검사는 '이름/주소가 실제로 바뀐 경우'에만. (반경만 수정 등은 기존 값이 다른 근무지와
  //  겹쳐도 막지 않는다 — 같은 건물/동일 주소의 근무지가 있어도 반경 수정 가능해야 함)
  const nameChanged = name !== cur.name;
  const addrChanged = address !== undefined && (address || '') !== (cur.address || '');
  if (nameChanged || addrChanged) {
    const dup = await workplaceDupCheck(name, address ?? cur.address, req.params.id);
    if ((dup.name && nameChanged) || (dup.address && addrChanged)) { res.status(409).json({ error: '중복', dup }); return; }
  }
  const { rows } = await pool.query(
    `UPDATE workplaces SET name=$1, client_name=$2, branch_name=$3, radius_m=$4,
       lat=COALESCE($5,lat), lng=COALESCE($6,lng), address=$7, postal_code=$8, detail_address=$9
     WHERE id=$10 RETURNING *`,
    [name, clientName, branchName || null, radiusM, lat ?? null, lng ?? null,
     address ?? cur.address ?? null, postalCode ?? null, detailAddress ?? cur.detail_address ?? null, req.params.id]
  );
  const wparts: string[] = [];
  if ((cur.branch_name || '') !== branchName) wparts.push(`(지점명)${cur.branch_name || '-'}->${branchName || '-'}`);
  if ((cur.client_name || '') !== clientName) wparts.push(`(근무지명)${cur.client_name}->${clientName}`);
  if (address !== undefined && (cur.address || '') !== (address || '')) wparts.push(`(주소)${cur.address || '-'}->${address || '-'}`);
  await logAudit(req, '수정', '근무지', name, wparts.join(', ') || null);
  res.json({ workplace: rows[0] });
});

// 거래처 전체 삭제(비활성): 과거 기록은 그대로 보존
router.delete('/workplaces/client', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const clientName = (req.body.clientName ?? req.query.clientName ?? '').toString().trim();
  if (!clientName) { res.status(400).json({ error: '거래처명이 필요합니다.' }); return; }
  const { rowCount } = await pool.query('UPDATE workplaces SET is_active=FALSE WHERE is_active=TRUE AND client_name=$1', [clientName]);
  await logAudit(req, '삭제', '근무지', clientName, `(근무지)${clientName} 전체 ${rowCount || 0}개점`);
  res.json({ success: true, count: rowCount || 0 });
});

// 지점 다중 삭제(비활성)
router.post('/workplaces/delete-branches', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const ids: string[] = Array.isArray(req.body.ids) ? req.body.ids : [];
  if (!ids.length) { res.status(400).json({ error: '삭제할 지점이 없습니다.' }); return; }
  const { rows } = await pool.query('UPDATE workplaces SET is_active=FALSE WHERE id = ANY($1) RETURNING name', [ids]);
  const names = rows.map((r: any) => r.name);
  if (names.length) await logAudit(req, '삭제', '근무지', `${names.length}개 지점`, `(지점)${names.join(', ')} 총 ${names.length}개`);
  res.json({ success: true, count: names.length });
});

router.delete('/workplaces/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { rows: wpd } = await pool.query('UPDATE workplaces SET is_active=FALSE WHERE id=$1 RETURNING name', [req.params.id]);
  await logAudit(req, '삭제', '근무지', wpd[0]?.name);
  res.json({ success: true });
});

// 근무지 일괄 등록 (엑셀): 주소 지오코딩 + 중복검사
router.post('/workplaces/bulk', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  if (!process.env.KAKAO_REST_KEY) { res.status(500).json({ error: '카카오 API 키가 설정되지 않았습니다.' }); return; }
  const rows: any[] = Array.isArray(req.body.rows) ? req.body.rows : [];
  let success = 0; const failed: any[] = []; const okNames: string[] = [];
  // 거래처별 참고반경 캐시(공통 반경 유지). DB에 이미 있으면 그 값 우선.
  const clientRadius: Record<string, number> = {};
  for (const r of rows) {
    const clientName = (r.clientName || r.name || '').trim();
    const branchName = (r.branchName || '').trim();
    const address = (r.address || '').trim();
    const name = wpFullName(clientName, branchName);
    if (!clientName) { failed.push({ name: r.clientName || '(이름없음)', reason: '거래처명 누락' }); continue; }
    if (!address) { failed.push({ name, reason: '주소 누락' }); continue; }
    try {
      const dup = await workplaceDupCheck(name, address);
      if (dup.name && dup.address) { failed.push({ name, reason: '근무지명·주소 모두 중복' }); continue; }
      if (dup.name)    { failed.push({ name, reason: '근무지명(거래처+지점) 중복' }); continue; }
      if (dup.address) { failed.push({ name, reason: '주소 중복' }); continue; }
      const g = await geocodeAddress(address);
      if (!g) { failed.push({ name, reason: '주소 검색 실패(좌표 없음)' }); continue; }
      // 참고반경: 캐시 → DB 기존값 → 행 값 순으로 거래처 공통 유지
      let radius = clientRadius[clientName];
      if (radius === undefined) {
        const { rows: ex } = await pool.query('SELECT radius_m FROM workplaces WHERE is_active=TRUE AND client_name=$1 LIMIT 1', [clientName]);
        radius = ex[0] ? ex[0].radius_m : (parseInt(r.radiusM, 10) || 300);
        clientRadius[clientName] = radius;
      }
      await pool.query(
        `INSERT INTO workplaces (name, client_name, branch_name, lat, lng, radius_m, address, postal_code, detail_address)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [name, clientName, branchName || null, g.lat, g.lng, radius, g.road, g.zone || null, (r.detailAddress || '').trim() || null]
      );
      success++; okNames.push(name);
    } catch (e: any) { failed.push({ name, reason: e.message }); }
  }
  if (success > 0) {
    await logAudit(req, '추가', '근무지', `엑셀 일괄 ${success}개`, `(근무지)${okNames.join(', ')} 총 ${success}개점`);
  }
  res.json({ success, failed });
});

// ── 거래처 지점 자동 검색(카카오 키워드) ────────────────────────────────────
const KR_REGIONS = ['서울', '부산', '대구', '인천', '광주', '대전', '울산', '세종', '경기', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주'];

// 엄격 매칭: place_name 이 정확히 [거래처명][지점명] 2덩이이고 지점명이 '점'으로 끝날 때만 지점명 반환.
//  예 '이마트 성수점'→'성수점' / '이마트 트레이더스 월계점'(3덩이)·'이마트24 …'(불일치)·'이마트에브리데이'(불일치)→제외
function branchNameIfMatch(client: string, placeName: string): string | null {
  const q = String(client || '').replace(/\s+/g, '');
  const parts = String(placeName || '').trim().split(/\s+/);
  if (parts.length !== 2) return null;
  if (parts[0] !== q) return null;
  if (!parts[1].endsWith('점')) return null;
  return parts[1];
}

async function kakaoKeyword(client: string, region: string): Promise<any[]> {
  const key = process.env.KAKAO_REST_KEY as string;
  const out: any[] = [];
  for (let page = 1; page <= 3; page++) {
    const url = `https://dapi.kakao.com/v2/local/search/keyword.json?query=${encodeURIComponent(client + ' ' + region)}&size=15&page=${page}`;
    const resp = await fetch(url, { headers: { Authorization: `KakaoAK ${key}` } });
    if (!resp.ok) break;
    const data: any = await resp.json();
    for (const d of (data.documents || [])) out.push(d);
    if (data.meta?.is_end) break;
  }
  return out;
}

// 전국(시/도별) 키워드 검색 → 엄격 매칭·중복 제거된 지점 목록
async function searchBranchesNationwide(client: string): Promise<Array<{ branchName: string; name: string; address: string; lat: number; lng: number }>> {
  const all = (await Promise.all(KR_REGIONS.map((r) => kakaoKeyword(client, r).catch(() => [])))).flat();
  const seen = new Set<string>();
  const out: Array<{ branchName: string; name: string; address: string; lat: number; lng: number }> = [];
  for (const d of all) {
    if (d.id && seen.has(d.id)) continue;
    if (d.id) seen.add(d.id);
    const branch = branchNameIfMatch(client, d.place_name);
    if (!branch) continue;
    out.push({
      branchName: branch, name: d.place_name,
      address: d.road_address_name || d.address_name || '',
      lat: parseFloat(d.y), lng: parseFloat(d.x),
    });
  }
  out.sort((a, b) => a.branchName.localeCompare(b.branchName, 'ko'));
  return out;
}

// GET /admin/workplaces/search-branches?client= — 거래처명으로 전국 지점 검색 + 등록여부
router.get('/workplaces/search-branches', permSettings, async (req: Request, res: Response): Promise<void> => {
  const client = String(req.query.client || '').trim();
  if (!client) { res.status(400).json({ error: '거래처명을 입력해주세요.' }); return; }
  if (!process.env.KAKAO_REST_KEY) { res.status(500).json({ error: '카카오 API 키가 설정되지 않았습니다.' }); return; }
  try {
    const found = await searchBranchesNationwide(client);
    const { rows: ex } = await pool.query('SELECT name, address FROM workplaces WHERE is_active=TRUE AND client_name=$1', [client]);
    const regNames = new Set(ex.map((r: any) => r.name));
    const regAddr = new Set(ex.map((r: any) => r.address).filter(Boolean));
    const branches = found.map((b) => ({ ...b, registered: regNames.has(wpFullName(client, b.branchName)) || (!!b.address && regAddr.has(b.address)) }));
    res.json({ client, branches, total: branches.length, registered: branches.filter((b) => b.registered).length });
  } catch (e: any) { res.status(500).json({ error: e.message || '지점 검색 중 오류가 발생했습니다.' }); }
});

// 문자열 유사도(0~1): 공백 제거·소문자 기준 레벤슈타인
function simRatio(a: string, b: string): number {
  const s = a.replace(/\s/g, '').toLowerCase(), t = b.replace(/\s/g, '').toLowerCase();
  if (!s.length && !t.length) return 1;
  const m = s.length, n = t.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
  return 1 - dp[m][n] / Math.max(m, n);
}

// POST /admin/workplaces/add-branches — 검색으로 고른 지점 일괄 등록(좌표 포함, 지오코딩 불필요)
//  body: { client, radiusM?, confirm?, branches: [{ branchName, address, lat, lng }] }
router.post('/workplaces/add-branches', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const client = String(req.body.client || '').trim();
  const list: any[] = Array.isArray(req.body.branches) ? req.body.branches : [];
  if (!client || !list.length) { res.status(400).json({ error: '거래처명과 지점을 선택해주세요.' }); return; }

  // 80% 유사 거래처 경고(정확히 같은 이름이 이미 있으면 경고 안 함 — 지점 추가로 간주)
  const { rows: clients } = await pool.query('SELECT DISTINCT client_name FROM workplaces WHERE is_active=TRUE AND client_name IS NOT NULL');
  const names: string[] = clients.map((c: any) => c.client_name);
  const exact = names.includes(client);
  if (!exact && req.body.confirm !== true) {
    const similar = names.filter((n) => n !== client && simRatio(client, n) >= 0.8);
    if (similar.length) { res.status(409).json({ needsConfirm: true, similarTo: similar }); return; }
  }

  // 참고반경: 기존 거래처 값 → 없으면 body → 300
  let radius = parseInt(req.body.radiusM, 10) || 0;
  const { rows: exr } = await pool.query('SELECT radius_m FROM workplaces WHERE is_active=TRUE AND client_name=$1 LIMIT 1', [client]);
  if (exr[0]) radius = exr[0].radius_m;
  if (!radius) radius = 300;

  let success = 0; const failed: any[] = []; const okNames: string[] = [];
  for (const b of list) {
    const branchName = String(b.branchName || '').trim();
    const address = String(b.address || '').trim();
    const lat = Number(b.lat), lng = Number(b.lng);
    const name = wpFullName(client, branchName);
    if (!branchName || Number.isNaN(lat) || Number.isNaN(lng)) { failed.push({ name, reason: '좌표/지점명 누락' }); continue; }
    try {
      const dup = await workplaceDupCheck(name, address);
      if (dup.name || dup.address) { failed.push({ name, reason: '이미 등록됨' }); continue; }
      await pool.query(
        `INSERT INTO workplaces (name, client_name, branch_name, lat, lng, radius_m, address)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [name, client, branchName, lat, lng, radius, address || null]
      );
      success++; okNames.push(name);
    } catch (e: any) { failed.push({ name, reason: e.message }); }
  }
  if (success > 0) await logAudit(req, '추가', '근무지', `지점검색 일괄 ${success}개`, `(근무지)${okNames.join(', ')} 총 ${success}개점`);
  res.json({ success, failed });
});

// ── 직원 관리 ──────────────────────────────────────────────────

router.get('/workers', async (req: Request, res: Response): Promise<void> => {
  const { corp, division, team, position, jobTitle, needsAttention, page = '1', limit = '200' } = req.query;
  const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
  const limitNum = Math.min(500, parseInt(limit as string, 10) || 200);
  const offset = (pageNum - 1) * limitNum;

  const conditions = ["u.is_active=TRUE", "u.role IN ('worker','admin','hr')"];
  const params: unknown[] = [];
  if (corp)     { params.push(corp);     conditions.push(`u.corp=$${params.length}`); }
  if (division) { params.push(division); conditions.push(`u.division=$${params.length}`); }
  if (team)     { params.push(team);     conditions.push(`u.team=$${params.length}`); }
  if (position) { params.push(position); conditions.push(`u.position=$${params.length}`); }
  if (jobTitle) { params.push(jobTitle); conditions.push(`u.job_title=$${params.length}`); }
  // 기기 미등록 또는 비밀번호 미변경 근로자만 (첫 화면 우선 노출용)
  if (needsAttention === 'true') {
    conditions.push(`u.role='worker' AND (u.device_id IS NULL OR u.must_change_password=TRUE)`);
  }
  // 권한 범위 적용: 권한자=전체, 그 외 역할별 팀/본부/법인 합집합(범위 없으면 아무것도 못 봄)
  conditions.push(scopeClause(req, 'u', params));

  const where = `WHERE ${conditions.join(' AND ')}`;
  const { rows: countRows } = await pool.query(`SELECT COUNT(*) as count FROM users u ${where}`, params);
  const total = parseInt(countRows[0].count, 10);

  params.push(limitNum, offset);
  const { rows } = await pool.query(
    `SELECT u.id, u.employee_id, u.corp, u.division, u.team, u.position, u.job_title, u.name, u.phone,
            u.workplace_id, w.name AS workplace_name, w.lat AS wp_lat, w.lng AS wp_lng,
            u.scheduled_start, u.scheduled_end, u.lunch_start, u.lunch_end,
            u.remark, u.note_exempt, u.irregular_worker, u.flex_schedule,
            u.email, u.device_id, u.is_locked, u.must_change_password, u.role, u.created_at
     FROM users u LEFT JOIN workplaces w ON u.workplace_id = w.id
     ${where}
     ORDER BY (u.role='worker' AND (u.device_id IS NULL OR u.must_change_password=TRUE)) DESC,
              u.role DESC,
              u.corp NULLS LAST, u.division NULLS LAST, u.team NULLS LAST, u.name
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  // 관리자 ↔ 근로자 매칭: 이름(공백무시)+전화(숫자만) 일치하는 관리자가 '본부장/팀장'이면
  // 그 근로자 행에 역할 직함(OO본부장/ㅁㅁ팀장)을 붙여 표시한다. (표시 전용)
  try {
    const norm = (s: any) => String(s || '').replace(/\s+/g, '').toLowerCase();
    const digits = (s: any) => String(s || '').replace(/\D/g, '');
    const { rows: mgrs } = await pool.query(
      `SELECT DISTINCT device_name, personal_phone, roles, scope_divisions, scope_teams
         FROM admin_devices
        WHERE device_name IS NOT NULL AND device_name<>'' AND personal_phone IS NOT NULL AND personal_phone<>''
          AND roles && ARRAY['director','teamlead']::text[]`
    );
    const mgrMap: Record<string, string[]> = {};
    for (const m of mgrs) {
      const roles: string[] = m.roles || [];
      const titles: string[] = [];
      if (roles.includes('director')) for (const d of (m.scope_divisions || [])) if (d) titles.push(d.endsWith('장') ? d : d + '장');
      if (roles.includes('teamlead')) for (const t of (m.scope_teams || [])) if (t && t !== '전체') titles.push(t.endsWith('장') ? t : t + '장');
      // 매칭은 본인 휴대전화(personal_phone) ↔ 근로자 전화
      if (titles.length) mgrMap[`${norm(m.device_name)}|${digits(m.personal_phone)}`] = titles;
    }
    for (const r of rows) {
      if (r.role !== 'worker') continue;
      const hit = mgrMap[`${norm(r.name)}|${digits(r.phone)}`];
      if (hit) r.mgr_titles = hit; // 예: ['MS본부장','영업1팀장']
    }
  } catch (e: any) { console.error('[관리자-근로자 매칭 실패]', e.message); }

  res.json({ workers: rows, pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) } });
});

router.post('/workers', permStaff, async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, name, phone, position, corp, division, team, jobTitle, remark,
            scheduledStart, scheduledEnd, lunchStart, lunchEnd, workplaceId,
            noteExempt, irregularWorker, flexSchedule, mode } = req.body; // mode: undefined | 'restore' | 'new'
    // 유동 근무시간 ↔ 비정기적 근로자 상호배타 (유동 우선)
    const flex = !!flexSchedule;
    const irregular = flex ? false : !!irregularWorker;
    const phoneDigits = (phone || '').replace(/\D/g, '');
    if (!name || !phoneDigits) { res.status(400).json({ error: '이름과 전화번호는 필수입니다.' }); return; }
    // 쓰기는 읽기 범위 안에서만: 범위 밖 팀/본부/법인으로는 등록 불가(권한자는 제한 없음)
    if (!workerRowInScope(req, { team, division, corp })) {
      res.status(403).json({ error: '권한 범위 밖의 팀/본부/법인으로는 근로자를 등록할 수 없습니다.' }); return;
    }
    const passwordHash = await bcrypt.hash(phoneDigits, 12); // 초기 비밀번호 = 하이픈 제외 전화번호

    // 같은 전화번호의 기존 계정 확인 (이메일로는 중복 검사하지 않음)
    const { rows: existing } = await pool.query(
      `SELECT id, is_active, deactivated_at FROM users
       WHERE regexp_replace(phone, '\\D', '', 'g') = $1
       ORDER BY is_active DESC LIMIT 1`, [phoneDigits]
    );
    const ex = existing[0];
    if (ex) {
      if (ex.is_active) { res.status(400).json({ error: '이미 등록된 전화번호입니다.' }); return; }

      // 소프트 삭제된 계정: 삭제 후 1년 이내면 복구 여부를 물어본다.
      const oneYearAgo = Date.now() - 365 * 24 * 60 * 60 * 1000;
      const deactMs = ex.deactivated_at ? new Date(ex.deactivated_at).getTime() : 0;
      const withinYear = deactMs === 0 ? true : deactMs > oneYearAgo; // 시각 불명이면 보존 기간 내로 간주

      if (withinYear && mode === 'restore') {
        // '예': 보존된 기록을 살려서 재활성화 (정보 갱신 + 비번/기기/잠금 초기화)
        const { rows } = await pool.query(
          `UPDATE users SET name=$1, email=$2, position=$3, corp=$4, division=$5, team=$6, job_title=$7, remark=$8,
             scheduled_start=$9, scheduled_end=$10, lunch_start=$11, lunch_end=$12, workplace_id=$13,
             note_exempt=$14, irregular_worker=$15, flex_schedule=$18,
             password_hash=$16, must_change_password=TRUE, is_active=TRUE, role='worker', deactivated_at=NULL,
             device_id=NULL, device_registered_at=NULL, is_locked=FALSE, failed_login_attempts=0, locked_reason=NULL
           WHERE id=$17 RETURNING id, name`,
          [name, email || null, position || null, corp || null, division || null, team || null, jobTitle || null, remark || null,
           scheduledStart || '09:00', scheduledEnd || '18:00', lunchStart || '12:00', lunchEnd || '13:00', workplaceId || null,
           !!noteExempt, irregular, passwordHash, ex.id, flex]
        );
        await generateTodaySlots(rows[0].id, scheduledStart, scheduledEnd, lunchStart, lunchEnd, irregular || flex);
        res.status(201).json({ success: true, worker: rows[0], initPassword: phoneDigits, reactivated: true });
        return;
      }

      if (withinYear && mode !== 'new') {
        // 확인 필요: 프론트에서 복구 여부 팝업을 띄운다.
        res.status(409).json({ needsConfirm: true, phone: phoneDigits, deactivatedAt: ex.deactivated_at });
        return;
      }

      // 'new'(아니오) 또는 1년 초과 → 보존 기록을 영구 삭제하고 신규 등록으로 진행
      await pool.query('DELETE FROM users WHERE id=$1', [ex.id]); // 연관 기록 CASCADE 삭제
    }

    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, name, phone, position,
         corp, division, team, job_title, remark, scheduled_start, scheduled_end,
         lunch_start, lunch_end, workplace_id, note_exempt, irregular_worker, flex_schedule)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id, name`,
      [email || null, passwordHash, name, phone, position || null,
       corp || null, division || null, team || null, jobTitle || null, remark || null,
       scheduledStart || '09:00', scheduledEnd || '18:00',
       lunchStart || '12:00', lunchEnd || '13:00', workplaceId || null, !!noteExempt, irregular, flex]
    );
    await generateTodaySlots(rows[0].id, scheduledStart, scheduledEnd, lunchStart, lunchEnd, irregular || flex);
    await logAudit(req, '추가', '근로자', name);
    res.status(201).json({ success: true, worker: rows[0], initPassword: phoneDigits });
  } catch (e: any) {
    if (e.code === '23505') res.status(400).json({ error: '이미 등록된 정보입니다.' });
    else res.status(500).json({ error: e.message || '근로자 추가 중 오류가 발생했습니다.' });
  }
});

router.put('/workers/:id', permStaff, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!(await assertWorkerInScope(req, res, req.params.id))) return;
    const { name, phone, email, position, corp, division, team, jobTitle, remark,
            scheduledStart, scheduledEnd, lunchStart, lunchEnd, workplaceId,
            noteExempt, irregularWorker, flexSchedule } = req.body;
    // 유동 근무시간 ↔ 비정기적 근로자 상호배타 (유동 우선)
    const flex = !!flexSchedule;
    const irregular = flex ? false : !!irregularWorker;
    // 변경 전 전체 값(비고 상세 비교용)
    const { rows: prevRows } = await pool.query(
      `SELECT u.name, u.role, u.phone, u.email, u.position, u.corp, u.division, u.team, u.job_title, u.remark,
              to_char(u.scheduled_start,'HH24:MI') ss, to_char(u.scheduled_end,'HH24:MI') se,
              to_char(u.lunch_start,'HH24:MI') ls, to_char(u.lunch_end,'HH24:MI') le,
              u.note_exempt, u.irregular_worker, u.flex_schedule, u.workplace_id, w.name AS wp_name
         FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id WHERE u.id=$1`, [req.params.id]
    );
    const o = prevRows[0] || {};
    // 관리자(admin/hr) 계정 정보(이름 등) 수정은 권한자만 가능
    if ((o.role === 'admin' || o.role === 'hr') && !(await reqIsAuthority(req))) {
      res.status(403).json({ error: '관리자 정보 수정은 권한자만 가능합니다.' }); return;
    }
    // 쓰기 대상의 '새' 소속(팀/본부/법인)도 내 권한 범위 안이어야 한다(권한자는 제한 없음).
    //  기존 범위만 검사(assertWorkerInScope)하면, 범위 안 근로자를 범위 밖 팀/법인으로 빼낼 수 있어 막는다.
    //  (POST /workers 와 동일한 규칙 — 일반 근로자 대상에만 적용)
    if (o.role === 'worker' && !workerRowInScope(req, { team, division, corp })) {
      res.status(403).json({ error: '권한 범위 밖의 팀/본부/법인으로는 근로자를 이동/수정할 수 없습니다.' }); return;
    }
    let newWpName = o.wp_name;
    if ((workplaceId || null) !== (o.workplace_id || null)) {
      const { rows: wr } = await pool.query('SELECT name FROM workplaces WHERE id=$1', [workplaceId || null]);
      newWpName = wr[0]?.name || null;
    }
    const { rows } = await pool.query(
      `UPDATE users SET name=$1, phone=$2, email=$3, position=$4, corp=$5, division=$6, team=$7, job_title=$8,
         remark=$9, scheduled_start=$10, scheduled_end=$11, lunch_start=$12, lunch_end=$13, workplace_id=$14,
         note_exempt=$15, irregular_worker=$16, flex_schedule=$18
       WHERE id=$17 RETURNING id, name`,
      [name, phone || null, email || null, position || null, corp || null, division || null, team || null, jobTitle || null,
       remark || null, scheduledStart || '09:00', scheduledEnd || '18:00',
       lunchStart || '12:00', lunchEnd || '13:00', workplaceId || null, !!noteExempt, irregular, req.params.id, flex]
    );
    if (!rows[0]) { res.status(404).json({ error: '사용자를 찾을 수 없습니다.' }); return; }

    // 관리자 계정은 이름(계정명)만 의미 있음
    if (o.role === 'admin' || o.role === 'hr') {
      await logAudit(req, '수정', '관리자', rows[0].name, (o.name && o.name !== name) ? `(관리자 계정명)${o.name}->${name}` : null);
      res.json({ success: true, worker: rows[0] }); return;
    }

    // 필드별 변경 내역 → 비고 상세
    const parts: string[] = [];
    const chg = (label: string, oldV: any, newV: any) => {
      const a = oldV ?? '', b = newV ?? '';
      if (String(a) === String(b)) return;
      if (!a) parts.push(`(${label})${b}`);           // 신규 입력(추가)
      else parts.push(`(${label})${a}->${b}`);        // 수정
    };
    chg('이름', o.name, name);
    chg('직급', o.position, position);
    if (fmtPhoneLog(o.phone) !== fmtPhoneLog(phone)) chg('전화번호', fmtPhoneLog(o.phone), fmtPhoneLog(phone));
    chg('이메일', o.email, email);
    chg('근무지', o.wp_name, newWpName);
    chg('비고', o.remark, remark);
    chg('법인', o.corp, corp);
    chg('본부', o.division, division);
    chg('팀', o.team, team);
    chg('직무', o.job_title, jobTitle);
    if (`${o.ss}~${o.se}` !== `${hhmm(scheduledStart)}~${hhmm(scheduledEnd)}`) parts.push(`(출퇴근)${o.ss}~${o.se}->${hhmm(scheduledStart)}~${hhmm(scheduledEnd)}`);
    if (`${o.ls}~${o.le}` !== `${hhmm(lunchStart)}~${hhmm(lunchEnd)}`) parts.push(`(휴게 시간)${o.ls}~${o.le}->${hhmm(lunchStart)}~${hhmm(lunchEnd)}`);
    if (!!o.note_exempt !== !!noteExempt) parts.push(`(근무노트 제외)${noteExempt ? 'ON' : 'OFF'}`);
    if (!!o.irregular_worker !== irregular) parts.push(`(비정기적 근로자)${irregular ? 'ON' : 'OFF'}`);
    if (!!o.flex_schedule !== flex) parts.push(`(유동 근무시간)${flex ? 'ON' : 'OFF'}`);

    await logAudit(req, '수정', '근로자', rows[0].name, parts.join(', ') || null);
    res.json({ success: true, worker: rows[0] });
  } catch (e: any) {
    res.status(500).json({ error: e.message || '근로자 정보 수정 중 오류가 발생했습니다.' });
  }
});

router.delete('/workers/:id', permStaff, async (req: Request, res: Response): Promise<void> => {
  if (!(await assertWorkerInScope(req, res, req.params.id))) return;
  // 소프트 삭제 + 삭제 시각 기록 (재등록 시 1년 보존 판단용)
  const { rows: delr } = await pool.query('UPDATE users SET is_active=FALSE, deactivated_at=now() WHERE id=$1 RETURNING name', [req.params.id]);
  await logAudit(req, '삭제', '근로자', delr[0]?.name);
  res.json({ success: true });
});

// ── 미사용자 관리 (설정 권한/권한자) ───────────────────────────────
// 7일 초과(= 8일 이상) 타임카드 미접속 근로자. 재접속하면 last_active_at이 갱신돼 목록에서 사라진다.
router.get('/inactive-users', permSettings, async (req: Request, res: Response): Promise<void> => {
  const params: any[] = [];
  const conds = ["u.is_active=TRUE", "u.role='worker'", "COALESCE(u.last_active_at, u.created_at) < now() - interval '7 days'"];
  conds.push(scopeClause(req, 'u', params));
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.position, u.corp, u.division, u.team,
            COALESCE(u.last_active_at, u.created_at) AS last_active_at,
            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - COALESCE(u.last_active_at, u.created_at))) / 86400))::int AS days_inactive
       FROM users u
      WHERE ${conds.join(' AND ')}
      ORDER BY u.corp NULLS LAST, u.division NULLS LAST, u.team NULLS LAST, u.name`,
    params
  );
  res.json({ users: rows });
});

router.delete('/inactive-users/:id', permSettings, async (req: Request, res: Response): Promise<void> => {
  if (!(await assertWorkerInScope(req, res, req.params.id))) return;
  const { rows } = await pool.query(
    "UPDATE users SET is_active=FALSE, deactivated_at=now() WHERE id=$1 AND role='worker' AND is_active=TRUE RETURNING name",
    [req.params.id]
  );
  if (!rows[0]) { res.status(404).json({ error: '근로자를 찾을 수 없습니다.' }); return; }
  await logAudit(req, '삭제', '근로자', rows[0].name, '(미사용자 관리)장기 미접속 삭제');
  res.json({ success: true });
});

router.put('/workers/:id/reset-password', requireAdmin, permStaff, async (req: Request, res: Response): Promise<void> => {
  const { newPassword } = req.body;
  const { rows: users } = await pool.query('SELECT id, name, phone, role, is_locked FROM users WHERE id=$1 AND is_active=TRUE', [req.params.id]);
  if (!users[0]) { res.status(404).json({ error: '사용자를 찾을 수 없습니다.' }); return; }
  // 관리자(admin/hr) 계정의 비밀번호 변경은 권한자만 가능
  if ((users[0].role === 'admin' || users[0].role === 'hr') && !(await reqIsAuthority(req))) {
    res.status(403).json({ error: '관리자 계정의 비밀번호는 권한자만 변경할 수 있습니다.' }); return;
  }
  // 권한 범위 밖 직원은 초기화 불가
  if (!(await assertWorkerInScope(req, res, req.params.id))) return;

  let plain: string;
  if (newPassword) {
    // 관리자가 비밀번호를 직접 지정한 경우 — 정책 검증
    if (!/^(?=.*[A-Za-z])(?=.*\d).{8,}$/.test(newPassword)) { res.status(400).json({ error: '비밀번호는 영문과 숫자를 포함하여 8자 이상이어야 합니다.' }); return; }
    plain = newPassword;
  } else {
    // 비밀번호 미지정 — 전화번호(하이픈 제외)로 자동 초기화
    plain = (users[0].phone || '').replace(/\D/g, '');
    if (!plain) { res.status(400).json({ error: '전화번호가 없어 자동 초기화할 수 없습니다.' }); return; }
  }

  const passwordHash = await bcrypt.hash(plain, 12);
  await pool.query('UPDATE users SET password_hash=$1, must_change_password=TRUE WHERE id=$2', [passwordHash, users[0].id]);
  if (users[0].role === 'admin' || users[0].role === 'hr') {
    await logAudit(req, '비번초기화', '관리자', users[0].name, '변경한 대상자에게 문의');
  } else {
    await logAudit(req, '비번초기화', '근로자', users[0].name, users[0].is_locked ? '(근로자 비번초기화)계정 잠김 해제' : '(근로자 비번초기화)비번 재설정');
  }
  res.json({ success: true, initPassword: plain });
});

router.post('/workers/:id/reset-device', requireAdmin, permStaff, async (req: Request, res: Response): Promise<void> => {
  if (!(await assertWorkerInScope(req, res, req.params.id))) return;
  const { rows } = await pool.query(
    `UPDATE users SET device_id=NULL, device_registered_at=NULL,
       is_locked=FALSE, failed_login_attempts=0
     WHERE id=$1 AND is_active=TRUE RETURNING id, name`,
    [req.params.id]
  );
  if (!rows[0]) { res.status(404).json({ error: '사용자를 찾을 수 없습니다.' }); return; }
  await logAudit(req, '기기변경', '근로자', rows[0].name);
  res.json({ success: true });
});

// ── 전체 현황 (팀별 누락/지각 집계) ──────────────────────────────

router.get('/overview', async (req: Request, res: Response): Promise<void> => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const { from, to } = req.query;
  const fromDate = (from as string) || today.slice(0, 7) + '-01';
  const toDate   = (to   as string) || today;

  const workdays = workdaysBetween(fromDate, toDate);
  const workdayCount = workdays.length;

  // 직원 전체 (권한 범위 적용)
  const wParams: any[] = [];
  const wScope = scopeClause(req, 'u', wParams);
  const { rows: workers } = await pool.query(
    `SELECT u.id, u.name, u.corp, u.division, u.team, u.job_title, u.scheduled_start, u.note_exempt, u.irregular_worker
     FROM users u WHERE u.role='worker' AND u.is_active=TRUE AND ${wScope}
     ORDER BY u.corp, u.division, u.team, u.name`,
    wParams
  );
  if (workers.length === 0) { res.json({ teams: [], period: { from: fromDate, to: toDate, workdays: workdayCount } }); return; }

  const userIds = workers.map((w: any) => w.id);

  // 해당 기간 출퇴근 기록
  const { rows: records } = await pool.query(
    `SELECT ar.user_id, ar.date::text AS date, ar.check_in_time, ar.check_out_time,
            ar.status, ar.work_note_today, ar.daily_report, ar.leave_type
     FROM attendance_records ar
     WHERE ar.user_id=ANY($1) AND ar.date>=$2 AND ar.date<=$3`,
    [userIds, fromDate, toDate]
  );

  const byUser: Record<string, any[]> = {};
  for (const r of records) { (byUser[r.user_id] ||= []).push(r); }

  const enriched = workers.map((w: any) => {
    const recs = byUser[w.id] || [];
    const recByDate: Record<string, any> = {};
    for (const r of recs) recByDate[r.date] = r;

    let lateCount = 0, missingIn = 0, missingOut = 0, missingNote = 0;

    // 평일 처리
    for (const day of workdays) {
      const k = classifyDay(recByDate[day], !!w.note_exempt);
      if (k.isLeave) continue;
      if (!k.present) continue; // 근무일 미출근 → 집계 제외(중립 '미출근')
      const notToday = day !== today; // 오늘은 아직 근무 중 → 퇴근·노트 누락은 집계 제외(지각은 당일 집계)
      if (k.missingOut && notToday) missingOut++;
      else if (k.isLate) lateCount++;
      if (k.missingNote && notToday) missingNote++;
    }
    // 비근무일이라도 실제 출근했거나 관리자가 무엇이든 인정한 날은 근무일로 취급해 KPI 반영
    for (const r of recs) {
      if (workdays.includes(r.date)) continue;
      if (!(r.check_in_time || r.leave_type)) continue; // 활성화되지 않은 비근무일은 제외
      const k = classifyDay(r, !!w.note_exempt);
      if (k.isLeave) continue;
      if (!k.present) continue; // 근무일 미출근 → 집계 제외(중립 '미출근')
      const notToday = r.date !== today; // 오늘은 집계 제외(표시만)
      if (k.missingOut && notToday) missingOut++;
      else if (k.isLate) lateCount++;
      if (k.missingNote && notToday) missingNote++;
    }
    const score = lateCount + missingOut + missingNote;
    return { ...w, lateCount, missingIn, missingOut, missingNote, score };
  });

  // 팀별 그룹핑
  const teamMap: Record<string, any> = {};
  for (const w of enriched) {
    const key = [w.corp, w.division, w.team].filter(Boolean).join(' > ') || '(미지정)';
    if (!teamMap[key]) teamMap[key] = { corp: w.corp, division: w.division, team: w.team, label: key, members: [] };
    teamMap[key].members.push(w);
  }

  res.json({ teams: Object.values(teamMap), period: { from: fromDate, to: toDate, workdays: workdayCount } });
});

// ── 개별 리포트 ─────────────────────────────────────────────────

router.get('/individual-report', async (req: Request, res: Response): Promise<void> => {
  const { userId, from, to } = req.query;
  if (!userId || !from || !to) { res.status(400).json({ error: 'userId, from, to가 필요합니다.' }); return; }

  const workdays = workdaysBetween(from as string, to as string);
  let workdaySet = new Set(workdays);

  // 직원 정보
  const { rows: userRows } = await pool.query(
    `SELECT u.id, u.name, u.corp, u.division, u.team, u.job_title, u.scheduled_start, u.scheduled_end, u.note_exempt, u.irregular_worker, u.flex_schedule,
            w.id AS wp_id, w.name AS wp_name, w.lat AS wp_lat, w.lng AS wp_lng, w.radius_m
     FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id WHERE u.id=$1`,
    [userId]
  );
  if (!userRows[0]) { res.status(404).json({ error: '근로자를 찾을 수 없습니다.' }); return; }
  const user = userRows[0];
  // 권한 범위 밖 직원 리포트 열람 차단
  if (!workerRowInScope(req, user)) { res.status(403).json({ error: '열람 권한이 없는 근로자입니다.' }); return; }
  const noteExempt = !!user.note_exempt;
  const irregular = !!user.irregular_worker;
  // 유동 근무자: 근무일 = 본인이 등록한 날짜. (달력상 평일이 아니라 등록일 기준으로 표시·집계)
  if (user.flex_schedule) {
    const { rows: wsRows } = await pool.query(
      'SELECT work_date::text AS d FROM worker_schedules WHERE user_id=$1 AND work_date>=$2 AND work_date<=$3',
      [userId, from, to]);
    workdaySet = new Set(wsRows.map((x: any) => x.d));
  }

  // 출퇴근 기록
  const { rows: records } = await pool.query(
    `SELECT ar.id, ar.user_id, ar.date::text AS date,
            ar.check_in_time, ar.check_in_lat, ar.check_in_lng,
            ar.check_out_time, ar.check_out_lat, ar.check_out_lng, ar.check_out_is_field,
            ar.work_minutes, ar.status, ar.daily_report, ar.leave_type,
            ar.work_note_in, ar.work_note_out, ar.work_note_field, ar.work_note_today,
            ar.check_in_distance_m, ar.check_out_distance_m,
            ar.check_in_location_verified, ar.check_out_location_verified,
            ar.check_in_place, ar.check_out_place,
            ar.temp_time_change_reason, ar.temp_time_change_status
     FROM attendance_records ar
     WHERE ar.user_id=$1 AND ar.date>=$2 AND ar.date<=$3 ORDER BY ar.date`,
    [userId, from, to]
  );

  // 출퇴근 거리/인정/근무지명은 저장값 대신 '좌표 + 현재 등록 근무지(참고반경)'로 재계산한다.
  // → 구버전 기록도 근무지 반경 기준으로 정확히 초록/빨강·근무지명이 표시된다.
  const { rows: wpList } = await pool.query(
    'SELECT name, lat, lng, radius_m FROM workplaces WHERE is_active=TRUE AND lat IS NOT NULL AND lng IS NOT NULL'
  );
  const nearestOf = (lat: any, lng: any): { distanceM: number | null; within: boolean | null; place: string | null } => {
    if (lat == null || lng == null || !wpList.length) return { distanceM: null, within: null, place: null };
    let best: any = null, bestD = Infinity, within = false;
    for (const w of wpList) {
      const d = haversineDistanceMeters(lat, lng, w.lat, w.lng);
      if (d <= (w.radius_m || 300)) within = true;
      if (d < bestD) { bestD = d; best = w; }
    }
    return { distanceM: Math.round(bestD * 10) / 10, within, place: best?.name ?? null };
  };

  // 외근 기록
  const recIds = records.map((r: any) => r.id);
  const { rows: outings } = recIds.length ? await pool.query(
    `SELECT o.*, w.radius_m AS wp_radius FROM outing_records o
       LEFT JOIN workplaces w ON o.workplace_id=w.id
      WHERE o.attendance_record_id=ANY($1) ORDER BY o.start_time`, [recIds]
  ) : { rows: [] };

  // 랜덤 위치 기록
  const { rows: randomChecks } = await pool.query(
    `SELECT *, date::text AS date FROM random_location_checks WHERE user_id=$1 AND date>=$2 AND date<=$3 ORDER BY scheduled_time`,
    [userId, from, to]
  );

  // 승인된 연장근무 (날짜별)
  const { rows: overtimeRows } = await pool.query(
    `SELECT work_date::text AS d, to_char(start_time,'HH24:MI') AS start_time, to_char(end_time,'HH24:MI') AS end_time, place, purpose
       FROM overtime_requests WHERE user_id=$1 AND status='approved' AND work_date>=$2 AND work_date<=$3`,
    [userId, from, to]
  );
  const otByDate: Record<string, any> = {};
  for (const o of overtimeRows) otByDate[o.d] = { startTime: o.start_time, endTime: o.end_time, place: o.place, purpose: o.purpose };

  const recByDate: Record<string, any> = {};
  for (const r of records) recByDate[r.date] = r;
  const outByRecId: Record<string, any[]> = {};
  for (const o of outings) (outByRecId[o.attendance_record_id] ||= []).push(o);
  const rcByDate: Record<string, any[]> = {};
  for (const rc of randomChecks) (rcByDate[rc.date] ||= []).push(rc);

  let lateCount = 0, missingIn = 0, missingOut = 0, missingNote = 0;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' }); // 오늘은 집계 제외용

  // 기간 내 모든 달력 날짜(주말·공휴일 포함)를 표시한다.
  const allDays: string[] = [];
  {
    const cur = new Date(from + 'T00:00:00+09:00');
    const endDt = new Date(to + 'T00:00:00+09:00');
    while (cur <= endDt) {
      allDays.push(cur.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' }));
      cur.setDate(cur.getDate() + 1);
    }
  }

  const buildDayEntry = (day: string) => {
    const r = recByDate[day];
    const lt = r?.leave_type;
    const isCalWorkday = workdaySet.has(day);
    // 비근무일(주말·공휴일)이라도 실제 출근했거나 관리자가 무엇이든 인정하면 근무일로 취급
    const treatWorkday = isCalWorkday || Boolean(r?.check_in_time) || Boolean(lt);

    // 근무일이 아니고 아무 기록·인정도 없으면 회색 '근무일 X'로 표시(집계 제외)
    if (!treatWorkday) return { date: day, offday: true };

    const k = classifyDay(r, noteExempt);

    if (k.isLeave) return { date: day, leaveType: '연차' };

    if (!k.present) {
      // 근무일 미출근 → '출근누락' 집계 제거. 정기 근무자는 중립 '미출근'으로 표시만.
      const showAbsent = treatWorkday && !irregular;
      return { date: day, absent: showAbsent };
    }

    const hasIn = Boolean(r.check_in_time);

    if (treatWorkday || hasIn) {
      const notToday = day !== today; // 오늘은 퇴근·노트 누락을 집계하지 않음(표시는 유지). 지각은 당일 집계.
      if (k.missingOut && notToday)  missingOut++;
      else if (k.isLate) lateCount++;
      if (k.missingNote && notToday) missingNote++;
    }

    return {
      date: day,
      leaveType: lt || undefined,
      // 저장된 판정값(출근 교정·퇴근 외근지 반영)을 우선 사용하고, 값이 전혀 없는 레거시 기록만 좌표로 재계산.
      checkIn: hasIn ? (() => {
        const stored = r.check_in_place != null || r.check_in_distance_m != null || r.check_in_location_verified != null;
        const n = stored ? null : nearestOf(r.check_in_lat, r.check_in_lng); // 저장값 있으면 재계산 생략
        return {
          time: r.check_in_time, lat: r.check_in_lat, lng: r.check_in_lng,
          distanceM: stored ? r.check_in_distance_m : n!.distanceM,
          within: stored ? r.check_in_location_verified : n!.within,
          place: (stored ? r.check_in_place : n!.place) || r.work_note_in || null,
          note: r.work_note_in,
        };
      })() : null,
      checkOut: r.check_out_time ? (() => {
        const stored = r.check_out_place != null || r.check_out_distance_m != null || r.check_out_location_verified != null;
        const n = stored ? null : nearestOf(r.check_out_lat, r.check_out_lng); // 저장값 있으면 재계산 생략
        return {
          time: r.check_out_time, lat: r.check_out_lat, lng: r.check_out_lng,
          distanceM: stored ? r.check_out_distance_m : n!.distanceM,
          within: stored ? r.check_out_location_verified : n!.within,
          place: (stored ? r.check_out_place : n!.place) || r.work_note_out || null,
          isField: r.check_out_is_field, note: r.work_note_out,
        };
      })() : null,
      status: r.status,
      workMinutes: r.work_minutes,
      isLate: k.isLate,
      noOut: k.missingOut,
      noNote: k.missingNote,
      noteField: r.work_note_field,
      noteToday: r.work_note_today || r.daily_report,
      timeChangeReason: r.temp_time_change_reason || undefined,
      outings: (outByRecId[r.id] || []),
      overtime: otByDate[day] || null,
      randomChecks: (rcByDate[day] || []),
    };
  };

  const days = allDays.map(buildDayEntry);

  res.json({
    user,
    period: { from, to },
    kpi: { lateCount, missingIn, missingOut, missingNote },
    days,
  });
});

// GET /api/admin/report-scores?from&to — 기간 내 전 직원의 KPI 점수 일괄 계산 (관리대상 라벨/헤더 KPI 사전 표시용)
router.get('/report-scores', async (req: Request, res: Response): Promise<void> => {
  const { from, to } = req.query;
  if (!from || !to) { res.status(400).json({ error: 'from, to가 필요합니다.' }); return; }

  const workdays = workdaysBetween(from as string, to as string);
  const workdaySet = new Set(workdays);

  const sParams: any[] = [];
  const sScope = scopeClause(req, 'u', sParams);
  const { rows: users } = await pool.query(
    `SELECT u.id, u.note_exempt, u.irregular_worker FROM users u WHERE u.role='worker' AND u.is_active=TRUE AND ${sScope}`,
    sParams
  );
  const ids = users.map((u: any) => u.id);
  const noteExemptById: Record<string, boolean> = {};
  const irregularById: Record<string, boolean> = {};
  for (const u of users) { noteExemptById[u.id] = !!u.note_exempt; irregularById[u.id] = !!u.irregular_worker; }
  if (!ids.length) { res.json({ scores: {} }); return; }

  const { rows: records } = await pool.query(
    `SELECT user_id, date::text AS date, check_in_time, check_out_time, status,
            work_note_today, daily_report, leave_type
     FROM attendance_records WHERE user_id=ANY($1) AND date>=$2 AND date<=$3`,
    [ids, from, to]
  );

  // user|date -> record
  const recByUD: Record<string, any> = {};
  // 비근무일이라도 실제 출근했거나 관리자가 무엇이든 인정(leave_type)한 날은 근무일로 취급
  const activatedByUser: Record<string, Set<string>> = {};
  for (const r of records) {
    recByUD[`${r.user_id}|${r.date}`] = r;
    if (!workdaySet.has(r.date) && (Boolean(r.check_in_time) || Boolean(r.leave_type))) {
      (activatedByUser[r.user_id] ||= new Set()).add(r.date);
    }
  }

  const scoreToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' }); // 오늘은 집계 제외용
  const scores: Record<string, any> = {};
  for (const uid of ids) {
    let lateCount = 0, missingIn = 0, missingOut = 0, missingNote = 0;
    const days = [...workdays, ...(activatedByUser[uid] || [])];
    for (const day of days) {
      const r = recByUD[`${uid}|${day}`];
      // 달력상 근무일이거나, 비근무일이어도 출근/인정으로 활성화된 날 → 근무일로 취급
      const treatWorkday = workdaySet.has(day) || Boolean(r?.check_in_time) || Boolean(r?.leave_type);
      const k = classifyDay(r, noteExemptById[uid]);
      if (k.isLeave) continue;
      if (!k.present) continue; // 근무일 미출근 → 집계 제외(중립 '미출근')
      if (treatWorkday || Boolean(r?.check_in_time)) {
        const notToday = day !== scoreToday; // 오늘은 집계 제외(지각은 당일 집계)
        if (k.missingOut && notToday) missingOut++;
        else if (k.isLate) lateCount++;
        if (k.missingNote && notToday) missingNote++;
      }
    }
    scores[uid] = { lateCount, missingIn, missingOut, missingNote, score: lateCount + missingOut + missingNote };
  }

  res.json({ scores });
});

// POST /api/admin/send-report — 지정 인원에게 기간 리포트 링크를 수동 발송 (이메일 우선, 없으면 문자)
// 자율 메시지 첨부파일 업로드 (PDF/PNG/JPG) — 근로자관리 쓰기 권한
router.post('/message-attachment', permStaff, upload.single('file'), async (req: Request, res: Response): Promise<void> => {
  const f = (req as any).file;
  if (!f) { res.status(400).json({ error: '파일이 없습니다.' }); return; }
  if (!ALLOWED_ATTACH.has(f.mimetype)) { res.status(400).json({ error: 'PDF·PNG·JPG 파일만 첨부할 수 있습니다.' }); return; }
  let fname = f.originalname || 'file';
  try { fname = Buffer.from(f.originalname, 'latin1').toString('utf8'); } catch { /* keep */ }
  const { rows } = await pool.query(
    'INSERT INTO message_attachments (filename, content_type, size, data) VALUES ($1,$2,$3,$4) RETURNING id',
    [fname, f.mimetype, f.size, f.buffer]
  );
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.status(201).json({ id: rows[0].id, filename: fname, url: `${base}/api/files/${rows[0].id}` });
});

// 자율 메시지 발송 — 근로자관리 쓰기(staff) 권한 + 권한 팀 범위 필수
router.post('/send-message', permStaff, async (req: Request, res: Response): Promise<void> => {
  const { userIds, channel } = req.body;
  const ch = (channel === 'email' || channel === 'sms' || channel === 'both') ? channel : 'both';
  if (!Array.isArray(userIds) || !userIds.length) { res.status(400).json({ error: '발송 대상이 필요합니다.' }); return; }
  // 첨부파일 로드(선택)
  const attachmentIds: string[] = Array.isArray(req.body.attachmentIds) ? req.body.attachmentIds : [];
  let attachments: { filename: string; contentType: string; content: Buffer; url: string }[] = [];
  if (attachmentIds.length) {
    const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const { rows: ar } = await pool.query('SELECT id, filename, content_type, data FROM message_attachments WHERE id = ANY($1)', [attachmentIds]);
    attachments = ar.map((a: any) => ({ filename: a.filename, contentType: a.content_type, content: a.data, url: `${base}/api/files/${a.id}` }));
  }
  // 대상 조회 + 권한 범위(권한 팀) 검증 — 범위 밖 인원이 섞여 있으면 거부
  const { rows: targets } = await pool.query(
    `SELECT u.id, u.name, u.email, u.phone, u.corp, u.division, u.team, u.position, u.job_title, w.name AS wp
       FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id
      WHERE u.id = ANY($1) AND u.is_active=TRUE AND u.role='worker'`, [userIds]
  );
  {
    const outOfScope = targets.filter((t: any) => !workerRowInScope(req, t));
    if (outOfScope.length) { res.status(403).json({ error: '권한 범위 밖 근로자가 포함되어 있습니다.' }); return; }
  }
  const manual = 'https://timecard-neon.vercel.app/';
  // 문의처({managers}): 인적자원팀(hr) 관리자 중 담당 법인이 근로자 법인과 일치하는 사람의 '업무용 전화'만 노출
  const { rows: mgrRows } = await pool.query(
    `SELECT DISTINCT device_name, corp, phone FROM admin_devices
      WHERE corp IS NOT NULL AND corp<>'' AND phone IS NOT NULL AND phone<>''
        AND roles && ARRAY['hr']::text[]`
  );
  const mgrLine = (m: any) => `${m.device_name} (${m.corp}) | ${m.phone}`;
  const mgrByCorp: Record<string, string[]> = {};
  for (const m of mgrRows) {
    for (const c of String(m.corp).split(/[,·]/).map((s: string) => s.trim()).filter(Boolean)) {
      (mgrByCorp[c] ||= []).push(mgrLine(m));
    }
  }
  const results: { name: string; via: string }[] = [];
  for (const t of targets) {
    // 담당 법인이 일치하는 인적자원팀 관리자만(일치 없으면 표시 안 함)
    const managers = ((t.corp && mgrByCorp[t.corp]) ? mgrByCorp[t.corp] : []).join('\n');
    const via = await sendFreeMessage({
      email: t.email, phone: t.phone, channel: ch, attachments,
      vars: { name: t.name || '', phone: t.phone || '', email: t.email || '', corp: t.corp || '',
        division: t.division || '', team: t.team || '', position: t.position || '', jobTitle: t.job_title || '', workplace: t.wp || '', manual, managers },
    });
    results.push({ name: t.name, via });
  }
  const sent = results.filter((r) => r.via !== 'none').length;
  await logAudit(req, '발송', '메시지', `자율 메시지 ${sent}명`, `(자율 메시지)${results.filter((r) => r.via !== 'none').map((r) => r.name).join(', ')} 총 ${sent}명`);
  res.json({ sent, total: targets.length, results });
});

router.post('/send-report', async (req: Request, res: Response): Promise<void> => {
  // 리포트 발송은 인적자원팀(hr) 역할 또는 권한자만 가능 (별도 규칙)
  if (!canSendReport(req)) { res.status(403).json({ error: '리포트 발송 권한이 없습니다. 인적자원팀 또는 권한자만 발송할 수 있습니다.' }); return; }
  const { userIds, from, to } = req.body;
  if (!Array.isArray(userIds) || !userIds.length || !from || !to) { res.status(400).json({ error: '발송 대상과 기간이 필요합니다.' }); return; }
  // 발송 대상이 모두 권한 범위 안인지 확인(권한자는 제한 없음)
  if (!getScope(req).all) {
    const { rows: tChk } = await pool.query('SELECT team, division, corp FROM users WHERE id = ANY($1)', [userIds]);
    if (tChk.some((t: any) => !workerRowInScope(req, t))) {
      res.status(403).json({ error: '권한 범위 밖 근로자가 포함되어 있습니다.' }); return;
    }
  }
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  const m = Number(String(from).split('-')[1]);
  const monthLabel = `${m}`;
  // 발송일(KST) 및 시말서 마감일(+7일)
  const sentStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const dl = new Date(sentStr + 'T00:00:00Z'); dl.setUTCDate(dl.getUTCDate() + 7);
  const deadlineText = `${dl.getUTCMonth() + 1}월 ${dl.getUTCDate()}일`;
  // 법인별 담당자 매핑: 인적자원팀(hr) 관리자 중 담당 법인·업무용 전화가 있는 사람만
  const { rows: mgrRows } = await pool.query(
    `SELECT corp, device_name, phone FROM admin_devices
      WHERE corp IS NOT NULL AND corp<>'' AND roles && ARRAY['hr']::text[]`
  );
  // 법인별 담당자 목록 (한 담당자가 여러 법인, 한 법인에 여러 담당자 모두 지원)
  const managersByCorp: Record<string, { name: string; phone: string }[]> = {};
  for (const mr of mgrRows) {
    for (const c of String(mr.corp).split(/[,·]/).map((s: string) => s.trim()).filter(Boolean)) {
      (managersByCorp[c] ||= []).push({ name: mr.device_name || '', phone: mr.phone || '' });
    }
  }
  const results: any[] = [];
  for (const uid of userIds) {
    const rep = await buildIndividualReport(uid, from, to);
    if (!rep) { results.push({ userId: uid, ok: false, reason: '대상 없음' }); continue; }
    const token = jwt.sign({ uid, from, to, sent: sentStr, purpose: 'report' }, process.env.JWT_SECRET as string, { expiresIn: '14d' });
    const link = `${base}/api/report?t=${token}`;
    try {
      const via = await sendReportLink({
        name: rep.user.name, email: rep.user.email, phone: rep.user.phone, monthLabel, link,
        corpName: rep.user.corp, over: rep.over, deadlineText,
        managers: managersByCorp[rep.user.corp] || [],
        senderPhone: managersByCorp[rep.user.corp]?.[0]?.phone || '',
      });
      results.push({ userId: uid, name: rep.user.name, ok: via !== 'none', via });
    } catch (e: any) {
      results.push({ userId: uid, name: rep.user.name, ok: false, reason: e.message });
    }
  }
  const sent = results.filter((r) => r.ok).length;
  // 비고: 팀/본부/법인 단위로 보냈으면 그 이름, 아니면 받은 근로자명 나열
  const label = (req.body.label || '').trim();
  const names = results.filter((r) => r.ok && r.name).map((r) => r.name);
  const who = label || names.join(', ');
  await logAudit(req, '발송', '리포트', `${sent}명`, who ? `(리포트)${who}` : `${from}~${to}`);
  res.json({ sent, total: results.length, results });
});

// ── 연차/반차 설정 ─────────────────────────────────────────────

// POST: 날짜별 연차 생성 (기록 없을 때)
router.post('/attendance/set-leave-day', requireAdmin, async (req: Request, res: Response): Promise<void> => {
  const { userId, date, leaveType } = req.body;
  if (!userId || !date) { res.status(400).json({ error: 'userId, date가 필요합니다.' }); return; }
  // 연차·출퇴근·근무노트 인정 → 개별리포트(report) 쓰기 권한
  if (!requirePerm(req, res, 'report')) return;
  // 권한 범위(권한 팀) 밖 근로자에 대한 인정/해제 차단
  if (!(await assertWorkerInScope(req, res, userId))) return;

  // 출근/출퇴근 인정 시 예정 근무시간 계산
  let scheduledMinutes: number | null = null;
  if (leaveType === '출근' || leaveType === '출퇴근' || leaveType === '출근+노트' || leaveType === '출퇴근+노트') {
    const { rows: uRows } = await pool.query('SELECT scheduled_start, scheduled_end FROM users WHERE id=$1', [userId]);
    if (uRows[0]) {
      const toMin = (t: string) => { const [h, m] = (t || '').slice(0, 5).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
      const mins = toMin(uRows[0].scheduled_end) - toMin(uRows[0].scheduled_start);
      if (mins > 0) scheduledMinutes = mins;
    }
  }

  const { rows: existing } = await pool.query(
    'SELECT id, check_in_time, work_minutes FROM attendance_records WHERE user_id=$1 AND date=$2', [userId, date]
  );
  if (existing.length > 0) {
    const rec = existing[0];
    if (!leaveType) {
      // 인정 해제: 실제 기록이 없는 빈 행이면 삭제(재출근 가능), 아니면 leave_type만 해제
      const del = await pool.query(
        `DELETE FROM attendance_records WHERE id=$1
           AND check_in_time IS NULL AND check_out_time IS NULL
           AND COALESCE(work_note_today,'')='' AND COALESCE(daily_report,'')='' RETURNING id`,
        [rec.id]
      );
      if (!del.rows[0]) {
        await pool.query('UPDATE attendance_records SET leave_type=NULL WHERE id=$1', [rec.id]);
      }
    } else {
      // 체크인 없고 근무시간 없을 때만 예정 근무시간 기입
      const updateMins = scheduledMinutes !== null && !rec.check_in_time && !rec.work_minutes;
      if (updateMins) {
        await pool.query('UPDATE attendance_records SET leave_type=$1, work_minutes=$2 WHERE id=$3', [leaveType, scheduledMinutes, rec.id]);
      } else {
        await pool.query('UPDATE attendance_records SET leave_type=$1 WHERE id=$2', [leaveType, rec.id]);
      }
    }
  } else if (leaveType) {
    await pool.query(
      'INSERT INTO attendance_records (user_id, date, leave_type, work_minutes) VALUES ($1,$2,$3,$4)',
      [userId, date, leaveType, scheduledMinutes]
    );
  }
  const { rows: wn } = await pool.query('SELECT name FROM users WHERE id=$1', [userId]);
  await logAudit(req, leaveType ? '인정' : '인정해제', '근태', wn[0]?.name, leaveType ? `${leaveType} 인정(${mmdd(date)})` : `인정 해제(${mmdd(date)})`);
  res.json({ success: true });
});

// ── 계정 잠금 해제 ────────────────────────────────────────────

router.post('/users/:id/unlock', requireAdmin, permStaff, async (req: Request, res: Response): Promise<void> => {
  if (!(await assertWorkerInScope(req, res, req.params.id))) return;
  const { rows: ul } = await pool.query('UPDATE users SET is_locked=FALSE, locked_reason=NULL, failed_login_attempts=0 WHERE id=$1 RETURNING name', [req.params.id]);
  await logAudit(req, '잠금해제', '근로자', ul[0]?.name);
  res.json({ success: true });
});

// ── 퇴근 시간 변경 승인 ───────────────────────────────────────

router.post('/attendance/:recordId/approve-time-change', async (req: Request, res: Response): Promise<void> => {
  if (!requirePerm(req, res, 'report')) return; // 출퇴근 시간변경 승인 → 개별리포트 쓰기
  const { approve } = req.body;
  // 대상 기록의 근로자가 권한 범위 안인지 확인(권한자는 제한 없음)
  const { rows: recRows } = await pool.query(
    `SELECT u.team, u.division, u.corp FROM attendance_records a JOIN users u ON u.id=a.user_id WHERE a.id=$1`,
    [req.params.recordId]
  );
  if (recRows[0] && !workerRowInScope(req, recRows[0])) {
    res.status(403).json({ error: '권한 범위 밖 근로자의 요청입니다.' }); return;
  }
  const { rows } = await pool.query(
    `UPDATE attendance_records SET temp_time_change_status=$1, temp_time_change_approved_by=$2
     WHERE id=$3 AND temp_time_change_status='pending' RETURNING id`,
    [approve ? 'approved' : 'rejected', req.user.userId, req.params.recordId]
  );
  if (!rows[0]) { res.status(404).json({ error: '대기 중인 요청을 찾을 수 없습니다.' }); return; }
  res.json({ success: true });
});

// ── 연장 근무 승인 관리 (팀장·본부장만) ─────────────────────────────
// 승인 권한: 담당 팀(팀장)/담당 본부(본부장) 범위. 권한자/인적자원팀은 접근 불가.
function canApproveOvertime(req: Request): boolean {
  const ad = (req as any).adminDevice;
  if (!ad) return false;
  if (ad.isAuthority) return true; // 권한자는 전체 승인 가능
  const roles: string[] = ad.roles || [];
  return roles.includes('director') || roles.includes('teamlead');
}

// 승인 라우팅 공통 로직은 utils/overtimeApproval 에서 가져온다(근로자 앱 배지·알림과 동일 기준).
function canApproveThis(req: Request, lvl: 'director' | 'teamlead' | 'worker', worker: any): boolean {
  const ad = (req as any).adminDevice; if (!ad) return false;
  return canApproveFor(
    { isAuthority: ad.isAuthority, roles: ad.roles || [], teams: ad.scopeTeams || [], divs: ad.scopeDivisions || [] },
    lvl, worker
  );
}

// GET /admin/overtime-requests?status=pending|all — 승인 라우팅에 맞는 신청만
router.get('/overtime-requests', async (req: Request, res: Response): Promise<void> => {
  if (!canApproveOvertime(req)) { res.status(403).json({ error: '팀장·본부장만 연장근무를 승인할 수 있습니다.' }); return; }
  const onlyPending = (req.query.status || 'pending') !== 'all';
  const { rows } = await pool.query(
    `SELECT o.id, o.work_date::text AS work_date, to_char(o.start_time,'HH24:MI') AS start_time,
            to_char(o.end_time,'HH24:MI') AS end_time, o.place, o.purpose, o.status, o.reject_reason,
            u.name AS worker_name, u.phone, u.corp, u.division, u.team, u.position
       FROM overtime_requests o JOIN users u ON u.id=o.user_id
      WHERE u.is_active=TRUE ${onlyPending ? "AND o.status='pending'" : ''}
      ORDER BY (o.status='pending') DESC, o.work_date DESC, o.start_time`
  );
  const map = await buildApplicantLevelMap();
  const filtered = rows.filter((r: any) => canApproveThis(req, levelOf(map, r), r));
  res.json({ requests: filtered });
});

// POST /admin/overtime-requests/:id/decision — 승인/반려
router.post('/overtime-requests/:id/decision', async (req: Request, res: Response): Promise<void> => {
  if (!canApproveOvertime(req)) { res.status(403).json({ error: '팀장·본부장만 연장근무를 승인할 수 있습니다.' }); return; }
  const approve = req.body.approve === true || req.body.approve === 'true';
  const reason = (req.body.reason ?? '').trim() || null;
  const { rows: cur } = await pool.query(
    `SELECT o.status, u.team, u.division, u.corp, u.name AS worker_name, u.phone FROM overtime_requests o JOIN users u ON u.id=o.user_id WHERE o.id=$1`,
    [req.params.id]
  );
  if (!cur[0]) { res.status(404).json({ error: '신청 내역을 찾을 수 없습니다.' }); return; }
  const map = await buildApplicantLevelMap();
  if (!canApproveThis(req, levelOf(map, cur[0]), cur[0])) { res.status(403).json({ error: '이 신청의 승인 권한이 없습니다.' }); return; }
  const ad = (req as any).adminDevice;
  const { rows } = await pool.query(
    `UPDATE overtime_requests
       SET status=$1, reject_reason=$2, decided_by=$3, decided_by_name=$4, decided_at=now(), updated_at=now()
     WHERE id=$5 AND status='pending' RETURNING id`,
    [approve ? 'approved' : 'rejected', approve ? null : reason, req.user.userId, ad?.deviceName || null, req.params.id]
  );
  if (!rows[0]) { res.status(409).json({ error: '이미 처리된 신청입니다.' }); return; }
  await logAudit(req, approve ? '승인' : '반려', '연장근무', cur[0].worker_name);
  res.json({ success: true });
});

// ── 관리자 기기 관리 ──────────────────────────────────────────

// 내 기기 목록 + 권한자면 전체 대기 기기 목록
router.get('/my-devices', async (req: Request, res: Response): Promise<void> => {
  const isHolder = await reqIsAuthority(req); // 권한자만 전체 기기·대기 기기 목록 조회
  const DEV_COLS = 'id, device_id, device_name, corp, phone, personal_phone, is_approved, is_authority, permissions, roles, scope_teams, scope_divisions, scope_corps, is_locked, approved_at, created_at';
  // 공용 계정이라 user_id로 조회하면 '모든 관리자' 기기가 나온다. 비권한자에게 타인의 개인정보(본인 휴대)·권한이
  //  노출되지 않도록, 비권한자는 본인(현재) 기기만 반환한다. (UI도 기기 목록은 권한자에게만 노출)
  const { rows: myDevices } = isHolder
    ? await pool.query(`SELECT ${DEV_COLS} FROM admin_devices WHERE user_id=$1 ORDER BY created_at`, [req.user.userId])
    : await pool.query(`SELECT ${DEV_COLS} FROM admin_devices WHERE user_id=$1 AND device_id=$2 ORDER BY created_at`, [req.user.userId, req.user.deviceId]);
  let pendingDevices: any[] = [];
  if (isHolder) {
    const { rows } = await pool.query(
      `SELECT ad.id, ad.device_id, ad.device_name, ad.created_at, u.name AS owner_name, u.email AS owner_email, u.id AS owner_id
       FROM admin_devices ad JOIN users u ON u.id = ad.user_id
       WHERE ad.is_approved = FALSE ORDER BY ad.created_at`
    );
    pendingDevices = rows;
  }
  res.json({ myDevices, pendingDevices, isAuthorityHolder: isHolder });
});

// 특정 관리자의 기기 목록 — 권한자만 조회 가능(타인 기기의 개인정보·권한 노출 방지)
router.get('/admin-devices/:userId', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 조회할 수 있습니다.' }); return; }
  const { rows } = await pool.query(
    'SELECT id, device_id, device_name, corp, phone, personal_phone, is_approved, is_authority, permissions, roles, scope_teams, scope_divisions, scope_corps, is_locked, approved_at, created_at FROM admin_devices WHERE user_id=$1 ORDER BY created_at',
    [req.params.userId]
  );
  res.json({ devices: rows });
});

// 기기 승인 (권한자 기기만)
router.post('/devices/:id/approve', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 승인할 수 있습니다.' }); return; }
  const { rows } = await pool.query(
    'UPDATE admin_devices SET is_approved=TRUE, approved_by=$1, approved_at=now() WHERE id=$2 AND is_approved=FALSE RETURNING device_name',
    [req.user.userId, req.params.id]
  );
  if (!rows[0]) { res.status(404).json({ error: '승인할 기기를 찾을 수 없습니다.' }); return; }
  // 권한자는 '이름 그룹(같은 관리자명)' 단위다. 승인하는 순간, 같은 이름 그룹이 이미 권한자면
  //  이 기기도 권한자로 맞춰 그룹 일관성을 유지한다(그룹에 권한자가 없는 신규 인물은 비권한자로 남음 = 자동부여 아님).
  //  '승인' 자체가 권한자의 수동 확인 단계이므로, 초대만으로 권한자가 되던 과거 사고는 재발하지 않는다.
  const grpName: string = (rows[0].device_name ?? '').trim();
  if (grpName) {
    await pool.query(
      `UPDATE admin_devices SET is_authority = (
         SELECT bool_or(is_authority) FROM admin_devices WHERE device_name=$1 AND is_approved=TRUE
       ) WHERE device_name=$1 AND is_approved=TRUE`,
      [grpName]
    );
  }
  await logAudit(req, '승인', '관리자', grpName);
  res.json({ success: true });
});

// 기기 잠금 해제 (권한자만) — 비번 실패로 잠긴 특정 관리자 기기만 해제
router.post('/devices/:id/unlock', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 잠금 해제할 수 있습니다.' }); return; }
  const { rows } = await pool.query(
    'UPDATE admin_devices SET is_locked=FALSE, failed_login_attempts=0, locked_reason=NULL WHERE id=$1 RETURNING device_name',
    [req.params.id]
  );
  if (!rows[0]) { res.status(404).json({ error: '기기를 찾을 수 없습니다.' }); return; }
  await logAudit(req, '잠금해제', '관리자', rows[0].device_name, '기기 잠금 해제');
  res.json({ success: true });
});

// 기기 삭제 (권한자 기기만, 권한자 기기 자신은 삭제 불가)
router.delete('/devices/:id', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 삭제할 수 있습니다.' }); return; }
  const { rows } = await pool.query('SELECT is_authority, device_name FROM admin_devices WHERE id=$1', [req.params.id]);
  if (!rows[0]) { res.status(404).json({ error: '기기를 찾을 수 없습니다.' }); return; }
  // 권한자는 '기기 그룹(같은 관리자명)' 단위이며, 최소 3명(3그룹)을 유지한다.
  // 이 기기가 권한자 그룹의 '마지막 기기'라면 삭제 시 권한자 1명이 사라지므로,
  // 권한자 그룹이 3개 이하인 상황에서는 삭제를 막는다(먼저 다른 관리자에게 권한자 이전 필요).
  // (프론트(AdminStaff)도 동일 조건에서 삭제 버튼을 숨긴다 — 화면/서버 규칙 일치)
  if (rows[0].is_authority) {
    const name: string = (rows[0].device_name ?? '').trim();
    // 같은 그룹에 이 기기 말고 다른 기기가 남아 있으면, 삭제해도 권한자 그룹 수는 줄지 않음 → 허용
    const { rows: siblings } = await pool.query(
      'SELECT COUNT(*)::int AS c FROM admin_devices WHERE device_name=$1 AND id<>$2', [name, req.params.id]
    );
    if (siblings[0].c === 0) {
      // 이 기기가 그룹의 마지막 → 삭제하면 권한자 그룹 1개 감소
      const { rows: grp } = await pool.query('SELECT COUNT(DISTINCT device_name)::int AS c FROM admin_devices WHERE is_authority=TRUE');
      if (grp[0].c <= MIN_AUTHORITY_GROUPS) {
        res.status(400).json({ error: `권한자는 최소 ${MIN_AUTHORITY_GROUPS}명을 유지해야 합니다. 먼저 다른 관리자에게 권한자를 이전한 뒤 삭제하세요.` });
        return;
      }
    }
  }
  { const { rows: r } = await pool.query('DELETE FROM admin_devices WHERE id=$1 RETURNING device_name', [req.params.id]); await logAudit(req, '삭제', '관리자', r[0]?.device_name, '기기 삭제'); }
  res.json({ success: true });
});

// 기기 정보(관리자명=device_name, 업무용 전화번호, 읽기/쓰기, 권한 팀) 수정 — 최고관리자만
// 같은 관리자명을 가진 모든 기기에 함께 적용(동기화)한다.
// 관리자명을 '이미 존재하는 다른 관리자명'으로 바꾸면 두 관리자의 권한을 합집합으로 병합한다.
// (프론트에서 confirmMerge=true 확인을 받은 뒤 진행)
function normalizeTeams(input: any): string[] {
  let arr: string[];
  if (Array.isArray(input)) arr = input.map((x) => String(x).trim());
  else if (typeof input === 'string') arr = input.split(',').map((x) => x.trim());
  else arr = [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of arr) { if (t && t !== '전체' && !seen.has(t)) { seen.add(t); out.push(t); } }
  return out; // 빈 배열 허용(역할에 따라 담당 팀이 없을 수 있음)
}
// 담당 본부/법인 등 일반 문자열 배열 정규화(공백 제거·중복 제거, 빈 배열 허용)
function normalizeStrArr(input: any): string[] {
  let arr: string[];
  if (Array.isArray(input)) arr = input.map((x) => String(x).trim());
  else if (typeof input === 'string') arr = input.split(',').map((x) => x.trim());
  else arr = [];
  return Array.from(new Set(arr.filter(Boolean)));
}

// 권한 키/정규화는 공용 모듈(utils/permissions) 사용 (admin·auth 간 드리프트 방지)
// 로그 비고용: 권한 키 배열 → 사람이 읽는 라벨
const PERM_LABEL: Record<string, string> = {
  staff: '근로자관리 쓰기', report: '개별리포트 쓰기', settings: '설정 쓰기',
};
function permLabel(perms: string[]): string {
  const list = (perms || []).filter((k) => VALID_PERMS.includes(k)).map((k) => PERM_LABEL[k]);
  return list.length ? '읽기+' + list.join('+') : '읽기 전용';
}
const ROLE_LABEL: Record<string, string> = {
  director: '본부장', teamlead: '팀장', hr: '인적자원팀', general: '일반',
};
function rolesLabel(roles: string[]): string {
  const list = (roles || []).filter((k) => VALID_ROLES.includes(k)).map((k) => ROLE_LABEL[k]);
  return list.length ? list.join('·') : '(없음·보류)';
}
// 'YYYY-MM-DD' → 'MM/DD'
const mmdd = (d?: string) => (d ? d.slice(5).replace('-', '/') : '');
// 전화번호 포맷(로그용)
const fmtPhoneLog = (p?: string | null) => {
  const d = (p || '').replace(/\D/g, '');
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  return p || '';
};
const hhmm = (t?: string | null) => (t ? String(t).slice(0, 5) : '');

router.put('/devices/:id/info', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 수정할 수 있습니다.' }); return; }
  const { phone, confirmMerge } = req.body;
  const personalPhone = (req.body.personalPhone ?? '').trim() || null; // 본인 휴대전화(매칭용)
  const corp = (req.body.corp ?? '').trim() || null;   // 담당 법인(월간 리포트 발신담당 매핑에 사용)
  const newName = (req.body.deviceName ?? '').trim();
  if (!newName) { res.status(400).json({ error: '관리자명을 입력해주세요.' }); return; }
  const roles = normalizeRoles(req.body.roles);
  // 전화번호 필수 규칙: 본인 휴대 필수, 역할이 인적자원팀(hr)이면 업무용도 필수
  if (!personalPhone) { res.status(400).json({ error: '본인 휴대전화 번호를 입력해주세요.' }); return; }
  if (roles.includes('hr') && !(phone && String(phone).trim())) { res.status(400).json({ error: '인적자원팀은 업무용 전화번호도 입력해야 합니다.' }); return; }
  // 일반(general)은 읽기 전용 → 쓰기 권한 저장 안 함
  const permissions = roles.includes('general') ? [] : normalizePerms(req.body.permissions);
  const teams = normalizeTeams(req.body.teams);
  const divisions = normalizeStrArr(req.body.scopeDivisions);
  const corps = normalizeStrArr(req.body.scopeCorps);

  const { rows: cur } = await pool.query('SELECT device_name, permissions, roles, phone AS p, personal_phone AS pp, corp AS cp, scope_teams, scope_divisions, scope_corps FROM admin_devices WHERE id=$1', [req.params.id]);
  if (!cur[0]) { res.status(404).json({ error: '기기를 찾을 수 없습니다.' }); return; }
  const oldName: string = (cur[0].device_name ?? '').trim();
  const oldPerms: string[] = cur[0].permissions || [];
  const oldRoles: string[] = cur[0].roles || [];
  const oldPhone: string = cur[0].p || '';
  const oldPersonal: string = cur[0].pp || '';
  const oldCorp: string = cur[0].cp || '';
  const oldTeams: string[] = cur[0].scope_teams || [];
  const oldDivisions: string[] = cur[0].scope_divisions || [];
  const oldCorps: string[] = cur[0].scope_corps || [];

  // 이름이 바뀌었고, 바꾸려는 이름을 가진 '다른 그룹' 기기가 이미 있는지
  const isRename = newName !== oldName;
  let collision = false;
  if (isRename) {
    const { rows: ex } = await pool.query(
      'SELECT 1 FROM admin_devices WHERE device_name=$1 LIMIT 1', [newName]
    );
    collision = ex.length > 0;
  }

  // 권한자 그룹(이름)을 '기존의 다른 관리자 이름'으로 변경(병합)하는 것은 금지.
  // 그대로 두면 권한자 1명이 사라져 최소 인원 정책이 깨짐.
  // (반대로 일반 관리자를 권한자 이름으로 합치는 것 C→A 은 허용 — 그쪽이 권한자가 됨)
  if (collision) {
    const { rows: oa } = await pool.query('SELECT bool_or(is_authority) AS auth FROM admin_devices WHERE device_name=$1', [oldName]);
    if (oa[0]?.auth) {
      res.status(400).json({ error: '권한자 계정은 다른 관리자 이름으로 변경할 수 없습니다. 권한자를 넘기려면 "권한자 변경"을, 다른 관리자를 권한자로 만들려면 그 관리자의 이름을 권한자 이름으로 변경하세요.' });
      return;
    }
  }

  if (collision && !confirmMerge) {
    res.status(409).json({
      needMerge: true,
      error: '해당 관리자명은 이미 존재하여, 계속 진행할 경우 권한 범위가 변경됩니다. 계속 진행하시겠습니까?',
    });
    return;
  }

  let appliedPerms: string[] = permissions;   // 로그 비고용(적용된 최종 권한)
  let appliedTeams: string[] = teams;
  let appliedRoles: string[] = roles;
  let appliedDivs: string[] = divisions;
  let appliedCorps: string[] = corps;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (collision) {
      // 병합: oldName 그룹 + newName 그룹의 역할·권한·범위를 합집합으로
      const { rows: others } = await client.query(
        'SELECT permissions, roles, scope_teams, scope_divisions, scope_corps FROM admin_devices WHERE device_name=$1', [newName]
      );
      const permSet = new Set<string>(permissions);
      const roleSet = new Set<string>(roles);
      const teamSet = new Set<string>(teams);
      const divSet = new Set<string>(divisions);
      const corpSet = new Set<string>(corps);
      for (const o of others) {
        for (const p of (o.permissions || [])) permSet.add(p);
        for (const r of (o.roles || [])) roleSet.add(r);
        for (const t of (o.scope_teams || [])) { if (t && t !== '전체') teamSet.add(t); }
        for (const d of (o.scope_divisions || [])) divSet.add(d);
        for (const c of (o.scope_corps || [])) corpSet.add(c);
      }
      // 'general'이 섞이면 단독 규칙상 제거(다른 역할과 공존 불가)
      let mergedRoles = VALID_ROLES.filter((k) => roleSet.has(k));
      if (mergedRoles.length > 1) mergedRoles = mergedRoles.filter((r) => r !== 'general');
      appliedRoles = mergedRoles;
      const mergedPerms = mergedRoles.includes('general') ? [] : VALID_PERMS.filter((k) => permSet.has(k));
      appliedPerms = mergedPerms;
      const mergedTeams = Array.from(teamSet); appliedTeams = mergedTeams;
      const mergedDivs = Array.from(divSet); appliedDivs = mergedDivs;
      const mergedCorps = Array.from(corpSet); appliedCorps = mergedCorps;
      const names = oldName ? [oldName, newName] : [newName];
      await client.query(
        `UPDATE admin_devices SET device_name=$1, corp=$2, phone=$3, personal_phone=$11, permissions=$4, roles=$5, scope_teams=$6, scope_divisions=$7, scope_corps=$8
         WHERE device_name = ANY($9) OR id=$10`,
        [newName, corp, phone || null, mergedPerms, mergedRoles, mergedTeams, mergedDivs, mergedCorps, names, req.params.id, personalPhone]
      );
      // 병합된 그룹의 권한자 여부를 하나로 통일(둘 중 하나라도 권한자였으면 그룹 전체 권한자).
      //  승인된 기기만 대상으로 한다(승인 대기 기기에 권한자가 미리 찍히지 않도록 — approve 동기화와 일치).
      await client.query(
        `UPDATE admin_devices SET is_authority = (SELECT bool_or(is_authority) FROM admin_devices WHERE device_name=$1 AND is_approved=TRUE)
         WHERE device_name=$1 AND is_approved=TRUE`, [newName]
      );
    } else if (oldName) {
      // 같은 관리자명 그룹 전체에 동기화 (이름 변경 포함)
      await client.query(
        `UPDATE admin_devices SET device_name=$1, corp=$2, phone=$3, personal_phone=$11, permissions=$4, roles=$5, scope_teams=$6, scope_divisions=$7, scope_corps=$8
         WHERE device_name=$9 OR id=$10`,
        [newName, corp, phone || null, permissions, roles, teams, divisions, corps, oldName, req.params.id, personalPhone]
      );
    } else {
      // 기존 이름이 비어 있으면 이 기기 1개만 설정
      await client.query(
        `UPDATE admin_devices SET device_name=$1, corp=$2, phone=$3, personal_phone=$10, permissions=$4, roles=$5, scope_teams=$6, scope_divisions=$7, scope_corps=$8 WHERE id=$9`,
        [newName, corp, phone || null, permissions, roles, teams, divisions, corps, req.params.id, personalPhone]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  const parts: string[] = [];
  if (oldName && newName !== oldName) parts.push(`(이름)${oldName}->${newName}`);
  if (fmtPhoneLog(oldPhone) !== fmtPhoneLog(phone || '')) {
    parts.push(oldPhone ? `(업무용 전화번호)${fmtPhoneLog(oldPhone)}->${fmtPhoneLog(phone || '')}` : `(업무용 전화번호)${fmtPhoneLog(phone || '')}`);
  }
  if (fmtPhoneLog(oldPersonal) !== fmtPhoneLog(personalPhone || '')) {
    parts.push(oldPersonal ? `(본인 휴대전화)${fmtPhoneLog(oldPersonal)}->${fmtPhoneLog(personalPhone || '')}` : `(본인 휴대전화)${fmtPhoneLog(personalPhone || '')}`);
  }
  const newCorp = corp || '';
  if (oldCorp !== newCorp) parts.push(oldCorp ? `(담당 법인)${oldCorp}->${newCorp}` : `(담당 법인)${newCorp}`);
  const oldRL = rolesLabel(oldRoles), newRL = rolesLabel(appliedRoles);
  if (oldRL !== newRL) parts.push(`(역할)${oldRL}->${newRL}`);
  const oldPL = permLabel(oldPerms), newPL = permLabel(appliedPerms);
  if (oldPL !== newPL) parts.push(`(쓰기 권한)${oldPL}->${newPL}`);
  const joinOr = (a: string[]) => (a.length ? a.join(', ') : '-');
  if (joinOr(oldTeams.filter((t) => t !== '전체')) !== joinOr(appliedTeams)) parts.push(`(담당 팀)${joinOr(oldTeams.filter((t) => t !== '전체'))}->${joinOr(appliedTeams)}`);
  if (joinOr(oldDivisions) !== joinOr(appliedDivs)) parts.push(`(담당 본부)${joinOr(oldDivisions)}->${joinOr(appliedDivs)}`);
  if (joinOr(oldCorps) !== joinOr(appliedCorps)) parts.push(`(담당 법인)${joinOr(oldCorps)}->${joinOr(appliedCorps)}`);
  await logAudit(req, '수정', '관리자', newName, parts.join(', ') || null);
  res.json({ success: true, merged: collision });
});

// 기기 추가 초대(+버튼) — 권한자/최고관리자만. 등록 링크를 이메일 AND 문자로 발송한다.
// 링크를 '등록하려는 기기'에서 열면 공용 관리자 계정에 그 기기가 등록된다.
router.post('/devices/invite', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 기기를 추가할 수 있습니다.' }); return; }
  const managerName = (req.body.managerName ?? '').trim();
  const email = (req.body.email ?? '').trim() || null;
  const phone = (req.body.phone ?? '').trim() || null;            // 업무용 전화
  const personalPhone = (req.body.personalPhone ?? '').trim() || null; // 본인 휴대전화
  const corp = (req.body.corp ?? '').trim() || null;
  if (!managerName) { res.status(400).json({ error: '관리자명을 입력해주세요.' }); return; }
  const roles = normalizeRoles(req.body.roles);
  const permissions = roles.includes('general') ? [] : normalizePerms(req.body.permissions);
  const teams = normalizeTeams(req.body.teams);
  const scopeDivisions = normalizeStrArr(req.body.scopeDivisions);
  const scopeCorps = normalizeStrArr(req.body.scopeCorps);

  // 이미 존재하는 관리자명(그룹)인지 — 기존 그룹이면 전화/권한을 상속하므로 전화 필수검증 생략
  const { rows: dup } = await pool.query('SELECT 1 FROM admin_devices WHERE device_name=$1 LIMIT 1', [managerName]);
  const existingGroup = dup.length > 0;
  if (existingGroup && req.body.confirmMerge !== true) {
    res.status(409).json({
      needConfirm: true,
      error: '해당 관리자명은 이미 존재하여, 계속 진행할 경우 권한 범위가 변경됩니다. 계속 진행하시겠습니까?',
    });
    return;
  }
  // 신규 관리자일 때만 전화 필수(기존 그룹은 상속)
  if (!existingGroup) {
    if (!personalPhone) { res.status(400).json({ error: '본인 휴대전화 번호를 입력해주세요.' }); return; }
    if (roles.includes('hr') && !phone) { res.status(400).json({ error: '인적자원팀은 업무용 전화번호도 입력해야 합니다.' }); return; }
  }

  // nonce: 1회용 링크 식별자(한 초대로 기기 하나만 등록)
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  const token = jwt.sign(
    { purpose: 'admin-device-invite', uid: req.user.userId, managerName, email, phone, personalPhone, corp, permissions, roles, teams, scopeDivisions, scopeCorps, nonce },
    process.env.JWT_SECRET as string, { expiresIn: '7d' }
  );
  const base = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  const link = `${base}/admin/register-device?t=${encodeURIComponent(token)}`;
  // 발신번호: 033-340-0024 (SMS_SENDER 미설정 시에도 고정)
  const senderPhone = process.env.SMS_SENDER || '0333400024';
  try {
    // 등록 링크 SMS는 본인 휴대로 발송(기기추가 등 본인 휴대 미입력 시 입력된 전화로, 둘 다 없으면 이메일)
    const sent = await sendAdminDeviceInvite({ name: managerName, email, phone: personalPhone || phone, link, senderPhone });
    if (!sent.email && !sent.sms) { res.status(502).json({ error: '이메일/문자 발송에 실패했습니다. 발송 설정을 확인하세요.' }); return; }
    await logAudit(req, '초대', '관리자', managerName, '기기 등록 링크 발송');
    res.json({ success: true, sent });
  } catch (e: any) {
    res.status(502).json({ error: `발송 실패: ${e.message}` });
  }
});

// 권한자 이전 (현재 권한자 기기 → 대상 기기). 이전 후에는 재로그인 시 반영.
router.put('/authority/transfer', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 이전할 수 있습니다.' }); return; }
  const { targetDeviceId } = req.body; // admin_devices.id
  if (!targetDeviceId) { res.status(400).json({ error: 'targetDeviceId가 필요합니다.' }); return; }
  const { rows: target } = await pool.query(
    'SELECT device_name FROM admin_devices WHERE id=$1 AND is_approved=TRUE', [targetDeviceId]
  );
  if (!target[0]) { res.status(400).json({ error: '승인된 대상 기기를 찾을 수 없습니다.' }); return; }
  const targetName: string = (target[0].device_name ?? '').trim();
  // '변경'을 누른 본인 기기가 속한 그룹(device_name)의 권한을 대상 그룹으로 넘긴다.
  // 권한은 '기기 그룹(같은 관리자명)' 단위 → 대상 그룹의 승인된 기기 전부가 권한자가 된다.
  // (다른 이름의 권한자 그룹은 그대로 유지 → 권한자 수 보존)
  const { rows: meRows } = await pool.query(
    'SELECT device_name FROM admin_devices WHERE user_id=$1 AND device_id=$2', [req.user.userId, req.user.deviceId]
  );
  const myName: string = (meRows[0]?.device_name ?? '').trim();
  let belowMin = false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 내 그룹(같은 관리자명) 전체에서 권한 회수
    if (myName) await client.query('UPDATE admin_devices SET is_authority=FALSE WHERE device_name=$1', [myName]);
    // 대상 그룹(같은 관리자명)의 승인된 기기 전부에 권한 부여
    await client.query('UPDATE admin_devices SET is_authority=TRUE WHERE device_name=$1 AND is_approved=TRUE', [targetName]);
    // 권한자(그룹) 최소 인원 유지: 이전 결과 권한자 그룹이 기준 미만이면 되돌린다
    // (대상이 이미 권한자 그룹이면 내 그룹만 사라져 수가 줄 수 있음)
    const { rows: grp } = await client.query('SELECT COUNT(DISTINCT device_name)::int AS c FROM admin_devices WHERE is_authority=TRUE');
    if (grp[0].c < MIN_AUTHORITY_GROUPS) { belowMin = true; await client.query('ROLLBACK'); }
    else { await client.query('COMMIT'); }
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  if (belowMin) { res.status(400).json({ error: `권한자는 최소 ${MIN_AUTHORITY_GROUPS}명을 유지해야 합니다. 이미 권한자인 관리자에게는 이전할 수 없습니다(권한자 수가 줄어듦).` }); return; }
  const { rows: tn } = await pool.query('SELECT device_name FROM admin_devices WHERE id=$1', [targetDeviceId]);
  await logAudit(req, '권한자변경', '관리자', tn[0]?.device_name);
  res.json({ success: true });
});

// ── 발송 메시지 템플릿 (문자/이메일/푸시 제목·내용) ──────────
router.get('/message-templates', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query(
    'SELECT key, label, subject, body, placeholders, updated_at FROM message_templates ORDER BY key'
  );
  res.json({ templates: rows });
});

router.put('/message-templates/:key', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { subject, body } = req.body;
  const { rows } = await pool.query(
    `UPDATE message_templates SET subject=$1, body=$2, updated_at=now() WHERE key=$3
     RETURNING key, label, subject, body, placeholders`,
    [subject ?? '', body ?? '', req.params.key]
  );
  if (!rows[0]) { res.status(404).json({ error: '템플릿을 찾을 수 없습니다.' }); return; }
  invalidateTemplateCache();
  await logAudit(req, '수정', '메시지', rows[0]?.label, rows[0]?.label ? `(${rows[0].label})` : null);
  res.json({ success: true, template: rows[0] });
});

// ── 설정 (회사 지오펜스 — 레거시, 근무지로 대체 권장) ──────────

router.get('/company-settings', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query('SELECT * FROM company_settings ORDER BY id LIMIT 1');
  res.json({ settings: rows[0] || null });
});

router.post('/company-settings', permSettings, async (req: Request, res: Response): Promise<void> => {
  const { lat, lng, radiusMeters, description } = req.body;
  if (!lat || !lng) { res.status(400).json({ error: 'lat, lng는 필수입니다.' }); return; }
  const { rows: existing } = await pool.query('SELECT id FROM company_settings ORDER BY id LIMIT 1');
  if (existing.length > 0) {
    await pool.query('UPDATE company_settings SET lat=$1, lng=$2, radius_meters=$3, description=$4, updated_at=now() WHERE id=$5',
      [lat, lng, radiusMeters || 100, description || null, existing[0].id]);
  } else {
    await pool.query('INSERT INTO company_settings (lat, lng, radius_meters, description) VALUES ($1,$2,$3,$4)',
      [lat, lng, radiusMeters || 100, description || null]);
  }
  res.json({ success: true });
});

// ── 공휴일 관리 ──────────────────────────────────────────────────────────────
router.get('/holidays', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query('SELECT id, date::text AS date, name FROM public_holidays ORDER BY date');
  res.json({ holidays: rows });
});

router.post('/holidays', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { date, name } = req.body;
  if (!date) { res.status(400).json({ error: 'date는 필수입니다.' }); return; }
  const { rows } = await pool.query(
    'INSERT INTO public_holidays (date, name) VALUES ($1,$2) ON CONFLICT (date) DO UPDATE SET name=EXCLUDED.name RETURNING id, date::text AS date, name',
    [date, name || '']
  );
  const all = await pool.query('SELECT date::text AS date FROM public_holidays');
  refreshHolidayCache(all.rows.map((r: any) => r.date));
  await logAudit(req, '추가', '공휴일', rows[0]?.name);
  res.status(201).json({ holiday: rows[0] });
});

router.delete('/holidays/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM public_holidays WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '공휴일', r[0]?.name); }
  const all = await pool.query('SELECT date::text AS date FROM public_holidays');
  refreshHolidayCache(all.rows.map((r: any) => r.date));
  res.json({ success: true });
});

// ── 조직 마스터: 법인 ────────────────────────────────────────────────────────
router.get('/corporations', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query('SELECT id, name, address FROM corporations ORDER BY name');
  res.json({ corporations: rows });
});
router.post('/corporations', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name, address } = req.body;
  if (!name) { res.status(400).json({ error: '법인명은 필수입니다.' }); return; }
  try {
    const { rows } = await pool.query(
      'INSERT INTO corporations (name, address) VALUES ($1,$2) RETURNING id, name, address',
      [name, address || null]
    );
    await logAudit(req, '추가', '법인', rows[0]?.name);
    res.status(201).json({ corporation: rows[0] });
  } catch (e: any) {
    if (e.code === '23505') res.status(400).json({ error: '이미 등록된 법인명입니다.' });
    else res.status(500).json({ error: e.message });
  }
});
router.put('/corporations/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name, address } = req.body;
  if (!name || !name.trim()) { res.status(400).json({ error: '법인명은 필수입니다.' }); return; }
  const newName = name.trim();
  const { rows: cur } = await pool.query('SELECT name FROM corporations WHERE id=$1', [req.params.id]);
  if (!cur[0]) { res.status(404).json({ error: '법인을 찾을 수 없습니다.' }); return; }
  const oldName = cur[0].name;
  try {
    await pool.query('UPDATE corporations SET name=$1, address=$2 WHERE id=$3', [newName, address ?? null, req.params.id]);
  } catch (e: any) { if (e.code === '23505') { res.status(400).json({ error: '이미 등록된 법인명입니다.' }); return; } throw e; }
  if (oldName !== newName) {
    // 근로자 법인명 자동 변경
    await pool.query('UPDATE users SET corp=$1 WHERE corp=$2', [newName, oldName]);
    // 관리자 담당 법인(목록) 내 토큰도 치환
    const { rows: ads } = await pool.query("SELECT id, corp FROM admin_devices WHERE corp IS NOT NULL AND corp<>''");
    for (const ad of ads) {
      const toks = String(ad.corp).split(/[,·]/).map((s: string) => s.trim()).filter(Boolean);
      if (toks.includes(oldName)) {
        const nt = Array.from(new Set(toks.map((t: string) => (t === oldName ? newName : t))));
        await pool.query('UPDATE admin_devices SET corp=$1 WHERE id=$2', [nt.join(', '), ad.id]);
      }
    }
    // 인적자원팀 담당 법인(scope_corps) 토큰 치환
    await pool.query('UPDATE admin_devices SET scope_corps = array_replace(scope_corps, $1, $2) WHERE $1 = ANY(scope_corps)', [oldName, newName]);
  }
  await logAudit(req, '수정', '법인', newName, oldName !== newName ? `(법인명)${oldName}->${newName}` : null);
  res.json({ success: true });
});
router.delete('/corporations/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM corporations WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '법인', r[0]?.name); }
  res.json({ success: true });
});

// ── 조직 마스터: 본부 및 팀 ───────────────────────────────────────────────────
router.get('/divisions', async (_req: Request, res: Response): Promise<void> => {
  const { rows: divs } = await pool.query('SELECT id, name FROM divisions ORDER BY name');
  const { rows: teams } = await pool.query('SELECT id, division_id, name FROM teams ORDER BY name');
  const byDiv: Record<string, any[]> = {};
  for (const t of teams) (byDiv[t.division_id] ||= []).push({ id: t.id, name: t.name });
  res.json({ divisions: divs.map((d: any) => ({ ...d, teams: byDiv[d.id] || [] })) });
});
// 본부 생성 (팀 여러 개 동시 생성 가능)
router.post('/divisions', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name, teams } = req.body;
  if (!name) { res.status(400).json({ error: '본부명은 필수입니다.' }); return; }
  try {
    const { rows } = await pool.query('INSERT INTO divisions (name) VALUES ($1) RETURNING id, name', [name]);
    const div = rows[0];
    const teamNames: string[] = Array.isArray(teams) ? teams.filter((t: string) => t && t.trim()) : [];
    for (const tn of teamNames) {
      await pool.query('INSERT INTO teams (division_id, name) VALUES ($1,$2) ON CONFLICT (division_id, name) DO NOTHING', [div.id, tn.trim()]);
    }
    await logAudit(req, '추가', '본부', div?.name);
    res.status(201).json({ division: div });
  } catch (e: any) {
    if (e.code === '23505') res.status(400).json({ error: '이미 등록된 본부명입니다.' });
    else res.status(500).json({ error: e.message });
  }
});
router.put('/divisions/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name } = req.body;
  if (!name || !name.trim()) { res.status(400).json({ error: '본부명은 필수입니다.' }); return; }
  const newName = name.trim();
  const { rows: cur } = await pool.query('SELECT name FROM divisions WHERE id=$1', [req.params.id]);
  if (!cur[0]) { res.status(404).json({ error: '본부를 찾을 수 없습니다.' }); return; }
  const oldName = cur[0].name;
  try {
    await pool.query('UPDATE divisions SET name=$1 WHERE id=$2', [newName, req.params.id]);
  } catch (e: any) { if (e.code === '23505') { res.status(400).json({ error: '이미 등록된 본부명입니다.' }); return; } throw e; }
  if (oldName !== newName) {
    await pool.query('UPDATE users SET division=$1 WHERE division=$2', [newName, oldName]);
    // 본부장 담당 본부(scope_divisions) 토큰 치환
    await pool.query('UPDATE admin_devices SET scope_divisions = array_replace(scope_divisions, $1, $2) WHERE $1 = ANY(scope_divisions)', [oldName, newName]);
  }
  await logAudit(req, '수정', '본부', newName, oldName !== newName ? `(본부명)${oldName}->${newName}` : null);
  res.json({ success: true });
});
router.delete('/divisions/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM divisions WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '본부', r[0]?.name); } // 팀은 CASCADE 삭제
  res.json({ success: true });
});
// 권한 부여 대상 선택용 관리자 목록(승인된 기기의 관리자명, 중복 제거)
router.get('/managers', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query(
    `SELECT device_name AS name, bool_or(is_authority) AS is_authority
       FROM admin_devices
      WHERE device_name IS NOT NULL AND device_name <> '' AND is_approved = TRUE
      GROUP BY device_name ORDER BY device_name`
  );
  res.json({ managers: rows });
});

// 팀 단건 추가 (기존 본부에) — grantTo로 지정한 관리자(들)의 권한 팀에 새 팀을 추가한다.
router.post('/divisions/:id/teams', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name } = req.body;
  const grantTo: string[] = Array.isArray(req.body.grantTo) ? req.body.grantTo : [];
  if (!name) { res.status(400).json({ error: '팀명은 필수입니다.' }); return; }
  const teamName = name.trim();
  try {
    const { rows } = await pool.query(
      'INSERT INTO teams (division_id, name) VALUES ($1,$2) RETURNING id, division_id, name',
      [req.params.id, teamName]
    );
    // 선택한 관리자들의 권한 팀에 새 팀 추가('전체' 보유자는 이미 전부 열람하므로 제외)
    if (grantTo.length > 0) {
      await pool.query(
        `UPDATE admin_devices
            SET scope_teams = ARRAY(SELECT DISTINCT unnest(scope_teams || ARRAY[$1]))
          WHERE device_name = ANY($2) AND NOT ('전체' = ANY(scope_teams))`,
        [teamName, grantTo]
      );
    }
    await logAudit(req, '추가', '팀', rows[0]?.name);
    res.status(201).json({ team: rows[0] });
  } catch (e: any) {
    if (e.code === '23505') res.status(400).json({ error: '이미 등록된 팀명입니다.' });
    else res.status(500).json({ error: e.message });
  }
});
router.put('/teams/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name } = req.body;
  if (!name || !name.trim()) { res.status(400).json({ error: '팀명은 필수입니다.' }); return; }
  const newName = name.trim();
  const { rows: cur } = await pool.query('SELECT name FROM teams WHERE id=$1', [req.params.id]);
  if (!cur[0]) { res.status(404).json({ error: '팀을 찾을 수 없습니다.' }); return; }
  const oldName = cur[0].name;
  try {
    await pool.query('UPDATE teams SET name=$1 WHERE id=$2', [newName, req.params.id]);
  } catch (e: any) { if (e.code === '23505') { res.status(400).json({ error: '이미 등록된 팀명입니다.' }); return; } throw e; }
  if (oldName !== newName) {
    await pool.query('UPDATE users SET team=$1 WHERE team=$2', [newName, oldName]);
    // 관리자 권한 팀(배열) 내 팀명도 치환
    await pool.query('UPDATE admin_devices SET scope_teams = array_replace(scope_teams, $1, $2) WHERE $1 = ANY(scope_teams)', [oldName, newName]);
  }
  await logAudit(req, '수정', '팀', newName, oldName !== newName ? `(팀명)${oldName}->${newName}` : null);
  res.json({ success: true });
});
router.delete('/teams/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM teams WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '팀', r[0]?.name); }
  res.json({ success: true });
});

// ── 조직 마스터: 직급 ────────────────────────────────────────────────────────
router.get('/positions', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query('SELECT id, name FROM positions ORDER BY name');
  res.json({ positions: rows });
});

// 필터(법인/본부·팀/직급) 선택지 — 본인 권한 범위로 제한해 조직도 노출을 막는다.
//  권한자: 전체 마스터. 그 외: 내가 볼 수 있는 근로자에 실제로 존재하는 값만.
router.get('/filter-options', async (req: Request, res: Response): Promise<void> => {
  if (getScope(req).all) {
    const { rows: corps } = await pool.query('SELECT name FROM corporations ORDER BY name');
    const { rows: divs } = await pool.query('SELECT id, name FROM divisions ORDER BY name');
    const { rows: teams } = await pool.query('SELECT division_id, name FROM teams ORDER BY name');
    const byDiv: Record<string, any[]> = {};
    for (const t of teams) (byDiv[t.division_id] ||= []).push({ name: t.name });
    const { rows: pos } = await pool.query('SELECT name FROM positions ORDER BY name');
    res.json({
      corporations: corps,
      divisions: divs.map((d: any) => ({ name: d.name, teams: byDiv[d.id] || [] })),
      positions: pos,
    });
    return;
  }
  // 범위 내 근로자에 존재하는 값만 distinct 추출
  const params: any[] = [];
  const where = scopeClause(req, 'u', params);
  const { rows } = await pool.query(
    `SELECT DISTINCT u.corp, u.division, u.team, u.position
       FROM users u WHERE u.is_active=TRUE AND u.role='worker' AND ${where}`,
    params
  );
  const corpSet = new Set<string>();
  const posSet = new Set<string>();
  const divTeams: Record<string, Set<string>> = {};
  for (const r of rows) {
    if (r.corp) corpSet.add(r.corp);
    if (r.position) posSet.add(r.position);
    if (r.division) { (divTeams[r.division] ||= new Set()); if (r.team) divTeams[r.division].add(r.team); }
    else if (r.team) { (divTeams['(미지정)'] ||= new Set()).add(r.team); }
  }
  const sortKo = (a: string, b: string) => a.localeCompare(b, 'ko');
  res.json({
    corporations: Array.from(corpSet).sort(sortKo).map((name) => ({ name })),
    divisions: Object.keys(divTeams).sort(sortKo).map((name) => ({
      name, teams: Array.from(divTeams[name]).sort(sortKo).map((tn) => ({ name: tn })),
    })),
    positions: Array.from(posSet).sort(sortKo).map((name) => ({ name })),
  });
});
// 여러 개 동시 추가 가능
router.post('/positions', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const names: string[] = Array.isArray(req.body.names) ? req.body.names : (req.body.name ? [req.body.name] : []);
  const clean = names.map((n) => (n || '').trim()).filter(Boolean);
  if (clean.length === 0) { res.status(400).json({ error: '직급명은 필수입니다.' }); return; }
  const added: any[] = [];
  for (const n of clean) {
    const { rows } = await pool.query(
      'INSERT INTO positions (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id, name', [n]
    );
    if (rows[0]) added.push(rows[0]);
  }
  await logAudit(req, '추가', '직급', added.map((p: any) => p.name).join(', '));
  res.status(201).json({ positions: added });
});
router.put('/positions/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name } = req.body;
  if (!name || !name.trim()) { res.status(400).json({ error: '직급명은 필수입니다.' }); return; }
  const newName = name.trim();
  const { rows: cur } = await pool.query('SELECT name FROM positions WHERE id=$1', [req.params.id]);
  if (!cur[0]) { res.status(404).json({ error: '직급을 찾을 수 없습니다.' }); return; }
  const oldName = cur[0].name;
  try {
    await pool.query('UPDATE positions SET name=$1 WHERE id=$2', [newName, req.params.id]);
  } catch (e: any) { if (e.code === '23505') { res.status(400).json({ error: '이미 등록된 직급명입니다.' }); return; } throw e; }
  if (oldName !== newName) await pool.query('UPDATE users SET position=$1 WHERE position=$2', [newName, oldName]);
  await logAudit(req, '수정', '직급', newName, oldName !== newName ? `(직급명)${oldName}->${newName}` : null);
  res.json({ success: true });
});
router.delete('/positions/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM positions WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '직급', r[0]?.name); }
  res.json({ success: true });
});

// ── 조직 마스터: 근무시간(직무 프리셋) ────────────────────────────────────────
router.get('/job-schedules', async (_req: Request, res: Response): Promise<void> => {
  const { rows } = await pool.query(
    `SELECT id, name, to_char(work_start,'HH24:MI') AS "workStart", to_char(work_end,'HH24:MI') AS "workEnd",
            to_char(break_start,'HH24:MI') AS "breakStart", to_char(break_end,'HH24:MI') AS "breakEnd"
     FROM job_schedules ORDER BY name`
  );
  res.json({ jobSchedules: rows });
});
router.post('/job-schedules', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name, workStart, workEnd, breakStart, breakEnd } = req.body;
  if (!name) { res.status(400).json({ error: '직무명은 필수입니다.' }); return; }
  try {
    const { rows } = await pool.query(
      `INSERT INTO job_schedules (name, work_start, work_end, break_start, break_end)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, name`,
      [name, workStart || '09:00', workEnd || '18:00', breakStart || '12:00', breakEnd || '13:00']
    );
    await logAudit(req, '추가', '근무시간 및 직무', rows[0]?.name);
    res.status(201).json({ jobSchedule: rows[0] });
  } catch (e: any) {
    if (e.code === '23505') res.status(400).json({ error: '이미 등록된 직무명입니다.' });
    else res.status(500).json({ error: e.message });
  }
});
router.put('/job-schedules/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const { name, workStart, workEnd, breakStart, breakEnd } = req.body;
  // 변경 전 값
  const { rows: ojr } = await pool.query(
    `SELECT name, to_char(work_start,'HH24:MI') ws, to_char(work_end,'HH24:MI') we,
            to_char(break_start,'HH24:MI') bs, to_char(break_end,'HH24:MI') be
       FROM job_schedules WHERE id=$1`, [req.params.id]
  );
  const oj = ojr[0];
  if (!oj) { res.status(404).json({ error: '직무를 찾을 수 없습니다.' }); return; }
  const { rows } = await pool.query(
    `UPDATE job_schedules SET name=$1, work_start=$2, work_end=$3, break_start=$4, break_end=$5
     WHERE id=$6 RETURNING id, name`,
    [name, workStart, workEnd, breakStart, breakEnd, req.params.id]
  );
  // 일괄 적용: 이 직무를 쓰면서 '기존 직무 시간 그대로'인 근로자만 새 시간으로 변경(개별 관리자는 제외).
  if (`${oj.ws}~${oj.we}` !== `${hhmm(workStart)}~${hhmm(workEnd)}`) {
    await pool.query(
      `UPDATE users SET scheduled_start=$1, scheduled_end=$2
        WHERE job_title=$3 AND to_char(scheduled_start,'HH24:MI')=$4 AND to_char(scheduled_end,'HH24:MI')=$5`,
      [workStart, workEnd, oj.name, oj.ws, oj.we]
    );
  }
  if (`${oj.bs}~${oj.be}` !== `${hhmm(breakStart)}~${hhmm(breakEnd)}`) {
    await pool.query(
      `UPDATE users SET lunch_start=$1, lunch_end=$2
        WHERE job_title=$3 AND to_char(lunch_start,'HH24:MI')=$4 AND to_char(lunch_end,'HH24:MI')=$5`,
      [breakStart, breakEnd, oj.name, oj.bs, oj.be]
    );
  }
  // 직무명 변경 시 해당 직무 근로자 전원의 직무명도 변경(별도 관리 없음 → 무조건 적용)
  if (oj.name !== name) {
    await pool.query('UPDATE users SET job_title=$1 WHERE job_title=$2', [name, oj.name]);
  }
  const jparts: string[] = [];
  if (oj.name !== name) jparts.push(`(직무명)${oj.name}->${name}`);
  if (`${oj.ws}~${oj.we}` !== `${hhmm(workStart)}~${hhmm(workEnd)}`) jparts.push(`(직무 근무시간)${oj.ws}~${oj.we}->${hhmm(workStart)}~${hhmm(workEnd)}`);
  if (`${oj.bs}~${oj.be}` !== `${hhmm(breakStart)}~${hhmm(breakEnd)}`) jparts.push(`(직무 휴게시간)${oj.bs}~${oj.be}->${hhmm(breakStart)}~${hhmm(breakEnd)}`);
  await logAudit(req, '수정', '근무시간 및 직무', name, jparts.join(', ') || null);
  res.json({ jobSchedule: rows[0] });
});
router.delete('/job-schedules/:id', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  { const { rows: r } = await pool.query('DELETE FROM job_schedules WHERE id=$1 RETURNING name', [req.params.id]); await logAudit(req, '삭제', '근무시간 및 직무', r[0]?.name); }
  res.json({ success: true });
});

// ── 일괄 등록: 공휴일 ─────────────────────────────────────────────────────────
router.post('/holidays/bulk', requireAdmin, permSettings, async (req: Request, res: Response): Promise<void> => {
  const rows: any[] = Array.isArray(req.body.rows) ? req.body.rows : [];
  let success = 0; const failed: any[] = []; const okDates: string[] = [];
  for (const r of rows) {
    const date = (r.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { failed.push({ date: r.date, name: r.name, reason: '날짜 형식 오류(YYYY-MM-DD)' }); continue; }
    try {
      await pool.query('INSERT INTO public_holidays (date, name) VALUES ($1,$2) ON CONFLICT (date) DO UPDATE SET name=EXCLUDED.name', [date, (r.name || '').trim()]);
      success++; okDates.push(mmdd(date));
    } catch (e: any) { failed.push({ date: r.date, name: r.name, reason: e.message }); }
  }
  const all = await pool.query('SELECT date::text AS date FROM public_holidays');
  refreshHolidayCache(all.rows.map((x: any) => x.date));
  if (success > 0) {
    await logAudit(req, '추가', '공휴일', `엑셀 일괄 ${success}개`, `(공휴일)${okDates.join(', ')} 총 ${success}일`);
  }
  res.json({ success, failed });
});

// ── 일괄 등록: 직원 ───────────────────────────────────────────────────────────
router.post('/workers/bulk', requireAdmin, permStaff, async (req: Request, res: Response): Promise<void> => {
  const rows: any[] = Array.isArray(req.body.rows) ? req.body.rows : [];
  // 근무지·직무 이름 → 매핑 준비
  const { rows: wps } = await pool.query('SELECT id, name FROM workplaces');
  const wpByName: Record<string, string> = {}; for (const w of wps) wpByName[w.name] = w.id;
  const { rows: jss } = await pool.query(
    `SELECT name, to_char(work_start,'HH24:MI') s, to_char(work_end,'HH24:MI') e,
            to_char(break_start,'HH24:MI') bs, to_char(break_end,'HH24:MI') be FROM job_schedules`
  );
  const jsByName: Record<string, any> = {}; for (const j of jss) jsByName[j.name] = j;
  // 조직 마스터(설정 등록값)로 직급/법인/본부/팀 검증 준비
  const { rows: posRows } = await pool.query('SELECT name FROM positions');
  const posSet = new Set<string>(posRows.map((p: any) => p.name));
  const { rows: corpRows } = await pool.query('SELECT name FROM corporations');
  const corpSet = new Set<string>(corpRows.map((c: any) => c.name));
  const { rows: divRows } = await pool.query('SELECT id, name FROM divisions');
  const divSet = new Set<string>(divRows.map((d: any) => d.name));
  const divIdToName: Record<string, string> = {}; for (const d of divRows) divIdToName[d.id] = d.name;
  const { rows: teamRows } = await pool.query('SELECT division_id, name FROM teams');
  const teamSet = new Set<string>(teamRows.map((t: any) => t.name));
  const divTeamPairs = new Set<string>(teamRows.map((t: any) => `${divIdToName[t.division_id]}\u0000${t.name}`));

  let success = 0; const failed: any[] = []; const okNames: string[] = [];
  for (const r of rows) {
    const name = (r.name || '').trim();
    const phoneDigits = (r.phone || '').replace(/\D/g, '');
    const info = { corp: r.corp, division: r.division, team: r.team, jobTitle: r.jobTitle, name };
    if (!name || !phoneDigits) { failed.push({ ...info, reason: '이름/전화번호 누락' }); continue; }
    // 법인/본부/팀: 설정에 등록된 값이 아니면 실패 (예전 양식·오타 유입 방지)
    const corp = (r.corp || '').trim(), division = (r.division || '').trim(), team = (r.team || '').trim();
    const position = (r.position || '').trim();
    const orgReasons: string[] = [];
    if (position && !posSet.has(position)) orgReasons.push(`직급 '${position}' 미등록`);
    if (corp && !corpSet.has(corp)) orgReasons.push(`법인 '${corp}' 미등록`);
    if (division && !divSet.has(division)) orgReasons.push(`본부 '${division}' 미등록`);
    if (team) {
      if (!teamSet.has(team)) orgReasons.push(`팀 '${team}' 미등록`);
      else if (division && !divTeamPairs.has(`${division}\u0000${team}`)) orgReasons.push(`팀 '${team}'은(는) 본부 '${division}' 소속이 아님`);
    }
    if (orgReasons.length) { failed.push({ ...info, reason: orgReasons.join(', ') }); continue; }
    // 쓰기는 읽기 범위 안에서만: 범위 밖 팀/본부/법인은 실패 처리(권한자는 제한 없음)
    if (!workerRowInScope(req, { team, division, corp })) { failed.push({ ...info, reason: '권한 범위 밖(팀/본부/법인)' }); continue; }
    const workplaceId = r.workplaceName ? wpByName[String(r.workplaceName).trim()] : null;
    if (r.workplaceName && !workplaceId) { failed.push({ ...info, reason: `근무지 '${r.workplaceName}' 없음` }); continue; }
    const js = r.jobTitle ? jsByName[String(r.jobTitle).trim()] : null;
    if (r.jobTitle && !js) { failed.push({ ...info, reason: `직무 '${r.jobTitle}' 없음` }); continue; }
    const times = js ? { s: js.s, e: js.e, bs: js.bs, be: js.be } : { s: '09:00', e: '18:00', bs: '12:00', be: '13:00' };
    const noteExempt = String(r.noteExempt) === '1' || r.noteExempt === true;
    const flex = String(r.flexSchedule) === '1' || r.flexSchedule === true;
    const irregular = flex ? false : (String(r.irregularWorker) === '1' || r.irregularWorker === true); // 유동·비정기 상호배타
    try {
      const passwordHash = await bcrypt.hash(phoneDigits, 12);
      // 신규 등록 전용: 전화번호가 이미 있으면(활성·삭제 불문) 거부. 기존 수정·복구는 관리자 화면에서만.
      const { rows: existing } = await pool.query(
        `SELECT id, is_active FROM users WHERE regexp_replace(phone,'\\D','','g')=$1 LIMIT 1`, [phoneDigits]);
      if (existing[0]) {
        failed.push({ ...info, reason: existing[0].is_active ? '이미 등록된 전화번호' : '삭제 이력 존재 — 관리자 화면에서 복구' });
        continue;
      }
      await pool.query(
        `INSERT INTO users (email, password_hash, name, phone, position, corp, division, team, job_title, remark,
           scheduled_start, scheduled_end, lunch_start, lunch_end, workplace_id, note_exempt, irregular_worker, flex_schedule)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [r.email || null, passwordHash, name, r.phone, r.position || null, r.corp || null, r.division || null, r.team || null, r.jobTitle || null, r.remark || null,
         times.s, times.e, times.bs, times.be, workplaceId, noteExempt, irregular, flex]
      );
      success++; okNames.push(name);
    } catch (e: any) {
      failed.push({ ...info, reason: e.code === '23505' ? '중복(전화번호/이메일)' : e.message });
    }
  }
  if (success > 0 || failed.length > 0) {
    const failText = failed.length
      ? `, 실패: ${failed.map((f) => `${f.name || '(이름없음)'}(사유: ${f.reason})`).join(', ')}`
      : '';
    await logAudit(req, '추가', '근로자', `엑셀 일괄 ${success}명`, `(근로자)${okNames.join(', ')} 총 ${success}명${failText}`);
  }
  res.json({ success, failed });
});

// ── 인원 직접 검색 (동명이인 구분용) ─────────────────────────────────────────
router.get('/worker-search', async (req: Request, res: Response): Promise<void> => {
  const name = ((req.query.name as string) || '').trim();
  if (!name) { res.json({ workers: [] }); return; }
  // 권한 범위 밖 근로자는 검색 결과에서 제외 (법인/본부/팀/근무지 노출 방지)
  const params: unknown[] = [name];
  const scopeCl = scopeClause(req, 'u', params);
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.corp, u.division, u.team, w.name AS workplace_name
     FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id
     WHERE u.is_active=TRUE AND u.role='worker' AND u.name=$1 AND ${scopeCl}
     ORDER BY u.corp NULLS LAST, u.division NULLS LAST, u.team NULLS LAST`,
    params
  );
  res.json({ workers: rows });
});

// 권한 범위 밖 인원 검색 감지: 이름으로 검색했을 때, 존재하지만 내 권한 팀 밖이라 볼 수 없는 직원명을 반환.
// (어느 화면이든 '열람 권한이 없습니다' 안내를 띄우기 위함)
router.get('/worker-access-check', async (req: Request, res: Response): Promise<void> => {
  const name = ((req.query.name as string) || '').trim();
  if (!name) { res.json({ blocked: [] }); return; }
  if (getScope(req).all) { res.json({ blocked: [] }); return; }   // 권한자/전체는 제한 없음
  const { rows } = await pool.query(
    `SELECT u.name, u.team, u.division, u.corp FROM users u
      WHERE u.is_active=TRUE AND u.role='worker' AND u.name ILIKE $1`,
    [`%${name}%`]
  );
  const blocked = Array.from(new Set(rows.filter((r: any) => !workerRowInScope(req, r)).map((r: any) => r.name)));
  res.json({ blocked });
});

// 현재 로그인 기기의 최신 권한(권한자/세부권한) — 재로그인 없이 새로고침으로 반영하기 위함
router.get('/me', async (req: Request, res: Response): Promise<void> => {
  const ad = (req as any).adminDevice || {};
  res.json({
    isAuthorityHolder: !!ad.isAuthority,
    permissions: ad.permissions || [],
    roles: ad.roles || [],
    scopeDivisions: ad.scopeDivisions || [],
    scopeTeams: ad.scopeTeams || [],
    scopeCorps: ad.scopeCorps || [],
    canSendReport: canSendReport(req),
    // 프론트 편의 플래그
    canWriteSettings: hasPerm(req, 'settings'),
    canWriteStaff: hasPerm(req, 'staff'),
    canWriteReport: hasPerm(req, 'report'),
    readOnly: !ad.isAuthority && (ad.roles || []).includes('general'),
  });
});

// ── 작업 기록(감사 로그) 조회 — 권한자만 ───────────────────────────────────────
router.get('/logs', async (req: Request, res: Response): Promise<void> => {
  if (!(await reqIsAuthority(req))) { res.status(403).json({ error: '권한자만 조회할 수 있습니다.' }); return; }
  const { from, to, admin, worker } = req.query as Record<string, string>;
  const conds: string[] = [];
  const params: unknown[] = [];
  if (from)   { params.push(from);         conds.push(`(created_at AT TIME ZONE 'Asia/Seoul')::date >= $${params.length}::date`); }
  if (to)     { params.push(to);           conds.push(`(created_at AT TIME ZONE 'Asia/Seoul')::date <= $${params.length}::date`); }
  if (admin)  { params.push(`%${admin}%`); conds.push(`admin_name ILIKE $${params.length}`); }
  if (worker) { params.push(`%${worker}%`);conds.push(`target_name ILIKE $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT to_char(created_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI') AS at,
            admin_name, action, entity, target_name, detail
       FROM audit_logs ${where} ORDER BY created_at DESC LIMIT 1000`,
    params
  );
  res.json({ logs: rows });
});

// ── 전체현황: 월간 근태대장 ───────────────────────────────────────────────────
router.get('/monthly-overview', async (req: Request, res: Response): Promise<void> => {
  const now = new Date();
  const year  = parseInt((req.query.year as string) || String(now.getFullYear()), 10);
  const month = parseInt((req.query.month as string) || String(now.getMonth() + 1), 10); // 1-12
  const { corp, division, team, position, userIds } = req.query;
  const pageNum = Math.max(1, parseInt((req.query.page as string) || '1', 10));
  const PER_PAGE = 30;

  const daysInMonth = new Date(year, month, 0).getDate();
  const mm = String(month).padStart(2, '0');
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
  const fromDate = `${year}-${mm}-01`;
  const toDate   = `${year}-${mm}-${String(daysInMonth).padStart(2, '0')}`;

  // 공휴일 (해당 월)
  const { rows: holRows } = await pool.query(
    `SELECT date::text AS date, name FROM public_holidays WHERE date>=$1 AND date<=$2`, [fromDate, toDate]
  );
  const holidays: Record<string, string> = {};
  for (const h of holRows) holidays[h.date] = h.name;

  // 대상 직원
  const conds = ["u.is_active=TRUE", "u.role='worker'"];
  const params: unknown[] = [];
  if (userIds) {
    const ids = String(userIds).split(',').filter(Boolean);
    params.push(ids); conds.push(`u.id = ANY($${params.length})`);
  } else {
    if (corp)     { params.push(corp);     conds.push(`u.corp=$${params.length}`); }
    if (division) { params.push(division); conds.push(`u.division=$${params.length}`); }
    if (team)     { params.push(team);     conds.push(`u.team=$${params.length}`); }
    if (position) { params.push(position); conds.push(`u.position=$${params.length}`); }
  }
  // 권한 범위 적용 — 전체현황도 직원관리/개별리포트와 동일하게 필터
  conds.push(scopeClause(req, 'u', params));
  const full = req.query.full === '1'; // 다운로드용: 페이지네이션 없이 전체 + 출퇴근지·비고 포함
  const { rows: allWorkers } = await pool.query(
    `SELECT u.id, u.name, u.corp, u.division, u.team, u.position, u.remark, u.note_exempt, u.irregular_worker, u.flex_schedule,
            w.name AS workplace_name
     FROM users u LEFT JOIN workplaces w ON u.workplace_id=w.id
     WHERE ${conds.join(' AND ')} ORDER BY u.name`, params
  );
  const total = allWorkers.length;
  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const pageWorkers = full ? allWorkers : allWorkers.slice((pageNum - 1) * PER_PAGE, pageNum * PER_PAGE);

  // 해당 월 출퇴근 기록
  const ids = pageWorkers.map((w: any) => w.id);
  const recByUserDate: Record<string, any> = {};
  if (ids.length) {
    const { rows: recs } = await pool.query(
      `SELECT user_id, date::text AS date, check_in_time, check_out_time, status,
              work_note_in, work_note_out, check_in_place, check_out_place, work_note_today, daily_report, leave_type
       FROM attendance_records WHERE user_id=ANY($1) AND date>=$2 AND date<=$3`,
      [ids, fromDate, toDate]
    );
    for (const r of recs) recByUserDate[`${r.user_id}|${r.date}`] = r;
  }

  // 유동 근무자의 등록 일정(근무일 판정용)
  const flexSchedSet = new Set<string>();
  const flexIds = pageWorkers.filter((w: any) => w.flex_schedule).map((w: any) => w.id);
  if (flexIds.length) {
    const { rows: wsRows } = await pool.query(
      'SELECT user_id, work_date::text AS date FROM worker_schedules WHERE user_id=ANY($1) AND work_date>=$2 AND work_date<=$3',
      [flexIds, fromDate, toDate]);
    for (const s of wsRows) flexSchedSet.add(`${s.user_id}|${s.date}`);
  }

  const dowOf = (d: number) => new Date(Date.UTC(year, month - 1, d, 12)).getUTCDay(); // 0=일,6=토
  const hhmm = (t: any) => (t ? new Date(t).toLocaleTimeString('en-GB', { timeZone: 'Asia/Seoul', hour12: false }).slice(0, 5) : null);

  // 다운로드(근무노트 포함 양식)용: 이 달 외근 기록을 user|date 로 모은다. (full일 때만)
  const outByUserDate: Record<string, any[]> = {};
  if (full && ids.length) {
    const { rows: outs } = await pool.query(
      `SELECT o.user_id, ar.date::text AS date, o.start_time, o.destination
       FROM outing_records o JOIN attendance_records ar ON ar.id = o.attendance_record_id
       WHERE o.user_id = ANY($1) AND ar.date >= $2 AND ar.date <= $3
       ORDER BY o.start_time`,
      [ids, fromDate, toDate]
    );
    for (const o of outs) (outByUserDate[`${o.user_id}|${o.date}`] ||= []).push(o);
  }

  const dayTotals: number[] = Array(daysInMonth + 1).fill(0); // index 1..daysInMonth

  const workers = pageWorkers.map((w: any) => {
    let workedDays = 0, lateMissing = 0, noteMissing = 0, leaveCount = 0, clockCount = 0;
    let lateDays = 0, missingOutDays = 0; // 엑셀 카운팅 양식용: 지각/퇴근누락 개별 집계
    const days: any[] = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${year}-${mm}-${String(d).padStart(2, '0')}`;
      if (dateStr > todayStr) { days.push({ off: true, future: true }); continue; } // 미래 → '-', 하이라이트/집계 제외
      const r = recByUserDate[`${w.id}|${dateStr}`];
      const lt = r?.leave_type ?? null;
      const isHol = !!holidays[dateStr];
      const dow = dowOf(d);
      const isWeekend = dow === 0 || dow === 6;
      const hasIn = !!r?.check_in_time;
      const hasOutRec = !!r?.check_out_time;
      const present = hasIn || leaveCountsAsCheckIn(lt);
      if (hasIn) clockCount++;
      if (hasOutRec) clockCount++;

      if (lt === '연차') { leaveCount++; days.push({ leave: '연차' }); continue; }

      // 근무일 판정: 비근무일이어도 실제 출근했거나 관리자가 무엇이든 인정(leave_type)하면 근무일로 취급
      const activated = present || !!lt;
      const workday = w.flex_schedule ? (flexSchedSet.has(`${w.id}|${dateStr}`) || activated)
        : w.irregular_worker ? activated
        : ((!isWeekend && !isHol) || activated);

      if (!workday) { days.push({ off: true }); continue; }   // 근무일 아님 → '-'
      if (present) dayTotals[d]++; // 실제 출근 또는 관리자 출근인정 모두 포함

      const late = (r?.status === '지각' || r?.status === '지각조퇴') && !leaveCountsAsCheckIn(lt);
      const hasOut = hasOutRec || leaveCountsAsCheckOut(lt);
      const missingIn = !present;
      const missingOut = present && !hasOut;
      // 근무노트 누락: 상황 불문, 노트 없으면 무조건 누락 (노트제외 직원·노트인정 leave 예외)
      const noteMiss = !w.note_exempt && !leaveCountsAsNote(lt) && !r?.work_note_today && !r?.daily_report;

      if (present) workedDays++;
      // 근무일 미출근은 더 이상 누락 집계에 넣지 않음(중립 '미출근'). 출근한 날만 집계.
      // 하루당 최대 1건: 퇴근누락 > 지각 우선순위 (지각+퇴근누락은 퇴근누락으로 1건)
      // 오늘은 아직 근무 중 → 퇴근·노트 누락은 집계에서 제외(아래 days 표시는 유지). 지각은 당일 집계.
      const notToday = dateStr !== todayStr;
      if (present) {
        if (missingOut && notToday) lateMissing++;
        else if (late) lateMissing++;
        if (noteMiss && notToday) noteMissing++;
        // 엑셀 카운팅 양식용: 지각/퇴근누락을 독립적으로 집계(오늘 제외)
        if (late && notToday) lateDays++;
        if (missingOut && notToday) missingOutDays++;
      }

      const bothMissing = !hasIn && !hasOutRec && !r?.work_note_today && !r?.daily_report; // 출퇴근·노트 모두 없음 → 'X'
      days.push({
        checkIn: hhmm(r?.check_in_time),
        checkOut: hhmm(r?.check_out_time),
        // 출퇴근지: 퇴근 폼에 적은 텍스트(work_note) 우선, 비어 있으면 출근/퇴근 시 GPS로 감지된
        //  근무지(check_in/out_place)로 폴백 → 퇴근 누락·폼 미작성이어도 출근지(및 가능하면 퇴근지)가 표시됨.
        checkInPlace: r?.work_note_in || r?.check_in_place || null,
        checkOutPlace: r?.work_note_out || r?.check_out_place || null,
        late, missingIn, missingOut, noteMiss, bothMissing,
        leave: lt || undefined,
        // 근무노트 포함 양식용: 노트 본문 + 외근 기록(시작시각·목적지)
        noteToday: r?.work_note_today || r?.daily_report || null,
        outings: (outByUserDate[`${w.id}|${dateStr}`] || []).map((o: any) => ({ start: hhmm(o.start_time), dest: o.destination || '' })),
      });
    }
    return {
      id: w.id, name: w.name, corp: w.corp, division: w.division, team: w.team,
      remark: w.remark || '', workplaceName: w.workplace_name || '',
      irregularWorker: w.irregular_worker,
      noteExempt: !!w.note_exempt,
      days,
      workedDays, lateMissing, noteMissing, leaveCount, clockCount,
      lateDays, missingOutDays,
      over: (lateMissing + noteMissing) >= 1, // 지각·퇴근누락·노트누락이 1건이라도 있으면 관리대상
    };
  });

  res.json({
    year, month, daysInMonth,
    holidays,
    dow: Array.from({ length: daysInMonth }, (_, i) => dowOf(i + 1)),
    workers,
    dayTotals: dayTotals.slice(1),
    pagination: { total, page: pageNum, pages: totalPages, perPage: PER_PAGE },
  });
});

export default router;
