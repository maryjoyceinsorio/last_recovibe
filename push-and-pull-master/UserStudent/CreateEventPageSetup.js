
      import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
      import {
        addDoc,
        collection,
        doc,
        getDoc,
        serverTimestamp,
      } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
      import { deleteObject, getDownloadURL, getStorage, ref as storageRef, uploadBytes } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
      import { createDocumentUploadSlots } from "../documentUpload.js";
      import { app, auth, db, isFirebaseConfigured } from "./firebaseConfig.js";

      const allowedRoles = new Set(["superadmin", "admin", "eo"]);
      const form = document.getElementById("create-event-form");
      const submitButton = document.getElementById("submit-event");
      const accountStatus = document.getElementById("account-status");
      const formMessage = document.getElementById("form-message");
      let currentUser = null;
      let canCreateEvents = false;
      let saving = false;
      const storage = app ? getStorage(app) : null;
      const proposalDocumentUploader = createDocumentUploadSlots({
        container: document.getElementById("adminDocsList"),
      });

      function showMessage(text, kind = "") {
        formMessage.textContent = text;
        formMessage.className = kind;
      }

      function safeUserFacingErrorMessage(value) {
        return String(value || "")
          .replace(/Firebase(?:\s*Storage|\s*Error)?/gi, "service")
          .replace(/Firestore/gi, "event service");
      }

      if (!isFirebaseConfigured || !auth || !db) {
        accountStatus.textContent = "Event creation is currently unavailable.";
        window.dispatchEvent(new Event("page-data-ready"));
      } else {
        onAuthStateChanged(auth, async (user) => {
          currentUser = user;
          canCreateEvents = false;
          submitButton.disabled = true;

          if (!user) {
            accountStatus.textContent = "Sign in before creating an event.";
            showMessage("You must be signed in to create events.", "error");
            window.dispatchEvent(new Event("page-data-ready"));
            return;
          }

          try {
            const profileSnapshot = await getDoc(doc(db, "users", user.uid));
            if (auth.currentUser?.uid !== user.uid) return;
            const role = profileSnapshot.exists()
              ? String(profileSnapshot.data().role || "").toLowerCase()
              : "";
            canCreateEvents = allowedRoles.has(role);
            accountStatus.textContent = canCreateEvents
              ? `Signed in as ${user.email || user.uid} (${role}).`
              : "Your account does not have permission to create events.";
            if (canCreateEvents) showMessage("");
            else showMessage("Only superadmin, admin, and eo accounts can create events.", "error");
            submitButton.disabled = !canCreateEvents;
            window.dispatchEvent(new Event("page-data-ready"));
          } catch (error) {
            console.error("[CreateEvent] Could not verify account role:", {
              code: error?.code || "unknown",
              message: error?.message || String(error),
            });
            accountStatus.textContent = "Could not verify your account permissions.";
            showMessage(error.message || "Could not verify account permissions.", "error");
            window.dispatchEvent(new Event("page-data-ready"));
          }
        });
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (saving) return;
        if (!currentUser || !canCreateEvents) {
          showMessage("You must be signed in with an event-creator role.", "error");
          return;
        }

        const formData = new FormData(form);
        const eventName = String(formData.get("eventName") || "").trim();
        const date = String(formData.get("date") || "");
        const time = String(formData.get("time") || "");
        const location = String(formData.get("location") || "").trim();
        const description = String(formData.get("description") || "").trim();
        if (!eventName || !date || !time || !location || !description) {
          showMessage("Complete all event fields before saving.", "error");
          return;
        }
        if (!proposalDocumentUploader.isValid()) {
          showMessage("Upload all three required admin review documents.", "error");
          return;
        }

        saving = true;
        submitButton.disabled = true;
        showMessage("");
        proposalDocumentUploader.setUploading(true);
        const uploadedRefs = [];
        try {
          if (!storage) throw new Error("Document uploads are currently unavailable.");
          const adminDocuments = [];
          for (const file of proposalDocumentUploader.getDocuments()) {
            const safeName = String(file.fileName || file.name).replace(/[\\/:*?"<>|#%]+/g, "_").slice(0, 120);
            const storagePath = `proposals/${currentUser.uid}/${Date.now()}_${file.slot}_${safeName}`;
            const objectRef = storageRef(storage, storagePath);
            await uploadBytes(objectRef, file.fileRef, {
              contentType: file.mimeType || file.mime || file.fileRef.type || "application/octet-stream",
            });
            uploadedRefs.push(objectRef);
            const downloadURL = await getDownloadURL(objectRef);
            adminDocuments.push({
              ...file,
              url: downloadURL,
              path: downloadURL,
              downloadURL,
              storagePath,
              fileName: file.fileName,
              fileSize: file.fileSize,
              mimeType: file.mimeType || file.mime || file.fileRef.type,
              uploadedAt: new Date().toISOString(),
            });
          }
          const eventRef = await addDoc(collection(db, "events"), {
            eventName,
            date,
            time,
            location,
            description,
            adminDocuments,
            approvalDocuments: adminDocuments,
            createdBy: currentUser.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          form.reset();
          proposalDocumentUploader.setDocuments([]);
          showMessage(`Event saved successfully (ID: ${eventRef.id}).`, "success");
        } catch (error) {
          const cleanupResults = await Promise.allSettled(uploadedRefs.map((objectRef) => deleteObject(objectRef)));
          cleanupResults.forEach((result) => {
            if (result.status === "rejected") {
              console.error("[CreateEvent] Could not clean up an uploaded document:", result.reason);
            }
          });
          proposalDocumentUploader.setUploadError(error.message || "Upload failed. Please try again.");
          console.error("[CreateEvent] Could not save event:", {
            code: error?.code || "unknown",
            message: error?.message || String(error),
          });
          showMessage(
            error.code === "permission-denied"
              ? "Your event could not be saved. Check your account access and try again."
              : safeUserFacingErrorMessage(error.message) || "Could not save the event. Please try again.",
            "error",
          );
        } finally {
          saving = false;
          submitButton.disabled = !canCreateEvents;
        }
      });
    