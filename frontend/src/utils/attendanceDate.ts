export const ATTENDANCE_TIME_ZONE = 'Australia/Adelaide';

const attendanceDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: ATTENDANCE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function attendanceToday(): string {
  return attendanceDateFormatter.format(new Date());
}
