const KST_OFFSET_MILLISECONDS = 9 * 60 * 60 * 1_000;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

export function parseAdminDateTime(value: string): string | undefined {
  const local = LOCAL_DATE_TIME.exec(value);
  if (local) {
    const [, yearValue, monthValue, dayValue, hourValue, minuteValue, secondValue = '0', millisecondValue = '0'] = local;
    const year = Number(yearValue);
    const month = Number(monthValue);
    const day = Number(dayValue);
    const hour = Number(hourValue);
    const minute = Number(minuteValue);
    const second = Number(secondValue);
    const millisecond = Number(millisecondValue.padEnd(3, '0'));
    const utcMilliseconds = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - KST_OFFSET_MILLISECONDS;
    const kstParts = new Date(utcMilliseconds + KST_OFFSET_MILLISECONDS);
    if (
      kstParts.getUTCFullYear() !== year || kstParts.getUTCMonth() !== month - 1 ||
      kstParts.getUTCDate() !== day || kstParts.getUTCHours() !== hour ||
      kstParts.getUTCMinutes() !== minute || kstParts.getUTCSeconds() !== second
    ) return undefined;
    return new Date(utcMilliseconds).toISOString();
  }
  if (!OFFSET_DATE_TIME.test(value)) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}
