import { Op } from 'sequelize';
import { Penalty, User } from '../Models';
import { ApiErrors } from './ApiError';
import { USER_STATUS, PENALTY_TYPES } from '../config/constants';

export interface UserLike {
  id?: string;
  status: string;
}

type UserModel = {
  findByPk: (id: string) => Promise<UserLike | null>;
};

const UserModelTyped = User as unknown as UserModel;

export async function loadDriverUser(userId: string): Promise<UserLike> {
  const user: UserLike | null = await UserModelTyped.findByPk(userId);
  if (!user) throw ApiErrors.notFound('USER_NOT_FOUND');
  return user;
}

/**
 * The active (running) suspension or ban penalty for a user, if any. The
 * admin's written reason/details live on this row and are surfaced in the
 * block messages below.
 */
async function activeStopPenalty(userId: string) {
  return Penalty.findOne({
    where: {
      userId,
      type: { [Op.in]: [PENALTY_TYPES.SUSPENSION, PENALTY_TYPES.BAN] },
      startsAt: { [Op.lte]: new Date() },
      [Op.or]: [{ endsAt: null }, { endsAt: { [Op.gt]: new Date() } }],
    },
    order: [['startsAt', 'DESC']],
  });
}

/**
 * The error a blocked (suspended/banned) account should receive, WITH the
 * reason the admin wrote (penalty reason + optional details) and, for timed
 * suspensions, the lift date. Returns null when the account is operational.
 */
export async function blockedAccountError(user: UserLike) {
  if (user.status !== USER_STATUS.BANNED && user.status !== USER_STATUS.SUSPENDED) {
    return null;
  }

  const penalty = user.id ? await activeStopPenalty(user.id) : null;
  const reasonText = penalty
    ? [
      penalty.reason,
      penalty.details && penalty.details !== penalty.reason ? penalty.details : null,
    ].filter(Boolean).join(' — ')
    : null;

  if (user.status === USER_STATUS.BANNED) {
    return ApiErrors.forbidden(
      reasonText ? 'ACCOUNT_IS_BANNED_WITH_REASON' : 'ACCOUNT_IS_BANNED',
      null,
      { reason: reasonText || '' },
    );
  }

  const until = penalty && penalty.endsAt ? new Date(penalty.endsAt).toISOString() : null;
  if (until) {
    return ApiErrors.forbidden(
      'ACCOUNT_IS_SUSPENDED_WITH_REASON_UNTIL',
      null,
      { reason: reasonText || '', until },
    );
  }
  return ApiErrors.forbidden(
    reasonText ? 'ACCOUNT_IS_SUSPENDED_WITH_REASON' : 'SUSPENDED_ACCOUNTS_CANNOT_PERFORM_THIS_ACTION',
    null,
    { reason: reasonText || '' },
  );
}

export async function ensureReadable(user: UserLike): Promise<void> {
  const error = await blockedAccountError(user);
  if (error) throw error;
}

export async function ensureOperational(user: UserLike): Promise<void> {
  const error = await blockedAccountError(user);
  if (error) throw error;
}

/**
 * Load the account row and require it to be operational (not banned or
 * suspended). Use in driver write flows (publish/edit/start/complete/cancel
 * trips, submit offers) so a moderation stop gates every mutating action
 * while read-only access stays available.
 */
export async function loadOperationalUser(userId: string): Promise<UserLike> {
  const user = await loadDriverUser(userId);
  await ensureOperational(user);
  return user;
}

const userAccess = { loadDriverUser, ensureReadable, ensureOperational, loadOperationalUser, blockedAccountError };
export default userAccess;

// CommonJS interop
// @ts-ignore
if (typeof module !== 'undefined' && module.exports) {
  // @ts-ignore
  module.exports = { loadDriverUser, ensureReadable, ensureOperational, loadOperationalUser, blockedAccountError };
  // @ts-ignore
  module.exports.loadDriverUser = loadDriverUser;
  // @ts-ignore
  module.exports.default = userAccess;
}
