import { auth, authReady, db, rtdb, isFirebaseConfigured } from "../UserStudent/firebaseConfig.js";
import { buildLogoutRedirectUrl } from "../UserStudent/portalAuthLifecycle.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { ref, onValue, off, get } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import {
  collection,
  endAt,
  getDocs,
  doc,
  getDoc,
  limit,
  orderBy,
  query,
  serverTimestamp,
  startAt,
  updateDoc,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  buildManualAttendeeIndex,
  mergeManualCourseSection,
  normalizeManualCourseSection,
  searchManualAttendees,
} from "./scanAttendanceManualLookup.js";
import { writeEventAttendance } from "../UserStudent/eventRtdb.js";
import {
  isRegistrationActive,
  mergeRegistrationMapsByUid,
} from "../UserStudent/eventRegistrationData.js";
import { parseAttendanceQrPayload } from "../UserStudent/attendanceQr.js";
import {
  getDocCached,
  getDocsCached,
} from "../firestoreReadCache.js";
import { eventBoundaryMillis } from "./eventOrganizerDashboardDates.js";

// DOM Element References
const organizerTodayDate = document.getElementById("organizerTodayDate");
const organizerAvatar = document.getElementById("organizerAvatar");
const organizerName = document.getElementById("organizerName");
const organizerRole = document.getElementById("organizerRole");
const organizerLogout = document.getElementById("organizerLogout");

const eventSelect = document.getElementById("eventSelect");
const metaDateTime = document.getElementById("metaDateTime");
const metaVenue = document.getElementById("metaVenue");
const metaCount = document.getElementById("metaCount");

const scanResultBanner = document.getElementById("scanResultBanner");
const bannerIconCol = document.getElementById("bannerIconCol");
const bannerStatusTitle = document.getElementById("bannerStatusTitle");
const bannerStudentName = document.getElementById("bannerStudentName");
const bannerStudentMeta = document.getElementById("bannerStudentMeta");
const bannerExtraNote = document.getElementById("bannerExtraNote");
const bannerActions = document.getElementById("bannerActions");
const btnWalkInConfirm = document.getElementById("btnWalkInConfirm");
const btnDismissBanner = document.getElementById("btnDismissBanner");

const walkInToggle = document.getElementById("walkInToggle");
const scannerLiveDot = document.getElementById("scannerLiveDot");
const btnToggleCamera = document.getElementById("btnToggleCamera");
const btnToggleCameraLabel = document.getElementById("btnToggleCameraLabel");
const btnSwitchCamera = document.getElementById("btnSwitchCamera");
const cameraPausedBox = document.getElementById("cameraPausedBox");
const btnResumePausedCamera = document.getElementById("btnResumePausedCamera");
const cameraErrorBox = document.getElementById("cameraErrorBox");
const cameraErrorTitle = document.getElementById("cameraErrorTitle");
const cameraErrorMessage = document.getElementById("cameraErrorMessage");
const btnRetryCamera = document.getElementById("btnRetryCamera");

const manualCheckInForm = document.getElementById("manualCheckInForm");
const manualStudentNo = document.getElementById("manualStudentNo");
const btnManualSubmit = document.getElementById("btnManualSubmit");
const manualValidationError = document.getElementById("manualValidationError");
const manualSearchResult = document.getElementById("manualSearchResult");
const manualHint = document.getElementById("manualHint");
const manualWalkInEntry = document.getElementById("manualWalkInEntry");
const manualWalkInForm = document.getElementById("manualWalkInForm");
const manualWalkInStudentNo = document.getElementById("manualWalkInStudentNo");
const manualWalkInError = document.getElementById("manualWalkInError");
const btnManualWalkInSubmit = document.getElementById("btnManualWalkInSubmit");

const btnCompleteEvent = document.getElementById("btnCompleteEvent");
const btnDownloadAttendance = document.getElementById("btnDownloadAttendance");
const scanStatusToast = document.getElementById("scanStatusToast");
const scanStatusToastMessage = document.getElementById("scanStatusToastMessage");
const btnDismissScanStatusToast = document.getElementById("btnDismissScanStatusToast");
const scanEmptyEventsBox = document.getElementById("scanEmptyEventsBox");
const attendanceReadOnlyNotice = document.getElementById("attendanceReadOnlyNotice");

const completeConfirmModalOverlay = document.getElementById("completeConfirmModalOverlay");
const btnCancelCompleteModal = document.getElementById("btnCancelCompleteModal");
const btnConfirmCompleteModal = document.getElementById("btnConfirmCompleteModal");
const confirmModalEventName = document.getElementById("confirmModalEventName");
const confirmModalWarning = document.getElementById("confirmModalWarning");
const confirmModalCheckedIn = document.getElementById("confirmModalCheckedIn");
const confirmModalWalkIns = document.getElementById("confirmModalWalkIns");
const confirmModalAbsent = document.getElementById("confirmModalAbsent");

const walkInConfirmModalOverlay = document.getElementById("walkInConfirmModalOverlay");
const walkInModalHeading = document.getElementById("walkInModalHeading");
const walkInModalDescription = document.getElementById("walkInModalDescription");
const btnCancelWalkInModal = document.getElementById("btnCancelWalkInModal");
const btnConfirmWalkInModal = document.getElementById("btnConfirmWalkInModal");

const manualConfirmModalOverlay = document.getElementById("manualConfirmModalOverlay");
const manualConfirmStudentNo = document.getElementById("manualConfirmStudentNo");
const manualConfirmWalkInNotice = document.getElementById("manualConfirmWalkInNotice");
const btnCancelManualConfirm = document.getElementById("btnCancelManualConfirm");
const btnAcceptManualConfirm = document.getElementById("btnAcceptManualConfirm");

const rosterCountSubtitle = document.getElementById("rosterCountSubtitle");
const rosterTableHead = document.getElementById("rosterTableHead");
const rosterTableBody = document.getElementById("rosterTableBody");
const courseSectionFilter = document.getElementById("courseSectionFilter");

// Application State
let currentEvents = [];
let currentEventId = null;
let currentEventReadOnly = false;
let attendanceVerificationError = "";
const locallyCompletedEventIds = new Set();
const locallyDownloadedEventIds = new Set();
let downloadedStorageOwnerUid = "";
let completedStorageOwnerUid = "";
let organizerUid = "";
let organizerOrganizationCode = "";
let authContextVersion = 0;
let organizerDisplayName = "";
let eventsRefreshTimer = null;
let scanStatusToastTimer = null;
let eventLoadInProgress = false;
let eventLoadPending = false;
let scanPageLoadSignaled = false;
function signalScanPageReady() {
  if (scanPageLoadSignaled) return;
  scanPageLoadSignaled = true;
  window.dispatchEvent(new Event("page-data-ready"));
}
function showEventLoadFailure(error) {
  const details = {
    code: error?.code || "unknown",
    message: error?.message || String(error),
  };
  console.error("[Scan Attendance] Published event load failed:", details, error);
  currentEventId = null;
  currentEventReadOnly = false;
  attendanceVerificationError = "";
  applyAttendanceMode(null);
  if (eventSelect) {
    eventSelect.disabled = false;
    eventSelect.replaceChildren(
      new Option("Could not load events. Please try again.", ""),
      new Option("Retry loading events", "__retry__"),
    );
    eventSelect.value = "";
    eventSelect.onchange = (event) => {
      if (event.target.value === "__retry__") loadEventsList();
    };
  }
  if (btnCompleteEvent) btnCompleteEvent.disabled = true;
  if (btnDownloadAttendance) {
    btnDownloadAttendance.disabled = true;
    btnDownloadAttendance.hidden = true;
  }
  if (scanEmptyEventsBox) {
    scanEmptyEventsBox.hidden = false;
    scanEmptyEventsBox.querySelector("h3")?.replaceChildren(document.createTextNode("Failed to load events"));
    scanEmptyEventsBox.querySelector("p")?.replaceChildren(document.createTextNode("Check your connection and choose retry above."));
  }
  signalScanPageReady();
}

function withTimeout(operation, timeoutMs, message) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([operation, timeout]).finally(() => window.clearTimeout(timeoutId));
}
let activeAttendanceRef = null;
let activeEventAttendanceRef = null;
let activeEventAttendanceV2Ref = null;
let currentAttendanceRows = [];
let currentRegisteredRows = [];
let attendanceRowsRevision = 0;
let currentAbsentRows = [];
let html5QrCodeInstance = null;
let cameraStatus = "uninitialized"; // 'uninitialized' | 'running' | 'paused' | 'stopped'
let currentFacingMode = "environment"; // 'environment' | 'user'

function normalizeEventDate(value) {
  const resolved = value && typeof value.toDate === "function" ? value.toDate() : value;
  if (resolved instanceof Date) {
    if (Number.isNaN(resolved.getTime())) return "";
    return `${resolved.getFullYear()}-${String(resolved.getMonth() + 1).padStart(2, "0")}-${String(resolved.getDate()).padStart(2, "0")}`;
  }
  const text = String(resolved || "").trim();
  const match = /^(\d{4})[-\/]?(\d{2})[-\/]?(\d{2})/.exec(text);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}

function normalizeEventTime(value) {
  const resolved = value && typeof value.toDate === "function" ? value.toDate() : value;
  const date = resolved instanceof Date
    ? resolved
    : typeof resolved === "string" && /^\d{4}-\d{2}-\d{2}T/.test(resolved)
      ? new Date(resolved)
      : null;
  if (date && !Number.isNaN(date.getTime())) {
    return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  return String(resolved || "").trim();
}

function eventIsOwnedByOrganizer(data) {
  const accountOwned = [data.createdBy, data.organizerId, data.organizerUid]
    .some((id) => String(id || "") === String(organizerUid));
  const eventOrganizationCode = normalizeOrganizationCode(
    data.organizationCode || data.orgCode || data.organizationId || data.orgId,
  );
  return accountOwned ||
    Boolean(organizerOrganizationCode) &&
      eventOrganizationCode === organizerOrganizationCode;
}

function normalizeOrganizationCode(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toUpperCase();
}

function isOrganizerRole(value) {
  return ["eventorganizer", "organizer", "eo"].includes(
    String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, ""),
  );
}

async function getOrganizerOrganizationFromProfile(user) {
  if (!db || !user?.uid) throw new Error("Sign in before loading organization events.");
  const reads = await Promise.allSettled([
    getDocCached(getDoc, doc(db, "adminUser", user.uid), user.uid),
    getDocCached(getDoc, doc(db, "users", user.uid), user.uid),
    getDocCached(getDoc, doc(db, "eventOrganizations", user.uid), user.uid),
  ]);
  const profiles = reads.slice(0, 2)
    .filter((result) => result.status === "fulfilled" && result.value.exists())
    .map((result) => result.value.data());
  const organizerProfile = profiles.find((profile) =>
    isOrganizerRole(profile.role || profile.userRole),
  );
  const organizationResult = reads[2];
  const organizationRecord = organizationResult.status === "fulfilled" &&
    organizationResult.value.exists()
    ? organizationResult.value.data()
    : {};
  const hasConflictingRole = profiles.some((profile) =>
    String(profile.role || profile.userRole || "").trim(),
  );

  if (!organizerProfile && (hasConflictingRole || !organizationRecord.organizationCode)) {
    const readError = reads.find((result) => result.status === "rejected")?.reason;
    if (readError) throw readError;
    throw new Error("Your organizer account does not have a verified organization.");
  }

  const profile = organizerProfile || organizationRecord;
  const organizationCode = normalizeOrganizationCode(
    organizationRecord.organizationCode ||
    profile.organizationCode ||
    profile.orgCode ||
    profile.organization ||
    profile.organizationName ||
    profile.orgName,
  );
  if (!organizationCode) {
    throw new Error("Your organizer profile must have an organization assigned.");
  }
  return organizationCode;
}

function eventIsScanReady(data, eventId = "") {
  if (!data || typeof data !== "object") return false;
  restoreLocalCompletedEventIds();
  const resolvedEventId = String(eventId || data.id || "");
  if (resolvedEventId && locallyCompletedEventIds.has(resolvedEventId)) return false;
  const statuses = [
    data.status, data.approvalStatus, data.eventStatus, data.event_status,
    data.publicationStatus, data.publication_status,
  ].map((value) => String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " "));
  if (
    statuses.some((value) =>
      ["cancelled", "canceled", "rejected", "disapproved", "archived", "expired", "deleted", "draft", "pending",
        "submitted", "pending approval", "under review", "in review", "for revision"]
        .includes(value),
    ) ||
    data.cancelled === true ||
    data.canceled === true ||
    data.rejected === true ||
    data.disapproved === true ||
    data.isDeleted === true ||
    data.draft === true ||
    data.isDraft === true ||
    data.archived === true ||
    data.isArchived === true
  ) {
    return false;
  }
  const isReady = statuses.some((status) =>
    ["approved", "published", "ongoing", "in progress", "rescheduled", "completed", "complete", "ended", "finished"].includes(status),
  ) || data.published === true || data.isPublished === true ||
    data.completed === true || data.isCompleted === true || data.ended === true;
  const event = eventId ? { ...data, id: String(eventId) } : data;
  return isReady && !(hasStoredCompletedStatus(event) && isAttendanceDownloaded(event));
}

function restoreLocalCompletedEventIds() {
  if (!organizerUid || completedStorageOwnerUid === organizerUid) return;
  locallyCompletedEventIds.clear();
  completedStorageOwnerUid = organizerUid;
  try {
    const stored = JSON.parse(
      localStorage.getItem(`recovibe_scan_attendance_completed_${organizerUid}`) || "[]",
    );
    if (Array.isArray(stored)) {
      stored.forEach((eventId) => {
        if (typeof eventId === "string" && eventId) locallyCompletedEventIds.add(eventId);
      });
    }
  } catch (error) {
    console.warn("[Scan Attendance] Could not restore completed event state:", error);
  }
}

function rememberLocallyCompletedEvent(eventId) {
  const id = String(eventId || "");
  if (!id) return;
  restoreLocalCompletedEventIds();
  locallyCompletedEventIds.add(id);
  try {
    localStorage.setItem(
      `recovibe_scan_attendance_completed_${organizerUid}`,
      JSON.stringify([...locallyCompletedEventIds]),
    );
  } catch (error) {
    console.error("[Scan Attendance] Could not persist local event completion:", {
      eventId: id,
    }, error);
  }
}

function hasStoredCompletedStatus(event) {
  return String(event?.storedStatus ?? event?.status ?? "").trim().toLowerCase() === "completed";
}

function restoreLocalDownloadedEventIds() {
  if (!organizerUid || downloadedStorageOwnerUid === organizerUid) return;
  locallyDownloadedEventIds.clear();
  downloadedStorageOwnerUid = organizerUid;
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(`recovibe_scan_attendance_downloaded_${organizerUid}`) || "[]",
    );
    if (Array.isArray(stored)) {
      stored.forEach((eventId) => {
        if (typeof eventId === "string" && eventId) locallyDownloadedEventIds.add(eventId);
      });
    }
  } catch (error) {
    console.warn("[Scan Attendance] Could not restore downloaded attendance state:", error);
  }
}

function isAttendanceDownloaded(event) {
  restoreLocalDownloadedEventIds();
  return event?.attendanceDownloaded === true ||
    locallyDownloadedEventIds.has(String(event?.id || ""));
}

function rememberAttendanceDownloaded(eventId) {
  const id = String(eventId || "");
  if (!id) return;
  restoreLocalDownloadedEventIds();
  locallyDownloadedEventIds.add(id);
  try {
    sessionStorage.setItem(
      `recovibe_scan_attendance_downloaded_${organizerUid}`,
      JSON.stringify([...locallyDownloadedEventIds]),
    );
  } catch (error) {
    console.warn("[Scan Attendance] Could not persist downloaded attendance state locally:", {
      eventId: id,
    }, error);
  }
}

function eventIsManuallyCompleted(event) {
  if (!event || typeof event !== "object") return false;
  const statuses = [
    event.status, event.approvalStatus, event.eventStatus, event.event_status,
    event.publicationStatus, event.publication_status,
  ].map((value) => String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " "));
  return locallyCompletedEventIds.has(String(event.id || "")) ||
    statuses.some((status) => ["completed", "complete"].includes(status)) ||
    event.completed === true || event.isCompleted === true;
}

function eventHasEnded(event) {
  if (!event || typeof event !== "object") return false;
  try {
    const schedule = event.schedule && typeof event.schedule === "object" ? event.schedule : {};
    const directEnd = event.endAt || event.endsAt || event.endDateTime ||
      schedule.endAt || schedule.endDateTime || schedule.end;
    const timeOnlyEnd = typeof directEnd === "string" &&
      /^\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*$/i.test(directEnd);
    const boundaryEvent = timeOnlyEnd
      ? {
        ...event,
        endTime: event.endTime || event.timeEnd || schedule.endTime || schedule.timeEnd || directEnd,
        endAt: null,
        endsAt: null,
        endDateTime: null,
        schedule: { ...schedule, endAt: null, endDateTime: null, end: null },
      }
      : event;
    const endAt = eventBoundaryMillis(boundaryEvent, true);
    return endAt !== null && Date.now() >= endAt;
  } catch (error) {
    console.warn("[Scan Attendance] Could not determine event end time:", {
      eventId: event?.id || "unknown",
    }, error);
    return false;
  }
}

function eventIsReadOnly(event) {
  const statuses = [
    event?.status, event?.approvalStatus, event?.eventStatus, event?.event_status,
    event?.publicationStatus, event?.publication_status,
  ].map((value) => String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " "));
  return eventIsManuallyCompleted(event) ||
    statuses.some((status) => ["ended", "finished"].includes(status)) ||
    event?.ended === true ||
    eventHasEnded(event);
}

function attendanceEventBoundaryMillis(event, isEnd = false) {
  const schedule = event?.schedule && typeof event.schedule === "object"
    ? event.schedule
    : {};
  const boundaryKeys = isEnd
    ? ["endAt", "endsAt", "endDateTime", "end"]
    : ["startAt", "startsAt", "startDateTime", "start"];
  const timeOnly = (value) => typeof value === "string" &&
    /^\s*\d{1,2}(?::\d{2})?(?::\d{2})?\s*(?:am|pm)?\s*$/i.test(value);
  const normalizedEvent = { ...event };
  const normalizedSchedule = { ...schedule };
  if (isEnd) {
    normalizedEvent.endAt = event.attendanceEndBoundary || event.endAt;
  } else {
    normalizedEvent.startAt = event.attendanceStartBoundary || event.startAt;
  }
  const timeValue = boundaryKeys
    .map((key) => normalizedEvent[key] || normalizedSchedule[key])
    .find(timeOnly);
  if (timeValue) {
    const timeKey = isEnd ? "endTime" : "startTime";
    normalizedEvent[timeKey] = normalizedEvent[timeKey] || timeValue;
  }
  boundaryKeys.forEach((key) => {
    if (timeOnly(normalizedEvent[key])) normalizedEvent[key] = null;
    if (timeOnly(normalizedSchedule[key])) normalizedSchedule[key] = null;
  });
  normalizedEvent.schedule = normalizedSchedule;
  return eventBoundaryMillis(normalizedEvent, isEnd);
}

