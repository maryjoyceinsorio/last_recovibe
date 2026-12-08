import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  limit,
  onSnapshot,
  or,
  query,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { app, auth, db, isFirebaseConfigured } from "../UserStudent/firebaseConfig.js";
import { buildLogoutRedirectUrl } from "../UserStudent/portalAuthLifecycle.js";
import { sortCategoryText } from "../categorySort.mjs";
import { mountHelpBot } from "../recoVibeHelpBot.js";
import {
  eventBoundaryMillis,
  eventDateISO,
  getCurrentlyLivePublishedEvents,
  toEventDate,
} from "./eventOrganizerDashboardDates.js";
import { eventBelongsToCurrentAccount } from "./eventOrganizerOwnership.js";
import { isFullyApproved as isEventFullyApproved } from "../eventWorkflow.js";

const { toMillis, formatCreatedDate } = window.RecovibeOrganizerDashboardDates;
const CREATION_DATE_PATHS = [
  ["createdAt"],
  ["created_at"],
  ["dateCreated"],
  ["date_created"],
  ["createdDate"],
  ["created_date"],
  ["createdAtMs"],
  ["created_at_ms"],
  ["createdTimestamp"],
  ["created_timestamp"],
  ["creationTimestamp"],
  ["timestampCreated"],
  ["timeCreated"],
  ["creationDate"],
  ["dateCreatedAt"],
  ["createdOn"],
  ["created_on"],
  ["submittedAt"],
  ["submitted_at"],
  ["submittedTimestamp"],
  ["submittedDate"],
  ["submittedOn"],
  ["submitted_on"],
  ["dateSubmitted"],
  ["date_submitted"],
  ["metadata", "createdAt"],
  ["metadata", "created_at"],
  ["metadata", "dateCreated"],
  ["metadata", "createdDate"],
  ["metadata", "createdTimestamp"],
  ["meta", "createdAt"],
  ["meta", "created_at"],
  ["timestamps", "createdAt"],
  ["timestamps", "created_at"],
  ["audit", "createdAt"],
  ["audit", "created_at"],
  ["audit", "createdDate"],
  ["audit", "timestamp"],
];
const GENERIC_TIMESTAMP_PATHS = [
  ["timestamp"],
  ["metadata", "timestamp"],
  ["meta", "timestamp"],
  ["timestamps", "timestamp"],
];
const UPDATED_DATE_PATHS = [
  ["updatedAt"],
  ["updated_at"],
  ["lastUpdatedAt"],
  ["modifiedAt"],
  ["dateModified"],
  ["metadata", "updatedAt"],
  ["metadata", "updated_at"],
  ["timestamps", "updatedAt"],
  ["audit", "updatedAt"],
];
const loginPath = "EventOrganizerLogin.html";
const actionRows = document.getElementById("organizerActionRows");
const actionTable = document.getElementById("actionRequiredTable");
const upcomingEventsList = document.getElementById("upcomingEventsList");
const happeningNowList = document.getElementById("happeningNowList");
const logoutButton = document.getElementById("organizerLogout");
let unsubscribeEvents = null;
let unsubscribeHappeningNowEvents = [];
let unsubscribeAuth = null;
let organizerEvents = [];
let happeningNowEvents = [];
let happeningNowEventsLoading = false;
let happeningNowEventsError = "";
let happeningNowEventsLoadingTimer = null;
let happeningNowEventSnapshotsBySource = new Map();
let eventSnapshotsBySource = new Map();
let academicNotificationItems = [];
let unsubscribeAcademicNotifications = null;
let signingOut = false;
let dashboardPageLoadSignaled = false;
const pendingInitialDashboardSources = new Set(["events"]);

function signalDashboardPageReady() {
  if (dashboardPageLoadSignaled) return;
  dashboardPageLoadSignaled = true;
  window.dispatchEvent(new Event("page-data-ready"));
}

function settleInitialDashboardSource(source) {
  pendingInitialDashboardSources.delete(source);
  if (pendingInitialDashboardSources.size === 0) signalDashboardPageReady();
}

function academicCalendarAlertSubtitle(item) {
  const dateLabel = (value) => {
    const text = String(value || "").slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match) return "";
    const [, yearText, monthText, dayText] = match;
    const date = new Date(Date.UTC(Number(yearText), Number(monthText) - 1, Number(dayText)));
    if (
      date.getUTCFullYear() !== Number(yearText) ||
      date.getUTCMonth() !== Number(monthText) - 1 ||
      date.getUTCDate() !== Number(dayText)
    ) return "";
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "Asia/Manila",
    }).format(new Date(`${text}T00:00:00+08:00`));
  };
  const startDate = dateLabel(item.startDate);
  const endDate = dateLabel(item.endDate);
  const dateRange = startDate && endDate && startDate !== endDate
    ? `${startDate} to ${endDate}`
    : startDate || endDate;
  const daysUntil = Number(item.sortKey) - 1;
  const timing = item.stage === "ongoing"
    ? "Ongoing now"
    : Number.isFinite(daysUntil) && daysUntil >= 0
      ? daysUntil === 0
        ? "Starts today"
        : daysUntil === 1
          ? "Starts tomorrow"
          : `Starts in ${daysUntil} days`
      : "";
  return timing
    ? `${timing}${dateRange ? ` (${dateRange})` : ""}`
    : dateRange;
}

function renderAcademicCalendarAlerts() {
  const container = document.getElementById("academicCalendarAlerts");
  if (!container) return;
  const items = academicNotificationItems
    .filter((item) => item.type === "academic_calendar")
    .sort((a, b) => Number(b.stage === "ongoing") - Number(a.stage === "ongoing") ||
      (a.sortKey || 0) - (b.sortKey || 0))
    .slice(0, 3);
  container.hidden = items.length === 0;
  container.innerHTML = items.length
    ? `<strong class="academic-calendar-alerts-title">PUP Sta. Mesa Advisories</strong>${items.map((item) =>
      `<article class="academic-calendar-alert" data-category="${escapeHtml(item.category || "other")}"><strong>${escapeHtml(item.title || "Official date")}</strong><small>${escapeHtml(academicCalendarAlertSubtitle(item))}</small></article>`,
    ).join("")}`
    : "";
}

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character],
  );

