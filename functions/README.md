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