function getAttendanceScanBlockReason(event, now = Date.now()) {
  try {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return "This event is no longer open for attendance scanning.";
    }
    if (eventIsManuallyCompleted(event)) {
      return "This event is no longer open for attendance scanning.";
    }

    const hasStoredStatus = Object.prototype.hasOwnProperty.call(event, "storedStatus");
    const statuses = [
      event.storedStatus,
      ...(hasStoredStatus ? [] : [event.status]),
      event.approvalStatus,
      event.approval_status,
      event.eventStatus,
      event.event_status,
      event.adminStatus,
      event.admin_status,
      event.publicationStatus,
      event.publication_status,
      event.moderationStatus,
      event.reviewStatus,
      event.submissionStatus,
    ].map((value) =>
      String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " "),
    ).filter(Boolean);
    const closureStatuses = [
      ...statuses,
      ...(hasStoredStatus ? [event.status] : []),
    ].map((value) =>
      String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " "),
    ).filter(Boolean);
    const closedStatuses = [
      "cancelled",
      "canceled",
      "rejected",
      "disapproved",
      "archived",
      "expired",
      "deleted",
      "draft",
      "pending",
      "submitted",
      "pending approval",
      "pending review",
      "under review",
      "in review",
      "for revision",
      "revision",
      "needs revision",
      "revision requested",
      "changes requested",
      "awaiting approval",
      "awaiting review",
      "awaiting publication",
      "approval pending",
      "approved pending publish",
      "approved pending publication",
      "ready to publish",
      "ready for publication",
      "completed",
      "complete",
      "ended",
      "finished",
    ];
    if (
      closureStatuses.some((status) =>
        closedStatuses.includes(status) || status.startsWith("pending "),
      ) ||
      [
        event.cancelled,
        event.canceled,
        event.isCancelled,
        event.isCanceled,
        event.rejected,
        event.isRejected,
        event.disapproved,
        event.isDeleted,
        event.draft,
        event.isDraft,
        event.archived,
        event.isArchived,
        event.completed,
        event.isCompleted,
        event.ended,
        event.isEnded,
      ].some((value) =>
        value === true || value === 1 ||
        ["true", "yes", "1"].includes(String(value || "").trim().toLowerCase()),
      )
    ) {
      return "This event is no longer open for attendance scanning.";
    }

    const isPublishedOrOngoing = statuses.some((status) =>
      ["published", "ongoing", "in progress"].includes(status),
    ) || [event.published, event.isPublished, event.isLive].some((value) =>
      value === true || value === 1 ||
      ["true", "yes", "1"].includes(String(value || "").trim().toLowerCase()),
    );
    if (!isPublishedOrOngoing) {
      return "This event is no longer open for attendance scanning.";
    }

    const startAt = attendanceEventBoundaryMillis(event);
    if (!Number.isFinite(startAt)) {
      return "The event schedule could not be verified, so attendance scanning is disabled.";
    }
    if (now < startAt) {
      return "Attendance scanning is not open yet. Scanning opens once the event begins.";
    }

    const endAt = attendanceEventBoundaryMillis(event, true);
    if (Number.isFinite(endAt) && now >= endAt) {
      return "This event is no longer open for attendance scanning.";
    }
    return "";
  } catch (error) {
    console.error("[Scan Attendance] Could not verify event scanning eligibility:", {
      eventId: event?.id || "unknown",
      code: error?.code || "unknown",
    }, error);
    return "The event status and schedule could not be verified, so attendance scanning is disabled.";
  }
}

function applyAttendanceMode(event) {
  currentEventReadOnly = Boolean(event && eventIsReadOnly(event));
  const completedInFirestore = Boolean(event && hasStoredCompletedStatus(event));
  const scanBlockReason = event
    ? attendanceVerificationError || getAttendanceScanBlockReason(event)
    : "";
  const scanControlsDisabled = !event ||
    currentEventReadOnly ||
    Boolean(scanBlockReason) ||
    !currentEventId;
  if (
    scanControlsDisabled &&
    ["starting", "running", "paused"].includes(cameraStatus)
  ) {
    void stopCameraScanner();
  }
  [
    walkInToggle,
    btnToggleCamera,
    btnSwitchCamera,
    btnResumePausedCamera,
    btnRetryCamera,
    manualStudentNo,
    manualWalkInStudentNo,
    btnConfirmWalkInModal,
    btnAcceptManualConfirm,
  ].forEach((control) => {
    if (control) control.disabled = scanControlsDisabled;
  });
  if (btnManualSubmit) {
    btnManualSubmit.disabled = scanControlsDisabled ||
      !rtdb || !auth?.currentUser || !manualSelectedStudentUid || manualCheckInInProgress;
  }
  if (btnManualWalkInSubmit) {
    btnManualWalkInSubmit.disabled = scanControlsDisabled ||
      !isWalkInAllowed || !rtdb || !auth?.currentUser;
  }
  if (btnCompleteEvent) {
    btnCompleteEvent.hidden = !event || completedInFirestore;
    btnCompleteEvent.disabled = completedInFirestore || !currentEventId;
  }
  if (btnDownloadAttendance) {
    btnDownloadAttendance.hidden = !event;
    btnDownloadAttendance.disabled = !event || !currentEventId;
  }
  if (btnWalkInConfirm) btnWalkInConfirm.disabled = scanControlsDisabled;
  if (attendanceReadOnlyNotice) {
    attendanceReadOnlyNotice.hidden = !currentEventReadOnly && !scanBlockReason;
    if (scanBlockReason) {
      attendanceReadOnlyNotice.textContent = scanBlockReason;
    } else if (currentEventReadOnly) {
      attendanceReadOnlyNotice.textContent =
        "This event has ended or was completed. Check-ins are disabled, but you can still review and export its attendance roster.";
    }
  }
  if (manualSearchResult) {
    manualSearchResult.querySelectorAll("button[data-manual-student-uid]").forEach((button) => {
      button.disabled = scanControlsDisabled ||
        button.dataset.checkedIn === "true" ||
        manualCheckInInProgress;
    });
  }
}

function normalizeAttendanceEvent(id, data) {
  const schedule = data.schedule && typeof data.schedule === "object" ? data.schedule : {};
  const rawStart =
    data.startAt || data.startsAt || data.startDateTime || data.startTime || data.timeStart ||
    schedule.startAt || schedule.startDateTime || schedule.timeStart ||
    schedule.startTime || schedule.start || data.time || "";
  const rawEnd =
    data.endAt || data.endsAt || data.endDateTime || data.endTime || data.timeEnd ||
    schedule.endAt || schedule.endDateTime || schedule.timeEnd ||
    schedule.endTime || schedule.end || "";
  const startDate = normalizeEventDate(
    data.eventDate || data.dateISO || data.date || data.dateStart || data.eventStartDate ||
    schedule.date || schedule.startDate || rawStart,
  );
  const endDate = normalizeEventDate(
    data.endDate || data.endDateISO || data.dateEnd || data.dateEndISO ||
    data.eventEndDate || schedule.endDate || schedule.dateEnd || startDate,
  );
  const timeRange = String(rawStart).match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  const status = String(data.status || "").trim().toLowerCase();

  return {
    ...data,
    id: String(id),
    name: data.eventName || data.title || data.name || "Untitled event",
    attendanceStartBoundary: rawStart,
    attendanceEndBoundary: rawEnd,
    dateISO: startDate,
    dateEndISO: endDate || startDate,
    startAt: normalizeEventTime(timeRange ? timeRange[1] : rawStart),
    endAt: normalizeEventTime(timeRange ? timeRange[2] : rawEnd),
    venue: data.venue || data.location || data.venueOther || "—",
    status: ["completed", "complete"].includes(status)
      ? "completed"
      : ["ended", "finished"].includes(status) ? status : "published",
    storedStatus: status,
    allowWalkIn: Boolean(data.allowWalkIn),
  };
}

let lastScannedText = "";
let lastScannedTime = 0;
let isScanThrottled = false;
let isWalkInAllowed = false;
let pendingWalkInToken = null;
let pendingWalkInState = null;
let manualCheckInInProgress = false;
let manualSearchTimer = null;
let manualSearchRequestId = 0;
let manualSearchMatches = [];
let manualSearchTerm = "";
let manualSearchEventId = null;
let manualSelectedStudentUid = "";
const manualRegistrationCache = new Map();
const manualProfileSearchCache = new Map();
const studentProfileCache = new Map();
const courseSectionCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

// Initialize Date & Profile
if (false) (() => {
  if (organizerTodayDate) {
    organizerTodayDate.textContent = new Date().toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  }

  try {
    const orgProfile = JSON.parse(localStorage.getItem("recovibeOrganizerProfile") || "{}");
    const name = orgProfile.fullName || orgProfile.name ||
      [orgProfile.firstName, orgProfile.middleName, orgProfile.lastName].filter(Boolean).join(" ") || "Event Organizer";
    const isTeacher = false;
    /*
    const orgName = `${orgProfile.organization || "PUP Biñan"} account`;
    */
    const legacyOrgName = isTeacher
      ? (teacherProfile.department || teacherProfile.role || "Faculty")
      : `${orgProfile.organization || "PUP Biñan"} organizer`;
    if (organizerName) organizerName.textContent = name;
    if (organizerRole) organizerRole.textContent = "";
    if (organizerAvatar) {
      const initials = name.split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join("").toUpperCase() || "EO";
      organizerAvatar.textContent = initials;
    }

    // Adapt sidebar links for Teacher session
    if (isTeacher) {
      const navLinks = document.querySelectorAll(".organizer-sidebar .nav-item");
      navLinks.forEach((link) => {
        const text = link.querySelector(".nav-label")?.textContent?.trim();
        if (text === "Dashboard") link.href = "../UserTeacher/TeacherDashBoard.html";
        else if (text === "All Events") link.href = "../UserTeacher/TeacherAllEvent.html";
        else if (text === "Calendar") link.href = "../UserTeacher/TeacherCalendar.html";
        else if (text === "Create Event") link.href = "../UserTeacher/TeacherCreate.html";
        else if (text === "My Events") {
          link.href = "../UserTeacher/TeacherMyEvent.html";
          link.classList.add("is-active");
        }
        else if (text === "Notifications") link.href = "../UserTeacher/TeacherNotification.html";
        else if (text === "Profile") link.href = "../UserTeacher/TeacherProfile.html";
        else if (text === "Scan Attendance" || text === "Activity Summary") {
          link.style.display = "none";
        }
      });
      if (organizerLogout) organizerLogout.href = "../UserTeacher/TeacherLogin.html";
      const emptyBtn = scanEmptyEventsBox?.querySelector("a");
      if (emptyBtn) emptyBtn.href = "../UserTeacher/TeacherMyEvent.html";
    }
    const orgName = `${orgProfile.organization || "PUP BiÃ±an"} account · ${orgProfile.accountNumber || orgProfile.accountNo || orgProfile.organizerNumber || orgProfile.organizerNo || "EO"}`;
    if (organizerName) organizerName.textContent = name;
    if (organizerRole) organizerRole.textContent = orgName;
    if (organizerAvatar) {
      const initials = name.split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join("").toUpperCase() || "EO";
      organizerAvatar.textContent = initials;
    }
  } catch (err) {
    console.warn("Could not read profile:", err);
  }
})();

function renderOrganizerProfile() {
  let profile = {};
  try {
    profile = JSON.parse(localStorage.getItem("recovibeOrganizerProfile") || "{}");
  } catch (registrationError) {
    console.warn("[Scan Attendance] Registration lookup failed:", registrationError);
  }
  organizerDisplayName = profile.fullName || profile.name ||
    [profile.firstName, profile.middleName, profile.lastName].filter(Boolean).join(" ") ||
    auth?.currentUser?.displayName || auth?.currentUser?.email || "Event Organizer";
  if (organizerName) organizerName.textContent = organizerDisplayName;
  if (organizerRole) organizerRole.textContent = `${profile.organization || ""} organizer`.trim();
  if (organizerAvatar) {
    organizerAvatar.textContent = organizerDisplayName
      .split(/\s+/).filter(Boolean).map((part) => part[0]).slice(0, 2).join("").toUpperCase() || "EO";
  }
}

// Task 1: Auth & Role Guard (event organizers only)
withTimeout(authReady, 15000, "Timed out waiting for authentication to initialize.")
  .then(() => onAuthStateChanged(auth, async (user) => {
  const authRequestId = ++authContextVersion;
  if (!user) {
    organizerUid = "";
    organizerOrganizationCode = "";
    window.location.replace("EventOrganizerLogin.html");
    return;
  }

  organizerUid = user.uid;
  organizerOrganizationCode = "";
  try {
    organizerOrganizationCode = await withTimeout(
      getOrganizerOrganizationFromProfile(user),
      15000,
      "Timed out verifying your organization.",
    );
    if (authRequestId !== authContextVersion) return;
  } catch (verificationError) {
    if (authRequestId !== authContextVersion) return;
    await stopCameraScanner();
    if (activeAttendanceRef) off(activeAttendanceRef);
    if (activeEventAttendanceRef) off(activeEventAttendanceRef);
    if (activeEventAttendanceV2Ref) off(activeEventAttendanceV2Ref);
    activeAttendanceRef = null;
    activeEventAttendanceRef = null;
    activeEventAttendanceV2Ref = null;
    currentEvents = [];
    currentEventId = null;
    currentAttendanceRows = [];
    currentRegisteredRows = [];
    currentAbsentRows = [];
    attendanceRowsRevision += 1;
    if (courseSectionFilter) courseSectionFilter.value = "all";
    updateCourseSectionFilterOptions();
    [
      btnCompleteEvent,
      btnDownloadAttendance,
      walkInToggle,
      btnToggleCamera,
      btnSwitchCamera,
      btnManualSubmit,
      manualStudentNo,
    ].forEach((control) => {
      if (control) control.disabled = true;
    });
    if (metaDateTime) metaDateTime.textContent = "—";
    if (metaVenue) metaVenue.textContent = "—";
    if (metaCount) metaCount.textContent = "0 checked in";
    updateRosterDisplay();
    showEventLoadFailure(verificationError);
    return;
  }

  if (authRequestId !== authContextVersion) return;
  renderOrganizerProfile();

  initApp().catch((error) => {
    showEventLoadFailure(error);
  });
})).catch((error) => {
  showEventLoadFailure(error);
});

if (organizerLogout) {
  organizerLogout.addEventListener("click", async (e) => {
    e.preventDefault();
    cleanupCamera();
    try {
      if (auth) await signOut(auth);
    } catch (error) {
      console.error("Could not sign out organizer:", error);
      showScanStatusToast("Could not sign out. Your session is still active; please try again.", "error");
      return;
    }
    for (const storage of [localStorage, sessionStorage]) {
      storage.removeItem("recovibeOrganizerId");
      storage.removeItem("recovibeOrganizerProfile");
      storage.removeItem("recovibeCurrentOrganizer");
      storage.removeItem("recovibeTeacherId");
      storage.removeItem("recovibeOrganizer");
    }
    window.location.replace(buildLogoutRedirectUrl("EventOrganizerLogin.html"));
  });
}

// Audio Feedback (Web Audio API)
function playSuccessChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12); // A5

    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch (e) {
    console.warn("Web audio chime error:", e);
  }
}

function playWarningBuzz() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "triangle";
    osc.frequency.setValueAtTime(320, ctx.currentTime);
    osc.frequency.setValueAtTime(260, ctx.currentTime + 0.15);

    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch (e) {
    console.warn("Web audio buzz error:", e);
  }
}

function playErrorTone() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(180, ctx.currentTime);
    osc.frequency.setValueAtTime(140, ctx.currentTime + 0.15);

    gain.gain.setValueAtTime(0.35, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.4);
  } catch (e) {
    console.warn("Web audio error tone:", e);
  }
}

function triggerVibration(pattern) {
  try {
    if (navigator.vibrate) {
      navigator.vibrate(pattern);
    }
  } catch {}
}

function dismissScanStatusToast() {
  if (scanStatusToastTimer !== null) {
    window.clearTimeout(scanStatusToastTimer);
    scanStatusToastTimer = null;
  }
  if (scanStatusToast) scanStatusToast.hidden = true;
}

function showScanStatusToast(message, type = "info") {
  if (!scanStatusToast || !scanStatusToastMessage) return;

  const toastType = ["success", "warning", "error"].includes(type) ? type : "info";
  dismissScanStatusToast();
  scanStatusToast.className = `scan-status-toast is-${toastType}`;
  scanStatusToastMessage.textContent = String(message);
  scanStatusToast.hidden = false;
  scanStatusToastTimer = window.setTimeout(dismissScanStatusToast, 6500);
}

if (btnDismissScanStatusToast) {
  btnDismissScanStatusToast.addEventListener("click", dismissScanStatusToast);
}

// Task 4: Arm's-length Result Banner
function showResultBanner({ type, title, name, meta, note, allowWalkInAction, token }) {
  if (!scanResultBanner) return;

  scanResultBanner.hidden = false;
  scanResultBanner.className = `scan-result-banner banner-${type}`;

  if (bannerStatusTitle) bannerStatusTitle.textContent = title;
  if (bannerStudentName) {
    bannerStudentName.textContent = name;
    bannerStudentName.hidden = !name;
  }
  if (bannerStudentMeta) {
    bannerStudentMeta.textContent = meta;
    bannerStudentMeta.hidden = !meta;
  }
  if (bannerExtraNote) {
    if (note) {
      bannerExtraNote.textContent = note;
      bannerExtraNote.hidden = false;
    } else {
      bannerExtraNote.hidden = true;
    }
  }

  // Icons based on state
  let iconSvg = "";
  if (type === "ok") {
    iconSvg = `
      <svg viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
        <polyline points="22 4 12 14.01 9 11.01"/>
      </svg>
    `;
    playSuccessChime();
    triggerVibration([80]);
  } else if (type === "already") {
    iconSvg = `
      <svg viewBox="0 0 24 24" fill="none" stroke="#b45309" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/>
        <polyline points="12 6 12 12 14 14"/>
      </svg>
    `;
  } else if (type === "not-registered") {
    iconSvg = `
      <svg viewBox="0 0 24 24" fill="none" stroke="#b45309" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/>
        <line x1="12" y1="8" x2="12" y2="12"/>
        <line x1="12" y1="16" x2="12.01" y2="16"/>
      </svg>
    `;
  } else {
    // replaced or error
    iconSvg = `
      <svg viewBox="0 0 24 24" fill="none" stroke="#b91c1c" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10"/>
        <line x1="15" y1="9" x2="9" y2="15"/>
        <line x1="9" y1="9" x2="15" y2="15"/>
      </svg>
    `;
  }
  if (bannerIconCol) bannerIconCol.innerHTML = iconSvg;

  // Walk-in action button for "not_registered"
  if (allowWalkInAction && token) {
    pendingWalkInToken = token;
    if (bannerActions) bannerActions.hidden = false;
  } else {
    pendingWalkInToken = null;
    if (bannerActions) bannerActions.hidden = true;
  }
}

function dismissBanner() {
  if (scanResultBanner) {
    scanResultBanner.hidden = true;
  }
  pendingWalkInToken = null;
}

if (btnDismissBanner) {
  btnDismissBanner.addEventListener("click", dismissBanner);
}

