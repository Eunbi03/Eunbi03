-- 장기 미사용자 관리용: 마지막 접속(인증 요청) 시각
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;

-- 초기 백필: 기존 마지막 출근기록 시각 → 없으면 가입일 기준
--  (배포 첫날 활동 이력이 있는 근로자가 전부 미사용자로 뜨지 않도록)
UPDATE users u
   SET last_active_at = COALESCE(
     (SELECT MAX(ar.check_in_time) FROM attendance_records ar WHERE ar.user_id = u.id),
     u.created_at
   )
 WHERE u.last_active_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_last_active ON users(last_active_at);
