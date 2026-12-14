/* On-page Stripe Payment Element for Café Turquoise pickup orders.
   Card fields are Stripe’s iframes; this script never reads or stores card data.
   Set CT_STRIPE_PK to the live publishable key (pk_live_…) from the Stripe dashboard
   (Developers → API keys). It is safe to include in the page. */
var CT_STRIPE_PK = "pk_live_51P14WlCzKeA25VnVlD0CAoAsiytPUXtCqtQsViyCmAZodQmF9Z486N9HI7d9TEYQgqZlzkDNsb3sBPNLyLmkr5NU005JgSfMPB";

(function () {
  var STRIPE_JS = "https://js.stripe.com/v3/";
  var fail = "Sorry, that didn't go through. Please try again, or call us on 06 757 8921.";
  var loading = null;
  var mounted = null;
  var unbindPayBack = function () {};
  var sessions = {};
  var visible = null;
  var cancelQueue = Promise.resolve();
  var warmed = false;
  var ignorePop = false;

  function money(cents) {
    return "$" + (Math.round(Number(cents)) / 100).toFixed(2);
  }

  function loadStripeJs() {
    if (window.Stripe) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = STRIPE_JS;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { loading = null; reject(new Error(fail)); };
      document.head.appendChild(s);
    });
    return loading;
  }

  function addLink(rel, href, attrs) {
    if (document.querySelector('link[rel="' + rel + '"][href="' + href + '"]')) return;
    var l = document.createElement("link");
    l.rel = rel;
    l.href = href;
    if (attrs) Object.keys(attrs).forEach(function (k) { l.setAttribute(k, attrs[k]); });
    document.head.appendChild(l);
  }

  function preconnectStripe() {
    addLink("preconnect", "https://js.stripe.com");
    addLink("preconnect", "https://api.stripe.com");
    addLink("dns-prefetch", "https://js.stripe.com");
    addLink("dns-prefetch", "https://api.stripe.com");
  }

  function warmupFunctions() {
    if (warmed) return;
    var api = window.CT_API;
    if (!api || !api.url || !api.key) return;
    warmed = true;
    ["create-payment-intent", "cancel-unpaid-order"].forEach(function (name) {
      try {
        fetch(api.url + "/functions/v1/" + name, {
          method: "POST",
          headers: { apikey: api.key, "Content-Type": "application/json" },
          body: "{}"
        }).catch(function () {});
      } catch (e) {}
    });
  }

  function prefetchPay() {
    preconnectStripe();
    loadStripeJs().catch(function () {});
    warmupFunctions();
  }

  /* Card form warmed up while the customer is still on checkout with Pay online chosen
     (Stripe deferred-intent mode). It is mounted hidden, then shown the moment they tap
     Place order, so the card fields are already there instead of loading for seconds. */
  var warm = null;
  var LOADING = "Loading the card form\u2026";

  function cartCents() {
    var b = document.getElementById("op-place");
    var m = b && /\$\s*([\d,]+(?:\.\d{1,2})?)/.exec(b.textContent || "");
    var c = m ? Math.round(parseFloat(m[1].replace(/,/g, "")) * 100) : 0;
    return c >= 50 ? c : 0;
  }

  function payOnlineChosen() {
    var r = document.querySelector('input[name="op-pay"][value="online"]');
    return !!(r && r.checked);
  }

  function warmCard(amount) {
    var pk = (typeof CT_STRIPE_PK === "string" && CT_STRIPE_PK.indexOf("pk_") === 0) ? CT_STRIPE_PK.trim() : "";
    amount = amount || cartCents();
    if (!pk || !amount) return null;
    if (warm) {
      if (warm.amount !== amount && warm.elements) {
        warm.amount = amount;
        try { warm.elements.update({ amount: amount }); } catch (e) {}
      }
      return warm;
    }
    var w = { pk: pk, amount: amount, stripe: null, elements: null, element: null, ready: false, failed: false, onReady: [] };
    warm = w;
    loadStripeJs().then(function () {
      if (warm !== w) return;
      var box = ensurePanel();
      if (!visible) { box.hidden = false; box.classList.add("ct-warm"); }
      w.stripe = window.Stripe(pk);
      w.elements = w.stripe.elements({
        mode: "payment",
        amount: w.amount,
        currency: "nzd",
        appearance: appearance(),
        locale: "en"
      });
      w.element = w.elements.create("payment", paymentOptions());
      bindCardCollapse(w.element);
      w.element.on("ready", function () {
        w.ready = true;
        var q = w.onReady; w.onReady = [];
        q.forEach(function (f) { try { f(); } catch (e) {} });
      });
      w.element.on("loaderror", function () {
        w.failed = true;
        if (warm === w) dropWarm();
      });
      mountExpress(w);
      w.element.mount("#ct-pay-element");
    }).catch(function () { if (warm === w) warm = null; });
    return w;
  }

  function dropWarm() {
    var w = warm;
    warm = null;
    if (w && w.express) { try { w.express.unmount(); } catch (e) {} try { w.express.destroy(); } catch (e2) {} }
    if (w && w.element) { try { w.element.unmount(); } catch (e) {} try { w.element.destroy(); } catch (e2) {} }
  }

  function maybeWarm() {
    if (visible) return;
    var op = document.querySelector(".op");
    if (!op || !op.classList.contains("op-open")) return;
    /* Start the card form and the Apple Pay / Google Pay check as soon as checkout is open,
       not only once Pay online is chosen, so the wallet buttons are ready sooner. */
    if (payOnlineChosen() || document.getElementById("op-place")) warmCard();
  }


  /* Tapping the open Card option again collapses it. The Card header lives inside Stripe's iframe,
     so while Card is open a transparent button sits over that header row; tapping it calls
     Stripe's supported paymentElement.collapse(). It is removed as soon as Card is not open,
     so opening Card, and Afterpay / Klarna, work as before. */
  var cardCollapseEl = null;
  function cardHeaderBox(host) {
    var f = host.querySelector("iframe");
    if (!f) return null;
    var hr = host.getBoundingClientRect(), fr = f.getBoundingClientRect();
    if (!fr.width || !fr.height) return null;
    return { left: fr.left - hr.left + 5, top: fr.top - hr.top + 5, width: fr.width - 10, height: 55 };
  }
  function hideCardCollapse() {
    if (cardCollapseEl) cardCollapseEl.hidden = true;
  }
  function showCardCollapse(element) {
    var host = document.getElementById("ct-pay-element");
    if (!host) return;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    if (!cardCollapseEl || cardCollapseEl.parentNode !== host) {
      cardCollapseEl = document.createElement("button");
      cardCollapseEl.type = "button";
      cardCollapseEl.id = "ct-card-collapse";
      cardCollapseEl.setAttribute("aria-label", "Close Card");
      cardCollapseEl.style.cssText = "position:absolute;margin:0;padding:0;border:0;background:transparent;cursor:pointer;z-index:2;-webkit-tap-highlight-color:transparent;";
      host.appendChild(cardCollapseEl);
    }
    cardCollapseEl.onclick = function (ev) {
      ev.preventDefault();
      hideCardCollapse();
      try { element.collapse(); } catch (e) {}
    };
    var box = cardHeaderBox(host);
    if (!box) { hideCardCollapse(); return; }
    cardCollapseEl.style.left = box.left + "px";
    cardCollapseEl.style.top = box.top + "px";
    cardCollapseEl.style.width = box.width + "px";
    cardCollapseEl.style.height = box.height + "px";
    cardCollapseEl.hidden = false;
  }
  function bindCardCollapse(element) {
    if (!element || element._ctCardCollapse || typeof element.collapse !== "function") return;
    element._ctCardCollapse = true;
    element.on("change", function (ev) {
      var open = !!(ev && ev.collapsed === false && ev.value && ev.value.type === "card");
      if (open) showCardCollapse(element); else hideCardCollapse();
    });
    element.on("destroy", hideCardCollapse);
  }

  function paymentOptions() {
    return {
      layout: { type: "accordion", defaultCollapsed: true, radios: true, spacedAccordionItems: true },
      wallets: { applePay: "auto", googlePay: "auto" }
    };
  }

  function expressOptions() {
    return {
      paymentMethods: {
        applePay: "always",
        googlePay: "always",
        link: "never",
        paypal: "never",
        amazonPay: "never",
        klarna: "never"
      },
      paymentMethodOrder: ["applePay", "googlePay"],
      layout: { maxColumns: 1, overflow: "never" },
      buttonType: { applePay: "plain", googlePay: "pay" },
      buttonTheme: isDark() ? { applePay: "white", googlePay: "white" } : { applePay: "black", googlePay: "black" },
      buttonHeight: 48
    };
  }

  function setWalletsVisible(on) {
    var wrap = document.getElementById("ct-pay-wallets");
    if (wrap) wrap.classList.toggle("ct-off", !on);
  }

  function walletsAvailable(methods) {
    return !!(methods && (methods.applePay || methods.googlePay));
  }

  function defer() {
    var d = {};
    d.promise = new Promise(function (res, rej) { d.resolve = res; d.reject = rej; });
    return d;
  }

  /* Apple Pay / Google Pay buttons at the top. If Stripe has nothing to show there (no wallet on this
     device, or the Express Checkout Element can't start), it is removed again so the card form shows the
     wallets itself, as it did before. Apple Pay is never lost. */
  function dropExpress(w) {
    if (!w) return;
    var e = w.express;
    w.express = null;
    w.walletsOn = false;
    w.expressGone = true;
    if (w.expressTimer) { clearTimeout(w.expressTimer); w.expressTimer = null; }
    setWalletsVisible(false);
    if (e) { try { e.unmount(); } catch (e1) {} try { e.destroy(); } catch (e2) {} }
  }

  function mountExpress(w) {
    if (!w || !w.elements || w.express) return w && w.express;
    if (w.expressGone) return null;
    var el = document.getElementById("ct-pay-express");
    if (!el) return null;
    var express;
    try { express = w.elements.create("expressCheckout", expressOptions()); } catch (err) { dropExpress(w); return null; }
    express.on("availablepaymentmethodschange", function (ev) {
      if (w.expressTimer) { clearTimeout(w.expressTimer); w.expressTimer = null; }
      if (walletsAvailable(ev && ev.paymentMethods)) {
        w.walletsOn = true;
        setWalletsVisible(true);
      } else {
        dropExpress(w);
      }
    });
    express.on("loaderror", function () { dropExpress(w); });
    express.mount("#ct-pay-express");
    w.express = express;
    w.expressTimer = setTimeout(function () { if (!w.walletsOn) dropExpress(w); }, 25000);
    return express;
  }

  function bindExpress(sess, stripe, elements, express) {
    if (!sess || !stripe || !elements || !express || express._ctBound) return;
    express._ctBound = true;
    express.on("confirm", function () {
      if (!sess || sess.abandoned) return;
      sess.busy = true;
      var btn = document.getElementById("ct-pay-btn");
      if (btn) btn.disabled = true;
      setMsg("");
      var base = typeof sess.return_base === "string" ? sess.return_base : new URL(".", location.href.split("#")[0]).href;
      var returnUrl = new URL("order/", base).href;
      var secretP = sess.secretD ? sess.secretD.promise : Promise.reject(new Error(fail));
      elements.submit().then(function (sub) {
        if (sub && sub.error) return { error: sub.error };
        return secretP.then(function (secret) {
          if (sess.abandoned) return { cancelled: true };
          if (!secret) return { error: { message: fail } };
          return stripe.confirmPayment({
            elements: elements,
            clientSecret: secret,
            confirmParams: { return_url: returnUrl },
            redirect: "if_required"
          });
        }, function (err) {
          return { error: { message: (err && err.message) || fail } };
        });
      }).then(function (result) {
        if (sess.abandoned || (result && result.cancelled)) return;
        if (result && result.error) {
          sess.busy = false;
          if (btn) btn.disabled = false;
          setMsg(result.error.message || fail);
          return;
        }
        if (typeof sess.finishOk === "function") sess.finishOk();
      }).catch(function () {
        sess.busy = false;
        if (btn && !sess.abandoned) btn.disabled = false;
        setMsg(fail);
      });
    });
    express.on("cancel", function () {
      if (sess.abandoned) return;
      sess.busy = false;
      var btn = document.getElementById("ct-pay-btn");
      if (btn && sess.cardReady) btn.disabled = false;
    });
  }

  function isDark() {
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function appearance() {
    var dark = isDark();
    return {
      theme: dark ? "night" : "flat",
      variables: {
        fontFamily: "Arial, Helvetica, sans-serif",
        fontSizeBase: "16px",
        fontWeightNormal: "400",
        colorPrimary: dark ? "#eaeaea" : "#000000",
        colorBackground: dark ? "#000000" : "#ffffff",
        colorText: dark ? "#eaeaea" : "#000000",
        colorTextSecondary: dark ? "#9a9a9a" : "#444444",
        colorTextPlaceholder: dark ? "#9a9a9a" : "#767676",
        colorDanger: dark ? "#eaeaea" : "#000000",
        borderRadius: "0px",
        spacingUnit: "4px",
        spacingGridRow: "16px",
        focusBoxShadow: "none",
        focusOutline: dark ? "2px solid #eaeaea" : "2px solid #000000"
      },
      rules: {
        ".Input": {
          border: "0",
          boxShadow: "none",
          backgroundColor: dark ? "#1a1a1a" : "#f3f3f3",
          padding: "14px 12px"
        },
        ".Input:focus": { boxShadow: "none" },
        ".Tab": { border: "0", boxShadow: "none", borderRadius: "0" },
        ".AccordionItem": {
          border: "1px solid " + (dark ? "#3a3a3a" : "#d4d4d4"),
          boxShadow: "none",
          borderRadius: "0",
          backgroundColor: dark ? "#000000" : "#ffffff",
          padding: "16px"
        },
        ".AccordionItem--selected": {
          border: "2px solid " + (dark ? "#eaeaea" : "#000000"),
          boxShadow: "none",
          backgroundColor: dark ? "#000000" : "#ffffff",
          fontWeight: "500"
        },
        ".Tab--selected": { boxShadow: "none", backgroundColor: dark ? "#1a1a1a" : "#f3f3f3" },
        ".Block": { boxShadow: "none", border: "0" },
        ".Label": { fontWeight: "400" }
      }
    };
  }

  function teardown() {
    hideCardCollapse();
    dropWarm();
    unbindPayBack();
    unbindPayBack = function () {};
    if (mounted && mounted.element && mounted.element.unmount) {
      try { mounted.element.unmount(); } catch (e) {}
    }
    var box = document.getElementById("ct-pay");
    if (box && box.parentNode) box.parentNode.removeChild(box);
    var op = document.querySelector(".op");
    if (op) op.classList.remove("op-step-pay");
    var scroll = document.getElementById("op-scroll");
    if (scroll) scroll.hidden = false;
    mounted = null;
    visible = null;
  }

  function cancelUnpaidOrder(opts) {
    var api = window.CT_API;
    if (!api || !api.url || !api.key) return Promise.reject(new Error(fail));
    return fetch(api.url + "/functions/v1/cancel-unpaid-order", {
      method: "POST",
      headers: { apikey: api.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: opts.id,
        ref: opts.ref,
        request_id: opts.request_id
      }),
      keepalive: true
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 409) return { ok: true, paid: true, message: (j && j.message) || "" };
        if (r.status === 404 || r.status === 400) {
          var msg = (j && j.message) || fail;
          var err = new Error(msg);
          err.noRetry = true;
          throw err;
        }
        if (!r.ok || !j || j.ok !== true) throw new Error((j && j.message) || fail);
        return j;
      });
    });
  }

  function cancelWithRetry(opts, attempt) {
    attempt = attempt || 0;
    return cancelUnpaidOrder(opts).catch(function (err) {
      if (err && err.noRetry) throw err;
      if (attempt >= 4) throw err;
      var wait = Math.min(8000, 400 * Math.pow(2, attempt));
      return new Promise(function (res) { setTimeout(res, wait); }).then(function () {
        return cancelWithRetry(opts, attempt + 1);
      });
    });
  }

  var pendingCancels = {};
  function enqueueCancel(opts) {
    if (!opts || !opts.request_id) return cancelQueue;
    var key = String(opts.request_id);
    if (pendingCancels[key]) return pendingCancels[key];
    var work = cancelWithRetry({ id: opts.id, ref: opts.ref, request_id: opts.request_id })
      .catch(function () { return null; });
    pendingCancels[key] = work;
    cancelQueue = cancelQueue.then(function () { return work; }, function () { return work; });
    return work;
  }

  function waitPendingCancel() {
    return cancelQueue.then(function () {}, function () {});
  }

  function isAbandoned(requestId) {
    var sess = requestId ? sessions[requestId] : visible;
    return !!(sess && sess.abandoned);
  }

  function ensurePanel() {
    var box = document.getElementById("ct-pay");
    if (box) return box;
    var panel = document.querySelector(".op-panel") || document.querySelector(".op") || document.body;
    box = document.createElement("div");
    box.id = "ct-pay";
    box.innerHTML =
      '<p class="ct-pay-when" id="ct-pay-when"></p>' +
      '<div id="ct-pay-wallets" class="ct-off">' +
        '<div id="ct-pay-express"></div>' +
        '<p class="ct-pay-or" id="ct-pay-or">or pay by card</p>' +
      '</div>' +
      '<div id="ct-pay-element"></div>' +
      '<p class="ct-pay-msg" id="ct-pay-msg" role="alert"></p>' +
      '<button type="button" class="ct-pay-btn" id="ct-pay-btn">Pay</button>';
    panel.appendChild(box);
    return box;
  }

  function setPayWhen() {
    var box = document.getElementById("ct-pay");
    if (!box) return;
    var el = document.getElementById("ct-pay-when");
    if (!el) {
      el = document.createElement("p");
      el.id = "ct-pay-when";
      el.className = "ct-pay-when";
      box.insertBefore(el, box.firstChild);
    }
    var text = typeof window.ctPickupLabel === "string" ? window.ctPickupLabel : "";
    el.textContent = text;
    el.hidden = !text;
  }

  function setMsg(text) {
    var el = document.getElementById("ct-pay-msg");
    if (el) el.textContent = text || "";
  }

  function bindPayBack(sess) {
    unbindPayBack();
    ignorePop = false;
    try { history.pushState({ ctPay: 1 }, "", "#order"); } catch (e4) {}
    function onPop() {
      if (ignorePop) { ignorePop = false; return; }
      goBack(sess, true);
    }
    function onHeaderBack(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      goBack(sess, false);
    }
    var headerBack = document.getElementById("op-x");
    var headerLabel = headerBack && headerBack.getAttribute("aria-label");
    if (headerBack) {
      headerBack.setAttribute("aria-label", "Back to order");
      headerBack.addEventListener("click", onHeaderBack, true);
    }
    window.addEventListener("popstate", onPop);
    unbindPayBack = function () {
      window.removeEventListener("popstate", onPop);
      if (headerBack) {
        headerBack.removeEventListener("click", onHeaderBack, true);
        if (headerLabel) headerBack.setAttribute("aria-label", headerLabel);
        else headerBack.setAttribute("aria-label", "Close order");
      }
    };
  }

  function showShell(requestId) {
    var sess = requestId && sessions[requestId];
    if (!sess) {
      sess = { requestId: requestId || "", abandoned: false, order: null, busy: false };
      if (requestId) sessions[requestId] = sess;
    }
    visible = sess;
    prefetchPay();
    var box = ensurePanel();
    var op = document.querySelector(".op");
    if (op) op.classList.add("op-step-pay");
    var scroll = document.getElementById("op-scroll");
    if (scroll) scroll.hidden = true;
    box.hidden = false;
    box.classList.remove("ct-warm");
    setPayWhen();
    var btn = document.getElementById("ct-pay-btn");
    if (btn) { btn.disabled = true; if (!btn.textContent) btn.textContent = "Pay"; }
    if (!sess.secretD) sess.secretD = defer();
    var w = warmCard();
    setWalletsVisible(w && w.walletsOn);
    if (w && w.stripe && w.elements && w.express) bindExpress(sess, w.stripe, w.elements, w.express);
    setMsg(w && w.ready ? "" : LOADING);
    if (w && !w.ready) w.onReady.push(function () { if (visible === sess) setMsg(""); });
    var box2 = document.getElementById("ct-pay");
    if (box2) box2.scrollTop = 0;
    bindPayBack(sess);
    return sess;
  }

  function returnToOrder() {
    if (visible && visible.secretD && visible.secretD.reject) {
      try { visible.secretD.reject(new Error(fail)); } catch (e) {}
    }
    if (typeof window.CT_API === "object") window.CT_API.orderBusy = false;
    teardown();
    setTimeout(maybeWarm, 0);
  }

  function goBack(sess, fromPop) {
    if (!sess) sess = visible;
    if (sess && sess.busy) {
      if (fromPop) try { history.pushState({ ctPay: 1 }, "", "#order"); } catch (e1) {}
      return;
    }
    if (sess) sess.abandoned = true;
    if (!fromPop) {
      ignorePop = true;
      try {
        if (history.state && history.state.ctPay) history.back();
      } catch (e2) { ignorePop = false; }
    }
    var order = sess && sess.order;
    returnToOrder();
    if (order) enqueueCancel(order);
  }

  function abandonPay(requestId) {
    var sess = requestId ? sessions[requestId] : visible;
    if (sess) sess.abandoned = true;
    if (sess && sess.order) enqueueCancel(sess.order);
    if (visible && (!requestId || visible === sess || visible.requestId === requestId)) {
      ignorePop = true;
      try {
        if (history.state && history.state.ctPay) history.back();
      } catch (e) { ignorePop = false; }
      returnToOrder();
    }
  }

  window.ctPrefetchPay = prefetchPay;
  window.ctShowPayShell = function (requestId) { return showShell(requestId); };
  window.ctAbandonPay = abandonPay;
  window.ctHidePayShell = function () { abandonPay(visible && visible.requestId); };
  window.ctWaitPendingCancel = waitPendingCancel;

  window.ctStartOnPagePay = function (opts) {
    opts = opts || {};
    var fallback = typeof opts.fallback === "function" ? opts.fallback : null;
    var pk = (typeof CT_STRIPE_PK === "string" && CT_STRIPE_PK.indexOf("pk_") === 0) ? CT_STRIPE_PK.trim() : "";
    var api = window.CT_API;
    var sess = opts.request_id ? sessions[opts.request_id] : visible;
    if (!sess) sess = showShell(opts.request_id);
    sess.order = { id: opts.id, ref: opts.ref, request_id: opts.request_id };
    sess.return_base = opts.return_base;
    if (!sess.secretD) sess.secretD = defer();

    function bailCancelled() {
      if (sess.secretD && sess.secretD.reject) { try { sess.secretD.reject(new Error(fail)); } catch (e) {} }
      enqueueCancel(sess.order);
      if (visible === sess) {
        ignorePop = true;
        try { if (history.state && history.state.ctPay) history.back(); } catch (e) { ignorePop = false; }
        returnToOrder();
      }
      if (typeof opts.onBack === "function") opts.onBack();
      return { cancelled: true };
    }

    if (sess.abandoned) return Promise.resolve(bailCancelled());
    if (!api || !api.url || !api.key) {
      abandonPay(opts.request_id);
      return fallback ? fallback() : Promise.reject(new Error(fail));
    }

    prefetchPay();

    return fetch(api.url + "/functions/v1/create-payment-intent", {
      method: "POST",
      headers: { apikey: api.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: opts.id,
        ref: opts.ref,
        request_id: opts.request_id
      })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (sess.abandoned) return bailCancelled();
        if (!r.ok || !j || !j.client_secret) {
          throw new Error((j && j.message) || fail);
        }
        sess.order.ref = j.ref || sess.order.ref;
        var usePk = (typeof j.publishable_key === "string" && j.publishable_key.indexOf("pk_") === 0)
          ? j.publishable_key
          : pk;
        if (!usePk) {
          if (fallback) {
            abandonPay(opts.request_id);
            return fallback();
          }
          throw new Error(fail);
        }
        return loadStripeJs().then(function () {
          if (sess.abandoned) return bailCancelled();
          return new Promise(function (resolve, reject) {
            if (sess.abandoned) { resolve(bailCancelled()); return; }
            var box = ensurePanel();
            var op = document.querySelector(".op");
            if (op) op.classList.add("op-step-pay");
            var scroll = document.getElementById("op-scroll");
            if (scroll) scroll.hidden = true;
            box.hidden = false;
            box.classList.remove("ct-warm");

            var amount = j.amount != null ? j.amount : opts.total_cents;
            var w = warm;
            var useWarm = !!(w && !w.failed && w.pk === usePk && w.stripe && w.elements && w.element);
            if (!useWarm && w && w.pk !== usePk) dropWarm();
            var stripe, elements, paymentElement, isReady;
            if (useWarm) {
              stripe = w.stripe; elements = w.elements; paymentElement = w.element;
              if (w.amount !== amount) { w.amount = amount; try { elements.update({ amount: amount }); } catch (e) {} }
            } else {
              dropWarm();
              stripe = window.Stripe(usePk);
              elements = stripe.elements({
                clientSecret: j.client_secret,
                appearance: appearance(),
                locale: "en"
              });
              paymentElement = elements.create("payment", paymentOptions());
              bindCardCollapse(paymentElement);
              paymentElement.mount("#ct-pay-element");
            }

            var btn = document.getElementById("ct-pay-btn");
            if (btn) {
              btn.textContent = "Pay " + money(amount);
              btn.disabled = true;
            }
            function onReady() {
              if (sess.abandoned || visible !== sess) return;
              sess.cardReady = true;
              setMsg("");
              if (btn && !sess.busy) btn.disabled = false;
            }
            sess.cardReady = false;
            if (useWarm && w.ready) onReady();
            else {
              setMsg(LOADING);
              if (useWarm) w.onReady.push(onReady);
              else paymentElement.on("ready", onReady);
            }

            function finishOk() {
              teardown();
              if (typeof opts.onPaid === "function") opts.onPaid();
              resolve();
            }
            sess.finishOk = finishOk;
            if (sess.secretD) sess.secretD.resolve(j.client_secret);
            var express = useWarm ? (w && w.express) : null;
            if (!express) express = mountExpress(useWarm ? w : { stripe: stripe, elements: elements, walletsOn: false });
            bindExpress(sess, stripe, elements, express);
            setWalletsVisible(!!(w && w.walletsOn));
            if (btn) btn.onclick = function () {
              if (!btn || sess.busy || btn.disabled || sess.abandoned) return;
              sess.busy = true;
              btn.disabled = true;
              setMsg("");
              var base = typeof opts.return_base === "string" ? opts.return_base : new URL(".", location.href.split("#")[0]).href;
              var returnUrl = new URL("order/", base).href;
              var go = useWarm
                ? elements.submit().then(function (sub) {
                    if (sub && sub.error) return { error: sub.error };
                    return stripe.confirmPayment({
                      elements: elements,
                      clientSecret: j.client_secret,
                      confirmParams: { return_url: returnUrl },
                      redirect: "if_required"
                    });
                  })
                : stripe.confirmPayment({
                    elements: elements,
                    confirmParams: { return_url: returnUrl },
                    redirect: "if_required"
                  });
              go.then(function (result) {
                if (result.error) {
                  sess.busy = false;
                  btn.disabled = false;
                  setMsg(result.error.message || fail);
                  return;
                }
                finishOk();
              }).catch(function () {
                sess.busy = false;
                btn.disabled = false;
                setMsg(fail);
              });
            };

            mounted = { element: paymentElement, cleanup: function () { teardown(); reject(new Error(fail)); } };
          });
        });
      });
    }).catch(function (err) {
      if (sess.secretD && sess.secretD.reject) {
        try { sess.secretD.reject(err); } catch (e) {}
      }
      if (sess.abandoned) return { cancelled: true };
      enqueueCancel(sess.order);
      abandonPay(opts.request_id);
      throw err;
    });
  };

  function onPageHide() {
    Object.keys(sessions).forEach(function (k) {
      var s = sessions[k];
      if (s && s.order && s.abandoned) enqueueCancel(s.order);
    });
    if (visible && visible.order && visible.abandoned) enqueueCancel(visible.order);
  }
  if (typeof window !== "undefined" && window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var onScheme = function () {
      if (warm && warm.elements) { try { warm.elements.update({ appearance: appearance() }); } catch (e) {} }
    };
    if (mq.addEventListener) mq.addEventListener("change", onScheme);
    else if (mq.addListener) mq.addListener(onScheme);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") onPageHide();
    });
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("change", function (e) {
      var t = e.target;
      if (t && t.name === "op-pay") setTimeout(maybeWarm, 0);
    }, true);
    document.addEventListener("click", function (e) {
      var t = e.target && e.target.closest && e.target.closest("#op-checkout, #op-viewCart, #op-when-edit, .op-stepper button, .op-remove");
      if (t) setTimeout(maybeWarm, 50);
    }, true);
    if (typeof MutationObserver === "function") {
      var warmTick = null;
      new MutationObserver(function () {
        if (warmTick) return;
        warmTick = setTimeout(function () { warmTick = null; maybeWarm(); }, 50);
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    function watchOverlay() {
      var op = document.querySelector(".op");
      if (!op) return false;
      function maybe() {
        if (op.classList.contains("op-open")) { prefetchPay(); maybeWarm(); }
      }
      maybe();
      if (typeof MutationObserver === "function") {
        new MutationObserver(maybe).observe(op, { attributes: true, attributeFilter: ["class"] });
      }
      return true;
    }
    if (!watchOverlay()) {
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchOverlay);
      else setTimeout(watchOverlay, 0);
      if (typeof MutationObserver === "function") {
        var boot = new MutationObserver(function () { if (watchOverlay()) boot.disconnect(); });
        boot.observe(document.documentElement, { childList: true, subtree: true });
      }
    }
  }
})();
