
      import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
      import {
        createUserWithEmailAndPassword,
        getAuth,
        onAuthStateChanged,
        sendEmailVerification,
        signInWithEmailAndPassword,
        signOut,
        updateProfile,
      } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
      import {
        doc,
        getFirestore,
        runTransaction,
        serverTimestamp,
      } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
      import { app } from "./firebaseConfig.js";

      const SETUP_APP_NAME = "recovibe-first-superadmin-setup";
      const DISPLAY_NAME_KEY = "recovibe-superadmin-setup-name";
      const setupForm = document.getElementById("setup-form");
      const displayNameInput = document.getElementById("display-name");
      const emailInput = document.getElementById("email");
      const passwordInput = document.getElementById("password");
      const createButton = document.getElementById("create-button");
      const verificationStep = document.getElementById("verification-step");
      const verificationDetail = document.getElementById("verification-detail");
      const finishButton = document.getElementById("finish-button");
      const cancelButton = document.getElementById("cancel-button");
      const message = document.getElementById("message");

      const existingSetupApp = getApps().find(
        (candidate) => candidate.name === SETUP_APP_NAME,
      );
      const setupApp =
        existingSetupApp || initializeApp(app.options, SETUP_APP_NAME);
      const setupAuth = getAuth(setupApp);
      const setupDb = getFirestore(setupApp);
      let activeUser = null;
      let busy = false;

      displayNameInput.value = sessionStorage.getItem(DISPLAY_NAME_KEY) || "";

      function showMessage(text, kind = "") {
        message.textContent = text;
        message.className = kind;
      }

      function setBusy(value) {
        busy = value;
        createButton.disabled = value;
        finishButton.disabled = value;
        cancelButton.disabled = value;
      }

      function showVerification(user) {
        setupForm.hidden = true;
        verificationStep.hidden = false;
        verificationDetail.textContent =
          `A verification email was sent to ${user.email}. Verify it before continuing.`;
      }

      onAuthStateChanged(setupAuth, (user) => {
        activeUser = user;
        if (user) {
          showVerification(user);
        } else {
          setupForm.hidden = false;
          verificationStep.hidden = true;
        }
        window.dispatchEvent(new Event("page-data-ready"));
      });

      setupForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (busy) return;

        const displayName = displayNameInput.value.trim();
        const email = emailInput.value.trim().toLowerCase();
        const password = passwordInput.value;
        if (!displayName) {
          showMessage("Enter a name for the superadmin profile.", "error");
          displayNameInput.focus();
          return;
        }
        if (activeUser) {
          showMessage("Sign out of the current setup account before starting again.", "error");
          return;
        }

        sessionStorage.setItem(DISPLAY_NAME_KEY, displayName);
        showMessage("");
        setBusy(true);
        try {
          let user;
          try {
            user = (
              await createUserWithEmailAndPassword(setupAuth, email, password)
            ).user;
          } catch (error) {
            if (error.code !== "auth/email-already-in-use") throw error;
            user = (
              await signInWithEmailAndPassword(setupAuth, email, password)
            ).user;
          }

          await updateProfile(user, { displayName });
          await sendEmailVerification(user);
          showVerification(user);
          showMessage("Verification email sent. Complete email verification, then continue here.", "success");
        } catch (error) {
          console.error("[SuperAdminSetup] Could not start setup:", {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          });
          showMessage(error.message || "Could not start superadmin setup.", "error");
        } finally {
          setBusy(false);
        }
      });

      finishButton.addEventListener("click", async () => {
        if (busy || !activeUser) return;
        showMessage("");
        setBusy(true);
        try {
          await activeUser.reload();
          if (!activeUser.emailVerified) {
            showMessage("Your email is not verified yet. Verify it and try again.", "error");
            return;
          }
          await activeUser.getIdToken(true);

          const user = activeUser;
          const profileRef = doc(setupDb, "users", user.uid);
          const bootstrapRef = doc(setupDb, "system", "bootstrap");
          const displayName =
            sessionStorage.getItem(DISPLAY_NAME_KEY) ||
            user.displayName ||
            "";
          if (!displayName) {
            throw new Error("The setup name is missing. Sign out and start setup again.");
          }

          await runTransaction(setupDb, async (transaction) => {
            const bootstrapSnapshot = await transaction.get(bootstrapRef);
            const profileSnapshot = await transaction.get(profileRef);
            if (bootstrapSnapshot.exists()) {
              throw new Error("First superadmin setup has already been completed.");
            }
            if (profileSnapshot.exists()) {
              throw new Error("A profile already exists for this account; setup cannot overwrite it.");
            }

            transaction.set(profileRef, {
              displayName,
              email: user.email,
              role: "superadmin",
              uid: user.uid,
              createdAt: serverTimestamp(),
            });
            transaction.set(bootstrapRef, {
              uid: user.uid,
              email: user.email,
              createdAt: serverTimestamp(),
            });
          });

          await signOut(setupAuth);
          sessionStorage.removeItem(DISPLAY_NAME_KEY);
          verificationStep.hidden = true;
          setupForm.hidden = true;
          showMessage("First superadmin setup completed. You can now sign in with this account.", "success");
        } catch (error) {
          console.error("[SuperAdminSetup] Could not finish setup:", {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          });
          showMessage(
            error.code === "permission-denied"
              ? "Firestore denied setup. Check that the deployed rules allow your exact verified email and that the bootstrap is still unused."
              : error.message || "Could not complete superadmin setup.",
            "error",
          );
        } finally {
          setBusy(false);
        }
      });

      cancelButton.addEventListener("click", async () => {
        if (busy) return;
        setBusy(true);
        try {
          await signOut(setupAuth);
          sessionStorage.removeItem(DISPLAY_NAME_KEY);
          passwordInput.value = "";
          showMessage("Signed out of setup. The Auth account was not deleted; you can retry with its credentials.", "success");
        } catch (error) {
          console.error("[SuperAdminSetup] Could not sign out:", {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          });
          showMessage(error.message || "Could not sign out of setup.", "error");
        } finally {
          setBusy(false);
        }
      });
    