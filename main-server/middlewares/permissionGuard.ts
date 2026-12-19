import { Request, Response, NextFunction } from 'express';
import { User } from '../Models';
import { ApiErrors } from '../utils/ApiError';
import { ROLES, STAFF_ROLES, PERMISSION_ACTIONS } from '../config/constants';

type AuthedRequest = Request & { user?: { id: string; role: string } };

export interface PermissionRow {
  resource: string;
  actions: string[];
}

/**
 * Normalize the stored permission matrix into a Set of
 * `resource:action` keys so lookups are cheap and malformed rows are ignored.
 */
export function permissionKeys(permissions: unknown): Set<string> {
  const keys = new Set<string>();
  if (!Array.isArray(permissions)) return keys;
  for (const row of permissions as PermissionRow[]) {
    if (!row || typeof row !== 'object') continue;
    const resource = String((row as PermissionRow).resource || '').trim();
    const actions = Array.isArray((row as PermissionRow).actions) ? (row as PermissionRow).actions : [];
    for (const action of actions) {
      if (Object.values(PERMISSION_ACTIONS).includes(action as never)) {
        keys.add(`${resource}:${action}`);
      }
    }
  }
  return keys;
}

export function hasPermission(permissions: unknown, resource: string, action: string): boolean {
  return permissionKeys(permissions).has(`${resource}:${action}`);
}

/**
 * Default action for a route when none is passed explicitly:
 * GET -> read, everything else (POST approve/reject actions, PUT, PATCH)
 * -> update. True creation/deletion endpoints pass the action explicitly.
 */
export function actionForMethod(method: string): string {
  return method.toUpperCase() === 'GET' ? PERMISSION_ACTIONS.READ : PERMISSION_ACTIONS.UPDATE;
}

/**
 * Permission guard for the admin dashboard.
 *
 * - role `admin`: super admin, always allowed (bypasses the matrix).
 * - role `support` | `moderator`: allowed only when the stored permission
 *   matrix grants `${resource}:${action}`.
 * - any other role: rejected by the preceding roleGuard; this middleware
 *   also rejects defensively.
 *
 * Wrap AFTER roleGuard with the staff roles opened up:
 *   roleGuard(['admin', 'support', 'moderator']), requirePermission('drivers')
 */
export function requirePermission(resource: string, actionOverride?: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const auth = req as AuthedRequest;
      if (!auth.user) return next(ApiErrors.unauthorized('AUTH_REQUIRED'));
      if (auth.user.role === ROLES.ADMIN) return next();
      if (!(Object.values(STAFF_ROLES) as string[]).includes(auth.user.role)) {
        return next(ApiErrors.forbidden('AUTH_INSUFFICIENT_ROLE'));
      }
      if (actionOverride && !Object.values(PERMISSION_ACTIONS).includes(actionOverride as never)) {
        return next(ApiErrors.badRequest('INVALID_PERMISSION_ACTION'));
      }
      const user = await User.findByPk(auth.user.id, { attributes: ['id', 'role', 'permissions'] });
      if (!user) return next(ApiErrors.unauthorized('AUTH_REQUIRED'));
      const action = actionOverride || actionForMethod(req.method);
      if (!hasPermission(user.permissions, resource, action)) {
        return next(ApiErrors.forbidden('MISSING_PERMISSION'));
      }
      return next();
    } catch (err) {
      next(err);
    }
  };
}

const permissionGuard = { requirePermission, hasPermission, permissionKeys, actionForMethod };
export default permissionGuard;

// CommonJS interop (routes are imported by both tsx and dist builds)
// @ts-ignore
if (typeof module !== 'undefined' && module.exports) {
  // @ts-ignore
  module.exports = permissionGuard;
  // @ts-ignore
  module.exports.requirePermission = requirePermission;
  // @ts-ignore
  module.exports.default = permissionGuard;
}
