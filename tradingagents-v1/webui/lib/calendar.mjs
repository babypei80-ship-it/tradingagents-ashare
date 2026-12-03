import { readFileSync } from 'node:fs';

const calendarFile = new URL('../config/trading-calendar.json', import.meta.url);
const unavailable = '交易日历文件损坏或缺失，已暂停生成计划';
const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function dateOf(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(day + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === day ? parsed : null;
}

export function loadTradingCalendar(file = calendarFile) {
  let closed = null;
  try {
    const value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const years = Object.entries(value);
    if (!years.length || !years.every(([year, periods]) => /^\d{4}$/.test(year) && Array.isArray(periods) &&
        periods.every(range => Array.isArray(range) && range.length === 2 &&
          range.every(day => typeof day === 'string' && dateOf(year + '-' + day)) && range[0] <= range[1]))) {
      throw new Error('日历格式无效');
    }
    closed = value;
  } catch { /* 日历不可用时暂停依赖交易日的操作。 */ }

  function calendarStatus(day) {
    if (!closed) return { status: 'unavailable', message: unavailable };
    const year = day?.slice(0, 4);
    if (year && !Object.hasOwn(closed, year)) {
      return { status: 'missing-year', year: Number(year), message: `需补 ${year} 年交易日历` };
    }
    return { status: 'ready' };
  }

  function isTradingDay(day) {
    const parsed = dateOf(day);
    if (!parsed || calendarStatus(day).status !== 'ready') return false;
    const weekday = parsed.getUTCDay();
    const mmdd = day.slice(5);
    return weekday > 0 && weekday < 6 && !closed[day.slice(0, 4)].some(([start, end]) => start <= mmdd && mmdd <= end);
  }

  function resolveTradingDay(day, offset) {
    const date = dateOf(day);
    let status = calendarStatus(day);
    if (!date || status.status !== 'ready' || !Number.isInteger(offset)) return { date: null, ...status };
    let left = Math.abs(offset);
    while (left) {
      date.setUTCDate(date.getUTCDate() + Math.sign(offset));
      day = date.toISOString().slice(0, 10);
      status = calendarStatus(day);
      if (status.status !== 'ready') return { date: null, ...status };
      if (isTradingDay(day)) left--;
    }
    return { date: isTradingDay(day) ? day : null, ...status };
  }

  return { calendarStatus, isTradingDay, resolveTradingDay,
    tradingDayOffset: (day, offset) => resolveTradingDay(day, offset).date };
}

export const tradingCalendar = loadTradingCalendar();
export const { calendarStatus, isTradingDay, tradingDayOffset } = tradingCalendar;

export function marketMoment(stamp = new Date(), calendar = tradingCalendar) {
  const [date, time] = dateFormat.format(stamp).split(' ');
  const today = calendar.isTradingDay(date);
  let session = 'outside';
  if (today) {
    if (time >= '09:15:00' && time <= '09:25:00') session = 'open-auction';
    if ((time >= '09:30:00' && time <= '11:30:00') || (time >= '13:00:00' && time < '14:57:00')) session = 'continuous';
    if (time >= '14:57:00' && time < '15:00:00') session = 'close-auction';
  }
  const expectedCloseDate = today && time >= '15:00:00' ? date : calendar.tradingDayOffset(date, -1);
  return { date, time, session, expectedCloseDate, knownCalendar: calendar.calendarStatus(date).status === 'ready' };
}
