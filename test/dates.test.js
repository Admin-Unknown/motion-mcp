import { test } from "node:test";
import assert from "node:assert/strict";
import { addWorkingDays, defaultTaskDueDate, todayYmd } from "../src/dates.js";

test("addWorkingDays skips a weekend", () => {
  // Friday 2026-12-04 + 1 working day -> Monday 2026-12-07
  const fri = new Date("2026-12-04T10:00:00Z");
  assert.equal(addWorkingDays(fri, 1).toISOString(), "2026-12-07T10:00:00.000Z");
  // Friday + 3 working days -> Wed 2026-12-09 (Mon 7, Tue 8, Wed 9)
  assert.equal(addWorkingDays(fri, 3).toISOString(), "2026-12-09T10:00:00.000Z");
});

test("addWorkingDays from Saturday lands on Monday", () => {
  const sat = new Date("2026-12-05T10:00:00Z");
  assert.equal(addWorkingDays(sat, 1).toISOString(), "2026-12-07T10:00:00.000Z");
});

test("addWorkingDays with n=0 returns the same instant", () => {
  const d = new Date("2026-12-04T10:00:00Z");
  assert.equal(addWorkingDays(d, 0).getTime(), d.getTime());
});

test("defaultTaskDueDate is 3 working days out at 17:00 UTC", () => {
  // Fri 2026-12-04 -> Wed 2026-12-09T17:00Z
  const now = new Date("2026-12-04T08:30:00Z");
  assert.equal(defaultTaskDueDate(now), "2026-12-09T17:00:00.000Z");
});

test("todayYmd returns UTC YYYY-MM-DD", () => {
  assert.equal(todayYmd(new Date("2026-12-04T23:30:00Z")), "2026-12-04");
});
