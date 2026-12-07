// Shared by every page: styled tooltips. Any element with title="..." (or data-tip) shows a small dark bubble on hover
// instead of the browser's slow default tooltip. Multi-line titles keep their line breaks.
(() => {
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  let target = null;
  let timer = null;

  const hide = () => { clearTimeout(timer); tip.classList.remove("show"); target = null; };

  function place(elm) {
    const r = elm.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let top = r.top - t.height - 8; // above by default
    if (top < 56) top = r.bottom + 8; // not enough room under the top bar: below
    const left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 8);
    tip.style.top = top + "px";
    tip.style.left = left + "px";
  }

  document.addEventListener("mouseover", (e) => {
    const elm = e.target.closest?.("[title], [data-tip]");
    if (elm === target) return;
    hide();
    if (!elm) return;
    // Move title into data-tip so the browser's own tooltip doesn't show as well. Code that sets .title later still works.
    if (elm.hasAttribute("title")) { elm.dataset.tip = elm.title; elm.removeAttribute("title"); } // "" clears an old tip
    const text = elm.dataset.tip;
    if (!text) return;
    target = elm;
    timer = setTimeout(() => {
      if (target !== elm || !elm.isConnected) return;
      if (!tip.isConnected) document.body.append(tip);
      tip.textContent = text;
      place(elm);
      tip.classList.add("show");
    }, 250);
  });
  document.addEventListener("mouseout", (e) => { if (target && !target.contains(e.relatedTarget)) hide(); });
  addEventListener("scroll", hide, true);
  document.addEventListener("mousedown", hide);
})();

// Desktop notifications (switched on in Integrations): any open page of the app checks for new matching jobs
// and shows them as system notifications. Clicking one opens the job on Upwork.
(() => {
  if (!("Notification" in window)) return;
  const KEY = "notify-last"; // shared by all open tabs, so each notification shows once
  const getLast = () => { try { return Number(localStorage.getItem(KEY) ?? -1); } catch { return -1; } };
  const setLast = (n) => { try { localStorage.setItem(KEY, String(n)); } catch {} };
  let mem = getLast();
  async function check() {
    try {
      const after = Math.max(mem, getLast());
      const r = await fetch(`/api/notifications?after=${after}`);
      if (!r.ok) return;
      const d = await r.json();
      if (after < 0) { mem = d.last; setLast(d.last); return; } // first visit: start from now
      if (d.desktop && Notification.permission === "granted") {
        for (const n of d.items) {
          const note = new Notification(n.title, { body: n.body, tag: "job-" + n.job_id });
          note.onclick = () => { window.focus(); if (n.url) open(n.url, "_blank", "noopener"); note.close(); };
        }
      }
      mem = Math.max(after, d.last); setLast(mem);
    } catch { /* app not reachable; try again later */ }
  }
  check();
  setInterval(check, 20_000);
})();
