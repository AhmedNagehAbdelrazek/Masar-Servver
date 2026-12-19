import { describe, it, expect } from '@jest/globals';
import { Op } from 'sequelize';
import { hasTripDeparted, buildTodayTripsWhere, parseQueryBoolean } from '../../utils/tripSchedule';
import { jordanStartOfToday, jordanWeekday } from '../../utils/time';

const future = (): Date => new Date(Date.now() + 60 * 60 * 1000);
const past = (): Date => new Date(Date.now() - 60 * 1000);

describe('hasTripDeparted', () => {
  it('keeps a future, not-started trip open', () => {
    expect(hasTripDeparted({ departureTime: future(), startedAt: null, completedAt: null })).toBe(false);
  });

  it('closes a trip once its departure time has passed', () => {
    expect(hasTripDeparted({ departureTime: past() })).toBe(true);
  });

  it('closes a trip that was started even if its departure is still in the future', () => {
    expect(hasTripDeparted({ departureTime: future(), startedAt: new Date() })).toBe(true);
  });

  it('closes a trip that was completed even if its departure is still in the future', () => {
    expect(hasTripDeparted({ departureTime: future(), completedAt: new Date() })).toBe(true);
  });

  it('keeps recurring series open: one row represents every occurrence', () => {
    expect(
      hasTripDeparted({
        departureTime: past(),
        isRecurring: true,
        startedAt: new Date(),
        completedAt: new Date(),
      }),
    ).toBe(false);
  });
});

/**
 * Tiny Sequelize-where evaluator covering exactly the operator subset
 * buildTodayTripsWhere emits (Op.or / equality / gte / lt / contains / is).
 */
function matchCond(fieldValue: unknown, cond: unknown): boolean {
  if (cond !== null && typeof cond === 'object') {
    const syms = Object.getOwnPropertySymbols(cond as object);
    if (syms.length > 0) {
      return syms.every((sym) => {
        const v = (cond as Record<symbol, unknown>)[sym];
        if (sym === Op.gte) return new Date(fieldValue as Date).getTime() >= (v as Date).getTime();
        if (sym === Op.lt) return new Date(fieldValue as Date).getTime() < (v as Date).getTime();
        if (sym === Op.contains) {
          return Array.isArray(fieldValue) && (v as unknown[]).every((x) => (fieldValue as unknown[]).includes(x));
        }
        if (sym === Op.is) return (fieldValue as unknown) == null;
        return false;
      });
    }
  }
  return fieldValue === cond;
}

function matchesWhere(trip: Record<string, unknown>, where: Record<PropertyKey, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (!matchCond(trip[key], cond)) return false;
  }
  for (const sym of Object.getOwnPropertySymbols(where)) {
    const value = (where as Record<symbol, unknown>)[sym];
    if (sym === Op.or) {
      if (!(value as Record<string, unknown>[]).some((branch) => matchesWhere(trip, branch))) return false;
    } else if (sym === Op.and) {
      if (!(value as Record<string, unknown>[]).every((branch) => matchesWhere(trip, branch))) return false;
    } else {
      return false;
    }
  }
  return true;
}

describe('buildTodayTripsWhere', () => {
  const where = buildTodayTripsWhere() as Record<PropertyKey, unknown>;
  const todayStart = jordanStartOfToday();
  const todayWeekday = jordanWeekday(todayStart);
  const lastWeek = new Date(todayStart.getTime() - 7 * 24 * 60 * 60 * 1000);
  const nextWeek = new Date(todayStart.getTime() + 7 * 24 * 60 * 60 * 1000);

  it('matches a one-off trip departing later today', () => {
    expect(
      matchesWhere({ isRecurring: false, departureTime: new Date(todayStart.getTime() + 10 * 60 * 60 * 1000) }, where),
    ).toBe(true);
  });

  it('does not match a one-off trip departing tomorrow or yesterday', () => {
    expect(
      matchesWhere({ isRecurring: false, departureTime: new Date(todayStart.getTime() + 25 * 60 * 60 * 1000) }, where),
    ).toBe(false);
    expect(
      matchesWhere({ isRecurring: false, departureTime: new Date(todayStart.getTime() - 60 * 60 * 1000) }, where),
    ).toBe(false);
  });

  it('matches a recurring series that already started and runs today', () => {
    expect(
      matchesWhere(
        { isRecurring: true, departureTime: lastWeek, recurrenceDays: [todayWeekday], recurrenceEndDate: null },
        where,
      ),
    ).toBe(true);
  });

  it('matches a recurring series whose first departure is today', () => {
    expect(
      matchesWhere(
        { isRecurring: true, departureTime: new Date(todayStart.getTime() + 9 * 60 * 60 * 1000), recurrenceDays: [todayWeekday], recurrenceEndDate: null },
        where,
      ),
    ).toBe(true);
  });

  it('does not match a series running only on other weekdays', () => {
    const otherWeekday = (todayWeekday + 1) % 7;
    expect(
      matchesWhere(
        { isRecurring: true, departureTime: lastWeek, recurrenceDays: [otherWeekday], recurrenceEndDate: null },
        where,
      ),
    ).toBe(false);
  });

  it('does not match a series that starts next week even if its weekday repeats today', () => {
    expect(
      matchesWhere(
        { isRecurring: true, departureTime: nextWeek, recurrenceDays: [todayWeekday], recurrenceEndDate: null },
        where,
      ),
    ).toBe(false);
  });
});

describe('parseQueryBoolean', () => {
  it('accepts the loose boolean spellings', () => {
    for (const v of ['true', '1', 'yes', 'on', 'TRUE']) expect(parseQueryBoolean(v)).toBe(true);
    for (const v of ['false', '0', 'no', 'off', 'FALSE']) expect(parseQueryBoolean(v)).toBe(false);
  });

  it('treats missing/unknown values as "not provided"', () => {
    expect(parseQueryBoolean(undefined)).toBeNull();
    expect(parseQueryBoolean(null)).toBeNull();
    expect(parseQueryBoolean('')).toBeNull();
    expect(parseQueryBoolean('maybe')).toBeNull();
  });
});
