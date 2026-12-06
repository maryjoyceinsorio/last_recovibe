const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ACCEPTED_EXTENSIONS = new Set(["pdf", "docx", "png", "jpg", "jpeg"]);
const ACCEPTED_MIME_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/png",
  "image/jpeg",
]);

export const PROPOSAL_DOCUMENT_SLOTS = [
  { slot: "concept-paper", label: "Concept Paper" },
  { slot: "program-flow", label: "Program Flow" },
  { slot: "permission-to-conduct", label: "Permission to Conduct Activity" },
];

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function formatFileSize(size) {
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateDocumentFile(file) {
  const extension = file.name.split(".").pop()?.toLowerCase() || "";
  const expectedMimeType = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
  }[extension];
  if (!ACCEPTED_EXTENSIONS.has(extension) ||
      file.type && (!ACCEPTED_MIME_TYPES.has(file.type) || file.type !== expectedMimeType)) {
    return "Choose a PDF, DOCX, PNG, or JPG file.";
  }
  if (file.size > MAX_FILE_SIZE) return "File must be 10 MB or smaller.";
  return "";
}

function mimeTypeFor(file) {
  if (file.type) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase();
  return {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
  }[extension] || "application/octet-stream";
}

export function createOptionalDocumentUploader({ container, documents = [], onChange = () => {} }) {
  let selectedDocuments = documents.map((document) => ({ ...document }));
  const errors = [];
  let uploading = false;

  function render() {
    container.innerHTML = `
      <label class="proposal-upload-button" for="participant-documents-input">Add audience documents</label>
      <input id="participant-documents-input" class="proposal-upload-input" type="file" multiple
             accept=".pdf,.docx,.png,.jpg,.jpeg,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/png,image/jpeg"
             ${uploading ? "disabled" : ""} aria-describedby="participant-documents-error">
      <ul class="proposal-upload-list">
        ${selectedDocuments.map((document, index) => `
          <li>
            <span><strong>${escapeHTML(document.fileName || document.name || "Document")}</strong>
              <small>${formatFileSize(Number(document.fileSize ?? document.size ?? 0))}</small></span>
            <span class="proposal-upload-status" role="status">${document.fileRef && uploading ? "Uploading…" : document.url || document.downloadURL ? "Uploaded" : "Ready to upload"}</span>
            <button type="button" data-remove-audience="${index}" ${uploading ? "disabled" : ""}>Remove</button>
          </li>`).join("")}
      </ul>
      <p class="proposal-upload-error" id="participant-documents-error" ${errors.length ? "" : "hidden"}>${escapeHTML(errors.join(" "))}</p>
      <p class="proposal-upload-hint">Optional · PDF, DOCX, PNG, or JPG · up to 10 MB per file</p>`;
  }

  container.addEventListener("change", (event) => {
    if (event.target.id !== "participant-documents-input") return;
    errors.length = 0;
    Array.from(event.target.files || []).forEach((file) => {
      const error = validateDocumentFile(file);
      if (error) {
        errors.push(`${file.name}: ${error}`);
        return;
      }
      if (selectedDocuments.some((document) =>
        (document.fileName || document.name) === file.name &&
        Number(document.fileSize ?? document.size) === file.size,
      )) return;
      const id = `audience-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      selectedDocuments.push({
        id,
        slot: id,
        name: file.name,
        fileName: file.name,
        size: file.size,
        fileSize: file.size,
        mime: mimeTypeFor(file),
        mimeType: mimeTypeFor(file),
        fileRef: file,
        uploadedAt: "",
      });
    });
    onChange(selectedDocuments.map((document) => ({ ...document })));
    render();
  });

  container.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-audience]");
    if (!button || uploading) return;
    selectedDocuments.splice(Number(button.dataset.removeAudience), 1);
    onChange(selectedDocuments.map((document) => ({ ...document })));
    render();
  });

  render();
  return {
    getDocuments: () => selectedDocuments.map((document) => ({ ...document })),
    setUploading(value) {
      uploading = Boolean(value);
      render();
    },
    setDocuments(nextDocuments) {
      selectedDocuments = nextDocuments.map((document) => ({ ...document }));
      uploading = false;
      onChange(selectedDocuments.map((document) => ({ ...document })));
      render();
    },
  };
}

export function createDocumentUploadSlots({ container, documents = [], onChange = () => {} }) {
  const selectedDocuments = new Map(
    documents
      .filter((document) => document && document.slot && !String(document.slot).startsWith("audience-"))
      .map((document) => [document.slot, { ...document }]),
  );
  const errors = new Map();
  let uploading = false;

  function statusFor(document) {
    if (uploading && document.fileRef) return "Uploading to secure storage…";
    if (document.url || document.downloadURL) return "Uploaded";
    return "Ready to upload";
  }

  function render() {
    container.innerHTML = PROPOSAL_DOCUMENT_SLOTS.map(({ slot, label }) => {
      const document = selectedDocuments.get(slot);
      const error = errors.get(slot) || "";
      const name = document?.fileName || document?.name || "";
      const size = Number(document?.fileSize ?? document?.size ?? 0);
      return `
        <section class="proposal-upload-box ${error ? "has-error" : ""}" aria-labelledby="label-${slot}">
          <div class="proposal-upload-heading">
            <label id="label-${slot}" for="input-${slot}">${escapeHTML(label)} <span aria-hidden="true">*</span></label>
            <span class="proposal-upload-status" role="status">${document ? escapeHTML(statusFor(document)) : "Required"}</span>
          </div>
          ${document ? `
            <div class="proposal-upload-file">
              <span class="proposal-upload-file-details">
                <strong title="${escapeHTML(name)}">${escapeHTML(name)}</strong>
                <small>${formatFileSize(size)}</small>
              </span>
              <div class="proposal-upload-actions">
                <label class="proposal-upload-button" for="input-${slot}">${uploading ? "Uploading…" : "Replace file"}</label>
                <button type="button" class="proposal-upload-remove" data-remove-slot="${slot}" ${uploading ? "disabled" : ""}>Remove</button>
              </div>
            </div>
          ` : `
            <label class="proposal-upload-button" for="input-${slot}">Choose file</label>
            <p class="proposal-upload-hint">PDF, DOCX, PNG, or JPG · up to 10 MB</p>
          `}
          <input id="input-${slot}" class="proposal-upload-input" type="file"
                 accept=".pdf,.docx,.png,.jpg,.jpeg,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/png,image/jpeg"
                 data-upload-slot="${slot}" ${uploading ? "disabled" : ""}
                 aria-describedby="error-${slot}">
          <p class="proposal-upload-error" id="error-${slot}" ${error ? "" : "hidden"}>${escapeHTML(error)}</p>
        </section>`;
    }).join("");
  }

  function notifyChange() {
    onChange([...selectedDocuments.values()]);
  }

  container.addEventListener("change", (event) => {
    const input = event.target.closest("[data-upload-slot]");
    if (!input || !input.files?.length) return;
    const slot = input.dataset.uploadSlot;
    const file = input.files[0];
    const error = validateDocumentFile(file);
    if (error) {
      errors.set(slot, error);
    } else {
      errors.delete(slot);
      const definition = PROPOSAL_DOCUMENT_SLOTS.find((item) => item.slot === slot);
      selectedDocuments.set(slot, {
        id: `proposal-${slot}`,
        slot,
        label: definition.label,
        name: file.name,
        fileName: file.name,
        size: file.size,
        fileSize: file.size,
        mime: mimeTypeFor(file),
        mimeType: mimeTypeFor(file),
        fileRef: file,
        uploadedAt: "",
      });
      notifyChange();
    }
    render();
  });

  container.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-slot]");
    if (!button || uploading) return;
    selectedDocuments.delete(button.dataset.removeSlot);
    errors.delete(button.dataset.removeSlot);
    notifyChange();
    render();
  });

  render();

  return {
    getDocuments() {
      return PROPOSAL_DOCUMENT_SLOTS.flatMap(({ slot }) => {
        const document = selectedDocuments.get(slot);
        return document ? [{ ...document }] : [];
      });
    },
    hasAllDocuments() {
      return PROPOSAL_DOCUMENT_SLOTS.every(({ slot }) => selectedDocuments.has(slot));
    },
    isValid() {
      let valid = true;
      PROPOSAL_DOCUMENT_SLOTS.forEach(({ slot, label }) => {
        if (!selectedDocuments.has(slot)) {
          errors.set(slot, `${label} is required.`);
          valid = false;
        }
      });
      render();
      return valid;
    },
    setUploading(value) {
      uploading = Boolean(value);
      render();
    },
    setDocuments(nextDocuments) {
      selectedDocuments.clear();
      nextDocuments
        .filter((document) => document && document.slot && !String(document.slot).startsWith("audience-"))
        .forEach((document) => selectedDocuments.set(document.slot, { ...document }));
      uploading = false;
      errors.clear();
      notifyChange();
      render();
    },
    setUploadError(message) {
      PROPOSAL_DOCUMENT_SLOTS.forEach(({ slot }) => {
        const document = selectedDocuments.get(slot);
        if (document?.fileRef) errors.set(slot, message);
      });
      uploading = false;
      render();
    },
  };
}
