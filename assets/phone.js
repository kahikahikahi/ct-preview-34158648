/* Phone helpers for Café Turquoise. Uses libphonenumber-js (min metadata).
   Default country is NZ: local numbers are parsed as New Zealand;
   numbers starting with + are validated for that country.
   Min metadata can lag on newer ranges (NZ 020). If the library rejects a
   well-formed 020/021/022/027/028/029 or NZ landline, a tight fallback still
   accepts it. Spaces, dashes, and +64 forms are normalised. */
(function (root) {
  function lib() {
    return root.libphonenumber || null;
  }
  function parse(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return null;
    var L = lib();
    var fn = L && (L.parsePhoneNumberFromString || L.parsePhoneNumber);
    if (!fn) return null;
    try {
      return fn(s, "NZ") || null;
    } catch (err) {
      return null;
    }
  }
  /* NZ mobile NSN 8–10: 2 + 0/1/2/7/8/9 + 6–8 digits (8–9 digits after 02, plus
     shorter historic 021). Landline: area 3,4,6,7,9 + 7-digit local. */
  function nzFallback(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return null;
    var n = s.replace(/[ \t\-\.\(\)]/g, "");
    if (/^00[1-9]/.test(n)) n = "+" + n.slice(2);
    var rest = null;
    if (/^\+64/.test(n)) rest = n.slice(3);
    else if (/^64[2-9]/.test(n)) rest = n.slice(2);
    else if (/^0[2-9]/.test(n)) rest = n.slice(1);
    else if (/^2[012789]\d{6,8}$/.test(n) || /^[34679]\d{7}$/.test(n)) rest = n;
    if (!rest) return null;
    if (!/^(2[012789]\d{6,8}|[34679]\d{7})$/.test(rest)) return null;
    return "+64" + rest;
  }
  root.ctParsePhone = function (raw) {
    var ph = parse(raw);
    if (ph && typeof ph.isValid === "function" && ph.isValid() && ph.number) {
      if (ph.number.indexOf("+642") === 0 && !/^\+642[012789]\d{6,8}$/.test(ph.number)) return null;
      return ph.number;
    }
    return nzFallback(raw);
  };
  root.ctFormatPhone = function (raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    var ph = parse(s);
    if (ph && typeof ph.isValid === "function" && ph.isValid()) {
      if (ph.country === "NZ" && typeof ph.formatNational === "function") return ph.formatNational();
      if (typeof ph.formatInternational === "function") return ph.formatInternational();
      return ph.number || s;
    }
    var e164 = nzFallback(s);
    if (!e164) return s;
    if (e164.indexOf("+64") === 0) {
      var rest = e164.slice(3);
      if (rest.charAt(0) === "2") return ctGroupPhoneDigits("0" + rest, [3, 3]);
      return ctGroupPhoneDigits("0" + rest, [2, 3]);
    }
    return e164;
  };
  root.ctRevealField = function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    try {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch (err) {
      el.scrollIntoView(true);
    }
    try {
      el.focus({ preventScroll: true });
    } catch (err2) {
      try { el.focus(); } catch (err3) {}
    }
  };

  function ctGroupPhoneDigits(digits, sizes) {
    var out = [], i = 0, s;
    for (s = 0; s < sizes.length && i < digits.length; s++) {
      out.push(digits.slice(i, i + sizes[s]));
      i += sizes[s];
    }
    if (i < digits.length) out.push(digits.slice(i));
    return out.join(" ");
  }
  root.ctFormatPhoneInput = function (raw) {
    var s = String(raw == null ? "" : raw);
    var plus = /^\s*\+/.test(s) || /^\s*00/.test(s);
    var digits = s.replace(/\D/g, "");
    if (/^\s*00/.test(s) && digits.indexOf("00") === 0) digits = digits.slice(2);
    if (plus) {
      if (!digits) return "+";
      if (digits === "6") return "+6";
      if (digits.indexOf("64") !== 0) return "+" + digits;
      var intl = digits.slice(2);
      if (!intl) return "+64";
      if (intl.charAt(0) === "2") return "+64 " + ctGroupPhoneDigits(intl, [2, 3]);
      return "+64 " + ctGroupPhoneDigits(intl, [1, 3]);
    }
    if (!digits) return "";
    if (digits.indexOf("64") === 0 && digits.length >= 8) {
      return root.ctFormatPhoneInput("+" + digits);
    }
    if (digits.charAt(0) === "0" && digits.charAt(1) === "2") return ctGroupPhoneDigits(digits, [3, 3]);
    if (digits.charAt(0) === "0") return ctGroupPhoneDigits(digits, [2, 3]);
    return digits;
  };
  function ctPhoneDigitCount(s, end) {
    return String(s).slice(0, end == null ? undefined : end).replace(/\D/g, "").length;
  }
  function ctSetPhoneCursor(el, digitCount) {
    var v = el.value, pos = 0, seen = 0;
    if (v.charAt(0) === "+" && digitCount === 0) pos = 1;
    else {
      while (pos < v.length && seen < digitCount) {
        if (/\d/.test(v.charAt(pos))) seen++;
        pos++;
      }
    }
    try { el.setSelectionRange(pos, pos); } catch (err) {}
  }
  function ctApplyPhoneMask(el, ev) {
    var prev = el.getAttribute("data-ct-phone-val");
    if (prev == null) prev = "";
    var cur = el.value;
    var digitsBefore = ctPhoneDigitCount(cur, el.selectionStart);
    if (ev && ev.inputType === "deleteContentBackward" && cur.replace(/\D/g, "") === prev.replace(/\D/g, "")) {
      var cut = Math.max(0, digitsBefore - 1);
      var rawDigits = cur.replace(/\D/g, "");
      var plus = /^\s*\+/.test(cur) || /^\s*\+/.test(prev);
      rawDigits = rawDigits.slice(0, cut) + rawDigits.slice(cut + 1);
      cur = (plus ? "+" : "") + rawDigits;
      digitsBefore = cut;
    }
    var formatted = root.ctFormatPhoneInput(cur);
    if (el.value !== formatted) el.value = formatted;
    el.setAttribute("data-ct-phone-val", formatted);
    ctSetPhoneCursor(el, digitsBefore);
  }
  function ctAttachPhoneMask(el) {
    if (!el || el.getAttribute("data-ct-phone-mask") === "1") return;
    if (el.closest && (el.closest("[data-staff], .staff-app, #staff, .st-login"))) return;
    if (el.id && /staff|login/i.test(el.id) && el.id !== "op-phone" && el.id !== "bk-phone") return;
    el.setAttribute("data-ct-phone-mask", "1");
    if (!el.getAttribute("inputmode")) el.setAttribute("inputmode", "tel");
    var initial = root.ctFormatPhoneInput(el.value);
    if (el.value !== initial) {
      el.value = initial;
      try {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (err) {}
    }
    el.setAttribute("data-ct-phone-val", el.value);
    el.addEventListener("input", function (ev) { ctApplyPhoneMask(el, ev); }, true);
  }
  function ctWatchPhoneFields() {
    /* Auto spacing of the phone fields is switched off: the field keeps exactly what the
       customer types. Validation still works on the raw value (ctParsePhone ignores spaces). */
  }
  root.ctAttachPhoneMask = ctAttachPhoneMask;
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ctWatchPhoneFields);
    else ctWatchPhoneFields();
    if (typeof MutationObserver === "function") {
      new MutationObserver(ctWatchPhoneFields).observe(document.documentElement, { childList: true, subtree: true });
    }
  }
})(typeof window !== "undefined" ? window : this);
