
      import { auth, db, rtdb, isFirebaseConfigured, isRtdbConfigured } from "./firebaseConfig.js";
      import { sortCategories } from "../categorySort.mjs";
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
        toCleanList,
      } from "./eventAudience.js";
      import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
      import {
        ref,
        onValue,
        off,
      } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
      import { writeEventRegistration } from "./eventRtdb.js";
      import {
        isRegistrationActive,
        mergeUserRegistrationMaps,
      } from "./eventRegistrationData.js";
      import {
        collectionGroup,
        collection,
        doc,
        documentId,
        getDocs,
        limit,
        onSnapshot,
        orderBy,
        query,
        startAfter,
        where,
      } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
      import { getEventDateRange } from "./calendarDateRange.mjs";
      import {
        EVENT_REGISTRATION_CLOSED_MESSAGE,
        getCachedSystemAccessSettings,
        readSystemAccessSettings,
      } from "../systemAccess.js";
      import { isResourceExhausted } from "./firestoreRetry.js";

      /* ---------------------------------------------------------
         STATE
      --------------------------------------------------------- */
      const DEBUG = false;
      const EVENT_PAGE_SIZE = 100;
      let currentUid = null;
      let serverTimeOffset = 0;
      let systemAccessSettings = getCachedSystemAccessSettings();
      let studentQrPayload = "";
      let eventsLoading = true;
      let eventLoadError = "";
      let eventLoadTimer = null;
      let authUnsubscribe = null;
      let eventsUnsubscribe = null;
      let registrationUnsubscribe = null;
      let rtdbRegistrationUnsubscribe = null;
      let registrationQueryUid = "";
      let registrationSnapshotReady = false;
      let registrationQueryError = false;
      const registrationRecords = new Map();
      const rtdbRegistrationRecords = new Map();
      let eventCursor = null;
      let eventHasMore = false;
      let eventPageLoading = false;
      let firstPageEventDocuments = new Map();
      const eventPageDocuments = new Map();
      let serverTimeUnsubscribe = null;
      const registrationStates = new Map();
      let loadRequestSequence = 0;
      const registrationPendingIds = new Set();
      const cancellationPendingIds = new Set();

      const studentProfile = {
        firstName: "",
        middleName: "",
        lastName: "",
        fullName: "",
        studentNo: "",
        organization: "",
        department: "",
        departmentCode: "",
        StudentOrgs: [],
        departments: [],
      };

      const rawEventsMap = new Map(); // id -> normalized event
      const registeredEventIds = new Set();
      const attendanceMap = new Map(); // eventId -> attendance data
      const attendanceListeners = new Map(); // eventId -> unsub function
      let openQrEventId = null;
      const openDetailsEventIds = new Set();

      let tickInterval = null;

      // Filter State
      const filterState = {
        q: "",
        organization: "All Organizations",
        category: "All Categories",
        from: "", // YYYY-MM-DD
        to: "", // YYYY-MM-DD
        quickPreset: "all", // "today" | "tomorrow" | "this_week" | "this_weekend" | "next_week" | "this_month" | "next_month" | "all"
        status: "all", // "all" | "upcoming" | "cancelled" | "rescheduled" | "completed"
        reg: "all", // legacy alias
        avail: "all", // "all" | "available" | "full" | "closed"
        showCount: 20,
      };

      // Date Range Picker State
      const datePickerState = {
        viewYear: new Date().getFullYear(),
        viewMonth: new Date().getMonth(),
        pendingStart: "", // YYYY-MM-DD
        pendingEnd: "", // YYYY-MM-DD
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

      /* ---------------------------------------------------------
         HELPERS & FORMATTERS
      --------------------------------------------------------- */
      function escapeHTML(value) {
        return String(value ?? "").replace(
          /[&<>"']/g,
          (c) =>
            ({
              "&": "&amp;",
              "<": "&lt;",
              ">": "&gt;",
              '"': "&quot;",
              "'": "&#39;",
            })[c],
        );
      }

      function getNow() {
        return Date.now() + serverTimeOffset;
      }

      function toPhDateStr(timestampOrDate) {
        if (!timestampOrDate) return "";
        const d = typeof timestampOrDate === "number" ? new Date(timestampOrDate) : new Date(timestampOrDate);
        if (isNaN(d.getTime())) return "";
        return new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Manila",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(d);
      }

      function formatPhDateDisplay(dateStr) {
        if (!dateStr) return "";
        const parts = String(dateStr).slice(0, 10).split("-").map(Number);
        if (parts.length < 3 || isNaN(parts[0])) return dateStr;
        const d = new Date(parts[0], parts[1] - 1, parts[2]);
        return d.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        });
      }

      function formatTime(timestamp) {
        if (!timestamp) return "TBA";
        const d = new Date(timestamp);
        return d.toLocaleTimeString("en-US", {
          timeZone: "Asia/Manila",
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        });
      }

      function formatWeekday(timestamp) {
        if (!timestamp) return "";
        const d = new Date(timestamp);
        return d.toLocaleDateString("en-US", {
          timeZone: "Asia/Manila",
          weekday: "short",
        });
      }

      function formatDuration(ms) {
        if (ms <= 0) return "0m";
        const totalMinutes = Math.floor(ms / (1000 * 60));
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
        if (hours > 0) return `${hours}h`;
        return `${minutes}m`;
      }

      function announce(message) {
        const announcer = document.getElementById("filterLiveAnnouncer");
        if (announcer) {
          announcer.textContent = message;
        }
      }

      function showToast(message) {
        const toast = document.getElementById("toast");
        if (!toast) return;
        toast.classList.remove("has-action");
        toast.textContent = message;
        toast.classList.add("is-visible");
        window.clearTimeout(showToast.timer);
        showToast.timer = window.setTimeout(
          () => toast.classList.remove("is-visible"),
          4000,
        );
      }

      function showCancellationError(message, eventId) {
        const toast = document.getElementById("toast");
        if (!toast) return;
        toast.replaceChildren(document.createTextNode(message));
        const retryButton = document.createElement("button");
        retryButton.type = "button";
        retryButton.className = "toast-retry";
        retryButton.dataset.action = "retry-cancel";
        retryButton.dataset.eventId = eventId;
        retryButton.textContent = "Retry";
        toast.append(retryButton);
        toast.classList.add("has-action", "is-visible");
        window.clearTimeout(showToast.timer);
        showToast.timer = window.setTimeout(
          () => toast.classList.remove("is-visible", "has-action"),
          8000,
        );
      }

      function isDevelopment() {
        const nodeEnvironment = globalThis.process?.env?.NODE_ENV;
        return nodeEnvironment
          ? nodeEnvironment !== "production"
          : import.meta.env?.DEV === true ||
            ["localhost", "127.0.0.1", "::1"].includes(globalThis.location?.hostname);
      }

      function logLoadStep(step) {
        if (DEBUG && isDevelopment()) {
          console.info(`[Student Events] ${step}`);
        }
      }

      function setEventLoadError(message, error) {
        if (error) console.error("[Student Events] Event loading failed:", error);
        eventLoadError = message;
        eventsLoading = false;
        window.clearTimeout(eventLoadTimer);
        renderAll();
        window.dispatchEvent(new Event("page-data-ready"));
      }

      function startEventLoadTimeout(request) {
        window.clearTimeout(eventLoadTimer);
        eventLoadTimer = window.setTimeout(() => {
          if (request !== loadRequestSequence || !eventsLoading) return;
          logLoadStep("events-timeout");
          setEventLoadError("Taking longer than expected. Check your connection and retry.");
        }, 10000);
      }

      function getStudentAudienceProfile(data = {}) {
        const organization = data.organization ||
          data.courseOrganization ||
          data.courseOrg ||
          data.organizationCode ||
          data.organizationName ||
          "";
        const departments = toCleanList([
          data.departments,
          data.departmentCodes,
          data.department,
          data.departmentCode,
          data.course,
          data.program,
        ]);
        return {
          ...data,
          organization,
          courseOrganization: data.courseOrganization || data.courseOrg || organization,
          courseOrg: data.courseOrg || organization,
          StudentOrgs: toCleanList([
            data.StudentOrgs,
            data.studentOrgs,
            data.organizations,
            organization,
          ]),
          departments,
          department: data.department || data.departmentCode || "",
          departmentCode: data.departmentCode || data.department || "",
        };
      }

      function isVisibleToStudentSafely(event) {
        try {
          return isEventVisibleToStudent(event.raw || event, studentProfile);
        } catch (error) {
          logLoadStep("event-audience-filter-error", {
            id: event.id || event.eventId || "",
            title: event.name || event.title || "",
            message: error?.message || String(error),
          });
          console.error("[Student Events] Could not evaluate event audience:", error);
          return false;
        }
      }

      /* ---------------------------------------------------------
         USER PROFILE & SIDEBAR
      --------------------------------------------------------- */
      function initSidebarToggle() {
        const sidebar = document.getElementById("sidebar");
        try {
          localStorage.removeItem("sidebarCollapsed");
          if (sidebar) sidebar.classList.remove("is-collapsed");
        } catch {}
        if (sidebar) {
          requestAnimationFrame(() => sidebar.classList.add("is-ready"));
        }
      }

      /* ---------------------------------------------------------
         QR TOKEN & RENDERING
      --------------------------------------------------------- */
      async function getQRCodeLib() {
        if (window.QRCode) return window.QRCode;
        try {
          const mod = await import("https://esm.sh/qrcode@1.5.4");
          return mod.default || mod;
        } catch {
          if (window.QRCode) return window.QRCode;
          throw new Error("QR library unavailable.");
        }
      }

      async function getStudentQrPayload() {
        if (!currentUid) throw new Error("Sign in to load your attendance QR code.");
        if (auth?.currentUser?.uid !== currentUid) {
          throw new Error("The signed-in account changed. Please retry.");
        }
        if (studentQrPayload) return studentQrPayload;
        const studentNumber = String(
          studentProfile.studentNo || studentProfile.studentNumber || "",
        ).trim().toUpperCase();
        if (!/^\d{4}-\d{5}-BN-\d$/.test(studentNumber)) {
          throw new Error("Your student number is missing or invalid.");
        }
        studentQrPayload = studentNumber;
        return studentQrPayload;
      }

      async function renderQrToCanvas(canvas, token) {
        if (!canvas || !token) return;
        try {
          const lib = await getQRCodeLib();
          await lib.toCanvas(canvas, token, {
            width: 160,
            margin: 2,
            color: { dark: "#000000", light: "#ffffff" },
            errorCorrectionLevel: "M",
          });
        } catch (err) {
          console.error("renderQrToCanvas error:", err);
        }
      }

      /* ---------------------------------------------------------
         EVENT NORMALIZATION & CLASSIFICATION
      --------------------------------------------------------- */
      function normalizeSource(source) {
        const val = String(source || "").trim().toLowerCase();
        if (/\bcsc\b/.test(val) || val.includes("campus student council") || val.includes("central student council")) return "Organizational";
        if (/organization|organizational|ibits|event organizer/.test(val)) return "Organizational";
        if (/external|admin|other/.test(val)) return "Others / External";
        if (/pup|campus|cite|teacher|faculty/.test(val)) return "PUP Official";
        return "Others / External";
      }

      function sourceGroups(...sources) {
        const source = sources.map((value) => String(value || "").trim()).filter(Boolean).join(" ");
        const normalized = normalizeSource(source);
        if (normalized !== "Organizational") return [normalized];
        return ["Organizational", "Others / External"];
      }

      const CANONICAL_ORGANIZATIONS = [
        {
          value: "CSC",
          label: "CSC (Central Student Council)",
          aliases: [
            "CSC",
            "Central Student Council",
            "College Student Council",
          ],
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
      ];
      const normalizeOrganizationIdentifier = (value) =>
        String(value || "")
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");
      const isJpcsOrganizationValue = (value) => {
        const identifier = normalizeOrganizationIdentifier(value);
        return identifier.includes("jpcs") ||
          identifier.includes("juniorphilippinecomputersociety");
      };
      const organizationAliasKeys = (organization) =>
        new Set(
          [organization.value, ...organization.aliases]
            .map(normalizeOrganizationIdentifier)
            .filter(Boolean),
        );
      let organizationFilterOptions = [
        { value: "All Organizations", label: "All Organizations", aliases: new Set() },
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
        const options = [
          { value: "All Organizations", label: "All Organizations", aliases: new Set() },
          ...CANONICAL_ORGANIZATIONS.map((organization) => ({
            ...organization,
            aliases: organizationAliasKeys(organization),
          })),
        ];
        const dynamicOptions = [];

        rawEventsMap.forEach((event) => {
          const values = eventOrganizationValues(event).filter((value) => {
            const identifier = normalizeOrganizationIdentifier(value);
            return identifier !== "campusstudentcouncil" &&
              !isJpcsOrganizationValue(value);
          });
          const aliasKeys = new Set(values.map(normalizeOrganizationIdentifier).filter(Boolean));
          if (!aliasKeys.size) return;

          const canonical = options.find(
            (option) =>
              option.value !== "All Organizations" &&
              [...aliasKeys].some((alias) => option.aliases.has(alias)),
          );
          if (canonical) return;

          const label =
            values.find((value) => /\s/.test(value) && normalizeOrganizationIdentifier(value).length > 8) ||
            values[0];
          if (!label) return;

          const existing = dynamicOptions.find((option) =>
            [...aliasKeys].some((alias) => option.aliases.has(alias)),
          );
          if (existing) {
            aliasKeys.forEach((alias) => existing.aliases.add(alias));
            if (
              label.length > existing.label.length &&
              /\s/.test(label) &&
              normalizeOrganizationIdentifier(label).length > 8
            ) {
              existing.label = label;
            }
            return;
          }

          dynamicOptions.push({
            value: `custom:${normalizeOrganizationIdentifier(label)}`,
            label,
            aliases: aliasKeys,
          });
        });

        organizationFilterOptions = [
          ...options,
          ...dynamicOptions.sort((first, second) => first.label.localeCompare(second.label)),
        ];
        const menu = document.querySelector('[data-menu="organization"]');
        if (!menu) return;
        menu.innerHTML = organizationFilterOptions
          .map(
            (option) => `
              <button
                type="button"
                class="filter-option"
                data-value="${escapeHTML(option.value)}"
              >${escapeHTML(option.label)}</button>
            `,
          )
          .join("");
        updateDropdownButtons();
      }

      function matchesOrganization(event, selectedOrganization) {
        if (!selectedOrganization || selectedOrganization === "All Organizations") return true;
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

      function parseStudentEventDateTime(dateValue, timeValue) {
        try {
          if (dateValue instanceof Date) return dateValue.getTime();
          if (typeof dateValue?.toDate === "function") return dateValue.toDate().getTime();
          if (typeof dateValue?.toMillis === "function") return dateValue.toMillis();
          if (Number.isFinite(dateValue?.seconds)) return dateValue.seconds * 1000;
          if (Number.isFinite(dateValue?._seconds)) return dateValue._seconds * 1000;
          if (typeof dateValue === "number") return dateValue;
          let text = String(dateValue || "").trim();
          const time = String(timeValue || "").trim();
          if (!text) return NaN;
          if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
            if (time) {
              const match = time.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
              if (match) {
                let hours = Number(match[1]);
                const minutes = Number(match[2] || 0);
                if (match[3]?.toUpperCase() === "PM" && hours < 12) hours += 12;
                if (match[3]?.toUpperCase() === "AM" && hours === 12) hours = 0;
                text += `T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00+08:00`;
              } else {
                text += `T${time}+08:00`;
              }
            } else {
              text += "T00:00:00+08:00";
            }
          } else if (
            /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)
          ) {
            text = `${text.replace(" ", "T")}+08:00`;
          }
          return Date.parse(text);
        } catch (error) {
          console.warn("[Student Events] Could not parse registration start:", error);
          return NaN;
        }
      }

      function getStudentRegistrationStart(data, eventStartAt) {
        try {
          const explicitStartAt =
            data.registrationStartAt != null && data.registrationStartAt !== ""
              ? Number(data.registrationStartAt)
              : NaN;
          if (Number.isFinite(explicitStartAt)) return explicitStartAt;
          const registrationStart = data.registrationStart ?? data.registration_start;
          const registrationDate =
            data.registrationStartDate ?? data.registration_start_date;
          const registrationTime =
            data.registrationStartTime ?? data.registration_start_time;
          const hasSeparateStart =
            data.registrationStartAt != null && data.registrationStartAt !== "" ||
            registrationStart != null && registrationStart !== "" ||
            registrationDate != null && registrationDate !== "" ||
            registrationTime != null && registrationTime !== "";
          if (hasSeparateStart) {
            return parseStudentEventDateTime(
              registrationStart != null && registrationStart !== ""
                ? registrationStart
                : registrationDate,
              registrationTime,
            );
          }
          return Number.isFinite(Number(eventStartAt)) ? Number(eventStartAt) : NaN;
        } catch (error) {
          console.warn("[Student Events] Could not determine registration start:", error);
          return NaN;
        }
      }

      function getStudentEventCapacity(data) {
        const values = [
          data.maxCapacity,
          data.max_capacity,
          data.capacity,
          data.maxSlots,
          data.max_slots,
          data.slots,
        ];
        const valid = (value) =>
          value !== undefined &&
          value !== null &&
          value !== "" &&
          Number.isFinite(Number(value)) &&
          Number(value) >= 0;
        const value = values.find((item) => valid(item) && Number(item) > 0) ??
          values.find(valid);
        return value === undefined || Number(value) <= 0 ? null : Number(value);
      }

      function getStudentRegisteredCount(data) {
        const values = [
          data.registeredCount,
          data.registered_count,
          data.participantsCount,
          data.participants_count,
          data.attendeesCount,
          data.attendees_count,
        ].filter((value) =>
          value !== undefined &&
          value !== null &&
          value !== "" &&
          Number.isFinite(Number(value)) &&
          Number(value) >= 0,
        ).map(Number);
        const attendeeCount = Array.isArray(data.attendees)
          ? data.attendees.length
          : data.attendees && typeof data.attendees === "object"
            ? Object.keys(data.attendees).length
            : 0;
        return Math.max(0, attendeeCount, ...values);
      }

      function normalizeEvent(id, data) {
        const eventDateTimes = getEventDateRange(data);
        const startMs = eventDateTimes?.start.getTime() || 0;
        const endMs = eventDateTimes?.end.getTime() || 0;
        const eventTimeParts = String(data.time || "").split(/\s*[-–—]\s*/);
        const endAtValue = data.endAt ?? data.end_at ?? data.endDateTime ?? data.end_date_time;
        const hasExplicitEndTime = Boolean(
          data.endTime ||
          data.timeEnd ||
          data.schedule?.endTime ||
          eventTimeParts[1] ||
          endAtValue instanceof Date ||
          typeof endAtValue?.toDate === "function" ||
          Number.isFinite(endAtValue?.seconds) ||
          (typeof endAtValue === "number" && Number.isFinite(endAtValue)) ||
          (typeof endAtValue === "string" &&
            /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}/.test(endAtValue.trim()))
        );
        const name = String(data.name || data.title || "Untitled Event");
        const venue = String(data.venue || data.location || "PUP Biñan Campus");
        const categoryValue = data.category || data.categories || "University & Campuses";
        const category = sortCategories(
          (Array.isArray(categoryValue) ? categoryValue : String(categoryValue).split(/[,\n]+/))
            .map((value) => String(value || "").trim())
            .filter(Boolean),
        ).join(", ");
        const organizerName = String(data.organizerName || data.organizer || "Event Organizer");
        const organizationValue =
          data.organizationName ||
          data.organization ||
          data.orgName ||
          data.organizerOrganization ||
          data.organizationCode ||
          data.orgCode ||
          data.organizerName ||
          data.organizer;
        let organizationName = typeof organizationValue === "object"
          ? String(
              organizationValue?.name ||
                organizationValue?.organizationName ||
                organizationValue?.organizationCode ||
                organizationValue?.code ||
                "",
            ).trim()
          : String(organizationValue || "").trim();
        if (["event organizer", "not specified", "n/a"].includes(organizationName.toLowerCase())) {
          organizationName = "";
        }
        const registrationEnd = data.registrationEnd || data.registrationDeadline || "";
        const registrationEndText = String(registrationEnd || "").trim();
        const registrationDeadlineAt = registrationEnd instanceof Date
          ? registrationEnd.getTime()
          : typeof registrationEnd?.toDate === "function"
            ? registrationEnd.toDate().getTime()
            : Number.isFinite(registrationEnd?.seconds)
              ? registrationEnd.seconds * 1000
              : typeof registrationEnd === "number"
                ? registrationEnd
                : registrationEndText
                  ? Date.parse(
                      /^\d{4}-\d{2}-\d{2}$/.test(registrationEndText)
                        ? `${registrationEndText}T23:59:59.999+08:00`
                        : /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(registrationEndText)
                          ? `${registrationEndText.replace(" ", "T")}+08:00`
                          : registrationEndText,
                    )
                  : NaN;

        const capacityNum = getStudentEventCapacity(data);
        const regCount = getStudentRegisteredCount(data);
        const expectedParticipants = Math.max(
          regCount,
          Number.isFinite(Number(data.expectedParticipants ?? data.expected_participants))
            ? Number(data.expectedParticipants ?? data.expected_participants)
            : 0,
        );
        const registrationStartAt = getStudentRegistrationStart(data, startMs);

        return {
          id: String(id),
          eventId: String(id),
          name,
          title: name,
          venue,
          location: venue,
          category,
          source: normalizeSource([
            data.source,
            data.eventSource,
            data.organization,
            data.organizationName,
            data.organizerName,
          ].filter(Boolean).join(" ")),
          sourceGroups: sourceGroups(
            data.source,
            data.eventSource,
            data.organization,
            data.organizationName,
            data.organizerName,
          ),
          startAt: startMs,
          endAt: endMs,
          hasExplicitEndTime,
          capacity: capacityNum,
          maxCapacity: capacityNum,
          capacityMode: capacityNum === null
            ? data.capacityMode || "N/A"
            : data.capacityMode && data.capacityMode !== "N/A"
              ? data.capacityMode
              : "Limited",
          registeredCount: regCount,
          expectedParticipants,
          registrationStart:
            data.registrationStart ??
            data.registration_start ??
            data.registrationStartDate ??
            data.registration_start_date ??
            "",
          registrationStartDate:
            data.registrationStartDate ?? data.registration_start_date ?? "",
          registrationStartTime:
            data.registrationStartTime ?? data.registration_start_time ?? "",
          registrationStartAt,
          registrationClosed:
            data.registrationClosed === true ||
            data.registrationEnabled === false ||
            String(data.registrationStatus || "").trim().toLowerCase() === "closed",
          registrationEnd,
          registrationDeadline: data.registrationDeadline || registrationEnd,
          registrationDeadlineAt,
          checkedInCount: typeof data.checkedInCount === "number" ? data.checkedInCount : undefined,
          organizerName,
          organizerUid: data.organizerUid || data.organizerId || "",
          targetAudience: data.targetAudience || data.target_audience ||
            data.audienceType || data.audience_type || data.audience || "",
          targetDepartments: data.targetDepartments || data.targetDepartment ||
            data.target_departments || data.target_department || [],
          targetOrganizations: data.targetOrganizations || data.targetOrganization ||
            data.target_organizations || data.target_organization || [],
          organizationCode: data.organizationCode || "",
          organizerOrganization: data.organizerOrganization || "",
          organization: data.organization || "",
          organizationName,
          orgCode: data.orgCode || "",
          orgName: data.orgName || "",
          creatorRole: data.creatorRole || data.createdByRole || "",
          eventSource: data.eventSource || "",
          description: data.description || data.eventDescription || "",
          status: isStudentEventCancelled(data)
            ? "cancelled"
            : String(data.status || data.publicationStatus || "").toLowerCase(),
          adminDocuments: data.adminDocuments || "",
          approvalDocuments: Array.isArray(data.approvalDocuments) ? data.approvalDocuments : [],
          participantDocuments: Array.isArray(data.participantDocuments) ? data.participantDocuments : [],
          attachments: Array.isArray(data.attachments) ? data.attachments : [],
          raw: data,
        };
      }

      function getEventClassification(ev, now) {
        const statusValues = [
          ev.status,
          ev.eventStatus,
          ev.event_status,
          ev.publicationStatus,
          ev.publication_status,
          ev.raw?.status,
          ev.raw?.eventStatus,
          ev.raw?.event_status,
          ev.raw?.publicationStatus,
          ev.raw?.publication_status,
        ].map((status) =>
          String(status || "").trim().toLowerCase().replace(/[\s_-]+/g, " "),
        );
        if (
          statusValues.some((status) =>
            ["completed", "complete", "ended", "finished"].includes(status),
          ) ||
          (ev.endAt > 0 && now >= ev.endAt)
        ) return "ended";
        if (statusValues.some((status) => ["ongoing", "active", "live"].includes(status))) {
          return "live";
        }
        if (now < ev.startAt) return "upcoming";
        return "live";
      }

      function hasOpenSlots(ev) {
        if (ev.capacity === null) return true;
        return ev.capacity - (ev.registeredCount || 0) > 0;
      }

      function normalizeAvailability(value) {
        const normalized = String(value || "all").trim().toLowerCase();
        if (normalized === "available" || normalized === "available to join" || normalized === "open") return "available";
        if (normalized === "full") return "full";
        if (normalized === "closed" || normalized === "registration closed") return "closed";
        return "all";
      }

      function getRegistrationAvailability(ev, now = getNow()) {
        if (!systemAccessSettings.eventRegistrationEnabled) return { isOpen: false, reason: "system-closed" };
        if (Number.isFinite(ev.registrationStartAt) && now < ev.registrationStartAt) {
          return { isOpen: false, reason: "registration-not-open" };
        }
        if (
          ev.registrationClosed ||
          ev.status === "closed" ||
          Number.isFinite(ev.registrationDeadlineAt) && now > ev.registrationDeadlineAt
        ) return { isOpen: false, reason: "registration-closed" };
        if (!hasOpenSlots(ev)) return { isOpen: false, reason: "full" };
        if (
          ["cancelled", "canceled", "completed"].includes(ev.status) ||
          getEventClassification(ev, now) === "ended"
        ) return { isOpen: false, reason: "event-closed" };
        return { isOpen: true, reason: "available" };
      }

      function registrationOpeningLabel(ev) {
        try {
          return Number.isFinite(ev.registrationStartAt)
            ? new Date(ev.registrationStartAt).toLocaleString("en-PH", {
                timeZone: "Asia/Manila",
                dateStyle: "medium",
                timeStyle: "short",
              })
            : "";
        } catch (error) {
          console.warn("[Student Events] Could not format registration opening:", error);
          return "";
        }
      }

      function getRegistrationState(eventId) {
        return registrationStates.get(eventId) || "loading";
      }

      function renderRegistrationButton(ev, includeQr = false) {
        const state = getRegistrationState(ev.id);
        if (cancellationPendingIds.has(ev.id)) {
          return '<button type="button" class="btn-live-cancel" disabled>Cancelling...</button>';
        }
        if (registrationPendingIds.has(ev.id)) {
          return '<button type="button" class="btn-live-reg" disabled>Processing...</button>';
        }
        if (
          state !== "registered" &&
          getRegistrationAvailability(ev).reason === "registration-not-open"
        ) {
          return '<button type="button" class="btn-live-reg" disabled>Registration Not Yet Open</button>';
        }
        if (state === "loading") {
          return '<button type="button" class="btn-live-reg" disabled>Checking registration...</button>';
        }
        if (state === "registered") {
          const qrButton = includeQr
            ? `<button type="button" class="btn-live-qr" data-action="toggle-qr" data-event-id="${ev.id}">${openQrEventId === ev.id ? "Hide QR" : "Show my QR"}</button>`
            : "";
          const canCancel = Number.isFinite(ev.startAt) && ev.startAt > 0 && getNow() < ev.startAt;
          return `${qrButton}<button type="button" class="btn-live-reg" disabled>Registered</button>${canCancel ? `<button type="button" class="btn-live-cancel" data-action="cancel" data-event-id="${ev.id}">Cancel registration</button>` : ""}`;
        }
        const availability = getRegistrationAvailability(ev);
        if (availability.reason === "system-closed") {
          return `<button type="button" class="btn-live-reg" disabled>${EVENT_REGISTRATION_CLOSED_MESSAGE}</button>`;
        }
        if (availability.reason === "registration-not-open") {
          return '<button type="button" class="btn-live-reg" disabled>Registration Not Yet Open</button>';
        }
        if (availability.reason === "registration-closed") {
          return '<button type="button" class="btn-live-reg" disabled>Registration Closed</button>';
        }
        if (availability.reason === "full") {
          return '<button type="button" class="btn-live-reg" disabled>Fully Booked</button>';
        }
        if (availability.reason === "event-closed") {
          return '<button type="button" class="btn-live-reg" disabled>This event is no longer open for registration.</button>';
        }
        if (state === "error") {
          return `<button type="button" class="btn-live-reg" data-action="retry-registration" data-event-id="${ev.id}">Retry status</button>`;
        }
        return `
          <button type="button" class="btn-live-reg" data-action="register" data-event-id="${ev.id}">
            Register
          </button>
        `;
      }

      /* ---------------------------------------------------------
         FILTER MATCHING & LOGIC
      --------------------------------------------------------- */
      function matchesFilters(ev, isLiveSection = false) {
        const now = getNow();
        const classification = getEventClassification(ev, now);

        const evStatus = String(ev.status || "").toLowerCase();
        const isCancelled = isStudentEventCancelled(ev);
        const isRescheduled = evStatus === "rescheduled" || Boolean(ev.rescheduledFrom || ev.rescheduledDate);
        const isCompleted = evStatus === "completed" || classification === "ended";
        const isUpcoming = !isCancelled && !isRescheduled && !isCompleted && classification === "upcoming";

        const activeStatus = filterState.status || filterState.reg || "all";
        if (isCompleted && !isCancelled && activeStatus !== "completed") return false;

        // Date range matching
        const hasRange = Boolean(filterState.from && filterState.to);
        if (hasRange) {
          // Event matches if any part falls inside the range, whole days inclusive.
          const evStartDay = new Date(ev.startAt).toLocaleDateString("en-CA");
          const evEndDay = new Date(ev.endAt || ev.startAt).toLocaleDateString("en-CA");
          if (!(evStartDay <= filterState.to && evEndDay >= filterState.from)) {
            return false;
          }
        } else if (!isLiveSection) {
          // Without a range, hide ended events from All Events unless status is explicitly "completed".
          if (
            activeStatus !== "completed" &&
            classification === "ended" &&
            !(activeStatus === "all" && filterState.avail === "closed")
          ) return false;
        }

        // Search query
        if (filterState.q) {
          const q = filterState.q.toLowerCase().replace(/\s+/g, " ").trim();
          const eventName = ev.name.toLowerCase().replace(/\s+/g, " ").trim();
          if (!eventName.includes(q)) return false;
        }

        // Organization filter
        if (!matchesOrganization(ev, filterState.organization)) {
          return false;
        }

        // Category filter
        if (filterState.category !== "All Categories") {
          const evCat = ev.category.toLowerCase();
          const targetCat = filterState.category.toLowerCase();
          if (evCat !== targetCat && !evCat.includes(targetCat) && !targetCat.includes(evCat)) {
            return false;
          }
        }

        // Status filter: "all" | "upcoming" | "live" | "cancelled" | "rescheduled" | "completed"
        if (activeStatus === "upcoming") {
          if (!isUpcoming) return false;
        } else if (activeStatus === "live") {
          if (classification !== "live" || isCancelled || isRescheduled) return false;
        } else if (activeStatus === "cancelled") {
          if (!isCancelled) return false;
        } else if (activeStatus === "rescheduled") {
          if (!isRescheduled) return false;
        } else if (activeStatus === "completed") {
          if (!isCompleted) return false;
        }

        // Availability filter: "all" | "available" | "full" | "closed"
        const availability = getRegistrationAvailability(ev, now);
        const selectedAvailability = normalizeAvailability(filterState.avail);
        if (selectedAvailability === "available" && !availability.isOpen) return false;
        if (selectedAvailability === "full" && availability.reason !== "full") return false;
        if (selectedAvailability === "closed" && availability.isOpen) return false;

        return true;
      }

      /* ---------------------------------------------------------
         URL SYNC
      --------------------------------------------------------- */
      function readUrlParams() {
        const params = new URLSearchParams(window.location.search);
        if (params.has("q")) filterState.q = params.get("q").trim();
        if (params.has("organization")) {
          const requestedOrganization = params.get("organization").trim();
          const normalized = normalizeOrganizationIdentifier(requestedOrganization);
          const canonical = CANONICAL_ORGANIZATIONS.find((organization) =>
            organizationAliasKeys(organization).has(normalized),
          );
          filterState.organization = normalized === "campusstudentcouncil"
            ? "All Organizations"
            : canonical?.value || requestedOrganization;
        }
        if (params.has("category")) filterState.category = params.get("category").trim();
        if (params.has("from")) filterState.from = params.get("from").trim();
        if (params.has("to")) filterState.to = params.get("to").trim();
        if (params.has("preset")) filterState.quickPreset = params.get("preset").trim();
        if (params.has("status")) {
          filterState.status = params.get("status").trim();
          filterState.reg = filterState.status;
        } else if (params.has("reg")) {
          filterState.status = params.get("reg").trim();
          filterState.reg = filterState.status;
        }
        if (params.has("avail")) filterState.avail = normalizeAvailability(params.get("avail"));

        if (filterState.from && filterState.to && !filterState.quickPreset) {
          const todayStr = new Date().toLocaleDateString("en-CA");
          const [ty, tm, td] = todayStr.split("-").map(Number);
          const firstDay = `${ty}-${String(tm).padStart(2, "0")}-01`;
          const lastDay = `${ty}-${String(tm).padStart(2, "0")}-${String(new Date(ty, tm, 0).getDate()).padStart(2, "0")}`;
          if (filterState.from === firstDay && filterState.to === lastDay) {
            filterState.quickPreset = "this_month";
          } else if (filterState.from === todayStr && filterState.to === todayStr) {
            filterState.quickPreset = "today";
          }
        }

        // Sync input field
        const searchInput = document.getElementById("searchInput");
        if (searchInput) searchInput.value = filterState.q;

        // Sync dropdown labels
        updateDropdownButtons();
      }

      function writeUrlParams() {
        const url = new URL(window.location);
        if (filterState.q) url.searchParams.set("q", filterState.q);
        else url.searchParams.delete("q");

        if (filterState.organization && filterState.organization !== "All Organizations") {
          url.searchParams.set("organization", filterState.organization);
        } else {
          url.searchParams.delete("organization");
        }
        url.searchParams.delete("source");

        if (filterState.category && filterState.category !== "All Categories") url.searchParams.set("category", filterState.category);
        else url.searchParams.delete("category");

        if (filterState.from) url.searchParams.set("from", filterState.from);
        else url.searchParams.delete("from");

        if (filterState.to) url.searchParams.set("to", filterState.to);
        else url.searchParams.delete("to");

        if (filterState.quickPreset && filterState.quickPreset !== "all") url.searchParams.set("preset", filterState.quickPreset);
        else url.searchParams.delete("preset");

        const curStatus = filterState.status || filterState.reg || "all";
        if (curStatus && curStatus !== "all") {
          url.searchParams.set("status", curStatus);
          url.searchParams.delete("reg");
        } else {
          url.searchParams.delete("status");
          url.searchParams.delete("reg");
        }

        if (filterState.avail && filterState.avail !== "all") url.searchParams.set("avail", filterState.avail);
        else url.searchParams.delete("avail");

        window.history.replaceState(null, "", url.toString());
      }

      function updateDropdownButtons(statusLabel = "") {
        const organizationBtn = document.getElementById("organizationFilterBtn");
        const selectedOrganization = organizationFilterOptions.find(
          (option) => option.value === filterState.organization,
        ) || organizationFilterOptions.find((option) =>
          option.aliases.has(normalizeOrganizationIdentifier(filterState.organization)),
        );
        if (organizationBtn) {
          organizationBtn.textContent = selectedOrganization?.label || filterState.organization;
        }

        const catBtn = document.getElementById("categoryFilterBtn");
        if (catBtn) catBtn.textContent = filterState.category;

        const dateBtn = document.getElementById("dateRangeBtn");
        if (dateBtn) {
          const quickLabels = {
            today: "Today",
            tomorrow: "Tomorrow",
            this_week: "This week",
            this_weekend: "This weekend",
            next_week: "Next week",
            this_month: "This month",
            next_month: "Next month",
          };
          const label = filterState.from
            ? quickLabels[filterState.quickPreset] ||
              (filterState.from === filterState.to
                ? formatPhDateDisplay(filterState.from)
                : `${formatPhDateDisplay(filterState.from)} – ${formatPhDateDisplay(filterState.to)}`)
            : "All Dates";
          dateBtn.textContent = label;
          dateBtn.setAttribute("aria-label", `Date filter: ${label}`);
          dateBtn.classList.toggle("is-applied", Boolean(filterState.from));
        }

        const regBtn = document.getElementById("regFilterBtn") || document.getElementById("statusFilterBtn");
        if (regBtn) {
          const st = filterState.status || filterState.reg || "all";
          regBtn.textContent = statusLabel || getStatusFilterLabel(st);
        }

        const availBtn = document.getElementById("availFilterBtn");
        if (availBtn) {
          if (filterState.avail === "available" || filterState.avail === "open") availBtn.textContent = "Available to Join";
          else if (filterState.avail === "full") availBtn.textContent = "Full";
          else if (filterState.avail === "closed") availBtn.textContent = "Registration Closed";
          else availBtn.textContent = "Any Availability";
        }

        // Highlight active options in menus
        document.querySelectorAll(".filter-menu").forEach((menu) => {
          const type = menu.dataset.menu;
          menu.querySelectorAll(".filter-option").forEach((opt) => {
            const val = opt.dataset.value;
            let active = false;
            if (type === "organization") {
              const option = organizationFilterOptions.find(
                (candidate) => candidate.value === val,
              );
              active = val === filterState.organization ||
                Boolean(option?.aliases.has(
                  normalizeOrganizationIdentifier(filterState.organization),
                ));
            }
            if (type === "category") active = (val === filterState.category);
            if (type === "status" || type === "registration") active = (val === (filterState.status || filterState.reg || "all"));
            if (type === "availability") {
              if (filterState.avail === "available" || filterState.avail === "open") {
                active = (val === "available" || val === "open");
              } else {
                active = (val === filterState.avail);
              }
            }
            opt.classList.toggle("active", active);
          });
        });
      }

      function getStatusFilterLabel(status, forHeading = false) {
        const labels = {
          all: forHeading ? "Upcoming" : "All Events",
          upcoming: "Upcoming",
          live: "Ongoing (Live)",
          cancelled: "Cancelled",
          rescheduled: "Rescheduled",
          completed: "Completed",
        };
        return labels[String(status || "all").toLowerCase()] || "Upcoming";
      }

      /* ---------------------------------------------------------
         ACTIVE CHIPS
      --------------------------------------------------------- */
      function renderActiveChips() {
        const chipsRow = document.getElementById("activeChipsRow");
        const chipsList = document.getElementById("activeChipsList");
        if (!chipsRow || !chipsList) return;

        const chips = [];
        if (filterState.q) {
          chips.push({ key: "q", label: `Search: "${filterState.q}"` });
        }
        if (filterState.organization !== "All Organizations") {
          const selectedOrganization = organizationFilterOptions.find(
            (option) => option.value === filterState.organization,
          ) || organizationFilterOptions.find((option) =>
            option.aliases.has(normalizeOrganizationIdentifier(filterState.organization)),
          );
          chips.push({
            key: "organization",
            label: `Organization: ${selectedOrganization?.label || filterState.organization}`,
          });
        }
        if (filterState.category !== "All Categories") {
          chips.push({ key: "category", label: `Category: ${filterState.category}` });
        }
        if (filterState.from && filterState.to) {
          chips.push({
            key: "date",
            label: `Date: ${formatPhDateDisplay(filterState.from)} – ${formatPhDateDisplay(filterState.to)}`,
          });
        }
        const currentStatus = filterState.status || filterState.reg || "all";
        if (currentStatus !== "all") {
          let label = "All Events";
          if (currentStatus === "upcoming") label = "Upcoming";
          else if (currentStatus === "live") label = "Ongoing (Live)";
          else if (currentStatus === "cancelled") label = "Cancelled";
          else if (currentStatus === "rescheduled") label = "Rescheduled";
          else if (currentStatus === "completed") label = "Completed";
          chips.push({ key: "status", label: `Status: ${label}` });
        }
        if (filterState.avail && filterState.avail !== "all") {
          let label = "Any Availability";
          if (filterState.avail === "available" || filterState.avail === "open") label = "Available to Join";
          else if (filterState.avail === "full") label = "Full";
          else if (filterState.avail === "closed") label = "Registration Closed";
          chips.push({ key: "avail", label: `Availability: ${label}` });
        }

        if (!chips.length) {
          chipsRow.hidden = true;
          chipsList.innerHTML = "";
          return;
        }

        chipsRow.hidden = false;
        chipsList.innerHTML = chips
          .map(
            (c) => `
              <span class="filter-chip">
                <span>${escapeHTML(c.label)}</span>
                <button type="button" data-chip-key="${c.key}" aria-label="Remove ${escapeHTML(c.label)} filter">&times;</button>
              </span>
            `,
          )
          .join("");
      }

      function clearAllFilters() {
        filterState.q = "";
        filterState.organization = "All Organizations";
        filterState.category = "All Categories";
        filterState.from = "";
        filterState.to = "";
        filterState.quickPreset = "all";
        filterState.status = "all";
        filterState.reg = "all";
        filterState.avail = "all";
        filterState.showCount = 20;

        const searchInput = document.getElementById("searchInput");
        if (searchInput) searchInput.value = "";

        updateDropdownButtons();
        writeUrlParams();
        renderActiveChips();
        announce("All filters cleared.");
        loadEvents();
      }

      /* ---------------------------------------------------------
         DATE RANGE PICKER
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

        // Set initial view month based on today or existing filter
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

        // Close on escape
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && !panel.hidden) {
            closeDateRangePanel();
          }
        });

        // Close on click outside
        document.addEventListener("click", (e) => {
          if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) {
            closeDateRangePanel();
          }
        });
        if (closeBtn) {
          closeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            closeDateRangePanel();
          });
        }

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

        // Quick ranges
        document.querySelectorAll(".date-range-quick-btn").forEach((qBtn) => {
          qBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            applyQuickRange(qBtn.dataset.preset);
          });
        });

        // Inputs input & change
        if (inputStart) {
          inputStart.addEventListener("input", () => {
            const val = inputStart.value.trim();
            datePickerState.pendingStart = val;
            datePickerState.pendingPreset = "";
            if (isValidDateValue(val)) {
              const [y, m] = val.split("-").map(Number);
              datePickerState.viewYear = y;
              datePickerState.viewMonth = m - 1;
            }
            renderDatePickerCalendars();
            validateAndSyncDatePickerInputs();
          });
        }
        if (inputEnd) {
          inputEnd.addEventListener("input", () => {
            const val = inputEnd.value.trim();
            datePickerState.pendingEnd = val;
            datePickerState.pendingPreset = "";
            if (isValidDateValue(val)) {
              const [y, m] = val.split("-").map(Number);
              datePickerState.viewYear = y;
              datePickerState.viewMonth = m - 1;
            }
            renderDatePickerCalendars();
            validateAndSyncDatePickerInputs();
          });
        }

        ["calGrid1", "calGrid2"].forEach((gridId) => {
          const grid = document.getElementById(gridId);
          if (!grid) return;
          grid.addEventListener("pointerover", (event) => {
            const day = event.target.closest(".date-cal-day[data-iso]");
            if (day && datePickerState.pendingStart && !datePickerState.pendingEnd) {
              previewDateRange(day.dataset.iso);
            }
          });
          grid.addEventListener("pointerleave", () => {
            if (datePickerState.hoverDate) {
              datePickerState.hoverDate = "";
              renderDatePickerCalendars();
            }
          });
        });

        if (clearBtn) {
          clearBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            datePickerState.pendingStart = "";
            datePickerState.pendingEnd = "";
            datePickerState.pendingPreset = "all";
            datePickerState.hoverDate = "";
            validateAndSyncDatePickerInputs();
            renderDatePickerCalendars();
          });
        }

        if (cancelBtn) {
          cancelBtn.addEventListener("click", (e) => {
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
            if (s && en) {
              if (s > en) {
                const tmp = s;
                s = en;
                en = tmp;
              }
              filterState.from = s;
              filterState.to = en;
              filterState.quickPreset = datePickerState.pendingPreset || "";
              filterState.showCount = 20;
              updateDropdownButtons();
              writeUrlParams();
              renderActiveChips();
              closeDateRangePanel();
              announce(`Date range applied from ${formatPhDateDisplay(filterState.from)} to ${formatPhDateDisplay(filterState.to)}.`);
              loadEvents();
            } else if (!s && !en) {
              filterState.from = "";
              filterState.to = "";
              filterState.quickPreset = "all";
              filterState.showCount = 20;
              updateDropdownButtons();
              writeUrlParams();
              renderActiveChips();
              closeDateRangePanel();
              announce("Date filter removed.");
              loadEvents();
            }
          });
        }

        window.addEventListener("resize", () => {
          if (!panel.hidden) positionDateRangePanel();
        });
      }

      function positionDateRangePanel() {
        const btn = document.getElementById("dateRangeBtn");
        const panel = document.getElementById("dateRangePanel");
        if (!panel || !btn || panel.hidden) return;

        // On mobile, CSS handles the bottom-sheet layout.
        if (window.innerWidth <= 740) {
          panel.style.left = "";
          panel.style.right = "";
          panel.style.top = "";
          panel.style.position = "";
          panel.style.width = "";
          return;
        }

        const buttonRect = btn.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const margin = 16;
        const left = Math.max(margin, Math.min(buttonRect.right - panelRect.width, viewportWidth - panelRect.width - margin));
        const top = buttonRect.bottom + panelRect.height + margin > window.innerHeight
          ? Math.max(margin, buttonRect.top - panelRect.height - 8)
          : buttonRect.bottom + 8;
        panel.style.position = "fixed";
        panel.style.left = `${left}px`;
        panel.style.right = "auto";
        panel.style.top = `${top}px`;
      }

      function openDateRangePanel() {
        const btn = document.getElementById("dateRangeBtn");
        const panel = document.getElementById("dateRangePanel");
        if (!panel || !btn) return;

        datePickerState.pendingStart = filterState.from;
        datePickerState.pendingEnd = filterState.to;
        datePickerState.pendingPreset = filterState.from ? (filterState.quickPreset || "") : "all";

        if (filterState.from) {
          const parts = filterState.from.split("-").map(Number);
          datePickerState.viewYear = parts[0];
          datePickerState.viewMonth = parts[1] - 1;
        } else {
          const now = new Date();
          datePickerState.viewYear = now.getFullYear();
          datePickerState.viewMonth = now.getMonth();
        }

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
        validateAndSyncDatePickerInputs();
        renderDatePickerCalendars();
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
        panel.style.right = "";
        panel.style.top = "";
        panel.style.position = "";
        panel.style.width = "";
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
        datePickerState.pendingStart = filterState.from || "";
        datePickerState.pendingEnd = filterState.to || "";
        datePickerState.pendingPreset = filterState.from ? (filterState.quickPreset || "") : "all";
        datePickerState.hoverDate = "";
        validateAndSyncDatePickerInputs();
        renderDatePickerCalendars();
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
          datePickerState.pendingStart = "";
          datePickerState.pendingEnd = "";
          datePickerState.pendingPreset = "all";
          validateAndSyncDatePickerInputs();
          renderDatePickerCalendars();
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
          const day = curDate.getDay(); // 0 is Sunday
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
          const nextSun = new Date(curDate);
          nextSun.setDate(nextSun.getDate() + (7 - day));
          const nextSat = new Date(nextSun);
          nextSat.setDate(nextSat.getDate() + 6);
          startStr = nextSun.toLocaleDateString("en-CA");
          endStr = nextSat.toLocaleDateString("en-CA");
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

        datePickerState.pendingStart = startStr;
        datePickerState.pendingEnd = endStr;
        datePickerState.pendingPreset = preset;
        if (startStr) {
          const [year, month] = startStr.split("-").map(Number);
          datePickerState.viewYear = year;
          datePickerState.viewMonth = month - 1;
        }
        validateAndSyncDatePickerInputs();
        renderDatePickerCalendars();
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

        // Highlight active quick range preset
        const start = datePickerState.pendingStart;
        const end = datePickerState.pendingEnd || start;
        const todayStr = new Date().toLocaleDateString("en-CA");
        const [ty, tm, td] = todayStr.split("-").map(Number);
        const curDate = new Date(ty, tm - 1, td);
        const formatDate = (date) => date.toLocaleDateString("en-CA");
        const nextDay = (date) => {
          const result = new Date(date);
          result.setDate(result.getDate() + 1);
          return result;
        };
        const sunday = new Date(curDate);
        sunday.setDate(sunday.getDate() - sunday.getDay());
        const saturday = new Date(sunday);
        saturday.setDate(saturday.getDate() + 6);
        const nextSunday = new Date(sunday);
        nextSunday.setDate(nextSunday.getDate() + 7);
        const nextSaturday = new Date(nextSunday);
        nextSaturday.setDate(nextSaturday.getDate() + 6);
        const weekendStart = new Date(curDate);
        weekendStart.setDate(weekendStart.getDate() + (curDate.getDay() === 0 ? 0 : curDate.getDay() === 6 ? 0 : 6 - curDate.getDay()));
        const nextMonthYear = tm === 12 ? ty + 1 : ty;
        const nextMonthNumber = tm === 12 ? 1 : tm + 1;
        const quickRanges = {
          all: ["", ""],
          today: [todayStr, todayStr],
          tomorrow: [formatDate(nextDay(curDate)), formatDate(nextDay(curDate))],
          this_week: [formatDate(sunday), formatDate(saturday)],
          this_weekend: curDate.getDay() === 0
            ? [todayStr, todayStr]
            : [formatDate(weekendStart), formatDate(nextDay(weekendStart))],
          next_week: [formatDate(nextSunday), formatDate(nextSaturday)],
          this_month: [`${ty}-${String(tm).padStart(2, "0")}-01`, `${ty}-${String(tm).padStart(2, "0")}-${String(new Date(ty, tm, 0).getDate()).padStart(2, "0")}`],
          next_month: [`${nextMonthYear}-${String(nextMonthNumber).padStart(2, "0")}-01`, `${nextMonthYear}-${String(nextMonthNumber).padStart(2, "0")}-${String(new Date(nextMonthYear, nextMonthNumber, 0).getDate()).padStart(2, "0")}`],
        };

        document.querySelectorAll(".date-range-quick-btn").forEach((btn) => {
          const preset = btn.dataset.preset;
          const range = quickRanges[preset];
          const isMatch = Boolean(range && start === range[0] && end === (range[1] || range[0]));
          btn.classList.toggle("active", isMatch);
          btn.setAttribute("aria-pressed", String(isMatch));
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

        const firstDayOfWeek = dateObj.getDay(); // 0 is Sunday
        const totalDays = new Date(year, month + 1, 0).getDate();
        const todayStr = new Date().toLocaleDateString("en-CA");

        let start = datePickerState.pendingStart;
        let end = datePickerState.pendingEnd;
        if (start && end && start > end) {
          const temp = start;
          start = end;
          end = temp;
        }

        let html = "";
        for (let i = 0; i < firstDayOfWeek; i++) {
          html += '<button type="button" class="date-cal-day empty" tabindex="-1" disabled></button>';
        }

        for (let day = 1; day <= totalDays; day++) {
          const isoStr = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
          const isToday = isoStr === todayStr;
          const isStart = Boolean(start && isoStr === start);
          const isEnd = Boolean(end && isoStr === end);
          const rangeEnd = end || (datePickerState.hoverDate && datePickerState.pendingStart ? datePickerState.hoverDate : "");
          const rangeStart = start && rangeEnd && rangeEnd < start ? rangeEnd : start;
          const normalizedEnd = start && rangeEnd && rangeEnd < start ? start : rangeEnd;
          const isBetween = Boolean(rangeStart && normalizedEnd && isoStr > rangeStart && isoStr < normalizedEnd);

          // Check if any loaded events occur on this day
          let hasEvent = false;
          for (const ev of rawEventsMap.values()) {
            const evStart = new Date(ev.startAt).toLocaleDateString("en-CA");
            const evEnd = new Date(ev.endAt || ev.startAt).toLocaleDateString("en-CA");
            if (isoStr >= evStart && isoStr <= evEnd) {
              hasEvent = true;
              break;
            }
          }

          const classes = [
            "date-cal-day",
            isToday ? "today" : "",
            isStart ? "range-start" : "",
            isEnd ? "range-end" : "",
            isBetween ? "range-between" : "",
            hasEvent ? "has-event" : "",
          ].filter(Boolean).join(" ");

          const dateLabel = formatPhDateDisplay(isoStr);
          const pressed = isStart || isEnd ? 'aria-pressed="true"' : 'aria-pressed="false"';
          const current = isToday ? 'aria-current="date"' : "";

          html += `
            <button
              type="button"
              class="${classes}"
              data-iso="${isoStr}"
              aria-label="${dateLabel}"
              ${pressed}
              ${current}
            >${day}</button>
          `;
        }

        gridEl.innerHTML = html;

        gridEl.querySelectorAll(".date-cal-day:not(.empty)").forEach((dayBtn) => {
          dayBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            handleDateDayClick(dayBtn.dataset.iso);
          });
          dayBtn.addEventListener("keydown", (e) => {
            const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
            if (!offsets[e.key]) return;
            e.preventDefault();
            const [year, month, day] = dayBtn.dataset.iso.split("-").map(Number);
            const next = new Date(year, month - 1, day + offsets[e.key]);
            const nextIso = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
            const target = document.querySelector(`.date-cal-day[data-iso="${nextIso}"]`);
            if (target) {
              target.focus();
            } else {
              datePickerState.viewYear = next.getFullYear();
              datePickerState.viewMonth = next.getMonth();
              renderDatePickerCalendars();
              document.querySelector(`.date-cal-day[data-iso="${nextIso}"]`)?.focus();
            }
          });
        });
      }

      function previewDateRange(iso) {
        if (datePickerState.hoverDate === iso) return;
        datePickerState.hoverDate = iso;
        const start = datePickerState.pendingStart;
        const rangeStart = iso < start ? iso : start;
        const rangeEnd = iso < start ? start : iso;
        document.querySelectorAll(".date-cal-day[data-iso]").forEach((button) => {
          const date = button.dataset.iso;
          button.classList.toggle("range-between", date > rangeStart && date < rangeEnd);
          button.classList.toggle("range-preview-end", date === iso);
        });
      }

      function handleDateDayClick(iso) {
        datePickerState.pendingPreset = "";
        if (!datePickerState.pendingStart || (datePickerState.pendingStart && datePickerState.pendingEnd)) {
          // First click
          datePickerState.pendingStart = iso;
          datePickerState.pendingEnd = "";
        } else {
          // Second click
          if (iso < datePickerState.pendingStart) {
            datePickerState.pendingEnd = datePickerState.pendingStart;
            datePickerState.pendingStart = iso;
          } else {
            datePickerState.pendingEnd = iso;
          }
        }

        validateAndSyncDatePickerInputs();
        renderDatePickerCalendars();
      }

      function isValidDateValue(value) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const [year, month, day] = value.split("-").map(Number);
        const date = new Date(year, month - 1, day);
        return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
      }

      function validateAndSyncDatePickerInputs() {
        const inputStart = document.getElementById("dateRangeInputStart");
        const inputEnd = document.getElementById("dateRangeInputEnd");
        const valMsg = document.getElementById("dateRangeValidationMsg");
        const applyBtn = document.getElementById("dateRangeApplyBtn");

        const start = datePickerState.pendingStart;
        const end = datePickerState.pendingEnd;

        if (inputStart && document.activeElement !== inputStart) inputStart.value = start || "";
        if (inputEnd && document.activeElement !== inputEnd) inputEnd.value = end || "";

        const invalidDate = (start && !isValidDateValue(start)) || (end && !isValidDateValue(end));
        const reversed = start && end && start > end;
        if (valMsg) {
          valMsg.textContent = invalidDate
            ? "Enter a valid date (YYYY-MM-DD)."
            : reversed
              ? "Start date must be on or before end date."
              : "";
        }
        const unchanged = (start || end) === (filterState.from || "") &&
          (end || start) === (filterState.to || "");
        if (applyBtn) applyBtn.disabled = Boolean(invalidDate || reversed || unchanged);
      }

      /* ---------------------------------------------------------
         FIREBASE DATA LOADING
      --------------------------------------------------------- */
      function applyEventSnapshot(snapshot, request) {
        if (request !== loadRequestSequence) return;
        rawEventsMap.clear();
        try {
          const documents = new Map(
            snapshot.docs.map((eventDoc) => [eventDoc.id, eventDoc]),
          );
          eventPageDocuments.forEach((eventDoc, eventId) => {
            if (!documents.has(eventId)) documents.set(eventId, eventDoc);
          });
          documents.forEach((eventDoc) => {
            try {
              const data = eventDoc.data();
              const isCancelled = isStudentEventCancelled(data);
              if (!isStudentEventPublished(data) && !isCancelled) {
                logLoadStep("event-excluded", {
                  id: eventDoc.id,
                  title: data.eventName || data.title || data.name || "",
                  status: data.status || "",
                  reasonExcluded: "unpublished",
                });
                return;
              }
              const ev = normalizeEvent(eventDoc.id, data);
              if (!isStudentEventStatus(ev.status)) {
                logLoadStep("event-excluded", {
                  id: ev.id,
                  title: ev.name,
                  status: ev.status,
                  reasonExcluded: "status",
                });
                return;
              }
              if (!Number.isFinite(ev.startAt) || !Number.isFinite(ev.endAt) ||
                  ev.startAt <= 0 || ev.endAt <= 0) {
                const startFields = [
                  "dateISO", "eventDate", "event_date", "date", "startDate",
                  "start_date", "dateStart", "startDateTime", "start", "startAt",
                  "start_at", "schedule.date", "schedule.startDate", "schedule.startAt",
                ];
                const endFields = [
                  "endDateISO", "eventEndDate", "endDate", "end_date", "dateEnd",
                  "endDateTime", "end_date_time", "end", "endAt", "end_at",
                  "schedule.endDate",
                ];
                const readField = (field) =>
                  field.split(".").reduce((value, part) => value?.[part], data);
                const timeFields = [
                  "time", "startTime", "start_time", "timeStart", "time_start",
                  "endTime", "end_time", "timeEnd", "time_end",
                  "schedule.startTime", "schedule.endTime",
                ];
                const rawFields = (fields) => Object.fromEntries(
                  fields.map((field) => [field, readField(field) ?? null]),
                );
                const presentStartFields = startFields.filter((field) => {
                  const value = readField(field);
                  return value !== null && value !== undefined && value !== "";
                });
                const presentEndFields = endFields.filter((field) => {
                  const value = readField(field);
                  return value !== null && value !== undefined && value !== "";
                });
                const isInvalidStart = !Number.isFinite(ev.startAt) || ev.startAt <= 0;
                const candidateFields = isInvalidStart ? presentStartFields : presentEndFields;
                console.warn("[Student Events] event-skipped-invalid-date", {
                  id: ev.id,
                  title: ev.name,
                  reason: isInvalidStart
                    ? presentStartFields.length
                      ? "No supported start-date field parsed to a valid date."
                      : "No supported start-date field was present."
                    : presentEndFields.length
                      ? "No supported end-date field parsed to a valid date."
                      : "No supported end-date field was present.",
                  candidateFields: candidateFields.length
                    ? candidateFields
                    : isInvalidStart ? startFields : endFields,
                  rawDateFields: {
                    start: rawFields(startFields),
                    end: rawFields(endFields),
                  },
                  rawTimeFields: rawFields(timeFields),
                });
                return;
              }
              if (!isVisibleToStudentSafely(ev)) {
                logLoadStep("event-excluded", {
                  id: ev.id,
                  title: ev.name,
                  status: ev.status,
                  category: ev.category,
                  audience: ev.targetAudience,
                  reasonExcluded: "audience",
                });
                return;
              }
              rawEventsMap.set(ev.id, ev);
            } catch (error) {
              logLoadStep("event-normalization-error", {
                id: eventDoc.id,
                message: error?.message || String(error),
              });
              console.error("[Student Events] Could not normalize an event:", error);
            }
          });
          eventsLoading = false;
          eventLoadError = "";
          window.clearTimeout(eventLoadTimer);
          logLoadStep("events-first-render", { count: rawEventsMap.size });
          syncAttendanceListeners();
          startRegistrationListeners();
          renderAll();
          window.dispatchEvent(new Event("page-data-ready"));
        } catch (error) {
          setEventLoadError("Events could not be displayed. Please retry.", error);
        } finally {
          if (request === loadRequestSequence && !eventsLoading) {
            window.clearTimeout(eventLoadTimer);
          }
        }
      }

      async function loadNextEventPage(request = loadRequestSequence) {
        if (eventPageLoading || !eventHasMore || !eventCursor || !db) return;
        eventPageLoading = true;
        renderAllEvents();
        try {
          const publicStatuses = STUDENT_EVENT_QUERY_STATUSES;
          const snapshot = await getDocs(query(
            collection(db, "events"),
            where("status", "in", publicStatuses),
            orderBy(documentId()),
            startAfter(eventCursor),
            limit(EVENT_PAGE_SIZE),
          ));
          if (request !== loadRequestSequence) return;
          snapshot.docs.forEach((eventDoc) => {
            eventPageDocuments.set(eventDoc.id, eventDoc);
          });
          eventCursor = snapshot.docs.at(-1) || eventCursor;
          eventHasMore = snapshot.size === EVENT_PAGE_SIZE;
          logLoadStep("events-next-page-success", { count: snapshot.size });
          applyEventSnapshot({
            docs: [...firstPageEventDocuments.values()],
          }, request);
        } catch (error) {
          if (request !== loadRequestSequence) return;
          console.error("[Student Events] Could not load the next event page:", error);
          showToast("More events could not be loaded. Please try again.");
        } finally {
          eventPageLoading = false;
          if (request === loadRequestSequence) renderAllEvents();
        }
      }

      async function startEventsLoad(user = auth?.currentUser) {
        const request = ++loadRequestSequence;
        eventsUnsubscribe?.();
        eventsUnsubscribe = null;
        clearRegistrationListeners();
        eventCursor = null;
        eventHasMore = false;
        eventPageLoading = false;
        firstPageEventDocuments.clear();
        eventPageDocuments.clear();
        eventsLoading = true;
        eventLoadError = "";
        rawEventsMap.clear();
        renderAll();
        startEventLoadTimeout(request);
        logLoadStep("events-load-start", {
          authenticated: Boolean(user),
          rtdbConfigured: isRtdbConfigured,
          databaseURL: rtdb?.app?.options?.databaseURL || "",
        });

        if (!user || !db) {
          setEventLoadError(
            !user ? "Sign in to load events." : "Event services are not configured. Please retry.",
          );
          return;
        }

        let profileFetchFailed = false;
        try {
          logLoadStep("profile-fetch-start", { uid: user.uid });
          const profile = await loadStudentProfile(user);
          if (request !== loadRequestSequence) return;
          Object.assign(studentProfile, getStudentAudienceProfile(profile));
          renderStudentSidebar(profile);
          logLoadStep("profile-fetch-success", { uid: user.uid, found: true });
        } catch (error) {
          profileFetchFailed = true;
          logLoadStep("profile-fetch-failure", {
            uid: user.uid,
            code: error?.code || "",
          });
          if (String(error?.message || "").includes("not a student profile")) {
            clearCachedStudentProfile();
            window.location.replace("StudentLogin.html");
            return;
          }
          setEventLoadError(
            "Your student profile could not be loaded. Check your connection and retry.",
            error,
          );
        } finally {
          if (request === loadRequestSequence && !profileFetchFailed) {
            try {
              logLoadStep("events-query-start", {
                collection: "events",
                statusFilter: [
                  "approved",
                  "published",
                  "completed",
                  "rescheduled",
                  "cancelled",
                  "canceled",
                ],
              });
              const publicStatuses = STUDENT_EVENT_QUERY_STATUSES;
              const eventsQuery = query(
                collection(db, "events"),
                where("status", "in", publicStatuses),
                orderBy(documentId()),
                limit(EVENT_PAGE_SIZE),
              );
              eventsUnsubscribe = onSnapshot(
                eventsQuery,
                (snapshot) => {
                  logLoadStep("events-query-success", { count: snapshot.size });
                  firstPageEventDocuments = new Map(
                    snapshot.docs.map((eventDoc) => [eventDoc.id, eventDoc]),
                  );
                  if (!eventPageDocuments.size) {
                    eventCursor = snapshot.docs.at(-1) || null;
                    eventHasMore = snapshot.size === EVENT_PAGE_SIZE;
                  }
                  applyEventSnapshot({
                    docs: [...firstPageEventDocuments.values()],
                  }, request);
                },
                (error) => {
                  logLoadStep("events-query-failure", {
                    code: error?.code || "",
                  });
                  setEventLoadError(
                    error?.code === "permission-denied"
                      ? "You do not have permission to read events. Sign in again or contact support."
                      : "Events could not be loaded. Check your connection and retry.",
                    error,
                  );
                },
              );
            } catch (error) {
              logLoadStep("events-query-failure", {
                code: error?.code || "",
              });
              setEventLoadError(
                error?.code === "permission-denied"
                  ? "You do not have permission to read events. Sign in again or contact support."
                  : "Events could not be loaded. Check your connection and retry.",
                error,
              );
            } finally {
              logLoadStep("events-query-listener-attached");
            }
          }
        }
      }

      function loadEvents() {
        renderAll();
      }

      function clearRegistrationListeners() {
        registrationUnsubscribe?.();
        rtdbRegistrationUnsubscribe?.();
        registrationUnsubscribe = null;
        rtdbRegistrationUnsubscribe = null;
        registrationQueryUid = "";
        registrationSnapshotReady = false;
        registrationQueryError = false;
        registrationRecords.clear();
        rtdbRegistrationRecords.clear();
        registrationStates.clear();
        registeredEventIds.clear();
      }

      function syncRegistrationStates() {
        registrationStates.clear();
        registeredEventIds.clear();
        const mergedRegistrations = mergeUserRegistrationMaps(
          registrationRecords,
          rtdbRegistrationRecords,
        );
        rawEventsMap.forEach((_, eventId) => {
          if (!registrationSnapshotReady) {
            registrationStates.set(eventId, "loading");
            return;
          }
          const registration = mergedRegistrations.get(eventId);
          if (registrationQueryError && !registration) {
            registrationStates.set(eventId, "error");
            return;
          }
          const isRegistered = Boolean(
            registration && isRegistrationActive(registration),
          );
          registrationStates.set(
            eventId,
            isRegistered ? "registered" : "not-registered",
          );
          if (isRegistered) registeredEventIds.add(eventId);
          const event = rawEventsMap.get(eventId);
          if (event) {
            const registeredCount = Math.max(
              0,
              Math.floor(Number(event.registeredCount) || 0),
            );
            const displayedCount = isRegistered
              ? Math.max(registeredCount, 1)
              : registeredCount;
            event.registeredCount = displayedCount;
            event.expectedParticipants = displayedCount;
          }
        });
      }

      function startRegistrationListeners(forceRefresh = false) {
        if (!currentUid || (!db && !rtdb)) {
          rawEventsMap.forEach((_, eventId) => {
            registrationStates.set(eventId, "error");
          });
          return;
        }
        if (
          registrationQueryUid === currentUid &&
          !forceRefresh &&
          (registrationUnsubscribe || rtdbRegistrationUnsubscribe)
        ) {
          syncRegistrationStates();
          return;
        }

        registrationUnsubscribe?.();
        rtdbRegistrationUnsubscribe?.();
        registrationUnsubscribe = null;
        rtdbRegistrationUnsubscribe = null;
        registrationQueryUid = currentUid;
        registrationSnapshotReady = false;
        registrationQueryError = false;
        registrationRecords.clear();
        rtdbRegistrationRecords.clear();
        syncRegistrationStates();
        const listenerUid = currentUid;
        if (isRtdbConfigured && rtdb) {
          rtdbRegistrationUnsubscribe = onValue(
            ref(rtdb, `userRegistrations/${listenerUid}`),
            (snapshot) => {
              if (currentUid !== listenerUid) return;
              rtdbRegistrationRecords.clear();
              Object.entries(snapshot.val() || {}).forEach(([eventId, registration]) => {
                rtdbRegistrationRecords.set(eventId, registration);
              });
              registrationQueryError = false;
              registrationSnapshotReady = true;
              syncRegistrationStates();
              syncAttendanceListeners();
              renderAll();
            },
            (error) => {
              if (currentUid !== listenerUid) return;
              registrationQueryError = true;
              registrationSnapshotReady = true;
              console.warn("[Student Events] RTDB registrations are unavailable:", error);
              syncRegistrationStates();
              renderAll();
            },
          );
        }
        if (db && isFirebaseConfigured) {
          logLoadStep("registration-query-start", {
            uid: listenerUid,
            collectionGroup: "registrations",
          });
          try {
            registrationUnsubscribe = onSnapshot(
              query(
                collectionGroup(db, "registrations"),
                where("uid", "==", listenerUid),
              ),
              (snapshot) => {
                if (currentUid !== listenerUid) return;
                registrationRecords.clear();
                snapshot.docs.forEach((registrationDoc) => {
                  const eventId = registrationDoc.ref.parent.parent?.id;
                  if (!eventId) return;
                  registrationRecords.set(eventId, registrationDoc.data());
                });
                registrationSnapshotReady = true;
                registrationQueryError = false;
                syncRegistrationStates();
                logLoadStep("registration-query-success", {
                  uid: listenerUid,
                  count: snapshot.size,
                });
                syncAttendanceListeners();
                renderAll();
              },
              (error) => {
                if (currentUid !== listenerUid) return;
                registrationQueryError = true;
                registrationSnapshotReady = true;
                syncRegistrationStates();
                logLoadStep("registration-query-failure", {
                  code: error?.code || "",
                });
                console.warn("[Student Events] Firestore registrations are unavailable:", error);
                renderAll();
              },
            );
          } catch (error) {
            registrationQueryError = true;
            registrationSnapshotReady = true;
            syncRegistrationStates();
            logLoadStep("registration-query-failure", {
              code: error?.code || "",
            });
            console.warn("[Student Events] Could not attach registration listener:", error);
            renderAll();
          }
        }
        if (!db && !rtdb) {
          registrationSnapshotReady = true;
          registrationQueryError = true;
          syncRegistrationStates();
          renderAll();
        }
      }

      /* ---------------------------------------------------------
         ATTENDANCE LISTENERS
      --------------------------------------------------------- */
      function syncAttendanceListeners() {
        if (!currentUid || !isRtdbConfigured) return;
        const now = getNow();

        // Find all live events the student registered for
        const liveRegisteredIds = new Set();
        rawEventsMap.forEach((ev) => {
          if (registeredEventIds.has(ev.id) && getEventClassification(ev, now) === "live") {
            liveRegisteredIds.add(ev.id);
          }
        });

        // Detach listeners for events no longer live or registered
        for (const [evId, unsub] of attendanceListeners.entries()) {
          if (!liveRegisteredIds.has(evId)) {
            unsub();
            attendanceListeners.delete(evId);
            attendanceMap.delete(evId);
          }
        }

        // Attach listeners for newly live registered events
        liveRegisteredIds.forEach((evId) => {
          if (!attendanceListeners.has(evId)) {
            const refs = [
              ref(rtdb, `attendance/${evId}/${currentUid}`),
              ref(rtdb, `events/${evId}/attendance/${currentUid}`),
              ref(rtdb, `eventAttendance/${evId}/${currentUid}`),
            ];
            const values = [null, null, null];
            const unsubscribers = refs.map((attRef, index) => {
              const listener = (snap) => {
                values[index] = snap.val();
                const attendance = values
                  .filter(Boolean)
                  .reduce((latest, candidate) =>
                    !latest || Number(candidate.scannedAt) >= Number(latest.scannedAt)
                      ? candidate
                      : latest,
                  null);
                if (attendance) {
                  attendanceMap.set(evId, attendance);
                  if (openQrEventId === evId) openQrEventId = null;
                } else {
                  attendanceMap.delete(evId);
                }
                renderHappeningNow();
              };
              onValue(attRef, listener);
              return () => off(attRef, "value", listener);
            });
            attendanceListeners.set(evId, () => {
              unsubscribers.forEach((unsubscribe) => unsubscribe());
            });
          }
        });
      }

      /* ---------------------------------------------------------
         RENDERING: HAPPENING NOW
      --------------------------------------------------------- */
      function renderHappeningNow() {
        const panel = document.getElementById("happeningNowPanel");
        const list = document.getElementById("happeningNowList");
        const countBadge = document.getElementById("happeningNowCountBadge");
        if (!panel || !list) return;
        const activeStatus = String(filterState.status || filterState.reg || "all").toLowerCase();
        panel.hidden = activeStatus !== "all";
        if (panel.hidden) return;
        if (eventsLoading) {
          list.innerHTML = '<div class="rv-events-loading-state">Loading live events...</div>';
          return;
        }
        if (eventLoadError) {
          list.innerHTML = `
            <div class="empty-state-card" role="alert">
              <p>${escapeHTML(eventLoadError)}</p>
              <button type="button" class="empty-state-btn" data-retry-events>Retry</button>
            </div>
          `;
          countBadge.hidden = true;
          return;
        }

        const now = getNow();
        const liveEvents = [];
        const upcomingEvents = [];

        rawEventsMap.forEach((ev) => {
          if (!matchesFilters(ev, true)) return;
          const classification = getEventClassification(ev, now);
          const status = String(ev.status || "").toLowerCase();
          const cancelled = ev.cancelled === true || ev.canceled === true ||
            status === "cancelled" || status === "canceled";
          if (!cancelled && classification === "live") {
            liveEvents.push(ev);
          } else if (classification === "upcoming") {
            upcomingEvents.push(ev);
          }
        });

        // Sort live by startAt
        liveEvents.sort((a, b) => a.startAt - b.startAt);
        upcomingEvents.sort((a, b) => a.startAt - b.startAt);

        if (liveEvents.length > 0) {
          countBadge.hidden = false;
          countBadge.textContent = `${liveEvents.length} live`;

          list.innerHTML = liveEvents
            .map((ev) => {
              const isRegistered = getRegistrationState(ev.id) === "registered";
              const attendance = attendanceMap.get(ev.id);
              const isCheckedIn = Boolean(attendance);
              const openSlots = hasOpenSlots(ev);

              const startAt = ev.startAt;
              const endAt = ev.endAt || (startAt + 3 * 3600 * 1000);
              const totalDuration = Math.max(1, endAt - startAt);
              const elapsedMs = Math.max(0, now - startAt);
              const percent = Math.min(100, Math.max(0, Math.round((elapsedMs / totalDuration) * 100)));
              const timeLeft = Math.max(0, endAt - now);
              const timeLeftStr = `Ends in ${formatDuration(timeLeft)}`;

              const checkedInStr = ev.checkedInCount !== undefined ? ` • ${ev.checkedInCount} checked in` : "";

              // Action buttons
              let actionsHtml = "";
              if (isCheckedIn) {
                const scanTime = attendance?.scannedAt ? formatTime(attendance.scannedAt) : formatTime(now);
                actionsHtml = `
                  <span class="badge-checked-in">
                    <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                      <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd"/>
                    </svg>
                    Checked in ${scanTime}
                  </span>
                `;
              } else if (isRegistered) {
                actionsHtml = renderRegistrationButton(ev, true);
              } else {
                actionsHtml = renderRegistrationButton(ev);
              }

              // Details toggle
              const isDetailsOpen = openDetailsEventIds.has(ev.id);

              let detailsBlock = "";
              if (isDetailsOpen) {
                const capacity = Number(ev.capacity || 0);
                const registeredCount = Math.max(
                  0,
                  Math.floor(Number(ev.registeredCount) || 0),
                );
                const capText = capacity ? `${registeredCount} / ${capacity}` : "Unlimited";
                const slotsLeft = capacity
                  ? Math.max(0, Math.min(capacity, capacity - registeredCount))
                  : "Open";
                detailsBlock = `
                  <div class="live-details-expand">
                    <p class="rv-event-description">${escapeHTML(ev.description || "No description provided.")}</p>
                    <div class="rv-event-meta">
                      <span><strong>Organizer:</strong> ${escapeHTML(ev.organizerName)}</span>
                      <span><strong>Source:</strong> ${escapeHTML(ev.source)}</span>
                      <span><strong>Registered:</strong> ${capText}</span>
                      <span><strong>Slots left:</strong> ${slotsLeft}</span>
                    </div>
                  </div>
                `;
              }

              // Inline QR Panel
              let qrBlock = "";
              if (openQrEventId === ev.id) {
                qrBlock = `
                  <div class="inline-qr-panel" id="inlineQrBox_${ev.id}">
                    <strong class="inline-qr-name">${escapeHTML(studentProfile.fullName)}</strong>
                    <span class="inline-qr-num">${escapeHTML(studentProfile.studentNo)}</span>
                    <div class="inline-qr-canvas-box">
                      <canvas id="inlineQrCanvas_${ev.id}" width="160" height="160" aria-label="Attendance QR Code"></canvas>
                    </div>
                    <p class="inline-qr-note">Show this at the entrance.</p>
                  </div>
                `;
              }

              return `
                <article class="live-card" data-event-id="${ev.id}">
                  <div class="live-card-top">
                    <div class="live-card-tags">
                      <span class="live-pulse-badge">
                        <span class="live-dot" aria-hidden="true"></span>
                        Live
                      </span>
                      <span class="filter-chip rv-event-category-chip">${escapeHTML(ev.category)}</span>
                      <span class="filter-chip rv-event-source-chip">${escapeHTML(ev.source === "Organizational" && ev.organizationName ? `Organized by ${ev.organizationName}` : ev.source)}</span>
                    </div>
                    <span class="live-time-left">${timeLeftStr}</span>
                  </div>

                  <h3 class="live-card-title">${escapeHTML(ev.name)}</h3>

                  <div class="live-card-meta">
                    <span>
                      <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor" class="rv-event-meta-icon">
                        <path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z" clip-rule="evenodd"/>
                      </svg>
                      ${formatTime(ev.startAt)} – ${formatTime(endAt)}
                    </span>
                    <span>
                      <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor" class="rv-event-meta-icon">
                        <path fill-rule="evenodd" d="M5.05 4.05a7 7 0 119.9 9.9L10 18.9l-4.95-4.95a7 7 0 010-9.9zM10 11a2 2 0 100-4 2 2 0 000 4z" clip-rule="evenodd"/>
                      </svg>
                      ${escapeHTML(ev.venue)}
                    </span>
                  </div>

                  <div class="live-progress-container">
                    <div class="live-progress-bar" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100">
                      <div class="live-progress-fill" style="width: ${percent}%;"></div>
                    </div>
                    <div class="live-progress-label">
                      <span>${percent}% done${checkedInStr}</span>
                    </div>
                  </div>

                  ${detailsBlock}
                  ${qrBlock}

                  <div class="live-card-actions">
                    <div class="live-card-buttons">
                      ${actionsHtml}
                    </div>
                    <button type="button" class="btn-live-details" data-action="open-modal" data-event-id="${ev.id}">
                      Details
                    </button>
                  </div>
                </article>
              `;
            })
            .join("");

          // Render canvas if QR is open
          if (openQrEventId) {
            const canvas = document.getElementById(`inlineQrCanvas_${openQrEventId}`);
            if (canvas) {
              getStudentQrPayload().then((payload) => renderQrToCanvas(canvas, payload));
            }
          }
        } else {
          countBadge.hidden = true;
          let nextUpHint = "";
          if (upcomingEvents.length > 0) {
            const nextEv = upcomingEvents[0];
            const msUntil = nextEv.startAt - now;
            if (msUntil < 24 * 3600 * 1000) {
              nextUpHint = `Next up: ${escapeHTML(nextEv.name)} starts in ${formatDuration(msUntil)}.`;
            } else {
              nextUpHint = `Next up: ${escapeHTML(nextEv.name)} on ${formatPhDateDisplay(toPhDateStr(nextEv.startAt))}.`;
            }
          }

          list.innerHTML = `
            <div class="empty-state-card">
              <p>No ongoing events</p>
              ${nextUpHint ? `<p class="empty-next-up">${nextUpHint}</p>` : ""}
            </div>
          `;
        }
      }

      /* ---------------------------------------------------------
         RENDERING: ALL EVENTS
      --------------------------------------------------------- */
      function renderAllEvents() {
        const list = document.getElementById("upcomingEventsList");
        const countEl = document.getElementById("allEventsShowingCount");
        const showMoreWrap = document.getElementById("allEventsShowMoreWrap");
        const showMoreBtn = document.getElementById("allEventsShowMoreBtn");
        if (!list || !countEl) return;
        if (eventsLoading) {
          list.replaceChildren();
          countEl.textContent = "";
          if (showMoreWrap) showMoreWrap.hidden = true;
          return;
        }
        if (eventLoadError) {
          list.innerHTML = `
            <div class="empty-state-card" role="alert">
              <p>${escapeHTML(eventLoadError)}</p>
              <button type="button" class="empty-state-btn" data-retry-events>Retry</button>
            </div>
          `;
          countEl.textContent = "";
          if (showMoreWrap) showMoreWrap.hidden = true;
          return;
        }

        const now = getNow();
        const hasRange = Boolean(filterState.from && filterState.to);
        const activeStatus = String(filterState.status || filterState.reg || "all").toLowerCase();
        const heading = document.getElementById("allEventsHeading");
        if (heading?.firstChild?.nodeType === Node.TEXT_NODE) {
          heading.firstChild.nodeValue = `\n              ${getStatusFilterLabel(activeStatus, true)} `;
        }

        const matching = [];
        rawEventsMap.forEach((ev) => {
          if (matchesFilters(ev, false)) {
            matching.push(ev);
          }
        });

        matching.sort((first, second) => {
          const firstStart = Number(first.startAt) || 0;
          const secondStart = Number(second.startAt) || 0;
          if (activeStatus === "completed") {
            const firstEnd = Number(first.endAt) || firstStart;
            const secondEnd = Number(second.endAt) || secondStart;
            return secondEnd - firstEnd || secondStart - firstStart;
          }
          return firstStart - secondStart;
        });

        const displayedEvents = matching.filter((ev) => {
          const status = String(ev.status || "").toLowerCase();
          const cancelled = ev.cancelled === true || ev.canceled === true ||
            status === "cancelled" || status === "canceled";
          if (activeStatus === "cancelled") return cancelled;
          if (cancelled) return false;
          if (activeStatus === "completed") return true;
          if (activeStatus !== "all") return true;
          const completed = ["completed", "complete", "ended", "finished"].includes(status) ||
            getEventClassification(ev, now) === "ended";
          return !completed && getEventClassification(ev, now) !== "live";
        });
        const visibleCount = Math.min(displayedEvents.length, filterState.showCount);

        let countText = `Showing ${visibleCount} event${visibleCount === 1 ? "" : "s"}`;
        if (hasRange) {
          countText += ` from ${formatPhDateDisplay(filterState.from)} to ${formatPhDateDisplay(filterState.to)}`;
        }
        countEl.textContent = displayedEvents.length ? countText : "";

        if (showMoreWrap && showMoreBtn) {
          if (displayedEvents.length > filterState.showCount || eventHasMore) {
            showMoreWrap.hidden = false;
            showMoreBtn.disabled = eventPageLoading;
            showMoreBtn.textContent = eventPageLoading ? "Loading..." : "Show more";
            showMoreBtn.onclick = async () => {
              filterState.showCount += 20;
              if (filterState.showCount >= matching.length && eventHasMore) {
                await loadNextEventPage();
              } else {
                renderAllEvents();
              }
            };
          } else {
            showMoreWrap.hidden = true;
          }
        }

        if (displayedEvents.length === 0) {
          list.innerHTML = `
            <div class="empty-state-card">
              <p>No events match your filters.</p>
              <button type="button" class="empty-state-btn" id="emptyClearAllFiltersBtn">Clear filters</button>
            </div>
          `;
          const emptyBtn = document.getElementById("emptyClearAllFiltersBtn");
          if (emptyBtn) emptyBtn.addEventListener("click", clearAllFilters);
          return;
        }

        const eventsToDisplay = displayedEvents.slice(0, filterState.showCount);

        list.innerHTML = eventsToDisplay
          .map((ev) => {
            const classification = getEventClassification(ev, now);
            const isEnded = classification === "ended";
            const isLive = classification === "live";

            // Date badge and card details
            const phDateStr = toPhDateStr(ev.startAt);
            const endDateStr = toPhDateStr(ev.endAt);
            const dateParts = phDateStr ? phDateStr.split("-").map(Number) : [];
            const [year, month, day] = dateParts;
            const dateObj = dateParts.length === 3 && dateParts.every(Number.isFinite)
              ? new Date(year, month - 1, day)
              : null;
            const monthLabel = dateObj && !Number.isNaN(dateObj.getTime())
              ? dateObj.toLocaleDateString("en-US", { month: "short" }).toUpperCase()
              : "—";
            const dayLabel = Number.isInteger(day) && day > 0 ? day : "—";
            const dateLabel = phDateStr
              ? `${formatPhDateDisplay(phDateStr)}${
                  endDateStr && endDateStr !== phDateStr
                    ? ` – ${formatPhDateDisplay(endDateStr)}`
                    : ""
                }`
              : "—";

            const evStatus = String(ev.status || "").toLowerCase();
            const isCancelled = isStudentEventCancelled(ev);
            const isRescheduled = evStatus === "rescheduled" || Boolean(ev.rescheduledFrom || ev.rescheduledDate);
            const normalizedStatus = isCancelled
              ? "cancelled"
              : isRescheduled
                ? "rescheduled"
                : isEnded
                  ? "completed"
                  : isLive
                    ? "ongoing"
                    : ({
                        canceled: "cancelled",
                        rejected: "disapproved",
                        complete: "completed",
                        ended: "completed",
                        finished: "completed",
                        live: "ongoing",
                      }[evStatus] || evStatus);
            const statusKey = [
              "draft",
              "pending",
              "approved",
              "published",
              "disapproved",
              "cancelled",
              "rescheduled",
              "completed",
              "expired",
              "ongoing",
            ].includes(normalizedStatus)
              ? normalizedStatus
              : "published";
            const statusLabels = {
              draft: "Draft",
              pending: "Pending",
              approved: "Approved",
              published: "Published",
              disapproved: "Disapproved",
              cancelled: "Cancelled",
              rescheduled: "Rescheduled",
              completed: "Completed",
              expired: "Expired",
              ongoing: "Ongoing",
            };
            const statusLabel = statusLabels[statusKey];
            const cancellationReason = isCancelled
              ? getStudentEventCancellationReason(ev)
              : "";

            const capacity = ev.capacity === null || ev.capacity === undefined || ev.capacity === ""
              ? null
              : Number(ev.capacity);
            const registeredCount = Math.max(
              0,
              Math.floor(Number(ev.registeredCount) || 0),
            );
            const openSlots = Number.isFinite(capacity)
              ? Math.max(0, Math.min(capacity, capacity - registeredCount))
              : null;
            const capacityLabel = openSlots === null
              ? "No capacity limit"
              : `${openSlots} out of ${capacity} Slots are Open`;

            const organizerName = ev.organizerName && ev.organizerName !== "Event Organizer"
              ? ev.organizerName
              : ev.organizationName || ev.organizerName || "Event Organizer";
            const sourceLabel = ev.source === "Organizational" && ev.organizationName
              ? `Organized by ${ev.organizationName}`
              : ev.source || "Not specified";

            return `
              <article class="student-event-card" data-event-id="${escapeHTML(ev.id)}">
                <header class="student-event-card-header">
                  <div class="student-event-card-titles">
                    <h3 class="student-event-card-title">${escapeHTML(ev.name)}</h3>
                    <p class="student-event-organizer"><strong>Event Organizer:</strong> ${escapeHTML(organizerName)}</p>
                    <p class="student-event-source"><strong>Source:</strong> ${escapeHTML(sourceLabel)}</p>
                  </div>
                  <div class="student-event-date-tile" aria-label="${escapeHTML(dateLabel)}">
                    <small>${escapeHTML(monthLabel)}</small>
                    <strong>${escapeHTML(dayLabel)}</strong>
                  </div>
                </header>
                <div class="student-event-card-details">
                  <span><strong>Date:</strong> ${escapeHTML(dateLabel)}</span>
                  <span><strong>Start:</strong> ${escapeHTML(formatTime(ev.startAt))}</span>
                  <span><strong>End:</strong> ${escapeHTML(ev.hasExplicitEndTime ? formatTime(ev.endAt) : "TBA")}</span>
                  <span><strong>Venue:</strong> ${escapeHTML(ev.venue || "—")} ${window.RecovibeGoogleMapsPinMarkup?.(ev, ev.venue) || ""}</span>
                  <span class="student-event-capacity"><strong>Capacity:</strong> ${escapeHTML(capacityLabel)}</span>
                </div>
                ${isCancelled ? `<p class="student-event-cancelled-notice"><strong>Cancelled:</strong> This event will not proceed on this schedule.${cancellationReason ? `<br><strong>Reason:</strong> ${escapeHTML(cancellationReason)}` : ""}</p>` : ""}
                <footer class="student-event-card-footer">
                  <div class="student-event-card-pills">
                    <span class="student-event-category-pill">${escapeHTML(ev.category || "General")}</span>
                    <span class="student-event-status-pill is-${statusKey}">${escapeHTML(statusLabel)}</span>
                  </div>
                  <div class="student-event-card-actions">
                    <button class="student-event-details-btn" type="button" data-action="open-modal" data-event-id="${escapeHTML(ev.id)}">View Details</button>
                  </div>
                </footer>
              </article>
            `;
          })
          .join("");
      }

      function renderAll() {
        updateOrganizationFilterOptions();
        renderHappeningNow();
        renderAllEvents();
        renderActiveChips();
      }

      function handleAccessSettingsChanged(event) {
        if (event.detail?.error) return;
        systemAccessSettings = {
          ...systemAccessSettings,
          ...event.detail,
        };
        renderAll();
      }

      window.addEventListener(
        "system-access-settings-changed",
        handleAccessSettingsChanged,
      );

      /* ---------------------------------------------------------
         USER ACTIONS: REGISTER & CANCEL
      --------------------------------------------------------- */
      function registrationFailure(message) {
        return { success: false, message };
      }

      async function handleRegister(eventId) {
        const ev = rawEventsMap.get(eventId);
        const evName = ev ? ev.name : "event";

        try {
          systemAccessSettings = await readSystemAccessSettings(db);
        } catch (error) {
          if (isResourceExhausted(error)) {
          systemAccessSettings = getCachedSystemAccessSettings();
          const notice = "Firestore is busy. Using your last available registration settings.";
          console.warn("[Student Events] Using cached registration settings after quota exhaustion.");
          showToast(notice);
          announce(notice);
          } else {
          console.error("[Student Events] Could not verify registration availability:", {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          });
          const message = "Could not verify event registration availability. Check your connection and try again.";
          showToast(message);
          announce("Could not verify event registration availability.");
          return registrationFailure(message);
          }
        }
        if (!systemAccessSettings.eventRegistrationEnabled) {
          showToast(EVENT_REGISTRATION_CLOSED_MESSAGE);
          announce(EVENT_REGISTRATION_CLOSED_MESSAGE);
          renderAll();
          return registrationFailure(EVENT_REGISTRATION_CLOSED_MESSAGE);
        }

        if (registrationPendingIds.has(eventId)) {
          return registrationFailure("Registration is already in progress.");
        }
        const eventStatus = String(ev?.status || "").toLowerCase();
        const eventIsClosed = Boolean(
          ev &&
            (ev.registrationClosed ||
              eventStatus === "closed" ||
              Number.isFinite(ev.registrationDeadlineAt) &&
                getNow() > ev.registrationDeadlineAt),
        );
        if (eventIsClosed) {
          showToast("Registration Closed");
          announce("Registration Closed");
          renderAll();
          return registrationFailure("Registration Closed");
        }
        if (ev && !hasOpenSlots(ev)) {
          showToast("Fully Booked");
          announce("Fully Booked");
          renderAll();
          return registrationFailure("Fully Booked");
        }
        if (registeredEventIds.has(eventId) || getRegistrationState(eventId) === "registered") {
          registeredEventIds.add(eventId);
          registrationStates.set(eventId, "registered");
          showToast("You are already registered for this event.");
          announce("You are already registered for this event.");
          renderAll();
          return registrationFailure("You are already registered for this event.");
        }
        if (
          ev &&
          (["cancelled", "canceled", "completed"].includes(eventStatus) ||
            getEventClassification(ev, getNow()) === "ended")
        ) {
          const message = "This event is no longer open for registration.";
          showToast(message);
          announce(message);
          renderAll();
          return registrationFailure(message);
        }
        if (!rtdb || !isRtdbConfigured) {
          const message = "Registration is unavailable. Please try again later.";
          showToast(message);
          announce("Registration is unavailable.");
          return registrationFailure(message);
        }

        registrationPendingIds.add(eventId);
        registeredEventIds.add(eventId);
        registrationStates.set(eventId, "registered");
        syncAttendanceListeners();
        renderAll();

        try {
          const uid = String(auth?.currentUser?.uid || "");
          if (!uid || uid !== currentUid) {
            throw new Error("Your session is not ready. Please sign in again.");
          }
          const now = Date.now();
          await writeEventRegistration({
            rtdb,
            db,
            eventId,
            uid,
            status: "registered",
            registeredAt: now,
            cancelledAt: null,
            at: now,
            student: {
              name: studentProfile.fullName || studentProfile.name,
              studentNo: studentProfile.studentNo || studentProfile.studentNumber,
              organization: studentProfile.organization || studentProfile.department,
            },
          });
          if (ev) {
              const nextRegisteredCount =
                Math.max(0, Number(ev.registeredCount) || 0) + 1;
              ev.registeredCount = Number.isFinite(ev.capacity) && ev.capacity > 0
                ? Math.min(ev.capacity, nextRegisteredCount)
                : nextRegisteredCount;
          }
          registeredEventIds.add(eventId);
          registrationStates.set(eventId, "registered");
          const responseMessage = `Registered for ${evName}.`;
          announce(responseMessage);
          showToast(responseMessage);
          return true;
        } catch (error) {
          registeredEventIds.delete(eventId);
          registrationStates.set(eventId, "not-registered");
          const code = String(error?.code || "").toLowerCase();
          const message = String(error?.message || "").toLowerCase();
          if (message.includes("currently closed by the administrator")) {
            showToast(EVENT_REGISTRATION_CLOSED_MESSAGE);
            announce(EVENT_REGISTRATION_CLOSED_MESSAGE);
            return false;
          }
          const eventStatus = String(ev?.status || "").toLowerCase();
          const eventIsClosed = Boolean(
            ev &&
              (ev.registrationClosed ||
                eventStatus === "closed" ||
                Number.isFinite(ev.registrationDeadlineAt) &&
                  getNow() > ev.registrationDeadlineAt),
          );
          const alreadyRegistered =
            code.includes("already-exists") ||
            message.includes("already registered") ||
            error?.details?.alreadyRegistered === true;
          const eventIsFull =
            Boolean(ev && !hasOpenSlots(ev)) ||
            message.includes("event is full") ||
            message.includes("fully booked");
          const eventHasEndedOrCancelled =
            Boolean(
              ev &&
                (["cancelled", "canceled", "completed"].includes(eventStatus) ||
                  getEventClassification(ev, getNow()) === "ended"),
            ) ||
            message.includes("event has ended") ||
            message.includes("event is cancelled") ||
            message.includes("event is canceled");
          let userMessage = error?.message || "Could Not Register for this Event. Please try again.";
            if (alreadyRegistered) {
              registeredEventIds.add(eventId);
              registrationStates.set(eventId, "registered");
              userMessage = "You are already registered for this event.";
            } else if (
              code.includes("resource-exhausted") ||
              code === "429" ||
              message.includes("too many requests") ||
              /\b429\b/.test(message)
            ) {
              userMessage = "Registration is busy right now. Please wait a moment and try again.";
            } else if (code.includes("permission-denied")) {
              userMessage = "Registration was denied by Realtime Database security rules. Please contact an administrator.";
          } else if (eventIsClosed || message.includes("registration is closed") || message.includes("deadline")) {
            userMessage = "Registration Closed";
          } else if (eventIsFull) {
            userMessage = "Fully Booked";
            if (ev && ev.capacity !== null) ev.registeredCount = ev.capacity;
          } else if (eventHasEndedOrCancelled) {
            userMessage = "This event is no longer open for registration.";
          }
          if (DEBUG) console.error("[Student Events] Registration failed:", error);
          showToast(userMessage);
          announce(userMessage);
          return registrationFailure(userMessage);
        } finally {
          registrationPendingIds.delete(eventId);
          syncAttendanceListeners();
          renderAll();
        }
      }

      async function handleCancelRegistration(eventId) {
        const ev = rawEventsMap.get(eventId);
        if (cancellationPendingIds.has(eventId)) return false;
        if (!rtdb || !isRtdbConfigured || !auth?.currentUser?.uid) {
          const message = "Couldn't cancel. Please contact the organizer.";
          showCancellationError(message, eventId);
          announce(message);
          return false;
        }
        if (!ev || !Number.isFinite(ev.startAt) || ev.startAt <= 0 || getNow() >= ev.startAt) {
          renderAll();
          return false;
        }
        if (getRegistrationState(eventId) !== "registered") {
          startRegistrationListeners(true);
          renderAll();
          return false;
        }
        if (!window.confirm(`Cancel your registration for ${ev.name}?`)) return false;

        const uid = String(auth.currentUser.uid);
        cancellationPendingIds.add(eventId);
        if (openQrEventId === eventId) openQrEventId = null;
        renderAll();

        try {
          const currentRegistration = mergeUserRegistrationMaps(
            registrationRecords,
            rtdbRegistrationRecords,
          ).get(eventId);
          const now = Date.now();
          await writeEventRegistration({
            rtdb,
            db,
            eventId,
            uid,
            status: "cancelled",
            registeredAt: Number(currentRegistration?.registeredAt) || now,
            cancelledAt: now,
            at: now,
            student: {
              name: studentProfile.fullName || studentProfile.name,
              studentNo: studentProfile.studentNo || studentProfile.studentNumber,
              organization: studentProfile.organization || studentProfile.department,
            },
          });
          ev.registeredCount = Math.max(0, (Number(ev.registeredCount) || 0) - 1);
          registeredEventIds.delete(eventId);
          registrationStates.set(eventId, "not-registered");
          rtdbRegistrationRecords.set(eventId, {
            ...currentRegistration,
            uid,
            status: "cancelled",
            registeredAt: Number(currentRegistration?.registeredAt) || now,
            cancelledAt: now,
            at: now,
            name: studentProfile.fullName || studentProfile.name,
            studentNo: studentProfile.studentNo || studentProfile.studentNumber,
            organization: studentProfile.organization || studentProfile.department,
          });
          syncRegistrationStates();
          syncAttendanceListeners();
          const message = "Registration cancelled";
          announce(message);
          showToast(message);
          return true;
        } catch (error) {
          registeredEventIds.add(eventId);
          registrationStates.set(eventId, "registered");
          const code = String(error?.code || "unknown");
          const message = code === "cancellation-closed"
            ? "Registration can't be cancelled after the event starts."
            : code === "permission-denied"
              ? "Couldn't cancel. Please contact the organizer."
              : "Could not cancel your registration. Please try again.";
          if (DEBUG) console.error("[Student Events] Cancellation failed:", error);
          showCancellationError(message, eventId);
          announce(message);
          return false;
        } finally {
          cancellationPendingIds.delete(eventId);
          renderAll();
        }
      }

      window.recovibeRegisterForEvent = handleRegister;
      window.recovibeCancelRegistration = handleCancelRegistration;

      /* ---------------------------------------------------------
         EVENT LISTENERS & BINDINGS
      --------------------------------------------------------- */
      function bindInteractions() {
        // Search input
        const searchInput = document.getElementById("searchInput");
        if (searchInput) {
          searchInput.addEventListener("input", () => {
            filterState.q = searchInput.value.trim();
            filterState.showCount = 20;
            writeUrlParams();
            renderActiveChips();
            renderAll();
          });
        }

        // Dropdowns (Organization, Category, Registration, Availability)
        document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
          const btn = dropdown.querySelector(".filter-button");
          const menu = dropdown.querySelector(".filter-menu");
          if (!btn || !menu) return;

          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const isOpen = menu.classList.contains("show");
            document.querySelectorAll(".filter-menu.show").forEach((m) => m.classList.remove("show"));
            document.querySelectorAll(".filter-button[aria-expanded='true']").forEach((b) => b.setAttribute("aria-expanded", "false"));

            if (!isOpen) {
              menu.classList.add("show");
              btn.setAttribute("aria-expanded", "true");
            }
          });

          menu.addEventListener("click", (e) => {
            const opt = e.target.closest(".filter-option");
            if (!opt || !menu.contains(opt)) return;
            e.stopPropagation();
            const val = opt.dataset.value;
            const type = menu.dataset.menu;

            if (type === "organization") {
              filterState.organization = val;
            } else if (type === "category") {
              filterState.category = val;
            } else if (type === "status" || type === "registration") {
              filterState.status = val;
              filterState.reg = val;
            } else if (type === "availability") {
              filterState.avail = normalizeAvailability(val);
            }

            menu.classList.remove("show");
            btn.setAttribute("aria-expanded", "false");
            updateDropdownButtons(
              type === "status" || type === "registration"
                ? opt.textContent.trim()
                : "",
            );
            writeUrlParams();
            renderActiveChips();
            renderAll();
            announce(`Filter applied: ${val}.`);
          });
        });

        // Close dropdowns on click outside
        document.addEventListener("click", () => {
          document.querySelectorAll(".filter-menu.show").forEach((m) => m.classList.remove("show"));
          document.querySelectorAll(".filter-button[aria-expanded='true']").forEach((b) => {
            if (b.id !== "dateRangeBtn") b.setAttribute("aria-expanded", "false");
          });
        });

        // Active chips click delegation
        const chipsList = document.getElementById("activeChipsList");
        if (chipsList) {
          chipsList.addEventListener("click", (e) => {
            const btn = e.target.closest("button[data-chip-key]");
            if (!btn) return;
            const key = btn.dataset.chipKey;
            if (key === "q") {
              filterState.q = "";
              const searchInput = document.getElementById("searchInput");
              if (searchInput) searchInput.value = "";
            } else if (key === "organization") {
              filterState.organization = "All Organizations";
            } else if (key === "category") {
              filterState.category = "All Categories";
            } else if (key === "date") {
              filterState.from = "";
              filterState.to = "";
              filterState.quickPreset = "all";
              loadEvents();
            } else if (key === "status" || key === "reg") {
              filterState.status = "all";
              filterState.reg = "all";
            } else if (key === "avail") {
              filterState.avail = "all";
            }
            updateDropdownButtons();
            writeUrlParams();
            renderActiveChips();
            renderAll();
          });
        }

        const clearChipsBtn = document.getElementById("clearAllChipsBtn");
        if (clearChipsBtn) {
          clearChipsBtn.addEventListener("click", clearAllFilters);
        }

        // Event actions delegation
        document.addEventListener("click", (e) => {
          const target = e.target;

          const retryCancelBtn = target.closest("button[data-action='retry-cancel']");
          if (retryCancelBtn) {
            e.preventDefault();
            const eventId = retryCancelBtn.dataset.eventId;
            if (eventId) handleCancelRegistration(eventId);
            return;
          }

          const retryBtn = target.closest("button[data-retry-events]");
          if (retryBtn) {
            e.preventDefault();
            if (auth?.currentUser) {
              startEventsLoad(auth.currentUser);
            } else {
              setEventLoadError("Sign in to load events.");
            }
            return;
          }

          const retryRegistrationBtn = target.closest("button[data-action='retry-registration']");
          if (retryRegistrationBtn) {
            e.preventDefault();
            const eventId = retryRegistrationBtn.dataset.eventId;
            if (eventId) {
              startRegistrationListeners(true);
              renderAll();
            }
            return;
          }

          // Register button
          const regBtn = target.closest("button[data-action='register']");
          if (regBtn) {
            e.preventDefault();
            e.stopPropagation();
            const id = regBtn.dataset.eventId;
            const ev = id && rawEventsMap.get(id);
            if (ev && window.RecovibeStudentEventDetails) {
              const availability = getRegistrationAvailability(ev);
              if (!availability.isOpen) {
                const message = availability.reason === "registration-not-open"
                  ? `Registration Not Yet Open${registrationOpeningLabel(ev) ? ` (opens ${registrationOpeningLabel(ev)})` : ""}`
                  : availability.reason === "full"
                    ? "Fully Booked"
                    : availability.reason === "registration-closed"
                      ? "Registration Closed"
                      : availability.reason === "event-closed"
                        ? "This event is no longer open for registration."
                        : EVENT_REGISTRATION_CLOSED_MESSAGE;
                showToast(message);
                return;
              }
              const confirmationEvent = {
                ...(ev.raw || {}),
                ...ev,
                capacityMode: ev.capacity == null ? "N/A" : ev.capacityMode,
              };
              const opened =
                window.RecovibeStudentEventDetails.openRegistrationConfirmation(
                  confirmationEvent,
                  { currentUserRegistered: false },
                );
              if (!opened) showToast("This event is no longer available for registration.");
            } else {
              showToast("Event details are unavailable. Please try again.");
            }
            return;
          }

          // Cancel button
          const cancelBtn = target.closest("button[data-action='cancel']");
          if (cancelBtn) {
            e.preventDefault();
            const id = cancelBtn.dataset.eventId;
            if (id) handleCancelRegistration(id);
            return;
          }

          // Toggle QR
          const qrBtn = target.closest("button[data-action='toggle-qr']");
          if (qrBtn) {
            e.preventDefault();
            const id = qrBtn.dataset.eventId;
            openQrEventId = openQrEventId === id ? null : id;
            renderHappeningNow();
            return;
          }

          // Toggle Details inline
          const detailsBtn = target.closest("button[data-action='toggle-details']");
          if (detailsBtn) {
            e.preventDefault();
            const id = detailsBtn.dataset.eventId;
            if (openDetailsEventIds.has(id)) {
              openDetailsEventIds.delete(id);
            } else {
              openDetailsEventIds.add(id);
            }
            renderHappeningNow();
            return;
          }

          // Open Details modal
          const modalBtn = target.closest("button[data-action='open-modal']");
          if (modalBtn) {
            e.preventDefault();
            const id = modalBtn.dataset.eventId;
            const ev = rawEventsMap.get(id);
            if (ev && window.RecovibeStudentEventDetails) {
              window.RecovibeStudentEventDetails.open({
                ...(ev.raw || {}),
                ...ev,
              }, {
                currentUserRegistered: getRegistrationState(id) === "registered",
              });
            }
            return;
          }

          const liveEventCard = target.closest(".live-card[data-event-id]");
          if (liveEventCard && !target.closest("button, a, input, select, textarea")) {
            const ev = rawEventsMap.get(liveEventCard.dataset.eventId);
            if (ev && window.RecovibeStudentEventDetails) {
              window.RecovibeStudentEventDetails.open({
                ...(ev.raw || {}),
                ...ev,
              }, {
                currentUserRegistered: getRegistrationState(ev.id) === "registered",
              });
            }
          }
        });
      }

      /* ---------------------------------------------------------
         CLEANUP ON UNLOAD
      --------------------------------------------------------- */
      function cleanup() {
        if (tickInterval) clearInterval(tickInterval);
        window.clearTimeout(eventLoadTimer);
        authUnsubscribe?.();
        eventsUnsubscribe?.();
        registrationUnsubscribe?.();
        rtdbRegistrationUnsubscribe?.();
        registrationUnsubscribe = null;
        rtdbRegistrationUnsubscribe = null;
        serverTimeUnsubscribe?.();
        for (const unsub of attendanceListeners.values()) {
          unsub();
        }
        attendanceListeners.clear();
        window.removeEventListener(
          "system-access-settings-changed",
          handleAccessSettingsChanged,
        );
      }
      window.addEventListener("beforeunload", cleanup);
      window.addEventListener("pagehide", cleanup, { once: true });

      /* ---------------------------------------------------------
         INITIALIZATION
      --------------------------------------------------------- */
      (function init() {
        initSidebarToggle();
        readUrlParams();
        initDateRangePicker();
        bindInteractions();

        // Server time offset
        if (isRtdbConfigured) {
          try {
            serverTimeUnsubscribe = onValue(
              ref(rtdb, ".info/serverTimeOffset"),
              (snap) => {
                try {
                  serverTimeOffset = Number(snap.val() || 0);
                  logLoadStep("server-time-offset-success", {
                    offset: serverTimeOffset,
                  });
                  renderAll();
                } catch (error) {
                  console.error("[Student Events] Could not process server time offset:", error);
                }
              },
              (error) => {
                logLoadStep("server-time-offset-failure", {
                  code: error?.code || "",
                });
                console.warn("[Student Events] Using local clock:", error);
              },
            );
          } catch (error) {
            console.warn("[Student Events] Could not attach server-time listener:", error);
          }
        }

        // Auth state listener
        if (auth) {
          const authRequest = ++loadRequestSequence;
          eventsLoading = true;
          eventLoadError = "";
          renderAll();
          startEventLoadTimeout(authRequest);
          logLoadStep("auth-wait-start");
          try {
            authUnsubscribe = onAuthStateChanged(
              auth,
              (user) => {
                try {
                  logLoadStep("auth-wait-success", {
                    authenticated: Boolean(user),
                    uid: user?.uid || "",
                    appName: auth.app.name,
                    projectId: auth.app.options.projectId,
                  });
                  if (currentUid && currentUid !== (user?.uid || null)) {
                    clearRegistrationListeners();
                    Object.keys(studentProfile).forEach((key) => {
                      delete studentProfile[key];
                    });
                    studentQrPayload = "";
                    renderStudentSidebar({});
                  }
                  currentUid = user?.uid || null;
                  if (!user) {
                    clearCachedStudentProfile();
                    renderStudentSidebar({});
                    setEventLoadError("Sign in to load events.");
                    window.location.replace("StudentLogin.html");
                    return;
                  }
                  startEventsLoad(user);
                } catch (error) {
                  setEventLoadError("Could not initialize your events session. Please retry.", error);
                } finally {
                  logLoadStep("auth-wait-settled");
                }
              },
              (error) => {
                logLoadStep("auth-wait-failure", {
                  code: error?.code || "",
                });
                setEventLoadError(
                  error?.code === "auth/network-request-failed"
                    ? "Could not verify sign-in. Check your connection and retry."
                    : "Could not verify your sign-in. Please retry.",
                  error,
                );
              },
            );
          } catch (error) {
            setEventLoadError("Could not initialize sign-in. Please retry.", error);
          }
        } else {
          setEventLoadError("Sign in to load events.");
        }

        // 30-second interval automatic state transition
        tickInterval = setInterval(() => {
          try {
            syncAttendanceListeners();
            renderAll();
          } catch (error) {
            console.error("[Student Events] Periodic event update failed:", error);
          }
        }, 30000);
      })();
    