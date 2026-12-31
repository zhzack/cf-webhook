import {
  DEV_ONLY_JWT_SECRET,
  hashPassword,
  verifyPassword,
  createSessionToken,
  extractCandidateTokens,
  getOptionalUser,
  createRequireAuth,
  resolveJwtSecret,
} from '@b1uegrey/cf-auth';
import { Bin, UserSession } from './types';

export const DEFAULT_JWT_SECRET = DEV_ONLY_JWT_SECRET;

export {
  hashPassword,
  verifyPassword,
  createSessionToken,
  extractCandidateTokens,
  getOptionalUser,
  resolveJwtSecret,
};

// 鉴权中间件（复用统一 @b1uegrey/cf-auth，同时兼容旧标识 webhook 与新标识 net）
export const requireAuth = createRequireAuth({
  allowedAppIds: ['net', 'webhook'],
  appLabel: 'EdgeNet 平台',
  setTokenVar: true,
  missingTokenMessage: '未登录，请先登录',
});

// 检查当前用户对指定 Bin 的权限
// 角色层级: owner > editor > viewer > none
export async function getBinUserRole(
  db: D1Database,
  bin: Bin,
  user: UserSession | null,
  shareToken?: string | null
): Promise<{
  canView: boolean;
  canEdit: boolean;
  isOwner: boolean;
  role: 'owner' | 'editor' | 'viewer' | 'none';
}> {
  if (shareToken && bin.share_token && bin.share_token === shareToken) {
    return { canView: true, canEdit: false, isOwner: false, role: 'viewer' };
  }

  if (!bin.user_id) {
    return { canView: true, canEdit: true, isOwner: true, role: 'owner' };
  }

  if (!user) {
    if (bin.is_public === 1) {
      return { canView: true, canEdit: false, isOwner: false, role: 'viewer' };
    }
    return { canView: false, canEdit: false, isOwner: false, role: 'none' };
  }

  if (bin.user_id === user.id) {
    return { canView: true, canEdit: true, isOwner: true, role: 'owner' };
  }

  try {
    const member = await db
      .prepare('SELECT role FROM bin_members WHERE bin_id = ? AND user_id = ?')
      .bind(bin.id, user.id)
      .first<{ role: string }>();

    if (member) {
      if (member.role === 'owner') {
        return { canView: true, canEdit: true, isOwner: true, role: 'owner' };
      }
      if (member.role === 'editor') {
        return { canView: true, canEdit: true, isOwner: false, role: 'editor' };
      }
      return { canView: true, canEdit: false, isOwner: false, role: 'viewer' };
    }
  } catch {
    // fallback to public check
  }

  if (bin.is_public === 1) {
    return { canView: true, canEdit: false, isOwner: false, role: 'viewer' };
  }

  return { canView: false, canEdit: false, isOwner: false, role: 'none' };
}
