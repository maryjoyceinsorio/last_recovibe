(() => {
  "use strict";

  const defaultHint = "Select a venue to view capacity limit.";
  const root = document.getElementById("createEventRoot");
  let isPatching = false;
  let refreshQueued = false;
  let isDisposed = false;
  let observer = null;

  function capacityFor(venue) {
    const multiVenue = window.createEventMultiVenue;
    const selectedVenues = multiVenue?.getSelectedVenues?.() || [];
    if (selectedVenues.length &&
        (venue === selectedVenues.join(" + ") ||
         (selectedVenues.length === 1 && venue === selectedVenues[0]))) {
      const combinedLimit = Number(multiVenue?.getCapacityLimit?.());
      return Number.isFinite(combinedLimit) && combinedLimit > 0
        ? combinedLimit
        : null;
    }
    const option = Array.from(root?.querySelectorAll("#venue option") || [])
      .find((candidate) => candidate.value === venue);
    const capacity = Number(option?.dataset.capacity);
    return Number.isFinite(capacity) && capacity > 0 ? capacity : null;
  }

  function refreshCapacityUi() {
    if (!root || isPatching || isDisposed) return;
    isPatching = true;
    try {
      const select = root.querySelector("#venue");
      const capacityInput = root.querySelector("#maxCapacity");
      const hint = root.querySelector("#venueCapacityHint");
      const venue = select?.value || "";
      const selectedVenues = window.createEventMultiVenue?.getSelectedVenues?.() || [];
      const hasOutsideVenue = selectedVenues.includes("Others | Outside PUP");

      root.querySelectorAll("#venue option").forEach((option) => {
        const limit = capacityFor(option.value);
        const capacityValue = limit ? String(limit) : "";
        if (option.dataset.capacity !== capacityValue) {
          option.dataset.capacity = capacityValue;
        }
        const label = limit ? `${option.value} (Max: ${limit})` : option.value;
        if (option.textContent.trim() !== label) option.textContent = label;
      });

      const limit = capacityFor(venue);
      if (capacityInput && venue) {
        capacityInput.disabled = false;
        if (limit && !hasOutsideVenue) {
          if (capacityInput.max !== String(limit)) capacityInput.max = String(limit);
        } else if (capacityInput.hasAttribute("max")) {
          capacityInput.removeAttribute("max");
        }
      } else if (capacityInput) {
        capacityInput.disabled = true;
        if (capacityInput.hasAttribute("max")) capacityInput.removeAttribute("max");
      }

      const nextHint = !venue
        ? defaultHint
        : hasOutsideVenue
          ? "Enter the maximum capacity for your off-campus venue."
          : limit
            ? `Venue maximum capacity: ${limit} attendees.`
            : "Enter the event capacity.";
      if (hint && hint.textContent !== nextHint) {
        hint.textContent = nextHint;
      }

      const preview = root.querySelector("#previewCapacity");
      if (preview) {
        const enteredCapacity = capacityInput?.value || "";
        const nextPreview = enteredCapacity
          ? `Capacity: ${enteredCapacity} attendees${limit && !hasOutsideVenue ? ` (Max: ${limit})` : ""}`
          : limit
            ? `Capacity not specified${hasOutsideVenue ? "" : ` (Max: ${limit})`}`
            : "Capacity not specified";
        if (preview.textContent !== nextPreview) preview.textContent = nextPreview;
        const isMuted = !enteredCapacity;
        if (preview.classList.contains("is-muted") !== isMuted) {
          preview.classList.toggle("is-muted", isMuted);
        }
      }
    } catch (error) {
      console.error("[Create Event] Could not update venue capacity.", error);
    } finally {
      isPatching = false;
    }
  }

  function scheduleRefresh() {
    if (isPatching || refreshQueued || isDisposed) return;
    refreshQueued = true;
    window.queueMicrotask(() => {
      refreshQueued = false;
      refreshCapacityUi();
    });
  }

  if (!root) return;

  const handleFormChange = (event) => {
    if (isPatching || isDisposed) return;
    if (event.target instanceof Element &&
        event.target.closest("#createEventMainForm")) {
      scheduleRefresh();
    }
  };

  document.addEventListener("input", handleFormChange);
  document.addEventListener("change", handleFormChange);
  window.addEventListener("create-event-draft-hydrated", scheduleRefresh);
  window.addEventListener("create-event-multivenue-changed", scheduleRefresh);
  observer = new MutationObserver(() => {
    if (isPatching || isDisposed) return;
    scheduleRefresh();
  });
  observer.observe(root, {
    childList: true,
  });
  refreshCapacityUi();

  window.addEventListener("pagehide", () => {
    isDisposed = true;
    observer?.disconnect();
    document.removeEventListener("input", handleFormChange);
    document.removeEventListener("change", handleFormChange);
    window.removeEventListener("create-event-draft-hydrated", scheduleRefresh);
    window.removeEventListener("create-event-multivenue-changed", scheduleRefresh);
  }, { once: true });
})();
