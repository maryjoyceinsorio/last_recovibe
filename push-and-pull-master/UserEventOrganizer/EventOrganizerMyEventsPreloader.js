
    (() => {
      const root = document.documentElement;
      const container = document.querySelector("[data-page-load-container]");
      const preloader = document.getElementById("pagePreloader");
      let completed = false;
      let timeoutId;
      const finish = (timedOut = false) => {
        if (completed) return;
        completed = true;
        clearTimeout(timeoutId);
        if (timedOut) {
          root.removeAttribute("data-page-loading");
          root.removeAttribute("data-page-load-error");
          if (container) container.setAttribute("aria-busy", "false");
          const existingError = container && container.querySelector("[role='alert'], .notification-source-warning, .page-load-error");
          if (
            existingError &&
            !existingError.hidden &&
            existingError.textContent.trim() &&
            getComputedStyle(existingError).visibility !== "hidden" &&
            existingError.getClientRects().length
          ) {
            preloader.hidden = true;
            return;
          }
          root.setAttribute("data-page-load-error", "true");
          preloader.classList.add("page-preloader-error");
          preloader.innerHTML = "Could not load data. Please try again.<button class=\"tracker-btn tracker-btn-primary page-preloader-retry\" type=\"button\">Retry</button>";
          preloader.querySelector("button").addEventListener("click", () => window.location.reload());
          return;
        }
        root.removeAttribute("data-page-loading");
        root.removeAttribute("data-page-load-error");
        if (container) container.setAttribute("aria-busy", "false");
        preloader.hidden = true;
      };
      window.addEventListener("page-data-ready", () => finish(), { once: true });
      if (root.hasAttribute("data-page-waits-for-data")) {
        timeoutId = setTimeout(() => finish(true), 10000);
      } else {
        finish();
      }
    })();
  