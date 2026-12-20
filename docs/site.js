const TRACE = [
  { seq: "01", type: "RUN_STARTED", step: "checkout", tone: "" },
  { seq: "02", type: "EFFECT_SUCCEEDED", step: "reserve-inventory", tone: "ok" },
  { seq: "03", type: "EFFECT_SUCCEEDED", step: "create-order", tone: "ok" },
  { seq: "04", type: "EFFECT_SUCCEEDED", step: "charge", tone: "ok" },
  { seq: "05", type: "EFFECT_FAILED", step: "ship", tone: "bad" },
  { seq: "06", type: "COMPENSATION_SUCCEEDED", step: "charge", tone: "undo" },
  { seq: "07", type: "COMPENSATION_SUCCEEDED", step: "create-order", tone: "undo" },
  { seq: "08", type: "COMPENSATION_SUCCEEDED", step: "reserve-inventory", tone: "undo" },
  { seq: "09", type: "RUN_ABORTED", step: "compensated", tone: "undo" },
];

function copyText(value, button) {
  const original = "Copy";
  const restore = (label) => {
    button.textContent = label;
    window.setTimeout(() => {
      button.textContent = original;
    }, 1400);
  };

  const fallback = () => {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    restore(ok ? "Copied" : "Copy failed");
  };

  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(() => restore("Copied")).catch(fallback);
    return;
  }

  fallback();
}

function setupCopyButtons() {
  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", () => {
      const selector = button.getAttribute("data-copy");
      const source = selector ? document.querySelector(selector) : null;
      const value = source?.textContent?.trim() ?? "";
      if (value) copyText(value, button);
    });
  });
}

function setupNav() {
  const toggle = document.querySelector("[data-nav-toggle]");
  const links = document.querySelector("[data-nav-links]");
  if (!toggle || !links) return;

  toggle.addEventListener("click", () => {
    const open = links.classList.toggle("is-open");
    toggle.setAttribute("aria-expanded", String(open));
  });

  links.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", () => {
      links.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
    });
  });
}

function renderTrace(list, visibleCount) {
  list.innerHTML = TRACE.map((event, index) => {
    const on = index < visibleCount ? " is-on" : "";
    return `<li class="${on.trim()}">
      <span>${event.seq}</span>
      <span class="${event.tone}">${event.type}</span>
      <span>${event.step}</span>
    </li>`;
  }).join("");
}

function setupTrace() {
  const list = document.querySelector("[data-trace-log]");
  const play = document.querySelector("[data-trace-play]");
  const reset = document.querySelector("[data-trace-reset]");
  if (!list || !play || !reset) return;

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let timer = 0;
  let visible = reduceMotion ? TRACE.length : 0;

  const stop = () => {
    window.clearTimeout(timer);
    timer = 0;
  };

  const show = (count) => {
    visible = count;
    renderTrace(list, visible);
  };

  const tick = () => {
    if (visible >= TRACE.length) {
      play.textContent = "Replay trace";
      return;
    }
    show(visible + 1);
    timer = window.setTimeout(tick, 420);
  };

  renderTrace(list, visible);
  if (reduceMotion) play.textContent = "Replay trace";

  play.addEventListener("click", () => {
    stop();
    show(0);
    play.textContent = "Playing";
    tick();
  });

  reset.addEventListener("click", () => {
    stop();
    show(reduceMotion ? TRACE.length : 0);
    play.textContent = "Play checkout";
  });

  if (!reduceMotion) {
    play.click();
  }
}

setupCopyButtons();
setupNav();
setupTrace();
