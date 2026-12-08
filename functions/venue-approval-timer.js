"use strict";

const VENUE_APPROVAL_STAGE = "venue";
const VENUE_APPROVAL_TIMER_DEFAULT_MINUTES = 24 * 60;
const VENUE_APPROVAL_TIMER_MAX_MINUTES = 30 * 24 * 60;

function normalizeKey(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isVenueApprovalStage(stage) {
  const values = stage && typeof stage === "object"
    ? [stage.id, stage.key, stage.name, stage.label, stage.reviewer, stage.roleKey]
    : [stage];
  return values.some((value) => {
    const key = normalizeKey(value);
    return key === "sirabelida" ||
      key.includes("laboratoryhead") ||
      key.includes("propertycustodian") ||
      key.includes("administrativeofficer") ||
      key.includes("venueapprover") ||
      key.includes("venueapproval") ||
      key === "venue";
  });
}

function getStageEntries(event) {
  const source = event?.approvalStages;
  const entries = Array.isArray(source)
    ? source.map((stage, index) => [
        String(stage?.id || stage?.key || index),
        stage && typeof stage === "object" ? stage : {},
      ])
    : source && typeof source === "object"
      ? Object.entries(source)
      : [];
  return entries
    .map(([id, stage], index) => ({
      ...stage,
      id: String(stage.id || stage.key || id),
      step: Number(stage.step || stage.order) || index + 1,
    }))
    .sort((left, right) => left.step - right.step);
}

function getCurrentVenueStage(event) {
  const entries = getStageEntries(event);
  const explicitKey = String(event?.approvalCurrentStage || "").trim();
  let current = explicitKey
    ? entries.find((stage) => stage.id === explicitKey || stage.key === explicitKey)
    : null;
  if (!current) {
    const currentStep = Number(
      event?.approvalCurrentStep ?? event?.currentApprovalStep ?? event?.currentStep,
    );
    if (Number.isInteger(currentStep) && currentStep > 0) {
      current = entries.find((stage) => stage.step === currentStep) || null;
    }
  }
  if (!current) {
    current = entries.find((stage) =>
      ["review", "pending", "in review", "in progress"].includes(
        String(stage.status || "").trim().toLowerCase().replace(/[\s_-]+/g, " "),
      ),
    ) || null;
  }
  if (!current) return null;

  const history = Array.isArray(event?.approvalHistory) ? event.approvalHistory : [];
  const stageHistory = history.filter((entry) => {
    const historyStage = entry?.stage || entry?.stageKey || entry?.key || entry?.stageId;
    return normalizeKey(historyStage) === normalizeKey(current.id);
  });
  const latestDecision = stageHistory
    .map((entry) => normalizeKey(entry.decision || entry.action))
    .filter(Boolean)
    .pop();
  if (latestDecision === "approved" || latestDecision === "approve") {
    return { ...current, status: "approved" };
  }
  if (latestDecision === "rejected" || latestDecision === "reject") {
    return { ...current, status: "rejected" };
  }
  if (["revision", "changesrequested"].includes(latestDecision)) {
    return { ...current, status: "revision" };
  }

  const rawStatus = String(current.status || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (
    (explicitKey && (current.id === explicitKey || current.key === explicitKey)) ||
    (Number.isInteger(Number(event?.approvalCurrentStep)) &&
      current.step === Number(event.approvalCurrentStep))
  ) {
    if (["", "wait", "waiting"].includes(rawStatus)) return { ...current, status: "review" };
  }
  return current;
}

function isPendingVenueApproval(event) {
  const pendingStatuses = new Set([
    "pending",
    "pending approval",
    "pending review",
    "in review",
    "under review",
  ]);
  const statuses = [event?.status, event?.approvalStatus]
    .filter((value) => value !== null && value !== undefined && String(value).trim())
    .map((value) => String(value).trim().toLowerCase().replace(/[\s_-]+/g, " "));
  if (!statuses.length || !statuses.every((status) => pendingStatuses.has(status))) {
    return false;
  }
  if (event?.approvalStage !== VENUE_APPROVAL_STAGE) return false;
  const currentStage = getCurrentVenueStage(event);
  if (currentStage) {
    if (!isVenueApprovalStage(currentStage)) return false;
    const stageStatus = String(currentStage.status || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (["approved", "rejected", "revision", "changes requested", "cancelled"].includes(stageStatus)) {
      return false;
    }
  }
  return true;
}

function toMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseTime(value) {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(String(value || "").trim());
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const meridiem = String(match[3] || "").toUpperCase();
  if (minutes > 59 || hours > 23 || (meridiem && (hours < 1 || hours > 12))) return null;
  if (meridiem === "PM" && hours < 12) hours += 12;
  if (meridiem === "AM" && hours === 12) hours = 0;
  return { hours, minutes };
}

function getEventInterval(event) {
  const startDate = String(event.dateStart || event.dateISO || event.eventDate || event.date || "").slice(0, 10);
  const endDate = String(event.dateEnd || event.endDate || event.eventEndDate || startDate).slice(0, 10);
  const startValue = event.startAt || event.startTime;
  const endValue = event.endAt || event.endTime;
  let start = toMillis(startValue);
  let end = toMillis(endValue);

  if (!start && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    const time = parseTime(event.timeStart || event.startTime || String(startValue || "").replace(`${startDate} `, ""));
    if (time) start = Date.parse(`${startDate}T${String(time.hours).padStart(2, "0")}:${String(time.minutes).padStart(2, "0")}:00+08:00`);
  }
  if (!end && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    const time = parseTime(event.timeEnd || event.endTime || String(endValue || "").replace(`${endDate} `, ""));
    if (time) end = Date.parse(`${endDate}T${String(time.hours).padStart(2, "0")}:${String(time.minutes).padStart(2, "0")}:00+08:00`);
  }
  if (!end && start) end = start + 3 * 60 * 60 * 1000;
  return Number.isFinite(start) && Number.isFinite(end) && end > start
    ? { start, end }
    : null;
}

function normalizeVenue(event) {
  const venue = String(event.venue || event.location || event.venueName || "").trim().toLowerCase();
  if (!venue) return "";
  if (!venue.startsWith("others |")) return venue;
  return [
    venue,
    event.customVenueName || event.venueName || "",
    event.customVenueAddress || event.venueAddress || "",
  ].map((value) => String(value).trim().toLowerCase()).join("|");
}

function hasApprovedVenueConflict(event, approvedEvents) {
  const venue = normalizeVenue(event);
  const interval = getEventInterval(event);
  if (!venue || !interval) return true;
  return approvedEvents.some((candidate) => {
    if (!candidate || String(candidate.id || candidate.eventId || "") === String(event.id || event.eventId || "")) {
      return false;
    }
    const statuses = [candidate.status, candidate.approvalStatus]
      .filter((value) => value !== null && value !== undefined)
      .map((value) => String(value).trim().toLowerCase().replace(/[\s_-]+/g, " "));
    if (!statuses.some((status) => ["approved", "published"].includes(status)) ||
        normalizeVenue(candidate) !== venue) return false;
    const otherInterval = getEventInterval(candidate);
    if (!otherInterval) return true;
    return Boolean(
      otherInterval &&
      interval.start < otherInterval.end &&
      interval.end > otherInterval.start,
    );
  });
}

function getVenueApprovalDeadline(now, minutes = VENUE_APPROVAL_TIMER_DEFAULT_MINUTES) {
  const duration = Number(minutes);
  if (!Number.isInteger(duration) || duration < 1 || duration > VENUE_APPROVAL_TIMER_MAX_MINUTES) {
    throw new RangeError(`Venue approval timer must be a whole number between 1 and ${VENUE_APPROVAL_TIMER_MAX_MINUTES} minutes.`);
  }
  return now + duration * 60 * 1000;
}

module.exports = {
  VENUE_APPROVAL_STAGE,
  VENUE_APPROVAL_TIMER_DEFAULT_MINUTES,
  VENUE_APPROVAL_TIMER_MAX_MINUTES,
  getCurrentVenueStage,
  getVenueApprovalDeadline,
  hasApprovedVenueConflict,
  isPendingVenueApproval,
  isVenueApprovalStage,
};
