import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  get,
  onValue,
  ref,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  auth,
  authReady,
  db,
  isFirebaseConfigured,
  rtdb,
} from "../UserStudent/firebaseConfig.js";
import { normalizeVenueName } from "../venueNames.js";
import {
  getEventWorkflowStatuses,
  normalizeEventStatus as normalizeEventStatusValue,
} from "./eventOrganizerAllEventsVisibility.mjs";
import {
  eventBoundaryMillis as manilaEventBoundaryMillis,
} from "./eventOrganizerDashboardDates.js";
import { eventBelongsToCurrentAccount } from "./eventOrganizerOwnership.js";

(() => {
  const EVENT_PAGE_SIZE = 100;
  const EVENT_DISPLAY_INCREMENT = 10;
  let events = [];
  let allLoadedEvents = [];
  let visibleEventLimit = EVENT_DISPLAY_INCREMENT;
  let filteredEventCount = 0;
  let isLoading = true;
  let loadError = "";
  const unsubscribeEvents = [];
  const eventSnapshotsBySource = new Map();
  const additionalEventSnapshotsBySource = new Map();
  const accountEventSnapshotsBySource = new Map();
  const realtimeDraftsById = new Map();
  let currentOrganizerIdentity = null;
  let authUserResolved = false;
  let authGeneration = 0;
  let realtimeDraftsLoaded = true;
  const eventSourcesSettled = new Set();
  const eventSourceFailures = new Set();
  const eventFallbackSources = new Set();
  const accountEventSourcesSettled = new Set();
  let accountEventSourcesExpected = 0;
  let accountQueriesConfigured = false;
  let activeEventQueryBases = [];
  let refreshEventSources = () => {};
  const eventCursorsBySource = new Map();
  const eventSourcesHaveMore = new Set();
  let eventPageLoading = false;
  let eventPageError = "";
  const search = document.getElementById("eventSearch");
  const results = document.getElementById("organizerEventResults");
  const eventPageStatus = document.getElementById("eventPageStatus");
  const loadMoreEventsWrap = document.getElementById("organizerLoadMoreWrap");
  const loadMoreEventsButton = document.getElementById("loadMoreEventsButton");
  loadMoreEventsButton?.addEventListener("click", loadNextEventPage);
  let pageLoadSignaled = false;
  const signalPageReady = () => {
    if (pageLoadSignaled) return;
    pageLoadSignaled = true;
    window.dispatchEvent(new Event("page-data-ready"));
  };
  const state = {
    scope: "all",
    date: "all",
    status: "all",
  };
  const initialEventId = new URLSearchParams(window.location.search).get(
    "eventId",
  );

  const organizerToday = document.getElementById("organizerToday");
  if (organizerToday) {
    organizerToday.textContent = new Date().toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  }

  const escape = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (char) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[char],
    );
  function normalizeSource(source) {
    const value = String(source || "").trim().toLowerCase();
    if (
      /\b(csc|css)\b/.test(value) ||
      value.includes("campus student council") ||
      value.includes("central student council")
    ) return "Organizational";
    if (/organization|organizational|ibits|event organizer|organizer/.test(value)) return "Organizational";
    if (/external|admin|other/.test(value)) return "Others / External";
    if (/pup|campus|cite/.test(value)) return "PUP Official";
    return "Others / External";
  }
  function eventSourceText(event) {
    return [
      event.source,
      event.eventSource,
      event.organization,
      event.organizationName,
      event.organizerName,
    ].map((value) => String(value || "").trim()).filter(Boolean).join(" ");
  }

  function getStoredOrganizerProfile() {
    let organizerIdentifier = "";
    let profile = {};
    try {
      const storedProfile = JSON.parse(
        localStorage.getItem("recovibeOrganizerProfile") || "{}",
      );
      if (storedProfile && typeof storedProfile === "object") {
        profile = storedProfile;
      }
    } catch (error) {
      console.error(
        "[Event Organizer All Events] Could not read organizer profile for event ownership:",
        error,
      );
    }
    try {
      organizerIdentifier = localStorage.getItem("recovibeOrganizerId") || "";
    } catch (error) {
      console.error("[Event Organizer All Events] Could not read organizer ID:", error);
    }
    return { profile, organizerIdentifier };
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

  function addOrganizationIdentities(value, identities) {
    if (Array.isArray(value)) {
      value.forEach((item) => addOrganizationIdentities(item, identities));
      return;
    }
    if (value && typeof value === "object") {
      [
        "code",
        "id",
        "name",
        "organizationCode",
        "orgCode",
      ].forEach((key) => addOrganizationIdentities(value[key], identities));
      return;
    }
    const identity = normalizeOrganizationIdentity(value);
    if (identity) identities.add(identity);
  }

  function addOrganizationValues(value, values) {
    if (Array.isArray(value)) {
      value.forEach((item) => addOrganizationValues(item, values));
      return;
    }
    if (value && typeof value === "object") {
      [
        "code",
        "id",
        "name",
        "organizationCode",
        "orgCode",
      ].forEach((key) => addOrganizationValues(value[key], values));
      return;
    }
    const rawValue = String(value ?? "").trim();
    if (rawValue) values.add(rawValue);
  }

  function getCurrentOrganizerIdentity(user, profiles = []) {
    const { profile: storedProfile, organizerIdentifier } =
      getStoredOrganizerProfile();
    const accountProfiles = [storedProfile, ...profiles].filter(
      (profile) => profile && typeof profile === "object",
    );
    const ownerIds = new Set(
      [
        user?.uid,
        ...accountProfiles.flatMap((profile) => [
          profile.uid,
          profile.id,
          profile.userId,
          profile.organizerId,
        ]),
        organizerIdentifier,
      ]
        .filter(Boolean)
        .map((value) => String(value).trim()),
    );
    const ownerEmails = new Set(
      [
        user?.email,
        ...accountProfiles.flatMap((profile) => [
          profile.email,
          profile.username,
          profile.organizerEmail,
          profile.createdByEmail,
        ]),
        organizerIdentifier,
      ]
        .filter(Boolean)
        .map((value) => String(value).trim().toLowerCase()),
    );
    const organizationIds = new Set();
    const organizationValues = new Set();
    const organizationFields = [
      "organizationCode",
      "orgCode",
      "organizationId",
      "orgId",
      "organization",
      "organizationName",
      "organizerOrganization",
      "accountId",
      "accountCode",
      "accountNumber",
    ];
    accountProfiles.forEach((profile) => {
      organizationFields.forEach((field) => {
        addOrganizationIdentities(profile[field], organizationIds);
        addOrganizationValues(profile[field], organizationValues);
      });
    });

    return { ownerIds, ownerEmails, organizationIds, organizationValues };
  }

  async function loadOrganizerAccountProfiles(user) {
    const profileCollections = ["adminUser", "users", "eventOrganizations"];
    const profileReadTimeout = 2500;
    const profiles = await Promise.all(profileCollections.map(async (name) => {
      try {
        const snapshot = await Promise.race([
          getDoc(doc(db, name, user.uid)),
          new Promise((resolve) => {
            window.setTimeout(
              () => resolve({ exists: () => false }),
              profileReadTimeout,
            );
          }),
        ]);
        return snapshot.exists() ? snapshot.data() : null;
      } catch (error) {
        console.warn(
          `[Event Organizer All Events] Could not load ${name} profile for ownership matching:`,
          {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          },
          error,
        );
        return null;
      }
    }));
    return profiles.filter(Boolean);
  }

  function ownershipValues(value) {
    if (!value || typeof value !== "object") return [value];
    return [value.uid, value.userId, value.id, value.email].filter(Boolean);
  }

  function eventBelongsToOrganizerAccount(event, identity) {
    try {
      if (!event || !identity) return false;
      const ownerValues = [
        event.organizerId,
        event.organizerUid,
        event.createdBy,
        event.createdByUid,
        event.authorId,
        event.uid,
        event.userId,
        event.submittedBy,
        event.submittedByUid,
        event.creatorUid,
        event.creatorId,
        event.createdByUserId,
        event.userUid,
        event.ownerId,
        event.ownerUid,
      ].flatMap(ownershipValues)
        .map((value) => String(value || "").trim())
        .filter(Boolean);
      if (ownerValues.some((value) =>
        identity.ownerIds.has(value) ||
        identity.ownerEmails.has(value.toLowerCase()),
      )) return true;

      const emailValues = [
        event.organizerEmail,
        event.createdByEmail,
        event.submittedByEmail,
        event.creatorEmail,
        event.ownerEmail,
        event.email,
      ].flatMap(ownershipValues)
        .map((value) => String(value || "").trim().toLowerCase())
        .filter(Boolean);
      if (emailValues.some((email) => identity.ownerEmails.has(email))) {
        return true;
      }

      const organizationFields = [
        "organizationId",
        "orgId",
        "accountId",
        "organizationCode",
        "orgCode",
        "accountCode",
        "accountNumber",
        "organization",
        "organizationName",
        "organizerOrganization",
      ];
      const eventOrganizations = new Set();
      organizationFields.forEach((field) =>
        addOrganizationIdentities(event[field], eventOrganizations),
      );
      const hasEventOrganizationKey = [
        event.organizationId,
        event.orgId,
        event.organizationCode,
        event.orgCode,
      ].some((value) => String(value ?? "").trim() !== "");
      if (!hasEventOrganizationKey && normalizeOrganizationIdentity(event.source) === "CSC") {
        eventOrganizations.add("CSC");
      }
      return [...eventOrganizations].some((organizationId) =>
        identity.organizationIds.has(organizationId),
      );
    } catch (error) {
      logEventStatusError("Could not compare event ownership fields", event, error);
      return false;
    }
  }

  function logEventStatusError(context, event, error) {
    console.error(`[Event Organizer All Events] ${context}:`, {
      eventId: event?.eventId || event?.id || "unknown",
      code: error?.code || "unknown",
      message: error?.message || String(error),
    }, error);
  }

  function eventDateObject(event, isEnd = false) {
    try {
      const schedule = event.schedule && typeof event.schedule === "object"
        ? event.schedule
        : {};
      let rawDate = isEnd
        ? event.endDateISO || event.dateEnd || event.endDate || event.eventEndDate ||
          event.endAt || schedule.endDate || schedule.dateEnd || schedule.endAt || event.dateISO ||
          event.eventDate || event.date
        : event.dateISO || event.dateStart || event.startDate ||
          event.eventDate || event.date || schedule.date ||
          event.startAt || schedule.startDate || schedule.startAt;
      if (rawDate && typeof rawDate.toDate === "function") rawDate = rawDate.toDate();
      if (rawDate && typeof rawDate.toMillis === "function") {
        rawDate = new Date(rawDate.toMillis());
      }
      if (rawDate && typeof rawDate === "object" &&
        Number.isFinite(rawDate.seconds ?? rawDate._seconds)) {
        rawDate = new Date(Number(rawDate.seconds ?? rawDate._seconds) * 1000);
      }
      const text = String(rawDate || "").trim();
      const numeric = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
      const numericValue = typeof rawDate === "number" ? rawDate : numeric;
      let date;
      if (rawDate instanceof Date) {
        date = new Date(rawDate);
      } else if (Number.isFinite(numericValue)) {
        date = new Date(numericValue < 100000000000 ? numericValue * 1000 : numericValue);
      } else {
        const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/.exec(text);
        if (isoDate) {
          const [, yearText, monthText, dayText] = isoDate;
          const year = Number(yearText);
          const month = Number(monthText);
          const day = Number(dayText);
          date = new Date(year, month - 1, day);
          if (
            date.getFullYear() !== year ||
            date.getMonth() !== month - 1 ||
            date.getDate() !== day
          ) return null;
        } else {
          date = new Date(text);
        }
      }
      return Number.isNaN(date.getTime()) ? null : date;
    } catch (error) {
      logEventStatusError("Could not parse an event date", event, error);
      return null;
    }
  }

  function eventWorkflowStatus(event) {
    try {
      const statuses = getEventWorkflowStatuses(event);
      return statuses[0] || "";
    } catch (error) {
      logEventStatusError("Could not read event workflow status", event, error);
      return "";
    }
  }

  function hasValidTime(value) {
    const match = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(AM|PM)?$/i.exec(
      String(value ?? "").trim(),
    );
    if (!match) return false;
    const hour = Number(match[1]);
    const minute = Number(match[2] || 0);
    const second = Number(match[3] || 0);
    const hasMeridiem = Boolean(match[4]);
    return minute < 60 && second < 60 &&
      (hasMeridiem ? hour >= 1 && hour <= 12 : hour <= 23);
  }

  function eventStatusBoundaryMillis(event, isEnd) {
    try {
      const dateValue = isEnd
        ? event.endDate || event.endDateISO || event.eventDate || event.date || event.dateISO
        : event.startDate || event.eventDate || event.date || event.dateISO;
      if (dateValue === null || dateValue === undefined || dateValue === "") return null;
      const timeValue = isEnd ? event.endTime : event.startTime;
      const hasTime = timeValue !== null && timeValue !== undefined &&
        String(timeValue).trim() !== "";
      if (hasTime && !hasValidTime(timeValue)) return null;
      const boundaryEvent = isEnd
        ? {
            endDate: dateValue,
            eventDate: dateValue,
            date: dateValue,
            endTime: hasTime ? timeValue : "23:59:59",
          }
        : {
            startDate: dateValue,
            eventDate: dateValue,
            date: dateValue,
            startTime: hasTime ? timeValue : "23:59:59",
          };
      const boundary = manilaEventBoundaryMillis(boundaryEvent, isEnd);
      return Number.isFinite(boundary) ? boundary : null;
    } catch (error) {
      logEventStatusError("Could not parse an event schedule boundary", event, error);
      return null;
    }
  }

  function getNormalizedStatus(event, now = Date.now()) {
    const normalizeStatusValue = (value) => {
      const rawStatus = String(value ?? "").trim().toLowerCase()
        .replace(/[\s_-]+/g, " ");
      if (rawStatus === "for approval") return "pending";
      if (rawStatus === "ongoing") return "published";
      if (rawStatus === "expired") return "expired";
      return normalizeEventStatusValue(value).trim().toLowerCase();
    };
    try {
      const rawValues = [
        event.status,
        event.approvalStatus,
        event.eventStatus,
        event.currentStatus,
        event.approval_status,
        event.adminStatus,
        event.admin_status,
        event.adminApprovalStatus,
        event.publicationStatus,
        event.moderationStatus,
        event.reviewStatus,
        event.approval?.status,
        event.approval?.approvalStatus,
        event.review?.status,
        event.review?.decision,
        event.approvalData?.status,
        event.approvalData?.approvalStatus,
      ];
      const statuses = rawValues.map(normalizeStatusValue).filter(Boolean);
      const hasStatus = (status) => statuses.includes(status);
      const hasFlag = (...values) => values.some((value) =>
        value === true || value === 1 ||
        ["true", "yes", "1"].includes(String(value ?? "").trim().toLowerCase()),
      );

      if (hasStatus("cancelled") || hasFlag(
        event.cancelled, event.canceled, event.isCancelled, event.isCanceled,
      )) {
        return "cancelled";
      }
      if (hasStatus("disapproved") || hasFlag(event.rejected, event.isRejected, event.disapproved)) {
        return "disapproved";
      }
      if (hasStatus("draft") || hasFlag(event.draft, event.isDraft)) return "draft";
      if (hasStatus("expired")) return "expired";

      if (hasStatus("completed") || hasFlag(event.completed, event.isCompleted)) {
        return "completed";
      }

      const isPublished = hasStatus("published") || event.isPublished === true;
      const isApprovedButUnpublished = hasStatus("approved") &&
        !isPublished;
      const isPendingProposal = hasStatus("pending") &&
        !hasStatus("approved") &&
        !isPublished;

      if (isApprovedButUnpublished) {
        const eventEnd = eventStatusBoundaryMillis(event, true);
        if (eventEnd !== null && now >= eventEnd) return "expired";
        return "approved";
      }
      if (isPendingProposal) {
        const eventStart = eventStatusBoundaryMillis(event, false);
        if (eventStart !== null && now >= eventStart) return "expired";
        return "pending";
      }
      if (isPublished) {
        const eventEnd = eventStatusBoundaryMillis(event, true);
        if (eventEnd !== null && now >= eventEnd) return "completed";
        return "published";
      }

      return normalizeStatusValue(eventWorkflowStatus(event));
    } catch (error) {
      logEventStatusError("Could not determine effective event status", event, error);
      try {
        return normalizeStatusValue(eventWorkflowStatus(event));
      } catch (fallbackError) {
        logEventStatusError("Could not normalize fallback event status", event, fallbackError);
        return "";
      }
    }
  }

  function dateRangeBounds(value) {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    if (value === "today") return [date, date];
    if (value === "tomorrow") {
      const tomorrow = new Date(date);
      tomorrow.setDate(tomorrow.getDate() + 1);
      return [tomorrow, tomorrow];
    }
    if (value === "this_week") {
      const start = new Date(date);
      start.setDate(start.getDate() - start.getDay());
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      return [start, end];
    }
    if (value === "this_weekend") {
      if (date.getDay() === 0) return [date, date];
      const start = new Date(date);
      start.setDate(start.getDate() + 6 - start.getDay());
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      return [start, end];
    }
    if (value === "next_week") {
      const start = new Date(date);
      start.setDate(start.getDate() + 7 - start.getDay());
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      return [start, end];
    }
    if (value === "this_month")
      return [new Date(date.getFullYear(), date.getMonth(), 1), new Date(date.getFullYear(), date.getMonth() + 1, 0)];
    if (value === "next_month")
      return [new Date(date.getFullYear(), date.getMonth() + 1, 1), new Date(date.getFullYear(), date.getMonth() + 2, 0)];
    return null;
  }

  function createdAtMillis(event) {
    let values;
    try {
      values = [event.createdAt, event.submittedAt, event.updatedAt];
    } catch (error) {
      logEventStatusError("Could not read event creation timestamps", event, error);
      return 0;
    }
    for (const value of values) {
      try {
        if (value == null || value === "") continue;
        if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
        if (typeof value === "number" && Number.isFinite(value)) {
          return value < 100000000000 ? value * 1000 : value;
        }
        if (typeof value.toMillis === "function") {
          const milliseconds = value.toMillis();
          if (Number.isFinite(milliseconds)) return milliseconds;
        }
        if (typeof value.toDate === "function") {
          const date = value.toDate();
          if (date instanceof Date && !Number.isNaN(date.getTime())) return date.getTime();
        }
        if (Number.isFinite(value.seconds)) {
          return value.seconds * 1000 + (Number(value.nanoseconds) || 0) / 1000000;
        }
        const text = String(value).trim();
        const numeric = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
        const milliseconds = Number.isFinite(numeric)
          ? numeric < 100000000000 ? numeric * 1000 : numeric
          : Date.parse(text);
        if (Number.isFinite(milliseconds)) return milliseconds;
      } catch (error) {
        logEventStatusError("Could not parse an event creation timestamp", event, error);
      }
    }
    return 0;
  }

  function dateAtStartOfDay(value) {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }

  function parseDateOnly(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
      ? date
      : null;
  }

  function searchableTextValues(value) {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap(searchableTextValues);
    if (typeof value !== "object") return [String(value)];
    return [
      value.name,
      value.title,
      value.label,
      value.organizationName,
      value.organizationCode,
      value.orgCode,
      value.code,
      value.acronym,
    ].flatMap(searchableTextValues);
  }

  function matches(event) {
    try {
      const normalizedStatus = String(
        event.status ||
        event.approvalStatus ||
        event.publicationStatus ||
        "",
      ).trim().toLowerCase();
      if (
        normalizedStatus === "draft" ||
        event.draft === true ||
        event.isDraft === true
      ) return false;
      const query = String(search?.value || "").trim().toLowerCase();
      const eventStart = eventDateObject(event) || eventDateObject(event, true);
      const eventEnd = eventDateObject(event, true) || eventStart;
      const startDay = dateAtStartOfDay(eventStart);
      let endDay = dateAtStartOfDay(eventEnd);
      if (startDay && endDay && endDay < startDay) endDay = startDay;
      const customRange = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(state.date);
      const customStart = customRange ? parseDateOnly(customRange[1]) : null;
      const customEnd = customRange ? parseDateOnly(customRange[2]) : null;
      const range = customRange
        ? customStart && customEnd
          ? [customStart, customEnd]
          : null
        : dateRangeBounds(state.date);
      const todayStart = dateAtStartOfDay(new Date());
      let dateMatches = state.date === "all";
      if (state.date === "upcoming") {
        dateMatches = Boolean(startDay && todayStart && startDay > todayStart);
      } else if (state.date === "past") {
        dateMatches = Boolean(endDay && todayStart && endDay < todayStart);
      } else if (range && startDay && endDay) {
        dateMatches = startDay <= range[1] && endDay >= range[0];
      }
      const searchText = [
        event.title,
        event.eventName,
        event.organizerName,
        event.organizer,
        event.organizationName,
        event.organization,
        event.organizerOrganization,
        event.category,
        event.eventType,
        event.tag,
        event.categories,
        event.location,
        event.venue,
        event.venueOther,
      ].flatMap(searchableTextValues).join(" ").toLowerCase();
      return dateMatches && (!query || searchText.includes(query));
    } catch (error) {
      logEventStatusError("Could not filter an event", event, error);
      return false;
    }
  }

  function applyFilters() {
    const totalLoaded = allLoadedEvents;
    const statusByEvent = new Map();
    const statusFor = (event) => {
      if (!statusByEvent.has(event)) {
        statusByEvent.set(event, getNormalizedStatus(event));
      }
      return statusByEvent.get(event);
    };
    const organizerIdentity = state.scope === "mine" && authUserResolved
      ? currentOrganizerIdentity
      : null;
    const nonDraftEvents = totalLoaded.filter((event) => {
      const normalizedStatus = String(
        event.status ||
        event.approvalStatus ||
        event.publicationStatus ||
        "",
      ).trim().toLowerCase();
      return normalizedStatus !== "draft" &&
        event.draft !== true &&
        event.isDraft !== true;
    });
    const afterScope = state.scope === "all"
      ? nonDraftEvents.slice()
      : authUserResolved
        ? nonDraftEvents.filter((event) =>
          eventBelongsToOrganizerAccount(event, organizerIdentity),
        )
        : [];
    const selectedStatus = String(state.status ?? "").trim().toLowerCase();
    const afterStatus = afterScope.filter((event) =>
      selectedStatus === "all" || statusFor(event) === selectedStatus,
    );
    const matchingEvents = afterStatus.filter((event) => matches(event));

    console.log("[Event Organizer All Events] Filter diagnostics", {
      totalLoaded: totalLoaded.length,
      scope: state.scope,
      dateFilter: state.date,
      statusFilter: state.status,
      afterScopeCount: afterScope.length,
      afterStatusCount: afterStatus.length,
      sampleStatuses: totalLoaded.slice(0, 5).map((event) => ({
        title: event?.title || event?.eventTitle,
        rawStatus: event?.status,
        normalized: getNormalizedStatus(event),
      })),
    });

    return {
      matchingEvents,
      statusFor,
      authPending: state.scope === "mine" && !authUserResolved,
    };
  }

  function eventTimes(event) {
    const schedule = event.schedule && typeof event.schedule === "object"
      ? event.schedule
      : {};
    const parts = String(event.time || "").split(/\s*[-–]\s*/);
    return [
      event.startTime || event.timeStart || schedule.startTime ||
        schedule.timeStart || parts[0] || "",
      event.endTime || event.timeEnd || schedule.endTime ||
        schedule.timeEnd || parts[1] || "",
    ];
  }

  function eventCard(event, displayStatus) {
    const date = eventDateObject(event);
    const dateLabel = date
      ? date.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        })
      : "—";
    const [startTime, endTime] = eventTimes(event);
    const venue = normalizeVenueName(
      event.venueOther || event.location || event.venue || "—",
    );
    const rawCapacity =
      event.capacity ?? event.maxCapacity ?? event.maxSlots ?? event.slots;
    const totalSlots = event.capacityMode === "N/A" ||
      rawCapacity === null || rawCapacity === undefined || rawCapacity === ""
      ? null
      : Number(rawCapacity);
    const validCapacity = Number.isFinite(totalSlots)
      ? Math.max(0, Math.floor(totalSlots))
      : null;
    const registeredCount = Math.max(
      0,
      Math.floor(Number(event.registeredCount) || 0),
    );
    const openSlots = validCapacity === null
      ? null
      : Math.max(0, Math.min(validCapacity, validCapacity - registeredCount));
    const eventId = escape(event.eventId || event.id || "");
    const statusLabel = displayStatus
      ? displayStatus.replace(/\b\w/g, (letter) => letter.toUpperCase())
      : "Schedule TBA";
    const statusClass = String(statusLabel).toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const categories = (Array.isArray(event.categories)
      ? event.categories
      : [event.category || event.eventType || event.tag || "General"])
      .map((category) => String(category || "").trim())
      .filter(Boolean);
    const organizer =
      event.organizerName || event.organizer || event.organization || "Event Organizer";
    const source = normalizeSource(eventSourceText(event));
    const statusChip = `<span class="admin-chip admin-status-pill chip-${escape(statusClass)}">${escape(statusLabel)}</span>`;
    const fullChip = openSlots === 0
      ? '<span class="admin-chip chip-full">Full</span>'
      : "";
    return `<article class="admin-event-card" id="organizer-event-card-${eventId}" data-event-id="${eventId}"><div class="event-card-header"><div class="event-card-titles"><h2 class="event-card-title">${escape(event.title || "Untitled event")}</h2><p class="event-organizer-text"><strong>Event Organizer:</strong> ${escape(organizer)}</p><p class="event-source-text"><strong>Source:</strong> ${escape(source)}</p></div><div class="event-date-tile" aria-label="${escape(dateLabel)}"><small>${escape(date ? date.toLocaleDateString("en-US", { month: "short" }) : "—")}</small><strong>${escape(date ? date.getDate() : "—")}</strong></div></div><div class="event-card-meta"><span><strong>Date:</strong> ${escape(dateLabel)}</span><span><strong>Start:</strong> ${escape(startTime || "—")}</span><span><strong>End:</strong> ${escape(endTime || "—")}</span><span><strong>Venue:</strong> ${escape(venue)}</span><span class="event-capacity"><strong>Capacity:</strong> ${validCapacity === null ? "No capacity limit" : `${openSlots} out of ${validCapacity} Slots are Open`}</span></div><div class="event-card-bottom"><div class="admin-pills">${categories.map((category) => `<span class="admin-category-pill">${escape(category)}</span>`).join("")} ${statusChip} ${fullChip}</div><button class="admin-row-action" type="button" data-preview-id="${eventId}">View Details</button></div></article>`;
  }

  function render() {
    const sortByCreatedAt = (first, second) =>
      createdAtMillis(second) - createdAtMillis(first);
    const { matchingEvents, statusFor, authPending } = applyFilters();
    const sortedMatchingEvents = matchingEvents
      .sort(sortByCreatedAt);
    filteredEventCount = sortedMatchingEvents.length;
    const visibleEvents = sortedMatchingEvents.slice(0, visibleEventLimit);
    if (isLoading) {
      results.innerHTML = '<div class="organizer-event-empty">Loading events...</div>';
    } else if (loadError) {
      results.innerHTML = `<div class="organizer-event-empty" role="alert">${escape(loadError)}</div>`;
    } else if (authPending) {
      results.innerHTML = '<div class="organizer-event-empty">Checking organizer account...</div>';
    } else if (!events.length) {
      results.innerHTML = '<div class="organizer-event-empty">No events are available.</div>';
    } else if (!sortedMatchingEvents.length) {
      results.innerHTML = `<div class="organizer-event-empty">${hasFilters() ? "No events match these filters." : "No events are available."}</div>`;
    } else {
      results.innerHTML = `<div class="admin-event-grid">${visibleEvents.map((event) => {
        try {
          return eventCard(event, statusFor(event));
        } catch (error) {
          logEventStatusError("Could not render an event card", event, error);
          return '<article class="organizer-event-empty">This event could not be displayed.</article>';
        }
      }).join("")}</div>`;
    }
    if (eventPageError) {
      eventPageStatus.hidden = false;
      eventPageStatus.textContent = eventPageError;
    }
    updateEventPagination(filteredEventCount);
  }

  function hasFilters() {
    return Boolean(
      search.value.trim() ||
      state.scope !== "all" ||
      state.date !== "all" ||
      state.status !== "all",
    );
  }

  function renderFromFirstEventPage() {
    visibleEventLimit = EVENT_DISPLAY_INCREMENT;
    eventPageError = "";
    render();
  }

  function updateEventPagination(matchingCount = filteredEventCount) {
    const hasMoreMatches = matchingCount > visibleEventLimit;
    const hasMoreSources = eventSourcesHaveMore.size > 0;
    const hasMore = hasMoreMatches || hasMoreSources;
    if (loadMoreEventsWrap) loadMoreEventsWrap.hidden = !eventPageError && !hasMore;
    if (eventPageStatus) {
      eventPageStatus.hidden = !eventPageError && !hasMore;
      eventPageStatus.textContent = eventPageError ||
        `Showing ${Math.min(matchingCount, visibleEventLimit)} of ${matchingCount} loaded events.` +
          (hasMoreSources ? " More records are available." : "");
    }
    if (loadMoreEventsButton) {
      loadMoreEventsButton.hidden = !hasMore;
      loadMoreEventsButton.disabled = eventPageLoading;
      loadMoreEventsButton.textContent = eventPageLoading ? "Loading..." : "Load more events";
    }
  }

  async function loadNextEventPage() {
    if (eventPageLoading) return;
    visibleEventLimit += EVENT_DISPLAY_INCREMENT;
    if (filteredEventCount >= visibleEventLimit || !eventSourcesHaveMore.size) {
      try {
        eventPageError = "";
        render();
      } catch (error) {
        eventPageError = "Could not display more events. Please try again.";
        console.error("[Event Organizer All Events] Could not display more events:", error);
        updateEventPagination();
      }
      return;
    }

    eventPageLoading = true;
    eventPageError = "";
    updateEventPagination(filteredEventCount);
    const failures = [];
    try {
      const sources = [...eventSourcesHaveMore];
      await Promise.all(sources.map(async (source) => {
        const baseQuery = activeEventQueryBases.find(([querySource]) => querySource === source)?.[1];
        const cursor = eventCursorsBySource.get(source);
        if (!baseQuery || !cursor) {
          const error = new Error("The event query or pagination cursor is unavailable.");
          failures.push({ source, error });
          console.error(`Unable to load another Event Organizer event page (${source}):`, error);
          return;
        }
        try {
          const snapshot = await getDocs(query(
            baseQuery,
            startAfter(cursor),
            limit(EVENT_PAGE_SIZE),
          ));
          const documents = additionalEventSnapshotsBySource.get(source) || new Map();
          snapshot.docs.forEach((eventDocument) => {
            documents.set(eventDocument.id, eventDocument);
          });
          additionalEventSnapshotsBySource.set(source, documents);
          if (snapshot.docs.length) {
            eventCursorsBySource.set(source, snapshot.docs[snapshot.docs.length - 1]);
          }
          if (snapshot.size < EVENT_PAGE_SIZE) eventSourcesHaveMore.delete(source);
        } catch (error) {
          failures.push({ source, error });
          console.error(`Unable to load another Event Organizer event page (${source}):`, error);
        }
      }));
      refreshEventSources();
      eventPageError = failures.length
        ? "Some additional events could not be loaded. Please try again."
        : "";
    } catch (error) {
      eventPageError = "Could not load more events. Please try again.";
      console.error("[Event Organizer All Events] Could not load more events:", error);
    } finally {
      eventPageLoading = false;
      try {
        render();
      } catch (error) {
        eventPageError = "Could not display more events. Please try again.";
        console.error("[Event Organizer All Events] Could not render additional events:", error);
        updateEventPagination();
      }
    }
  }

  function openDetails(eventId) {
    const event = events.find(
      (item) => String(item.eventId || item.id) === String(eventId),
    );
    if (!event) return;
    window.RecovibeEventDetails?.open({
      ...event,
      source: normalizeSource(eventSourceText(event)),
    });
  }

  async function downloadAttendance(eventId) {
    const event = events.find(
      (item) => String(item.eventId || item.id) === String(eventId),
    );
    if (!event) {
      window.alert("This event is no longer available.");
      return;
    }
    try {
      if (!eventBelongsToCurrentAccount(event, auth?.currentUser)) {
        window.alert("Only the event organizer can download its attendance.");
        return;
      }
    } catch (error) {
      logEventStatusError("Could not verify event attendance download ownership", event, error);
      window.alert("Could not verify event ownership. Please try again.");
      return;
    }

    const firestoreEventId = String(event.eventId || event.id || "");
    const attendanceByUid = new Map();
    const readSources = [];
    try {
      if (db) {
        readSources.push({
          source: "Firestore",
          read: getDocs(collection(db, "events", firestoreEventId, "attendance")),
        });
      }
      if (rtdb) {
        [
          ["Realtime attendance", `attendance/${firestoreEventId}`],
          ["Event attendance", `events/${firestoreEventId}/attendance`],
          ["Event attendance v2", `eventAttendance/${firestoreEventId}`],
        ].forEach(([source, path]) => {
          readSources.push({ source, read: get(ref(rtdb, path)) });
        });
      }
    } catch (error) {
      console.error("[Event Organizer All Events] Could not start attendance lookup:", {
        eventId: firestoreEventId,
        code: error?.code || "unknown",
        message: error?.message || String(error),
      }, error);
      window.alert("Could not download attendance. Please try again.");
      return;
    }
    if (!readSources.length) {
      window.alert("Attendance data is unavailable. Please try again later.");
      return;
    }

    const addAttendanceRecord = (uid, record) => {
      try {
        if (!record || typeof record !== "object") return;
        const timeValue = record.scannedAt || record.checkedInAt || record.checkInAt;
        let scannedAt = NaN;
        if (typeof timeValue?.toMillis === "function") scannedAt = timeValue.toMillis();
        else if (typeof timeValue?.toDate === "function") scannedAt = timeValue.toDate().getTime();
        else if (timeValue instanceof Date) scannedAt = timeValue.getTime();
        else if (timeValue != null) {
          scannedAt = Number(timeValue);
          if (!Number.isFinite(scannedAt)) scannedAt = Date.parse(String(timeValue));
        }
        if (!Number.isFinite(scannedAt)) scannedAt = Date.now();
        else if (scannedAt > 0 && scannedAt < 100000000000) scannedAt *= 1000;
        const walkIn = Boolean(record.walkIn);
        const normalized = {
          uid: String(uid),
          scannedAt,
          scannedBy: record.scannedBy || "Event Organizer",
          walkIn,
          name: record.name || record.studentName || record.student?.name || "Student",
          studentNo: record.studentNo || record.studentNumber ||
            record.student?.studentNo || (walkIn ? "" : String(uid)),
          organization: record.organization || record.student?.organization ||
            (walkIn ? "" : "PUP Biñan"),
        };
        const previous = attendanceByUid.get(normalized.uid);
        if (!previous || normalized.scannedAt >= previous.scannedAt) {
          attendanceByUid.set(normalized.uid, normalized);
        }
      } catch (error) {
        logEventStatusError("Could not read an attendance record", event, error);
      }
    };

    try {
      const results = await Promise.allSettled(readSources.map(({ read }) => read));
      let successfulReads = 0;
      results.forEach((result, index) => {
        const source = readSources[index].source;
        if (result.status === "rejected") {
          console.warn(`[Event Organizer All Events] ${source} attendance lookup failed:`, {
            eventId: firestoreEventId,
            code: result.reason?.code || "unknown",
            message: result.reason?.message || String(result.reason),
          });
          return;
        }
        successfulReads += 1;
        if (source === "Firestore") {
          result.value.docs.forEach((attendanceDocument) =>
            addAttendanceRecord(attendanceDocument.id, attendanceDocument.data()),
          );
          return;
        }
        const data = result.value?.val?.();
        Object.entries(data && typeof data === "object" ? data : {}).forEach(
          ([uid, record]) => addAttendanceRecord(uid, record),
        );
      });
      if (!successfulReads) {
        throw new Error("Could not read attendance from any available source.");
      }
      const rows = [...attendanceByUid.values()]
        .sort((first, second) => second.scannedAt - first.scannedAt);
      if (!rows.length) {
        window.alert("No attendance records to export yet.");
        return;
      }
      const headers = [
        "Time", "Student Name", "Student Number", "Organization", "Type", "Scanned By",
      ];
      const csvEscape = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
      const csvRows = [headers.join(",")];
      rows.forEach((row) => {
        const timestamp = new Date(row.scannedAt);
        const time = Number.isNaN(timestamp.getTime())
          ? ""
          : timestamp.toLocaleTimeString("en-US");
        csvRows.push([
          time,
          row.name,
          row.studentNo,
          row.organization,
          row.walkIn ? "Walk-in" : "Registered",
          row.scannedBy,
        ].map(csvEscape).join(","));
      });
      const csv = `\uFEFF${csvRows.join("\r\n")}`;
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      const safeName = String(event.title || event.eventName || "Event")
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 30);
      anchor.href = url;
      anchor.download = `attendance-${safeName}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.error("[Event Organizer All Events] Attendance download failed:", {
        eventId: firestoreEventId,
        code: error?.code || "unknown",
        message: error?.message || String(error),
      }, error);
      window.alert("Could not download attendance. Please try again.");
    }
  }

  function closeDetails() {
    const modal = document.getElementById("organizerEventModal");
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
  }

  function createDateRangePicker(host, select) {
    const wrapper = document.createElement("div");
    const trigger = document.createElement("button");
    const panel = document.createElement("section");
    wrapper.className = "date-range-picker organizer-all-date-range-picker";
    trigger.className = "date-range-trigger organizer-all-date-range-trigger";
    trigger.type = "button";
    trigger.textContent = "All Dates";
    trigger.setAttribute("aria-label", "Date filter: All Dates");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-controls", `${select.id}PickerPanel`);
    panel.className = "date-range-panel organizer-all-date-range-panel";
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
    const today = () => {
      const date = new Date();
      date.setHours(0, 0, 0, 0);
      return date;
    };
    const rangeFor = (preset) => {
      const day = today();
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
    const baseOptions = [...select.options].map((option) => ({
      value: option.value,
      label: option.textContent.trim(),
    }));
    const options = [...baseOptions];
    let applied = { value: select.value || "all", start: "", end: "" };
    let pending = { ...applied };
    let shownMonth = (() => {
      const day = today();
      return new Date(day.getFullYear(), day.getMonth(), 1);
    })();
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
        button.classList.toggle("is-today", value === dateString(today()));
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
      if (!start && !end) {
        return ["all", "upcoming", "past"].includes(pending.value)
          ? { ...pending }
          : { value: "all", start: "", end: "" };
      }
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
      } else {
        const day = today();
        shownMonth = new Date(day.getFullYear(), day.getMonth(), 1);
      }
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
    return {
      clear() {
        setPending("all");
        applied = { ...pending };
        select.value = "all";
        trigger.textContent = "All Dates";
        trigger.setAttribute("aria-label", "Date filter: All Dates");
        renderCalendars();
      },
    };
  }

  function setupDropdowns() {
    const toolbar = search.parentElement;
    toolbar.querySelector(".organizer-button")?.remove();
    const filterBar = document.getElementById("eventFilters");
    const scopeFilter = document.getElementById("organizerScopeFilter");
    const dateFilter = document.getElementById("organizerDateFilter");
    const statusFilter = document.getElementById("organizerStatusFilter");
    if (!filterBar || !scopeFilter || !dateFilter || !statusFilter) {
      throw new Error("All Events filters are missing from the page.");
    }
    scopeFilter.value = "all";
    state.scope = "all";
    dateFilter.value = "all";
    state.date = "all";
    statusFilter.value = "all";
    state.status = "all";
    const dateRangeHost = dateFilter.parentElement;
    createDateRangePicker(dateRangeHost, dateFilter);
    scopeFilter.addEventListener("change", () => {
      state.scope = scopeFilter.value;
      renderFromFirstEventPage();
    });
    dateFilter.addEventListener("change", () => {
      state.date = dateFilter.value;
      renderFromFirstEventPage();
    });
    statusFilter.addEventListener("change", () => {
      state.status = statusFilter.value;
      renderFromFirstEventPage();
    });
  }

  search.addEventListener("input", renderFromFirstEventPage);
  document.addEventListener("click", (event) => {
    const downloadButton = event.target.closest?.("[data-download-attendance-id]");
    if (downloadButton) {
      void downloadAttendance(downloadButton.dataset.downloadAttendanceId);
      return;
    }
    const detailsButton = event.target.closest?.("[data-preview-id]");
    if (detailsButton) openDetails(detailsButton.dataset.previewId);
  });
  document.getElementById("modalClose").addEventListener("click", closeDetails);
  document
    .getElementById("modalReviewDocuments")
    .addEventListener("click", (event) => {
      const selectedEvent = events.find(
        (item) =>
          String(item.eventId || item.id) ===
          String(event.currentTarget.dataset.eventId),
      );
      if (
        !selectedEvent ||
        !eventBelongsToCurrentAccount(selectedEvent, auth?.currentUser)
      ) {
        document.getElementById("modalReviewNotice").textContent =
          "Only the organizer who created this event can review its documents.";
        return;
      }
      document.getElementById("modalReviewNotice").textContent =
        "Document review is available for this event.";
    });
  document
    .getElementById("organizerEventModal")
    .addEventListener("click", (event) => {
      if (event.target.id === "organizerEventModal") closeDetails();
    });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDetails();
  });
  setupDropdowns();
  render();

  if (!isFirebaseConfigured || !auth || !db) {
    isLoading = false;
    loadError = "Event data is unavailable. Please contact support.";
    render();
    signalPageReady();
  } else {
    authReady.then(() => onAuthStateChanged(auth, async (user) => {
      const userGeneration = ++authGeneration;
      currentOrganizerIdentity = null;
      authUserResolved = false;
      unsubscribeEvents.forEach((unsubscribe) => unsubscribe());
      unsubscribeEvents.length = 0;
      eventSnapshotsBySource.clear();
      additionalEventSnapshotsBySource.clear();
      accountEventSnapshotsBySource.clear();
      accountEventSourcesSettled.clear();
      accountEventSourcesExpected = 0;
      accountQueriesConfigured = false;
      realtimeDraftsById.clear();
      events = [];
      allLoadedEvents = [];
      realtimeDraftsLoaded = !rtdb;
      eventSourcesSettled.clear();
      eventSourceFailures.clear();
      eventFallbackSources.clear();
      eventCursorsBySource.clear();
      eventSourcesHaveMore.clear();
      activeEventQueryBases = [];
      eventPageLoading = false;
      eventPageError = "";
      visibleEventLimit = EVENT_DISPLAY_INCREMENT;
      filteredEventCount = 0;
      refreshEventSources = () => {};
      if (!user) {
        window.location.replace("EventOrganizerLogin.html");
        return;
      }

      if (auth.currentUser?.uid !== user.uid) return;
      isLoading = true;
      loadError = "";
      render();
      currentOrganizerIdentity = getCurrentOrganizerIdentity(user);
      authUserResolved = true;
      render();
      void loadOrganizerAccountProfiles(user).then((organizerProfiles) => {
        if (
          userGeneration !== authGeneration ||
          auth.currentUser?.uid !== user.uid
        ) return;
        currentOrganizerIdentity = getCurrentOrganizerIdentity(
          user,
          organizerProfiles,
        );
        authUserResolved = true;
        render();
      });
      const eventsRef = collection(db, "events");
      let allEventsQuery;
      try {
        allEventsQuery = query(eventsRef, orderBy(documentId()));
      } catch (error) {
        console.error("[Event Organizer All Events] Could not build the ordered events query; using an unordered fallback.", {
          code: error?.code || "unknown",
          message: error?.message || String(error),
        }, error);
        eventFallbackSources.add("all-events");
        allEventsQuery = eventsRef;
      }
      const eventQueries = [["all-events", allEventsQuery]];
      activeEventQueryBases = eventQueries;

      let initialEventOpened = false;
      const refreshEvents = () => {
        const mergedDocuments = new Map();
        eventSnapshotsBySource.forEach((sourceDocuments) => {
          sourceDocuments.forEach((eventDocument, id) => {
            const previous = mergedDocuments.get(id);
            const previousTime = previous?.updateTime?.toMillis?.() || 0;
            const currentTime = eventDocument.updateTime?.toMillis?.() || 0;
            if (!previous || currentTime >= previousTime) {
              mergedDocuments.set(id, eventDocument);
            }
          });
        });
        additionalEventSnapshotsBySource.forEach((sourceDocuments) => {
          sourceDocuments.forEach((eventDocument, id) => {
            const previous = mergedDocuments.get(id);
            const previousTime = previous?.updateTime?.toMillis?.() || 0;
            const currentTime = eventDocument.updateTime?.toMillis?.() || 0;
            if (!previous || currentTime >= previousTime) {
              mergedDocuments.set(id, eventDocument);
            }
          });
        });
        accountEventSnapshotsBySource.forEach((sourceDocuments) => {
          sourceDocuments.forEach((eventDocument, id) => {
            const previous = mergedDocuments.get(id);
            const previousTime = previous?.updateTime?.toMillis?.() || 0;
            const currentTime = eventDocument.updateTime?.toMillis?.() || 0;
            if (!previous || currentTime >= previousTime) {
              mergedDocuments.set(id, eventDocument);
            }
          });
        });
        const firestoreEvents = [...mergedDocuments.values()]
          .map((eventDocument) => {
            try {
              const data = eventDocument.data();
              const schedule = data.schedule && typeof data.schedule === "object"
                ? data.schedule
                : {};
              const eventDate = data.eventDate || data.dateISO || data.dateStart ||
                data.date || schedule.date || schedule.startDate || data.startAt || "";
              let createdAt = data.createdAt || "";
              if (typeof data.createdAt?.toDate === "function") {
                try {
                  createdAt = data.createdAt.toDate().toISOString();
                } catch (error) {
                  logEventStatusError(
                    "Could not normalize an event creation timestamp",
                    { id: eventDocument.id },
                    error,
                  );
                }
              }
              const startTime = data.startTime || data.timeStart ||
                schedule.startTime || schedule.timeStart || "";
              const endTime = data.endTime || data.timeEnd ||
                schedule.endTime || schedule.timeEnd || "";
              const endDate = data.endDateISO || data.dateEnd || data.endDate ||
                data.eventEndDate || schedule.endDate || schedule.dateEnd || eventDate;
              return {
                ...data,
                id: eventDocument.id,
                eventId: eventDocument.id,
                title: data.eventName || data.title || "Untitled",
                dateISO: eventDate,
                endDateISO: endDate,
                startTime,
                endTime,
                time:
                  data.time ||
                  [startTime, endTime].filter(Boolean).join(" - ") ||
                  "Time TBA",
                location: normalizeVenueName(data.venue || data.location || data.venueOther || ""),
                category: data.category || data.eventType || "General",
                source:
                  data.source ||
                  data.eventSource ||
                  data.organization ||
                  data.organizationName ||
                  data.organizerOrganization ||
                  data.organizerName ||
                  (data.organizerId
                    ? "Organizational"
                    : "Others / External"),
                createdAt,
                organizerId: data.organizerId || data.organizerUid || data.createdBy || "",
              };
            } catch (error) {
              logEventStatusError(
                "Could not normalize an event document",
                { id: eventDocument?.id },
                error,
              );
              return null;
            }
          })
          .filter(Boolean);
        const eventsById = new Map(
          firestoreEvents.map((event) => [
            String(event.eventId || event.id),
            event,
          ]),
        );
        allLoadedEvents = [...eventsById.values()];
        events = allLoadedEvents;
        isLoading = eventSourcesSettled.size < eventQueries.length;
        loadError = eventSourcesSettled.size === eventQueries.length &&
          eventSourceFailures.size === eventQueries.length &&
          realtimeDraftsLoaded &&
          events.length === 0
          ? "Could not load events. Please try again later."
          : "";
        render();
        if (!isLoading) signalPageReady();
        if (!initialEventOpened && initialEventId && events.some(
          (event) => String(event.eventId || event.id) === String(initialEventId),
        )) {
          initialEventOpened = true;
          openDetails(initialEventId);
        }
      };
      refreshEventSources = refreshEvents;

      const handleSourceSnapshot = (source, snapshot) => {
        eventSnapshotsBySource.set(source, new Map(
          snapshot.docs.map((eventDocument) => [eventDocument.id, eventDocument]),
        ));
        if (!additionalEventSnapshotsBySource.has(source)) {
          eventCursorsBySource.set(source, snapshot.docs.at(-1) || null);
          if (snapshot.size === EVENT_PAGE_SIZE) {
            eventSourcesHaveMore.add(source);
          } else {
            eventSourcesHaveMore.delete(source);
          }
        }
        eventSourcesSettled.add(source);
        eventSourceFailures.delete(source);
        refreshEvents();
      };
      const logSourceFailure = (source, phase, error) => {
        console.error(`[Event Organizer All Events] ${phase} query failed for ${source}:`, {
          code: error?.code || "unknown",
          message: error?.message || String(error),
        }, error);
      };
      const handleSourceFailure = (source, error, isFallback = false) => {
        logSourceFailure(source, isFallback ? "Fallback" : "Primary", error);
        if (source === "all-events" && !isFallback &&
          !eventFallbackSources.has(source)) {
          eventFallbackSources.add(source);
          try {
            const fallbackQuery = collection(db, "events");
            activeEventQueryBases = activeEventQueryBases.map(
              ([querySource, baseQuery]) => querySource === source
                ? [source, fallbackQuery]
                : [querySource, baseQuery],
            );
            console.warn(
              "[Event Organizer All Events] Retrying the all-events source without orderBy(documentId()).",
            );
            const unsubscribe = onSnapshot(
              query(fallbackQuery, limit(EVENT_PAGE_SIZE)),
              (snapshot) => handleSourceSnapshot(source, snapshot),
              (fallbackError) => handleSourceFailure(source, fallbackError, true),
            );
            unsubscribeEvents.push(unsubscribe);
            return;
          } catch (fallbackError) {
            logSourceFailure(source, "Fallback subscription", fallbackError);
          }
        }
        eventSourcesSettled.add(source);
        eventSourceFailures.add(source);
        refreshEvents();
      };

      if (rtdb) {
        const unsubscribeDrafts = onValue(
          ref(rtdb, `drafts/${user.uid}`),
          (snapshot) => {
            realtimeDraftsById.clear();
            const draftRecords = snapshot.val() || {};
            Object.entries(draftRecords).forEach(([id, draft]) => {
              if (
                !draft ||
                String(draft.status || "").trim().toLowerCase() !== "draft" ||
                typeof draft.name !== "string" ||
                (draft.organizerUid && draft.organizerUid !== user.uid)
              ) {
                return;
              }
              const eventDate = draft.dateISO || draft.date ||
                (draft.startAt ? String(draft.startAt).substring(0, 10) : "");
              realtimeDraftsById.set(id, {
                ...draft,
                id,
                eventId: id,
                organizerUid: user.uid,
                organizerId: draft.organizerId || user.uid,
                title: draft.eventName || draft.name,
                dateISO: eventDate,
                status: "draft",
              });
            });
            realtimeDraftsLoaded = true;
            refreshEvents();
          },
          (error) => {
            console.warn("Unable to load current organizer drafts:", {
              code: error?.code || "unknown",
            });
            realtimeDraftsLoaded = true;
            refreshEvents();
          },
        );
        unsubscribeEvents.push(unsubscribeDrafts);
      }

      eventQueries.forEach(([source, eventsQuery]) => {
        const isFallback = eventFallbackSources.has(source);
        try {
          const unsubscribe = onSnapshot(
            query(eventsQuery, limit(EVENT_PAGE_SIZE)),
            (snapshot) => handleSourceSnapshot(source, snapshot),
            (error) => handleSourceFailure(source, error, isFallback),
          );
          unsubscribeEvents.push(unsubscribe);
        } catch (error) {
          handleSourceFailure(source, error, isFallback);
        }
      });

      const accountQuerySpecs = new Map();
      const addAccountQueryGroup = (field, values) => {
        const queryValues = [...new Set(
          values.map((value) => String(value ?? "").trim()).filter(Boolean),
        )].sort();
        for (let offset = 0; offset < queryValues.length; offset += 30) {
          const valueChunk = queryValues.slice(offset, offset + 30);
          const operator = valueChunk.length === 1 ? "==" : "in";
          const key = `${field}\u0000${operator}\u0000${valueChunk.join("\u0000")}`;
          if (!accountQuerySpecs.has(key)) {
            accountQuerySpecs.set(key, {
              field,
              operator,
              values: valueChunk,
            });
          }
        }
      };
      const myEventsOwnerFields = ["organizerUid", "organizerId", "createdBy"];
      myEventsOwnerFields.forEach((field) =>
        addAccountQueryGroup(field, [user.uid]),
      );

      const ownerFields = [
        ...myEventsOwnerFields,
        "createdByUid",
        "authorId",
        "uid",
        "userId",
        "submittedBy",
        "submittedByUid",
        "creatorUid",
        "creatorId",
        "createdByUserId",
        "userUid",
        "ownerId",
        "ownerUid",
      ];
      const ownerIdentifiers = new Set([
        ...currentOrganizerIdentity.ownerIds,
        ...currentOrganizerIdentity.ownerEmails,
      ]);
      ownerFields.forEach((field) => {
        const queryValues = myEventsOwnerFields.includes(field)
          ? [...ownerIdentifiers].filter((value) => value !== user.uid)
          : [...ownerIdentifiers];
        addAccountQueryGroup(field, queryValues);
      });

      const emailFields = [
        "organizerEmail",
        "createdByEmail",
        "submittedByEmail",
        "creatorEmail",
        "ownerEmail",
        "email",
      ];
      emailFields.forEach((field) => {
        addAccountQueryGroup(
          field,
          [...currentOrganizerIdentity.ownerEmails],
        );
      });

      const organizationFields = [
        "organizationId",
        "orgId",
        "accountId",
        "organizationCode",
        "orgCode",
        "accountCode",
        "accountNumber",
        "organization",
        "organizationName",
        "organizerOrganization",
      ];
      organizationFields.forEach((field) => {
        addAccountQueryGroup(
          field,
          [...currentOrganizerIdentity.organizationValues],
        );
      });
      accountEventSourcesExpected = accountQuerySpecs.size;
      accountQueriesConfigured = true;

      accountQuerySpecs.forEach(({ field, operator, values }, source) => {
        try {
          const queryValue = operator === "in" ? values : values[0];
          const accountQuery = query(
            eventsRef,
            where(field, operator, queryValue),
          );
          const unsubscribe = onSnapshot(
            accountQuery,
            (snapshot) => {
              accountEventSourcesSettled.add(source);
              accountEventSnapshotsBySource.set(source, new Map(
                snapshot.docs.map((eventDocument) => [
                  eventDocument.id,
                  eventDocument,
                ]),
              ));
              refreshEvents();
            },
            (error) => {
              accountEventSourcesSettled.add(source);
              console.warn(
                `[Event Organizer All Events] Account event query failed for ${field}:`,
                {
                  code: error?.code || "unknown",
                  message: error?.message || String(error),
                  values,
                },
                error,
              );
              refreshEvents();
            },
          );
          unsubscribeEvents.push(unsubscribe);
        } catch (error) {
          accountEventSourcesSettled.add(source);
          console.warn(
            `[Event Organizer All Events] Could not create account event query for ${field}:`,
            {
              code: error?.code || "unknown",
              message: error?.message || String(error),
              values,
            },
            error,
          );
        }
      });
      refreshEvents();
    })).catch((error) => {
      console.error("Could not restore organizer authentication state:", error);
      isLoading = false;
      loadError = "Could not verify your session. Please refresh and try again.";
      render();
      signalPageReady();
    });
  }

  window.setInterval(() => {
    if (!isLoading) render();
  }, 60000);
})();
