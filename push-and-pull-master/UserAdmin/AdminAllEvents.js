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
  let firestoreEvents = [];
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
  const sources = [
    "PUP Official",
    "Organizational",
    "Others / External",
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
  const state = {
    q: params.get("q") || "",
    source: params.get("source") || "",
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
  if (
    /\bcsc\b/i.test(state.source) ||
    /campus student council|central student council/i.test(state.source)
  ) {
    state.source = "Organizational";
  }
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
  function manilaDate(date) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(
      date,
    );
  }
  function normalizeSource(source) {
    const value = String(source || "").trim().toLowerCase();
    if (
      /\bcsc\b/.test(value) ||
      value.includes("campus student council") ||
      value.includes("central student council")
    )
      return "Organizational";
    if (/organization|organizational|ibits|event organizer|organizer/.test(value))
      return "Organizational";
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
  function sourceGroups(...sources) {
    const value = sources.map((source) => String(source || "").trim()).filter(Boolean).join(" ");
    const normalized = normalizeSource(value);
    if (normalized !== "Organizational") return [normalized];
    return ["Organizational", "Others / External"];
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
    return firestoreEvents;
  }
  function capacity(event) {
    const value =
      event.capacity ?? event.maxCapacity ?? event.maxSlots ?? event.slots;
    if (event.capacityMode === "N/A" || value == null || value === "") {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : null;
  }
  function openSlots(event) {
    const total = capacity(event);
    if (event.capacityMode === "N/A" || total === null) return null;
    const registeredCount = Math.max(
      0,
      Math.floor(Number(event.registeredCount) || 0),
    );
    return Math.max(0, Math.min(total, total - registeredCount));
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
    const start = dateFromKey(today);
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
    const date = eventScheduleDate(event),
      workflowStatuses = eventWorkflowStatuses(event),
      query = state.q.trim().toLowerCase();
    const text =
      `${event.title || ""} ${event.organization || event.organizerName || event.organizer || ""} ${event.location || event.venue || ""}`.toLowerCase();
    const range = state.date === "all" ? null : dateRange(state.date);
    const dateMatch =
      state.date === "all" ||
      Boolean(date && range && date >= range[0] && date <= range[1]);
    const sources = sourceGroups(
      event.source,
      event.eventSource,
      event.organization,
      event.organizationName,
      event.organizerName,
    );
    return (
      (!query || text.includes(query)) &&
      (!state.source || sources.includes(state.source)) &&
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
    const activeSearch = toolbar.querySelector("#eventSearch");
    const restoreSearchFocus = document.activeElement === activeSearch;
    const selectionStart = restoreSearchFocus ? activeSearch.selectionStart : null;
    const selectionEnd = restoreSearchFocus ? activeSearch.selectionEnd : null;
    const selectionDirection = restoreSearchFocus ? activeSearch.selectionDirection : null;
    try {
      const selected = allEvents().filter(matches).sort(
        (first, second) => creationTime(second) - creationTime(first),
      );
      heading.textContent = "All Events";
      document.title = "All Events · RecoVibe";
      happeningSection.hidden = true;
      const canLoadMore = selected.length > shown || eventHasMore;
      toolbar.innerHTML = `<input class="admin-search" id="eventSearch" type="search" placeholder="Search events, organizer or venue" aria-label="Search events" value="${esc(state.q)}">${dropdown("source", "All Sources", ["All Sources", ...sources])}${dropdown("category", "All Categories", ["All Categories", ...categories])}${dateDropdown()}${dropdown("status", "All Statuses", statusOptions)}<button type="button" id="clearEvents" class="admin-link-button" ${hasFilters() ? "" : "hidden"}>Clear filters</button>`;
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
            if (event) window.RecovibeEventDetails?.open(event);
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
      caps = capacity(event),
      open = openSlots(event),
      st = status(event),
      workflowStatus = eventWorkflowStatus(event);
    const cats = Array.isArray(event.categories)
      ? event.categories
      : [event.category || event.tag || "General"];
    const chips = [
      st === "Happening" ? '<span class="admin-chip chip-happening">Happening</span>' : "",
      st === "Cancelled" ? '<span class="admin-chip chip-cancelled">Cancelled</span>' : "",
      st === "Completed" ? '<span class="admin-chip chip-completed">Completed</span>' : "",
      event.isRescheduled && st !== "Completed" && workflowStatus !== "Rescheduled"
        ? '<span class="admin-chip">Rescheduled</span>'
        : "",
      workflowStatus && workflowStatus !== st
        ? `<span class="admin-chip admin-workflow-chip">${esc(workflowStatus)}</span>`
        : "",
      open === 0 ? '<span class="admin-chip chip-full">Full</span>' : "",
    ].filter(Boolean);
    const organizer = event.organizerName || event.organizer || event.organization || "Event Organizer";
    const monthName = date ? new Date(`${date}T00:00:00`).toLocaleDateString("en-US", { month: "short", timeZone: "Asia/Manila" }) : "—";
    const dayNum = parts[2] ? parts[2].replace(/^0+/, '') || parts[2] : "—";
    return `<article class="admin-event-card"><div class="event-card-header"><div class="event-card-titles"><h3 class="event-card-title">${esc(event.title || "Untitled event")}</h3><p class="event-organizer-text"><strong>Event Organizer:</strong> ${esc(organizer)}</p><p class="event-source-text"><strong>Source:</strong> ${esc(normalizeSource(eventSourceText(event)))}</p></div><div class="event-date-tile"><small>${esc(monthName)}</small><strong>${esc(parts[2] || "—")}</strong></div></div><div class="event-card-meta"><span><strong>Date:</strong> ${esc(date || "—")}</span><span><strong>Start:</strong> ${esc(time[0] || "—")}</span><span><strong>End:</strong> ${esc(time[1] || "—")}</span><span><strong>Venue:</strong> ${esc(normalizeVenueName(event.venueOther || event.location || event.venue || "—"))}</span><span style="grid-column: 1 / -1;"><strong>Capacity:</strong> ${caps === null ? "No capacity limit" : `${open} out of ${caps} Slots are Open`}</span></div><div class="event-card-bottom"><div class="admin-pills">${cats.map((category) => `<span class="admin-category-pill">${esc(category)}</span>`).join("")} ${chips.join(" ")}</div><button class="admin-row-action" type="button" data-event-view="${esc(event.eventId || event.id)}">View Details</button></div></article>`;
  }
  function dropdown(key, label, options) {
    const current = state[key];
    const selected =
      options.find(
        (option) => option.toLowerCase() === String(current).toLowerCase(),
      ) || options[0];
    return `<div class="admin-filter" data-filter="${key}"><button type="button" aria-haspopup="listbox" aria-expanded="false">${esc(current || selected)}</button><div class="admin-filter-menu" role="listbox" hidden>${options.map((option) => `<button type="button" role="option" aria-selected="${option === selected}" data-value="${esc(option === options[0] ? "" : option)}">${esc(option)}</button>`).join("")}</div></div>`;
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
    const activeRange = dateRange(state.date);
    const label = dateFilterLabel(state.date);
    const options = dateOptions.map(([value, label]) =>
      `<button type="button" role="option" aria-selected="${state.date === value}" data-value="${value === "all" ? "" : value}">${label}</button>`,
    ).join("");
    return `<div class="admin-filter admin-date-filter" data-filter="date"><button type="button" aria-haspopup="listbox" aria-expanded="false" aria-label="Date filter: ${esc(label)}">${esc(label)}</button><div class="admin-filter-menu" role="listbox" hidden>${options}<div class="admin-date-range"><label>From<input type="date" data-date-from value="${esc(customRange?.[1] || activeRange?.[0] || "")}"></label><label>To<input type="date" data-date-to value="${esc(customRange?.[2] || activeRange?.[1] || "")}"></label><button type="button" data-date-apply>Apply</button></div></div></div>`;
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
        const applyDate = event.target.closest("[data-date-apply]");
        if (applyDate) {
          const fromInput = filter.querySelector("[data-date-from]");
          const toInput = filter.querySelector("[data-date-to]");
          const from = fromInput.value;
          const to = toInput.value;
          const start = from || to;
          const end = to || from;
          fromInput.setCustomValidity("");
          if (start && end && (!dateFromKey(start) || !dateFromKey(end) || start > end)) {
            fromInput.setCustomValidity("Enter a valid date range.");
            fromInput.reportValidity();
            return;
          }
          state.date = start ? `custom:${start}:${end}` : "all";
          menu.hidden = true;
          button.setAttribute("aria-expanded", "false");
          shown = 10;
          pushState();
          render();
          return;
        }
        const option = event.target.closest("[role=option]");
        if (!option) return;
        const key = filter.dataset.filter;
        if (key === "date") {
          state.date = option.dataset.value || "all";
        } else {
          state[key] = option.dataset.value;
        }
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
    root.querySelector("#clearEvents").onclick = () => {
      Object.keys(state).forEach(
        (key) =>
          (state[key] =
            key === "date" ? "all" : ""),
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
