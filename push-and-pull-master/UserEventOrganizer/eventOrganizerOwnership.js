function ownershipIdentityValues(value) {
  if (!value || typeof value !== "object") return [value];
  return [value.uid, value.userId, value.id, value.email].filter(Boolean);
}

export function eventBelongsToCurrentAccount(event, user) {
  const uid = String(user?.uid || "").trim();
  const ownerIdentifiers = [
    event.organizerId,
    event.organizerUid,
    event.createdByUid,
    event.createdBy,
    event.submittedBy,
    event.submittedByUid,
    event.creatorUid,
    event.creatorId,
    event.createdByUserId,
    event.userUid,
    event.uid,
    event.userId,
    event.ownerId,
    event.ownerUid,
  ].flatMap(ownershipIdentityValues)
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  if (uid && ownerIdentifiers.includes(uid)) return true;
  if (ownerIdentifiers.some((value) => !value.includes("@"))) return false;

  const email = String(user?.email || "").trim().toLowerCase();
  if (!email) return false;
  return [
    event.organizerEmail,
    event.createdByEmail,
    event.submittedByEmail,
    event.creatorEmail,
    event.ownerEmail,
    event.email,
    ...ownerIdentifiers,
  ]
    .map((value) => String(value || "").trim().toLowerCase())
    .includes(email);
}
