const DAY_MS = 24 * 60 * 60 * 1000;

const isWeekend = (d) => d.getUTCDay() === 0 || d.getUTCDay() === 6;

// Advances n working days past `date`, skipping Saturdays and Sundays.
// The start day is never counted; each step lands on the next Mon-Fri day.
export function addWorkingDays(date, n) {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`addWorkingDays requires a non-negative integer, got ${n}`);
  }
  const d = new Date(date.getTime());
  let remaining = n;
  while (remaining > 0) {
    d.setTime(d.getTime() + DAY_MS);
    if (!isWeekend(d)) remaining -= 1;
  }
  return d;
}

// `n` working days from `now` at 17:00 UTC, as an ISO string.
export function workingDaysDueDate(now, n) {
  const d = addWorkingDays(now, n);
  d.setUTCHours(17, 0, 0, 0);
  return d.toISOString();
}

// Default task due date: 3 working days from `now` at 17:00 UTC, as an ISO string.
export function defaultTaskDueDate(now) {
  return workingDaysDueDate(now, 3);
}

// YYYY-MM-DD in UTC, used for autoScheduled.startDate.
export function todayYmd(now) {
  return now.toISOString().slice(0, 10);
}
