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

  var unbindPayBack = function () {};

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
      })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j || j.ok !== true) throw new Error((j && j.message) || fail);
        return j;
      });
    });
  }

  function ensurePanel() {
    var box = document.getElementById("ct-pay");
    if (box) return box;
    var panel = document.querySelector(".op-panel") || document.querySelector(".op") || document.body;
    box = document.createElement("div");
    box.id = "ct-pay";
    box.innerHTML =
      '<div id="ct-pay-element"></div>' +
      '<p class="ct-pay-msg" id="ct-pay-msg" role="alert"></p>' +
      '<button type="button" class="ct-pay-btn" id="ct-pay-btn">Pay</button>';
    panel.appendChild(box);
    return box;
  }

  function setMsg(text) {
    var el = document.getElementById("ct-pay-msg");
    if (el) el.textContent = text || "";
  }

  window.ctStartOnPagePay = function (opts) {
    opts = opts || {};
    var fallback = typeof opts.fallback === "function" ? opts.fallback : null;
    var pk = (typeof CT_STRIPE_PK === "string" && CT_STRIPE_PK.indexOf("pk_") === 0) ? CT_STRIPE_PK.trim() : "";

    var api = window.CT_API;
    if (!api || !api.url || !api.key) {
      return fallback ? fallback() : Promise.reject(new Error(fail));
    }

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
        if (!r.ok || !j || !j.client_secret) {
          throw new Error((j && j.message) || fail);
        }
        var usePk = (typeof j.publishable_key === "string" && j.publishable_key.indexOf("pk_") === 0)
          ? j.publishable_key
          : pk;
        if (!usePk) {
          if (fallback) return fallback();
          throw new Error(fail);
        }
        return loadStripeJs().then(function () {
          return new Promise(function (resolve, reject) {
            teardown();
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
            btn.textContent = "Pay " + money(amount);
            btn.disabled = true;
            setMsg("");
            paymentElement.on("ready", function () { btn.disabled = false; });

            var busy = false;
            var backing = false;
            var ignorePop = false;
            function finishOk() {
              teardown();
              if (typeof opts.onPaid === "function") opts.onPaid();
              resolve();
            }
            function returnToOrder() {
              if (typeof window.CT_API === "object") window.CT_API.orderBusy = false;
              teardown();
              if (typeof opts.onBack === "function") opts.onBack();
              resolve({ cancelled: true });
            }
            function goBack(fromPop) {
              if (backing) return;
              if (busy) {
                if (fromPop) try { history.pushState({ ctPay: 1 }, "", "#order"); } catch (e1) {}
                return;
              }
              backing = true;
              setMsg("");
              cancelUnpaidOrder({
                id: opts.id,
                ref: j.ref || opts.ref,
                request_id: opts.request_id
              }).then(function () {
                if (!fromPop) {
                  ignorePop = true;
                  try {
                    if (history.state && history.state.ctPay) history.back();
                  } catch (e2) { ignorePop = false; }
                }
                returnToOrder();
              }).catch(function (err) {
                backing = false;
                if (fromPop) try { history.pushState({ ctPay: 1 }, "", "#order"); } catch (e3) {}
                setMsg((err && err.message) || fail);
              });
            }
            try { history.pushState({ ctPay: 1 }, "", "#order"); } catch (e4) {}
            function onPop() {
              if (ignorePop) { ignorePop = false; return; }
              goBack(true);
            }
            function onHeaderBack(ev) {
              ev.preventDefault();
              ev.stopPropagation();
              if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
              goBack(false);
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
            btn.onclick = function () {
              if (busy || btn.disabled) return;
              busy = true;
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
                  busy = false;
                  btn.disabled = false;
                  setMsg(result.error.message || fail);
                  return;
                }
                finishOk();
              }).catch(function () {
                busy = false;
                btn.disabled = false;
                setMsg(fail);
              });
            };

            mounted = { element: paymentElement, cleanup: function () { teardown(); reject(new Error(fail)); } };
          });
        });
      });
    });
  };
})();
