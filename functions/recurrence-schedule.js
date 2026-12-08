"use strict";

const crypto = require("crypto");
const DAY_MS = 24 * 60 * 60 * 1000;

function isDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function getOccurrenceDate(schedule, occurrenceIndex) {
  const startDate = String(schedule?.startDate || "");
  const frequency = String(schedule?.frequency || "").toLowerCase();
  const interval = Number(schedule?.interval);
  if (
    !isDateString(startDate) ||
    !["daily", "weekly", "monthly"].includes(frequency) ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > 365 ||
    !Number.isInteger(occurrenceIndex) ||
    occurrenceIndex < 0
  ) return null;

  const start = new Date(`${startDate}T00:00:00.000Z`);
  if (frequency === "daily" || frequency === "weekly") {
    const days = occurrenceIndex * interval * (frequency === "weekly" ? 7 : 1);
    start.setTime(start.getTime() + days * DAY_MS);
    return start.toISOString().slice(0, 10);
  }

  const startDay = start.getUTCDate();
  const targetMonth = start.getUTCFullYear() * 12 + start.getUTCMonth() +
    occurrenceIndex * interval;
  const targetYear = Math.floor(targetMonth / 12);
  const targetMonthIndex = targetMonth % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonthIndex, Math.min(startDay, lastDay)))
    .toISOString()
    .slice(0, 10);
}

function getNextOccurrenceDate(schedule) {
  const completed = Number(schedule?.occurrencesCompleted || 0);
  const occurrenceCount = schedule?.occurrenceCount == null
    ? null
    : Number(schedule.occurrenceCount);
  if (occurrenceCount !== null && completed >= occurrenceCount) return null;

  const date = getOccurrenceDate(schedule, completed);
  if (!date) return null;
  const endDate = schedule?.endDate ? String(schedule.endDate) : "";
  if (endDate && (!isDateString(endDate) || date > endDate)) return null;
  return date;
}

function isValidRecurrenceSchedule(schedule) {
  if (!schedule || schedule.enabled !== true) return false;
  const frequency = String(schedule.frequency || "").toLowerCase();
  const interval = Number(schedule.interval);
  const occurrencesCompleted = Number(schedule.occurrencesCompleted || 0);
  const occurrenceCount = schedule.occurrenceCount == null
    ? null
    : Number(schedule.occurrenceCount);
  const endDate = schedule.endDate == null || schedule.endDate === ""
    ? null
    : String(schedule.endDate);
  if (
    !isDateString(schedule.startDate) ||
    !["daily", "weekly", "monthly"].includes(frequency) ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > 365 ||
    !Number.isInteger(occurrencesCompleted) ||
    occurrencesCompleted < 0 ||
    (occurrenceCount !== null &&
      (!Number.isInteger(occurrenceCount) || occurrenceCount < 1 || occurrenceCount > 1000)) ||
    (endDate !== null && (!isDateString(endDate) || endDate < schedule.startDate)) ||
    (endDate === null && occurrenceCount === null)
  ) return false;
  return getNextOccurrenceDate(schedule) === schedule.nextOccurrenceDate;
}

function getOccurrenceDocumentId(seriesId, occurrenceDate) {
  const hash = crypto.createHash("sha256")
    .update(`${seriesId}|${occurrenceDate}`)
    .digest("hex")
    .slice(0, 40);
  return `rec_${hash}`;
}

function getRecurrenceScheduleSignature(schedule) {
  return JSON.stringify({
    frequency: String(schedule?.frequency || "").toLowerCase(),
    interval: Number(schedule?.interval),
    startDate: String(schedule?.startDate || ""),
    endDate: schedule?.endDate || null,
    occurrenceCount: schedule?.occurrenceCount == null
      ? null
      : Number(schedule.occurrenceCount),
  });
}

function advanceRecurrence(schedule) {
  const occurrencesCompleted = Number(schedule?.occurrencesCompleted || 0) + 1;
  const updated = { ...schedule, occurrencesCompleted };
  const nextOccurrenceDate = getNextOccurrenceDate(updated);
  return {
    ...updated,
    enabled: Boolean(nextOccurrenceDate),
    nextOccurrenceDate,
  };
}

function advancePastOccurrences(schedule, throughDate) {
  let nextSchedule = { ...schedule };
  let skippedCount = 0;
  let lastSkippedDate = null;
  while (
    nextSchedule.enabled === true &&
    isDateString(nextSchedule.nextOccurrenceDate) &&
    nextSchedule.nextOccurrenceDate < throughDate
  ) {
    lastSkippedDate = nextSchedule.nextOccurrenceDate;
    nextSchedule = advanceRecurrence(nextSchedule);
    skippedCount += 1;
  }
  return { schedule: nextSchedule, skippedCount, lastSkippedDate };
}

