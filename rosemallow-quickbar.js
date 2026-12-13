// rosemallow-quickbar v1.0.1
// Dashboard quick-switch toolbar (built from dashboards tagged with a top-level
// "quickbar" key) + Most Recently Used controls (from the logbook), with
// larger, phone-friendly type for the view it sits in.
const QB_VERSION = "1.0.1";
const QB_TAG = "quickbar";
const QB_TTL = 5 * 60 * 1000;
const QB_BAD = new Set(["unavailable", "unknown", undefined, null, ""]);
const QB_PHYSICAL = new Set(["light", "switch", "fan", "lock", "cover"]);
const QB_FONT = { "2xs": 9, xs: 10, s: 12, m: 14, l: 16, xl: 20, "2xl": 24, "3xl": 28 };
const qbCfg = new Map();
let qbTagged = null;

const qbEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const qbDomain = (e) => e.split(".")[0];
const qbSeg = () => location.pathname.split("/")[1] || "lovelace";

function qbDashConfig(hass, urlPath) {
  const hit = qbCfg.get(urlPath);
  if (hit && Date.now() - hit.t < QB_TTL) return hit.p;
  const p = hass
    .callWS({ type: "lovelace/config", url_path: urlPath === "lovelace" ? null : urlPath })
    .catch(() => null);
  qbCfg.set(urlPath, { t: Date.now(), p });
  return p;
}

function qbTaggedDashboards(hass) {
  if (qbTagged && Date.now() - qbTagged.t < QB_TTL) return qbTagged.p;
  const panels = Object.values(hass.panels || {}).filter(
    (p) => p.component_name === "lovelace" && (!p.require_admin || hass.user?.is_admin)
  );
  const p = Promise.all(
    panels.map(async (pn) => {
      const cfg = await qbDashConfig(hass, pn.url_path);
      const tag = cfg && cfg[QB_TAG];
      if (!tag) return null;
      const t = typeof tag === "object" ? tag : {};
      return {
        seg: pn.url_path,
        name: t.name || pn.title || pn.url_path,
        icon: t.icon || pn.icon || "mdi:view-dashboard",
        order: Number.isFinite(t.order) ? t.order : 100,
      };
    })
  ).then((list) => list.filter(Boolean).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)));
  qbTagged = { t: Date.now(), p };
  return p;
}

// Walk a dashboard config and collect entity ids (+ the tile config that shows each one)
function qbCollect(cfg, domains) {
  const ents = new Set();
  const tiles = new Map();
  const add = (e, card) => {
    if (typeof e !== "string" || !e.includes(".")) return;
    if (domains && !domains.includes(qbDomain(e))) return;
    ents.add(e);
    if (!card || tiles.has(e)) return;
    if (card.type === "tile") tiles.set(e, card);
    else if (card.name) tiles.set(e, { type: "tile", entity: e, name: card.name });
  };
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    if (n.type === "custom:rosemallow-quickbar") return;
    add(n.entity, n);
    if (Array.isArray(n.entities)) n.entities.forEach((x) => add(typeof x === "string" ? x : x?.entity, null));
    for (const k of ["views", "sections", "cards", "card"]) if (n[k]) walk(n[k]);
  };
  walk(cfg);
  return { ents: [...ents], tiles };
}

