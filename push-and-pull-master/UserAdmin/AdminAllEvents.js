import {
  collection,
  documentId,
  doc,
  getDocs,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { signOut } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { auth, authReady, db, isFirebaseConfigured } from "../UserStudent/firebaseConfig.js";
import { normalizeVenueName } from "../venueNames.js";
import { sortCategories } from "../categorySort.mjs";

(() => {
  "use strict";
  import("./AdminNotificationData.js")
    .then(({ startAdminNotificationBadge }) => startAdminNotificationBadge())
    .catch(() => document.querySelectorAll("[data-notification-count]").forEach((badge) => { badge.hidden = true; }));
  let profile = {};
  const root = document.getElementById("allEventsRoot");
  if (!root) return;
  const heading = document.getElementById("allEventsHeading");
  const toolbar = document.getElementById("allEventsToolbar");
  const happeningSection = document.getElementById("happeningNowSection");
  const happeningContent = document.getElementById("happeningNowContent");
  const results = document.getElementById("allEventsResults");
  const params = new URLSearchParams(location.search),
    now = new Date(),
    today = manilaDate(now);
  if (params.has("availability")) {
    params.delete("availability");
    const cleanUrl = new URL(location.href);
    cleanUrl.searchParams.delete("availability");
    history.replaceState(history.state, "", cleanUrl);
  }
  let shown = 10,
    searchTimer;
  let datePickerCleanup = null;
  let firestoreEvents = [];
  let configuredOrganizations = [];
  let firstPageDocuments = new Map();
  const additionalPageDocuments = new Map();
  let eventCursor = null;
  let eventHasMore = false;
  let eventPageLoading = false;
  let eventPageError = "";
  let unsubscribeEvents = null;
  let loadTimer = null;
  let loadExpired = false;
  const EVENT_PAGE_SIZE = 100;
  const dateOptions = [
    ["today", "Today"],
    ["tomorrow", "Tomorrow"],
    ["this_week", "This week"],
    ["this_weekend", "This weekend"],
    ["next_week", "Next week"],
    ["this_month", "This month"],
    ["next_month", "Next month"],
    ["all", "All Dates"],
  ];
  const statusOptions = [
    "All Statuses",
    "Draft",
    "Pending",
    "Approved",
    "Published",
    "Disapproved",
    "Cancelled",
    "Rescheduled",
    "Completed",
  ];
  const statusFilterOptions = statusOptions.filter(
    (option) => !["Draft", "Pending"].includes(option),
  );
  const CANONICAL_ORGANIZATIONS = [
    {
      value: "CSC",
      label: "CSC",
      aliases: ["CSC", "Central Student Council", "College Student Council"],
    },
    {
      value: "ACES",
      label: "ACES",
      aliases: ["ACES", "Association of Computer Engineering Students"],
    },
    {
      value: "HRSS",
      label: "HRSS",
      aliases: ["HRSS", "Human Resource Students Society"],
    },
    {
      value: "IBITS",
      label: "IBITS",
      aliases: [
        "IBITS",
        "Institute of Bachelors in Information Technology Studies",
        "Information Technology and Business Intelligence Society",
      ],
    },
    {
      value: "PIIE",
      label: "PIIE",
      aliases: [
        "PIIE",
        "PIEE",
        "Philippine Institute of Industrial Engineers",
        "Philippine Institute of Industrial Engineers PUP Biñan Student Chapter",
      ],
    },
    {
      value: "SMS",
      label: "SMS",
      aliases: ["SMS", "Samahan ng mga Mag-aaral ng Sikolohiya"],
    },
    {
      value: "YES",
      label: "YES",
      aliases: ["YES", "Young Educators' Society"],
    },
  ];
  const categories = [
    "Academic & Learning",
    "Tech & Innovation",
    "Leadership & Career",
    "Sports & Fitness",
    "Music & Entertainment",
    "Orgs & Student Acts",
    "Social Events",
    "Community & Outreach",
    "Competitions",
    "Seminars & Workshops",
    "Arts & Culture",
    "University & Campuses",
  ];
  const requestedSource = (params.get("source") || "").trim();
  const legacySourceFilter =
    /^(all|all org|all sources|all organizations|organizational|pup official|others \/ external)$/i.test(
      requestedSource,
    );
  const state = {
    q: params.get("q") || "",
    source: legacySourceFilter ? "" : requestedSource,
    category: params.get("category") || "",
    date: params.get("date") ||
      (params.get("from") && params.get("to")
        ? `custom:${params.get("from")}:${params.get("to")}`
        : params.has("month") &&
            /^\d{1,2}$/.test(params.get("month")) &&
            Number(params.get("month")) < 12
          ? (() => {
              const year = Number(params.get("year")) || Number(today.slice(0, 4));
              const month = Number(params.get("month"));
              const monthNumber = month + 1;
              const monthKey = `${year}-${String(monthNumber).padStart(2, "0")}`;
              return `custom:${monthKey}-01:${monthKey}-${String(new Date(year, monthNumber, 0).getDate()).padStart(2, "0")}`;
            })()
          : "all"),
    status: normalizeFilterStatus(params.get("status") || ""),
  };
  document.querySelector(".admin-logout").onclick = async (event) => {
    event.preventDefault();
    try {
      await signOut(auth);
    } finally {
      localStorage.removeItem("recovibeAdminId");
      localStorage.removeItem("recovibeAdminProfile");
      location.replace("AdminLogin.html");
    }
  };
  function getApprovalPosition(adminProfile) {
    const labels = {
      org_adv: "Organization Adviser",
      sir_abelida: "Laboratory Head, Property Custodian, Administrative Officer",
      hap: "Head of Academic Programs, QAC Coordinator (HAP)",
      osas: "OSAS",
    };
    const normalize = (value) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    const declared = [
      adminProfile?.approvalStage, adminProfile?.approvalStageKey,
      adminProfile?.assignedApprovalStage, adminProfile?.approverStage,
      adminProfile?.approverKey, adminProfile?.approvalRole,
      adminProfile?.approverRole, adminProfile?.assignedRole,
      adminProfile?.assignedApprover, adminProfile?.adminRole,
      adminProfile?.roleName, adminProfile?.stageKey, adminProfile?.position,
    ].map(normalize);
    const account = normalize(adminProfile?.accountNumber || adminProfile?.accountNo || adminProfile?.account_number || adminProfile?.account_no);
    const keys = ["org_adv", "sir_abelida", "hap", "osas"];
    const aliases = {
      org_adv: ["orgadv", "orgadviser", "organizationadviser", "organizationadvisor", "adviser"],
      sir_abelida: ["sirabelida", "abelida", "abelidas", "laboratoryhead", "propertycustodian", "administrativeofficer", "labhead"],
      hap: ["hap", "headofacademicprograms", "qaccoordinator"],
      osas: ["osas"],
    };
    const stage = keys.find((key) =>
      aliases[key].some((alias) => declared.some((value) => value === alias || value.includes(alias)) || account.includes(alias)),
    );
    return labels[stage] || [adminProfile?.position, adminProfile?.title, adminProfile?.role_title, adminProfile?.approver_role, adminProfile?.approverRole]
      .map((value) => String(value || "").trim())
      .find(Boolean) || "";
  }
  async function loadVerifiedAdminProfile() {
    await authReady;
    if (!auth) throw new Error("Please sign in with an Admin account.");
    await auth.authStateReady();
    const user = auth.currentUser;
    if (!user || !db) throw new Error("Please sign in with an Admin account.");
    const [adminResult, userResult] = await Promise.allSettled([
      getDoc(doc(db, "adminUser", user.uid)),
      getDoc(doc(db, "users", user.uid)),
    ]);
    const adminProfile = adminResult.status === "fulfilled" && adminResult.value.exists()
      ? adminResult.value.data()
      : {};
    const userProfile = userResult.status === "fulfilled" && userResult.value.exists()
      ? userResult.value.data()
      : {};
    if (adminResult.status === "rejected" && userResult.status === "rejected") {
      throw adminResult.reason;
    }
    const verifiedProfile = { ...userProfile, ...adminProfile };
    const role = String(verifiedProfile.role || verifiedProfile.userRole || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (role !== "admin") {
      throw new Error("This account is not authorized to access Admin pages.");
    }
    profile = { ...verifiedProfile, uid: user.uid, email: user.email || "" };
    const name = profile.name || [profile.firstName, profile.middleName, profile.lastName].filter(Boolean).join(" ") || user.displayName || user.email?.split("@")[0] || "";
    document.querySelector("[data-name]").textContent = name.toUpperCase();
    document.querySelector("[data-avatar]").textContent = name
      .trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
    const roleElement = document.querySelector("[data-role]");
    roleElement.textContent = getApprovalPosition(profile);
    roleElement.title = roleElement.textContent;
    return profile;
  }
  function showLoadError(message) {
    toolbar.replaceChildren();
    happeningContent.replaceChildren();
    happeningSection.hidden = true;
    results.innerHTML = `<div class="admin-error" role="alert">${esc(message)} <button class="admin-row-action" id="retryAllEvents" type="button">Try again</button></div>`;
    results.querySelector("#retryAllEvents").addEventListener("click", init);
    window.dispatchEvent(new Event("page-data-ready"));
  }
  function normalizeEventDocuments(documents) {
    const mergedDocuments = new Map(
      documents.map((eventDocument) => [eventDocument.id, eventDocument]),
    );
    additionalPageDocuments.forEach((eventDocument, eventId) => {
      if (!mergedDocuments.has(eventId)) mergedDocuments.set(eventId, eventDocument);
    });
    return [...mergedDocuments.values()]
      .map((eventDocument) => {
        const data = eventDocument.data();
        if (!data || typeof data !== "object") return null;
        const eventDate = eventScheduleDate(data);
        return {
          ...data,
          id: eventDocument.id,
          eventId: eventDocument.id,
          title: data.eventName || data.title || "Untitled event",
          date: eventDate,
          dateISO: eventDate,
          venue: normalizeVenueName(data.venue || data.location || data.venueOther || ""),
          location: normalizeVenueName(data.venue || data.location || data.venueOther || ""),
          organization: data.organization || data.organizerName || data.organizer || "",
          raw: data,
        };
      })
      .filter(Boolean);
  }
  async function loadNextEventPage() {
    eventPageLoading = true;
    eventPageError = "";
    render();
    try {
      const snapshot = await getDocs(query(
        collection(db, "events"),
        orderBy(documentId()),
        startAfter(eventCursor),
        limit(EVENT_PAGE_SIZE),
      ));
      snapshot.docs.forEach((eventDocument) => {
        additionalPageDocuments.set(eventDocument.id, eventDocument);
      });
      eventCursor = snapshot.docs.at(-1) || eventCursor;
      eventHasMore = snapshot.size === EVENT_PAGE_SIZE;
      firestoreEvents = normalizeEventDocuments([...firstPageDocuments.values()]);
    } catch (error) {
      console.error("Could not load the next page of events:", error);
      eventPageError = "More events could not be loaded. Please try again.";
    } finally {
      eventPageLoading = false;
      render();
    }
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
        })[ch],
    );
  }
  function mapsPinMarkup(event, venue) {
    const raw = event?.raw && typeof event.raw === "object" ? event.raw : event;
    const venueText = [venue, raw?.venue, raw?.location].filter(Boolean).join(" ");
    if (!/\boutside\s+pup\b/i.test(venueText)) return "";
    const venueName = String(raw?.customVenueName || raw?.venueName || "").trim();
    const address = String(raw?.outsideVenueLocation || raw?.customVenueAddress || raw?.venueAddress || "").trim();
    const embeddedLocation = venueText.match(/\bLocation:\s*([^)]+)/i)?.[1]?.trim() || "";
    const fallback = /others\s*\|\s*outside\s*pup/i.test(venueText) ? embeddedLocation : "";
    const query = [...new Set([venueName, address, fallback].filter(Boolean))].join(", ");
    if (!query) return "";
    const href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
    return `<a class="student-event-maps-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer" aria-label="Open outside venue in Google Maps" title="Open outside venue in Google Maps"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 10c0 5.5-8 12-8 12S4 15.5 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></svg></a>`;
  }
  function manilaDate(date) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(
      date,
    );
  }
  const ORGANIZATION_FIELDS = [
    "organizationName",
    "organization",
    "orgName",
    "organizerOrganization",
    "organizerOrg",
    "studentOrganization",
    "studentOrg",
    "organizations",
    "studentOrganizations",
    "affiliation",
    "organizationCode",
    "orgCode",
    "organizationId",
    "orgId",
  ];
  const ORGANIZATION_OBJECT_FIELDS = [
    "organizationCode",
    "orgCode",
    "organizationId",
    "orgId",
    "code",
    "organizationName",
    "orgName",
    "name",
    "label",
    "displayName",
    "value",
    "subtitle",
    "aliases",
  ];
  const normalizeOrganizationIdentifier = (value) =>
    String(value || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  const excludedOrganizationIdentifiers = new Set([
    "CAMPUS STUDENT COUNCIL",
    "CAMPUS STUDNET COUNCIL",
    "TEST",
    "EVENT HEAD",
    "JPCS",
    "Junior Philippine Computer Society",
  ].map(normalizeOrganizationIdentifier));
  const organizationAliasKeys = (organization) =>
    new Set(
      [organization.value, ...organization.aliases]
        .map(normalizeOrganizationIdentifier)
        .filter(Boolean),
    );
  let organizationFilterOptions = [
    { value: "", label: "All Org", aliases: new Set() },
    ...CANONICAL_ORGANIZATIONS.map((organization) => ({
      ...organization,
      aliases: organizationAliasKeys(organization),
    })),
  ];

  function collectOrganizationValues(value, results, depth = 0) {
    if (depth > 4 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item) => collectOrganizationValues(item, results, depth + 1));
      return;
    }
    if (typeof value === "object") {
      ORGANIZATION_OBJECT_FIELDS.forEach((field) => {
        collectOrganizationValues(value[field], results, depth + 1);
      });
      return;
    }
    const text = String(value).trim();
    const normalized = normalizeOrganizationIdentifier(text);
    if (
      text &&
      ![
        "eventorganizer",
        "notspecified",
        "na",
        "none",
        "null",
        "undefined",
        "pupofficial",
        "organizational",
        "othersexternal",
        "teacherfaculty",
      ].includes(normalized)
    ) {
      results.push(text);
      text
        .split(/[,;|\/()]/)
        .map((part) => part.trim())
        .filter(Boolean)
        .forEach((part) => results.push(part));
    }
  }

  function eventOrganizationValues(event) {
    const values = [];
    const records = [event.raw, event].filter(
      (record) => record && typeof record === "object",
    );
    records.forEach((record, recordIndex) => {
      ORGANIZATION_FIELDS.forEach((field) => {
        if (recordIndex === 1 && field === "organization" && event.raw && !event.raw.organization) return;
        if (recordIndex === 1 && field === "organizationName" && event.raw) return;
        collectOrganizationValues(record[field], values);
      });
    });
    return [...new Set(values)];
  }

  function eventOrganizationMatchValues(event) {
    const values = eventOrganizationValues(event);
    const fallbackFields = [
      "organizerName",
      "organizer",
      "org",
      "createdByOrg",
      "source",
      "eventSource",
    ];
    [event.raw, event].forEach((record) => {
      if (!record || typeof record !== "object") return;
      fallbackFields.forEach((field) => {
        collectOrganizationValues(record[field], values);
      });
    });
    return [...new Set(values)];
  }

  function updateOrganizationFilterOptions() {
    const allOrganizationsOption = {
      value: "",
      label: "All Org",
      aliases: new Set(),
    };
    const options = CANONICAL_ORGANIZATIONS.map((organization) => ({
      ...organization,
      aliases: organizationAliasKeys(organization),
    }));
    const directoryEntries = Array.isArray(configuredOrganizations)
      ? configuredOrganizations.map((organization) =>
          organization && typeof organization === "object"
            ? organization
            : { code: String(organization || "") },
        )
      : Object.entries(configuredOrganizations || {}).map(([code, organization]) => ({
          code,
          ...(organization && typeof organization === "object"
            ? organization
            : { name: String(organization || "") }),
        }));
    const organizationValueGroups = [
      ...directoryEntries.map((organization) => {
        const values = [];
        collectOrganizationValues(organization, values);
        return values;
      }),
      ...firestoreEvents.map((event) => eventOrganizationValues(event)),
    ];

    organizationValueGroups.forEach((rawValues) => {
      const values = rawValues.filter(
        (value) => !excludedOrganizationIdentifiers.has(normalizeOrganizationIdentifier(value)),
      );
      const aliasKeys = new Set(values.map(normalizeOrganizationIdentifier).filter(Boolean));
      if (!aliasKeys.size) return;

      const existing = options.find(
        (option) =>
          option.value &&
          [...aliasKeys].some((alias) => option.aliases.has(alias)),
      );

      const label =
        values.find((value) => /\s/.test(value) && normalizeOrganizationIdentifier(value).length > 8) ||
        values[0];
      if (!label) return;

      if (existing) {
        aliasKeys.forEach((alias) => existing.aliases.add(alias));
        if (existing.value.startsWith("custom:") &&
          label.length > existing.label.length &&
          /\s/.test(label) &&
          normalizeOrganizationIdentifier(label).length > 8
        ) {
          existing.label = label;
        }
      } else {
        options.push({
          value: `custom:${normalizeOrganizationIdentifier(label)}`,
          label,
          aliases: aliasKeys,
        });
      }
    });

    organizationFilterOptions = [
      allOrganizationsOption,
      ...options.sort((first, second) =>
        first.label.localeCompare(second.label, undefined, { sensitivity: "base" }),
      ),
    ];
  }

  function matchesOrganization(event, selectedOrganization) {
    if (!selectedOrganization) return true;
    const option =
      organizationFilterOptions.find((candidate) => candidate.value === selectedOrganization) ||
      organizationFilterOptions.find((candidate) =>
        candidate.aliases.has(normalizeOrganizationIdentifier(selectedOrganization)),
      );
    const expectedAliases = option?.aliases || new Set([
      normalizeOrganizationIdentifier(selectedOrganization),
    ]);
    return eventOrganizationMatchValues(event).some((value) =>
      expectedAliases.has(normalizeOrganizationIdentifier(value)),
    );
  }
  function timeMins(value) {
    const text = String(value || "").trim();
    let match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text);
    if (match) {
      const hour = Number(match[1]);
      const minute = Number(match[2]);
      if (hour < 1 || hour > 12 || minute > 59) return null;
      return ((hour % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0)) * 60 + minute;
    }
    match = /^(\d{1,2}):(\d{2})$/.exec(text);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return hour <= 23 && minute <= 59 ? hour * 60 + minute : null;
  }
  function eventTimes(event) {
    const parts = String(event.time || "").split(/\s*[-–]\s*/);
    return [
      event.startTime || event.timeStart || parts[0] || "",
      event.endTime || event.timeEnd || parts[1] || "",
    ];
  }
  function dateKey(year, month, day) {
    const timestamp = Date.UTC(year, month - 1, day);
    const parsed = new Date(timestamp);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) return "";
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  function eventScheduleDate(event) {
    const values = [
      event.startDate,
      event.date,
      event.eventDate,
      event.scheduleDate,
      event.dateISO,
    ];
    for (let value of values) {
      if (value?.toDate) value = value.toDate();
      if (typeof value === "number") {
        const parsed = new Date(value < 100000000000 ? value * 1000 : value);
        if (!Number.isNaN(parsed.getTime())) {
          const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Manila",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).formatToParts(parsed);
          const part = (type) => Number(parts.find((item) => item.type === type)?.value);
          const key = dateKey(part("year"), part("month"), part("day"));
          if (key) return key;
        }
        continue;
      }
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) continue;
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Manila",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).formatToParts(value);
        const part = (type) => Number(parts.find((item) => item.type === type)?.value);
        const key = dateKey(part("year"), part("month"), part("day"));
        if (key) return key;
        continue;
      }

      const text = String(value || "").trim();
      if (!text) continue;
      const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T)/.exec(text);
      if (iso) {
        const key = dateKey(Number(iso[1]), Number(iso[2]), Number(iso[3]));
        if (key) return key;
        continue;
      }
      const numeric = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(text);
      if (numeric) {
        let year = Number(numeric[3]);
        if (year < 100) year += year < 50 ? 2000 : 1900;
        const key = dateKey(year, Number(numeric[1]), Number(numeric[2]));
        if (key) return key;
        continue;
      }
      const monthName = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
      if (monthName) {
        const month = new Date(`${monthName[1]} 1, ${monthName[3]}`).getMonth() + 1;
        const key = dateKey(Number(monthName[3]), month, Number(monthName[2]));
        if (month && key) return key;
        continue;
      }
      const parsed = new Date(text);
      if (!Number.isNaN(parsed.getTime())) {
        const key = dateKey(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
        if (key) return key;
      }
    }
    return "";
  }
  function instant(event, which) {
    const date = eventScheduleDate(event),
      time = eventTimes(event)[which],
      mins = timeMins(time);
    if (!date || mins === null) return null;
    return new Date(
      `${date}T${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}:00+08:00`,
    );
  }
  function status(event) {
    const raw = String(event.status || event.approvalStatus || "")
      .toLowerCase()
      .replace(/[ _-]+/g, " ");
    if (["cancelled", "canceled"].includes(raw)) return "Cancelled";
    const end = instant(event, 1),
      start = instant(event, 0);
    if (end && end < now) return "Completed";
    if (event.isRescheduled) return "Rescheduled";
    if (start && end && start <= now && now <= end) return "Happening";
    return "Upcoming";
  }
  function allEvents() {
    return firestoreEvents.filter((event) => {
      const status = String(
        event.status ||
        event.approvalStatus ||
        event.publicationStatus ||
        "",
      ).trim().toLowerCase();
      return status !== "draft" &&
        event.draft !== true &&
        event.isDraft !== true;
    });
  }
  function normalizedStatus(value) {
    const normalized = String(value || "")
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, " ");
    if (normalized === "rejected" || normalized === "disapproved") return "Disapproved";
    if (normalized === "canceled") return "Cancelled";
    if (normalized === "complete") return "Completed";
    if (normalized === "pending approval" || normalized === "pending review") return "Pending";
    return statusOptions.find((option) =>
      option.toLowerCase() === normalized,
    ) || "";
  }
  function normalizeFilterStatus(value) {
    return normalizedStatus(value);
  }
  function eventWorkflowStatuses(event) {
    const statuses = [event.status, event.approvalStatus]
      .map(normalizedStatus)
      .filter(Boolean);
    return statuses.includes("Disapproved") ? ["Disapproved"] : statuses;
  }
  function eventWorkflowStatus(event) {
    const statuses = eventWorkflowStatuses(event);
    return statuses[0] || "";
  }
  function isPendingEvent(event) {
    const statusValues = [
      event.status,
      event.approvalStatus,
      event.approval_status,
      event.adminStatus,
      event.admin_status,
      event.adminApprovalStatus,
      event.approvalState,
      event.approval_state,
      event.reviewStatus,
      event.reviewDecision,
      event.submissionStatus,
      event.workflowStatus,
      event.publicationStatus,
      event.moderationStatus,
      event.eventStatus,
      event.decision,
      event.approval?.approvalStatus,
      event.approval?.status,
      event.approval?.state,
      event.approval?.decision,
      event.admin?.status,
      event.review?.status,
      event.review?.decision,
      event.workflow?.status,
      event.moderation?.status,
      event.approvalData?.status,
      event.approvalData?.approvalStatus,
      event.stageStatus,
      event.currentStageStatus,
      event.approvalStageStatus,
      event.currentApprovalStageStatus,
    ];
    const stageValues = [
      event.stage,
      event.currentStage,
      event.currentApprovalStage,
      event.approvalStage,
    ];
    stageValues.forEach((stage) => {
      if (stage && typeof stage === "object") {
        statusValues.push(stage.status, stage.approvalStatus, stage.state, stage.decision);
      } else {
        statusValues.push(stage);
      }
    });
    const approvalStages = Array.isArray(event.approvalStages)
      ? event.approvalStages
      : event.approvalStages && typeof event.approvalStages === "object"
        ? Object.values(event.approvalStages)
        : [event.approvalStages];
    approvalStages.forEach((stage) => {
      if (stage && typeof stage === "object") {
        statusValues.push(stage.status, stage.approvalStatus, stage.state, stage.decision);
      } else {
        statusValues.push(stage);
      }
    });
    return statusValues.some((value) => normalizedStatus(value) === "Pending");
  }
  function dateFromKey(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    return date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
      ? date
      : null;
  }
  function dateKeyFromDate(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }
  function dateRange(value) {
    const customRange = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(value);
    if (customRange) return [customRange[1], customRange[2]];
    const start = dateFromKey(manilaDate(new Date()));
    if (!start) return null;
    const end = (date, offset) => {
      const result = new Date(date);
      result.setDate(result.getDate() + offset);
      return result;
    };
    if (value === "today") return [today, today];
    if (value === "tomorrow") {
      const tomorrow = dateKeyFromDate(end(start, 1));
      return [tomorrow, tomorrow];
    }
    if (value === "this_week") {
      const sunday = end(start, -start.getDay());
      return [dateKeyFromDate(sunday), dateKeyFromDate(end(sunday, 6))];
    }
    if (value === "this_weekend") {
      const day = start.getDay();
      const saturday = end(start, day === 0 ? -1 : day === 6 ? 0 : 6 - day);
      const weekendStart = day === 0 ? start : saturday;
      return [
        dateKeyFromDate(weekendStart),
        dateKeyFromDate(day === 0 ? start : end(saturday, 1)),
      ];
    }
    if (value === "next_week") {
      const sunday = end(start, 7 - start.getDay());
      return [dateKeyFromDate(sunday), dateKeyFromDate(end(sunday, 6))];
    }
    if (value === "this_month") {
      return [
        dateKeyFromDate(new Date(start.getFullYear(), start.getMonth(), 1)),
        dateKeyFromDate(new Date(start.getFullYear(), start.getMonth() + 1, 0)),
      ];
    }
    if (value === "next_month") {
      return [
        dateKeyFromDate(new Date(start.getFullYear(), start.getMonth() + 1, 1)),
        dateKeyFromDate(new Date(start.getFullYear(), start.getMonth() + 2, 0)),
      ];
    }
    return null;
  }
  function creationTime(event) {
    for (const value of [event.createdAt, event.submittedAt, event.updatedAt]) {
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
    }
    return 0;
  }
  function matches(event) {
    const rawStatus = String(
      event.status ||
      event.approvalStatus ||
      event.publicationStatus ||
      "",
    ).trim().toLowerCase();
    if (rawStatus === "draft" || event.draft === true || event.isDraft === true) {
      return false;
    }
    if (isPendingEvent(event)) return false;
    const date = eventScheduleDate(event),
      workflowStatuses = eventWorkflowStatuses(event),
      query = state.q.trim().toLowerCase();
    const text =
      `${event.title || ""} ${event.organization || event.organizerName || event.organizer || ""} ${event.location || event.venue || ""}`.toLowerCase();
    const range = state.date === "all" ? null : dateRange(state.date);
    const dateMatch =
      state.date === "all" ||
      Boolean(date && range && date >= range[0] && date <= range[1]);
    return (
      (!query || text.includes(query)) &&
      matchesOrganization(event, state.source) &&
      (!state.category ||
        (event.categories || event.category || event.tag || "")
          .toString()
          .toLowerCase()
          .includes(state.category.toLowerCase())) &&
      dateMatch &&
      (!state.status ||
        workflowStatuses.includes(state.status) ||
        (["Cancelled", "Rescheduled", "Completed"].includes(state.status) &&
          !workflowStatuses.includes("Disapproved") &&
          status(event) === state.status))
    );
  }
  function render() {
    datePickerCleanup?.();
    datePickerCleanup = null;
    const activeSearch = toolbar.querySelector("#eventSearch");
    const restoreSearchFocus = document.activeElement === activeSearch;
    const selectionStart = restoreSearchFocus ? activeSearch.selectionStart : null;
    const selectionEnd = restoreSearchFocus ? activeSearch.selectionEnd : null;
    const selectionDirection = restoreSearchFocus ? activeSearch.selectionDirection : null;
    try {
      updateOrganizationFilterOptions();
      const selected = allEvents().filter(matches).sort(
        (first, second) => creationTime(second) - creationTime(first),
      );
      heading.textContent = "All Events";
      document.title = "All Events · RecoVibe";
      happeningSection.hidden = true;
      const canLoadMore = selected.length > shown || eventHasMore;
      toolbar.innerHTML = `<input class="admin-search" id="eventSearch" type="search" placeholder="Search events, organizer or venue" aria-label="Search events" value="${esc(state.q)}">${dropdown("source", "All Org", organizationFilterOptions)}${dropdown("category", "All Categories", ["All Categories", ...sortCategories(categories)])}${dateDropdown()}${dropdown("status", "All Statuses", statusFilterOptions)}<button type="button" id="clearEvents" class="admin-link-button" ${hasFilters() ? "" : "hidden"}>Clear filters</button>`;
      const sections = selected.length
        ? `<div class="admin-event-grid">${selected.slice(0, shown).map(card).join("")}</div>`
        : `<div class="admin-empty">${hasFilters() ? "No events match these filters." : "No events are available."}</div>`;
      results.innerHTML = `${sections}${eventPageError ? `<p class="admin-error" role="alert">${esc(eventPageError)}</p>` : ""}${canLoadMore ? `<div class="admin-section-heading"><button class="admin-row-action" id="loadMore" type="button" ${eventPageLoading ? "disabled" : ""}>${eventPageLoading ? "Loading..." : "Load more"}</button></div>` : ""}`;
      wire();
      if (restoreSearchFocus) {
        const nextSearch = toolbar.querySelector("#eventSearch");
        if (nextSearch) {
          nextSearch.focus({ preventScroll: true });
          if (selectionStart !== null && selectionEnd !== null) {
            nextSearch.setSelectionRange(
              selectionStart,
              selectionEnd,
              selectionDirection || "none",
            );
          }
        }
      }
      root.querySelectorAll("[data-event-view]").forEach(
        (button) =>
          (button.onclick = () => {
            const event = allEvents().find(
              (item) =>
                String(item.eventId || item.id) === button.dataset.eventView,
            );
            if (event) {
              window.RecovibeEventDetails?.open(event, {
                showStatusNotice: false,
                showAction: false,
              });
            }
          }),
      );
      document.querySelector("[data-queue-count]").hidden = true;
    } catch (error) {
      results.innerHTML =
        '<div class="admin-error">Could not load events. <button id="retryEvents" class="admin-row-action">Retry</button></div>';
      results.querySelector("#retryEvents").onclick = render;
    }
  }
  function hasFilters() {
    return Boolean(
      state.q.trim() ||
      state.source ||
      state.category ||
      state.date !== "all" ||
      state.status,
    );
  }
  function card(event) {
    const date = (event.dateISO || event.date || "").slice(0, 10),
      parts = date.split("-"),
      time = eventTimes(event),
      st = status(event),
      displayStatus = eventWorkflowStatus(event) || st;
    const statusClass = displayStatus.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const organizer = event.organizerName || event.organizer || event.organization || "Event Organizer";
    const monthName = date ? new Date(`${date}T00:00:00`).toLocaleDateString("en-US", { month: "short", timeZone: "Asia/Manila" }) : "—";
    const dayNum = parts[2] ? parts[2].replace(/^0+/, '') || parts[2] : "—";
    const venue = normalizeVenueName(event.venueOther || event.location || event.venue || "—");
    return `<article class="admin-event-card"><div class="event-card-header"><div class="event-card-titles"><h3 class="event-card-title">${esc(event.title || "Untitled event")}</h3><p class="event-organizer-text"><strong>Event Organizer:</strong> ${esc(organizer)}</p></div><div class="event-date-tile"><small>${esc(monthName)}</small><strong>${esc(parts[2] || "—")}</strong></div></div><div class="event-card-meta"><span><strong>Date:</strong> ${esc(date || "—")}</span><span><strong>Start:</strong> ${esc(time[0] || "—")}</span><span><strong>End:</strong> ${esc(time[1] || "—")}</span><span><strong>Venue:</strong> ${esc(venue)} ${mapsPinMarkup(event, venue)}</span></div><div class="event-card-bottom"><div class="admin-pills"><span class="admin-status-pill status-${esc(statusClass)}">${esc(displayStatus)}</span></div><button class="admin-row-action" type="button" data-event-view="${esc(event.eventId || event.id)}">View Details</button></div></article>`;
  }
  function dropdown(key, label, options) {
    const current = state[key];
    const normalizedOptions = options.map((option) =>
      typeof option === "string" ? { value: option, label: option } : option,
    );
    const selected =
      normalizedOptions.find(
        (option) => option.value.toLowerCase() === String(current).toLowerCase(),
      ) || normalizedOptions.find((option) =>
        option.aliases?.has(normalizeOrganizationIdentifier(current)),
      ) || normalizedOptions[0];
    return `<div class="admin-filter" data-filter="${key}"><button type="button" aria-haspopup="listbox" aria-expanded="false">${esc(selected.label)}</button><div class="admin-filter-menu" role="listbox" hidden>${normalizedOptions.map((option, index) => `<button type="button" role="option" aria-selected="${option === selected}" data-value="${esc(index === 0 ? "" : option.value)}">${esc(option.label)}</button>`).join("")}</div></div>`;
  }
  function dateFilterLabel(value) {
    const preset = dateOptions.find(([key]) => key === value);
    if (preset) return preset[1];
    const range = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(value);
    if (!range) return "All Dates";
    return range[1] === range[2]
      ? range[1]
      : `${range[1]} – ${range[2]}`;
  }
  function dateDropdown() {
    const customRange = /^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/.exec(state.date);
    const customOption = customRange
      ? `<option value="${esc(state.date)}" selected>${esc(dateFilterLabel(state.date))}</option>`
      : "";
    const options = dateOptions.map(([value, label]) =>
      `<option value="${value}"${state.date === value ? " selected" : ""}>${label}</option>`,
    ).join("");
    return `<div class="admin-date-filter-host"><select id="adminDateFilter" aria-label="Date filter">${options}${customOption}</select></div>`;
  }
  function createDateRangePicker(host, select) {
    const wrapper = document.createElement("div");
    const trigger = document.createElement("button");
    const panel = document.createElement("section");
    wrapper.className = "admin-date-range-picker";
    trigger.className = "admin-date-range-trigger";
    trigger.type = "button";
    trigger.setAttribute("aria-label", "Date filter: All Dates");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-controls", "adminDateRangePanel");
    panel.className = "admin-date-range-panel";
    panel.id = "adminDateRangePanel";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-labelledby", "adminDateRangeTitle");
    panel.innerHTML = `<header class="date-range-header"><h2 id="adminDateRangeTitle">Choose date range</h2><button type="button" class="date-range-close" aria-label="Close date picker">&times;</button></header><div class="date-range-quick" role="group" aria-label="Quick date ranges"></div><div class="date-range-months" aria-label="Choose dates"></div><div class="date-range-fields"><label>From<input type="text" inputmode="numeric" autocomplete="off" placeholder="YYYY-MM-DD" aria-label="Start date"></label><label>To<input type="text" inputmode="numeric" autocomplete="off" placeholder="YYYY-MM-DD" aria-label="End date"></label></div><p class="date-range-error" role="alert" aria-live="polite"></p><footer class="date-range-actions"><button type="button" class="date-range-clear">Clear</button><button type="button" class="date-range-cancel">Cancel</button><button type="button" class="date-range-apply">Apply</button></footer>`;
    wrapper.appendChild(trigger);
    host.appendChild(wrapper);
    document.body.appendChild(panel);

    const startInput = panel.querySelector(".date-range-fields label:first-child input");
    const endInput = panel.querySelector(".date-range-fields label:last-child input");
    const quick = panel.querySelector(".date-range-quick");
    const months = panel.querySelector(".date-range-months");
    const error = panel.querySelector(".date-range-error");
    const pad = (value) => String(value).padStart(2, "0");
    const dateString = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const parseDate = (value) => dateFromKey(String(value || "").trim());
    const todayDate = () => dateFromKey(manilaDate(new Date())) || new Date();
    const rangeFor = (value) => {
      const bounds = dateRange(value);
      if (!bounds) return null;
      return bounds.map(dateFromKey);
    };
    const options = [...select.options]
      .filter((option) => !option.value.startsWith("custom:"))
      .map((option) => ({ value: option.value, label: option.textContent.trim() }));
    let applied = { value: select.value || "all", start: "", end: "" };
    let pending = { ...applied };
    let shownMonth = (() => {
      const date = todayDate();
      return new Date(date.getFullYear(), date.getMonth(), 1);
    })();
    let hoverDate = "";
    let previousBodyOverflow = null;

    function setPending(value, bounds = null) {
      if (value.startsWith("custom:")) {
        const [, start, end] = value.split(":");
        pending = { value: "custom", start, end };
      } else if (bounds) {
        pending = { value, start: dateString(bounds[0]), end: dateString(bounds[1]) };
      } else {
        pending = { value, start: "", end: "" };
      }
      startInput.value = pending.start;
      endInput.value = pending.end;
      const selectedDate = parseDate(pending.start);
      if (selectedDate) shownMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1);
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
      } else if (startDate && endDate && start > end) {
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
      const unchanged = pending.value === applied.value &&
        pending.start === applied.start && pending.end === applied.end;
      panel.querySelector(".date-range-apply").disabled = Boolean(error.textContent) || unchanged;
      quick.querySelectorAll("button").forEach((button) => {
        const active = button.dataset.value === pending.value;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      });
      months.querySelectorAll(".date-range-day").forEach((button) => {
        const value = button.dataset.date;
        const selected = value === pending.start || value === pending.end;
        const previewEnd = pending.end || hoverDate;
        const lower = previewEnd && previewEnd < pending.start ? previewEnd : pending.start;
        const upper = previewEnd && previewEnd < pending.start ? pending.start : previewEnd;
        button.classList.toggle("selected", selected);
        button.classList.toggle("in-range", Boolean(lower && upper && value > lower && value < upper));
        if (selected) button.setAttribute("aria-pressed", "true");
        else button.setAttribute("aria-pressed", "false");
      });
    }

    function renderMonth(monthDate) {
      const year = monthDate.getFullYear();
      const month = monthDate.getMonth();
      const section = document.createElement("section");
      section.className = "date-range-month";
      const title = document.createElement("h3");
      title.className = "date-range-month-title";
      title.textContent = monthDate.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      section.appendChild(title);
      const weekdays = document.createElement("div");
      weekdays.className = "date-range-weekdays";
      weekdays.setAttribute("aria-hidden", "true");
      ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].forEach((label) => {
        const day = document.createElement("span");
        day.textContent = label;
        weekdays.appendChild(day);
      });
      section.appendChild(weekdays);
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
        button.classList.toggle("is-today", value === dateString(todayDate()));
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          if (!pending.start || !parseDate(pending.start) || pending.end) {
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
          months.querySelector(`[data-date="${pending.end || pending.start}"]`)?.focus();
        });
        grid.appendChild(button);
      }
      section.appendChild(grid);
      return section;
    }

    function renderCalendars() {
      months.replaceChildren();
      const previous = document.createElement("button");
      previous.type = "button";
      previous.className = "date-range-month-nav date-range-previous";
      previous.setAttribute("aria-label", "Previous month");
      previous.textContent = "\u2039";
      previous.addEventListener("click", () => {
        shownMonth = new Date(shownMonth.getFullYear(), shownMonth.getMonth() - 1, 1);
        renderCalendars();
        months.querySelector(".date-range-previous")?.focus();
      });
      const next = document.createElement("button");
      next.type = "button";
      next.className = "date-range-month-nav date-range-next";
      next.setAttribute("aria-label", "Next month");
      next.textContent = "\u203a";
      next.addEventListener("click", () => {
        shownMonth = new Date(shownMonth.getFullYear(), shownMonth.getMonth() + 1, 1);
        renderCalendars();
        months.querySelector(".date-range-next")?.focus();
      });
      months.append(
        previous,
        renderMonth(shownMonth),
        renderMonth(new Date(shownMonth.getFullYear(), shownMonth.getMonth() + 1, 1)),
        next,
      );
      syncPicker();
    }

    options.forEach(({ value, label }) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "date-range-quick-option";
      button.dataset.value = value;
      button.textContent = label;
      button.addEventListener("click", () => {
        if (value === "all") setPending(value);
        else setPending(value, rangeFor(value));
      });
      quick.appendChild(button);
    });

    [startInput, endInput].forEach((input) => input.addEventListener("input", () => {
      hoverDate = "";
      const start = startInput.value.trim();
      const end = endInput.value.trim();
      pending = start || end
        ? { value: "custom", start, end }
        : { value: "all", start: "", end: "" };
      const enteredDate = parseDate(start) || parseDate(end);
      if (enteredDate) shownMonth = new Date(enteredDate.getFullYear(), enteredDate.getMonth(), 1);
      renderCalendars();
    }));
    months.addEventListener("pointerover", (event) => {
      const button = event.target.closest(".date-range-day");
      if (!button || !pending.start || pending.end) return;
      hoverDate = button.dataset.date;
      syncPicker();
    });
    months.addEventListener("pointerleave", () => {
      if (!hoverDate) return;
      hoverDate = "";
      syncPicker();
    });

    function triggerLabel(selection) {
      if (selection.value === "all") return "All Dates";
      const preset = options.find((option) => option.value === selection.value);
      if (preset) return preset.label;
      const start = parseDate(selection.start);
      const end = parseDate(selection.end);
      if (start && end) {
        const startLabel = start.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        const endLabel = end.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
        return selection.start === selection.end ? endLabel : `${startLabel} – ${endLabel}`;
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
      const top = rect.bottom + height + margin <= window.innerHeight
        ? rect.bottom + margin
        : rect.top - height - margin;
      panel.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
    }

    function openPicker() {
      pending = { ...applied };
      startInput.value = pending.start;
      endInput.value = pending.end;
      const selectedDate = parseDate(pending.start) || todayDate();
      shownMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1);
      error.textContent = "";
      renderCalendars();
      panel.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      positionPanel();
      panel.querySelector(".date-range-close").focus();
    }

    const onOutsideClick = (event) => {
      if (!panel.hidden && !wrapper.contains(event.target) && !panel.contains(event.target)) {
        closePicker(true);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === "Escape" && !panel.hidden) {
        event.preventDefault();
        closePicker(true);
        return;
      }
      const button = event.target.closest?.(".date-range-day");
      if (!button || !panel.contains(button)) return;
      const [year, month, day] = button.dataset.date.split("-").map(Number);
      const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
      if (!offsets[event.key]) return;
      event.preventDefault();
      const target = new Date(year, month - 1, day + offsets[event.key]);
      const value = dateString(target);
      if (!months.querySelector(`[data-date="${value}"]`)) {
        shownMonth = new Date(target.getFullYear(), target.getMonth(), 1);
        renderCalendars();
      }
      months.querySelector(`[data-date="${value}"]`)?.focus();
    };
    const onViewportChange = () => positionPanel();

    trigger.addEventListener("click", () => panel.hidden ? openPicker() : closePicker(true));
    panel.querySelector(".date-range-close").addEventListener("click", () => closePicker(true));
    panel.querySelector(".date-range-cancel").addEventListener("click", () => closePicker(true));
    panel.querySelector(".date-range-clear").addEventListener("click", () => setPending("all"));
    panel.querySelector(".date-range-apply").addEventListener("click", () => {
      let selection = pending;
      if (pending.value === "custom") {
        selection = validCustomRange();
        if (!selection) {
          syncPicker();
          return;
        }
      }
      applied = { ...selection };
      const value = selection.value === "custom"
        ? `custom:${selection.start}:${selection.end}`
        : selection.value;
      const option = [...select.options].find((item) => item.value === value);
      if (option) option.textContent = triggerLabel(selection);
      else select.add(new Option(triggerLabel(selection), value));
      select.value = value;
      trigger.textContent = triggerLabel(selection);
      trigger.setAttribute("aria-label", `Date filter: ${trigger.textContent}`);
      closePicker(true);
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    document.addEventListener("click", onOutsideClick);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    select.classList.add("date-range-native-select");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;
    host.appendChild(select);
    host.insertBefore(wrapper, select);
    setPending(select.value || "all");
    applied = { ...pending };
    trigger.textContent = triggerLabel(applied);
    trigger.setAttribute("aria-label", `Date filter: ${trigger.textContent}`);

    return () => {
      document.removeEventListener("click", onOutsideClick);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      if (previousBodyOverflow !== null) {
        document.body.style.overflow = previousBodyOverflow;
        previousBodyOverflow = null;
      }
      panel.remove();
    };
  }
  function pushState() {
    const next = new URL(location.href);
    next.searchParams.delete("from");
    next.searchParams.delete("to");
    next.searchParams.delete("month");
    next.searchParams.delete("year");
    Object.entries(state).forEach(([key, value]) => {
      if (value && !(key === "date" && value === "all"))
        next.searchParams.set(key, String(value));
      else next.searchParams.delete(key);
    });
    history.replaceState({}, "", next);
  }
  function wire() {
    root.querySelectorAll(".admin-filter").forEach((filter) => {
      const button = filter.querySelector("button[aria-haspopup]"),
        menu = filter.querySelector("[role=listbox]");
      button.onclick = () => {
        const open = menu.hidden;
        root
          .querySelectorAll(".admin-filter-menu")
          .forEach((item) => (item.hidden = true));
        root
          .querySelectorAll("[aria-haspopup=listbox]")
          .forEach((item) => item.setAttribute("aria-expanded", "false"));
        menu.hidden = !open;
        button.setAttribute("aria-expanded", String(open));
        if (open) menu.querySelector("[role=option]")?.focus();
      };
      menu.addEventListener("click", (event) => {
        const option = event.target.closest("[role=option]");
        if (!option) return;
        state[filter.dataset.filter] = option.dataset.value;
        shown = 10;
        pushState();
        render();
      });
      menu.addEventListener("keydown", (event) => {
        const options = [...menu.querySelectorAll("[role=option]")];
        const index = options.indexOf(document.activeElement);
        if (event.key === "Escape") {
          menu.hidden = true;
          button.setAttribute("aria-expanded", "false");
          button.focus();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          options[
            Math.max(
              0,
              Math.min(
                options.length - 1,
                index + (event.key === "ArrowDown" ? 1 : -1),
              ),
            )
          ]?.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          document.activeElement.click();
        }
      });
    });
    const dateHost = toolbar.querySelector(".admin-date-filter-host");
    const dateSelect = dateHost?.querySelector("#adminDateFilter");
    if (dateHost && dateSelect) {
      datePickerCleanup = createDateRangePicker(dateHost, dateSelect);
      dateSelect.addEventListener("change", () => {
        state.date = dateSelect.value || "all";
        shown = 10;
        pushState();
        render();
        toolbar.querySelector(".admin-date-range-trigger")?.focus({ preventScroll: true });
      });
    }
    root.querySelector("#clearEvents").onclick = () => {
      Object.keys(state).forEach(
        (key) =>
          (state[key] =
            key === "date"
              ? "all"
              : key === "source"
                ? ""
                : ""),
      );
      pushState();
      shown = 10;
      render();
    };
    root.querySelector("#loadMore")?.addEventListener("click", async () => {
      if (eventPageLoading) return;
      shown += 10;
      if (shown >= firestoreEvents.length && eventHasMore) {
        await loadNextEventPage();
      } else {
        render();
      }
    });
  }
  root.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.id !== "eventSearch") return;
    state.q = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      shown = 10;
      pushState();
      render();
    }, 300);
  });
  root.addEventListener(
    "click",
    (event) => {
      const option = event.target.closest('[role="option"]');
      if (
        option?.getAttribute("aria-selected") === "true" &&
        option.dataset.value
      )
        option.dataset.value = "";
    },
    true,
  );
  root.addEventListener("keydown", (event) => {
    const button = event.target.closest('button[aria-haspopup="listbox"]');
    if (button && ["ArrowDown", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      const menu = button.nextElementSibling;
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      menu.querySelector('[role="option"]')?.focus();
      return;
    }
    const menu = event.target.closest('[role="listbox"]');
    if (!menu) return;
    const options = [...menu.querySelectorAll('[role="option"]')];
    const index = options.indexOf(document.activeElement);
    if (event.key === "Escape") {
      menu.hidden = true;
      menu.previousElementSibling?.setAttribute("aria-expanded", "false");
      menu.previousElementSibling?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      options[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      options.at(-1)?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      options[
        Math.max(
          0,
          Math.min(
            options.length - 1,
            index + (event.key === "ArrowDown" ? 1 : -1),
          ),
        )
      ]?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      document.activeElement.click();
    }
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".admin-filter"))
      root.querySelectorAll(".admin-filter-menu").forEach((menu) => {
        menu.hidden = true;
        menu.previousElementSibling?.setAttribute("aria-expanded", "false");
      });
  });
  async function init() {
    clearTimeout(loadTimer);
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    firestoreEvents = [];
    firstPageDocuments = new Map();
    additionalPageDocuments.clear();
    eventCursor = null;
    eventHasMore = false;
    eventPageLoading = false;
    eventPageError = "";
    if (!isFirebaseConfigured || !db) {
      showLoadError("Event data is unavailable. Please check your connection and try again.");
      return;
    }
    toolbar.replaceChildren();
    happeningContent.replaceChildren();
    happeningSection.hidden = true;
    results.innerHTML = '<div class="admin-loading">Loading events...</div>';
    loadExpired = false;
    loadTimer = setTimeout(() => {
      loadExpired = true;
      unsubscribeEvents?.();
      showLoadError("Could not load events in time. Please check your connection and try again.");
    }, 9000);
    try {
      await loadVerifiedAdminProfile();
      if (loadExpired) return;
    } catch (error) {
      clearTimeout(loadTimer);
      loadTimer = null;
      loadExpired = false;
      if (!auth?.currentUser) {
        location.replace("AdminLogin.html");
        return;
      }
      console.error("Could not verify Admin access:", error);
      showLoadError("Could not verify your Admin access. Please try again.");
      return;
    }
    try {
      const settingsSnapshot = await getDoc(doc(db, "system_settings", "global_config"));
      const organizations = settingsSnapshot.exists()
        ? settingsSnapshot.data()?.organizations
        : [];
      configuredOrganizations = Array.isArray(organizations) ||
        (organizations && typeof organizations === "object")
        ? organizations
        : [];
    } catch (error) {
      console.error("Could not load the organization directory:", error);
      configuredOrganizations = [];
    }
    if (loadExpired) return;
    unsubscribeEvents?.();
    unsubscribeEvents = onSnapshot(
      query(
        collection(db, "events"),
        orderBy(documentId()),
        limit(EVENT_PAGE_SIZE),
      ),
      (snapshot) => {
      if (loadExpired) return;
      clearTimeout(loadTimer);
      loadTimer = null;
      loadExpired = false;
      firstPageDocuments = new Map(
        snapshot.docs.map((eventDocument) => [eventDocument.id, eventDocument]),
      );
      if (!additionalPageDocuments.size) {
        eventCursor = snapshot.docs.at(-1) || null;
        eventHasMore = snapshot.size === EVENT_PAGE_SIZE;
      }
      firestoreEvents = normalizeEventDocuments([...firstPageDocuments.values()]);
        render();
        window.dispatchEvent(new Event("page-data-ready"));
      },
      (error) => {
        if (loadExpired) return;
        clearTimeout(loadTimer);
        loadTimer = null;
        loadExpired = false;
        console.error("Unable to load all events:", error);
        showLoadError("Could not load events. Please check your connection and try again.");
      },
    );
  }
  window.addEventListener("beforeunload", () => {
    clearTimeout(loadTimer);
    unsubscribeEvents?.();
  }, { once: true });
  init();
})();
