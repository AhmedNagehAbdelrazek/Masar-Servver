// @ts-nocheck
import { Op } from 'sequelize';
import { Penalty, User } from '../Models';
import { PENALTY_TYPES, USER_STATUS, WARNING_EXPIRY_DAYS } from '../config/constants';
import notificationService from '../Services/notificationService';

/**
 * Temporary suspensions carry an `ends_at`; without this sweep the account
 * stays suspended forever because auth checks users.status, not penalty
 * windows. Reactivate only when no other active suspension or ban remains.
 *
 * Warnings are time-boxed too (WARNING_EXPIRY_DAYS): a warned account returns
 * to active when its warning window ends. Open-ended legacy warnings (created
 * before warnings carried an end date) expire by age instead.
 */
async function runPenaltyExpiry() {
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - WARNING_EXPIRY_DAYS * 24 * 3600 * 1000);
  const expired = await Penalty.findAll({
    where: {
      type: { [Op.in]: [PENALTY_TYPES.SUSPENSION, PENALTY_TYPES.WARNING] },
      [Op.or]: [
        { endsAt: { [Op.lte]: now } },
        { endsAt: { [Op.is]: null }, type: PENALTY_TYPES.WARNING, createdat: { [Op.lte]: sevenDaysAgo } },
      ],
    },
    attributes: ['userId', 'type'],
    raw: true,
  });
  const userIds = [...new Set(expired.map((row) => row.userId).filter(Boolean))];
  const reactivated = [];
  const warningsLifted = [];

  for (const userId of userIds) {
    const user = await User.findByPk(userId);
    if (!user) continue;

    if (user.status === USER_STATUS.WARNED) {
      // Warning expiry: lift the warned state only when no stronger penalty
      // (open-ended suspension/ban, or one still inside its window) remains.
      const [activeBans, activeSuspensions] = await Promise.all([
        Penalty.count({
          where: {
            userId,
            type: PENALTY_TYPES.BAN,
            [Op.or]: [{ endsAt: { [Op.is]: null } }, { endsAt: { [Op.gt]: now } }],
          },
        }),
        Penalty.count({
          where: {
            userId,
            type: PENALTY_TYPES.SUSPENSION,
            [Op.or]: [
              { endsAt: { [Op.is]: null } },
              { endsAt: { [Op.gt]: now } },
            ],
          },
        }),
      ]);
      if (activeBans > 0 || activeSuspensions > 0) continue;

      await user.update({ status: USER_STATUS.ACTIVE });
      warningsLifted.push(userId);
      try {
        await notificationService.sendToUser(user, 'ADMIN_NOTICE', {
          channels: ['in_app'],
          vars: {
            title: 'تم رفع الإنذار',
            body: 'انتهت مدة الإنذار المسجل على حسابك، وعادت الحالة إلى النشاط.',
          },
          data: { warning_lifted: true, source: 'warning_expiry' },
        });
      } catch (err) {
        console.warn('[penaltyExpiryJob] warning lift notification failed:', err.message);
      }
      continue;
    }

    if (user.status !== USER_STATUS.SUSPENDED) continue;

    const [activeBans, activeSuspensions] = await Promise.all([
      Penalty.count({ where: { userId, type: PENALTY_TYPES.BAN, endsAt: null } }),
      Penalty.count({
        where: {
          userId,
          type: PENALTY_TYPES.SUSPENSION,
          [Op.or]: [
            { endsAt: { [Op.is]: null } },
            { endsAt: { [Op.gt]: now } },
          ],
        },
      }),
    ]);
    if (activeBans > 0 || activeSuspensions > 0) continue;

    await user.update({ status: USER_STATUS.ACTIVE });
    reactivated.push(userId);
    try {
      await notificationService.sendToUser(user, 'ACCOUNT_REACTIVATED', {
        channels: ['in_app', 'push', 'sms'],
        data: { source: 'suspension_expiry' },
      });
    } catch (err) {
      console.warn('[penaltyExpiryJob] notification failed:', err.message);
    }
  }

  return {
    reactivated: reactivated.length,
    userIds: reactivated,
    warnings_lifted: warningsLifted.length,
    warning_user_ids: warningsLifted,
  };
}

module.exports = { runPenaltyExpiry };
export { runPenaltyExpiry };
export default module.exports;
