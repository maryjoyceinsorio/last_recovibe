"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  advanceRecurrence,
  advancePastOccurrences,
  getNextOccurrenceDate,
  getOccurrenceDocumentId,
  getOccurrenceDate,
  getRecurrenceScheduleSignature,
  isFullyApproved,
  isValidRecurrenceSchedule,
  makeOccurrenceEvent,
} = require("./recurrence-schedule");

test("computes daily and weekly occurrences from the configured start date", () => {
  assert.equal(getOccurrenceDate({
    startDate: "2026-12-08",
    frequency: "daily",
    interval: 2,
  }, 2), "2026-12-12");
  assert.equal(getOccurrenceDate({
    startDate: "2026-12-08",
    frequency: "weekly",
    interval: 1,
  }, 2), "2026-12-22");
});

test("monthly occurrences preserve the anchor day and honor end date and count", () => {
  const schedule = {
    startDate: "2026-01-31",
    frequency: "monthly",
    interval: 1,
    endDate: "2026-04-30",
  };
  assert.equal(getOccurrenceDate(schedule, 1), "2026-02-28");
  assert.equal(getOccurrenceDate(schedule, 2), "2026-03-31");
  assert.equal(getNextOccurrenceDate({ ...schedule, occurrencesCompleted: 3 }), "2026-04-30");
  assert.equal(getNextOccurrenceDate({
    ...schedule,
    occurrenceCount: 2,
    occurrencesCompleted: 2,
  }), null);
});

test("advancing a finite schedule disables it after its final occurrence", () => {
  const next = advanceRecurrence({
    startDate: "2026-12-08",
    frequency: "weekly",
    interval: 1,
    occurrenceCount: 2,
    occurrencesCompleted: 1,
  });
  assert.equal(next.occurrencesCompleted, 2);
  assert.equal(next.enabled, false);
  assert.equal(next.nextOccurrenceDate, null);
});

test("skips dates that passed before publication and leaves today's occurrence due", () => {
  const result = advancePastOccurrences({
    enabled: true,
    startDate: "2026-12-01",
    frequency: "daily",
    interval: 1,
    occurrenceCount: 6,
    occurrencesCompleted: 0,
    nextOccurrenceDate: "2026-12-01",
  }, "2026-12-04");
  assert.equal(result.skippedCount, 3);
  assert.equal(result.lastSkippedDate, "2026-12-03");
  assert.equal(result.schedule.occurrencesCompleted, 3);
  assert.equal(result.schedule.nextOccurrenceDate, "2026-12-04");
});

test("validates the stored next date and requires a finite recurrence boundary", () => {
  const schedule = {
    enabled: true,
    startDate: "2026-12-08",
    frequency: "weekly",
    interval: 1,
    occurrenceCount: 3,
    occurrencesCompleted: 0,
    nextOccurrenceDate: "2026-12-08",
  };
  assert.equal(isValidRecurrenceSchedule(schedule), true);
  assert.equal(isValidRecurrenceSchedule({
    ...schedule,
    nextOccurrenceDate: "2026-12-15",
  }), false);
  assert.equal(isValidRecurrenceSchedule({
    ...schedule,
    occurrenceCount: null,
  }), false);
});

test("uses a stable, date-specific document ID for each series occurrence", () => {
  const first = getOccurrenceDocumentId("series-1", "2026-12-08");
  assert.equal(first, getOccurrenceDocumentId("series-1", "2026-12-08"));
  assert.notEqual(first, getOccurrenceDocumentId("series-1", "2026-12-09"));
  assert.notEqual(first, getOccurrenceDocumentId("series-2", "2026-12-08"));
});

test("keeps publication authorization bound to the recurrence definition", () => {
  const schedule = {
    enabled: true,
    startDate: "2026-12-08",
    frequency: "weekly",
    interval: 1,
    occurrenceCount: 3,
    occurrencesCompleted: 0,
    nextOccurrenceDate: "2026-12-08",
  };
  assert.equal(
    getRecurrenceScheduleSignature(schedule),
    getRecurrenceScheduleSignature(advanceRecurrence(schedule)),
  );
  assert.notEqual(
    getRecurrenceScheduleSignature(schedule),
    getRecurrenceScheduleSignature({ ...schedule, interval: 2 }),
  );
});

test("occurrence materialization shifts dates while preserving duration and approval", () => {
  const occurrence = makeOccurrenceEvent(
    "series-1",
    {
      dateStart: "2026-12-08",
      dateEnd: "2026-12-09",
      timeStart: "08:00 AM",
      timeEnd: "05:00 PM",
      registrationStart: "2026-12-07T08:00",
      registrationEnd: "2026-12-08T08:00",
      dailySchedules: [
        { date: "2026-12-08", dateFormatted: "Dec 8", timeStart: "08:00 AM" },
        { date: "2026-12-09", dateFormatted: "Dec 9", timeStart: "09:00 AM" },
      ],
      recurrence: { enabled: true },
      status: "recurring_series",
    },
    "2026-12-15",
    "recurrence-occurrence-1",
  );
  assert.equal(occurrence.dateStart, "2026-12-15");
  assert.equal(occurrence.dateEnd, "2026-12-16");
  assert.equal(occurrence.registrationStart, "2026-12-14T08:00");
  assert.equal(occurrence.registrationEnd, "2026-12-15T08:00");
  assert.deepEqual(
    occurrence.dailySchedules.map((schedule) => schedule.date),
    ["2026-12-15", "2026-12-16"],
  );
  assert.equal("dateFormatted" in occurrence.dailySchedules[0], false);
  assert.equal(occurrence.status, "published");
  assert.equal(occurrence.approvalStatus, "approved");
  assert.equal(occurrence.isRecurringOccurrence, true);
  assert.equal(Object.hasOwn(occurrence, "recurrence"), false);
});

test("fully approved eligibility rejects pending stages and cancelled events", () => {
  const approved = {
    status: "recurring_series",
    approvalStatus: "approved",
    approvalStages: [{ required: true, status: "approved" }],
  };
  assert.equal(isFullyApproved(approved), true);
  assert.equal(isFullyApproved({
    ...approved,
    approvalStages: [{ required: true, status: "review" }],
  }), false);
  assert.equal(isFullyApproved({ ...approved, approvalStatus: "pending" }), false);
  assert.equal(isFullyApproved({ ...approved, status: "cancelled" }), false);
});