if (btnWalkInConfirm) {
  btnWalkInConfirm.addEventListener("click", async () => {
    const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
    const blockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(selectedEvent);
    if (!pendingWalkInToken || !currentEventId || !selectedEvent || blockReason) {
      if (blockReason) showScanStatusToast(blockReason, "warning");
      applyAttendanceMode(selectedEvent || null);
      return;
    }
    const tokenToProcess = pendingWalkInToken;
    const confirmed = window.confirm("Are you sure you want to check in this student as a walk-in attendee?");
    if (!confirmed) return;
    dismissBanner();
    await processAttendance({
      eventId: currentEventId,
      token: tokenToProcess,
      allowWalkIn: true,
    });
  });
}


// Task 2: Event Selector & Default to Today / Next Upcoming
async function loadEventsList() {
  if (eventLoadInProgress) {
    eventLoadPending = true;
    return;
  }
  eventLoadInProgress = true;
  const loadContextVersion = authContextVersion;
  const loadOrganizerUid = organizerUid;
  const previouslySelectedEventId = currentEventId;
  let loadOrganizationCode = "";
  const isCurrentLoad = () =>
    loadContextVersion === authContextVersion && loadOrganizerUid === organizerUid;
  console.log("[Scan Attendance] Starting attendance event load", { organizerUid });
  if (eventSelect) eventSelect.replaceChildren();

  try {
    if (!isFirebaseConfigured || !db || !organizerUid) {
      throw new Error("Firestore is not configured.");
    }
    loadOrganizationCode = await withTimeout(
      getOrganizerOrganizationFromProfile(auth.currentUser),
      15000,
      "Timed out verifying your organization.",
    );
    if (!isCurrentLoad()) return;
    organizerOrganizationCode = loadOrganizationCode;
    const eventsMap = new Map();
    const organizerEventsQuery = query(
      collection(db, "events"),
      where("organizationCode", "==", loadOrganizationCode),
    );
    const eventSnapshot = await withTimeout(
      getDocsCached(
        getDocs,
        organizerEventsQuery,
        `scan-events:${loadOrganizationCode}`,
        loadOrganizerUid,
      ),
      15000,
      "Timed out loading your events.",
    );
    if (!isCurrentLoad() || loadOrganizationCode !== organizerOrganizationCode) return;
    eventSnapshot.docs.forEach((eventDocument) => {
      const data = eventDocument.data();
      const eventOrganizationCode = String(data.organizationCode || "")
        .trim()
        .replace(/\s+/g, " ")
        .toUpperCase();
      if (
        eventOrganizationCode === loadOrganizationCode &&
        eventIsOwnedByOrganizer(data)
      ) {
        if (eventIsScanReady(data, eventDocument.id)) {
          try {
            const event = normalizeAttendanceEvent(eventDocument.id, data);
            if (locallyCompletedEventIds.has(event.id)) event.status = "completed";
            eventsMap.set(event.id, event);
          } catch (error) {
            console.warn("[Scan Attendance] Skipping event with malformed schedule data:", {
              eventId: eventDocument.id,
            }, error);
          }
        }
      }
    });
    currentEvents = [...eventsMap.values()];
    if (
      previouslySelectedEventId &&
      !eventsMap.has(String(previouslySelectedEventId))
    ) {
      showScanStatusToast(
        "This event is no longer open for attendance scanning.",
        "warning",
      );
    }
    console.log("[Scan Attendance] Attendance events found:", currentEvents.length);
    await populateEventDropdown();
  } catch (error) {
    if (!isCurrentLoad()) return;
    currentEvents = [];
    showEventLoadFailure(error);
  } finally {
    eventLoadInProgress = false;
    if (eventLoadPending) {
      eventLoadPending = false;
      loadEventsList();
    } else signalScanPageReady();
  }
  return;

  /* Legacy unfiltered event loader retained below only as page-local history. */
  /*
  const eventsMap = new Map();

  // Start the realtime load without blocking the Firestore event list.
  const realtimeEventsPromise = (async () => {
    if (!rtdb) return;
    try {
      const snap = await get(ref(rtdb, "events"));
      const rtdbEvents = snap.val();
      if (rtdbEvents && typeof rtdbEvents === "object") {
        Object.entries(rtdbEvents).forEach(([id, val]) => {
          if (val && typeof val === "object") {
            const status = String(val.status || "published").trim().toLowerCase();
            if (status === "published" || status === "completed") {
              eventsMap.set(String(id), {
                id: String(id),
                name: val.name || val.title || `Event #${id}`,
                startAt: val.startAt || val.dateISO || val.date || "",
                endAt: val.endAt || "",
                venue: val.venue || val.location || "PUP Biñan Campus",
                dateISO: val.dateISO || (val.startAt ? String(val.startAt).slice(0, 10) : ""),
                status: status,
                completedAt: val.completedAt || null,
                allowWalkIn: Boolean(val.allowWalkIn),
              });
            }
          }
        });
      }
    } catch (e) {
      console.warn("RTDB events fetch notice:", e);
    }
  })();

  // Load Firestore events and tolerate an unavailable query without discarding
  // results from the other queries.
  if (db) {
    const eventsRef = collection(db, "events");
    const eventRequests = [
      getDocs(query(eventsRef, where("status", "in", ["published", "completed"]))),
      getDocs(query(eventsRef, where("published", "==", true))),
      getDocs(query(eventsRef, where("isPublished", "==", true))),
    ];
    if (requestedEventId) {
      eventRequests.push(getDoc(doc(db, "events", requestedEventId)));
    }

    const eventResults = await Promise.allSettled(eventRequests);
    const eventDocuments = new Map();
    eventResults.forEach((result, index) => {
      if (result.status === "rejected") {
        console.warn("Firestore attendance event query notice:", result.reason);
        return;
      }

      const resultValue = result.value;
      if (Array.isArray(resultValue.docs)) {
        resultValue.docs.forEach((document) => {
          eventDocuments.set(document.id, document);
        });
      } else if (index === eventRequests.length - 1 && resultValue.exists()) {
        eventDocuments.set(resultValue.id, resultValue);
      }
    });

    eventDocuments.forEach((document) => {
      const data = document.data();
      const id = document.id;
      let status = String(data.status || "").trim().toLowerCase();
      if (!["published", "completed"].includes(status) &&
          (data.published === true || data.isPublished === true)) {
        status = "published";
      }
      if (status === "published" || status === "completed") {
        eventsMap.set(String(id), {
          id: String(id),
          name: data.eventName || data.title || `Event #${id}`,
          startAt: data.startTime || data.dateISO || data.eventDate || "",
          endAt: data.endTime || "",
          venue: data.venue || data.location || "PUP Biñan Campus",
          dateISO: data.eventDate || data.dateISO || "",
          status: status,
          completedAt: data.completedAt || null,
          allowWalkIn: Boolean(data.allowWalkIn),
        });
      }
    });
  }

  // Load local events before rendering so Firestore results can be supplemented.
  ["recovibeOrganizerEvents", "recovibeTeacherEvents", "recovibeEvents"].forEach((storageKey) => {
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) || "[]");
      if (Array.isArray(stored)) {
        stored.forEach((ev) => {
          const id = String(ev.id || ev.eventId);
          const rawStatus = String(ev.status || "published").toLowerCase();
          const isEligible = ["published", "approved", "completed"].includes(rawStatus);
          const normStatus = rawStatus === "completed" ? "completed" : "published";
          if (id && !eventsMap.has(id) && isEligible) {
            eventsMap.set(id, {
              id,
              name: ev.title || ev.eventName || `Event #${id}`,
              startAt: ev.time || ev.startTime || "",
              endAt: ev.endTime || "",
              venue: ev.venue || ev.location || "PUP Biñan Campus",
              dateISO: ev.dateISO || ev.date || "",
              status: normStatus,
              completedAt: ev.completedAt || null,
              allowWalkIn: Boolean(ev.allowWalkIn),
            });
          }
        });
      }
    } catch {}
  });

  if (requestedEventContext.id && !eventsMap.has(requestedEventContext.id) && requestedEventContext.name) {
    eventsMap.set(requestedEventContext.id, requestedEventContext);
  }

  currentEvents = Array.from(eventsMap.values());
  populateEventDropdown();

  await realtimeEventsPromise;
  currentEvents = Array.from(eventsMap.values());
  populateEventDropdown();
  */
}

async function populateEventDropdown() {
  const scanEventCard = document.querySelector(".scan-event-card");
  const scanLayoutGrid = document.querySelector(".scan-layout-grid");
  const scanRosterSection = document.querySelector(".scan-attendance-list-section");

  if (eventSelect) {
    eventSelect.onchange = (event) => {
      showEventDetails(event.target.value).catch((error) => {
        showEventLoadFailure(error);
      });
    };
  }

  const setAttendanceControlsDisabled = (disabled) => {
    [btnCompleteEvent, walkInToggle, btnToggleCamera, btnSwitchCamera,
      btnResumePausedCamera, btnRetryCamera, btnManualSubmit, manualStudentNo, manualWalkInStudentNo,
      btnManualWalkInSubmit, btnDownloadAttendance].forEach((control) => {
      if (control) control.disabled = disabled;
    });
  };

  if (currentEvents.length === 0) {
    currentEventId = null;
    currentEventReadOnly = false;
    attendanceVerificationError = "";
    stopCameraScanner();
    [activeAttendanceRef, activeEventAttendanceRef, activeEventAttendanceV2Ref].forEach((attendanceRef) => {
      if (attendanceRef) off(attendanceRef);
    });
    activeAttendanceRef = null;
    activeEventAttendanceRef = null;
    activeEventAttendanceV2Ref = null;
    setAttendanceControlsDisabled(true);
    applyAttendanceMode(null);
    if (attendanceReadOnlyNotice) attendanceReadOnlyNotice.hidden = true;
    if (eventSelect) {
      eventSelect.disabled = false;
      eventSelect.replaceChildren(new Option("No events available", ""));
    }
    if (metaDateTime) metaDateTime.textContent = "—";
    if (metaVenue) metaVenue.textContent = "—";
    if (metaCount) metaCount.textContent = "0 checked in";
    currentAttendanceRows = [];
    currentRegisteredRows = [];
    currentAbsentRows = [];
    attendanceRowsRevision += 1;
    if (courseSectionFilter) courseSectionFilter.value = "all";
    updateCourseSectionFilterOptions();
    updateRosterDisplay();
    if (scanEmptyEventsBox) scanEmptyEventsBox.hidden = false;
    if (scanEmptyEventsBox.querySelector("h3")) scanEmptyEventsBox.querySelector("h3").textContent = "No events are available for attendance";
    if (scanEmptyEventsBox.querySelector("p")) scanEmptyEventsBox.querySelector("p").textContent = "Published events will appear here when they are ready. Finished events remain available for roster review and export.";
    if (scanEventCard) scanEventCard.style.display = "";
    if (scanLayoutGrid) scanLayoutGrid.style.display = "";
    if (scanRosterSection) scanRosterSection.style.display = "";
    return;
  }

  if (scanEmptyEventsBox) scanEmptyEventsBox.hidden = true;
  if (scanEventCard) scanEventCard.style.display = "";
  if (scanLayoutGrid) scanLayoutGrid.style.display = "";
  if (scanRosterSection) scanRosterSection.style.display = "";
  setAttendanceControlsDisabled(true);
  if (btnManualSubmit) btnManualSubmit.disabled = true;

  if (!eventSelect) return;
  eventSelect.replaceChildren(new Option("Select an event", ""));
  currentEvents.forEach((event) => {
    const option = document.createElement("option");
    option.value = event.id;
    option.textContent = event.name;
    eventSelect.appendChild(option);
  });
  let bestMatchEvent = null;

  if (!bestMatchEvent && currentEventId) {
    bestMatchEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
  }

  const nowForSelection = new Date();
  const todayStr = `${nowForSelection.getFullYear()}-${String(nowForSelection.getMonth() + 1).padStart(2, "0")}-${String(nowForSelection.getDate()).padStart(2, "0")}`;

  // 1. Look for event happening today
  if (!bestMatchEvent) {
    bestMatchEvent = currentEvents.find((e) => e.dateISO === todayStr && e.status === "published");
  }

  // 2. Otherwise find next upcoming published event
  if (!bestMatchEvent) {
    const upcoming = currentEvents
      .filter((e) => e.dateISO && e.dateISO >= todayStr && e.status === "published")
      .sort((a, b) => a.dateISO.localeCompare(b.dateISO));
    if (upcoming.length > 0) bestMatchEvent = upcoming[0];
  }

  // 3. Fallback to any published or first event
  if (!bestMatchEvent) {
    bestMatchEvent = currentEvents.find((e) => e.status === "published") || currentEvents[0];
  }

  if (bestMatchEvent) {
    eventSelect.value = bestMatchEvent.id;
    if (String(currentEventId) !== String(bestMatchEvent.id)) {
      await showEventDetails(bestMatchEvent.id);
    } else {
      applyAttendanceMode(bestMatchEvent);
    }
  }
}

