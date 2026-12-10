/* ===========================================================================
   HighLevel -> Deals & PNL.

   A HighLevel workflow (Opportunity stage changed -> Custom Webhook) posts the
   client's policy fields to the ghl_intake function in Supabase, which drops
   them in this account's ghl_inbox. Each time Deals & PNL loads (or comes back
   into view) it picks up anything new: a new client becomes a deal, and a later
   stage change updates the same deal. Deals are matched to HighLevel by the
   contact's id, so a client is never added twice.

   Setup lives in supabase-ghl-setup.sql and in Settings -> HighLevel.
   =========================================================================== */
(function (global) {
  "use strict";

  var api = null;          // hooks from pnl.html (see attach)
  var busy = false;
  var lastRun = 0;

  /* ---------- small parsers ---------- */

  function clean(v) {
    if (v == null) return "";
    var s = String(v).trim();
    if (!s || /^\{\{.*\}\}$/.test(s) || s.toLowerCase() === "null" || s.toLowerCase() === "undefined") return "";
    return s;
  }
  function money(v) {
    var s = clean(v).replace(/[$,\s]/g, "");
    if (!s) return null;
    var n = parseFloat(s);
    return isNaN(n) ? null : n;
  }
  function pad(n) { return String(n).padStart(2, "0"); }
  var MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  // HighLevel prints dates several ways depending on the account's settings.
  function parseDate(v) {
    var s = clean(v);
    if (!s) return "";
    var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return m[1] + "-" + pad(m[2]) + "-" + pad(m[3]);
    m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
    if (m) { var y = m[3].length === 2 ? "20" + m[3] : m[3]; return y + "-" + pad(m[1]) + "-" + pad(m[2]); }
    m = s.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
    if (m && MON[m[1].toLowerCase()]) return m[3] + "-" + pad(MON[m[1].toLowerCase()]) + "-" + pad(m[2]);
    m = s.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})/);
    if (m && MON[m[2].toLowerCase()]) return m[3] + "-" + pad(MON[m[2].toLowerCase()]) + "-" + pad(m[1]);
    var t = Date.parse(s);
    if (!isNaN(t)) { var d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
    return "";
  }
  function parseDay(v) {
    var s = clean(v);
    if (!s) return null;
    var iso = /\d{4}|\//.test(s) ? parseDate(s) : "";
    if (iso) return parseInt(iso.slice(8, 10), 10);
    var m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
    if (!m) return null;
    var n = parseInt(m[1], 10);
    return n >= 1 && n <= 31 ? n : null;
  }
  function digits(v) { return String(v || "").replace(/\D/g, "").slice(-10); }
  function norm(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }

  /* ---------- carrier / product names -> the comp guide's names ---------- */

  var CARRIER_ALIASES = [
    [/amicable|amam/, "American-Amicable"],
    [/corebridge|\baig\b|american general/, "Corebridge Financial"],
    [/forester/, "Foresters"],
    [/omaha/, "Mutual of Omaha"],
    [/transamerica/, "Transamerica"],
    [/united home/, "United Home Life"],
    [/kansas city|\bkcl\b/, "Kansas City Life"],
    [/liberty bankers/, "Liberty Bankers"],
    [/\bf\s*&\s*g\b|fidelity\s*&\s*guar|fidelity and guar/, "F&G"],
    [/banner|\blga\b|legal\s*&\s*general/, "Banner Life"],
    [/american home|\bahl\b/, "American Home Life (AHL)"],
    [/\belco\b/, "Elco Mutual"],
    [/cica/, "CICA Life"]
  ];
  function mapCarrier(raw) {
    var s = clean(raw);
    if (!s) return "";
    var keys = Object.keys(global.COMP_CARRIERS || {});
    for (var i = 0; i < keys.length; i++) if (norm(keys[i]) === norm(s)) return keys[i];
    var low = s.toLowerCase();
    for (var j = 0; j < CARRIER_ALIASES.length; j++) if (CARRIER_ALIASES[j][0].test(low)) return CARRIER_ALIASES[j][1];
    return s;   // a carrier the comp guide doesn't know keeps its HighLevel name
  }
  function mapProduct(carrier, raw) {
    var s = clean(raw);
    if (!s) return "";
    var c = (global.COMP_CARRIERS || {})[carrier];
    if (!c || !c.products) return s;
    var keys = Object.keys(c.products), n = norm(s);
    for (var i = 0; i < keys.length; i++) if (norm(keys[i]) === n) return keys[i];
    // "Home Protector 30 yr" -> "Home Protector"; take the longest guide name inside it
    var best = null;
    keys.forEach(function (k) { var nk = norm(k); if (nk.length >= 3 && n.indexOf(nk) !== -1 && (!best || nk.length > norm(best).length)) best = k; });
    if (best) return best;
    // "SimpliNow Legacy Max" -> "Simplinow Legacy Max SIWL"; only when exactly one guide name fits
    var hits = keys.filter(function (k) { return n.length >= 4 && norm(k).indexOf(n) !== -1; });
    if (hits.length === 1) return hits[0];
    return s;
  }

  function mapStage(raw) {
    var s = clean(raw).toLowerCase();
    if (!s) return "";
    if (/charge ?back/.test(s)) return "Chargeback";
    if (/declin/.test(s)) return "Declined";
    if (/cancel|not taken|lapse/.test(s)) return "Cancelled";
    if (/approv|issued|paid|placed|in force|inforce/.test(s)) return "Issued";
    if (/pending|underwrit/.test(s)) return "Pending";
    if (/submit|new/.test(s)) return "Submitted";
    return "";
  }

  /* ---------- turn one HighLevel message into a deal ---------- */

  function fieldsFrom(d) {
    var f = {};
    var name = (clean(d.first_name) + " " + clean(d.last_name)).trim() || clean(d.full_name) || clean(d.name);
    if (name) f.client = name;
    var carrier = mapCarrier(d.carrier || d.provider || d.carrier_mp);
    if (!carrier) carrier = mapCarrier(d.carrier_mp);
    if (carrier) f.carrier = carrier;
    var product = mapProduct(carrier, d.product);
    if (product) f.policy = product;
    var face = money(d.face); if (face != null) f.face = face;
    var monthly = money(d.monthly); if (monthly != null) f.monthly = monthly;
    var annual = money(d.annual);
    if (annual != null && annual > 0) f.ap = annual;
    else if (monthly != null) f.ap = Math.round(monthly * 12 * 100) / 100;
    if (clean(d.policy_number)) f.policyNum = clean(d.policy_number);
    if (clean(d.beneficiary)) f.beneficiary = clean(d.beneficiary);
    if (clean(d.phone)) f.phone = clean(d.phone);
    if (clean(d.email)) f.email = clean(d.email);
    if (clean(d.lead_source)) f.lead = clean(d.lead_source);
    var st = api && api.normState ? api.normState(clean(d.home_state) || clean(d.state)) : "";
    if (st) f.state = st;
    var eff = parseDate(d.effective_date);
    if (eff) f.issuedDate = eff;
    var day = parseDay(d.monthly_draft);
    if (day == null) { var ini = parseDate(d.initial_draft); if (ini) day = parseInt(ini.slice(8, 10), 10); }
    if (day != null) f.draftDay = day;
    return f;
  }

  function findMatch(deals, contactId, f) {
    if (contactId) {
      var byId = deals.find(function (x) { return x.ghlId === contactId; });
      if (byId) return byId;
    }
    // A client already typed in by hand: claim it instead of adding a second copy.
    var free = deals.filter(function (x) { return !x.ghlId; }).sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    var ph = digits(f.phone);
    if (ph.length === 10) {
      var byPhone = free.find(function (x) { return digits(x.phone) === ph; });
      if (byPhone) return byPhone;
    }
    var nm = norm(f.client);
    if (nm) {
      var byName = free.find(function (x) { return norm(x.client) === nm; });
      if (byName) return byName;
    }
    return null;
  }

  function commissionFor(deal, d) {
    if (deal.ap == null) return null;
    var info = api.compLookup(deal.carrier, deal.policy, api.getSetting("contractLevel"));
    if (info && !info.miss && info.rate != null) return Math.round(deal.ap * info.rate / 100 * 9 / 12 * 100) / 100;
    var pct = money(d.commission_pct);
    if (pct != null && pct > 0) return Math.round(deal.ap * pct / 100 * 9 / 12 * 100) / 100;
    return null;
  }

  // Returns { deal, created, statusChanged }
  function applyOne(state, row) {
    var d = row.data || {};
    var contactId = clean(row.contact_id || d.contact_id);
    var f = fieldsFrom(d);
    var status = mapStage(row.stage || d.stage);
    var deal = findMatch(state.deals, contactId, f);
    var created = false, prevStatus = deal ? deal.status : null;
    var today = api.todayStr();

    if (!deal) {
      if (!f.client) return null;                       // nothing usable
      deal = {
        id: api.uid(), date: today, client: "", policy: "", carrier: "",
        face: null, monthly: null, ap: null, com: null, lead: "",
        status: status || "Submitted", issuedDate: "", paid: false, reqs: false,
        notes: "", draftDay: null, state: "", beneficiary: "", policyNum: "",
        phone: "", email: "", folder: "", referrals: false
      };
      var why = clean(d.why);
      if (why) deal.notes = "Why they wanted the policy: " + why;
      state.deals.push(deal);
      created = true;
    }
    if (contactId) deal.ghlId = contactId;
    Object.keys(f).forEach(function (k) { deal[k] = f[k]; });   // HighLevel has the latest
    if (status) deal.status = status;

    // Commission: worked out from your comp guide, never over one you typed yourself.
    if (deal.com == null || deal.ghlComAuto) {
      var com = commissionFor(deal, d);
      if (com != null) { deal.com = com; deal.ghlComAuto = true; }
    }

    var changed = deal.status !== prevStatus;
    if (changed && deal.status === "Declined") deal.declinedAt = today;
    if (changed && deal.status === "Chargeback") deal.cbAt = today;
    if (deal.status === "Issued" && !deal.issuedDate) deal.issuedDate = today;
    deal.ghlSyncedAt = new Date().toISOString();
    return { deal: deal, created: created, statusChanged: changed && !created };
  }

  /* ---------- pick up the inbox ---------- */

  function sync(force) {
    if (!api || busy) return Promise.resolve(null);
    var sb = api.client(), uid = api.userId();
    if (!sb || !uid) return Promise.resolve(null);
    if (!force && Date.now() - lastRun < 15000) return Promise.resolve(null);
    busy = true; lastRun = Date.now();
    return sb.from("ghl_inbox").select("id,contact_id,stage,data,received_at")
      .eq("user_id", uid).eq("done", false).order("id", { ascending: true }).limit(200)
      .then(function (res) {
        if (res.error) {
          // Table not there yet = the SQL hasn't been run. Stay quiet.
          return null;
        }
        var rows = res.data || [];
        if (!rows.length) return { created: 0, updated: 0 };
        var state = api.getState(), out = { created: 0, updated: 0, names: [], chargebacks: [] }, ids = [];
        rows.forEach(function (r) {
          ids.push(r.id);
          try {
            var x = applyOne(state, r);
            if (!x) return;
            if (x.created) out.created++; else out.updated++;
            if (out.names.indexOf(x.deal.client) === -1) out.names.push(x.deal.client);
            if (x.deal.status === "Chargeback" && (x.statusChanged || x.created)) out.chargebacks.push(x.deal.id);
          } catch (e) { console.error("HighLevel import failed for row " + r.id, e); }
        });
        api.save();
        out.chargebacks.forEach(function (id) { try { api.onChargeback(id); } catch (e) {} });
        api.render();
        toast(out);
        return sb.from("ghl_inbox").update({ done: true }).in("id", ids).then(function () { return out; });
      })
      .catch(function (e) { console.error("HighLevel sync", e); return null; })
      .then(function (r) { busy = false; return r; });
  }

  function toast(out) {
    if (!out || !(out.created || out.updated)) return;
    var parts = [];
    if (out.created) parts.push(out.created + " new deal" + (out.created === 1 ? "" : "s"));
    if (out.updated) parts.push(out.updated + " update" + (out.updated === 1 ? "" : "s"));
    var el = document.createElement("div");
    el.setAttribute("role", "status");
    el.style.cssText = "position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:90;max-width:min(92vw,520px);" +
      "background:var(--surface-1,#fff);color:var(--text-primary,#111);border:1px solid var(--border,#ddd);border-radius:10px;" +
      "padding:10px 14px;font-size:13.5px;box-shadow:0 6px 20px rgba(0,0,0,.18)";
    var names = out.names.slice(0, 4).join(", ") + (out.names.length > 4 ? " +" + (out.names.length - 4) + " more" : "");
    el.textContent = "From HighLevel: " + parts.join(" and ") + (names ? " (" + names + ")" : "");
    document.body.appendChild(el);
    setTimeout(function () { el.style.transition = "opacity .4s"; el.style.opacity = "0"; }, 7000);
    setTimeout(function () { el.remove(); }, 7600);
  }

  /* ---------- Settings -> HighLevel ---------- */

  // The key/value pairs to type into HighLevel's Custom Webhook action.
  var BODY_FIELDS = [
    ["stage", null],
    ["contact_id", "{{contact.id}}"],
    ["first_name", "{{contact.first_name}}"],
    ["last_name", "{{contact.last_name}}"],
    ["phone", "{{contact.phone}}"],
    ["email", "{{contact.email}}"],
    ["state", "{{contact.state}}"],
    ["home_state", "{{contact.home_state}}"],
    ["carrier", "{{contact.insurace_provider}}"],
    ["carrier_mp", "{{contact.name_of_carrier__mortgage_protection}}"],
    ["product", "{{contact.option_1__insurance_product__mortgage_protection}}"],
    ["policy_number", "{{contact.policy_}}"],
    ["face", "{{contact.face_amount}}"],
    ["monthly", "{{contact.monthly_premium}}"],
    ["annual", "{{contact.policy_annual_premium}}"],
    ["beneficiary", "{{contact.policy_beneficiary}}"],
    ["initial_draft", "{{contact.initial_draft}}"],
    ["monthly_draft", "{{contact.monthly_draft}}"],
    ["effective_date", "{{contact.policy_effective_date__mortgage_protection}}"],
    ["lead_source", "{{contact.lead_source}}"],
    ["commission_pct", "{{contact.commission___mortgage_protection}}"],
    ["why", "{{contact.their_why_for_having_the_policy}}"]
  ];

  function settingsSection(wrap) {
    var note = function (t) { var p = document.createElement("div"); p.className = "hs-note"; p.innerHTML = t; return p; };
    if (!api || !api.client() || !api.userId()) { wrap.appendChild(note("Log in to connect HighLevel.")); return; }
    var box = document.createElement("div");
    box.appendChild(note("New clients you move to <b>Policy Submitted</b> in HighLevel show up here as deals, and later stage changes update them. Setup steps: in the HighLevel workflow, add a <b>Custom Webhook</b> with the values below."));
    var status = document.createElement("div"); status.className = "hs-note"; status.textContent = "Loading your connection code…";
    box.appendChild(status);
    wrap.appendChild(box);

    api.client().rpc("ghl_my_code").then(function (res) {
      if (res.error) {
        status.innerHTML = "Not set up yet: run <b>supabase-ghl-setup.sql</b> in your Supabase SQL Editor first, then reopen Settings.";
        return;
      }
      var code = res.data;
      status.remove();
      var cfg = global.HUB_CLOUD || {};
      var rows = [
        ["Method", "POST"],
        ["URL", (cfg.url || "").replace(/\/$/, "") + "/rest/v1/rpc/ghl_intake"],
        ["Header: apikey", cfg.anonKey || ""],
        ["Header: Prefer", "params=single-object"],
        ["Content-Type", "application/json"],
        ["Body: token", code]
      ];
      var tbl = document.createElement("div");
      tbl.style.cssText = "display:flex;flex-direction:column;gap:6px;margin:6px 0 10px";
      rows.forEach(function (r) { tbl.appendChild(copyRow(r[0], r[1])); });
      box.appendChild(tbl);
      box.appendChild(note("Then add these body fields (key → value). Set <b>stage</b> to the name of the stage that workflow is for, e.g. <code>Submitted</code>, <code>Pending</code>, <code>Approved</code>, <code>Declined</code>, <code>Chargeback</code> or <code>Cancelled</code>."));
      var list = document.createElement("div");
      list.style.cssText = "display:flex;flex-direction:column;gap:4px;margin:6px 0 10px";
      BODY_FIELDS.forEach(function (b) { list.appendChild(copyRow(b[0], b[1] || "Submitted (or the stage's name)", !b[1])); });
      box.appendChild(list);

      var btns = document.createElement("div"); btns.className = "hs-row";
      var check = document.createElement("button"); check.className = "hs-btn"; check.textContent = "Check for new deals now";
      var msg = document.createElement("span"); msg.className = "hs-note"; msg.style.margin = "0";
      check.onclick = function () {
        msg.textContent = "Checking…";
        sync(true).then(function (o) { msg.textContent = !o ? "Couldn't check right now." : (o.created || o.updated) ? "Done — see the toast." : "Nothing new from HighLevel."; });
      };
      var reset = document.createElement("button"); reset.className = "hs-btn danger"; reset.textContent = "Make a new code";
      reset.onclick = function () {
        if (!confirm("Make a new connection code? Your HighLevel webhooks stop working until you paste the new code into them.")) return;
        api.client().rpc("ghl_new_code").then(function () { if (global.HubSettings) HubSettings.refresh(); });
      };
      btns.appendChild(check); btns.appendChild(reset); btns.appendChild(msg);
      box.appendChild(btns);
      box.appendChild(note("Keep the code private: anyone with it can add deals to your tracker (they can't read or change anything). If it ever gets out, make a new one."));
    });
  }

  function copyRow(label, value, isHint) {
    var row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:8px;font-size:12px";
    var l = document.createElement("span"); l.textContent = label;
    l.style.cssText = "min-width:104px;color:var(--text-secondary);flex-shrink:0";
    var v = document.createElement("code"); v.textContent = value;
    v.style.cssText = "flex:1;min-width:0;overflow-wrap:anywhere;font-size:11.5px;background:var(--page);border:1px solid var(--border);border-radius:6px;padding:3px 6px" + (isHint ? ";color:var(--text-muted)" : "");
    row.appendChild(l); row.appendChild(v);
    if (!isHint) {
      var b = document.createElement("button"); b.className = "hs-btn"; b.textContent = "Copy"; b.style.padding = "3px 8px";
      b.onclick = function () {
        var done = function () { b.textContent = "Copied"; setTimeout(function () { b.textContent = "Copy"; }, 1200); };
        if (navigator.clipboard) navigator.clipboard.writeText(value).then(done, done); else done();
      };
      row.appendChild(b);
    }
    return row;
  }

  global.HubGHL = {
    attach: function (hooks) {
      api = hooks;
      if (global.HubSettings) HubSettings.register({ title: "HighLevel", order: 70, render: settingsSection });
      document.addEventListener("visibilitychange", function () { if (!document.hidden) sync(false); });
    },
    sync: sync,
    // exposed for tests
    _t: { parseDate: parseDate, parseDay: parseDay, mapCarrier: mapCarrier, mapProduct: mapProduct, mapStage: mapStage, applyOne: applyOne, fieldsFrom: fieldsFrom, setApi: function (a) { api = a; }, patchApi: function (o) { Object.keys(o).forEach(function (k) { api[k] = o[k]; }); } }
  };
})(window);
