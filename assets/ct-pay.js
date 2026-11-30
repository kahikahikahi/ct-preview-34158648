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

  function appearance() {
    var dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    return {
      theme: "flat",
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
        ".Tab--selected": { boxShadow: "none", backgroundColor: dark ? "#1a1a1a" : "#f3f3f3" },
        ".Block": { boxShadow: "none", border: "0" },
        ".Label": { fontWeight: "400" }
      }
    };
  }

  function teardown() {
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
    setPayWhen();
    var btn = document.getElementById("ct-pay-btn");
    if (btn) { btn.disabled = true; if (!btn.textContent) btn.textContent = "Pay"; }
    setMsg("");
    bindPayBack(sess);
    return sess;
  }

  function returnToOrder() {
    if (typeof window.CT_API === "object") window.CT_API.orderBusy = false;
    teardown();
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

    function bailCancelled() {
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

            var stripe = window.Stripe(usePk);
            var elements = stripe.elements({
              clientSecret: j.client_secret,
              appearance: appearance(),
              locale: "en"
            });
            var paymentElement = elements.create("payment", {
              layout: { type: "accordion", defaultCollapsed: false, radios: "never", spacedAccordionItems: false },
              wallets: { applePay: "auto", googlePay: "auto" }
            });
            paymentElement.mount("#ct-pay-element");

            var btn = document.getElementById("ct-pay-btn");
            var amount = j.amount != null ? j.amount : opts.total_cents;
            if (btn) {
              btn.textContent = "Pay " + money(amount);
              btn.disabled = true;
            }
            setMsg("");
            paymentElement.on("ready", function () {
              if (sess.abandoned) return;
              if (btn) btn.disabled = false;
            });

            function finishOk() {
              teardown();
              if (typeof opts.onPaid === "function") opts.onPaid();
              resolve();
            }
            if (btn) btn.onclick = function () {
              if (!btn || sess.busy || btn.disabled || sess.abandoned) return;
              sess.busy = true;
              btn.disabled = true;
              setMsg("");
              var base = typeof opts.return_base === "string" ? opts.return_base : new URL(".", location.href.split("#")[0]).href;
              var returnUrl = new URL("order/?ref=" + encodeURIComponent(j.ref || opts.ref || ""), base).href;
              stripe.confirmPayment({
                elements: elements,
                confirmParams: { return_url: returnUrl },
                redirect: "if_required"
              }).then(function (result) {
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
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") onPageHide();
    });
    window.addEventListener("pagehide", onPageHide);
    function watchOverlay() {
      var op = document.querySelector(".op");
      if (!op) return false;
      function maybe() {
        if (op.classList.contains("op-open")) prefetchPay();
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
