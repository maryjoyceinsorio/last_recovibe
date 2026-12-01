import { auth, db, rtdb, isFirebaseConfigured, isRtdbConfigured } from "./firebaseConfig.js";
import {
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collectionGroup,
  doc,
  getDocs,
  getDoc,
  onSnapshot as onFirestoreSnapshot,
  query as firestoreQuery,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  ref,
  onValue,
  off,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import {
  getSharedAttendanceQrPayload,
  renderAttendanceQr,
} from "./attendanceQr.js";
import {
  mergeRegistrationMapsByUid,
  mergeUserRegistrationMaps,
} from "./eventRegistrationData.js";
import {
  clearCachedStudentProfile,
  loadStudentProfile,
  renderStudentSidebar,
} from "./studentIdentity.js";
import { getDocCached } from "../firestoreReadCache.js";

/* ---------------------------------------------------------
   COMMON SIDEBAR & USER PROFILE INITIALIZATION
--------------------------------------------------------- */
function initCommon() {
  const sidebar = document.getElementById("sidebar");
  const todayDate = document.getElementById("todayDate");

  if (todayDate) {
    todayDate.textContent = new Date().toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }

  try {
    localStorage.removeItem("sidebarCollapsed");
  } catch {}
  if (sidebar) {
    sidebar.classList.remove("is-collapsed");
    requestAnimationFrame(() => sidebar.classList.add("is-ready"));
  }
}

/* ---------------------------------------------------------
   STATE & DATA MAPS
--------------------------------------------------------- */
let currentUid = null;
let serverTimeOffset = 0;
let permanentQrToken = "";
let qrModalLoading = false;
let qrRefreshInProgress = false;
let qrModalEventId = "";
let qrModalEventTitle = "";
let authResolved = false;
let profileResolved = false;
let participationLoading = true;
let firestoreEventsLoaded = false;
let publicEventsLoaded = false;
let pageLoadSignaled = false;
let participationRetryInProgress = false;
const pendingInitialRegistrationSnapshots = new Set();
const loggedUnmatchedRegistrationIds = new Set();

const studentProfile = {
  firstName: "",
  middleName: "",
  lastName: "",
  fullName: "",
  studentNo: "",
  organization: "",
  department: "",
  departmentCode: "",
};

const rawEventsMap = new Map(); // id -> normalized event
const userRegistrationsMap = new Map(); // id -> { status, at }
const rtdbRegistrationsMap = new Map();
const firestoreRegistrationsMap = new Map();
const attendanceMap = new Map(); // id -> { scannedAt, scannedBy, walkIn }
const attendanceSourceRecords = new Map();
const firestoreAttendanceRecords = new Map();
const attendanceListeners = new Map(); // id -> unsub
let firestoreAttendanceUid = "";
let firestoreAttendancePromise = null;

const filterState = {
  search: "",
  status: "participating", // "participating" (default), "completed", "absent", "rescheduled", "cancelled"
  from: "", // YYYY-MM-DD
  to: "",   // YYYY-MM-DD
  quickPreset: "all",
};

const datePickerState = {
  viewYear: 0,
  viewMonth: 0,
  pendingStart: null,
  pendingEnd: null,
  pendingPreset: "all",
  hoverDate: "",
  previousBodyOverflow: null,
  previousBodyPosition: null,
  previousBodyTop: null,
  previousBodyWidth: null,
  previousScrollY: null,
  panelParent: null,
  panelNextSibling: null,
};

const publicEventListeners = new Map();
const pendingPublicEventLoads = new Set();
let firestoreEventsUnsubscribe = null;
let firestoreRegistrationGeneration = 0;
let rtdbRegistrationsUnsubscribe = null;
let serverTimeOffsetUnsubscribe = null;
let authUnsubscribe = null;
let statusRefreshInterval = null;
let firestoreParticipationError = false;
let firestoreParticipationErrorMessage = "";

/* ---------------------------------------------------------
   TIME & DATE UTILITIES (Philippine Time Asia/Manila)
--------------------------------------------------------- */
function getNow() {
  return Date.now() + (serverTimeOffset || 0);
}

function toPhDateStr(timestamp) {
  const d = new Date(timestamp);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });
}

function dateValueToMillis(value, timeValue = "", useEndOfDay = false) {
  if (value == null || value === "") return 0;
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value?.toMillis === "function") return value.toMillis();
  if (typeof value?.toDate === "function") return value.toDate().getTime();
  if (Number.isFinite(value?.seconds)) return value.seconds * 1000;
  if (Number.isFinite(value?._seconds)) return value._seconds * 1000;

  const text = String(value).trim();
  const dateMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const localDateTimeMatch = text.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/,
  );
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
  if (localDateTimeMatch) {
    const [, year, month, day, hour, minute, second = "0"] = localDateTimeMatch;
    return Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour) - 8,
      Number(minute),
      Number(second),
    );
  }
  if (!dateMatch && hasTimezone) {
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (!dateMatch) {
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const [, year, month, day] = dateMatch;
  let hour = useEndOfDay ? 23 : 0;
  let minute = useEndOfDay ? 59 : 0;
  let second = useEndOfDay ? 59 : 0;
  let millisecond = useEndOfDay ? 999 : 0;
  const timeMatch = String(timeValue || "").trim().match(
    /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(AM|PM)?$/i,
  );
  if (timeMatch) {
    hour = Number(timeMatch[1]);
    minute = Number(timeMatch[2] || 0);
    second = Number(timeMatch[3] || 0);
    const meridiem = String(timeMatch[4] || "").toUpperCase();
    if (meridiem === "PM" && hour < 12) hour += 12;
    if (meridiem === "AM" && hour === 12) hour = 0;
    millisecond = 0;
  }
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    hour - 8,
    minute,
    second,
    millisecond,
  );
}