async function showEventDetails(eventId) {
  if (!eventId) return;
  attendanceVerificationError = "";
  currentEventId = null;
  applyAttendanceMode(null);
  clearManualSearch(true);
  console.log("[Scan Attendance] Loading event details:", eventId);
  await stopCameraScanner();
  dismissBanner();
  const eventSnapshot = await withTimeout(
    getDocCached(
      getDoc,
      doc(db, "events", String(eventId)),
      auth?.currentUser?.uid,
    ),
    15000,
    "Timed out loading the selected event.",
  );
  if (!eventSnapshot.exists()) {
    throw Object.assign(new Error("The selected event no longer exists."), { code: "not-found" });
  }

  const eventData = eventSnapshot.data();
  const eventOrganizationCode = String(eventData.organizationCode || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
  if (
    !eventIsOwnedByOrganizer(eventData) ||
    !eventIsScanReady(eventData, eventSnapshot.id) ||
    eventOrganizationCode !== organizerOrganizationCode
  ) {
    throw Object.assign(new Error("This event is not available for attendance."), { code: "permission-denied" });
  }
  const ev = normalizeAttendanceEvent(eventSnapshot.id, eventData);
  if (locallyCompletedEventIds.has(ev.id)) ev.status = "completed";
  const existingIndex = currentEvents.findIndex((event) => String(event.id) === String(eventId));
  if (existingIndex >= 0) currentEvents[existingIndex] = ev;
  else currentEvents.push(ev);
  currentEventId = String(eventId);
  attendanceVerificationError = "";
  clearManualSearch(true);
  if (eventSelect) {
    if (
      eventSelect.options.length === 1 &&
      !eventSelect.options[0].value &&
      eventSelect.options[0].textContent.toLowerCase().includes("loading")
    ) {
      eventSelect.replaceChildren(new Option("Select an event", ""));
    }
    let option = Array.from(eventSelect.options).find((item) => item.value === currentEventId);
    if (!option) {
      option = new Option(ev.name, currentEventId);
      eventSelect.appendChild(option);
    } else if (option) {
      option.textContent = ev.name;
    }
    eventSelect.disabled = false;
    eventSelect.value = currentEventId;
  }
  if (scanEmptyEventsBox) scanEmptyEventsBox.hidden = true;
  const scanEventCard = document.querySelector(".scan-event-card");
  const scanLayoutGrid = document.querySelector(".scan-layout-grid");
  const scanRosterSection = document.querySelector(".scan-attendance-list-section");
  if (scanEventCard) scanEventCard.style.display = "";
  if (scanLayoutGrid) scanLayoutGrid.style.display = "";
  if (scanRosterSection) scanRosterSection.style.display = "";
  [btnCompleteEvent, walkInToggle, btnToggleCamera, btnSwitchCamera,
    btnResumePausedCamera, btnRetryCamera, btnManualSubmit, manualStudentNo,
    manualWalkInStudentNo, btnManualWalkInSubmit, btnDownloadAttendance].forEach((control) => {
    if (control) control.disabled = false;
  });
  applyAttendanceMode(ev);
  if (btnManualSubmit) btnManualSubmit.disabled = true;

  const dateFormatted = ev.dateISO || "Date TBA";
  const timeRange = [ev.startAt, ev.endAt].filter(Boolean).join(" - ");
  const timeFormatted = timeRange ? ` · ${timeRange}` : "";
  if (metaDateTime) metaDateTime.textContent = `${dateFormatted}${timeFormatted}`;
  if (metaVenue) metaVenue.textContent = ev.venue || "PUP Biñan Campus";

  if (scanLayoutGrid) scanLayoutGrid.style.display = "";

  // Restore walk-in policy for selected event
  const savedWalkIn = localStorage.getItem(`recovibe_walkin_${eventId}`);
  if (savedWalkIn !== null) {
    applyWalkInState(savedWalkIn === "true");
  } else {
    applyWalkInState(Boolean(ev.allowWalkIn));
  }
  applyAttendanceMode(ev);
  const scanBlockReason = getAttendanceScanBlockReason(ev);
  if (scanBlockReason) showScanStatusToast(scanBlockReason, "warning");

  // Subscribe to real-time attendance for selected event (Task 7 & 8)
  subscribeAttendance(eventId);
}

async function refreshSelectedEventForAttendance(eventId) {
  const selectedEvent = currentEvents.find((event) => String(event.id) === String(eventId));
  if (!eventId || String(eventId) !== String(currentEventId)) return null;
  if (!selectedEvent) {
    attendanceVerificationError = "Please select an event before recording attendance.";
    currentEventId = null;
    applyAttendanceMode(null);
    showScanStatusToast(attendanceVerificationError, "warning");
    await stopCameraScanner();
    return null;
  }

  try {
    if (!db) throw new Error("Firestore is not configured.");
    const snapshot = await withTimeout(
      getDoc(doc(db, "events", String(eventId))),
      15000,
      "Timed out verifying the selected event.",
    );
    if (String(currentEventId) !== String(eventId)) return null;
    if (!snapshot.exists()) {
      throw new Error("This event is no longer available for attendance scanning.");
    }

    const data = snapshot.data();
    const eventOrganizationCode = String(
      data.organizationCode || data.orgCode || data.organizationId || data.orgId || "",
    ).trim().replace(/\s+/g, " ").toUpperCase();
    if (
      !eventIsOwnedByOrganizer(data) ||
      eventOrganizationCode !== organizerOrganizationCode
    ) {
      throw new Error("This event is no longer available for attendance scanning.");
    }

    const latestEvent = normalizeAttendanceEvent(snapshot.id, data);
    if (locallyCompletedEventIds.has(latestEvent.id)) {
      latestEvent.status = "completed";
    }
    const eventIndex = currentEvents.findIndex((event) =>
      String(event.id) === String(latestEvent.id),
    );
    if (eventIndex >= 0) currentEvents[eventIndex] = latestEvent;
    else currentEvents.push(latestEvent);

    attendanceVerificationError = "";
    const blockReason = getAttendanceScanBlockReason(latestEvent);
    applyAttendanceMode(latestEvent);
    if (blockReason) {
      showScanStatusToast(blockReason, "warning");
      await stopCameraScanner();
      return null;
    }
    return latestEvent;
  } catch (error) {
    if (String(currentEventId) !== String(eventId)) return null;
    console.error("[Scan Attendance] Could not verify the selected event before check-in:", {
      eventId: String(eventId),
      code: error?.code || "unknown",
    }, error);
    attendanceVerificationError =
      "Could not verify the event status and schedule. Attendance scanning is disabled.";
    applyAttendanceMode(selectedEvent);
    showScanStatusToast(attendanceVerificationError, "error");
    await stopCameraScanner();
    return null;
  }
}

function mergeAttendanceCourseSection(...sources) {
  try {
    return mergeManualCourseSection(...sources);
  } catch (error) {
    console.warn("[Scan Attendance] Could not merge participant course and section:", {
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    return normalizeManualCourseSection();
  }
}

async function loadAttendanceStudentProfile(uid, ...sources) {
  const identityRecords = sources.flatMap((source) => {
    if (!source || typeof source !== "object") return [];
    return [source, source.student, source.studentProfile, source.profile]
      .filter((record) => record && typeof record === "object");
  });
  const profileIds = [...new Set([
    uid,
    ...identityRecords.flatMap((record) => [
      record.uid,
      record.userId,
      record.studentUid,
    ]),
  ].map((value) => String(value || "").trim()).filter(Boolean))];
  const studentNumbers = [...new Set(identityRecords.flatMap((record) => [
    record.studentNumber,
    record.studentNo,
    record.studentId,
    record.idNumber,
  ]).map((value) => String(value || "").trim().toUpperCase()).filter(Boolean))];
  if ((!profileIds.length && !studentNumbers.length) || !db) return {};

  const cacheKey = [
    ...profileIds.map((value) => `uid:${value}`),
    ...studentNumbers.map((value) => `student:${value}`),
  ].sort().join("|");
  if (studentProfileCache.has(cacheKey)) return studentProfileCache.get(cacheKey);

  const promise = (async () => {
    const directResults = await Promise.allSettled(profileIds.flatMap((profileId) =>
      ["users", "students"].map((collectionName) =>
        getDocCached(
          getDoc,
          doc(db, collectionName, profileId),
          auth?.currentUser?.uid || "",
        ),
      ),
    ));
    const profilesByKey = new Map();
    directResults.forEach((result, index) => {
      if (result.status === "fulfilled" && result.value.exists()) {
        profilesByKey.set(`direct:${index}`, result.value.data() || {});
      }
    });
    let profiles = [...profilesByKey.values()];
    const directCourseSection = mergeAttendanceCourseSection(...profiles);
    if (
      studentNumbers.length &&
      (
        directCourseSection.course === "Unspecified" ||
        directCourseSection.section === "Unspecified"
      )
    ) {
      const lookupErrors = [];
      for (const field of ["studentNumber", "studentId", "studentNo"]) {
        const profileQueries = studentNumbers.flatMap((studentNumber) =>
          ["users", "students"].map((collectionName) => ({
            key: `${collectionName}:${field}:${studentNumber}`,
            request: getDocsCached(
              getDocs,
              query(
                collection(db, collectionName),
                where(field, "==", studentNumber),
              ),
              `attendance-profile:${collectionName}:${field}:${studentNumber}`,
              auth?.currentUser?.uid || "",
            ),
          })),
        );
        const lookupResults = await Promise.allSettled(
          profileQueries.map(({ request }) => request),
        );
        lookupResults.forEach((result, index) => {
          if (result.status === "rejected") {
            lookupErrors.push(result);
            return;
          }
          result.value.docs.forEach((profileDocument) => {
            profilesByKey.set(
              `${profileQueries[index].key}:${profileDocument.id}`,
              profileDocument.data() || {},
            );
          });
        });
        profiles = [...profilesByKey.values()];
        const resolvedCourseSection = mergeAttendanceCourseSection(...profiles);
        if (
          resolvedCourseSection.course !== "Unspecified" &&
          resolvedCourseSection.section !== "Unspecified"
        ) break;
      }
      const failedLookups = [
        ...directResults,
        ...lookupErrors,
      ].filter((result) => result.status === "rejected");
      if (failedLookups.length) {
        console.warn("[Scan Attendance] Could not load the student's profile for course and section:", {
          profileIds,
          studentNumbers,
          errors: failedLookups.map((result) => ({
            code: result.reason?.code || "unknown",
            message: result.reason?.message || String(result.reason),
          })),
        });
      }
    }

    return {
      ...Object.assign({}, ...profiles),
      ...mergeAttendanceCourseSection(...profiles),
    };
  })().catch((error) => {
    console.warn("[Scan Attendance] Student profile lookup failed:", {
      profileIds,
      studentNumbers,
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    return {};
  });
  studentProfileCache.set(cacheKey, promise);
  return promise;
}

async function resolveAttendanceCourseSection(uid, ...sources) {
  try {
    const existing = mergeAttendanceCourseSection(...sources);
    if (
      existing.course !== "Unspecified" &&
      existing.section !== "Unspecified"
    ) return existing;
    const profile = await loadAttendanceStudentProfile(uid, ...sources);
    return mergeAttendanceCourseSection(...sources, profile);
  } catch (error) {
    console.warn("[Scan Attendance] Could not resolve participant course and section:", {
      uid: String(uid || ""),
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    return mergeAttendanceCourseSection(...sources);
  }
}

const ATTENDANCE_AUDIENCE_MESSAGES = Object.freeze({
  profile: "Student profile could not be verified. Attendance was not recorded.",
  organization:
    "You are not eligible to attend this event. This event is exclusive to selected organizations.",
  yearLevel:
    "You are not eligible to attend this event. Your year level is not included in the target audience.",
  section:
    "You are not eligible to attend this event. Your section is not included in the target audience.",
});

function normalizeAudienceKey(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function flattenAudienceValues(value, seen = new Set()) {
  if (typeof value === "string" || typeof value === "number") {
    return String(value).split(/[,\n;]/).map((part) => part.trim()).filter(Boolean);
  }
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value) || value instanceof Set) {
    return [...value].flatMap((entry) => flattenAudienceValues(entry, seen));
  }
  const keys = [
    "organizationCode", "organizationId", "orgCode", "orgId", "code", "id",
    "acronym", "name", "organization", "label", "value",
  ];
  const values = keys
    .filter((key) => Object.prototype.hasOwnProperty.call(value, key))
    .map((key) => value[key]);
  return (values.length ? values : Object.values(value))
    .flatMap((entry) => flattenAudienceValues(entry, seen));
}

function normalizeAudienceOrganization(value) {
  const key = normalizeAudienceKey(value);
  if (!key) return "";
  if (
    key.includes("piie") || key.includes("piee") || key.includes("industrialengineer") ||
    key.includes("bsie")
  ) return "piie";
  if (
    key.includes("ibits") || key.includes("informationtechnology") || key.includes("bsit")
  ) return "ibits";
  if (
    key.includes("aces") || key.includes("computerengineering") || key.includes("bscpe")
  ) return "aces";
  if (key === "csc" || key.includes("centralstudentcouncil") || key.endsWith("csc")) {
    return "csc";
  }
  if (key.includes("hrss") || key.includes("humanresource")) return "hrss";
  if (
    key.includes("sms") || key.includes("managementstudents") ||
    key.includes("magaaralngsikolohiya")
  ) return "sms";
  if (key.includes("yes") || key.includes("youngeducator")) return "yes";
  return key;
}

function normalizeAudienceYear(value) {
  const text = String(value || "").trim().toLowerCase();
  const namedYear = /\b(first|1st|one)\b/.test(text) ? "1"
    : /\b(second|2nd|two)\b/.test(text) ? "2"
      : /\b(third|3rd|three)\b/.test(text) ? "3"
        : /\b(fourth|4th|four)\b/.test(text) ? "4"
          : /\b(fifth|5th|five)\b/.test(text) ? "5"
            : /\b(sixth|6th|six)\b/.test(text) ? "6"
              : "";
  if (namedYear) return namedYear;
  return /(?:^|[^0-9])([1-9])(?:st|nd|rd|th)?(?=$|[^a-z0-9])/i.exec(text)?.[1] || "";
}

function normalizeAudienceSection(value) {
  const match = /(?:^|[^0-9])(\d{1,2})\s*[-–]\s*(\d{1,2})(?=$|[^0-9])/
    .exec(String(value || "").trim().toLowerCase());
  return match ? `${Number(match[1])}-${Number(match[2])}` : "";
}

function hasNoAudienceRestriction(values) {
  return values.length === 0 || values.every((value) =>
    ["all", "alllevels", "allyearlevel", "allyearlevels", "allsections"]
      .includes(normalizeAudienceKey(value)),
  );
}

function getAudienceType(event) {
  const value = normalizeAudienceKey(
    event.targetAudience || event.target_audience ||
      event.audienceType || event.audience_type || event.audience,
  );
  if (
    !value || value === "all" || value.startsWith("opentoall") ||
    value === "pupstudentsonly"
  ) return "open";
  if (value.includes("mixed")) return "mixed";
  if (value.includes("organizationmembers")) return "organization";
  return "unknown";
}

function getAudienceOrganizationTargets(event, audienceType) {
  const targets = [
    event.targetOrganizations,
    event.target_organizations,
    event.targetOrgs,
    event.target_orgs,
    event.targetOrg,
    event.target_org,
    event.targetOrganization,
    event.target_organization,
  ].flatMap((value) => flattenAudienceValues(value));
  if (targets.length || audienceType !== "organization") return targets;
  return flattenAudienceValues([
    event.organizationCode,
    event.organizationId,
    event.orgCode,
    event.orgId,
    event.organizerOrganization,
    event.organizerOrgCode,
    event.organizerOrgId,
  ]);
}

function getStudentOrganizationValues(profile) {
  const membershipValues = [
    profile.StudentOrgs,
    profile.studentOrgs,
    profile.organizations,
    profile.organization,
    profile.organizationCode,
    profile.organizationId,
    profile.organizationName,
    profile.orgCode,
    profile.orgId,
    profile.orgName,
    profile.courseOrganization,
    profile.courseOrg,
    profile.department,
    profile.departmentCode,
    profile.departments,
    profile.program,
    profile.course,
  ].flatMap((value) => flattenAudienceValues(value));
  return new Set(membershipValues.map(normalizeAudienceOrganization).filter(Boolean));
}

function getProfileRole(profile) {
  return normalizeAudienceKey(profile.role || profile.userRole || profile.user_type);
}

async function loadVerifiedAttendanceStudentProfile(uid) {
  const studentUid = String(uid || "").trim();
  if (!studentUid || !db) {
    throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
  }
  const results = await Promise.allSettled(["users", "students"].map((collectionName) =>
    getDocCached(
      getDoc,
      doc(db, collectionName, studentUid),
      auth?.currentUser?.uid || "",
    ),
  ));
  const userResult = results[0];
  const legacyStudentResult = results[1];
  const userSnapshot = userResult.status === "fulfilled" ? userResult.value : null;
  const legacyStudentSnapshot =
    legacyStudentResult.status === "fulfilled" ? legacyStudentResult.value : null;
  const userProfile = userSnapshot?.exists() ? userSnapshot.data() || {} : null;
  const legacyStudentProfile = legacyStudentSnapshot?.exists()
    ? legacyStudentSnapshot.data() || {}
    : null;

  if (
    !userSnapshot?.exists() &&
    !legacyStudentSnapshot?.exists() &&
    results.every((result) => result.status === "rejected")
  ) {
    console.error("[Scan Attendance] Could not verify the student profile:", {
      studentUid,
      codes: results.map((result) =>
        result.status === "rejected" ? result.reason?.code || "unknown" : "",
      ),
    });
    throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
  }

  let profile = null;
  let profileCollection = "";
  const userRole = userProfile ? getProfileRole(userProfile) : "";
  if (userRole) {
    if (userRole !== "student") throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
    const legacyRole = legacyStudentProfile ? getProfileRole(legacyStudentProfile) : "";
    if (legacyRole && legacyRole !== "student") {
      throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
    }
    profile = Object.assign({}, userProfile, legacyStudentProfile || {});
    profileCollection = "users";
  } else if (legacyStudentProfile) {
    const legacyRole = getProfileRole(legacyStudentProfile);
    if (legacyRole && legacyRole !== "student") {
      throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
    }
    profile = Object.assign({}, userProfile || {}, legacyStudentProfile);
    profileCollection = "students";
  }

  if (
    !profile ||
    (profile.uid && String(profile.uid) !== studentUid) ||
    profile.isActive === false ||
    profile.disabled === true ||
    profile.deleted === true ||
    ["inactive", "disabled", "suspended", "blocked", "deleted", "rejected"]
      .includes(normalizeAudienceKey(profile.accountStatus || profile.status || profile.userStatus))
  ) {
    throw new Error(ATTENDANCE_AUDIENCE_MESSAGES.profile);
  }
  return { profile: { ...profile, uid: profile.uid || studentUid }, profileCollection };
}

function evaluateAttendanceAudience(event, profile, profileCollection) {
  try {
    if (!event || !profile || profileCollection === "") {
      return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
    }
    const audienceType = getAudienceType(event);
    if (audienceType === "open") return { eligible: true, reason: "", message: "" };
    if (audienceType === "unknown") {
      return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
    }

    const organizationTargets = new Set(
      getAudienceOrganizationTargets(event, audienceType)
        .map(normalizeAudienceOrganization)
        .filter(Boolean),
    );
    if (!organizationTargets.size) {
      return {
        eligible: false,
        reason: "organization",
        message: ATTENDANCE_AUDIENCE_MESSAGES.organization,
      };
    }
    const studentOrganizations = getStudentOrganizationValues(profile);
    if (!studentOrganizations.size) {
      return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
    }
    if (![...organizationTargets].some((target) => studentOrganizations.has(target))) {
      return {
        eligible: false,
        reason: "organization",
        message: ATTENDANCE_AUDIENCE_MESSAGES.organization,
      };
    }

    let targetYears = flattenAudienceValues(event.targetYearLevels);
    if (!targetYears.length) {
      targetYears = flattenAudienceValues(event.target_year_levels);
    }
    if (!targetYears.length) {
      const legacyTargetYear = event.targetYear || event.target_year;
      targetYears = normalizeAudienceKey(legacyTargetYear) === "alllevels"
        ? []
        : flattenAudienceValues(legacyTargetYear);
    }
    if (!hasNoAudienceRestriction(targetYears)) {
      const allowedYears = new Set(targetYears.map(normalizeAudienceYear).filter(Boolean));
      const studentYears = new Set([
        profile.yearLevel,
        profile.year_level,
        profile.year,
        profile.yearSection,
        profile.year_section,
        profile.yearAndSection,
      ].flatMap((value) => flattenAudienceValues(value))
        .map(normalizeAudienceYear)
        .filter(Boolean));
      if (!studentYears.size) {
        return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
      }
      if (!allowedYears.size || ![...allowedYears].some((year) => studentYears.has(year))) {
        return {
          eligible: false,
          reason: "yearLevel",
          message: ATTENDANCE_AUDIENCE_MESSAGES.yearLevel,
        };
      }
    }

    let targetSections = flattenAudienceValues(event.targetSections);
    if (!targetSections.length) {
      targetSections = flattenAudienceValues(event.target_sections);
    }
    if (!hasNoAudienceRestriction(targetSections)) {
      const allowedSections = new Set(targetSections.map(normalizeAudienceSection).filter(Boolean));
      const studentSections = new Set([
        profile.section,
        profile.sectionName,
        profile.sectionId,
        profile.yearSection,
        profile.year_section,
        profile.yearAndSection,
        profile.courseSection,
        profile.course_section,
      ].flatMap((value) => flattenAudienceValues(value))
        .map(normalizeAudienceSection)
        .filter(Boolean));
      if (!studentSections.size) {
        return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
      }
      if (!allowedSections.size || ![...allowedSections].some((section) => studentSections.has(section))) {
        return {
          eligible: false,
          reason: "section",
          message: ATTENDANCE_AUDIENCE_MESSAGES.section,
        };
      }
    }
    return { eligible: true, reason: "", message: "" };
  } catch (error) {
    console.error("[Scan Attendance] Audience eligibility could not be verified:", {
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    return { eligible: false, reason: "profile", message: ATTENDANCE_AUDIENCE_MESSAGES.profile };
  }
}

function updateCourseSectionFilterOptions() {
  if (!courseSectionFilter) return;
  const selectedValue = courseSectionFilter.value || "all";
  const values = [...new Set(
    [...currentRegisteredRows, ...currentAttendanceRows]
      .map((row) => mergeAttendanceCourseSection(row).courseSection)
      .filter(Boolean),
  )].sort((first, second) => courseSectionCollator.compare(first, second));
  const existingValues = Array.from(courseSectionFilter.options)
    .slice(1)
    .map((option) => option.value);
  if (JSON.stringify(values) !== JSON.stringify(existingValues)) {
    courseSectionFilter.replaceChildren(new Option("All Sections", "all"));
    const optionLabels = values.map((value) => [value, getCompactCourseSectionLabel(value)]);
    const labelCounts = new Map();
    optionLabels.forEach(([, label]) => {
      labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
    });
    optionLabels.forEach(([value, label]) => {
      courseSectionFilter.add(new Option(
        labelCounts.get(label) > 1 ? value : label,
        value,
      ));
    });
  }
  courseSectionFilter.value = values.includes(selectedValue) ? selectedValue : "all";
}

function getCompactCourseSectionLabel(value) {
  const label = String(value || "").trim();
  const match = label.match(/^(.*?)\s+(?:section\s*)?(\d{1,2}\s*[-–]\s*\d{1,2})$/i);
  if (!match) return label;

  const courseName = match[1].trim();
  const section = match[2].replace(/–/g, "-").replace(/\s*-\s*/g, "-");
  const parentheticalAcronym = courseName.match(/\(([A-Za-z]{2,8})\)\s*$/);
  const trailingAcronym = courseName.match(/(?:^|\s)([A-Z]{2,8})$/);
  const ignoredWords = new Set(["a", "an", "and", "for", "in", "of", "the", "to"]);
  let acronym = parentheticalAcronym?.[1] || trailingAcronym?.[1];
  if (!acronym) {
    acronym = courseName
      .replace(/[()]/g, " ")
      .split(/\s+/)
      .filter((word) => word && !ignoredWords.has(word.toLowerCase()))
      .map((word) => word[0])
      .join("");
  }
  acronym = acronym.toUpperCase();
  return acronym.length >= 2 && acronym.length <= 8
    ? `${acronym} ${section}`
    : label;
}

async function enrichCurrentAttendanceRows(eventId, revision) {
  const registrationsByUid = new Map(
    currentRegisteredRows.map((row) => [String(row.uid), row]),
  );
  const registrationsByStudentNumber = new Map(
    currentRegisteredRows
      .map((row) => [
        stripStudentNo(row.studentNo || row.studentNumber || row.studentId),
        row,
      ])
      .filter(([studentNumber]) => studentNumber),
  );
  const rows = [...currentAttendanceRows];
  const enrichedRows = await Promise.all(rows.map(async (row) => {
    const registration = registrationsByUid.get(String(row.uid)) ||
      registrationsByStudentNumber.get(
        stripStudentNo(row.studentNo || row.studentNumber || row.studentId),
      );
    return {
      ...row,
      ...await resolveAttendanceCourseSection(row.uid, row, registration),
    };
  }));
  if (
    String(currentEventId) !== String(eventId) ||
    revision !== attendanceRowsRevision
  ) return;
  currentAttendanceRows = enrichedRows;
  updateCourseSectionFilterOptions();
  updateRosterDisplay();
}

async function loadCurrentRegisteredParticipants(eventId) {
  try {
    const registrationIndex = await loadManualRegistrationIndex(eventId);
    if (String(currentEventId) !== String(eventId)) return;
    const participants = [];
    for (let index = 0; index < registrationIndex.attendees.length; index += 20) {
      const batch = registrationIndex.attendees.slice(index, index + 20);
      participants.push(...await Promise.all(batch.map(async (participant) => ({
        ...participant,
        ...await resolveAttendanceCourseSection(participant.uid, participant),
      }))));
    }
    if (String(currentEventId) !== String(eventId)) return;
    currentRegisteredRows = participants;
    updateCourseSectionFilterOptions();
    const revision = ++attendanceRowsRevision;
    updateRosterDisplay();
    void enrichCurrentAttendanceRows(eventId, revision);
  } catch (error) {
    console.warn("[Scan Attendance] Could not load registered participants for section totals:", {
      eventId: String(eventId),
      code: error?.code || "unknown",
      message: error?.message || String(error),
    });
    if (String(currentEventId) !== String(eventId)) return;
    currentRegisteredRows = [];
    updateCourseSectionFilterOptions();
    updateRosterDisplay();
  }
}

// Tasks 7 & 8: Real-time Attendance Listener & Table
function subscribeAttendance(eventId) {
  if (activeAttendanceRef) {
    off(activeAttendanceRef);
    activeAttendanceRef = null;
  }
  if (activeEventAttendanceRef) {
    off(activeEventAttendanceRef);
    activeEventAttendanceRef = null;
  }
  if (activeEventAttendanceV2Ref) {
    off(activeEventAttendanceV2Ref);
    activeEventAttendanceV2Ref = null;
  }

  currentAttendanceRows = [];
  currentRegisteredRows = [];
  currentAbsentRows = [];
  attendanceRowsRevision += 1;
  if (courseSectionFilter) courseSectionFilter.value = "all";
  updateCourseSectionFilterOptions();
  updateRosterDisplay();
  void loadCurrentRegisteredParticipants(eventId);

  const attendanceRowsBySource = new Map([
    ["firestore", []],
    ["legacy", []],
    ["event", []],
    ["eventAttendance", []],
  ]);
  const updateMergedAttendanceRows = () => {
    if (String(currentEventId) !== String(eventId)) return;
    const mergedRows = new Map();
    ["firestore", "legacy", "event", "eventAttendance"].forEach((sourceName) => {
      attendanceRowsBySource.get(sourceName).forEach((row) => {
        const key = String(row.uid);
        const previous = mergedRows.get(key);
        if (!previous || Number(row.scannedAt) >= Number(previous.scannedAt)) {
          mergedRows.set(key, { ...previous, ...row });
        }
      });
    });
    const checkedInRows = [...mergedRows.values()]
      .sort((a, b) => Number(b.scannedAt) - Number(a.scannedAt));
    currentAttendanceRows = checkedInRows;

    const revision = ++attendanceRowsRevision;
    updateCourseSectionFilterOptions();
    updateRosterDisplay();
    void enrichCurrentAttendanceRows(eventId, revision);
    void refreshAbsentRows(eventId, checkedInRows).then(() => {
      if (String(currentEventId) === String(eventId)) updateRosterDisplay();
    });
  };
  const normalizeAttendanceRecord = (uid, row) => {
    if (!row || typeof row !== "object") return null;
    const scannedAtValue = row.scannedAt || row.checkedInAt || row.checkInAt;
    const scannedAt = typeof scannedAtValue?.toMillis === "function"
      ? scannedAtValue.toMillis()
      : Number(scannedAtValue) || Date.parse(scannedAtValue) || Date.now();
    return {
      uid,
      scannedAt,
      scannedBy: row.scannedBy || "Event Organizer",
      walkIn: Boolean(row.walkIn),
      name: row.name || row.studentName || row.student?.name || "Student",
      studentNo: row.studentNo || row.studentNumber || row.student?.studentNo || (row.walkIn ? "" : uid),
      organization: row.organization || row.student?.organization || (row.walkIn ? "" : "PUP Biñan"),
      ...mergeAttendanceCourseSection(row),
    };
  };
  const normalizeAttendanceRows = (data) =>
    Object.entries(data && typeof data === "object" ? data : {})
      .map(([uid, row]) => normalizeAttendanceRecord(uid, row))
      .filter(Boolean);
  const applyAttendanceSnapshot = (snapshot, source) => {
    attendanceRowsBySource.set(source, normalizeAttendanceRows(snapshot.val()));
    updateMergedAttendanceRows();
  };
  if (db && isFirebaseConfigured) {
    getDocsCached(
      getDocs,
      collection(db, "events", eventId, "attendance"),
      `scan-attendance:${eventId}`,
      auth?.currentUser?.uid,
    )
      .then((snapshot) => {
        attendanceRowsBySource.set(
          "firestore",
          snapshot.docs
            .map((attendanceDocument) =>
              normalizeAttendanceRecord(attendanceDocument.id, attendanceDocument.data()),
            )
            .filter(Boolean),
        );
        updateMergedAttendanceRows();
      })
      .catch((error) => console.warn("[Scan Attendance] Firestore attendance lookup failed:", {
        eventId,
        code: error?.code || "unknown",
      }));
  }
  if (!rtdb) {
    try {
      const saved = JSON.parse(localStorage.getItem(`recovibe_attendance_${eventId}`) || "[]");
      const localRows = Array.isArray(saved)
        ? saved.map((row, index) => normalizeAttendanceRecord(row?.uid || String(index), row)).filter(Boolean)
        : normalizeAttendanceRows(saved);
      attendanceRowsBySource.set("legacy", localRows);
    } catch (error) {
      console.warn("[Scan Attendance] Local attendance lookup failed:", { eventId }, error);
    }
    updateMergedAttendanceRows();
    return;
  }
  const handleAttendanceError = (error) => {
    console.error("[Scan Attendance] Realtime attendance listener failed:", {
      code: error?.code || "unknown",
      message: error?.message || String(error),
      eventId,
    }, error);
  };

  activeAttendanceRef = ref(rtdb, `attendance/${eventId}`);
  onValue(activeAttendanceRef, (snapshot) => {
    applyAttendanceSnapshot(snapshot, "legacy");
  }, handleAttendanceError);

  activeEventAttendanceRef = ref(rtdb, `events/${eventId}/attendance`);
  onValue(activeEventAttendanceRef, (snapshot) => {
    applyAttendanceSnapshot(snapshot, "event");
  }, handleAttendanceError);

  activeEventAttendanceV2Ref = ref(rtdb, `eventAttendance/${eventId}`);
  onValue(activeEventAttendanceV2Ref, (snapshot) => {
    applyAttendanceSnapshot(snapshot, "eventAttendance");
  }, handleAttendanceError);
}

async function refreshAbsentRows(eventId, checkedInRows) {
  if (!rtdb) return;
  try {
    const absSnap = await get(ref(rtdb, `absences/${eventId}`));
    if (String(currentEventId) !== String(eventId)) return;
    const absData = absSnap.val();
    if (absData && typeof absData === "object" && Object.keys(absData).length > 0) {
      currentAbsentRows = Object.entries(absData).map(([uid, r]) => ({
        uid,
        name: r.name || "Student",
        studentNo: r.studentNo || uid,
        organization: r.organization || "PUP Biñan",
      }));
    } else {
      const checkedUids = new Set(checkedInRows.map((r) => r.uid));
      const registrationIndex = await loadManualRegistrationIndex(eventId);
      if (String(currentEventId) !== String(eventId)) return;
      currentAbsentRows = registrationIndex.attendees
        .filter((student) => !checkedUids.has(student.uid))
        .map((student) => ({
          uid: student.uid,
          name: student.name || "Student",
          studentNo: student.studentNo || student.uid,
          organization: student.organization || "PUP Biñan",
        }));
    }
  } catch (e) {
    console.warn("Error refreshing absent rows:", e);
  }
}

function updateRosterDisplay() {
  updateCourseSectionFilterOptions();
  const selectedSection = courseSectionFilter?.value || "all";
  const visibleRows = selectedSection === "all"
    ? currentAttendanceRows
    : currentAttendanceRows.filter(
      (row) => mergeAttendanceCourseSection(row).courseSection === selectedSection,
    );
  const countCheckedIn = visibleRows.length;

  if (metaCount) {
    metaCount.textContent = selectedSection === "all"
      ? `${countCheckedIn} checked in`
      : `${countCheckedIn} of ${currentAttendanceRows.length} checked in`;
  }
  if (btnDownloadAttendance) {
    btnDownloadAttendance.disabled = !currentEventId;
  }

  if (rosterCountSubtitle) {
    rosterCountSubtitle.textContent = selectedSection === "all"
      ? `${countCheckedIn} student${countCheckedIn === 1 ? "" : "s"} checked in`
      : `${countCheckedIn} student${countCheckedIn === 1 ? "" : "s"} checked in for ${selectedSection}`;
  }

  if (!rosterTableBody) return;

  if (rosterTableHead) {
    rosterTableHead.innerHTML = `
        <tr>
          <th scope="col">Time</th>
          <th scope="col">Student Name</th>
          <th scope="col">Student Number</th>
          <th scope="col">Course &amp; Section</th>
          <th scope="col">Organization</th>
          <th scope="col">Type</th>
          <th scope="col">Scanned By</th>
        </tr>
      `;
  }
  if (countCheckedIn === 0) {
    rosterTableBody.innerHTML = `
        <tr class="empty-state-row">
          <td colspan="7">
            <div class="empty-table-placeholder">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="32" height="32" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/>
                <path d="M12 8v4M12 16h.01"/>
              </svg>
              <p>${selectedSection === "all"
                ? "No check-ins recorded yet for this event."
                : `No check-ins recorded yet for ${escapeHtml(selectedSection)}.`}</p>
            </div>
          </td>
        </tr>
      `;
    return;
  }

  rosterTableBody.innerHTML = visibleRows
    .map((row) => {
      const date = new Date(row.scannedAt);
      const timeStr = !Number.isNaN(date.getTime())
        ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" })
        : "Just now";
      const typeBadge = row.walkIn
        ? `<span class="badge-tag badge-walkin">Walk-in</span>`
        : `<span class="badge-tag badge-registered">Registered</span>`;

      return `
          <tr>
            <td><strong>${timeStr}</strong></td>
            <td>${escapeHtml(row.name)}</td>
            <td><code>${escapeHtml(row.studentNo || "—")}</code></td>
            <td>${escapeHtml(mergeAttendanceCourseSection(row).courseSection)}</td>
            <td>${escapeHtml(row.organization || "—")}</td>
            <td>${typeBadge}</td>
            <td><small>${escapeHtml(row.scannedBy)}</small></td>
          </tr>
        `;
    })
    .join("");
}

if (courseSectionFilter) {
  courseSectionFilter.addEventListener("change", updateRosterDisplay);
}

function escapeHtml(str) {
  return String(str || "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[m]));
}

// Complete Event Button & Modal Validation
if (btnCompleteEvent) {
  btnCompleteEvent.addEventListener("click", async () => {
    // 1. Validation: check if an event is selected
    if (!currentEventId) {
      showScanStatusToast("Please select an event first.", "warning");
      return;
    }

    const ev = currentEvents.find((e) => String(e.id) === String(currentEventId));
    if (!ev) {
      showScanStatusToast("Selected event could not be found. Please choose an event from the list.", "error");
      return;
    }
    // 2. Validation: check only the stored Firestore status.
    if (hasStoredCompletedStatus(ev)) {
      showScanStatusToast(`"${ev.name || "This event"}" has already been marked as completed.`, "info");
      applyAttendanceMode(ev);
      return;
    }
    if (!window.confirm(
      `Are you sure you want to mark "${ev.name || ev.title || "this event"}" as completed? This will finalize attendance.`,
    )) return;

    btnCompleteEvent.disabled = true;
    btnCompleteEvent.textContent = "Validating...";

    try {
      let registrationSnapshots = [];
      let attendanceSnapshots = [];
      if (rtdb) {
        const snapshotResults = await Promise.allSettled([
          get(ref(rtdb, `registrations/${currentEventId}`)),
          get(ref(rtdb, `eventRegistrations/${currentEventId}`)),
          get(ref(rtdb, `attendance/${currentEventId}`)),
          get(ref(rtdb, `events/${currentEventId}/attendance`)),
          get(ref(rtdb, `eventAttendance/${currentEventId}`)),
        ]);
        if (snapshotResults.every((result) => result.status === "rejected")) {
          throw snapshotResults[0].reason;
        }
        registrationSnapshots = snapshotResults
          .slice(0, 2)
          .filter((result) => result.status === "fulfilled")
          .map((result) => result.value);
        attendanceSnapshots = snapshotResults
          .slice(2)
          .filter((result) => result.status === "fulfilled")
          .map((result) => result.value);
      }
      const regData = mergeRegistrationMapsByUid(
        ...registrationSnapshots.map((snapshot) => snapshot.val() || {}),
      );
      const attData = mergeRegistrationMapsByUid(
        ...attendanceSnapshots.map((snapshot) => snapshot.val() || {}),
      );

      let totalCheckedIn = 0;
      let totalWalkIns = 0;
      Object.values(attData).forEach((row) => {
        if (row) {
          totalCheckedIn++;
          if (row.walkIn) totalWalkIns++;
        }
      });

      let totalAbsent = 0;
      Object.entries(regData).forEach(([uid, registration]) => {
        if (isRegistrationActive(registration) && !attData[uid]) totalAbsent++;
      });

      // Populate counts in modal
      if (confirmModalCheckedIn) confirmModalCheckedIn.textContent = totalCheckedIn;
      if (confirmModalWalkIns) confirmModalWalkIns.textContent = totalWalkIns;
      if (confirmModalAbsent) confirmModalAbsent.textContent = totalAbsent;

      // Populate event name
      if (confirmModalEventName) {
        confirmModalEventName.textContent = ev.name || ev.title || "this event";
      }

      // Validation warnings: zero attendees or future date
      const todayStr = new Date().toISOString().slice(0, 10);
      const isFuture = Boolean(ev.dateISO && ev.dateISO > todayStr);
      const hasZeroCheckIns = totalCheckedIn === 0;

      if (confirmModalWarning) {
        if (hasZeroCheckIns && isFuture) {
          confirmModalWarning.textContent = `Caution: This event is scheduled for a future date (${ev.dateISO}) and has 0 attendees checked in. Completing it will immediately finalize attendance and record all registered attendees as absent.`;
          confirmModalWarning.hidden = false;
        } else if (hasZeroCheckIns) {
          confirmModalWarning.textContent = "Notice: 0 attendees have checked in so far. Completing this event will record all registered students as absent.";
          confirmModalWarning.hidden = false;
        } else if (isFuture) {
          confirmModalWarning.textContent = `Notice: This event is scheduled for a future date (${ev.dateISO}). Completing it will close attendance immediately.`;
          confirmModalWarning.hidden = false;
        } else {
          confirmModalWarning.hidden = true;
        }
      }

      if (completeConfirmModalOverlay) completeConfirmModalOverlay.hidden = false;
      btnCancelCompleteModal?.focus();
    } catch (e) {
      console.warn("Complete event precheck notice:", e);
      if (confirmModalCheckedIn) confirmModalCheckedIn.textContent = currentAttendanceRows.length;
      if (confirmModalWalkIns) confirmModalWalkIns.textContent = currentAttendanceRows.filter((r) => r.walkIn).length;
      if (confirmModalAbsent) confirmModalAbsent.textContent = currentAbsentRows.length;
      if (confirmModalEventName) confirmModalEventName.textContent = ev.name || ev.title || "this event";
      if (completeConfirmModalOverlay) completeConfirmModalOverlay.hidden = false;
      btnCancelCompleteModal?.focus();
    } finally {
      btnCompleteEvent.textContent = "Complete event";
      const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
      if (selectedEvent) applyAttendanceMode(selectedEvent);
      else btnCompleteEvent.disabled = !currentEventId;
    }
  });
}

function closeCompleteModal() {
  if (completeConfirmModalOverlay) {
    completeConfirmModalOverlay.hidden = true;
    btnCompleteEvent?.focus();
  }
}

if (btnCancelCompleteModal) {
  btnCancelCompleteModal.addEventListener("click", closeCompleteModal);
}

if (completeConfirmModalOverlay) {
  completeConfirmModalOverlay.addEventListener("click", (e) => {
    if (e.target === completeConfirmModalOverlay) {
      closeCompleteModal();
    }
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (completeConfirmModalOverlay && !completeConfirmModalOverlay.hidden) {
      closeCompleteModal();
    }
    if (walkInConfirmModalOverlay && !walkInConfirmModalOverlay.hidden) {
      if (typeof closeWalkInModal === "function") closeWalkInModal();
      else walkInConfirmModalOverlay.hidden = true;
    }
    if (manualConfirmModalOverlay && !manualConfirmModalOverlay.hidden) {
      if (typeof closeManualConfirmModal === "function") closeManualConfirmModal();
      else manualConfirmModalOverlay.hidden = true;
    }
  }
});

if (btnConfirmCompleteModal) {
  btnConfirmCompleteModal.addEventListener("click", async () => {
    if (!currentEventId) return;

    const ev = currentEvents.find((e) => String(e.id) === String(currentEventId));
    if (!ev) return;
    if (hasStoredCompletedStatus(ev)) {
      showScanStatusToast(`"${ev.name || "This event"}" has already been marked as completed.`, "info");
      closeCompleteModal();
      applyAttendanceMode(ev);
      return;
    }

    btnConfirmCompleteModal.disabled = true;
    btnConfirmCompleteModal.textContent = "Completing...";

    try {
      const eventId = String(currentEventId);
      const eventName = ev.name || ev.title || "Event";
      const completedAt = Date.now();
      const completionWrite = (async () => {
        try {
          if (!db) throw new Error("Firestore must be configured to complete this event.");
          await updateDoc(doc(db, "events", eventId), {
            status: "completed",
            isCompleted: true,
            completedAt: serverTimestamp(),
          });
          return true;
        } catch (error) {
          console.error("[Scan Attendance] Could not persist event completion:", error);
          return false;
        }
      })();

      rememberLocallyCompletedEvent(eventId);
      ev.status = "completed";
      ev.storedStatus = "completed";
      ev.isCompleted = true;
      ev.completedAt = completedAt;
      currentEvents = currentEvents.filter((item) => String(item.id) !== eventId);
      currentEventId = null;
      currentAttendanceRows = [];
      currentRegisteredRows = [];
      currentAbsentRows = [];
      attendanceRowsRevision += 1;
      if (courseSectionFilter) courseSectionFilter.value = "all";
      updateCourseSectionFilterOptions();
      clearManualSearch(true);
      dismissBanner();
      updateRosterDisplay();
      if (completeConfirmModalOverlay) completeConfirmModalOverlay.hidden = true;

      const dropdownRefresh = populateEventDropdown().catch((error) => {
        console.error("[Scan Attendance] Could not refresh events after completion:", error);
      });
      const cameraStop = stopCameraScanner();
      showScanStatusToast(`"${eventName}" was removed from Scan Attendance. Saving completion...`);
      const persisted = await completionWrite;
      showScanStatusToast(persisted
        ? `"${eventName}" was marked complete and removed from Scan Attendance.`
        : `"${eventName}" was removed from this session's Scan Attendance list, but Firestore could not save the completion.`,
      persisted ? "success" : "error");
      await Promise.all([dropdownRefresh, cameraStop]);
    } finally {
      btnConfirmCompleteModal.disabled = false;
      btnConfirmCompleteModal.textContent = "Confirm & Complete";
    }
  });
}

// Task 9: CSV Export
if (btnDownloadAttendance) {
  btnDownloadAttendance.addEventListener("click", async () => {
    const event = currentEvents.find((item) => String(item.id) === String(currentEventId));
    await exportAttendanceForEvent(event);
  });
}

async function exportAttendanceForEvent(event) {
  if (!event) {
    showScanStatusToast("Please select an event first.", "warning");
    return false;
  }

  let downloaded = false;
  try {
    downloaded = downloadAttendanceCsv(event);
  } catch (error) {
    console.error("[Scan Attendance] Attendance CSV download failed:", error);
    showScanStatusToast(error?.message || "Could not download attendance CSV.", "error");
    return false;
  }
  if (!downloaded) return false;
  if (!eventIsReadOnly(event) || courseSectionFilter?.value !== "all") {
    showScanStatusToast("Attendance CSV downloaded.", "success");
    return true;
  }

  const eventId = String(event.id || "");
  if (!eventId) return downloaded;
  const persistence = (async () => {
    if (!db) {
      console.error(
        "[Scan Attendance] Could not mark attendance as downloaded in Firestore:",
        new Error("Firestore is unavailable."),
      );
      return;
    }
    try {
      await updateDoc(doc(db, "events", eventId), { attendanceDownloaded: true });
    } catch (error) {
      console.error("[Scan Attendance] Could not mark attendance as downloaded in Firestore:", error);
    }
  })();

  rememberAttendanceDownloaded(eventId);
  event.attendanceDownloaded = true;
  if (hasStoredCompletedStatus(event)) {
    currentEvents = currentEvents.filter((item) => String(item.id) !== eventId);
    if (String(currentEventId) === eventId) currentEventId = null;
    try {
      await populateEventDropdown();
    } catch (error) {
      console.error("[Scan Attendance] Could not refresh events after attendance download:", error);
    }
  }
  await persistence;
  showScanStatusToast("Attendance CSV downloaded.", "success");
  return downloaded;
}

function downloadAttendanceCsv(event) {
  const allRows = Array.isArray(currentAttendanceRows) ? currentAttendanceRows : [];
  const selectedSection = courseSectionFilter?.value || "all";
  const rows = selectedSection === "all"
    ? allRows
    : allRows.filter(
      (row) => mergeAttendanceCourseSection(row).courseSection === selectedSection,
    );
  if (rows.length === 0) {
    showScanStatusToast(
      selectedSection === "all"
        ? "No attendance records to export yet."
        : `No attendance records to export for ${selectedSection}.`,
      "warning",
    );
    return false;
  }

  const eventTitle = String(event?.name || event?.title || "Event");
  const dateStamp = new Date().toISOString().slice(0, 10);
  const safeName = eventTitle.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30);
  const headers = [
    "Time",
    "Student Name",
    "Student Number",
    "Course & Section",
    "Organization",
    "Type",
    "Scanned By",
  ];
  const csvLines = [headers.join(",")];
  rows.forEach((row) => {
    const date = new Date(row.scannedAt);
    const time = !Number.isNaN(date.getTime()) ? date.toLocaleTimeString("en-US") : "";
    const type = row.walkIn ? "Walk-in" : "Registered";
    csvLines.push([
      `"${time}"`,
      `"${(row.name || "").replace(/"/g, '""')}"`,
      `"${(row.studentNo || "").replace(/"/g, '""')}"`,
      `"${mergeAttendanceCourseSection(row).courseSection.replace(/"/g, '""')}"`,
      `"${(row.organization || "").replace(/"/g, '""')}"`,
      `"${type}"`,
      `"${(row.scannedBy || "").replace(/"/g, '""')}"`,
    ].join(","));
  });
  downloadCsv(csvLines.join("\r\n"), `attendance-${safeName}-${dateStamp}.csv`);
  return true;
}

function downloadCsv(content, filename) {
  const csvContent = "\uFEFF" + content; // UTF-8 BOM
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.download = filename;
  a.href = url;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Task 3: Camera Scanner with html5-qrcode
async function startCameraScanner() {
  if (!currentEventId) return;
  const selectedEvent = await refreshSelectedEventForAttendance(currentEventId);
  if (!selectedEvent) return;
  if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    if (cameraErrorBox) cameraErrorBox.hidden = false;
    if (cameraErrorTitle) cameraErrorTitle.textContent = "Secure connection required";
    if (cameraErrorMessage) cameraErrorMessage.textContent = "Camera scanning requires HTTPS or localhost. Use manual student number check-in instead.";
    return;
  }
  if (typeof window.Html5Qrcode === "undefined") {
    console.warn("html5-qrcode library is not loaded yet.");
    return;
  }

  const readerElement = document.getElementById("qrReader");
  if (!readerElement) return;

  if (cameraErrorBox) cameraErrorBox.hidden = true;
  if (cameraPausedBox) cameraPausedBox.hidden = true;

  try {
    if (typeof window.Html5Qrcode.getCameras === "function") {
      const cameras = await window.Html5Qrcode.getCameras();
      if (!cameras.length) throw new Error("No camera found");
      if (btnSwitchCamera) btnSwitchCamera.disabled = cameras.length < 2;
    }
    if (!html5QrCodeInstance) {
      html5QrCodeInstance = new window.Html5Qrcode("qrReader");
    }

    const currentSelectedEvent = currentEvents.find((event) =>
      String(event.id) === String(currentEventId),
    );
    const currentBlockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(currentSelectedEvent);
    if (
      String(currentEventId) !== String(selectedEvent.id) ||
      !currentSelectedEvent ||
      currentBlockReason
    ) {
      const message = currentBlockReason ||
        "This event is no longer open for attendance scanning.";
      applyAttendanceMode(currentSelectedEvent || null);
      showScanStatusToast(message, "warning");
      await stopCameraScanner();
      return;
    }

    const config = {
      fps: 10,
      qrbox: (viewfinderWidth, viewfinderHeight) => {
        const edge = Math.min(viewfinderWidth, viewfinderHeight) * 0.75;
        return { width: Math.max(220, Math.floor(edge)), height: Math.max(220, Math.floor(edge)) };
      },
      aspectRatio: 1.0,
    };

    cameraStatus = "starting";
    await html5QrCodeInstance.start(
      { facingMode: currentFacingMode },
      config,
      onScanSuccess,
      onScanFailure,
    );

    cameraStatus = "running";
    const startedEvent = currentEvents.find((event) =>
      String(event.id) === String(currentEventId),
    );
    const startedBlockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(startedEvent);
    if (!startedEvent || startedBlockReason) {
      applyAttendanceMode(startedEvent || null);
      showScanStatusToast(
        startedBlockReason || "This event is no longer open for attendance scanning.",
        "warning",
      );
      await stopCameraScanner();
      return;
    }
    if (scannerLiveDot) scannerLiveDot.classList.remove("dot-paused", "dot-error");
    if (btnToggleCameraLabel) btnToggleCameraLabel.textContent = "Pause camera";
  } catch (err) {
    console.error("Camera start error:", err);
    cameraStatus = "stopped";
    if (scannerLiveDot) scannerLiveDot.classList.add("dot-paused", "dot-error");
    if (btnToggleCameraLabel) btnToggleCameraLabel.textContent = "Start camera";

    if (cameraErrorBox) {
      cameraErrorBox.hidden = false;
      const isDenied = err && (err.name === "NotAllowedError" || String(err).includes("denied") || String(err).includes("Permission"));
      if (cameraErrorTitle) {
        cameraErrorTitle.textContent = isDenied ? "Camera permission denied" : "Camera unavailable";
      }
      if (cameraErrorMessage) {
        cameraErrorMessage.textContent = isDenied
          ? "Please allow camera access in your browser settings to scan attendance QR codes at the door."
          : "Could not access the camera. Please check device permissions or use manual student number check-in.";
      }
    }
  }
}

async function pauseCameraScanner() {
  if (html5QrCodeInstance && cameraStatus === "running") {
    try {
      if (typeof html5QrCodeInstance.pause === "function") {
        html5QrCodeInstance.pause(true);
      } else {
        await html5QrCodeInstance.stop();
      }
    } catch (e) {
      console.warn("Error pausing camera:", e);
    }
  }
  cameraStatus = "paused";
  if (scannerLiveDot) scannerLiveDot.classList.add("dot-paused");
  if (cameraPausedBox) cameraPausedBox.hidden = false;
  if (btnToggleCameraLabel) btnToggleCameraLabel.textContent = "Resume camera";
}

async function resumeCameraScanner() {
  if (!currentEventId) return;
  const selectedEvent = await refreshSelectedEventForAttendance(currentEventId);
  if (!selectedEvent) return;
  if (cameraPausedBox) cameraPausedBox.hidden = true;
  if (html5QrCodeInstance && cameraStatus === "paused") {
    try {
      if (typeof html5QrCodeInstance.resume === "function") {
        html5QrCodeInstance.resume();
        cameraStatus = "running";
        if (scannerLiveDot) scannerLiveDot.classList.remove("dot-paused", "dot-error");
        if (btnToggleCameraLabel) btnToggleCameraLabel.textContent = "Pause camera";
        return;
      }
    } catch (e) {
      console.warn("Resume failed, restarting:", e);
    }
  }
  await startCameraScanner();
}

async function stopCameraScanner() {
  if (html5QrCodeInstance &&
    ["starting", "running", "paused"].includes(cameraStatus)) {
    try {
      await html5QrCodeInstance.stop();
    } catch (e) {
      console.warn("Error stopping camera:", e);
    }
  }
  cameraStatus = "stopped";
  if (cameraPausedBox) cameraPausedBox.hidden = true;
  if (scannerLiveDot) scannerLiveDot.classList.add("dot-paused");
  if (btnToggleCameraLabel) btnToggleCameraLabel.textContent = "Start camera";
}

function cleanupCamera() {
  if (html5QrCodeInstance) {
    try {
      html5QrCodeInstance.stop().catch(() => {});
    } catch {}
  }
}

window.addEventListener("beforeunload", cleanupCamera);

if (btnRetryCamera) {
  btnRetryCamera.addEventListener("click", async () => {
    btnRetryCamera.disabled = true;
    const oldText = btnRetryCamera.textContent;
    btnRetryCamera.textContent = "Connecting...";
    try {
      await startCameraScanner();
    } finally {
      btnRetryCamera.textContent = oldText;
      const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
      applyAttendanceMode(selectedEvent || null);
    }
  });
}

if (btnResumePausedCamera) {
  btnResumePausedCamera.addEventListener("click", async () => {
    await resumeCameraScanner();
  });
}

if (btnToggleCamera) {
  btnToggleCamera.addEventListener("click", async () => {
    if (cameraStatus === "running") {
      await pauseCameraScanner();
    } else if (cameraStatus === "paused") {
      await resumeCameraScanner();
    } else {
      await startCameraScanner();
    }
  });
}

if (btnSwitchCamera) {
  btnSwitchCamera.addEventListener("click", async () => {
    if (cameraStatus !== "running" && cameraStatus !== "paused") {
      showScanStatusToast("Please start the camera before switching camera views.", "warning");
      return;
    }
    currentFacingMode = currentFacingMode === "environment" ? "user" : "environment";
    await stopCameraScanner();
    await startCameraScanner();
  });
}

// Walk-in Toggle with Confirmation Modal
function stripStudentNo(val) {
  return String(val || "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function applyWalkInState(newState) {
  isWalkInAllowed = Boolean(newState);
  if (walkInToggle) {
    walkInToggle.checked = isWalkInAllowed;
    walkInToggle.setAttribute("aria-checked", String(isWalkInAllowed));
  }
  if (currentEventId) {
    try {
      localStorage.setItem(`recovibe_walkin_${currentEventId}`, isWalkInAllowed ? "true" : "false");
    } catch {}
  }
  if (manualWalkInEntry) manualWalkInEntry.hidden = !isWalkInAllowed;
  if (manualHint) {
    manualHint.textContent = isWalkInAllowed
      ? "Search registered attendees above or use the walk-in form below."
      : "Select one registered student to confirm attendance.";
  }
  if (!isWalkInAllowed) {
    manualWalkInForm?.reset();
    if (manualWalkInError) {
      manualWalkInError.hidden = true;
      manualWalkInError.textContent = "";
    }
  }
}

function openWalkInModal(targetState) {
  pendingWalkInState = targetState;

  if (walkInModalHeading) {
    walkInModalHeading.textContent = targetState
      ? "Allow Walk-In Attendance?"
      : "Disable Walk-In Attendance?";
  }
  if (walkInModalDescription) {
    walkInModalDescription.innerHTML = targetState
      ? "Are you sure you want to <strong>allow walk-ins</strong>? Students who are not registered in advance will be permitted to check in at the entrance."
      : "Are you sure you want to <strong>disable walk-ins</strong>? Only students who are pre-registered will be permitted to check in.";
  }
  if (btnConfirmWalkInModal) {
    btnConfirmWalkInModal.textContent = targetState
      ? "Yes, Allow Walk-ins"
      : "Yes, Restrict Walk-ins";
  }
  if (walkInConfirmModalOverlay) {
    walkInConfirmModalOverlay.hidden = false;
  }
  btnConfirmWalkInModal?.focus();
}

function closeWalkInModal() {
  if (walkInConfirmModalOverlay) {
    walkInConfirmModalOverlay.hidden = true;
  }
  pendingWalkInState = null;
  // Always synchronize toggle visual to actual confirmed state
  if (walkInToggle) {
    walkInToggle.checked = isWalkInAllowed;
    walkInToggle.setAttribute("aria-checked", String(isWalkInAllowed));
  }
}

if (walkInToggle) {
  walkInToggle.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (walkInToggle.disabled) return;
    const targetState = !isWalkInAllowed;
    openWalkInModal(targetState);
  });
}

if (btnCancelWalkInModal) {
  btnCancelWalkInModal.addEventListener("click", closeWalkInModal);
}

if (btnConfirmWalkInModal) {
  btnConfirmWalkInModal.addEventListener("click", () => {
    if (currentEventReadOnly) return;
    if (pendingWalkInState !== null) {
      applyWalkInState(pendingWalkInState);
    }
    closeWalkInModal();
  });
}

if (walkInConfirmModalOverlay) {
  walkInConfirmModalOverlay.addEventListener("click", (e) => {
    if (e.target === walkInConfirmModalOverlay) {
      closeWalkInModal();
    }
  });
}

// QR Code Scanned Callback
async function onScanSuccess(decodedText) {
  const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
  const blockReason = attendanceVerificationError ||
    getAttendanceScanBlockReason(selectedEvent);
  if (!selectedEvent || blockReason) {
    applyAttendanceMode(selectedEvent || null);
    showScanStatusToast(
      blockReason || "This event is no longer open for attendance scanning.",
      "warning",
    );
    await stopCameraScanner();
    return;
  }
  if (isScanThrottled) return;

  const now = Date.now();
  // Task 3: Ignore repeat reads of the same code for 5 seconds
  if (decodedText === lastScannedText && now - lastScannedTime < 5000) {
    return;
  }

  // Task 3: Pause 1.5 seconds between scans
  isScanThrottled = true;
  lastScannedText = decodedText;
  lastScannedTime = now;

  setTimeout(() => {
    isScanThrottled = false;
  }, 1500);

  const allowWalkIn = isWalkInAllowed;
  await processAttendance({
    eventId: currentEventId,
    token: decodedText.trim(),
    allowWalkIn,
  });
}

function onScanFailure() {
  // Ignored per-frame failures during standard viewfinder scanning
}

// Attendance is processed in the client and stored in Realtime Database.
async function processAttendance({ eventId, token, allowWalkIn }) {
  if (!eventId || String(eventId) !== String(currentEventId)) {
    showScanStatusToast("Please select an event first.", "warning");
    return;
  }
  const selectedEvent = currentEvents.find((event) => String(event.id) === String(eventId));
  const blockReason = attendanceVerificationError ||
    getAttendanceScanBlockReason(selectedEvent);
  if (!selectedEvent || blockReason) {
    applyAttendanceMode(selectedEvent || null);
    showScanStatusToast(
      blockReason || "This event is no longer open for attendance scanning.",
      "warning",
    );
    await stopCameraScanner();
    return;
  }

  try {
    const qrPayload = parseAttendanceQrPayload(token, eventId);
    if (!qrPayload) {
      throw new Error("Static student QR codes are not accepted. Ask the student to refresh their attendance QR code.");
    }

    const issuedAt = qrPayload.issuedAt;
    const qrAge = Date.now() - issuedAt;
    if (
      typeof issuedAt !== "number" ||
      !Number.isFinite(issuedAt) ||
      !String(qrPayload.nonce || "").trim() ||
      qrAge < -60 * 1000 ||
      qrAge > 5 * 60 * 1000
    ) {
      throw new Error("This attendance QR code is expired or invalid. Ask the student to refresh it.");
    }

    const result = await handleLocalAttendanceProcessing(eventId, token, allowWalkIn);
    handleAttendanceResult(result, token);
  } catch (err) {
    console.error("Attendance scan error:", err);
    const msg = err.message || "An unexpected error occurred during check-in.";
    showResultBanner({
      type: "error",
      title: "Check-in failed",
      name: "",
      meta: "",
      note: msg,
    });
  }
}

// Firestore is used for student lookup; attendance is written directly to RTDB.
async function handleLocalAttendanceProcessing(eventId, token, allowWalkIn, registeredStudent = null) {
  if (!rtdb || !auth?.currentUser) {
    throw new Error("Sign in and connect to Firebase before recording attendance.");
  }
  const selectedEvent = currentEvents.find((event) => String(event.id) === String(eventId));
  const scanBlockReason = attendanceVerificationError ||
    getAttendanceScanBlockReason(selectedEvent);
  if (
    String(eventId) !== String(currentEventId) ||
    !selectedEvent ||
    scanBlockReason
  ) {
    if (selectedEvent && String(eventId) === String(currentEventId)) {
      applyAttendanceMode(selectedEvent);
      void stopCameraScanner();
    }
    const message = scanBlockReason ||
      "This event is no longer open for attendance scanning.";
    showScanStatusToast(message, "warning");
    throw new Error(message);
  }

  const latestAudienceEvent = await refreshSelectedEventForAttendance(eventId);
  if (!latestAudienceEvent) {
    throw new Error(
      attendanceVerificationError ||
      "This event is no longer available for attendance scanning.",
    );
  }

  const rawToken = String(token || "").trim();
  const qrPayload = parseAttendanceQrPayload(rawToken, eventId);
  const normalizedStudentNo = formatStudentNo(qrPayload ? "" : rawToken);
  const hasStudentNumber = STUDENT_NO_REGEX.test(normalizedStudentNo);
  if (!hasStudentNumber && !rawToken && !registeredStudent?.uid) {
    return { status: "invalid_format", student: { studentNo: "" } };
  }

  let uid = "";
  let studentData = null;
  if (registeredStudent?.uid) {
    uid = String(registeredStudent.uid);
    studentData = {
      name: registeredStudent.name || "Student",
      studentNo: formatStudentNo(
        registeredStudent.studentNo || (registeredStudent.walkIn ? "" : normalizedStudentNo),
      ),
      organization: registeredStudent.organization || registeredStudent.course ||
        (registeredStudent.walkIn ? "" : "PUP Biñan"),
      ...mergeAttendanceCourseSection(registeredStudent),
    };
  } else if (qrPayload) {
    uid = String(qrPayload.uid);
    const [legacyResult, eventResult] = await Promise.allSettled([
      get(ref(rtdb, `registrations/${eventId}/${uid}`)),
      get(ref(rtdb, `eventRegistrations/${eventId}/${uid}`)),
    ]);
    if (legacyResult.status === "rejected" && eventResult.status === "rejected") {
      throw legacyResult.reason;
    }
    const registration = mergeRegistrationMapsByUid(
      { [uid]: legacyResult.status === "fulfilled" ? legacyResult.value.val() : null },
      { [uid]: eventResult.status === "fulfilled" ? eventResult.value.val() : null },
    )[uid] || {};
    studentData = {
      name: registration.name ||
        String(qrPayload.email || "").split("@")[0] ||
        "Student",
      studentNo: formatStudentNo(registration.studentNo || registration.studentNumber || uid),
      organization: registration.organization || "PUP Biñan",
      ...mergeAttendanceCourseSection(registration),
    };
  } else {
    let studentDocument = null;
    if (hasStudentNumber) {
      let studentSnapshot = await getDocsCached(
        getDocs,
        query(
          collection(db, "users"),
          where("studentNumber", "==", normalizedStudentNo),
        ),
        `scan-student-number:${normalizedStudentNo}`,
        auth?.currentUser?.uid,
      );
      if (studentSnapshot.empty) {
        studentSnapshot = await getDocsCached(
          getDocs,
          query(
            collection(db, "users"),
            where("studentId", "==", normalizedStudentNo),
          ),
          `scan-student-id:${normalizedStudentNo}`,
          auth?.currentUser?.uid,
        );
      }
      if (studentSnapshot.empty) {
        studentSnapshot = await getDocsCached(
          getDocs,
          query(
            collection(db, "students"),
            where("studentNumber", "==", normalizedStudentNo),
          ),
          `scan-legacy-student-number:${normalizedStudentNo}`,
          auth?.currentUser?.uid,
        );
      }
      if (studentSnapshot.empty) {
        studentSnapshot = await getDocsCached(
          getDocs,
          query(
            collection(db, "students"),
            where("studentId", "==", normalizedStudentNo),
          ),
          `scan-legacy-student-id:${normalizedStudentNo}`,
          auth?.currentUser?.uid,
        );
      }
      studentDocument = studentSnapshot.docs[0] || null;
    } else {
      let studentSnapshot = await getDocCached(
        getDoc,
        doc(db, "users", rawToken),
        auth?.currentUser?.uid,
      );
      if (!studentSnapshot.exists()) {
        studentSnapshot = await getDocCached(
          getDoc,
          doc(db, "students", rawToken),
          auth?.currentUser?.uid,
        );
      }
      studentDocument = studentSnapshot.exists() ? studentSnapshot : null;
    }

    if (!studentDocument) {
      return { status: "not_found", student: { studentNo: normalizedStudentNo } };
    }
    uid = studentDocument.id;
    const studentProfile = studentDocument.data() || {};
    studentData = {
      name: studentProfile.fullName ||
        `${studentProfile.firstName || ""} ${studentProfile.lastName || ""}`.trim() ||
        studentProfile.name ||
        "Student",
      studentNo: formatStudentNo(
        studentProfile.studentNumber || studentProfile.studentId || normalizedStudentNo,
      ),
      organization: studentProfile.organization ||
        studentProfile.courseOrganization ||
        studentProfile.department ||
        "PUP Biñan",
      ...mergeAttendanceCourseSection(studentProfile),
    };
  }

  const { profile: verifiedProfile, profileCollection } =
    await loadVerifiedAttendanceStudentProfile(uid);
  const eligibility = evaluateAttendanceAudience(
    latestAudienceEvent,
    verifiedProfile,
    profileCollection,
  );
  if (!eligibility.eligible) throw new Error(eligibility.message);

  const profileName = verifiedProfile.fullName ||
    `${verifiedProfile.firstName || ""} ${verifiedProfile.lastName || ""}`.trim() ||
    verifiedProfile.name;
  const profileOrganization = flattenAudienceValues([
    verifiedProfile.organization,
    verifiedProfile.organizationName,
    verifiedProfile.organizationCode,
    verifiedProfile.orgName,
    verifiedProfile.orgCode,
    verifiedProfile.courseOrganization,
    verifiedProfile.courseOrg,
    verifiedProfile.StudentOrgs,
    verifiedProfile.studentOrgs,
  ])[0];
  studentData = {
    ...studentData,
    name: profileName || studentData.name,
    studentNo: formatStudentNo(
      verifiedProfile.studentNumber || verifiedProfile.studentId ||
        verifiedProfile.studentNo || studentData.studentNo,
    ),
    organization: profileOrganization || studentData.organization,
    ...mergeAttendanceCourseSection(studentData, verifiedProfile),
  };

  studentData = {
    ...studentData,
    ...await resolveAttendanceCourseSection(uid, studentData, registeredStudent),
  };

  const knownAttendance = currentAttendanceRows.find((r) =>
    String(r.uid || "") === uid || stripStudentNo(r.studentNo) === stripStudentNo(normalizedStudentNo)
  );
  if (knownAttendance) {
    return { status: "already", student: knownAttendance, scannedAt: knownAttendance.scannedAt };
  }
  const [
    existingAttendanceResult,
    eventAttendanceResult,
    legacyEventAttendanceResult,
  ] = await Promise.allSettled([
    get(ref(rtdb, `attendance/${eventId}/${uid}`)),
    get(ref(rtdb, `eventAttendance/${eventId}/${uid}`)),
    get(ref(rtdb, `events/${eventId}/attendance/${uid}`)),
  ]);
  if (
    existingAttendanceResult.status === "rejected" &&
    eventAttendanceResult.status === "rejected" &&
    legacyEventAttendanceResult.status === "rejected"
  ) {
    throw existingAttendanceResult.reason;
  }
  const existingAttendance = mergeRegistrationMapsByUid(
    {
      [uid]: existingAttendanceResult.status === "fulfilled"
        ? existingAttendanceResult.value.val()
        : null,
    },
    {
      [uid]: eventAttendanceResult.status === "fulfilled"
        ? eventAttendanceResult.value.val()
        : null,
    },
    {
      [uid]: legacyEventAttendanceResult.status === "fulfilled"
        ? legacyEventAttendanceResult.value.val()
        : null,
    },
  )[uid];
  if (existingAttendance) {
    return {
      status: "already",
      student: { ...studentData, ...existingAttendance },
      scannedAt: existingAttendance.scannedAt,
    };
  }

  // Check registration from the selected event's existing registration records.
  const cleanUid = stripStudentNo(uid);
  const cleanStudentNo = stripStudentNo(studentData.studentNo);

  let isRegistered = Boolean(registeredStudent?.uid && !registeredStudent.walkIn);
  if (registeredStudent?.walkIn && studentData.studentNo) {
    const cleanWalkInStudentNo = stripStudentNo(studentData.studentNo);
    isRegistered = currentAbsentRows.some((row) =>
      stripStudentNo(row.studentNo) === cleanWalkInStudentNo,
    );
  }

  // 1. Check currentAbsentRows (loaded from registrations for this event)
  if (currentAbsentRows.some((r) => {
    const s = stripStudentNo(r.studentNo);
    const u = stripStudentNo(r.uid);
    return s === cleanStudentNo || s === cleanUid || u === cleanUid;
  })) {
    isRegistered = true;
  }

  // 2. Check the event-keyed RTDB registrations, including the legacy path.
  if (!isRegistered && rtdb && !registeredStudent?.walkIn) {
    try {
      const [legacyResult, eventResult] = await Promise.allSettled([
        get(ref(rtdb, `registrations/${eventId}`)),
        get(ref(rtdb, `eventRegistrations/${eventId}`)),
      ]);
      if (legacyResult.status === "rejected" && eventResult.status === "rejected") {
        throw legacyResult.reason;
      }
      const registrations = mergeRegistrationMapsByUid(
        legacyResult.status === "fulfilled" ? legacyResult.value.val() || {} : {},
        eventResult.status === "fulfilled" ? eventResult.value.val() || {} : {},
      );
      const directRegistration = registrations[uid];
      isRegistered = isRegistrationActive(directRegistration) ||
        Object.values(registrations).some((registration) =>
          isRegistrationActive(registration) && (
            stripStudentNo(registration.studentNo || registration.studentNumber) === cleanStudentNo ||
            stripStudentNo(registration.uid) === cleanUid
          ),
        );
      if (!isRegistered && cleanStudentNo) {
        isRegistered = Object.values(registrations).some((registration) =>
          isRegistrationActive(registration) &&
          stripStudentNo(registration.studentNo || registration.studentNumber) === cleanStudentNo,
        );
      }
    } catch (registrationError) {
      console.warn("[Scan Attendance] Registration lookup failed:", registrationError);
    }
  }

  if (!isRegistered && !allowWalkIn) {
    return {
      status: "not_registered",
      student: studentData,
    };
  }

  // Record attendance
  const latestSelectedEvent = await refreshSelectedEventForAttendance(eventId);
  if (!latestSelectedEvent) {
    throw new Error(
      attendanceVerificationError ||
      getAttendanceScanBlockReason(
        currentEvents.find((event) => String(event.id) === String(eventId)),
      ) ||
      "This event is no longer open for attendance scanning.",
    );
  }
  const latestEligibility = evaluateAttendanceAudience(
    latestSelectedEvent,
    verifiedProfile,
    profileCollection,
  );
  if (!latestEligibility.eligible) throw new Error(latestEligibility.message);
  const now = Date.now();
  const scannedBy = organizerDisplayName || auth?.currentUser?.displayName || auth?.currentUser?.email || "Event Organizer";

  const isWalkIn = !isRegistered;
  const attendanceRow = {
    scannedAt: now,
    scannedBy,
    walkIn: isWalkIn,
    name: studentData.name,
    studentNo: studentData.studentNo,
    organization: studentData.organization,
    course: studentData.course,
    section: studentData.section,
    courseSection: studentData.courseSection,
  };

  const attendanceWrite = await writeEventAttendance({
    rtdb,
    db,
    eventId,
    uid,
    attendance: attendanceRow,
  });
  if (!attendanceWrite.committed) {
    const existingAttendance = attendanceWrite.record || {};
    return {
      status: "already",
      student: { ...studentData, ...existingAttendance },
      scannedAt: existingAttendance.scannedAt,
    };
  }

  // If registered student checked in, remove from absent rows
  if (!isWalkIn) {
    currentAbsentRows = currentAbsentRows.filter((r) => {
      const s = stripStudentNo(r.studentNo);
      const u = stripStudentNo(r.uid);
      return s !== cleanStudentNo && s !== cleanUid && u !== cleanUid;
    });
  }

  // Update local list
  currentAttendanceRows = [
    { uid, ...attendanceRow },
    ...currentAttendanceRows.filter((row) => row.uid !== uid),
  ];
  const revision = ++attendanceRowsRevision;
  updateCourseSectionFilterOptions();
  updateRosterDisplay();
  void enrichCurrentAttendanceRows(eventId, revision);
  try {
    localStorage.setItem(`recovibe_attendance_${eventId}`, JSON.stringify(currentAttendanceRows));
  } catch {}

  return {
    status: "ok",
    walkIn: isWalkIn,
    student: studentData,
  };
}

// Result Dispatcher (Task 4)
function handleAttendanceResult(result, originalToken) {
  if (!result) return;

  const student = result.student || {};
  const sName = student.name || "";
  const sNum = student.studentNo || student.studentNumber || "—";
  const sOrg = student.organization || "PUP Biñan";
  const metaText = `${sNum} · ${sOrg}`;

  if (result.status === "ok") {
    const isWalkIn = Boolean(result.walkIn);
    showResultBanner({
      type: "ok",
      title: isWalkIn ? "Checked in (Walk-in)" : "Checked in",
      name: sName,
      meta: metaText,
      note: isWalkIn
        ? "You are eligible to attend. Proceeding with walk-in attendance."
        : "Attendance successfully recorded.",
    });
  } else if (result.status === "already") {
    const earlierDate = result.scannedAt ? new Date(result.scannedAt) : null;
    const earlierTimeStr = earlierDate && !Number.isNaN(earlierDate.getTime())
      ? earlierDate.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
      : "earlier";
    showResultBanner({
      type: "already",
      title: "Already checked in",
      name: sName,
      meta: metaText,
      note: `This student was already checked in at ${earlierTimeStr}.`,
    });
  } else if (result.status === "not_registered") {
    showResultBanner({
      type: "not-registered",
      title: "Not registered",
      name: sName,
      meta: metaText,
      note: "This student is not registered for this event.",
      allowWalkInAction: true,
      token: originalToken,
    });
  } else if (result.status === "not_found") {
    showResultBanner({
      type: "error",
      title: "Student not found",
      name: "",
      meta: sNum,
      note: "No student with this student number was found.",
    });
  } else if (result.status === "invalid_format") {
    showResultBanner({
      type: "error",
      title: "Invalid student number",
      name: "",
      meta: sNum,
      note: "Student number must follow the format 2023-00123-BN-0.",
    });
  } else if (result.status === "replaced") {
    showResultBanner({
      type: "replaced",
      title: "Replaced QR code",
      name: sName,
      meta: metaText,
      note: "This QR code was replaced. Ask the student to download their new one.",
    });
  } else {
    showResultBanner({
      type: "error",
      title: "Check-in notice",
      name: sName,
      meta: metaText,
      note: result.message || "Could not process this QR code.",
    });
  }
}

// Task 6: Manual Lookup
const STUDENT_NO_REGEX = /^\d{4}-\d{5}-BN-\d$/;

function formatStudentNo(val) {
  return String(val || "").trim().toUpperCase();
}

function clearManualSearch(clearInput = false) {
  if (manualSearchTimer) {
    clearTimeout(manualSearchTimer);
    manualSearchTimer = null;
  }
  manualSearchRequestId += 1;
  manualSearchMatches = [];
  manualSearchTerm = "";
  manualSearchEventId = null;
  manualSelectedStudentUid = "";
  if (clearInput && manualStudentNo) manualStudentNo.value = "";
  if (manualStudentNo) manualStudentNo.classList.remove("input-error");
  if (manualValidationError) {
    manualValidationError.hidden = true;
    manualValidationError.textContent = "";
  }
  if (manualSearchResult) {
    manualSearchResult.replaceChildren();
    manualSearchResult.className = "manual-search-result";
    manualSearchResult.hidden = true;
  }
  if (btnManualSubmit) btnManualSubmit.disabled = true;
}

function showManualSearchMessage(message, state = "") {
  if (!manualSearchResult) return;
  manualSearchResult.replaceChildren();
  manualSearchResult.className = "manual-search-result";
  if (state) manualSearchResult.classList.add(state);
  const messageRow = document.createElement("p");
  messageRow.className = "manual-search-message";
  messageRow.textContent = message;
  manualSearchResult.appendChild(messageRow);
  manualSearchResult.hidden = false;
}

function renderManualSearchResults(matches, term, eventId, preferredUid = "") {
  manualSearchMatches = matches;
  manualSearchTerm = term;
  manualSearchEventId = eventId;
  if (!manualSearchResult) return;
  manualSearchResult.replaceChildren();
  manualSearchResult.className = "manual-search-result";
  const availableMatches = matches.filter((student) => !student.checkedIn);
  const selectedStudent = availableMatches.find((student) =>
    String(student.uid) === String(preferredUid || manualSelectedStudentUid),
  );
  manualSelectedStudentUid = selectedStudent?.uid || "";

  if (matches.length === 0) {
    showManualSearchMessage(isWalkInAllowed
      ? "No registered student found. Enter their name below to check in as a walk-in."
      : "No registered student found. Search by student number or name.");
  } else {
    matches.forEach((student) => {
      const row = document.createElement("button");
      const isSelected = String(student.uid) === String(manualSelectedStudentUid);
      row.type = "button";
      row.className = "manual-search-result-row";
      row.dataset.manualStudentUid = student.uid;
      row.dataset.checkedIn = String(Boolean(student.checkedIn));
      row.setAttribute("aria-pressed", String(isSelected));
      row.disabled = student.checkedIn || manualCheckInInProgress ||
        currentEventReadOnly || Boolean(attendanceVerificationError) ||
        Boolean(getAttendanceScanBlockReason(
          currentEvents.find((event) => String(event.id) === String(eventId)),
        )) || eventIsReadOnly(
          currentEvents.find((event) => String(event.id) === String(eventId)),
        );
      const details = document.createElement("div");
      details.className = "manual-search-result-details";
      const name = document.createElement("span");
      name.className = "manual-search-result-name";
      name.textContent = student.name || "Student";
      const meta = document.createElement("span");
      meta.className = "manual-search-result-meta";
      meta.textContent = [
        student.studentNo,
        student.course,
        student.section,
        student.organization,
        student.studentNo ? "" : student.uid,
      ]
        .filter(Boolean)
        .join(" · ");
      const status = document.createElement("span");
      status.className = `manual-search-status ${student.checkedIn ? "already" : "registered"}`;
      status.textContent = student.checkedIn ? "Already checked in" : "Registered";
      details.append(name, meta);
      row.append(details, status);
      manualSearchResult.appendChild(row);
    });
    if (availableMatches.length > 1 && !selectedStudent) {
      const messageRow = document.createElement("p");
      messageRow.className = "manual-search-message";
      messageRow.textContent = "Select the registered student to check in, or continue typing to narrow your search.";
      manualSearchResult.appendChild(messageRow);
    } else if (availableMatches.length === 0) {
      const messageRow = document.createElement("p");
      messageRow.className = "manual-search-message";
      messageRow.textContent = "All matching students are already checked in.";
      manualSearchResult.appendChild(messageRow);
    }
  }

  manualSearchResult.hidden = false;
  const currentEvent = currentEvents.find((event) => String(event.id) === String(eventId));
  if (btnManualSubmit) {
    btnManualSubmit.disabled =
      manualCheckInInProgress ||
      !rtdb ||
      !auth?.currentUser ||
      String(currentEventId) !== String(eventId) ||
      currentEventReadOnly ||
      Boolean(attendanceVerificationError) ||
      Boolean(getAttendanceScanBlockReason(currentEvent)) ||
      eventIsReadOnly(currentEvent) ||
      !selectedStudent;
  }
}

async function loadManualRegistrationIndex(eventId) {
  const key = String(eventId);
  const cached = manualRegistrationCache.get(key);
  if (cached?.value && Date.now() - cached.loadedAt < 30000) return cached.value;
  if (cached?.promise) return cached.promise;

  const promise = (async () => {
    const [firestoreResult, legacyRealtimeResult, realtimeResult] = await Promise.allSettled([
      db
        ? getDocs(collection(db, "events", key, "registrations"))
        : Promise.reject(new Error("Firestore is unavailable.")),
      rtdb
        ? get(ref(rtdb, `registrations/${key}`))
        : Promise.reject(new Error("Realtime Database is unavailable.")),
      rtdb
        ? get(ref(rtdb, `eventRegistrations/${key}`))
        : Promise.reject(new Error("Realtime Database is unavailable.")),
    ]);
    const hasFirestoreData = firestoreResult.status === "fulfilled";
    const hasRealtimeData =
      legacyRealtimeResult.status === "fulfilled" ||
      realtimeResult.status === "fulfilled";
    if (!hasFirestoreData && !hasRealtimeData) {
      const failures = [
        firestoreResult.reason,
        legacyRealtimeResult.reason,
        realtimeResult.reason,
      ]
        .map((error) => error?.code || error?.message)
        .filter(Boolean)
        .join("; ");
      throw new Error(`Could not read event registrations. ${failures}`.trim());
    }
    if (firestoreResult.status === "rejected") {
      console.warn("[Scan Attendance] Firestore registration lookup failed:", firestoreResult.reason);
    }
    if (legacyRealtimeResult.status === "rejected" || realtimeResult.status === "rejected") {
      console.warn(
        "[Scan Attendance] One or more RTDB registration paths could not be loaded:",
        legacyRealtimeResult.status === "rejected"
          ? legacyRealtimeResult.reason
          : realtimeResult.reason,
      );
    }

    const firestoreRegistrations = firestoreResult.status === "fulfilled"
      ? firestoreResult.value.docs.map((registrationDocument) => ({
        ...registrationDocument.data(),
        id: registrationDocument.id,
        uid: registrationDocument.id,
      }))
      : [];
    const realtimeRegistrations = mergeRegistrationMapsByUid(
      legacyRealtimeResult.status === "fulfilled"
        ? legacyRealtimeResult.value.val() || {}
        : {},
      realtimeResult.status === "fulfilled"
        ? realtimeResult.value.val() || {}
        : {},
    );
    const mergedRegistrations = mergeRegistrationMapsByUid(
      firestoreRegistrations,
      realtimeRegistrations,
    );
    return {
      attendees: buildManualAttendeeIndex([], mergedRegistrations),
      hasPartialSourceFailure:
        firestoreResult.status === "rejected" ||
        legacyRealtimeResult.status === "rejected" ||
        realtimeResult.status === "rejected",
    };
  })();
  manualRegistrationCache.set(key, { promise });

  try {
    const value = await promise;
    manualRegistrationCache.set(key, { value, loadedAt: Date.now() });
    reconcileRegisteredCountFromRoster(key, value);
    return value;
  } catch (error) {
    manualRegistrationCache.delete(key);
    throw error;
  }
}

function reconcileRegisteredCountFromRoster(eventId, registrationIndex) {
  if (
    !db ||
    registrationIndex?.hasPartialSourceFailure ||
    String(currentEventId) !== String(eventId)
  ) return;

  const ownerUid = String(auth?.currentUser?.uid || "");
  if (!ownerUid || ownerUid !== String(organizerUid)) return;
  const activeCount = registrationIndex.attendees.length;
  const eventRef = doc(db, "events", String(eventId));

  void (async () => {
    try {
      const eventSnapshot = await getDoc(eventRef);
      if (
        !eventSnapshot.exists() ||
        String(currentEventId) !== String(eventId) ||
        String(auth?.currentUser?.uid || "") !== ownerUid ||
        ownerUid !== String(organizerUid)
      ) return;

      const eventData = eventSnapshot.data();
      const eventOrganizationCode = normalizeOrganizationCode(
        eventData.organizationCode || eventData.orgCode ||
        eventData.organizationId || eventData.orgId,
      );
      if (
        !eventIsOwnedByOrganizer(eventData) ||
        eventOrganizationCode !== organizerOrganizationCode
      ) return;

      const storedCount = Number(eventData.registeredCount);
      if (Number.isFinite(storedCount) && storedCount === activeCount) return;

      await updateDoc(eventRef, { registeredCount: activeCount });
      const eventIndex = currentEvents.findIndex((event) =>
        String(event.id) === String(eventId),
      );
      if (eventIndex >= 0) {
        currentEvents[eventIndex] = {
          ...currentEvents[eventIndex],
          registeredCount: activeCount,
        };
      }
    } catch (error) {
      console.warn("[Scan Attendance] Could not reconcile registeredCount from the participant roster:", {
        eventId: String(eventId),
        code: error?.code || "unknown",
        message: error?.message || String(error),
      });
    }
  })();
}

function titleCaseManualSearchTerm(term) {
  return String(term || "")
    .trim()
    .toLocaleLowerCase()
    .replace(/(^|\s)(\S)/g, (_, space, character) => `${space}${character.toLocaleUpperCase()}`);
}

async function findRegisteredProfiles(term, eventId, attendees) {
  const registeredUids = new Set(attendees.map((student) => String(student.uid)));
  if (!db || !registeredUids.size || term.length < 3) {
    return { attendees, hasPartialFailure: false };
  }

  const cacheKey = `${auth?.currentUser?.uid || ""}:${eventId}:${term}`;
  let cached = manualProfileSearchCache.get(cacheKey);
  if (!cached || Date.now() - cached.loadedAt >= 60000) {
    const isStudentNumberSearch = /\d/.test(term);
    const searchTerm = isStudentNumberSearch ? term : titleCaseManualSearchTerm(term);
    const nameTokens = searchTerm.split(/\s+/).filter(Boolean);
    const searchFields = isStudentNumberSearch
      ? ["studentNumber", "studentNo", "studentId"].map((field) => ({ field, term: searchTerm }))
      : [
          { field: "fullName", term: searchTerm },
          { field: "name", term: searchTerm },
          { field: "firstName", term: nameTokens[0] },
          { field: "lastName", term: nameTokens[nameTokens.length - 1] },
        ];
    const results = await Promise.allSettled(searchFields.map(({ field, term: fieldTerm }) => getDocs(query(
      collection(db, "users"),
      orderBy(field),
      startAt(fieldTerm),
      endAt(`${fieldTerm}\uf8ff`),
      limit(50),
    ))));
    const successfulResults = results.filter((result) => result.status === "fulfilled");
    if (!successfulResults.length) {
      throw results[0]?.reason || new Error("Could not search student profiles.");
    }
    cached = {
      profiles: successfulResults.flatMap((result) =>
        result.value.docs.map((profileDocument) => ({
          ...profileDocument.data(),
          uid: profileDocument.id,
        })),
      ),
      hasPartialFailure: successfulResults.length !== results.length,
      loadedAt: Date.now(),
    };
    manualProfileSearchCache.set(cacheKey, cached);
  }

  const registeredProfiles = cached.profiles.filter((profile) =>
    registeredUids.has(String(profile.uid)),
  );
  return {
    attendees: registeredProfiles.length
      ? buildManualAttendeeIndex([...attendees, ...registeredProfiles], {})
      : attendees,
    hasPartialFailure: cached.hasPartialFailure,
  };
}

async function searchManualStudents(term, eventId, requestId) {
  if (
    requestId !== manualSearchRequestId ||
    String(eventId || "") !== String(currentEventId || "") ||
    formatStudentNo(manualStudentNo?.value) !== term
  ) return;

  if (!eventId || (!db && !rtdb)) {
    if (manualValidationError) {
      manualValidationError.textContent = "Could not load this event's registrations. Please try again.";
      manualValidationError.hidden = false;
    }
    if (manualSearchResult) manualSearchResult.hidden = true;
    return;
  }

  try {
    const registrationIndex = await loadManualRegistrationIndex(eventId);
    if (
      requestId !== manualSearchRequestId ||
      String(eventId || "") !== String(currentEventId || "") ||
      formatStudentNo(manualStudentNo?.value) !== term
    ) return;

    const checkedInUids = new Set(
      currentAttendanceRows.map((row) => String(row.uid || "")),
    );
    let attendees = registrationIndex.attendees;
    let profileLookupHadPartialFailure = false;
    let matches = searchManualAttendees(attendees, term, checkedInUids);
    if (matches.length === 0 && attendees.length > 0) {
      const profileSearch = await findRegisteredProfiles(term, eventId, attendees);
      attendees = profileSearch.attendees;
      profileLookupHadPartialFailure = profileSearch.hasPartialFailure;
      if (
        requestId !== manualSearchRequestId ||
        String(eventId || "") !== String(currentEventId || "") ||
        formatStudentNo(manualStudentNo?.value) !== term
      ) return;
      matches = searchManualAttendees(attendees, term, checkedInUids);
    }
    renderManualSearchResults(matches, term, eventId);
    if (
      (registrationIndex.hasPartialSourceFailure || profileLookupHadPartialFailure) &&
      manualValidationError
    ) {
      manualValidationError.textContent =
        "Some registration or profile records could not be loaded. Search results may be incomplete.";
      manualValidationError.hidden = false;
    } else if (manualValidationError) {
      manualValidationError.hidden = true;
      manualValidationError.textContent = "";
    }
  } catch (error) {
    if (
      requestId !== manualSearchRequestId ||
      String(eventId || "") !== String(currentEventId || "") ||
      formatStudentNo(manualStudentNo?.value) !== term
    ) return;
    console.error("[Scan Attendance] Manual registration search failed:", error);
    if (manualValidationError) {
      const code = error?.code ? ` (${error.code})` : "";
      manualValidationError.textContent =
        `Could not search this event's registrations${code}. ${error?.message || "Please retry."}`;
      manualValidationError.hidden = false;
    }
    if (manualSearchResult) manualSearchResult.hidden = true;
    if (btnManualSubmit) btnManualSubmit.disabled = true;
  }
}

function runManualSearch(immediate = false) {
  const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
  const blockReason = attendanceVerificationError ||
    getAttendanceScanBlockReason(selectedEvent);
  if (!selectedEvent || blockReason) {
    applyAttendanceMode(selectedEvent || null);
    void stopCameraScanner();
    if (blockReason) showScanStatusToast(blockReason, "warning");
    return;
  }
  if (manualSearchTimer) {
    clearTimeout(manualSearchTimer);
    manualSearchTimer = null;
  }
  const term = formatStudentNo(manualStudentNo?.value);
  if (manualValidationError) {
    manualValidationError.hidden = true;
    manualValidationError.textContent = "";
  }
  manualStudentNo?.classList.remove("input-error");
  if (!term) {
    clearManualSearch();
    return;
  }

  manualSearchMatches = [];
  manualSearchTerm = term;
  manualSearchEventId = String(currentEventId || "");
  manualSelectedStudentUid = "";
  const requestId = ++manualSearchRequestId;
  const eventId = currentEventId;
  if (btnManualSubmit) btnManualSubmit.disabled = true;
  showManualSearchMessage("Searching registered students…", "is-loading");
  if (immediate) {
    searchManualStudents(term, eventId, requestId);
  } else {
    manualSearchTimer = window.setTimeout(() => {
      manualSearchTimer = null;
      searchManualStudents(term, eventId, requestId);
    }, 300);
  }
}

async function checkInManualSearchResult(student) {
  if (
    manualCheckInInProgress ||
    !student ||
    !currentEventId ||
    String(manualSearchEventId) !== String(currentEventId) ||
    String(manualSelectedStudentUid) !== String(student.uid) ||
    student.checkedIn
  ) return;

  const eventId = currentEventId;
  const currentEvent = currentEvents.find((event) => String(event.id) === String(eventId));
  const blockReason = attendanceVerificationError ||
    getAttendanceScanBlockReason(currentEvent);
  if (!currentEvent || blockReason) {
    applyAttendanceMode(currentEvent || null);
    if (blockReason) showScanStatusToast(blockReason, "warning");
    void stopCameraScanner();
    return;
  }
  if (currentEventReadOnly || eventIsReadOnly(currentEvent)) {
    if (currentEvent) applyAttendanceMode(currentEvent);
    return;
  }
  manualCheckInInProgress = true;
  if (btnManualSubmit) {
    btnManualSubmit.textContent = "Checking in...";
  }
  renderManualSearchResults(manualSearchMatches, manualSearchTerm, manualSearchEventId);
  if (manualValidationError) {
    manualValidationError.hidden = true;
    manualValidationError.textContent = "";
  }

  try {
    const lookupToken = student.studentNo || student.uid;
    const result = await handleLocalAttendanceProcessing(eventId, lookupToken, false, student);
    handleAttendanceResult(result, lookupToken);
    if (result.status === "ok" || result.status === "already") {
      renderManualSearchResults(
        manualSearchMatches.map((match) =>
          match.uid === student.uid ? { ...match, checkedIn: true } : match
        ),
        manualSearchTerm,
        manualSearchEventId,
      );
    } else if (result.status === "not_registered") {
      manualSearchMatches = [];
      showManualSearchMessage("No registered student found. Search by student number or name.");
    }
  } catch (error) {
    console.error("Manual check-in error:", error);
    if (manualValidationError) {
      const code = error?.code ? ` (${error.code})` : "";
      manualValidationError.textContent =
        `Could not record attendance${code}. ${error?.message || "Please retry."}`;
      manualValidationError.hidden = false;
    }
    showResultBanner({
      type: "error",
      title: "Lookup failed",
      name: student.name,
      meta: student.studentNo,
      note: error.message || "Could not record attendance for this student number.",
    });
  } finally {
    manualCheckInInProgress = false;
    if (btnManualSubmit) {
      btnManualSubmit.textContent = "Check In";
    }
    renderManualSearchResults(
      manualSearchMatches,
      manualSearchTerm,
      manualSearchEventId,
    );
  }
}

if (manualSearchResult) {
  manualSearchResult.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const resultButton = target?.closest("button[data-manual-student-uid]");
    if (!resultButton || resultButton.disabled) return;
    const student = manualSearchMatches.find((match) =>
      String(match.uid) === String(resultButton.dataset.manualStudentUid),
    );
    if (!student || student.checkedIn || manualCheckInInProgress) return;
    renderManualSearchResults(
      manualSearchMatches,
      manualSearchTerm,
      manualSearchEventId,
      student.uid,
    );
    Array.from(manualSearchResult.querySelectorAll("button[data-manual-student-uid]"))
      .find((button) => button.dataset.manualStudentUid === String(student.uid))
      ?.focus();
  });
}

if (manualStudentNo) {
  manualStudentNo.addEventListener("input", () => runManualSearch());
}

if (manualCheckInForm) {
  manualCheckInForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const selectedEvent = currentEvents.find((item) => String(item.id) === String(currentEventId));
    const blockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(selectedEvent);
    if (!selectedEvent || blockReason) {
      applyAttendanceMode(selectedEvent || null);
      if (blockReason) showScanStatusToast(blockReason, "warning");
      void stopCameraScanner();
      return;
    }
    const term = formatStudentNo(manualStudentNo?.value);
    const selectedStudent = manualSearchMatches.find((student) =>
      String(student.uid) === String(manualSelectedStudentUid) && !student.checkedIn,
    );
    if (
      term &&
      term === manualSearchTerm &&
      String(manualSearchEventId) === String(currentEventId) &&
      selectedStudent
    ) {
      void checkInManualSearchResult(selectedStudent);
    } else if (
      term &&
      term === manualSearchTerm &&
      manualSearchMatches.some((student) => !student.checkedIn)
    ) {
      if (manualValidationError) {
        manualValidationError.textContent = "Select one registered student from the search results before checking in.";
        manualValidationError.hidden = false;
      }
    } else {
      runManualSearch(true);
    }
  });
}

if (manualWalkInForm) {
  manualWalkInForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (manualCheckInInProgress) return;

    const eventId = currentEventId;
    const currentEvent = currentEvents.find((item) => String(item.id) === String(eventId));
    const blockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(currentEvent);
    if (!currentEvent || blockReason) {
      applyAttendanceMode(currentEvent || null);
      void stopCameraScanner();
      if (manualWalkInError) {
        manualWalkInError.textContent = blockReason ||
          "This event is no longer open for attendance scanning.";
        manualWalkInError.hidden = false;
      }
      if (blockReason) showScanStatusToast(blockReason, "warning");
      return;
    }
    const studentNo = formatStudentNo(manualWalkInStudentNo?.value);
    if (!isWalkInAllowed) {
      if (manualWalkInError) {
        manualWalkInError.textContent = "Enable Allow walk-ins before checking in a walk-in attendee.";
        manualWalkInError.hidden = false;
      }
      return;
    }
    if (!studentNo || !STUDENT_NO_REGEX.test(studentNo)) {
      if (manualWalkInError) {
        manualWalkInError.textContent = "Enter a valid student number to look up the attendee's account.";
        manualWalkInError.hidden = false;
      }
      manualWalkInStudentNo?.focus();
      return;
    }
    if (!eventId || !rtdb || !auth?.currentUser) {
      if (manualWalkInError) {
        manualWalkInError.textContent = "Select an active event and sign in before recording attendance.";
        manualWalkInError.hidden = false;
      }
      return;
    }

    manualCheckInInProgress = true;
    if (btnManualWalkInSubmit) {
      btnManualWalkInSubmit.disabled = true;
      btnManualWalkInSubmit.textContent = "Checking in...";
    }
    if (manualWalkInError) {
      manualWalkInError.hidden = true;
      manualWalkInError.textContent = "";
    }

    try {
      const result = await handleLocalAttendanceProcessing(eventId, studentNo, true);
      if (String(currentEventId) === String(eventId)) {
        handleAttendanceResult(result, studentNo);
        if (result.status !== "ok" && manualWalkInError) {
          manualWalkInError.textContent = result.status === "already"
            ? "This attendee has already been checked in."
            : result.status === "not_found"
              ? "No student account matches this student number. Walk-ins require an existing account."
              : "Could not record this walk-in. Please check the student number and try again.";
          manualWalkInError.hidden = false;
        }
      }
    } catch (error) {
      console.error("Manual walk-in check-in error:", error);
      if (manualWalkInError) {
        const code = error?.code ? ` (${error.code})` : "";
        manualWalkInError.textContent =
          `Could not record this walk-in${code}. ${error?.message || "Please retry."}`;
        manualWalkInError.hidden = false;
      }
      showResultBanner({
        type: "error",
        title: "Walk-in check-in failed",
        name: "",
        meta: studentNo,
        note: error.message || "Could not record this walk-in.",
      });
    } finally {
      manualCheckInInProgress = false;
      if (btnManualWalkInSubmit) {
        btnManualWalkInSubmit.textContent = "Check in walk-in";
      }
      const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
      applyAttendanceMode(selectedEvent || null);
    }
  });
}

// App Initialization
async function initApp() {
  if (eventsRefreshTimer) clearInterval(eventsRefreshTimer);
  await loadEventsList();
  eventsRefreshTimer = window.setInterval(() => {
    const selectedEvent = currentEvents.find((event) => String(event.id) === String(currentEventId));
    const blockReason = attendanceVerificationError ||
      getAttendanceScanBlockReason(selectedEvent);
    if (selectedEvent && blockReason) {
      applyAttendanceMode(selectedEvent);
      void stopCameraScanner();
      if (cameraStatus === "running") {
        showScanStatusToast(blockReason, "warning");
      }
    }
    loadEventsList();
  }, 60000);
}
