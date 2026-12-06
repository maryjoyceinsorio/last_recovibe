import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  ref,
  onValue,
  off,
  get,
  remove,
  set,
  update,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  updateDoc,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  deleteObject,
  getDownloadURL,
  getStorage,
  ref as storageRef,
  uploadBytes,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import {
  auth,
  authReady,
  db,
  rtdb,
  functions,
} from "../UserStudent/firebaseConfig.js";
import {
  getEventStage,
  isFullyApproved as isEventFullyApproved,
} from "../eventWorkflow.js";
import { eventBoundaryMillis } from "./eventOrganizerDashboardDates.js";
import { eventBelongsToCurrentAccount } from "./eventOrganizerOwnership.js";
import { recordCalendarEventOverride } from "../calendarEventVisibility.mjs";

(() => {
  "use strict";

  const eventTableBody = document.getElementById("eventTableBody");
  const todayElement = document.getElementById("organizerToday");
  let authResolving = true;
  let authUnauthenticated = false;
  let organizerId = "";
  let organizerEvents = [];
  let eventDataById = new Map();
  let firestoreEventsById = new Map();
  let draftsById = new Map();
  const firestoreEventUnsubscribers = [];
  const deletedFirestoreEventIds = new Set();
  let activeIndexListenerRef = null;
  let activeDraftsListenerRef = null;
  let indexLoaded = false;
  let draftsLoaded = false;
  let firestoreEventsLoaded = false;
  let loadErrorOccurred = false;
  let pageLoadSignaled = false;
  let missingEventTimeout = null;
  const activeEventListeners = new Map();
  const approvalsMap = new Map();
  const firestoreApprovalsById = new Map();
  const activeApprovalListeners = new Map();
  let activeEventsListenerRef = null;
  const realtimeDatabaseConfigured = Boolean(rtdb?.app?.options?.databaseURL);
  const firestoreDb = db;
  const approvalNoteForDisplay = (note) =>
    note === "Automatically bypassed because no venue conflict was found."
      ? "Automatically waived because no venue conflict was detected."
      : note;

  function signalMyEventsPageReady() {
    if (pageLoadSignaled) return;
    pageLoadSignaled = true;
    window.dispatchEvent(new Event("page-data-ready"));
  }

  function logMyEventsError(context, error, details = {}) {
    console.error(`[My Events] ${context}`, {
      ...details,
      code: error?.code || "unknown",
      message: error?.message || String(error),
      stack: error?.stack || "",
    }, error);
  }

  function recordCalendarEventChange(eventId, status, isDeleted = false) {
    try {
      recordCalendarEventOverride(eventId, { status, isDeleted });
      window.dispatchEvent(new Event("recovibeCalendarEventsChanged"));
      return true;
    } catch (error) {
      console.warn("[My Events] Could not publish the calendar event change:", error);
      return false;
    }
  }

  function removeStoredCalendarEvent(eventId) {
    const keys = [
      "recovibePublicEvents",
      "recovibeOrganizerEvents",
      "recovibeTeacherEvents",
    ];
    let succeeded = true;
    keys.forEach((key) => {
      try {
        const stored = JSON.parse(localStorage.getItem(key) || "[]");
        if (!Array.isArray(stored)) return;
        const remaining = stored.filter((event) =>
          String(event?.eventId || event?.id || "") !== String(eventId),
        );
        if (remaining.length !== stored.length) {
          localStorage.setItem(key, JSON.stringify(remaining));
        }
      } catch (error) {
        succeeded = false;
        console.warn(`[My Events] Could not remove ${eventId} from ${key}:`, error);
      }
    });
    return succeeded;
  }

  async function removeRealtimeEventCopies(eventId, uid) {
    if (!rtdb) return [];
    const paths = [
      `events/${eventId}`,
      `publicEvents/${eventId}`,
      `organizerEvents/${uid}/${eventId}`,
    ];
    const results = await Promise.all(paths.map(async (path) => {
      try {
        await remove(ref(rtdb, path));
        return null;
      } catch (error) {
        console.error(`[My Events] Could not remove RTDB calendar record ${path}:`, error);
        return { path, error };
      }
    }));
    return results.filter(Boolean);
  }

  async function updateRealtimeCalendarCopies(eventId, status, now = Date.now()) {
    if (!rtdb) return [];
    const paths = [`events/${eventId}`, `publicEvents/${eventId}`];
    const failures = [];
    for (const path of paths) {
      try {
        const eventRef = ref(rtdb, path);
        const snapshot = await get(eventRef);
        if (!snapshot.exists()) continue;
        await update(eventRef, {
          status,
          approvalStatus: status,
          published: false,
          isPublished: false,
          cancelledAt: now,
          updatedAt: now,
        });
      } catch (error) {
        console.error(`[My Events] Could not update RTDB calendar record ${path}:`, error);
        failures.push({ path, error });
      }
    }
    return failures;
  }

  const searchInput = document.getElementById("eventSearch");
  const dateFilter = document.getElementById("eventDateFilter");
  const eventResultsCount = document.getElementById("eventResultsCount");

  // Approval Tracker Modal DOM Elements
  const trackerModalOverlay = document.getElementById("trackerModalOverlay");
  const trackerBackdrop = document.getElementById("trackerBackdrop");
  const btnTrackerClose = document.getElementById("btnTrackerClose");
  const trackerHeaderTitle = document.getElementById("trackerHeaderTitle");
  const trackerSubmittedDate = document.getElementById("trackerSubmittedDate");
  const trackerFacultyInCharge = document.getElementById("trackerFacultyInCharge");
  const trackerTimeline = document.getElementById("trackerTimeline");
  const trackerNotesList = document.getElementById("trackerNotesList");
  const trackerHistoryList = document.getElementById("trackerHistoryList");
  const trackerNextLine = document.getElementById("trackerNextLine");
  const trackerDocsList = document.getElementById("trackerDocsList");
  const trackerCancelledNotice = document.getElementById("trackerCancelledNotice");
  const trackerCancelledStatus = document.getElementById("trackerCancelledStatus");
  const trackerCancelledNoticeText = document.getElementById("trackerCancelledNoticeText");
  const trackerReplaceForm = document.getElementById("trackerReplaceForm");
  const trackerReplaceFile = document.getElementById("trackerReplaceFile");
  const trackerReplaceFileError = document.getElementById("trackerReplaceFileError");
  const btnTrackerReplaceConfirm = document.getElementById("btnTrackerReplaceConfirm");
  const btnTrackerReplaceCancel = document.getElementById("btnTrackerReplaceCancel");
  const trackerCancelReasonOverlay = document.getElementById("trackerCancelReasonOverlay");
  const trackerCancelReasonInput = document.getElementById("trackerCancelReasonInput");
  const trackerCancelReasonFeedback = document.getElementById("trackerCancelReasonFeedback");
  const trackerCancelReasonBack = document.getElementById("trackerCancelReasonBack");
  const trackerCancelReasonSubmit = document.getElementById("trackerCancelReasonSubmit");
  const btnTrackerCancel = document.getElementById("btnTrackerCancel");
  const btnTrackerResubmit = document.getElementById("btnTrackerResubmit");
  const btnTrackerPublish = document.getElementById("btnTrackerPublish");
  const btnTrackerReschedule = document.getElementById("btnTrackerReschedule");
  const btnTrackerEdit = document.getElementById("btnTrackerEdit");
  const btnTrackerDelete = document.getElementById("btnTrackerDelete");
  const btnTrackerScan = document.getElementById("btnTrackerScan");
  const approvalReceiptModal = document.getElementById("approvalReceiptModal");
  const approvalReceiptDialog = document.getElementById("approvalReceiptDialog");
  const approvalReceiptClose = document.getElementById("approvalReceiptClose");
  const approvalReceiptPrint = document.getElementById("approvalReceiptPrint");
  const approvalReceiptReference = document.getElementById("approvalReceiptReference");
  const approvalReceiptDetails = document.getElementById("approvalReceiptDetails");
  const approvalReceiptTrail = document.getElementById("approvalReceiptTrail");

  let activeTrackingEventId = null;
  let activeReplacingFileId = null;
  let pendingCancellationEventId = null;
  let cancellationReasonReturnFocus = null;
  let cancelledEventExpiryTimer = null;
  let approvalReceiptReturnFocus = null;
  let approvalReceiptPreviousOverflow = "";
  const storage = auth ? getStorage(auth.app) : null;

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

  function normalizeStatus(status) {
    const raw = String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (["pending approval", "under review", "in review", "reviewing", "submitted"].includes(raw)) return "pending";
    if (["needs revision", "revision requested", "changes requested", "revision", "rev"].includes(raw)) return "revision";
    if (["rejected", "reject", "rej"].includes(raw)) return "rejected";
    if (["complete", "completed"].includes(raw)) return "completed";
    if (["approve", "fully approved", "ready to publish", "ok", "done"].includes(raw)) return "approved";
    if (["live", "published live"].includes(raw)) return "published";
    if (raw === "canceled") return "cancelled";
    return raw;
  }

  function hasTrueFlag(value) {
    return value === true || value === 1 || ["true", "yes", "1"].includes(String(value ?? "").trim().toLowerCase());
  }

  function getEventStatusValues(event) {
    return [
      event.status,
      event.approvalStatus,
      event.approval_status,
      event.adminStatus,
      event.admin_status,
      event.adminApprovalStatus,
      event.approvalState,
      event.approval_state,
      event.reviewStatus,
      event.publicationStatus,
      event.moderationStatus,
      event.eventStatus,
      event.isApproved,
      event.approved,
      event.published,
      event.approval?.approvalStatus,
      event.approval?.status,
      event.approval?.state,
      event.admin?.status,
      event.review?.status,
      event.moderation?.status,
      event.approvalData?.status,
    ]
      .filter((status) => status !== null && status !== undefined && status !== "")
      .map(normalizeStatus);
  }

  function isPendingReviewStatus(status) {
    const raw = String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    return ["pending", "submitted", "pending approval", "under review", "in review", "for revision"]
      .includes(raw) || normalizeStatus(raw) === "pending";
  }

  function parseScheduleDate(value) {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
    }

    if (value && typeof value.toDate === "function") {
      const date = value.toDate();
      return date instanceof Date && !Number.isNaN(date.getTime())
        ? new Date(date.getTime())
        : null;
    }

    if (typeof value === "number" && Number.isFinite(value)) {
      const milliseconds = Math.abs(value) < 1e12 ? value * 1000 : value;
      const date = new Date(milliseconds);
      return Number.isNaN(date.getTime()) ? null : date;
    }

    if (value && typeof value === "object") {
      const seconds = Number(value.seconds ?? value._seconds);
      if (!Number.isFinite(seconds)) return null;
      const nanoseconds = Number(value.nanoseconds ?? value._nanoseconds ?? 0);
      const milliseconds = seconds * 1000 +
        (Number.isFinite(nanoseconds) ? nanoseconds / 1e6 : 0);
      const date = new Date(milliseconds);
      return Number.isNaN(date.getTime()) ? null : date;
    }

    const text = String(value ?? "").trim();
    if (!text) return null;
    const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[T\s])/.exec(text);
    if (dateOnly) {
      const date = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
      return date.getFullYear() === Number(dateOnly[1]) &&
        date.getMonth() === Number(dateOnly[2]) - 1 &&
        date.getDate() === Number(dateOnly[3])
        ? date
        : null;
    }
    if (/^\d{10,13}$/.test(text)) {
      const numeric = Number(text);
      const date = new Date(Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function parseScheduleTime(value) {
    let date = null;
    if (value instanceof Date || (value && typeof value.toDate === "function")) {
      date = parseScheduleDate(value);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      date = parseScheduleDate(value);
    } else if (value && typeof value === "object") {
      date = parseScheduleDate(value);
    } else {
      const text = String(value ?? "").trim();
      const fullDateTime = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]/.test(text);
      if (fullDateTime) {
        const parsed = new Date(text);
        date = Number.isNaN(parsed.getTime()) ? null : parsed;
      }
      if (!date) {
        const match = /(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2}))?\s*(a\.?m\.?|p\.?m\.?)?/i.exec(text);
        if (!match) return null;
        let hours = Number(match[1]);
        const minutes = Number(match[2] || 0);
        const seconds = Number(match[3] || 0);
        const meridiem = (match[4] || "").toLowerCase().replace(/\./g, "");
        if (minutes > 59 || seconds > 59) return null;
        if (meridiem) {
          if (hours < 1 || hours > 12) return null;
          hours = (hours % 12) + (meridiem === "pm" ? 12 : 0);
        } else if (hours > 23) {
          return null;
        }
        return { hours, minutes, seconds };
      }
    }
    if (!date) return null;
    return {
      hours: date.getHours(),
      minutes: date.getMinutes(),
      seconds: date.getSeconds(),
    };
  }

  function getEventBoundaryDateTimeMillis(event, boundary) {
    try {
      const schedule = event.schedule && typeof event.schedule === "object"
        ? event.schedule
        : {};
      const isStart = boundary === "start";
      const dateValues = isStart
        ? [
            event.startDate,
            event.eventDate,
            event.date,
            event.dateISO,
            event.dateStart,
            schedule.startDate,
            schedule.date,
          ]
        : [
            event.endDate,
            event.eventDate,
            event.date,
            event.dateISO,
            event.dateEnd,
            schedule.endDate,
            schedule.date,
          ];
      let date = null;
      for (const value of dateValues) {
        if (value === null || value === undefined || value === "") continue;
        try {
          date = parseScheduleDate(value);
        } catch (error) {
          logMyEventsError(`Could not parse an event ${boundary} date candidate`, error, {
            eventId: event.eventId || event.id || "unknown",
          });
        }
        if (date) break;
      }
      if (!date) return null;

      const times = isStart
        ? [
            event.startTime,
            event.timeStart,
            schedule.startTime,
            schedule.timeStart,
            schedule.start,
          ]
        : [
            event.endTime,
            event.timeEnd,
            schedule.endTime,
            schedule.timeEnd,
            schedule.end,
          ];
      const availableTimes = times.filter((value) =>
        value !== null && value !== undefined && value !== "",
      );

      if (!availableTimes.length) {
        date.setHours(23, 59, 59, 0);
      } else {
        let time = null;
        for (const value of availableTimes) {
          try {
            time = parseScheduleTime(value);
          } catch (error) {
            logMyEventsError(`Could not parse an event ${boundary} time candidate`, error, {
              eventId: event.eventId || event.id || "unknown",
            });
          }
          if (time) break;
        }
        if (!time) {
          logMyEventsError(`Could not parse an event ${boundary} time`, new Error("Invalid time."), {
            eventId: event.eventId || event.id || "unknown",
            time: availableTimes[0],
          });
          return null;
        }
        date.setHours(time.hours, time.minutes, time.seconds, 0);
      }

      return Number.isNaN(date.getTime()) ? null : date.getTime();
    } catch (error) {
      logMyEventsError(`Could not parse an event ${boundary} date and time`, error, {
        eventId: event?.eventId || event?.id || "unknown",
      });
      return null;
    }
  }

  function getEventStartDateTimeMillis(event) {
    return getEventBoundaryDateTimeMillis(event, "start");
  }

  function getEventEndDateTimeMillis(event) {
    return getEventBoundaryDateTimeMillis(event, "end");
  }

  function hasPublishedEventMarker(event, statuses = getEventStatusValues(event)) {
    return statuses.some((status) => ["published", "completed"].includes(status)) ||
      event.isPublished === true ||
      event.published === true;
  }

  function isEventExpired(event) {
    try {
      const statuses = getEventStatusValues(event);
      if (statuses.includes("expired")) return true;
      if (statuses.includes("cancelled")) {
        return getCancelledRescheduleWindow(event).isExpired;
      }

      const hasPendingReviewStatus = statuses.some(isPendingReviewStatus);
      const isFullyApprovedEvent = isFullyApproved(event);
      const hasNonPendingStatus = statuses.some((status) =>
        [
          "approved",
          "published",
          "cancelled",
          "rejected",
          "disapproved",
          "draft",
          "completed",
          "deleted",
          "rescheduled",
          "ongoing",
          "active",
          "live",
        ]
          .includes(status),
      ) || [
        event.approved,
        event.isApproved,
        event.published,
        event.isPublished,
        event.isLive,
        event.deleted,
        event.isDeleted,
      ].some(hasTrueFlag) || isFullyApprovedEvent;

      if (hasPendingReviewStatus && !hasNonPendingStatus) {
        const eventStart = getEventStartDateTimeMillis(event);
        if (eventStart !== null && Date.now() >= eventStart) return true;
      }

      const hasApprovedStatus = statuses.includes("approved") || isFullyApprovedEvent;
      const hasConflictingStatus = statuses.some((status) =>
        [
          "published",
          "cancelled",
          "rejected",
          "disapproved",
          "draft",
          "deleted",
          "rescheduled",
          "ongoing",
          "active",
          "live",
        ]
          .includes(status),
      );
      const isApprovedButUnpublished = hasApprovedStatus &&
        (!hasPendingReviewStatus || isFullyApprovedEvent) &&
        !hasConflictingStatus &&
        !hasPublishedEventMarker(event, statuses) &&
        event.isPublished !== true;
      if (!isApprovedButUnpublished) return false;

      const eventEnd = getEventEndDateTimeMillis(event);
      return eventEnd !== null && Date.now() >= eventEnd;
    } catch (error) {
      logMyEventsError("Could not determine whether an event is expired", error, {
        eventId: event?.eventId || event?.id || "unknown",
      });
      return false;
    }
  }

  function isEventCompleted(event) {
    try {
      const statuses = getEventStatusValues(event);
      const disallowedStatuses = [
        "cancelled",
        "rejected",
        "disapproved",
        "draft",
        "pending",
        "revision",
        "expired",
        "deleted",
      ];
      const hasDisallowedStatus = statuses.some((status) =>
        disallowedStatuses.includes(status) || isPendingReviewStatus(status),
      );
      const hasDisallowedFlag = [
        event.cancelled,
        event.canceled,
        event.deleted,
        event.isDeleted,
        event.isDraft,
        event.draft,
      ].some(hasTrueFlag);
      if (hasDisallowedStatus || hasDisallowedFlag) return false;

      const isApprovedWithoutPublishing = statuses.includes("approved") &&
        !hasPublishedEventMarker(event, statuses);
      if (isApprovedWithoutPublishing || !hasPublishedEventMarker(event, statuses)) {
        return false;
      }

      const eventEnd = getEventEndDateTimeMillis(event);
      return eventEnd !== null && Date.now() >= eventEnd;
    } catch (error) {
      logMyEventsError("Could not determine whether an event is completed", error, {
        eventId: event?.eventId || event?.id || "unknown",
      });
      return false;
    }
  }

  function buildFirestoreApproval(event) {
    const safeEvent = event && typeof event === "object" ? event : {};
    const workflow = getEventStage(safeEvent);
    const standardStages = [
      { key: "org_adv", label: "Organization Adviser", aliases: ["org_adv", "org adviser", "organization adviser", "organization adviser review", "migs", "michael anjelo miguel"] },
      { key: "sir_abelida", label: "Laboratory Head, Property Custodian, Administrative Officer", aliases: ["sir_abelida", "abelidads", "abelida", "sir abelida", "gerino abelida", "gerino abelida jr", "laboratory head", "property custodian", "administrative officer", "laboratory head property custodian administrative officer"] },
      { key: "hap", label: "Head of Academic Programs, QAC Coordinator", aliases: ["hap", "archong", "archie", "archie arevalo", "head of academic programs", "qac coordinator", "head of academic programs qac coordinator"] },
      { key: "osas", label: "Office of Student Affairs and Services", aliases: ["osas", "cheryl joyce jurado", "joyce"] },
    ];
    const sourceStages = safeEvent.approvalStages;
    const stageEntries = Array.isArray(sourceStages)
      ? sourceStages.flatMap((stage, index) =>
          stage && typeof stage === "object" && !Array.isArray(stage)
            ? [[String(stage.id || stage.key || index), stage]]
            : [],
        )
      : sourceStages && typeof sourceStages === "object"
        ? Object.entries(sourceStages).filter(([, stage]) =>
            stage && typeof stage === "object" && !Array.isArray(stage),
          )
        : [];
    const normalizeKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const approvalHistory = Array.isArray(safeEvent.approvalHistory)
      ? safeEvent.approvalHistory.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
      : [];
    const overallStatusValues = getEventStatusValues(safeEvent);
    const members = {};

    (Array.isArray(workflow?.stages) ? workflow.stages : [])
      .filter((stageState) => stageState && typeof stageState === "object")
      .forEach((stageState) => {
      const stageKey = String(stageState.key || stageState.id || "").trim();
      if (!stageKey) return;
      const standardStage = standardStages.find((candidate) => candidate.key === stageKey);
      const stage = standardStage || {
        key: stageKey,
        label: String(stageState.label || stageState.name || stageKey),
        aliases: [],
      };
      const aliases = [
        ...(Array.isArray(stage.aliases) ? stage.aliases : []),
        ...(Array.isArray(stageState.aliases) ? stageState.aliases : []),
        stage.key,
        stage.label,
        stageState.id,
        stageState.name,
        stageState.label,
      ]
        .map(normalizeKey)
        .filter(Boolean);
      const source = stageEntries.find(([id, candidate]) =>
        [id, candidate.id, candidate.key, candidate.label, candidate.name,
          ...(Array.isArray(candidate.aliases) ? candidate.aliases : [])]
          .map(normalizeKey)
          .some((value) => value && aliases.includes(value)),
      )?.[1] || {};
      const assignments = safeEvent.approverAssignments &&
        typeof safeEvent.approverAssignments === "object" &&
        !Array.isArray(safeEvent.approverAssignments)
        ? safeEvent.approverAssignments
        : {};
      const assignment = assignments[stage.key] && typeof assignments[stage.key] === "object"
        ? assignments[stage.key]
        : {};
      const hasApprover = [
        source.reviewerUid,
        source.assignedReviewerUid,
        source.approverUid,
        source.assignedUid,
        source.uid,
        source.reviewerEmail,
        source.assignedReviewerEmail,
        source.approverEmail,
        source.assignedEmail,
        assignment.reviewerUid,
        assignment.approverUid,
        assignment.uid,
        assignment.reviewerEmail,
        assignment.approverEmail,
        assignment.email,
        safeEvent[`${stage.key}ReviewerUid`],
        safeEvent[`${stage.key}ApproverUid`],
        safeEvent[`${stage.key}ReviewerEmail`],
        safeEvent[`${stage.key}ApproverEmail`],
      ].some((value) => String(value || "").trim());
      const historyEntry = stageState.approvedEntry;
      const status = stageState.state === "approved"
        ? "ok"
        : stageState.state === "current" && hasApprover
          ? "review"
          : "wait";
      members[stage.key] = {
        key: stage.key,
        label: stage.label || stageState.label || stageState.name || stage.key,
        step: stageState.step,
        status,
        note: stageState.state === "current" && !hasApprover
          ? "No approver assigned"
          : approvalNoteForDisplay(historyEntry?.note || ""),
        updatedAt: historyEntry?.timestamp || historyEntry?.at || historyEntry?.createdAt || null,
        approvedByName: historyEntry?.decidedByName || historyEntry?.by || "",
      };
    });

    const files = {};
    (Array.isArray(safeEvent.approvalDocuments) ? safeEvent.approvalDocuments : [])
      .filter((file) => file && typeof file === "object" && !Array.isArray(file))
      .forEach((file, index) => {
      files[file.id || `firestore-file-${index}`] = {
        ...file,
        id: file.id || `firestore-file-${index}`,
        name: file.name || "Attached document",
        status: file.status || "ok",
      };
    });
    if (safeEvent.adminDocuments) {
      files.adminDocuments = {
        id: "adminDocuments",
        name: "Admin documents",
        path: safeEvent.adminDocuments,
        status: "ok",
      };
    }

    const status = workflow.isFullyApproved
      ? "approved"
      : overallStatusValues.find((value) =>
      ["published", "completed", "cancelled", "rejected", "revision"].includes(value),
    ) || overallStatusValues.find((value) => value !== "approved") || "pending";

    return {
      submittedAt: resolveApprovalSubmittedAt(safeEvent),
      members,
      files,
      history: approvalHistory,
      currentStep: workflow.currentStageIndex,
      status,
    };
  }

  function formatDisplayStatus(status) {
    const norm = normalizeStatus(status);
    if (norm === "expired") return "Expired";
    if (norm === "pending") return "Pending";
    if (norm === "revision") return "Needs Revision";
    if (norm === "approved") return "Approved";
    if (norm === "published") return "Published";
    if (norm === "completed") return "Completed";
    if (norm === "cancelled") return "Cancelled";
    if (norm === "rejected") return "Rejected";
    if (norm === "draft") return "Draft";
    return status || "Draft";
  }

  function getStatusClass(status) {
    const norm = normalizeStatus(status);
    if (norm === "expired") return "expired";
    if (norm === "pending") return "pending";
    if (norm === "revision") return "needs-revision";
    if (norm === "approved") return "approved";
    if (norm === "published") return "published";
    if (norm === "completed") return "completed";
    if (norm === "cancelled") return "cancelled";
    if (norm === "rejected") return "rejected";
    return norm === "draft" ? "draft" : "pending";
  }

  function normalizeDateValue(value) {
    if (value?.toDate) {
      try {
        return value.toDate().toISOString();
      } catch (error) {
        logMyEventsError("Could not normalize a Firestore date value", error);
        return "";
      }
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "" : value.toISOString();
    }
    return value || "";
  }

  function getEventDate(event) {
    return normalizeDateValue(
      event.dateISO ||
        event.eventDate ||
        event.date ||
        event.dateStart ||
        event.schedule?.date ||
        event.schedule?.startDate ||
        event.startAt,
    );
  }

  function getScheduleDisplay(event) {
    const schedule = event.schedule;
    const scheduleText = typeof schedule === "string" ? schedule : "";
    const timeText = typeof event.time === "string" ? event.time : "";
    const startTime =
      event.timeStart ||
      event.startTime ||
      schedule?.timeStart ||
      schedule?.startTime ||
      schedule?.start;
    const endTime =
      event.timeEnd ||
      event.endTime ||
      schedule?.timeEnd ||
      schedule?.endTime ||
      schedule?.end;
    return (
      timeText ||
      scheduleText ||
      [startTime, endTime].filter(Boolean).join(" - ") ||
      (typeof schedule?.time === "string" ? schedule.time : "") ||
      "Time TBA"
    );
  }

  function formatDate(dateValue, fallback = "Date TBA") {
    if (!dateValue) return fallback;
    const dateText = String(dateValue);
    const date = new Date(dateText.includes("T") ? dateText : `${dateText.substring(0, 10)}T00:00:00`);
    if (Number.isNaN(date.getTime())) return fallback;
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  function formatDateTime(ts) {
    if (!ts) return "";
    const date = toApprovalDate(ts);
    if (!date) return "";
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function isCompletedTrackerStep(status) {
    const normalized = String(status || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    return ["ok", "approved", "approvedandforwarded", "forwarded", "reviewed", "complete", "completed", "done"]
      .includes(normalized);
  }

  function formatApprovalStageDisplayTitle(value) {
    const title = String(value || "").trim();
    if (!title || /^(submitted|finish)$/i.test(title) || /(?:^|\s)review$/i.test(title)) {
      return title;
    }
    return `${title} Review`;
  }

  function toApprovalDate(value) {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (value && typeof value.toDate === "function") {
      const date = value.toDate();
      return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
    }
    if (value && typeof value === "object") {
      const seconds = Number(value.seconds ?? value._seconds);
      if (Number.isFinite(seconds)) {
        const nanoseconds = Number(value.nanoseconds ?? value._nanoseconds ?? 0);
        const date = new Date(seconds * 1000 + (Number.isFinite(nanoseconds) ? nanoseconds / 1e6 : 0));
        return Number.isNaN(date.getTime()) ? null : date;
      }
      return null;
    }
    if (typeof value === "number" || (typeof value === "string" && /^\d{10,13}$/.test(value.trim()))) {
      const numericValue = Number(value);
      const milliseconds = Math.abs(numericValue) < 1e12 ? numericValue * 1000 : numericValue;
      const date = new Date(milliseconds);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    if (typeof value === "string" && value.trim()) {
      const date = new Date(value.trim());
      return Number.isNaN(date.getTime()) ? null : date;
    }
    return null;
  }

  const CANCELLED_RESCHEDULE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

  function getCancelledRescheduleWindow(event, now = Date.now()) {
    const cancelledAt = toApprovalDate(event?.cancelledAt) ||
      toApprovalDate(event?.updatedAt);
    if (!cancelledAt) {
      return {
        expiresAt: null,
        remainingDays: null,
        isExpired: false,
      };
    }

    const expiresAt = cancelledAt.getTime() + CANCELLED_RESCHEDULE_WINDOW_MS;
    const remainingMs = expiresAt - now;
    return {
      expiresAt,
      remainingDays: remainingMs > 0
        ? Math.ceil(remainingMs / DAY_IN_MILLISECONDS)
        : 0,
      isExpired: remainingMs <= 0,
    };
  }

  function cancelledRescheduleWindowMessage(window) {
    if (window.remainingDays === null) {
      return "Must be rescheduled within 7 days of cancellation.";
    }
    return `Must be rescheduled within 7 days of cancellation · ${window.remainingDays} day${window.remainingDays === 1 ? "" : "s"} remaining.`;
  }

  function resolveApprovalSubmittedAt(event, approval = {}) {
    const candidates = [
      approval.approvalSubmittedAt,
      approval.submittedAt,
      approval.dateSubmitted,
      approval.submittedDate,
      approval.submissionDate,
      event.approvalSubmittedAt,
      event.submittedAt,
      event.dateSubmitted,
      event.submittedDate,
      event.submissionDate,
      event.approval?.submittedAt,
      event.approval?.dateSubmitted,
      event.approval?.submittedDate,
      event.approvalData?.submittedAt,
      event.approvalData?.dateSubmitted,
      event.approvalData?.submittedDate,
      event.createdAt,
      approval.createdAt,
      event.updatedAt,
      approval.updatedAt,
    ];
    for (const candidate of candidates) {
      const date = toApprovalDate(candidate);
      if (date) return date;
    }
    return null;
  }

  function getEffectiveStatus(event) {
    if (isEventExpired(event)) return "expired";
    if (isEventCompleted(event)) return "completed";

    const firestoreStatuses = getEventStatusValues(event);
    const eventStatus = firestoreStatuses[0] || "";
    if (firestoreStatuses.includes("draft") || hasTrueFlag(event.draft) || hasTrueFlag(event.isDraft)) {
      return "draft";
    }

    const inactiveStatus = firestoreStatuses.find((status) =>
      ["cancelled", "rejected", "disapproved", "deleted"].includes(status),
    );
    if (inactiveStatus) return inactiveStatus;

    if (firestoreStatuses.some(isPendingReviewStatus)) return "pending";

    const approval = getApprovalForEvent(event);

    const isPublished = ["published", "cancelled"].find((status) =>
      firestoreStatuses.includes(status),
    );
    if (isPublished) return isPublished;
    if (firestoreStatuses.includes("completed") || hasPublishedEventMarker(event, firestoreStatuses)) {
      return "published";
    }
    if ([event.published, event.isPublished, event.isLive].some(hasTrueFlag)) {
      return "published";
    }
    if (normalizeStatus(approval?.status) === "published") return "published";
    if (isEventFullyApproved(event)) return "approved";

    return firestoreStatuses.find((status) => ["rejected", "revision"].includes(status)) ||
      firestoreStatuses.find((status) => status === "pending") ||
      (eventStatus === "approved" ? "pending" : eventStatus) ||
      "pending";
  }

  function findOrganizerEvent(eventId) {
    return organizerEvents.find((event) =>
      [event.eventId, event.id, event.sourceEventId]
        .filter((id) => id !== null && id !== undefined)
        .some((id) => String(id) === String(eventId)),
    );
  }

  function getApprovalForEvent(event) {
    const eventId = String(event?.eventId || event?.id || "");
    return firestoreApprovalsById.get(eventId) || approvalsMap.get(eventId);
  }

  function getHistoryBasedApproval(event) {
    const safeEvent = event && typeof event === "object" ? event : {};
    const existingApproval = getApprovalForEvent(safeEvent);
    const existing = existingApproval && typeof existingApproval === "object"
      ? existingApproval
      : {};
    const history = Array.isArray(safeEvent.approvalHistory)
      ? safeEvent.approvalHistory.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
      : [];
    const derived = buildFirestoreApproval({ ...safeEvent, approvalHistory: history });
    return {
      ...existing,
      ...derived,
      members: derived.members && typeof derived.members === "object" ? derived.members : {},
      submittedAt: resolveApprovalSubmittedAt(safeEvent, existing),
      files: {
        ...(derived.files && typeof derived.files === "object" ? derived.files : {}),
        ...(existing.files && typeof existing.files === "object" ? existing.files : {}),
      },
      history,
      status: derived.status,
    };
  }

  function isFullyApproved(event) {
    return isEventFullyApproved(event);
  }

  function getReceiptConfiguredStages(event) {
    if (Array.isArray(event.approvalStages)) {
      return event.approvalStages.filter((stage) =>
        stage && typeof stage === "object" && !Array.isArray(stage),
      );
    }
    if (event.approvalStages && typeof event.approvalStages === "object") {
      return Object.values(event.approvalStages).filter((stage) =>
        stage && typeof stage === "object" && !Array.isArray(stage),
      );
    }
    return [];
  }

  function normalizeReceiptStageKey(value) {
    return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function getReceiptStageMetadata(event, stage) {
    const stageKeys = [stage.key, stage.id, stage.label, stage.name]
      .map(normalizeReceiptStageKey)
      .filter(Boolean);
    return getReceiptConfiguredStages(event).find((configuredStage) => {
      const configuredKeys = [
        configuredStage.id,
        configuredStage.key,
        configuredStage.label,
        configuredStage.name,
        ...(Array.isArray(configuredStage.aliases) ? configuredStage.aliases : []),
      ].map(normalizeReceiptStageKey).filter(Boolean);
      return stageKeys.some((key) => configuredKeys.includes(key));
    }) || {};
  }

  function isReceiptOrganizationAdviserStage(stage) {
    return [stage.id, stage.key, stage.label, stage.name]
      .some((value) => {
        const key = normalizeReceiptStageKey(value);
        return key === "orgadv" ||
          key.includes("organizationadviser") ||
          key.includes("organizationadvisor") ||
          key === "adviser" ||
          key === "advisor";
      });
  }

  function isCscReceiptEvent(event) {
    const organizationValues = [
      event.organizationCode,
      event.organizerOrganization,
      event.orgCode,
      event.organization,
      event.organizationName,
    ];
    return organizationValues.some((value) => {
      const organization = value && typeof value === "object"
        ? value.code || value.organizationCode || value.name || value.label
        : value;
      const key = normalizeReceiptStageKey(organization);
      return key === "csc" || key.includes("centralstudentcouncil");
    });
  }

  function formatReceiptValue(value, fallback = "Not specified") {
    if (Array.isArray(value)) {
      const items = value.map((item) => formatReceiptValue(item, "")).filter(Boolean);
      return items.length ? items.join(", ") : fallback;
    }
    if (value && typeof value === "object") {
      return String(value.name || value.label || value.code || value.organizationCode || fallback);
    }
    const text = String(value ?? "").trim();
    return text || fallback;
  }

  function buildApprovalReceiptTrail(event) {
    const workflow = getEventStage(event);
    const trail = workflow.stages.map((stage, index) => {
      const entry = stage.approvedEntry || {};
      const metadata = getReceiptStageMetadata(event, stage);
      const timestamp = entry.timestamp || entry.at || entry.createdAt || null;
      const approvedAt = toApprovalDate(timestamp);
      const label = stage.label || stage.name || stage.key;
      const configuredApprover = [
        metadata.reviewerName,
        metadata.reviewer,
        metadata.approverName,
      ].find((name) =>
        name && normalizeReceiptStageKey(name) !== normalizeReceiptStageKey(label),
      );
      return {
        stageOrder: Number.isFinite(Number(metadata.order)) ? Number(metadata.order) : index,
        timestamp: approvedAt,
        label,
        approver: formatReceiptValue(
          entry.decidedByName || entry.by || configuredApprover,
          "Approver name not recorded",
        ),
      };
    });
    trail.sort((first, second) => {
      if (first.timestamp && second.timestamp) {
        return first.timestamp.getTime() - second.timestamp.getTime() ||
          first.stageOrder - second.stageOrder;
      }
      return first.stageOrder - second.stageOrder;
    });

    const configuredStages = getReceiptConfiguredStages(event);
    const configuredAdviser = configuredStages.find(isReceiptOrganizationAdviserStage);
    const activeAdviser = workflow.stages.some(isReceiptOrganizationAdviserStage);
    if (isCscReceiptEvent(event) && (!activeAdviser || configuredAdviser?.notApplicable === true)) {
      const adviserOrder = configuredAdviser && Number.isFinite(Number(configuredAdviser.order))
        ? Number(configuredAdviser.order)
        : -1;
      trail.push({
        stageOrder: adviserOrder,
        timestamp: null,
        label: "Organization Adviser",
        approver: "Not required for CSC",
        notRequired: true,
      });
      trail.sort((first, second) => {
        if (first.timestamp && second.timestamp) {
          return first.timestamp.getTime() - second.timestamp.getTime() ||
            first.stageOrder - second.stageOrder;
        }
        return first.stageOrder - second.stageOrder;
      });
    }

    return trail;
  }

  function openApprovalReceipt(eventId, opener) {
    const event = findOrganizerEvent(eventId);
    if (!event || !isFullyApproved(event) || !approvalReceiptModal) return;

    const reference = `RV-APR-${event.eventId || event.id}`;
    const title = event.title || event.eventName || event.name || "Untitled Event";
    const organizer = formatReceiptValue(
      event.organizerName || event.organizationName || event.organization ||
        event.organizerOrganization || event.organizationCode,
    );
    const audienceParts = [
      event.targetAudience,
      event.targetOrganizations,
      event.targetDepartments,
      event.targetYearLevels,
      event.targetSections,
    ].filter((value) => value !== null && value !== undefined && value !== "");
    const audience = audienceParts.length
      ? audienceParts.map((value) => formatReceiptValue(value, "")).filter(Boolean).join(" · ")
      : "Not specified";
    const schedule = [formatDate(getEventDate(event)), getScheduleDisplay(event)]
      .filter(Boolean)
      .join(" · ");

    approvalReceiptReference.textContent = reference;
    approvalReceiptDetails.innerHTML = [
      ["Title", title],
      ["Organizer", organizer],
      ["Venue", event.venue || event.location || event.venueOther || "Not specified"],
      ["Schedule", schedule],
      ["Target audience", audience],
    ].map(([label, value]) => `
      <div class="approval-receipt-detail">
        <dt>${escapeHtml(label)}</dt>
        <dd>${escapeHtml(value)}</dd>
      </div>`).join("");

    approvalReceiptTrail.innerHTML = buildApprovalReceiptTrail(event).map((entry) => {
      const timestamp = entry.timestamp
        ? `<time datetime="${escapeHtml(entry.timestamp.toISOString())}">${escapeHtml(formatDateTime(entry.timestamp))}</time>`
        : entry.notRequired ? "" : "<span>Timestamp not recorded</span>";
      return `
        <li class="approval-receipt-trail-item${entry.notRequired ? " is-not-required" : ""}">
          <div class="approval-receipt-trail-heading">
            <strong>${escapeHtml(entry.label)}</strong>
            <span class="approval-receipt-trail-status">${entry.notRequired ? "Not required for CSC" : "Approved"}</span>
          </div>
          ${entry.notRequired ? "" : `<p>Reviewed by ${escapeHtml(entry.approver)}</p>`}
          ${timestamp}
        </li>`;
    }).join("");

    approvalReceiptReturnFocus = opener || document.activeElement;
    approvalReceiptPreviousOverflow = document.body.style.overflow;
    approvalReceiptModal.hidden = false;
    approvalReceiptModal.removeAttribute("aria-hidden");
    document.body.classList.add("approval-receipt-open");
    document.body.style.overflow = "hidden";
    approvalReceiptClose?.focus();
  }

  function closeApprovalReceipt() {
    if (!approvalReceiptModal) return;
    approvalReceiptModal.hidden = true;
    approvalReceiptModal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("approval-receipt-open");
    document.body.style.overflow = approvalReceiptPreviousOverflow;
    approvalReceiptPreviousOverflow = "";
    if (approvalReceiptReturnFocus?.isConnected) approvalReceiptReturnFocus.focus();
    approvalReceiptReturnFocus = null;
  }

  function dateRangeBounds(value, today) {
    const date = new Date(today);
    if (value === "today") return [date, date];
    if (value === "tomorrow") {
      date.setDate(date.getDate() + 1);
      return [date, date];
    }
    if (value === "this_week") {
      date.setDate(date.getDate() - date.getDay());
      const end = new Date(date);
      end.setDate(end.getDate() + 6);
      return [date, end];
    }
    if (value === "this_weekend") {
      if (date.getDay() === 0) return [date, date];
      date.setDate(date.getDate() + 6 - date.getDay());
      const end = new Date(date);
      end.setDate(end.getDate() + 1);
      return [date, end];
    }
    if (value === "next_week") {
      date.setDate(date.getDate() + 7 - date.getDay());
      const end = new Date(date);
      end.setDate(end.getDate() + 6);
      return [date, end];
    }
    if (value === "this_month")
      return [new Date(today.getFullYear(), today.getMonth(), 1), new Date(today.getFullYear(), today.getMonth() + 1, 0)];
    if (value === "next_month")
      return [new Date(today.getFullYear(), today.getMonth() + 1, 1), new Date(today.getFullYear(), today.getMonth() + 2, 0)];
    return null;
  }

  function getFilteredEvents() {
    const query = searchInput?.value.trim().toLowerCase() || "";
    const selectedDate = dateFilter?.value || "all";
    const now = Date.now();
    const currentDate = new Date(now);
    currentDate.setHours(0, 0, 0, 0);

    const filteredEvents = [];
    organizerEvents.forEach((event) => {
      try {
        const searchableText = `${event.title || event.eventName || event.name || ""} ${event.location || event.venue || ""} ${event.category || ""}`.toLowerCase();
        const eventDateValue = getEventDate(event);
        const eventDate = eventDateValue
          ? new Date(`${String(eventDateValue).substring(0, 10)}T00:00:00`)
          : null;
        const eventStatus = getEffectiveStatus(event);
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
        const hasIneligibleStatus = getEventStatusValues(event).some((status) =>
          ["pending", "draft", "rejected", "revision", "cancelled", "completed"].includes(status),
        ) || blockingFlags.some((value) =>
          hasTrueFlag(value) ||
          ["pending", "draft", "rejected", "revision", "cancelled", "completed"].includes(normalizeStatus(value)),
        );
        const hasExplicitApprovalStatus = getEventStatusValues(event).some((status) =>
          ["approved", "published"].includes(status),
        ) || [
          event.approved,
          event.isApproved,
          event.published,
          event.isPublished,
          event.isLive,
        ].some(hasTrueFlag);
        const eligibleForUpcoming = !hasIneligibleStatus &&
          (hasExplicitApprovalStatus ||
            (isFullyApproved(event) && ["approved", "published"].includes(eventStatus)));
        const eventStart = eventBoundaryMillis(event);

        const matchesSearch = !query || searchableText.includes(query);
        const validEventDate = eventDate && !Number.isNaN(eventDate.getTime());
        const selectedRange = dateRangeBounds(selectedDate, currentDate);
        const customRange = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(selectedDate);
        const matchesDate =
          selectedDate === "all" ||
          (selectedDate === "upcoming" && eligibleForUpcoming && eventStart !== null && eventStart > now) ||
          (validEventDate && selectedDate === "past" && eventDate < currentDate) ||
          (validEventDate && selectedRange && eventDate >= selectedRange[0] && eventDate <= selectedRange[1]) ||
          (validEventDate &&
            customRange &&
            eventDate >= new Date(`${customRange[1]}T00:00:00`) &&
            eventDate <= new Date(`${customRange[2]}T00:00:00`));

        if (matchesSearch && matchesDate) filteredEvents.push(event);
      } catch (error) {
        logMyEventsError("Could not filter an event", error, {
          eventId: event?.eventId || event?.id || "unknown",
        });
      }
    });

    return filteredEvents.sort((first, second) => {
      const firstIsDraft = [first.status, first.approvalStatus]
        .some((status) => normalizeStatus(status) === "draft");
      const secondIsDraft = [second.status, second.approvalStatus]
        .some((status) => normalizeStatus(status) === "draft");
      if (firstIsDraft !== secondIsDraft) return firstIsDraft ? -1 : 1;
      return createdAtMillis(second) - createdAtMillis(first);
    });
  }

  function createdAtMillis(event) {
    for (const value of [event.createdAt, event.submittedAt, event.updatedAt]) {
      try {
        if (value == null || value === "") continue;
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
          return value.getTime();
        }
        if (typeof value === "number" && Number.isFinite(value)) {
          return Math.abs(value) < 100000000000 ? value * 1000 : value;
        }
        if (typeof value.toMillis === "function") {
          const milliseconds = value.toMillis();
          if (Number.isFinite(milliseconds)) return milliseconds;
        }
        if (typeof value.toDate === "function") {
          const date = value.toDate();
          if (date instanceof Date && !Number.isNaN(date.getTime())) {
            return date.getTime();
          }
        }
        const seconds = Number(value.seconds ?? value._seconds);
        if (Number.isFinite(seconds)) {
          const nanoseconds = Number(value.nanoseconds ?? value._nanoseconds ?? 0);
          return seconds * 1000 + (Number.isFinite(nanoseconds) ? nanoseconds / 1000000 : 0);
        }
        const text = String(value).trim();
        const numeric = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
        const milliseconds = Number.isFinite(numeric)
          ? Math.abs(numeric) < 100000000000 ? numeric * 1000 : numeric
          : Date.parse(text);
        if (Number.isFinite(milliseconds)) return milliseconds;
      } catch (error) {
        logMyEventsError("Could not read event creation timestamp", error, {
          eventId: event?.eventId || event?.id || "unknown",
        });
      }
    }
    return 0;
  }

  function renderStatistics(events) {
    const total = events.length;
    let pending = 0;
    let approved = 0;
    let needsRevision = 0;

    events.forEach((ev) => {
      try {
        const st = normalizeStatus(getEffectiveStatus(ev));
        if (st === "pending") pending++;
        if (["approved", "published"].includes(st)) approved++;
        if (st === "revision") needsRevision++;
      } catch (error) {
        logMyEventsError("Could not calculate event statistics", error, {
          eventId: ev?.eventId || ev?.id || "unknown",
        });
      }
    });

    const totalEl = document.getElementById("totalEventsCount");
    const pendingEl = document.getElementById("pendingEventsCount");
    const approvedEl = document.getElementById("approvedEventsCount");
    const revisionEl = document.getElementById("needsRevisionCount");

    if (totalEl) totalEl.textContent = total;
    if (pendingEl) pendingEl.textContent = pending;
    if (approvedEl) approvedEl.textContent = approved;
    if (revisionEl) revisionEl.textContent = needsRevision;
  }

  /**
   * Build the Approval column bar and status line (Task 1)
   */
  function buildApprovalColumnMarkup(event) {
    const safeEvent = event && typeof event === "object" ? event : {};
    const approval = getHistoryBasedApproval(safeEvent);
    const effStatus = normalizeStatus(getEffectiveStatus(safeEvent));

    if (effStatus === "cancelled") {
      return `
        <div class="approval-progress-wrap">
          <div class="approval-bar">
            <span class="approval-segment is-rejected" style="background:#a8a29e;"></span>
          </div>
          <span class="approval-text">Cancelled</span>
        </div>`;
    }

    const members = approval.members && typeof approval.members === "object"
      ? approval.members
      : {};
    const membersList = Object.values(members)
      .filter((member) => member && typeof member === "object")
      .sort((a, b) => (Number(a.step) || 0) - (Number(b.step) || 0));
    const totalSteps = membersList.length;

    let currentReviewer = null;
    let revisionRequester = null;
    let rejecter = null;
    let allApproved = true;

    const segmentsMarkup = Array.from({ length: totalSteps }, (_, index) => {
      const member = membersList.find((item) => Number(item.step) === index + 1);
      if (!member) {
        allApproved = false;
        return '<span class="approval-segment is-waiting" aria-hidden="true"></span>';
      }

      let segmentClass = "is-waiting";
      if (member.status === "ok") {
        segmentClass = "is-approved";
      } else if (member.status === "review") {
        segmentClass = "is-current";
        if (!currentReviewer) currentReviewer = member;
        allApproved = false;
      } else if (member.status === "rev") {
        segmentClass = "is-revision";
        if (!revisionRequester) revisionRequester = member;
        allApproved = false;
      } else if (member.status === "rej") {
        segmentClass = "is-rejected";
        if (!rejecter) rejecter = member;
        allApproved = false;
      } else {
        allApproved = false;
      }
      const stageTitle = formatApprovalStageDisplayTitle(member.label);
      return `<span class="approval-segment ${segmentClass}" title="Step ${member.step} of ${totalSteps}: ${escapeHtml(stageTitle)} (${member.status})" aria-label="Step ${member.step} of ${totalSteps}: ${escapeHtml(stageTitle)}, ${escapeHtml(member.status)}"></span>`;
    })
      .join("");

    let statusLineText = "";
    if (rejecter) {
      statusLineText = `Rejected by ${escapeHtml(rejecter.label || "Reviewer")}`;
    } else if (revisionRequester || effStatus === "revision") {
      const who = revisionRequester ? revisionRequester.label : "Approver";
      statusLineText = `Changes requested by ${escapeHtml(who)}`;
    } else if (allApproved && isFullyApproved(safeEvent)) {
      statusLineText = `All ${totalSteps} steps approved`;
    } else if (currentReviewer) {
      statusLineText = `Step ${currentReviewer.step} of ${totalSteps}: ${escapeHtml(currentReviewer.label)}`;
    } else {
      const nextStep = membersList.find((member) => member.status === "wait");
      statusLineText = nextStep
        ? `Step ${nextStep.step} of ${totalSteps}: ${escapeHtml(nextStep.label)}`
        : "Approval progress unavailable";
    }

    return `
      <div class="approval-progress-wrap">
        <div class="approval-bar" role="img" aria-label="${escapeHtml(statusLineText)}">
          ${segmentsMarkup}
        </div>
        <span class="approval-text">${statusLineText}</span>
      </div>`;
  }

  function getAvailableActions(event) {
    const status = normalizeStatus(getEffectiveStatus(event));
    if (status === "draft") {
      return [
        { type: "edit-draft", label: "Continue editing" },
        { type: "delete-draft", label: "Delete" },
      ];
    }
    if (status === "expired") {
      return [{ type: "resubmit", label: "Resubmit" }];
    }
    const actions = status === "completed"
      ? []
      : [{ type: "view", label: "View tracker" }];

    if (status === "approved" || isFullyApproved(event)) {
      actions.push({ type: "approval-receipt", label: "View Approval Receipt" });
    }

    if (status === "approved") {
      actions.push({ type: "publish", label: "Publish" });
    } else if (status === "published") {
      actions.push({
        type: "scan",
        label: "Scan attendance",
        href: getScanAttendanceHref(event),
      });
    } else if (status === "cancelled") {
      actions.push({ type: "reschedule", label: "Reschedule" });
    } else if (["rejected", "revision"].includes(status)) {
      actions.push({ type: "resubmit", label: "Resubmit" });
    }

    return actions;
  }

  function getScanAttendanceHref(event) {
    const eventId = String(event.id || event.eventId || "");
    const params = new URLSearchParams({ eventId });
    return `EventOrganizerScanAttendance.html?${params.toString()}`;
  }

  function getActionMarkup(event, actions) {
    const eventId = escapeHtml(event.eventId || event.id);
    const actionMarkup = actions.map((action) => {
      if (action.type === "scan") {
        return `<a class="event-action" href="${escapeHtml(action.href)}" data-action="scan" data-event-id="${eventId}">${escapeHtml(action.label)}</a>`;
      }
      const buttonClass = action.type === "publish" ? " event-action-primary" : "";
      return `<button type="button" class="event-action${buttonClass}" data-action="${escapeHtml(action.type)}" data-event-id="${eventId}"${action.type === "publish" ? ' title="Publish this event to students"' : ""}>${escapeHtml(action.label)}</button>`;
    }).join("");

    return `<div class="event-actions">${actionMarkup}</div>`;
  }

  function renderEmptyState() {
    if (authResolving) {
      if (eventTableBody) {
        eventTableBody.innerHTML = `
          <tr>
            <td colspan="5"><div class="event-table-empty"><span>Checking authentication…</span></div></td>
          </tr>`;
      }
      return;
    }

    if (authUnauthenticated) {
      if (eventTableBody) {
        eventTableBody.innerHTML = `
          <tr>
            <td colspan="5">
              <div class="event-table-empty">
                <strong>Please log in as an Event Organizer.</strong>
                <span>You need an active organizer session to view your event submissions.</span>
                <a class="organizer-button" href="EventOrganizerLogin.html">Go to Login</a>
              </div>
            </td>
          </tr>`;
      }
      return;
    }

    const loadingEvents = !firestoreEventsLoaded && organizerEvents.length === 0;
    if (loadingEvents && !loadErrorOccurred) {
      if (eventTableBody) {
        eventTableBody.innerHTML = `
          <tr>
            <td colspan="5"><div class="event-table-empty"><span>Loading your event submissions…</span></div></td>
          </tr>`;
      }
      return;
    }

    if (loadErrorOccurred && organizerEvents.length === 0) {
      if (eventTableBody) {
        eventTableBody.innerHTML = `
          <tr>
            <td colspan="5">
              <div class="event-table-empty">
                <strong>Couldn't load your events</strong>
                <span>There was a problem loading your event submissions.</span>
                <button type="button" class="organizer-button" id="btnTryAgain">Try again</button>
              </div>
            </td>
          </tr>`;
      }
      return;
    }

    const hasEvents = organizerEvents.length > 0;
    const heading = !hasEvents
      ? "You haven't created any events yet."
      : "No events match your filters.";
    const message = hasEvents
      ? "Try changing or clearing your search or filters."
      : "Click '+ Create Event' to submit your first event proposal.";

    if (eventTableBody) {
      eventTableBody.innerHTML = `
        <tr>
          <td colspan="5">
            <div class="event-table-empty">
              <strong>${escapeHtml(heading)}</strong>
              <span>${escapeHtml(message)}</span>
              ${!hasEvents ? '<a class="organizer-button" href="EventOrganizerCreateEvent.html">+ Create Event</a>' : ""}
            </div>
          </td>
        </tr>`;
    }
  }

  function renderEvents() {
    scheduleCancelledEventExpiryRefresh();
    const allEvents = organizerEvents;
    const filtered = getFilteredEvents();
    const rows = [];

    renderStatistics(allEvents);
    filtered.forEach((event) => {
      try {
        const eventId = escapeHtml(event.eventId || event.id);
        const effStatus = getEffectiveStatus(event);
        const statusDisplay = formatDisplayStatus(effStatus);
        const statusClass = getStatusClass(effStatus);
        const cancellationStatuses = getEventStatusValues(event);
        const cancellationWindow = cancellationStatuses.includes("cancelled")
          ? getCancelledRescheduleWindow(event)
          : null;
        const cancellationExpired = effStatus === "expired" &&
          cancellationWindow?.isExpired;
        const eventDate = getEventDate(event);
        const schedule = getScheduleDisplay(event);
        const category = event.category || "Academic & Learning";
        const actions = getAvailableActions(event);
        console.log({ id: eventId, displayStatus: statusDisplay, actions });

        const isDraft = [event.status, event.approvalStatus]
          .some((status) => normalizeStatus(status) === "draft");
        rows.push(`
            <tr data-event-id="${eventId}" data-draft="${String(isDraft)}"${new URLSearchParams(location.search).get("new") === String(eventId) ? ' class="new-event-highlight"' : ""}>
              <td data-label="Event">
                <strong>${escapeHtml(event.title || event.eventName || event.name || "Untitled Event")}</strong>
                <small class="event-category-badge">${escapeHtml(category)}</small>
              </td>
              <td data-label="Approval progress">${isDraft ? '<span class="event-approval-progress">Draft</span>' : buildApprovalColumnMarkup(event)}</td>
              <td data-label="Date &amp; time">
                ${escapeHtml(formatDate(eventDate))}
                <small>${escapeHtml(event.venue || event.location || "Venue TBA")}</small>
                <small>${escapeHtml(schedule)}</small>
              </td>
              <td data-label="Status">
                <span class="organizer-status ${statusClass}" aria-label="Status: ${escapeHtml(statusDisplay)}">
                  ${escapeHtml(statusDisplay)}
                </span>
                ${effStatus === "cancelled"
                  ? `<small class="event-cancellation-window-note">${escapeHtml(cancelledRescheduleWindowMessage(cancellationWindow))}</small>`
                  : cancellationExpired
                    ? '<small class="event-cancellation-window-note">The 7-day reschedule window has closed.</small>'
                    : ""}
              </td>
              <td data-label="Actions">${getActionMarkup(event, actions)}</td>
            </tr>`);
      } catch (error) {
        logMyEventsError("Could not render an event row", error, {
          eventId: event?.eventId || event?.id || "unknown",
        });
      }
    });

    if (eventResultsCount) {
      eventResultsCount.textContent = `Showing ${rows.length} of ${allEvents.length} events`;
    }

    if (!rows.length) {
      renderEmptyState();
      return;
    }
    if (eventTableBody) eventTableBody.innerHTML = rows.join("");
  }

  function scheduleCancelledEventExpiryRefresh() {
    window.clearTimeout(cancelledEventExpiryTimer);
    cancelledEventExpiryTimer = null;
    const now = Date.now();
    const nextExpiry = organizerEvents.reduce((earliest, event) => {
      if (!getEventStatusValues(event).includes("cancelled")) return earliest;
      const expiry = getCancelledRescheduleWindow(event).expiresAt;
      return expiry !== null && expiry > now
        ? Math.min(earliest, expiry)
        : earliest;
    }, Number.POSITIVE_INFINITY);
    if (!Number.isFinite(nextExpiry)) return;

    cancelledEventExpiryTimer = window.setTimeout(() => {
      cancelledEventExpiryTimer = null;
      renderEvents();
      const activeEvent = activeTrackingEventId
        ? findOrganizerEvent(activeTrackingEventId)
        : null;
      if (activeEvent && trackerModalOverlay && !trackerModalOverlay.hidden) {
        renderTrackerContent(activeEvent, getHistoryBasedApproval(activeEvent));
      }
    }, Math.max(0, nextExpiry - now + 1));
  }

  /* --------------------------------------------------------------------------
     TASK 2: APPROVAL TRACKER MODAL LOGIC
     -------------------------------------------------------------------------- */

  function openApprovalTracker(eventId) {
    const event = findOrganizerEvent(eventId);
    if (!event) return;

    const activeEventId = String(event.eventId || event.id);
    activeTrackingEventId = activeEventId;
    const approval = getHistoryBasedApproval(event);

    if (trackerSubmittedDate) {
      const submittedAt = resolveApprovalSubmittedAt(event, approval);
      trackerSubmittedDate.textContent = `Submitted ${formatDateTime(submittedAt) || "TBA"}`;
    }
    if (trackerFacultyInCharge) {
      const savedFaculty = event.facultyInCharge || event.faculty_in_charge || "";
      const facultyName = typeof savedFaculty === "object"
        ? savedFaculty.name || savedFaculty.id || event.facultyInChargeName || ""
        : savedFaculty || event.facultyInChargeName || event.facultyInChargeId || "";
      trackerFacultyInCharge.textContent = facultyName || "Not specified";
    }

    renderTrackerContent(event, approval);

    if (trackerModalOverlay) {
      trackerModalOverlay.hidden = false;
      trackerModalOverlay.removeAttribute("aria-hidden");
      document.body.style.overflow = "hidden";
    }
  }

  function closeApprovalTracker() {
    activeTrackingEventId = null;
    activeReplacingFileId = null;
    if (trackerModalOverlay) {
      trackerModalOverlay.hidden = true;
      trackerModalOverlay.setAttribute("aria-hidden", "true");
      document.body.style.overflow = "";
    }
  }

  function openTrackerCancellationReason(eventId) {
    if (
      !trackerCancelReasonOverlay ||
      !trackerCancelReasonInput ||
      !trackerCancelReasonFeedback
    ) {
      window.alert("The cancellation reason form is unavailable. The event was not cancelled.");
      return;
    }
    pendingCancellationEventId = String(eventId || "");
    cancellationReasonReturnFocus = document.activeElement;
    trackerCancelReasonInput.value = "";
    trackerCancelReasonFeedback.textContent = "";
    trackerCancelReasonFeedback.hidden = true;
    trackerCancelReasonOverlay.hidden = false;
    document.body.classList.add("my-events-dialog-open");
    window.requestAnimationFrame(() => trackerCancelReasonInput.focus());
  }

  function closeTrackerCancellationReason() {
    if (!trackerCancelReasonOverlay) return;
    trackerCancelReasonOverlay.hidden = true;
    document.body.classList.remove("my-events-dialog-open");
    pendingCancellationEventId = null;
    if (cancellationReasonReturnFocus?.isConnected) {
      cancellationReasonReturnFocus.focus();
    }
    cancellationReasonReturnFocus = null;
  }

  function showPublishEventModal({
    title = "Publish Event?",
    message = "Publish this event now? It will become publicly available for students to register.",
    confirmText = "Publish",
    cancelText = "Cancel",
  } = {}) {
    const overlay = document.getElementById("publishEventConfirmOverlay");
    const titleElement = document.getElementById("publishEventConfirmTitle");
    const messageElement = document.getElementById("publishEventConfirmDescription");
    const publishButton = document.getElementById("publishEventConfirmPublish");
    const cancelButton = document.getElementById("publishEventConfirmCancel");
    const closeButton = document.getElementById("publishEventConfirmClose");
    if (!overlay || !titleElement || !messageElement || !publishButton || !cancelButton || !closeButton) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      titleElement.textContent = title;
      messageElement.textContent = message;
      publishButton.textContent = confirmText;
      cancelButton.textContent = cancelText;
      cancelButton.hidden = !cancelText;
      closeButton.hidden = !cancelText;
      overlay.hidden = false;
      document.body.classList.add("my-events-dialog-open");

      const finish = (confirmed) => {
        overlay.hidden = true;
        document.body.classList.remove("my-events-dialog-open");
        publishButton.removeEventListener("click", handlePublish);
        cancelButton.removeEventListener("click", handleCancel);
        closeButton.removeEventListener("click", handleCancel);
        overlay.removeEventListener("click", handleBackdrop);
        document.removeEventListener("keydown", handleKeydown);
        resolve(confirmed);
      };
      const handlePublish = () => finish(true);
      const handleCancel = () => finish(false);
      const handleBackdrop = (event) => {
        if (event.target === overlay && cancelText) finish(false);
      };
      const handleKeydown = (event) => {
        if (event.key === "Escape" && cancelText) finish(false);
      };

      publishButton.addEventListener("click", handlePublish);
      cancelButton.addEventListener("click", handleCancel);
      closeButton.addEventListener("click", handleCancel);
      overlay.addEventListener("click", handleBackdrop);
      document.addEventListener("keydown", handleKeydown);
      publishButton.focus();
    });
  }

  async function submitTrackerCancellationReason() {
    const cancellationReason = String(trackerCancelReasonInput?.value || "").trim();
    if (!cancellationReason) {
      if (trackerCancelReasonFeedback) {
        trackerCancelReasonFeedback.textContent = "Enter a cancellation reason before continuing.";
        trackerCancelReasonFeedback.hidden = false;
      }
      trackerCancelReasonInput?.focus();
      return;
    }
    const eventId = pendingCancellationEventId;
    if (!eventId) return;
    closeTrackerCancellationReason();
    await finalizeCancelEvent(eventId, cancellationReason);
  }

  function getReviewOutcome(value) {
    const raw = String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (/reject|disapprov/.test(raw)) {
      return {
        kind: "rejected",
        verb: /disapprov/.test(raw) ? "Disapproved" : "Rejected",
      };
    }
    if (/revision|changes requested|request changes|revise/.test(raw)) {
      return { kind: "revision", verb: "Changes requested" };
    }
    return null;
  }

  function getReviewText(value, visited = new Set()) {
    if (typeof value === "string" || typeof value === "number") {
      return String(value).trim();
    }
    if (!value || typeof value !== "object" || visited.has(value)) return "";
    visited.add(value);
    if (Array.isArray(value)) {
      return value.map((entry) => getReviewText(entry, visited)).filter(Boolean).join("\n");
    }
    for (const key of [
      "text", "message", "value", "reason", "note", "remarks", "comment",
      "feedback", "name", "displayName", "fullName", "label", "email", "uid",
    ]) {
      const text = getReviewText(value[key], visited);
      if (text) return text;
    }
    return "";
  }

  function getReviewFeedback(event, approval, membersList, effectiveStatus) {
    try {
      const specificReasonFields = [
        "rejectionReason", "rejection_reason", "disapprovalReason", "disapproval_reason",
        "rejectReason", "reject_reason", "disapproveReason", "disapprove_reason",
        "statusReason", "status_reason", "reviewReason", "review_reason",
        "decisionReason", "decision_reason", "rejectionComments", "rejection_comments",
        "rejectionRemark", "rejectionRemarks", "rejection_remarks", "reasonForRejection",
        "disapprovalNotes", "disapproval_notes", "disapprovalRemark", "disapprovalRemarks",
        "reviewerNote", "reviewer_note", "reviewerRemarks", "reviewer_remarks",
        "reviewerComments", "reviewer_comments", "reviewRemarks", "review_remarks",
        "reviewNotes", "review_notes", "reviewComments", "review_comments",
        "reviewNote", "review_note", "approvalNote", "approval_note", "approvalRemarks",
        "approval_remarks", "approverRemarks", "approver_remarks", "decisionNotes",
        "decision_notes", "adminNote", "admin_note", "adminRemarks", "admin_remarks",
        "adminComment", "admin_comment", "adminFeedback", "admin_feedback",
      ];
      const noteFields = [
        "reason", "remarks", "adminRemarks", "feedback", "comment", "comments",
        "notes", "note", "reviewNote", "review_note", "reviewRemarks", "review_remarks",
        "reviewerRemarks", "reviewer_remarks", "reviewerComments", "reviewer_comments",
        "approverRemarks", "approver_remarks", "decisionNotes", "decision_notes",
      ];
      const statusFields = [
        "status", "eventStatus", "event_status", "approvalStatus", "approval_status",
        "adminApprovalStatus", "reviewStatus", "review_status", "decision", "action",
        "approvalDecision", "approval_decision", "reviewDecision", "review_decision",
        "moderationStatus", "moderation_status", "outcome", "result", "state",
      ];
      const queue = [{ value: event, isRoot: true }];
      if (approval && approval !== event) queue.push({ value: approval, isRoot: false });
      const visited = new Set();
      const records = [];

      while (queue.length) {
        const { value, isRoot } = queue.shift();
        if (!value || typeof value !== "object" || visited.has(value)) continue;
        visited.add(value);

        const outcomeValues = statusFields
          .map((field) => getReviewOutcome(value[field]))
          .filter(Boolean);
        const recordOutcome = outcomeValues.find((item) => item.kind === "rejected") ||
          outcomeValues.find((item) => item.kind === "revision") ||
          null;
        const specificReason = specificReasonFields
          .map((field) => getReviewText(value[field]))
          .find(Boolean) || "";
        const note = noteFields.map((field) => getReviewText(value[field])).find(Boolean) || "";
        const stageValue = [
          value.stageLabel, value.stageName, value.stage, value.stageKey,
          value.stageId, value.stage_label, value.stage_name, value.stage_key,
          value.stage_id, value.approvalStage, value.approval_stage,
        ].map((item) => getReviewText(item)).find(Boolean) || "";
        const reviewer = [
          value.rejectedByName, value.reviewedByName, value.decidedByName,
          value.rejected_by_name, value.reviewed_by_name, value.decided_by_name,
          value.reviewerName, value.reviewer_name, value.actorName, value.actor_name,
          value.byName, value.by_name, value.rejectedBy, value.rejected_by,
          value.reviewedBy, value.reviewed_by, value.decidedBy, value.decided_by,
          value.reviewer, value.actor, value.by,
        ].map((item) => getReviewText(item)).find(Boolean) || "";
        const stepValue = [
          value.step, value.stepNumber, value.step_number, value.stageNumber,
          value.stage_number, value.approvalStep, value.approval_step,
          value.approvalCurrentStep, value.currentStep,
        ].map((item) => getReviewText(item)).find(Boolean) || "";

        records.push({
          isRoot,
          outcome: recordOutcome,
          reason: specificReason || note,
          hasSpecificReason: Boolean(specificReason),
          stageValue,
          reviewer,
          stepValue,
          order: records.length,
        });

        for (const [key, nested] of Object.entries(value)) {
          if (["members", "files"].includes(key)) continue;
          if (!/approval|review|decision|moderation|stage|history|step/i.test(key)) continue;
          const nestedValues = Array.isArray(nested) ? nested : [nested];
          nestedValues.forEach((item) => {
            if (item && typeof item === "object") {
              queue.push({ value: item, isRoot: false });
            }
          });
        }
      }

      const directStatuses = [
        effectiveStatus,
        event.status,
        event.approvalStatus,
        event.approval_status,
        event.adminApprovalStatus,
        event.reviewStatus,
        event.review_status,
      ].map((value) => getReviewOutcome(value)).filter(Boolean);
      let outcome = directStatuses.find((item) => item.kind === "rejected") ||
        directStatuses.find((item) => item.kind === "revision") ||
        null;

      const finalStatuses = [
        effectiveStatus,
        event.status,
        event.approvalStatus,
        event.approval_status,
      ].map((value) => normalizeStatus(value));
      const alreadyResolved = finalStatuses.some((status) =>
        ["approved", "published", "completed", "cancelled", "draft", "expired"].includes(status),
      );
      if (!outcome && !alreadyResolved) {
        const recordOutcomes = records.map((record) => record.outcome).filter(Boolean).reverse();
        outcome = recordOutcomes.find((item) => item.kind === "rejected") ||
          recordOutcomes.find((item) => item.kind === "revision") ||
          null;
      }
      if (!outcome) return null;

      const matchingRecords = records.filter((record) =>
        record.outcome?.kind === outcome.kind ||
        (!record.outcome && (record.reason || record.stageValue || record.reviewer)),
      );
      const byRelevance = (first, second) =>
        Number(second.outcome?.kind === outcome.kind) - Number(first.outcome?.kind === outcome.kind) ||
        Number(Boolean(second.stageValue || second.reviewer)) -
          Number(Boolean(first.stageValue || first.reviewer)) ||
        Number(second.hasSpecificReason) - Number(first.hasSpecificReason) ||
        second.order - first.order;
      const reasonRecord = matchingRecords.filter((record) => record.reason).sort(byRelevance)[0];
      const contextRecord = matchingRecords
        .filter((record) => record.stageValue || record.reviewer || record.stepValue)
        .sort(byRelevance)[0] || reasonRecord || matchingRecords.sort(byRelevance)[0];
      const normalizeStageValue = (value) =>
        String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
      const stageToken = normalizeStageValue(contextRecord?.stageValue);
      const stepFromStage = /^step(\d+)$/.exec(stageToken)?.[1] ||
        (/^\d+$/.test(stageToken) ? stageToken : "");
      const stepNumber = Number(contextRecord?.stepValue || stepFromStage);
      const member = membersList.find((item) => {
        const stageMatches = stageToken && [
          item.key,
          item.label,
          item.name,
        ].some((value) => normalizeStageValue(value) === stageToken);
        return stageMatches ||
          (Number.isFinite(stepNumber) && stepNumber > 0 && Number(item.step) === stepNumber);
      }) || null;
      const stageLabel = member?.label || contextRecord?.stageValue || "";
      const step = member?.step || (Number.isFinite(stepNumber) && stepNumber > 0 ? stepNumber : "");
      const approver = contextRecord?.reviewer || "";
      const context = stageLabel
        ? `${outcome.verb} at ${step ? `Step ${step} · ` : ""}${stageLabel}${approver ? ` · ${approver}` : ""}`
        : approver
          ? `${outcome.verb} by ${approver}`
          : "";

      return {
        kind: outcome.kind,
        title: outcome.kind === "rejected"
          ? "Rejection / Disapproval Reason"
          : "Reviewer Feedback / Reason",
        context,
        reason: reasonRecord?.reason || "No specific reason provided by the reviewer.",
        member,
      };
    } catch (error) {
      logMyEventsError("Could not read approval rejection or revision feedback", error, {
        eventId: event?.eventId || event?.id || "unknown",
      });
      return null;
    }
  }

  function renderTrackerContent(event, approval) {
    const members = approval.members || {};
    const membersList = Object.values(members)
      .filter((member) => member && typeof member === "object")
      .map((member) => ({ ...member }))
      .sort((a, b) => (a.step || 0) - (b.step || 0));
    const files = approval.files || {};
    const history = Array.isArray(approval.history) ? approval.history : Object.values(approval.history || {});
    const effStatus = normalizeStatus(getEffectiveStatus(event));
    const isCancelled = effStatus === "cancelled";
    const isDraft = effStatus === "draft";
    const isExpired = effStatus === "expired";
    const isPublished = effStatus === "published";
    const cancellationStatuses = getEventStatusValues(event);
    const cancellationWindow = cancellationStatuses.includes("cancelled")
      ? getCancelledRescheduleWindow(event)
      : null;
    const isExpiredCancellation = isExpired &&
      cancellationWindow?.isExpired;
    const submittedAt = resolveApprovalSubmittedAt(event, approval);
    const reviewFeedback = getReviewFeedback(event, approval, membersList, effStatus);
    if (reviewFeedback) {
      const outcomeMember = reviewFeedback.member ||
        membersList.find((member) => ["review", "rev"].includes(member.status)) ||
        membersList.find((member) => member.status === "wait");
      if (outcomeMember) {
        outcomeMember.status = reviewFeedback.kind === "rejected" ? "rej" : "rev";
        if (reviewFeedback.reason !== "No specific reason provided by the reviewer.") {
          outcomeMember.note = reviewFeedback.reason;
        }
        membersList.forEach((member) => {
          if (member !== outcomeMember && ["review", "rev"].includes(member.status)) {
            member.status = "wait";
          }
        });
      }
    }

    // 1. Horizontal Timeline Track
    let hasEncounteredReview = false;
    let anyChangesRequested = membersList.some((m) => m.status === "rev");

    const stepsMarkup = membersList
      .map((member, index) => {
        const isCompleted = isCompletedTrackerStep(member.status);
        const isReview = member.status === "review";
        const isRev = member.status === "rev";
        const isRej = member.status === "rej";
        const isPaused = anyChangesRequested && member.status === "wait";
        const stageTitle = formatApprovalStageDisplayTitle(member.label);

        let dotClass = "is-wait";
        let dotContent = "—";
        let statusText = "Waiting";
        let reviewedDate = "";

        if (isCompleted) {
          dotClass = "is-ok";
          dotContent = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="4 10 8 14 16 6"/></svg>`;
          statusText = "Reviewed the Proposal";
          const reviewedAt = toApprovalDate(member.updatedAt);
          reviewedDate = reviewedAt
            ? reviewedAt.toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
                year: "numeric",
                timeZone: "Asia/Manila",
              })
            : "";
        } else if (isReview) {
          dotClass = "is-review";
          dotContent = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><circle cx="10" cy="10" r="7"/><polyline points="10 6 10 10 13 12"/></svg>`;
          statusText = "In review";
        } else if (isRev) {
          dotClass = "is-rev";
          dotContent = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M12 4l4 4L6 18H2v-4L12 4z"/></svg>`;
          statusText = "Asked for changes";
        } else if (isRej) {
          dotClass = "is-rej";
          dotContent = `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><line x1="5" y1="5" x2="15" y2="15"/><line x1="15" y1="5" x2="5" y2="15"/></svg>`;
          statusText = "Rejected";
        } else if (isPaused) {
          dotClass = "is-wait";
          statusText = "Paused";
        }

        const isLineFinished = isCompleted;
        const isActive = isReview || isRev;

        return `
          <div class="timeline-step ${isActive ? "is-active" : ""}" id="trackerStep-${member.key || index}">
            <div class="timeline-line-connector ${isLineFinished ? "is-finished" : ""}"></div>
            <div class="timeline-dot ${dotClass}">
              ${dotContent}
            </div>
            <div class="timeline-content-col">
              <span class="timeline-step-tag">STEP ${member.step || index + 1}</span>
              <strong class="timeline-step-name">${escapeHtml(stageTitle)}</strong>
              <span class="timeline-step-status">${escapeHtml(statusText)}</span>
              ${reviewedDate ? `<span class="timeline-step-status">${escapeHtml(reviewedDate)}</span>` : ""}
            </div>
          </div>`;
      })
      .join("");

    const allFinished = membersList.length > 0 && membersList.every((m) => m.status === "ok");

    if (trackerTimeline) {
      trackerTimeline.innerHTML = `
        <div class="timeline-step">
          <div class="timeline-line-connector is-finished"></div>
          <div class="timeline-dot is-ok">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="4 10 8 14 16 6"/></svg>
          </div>
          <div class="timeline-content-col">
            <span class="timeline-step-tag">Start</span>
            <strong class="timeline-step-name">Submitted</strong>
            <span class="timeline-step-status">${escapeHtml(formatDateTime(submittedAt) || "TBA")}</span>
          </div>
        </div>
        ${stepsMarkup}
        <div class="timeline-step">
          <div class="timeline-dot ${allFinished ? "is-ok" : "is-wait"}">
            ${allFinished ? '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="4 10 8 14 16 6"/></svg>' : "—"}
          </div>
          <div class="timeline-content-col">
            <span class="timeline-step-tag">End</span>
            <strong class="timeline-step-name">Finish</strong>
            <span class="timeline-step-status">${allFinished ? "Approved" : "Pending"}</span>
          </div>
        </div>
      `;

      // Auto-scroll the active step into view
      requestAnimationFrame(() => {
        const activeNode = trackerTimeline.querySelector(".timeline-step.is-active");
        if (activeNode) {
          activeNode.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
        }
      });
    }

    // 2. Notes List & Next Line
    let currentActiveMember = membersList.find((m) => m.status === "review" || m.status === "rev");
    let nextMember = null;
    if (currentActiveMember) {
      const activeIdx = membersList.indexOf(currentActiveMember);
      if (activeIdx >= 0 && activeIdx + 1 < membersList.length) {
        nextMember = membersList[activeIdx + 1];
      }
    }

    const notesMarkup = membersList
      .map((member) => {
        const status = member.status || "wait";
        const statusDetails = {
          ok: { label: "Approved", icon: "✓", className: "is-approved" },
          review: { label: "Reviewing now", icon: "◷", className: "is-reviewing" },
          rev: { label: "Changes requested", icon: "!", className: "is-revision" },
          rej: { label: "Rejected", icon: "×", className: "is-rejected" },
          wait: { label: "Waiting", icon: "–", className: "is-waiting" },
        }[status] || { label: "Waiting", icon: "–", className: "is-waiting" };
        const timestamp = status !== "wait" && member.updatedAt
          ? formatDateTime(member.updatedAt)
          : status === "wait" ? "Not started" : "";
        let detail = status === "ok" && member.approvedByName
          ? `Reviewed by ${member.approvedByName}.`
          : member.note || statusDetails.label;
        if (status === "rev" && !detail.toLowerCase().includes("change")) {
          detail = `Changes requested: ${detail}`;
        }

        return `
          <article class="tracker-note-item ${statusDetails.className}">
            <div class="tracker-note-avatar" aria-hidden="true">${statusDetails.icon}</div>
            <div class="tracker-note-body">
              <div class="tracker-note-header">
                <span class="tracker-note-title">Step ${member.step} · ${escapeHtml(formatApprovalStageDisplayTitle(member.label))}</span>
                <span class="tracker-note-date">${escapeHtml(timestamp)}</span>
              </div>
              <p class="tracker-note-text">${escapeHtml(detail)}</p>
            </div>
          </article>`;
      })
      .join("");

    if (trackerNotesList) {
      trackerNotesList.innerHTML = notesMarkup || `<p class="tracker-note-text">No approval stages are configured.</p>`;
    }

    const historyEntries = history
      .filter((entry) => entry && typeof entry === "object")
      .map((entry, index) => ({
        ...entry,
        note: approvalNoteForDisplay(entry.note),
        _index: index,
      }))
      .sort((first, second) => {
        const firstValue = first.timestamp || first.at || first.createdAt || 0;
        const secondValue = second.timestamp || second.at || second.createdAt || 0;
        const firstAt = new Date(firstValue?.toDate ? firstValue.toDate() : firstValue).getTime() || 0;
        const secondAt = new Date(secondValue?.toDate ? secondValue.toDate() : secondValue).getTime() || 0;
        return firstAt - secondAt || first._index - second._index;
      });
    if (trackerHistoryList) {
      trackerHistoryList.innerHTML = historyEntries.length
        ? historyEntries.map((entry) => `
            <article class="tracker-history-item">
              <div class="tracker-history-marker" aria-hidden="true"></div>
              <div class="tracker-history-body">
                <div class="tracker-note-header">
                  <span class="tracker-note-title">${escapeHtml(entry.stageLabel || entry.label || entry.action || entry.stage || "Proposal update")}</span>
                  <span class="tracker-note-date">${escapeHtml(formatDateTime(entry.timestamp || entry.at || entry.createdAt))}</span>
                </div>
                <p class="tracker-note-text">${escapeHtml(entry.note || entry.decision || entry.decidedByName || entry.by || "Status updated.")}</p>
              </div>
            </article>`)
          .join("")
        : `<p class="tracker-note-text">No approval history yet.</p>`;
    }

    if (trackerNextLine) {
      if (reviewFeedback) {
        trackerNextLine.hidden = false;
        trackerNextLine.classList.add("tracker-rejection-callout");
        trackerNextLine.innerHTML = `
          <strong class="tracker-rejection-title">${escapeHtml(reviewFeedback.title)}</strong>
          ${reviewFeedback.context
            ? `<span class="tracker-rejection-context">${escapeHtml(reviewFeedback.context)}</span>`
            : ""}
          <p class="tracker-rejection-reason">${escapeHtml(reviewFeedback.reason)}</p>`;
      } else if (nextMember) {
        trackerNextLine.classList.remove("tracker-rejection-callout");
        trackerNextLine.hidden = false;
        trackerNextLine.textContent = `Next: ${nextMember.label}`;
      } else if (allFinished) {
        trackerNextLine.classList.remove("tracker-rejection-callout");
        trackerNextLine.hidden = false;
       trackerNextLine.textContent = isCancelled
         ? "All approvers have signed off. Reschedule within 7 days to submit the updated event for review."
         : isExpiredCancellation
           ? "The 7-day reschedule window for this cancelled event has expired."
           : "All approvers have signed off. The event is ready to publish!";
      } else {
        trackerNextLine.classList.remove("tracker-rejection-callout");
        trackerNextLine.hidden = true;
      }
    }

    // 3. Documents List
    const filesList = Object.values(files);
    let hasUnreplacedFiles = false;

    if (trackerDocsList) {
      if (filesList.length === 0) {
        trackerDocsList.innerHTML = `<p style="font-size:13px; color:#78716c; margin:0;">No attached documents.</p>`;
      } else {
        trackerDocsList.innerHTML = filesList
          .map((f) => {
            const isFlagged = f.status === "rev";
            if (isFlagged) hasUnreplacedFiles = true;
            return `
              <div class="tracker-doc-item ${isFlagged ? "is-flagged" : ""}">
                <div class="tracker-doc-left">
                  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" width="18" height="18" style="color:var(--maroon);">
                    <path d="M4 3h8l4 4v10H4z"/>
                    <path d="M12 3v4h4"/>
                  </svg>
                  <div>
                    <div class="tracker-doc-name">${escapeHtml(f.name || "Attachment")}</div>
                    <div class="tracker-doc-note">
                      ${isFlagged ? `Changes requested: ${escapeHtml(f.note || "Please upload a corrected version.")}` : "No changes requested"}
                    </div>
                  </div>
                </div>
                <div class="tracker-doc-right">
                  ${
                    isFlagged
                      ? `<button type="button" class="tracker-btn-replace" data-file-id="${escapeHtml(f.id)}">Replace link</button>`
                      : '<span style="font-size:12px; color:#16a34a; font-weight:600;">✓ Ready</span>'
                  }
                </div>
              </div>`;
          })
          .join("");
      }
    }

    // 4. Action Buttons State
    if (btnTrackerResubmit) {
      const isRevisionState = ["revision", "rejected", "expired"].includes(effStatus) ||
        anyChangesRequested || Boolean(reviewFeedback);
      btnTrackerResubmit.disabled = !isRevisionState || hasUnreplacedFiles;
      btnTrackerResubmit.hidden = isDraft || isCancelled;
      if (hasUnreplacedFiles) {
        btnTrackerResubmit.title = "Please replace every requested document before resubmitting.";
      } else {
        btnTrackerResubmit.title = "Resubmit proposal for review";
      }
    }

    if (btnTrackerPublish) {
      const canPublish = isFullyApproved(event);
      btnTrackerPublish.disabled = !canPublish;
      if (!canPublish) {
        btnTrackerPublish.title = "Publish unlocks after every approver signs off.";
      } else {
        btnTrackerPublish.title = "Publish this event to students";
      }
    }

    const isReviewOutcome = Boolean(reviewFeedback);
    if (trackerCancelledNotice) {
      trackerCancelledNotice.hidden = !isCancelled && !isExpiredCancellation;
      if (trackerCancelledStatus) {
        trackerCancelledStatus.textContent = isExpiredCancellation ? "Expired" : "Cancelled";
        trackerCancelledStatus.dataset.status = isExpiredCancellation ? "expired" : "cancelled";
      }
      if (trackerCancelledNoticeText) {
        trackerCancelledNoticeText.textContent = isExpiredCancellation
          ? "The 7-day reschedule window for this cancelled event has closed."
          : isCancelled
            ? cancelledRescheduleWindowMessage(cancellationWindow)
            : "";
      }
    }
    const canDelete = isDraft || isExpired || isReviewOutcome || (!getEventStatusValues(event).some((value) =>
      ["pending", "published"].includes(value),
    ) && !["pending", "published"].includes(effStatus));
    if (btnTrackerEdit) {
      btnTrackerEdit.hidden = !isDraft;
      btnTrackerEdit.textContent = "Continue editing";
    }
    if (btnTrackerDelete) btnTrackerDelete.hidden = !canDelete;
    if (btnTrackerScan) {
      btnTrackerScan.hidden = isDraft || !isPublished || isReviewOutcome;
      btnTrackerScan.href = getScanAttendanceHref(event);
      btnTrackerScan.textContent = "Scan attendance";
    }
    if (btnTrackerPublish) {
      btnTrackerPublish.hidden = isDraft || isExpired || isReviewOutcome || isCancelled;
    }
    if (btnTrackerReschedule) {
      btnTrackerReschedule.hidden = isDraft || !isCancelled;
    }
    if (btnTrackerCancel) {
      btnTrackerCancel.hidden = isDraft || isPublished || isCancelled || isExpired || isReviewOutcome;
    }
  }

  /* --------------------------------------------------------------------------
     ACTION HANDLERS & FUNCTION CALLS
     -------------------------------------------------------------------------- */

  async function handlePublishEvent(eventId) {
    const event = findOrganizerEvent(eventId);
    if (!event) {
      await showPublishEventModal({
        title: "Unable to Publish",
        message: "This event is no longer available. Refresh your submissions and try again.",
        confirmText: "OK",
        cancelText: "",
      });
      return;
    }
    const effStatus = normalizeStatus(getEffectiveStatus(event));
    if (getEventStatusValues(event).includes("cancelled")) {
      await showPublishEventModal({
        title: "Cannot Publish",
        message: "Cancelled events must be rescheduled and submitted for approval again.",
        confirmText: "OK",
        cancelText: "",
      });
      return;
    }
    if (effStatus === "published" || normalizeStatus(event?.status) === "published") {
      await showPublishEventModal({
        title: "Already Published",
        message: "This event has already been published.",
        confirmText: "OK",
        cancelText: "",
      });
      return;
    }
    if (!isFullyApproved(event)) {
      await showPublishEventModal({
        title: "Approval Incomplete",
        message: "Publish unlocks after every approver signs off.",
        confirmText: "OK",
        cancelText: "",
      });
      return;
    }

    const confirmed = await showPublishEventModal();
    if (!confirmed) return;

    try {
      const activeUser = auth?.currentUser;
      const activeEventId = String(event.eventId || event.id);
      if (!db || !activeUser || activeUser.uid !== organizerId) {
        throw new Error("Your sign-in session is unavailable. Please sign in again and retry.");
      }

      const eventRef = doc(db, "events", activeEventId);
      const latestSnapshot = await getDoc(eventRef);
      if (!latestSnapshot.exists()) {
        throw new Error("This event is no longer available. Refresh your submissions and try again.");
      }

      const latestEvent = {
        ...event,
        ...latestSnapshot.data(),
        id: activeEventId,
        eventId: activeEventId,
      };
      if (getEventStatusValues(latestEvent).includes("cancelled")) {
        throw new Error("Cancelled events must be rescheduled and submitted for approval again.");
      }
      if (!isFullyApproved(latestEvent)) {
        throw new Error("Publish unlocks after every approver signs off.");
      }

      const publishedAt = Date.now();
      let orgCode = String(
        latestEvent.organizationCode ||
        latestEvent.organizerOrganization ||
        latestEvent.orgCode ||
        latestEvent.organization ||
        latestEvent.organizer ||
        ""
      ).trim().toUpperCase();

      if (!orgCode) {
        try {
          const orgProfileSnap = await getDoc(doc(db, "adminUser", activeUser.uid));
          if (orgProfileSnap.exists()) {
            const orgData = orgProfileSnap.data();
            orgCode = String(
              orgData.organizationCode ||
              orgData.orgCode ||
              orgData.organization ||
              orgData.organizationName ||
              ""
            ).trim().toUpperCase();
          }
        } catch (orgErr) {
          console.warn("[My Events] Could not fetch organizer profile for organizationCode:", orgErr);
        }
      }

      const updatePayload = {
        status: "published",
        approvalStatus: "approved",
        publicationStatus: "published",
        published: true,
        isPublished: true,
        publishedAt,
        updatedAt: publishedAt,
      };

      if (orgCode) {
        updatePayload.organizationCode = orgCode;
        updatePayload.organizerOrganization = orgCode;
        updatePayload.targetOrganization = latestEvent.targetOrganization || orgCode;
        updatePayload.targetOrganizations = Array.isArray(latestEvent.targetOrganizations) && latestEvent.targetOrganizations.length > 0
          ? latestEvent.targetOrganizations
          : [orgCode];
      }

      if (!latestEvent.targetAudience) {
        updatePayload.targetAudience = "Organization Members Only";
      }

      await updateDoc(eventRef, updatePayload);

      Object.assign(event, {
        ...updatePayload,
      });
      const approval = getApprovalForEvent(event);
      if (approval) {
        approval.status = "published";
      }
      renderEvents();
      if (
        !authResolving &&
        (authUnauthenticated || (indexLoaded && draftsLoaded && firestoreEventsLoaded))
      ) {
        signalMyEventsPageReady();
      }
      if (activeTrackingEventId === activeEventId) {
        renderTrackerContent(event, getHistoryBasedApproval(event));
      }
      await showPublishEventModal({
        title: "Event Published!",
        message: "The event is now publicly available for students to register.",
        confirmText: "OK",
        cancelText: "",
      });
    } catch (err) {
      console.error("Publish error:", err);
      const message =
        err?.code === "permission-denied"
          ? "You don't have permission to publish this event. Refresh the page and sign in again."
          : err.message || "Could not publish event. Please ensure all approvers have signed off.";
      await showPublishEventModal({
        title: "Could Not Publish",
        message,
        confirmText: "OK",
        cancelText: "",
      });
    }
  }

  async function handleDeleteEvent(requestedEventId) {
    const event = findOrganizerEvent(requestedEventId);
    const activeUser = auth?.currentUser;
    if (!event || !event.firestoreSubmission || !firestoreDb || !activeUser ||
        activeUser.uid !== organizerId) {
      showEventNotice("Couldn't verify that you own this event. Refresh the page and try again.");
      return;
    }
    if (!window.confirm("Delete this event? This cannot be undone.")) return;

    const eventId = String(event.eventId || event.id);
    try {
      const eventRef = doc(firestoreDb, "events", eventId);
      const snapshot = await getDoc(eventRef);
      if (!snapshot.exists()) throw new Error("This event is no longer available.");
      const latestEvent = snapshot.data();
      const isUidOwner = [
        latestEvent.organizerUid,
        latestEvent.organizerId,
        latestEvent.createdBy,
      ].some((ownerId) => String(ownerId || "") === activeUser.uid);
      const isOrgOwner = isUidOwner
        ? false
        : await canAttemptOrganizationOwnedWrite(latestEvent, activeUser);
      if (!isUidOwner && !isOrgOwner) {
        throw new Error("You don't have permission to delete this event.");
      }
      if (auth?.currentUser?.uid !== activeUser.uid || organizerId !== activeUser.uid) {
        throw new Error("Your sign-in session changed. Please refresh and try again.");
      }

      deletedFirestoreEventIds.add(eventId);
      organizerEvents = organizerEvents.filter((item) =>
        String(item.eventId || item.id) !== eventId,
      );
      if (activeTrackingEventId === eventId) closeApprovalTracker();
      renderEvents();
      await deleteDoc(eventRef);
      firestoreEventsById.delete(eventId);
      firestoreApprovalsById.delete(eventId);
      const overrideRecorded = recordCalendarEventChange(eventId, "deleted", true);
      const cleanupFailures = await removeRealtimeEventCopies(eventId, activeUser.uid);
      const storedCopiesRemoved = removeStoredCalendarEvent(eventId);
      showEventNotice(
        cleanupFailures.length || !storedCopiesRemoved || !overrideRecorded
          ? "Event deleted, but some calendar feeds may need to refresh."
          : "Event deleted.",
      );
      renderOwnedEvents();
    } catch (error) {
      console.error("Could not delete event:", error);
      deletedFirestoreEventIds.delete(eventId);
      renderOwnedEvents();
      const message = error?.code === "permission-denied"
        ? "You don't have permission to delete this event."
        : error?.message || "Couldn't delete this event. Please try again.";
      showEventNotice(message);
    }
  }

  async function deleteRealtimeDraft(eventId) {
    if (!rtdb || !organizerId) {
      showEventNotice("Your session is unavailable. Sign in again and retry.");
      return;
    }
    try {
      await remove(ref(rtdb, `drafts/${organizerId}/${eventId}`));
      const overrideRecorded = recordCalendarEventChange(eventId, "deleted", true);
      const cleanupFailures = await removeRealtimeEventCopies(eventId, organizerId);
      const storedCopiesRemoved = removeStoredCalendarEvent(eventId);
      showEventNotice(
        cleanupFailures.length || !storedCopiesRemoved || !overrideRecorded
          ? "Draft deleted, but some calendar feeds may need to refresh."
          : "Draft deleted.",
      );
    } catch (error) {
      console.error("Could not delete event draft:", error);
      showEventNotice("Couldn't delete this draft. Please try again.");
    }
  }

  async function getOwnedFirestoreEvent(eventId) {
    const event = findOrganizerEvent(eventId);
    const activeUser = auth?.currentUser;
    if (!event || !event.firestoreSubmission || !firestoreDb || !activeUser ||
        activeUser.uid !== organizerId) {
      throw new Error("Couldn't verify that you own this event. Refresh the page and try again.");
    }

    const activeEventId = String(event.eventId || event.id);
    const eventRef = doc(firestoreDb, "events", activeEventId);
    const snapshot = await getDoc(eventRef);
    if (!snapshot.exists()) {
      throw new Error("This event is no longer available.");
    }
    const latestEvent = snapshot.data();
    const isOwner = [latestEvent.organizerUid, latestEvent.organizerId, latestEvent.createdBy]
      .some((ownerId) => String(ownerId || "") === activeUser.uid);
    if (!isOwner) {
      throw new Error("You don't have permission to update this event.");
    }
    if (auth?.currentUser?.uid !== activeUser.uid || organizerId !== activeUser.uid) {
      throw new Error("Your sign-in session changed. Please refresh and try again.");
    }

    return { event, eventRef, latestEvent, activeUser, activeEventId };
  }

  function normalizeOrganizationIdentity(value) {
    const identity = String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (
      identity === "CSC" ||
      identity.includes("EO013CSC") ||
      identity.includes("CENTRALSTUDENTCOUNCIL")
    ) {
      return "CSC";
    }
    return identity;
  }

  function getOrganizationIdentities(record) {
    const identities = new Set();
    const fields = [
      "organizationCode",
      "orgCode",
      "organizationId",
      "orgId",
      "organization",
      "organizationName",
      "organizerOrganization",
      "accountCode",
      "accountNumber",
    ];
    const addValue = (value) => {
      if (Array.isArray(value)) {
        value.forEach(addValue);
        return;
      }
      if (value && typeof value === "object") {
        ["code", "id", "name", "organizationCode", "orgCode"].forEach((key) => {
          addValue(value[key]);
        });
        return;
      }
      const identity = normalizeOrganizationIdentity(value);
      if (identity) identities.add(identity);
    };
    fields.forEach((field) => addValue(record?.[field]));
    const hasEventOrganizationKey = [
      record?.organizationId,
      record?.orgId,
      record?.organizationCode,
      record?.orgCode,
    ].some((value) => String(value ?? "").trim() !== "");
    if (!hasEventOrganizationKey && normalizeOrganizationIdentity(record?.source) === "CSC") {
      identities.add("CSC");
    }
    return identities;
  }

  async function isCurrentOrganizationOwner(latestEvent, activeUser) {
    const eventIdentities = getOrganizationIdentities(latestEvent);
    let profileReadError = null;
    for (const collectionName of ["adminUser", "users", "eventOrganizations"]) {
      try {
        const profileSnapshot = await getDoc(doc(firestoreDb, collectionName, activeUser.uid));
        if (!profileSnapshot.exists()) continue;

        const profileIdentities = getOrganizationIdentities(profileSnapshot.data());
        if ([...eventIdentities].some((identity) => profileIdentities.has(identity))) {
          return true;
        }
      } catch (error) {
        console.warn(
          `[My Events] Could not read ${collectionName} profile while checking event ownership:`,
          error,
        );
        profileReadError = profileReadError || error;
      }
    }
    if (profileReadError) throw profileReadError;
    return false;
  }

  async function canAttemptOrganizationOwnedWrite(latestEvent, activeUser) {
    try {
      return await isCurrentOrganizationOwner(latestEvent, activeUser);
    } catch (error) {
      if (error?.code !== "permission-denied") throw error;
      console.warn(
        "[My Events] Could not read the organization profile; Firestore rules will decide whether this write is allowed.",
        error,
      );
      return true;
    }
  }

  async function cancelFirestoreProposal(
    eventId,
    {
      allowLegacy = false,
      requirePending = false,
      returnNullIfMissing = false,
      cancellationReason = "",
    } = {},
  ) {
    const event = findOrganizerEvent(eventId);
    const activeUser = auth?.currentUser;
    if (!event || (!event.firestoreSubmission && !allowLegacy) || !firestoreDb ||
        !activeUser || activeUser.uid !== organizerId) {
      throw new Error("Couldn't verify that you own this event. Refresh the page and try again.");
    }

    const activeEventId = String(event.eventId || event.id);
    const eventRef = doc(firestoreDb, "events", activeEventId);
    const snapshot = await getDoc(eventRef);
    if (!snapshot.exists()) {
      if (returnNullIfMissing) return null;
      throw new Error("This event is no longer available.");
    }

    const latestEvent = snapshot.data();
    const isUidOwner = [latestEvent.organizerUid, latestEvent.organizerId, latestEvent.createdBy]
      .some((ownerId) => String(ownerId || "") === activeUser.uid);
    const isOrgOwner = isUidOwner
      ? false
      : await canAttemptOrganizationOwnedWrite(latestEvent, activeUser);
    if (!isUidOwner && !isOrgOwner) {
      throw new Error("You don't have permission to update this event.");
    }
    if (auth?.currentUser?.uid !== activeUser.uid || organizerId !== activeUser.uid) {
      throw new Error("Your sign-in session changed. Please refresh and try again.");
    }

    const statuses = [latestEvent.status, latestEvent.approvalStatus]
      .map((status) => String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " "));
    const isCompleted = statuses.some((status) =>
      ["complete", "completed", "ended"].includes(status),
    );
    if (isCompleted) throw new Error("Completed events cannot be cancelled.");

    const isActiveProposal = [latestEvent.status, latestEvent.approvalStatus]
      .some((status) => normalizeStatus(status) === "pending");
    const isPublished = latestEvent.published === true ||
      latestEvent.isPublished === true ||
      normalizeStatus(latestEvent.status) === "published" ||
      normalizeStatus(latestEvent.publicationStatus) === "published";
    if (
      statuses.includes("cancelled") ||
      isPublished ||
      ((requirePending || isOrgOwner) && !isActiveProposal)
    ) {
      throw new Error("Only an active, pending event proposal can be cancelled.");
    }

    const now = Date.now();
    await updateDoc(eventRef, {
      status: "cancelled",
      approvalStatus: "cancelled",
      published: false,
      isPublished: false,
      cancelledAt: now,
      updatedAt: now,
      approvalHistory: arrayUnion({
        action: "cancelled",
        by: activeUser.displayName || activeUser.email || "Event Organizer",
        at: now,
        note: cancellationReason,
      }),
    });

    return { event, activeEventId };
  }

  async function cancelRealtimeProposal(eventId, cancellationReason) {
    if (!rtdb) return null;
    const event = findOrganizerEvent(eventId);
    const activeUser = auth?.currentUser;
    if (!event || !activeUser || activeUser.uid !== organizerId) {
      throw new Error("Couldn't verify that you own this event. Refresh the page and try again.");
    }

    const activeEventId = String(event.eventId || event.id);
    const eventRef = ref(rtdb, `events/${activeEventId}`);
    const snapshot = await get(eventRef);
    if (!snapshot.exists()) return null;

    const latestEvent = snapshot.val();
    const isUidOwner = [latestEvent.organizerUid, latestEvent.organizerId, latestEvent.createdBy]
      .some((ownerId) => String(ownerId || "") === activeUser.uid);
    const isOrgOwner = isUidOwner
      ? false
      : await canAttemptOrganizationOwnedWrite(latestEvent, activeUser);
    if (!isUidOwner && !isOrgOwner) {
      throw new Error("You don't have permission to update this event.");
    }
    if (auth?.currentUser?.uid !== activeUser.uid || organizerId !== activeUser.uid) {
      throw new Error("Your sign-in session changed. Please refresh and try again.");
    }

    const statuses = [latestEvent.status, latestEvent.approvalStatus]
      .map((status) => String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " "));
    const isActiveProposal = [latestEvent.status, latestEvent.approvalStatus]
      .some((status) => normalizeStatus(status) === "pending");
    const isTerminal = statuses.some((status) =>
      ["cancelled", "complete", "completed", "ended"].includes(status),
    );
    const isPublished = latestEvent.published === true ||
      latestEvent.isPublished === true ||
      normalizeStatus(latestEvent.status) === "published" ||
      normalizeStatus(latestEvent.publicationStatus) === "published";
    if (isTerminal || isPublished || !isActiveProposal) {
      throw new Error("Only an active, pending event proposal can be cancelled.");
    }

    const now = Date.now();
    const updates = {
      [`events/${activeEventId}/status`]: "cancelled",
      [`events/${activeEventId}/approvalStatus`]: "cancelled",
      [`events/${activeEventId}/published`]: false,
      [`events/${activeEventId}/isPublished`]: false,
      [`events/${activeEventId}/cancelledAt`]: now,
      [`events/${activeEventId}/updatedAt`]: now,
      [`events/${activeEventId}/approvalHistory`]: [
        ...(Array.isArray(latestEvent.approvalHistory)
          ? latestEvent.approvalHistory
          : []),
        {
          action: "cancelled",
          by: activeUser.displayName || activeUser.email || "Event Organizer",
          at: now,
          note: cancellationReason,
        },
      ],
    };
    const approvalRef = ref(rtdb, `approvals/${activeEventId}`);
    const approvalSnapshot = await get(approvalRef);
    if (approvalSnapshot.exists()) {
      updates[`approvals/${activeEventId}/status`] = "cancelled";
      updates[`approvals/${activeEventId}/approvalStatus`] = "cancelled";
    }
    await update(ref(rtdb), updates);

    return { event, activeEventId };
  }

  async function ensureFirestoreCancellationState(
    eventId,
    activeUser,
    now,
    cancellationReason,
  ) {
    if (!firestoreDb) return null;
    try {
      const eventRef = doc(firestoreDb, "events", eventId);
      const snapshot = await getDoc(eventRef);
      if (!snapshot.exists()) return null;
      const latestEvent = snapshot.data();
      const isUidOwner = [
        latestEvent.organizerUid,
        latestEvent.organizerId,
        latestEvent.createdBy,
      ].some((ownerId) => String(ownerId || "") === activeUser.uid);
      const isOrgOwner = isUidOwner
        ? false
        : await canAttemptOrganizationOwnedWrite(latestEvent, activeUser);
      if (!isUidOwner && !isOrgOwner) {
        throw new Error("You don't have permission to update this event.");
      }
      const cancellationHistory = Array.isArray(latestEvent.approvalHistory)
        ? latestEvent.approvalHistory
        : [];
      const reasonAlreadyStored =
        String(latestEvent.cancellationReason || latestEvent.cancellation?.reason || "").trim() ===
          cancellationReason ||
        cancellationHistory.some((entry) =>
          normalizeStatus(entry?.action) === "cancelled" &&
          String(entry?.note || entry?.reason || "").trim() === cancellationReason,
        );
      if (normalizeStatus(latestEvent.status) === "cancelled" && reasonAlreadyStored) {
        return null;
      }
      const updatePayload = {
        status: "cancelled",
        approvalStatus: "cancelled",
        published: false,
        isPublished: false,
        cancelledAt: now,
        updatedAt: now,
      };
      if (!reasonAlreadyStored) {
        updatePayload.approvalHistory = arrayUnion({
          action: "cancelled",
          by: activeUser.displayName || activeUser.email || "Event Organizer",
          at: now,
          note: cancellationReason,
        });
      }
      await updateDoc(eventRef, updatePayload);
      return null;
    } catch (error) {
      console.error("[My Events] Could not synchronize the Firestore cancellation state:", error);
      return error;
    }
  }

  function handleCancelEvent(eventId) {
    openTrackerCancellationReason(eventId);
  }

  async function finalizeCancelEvent(eventId, cancellationReason) {
    cancellationReason = String(cancellationReason || "").trim();
    if (!cancellationReason) {
      window.alert("Enter a cancellation reason before continuing.");
      return;
    }
    const event = findOrganizerEvent(eventId);
    const activeUser = auth?.currentUser;
    if (!event) {
      window.alert("This event is no longer available. Refresh your submissions and try again.");
      return;
    }
    if (!activeUser || activeUser.uid !== organizerId) {
      window.alert("Your sign-in session changed. Please refresh and try again.");
      return;
    }

    try {
      let activeEventId;
      if (event.firestoreSubmission) {
        const cancelledEvent = await cancelFirestoreProposal(eventId, { cancellationReason });
        activeEventId = cancelledEvent.activeEventId;
        cancelledEvent.event.status = "cancelled";
        cancelledEvent.event.approvalStatus = "cancelled";
        cancelledEvent.event.cancellationReason = cancellationReason;
      } else {
        if (!functions) throw new Error("The cancellation service is unavailable. Try again later.");
        try {
          await httpsCallable(functions, "cancelEvent")({
            eventId,
            reason: cancellationReason,
          });
        } catch (serviceError) {
          console.error("[My Events] cancelEvent service failed; attempting verified Firestore fallback:", serviceError);
          let cancelledEvent;
          try {
            cancelledEvent = await cancelFirestoreProposal(eventId, {
              allowLegacy: true,
              requirePending: true,
              returnNullIfMissing: true,
              cancellationReason,
            });
            if (!cancelledEvent) {
              cancelledEvent = await cancelRealtimeProposal(eventId, cancellationReason);
            }
            if (!cancelledEvent) {
              throw new Error("This event is no longer available.");
            }
          } catch (fallbackError) {
            console.error("[My Events] Firestore cancellation fallback failed:", fallbackError);
            if (fallbackError?.code === "permission-denied") throw fallbackError;
            throw serviceError;
          }
          activeEventId = cancelledEvent.activeEventId;
          cancelledEvent.event.status = "cancelled";
          cancelledEvent.event.approvalStatus = "cancelled";
          cancelledEvent.event.cancellationReason = cancellationReason;
        }
        event.status = "cancelled";
        activeEventId = String(event.eventId || event.id);
      }

      if (auth?.currentUser?.uid !== activeUser.uid || organizerId !== activeUser.uid) {
        throw new Error("Your sign-in session changed. Please refresh and try again.");
      }
      const now = Date.now();
      event.status = "cancelled";
      event.approvalStatus = "cancelled";
      event.published = false;
      event.isPublished = false;
      event.cancellationReason = cancellationReason;
      event.cancelledAt = now;
      event.updatedAt = now;
      const overrideRecorded = recordCalendarEventChange(activeEventId, "cancelled");
      const firestoreSyncError = await ensureFirestoreCancellationState(
        activeEventId,
        activeUser,
        now,
        cancellationReason,
      );
      const mirrorFailures = await updateRealtimeCalendarCopies(
        activeEventId,
        "cancelled",
        now,
      );
      const approval = getApprovalForEvent(event);
      if (approval) approval.status = "cancelled";
      renderEvents();
      if (String(activeTrackingEventId) === activeEventId) closeApprovalTracker();
      window.alert(
        firestoreSyncError || mirrorFailures.length || !overrideRecorded
          ? "Event proposal canceled, but some calendar feeds may need to refresh."
          : "Event proposal has been cancelled.",
      );
    } catch (err) {
      console.error("Cancel event error:", err);
      window.alert(err.message || "Could not cancel event.");
    }
  }

  async function handleResubmitEvent(eventId) {
    const event = findOrganizerEvent(eventId);
    if (!event) {
      window.alert("This event is no longer available. Refresh your submissions and try again.");
      return;
    }
    if (!window.confirm("Review and update this proposal before submitting it again? Your existing proposal will remain unchanged.")) return;

    try {
      const { latestEvent, activeUser } = event.firestoreSubmission
        ? await getOwnedFirestoreEvent(eventId)
        : { latestEvent: event, activeUser: auth?.currentUser };
      if (!activeUser || activeUser.uid !== organizerId) {
        throw new Error("Your sign-in session is unavailable. Please sign in again and retry.");
      }

      const eventToEdit = {
        ...latestEvent,
        id: String(event.eventId || event.id),
        eventId: String(event.eventId || event.id),
        organizerId: activeUser.uid,
        organizerUid: activeUser.uid,
        createdBy: activeUser.uid,
        participantDocuments: [
          latestEvent.participantDocuments,
          latestEvent.attachments,
          Array.isArray(latestEvent.approvalDocuments)
            ? latestEvent.approvalDocuments
            : [],
        ].find((documents) => Array.isArray(documents) && documents.length)
          ?.map((document) => document && typeof document === "object"
            ? {
                ...document,
                url: document.url || document.href || document.path ||
                  document.downloadURL || document.downloadUrl || document.fileUrl || "",
              }
            : document) || [],
        partnerOrganizations: Array.isArray(latestEvent.partnerOrganizations) &&
          latestEvent.partnerOrganizations.length
          ? latestEvent.partnerOrganizations
          : (Array.isArray(latestEvent.targetOrganizations)
            ? latestEvent.targetOrganizations.map((organization) =>
                typeof organization === "string"
                  ? { id: organization, name: organization }
                  : organization,
              )
            : []),
      };
      sessionStorage.setItem("recovibeProposalResubmit", JSON.stringify(eventToEdit));
      window.location.href = `EventOrganizerCreateEvent.html?resubmit=${encodeURIComponent(eventToEdit.eventId)}`;
    } catch (err) {
      console.error("Could not prepare proposal for resubmission:", err);
      window.alert(err.message || "Could not prepare this proposal for resubmission.");
    }
  }

  async function handleReplaceFile(eventId, fileId, file) {
    if (!(file instanceof File)) throw new Error("Choose a replacement document.");
    const extension = file.name.split(".").pop()?.toLowerCase();
    const acceptedExtensions = new Set(["pdf", "docx", "png", "jpg", "jpeg"]);
    const acceptedMimeTypes = new Set([
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/png",
      "image/jpeg",
    ]);
    const expectedMimeType = {
      pdf: "application/pdf",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
    }[extension];
    if (!acceptedExtensions.has(extension) ||
        file.type && (!acceptedMimeTypes.has(file.type) || file.type !== expectedMimeType)) {
      throw new Error("Choose a PDF, DOCX, PNG, or JPG file.");
    }
    if (file.size > 10 * 1024 * 1024) throw new Error("File must be 10 MB or smaller.");
    if (!storage || !organizerId) throw new Error("Document uploads are currently unavailable.");
    const mimeType = file.type || ({
      pdf: "application/pdf",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
    })[extension];
    const safeName = file.name.replace(/[\\/:*?"<>|#%]+/g, "_").slice(0, 120);
    const storagePath = `proposals/${organizerId}/${Date.now()}_replacement_${safeName}`;
    const uploadedFileRef = storageRef(storage, storagePath);
    let uploadCompleted = false;
    try {
      const event = organizerEvents.find((item) => String(item.eventId || item.id) === String(eventId));
      if (!event) throw new Error("This event is no longer available.");
      const approval = getApprovalForEvent(event);
      const currentFile = approval?.files?.[fileId];
      if (!currentFile) throw new Error("This approval document could not be found.");
      const fileName = file.name;
      if (!functions) throw new Error("Document replacement is currently unavailable.");
      await uploadBytes(uploadedFileRef, file, { contentType: mimeType });
      uploadCompleted = true;
      const downloadURL = await getDownloadURL(uploadedFileRef);
      const replaceFn = httpsCallable(functions, "replaceFile");
      await replaceFn({
        eventId,
        fileId,
        path: downloadURL,
        name: fileName,
        storagePath,
        fileSize: file.size,
        mimeType,
      });

      // Update local memory map
      if (approval && approval.files && approval.files[fileId]) {
        approval.files[fileId].status = "ok";
        approval.files[fileId].name = fileName;
        approval.files[fileId].fileName = fileName;
        approval.files[fileId].path = downloadURL;
        approval.files[fileId].url = downloadURL;
        approval.files[fileId].storagePath = storagePath;
        approval.files[fileId].fileSize = file.size;
        approval.files[fileId].mimeType = mimeType;
        approval.files[fileId].note = "";
      }

      renderTrackerContent(event, getHistoryBasedApproval(event));
      trackerReplaceForm.hidden = true;
      trackerReplaceFile.value = "";
      window.alert(`The uploaded file "${fileName}" has replaced the flagged document.`);
    } catch (err) {
      if (uploadCompleted) {
        await deleteObject(uploadedFileRef).catch((cleanupError) => {
          console.error("[EventTracker] Could not clean up the failed replacement upload:", cleanupError);
        });
      }
      console.error("Replace file error:", err);
      throw err;
    }
  }

  /* --------------------------------------------------------------------------
     EVENT LISTENERS & SUBSCRIPTIONS
     -------------------------------------------------------------------------- */

  function setupEventListeners() {
    // Search & Filter listeners
    searchInput?.addEventListener("input", renderEvents);
    dateFilter?.addEventListener("change", renderEvents);

    // Table action clicks
    eventTableBody?.addEventListener("click", (e) => {
      const tryAgainBtn = e.target.closest("#btnTryAgain");
      if (tryAgainBtn) {
        listenToMyEvents(organizerId);
        return;
      }

      const btn = e.target.closest("[data-action]");
      if (!btn) {
        if (e.target.closest("a")) return;
        const row = e.target.closest("tr[data-event-id]");
        const event = row ? findOrganizerEvent(row.dataset.eventId) : null;
        if (row && (!event || getEffectiveStatus(event) !== "completed")) {
          openApprovalTracker(row.dataset.eventId);
        }
        return;
      }
      const action = btn.dataset.action;
      const eventId = btn.dataset.eventId;
      if (!eventId) return;

      if (action === "edit-draft") {
        window.location.assign(`EventOrganizerCreateEvent.html?draft=${encodeURIComponent(eventId)}`);
      } else if (action === "delete-draft") {
        const draft = findOrganizerEvent(eventId);
        const isDraft = [draft?.status, draft?.approvalStatus]
          .some((status) => normalizeStatus(status) === "draft");
        if (!isDraft) return;
        if (draft.firestoreSubmission) {
          handleDeleteEvent(eventId);
        } else {
          if (!window.confirm("Delete this draft? This cannot be undone.")) return;
          void deleteRealtimeDraft(eventId);
        }
      } else if (action === "delete-event") {
        handleDeleteEvent(eventId);
      } else if (action === "view") {
        openApprovalTracker(eventId);
      } else if (action === "approval-receipt") {
        openApprovalReceipt(eventId, btn);
      } else if (action === "publish") {
        handlePublishEvent(eventId);
      } else if (action === "cancel") {
        handleCancelEvent(eventId);
      } else if (action === "resubmit") {
        handleResubmitEvent(eventId);
      } else if (action === "scan") {
        e.preventDefault();
        window.location.assign(btn.getAttribute("href"));
      }
    });

    // Tracker modal controls
    btnTrackerClose?.addEventListener("click", closeApprovalTracker);
    trackerBackdrop?.addEventListener("click", closeApprovalTracker);
    approvalReceiptClose?.addEventListener("click", closeApprovalReceipt);
    approvalReceiptModal?.addEventListener("click", (event) => {
      if (event.target.closest("[data-receipt-close]")) closeApprovalReceipt();
    });
    approvalReceiptPrint?.addEventListener("click", () => window.print());
    approvalReceiptDialog?.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const focusable = [...approvalReceiptDialog.querySelectorAll(
        'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((element) => !element.hidden);
      if (!focusable.length) {
        event.preventDefault();
        approvalReceiptDialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && approvalReceiptModal && !approvalReceiptModal.hidden) {
        closeApprovalReceipt();
        return;
      }
      if (e.key === "Escape" && trackerCancelReasonOverlay && !trackerCancelReasonOverlay.hidden) {
        closeTrackerCancellationReason();
        return;
      }
      if (e.key === "Escape" && trackerModalOverlay && !trackerModalOverlay.hidden) {
        closeApprovalTracker();
      }
    });

    trackerCancelReasonBack?.addEventListener("click", closeTrackerCancellationReason);
    trackerCancelReasonSubmit?.addEventListener("click", () => {
      void submitTrackerCancellationReason();
    });
    trackerCancelReasonInput?.addEventListener("input", () => {
      if (trackerCancelReasonInput.value.trim() && trackerCancelReasonFeedback) {
        trackerCancelReasonFeedback.hidden = true;
      }
    });
    trackerCancelReasonOverlay?.addEventListener("click", (event) => {
      if (event.target === trackerCancelReasonOverlay) {
        closeTrackerCancellationReason();
      }
    });

    btnTrackerPublish?.addEventListener("click", () => {
      if (activeTrackingEventId) handlePublishEvent(activeTrackingEventId);
    });

    btnTrackerCancel?.addEventListener("click", () => {
      if (activeTrackingEventId) handleCancelEvent(activeTrackingEventId);
    });

    btnTrackerResubmit?.addEventListener("click", () => {
      if (activeTrackingEventId) handleResubmitEvent(activeTrackingEventId);
    });

    btnTrackerEdit?.addEventListener("click", () => {
      if (activeTrackingEventId) window.location.href = `EventOrganizerCreateEvent.html?draft=${encodeURIComponent(activeTrackingEventId)}`;
    });

    btnTrackerDelete?.addEventListener("click", () => {
      if (!activeTrackingEventId) return;
      const event = findOrganizerEvent(activeTrackingEventId);
      const isDraft = [event?.status, event?.approvalStatus]
        .some((status) => normalizeStatus(status) === "draft");
      if (isDraft && !event.firestoreSubmission) {
        if (!window.confirm("Delete this draft? This cannot be undone.")) return;
        void deleteRealtimeDraft(activeTrackingEventId);
      } else {
        handleDeleteEvent(activeTrackingEventId);
      }
    });

    // Replace the flagged document with a validated file upload.
    trackerDocsList?.addEventListener("click", (e) => {
      const replaceBtn = e.target.closest(".tracker-btn-replace");
      if (!replaceBtn) return;
      const fileId = replaceBtn.dataset.fileId;
      if (!fileId) return;
      activeReplacingFileId = fileId;
      trackerReplaceFile.value = "";
      trackerReplaceFileError.textContent = "";
      trackerReplaceFileError.hidden = true;
      trackerReplaceForm.hidden = false;
      trackerReplaceFile.focus();
    });

    btnTrackerReplaceCancel?.addEventListener("click", () => {
      trackerReplaceForm.hidden = true;
      activeReplacingFileId = null;
    });

    btnTrackerReplaceConfirm?.addEventListener("click", async () => {
      const file = trackerReplaceFile.files?.[0];
      if (!file) {
        trackerReplaceFileError.textContent = "Choose a replacement document.";
        trackerReplaceFileError.hidden = false;
        trackerReplaceFile.focus();
        return;
      }
      if (!activeTrackingEventId || !activeReplacingFileId) return;
      btnTrackerReplaceConfirm.disabled = true;
      try {
        await handleReplaceFile(activeTrackingEventId, activeReplacingFileId, file);
        activeReplacingFileId = null;
      } catch (error) {
        trackerReplaceFileError.textContent = error.message || "Could not upload the replacement document.";
        trackerReplaceFileError.hidden = false;
      } finally {
        btnTrackerReplaceConfirm.disabled = false;
      }
    });

    // Logout
    const logoutBtn = document.getElementById("organizerLogout");
    logoutBtn?.addEventListener("click", async (e) => {
      e.preventDefault();
      try {
        if (auth) await signOut(auth);
      } finally {
        localStorage.removeItem("recovibeOrganizerId");
        localStorage.removeItem("recovibeCurrentOrganizer");
        window.location.assign("EventOrganizerLogin.html");
      }
    });
  }

  function subscribeEventApprovals(eventId) {
    if (activeApprovalListeners.has(eventId) || !realtimeDatabaseConfigured) return;

    try {
      const approvalRef = ref(rtdb, `approvals/${eventId}`);
      onValue(
        approvalRef,
        (snapshot) => {
          try {
            if (snapshot.exists()) {
              const data = snapshot.val();
              approvalsMap.set(eventId, data);
              renderEvents();
              if (activeTrackingEventId === eventId) {
                const event = organizerEvents.find((e) => String(e.eventId || e.id) === String(eventId));
                if (event) renderTrackerContent(event, getHistoryBasedApproval(event));
              }
            }
          } catch (error) {
            logMyEventsError("Could not process event approval updates", error, {
              eventId,
              source: "realtime-database",
            });
          }
        },
        (error) => logMyEventsError("Could not load event approval updates", error, {
          eventId,
          source: "realtime-database",
        }),
      );
      activeApprovalListeners.set(eventId, approvalRef);
    } catch (error) {
      logMyEventsError("Could not subscribe to event approval updates", error, {
        eventId,
        source: "realtime-database",
      });
    }
  }

  function getDashboardOwnedEvents() {
    let events;
    try {
      const storedEvents = localStorage.getItem("recovibeOrganizerEvents");
      events = storedEvents ? JSON.parse(storedEvents) : null;
    } catch (error) {
      logMyEventsError("Unable to read organizer event list", error);
    }

    if (!Array.isArray(events) && typeof window.getOrganizerEvents === "function") {
      try {
        events = window.getOrganizerEvents();
      } catch (error) {
        logMyEventsError("Unable to load organizer events from the local data helper", error);
      }
    }
    if (!Array.isArray(events)) {
      console.error("Organizer event list must be an array.");
      return [];
    }

    const ownerIdentifiers = getCurrentOwnerIdentifiers();
    if (!ownerIdentifiers.ownerIds.size && !ownerIdentifiers.ownerEmails.size) {
      return [];
    }

    const ownedEvents = [];
    events.forEach((event) => {
      try {
        if (
          !event ||
          ![
            event.organizerId,
            event.organizerUid,
            event.createdBy,
            event.createdByUid,
            event.authorId,
            event.uid,
          ].some((owner) => isCurrentOwner(owner, ownerIdentifiers))
        ) return;
        const eventId = String(event.eventId || event.id || "");
        ownedEvents.push({
          ...event,
          id: event.id || eventId,
          eventId: event.eventId || eventId,
          title: event.title || event.eventName || event.name || "Untitled Event",
          eventName:
            event.eventName || event.title || event.name || "Untitled Event",
          dateISO: getEventDate(event),
        });
      } catch (error) {
        logMyEventsError("Could not normalize an organizer event", error, {
          eventId: event?.eventId || event?.id || "unknown",
          source: "local",
        });
      }
    });
    return ownedEvents;
  }

  function getCurrentOwnerIdentifiers(currentUserId = auth.currentUser?.uid) {
    const profile = (() => {
      try {
        const storedProfile = JSON.parse(
          localStorage.getItem("recovibeOrganizerProfile") || "{}",
        );
        return storedProfile && typeof storedProfile === "object"
          ? storedProfile
          : {};
      } catch (error) {
        console.error("Unable to read organizer profile for event ownership:", error);
        return {};
      }
    })();
    const organizerIdentifier =
      localStorage.getItem("recovibeOrganizerId") || "";
    return {
      ownerIds: new Set(
        [
          currentUserId,
          profile.uid,
          profile.id,
          profile.userId,
          profile.organizerId,
          organizerIdentifier,
        ]
          .filter(Boolean)
          .map(String),
      ),
      ownerEmails: new Set(
        [
          auth.currentUser?.email,
          profile.email,
          profile.username,
          organizerIdentifier,
        ]
          .filter(Boolean)
          .map((email) => String(email).trim().toLowerCase()),
      ),
    };
  }

  function isCurrentOwner(value, ownership) {
    if (value === null || value === undefined) return false;
    const owner = String(value).trim();
    return (
      ownership.ownerIds.has(owner) ||
      ownership.ownerEmails.has(owner.toLowerCase())
    );
  }

  function getEventMatchKey(event) {
    const title = String(event.title || event.eventName || event.name || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    const date = String(getEventDate(event) || "").slice(0, 10);
    return title && !["untitled", "untitled event"].includes(title) && date
      ? `${title}|${date}`
      : "";
  }

  function subscribeFirestoreEvents(userId = organizerId || auth.currentUser?.uid) {
    const currentUserId = userId || auth.currentUser?.uid;
    if (!db || !currentUserId) {
      logMyEventsError(
        "Cannot load Firestore event submissions",
        new Error(!db ? "Firestore is not configured." : "The organizer UID is unavailable."),
        { userId: currentUserId || "unknown" },
      );
      loadErrorOccurred = true;
      firestoreEventsLoaded = true;
      renderOwnedEvents();
      return;
    }

    const ownerIdentifiers = getCurrentOwnerIdentifiers(currentUserId);
    console.log("[My Events] Logged-in user identifier (UID):", currentUserId);

    const ownerFields = ["organizerUid", "organizerId", "createdBy"];
    const snapshotsBySource = new Map();
    const successfulSources = new Set();
    const failedSources = new Set();
    const processSnapshots = () => {
      const eventSnapshots = new Map();
      ownerFields.forEach((source) => {
        snapshotsBySource.get(source)?.forEach((snapshot, eventId) => {
          eventSnapshots.set(eventId, snapshot);
        });
      });
      const events = new Map();
      eventSnapshots.forEach((eventSnapshot, eventId) => {
        try {
        const eventData = eventSnapshot.data();
        const isOwnedByCurrentUser = ownerFields.some((field) => {
          const val = eventData[field];
          return String(val || "") === currentUserId || isCurrentOwner(val, ownerIdentifiers);
        });
        if (!isOwnedByCurrentUser) {
          console.warn(
            `[My Events] Ignoring event ${eventId}: its owner fields do not match the signed-in user.`,
          );
          return;
        }
        const createdAt = normalizeDateValue(eventData.createdAt);
        const dateISO = normalizeDateValue(
          eventData.eventDate ||
            eventData.dateISO ||
            eventData.date ||
            eventData.dateStart ||
            eventData.schedule?.date ||
            eventData.schedule?.startDate ||
            eventData.startAt,
        );
        const startTime =
          eventData.timeStart ||
          eventData.startTime ||
          eventData.schedule?.timeStart ||
          eventData.schedule?.startTime ||
          eventData.schedule?.start ||
          "";
        const endTime =
          eventData.timeEnd ||
          eventData.endTime ||
          eventData.schedule?.timeEnd ||
          eventData.schedule?.endTime ||
          eventData.schedule?.end ||
          "";
        const schedule =
          eventData.time ||
          (typeof eventData.schedule === "string" ? eventData.schedule : "") ||
          [startTime, endTime].filter(Boolean).join(" - ");
        const approvalStatus =
          eventData.approvalStatus ||
          eventData.approval_status ||
          eventData.adminStatus ||
          eventData.admin_status ||
          eventData.adminApprovalStatus ||
          eventData.approval?.approvalStatus ||
          eventData.approval?.status ||
          eventData.reviewStatus ||
          eventData.publicationStatus ||
          eventData.moderationStatus ||
          eventData.eventStatus ||
          eventData.admin?.status ||
          eventData.review?.status ||
          eventData.moderation?.status ||
          eventData.approvalData?.status ||
          "";
        const event = {
          ...eventData,
          id: eventId,
          eventId,
          sourceEventId: eventData.eventId || eventData.id || eventId,
          organizerUid:
            eventData.organizerUid ||
            eventData.organizerId ||
            eventData.createdBy ||
            eventData.authorId ||
            eventData.uid ||
            currentUserId,
          title: eventData.eventName || eventData.title || "Untitled",
          eventName: eventData.eventName || eventData.title || eventData.name || "Untitled",
          name: eventData.name || eventData.eventName || eventData.title || "Untitled Event",
          dateISO,
          time: schedule,
          startTime,
          endTime,
          venue: eventData.venue || eventData.location || eventData.venueOther || "Location TBA",
          location: eventData.venue || eventData.location || eventData.venueOther || "Location TBA",
          category: eventData.category || eventData.eventType || "General",
          source:
            eventData.source ||
            eventData.eventSource ||
            (eventData.organizerId
              ? "Organizational"
              : eventData.organization || eventData.organizerName || "Others / External"),
          description: eventData.eventDescription || eventData.description || "",
          firestoreSubmission: true,
          createdAt,
          updatedAt: normalizeDateValue(eventData.updatedAt),
          approvalStatus,
          status: eventData.status || approvalStatus || "pending",
        };
        events.set(eventId, event);
        try {
          firestoreApprovalsById.set(eventId, buildFirestoreApproval(event));
        } catch (error) {
          logMyEventsError("Could not build approval details for an event", error, {
            eventId,
            source: "firestore",
          });
        }
        if (activeTrackingEventId === eventId) {
          try {
            renderTrackerContent(event, getHistoryBasedApproval(event));
          } catch (error) {
            logMyEventsError("Could not render event approval details", error, {
              eventId,
              source: "firestore",
            });
          }
        }
        } catch (error) {
          logMyEventsError("Could not process an event document", error, {
            eventId,
            source: "firestore",
          });
        }
      });

      console.log(`[My Events] Unique Firestore events merged: ${events.size} for UID: ${currentUserId}`);
      firestoreEventsById = events;
      const retainedEventIds = new Set(events.keys());
      firestoreApprovalsById.forEach((_, eventId) => {
        if (!retainedEventIds.has(eventId)) firestoreApprovalsById.delete(eventId);
      });
      approvalsMap.forEach((_, eventId) => {
        if (!retainedEventIds.has(eventId) && !eventDataById.has(eventId) && !draftsById.has(eventId)) {
          approvalsMap.delete(eventId);
        }
      });
      firestoreEventsLoaded = true;
      renderOwnedEvents();
    };
    const handleSourceFailure = (field, error) => {
      logMyEventsError(`Firestore event query failed for ${field}`, error, {
        field,
        userId: currentUserId,
      });
      failedSources.add(field);
      if (successfulSources.size === 0 && failedSources.size === ownerFields.length) {
        firestoreEventsLoaded = true;
        loadErrorOccurred = true;
      }
      renderOwnedEvents();
    };
    ownerFields.forEach((field) => {
      try {
        const eventsQuery = query(
          collection(firestoreDb, "events"),
          where(field, "==", currentUserId),
        );
        const unsubscribe = onSnapshot(
          eventsQuery,
          (snapshot) => {
            try {
              console.log(
                `[My Events] Firestore query (${field} == ${currentUserId}) returned ${snapshot.size} doc(s)`,
              );
              snapshotsBySource.set(field, new Map(
                snapshot.docs.map((eventSnapshot) => [eventSnapshot.id, eventSnapshot]),
              ));
              successfulSources.add(field);
              processSnapshots();
            } catch (error) {
              logMyEventsError(`Could not process Firestore query results for ${field}`, error, {
                field,
                userId: currentUserId,
              });
              firestoreEventsLoaded = true;
              renderOwnedEvents();
            }
          },
          (error) => handleSourceFailure(field, error),
        );
        firestoreEventUnsubscribers.push(unsubscribe);
      } catch (error) {
        handleSourceFailure(field, error);
      }
    });
  }

  function cleanupListeners() {
    if (missingEventTimeout) clearTimeout(missingEventTimeout);
    if (activeEventsListenerRef && rtdb) off(activeEventsListenerRef);
    if (activeDraftsListenerRef && rtdb) off(activeDraftsListenerRef);
    activeEventsListenerRef = null;
    activeDraftsListenerRef = null;
    activeEventListeners.forEach((eventRef) => off(eventRef));
    activeEventListeners.clear();
    activeApprovalListeners.forEach((approvalRef) => {
      off(approvalRef);
    });
    activeApprovalListeners.clear();
    firestoreEventUnsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
    deletedFirestoreEventIds.clear();
    firestoreEventsById.clear();
    firestoreApprovalsById.clear();
    eventDataById.clear();
    draftsById.clear();
    approvalsMap.clear();
    indexLoaded = false;
    draftsLoaded = false;
    firestoreEventsLoaded = false;
  }

  window.addEventListener("beforeunload", cleanupListeners);
  window.addEventListener("recovibeOrganizerEventsChanged", renderOwnedEvents);
  window.addEventListener("storage", (event) => {
    if (event.key === "recovibeOrganizerEvents") renderOwnedEvents();
  });

  function listenToMyEvents(uid) {
    cleanupListeners();
    loadErrorOccurred = false;
    authResolving = false;
    authUnauthenticated = false;

    subscribeFirestoreEvents(uid);
    renderOwnedEvents();

    if (!realtimeDatabaseConfigured) {
      indexLoaded = true;
      draftsLoaded = true;
      if (!db) {
        loadErrorOccurred = true;
        showEventNotice("Couldn't load your events.");
      }
      renderOwnedEvents();
      return;
    }

    try {
      activeIndexListenerRef = ref(rtdb, `organizerEvents/${uid}`);
      activeEventsListenerRef = activeIndexListenerRef;
      onValue(
        activeEventsListenerRef,
        (snapshot) => {
          indexLoaded = true;
          try {
            const ids = new Set(Object.keys(snapshot.val() || {}));
            [...activeEventListeners.keys()].forEach((id) => {
              if (!ids.has(id)) {
                off(activeEventListeners.get(id));
                activeEventListeners.delete(id);
                eventDataById.delete(id);
                approvalsMap.delete(id);
              }
            });
            ids.forEach((id) => {
              if (activeEventListeners.has(id)) return;
              try {
                const eventRef = ref(rtdb, `events/${id}`);
                onValue(
                  eventRef,
                  (eventSnapshot) => {
                    try {
                      const event = eventSnapshot.val();
                      if (!event || event.organizerUid !== uid) {
                        eventDataById.delete(id);
                        activeEventListeners.delete(id);
                        off(eventRef);
                        renderOwnedEvents();
                        return;
                      }
                      eventDataById.set(id, {
                        ...event,
                        id,
                        eventId: id,
                        title: event.title || event.eventName || event.name || "Untitled Event",
                        eventName: event.eventName || event.title || event.name || "Untitled Event",
                        dateISO: getEventDate(event),
                      });
                      subscribeEventApprovals(id);
                      renderOwnedEvents();
                    } catch (error) {
                      logMyEventsError("Could not process an owned RTDB event", error, {
                        eventId: id,
                        source: "realtime-database",
                      });
                      renderOwnedEvents();
                    }
                  },
                  (error) => {
                    logMyEventsError("Could not load an owned RTDB event", error, {
                      eventId: id,
                      source: "realtime-database",
                    });
                    renderOwnedEvents();
                  },
                );
                activeEventListeners.set(id, eventRef);
              } catch (error) {
                logMyEventsError("Could not subscribe to an owned RTDB event", error, {
                  eventId: id,
                  source: "realtime-database",
                });
              }
            });
            renderOwnedEvents();
          } catch (error) {
            logMyEventsError("Could not process the organizer RTDB event index", error, {
              source: "realtime-database",
            });
            renderOwnedEvents();
          }
        },
        (error) => {
          logMyEventsError("Could not load the organizer RTDB event index", error, {
            source: "realtime-database",
          });
          indexLoaded = true;
          renderOwnedEvents();
        },
      );
    } catch (error) {
      logMyEventsError("Could not subscribe to the organizer RTDB event index", error, {
        source: "realtime-database",
      });
      indexLoaded = true;
      renderOwnedEvents();
    }

    try {
      activeDraftsListenerRef = ref(rtdb, `drafts/${uid}`);
      onValue(
        activeDraftsListenerRef,
        (snapshot) => {
          const nextDrafts = new Map();
          try {
            const drafts = snapshot.val();
            Object.entries(drafts && typeof drafts === "object" ? drafts : {})
              .forEach(([id, draft]) => {
                try {
                  if (!draft || draft.status !== "draft" || typeof draft.name !== "string") return;
                  if (draft.organizerUid && draft.organizerUid !== uid) return;
                  nextDrafts.set(id, {
                    ...draft,
                    id,
                    eventId: id,
                    title: draft.eventName || draft.name,
                    status: "draft",
                    dateISO: draft.dateISO || draft.date ||
                      (draft.startAt ? String(draft.startAt).substring(0, 10) : ""),
                  });
                } catch (error) {
                  logMyEventsError("Could not process an RTDB event draft", error, {
                    eventId: id,
                    source: "realtime-database",
                  });
                }
              });
            draftsById = nextDrafts;
          } catch (error) {
            logMyEventsError("Could not process RTDB event drafts", error, {
              source: "realtime-database",
            });
          }
          draftsLoaded = true;
          renderOwnedEvents();
        },
        (error) => {
          logMyEventsError("Could not load RTDB event drafts", error, {
            source: "realtime-database",
          });
          draftsLoaded = true;
          renderOwnedEvents();
        },
      );
    } catch (error) {
      logMyEventsError("Could not subscribe to RTDB event drafts", error, {
        source: "realtime-database",
      });
      draftsLoaded = true;
      renderOwnedEvents();
    }
  }

  // Fast Authentication & Realtime Load
  function resolveOrganizerAuth() {
    let authResolved = false;

    // Helper to get fallback identifier from localStorage
    const getStoredIdentifier = () => {
      try {
        const storedProfile = JSON.parse(localStorage.getItem("recovibeOrganizerProfile") || "{}");
        return storedProfile?.uid || storedProfile?.id || localStorage.getItem("recovibeOrganizerId") || "";
      } catch {
        return localStorage.getItem("recovibeOrganizerId") || "";
      }
    };

    const handleUserFound = (user) => {
      if (authResolved) return;
      authResolved = true;
      authResolving = false;
      authUnauthenticated = false;
      organizerId = user.uid;
      console.log("[My Events] Fast auth resolved with UID:", organizerId);
      listenToMyEvents(organizerId);
    };

    const handleFallbackAuth = () => {
      if (authResolved) return;
      authResolved = true;
      authResolving = false;

      const fallbackId = getStoredIdentifier();
      if (fallbackId) {
        console.warn("[My Events] Auth timeout reached; using stored identifier:", fallbackId);
        organizerId = fallbackId;
        authUnauthenticated = false;
        listenToMyEvents(organizerId);
      } else {
        console.warn("[My Events] Auth timeout reached and no user session found.");
        authUnauthenticated = true;
        renderOwnedEvents();
      }
    };

    // 1. Immediately check if auth.currentUser is already present on page load
    if (auth?.currentUser) {
      handleUserFound(auth.currentUser);
      return;
    }

    // 2. Set up fallback timeout (1.5 seconds) so the UI never hangs indefinitely
    const authTimeout = setTimeout(() => {
      if (!authResolved) {
        handleFallbackAuth();
      }
    }, 1500);

    // 3. Listen for auth state change
    try {
      const unsubscribe = onAuthStateChanged(auth, (user) => {
        clearTimeout(authTimeout);
        if (user) {
          handleUserFound(user);
        } else if (!authResolved) {
          handleFallbackAuth();
        }
      });
      firestoreEventUnsubscribers.push(unsubscribe);
    } catch (err) {
      logMyEventsError("Could not attach the authentication listener", err);
      clearTimeout(authTimeout);
      handleFallbackAuth();
    }
  }

  resolveOrganizerAuth();

  function showEventNotice(message) {
    let notice = document.getElementById("myEventsNotice");
    if (!notice) {
      notice = document.createElement("div");
      notice.id = "myEventsNotice";
      notice.setAttribute("role", "status");
      notice.tabIndex = -1;
      eventTableBody?.closest("table")?.before(notice);
    }
    notice.textContent = message;
  }

  function renderOwnedEvents() {
    const mergedEvents = new Map();
    [
      ...getDashboardOwnedEvents(),
      ...draftsById.values(),
      ...eventDataById.values(),
      ...firestoreEventsById.values(),
    ].forEach((event) => {
      try {
      const eventIds = [event.sourceEventId, event.eventId, event.id]
        .filter((id) => id !== null && id !== undefined && String(id))
        .map(String);
      let existingEntry = [...mergedEvents.entries()].find(([, existing]) =>
        [existing.sourceEventId, existing.eventId, existing.id]
          .filter((id) => id !== null && id !== undefined && String(id))
          .some((id) => eventIds.includes(String(id))),
      );
      if (!existingEntry && event.firestoreSubmission) {
        const matchKey = getEventMatchKey(event);
        const matches = matchKey
          ? [...mergedEvents.entries()].filter(([, existing]) => getEventMatchKey(existing) === matchKey)
          : [];
        if (matches.length === 1) existingEntry = matches[0];
      }
      const eventId = existingEntry?.[0] || eventIds[0];
      if (eventId) {
        const existingEvent = existingEntry?.[1] || {};
        const mergedEvent = {
          ...existingEvent,
          ...event,
        };
        const sourceEvents = [existingEvent, event];
        const hasPublishedSource = sourceEvents.some((source) =>
          getEventStatusValues(source).includes("published") ||
          [source.published, source.isPublished, source.isLive].some(hasTrueFlag),
        );
        const hasNonPublishedTerminalSource = sourceEvents.some((source) =>
          getEventStatusValues(source).some((status) =>
            ["cancelled", "rejected", "revision"].includes(status),
          ),
        );
        if (hasPublishedSource && !hasNonPublishedTerminalSource) {
          mergedEvent.status = "published";
        }
        mergedEvents.set(eventId, mergedEvent);
      }
      } catch (error) {
        logMyEventsError("Could not merge an event into the organizer list", error, {
          eventId: event?.eventId || event?.id || "unknown",
        });
      }
    });
    organizerEvents = [...mergedEvents.entries()]
      .filter(([eventId]) => !deletedFirestoreEventIds.has(eventId))
      .map(([, event]) => event)
      .sort((a, b) => {
        const aIsDraft = [a.status, a.approvalStatus]
          .some((status) => normalizeStatus(status) === "draft");
        const bIsDraft = [b.status, b.approvalStatus]
          .some((status) => normalizeStatus(status) === "draft");
        if (aIsDraft !== bIsDraft) return aIsDraft ? -1 : 1;
        return createdAtMillis(b) - createdAtMillis(a);
      });
    try {
      renderEvents();
    } catch (error) {
      logMyEventsError("Could not render the organizer event list", error);
      if (eventTableBody) {
        eventTableBody.innerHTML = `
          <tr>
            <td colspan="5">
              <div class="event-table-empty">
                <strong>Couldn't display your events</strong>
                <span>There was a problem displaying your event submissions.</span>
                <button type="button" class="organizer-button" id="btnTryAgain">Try again</button>
              </div>
            </td>
          </tr>`;
      }
    }
    if (
      !authResolving &&
      (authUnauthenticated || firestoreEventsLoaded || (indexLoaded && draftsLoaded))
    ) {
      signalMyEventsPageReady();
    }
    const params = new URLSearchParams(location.search);
    const eventId = params.get("event") || params.get("openEvent");
    if (eventId && indexLoaded && !activeTrackingEventId) {
      const event = organizerEvents.find((item) =>
        String(item.eventId || item.id) === eventId || String(item.sourceEventId || "") === eventId,
      );
      if (event && event.organizerUid === organizerId) {
        openApprovalTracker(String(event.eventId || event.id));
      }
      else if (draftsLoaded && !document.getElementById("myEventMissingNotice")) {
        const notice = document.createElement("div");
        notice.id = "myEventMissingNotice";
        notice.setAttribute("role", "status");
        notice.textContent = "We couldn't find that event in your list.";
        eventTableBody?.closest("table")?.before(notice);
      }
    }
    const newId = params.get("new");
    if (newId && organizerEvents.some((event) =>
      String(event.eventId || event.id) === newId || String(event.sourceEventId || "") === newId,
    )) {
      const notice = document.getElementById("myEventsNotice");
      if (notice) notice.textContent = sessionStorage.getItem("recovibeEventNotice") || "";
      if (missingEventTimeout) clearTimeout(missingEventTimeout);
    } else if (newId && firestoreEventsLoaded && !missingEventTimeout) {
      missingEventTimeout = setTimeout(() => {
        if (!organizerEvents.some((event) =>
          String(event.eventId || event.id) === newId || String(event.sourceEventId || "") === newId,
        )) {
          showEventNotice("Your event was submitted but is taking a moment to appear. Refresh to check.");
          const refresh = document.createElement("button");
          refresh.type = "button";
          refresh.textContent = "Refresh";
          refresh.addEventListener("click", () => location.reload());
          document.getElementById("myEventsNotice")?.append(" ", refresh);
        }
      }, 5000);
    }
  }

  function createDateRangePicker(host, select) {
    const wrapper = document.createElement("div");
    const trigger = document.createElement("button");
    const panel = document.createElement("section");
    wrapper.className = "date-range-picker";
    trigger.className = "date-range-trigger";
    trigger.type = "button";
    trigger.textContent = "All Dates";
    trigger.setAttribute("aria-label", "Date filter: All Dates");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-controls", `${select.id}PickerPanel`);
    panel.className = "date-range-panel";
    panel.id = `${select.id}PickerPanel`;
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-labelledby", `${panel.id}Title`);
    panel.innerHTML = `<header class="date-range-header"><h2 id="${panel.id}Title">Choose date range</h2><button type="button" class="date-range-close" aria-label="Close date picker">&times;</button></header><div class="date-range-quick" role="group" aria-label="Quick date ranges"></div><div class="date-range-months" aria-label="Choose dates"></div><div class="date-range-fields"><label>From<input type="text" inputmode="numeric" autocomplete="off" placeholder="YYYY-MM-DD" aria-label="Start date"></label><label>To<input type="text" inputmode="numeric" autocomplete="off" placeholder="YYYY-MM-DD" aria-label="End date"></label></div><p class="date-range-error" role="alert" aria-live="polite"></p><footer class="date-range-actions"><button type="button" class="date-range-clear">Clear</button><button type="button" class="date-range-cancel">Cancel</button><button type="button" class="date-range-apply">Apply</button></footer>`;
    wrapper.appendChild(trigger);
    host.appendChild(wrapper);
    host.classList.add("date-range-host");
    document.body.appendChild(panel);

    const startInput = panel.querySelector(".date-range-fields label:first-child input");
    const endInput = panel.querySelector(".date-range-fields label:last-child input");
    const quick = panel.querySelector(".date-range-quick");
    const monthsElement = panel.querySelector(".date-range-months");
    const error = panel.querySelector(".date-range-error");
    const pad = (value) => String(value).padStart(2, "0");
    const dateString = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const parseDate = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
      const [year, month, day] = value.split("-").map(Number);
      const date = new Date(year, month - 1, day);
      return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
    };
    const addDays = (date, count) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const rangeFor = (preset) => {
      const day = new Date(today);
      if (preset === "today") return [day, day];
      if (preset === "tomorrow") return [addDays(day, 1), addDays(day, 1)];
      if (preset === "this_week") {
        const start = addDays(day, -day.getDay());
        return [start, addDays(start, 6)];
      }
      if (preset === "this_weekend") {
        if (day.getDay() === 0) return [day, day];
        const saturday = addDays(day, 6 - day.getDay());
        return [saturday, addDays(saturday, 1)];
      }
      if (preset === "next_week") {
        const start = addDays(day, 7 - day.getDay());
        return [start, addDays(start, 6)];
      }
      if (preset === "this_month") return [new Date(day.getFullYear(), day.getMonth(), 1), new Date(day.getFullYear(), day.getMonth() + 1, 0)];
      if (preset === "next_month") return [new Date(day.getFullYear(), day.getMonth() + 1, 1), new Date(day.getFullYear(), day.getMonth() + 2, 0)];
      return null;
    };
    const baseOptions = [
      { value: "today", label: "Today" },
      { value: "tomorrow", label: "Tomorrow" },
      { value: "this_week", label: "This week" },
      { value: "this_weekend", label: "This weekend" },
      { value: "next_week", label: "Next week" },
      { value: "this_month", label: "This month" },
      { value: "next_month", label: "Next month" },
      { value: "all", label: "All time" },
    ];
    const options = [...baseOptions];
    ["upcoming", "past"].forEach((value) => {
      const oldOption = [...select.options].find((option) => option.value === value);
      if (oldOption) options.push({ value, label: oldOption.textContent.trim() });
    });
    let applied = { value: select.value || "all", start: "", end: "" };
    let pending = { ...applied };
    let shownMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    let hoverDate = "";
    let previousBodyOverflow = null;

    function setPending(value, bounds = null) {
      if (value.startsWith("custom:")) {
        const [, start, end] = value.split(":");
        pending = { value: "custom", start, end };
      } else if (bounds) {
        pending = { value, start: dateString(bounds[0]), end: dateString(bounds[1]) };
      } else if (value === "all" || value === "upcoming" || value === "past") {
        pending = { value, start: "", end: "" };
      } else {
        const presetBounds = rangeFor(value);
        pending = presetBounds
          ? { value, start: dateString(presetBounds[0]), end: dateString(presetBounds[1]) }
          : { value: "custom", start: "", end: "" };
      }
      startInput.value = pending.start;
      endInput.value = pending.end;
      if (pending.start) {
        const parsed = parseDate(pending.start);
        if (parsed) shownMonth = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
      }
      error.textContent = "";
      renderCalendars();
    }
    function syncPicker() {
      const start = startInput.value.trim();
      const end = endInput.value.trim();
      const startDate = start ? parseDate(start) : null;
      const endDate = end ? parseDate(end) : null;
      if ((start && !startDate) || (end && !endDate)) {
        error.textContent = "Enter a valid date (YYYY-MM-DD).";
      } else if (startDate && endDate && start && end && start > end) {
        error.textContent = "Start date must be on or before end date.";
      } else {
        error.textContent = "";
      }
      if (pending.value === "custom" && !error.textContent) {
        const effectiveStart = start || end;
        const effectiveEnd = end || start;
        const matchingPreset = options.find(({ value }) => {
          const bounds = rangeFor(value);
          return bounds && dateString(bounds[0]) === effectiveStart &&
            dateString(bounds[1]) === effectiveEnd;
        });
        if (matchingPreset) pending = { ...pending, value: matchingPreset.value };
      }
      const unchanged = pending.value === applied.value
        && pending.start === applied.start
        && pending.end === applied.end;
      panel.querySelector(".date-range-apply").disabled = Boolean(error.textContent) || unchanged;
      quick.querySelectorAll("button").forEach((button) => {
        const active = button.dataset.value === pending.value;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      });
      monthsElement.querySelectorAll(".date-range-day").forEach((button) => {
        const value = button.dataset.date;
        const selected = value === pending.start || value === pending.end;
        const previewEnd = pending.end || hoverDate;
        const lower = previewEnd && previewEnd < pending.start ? previewEnd : pending.start;
        const upper = previewEnd && previewEnd < pending.start ? pending.start : previewEnd;
        button.classList.toggle("selected", selected);
        button.classList.toggle("in-range", Boolean(lower && upper && value > lower && value < upper));
        button.classList.toggle("range-preview-end", Boolean(hoverDate && value === hoverDate));
        if (selected) button.setAttribute("aria-pressed", "true");
        else button.setAttribute("aria-pressed", "false");
      });
    }
    function renderMonth(monthDate, index) {
      const year = monthDate.getFullYear();
      const month = monthDate.getMonth();
      const section = document.createElement("section");
      section.className = "date-range-month";
      section.setAttribute("aria-label", monthDate.toLocaleDateString("en-US", { month: "long", year: "numeric" }));
      const title = document.createElement("h3");
      title.className = "date-range-month-title";
      title.textContent = monthDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      section.appendChild(title);
      const weekdayRow = document.createElement("div");
      weekdayRow.className = "date-range-weekdays";
      weekdayRow.setAttribute("aria-hidden", "true");
      ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].forEach((label) => {
        const weekday = document.createElement("span");
        weekday.textContent = label;
        weekdayRow.appendChild(weekday);
      });
      section.appendChild(weekdayRow);
      const grid = document.createElement("div");
      grid.className = "date-range-days";
      grid.setAttribute("role", "grid");
      const first = new Date(year, month, 1);
      for (let blank = 0; blank < first.getDay(); blank += 1) {
        const spacer = document.createElement("span");
        spacer.className = "date-range-empty-day";
        spacer.setAttribute("aria-hidden", "true");
        grid.appendChild(spacer);
      }
      const count = new Date(year, month + 1, 0).getDate();
      for (let day = 1; day <= count; day += 1) {
        const value = `${year}-${pad(month + 1)}-${pad(day)}`;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "date-range-day";
        button.dataset.date = value;
        button.textContent = String(day);
        button.setAttribute("role", "gridcell");
        button.setAttribute("aria-label", new Date(year, month, day).toLocaleDateString("en-US", { dateStyle: "full" }));
        button.classList.toggle("is-today", value === dateString(today));
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          if (!pending.start || pending.end) {
            pending = { value: "custom", start: value, end: "" };
          } else if (value < pending.start) {
            pending = { value: "custom", start: value, end: pending.start };
          } else {
            pending = { value: "custom", start: pending.start, end: value };
          }
          hoverDate = "";
          startInput.value = pending.start;
          endInput.value = pending.end;
          error.textContent = "";
          renderCalendars();
          monthsElement.querySelector(`[data-date="${pending.end || pending.start}"]`)?.focus();
        });
        grid.appendChild(button);
      }
      section.appendChild(grid);
      if (index > 0) section.classList.add("date-range-next-month");
      return section;
    }
    function renderCalendars() {
      monthsElement.replaceChildren();
      const previous = document.createElement("button");
      previous.type = "button";
      previous.className = "date-range-month-nav date-range-previous";
      previous.setAttribute("aria-label", "Previous month");
      previous.textContent = "\u2039";
      previous.addEventListener("click", (event) => {
        event.stopPropagation();
        shownMonth = new Date(shownMonth.getFullYear(), shownMonth.getMonth() - 1, 1);
        renderCalendars();
        monthsElement.querySelector(".date-range-previous")?.focus();
      });
      const next = document.createElement("button");
      next.type = "button";
      next.className = "date-range-month-nav date-range-next";
      next.setAttribute("aria-label", "Next month");
      next.textContent = "\u203a";
      next.addEventListener("click", (event) => {
        event.stopPropagation();
        shownMonth = new Date(shownMonth.getFullYear(), shownMonth.getMonth() + 1, 1);
        renderCalendars();
        monthsElement.querySelector(".date-range-next")?.focus();
      });
      monthsElement.append(previous, renderMonth(shownMonth, 0), renderMonth(new Date(shownMonth.getFullYear(), shownMonth.getMonth() + 1, 1), 1), next);
      syncPicker();
    }
    options.forEach(({ value, label }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "date-range-quick-option";
      button.dataset.value = value;
      button.textContent = label;
      button.addEventListener("click", () => {
        if (value === "all" || value === "upcoming" || value === "past") setPending(value);
        else setPending(value, rangeFor(value));
      });
      quick.appendChild(button);
    });
    [startInput, endInput].forEach((input) => input.addEventListener("input", () => {
      hoverDate = "";
      const start = startInput.value.trim();
      const end = endInput.value.trim();
      pending = start || end ? { value: "custom", start, end } : { value: "all", start: "", end: "" };
      const enteredDate = parseDate(pending.start) || parseDate(pending.end);
      if (enteredDate) shownMonth = new Date(enteredDate.getFullYear(), enteredDate.getMonth(), 1);
      error.textContent = "";
      renderCalendars();
    }));
    monthsElement.addEventListener("pointerover", (event) => {
      const button = event.target.closest(".date-range-day");
      if (!button || !pending.start || pending.end) return;
      hoverDate = button.dataset.date;
      syncPicker();
    });
    monthsElement.addEventListener("pointerleave", () => {
      if (!hoverDate) return;
      hoverDate = "";
      syncPicker();
    });
    function triggerLabel(selection) {
      if (selection.value === "all") return "All Dates";
      if (selection.value === "upcoming" || selection.value === "past")
        return options.find((option) => option.value === selection.value)?.label || selection.value;
      const preset = options.find((option) => option.value === selection.value);
      if (preset) return preset.label;
      if (selection.start && selection.end) {
        const start = parseDate(selection.start);
        const end = parseDate(selection.end);
        if (start && end) {
          const startLabel = start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
          const endLabel = end.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
          return selection.start === selection.end ? endLabel : `${startLabel} \u2013 ${endLabel}`;
        }
      }
      return "Custom range";
    }
    function validCustomRange() {
      const start = startInput.value.trim();
      const end = endInput.value.trim();
      if (!start && !end) return { value: "all", start: "", end: "" };
      const startDate = parseDate(start || end);
      const endDate = parseDate(end || start);
      if (!startDate || !endDate) {
        error.textContent = "Enter a valid date (YYYY-MM-DD).";
        return null;
      }
      if (start && end && start > end) {
        error.textContent = "Start date must be on or before end date.";
        return null;
      }
      return { value: "custom", start: start || end, end: end || start };
    }
    function closePicker(restore = true) {
      panel.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      if (restore) {
        pending = { ...applied };
        if (pending.start) {
          const parsed = parseDate(pending.start);
          if (parsed) shownMonth = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
        }
        startInput.value = pending.start;
        endInput.value = pending.end;
        error.textContent = "";
        hoverDate = "";
        renderCalendars();
      }
      if (previousBodyOverflow !== null) {
        document.body.style.overflow = previousBodyOverflow;
        previousBodyOverflow = null;
      }
      trigger.focus();
    }
    function positionPanel() {
      if (panel.hidden) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 8;
      const width = Math.min(720, window.innerWidth - margin * 2);
      panel.style.width = `${width}px`;
      panel.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))}px`;
      const height = panel.getBoundingClientRect().height;
      const below = rect.bottom + height + margin <= window.innerHeight;
      const top = below ? rect.bottom + margin : rect.top - height - margin;
      panel.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
    }
    function openPicker() {
      pending = { ...applied };
      startInput.value = pending.start;
      endInput.value = pending.end;
      if (pending.start) {
        const parsed = parseDate(pending.start);
        if (parsed) shownMonth = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
      } else shownMonth = new Date(today.getFullYear(), today.getMonth(), 1);
      error.textContent = "";
      renderCalendars();
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      positionPanel();
      panel.querySelector(".date-range-close").focus();
    }
    trigger.addEventListener("click", () => panel.hidden ? openPicker() : closePicker(true));
    panel.querySelector(".date-range-close").addEventListener("click", () => closePicker(true));
    panel.querySelector(".date-range-cancel").addEventListener("click", () => closePicker(true));
    panel.querySelector(".date-range-clear").addEventListener("click", () => setPending("all"));
    panel.querySelector(".date-range-apply").addEventListener("click", () => {
      let selection = pending;
      if (pending.value === "custom") {
        selection = validCustomRange();
        if (!selection) return;
      }
      applied = { ...selection };
      let value = selection.value;
      if (value === "custom") value = `custom:${selection.start}:${selection.end}`;
      if (![...select.options].some((option) => option.value === value)) {
        select.add(new Option(triggerLabel(selection), value));
      }
      select.value = value;
      trigger.textContent = triggerLabel(selection);
      trigger.setAttribute("aria-label", `Date filter: ${trigger.textContent}`);
      select.dispatchEvent(new Event("change", { bubbles: true }));
      closePicker(true);
    });
    document.addEventListener("click", (event) => {
      if (!panel.hidden && !wrapper.contains(event.target) && !panel.contains(event.target)) closePicker(true);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !panel.hidden) {
        event.preventDefault();
        closePicker(true);
      }
    });
    panel.addEventListener("keydown", (event) => {
      const button = event.target.closest(".date-range-day");
      if (!button) return;
      const [year, month, day] = button.dataset.date.split("-").map(Number);
      const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
      if (!offsets[event.key]) return;
      event.preventDefault();
      const target = new Date(year, month - 1, day + offsets[event.key]);
      const value = dateString(target);
      if (!monthsElement.querySelector(`[data-date="${value}"]`)) {
        shownMonth = new Date(target.getFullYear(), target.getMonth(), 1);
        renderCalendars();
      }
      monthsElement.querySelector(`[data-date="${value}"]`)?.focus();
    });
    window.addEventListener("resize", positionPanel);
    window.addEventListener("scroll", positionPanel, true);
    select.classList.add("date-range-native-select");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;
    select.hidden = true;
    if (select.parentElement !== host) host.appendChild(select);
    host.insertBefore(wrapper, select);
    const currentValue = select.value || "all";
    setPending(currentValue);
    applied = { ...pending };
    trigger.textContent = triggerLabel(applied);
    trigger.setAttribute("aria-label", `Date filter: ${trigger.textContent}`);
    renderCalendars();
  }

  // Initialization
  function initializeMyEventsPage() {
    if (todayElement) {
      todayElement.textContent = new Date().toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
      });
    }

    createDateRangePicker(dateFilter.parentElement, dateFilter);
    setupEventListeners();
    window.setInterval(renderEvents, 60000);
    renderOwnedEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeMyEventsPage, {
      once: true,
    });
  } else {
    initializeMyEventsPage();
  }
})();