function formatPhDatePretty(isoStr) {
  if (!isoStr) return "";
  const [y, m, d] = isoStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatTimeShort(ms) {
  if (!ms) return "";
  const d = new Date(dateValueToMillis(ms));
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleTimeString("en-US", {
    timeZone: "Asia/Manila",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function escapeHTML(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch],
  );
}

function announce(msg) {
  const announcer = document.getElementById("filterLiveAnnouncer");
  if (announcer) announcer.textContent = msg;
}

/* ---------------------------------------------------------
   USER PROFILE HYDRATION
--------------------------------------------------------- */
function applyStudentProfile(profile, authUser = null) {
  const storedFirstName = String(profile.firstName || "").trim();
  const storedFullName = String(profile.fullName || profile.name || "").trim();
  const nameFromProfile = [
    storedFirstName,
    profile.middleName,
    profile.lastName,
  ]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
  const displayName =
    storedFullName ||
    nameFromProfile ||
    String(authUser?.displayName || "").trim();
  const firstName =
    storedFirstName || displayName.split(/\s+/).filter(Boolean)[0] || "";

  studentProfile.firstName = firstName;
  studentProfile.middleName = String(profile.middleName || "").trim();
  studentProfile.lastName = String(profile.lastName || "").trim();
  studentProfile.fullName = displayName;
  studentProfile.studentNo = String(
    profile.studentNumber ||
    profile.studentId ||
    profile.username ||
    "",
  ).trim();
  studentProfile.organization = String(
    profile.organization ||
    profile.courseOrganization ||
    profile.courseOrg ||
    profile.organizationCode ||
    profile.organizationName ||
    "",
  ).trim();
  studentProfile.courseOrganization = String(
    profile.courseOrganization || profile.courseOrg || studentProfile.organization,
  ).trim();
  studentProfile.courseOrg = String(profile.courseOrg || studentProfile.organization).trim();
  studentProfile.department = String(profile.department || profile.departmentCode || "").trim();
  studentProfile.departmentCode = String(profile.departmentCode || profile.department || "").trim();

  renderStudentSidebar(profile);
}

async function hydrateUserProfile(authUser) {
  const profile = await loadStudentProfile(authUser);
  if (auth?.currentUser?.uid !== authUser.uid) return;
  applyStudentProfile(profile, authUser);
  profileResolved = true;
}

/* ---------------------------------------------------------
   URL QUERY PARAMS & DEFAULT RANGE ("This month")
--------------------------------------------------------- */
function setDefaultDateRange() {
  filterState.from = "";
  filterState.to = "";
  filterState.quickPreset = "all";
}

function readUrlParams() {
  const params = new URLSearchParams(window.location.search);
  const fromParam = params.get("from");
  const toParam = params.get("to");
  const statusParam = params.get("status");

  if (fromParam && toParam && /^\d{4}-\d{2}-\d{2}$/.test(fromParam) && /^\d{4}-\d{2}-\d{2}$/.test(toParam)) {
    filterState.from = fromParam;
    filterState.to = toParam;
    filterState.quickPreset = "";
  } else {
    setDefaultDateRange();
  }

  if (statusParam && ["participating", "completed", "absent", "rescheduled", "cancelled", "attended", "registered", "all"].includes(statusParam)) {
    if (statusParam === "attended") filterState.status = "completed";
    else if (statusParam === "registered") filterState.status = "participating";
    else filterState.status = statusParam;
  } else {
    filterState.status = "participating";
  }
}

function syncUrlParams() {
  const url = new URL(window.location.href);
  if (filterState.from && filterState.to) {
    url.searchParams.set("from", filterState.from);
    url.searchParams.set("to", filterState.to);
  } else {
    url.searchParams.delete("from");
    url.searchParams.delete("to");
  }

  if (filterState.status && filterState.status !== "participating") {
    url.searchParams.set("status", filterState.status);
  } else {
    url.searchParams.delete("status");
  }

  window.history.replaceState({}, "", url.toString());
}

/* ---------------------------------------------------------
   DATA NORMALIZATION & STATUS RESOLUTION
--------------------------------------------------------- */
function normalizeEventData(id, raw) {
  const rawDate =
    raw.eventDate ||
    raw.dateISO ||
    raw.start_date ||
    raw.startDate ||
    raw.date ||
    raw.dateStart ||
    raw.schedule?.date ||
    raw.schedule?.startDate ||
    "";
  const rawDateText = String(rawDate || "");
  const rawDateMillis = Date.parse(rawDateText);
  const rawDateIsTimestamp =
    rawDate instanceof Date ||
    typeof rawDate?.toDate === "function" ||
    typeof rawDate?.toMillis === "function" ||
    Number.isFinite(rawDate?.seconds) ||
    Number.isFinite(rawDate?._seconds);
  const dateISO = rawDateIsTimestamp
    ? toPhDateStr(dateValueToMillis(rawDate))
    : /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawDateText) && Number.isFinite(rawDateMillis)
      ? toPhDateStr(rawDateMillis)
      : rawDateText.slice(0, 10);
  const timeStr =
    raw.time ||
    [raw.timeStart || raw.startTime, raw.timeEnd || raw.endTime]
      .filter(Boolean)
      .join(" - ") ||
    "08:00 AM";
  const startTime = raw.timeStart || raw.startTime || String(timeStr).split(/\s+-\s+/)[0];
  const endTime = raw.timeEnd || raw.endTime || String(timeStr).split(/\s+-\s+/)[1] || "";
  const startValue =
    raw.startAt ||
    raw.start_at ||
    raw.startDateTime ||
    raw.start_date_time ||
    raw.schedule?.startAt ||
    raw.schedule?.startDateTime ||
    (/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawDateText) ? rawDateText : dateISO);
  const startAt = dateValueToMillis(startValue, startTime);
  const rawEndDate =
    raw.endDate ||
    raw.end_date ||
    raw.dateEnd ||
    raw.date_end ||
    raw.schedule?.endDate ||
    raw.schedule?.end_date;
  const rawEndDateIsTimestamp =
    rawEndDate instanceof Date ||
    typeof rawEndDate?.toDate === "function" ||
    typeof rawEndDate?.toMillis === "function" ||
    Number.isFinite(rawEndDate?.seconds) ||
    Number.isFinite(rawEndDate?._seconds);
  const endDateValue = rawEndDateIsTimestamp
    ? toPhDateStr(dateValueToMillis(rawEndDate))
    : rawEndDate || dateISO;
  const explicitEndValue =
    raw.endAt ||
    raw.end_at ||
    raw.endDateTime ||
    raw.end_date_time ||
    raw.schedule?.endAt ||
    raw.schedule?.endDateTime;
  let endAt = explicitEndValue
    ? dateValueToMillis(explicitEndValue, endTime, !endTime)
    : endDateValue
      ? dateValueToMillis(endDateValue, endTime, !endTime)
      : 0;
  if (!endAt && startAt) {
    endAt = endTime
      ? dateValueToMillis(toPhDateStr(startAt), endTime)
      : startAt + 2 * 3600 * 1000;
    if (endAt <= startAt && endTime) endAt += 24 * 3600 * 1000;
  }

  const capacityValues = [
    raw.maxCapacity,
    raw.max_capacity,
    raw.capacity,
    raw.maxSlots,
    raw.max_slots,
    raw.slots,
  ];
  const validCapacity = (value) =>
    value !== undefined &&
    value !== null &&
    value !== "" &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0;
  const capacityValue =
    capacityValues.find((value) => validCapacity(value) && Number(value) > 0) ??
    capacityValues.find(validCapacity);
  const capacity = capacityValue === undefined || Number(capacityValue) <= 0
    ? null
    : Number(capacityValue);
  const capacityMode = capacity === null
    ? raw.capacityMode || "N/A"
    : raw.capacityMode && raw.capacityMode !== "N/A"
      ? raw.capacityMode
      : "Limited";
  const registeredValues = [
    raw.registeredCount,
    raw.registered_count,
    raw.participantsCount,
    raw.participants_count,
    raw.attendeesCount,
    raw.attendees_count,
  ].filter((value) =>
    value !== undefined &&
    value !== null &&
    value !== "" &&
    Number.isFinite(Number(value)) &&
    Number(value) >= 0,
  ).map(Number);
  const attendeeCount = Array.isArray(raw.attendees)
    ? raw.attendees.length
    : raw.attendees && typeof raw.attendees === "object"
      ? Object.keys(raw.attendees).length
      : 0;
  const registeredCount = Math.max(0, attendeeCount, ...registeredValues);
  const expectedValue = Number(raw.expectedParticipants ?? raw.expected_participants);
  const expectedParticipants = Math.max(
    registeredCount,
    Number.isFinite(expectedValue) && expectedValue >= 0 ? expectedValue : 0,
  );
  const registrationStart =
    raw.registrationStart ??
    raw.registration_start ??
    raw.registrationStartDate ??
    raw.registration_start_date ??
    "";
  const registrationStartTime =
    raw.registrationStartTime ?? raw.registration_start_time ?? "";
  let registrationStartAt = NaN;
  try {
    const explicitStartAt =
      raw.registrationStartAt != null && raw.registrationStartAt !== ""
        ? Number(raw.registrationStartAt)
        : NaN;
    const registrationDate =
      raw.registrationStart ?? raw.registration_start ??
      raw.registrationStartDate ?? raw.registration_start_date;
    if (Number.isFinite(explicitStartAt)) {
      registrationStartAt = explicitStartAt;
    } else if (raw.registrationStartAt != null && raw.registrationStartAt !== "") {
      registrationStartAt = NaN;
    } else if (
      registrationDate != null && registrationDate !== "" ||
      registrationStartTime != null && registrationStartTime !== ""
    ) {
      if (registrationDate instanceof Date) {
        registrationStartAt = registrationDate.getTime();
      } else if (typeof registrationDate?.toDate === "function") {
        registrationStartAt = registrationDate.toDate().getTime();
      } else if (typeof registrationDate?.toMillis === "function") {
        registrationStartAt = registrationDate.toMillis();
      } else if (Number.isFinite(registrationDate?.seconds)) {
        registrationStartAt = registrationDate.seconds * 1000;
      } else {
        let registrationText = String(registrationDate).trim();
        const timeText = String(registrationStartTime || "").trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(registrationText)) {
          if (timeText) {
            const timeMatch = timeText.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
            if (timeMatch) {
              let hours = Number(timeMatch[1]);
              if (timeMatch[3]?.toUpperCase() === "PM" && hours < 12) hours += 12;
              if (timeMatch[3]?.toUpperCase() === "AM" && hours === 12) hours = 0;
              registrationText += `T${String(hours).padStart(2, "0")}:${String(Number(timeMatch[2] || 0)).padStart(2, "0")}:00+08:00`;
            } else {
              registrationText += `T${timeText}+08:00`;
            }
          } else {
            registrationText += "T00:00:00+08:00";
          }
        } else if (
          /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(registrationText)
        ) {
          registrationText = `${registrationText.replace(" ", "T")}+08:00`;
        }
        registrationStartAt = Date.parse(registrationText);
      }
    } else {
      registrationStartAt = startAt;
    }
  } catch (error) {
    console.warn("[My Participation] Could not parse registration start:", error);
  }

  return {
    ...raw,
    id: String(id),
    name: raw.name || raw.title || raw.eventName || "Untitled Event",
    title: raw.name || raw.title || raw.eventName || "Untitled Event",
    location: raw.venue || raw.location || raw.venueOther || "PUP Biñan Campus",
    room: raw.room || "",
    category: raw.category || "Academic & Learning",
    source: raw.source || "PUP Official",
    startAt,
    endAt,
    capacity,
    maxCapacity: capacity,
    capacityMode,
    registeredCount,
    expectedParticipants,
    registrationStart,
    registrationStartDate:
      raw.registrationStartDate ?? raw.registration_start_date ?? "",
    registrationStartTime,
    registrationStartAt,
    status: raw.status || "published",
    description: raw.description || "",
    organizerUid: raw.organizerUid || "",
    organizerName: raw.organizerName || raw.orgName || raw.org || raw.organizer || "Event Organizer",
    tag: raw.tag || "",
  };
}

