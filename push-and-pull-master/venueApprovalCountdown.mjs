const normalizeStatus = (value) =>
  String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, " ");

function toDeadlineMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function countdownText(deadline, now) {
  const remaining = deadline - now;
  if (remaining <= 0) return "Auto-approval processing";
  const totalSeconds = Math.ceil(remaining / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  if (minutes || hours || days) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return `Auto-approval in ${parts.join(" ")}`;
}

export function getVenueApprovalTimerMarkup(event) {
  if (event?.approvalStage !== "venue") return "";
  const pendingStatuses = new Set([
    "pending",
    "pending approval",
    "pending review",
    "in review",
    "under review",
  ]);
  const statuses = [event.status, event.approvalStatus]
    .filter((value) => value !== null && value !== undefined && String(value).trim())
    .map(normalizeStatus);
  if (!statuses.length || !statuses.every((status) => pendingStatuses.has(status))) {
    return "";
  }
  if (event.venueConflictReview === true) {
    return '<span class="venue-approval-timer venue-approval-timer--conflict">Manual conflict review</span>';
  }
  const deadline = toDeadlineMillis(event.approvalDeadline);
  if (!Number.isFinite(deadline)) return "";
  return `<span class="venue-approval-timer" data-venue-approval-countdown="${Math.floor(deadline)}" aria-live="off">${countdownText(deadline, Date.now())}</span>`;
}

export function updateVenueApprovalCountdowns(root = document) {
  const now = Date.now();
  root.querySelectorAll("[data-venue-approval-countdown]").forEach((timer) => {
    const deadline = Number(timer.dataset.venueApprovalCountdown);
    if (Number.isFinite(deadline)) timer.textContent = countdownText(deadline, now);
  });
}
