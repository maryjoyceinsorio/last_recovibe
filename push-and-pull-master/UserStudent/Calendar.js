import { fetchMonthHolidays } from "../holidayService.js";
import { normalizeVenueName } from "../venueNames.js";
import { auth, db } from "./firebaseConfig.js";
import {
  clearCachedStudentProfile,
  loadStudentProfile,
  renderStudentSidebar,
} from "./studentIdentity.js";
import {
  getStudentEventCancellationReason,
  isEventVisibleToStudent,
  isStudentEventCancelled,
  isStudentEventPublished,
  isStudentEventStatus,
  STUDENT_EVENT_QUERY_STATUSES,
} from "./eventAudience.js";
import {
  clampEventDateRangeToGrid,
  getEventDateRange,
} from "./calendarDateRange.mjs";
import {
  CALENDAR_EVENT_OVERRIDES_KEY,
  isCalendarEventActive,
  readCalendarEventOverrides,
} from "../calendarEventVisibility.mjs";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  limit,
  onSnapshot,
  query,
  where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

(() => {
  const monthNames = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  let firestoreEvents = [];
  let holidayEvents = [];
  let events = [];
  let studentProfile = {};
  let eventsUnsubscribe = null;
  let authUnsubscribe = null;
  let currentStudentUid = "";
  let eventLoadError = "";
  let profileLoadError = "";
  let holidayLoadError = "";
  let eventsLoading = true;
  let calendarEventsReady = false;
  let calendarEventLimitReached = false;
  let calendarPageReady = false;
  function signalCalendarPageReady() {
    if (calendarPageReady || !calendarEventsReady) return;
    calendarPageReady = true;
    window.dispatchEvent(new Event("page-data-ready"));
  }
  let disposed = false;
  let authRequestSequence = 0;
  let holidayRequestSequence = 0;
  const state = {
    date: new Date(),
  };
  const monthSelect = document.getElementById("calMonthSelect");
  const yearSelect = document.getElementById("calYearSelect");
  const calendarDays = document.getElementById("calFullDays");
  const modal = document.getElementById("organizerModalOverlay");
  const dayModal = document.getElementById("organizerDayOverlay");
  const upcomingPanel = document.querySelector(".upcoming-panel");
  const todayButton = document.querySelector(".cal-toggle");
  const resetButton = document.querySelector(".filter-reset");
  const statusElement = document.createElement("div");
  statusElement.id = "calendarDataStatus";
  statusElement.setAttribute("role", "status");
  statusElement.setAttribute("aria-live", "polite");
  statusElement.hidden = true;
  calendarDays.parentNode.insertBefore(statusElement, calendarDays);

  const manilaDateKey = (date) => {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const part = (type) => parts.find((item) => item.type === type)?.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  };
  const dateFromISO = (iso) => {
    if (!iso) return null;
    const [year, month, day] = iso.split("-").map(Number);
    return new Date(year, month - 1, day, 12);
  };
  state.date = dateFromISO(manilaDateKey(new Date())) || state.date;
  if (state.date.getFullYear() < 2025) state.date = new Date(2025, 0, 1);
  const todayISO = () => manilaDateKey(new Date());

  function normalizeCalendarEvent(id, data) {
    const raw = data || {};
    const calendarDateRange = getEventDateRange(raw);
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
      const registrationDate =
        raw.registrationStart ?? raw.registration_start ??
        raw.registrationStartDate ?? raw.registration_start_date;
      const registrationTime =
        raw.registrationStartTime ?? raw.registration_start_time;
      const explicitStartAt =
        raw.registrationStartAt != null && raw.registrationStartAt !== ""
          ? Number(raw.registrationStartAt)
          : NaN;
      const hasSeparateStart =
        raw.registrationStartAt != null && raw.registrationStartAt !== "" ||
        registrationDate != null && registrationDate !== "" ||
        registrationTime != null && registrationTime !== "";
      if (Number.isFinite(explicitStartAt)) {
        registrationStartAt = explicitStartAt;
      } else if (hasSeparateStart) {
        if (registrationDate instanceof Date) {
          registrationStartAt = registrationDate.getTime();
        } else if (typeof registrationDate?.toDate === "function") {
          registrationStartAt = registrationDate.toDate().getTime();
        } else if (typeof registrationDate?.toMillis === "function") {
          registrationStartAt = registrationDate.toMillis();
        } else if (Number.isFinite(registrationDate?.seconds)) {
          registrationStartAt = registrationDate.seconds * 1000;
        } else {
          let registrationText = String(registrationDate || "").trim();
          const timeText = String(registrationTime || "").trim();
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
        registrationStartAt = calendarDateRange?.start?.getTime() ?? NaN;
      }
    } catch (error) {
      console.warn("Could not parse calendar event registration start:", error);
    }
    let start = calendarDateRange
      ? manilaDateKey(calendarDateRange.start)
      : "";
    let end = calendarDateRange
      ? manilaDateKey(calendarDateRange.end)
      : "";

    // --- SAFETY GUARD PARA SA CORRUPTED / OVERFLOW DATES ---
    if (start && end) {
      const startMs = new Date(start).getTime();
      const endMs = new Date(end).getTime();
      const diffDays = Math.round((endMs - startMs) / (1000 * 60 * 60 * 24));
      
      // Kung lumampas ng 14 na araw o inverted ang petsa, piliting maging 1-day event
      if (diffDays > 14 || diffDays < 0) {
        end = start;
      }
    }

    const normalized = {
      ...raw,
      id: String(id || raw.id || raw.eventId || ""),
      eventId: String(id || raw.eventId || raw.id || ""),
      title: raw.title || raw.eventName || raw.name || "Untitled event",
      status: isStudentEventCancelled(raw)
        ? "cancelled"
        : raw.status || raw.publicationStatus || "",
      category: raw.category || raw.categories || raw.tag || "",
      targetAudience: raw.targetAudience || raw.target_audience ||
        raw.audienceType || raw.audience_type || raw.audience || "",
      dateISO: start,
      endDateISO: end,
      calendarDateRange,
      source: raw.source || raw.eventSource || raw.category || raw.organization ||
        raw.organizerName || "",
      time: raw.time ||
        [raw.timeStart || raw.startTime, raw.timeEnd || raw.endTime]
          .filter(Boolean)
          .join(" - ") ||
        "Time TBA",
      capacity: capacityValue === undefined || Number(capacityValue) <= 0
        ? null
        : Number(capacityValue),
      maxCapacity: capacityValue === undefined || Number(capacityValue) <= 0
        ? null
        : Number(capacityValue),
      capacityMode:
        capacityValue === undefined || Number(capacityValue) <= 0
          ? raw.capacityMode || "N/A"
          : raw.capacityMode && raw.capacityMode !== "N/A"
            ? raw.capacityMode
            : "Limited",
      registeredCount,
      expectedParticipants,
      registrationStart,
      registrationStartDate:
        raw.registrationStartDate ?? raw.registration_start_date ?? "",
      registrationStartTime,
      registrationStartAt,
      location: normalizeVenueName(raw.location || raw.venue || raw.venueOther || ""),
    };
    return normalized;
  }

  function eventDateRange(event) {
    return event.calendarDateRange || getEventDateRange(event);
  }

  function eventOccursOn(event, iso) {
    const range = eventDateRange(event);
    return Boolean(
      range && manilaDateKey(range.start) <= iso && iso <= manilaDateKey(range.end),
    );
  }

  function eventIdentity(event) {
    const id = String(event.id || event.eventId || "");
    if (id) return id;
    const range = eventDateRange(event);
    return `${event.title || ""}:${manilaDateKey(range?.start)}:${manilaDateKey(range?.end)}`;
  }

  function updateDataStatus() {
    const hasError = Boolean(eventLoadError || profileLoadError || holidayLoadError);
    const message = eventsLoading
      ? "Loading calendar events…"
      : eventLoadError || profileLoadError || holidayLoadError ||
        (calendarEventLimitReached
          ? "Showing a limited calendar set. Open Events to browse the full paginated list."
          : "");
    statusElement.hidden = !message;
    statusElement.textContent = message;
    statusElement.className = message
      ? eventsLoading
        ? "calendar-data-status is-loading"
        : hasError
          ? "calendar-data-status is-error"
          : "calendar-data-status is-warning"
      : "calendar-data-status";
    statusElement.setAttribute(
      "role",
      eventsLoading ? "status" : hasError ? "alert" : "status",
    );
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

  function bindCalendarFilters() {
    const filterPanel = document.querySelector(".filter-panel");
    if (!filterPanel || filterPanel.dataset.calendarFiltersBound === "true") return;
    filterPanel.dataset.calendarFiltersBound = "true";
    filterPanel.querySelectorAll(".filter-option input").forEach((input) => {
      input.addEventListener("change", renderCalendar);
    });
  }

  function eventSource(event) {
    const rawSources = [
      event.category,
      event.categories,
      event.eventSource,
      event.source,
      event.organization,
      event.organizer,
      event.organizerName,
      event.tag,
      event.calendarSource,
      event.calendarName,
      event.feedSource,
      event.origin,
      event.campus,
    ].flatMap((value) => Array.isArray(value) ? value : [value])
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    const normalizedSources = rawSources.map((source) =>
      source.normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toLowerCase(),
    );
    const titleSources = [event.title, event.eventName, event.name]
      .flatMap((value) => Array.isArray(value) ? value : [value])
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .map((source) => source.normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim()
        .toLowerCase());
    const allSources = [...normalizedSources, ...titleSources];

    const sourceText = allSources.join(" ");
    if (
      sourceText.includes("pup") &&
      /\b(?:sta\.?\s*mesa|santa\s+mesa)\b/.test(sourceText)
    ) return "PUP Official";
    if (allSources.some((source) => source.includes("holiday"))) return "Holiday";
    if (allSources.some((source) =>
      /(^|[^a-z])csc([^a-z]|$)/.test(source) ||
      source.includes("campus student council") ||
      source.includes("central student council"),
    )) return "Organizational";
    if (allSources.some((source) => source.includes("binan"))) {
      return "PUP Biñan Campus";
    }
    const hasOrganizationalCategory = allSources.some((source) =>
      source.includes("organization") ||
      source.includes("organizational") ||
      source.includes("event organizer") ||
      source.includes("orgs & student acts") ||
      /(^|[^a-z0-9])(ibits|aces|jpcs|pice|iie|piie|hrss|sms|yes|jma|jphia|pasoa|chrms|cites)(?=$|[^a-z0-9])/i.test(source),
    );
    if (hasOrganizationalCategory) return "Organizational";
    if (
      normalizedSources.some((source) => source.includes("pup")) ||
      allSources.some((source) =>
        source.includes("official") ||
        source.includes("cite") ||
        source.includes("teacher") ||
        source.includes("faculty"),
      )
    ) return "PUP Official";
    return null;
  }

  function eventSourceGroups(event) {
    const category = eventSource(event);
    return category ? [category] : [];
  }

  function isHolidayEvent(event) {
    if (!event) return false;
    const id = String(event.id || event.eventId || "");
    const src = String(event.source || event.eventSource || "").toLowerCase();
    const cat = String(event.category || "").toLowerCase();
    return (
      event.isHoliday === true ||
      id.startsWith("holiday:") ||
      eventSource(event) === "Holiday" ||
      src.includes("holiday") ||
      cat.includes("holiday")
    );
  }

  function eventDotClass(event) {
    const src = eventSource(event);
    return (
      {
        "PUP Official": "official",
        "PUP Biñan Campus": "binan",
        Organizational: "organizational",
        Holiday: "holiday",
      }[src] || ""
    );
  }

  function visibleEvents() {
    const filterPanel = document.querySelector(".filter-panel");
    const visibilityOverrides = readCalendarEventOverrides();
    const checked = filterPanel
      ? [...filterPanel.querySelectorAll(".filter-option input")]
          .filter((input) => input.checked)
          .map((input) => input.dataset.source)
      : [];
    return events.filter((event) => {
      const holiday = isHolidayEvent(event);
      const isCancelled = isStudentEventCancelled(event);
      if (!isCalendarEventActive(event, visibilityOverrides) && !isCancelled) {
        return false;
      }
      if (!holiday && !isStudentEventStatus(event.status || event.publicationStatus)) {
        return false;
      }
      if (!holiday && !isStudentEventPublished(event) && !isCancelled) {
        return false;
      }
      if (!holiday && !isEventVisibleToStudent(event, studentProfile)) {
        return false;
      }
      if (!eventSourceGroups(event).some((category) => checked.includes(category))) {
        return false;
      }
      if (!eventDateRange(event)) {
        return false;
      }
      return true;
    });
  }

  function getUpcomingEvents(visible = visibleEvents(), currentMonthOnly = false) {
    const today = todayISO();
    const currentMonth = today.slice(0, 7);
    const uniqueEvents = new Map();
    visible.forEach((event) => {
      const key = eventIdentity(event);
      if (!uniqueEvents.has(key)) uniqueEvents.set(key, event);
    });
    return [...uniqueEvents.values()]
      .filter((event) => {
        const range = eventDateRange(event);
        if (!range || manilaDateKey(range.end) < today) return false;
        if (!isHolidayEvent(event)) {
          const statuses = [
            event.status,
            event.eventStatus,
            event.event_status,
            event.publicationStatus,
            event.publication_status,
          ].map((value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, ""));
          if (statuses.includes("ongoing") || range.start.getTime() <= Date.now()) {
            return false;
          }
        }
        if (!currentMonthOnly) return true;
        const start = manilaDateKey(range.start);
        const upcomingDate = start < today ? today : start;
        return upcomingDate.slice(0, 7) === currentMonth;
      })
      .sort((first, second) => {
        const firstRange = eventDateRange(first);
        const secondRange = eventDateRange(second);
        return firstRange.start.getTime() - secondRange.start.getTime() ||
          String(first.title).localeCompare(String(second.title));
      });
  }

  function buildUpcomingList(visible) {
    if (!upcomingPanel) return;

    const upcoming = getUpcomingEvents(visible, true);
    const allUpcoming = getUpcomingEvents(visible);
    const moreButton = allUpcoming.length > 5
      ? '<button class="upcoming-more" type="button" data-upcoming-more>See All Upcoming Events</button>'
      : "";

    if (!upcoming.length) {
      upcomingPanel.innerHTML = [
        "<h3>Upcoming Events</h3>",
        '<div class="upcoming-empty">No upcoming events or holidays.</div>',
        moreButton,
      ].join("");
      return;
    }

    upcomingPanel.innerHTML = [
      "<h3>Upcoming Events</h3>",
      `<div class="upcoming-list">${upcoming.slice(0, 5).map((event) => {
        const range = eventDateRange(event);
        const startDate = manilaDateKey(range.start);
        const date = dateFromISO(
          startDate < todayISO() ? todayISO() : startDate,
        );
        const month = date
          ? date.toLocaleDateString("en-US", { month: "short" }).toUpperCase()
          : "TBA";
        const day = date ? date.getDate() : "";
        const sourceLabel = eventSource(event);
        const categoryClass = `dot-${eventDotClass(event)}`;
        const cancelledLabel = isStudentEventCancelled(event)
          ? '<span class="calendar-event-cancelled">Cancelled</span>'
          : "";
        if (isHolidayEvent(event)) {
          return `
            <div class="upcoming-item upcoming-item--holiday" style="cursor: default;" aria-label="${escape(event.title || "Holiday")} (${escape(sourceLabel)})">
              <div class="upcoming-date ${categoryClass}"><span>${day}</span><small>${month}</small></div>
              <div class="upcoming-copy">
                <strong title="${escape(event.title || "Holiday")}">${escape(event.title || "Holiday")}</strong>
                <span>${escape(sourceLabel)}</span>
              </div>
            </div>
          `;
        }
        const selectable = isSelectableEvent(event);
        return `
          <div class="upcoming-item" ${selectable ? `data-event-id="${escape(event.id || event.eventId || "")}" tabindex="0" role="button"` : 'aria-disabled="true" style="cursor:default;"'}>
            <div class="upcoming-date ${categoryClass}"><span>${day}</span><small>${month}</small></div>
            <div class="upcoming-copy">
              <strong title="${escape(event.title || "Untitled event")}">${escape(event.title || "Untitled event")}</strong>
              ${cancelledLabel}
              <span>${escape(sourceLabel)}</span>
            </div>
          </div>
        `;
      }).join("")}</div>`,
      moreButton,
    ].join("");
  }

  function openRemainingUpcoming() {
    openEventList("All upcoming events", getUpcomingEvents(), undefined, true);
  }

  function openEventList(
    listTitle,
    listedEvents,
    iso,
    showStartDate = false,
    academicEntries = [],
  ) {
    const dayTitle = document.getElementById("organizerDayTitle");
    const dayList = document.getElementById("organizerDayList");
    dayTitle.textContent = listTitle;
    const openDayHeader = iso
      ? `<div style="display:flex; justify-content:flex-end; margin-bottom:10px;"><a href="Events.html?from=${encodeURIComponent(iso)}&to=${encodeURIComponent(iso)}" class="btn-open-day" style="font-size:12px; font-weight:600; color:var(--maroon-700, #7a1f2e); text-decoration:underline;" title="Open this day in Events">Open day &rarr;</a></div>`
      : "";
    const eventRows = listedEvents.map((event) => {
      const range = eventDateRange(event);
      const startDate = range ? dateFromISO(manilaDateKey(range.start)) : null;
      const dateLabel = startDate
        ? startDate.toLocaleDateString("en-US", { month: "short", day: "numeric" })
        : "";
      if (isHolidayEvent(event)) {
        const sourceLabel = eventSource(event);
        return `<div class="day-modal-row day-modal-row--holiday dot-${eventDotClass(event)}" style="cursor: default; pointer-events: none;" aria-label="${escape(event.title || "Holiday")} (${escape(sourceLabel)})"><strong>${escape(event.title || "Holiday")}</strong><small>${escape(showStartDate ? dateLabel : sourceLabel)}</small></div>`;
      }
      const detail = showStartDate
        ? dateLabel
        : event.time || "Time TBA";
      const cancelledLabel = isStudentEventCancelled(event)
        ? `Cancelled${getStudentEventCancellationReason(event)
            ? `: ${getStudentEventCancellationReason(event)}`
            : ""}`
        : "";
      const rowDetail = [cancelledLabel, detail].filter(Boolean).join(" · ");
      const selectable = isSelectableEvent(event);
      return `<button class="day-modal-row dot-${eventDotClass(event)}" type="button" ${selectable ? `data-event-id="${escape(event.id || event.eventId || "")}"` : "disabled aria-disabled=\"true\""}><strong>${escape(event.title || "Untitled event")}</strong><small>${escape(rowDetail)}</small></button>`;
      })
      .join("");
    const academicRows = academicEntries.map((entry) => {
      const title = entry.title || "Official date";
      return `<div class="day-modal-row dot-official academic-calendar-day-row" data-source="PUP Official" aria-label="${escape(title)} (PUP Official)"><strong>${escape(title)}</strong><small>PUP Official</small></div>`;
    }).join("");
    const rows = eventRows + academicRows ||
      '<p class="day-modal-empty" role="status">No events scheduled for this day.</p>';
    dayList.innerHTML = openDayHeader + rows;
    dayModal.classList.add("is-open");
  }

  function renderCalendar() {
    const year = state.date.getFullYear();
    const month = state.date.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const totalDays = new Date(year, month + 1, 0).getDate();
    const calendarCellCount = Math.ceil((firstDay + totalDays) / 7) * 7;
    const gridStartISO = new Date(Date.UTC(year, month, 1 - firstDay))
      .toISOString()
      .slice(0, 10);
    const gridEndISO = new Date(Date.UTC(year, month, 1 - firstDay + calendarCellCount - 1))
      .toISOString()
      .slice(0, 10);

    renderYearOptions();
    monthSelect.value = String(month);
    yearSelect.value = String(year);

    const visible = visibleEvents();
    const eventsByDate = new Map();
    visible.forEach((event) => {
      const range = eventDateRange(event);
      if (!range) return;
      const visibleRange = clampEventDateRangeToGrid(
        range,
        gridStartISO,
        gridEndISO,
      );
      if (!visibleRange) return;
      let cursor = new Date(`${visibleRange.start}T00:00:00Z`);
      while (cursor.toISOString().slice(0, 10) <= visibleRange.end) {
        const dateKey = cursor.toISOString().slice(0, 10);
        const eventsForDate = eventsByDate.get(dateKey) || [];
        const identity = eventIdentity(event);
        if (!eventsForDate.some((item) => eventIdentity(item) === identity)) {
          eventsForDate.push(event);
          eventsByDate.set(dateKey, eventsForDate);
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    });
    const cells = [];

    for (let index = 0; index < firstDay; index += 1) {
      cells.push({ day: "", iso: "", muted: true, events: [] });
    }

    for (let day = 1; day <= totalDays; day += 1) {
      const iso = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      cells.push({
        day,
        iso,
        muted: false,
        events: eventsByDate.get(iso) || [],
      });
    }

    while (cells.length < calendarCellCount) {
      cells.push({ day: "", iso: "", muted: true, events: [] });
    }

    calendarDays.innerHTML = cells
      .map((cell) => {
        const today = cell.iso && cell.iso === todayISO();
        const eventCount =
          cell.events && cell.events.length ? cell.events.length : 0;
        const eventDots = cell.events
          .map(
            (event) =>
              `<span class="dot dot-${eventDotClass(event)}" title="${escape(event.title || "Untitled event")}"></span>`,
          )
          .join("");
        const isOnlyHoliday =
          cell.events &&
          cell.events.length > 0 &&
          cell.events.every(isHolidayEvent);
        const eventTitles = cell.events
          .map(
            (event) =>
              isHolidayEvent(event)
                ? `<span class="calendar-day-event dot-${eventDotClass(event)}" style="pointer-events: none; cursor: default;" title="${escape(event.title || "Holiday")}">${escape(event.title || "Holiday")}</span>`
                : `<span class="calendar-day-event dot-${eventDotClass(event)}" title="${escape(event.title || "Untitled event")}">${escape(event.title || "Untitled event")}</span>`,
          )
          .join("");
        return `
        <div class="cal-day-full ${cell.muted ? "is-muted" : ""} ${eventCount ? "has-event" : ""} ${isOnlyHoliday ? "only-holiday" : ""} ${today ? "is-today" : ""}" ${cell.iso ? `data-date="${cell.iso}" data-iso="${cell.iso}" role="button" tabindex="0" aria-disabled="false" aria-label="${cell.iso}: ${eventCount ? `${eventCount} event${eventCount === 1 ? "" : "s"}` : "no events"}"` : ""}>
          <span class="day-num">${cell.day || ""}</span>
          ${eventCount ? `<span class="event-dots" aria-hidden="true">${eventDots}</span>` : ""}
          ${eventCount ? `<span class="calendar-day-event-list">${eventTitles}<button class="calendar-day-more" type="button" hidden></button></span>` : ""}
        </div>
      `;
      })
      .join("");

    fitCalendarEventChips();
    buildUpcomingList(visible);
  }

  function fitCalendarEventChips() {
    if (!window.matchMedia("(min-width: 1100px)").matches) return;
    calendarDays.querySelectorAll(".cal-day-full").forEach((cell) => {
      const list = cell.querySelector(".calendar-day-event-list");
      if (!list) return;

      const chips = [...list.querySelectorAll(".calendar-day-event")];
      const more = list.querySelector(".calendar-day-more");
      if (!chips.length || !more) return;
      chips.forEach((chip) => {
        chip.hidden = false;
      });
      more.hidden = true;
      const chipHeight = chips[0].getBoundingClientRect().height;
      if (!chipHeight) return;

      const gap = Number.parseFloat(getComputedStyle(list).rowGap) || 2;
      const moreHeight = Number.parseFloat(getComputedStyle(more).lineHeight) || 13;
      const availableHeight = list.clientHeight;
      const maxVisible = Math.floor(
        (availableHeight + gap) / (chipHeight + gap),
      );
      const visibleCount =
        chips.length > maxVisible
          ? Math.max(
              0,
              Math.floor(
                (availableHeight - moreHeight + gap) / (chipHeight + gap),
              ),
            )
          : chips.length;

      chips.forEach((chip, index) => {
        chip.hidden = index >= visibleCount;
      });
      const hiddenCount = chips.length - visibleCount;
      more.hidden = hiddenCount === 0;
      more.textContent = `+${hiddenCount} more`;
      more.setAttribute("aria-label", `Show ${hiddenCount} more events`);
    });
  }

  function openEventModal(eventId) {
    const event = events.find(
      (item) => String(item.id || item.eventId) === String(eventId),
    );
    if (!event || isHolidayEvent(event) || !isSelectableEvent(event)) return;
    window.RecovibeStudentEventDetails?.open(event);
  }

  function isSelectableEvent(event) {
    const range = eventDateRange(event);
    return Boolean(
      range &&
        manilaDateKey(range.end) >= "2025-01-01",
    );
  }

  function closeModal() {
    if (modal) modal.classList.remove("is-open");
  }

  function openDay(iso, forceList = false) {
    const dayEvents = visibleEvents().filter((event) => eventOccursOn(event, iso));
    const academicEntries =
      window.RecoVibeCalendarShell?.getAcademicEntriesForDate?.(iso) || [];
    const date = dateFromISO(iso);
    const title = date
      ? date.toLocaleDateString("en-US", {
          month: "long",
          day: "numeric",
          year: "numeric",
        })
      : iso;
    if (!dayEvents.length && !academicEntries.length) {
      openEventList(title, [], iso);
      return;
    }

    const regularEvents = dayEvents.filter((event) => !isHolidayEvent(event));
    if (
      regularEvents.length === 1 &&
      dayEvents.length === 1 &&
      academicEntries.length === 0 &&
      !forceList
    ) {
      openEventModal(regularEvents[0].id || regularEvents[0].eventId);
      return;
    }

    openEventList(title, dayEvents, iso, false, academicEntries);
  }

  function renderYearOptions() {
    const currentYear = Number(todayISO().slice(0, 4));
    const earliestYear = Math.max(2025, currentYear - 10);
    const latestYear = Math.max(2025, currentYear + 10);
    const years = Array.from(
      { length: latestYear - earliestYear + 1 },
      (_, index) => earliestYear + index,
    );
    yearSelect.innerHTML = years
      .map((year) => `<option value="${year}">${year}</option>`)
      .join("");
  }

  function setCalendarMonth(year, month) {
    const requestedMonth = new Date(year, month, 1);
    if (requestedMonth < new Date(2025, 0, 1)) {
      year = 2025;
      month = 0;
    }
    const day = Math.min(
      state.date.getDate(),
      new Date(year, month + 1, 0).getDate(),
    );
    state.date = new Date(year, month, day);
    renderCalendar();
    refreshCalendarData();
  }

  function replaceEventsAndRender() {
    events = [...firestoreEvents, ...holidayEvents];
    updateDataStatus();
    renderCalendar();
  }

  function normalizeStudentProfile(profile) {
    const organization =
      profile.organization ||
      profile.courseOrganization ||
      profile.courseOrg ||
      profile.organizationCode ||
      profile.organizationName ||
      "";
    const department =
      profile.department || profile.departmentCode || profile.course || "";
    let derivedOrganization = organization;
    if (!derivedOrganization && department) {
      const normalizedDepartment = String(department).toUpperCase();
      if (normalizedDepartment.includes("IT") || normalizedDepartment.includes("INFORMATION")) {
        derivedOrganization = "IBITS";
      } else if (normalizedDepartment.includes("CPE") || normalizedDepartment.includes("COMPUTER")) {
        derivedOrganization = "ACES";
      } else if (normalizedDepartment.includes("IE") || normalizedDepartment.includes("INDUSTRIAL")) {
        derivedOrganization = "PIIE";
      } else if (normalizedDepartment.includes("HRM") || normalizedDepartment.includes("HRSS")) {
        derivedOrganization = "HRSS";
      }
    }
    return {
      ...profile,
      organization: derivedOrganization,
      courseOrganization: profile.courseOrganization || profile.courseOrg || derivedOrganization,
      courseOrg: profile.courseOrg || derivedOrganization,
      department,
      departmentCode: profile.departmentCode || department,
      StudentOrgs: profile.StudentOrgs || profile.studentOrgs ||
        (derivedOrganization ? [derivedOrganization] : []),
    };
  }

  function listenForCalendarEvents() {
    if (!db) {
      eventsLoading = false;
      calendarEventsReady = true;
      eventLoadError = "Calendar events are unavailable because Firebase is not configured.";
      replaceEventsAndRender();
      signalCalendarPageReady();
      return;
    }

    eventsLoading = true;
    calendarEventLimitReached = false;
    eventLoadError = "";
    updateDataStatus();
    try {
      const eventsQuery = query(
        collection(db, "events"),
        where(
          "status",
          "in",
          STUDENT_EVENT_QUERY_STATUSES,
        ),
        limit(150),
      );
      eventsUnsubscribe = onSnapshot(
        eventsQuery,
        (snapshot) => {
          firestoreEvents = snapshot.docs.map((eventDocument) =>
            normalizeCalendarEvent(eventDocument.id, eventDocument.data()),
          );
          calendarEventLimitReached = snapshot.size === 150;
          eventsLoading = false;
          calendarEventsReady = true;
          eventLoadError = "";
          replaceEventsAndRender();
          signalCalendarPageReady();
        },
        (error) => {
          console.error("Unable to listen for student calendar events:", error);
          eventsLoading = false;
          calendarEventsReady = true;
          eventLoadError = error?.code === "permission-denied"
            ? "Your account cannot read calendar events. Check your sign-in and Firestore access."
            : "Calendar events could not be loaded. Check your connection and try again.";
          replaceEventsAndRender();
          signalCalendarPageReady();
        },
      );
    } catch (error) {
      console.error("Unable to attach the student calendar event listener:", error);
      eventsLoading = false;
      calendarEventsReady = true;
      eventLoadError = error?.code === "permission-denied"
        ? "Your account cannot read calendar events. Check your sign-in and Firestore access."
        : "Calendar events could not be loaded. Check your connection and try again.";
      replaceEventsAndRender();
      signalCalendarPageReady();
    }
  }

  async function loadStudentProfileAndListen(user) {
    const request = ++authRequestSequence;
    const nextUid = user?.uid || "";
    if (currentStudentUid && currentStudentUid !== nextUid) {
      renderStudentSidebar({});
    }
    currentStudentUid = nextUid;
    eventsUnsubscribe?.();
    eventsUnsubscribe = null;
    eventsLoading = true;
    studentProfile = {};
    profileLoadError = "";
    if (!user) {
      clearCachedStudentProfile();
      renderStudentSidebar({});
      updateDataStatus();
      window.location.replace("StudentLogin.html");
      return;
    }
    updateDataStatus();
    if (user && db) {
      try {
        const profile = await loadStudentProfile(user);
        if (disposed || request !== authRequestSequence) return;
        studentProfile = normalizeStudentProfile(profile);
        studentProfile.uid = user.uid;
        renderStudentSidebar(profile);
      } catch (error) {
        console.error("Unable to load student profile for calendar audience filtering:", error);
        if (disposed || request !== authRequestSequence) return;
        if (String(error?.message || "").includes("not a student profile")) {
          clearCachedStudentProfile();
          window.location.replace("StudentLogin.html");
          return;
        }
        profileLoadError =
          "Your student profile could not be verified. Calendar events are hidden until it can be loaded.";
        eventsLoading = false;
        calendarEventsReady = true;
        updateDataStatus();
        signalCalendarPageReady();
        return;
      }
    }
    if (disposed || request !== authRequestSequence) return;
    listenForCalendarEvents();
  }

  async function refreshCalendarData() {
    const sequence = ++holidayRequestSequence;
    const displayedMonthIndex = state.date.getFullYear() * 12 + state.date.getMonth();
    const monthIndexes = new Set([displayedMonthIndex]);

    let holidayRequestHadError = false;
    const holidayResults = await Promise.all(
      [...monthIndexes].map(async (monthIndex) => {
        const year = Math.floor(monthIndex / 12);
        const month = monthIndex % 12;
        try {
          return await fetchMonthHolidays(year, month);
        } catch (error) {
          console.error(`Unable to load holidays for ${year}-${month + 1}:`, error);
          holidayRequestHadError = true;
          return [];
        }
      }),
    );
    if (disposed || sequence !== holidayRequestSequence) return;

    const uniqueHolidays = new Map();
    holidayResults.flat().forEach((holiday) => {
      uniqueHolidays.set(`${holiday.date}:${holiday.title}`, holiday);
    });
    const holidays = [...uniqueHolidays.values()];
    holidayLoadError = holidayRequestHadError
      ? "Some holiday data could not be loaded."
      : "";
    holidayEvents = holidays.map((holiday) =>
      normalizeCalendarEvent(
        `holiday:${holiday.date}:${holiday.title}`,
        {
          title: holiday.title,
          dateISO: holiday.date,
          source: "Holiday",
          status: "published",
          time: "All day",
          isHoliday: true,
        },
      ),
    );
    window.RecoVibeCalendarShell?.setHolidays(holidays);
    replaceEventsAndRender();
    signalCalendarPageReady();
  }

  function bindCalendarInteractions() {
    calendarDays.addEventListener("click", (event) => {
      const cell = event.target.closest("[data-iso]");
      if (!cell) return;
      openDay(
        cell.dataset.iso,
        Boolean(event.target.closest(".calendar-day-more")),
      );
    });

    calendarDays.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.target.matches("[data-iso]")) {
        event.preventDefault();
        openDay(event.target.dataset.iso);
      } else if (event.target.matches("[data-academic-date]")) {
        event.preventDefault();
        openDay(event.target.dataset.academicDate, true);
      }
    });

    upcomingPanel.addEventListener("click", (event) => {
      if (event.target.closest("[data-upcoming-more]")) {
        openRemainingUpcoming();
        return;
      }
      const item = event.target.closest("[data-event-id]");
      if (!item) return;
      openEventModal(item.dataset.eventId);
    });

    upcomingPanel.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        if (event.target.closest("[data-upcoming-more]")) {
          event.preventDefault();
          openRemainingUpcoming();
          return;
        }
        const item = event.target.closest("[data-event-id]");
        if (item) {
          event.preventDefault();
          openEventModal(item.dataset.eventId);
        }
      }
    });

    document
      .getElementById("organizerDayList")
      .addEventListener("click", (event) => {
        const button = event.target.closest("[data-event-id]");
        if (!button) return;
        openEventModal(button.dataset.eventId);
        if (dayModal) dayModal.classList.remove("is-open");
      });

    document
      .getElementById("organizerModalClose")
      .addEventListener("click", closeModal);
    document
      .getElementById("organizerDayClose")
      .addEventListener("click", () => {
        if (dayModal) dayModal.classList.remove("is-open");
      });

    if (modal) {
      modal.addEventListener("click", (event) => {
        if (event.target === modal) closeModal();
      });
    }

    if (dayModal) {
      dayModal.addEventListener("click", (event) => {
        if (event.target === dayModal) dayModal.classList.remove("is-open");
      });
    }

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeModal();
        if (dayModal) dayModal.classList.remove("is-open");
      }
    });

    document
      .getElementById("organizerModalEdit")
      .addEventListener("click", (event) => {
        event.preventDefault();
        const eventId = document
          .getElementById("organizerModalEdit")
          .getAttribute("data-event-id");
        if (!eventId) return;
        const selectedEvent = events.find(
          (item) => String(item.id || item.eventId) === String(eventId),
        );
        if (selectedEvent) {
          window.RecovibeEventDetails?.open(selectedEvent, {
            showApprovalReason: false,
          });
        }
      });
  }

  monthSelect.innerHTML = monthNames
    .map((month, index) => `<option value="${index}">${month}</option>`)
    .join("");
  renderYearOptions();

  monthSelect.addEventListener("change", () => {
    setCalendarMonth(state.date.getFullYear(), Number(monthSelect.value));
  });

  yearSelect.addEventListener("change", () => {
    setCalendarMonth(Number(yearSelect.value), state.date.getMonth());
  });

  document.getElementById("calFullPrev").addEventListener("click", () => {
    setCalendarMonth(state.date.getFullYear(), state.date.getMonth() - 1);
  });

  document.getElementById("calFullNext").addEventListener("click", () => {
    setCalendarMonth(state.date.getFullYear(), state.date.getMonth() + 1);
  });

  todayButton.addEventListener("click", () => {
    state.date = new Date();
    renderCalendar();
    refreshCalendarData();
  });

  resetButton.addEventListener("click", () => {
    const filterPanel = document.querySelector(".filter-panel");
    if (filterPanel) {
      filterPanel.querySelectorAll(".filter-option input").forEach((input) => {
        input.checked = true;
      });
    }
    renderCalendar();
  });

  bindCalendarInteractions();
  document.addEventListener("recovibeParticipationChanged", (event) => {
    const changed = events.find(
      (item) =>
        String(item.id || item.eventId) === String(event.detail.eventId),
    );
    if (changed) changed.slotsOpen = event.detail.slotsOpen;
    renderCalendar();
  });
  window.addEventListener("storage", (event) => {
    if (event.key === CALENDAR_EVENT_OVERRIDES_KEY) {
      renderCalendar();
      return;
    }
    if (
      event.key === "recovibePreferences" ||
      (event.key && event.key.startsWith("recovibePreferences:")) ||
      event.key === "recovibeCurrentUser"
    ) {
      renderCalendar();
      return;
    }
    if (
      event.key !== "recovibeParticipations" &&
      event.key !== "recovibeEventSlots"
    )
      return;
    const savedSlots = (() => {
      try {
        return JSON.parse(localStorage.getItem("recovibeEventSlots") || "{}");
      } catch (error) {
        return {};
      }
    })();
    events.forEach((item) => {
      const id = String(item.id || item.eventId);
      if (savedSlots[id] !== undefined) item.slotsOpen = savedSlots[id];
    });
    renderCalendar();
  });
  window.addEventListener("recovibeCalendarEventsChanged", renderCalendar);
  window.addEventListener("online", refreshCalendarData);
  let resizeFrame = 0;
  window.addEventListener("resize", () => {
    window.cancelAnimationFrame(resizeFrame);
    resizeFrame = window.requestAnimationFrame(renderCalendar);
  });
  if (window.ResizeObserver) {
    new ResizeObserver(fitCalendarEventChips).observe(calendarDays);
  }

  function startCalendarListeners() {
    disposed = false;
    if (auth) {
      authUnsubscribe = onAuthStateChanged(
        auth,
        (user) => {
          console.info("[Student Calendar] auth-wait-success", {
            authenticated: Boolean(user),
            uid: user?.uid || "",
            appName: auth.app.name,
            projectId: auth.app.options.projectId,
          });
          loadStudentProfileAndListen(user);
        },
        (error) => {
          console.error("Unable to observe student authentication state:", error);
          eventsLoading = false;
          eventLoadError = "Calendar events could not be loaded for this account.";
          updateDataStatus();
          calendarEventsReady = true;
          signalCalendarPageReady();
        },
      );
    } else {
      loadStudentProfileAndListen(null);
    }
    refreshCalendarData();
  }

  function stopCalendarListeners() {
    disposed = true;
    authRequestSequence += 1;
    holidayRequestSequence += 1;
    authUnsubscribe?.();
    authUnsubscribe = null;
    eventsUnsubscribe?.();
    eventsUnsubscribe = null;
  }

  window.addEventListener("pagehide", stopCalendarListeners);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) startCalendarListeners();
  });

  bindCalendarFilters();
  renderCalendar();
  startCalendarListeners();
})();