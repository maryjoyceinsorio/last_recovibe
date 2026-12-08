# Email notifications

The email handlers are registered by `index.js` and implemented in
`email-notifications.js`. They use Gmail SMTP with Cloud Functions secrets and
run in `asia-southeast1`. Recipient addresses are read from
`/users/{uid}/email`; student registration confirmations fall back to the
Firebase Auth user record when profile email or name fields are missing.
Registration confirmations are sent when a student's
`/userRegistrations/{uid}/{eventId}` record transitions to `registered`.
Delivery uses a registration-specific idempotency key and retries transient
mail failures without affecting the completed registration. RTDB notification
items and Firestore notification documents are marked with `emailSent` after
successful delivery; reminder delivery markers include `reminderSent`.

## Configure Gmail and deploy

1. Enable 2-Step Verification on the Gmail account that will send RECOVIBE
   email, then create a Google App Password for it. Do not use the account's
   normal password.
2. From the `last_recovibe` project directory, authenticate and select the
   Firebase project:

   ```powershell
   firebase login
   firebase use recovibe-v1
   ```

3. Store the Gmail address and App Password as Firebase Secret Manager secrets.
   The Firebase CLI prompts for each value; do not put secret values in source
   files or command history:

   ```powershell
   firebase functions:secrets:set MAIL_USER --project recovibe-v1
   firebase functions:secrets:set MAIL_PASS --project recovibe-v1
   ```

4. Install the Functions dependencies and deploy:

   ```powershell
   npm install --prefix .\functions
   firebase deploy --only functions --project recovibe-v1
   ```

The scheduled reminder runs every day at 8:00 AM `Asia/Manila`. The app link in
email defaults to `https://recovibe-v1.web.app/`; set
`RECOVIBE_APP_URL` in the Functions runtime environment if the deployed URL
differs.

## Venue approval timer

The Venue Approver is the existing `sir_abelida` stage (Laboratory Head,
Property Custodian, Administrative Officer) that event creation assigns for
venue review. A Super Admin can set **Event rules → Venue approval timer
(minutes)** in System Settings. It defaults to 1440 minutes (24 hours); 2880
minutes is 48 hours. The deadline is set when a proposal enters that stage.

The `autoApproveExpiredVenueApprovals` scheduled function checks every minute.
It only acts on still-pending Venue Approver events. It checks approved and
published events for overlapping venue/date/time bookings before it approves
the stage. Conflicts stay pending and are flagged for manual conflict review.
Other approval stages continue in their configured order.

For a short staging test, set the timer to `1` minute, deploy functions, submit
a proposal, and have the Organization Adviser approve it so it enters venue
review. Both the review queue and the organizer's My Events page should show
the countdown. After expiry, allow up to two minutes for the scheduled check.
With no conflict, the venue stage's approval history should contain
`Auto-approved by system after venue approval timer expired`, and the proposal
should move to the next stage. To test conflict handling, create an already
approved event at the same venue with overlapping date/time; the expiring
proposal should show **Manual conflict review** and remain pending.

Run the timer's focused helper tests with:

```powershell
node --test .\functions\venue-approval-timer.test.js .\push-and-pull-master\venueApprovalCountdown.test.mjs
```

## Recurring event publication

The shared organizer/teacher event form supports daily, weekly, or monthly
recurrence with an interval and an end date, occurrence count, or both. A
recurring proposal follows the existing approval workflow. Publishing it
authorizes the series but does not publish the series document itself. The
`publishRecurringEventOccurrences` scheduler checks every minute using the
`Asia/Manila` calendar date, materializes due occurrences as published
Firestore `events` documents, and advances the series' `recurrence` schedule
in the same transaction. Each occurrence has a deterministic ID derived from
the series ID and occurrence date, so retries cannot create a second post for
the same date. The scheduler skips occurrences whose calendar dates have
already passed before they could be published. A venue/date/time conflict
blocks that date and leaves it due for retry; an unapproved or unauthorized
series is not processed. The publish callable also writes a server-only
authorization record bound to the recurrence definition, so setting
publication flags on an event document alone cannot start the scheduler.
Recurring occurrence documents are mirrored into the Realtime Database
`publicEvents` path.

To test in staging:

1. Deploy the changed Functions before testing:

   ```powershell
   firebase deploy --only functions:publishEvent,functions:publishRecurringEventOccurrences,functions:mirrorRecurringOccurrenceToRealtimeDatabase --project recovibe-v1
   ```

2. Create a recurring event whose first date is today, choose a future event
   time, and set a short count such as two occurrences.
3. Complete every configured approval stage, then explicitly publish the
   proposal.
4. Allow up to two minutes. In Firestore `events`, verify the series is marked
   `recurring_series` and has `recurrence.publicationAuthorized: true`; verify
   a `rec_...` document has today's `recurrenceOccurrenceDate`, published
   status, and the same venue/time/details. Verify
   `recurrence.nextOccurrenceDate` advanced to the next date.
5. Confirm the occurrence is visible in a public event list/calendar and is
   mirrored under Realtime Database `publicEvents`. Run the scheduler again
   (or wait another minute) and verify the same occurrence ID is not duplicated.
6. To verify safeguards, leave a test proposal unapproved (it must not create
   an occurrence), then test an approved series against an overlapping
   approved venue booking (the series must record
   `recurrence.lastBlockedReason: "venue_conflict"` and leave the occurrence
   date due).

Run the focused recurrence helper tests from the project directory:

```powershell
node --test .\functions\recurrence-schedule.test.js
```

## Student Number sign-in lookup

Student Number sign-in reads only the direct
`studentLookup/{NORMALIZED_STUDENT_NUMBER}` document, which contains only the
account email. Profile collections remain unavailable to signed-out users,
lookup documents cannot be listed or written by clients, and the authenticated
`syncStudentLookup` callable validates the caller's own Student profile before
creating or refreshing the mapping. A separate server-only
`studentLookupOwners` document prevents another account from claiming the
mapping. If an existing account has no mapping, the rate-limited
`resolveStudentLookup` callable checks legacy Student profiles, returns only
the Auth email, and creates the mapping. Email sign-in also attempts to
backfill the mapping.

To bulk-populate mappings before students sign in, run the Admin SDK backfill
from the project directory after authenticating with Google Application
Default Credentials. Review its counts in dry-run mode first:

```powershell
gcloud auth application-default login
$env:GCLOUD_PROJECT = "recovibe-v1"
node .\functions\scripts\backfill-student-lookup.js --dry-run
node .\functions\scripts\backfill-student-lookup.js
```

The backfill writes only `{ email }` to the public mapping and the owner UID to
the server-only collection, skips ambiguous Student Numbers, and does not
print profile data. New registrations create their mapping through the
authenticated callable.

## Chatbot organization scope

The authenticated `validateChatbotOrganizationScope` callable checks the
question against canonical Firestore event records and the caller's profile
in `users`, `adminUser`, and `eventOrganizations`. It uses organization code,
ID, name, and membership fields from those records. Events marked Open for All,
Public, University-Wide, or Mixed are allowed; organization-specific events
require an affiliation match. The student chatbot calls this function before
requesting a Gemini answer.

Deploy the callable from the project directory:

```powershell
firebase deploy --only functions:validateChatbotOrganizationScope --project recovibe-v1
```

Run the scope helper tests from the project directory:

```powershell
node --test .\functions\chatbot-scope.test.js
```