function qbNavigate(path) {
  history.pushState(null, "", path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
}

class RosemallowQuickbar extends HTMLElement {
  static getStubConfig() {
    return { mru_count: 6 };
  }

  setConfig(config) {
    this._c = Object.assign(
      {
        show_toolbar: true,
        show_mru: true,
        mru_title: "Recently used",
        mru_count: 6,
        mru_days: 14,
        columns: 2,
        columns_wide: 4,
        include_physical: true,
        people: null,
        domains: ["light", "switch", "scene", "script", "fan", "lock", "cover", "climate", "input_boolean", "media_player", "button", "valve", "vacuum"],
        entities: [],
        exclude: [],
        font_scale: 1.15,
      },
      config || {}
    );
    this._tiles = new Map();
    this._stats = null;
    if (this.shadowRoot) this._render();
  }

  getCardSize() {
    return 3;
  }

  getGridOptions() {
    return { columns: "full", rows: "auto" };
  }

  connectedCallback() {
    this._applyScale(0);
    if (this._hass) this._load();
    clearInterval(this._iv);
    this._iv = setInterval(() => this._loadMru(), 10 * 60 * 1000);
  }

  disconnectedCallback() {
    clearInterval(this._iv);
    clearTimeout(this._deb);
  }

  set hass(h) {
    const first = !this._hass;
    this._hass = h;
    if (!this.shadowRoot) this._build();
    if (first) this._load();
    for (const el of this._tiles.values()) el.hass = h;
    this._watch(h);
  }

  _allowed() {
    const h = this._hass;
    const ids = this._c.people || Object.keys(h.states).filter((e) => e.startsWith("person."));
    return new Set(ids.map((p) => h.states[p]?.attributes?.user_id).filter(Boolean));
  }

  _applyScale(tries) {
    const s = Number(this._c?.font_scale);
    if (!s || s === 1) return;
    let n = this;
    for (let i = 0; i < 60 && n; i++) {
      n = n.parentNode || n.host;
      if (n?.tagName && /^HUI-(SECTIONS|MASONRY|PANEL|SIDEBAR)-VIEW$/.test(n.tagName)) {
        for (const [k, v] of Object.entries(QB_FONT)) n.style.setProperty(`--ha-font-size-${k}`, `${Math.round(v * s)}px`);
        return;
      }
    }
    if (tries < 10) setTimeout(() => this._applyScale(tries + 1), 300);
  }

  _build() {
    const root = this.attachShadow({ mode: "open" });
    const s = Number(this._c.font_scale) || 1;
    root.innerHTML = `
      <style>
        :host { display:block; }
        .wrap { padding: 4px 0; }
        .bar { display:flex; gap:8px; flex-wrap:wrap; }
        .chip { flex:1 1 0; min-width:0; min-height:46px; display:flex; align-items:center; justify-content:center; gap:8px;
          padding:8px 12px; border-radius:999px; border:1px solid var(--divider-color);
          background:var(--ha-card-background, var(--card-background-color)); color:var(--primary-text-color);
          font-family:inherit; font-size:${Math.round(15 * s)}px; font-weight:600; cursor:pointer; -webkit-tap-highlight-color:transparent; }
        .chip ha-icon { --mdc-icon-size:${Math.round(22 * s)}px; flex:none; }
        .chip span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .chip.active { background:var(--primary-color); color:var(--text-primary-color, #fff); border-color:transparent; }
        .head { display:flex; align-items:baseline; justify-content:space-between; margin:16px 4px 8px;
          font-size:${Math.round(13 * s)}px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--secondary-text-color); }
        .head button { background:none; border:none; color:var(--primary-color); font:inherit; font-size:${Math.round(12 * s)}px; cursor:pointer; text-transform:none; letter-spacing:0; }
        .mru { display:grid; gap:8px; grid-template-columns:repeat(var(--qb-cols,2), minmax(0,1fr)); }
        @media (min-width: 900px) { .mru { grid-template-columns:repeat(var(--qb-cols-wide,4), minmax(0,1fr)); } }
        .empty { color:var(--secondary-text-color); font-size:${Math.round(14 * s)}px; padding:4px; }
        [hidden] { display:none !important; }
      </style>
      <div class="wrap">
        <nav class="bar" id="bar"></nav>
        <div id="mruBox">
          <div class="head"><span id="mruTitle"></span><button id="reload" title="Refresh">Refresh</button></div>
          <div class="mru" id="mru"></div>
          <div class="empty" id="empty" hidden>Controls you use from this dashboard will show up here.</div>
        </div>
      </div>`;
    root.getElementById("bar").addEventListener("click", (ev) => {
      const b = ev.target.closest(".chip");
      if (b && !b.classList.contains("active")) qbNavigate("/" + b.dataset.seg);
    });
    root.getElementById("reload").addEventListener("click", () => this._loadMru());
    this._render();
  }

  _render() {
    const r = this.shadowRoot;
    if (!r) return;
    r.getElementById("bar").hidden = !this._c.show_toolbar;
    r.getElementById("mruBox").hidden = !this._c.show_mru;
    r.getElementById("mruTitle").textContent = this._c.mru_title;
    const m = r.getElementById("mru");
    m.style.setProperty("--qb-cols", this._c.columns);
    m.style.setProperty("--qb-cols-wide", this._c.columns_wide);
  }

  async _load() {
    this._applyScale(0);
    if (this._c.show_toolbar) this._loadBar();
    if (this._c.show_mru) this._loadMru();
  }

  async _loadBar() {
    const list = await qbTaggedDashboards(this._hass);
    const cur = qbSeg();
    this.shadowRoot.getElementById("bar").innerHTML = list
      .map(
        (d) =>
          `<button class="chip ${d.seg === cur ? "active" : ""}" data-seg="${qbEsc(d.seg)}" title="${qbEsc(d.name)}">` +
          `<ha-icon icon="${qbEsc(d.icon)}"></ha-icon><span>${qbEsc(d.name)}</span></button>`
      )
      .join("");
  }

  async _loadMru() {
    const h = this._hass;
    if (!h || !this._c.show_mru) return;
    const cfg = await qbDashConfig(h, qbSeg());
    const { ents, tiles } = qbCollect(cfg, this._c.domains);
    const ex = new Set(this._c.exclude || []);
    const cands = [...new Set([...ents, ...(this._c.entities || [])])].filter((e) => !ex.has(e));
    this._cands = cands;
    this._tileCfg = tiles;
    if (!cands.length) return this._show([]);
    let rows = [];
    try {
      rows = await h.callWS({
        type: "logbook/get_events",
        start_time: new Date(Date.now() - this._c.mru_days * 864e5).toISOString(),
        entity_ids: cands,
      });
    } catch (e) {
      console.warn("rosemallow-quickbar: logbook query failed", e);
    }
    const allowed = this._allowed();
    const last = {};
    const stats = {};
    rows.sort((a, b) => a.when - b.when);
    for (const r of rows) {
      const e = r.entity_id;
      if (!e || !cands.includes(e)) continue;
      const prev = last[e];
      last[e] = r.state;
      if (QB_BAD.has(r.state) || (prev !== undefined && QB_BAD.has(prev))) continue;
      const d = qbDomain(e);
      let ok = false;
      if (r.context_user_id) {
        ok =
          allowed.has(r.context_user_id) &&
          (!r.context_entity_id || r.context_entity_id === e) &&
          (!r.context_domain || r.context_domain === d || r.context_domain === "homeassistant");
      } else if (this._c.include_physical && QB_PHYSICAL.has(d)) {
        ok = !r.context_event_type && !r.context_entity_id && !r.context_domain;
      }
      if (!ok) continue;
      const s = (stats[e] = stats[e] || { n: 0, last: 0 });
      s.n += 1;
      s.last = Math.max(s.last, r.when);
    }
    this._stats = stats;
    this._show(this._ranked());
  }

  _ranked() {
    return Object.entries(this._stats || {})
      .sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last)
      .slice(0, this._c.mru_count)
      .map(([e]) => e);
  }

  async _show(list) {
    const r = this.shadowRoot;
    const box = r.getElementById("mru");
    r.getElementById("empty").hidden = list.length > 0;
    const helpers = await (this._helpers ||= window.loadCardHelpers());
    const els = [];
    for (const e of list) {
      let el = this._tiles.get(e);
      if (!el) {
        const base = this._tileCfg?.get(e) || { type: "tile", entity: e };
        const conf = { ...base };
        delete conf.grid_options;
        delete conf.layout_options;
        delete conf.visibility;
        el = helpers.createCardElement(conf);
        el.hass = this._hass;
        this._tiles.set(e, el);
      }
      els.push(el);
    }
    box.replaceChildren(...els);
  }

  // Re-rank shortly after someone in the household uses a control shown on this dashboard
  _watch(h) {
    if (!this._cands || !this._c.show_mru) return;
    const prev = this._prev || {};
    const next = {};
    const allowed = this._allowed();
    let bump = null;
    let hit = false;
    for (const e of this._cands) {
      const s = h.states[e];
      next[e] = s;
      const p = prev[e];
      if (!s || !p || s === p || s.state === p.state || QB_BAD.has(s.state) || QB_BAD.has(p.state)) continue;
      const c = s.context || {};
      if (c.user_id ? allowed.has(c.user_id) : !c.parent_id && this._c.include_physical && QB_PHYSICAL.has(qbDomain(e))) {
        hit = true;
        bump = e;
      }
    }
    this._prev = next;
    if (!hit) return;
    if (bump && this._stats) {
      const st = (this._stats[bump] = this._stats[bump] || { n: 0, last: 0 });
      st.n += 1;
      st.last = Date.now() / 1000;
      this._show(this._ranked());
    }
    clearTimeout(this._deb);
    this._deb = setTimeout(() => this._loadMru(), 4000);
  }
}

if (!customElements.get("rosemallow-quickbar")) {
  customElements.define("rosemallow-quickbar", RosemallowQuickbar);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "rosemallow-quickbar",
    name: "Rosemallow quick switch + recently used",
    description: "Toolbar of dashboards tagged with 'quickbar', plus the controls your household uses most.",
  });
  console.info(`%c rosemallow-quickbar ${QB_VERSION} `, "background:#1976d2;color:#fff;border-radius:4px");
}