function makeOccurrenceEvent(seriesId, series, occurrenceDate, occurrenceId) {
  const originalStart = String(
    series.dateStart || series.dateISO || series.eventDate || series.date || "",
  ).slice(0, 10);
  const originalEnd = String(
    series.dateEnd || series.endDate || series.eventEndDate || originalStart,
  ).slice(0, 10);
  if (!isDateString(originalStart) || !isDateString(originalEnd) ||
      !isDateString(occurrenceDate) || originalEnd < originalStart) {
    throw new RangeError("Recurring event dates are invalid.");
  }

  const durationDays = Math.round(
    (Date.parse(`${originalEnd}T00:00:00.000Z`) -
      Date.parse(`${originalStart}T00:00:00.000Z`)) / DAY_MS,
  );
  const end = new Date(Date.parse(`${occurrenceDate}T00:00:00.000Z`) +
    durationDays * DAY_MS).toISOString().slice(0, 10);
  const occurrenceOffsetDays = Math.round(
    (Date.parse(`${occurrenceDate}T00:00:00.000Z`) -
      Date.parse(`${originalStart}T00:00:00.000Z`)) / DAY_MS,
  );
  const shiftDatePrefix = (value) => {
    if (typeof value !== "string") return value;
    const match = /^(\d{4}-\d{2}-\d{2})(.*)$/.exec(value);
    if (!match || !isDateString(match[1])) return value;
    const shifted = new Date(Date.parse(`${match[1]}T00:00:00.000Z`) +
      occurrenceOffsetDays * DAY_MS).toISOString().slice(0, 10);
    return `${shifted}${match[2]}`;
  };
  const timeStart = String(series.timeStart || series.startTime || "");
  const timeEnd = String(series.timeEnd || series.endTime || "");
  const dailySchedules = Array.isArray(series.dailySchedules)
    ? series.dailySchedules.map((dailySchedule) => {
        if (!dailySchedule || typeof dailySchedule !== "object") return dailySchedule;
        const dailyDate = String(dailySchedule?.date || "").slice(0, 10);
        if (!isDateString(dailyDate)) return dailySchedule;
        const offsetDays = Math.round(
          (Date.parse(`${dailyDate}T00:00:00.000Z`) -
            Date.parse(`${originalStart}T00:00:00.000Z`)) / DAY_MS,
        );
        const shiftedDate = new Date(Date.parse(`${occurrenceDate}T00:00:00.000Z`) +
          offsetDays * DAY_MS).toISOString().slice(0, 10);
        const { dateFormatted: _dateFormatted, ...schedule } = dailySchedule;
        return { ...schedule, date: shiftedDate };
      })
    : series.dailySchedules;
  const { recurrence: _recurrence, ...base } = series;
  return {
    ...base,
    id: occurrenceId,
    eventId: occurrenceId,
    date: occurrenceDate,
    dateISO: occurrenceDate,
    dateStart: occurrenceDate,
    startDate: occurrenceDate,
    start_date: occurrenceDate,
    eventDate: occurrenceDate,
    dateEnd: end,
    eventDateEnd: end,
    endDate: end,
    endDateISO: end,
    end_date: end,
    eventEndDate: end,
    ...(series.registrationStart
      ? { registrationStart: shiftDatePrefix(series.registrationStart) }
      : {}),
    ...(series.registrationEnd
      ? { registrationEnd: shiftDatePrefix(series.registrationEnd) }
      : {}),
    ...(series.registrationDeadline
      ? { registrationDeadline: shiftDatePrefix(series.registrationDeadline) }
      : {}),
    ...(Array.isArray(dailySchedules) ? { dailySchedules } : {}),
    startAt: timeStart ? `${occurrenceDate} ${timeStart}` : null,
    endAt: timeEnd ? `${end} ${timeEnd}` : null,
    status: "published",
    approvalStatus: "approved",
    publicationStatus: "published",
    published: true,
    isPublished: true,
    isRecurringOccurrence: true,
    recurrenceParentId: seriesId,
    recurrenceOccurrenceDate: occurrenceDate,
  };
}

function isFullyApproved(event) {
  const approvalStatus = String(event?.approvalStatus || "").trim().toLowerCase();
  const status = String(event?.status || "").trim().toLowerCase();
  if (
    ["rejected", "revision", "cancelled", "canceled"].includes(approvalStatus) ||
    ["rejected", "revision", "cancelled", "canceled", "pending", "draft"].includes(status) ||
    (approvalStatus
      ? !["approved", "published"].includes(approvalStatus)
      : !["approved", "published"].includes(status))
  ) return false;

  const source = event?.approvalStages;
  const stages = Array.isArray(source)
    ? source
    : source && typeof source === "object"
      ? Object.values(source)
      : [];
  if (!stages.length) return true;
  const requiredStages = stages.filter((stage) => stage && stage.required !== false);
  return requiredStages.length > 0 && requiredStages.every((stage) =>
    ["approved", "ok", "complete", "completed"].includes(
      String(stage.status || "").trim().toLowerCase(),
    ),
  );
}

module.exports = {
  advanceRecurrence,
  advancePastOccurrences,
  getNextOccurrenceDate,
  getOccurrenceDocumentId,
  getRecurrenceScheduleSignature,
  getOccurrenceDate,
  isValidRecurrenceSchedule,
  isDateString,
  isFullyApproved,
  makeOccurrenceEvent,
};
