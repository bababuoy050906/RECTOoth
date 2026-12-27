/* RECTOoth: Library.zip-driven static catalogue */
(() => {
  "use strict";
  window.__rectoothStarted = true;   // tells the page watchdog that this script is running

  const LIBRARY_ZIP = "Library.zip";

  const USER_CONFIG = window.RECTOOTH_CONFIG || {};
  const CONFIG = Object.assign({
    messengerLink: "",
    currencySymbol: "\u20B1",
    includeFilipinoInMessage: true,
    preorderNotes: []
  }, USER_CONFIG);
  CONFIG.map = Object.assign({
    center: [14.604, 120.9925], zoom: 16, minZoom: 14,
    bounds: [[14.585, 120.965], [14.625, 121.015]]
  }, USER_CONFIG.map || {});

  const TYPE_INFO = {
    i: { label: "Incisor", plural: "Incisors" },
    c: { label: "Canine", plural: "Canines" },
    p: { label: "Premolar", plural: "Premolars" },
    m: { label: "Molar", plural: "Molars" }
  };

  const $ = (id) => document.getElementById(id);
  const state = {
    manifest: null, activeType: null, staged: null, angles: [],
        zip: null, prefix: "",
    raw: new Map(),        // path -> Promise<blob URL straight from the ZIP>
    converted: new Map(),  // path -> JPEG blob URL made by heic2any
    display: new Map(),    // path -> URL that is known to display correctly
    loading: false, toastTimer: null
  };

  const homeView = $("homeView");
  const catalogView = $("catalogView");
  const stage = $("stage");

  /* ---------- Loading screen ---------- */
  const loader = $("loader");
  const LOADER_MESSAGES = [
    "Good teeth take a moment. We are laying out every specimen so you can see each one from all sides.",
    "While you wait, you can grab the floating teeth and push them around. They always find their way back.",
    "Our library is full of high-quality photos, so the first visit takes a little longer. Thank you for waiting.",
    "Every tooth is photographed from 12 angles, and they are all being set out for you right now.",
    "Future dentists deserve a proper look. Almost there.",
    "Tip: once it opens, drag any tooth to turn it around."
  ];
  let loaderIndex = 0;
  let loaderTimer = 0;
  let loaderShownAt = performance.now();

  function setLoaderStatus(text) {
    $("loaderStatus").textContent = text;
  }

  function cycleLoaderMessage() {
    const el = $("loaderMessage");
    el.classList.add("is-fading");
    setTimeout(() => {
      el.textContent = LOADER_MESSAGES[loaderIndex % LOADER_MESSAGES.length];
      loaderIndex++;
      el.classList.remove("is-fading");
    }, 260);
  }

  function showLoader() {
    loaderShownAt = performance.now();
    loader.classList.remove("hidden", "is-done", "is-error");
    $("loaderError").classList.add("hidden");
    $("loaderStatus").classList.remove("hidden");
    document.body.classList.add("is-loading");
    sim.paused = false;
    startSim();
    clearInterval(loaderTimer);
    $("loaderMessage").textContent = LOADER_MESSAGES[0];
    loaderIndex = 1;
    loaderTimer = setInterval(cycleLoaderMessage, 4200);
  }

  function hideLoader() {
    const wait = Math.max(0, 1400 - (performance.now() - loaderShownAt));   // avoid a flash on fast loads
    setTimeout(() => {
      clearInterval(loaderTimer);
      loader.classList.add("is-done");
      document.body.classList.remove("is-loading");
      setTimeout(() => { loader.classList.add("hidden"); stopSim(); }, 600);
    }, wait);
  }

  function showLoaderError() {
    clearInterval(loaderTimer);
    loader.classList.add("is-error");
    sim.paused = true;
    $("loaderMessage").textContent = "Oh no, the library did not arrive.";
    $("loaderStatus").classList.add("hidden");
    $("loaderError").classList.remove("hidden");
  }


  /* Loading teeth: the orbit is computed here so the teeth can be grabbed, dragged and bumped.
     Each tooth is pulled back to its "home" place on the orbit by a soft spring. */
  const TOOTH_R = 24;          // collision radius in px
  const SPRING_K = 9;          // pull back toward the orbit
  const SPRING_C = 3.6;          // damping, so the return is gradual
  const LOADER_REDUCED = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false;
  const SIM_CFG = [
    { angle: -90, phase: 0,   kind: "sway", dur: 1.9, off: 0,   rev: false },
    { angle: 0,   phase: .8,  kind: "flip", dur: 2.6, off: 0,   rev: false },
    { angle: 90,  phase: 1.6, kind: "sway", dur: 2.3, off: .7,  rev: true },
    { angle: 180, phase: 2.4, kind: "flip", dur: 3.1, off: 1.2, rev: true }
  ];
  const sim = { raf: 0, last: 0, time: 0, paused: false, cx: 0, cy: 0, minX: -200, maxX: 200, minY: -200, maxY: 200, teeth: [] };
  const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const easeInOut = (p) => p * p * (3 - 2 * p);

  function ringAngle(t) {                       // degrees: turn, pause, turn again
    const p = (t % 5.2) / 5.2;
    if (p < .4) return 200 * easeInOut(p / .4);
    if (p < .55) return 200;
    return 200 + 160 * easeInOut((p - .55) / .45);
  }
  function orbitRadius(t, phase) {              // squeezes in and out, each tooth at its own moment
    let p = ((t + phase) % 3.2) / 3.2;
    if (p < 0) p += 1;
    return p < .45 ? 66 - 44 * easeInOut(p / .45) : 22 + 44 * easeInOut((p - .45) / .55);
  }
  function ownMotion(cfg, t) {                  // each tooth sways or flips at its own pace
    if (cfg.kind === "sway" || LOADER_REDUCED) {      // reduced motion: sway only, no full flips
      const p = ((t + cfg.off) % (cfg.dur * 2)) / (cfg.dur * 2);
      let u = p < .5 ? p * 2 : 2 - p * 2;
      if (cfg.rev) u = 1 - u;
      const e = easeInOut(u);
      return { rot: -14 + 28 * e, sc: .94 + .16 * e };
    }
    let p = ((t + cfg.off) % cfg.dur) / cfg.dur;
    if (cfg.rev) p = 1 - p;
    return { rot: 360 * easeInOut(p), sc: 1 - .12 * Math.sin(Math.PI * p) };
  }

  function measureSim() {
    const orbit = loader.querySelector(".loader-orbit").getBoundingClientRect();
    const box = loader.getBoundingClientRect();
    sim.cx = orbit.left + orbit.width / 2;
    sim.cy = orbit.top + orbit.height / 2;
    sim.minX = box.left - sim.cx + TOOTH_R + 6;
    sim.maxX = box.right - sim.cx - TOOTH_R - 6;
    sim.minY = box.top - sim.cy + TOOTH_R + 6;
    sim.maxY = box.bottom - sim.cy - TOOTH_R - 6;
  }

  function simStep(dt) {
    if (!sim.paused) sim.time += dt * (LOADER_REDUCED ? .55 : 1);   // calmer pace when Reduce Motion is on
    const t = sim.time;
    const theta = ringAngle(t) * Math.PI / 180;
    const cos = Math.cos(theta), sin = Math.sin(theta);
    const list = sim.teeth;

    for (const o of list) {                     // where each tooth belongs right now
      const r = orbitRadius(t, o.cfg.phase);
      const a = o.cfg.angle * Math.PI / 180;
      const lx = r * Math.cos(a), ly = r * Math.sin(a);
      o.hx = lx * cos - ly * sin;
      o.hy = lx * sin + ly * cos;
      const own = ownMotion(o.cfg, t);
      o.homeRot = theta * 180 / Math.PI + own.rot;
      o.homeSc = own.sc;
    }

    for (const o of list) {
      if (o.held) {                             // follows the finger or cursor
        const tx = clampNum(o.px + o.grabX, sim.minX, sim.maxX);
        const ty = clampNum(o.py + o.grabY, sim.minY, sim.maxY);
        const ndx = tx - o.hx, ndy = ty - o.hy;
        const blend = Math.min(1, dt * 18);
        o.vx += ((ndx - o.dx) / dt - o.vx) * blend;
        o.vy += ((ndy - o.dy) / dt - o.vy) * blend;
        o.dx = ndx;
        o.dy = ndy;
      } else {                                  // drifts gently back to its place
        o.vx += (-SPRING_K * o.dx - SPRING_C * o.vx) * dt;
        o.vy += (-SPRING_K * o.dy - SPRING_C * o.vy) * dt;
        o.dx += o.vx * dt;
        o.dy += o.vy * dt;
      }
    }

    for (let pass = 0; pass < 2; pass++) {      // teeth push each other
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          let ex = (b.hx + b.dx) - (a.hx + a.dx);
          let ey = (b.hy + b.dy) - (a.hy + a.dy);
          let dist = Math.hypot(ex, ey);
          const min = TOOTH_R * 2;
          if (dist >= min) continue;
          if (dist < .001) { ex = 1; ey = 0; dist = 1; }
          const nx = ex / dist, ny = ey / dist, overlap = min - dist;
          // Teeth that are simply following the orbit pass through each other; only a tooth that
          // is held, or still wandering back after being pushed, bumps into the others.
          const stirred = (o) => o.held || Math.hypot(o.dx, o.dy) > 3 || Math.hypot(o.vx, o.vy) > 25;
          if (!stirred(a) && !stirred(b)) continue;
          const wa = a.held ? 0 : 1, wb = b.held ? 0 : 1;   // a held tooth cannot be pushed
          const total = (wa + wb) || 1;
          a.dx -= nx * overlap * wa / total; a.dy -= ny * overlap * wa / total;
          b.dx += nx * overlap * wb / total; b.dy += ny * overlap * wb / total;
          const rel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
          if (rel < 0) {
            const impulse = -1.8 * rel / total;
            a.vx -= impulse * nx * wa; a.vy -= impulse * ny * wa;
            b.vx += impulse * nx * wb; b.vy += impulse * ny * wb;
          }
        }
      }
    }

    for (const o of list) {
      if (!o.held) {                            // keep loose teeth on screen
        const x = o.hx + o.dx, y = o.hy + o.dy;
        if (x < sim.minX) { o.dx += sim.minX - x; o.vx = Math.abs(o.vx) * .5; }
        if (x > sim.maxX) { o.dx += sim.maxX - x; o.vx = -Math.abs(o.vx) * .5; }
        if (y < sim.minY) { o.dy += sim.minY - y; o.vy = Math.abs(o.vy) * .5; }
        if (y > sim.maxY) { o.dy += sim.maxY - y; o.vy = -Math.abs(o.vy) * .5; }
      }
      o.sc += ((o.held ? 1.18 : 1) - o.sc) * Math.min(1, dt * 14);
      const tilt = clampNum(o.vx * .035, -22, 22);
      o.el.style.transform = `translate(${(o.hx + o.dx).toFixed(2)}px, ${(o.hy + o.dy).toFixed(2)}px)`;
      o.spin.style.transform = `rotate(${(o.homeRot + tilt).toFixed(2)}deg) scale(${(o.homeSc * o.sc).toFixed(3)})`;
    }
  }

  function simLoop(now) {
    sim.raf = requestAnimationFrame(simLoop);
    const dt = clampNum((now - sim.last) / 1000, .001, .05);
    sim.last = now;
    simStep(dt);
  }
  function startSim() {
    if (sim.raf) return;
    measureSim();
    sim.last = performance.now();
    sim.raf = requestAnimationFrame(simLoop);
  }
  function stopSim() {
    if (sim.raf) cancelAnimationFrame(sim.raf);
    sim.raf = 0;
  }

  sim.teeth = Array.from(loader.querySelectorAll(".slot")).map((el, i) => ({
    el, spin: el.querySelector(".spin"), cfg: SIM_CFG[i],
    hx: 0, hy: 0, homeRot: 0, homeSc: 1, dx: 0, dy: 0, vx: 0, vy: 0, sc: 1,
    held: false, pid: null, px: 0, py: 0, grabX: 0, grabY: 0
  }));

  sim.teeth.forEach((o) => {
    o.el.addEventListener("pointerdown", (event) => {
      if (o.held) return;
      event.preventDefault();
      measureSim();
      o.held = true;
      o.pid = event.pointerId;
      o.px = event.clientX - sim.cx;
      o.py = event.clientY - sim.cy;
      o.grabX = (o.hx + o.dx) - o.px;           // the spot you touched stays under your finger
      o.grabY = (o.hy + o.dy) - o.py;
      o.el.classList.add("held");
      try { o.el.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
    });
    o.el.addEventListener("pointermove", (event) => {
      if (!o.held || event.pointerId !== o.pid) return;
      o.px = event.clientX - sim.cx;
      o.py = event.clientY - sim.cy;
    });
    const release = (event) => {
      if (!o.held || event.pointerId !== o.pid) return;
      o.held = false;                           // the spring takes over and brings it home
      o.pid = null;
      o.el.classList.remove("held");
    };
    o.el.addEventListener("pointerup", release);
    o.el.addEventListener("pointercancel", release);
  });
  window.addEventListener("resize", () => { if (sim.raf) measureSim(); });
  startSim();

  $("loaderRetry").addEventListener("click", () => { showLoader(); loadLibrary(); });
  loaderTimer = setInterval(cycleLoaderMessage, 4200);
  loaderIndex = 1;

  function formatPeso(value) {
    return CONFIG.currencySymbol + Number(value).toLocaleString("en-PH");
  }

  function priceLabel(tooth) {
    if (tooth.status === "marked_sold") return "Sold out";
    if (tooth.status === "reserved") return "Reserved";
    if (tooth.price == null) return tooth.status === "sold_copy" ? "Sold" : "Price on request";
    return formatPeso(tooth.price);
  }

  function showToast(message) {
    const toast = $("toast");
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
  }

  /* ---------- ZIP access ---------- */

  function mimeFor(path) {
    return /\.heic$/i.test(path) ? "image/heic" : "image/jpeg";
  }

  // Library folder mode: files are fetched one by one from Library/ on demand.
  function folderUrl(path) {
    const base = state.folderBase || "Library/";
    const v = state.manifest && state.manifest.version ? `?v=${state.manifest.version}` : "";
    return base + path.split("/").map(encodeURIComponent).join("/") + v;
  }

  async function readBlob(path) {
    if (state.source === "folder") {
      const response = await fetch(folderUrl(path));
      if (!response.ok) throw new Error(`Not found: ${path} (${response.status})`);
      return new Blob([await response.arrayBuffer()], { type: mimeFor(path) });
    }
    const entry = state.zip && state.zip.file(state.prefix + path);
    if (!entry) throw new Error(`Not found in ${LIBRARY_ZIP}: ${path}`);
    const data = await entry.async("arraybuffer");
    return new Blob([data], { type: mimeFor(path) });
  }

  function getRawUrl(path) {
    if (state.source === "folder") return Promise.resolve(folderUrl(path));
    if (!state.raw.has(path)) {
      const promise = readBlob(path)
        .then((blob) => URL.createObjectURL(blob))
        .catch((error) => { state.raw.delete(path); throw error; });
      state.raw.set(path, promise);
    }
    return state.raw.get(path);
  }

  async function getConvertedUrl(path) {
    if (state.converted.has(path)) return state.converted.get(path);
    if (!window.heic2any) throw new Error("HEIC decoder has not loaded");
    const blob = await readBlob(path);
    const converted = await window.heic2any({ blob, toType: "image/jpeg", quality: 0.88 });
    const jpegBlob = Array.isArray(converted) ? converted[0] : converted;
    const url = URL.createObjectURL(jpegBlob);
    state.converted.set(path, url);
    return url;
  }

  function releaseUrls() {
    state.raw.forEach((promise) => promise.then((url) => URL.revokeObjectURL(url), () => {}));
    state.raw.clear();
    state.converted.forEach((url) => URL.revokeObjectURL(url));
    state.converted.clear();
    state.display.clear();
  }

  /* ---------- Image loading ---------- */

  function loadImage(img, path, modified, placeholder, onSettled) {
    const settle = (ok) => { if (onSettled) onSettled(ok); };
    if (!path) {
      img.removeAttribute("src");
      if (placeholder) placeholder.textContent = "Image unavailable";
      settle(false);
      return;
    }
    const current = () => img.dataset.path === path;
    const fail = (message) => {
      if (placeholder) placeholder.textContent = message;
      settle(false);
    };
    img.dataset.path = path;
    img.dataset.modified = String(modified || "");
    img.dataset.loaded = "false";
    img.dataset.fallbackTried = "false";

    img.onload = () => {
      img.dataset.loaded = "true";
      if (current()) state.display.set(path, img.src);
      if (placeholder) placeholder.textContent = "";
      settle(true);
    };
    img.onerror = () => {
      if (!current()) return;
      if (img.dataset.fallbackTried === "true" || !/\.heic$/i.test(path)) {
        fail("Preview unavailable");
        return;
      }
      // This browser cannot display HEIC natively: convert it to JPEG.
      img.dataset.fallbackTried = "true";
      getConvertedUrl(path)
        .then((url) => { if (current()) img.src = url; })
        .catch((error) => {
          console.warn("Could not decode HEIC image:", path, error);
          fail("HEIC preview unavailable");
        });
    };

    const known = state.display.get(path);
    if (known) { img.src = known; return; }
    getRawUrl(path)
      .then((url) => { if (current()) img.src = url; })
      .catch((error) => {
        console.warn("Could not read image from ZIP:", path, error);
        fail("Image missing");
      });
  }

  function observeLazyImages(root) {
    const images = root.querySelectorAll("img[data-lazy='true']");
    if (!("IntersectionObserver" in window)) {
      images.forEach((img) => loadImage(img, img.dataset.path, img.dataset.modified));
      return;
    }
    if (!state.imageObserver) {
      state.imageObserver = new IntersectionObserver((entries, observer) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const img = entry.target;
          observer.unobserve(img);
          loadImage(img, img.dataset.path, Number(img.dataset.modified) || undefined);
        });
      }, { rootMargin: "180px" });
    }
    images.forEach((img) => state.imageObserver.observe(img));
  }

  /* ---------- Catalogue ---------- */

  function makeToothCard(tooth) {
    const button = document.createElement("button");
    button.type = "button";
    const off = tooth.status === "marked_sold" || tooth.status === "reserved";
    const offWord = tooth.status === "reserved" ? "Reserved" : "Sold out";
    button.className = `tooth-card${off ? " is-sold" : ""}`;
    button.setAttribute("aria-label", `Inspect ${tooth.name}${off ? ", " + offWord.toLowerCase() : ""}`);
    if (off) {
      const marker = document.createElement("span");
      marker.className = "sold-mark";
      marker.textContent = offWord;
      button.append(marker);
    }
    const imageWrap = document.createElement("span");
    imageWrap.className = "tooth-image-wrap";
    const img = document.createElement("img");
    img.alt = `${tooth.name} tooth thumbnail`;
    img.dataset.lazy = "true";
    img.dataset.path = tooth.thumbnail || "";
    img.dataset.modified = String(tooth.modified || "");
    imageWrap.append(img);
    const footer = document.createElement("span");
    footer.className = "tooth-card-footer";
    const name = document.createElement("span");
    name.className = "tooth-name";
    name.textContent = tooth.name;
    const sub = document.createElement("span");
    sub.className = "tooth-price" + (tooth.status === "available" ? "" : " is-muted");
    sub.textContent = priceLabel(tooth);
    footer.append(name, sub);
    button.append(imageWrap, footer);
    button.addEventListener("click", () => openStage(tooth));
    return button;
  }

  /* ---------- Standard stock, special categories and Your list ---------- */
  const TYPES = ["i", "c", "p", "m"];
  const FDI_NUMBERS = {
    i: [12, 11, 21, 22, 42, 41, 31, 32],
    c: [13, 23, 43, 33],
    p: [15, 14, 24, 25, 45, 44, 34, 35],
    m: [18, 17, 16, 26, 27, 28, 48, 47, 46, 36, 37, 38]
  };
  const QUADRANT = { 1: "Upper right", 2: "Upper left", 3: "Lower left", 4: "Lower right" };
  const IN_DEMAND = new Set([11, 12, 21, 22, 14, 15, 24, 25, 34, 35, 44, 45, 16, 26, 36, 46]);
  const CATEGORIES = [
    { id: "class1", title: "Decay in chewing pits", term: "Class I caries", blurb: "Decay only in the pits and grooves on top of a back tooth. The sides between teeth are untouched.", types: ["p", "m"] },
    { id: "class2", title: "Decay between back teeth", term: "Class II caries", blurb: "Decay on the side surface of a back tooth, where it touches its neighbor.", types: ["p", "m"] },
    { id: "class34", title: "Decay between front teeth", term: "Class III and IV caries", blurb: "Decay on the side of a front tooth. Class III keeps the sharp corner. Class IV has lost it.", types: ["i", "c"] },
    { id: "class5", title: "Decay or wear at the gumline", term: "Class V caries, cervical abrasion", blurb: "Soft dark decay, or a hard smooth notch from brushing, near the gum.", types: ["i", "c", "p", "m"] },
    { id: "calculus", title: "Heavy tartar", term: "Calculus", blurb: "Hard yellow-tan buildup above the gum, or dark buildup on the root.", types: ["i", "c", "p", "m"] },
    { id: "dilacerated", title: "Sharply bent root", term: "Dilacerated root", blurb: "The root has an abrupt, sharp bend.", types: ["i", "c", "p", "m"] },
    { id: "extra-root", title: "Extra root", term: "Supernumerary root", blurb: "A third root on a lower molar. Lower molars normally have two.", types: ["m"] },
    { id: "fused-root", title: "Roots joined into one cone", term: "Fused or conical root", blurb: "No split between the roots. They merge into a single cone.", types: ["p", "m"] },
    { id: "carabelli", title: "Extra bump on an upper molar", term: "Cusp of Carabelli", blurb: "A fifth bump on the inner-front side of an upper molar.", types: ["m"] },
    { id: "talon", title: "Extra spur or bump", term: "Talon cusp, dens evaginatus", blurb: "A spur on the inner side of a front tooth, or a small bump on top of a premolar.", types: ["i", "c", "p"] },
    { id: "peg", title: "Small cone-shaped tooth", term: "Peg-shaped tooth, microdont", blurb: "A small pointed crown, usually an upper side front tooth.", types: ["i"] },
    { id: "macrodont", title: "Oversized tooth", term: "Macrodont", blurb: "A tooth much bigger than normal for its type.", types: ["i", "c", "p", "m"] },
    { id: "fusion", title: "Two teeth joined, or one split tooth", term: "Fusion and gemination", blurb: "Fusion usually has 2 roots or canals. Gemination usually has 1 root and a notched crown.", types: ["i", "c", "p", "m"] },
    { id: "concrescence", title: "Two teeth stuck at the roots", term: "Concrescence", blurb: "Two separate teeth joined only by the root covering (cementum).", types: ["p", "m"] },
    { id: "pearl", title: "Small white bump on the root", term: "Enamel pearl", blurb: "A round white nodule where the roots split, or on the root.", types: ["p", "m"] },
    { id: "hypercementosis", title: "Bulb-shaped root tip", term: "Hypercementosis", blurb: "Extra root covering makes the tip look thick and bulb-like.", types: ["i", "c", "p", "m"] },
    { id: "hypoplasia", title: "Pitted or stained enamel", term: "Hypoplasia and fluorosis", blurb: "Pits and grooves, or white-brown mottling on the surface.", types: ["i", "c", "p", "m"] },
    { id: "wear", title: "Worn tooth surfaces", term: "Attrition, abrasion, erosion", blurb: "Flat from tooth contact, a notch from brushing, or smooth cups from acid.", types: ["i", "c", "p", "m"] },
    { id: "restored", title: "Existing filling or crown", term: "Previously restored", blurb: "Silver (amalgam) or tooth-colored filling, or a crown with a post.", types: ["i", "c", "p", "m"] },
    { id: "bgrade", title: "Minor flaws, practice grade", term: "B-grade teeth", blurb: "A small chip, minor crack or slightly curved root. Good for practice.", types: ["i", "c", "p", "m"] }
  ];
  // Carious teeth are the four decay classes. Everything else is "Others".
  const CARIOUS_IDS = ["class1", "class2", "class34", "class5"];
  CATEGORIES.forEach((c) => { c.group = CARIOUS_IDS.includes(c.id) ? "carious" : "others"; });
  const GROUPS = {
    carious: { title: "Carious teeth", desc: "Choose the kind of decay. Each tooth has its own photos from every angle.", add: "Add carious teeth" },
    others: { title: "Other teeth", desc: "Tartar, root shapes, odd forms and more. Each tooth has its own photos from every angle.", add: "Add other teeth" }
  };
  const MOLAR_PATH = "M8 12C8 7 11 4 15 4C18 4 20 6 24 6C28 6 30 4 33 4C37 4 40 7 40 12C40 18 39 23 37.5 27C36.5 30 36 34 35.5 39L34.5 50C34.3 53 32.5 55 30 55C27.5 55 26.3 53.5 26 51L25 40C24.8 38.5 23.2 38.5 23 40L22 51C21.7 53.5 20.5 55 18 55C15.5 55 13.7 53 13.5 50L12.5 39C12 34 11.5 30 10.5 27C9 23 8 18 8 12Z";
  const INCISOR_PATH = "M13 8C13 5 15 4 18 4H30C33 4 35 5 35 8C35 14 34 20 32.5 26C31.5 30 31 36 30 42L29 52C28.7 55 26.5 56 24 56C21.5 56 19.3 55 19 52L18 42C17 36 16.5 30 15.5 26C14 20 13 14 13 8Z";
  const ICON = (name) => `<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;

  function categoryArt(id) {
    const DARK = "#6b4a3a", ACC = "#b5655a", GOLD = "#e4c77b";
    const shape = (d) => `<path d="${d}" fill="#f8f3e6" stroke="#cdb987" stroke-width="1.6" stroke-linejoin="round"/>`;
    const ring = (cx, cy, rx, ry) => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="${ACC}" stroke-width="1.6" stroke-dasharray="3 2.4"/>`;
    const molar = shape(MOLAR_PATH), incisor = shape(INCISOR_PATH);
    const art = {
      class1: () => molar + `<circle cx="22" cy="12" r="3.6" fill="${DARK}"/><circle cx="30" cy="15" r="2.2" fill="${DARK}"/>` + ring(25, 13, 12, 8),
      class2: () => molar + `<ellipse cx="38" cy="20" rx="2.6" ry="5.4" fill="${DARK}"/>` + ring(37, 20, 6, 9),
      class34: () => incisor + `<ellipse cx="33.4" cy="19" rx="2.2" ry="4" fill="${DARK}"/>` + ring(32.5, 19, 6.5, 8),
      class5: () => molar + `<path d="M10 28C16 33 32 33 38 28" stroke="${DARK}" stroke-width="3.2" fill="none" stroke-linecap="round"/>` + ring(24, 30, 17, 6.5),
      calculus: () => molar + `<path d="M9.5 27C15 35 33 35 38.5 27L37.5 35C32 41 16 41 10.5 35Z" fill="#c9a24b"/>` + ring(24, 33, 18, 9),
      dilacerated: () => `<defs><clipPath id="clipDil"><rect x="0" y="0" width="48" height="31"/></clipPath></defs><g clip-path="url(#clipDil)">${incisor}</g>` + shape("M18 30L32 30L31 44C30 47 36 49 44 51L43 55C34 55 24 54 22 45Z") + ring(36, 51, 9, 5),
      "extra-root": () => molar + `<path d="M22 40L26 40L25.6 53C25.4 55 22.6 55 22.4 53Z" fill="${GOLD}" stroke="#cdb987" stroke-width="1.2"/>` + ring(24, 48, 4.8, 8),
      "fused-root": () => molar + `<path d="M21 38H27V53H21Z" fill="#f8f3e6"/><path d="M14 33C18 40 22 47 24 54C26 47 30 40 34 33Z" fill="${GOLD}" opacity=".85"/>` + ring(24, 44, 9, 11),
      carabelli: () => molar + `<circle cx="12.5" cy="12" r="4.2" fill="${GOLD}" stroke="#cdb987" stroke-width="1.2"/>` + ring(12.5, 12, 7, 7),
      talon: () => incisor + `<path d="M13.5 16C8 18 8 27 14 29Z" fill="${GOLD}" stroke="#cdb987" stroke-width="1.2"/>` + ring(10.5, 22, 6, 9),
      peg: () => `<path d="M10 8V52M38 8V52" stroke="#d8d2c2" stroke-width="1.5"/>` + shape("M24 14C28 18 29 28 28 36C27.5 40 26.5 46 25.5 52C25 54 23 54 22.5 52C21.5 46 20.5 40 20 36C19 28 20 18 24 14Z") + ring(24, 28, 8, 15),
      macrodont: () => `<g transform="translate(0 26) scale(.36)">${molar}</g><g transform="translate(16.5 3) scale(.66)">${molar}</g>` + ring(32, 29, 17, 27),
      fusion: () => `<g transform="translate(-6 0)">${incisor}</g><g transform="translate(6 0)">${incisor}</g>` + ring(24, 20, 7, 17),
      concrescence: () => `<g transform="translate(0 8) scale(.62)">${molar}</g><g transform="translate(18 8) scale(.62)">${molar}</g><ellipse cx="24" cy="44" rx="4" ry="6" fill="${GOLD}"/>` + ring(24, 44, 7, 9),
      pearl: () => molar + `<circle cx="24" cy="38" r="3.4" fill="#fff8dc" stroke="#cdb987" stroke-width="1.2"/>` + ring(24, 38, 6.5, 6.5),
      hypercementosis: () => incisor + `<ellipse cx="24" cy="51" rx="8" ry="6" fill="${GOLD}" stroke="#cdb987" stroke-width="1.2"/>` + ring(24, 51, 11, 8),
      hypoplasia: () => molar + `<g fill="${DARK}"><circle cx="16" cy="12" r="1.6"/><circle cx="24" cy="15" r="1.6"/><circle cx="31" cy="11" r="1.6"/></g><path d="M12 20H36" stroke="${DARK}" stroke-width="1.4" stroke-dasharray="2 2"/><circle cx="30" cy="24" r="3" fill="#fff"/><circle cx="19" cy="25" r="2.2" fill="#c9a06b" opacity=".7"/>` + ring(24, 18, 14, 10),
      wear: () => `<defs><clipPath id="clipWear"><rect x="0" y="9" width="48" height="52"/></clipPath></defs><g clip-path="url(#clipWear)">${molar}</g><path d="M8.5 9H39.5" stroke="#cdb987" stroke-width="1.6"/><path d="M9 27L14 29L9.5 31Z" fill="${DARK}"/>` + ring(24, 9, 15, 3.5),
      restored: () => molar + `<rect x="16" y="8" width="16" height="10" rx="3" fill="#b9bdc2" stroke="#8f959b" stroke-width="1.2"/>` + ring(24, 13, 12, 8),
      bgrade: () => molar + `<path d="M33 4C37 4 40 7 40 12L35 9Z" fill="#e8e5de"/><path d="M20 6L24 14L21 20" stroke="${DARK}" stroke-width="1.5" fill="none" stroke-linejoin="round"/>` + ring(36, 8, 6, 6)
    };
    const body = art[id] ? art[id]() : molar;
    return `<svg viewBox="0 -4 48 62" width="56" height="68" aria-hidden="true" focusable="false">${body}</svg>`;
  }

  const typeOf = (n) => TYPES.find((t) => FDI_NUMBERS[t].includes(n));
  const stdItem = (n) => (state.stdMap && state.stdMap.get(n)) || { count: 0, price: null };
  const typeStock = (t) => FDI_NUMBERS[t].reduce((s, n) => s + stdItem(n).count, 0);
  const sumQty = (list) => list.reduce((s, l) => s + l.qty, 0);

  let cart = [];
  try { cart = JSON.parse(localStorage.getItem("rectooth-list") || "[]"); } catch (_) { cart = []; }
  if (!Array.isArray(cart)) cart = [];
  let lastRemoved = null, undoTimer = 0, addedTimer = 0;

  const stdInCart = (n) => sumQty(cart.filter((l) => l.kind === "std" && l.number === n));
  const freeNumber = (n) => stdItem(n).count - stdInCart(n);
  const freeType = (t) => typeStock(t) - sumQty(cart.filter((l) => l.type === t && (l.kind === "std" || l.kind === "random")));

  function randomPrice(t) {
    let sum = 0, count = 0;
    for (const n of FDI_NUMBERS[t]) {
      const it = stdItem(n);
      if (it.count > 0 && it.price != null) { sum += it.price * it.count; count += it.count; }
    }
    return count ? Math.round(sum / count) : null;
  }
  function unitPrice(l) {
    if (l.kind === "std") return stdItem(l.number).price;
    if (l.kind === "random") return randomPrice(l.type);
    const t = (state.manifest.teeth || []).find((x) => x.name === l.name);
    return t && t.price != null ? t.price : null;
  }
  function lineLabel(l) {
    const info = TYPE_INFO[l.type];
    if (l.kind === "std") return `${info.label}, FDI ${l.number}`;
    if (l.kind === "random") return `${info.label}, random numbers`;
    return `${l.name}, ${l.categoryTitle || "Special case"} (${info.label})`;
  }
  function listTotals(items) {
    let sum = 0, unknown = 0, estimated = false;
    for (const l of items) {
      const p = unitPrice(l);
      if (p == null) unknown += l.qty; else sum += p * l.qty;
      if (l.kind === "random") estimated = true;
    }
    return { sum, unknown, estimated };
  }
  function totalText(items) {
    const t = listTotals(items);
    let s = `${t.estimated ? "Estimated total" : "Total"}: ${formatPeso(t.sum)}`;
    if (t.unknown) s += ` plus ${t.unknown} with price to be confirmed`;
    return s;
  }

  function saveCart() {
    try { localStorage.setItem("rectooth-list", JSON.stringify(cart)); } catch (_) { /* private mode */ }
    const n = sumQty(cart);
    $("listCount").textContent = String(n);
    $("listBtn").classList.toggle("has-items", n > 0);
    updateChart();
  }

  function pruneCart() {
    const next = [];
    for (const l of cart) {
      if (l.kind === "special") { if ((state.manifest.teeth || []).some((t) => t.name === l.name && t.status === "available")) next.push(l); }
      else if (l.kind === "std") { const q = Math.min(l.qty, stdItem(l.number).count); if (q > 0) next.push({ ...l, qty: q }); }
    }
    for (const l of cart) {
      if (l.kind !== "random") continue;
      const used = sumQty(next.filter((x) => x.type === l.type && (x.kind === "std" || x.kind === "random")));
      const q = Math.min(l.qty, typeStock(l.type) - used);
      if (q > 0) next.push({ ...l, qty: q });
    }
    cart = next;
    saveCart();
  }

  function noteAdded(text) {
    $("addedText").textContent = text;
    $("addedOther").textContent = state.mode === "std" ? GROUPS.carious.add : "Add standard teeth";
    $("addedNote").classList.remove("hidden");
    clearTimeout(addedTimer);
    addedTimer = setTimeout(() => $("addedNote").classList.add("hidden"), 7000);
  }
  function addStd(number, qty) {
    const q = Math.min(qty, freeNumber(number));
    if (q <= 0) return showToast("No more of that number in stock.");
    const key = `std-${number}`, line = cart.find((l) => l.key === key);
    if (line) line.qty += q; else cart.push({ key, kind: "std", number, type: typeOf(number), qty: q });
    saveCart();
    noteAdded(`Added ${q} x FDI ${number} to your list.`);
  }
  function addRandom(type, qty, quiet) {
    const q = Math.min(qty, freeType(type));
    if (q <= 0) return false;
    const key = `rand-${type}`, line = cart.find((l) => l.key === key);
    if (line) line.qty += q; else cart.push({ key, kind: "random", type, qty: q });
    saveCart();
    if (!quiet) noteAdded(`Added ${q} x ${TYPE_INFO[type].label} (random) to your list.`);
    return true;
  }
  function addSpecial(tooth) {
    const key = `sp-${tooth.name}`;
    if (cart.some((l) => l.key === key)) return showToast("That tooth is already in your list.");
    cart.push({ key, kind: "special", name: tooth.name, type: tooth.typeLetter, category: tooth.category, categoryTitle: (CATEGORIES.find((c) => c.id === tooth.category) || {}).title || tooth.categoryTitle, qty: 1 });
    saveCart();
    noteAdded(`Added ${tooth.name} to your list.`);
  }

  /* views */
  const stdView = $("stdView"), spView = $("spView");
  function showView(name) {
    homeView.classList.toggle("hidden", name !== "home");
    stdView.classList.toggle("hidden", name !== "std");
    spView.classList.toggle("hidden", name !== "special");
    catalogView.classList.toggle("hidden", name !== "category");
    stage.classList.add("hidden");
    $("modeBar").classList.toggle("hidden", name === "home");
    $("modeStd").classList.toggle("on", name === "std");
    const inGroup = name === "special" || name === "category";
    $("modeCar").classList.toggle("on", inGroup && state.group === "carious");
    $("modeOth").classList.toggle("on", inGroup && state.group === "others");
    state.activeType = name === "category" ? state.cat : null;
    updateAddBar();
    window.scrollTo(0, 0);
    updateChart();
    if (chart.open) positionChart();
  }
  function showHome() { state.mode = "home"; showView("home"); }
  function showStandard() { state.mode = "std"; state.stdType = null; state.stdSel = null; state.bulk = false; renderStandard(); showView("std"); }
  function showGroup(group) { state.mode = "special"; state.group = group; state.cat = null; renderCategories(); showView("special"); }

  function renderHome() {
    const teeth = state.manifest.teeth || [];
    const stdAll = TYPES.reduce((s, t) => s + typeStock(t), 0);
    const groupAvail = (g) => teeth.filter((t) => t.status === "available" && CATEGORIES.some((c) => c.id === t.category && c.group === g)).length;
    const carAvail = groupAvail("carious"), othAvail = groupAvail("others");
    $("totalCount").textContent = `${stdAll + carAvail + othAvail} available`;
    $("stdStock").textContent = `${stdAll} in stock`;
    $("carStock").textContent = `${carAvail} in stock`;
    $("othStock").textContent = `${othAvail} in stock`;
    document.querySelectorAll(".type-card").forEach((card) => {
      const n = typeStock(card.dataset.type);
      card.querySelector(".type-count").textContent = n > 0 ? `${n} in stock` : "Out of stock";
    });
  }

  /* standard teeth */
  state.bulkQty = { i: 0, c: 0, p: 0, m: 0 };
  function renderStandard() {
    const t = state.stdType, bulk = !!state.bulk;
    $("typeGrid").classList.toggle("hidden", !!t || bulk);
    $("stdNumbers").classList.toggle("hidden", !t || bulk);
    $("bulkView").classList.toggle("hidden", !bulk);
    $("bulkBtn").classList.toggle("hidden", bulk);
    $("stdBack").classList.toggle("hidden", !t && !bulk);
    $("stdTitle").textContent = bulk ? "Bulk order" : t ? TYPE_INFO[t].plural : "Choose a tooth type";
    $("stdSub").textContent = bulk ? "Set how many of each type. We pick the numbers from what is in stock."
      : t ? "Pick an FDI number, or choose Random." : "Standard teeth are clean everyday practice teeth with no photos.";
    $("stdTotal").textContent = `${TYPES.reduce((s, x) => s + typeStock(x), 0)} in stock`;
    if (bulk) renderBulk(); else if (t) renderNumbers();
    renderHome();
    updateAddBar();
  }

  function numTile(n) {
    const type = state.stdType, random = n === "random";
    const free = random ? freeType(type) : freeNumber(n);
    const b = document.createElement("button");
    b.type = "button";
    b.className = "num-tile" + (random ? " random" : "") + (state.stdSel === n ? " selected" : "") + (free <= 0 ? " out" : free <= 3 ? " low" : "");
    b.disabled = free <= 0;
    b.setAttribute("aria-pressed", String(state.stdSel === n));
    const title = document.createElement("strong");
    title.textContent = random ? "Random" : String(n);
    const sub = document.createElement("small");
    sub.textContent = random ? "Any number" : QUADRANT[Math.floor(n / 10)];
    const stock = document.createElement("span");
    stock.className = "stock";
    stock.textContent = free <= 0 ? "Out of stock" : free <= 3 ? `Only ${free} left` : `${free} in stock`;
    b.append(title, sub, stock);
    if (!random && IN_DEMAND.has(n)) { const tag = document.createElement("em"); tag.textContent = "In demand"; b.append(tag); }
    if (state.stdSel === n) b.insertAdjacentHTML("beforeend", ICON("check").replace('class="icon"', 'class="icon check"'));
    b.addEventListener("click", () => { state.stdSel = n; state.stdQty = 1; renderNumbers(); updateAddBar(); });
    return b;
  }
  function renderNumbers() {
    const grid = $("numGrid");
    grid.replaceChildren(numTile("random"), ...FDI_NUMBERS[state.stdType].map(numTile));
  }

  function updateAddBar() {
    updateChart();
    const show = state.mode === "std" && !!state.stdType && !state.bulk;
    $("addBar").classList.toggle("hidden", !show);
    document.body.classList.toggle("has-addbar", show);
    if (!show) return;
    const sel = state.stdSel, type = state.stdType;
    const free = sel == null ? 0 : sel === "random" ? freeType(type) : freeNumber(sel);
    state.stdQty = Math.max(1, Math.min(state.stdQty || 1, Math.max(free, 1)));
    $("addLabel").textContent = sel == null ? "Pick a number or Random" : sel === "random" ? `${TYPE_INFO[type].label}, random number` : `${TYPE_INFO[type].label}, FDI ${sel}`;
    $("qVal").textContent = sel == null ? "0" : String(state.stdQty);
    $("qMinus").disabled = sel == null || state.stdQty <= 1;
    $("qPlus").disabled = sel == null || state.stdQty >= free;
    const price = sel == null ? null : sel === "random" ? randomPrice(type) : stdItem(sel).price;
    $("addBtn").disabled = sel == null || free <= 0;
    $("addBtn").textContent = price == null ? "Add to list" : `Add to list, ${sel === "random" ? "about " : ""}${formatPeso(price * state.stdQty)}`;
  }
  $("qMinus").addEventListener("click", () => { state.stdQty = Math.max(1, (state.stdQty || 1) - 1); updateAddBar(); });
  $("qPlus").addEventListener("click", () => { state.stdQty = (state.stdQty || 1) + 1; updateAddBar(); });
  $("addBtn").addEventListener("click", () => {
    const sel = state.stdSel;
    if (sel == null) return;
    if (sel === "random") addRandom(state.stdType, state.stdQty); else addStd(sel, state.stdQty);
    state.stdQty = 1;
    renderNumbers();
    updateAddBar();
  });

  /* bulk */
  function renderBulk() {
    const presets = [10, 25, 50, 0].map((n) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "chip"; b.dataset.n = String(n);
      b.textContent = n ? `${n} mixed` : "Clear";
      return b;
    });
    $("bulkPresets").replaceChildren(...presets);
    $("bulkRows").replaceChildren(...TYPES.map((t) => {
      const free = freeType(t), q = state.bulkQty[t];
      const row = document.createElement("div");
      row.className = "bulk-row";
      row.innerHTML = `<div><strong>${TYPE_INFO[t].plural}</strong><small>${free > 0 ? `${free} available` : "Out of stock"}</small></div>
        <div class="stepper"><button type="button" data-t="${t}" data-d="-1" aria-label="Fewer" ${q <= 0 ? "disabled" : ""}>${ICON("minus_")}</button><span>${q}</span><button type="button" data-t="${t}" data-d="1" aria-label="More" ${q >= free ? "disabled" : ""}>${ICON("plus_")}</button></div>`;
      return row;
    }));
    const total = TYPES.reduce((s, t) => s + state.bulkQty[t], 0);
    $("bulkAdd").disabled = total === 0;
    $("bulkAdd").querySelector("span").textContent = total ? `Add ${total} teeth to list` : "Add bulk set to list";
  }
  $("bulkPresets").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-n]");
    if (!b) return;
    let left = Number(b.dataset.n);
    const q = { i: 0, c: 0, p: 0, m: 0 };
    let moved = true;
    while (left > 0 && moved) {
      moved = false;
      for (const t of TYPES) if (left > 0 && q[t] < freeType(t)) { q[t]++; left--; moved = true; }
    }
    state.bulkQty = q;
    renderBulk();
  });
  $("bulkRows").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-t]");
    if (!b) return;
    const t = b.dataset.t;
    state.bulkQty[t] = Math.max(0, Math.min(freeType(t), state.bulkQty[t] + Number(b.dataset.d)));
    renderBulk();
  });
  $("bulkAdd").addEventListener("click", () => {
    let added = 0;
    for (const t of TYPES) if (state.bulkQty[t] > 0 && addRandom(t, state.bulkQty[t], true)) added += state.bulkQty[t];
    state.bulkQty = { i: 0, c: 0, p: 0, m: 0 };
    state.bulk = false; state.stdType = null; state.stdSel = null;
    renderStandard();
    window.scrollTo(0, 0);
    if (added) noteAdded(`Bulk set of ${added} teeth added to your list.`);
  });
  $("bulkBtn").addEventListener("click", () => { state.bulk = true; renderStandard(); window.scrollTo(0, 0); });
  $("stdBack").addEventListener("click", () => {
    if (state.bulk) state.bulk = false; else { state.stdType = null; state.stdSel = null; }
    renderStandard();
  });
  $("typeGrid").addEventListener("click", (event) => {
    const card = event.target.closest(".type-card");
    if (!card || !state.manifest) return;
    state.stdType = card.dataset.type; state.stdSel = null; state.stdQty = 1;
    renderStandard();
    window.scrollTo(0, 0);
  });

  /* special cases */
  const catOf = (t) => t.category;
  function renderCategories() {
    const teeth = state.manifest.teeth || [];
    const g = GROUPS[state.group] || GROUPS.carious;
    $("spTitle").textContent = g.title;
    $("spDesc").textContent = g.desc;
    $("catGrid").replaceChildren(...CATEGORIES.filter((c) => c.group === (state.group || "carious")).map((c) => {
      const n = teeth.filter((t) => catOf(t) === c.id && t.status === "available").length;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "cat-card" + (n ? "" : " out");
      b.innerHTML = categoryArt(c.id);
      const title = document.createElement("strong"); title.textContent = c.title;
      const blurb = document.createElement("span"); blurb.textContent = `${c.term}. ${c.blurb}`;
      const stock = document.createElement("span"); stock.className = "cat-stock"; stock.textContent = n ? `${n} in stock` : "None in stock now";
      b.append(title, blurb, stock);
      b.addEventListener("click", () => openCategory(c.id));
      return b;
    }));
  }

  function openCategory(id, only = "all") {
    const cat = CATEGORIES.find((c) => c.id === id);
    if (!cat) return;
    state.mode = "special"; state.group = cat.group; state.cat = id; state.catType = only;
    const all = (state.manifest.teeth || []).filter((t) => catOf(t) === id);
    const letters = TYPES.filter((t) => cat.types.includes(t) || all.some((x) => x.typeLetter === t));
    const chips = ["all", ...letters].map((letter) => {
      const pool = letter === "all" ? all : all.filter((t) => t.typeLetter === letter);
      const n = pool.filter((t) => t.status === "available").length;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip" + (only === letter ? " on" : "");
      b.textContent = `${letter === "all" ? "All" : TYPE_INFO[letter].plural} (${n})`;
      b.addEventListener("click", () => openCategory(id, letter));
      return b;
    });
    $("catChips").replaceChildren(...chips);
    const filtered = only === "all" ? all : all.filter((t) => t.typeLetter === only);
    const main = filtered.filter((t) => t.status === "available" || t.status === "marked_sold" || t.status === "reserved").sort((a, b) => a.number - b.number);
    const sold = filtered.filter((t) => t.status === "sold_copy").sort((a, b) => a.number - b.number || (a.romanIndex || 0) - (b.romanIndex || 0));
    $("catalogTitle").textContent = cat.title;
    $("catalogSubtitle").textContent = `${cat.term}. ${main.filter((t) => t.status === "available").length} available specimens`;
    $("catalogTotal").textContent = `${main.length} ${main.length === 1 ? "piece" : "pieces"}`;
    $("toothGrid").replaceChildren(...main.map(makeToothCard));
    $("emptyState").classList.toggle("hidden", main.length !== 0);
    $("soldSection").classList.toggle("hidden", sold.length === 0);
    $("soldToggleLabel").textContent = `Sold out versions (${sold.length})`;
    $("soldToggle").setAttribute("aria-expanded", "false");
    $("soldGrid").classList.add("hidden");
    $("soldGrid").replaceChildren(...sold.map(makeToothCard));
    showView("category");
    observeLazyImages(catalogView);
  }

  function refreshViews() {
    renderHome();
    if (state.mode === "std") renderStandard();
    else if (state.mode === "special") { if (state.cat) openCategory(state.cat, state.catType); else renderCategories(); }
    saveCart();
  }

  /* Your list */
  function renderList() {
    const box = $("listLines");
    box.replaceChildren();
    if (!cart.length) {
      const p = document.createElement("p");
      p.className = "list-empty";
      p.textContent = "Your list is empty. Add standard teeth or a special case to begin.";
      box.append(p);
    }
    for (const l of cart) {
      const row = document.createElement("div");
      row.className = "list-line";
      row.dataset.key = l.key;
      const info = document.createElement("div");
      info.className = "info";
      const name = document.createElement("strong"); name.textContent = lineLabel(l);
      const sub = document.createElement("small");
      const p = unitPrice(l);
      sub.textContent = p == null ? "Price to be confirmed" : `${l.kind === "random" ? "About " : ""}${formatPeso(p)}${l.kind === "special" ? "" : " each"}`;
      info.append(name, sub);
      row.append(info);
      if (l.kind !== "special") {
        const st = document.createElement("div");
        st.className = "stepper";
        st.innerHTML = `<button type="button" data-act="dec" aria-label="Fewer">${ICON("minus_")}</button><span>${l.qty}</span><button type="button" data-act="inc" aria-label="More">${ICON("plus_")}</button>`;
        st.querySelector('[data-act="inc"]').disabled = (l.kind === "std" ? freeNumber(l.number) : freeType(l.type)) <= 0;
        row.append(st);
      }
      const rm = document.createElement("button");
      rm.type = "button"; rm.className = "rm"; rm.dataset.act = "rm"; rm.textContent = "Remove";
      row.append(rm);
      box.append(row);
    }
    $("listChart").innerHTML = cart.length ? chartSVG(chartContext(true), "lc") : "";
    $("listTotal").textContent = cart.length ? totalText(cart) : "";
    $("listOrder").disabled = !cart.length;
    $("listClear").classList.toggle("hidden", !cart.length);
  }
  function openList() { closeChart(); renderList(); $("listModal").classList.remove("hidden"); $("listPanel").scrollTop = 0; }
  function closeList() { $("listModal").classList.add("hidden"); }
  function removeLine(i) {
    lastRemoved = { line: cart[i], index: i };
    cart.splice(i, 1);
    $("undoText").textContent = `Removed ${lineLabel(lastRemoved.line)}.`;
    $("undoRow").classList.remove("hidden");
    clearTimeout(undoTimer);
    undoTimer = setTimeout(() => $("undoRow").classList.add("hidden"), 8000);
    saveCart();
    renderList();
  }
  $("listLines").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const i = cart.findIndex((l) => l.key === btn.closest(".list-line").dataset.key);
    if (i < 0) return;
    const l = cart[i], act = btn.dataset.act;
    if (act === "inc") { if ((l.kind === "std" ? freeNumber(l.number) : freeType(l.type)) > 0) l.qty++; }
    else if (act === "dec") { if (l.qty > 1) l.qty--; else return removeLine(i); }
    else return removeLine(i);
    saveCart();
    renderList();
  });
  $("undoBtn").addEventListener("click", () => {
    if (!lastRemoved) return;
    cart.splice(Math.min(lastRemoved.index, cart.length), 0, lastRemoved.line);
    lastRemoved = null;
    $("undoRow").classList.add("hidden");
    saveCart();
    renderList();
  });
  $("listBtn").addEventListener("click", openList);
  $("listClose").addEventListener("click", closeList);
  $("listBackdrop").addEventListener("click", closeList);
  $("listClear").addEventListener("click", () => { cart = []; saveCart(); renderList(); });
  $("listAddStd").addEventListener("click", () => { closeList(); showStandard(); });
  $("listAddCar").addEventListener("click", () => { closeList(); showGroup("carious"); });
  $("listAddOth").addEventListener("click", () => { closeList(); showGroup("others"); });
  $("listOrder").addEventListener("click", () => { closeList(); openPreorder(); });
  $("chooseStd").addEventListener("click", showStandard);
  $("chooseCar").addEventListener("click", () => showGroup("carious"));
  $("chooseOth").addEventListener("click", () => showGroup("others"));
  $("modeStd").addEventListener("click", showStandard);
  $("modeCar").addEventListener("click", () => showGroup("carious"));
  $("modeOth").addEventListener("click", () => showGroup("others"));
  $("addedOther").addEventListener("click", () => { $("addedNote").classList.add("hidden"); if (state.mode === "std") showGroup("carious"); else showStandard(); });
  $("addedView").addEventListener("click", () => { $("addedNote").classList.add("hidden"); openList(); });

  /* ---------- Tooth number chart (FDI) ---------- */
  const TOOTH_NAMES = ["", "Central incisor", "Lateral incisor", "Canine", "First premolar", "Second premolar", "First molar", "Second molar", "Third molar (wisdom tooth)"];
  const UPPER_ROW = [18, 17, 16, 15, 14, 13, 12, 11, 21, 22, 23, 24, 25, 26, 27, 28];
  const LOWER_ROW = [48, 47, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36, 37, 38];
  const TOOTH_DESC = ["", "Central incisor", "Lateral incisor", "Canine (eye tooth)", "First premolar", "Second premolar", "First molar (6-yr)", "Second molar (12-yr)", "Third molar (wisdom)"];
  // The four lists beside the picture, in the order the patient's mouth is drawn (viewer's left first).
  const QUAD_LISTS = [
    ["ur", "Upper right", [18, 17, 16, 15, 14, 13, 12, 11]],
    ["ul", "Upper left", [21, 22, 23, 24, 25, 26, 27, 28]],
    ["lr", "Lower right", [41, 42, 43, 44, 45, 46, 47, 48]],
    ["ll", "Lower left", [38, 37, 36, 35, 34, 33, 32, 31]]
  ];
  const TOOTH_SIZE = {          // [along the arch, across the arch]
    upper: { i: [19, 27], c: [20, 29], p: [20, 25], m: [28, 26] },
    lower: { i: [15, 24], c: [17, 27], p: [18, 24], m: [24, 25] }
  };
  const CHART_W = 440, CHART_H = 390;
  const MOUTH = { cx: 220, upper: { cy: 164, rx: 144, ry: 92 }, lower: { cy: 246, rx: 124, ry: 84 } };
  /* chart layout begin */
  const chartLayout = (() => {
    const teeth = [], arches = {}, cx = MOUTH.cx, gap = 1.6;
    for (const [row, key] of [[UPPER_ROW, "upper"], [LOWER_ROW, "lower"]]) {
      const upper = key === "upper", { cy, rx, ry } = MOUTH[key], sizes = TOOTH_SIZE[key], pts = [];
      let len = 0, prev = null;
      for (let k = 0; k <= 600; k++) {
        const t = Math.PI - (Math.PI * k) / 600;
        const x = cx + rx * Math.cos(t), y = upper ? cy - ry * Math.sin(t) : cy + ry * Math.sin(t);
        if (prev) len += Math.hypot(x - prev.x, y - prev.y);
        pts.push({ x, y, s: len, t });
        prev = { x, y };
      }
      const raw = row.map((n) => sizes[typeOf(n)][0]);
      const fit = Math.min(1, (len - gap * (row.length - 1)) / raw.reduce((a, b) => a + b, 0));   // shrink only if a row would not fit
      const widths = raw.map((w) => w * fit);
      let s = (len - widths.reduce((a, b) => a + b, 0) - gap * (row.length - 1)) / 2;
      row.forEach((n, i) => {
        const mid = s + widths[i] / 2;
        s += widths[i] + gap;
        let k = pts.findIndex((p) => p.s >= mid);
        if (k < 1) k = 1;
        const a = pts[k - 1], b = pts[k], f = (mid - a.s) / ((b.s - a.s) || 1);
        const tt = a.t + (b.t - a.t) * f;
        const ox = Math.cos(tt) / rx, oy = (upper ? -Math.sin(tt) : Math.sin(tt)) / ry, ol = Math.hypot(ox, oy) || 1;
        const type = typeOf(n);
        teeth.push({ n, type, upper, x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f,
                     ang: Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI, ox: ox / ol, oy: oy / ol, w: widths[i], h: sizes[type][1] });
      });
      arches[key] = pts;
    }
    return { teeth, arches };
  })();
  /* chart layout end */

  const chart = { open: false, full: false };
  const toothLabel = (n) => `${TOOTH_NAMES[n % 10]}, ${QUADRANT[Math.floor(n / 10)].toLowerCase()}`;

  // What the chart should emphasise, based on where the visitor is.
  function chartContext(forList) {
    const ctx = { hot: new Set(), warm: new Set(), qty: new Map(), types: { i: 0, c: 0, p: 0, m: 0 }, note: "" };
    const typeNumbers = (letters) => letters.flatMap((t) => FDI_NUMBERS[t]);
    for (const l of cart) {
      if (l.kind === "std") ctx.qty.set(l.number, (ctx.qty.get(l.number) || 0) + l.qty);
      ctx.types[l.type] += l.qty;
    }
    if (forList) {
      for (const l of cart) { if (l.kind === "std") ctx.hot.add(l.number); else typeNumbers([l.type]).forEach((n) => ctx.warm.add(n)); }
      for (const n of ctx.hot) ctx.warm.delete(n);
      return ctx;
    }
    let types = [], number = null;
    if (state.mode === "std" && state.stdType) { types = [state.stdType]; if (typeof state.stdSel === "number") number = state.stdSel; }
    else if (state.mode === "special" && state.cat) {
      const cat = CATEGORIES.find((c) => c.id === state.cat);
      types = state.catType && state.catType !== "all" ? [state.catType] : (cat ? cat.types : []);
    }
    if (!stage.classList.contains("hidden") && state.staged) types = [state.staged.typeLetter];
    typeNumbers(types).forEach((n) => ctx.warm.add(n));
    if (number != null) { ctx.hot.add(number); ctx.warm.delete(number); }
    if (number != null) ctx.note = `FDI ${number}: ${toothLabel(number)}.`;
    else if (types.length) ctx.note = `Highlighted: ${types.map((t) => TYPE_INFO[t].plural.toLowerCase()).join(", ")}.`;
    else ctx.note = "Each tooth has a two-digit FDI number. Tap the arrows below to see how it works.";
    return ctx;
  }

  // One tooth outline, drawn with the biting edge towards +y.
  function toothPath(type, w, h) {
    const hh = h / 2, n = (v) => v.toFixed(1);
    const P = (cmd, ...c) => cmd + c.map(n).join(" ") + " ";
    if (type === "i") return P("M", -.38 * w, -hh) + P("Q", 0, -hh - .10 * h, .38 * w, -hh) + P("C", .50 * w, -.15 * h, .52 * w, .20 * h, .47 * w, hh - .07 * h) +
      P("Q", .44 * w, hh, .32 * w, hh) + P("L", -.32 * w, hh) + P("Q", -.44 * w, hh, -.47 * w, hh - .07 * h) + P("C", -.52 * w, .20 * h, -.50 * w, -.15 * h, -.38 * w, -hh) + "Z";
    if (type === "c") return P("M", -.36 * w, -hh) + P("Q", 0, -hh - .09 * h, .36 * w, -hh) + P("C", .54 * w, -.10 * h, .52 * w, .22 * h, .08 * w, hh) +
      P("Q", 0, hh + .05 * h, -.08 * w, hh) + P("C", -.52 * w, .22 * h, -.54 * w, -.10 * h, -.36 * w, -hh) + "Z";
    if (type === "p") return P("M", -.38 * w, -hh) + P("Q", 0, -hh - .08 * h, .38 * w, -hh) + P("C", .52 * w, -.10 * h, .54 * w, .20 * h, .44 * w, hh - .10 * h) +
      P("Q", .38 * w, hh, .22 * w, hh) + P("Q", .08 * w, hh, 0, hh - .05 * h) + P("Q", -.08 * w, hh, -.22 * w, hh) + P("Q", -.38 * w, hh, -.44 * w, hh - .10 * h) +
      P("C", -.54 * w, .20 * h, -.52 * w, -.10 * h, -.38 * w, -hh) + "Z";
    return P("M", -.40 * w, -hh) + P("Q", 0, -hh - .06 * h, .40 * w, -hh) + P("C", .52 * w, -.20 * h, .54 * w, .15 * h, .48 * w, hh - .12 * h) +
      P("Q", .42 * w, hh, .26 * w, hh) + P("Q", .12 * w, hh, 0, hh - .04 * h) + P("Q", -.12 * w, hh, -.26 * w, hh) + P("Q", -.42 * w, hh, -.48 * w, hh - .12 * h) +
      P("C", -.54 * w, .15 * h, -.52 * w, -.20 * h, -.40 * w, -hh) + "Z";
  }

  // The open-mouth picture. uid keeps gradient and clip ids unique when two charts are on the page.
  function chartSVG(ctx, uid = "mc") {
    const focus = ctx.hot.size + ctx.warm.size > 0;
    const arch = (key, grow) => chartLayout.arches[key].filter((_, i) => i % 12 === 0 || i === 600)
      .map((q, i) => {
        const m = MOUTH[key], dx = q.x - MOUTH.cx, dy = q.y - m.cy, d = Math.hypot(dx / m.rx, dy / m.ry) || 1;
        return `${i ? "L" : "M"}${(q.x + (dx / m.rx) * grow / d).toFixed(1)} ${(q.y + (dy / m.ry) * grow / d).toFixed(1)}`;
      }).join(" ");
    const opening = "M44 195 C44 104 104 42 190 42 C206 42 212 48 220 48 C228 48 234 42 250 42 C336 42 396 104 396 195 C396 286 330 350 220 350 C110 350 44 286 44 195 Z";
    let g = `<defs>
      <linearGradient id="${uid}-lip" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e6b0a5"/><stop offset=".55" stop-color="#cf8478"/><stop offset="1" stop-color="#b86a5e"/></linearGradient>
      <radialGradient id="${uid}-throat" cx=".5" cy=".52" r=".62"><stop offset="0" stop-color="#5a2724"/><stop offset=".6" stop-color="#7d3832"/><stop offset="1" stop-color="#99483f"/></radialGradient>
      <linearGradient id="${uid}-tongue" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#dc8f83"/><stop offset="1" stop-color="#b9675b"/></linearGradient>
      <linearGradient id="${uid}-tooth" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fffdf8"/><stop offset="1" stop-color="#f0e9d6"/></linearGradient>
      <clipPath id="${uid}-clip"><path d="${opening}"/></clipPath></defs>`;
    g += `<path d="M10 195 C10 92 84 12 182 18 C200 19 210 30 220 30 C230 30 240 19 258 18 C356 12 430 92 430 195 C430 298 350 382 220 382 C90 382 10 298 10 195 Z" fill="url(#${uid}-lip)" stroke="#a85a4f" stroke-width="1.6"/>`;
    g += `<path d="M30 140 C44 74 104 34 182 29 C200 28 210 37 220 37 C230 37 240 28 258 29 C336 34 396 74 410 140 C360 66 300 45 250 43 C234 43 228 49 220 49 C212 49 206 43 190 43 C140 45 80 66 30 140 Z" fill="#fff" opacity=".12"/>`;
    g += `<path d="${opening}" fill="url(#${uid}-throat)" stroke="#6b2f2a" stroke-width="1.4"/>`;
    g += `<g clip-path="url(#${uid}-clip)">`;
    g += `<path d="M122 262 C122 222 168 204 220 204 C272 204 318 222 318 262 C318 296 280 318 220 318 C160 318 122 296 122 262 Z" fill="url(#${uid}-tongue)"/>`;
    g += `<path d="M220 220 C218 246 222 274 220 304" fill="none" stroke="#8f453d" stroke-width="1.6" stroke-linecap="round" opacity=".45"/>`;
    g += `<path d="${arch("upper", 4)}" fill="none" stroke="#efc5bb" stroke-width="35" stroke-linecap="round" stroke-linejoin="round"/>`;
    g += `<path d="${arch("lower", 4)}" fill="none" stroke="#efc5bb" stroke-width="33" stroke-linecap="round" stroke-linejoin="round"/>`;
    g += `</g>`;
    for (const t of chartLayout.teeth) {
      const cls = ctx.hot.has(t.n) ? "hot" : ctx.warm.has(t.n) ? "warm" : focus ? "dim" : "";
      const q = ctx.qty.get(t.n) || 0;
      g += `<g class="tt ${cls}" transform="translate(${t.x.toFixed(1)} ${t.y.toFixed(1)})"><g transform="rotate(${t.ang.toFixed(1)})${t.upper ? "" : " scale(1 -1)"}">` +
        `<path class="tooth" d="${toothPath(t.type, t.w, t.h)}" fill="url(#${uid}-tooth)" stroke="#cbbd9c" stroke-width="1.2"/></g>` +
        `<circle class="bd" r="${Math.min(7.8, t.w / 2 - .3).toFixed(1)}" fill="#f4ecd2" stroke="#b9a56a" stroke-width="1"/>` +
        `<text class="bn" y="3.2" text-anchor="middle" font-size="${(Math.min(7.8, t.w / 2 - .3) * 1.18).toFixed(1)}" font-weight="700" fill="#3d3a30">${t.n}</text>`;
      if (q > 0) g += `<g transform="translate(${(t.ox * (t.h / 2 + 8)).toFixed(1)} ${(t.oy * (t.h / 2 + 8)).toFixed(1)})"><circle r="6.8" fill="#a85a4f" stroke="#fff" stroke-width="1.2"/><text y="3.2" text-anchor="middle" font-size="8.5" font-weight="700" fill="#fff">${q}</text></g>`;
      g += "</g>";
    }
    return `<svg viewBox="0 0 ${CHART_W} ${CHART_H}" width="100%" role="img" aria-label="Tooth number chart: an open mouth with the upper and lower teeth numbered">${g}</svg>`;
  }

  // The four name lists beside the picture.
  function chartQuadsHTML(ctx) {
    const focus = ctx.hot.size + ctx.warm.size > 0;
    return QUAD_LISTS.map(([key, title, nums]) => `<section class="quad q-${key}"><h3>${title}<span>${nums[0]} to ${nums[nums.length - 1]}</span></h3><ol>` +
      nums.map((n) => {
        const cls = ctx.hot.has(n) ? "hot" : ctx.warm.has(n) ? "warm" : focus ? "dim" : "", q = ctx.qty.get(n) || 0;
        return `<li class="${cls}"><b>${n}</b><span>${TOOTH_DESC[n % 10]}</span>${q ? `<i>x${q}</i>` : ""}</li>`;
      }).join("") + "</ol></section>").join("");
  }

  function positionChart() {
    const panel = $("chartPanel");
    if (chart.full) { panel.style.top = ""; panel.style.maxHeight = ""; return; }
    const bar = $("modeBar").classList.contains("hidden") ? null : $("modeBar");
    const top = Math.max(document.querySelector(".topbar").getBoundingClientRect().bottom, bar ? bar.getBoundingClientRect().bottom : 0) + 8;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.maxHeight = `calc(100dvh - ${Math.round(top) + 12}px)`;
  }

  function renderChart() {
    const ctx = chartContext(false);
    $("chartSvg").innerHTML = chartSVG(ctx, "mc");
    $("chartQuads").innerHTML = chartQuadsHTML(ctx);
    $("chartNote").textContent = ctx.note;
    const total = sumQty(cart);
    $("chartLegend").textContent = total
      ? `In your list: ${TYPES.map((t) => `${TYPE_INFO[t].plural} ${ctx.types[t]}`).join(", ")}. Red numbers show how many of that tooth.`
      : "Nothing in your list yet.";
  }
  const updateChart = () => { if (chart.open) renderChart(); };
  function openChart() {
    if (document.body.classList.contains("in-personal")) return;
    chart.open = true;
    $("chartLayer").classList.remove("hidden");
    $("chartBtn").setAttribute("aria-expanded", "true");
    positionChart();
    renderChart();
  }
  function closeChart() {
    chart.open = false; chart.full = false;
    $("chartPanel").classList.remove("full");
    $("chartLayer").classList.add("hidden");
    $("chartBtn").setAttribute("aria-expanded", "false");
    setChartFullIcon();
  }
  function setChartFullIcon() {
    $("chartFull").innerHTML = ICON(chart.full ? "shrink" : "expand");
    $("chartFull").setAttribute("aria-label", chart.full ? "Exit full screen" : "Full screen");
  }
  $("chartBtn").addEventListener("click", () => (chart.open ? closeChart() : openChart()));
  $("chartClose").addEventListener("click", closeChart);
  $("chartFull").addEventListener("click", () => {
    chart.full = !chart.full;
    $("chartPanel").classList.toggle("full", chart.full);
    $("chartKey").open = chart.full;
    setChartFullIcon();
    positionChart();
  });
  window.addEventListener("resize", () => { if (chart.open) positionChart(); });

  /* ---------- Stage ---------- */
  // The 12 angle slides are built once per tooth. While panning, only transform, opacity and a
  // few discrete blur steps are written, once per animation frame, so nothing is re-created.

  const BLUR_PX = [0, 2, 4, 6.5];
  const carouselWindow = $("carouselWindow");
  const scrubTrack = $("scrubTrack");
  const scrubThumb = $("scrubThumb");
  const scrubTicks = $("scrubTicks");
  const reduceMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

  // Gesture feel per input device (touch tracks the finger 1:1 and glides longest).
  const FEEL = {
    touch: { friction: 3.4, minVelocity: 1.2 },
    pen:   { friction: 4.5, minVelocity: 1.4 },
    mouse: { friction: 6.0, minVelocity: 1.8 }
  };

  const view = {
    pos: 0, vel: 0, mode: "idle",            // idle | drag | inertia | snap
    target: 0, friction: 4, raf: 0, last: 0,
    slides: [], spacing: 170, width: 700, zoom: 1, zoomIndex: 0,
    pointerId: null, pointerType: "touch", startX: 0, startPos: 0, samples: [],
    shownIndex: -1,
    scrub: { trackW: 0, thumbW: 56, range: 1, left: 0, rectLeft: 0, grab: 0, pointerId: null }
  };

  const ZOOM_LEVELS = [1, 1.25, 1.5, 1.75, 2];   // 100% to 200%
  const step = () => view.spacing;   // pixels per angle
  const mod = (value, n) => ((value % n) + n) % n;
  const pad2 = (value) => String(value).padStart(2, "0");

  function measure() {
    view.width = carouselWindow.clientWidth || 700;
    // One step of spacing equals one angle, so the front image follows the finger 1:1.
    // Narrow screens use tighter spacing, so a full swipe still travels through several angles.
    view.spacing = Math.max(64, Math.min(170, view.width * .235));
    const s = view.scrub;
    s.trackW = scrubTrack.clientWidth || 300;
    s.thumbW = scrubThumb.offsetWidth || 56;
    s.range = Math.max(1, s.trackW - s.thumbW);
    layoutTicks();
  }

  function layoutTicks() {
    const s = view.scrub;
    const kids = scrubTicks.children;
    for (let i = 0; i < kids.length; i++) {
      const frac = Number(kids[i].dataset.frac) || 0;
      kids[i].style.left = (s.thumbW / 2 + frac * s.range) + "px";
    }
  }

  function buildTicks() {
    scrubTicks.replaceChildren();
    const n = state.angles.length;
    state.angles.forEach((angle, i) => {
      const tick = document.createElement("span");
      tick.className = `scrub-tick ${angle.surface === "Top" ? "top" : "bottom"}`;
      tick.dataset.frac = String(n > 1 ? i / (n - 1) : 0);
      scrubTicks.append(tick);
    });
    const topCount = state.angles.filter(a => a.surface === "Top").length;
    if (n > 1 && topCount > 0 && topCount < n) {
      const divider = document.createElement("span");
      divider.className = "scrub-divider";
      divider.dataset.frac = String((topCount - .5) / (n - 1));
      scrubTicks.append(divider);
    }
  }

  function buildCarousel() {
    const orbit = $("carouselOrbit");
    orbit.replaceChildren();
    view.slides = [];
    scrubTicks.replaceChildren();
    view.shownIndex = -1;
    if (!state.angles.length) {
      const empty = document.createElement("div");
      empty.className = "angle-slide";
      empty.style.transform = "translate(-50%,-50%)";
      empty.innerHTML = '<span class="angle-placeholder">No angle images available</span>';
      orbit.append(empty);
      $("surfaceIndicator").textContent = "No angles";
      $("anglePosition").textContent = "0 / 0";
      $("scrub").classList.add("hidden");
      return;
    }
    $("scrub").classList.remove("hidden");
    state.angles.forEach((angle, index) => {
      const el = document.createElement("div");
      el.className = "angle-slide";
      el.style.visibility = "hidden";
      const img = document.createElement("img");
      img.alt = `${state.staged.name}, ${angle.surface.toLowerCase()} angle ${index + 1}`;
      img.draggable = false;
      img.decoding = "async";
      el.append(img);
      orbit.append(el);
      view.slides.push({ el, img, hidden: true, level: -1, z: null });
    });
    buildTicks();
    measure();
    render();
  }

  function render() {
    const n = view.slides.length;
    if (!n) return;
    const p = mod(view.pos, n);
    const spacing = step();
    for (let i = 0; i < n; i++) {
      const s = view.slides[i];
      let d = i - p;
      if (d > n / 2) d -= n;
      if (d < -n / 2) d += n;
      const a = Math.abs(d);
      if (a > 3.4) {
        if (!s.hidden) { s.el.style.visibility = "hidden"; s.hidden = true; }
        continue;
      }
      if (s.hidden) { s.el.style.visibility = "visible"; s.hidden = false; }
      const scale = Math.max(.68, 1 - a * .095);
      s.el.style.transform = `translate3d(${(d * spacing).toFixed(1)}px,0,0) translate(-50%,-50%) scale(${scale.toFixed(3)})`;
      s.el.style.opacity = Math.max(.16, 1 - a * .23).toFixed(3);
      const z = 20 - Math.round(a * 4);
      if (s.z !== z) { s.z = z; s.el.style.zIndex = String(z); }
      const level = a < .5 ? 0 : a < 1.5 ? 1 : a < 2.5 ? 2 : 3;
      if (s.level !== level) {
        s.level = level;
        s.el.style.filter = level ? `blur(${BLUR_PX[level]}px)` : "none";
      }
    }
    const idx = Math.round(p) % n;
    if (idx !== view.shownIndex) {
      view.shownIndex = idx;
      const angle = state.angles[idx];
      $("surfaceIndicator").textContent = `${angle.surface} view`;
      $("anglePosition").textContent = `${pad2(idx + 1)} / ${pad2(n)}`;
      scrubTrack.setAttribute("aria-valuenow", String(idx + 1));
      scrubTrack.setAttribute("aria-valuetext", `${angle.surface} view, ${idx + 1} of ${n}`);
    }
    const sc = view.scrub;
    const frac = n > 1 ? Math.min(p, n - 1) / (n - 1) : 0;
    sc.left = frac * sc.range;
    scrubThumb.style.transform = `translate3d(${sc.left.toFixed(1)}px,0,0)`;
  }

  function requestFrame() {
    if (view.raf) return;
    view.last = performance.now();
    view.raf = requestAnimationFrame(tick);
  }

  function tick(now) {
    view.raf = 0;
    const dt = Math.min(.05, Math.max(.001, (now - view.last) / 1000));
    view.last = now;
    if (view.mode === "inertia") {
      view.pos += view.vel * dt;
      view.vel *= Math.exp(-view.friction * dt);
      if (Math.abs(view.vel) < .7) { view.mode = "snap"; view.target = Math.round(view.pos); }
    }
    if (view.mode === "snap") {
      view.pos += (view.target - view.pos) * (1 - Math.exp(-16 * dt));
      if (Math.abs(view.target - view.pos) < .003) {
        const n = state.angles.length || 1;
        view.pos = mod(view.target, n);
        view.mode = "idle";
      }
    }
    render();
    if (view.mode === "inertia" || view.mode === "snap") requestFrame();
  }

  function startSnap(target) {
    if (reduceMotion.matches) {
      const n = state.angles.length || 1;
      view.pos = mod(target, n);
      view.mode = "idle";
      requestFrame();
      return;
    }
    view.mode = "snap";
    view.target = target;
    requestFrame();
  }

  function setZoomIndex(index, redraw = true) {
    view.zoomIndex = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, index));
    view.zoom = ZOOM_LEVELS[view.zoomIndex];
    carouselWindow.style.setProperty("--zoom", String(view.zoom));
    carouselWindow.classList.toggle("is-zoomed", view.zoom > 1);
    $("zoomLevel").textContent = `${Math.round(view.zoom * 100)}%`;
    $("zoomOut").disabled = view.zoomIndex === 0;
    $("zoomIn").disabled = view.zoomIndex === ZOOM_LEVELS.length - 1;
  }
  $("zoomIn").addEventListener("click", () => setZoomIndex(view.zoomIndex + 1));
  $("zoomOut").addEventListener("click", () => setZoomIndex(view.zoomIndex - 1));

  function moveCarousel(delta) {
    if (!state.angles.length) return;
    const base = view.mode === "snap" ? view.target : Math.round(view.pos);
    startSnap(base + delta);
  }

  /* Dragging the images */
  carouselWindow.addEventListener("pointerdown", (event) => {
    if (!state.angles.length || view.pointerId !== null) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    view.pointerId = event.pointerId;
    view.pointerType = FEEL[event.pointerType] ? event.pointerType : "mouse";
    view.mode = "drag";
    view.vel = 0;
    view.startX = event.clientX;
    view.startPos = view.pos;
    view.samples = [{ t: event.timeStamp, x: event.clientX }];
    carouselWindow.classList.add("dragging");
    try { carouselWindow.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  });

  carouselWindow.addEventListener("pointermove", (event) => {
    if (event.pointerId !== view.pointerId) return;
    view.pos = view.startPos - (event.clientX - view.startX) / step();
    view.samples.push({ t: event.timeStamp, x: event.clientX });
    while (view.samples.length > 2 && event.timeStamp - view.samples[0].t > 100) view.samples.shift();
    requestFrame();
  });

  function endDrag(event) {
    if (event.pointerId !== view.pointerId) return;
    view.pointerId = null;
    carouselWindow.classList.remove("dragging");
    const feel = FEEL[view.pointerType] || FEEL.mouse;
    const first = view.samples[0];
    const last = view.samples[view.samples.length - 1];
    let velocity = 0;
    if (first && last && last !== first && event.timeStamp - last.t < 80) {
      const seconds = (last.t - first.t) / 1000;
      if (seconds > .01) velocity = -((last.x - first.x) / seconds) / step();
    }
    velocity = Math.max(-16, Math.min(16, velocity));
    if (!reduceMotion.matches && Math.abs(velocity) >= feel.minVelocity) {
      view.mode = "inertia";
      view.vel = velocity;
      view.friction = feel.friction;
      requestFrame();
    } else {
      startSnap(Math.round(view.pos));
    }
  }
  carouselWindow.addEventListener("pointerup", endDrag);
  carouselWindow.addEventListener("pointercancel", endDrag);

  /* Mouse wheel and trackpad */
  let wheelTimer = 0;
  carouselWindow.addEventListener("wheel", (event) => {
    if (!state.angles.length || event.ctrlKey) return;
    let delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    event.preventDefault();
    if (event.deltaMode === 1) delta *= 16;
    else if (event.deltaMode === 2) delta *= view.width;
    if (view.pointerId === null) view.mode = "drag";
    view.pos += (delta / step()) * .6;
    requestFrame();
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      if (view.pointerId === null && view.scrub.pointerId === null) startSnap(Math.round(view.pos));
    }, 130);
  }, { passive: false });

  /* The scrub bar: a horizontal scrollbar-style handle under the images */
  function scrubValue(clientX) {
    const s = view.scrub;
    const left = clientX - s.rectLeft - s.grab;
    const frac = Math.min(1, Math.max(0, left / s.range));
    return frac * (state.angles.length - 1);
  }

  scrubTrack.addEventListener("pointerdown", (event) => {
    const s = view.scrub;
    if (!state.angles.length || s.pointerId !== null) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const rect = scrubTrack.getBoundingClientRect();
    s.rectLeft = rect.left;
    s.pointerId = event.pointerId;
    scrubTrack.classList.add("dragging");
    view.vel = 0;
    const onThumb = event.target === scrubThumb;
    if (onThumb) {
      s.grab = event.clientX - (rect.left + s.left);   // thumb stays exactly under the finger
      view.mode = "drag";
    } else {
      s.grab = s.thumbW / 2;                           // tap on the track: glide to that angle
      const n = state.angles.length;
      startSnap(view.pos + (Math.round(scrubValue(event.clientX)) - mod(view.pos, n)));
    }
    try { scrubTrack.setPointerCapture(event.pointerId); } catch (_) { /* ignore */ }
  });

  scrubTrack.addEventListener("pointermove", (event) => {
    const s = view.scrub;
    if (event.pointerId !== s.pointerId) return;
    view.mode = "drag";
    view.pos = scrubValue(event.clientX);
    requestFrame();
  });

  function endScrub(event) {
    const s = view.scrub;
    if (event.pointerId !== s.pointerId) return;
    s.pointerId = null;
    scrubTrack.classList.remove("dragging");
    if (view.mode === "drag") startSnap(Math.round(view.pos));
  }
  scrubTrack.addEventListener("pointerup", endScrub);
  scrubTrack.addEventListener("pointercancel", endScrub);

  window.addEventListener("resize", () => {
    if (stage.classList.contains("hidden")) return;
    measure();
    requestFrame();
  });

  function openStage(tooth) {
    state.staged = tooth;
    state.angles = [...(tooth.top || []).map(path => ({ path, surface: "Top" })),
                    ...(tooth.bottom || []).map(path => ({ path, surface: "Bottom" }))];
    $("stageName").textContent = tooth.name;
    $("stageType").textContent = `${(TYPE_INFO[tooth.typeLetter] || {}).label || tooth.type || "Tooth"} specimen`;
    $("stageCounter").textContent = tooth.soldOutCopy ? "Archived sold copy" : "Specimen detail";
    $("stageStatus").textContent = tooth.status === "reserved" ? "Reserved" : tooth.status === "marked_sold" || tooth.status === "sold_copy" ? "Sold out" : "Available";
    $("stageStatus").classList.toggle("sold", tooth.status !== "available");
    $("stagePrice").textContent = priceLabel(tooth);
    updatePreorderButton(tooth);
    setZoomIndex(0);
    const thumb = $("stageThumb");
    if (tooth.thumbnail) loadImage(thumb, tooth.thumbnail, tooth.modified);
    else thumb.removeAttribute("src");
    stage.classList.remove("hidden");
    updateChart();
    document.body.style.overflow = "hidden";
    view.mode = "idle";
    view.pos = 0;
    view.vel = 0;
    view.pointerId = null;
    view.scrub.pointerId = null;
    buildCarousel();
    preloadAngles(tooth);
  }

  function closeStage() {
    stage.classList.add("hidden");
    document.body.style.overflow = "";
    state.staged = null;
    updateChart();
    view.mode = "idle";
    if (view.raf) { cancelAnimationFrame(view.raf); view.raf = 0; }
    if (state.activeType) catalogView.classList.remove("hidden");
  }

  // Loads the 12 images one at a time, starting with the front image and its neighbours.
  async function preloadAngles(tooth) {
    const n = state.angles.length;
    const order = Array.from({ length: n }, (_, i) => i)
      .sort((a, b) => Math.min(a, n - a) - Math.min(b, n - b));
    for (const i of order) {
      if (state.staged !== tooth) return;
      const slide = view.slides[i];
      if (!slide) continue;
      await new Promise((resolve) => {
        loadImage(slide.img, state.angles[i].path, tooth.modified, null, resolve);
      });
    }
  }

  /* ---------- Pre-order ---------- */

  const PIN_SVG = '<svg viewBox="0 0 34 44" width="34" height="44" aria-hidden="true"><path d="M17 43C17 43 3 28.5 3 16.5a14 14 0 0 1 28 0C31 28.5 17 43 17 43z" fill="#b5655a" stroke="#ffffff" stroke-width="2"/><circle cx="17" cy="16.5" r="5.5" fill="#ffffff"/></svg>';
  const preModal = $("preorderModal");
  const pre = {
    tooth: null, map: null, marker: null, pin: null, pinLabel: "",
    edited: false, geoToken: 0, geoTimer: 0, copied: false,
    shotUrl: null, lastNick: "", lastContactType: "Messenger", lastContact: "", orderId: ""
  };
  const PIN_HINT = "Tap the map to drop a pin. The address fills in automatically.";

  function updatePreorderButton(tooth) {
    const inList = cart.some((l) => l.key === `sp-${tooth.name}`);
    $("preorderButton").disabled = tooth.status !== "available" || inList;
    $("preorderLabel").textContent = tooth.status === "reserved" ? "Reserved" : tooth.status !== "available" ? "Sold out" : inList ? "In your list" : "Add to list";
  }

  function toLocalDate(date) {
    const p = (v) => String(v).padStart(2, "0");
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  }

  function releaseShot() {
    if (pre.shotUrl) URL.revokeObjectURL(pre.shotUrl);
    pre.shotUrl = null;
  }

  function openPreorder() {
    if (!cart.length) return showToast("Your list is empty.");
    pre.items = cart.map((l) => ({ ...l }));
    const count = sumQty(pre.items), totals = listTotals(pre.items);
    pre.label = "list";
    pre.summary = `${count} ${count === 1 ? "tooth" : "teeth"}`;
    $("preToothName").textContent = "Your list";
    $("preToothMeta").textContent = pre.summary;
    $("prePrice").textContent = `${totals.estimated ? "About " : ""}${formatPeso(totals.sum)}${totals.unknown ? " + TBC" : ""}`;
    $("preNotes").replaceChildren(...(CONFIG.preorderNotes || []).map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
    if (!pre.lastContact) {
      try {
        const saved = JSON.parse(localStorage.getItem("rectooth.contact") || "null");
        if (saved && typeof saved === "object") {
          pre.lastNick = String(saved.nick || "").slice(0, 40);
          pre.lastContactType = String(saved.type || pre.lastContactType);
          pre.lastContact = String(saved.name || "").slice(0, 60);
        }
      } catch (error) { /* storage unavailable: start empty */ }
    }
    $("preNick").value = pre.lastNick;
    $("preContactType").value = pre.lastContactType;
    $("preContact").value = pre.lastContact;
    $("preLocation").value = "";
    $("preDate").value = "";
    $("preTime").value = "";
    syncPickers();
    $("preDate").min = toLocalDate(new Date());
    $("preDate").max = toLocalDate(new Date(Date.now() + 60 * 24 * 60 * 60 * 1000));
    document.querySelectorAll("#preForm .field.invalid").forEach((el) => el.classList.remove("invalid"));
    pre.edited = false;
    clearPin(true);
    $("mapBox").classList.add("hidden");
    $("mapToggle").setAttribute("aria-expanded", "false");
    $("preError").classList.add("hidden");
    $("preResult").classList.add("hidden");
    $("preForm").classList.remove("hidden");
    releaseShot();
    preModal.classList.remove("hidden");
    closeChart();
    document.body.classList.add("in-personal");
    $("preModalPanel").scrollTop = 0;
  }

  function closePreorder() {
    preModal.classList.add("hidden");
    document.body.classList.remove("in-personal");
    releaseShot();
    if (cart.length) openList();
  }

  /* Map and pin */
  function initMap() {
    if (pre.map) return true;
    if (!window.L) return false;
    const m = CONFIG.map;
    pre.map = L.map("pinMap", {
      center: m.center, zoom: m.zoom, minZoom: m.minZoom, maxZoom: 19,
      maxBounds: m.bounds, maxBoundsViscosity: .85
    });
    pre.map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(pre.map);
    pre.map.on("click", (event) => setPin(event.latlng.lat, event.latlng.lng));
    return true;
  }

  function setPin(lat, lng) {
    pre.pin = { lat, lng };
    const latlng = [lat, lng];
    if (!pre.marker) {
      pre.marker = L.marker(latlng, {
        draggable: true,
        icon: L.divIcon({ className: "pin-icon", html: PIN_SVG, iconSize: [34, 44], iconAnchor: [17, 42] })
      }).addTo(pre.map);
      pre.marker.on("dragend", () => {
        const p = pre.marker.getLatLng();
        setPin(p.lat, p.lng);
      });
    } else {
      pre.marker.setLatLng(latlng);
    }
    $("pinInfo").textContent = `Pin set at ${lat.toFixed(5)}, ${lng.toFixed(5)}. Looking up the address...`;
    $("pinClear").classList.remove("hidden");
    clearTimeout(pre.geoTimer);
    pre.geoTimer = setTimeout(() => reverseGeocode(lat, lng), 450);   // one lookup per settled pin
  }

  function shortAddress(data, lat, lng) {
    const a = data && data.address;
    if (a) {
      const place = a.amenity || a.building || a.shop || a.tourism || a.office || a.leisure || a.man_made;
      const road = a.road || a.pedestrian || a.footway;
      const area = a.neighbourhood || a.suburb || a.quarter || a.city_district;
      const city = a.city || a.town || a.municipality || "Manila";
      const parts = [place, road, area, city].filter(Boolean);
      const unique = parts.filter((p, i) => parts.indexOf(p) === i);
      if (unique.length) return unique.join(", ");
    }
    if (data && data.display_name) return data.display_name.split(",").slice(0, 3).join(",").trim();
    return `Pinned spot (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
  }

  async function reverseGeocode(lat, lng) {
    const token = ++pre.geoToken;
    let label;
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&accept-language=en&lat=${lat}&lon=${lng}`;
      const response = await fetch(url, { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Nominatim returned ${response.status}`);
      label = shortAddress(await response.json(), lat, lng);
    } catch (error) {
      console.warn("Address lookup failed:", error);
      label = `Pinned spot (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
    }
    if (token !== pre.geoToken || !pre.pin) return;
    pre.pinLabel = label;
    $("pinInfo").textContent = `Pin set: ${label}`;
    if (!pre.edited || !$("preLocation").value.trim()) {
      $("preLocation").value = label;   // autofill unless the buyer typed their own place
      pre.edited = false;
    }
  }

  function clearPin(silent) {
    clearTimeout(pre.geoTimer);
    pre.geoToken++;
    if (pre.marker && pre.map) { pre.map.removeLayer(pre.marker); }
    pre.marker = null;
    const autofilled = pre.pin && !pre.edited && $("preLocation").value === pre.pinLabel;
    pre.pin = null;
    pre.pinLabel = "";
    $("pinInfo").textContent = PIN_HINT;
    $("pinClear").classList.add("hidden");
    if (!silent && autofilled) $("preLocation").value = "";
  }

  /* Date and time boxes show the chosen value (or a hint) on top of the invisible native inputs */
  function syncPickers() {
    const dateValue = $("preDate").value;
    const timeValue = $("preTime").value;
    let dateText = "Choose a date";
    let timeText = "Choose a time";
    if (dateValue) {
      const [y, m, d] = dateValue.split("-").map(Number);
      dateText = new Date(y, m - 1, d).toLocaleDateString("en-PH", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
    }
    if (timeValue) {
      const [hh, mm] = timeValue.split(":").map(Number);
      timeText = new Date(2000, 0, 1, hh, mm).toLocaleTimeString("en-PH", { hour: "numeric", minute: "2-digit" });
    }
    $("preDateText").textContent = dateText;
    $("preTimeText").textContent = timeText;
    $("preDateBox").classList.toggle("empty", !dateValue);
    $("preTimeBox").classList.toggle("empty", !timeValue);
  }
  ["preDate", "preTime"].forEach((id) => {
    const input = $(id);
    input.addEventListener("input", syncPickers);
    input.addEventListener("change", syncPickers);
    input.addEventListener("click", () => {            // desktop browsers need an explicit open
      try { if (input.showPicker) input.showPicker(); } catch (_) { /* the native picker opens on its own */ }
    });
  });

  $("preLocation").addEventListener("input", () => { pre.edited = true; });
  ["preNick", "preContact", "preLocation", "preDate", "preTime"].forEach((id) => {
    $(id).addEventListener("input", () => $(id).closest(".field").classList.remove("invalid"));
  });
  $("pinClear").addEventListener("click", () => clearPin(false));
  $("mapToggle").addEventListener("click", () => {
    const box = $("mapBox");
    const opening = box.classList.contains("hidden");
    box.classList.toggle("hidden", !opening);
    $("mapToggle").setAttribute("aria-expanded", String(opening));
    if (!opening) return;
    if (!initMap()) {
      $("pinMap").classList.add("hidden");
      $("pinInfo").textContent = "The map could not load. You can still type your meetup place.";
      return;
    }
    setTimeout(() => pre.map.invalidateSize(), 60);
  });

  /* Message */
  function buildMessage({ nick, contact, place, when, orderId }) {
    const items = pre.items, count = sumQty(items);
    const whenText = when.toLocaleString("en-PH", {
      weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
    });
    const totalLine = totalText(items);
    const lines = [`RECTOoth PRE-ORDER ${orderId}`, "Items:"];
    items.forEach((l, i) => {
      const p = unitPrice(l);
      const price = p == null ? "price to be confirmed" : `${l.kind === "random" ? "about " : ""}${formatPeso(p)}${l.qty > 1 ? " each" : ""}`;
      lines.push(`${i + 1}. ${l.qty} x ${lineLabel(l)} (${price})`);
    });
    if (items.some((l) => l.kind === "random")) lines.push("(Random numbers: the seller picks from what is in stock.)");
    lines.push(totalLine, `Nickname: ${nick}`, `Contact: ${contact}`, `Meetup place: ${place}`);
    if (pre.pin) lines.push(`Map pin: https://www.google.com/maps?q=${pre.pin.lat.toFixed(6)},${pre.pin.lng.toFixed(6)}`);
    lines.push(`Pick-up offer: ${whenText}`);
    if (pre.pin) lines.push("(Map screenshot attached.)");
    if (CONFIG.includeFilipinoInMessage) {
      lines.push("", `Kumusta po! Gusto kong mag-pre-order ng ${count} na ngipin (${totalLine}). Lugar ng meetup: ${place}. Petsa at oras: ${whenText}. Salamat po!`);
    }
    return { text: lines.join("\n"), whenText };
  }

  /* Structured copy of the order for the seller's sheet */
  const groupOfLine = (l) => (CATEGORIES.find((c) => c.id === l.category) || {}).group || "others";
  const kindLabel = (l) => l.kind === "std" ? "Standard" : l.kind === "random" ? "Random" : groupOfLine(l) === "carious" ? "Carious" : "Others";
  function buildOrderData(items) {
    const t = listTotals(items);
    const labels = new Set(items.map(kindLabel));
    const orderType = labels.size > 1 ? "Mixed" : [...labels][0] || "Others";
    const notes = [];
    if (t.estimated) notes.push("Estimate (random picks)");
    if (t.unknown) notes.push(`${t.unknown} item(s) price to be confirmed`);
    return {
      orderType,
      qty: sumQty(items),
      total: t.sum,
      priceNote: notes.join("; ") || "Fixed prices",
      summary: items.map((l) => `${l.qty} x ${lineLabel(l)}`).join("; "),
      items: items.map((l) => {
        const p = unitPrice(l);
        return {
          kind: l.kind,
          group: l.kind === "special" ? groupOfLine(l) : "",
          type: TYPE_INFO[l.type].plural,
          number: l.kind === "std" ? l.number : "",
          name: l.kind === "special" ? l.name : "",
          category: l.kind === "special" ? (l.categoryTitle || "") : "",
          qty: l.qty,
          price: p == null ? null : p,
          estimate: l.kind === "random"
        };
      })
    };
  }

  /* Map screenshot drawn on a canvas from OpenStreetMap tiles */
  function loadTile(z, x, y) {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      const timer = setTimeout(() => resolve(null), 7000);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); resolve(null); };
      img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    });
  }

  function fitText(ctx, text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let t = text;
    while (t.length > 1 && ctx.measureText(t + "...").width > maxWidth) t = t.slice(0, -1);
    return t + "...";
  }

  function drawShotPin(ctx, x, y) {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,.3)";
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;
    ctx.fillStyle = "#b5655a";
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.bezierCurveTo(x - 10, y - 16, x - 24, y - 30, x - 24, y - 46);
    ctx.arc(x, y - 46, 24, Math.PI, 0);
    ctx.bezierCurveTo(x + 24, y - 30, x + 10, y - 16, x, y);
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(x, y - 46, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  async function buildMapShot({ lat, lng, place, orderId, toothName, whenText }) {
    const W = 960, MAP_H = 480, BAND = 140, Z = 17, TILE = 256;
    const n = Math.pow(2, Z);
    const px = (lng + 180) / 360 * n * TILE;
    const rad = lat * Math.PI / 180;
    const py = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n * TILE;
    const left = px - W / 2, top = py - MAP_H / 2;
    const tiles = [];
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + MAP_H) / TILE); ty++) {
      for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + W) / TILE); tx++) {
        tiles.push({ tx, ty, img: null });
      }
    }
    await Promise.all(tiles.map(async (t) => { t.img = await loadTile(Z, t.tx, t.ty); }));

    const paint = (withTiles) => {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = MAP_H + BAND;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#e3e1db";
      ctx.fillRect(0, 0, W, canvas.height);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, MAP_H);
      ctx.clip();
      if (withTiles) {
        tiles.forEach((t) => { if (t.img) ctx.drawImage(t.img, t.tx * TILE - left, t.ty * TILE - top, TILE, TILE); });
      } else {
        ctx.strokeStyle = "#d2d0ca";
        for (let gx = 0; gx < W; gx += 60) { ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, MAP_H); ctx.stroke(); }
        for (let gy = 0; gy < MAP_H; gy += 60) { ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }
      }
      ctx.restore();
      drawShotPin(ctx, W / 2, MAP_H / 2);

      ctx.font = '600 12px "DM Sans", sans-serif';
      ctx.textAlign = "right";
      ctx.fillStyle = "rgba(255,255,255,.85)";
      ctx.fillRect(W - 236, MAP_H - 20, 236, 20);
      ctx.fillStyle = "#444";
      ctx.fillText("\u00A9 OpenStreetMap contributors", W - 8, MAP_H - 6);

      ctx.fillStyle = "#f1efe9";
      ctx.fillRect(0, MAP_H, W, BAND);
      ctx.textAlign = "left";
      ctx.fillStyle = "#282c31";
      ctx.font = '800 24px Manrope, "DM Sans", sans-serif';
      ctx.fillText(fitText(ctx, `RECTOoth meetup  |  ${orderId}  |  ${toothName}`, W - 48), 24, MAP_H + 40);
      ctx.font = '600 20px "DM Sans", sans-serif';
      ctx.fillStyle = "#4a4f52";
      ctx.fillText(fitText(ctx, place, W - 48), 24, MAP_H + 74);
      ctx.font = '500 16px "DM Sans", sans-serif';
      ctx.fillStyle = "#6b706d";
      ctx.fillText(fitText(ctx, `${lat.toFixed(5)}, ${lng.toFixed(5)}  |  Pick-up offer: ${whenText}`, W - 48), 24, MAP_H + 104);
      if (!withTiles) {
        ctx.fillStyle = "#8a4a42";
        ctx.fillText("Map tiles could not be loaded. Use the coordinates above.", 24, 30);
      }
      return canvas;
    };

    const toBlob = (canvas) => new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("empty image"))), "image/png");
      } catch (error) { reject(error); }
    });

    try {
      return await toBlob(paint(true));
    } catch (error) {
      console.warn("Map tiles blocked the screenshot, using a plain card:", error);
      return toBlob(paint(false));
    }
  }

  /* Copy and chat steps */
  function setCopied(flag) {
    pre.copied = flag;
    $("step1").classList.toggle("done", flag);
    $("step2").classList.toggle("is-locked", !flag);
    $("chatLink").setAttribute("aria-disabled", String(!flag));
    $("copyLabel").textContent = flag ? "Copied. Copy again" : "Copy message";
  }

  async function copyMessage() {
    const box = $("messageBox");
    let ok = false;
    try { await navigator.clipboard.writeText(box.value); ok = true; } catch (_) { /* fall back below */ }
    if (!ok) {
      box.focus();
      box.select();
      try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
    }
    if (ok) { setCopied(true); showToast("Message copied. Now open the chat and paste it."); }
    else showToast("Could not copy automatically. Select the message and copy it by hand.");
  }

  function showPreorderResult({ nick, contact, contactType, contactName, place, when }) {
    const orderId = "RT-" + Date.now().toString(36).toUpperCase().slice(-5);
    pre.orderId = orderId;
    const { text, whenText } = buildMessage({ nick, contact, place, when, orderId });
    $("preOrderId").textContent = orderId;
    $("messageBox").value = text;
    $("chatLink").href = CONFIG.messengerLink || "#";
    setCopied(false);
    releaseShot();
    $("shotImg").removeAttribute("src");
    const hasPin = !!pre.pin;
    $("step3").classList.toggle("hidden", !hasPin);
    $("preForm").classList.add("hidden");
    $("preResult").classList.remove("hidden");
    $("preModalPanel").scrollTop = 0;

    pre.lastOrder = {
      orderId, text, nick, contact, contactType, contactName, place, whenText,
      whenISO: when.toISOString(),
      pin: pre.pin ? { lat: pre.pin.lat, lng: pre.pin.lng } : null,
      data: buildOrderData(pre.items),
      snapshot: hasPin ? { lat: pre.pin.lat, lng: pre.pin.lng, place, orderId, toothName: pre.summary, whenText } : null
    };
    submitOrder();
  }

  /* Automatic sending (emails the order through the Apps Script web app) */
  function setSendState(state) {
    const sent = state === "sent", sending = state === "sending", failed = state === "failed";
    $("sendTitle").textContent = sent ? "Your pre-order was sent" : sending ? "Sending your pre-order..." : "We could not send it automatically";
    $("sendMsg").textContent = sent
      ? `The seller received it and will reply on ${(pre.lastOrder && pre.lastOrder.contactType) || "your chosen app"}. Keep your order code to check it later.`
      : sending ? "Please wait a moment."
      : "Try again, or send it in chat using the steps below.";
    $("fallbackSteps").classList.toggle("hidden", !failed);
    $("retrySend").classList.toggle("hidden", !failed);
  }

  async function submitOrder() {
    const o = pre.lastOrder;
    if (!o || pre.sending) return;
    pre.sending = true;
    setSendState("sending");
    let ok = false;
    try {
      const url = CONFIG.orderEndpoint;
      if (!url || /PASTE_|YOUR_/i.test(url)) throw new Error("orderEndpoint is not set in config.js");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        // no-cors: the browser cannot read the reply, but a network failure still throws.
        await fetch(url, {
          method: "POST",
          mode: "no-cors",
          signal: ctrl.signal,
          body: new URLSearchParams({
            orderId: o.orderId,
            nick: o.nick,
            contact: o.contact,
            contactType: o.contactType,
            contactName: o.contactName,
            place: o.place,
            when: o.whenText,
            whenISO: o.whenISO,
            pinLat: o.pin ? String(o.pin.lat.toFixed(6)) : "",
            pinLng: o.pin ? String(o.pin.lng.toFixed(6)) : "",
            orderType: o.data.orderType,
            qty: String(o.data.qty),
            total: String(o.data.total),
            priceNote: o.data.priceNote,
            summary: o.data.summary,
            items: JSON.stringify(o.data.items),
            website: $("preWebsite") ? $("preWebsite").value : "",
            message: o.text
          })
        });
        ok = true;
      } finally { clearTimeout(timer); }
    } catch (error) {
      console.warn("Could not send the pre-order:", error);
    }
    pre.sending = false;
    if (pre.orderId !== o.orderId) return;
    if (ok) { setSendState("sent"); return; }
    setSendState("failed");
    startShot(o);
  }

  /* Backup only: map image for the manual chat steps if sending failed */
  function startShot(o) {
    if (!o.snapshot) return;
    const { orderId, snapshot } = o;
    releaseShot();
    $("shotImg").removeAttribute("src");
    $("shotDownload").classList.add("is-locked");
    $("shotDownload").removeAttribute("href");
    $("shotLoading").textContent = "Preparing map image...";
    $("shotLoading").classList.remove("hidden");
    {
      buildMapShot(snapshot).then((blob) => {
        if (pre.orderId !== orderId || preModal.classList.contains("hidden")) return;
        pre.shotUrl = URL.createObjectURL(blob);
        $("shotImg").src = pre.shotUrl;
        $("shotLoading").classList.add("hidden");
        const link = $("shotDownload");
        link.href = pre.shotUrl;
        link.download = `RECTOoth-${orderId}.png`;
        link.classList.remove("is-locked");
      }).catch((error) => {
        console.warn("Could not build the map image:", error);
        $("shotLoading").textContent = "The map image could not be created. The map link in your message still shows your pin.";
      });
    }
  }

  $("preorderButton").addEventListener("click", () => {
    const t = state.staged;
    if (!t || t.status !== "available") return;
    addSpecial(t);
    updatePreorderButton(t);
  });
  $("preClose").addEventListener("click", closePreorder);
  $("preBackdrop").addEventListener("click", closePreorder);
  $("preDone").addEventListener("click", closePreorder);
  $("copyBtn").addEventListener("click", copyMessage);
  $("retrySend").addEventListener("click", submitOrder);
  $("messageBox").addEventListener("copy", () => setCopied(true));
  $("chatLink").addEventListener("click", (event) => {
    if (!pre.copied) {
      event.preventDefault();
      showToast("Copy the message first (step 1).");
      return;
    }
    if (!CONFIG.messengerLink || /YOUR_/i.test(CONFIG.messengerLink)) {
      event.preventDefault();
      showToast("The seller's chat link is not set yet. Edit config.js.");
    }
  });
  $("shotDownload").addEventListener("click", (event) => {
    if (!pre.shotUrl) event.preventDefault();
  });

  $("preForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const nick = $("preNick").value.trim();
    const contactType = $("preContactType").value;
    const contactName = $("preContact").value.trim();
    const place = $("preLocation").value.trim();
    const dateValue = $("preDate").value;
    const timeValue = $("preTime").value;
    const err = $("preError");
    const fail = (message, field) => {
      err.textContent = message;
      err.classList.remove("hidden");
      if (!field) return;
      const label = field.closest(".field");
      if (label) {
        label.classList.remove("invalid");
        void label.offsetWidth;               // restart the nudge animation
        label.classList.add("invalid");
      }
      field.scrollIntoView({ block: "center", behavior: "smooth" });
      field.focus({ preventScroll: true });
    };
    if (!nick) return fail("Please enter a nickname or alias.", $("preNick"));
    if (contactName.length < 2) return fail("Please enter your profile name or username so the seller can reach you.", $("preContact"));
    if (place.length < 2) return fail("Please type where you want to meet, or drop a pin on the map.", $("preLocation"));
    if (!dateValue) return fail("Please choose a pick-up date.", $("preDate"));
    if (!timeValue) return fail("Please choose a pick-up time.", $("preTime"));
    const when = new Date(`${dateValue}T${timeValue}`);
    if (Number.isNaN(when.getTime()) || when.getTime() < Date.now()) return fail("That date and time has already passed. Please pick one that is still ahead.", $("preDate"));
    err.classList.add("hidden");
    pre.lastNick = nick;
    pre.lastContactType = contactType;
    pre.lastContact = contactName;
    try { localStorage.setItem("rectooth.contact", JSON.stringify({ nick, type: contactType, name: contactName })); } catch (error) { /* ignore */ }
    showPreorderResult({ nick, contact: `${contactType} - ${contactName}`, contactType, contactName, place, when });
  });

  /* ---------- Live stock and order status (Apps Script, read by script tag) ---------- */

  const endpointReady = () => !!CONFIG.orderEndpoint && !/PASTE_|YOUR_/i.test(CONFIG.orderEndpoint);

  function jsonp(params, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      if (!endpointReady()) return reject(new Error("orderEndpoint is not set"));
      const cb = "rtcb" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
      const script = document.createElement("script");
      const timer = setTimeout(() => finish(reject, new Error("timeout")), timeoutMs);
      function finish(fn, value) { clearTimeout(timer); delete window[cb]; script.remove(); fn(value); }
      window[cb] = (data) => finish(resolve, data);
      script.onerror = () => finish(reject, new Error("script error"));
      const url = CONFIG.orderEndpoint;
      script.src = url + (url.includes("?") ? "&" : "?") + new URLSearchParams(Object.assign({}, params, { callback: cb }));
      document.head.appendChild(script);
    });
  }

  // The app's library is the base. After each library update the Sheet copies its standard counts and prices once,
  // then orders and the moderator's edits change the Sheet. So:
  //  - the Sheet has copied this same library (or a newer one): its numbers run the site;
  //  - the Sheet has not copied this library yet: the library's numbers run the site, until it does;
  //  - an older Sheet script that sends no library code: the Sheet's numbers run the site, as before.
  // Teeth held in open orders always come off, because only the Sheet knows about those.
  function sheetIsCurrent(data) {
    const lib = data && data.lib;
    if (!lib) return true;
    if (!lib.key || !state.libKey) return true;
    return lib.key === state.libKey.key || Number(lib.at) > state.libKey.at;
  }

  function applyLive(data) {
    if (!data || !data.ok || !data.std) return;
    state.live = data;
    const useSheet = sheetIsCurrent(data);
    const next = new Map(state.stdMap || []);
    Object.keys(data.std).forEach((key) => {
      const row = data.std[key], n = Number(key), old = next.get(n) || {};
      const sheetPrice = row.price == null ? null : Number(row.price);
      const libCount = old.libCount == null ? old.count : old.libCount;
      const libPrice = old.libPrice == null ? null : old.libPrice;
      if (useSheet) {
        next.set(n, Object.assign({}, old, { count: Number(row.available) || 0, price: sheetPrice == null ? libPrice : sheetPrice }));
      } else {
        next.set(n, Object.assign({}, old, { count: Math.max(0, (Number(libCount) || 0) - (Number(row.reserved) || 0)), price: libPrice }));
      }
    });
    state.stdMap = next;
    const reserved = new Set((data.reservedTeeth || []).map(String));
    ((state.manifest && state.manifest.teeth) || []).forEach((t) => {
      if (t.baseStatus === undefined) t.baseStatus = t.status;
      t.status = t.baseStatus === "available" && reserved.has(t.name) ? "reserved" : t.baseStatus;
    });
  }

  // The full web address of manifest.json, so the Sheet knows where to read the library from.
  function libraryAddress() {
    try {
      const base = (window.RECTOOTH_CONFIG && window.RECTOOTH_CONFIG.libraryFolder) || "Library/";
      return new URL(base + "manifest.json", document.baseURI).href;
    } catch (error) { return ""; }
  }

  async function refreshLive() {
    if (!endpointReady() || !state.manifest) return;
    try {
      applyLive(await jsonp({ action: "stock", lib: libraryAddress() }));
      state.liveAt = Date.now();
      pruneCart();
      refreshViews();
    } catch (error) {
      console.warn("Live stock unavailable, using the library file:", error.message);
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.liveAt && Date.now() - state.liveAt > 60000) refreshLive();
  });

  const STATUS_WORDS = {
    Pending: "Pending. The seller has your pre-order and will message you soon.",
    Confirmed: "Confirmed. The seller has confirmed your pick-up.",
    Done: "Done. Thank you for your order.",
    Cancelled: "Cancelled. Send a new pre-order if you still need the teeth."
  };

  $("lookupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const out = $("lookupOut");
    const id = $("lookupId").value.trim().toUpperCase();
    out.classList.remove("hidden");
    if (!/^RT-[A-Z0-9]{4,12}$/.test(id)) { out.textContent = "That does not look like an order code. It starts with RT- and has 5 characters after it."; return; }
    if (!endpointReady()) { out.textContent = "Order lookup is not available right now."; return; }
    out.textContent = "Checking...";
    $("lookupButton").disabled = true;
    try {
      const data = await jsonp({ action: "status", id });
      if (data && data.ok && data.found) out.textContent = `${id}: ${STATUS_WORDS[data.status] || data.status}`;
      else if (data && data.ok) out.textContent = `No order found for ${id}. Closed orders disappear about a week after they finish.`;
      else out.textContent = "Too many checks just now. Please try again in a while.";
    } catch (error) {
      out.textContent = "Could not check right now. Please try again in a moment.";
    } finally {
      $("lookupButton").disabled = false;
    }
  });

  /* ---------- Loading Library.zip ---------- */

  async function downloadZip(onProgress) {
    const response = await fetch(`${LIBRARY_ZIP}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`${LIBRARY_ZIP} request returned ${response.status}`);
    const total = Number(response.headers.get("content-length")) || 0;
    if (!response.body || !response.body.getReader) return response.arrayBuffer();
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      onProgress(received, total);
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes.buffer;
  }

  function progressText(received, total) {
    if (total > 0) return `Downloading library… ${Math.min(99, Math.round(received / total * 100))}%`;
    return `Downloading library… ${(received / 1048576).toFixed(1)} MB`;
  }

  // Fetches Library/manifest.json. Returns null when the folder is not in the repo (older zip setup).
  async function fetchFolderManifest() {
    const base = (window.RECTOOTH_CONFIG && window.RECTOOTH_CONFIG.libraryFolder) || "Library/";
    try {
      const response = await fetch(`${base}manifest.json?t=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) return null;
      const manifest = await response.json();
      return manifest && Array.isArray(manifest.teeth) ? { manifest, base } : null;
    } catch (error) {
      return null;
    }
  }

  function checkSchema(manifest) {
    if (!manifest || !Array.isArray(manifest.teeth)) throw new Error("manifest does not contain a teeth array");
    if (Number(manifest.schema) > 3) {
      showToast(`Library schema ${manifest.schema} is newer than this site supports.`);
    } else if (![1, 2, 3].includes(Number(manifest.schema))) {
      throw new Error(`unsupported library schema: ${manifest.schema}`);
    }
  }

  // One short code for a library: when it was exported plus a fingerprint of its standard counts and prices.
  // The Sheet builds the same code from the same file (see libKey_ in Code.gs), so both can tell if they are
  // looking at the same library.
  function libraryKey(manifest) {
    const at = Number(manifest.version) || Math.floor(Date.parse(manifest.exportedAt) / 1000) || 0;
    const text = (manifest.standard || []).map((r) => [
      Number(r.number) || 0,
      Math.max(0, Math.floor(Number(r.count) || 0)),
      Number(r.price) > 0 ? Number(r.price) : 0
    ]).sort((a, b) => a[0] - b[0]).map((r) => r.join(":")).join("|");
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return { at, key: at + "-" + h.toString(36) };
  }

  function applyManifest(manifest) {
    state.manifest = manifest;
    state.libKey = libraryKey(manifest);
    // libCount and libPrice stay as the library says, so every live refresh starts from them again.
    state.stdMap = new Map((manifest.standard || []).map((r) => {
      const count = Number(r.count) || 0, price = r.price == null ? null : Number(r.price);
      return [Number(r.number), { count, price, type: r.type, libCount: count, libPrice: price }];
    }));
  }

  async function loadLibrary() {
    if (state.loading) return;
    state.loading = true;
    if (!state.manifest) { showLoader(); setLoaderStatus("Starting up..."); }
    $("totalCount").textContent = "Loading library…";
    // Until the first bytes arrive, show the seconds passing so the screen never looks frozen.
    let gotBytes = false;
    const startedAt = performance.now();
    const ticker = setInterval(() => {
      if (gotBytes) return;
      const secs = Math.round((performance.now() - startedAt) / 1000);
      setLoaderStatus(secs < 20 ? `Connecting to the library... ${secs} s` : `Still connecting... ${secs} s. This can take a while on a slow connection.`);
    }, 1000);
    try {
      const folder = await fetchFolderManifest();
      if (folder) {
        gotBytes = true;
        checkSchema(folder.manifest);
        if (!stage.classList.contains("hidden")) closeStage();
        releaseUrls();
        state.zip = null;
        state.source = "folder";
        state.folderBase = folder.base;
        applyManifest(folder.manifest);
        setLoaderStatus("Setting out the specimens...");
        pruneCart();
        refreshViews();
        hideLoader();
        refreshLive();
        return;
      }
      // Older setup: one Library.zip.
      if (!window.JSZip) throw new Error("JSZip has not loaded");
      const buffer = await downloadZip((received, total) => {
        gotBytes = true;
        $("totalCount").textContent = progressText(received, total);
        setLoaderStatus(progressText(received, total));
      });
      $("totalCount").textContent = "Opening library…";
      setLoaderStatus("Opening the library...");
      const zip = await window.JSZip.loadAsync(buffer);

      // Find manifest.json (normally Library/manifest.json), ignoring macOS metadata folders.
      const candidates = zip.file(/(^|\/)manifest\.json$/).filter(f => !f.name.startsWith("__MACOSX/"));
      if (!candidates.length) throw new Error(`manifest.json not found inside ${LIBRARY_ZIP}`);
      candidates.sort((a, b) => a.name.length - b.name.length);
      const manifestEntry = candidates[0];
      const prefix = manifestEntry.name.slice(0, manifestEntry.name.length - "manifest.json".length);
      const manifest = JSON.parse(await manifestEntry.async("string"));

      checkSchema(manifest);

      // Each load is a complete snapshot. Nothing is merged with the previous library.
      if (!stage.classList.contains("hidden")) closeStage();
      releaseUrls();
      state.zip = zip;
      state.source = "zip";
      state.prefix = prefix;
      applyManifest(manifest);
      setLoaderStatus("Setting out the specimens...");
      pruneCart();
      refreshViews();
      hideLoader();
      refreshLive();
    } catch (error) {
      console.error(error);
      if (state.manifest) {
        showToast("Could not refresh the library. Showing the previous version.");
        renderHome();
      } else {
        $("totalCount").textContent = "Library unavailable";
        showLoaderError();
        showToast("Could not load the library. Check that the Library folder is in the repo root.");
        $("typeGrid").querySelectorAll(".type-count").forEach(el => { el.textContent = "Library unavailable"; });
      }
    } finally {
      clearInterval(ticker);
      state.loading = false;
    }
  }

  $("backHome").addEventListener("click", () => showGroup(state.group || "carious"));
  $("homeBrand").addEventListener("click", (event) => { event.preventDefault(); showHome(); });
  $("closeStage").addEventListener("click", closeStage);
  $("stageBackdrop").addEventListener("click", closeStage);
  $("refreshButton").addEventListener("click", loadLibrary);
  $("soldToggle").addEventListener("click", () => {
    const button = $("soldToggle");
    const expanded = button.getAttribute("aria-expanded") === "true";
    button.setAttribute("aria-expanded", String(!expanded));
    $("soldGrid").classList.toggle("hidden", expanded);
    if (!expanded) observeLazyImages($("soldGrid"));
  });
  document.addEventListener("keydown", (event) => {
    if (!$("preorderModal").classList.contains("hidden")) {
      if (event.key === "Escape") closePreorder();
      return;
    }
    if (!$("listModal").classList.contains("hidden")) {
      if (event.key === "Escape") closeList();
      return;
    }
    if (chart.open && event.key === "Escape") { closeChart(); return; }
    if (stage.classList.contains("hidden")) return;
    if (event.key === "Escape") closeStage();
    if (event.key === "ArrowRight") moveCarousel(1);
    if (event.key === "ArrowLeft") moveCarousel(-1);
  });

  /* browser Back button: every opened screen or panel gets one history entry,
     so Back closes it instead of leaving the site */
  (function backButton() {
    if (!window.history || !history.pushState) return;
    let pushed = 0, waiting = false, timer = 0;
    const open = (el) => el && !el.classList.contains("hidden");
    const needed = () => {
      let n = 0;
      if (open(catalogView)) n += 2; else if (open(stdView) || open(spView)) n += 1;
      if (open($("listModal"))) n++;
      if (open($("preorderModal"))) n++;
      if (open(stage)) n++;
      if (chart.open) n++;
      return n;
    };
    function sync() {
      timer = 0;
      if (waiting) return;
      const want = needed();
      if (want > pushed) {
        while (pushed < want) { pushed++; history.pushState({ rt: pushed }, ""); }
      } else if (want < pushed) {
        waiting = true;
        history.go(want - pushed);
      }
    }
    const schedule = () => { if (!timer) timer = setTimeout(sync, 0); };
    window.addEventListener("popstate", (event) => {
      if (waiting) { waiting = false; pushed = (event.state && event.state.rt) || 0; schedule(); return; }
      const depth = (event.state && event.state.rt) || 0;
      if (depth >= pushed && pushed > 0) { pushed = depth; schedule(); return; }
      pushed = depth;
      if (open($("preorderModal"))) closePreorder();
      else if (open(stage)) closeStage();
      else if (open($("listModal"))) closeList();
      else if (chart.open) closeChart();
      else if (open(catalogView)) showGroup(state.group || "carious");
      else if (open(stdView) || open(spView)) showHome();
      schedule();
    });
    const observer = new MutationObserver(schedule);
    [homeView, stdView, spView, catalogView, stage, $("listModal"), $("preorderModal"), $("chartLayer")]
      .forEach((el) => el && observer.observe(el, { attributes: true, attributeFilter: ["class"] }));
  })();

  loadLibrary();
})();
