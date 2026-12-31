import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db/pool';

// 마지막 접속 시각 갱신(장기 미사용자 관리용). 1시간 쓰로틀 — 매 요청마다 쓰지 않음.
//  실패해도 요청에는 영향 없음(fire-and-forget).
function touchLastActive(userId?: string): void {
  if (!userId) return;
  pool.query(
    "UPDATE users SET last_active_at=now() WHERE id=$1 AND (last_active_at IS NULL OR last_active_at < now() - interval '1 hour')",
    [userId]
  ).catch(() => { /* 무시 */ });
}

export interface AuthPayload { userId: string; role: string; deviceId?: string; isAuthority?: boolean }

declare global {
  namespace Express {
    interface Request { user: AuthPayload }
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) { res.status(401).json({ error: '인증이 필요합니다.' }); return; }
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET as string) as AuthPayload;
    touchLastActive(req.user.userId); // 마지막 접속 시각 갱신(미사용자 관리용)
    next();
  } catch (err: any) {
    const message = err.name === 'TokenExpiredError' ? '토큰이 만료되었습니다.' : '유효하지 않은 토큰입니다.';
    res.status(401).json({ error: message });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.user.role !== 'admin' && req.user.role !== 'hr') {
    res.status(403).json({ error: '관리자만 접근 가능합니다.' }); return;
  }
  next();
}

export function requireHR(req: Request, res: Response, next: NextFunction): void {
  if (req.user.role !== 'hr') {
    res.status(403).json({ error: 'HR 권한이 필요합니다.' }); return;
  }
  next();
}
