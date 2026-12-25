(function () {
  "use strict";

  var CHART_COLORS = [
    "#6cb3ff",
    "#3ecf8e",
    "#ffd57e",
    "#ff9b9b",
    "#c4a1ff",
    "#7dd3fc",
    "#f9a8d4",
    "#a3e635",
    "#fb923c",
    "#94a3b8",
    "#38bdf8",
    "#f472b6",
    "#84cc16",
    "#fbbf24",
    "#a78bfa",
  ];
  var DAILY_LOOKBACK_DAYS = 90;
  var PRESENCE_DAILY_LOOKBACK = 32;
  var PRESENCE_MONTHLY_LOOKBACK = 36;
  var CLICK_MONTHLY_LOOKBACK = 36;
  var CLICK_YEARLY_LOOKBACK = 10;
  var PRESENCE_YEARLY_LOOKBACK = 10;

  var charts = [];
  var detailCharts = [];
  var filterDetailCharts = [];
  var userCharts = [];
  var state = {
    links: [],
    providers: [],
    urlToProvider: new Map(),
    selectedProvider: "",
    selectedFilter: "",
    filterStats: null,
    db: null,
    dailyCache: null,
    presenceDaily: null,
    presenceMonthly: null,
    presenceYearly: null,
    presenceOs: null,
    presenceHardware: null,
    clickMonthly: null,
    clickYearly: null,
    statsFallback: false,
    usersSpan: "7d",
    osVersionQuery: "",
    osVersionSort: "newest",
    osVersionOs: "",
    providerLinksSpan: "all",
    providerOpensSpan: "1m",
    providerOpensSeries: null,
    panel: "providers",
  };

  var PANEL_META = {
    providers: {
      title: "Providers & Domains",
      sub:
        "Provider composition and domains from the sorted list, plus lifetime link-open totals from this site. Opens are click counts, not unique visitors.",
    },
    filters: {
      title: "Filter Data",
      sub:
        "Web-filter blocked / unblocked / warning coverage from gn-math checks across sorted links, including block reasons by filter.",
    },
    contributions: {
      title: "Contributions",
      sub: "Cumulative link counts attributed to contributors on the sorted list.",
    },
    users: {
      title: "Users",
      sub:
        "Active visitors over time from presence heartbeats, busiest hours, monthly uniques, and operating systems.",
    },
    games: {
      title: "Game databases",
      sub:
        "Live catalog sizes for each game database, plus snapshot history for games added or removed over time.",
    },
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  var FIREBASE_QUOTA_NOTICE =
    "Firebase quota has been exceeded; currently using fallback snapshot instead. Data is not being recorded live";
  var snapshotNotice = "";

  function setNotice(msg, kind) {
    var el = $("statusNotice");
    if (!el) return;
    if (snapshotNotice && kind !== "err") {
      msg = snapshotNotice;
      kind = "warn";
    }
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.className = "notice" + (kind ? " " + kind : "");
    el.textContent = msg;
  }

  function noteStatsFallback(payload) {
    if (!payload || !payload.fallback) return;
    state.statsFallback = true;
    if (payload.reason === "firebase_quota" && payload.recordingLive === false) {
      snapshotNotice = FIREBASE_QUOTA_NOTICE;
    } else if (payload.notice) {
      snapshotNotice = String(payload.notice);
    } else if (payload.recordingLive) {
      snapshotNotice = "Statistics quota has been exceeded; currently using fallback snapshot instead.";
    } else {
      snapshotNotice =
        "Statistics quota has been exceeded; currently using fallback snapshot instead. Data is not being recorded live";
    }
    setNotice(snapshotNotice, "warn");
  }

  function normalizeUrlKey(u) {
    return normalizeUrlForHash(u);
  }

  function statsApiUrl(path) {
    try {
      if (typeof window.ProxyListPresence !== "undefined" && typeof window.ProxyListPresence.apiUrl === "function") {
        return window.ProxyListPresence.apiUrl(path);
      }
    } catch (_) {}
    return "../" + String(path || "").replace(/^\//, "");
  }

  /** Match Worker normalizeUrl used for link_clicks / click_daily doc ids. */
  function normalizeUrlForHash(raw) {
    var u = String(raw || "").trim();
    if (!u) return "";
    if (!/^https?:\/\//i.test(u)) u = "https://" + u;
    try {
      var parsed = new URL(u);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      var out = parsed.href;
      if (out.endsWith("/") && (out.match(/\//g) || []).length > 3) out = out.replace(/\/+$/, "");
      return out.slice(0, 2048);
    } catch (_) {
      return "";
    }
  }

  async function sha256Hex(text) {
    var buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf))
      .map(function (b) {
        return b.toString(16).padStart(2, "0");
      })
      .join("");
  }

  function stripProviderEmoji(name) {
    return (
      String(name || "")
        .replace(/^[^\w#]+/u, "")
        .trim() || String(name || "Unknown")
    );
  }

  function shortLabel(text, max) {
    var s = String(text || "");
    if (s.length <= max) return s;
    return s.slice(0, Math.max(1, max - 1)) + "…";
  }

  function chartDefaults() {
    if (!window.Chart) return;
    Chart.defaults.color = "#9a9a9a";
    Chart.defaults.borderColor = "#2e2e2e";
    Chart.defaults.font.family = '"Segoe UI", system-ui, sans-serif';
    // Hover the line/series, not only the exact point hit-target.
    Chart.defaults.interaction = {
      mode: "nearest",
      intersect: false,
      axis: "xy",
    };
    Chart.defaults.hover = {
      mode: "nearest",
      intersect: false,
    };
    Chart.defaults.plugins.tooltip = Chart.defaults.plugins.tooltip || {};
    Chart.defaults.plugins.tooltip.enabled = true;
    Chart.defaults.plugins.tooltip.intersect = false;
    Chart.defaults.plugins.tooltip.mode = "nearest";
    // Fill/extend along the value axis instead of scaling bars/arcs up from nothing.
    Chart.defaults.animation = {
      duration: 850,
      easing: "easeOutQuart",
    };
    Chart.defaults.animations = {
      colors: false,
      numbers: {
        type: "number",
        properties: ["x", "y", "base", "circumference", "startAngle", "endAngle", "innerRadius", "outerRadius"],
      },
    };
  }

  /** Tiny positive shares used to render as 0.0%; show a floor instead. */
  function formatSharePct(count, total) {
    var n = Number(count);
    var t = Number(total);
    if (!Number.isFinite(n) || !Number.isFinite(t) || t <= 0 || n <= 0) return "0.0%";
    var pct = (n / t) * 100;
    if (pct > 0 && pct < 0.1) return ">0.1%";
    return pct.toFixed(1) + "%";
  }

  function parsedBarValue(ctx) {
    var parsed = ctx && ctx.parsed;
    if (parsed && typeof parsed === "object") {
      var horizontal = ctx.chart && ctx.chart.options && ctx.chart.options.indexAxis === "y";
      var n = Number(horizontal ? parsed.x : parsed.y);
      if (Number.isFinite(n)) return n;
    }
    return Number(ctx && ctx.raw) || 0;
  }

  function attachCountPercentTooltip(options, total) {
    options.plugins = options.plugins || {};
    var prev = options.plugins.tooltip || {};
    var prevCb = prev.callbacks || {};
    options.plugins.tooltip = Object.assign({}, prev, {
      callbacks: Object.assign({}, prevCb, {
        label: function (ctx) {
          var n = parsedBarValue(ctx);
          if (ctx.chart && (ctx.chart.config.type === "doughnut" || ctx.chart.config.type === "pie")) {
            n = Number(ctx.raw) || 0;
          }
          var name = ctx.label || "";
          if (!name && ctx.dataset) name = ctx.dataset.label || "";
          return (name ? name + ": " : "") + n.toLocaleString() + " (" + formatSharePct(n, total) + ")";
        },
      }),
    });
  }

  function doughnutLegendWithPercents(total) {
    return {
      position: "bottom",
      labels: {
        boxWidth: 12,
        padding: 10,
        font: { size: 11 },
        generateLabels: function (chart) {
          var gen =
            Chart.overrides &&
            Chart.overrides.doughnut &&
            Chart.overrides.doughnut.plugins &&
            Chart.overrides.doughnut.plugins.legend &&
            Chart.overrides.doughnut.plugins.legend.labels &&
            Chart.overrides.doughnut.plugins.legend.labels.generateLabels;
          if (typeof gen !== "function") {
            gen = Chart.defaults.plugins.legend.labels.generateLabels;
          }
          var items = typeof gen === "function" ? gen(chart) : [];
          items.forEach(function (item) {
            var n = Number(chart.data.datasets[0] && chart.data.datasets[0].data[item.index]) || 0;
            var base = (chart.data.labels && chart.data.labels[item.index]) || item.text || "";
            item.text = base + "  " + formatSharePct(n, total);
          });
          return items;
        },
      },
    };
  }

  function renderShareTable(elId, rows) {
    var el = $(elId);
    if (!el) return;
    var list = (rows || []).filter(function (row) {
      return (Number(row.count) || 0) > 0;
    });
    var total = list.reduce(function (s, row) {
      return s + (Number(row.count) || 0);
    }, 0);
    if (!list.length || total <= 0) {
      el.innerHTML = "";
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.innerHTML =
      '<table class="share-table"><thead><tr><th>Value</th><th class="num">Users</th><th class="num">Share</th></tr></thead><tbody>' +
      list
        .map(function (row) {
          var n = Number(row.count) || 0;
          return (
            "<tr><td>" +
            escapeHtml(row.label) +
            '</td><td class="num">' +
            formatInt(n) +
            '</td><td class="num">' +
            formatSharePct(n, total) +
            "</td></tr>"
          );
        })
        .join("") +
      "</tbody></table>";
  }

  function applyLinePointHighlights(config) {
    var datasets = config && config.data && config.data.datasets;
    if (!Array.isArray(datasets)) return;
    datasets.forEach(function (ds) {
      if (!ds || typeof ds !== "object") return;
      var radius = Number(ds.pointRadius);
      if (!Number.isFinite(radius) || radius < 3) ds.pointRadius = 3;
      ds.pointHoverRadius = Math.max(Number(ds.pointHoverRadius) || 0, 6);
      ds.pointHitRadius = Math.max(Number(ds.pointHitRadius) || 0, 16);
      ds.pointBackgroundColor = "#6cb3ff";
      ds.pointBorderColor = "#6cb3ff";
      ds.pointBorderWidth = ds.pointBorderWidth == null ? 2 : ds.pointBorderWidth;
      ds.pointHoverBackgroundColor = "#9fd4ff";
      ds.pointHoverBorderColor = "#6cb3ff";
    });
  }

  function applyLineHoverOptions(options) {
    options.interaction = Object.assign(
      { mode: "nearest", intersect: false, axis: "xy" },
      options.interaction || {}
    );
    options.hover = Object.assign({ mode: "nearest", intersect: false }, options.hover || {});
    options.plugins = options.plugins || {};
    options.plugins.tooltip = Object.assign(
      { enabled: true, intersect: false, mode: "nearest" },
      options.plugins.tooltip || {}
    );
  }

  function mergeTooltipOptions(options, extra) {
    options.plugins = options.plugins || {};
    options.plugins.tooltip = Object.assign({}, extra || {}, options.plugins.tooltip || {}, extra || {});
  }

  /** Doughnut/pie: require pointer over the arc (global nearest+intersect:false picks wrong slices). */
  function applyArcHoverOptions(options) {
    var hover = { mode: "nearest", intersect: true };
    options.interaction = Object.assign({}, options.interaction || {}, hover);
    options.hover = Object.assign({}, options.hover || {}, hover);
    mergeTooltipOptions(options, { enabled: true, mode: "nearest", intersect: true });
  }

  /** Bars: the whole category column/row is the hover target, not only the filled bar. */
  function applyBarHoverOptions(options, indexAxis) {
    var axis = indexAxis === "y" ? "y" : "x";
    var hover = { mode: "index", intersect: false, axis: axis };
    options.interaction = Object.assign({}, options.interaction || {}, hover);
    options.hover = Object.assign({}, options.hover || {}, hover);
    mergeTooltipOptions(options, { enabled: true, mode: "index", intersect: false, axis: axis });
  }

  function categoryAxisId(chart) {
    return chart.options && chart.options.indexAxis === "y" ? "y" : "x";
  }

  function labelCount(chart) {
    var labels = chart.data && chart.data.labels;
    return Array.isArray(labels) ? labels.length : 0;
  }

  function currentCategoryWindow(chart) {
    var n = labelCount(chart);
    var axisId = categoryAxisId(chart);
    var scale = chart.scales && chart.scales[axisId];
    var min = scale && scale.options && scale.options.min;
    var max = scale && scale.options && scale.options.max;
    var start = Number.isFinite(Number(min)) ? Math.max(0, Math.floor(Number(min))) : 0;
    var end = Number.isFinite(Number(max)) ? Math.min(n - 1, Math.ceil(Number(max))) : n - 1;
    if (end < start) end = start;
    return { start: start, end: end, n: n, axisId: axisId };
  }

  function setCategoryWindow(chart, start, end) {
    var n = labelCount(chart);
    if (n <= 0) return false;
    var axisId = categoryAxisId(chart);
    // Mutate scale options in place. After chart.update(), chart.options.scales.*
    // is Chart.js's internal resolver Proxy — reassigning it
    // (`scales.x = scales.x || {}`) writes that resolver back as options and
    // triggers "Ignoring resolver…" plus `t.startsWith is not a function`.
    var scales = chart.options && chart.options.scales;
    var scaleOpts = scales && scales[axisId];
    if (!scaleOpts) return false;
    var lo = Math.max(0, Math.min(n - 1, Math.floor(start)));
    var hi = Math.max(lo, Math.min(n - 1, Math.ceil(end)));
    var cur = currentCategoryWindow(chart);
    var nextFull = lo <= 0 && hi >= n - 1;
    var curFull = cur.start <= 0 && cur.end >= n - 1;
    if (nextFull && curFull) {
      syncChartZoomToolbar(chart);
      return false;
    }
    if (!nextFull && cur.start === lo && cur.end === hi) {
      syncChartZoomToolbar(chart);
      return false;
    }
    if (nextFull) {
      delete scaleOpts.min;
      delete scaleOpts.max;
    } else {
      scaleOpts.min = lo;
      scaleOpts.max = hi;
    }
    chart.update("none");
    syncChartZoomToolbar(chart);
    return true;
  }

  function resetBarZoom(chart) {
    return setCategoryWindow(chart, 0, labelCount(chart) - 1);
  }

  function zoomBarWindow(chart, factor, anchorRatio) {
    var win = currentCategoryWindow(chart);
    if (win.n <= 1) return false;
    var span = Math.max(1, win.end - win.start + 1);
    var minSpan = Math.min(3, win.n);
    var nextSpan = Math.max(minSpan, Math.min(win.n, Math.round(span * factor)));
    // Already at min/max zoom — do not call chart.update() (wheel spam spikes memory).
    if (nextSpan === span) return false;
    var ratio = Number.isFinite(anchorRatio) ? Math.max(0, Math.min(1, anchorRatio)) : 0.5;
    var center = win.start + span * ratio;
    var start = Math.round(center - nextSpan * ratio);
    var end = start + nextSpan - 1;
    if (start < 0) {
      end -= start;
      start = 0;
    }
    if (end > win.n - 1) {
      start -= end - (win.n - 1);
      end = win.n - 1;
    }
    start = Math.max(0, start);
    return setCategoryWindow(chart, start, end);
  }

  function panBarWindow(chart, delta) {
    var win = currentCategoryWindow(chart);
    if (win.n <= 1) return false;
    if (!delta) return false;
    var span = win.end - win.start;
    // Fully zoomed out — panning cannot change the window.
    if (span >= win.n - 1) return false;
    var start = win.start + delta;
    var end = start + span;
    if (start < 0) {
      start = 0;
      end = span;
    }
    if (end > win.n - 1) {
      end = win.n - 1;
      start = Math.max(0, end - span);
    }
    if (start === win.start && end === win.end) return false;
    return setCategoryWindow(chart, start, end);
  }

  function syncChartZoomToolbar(chart) {
    var tools = chart && chart.$zoomTools;
    if (!tools) return;
    var win = currentCategoryWindow(chart);
    var span = Math.max(1, win.end - win.start + 1);
    var minSpan = Math.min(3, win.n);
    var zoomed = win.start > 0 || win.end < win.n - 1;
    var canZoomIn = span > minSpan;
    var canZoomOut = zoomed;
    tools.classList.toggle("is-zoomed", zoomed);
    var resetBtn = tools.querySelector("[data-chart-zoom='reset']");
    var inBtn = tools.querySelector("[data-chart-zoom='in']");
    var outBtn = tools.querySelector("[data-chart-zoom='out']");
    if (resetBtn) resetBtn.disabled = !zoomed;
    if (inBtn) inBtn.disabled = !canZoomIn;
    if (outBtn) outBtn.disabled = !canZoomOut;
  }

  function chartWrapOf(canvas) {
    if (!canvas) return null;
    return (canvas.closest && canvas.closest(".chart-wrap")) || canvas.parentElement;
  }

  /**
   * Chart.js maps pointer events using the canvas parent's box. Putting the
   * zoom toolbar in that same box (then forcing canvas CSS height) shifted
   * hitboxes so you had to hover below a bar to select it.
   */
  function ensureChartCanvasHost(canvas) {
    if (!canvas) return null;
    var parent = canvas.parentElement;
    if (parent && parent.classList.contains("chart-canvas-host")) return parent;
    var wrap = chartWrapOf(canvas) || parent;
    if (!wrap) return null;
    var host = document.createElement("div");
    host.className = "chart-canvas-host";
    wrap.insertBefore(host, canvas);
    host.appendChild(canvas);
    return host;
  }

  function ensureChartZoomToolbar(chart) {
    var canvas = chart.canvas;
    var wrap = chartWrapOf(canvas);
    if (!wrap) return null;
    wrap.classList.add("chart-wrap-zoomable");
    wrap.$barZoomChart = chart;
    try {
      if (typeof chart.resize === "function") chart.resize();
    } catch (_) {}
    var tools = wrap.querySelector(".chart-zoom-tools");
    if (!tools) {
      tools = document.createElement("div");
      tools.className = "chart-zoom-tools";
      tools.innerHTML =
        '<span class="chart-zoom-label">Zoom</span>' +
        '<button type="button" class="btn" data-chart-zoom="in" title="Zoom in">+</button>' +
        '<button type="button" class="btn" data-chart-zoom="out" title="Zoom out">−</button>' +
        '<button type="button" class="btn" data-chart-zoom="reset" title="Reset zoom">Reset</button>' +
        '<span class="chart-zoom-hint">Scroll to zoom · drag to pan · double-click reset</span>';
      wrap.insertBefore(tools, wrap.firstChild);
    }
    chart.$zoomTools = tools;
    if (tools.dataset.wired === "1") {
      syncChartZoomToolbar(chart);
      return tools;
    }
    tools.dataset.wired = "1";
    tools.addEventListener("click", function (ev) {
      var live = wrap.$barZoomChart;
      if (!live) return;
      var btn = ev.target && ev.target.closest ? ev.target.closest("[data-chart-zoom]") : null;
      if (!btn || !tools.contains(btn)) return;
      var action = btn.getAttribute("data-chart-zoom");
      if (action === "in") zoomBarWindow(live, 0.6, 0.5);
      else if (action === "out") zoomBarWindow(live, 1.6, 0.5);
      else if (action === "reset") resetBarZoom(live);
    });
    syncChartZoomToolbar(chart);
    return tools;
  }

  function attachCategoryChartZoom(chart) {
    if (!chart) return;
    var type = chart.config && chart.config.type;
    if (type !== "bar" && type !== "line") return;
    if (labelCount(chart) < 4) return;
    var canvas = chart.canvas;
    var wrap = chartWrapOf(canvas);
    if (!canvas || !wrap) return;
    wrap.$barZoomChart = chart;
    ensureChartZoomToolbar(chart);
    if (wrap.dataset.barZoomWired === "1") return;
    wrap.dataset.barZoomWired = "1";
    var dragging = false;
    var lastY = 0;
    var lastX = 0;
    var wheelRaf = 0;
    var pendingWheel = null;

    function liveChart() {
      return wrap.$barZoomChart;
    }

    function flushWheel() {
      wheelRaf = 0;
      var job = pendingWheel;
      pendingWheel = null;
      if (!job) return;
      var live = liveChart();
      if (!live) return;
      if (job.pan) panBarWindow(live, job.pan);
      else zoomBarWindow(live, job.factor, job.along);
    }

    canvas.addEventListener(
      "wheel",
      function (ev) {
        var live = liveChart();
        if (!live) return;
        ev.preventDefault();
        var rect = canvas.getBoundingClientRect();
        var axisId = categoryAxisId(live);
        var along =
          axisId === "y"
            ? (ev.clientY - rect.top) / Math.max(1, rect.height)
            : (ev.clientX - rect.left) / Math.max(1, rect.width);
        if (ev.shiftKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
          var panPx = axisId === "y" ? ev.deltaY || ev.deltaX : ev.deltaX || ev.deltaY;
          pendingWheel = { pan: panPx > 0 ? 1 : -1 };
        } else {
          pendingWheel = { factor: ev.deltaY > 0 ? 1.25 : 0.8, along: along };
        }
        if (!wheelRaf) {
          wheelRaf = requestAnimationFrame(flushWheel);
        }
      },
      { passive: false }
    );

    canvas.addEventListener("pointerdown", function (ev) {
      if (ev.button != null && ev.button !== 0) return;
      dragging = true;
      lastX = ev.clientX;
      lastY = ev.clientY;
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch (_) {}
    });
    canvas.addEventListener("pointerup", function () {
      dragging = false;
    });
    canvas.addEventListener("pointercancel", function () {
      dragging = false;
    });
    canvas.addEventListener("pointermove", function (ev) {
      var live = liveChart();
      if (!dragging || !live) return;
      var axisId = categoryAxisId(live);
      var delta = axisId === "y" ? ev.clientY - lastY : ev.clientX - lastX;
      lastX = ev.clientX;
      lastY = ev.clientY;
      var rect = canvas.getBoundingClientRect();
      var size = axisId === "y" ? rect.height : rect.width;
      var win = currentCategoryWindow(live);
      var span = Math.max(1, win.end - win.start + 1);
      var step = Math.round((delta / Math.max(1, size)) * span);
      if (step) panBarWindow(live, step);
    });
    canvas.addEventListener("dblclick", function () {
      var live = liveChart();
      if (live) resetBarZoom(live);
    });
  }

  /** @deprecated Use attachCategoryChartZoom */
  function attachBarChartZoom(chart) {
    attachCategoryChartZoom(chart);
  }

  /** Bar charts: grow from the baseline along the value axis only (no pop/scale-in). */
  function barFillAnimations(indexAxis) {
    var horizontal = indexAxis === "y";
    if (horizontal) {
      return {
        // Keep bar thickness + row position fixed; only extend along X.
        y: { duration: 0 },
        height: { duration: 0 },
        base: {
          type: "number",
          easing: "easeOutQuart",
          duration: 850,
          from: function (ctx) {
            if (ctx.type !== "data" || !ctx.chart.scales.x) return undefined;
            return ctx.chart.scales.x.getPixelForValue(0);
          },
        },
        x: {
          type: "number",
          easing: "easeOutQuart",
          duration: 850,
          from: function (ctx) {
            if (ctx.type !== "data" || !ctx.chart.scales.x) return undefined;
            return ctx.chart.scales.x.getPixelForValue(0);
          },
        },
        width: {
          type: "number",
          easing: "easeOutQuart",
          duration: 850,
          from: 0,
        },
      };
    }
    return {
      // Keep bar thickness + column position fixed; only extend along Y.
      x: { duration: 0 },
      width: { duration: 0 },
      base: {
        type: "number",
        easing: "easeOutQuart",
        duration: 850,
        from: function (ctx) {
          if (ctx.type !== "data" || !ctx.chart.scales.y) return undefined;
          return ctx.chart.scales.y.getPixelForValue(0);
        },
      },
      y: {
        type: "number",
        easing: "easeOutQuart",
        duration: 850,
        from: function (ctx) {
          if (ctx.type !== "data" || !ctx.chart.scales.y) return undefined;
          return ctx.chart.scales.y.getPixelForValue(0);
        },
      },
      height: {
        type: "number",
        easing: "easeOutQuart",
        duration: 850,
        from: 0,
      },
    };
  }

  function doughnutFillAnimation() {
    return {
      animateRotate: true,
      animateScale: false,
      duration: 900,
      easing: "easeOutQuart",
    };
  }

  function lineFillAnimations() {
    return {
      x: { duration: 0 },
      y: {
        type: "number",
        easing: "easeOutQuart",
        duration: 850,
        from: function (ctx) {
          if (ctx.type !== "data" || !ctx.chart || !ctx.chart.scales || !ctx.chart.scales.y) return undefined;
          return ctx.chart.scales.y.getPixelForValue(0);
        },
      },
    };
  }

  function destroyChartList(list) {
    list.forEach(function (c) {
      try {
        c.destroy();
      } catch (_) {}
    });
    list.length = 0;
  }

  function makeChart(canvas, config, bucket) {
    if (!window.Chart || !canvas) return null;
    config = config || {};
    config.options = config.options || {};
    var type = config.type;
    var indexAxis = (config.options && config.options.indexAxis) || "x";

    if (type === "bar") {
      config.options.animations = Object.assign({}, barFillAnimations(indexAxis), config.options.animations || {});
      if (!config.options.animation) {
        config.options.animation = { duration: 850, easing: "easeOutQuart" };
      }
      applyBarHoverOptions(config.options, indexAxis);
    } else if (type === "doughnut" || type === "pie") {
      config.options.animation = Object.assign({}, doughnutFillAnimation(), config.options.animation || {});
      // Prevent radius pop-in; only sweep the arc.
      config.options.animations = Object.assign(
        {
          numbers: {
            type: "number",
            properties: ["circumference", "startAngle", "endAngle"],
          },
        },
        config.options.animations || {}
      );
      applyArcHoverOptions(config.options);
    } else if (type === "line") {
      config.options.animations = Object.assign({}, lineFillAnimations(), config.options.animations || {});
      applyLinePointHighlights(config);
      applyLineHoverOptions(config.options);
    }

    ensureChartCanvasHost(canvas);
    var chart = new Chart(canvas, config);
    if (type === "bar" || type === "line") attachCategoryChartZoom(chart);
    (bucket || charts).push(chart);
    try {
      var wrap = canvas.closest ? canvas.closest(".chart-wrap") : canvas.parentElement;
      if (wrap) wrap.classList.remove("is-loading");
    } catch (_) {}
    return chart;
  }

  /** Y-axis options for horizontal bar charts: show every category label. */
  function hBarCategoryAxis(extra) {
    return Object.assign(
      {
        grid: { display: false },
        ticks: {
          autoSkip: false,
          font: { size: 11 },
        },
      },
      extra || {}
    );
  }

  function countBy(arr, keyFn) {
    var map = new Map();
    arr.forEach(function (item) {
      var k = keyFn(item);
      if (!k) return;
      map.set(k, (map.get(k) || 0) + 1);
    });
    return map;
  }

  function topEntries(map, limit) {
    return Array.from(map.entries())
      .sort(function (a, b) {
        return b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
      })
      .slice(0, limit);
  }

  function setText(id, value) {
    var el = $(id);
    if (!el) return;
    el.textContent = value;
    var host = el.closest ? el.closest(".stat, .detail-stat") : null;
    if (host) {
      host.classList.remove("is-loading");
      var grid = host.parentElement;
      if (grid && grid.classList.contains("stat-grid") && !grid.querySelector(".stat.is-loading, .detail-stat.is-loading")) {
        grid.removeAttribute("aria-busy");
      }
    }
  }

  function setChartLoading(canvasId, loading) {
    var canvas = $(canvasId);
    if (!canvas) return;
    var wrap = canvas.closest ? canvas.closest(".chart-wrap") : canvas.parentElement;
    if (!wrap) return;
    if (loading) wrap.classList.add("is-loading");
    else wrap.classList.remove("is-loading");
  }

  function clearPanelChartLoading(panelEl) {
    if (!panelEl) return;
    panelEl.querySelectorAll(".chart-wrap.is-loading").forEach(function (wrap) {
      wrap.classList.remove("is-loading");
    });
  }

  function skeletonTableRowsHtml(cols, rows) {
    var nCols = cols || 4;
    var nRows = rows || 6;
    var html = "";
    for (var r = 0; r < nRows; r++) {
      html += '<tr class="stats-row-skeleton" aria-hidden="true">';
      for (var c = 0; c < nCols; c++) {
        html += (c ? '<td class="num">' : "<td>") + '<span class="sk-line" aria-hidden="true"></span></td>';
      }
      html += "</tr>";
    }
    return html;
  }

  function formatInt(n) {
    try {
      return Number(n).toLocaleString();
    } catch (_) {
      return String(n);
    }
  }

  function dtApi() {
    return window.ProxyListDateTime || null;
  }

  function zoneLabel() {
    var dt = dtApi();
    try {
      if (dt && typeof dt.zoneAbbr === "function") return dt.zoneAbbr();
    } catch (_) {}
    return "UTC";
  }

  function formatDayId(id, opts) {
    var dt = dtApi();
    try {
      if (dt && typeof dt.formatUtcDateId === "function") return dt.formatUtcDateId(id, opts || { short: true });
    } catch (_) {}
    var s = String(id || "");
    return s.length >= 10 ? s.slice(5) : s;
  }

  function formatMonthId(id) {
    var dt = dtApi();
    try {
      if (dt && typeof dt.formatUtcMonthId === "function") return dt.formatUtcMonthId(id);
    } catch (_) {}
    return String(id || "");
  }

  function formatHourTick(hour) {
    var dt = dtApi();
    try {
      if (dt && typeof dt.formatHourLabel === "function") return dt.formatHourLabel(hour);
    } catch (_) {}
    var n = Number(hour) || 0;
    return (n < 10 ? "0" : "") + n + ":00";
  }

  function parseFoundDate(s) {
    var m = String(s || "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    var d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatShortDate(d) {
    var dt = dtApi();
    try {
      if (dt && typeof dt.formatCalendar === "function" && d instanceof Date) {
        return dt.formatCalendar(d.getFullYear(), d.getMonth() + 1, d.getDate());
      }
    } catch (_) {}
    try {
      return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    } catch (_) {
      return d.toISOString().slice(0, 10);
    }
  }

  function applyDateTimeCopy() {
    var z = zoneLabel();
    var todayL = $("statUsersTodayLabel");
    if (todayL) todayL.textContent = "Active today (" + z + ")";
    var peakL = $("statUsersPeakHourLabel");
    if (peakL) peakL.textContent = "Busiest hour (" + z + ")";
    var overHint = $("usersOverTimeHint");
    if (overHint) {
      overHint.textContent =
        "Approximate unique visitors from presence heartbeats (anonymous + signed-in). Data starts accumulating after this feature ships. Times are shown in " +
        z +
        ".";
    }
    var hoursHint = $("usersActiveHoursHint");
    if (hoursHint) {
      hoursHint.textContent =
        "Average unique visitors by hour (" +
        z +
        ") over the last 30 days with data (heartbeats also shape which hours feel busiest).";
    }
    var osHint = $("usersOsHint");
    if (osHint) {
      osHint.textContent =
        "Share of unique visitors by OS over the last 32 days. Collected from visitors who opt into the Hardware Survey (not Sentry). Only the OS family and a coarse version are stored.";
    }
    var opensHint = $("providerOpensHint");
    if (opensHint) {
      opensHint.textContent =
        "Daily opens for this provider’s links (empty until new opens are recorded). Dates follow your date format.";
    }
    var gamesHint = $("gamesHistoryHint");
    if (gamesHint) {
      gamesHint.textContent =
        "Catalog size from daily snapshots. Dates follow your timezone and date format settings. Updated automatically on each link-check run.";
    }
  }

  function utcDayIds(lookback) {
    var out = [];
    var now = new Date();
    for (var i = lookback - 1; i >= 0; i--) {
      var d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }

  function buildProviderIndex(links) {
    var byProv = new Map();
    links.forEach(function (row) {
      var p = String(row.provider || "").trim() || "Unknown";
      if (!byProv.has(p)) byProv.set(p, []);
      byProv.get(p).push(row);
    });
    return Array.from(byProv.entries())
      .map(function (e) {
        return { name: e[0], links: e[1], count: e[1].length };
      })
      .sort(function (a, b) {
        return b.count - a.count || a.name.localeCompare(b.name);
      });
  }

  function linksOverTimeSeries(providerLinks) {
    var dated = [];
    providerLinks.forEach(function (row) {
      var d = parseFoundDate(row.found);
      if (!d) return;
      dated.push(d.getTime());
    });
    dated.sort(function (a, b) {
      return a - b;
    });
    var labels = [];
    var values = [];
    var times = [];
    var cum = 0;
    var unknown = providerLinks.length - dated.length;
    if (unknown > 0) {
      labels.push("Unknown date");
      values.push(unknown);
      times.push(null);
      cum = unknown;
    }
    dated.forEach(function (ts) {
      cum += 1;
      labels.push(formatShortDate(new Date(ts)));
      values.push(cum);
      times.push(ts);
    });
    return {
      labels: labels,
      values: values,
      times: times,
      earliest: dated.length ? new Date(dated[0]) : null,
    };
  }

  function spanCutoffMs(span) {
    if (!span || span === "all") return null;
    var now = Date.now();
    var day = 86400000;
    if (span === "7d") return now - 7 * day;
    if (span === "1m") return now - 31 * day;
    if (span === "6m") return now - 183 * day;
    if (span === "1y") return now - 366 * day;
    if (span === "3y") return now - 3 * 366 * day;
    if (span === "5y") return now - 5 * 366 * day;
    return null;
  }

  function sliceSeriesBySpan(series, span, opts) {
    opts = opts || {};
    var labels = (series && series.labels) || [];
    var values = (series && series.values) || [];
    var times = (series && series.times) || null;
    var cutoff = spanCutoffMs(span);
    if (!cutoff || !labels.length) {
      return { labels: labels.slice(), values: values.slice() };
    }
    if (times && times.length === labels.length) {
      var outL = [];
      var outV = [];
      for (var i = 0; i < labels.length; i++) {
        var t = times[i];
        if (t == null) {
          if (opts.keepUnknown) {
            outL.push(labels[i]);
            outV.push(values[i]);
          }
          continue;
        }
        if (t >= cutoff) {
          outL.push(labels[i]);
          outV.push(values[i]);
        }
      }
      return { labels: outL, values: outV };
    }
    // Fallback: keep the trailing N points for day-like series.
    var days =
      span === "7d" ? 7 : span === "1m" ? 31 : span === "6m" ? 183 : span === "1y" ? 366 : span === "3y" ? 1098 : span === "5y" ? 1830 : labels.length;
    var start = Math.max(0, labels.length - days);
    return { labels: labels.slice(start), values: values.slice(start) };
  }

  function syncRangeToggle(rootId, attr, activeSpan) {
    var root = $(rootId);
    if (!root) return;
    root.querySelectorAll("[" + attr + "]").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute(attr) === activeSpan);
    });
  }

  function wireProviderRangeToggles() {
    var linksRoot = $("providerLinksRangeToggle");
    if (linksRoot && linksRoot.dataset.wired !== "1") {
      linksRoot.dataset.wired = "1";
      linksRoot.addEventListener("click", function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest("[data-provider-links-span]") : null;
        if (!btn || !linksRoot.contains(btn)) return;
        state.providerLinksSpan = btn.getAttribute("data-provider-links-span") || "all";
        syncRangeToggle("providerLinksRangeToggle", "data-provider-links-span", state.providerLinksSpan);
        if (state.selectedProvider) void refreshProviderDetailChartsOnly();
      });
    }
    var opensRoot = $("providerOpensRangeToggle");
    if (opensRoot && opensRoot.dataset.wired !== "1") {
      opensRoot.dataset.wired = "1";
      opensRoot.addEventListener("click", function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest("[data-provider-opens-span]") : null;
        if (!btn || !opensRoot.contains(btn)) return;
        state.providerOpensSpan = btn.getAttribute("data-provider-opens-span") || "1m";
        syncRangeToggle("providerOpensRangeToggle", "data-provider-opens-span", state.providerOpensSpan);
        if (state.selectedProvider) void refreshProviderDetailChartsOnly();
      });
    }
  }

  function renderProviderLinksChart(fullSeries) {
    var sliced = sliceSeriesBySpan(fullSeries, state.providerLinksSpan, { keepUnknown: false });
    makeChart(
      $("providerLinksOverTimeChart"),
      {
        type: "line",
        data: {
          labels: sliced.labels.length ? sliced.labels : ["No dated links"],
          datasets: [
            {
              label: "Cumulative links",
              data: sliced.values.length ? sliced.values : [0],
              borderColor: CHART_COLORS[0],
              backgroundColor: "rgba(108, 179, 255, 0.15)",
              fill: true,
              tension: 0.2,
              pointRadius: sliced.labels.length > 40 ? 0 : 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: {
              ticks: {
                maxRotation: 0,
                autoSkip: true,
                maxTicksLimit: 8,
              },
              grid: { color: "#2a2a2a" },
            },
            y: {
              beginAtZero: true,
              ticks: { precision: 0 },
              grid: { color: "#2a2a2a" },
            },
          },
        },
      },
      detailCharts
    );
  }

  function renderProviderOpensChart(fullSeries) {
    var sliced = sliceSeriesBySpan(fullSeries || { labels: [], values: [], times: [] }, state.providerOpensSpan);
    var hasDaily = sliced.values.some(function (v) {
      return v > 0;
    });
    var openLabels = sliced.labels.map(function (id) {
      return formatDayId(id, { short: true });
    });
    makeChart(
      $("providerOpensOverTimeChart"),
      {
        type: "line",
        data: {
          labels: openLabels.length ? openLabels : ["—"],
          datasets: [
            {
              label: "Daily opens",
              data: sliced.values.length ? sliced.values : [0],
              borderColor: CHART_COLORS[1],
              backgroundColor: "rgba(62, 207, 142, 0.15)",
              fill: true,
              tension: 0.2,
              pointRadius: sliced.labels.length > 40 ? 0 : 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            subtitle: hasDaily
              ? undefined
              : {
                  display: true,
                  text: "No daily open data yet for this provider",
                  color: "#9a9a9a",
                },
          },
          scales: {
            x: {
              ticks: { maxTicksLimit: 10, maxRotation: 0 },
              grid: { color: "#2a2a2a" },
            },
            y: {
              beginAtZero: true,
              ticks: { precision: 0 },
              grid: { color: "#2a2a2a" },
            },
          },
        },
      },
      detailCharts
    );
  }

  async function refreshProviderDetailChartsOnly() {
    var provider = state.providers.find(function (p) {
      return p.name === state.selectedProvider;
    });
    if (!provider) return;
    destroyChartList(detailCharts);
    var series = linksOverTimeSeries(provider.links);
    state.providerLinksSeries = series;
    renderProviderLinksChart(series);
    renderProviderOpensChart(state.providerOpensSeries || { labels: [], values: [], times: [] });
  }

  function renderProviderTable(rows) {
    var body = $("providerTableBody");
    if (!body) return;
    if (!rows.length) {
      body.innerHTML = '<tr><td class="muted" colspan="3">No provider data.</td></tr>';
      return;
    }
    body.innerHTML = rows
      .map(function (row, i) {
        var selected = row[0] === state.selectedProvider ? " is-selected" : "";
        return (
          '<tr class="' +
          selected.trim() +
          '" data-provider="' +
          escapeHtml(row[0]) +
          '"><td>' +
          (i + 1) +
          "</td><td>" +
          escapeHtml(row[0]) +
          '</td><td class="num">' +
          formatInt(row[1]) +
          "</td></tr>"
        );
      })
      .join("");
  }

  function renderProviderCharts(links) {
    var byProvider = countBy(links, function (r) {
      return String(r.provider || "").trim() || "Unknown";
    });
    var byCategory = countBy(links, function (r) {
      return String(r.category || "").trim() || "Uncategorized";
    });

    var topProviders = topEntries(byProvider, 15);
    renderProviderTable(topEntries(byProvider, 20));

    makeChart($("providerLinksChart"), {
      type: "bar",
      data: {
        labels: topProviders.map(function (r) {
          return shortLabel(stripProviderEmoji(r[0]), 28);
        }),
        datasets: [
          {
            label: "Links",
            data: topProviders.map(function (r) {
              return r[1];
            }),
            backgroundColor: CHART_COLORS[0],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        onClick: function (_evt, elements) {
          if (!elements || !elements.length) return;
          var idx = elements[0].index;
          if (topProviders[idx]) void selectProvider(topProviders[idx][0]);
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var i = items[0] && items[0].dataIndex;
                return topProviders[i] ? topProviders[i][0] : "";
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            ticks: { precision: 0 },
            grid: { color: "#2a2a2a" },
          },
          y: hBarCategoryAxis(),
        },
      },
    });

    var catRows = topEntries(byCategory, 12);
    makeChart($("categoryChart"), {
      type: "doughnut",
      data: {
        labels: catRows.map(function (r) {
          return r[0];
        }),
        datasets: [
          {
            data: catRows.map(function (r) {
              return r[1];
            }),
            backgroundColor: catRows.map(function (_, i) {
              return CHART_COLORS[i % CHART_COLORS.length];
            }),
            borderColor: "#1a1a1a",
            borderWidth: 2,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: "bottom",
            labels: { boxWidth: 12, padding: 10, font: { size: 11 } },
          },
        },
      },
    });

    return byProvider.size;
  }

  /** Drop leading all-zero rows so sparse archives (e.g. Aug–Oct) are readable. */
  function trimLeadingEmpty(rows, valueKey) {
    var list = Array.isArray(rows) ? rows.slice() : [];
    while (list.length > 1 && !(Number(list[0] && list[0][valueKey]) > 0)) {
      list.shift();
    }
    return list;
  }

  function renderOpenArchiveCharts() {
    var monthly = trimLeadingEmpty(state.clickMonthly || [], "total");
    var yearly = trimLeadingEmpty(state.clickYearly || [], "total");
    makeChart($("opensMonthlyArchiveChart"), {
      type: "bar",
      data: {
        labels: monthly.map(function (m) {
          return formatMonthId(m.month);
        }),
        datasets: [
          {
            label: "Opens",
            data: monthly.map(function (m) {
              return m.total;
            }),
            backgroundColor: CHART_COLORS[2],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          subtitle: monthly.some(function (m) {
            return m.total > 0;
          })
            ? undefined
            : emptySubtitle("Month archives start filling as opens are recorded."),
        },
        scales: {
          x: { ticks: { maxRotation: 60, minRotation: 0, autoSkip: true, maxTicksLimit: 12 }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#2a2a2a" } },
        },
      },
    });
    makeChart($("opensYearlyArchiveChart"), {
      type: "bar",
      data: {
        labels: yearly.map(function (y) {
          return y.year;
        }),
        datasets: [
          {
            label: "Opens",
            data: yearly.map(function (y) {
              return y.total;
            }),
            backgroundColor: CHART_COLORS[3],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          subtitle: yearly.some(function (y) {
            return y.total > 0;
          })
            ? undefined
            : emptySubtitle("Year archives start filling as opens are recorded."),
        },
        scales: {
          x: { grid: { display: false } },
          y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#2a2a2a" } },
        },
      },
    });
  }

  async function loadAndRenderOpenArchives(db) {
    try {
      await Promise.all([loadClickMonthly(db), loadClickYearly(db)]);
      renderOpenArchiveCharts();
    } catch (err) {
      console.warn("[stats] click archive load failed", err);
      state.clickMonthly = state.clickMonthly || [];
      state.clickYearly = state.clickYearly || [];
      renderOpenArchiveCharts();
    }
  }

  function renderOpenCharts(clickRows, urlToProvider) {
    var top = clickRows.slice(0, 15);
    makeChart($("topOpensChart"), {
      type: "bar",
      data: {
        labels: top.map(function (r) {
          try {
            var u = new URL(r.url);
            return shortLabel(u.hostname.replace(/^www\./, "") + u.pathname, 32);
          } catch (_) {
            return shortLabel(r.url, 32);
          }
        }),
        datasets: [
          {
            label: "Opens",
            data: top.map(function (r) {
              return r.count;
            }),
            backgroundColor: CHART_COLORS[1],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        onClick: function (_evt, elements) {
          if (!elements || !elements.length) return;
          var idx = elements[0].index;
          var row = top[idx];
          if (!row) return;
          var prov = urlToProvider.get(normalizeUrlKey(row.url));
          if (prov) void selectProvider(prov);
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var i = items[0] && items[0].dataIndex;
                return top[i] ? top[i].url : "";
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            ticks: { precision: 0 },
            grid: { color: "#2a2a2a" },
          },
          y: hBarCategoryAxis(),
        },
      },
    });

    var byProv = new Map();
    clickRows.forEach(function (row) {
      var norm = normalizeUrlKey(row.url);
      var provider = urlToProvider.get(norm) || "Other / unmatched";
      byProv.set(provider, (byProv.get(provider) || 0) + row.count);
    });
    var topProvOpens = topEntries(byProv, 12);

    makeChart($("opensByProviderChart"), {
      type: "bar",
      data: {
        labels: topProvOpens.map(function (r) {
          return shortLabel(stripProviderEmoji(r[0]), 28);
        }),
        datasets: [
          {
            label: "Opens",
            data: topProvOpens.map(function (r) {
              return r[1];
            }),
            backgroundColor: CHART_COLORS[2],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        onClick: function (_evt, elements) {
          if (!elements || !elements.length) return;
          var idx = elements[0].index;
          var row = topProvOpens[idx];
          if (row && row[0] !== "Other / unmatched") void selectProvider(row[0]);
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var i = items[0] && items[0].dataIndex;
                return topProvOpens[i] ? topProvOpens[i][0] : "";
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            ticks: { precision: 0 },
            grid: { color: "#2a2a2a" },
          },
          y: hBarCategoryAxis(),
        },
      },
    });
  }

  function setFilterTableSelection(key) {
    var body = $("filterTableBody");
    if (!body) return;
    body.querySelectorAll("tr[data-filter]").forEach(function (tr) {
      if (tr.getAttribute("data-filter") === key) tr.classList.add("is-selected");
      else tr.classList.remove("is-selected");
    });
  }

  function selectFilter(nameOrKey) {
    var stats = state.filterStats;
    if (!stats || !Array.isArray(stats.filters)) return;
    var want = String(nameOrKey || "").trim().toLowerCase();
    var row =
      stats.filters.find(function (f) {
        return String(f.key || "").toLowerCase() === want || String(f.name || "").toLowerCase() === want;
      }) || null;
    if (!row) return;
    state.selectedFilter = row.key || row.name;
    setFilterTableSelection(row.key);
    renderFilterDetail(row, stats.block_reasons || []);
  }

  function renderFilterDetail(filterRow, allReasons) {
    destroyChartList(filterDetailCharts);
    var card = $("filterDetailCard");
    if (card) card.hidden = false;
    setText("filterDetailTitle", filterRow.name || "Filter");
    setText(
      "filterDetailHint",
      "Blocked / unblocked / warning among sorted links that include a result from this filter."
    );
    setText("filterDetailBlocked", formatInt(filterRow.blocked || 0));
    setText("filterDetailUnblocked", formatInt(filterRow.unblocked || 0));
    setText("filterDetailWarning", formatInt(filterRow.warning || 0));
    setText("filterDetailTotal", formatInt(filterRow.total || 0));

    var filterName = filterRow.name;
    var reasonRows = [];
    (allReasons || []).forEach(function (r) {
      var match = (r.by_filter || []).find(function (bf) {
        return String(bf.name || "") === filterName;
      });
      if (match && Number(match.count) > 0) {
        reasonRows.push({ reason: r.reason || "Uncategorized", count: Number(match.count) || 0 });
      }
    });
    reasonRows.sort(function (a, b) {
      return b.count - a.count || a.reason.localeCompare(b.reason);
    });

    var tbody = $("filterReasonTableBody");
    if (tbody) {
      if (!reasonRows.length) {
        tbody.innerHTML = '<tr><td class="muted" colspan="2">No block reasons for this filter.</td></tr>';
      } else {
        tbody.innerHTML = reasonRows
          .map(function (r) {
            return (
              "<tr><td>" +
              escapeHtml(r.reason) +
              '</td><td class="num">' +
              formatInt(r.count) +
              "</td></tr>"
            );
          })
          .join("");
      }
    }

    var top = reasonRows.slice(0, 15);
    makeChart(
      $("filterReasonChart"),
      {
        type: "bar",
        data: {
          labels: top.map(function (r) {
            return shortLabel(r.reason, 28);
          }),
          datasets: [
            {
              label: "Blocked",
              data: top.map(function (r) {
                return r.count;
              }),
              backgroundColor: "#ff8f8f",
            },
          ],
        },
        options: {
          indexAxis: "y",
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { beginAtZero: true },
            y: hBarCategoryAxis(),
          },
        },
      },
      filterDetailCharts
    );
  }

  function formatFilterNameList(names, limit) {
    var rows = (Array.isArray(names) ? names.slice() : []).filter(Boolean);
    rows.sort(function (a, b) {
      return String(a).localeCompare(String(b));
    });
    var top = rows.slice(0, limit || 3);
    if (!top.length) return '<span class="muted">—</span>';
    var html = top
      .map(function (name) {
        return "<strong>" + escapeHtml(name) + "</strong>";
      })
      .join(", ");
    var extra = rows.length - top.length;
    if (extra > 0) {
      var allLabel = rows.join(", ");
      html +=
        ' <span class="muted filter-more" title="' +
        escapeHtml(allLabel) +
        '" tabindex="0" aria-label="All filters: ' +
        escapeHtml(allLabel) +
        '">+' +
        formatInt(extra) +
        " more</span>";
    }
    return '<span class="filter-tags">' + html + "</span>";
  }

  function formatFilterOrigins(byFilter, limit) {
    var rows = Array.isArray(byFilter) ? byFilter.slice() : [];
    rows.sort(function (a, b) {
      return (Number(b.count) || 0) - (Number(a.count) || 0) || String(a.name || "").localeCompare(String(b.name || ""));
    });
    var top = rows.slice(0, limit || 4);
    if (!top.length) return '<span class="muted">—</span>';
    var html = top
      .map(function (f) {
        return (
          "<strong>" +
          escapeHtml(f.name || "Unknown") +
          "</strong> (" +
          formatInt(f.count || 0) +
          ")"
        );
      })
      .join(", ");
    var extra = rows.length - top.length;
    if (extra > 0) {
      var allLabel = rows
        .map(function (f) {
          return (f.name || "Unknown") + " (" + formatInt(f.count || 0) + ")";
        })
        .join(", ");
      html +=
        ' <span class="muted filter-more" title="' +
        escapeHtml(allLabel) +
        '" tabindex="0" aria-label="All filters: ' +
        escapeHtml(allLabel) +
        '">+' +
        formatInt(extra) +
        " more</span>";
    }
    return '<span class="filter-tags">' + html + "</span>";
  }

  function domainOfLink(link) {
    try {
      var u = new URL(String(link || "").trim());
      return String(u.hostname || "").toLowerCase().replace(/^www\./, "");
    } catch (_) {
      return "";
    }
  }

  function renderDomainStats(links) {
    var counts = new Map();
    (links || []).forEach(function (row) {
      var d = domainOfLink(row && row.link);
      if (!d) return;
      counts.set(d, (counts.get(d) || 0) + 1);
    });
    var ranked = Array.from(counts.entries())
      .map(function (e) {
        return { domain: e[0], count: e[1] };
      })
      .sort(function (a, b) {
        return b.count - a.count || a.domain.localeCompare(b.domain);
      });
    var totalLinks = (links || []).length || 1;
    setText("statUniqueDomains", formatInt(ranked.length));
    setText("statTopDomain", ranked.length ? formatInt(ranked[0].count) : "—");
    var hint = $("domainsHint");
    if (hint) {
      hint.textContent = ranked.length
        ? "Top domain: " +
          ranked[0].domain +
          " (" +
          formatInt(ranked[0].count) +
          " links). " +
          formatInt(ranked.length) +
          " unique hostnames on the sorted list."
        : "No domains found on the sorted list.";
    }

    var top = ranked.slice(0, 15);
    makeChart($("domainsChart"), {
      type: "bar",
      data: {
        labels: top.map(function (r) {
          return shortLabel(r.domain, 28);
        }),
        datasets: [
          {
            label: "Links",
            data: top.map(function (r) {
              return r.count;
            }),
            backgroundColor: "#7dd3fc",
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#2a2a2a" } },
          y: hBarCategoryAxis(),
        },
      },
    });

    var body = $("domainsTableBody");
    if (!body) return;
    if (!ranked.length) {
      body.innerHTML = '<tr><td class="muted" colspan="4">No domains found.</td></tr>';
      return;
    }
    body.innerHTML = ranked
      .slice(0, 50)
      .map(function (r, i) {
        var share = formatSharePct(r.count, totalLinks);
        return (
          '<tr><td class="num">' +
          (i + 1) +
          "</td><td><code>" +
          escapeHtml(r.domain) +
          '</code></td><td class="num">' +
          formatInt(r.count) +
          '</td><td class="num">' +
          share +
          "</td></tr>"
        );
      })
      .join("");
  }

  function fillFilterStatsHint(payload) {
    var hint = $("filterStatsHint");
    if (!hint || !payload) return;
    var generatedAt = payload.generated_at || "";
    try {
      if (generatedAt && dtApi() && typeof dtApi().formatLoose === "function") {
        generatedAt = dtApi().formatLoose(generatedAt) || generatedAt;
      }
    } catch (_) {}
    var generated = generatedAt ? " Updated " + generatedAt + "." : "";
    hint.textContent =
      "Per-filter blocked / unblocked / warning counts across " +
      formatInt(payload.links_with_filter_data || 0) +
      " sorted links with gn-math data (" +
      formatInt(payload.links_without_filter_data || 0) +
      " unchecked)." +
      generated +
      " Click a filter for its top block reasons.";
  }

  function renderFilterStats(payload) {
    state.filterStats = payload || null;
    destroyChartList(filterDetailCharts);
    var filters = Array.isArray(payload && payload.filters) ? payload.filters.slice() : [];
    var reasons = Array.isArray(payload && payload.block_reasons) ? payload.block_reasons : [];

    setText("statFilters", formatInt(payload && payload.filter_count != null ? payload.filter_count : filters.length));
    setText(
      "statFilterChecked",
      formatInt(payload && payload.links_with_filter_data != null ? payload.links_with_filter_data : "—")
    );

    fillFilterStatsHint(payload);

    var sortedFilters = filters.slice().sort(function (a, b) {
      return (Number(b.blocked) || 0) - (Number(a.blocked) || 0) || String(a.name).localeCompare(String(b.name));
    });

    makeChart($("filterStatusChart"), {
      type: "bar",
      data: {
        labels: sortedFilters.map(function (f) {
          return shortLabel(f.name, 22);
        }),
        datasets: [
          {
            label: "Blocked",
            data: sortedFilters.map(function (f) {
              return Number(f.blocked) || 0;
            }),
            backgroundColor: "#ff8f8f",
          },
          {
            label: "Unblocked",
            data: sortedFilters.map(function (f) {
              return Number(f.unblocked) || 0;
            }),
            backgroundColor: "#3ecf8e",
          },
          {
            label: "Warning",
            data: sortedFilters.map(function (f) {
              return Number(f.warning) || 0;
            }),
            backgroundColor: "#ffd57e",
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "bottom" },
        },
        scales: {
          x: { stacked: true, beginAtZero: true },
          y: hBarCategoryAxis({ stacked: true }),
        },
        onClick: function (_evt, elements) {
          if (!elements || !elements.length) return;
          var idx = elements[0].index;
          var row = sortedFilters[idx];
          if (row) selectFilter(row.key || row.name);
        },
      },
    });

    var filterBody = $("filterTableBody");
    if (filterBody) {
      if (!sortedFilters.length) {
        filterBody.innerHTML = '<tr><td class="muted" colspan="5">No filter stats yet.</td></tr>';
      } else {
        filterBody.innerHTML = sortedFilters
          .map(function (f) {
            return (
              '<tr data-filter="' +
              escapeHtml(f.key || f.name) +
              '"><td>' +
              escapeHtml(f.name) +
              '</td><td class="num"><span class="pill pill-blocked">' +
              formatInt(f.blocked || 0) +
              '</span></td><td class="num"><span class="pill pill-unblocked">' +
              formatInt(f.unblocked || 0) +
              '</span></td><td class="num"><span class="pill pill-warning">' +
              formatInt(f.warning || 0) +
              '</span></td><td class="num">' +
              formatInt(f.total || 0) +
              "</td></tr>"
            );
          })
          .join("");
        filterBody.querySelectorAll("tr[data-filter]").forEach(function (tr) {
          tr.addEventListener("click", function () {
            selectFilter(tr.getAttribute("data-filter"));
          });
        });
      }
    }

    var topReasons = reasons.slice(0, 20);
    makeChart($("blockReasonsChart"), {
      type: "bar",
      data: {
        labels: topReasons.map(function (r) {
          return shortLabel(r.reason || "Uncategorized", 28);
        }),
        datasets: [
          {
            label: "Blocked",
            data: topReasons.map(function (r) {
              return Number(r.count) || 0;
            }),
            backgroundColor: "#ff9b9b",
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { beginAtZero: true },
          y: hBarCategoryAxis(),
        },
      },
    });

    var reasonBody = $("blockReasonsTableBody");
    if (reasonBody) {
      if (!reasons.length) {
        reasonBody.innerHTML = '<tr><td class="muted" colspan="4">No block reasons yet.</td></tr>';
      } else {
        reasonBody.innerHTML = reasons
          .slice(0, 80)
          .map(function (r, i) {
            return (
              '<tr><td class="num">' +
              (i + 1) +
              "</td><td>" +
              escapeHtml(r.reason || "Uncategorized") +
              "</td><td>" +
              formatFilterOrigins(r.by_filter, 4) +
              '</td><td class="num">' +
              formatInt(r.count || 0) +
              "</td></tr>"
            );
          })
          .join("");
      }
    }

    var blockedDomains = Array.isArray(payload && payload.blocked_domains) ? payload.blocked_domains : [];
    var topBlockedDomains = blockedDomains.slice(0, 15);
    makeChart($("blockedDomainsChart"), {
      type: "bar",
      data: {
        labels: topBlockedDomains.map(function (d) {
          return shortLabel(d.domain, 28);
        }),
        datasets: [
          {
            label: "Blocked matches",
            data: topBlockedDomains.map(function (d) {
              return Number(d.blocked) || 0;
            }),
            backgroundColor: "#ff8f8f",
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var i = items[0] && items[0].dataIndex;
                return topBlockedDomains[i] ? topBlockedDomains[i].domain : "";
              },
              afterBody: function (items) {
                var i = items[0] && items[0].dataIndex;
                var row = topBlockedDomains[i];
                if (!row) return "";
                return [
                  "Links: " + formatInt(row.links || 0),
                  "Filters blocking: " + formatInt(row.filters_blocking || 0),
                ];
              },
            },
          },
        },
        scales: {
          x: { beginAtZero: true, ticks: { precision: 0 } },
          y: hBarCategoryAxis(),
        },
      },
    });

    var blockedHint = $("blockedDomainsHint");
    if (blockedHint && blockedDomains.length) {
      blockedHint.textContent =
        "Top domain: " +
        blockedDomains[0].domain +
        " (" +
        formatInt(blockedDomains[0].blocked || 0) +
        " blocked matches across " +
        formatInt(blockedDomains[0].filters_blocking || 0) +
        " filters). Showing top " +
        Math.min(50, blockedDomains.length) +
        ".";
    }

    var blockedBody = $("blockedDomainsTableBody");
    if (blockedBody) {
      if (!blockedDomains.length) {
        blockedBody.innerHTML = '<tr><td class="muted" colspan="5">No blocked-domain data yet.</td></tr>';
      } else {
        blockedBody.innerHTML = blockedDomains
          .slice(0, 50)
          .map(function (d, i) {
            var filterHtml = formatFilterNameList(d.blocking_filters || [], 3);
            return (
              '<tr><td class="num">' +
              (i + 1) +
              '</td><td><code>' +
              escapeHtml(d.domain || "") +
              '</code></td><td class="num"><span class="pill pill-blocked">' +
              formatInt(d.blocked || 0) +
              '</span></td><td class="num">' +
              formatInt(d.filters_blocking || 0) +
              "</td><td>" +
              filterHtml +
              "</td></tr>"
            );
          })
          .join("");
      }
    }

    if (state.selectedFilter) selectFilter(state.selectedFilter);
  }

  function normalizeContributorLabel(raw) {
    var s = String(raw || "").trim();
    if (!s) return "Anonymous Contributor";
    // Complete markdown: [Name](https://...)
    var m = s.match(/^\[([^\]]+)\]\(([^)]+)\)\s*$/);
    if (m) return String(m[1] || "").trim() || "Anonymous Contributor";
    // Truncated / unclosed markdown keys that previously leaked into totals JSON.
    m = s.match(/^\[([^\]]+)\]\((.*)$/);
    if (m) return String(m[1] || "").trim() || "Anonymous Contributor";
    return s;
  }

  function renderContributors(payload) {
    var contribs = (payload && payload.contributors) || {};
    var merged = {};
    Object.keys(contribs).forEach(function (key) {
      var c = contribs[key] || {};
      var name = normalizeContributorLabel(key);
      var n = Number(c.links_total) || 0;
      if (!merged[name] || n > merged[name]) merged[name] = n;
    });
    var rows = Object.keys(merged)
      .map(function (name) {
        return [name, merged[name]];
      })
      .filter(function (r) {
        return r[1] > 0;
      })
      .sort(function (a, b) {
        return b[1] - a[1] || a[0].localeCompare(b[0]);
      })
      .slice(0, 10);

    makeChart($("contributorsChart"), {
      type: "bar",
      data: {
        labels: rows.map(function (r) {
          return shortLabel(r[0], 24);
        }),
        datasets: [
          {
            label: "Links",
            data: rows.map(function (r) {
              return r[1];
            }),
            backgroundColor: CHART_COLORS[4],
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: {
            beginAtZero: true,
            ticks: { precision: 0 },
            grid: { color: "#2a2a2a" },
          },
          y: hBarCategoryAxis(),
        },
      },
    });
  }

  function updateSuggest(query) {
    var box = $("providerSuggest");
    if (!box) return;
    var q = String(query || "").trim().toLowerCase();
    if (!q) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    var matches = state.providers
      .filter(function (p) {
        return p.name.toLowerCase().includes(q) || stripProviderEmoji(p.name).toLowerCase().includes(q);
      })
      .slice(0, 12);
    if (!matches.length) {
      box.hidden = false;
      box.innerHTML = '<li class="muted" style="padding:0.55rem 0.7rem;">No providers match.</li>';
      return;
    }
    box.hidden = false;
    box.innerHTML = matches
      .map(function (p) {
        return (
          "<li><button type=\"button\" role=\"option\" data-pick-provider=\"" +
          escapeHtml(p.name) +
          "\">" +
          escapeHtml(p.name) +
          ' <span class="muted">(' +
          formatInt(p.count) +
          ")</span></button></li>"
        );
      })
      .join("");
  }

  async function loadDailyClickDocs(db) {
    if (state.dailyCache) return state.dailyCache;
    var days = utcDayIds(DAILY_LOOKBACK_DAYS);
    var byDate = {};
    var fromWorker = false;
    try {
      var res = await fetch(statsApiUrl("/api/click-stats/daily?days=" + DAILY_LOOKBACK_DAYS), { mode: "cors" });
      if (res.ok) {
        var payload = await res.json();
        if (payload && payload.ok && payload.via === "d1" && Array.isArray(payload.days)) {
          fromWorker = true;
          state.dailyVia = "d1";
          noteStatsFallback(payload);
          payload.days.forEach(function (row) {
            if (row && row.date) {
              byDate[row.date] = {
                date: row.date,
                counts: row.counts && typeof row.counts === "object" ? row.counts : {},
                total: Number(row.total) || 0,
              };
            }
          });
        }
      }
    } catch (_) {}
    if (db && !state.statsFallback) {
      try {
        var snaps = [];
        for (var i = 0; i < days.length; i += 8) {
          var part = days.slice(i, i + 8);
          var partSnaps = await Promise.all(
            part.map(function (day) {
              return db.collection("click_daily").doc(day).get();
            })
          );
          snaps.push.apply(snaps, partSnaps);
        }
        snaps.forEach(function (snap, idx) {
          var date = days[idx];
          var data = snap.exists ? snap.data() || {} : {};
          var fsCounts = data.counts && typeof data.counts === "object" ? data.counts : {};
          var fsTotal = Number(data.total) || 0;
          var prev = byDate[date] || { date: date, counts: {}, total: 0 };
          var mergedCounts = {};
          var key;
          for (key in prev.counts) {
            if (Object.prototype.hasOwnProperty.call(prev.counts, key)) {
              mergedCounts[key] = Math.max(Number(prev.counts[key]) || 0, Number(fsCounts[key]) || 0);
            }
          }
          for (key in fsCounts) {
            if (Object.prototype.hasOwnProperty.call(fsCounts, key)) {
              mergedCounts[key] = Math.max(Number(mergedCounts[key]) || 0, Number(fsCounts[key]) || 0);
            }
          }
          byDate[date] = {
            date: date,
            counts: mergedCounts,
            total: Math.max(Number(prev.total) || 0, fsTotal),
          };
        });
      } catch (err) {
        console.warn("[stats] click_daily Firestore merge skipped", err);
      }
    }
    if (!fromWorker && !db) {
      state.dailyCache = days.map(function (date) {
        return { date: date, counts: {}, total: 0 };
      });
      return state.dailyCache;
    }
    state.dailyCache = days.map(function (date) {
      return byDate[date] || { date: date, counts: {}, total: 0 };
    });
    return state.dailyCache;
  }

  async function loadDailyClickDocsForHashes(hashes) {
    var days = utcDayIds(DAILY_LOOKBACK_DAYS);
    if (!hashes.length) {
      return days.map(function (date) {
        return { date: date, counts: {} };
      });
    }
    try {
      var res = await fetch(statsApiUrl("/api/click-stats/daily"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hashes: hashes, days: DAILY_LOOKBACK_DAYS }),
        mode: "cors",
      });
      if (res.ok) {
        var payload = await res.json();
        if (payload && payload.ok && payload.via === "d1" && Array.isArray(payload.days)) {
          noteStatsFallback(payload);
          return payload.days.map(function (row) {
            return {
              date: row && row.date ? row.date : "",
              counts: row && row.counts && typeof row.counts === "object" ? row.counts : {},
            };
          });
        }
      }
    } catch (_) {}
    return loadDailyClickDocs(state.db);
  }

  async function lifetimeOpensForHashes(db, hashes) {
    if (!hashes.length) return 0;
    var hashSet = new Set(hashes);
    var daily = await loadDailyClickDocsForHashes(hashes);
    var total = 0;
    daily.forEach(function (day) {
      Object.keys(day.counts || {}).forEach(function (h) {
        if (!hashSet.has(h)) return;
        var n = Number(day.counts[h]);
        if (Number.isFinite(n)) total += n;
      });
    });
    return total;
  }

  async function selectProvider(name) {
    var provider = state.providers.find(function (p) {
      return p.name === name;
    });
    if (!provider) return;

    state.selectedProvider = name;
    var clearBtn = $("providerClearBtn");
    if (clearBtn) clearBtn.hidden = false;
    var search = $("providerSearch");
    if (search) search.value = name;
    var suggest = $("providerSuggest");
    if (suggest) {
      suggest.hidden = true;
      suggest.innerHTML = "";
    }

    document.querySelectorAll("tr[data-provider]").forEach(function (tr) {
      tr.classList.toggle("is-selected", tr.getAttribute("data-provider") === name);
    });

    var card = $("providerDetailCard");
    if (card) card.hidden = false;
    setText("providerDetailTitle", name);
    setText(
      "providerDetailHint",
      "Showing " +
        formatInt(provider.count) +
        " sorted links. Link growth uses Found dates; opens use daily click totals."
    );

    var series = linksOverTimeSeries(provider.links);
    state.providerLinksSeries = series;
    setText("detailLinks", formatInt(provider.count));
    setText(
      "detailFirstFound",
      series.earliest ? formatShortDate(series.earliest) : "—"
    );
    var cats = new Set(
      provider.links.map(function (r) {
        return String(r.category || "").trim() || "Uncategorized";
      })
    );
    setText("detailCategories", formatInt(cats.size));

    destroyChartList(detailCharts);
    syncRangeToggle("providerLinksRangeToggle", "data-provider-links-span", state.providerLinksSpan);
    syncRangeToggle("providerOpensRangeToggle", "data-provider-opens-span", state.providerOpensSpan);
    renderProviderLinksChart(series);

    var hashes = [];
    for (var i = 0; i < provider.links.length; i++) {
      var norm = normalizeUrlForHash(provider.links[i].link);
      if (!norm) continue;
      hashes.push(await sha256Hex(norm));
    }
    var hashSet = new Set(hashes);

    var opensTotal = 0;
    var openLabels = [];
    var openValues = [];
    var openTimes = [];
    try {
      opensTotal = await lifetimeOpensForHashes(state.db, hashes);
      var daily = await loadDailyClickDocsForHashes(hashes);
      daily.forEach(function (day) {
        var sum = 0;
        Object.keys(day.counts || {}).forEach(function (h) {
          if (!hashSet.has(h)) return;
          var n = Number(day.counts[h]);
          if (Number.isFinite(n)) sum += n;
        });
        openLabels.push(day.date);
        openValues.push(sum);
        var ts = Date.parse(day.date + "T00:00:00Z");
        openTimes.push(Number.isFinite(ts) ? ts : null);
      });
    } catch (err) {
      console.warn("[stats] provider opens failed", err);
    }
    setText("detailOpens", formatInt(opensTotal));
    state.providerOpensSeries = {
      labels: openLabels,
      values: openValues,
      times: openTimes,
    };
    renderProviderOpensChart(state.providerOpensSeries);

    try {
      card.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (_) {}
  }

  function clearProvider() {
    state.selectedProvider = "";
    var card = $("providerDetailCard");
    if (card) card.hidden = true;
    var clearBtn = $("providerClearBtn");
    if (clearBtn) clearBtn.hidden = true;
    var search = $("providerSearch");
    if (search) search.value = "";
    var suggest = $("providerSuggest");
    if (suggest) {
      suggest.hidden = true;
      suggest.innerHTML = "";
    }
    document.querySelectorAll("tr[data-provider]").forEach(function (tr) {
      tr.classList.remove("is-selected");
    });
    destroyChartList(detailCharts);
  }

  function wireProviderUi() {
    wireProviderRangeToggles();
    var search = $("providerSearch");
    if (search) {
      search.addEventListener("input", function () {
        updateSuggest(search.value);
      });
      search.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") {
          var box = $("providerSuggest");
          if (box) box.hidden = true;
        }
      });
    }
    var clearBtn = $("providerClearBtn");
    if (clearBtn) clearBtn.addEventListener("click", clearProvider);

    document.addEventListener("click", function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var pick = t.closest("[data-pick-provider]");
      if (pick) {
        ev.preventDefault();
        void selectProvider(pick.getAttribute("data-pick-provider"));
        return;
      }
      var row = t.closest("tr[data-provider]");
      if (row) {
        void selectProvider(row.getAttribute("data-provider"));
        return;
      }
      var suggest = $("providerSuggest");
      var searchEl = $("providerSearch");
      if (
        suggest &&
        !suggest.hidden &&
        searchEl &&
        !suggest.contains(t) &&
        t !== searchEl
      ) {
        suggest.hidden = true;
      }
    });
  }

  function loadExternalScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = function () {
        resolve();
      };
      s.onerror = function () {
        reject(new Error("Could not load " + src));
      };
      document.head.appendChild(s);
    });
  }

  var firebaseSdkPromise = null;
  var FIREBASE_COMPAT_BASE = "https://www.gstatic.com/firebasejs/10.7.1/";

  function ensureFirebaseSdk() {
    if (typeof firebase !== "undefined") return Promise.resolve(true);
    if (firebaseSdkPromise) return firebaseSdkPromise;
    firebaseSdkPromise = ["firebase-app-compat.js", "firebase-auth-compat.js", "firebase-firestore-compat.js"]
      .reduce(function (chain, file) {
        return chain.then(function () {
          return loadExternalScript(FIREBASE_COMPAT_BASE + file);
        });
      }, Promise.resolve())
      .then(function () {
        return typeof firebase !== "undefined";
      })
      .catch(function (err) {
        console.warn("[stats] Firebase SDK did not load", err);
        firebaseSdkPromise = null;
        return false;
      });
    return firebaseSdkPromise;
  }

  function fetchDocsAsset(name) {
    if (window.ProxyListData && typeof ProxyListData.fetchJsonAsset === "function") {
      return ProxyListData.fetchJsonAsset(name, { fetchInit: { cache: "no-cache" }, timeoutMs: 20000 });
    }
    return fetch("../" + name, { cache: "no-cache" }).then(function (res) {
      if (!res.ok) throw new Error(name + " HTTP " + res.status);
      return res.json();
    });
  }

  async function resolveExpandedLinksAsync(json, normalized) {
    if (normalized && normalized.compact && typeof ProxyListData.expandAllLinksAsync === "function") {
      return ProxyListData.expandAllLinksAsync({
        format: 2,
        providers: normalized.compact.providers,
        contributors: normalized.compact.contributors,
        links: normalized.compact.links,
      });
    }
    return ProxyListData.resolveExpandedLinks(normalized && normalized.compact ? normalized : json);
  }

  function initFirebase() {
    try {
      var cfg = window.__FIREBASE_CONFIG__;
      if (!cfg || !cfg.apiKey || typeof firebase === "undefined") return null;
      if (!firebase.apps.length) firebase.initializeApp(cfg);
      return firebase.firestore();
    } catch (_) {
      return null;
    }
  }

  async function ensureAuth(db) {
    if (!db || typeof firebase === "undefined") return;
    var auth = firebase.auth();
    if (window.ProxyListAuth && typeof window.ProxyListAuth.ensureAnonymous === "function") {
      try {
        await window.ProxyListAuth.ensureAnonymous(auth);
      } catch (_) {}
      return;
    }
    if (typeof auth.authStateReady === "function") {
      await auth.authStateReady();
    }
    if (!auth.currentUser) {
      try {
        await auth.signInAnonymously();
      } catch (_) {}
    }
  }

  var LS_TOP_OPENS_LAST_GOOD = "proxyList_stats_topOpens_v1";

  function saveTopOpensLastGood(rows) {
    try {
      localStorage.setItem(LS_TOP_OPENS_LAST_GOOD, JSON.stringify({ at: Date.now(), rows: rows }));
    } catch (_) {}
  }

  function readTopOpensLastGood() {
    try {
      var o = JSON.parse(localStorage.getItem(LS_TOP_OPENS_LAST_GOOD) || "null");
      return o && Array.isArray(o.rows) ? o : null;
    } catch (_) {
      return null;
    }
  }

  /** Live top opens, falling back to the last good copy (Worker or this browser) when Firestore is out of quota. */
  async function fetchTopClicks(db, limit) {
    state.topOpensStale = false;
    var rows = [];
    try {
      rows = await fetchTopClicksLive(db, limit);
    } catch (err) {
      var cachedOnError = readTopOpensLastGood();
      if (!cachedOnError || !cachedOnError.rows.length) throw err;
      rows = [];
    }
    if (rows.length && !rows.stale) {
      saveTopOpensLastGood(rows);
      return rows;
    }
    if (rows.length) {
      state.topOpensStale = true;
      return rows;
    }
    var cached = readTopOpensLastGood();
    if (cached && cached.rows.length) {
      state.topOpensStale = true;
      return cached.rows;
    }
    return rows;
  }

  async function fetchTopClicksLive(db, limit) {
    var cap = Math.max(1, Math.min(limit || 25, 50));
    var workerAnswered = false;
    try {
      var res = await fetch(
        typeof window.ProxyListPresence !== "undefined" && window.ProxyListPresence.apiUrl
          ? window.ProxyListPresence.apiUrl("/api/top-opens")
          : "../api/top-opens",
        { mode: "cors" }
      );
      if (res.ok) {
        var data = await res.json();
        if (data && data.ok && Array.isArray(data.links)) {
          workerAnswered = true;
          var out = data.links
            .map(function (x) {
              return {
                url: x && x.url != null ? String(x.url).trim() : "",
                count: Number(x && x.count),
              };
            })
            .filter(function (x) {
              return x.url && Number.isFinite(x.count) && x.count > 0;
            })
            .slice(0, cap);
          noteStatsFallback(data);
          if (data.stale) out.stale = true;
          if (out.length) return out;
        }
      }
    } catch (_) {}
    return [];
  }

  function utcMonthIds(lookback) {
    var out = [];
    var now = new Date();
    for (var i = lookback - 1; i >= 0; i--) {
      var d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      out.push(d.toISOString().slice(0, 7));
    }
    return out;
  }

  function utcYearIds(lookback) {
    var out = [];
    var y = new Date().getUTCFullYear();
    for (var i = lookback - 1; i >= 0; i--) {
      out.push(String(y - i));
    }
    return out;
  }

  async function loadClickMonthly(db) {
    if (state.clickMonthly) return state.clickMonthly;
    var months = utcMonthIds(CLICK_MONTHLY_LOOKBACK);
    var byMonth = {};
    try {
      var res = await fetch(
        statsApiUrl("/api/click-stats/period?kind=month&lookback=" + CLICK_MONTHLY_LOOKBACK),
        { mode: "cors" }
      );
      if (res.ok) {
        var payload = await res.json();
        if (payload && payload.ok && payload.via === "d1" && Array.isArray(payload.periods)) {
          noteStatsFallback(payload);
          payload.periods.forEach(function (row) {
            if (row && row.period) byMonth[row.period] = Number(row.total) || 0;
          });
        }
      }
    } catch (_) {}
    if (db && !state.statsFallback) {
      try {
        var snaps = await Promise.all(
          months.map(function (month) {
            return db.collection("click_monthly").doc(month).get();
          })
        );
        snaps.forEach(function (snap, i) {
          var data = snap.exists ? snap.data() || {} : {};
          var month = months[i];
          byMonth[month] = Math.max(Number(byMonth[month]) || 0, Number(data.total) || 0);
        });
      } catch (err) {
        console.warn("[stats] click_monthly Firestore merge skipped", err);
      }
    }
    state.clickMonthly = months.map(function (month) {
      return { month: month, total: byMonth[month] || 0 };
    });
    return state.clickMonthly;
  }

  async function loadClickYearly(db) {
    if (state.clickYearly) return state.clickYearly;
    var years = utcYearIds(CLICK_YEARLY_LOOKBACK);
    var byYear = {};
    try {
      var res = await fetch(
        statsApiUrl("/api/click-stats/period?kind=year&lookback=" + CLICK_YEARLY_LOOKBACK),
        { mode: "cors" }
      );
      if (res.ok) {
        var payload = await res.json();
        if (payload && payload.ok && payload.via === "d1" && Array.isArray(payload.periods)) {
          noteStatsFallback(payload);
          payload.periods.forEach(function (row) {
            if (row && row.period) byYear[row.period] = Number(row.total) || 0;
          });
        }
      }
    } catch (_) {}
    if (db && !state.statsFallback) {
      try {
        var snaps = await Promise.all(
          years.map(function (year) {
            return db.collection("click_yearly").doc(year).get();
          })
        );
        snaps.forEach(function (snap, i) {
          var data = snap.exists ? snap.data() || {} : {};
          var year = years[i];
          byYear[year] = Math.max(Number(byYear[year]) || 0, Number(data.total) || 0);
        });
      } catch (err) {
        console.warn("[stats] click_yearly Firestore merge skipped", err);
      }
    }
    state.clickYearly = years.map(function (year) {
      return { year: year, total: byYear[year] || 0 };
    });
    return state.clickYearly;
  }

  function mergeHourMaps(a, b) {
    var out = {};
    var src;
    for (src of [a, b]) {
      if (!src || typeof src !== "object") continue;
      Object.keys(src).forEach(function (k) {
        out[k] = Math.max(Number(out[k]) || 0, Number(src[k]) || 0);
      });
    }
    return out;
  }

  function mergePresenceDayRow(a, b) {
    var left = a || {};
    var right = b || {};
    return {
      date: left.date || right.date,
      uniqueVisitors: Math.max(Number(left.uniqueVisitors) || 0, Number(right.uniqueVisitors) || 0),
      heartbeats: Math.max(Number(left.heartbeats) || 0, Number(right.heartbeats) || 0),
      signedInUniques: Math.max(Number(left.signedInUniques) || 0, Number(right.signedInUniques) || 0),
      hourHeartbeats: mergeHourMaps(left.hourHeartbeats, right.hourHeartbeats),
      hourUniques: mergeHourMaps(left.hourUniques, right.hourUniques),
    };
  }

  async function fetchPresenceDailyFromWorker() {
    try {
      var res = await fetch(statsApiUrl("/api/presence-stats/daily?days=" + PRESENCE_DAILY_LOOKBACK), {
        mode: "cors",
      });
      if (!res.ok) return null;
      var payload = await res.json();
      if (!(payload && payload.ok && payload.via === "d1" && Array.isArray(payload.days))) return null;
      noteStatsFallback(payload);
      return payload.days.map(function (row) {
        return {
          date: row && row.date ? row.date : "",
          uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
          heartbeats: Number(row && row.heartbeats) || 0,
          signedInUniques: Number(row && row.signedInUniques) || 0,
          hourHeartbeats: row && row.hourHeartbeats && typeof row.hourHeartbeats === "object" ? row.hourHeartbeats : {},
          hourUniques: row && row.hourUniques && typeof row.hourUniques === "object" ? row.hourUniques : {},
        };
      });
    } catch (_) {
      return null;
    }
  }

  async function fetchPresencePeriodFromWorker(kind, lookback) {
    try {
      var res = await fetch(
        statsApiUrl("/api/presence-stats/period?kind=" + encodeURIComponent(kind) + "&lookback=" + lookback),
        { mode: "cors" }
      );
      if (!res.ok) return null;
      var payload = await res.json();
      if (!(payload && payload.ok && payload.via === "d1" && Array.isArray(payload.periods))) return null;
      noteStatsFallback(payload);
      return payload.periods;
    } catch (_) {
      return null;
    }
  }

  /**
   * Combined daily/monthly/yearly payload (one round-trip under Scramjet/UV).
   * Empty arrays plus a warning usually mean Worker stats are unavailable —
   * fall through to per-endpoint + client Firestore.
   */
  async function fetchPresenceStatsViaWorker() {
    try {
      var res = await fetch(statsApiUrl("/api/presence-stats"), {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
      });
      if (!res.ok) return null;
      var data = await res.json();
      if (!(data && data.ok)) return null;
      noteStatsFallback(data);
      var daily = Array.isArray(data.daily) ? data.daily : [];
      var monthly = Array.isArray(data.monthly) ? data.monthly : [];
      var yearly = Array.isArray(data.yearly) ? data.yearly : [];
      if (data.warning && !daily.length && !monthly.length && !yearly.length) return null;
      return {
        daily: daily.map(function (row) {
          return {
            date: String((row && row.date) || ""),
            uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
            heartbeats: Number(row && row.heartbeats) || 0,
            signedInUniques: Number(row && row.signedInUniques) || 0,
            hourHeartbeats:
              row && row.hourHeartbeats && typeof row.hourHeartbeats === "object" ? row.hourHeartbeats : {},
            hourUniques: row && row.hourUniques && typeof row.hourUniques === "object" ? row.hourUniques : {},
          };
        }),
        monthly: monthly.map(function (row) {
          return {
            month: String((row && row.month) || ""),
            uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
            heartbeats: Number(row && row.heartbeats) || 0,
          };
        }),
        yearly: yearly.map(function (row) {
          return {
            year: String((row && row.year) || ""),
            uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
            heartbeats: Number(row && row.heartbeats) || 0,
          };
        }),
      };
    } catch (_) {
      return null;
    }
  }

  async function loadPresenceYearly(db) {
    if (state.presenceYearly) return state.presenceYearly;
    var years = utcYearIds(PRESENCE_YEARLY_LOOKBACK);
    var fromWorker = await fetchPresencePeriodFromWorker("year", PRESENCE_YEARLY_LOOKBACK);
    var byYear = {};
    if (fromWorker) {
      fromWorker.forEach(function (row) {
        if (row && row.period) {
          byYear[row.period] = {
            uniqueVisitors: Number(row.uniqueVisitors) || 0,
            heartbeats: Number(row.heartbeats) || 0,
          };
        }
      });
    }
    if (db && !state.statsFallback) {
      try {
        var snaps = await Promise.all(
          years.map(function (year) {
            return db.collection("presence_yearly").doc(year).get();
          })
        );
        snaps.forEach(function (snap, i) {
          var data = snap.exists ? snap.data() || {} : {};
          var year = years[i];
          var prev = byYear[year] || { uniqueVisitors: 0, heartbeats: 0 };
          byYear[year] = {
            uniqueVisitors: Math.max(prev.uniqueVisitors, Number(data.uniqueVisitors) || 0),
            heartbeats: Math.max(prev.heartbeats, Number(data.heartbeats) || 0),
          };
        });
      } catch (err) {
        console.warn("[stats] presence_yearly Firestore merge skipped", err);
      }
    }
    state.presenceYearly = years.map(function (year) {
      var rec = byYear[year] || { uniqueVisitors: 0, heartbeats: 0 };
      return { year: year, uniqueVisitors: rec.uniqueVisitors, heartbeats: rec.heartbeats };
    });
    return state.presenceYearly;
  }

  function emptySubtitle(text) {
    return {
      display: true,
      text: text,
      color: "#9a9a9a",
      font: { size: 12 },
    };
  }

  async function loadPresenceDaily(db) {
    if (state.presenceDaily) return state.presenceDaily;
    var days = utcDayIds(PRESENCE_DAILY_LOOKBACK);
    var byDate = {};
    var fromWorker = await fetchPresenceDailyFromWorker();
    if (fromWorker) {
      fromWorker.forEach(function (row) {
        if (row && row.date) byDate[row.date] = row;
      });
    }
    if (db && !state.statsFallback) {
      try {
        var snaps = await Promise.all(
          days.map(function (day) {
            return db.collection("presence_daily").doc(day).get();
          })
        );
        snaps.forEach(function (snap, i) {
          var data = snap.exists ? snap.data() || {} : {};
          var fsRow = {
            date: days[i],
            uniqueVisitors: Number(data.uniqueVisitors) || 0,
            heartbeats: Number(data.heartbeats) || 0,
            signedInUniques: Number(data.signedInUniques) || 0,
            hourHeartbeats: data.hourHeartbeats && typeof data.hourHeartbeats === "object" ? data.hourHeartbeats : {},
            hourUniques: data.hourUniques && typeof data.hourUniques === "object" ? data.hourUniques : {},
          };
          byDate[days[i]] = mergePresenceDayRow(byDate[days[i]], fsRow);
        });
      } catch (err) {
        console.warn("[stats] presence_daily Firestore merge skipped", err);
      }
    }
    state.presenceDaily = days.map(function (date) {
      return (
        byDate[date] || {
          date: date,
          uniqueVisitors: 0,
          heartbeats: 0,
          signedInUniques: 0,
          hourHeartbeats: {},
          hourUniques: {},
        }
      );
    });
    return state.presenceDaily;
  }

  async function loadPresenceMonthly(db) {
    if (state.presenceMonthly) return state.presenceMonthly;
    var months = utcMonthIds(PRESENCE_MONTHLY_LOOKBACK);
    var byMonth = {};
    var fromWorker = await fetchPresencePeriodFromWorker("month", PRESENCE_MONTHLY_LOOKBACK);
    if (fromWorker) {
      fromWorker.forEach(function (row) {
        if (row && row.period) {
          byMonth[row.period] = {
            uniqueVisitors: Number(row.uniqueVisitors) || 0,
            heartbeats: Number(row.heartbeats) || 0,
          };
        }
      });
    }
    if (db && !state.statsFallback) {
      try {
        var snaps = await Promise.all(
          months.map(function (month) {
            return db.collection("presence_monthly").doc(month).get();
          })
        );
        snaps.forEach(function (snap, i) {
          var data = snap.exists ? snap.data() || {} : {};
          var month = months[i];
          var prev = byMonth[month] || { uniqueVisitors: 0, heartbeats: 0 };
          byMonth[month] = {
            uniqueVisitors: Math.max(prev.uniqueVisitors, Number(data.uniqueVisitors) || 0),
            heartbeats: Math.max(prev.heartbeats, Number(data.heartbeats) || 0),
          };
        });
      } catch (err) {
        console.warn("[stats] presence_monthly Firestore merge skipped", err);
      }
    }
    state.presenceMonthly = months.map(function (month) {
      var rec = byMonth[month] || { uniqueVisitors: 0, heartbeats: 0 };
      return { month: month, uniqueVisitors: rec.uniqueVisitors, heartbeats: rec.heartbeats };
    });
    return state.presenceMonthly;
  }

  function presenceSpanSeries(daily, span) {
    var now = new Date();
    if (span === "24h") {
      var labels = [];
      var values = [];
      var clock = dtApi();
      for (var h = 23; h >= 0; h--) {
        var dt = new Date(now.getTime() - h * 3600 * 1000);
        var day = dt.toISOString().slice(0, 10);
        var hour = String(dt.getUTCHours()).padStart(2, "0");
        var row = daily.find(function (d) {
          return d.date === day;
        });
        var n = 0;
        if (row) {
          n = Number(row.hourUniques[hour] != null ? row.hourUniques[hour] : row.hourUniques[String(Number(hour))]) || 0;
        }
        var tick = hour + ":00";
        try {
          if (clock && typeof clock.partsInZone === "function") {
            var parts = clock.partsInZone(dt, clock.activeTimeZone());
            if (parts) tick = formatHourTick(parts.hour);
          }
        } catch (_) {}
        labels.push(tick);
        values.push(n);
      }
      return { labels: labels, values: values, yLabel: "Unique visitors / hour" };
    }

    if (span === "6m" || span === "1y" || span === "3y") {
      var months = state.presenceMonthly || [];
      var monthCount = span === "6m" ? 6 : span === "1y" ? 12 : 36;
      var monthSlice = months.slice(Math.max(0, months.length - monthCount));
      return {
        labels: monthSlice.map(function (m) {
          return formatMonthId(m.month);
        }),
        values: monthSlice.map(function (m) {
          return m.uniqueVisitors;
        }),
        yLabel: "Unique visitors / month",
      };
    }
    if (span === "5y") {
      var years = state.presenceYearly || [];
      return {
        labels: years.map(function (y) {
          return y.year;
        }),
        values: years.map(function (y) {
          return y.uniqueVisitors;
        }),
        yLabel: "Unique visitors / year",
      };
    }

    var days = span === "7d" ? 7 : 30;
    var slice = daily.slice(Math.max(0, daily.length - days));
    return {
      labels: slice.map(function (d) {
        return formatDayId(d.date, { short: true });
      }),
      values: slice.map(function (d) {
        return d.uniqueVisitors;
      }),
      yLabel: "Unique visitors / day",
    };
  }

  function averageHourActivity(daily, lookbackDays) {
    var slice = daily.slice(Math.max(0, daily.length - lookbackDays));
    var sums = [];
    var counts = [];
    var i;
    var clock = dtApi();
    for (i = 0; i < 24; i++) {
      sums[i] = 0;
      counts[i] = 0;
    }
    slice.forEach(function (day) {
      var has = false;
      for (i = 0; i < 24; i++) {
        var key = String(i).padStart(2, "0");
        var uniq = Number(day.hourUniques[key] != null ? day.hourUniques[key] : day.hourUniques[String(i)]) || 0;
        var beats = Number(day.hourHeartbeats[key] != null ? day.hourHeartbeats[key] : day.hourHeartbeats[String(i)]) || 0;
        var v = uniq > 0 ? uniq : beats > 0 ? beats : 0;
        if (v > 0) {
          var bucket = i;
          try {
            if (clock && typeof clock.utcDateHourDate === "function" && typeof clock.partsInZone === "function") {
              var instant = clock.utcDateHourDate(day.date, i);
              var parts = instant ? clock.partsInZone(instant, clock.activeTimeZone()) : null;
              if (parts && Number.isFinite(parts.hour)) bucket = parts.hour;
            }
          } catch (_) {}
          sums[bucket] += v;
          counts[bucket] += 1;
          has = true;
        }
      }
      if (!has && day.uniqueVisitors > 0) {
        /* day exists but no hour breakdown yet */
      }
    });
    var labels = [];
    var values = [];
    var peakHour = "—";
    var peakVal = -1;
    var z = zoneLabel();
    for (i = 0; i < 24; i++) {
      var label = formatHourTick(i);
      var avg = counts[i] ? sums[i] / counts[i] : 0;
      labels.push(label);
      values.push(Math.round(avg * 10) / 10);
      if (avg > peakVal) {
        peakVal = avg;
        peakHour = label + " " + z;
      }
    }
    return { labels: labels, values: values, peakHour: peakVal > 0 ? peakHour : "—" };
  }

  function renderUsersOverTimeChart() {
    var series = presenceSpanSeries(state.presenceDaily || [], state.usersSpan);
    var hasData = series.values.some(function (v) {
      return v > 0;
    });
    makeChart(
      $("usersActiveOverTimeChart"),
      {
        type: "line",
        data: {
          labels: series.labels.length ? series.labels : ["No data"],
          datasets: [
            {
              label: series.yLabel,
              data: series.values.length ? series.values : [0],
              borderColor: CHART_COLORS[0],
              backgroundColor: "rgba(108, 179, 255, 0.15)",
              fill: true,
              tension: 0.25,
              pointRadius: state.usersSpan === "24h" || state.usersSpan === "7d" ? 2 : 0,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            subtitle: hasData ? undefined : emptySubtitle("No presence data yet — visit the main list to start collecting."),
          },
          scales: {
            x: { ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 12 } },
            y: { beginAtZero: true, ticks: { precision: 0 } },
          },
        },
      },
      userCharts
    );
  }

  var OS_LABELS = {
    windows: "Windows",
    macos: "macOS",
    ios: "iOS",
    android: "Android",
    chromeos: "Chrome OS",
    linux: "Linux",
    other: "Other",
  };
  var OS_ICONS = {
    windows: "./os-icons/windows.svg",
    macos: "./os-icons/apple.svg?v=2",
    ios: "./os-icons/apple.svg?v=2",
    android: "./os-icons/android.png",
    chromeos: "./os-icons/chromeos.svg?v=3",
    linux: "./os-icons/linux.png?v=2",
    other: "./os-icons/other.svg",
  };

  function osFamilyLabel(os) {
    return OS_LABELS[String(os || "")] || "Other";
  }

  function osIconSrc(os) {
    return OS_ICONS[String(os || "")] || OS_ICONS.other;
  }

  function osVersionLabel(ver) {
    var v = String(ver || "").trim();
    if (!v || v === "unknown") return "Unknown version";
    return v;
  }

  function isUnknownOsVersion(ver) {
    var v = String(ver || "").trim().toLowerCase();
    return !v || v === "unknown";
  }

  function compareVersionIds(a, b) {
    var au = isUnknownOsVersion(a);
    var bu = isUnknownOsVersion(b);
    if (au && bu) return 0;
    if (au) return -1;
    if (bu) return 1;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  }

  /** Shipping Windows names. UA-CH majors 1–12 are Windows 10, not "Windows 12". */
  var WINDOWS_MARKETING_VERSIONS = {
    "7": true,
    "8": true,
    "8.1": true,
    "10": true,
    "11": true,
  };

  function shouldHideOsVersion(os, ver) {
    return String(os || "") === "windows" && String(ver || "") === "12";
  }

  function latestOsVersion(os, rows) {
    var family = String(os || "");
    if (family === "linux" || family === "other") return "";
    var best = "";
    (rows || []).forEach(function (row) {
      var v = String((row && row.osVersion) || "");
      if (isUnknownOsVersion(v)) return;
      if (family === "windows" && !WINDOWS_MARKETING_VERSIONS[v]) return;
      if (!best || compareVersionIds(v, best) > 0) best = v;
    });
    return best;
  }

  function osVersionMatchesQuery(row, osKey, query) {
    var q = String(query || "")
      .trim()
      .toLowerCase();
    if (!q) return true;
    var ver = osVersionLabel(row && row.osVersion).toLowerCase();
    var raw = String((row && row.osVersion) || "").toLowerCase();
    var family = osFamilyLabel(osKey).toLowerCase();
    return ver.indexOf(q) !== -1 || raw.indexOf(q) !== -1 || family.indexOf(q) !== -1;
  }

  function rerenderOsVersionGroups() {
    var totals = (state.presenceOs && state.presenceOs.totals) || [];
    var uniqueSum = 0;
    totals.forEach(function (row) {
      uniqueSum += osRowCount(row);
    });
    renderOsVersionGroups(totals, uniqueSum);
  }

  function wireOsVersionSearch() {
    var input = $("osVersionSearch");
    if (input && input.dataset.wired !== "1") {
      input.dataset.wired = "1";
      if (state.osVersionQuery) input.value = state.osVersionQuery;
      input.addEventListener("input", function () {
        state.osVersionQuery = String(input.value || "");
        rerenderOsVersionGroups();
      });
    }
    var sortSel = $("osVersionSortSelect");
    if (sortSel && sortSel.dataset.wired !== "1") {
      sortSel.dataset.wired = "1";
      if (state.osVersionSort) sortSel.value = state.osVersionSort;
      sortSel.addEventListener("change", function () {
        var v = String(sortSel.value || "newest");
        if (v !== "newest" && v !== "oldest" && v !== "heartbeats" && v !== "uniques") {
          v = "newest";
        }
        state.osVersionSort = v;
        rerenderOsVersionGroups();
      });
    }
    var osPicker = $("osVersionOsSelect");
    var osButton = $("osVersionOsButton");
    var osList = $("osVersionOsList");
    if (osPicker && osButton && osList && osPicker.dataset.wired !== "1") {
      osPicker.dataset.wired = "1";
      osButton.addEventListener("click", function () {
        setOsPickerOpen(osList.hidden);
      });
      osButton.addEventListener("keydown", function (event) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOsPickerOpen(true);
          moveOsPickerFocus(event.key === "ArrowUp" ? -1 : 1, true);
        }
      });
      osList.addEventListener("click", function (event) {
        var option = event.target.closest("[role='option']");
        if (!option) return;
        chooseOsVersionOs(option.getAttribute("data-os"));
      });
      osList.addEventListener("keydown", function (event) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveOsPickerFocus(event.key === "ArrowUp" ? -1 : 1, false);
        } else if (event.key === "Home" || event.key === "End") {
          event.preventDefault();
          var options = osPickerOptions();
          var target = event.key === "Home" ? options[0] : options[options.length - 1];
          if (target) target.focus();
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          var current = event.target.closest("[role='option']");
          if (current) chooseOsVersionOs(current.getAttribute("data-os"));
        } else if (event.key === "Escape") {
          event.preventDefault();
          setOsPickerOpen(false);
          osButton.focus();
        } else if (event.key === "Tab") {
          setOsPickerOpen(false);
        }
      });
      document.addEventListener("click", function (event) {
        if (!osPicker.contains(event.target)) setOsPickerOpen(false);
      });
    }
  }

  function osPickerOptions() {
    var list = $("osVersionOsList");
    return list ? Array.prototype.slice.call(list.querySelectorAll("[role='option']")) : [];
  }

  function setOsPickerOpen(open) {
    var button = $("osVersionOsButton");
    var list = $("osVersionOsList");
    if (!button || !list) return;
    list.hidden = !open;
    button.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      var options = osPickerOptions();
      var selected = options.filter(function (option) {
        return option.getAttribute("aria-selected") === "true";
      })[0];
      (selected || options[0] || button).focus();
    }
  }

  function moveOsPickerFocus(step, fromButton) {
    var options = osPickerOptions();
    if (!options.length) return;
    var index = options.indexOf(document.activeElement);
    if (index < 0) {
      index = options.findIndex(function (option) {
        return option.getAttribute("aria-selected") === "true";
      });
      if (!fromButton && index < 0) index = 0;
    } else {
      index += step;
    }
    if (index < 0) index = options.length - 1;
    if (index >= options.length) index = 0;
    options[index].focus();
  }

  function chooseOsVersionOs(key) {
    if (!key) return;
    state.osVersionOs = String(key);
    setOsPickerOpen(false);
    rerenderOsVersionGroups();
    var button = $("osVersionOsButton");
    if (button) button.focus();
  }

  var LINUX_VERSION_UNAVAILABLE =
    "OS versions are unavailable for Linux because there is no way to determine a specific version for Linux through a browser, we'll just show a summary of statistics below.";
  var OTHER_VERSION_UNAVAILABLE =
    "We cannot determine the OS or version for these users, we'll just show a summary of the statistics below for these users.";

  function syncOsVersionSelector(ordered) {
    var button = $("osVersionOsButton");
    var list = $("osVersionOsList");
    var icon = $("osVersionOsButtonIcon");
    var label = $("osVersionOsButtonLabel");
    if (!button || !list) return;
    var keys = ordered.map(function (group) {
      return String(group.os);
    });
    if (!state.osVersionOs || keys.indexOf(String(state.osVersionOs)) === -1) {
      state.osVersionOs = keys[0] || "";
    }
    var selected = String(state.osVersionOs || "");
    if (icon) {
      if (selected) {
        icon.src = osIconSrc(selected);
        icon.hidden = false;
      } else {
        icon.hidden = true;
      }
    }
    if (label) label.textContent = selected ? osFamilyLabel(selected) : "No operating systems";
    list.innerHTML = ordered
      .map(function (group) {
        var key = String(group.os);
        var isSelected = key === selected;
        return (
          '<li class="os-picker-option" role="option" tabindex="-1" data-os="' +
          escapeHtml(key) +
          '" aria-selected="' +
          (isSelected ? "true" : "false") +
          '">' +
          '<img class="os-picker-icon" src="' +
          escapeHtml(osIconSrc(key)) +
          '" alt="" aria-hidden="true" width="20" height="20" />' +
          "<span>" +
          escapeHtml(osFamilyLabel(key)) +
          "</span></li>"
        );
      })
      .join("");
    button.disabled = ordered.length === 0;
  }

  async function loadPresenceOs() {
    if (state.presenceOs) return state.presenceOs;
    try {
      var res = await fetch(statsApiUrl("/api/presence-stats/os?days=" + PRESENCE_DAILY_LOOKBACK), {
        mode: "cors",
      });
      if (!res.ok) {
        state.presenceOs = { totals: [] };
        return state.presenceOs;
      }
      var payload = await res.json();
      noteStatsFallback(payload);
      var totals = payload && payload.ok && Array.isArray(payload.totals) ? payload.totals : [];
      state.presenceOs = {
        totals: totals.map(function (row) {
          return {
            os: row && row.os ? String(row.os) : "other",
            osVersion: row && row.osVersion ? String(row.osVersion) : "unknown",
            uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
            heartbeats: Number(row && row.heartbeats) || 0,
          };
        }),
      };
    } catch (_) {
      state.presenceOs = { totals: [] };
    }
    return state.presenceOs;
  }

  function renderOsStats() {
    var totals = (state.presenceOs && state.presenceOs.totals) || [];
    var familyMap = new Map();
    var uniqueSum = 0;
    totals.forEach(function (row) {
      var uniques = Number(row.uniqueVisitors) || 0;
      var beats = Number(row.heartbeats) || 0;
      var n = uniques > 0 ? uniques : beats;
      if (n <= 0) return;
      uniqueSum += n;
      var key = row.os || "other";
      familyMap.set(key, (familyMap.get(key) || 0) + n);
    });
    var familyRows = Array.from(familyMap.entries()).sort(function (a, b) {
      return b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
    });
    var hasData = familyRows.length > 0 && uniqueSum > 0;
    makeChart(
      $("usersOsChart"),
      {
        type: "doughnut",
        data: {
          labels: hasData
            ? familyRows.map(function (r) {
                return osFamilyLabel(r[0]);
              })
            : ["No data"],
          datasets: [
            {
              data: hasData
                ? familyRows.map(function (r) {
                    return r[1];
                  })
                : [1],
              backgroundColor: hasData
                ? familyRows.map(function (_, i) {
                    return CHART_COLORS[i % CHART_COLORS.length];
                  })
                : ["#2a2a2a"],
              borderColor: "#1a1a1a",
              borderWidth: 2,
            },
          ],
        },
        options: (function () {
          var opts = {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: hasData
                ? doughnutLegendWithPercents(uniqueSum)
                : {
                    position: "bottom",
                    labels: { boxWidth: 12, padding: 10, font: { size: 11 } },
                  },
              subtitle: hasData
                ? undefined
                : emptySubtitle("OS share appears after presence pings with platform info."),
            },
          };
          if (hasData) attachCountPercentTooltip(opts, uniqueSum);
          return opts;
        })(),
      },
      userCharts
    );
    renderShareTable(
      "usersOsShare",
      familyRows.map(function (r) {
        return { label: osFamilyLabel(r[0]), count: r[1] };
      })
    );

    wireOsVersionSearch();
    renderOsVersionGroups(totals, uniqueSum);
  }

  function osRowCount(row) {
    var uniques = Number(row && row.uniqueVisitors) || 0;
    var beats = Number(row && row.heartbeats) || 0;
    return uniques > 0 ? uniques : beats;
  }

  function compareOsVersions(a, b) {
    var an = osRowCount(a);
    var bn = osRowCount(b);
    if (bn !== an) return bn - an;
    var av = String(a.osVersion || "");
    var bv = String(b.osVersion || "");
    if (av === "unknown" && bv !== "unknown") return 1;
    if (bv === "unknown" && av !== "unknown") return -1;
    return av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
  }

  function compareOsVersionsBySort(a, b, mode) {
    var sort = String(mode || "newest");
    var av = String((a && a.osVersion) || "");
    var bv = String((b && b.osVersion) || "");
    var au = isUnknownOsVersion(av);
    var bu = isUnknownOsVersion(bv);
    if (sort === "heartbeats") {
      var ah = Number(a && a.heartbeats) || 0;
      var bh = Number(b && b.heartbeats) || 0;
      if (bh !== ah) return bh - ah;
      return compareOsVersions(a, b);
    }
    if (sort === "uniques") {
      var aq = Number(a && a.uniqueVisitors) || 0;
      var bq = Number(b && b.uniqueVisitors) || 0;
      if (bq !== aq) return bq - aq;
      return compareOsVersions(a, b);
    }
    // newest / oldest — unknown versions always last
    if (au && bu) return 0;
    if (au) return 1;
    if (bu) return -1;
    var cmp = String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
    return sort === "oldest" ? cmp : -cmp;
  }

  function linuxGroupMatchesQuery(group, query) {
    var q = String(query || "")
      .trim()
      .toLowerCase();
    if (!q) return true;
    return osFamilyLabel(group && group.os)
      .toLowerCase()
      .indexOf(q) !== -1;
  }

  function renderOsVersionGroups(totals, uniqueSum) {
    var wrap = $("usersOsVersionGroups");
    if (!wrap) return;
    var groups = new Map();
    (totals || []).forEach(function (row) {
      var n = osRowCount(row);
      if (n <= 0) return;
      var key = row.os || "other";
      if (shouldHideOsVersion(key, row.osVersion)) return;
      var group = groups.get(key);
      if (!group) {
        group = {
          os: key,
          rows: [],
          uniqueVisitors: 0,
          heartbeats: 0,
          count: 0,
        };
        groups.set(key, group);
      }
      group.rows.push(row);
      group.uniqueVisitors += Number(row.uniqueVisitors) || 0;
      group.heartbeats += Number(row.heartbeats) || 0;
      group.count += n;
    });
    var ordered = Array.from(groups.values()).sort(function (a, b) {
      return b.count - a.count || String(a.os).localeCompare(String(b.os));
    });
    wrap.classList.remove("is-loading");
    wrap.setAttribute("aria-busy", "false");
    syncOsVersionSelector(ordered);
    if (!ordered.length) {
      wrap.innerHTML = '<p class="muted" style="margin:0">No OS data yet — visit the main list to start collecting.</p>';
      return;
    }
    var query = state.osVersionQuery || "";
    var sortMode = state.osVersionSort || "newest";
    var visible = ordered
      .filter(function (group) {
        return String(group.os) === String(state.osVersionOs);
      })
      .map(function (group) {
        if (String(group.os) === "linux" || String(group.os) === "other") {
          return {
            group: group,
            rows: [],
            matched: [],
            latest: "",
            aggregateOnly: true,
            show: true,
          };
        }
        var rows = group.rows.slice().sort(function (a, b) {
          return compareOsVersionsBySort(a, b, sortMode);
        });
        var matched = rows.filter(function (row) {
          return osVersionMatchesQuery(row, group.os, query);
        });
        return {
          group: group,
          rows: rows,
          matched: matched,
          latest: latestOsVersion(group.os, group.rows),
          aggregateOnly: false,
          show: true,
          noMatches: matched.length === 0,
        };
      });
    wrap.innerHTML = visible
      .map(function (item) {
        var group = item.group;
        var rows = item.matched;
        var latest = item.latest;
        var isLinux = !!item.aggregateOnly;
        var versionWord = group.rows.length === 1 ? "version" : "versions";
        var metaHtml = isLinux
          ? ""
          : "<span>" +
            (query.trim()
              ? formatInt(rows.length) + " of " + formatInt(group.rows.length) + " " + versionWord
              : formatInt(group.rows.length) + " " + versionWord) +
            "</span>" +
            '<span class="num">' +
            formatInt(group.uniqueVisitors) +
            " users</span>" +
            '<span class="num">' +
            formatSharePct(group.count, uniqueSum) +
            "</span>";
        var summaryNote =
          String(group.os) === "linux"
            ? LINUX_VERSION_UNAVAILABLE
            : String(group.os) === "other"
              ? OTHER_VERSION_UNAVAILABLE
              : "";
        var summaryStats = isLinux
          ? '<div class="os-version-summary-stats">' +
            '<div class="os-version-summary-stat"><strong>' +
            formatInt(group.uniqueVisitors) +
            "</strong><span>users</span></div>" +
            '<div class="os-version-summary-stat"><strong>' +
            formatInt(group.heartbeats) +
            "</strong><span>heartbeats</span></div>" +
            '<div class="os-version-summary-stat"><strong>' +
            formatInt(group.uniqueVisitors) +
            "</strong><span>unique</span></div>" +
            '<div class="os-version-summary-stat"><strong>' +
            escapeHtml(formatSharePct(group.count, uniqueSum)) +
            "</strong><span>of total</span></div>" +
            "</div>"
          : "";
        var listHtml = isLinux
          ? '<p class="os-version-summary-note">' + escapeHtml(summaryNote) + "</p>" + summaryStats
          : item.noMatches
            ? '<p class="muted" style="margin:0;padding:0.85rem 0.9rem">No versions match “' +
              escapeHtml(query.trim()) +
              '”.</p>'
          : '<div class="os-version-group-list" tabindex="0">' +
            '<table><thead><tr><th>Version</th><th class="num">Uniques</th><th class="num">Heartbeats</th><th class="num">Share</th></tr></thead><tbody>' +
            rows
              .map(function (row) {
                var n = osRowCount(row);
                return (
                  "<tr><td>" +
                  escapeHtml(osVersionLabel(row.osVersion)) +
                  '</td><td class="num">' +
                  formatInt(row.uniqueVisitors) +
                  '</td><td class="num">' +
                  formatInt(row.heartbeats) +
                  '</td><td class="num">' +
                  formatSharePct(n, uniqueSum) +
                  "</td></tr>"
                );
              })
              .join("") +
            "</tbody></table></div>";
        return (
          '<section class="os-version-group">' +
          '<div class="os-version-group-head">' +
          '<span class="os-version-group-title">' +
          '<img class="os-version-group-icon" src="' +
          escapeHtml(osIconSrc(group.os)) +
          '" width="22" height="22" alt="" aria-hidden="true" />' +
          '<span class="os-version-group-copy">' +
          '<span class="os-version-group-name">' +
          escapeHtml(osFamilyLabel(group.os)) +
          "</span>" +
          (!isLinux && latest
            ? '<span class="os-version-group-latest">Latest ' + escapeHtml(latest) + "</span>"
            : "") +
          "</span></span>" +
          '<span class="os-version-group-meta">' +
          metaHtml +
          "</span></div>" +
          listHtml +
          "</section>"
        );
      })
      .join("");
  }

  var BROWSER_LABELS = {
    chrome: "Chrome",
    edge: "Edge",
    safari: "Safari",
    firefox: "Firefox",
    opera: "Opera",
    brave: "Brave",
    samsung: "Samsung Internet",
    other: "Other",
  };

  function browserFamilyLabel(name) {
    return BROWSER_LABELS[String(name || "")] || "Other";
  }

  function renderBrowserStats() {
    var hw = state.presenceHardware || { browser: [] };
    var rows = hardwareRows(hw.browser).slice().sort(function (a, b) {
      return hardwareCount(b) - hardwareCount(a) || String(a.value).localeCompare(String(b.value));
    });
    var total = rows.reduce(function (s, row) {
      return s + hardwareCount(row);
    }, 0);
    var hasData = rows.length > 0 && total > 0;
    makeChart(
      $("usersBrowserChart"),
      {
        type: "doughnut",
        data: {
          labels: hasData
            ? rows.map(function (row) {
                return browserFamilyLabel(row.value);
              })
            : ["No data"],
          datasets: [
            {
              data: hasData
                ? rows.map(function (row) {
                    return hardwareCount(row);
                  })
                : [1],
              backgroundColor: hasData
                ? rows.map(function (_, i) {
                    return CHART_COLORS[i % CHART_COLORS.length];
                  })
                : ["#2a2a2a"],
              borderColor: "#1a1a1a",
              borderWidth: 2,
            },
          ],
        },
        options: (function () {
          var opts = {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: hasData
                ? doughnutLegendWithPercents(total)
                : {
                    position: "bottom",
                    labels: { boxWidth: 12, padding: 10, font: { size: 11 } },
                  },
              subtitle: hasData
                ? undefined
                : emptySubtitle("Browser share appears after presence pings with platform info."),
            },
          };
          if (hasData) attachCountPercentTooltip(opts, total);
          return opts;
        })(),
      },
      userCharts
    );
    renderShareTable(
      "usersBrowserShare",
      rows.map(function (row) {
        return { label: browserFamilyLabel(row.value), count: hardwareCount(row) };
      })
    );
  }

  var RAM_LABELS = {
    under_1gb: "Under 1 GB",
    "1gb": "1 GB",
    "2gb": "2 GB",
    "4gb": "4 GB",
    "8gb": "8 GB",
    "16gb": "16 GB",
    "32gb+": "32 GB+",
    unknown: "Not reported",
  };
  var ARCH_LABELS = {
    x64: "x64",
    x86: "x86",
    arm64: "ARM64",
    arm: "ARM",
    unknown: "Not reported",
  };

  function foldRamValue(value) {
    var v = String(value || "").toLowerCase();
    if (v === "8gb+") return "8gb";
    if (v === "32gb") return "32gb+";
    return v || "unknown";
  }

  function ramSortKey(value) {
    var v = String(value || "");
    if (v === "under_1gb") return 0;
    if (v === "32gb+") return 32.5;
    if (v === "unknown") return 1000;
    var m = /^(\d+)gb$/.exec(v);
    if (m) return parseInt(m[1], 10);
    return 999;
  }

  function mergeRamRows(rows) {
    var map = new Map();
    (rows || []).forEach(function (row) {
      var value = foldRamValue(row.value);
      var prev = map.get(value);
      if (!prev) {
        prev = { value: value, uniqueVisitors: 0, heartbeats: 0 };
        map.set(value, prev);
      }
      prev.uniqueVisitors += Number(row.uniqueVisitors) || 0;
      prev.heartbeats += Number(row.heartbeats) || 0;
    });
    return Array.from(map.values()).sort(function (a, b) {
      return ramSortKey(a.value) - ramSortKey(b.value) || hardwareCount(b) - hardwareCount(a);
    });
  }

  function ramLabel(value) {
    var v = String(value || "");
    if (RAM_LABELS[v]) return RAM_LABELS[v];
    var m = /^(\d+)gb$/.exec(v);
    if (m) return m[1] + " GB";
    return v;
  }

  function coresLabel(value) {
    if (value === "unknown") return "Not reported";
    return value === "1" ? "1 core" : value + " cores";
  }

  function coresChartLabel(value) {
    if (value === "unknown") return "Not reported";
    return String(value);
  }

  function coresSortKey(value) {
    var v = String(value || "");
    if (v === "unknown") return 1000;
    var n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 999;
  }

  function sortCoreRows(rows) {
    return rows.slice().sort(function (a, b) {
      return coresSortKey(a.value) - coresSortKey(b.value);
    });
  }

  function hardwareCount(row) {
    var uniques = Number(row && row.uniqueVisitors) || 0;
    var beats = Number(row && row.heartbeats) || 0;
    return uniques > 0 ? uniques : beats;
  }

  function hardwareRows(list) {
    return (list || []).filter(function (row) {
      return hardwareCount(row) > 0;
    });
  }

  async function loadPresenceHardware() {
    if (state.presenceHardware) return state.presenceHardware;
    var empty = { ram: [], cores: [], arch: [], browser: [] };
    try {
      var res = await fetch(statsApiUrl("/api/presence-stats/hardware?days=" + PRESENCE_DAILY_LOOKBACK), {
        mode: "cors",
      });
      if (!res.ok) {
        state.presenceHardware = empty;
        return state.presenceHardware;
      }
      var payload = await res.json();
      noteStatsFallback(payload);
      var mapKind = function (rows) {
        return (Array.isArray(rows) ? rows : []).map(function (row) {
          return {
            value: row && row.value ? String(row.value) : "unknown",
            uniqueVisitors: Number(row && row.uniqueVisitors) || 0,
            heartbeats: Number(row && row.heartbeats) || 0,
          };
        });
      };
      state.presenceHardware = {
        ram: mapKind(payload && payload.ram),
        cores: mapKind(payload && payload.cores),
        arch: mapKind(payload && payload.arch),
        browser: mapKind(payload && payload.browser),
      };
    } catch (_) {
      state.presenceHardware = empty;
    }
    return state.presenceHardware;
  }

  function renderHardwareBar(canvasId, tableId, rows, labelFn, emptyText, colorIndex, chartLabelFn) {
    var hasData = rows.length > 0;
    var total = rows.reduce(function (s, row) {
      return s + hardwareCount(row);
    }, 0);
    var axisLabelFn = chartLabelFn || labelFn;
    var options = {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        subtitle: hasData ? undefined : emptySubtitle(emptyText),
      },
      scales: {
        x: {
          ticks: {
            maxRotation: 0,
            minRotation: 0,
            autoSkip: false,
            font: { size: rows.length > 12 ? 11 : 12 },
          },
        },
        y: { beginAtZero: true, ticks: { precision: 0 } },
      },
    };
    if (hasData) attachCountPercentTooltip(options, total);
    makeChart(
      $(canvasId),
      {
        type: "bar",
        data: {
          labels: hasData ? rows.map(axisLabelFn) : ["No data"],
          datasets: [
            {
              label: "Visitors",
              data: hasData
                ? rows.map(function (row) {
                    return hardwareCount(row);
                  })
                : [0],
              backgroundColor: CHART_COLORS[colorIndex % CHART_COLORS.length],
              borderRadius: 4,
              categoryPercentage: 0.72,
              barPercentage: 0.86,
            },
          ],
        },
        options: options,
      },
      userCharts
    );
    renderShareTable(
      tableId,
      rows.map(function (row) {
        return { label: labelFn(row), count: hardwareCount(row) };
      })
    );
  }

  function renderHardwareStats() {
    var hw = state.presenceHardware || { ram: [], cores: [], arch: [] };
    renderHardwareBar(
      "usersRamChart",
      "usersRamShare",
      hardwareRows(mergeRamRows(hw.ram)),
      function (row) {
        return ramLabel(row.value);
      },
      "RAM buckets appear after Chrome/Edge presence pings.",
      2
    );
    renderHardwareBar(
      "usersCoresChart",
      "usersCoresShare",
      sortCoreRows(hardwareRows(hw.cores)),
      function (row) {
        return coresLabel(row.value);
      },
      "CPU core counts appear after presence pings.",
      3,
      function (row) {
        return coresChartLabel(row.value);
      }
    );
    renderHardwareBar(
      "usersArchChart",
      "usersArchShare",
      hardwareRows(hw.arch),
      function (row) {
        return ARCH_LABELS[row.value] || row.value;
      },
      "CPU architecture appears after presence pings.",
      5
    );
  }

  function renderUserStatsCharts() {
    destroyChartList(userCharts);
    renderUsersOverTimeChart();

    var hours = averageHourActivity(state.presenceDaily || [], 30);
    setText("statUsersPeakHour", hours.peakHour);
    var hoursHave = hours.values.some(function (v) {
      return v > 0;
    });
    makeChart(
      $("usersActiveHoursChart"),
      {
        type: "bar",
        data: {
          labels: hours.labels,
          datasets: [
            {
              label: "Avg activity",
              data: hours.values,
              backgroundColor: CHART_COLORS[1],
              borderRadius: 4,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            subtitle: hoursHave ? undefined : emptySubtitle("Hourly activity appears after presence pings accumulate."),
          },
          scales: {
            x: { ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 12 } },
            y: { beginAtZero: true },
          },
        },
      },
      userCharts
    );

    var monthly = state.presenceMonthly || [];
    var mLabels = monthly.map(function (m) {
      return formatMonthId(m.month);
    });
    var mValues = monthly.map(function (m) {
      return m.uniqueVisitors;
    });
    var mHave = mValues.some(function (v) {
      return v > 0;
    });
    makeChart(
      $("usersMonthlyChart"),
      {
        type: "bar",
        data: {
          labels: mLabels.length ? mLabels : ["No data"],
          datasets: [
            {
              label: "Monthly unique visitors",
              data: mValues.length ? mValues : [0],
              backgroundColor: CHART_COLORS[4],
              borderRadius: 4,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            subtitle: mHave ? undefined : emptySubtitle("Monthly uniques fill in as visitors return across days."),
          },
          scales: {
            y: { beginAtZero: true, ticks: { precision: 0 } },
          },
        },
      },
      userCharts
    );

    renderOsStats();
    renderBrowserStats();
    renderHardwareStats();
  }

  function updateUsersKpis() {
    var daily = state.presenceDaily || [];
    var clock = dtApi();
    var todayId = "";
    try {
      if (clock && typeof clock.localDateId === "function") todayId = clock.localDateId();
    } catch (_) {}
    var today =
      (todayId &&
        daily.find(function (d) {
          return d.date === todayId;
        })) ||
      (daily.length ? daily[daily.length - 1] : null);
    setText("statUsersToday", today ? formatInt(today.uniqueVisitors) : "—");
    var last7 = daily.slice(-7);
    var sum7 = last7.reduce(function (s, d) {
      return s + d.uniqueVisitors;
    }, 0);
    var avg7 = last7.length ? Math.round((sum7 / last7.length) * 10) / 10 : 0;
    setText("statUsers7d", last7.some(function (d) { return d.uniqueVisitors > 0; }) ? formatInt(avg7) : "—");
    var monthly = state.presenceMonthly || [];
    var monthId = "";
    try {
      if (clock && typeof clock.localMonthId === "function") monthId = clock.localMonthId();
    } catch (_) {}
    var thisMonth =
      (monthId &&
        monthly.find(function (m) {
          return m.month === monthId;
        })) ||
      (monthly.length ? monthly[monthly.length - 1] : null);
    setText("statUsersMonth", thisMonth && thisMonth.uniqueVisitors ? formatInt(thisMonth.uniqueVisitors) : "—");
  }

  function wireUsersRangeToggle() {
    var root = $("usersRangeToggle");
    if (!root || root.getAttribute("data-wired") === "1") return;
    root.setAttribute("data-wired", "1");
    root.querySelectorAll("[data-users-span]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var span = btn.getAttribute("data-users-span") || "7d";
        state.usersSpan = span;
        root.querySelectorAll("[data-users-span]").forEach(function (b) {
          b.classList.toggle("is-active", b.getAttribute("data-users-span") === span);
        });
        renderUserStatsCharts();
        resizeVisibleCharts();
      });
    });
  }

  async function loadAndRenderUserStats(db) {
    wireUsersRangeToggle();
    try {
      var viaWorker = await fetchPresenceStatsViaWorker();
      if (viaWorker) {
        state.presenceDaily = viaWorker.daily;
        state.presenceMonthly = viaWorker.monthly;
        state.presenceYearly = viaWorker.yearly;
        await Promise.all([loadPresenceOs(), loadPresenceHardware()]);
        updateUsersKpis();
        renderUserStatsCharts();
        return;
      }
    } catch (err) {
      console.warn("[stats] presence worker load failed", err);
    }
    try {
      await Promise.all([
        loadPresenceDaily(db),
        loadPresenceMonthly(db),
        loadPresenceYearly(db),
        loadPresenceOs(),
        loadPresenceHardware(),
      ]);
      updateUsersKpis();
      renderUserStatsCharts();
    } catch (err) {
      console.warn("[stats] presence load failed", err);
      setText("statUsersToday", "—");
      setText("statUsers7d", "—");
      setText("statUsersMonth", "—");
      setText("statUsersPeakHour", "—");
      renderUserStatsCharts();
    }
  }

  function panelFromHash() {
    var raw = String(window.location.hash || "")
      .replace(/^#/, "")
      .toLowerCase();
    if (raw === "filters" || raw === "filter" || raw === "filter-data") return "filters";
    if (raw === "contributions" || raw === "contribution" || raw === "contributors") return "contributions";
    if (raw === "users" || raw === "user" || raw === "activity") return "users";
    if (raw === "games" || raw === "game" || raw === "gdb" || raw === "game-databases") return "games";
    if (raw === "providers" || raw === "domains" || raw === "providers-domains") return "providers";
    return "providers";
  }

  function resizeVisibleCharts() {
    requestAnimationFrame(function () {
      [charts, detailCharts, filterDetailCharts, userCharts].forEach(function (list) {
        list.forEach(function (c) {
          try {
            if (c && typeof c.resize === "function") c.resize();
          } catch (_) {}
        });
      });
    });
  }

  function showPanel(name, opts) {
    opts = opts || {};
    var id = PANEL_META[name] ? name : "providers";
    state.panel = id;
    document.querySelectorAll(".panel[data-panel]").forEach(function (panel) {
      panel.hidden = panel.getAttribute("data-panel") !== id;
    });
    document.querySelectorAll("[data-stats-panel]").forEach(function (btn) {
      if (btn.getAttribute("data-stats-panel") === id) btn.classList.add("is-active");
      else btn.classList.remove("is-active");
    });
    var meta = PANEL_META[id];
    setText("pageTitle", meta.title);
    setText("pageSub", meta.sub);
    if (!opts.skipHash) {
      var nextHash = "#" + id;
      if (window.location.hash !== nextHash) {
        try {
          history.replaceState(null, "", nextHash);
        } catch (_) {
          window.location.hash = id;
        }
      }
    }
    resizeVisibleCharts();
    if (id === "games" && window.ProxyListGamesStats && typeof window.ProxyListGamesStats.ensureLoaded === "function") {
      void window.ProxyListGamesStats.ensureLoaded();
    }
  }

  function wireSidebarToggle() {
    var btn = $("sidebarToggleBtn");
    var label = $("sidebarToggleLabel");
    if (!btn) return;
    function sync() {
      var collapsed = document.documentElement.classList.contains("sidebar-collapsed");
      btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      if (label) label.textContent = collapsed ? "Show" : "Hide";
      btn.setAttribute("aria-label", collapsed ? "Show sidebar" : "Hide sidebar");
    }
    sync();
    if (btn.dataset.wired === "1") return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", function () {
      var next = !document.documentElement.classList.contains("sidebar-collapsed");
      document.documentElement.classList.toggle("sidebar-collapsed", next);
      try {
        localStorage.setItem("proxyList_sidebar_collapsed_v1", next ? "1" : "0");
      } catch (_) {}
      sync();
      resizeVisibleCharts();
    });
  }

  function wireStatsNav() {
    document.querySelectorAll("[data-stats-panel]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        showPanel(btn.getAttribute("data-stats-panel") || "providers");
      });
    });
    window.addEventListener("hashchange", function () {
      showPanel(panelFromHash(), { skipHash: true });
    });
  }

  function rerenderDateTimeDependent() {
    applyDateTimeCopy();
    try {
      if (state.clickMonthly || state.clickYearly) renderOpenArchiveCharts();
    } catch (_) {}
    try {
      if (state.presenceDaily || state.presenceMonthly) {
        updateUsersKpis();
        renderUserStatsCharts();
      }
    } catch (_) {}
    try {
      if (state.selectedProvider) {
        var provider = state.providers.find(function (p) {
          return p.name === state.selectedProvider;
        });
        if (provider) {
          state.providerLinksSeries = linksOverTimeSeries(provider.links);
          setText(
            "detailFirstFound",
            state.providerLinksSeries.earliest ? formatShortDate(state.providerLinksSeries.earliest) : "—"
          );
          renderProviderLinksChart(state.providerLinksSeries);
        }
      }
    } catch (_) {}
    try {
      if (state.providerOpensSeries) renderProviderOpensChart(state.providerOpensSeries);
    } catch (_) {}
    try {
      if (window.ProxyListGamesStats && typeof window.ProxyListGamesStats.render === "function") {
        window.ProxyListGamesStats.render();
      }
    } catch (_) {}
    try {
      fillFilterStatsHint(state.filterStats);
    } catch (_) {}
  }

  function wireDateTimeSettings() {
    applyDateTimeCopy();
    var clock = dtApi();
    if (clock && typeof clock.onChange === "function" && !window.__proxyListStatsDtWired) {
      window.__proxyListStatsDtWired = true;
      clock.onChange(rerenderDateTimeDependent);
    }
  }

  async function main() {
    chartDefaults();
    wireDateTimeSettings();
    destroyChartList(charts);
    destroyChartList(detailCharts);
    wireProviderUi();
    wireStatsNav();
    wireSidebarToggle();
    if (!window.location.hash) {
      try {
        history.replaceState(null, "", "#providers");
      } catch (_) {}
    }
    showPanel(panelFromHash(), { skipHash: true });

    if (typeof Chart === "undefined") {
      setNotice("Chart.js did not load — graphs are unavailable in this browser or proxy.", "err");
      document.querySelectorAll(".chart-wrap.is-loading").forEach(function (wrap) {
        wrap.classList.remove("is-loading");
      });
    }

    var data;
    try {
      var json = await ProxyListData.fetchListPayload({ fetchInit: { cache: "no-cache" }, timeoutMs: 20000 });
      var normalized = ProxyListData.normalizePayload(json);
      var links = await resolveExpandedLinksAsync(json, normalized);
      data = {
        meta: normalized.meta || (json && json.meta) || {},
        links: links,
      };
    } catch (err) {
      setNotice((err && err.message) || "Failed to load list data.", "err");
      return;
    }

    var links = Array.isArray(data.links) ? data.links : [];
    state.links = links;
    state.providers = buildProviderIndex(links);
    var meta = data.meta || {};
    setText("statSorted", formatInt(links.length));
    setText(
      "statUnsorted",
      formatInt(meta.unsorted_total != null ? meta.unsorted_total : "—")
    );

    var providerCount = renderProviderCharts(links);
    setText("statProviders", formatInt(providerCount));
    renderDomainStats(links);

    state.urlToProvider = new Map();
    links.forEach(function (row) {
      var norm = normalizeUrlKey(row.link);
      if (!norm) return;
      state.urlToProvider.set(norm, String(row.provider || "").trim() || "Unknown");
    });

    try {
      renderContributors(await fetchDocsAsset("contributor_link_totals.json"));
    } catch (_) {}

    try {
      renderFilterStats(await fetchDocsAsset("filter_stats.json"));
    } catch (err) {
      console.warn("[stats] filter_stats load failed", err);
      setText("statFilters", "—");
      setText("statFilterChecked", "—");
      var filterBody = $("filterTableBody");
      if (filterBody) {
        filterBody.innerHTML =
          '<tr><td class="muted" colspan="5">filter_stats.json missing. Run scripts/build_filter_stats.py.</td></tr>';
      }
    }

    await ensureFirebaseSdk();
    state.db = initFirebase();
    var clicks = [];
    if (!state.db) {
      setNotice(
        "Firebase client is unavailable here (common under Scramjet/UV). Open activity and user charts load via the Worker API when possible; provider and filter stats still work.",
        "warn"
      );
      setText("statOpens", "—");
      try {
        clicks = await fetchTopClicksLive(null, 25);
        if (clicks.length) {
          setText(
            "statOpens",
            formatInt(
              clicks.reduce(function (sum, r) {
                return sum + r.count;
              }, 0)
            )
          );
          if (clicks.stale) state.topOpensStale = true;
        }
      } catch (_) {}
      renderOpenCharts(clicks, state.urlToProvider);
      void loadAndRenderOpenArchives(null);
      void loadAndRenderUserStats(null);
      return;
    }

    try {
      await ensureAuth(state.db);
      clicks = await fetchTopClicks(state.db, 25);
      var totalOpens = clicks.reduce(function (sum, r) {
        return sum + r.count;
      }, 0);
      setText("statOpens", formatInt(totalOpens));
      if (!clicks.length) {
        setNotice(
          "Link-open data is temporarily unavailable (the Firebase daily read quota may be used up). Try again later.",
          "warn"
        );
      } else if (state.topOpensStale) {
        setNotice(
          "Showing the last saved link-open data. Live counts are temporarily unavailable (Firebase daily read quota).",
          "warn"
        );
      } else {
        setNotice("");
      }
      renderOpenCharts(clicks, state.urlToProvider);
    } catch (err) {
      console.warn("[stats] link_clicks load failed", err);
      setText("statOpens", "—");
      setNotice("Could not load open activity from Firestore. Provider stats still work.", "warn");
      renderOpenCharts([], state.urlToProvider);
    }

    void loadAndRenderOpenArchives(state.db);
    void loadAndRenderUserStats(state.db);

    // Keep User Statistics aggregates fresh while this page is open.
    (function startStatsPresencePings() {
      if (typeof window.ProxyListPresence === "undefined") return;
      function tick(force) {
        var user = null;
        try {
          user = typeof firebase !== "undefined" && firebase.auth ? firebase.auth().currentUser : null;
        } catch (_) {}
        var anonymous = true;
        var uid = "";
        var displayName = "";
        if (user) {
          uid = user.uid || "";
          try {
            anonymous = !!(user.isAnonymous || (user.providerData || []).length === 0);
          } catch (_) {
            anonymous = !!user.isAnonymous;
          }
          if (!anonymous) {
            try {
              displayName = String((user.displayName || user.email || "").split("@")[0] || "").slice(0, 32);
            } catch (_) {}
          }
        }
        void window.ProxyListPresence.ping({
          uid: uid,
          anonymous: anonymous,
          displayName: displayName,
          force: !!force,
        });
      }
      tick(true);
      setInterval(function () {
        tick(false);
      }, 60 * 1000);
    })();

    try {
      var params = new URLSearchParams(window.location.search);
      var qProv = params.get("provider");
      if (qProv) {
        showPanel("providers");
        void selectProvider(qProv);
      }
    } catch (_) {}

    resizeVisibleCharts();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      void main();
    });
  } else {
    void main();
  }
})();
