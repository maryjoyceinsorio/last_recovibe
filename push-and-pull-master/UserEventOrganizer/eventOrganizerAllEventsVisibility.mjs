function normalizeStatus(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[ _-]+/g, " ");
}

function normalizeOrganizationIdentity(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function hasTrueFlag(value) {
  return value === true || value === 1 ||
    ["true", "yes", "1"].includes(String(value || "").trim().toLowerCase());
}

export function isExplicitlyCompletedEvent(event) {
  const statuses = [
    event.status,
    event.publicationStatus,
    event.publication_status,
    event.eventStatus,
    event.event_status,
    event.rescheduled,
    event.approvalStatus,
    event.approval_status,
    event.reviewStatus,
    event.review_status,
    event.submissionStatus,
    event.workflowStatus,
    event.moderationStatus,
    event.adminStatus,
    event.admin_status,
    event.approval?.status,
    event.approval?.approvalStatus,
    event.review?.status,
    event.review?.decision,
    event.workflow?.status,
  ].map(normalizeStatus);
  const blockingStatuses = [
    "cancelled",
    "canceled",
    "rejected",
    "disapproved",
    "draft",
    "revision",
    "rescheduled",
    "ready to publish",
    "ready for publication",
    "approved pending publish",
    "approved pending publication",
  ];
  const hasPendingStatus = statuses.some((status) =>
    status === "pending" ||
    status.startsWith("pending ") ||
    [
      "awaiting approval",
      "awaiting review",
      "awaiting publication",
      "approval pending",
      "pending review",
      "under review",
      "in review",
      "reviewing",
      "submitted",
    ].includes(status),
  );
  const hasRevisionStatus = statuses.some((status) =>
    ["revision", "needs revision", "revision requested", "changes requested"].includes(status),
  );
  const hasBlockingStatus = hasPendingStatus ||
    hasRevisionStatus ||
    statuses.some((status) => blockingStatuses.includes(status)) ||
    [
      event.cancelled,
      event.canceled,
      event.isCancelled,
      event.isCanceled,
      event.rejected,
      event.isRejected,
      event.disapproved,
      event.draft,
      event.isDraft,
      event.pending,
      event.isPending,
      event.revision,
      event.isRevision,
      event.revisionRequested,
      event.needsRevision,
      event.rescheduled,
      event.isRescheduled,
    ].some(hasTrueFlag);
  if (hasBlockingStatus) return false;

  return statuses.some((status) =>
    ["completed", "complete"].includes(status),
  ) || [
    event.completed,
    event.isCompleted,
  ].some(hasTrueFlag);
}

export function getEventPhase(event, now, getEventBoundaryMillis) {
  const statuses = [
    event.status,
    event.publicationStatus,
    event.publication_status,
    event.eventStatus,
    event.event_status,
    event.rescheduled,
  ].map(normalizeStatus);

  if (
    [event.cancelled, event.canceled, event.isCancelled, event.isCanceled].some(hasTrueFlag) ||
    statuses.some((status) => ["cancelled", "canceled"].includes(status))
  ) {
    return "cancelled";
  }
  if (hasTrueFlag(event.rescheduled) || hasTrueFlag(event.isRescheduled) ||
      statuses.includes("rescheduled")) {
    return "rescheduled";
  }
  if (isExplicitlyCompletedEvent(event)) return "completed";

  const end = getEventBoundaryMillis(event, true);
  const start = getEventBoundaryMillis(event);
  if (end !== null && end < now) return "unknown";
  if (start !== null && start <= now && (end === null || end >= now)) {
    return "ongoing";
  }
  if (start !== null && start > now) return "upcoming";
  if (statuses.includes("upcoming")) return "upcoming";
  return "unknown";
}

export function shouldHideOtherOrganizationCancelledEvent(
  event,
  phase,
  currentOrganizerId,
  currentOrganizationCode,
) {
  if (phase !== "cancelled") return false;

  const currentId = String(currentOrganizerId || "");
  const ownerIds = [event.organizerId, event.organizerUid, event.createdBy];
  if (
    currentId &&
    ownerIds.some((ownerId) => String(ownerId || "") === currentId)
  ) {
    return false;
  }

  const organizationIdentity = normalizeOrganizationIdentity(
    currentOrganizationCode,
  );
  if (!organizationIdentity) return true;

  const eventOrganizationCode = normalizeOrganizationIdentity(
    event.organizationCode || event.orgCode,
  );
  if (eventOrganizationCode) {
    return eventOrganizationCode !== organizationIdentity;
  }

  const eventOrganizationIdentities = [
    event.organizerOrganization,
    event.organization,
    event.organizationName,
    event.orgName,
  ];
  // organizerName may be a person's display label, not an organization identity.
  return !eventOrganizationIdentities.some(
    (identity) => normalizeOrganizationIdentity(identity) === organizationIdentity,
  );
}