function getRegistrationStatus(registration = {}) {
  return String(registration.status || registration.registrationStatus || "registered")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function normalizeUserIdentifier(value) {
  return String(value ?? "").normalize("NFKC").trim().toLowerCase();
}

function normalizeStudentIdentifier(value) {
  return normalizeUserIdentifier(value).replace(/[^a-z0-9]/g, "");
}

function registrationMatchesCurrentUser(registration, uid = currentUid) {
  const recordIdentifiers = [
    registration?.uid,
    registration?.userId,
    registration?.userID,
    registration?.user_id,
    registration?.studentId,
    registration?.studentID,
    registration?.student_id,
    registration?.studentNumber,
    registration?.student_number,
    registration?.studentNo,
    registration?.username,
    registration?.email,
  ]
    .filter((value) => value != null && String(value).trim())
    .flatMap((value) => [
      normalizeUserIdentifier(value),
      normalizeStudentIdentifier(value),
    ]);
  if (!recordIdentifiers.length) return true;

  const currentIdentifiers = [
    uid,
    studentProfile.studentNo,
    auth?.currentUser?.email,
  ]
    .filter(Boolean)
    .flatMap((value) => [
      normalizeUserIdentifier(value),
      normalizeStudentIdentifier(value),
    ]);
  return recordIdentifiers.some((identifier) =>
    currentIdentifiers.includes(identifier),
  );
}

function normalizeEventId(value) {
  return String(value ?? "").trim();
}

function isActiveRegistration(registration) {
  return ["registered", "active", "confirmed"].includes(
    getRegistrationStatus(registration),
  );
}

function getParticipationStatus(registration, event, now) {
  const eventId = String(event?.id || registration?.eventId || "unknown");
  const eventStatus = String(event?.status || event?.approvalStatus || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  const registrationStatus = getRegistrationStatus(registration);
  const attendance = attendanceMap.get(eventId) || {};
  const attended =
    Boolean(
      attendance.scannedAt ||
      attendance.checkedInAt ||
      attendance.checkInAt ||
      attendance.attended,
    ) ||
    Boolean(
      registration.scannedAt ||
      registration.checkedInAt ||
      registration.checkInAt ||
      registration.attended ||
      ["attended", "completed", "checkedin"].includes(registrationStatus),
    );
  let status;
  if (
    ["cancelled", "canceled"].includes(eventStatus) ||
    ["cancelled", "canceled"].includes(registrationStatus)
  ) {
    status = "cancelled";
  } else if (
    ["completed", "complete", "ended", "finished"].includes(eventStatus) ||
    (Number(event?.endAt) > 0 && Number(event.endAt) <= now)
  ) {
    status = attended ? "completed" : "absent";
  } else {
    status = "upcoming";
  }

  return status;
}

function isEventHappeningNow(event, now = getNow()) {
  return Number(event?.startAt) > 0 &&
    Number(event.startAt) <= now &&
    Number(event?.endAt) > now;
}

function refreshUserRegistrations() {
  userRegistrationsMap.clear();
  const mergedRegistrations = mergeUserRegistrationMaps(
    firestoreRegistrationsMap,
    rtdbRegistrationsMap,
  );
  for (const [eventId, registration] of mergedRegistrations) {
    userRegistrationsMap.set(eventId, registration);
  }
  syncPublicEventListeners();
  syncAttendanceListeners();
  reportUnmatchedRegistrations();
  updateParticipationLoadingState();
  render();
}

function stopFirestoreRegistrationListeners() {
  if (firestoreEventsUnsubscribe) {
    firestoreEventsUnsubscribe();
    firestoreEventsUnsubscribe = null;
  }
  firestoreRegistrationGeneration += 1;
  firestoreRegistrationsMap.clear();
  pendingInitialRegistrationSnapshots.clear();
  firestoreEventsLoaded = false;
}

function updateParticipationLoadingState() {
  participationLoading =
    !authResolved ||
    !profileResolved ||
    (!firestoreEventsLoaded && Boolean(db && isFirebaseConfigured)) ||
    pendingInitialRegistrationSnapshots.size > 0;
}

function maybeFinishInitialLoad() {
  updateParticipationLoadingState();
  render();
  if (!participationLoading) participationRetryInProgress = false;
  if (!participationLoading && !pageLoadSignaled) {
    pageLoadSignaled = true;
    window.dispatchEvent(new Event("page-data-ready"));
  }
}

function reportUnmatchedRegistrations() {
  if (!firestoreEventsLoaded || !publicEventsLoaded || pendingInitialRegistrationSnapshots.size) return;
  for (const [eventId, registration] of userRegistrationsMap) {
    if (rawEventsMap.has(eventId) || loggedUnmatchedRegistrationIds.has(eventId)) continue;
    loggedUnmatchedRegistrationIds.add(eventId);
    console.warn(
      `[My Participation] Registration could not be joined to an event document: ${eventId}`,
      registration,
    );
  }
}

function listenForFirestoreRegistrations(uid) {
  stopFirestoreRegistrationListeners();
  if (!db || !isFirebaseConfigured || !uid) {
    firestoreEventsLoaded = true;
    updateParticipationLoadingState();
    maybeFinishInitialLoad();
    return;
  }

  const generation = firestoreRegistrationGeneration;
  firestoreEventsUnsubscribe = onFirestoreSnapshot(
    firestoreQuery(
      collectionGroup(db, "registrations"),
      where("uid", "==", uid),
    ),
    async (snapshot) => {
      if (generation !== firestoreRegistrationGeneration) return;
      firestoreParticipationError = false;
      firestoreParticipationErrorMessage = "";
      firestoreRegistrationsMap.clear();
      const eventSnapshots = [];
      pendingInitialRegistrationSnapshots.clear();
      snapshot.forEach((eventSnapshot) => {
        const registration = eventSnapshot.data();
        if (!registrationMatchesCurrentUser(registration, uid)) return;
        const parentEventRef = eventSnapshot.ref.parent.parent;
        const eventCollectionId = parentEventRef?.parent?.id;
        const eventId = normalizeEventId(
          eventCollectionId === "events"
            ? parentEventRef.id
            : registration.eventId || registration.eventID || eventSnapshot.id,
        );
        if (!eventId) {
          console.warn(
            `[My Participation] Could not resolve parent event for registration ${eventSnapshot.ref.path}.`,
          );
          return;
        }
        firestoreRegistrationsMap.set(eventId, {
          ...registration,
          eventId,
          uid: registration.uid || uid,
          status: registration.status || registration.registrationStatus || "registered",
          at: registration.registeredAt || registration.at || 0,
        });
        if (!rawEventsMap.has(eventId)) {
          pendingInitialRegistrationSnapshots.add(eventId);
          eventSnapshots.push({
            eventId,
            eventRef: eventCollectionId === "events"
              ? parentEventRef
              : doc(db, "events", eventId),
          });
        }
      });

      firestoreEventsLoaded = true;
      updateParticipationLoadingState();
      refreshUserRegistrations();

      const eventReadResults = await Promise.allSettled(
        eventSnapshots.map(async ({ eventId, eventRef }) => {
          const eventSnapshot = await getDocCached(getDoc, eventRef, uid);
          if (!eventSnapshot.exists()) {
            throw new Error(`Event document ${eventId} no longer exists.`);
          }
          rawEventsMap.set(
            eventId,
            normalizeEventData(eventId, eventSnapshot.data()),
          );
          pendingInitialRegistrationSnapshots.delete(eventId);
        }),
      );
      if (generation !== firestoreRegistrationGeneration) return;
      eventReadResults.forEach((result, index) => {
        if (result.status === "rejected") {
          const { eventId } = eventSnapshots[index];
          pendingInitialRegistrationSnapshots.delete(eventId);
          if (result.reason?.code === "permission-denied") {
            console.info(
              `[My Participation] Skipping event ${eventId}; student event-read rules exclude it.`,
            );
          } else {
            firestoreParticipationError = true;
            firestoreParticipationErrorMessage =
              "Could not load one or more events linked to your registrations. Retry the request.";
            console.error(
              `Could not load event ${eventId} for the student's registration:`,
              result.reason,
            );
          }
        }
      });
      updateParticipationLoadingState();
      refreshUserRegistrations();
      maybeFinishInitialLoad();
    },
    (error) => {
      console.error("Could not load the student's Firestore registrations:", error);
      firestoreParticipationError = true;
      firestoreParticipationErrorMessage =
        error?.code === "permission-denied"
          ? "Firestore denied access to your registration records. Ask an administrator to deploy the student registration rules."
          : "Could not load your registrations. Check your connection and retry.";
      firestoreEventsLoaded = true;
      pendingInitialRegistrationSnapshots.clear();
      updateParticipationLoadingState();
      render();
      maybeFinishInitialLoad();
    },
  );
}

function syncPublicEventListeners() {
  if (!isRtdbConfigured || !rtdb) {
    publicEventsLoaded = true;
    return;
  }

  const registeredEventIds = new Set(userRegistrationsMap.keys());
  publicEventListeners.forEach((unsubscribe, eventId) => {
    if (registeredEventIds.has(eventId)) return;
    unsubscribe();
    publicEventListeners.delete(eventId);
    pendingPublicEventLoads.delete(eventId);
  });

  registeredEventIds.forEach((eventId) => {
    if (publicEventListeners.has(eventId)) return;
    pendingPublicEventLoads.add(eventId);
    const eventRef = ref(rtdb, `publicEvents/${eventId}`);
    const unsubscribe = onValue(
      eventRef,
      (snapshot) => {
        if (snapshot.exists()) {
          try {
            const event = normalizeEventData(eventId, snapshot.val());
            rawEventsMap.set(event.id, event);
          } catch (error) {
            console.warn(`[My Participation] Skipping invalid public event ${eventId}:`, error);
          }
        }
        pendingPublicEventLoads.delete(eventId);
        publicEventsLoaded = pendingPublicEventLoads.size === 0;
        reportUnmatchedRegistrations();
        maybeFinishInitialLoad();
      },
      (error) => {
        console.error(`Could not load public event ${eventId} for participation:`, error);
        pendingPublicEventLoads.delete(eventId);
        publicEventsLoaded = pendingPublicEventLoads.size === 0;
        reportUnmatchedRegistrations();
        maybeFinishInitialLoad();
      },
    );
    publicEventListeners.set(eventId, unsubscribe);
  });

  publicEventsLoaded = pendingPublicEventLoads.size === 0;
}

/* ---------------------------------------------------------
   ATTENDANCE REAL-TIME LISTENERS
--------------------------------------------------------- */
function updateAttendanceFromSources(eventId, sourceRecords) {
  if (attendanceSourceRecords.get(eventId) !== sourceRecords) return;
  const merged = mergeRegistrationMapsByUid(
    ...["firestore", "legacy", "event", "eventAttendance"].map((source) =>
      sourceRecords[source] ? { [currentUid]: sourceRecords[source] } : {},
    ),
  )[currentUid];
  if (merged) attendanceMap.set(eventId, merged);
  else attendanceMap.delete(eventId);
  render();
}

function loadFirestoreAttendanceRecords(uid) {
  if (!db || !isFirebaseConfigured || !uid || firestoreAttendanceUid === uid) return;
  if (firestoreAttendancePromise) return;

  firestoreAttendanceUid = uid;
  const request = getDocs(firestoreQuery(
    collectionGroup(db, "attendance"),
    where("uid", "==", uid),
  ))
    .then((snapshot) => {
      if (currentUid !== uid) return;
      firestoreAttendanceRecords.clear();
      snapshot.forEach((attendanceDocument) => {
        const eventId = attendanceDocument.ref.parent.parent?.id;
        if (!eventId) return;
        firestoreAttendanceRecords.set(eventId, {
          ...attendanceDocument.data(),
          uid: attendanceDocument.data().uid || attendanceDocument.id,
        });
      });
      attendanceSourceRecords.forEach((sourceRecords, eventId) => {
        sourceRecords.firestore = firestoreAttendanceRecords.get(eventId) || null;
        updateAttendanceFromSources(eventId, sourceRecords);
      });
    })
    .catch((error) => console.warn("[My Participation] Firestore attendance lookup failed:", {
      code: error?.code || "unknown",
    }))
    .finally(() => {
      if (firestoreAttendancePromise === request) firestoreAttendancePromise = null;
    });
  firestoreAttendancePromise = request;
}

function syncAttendanceListeners() {
  if (!currentUid || (
    (!isRtdbConfigured || !rtdb) &&
    (!isFirebaseConfigured || !db)
  )) return;

  const currentEventIds = new Set(userRegistrationsMap.keys());
  if (currentEventIds.size) loadFirestoreAttendanceRecords(currentUid);

  // Subscribe to newly registered events
  currentEventIds.forEach((eventId) => {
    if (!attendanceListeners.has(eventId)) {
      const sourceRecords = {
        firestore: firestoreAttendanceRecords.get(eventId) || null,
        legacy: null,
        event: null,
        eventAttendance: null,
      };
      attendanceSourceRecords.set(eventId, sourceRecords);
      const attendanceRefs = isRtdbConfigured && rtdb
        ? [
          ref(rtdb, `attendance/${eventId}/${currentUid}`),
          ref(rtdb, `events/${eventId}/attendance/${currentUid}`),
          ref(rtdb, `eventAttendance/${eventId}/${currentUid}`),
        ]
        : [];
      const sourceNames = ["legacy", "event", "eventAttendance"];
      const unsubscribers = attendanceRefs.map((attRef, index) => {
        const unsubscribe = onValue(attRef, (snap) => {
          sourceRecords[sourceNames[index]] = snap.val();
          updateAttendanceFromSources(eventId, sourceRecords);
        }, (error) => {
          console.warn(`[My Participation] ${sourceNames[index]} attendance lookup failed:`, {
            eventId,
            code: error?.code || "unknown",
          });
        });
        return () => off(attRef, "value", unsubscribe);
      });
      updateAttendanceFromSources(eventId, sourceRecords);
      attendanceListeners.set(eventId, () => {
        unsubscribers.forEach((unsubscribe) => unsubscribe());
      });
    }
  });

  // Clean up unsubscribed
  attendanceListeners.forEach((unsub, eventId) => {
    if (!currentEventIds.has(eventId)) {
      unsub();
      attendanceListeners.delete(eventId);
      attendanceSourceRecords.delete(eventId);
      attendanceMap.delete(eventId);
    }
  });
}

function stopAttendanceListeners() {
  attendanceListeners.forEach((unsubscribe) => unsubscribe());
  attendanceListeners.clear();
  attendanceSourceRecords.clear();
  firestoreAttendanceRecords.clear();
  firestoreAttendanceUid = "";
  firestoreAttendancePromise = null;
  attendanceMap.clear();
}

/* ---------------------------------------------------------
   LOAD EVENTS & REGISTRATIONS
--------------------------------------------------------- */
function loadParticipationData() {
  try {
    const cachedEvents = JSON.parse(localStorage.getItem("recovibeEventsCache") || "[]");
    if (Array.isArray(cachedEvents)) {
      cachedEvents.forEach((event) => {
        const id = event?.id || event?.eventId;
        if (id) rawEventsMap.set(String(id), normalizeEventData(id, event));
      });
    }
  } catch (error) {
    console.warn("Cached event data read notice:", error);
  }

  // Offline fallback from window.RECOVIBE_EVENTS
  if (Array.isArray(window.RECOVIBE_EVENTS)) {
    window.RECOVIBE_EVENTS.forEach((raw) => {
      if (raw && raw.id) {
        rawEventsMap.set(String(raw.id), normalizeEventData(raw.id, raw));
      }
    });
  }

  refreshUserRegistrations();

  syncPublicEventListeners();
  publicEventsLoaded = !isRtdbConfigured || pendingPublicEventLoads.size === 0;
  reportUnmatchedRegistrations();
  maybeFinishInitialLoad();
}

function retryParticipationData() {
  if (participationRetryInProgress || !currentUid) return;
  participationRetryInProgress = true;
  pageLoadSignaled = false;
  firestoreParticipationError = false;
  firestoreParticipationErrorMessage = "";
  participationLoading = true;
  pendingInitialRegistrationSnapshots.clear();
  publicEventsLoaded = !isRtdbConfigured;
  publicEventListeners.forEach((unsubscribe) => unsubscribe());
  publicEventListeners.clear();
  pendingPublicEventLoads.clear();
  stopFirestoreRegistrationListeners();
  refreshUserRegistrations();
  listenForFirestoreRegistrations(currentUid);
  loadParticipationData();
  maybeFinishInitialLoad();
  render();
}

/* ---------------------------------------------------------
   SUMMARY METRICS & FILTERED RENDERING
--------------------------------------------------------- */
function render() {
  const listEl = document.getElementById("participationList");
  const countEl = document.getElementById("participationCount");
  if (!listEl) return;

  if (participationLoading) {
    if (countEl) countEl.textContent = "";
    listEl.innerHTML = `
      <div class="empty-participation" role="status">
        <p style="margin:0 0 6px; font-weight:600; color:var(--ink-700);">Loading participation...</p>
        <span style="font-size:12.5px; color:var(--ink-500);">Checking your account and registrations.</span>
      </div>`;
    return;
  }

  if (!currentUid) {
    if (countEl) countEl.textContent = "";
    listEl.innerHTML = `
      <div class="empty-participation" role="alert">
        <p style="margin:0 0 6px; font-weight:600; color:var(--ink-700);">Sign in to view your participation.</p>
        <a href="StudentLogin.html">Go to sign in</a>
      </div>`;
    return;
  }

  const participationRows = [...userRegistrationsMap.entries()]
    .map(([eventId, registration]) => {
      const event = rawEventsMap.get(eventId);
      if (!event) return null;
      return {
        event,
        registration,
        status: getParticipationStatus(registration, event, getNow()),
      };
    })
    .filter(Boolean);

  let completedCount = 0;
  let absentCount = 0;
  let upcomingCount = 0;
  for (const row of participationRows) {
    if (row.status === "completed") completedCount++;
    else if (row.status === "absent") absentCount++;
    else if (row.status === "upcoming") upcomingCount++;
  }
  const attendanceDenominator = completedCount + absentCount;
  const attendanceRate = attendanceDenominator
    ? `${Math.round((completedCount / attendanceDenominator) * 100)}%`
    : "—";

  const completedEl =
    document.getElementById("metricAttended") ||
    document.getElementById("metricCompleted");
  if (completedEl) completedEl.textContent = String(completedCount);
  const absentEl = document.getElementById("metricAbsent");
  const upcomingEl = document.getElementById("metricUpcoming");
  const rateEl = document.getElementById("metricRate");
  if (absentEl) absentEl.textContent = String(absentCount);
  if (upcomingEl) upcomingEl.textContent = String(upcomingCount);
  if (rateEl) rateEl.textContent = attendanceRate;

  const queryText = filterState.search.trim().toLowerCase();
  const visibleRows = participationRows.filter(({ event, status }) => {
    if (filterState.from && filterState.to) {
      const startDay = new Date(event.startAt).toLocaleDateString("en-CA");
      if (!startDay || startDay < filterState.from || startDay > filterState.to) return false;
    }

    if (filterState.status !== "all") {
      const expectedStatus =
        filterState.status === "participating" || filterState.status === "registered"
          ? "upcoming"
          : filterState.status === "attended"
            ? "completed"
            : filterState.status;
      if (expectedStatus === "completed") {
        if (status !== "completed" && status !== "absent") return false;
      } else if (expectedStatus === "rescheduled") {
        if (!String(event.status || "").toLowerCase().includes("resched")) return false;
      } else if (status !== expectedStatus) {
        return false;
      }
    }

    if (queryText) {
      const searchable = [
        event.title,
        event.organizerName,
        event.location,
        event.source,
        event.category,
        event.room,
      ]
        .join(" ")
        .toLowerCase();
      if (!searchable.includes(queryText)) return false;
    }
    return true;
  });
  if (["completed", "attended", "absent"].includes(filterState.status)) {
    visibleRows.sort((first, second) => {
      const firstStart = Number(first.event.startAt) || 0;
      const secondStart = Number(second.event.startAt) || 0;
      const firstEnd = Number(first.event.endAt) || firstStart;
      const secondEnd = Number(second.event.endAt) || secondStart;
      return secondEnd - firstEnd || secondStart - firstStart;
    });
  } else if (["participating", "registered"].includes(filterState.status)) {
    visibleRows.sort(
      (first, second) =>
        (Number(first.event.startAt) || 0) - (Number(second.event.startAt) || 0),
    );
  } else {
    visibleRows.sort(
      (first, second) =>
        (Number(second.event.startAt) || 0) - (Number(first.event.startAt) || 0),
    );
  }

  if (countEl) {
    countEl.textContent = `${visibleRows.length} event${visibleRows.length === 1 ? "" : "s"}`;
  }

  const showScheduleGroups =
    filterState.status === "participating" ||
    filterState.status === "registered";
  if (visibleRows.length === 0) {
    if (firestoreParticipationError) {
      listEl.innerHTML = `
        <div class="empty-participation" role="alert">
          <p style="margin:0 0 6px; font-weight:600; color:var(--ink-700);">Could not sync participation records.</p>
          <span style="font-size:12.5px; color:var(--ink-500);">${escapeHTML(firestoreParticipationErrorMessage || "Check your connection and try again.")}</span>
          <button type="button" class="btn-view-details" data-action="retry-participation">Retry</button>
        </div>`;
      renderActiveChips(participationRows.length, visibleRows.length);
      return;
    }
    if (!showScheduleGroups) {
      listEl.innerHTML = `
        <div class="empty-participation">
          <p style="margin:0 0 6px; font-weight:600; color:var(--ink-700);">No events match your filters.</p>
          <button type="button" class="btn-view-details" data-action="clear-participation-filters">Clear filters</button>
        </div>`;
      renderActiveChips(participationRows.length, visibleRows.length);
      return;
    }
  }

  const renderParticipationCard = ({ event, registration, status }) => {
      const att = attendanceMap.get(event.id);

      const startDateObj = new Date(event.startAt || getNow());
      const monthShort = startDateObj.toLocaleDateString("en-US", { timeZone: "Asia/Manila", month: "short" });
      const dayNum = startDateObj.toLocaleDateString("en-US", { timeZone: "Asia/Manila", day: "numeric" });
      const yearNum = startDateObj.toLocaleDateString("en-US", { timeZone: "Asia/Manila", year: "numeric" });

      const startTimeStr = formatTimeShort(event.startAt);
      const endTimeStr = formatTimeShort(event.endAt);
      const timeDisplay = startTimeStr && endTimeStr ? `${startTimeStr} - ${endTimeStr}` : (startTimeStr || "TBA");

      let statusBadgeHtml = "";
      if (status === "completed") {
        const timeScanned = att?.scannedAt ? formatTimeShort(att.scannedAt) : "";
        statusBadgeHtml = `
          <span class="attendance-tag is-checked-in">
            Completed${timeScanned ? ` · checked in ${escapeHTML(timeScanned)}` : ""}
          </span>`;
      } else if (status === "absent") {
        statusBadgeHtml = `<span class="attendance-tag is-absent">Absent</span>`;
      } else if (status === "cancelled") {
        statusBadgeHtml = `<span class="attendance-tag is-cancelled">Cancelled</span>`;
      } else if (isEventHappeningNow(event)) {
        statusBadgeHtml = `<span class="attendance-tag is-happening">Happening Now</span>`;
      } else {
        statusBadgeHtml = `<span class="attendance-tag is-registered">Upcoming</span>`;
      }

      return `
        <article class="participation-card" data-event-id="${escapeHTML(event.id)}">
          <div class="participation-date">
            <span class="month">${escapeHTML(monthShort)}</span>
            <span class="day">${escapeHTML(dayNum)}</span>
            <span class="year">${escapeHTML(yearNum)}</span>
          </div>
          <div class="participation-body">
            <h3 class="participation-title">${escapeHTML(event.title)}</h3>
            <p class="participation-source">${escapeHTML(event.organizerName || "Event Organizer")}</p>
            <div class="participation-meta">
              <span>
                <svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.4"/><path d="M10 6v4l2.5 2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
                ${escapeHTML(timeDisplay)}
              </span>
              <span>
                <svg viewBox="0 0 20 20" fill="none"><path d="M10 17.5S15.5 12.8 15.5 8.5a5.5 5.5 0 1 0-11 0c0 4.3 5.5 9 5.5 9Z" stroke="currentColor" stroke-width="1.4"/><circle cx="10" cy="8.3" r="2" stroke="currentColor" stroke-width="1.4"/></svg>
                ${escapeHTML(event.location)}${event.room ? ` · ${escapeHTML(event.room)}` : ""}
              </span>
            </div>
            <span class="category participation-category">${escapeHTML(event.category)}</span>
          </div>
          <div class="participation-action">
            ${statusBadgeHtml}
            ${
              status === "upcoming" && isActiveRegistration(registration)
                ? `<button type="button" class="btn-show-qr" data-qr-event-id="${escapeHTML(event.id)}" data-qr-event-title="${escapeHTML(event.title)}">
                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" width="14" height="14" aria-hidden="true">
                      <rect x="3" y="3" width="5" height="5" rx="1"/>
                      <rect x="12" y="3" width="5" height="5" rx="1"/>
                      <rect x="3" y="12" width="5" height="5" rx="1"/>
                      <path d="M12 12h2v2h-2zM15 15h2v2h-2zM15 12h2v1h-2zM12 15h1v2h-1z"/>
                    </svg>
                    Show QR
                  </button>`
                : ""
            }
            <button type="button" class="btn-view-details" data-action="details" data-event-id="${escapeHTML(event.id)}">
              View Details
            </button>
          </div>
        </article>`;
  };

  if (showScheduleGroups) {
    const now = getNow();
    const happeningRows = visibleRows.filter(({ event }) =>
      isEventHappeningNow(event, now),
    );
    const upcomingRows = visibleRows.filter(({ event }) =>
      !isEventHappeningNow(event, now),
    );
    const renderGroup = (title, rows, emptyMessage) => `
      <section class="participation-list-group" aria-label="${title}">
        <h3 class="participation-list-group-title">${title}</h3>
        <div class="participation-list-group-cards">
          ${rows.length
            ? rows.map(renderParticipationCard).join("")
            : `<div class="empty-participation participation-group-empty">${emptyMessage}</div>`}
        </div>
      </section>`;
    listEl.innerHTML = `${renderGroup(
      "Happening Now",
      happeningRows,
      "No events happening right now.",
    )}${renderGroup("Upcoming", upcomingRows, "No upcoming events.")}`;
  } else {
    listEl.innerHTML = visibleRows.map(renderParticipationCard).join("");
  }

  renderActiveChips(participationRows.length, visibleRows.length);
}

/* ---------------------------------------------------------
   ACTIVE FILTER CHIPS & BUTTON LABELS
--------------------------------------------------------- */
function renderActiveChips(totalEvents, visibleCount) {
  const chipsRow = document.getElementById("activeChipsRow");
  const chipsList = document.getElementById("activeChipsList");
  if (!chipsRow || !chipsList) return;

  const chips = [];

  // 1. Search Chip
  if (filterState.search.trim()) {
    chips.push({
      key: "search",
      label: `"${filterState.search.trim()}"`,
      onRemove: () => {
        filterState.search = "";
        const input = document.getElementById("participationSearch");
        if (input) input.value = "";
        render();
      },
    });
  }

  // 2. Status Chip
  if (filterState.status && filterState.status !== "participating" && filterState.status !== "all") {
    const statusLabels = {
      completed: "Completed",
      attended: "Completed",
      absent: "Absent",
      rescheduled: "Rescheduled",
      cancelled: "Cancelled",
    };
    chips.push({
      key: "status",
      label: `Status: ${statusLabels[filterState.status] || filterState.status}`,
      onRemove: () => {
        filterState.status = "all";
        updateStatusButtonLabel();
        syncUrlParams();
        render();
      },
    });
  }

  // 3. Date Range Chip
  if (filterState.from && filterState.to) {
    let dateLabel = `${formatPhDatePretty(filterState.from)} - ${formatPhDatePretty(filterState.to)}`;
    if (filterState.quickPreset === "this_month") dateLabel = "This month";
    else if (filterState.quickPreset === "today") dateLabel = "Today";
    else if (filterState.quickPreset === "tomorrow") dateLabel = "Tomorrow";
    else if (filterState.quickPreset === "this_week") dateLabel = "This week";

    chips.push({
      key: "date",
      label: dateLabel,
      onRemove: () => {
        filterState.from = "";
        filterState.to = "";
        filterState.quickPreset = "all";
        updateDateRangeButtonLabel();
        syncUrlParams();
        loadParticipationData();
      },
    });
  }

  if (chips.length > 0) {
    chipsRow.style.display = "flex";
    chipsList.innerHTML = chips
      .map(
        (c) => `
        <span class="filter-chip">
          <span>${escapeHTML(c.label)}</span>
          <button type="button" class="filter-chip-remove" data-chip-key="${c.key}" aria-label="Remove ${escapeHTML(c.label)}">&times;</button>
        </span>`,
      )
      .join("");

    chipsList.querySelectorAll(".filter-chip-remove").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.chipKey;
        const chip = chips.find((c) => c.key === key);
        if (chip) chip.onRemove();
      });
    });

    const clearBtn = document.getElementById("clearAllChipsBtn");
    if (clearBtn) {
      clearBtn.onclick = () => {
        filterState.search = "";
        filterState.status = "all";
        filterState.from = "";
        filterState.to = "";
        filterState.quickPreset = "all";

        const input = document.getElementById("participationSearch");
        if (input) input.value = "";

        updateStatusButtonLabel();
        updateDateRangeButtonLabel();
        syncUrlParams();
        loadParticipationData();
      };
    }
  } else {
    chipsRow.style.display = "none";
  }

  announce(`Showing ${visibleCount} of ${totalEvents} participation records.`);
}