function getOwnerEmailQueryValues(user) {
  const email = String(user?.email || "").trim();
  return email
    ? [...new Set([email, email.toLowerCase(), email.toUpperCase()])]
    : [];
}

function valueAtPath(record, path) {
  return path.reduce(
    (value, key) => value && typeof value === "object" ? value[key] : undefined,
    record,
  );
}

function findNestedTimestampValues(record, keyPattern, maxDepth = 5) {
  const values = [];
  const visited = new WeakSet();
  const visit = (value, depth) => {
    if (!value || typeof value !== "object" || depth > maxDepth || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    Object.entries(value).forEach(([key, nestedValue]) => {
      if (keyPattern.test(key)) values.push(nestedValue);
      if (nestedValue && typeof nestedValue === "object") visit(nestedValue, depth + 1);
    });
  };
  visit(record, 0);
  return values;
}

function eventTimestampMillis(value) {
  if (value && typeof value.toDate === "function") {
    try {
      const date = value.toDate();
      const millis = date instanceof Date ? date.getTime() : NaN;
      if (Number.isFinite(millis)) return millis;
    } catch (error) {
      console.warn("Could not read event creation timestamp:", error);
    }
  }
  const millis = toMillis(value);
  if (millis !== null) return millis;
  if (value && typeof value === "object") {
    const seconds = Number(value.seconds ?? value._seconds);
    const nanoseconds = Number(value.nanoseconds ?? value._nanoseconds ?? 0);
    if (Number.isFinite(seconds) && Number.isFinite(nanoseconds)) {
      return seconds * 1000 + nanoseconds / 1000000;
    }
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^\d{10,13}$/.test(text)) return toMillis(Number(text));
    if (/^\d{1,2}[/-]\d{1,2}[/-]\d{4}(?:\s|$)/.test(text)) {
      const parsed = Date.parse(text);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (/\b\d{4}\b/.test(text) && /[A-Za-z/-]/.test(text)) {
      const parsed = Date.parse(text);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function resolveEventCreatedAt(data, documentSnapshot) {
  const nestedCreationValues = findNestedTimestampValues(
    data,
    /(?:created|creation|submitted|submission|timestamp|timeCreated|dateCreated)/i,
  );
  const nestedUpdateValues = findNestedTimestampValues(
    data,
    /(?:updated|modified|lastChanged)/i,
  );
  const candidateValues = [
    ...CREATION_DATE_PATHS.map((path) => valueAtPath(data, path)),
    ...nestedCreationValues,
    ...GENERIC_TIMESTAMP_PATHS.map((path) => valueAtPath(data, path)),
    documentSnapshot.createTime,
    ...UPDATED_DATE_PATHS.map((path) => valueAtPath(data, path)),
    ...nestedUpdateValues,
    documentSnapshot.updateTime,
  ];
  const resolvedMillis = candidateValues
    .map(eventTimestampMillis)
    .find((millis) => millis !== null) ?? null;
  if (resolvedMillis !== null) return resolvedMillis;
  return documentSnapshot.metadata?.hasPendingWrites === true
    ? Date.now()
    : null;
}

function normalizeEvent(documentSnapshot) {
  const data = documentSnapshot.data();
  const schedule = data.schedule && typeof data.schedule === "object"
    ? data.schedule
    : {};
  const createdAt = resolveEventCreatedAt(data, documentSnapshot);
  const dateISO = data.eventDate || data.dateISO || data.dateStart || data.date ||
    data.event_date || data.date_start || data.startDate || data.start_date ||
    schedule.date || schedule.startDate || schedule.startDateTime ||
    eventDateISO(schedule.startAt || data.startDateTime || data.startAt) || "";
  const endDateISO = data.endDateISO || data.dateEnd || data.endDate ||
    data.end_date || schedule.endDate || schedule.dateEnd || schedule.endDateTime ||
    eventDateISO(schedule.endAt || data.endDateTime || data.endAt) || dateISO;
  const startTime = data.timeStart || data.startTime ||
    schedule.timeStart || schedule.startTime || schedule.start || "";
  const endTime = data.timeEnd || data.endTime ||
    schedule.timeEnd || schedule.endTime || schedule.end || "";
  const categories = Array.isArray(data.categories)
    ? data.categories.filter(Boolean).join(", ")
    : data.categories;

  return {
    ...data,
    id: documentSnapshot.id,
    eventId: documentSnapshot.id,
    title: data.eventName || data.title || "Untitled event",
    category: categories || data.category || data.eventType || "General",
    dateISO,
    endDateISO,
    startTime,
    endTime,
    time: data.time || schedule.time ||
      [startTime, endTime].filter(Boolean).join(" - "),
    location: data.venue || data.location || "Location TBA",
    venue: data.venue || data.location || "Location TBA",
    description: data.eventDescription || data.description || "",
    status: displayStatus(data.status),
    createdAt,
  };
}

function formatDate(value, options = {}) {
  const date = toEventDate(value);
  if (!date) return "Date TBA";
  return date.toLocaleDateString("en-US", options);
}

function statusClass(status) {
  return String(status || "Upcoming")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-");
}

  function displayStatus(status) {
    const normalized = normalizeStatus(status || "Pending");
    if (normalized === "rejected") return "Rejected";
    if (normalized === "revision") return "Needs Revision";
    if (normalized === "cancelled") return "Cancelled";
    if (normalized === "completed") return "Completed";
    if (normalized === "published") return "Published";
    if (normalized === "pending") return "Pending";
    if (normalized === "approved") return "Approved";
    if (normalized === "draft") return "Draft";
    if (normalized === "unknown") return "Unknown";
    return status || "Pending";
  }

function setCount(id, count) {
  const element = document.getElementById(id);
  if (!element) return;
  const nextCount = String(count);
  if (element.textContent !== nextCount) {
    const card = element.closest(".organizer-stat");
    if (card && element.textContent.trim() !== "") {
      card.classList.remove("stat-highlight");
      void card.offsetWidth;
      card.classList.add("stat-highlight");
    }
    element.textContent = nextCount;
  }
}

function normalizeStatus(status) {
  const raw = String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (
    ["pending approval", "pending review", "awaiting approval", "awaiting review", "under review", "in review", "reviewing", "submitted", "for approval"].includes(raw) ||
    raw.startsWith("pending ")
  ) return "pending";
  if ([
    "needs revision", "revision requested", "changes requested", "returned",
    "returned for revision", "returned for changes", "returned for correction",
    "needs changes", "needs correction", "revision", "rev",
  ].includes(raw)) return "revision";
  if (
    ["rejected", "reject", "rej", "disapproved", "disapprove", "denied"].includes(raw) ||
    raw.startsWith("rejected ") ||
    raw.startsWith("disapproved ")
  ) return "rejected";
  if ([
    "approve", "fully approved", "ready to publish", "ready for publication",
    "awaiting publication", "approved pending publish",
    "approved pending publication", "approved but unpublished",
    "approved and unpublished", "ok",
  ].includes(raw)) return "approved";
  if (["live", "ongoing", "active", "published live"].includes(raw)) return "published";
  if (raw === "canceled") return "cancelled";
  return raw;
}

function hasTrueFlag(value) {
  return value === true || value === 1 || ["true", "yes", "1"].includes(String(value ?? "").trim().toLowerCase());
}

function getEventStatusValues(event) {
  if (!event || typeof event !== "object") return [];
  return [
    event.status, event.approvalStatus, event.approval_status, event.adminStatus,
    event.admin_status, event.adminApprovalStatus, event.approvalState,
    event.approval_state, event.reviewStatus, event.reviewDecision,
    event.submissionStatus, event.workflowStatus, event.publicationStatus,
    event.moderationStatus, event.eventStatus, event.decision,
    event.rescheduled, event.isApproved, event.approved, event.published,
    event.approval?.approvalStatus, event.approval?.status,
    event.approval?.state, event.approval?.decision,
    event.admin?.status, event.review?.status, event.review?.decision,
    event.workflow?.status, event.moderation?.status,
    event.approvalData?.status, event.approvalData?.approvalStatus,
  ].filter((status) => status !== null && status !== undefined && status !== "").map(normalizeStatus);
}

function getEffectiveEventStatus(event) {
  if (!event || typeof event !== "object") return "unknown";
  return resolveEffectiveEventStatus(event);
}

function resolveEffectiveEventStatus(event) {
  const firestoreStatuses = getEventStatusValues(event);
  const eventStatus = firestoreStatuses[0] || "";
  if (eventStatus === "draft") return "draft";
  if (firestoreStatuses.includes("cancelled")) return "cancelled";
  if (firestoreStatuses.includes("rejected") || [event.isRejected, event.rejected].some(hasTrueFlag)) {
    return "rejected";
  }
  if (firestoreStatuses.includes("revision") || [event.revisionRequested, event.needsRevision].some(hasTrueFlag)) {
    return "revision";
  }
  const isPublished = ["published", "cancelled"].find((value) => firestoreStatuses.includes(value));
  if (isPublished) return isPublished;
  if ([event.published, event.isPublished, event.isLive].some(hasTrueFlag)) return "published";
  const approval = event.approval;
  if (normalizeStatus(approval?.status) === "published") return "published";
  const stageEntries = Array.isArray(event.approvalStages) ? event.approvalStages : Object.values(event.approvalStages || {});
  const requiredStageStatuses = stageEntries
    .filter((stage) => !stage || typeof stage !== "object" || (stage.required !== false && stage.enabled !== false))
    .map((stage) => normalizeStatus(typeof stage === "string" ? stage : stage?.status || stage?.approvalStatus || stage?.state || stage?.decision));
  if (firestoreStatuses.includes("approved")) return "approved";
  if ([event.isApproved, event.approved].some(hasTrueFlag)) return "approved";
  const members = Object.values(approval?.members || {});
  const approvalStatus = normalizeStatus(approval?.status);
  if (approvalStatus === "rejected" || approvalStatus === "revision" || approvalStatus === "approved") return approvalStatus;
  if (members.length > 0 && members.every((member) => ["approved", "ok"].includes(normalizeStatus(member.status)))) return "approved";
  if (requiredStageStatuses.includes("rejected")) return "rejected";
  if (requiredStageStatuses.includes("revision")) return "revision";
  if (requiredStageStatuses.length > 0 && requiredStageStatuses.every((status) => status === "approved")) return "approved";
  const fallbackStatus = firestoreStatuses.find((status) => status === "pending") || eventStatus || "pending";
  return fallbackStatus === "completed" ? "unknown" : fallbackStatus;
}

function getEffectiveStatus(event) {
  return getEffectiveEventStatus(event);
}

function getDashboardStatus(event) {
  return getEffectiveEventStatus(event);
}

function getSummaryEventStatus(event) {
  if (!event || typeof event !== "object") return "unknown";
  return resolveSummaryEventStatus(event);
}

function resolveSummaryEventStatus(event) {
  const statuses = getEventStatusValues(event);
  const effectiveStatus = getEffectiveStatus(event);
  const flagStatuses = [
    ["cancelled", [event.cancelled, event.canceled, event.isCancelled]],
    ["rejected", [event.rejected, event.isRejected, event.disapproved]],
    ["revision", [event.revision, event.isRevision, event.revisionRequested, event.needsRevision]],
    ["draft", [event.draft, event.isDraft]],
    ["rescheduled", [event.rescheduled]],
    ["pending", [event.pending, event.isPending]],
  ];
  const hasExplicitPendingStatus = statuses.includes("pending") ||
    [event.pending, event.isPending].some(hasTrueFlag);
  const blockingStatus = [
    "cancelled",
    "rejected",
    "rescheduled",
    "revision",
    "draft",
    "pending",
  ].find((status) =>
    (status === "pending"
      ? hasExplicitPendingStatus
      : effectiveStatus === status) ||
    statuses.includes(status) ||
    flagStatuses.some(([flagStatus, flags]) =>
      flagStatus === status && flags.some(hasTrueFlag),
    ),
  );
  if (blockingStatus) return blockingStatus;

  const explicitlyApproved = ["approved", "published"].includes(effectiveStatus) ||
    statuses.some((status) => ["approved", "published"].includes(status)) ||
    [event.isApproved, event.approved, event.published, event.isPublished, event.isLive]
      .some(hasTrueFlag);
  if (explicitlyApproved) return "approved";
  return effectiveStatus === "pending" ? "unknown" : effectiveStatus;
}

function isEffectivelyCompleted(event) {
  if (!event || typeof event !== "object") return false;

  const statuses = getEventStatusValues(event);
  if (
    event.isCompleted === true ||
    statuses.includes("completed") ||
    normalizeStatus(event.status) === "completed"
  ) {
    return true;
  }

  const blockedStatuses = [
    "cancelled",
    "deleted",
    "draft",
    "expired",
    "pending",
    "rejected",
    "revision",
  ];
  const hasBlockedFlag = [
    event.cancelled,
    event.canceled,
    event.isCancelled,
    event.deleted,
    event.isDeleted,
    event.draft,
    event.isDraft,
    event.expired,
    event.isExpired,
    event.pending,
    event.isPending,
    event.rejected,
    event.isRejected,
    event.disapproved,
    event.revisionRequested,
    event.needsRevision,
  ].some(hasTrueFlag);
  const isPublished =
    statuses.includes("published") ||
    [event.isPublished, event.published, event.isLive].some(hasTrueFlag);
  if (
    !isPublished ||
    hasBlockedFlag ||
    statuses.some((status) => blockedStatuses.includes(status))
  ) {
    return false;
  }

  try {
    const endAt = eventBoundaryMillis(event, true);
    return endAt !== null && Date.now() >= endAt;
  } catch (error) {
    console.warn("[OrganizerDashboard] Could not determine event completion:", {
      eventId: event.eventId || event.id || "",
      error,
    });
    return false;
  }
}

function renderStatistics() {
  setCount(
    "activeEventsCount",
    getCurrentlyLivePublishedEvents(organizerEvents).length,
  );
  setCount(
    "pendingApprovalCount",
    organizerEvents.filter((event) =>
      !isEffectivelyCompleted(event) &&
      getSummaryEventStatus(event) === "pending",
    ).length,
  );
  setCount(
    "approvedEventsCount",
    organizerEvents.filter((event) =>
      !isEffectivelyCompleted(event) &&
      ["approved", "published"].includes(getSummaryEventStatus(event)),
    ).length,
  );
  setCount(
    "completedEventsCount",
    organizerEvents.filter(isEffectivelyCompleted).length,
  );
}

function getPendingApprovalStatus(event, now = Date.now()) {
  try {
    if (!event || typeof event !== "object") return "unknown";

    const excludedStatuses = new Set([
      "approved",
      "cancelled",
      "complete",
      "completed",
      "deleted",
      "disapproved",
      "draft",
      "ended",
      "expired",
      "finished",
      "active",
      "ongoing",
      "published",
      "rejected",
      "rescheduled",
      "revision",
    ]);
    const statuses = [
      ...getEventStatusValues(event),
      event.currentStatus,
      event.current_status,
      event.state,
      event.state?.status,
      event.state?.name,
      event.rejected,
      event.isRejected,
      event.disapproved,
      event.isDisapproved,
      event.cancelled,
      event.canceled,
      event.isCancelled,
      event.isCanceled,
      event.draft,
      event.isDraft,
      event.approved,
      event.isApproved,
      event.published,
      event.isPublished,
      event.isLive,
      event.completed,
      event.isCompleted,
      event.ended,
      event.isEnded,
      event.expired,
      event.isExpired,
      event.rescheduled,
      event.deleted,
      event.isDeleted,
      event.revisionRequested,
      event.needsRevision,
      event.pending,
      event.isPending,
    ].filter((status) =>
      typeof status === "string" ||
      (status !== null && status !== undefined && status !== ""),
    ).map(normalizeStatus);
    const explicitExcluded = statuses.find((status) =>
      excludedStatuses.has(status),
    );
    if (explicitExcluded) return explicitExcluded;

    const excludedFlags = [
      [event.rejected, event.isRejected, event.disapproved, event.isDisapproved],
      [event.cancelled, event.canceled, event.isCancelled, event.isCanceled],
      [event.draft, event.isDraft],
      [event.approved, event.isApproved],
      [event.published, event.isPublished, event.isLive],
      [event.completed, event.isCompleted, event.ended, event.isEnded],
      [event.expired, event.isExpired],
      [event.rescheduled],
      [event.deleted, event.isDeleted],
      [event.revisionRequested, event.needsRevision],
    ];
    const flagStatus = [
      "rejected",
      "cancelled",
      "draft",
      "approved",
      "published",
      "completed",
      "expired",
      "rescheduled",
      "deleted",
      "revision",
    ].find((_, index) => excludedFlags[index].some(hasTrueFlag));
    if (flagStatus) return flagStatus;

    const stepGroups = [
      event.approvalStages,
      event.approvalSteps,
      event.approval?.stages,
      event.approval?.steps,
      event.approval?.members,
      event.approvals,
      event.approvalData?.stages,
      event.approvalData?.steps,
      event.approvalData?.members,
    ];
    const steps = stepGroups.flatMap((group) => {
      if (Array.isArray(group)) return group;
      return group && typeof group === "object" ? Object.values(group) : [];
    }).filter((step) =>
      typeof step === "string" || (step && typeof step === "object"),
    );
    const requiredSteps = steps.filter((step) =>
      typeof step === "string" ||
      (step.required !== false && step.enabled !== false),
    );
    const stepStatuses = requiredSteps.map((step) =>
      normalizeStatus(
        typeof step === "string"
          ? step
          : step.status || step.approvalStatus || step.state || step.decision,
      ),
    );
    const excludedStepStatus = stepStatuses.find((status) =>
      status !== "approved" && excludedStatuses.has(status),
    );
    if (excludedStepStatus) return excludedStepStatus;

    const everyRequiredStepApproved = requiredSteps.length > 0 &&
      stepStatuses.every((status) => ["approved", "ok"].includes(status));
    if (everyRequiredStepApproved || isEventFullyApproved(event)) {
      return "approved";
    }

    const hapKeys = [
      "hap1Approved",
      "hap2Approved",
      "hap3Approved",
      "hap1Status",
      "hap2Status",
      "hap3Status",
      "hap_1_status",
      "hap_2_status",
      "hap_3_status",
    ];
    const hasHapApprovalData = hapKeys.some((key) =>
      Object.prototype.hasOwnProperty.call(event, key),
    ) || ["hap1", "hap2", "hap3"].some((key) =>
      Object.prototype.hasOwnProperty.call(event.approvals || {}, key),
    );
    const hapStepStatuses = [
      event.hap1Status,
      event.hap2Status,
      event.hap3Status,
      event.hap_1_status,
      event.hap_2_status,
      event.hap_3_status,
      ...[1, 2, 3].map((number) => {
        const approval = event.approvals?.[`hap${number}`];
        return approval && typeof approval === "object"
          ? approval.status || approval.approvalStatus || approval.state
          : approval;
      }),
    ].filter((status) =>
      status !== null && status !== undefined && status !== "",
    ).map(normalizeStatus);
    const excludedHapStatus = hapStepStatuses.find((status) =>
      status !== "approved" && excludedStatuses.has(status),
    );
    if (excludedHapStatus) return excludedHapStatus;
    const isHapApproved = (number) => {
      const nested = event.approvals?.[`hap${number}`];
      return hasTrueFlag(event[`hap${number}Approved`]) ||
        normalizeStatus(event[`hap${number}Status`]) === "approved" ||
        normalizeStatus(event[`hap_${number}_status`]) === "approved" ||
        hasTrueFlag(nested) ||
        normalizeStatus(
          nested && typeof nested === "object"
            ? nested.status || nested.approvalStatus
            : nested,
        ) === "approved";
    };
    const hapApprovalCount = [1, 2, 3].filter(isHapApproved).length;
    if (hasHapApprovalData && hapApprovalCount === 3) return "approved";

    const endAt = eventBoundaryMillis(event, true);
    if (endAt !== null && now >= endAt) return "expired";

    const effectiveStatus = getEffectiveEventStatus(event);
    if (excludedStatuses.has(effectiveStatus)) return effectiveStatus;
    const hasPendingStep = stepStatuses.some((status) => status === "pending") ||
      (requiredSteps.length > 0 && !everyRequiredStepApproved);
    const hasPendingStatus = statuses.includes("pending") ||
      [event.pending, event.isPending].some(hasTrueFlag);
    if (
      effectiveStatus === "pending" &&
      (hasPendingStatus || hasPendingStep || hasHapApprovalData)
    ) {
      return "pending";
    }
    return "unknown";
  } catch (error) {
    console.error("[OrganizerDashboard] Could not determine pending approval status:", {
      eventId: event?.eventId || event?.id || "",
      code: error?.code || "unknown",
      message: error?.message || String(error),
    }, error);
    return "unknown";
  }
}

function renderActionRows() {
  if (!actionRows) return;
  const actionableEvents = organizerEvents.filter((event) => {
    if (!eventBelongsToCurrentAccount(event, auth?.currentUser)) return false;
    return getPendingApprovalStatus(event) === "pending";
  }).sort((first, second) => {
    const firstCreated = toMillis(first.createdAt);
    const secondCreated = toMillis(second.createdAt);
    if (firstCreated === null) return secondCreated === null ? 0 : 1;
    if (secondCreated === null) return -1;
    return secondCreated - firstCreated;
  }).slice(0, 5);
  if (!actionableEvents.length) {
    actionRows.innerHTML = `<tr><td colspan="3"><div class="dashboard-empty-state"><strong>Nothing needs your action right now.</strong></div></td></tr>`;
    return;
  }

  actionRows.innerHTML = actionableEvents
    .map(
      (event) => {
        const status = displayStatus("pending");
        const createdAt = toMillis(event.createdAt);
        const createdAtText = formatCreatedDate(createdAt);
        return `<tr data-firestore-event-id="${escapeHtml(event.eventId)}" style="cursor: pointer;">
        <td><strong>${escapeHtml(event.title)}</strong><small>${escapeHtml(sortCategoryText(event.category || event.eventType || "General"))}</small></td>
        <td>${escapeHtml(createdAtText)}</td>
        <td><span class="organizer-status ${statusClass(status)}">${escapeHtml(status)}</span></td>
      </tr>`;
      },
    )
    .join("");
}

function renderHappeningNow() {
  if (!happeningNowList) return;
  const happeningNow = getCurrentlyLivePublishedEvents(getHappeningNowCandidates());
  if (happeningNowEventsError && !happeningNow.length) {
    happeningNowList.innerHTML = `<div class="dashboard-empty-state compact"><strong>Could not load campus events</strong><span>${escapeHtml(happeningNowEventsError)}</span></div>`;
    return;
  }
  if (happeningNowEventsLoading && !happeningNow.length) {
    happeningNowList.innerHTML = `<div class="dashboard-empty-state compact"><strong>Loading campus events...</strong></div>`;
    return;
  }

  if (!happeningNow.length) {
    happeningNowList.innerHTML = `<div class="dashboard-empty-state compact"><strong>No events happening today</strong><span>Events scheduled for today will appear here.</span></div>`;
    return;
  }

  happeningNowList.innerHTML = happeningNow
    .map((event) => {
      const month = formatDate(event.dateISO, { month: "short" }).toUpperCase();
      const day = formatDate(event.dateISO, { day: "2-digit" });
      const year = formatDate(event.dateISO, { year: "numeric" });
      return `<article class="upcoming-event" data-firestore-event-id="${escapeHtml(event.eventId)}" style="cursor: pointer;">
        <div class="upcoming-event-date"><span class="upcoming-event-month">${escapeHtml(month)}</span><strong>${escapeHtml(day)}</strong><small>${escapeHtml(year)}</small></div>
        <div class="upcoming-event-content"><strong>${escapeHtml(event.title)}</strong><span>${escapeHtml(event.time || "Time TBA")}</span><span>${escapeHtml(event.venue || "Location TBA")}</span></div>
      </article>`;
    })
    .join("");
}

function getHappeningNowCandidates() {
  const eventsById = new Map();
  [...happeningNowEvents, ...organizerEvents].forEach((event) => {
    const eventId = String(event.eventId || event.id || "");
    if (eventId) eventsById.set(eventId, event);
  });
  return [...eventsById.values()];
}

function renderUpcomingEvents() {
  if (!upcomingEventsList) return;
  const now = Date.now();

  const upcoming = organizerEvents
    .filter((event) => {
      const start = eventBoundaryMillis(event);
      const status = getDashboardStatus(event);
      const statuses = getEventStatusValues(event);
      const hasExplicitApprovalStatus = statuses.some((value) =>
        ["approved", "published"].includes(value),
      ) || [
        event.approved,
        event.isApproved,
        event.published,
        event.isPublished,
        event.isLive,
      ].some(hasTrueFlag);
      const blockingFlags = [
        event.pending,
        event.isPending,
        event.draft,
        event.isDraft,
        event.isRejected,
        event.rejected,
        event.revision,
        event.isRevision,
        event.revisionRequested,
        event.needsRevision,
        event.isCancelled,
        event.cancelled,
        event.canceled,
        event.completed,
        event.isCompleted,
      ];
      const hasIneligibleStatus = statuses.some((value) =>
        ["pending", "draft", "rejected", "revision", "cancelled", "completed"].includes(value),
      ) || blockingFlags.some((value) =>
        hasTrueFlag(value) ||
        ["pending", "draft", "rejected", "revision", "cancelled", "completed"].includes(normalizeStatus(value)),
      );
      const fullyApproved = isEventFullyApproved(event);
      return start !== null && start > now &&
        !hasIneligibleStatus &&
        (hasExplicitApprovalStatus ||
          (fullyApproved && ["approved", "published"].includes(status)));
    })
    .sort((first, second) =>
      (eventBoundaryMillis(first) ?? Number.MAX_SAFE_INTEGER) -
      (eventBoundaryMillis(second) ?? Number.MAX_SAFE_INTEGER),
    )
    .slice(0, 3);

  if (!upcoming.length) {
    upcomingEventsList.innerHTML = `<div class="dashboard-empty-state compact"><strong>No upcoming events</strong><span>Future events you create will appear here.</span></div>`;
    return;
  }

  upcomingEventsList.innerHTML = upcoming
    .map((event) => {
      const month = formatDate(event.dateISO, { month: "short" }).toUpperCase();
      const day = formatDate(event.dateISO, { day: "2-digit" });
      const year = formatDate(event.dateISO, { year: "numeric" });
      return `<article class="upcoming-event" data-firestore-event-id="${escapeHtml(event.eventId)}" style="cursor: pointer;">
        <div class="upcoming-event-date"><span class="upcoming-event-month">${escapeHtml(month)}</span><strong>${escapeHtml(day)}</strong><small>${escapeHtml(year)}</small></div>
        <div class="upcoming-event-content"><strong>${escapeHtml(event.title)}</strong><span>${escapeHtml(event.time || "Time TBA")}</span><span>${escapeHtml(event.venue || "Location TBA")}</span></div>
      </article>`;
    })
    .join("");
}

function renderDashboard() {
  organizerEvents.sort((first, second) => {
    const firstCreated = toMillis(first.createdAt) ?? 0;
    const secondCreated = toMillis(second.createdAt) ?? 0;
    return secondCreated - firstCreated;
  });
  renderStatistics();
  renderActionRows();
  renderHappeningNow();
  renderUpcomingEvents();
}

const actionHead = actionTable?.querySelector("thead");
if (actionHead) {
  const headerRow = document.createElement("tr");
  ["EVENT NAME", "DATE CREATED", "STATUS"].forEach((label) => {
    const heading = document.createElement("th");
    heading.textContent = label;
    headerRow.append(heading);
  });
  actionHead.replaceChildren(headerRow);
}
renderDashboard();
const dashboardRefreshTimer = window.setInterval(renderDashboard, 60000);

actionRows?.addEventListener("click", (event) => {
  const item = event.target.closest("[data-firestore-event-id]");
  if (!item) return;
  const selectedEvent = organizerEvents.find(
    (eventItem) => eventItem.eventId === item.dataset.firestoreEventId,
  );
  if (selectedEvent) {
    window.RecovibeEventDetails?.open(selectedEvent, {
      showApprovalDocuments: true,
    });
  }
});

[happeningNowList, upcomingEventsList].forEach((container) => {
  container?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-firestore-event-id]");
    if (!item) return;
    const sourceEvents = container === happeningNowList
      ? getHappeningNowCandidates()
      : organizerEvents;
    const selectedEvent = sourceEvents.find(
      (eventItem) => eventItem.eventId === item.dataset.firestoreEventId,
    );
    if (selectedEvent) {
      window.RecovibeEventDetails?.open(selectedEvent, {
        showApprovalDocuments: container !== happeningNowList,
      });
    }
  });
});

function stopDashboardListeners() {
  unsubscribeEvents?.forEach((unsubscribe) => unsubscribe());
  unsubscribeEvents = null;
  unsubscribeHappeningNowEvents.forEach((unsubscribe) => unsubscribe());
  unsubscribeHappeningNowEvents = [];
  window.clearTimeout(happeningNowEventsLoadingTimer);
  happeningNowEventsLoadingTimer = null;
  happeningNowEvents = [];
  happeningNowEventsLoading = false;
  happeningNowEventsError = "";
  happeningNowEventSnapshotsBySource.clear();
  eventSnapshotsBySource.clear();
  unsubscribeAcademicNotifications?.();
  unsubscribeAcademicNotifications = null;
  academicNotificationItems = [];
  renderAcademicCalendarAlerts();
}

function startDashboardListeners(user) {
  try {
    const ownerEmailQueryValues = getOwnerEmailQueryValues(user);
    eventSnapshotsBySource = new Map();
    const eventsRef = collection(db, "events");
    const eventQueries = [
      [
        "owner-uid",
        query(
          eventsRef,
          or(
            where("organizerUid", "==", user.uid),
            where("organizerId", "==", user.uid),
            where("createdBy", "==", user.uid),
          ),
        ),
      ],
    ];
    [
      "createdByUid",
      "submittedBy",
      "submittedByUid",
      "creatorUid",
      "creatorId",
      "createdByUserId",
      "userUid",
      "uid",
      "userId",
      "ownerId",
      "ownerUid",
    ].forEach((field) => {
      eventQueries.push([
        `owner-uid-${field}`,
        query(eventsRef, where(field, "==", user.uid)),
      ]);
    });
    if (ownerEmailQueryValues.length) {
      [
        "organizerEmail",
        "createdByEmail",
        "submittedByEmail",
        "creatorEmail",
        "ownerEmail",
        "email",
        "createdBy",
        "submittedBy",
      ].forEach((field) => {
        eventQueries.push([
          `owner-email-${field}`,
          query(eventsRef, where(field, "in", ownerEmailQueryValues)),
        ]);
      });
    }

    const pendingEventSources = new Set(eventQueries.map(([source]) => source));
    const refreshEvents = () => {
      const documentsById = new Map();
      eventSnapshotsBySource.forEach((documents) => {
        documents.forEach((documentSnapshot, id) => {
          const current = documentsById.get(id);
          const currentUpdatedAt = current?.updateTime?.toMillis?.() || 0;
          const nextUpdatedAt = documentSnapshot.updateTime?.toMillis?.() || 0;
          if (!current || nextUpdatedAt >= currentUpdatedAt) {
            documentsById.set(id, documentSnapshot);
          }
        });
      });
      organizerEvents = [];
      documentsById.forEach((documentSnapshot) => {
        const event = normalizeEvent(documentSnapshot);
        if (eventBelongsToCurrentAccount(event, user)) {
          organizerEvents.push(event);
        }
      });
      renderDashboard();
      if (eventSnapshotsBySource.size > 0 || pendingEventSources.size === 0) {
        settleInitialDashboardSource("events");
      }
    };

    unsubscribeEvents = [];
    eventQueries.forEach(([source, eventsQuery]) => {
      try {
        const unsubscribe = onSnapshot(
          query(eventsQuery, limit(100)),
          (snapshot) => {
            eventSnapshotsBySource.set(source, new Map(
              snapshot.docs.map((documentSnapshot) => [documentSnapshot.id, documentSnapshot]),
            ));
            pendingEventSources.delete(source);
            refreshEvents();
          },
          (error) => {
            console.error(`[OrganizerDashboard] Unable to load organizer dashboard events (${source}):`, error);
            pendingEventSources.delete(source);
            refreshEvents();
          },
        );
        unsubscribeEvents.push(unsubscribe);
      } catch (error) {
        console.error(`[OrganizerDashboard] Unable to start event query (${source}):`, error);
        pendingEventSources.delete(source);
        refreshEvents();
      }
    });

    let happeningNowQueries;
    try {
      happeningNowQueries = [
        [
          "public-status",
          query(eventsRef, where("status", "in", [
            "approved", "Approved", "APPROVED",
            "published", "Published", "PUBLISHED",
            "completed", "Completed", "COMPLETED",
            "ended", "Ended", "ENDED",
            "rescheduled", "Rescheduled", "RESCHEDULED",
            "ongoing", "Ongoing", "ONGOING",
            "upcoming", "Upcoming", "UPCOMING",
            "active", "Active", "ACTIVE",
          ])),
        ],
        [
          "public-publication-status",
          query(eventsRef, where("publicationStatus", "in", [
            "published", "Published", "PUBLISHED",
          ])),
        ],
        ["public-published", query(eventsRef, where("published", "==", true))],
        ["public-is-published", query(eventsRef, where("isPublished", "==", true))],
      ];
    } catch (error) {
      console.error("[OrganizerDashboard] Unable to create secondary Happening Now queries:", error);
      happeningNowEventsLoading = false;
      happeningNowEventsError = "Campus event sources are unavailable.";
      renderHappeningNow();
      return;
    }
    const pendingHappeningNowSources = new Set(
      happeningNowQueries.map(([source]) => source),
    );
    const failedHappeningNowSources = new Map();
    happeningNowEventSnapshotsBySource = new Map();
    happeningNowEventsLoading = true;
    happeningNowEventsError = "";
    renderHappeningNow();
    window.clearTimeout(happeningNowEventsLoadingTimer);
    happeningNowEventsLoadingTimer = window.setTimeout(() => {
      happeningNowEventsLoadingTimer = null;
      if (!happeningNowEventsLoading) return;
      happeningNowEventsLoading = false;
      if (happeningNowEventSnapshotsBySource.size === 0) {
        happeningNowEventsError =
          "Campus event sources are taking longer than expected. Check your connection and retry.";
      }
      renderHappeningNow();
    }, 8000);

    const refreshHappeningNowEvents = () => {
      const documentsById = new Map();
      happeningNowEventSnapshotsBySource.forEach((documents) => {
        documents.forEach((documentSnapshot, id) => {
          const current = documentsById.get(id);
          const currentUpdatedAt = current?.updateTime?.toMillis?.() || 0;
          const nextUpdatedAt = documentSnapshot.updateTime?.toMillis?.() || 0;
          if (!current || nextUpdatedAt >= currentUpdatedAt) {
            documentsById.set(id, documentSnapshot);
          }
        });
      });
      happeningNowEvents = [...documentsById.values()]
        .map(normalizeEvent)
        .filter(isStudentEventPublished);
      if (pendingHappeningNowSources.size === 0) {
        happeningNowEventsLoading = false;
        window.clearTimeout(happeningNowEventsLoadingTimer);
        happeningNowEventsLoadingTimer = null;
        if (failedHappeningNowSources.size === happeningNowQueries.length) {
          const failures = [...failedHappeningNowSources.values()];
          happeningNowEventsError = failures.every(
            (error) => error?.code === "permission-denied",
          )
            ? "Your account cannot read published campus events."
            : "Check your connection and try again.";
        } else {
          happeningNowEventsError = "";
        }
      }
      renderHappeningNow();
    };

    try {
      unsubscribeHappeningNowEvents = happeningNowQueries.map(([source, eventsQuery]) =>
        onSnapshot(
          query(eventsQuery, limit(100)),
          (snapshot) => {
            happeningNowEventSnapshotsBySource.set(source, new Map(
              snapshot.docs.map((documentSnapshot) => [
                documentSnapshot.id,
                documentSnapshot,
              ]),
            ));
            pendingHappeningNowSources.delete(source);
            failedHappeningNowSources.delete(source);
            refreshHappeningNowEvents();
          },
          (error) => {
            console.error(
              `[OrganizerDashboard] Unable to load secondary Happening Now source (${source}):`,
              error,
            );
            pendingHappeningNowSources.delete(source);
            failedHappeningNowSources.set(source, error);
            refreshHappeningNowEvents();
          },
        ),
      );
    } catch (error) {
      console.error("Unable to start EO dashboard Happening Now sources:", error);
      pendingHappeningNowSources.clear();
      failedHappeningNowSources.set("startup", error);
      happeningNowEventsLoading = false;
      window.clearTimeout(happeningNowEventsLoadingTimer);
      happeningNowEventsLoadingTimer = null;
      happeningNowEventsError = error?.code === "permission-denied"
        ? "Your account cannot read published campus events."
        : "Check your connection and try again.";
      renderHappeningNow();
    }
  } catch (error) {
    console.error("Unable to start organizer event listener:", error.code, error.message);
    settleInitialDashboardSource("events");
  }

}

if (!isFirebaseConfigured || !auth || !db) {
  pendingInitialDashboardSources.clear();
  signalDashboardPageReady();
} else {
  auth
    .authStateReady()
    .then(() => {
      unsubscribeAuth = onAuthStateChanged(
        auth,
        (user) => {
          stopDashboardListeners();
          organizerEvents = [];
          if (!user) {
            window.location.replace(loginPath);
            return;
          }
          mountHelpBot({ role: "eventorganizer", ai: { firebaseConfig: app.options } });
          startDashboardListeners(user);
          if (window.OrganizerNotificationData?.subscribe) {
            unsubscribeAcademicNotifications = window.OrganizerNotificationData.subscribe((state) => {
              academicNotificationItems = Array.isArray(state.items) ? state.items : [];
              renderAcademicCalendarAlerts();
            });
          }
          renderDashboard();
        },
        (error) => {
          console.error("Unable to observe organizer authentication state:", error.code, error.message);
          pendingInitialDashboardSources.clear();
          signalDashboardPageReady();
        },
      );
    })
    .catch((error) => {
      console.error("Unable to initialize organizer authentication state:", error.code, error.message);
      pendingInitialDashboardSources.clear();
      signalDashboardPageReady();
    });
}

logoutButton?.addEventListener("click", async (event) => {
  event.preventDefault();
  if (signingOut) return;
  signingOut = true;
  logoutButton.disabled = true;
  stopDashboardListeners();
  try {
    if (auth) {
      await auth.authStateReady();
      await signOut(auth);
    }
    for (const storage of [localStorage, sessionStorage]) {
      storage.removeItem("recovibeOrganizerId");
      storage.removeItem("recovibeOrganizerProfile");
      storage.removeItem("recovibeCurrentOrganizer");
      storage.removeItem("recovibeTeacherId");
      storage.removeItem("recovibeOrganizer");
    }
    window.location.replace(buildLogoutRedirectUrl(loginPath));
  } catch (error) {
    console.error("Unable to sign out organizer:", error);
    signingOut = false;
    logoutButton.disabled = false;
    if (auth?.currentUser) startDashboardListeners(auth.currentUser);
  }
});

window.addEventListener("beforeunload", () => {
  window.clearInterval(dashboardRefreshTimer);
  unsubscribeAuth?.();
  stopDashboardListeners();
});
