export const CALENDAR_EVENT_OVERRIDES_KEY = "recovibeCalendarEvents";

const INACTIVE_STATUSES = new Set([
  "cancelled",
  "canceled",
  "deleted",
  "rejected",
  "disapproved",
  "draft",
]);

function normalizedStatus(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

export function isInactiveCalendarEvent(event) {
  if (!event || typeof event !== "object") return false;
  if (event.isDeleted === true || event.deleted === true) return true;
  return [event.status, event.approvalStatus, event.publicationStatus].some((status) =>
    INACTIVE_STATUSES.has(normalizedStatus(status)),
  );
}

export function readCalendarEventOverrides(storage) {
  try {
    const source = storage === undefined ? globalThis.localStorage : storage;
    const stored = source?.getItem(CALENDAR_EVENT_OVERRIDES_KEY);
    if (!stored) return {};
    const parsed = JSON.parse(stored);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch (error) {
    console.warn("[Calendar] Could not read event visibility overrides:", error);
    return {};
  }
}

export function isCalendarEventActive(event, overrides = readCalendarEventOverrides()) {
  if (!event || typeof event !== "object") return false;
  const eventId = String(event.eventId || event.id || "");
  const override = eventId ? overrides[eventId] : null;
  if (
    override?.isDeleted === true ||
    INACTIVE_STATUSES.has(normalizedStatus(override?.status))
  ) {
    return false;
  }
  return !isInactiveCalendarEvent(event);
}

export function recordCalendarEventOverride(
  eventId,
  { status, isDeleted = false } = {},
  storage,
) {
  const id = String(eventId || "").trim();
  const normalized = normalizedStatus(status);
  if (!id || (!isDeleted && !INACTIVE_STATUSES.has(normalized))) {
    throw new TypeError("A calendar event ID and inactive status are required.");
  }
  const targetStorage = storage === undefined ? globalThis.localStorage : storage;
  if (!targetStorage || typeof targetStorage.setItem !== "function") {
    throw new Error("Calendar event visibility storage is unavailable.");
  }

  const overrides = readCalendarEventOverrides(targetStorage);
  overrides[id] = {
    status: normalized || "deleted",
    isDeleted: Boolean(isDeleted),
    updatedAt: Date.now(),
  };
  const recentEntries = Object.entries(overrides)
    .sort(([, left], [, right]) => Number(right?.updatedAt || 0) - Number(left?.updatedAt || 0))
    .slice(0, 500);
  targetStorage.setItem(CALENDAR_EVENT_OVERRIDES_KEY, JSON.stringify(Object.fromEntries(recentEntries)));
}