function updateStatusButtonLabel() {
  const btn = document.getElementById("statusFilterBtn");
  if (!btn) return;
  const statusLabels = {
    all: "All statuses",
    participating: "Participating",
    registered: "Participating",
    completed: "Completed",
    attended: "Completed",
    absent: "Absent",
    rescheduled: "Rescheduled",
    cancelled: "Cancelled",
  };
  btn.textContent = statusLabels[filterState.status] || "Participating";

  const menu = document.getElementById("statusFilterMenu");
  if (menu) {
    menu.querySelectorAll(".filter-option").forEach((opt) => {
      const val = opt.dataset.value;
      const isActive =
        val === filterState.status ||
        (val === "participating" && filterState.status === "registered");
      opt.classList.toggle("active", isActive);
    });
  }
}

function updateDateRangeButtonLabel() {
  const btn = document.getElementById("dateRangeBtn");
  if (!btn) return;

  const labels = {
    today: "Today",
    tomorrow: "Tomorrow",
    this_week: "This week",
    this_weekend: "This weekend",
    next_week: "Next week",
    this_month: "This month",
    next_month: "Next month",
  };
  const label = filterState.from
    ? labels[filterState.quickPreset] ||
      (filterState.from === filterState.to
        ? new Date(`${filterState.from}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : `${new Date(`${filterState.from}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} – ${new Date(`${filterState.to}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`)
    : "All Dates";
  btn.textContent = label;
  btn.setAttribute("aria-label", `Date filter: ${label}`);
  btn.classList.toggle("is-applied", Boolean(filterState.from));
}

/* ---------------------------------------------------------
   DATE RANGE PICKER UI LOGIC
--------------------------------------------------------- */
function initDateRangePicker() {
  const btn = document.getElementById("dateRangeBtn");
  const panel = document.getElementById("dateRangePanel");
  const prevBtn = document.getElementById("calNavPrev");
  const nextBtn = document.getElementById("calNavNext");
  const clearBtn = document.getElementById("dateRangeClearBtn");
  const cancelBtn = document.getElementById("dateRangeCancelBtn");
  const closeBtn = document.getElementById("dateRangeCloseBtn");
  const applyBtn = document.getElementById("dateRangeApplyBtn");
  const inputStart = document.getElementById("dateRangeInputStart");
  const inputEnd = document.getElementById("dateRangeInputEnd");

  if (!btn || !panel) return;

  const now = new Date();
  datePickerState.viewYear = now.getFullYear();
  datePickerState.viewMonth = now.getMonth();

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = !panel.hidden;
    if (isOpen) {
      closeDateRangePanel();
    } else {
      openDateRangePanel();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) {
      closeDateRangePanel();
    }
  });

  document.addEventListener("click", (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) {
      closeDateRangePanel();
    }
  });

  if (prevBtn) {
    prevBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      datePickerState.viewMonth--;
      if (datePickerState.viewMonth < 0) {
        datePickerState.viewMonth = 11;
        datePickerState.viewYear--;
      }
      renderDatePickerCalendars();
    });
  }

  if (nextBtn) {
    nextBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      datePickerState.viewMonth++;
      if (datePickerState.viewMonth > 11) {
        datePickerState.viewMonth = 0;
        datePickerState.viewYear++;
      }
      renderDatePickerCalendars();
    });
  }
  window.addEventListener("resize", positionDateRangePanel);
  ["calGrid1", "calGrid2"].forEach((gridId) => {
    const grid = document.getElementById(gridId);
    if (!grid) return;
    grid.addEventListener("pointerover", (event) => {
      const day = event.target.closest(".date-cal-day[data-date]");
      if (day && datePickerState.pendingStart && !datePickerState.pendingEnd) {
        previewDateRange(day.dataset.date);
      }
    });
    grid.addEventListener("pointerleave", () => {
      if (datePickerState.hoverDate) {
        datePickerState.hoverDate = "";
        renderDatePickerCalendars();
      }
    });
  });

  // Quick range buttons
  document.querySelectorAll(".date-range-quick-btn").forEach((qBtn) => {
    qBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const preset = qBtn.dataset.preset;
      applyQuickRange(preset);
    });
  });

  // Inputs
  if (inputStart && inputEnd) {
    inputStart.addEventListener("input", onDateInputChanged);
    inputEnd.addEventListener("input", onDateInputChanged);
  }

  // Actions
  if (clearBtn) {
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      datePickerState.pendingStart = null;
      datePickerState.pendingEnd = null;
      datePickerState.pendingPreset = "all";
      datePickerState.hoverDate = "";
      syncDateInputsFromPending();
      renderDatePickerCalendars();
      validateDatePickerInputs();
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeDateRangePanel();
    });
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeDateRangePanel();
    });
  }

  if (applyBtn) {
    applyBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      let s = datePickerState.pendingStart;
      let en = datePickerState.pendingEnd;
      if (!s && en) s = en;
      if (s && !en) en = s;
      if (applyBtn.disabled) return;
      if (!s && !en) {
        filterState.from = "";
        filterState.to = "";
        filterState.quickPreset = "all";
        updateDateRangeButtonLabel();
        syncUrlParams();
        closeDateRangePanel();
        loadParticipationData();
        return;
      }
      if (!s || !en) return;
      if (s > en) {
        const tmp = s;
        s = en;
        en = tmp;
      }

      filterState.from = s;
      filterState.to = en;
      filterState.quickPreset = datePickerState.pendingPreset || "";

      updateDateRangeButtonLabel();
      syncUrlParams();
      closeDateRangePanel();
      announce(`Applied date range: ${formatPhDatePretty(s)} to ${formatPhDatePretty(en)}.`);
      loadParticipationData();
    });
  }
}

function openDateRangePanel() {
  const btn = document.getElementById("dateRangeBtn");
  const panel = document.getElementById("dateRangePanel");
  if (!panel || !btn) return;

  if (panel.parentElement !== document.body) {
    datePickerState.panelParent = panel.parentElement;
    datePickerState.panelNextSibling = panel.nextSibling;
    document.body.appendChild(panel);
  }
  panel.hidden = false;
  datePickerState.previousBodyOverflow = document.body.style.overflow;
  datePickerState.previousBodyPosition = document.body.style.position;
  datePickerState.previousBodyTop = document.body.style.top;
  datePickerState.previousBodyWidth = document.body.style.width;
  datePickerState.previousScrollY = window.scrollY;
  document.body.style.position = "fixed";
  document.body.style.top = `-${datePickerState.previousScrollY}px`;
  document.body.style.width = "100%";
  document.body.style.overflow = "hidden";
  btn.setAttribute("aria-expanded", "true");
  btn.classList.add("is-open");

  datePickerState.pendingStart = filterState.from;
  datePickerState.pendingEnd = filterState.to;
  datePickerState.pendingPreset = filterState.from ? (filterState.quickPreset || "") : "all";

  if (filterState.from) {
    const [y, m] = filterState.from.split("-").map(Number);
    datePickerState.viewYear = y;
    datePickerState.viewMonth = m - 1;
  } else {
    const now = new Date();
    datePickerState.viewYear = now.getFullYear();
    datePickerState.viewMonth = now.getMonth();
  }

  syncDateInputsFromPending();
  renderDatePickerCalendars();
  validateDatePickerInputs();
  positionDateRangePanel();
  panel.querySelector(".date-range-close")?.focus();
}

function closeDateRangePanel() {
  const btn = document.getElementById("dateRangeBtn");
  const panel = document.getElementById("dateRangePanel");
  if (!panel || !btn) return;

  panel.hidden = true;
  btn.setAttribute("aria-expanded", "false");
  btn.classList.remove("is-open");
  panel.style.left = "";
  panel.style.top = "";
  panel.style.position = "";
  panel.style.width = "";
  panel.style.right = "";
  if (datePickerState.panelParent) {
    const parent = datePickerState.panelParent;
    const nextSibling = datePickerState.panelNextSibling;
    parent.insertBefore(
      panel,
      nextSibling && nextSibling.parentNode === parent ? nextSibling : null,
    );
    datePickerState.panelParent = null;
    datePickerState.panelNextSibling = null;
  }
  if (datePickerState.previousBodyOverflow !== null) {
    document.body.style.overflow = datePickerState.previousBodyOverflow;
    document.body.style.position = datePickerState.previousBodyPosition;
    document.body.style.top = datePickerState.previousBodyTop;
    document.body.style.width = datePickerState.previousBodyWidth;
    const scrollY = datePickerState.previousScrollY;
    datePickerState.previousBodyOverflow = null;
    datePickerState.previousBodyPosition = null;
    datePickerState.previousBodyTop = null;
    datePickerState.previousBodyWidth = null;
    datePickerState.previousScrollY = null;
    btn.focus({ preventScroll: true });
    window.scrollTo(0, scrollY);
  } else {
    btn.focus();
  }
  datePickerState.pendingStart = filterState.from || null;
  datePickerState.pendingEnd = filterState.to || null;
  datePickerState.pendingPreset = filterState.from ? (filterState.quickPreset || "") : "all";
  datePickerState.hoverDate = "";
  syncDateInputsFromPending();
  renderDatePickerCalendars();
}

function positionDateRangePanel() {
  const btn = document.getElementById("dateRangeBtn");
  const panel = document.getElementById("dateRangePanel");
  if (!btn || !panel || panel.hidden) return;
  if (window.innerWidth <= 768) {
    panel.style.left = "";
    panel.style.top = "";
    panel.style.position = "";
    panel.style.width = "";
    return;
  }
  const buttonRect = btn.getBoundingClientRect();
  const width = Math.min(660, window.innerWidth - 32);
  const left = Math.max(16, Math.min(buttonRect.left, window.innerWidth - width - 16));
  const estimatedHeight = panel.offsetHeight || 520;
  const top = buttonRect.bottom + estimatedHeight > window.innerHeight - 16
    ? Math.max(16, buttonRect.top - estimatedHeight - 8)
    : buttonRect.bottom + 8;
  panel.style.position = "fixed";
  panel.style.width = `${width}px`;
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

function applyQuickRange(preset) {
  datePickerState.hoverDate = "";
  const now = new Date();
  const todayStr = now.toLocaleDateString("en-CA");
  const [ty, tm, td] = todayStr.split("-").map(Number);
  const curDate = new Date(ty, tm - 1, td);

  let startStr = "";
  let endStr = "";

  if (preset === "all") {
    datePickerState.pendingStart = null;
    datePickerState.pendingEnd = null;
    datePickerState.pendingPreset = "all";
    syncDateInputsFromPending();
    renderDatePickerCalendars();
    validateDatePickerInputs();
    return;
  }

  if (preset === "today") {
    startStr = todayStr;
    endStr = todayStr;
  } else if (preset === "tomorrow") {
    const tom = new Date(curDate);
    tom.setDate(tom.getDate() + 1);
    startStr = tom.toLocaleDateString("en-CA");
    endStr = startStr;
  } else if (preset === "this_week") {
    const day = curDate.getDay();
    const sunday = new Date(curDate);
    sunday.setDate(sunday.getDate() - day);
    const saturday = new Date(sunday);
    saturday.setDate(saturday.getDate() + 6);
    startStr = sunday.toLocaleDateString("en-CA");
    endStr = saturday.toLocaleDateString("en-CA");
  } else if (preset === "this_weekend") {
    const day = curDate.getDay();
    const sat = new Date(curDate);
    sat.setDate(sat.getDate() + (day === 0 ? -1 : day === 6 ? 0 : 6 - day));
    const sun = new Date(sat);
    sun.setDate(sun.getDate() + 1);
    startStr = day === 0 ? todayStr : sat.toLocaleDateString("en-CA");
    endStr = day === 0 ? todayStr : sun.toLocaleDateString("en-CA");
  } else if (preset === "next_week") {
    const day = curDate.getDay();
    const nextSunday = new Date(curDate);
    nextSunday.setDate(nextSunday.getDate() + (7 - day));
    const nextSaturday = new Date(nextSunday);
    nextSaturday.setDate(nextSaturday.getDate() + 6);
    startStr = nextSunday.toLocaleDateString("en-CA");
    endStr = nextSaturday.toLocaleDateString("en-CA");
  } else if (preset === "this_month") {
    startStr = `${ty}-${String(tm).padStart(2, "0")}-01`;
    const lastDay = new Date(ty, tm, 0).getDate();
    endStr = `${ty}-${String(tm).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  } else if (preset === "next_month") {
    let nextY = ty;
    let nextM = tm + 1;
    if (nextM > 12) {
      nextM = 1;
      nextY++;
    }
    startStr = `${nextY}-${String(nextM).padStart(2, "0")}-01`;
    const lastDay = new Date(nextY, nextM, 0).getDate();
    endStr = `${nextY}-${String(nextM).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  }

  datePickerState.pendingStart = startStr || null;
  datePickerState.pendingEnd = endStr || null;
  datePickerState.pendingPreset = preset;
  if (startStr) {
    const [year, month] = startStr.split("-").map(Number);
    datePickerState.viewYear = year;
    datePickerState.viewMonth = month - 1;
  }
  syncDateInputsFromPending();
  renderDatePickerCalendars();
  validateDatePickerInputs();
}

function renderDatePickerCalendars() {
  const y1 = datePickerState.viewYear;
  const m1 = datePickerState.viewMonth;

  let y2 = y1;
  let m2 = m1 + 1;
  if (m2 > 11) {
    m2 = 0;
    y2++;
  }

  renderSingleMonthCalendar("calTitle1", "calGrid1", y1, m1);
  renderSingleMonthCalendar("calTitle2", "calGrid2", y2, m2);

  const todayStr = new Date().toLocaleDateString("en-CA");
  const [year, month, day] = todayStr.split("-").map(Number);
  const today = new Date(year, month - 1, day);
  const dateString = (date) => date.toLocaleDateString("en-CA");
  const addDays = (date, amount) => {
    const result = new Date(date);
    result.setDate(result.getDate() + amount);
    return result;
  };
  const sunday = addDays(today, -today.getDay());
  const saturday = addDays(sunday, 6);
  const nextSunday = addDays(sunday, 7);
  const nextSaturday = addDays(nextSunday, 6);
  const weekendStart = addDays(today, today.getDay() === 0 || today.getDay() === 6 ? 0 : 6 - today.getDay());
  const nextMonthYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const quickRanges = {
    all: ["", ""],
    today: [todayStr, todayStr],
    tomorrow: [dateString(addDays(today, 1)), dateString(addDays(today, 1))],
    this_week: [dateString(sunday), dateString(saturday)],
    this_weekend: today.getDay() === 0
      ? [todayStr, todayStr]
      : [dateString(weekendStart), dateString(addDays(weekendStart, 1))],
    next_week: [dateString(nextSunday), dateString(nextSaturday)],
    this_month: [`${year}-${String(month).padStart(2, "0")}-01`, `${year}-${String(month).padStart(2, "0")}-${String(new Date(year, month, 0).getDate()).padStart(2, "0")}`],
    next_month: [`${nextMonthYear}-${String(nextMonth).padStart(2, "0")}-01`, `${nextMonthYear}-${String(nextMonth).padStart(2, "0")}-${String(new Date(nextMonthYear, nextMonth, 0).getDate()).padStart(2, "0")}`],
  };

  document.querySelectorAll(".date-range-quick-btn").forEach((btn) => {
    const preset = btn.dataset.preset;
    const range = quickRanges[preset];
    const start = datePickerState.pendingStart || "";
    const end = datePickerState.pendingEnd || start;
    const active = Boolean(range && start === range[0] && end === range[1]);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function renderSingleMonthCalendar(titleId, gridId, year, month) {
  const titleEl = document.getElementById(titleId);
  const gridEl = document.getElementById(gridId);
  if (!titleEl || !gridEl) return;

  const dateObj = new Date(year, month, 1);
  titleEl.textContent = dateObj.toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });

  const firstDayOfWeek = dateObj.getDay();
  const totalDays = new Date(year, month + 1, 0).getDate();
  const todayStr = new Date().toLocaleDateString("en-CA");

  const start = datePickerState.pendingStart;
  const end = datePickerState.pendingEnd || datePickerState.hoverDate;
  let rangeStart = start;
  let rangeEnd = end;

  let html = "";
  for (let i = 0; i < firstDayOfWeek; i++) {
    html += '<div class="date-cal-day empty"></div>';
  }

  for (let day = 1; day <= totalDays; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const classes = ["date-cal-day"];

    if (dateStr === todayStr) classes.push("today");

    let isStart = start === dateStr;
    let isEnd = end === dateStr;

    if (rangeStart && rangeEnd) {
      if (rangeStart > rangeEnd) {
        const tmp = rangeStart;
        rangeStart = rangeEnd;
        rangeEnd = tmp;
      }
      if (dateStr === rangeStart) isStart = true;
      if (dateStr === rangeEnd) isEnd = true;
      if (dateStr > rangeStart && dateStr < rangeEnd) classes.push("range-between");
    }

    if (isStart) classes.push("range-start");
    if (isEnd) classes.push("range-end");

    html += `
      <button type="button" class="${classes.join(" ")}" data-date="${dateStr}" aria-label="${new Date(year, month, day).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}" aria-pressed="${isStart || isEnd}" aria-current="${dateStr === todayStr ? "date" : "false"}">
        ${day}
      </button>`;
  }

  gridEl.innerHTML = html;

  gridEl.querySelectorAll(".date-cal-day:not(.empty)").forEach((dayBtn) => {
    dayBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const clicked = dayBtn.dataset.date;
      onCalendarDayClicked(clicked);
    });
    dayBtn.addEventListener("keydown", (event) => {
      const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
      if (!offsets[event.key]) return;
      event.preventDefault();
      const [y, m, d] = dayBtn.dataset.date.split("-").map(Number);
      const next = new Date(y, m - 1, d + offsets[event.key]);
      const nextDate = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
      const target = document.querySelector(`.date-cal-day[data-date="${nextDate}"]`);
      if (target) {
        target.focus();
      } else {
        datePickerState.viewYear = next.getFullYear();
        datePickerState.viewMonth = next.getMonth();
        renderDatePickerCalendars();
        document.querySelector(`.date-cal-day[data-date="${nextDate}"]`)?.focus();
      }
    });
  });
}

function previewDateRange(dateStr) {
  if (datePickerState.hoverDate === dateStr) return;
  datePickerState.hoverDate = dateStr;
  const start = datePickerState.pendingStart;
  const rangeStart = dateStr < start ? dateStr : start;
  const rangeEnd = dateStr < start ? start : dateStr;
  document.querySelectorAll(".date-cal-day[data-date]").forEach((button) => {
    const date = button.dataset.date;
    button.classList.toggle("range-between", date > rangeStart && date < rangeEnd);
    button.classList.toggle("range-preview-end", date === dateStr);
  });
}

function onCalendarDayClicked(dateStr) {
  datePickerState.pendingPreset = "";
  datePickerState.hoverDate = "";
  if (!datePickerState.pendingStart || (datePickerState.pendingStart && datePickerState.pendingEnd)) {
    datePickerState.pendingStart = dateStr;
    datePickerState.pendingEnd = null;
  } else {
    datePickerState.pendingEnd = dateStr;
    if (datePickerState.pendingStart > datePickerState.pendingEnd) {
      const tmp = datePickerState.pendingStart;
      datePickerState.pendingStart = datePickerState.pendingEnd;
      datePickerState.pendingEnd = tmp;
    }
  }

  syncDateInputsFromPending();
  renderDatePickerCalendars();
}

function syncDateInputsFromPending() {
  const inputStart = document.getElementById("dateRangeInputStart");
  const inputEnd = document.getElementById("dateRangeInputEnd");
  if (inputStart) inputStart.value = datePickerState.pendingStart || "";
  if (inputEnd) inputEnd.value = datePickerState.pendingEnd || "";
  validateDatePickerInputs();
}

function onDateInputChanged() {
  const inputStart = document.getElementById("dateRangeInputStart");
  const inputEnd = document.getElementById("dateRangeInputEnd");
  const vStart = inputStart?.value.trim() || "";
  const vEnd = inputEnd?.value.trim() || "";

  datePickerState.pendingStart = vStart || null;
  datePickerState.pendingEnd = vEnd || null;
  datePickerState.pendingPreset = "";
  const visibleDate = vStart || vEnd;
  if (visibleDate && isValidDatePickerValue(visibleDate)) {
    const [year, month] = visibleDate.split("-").map(Number);
    datePickerState.viewYear = year;
    datePickerState.viewMonth = month - 1;
  }
  renderDatePickerCalendars();
  validateDatePickerInputs();
}

function isValidDatePickerValue(value) {
  if (!value) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function validateDatePickerInputs() {
  const inputStart = document.getElementById("dateRangeInputStart");
  const inputEnd = document.getElementById("dateRangeInputEnd");
  const valMsg = document.getElementById("dateRangeValidationMsg");
  const applyBtn = document.getElementById("dateRangeApplyBtn");
  const start = inputStart?.value.trim() || "";
  const end = inputEnd?.value.trim() || "";
  const invalidDate = !isValidDatePickerValue(start) || !isValidDatePickerValue(end);
  const reversed = start && end && start > end;
  const effectiveStart = start || end;
  const effectiveEnd = end || start;
  const unchanged = (effectiveStart || "") === (filterState.from || "") &&
    (effectiveEnd || "") === (filterState.to || "");
  if (valMsg) {
    valMsg.textContent = invalidDate
      ? "Enter a valid date (YYYY-MM-DD)."
      : reversed
        ? "Start date must be on or before end date."
        : "";
  }
  if (applyBtn) applyBtn.disabled = Boolean(invalidDate || reversed || unchanged);
}

/* ---------------------------------------------------------
   FILTER DROPDOWNS & SEARCH BINDING
--------------------------------------------------------- */
function bindFilterControls() {
  const allStatusMenu = document.getElementById("statusFilterMenu");
  if (allStatusMenu && !allStatusMenu.querySelector("[data-value='all']")) {
    const allOption = document.createElement("button");
    allOption.type = "button";
    allOption.className = "filter-option";
    allOption.dataset.value = "all";
    allOption.textContent = "All statuses";
    allStatusMenu.prepend(allOption);
  }

  // Search input
  const searchInput = document.getElementById("participationSearch");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      filterState.search = e.target.value;
      render();
    });
  }

  // Status dropdown toggle
  const statusBtn = document.getElementById("statusFilterBtn");
  const statusMenu = document.getElementById("statusFilterMenu");

  if (statusBtn && statusMenu) {
    statusBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const isShow = statusMenu.classList.contains("show");
      document.querySelectorAll(".filter-menu.show").forEach((m) => m.classList.remove("show"));
      document.querySelectorAll(".filter-button[aria-expanded='true']").forEach((b) => b.setAttribute("aria-expanded", "false"));

      if (!isShow) {
        statusMenu.classList.add("show");
        statusBtn.setAttribute("aria-expanded", "true");
      }
    });

    statusMenu.querySelectorAll(".filter-option").forEach((opt) => {
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        filterState.status = opt.dataset.value || "all";
        updateStatusButtonLabel();
        statusMenu.classList.remove("show");
        statusBtn.setAttribute("aria-expanded", "false");
        syncUrlParams();
        render();
      });
    });
  }

  // Click outside closes dropdowns
  document.addEventListener("click", () => {
    document.querySelectorAll(".filter-menu.show").forEach((m) => m.classList.remove("show"));
    document.querySelectorAll(".filter-button[aria-expanded='true']").forEach((b) => b.setAttribute("aria-expanded", "false"));
  });

  // Event list clicks (Show QR and View Details)
  const listEl = document.getElementById("participationList");
  if (listEl) {
    listEl.addEventListener("click", (e) => {
      const retryButton = e.target.closest("[data-action='retry-participation']");
      if (retryButton) {
        retryParticipationData();
        return;
      }

      const clearButton = e.target.closest("[data-action='clear-participation-filters']");
      if (clearButton) {
        filterState.search = "";
        filterState.status = "all";
        filterState.from = "";
        filterState.to = "";
        filterState.quickPreset = "all";
        const searchInput = document.getElementById("participationSearch");
        if (searchInput) searchInput.value = "";
        updateStatusButtonLabel();
        updateDateRangeButtonLabel();
        syncUrlParams();
        render();
        return;
      }

      const qrBtn = e.target.closest(".btn-show-qr");
      if (qrBtn) {
        const title = qrBtn.dataset.qrEventTitle || "";
        openQrModal(title, qrBtn.dataset.qrEventId || "");
        return;
      }

      const detailsBtn = e.target.closest("[data-action='details']");
      if (detailsBtn) {
        const eventId = detailsBtn.dataset.eventId;
        const ev = rawEventsMap.get(eventId);
        if (ev && window.RecovibeStudentEventDetails) {
          window.RecovibeStudentEventDetails.open(ev, {
            currentUserRegistered: isActiveRegistration(
              userRegistrationsMap.get(String(eventId)),
            ),
          });
        }
      }
    });
  }
}

/* ---------------------------------------------------------
   QR MODAL & REFRESH/DOWNLOAD
--------------------------------------------------------- */
function getQrModalErrorMessage(error) {
  return String(error?.message || "Couldn't generate your attendance QR code. Try again.");
}

function downloadCanvasAsPng(canvas, filename = "student-qr-code.png") {
  if (!canvas) return;
  try {
    const dataUrl = canvas.toDataURL("image/png");
    const link = document.createElement("a");
    link.download = filename;
    link.href = dataUrl;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (err) {
    console.error("Failed to download QR code image", err);
  }
}

function updateCooldownButtons() {
  const refreshBtn = document.getElementById("qrModalRefreshBtn");
  const refreshLabel = document.getElementById("qrModalRefreshLabel");
  if (!refreshBtn) return;
  const isBusy = qrRefreshInProgress || qrModalLoading;
  refreshBtn.disabled = isBusy;
  if (refreshLabel) {
    refreshLabel.textContent = qrRefreshInProgress
      ? "Refreshing..."
      : qrModalLoading
        ? "Loading..."
        : "Refresh code";
  }
}

async function downloadQrCard(token, student = {}) {
  const cardCanvas = document.createElement("canvas");
  cardCanvas.width = 560;
  cardCanvas.height = 760;
  const ctx = cardCanvas.getContext("2d");

  // Background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cardCanvas.width, cardCanvas.height);

  // Gold accent border
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#D9A93B";
  ctx.strokeRect(12, 12, cardCanvas.width - 24, cardCanvas.height - 24);

  // Render 480px QR onto canvas
  const qrCanvas = document.createElement("canvas");
  await renderAttendanceQr(qrCanvas, token, {
    width: 480,
    displayWidth: 480,
  });

  ctx.drawImage(qrCanvas, 40, 40, 480, 480);

  // Texts below QR
  const studentName = student.name || "Student";
  const studentNo = student.studentNo || "—";
  const org = student.organization || "PUP Biñan";

  ctx.textAlign = "center";

  // Name
  ctx.fillStyle = "#7A1F2E";
  ctx.font = "bold 24px 'Inter', sans-serif";
  ctx.fillText(studentName, cardCanvas.width / 2, 560);

  // Student number & Organization
  ctx.fillStyle = "#332628";
  ctx.font = "600 16px 'Inter', sans-serif";
  ctx.fillText(`${studentNo} · ${org}`, cardCanvas.width / 2, 596);

  // Subtitle
  ctx.fillStyle = "#7a6d66";
  ctx.font = "14px 'Inter', sans-serif";
  ctx.fillText("RecoVibe attendance code", cardCanvas.width / 2, 632);

  // Footer label
  ctx.fillStyle = "#D9A93B";
  ctx.font = "bold 12px 'Inter', sans-serif";
  ctx.fillText("Polytechnic University of the Philippines — Biñan Campus", cardCanvas.width / 2, 680);

  const cleanNum = studentNo.replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `recovibe-attendance-code-${cleanNum || "student"}.png`;

  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (isMobile && navigator.canShare) {
    try {
      const blob = await new Promise((resolve) => cardCanvas.toBlob(resolve, "image/png"));
      if (blob) {
        const file = new File([blob], filename, { type: "image/png" });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: "RecoVibe attendance code",
            text: "My RecoVibe attendance code for PUP Biñan",
          });
          return;
        }
      }
    } catch (shareErr) {
      if (shareErr.name === "AbortError") return;
      console.warn("navigator.share notice:", shareErr);
    }
  }

  downloadCanvasAsPng(cardCanvas, filename);
}

function renderMyQr(canvas, options = {}) {
  const width = options.width || 260;
  const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
  const onError = typeof options.onError === "function" ? options.onError : null;

  let active = true;

  async function loadAndRender() {
    if (!active) return;
    if (onStateChange) onStateChange("loading");

    try {
      const uid = currentUid;
      if (!uid || auth?.currentUser?.uid !== uid) {
        throw new Error("Sign in to load your attendance QR code.");
      }
      const payload = getSharedAttendanceQrPayload(auth.currentUser, {
        forceRefresh: options.forceRefresh === true,
      });

      if (!active) return;
      permanentQrToken = payload;

      if (currentUid !== uid || auth?.currentUser?.uid !== uid) {
        throw new Error("The signed-in account changed. Please retry.");
      }
      if (!canvas || typeof canvas.getContext !== "function" || !canvas.getContext("2d")) {
        throw new Error("The attendance QR code canvas is unavailable.");
      }
      await renderAttendanceQr(canvas, payload, {
        width,
        displayWidth: width,
      });

      if (!active) return;
      if (onStateChange) onStateChange("ready");
    } catch (err) {
      if (!active) return;
      console.error("Student attendance QR generation failed:", {
        code: err?.code || "",
        message: err?.message || String(err),
        details: err?.details,
        error: err,
      });
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (onStateChange) onStateChange("error");
      if (onError) onError(err);
    }
  }

  loadAndRender();

  return function cleanup() {
    active = false;
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}

const qrModalOverlay = document.getElementById("qrModalOverlay");
const qrModalCloseBtn = document.getElementById("qrModalCloseBtn");
const qrModalCloseActionBtn = document.getElementById("qrModalCloseActionBtn");
const qrModalBackdrop = document.getElementById("qrModalBackdrop");
const qrModalCanvas = document.getElementById("qrModalCanvas");
const qrModalSkeleton = document.getElementById("qrModalSkeleton");
const qrModalCanvasBox = document.getElementById("qrModalCanvasBox");
const qrModalError = document.getElementById("qrModalError");
const qrModalErrorMessage = document.getElementById("qrModalErrorMessage");
const qrModalRetryBtn = document.getElementById("qrModalRetryBtn");
const qrModalStudentName = document.getElementById("qrModalStudentName");
const qrModalEventName = document.getElementById("qrModalEventName");
const qrModalRefreshBtn = document.getElementById("qrModalRefreshBtn");
const qrModalDownloadBtn = document.getElementById("qrModalDownloadBtn");

let qrModalCleanup = null;
let previousFocusedElement = null;

function openQrModal(eventName = "", eventId = "") {
  if (!qrModalOverlay) return;
  previousFocusedElement = document.activeElement;
  qrModalEventId = eventId;
  qrModalEventTitle = eventName;

  if (qrModalStudentName) qrModalStudentName.textContent = studentProfile.fullName;
  if (qrModalEventName) {
    if (eventName) {
      qrModalEventName.textContent = eventName;
      qrModalEventName.hidden = false;
      qrModalEventName.style.display = "block";
    } else {
      qrModalEventName.hidden = true;
      qrModalEventName.style.display = "none";
    }
  }

  qrModalOverlay.hidden = false;
  qrModalOverlay.style.display = "flex";
  qrModalOverlay.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";

  initQrModal();

  if (qrModalCloseBtn) qrModalCloseBtn.focus();
}

function closeQrModal() {
  if (!qrModalOverlay || (qrModalOverlay.hidden && qrModalOverlay.style.display === "none")) return;
  setQrModalZoom(false);
  qrModalOverlay.hidden = true;
  qrModalOverlay.style.display = "none";
  qrModalOverlay.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";

  if (qrModalCleanup) {
    qrModalCleanup();
    qrModalCleanup = null;
  }

  if (previousFocusedElement && typeof previousFocusedElement.focus === "function") {
    previousFocusedElement.focus();
  }
}

function initQrModal(forceRefresh = false) {
  if (qrModalCleanup) {
    qrModalCleanup();
    qrModalCleanup = null;
  }
  if (!qrModalCanvas) return;

  qrModalCleanup = renderMyQr(qrModalCanvas, {
    width: 260,
    eventId: qrModalEventId,
    eventName: qrModalEventTitle,
    forceRefresh,
    onStateChange: (state) => {
      qrModalLoading = state === "loading";
      if (qrModalDownloadBtn) qrModalDownloadBtn.disabled = state !== "ready";
      updateCooldownButtons();
      if (state === "loading") {
        if (qrModalSkeleton) {
          qrModalSkeleton.hidden = false;
          qrModalSkeleton.style.display = "flex";
        }
        if (qrModalCanvasBox) {
          qrModalCanvasBox.hidden = true;
          qrModalCanvasBox.style.display = "none";
        }
        if (qrModalError) {
          qrModalError.hidden = true;
          qrModalError.style.display = "none";
        }
      } else if (state === "ready") {
        if (qrModalSkeleton) {
          qrModalSkeleton.hidden = true;
          qrModalSkeleton.style.display = "none";
        }
        if (qrModalCanvasBox) {
          qrModalCanvasBox.hidden = false;
          qrModalCanvasBox.style.display = "inline-flex";
        }
        if (qrModalError) {
          qrModalError.hidden = true;
          qrModalError.style.display = "none";
        }
      } else if (state === "error") {
        if (qrModalSkeleton) {
          qrModalSkeleton.hidden = true;
          qrModalSkeleton.style.display = "none";
        }
        if (qrModalCanvasBox) {
          qrModalCanvasBox.hidden = true;
          qrModalCanvasBox.style.display = "none";
        }
        if (qrModalError) {
          qrModalError.hidden = false;
          qrModalError.style.display = "flex";
        }
      }
    },
    onError: (error) => {
      if (qrModalErrorMessage) {
        qrModalErrorMessage.textContent = getQrModalErrorMessage(error);
      }
    },
  });
}

function showQrModalError(message) {
  qrModalLoading = false;
  if (qrModalErrorMessage) qrModalErrorMessage.textContent = message;
  if (qrModalSkeleton) {
    qrModalSkeleton.hidden = true;
    qrModalSkeleton.style.display = "none";
  }
  if (qrModalCanvasBox) {
    qrModalCanvasBox.hidden = true;
    qrModalCanvasBox.style.display = "none";
  }
  if (qrModalError) {
    qrModalError.hidden = false;
    qrModalError.style.display = "flex";
  }
  if (qrModalDownloadBtn) qrModalDownloadBtn.disabled = true;
  updateCooldownButtons();
}

function setupModalEventListeners() {
  if (qrModalCloseBtn) {
    qrModalCloseBtn.addEventListener("click", (e) => {
      e.preventDefault();
      closeQrModal();
    });
  }
  if (qrModalCloseActionBtn) {
    qrModalCloseActionBtn.addEventListener("click", (e) => {
      e.preventDefault();
      closeQrModal();
    });
  }
  if (qrModalBackdrop) {
    qrModalBackdrop.addEventListener("click", (e) => {
      e.preventDefault();
      closeQrModal();
    });
  }
  if (qrModalRetryBtn) {
    qrModalRetryBtn.addEventListener("click", (e) => {
      e.preventDefault();
      initQrModal();
    });
  }
  if (qrModalRefreshBtn) {
    qrModalRefreshBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      if (qrRefreshInProgress || qrModalLoading) return;

      const uid = currentUid;
      qrRefreshInProgress = true;
      updateCooldownButtons();
      try {
        if (!uid || auth?.currentUser?.uid !== uid) {
          throw new Error("Sign in to refresh your attendance QR code.");
        }
        permanentQrToken = "";
        initQrModal(true);
      } catch (err) {
        console.error("Student attendance QR refresh failed:", {
          code: err?.code || "",
          message: err?.message || String(err),
          details: err?.details,
          error: err,
        });
        showQrModalError(err.message || "Could not refresh your code. Try again.");
      } finally {
        qrRefreshInProgress = false;
        updateCooldownButtons();
      }
    });
  }
  if (qrModalDownloadBtn) {
    qrModalDownloadBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      const token = permanentQrToken;
      if (!token) {
        showQrModalError("Attendance QR code is not ready. Use Try again to generate it.");
        return;
      }
      try {
        await downloadQrCard(token, {
          name: studentProfile.fullName,
          studentNo: studentProfile.studentNo,
          organization: studentProfile.organization,
        });
      } catch (error) {
        console.error("Could not download the student attendance QR code:", error);
        showQrModalError(error?.message || "Could not download your QR code. Try again.");
      }
    });
  }

  document.addEventListener("keydown", (event) => {
    if (!qrModalOverlay || qrModalOverlay.hidden || qrModalOverlay.style.display === "none") return;
    if (event.key === "Escape") {
      closeQrModal();
    }
  });
}

/* ---------------------------------------------------------
   INIT
--------------------------------------------------------- */
function cleanupParticipationListeners() {
  if (authUnsubscribe) {
    authUnsubscribe();
    authUnsubscribe = null;
  }
  if (rtdbRegistrationsUnsubscribe) {
    rtdbRegistrationsUnsubscribe();
    rtdbRegistrationsUnsubscribe = null;
  }
  publicEventListeners.forEach((unsubscribe) => unsubscribe());
  publicEventListeners.clear();
  pendingPublicEventLoads.clear();
  if (serverTimeOffsetUnsubscribe) {
    off(ref(rtdb, ".info/serverTimeOffset"), "value", serverTimeOffsetUnsubscribe);
    serverTimeOffsetUnsubscribe = null;
  }
  if (firestoreEventsUnsubscribe) {
    firestoreEventsUnsubscribe();
    firestoreEventsUnsubscribe = null;
  }
  firestoreRegistrationGeneration += 1;
  stopAttendanceListeners();
  if (statusRefreshInterval) {
    clearInterval(statusRefreshInterval);
    statusRefreshInterval = null;
  }
}

(function init() {
  initCommon();
  readUrlParams();
  updateStatusButtonLabel();
  updateDateRangeButtonLabel();
  initDateRangePicker();
  bindFilterControls();
  setupModalEventListeners();

  // Server time offset
  if (isRtdbConfigured) {
    const offsetRef = ref(rtdb, ".info/serverTimeOffset");
    serverTimeOffsetUnsubscribe = onValue(offsetRef, (snap) => {
      serverTimeOffset = snap.val() || 0;
      render();
    });
  }

  // Auth State
  if (auth) {
    authUnsubscribe = onAuthStateChanged(auth, async (user) => {
      authResolved = true;
      if (user) {
        const uidChanged = currentUid !== user.uid;
        if (uidChanged) {
          permanentQrToken = "";
          stopFirestoreRegistrationListeners();
          stopAttendanceListeners();
          rtdbRegistrationsMap.clear();
          firestoreRegistrationsMap.clear();
          userRegistrationsMap.clear();
          loggedUnmatchedRegistrationIds.clear();
          firestoreParticipationError = false;
        }
        currentUid = user.uid;
        profileResolved = false;
        participationLoading = true;
        render();
        try {
          await hydrateUserProfile(user);
        } catch (error) {
          console.error("Could not verify the signed-in student profile:", error);
          clearCachedStudentProfile();
          if (String(error?.message || "").includes("not a student profile")) {
            await signOut(auth);
          }
          window.location.replace("StudentLogin.html");
          return;
        }
        if (auth.currentUser?.uid !== user.uid) return;
        profileResolved = true;

        if (rtdbRegistrationsUnsubscribe) {
          rtdbRegistrationsUnsubscribe();
          rtdbRegistrationsUnsubscribe = null;
        }
        listenForFirestoreRegistrations(currentUid);

        // RTDB registration mirror keyed by student UID, then event ID.
        if (isRtdbConfigured) {
          const regRef = ref(rtdb, `userRegistrations/${currentUid}`);
          rtdbRegistrationsUnsubscribe = onValue(regRef, (snap) => {
            rtdbRegistrationsMap.clear();
            const data = snap.val() || {};
            Object.entries(data).forEach(([evId, reg]) => {
              if (
                !reg ||
                (typeof reg !== "object" && reg !== true)
              ) return;
              const record = reg === true ? {} : reg;
              const eventId = normalizeEventId(
                record.eventId || record.eventID || evId,
              );
              if (!eventId) return;
              rtdbRegistrationsMap.set(eventId, {
                ...record,
                eventId,
                uid: record.uid || currentUid,
                status: record.status || record.registrationStatus || "registered",
              });
            });
            refreshUserRegistrations();
          }, (error) => {
            console.error("Could not load RTDB student registrations:", error);
            firestoreParticipationError = true;
            render();
          });
        }

        loadParticipationData();
        maybeFinishInitialLoad();
      } else {
        currentUid = null;
        clearCachedStudentProfile();
        if (rtdbRegistrationsUnsubscribe) {
          rtdbRegistrationsUnsubscribe();
          rtdbRegistrationsUnsubscribe = null;
        }
        stopFirestoreRegistrationListeners();
        stopAttendanceListeners();
        rtdbRegistrationsMap.clear();
        firestoreRegistrationsMap.clear();
        userRegistrationsMap.clear();
        firestoreEventsLoaded = true;
        publicEventsLoaded = true;
        participationLoading = false;
        window.location.replace("StudentLogin.html");
        return;
      }
    }, (error) => {
      console.error("Could not resolve student authentication state:", error);
      authResolved = true;
      profileResolved = true;
      firestoreEventsLoaded = true;
      publicEventsLoaded = true;
      participationLoading = false;
      firestoreParticipationError = true;
      render();
      if (!pageLoadSignaled) {
        pageLoadSignaled = true;
        window.dispatchEvent(new Event("page-data-ready"));
      }
    });
  } else {
    window.location.replace("StudentLogin.html");
  }

  // 30-second interval automatic status refresh (e.g. event end detection)
  statusRefreshInterval = setInterval(() => {
    render();
  }, 30000);

  window.addEventListener("page-data-retry", retryParticipationData);
  window.addEventListener("pagehide", cleanupParticipationListeners, { once: true });
})();
