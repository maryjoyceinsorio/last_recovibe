import { auth, db, rtdb, functions, isFirebaseConfigured } from "../UserStudent/firebaseConfig.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { ref, onValue, off, get } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  buildApprovalUpdate,
  EVENT_APPROVAL_STAGES,
  getEventStage,
  getStages,
  getCurrentStageKey,
  isFullyApproved as isEventFullyApproved,
} from "../eventWorkflow.js";
import { eventBoundaryMillis } from "../UserEventOrganizer/eventOrganizerDashboardDates.js";
import { sortCategories, sortCategoryText } from "../categorySort.mjs";
import {
  getVenueApprovalTimerMarkup,
  updateVenueApprovalCountdowns,
} from "../venueApprovalCountdown.mjs";

(() => {
  "use strict";
  const venueApprovalCountdownInterval = window.setInterval(updateVenueApprovalCountdowns, 1000);
  window.addEventListener("pagehide", () => window.clearInterval(venueApprovalCountdownInterval), { once: true });

  function showReviewDecisionConfirm({
    title,
    message,
    confirmText,
    cancelText = "Cancel",
  }) {
    const overlay = document.getElementById("reviewDecisionConfirmOverlay");
    const titleElement = document.getElementById("reviewDecisionConfirmTitle");
    const messageElement = document.getElementById("reviewDecisionConfirmMessage");
    const primaryButton = document.getElementById("reviewDecisionConfirmPrimary");
    const cancelButton = document.getElementById("reviewDecisionConfirmCancel");
    const closeButton = document.getElementById("reviewDecisionConfirmClose");
    if (!overlay || !titleElement || !messageElement || !primaryButton || !cancelButton || !closeButton) {
      return Promise.resolve(false);
    }

    return new Promise((resolve) => {
      titleElement.textContent = title;
      messageElement.textContent = message;
      primaryButton.textContent = confirmText;
      cancelButton.textContent = cancelText;
      cancelButton.hidden = !cancelText;
      closeButton.hidden = !cancelText;
      overlay.hidden = false;

      const finish = (confirmed) => {
        overlay.hidden = true;
        primaryButton.removeEventListener("click", handlePrimary);
        cancelButton.removeEventListener("click", handleCancel);
        closeButton.removeEventListener("click", handleCancel);
        overlay.removeEventListener("click", handleBackdrop);
        document.removeEventListener("keydown", handleKeydown);
        resolve(confirmed);
      };
      const handlePrimary = () => finish(true);
      const handleCancel = () => finish(false);
      const handleBackdrop = (event) => {
        if (event.target === overlay && cancelText) finish(false);
      };
      const handleKeydown = (event) => {
        if (event.key === "Escape" && cancelText) finish(false);
      };

      primaryButton.addEventListener("click", handlePrimary);
      cancelButton.addEventListener("click", handleCancel);
      closeButton.addEventListener("click", handleCancel);
      overlay.addEventListener("click", handleBackdrop);
      document.addEventListener("keydown", handleKeydown);
      primaryButton.focus();
    });
  }

  const approvalNoteForDisplay = (note) =>
    note === "Automatically bypassed because no venue conflict was found."
      ? "Automatically waived because no venue conflict was detected."
      : note;
  const DEBUG = false;
  const ORGANIZATION_FIELDS = [
    "organizationCode",
    "organizationCodes",
    "organizationId",
    "orgCode",
    "org",
    "orgId",
    "organization",
    "organizationName",
    "orgName",
    "organizations",
    "orgIds",
    "assignedOrgs",
    "assignedOrganizations",
    "adviserOrganizations",
    "organizationCodes",
    "orgCodes",
    "adviserOf",
    "courseOrganization",
    "courseOrganizations",
  ];
  const ORGANIZATION_QUERY_FIELDS = [
    "organizationCode",
    "organizationCodes",
    "organizationId",
    "orgCode",
    "org",
    "orgId",
    "organization",
    "organizationName",
    "orgName",
    "organizations",
    "orgIds",
    "assignedOrgs",
    "assignedOrganizations",
    "adviserOrganizations",
    "organizationCodes",
    "orgCodes",
    "adviserOf",
    "courseOrganization",
    "courseOrganizations",
  ];
  const EVENT_ORGANIZATION_FIELDS = [
    "orgId",
    "organizationId",
    "organizationCode",
    "organizerOrg",
    "org",
    "organizerOrganization",
    "organization",
    "organizationName",
    "orgName",
    "orgIds",
    "organizationCodes",
  ];
  const normalizeOrganizationId = (value) =>
    {
      const normalized = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      if (
        normalized === "piie" ||
        normalized === "piee" ||
        normalized.includes("philippineinstituteofindustrialengineers")
      ) return "piie";
      return normalized;
    };
  const organizationIdFromRoleSuffix = (value) =>
    normalizeOrganizationId(value).replace(
      /(?:organizationadviser|organizationadvisor|orgadviser|orgadvisor)/g,
      "",
    );
  const debugLog = (...args) => {
    if (DEBUG) console.debug("[AdminApproval]", ...args);
  };
  const isCscEvent = (event) =>
    ["CSC", "EO-013-CSC"].includes(
      String(event?.organizationCode || "").trim().toUpperCase(),
    ) ||
    String(event?.source || "").trim().toUpperCase() === "CSC";
  const PENDING_APPROVAL_STATUSES = new Set([
    "pending",
    "pending approval",
    "pendingapproval",
    "approval pending",
    "pending review",
    "submitted",
    "in review",
    "under review",
  ]);
  const normalizeQueueExpiryStatus = (value) => {
    const raw = String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (["pending approval", "under review", "in review", "reviewing", "submitted"].includes(raw)) return "pending";
    if (["needs revision", "revision requested", "changes requested", "revision", "rev"].includes(raw)) return "revision";
    if (["rejected", "reject", "rej"].includes(raw)) return "rejected";
    if (["complete", "completed"].includes(raw)) return "completed";
    if (["approve", "fully approved", "ready to publish", "ok", "done"].includes(raw)) return "approved";
    if (["live", "published live"].includes(raw)) return "published";
    if (raw === "canceled") return "cancelled";
    return raw;
  };
  const hasQueueExpiryFlag = (value) =>
    value === true || value === 1 ||
    ["true", "yes", "1"].includes(String(value ?? "").trim().toLowerCase());
  function getQueueExpiryBoundaryMillis(event, isEnd) {
    const schedule = event.schedule && typeof event.schedule === "object"
      ? event.schedule
      : {};
    const timeValues = isEnd
      ? [event.endTime, event.timeEnd, schedule.endTime, schedule.timeEnd, schedule.end]
      : [event.startTime, event.timeStart, schedule.startTime, schedule.timeStart, schedule.start];
    const hasTime = timeValues.some((value) =>
      value !== null && value !== undefined && value !== "",
    );
    const boundaryEvent = hasTime
      ? event
      : { ...event, [isEnd ? "endTime" : "startTime"]: "23:59:59" };
    return eventBoundaryMillis(boundaryEvent, isEnd);
  }
  function isQueueEventExpired(event, now = Date.now()) {
    try {
      if (!event || typeof event !== "object") return false;
      const statuses = [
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
        .map(normalizeQueueExpiryStatus);
      if (statuses.includes("expired")) return true;

      const isPendingReview = (status) => {
        const raw = String(status ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
        return ["pending", "submitted", "pending approval", "under review", "in review", "for revision"]
          .includes(raw) || normalizeQueueExpiryStatus(raw) === "pending";
      };
      const hasPendingReviewStatus = statuses.some(isPendingReview);
      const fullyApproved = isEventFullyApproved(event);
      const hasNonPendingStatus = statuses.some((status) =>
        [
          "approved", "published", "cancelled", "rejected", "disapproved", "draft",
          "completed", "deleted", "rescheduled", "ongoing", "active", "live",
        ].includes(status),
      ) || [
        event.approved,
        event.isApproved,
        event.published,
        event.isPublished,
        event.isLive,
        event.deleted,
        event.isDeleted,
      ].some(hasQueueExpiryFlag) || fullyApproved;

      if (hasPendingReviewStatus && !hasNonPendingStatus) {
        const eventStart = getQueueExpiryBoundaryMillis(event, false);
        if (eventStart !== null && now >= eventStart) return true;
      }

      const hasApprovedStatus = statuses.includes("approved") || fullyApproved;
      const hasConflictingStatus = statuses.some((status) =>
        [
          "published", "cancelled", "rejected", "disapproved", "draft", "deleted",
          "rescheduled", "ongoing", "active", "live",
        ].includes(status),
      );
      const hasPublishedEventMarker = statuses.some((status) =>
        ["published", "completed"].includes(status),
      ) || event.isPublished === true || event.published === true;
      const isApprovedButUnpublished = hasApprovedStatus &&
        (!hasPendingReviewStatus || fullyApproved) &&
        !hasConflictingStatus &&
        !hasPublishedEventMarker &&
        event.isPublished !== true;
      if (!isApprovedButUnpublished) return false;

      const eventEnd = getQueueExpiryBoundaryMillis(event, true);
      return eventEnd !== null && now >= eventEnd;
    } catch (error) {
      console.error("[AdminApproval] Could not determine whether an event is expired:", {
        eventId: event?.eventId || event?.id || "unknown",
        error,
      });
      return false;
    }
  }
  const getRawOrganizationValues = (source, fields = ORGANIZATION_FIELDS) => {
    const values = [];
    fields.forEach((field) => {
      const entries = Array.isArray(source?.[field]) ? source[field] : [source?.[field]];
      entries.forEach((entry) => {
        if (typeof entry === "string" || typeof entry === "number") {
          values.push(String(entry));
          return;
        }
        if (!entry || typeof entry !== "object") return;
        [
          entry.organizationCode,
          entry.organizationId,
          entry.organizationName,
          entry.orgCode,
          entry.org,
          entry.orgId,
          entry.orgName,
          entry.organizerOrg,
          entry.organizerOrganization,
          entry.departmentCode,
          entry.departmentId,
          entry.code,
          entry.id,
          entry.name,
          entry.label,
        ].filter((value) => value != null && value !== "").forEach((value) => {
          values.push(String(value));
        });
      });
    });
    return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))];
  };
  const getOrganizationValues = (source, fields = ORGANIZATION_FIELDS) =>
    [...new Set(getRawOrganizationValues(source, fields).map(normalizeOrganizationId).filter(Boolean))];
  const normalizeHistoryDecision = (value) => {
    const decision = String(value || "").trim().toLowerCase().replace(/[^a-z]/g, "");
    if (decision === "approve") return "approved";
    if (decision === "reject") return "rejected";
    if (["requestchanges", "askedforchanges"].includes(decision)) return "revision";
    return decision;
  };
  const getHistoryStageKey = (entry) => {
    const stage = [
      entry?.stage,
      entry?.stageKey,
      entry?.key,
      entry?.stageId,
      entry?.approvalStage,
      entry?.label,
    ].find((value) => String(value || "").trim());
    return resolveApprovalStage(stage)?.key || null;
  };
  const normalizeProposalHistory = (event) =>
    (Array.isArray(event?.approvalHistory) ? event.approvalHistory : [])
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        ...entry,
        stage: getHistoryStageKey(entry) || entry.stage || entry.stageKey || entry.key || entry.stageId,
        decision: normalizeHistoryDecision(entry.decision || entry.action),
      }));

  import("./AdminNotificationData.js")
    .then(({ startAdminNotificationBadge }) => startAdminNotificationBadge())
    .catch(() => document.querySelectorAll("[data-notification-count]").forEach((badge) => { badge.hidden = true; }));

  const APPROVER_DIRECTORY_DEFAULTS = {
    org_adv: { key: "org_adv", label: "Organization Adviser", stage: 1, defaultOn: true, required: true },
    sir_abelida: { key: "sir_abelida", label: "Laboratory Head, Property Custodian, Administrative Officer", stage: 2, defaultOn: true, required: true },
    hap: { key: "hap", label: "Head of Academic Programs, QAC Coordinator (HAP)", stage: 3, defaultOn: true, required: true },
    osas: { key: "osas", label: "OSAS", stage: 4, defaultOn: true, required: true },
  };
  const APPROVAL_ACCOUNT_STAGES = [
    { key: "org_adv", label: "Organization Adviser", step: 1, required: true, aliases: ["org_adv", "org adviser", "organization adviser", "organization adviser review", "adviser"] },
    { key: "sir_abelida", label: "Laboratory Head, Property Custodian, Administrative Officer", step: 2, required: true, aliases: ["sir_abelida", "abelida", "abelidas", "laboratory head", "property custodian", "administrative officer", "lab head", "lab_head"] },
    { key: "hap", label: "Head of Academic Programs, QAC Coordinator (HAP)", step: 3, required: true, aliases: ["hap", "head of academic programs", "qac coordinator", "head of academic programs qac coordinator"] },
    { key: "osas", label: "OSAS", step: 4, required: true, aliases: ["osas", "osas review"] },
  ];
  const DEFAULT_FIRESTORE_APPROVAL_STAGES = [
    { id: "org_adv", key: "org_adv", step: 1, name: "Organization Adviser", reviewer: "Organization Adviser", required: true },
    { id: "sir_abelida", key: "sir_abelida", step: 2, name: "Laboratory Head, Property Custodian, Administrative Officer", reviewer: "Laboratory Head, Property Custodian, Administrative Officer", required: true },
    { id: "hap", key: "hap", step: 3, name: "Head of Academic Programs, QAC Coordinator (HAP)", reviewer: "Head of Academic Programs, QAC Coordinator (HAP)", required: true },
    { id: "osas", key: "osas", reviewer: "osas", step: 4, name: "osas", reviewer: "osas", required: true },
  ];
  const normalizeApprovalKey = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const isOrgAdviserProfile = (profile) => {
    const identityValues = [
      profile?.role,
      profile?.userRole,
      profile?.roleSuffix,
      profile?.accountNumber,
      profile?.accountNo,
      profile?.account_number,
      profile?.account_no,
      profile?.userType,
      profile?.user_type,
    ].map(normalizeApprovalKey).filter(Boolean);
    return identityValues.some((value) =>
      ["orgadviser", "orgadvisor", "organizationadviser", "organizationadvisor"]
        .some((marker) => value.includes(marker)),
    );
  };
  const isOrganizationAdviserStage = (value) => {
    const values = value && typeof value === "object"
      ? [value.roleKey, value.key, value.id, value.name, value.label, value.reviewer, value.roleSuffix]
      : [value];
    const adviserKeys = new Set(["orgadv", "orgadviser", "orgadvisor", "organizationadviser", "organizationadvisor", "organizationadviserreview"]);
    return values.some((item) => adviserKeys.has(normalizeApprovalKey(item)));
  };
  const isOrgAdviserReviewer = (stage) => isOrganizationAdviserStage(stage);
  const getApprovalStageFromAccountNumber = (profile) => {
    const accountNumbers = [
      profile?.accountNumber,
      profile?.accountNo,
      profile?.account_number,
      profile?.account_no,
    ].map(normalizeApprovalKey).filter(Boolean);
    if (accountNumbers.some((accountNumber) => accountNumber.includes("administrative"))) {
      return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === "sir_abelida");
    }
    if (accountNumbers.some((accountNumber) =>
      accountNumber.includes("orgadviser") || accountNumber.includes("orgadvisor"),
    )) {
      return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === "org_adv");
    }
    if (accountNumbers.some((accountNumber) => accountNumber.includes("hap"))) {
      return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === "hap");
    }
    if (accountNumbers.some((accountNumber) => accountNumber.includes("osas"))) {
      return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === "osas");
    }
    return null;
  };
  const getApprovalStageForProfile = (profile) => {
    if (isOrgAdviserProfile(profile)) {
      return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === "org_adv");
    }
    const accountStage = getApprovalStageFromAccountNumber(profile);
    if (accountStage) return accountStage;

    const identityValues = [
      profile?.approvalStage,
      profile?.approvalStageKey,
      profile?.assignedApprovalStage,
      profile?.approverStage,
      profile?.approverKey,
      profile?.approvalRole,
      profile?.approverRole,
      profile?.roleSuffix,
      profile?.assignedRole,
      profile?.assignedApprover,
      profile?.adminRole,
      profile?.roleName,
      profile?.stageKey,
      profile?.position,
      profile?.role,
      profile?.userRole,
      profile?.userType,
      profile?.user_type,
    ].map(normalizeApprovalKey).filter(Boolean);
    const matches = APPROVAL_ACCOUNT_STAGES.filter((stage) =>
      identityValues.some((value) => resolveApprovalStage(value)?.key === stage.key),
    );
    return matches.length === 1 ? matches[0] : null;
  };
  const resolveApprovalStage = (value) => {
    const normalized = normalizeApprovalKey(value);
    const exactMatch = APPROVAL_ACCOUNT_STAGES.find((stage) =>
      [stage.key, stage.label, ...stage.aliases]
        .some((candidate) => normalizeApprovalKey(candidate) === normalized),
    );
    if (exactMatch) return exactMatch;
    const roleKey = normalized.includes("headofacademicprograms") ||
      normalized.includes("qaccoordinator")
      ? "hap"
      : normalized.includes("organizationadviser") ||
          normalized.includes("organizationadvisor") ||
          normalized.includes("orgadviser") ||
          normalized.includes("orgadvisor")
        ? "org_adv"
        : normalized.includes("laboratoryhead") ||
            normalized.includes("propertycustodian") ||
            normalized.includes("administrativeofficer")
          ? "sir_abelida"
          : null;
    return APPROVAL_ACCOUNT_STAGES.find((stage) => stage.key === roleKey) || null;
  };
  const isVenueApprovalStage = (stage) => {
    const values = [stage?.key, stage?.id, stage?.name, stage?.label, stage?.reviewer];
    return values.some((value) => {
      const normalized = normalizeApprovalKey(value);
      return normalized === "sirabelida" ||
        normalized.includes("laboratoryhead") ||
        normalized.includes("propertycustodian") ||
        normalized.includes("administrativeofficer") ||
        normalized.includes("venueapprover") ||
        normalized.includes("venueapproval") ||
        normalized === "venue";
    });
  };
  const resolveApprovalStageFromValues = (values) => values
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .map(resolveApprovalStage)
    .find(Boolean) || null;

  const root = document.getElementById("approvalRoot");
  const toastElement = document.querySelector(".admin-toast");
  if (!document.querySelector("[data-admin-event-details-styles]")) {
    const detailsStyles = document.createElement("link");
    detailsStyles.rel = "stylesheet";
    detailsStyles.href = new URL("../EventDetailsModal.css", import.meta.url).href;
    detailsStyles.dataset.adminEventDetailsStyles = "true";
    document.head.appendChild(detailsStyles);
  }

  // Application State
  let currentAdminUid = null;
  let currentAdminProfile = null;
  let currentAdminOrganizationIds = new Set();
  let currentAdminOrganizationQueryValues = [];
  let diagnosticAdminUserOrganizations = [];
  let diagnosticUsersOrganizations = [];
  let diagnosticApproverOrganizations = [];
  let diagnosticGlobalConfigOrganizations = [];
  const reserveAutoApprovalStorageKey = "recovibe_reserve_auto_approval";
  let reserveAutoApprovalStorageMode = "local";
  function parseReserveAutoApprovalPreference(value) {
    if (value === "true") return true;
    if (value === "false") return false;
    return null;
  }
  function readReserveAutoApprovalPreference() {
    try {
      const localValue = parseReserveAutoApprovalPreference(
        localStorage.getItem(reserveAutoApprovalStorageKey),
      );
      reserveAutoApprovalStorageMode = "local";
      return localValue ?? true;
    } catch (error) {
      console.warn("[AdminApproval] Local storage is unavailable for Reserve Auto-Approval:", error);
    }
    reserveAutoApprovalStorageMode = "memory";
    return true;
  }
  function reserveAutoApprovalPersistenceLabel() {
    if (reserveAutoApprovalStorageMode === "memory") return " · this page only";
    return "";
  }
  let reserveAutoApprovalEnabled = readReserveAutoApprovalPreference();
  window.addEventListener("storage", (event) => {
    if (event.key !== reserveAutoApprovalStorageKey) return;
    reserveAutoApprovalEnabled = event.newValue !== "false";
    reserveAutoApprovalStorageMode = "local";
    const currentToggle = root?.querySelector("#reserveAutoApprovalToggle");
    const currentFeedback = root?.querySelector("#reserveAutoApprovalFeedback");
    if (currentToggle) currentToggle.checked = reserveAutoApprovalEnabled;
    if (currentFeedback) {
      currentFeedback.textContent = reserveAutoApprovalEnabled
        ? "Auto-approval enabled"
        : "Manual review active";
      currentFeedback.classList.remove("is-storage-fallback");
    }
  });
  let verifiedAdminProfileUid = null;
  let currentAdminKey = null; // e.g. "org_adv"
  let requestedQueueFocusEventId = "";
  let approverDirectory = { ...APPROVER_DIRECTORY_DEFAULTS };

  let queueItems = [];
  let firestorePendingEvents = [];
  let firestoreScopedEventIds = new Set();
  let firestorePendingEventsError = "";
  let firestorePendingEventsLoaded = false;
  let firestoreReviewHistoryEvents = [];
  let firestoreReviewHistoryError = "";
  let firestoreReviewHistoryLoaded = false;
  let approvalPageLoadSignaled = false;
  const pendingInitialApprovalSources = new Set([
    "directory",
    "firestore",
    "queue",
    "decisions",
  ]);
  function settleInitialApprovalSource(source) {
    pendingInitialApprovalSources.delete(source);
    if (!pendingInitialApprovalSources.size && !approvalPageLoadSignaled) {
      approvalPageLoadSignaled = true;
      window.dispatchEvent(new Event("page-data-ready"));
    }
  }
  let recentDecisions = [];
  let activeReviewEventId = null;
  const REVIEW_HISTORY_STATE_KEY = "__recovibeAdminReview";
  let activeEvent = null;
  let activeApproval = null;
  let activeFirestoreReview = false;
  let activeReviewReadOnly = false;
  const reportedStepNormalization = new Set();
  let firestoreProposalLoadError = "";

  let queueListenerRef = null;
  let decisionsListenerRef = null;
  let activeEventRef = null;
  let activeApprovalRef = null;
  let firestorePendingEventsUnsubscribe = null;
  let firestoreReviewHistoryUnsubscribe = null;
  let activeFirestoreEventUnsubscribe = null;
  let toastTimer = null;
  let firestorePendingEventsTimeout = null;
  let firestoreProposalLoadTimeout = null;
  let adminStartupTimeout = null;
  let adminStartupExpired = false;
  let unsubscribeAuthState = null;
  let authStateHandler = null;

  // Logout Handler
  const logoutBtn = document.querySelector(".admin-logout");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      try {
        if (auth) await signOut(auth);
      } catch (error) {
        console.error("Could not sign out administrator:", error);
      }
      localStorage.removeItem("recovibeAdminId");
      localStorage.removeItem("recovibeAdminProfile");
      location.href = "AdminLogin.html";
    });
  }

  function esc(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (ch) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[ch]
    );
  }
  function outsideVenuePinMarkup(event, venue) {
    const venueText = [venue, event?.venue, event?.location].filter(Boolean).join(" ");
    if (!/\boutside\s+pup\b/i.test(venueText)) return "";
    const venueName = String(event?.customVenueName || event?.venueName || "").trim();
    const address = String(event?.outsideVenueLocation || event?.customVenueAddress || event?.venueAddress || "").trim();
    const embeddedLocation = venueText.match(/\bLocation:\s*([^)]+)/i)?.[1]?.trim() || "";
    const fallback = /others\s*\|\s*outside\s*pup/i.test(venueText) ? embeddedLocation : "";
    const query = [...new Set([venueName, address, fallback].filter(Boolean))].join(", ");
    if (!query) return "";
    const href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
    return `<a class="student-event-maps-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open outside venue in Google Maps" title="Open outside venue in Google Maps"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 10c0 5.5-8 12-8 12S4 15.5 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></svg></a>`;
  }

  function getAccountStage() {
    const profileStage = getApprovalStageForProfile(currentAdminProfile);
    if (profileStage) return profileStage;

    const directoryEntry = approverDirectory[currentAdminKey];
    const knownStage = resolveApprovalStage(currentAdminKey || directoryEntry?.key);
    if (knownStage) return knownStage;
    if (!directoryEntry || !currentAdminKey) return null;
    return {
      ...directoryEntry,
      key: currentAdminKey,
      label: String(directoryEntry.label || directoryEntry.name || currentAdminKey),
      roleKey: currentAdminKey === "org_adv" ? "org_adv" : "",
    };
  }

  function canManageReserveAutoApproval() {
    const accountStage = getAccountStage();
    if (accountStage?.key) return accountStage.key === "sir_abelida";

    const profileRoles = [
      currentAdminProfile?.role,
      currentAdminProfile?.userRole,
      currentAdminProfile?.adminRole,
      currentAdminProfile?.userType,
    ].map(normalizeApprovalKey);
    return profileRoles.some((role) =>
      ["admin", "administrator", "superadmin", "superadministrator"].includes(role),
    );
  }

  function getStageLabel(key, event = null) {
    const proposalStage = event
      ? getConfiguredFirestoreStages(event).find((stage) => stage.key === key)
      : null;
    if (proposalStage?.label) return proposalStage.label;
    return resolveApprovalStage(key)?.label ||
      approverDirectory[key]?.label || key || "Approval role not assigned";
  }

  function formatQueueDate(value) {
    const text = String(value || "").trim();
    if (!text) return "Date TBA";
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    const date = dateOnly
      ? new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12))
      : new Date(text);
    return Number.isNaN(date.getTime())
      ? text
      : date.toLocaleDateString("en-US", {
          timeZone: "Asia/Manila",
          month: "short",
          day: "numeric",
          year: "numeric",
        });
  }

  function getProfileName(profile, fallback = "") {
    if (!profile || typeof profile !== "object") return fallback;
    const nameParts = [profile.firstName, profile.middleName, profile.lastName]
      .map((part) => String(part || "").trim())
      .filter(Boolean);
    return String(profile.fullName || profile.name || profile.displayName || nameParts.join(" ") || fallback).trim();
  }

  async function loadAdminProfileSafely(user, cachedProfile) {
    if (!user || !db) throw new Error("Please sign in with an Admin account.");
    const [adminProfileResult, userProfileResult, approverOrganizationsResult, globalConfigResult] = await Promise.allSettled([
      getDoc(doc(db, "adminUser", user.uid)),
      getDoc(doc(db, "users", user.uid)),
      getDoc(doc(db, "approverOrganizations", user.uid)),
      getDoc(doc(db, "system_settings", "global_config")),
    ]);
    const adminProfile = adminProfileResult.status === "fulfilled" && adminProfileResult.value.exists()
      ? adminProfileResult.value.data()
      : null;
    const userProfile = userProfileResult.status === "fulfilled" && userProfileResult.value.exists()
      ? userProfileResult.value.data()
      : null;
    const approverOrganizations = approverOrganizationsResult.status === "fulfilled" &&
      approverOrganizationsResult.value.exists()
      ? approverOrganizationsResult.value.data()
      : null;
    const globalConfig = globalConfigResult.status === "fulfilled" &&
      globalConfigResult.value.exists()
      ? globalConfigResult.value.data() || {}
      : {};
    const signedInEmail = String(user.email || cachedProfile.email || "").trim().toLowerCase();
    const organizationDirectory = Array.isArray(globalConfig.organizations)
      ? globalConfig.organizations.map((organization) =>
          typeof organization === "object" && organization
            ? organization
            : { code: String(organization || "") },
        )
      : globalConfig.organizations && typeof globalConfig.organizations === "object"
        ? Object.entries(globalConfig.organizations).map(([code, organization]) => ({
            code,
            ...(organization && typeof organization === "object" ? organization : {}),
          }))
        : [];
    const emailMatchedOrganizations = [];
    const collectAdviserEmailMatches = (organization) => {
      if (!organization || typeof organization !== "object") return;
      const adviserEntries = [
        organization.adviserEmail,
        organization.adviserEmails,
        organization.adviser?.email,
        organization.adviser,
        organization.reviewers,
        organization.reviewerEmail,
        organization.email,
      ].flatMap((value) => Array.isArray(value) ? value : [value]);
      const emails = adviserEntries.flatMap((value) =>
        typeof value === "object"
          ? [value.email, value.reviewerEmail, value.adviserEmail]
          : [value],
      ).map((value) => String(value || "").trim().toLowerCase()).filter(Boolean);
      if (signedInEmail && emails.includes(signedInEmail)) {
        emailMatchedOrganizations.push(
          organization.organizationCode || organization.orgCode ||
          organization.org?.code || organization.org?.id ||
          (typeof organization.org === "string" ? organization.org : "") ||
          organization.code || organization.id ||
          organization.organization?.code || organization.organization?.id ||
          organizationIdFromRoleSuffix(organization.roleSuffix) ||
          (typeof organization.organization === "string" ? organization.organization : "") ||
          organization.organizationName || organization.organization?.name ||
          organization.name,
        );
      }
    };
    organizationDirectory.forEach(collectAdviserEmailMatches);
    const profileIdentityRecords = [
      adminProfile,
      userProfile,
      approverOrganizations,
      cachedProfile,
    ].filter((profile) => profile && typeof profile === "object");
    const adviserIdentityValues = profileIdentityRecords.flatMap((profile) => [
      profile.roleSuffix,
      profile.accountNumber,
      profile.accountNo,
      profile.account_number,
      profile.account_no,
      profile.userType,
      profile.user_type,
    ]).map(normalizeOrganizationId).filter(Boolean);
    const adviserSuffixOrganizationIds = adviserIdentityValues
      .map(organizationIdFromRoleSuffix)
      .filter(Boolean);
    const suffixMatchedOrganizations = organizationDirectory
      .filter((organization) => {
        const code = normalizeOrganizationId(
          organization.organizationCode ||
          organization.orgCode ||
          organization.org ||
          organization.code ||
          organization.id ||
          organization.organization?.code ||
          organization.organization?.id ||
          organizationIdFromRoleSuffix(organization.roleSuffix),
        );
        const hasAdviserMarker = adviserIdentityValues.some((value) =>
          ["orgadviser", "orgadvisor", "organizationadviser", "organizationadvisor"]
            .some((marker) => value.startsWith(marker)),
        );
        return code.length >= 3 && hasAdviserMarker &&
          adviserSuffixOrganizationIds.includes(code);
      })
      .map((organization) =>
        organization.organizationCode ||
        organization.orgCode ||
        organization.org ||
        organization.code ||
        organization.id ||
        organization.organization?.code ||
        organization.organization?.id ||
        organizationIdFromRoleSuffix(organization.roleSuffix),
      );
    diagnosticAdminUserOrganizations = [...getOrganizationValues(adminProfile)];
    diagnosticUsersOrganizations = [...getOrganizationValues(userProfile)];
    diagnosticApproverOrganizations = [...getOrganizationValues(approverOrganizations)];
    diagnosticGlobalConfigOrganizations = [...getOrganizationValues(
      { organizations: [...emailMatchedOrganizations, ...suffixMatchedOrganizations] },
    )];
    currentAdminOrganizationIds = new Set([
      ...getOrganizationValues(approverOrganizations),
      ...getOrganizationValues(userProfile),
      ...getOrganizationValues(adminProfile),
      ...getOrganizationValues(cachedProfile),
      ...getOrganizationValues({ organizations: emailMatchedOrganizations }),
      ...getOrganizationValues({ organizations: suffixMatchedOrganizations }),
    ]);
    currentAdminOrganizationQueryValues = [
      ...getRawOrganizationValues(approverOrganizations, ORGANIZATION_QUERY_FIELDS),
      ...getRawOrganizationValues(adminProfile, ORGANIZATION_QUERY_FIELDS),
      ...getRawOrganizationValues(userProfile, ORGANIZATION_QUERY_FIELDS),
      ...getRawOrganizationValues(cachedProfile, ORGANIZATION_QUERY_FIELDS),
      ...getRawOrganizationValues(
        { organizations: [...emailMatchedOrganizations, ...suffixMatchedOrganizations] },
        ORGANIZATION_QUERY_FIELDS,
      ),
    ].filter((value, index, values) => value && values.indexOf(value) === index);
    if (approverOrganizationsResult.status === "rejected") {
      debugLog("Could not read approverOrganizations for user.", {
        uid: user.uid,
        error: approverOrganizationsResult.reason,
      });
    }
    const profile = adminProfile || userProfile || approverOrganizations
      ? { ...(userProfile || {}), ...(approverOrganizations || {}), ...(adminProfile || {}) }
      : null;
    if (!profile) {
      const readError = [adminProfileResult, userProfileResult]
        .find((result) => result.status === "rejected")?.reason;
      if (readError) throw readError;
      if (readError) throw readError;
      throw new Error("No verified Admin profile was found for this account.");
    }
    verifiedAdminProfileUid = user.uid;
    return {
      ...cachedProfile,
      ...profile,
      uid: user.uid,
      email: user.email || cachedProfile.email || "",
    };
  }

  function isCurrentAdminOrganization(event) {
    if (!isOrgAdviserReviewer(getAccountStage())) return true;
    const eventOrganizationValues = getRawOrganizationValues(event, EVENT_ORGANIZATION_FIELDS);
    const organizationMatch = getOrganizationValues(event, EVENT_ORGANIZATION_FIELDS)
      .some((organizationId) => currentAdminOrganizationIds.has(organizationId));
    if (organizationMatch) return true;
    if (eventOrganizationValues.length) return false;

    const stageKey = getFirestoreCurrentStageKey(event);
    const stage = getConfiguredFirestoreStages(event)
      .find((candidate) => candidate.key === stageKey);
    const stageRole = resolveApprovalStageFromValues([
      stage?.key,
      stage?.source?.key,
      stage?.source?.roleKey,
      stage?.source?.id,
      stage?.label,
      stage?.name,
      stage?.reviewer,
    ])?.key;
    if (stageRole !== "org_adv") return false;
    const assignment = getStageAssignment(event, stage);
    const user = auth?.currentUser;
    return Boolean(
      user &&
      ((assignment.email && user.email &&
        assignment.email === user.email.trim().toLowerCase()) ||
        (assignment.uid && assignment.uid === user.uid)),
    );
  }

  function getFirestoreStageEntries(event) {
    const stageData = event?.approvalStages;
    return Array.isArray(stageData)
      ? stageData.map((stage, index) => [String(stage?.id || index), stage && typeof stage === "object" ? stage : {}])
      : stageData && typeof stageData === "object"
        ? Object.entries(stageData).map(([id, stage]) => [id, stage && typeof stage === "object" ? stage : {}])
        : [];
  }

  function findFirestoreStageSource(entries, stage) {
    return entries.find(([id, source]) => {
      const values = [id, source.key, source.roleKey, source.id, source.name, source.label, source.reviewer];
      return values.some((value) => {
        const resolvedStage = resolveApprovalStage(value);
        return resolvedStage?.key === stage.key;
      });
    })?.[1];
  }

  function getConfiguredFirestoreStages(event) {
    const entries = getFirestoreStageEntries(event);
    if (
      ["organization", "default"].includes(event?.stagesSource) &&
      Array.isArray(event?.approvalStages)
    ) {
      return event.approvalStages
        .filter((stage) => stage && typeof stage === "object")
        .map((stage, index) => ({
          key: String(stage.id || `stage-${index + 1}`),
          label: String(stage.name || stage.label || `Stage ${index + 1}`),
          name: String(stage.name || stage.label || `Stage ${index + 1}`),
          reviewer: String(stage.reviewerName || stage.reviewer || ""),
          reviewerEmail: String(stage.reviewerEmail || "").trim().toLowerCase(),
          step: index + 1,
          required: stage.required !== false,
          source: stage,
        }))
        .sort((left, right) => Number(left.source.order ?? left.step - 1) -
          Number(right.source.order ?? right.step - 1))
        .map((stage, index) => ({ ...stage, step: index + 1 }));
    }
    return APPROVAL_ACCOUNT_STAGES.map((stage, index) => {
      const source = findFirestoreStageSource(entries, stage) || DEFAULT_FIRESTORE_APPROVAL_STAGES[index];
      return {
        key: stage.key,
        label: stage.key === "hap"
          ? "Head of Academic Programs, QAC Coordinator (HAP)"
          : stage.label,
        name: stage.key === "hap"
          ? "Head of Academic Programs, QAC Coordinator (HAP)"
          : stage.label,
        reviewer: source.reviewer || stage.label,
        step: stage.step,
        required: true,
        source,
      };
    });
  }

  function getFirestoreCurrentStageKey(event) {
    if (!event || typeof event !== "object") return null;
    return getCurrentStageKey(event);
  }

  function getNormalizedProposalWorkflow(event, fallbackStageIndex = null) {
    const approvalHistory = normalizeProposalHistory(event);
    const workflow = getEventStage({ ...event, approvalHistory });
    const activeStages = getStages(event);
    const hasStageHistory = approvalHistory.some((entry) => getHistoryStageKey(entry));
    const explicitStageIsApproved = workflow.stages.some(
      (stage) => stage.key === event.approvalCurrentStage && stage.approved,
    );
    const explicitStageKey = activeStages.includes(event.approvalCurrentStage) &&
      !explicitStageIsApproved
      ? event.approvalCurrentStage
      : null;
    const fallbackStageKey = !explicitStageKey &&
      Number.isInteger(fallbackStageIndex) &&
      !hasStageHistory
      ? activeStages[fallbackStageIndex] || null
      : null;
    const currentStageKey = explicitStageKey || fallbackStageKey || getCurrentStageKey({
      ...event,
      approvalHistory,
    }) || workflow.currentStageKey;
    const normalizedStageIndex = activeStages.indexOf(currentStageKey);
    const currentStageIndex = normalizedStageIndex >= 0
      ? normalizedStageIndex
      : workflow.currentStageIndex;
    const expectedStageIndex = currentStageIndex;
    const rawStep = event.approvalCurrentStep ??
      event.currentApprovalStep ??
      event.currentStep ??
      event.approval?.approvalCurrentStep ??
      event.approval?.currentStep;
    const storedStep = rawStep === null || rawStep === undefined || rawStep === ""
      ? null
      : Number(rawStep);
    const zeroBasedMatches = Number.isInteger(storedStep) &&
      storedStep === expectedStageIndex;
    const oneBasedMatches = Number.isInteger(storedStep) &&
      storedStep - 1 === expectedStageIndex;
    const detectedBase = zeroBasedMatches ? 0 : oneBasedMatches ? 1 : null;
    const eventId = String(event.id || event.eventId || "");
    if (
      DEBUG &&
      eventId &&
      storedStep !== null &&
      !reportedStepNormalization.has(eventId)
    ) {
      if (detectedBase === 1) {
        debugLog("Normalized a 1-based approvalCurrentStep while reading proposal.", {
          eventId,
          approvalCurrentStep: storedStep,
          normalizedStep: expectedStageIndex,
        });
        reportedStepNormalization.add(eventId);
      } else if (detectedBase === null) {
        debugLog("approvalCurrentStep disagrees with approvalHistory; using history-derived stage.", {
          eventId,
          approvalCurrentStep: storedStep,
          historyStageIndex: expectedStageIndex,
        });
        reportedStepNormalization.add(eventId);
      }
    }

    return {
      ...workflow,
      approvalHistory,
      currentStageIndex,
      currentStageKey,
      detectedStepBase: detectedBase,
    };
  }

  function classifyProposalForCurrentAdmin(event, fallbackStageIndex = null, isAssignedQueueItem = false) {
    const ownStage = getAccountStage();
    if (!event || typeof event !== "object") return null;
    if (isCurrentReviewerEmailAssigned(event) && isFirestoreActionRequired(event)) {
      return {
        section: "action-required",
        badge: "Action required",
        workflow: getNormalizedProposalWorkflow(event, fallbackStageIndex),
      };
    }
    if (!ownStage) return null;
    const proposalStages = getStages(event);
    const ownProposalStageKey = proposalStages.find((stageKey) => {
      const source = getConfiguredFirestoreStages(event).find((candidate) => candidate.key === stageKey);
      const sourceStageRole = resolveApprovalStageFromValues([
        source?.key,
        source?.source?.key,
        source?.source?.roleKey,
        source?.source?.id,
        source?.label,
        source?.name,
        source?.reviewer,
        source?.source?.reviewerName,
        source?.source?.aliases,
        stageKey,
      ])?.key;
      return stageKey === ownStage.key || sourceStageRole === ownStage.key;
    });
    const ownStageIndex = proposalStages.indexOf(ownProposalStageKey);
    if (ownStageIndex < 0) return null;

    const statusValues = [event.status, event.approvalStatus]
      .map((value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " "));
    if (statusValues.some((status) =>
      ["draft", "withdrawn", "deleted", "paused", "cancelled", "canceled"].includes(status),
    )) {
      return null;
    }

    const workflow = getNormalizedProposalWorkflow(event, fallbackStageIndex);
    const ownHistory = workflow.approvalHistory.filter((entry) => {
      const actorUid = String(
        entry.decidedBy || entry.approvedBy || entry.uid || entry.userId || entry.actorUid || "",
      );
      return getHistoryStageKey(entry) === ownProposalStageKey || actorUid === currentAdminUid;
    });
    const actionHistory = ownHistory.filter((entry) =>
      ["approved", "rejected", "revision"].includes(normalizeHistoryDecision(entry.decision)),
    );
    const hasActed = actionHistory.length > 0;
    const wasRejected = statusValues.includes("rejected") ||
      workflow.approvalHistory.some((entry) =>
        normalizeHistoryDecision(entry.decision) === "rejected",
      );
    const wasRevised = actionHistory.some((entry) =>
      normalizeHistoryDecision(entry.decision) === "revision",
    );
    const currentStageIndex = workflow.currentStageIndex;
    const hasMovedPastStage = currentStageIndex > ownStageIndex ||
      workflow.isFullyApproved;
    const currentStage = workflow.stages[workflow.currentStageIndex] || null;

    if (wasRejected && (hasActed || hasMovedPastStage)) {
      return { section: "reviewed", badge: "Rejected", workflow };
    }
    if (workflow.isFullyApproved) {
      return { section: "reviewed", badge: "Approved", workflow };
    }
    if (wasRevised) {
      return { section: "reviewed", badge: "Needs revision", workflow };
    }
    if (hasActed || hasMovedPastStage) {
      return {
        section: "reviewed",
        badge: `Forwarded to ${currentStage?.label || "the next reviewer"}`,
        workflow,
      };
    }
    if (
      currentStageIndex === ownStageIndex &&
      (isAssignedQueueItem || isFirestoreActionRequired(event))
    ) {
      return { section: "action-required", badge: "Action required", workflow };
    }
    if (workflow.currentStageIndex < ownStageIndex) {
      return { section: "incoming", badge: "Incoming", workflow };
    }
    return null;
  }

  function getReviewHistoryEntries(event) {
    return ["approvalHistory", "reviewHistory", "reviewLogs", "reviewLog"]
      .flatMap((key) => {
        const value = event?.[key];
        if (Array.isArray(value)) return value;
        if (value && typeof value === "object") {
          if (["action", "decision", "by", "reviewer", "stage", "stageKey"].some((field) =>
            Object.prototype.hasOwnProperty.call(value, field),
          )) return [value];
          return Object.values(value);
        }
        return [];
      })
      .filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
  }

  function getReviewHistoryEntryValues(entry, keys) {
    const identityObjects = [
      entry,
      entry.actor,
      entry.approver,
      entry.reviewer,
      entry.user,
      entry.reviewedByUser,
      entry.decidedByUser,
    ].filter((value) => value && typeof value === "object" && !Array.isArray(value));
    const objectKeys = ["uid", "userId", "id", "email", "name", "displayName", "fullName", "role", "roleName", "key", "label"];
    return [
      ...identityObjects.flatMap((identity) => keys.map((key) => identity[key])),
      ...keys.map((key) => entry[key]),
    ].flatMap((value) => {
      if (value == null || value === "") return [];
      if (typeof value !== "object") return [String(value).trim()].filter(Boolean);
      return objectKeys
        .map((key) => value[key])
        .filter((item) => item != null && item !== "")
        .map((item) => String(item).trim())
        .filter(Boolean);
    });
  }

  function getCurrentAdminReviewHistoryEntries(event) {
    const uid = String(currentAdminUid || "").trim();
    const email = String(
      auth?.currentUser?.email || currentAdminProfile?.email || "",
    ).trim().toLowerCase();
    const name = normalizeApprovalKey(getProfileName(
      currentAdminProfile,
      auth?.currentUser?.displayName || email.split("@")[0] || "",
    ));
    const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

    return getReviewHistoryEntries(event).filter((entry) => {
      const uidValues = getReviewHistoryEntryValues(entry, [
        "uid", "userId", "actorUid", "reviewerUid", "decidedByUid",
        "approvedByUid", "decidedBy", "approvedBy", "by",
        "reviewedBy", "reviewer", "actor", "user",
      ]).filter((value) => !isEmail(value) && !resolveApprovalStage(value));
      const emailValues = getReviewHistoryEntryValues(entry, [
        "email", "actorEmail", "reviewerEmail", "decidedByEmail",
        "approvedByEmail", "reviewedByEmail", "by", "reviewedBy", "reviewer", "actor", "user",
      ]).map((value) => value.toLowerCase()).filter(isEmail);
      const nameValues = getReviewHistoryEntryValues(entry, [
        "name", "displayName", "fullName", "actorName", "reviewerName",
        "decidedByName", "approvedByName", "reviewedByName", "byName",
        "by", "reviewedBy", "reviewer", "actor", "user",
      ]).filter((value) => !resolveApprovalStage(value));
      const matchesPerson = Boolean(
        (uid && uidValues.includes(uid)) ||
        (email && emailValues.includes(email)) ||
        (name && nameValues.some((value) => normalizeApprovalKey(value) === name)),
      );
      return matchesPerson;
    });
  }

  function reviewTimestampMillis(value) {
    if (typeof value?.toMillis === "function") return value.toMillis();
    if (typeof value?.toDate === "function") return value.toDate().getTime();
    if (typeof value?.seconds === "number") return value.seconds * 1000;
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  function formatTrackerDate(value) {
    const timestamp = reviewTimestampMillis(value);
    if (!timestamp) return "";
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "Asia/Manila",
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

  function getApprovalTrackerStageTitle(member) {
    const label = member.key.toLowerCase() === "osas" || /^osas$/i.test(member.label)
      ? "Head of Student Affairs and Services (HSAS)"
      : member.label;
    return formatApprovalStageDisplayTitle(label);
  }

  function reviewedEventTimestamp(event) {
    const reviewTimestamps = getCurrentAdminReviewHistoryEntries(event)
      .flatMap((entry) => [entry.timestamp, entry.at, entry.createdAt])
      .map(reviewTimestampMillis)
      .filter((timestamp) => timestamp > 0);
    if (reviewTimestamps.length) return Math.max(...reviewTimestamps);
    return (
      reviewTimestampMillis(event.updatedAt) ||
      reviewTimestampMillis(event.approvalSubmittedAt) ||
      reviewTimestampMillis(event.createdAt)
    );
  }

  function getReviewHistoryBadge(event, entries) {
    const latestEntry = entries[entries.length - 1] || {};
    const decision = normalizeHistoryDecision(latestEntry.decision || latestEntry.action);
    const status = String(event.approvalStatus || event.status || "")
      .trim().toLowerCase().replace(/[\s_-]+/g, " ");
    if (decision === "rejected" || ["rejected", "disapproved"].includes(status)) {
      const allHistory = getReviewHistoryEntries(event);
      const latestRejected = [...allHistory].reverse().find((entry) =>
        ["rejected", "disapproved"].includes(
          normalizeHistoryDecision(entry.decision || entry.action),
        ) ||
        ["rejected", "disapproved"].includes(
          String(entry.status || "").trim().toLowerCase(),
        ),
      );
      const rejectedStage = latestRejected
        ? getHistoryStageKey(latestRejected)
        : null;
      const isCurrentReviewerRejection = Boolean(
        latestRejected &&
        getCurrentAdminReviewHistoryEntries(event).some((entry) =>
          entry === latestRejected ||
          entry === entries[entries.length - 1]
        ),
      );
      if (rejectedStage === "osas") return "Disapproved by HSAS";
      if (isCurrentReviewerRejection) return "Disapproved by You";
      if (rejectedStage) return `Disapproved by ${getStageLabel(rejectedStage, event)}`;
      return "Disapproved";
    }
    if (decision === "revision" || status.includes("revision")) return "Needs revision";
    const workflow = getNormalizedProposalWorkflow(event);
    if (status === "approved" || workflow.isFullyApproved) return "Approved";
    if (decision === "approved") {
      const currentStageKey = getFirestoreCurrentStageKey(event) || workflow.currentStageKey;
      const currentStage = currentStageKey ? getStageLabel(currentStageKey, event) : "";
      return `Forwarded to ${currentStage || "the next reviewer"}`;
    }
    return "Reviewed";
  }

  function hasSkippedAdviserStage(proposal) {
    return Array.isArray(proposal?.approvalSteps) &&
      !getStages(proposal).includes("org_adv");
  }

  function getCurrentFirestoreStage(event) {
    const stageKey = getFirestoreCurrentStageKey(event);
    const stage = getConfiguredFirestoreStages(event).find((candidate) => candidate.key === stageKey);
    return stage && isCurrentUserAssignedToStage(event, stage) ? stage.key : null;
  }

  function getStageAssignment(event, stage) {
    const configuredStage = stage?.source
      ? stage
      : getConfiguredFirestoreStages(event).find((candidate) => candidate.key === stage?.key);
    const source = configuredStage?.source || stage || {};
    const stageRoleKey = resolveApprovalStageFromValues([
      source.key,
      source.roleKey,
      source.id,
      source.name,
      source.label,
      source.reviewer,
      source.reviewerName,
      source.aliases,
      configuredStage?.label,
      configuredStage?.name,
      stage?.label,
      stage?.key,
    ])?.key;
    const keyAssignments = {
      org_adv: ["orgAdviserUid", "organizationAdviserUid", "adviserUid"],
      sir_abelida: ["labHeadUid", "laboratoryHeadUid", "propertyCustodianUid", "sirAbelidaUid"],
      hap: ["hapUid", "qacCoordinatorUid"],
      osas: ["osasUid"],
    };
    const keyEmails = {
      org_adv: ["orgAdviserEmail", "organizationAdviserEmail", "adviserEmail"],
      sir_abelida: ["labHeadEmail", "laboratoryHeadEmail", "propertyCustodianEmail", "sirAbelidaEmail"],
      hap: ["hapEmail", "qacCoordinatorEmail"],
      osas: ["osasEmail"],
    };
    const assignments = event?.approverAssignments?.[stage?.key] ||
      event?.approverAssignments?.[stageRoleKey];
    const directAssignment = assignments && typeof assignments === "object" ? assignments : {};
    const explicitUid = String(
      source.reviewerUid ||
      source.assignedReviewerUid ||
      source.approverUid ||
      source.assignedUid ||
      source.uid ||
      directAssignment.reviewerUid ||
      directAssignment.approverUid ||
      directAssignment.uid ||
      keyAssignments[stage?.key]?.map((field) => event?.[field]).find(Boolean) ||
      keyAssignments[stageRoleKey]?.map((field) => event?.[field]).find(Boolean) ||
      event?.[`${stage?.key}ReviewerUid`] ||
      event?.[`${stage?.key}ApproverUid`] ||
      event?.[`${stageRoleKey}ReviewerUid`] ||
      event?.[`${stageRoleKey}ApproverUid`] ||
      "",
    ).trim();
    const explicitEmail = String(
      source.reviewerEmail ||
      source.assignedReviewerEmail ||
      source.approverEmail ||
      source.assignedEmail ||
      directAssignment.reviewerEmail ||
      directAssignment.approverEmail ||
      directAssignment.email ||
      keyEmails[stage?.key]?.map((field) => event?.[field]).find(Boolean) ||
      keyEmails[stageRoleKey]?.map((field) => event?.[field]).find(Boolean) ||
      event?.[`${stage?.key}ReviewerEmail`] ||
      event?.[`${stage?.key}ApproverEmail`] ||
      event?.[`${stageRoleKey}ReviewerEmail`] ||
      event?.[`${stageRoleKey}ApproverEmail`] ||
      "",
    ).trim().toLowerCase();
    const uid = explicitUid || (
      stageRoleKey !== "org_adv"
        ? String(approverDirectory[stage?.key]?.uid || approverDirectory[stageRoleKey]?.uid || "").trim()
        : ""
    );
    const email = explicitEmail || (
      stageRoleKey !== "org_adv"
        ? String(
            approverDirectory[stage?.key]?.email ||
            approverDirectory[stage?.key]?.reviewerEmail ||
            approverDirectory[stageRoleKey]?.email ||
            approverDirectory[stageRoleKey]?.reviewerEmail ||
            "",
          ).trim().toLowerCase()
        : ""
    );
    return { uid, email };
  }

  function isCurrentUserAssignedToStage(event, stage) {
    const user = auth?.currentUser;
    if (!user || !stage) return false;
    const assignment = getStageAssignment(event, stage);
    const configuredStage = getConfiguredFirestoreStages(event)
      .find((candidate) => candidate.key === stage.key);
    const stageSource = configuredStage?.source || stage.source || {};
    const explicitAssignment = String(
      stageSource.reviewerEmail ||
      stageSource.assignedReviewerEmail ||
      stageSource.approverEmail ||
      stageSource.assignedEmail ||
      event?.approverAssignments?.[stage?.key]?.reviewerEmail ||
      event?.approverAssignments?.[stage?.key]?.assignedEmail ||
      event?.approverAssignments?.[stage?.key]?.approverEmail ||
      event?.approverAssignments?.[stage?.key]?.email ||
      event?.[`${stage?.key}ReviewerEmail`] ||
      event?.[`${stage?.key}ApproverEmail`] ||
      "",
    ).trim();
    const stageRoleKey = resolveApprovalStageFromValues([
      stageSource.key,
      stageSource.roleKey,
      stageSource.id,
      stageSource.name,
      stageSource.label,
      stageSource.reviewer,
      stageSource.reviewerName,
      stageSource.aliases,
      stage.label,
      stage.key,
    ])?.key;
    if (
      isCscEvent(event) &&
      stageRoleKey === getAccountStage()?.key
    ) {
      return verifiedAdminProfileUid === user.uid &&
        getAccountStage()?.key === stageRoleKey;
    }
    if (
      stageRoleKey === "org_adv" &&
      isCurrentAdminOrganization(event)
    ) {
      return verifiedAdminProfileUid === user.uid &&
        getAccountStage()?.key === "org_adv";
    }
    if (
      stageRoleKey === "org_adv" &&
      !explicitAssignment &&
      isCurrentAdminOrganization(event)
    ) {
      return verifiedAdminProfileUid === user.uid &&
        getAccountStage()?.key === "org_adv";
    }
    if (
      assignment.email ||
      assignment.uid
    ) {
      return Boolean(
        (assignment.email && user.email &&
          assignment.email === user.email.trim().toLowerCase()) ||
        (assignment.uid && assignment.uid === user.uid),
      );
    }
    return verifiedAdminProfileUid === user.uid &&
      getAccountStage()?.key === (stageRoleKey || stage.key);
  }

  function isCurrentReviewerEmailAssigned(event) {
    const user = auth?.currentUser;
    if (!user?.email) return false;
    const stageKey = getFirestoreCurrentStageKey(event);
    const stage = getConfiguredFirestoreStages(event).find((candidate) => candidate.key === stageKey);
    if (!stage) return false;
    const assignment = getStageAssignment(event, stage);
    return assignment.email === user.email.trim().toLowerCase();
  }

  async function applyFirestoreDecisionLocally(eventId, decision, note, stage, user) {
    const eventRef = doc(db, "events", eventId);
    return runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(eventRef);
      if (!snapshot.exists()) throw new Error("This proposal no longer exists.");

      const event = snapshot.data() || {};
      const eventStatuses = [event.status, event.approvalStatus]
        .map((value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " "));
      if (eventStatuses.some((status) =>
        ["approved", "published", "rejected", "revision", "cancelled"].includes(status),
      )) {
        throw new Error("This proposal is no longer awaiting an approval decision.");
      }
      const workflow = getEventStage(event);
      const currentStageKey = getFirestoreCurrentStageKey(event);
      if (currentStageKey !== stage.key) {
        throw new Error("This proposal is no longer waiting at your approval stage. Refresh the queue and try again.");
      }
      const currentStage = getConfiguredFirestoreStages(event)
        .find((candidate) => candidate.key === stage.key);
      if (!currentStage || !isCurrentUserAssignedToStage(event, currentStage)) {
        throw new Error("This proposal is assigned to a different reviewer account.");
      }

      const now = Date.now();
      const adminName = getProfileName(
        currentAdminProfile,
        user.displayName || user.email || "Administrator",
      );
      const updates = decision === "approve"
        ? buildApprovalUpdate(event, {
            stageKey: stage.key,
            decidedBy: user.uid,
            decidedByName: adminName,
            now,
          })
        : {
            approvalHistory: [
              ...(Array.isArray(event.approvalHistory) ? event.approvalHistory : []),
              {
                stage: stage.key,
                stageLabel: stage.label,
                decision: "rejected",
                note,
                decidedBy: user.uid,
                decidedByName: adminName,
                timestamp: now,
              },
            ],
            approvalCurrentStage: currentStageKey,
            approvalCurrentStep: workflow.currentStageIndex,
            approvalStatus: "rejected",
            status: "rejected",
            updatedAt: now,
          };

      const nextStage = decision === "approve"
        ? getConfiguredFirestoreStages(event).find(
            (candidate) => candidate.key === updates.approvalCurrentStage,
          )
        : null;
      const nextStageIsVenue = Boolean(nextStage && isVenueApprovalStage(nextStage));
      updates.approvalStage = nextStageIsVenue ? "venue" : null;
      updates.approvalDeadline = null;
      updates.venueConflictReview = false;
      updates.venueConflictIds = [];

      transaction.update(eventRef, updates);
      return { complete: updates.approvalStatus === "approved", alreadyProcessed: false };
    });
  }

  async function repairBadApprovals({ dryRun = true } = {}) {
    const user = auth?.currentUser;
    if (!db || !user || verifiedAdminProfileUid !== user.uid) {
      throw new Error("Sign in with a verified Admin account before running this repair.");
    }

    const approvedSnapshot = await getDocs(query(
      collection(db, "events"),
      where("status", "==", "approved"),
    ));
    const candidates = approvedSnapshot.docs
      .map((snapshot) => ({ id: snapshot.id, event: snapshot.data() || {} }))
      .filter(({ event }) =>
        !getEventStage(event).stages.find((stage) => stage.key === "osas")?.approved,
      );
    const candidateSummary = candidates.map(({ id, event }) => ({
      id,
      title: event.title || event.eventName || event.name || "Untitled event",
      approvalCurrentStep: event.approvalCurrentStep ?? null,
    }));

    if (dryRun) {
      console.info("Dry run: approved events missing OSAS approval that would be repaired:", candidateSummary);
      return { dryRun: true, candidates: candidateSummary, changed: [] };
    }

    const changed = [];
    for (const { id } of candidates) {
      const eventRef = doc(db, "events", id);
      const repaired = await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(eventRef);
        if (!snapshot.exists()) return false;
        const event = snapshot.data() || {};
        if (
          String(event.status || "").trim().toLowerCase() !== "approved" ||
          getEventStage(event).stages.find((stage) => stage.key === "osas")?.approved
        ) {
          return false;
        }
        transaction.update(eventRef, {
          status: "pending",
          approvalStatus: "pending",
          approvalCurrentStep: EVENT_APPROVAL_STAGES.length - 1,
          updatedAt: Date.now(),
        });
        return true;
      });
      if (repaired) changed.push(id);
    }

    console.info("Approval repair completed:", changed);
    return { dryRun: false, candidates: candidateSummary, changed };
  }

  window.repairBadApprovals = repairBadApprovals;

  function showToast(message) {
    if (!toastElement) return;
    toastElement.textContent = message;
    toastElement.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastElement.hidden = true;
    }, 4000);
  }

  // 1. Auth Guard (Must be admin)
  adminStartupTimeout = setTimeout(() => {
    adminStartupExpired = true;
    showDashboardLoadError(new Error("Admin setup timed out."));
  }, 15000);
  authStateHandler = async (user) => {
    if (adminStartupExpired) return;
    try {
      if (!user) {
        location.replace("AdminLogin.html");
        return;
      }
      currentAdminUid = user.uid;
      verifiedAdminProfileUid = null;

      let storedProfile = {};
      try {
        storedProfile = JSON.parse(localStorage.getItem("recovibeAdminProfile") || "{}");
      } catch (error) {
        console.warn("Could not read the cached administrator profile:", error);
      }
      if (storedProfile.uid && storedProfile.uid !== user.uid) storedProfile = {};
      currentAdminProfile = await loadAdminProfileSafely(user, storedProfile);
      if (adminStartupExpired) return;

      const profileRoles = [
        currentAdminProfile.role,
        currentAdminProfile.userRole,
      ].map(normalizeApprovalKey).filter(Boolean);
      const hasReviewerAccess = profileRoles.some((role) =>
        ["admin", "administrator", "superadmin", "superadministrator", "orgadviser", "orgadvisor"]
          .includes(role),
      ) || isOrgAdviserProfile(currentAdminProfile);
      if (!hasReviewerAccess) {
        showDashboardLoadError(new Error("Access restricted to administrators."));
        alert("Access restricted to administrators.");
        location.replace("AdminLogin.html");
        return;
      }

      const assignedStage = getAccountStage();
      const adminName = getProfileName(
        currentAdminProfile,
        auth?.currentUser?.displayName || auth?.currentUser?.email?.split("@")[0] || "",
      );
      const adminPosition = [
        currentAdminProfile.position,
        currentAdminProfile.title,
        currentAdminProfile.role_title,
        currentAdminProfile.approver_role,
        currentAdminProfile.approverRole,
      ].map((value) => String(value || "").trim()).find(Boolean) || "";
      const nameEl = document.querySelector("[data-name]");
      const avatarEl = document.querySelector("[data-avatar]");

      if (nameEl) nameEl.textContent = adminName.toUpperCase();
      if (avatarEl) {
        avatarEl.textContent = adminName
          .trim()
          .split(/\s+/)
          .slice(0, 2)
          .map((p) => p[0])
          .join("")
          .toUpperCase();
      }
      const roleEl = document.querySelector("[data-role]");
      if (roleEl) {
        roleEl.textContent = getStageLabel(assignedStage?.key) || adminPosition;
        roleEl.title = roleEl.textContent;
      }

      await initAdminData();
    } catch (error) {
      showDashboardLoadError(error);
    } finally {
      clearTimeout(adminStartupTimeout);
      adminStartupTimeout = null;
      if (!user && !approvalPageLoadSignaled) {
        settleInitialApprovalSource("directory");
        settleInitialApprovalSource("firestore");
        settleInitialApprovalSource("queue");
        settleInitialApprovalSource("decisions");
      }
    }
  };
  unsubscribeAuthState = onAuthStateChanged(auth, authStateHandler);

  function showDashboardLoadError(error) {
    console.error("Could not initialize the admin approval dashboard:", error);
    settleInitialApprovalSource("directory");
    settleInitialApprovalSource("firestore");
    settleInitialApprovalSource("queue");
    settleInitialApprovalSource("decisions");
    if (!root) return;
    root.innerHTML = `
      <div class="queue-empty-box" role="alert">
        <h3>Couldn't load the approval dashboard</h3>
        <p>Your sign-in is still active. Check your connection and try again.</p>
        <button type="button" class="btn-queue-review" id="retryApprovalDashboard">Try again</button>
      </div>
    `;
    root.querySelector("#retryApprovalDashboard")?.addEventListener("click", () => window.location.reload());
  }

  async function initAdminData() {
    findOrAssignAdminKey();
    const assignedStage = getAccountStage();
    loadApproverDirectory().then(() => {
      settleInitialApprovalSource("directory");
      findOrAssignAdminKey();
      subscribeFirestorePendingEvents();
      subscribeFirestoreReviewHistory();
      if (activeReviewEventId) renderReviewScreen();
      else renderReviewQueue();
    });
    // Check URL parameters for direct review link: ?review={eventId}
    const urlParams = new URLSearchParams(window.location.search);
    const reviewId = urlParams.get("review") || urlParams.get("event") || urlParams.get("id");
    requestedQueueFocusEventId = urlParams.get("focus") || "";
    const reviewSource = urlParams.get("source");

    subscribeRecentDecisions();

    if (reviewId) {
      if (reviewSource === "firestore") {
        openFirestoreProposalReview(reviewId, { updateHistory: false });
      } else {
        openReviewScreen(reviewId, { updateHistory: false });
      }
    } else {
      renderReviewQueue();
    }

    if (!auth?.currentUser) {
      subscribeReviewQueue();
      return;
    }

    subscribeReviewQueue();
  }

  function subscribeFirestorePendingEvents() {
    if (firestorePendingEventsUnsubscribe) {
      firestorePendingEventsUnsubscribe();
      firestorePendingEventsUnsubscribe = null;
    }
    if (firestorePendingEventsTimeout) {
      clearTimeout(firestorePendingEventsTimeout);
      firestorePendingEventsTimeout = null;
    }

    if (!db) {
      firestorePendingEvents = [];
      firestoreScopedEventIds = new Set();
      firestorePendingEventsLoaded = true;
      firestorePendingEventsError = "Firestore is not configured; submitted event proposals cannot be loaded.";
      if (!activeReviewEventId) renderReviewQueue();
      settleInitialApprovalSource("firestore");
      return;
    }

    firestorePendingEvents = [];
    firestoreScopedEventIds = new Set();
    firestorePendingEventsLoaded = false;
    firestorePendingEventsError = "";
    const isOrganizationAdviser = isOrgAdviserReviewer(getAccountStage());
    firestorePendingEventsTimeout = setTimeout(() => {
      firestorePendingEventsTimeout = null;
      if (firestorePendingEventsLoaded) return;
      console.warn("Timed out waiting for pending Firestore event proposals.");
      firestorePendingEventsLoaded = true;
      firestorePendingEventsError = "Couldn't load proposals in time. Check your connection and permissions, then refresh.";
      if (!activeReviewEventId) renderReviewQueue();
      settleInitialApprovalSource("firestore");
    }, 5000);

    try {
      const pendingEventsQuery = query(collection(db, "events"));
      firestorePendingEventsUnsubscribe = onSnapshot(
        pendingEventsQuery,
        (snapshot) => {
          try {
            const classifiedEvents = [];
            const scopedEventIds = new Set();
            const adviserProfileSnapshot = {
              uid: auth?.currentUser?.uid || "",
              email: String(auth?.currentUser?.email || "").trim().toLowerCase(),
              roleStage: getAccountStage()?.key || null,
              organizations: [...currentAdminOrganizationIds],
              organizationsFromAdminUser: diagnosticAdminUserOrganizations,
              organizationsFromUsers: diagnosticUsersOrganizations,
              organizationsFromApproverOrganizations: diagnosticApproverOrganizations,
              organizationsFromGlobalConfigAdviserEmail: diagnosticGlobalConfigOrganizations,
            };
            const pendingEvents = snapshot.docs.filter((eventSnapshot) => {
              const event = eventSnapshot.data() || {};
              const status = String(event.approvalStatus || event.status || "")
                .trim().toLowerCase().replace(/[\s_-]+/g, " ");
              return PENDING_APPROVAL_STATUSES.has(status);
            });
            if (DEBUG) console.warn("[ReviewQueue Diagnostic]", {
                ...adviserProfileSnapshot,
                totalEventsFetched: snapshot.docs.length,
                pendingEventCount: pendingEvents.length,
                events: snapshot.docs.map((eventSnapshot) => {
                const event = eventSnapshot.data() || {};
                const resolvedStage = getFirestoreCurrentStageKey(event);
                const stage = getConfiguredFirestoreStages(event)
                  .find((candidate) => candidate.key === resolvedStage);
                const normalizedEventOrgs = getOrganizationValues(event, EVENT_ORGANIZATION_FIELDS);
                const normalizedStatus = String(event.approvalStatus || event.status || "")
                  .trim().toLowerCase().replace(/[\s_-]+/g, " ");
                const pendingCheck = [
                  "pending",
                  "pending approval",
                  "pendingapproval",
                  "approval pending",
                ].includes(normalizedStatus);
                const stageAssignment = stage ? getStageAssignment(event, stage) : { uid: "", email: "" };
                const organizationMatch = normalizedEventOrgs
                  .some((organizationId) => currentAdminOrganizationIds.has(organizationId));
                const stageRole = stage
                  ? resolveApprovalStageFromValues([
                      stage.source?.key,
                      stage.source?.roleKey,
                      stage.source?.id,
                      stage.source?.name,
                      stage.source?.label,
                      stage.source?.reviewer,
                      stage.source?.reviewerName,
                      stage.source?.aliases,
                      stage.label,
                      stage.key,
                    ])?.key
                  : null;
                const signedInEmail = String(auth?.currentUser?.email || "").trim().toLowerCase();
                return {
                  eventId: eventSnapshot.id,
                  status: event.status ?? null,
                  approvalStatus: event.approvalStatus ?? null,
                  normalizedStatus,
                  pendingCheck,
                  organization: event.organization ?? null,
                  organizationCode: event.organizationCode ?? null,
                  normalizedEventOrgs,
                  organizationMatch,
                  approvalCurrentStage: event.approvalCurrentStage ?? null,
                  approvalCurrentStep: event.approvalCurrentStep ?? event.currentStep ?? null,
                  resolvedStage,
                  stageRole,
                  reviewerEmailMatch: Boolean(
                    stageAssignment.email &&
                    stageAssignment.email === signedInEmail,
                  ),
                  reviewerUidMatch: Boolean(
                    stageAssignment.uid &&
                    stageAssignment.uid === (auth?.currentUser?.uid || ""),
                  ),
                  approvalStageNames: getConfiguredFirestoreStages(event)
                    .map((candidate) => candidate.name || candidate.label),
                  stageAssignment,
                };
                }),
            });
            snapshot.docs.forEach((eventSnapshot) => {
              try {
                const event = {
                  ...(eventSnapshot.data() || {}),
                  id: eventSnapshot.id,
                };
                const statusValues = [
                  event.approvalStatus,
                  event.status,
                ].map((value) => String(
                  value || "",
                ).trim().toLowerCase().replace(/[\s_-]+/g, " "));
                const pendingStatus = statusValues.some((statusValue) =>
                  PENDING_APPROVAL_STATUSES.has(statusValue),
                );
                const resolvedStage = getFirestoreCurrentStageKey(event);
                const stage = getConfiguredFirestoreStages(event)
                  .find((candidate) => candidate.key === resolvedStage);
                const stageAssignment = stage ? getStageAssignment(event, stage) : { uid: "", email: "" };
                const normalizedEventOrgs = getOrganizationValues(event, EVENT_ORGANIZATION_FIELDS);
                if (
                  isOrganizationAdviser &&
                  !isCurrentAdminOrganization(event)
                ) {
                  if (pendingStatus) {
                    console.debug("[ReviewQueue] skipped pending event:", {
                      eventId: event.id,
                      status: event.status ?? null,
                      approvalStatus: event.approvalStatus ?? null,
                      normalizedEventOrgs,
                      adviserOrgs: [...currentAdminOrganizationIds],
                      currentStage: resolvedStage,
                      stageAssignment,
                      reason: "organization-mismatch",
                    });
                  }
                  return;
                }
                scopedEventIds.add(eventSnapshot.id);
                if (!pendingStatus) return;
                const classification = classifyProposalForCurrentAdmin(event);
                if (!classification) {
                  if (pendingStatus) {
                    console.debug("[ReviewQueue] skipped pending event:", {
                      eventId: event.id,
                      status: event.status ?? null,
                      approvalStatus: event.approvalStatus ?? null,
                      normalizedEventOrgs,
                      adviserOrgs: [...currentAdminOrganizationIds],
                      currentStage: resolvedStage,
                      stageAssignment,
                      reason: "stage-status-or-assignment-filter",
                    });
                  }
                  return;
                }
                classifiedEvents.push({
                  ...event,
                  currentApprovalStage: classification.workflow.currentStageKey || null,
                  pipelineStatus: classification.section,
                  pipelineBadge: classification.badge,
                  previewOnly: classification.section !== "action-required",
                });
              } catch (error) {
                debugLog("Skipping malformed Firestore proposal.", {
                  id: eventSnapshot.id,
                  error,
                });
              }
            });
            firestorePendingEvents = classifiedEvents;
            firestoreScopedEventIds = scopedEventIds;
            firestorePendingEventsError = "";
          } catch (error) {
            console.error("Could not process Firestore event proposals:", error);
            firestorePendingEvents = [];
            firestoreScopedEventIds = new Set();
            firestorePendingEventsError = "Couldn't load proposals. Check your connection and permissions, then refresh.";
          }
          if (firestorePendingEventsTimeout) {
            clearTimeout(firestorePendingEventsTimeout);
            firestorePendingEventsTimeout = null;
          }
          firestorePendingEventsLoaded = true;
          if (!activeReviewEventId) renderReviewQueue();
          settleInitialApprovalSource("firestore");
        },
        (error) => {
          console.error("Could not load pending Firestore event proposals:", error);
          if (firestorePendingEventsTimeout) {
            clearTimeout(firestorePendingEventsTimeout);
            firestorePendingEventsTimeout = null;
          }
          firestorePendingEvents = [];
          firestoreScopedEventIds = new Set();
          firestorePendingEventsLoaded = true;
          firestorePendingEventsError = "Couldn't load proposals. Check your connection and permissions, then refresh.";
          if (!activeReviewEventId) renderReviewQueue();
          settleInitialApprovalSource("firestore");
        },
      );
    } catch (error) {
      console.error("Could not subscribe to pending Firestore event proposals:", error);
      if (firestorePendingEventsTimeout) {
        clearTimeout(firestorePendingEventsTimeout);
        firestorePendingEventsTimeout = null;
      }
      firestorePendingEvents = [];
      firestoreScopedEventIds = new Set();
      firestorePendingEventsLoaded = true;
      firestorePendingEventsError = "Couldn't load proposals. Check your connection and permissions, then refresh.";
      if (!activeReviewEventId) renderReviewQueue();
      settleInitialApprovalSource("firestore");
    }
  }

  function subscribeFirestoreReviewHistory() {
    if (firestoreReviewHistoryUnsubscribe) {
      firestoreReviewHistoryUnsubscribe();
      firestoreReviewHistoryUnsubscribe = null;
    }
    firestoreReviewHistoryEvents = [];
    firestoreReviewHistoryLoaded = false;
    firestoreReviewHistoryError = "";
    if (!db) {
      firestoreReviewHistoryLoaded = true;
      firestoreReviewHistoryError = "Reviewed proposals are unavailable because Firestore is not configured.";
      if (!activeReviewEventId) renderReviewQueue();
      return;
    }

    try {
      firestoreReviewHistoryUnsubscribe = onSnapshot(
        collection(db, "events"),
        (snapshot) => {
          firestoreReviewHistoryEvents = snapshot.docs.map((eventSnapshot) => ({
            ...(eventSnapshot.data() || {}),
            id: eventSnapshot.id,
            queueSource: "firestore",
          }));
          firestoreReviewHistoryLoaded = true;
          firestoreReviewHistoryError = "";
          if (!activeReviewEventId) renderReviewQueue();
        },
        (error) => {
          console.error("Could not load reviewed proposal history:", error);
          firestoreReviewHistoryEvents = [];
          firestoreReviewHistoryLoaded = true;
          firestoreReviewHistoryError = "Couldn't load reviewed proposals. Check your connection and permissions, then refresh.";
          if (!activeReviewEventId) renderReviewQueue();
        },
      );
    } catch (error) {
      console.error("Could not subscribe to reviewed proposal history:", error);
      firestoreReviewHistoryEvents = [];
      firestoreReviewHistoryLoaded = true;
      firestoreReviewHistoryError = "Couldn't load reviewed proposals. Check your connection and permissions, then refresh.";
      if (!activeReviewEventId) renderReviewQueue();
    }
  }

  async function loadApproverDirectory() {
    if (!rtdb) return;
    try {
      const snap = await get(ref(rtdb, "approverDirectory"));
      const data = snap.val();
      if (data && typeof data === "object") {
        approverDirectory = { ...APPROVER_DIRECTORY_DEFAULTS, ...data };
      }
    } catch (err) {
      console.warn("Could not load approver directory:", err);
    }
  }

  function findOrAssignAdminKey() {
    const assignedStage = getAccountStage();
    if (assignedStage) {
      currentAdminKey = assignedStage.key;
      localStorage.setItem("recovibeAdminKey", currentAdminKey);
      return;
    }

    const uidMatch = Object.entries(approverDirectory).find(([, item]) => item?.uid === currentAdminUid);
    currentAdminKey = resolveApprovalStage(uidMatch?.[0] || uidMatch?.[1]?.key)?.key || uidMatch?.[0] || null;
    if (currentAdminKey) {
      localStorage.setItem("recovibeAdminKey", currentAdminKey);
    } else {
      localStorage.removeItem("recovibeAdminKey");
    }
  }

  // 2. Real-time Subscription to approverQueue/{uid}
  function subscribeReviewQueue() {
    if (queueListenerRef) {
      off(queueListenerRef);
      queueListenerRef = null;
    }

    if (!rtdb || !currentAdminUid) {
      // Demo fallback
      queueItems = [];
      updateQueueBadge(0);
      settleInitialApprovalSource("queue");
      return;
    }

    queueListenerRef = ref(rtdb, `approverQueue/${currentAdminUid}`);
    onValue(queueListenerRef, (snap) => {
      const data = snap.val();
      const items = [];
      if (data && typeof data === "object") {
        Object.entries(data).forEach(([eventId, item]) => {
          try {
            if (!item || typeof item !== "object") return;
            if (!isCurrentAdminOrganization(item)) return;
            const status = String(item.status || "pending").trim().toLowerCase();
            if (["draft", "withdrawn", "deleted"].includes(status)) return;
            items.push({
              ...item,
              eventId: item.eventId || eventId,
              name: item.name || item.title || `Event #${eventId}`,
              date: item.date || item.startAt || "Date TBA",
              venue: item.venue || item.location || "PUP Biñan Campus",
              category: item.category || "Academic & Learning",
              step: item.step || (approverDirectory[currentAdminKey]?.stage || 1),
              status: item.status || "pending",
              paused: Boolean(item.paused || item.status === "paused"),
              updatedAt: item.updatedAt || Date.now(),
            });
          } catch (error) {
            debugLog("Skipping malformed RTDB queue proposal.", { eventId, error });
          }
        });
      }

      // Sort newest first
      items.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
      queueItems = items;

      const activeWaitingCount = items.filter((it) =>
        !it.paused && !isQueueEventExpired(it),
      ).length;
      updateQueueBadge(activeWaitingCount);

      if (!activeReviewEventId) {
        renderReviewQueue();
      }
      settleInitialApprovalSource("queue");
    }, (err) => {
      console.warn("approverQueue listener error:", err);
      settleInitialApprovalSource("queue");
    });
  }

  function updateQueueBadge(count) {
    document.querySelectorAll("[data-queue-count]").forEach((badge) => {
      badge.textContent = count ? String(count) : "";
      badge.hidden = count === 0;
    });
  }

  function getAdminDocumentsLink(value) {
    return getAdminDocumentRecords(value)[0]?.href || "";
  }

  function getAdminDocumentRecords(value) {
    const records = new Map();
    const safeUrl = (candidate) => {
      try {
        const parsed = new URL(String(candidate || ""));
        const host = parsed.hostname.toLowerCase();
        return parsed.protocol === "https:" &&
          (["drive.google.com", "docs.google.com", "firebasestorage.googleapis.com", "storage.googleapis.com"].includes(host) ||
            host.endsWith(".firebasestorage.app"))
          ? parsed.href
          : "";
      } catch {
        return "";
      }
    };
    const visit = (candidate, fallbackName) => {
      if (typeof candidate === "string") {
        candidate.split(/\r?\n/).forEach((line) => {
          const href = safeUrl(line.trim());
          if (href && !records.has(href)) records.set(href, { name: fallbackName || "Supporting document", href });
        });
        return;
      }
      if (Array.isArray(candidate)) {
        candidate.forEach((item, index) => visit(item, item?.fileName || item?.name || `${fallbackName || "Supporting document"} ${index + 1}`));
        return;
      }
      if (!candidate || typeof candidate !== "object") return;
      const name = candidate.fileName || candidate.name || candidate.label || fallbackName || "Supporting document";
      const href = safeUrl(candidate.url || candidate.downloadURL || candidate.downloadUrl || candidate.fileUrl || candidate.href);
      if (href) {
        records.set(href, { name, href });
        return;
      }
      Object.entries(candidate).forEach(([key, item]) => visit(item, key));
    };
    visit(value, "Supporting document");
    return [...records.values()];
  }

  function renderEventDetails(event, approvalFiles = []) {
    const values = (value) => {
      if (value == null || value === "") return [];
      return (Array.isArray(value) ? value : [value]).flatMap((item) =>
        typeof item === "string"
          ? item.split(/\r?\n/).map((part) => part.trim()).filter(Boolean)
          : item == null
            ? []
            : [item],
      );
    };
    const valueText = (value) => {
      if (value == null || value === "") return "";
      if (typeof value !== "object") return String(value);
      return String(value.name || value.title || value.label || value.displayName || "");
    };
    const safeDriveUrl = (value) => {
      try {
        const url = new URL(String(value || ""));
        const host = url.hostname.toLowerCase();
        return url.protocol === "https:" &&
          (["drive.google.com", "docs.google.com", "firebasestorage.googleapis.com", "storage.googleapis.com"].includes(host) ||
            host.endsWith(".firebasestorage.app"))
          ? url.href
          : "";
      } catch {
        return "";
      }
    };
    const collectDriveDocuments = (sources, defaultName, { allowGoogleDrive = true } = {}) => {
      const documents = new Map();
      const safeDocumentUrl = (value) => {
        const href = safeDriveUrl(value);
        if (!href || allowGoogleDrive) return href;
        const host = new URL(href).hostname.toLowerCase();
        return host === "drive.google.com" ||
          host.endsWith(".drive.google.com") ||
          host === "docs.google.com" ||
          host.endsWith(".docs.google.com")
          ? ""
          : href;
      };
      const visit = (value, label) => {
        if (typeof value === "string") {
          value.split(/\r?\n/).forEach((line) => {
            const href = safeDocumentUrl(line.trim());
            if (href && !documents.has(href)) documents.set(href, { name: label || defaultName, href });
          });
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((item, index) => visit(item, item?.name || item?.title || `${label || defaultName} ${index + 1}`));
          return;
        }
        if (!value || typeof value !== "object") return;
        const name = value.name || value.title || value.fileName || label || defaultName;
        const href = safeDocumentUrl(value.url || value.href || value.path || value.downloadURL || value.downloadUrl || value.fileUrl);
        if (href) {
          if (!documents.has(href)) documents.set(href, { name, href });
          return;
        }
        Object.entries(value).forEach(([key, item]) => visit(item, item?.name || item?.title || key));
      };
      sources.forEach((source) => visit(source, defaultName));
      return [...documents.values()];
    };
    const documentLinks = (documents, actionLabel) => documents.length
      ? `<div class="student-event-attachments">${documents.map(({ name, href }) => `
          <div class="student-event-attachment">
            <span class="student-event-attachment-label"><strong>${esc(actionLabel)}</strong><small>${esc(name)}</small></span>
            <a href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(name)}">Open document</a>
          </div>`).join("")}</div>`
      : `<p>Not specified</p>`;
    const listMarkup = (value) => {
      const list = values(value).map(valueText).filter(Boolean);
      return list.length
        ? `<ul class="student-event-list">${list.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`
        : "<p>Not specified</p>";
    };
    const firstDetailValue = (record, fields) => {
      for (const field of fields) {
        const value = record?.[field];
        if (
          value == null ||
          value === "" ||
          (Array.isArray(value) && value.length === 0) ||
          (typeof value === "object" &&
            !Array.isArray(value) &&
            !(value instanceof Date) &&
            Object.keys(value).length === 0)
        ) continue;
        return value;
      }
      return "";
    };
    const detailText = (value) => {
      if (value == null || value === "") return "";
      if (typeof value === "string") return value.trim();
      if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
      if (typeof value === "boolean") return value ? "Yes" : "No";
      if (Array.isArray(value)) return value.map(detailText).filter(Boolean).join(", ");
      if (typeof value !== "object") return "";
      const preferred = [
        "name", "fullName", "full_name", "displayName", "display_name",
        "organizationName", "organization", "partnerName", "facultyName",
        "title", "label", "text", "content", "role", "responsibility",
        "notes", "note", "accessNeeds", "department", "college", "email",
        "phone", "id",
      ];
      const fields = preferred.filter((field) => firstDetailValue(value, [field]));
      return (fields.length ? fields : Object.keys(value))
        .map((field) => detailText(value[field]))
        .filter(Boolean)
        .join(" · ");
    };
    const detailListMarkup = (value, fields) => {
      const titleFields = [
        "name", "fullName", "full_name", "displayName", "display_name",
        "organizationName", "organization", "partnerName", "facultyName",
        "title", "label", "id",
      ];
      const renderItems = (item) => {
        if (item == null || item === "") return "";
        if (Array.isArray(item)) return item.map(renderItems).join("");
        if (typeof item === "string") {
          return item.split(/\r?\n/).map((part) => part.trim()).filter(Boolean)
            .map((part) => `<li>${esc(part)}</li>`).join("");
        }
        if (typeof item !== "object") {
          const text = detailText(item);
          return text ? `<li>${esc(text)}</li>` : "";
        }
        const title = detailText(firstDetailValue(item, titleFields));
        const details = fields.map(([label, aliases]) => {
          const text = detailText(firstDetailValue(item, aliases));
          return text ? `<p><strong>${esc(label)}:</strong> ${esc(text)}</p>` : "";
        }).join("");
        if (title || details) {
          return `<li>${title ? `<strong>${esc(title)}</strong>` : ""}${details}</li>`;
        }
        return Object.values(item).map(renderItems).join("");
      };
      const items = renderItems(value);
      return items ? `<ul class="student-event-list">${items}</ul>` : "";
    };
    const dateText = (value) => {
      const text = String(value || "").trim();
      const datePart = text.match(/\d{4}-\d{2}-\d{2}/)?.[0] || text;
      if (!datePart) return "Not specified";
      const date = new Date(`${datePart.slice(0, 10)}T00:00:00`);
      return Number.isNaN(date.getTime())
        ? datePart
        : `${String(date.getMonth() + 1).padStart(2, "0")} / ${String(date.getDate()).padStart(2, "0")} / ${date.getFullYear()}`;
    };
    const timeText = (value) => {
      const time = String(value || "").trim();
      const match = /^(\d{1,2}):(\d{2})$/.exec(time);
      if (!match) return time || "Not specified";
      const hour = Number(match[1]);
      return `${String(hour % 12 || 12).padStart(2, "0")}:${match[2]} ${hour >= 12 ? "PM" : "AM"}`;
    };
    const dateTimeText = (value) => {
      const text = String(value || "").trim();
      if (!text) return "Not specified";
      const [date, time] = text.split(/[T ]/, 2);
      return `${dateText(date)}${time ? ` · ${timeText(time.slice(0, 5))}` : ""}`;
    };
    const dateStart = event.dateStart || event.dateISO || event.date || event.eventDate || event.startAt;
    const dateEnd = event.dateEnd || event.endDate || event.eventEndDate || event.endAt || dateStart;
    const dailySchedules = Array.isArray(event.dailySchedules) ? event.dailySchedules : [];
    const differentTimesByDay = dailySchedules.length > 0 &&
      (/different\s+time/i.test(String(event.dailySchedule || "")) || dailySchedules.length > 1);
    const startTime = event.timeStart || event.startTime || String(event.startAt || "").split(/[T ]/, 2)[1]?.slice(0, 5);
    const endTime = event.timeEnd || event.endTime || String(event.endAt || "").split(/[T ]/, 2)[1]?.slice(0, 5);
    const timeParts = String(event.time || "").split(/\s*[-–]\s*/);
    const times = [
      timeText(startTime || timeParts[0]),
      timeText(endTime || timeParts[1]),
    ];
    const capacity = event.capacity ?? event.maxCapacity ?? event.maxSlots ?? event.slots;
    const noCapacityLimit = event.capacityMode === "N/A" || capacity == null || capacity === "";
    const parsedCapacity = noCapacityLimit ? null : Number(capacity);
    const total = parsedCapacity == null || !Number.isFinite(parsedCapacity)
      ? null
      : Math.max(0, Math.floor(parsedCapacity));
    const registered = Math.max(
      0,
      Math.floor(Number(event.registeredCount) || 0),
    );
    const expected = event.expectedParticipants ?? event.expectedAttendees ?? registered;
    const slotsLeft = total === null
      ? null
      : Math.max(0, Math.min(total, total - registered));
    const dateInfo = (label, value, extra = "") =>
      `<div class="student-event-info-card"><strong>${esc(label)}</strong><span>${esc(value || "Not specified")} ${extra}</span></div>`;
    const categories = sortCategories(
      values(event.categories || event.category || event.tag).map(valueText).filter(Boolean),
    );
    const categoryTone = (value) => {
      const category = String(value || "").toLowerCase();
      if (/social|arts|culture/.test(category)) return "purple";
      if (/university|campus|community/.test(category)) return "green";
      if (/academic|tech|innovation/.test(category)) return "blue";
      if (/sport|fitness/.test(category)) return "orange";
      return "maroon";
    };
    const source = [
      event.source || event.eventSource || event.campus || event.office,
      event.sourceOther,
    ].filter(Boolean).join(" · ") || "Not specified";
    const audience = [
      ...values(event.targetAudience || event.targetYear).map(valueText),
      ...(values(event.targetDepartments).length ? [`Departments: ${values(event.targetDepartments).map(valueText).join(", ")}`] : []),
      ...(values(event.targetYearLevels).length ? [`Year Levels: ${values(event.targetYearLevels).map(valueText).join(", ")}`] : []),
      ...(values(event.targetSections).length ? [`Sections: ${values(event.targetSections).map(valueText).join(", ")}`] : []),
    ].join(" · ") || "Open to All";
    const organizer = valueText(event.organizerName || event.organizer || event.organization) || "Not specified";
    const organizerRole = valueText(event.organizerRole || event.creatorRole);
    const organizerEmail = event.organizerEmail || event.createdByEmail || "";
    const contact = event.contactPerson && typeof event.contactPerson === "object" ? event.contactPerson : {};
    const contactParts = (typeof event.contactPerson === "string" ? event.contactPerson : event.contactName || "")
      .split(/[\n,|]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const contactEmail = contact.email || event.contactEmail || contactParts.find((part) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(part)) || "";
    const contactPhone = contact.phone || event.contactPhone || contactParts.find((part) => /\+?[\d() -]{7,}/.test(part) && /\d{7}/.test(part)) || "";
    const contactName = valueText(contact.name || event.contactName || contactParts.find((part) => part !== contactEmail && part !== contactPhone)) || "Not specified";
    const contactRole = valueText(contact.role || event.contactRole || contactParts.find((part) => part !== contactName && part !== contactEmail && part !== contactPhone));
    const facultyInChargeValue = event.facultyInCharge || event.faculty_in_charge || "";
    const facultyInChargeName = valueText(
      typeof facultyInChargeValue === "object"
        ? facultyInChargeValue.name || facultyInChargeValue.id
        : facultyInChargeValue || event.facultyInChargeName || event.facultyInChargeId,
    ) || "Not specified";
    const objectives = event.objectives || event.keyDetails || event.detailedInfo || event.focusAreas;
    const requirements = event.requirements && typeof event.requirements === "object" && !Array.isArray(event.requirements)
      ? [...values(event.requirements.required), ...values(event.requirements.recommended)]
      : values(event.requirements);
    const rules = [
      ...values(event.participationRules || event.rules),
      ...values(event.reminders),
      ...requirements,
    ];
    const partners = firstDetailValue(event, [
      "partnerOrganizations", "partnerOrgs", "partner_organizations",
    ]);
    const guests = firstDetailValue(event, [
      "externalGuests", "external_guests", "guests", "guestSpeakers",
    ]);
    const participatingFaculty = firstDetailValue(event, [
      "participatingFaculty", "participating_faculty", "participatingFacultyMembers",
      "participating_faculty_members",
    ]);
    const roleNotes = firstDetailValue(event, [
      "rolesAndNotes", "rolesNotes", "roleNotes", "roles_and_notes", "roles_notes",
    ]);
    const roles = firstDetailValue(event, [
      "roles", "eventRoles", "participantRoles", "rolesAndResponsibilities",
      "roles_and_responsibilities",
    ]) || firstDetailValue(roleNotes, ["roles", "role", "responsibilities"]) ||
      values(partners).map((item) =>
        firstDetailValue(item, ["role", "roles", "responsibility"]),
      ).filter(Boolean);
    const notes = firstDetailValue(event, [
      "collaborationNotes", "collaboration_notes", "eventNotes", "event_notes",
      "notes", "additionalNotes", "additional_notes",
    ]) || firstDetailValue(roleNotes, ["notes", "note", "description"]) ||
      (typeof roleNotes === "string" ? roleNotes : "") ||
      [...values(partners).map((item) => firstDetailValue(item, ["notes", "note"])),
        ...values(guests).map((item) => firstDetailValue(item, ["accessNeeds", "notes", "note"]))]
        .filter(Boolean);
    const partnerMarkup = detailListMarkup(partners, [
      ["Department", ["department"]],
      ["Details", ["subtitle", "description"]],
      ["Role", ["role", "roles", "responsibility"]],
      ["Notes", ["notes", "note"]],
    ]);
    const rolesNotesMarkup = [
      detailText(roles) ? `<p><strong>Roles:</strong> ${esc(detailText(roles))}</p>` : "",
      detailText(notes) ? `<p><strong>Notes:</strong> ${esc(detailText(notes))}</p>` : "",
    ].filter(Boolean).join("");
    const guestsMarkup = detailListMarkup(guests, [
      ["Organization", ["organization", "organizationName", "affiliation"]],
      ["Contact", ["email", "phone", "contact"]],
      ["Role", ["role", "topic"]],
      ["Notes", ["accessNeeds", "notes", "note"]],
    ]);
    const participatingFacultyMarkup = detailListMarkup(participatingFaculty, [
      ["Department", ["department", "college"]],
      ["Email", ["email"]],
      ["Role", ["role", "title"]],
    ]);
    const adminDocuments = collectDriveDocuments(
      [event.adminDocuments, event.adminDocsLink, event.approvalDocuments, event.approvalDocs, event.organizerDocuments, approvalFiles],
      "Admin review document",
      { allowGoogleDrive: false },
    );
    const participantDocuments = collectDriveDocuments(
      [event.participantDocuments, event.attachments, event.participantDocs, event.participantDocumentLink, event.participantDocsLink, event.registrationDocuments],
      "Participant document",
    );
    const schedulesMarkup = dailySchedules.map((schedule, index) => {
      const label = schedule.label || (index === 0 ? "First Day" : index === dailySchedules.length - 1 ? "Last Day" : `Day ${index + 1}`);
      return `<div class="student-event-daily-row"><strong>${esc(label)}</strong><span>${esc(dateText(schedule.date || schedule.dateISO))}</span><strong>Time Start</strong><span>${esc(timeText(schedule.timeStart))}</span><strong>Time End</strong><span>${esc(timeText(schedule.timeEnd))}</span></div>`;
    }).join("");
    const description = String(event.description || event.desc || event.about || "").split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
    const attendance = typeof event.attendanceRequired === "boolean"
      ? event.attendanceRequired ? "Required" : "Not Required"
      : event.attendanceRequired || "Not specified";

    return `
      <header class="student-event-top">
        <div class="student-event-heading">
          <h2 class="student-event-title">${esc(event.eventName || event.title || event.name || "Untitled Event")}</h2>
          <p><strong>Event Organizer:</strong> ${esc(organizer)}</p>
          ${organizerRole ? `<p><strong>Organizer Role:</strong> ${esc(organizerRole)}</p>` : ""}
          ${organizerEmail ? `<p><strong>Organizer Email:</strong> <a href="mailto:${esc(organizerEmail)}">${esc(organizerEmail)}</a></p>` : ""}
          <p><strong>Event Source:</strong> ${esc(source)}</p>
        </div>
        <div class="student-event-header-meta">
          <div><strong>Categories:</strong><div class="student-event-categories">${(categories.length ? categories : ["General"]).map((category) => `<span class="student-event-pill student-event-pill--${categoryTone(category)}">${esc(category)}</span>`).join("")}</div></div>
          <p><strong>Target Audience:</strong> ${esc(audience)}</p>
          <p><strong>Attendance:</strong> ${esc(attendance)}</p>
        </div>
      </header>
      <section class="student-event-info" aria-label="Event schedule and capacity">
        ${dateInfo("Date Start", dateText(dateStart))}
        ${dateInfo("Date End", dateText(dateEnd))}
        ${differentTimesByDay ? "" : dateInfo("Time Start", times[0])}
        ${differentTimesByDay ? "" : dateInfo("Time End", times[1])}
        ${dateInfo("Venue", [event.venue || event.location || event.venueName, event.room || event.roomNumber || event.venueAddress].filter(Boolean).join(" · "), outsideVenuePinMarkup(event, event.venue || event.location || event.venueName))}
        ${dateInfo("Venue Type", event.venueType || event.weatherContingency || "Not specified")}
        ${dateInfo("Max Capacity", total === null || Number.isNaN(total) ? "No limit" : `${total} People`)}
        ${dateInfo("Expected Participants", String(expected))}
        ${dateInfo("Slots Left", slotsLeft == null ? "Open registration" : `${slotsLeft}${total === null ? "" : ` of ${total}`}`)}
      </section>
      ${differentTimesByDay ? `<section class="student-event-daily-schedule"><h3>Different Time Per Day</h3><div>${schedulesMarkup}</div></section>` : ""}
      <section class="student-event-section student-event-registration">
        <h3>Registration Information</h3>
        <div class="student-event-registration-grid">
          <p><strong>Registration Start:</strong> ${esc(dateTimeText(event.registrationStart))}</p>
          <p><strong>Registration End:</strong> ${esc(dateTimeText(event.registrationEnd || event.registrationDeadline))}</p>
          ${event.registrationInfo ? `<p>${esc(event.registrationInfo)}</p>` : ""}
        </div>
      </section>
      <section class="student-event-section student-event-description"><h3>Event Description</h3>${description.length ? description.map((part) => `<p>${esc(part)}</p>`).join("") : "<p>Not specified</p>"}</section>
      <section class="student-event-section"><h3>Rationale</h3><p>${esc(event.rationale || "Not specified")}</p></section>
      <section class="student-event-section"><h3>Objectives</h3>${listMarkup(objectives)}</section>
      <section class="student-event-section"><h3>Rules &amp; Reminders</h3>${listMarkup(rules)}</section>
      ${partnerMarkup ? `<section class="student-event-section"><h3>Partner Orgs</h3>${partnerMarkup}</section>` : ""}
      ${rolesNotesMarkup ? `<section class="student-event-section"><h3>Roles, and Notes</h3>${rolesNotesMarkup}</section>` : ""}
      ${guestsMarkup ? `<section class="student-event-section"><h3>Mga guests</h3>${guestsMarkup}</section>` : ""}
      ${participatingFacultyMarkup ? `<section class="student-event-section"><h3>Participating Faculty Members</h3>${participatingFacultyMarkup}</section>` : ""}
      <section class="student-event-section student-event-documents">
        <h3>Event Approval Documents</h3>
        <span class="document-audience-pill">For Administrators</span>
        <p class="document-section-subtitle">Contains the official event proposal and supporting documents required for administrative review and physical approval.</p>
        ${documentLinks(adminDocuments, "Event Approval Documents")}
      </section>
      <div class="student-event-bottom-grid">
        <section class="student-event-section student-event-contact"><h3>Faculty In Charge</h3><p>${esc(facultyInChargeName)}</p></section>
        <section class="student-event-section student-event-contact"><h3>Contact Person</h3><p><strong>Name:</strong> ${esc(contactName)}</p>${contactRole ? `<p><strong>Role:</strong> ${esc(contactRole)}</p>` : ""}${contactEmail ? `<p><strong>Email:</strong> <a href="mailto:${esc(contactEmail)}">${esc(contactEmail)}</a></p>` : ""}${contactPhone ? `<p><strong>Number:</strong> ${esc(contactPhone)}</p>` : ""}</section>
      </div>
      <section class="student-event-section student-event-documents">
        <h3>Participant Downloadable Documents</h3>
        <span class="document-audience-pill">For Students</span>
        <p class="document-section-subtitle">Contains forms and files that students need to download, complete, sign, or submit before participating in the event.</p>
        ${documentLinks(participantDocuments, "Participant Documents")}
      </section>`;
  }

  // 3. Real-time Subscription to approverDecisions/{uid}
  function subscribeRecentDecisions() {
    if (decisionsListenerRef) {
      off(decisionsListenerRef);
      decisionsListenerRef = null;
    }

    if (!rtdb || !currentAdminUid) {
      settleInitialApprovalSource("decisions");
      return;
    }

    decisionsListenerRef = ref(rtdb, `approverDecisions/${currentAdminUid}`);
    onValue(decisionsListenerRef, (snap) => {
      const data = snap.val();
      const list = [];
      if (data && typeof data === "object") {
        Object.entries(data).forEach(([eventId, row]) => {
          if (row && typeof row === "object") {
            list.push({
              eventId,
              name: row.name || "Event",
              decision: row.decision || "Approved",
              note: row.note || "",
              decidedAt: row.decidedAt || Date.now(),
            });
          }
        });
      }
      list.sort((a, b) => Number(b.decidedAt) - Number(a.decidedAt));
      recentDecisions = list.slice(0, 10);

      if (!activeReviewEventId) {
        renderReviewQueue();
      }
      settleInitialApprovalSource("decisions");
    }, (error) => {
      console.warn("approverDecisions listener error:", error);
      settleInitialApprovalSource("decisions");
    });
  }

  // =========================================================================
  // VIEW 1: REVIEW QUEUE
  // =========================================================================
  function renderReviewQueue() {
    if (!root) return;

    const legacyProposalEvents = [];
    queueItems.forEach((item) => {
      try {
        const eventId = String(item.eventId || "");
        if (!eventId || firestoreScopedEventIds.has(eventId) || !isCurrentAdminOrganization(item)) return;
        const step = Number(item.step);
        const fallbackStageIndex = Number.isInteger(step) && step >= 1 && step <= EVENT_APPROVAL_STAGES.length
          ? step - 1
          : 0;
        const event = {
          ...item,
          id: eventId,
          eventId,
          eventName: item.name || item.title || `Event #${eventId}`,
          status: item.status || "pending",
        };
        const classification = classifyProposalForCurrentAdmin(
          event,
          fallbackStageIndex,
          true,
        );
        if (!classification) return;
        legacyProposalEvents.push({
          ...event,
          queueSource: "rtdb",
          currentApprovalStage: classification.workflow.currentStageKey || null,
          pipelineStatus: classification.section,
          pipelineBadge: classification.badge,
          previewOnly: classification.section !== "action-required",
        });
      } catch (error) {
        debugLog("Skipping malformed RTDB queue proposal.", {
          eventId: item?.eventId || "",
          error,
        });
      }
    });

    const proposalsById = new Map();
    [...firestorePendingEvents, ...legacyProposalEvents].forEach((event) => {
      const eventId = String(event.id || event.eventId || "");
      if (!eventId || proposalsById.has(eventId)) return;
      proposalsById.set(eventId, event);
    });
    const proposals = [...proposalsById.values()]
      .filter((event) => !isQueueEventExpired(event));
    const actionableEvents = proposals.filter((event) => event.pipelineStatus === "action-required");
    const incomingEvents = proposals.filter((event) => event.pipelineStatus === "incoming");
    const reviewedEvents = proposals.filter((event) => event.pipelineStatus === "reviewed");
    const reviewedEventsById = new Map(
      reviewedEvents.map((event) => [String(event.id || event.eventId || ""), event]),
    );
    const historyCandidatesById = new Map();
    [...firestoreReviewHistoryEvents, ...proposals].forEach((event) => {
      if (isQueueEventExpired(event)) return;
      const eventId = String(event.id || event.eventId || "");
      if (eventId) historyCandidatesById.set(eventId, event);
    });
    historyCandidatesById.forEach((event, eventId) => {
      if (!isCurrentAdminOrganization(event)) return;
      if (reviewedEventsById.has(eventId)) return;
      const matchingHistory = getCurrentAdminReviewHistoryEntries(event);
      if (!matchingHistory.length) return;
      const workflow = getNormalizedProposalWorkflow(event);
      reviewedEventsById.set(eventId, {
        ...event,
        id: eventId,
        queueSource: event.queueSource || "firestore",
        currentApprovalStage: event.currentApprovalStage || workflow.currentStageKey || null,
        pipelineStatus: "reviewed",
        pipelineBadge: getReviewHistoryBadge(event, matchingHistory),
        previewOnly: true,
      });
    });
    const displayedReviewedEvents = [...reviewedEventsById.values()]
      .map((event, index) => ({
        event,
        index,
        timestamp: reviewedEventTimestamp(event),
      }))
      .sort((a, b) => b.timestamp - a.timestamp || a.index - b.index)
      .map(({ event }) => event);
    const renderProposalCards = (events, section) => {
      const cards = [];
      events.forEach((event) => {
        try {
            const eventId = String(event.id || event.eventId);
            const eventName = event.eventName || event.title || event.name || "Untitled Event";
            const currentStage = event.pipelineBadge === "Approved"
              ? "Approval Complete"
              : /^Disapproved by /i.test(String(event.pipelineBadge || ""))
                ? event.pipelineBadge
                : event.currentApprovalStage
                  ? getStageLabel(event.currentApprovalStage, event)
                  : "Approval status unavailable";
            const adviserSkipMarker = hasSkippedAdviserStage(event)
              ? "<small>Adviser step skipped by organizer</small>"
              : "";
            const isIncoming = section === "incoming";
            const isReviewed = section === "reviewed";
            const actionRequired = section === "action-required";
            const readOnly = !actionRequired;
            const style = section === "action-required" ? "action" : "incoming";
            const ticketNumber = `RV-APR-${event.eventId || event.id}`;
            const reviewedSearchAttributes = isReviewed
              ? `data-search-ticket="${esc(ticketNumber)}" data-search-name="${esc(eventName)}"`
              : "";
            const cardInteractionAttributes = isIncoming
              ? 'data-openable="false"'
              : 'data-openable="true" tabindex="0"';
            const cardAriaLabel = isIncoming
              ? `aria-label="Incoming proposal ${esc(eventName)}"`
              : isReviewed
                ? `aria-label="Event preview ${esc(eventName)}"`
                : `aria-label="${readOnly ? "Preview" : "Review"} proposal ${esc(eventName)}"`;
            const actionLabel = isReviewed || isIncoming
              ? "Event Preview"
              : readOnly
                ? "Preview proposal"
                : "Review Proposal";
            const buttonAction = event.queueSource === "rtdb" ? "review" : "review-firestore";
            const eventDate = event.queueSource === "rtdb"
              ? formatQueueDate(event.date)
              : formatQueueDate(event.date || event.dateStart || event.startAt);
            const sourceValue = event.source || event.eventSource || event.campus || event.office;
            const sourceText = sourceValue && typeof sourceValue === "object"
              ? sourceValue.name || sourceValue.label || sourceValue.title || ""
              : sourceValue;
            const sourceLabel = /org|organization/i.test(String(sourceText || ""))
              ? "Orgs"
              : String(sourceText || "Orgs");
            const organizerValueText = (value) => {
              if (value == null) return "";
              if (Array.isArray(value)) {
                return value.map(organizerValueText).filter(Boolean).join(", ");
              }
              if (typeof value !== "object") return String(value).trim();
              return String(
                value.acronym || value.organizationCode || value.orgCode ||
                value.code || value.name || value.organizationName ||
                value.orgName || value.title || value.label || value.displayName || "",
              ).trim();
            };
            const organizerLabel = [
              event.organizerOrganization,
              event.organizerOrg,
              event.organizationCode,
              event.orgCode,
              event.organizerName,
              event.organizer,
              event.createdByName,
              event.creatorName,
              event.orgName,
              event.organizationName,
              event.organization,
              event.org,
            ].map(organizerValueText).find(Boolean) || "Not specified";
            const metadataLabel = isIncoming ? "Event Organizer" : "Source";
            const metadataValue = isIncoming ? organizerLabel : sourceLabel;
            const actionRequiredHeader = actionRequired || isIncoming
              ? ""
              : `<div class="queue-card-header">
                  <span class="queue-step-tag">Currently with ${esc(currentStage)}</span>
                  <span class="queue-pipeline-status queue-pipeline-status--${style}">${esc(event.pipelineBadge)}</span>
                </div>`;
            const venueApprovalTimer = getVenueApprovalTimerMarkup(event);
            const outsideVenue = event.venue || event.location || "PUP Biñan Campus";
            const outsideVenuePin = outsideVenuePinMarkup(event, outsideVenue);
            const outsideVenueMeta = outsideVenuePin
              ? `<div class="queue-card-meta-item"><span><strong>Venue:</strong> ${esc(outsideVenue)} ${outsideVenuePin}</span></div>`
              : "";
            const actionRequiredMeta = `<div class="queue-card-meta">
              <div class="queue-card-meta-item"><span><strong>Date:</strong> ${esc(eventDate)}</span></div>
              <div class="queue-card-meta-item"><span><strong>${esc(metadataLabel)}:</strong> ${esc(metadataValue)}</span></div>
              ${outsideVenueMeta}
            </div>`;
            if (event.queueSource === "rtdb") {
              const metadata = actionRequired || isIncoming
                ? actionRequiredMeta
                : `<div class="queue-card-meta">
                    <div class="queue-card-meta-item"><span>${esc(eventDate)}</span></div>
                    <div class="queue-card-meta-item"><span>${esc(outsideVenue)} ${outsideVenuePin}</span></div>
                    <div class="queue-card-meta-item"><span>${esc(sortCategoryText(event.category || "Academic & Learning"))}</span></div>
                  </div>`;
              const cardFooter = `<div class="queue-card-footer">
                    <button type="button" class="btn-queue-review" data-action="${buttonAction}" data-id="${esc(eventId)}" data-read-only="${readOnly}">${actionLabel}</button>
                  </div>`;
              cards.push(`
                <article class="queue-card queue-card--${style}" data-event-id="${esc(eventId)}" data-read-only="${readOnly}" ${cardInteractionAttributes} ${cardAriaLabel} ${reviewedSearchAttributes}>
                  <div>
                    ${actionRequiredHeader}
                    <h3 class="queue-card-title">${esc(eventName)}</h3>
                    ${venueApprovalTimer}
                    ${isReviewed ? `<p class="queue-card-ticket-number">Ticket Number: ${esc(ticketNumber)}</p>` : ""}
                    ${readOnly && !isIncoming ? adviserSkipMarker : ""}
                    ${metadata}
                  </div>
                  ${cardFooter}
                </article>
              `);
              return;
            }
            const eventVenue = event.venue || event.location || "Venue TBA";
            const metadata = actionRequired || isIncoming
              ? actionRequiredMeta
              : `<div class="queue-card-meta">
                  <div class="queue-card-meta-item"><span>${esc(eventDate)}</span></div>
                  <div class="queue-card-meta-item"><span>${esc(eventVenue)} ${outsideVenuePinMarkup(event, eventVenue)}</span></div>
                </div>`;
            const cardFooter = `<div class="queue-card-footer">
                  <button type="button" class="btn-queue-review" data-action="${buttonAction}" data-id="${esc(eventId)}" data-read-only="${readOnly}">${actionLabel}</button>
                </div>`;
            cards.push(`
              <article class="queue-card queue-card--${style}" data-firestore-event-id="${esc(eventId)}" data-read-only="${readOnly}" ${cardInteractionAttributes} ${cardAriaLabel} ${reviewedSearchAttributes}>
                <div>
                  ${actionRequiredHeader}
                  <h3 class="queue-card-title">${esc(eventName)}</h3>
                  ${venueApprovalTimer}
                  ${isReviewed ? `<p class="queue-card-ticket-number">Ticket Number: ${esc(ticketNumber)}</p>` : ""}
                  ${readOnly && !isIncoming ? adviserSkipMarker : ""}
                  ${metadata}
                </div>
                ${cardFooter}
              </article>
            `);
        } catch (error) {
          debugLog("Skipping proposal that could not be rendered.", {
            id: event?.id || event?.eventId || "",
            error,
          });
        }
      });
      return {
        count: cards.length,
        html: cards.length ? `<div class="queue-cards-grid">${cards.join("")}</div>` : "",
      };
    };

    const actionCards = renderProposalCards(actionableEvents, "action-required");
    const incomingCards = renderProposalCards(incomingEvents, "incoming");
    const reviewedCards = renderProposalCards(displayedReviewedEvents, "reviewed");
    updateQueueBadge(actionCards.count);
    const actionSectionHtml = actionCards.count
      ? `<section class="approval-pipeline-group" aria-label="Action Required">
          <div class="approval-pipeline-heading">
            <div>
              <h4>Action Required</h4>
              <p>These event proposals are awaiting your review and approval.</p>
            </div>
            <span class="approval-pipeline-count">${actionCards.count}</span>
          </div>
          ${actionCards.html}
        </section>`
      : "";
    const incomingSectionHtml = incomingCards.count
      ? `<section class="approval-pipeline-group approval-pipeline-group--incoming" aria-label="Incoming Event Proposals">
          <div class="approval-pipeline-heading">
            <div>
              <h4>Incoming Event Proposals</h4>
              <p>These event proposals are undergoing earlier approval stages before reaching you</p>
            </div>
            <span class="approval-pipeline-count">${incomingCards.count}</span>
          </div>
          ${incomingCards.html}
        </section>`
      : "";
    const reviewedEmptyMessage = firestoreReviewHistoryError ||
      (!firestoreReviewHistoryLoaded
        ? "Loading reviewed proposals…"
        : "You haven't reviewed or forwarded any proposals yet.");
    const reviewedSectionHtml = `
        <details open class="approval-pipeline-group approval-pipeline-group--incoming approval-pipeline-group--reviewed">
          <summary class="approval-pipeline-heading" style="cursor:pointer;list-style:none">
            <div>
              <h4>Review History</h4>
              <p>Event proposals you have previously reviewed, approved, forwarded, or returned for revisions.</p>
            </div>
            <span class="approval-pipeline-count">${reviewedCards.count}</span>
          </summary>
          ${reviewedCards.count
            ? reviewedCards.html
            : `<div class="queue-empty-box" role="${firestoreReviewHistoryError ? "alert" : "status"}"><p>${esc(reviewedEmptyMessage)}</p></div>`}
        </details>`;
    const nothingWaitingHtml = actionCards.count === 0
      ? `
        <div class="queue-empty-box">
          <svg viewBox="0 0 24 24" fill="none" stroke="#a8a29e" stroke-width="1.5" width="40" height="40" style="margin-bottom:12px;">
            <circle cx="12" cy="12" r="10"/>
            <path d="M12 6v6l4 2"/>
          </svg>
          <h3>No Actions Needed Yet</h3>
          <p>You have no event proposals currently awaiting your review.</p>
        </div>
      `
      : "";
    const firestoreStatusHtml = !firestorePendingEventsLoaded
      ? `<div class="admin-loading">Loading pending Firestore proposals…</div>`
      : firestorePendingEventsError
        ? `<div class="queue-empty-box" role="alert"><p>${esc(firestorePendingEventsError)}</p></div>`
        : "";
    const firestoreProposalsHtml = `
      <section class="recent-decisions-section approval-pipeline-section">
        ${firestoreStatusHtml}
        ${actionSectionHtml}${incomingSectionHtml}${reviewedSectionHtml}
      </section>
    `;

    // Recent Decisions HTML
    let recentHtml = "";
    const visibleRecentDecisions = isOrgAdviserReviewer(getAccountStage())
      ? []
      : recentDecisions.filter((decision) =>
          !proposalsById.has(String(decision.eventId || "")),
        );
    const reserveAutoApprovalControlHtml = canManageReserveAutoApproval()
      ? `
        <label class="reserve-auto-approval-control">
          <span>Reserve Auto-Approval</span>
          <span class="reserve-auto-approval-switch">
            <input id="reserveAutoApprovalToggle" type="checkbox" role="switch" aria-label="Reserve Auto-Approval" ${reserveAutoApprovalEnabled ? "checked" : ""}>
            <span class="reserve-auto-approval-track" aria-hidden="true"></span>
          </span>
        </label>
        <span id="reserveAutoApprovalFeedback" class="reserve-auto-approval-feedback${reserveAutoApprovalStorageMode === "local" ? "" : " is-storage-fallback"}" role="status">${reserveAutoApprovalEnabled ? "Auto-approval enabled" : "Manual review active"}${reserveAutoApprovalPersistenceLabel()}</span>
      `
      : "";
    if (visibleRecentDecisions.length > 0) {
      recentHtml = `
        <section class="recent-decisions-section">
          <h3>Your Recent Decisions</h3>
          <div class="recent-decisions-list">
            ${visibleRecentDecisions
              .map((d) => {
                const badgeClass =
                  d.decision === "Approved"
                    ? "approved"
                    : d.decision === "Asked for changes"
                    ? "asked-for-changes"
                    : "rejected";
                const dDate = new Date(d.decidedAt).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  hour: "numeric",
                  minute: "2-digit",
                });
                return `
                  <div class="recent-decision-item">
                    <div>
                      <strong>${esc(d.name)}</strong>
                      <small style="display:block; color:#786f70; font-size:11.5px; margin-top:2px;">${dDate}${d.note ? ` · "${esc(d.note)}"` : ""}</small>
                    </div>
                    <span class="decision-badge ${badgeClass}">${esc(d.decision)}</span>
                  </div>
                `;
              })
              .join("")}
          </div>
        </section>
      `;
    }

    root.innerHTML = `
      <div class="queue-header-row">
        <div class="queue-title-block">
          <h2>Review queue</h2>
        </div>
        <div class="queue-header-actions">
          ${reserveAutoApprovalControlHtml}
          <div class="approver-role-switcher">
            <span>Acting as:</span>
            <strong>${esc(currentAdminKey ? getStageLabel(currentAdminKey) : "Approval role not assigned")}</strong>
          </div>
        </div>
      </div>

      ${nothingWaitingHtml}
      ${firestoreProposalsHtml}
      ${recentHtml}
    `;

    const reserveAutoApprovalToggle = root.querySelector("#reserveAutoApprovalToggle");
    const reserveAutoApprovalFeedback = root.querySelector("#reserveAutoApprovalFeedback");
    reserveAutoApprovalToggle?.addEventListener("change", () => {
      const nextValue = reserveAutoApprovalToggle.checked;
      reserveAutoApprovalEnabled = nextValue;
      reserveAutoApprovalStorageMode = "local";
      try {
        localStorage.setItem(reserveAutoApprovalStorageKey, String(nextValue));
      } catch (error) {
        reserveAutoApprovalStorageMode = "memory";
        console.warn("[AdminApproval] Could not persist Reserve Auto-Approval in local storage:", error);
      }
      if (reserveAutoApprovalFeedback) {
        reserveAutoApprovalFeedback.textContent =
          `${nextValue ? "Auto-approval enabled" : "Manual review active"}${reserveAutoApprovalPersistenceLabel()}`;
        reserveAutoApprovalFeedback.classList.toggle(
          "is-storage-fallback",
          reserveAutoApprovalStorageMode !== "local",
        );
      }
    });

    if (requestedQueueFocusEventId) {
      const focusedCard = [...root.querySelectorAll("[data-firestore-event-id]")]
        .find((card) => card.dataset.firestoreEventId === requestedQueueFocusEventId);
      if (focusedCard) {
        requestedQueueFocusEventId = "";
        focusedCard.focus({ preventScroll: true });
        focusedCard.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    // Hook up review buttons
    root.querySelectorAll('[data-action="review"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.id;
        if (id) openReviewScreen(id, { readOnly: btn.dataset.readOnly === "true" });
      });
    });
    root.querySelectorAll('[data-action="review-firestore"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const eventId = btn.dataset.id;
        if (eventId) {
          openFirestoreProposalReview(eventId, {
            readOnly: btn.dataset.readOnly === "true",
          });
        }
      });
    });

    root.querySelectorAll('.queue-card[data-openable="true"]').forEach((card) => {
      const openCard = () => {
        if (card.dataset.firestoreEventId) {
          openFirestoreProposalReview(card.dataset.firestoreEventId, {
            readOnly: card.dataset.readOnly === "true",
          });
        } else if (card.dataset.eventId) {
          openReviewScreen(card.dataset.eventId, {
            readOnly: card.dataset.readOnly === "true",
          });
        }
      };
      card.addEventListener("click", (event) => {
        if (event.target.closest("a, button")) return;
        openCard();
      });
      card.addEventListener("keydown", (event) => {
        if (event.target !== card || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        openCard();
      });
    });
  }

  // =========================================================================
  // VIEW 2: REVIEW SCREEN
  // =========================================================================
  function writeReviewHistory(eventId, source, updateHistory) {
    const reviewUrl = new URL(window.location.href);
    reviewUrl.searchParams.delete("event");
    reviewUrl.searchParams.delete("id");
    reviewUrl.searchParams.set("review", eventId);
    if (source === "firestore") reviewUrl.searchParams.set("source", source);
    else if (reviewUrl.searchParams.get("source") === "firestore") {
      reviewUrl.searchParams.delete("source");
    }
    if (reviewUrl.href === window.location.href) return;

    const state = window.history.state && typeof window.history.state === "object"
      ? { ...window.history.state }
      : {};
    if (updateHistory) {
      state[REVIEW_HISTORY_STATE_KEY] = eventId;
      window.history.pushState(state, "", reviewUrl.href);
    } else {
      window.history.replaceState(state, "", reviewUrl.href);
    }
  }

  function openReviewScreen(eventId, { readOnly = false, updateHistory = true } = {}) {
    if (firestoreProposalLoadTimeout) {
      clearTimeout(firestoreProposalLoadTimeout);
      firestoreProposalLoadTimeout = null;
    }
    if (activeFirestoreEventUnsubscribe) {
      activeFirestoreEventUnsubscribe();
      activeFirestoreEventUnsubscribe = null;
    }
    activeFirestoreReview = false;
    activeReviewReadOnly = readOnly;
    firestoreProposalLoadError = "";
    activeReviewEventId = eventId;
    writeReviewHistory(eventId, "rtdb", updateHistory);

    if (activeEventRef) off(activeEventRef);
    if (activeApprovalRef) off(activeApprovalRef);

    if (!rtdb) return;

    activeEventRef = ref(rtdb, `events/${eventId}`);
    onValue(activeEventRef, (snap) => {
      activeEvent = snap.val();
      if (
        isOrgAdviserReviewer(getAccountStage() || { key: currentAdminKey }) &&
        activeEvent &&
        !isCurrentAdminOrganization(activeEvent)
      ) {
        showToast("This proposal is outside your assigned organization.");
        closeReviewScreen();
        return;
      }
      renderReviewScreen();
    });

    activeApprovalRef = ref(rtdb, `approvals/${eventId}`);
    onValue(activeApprovalRef, (snap) => {
      activeApproval = snap.val();
      renderReviewScreen();
    });
  }

  function getFirestoreApproval(event, useNormalizedHistory = false) {
    const workflow = useNormalizedHistory
      ? getNormalizedProposalWorkflow(event)
      : getEventStage(event);
    const configuredStages = getConfiguredFirestoreStages(event);
    const rejectionEntries = normalizeProposalHistory(event)
      .filter((entry) => normalizeHistoryDecision(entry.decision) === "rejected");
    const members = {};
    workflow.stages.forEach((stageState) => {
      const stage = configuredStages.find((candidate) => candidate.key === stageState.key);
      if (!stage) return;
      const assignment = getStageAssignment(event, stage);
      const stageRoleKey = resolveApprovalStageFromValues([
        stage.source?.key,
        stage.source?.roleKey,
        stage.source?.id,
        stage.source?.name,
        stage.source?.label,
        stage.source?.reviewer,
        stage.source?.reviewerName,
        stage.source?.aliases,
        stage.label,
        stage.name,
        stage.key,
      ])?.key;
      const profileOwnsStage = verifiedAdminProfileUid &&
        getAccountStage()?.key === (stageRoleKey || stage.key);
      const hasApprover = Boolean(assignment.uid || assignment.email || profileOwnsStage);
      const historyEntry = stageState.approvedEntry;
      const rejectionEntry = rejectionEntries.find((entry) =>
        getHistoryStageKey(entry) === stageState.key ||
        entry.stage === stageState.key ||
        entry.stageKey === stageState.key,
      );
      members[stage.key] = {
        key: stage.key,
        label: stage.label,
        step: stageState.step,
        stage: stage.step,
        status: rejectionEntry
          ? "rej"
          : stageState.state === "approved"
          ? "ok"
          : stageState.state === "current" && hasApprover
            ? "review"
            : "wait",
        note: rejectionEntry
          ? approvalNoteForDisplay(rejectionEntry.note || rejectionEntry.message || "")
          : stageState.state === "current" && !hasApprover
          ? "No approver assigned"
          : approvalNoteForDisplay(historyEntry?.note || ""),
        updatedAt: rejectionEntry?.timestamp || rejectionEntry?.at || rejectionEntry?.createdAt ||
          historyEntry?.timestamp || historyEntry?.at || historyEntry?.createdAt || null,
        approvedByName: rejectionEntry?.decidedByName || rejectionEntry?.by ||
          historyEntry?.decidedByName || historyEntry?.by || "",
      };
    });

    const files = {};
    (Array.isArray(event.approvalDocuments) ? event.approvalDocuments : []).forEach((file, index) => {
      const id = file.id || `approval-file-${index}`;
      files[id] = { ...file, id, name: file.name || "Attached document", status: file.status || "ok" };
    });
    if (event.adminDocuments) {
      files.adminDocuments = { id: "adminDocuments", name: "Admin documents", path: event.adminDocuments, status: "ok" };
    }

    return {
      status: workflow.isFullyApproved
        ? "approved"
        : ["approved"].includes(String(event.approvalStatus || event.status || "").trim().toLowerCase())
          ? "pending"
          : event.approvalStatus || event.status || "pending",
      submittedAt: event.approvalSubmittedAt || event.createdAt || null,
      members,
      files,
      history: useNormalizedHistory
        ? workflow.approvalHistory
        : Array.isArray(event.approvalHistory) ? event.approvalHistory : [],
      currentStep: workflow.currentStageIndex,
    };
  }

  function isFirestoreActionRequired(event) {
    const approval = getFirestoreApproval(event);
    const workflow = getEventStage(event);
    const currentStageKey = getFirestoreCurrentStageKey(event);
    const activeStage = approval.members?.[currentStageKey];
    const assignedRole = getApprovalStageForProfile(currentAdminProfile);
    const eventStatuses = [event.status, event.approvalStatus]
      .map((value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " "));

    return Boolean(
      currentStageKey &&
      activeStage &&
      activeStage.status === "review" &&
      !eventStatuses.some((status) =>
        ["approved", "published", "rejected", "revision", "cancelled", "canceled"].includes(status),
      ) &&
      !["approved", "rejected", "revision", "cancelled", "canceled"].includes(
        String(approval.status || "").trim().toLowerCase().replace(/[\s_-]+/g, " "),
      ) &&
      (
        !assignedRole ||
        assignedRole.key === activeStage.key ||
        assignedRole.key === resolveApprovalStage(activeStage.label)?.key ||
        isCurrentReviewerEmailAssigned(event)
      ) &&
      isCurrentUserAssignedToStage(event, activeStage) &&
      currentStageKey === activeStage.key
    );
  }

  function openFirestoreProposalReview(eventId, { readOnly = false, updateHistory = true } = {}) {
    if (firestoreProposalLoadTimeout) {
      clearTimeout(firestoreProposalLoadTimeout);
      firestoreProposalLoadTimeout = null;
    }
    if (activeEventRef) {
      off(activeEventRef);
      activeEventRef = null;
    }
    if (activeApprovalRef) {
      off(activeApprovalRef);
      activeApprovalRef = null;
    }
    if (activeFirestoreEventUnsubscribe) {
      activeFirestoreEventUnsubscribe();
      activeFirestoreEventUnsubscribe = null;
    }

    activeReviewEventId = eventId;
    activeFirestoreReview = true;
    activeReviewReadOnly = readOnly;
    activeEvent = null;
    activeApproval = null;
    firestoreProposalLoadError = "";
    writeReviewHistory(eventId, "firestore", updateHistory);

    if (!db) {
      firestoreProposalLoadError = "Proposal details could not be loaded. Please try again.";
      renderReviewScreen();
      return;
    }
    const renderFirestoreEvent = (eventData) => {
      if (
        isOrgAdviserReviewer(getAccountStage()) &&
        !isCurrentAdminOrganization(eventData)
      ) {
        activeEvent = null;
        activeApproval = null;
        firestoreProposalLoadError = "This proposal is outside your assigned organization.";
        renderReviewScreen();
        return;
      }
      const eventWithId = { ...eventData, id: eventId };
      const classification = classifyProposalForCurrentAdmin(eventWithId);
      activeReviewReadOnly = readOnly ||
        classification?.section !== "action-required";
      activeEvent = {
        ...eventWithId,
        name: eventData.eventName || eventData.name || eventData.title || "Untitled Event",
        venue: eventData.venue || eventData.location || eventData.venueName || "Venue TBA",
        startAt: eventData.startAt || eventData.date || eventData.dateStart || "Date TBA",
        source: eventData.source || eventData.eventSource || eventData.campus || eventData.office || "Firestore submission",
      };
      activeApproval = getFirestoreApproval(eventWithId, true);
      firestoreProposalLoadError = "";
      renderReviewScreen();
    };
    renderReviewScreen();
    firestoreProposalLoadTimeout = setTimeout(() => {
      firestoreProposalLoadTimeout = null;
      if (activeReviewEventId !== eventId || activeEvent) return;
      firestoreProposalLoadError = "Proposal details could not be loaded. Please try again.";
      if (activeFirestoreEventUnsubscribe) {
        activeFirestoreEventUnsubscribe();
        activeFirestoreEventUnsubscribe = null;
      }
      renderReviewScreen();
    }, 12000);
    try {
      activeFirestoreEventUnsubscribe = onSnapshot(
        doc(db, "events", eventId),
        (snapshot) => {
          if (firestoreProposalLoadTimeout) {
            clearTimeout(firestoreProposalLoadTimeout);
            firestoreProposalLoadTimeout = null;
          }
          if (!snapshot.exists()) {
            activeEvent = null;
            activeApproval = null;
            firestoreProposalLoadError = "Proposal details not found.";
            renderReviewScreen();
            return;
          }
          try {
            renderFirestoreEvent(snapshot.data());
          } catch (error) {
            console.error("Could not load Firestore proposal details:", error);
            activeEvent = null;
            activeApproval = null;
            firestoreProposalLoadError = "Proposal details could not be loaded. Please try again.";
            renderReviewScreen();
          }
        },
        (error) => {
          if (firestoreProposalLoadTimeout) {
            clearTimeout(firestoreProposalLoadTimeout);
            firestoreProposalLoadTimeout = null;
          }
          console.error("Could not load Firestore proposal details:", error);
          activeEvent = null;
          activeApproval = null;
          firestoreProposalLoadError = "Proposal details could not be loaded. Please try again.";
          renderReviewScreen();
        },
      );
    } catch (error) {
      if (firestoreProposalLoadTimeout) {
        clearTimeout(firestoreProposalLoadTimeout);
        firestoreProposalLoadTimeout = null;
      }
      console.error("Could not load Firestore proposal details:", error);
      firestoreProposalLoadError = "Proposal details could not be loaded. Please try again.";
      renderReviewScreen();
    }
  }

  function closeReviewScreen({ updateHistory = true } = {}) {
    if (updateHistory) {
      const currentUrl = new URL(window.location.href);
      const reviewId = currentUrl.searchParams.get("review") ||
        currentUrl.searchParams.get("event") ||
        currentUrl.searchParams.get("id");
      if (reviewId) {
        const state = window.history.state && typeof window.history.state === "object"
          ? { ...window.history.state }
          : {};
        if (state[REVIEW_HISTORY_STATE_KEY] === reviewId) {
          window.history.back();
          return;
        }
        currentUrl.searchParams.delete("review");
        currentUrl.searchParams.delete("event");
        currentUrl.searchParams.delete("id");
        if (currentUrl.searchParams.get("source") === "firestore") {
          currentUrl.searchParams.delete("source");
        }
        delete state[REVIEW_HISTORY_STATE_KEY];
        window.history.replaceState(state, "", currentUrl.href);
      }
    }
    if (firestoreProposalLoadTimeout) {
      clearTimeout(firestoreProposalLoadTimeout);
      firestoreProposalLoadTimeout = null;
    }
    if (activeFirestoreEventUnsubscribe) {
      activeFirestoreEventUnsubscribe();
      activeFirestoreEventUnsubscribe = null;
    }
    activeFirestoreReview = false;
    activeReviewReadOnly = false;
    activeReviewEventId = null;
    activeEvent = null;
    activeApproval = null;
    firestoreProposalLoadError = "";

    if (activeEventRef) {
      off(activeEventRef);
      activeEventRef = null;
    }
    if (activeApprovalRef) {
      off(activeApprovalRef);
      activeApprovalRef = null;
    }

    renderReviewQueue();
  }

  function renderReviewScreen() {
    if (!root || !activeReviewEventId) return;

    if (!activeEvent || !activeApproval) {
      root.innerHTML = `
        <div class="review-screen-container">
          <div class="review-screen-top-bar">
            <button type="button" class="btn-back-queue" id="btnBackToQueue">
              ← Back to queue
            </button>
          </div>
          <div class="admin-loading">${firestoreProposalLoadError || "Loading proposal details..."}</div>
        </div>
      `;
      root.querySelector("#btnBackToQueue")?.addEventListener("click", closeReviewScreen);
      return;
    }

    const sourceMembers = activeApproval.members || {};
    const proposalStageKeys = getStages(activeEvent);
    const configuredProposalStages = getConfiguredFirestoreStages(activeEvent);
    const members = Object.fromEntries(proposalStageKeys.map((stageKey, index) => {
      const stage = configuredProposalStages.find((candidate) => candidate.key === stageKey);
      if (!stage) return null;
      const stageRoleKey = resolveApprovalStage(stage.label)?.key;
      const sourceEntry = Object.entries(sourceMembers).find(([key, member]) =>
        key === stage.key ||
        Boolean(stageRoleKey && [
          member.key,
          member.roleKey,
          member.id,
          member.label,
          member.name,
          member.reviewer,
        ].some((value) => resolveApprovalStage(value)?.key === stageRoleKey)),
      );
      const source = sourceEntry?.[1] || {};
      return [stage.key, {
        ...source,
        key: stage.key,
        label: stage.label,
        step: index + 1,
        stage: index + 1,
        status: source.status || "wait",
      }];
    }).filter(Boolean));
    const sortedMembers = Object.values(members);
    const activeStage = sortedMembers.find((member) => member.status !== "ok") || null;
    const activeStageKey = activeStage?.key || null;
    const legacyFallbackIndex = activeStage
      ? proposalStageKeys.indexOf(activeStage.key)
      : proposalStageKeys.length - 1;
    const normalizedReviewWorkflow = getNormalizedProposalWorkflow({
      ...activeEvent,
      approvalHistory: Array.isArray(activeEvent.approvalHistory) && activeEvent.approvalHistory.length
        ? activeEvent.approvalHistory
        : activeApproval.history,
      approvalCurrentStep: activeEvent.approvalCurrentStep ??
        activeApproval.approvalCurrentStep ??
        activeEvent.currentStep ??
        activeApproval.currentStep,
    }, legacyFallbackIndex);
    const declaredStageKey = normalizedReviewWorkflow.currentStageKey ||
      sortedMembers.find((member) => member.status === "review")?.key ||
      null;
    const assignedRole = getApprovalStageForProfile(currentAdminProfile);
    const isMyTurn = !activeReviewReadOnly && (activeFirestoreReview
      ? isFirestoreActionRequired(activeEvent)
      : Boolean(
          activeStage &&
          activeStage.status === "review" &&
          activeApproval.status !== "revision" &&
          (!assignedRole || assignedRole.key === activeStage.key) &&
          (!declaredStageKey || declaredStageKey === activeStage.key) &&
          isCurrentUserAssignedToStage(activeEvent, activeStage)
        ));

    // Header Tag
    let turnTagHtml = "";
    if (isMyTurn) {
      turnTagHtml = `<span class="turn-badge">Your turn: Step ${activeStage.step}</span>`;
    } else if (activeFirestoreReview && activeStage?.note === "No approver assigned") {
      turnTagHtml = `<div class="not-waiting-notice">No approver assigned for Step ${activeStage.step}: ${esc(activeStage.label)}.</div>`;
    } else if (activeStage && !["approved", "rejected", "cancelled"].includes(
      String(activeApproval.status || "").toLowerCase(),
    )) {
      turnTagHtml = `<div class="not-waiting-notice">${activeFirestoreReview ? "Preview only · " : ""}Waiting for the assigned approver for Step ${activeStage.step}: ${esc(activeStage.label)}.</div>`;
    } else if (activeFirestoreReview) {
      turnTagHtml = `<div class="not-waiting-notice">Approval tracker · review actions are available from the assigned approver queue.</div>`;
    } else {
      turnTagHtml = `<div class="not-waiting-notice">This proposal is not waiting on you right now.</div>`;
    }

    // Tracker Track Items
    const totalSteps = sortedMembers.length;
    const submittedDate = formatTrackerDate(activeApproval.submittedAt);
    let trackItemsHtml = "";

    // 1. Submitted Step
    trackItemsHtml += `
      <div class="admin-tracker-step">
        <div class="admin-step-connector is-green"></div>
        <div class="admin-step-dot dot-ok">✓</div>
        <span class="admin-step-num">Start</span>
        <span class="admin-step-label">Submitted<span class="admin-step-description">Event Organizer Submits the Event Proposal</span>${submittedDate ? `<span class="admin-step-date">${submittedDate}</span>` : ""}</span>
        <span class="admin-step-status">${submittedDate}</span>
      </div>
    `;

    // 2. Intermediate Steps
    const anyDisapproval = sortedMembers.some((m) => m.status === "rej") ||
      ["rejected", "disapproved"].includes(
        String(activeApproval.status || activeEvent.status || activeEvent.approvalStatus || "")
          .trim()
          .toLowerCase(),
      );
    sortedMembers.forEach((m, idx) => {
      const isLast = idx === sortedMembers.length - 1;
      const isOwnStep = m.key === (activeFirestoreReview ? activeStageKey : currentAdminKey);
      const isCompleted = isCompletedTrackerStep(m.status);
      const stepDate = formatTrackerDate(m.updatedAt);
      const trackerTitle = getApprovalTrackerStageTitle(m);
      const disapprovalLabel = m.status === "rej"
        ? getReviewHistoryBadge(
            activeEvent,
            getReviewHistoryEntries(activeEvent),
          )
        : "";
      let dotClass = "dot-wait";
      let dotIcon = "–";
      let statusText = "Waiting";
      let connectorGreen = false;

      if (isCompleted) {
        dotClass = "dot-ok";
        dotIcon = "✓";
        statusText = stepDate ? `Approved ${stepDate}` : "Approved";
        connectorGreen = true;
      } else if (m.status === "review" && !anyDisapproval) {
        dotClass = "dot-review";
        dotIcon = "⏱";
        statusText = "In review";
      } else if (m.status === "review" && anyDisapproval) {
        dotClass = "dot-rej";
        dotIcon = "✕";
        statusText = disapprovalLabel || "Disapproved";
      } else if (m.status === "rev") {
        dotClass = "dot-rev";
        dotIcon = "✎";
        statusText = "Asked for changes";
      } else if (m.status === "rej") {
        dotClass = "dot-rej";
        dotIcon = "✕";
        statusText = disapprovalLabel;
      }
      const stepDescription = m.status === "review" && !anyDisapproval
        ? "Currently Reviewing the Proposal"
        : isCompleted
          ? "Reviewed the Proposal"
          : m.status === "rej"
          ? disapprovalLabel
          : "";

      trackItemsHtml += `
        <div class="admin-tracker-step ${isOwnStep ? "is-own" : ""}" id="trackerStep_${esc(m.key)}">
          ${!isLast ? `<div class="admin-step-connector ${connectorGreen ? "is-green" : ""}"></div>` : `<div class="admin-step-connector ${connectorGreen ? "is-green" : ""}"></div>`}
          <div class="admin-step-dot ${dotClass}" title="${esc(trackerTitle)}: ${statusText}">${dotIcon}</div>
          <span class="admin-step-num">STEP ${m.step}</span>
          <span class="admin-step-label">${esc(trackerTitle)}${stepDescription ? `<span class="admin-step-description">${stepDescription}</span>` : ""}${stepDate ? `<span class="admin-step-date">${stepDate}</span>` : ""}</span>
          <span class="admin-step-status">${isCompleted ? "" : statusText}</span>
        </div>
      `;
    });

    // 3. Finish Step
    const isAllApproved = sortedMembers.length > 0 && sortedMembers.every((m) => m.status === "ok");
    const isDisapproved = sortedMembers.some((m) => m.status === "rej") ||
      ["rejected", "disapproved"].includes(
        String(activeApproval.status || activeEvent.status || activeEvent.approvalStatus || "")
          .trim()
          .toLowerCase(),
      );
    trackItemsHtml += `
      <div class="admin-tracker-step">
        <div class="admin-step-dot ${isAllApproved ? "dot-ok" : isDisapproved ? "dot-rej" : "dot-wait"}">${isAllApproved ? "✓" : isDisapproved ? "✕" : "★"}</div>
        <span class="admin-step-num">End</span>
        <span class="admin-step-label">Finish<span class="admin-step-description">Event Organizer Publishes the Event</span></span>
        <span class="admin-step-status">${isAllApproved ? "Approved" : isDisapproved ? "Disapproved" : "Waiting"}</span>
      </div>
    `;

    // Notes List
    const actedMembers = sortedMembers;
    let notesListHtml = "";
    if (actedMembers.length === 0) {
      notesListHtml = `<p style="font-size:13px; color:#78716c; margin:0;">No actions recorded yet.</p>`;
    } else {
      notesListHtml = actedMembers
        .map((m) => {
          const disapprovalLabel = (m.status === "rej" || (m.status === "review" && anyDisapproval))
            ? getReviewHistoryBadge(activeEvent, getReviewHistoryEntries(activeEvent))
            : "";
          const statusText = m.status === "ok"
            ? "Approved"
            : m.status === "review"
              ? (anyDisapproval ? disapprovalLabel : "Reviewing now")
              : m.status === "rev"
                ? "Changes requested"
                : m.status === "rej"
                  ? disapprovalLabel
                  : "Waiting";
          const statusClass = m.status === "ok"
            ? "approved"
            : m.status === "review"
              ? (anyDisapproval ? "rejected" : "reviewing")
              : m.status === "rev"
                ? "revision"
                : m.status === "rej"
                  ? "rejected"
                  : "waiting";
          const statusIcon = m.status === "ok" ? "✓" : m.status === "review" ? (anyDisapproval ? "×" : "◷") : m.status === "rev" ? "!" : m.status === "rej" ? "×" : "–";
          const updatedAt = m.updatedAt
            ? new Date(Number(m.updatedAt)).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
            : "";
          const noteText = m.status === "ok" && m.approvedByName
            ? `Reviewed by ${m.approvedByName}.`
            : m.note || statusText;
          return `
            <article class="admin-note-row is-${statusClass}">
              <div class="admin-note-avatar" aria-hidden="true">${statusIcon}</div>
              <div class="admin-note-body">
                <strong>Step ${m.step} · ${esc(getApprovalTrackerStageTitle(m))}</strong>
                <span class="admin-stage-status">${statusText}${updatedAt ? ` · ${updatedAt}` : ""}</span>
                <p>${esc(noteText)}</p>
              </div>
            </article>
          `;
        })
        .join("");
    }

    // Next approver line
    const nextWaiting = isDisapproved
      ? null
      : sortedMembers.find((m) => m.status === "wait" || m.status === "review");
    const nextLineHtml = nextWaiting
      ? `<div class="next-approver-line">Next: ${esc(nextWaiting.label)} (Step ${nextWaiting.step} of ${totalSteps})</div>`
      : `<div class="next-approver-line">Next: ${isDisapproved ? "None (Proposal disapproved)" : "None (Final approval reached)"}</div>`;

    // Documents List
    const files = activeApproval.files || {};
    const filesList = Object.values(files);
    const reviewFilesList = [];
    const reviewDocumentUrls = new Set();
    const addReviewDocument = (file) => {
      const records = getAdminDocumentRecords(file);
      if (!records.length) {
        reviewFilesList.push(file);
        return;
      }
      records.forEach(({ href, name }) => {
        if (reviewDocumentUrls.has(href)) return;
        reviewDocumentUrls.add(href);
        reviewFilesList.push({ ...file, name, url: href });
      });
    };
    filesList.forEach(addReviewDocument);
    if (activeFirestoreReview) {
      const adminDocumentSource =
        Array.isArray(activeEvent.adminDocuments) && activeEvent.adminDocuments.length
          ? activeEvent.adminDocuments
          : activeEvent.adminDocuments || activeEvent.approvalDocuments;
      getAdminDocumentRecords(adminDocumentSource).forEach((record) => {
        if (reviewDocumentUrls.has(record.href)) return;
        reviewDocumentUrls.add(record.href);
        reviewFilesList.push({ ...record, status: "ok" });
      });
    }
    let filesHtml = "";
    if (reviewFilesList.length === 0) {
      filesHtml = `<p style="font-size:13px; color:#78716c; margin:0;">No documents attached to this proposal.</p>`;
    } else {
      filesHtml = reviewFilesList
        .map((f) => {
          const hasRevision = f.status === "rev" || f.note;
          const driveLink = getAdminDocumentsLink(f.url || f.href || f.path || f.downloadURL || f.downloadUrl);
          return `
            <div class="review-doc-row">
              <div class="review-doc-left">
                <div class="review-doc-icon">📄</div>
                <div>
                  <div class="review-doc-name">${esc(f.name)}</div>
                  <div class="review-doc-status ${hasRevision ? "has-note" : ""}">
                    ${hasRevision ? `Changes requested: "${esc(f.note)}"` : "No changes requested"}
                  </div>
                  ${driveLink ? `<a href="${esc(driveLink)}" target="_blank" rel="noopener noreferrer">Open document</a>` : ""}
                </div>
              </div>
            </div>
          `;
        })
        .join("");
    }

    // Decision Card HTML
    let decisionCardHtml = "";
    if (isMyTurn) {
      const nextStage = sortedMembers.find((member) => Number(member.step) > Number(activeStage.step));
      const fileOptions = filesList
        .map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`)
        .join("");

      decisionCardHtml = `
        <section class="review-decision-card">
          <h3>Decision</h3>
          ${activeFirestoreReview
            ? `<p>${nextStage
              ? `Approve this step to send the proposal to ${esc(/^OSAS$/i.test(nextStage.label) ? "HSAS" : nextStage.label)}.`
              : "Approve this step to complete the approval process."}</p>`
            : ""}
          <div class="decision-field-group">
            <label for="decisionNote">${activeFirestoreReview ? "Note to organizer, required when disapproving" : "Note to organizer, needed for Request changes or Disapprove"}</label>
            <textarea id="decisionNote" class="decision-textarea" placeholder="Provide feedback or specify required revisions..."></textarea>
          </div>

          ${activeFirestoreReview ? "" : `
              <div class="decision-field-group" id="decisionFileGroup">
                <label for="decisionFileSelect">If you request changes, which file?</label>
                <select id="decisionFileSelect" class="decision-select">
                  <option value="" disabled selected>Select document...</option>
                  ${fileOptions}
                </select>
              </div>
            `}

          <div id="decisionError" class="decision-validation-error" hidden></div>

          <div class="decision-buttons-row">
            <button type="button" class="btn-decision-approve" id="btnApprove">Approve</button>
            ${activeFirestoreReview ? "" : `
              <button type="button" class="btn-decision-revise" id="btnRevise">Request changes</button>
            `}
            <button type="button" class="btn-decision-reject" id="btnReject">Disapprove</button>
          </div>
        </section>
      `;
    } else if (activeStage && !["approved", "rejected", "cancelled"].includes(
      String(activeApproval.status || "").toLowerCase(),
    )) {
      decisionCardHtml = `
        <section class="review-decision-card">
          <h3>Decision</h3>
          <p>Waiting for the assigned approver for Step ${activeStage.step}: ${esc(activeStage.label)}.</p>
        </section>
      `;
    }

    // Admin Tools HTML (Remove approver who hasn't decided yet, Add approver not yet on chain)
    const canRemoveApprovers = sortedMembers.filter((m) => m.status !== "ok" && totalSteps > 1);
    const existingKeys = new Set(Object.keys(members));
    const availableToAdd = Object.entries(approverDirectory).filter(([k]) => !existingKeys.has(k));

    let adminToolsHtml = activeFirestoreReview || activeReviewReadOnly ? "" : `
      <section class="admin-tools-card">
        <h4>Admin Tools</h4>
        <div style="font-size:13px; color:#57534e; margin-bottom:12px;">Manage approval chain steps for this event proposal.</div>

        <div class="admin-tools-approvers-list">
          ${canRemoveApprovers
            .map((m) => `
              <div class="admin-tool-row">
                <span>Step ${m.step}: <strong>${esc(m.label)}</strong> (${esc(m.status)})</span>
                <button type="button" class="btn-tool-remove" data-remove-key="${esc(m.key)}" data-remove-label="${esc(m.label)}">Remove</button>
              </div>
            `)
            .join("")}
        </div>

        ${
          availableToAdd.length > 0
            ? `
              <div class="admin-tools-add-row">
                <select id="addApproverSelect">
                  <option value="" disabled selected>Add another approver to chain...</option>
                  ${availableToAdd.map(([k, it]) => `<option value="${esc(k)}">${esc(it.label)} (Stage ${it.stage})</option>`).join("")}
                </select>
                <button type="button" class="btn-tool-add" id="btnAddApprover">Add to chain</button>
              </div>
            `
            : `<div style="font-size:12.5px; color:#78716c;">All available approver positions are included in this chain.</div>`
        }
      </section>
    `;

    root.innerHTML = `
      <div class="review-screen-container">
        <div class="review-screen-top-bar">
          <button type="button" class="btn-back-queue" id="btnBackToQueue">
            ← Back to queue
          </button>
        </div>

        <!-- Approval Tracker -->
        <section class="review-tracker-card">
          <h3>Approval Tracker</h3>
          <div class="admin-tracker-track" id="adminTrackerTrack">
            ${trackItemsHtml}
          </div>

          <div class="admin-notes-wrap">
            ${notesListHtml}
            ${nextLineHtml}
          </div>
        </section>

        <section class="review-header-card">
          <div class="review-title-row">${turnTagHtml}</div>
          ${hasSkippedAdviserStage(activeEvent) ? "<small>Adviser step skipped by organizer</small>" : ""}
          <div class="student-event-content">${renderEventDetails(activeEvent, filesList)}</div>
        </section>

        <!-- Documents List -->
        <section class="review-docs-card">
          <h3>Attached Documents</h3>
          ${filesHtml}
        </section>

        <!-- Decision Card -->
        ${decisionCardHtml}

        <!-- Admin Tools -->
        ${adminToolsHtml}
      </div>
    `;

    // Hook Back Button
    root.querySelector("#btnBackToQueue")?.addEventListener("click", closeReviewScreen);

    // Scroll active step into view
    setTimeout(() => {
      const ownStepEl = root.querySelector(".admin-tracker-step.is-own");
      if (ownStepEl) {
        ownStepEl.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      }
    }, 150);

    // Decision Handlers
    if (isMyTurn) {
      const btnApprove = root.querySelector("#btnApprove");
      const btnRevise = root.querySelector("#btnRevise");
      const btnReject = root.querySelector("#btnReject");
      const noteInput = root.querySelector("#decisionNote");
      const fileSelect = root.querySelector("#decisionFileSelect");
      const errorEl = root.querySelector("#decisionError");

      const handleDecision = async (decision) => {
        if (errorEl) errorEl.hidden = true;
        const note = (noteInput?.value || "").trim();
        const fileId = fileSelect?.value || "";

        if ((decision === "revise" || decision === "reject") && note.length < 3) {
          if (errorEl) {
            errorEl.textContent = "Please enter a note of at least 3 characters explaining your decision to the organizer.";
            errorEl.hidden = false;
          }
          noteInput?.focus();
          return;
        }

        if (decision === "revise" && !fileId) {
          if (errorEl) {
            errorEl.textContent = "Please select which attached document requires changes.";
            errorEl.hidden = false;
          }
          fileSelect?.focus();
          return;
        }

        const eventTitle = String(
          activeEvent.eventName || activeEvent.title || activeEvent.name || "Untitled Event",
        ).trim() || "Untitled Event";
        const confirmation =
          decision === "approve"
            ? {
                title: "Approve Proposal?",
                message: `Approve "${eventTitle}"? This action is final and cannot be reverted or undone.`,
                confirmText: "Confirm Approve",
              }
            : decision === "revise"
            ? {
                title: "Request Changes?",
                message: "Request changes from the organizer for this proposal?",
                confirmText: "Request changes",
              }
            : {
                title: "Disapprove Proposal?",
                message: "Disapprove this proposal and return it for revision?",
                confirmText: "Disapprove",
              };
        const confirmed = await showReviewDecisionConfirm(confirmation);
        if (!confirmed) return;

        // Disable buttons
        [btnApprove, btnRevise, btnReject].forEach((b) => {
          if (b) b.disabled = true;
        });

        try {
          let firestoreResult = null;
          if (activeFirestoreReview) {
            const user = auth?.currentUser;
            const stage = activeFirestoreReview
              ? getConfiguredFirestoreStages(activeEvent).find(
                  (candidate) => candidate.key === getCurrentFirestoreStage(activeEvent),
                )
              : getAccountStage() || resolveApprovalStage(currentAdminKey);
            const currentStageKey = getFirestoreCurrentStageKey(activeEvent);
            if (!db || !user || !stage) {
              throw new Error("Your administrator account could not be verified. Sign in again and retry.");
            }
            if (currentStageKey !== stage.key) {
              throw new Error("This proposal is no longer waiting at your approval stage. Refresh the queue and try again.");
            }
            if (
              isOrgAdviserReviewer(stage) &&
              !isCurrentAdminOrganization(activeEvent)
            ) {
              throw new Error("This proposal is outside your assigned organization.");
            }

            if (decision === "revise") {
              if (!functions || !navigator.onLine) {
                throw new Error("Requesting changes is unavailable while the approval service is offline.");
              }
              const reviseResult = await httpsCallable(functions, "requestFirestoreEventRevision")({
                eventId: activeReviewEventId,
                note,
                fileId,
              });
              firestoreResult = reviseResult.data;
            } else {
              firestoreResult = await applyFirestoreDecisionLocally(
                activeReviewEventId,
                decision,
                note,
                stage,
                user,
              );
              firestoreResult.localFallback = true;
            }
          } else if (decision === "approve") {
            throw new Error("This legacy RTDB proposal cannot be approved by the Firestore client workflow.");
          } else if (functions && navigator.onLine) {
            const decideFn = httpsCallable(functions, "decideApproval");
            await decideFn({
              eventId: activeReviewEventId,
              key: currentAdminKey,
              decision,
              note,
              fileId: decision === "revise" ? fileId : undefined,
            });
          }

          const toastMsg =
            decision === "approve"
              ? firestoreResult?.complete
                ? "Final approval completed. The event is now approved."
                : firestoreResult?.localFallback
                  ? "Approved. The proposal moved to the next reviewer and was saved directly."
                  : "Approved. The proposal moved to the next reviewer."
              : decision === "reject"
              ? firestoreResult?.localFallback
                ? "Proposal rejected and saved directly."
                : "Proposal rejected."
              : decision === "revise"
              ? "Changes requested. The proposal was marked for revision."
              : "Proposal rejected.";

          showToast(toastMsg);
          closeReviewScreen();
        } catch (err) {
          console.error("Could not process approval decision:", err);
          console.error("Approval decision context:", {
            eventId: activeReviewEventId,
            decision,
            code: err?.code || "unknown",
            message: err?.message || String(err),
            details: err?.details || null,
          });
          const errorCode = err?.code ? ` (${err.code})` : "";
          const errorMessage = err?.details?.message || err?.message || String(err);
          await showReviewDecisionConfirm({
            title: "Could Not Process Decision",
            message: `Could not process decision${errorCode}: ${errorMessage}`,
            confirmText: "OK",
            cancelText: "",
          });
          [btnApprove, btnRevise, btnReject].forEach((b) => {
            if (b) b.disabled = false;
          });
        }
      };

      btnApprove?.addEventListener("click", () => handleDecision("approve"));
      btnRevise?.addEventListener("click", () => handleDecision("revise"));
      btnReject?.addEventListener("click", () => handleDecision("reject"));
    }

    // Admin Tools Handlers
    root.querySelectorAll("[data-remove-key]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const key = btn.dataset.removeKey;
        const label = btn.dataset.removeLabel || key;
        if (!confirm(`Are you sure you want to remove "${label}" from the approval chain?`)) return;

        btn.disabled = true;
        try {
          if (functions && navigator.onLine) {
            const removeFn = httpsCallable(functions, "removeApprover");
            await removeFn({ eventId: activeReviewEventId, key });
          }
          showToast(`Removed ${label} from chain.`);
        } catch (err) {
          alert("Could not remove approver: " + (err.message || err));
          btn.disabled = false;
        }
      });
    });

    const btnAddApprover = root.querySelector("#btnAddApprover");
    const addSelect = root.querySelector("#addApproverSelect");
    if (btnAddApprover && addSelect) {
      btnAddApprover.addEventListener("click", async () => {
        const key = addSelect.value;
        if (!key) return;

        btnAddApprover.disabled = true;
        try {
          if (functions && navigator.onLine) {
            const addFn = httpsCallable(functions, "addApprover");
            await addFn({ eventId: activeReviewEventId, key });
          }
          showToast(`Added ${approverDirectory[key]?.label || key} to chain.`);
        } catch (err) {
          alert("Could not add approver: " + (err.message || err));
          btnAddApprover.disabled = false;
        }
      });
    }
  }

  function cleanupPageListeners() {
    clearTimeout(adminStartupTimeout);
    clearTimeout(firestorePendingEventsTimeout);
    clearTimeout(firestoreProposalLoadTimeout);
    if (queueListenerRef) {
      off(queueListenerRef);
      queueListenerRef = null;
    }
    if (decisionsListenerRef) {
      off(decisionsListenerRef);
      decisionsListenerRef = null;
    }
    if (activeEventRef) {
      off(activeEventRef);
      activeEventRef = null;
    }
    if (activeApprovalRef) {
      off(activeApprovalRef);
      activeApprovalRef = null;
    }
    if (firestorePendingEventsUnsubscribe) {
      firestorePendingEventsUnsubscribe();
      firestorePendingEventsUnsubscribe = null;
    }
    if (firestoreReviewHistoryUnsubscribe) {
      firestoreReviewHistoryUnsubscribe();
      firestoreReviewHistoryUnsubscribe = null;
    }
    if (activeFirestoreEventUnsubscribe) {
      activeFirestoreEventUnsubscribe();
      activeFirestoreEventUnsubscribe = null;
    }
    if (unsubscribeAuthState) {
      unsubscribeAuthState();
      unsubscribeAuthState = null;
    }
  }

  window.addEventListener("pagehide", cleanupPageListeners);
  window.addEventListener("popstate", () => {
    const urlParams = new URLSearchParams(window.location.search);
    const reviewId = urlParams.get("review") || urlParams.get("event") || urlParams.get("id");
    if (!reviewId) {
      if (activeReviewEventId) closeReviewScreen({ updateHistory: false });
      else renderReviewQueue();
      return;
    }

    const firestoreReview = urlParams.get("source") === "firestore";
    if (
      activeReviewEventId === reviewId &&
      activeFirestoreReview === firestoreReview
    ) return;
    if (firestoreReview) {
      openFirestoreProposalReview(reviewId, { updateHistory: false });
    } else {
      openReviewScreen(reviewId, { updateHistory: false });
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || !authStateHandler) return;
    unsubscribeAuthState = onAuthStateChanged(auth, authStateHandler);
  });
})();
