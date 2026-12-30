/* Café Turquoise shop tablet: orders, booking requests and sold-out switches.
   Plain JavaScript. Talks to Supabase with the publishable key; what staff can see and change
   is enforced in the database (RLS: logged-in user with app_metadata role "staff"). */
(function () {
  "use strict";

  var SUPABASE_URL = "https://nljzrxvfccxdcltbpava.supabase.co";
  var SUPABASE_KEY = "sb_publishable_aXCPQakkbNccpChsgDGfWw_4XqKNZ2H";
  var TZ = "Pacific/Auckland";
  var POLL_MS = 30000;
  var DEFAULT_HOURS = {
    Mon: [[660, 900], [990, 1260]],
    Tue: [[660, 900], [990, 1260]],
    Wed: [[660, 900], [990, 1260]],
    Thu: [[660, 900], [990, 1260]],
    Fri: [[660, 1260]],
    Sat: [[660, 1260]],
    Sun: [[660, 1260]]
  };
  var VOLUME_KEY = "ct-alert-volume";
  var PAGES = ["current", "menu", "history", "settings"];
  var PAGE_TITLE = { current: "Orders", menu: "Menu", history: "History", settings: "Settings" };
  var PREP_MINUTES = 15;
  var QUICK_MINUTES = [10, 15, 20, 30, 45];

  var AUTH_STORAGE_KEY = "ct-orders-auth";
  var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storage: window.localStorage,
      storageKey: AUTH_STORAGE_KEY
    }
  });

  var state = {
    session: null,
    started: false,
    tab: "current",
    expanded: {},
    detail: null,
    accepting: true,
    pauseUntil: null,
    hours: null,
    closedOn: null,
    closeEarlyOn: null,
    closeEarlyMin: null,
    volume: 100,
    drawerOpen: false,
    orders: [],
    bookings: [],
    dueCollected: [],
    dueHasMore: false,
    dueLoading: false,
    detailFrom: null,
    menu: [],
    groups: {},        // option group key -> name
    itemGroups: {},    // menu item id -> [group keys] (display order)
    loadedOnce: false,
    channel: null,
    live: false,
    lastOk: 0,
    seenBookings: loadSeen(),
    editing: null,
    changingTime: false,
    incoming: null,
    timeFrom: null,
    timeSet: false,
    pendingDue: null,
    pendingDueId: null,
    pendingDueSaved: null,
    orderFilter: "all"
  };
  try {
    var vol0 = Number(localStorage.getItem(VOLUME_KEY));
    if (isFinite(vol0)) state.volume = Math.max(0, Math.min(100, vol0));
  } catch (eVol) {}


  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(c) { return "$" + (Number(c || 0) / 100).toFixed(2); }
  var timeFmt = new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true });
  function fmtTime(d) {
    if (!d) return "";
    return timeFmt.format(d instanceof Date ? d : new Date(d)).replace(/\s?([ap])\.?m\.?/i, " $1m").toLowerCase();
  }
  function nzParts(d) {
    var p = {};
    new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", timeZoneName: "longOffset" })
      .formatToParts(d || new Date()).forEach(function (x) { p[x.type] = x.value; });
    return p;
  }
  function todayNZ() { var p = nzParts(); return p.year + "-" + p.month + "-" + p.day; }
  function itemIsSoldOut(m) {
    if (!m || m.active !== false) return false;
    if (!m.sold_out_on) return true;
    return String(m.sold_out_on) === todayNZ();
  }
  function minsFromNow(d) { return Math.round((new Date(d).getTime() - Date.now()) / 60000); }
  function ago(d) {
    var m = -minsFromNow(d);
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    var h = Math.floor(m / 60);
    return h + " h " + (m % 60) + " min ago";
  }
  function bookingTime(t) {
    var a = String(t || "").split(":"), h = parseInt(a[0], 10), m = a[1] || "00";
    if (isNaN(h)) return "";
    return (h % 12 || 12) + ":" + m + (h < 12 ? " am" : " pm");
  }
  function bookingDate(s) {
    if (s === todayNZ()) return "Today";
    var t = new Date(todayNZ() + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + 1);
    if (s === t.toISOString().slice(0, 10)) return "Tomorrow";
    return new Date(s + "T00:00:00Z").toLocaleDateString("en-NZ", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  }
  function nzOffsetFor(dateStr) {
    var probe = new Date((dateStr || todayNZ()) + "T12:00:00Z"), p = {};
    new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, timeZoneName: "longOffset" })
      .formatToParts(probe).forEach(function (x) { p[x.type] = x.value; });
    var off = (p.timeZoneName || "GMT+13:00").replace("GMT", "") || "+13:00";
    if (!/^[+-]\d{2}:\d{2}$/.test(off)) off = "+13:00";
    return off;
  }
  function bookingDateTime(b) {
    var tm = String(b.booking_time || "00:00").slice(0, 8);
    if (tm.length === 5) tm += ":00";
    return new Date(b.booking_date + "T" + tm + nzOffsetFor(b.booking_date));
  }
  function dayShort(d) {
    if (!d) return "";
    var dt = d instanceof Date ? d : new Date(d);
    return new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, weekday: "short" }).format(dt).replace(/\./g, "").toUpperCase();
  }
  function bookingDayShort(b) {
    return new Date(b.booking_date + "T12:00:00Z").toLocaleDateString("en-NZ", { timeZone: "UTC", weekday: "short" }).replace(/\./g, "").toUpperCase();
  }
  function fmtStamp(d) {
    if (!d) return "";
    var dt = d instanceof Date ? d : new Date(d);
    var time = fmtTime(dt);
    var p = {};
    new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" })
      .formatToParts(dt).forEach(function (x) { p[x.type] = x.value; });
    var wk = weekdayShort(dt) || (p.weekday || "");
    return wk + " " + (p.day || "") + " " + (p.month || "") + ", " + time;
  }
  function telHref(p) {
    var e164 = typeof ctParsePhone === "function" ? ctParsePhone(p) : null;
    return "tel:" + (e164 || String(p || "").replace(/[^\d+]/g, ""));
  }
  function displayPhone(p) {
    var shown = typeof ctFormatPhone === "function" ? ctFormatPhone(p) : "";
    return shown || String(p || "");
  }
  function loadSeen() { try { return JSON.parse(localStorage.getItem("ct-seen-bookings") || "[]"); } catch (e) { return []; } }
  function saveSeen() { try { localStorage.setItem("ct-seen-bookings", JSON.stringify(state.seenBookings.slice(-300))); } catch (e) {} }

  var toastTimer = null;
  function toast(msg, bad) {
    var t = $("toast");
    t.textContent = msg; t.className = "toast" + (bad ? " bad" : ""); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, bad ? 6000 : 3000);
  }
  function errMsg(e) { return (e && e.message) ? e.message : "Something went wrong. Please try again."; }

  function show(screen) {
    ["login", "denied", "app"].forEach(function (s) { $("screen-" + s).hidden = s !== screen; });
    if (screen !== "app") closeNav();
  }

  function alertGain() { return Math.max(0, Math.min(100, Number(state.volume) || 0)) / 100; }
  function setAlertVolume(v) {
    state.volume = Math.max(0, Math.min(100, Number(v) || 0));
    try { localStorage.setItem(VOLUME_KEY, String(state.volume)); } catch (e) {}
    if (master && audio) {
      try { master.gain.setValueAtTime(Math.max(0.0001, alertGain()), audio.currentTime); } catch (err) {}
    }
  }
  function testSound() {
    unlockAudio(true);
    if (!audio) { toast("Couldn't play the alert sound.", true); return; }
    // Same pitch and beep length as the new-order alert, but one trill instead of two.
    if (audio.state === "suspended") audio.resume();
    for (var i = 0; i < 8; i++) {
      tone(i * 0.09, i % 2 ? 1318 : 1046, 0.085, 0.7, "square");
    }
  }
  function isAccepting() {
    if (!state.accepting) return false;
    if (state.pauseUntil && new Date(state.pauseUntil).getTime() > Date.now()) return false;
    return true;
  }
  function applyShopSettings(row) {
    if (!row) return;
    state.accepting = row.accepting_orders !== false;
    state.pauseUntil = row.pause_until || null;
    state.hours = row.hours && typeof row.hours === "object" ? row.hours : (state.hours || DEFAULT_HOURS);
    state.closedOn = row.closed_on || null;
    state.closeEarlyOn = row.close_early_on || null;
    state.closeEarlyMin = row.close_early_min == null ? null : Number(row.close_early_min);
    schedulePauseTick();
  }
  var pauseTick = null;
  function schedulePauseTick() {
    clearTimeout(pauseTick); pauseTick = null;
    if (!state.pauseUntil) return;
    var ms = new Date(state.pauseUntil).getTime() - Date.now();
    if (ms <= 0) { if (state.started) render(); return; }
    pauseTick = setTimeout(function () { pauseTick = null; if (state.started) { setConn(); render(); } }, Math.min(ms + 50, 60000));
  }
  function hoursOf(day) {
    var h = state.hours || DEFAULT_HOURS;
    return (h && h[day] && h[day].length) ? h[day] : (DEFAULT_HOURS[day] || []);
  }
  function minToClock(m) {
    var h = Math.floor(m / 60), mm = m % 60;
    return String(h).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
  }
  function clockToMin(s) {
    var a = String(s || "").split(":");
    var h = parseInt(a[0], 10), m = parseInt(a[1] || "0", 10);
    if (isNaN(h) || isNaN(m)) return null;
    return h * 60 + m;
  }
  function fmtHourRange(win) {
    return fmtMins(win[0]) + "–" + fmtMins(win[1]);
  }
  function fmtMins(m) {
    m = Math.max(0, Math.min(1439, Number(m) || 0));
    var h = Math.floor(m / 60), mm = m % 60, ap = h >= 12 ? "pm" : "am";
    h = h % 12 || 12;
    return h + ":" + String(mm).padStart(2, "0") + " " + ap;
  }

  function openNav() {
    var app = $("screen-app");
    if (!app) return;
    state.drawerOpen = true;
    app.classList.add("nav-open");
    var btn = $("nav-btn");
    if (btn) btn.setAttribute("aria-expanded", "true");
    paintNav();
  }
  function closeNav() {
    var app = $("screen-app");
    state.drawerOpen = false;
    if (app) app.classList.remove("nav-open");
    var btn = $("nav-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }
  function toggleNav() { if (state.drawerOpen) closeNav(); else openNav(); }
  function paintNav() {
    document.querySelectorAll(".nav-item[data-nav]").forEach(function (el) {
      var tab = el.getAttribute("data-nav");
      if (tab === "logout") { el.classList.remove("is-current"); return; }
      el.classList.toggle("is-current", tab === state.tab);
    });
  }
  function showPanes() {
    PAGES.forEach(function (p) {
      var el = $("pane-" + p);
      if (el) el.hidden = p !== state.tab;
    });
    paintChrome();
  }
  function chromeTitle() {
    return PAGE_TITLE[state.tab] || "Orders";
  }
  function subTitle() {
    if (isIncomingOpen()) return "New order";
    if (state.changingTime) return "Change time";
    if (state.editing) return "Edit order";
    if (state.detail) {
      var d = findOrder(state.detail) || findBooking(state.detail);
      if (d) return d.customer_name || d.name || "Order";
    }
    return "";
  }
  function needsBack() {
    if (isIncomingOpen()) return true;
    if (state.changingTime || state.editing) return true;
    if (state.detail) return true;
    return false;
  }
  function paintChrome() {
    var title = $("page-title");
    if (title) title.textContent = chromeTitle();
    var home = $("home-btn");
    if (home) home.hidden = false;
    var sub = subTitle();
    var bar = $("subbar");
    var subEl = $("sub-title");
    if (subEl) subEl.textContent = sub;
    var back = $("page-back");
    var on = needsBack();
    if (back) {
      back.hidden = !on;
      back.classList.toggle("is-off", !on);
      back.setAttribute("aria-hidden", on ? "false" : "true");
      back.tabIndex = on ? 0 : -1;
      if (on) back.removeAttribute("disabled");
      else back.setAttribute("disabled", "disabled");
    }
    if (bar) {
      bar.hidden = !sub;
      bar.classList.toggle("has-back", !!(sub && on));
    }
    paintNav();
  }
  function goHome() {
    closeNav();
    state.tab = "current";
    state.detail = null;
    state.detailFrom = null;
    state.editing = null;
    state.timeFrom = null;
    clearIncomingState();
    state.incoming = null;
    paintedDetailKey = null;
    showPanes();
    render();
  }


  // ---------- sound (Web Audio, no files) ----------
  var audio = null, master = null, audioUnlockBound = false;
  function audioIsRunning() { return !!(audio && audio.state === "running"); }
  function onAudioGesture(e) {
    unlockAudio(true);
  }
  function armSilentAudioUnlock() {
    if (audioUnlockBound) return;
    audioUnlockBound = true;
    document.addEventListener("pointerdown", onAudioGesture, true);
    document.addEventListener("keydown", onAudioGesture, true);
    document.addEventListener("touchstart", onAudioGesture, true);
  }
  function disarmSilentAudioUnlock() {
    if (!audioUnlockBound) return;
    audioUnlockBound = false;
    document.removeEventListener("pointerdown", onAudioGesture, true);
    document.removeEventListener("keydown", onAudioGesture, true);
    document.removeEventListener("touchstart", onAudioGesture, true);
  }
  function unlockAudio(fromGesture) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audio) {
      audio = new AC();
      var comp = audio.createDynamicsCompressor();
      master = audio.createGain(); master.gain.value = Math.max(0.0001, alertGain());
      master.connect(comp); comp.connect(audio.destination);
    }
    function after(ok) {
      if (ok && audio.state === "running") {
        disarmSilentAudioUnlock();
        updateRinging();
      } else {
        armSilentAudioUnlock();
      }
    }
    if (audio.state === "suspended") {
      var p = audio.resume();
      if (p && p.then) p.then(function () { after(true); }).catch(function () { after(false); });
      else after(audio.state === "running");
    } else {
      after(audio.state === "running");
    }
    if (fromGesture) tone(0, 440, 0.05, 0.001, "sine"); // silent blip to fully unlock on iOS/Android
  }
  function tone(at, freq, dur, vol, type) {
    if (!audio) return;
    var t = audio.currentTime + at, o = audio.createOscillator(), g = audio.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
    g.gain.setValueAtTime(vol, t + dur - 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(master); o.start(t); o.stop(t + dur + 0.02);
  }
  function ringOrder() { // loud, phone-style double trill
    if (!audio) return;
    if (audio.state === "suspended") audio.resume();
    for (var b = 0; b < 2; b++) for (var i = 0; i < 8; i++) {
      tone(b * 1.0 + i * 0.09, i % 2 ? 1318 : 1046, 0.085, 0.7, "square");
    }
  }
  function chimeBooking() { // softer two-note chime
    if (!audio) return;
    if (audio.state === "suspended") audio.resume();
    tone(0, 784, 0.35, 0.35, "sine");
    tone(0.38, 1046, 0.55, 0.35, "sine");
  }

  var ringTimer = null, ringKind = "";
  function stopRing() {
    clearInterval(ringTimer); ringTimer = null; ringKind = "";
    if (master && audio) {
      try {
        var t = audio.currentTime;
        master.gain.cancelScheduledValues(t);
        master.gain.setValueAtTime(0.0001, t);
        master.gain.setValueAtTime(Math.max(0.0001, alertGain()), t + 0.08);
      } catch (err) {}
    }
  }
  function updateRinging() {
    var kind = "";
    if (state.started && newOrders().length) kind = "order";
    else if (state.started && unseenBookings().length && !state.detail) kind = "booking";
    if (kind === ringKind) return;
    if (kind !== "order" && kind !== "booking") { stopRing(); return; }
    clearInterval(ringTimer); ringTimer = null; ringKind = kind;
    if (kind === "order") { ringOrder(); ringTimer = setInterval(ringOrder, 3000); }
    else if (kind === "booking") { chimeBooking(); ringTimer = setInterval(chimeBooking, 8000); }
  }

  // ---------- keep the screen awake ----------
  var wakeLock = null;
  function requestWakeLock() {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    navigator.wakeLock.request("screen").then(function (l) {
      wakeLock = l;
      l.addEventListener("release", function () { wakeLock = null; });
    }).catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && state.started) {
      if (!wakeLock) requestWakeLock();
      if (audio && audio.state === "suspended") audio.resume();
      if (!state.live) subscribe();
      refresh();
    }
  });

  // ---------- data ----------
  function awaitingPayment(o) {
    return isUnpaidOnline(o);
  }
  function newOrders() {
    return state.orders.filter(function (o) { return o.status === "new" && !awaitingPayment(o); });
  }
  function orderDueAt(o) {
    if (o.ready_at) return new Date(o.ready_at);
    if (o.pickup_type === "later" && o.pickup_at) return new Date(o.pickup_at);
    if (o.created_at) return new Date(new Date(o.created_at).getTime() + PREP_MINUTES * 60000);
    return null;
  }
  function progressOrders() {
    return state.orders.filter(function (o) {
      return o.status === "accepted" || o.status === "preparing" || o.status === "ready";
    }).sort(function (a, b) {
      return (orderDueAt(a) || 0) - (orderDueAt(b) || 0);
    });
  }
  function pendingBookings() { return state.bookings.filter(function (b) { return b.status === "pending"; }); }
  function upcomingBookings() {
    var today = todayNZ();
    return state.bookings.filter(function (b) {
      return b.status === "accepted" && b.booking_date >= today;
    }).sort(function (a, b) {
      var da = (a.booking_date || "") + "T" + String(a.booking_time || "");
      var db = (b.booking_date || "") + "T" + String(b.booking_time || "");
      if (da < db) return -1;
      if (da > db) return 1;
      return 0;
    });
  }
  function unseenBookings() {
    return pendingBookings().filter(function (b) { return state.seenBookings.indexOf(b.id) < 0; });
  }

  var refreshing = null, refreshAgain = false;
  function refresh() {
    if (!state.session) return Promise.resolve();
    if (refreshing) { refreshAgain = true; return refreshing; }
    var today = todayNZ();
    refreshing = Promise.all([
      sb.from("orders").select("*, order_items(*)")
        .in("status", ["new", "accepted", "preparing", "ready"])
        .or("payment_method.neq.online,payment_status.eq.paid")
        .order("created_at", { ascending: true }),
      sb.from("bookings").select("*")
        .or("status.eq.pending,and(status.eq.accepted,booking_date.gte." + today + ")")
        .order("booking_date", { ascending: true }).order("booking_time", { ascending: true }),
      sb.from("shop_settings").select("accepting_orders,pause_until,hours,closed_on,close_early_on,close_early_min").eq("id", 1).maybeSingle()
    ]).then(function (r) {
      if (r[0].error) throw r[0].error;
      if (r[1].error) throw r[1].error;
      state.orders = (r[0].data || []).filter(function (o) { return !isUnpaidOnline(o); });
      state.bookings = r[1].data || [];
      if (!r[2].error && r[2].data) applyShopSettings(r[2].data);
      state.loadedOnce = true;
      state.lastOk = Date.now();
      noteReachOk();
      render();
    }).catch(function (e) {
      noteReachFailed();
      if (e && /JWT|token/i.test(e.message || "")) sb.auth.refreshSession();
    }).then(function () {
      refreshing = null;
      if (refreshAgain) { refreshAgain = false; refresh(); }
    });
    return refreshing;
  }
  var refreshSoonTimer = null;
  function refreshSoon() { clearTimeout(refreshSoonTimer); refreshSoonTimer = setTimeout(refresh, 250); }

  function applyMenu(r) {
    if (r[0].error) throw r[0].error;
    state.menu = r[0].data || [];
    state.itemGroups = {};
    state.menu.forEach(function (m) { state.itemGroups[m.id] = m.option_groups || []; });
    state.groups = {};
    (r[1].data || []).forEach(function (g) { state.groups[g.key] = g.name; });
    renderMenu();
  }
  function fetchMenu() {
    return Promise.all([
      sb.from("menu_items").select("id,name,category,price_cents,option_groups,active,sold_out_on,sort").order("sort"),
      sb.from("option_groups").select("key,name")
    ]).then(applyMenu);
  }
  // Paint the list first; expire yesterday's sold-out marks in the background
  // and refresh. Waiting on expire_sold_out left this screen empty and laggy.
  function loadMenu() {
    if (state.menu && state.menu.length) renderMenu();
    return fetchMenu().then(function () {
      return sb.rpc("expire_sold_out").then(fetchMenu, function () { return null; });
    }).catch(function (e) { toast("Couldn't load the menu: " + errMsg(e), true); });
  }

  var subscribeRetry = null, reachFailedAt = 0, reachFailTimer = null;
  function subscribe() {
    if (state.channel) sb.removeChannel(state.channel);
    state.channel = sb.channel("shop-tablet")
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, refreshSoon)
      .on("postgres_changes", { event: "*", schema: "public", table: "bookings" }, refreshSoon)
      .subscribe(function (status) {
        state.live = status === "SUBSCRIBED";
        setConn();
        if (state.live) {
          if (subscribeRetry) { clearTimeout(subscribeRetry); subscribeRetry = null; }
          refreshSoon();
        } else if ((status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") && state.started && !subscribeRetry) {
          // Realtime dropped; polling keeps data fresh. Try the socket again shortly.
          subscribeRetry = setTimeout(function () {
            subscribeRetry = null;
            if (state.started && !state.live) subscribe();
          }, 2000);
        }
      });
  }
  function noteReachOk() {
    reachFailedAt = 0;
    if (reachFailTimer) { clearTimeout(reachFailTimer); reachFailTimer = null; }
  }
  function noteReachFailed() {
    if (!reachFailedAt) {
      reachFailedAt = Date.now();
      if (reachFailTimer) clearTimeout(reachFailTimer);
      reachFailTimer = setTimeout(function () { reachFailTimer = null; setConn(); }, 20000);
    }
    setConn();
  }
  function isUnreachable() {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    return !!(reachFailedAt && Date.now() - reachFailedAt >= 20000);
  }
  function setConn() {
    var c = $("conn");
    if (!c) return;
    // Show Live (or Not receiving orders) straight away, including while realtime is connecting.
    // "No internet" only after a real offline event or 20s of failed requests. No other status text.
    if (isUnreachable()) { c.className = "conn bad"; c.textContent = "No internet"; return; }
    if (!isAccepting()) { c.className = "conn bad"; c.textContent = "Not receiving orders"; return; }
    c.className = "conn ok"; c.textContent = "OPEN";
  }

  // ---------- rendering ----------
  function optionLines(it) {
    var opts = it.options || {}, keys = Object.keys(opts), order = state.itemGroups[it.menu_item_id] || [];
    keys.sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return keys.map(function (k) {
      var picks = Array.isArray(opts[k]) ? opts[k] : [], counts = {}, list = [];
      picks.forEach(function (p) { if (!(p in counts)) { counts[p] = 0; list.push(p); } counts[p]++; });
      if (!list.length) return "";
      var txt = list.map(function (p) { return esc(p) + (counts[p] > 1 ? " ×" + counts[p] : ""); }).join(", ");
      return '<div class="it-opt">' + esc(state.groups[k] || k) + ": " + txt + "</div>";
    }).join("");
  }

  function payText(o) {
    if (o.payment_method === "online") {
      return o.payment_status === "paid" ? '<span class="pay-paid">Paid online</span>'
        : "Pay online" + (o.payment_status === "failed" ? " (payment failed)" : o.payment_status === "unpaid" ? "" : ", not paid");
    }
    return o.payment_status === "paid" ? '<span class="pay-paid">Paid at the counter</span>' : "Pay at the counter";
  }

  var CHEVRON = '<svg class="chev" viewBox="0 0 24 24" width="52" height="52" aria-hidden="true"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var TABLE_ICON = '<svg class="type-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M2 7h20v3H2V7zm4.5 3h2.4v10H6.5V10zm10.1 0h2.4v10h-2.4V10z"/></svg>';
  var BAG_ICON = '<svg class="type-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M8 7V6a4 4 0 0 1 8 0v1h3v14H5V7h3zm2-1a2 2 0 0 1 4 0v1h-4V6z"/></svg>';
  var PEOPLE_ICON = '<svg class="people-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>';
  var PHONE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.8 3.5h3.1l.8 3.4-1.8 1.5a12.4 12.4 0 0 0 6.7 6.7l1.5-1.8 3.4.8v3.1c0 .8-.3 1.5-1.1 1.8A16.2 16.2 0 0 1 3.5 6.6c.3-.8 1-1.1 1.8-1.1z"/></svg>';
  var MAIL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" d="M3.5 6h17v12h-17V6z"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" d="M3.8 6.6L12 13.2 20.2 6.6"/></svg>';
  var BACK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M15 5l-8 7 8 7"/></svg>';
  var TICKS = '<svg class="ticks" viewBox="0 0 28 14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M1.6 7.4l3.8 3.8L13.2 2.4"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M11.6 7.4l3.8 3.8L23.2 2.4"/></svg>';

  function isUnpaidOnline(o) {
    return !!(o && o.payment_method === "online" && o.payment_status !== "paid");
  }
  function isUnpaidCounter(o) {
    if (!o || o.payment_method === "online") return false;
    if (o.payment_status === "paid" || o.status === "collected" || o.status === "cancelled") return false;
    return true;
  }
  function orderBands(o) {
    var bands = [];
    if (o && o.status !== "new") {
      var st = orderStatus(o);
      if (st) bands.push(st);
    }
    if (isUnpaidCounter(o)) bands.push({ text: "Not paid", kind: "bad" });
    return bands;
  }
  function orderStatus(o) {
    if (o.status === "new") return { text: "New", kind: "new" };
    if (o.status === "accepted" || o.status === "preparing" || o.status === "ready") return { text: "Accepted", kind: "ok" };
    if (o.status === "collected") return { text: "Picked up", kind: "ok" };
    if (o.status === "cancelled") return { text: "Cancelled", kind: "bad" };
    return { text: o.status, kind: "" };
  }
  function bookingStatus(b) {
    if (b.status === "pending") return { text: "New", kind: "new" };
    if (b.status === "accepted") return { text: "Accepted", kind: "ok" };
    if (b.status === "declined") return { text: "Declined", kind: "bad" };
    return { text: b.status, kind: "" };
  }
  function statusHtml(st, cls) {
    if (!st) return "";
    var ticks = st.kind === "ok" ? TICKS : "";
    return '<span class="' + cls + (st.kind ? " " + st.kind : "") + '">' + ticks + esc(st.text) + "</span>";
  }
  function orderDay(o) {
    var when = orderDueAt(o);
    return when ? dayShort(when) : "";
  }
  function weekdayShort(d) {
    var day = new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, weekday: "short" }).format(d instanceof Date ? d : new Date(d)).replace(/\./g, "");
    return day ? day.charAt(0).toUpperCase() + day.slice(1).toLowerCase() : "";
  }
  function isTodayNZ(d) {
    var p = nzParts(d instanceof Date ? d : new Date(d));
    return p.year + "-" + p.month + "-" + p.day === todayNZ();
  }
  function dueLabel(when) {
    if (!when) return "";
    var dt = when instanceof Date ? when : new Date(when);
    var time = fmtTime(dt);
    if (!time) return "";
    var p = {};
    new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, weekday: "short", day: "numeric", month: "short" })
      .formatToParts(dt).forEach(function (x) { p[x.type] = x.value; });
    var wk = weekdayShort(dt) || (p.weekday || "");
    return "Due " + wk + " " + (p.day || "") + " " + (p.month || "") + ", " + time;
  }
  function orderDue(o) {
    var when = orderDueAt(o);
    return when ? dueLabel(when) : "";
  }
  function bookingDue(b) {
    return dueLabel(bookingDateTime(b));
  }

  function payShort(o) {
    if (o.payment_status === "paid") return { text: "Paid", paid: true };
    if (o.payment_method === "counter" && o.status === "collected") return { text: "Paid", paid: true };
    return { text: "Not paid", paid: false };
  }
  function dueLine(due, pay) {
    if (!due && !pay) return "";
    var html = '<span class="s-due">';
    if (due) {
      var cut = due.lastIndexOf(", ");
      if (cut > 0) html += '<span class="s-due-date">' + esc(due.slice(0, cut + 1)) + "</span> " +
        '<span class="s-due-time">' + esc(due.slice(cut + 2)) + "</span>";
      else html += '<span class="s-due-text">' + esc(due) + "</span>";
    }
    if (pay) html += (due ? " " : "") + '<span class="s-pay-bit">' + (due ? '<span class="s-pay-sep">· </span>' : "") +
      '<span class="s-pay' + (pay.paid ? " ok" : " bad") + '">' + esc(pay.text) + "</span></span>";
    return html + "</span>";
  }
  function summary(id, icon, day, name, st, rightHtml, due, acts, pay) {
    var mid = '<span class="s-icon">' + icon + '<span class="s-day">' + esc(day) + "</span></span>" +
      '<span class="s-mid"><span class="s-name">' + esc(name) + "</span>" +
      dueLine(due, pay) +
      statusHtml(st, "s-status") + "</span>" +
      '<span class="s-right">' + rightHtml + "</span>";
    if (acts) {
      return '<div class="top"><button type="button" class="sum" data-act="expand" data-id="' + id + '">' + mid + "</button>" + acts + "</div>";
    }
    return '<button type="button" class="top" data-act="expand" data-id="' + id + '" aria-label="Show details">' +
      '<span class="sum">' + mid + "</span>" +
      '<span class="chev-btn" aria-hidden="true">' + CHEVRON + "</span></button>";
  }

  function kv(label, valueHtml, extra) {
    return '<div class="kv' + (extra ? " " + extra : "") + '"><span class="kv-l">' + esc(label) + '</span><span class="kv-v">' + valueHtml + "</span></div>";
  }
  function customerBlock(name, phone, email) {
    return '<div class="cust"><div class="cust-name">' + esc(name) + "</div>" +
      (phone ? '<a class="cust-line" href="' + esc(telHref(phone)) + '">' + PHONE_ICON + "<span>" + esc(displayPhone(phone)) + "</span></a>" : "") +
      (email ? '<div class="cust-line">' + MAIL_ICON + "<span>" + esc(email) + "</span></div>" : "") +
      "</div>";
  }
  function statusBand(st) {
    if (!st) return "";
    var ticks = st.kind === "ok" ? TICKS : "";
    return '<div class="status-band ' + (st.kind || "") + '">' + ticks + esc(st.text) + "</div>";
  }
  function statusBands(st) {
    if (!st) return "";
    var list = Array.isArray(st) ? st : [st];
    return list.map(statusBand).join("");
  }
  function detailShell(title, pill, st, body, actions) {
    var bands = statusBands(st);
    return '<div class="detail-screen">' +
      (bands ? '<div class="detail-head"><div class="detail-titles no-back">' + bands + "</div></div>" : "") +
      '<div class="detail-body">' + body + "</div>" +
      (actions ? '<div class="detail-actions">' + actions + "</div>" : "") +
      "</div>";
  }
  function noteHtml(label, text) {
    if (!text) return "";
    return '<div class="order-note">' + esc(label) + ": " + esc(text) + "</div>";
  }
  function itemList(o) {
    var items = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; });
    return '<ul class="items">' + items.map(function (it) {
      return "<li><div class=\"it-top\"><span class=\"it-name\">" + it.qty + " × " + esc(it.name) +
        "</span><span class=\"it-price\">" + money(it.line_cents) + "</span></div>" + optionLines(it) +
        (it.note ? '<div class="it-note">Note: ' + esc(it.note) + "</div>" : "") + "</li>";
    }).join("") + "</ul>";
  }
  function acceptDecline(kind, id) {
    var d = kind === "booking" ? "bk-decline" : "decline";
    var a = kind === "booking" ? "bk-accept" : "accept";
    var o = kind === "order" ? findOrder(id) : null;
    var html = '<div class="ue-card-actions detail-btns">' +
      '<button type="button" class="ue-btn ue-btn-ghost" data-act="' + d + '" data-id="' + id + '" aria-label="Decline">Decline</button>';
    if (!isUnpaidOnline(o)) html += '<button type="button" class="ue-btn ue-btn-accept" data-act="' + a + '" data-id="' + id + '" aria-label="Accept">Accept</button>';
    return html + "</div>";
  }

  function isTomorrowNZ(d) {
    var p = nzParts(d instanceof Date ? d : new Date(d));
    var parts = todayNZ().split("-");
    var next = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]) + 1));
    var y = next.getUTCFullYear();
    var m = String(next.getUTCMonth() + 1);
    var day = String(next.getUTCDate());
    if (m.length < 2) m = "0" + m;
    if (day.length < 2) day = "0" + day;
    return p.year + "-" + p.month + "-" + p.day === y + "-" + m + "-" + day;
  }
  function glanceWhen(d) {
    if (!d) return "";
    var dt = d instanceof Date ? d : new Date(d);
    var time = fmtTime(dt);
    if (!time) return "";
    if (isTodayNZ(dt)) return time;
    if (isTomorrowNZ(dt)) return "Tomorrow " + time;
    return weekdayShort(dt) + " " + time;
  }
  function glanceDue(o) {
    var when = orderDueAt(o);
    return when ? glanceWhen(when) : "";
  }
  function glanceRemain(o) {
    var when = orderDueAt(o);
    if (!when) return null;
    var mins = Math.round((when.getTime() - Date.now()) / 60000);
    if (mins > 0) return { text: "(+" + mins + " min)", late: false };
    if (mins < 0) return { text: "(" + (-mins) + " min late)", late: true };
    return { text: "(+0 min)", late: false };
  }
  function glanceDueHtml(o) {
    var remain = glanceRemain(o);
    var html = '<span class="glance-due">' + esc(glanceDue(o)) + "</span>";
    if (remain) {
      html += '<span class="glance-remain' + (remain.late ? " is-late" : "") + '">' + esc(remain.text) + "</span>";
    }
    return html;
  }
  function itemsSummary(o) {
    var items = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; });
    return items.map(function (it) { return (Number(it.qty) || 1) + " × " + it.name; }).join(", ");
  }
  function fulfillShort(o) {
    return (o && (o.fulfillment === "delivery" || o.pickup_type === "delivery")) ? "Delivery" : "Pickup";
  }
  function glancePay(o) {
    if (o.payment_status === "paid") return "Paid";
    if (o.payment_method === "online") return o.payment_status === "paid" ? "Paid" : "Pay online";
    return "Pay at the counter";
  }
  function cardKind(o) {
    if (!o) return "new";
    if (o.status === "new") return "new";
    if (o.status === "collected" || o.status === "cancelled") return "done";
    return "prep";
  }
  function cardStatusLabel(o) {
    if (o.status === "collected") return "Picked up";
    if (o.status === "cancelled") return "Cancelled";
    var k = cardKind(o);
    if (k === "new") return "New";
    return "Accepted";
  }
  function itemCountLabel(o) {
    var items = o.order_items || [];
    var n = items.reduce(function (s, it) { return s + (Number(it.qty) || 1); }, 0);
    return n + (n === 1 ? " item" : " items");
  }
  function cardItemLines(o) {
    var items = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; });
    if (!items.length) return "";
    var text = items.map(function (it) {
      return (Number(it.qty) || 1) + " × " + it.name;
    }).join(", ");
    return '<div class="ue-items">' + esc(text) + "</div>";
  }
  function cardMetaLine(o) {
    var pay = (isUnpaidCounter(o) || isUnpaidOnline(o)) ? "Not paid" : glancePay(o);
    return esc(pay);
  }
  function cardDueBlock(o) {
    return '<div class="ue-card-due">' + glanceDueHtml(o) + "</div>";
  }
  function cardActions(o) {
    if (!o) return "";
    if (isUnpaidOnline(o)) return "";
    if (o.status === "new") {
      return '<div class="ue-card-actions">' +
        '<button type="button" class="ue-btn ue-btn-ghost" data-act="change-time" data-id="' + o.id + '">Change time</button>' +
        '<button type="button" class="ue-btn ue-btn-accept" data-act="accept" data-id="' + o.id + '">Accept</button></div>';
    }
    if (o.status === "accepted" || o.status === "preparing" || o.status === "ready") {
      return '<div class="ue-card-actions">' +
        '<button type="button" class="ue-btn ue-btn-ready" data-act="collect" data-id="' + o.id + '">Picked up</button></div>';
    }
    return "";
  }
  // ===== Mock-up v2: board cards =====
  var B_CHECK = '<svg class="bc-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var B_DOT = '<svg class="bc-ico bc-ico-dot" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg>';
  function bMins(o) {
    var when = orderDueAt(o);
    return when ? Math.round((when.getTime() - Date.now()) / 60000) : null;
  }
  function bSpan(m) {
    m = Math.abs(m);
    if (m >= 60) { var h = Math.floor(m / 60), r = m % 60; return h + " h" + (r ? " " + r + " min" : ""); }
    return m + " min";
  }
  function bWhen(o) {
    var when = orderDueAt(o);
    if (!when) return "";
    if (o.status === "collected" || o.status === "cancelled" || o.status === "declined") {
      var t = todayNZ().split("-");
      var y = new Date(Date.UTC(Number(t[0]), Number(t[1]) - 1, Number(t[2]) - 1)).toISOString().slice(0, 10);
      var p = nzParts(when);
      var day = p.year + "-" + p.month + "-" + p.day;
      var text;
      if (isTodayNZ(when)) text = "Today " + fmtTime(when);
      else if (day === y) text = "Yesterday " + fmtTime(when);
      else text = fmtStamp(when);
      return '<span class="bc-history-when">' + esc(text) + "</span>";
    }
    var m = bMins(o);
    var rem = m > 0 ? '<span class="bc-remain"><span class="bc-rn">' + esc(bSpan(m)) + '</span><span class="bc-rt"> to go</span></span>'
      : m < 0 ? '<span class="bc-remain is-late"><span class="bc-rn">' + esc(bSpan(m)) + '</span><span class="bc-rt"> late</span></span>'
      : '<span class="bc-remain"><span class="bc-rn">0 min</span><span class="bc-rt"> to go</span></span>';
    return '<span class="bc-clock">' + esc(glanceWhen(when)) + "</span>" + rem;
  }
  function bItems(o) {
    var items = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; });
    if (!items.length) return "";
    var shown = items.slice(0, 3);
    var html = '<ul class="bc-items">' + shown.map(function (it) {
      return "<li><span class=\"bc-q\">" + (Number(it.qty) || 1) + " ×</span> " + esc(it.name) + "</li>";
    }).join("");
    if (items.length > 3) html += '<li class="bc-more">+ ' + (items.length - 3) + " more</li>";
    return html + "</ul>";
  }
  function bNotes(o) {
    var n = [];
    if (o.notes) n.push(o.notes);
    (o.order_items || []).forEach(function (it) { if (it.note) n.push(it.name + ": " + it.note); });
    return n.length ? '<div class="bc-note"><span class="bc-note-l">Note</span> ' + esc(n.join(" · ")) + "</div>" : "";
  }
  function bPayChip(o) {
    var unpaid = isUnpaidCounter(o) || isUnpaidOnline(o);
    if (unpaid) return '<span class="bc-chip bc-pay is-unpaid">' + B_DOT + "Not paid</span>";
    return '<span class="bc-chip bc-pay is-paid">' + B_CHECK + (o.payment_method === "online" ? "Paid online" : "Paid") + "</span>";
  }
  function glanceOrderCard(o) {
    var kind = cardKind(o);
    var isNew = o.status === "new";
    var chips = '<span class="bc-chip bc-status">' + esc(isNew ? "New order" : cardStatusLabel(o)) + "</span>";
    if (isNew) {
      chips += (isAsapOrder(o) ? '<span class="bc-chip bc-asked is-asap">ASAP</span>' : '<span class="bc-chip bc-asked">For ' + esc(glanceWhen(new Date(o.pickup_at))) + "</span>");
    }
    var right = bPayChip(o) + '<span class="bc-total">' + esc(money(o.total_cents)) + "</span>";
    var acts = cardActions(o);
    return '<article class="bc bc-' + (kind === "prep" ? "prog" : kind) + '">' +
      '<button type="button" class="bc-body" data-act="expand" data-id="' + o.id + '" aria-label="' + esc(o.customer_name || "Order") + '">' +
      '<span class="bc-chips"><span class="bc-chips-l">' + chips + '</span><span class="bc-chips-r">' + right + "</span></span>" +
      '<span class="bc-main"><span class="bc-who"><span class="bc-name">' + esc(o.customer_name) + "</span>" +
      (isNew ? bItems(o) + bNotes(o) : "") + '</span><span class="bc-when">' + bWhen(o) + "</span></span>" +
      "</button>" +
      (acts ? acts.replace('class="ue-card-actions"', 'class="bc-actions"') : "") +
      "</article>";
  }
  function glanceBookingCard(b) {
    var isNew = b.status === "pending";
    var when = glanceWhen(bookingDateTime(b));
    var ppl = (b.party_size || 0) + (b.party_size === 1 ? " person" : " people");
    var st = bookingStatus(b);
    var actions = "";
    if (isNew) {
      actions = '<div class="bc-actions">' +
        '<button type="button" class="ue-btn ue-btn-ghost" data-act="bk-decline" data-id="' + b.id + '">Decline</button>' +
        '<button type="button" class="ue-btn ue-btn-accept" data-act="bk-accept" data-id="' + b.id + '">Accept</button></div>';
    }
    return '<article class="bc bc-book' + (isNew ? " is-pending" : "") + '">' +
      '<button type="button" class="bc-body" data-act="expand" data-id="' + b.id + '" aria-label="' + esc(b.name || "Booking") + '">' +
      '<span class="bc-chips"><span class="bc-chips-l"><span class="bc-chip bc-status">' + esc(st.text) + '</span><span class="bc-chip bc-kind">Booking</span></span><span class="bc-chips-r"><span class="bc-chip bc-kind">' + esc(ppl) + "</span></span></span>" +
      '<span class="bc-main"><span class="bc-who"><span class="bc-name">' + esc(b.name) + '</span></span><span class="bc-when"><span class="bc-clock">' + esc(when) + "</span></span></span>" +
      "</button>" + actions + "</article>";
  }

  function dueCard(o) {
    return glanceOrderCard(o);
  }

  function isAsapOrder(o) {
    return !!(o && !(o.pickup_type === "later" && o.pickup_at));
  }
  // True when this was an ASAP order accepted with no extra wait (ready_at ≈ accepted_at).
  // Staff screens must still show the clock time, not the word ASAP.
  function isAsapDue(o) {
    if (!isAsapOrder(o)) return false;
    if (!o.ready_at) return true;
    if (!o.accepted_at) return false;
    var ready = new Date(o.ready_at).getTime();
    var acc = new Date(o.accepted_at).getTime();
    if (isNaN(ready) || isNaN(acc)) return false;
    return Math.abs(ready - acc) < 60000;
  }
  // ASAP due time is always 15 minutes after the order was placed.
  function earliestDue(o) {
    var start = o && o.created_at ? new Date(o.created_at).getTime() : Date.now();
    return start + PREP_MINUTES * 60000;
  }
  function currentDue(o) {
    if (o && state.pendingDue && state.pendingDueId === o.id) return new Date(state.pendingDue);
    if (o && o.status === "new" && isAsapOrder(o)) return new Date(earliestDue(o));
    return orderDueAt(o);
  }
  function prepMinsFromPlaced(o) {
    var when = currentDue(o);
    var start = o && o.created_at ? new Date(o.created_at).getTime() : Date.now();
    if (!when) return PREP_MINUTES;
    return Math.round((when.getTime() - start) / 60000);
  }
  function dueMinsFromNow(o) {
    var when = currentDue(o);
    if (!when) return PREP_MINUTES;
    return Math.round((when.getTime() - Date.now()) / 60000);
  }
  function readyFloorMs() {
    return Date.now() + 5 * 60000;
  }
  function defaultPendingDue(o) {
    var floor = readyFloorMs();
    var ms;
    if (isAsapOrder(o)) ms = Date.now() + PREP_MINUTES * 60000;
    else {
      var d = orderDueAt(o);
      ms = d ? d.getTime() : Date.now() + PREP_MINUTES * 60000;
    }
    return ms < floor ? floor : ms;
  }
  function askedForLabel(o) {
    if (isAsapOrder(o)) return "ASAP";
    if (!o || !o.pickup_at) return "ASAP";
    var day = incDayLabel(new Date(o.pickup_at));
    return (day ? day + " " : "") + fmtTime(o.pickup_at);
  }
  function atDueFloor(o) {
    var when = currentDue(o);
    if (!when) return true;
    return when.getTime() <= readyFloorMs() + 500;
  }
  function originalDue(o) {
    if (o && o.status === "new" && isAsapOrder(o)) return new Date(earliestDue(o));
    return orderDueAt(o);
  }
  // Order-page heading: "11:15 (+66 min)", "11:15 (now)", "11:15 (-5 min)". Clock time without am/pm.
  function fmtClock12(d) {
    return fmtTime(d).replace(/\s*[ap]m$/i, "");
  }
  function dueHeroLine(when, rem) {
    return fmtClock12(when) + " " + (rem > 0 ? "(+" + rem + " min)" : rem < 0 ? "(" + rem + " min)" : "(now)");
  }
  function dueHero(o) {
    var when = currentDue(o);
    if (!when) return "";
    var rem = dueMinsFromNow(o);
    return '<div class="due-hero"><div class="due-hero-line">' + esc(dueHeroLine(when, rem)) + "</div></div>";
  }
  function slimCustomer(o) {
    var html = '<div class="incoming-cust"><div class="incoming-type">' + esc(fulfillShort(o)) + "</div>";
    if (o.phone) {
      html += '<a class="incoming-phone" href="' + esc(telHref(o.phone)) + '">' + esc(displayPhone(o.phone)) + "</a>";
    }
    return html + "</div>";
  }
  function acceptMinutes(o) {
    if (o.pickup_type === "later" && o.pickup_at && !(state.pendingDue && state.pendingDueId === o.id)) {
      return null;
    }
    // Pass minutes from now until the shown due time (placed + 15 for ASAP,
    // or the adjusted time) so the accept email matches the screen.
    var n = dueMinsFromNow(o);
    if (n < 1) n = 1;
    if (n > 300) n = 300;
    return n;
  }
  // ===== v249: fullscreen incoming-order screen =====
  var incSeen = {}, incDismissed = {}, incPrimed = false;
  function incomingQueue() {
    return newOrders().slice().sort(function (a, b) {
      var ca = a.created_at ? new Date(a.created_at).getTime() : 0;
      var cb = b.created_at ? new Date(b.created_at).getTime() : 0;
      return ca - cb;
    });
  }
  function isIncomingOpen() {
    if (!state.incoming) return false;
    var o = findOrder(state.incoming);
    return !!(o && o.status === "new");
  }
  function openIncoming(id) {
    var o = findOrder(id);
    if (!o || o.status !== "new") return;
    if (state.incoming && String(state.incoming) === String(id)) return;
    state.incoming = o.id;
    clearIncomingState();
    state.pendingDue = defaultPendingDue(o);
    state.pendingDueId = o.id;
  }
  // Staff left the incoming screen: don't pop these same orders again until a newer one arrives.
  function dismissIncoming() {
    incomingQueue().forEach(function (o) { incDismissed[o.id] = true; });
    state.incoming = null;
    clearIncomingState();
  }
  function syncIncoming() {
    if (!state.started || !state.loadedOnce) return;
    var q = incomingQueue();
    var arrived = false;
    q.forEach(function (o) {
      if (!incSeen[o.id]) {
        incSeen[o.id] = true;
        if (incPrimed) arrived = true;
      }
    });
    incPrimed = true;
    if (arrived) incDismissed = {};
    if (state.incoming) {
      var cur = findOrder(state.incoming);
      if (cur && cur.status === "new") return;
      state.incoming = null; // accepted or declined elsewhere
    }
    for (var i = 0; i < q.length; i++) {
      if (!incDismissed[q[i].id]) { openIncoming(q[i].id); return; }
    }
  }
  function incDateLabel(d) {
    var p = {};
    new Intl.DateTimeFormat("en-NZ", { timeZone: TZ, day: "numeric", month: "short" })
      .formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
    return weekdayShort(d) + " " + p.day + " " + p.month;
  }
  function incDayLabel(d) {
    if (!d || isTodayNZ(d)) return "";
    if (isTomorrowNZ(d)) return "Tomorrow";
    return incDateLabel(d);
  }
  function incDuration(mins) {
    if (mins < 60) return mins + " min";
    var h = Math.floor(mins / 60), m = mins % 60;
    return (h + " h" + (m ? " " + m + " min" : "")).replace(/ /g, "\u00a0");
  }
  function incDayNumber(d) {
    var p = nzParts(d);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86400000;
  }
  function incTimeParts(o, override) {
    var when = override || currentDue(o);
    var mins = when ? Math.max(0, Math.round((when.getTime() - Date.now()) / 60000)) : 0;
    var clock = when ? fmtTime(when) : "";
    var day = when ? incDayLabel(when) : "";
    if (isAsapOrder(o)) return { big: incDuration(mins), sub: clock ? "at " + (day ? day + " " : "") + clock : "", clock: clock };
    var days = when ? Math.round(incDayNumber(when) - incDayNumber(new Date())) : 0;
    var duration;
    if (days >= 2) {
      duration = "in\u00a0" + days + "\u00a0days";
    } else duration = "in\u00a0" + incDuration(mins);
    return { big: clock, sub: (day ? day + " · " : "") + duration, clock: clock };
  }
  var incResizeObserver = null, incObservedTime = null;
  function fitIncomingTime(el) {
    if (!el) return;
    var box = el.querySelector(".inc-time");
    if (!box) return;
    var available = box.clientWidth;
    if (available <= 0) return;
    [".inc-big", ".inc-sub"].forEach(function (sel) {
      var node = box.querySelector(sel);
      if (!node) return;
      node.style.removeProperty("font-size");
      node.style.removeProperty("white-space");
      var size = parseFloat(getComputedStyle(node).fontSize);
      var range = document.createRange();
      function width() {
        range.selectNodeContents(node);
        return range.getBoundingClientRect().width;
      }
      var w = width();
      if (w > available - 1) {
        size = Math.max(1, Math.floor(size * Math.max(1, available - 2) / w * 10) / 10);
        node.style.fontSize = size + "px";
        if (sel === ".inc-sub" && size < 18 && /\s/.test(node.textContent)) {
          node.style.fontSize = "18px";
          node.style.whiteSpace = "normal";
          if (width() <= available + 1 && node.scrollWidth <= available + 1) return;
          node.style.fontSize = size + "px";
          node.style.whiteSpace = "nowrap";
        }
        for (var i = 0; i < 20 && width() > available && size > 1; i++) {
          size = Math.max(1, size - 1);
          node.style.fontSize = size + "px";
        }
      }
    });
  }
  function watchIncomingTime(el) {
    var box = el && el.querySelector(".inc-time");
    if (box !== incObservedTime && incResizeObserver) {
      incResizeObserver.disconnect();
      incObservedTime = null;
    }
    if (box && window.ResizeObserver && box !== incObservedTime) {
      if (!incResizeObserver) {
        incResizeObserver = new ResizeObserver(function () {
          if (incObservedTime) fitIncomingTime(incObservedTime.closest(".inc"));
        });
      }
      incObservedTime = box;
      incResizeObserver.observe(box);
      incResizeObserver.observe(el);
    }
    fitIncomingTime(el);
  }
  window.addEventListener("resize", function () {
    requestAnimationFrame(function () {
      var root = $("order-detail");
      var el = root && root.querySelector(".inc");
      if (el) fitIncomingTime(el);
    });
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      var root = $("order-detail");
      var el = root && root.querySelector(".inc");
      if (el) fitIncomingTime(el);
    });
  }

  // ===== v253: keypad time entry =====
  var incClockFmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  function incClockParts(d) {
    var p = {};
    incClockFmt.formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
    return {
      hour: Number(p.hour) % 24,
      minute: Number(p.minute),
      wall: Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute))
    };
  }
  function incLocalTimes(day, hour, minute) {
    var wall = day * 86400000 + (hour * 60 + minute) * 60000;
    var offsets = [], found = [];
    [-86400000, 0, 86400000].forEach(function (delta) {
      var probe = wall + delta;
      var off = incClockParts(new Date(probe)).wall - probe;
      if (offsets.indexOf(off) < 0) offsets.push(off);
    });
    offsets.forEach(function (off) {
      var t = wall - off;
      if (incClockParts(new Date(t)).wall === wall && found.indexOf(t) < 0) found.push(t);
    });
    return found.sort(function (a, b) { return a - b; });
  }
  function incKeypad(o) {
    if (!state.incKeypad || String(state.incKeypad.id) !== String(o.id)) {
      var p = !isAsapOrder(o) ? incClockParts(new Date(o.pickup_at)) : null;
      state.incKeypad = { id: o.id, edited: false, digits: "", meridiem: p && p.hour >= 12 ? "pm" : "am" };
    }
    return state.incKeypad;
  }
  function incOriginalDigits(o) {
    if (isAsapOrder(o)) {
      var d = currentDue(o);
      return String(d ? Math.max(0, Math.round((d.getTime() - Date.now()) / 60000)) : 0);
    }
    var p = incClockParts(new Date(o.pickup_at));
    return String(p.hour % 12 || 12) + String(p.minute).padStart(2, "0");
  }
  function incKeypadView(o) {
    var k = incKeypad(o), now = Date.now();
    var asap = isAsapOrder(o);
    var v = { big: "", sub: "", error: "", invalid: false, minutes: null, meridiem: k.meridiem };
    var when = null, unchanged = false;
    function scheduledParts(d) {
      return incTimeParts({ id: null, status: "new", pickup_type: "later", pickup_at: d.toISOString() }, d);
    }
    if (asap) {
      if (!k.edited) {
        when = currentDue(o);
        var initial = incTimeParts(o);
        v.big = initial.big;
        v.sub = initial.sub;
        v.minutes = when ? Math.max(0, Math.round((when.getTime() - now) / 60000)) : 0;
      } else if (k.digits !== "") {
        v.minutes = Number(k.digits);
        when = new Date(Math.floor(now / 60000) * 60000 + v.minutes * 60000);
        var edited = incTimeParts(o, when);
        v.big = v.minutes + " min";
        v.sub = edited.sub;
      }
      if (!k.edited && !v.minutes || k.edited && (!k.digits || !v.minutes)) {
        v.invalid = true;
        if (k.edited && k.digits === "") { v.big = "–"; v.sub = ""; }
        else v.error = "red";
        return v;
      }
    } else {
      var asked = new Date(o.pickup_at);
      if (!k.edited) {
        when = asked;
        unchanged = true;
      } else if (k.digits === "") {
        v.big = "–";
        v.invalid = true;
        return v;
      } else {
        var padded = k.digits.padStart(3, "0");
        var hour = Number(padded.slice(0, -2));
        var minute = Number(padded.slice(-2));
        if (hour < 1 || hour > 12 || minute > 59) {
          v.big = hour + ":" + padded.slice(-2) + " " + k.meridiem;
          v.sub = "Invalid time";
          v.error = "red";
          v.invalid = true;
          return v;
        }
        var h24 = hour % 12 + (k.meridiem === "pm" ? 12 : 0);
        var day = incDayNumber(asked);
        var today = incDayNumber(new Date(now));
        // Use the customer's day. Only if that whole day has passed, look for the next occurrence.
        if (day < today) day = today;
        var times = incLocalTimes(day, h24, minute);
        if (times.indexOf(asked.getTime()) >= 0) {
          when = asked;
        } else if (times.length) {
          when = new Date(times[0]);
        }
        if (incDayNumber(asked) < today && (!when || when.getTime() <= now)) {
          for (var i = 1; i <= 2; i++) {
            var later = incLocalTimes(day + i, h24, minute);
            if (later.length && later[0] > now) { when = new Date(later[0]); break; }
          }
        }
        if (!when) {
          v.big = hour + ":" + padded.slice(-2) + " " + k.meridiem;
          v.sub = "Invalid time";
          v.error = "red";
          v.invalid = true;
          return v;
        }
        unchanged = when.getTime() === asked.getTime();
      }
      var parts = scheduledParts(when);
      v.big = parts.big;
      v.sub = parts.sub;
      if (when.getTime() <= now) {
        v.sub = "This time has passed";
        v.error = "red";
        v.invalid = true;
        return v;
      }
      if (unchanged) {
        v.minutes = null;
        return v;
      }
      // The database sets ready time from the start of the current minute.
      v.minutes = Math.round((when.getTime() - Math.floor(now / 60000) * 60000) / 60000);
    }
    var created = o.created_at ? new Date(o.created_at).getTime() : now;
    var limit = created + 300 * 60000;
    if (v.minutes > 300 || (when && when.getTime() > limit)) {
      v.sub = "Can't set more than 5 hours ahead";
      v.error = "red";
      v.invalid = true;
    }
    return v;
  }
  function incKeyMarkup(o) {
    function key(value, label, aria, extra) {
      return '<button type="button" class="inc-key' + (extra || "") + '" data-act="inc-key" data-key="' + value +
        '" data-id="' + o.id + '"' + (aria ? ' aria-label="' + aria + '"' : "") + '>' + label + "</button>";
    }
    var html = "";
    if (!isAsapOrder(o)) {
      var k = incKeypad(o);
      html += '<div class="inc-meridiem" role="group" aria-label="am or pm">' +
        ["am", "pm"].map(function (m) {
          return '<button type="button" class="inc-key' + (k.meridiem === m ? " is-selected" : "") +
            '" data-act="inc-key" data-key="' + m + '" data-id="' + o.id + '" aria-pressed="' +
            (k.meridiem === m ? "true" : "false") + '">' + m + "</button>";
        }).join("") + "</div>";
    }
    html += '<div class="inc-keypad" role="group" aria-label="' + (isAsapOrder(o) ? "Enter minutes" : "Enter time") + '">';
    [1,2,3,4,5,6,7,8,9].forEach(function (n) { html += key(String(n), String(n)); });
    html += key("back", "⌫", "Backspace") + key("0", "0") + key("clear", "C", "Clear");
    return html + "</div>";
  }
  function pressIncKey(o, key) {
    if (!o || o.status !== "new" || acceptBusyId) return;
    ensurePendingDue(o);
    var k = incKeypad(o);
    var asap = isAsapOrder(o);
    if (key === "am" || key === "pm") {
      if (asap) return;
      if (k.meridiem === key) return patchIncoming(o);
      if (!k.edited) {
        // Changing only am/pm keeps the customer's clock digits until a new digit is typed.
        k.digits = incOriginalDigits(o);
        k.edited = true;
        k.replaceDigits = true;
      }
      k.meridiem = key;
    } else if (key === "clear") {
      k.edited = true;
      k.digits = "";
      k.replaceDigits = false;
    } else if (key === "back") {
      if (!k.edited) {
        k.digits = incOriginalDigits(o);
        k.edited = true;
      }
      k.digits = k.digits.slice(0, -1);
      k.replaceDigits = false;
    } else if (/^[0-9]$/.test(key)) {
      if (!k.edited || k.replaceDigits) {
        k.digits = "";
        k.edited = true;
        k.replaceDigits = false;
      }
      if (asap) {
        if (k.digits === "0") k.digits = "";
        if (k.digits.length < 3) k.digits += key;
      } else if (k.digits.length < 4) {
        k.digits += key;
      }
    }
    patchIncoming(o);
  }

  function incomingScreen(o) {
    ensurePendingDue(o);
    var q = incomingQueue();
    var idx = -1;
    q.forEach(function (x, i) { if (String(x.id) === String(o.id)) idx = i; });
    var chips = '<span class="bc-chip bc-status">New order</span>' +
      (isAsapOrder(o) ? '<span class="bc-chip bc-asked is-asap">ASAP</span>' : '<span class="bc-chip bc-asked">For ' + esc(glanceWhen(new Date(o.pickup_at))) + "</span>");
    var count = q.length > 1 && idx >= 0 ? '<span class="inc-count">' + (idx + 1) + " of " + q.length + "</span>" : "";
    var phone = o.phone ? '<a class="inc-phone" href="' + esc(telHref(o.phone)) + '">' + PHONE_ICON + "<span>" + esc(displayPhone(o.phone)) + "</span></a>" : "";
    var tp = incKeypadView(o);
    var left = '<section class="inc-left">' +
      '<div class="inc-scroll">' +
        '<div class="inc-chips"><span class="inc-chips-l">' + chips + '</span><span class="inc-chips-r">' + bPayChip(o) +
          '<span class="inc-total">' + esc(money(o.total_cents)) + "</span>" + count + "</span></div>" +
        '<div class="inc-who"><div class="inc-name">' + esc(o.customer_name || "Customer") + "</div>" + phone + "</div>" +
        itemList(o) + noteHtml("Order note", o.notes) +
      "</div></section>";
    var right = '<section class="inc-right">' +
      '<div class="inc-adjust">' +
        '<div class="inc-asked">Customer asked for ' + esc(askedForLabel(o)) + "</div>" +
        '<div class="inc-time' + (tp.error ? " is-error" : "") + '" aria-live="polite"><div class="inc-big">' + esc(tp.big) + '</div><div class="inc-sub">' + esc(tp.sub) + "</div></div>" +
        incKeyMarkup(o) +
      "</div>" +
      '<div class="inc-acts">' +
        '<button type="button" class="inc-accept" data-act="accept-time" data-id="' + o.id + '"' + (tp.invalid ? " disabled" : "") + '>Accept</button>' +
        '<button type="button" class="inc-decline" data-act="decline" data-id="' + o.id + '">Decline</button>' +
      "</div></section>";
    return '<div class="inc' + (isAsapOrder(o) ? " inc-asap" : " inc-later") + '" data-id="' + o.id + '">' + left + right + "</div>";
  }
  function patchIncoming(o) {
    var root = $("order-detail");
    var el = root && root.querySelector(".inc");
    if (!el || String(el.getAttribute("data-id")) !== String(o.id)) { paintedIncomingKey = null; return; }
    var tp = incKeypadView(o);
    var big = el.querySelector(".inc-big"), sub = el.querySelector(".inc-sub");
    if (big && big.textContent !== tp.big) big.textContent = tp.big;
    if (sub && sub.textContent !== tp.sub) sub.textContent = tp.sub;
    var time = el.querySelector(".inc-time");
    if (time) time.classList.toggle("is-error", !!tp.error);
    var asked = el.querySelector(".inc-asked");
    var askedText = "Customer asked for " + askedForLabel(o);
    if (asked && asked.textContent !== askedText) asked.textContent = askedText;
    Array.prototype.forEach.call(el.querySelectorAll(".inc-meridiem .inc-key"), function (b) {
      var selected = b.dataset.key === tp.meridiem;
      b.classList.toggle("is-selected", selected);
      b.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    var accept = el.querySelector(".inc-accept");
    if (accept) accept.disabled = !!tp.invalid || !!acceptBusyId;
    watchIncomingTime(el);
  }
  var paintedIncomingKey = null;
  function paintIncoming(o, detailEl) {
    var key = [o.id, o.updated_at, o.notes, incomingQueue().length, incomingQueue().map(function (x) { return x.id; }).join(",")].join("|");
    if (paintedIncomingKey === key && detailEl.querySelector(".inc")) { patchIncoming(o); return; }
    var prev = detailEl.querySelector(".inc-scroll");
    var top = prev && detailEl.querySelector(".inc") && String(detailEl.querySelector(".inc").getAttribute("data-id")) === String(o.id) ? prev.scrollTop : 0;
    paintedIncomingKey = key;
    detailEl.innerHTML = incomingScreen(o);
    watchIncomingTime(detailEl.querySelector(".inc"));
    var sc = detailEl.querySelector(".inc-scroll");
    if (sc && top) sc.scrollTop = top;
  }

  function clearIncomingState() {
    state.incKeypad = null;
    state.changingTime = false;
    state.timeSet = false;
    state.pendingDue = null;
    state.pendingDueId = null;
    state.pendingDueSaved = null;
  }
  function ensurePendingDue(o) {
    if (!o) return;
    if (state.pendingDue && state.pendingDueId === o.id) return;
    state.pendingDue = defaultPendingDue(o);
    state.pendingDueId = o.id;
  }
  function incomingActions(o) {
    var html = '<div class="ue-card-actions detail-btns incoming-acts">' +
      '<button type="button" class="ue-btn ue-btn-ghost" data-act="change-time" data-id="' + o.id + '">Change time</button>';
    var showAccept = !isUnpaidOnline(o);
    if (showAccept) html += '<button type="button" class="ue-btn ue-btn-accept" data-act="accept" data-id="' + o.id + '" aria-label="Accept">Accept</button>';
    return html + "</div>";
  }
  function incomingOrderDetail(o) {
    var body = dueHero(o) + slimCustomer(o) + itemList(o) + noteHtml("Order note", o.notes) +
      '<div class="totals"><span>Total</span><span>' + money(o.total_cents) + "</span></div>" +
      '<div class="pay-line"><span>Payment</span><span>' + payText(o) + "</span></div>";
    return detailShell(o.customer_name, "Pickup", orderBands(o), body, incomingActions(o));
  }
  function timeAdjIcon(plus) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      (plus ? '<path d="M6 12h12"/><path d="M12 6v12"/>' : '<path d="M6 12h12"/>') +
      "</svg>";
  }
  function timeAdjustScreen(o) {
    ensurePendingDue(o);
    var floor = atDueFloor(o);
    var when = currentDue(o);
    var mins = when ? Math.max(0, Math.round((when.getTime() - Date.now()) / 60000)) : 0;
    var clock = when ? fmtTime(when) : "";
    var acceptLabel = clock ? "Accept, ready at " + clock : "Accept";
    var body = '<div class="time-adj-screen">' +
      '<p class="time-asked">Customer asked for: ' + esc(askedForLabel(o)) + "</p>" +
      '<div class="time-ready-label">Ready in</div>' +
      '<div class="time-adj" role="group" aria-label="Ready in">' +
        '<button type="button" class="time-adj-btn" data-act="due-adjust" data-mins="-5" data-id="' + o.id + '"' +
          (floor ? " disabled" : "") + ' aria-label="5 minutes earlier">' + timeAdjIcon(false) + "</button>" +
        '<div class="time-adj-time">' + esc(mins + " min") + "</div>" +
        '<button type="button" class="time-adj-btn" data-act="due-adjust" data-mins="5" data-id="' + o.id + '" aria-label="5 minutes later">' + timeAdjIcon(true) + "</button>" +
      "</div>" +
      (clock ? '<div class="time-adj-at">at ' + esc(clock) + "</div>" : "") +
      (isUnpaidOnline(o) ? "" : '<div class="time-adj-accept">' +
        '<button type="button" class="ue-btn ue-btn-accept" data-act="accept-time" data-id="' + o.id + '" aria-label="' + esc(acceptLabel) + '">' + esc(acceptLabel) + "</button></div>") +
      "</div>";
    var actions = '<div class="ue-card-actions detail-btns">' +
      '<button type="button" class="time-decline" data-act="decline" data-id="' + o.id + '">Decline</button></div>';
    return detailShell("Change time", "", orderBands(o), body, actions);
  }
  function setAcceptBusy(btn, on) {
    if (!btn) return;
    var row = btn.closest && (btn.closest(".ue-card-actions") || btn.closest(".asap-presets") || btn.closest(".row-acts"));
    var list = row ? row.querySelectorAll("button") : [btn];
    Array.prototype.forEach.call(list, function (b) { b.disabled = on; });
  }
  var acceptBusyId = null;
  function sendAcceptMins(o, mins, btn) {
    if (o.payment_method === "online" && o.payment_status !== "paid") return toast("This online order is not paid.", true);
    if (acceptBusyId) return;
    acceptBusyId = o.id;
    setAcceptBusy(btn, true);
    var prevStatus = o.status, prevReady = o.ready_at, prevAccepted = o.accepted_at;
    o.status = "accepted";
    o.accepted_at = new Date().toISOString();
    o.ready_at = mins > 0 ? new Date(Date.now() + mins * 60000).toISOString() : o.accepted_at;
    clearIncomingState();
    if (state.incoming && String(state.incoming) === String(o.id)) state.incoming = null;
    state.detail = null;
    state.timeFrom = null;
    paintedBoardHtml = null;
    render();
    sb.rpc("accept_order", { p_order_id: o.id, p_minutes: mins }).then(function (r) {
      if (r.error) throw r.error;
      var row = r.data && r.data[0];
      if (row && row.ready_at) o.ready_at = row.ready_at;
      toast(o.customer_name + "'s order accepted" + (o.ready_at ? ", ready at " + fmtTime(o.ready_at) : ""));
      acceptBusyId = null;
      refresh();
    }).catch(function (e) {
      o.status = prevStatus;
      o.ready_at = prevReady;
      o.accepted_at = prevAccepted;
      acceptBusyId = null;
      setAcceptBusy(btn, false);
      toast(errMsg(e), true);
      refresh();
    });
  }
  // Scheduled order left at the time the customer asked for: accept with that exact time (null minutes).
  function incomingAcceptMinutes(o) {
    if (!isAsapOrder(o) && o.pickup_at && state.pendingDue && state.pendingDueId === o.id) {
      var asked = new Date(o.pickup_at).getTime();
      if (Math.abs(state.pendingDue - asked) < 30000 && asked >= readyFloorMs()) return null;
    }
    return acceptMinutes(o);
  }
  function sendAccept(o, btn) {
    sendAcceptMins(o, acceptMinutes(o), btn);
  }
  function orderDetail(o) {
    if (o.status === "new") return incomingOrderDetail(o);
    var st = orderStatus(o);
    var body = dueHero(o) + slimCustomer(o) +
      kv("Placed on", esc(fmtStamp(o.created_at)));
    if (o.accepted_at) body += kv("Accepted on", esc(fmtStamp(o.accepted_at)));
    body += itemList(o) + noteHtml("Order note", o.notes) +
      '<div class="totals"><span>Total</span><span>' + money(o.total_cents) + "</span></div>" +
      '<div class="pay-line"><span>Payment</span><span>' + payText(o) + "</span></div>";
    var actions = '<div class="ue-card-actions detail-btns">';
    if (o.status === "accepted" || o.status === "preparing" || o.status === "ready") {
      actions += '<button type="button" class="ue-btn ue-btn-ready" data-act="collect" data-id="' + o.id + '">Picked up</button>';
    }
    actions += '<button type="button" class="ue-btn ue-btn-ghost" data-act="reprint" data-id="' + o.id + '">Reprint docket</button></div>';
    return detailShell(o.customer_name, "Pickup", orderBands(o), body, actions);
  }

  function bookingDetail(b) {
    var st = bookingStatus(b);
    var ppl = (b.party_size || 0) + (b.party_size === 1 ? " person" : " people");
    var body = kv("Placed on", esc(fmtStamp(b.created_at)));
    if (b.status === "accepted" && b.decided_at) body += kv("Accepted on", esc(fmtStamp(b.decided_at)));
    body += kv("When", esc(fmtStamp(bookingDateTime(b))), "fulfill") +
      '<div class="rule"></div>' + customerBlock(b.name, b.phone, b.email) +
      '<div class="rule"></div>' + kv("Guests", esc(ppl)) +
      noteHtml("Note", b.notes);
    var actions = "";
    if (b.status === "pending") {
      actions = acceptDecline("booking", b.id);
    }
    return detailShell(b.name, "Booking", st, body, actions);
  }

  function fill(id, html, emptyText) {
    var el = $(id);
    if (!el) return;
    var next = html || (emptyText ? '<div class="empty">' + emptyText + "</div>" : "");
    if (el._paintedHtml === next) return;
    var pane = el.closest ? el.closest(".pane") : null;
    var top = pane ? pane.scrollTop : 0;
    el.innerHTML = next;
    el._paintedHtml = next;
    if (pane) pane.scrollTop = top;
  }
  var paintedFilterHtml = null, paintedBoardHtml = null;
  function paintFilters(counts) {
    var bar = $("order-filters");
    if (!bar) return;
    bar.hidden = false;
    var filt = state.orderFilter || "all";
    var pills = [
      { id: "all", label: "All", n: counts.all },
      { id: "new", label: "New", n: counts.new },
      { id: "accepted", label: "Accepted", n: counts.accepted },
      { id: "bookings", label: "Bookings", n: counts.bookings }
    ];
    var html = pills.map(function (p) {
      return '<button type="button" class="filter-pill' + (filt === p.id ? " is-on" : "") +
        '" data-filter="' + p.id + '">' + esc(p.label) +
        ' <span class="filter-count">' + p.n + "</span></button>";
    }).join("");
    if (paintedFilterHtml === html) return;
    paintedFilterHtml = html;
    bar.innerHTML = html;
  }
  function paintBoard(html) {
    var el = $("orders-board");
    if (!el) return;
    html = html || "";
    if (paintedBoardHtml === html) return;
    var top = el.scrollTop;
    el.innerHTML = html;
    paintedBoardHtml = html;
    el.scrollTop = top;
  }


  function canEditOrder(o) {
    return !!(o && o.status === "new" && o.payment_status !== "paid");
  }
  function startEdit(o) {
    state.editing = {
      items: (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; }).map(function (it) {
        return { id: it.id, name: it.name, qty: Number(it.qty) || 1, unit_cents: Number(it.unit_cents) || 0, note: it.note || "", options: it.options || {}, menu_item_id: it.menu_item_id };
      }),
      notes: o.notes || "",
      dirty: false
    };
  }
  function editTotal(d) {
    return (d.items || []).reduce(function (s, it) { return s + Number(it.qty) * Number(it.unit_cents || 0); }, 0);
  }
  function findEditItem(id) {
    var n = Number(id);
    return state.editing && state.editing.items.filter(function (it) { return Number(it.id) === n; })[0];
  }
  function orderEdit(o) {
    var d = state.editing;
    var body = '<ul class="items edit-items">' + d.items.map(function (it) {
      return '<li data-item="' + it.id + '"><div class="it-top"><span class="it-name">' + esc(it.name) +
        '</span><span class="it-price">' + money(it.qty * it.unit_cents) + "</span></div>" +
        optionLines(it) +
        '<div class="edit-qty" role="group" aria-label="Quantity">' +
          '<button type="button" class="edit-step" data-act="qty-down" data-id="' + it.id + '" aria-label="Fewer">−</button>' +
          '<span class="edit-n">' + it.qty + "</span>" +
          '<button type="button" class="edit-step" data-act="qty-up" data-id="' + it.id + '" aria-label="More">+</button>' +
          (d.items.length > 1 ? '<button type="button" class="edit-remove" data-act="qty-remove" data-id="' + it.id + '">Remove</button>' : "") +
        "</div>" +
        '<label class="edit-note-label">Note<textarea class="edit-note" data-act="item-note" data-id="' + it.id + '" rows="2" maxlength="200">' + esc(it.note) + "</textarea></label></li>";
    }).join("") + "</ul>" +
      '<label class="edit-note-label">Order note<textarea class="edit-note" id="edit-order-notes" data-act="order-note" rows="3" maxlength="500">' + esc(d.notes) + "</textarea></label>" +
      '<div class="totals"><span>Total</span><span>' + money(editTotal(d)) + "</span></div>";
    return '<div id="order-edit">' + detailShell("Edit order", "Pickup", null, body, "") + "</div>";
  }
  function paintEdit() {
    var o = findOrder(state.detail);
    var detailEl = $("order-detail"), listEl = $("orders-list");
    if (!o || !state.editing || !detailEl) return;
    state.tab = "current";
    showPanes();
    if (listEl) listEl.hidden = true;
    detailEl.hidden = false;
    detailEl.innerHTML = orderEdit(o);
    if (detailEl.parentNode) detailEl.parentNode.scrollTop = 0;
  }
  function saveEdit() {
    var d = state.editing, id = state.detail;
    if (!d) return Promise.resolve();
    if (!d.items.length) {
      toast("An order needs at least one item.", true);
      return Promise.reject(new Error("An order needs at least one item."));
    }
    if (!d.dirty) { state.editing = null; return Promise.resolve(); }
    return sb.rpc("edit_order", {
      p_order_id: id,
      p_items: d.items.map(function (it) { return { id: it.id, qty: it.qty, note: it.note || "" }; }),
      p_notes: d.notes || ""
    }).then(function (r) {
      if (r.error) throw r.error;
      state.editing = null;
      return refresh();
    });
  }


  var paintedDetailKey = null;
  function detailPaintKey(d) {
    return [
      state.detail, !!state.changingTime, !!state.editing, !!state.timeSet,
      state.pendingDue, d && d.status, d && d.updated_at, d && d.ready_at, d && d.accepted_at,
      d && d.payment_status, d && d.notes
    ].join("|");
  }
  function paintDetail(d, detailEl) {
    if (!detailEl) return;
    var key = detailPaintKey(d);
    var line = "";
    if (!state.changingTime && !state.editing && d && findOrder(d.id)) {
      var rem = dueMinsFromNow(d);
      var when = currentDue(d);
      if (when) line = dueHeroLine(when, rem);
    }
    if (paintedDetailKey === key) {
      var label = detailEl.querySelector(".due-hero-line");
      if (label && line && label.textContent !== line) label.textContent = line;
      return;
    }
    paintedDetailKey = key;
    if (state.changingTime && findOrder(state.detail) && findOrder(state.detail).status === "new") {
      detailEl.innerHTML = timeAdjustScreen(d);
    } else {
      detailEl.innerHTML = findOrder(state.detail) ? orderDetail(d) : bookingDetail(d);
    }
    if (detailEl.parentNode) detailEl.parentNode.scrollTop = 0;
  }

  function listIsOnScreen() {
    return state.tab === "current" && !state.detail && !state.changingTime && !state.editing;
  }
  function paintBoardLists() {
    if (!state.loadedOnce) return;
    var nw = newOrders(), pb = pendingBookings();
    var prog = progressOrders(), booked = upcomingBookings();
    paintFilters({
      all: nw.length + prog.length + pb.length + booked.length,
      new: nw.length,
      accepted: prog.length,
      bookings: pb.length + booked.length
    });
    var filt = state.orderFilter || "all";
    if (filt === "ready") filt = "accepted";
    function foodDueMs(o) {
      var d = orderDueAt(o);
      return d ? d.getTime() : 0;
    }
    function bookDueMs(b) {
      var d = bookingDateTime(b);
      if (d && !isNaN(d.getTime())) return d.getTime();
      return b.created_at ? new Date(b.created_at).getTime() : 0;
    }
    var cards = [];
    if (filt === "all" || filt === "new") {
      nw.forEach(function (o) { cards.push({ t: foodDueMs(o), h: glanceOrderCard(o), k: 0 }); });
    }
    if (filt === "all" || filt === "accepted") {
      prog.forEach(function (o) { cards.push({ t: foodDueMs(o), h: glanceOrderCard(o), k: 1 }); });
    }
    if (filt === "all" || filt === "bookings") {
      pb.forEach(function (b) { cards.push({ t: bookDueMs(b), h: glanceBookingCard(b), k: 2 }); });
      booked.forEach(function (b) { cards.push({ t: bookDueMs(b), h: glanceBookingCard(b), k: 2 }); });
    }
    cards.sort(function (a, b) {
      if (a.k !== b.k) return a.k - b.k;
      return a.t - b.t;
    });
    paintBoard(cards.map(function (x) { return x.h; }).join(""));
    var empty = $("orders-empty");
    if (empty) {
      empty.hidden = !!cards.length;
      empty.textContent = state.loadedOnce && !cards.length ? "No orders." : "";
    }
  }
  function patchTimeAdjust(o) {
    var root = $("order-detail");
    if (!root || !root.querySelector(".time-adj-screen")) {
      paintedDetailKey = null;
      paintDetail(o, root);
      return;
    }
    var when = currentDue(o);
    var mins = when ? Math.max(0, Math.round((when.getTime() - Date.now()) / 60000)) : 0;
    var clock = when ? fmtTime(when) : "";
    var timeEl = root.querySelector(".time-adj-time");
    var atEl = root.querySelector(".time-adj-at");
    var earlier = root.querySelector('[data-act="due-adjust"][data-mins="-5"]');
    var acceptBtn = root.querySelector('[data-act="accept-time"]');
    if (timeEl) timeEl.textContent = mins + " min";
    if (atEl) atEl.textContent = clock ? ("at " + clock) : "";
    if (earlier) earlier.disabled = !!atDueFloor(o);
    if (acceptBtn && clock) {
      var label = "Accept, ready at " + clock;
      acceptBtn.textContent = label;
      acceptBtn.setAttribute("aria-label", label);
    }
    paintedDetailKey = detailPaintKey(o);
  }
  function patchVisibleTimes() {
    if (listIsOnScreen()) {
      var board = $("orders-board");
      if (board) {
        board.querySelectorAll(".bc").forEach(function (card) {
          var btn = card.querySelector(".bc-body[data-id]");
          if (!btn) return;
          var o = findOrder(btn.getAttribute("data-id"));
          if (!o) return;
          var due = card.querySelector(".bc-when");
          if (!due) return;
          var html = bWhen(o);
          if (due.innerHTML !== html) due.innerHTML = html;
        });
      }
    } else if (isIncomingOpen()) {
      patchIncoming(findOrder(state.incoming));
    } else if (state.changingTime) {
      var ch = findOrder(state.detail);
      if (ch) patchTimeAdjust(ch);
    } else if (state.detail && !state.editing) {
      var d = findOrder(state.detail);
      if (d) {
        var label = document.querySelector("#order-detail .due-hero-line");
        if (label) {
          var rem = dueMinsFromNow(d);
          var when = currentDue(d);
          if (when) {
            var line = dueHeroLine(when, rem);
            if (label.textContent !== line) label.textContent = line;
          }
        }
      }
    }
    if (state.tab === "settings" && !state.detail) renderSettings();
  }

  var histLock = false;
  var histDepth = 0;
  var pendingPops = 0;
  var listScroll = { current: 0, history: 0 };
  function viewSig() {
    return [state.tab, state.detail || "", !!state.changingTime, !!state.editing, state.incoming || ""].join("|");
  }
  var lastViewSig = null;
  function rememberView() {
    lastViewSig = viewSig();
  }
  function viewDepth(sig) {
    var p = String(sig || "").split("|");
    if (p[3] === "true" || p[2] === "true") return 2;
    if (p[1] || p[4]) return 1;
    return 0;
  }
  function saveListScroll() {
    var list = $("orders-list");
    var board = $("orders-board");
    if (board && list && !list.hidden) listScroll.current = board.scrollTop;
    var hist = $("pane-history");
    if (hist && !hist.hidden) listScroll.history = hist.scrollTop;
  }
  function restoreListScroll() {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (state.detail || state.changingTime || state.editing) return;
        if (state.tab === "current") {
          var board = $("orders-board");
          if (board) board.scrollTop = listScroll.current;
        } else if (state.tab === "history") {
          var hist = $("pane-history");
          if (hist) hist.scrollTop = listScroll.history;
        }
      });
    });
  }
  function popAppHistory(n) {
    n = Math.min(Math.max(0, n | 0), histDepth);
    if (n < 1) return;
    histDepth -= n;
    pendingPops += n;
    histLock = true;
    try { history.go(-n); } catch (e) {
      pendingPops = Math.max(0, pendingPops - n);
      if (pendingPops < 1) histLock = false;
    }
  }
  function pushAppView() {
    if (histLock || !state.started) { rememberView(); return; }
    var now = viewSig();
    var prev = lastViewSig;
    if (!prev || prev === now) { rememberView(); return; }
    var pd = viewDepth(prev), nd = viewDepth(now);
    var prevTab = String(prev).split("|")[0];
    var nowTab = String(now).split("|")[0];
    rememberView();
    if (nd > pd) {
      try { history.pushState({ ct: true, view: now }, ""); histDepth++; } catch (e) {}
      return;
    }
    if (nd < pd) {
      popAppHistory(pd - nd);
      return;
    }
    // Same stack depth: tab changes at the board/settings/menu/history level.
    if (nd === 0 && pd === 0) {
      if (nowTab === "current" && prevTab !== "current") {
        popAppHistory(histDepth);
        return;
      }
      if (nowTab !== "current" && prevTab === "current") {
        try { history.pushState({ ct: true, view: now }, ""); histDepth++; } catch (e) {}
        return;
      }
      try { history.replaceState({ ct: true, view: now }, ""); } catch (e) {}
      return;
    }
    try { history.replaceState({ ct: true, view: now }, ""); } catch (e) {}
  }
  function goBackInApp(fromButton) {
    if (isIncomingOpen() && !state.changingTime && !state.editing) {
      if (fromButton && histDepth > 0) {
        try { history.back(); return; } catch (e) {}
      }
      dismissIncoming();
      state.detail = null;
      state.tab = "current";
      paintedDetailKey = null;
      render();
      rememberView();
      return;
    }
    if (fromButton && histDepth > 0) {
      try { history.back(); return; } catch (e) {}
    }
    if (state.changingTime) {
      var timeFrom = state.timeFrom;
      state.changingTime = false;
      state.timeFrom = null;
      if (state.timeSet && state.pendingDueSaved != null) state.pendingDue = state.pendingDueSaved;
      else if (!state.timeSet) {
        var cur = findOrder(state.detail);
        if (cur && isAsapOrder(cur)) {
          state.pendingDue = earliestDue(cur);
          state.pendingDueId = cur.id;
        }
      }
      state.pendingDueSaved = null;
      paintedDetailKey = null;
      if (timeFrom !== "detail") {
        clearIncomingState();
        state.detail = null;
      }
      render();
      rememberView();
      return;
    }
    if (state.editing) {
      return saveEdit().then(function () { paintedDetailKey = null; render(); rememberView(); }).catch(function (e) { toast(errMsg(e), true); });
    }
    if (state.detail) {
      var fromHist = state.detailFrom === "history" || state.detailFrom === "due";
      clearIncomingState();
      state.detail = null;
      state.detailFrom = null;
      state.timeFrom = null;
      if (fromHist) state.tab = "history";
      paintedDetailKey = null;
      render();
      rememberView();
      return;
    }
    if (state.tab !== "current") {
      state.tab = "current";
      state.detail = null;
      state.detailFrom = null;
      state.timeFrom = null;
      state.editing = null;
      clearIncomingState();
      closeNav();
      showPanes();
      render();
      rememberView();
    }
  }
  window.addEventListener("popstate", function (e) {
    if (!state.started) return;
    if (histLock || pendingPops > 0) {
      if (pendingPops > 0) {
        pendingPops--;
        if (pendingPops < 1) histLock = false;
      }
      rememberView();
      return;
    }
    if (histDepth > 0) histDepth--;
    histLock = true;
    goBackInApp(false);
    rememberView();
    histLock = false;
  });

  function render() {
    var nw = newOrders(), pb = pendingBookings();
    var n = nw.length + pb.length;
    document.title = (n ? "(" + n + ") " : "") + "Café Turquoise Orders";

    var detailEl = $("order-detail"), listEl = $("orders-list");
    var d = state.detail ? (findOrder(state.detail) || findBooking(state.detail)) : null;
    if (state.detail && !d) { state.detail = null; state.editing = null; state.timeFrom = null; state.changingTime = false; }
    document.body.classList.remove("split");
    syncIncoming();
    if (isIncomingOpen()) {
      var inc = findOrder(state.incoming);
      state.tab = "current";
      showPanes();
      if (listEl) listEl.hidden = true;
      if (detailEl) { detailEl.hidden = false; paintIncoming(inc, detailEl); }
      renderPages();
      setConn();
      updateRinging();
      pushAppView();
      return;
    }
    state.incoming = null;

    if (state.editing) {
      var ed = findOrder(state.detail);
      if (!ed || !canEditOrder(ed)) state.editing = null;
      else {
        state.tab = "current";
        showPanes();
        if (listEl) listEl.hidden = true;
        if (detailEl) detailEl.hidden = false;
        if (!$("order-edit") && !$("edit-order-notes")) paintEdit();
        renderPages();
        setConn();
        updateRinging();
        pushAppView();
        return;
      }
    }

    if (state.changingTime) {
      var ch = findOrder(state.detail);
      if (!ch || ch.status !== "new") state.changingTime = false;
      else {
        state.tab = "current";
        showPanes();
        if (listEl) listEl.hidden = true;
        if (detailEl) {
          detailEl.hidden = false;
          paintDetail(ch, detailEl);
        }
        renderPages();
        setConn();
        updateRinging();
        pushAppView();
        return;
      }
    }

    if (state.detail && d) {
      state.tab = state.detailFrom === "history" ? "history" : "current";
      showPanes();
      $("pane-current").hidden = false;
      if (state.tab !== "current") $("pane-" + state.tab).hidden = true;
      listEl.hidden = true;
      detailEl.hidden = false;
      paintDetail(d, detailEl);
    } else if (listEl && detailEl) {
      paintedDetailKey = null;
      paintedIncomingKey = null;
      showPanes();
      listEl.hidden = false;
      detailEl.hidden = true;
      detailEl.innerHTML = "";
      if (state.tab === "current") paintBoardLists();
      restoreListScroll();
    }
    renderPages();
    setConn();
    updateRinging();
    pushAppView();
  }

  function renderPages() {
    var more = $("due-more");
    var onHist = state.tab === "history" && !state.detail && !state.changingTime && !state.editing;
    if (more) more.hidden = !(onHist && state.dueHasMore);
    if (onHist) {
      fill("list-due", dueList().map(dueCard).join(""), "No recent orders.");
    }
    if (state.tab === "menu" && !state.detail) renderMenu();
    if (state.tab === "settings" && !state.detail) renderSettings();
    paintChrome();
  }
  function renderSettings() {
    var accepting = isAccepting();
    var b = $("stop-btn");
    if (b) {
      b.className = "settings-row" + (state.accepting ? "" : " off");
      b.setAttribute("aria-checked", state.accepting ? "true" : "false");
      b.setAttribute("aria-label", state.accepting ? "Accepting online orders" : "Resume online orders");
    }
    var lab = $("stop-btn-label");
    if (lab) lab.textContent = state.accepting ? "Accepting online orders" : "Resume online orders";
    var paused = !!(state.pauseUntil && new Date(state.pauseUntil).getTime() > Date.now());
    var hint = $("pause-hint");
    var p30 = $("pause-30-btn");
    if (hint) {
      if (paused) {
        hint.hidden = false;
        hint.textContent = "Paused until " + fmtTime(state.pauseUntil) + ". Customers can't check out until then.";
      } else {
        hint.hidden = true;
        hint.textContent = "";
      }
    }
    if (p30) {
      var pl = $("pause-30-label");
      if (pl) pl.textContent = paused ? "Pause 30 min again" : "Pause 30 min";
    }
    var vol = $("volume-input");
    if (vol && String(vol.value) !== String(state.volume)) vol.value = String(state.volume);
  }

  function renderMenu() {
    var cats = [], byCat = {};
    state.menu.forEach(function (m) {
      if (!byCat[m.category]) { byCat[m.category] = []; cats.push(m.category); }
      byCat[m.category].push(m);
    });
    $("menu-list").innerHTML = cats.map(function (c) {
      return '<section class="menu-cat"><h2>' + esc(c.toLocaleUpperCase("tr-TR")) + "</h2>" + byCat[c].map(function (m) {
        return '<button type="button" class="menu-row' + (itemIsSoldOut(m) ? " off" : "") + '" data-act="toggle" data-id="' + esc(m.id) +
          '" role="switch" aria-checked="' + (itemIsSoldOut(m) ? "false" : "true") + '"><span class="m-name">' + esc(m.name) + "</span>" +
          (itemIsSoldOut(m) ? '<span class="m-state">Sold out</span>' : "") + '<span class="switch"></span></button>';
      }).join("") + "</section>";
    }).join("");
  }

  function markSeen(id) {
    if (state.seenBookings.indexOf(id) < 0) { state.seenBookings.push(id); saveSeen(); }
  }

  function setTab(tab) {
    if (PAGES.indexOf(tab) < 0) tab = "current";
    saveListScroll();
    if (isIncomingOpen()) dismissIncoming();
    else state.incoming = null;
    state.tab = tab;
    state.detail = null;
    state.detailFrom = null;
    state.timeFrom = null;
    state.editing = null;
    clearIncomingState();
    closeNav();
    showPanes();
    if (tab === "history") loadDue(false);
    if (tab === "menu") loadMenu();
    render();
  }

  var DUE_PAGE = 50;
  function dueList() {
    var seen = {}, rows = [];
    state.dueCollected.forEach(function (o) {
      if (seen[o.id]) return;
      seen[o.id] = true;
      rows.push(o);
    });
    rows.sort(function (a, b) {
      var da = orderDueAt(a) || new Date(a.updated_at || a.created_at || 0);
      var db = orderDueAt(b) || new Date(b.updated_at || b.created_at || 0);
      return (db ? db.getTime() : 0) - (da ? da.getTime() : 0);
    });
    return rows;
  }
  function loadDue(append) {
    if (state.dueLoading) return;
    state.dueLoading = true;
    var from = append ? state.dueCollected.length : 0;
    return sb.from("orders").select("*, order_items(*)")
      .eq("status", "collected")
      .or("payment_method.neq.online,payment_status.eq.paid")
      .order("updated_at", { ascending: false })
      .range(from, from + DUE_PAGE - 1)
      .then(function (r) {
        state.dueLoading = false;
        if (r.error) throw r.error;
        var rows = r.data || [];
        state.dueCollected = append ? state.dueCollected.concat(rows) : rows;
        state.dueHasMore = rows.length === DUE_PAGE;
        render();
      }).catch(function (e) {
        state.dueLoading = false;
        toast(errMsg(e), true);
        render();
      });
  }
  function openDue() {
    state.tab = "history";
    state.detail = null;
    state.detailFrom = null;
    closeNav();
    loadDue(false);
    render();
  }

  // ---------- modal ----------
  function openModal(html) { $("modal-box").classList.remove("is-form"); $("modal-box").innerHTML = html; $("modal").hidden = false; }
  function closeModal() { $("modal").hidden = true; $("modal-box").innerHTML = ""; confirmYes = null; }

  function confirmBox(title, text, yes, onYes) {
    openModal('<div class="modal-body"><h3>' + esc(title) + '</h3><p class="sub">' + esc(text) + "</p></div>" +
      '<div class="modal-actions"><button type="button" class="btn" data-cf="no">Cancel</button>' +
      '<button type="button" class="btn btn-go" data-cf="yes">' + esc(yes) + "</button></div>");
    confirmYes = onYes;
  }
  var confirmYes = null;

  function hasCustomerEmail(email) {
    return !!(email && /.+@.+\..+/.test(String(email).trim()));
  }
  function openDecline(kind, row) {
    var isBk = kind === "booking";
    var name = isBk ? row.name : row.customer_name;
    var noun = isBk ? "booking" : "order";
    var note = "You can add an optional message. It is saved with the decline.";
    openModal('<div class="modal-body"><h3>Decline ' + noun + "</h3>" +
      '<p class="sub">' + esc(name) + "</p>" +
      '<p class="sub">' + esc(note) + "</p>" +
      '<label class="msg-label" for="decline-msg">Message (optional)</label>' +
      '<textarea id="decline-msg" class="msg-box" maxlength="500" rows="4"></textarea></div>' +
      '<div class="modal-actions"><button type="button" class="btn" data-dc="no">Cancel</button>' +
      '<button type="button" class="btn btn-go" data-dc="yes" data-kind="' + kind + '" data-id="' + row.id + '">Decline</button></div>');
    $("modal-box").classList.add("is-form");
    setTimeout(function () { var m = $("decline-msg"); if (m) m.focus(); }, 0);
  }
  function declineRow(kind, id, msg, btn) {
    var isBk = kind === "booking";
    var row = isBk ? findBooking(id) : findOrder(id);
    if (!row) { closeModal(); return; }
    if (btn) btn.disabled = true;
    if (isBk) markSeen(id);
    var rpc = isBk ? "decline_booking" : "decline_order";
    var args = isBk ? { booking_id: id, message: msg || "" } : { order_id: id, message: msg || "" };
    sb.rpc(rpc, args).then(function (r) {
      if (r.error) throw r.error;
      closeModal();
      toast(isBk ? "Booking declined" : "Order declined");
      refresh();
    }).catch(function (e) { if (btn) btn.disabled = false; toast(errMsg(e), true); refresh(); });
  }
  function sendDecline(btn) {
    if (btn.dataset.dc === "no") return closeModal();
    var msgEl = $("decline-msg");
    declineRow(btn.dataset.kind, btn.dataset.id, msgEl ? msgEl.value.trim() : "", btn);
  }

  function patchSettings(patch, okMsg) {
    return sb.from("shop_settings").update(patch).eq("id", 1)
      .select("accepting_orders,pause_until,hours,closed_on,close_early_on,close_early_min")
      .then(function (r) {
        if (r.error) throw r.error;
        if (!r.data || !r.data.length) throw new Error("Couldn't save that.");
        applyShopSettings(r.data[0]);
        render();
        if (okMsg) toast(okMsg);
      });
  }
  function setAccepting(on) {
    var b = $("stop-btn");
    if (b) b.disabled = true;
    var patch = { accepting_orders: on };
    if (on) patch.pause_until = null;
    patchSettings(patch, on ? "Receiving orders again" : "Stopped receiving orders")
      .catch(function (e) { toast(errMsg(e), true); })
      .then(function () { if (b) b.disabled = false; });
  }
  function pauseThirty() {
    var until = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    patchSettings({ accepting_orders: true, pause_until: until }, "Paused for 30 minutes")
      .catch(function (e) { toast(errMsg(e), true); });
  }
  function logOut() {
    closeNav();
    confirmBox("Log out?", "You'll need to sign in again to see orders.", "Log out", function () {
      sb.auth.signOut().catch(function () {}).then(function () {
        try { localStorage.removeItem(AUTH_STORAGE_KEY); } catch (e) {}
        state.session = null;
        stopApp();
        show("login");
      });
    });
  }


  function payPlain(o) {
    if (o.payment_method === "online") {
      if (o.payment_status === "paid") return "Paid online";
      if (o.payment_status === "failed") return "Pay online (payment failed)";
      if (o.payment_status === "unpaid") return "Pay online";
      return "Pay online, not paid";
    }
    return o.payment_status === "paid" ? "Paid at the counter" : "Pay at the counter";
  }
  function pickupDocketLine(o) {
    var when = orderDueAt(o);
    return when ? "PICKUP  " + fmtTime(when) : "";
  }
  function docketCenter(s, width) {
    s = String(s || "");
    if (s.length > width) s = s.slice(0, width);
    var pad = Math.floor((width - s.length) / 2);
    return (new Array(pad + 1)).join(" ") + s;
  }
  function docketWrap(text, width, indent) {
    var prefix = (new Array((indent || 0) + 1)).join(" ");
    var inner = width - (indent || 0);
    var words = String(text || "").split(/\s+/).filter(Boolean), lines = [], cur = "";
    words.forEach(function (w) {
      var next = cur ? cur + " " + w : w;
      if (next.length <= inner) cur = next;
      else {
        if (cur) lines.push(prefix + cur);
        cur = w;
      }
    });
    if (cur) lines.push(prefix + cur);
    return lines;
  }
  function docketMoney(cents) {
    return "$" + (Number(cents || 0) / 100).toFixed(2);
  }
  function docketItemHead(qty, name, cents, width) {
    var left = qty + "x " + name, right = docketMoney(cents);
    var gap = width - left.length - right.length;
    if (gap < 1) return left.slice(0, Math.max(0, width - right.length - 1)) + " " + right;
    return left + (new Array(gap + 1)).join(" ") + right;
  }
  function optionPlain(it) {
    var opts = it.options || {}, keys = Object.keys(opts), order = state.itemGroups[it.menu_item_id] || [];
    keys.sort(function (a, b) {
      var ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return keys.map(function (k) {
      var picks = Array.isArray(opts[k]) ? opts[k] : [], counts = {}, list = [];
      picks.forEach(function (p) { if (!(p in counts)) { counts[p] = 0; list.push(p); } counts[p]++; });
      if (!list.length) return "";
      var txt = list.map(function (p) { return p + (counts[p] > 1 ? " ×" + counts[p] : ""); }).join(", ");
      return (state.groups[k] || k) + ": " + txt;
    }).filter(Boolean);
  }
  function docketPayStamp(o) {
    return (o && o.payment_status === "paid") ? "PAID" : "NOT PAID – PAY AT COUNTER";
  }
  function docketHtml(lines, bigIdxs, payIdxs) {
    function escText(s) {
      return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    var body = lines.map(function (line, i) {
      var cls = "";
      if ((payIdxs || []).indexOf(i) >= 0) cls = " class=\"pay\"";
      else if ((bigIdxs || []).indexOf(i) >= 0) cls = " class=\"big\"";
      return "<div" + cls + ">" + (escText(line) || "&nbsp;") + "</div>";
    }).join("");
    return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Docket</title><style>" +
      "@page{size:80mm auto;margin:3mm}html,body{margin:0;padding:0;background:#fff;color:#000}" +
      "body{width:42ch;max-width:100%;margin:0 auto;font-family:\"Courier New\",Courier,ui-monospace,monospace;" +
      "font-size:11px;line-height:1.25;color:#000}" +
      ".docket div{white-space:pre;font-weight:400}" +
      ".docket div.big{font-size:20px;font-weight:700;text-align:center;line-height:1.2;margin:4px 0}" +
      ".docket div.pay{font-size:16px;font-weight:700;text-align:center;line-height:1.25;margin:8px 0 6px;" +
      "white-space:normal;letter-spacing:0.04em}" +
      "@media print{body{background:#fff;color:#000}}" +
      "</style></head><body><div class=\"docket\">" + body + "</div></body></html>";
  }
  function printHtml(html) {
    var frame = $("docket-frame");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "docket-frame";
      frame.setAttribute("aria-hidden", "true");
      frame.setAttribute("title", "Print docket");
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
      document.body.appendChild(frame);
    }
    var doc = frame.contentDocument || frame.contentWindow.document;
    doc.open();
    doc.write(html);
    doc.close();
    function go() {
      try {
        frame.contentWindow.focus();
        frame.contentWindow.print();
      } catch (e) {
        toast("Couldn't open the print dialog.", true);
      }
    }
    setTimeout(go, 80);
  }
  function testPrint() {
    var when = fmtStamp(new Date());
    var cols = 42, lines = [], pay = [];
    lines.push("");
    lines.push(docketCenter("Café Turquoise", cols));
    lines.push("");
    lines.push("TEST PRINT");
    lines.push("");
    lines.push(docketCenter(when, cols));
    lines.push(new Array(cols + 1).join("-"));
    pay.push(lines.length);
    lines.push("PAID");
    lines.push(new Array(cols + 1).join("-"));
    pay.push(lines.length);
    lines.push("NOT PAID – PAY AT COUNTER");
    lines.push("");
    printHtml(docketHtml(lines, [3], pay));
  }
  function reprintOrder(o) {
    if (!o) return;
    var cols = 42, lines = [], big = [];
    lines.push("");
    lines.push(docketCenter("Café Turquoise", cols));
    lines.push("");
    big.push(lines.length);
    lines.push(o.customer_name || "");
    lines.push("");
    big.push(lines.length);
    lines.push(pickupDocketLine(o));
    lines.push("");
    if (o.phone) lines.push(displayPhone(o.phone));
    lines.push(new Array(cols + 1).join("-"));
    var items = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; });
    items.forEach(function (it, n) {
      lines.push(docketItemHead(it.qty, it.name, it.line_cents != null ? it.line_cents : (it.qty * it.unit_cents), cols));
      optionPlain(it).forEach(function (opt) {
        docketWrap(opt, cols, 3).forEach(function (w) { lines.push(w); });
      });
      if (it.note) docketWrap("Note: " + it.note, cols, 3).forEach(function (w) { lines.push(w); });
      if (n < items.length - 1) lines.push("");
    });
    lines.push(new Array(cols + 1).join("-"));
    if (o.notes) {
      lines.push("Order note:");
      docketWrap(o.notes, cols, 0).forEach(function (w) { lines.push(w); });
      lines.push(new Array(cols + 1).join("-"));
    }
    var left = "TOTAL", right = docketMoney(o.total_cents);
    lines.push(left + (new Array(cols - left.length - right.length + 1).join(" ")) + right);
    lines.push(new Array(cols + 1).join("-"));
    var pay = [lines.length];
    lines.push(docketPayStamp(o));
    lines.push("");
    lines.push("Printed  " + fmtStamp(new Date()));
    lines.push("");
    printHtml(docketHtml(lines, big, pay));
  }
  var collectBusyId = null;
  function collectOrder(o) {
    if (!o || collectBusyId) return;
    collectBusyId = o.id;
    var prevStatus = o.status;
    o.status = "collected";
    o.updated_at = new Date().toISOString();
    state.orders = state.orders.filter(function (x) { return x.id !== o.id; });
    state.dueCollected = [o].concat(state.dueCollected.filter(function (x) { return x.id !== o.id; }));
    if (state.detail && String(state.detail) === String(o.id)) {
      state.detail = null;
      state.timeFrom = null;
    }
    paintedBoardHtml = null;
    render();
    toast((o.customer_name || "Order") + " picked up");
    sb.rpc("collect_order", { p_order_id: o.id }).then(function (r) {
      if (r.error) throw r.error;
      collectBusyId = null;
      refresh();
    }).catch(function (e) {
      o.status = prevStatus;
      if (!state.orders.some(function (x) { return x.id === o.id; })) state.orders.push(o);
      collectBusyId = null;
      toast(errMsg(e), true);
      refresh();
    });
  }

  // ---------- actions ----------
  function setBookingStatus(b, to, okMsg) {
    return sb.from("bookings").update({ status: to }).eq("id", b.id).eq("status", "pending").select("id").then(function (r) {
      if (r.error) throw r.error;
      if (!r.data || !r.data.length) throw new Error("This booking was changed on another screen.");
      toast(okMsg); refresh();
    }).catch(function (e) { toast(errMsg(e), true); refresh(); });
  }
  function findOrder(id) {
    return state.orders.filter(function (o) { return o.id === id; })[0] ||
      state.dueCollected.filter(function (o) { return o.id === id; })[0];
  }
  function findBooking(id) { return state.bookings.filter(function (b) { return b.id === id; })[0]; }

  function toggleItem(btn) {
    var id = btn.dataset.id, m = state.menu.filter(function (x) { return x.id === id; })[0];
    if (!m || btn.classList.contains("busy")) return;
    var makeAvailable = itemIsSoldOut(m);
    var patch = makeAvailable ? { active: true, sold_out_on: null } : { active: false, sold_out_on: todayNZ() };
    btn.classList.add("busy");
    sb.from("menu_items").update(patch).eq("id", id).select("id,active,sold_out_on").then(function (r) {
      if (r.error) throw r.error;
      if (!r.data || !r.data.length) throw new Error("Couldn't change " + m.name + ".");
      m.active = r.data[0].active;
      m.sold_out_on = r.data[0].sold_out_on;
      renderMenu();
      toast(m.name + (itemIsSoldOut(m) ? " is sold out" : " is back on"));
    }).catch(function (e) { btn.classList.remove("busy"); toast(errMsg(e), true); });
  }

  document.addEventListener("click", function (e) {
    if (e.target.closest && e.target.closest(".row-acts") && !e.target.closest("button")) {
      e.stopPropagation();
      return;
    }
    var t = e.target.closest ? e.target.closest("button, [data-act]") : null;
    if (!t) return;
    if (t.closest && t.closest(".row-acts")) e.stopPropagation();
    if (t.dataset.dc) return sendDecline(t);
    if (t.dataset.cf) {
      var fn = confirmYes; confirmYes = null; closeModal();
      if (t.dataset.cf === "yes" && fn) fn();
      return;
    }
    if (t.id === "nav-btn") { toggleNav(); return; }
    if (t.id === "home-btn") return goHome();
    if (t.id === "page-back") { if (!needsBack()) return; return goBackInApp(true); }
    if (t.dataset && t.dataset.filter) {
      state.orderFilter = t.dataset.filter;
      return render();
    }
    if (t.id === "nav-dim") { closeNav(); return; }
    if (t.dataset.nav) {
      if (t.dataset.nav === "logout") return logOut();
      return setTab(t.dataset.nav);
    }
    if (t.id === "due-more") return loadDue(true);
    if (t.id === "test-print-btn") return testPrint();
    if (t.id === "test-sound-btn") return testSound();
    if (t.id === "pause-30-btn") return pauseThirty();
    if (t.id === "stop-btn") {
      if (!state.accepting) return setAccepting(true);
      return confirmBox("Stop receiving orders?", "The website won't take new orders until you start again.",
        "Stop orders", function () { setAccepting(false); });
    }
    var act = t.dataset.act, id = t.dataset.id, o, b;
    if (act === "back") {
      return goBackInApp(true);
    }
    if (act === "change-time" && (o = findOrder(id))) {
      if (o.status !== "new") return;
      state.detail = null;
      openIncoming(o.id);
      return render();
      var fromDetail = !!(state.detail && String(state.detail) === String(o.id) && !state.changingTime);
      state.timeFrom = fromDetail ? "detail" : "board";
      if (!fromDetail) saveListScroll();
      state.detail = o.id;
      state.pendingDueSaved = (state.timeSet && state.pendingDueId === o.id) ? state.pendingDue : null;
      if (!state.timeSet) {
        state.pendingDue = defaultPendingDue(o);
        state.pendingDueId = o.id;
      } else {
        ensurePendingDue(o);
      }
      state.changingTime = true;
      return render();
    }
    if (act === "inc-key" && (o = findOrder(id))) {
      if (isIncomingOpen() && String(state.incoming) === String(o.id)) pressIncKey(o, t.dataset.key);
      return;
    }
    if (act === "due-adjust" && (o = findOrder(id))) {
      if (o.status !== "new") return;
      ensurePendingDue(o);
      var delta = parseInt(t.dataset.mins, 10) || 0;
      var next = currentDue(o).getTime() + delta * 60000;
      var lo = readyFloorMs();
      var hi = (o.created_at ? new Date(o.created_at).getTime() : Date.now()) + 300 * 60000;
      if (next < lo) next = lo;
      if (next > hi) next = hi;
      state.pendingDue = next;
      state.pendingDueId = o.id;
      if (isIncomingOpen() && String(state.incoming) === String(o.id)) { patchIncoming(o); return; }
      if (state.changingTime) { patchTimeAdjust(o); return; }
      return render();
    }
    if (act === "edit" && (o = findOrder(id))) {
      if (!canEditOrder(o)) return;
      startEdit(o);
      return render();
    }
    if ((act === "qty-up" || act === "qty-down" || act === "qty-remove") && state.editing) {
      var it = findEditItem(id);
      if (!it) return;
      if (act === "qty-up") { if (it.qty < 99) it.qty += 1; }
      else if (act === "qty-down") { if (it.qty > 1) it.qty -= 1; }
      else if (act === "qty-remove") {
        if (state.editing.items.length < 2) return toast("An order needs at least one item.", true);
        state.editing.items = state.editing.items.filter(function (x) { return Number(x.id) !== Number(it.id); });
      }
      state.editing.dirty = true;
      paintEdit();
      return;
    }
    if (act === "expand") {
      var nx = findOrder(id);
      if (nx && nx.status === "new") {
        saveListScroll();
        state.detail = null;
        state.changingTime = false;
        openIncoming(nx.id);
        return render();
      }
      saveListScroll();
      state.detailFrom = state.tab === "history" ? "history" : null;
      state.detail = id;
      state.changingTime = false;
      if (state.pendingDueId !== id) {
        state.pendingDue = null;
        state.pendingDueId = null;
        state.timeSet = false;
        state.pendingDueSaved = null;
      }
      if (findBooking(id)) markSeen(id);
      return render();
    }
    if (act === "accept-time" && (o = findOrder(id))) {
      if (o.status !== "new") return;
      ensurePendingDue(o);
      if (isIncomingOpen() && String(state.incoming) === String(o.id)) {
        var choice = incKeypadView(o);
        if (choice.invalid) { patchIncoming(o); return; }
        return sendAcceptMins(o, choice.minutes, t);
      }
      return sendAcceptMins(o, acceptMinutes(o), t);
    }
    if (act === "accept" && (o = findOrder(id))) {
      return sendAccept(o, t);
    }
    if (act === "decline" && (o = findOrder(id))) {
      confirmBox("Decline this order?", o.customer_name || "", "Decline order", function () { declineRow("order", o.id, ""); });
      return;
    }
    if (act === "bk-accept" && (b = findBooking(id))) {
      markSeen(b.id); t.disabled = true;
      return sb.rpc("accept_booking", { booking_id: b.id }).then(function (r) {
        if (r.error) throw r.error;
        var out = r.data && r.data[0];
        toast("Booking for " + b.name + " accepted");
        refresh();
      }).catch(function (e) { t.disabled = false; toast(errMsg(e), true); refresh(); });
    }
    if (act === "bk-decline" && (b = findBooking(id))) return openDecline("booking", b);
    if (act === "collect" && (o = findOrder(id))) return collectOrder(o);
    if (act === "reprint" && (o = findOrder(id))) return reprintOrder(o);
    if (act === "toggle") return toggleItem(t);
  });
  $("modal").addEventListener("click", function (e) { if (e.target === $("modal")) closeModal(); });
  document.addEventListener("input", function (e) {
    if (!state.editing || !e.target) return;
    var act = e.target.getAttribute("data-act");
    if (act === "item-note") {
      var it = findEditItem(e.target.getAttribute("data-id"));
      if (it) { it.note = e.target.value; state.editing.dirty = true; }
    }
    if (act === "order-note") { state.editing.notes = e.target.value; state.editing.dirty = true; }
  });
  // ---------- auth + start ----------
  function isStaff(session) {
    return !!(session && session.user && session.user.app_metadata && session.user.app_metadata.role === "staff");
  }

  $("login-form").addEventListener("submit", function (e) {
    e.preventDefault();
    unlockAudio(true);
    var err = $("login-error"), btn = $("login-btn");
    err.hidden = true; btn.disabled = true; btn.textContent = "Logging in…";
    sb.auth.signInWithPassword({ email: $("login-email").value.trim(), password: $("login-password").value }).then(function (r) {
      btn.disabled = false; btn.textContent = "Log in";
      if (r.error) {
        err.textContent = /invalid/i.test(r.error.message) ? "Wrong email or password." : r.error.message;
        err.hidden = false; return;
      }
      $("login-password").value = "";
      onSession(r.data.session);
    });
  });

  var pollTimer = null, clockTimer = null;
  function stopApp() {
    state.started = false;
    incSeen = {}; incDismissed = {}; incPrimed = false; state.incoming = null;
    state.editing = null;
    closeNav();
    clearInterval(pollTimer); clearInterval(clockTimer); updateRinging();
    if (subscribeRetry) { clearTimeout(subscribeRetry); subscribeRetry = null; }
    if (state.channel) { sb.removeChannel(state.channel); state.channel = null; state.live = false; }
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }

  function readStoredAuth() {
    try {
      var raw = window.localStorage.getItem(AUTH_STORAGE_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      var sess = data && (data.currentSession || data.session || data);
      if (sess && (sess.refresh_token || sess.access_token)) return sess;
    } catch (e) {}
    return null;
  }
  function hasStoredSession() {
    var s = state.session || readStoredAuth();
    return !!(s && (s.refresh_token || s.access_token));
  }
  function isTransientAuthError(err) {
    if (!err) return false;
    if (err.name === "AuthRetryableFetchError") return true;
    var status = err.status;
    if (status === 0 || status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return true;
    var m = String(err.message || "").toLowerCase();
    return /failed to fetch|networkerror|network|offline|timeout|abort|load failed/.test(m);
  }

  function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    } catch (e) {}
  }

  var authRetryTimer = null, authRetryMs = 2000, authRefreshing = null;
  function scheduleAuthRetry() {
    if (authRetryTimer || authRefreshing) return;
    authRetryTimer = setTimeout(function () {
      authRetryTimer = null;
      refreshAuth(true);
    }, authRetryMs);
    authRetryMs = Math.min(Math.round(authRetryMs * 2), 60000);
  }
  function sessionNeedsRefresh(session) {
    if (!session) return false;
    if (!session.expires_at) return true;
    return session.expires_at - Date.now() / 1000 < 60;
  }
  function refreshAuth(force) {
    var sess = state.session || readStoredAuth();
    if (!sess) return Promise.resolve();
    if (!force && !sessionNeedsRefresh(sess)) return Promise.resolve();
    if (authRefreshing) return authRefreshing;
    authRefreshing = sb.auth.refreshSession().then(function (r) {
      authRefreshing = null;
      if (r.data && r.data.session) {
        authRetryMs = 2000;
        state.session = r.data.session;
        return;
      }
      if (r.error && isTransientAuthError(r.error)) {
        scheduleAuthRetry();
        return;
      }
      if (!hasStoredSession()) {
        state.session = null;
        stopApp();
        show("login");
      }
    }).catch(function (e) {
      authRefreshing = null;
      if (isTransientAuthError(e) || hasStoredSession()) scheduleAuthRetry();
    });
    return authRefreshing;
  }

  function onSession(session) {
    if (session) {
      state.session = session;
      if (!isStaff(session)) {
        // role may have just been added: refresh the token once before saying no
        return sb.auth.refreshSession().then(function (r) {
          var s = r.data && r.data.session;
          if (isStaff(s)) { state.session = s; startApp(); }
          else if (r.error && isTransientAuthError(r.error)) {
            startApp();
            scheduleAuthRetry();
          }
          else show("denied");
        }).catch(function (e) {
          if (isTransientAuthError(e) || hasStoredSession()) {
            startApp();
            scheduleAuthRetry();
          } else show("denied");
        });
      }
      startApp();
      return;
    }
    if (hasStoredSession()) {
      if (!state.session) state.session = readStoredAuth();
      startApp();
      scheduleAuthRetry();
      return;
    }
    stopApp();
    show("login");
  }

  function startApp() {
    show("app");
    if (state.started) return;
    state.started = true;
    requestWakeLock();
    unlockAudio();
    try { history.replaceState({ ct: true, view: viewSig() }, ""); } catch (e) {}
    rememberView();
    setTab(state.tab);
    tick(); clockTimer = setInterval(tick, 15000);
    loadMenu();
    subscribe();
    refreshAuth(false);
    refresh();
    // Fallback poll only: realtime already refreshes on every change. Skip it while the tab is hidden or
    // when realtime is live and a refresh succeeded within the last 55s (so the live poll is about every 60s).
    pollTimer = setInterval(function () {
      if (state.live && (document.hidden || Date.now() - state.lastOk < 55000)) return;
      refresh();
    }, POLL_MS);
  }
  function tick() { setConn(); if (state.started && state.loadedOnce) patchVisibleTimes(); }

  function onAppVisible() { refreshAuth(false); }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") onAppVisible();
  });
  window.addEventListener("focus", onAppVisible);
  window.addEventListener("offline", function () { setConn(); });
  window.addEventListener("online", function () {
    noteReachOk();
    setConn();
    refreshAuth(true);
    if (state.started) { subscribe(); refresh(); }
  });

  sb.auth.onAuthStateChange(function (event, session) {
    if (event === "TOKEN_REFRESHED" && session) {
      state.session = session;
      if (state.started && !state.live) subscribe();
      return;
    }
    if (event === "SIGNED_IN" && session) {
      if (!state.session) onSession(session);
      else state.session = session;
      return;
    }
    if (event === "SIGNED_OUT") {
      if (hasStoredSession()) { scheduleAuthRetry(); return; }
      state.session = null;
      stopApp();
      show("login");
    }
  });

  document.addEventListener("click", function (e) {
    if (e.target && e.target.id === "nav-dim") closeNav();
  });
  // Show the pressed state immediately on touch screens, including iOS.
  document.addEventListener("pointerdown", function (e) {
    var key = e.target.closest && e.target.closest(".inc .inc-key");
    if (!key) return;
    key.classList.add("is-pressed");
    function release() {
      key.classList.remove("is-pressed");
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      key.removeEventListener("pointerleave", release);
    }
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    key.addEventListener("pointerleave", release);
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && state.drawerOpen) { e.preventDefault(); closeNav(); }
  });
  document.addEventListener("change", function (e) {
    if (!e.target) return;
    if (e.target.id === "volume-input") return setAlertVolume(e.target.value);
  });
  requestPersistentStorage();
  sb.auth.getSession().then(function (r) {
    if (r.data && r.data.session) {
      onSession(r.data.session);
      refreshAuth(false);
      return;
    }
    if (isTransientAuthError(r.error) || readStoredAuth()) {
      var stored = readStoredAuth();
      if (stored) {
        onSession(stored);
        scheduleAuthRetry();
        return;
      }
    }
    onSession(null);
  }).catch(function () {
    var stored = readStoredAuth();
    if (stored) { onSession(stored); scheduleAuthRetry(); }
    else onSession(null);
  });
  function armPullToRefresh() {
    function attach(scroller, slot, reload) {
      if (!scroller || !slot) return;
      var startY = 0, startX = 0, tracking = false, pulling = false, busy = false, pull = 0;
      function home() {
        try { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); } catch (e) {}
      }
      function setPull(px, snap, armed, spinning) {
        pull = Math.max(0, px);
        slot.classList.toggle("is-snap", !!snap);
        slot.classList.toggle("is-show", pull > 20);
        slot.classList.toggle("is-armed", !!armed);
        slot.classList.toggle("is-busy", !!spinning);
        slot.style.height = (pull ? Math.round(pull) + "px" : "0");
      }
      function snapBack() {
        busy = false;
        setPull(0, true, false, false);
        setTimeout(function () { slot.classList.remove("is-snap"); }, 300);
        home();
      }
      scroller.addEventListener("touchstart", function (e) {
        if (busy || !e.touches || e.touches.length !== 1) return;
        if (scroller.scrollTop > 0) { tracking = false; return; }
        tracking = true;
        pulling = false;
        pull = 0;
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
      }, { passive: true });
      scroller.addEventListener("touchmove", function (e) {
        if (!tracking || busy || !e.touches || e.touches.length !== 1) return;
        var dy = e.touches[0].clientY - startY;
        var dx = e.touches[0].clientX - startX;
        if (!pulling) {
          if (dy < 10) return;
          if (Math.abs(dx) > dy) { tracking = false; return; }
          if (scroller.scrollTop > 0) { tracking = false; return; }
          pulling = true;
        }
        e.preventDefault();
        home();
        var vis = Math.min(120, dy * 0.5);
        setPull(vis, false, vis >= 70, false);
      }, { passive: false });
      function endPull() {
        if (!tracking && !pulling) return;
        tracking = false;
        if (!pulling) return;
        pulling = false;
        home();
        if (pull >= 70) {
          busy = true;
          setPull(56, true, false, true);
          Promise.resolve(reload()).catch(function () {}).then(snapBack);
        } else {
          snapBack();
        }
      }
      scroller.addEventListener("touchend", endPull);
      scroller.addEventListener("touchcancel", endPull);
    }
    function slotFor(host, id, before) {
      var slot = $(id);
      if (!slot) {
        slot = document.createElement("div");
        slot.className = "ptr-slot";
        slot.id = id;
        slot.setAttribute("aria-hidden", "true");
        slot.innerHTML = '<span class="ptr-spin"></span>';
        if (before && before.parentNode === host) host.insertBefore(slot, before);
        else host.insertBefore(slot, host.firstChild);
      }
      return slot;
    }
    var list = $("orders-list"), board = $("orders-board");
    if (board) attach(board, slotFor(list || board.parentNode, "ptr-board", board), function () { return refresh(); });
    var hist = $("pane-history");
    if (hist) attach(hist, slotFor(hist, "ptr-history", hist.querySelector(".wrap")), function () { return loadDue(false); });
  }
  armPullToRefresh();

  /* Keep the page itself from ever sitting scrolled (JS only, no layout changes). */
  (function windowHome() {
    try { history.scrollRestoration = "manual"; } catch (e0) {}
    function home() {
      try { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); } catch (e1) {}
    }
    function sizeShell() {
      var vv = window.visualViewport, h = Math.round((vv && vv.height) || window.innerHeight || 0);
      if (h > 200) document.documentElement.style.setProperty("--app-h", h + "px");
    }
    function homeSoon() { sizeShell(); home(); requestAnimationFrame(function () { sizeShell(); home(); }); setTimeout(function () { sizeShell(); home(); }, 120); }
    window.addEventListener("resize", homeSoon);
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", homeSoon);
      window.visualViewport.addEventListener("scroll", home);
    }
    sizeShell();
    window.addEventListener("scroll", home, { passive: true });
    window.addEventListener("popstate", homeSoon);
    window.addEventListener("pageshow", homeSoon);
    window.addEventListener("load", homeSoon);
    window.addEventListener("orientationchange", homeSoon);
    document.addEventListener("focusout", function () { setTimeout(home, 50); setTimeout(home, 300); });
    document.addEventListener("click", function () { requestAnimationFrame(home); }, true);
    homeSoon();
  })();
})();
