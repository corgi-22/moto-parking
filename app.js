/* ==========================================================================
 * 集中設定區（CONFIG）
 * 部署前請確認以下網址與欄位代碼皆已正確填寫。
 * ========================================================================== */
const CONFIG = {
  // 【設定 1】Google 試算表 CSV 網址（已切換為 output=csv）
  SHEET_CSV_URL: "https://docs.google.com/spreadsheets/d/e/2PACX-1vQp9nbvSR8cytEtR6j4QvC4YhyBnClQWEwGWfS2WXk7MOMstnWDVmthIVt8S2NkwLHZ1muqlRMXEA_0/pub?output=csv",

  // 【設定 2】Google 表單基礎網址（請保留 ?embedded=true）
  FORM_BASE_URL: "https://docs.google.com/forms/d/e/1FAIpQLScl3x3saXfsbyCuf9zCxRFDuvu3QVYMTyc3_Gp2BJ32M2ZYTA/viewform?embedded=true",

  // 【設定 3】Google 表單預填欄位代碼
  LAT_LNG_ENTRY_ID: "entry.954339626",    // 車位位置（經緯度）
  SPOT_TYPE_ENTRY_ID: "entry.433161746",  // 停車點性質（合法停車格 / 白線 / 紅線但少抓 / 無標線）
  NAME_ENTRY_ID: "",                      // 選填：若未來新增「停車點名稱」題目，再補填其 entry.xxxxxxxx

  // 【設定 4】預設地圖中心點與距離計算基準（政治大學周邊）
  DEFAULT_CENTER: {
    lat: 24.9876,
    lng: 121.5760,
    zoom: 15,
    locatedZoom: 16
  },

  // 【設定 5】重複回報半徑合併門檻（公尺）
  // 0 = 有名稱時依名稱合併；無名稱時依座標合併（小數點後 5 位約 1 公尺）
  DEDUP_RADIUS_METERS: 0,

  // 【設定 6】遠端回報防呆提醒門檻（公尺）
  FAR_REPORT_THRESHOLD_METERS: 300,

  // 【設定 7】瀏覽器 GPS 定位逾時（毫秒）
  GEOLOCATION_TIMEOUT_MS: 10000,

  // 【設定 8】Google 試算表欄位標題對照（對應第 1 列標題）
  COLUMNS: {
    timestamp: "時間戳記",
    name: "停車點名稱", // 選填：若試算表無此欄，自動以「停車點性質」與座標呈現
    coord: "車位位置（ 格式要求 緯度, 經度，例如 24.9876, 121.5760  ）",
    spotType: "停車點性質",
    status: "目前狀態", // 選填：在 Google 表單新增此單選題後即可自動顯示綠/黃/紅狀態
    note: "備註"        // 選填
  }
};

/* ==========================================================================
 * 應用程式狀態（雙模式與雙座標嚴格分離）
 * ========================================================================== */
const state = {
  appMode: "browse",         // 'browse' | 'report'
  reportType: null,          // 'new' | 'update' | null
  currentFilter: "all",      // 'all' | 'available' | 'limited'
  userCoords: null,          // { lat, lng } | null（僅由定位流程更新）
  selectedCoords: null,      // { lat, lng } | null（僅由回報選點流程更新，禁止與 userCoords 共用參照）
  activeUpdateSpot: null,    // ParkingSpot | null（更新既有車況時暫存）
  allSpots: [],              // 標準化與去重複後的停車點清單
  loadState: "loading",      // 'loading' | 'loaded' | 'error'
  loadErrorMessage: "",
  notice: null,              // { text, tone: 'warn' | 'info' | 'error' } | null
  isSheetExpanded: false,
  hasCenteredOnUser: false
};

/* 地圖與 DOM 參照 */
let map = null;
let spotMarkersLayer = null;
let userMarker = null;
let tempMarker = null;
const dom = {};

/* ==========================================================================
 * 純工具函式（XSS 跳脫、座標/時間解析、狀態正規化、距離與新鮮度）
 * ========================================================================== */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toHalfWidth(value) {
  return String(value ?? "")
    .replace(/\u3000/g, " ")
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
}

function normalizeNameKey(name) {
  return toHalfWidth(name)
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function formatCoord(lat, lng) {
  return `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
}

function copyCoords(coords) {
  if (!coords) return null;
  return { lat: coords.lat, lng: coords.lng };
}

function getDistance(lat1, lng1, lat2, lng2) {
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function getDistanceReference() {
  if (state.userCoords) {
    return copyCoords(state.userCoords);
  }
  return {
    lat: CONFIG.DEFAULT_CENTER.lat,
    lng: CONFIG.DEFAULT_CENTER.lng
  };
}

function parseCoord(raw) {
  if (raw === null || raw === undefined) return null;
  const normalized = toHalfWidth(raw).replace(/，/g, ",").trim();
  if (!normalized) return null;

  const parts = normalized.split(",").map(part => part.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  const lat = Number(parts[0]);
  const lng = Number(parts[1]);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;

  return { lat, lng };
}

function buildValidatedLocalDate(year, month, day, hour, minute, second) {
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second
  ) {
    return null;
  }
  return date;
}

function parseTimestamp(raw) {
  if (raw === null || raw === undefined) return null;
  const text = toHalfWidth(raw).trim().replace(/\s+/g, " ");
  if (!text) return null;

  // 1. 台灣版中文 12 小時制：YYYY/M/D 上午/下午 h:mm(:ss)
  const zhMatch = text.match(
    /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\s+(上午|下午)\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/
  );
  if (zhMatch) {
    const year = Number(zhMatch[1]);
    const month = Number(zhMatch[2]);
    const day = Number(zhMatch[3]);
    const meridiem = zhMatch[4];
    let hour = Number(zhMatch[5]);
    const minute = Number(zhMatch[6]);
    const second = Number(zhMatch[7] || 0);

    if (hour < 1 || hour > 12) return null;
    if (meridiem === "下午" && hour < 12) {
      hour += 12;
    } else if (meridiem === "上午" && hour === 12) {
      hour = 0;
    }

    return buildValidatedLocalDate(year, month, day, hour, minute, second);
  }

  // 2. 標準 24 小時制：YYYY/M/D H:mm(:ss) 或 YYYY-M-D H:mm(:ss)
  const stdMatch = text.match(
    /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/
  );
  if (stdMatch) {
    const year = Number(stdMatch[1]);
    const month = Number(stdMatch[2]);
    const day = Number(stdMatch[3]);
    const hour = Number(stdMatch[4]);
    const minute = Number(stdMatch[5]);
    const second = Number(stdMatch[6] || 0);

    return buildValidatedLocalDate(year, month, day, hour, minute, second);
  }

  // 3. ISO 8601 或其他瀏覽器可識別格式
  const fallback = new Date(text);
  if (!Number.isNaN(fallback.getTime())) {
    return fallback;
  }

  return null;
}

function normalizeStatus(raw) {
  const text = toHalfWidth(raw).trim();
  // 嚴格比對順序：必須先判斷「快滿」，再判斷「滿」，避免「🟡 快滿了」誤判為已滿
  if (/快滿|少量|不多/.test(text)) {
    return { statusKey: "limited", statusLabel: "快滿了" };
  }
  if (/有位|空位|充足/.test(text)) {
    return { statusKey: "available", statusLabel: "有位子" };
  }
  if (/已滿|沒位|滿/.test(text)) {
    return { statusKey: "full", statusLabel: "已滿" };
  }
  return { statusKey: "unknown", statusLabel: "未知" };
}

function getFreshness(updatedAt, nowMs = Date.now()) {
  if (!updatedAt) return "unknown";
  const diffMs = Math.max(0, nowMs - updatedAt.getTime());
  const oneHourMs = 60 * 60 * 1000;
  const oneDayMs = 24 * oneHourMs;

  if (diffMs <= oneHourMs) return "fresh";
  if (diffMs <= oneDayMs) return "aging";
  return "stale";
}

function formatDateYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}/${m}/${d}`;
}

function formatUpdatedText(updatedAt, freshness, nowMs = Date.now()) {
  if (!updatedAt || freshness === "unknown") {
    return "時間未知";
  }

  const diffMs = Math.max(0, nowMs - updatedAt.getTime());
  const diffMin = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  let relative = "";
  if (diffMin < 1) {
    relative = "剛剛更新";
  } else if (diffMin < 60) {
    relative = `${diffMin} 分鐘前更新`;
  } else if (diffHours < 24) {
    relative = `${diffHours} 小時前更新`;
  } else if (diffDays <= 7) {
    relative = `${diffDays} 天前更新`;
  } else {
    relative = `${formatDateYmd(updatedAt)} 更新`;
  }

  if (freshness === "aging") {
    return `${relative}・稍早回報`;
  }
  if (freshness === "stale") {
    return `${relative}・超過 1 天未更新（僅供參考位置）`;
  }
  return relative;
}

function getVisualStatusClass(spot) {
  if (spot.freshness === "stale" || spot.freshness === "unknown") {
    return "is-stale";
  }
  switch (spot.statusKey) {
    case "available":
      return "is-available";
    case "limited":
      return "is-limited";
    case "full":
      return "is-full";
    default:
      return "is-unknown";
  }
}

function getBadgeLabel(spot) {
  if (spot.freshness === "stale") {
    return `${spot.statusLabel}（過期）`;
  }
  if (spot.freshness === "unknown") {
    return spot.statusLabel;
  }
  return spot.statusLabel;
}

function buildGoogleMapUrl(lat, lng) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
}

function buildFormUrl({ lat, lng, name = "", spotType = "" }) {
  const params = new URLSearchParams();
  params.set("usp", "pp_url");

  const coordStr = formatCoord(lat, lng);
  if (CONFIG.LAT_LNG_ENTRY_ID) {
    params.set(CONFIG.LAT_LNG_ENTRY_ID, coordStr);
  }
  if (spotType && CONFIG.SPOT_TYPE_ENTRY_ID) {
    params.set(CONFIG.SPOT_TYPE_ENTRY_ID, spotType);
  }
  // NAME_ENTRY_ID 留空時自動省略，不影響經緯度與停車點性質預填
  if (name && CONFIG.NAME_ENTRY_ID) {
    params.set(CONFIG.NAME_ENTRY_ID, name);
  }

  const sep = CONFIG.FORM_BASE_URL.includes("?") ? "&" : "?";
  return `${CONFIG.FORM_BASE_URL}${sep}${params.toString()}`;
}

/* ==========================================================================
 * CSV 解析與去重複合併
 * ========================================================================== */
function normalizeHeaderKey(key) {
  return toHalfWidth(String(key ?? ""))
    .trim()
    .replace(/\s+/g, " ");
}

function getColumnValue(row, normalizedMap, configuredKey) {
  if (!configuredKey) return "";
  if (Object.prototype.hasOwnProperty.call(row, configuredKey)) {
    return row[configuredKey];
  }
  const normalizedTarget = normalizeHeaderKey(configuredKey);
  const actualKey = normalizedMap.get(normalizedTarget);
  return actualKey !== undefined ? row[actualKey] : "";
}

function trimRowKeys(rawRow) {
  const cleaned = Object.create(null);
  Object.keys(rawRow || {}).forEach(key => {
    cleaned[key.trim()] = rawRow[key];
  });
  return cleaned;
}

function resolveCoordHeader(fields) {
  const normalizedTarget = normalizeHeaderKey(CONFIG.COLUMNS.coord);
  return fields.find(field => normalizeHeaderKey(field) === normalizedTarget) || null;
}

function processCsvRows(rawRows) {
  const validRows = [];
  const cols = CONFIG.COLUMNS;

  rawRows.forEach((rawRow, rowIndex) => {
    const row = trimRowKeys(rawRow);
    const normalizedMap = new Map();
    Object.keys(row).forEach(key => {
      normalizedMap.set(normalizeHeaderKey(key), key);
    });

    const explicitName = String(getColumnValue(row, normalizedMap, cols.name) ?? "").trim();
    const spotType = String(getColumnValue(row, normalizedMap, cols.spotType) ?? "").trim();
    const coordRaw = getColumnValue(row, normalizedMap, cols.coord);
    const parsedCoord = parseCoord(coordRaw);

    // 若整列皆為空白（例如表單測試後留下的空列），靜默略過不洗版警告
    const hasAnyValue = Object.values(row).some(val => String(val ?? "").trim() !== "");
    if (!hasAnyValue) {
      return;
    }

    if (!parsedCoord) {
      console.warn(
        `[CSV] 略過第 ${rowIndex + 2} 列（「${explicitName || spotType || "未命名"}」）：無法解析「${cols.coord}」`,
        coordRaw
      );
      return;
    }

    const displayName =
      explicitName || spotType || `機車停車點（${parsedCoord.lat.toFixed(4)}, ${parsedCoord.lng.toFixed(4)}）`;
    const idKey = explicitName
      ? `name:${normalizeNameKey(explicitName)}`
      : `coord:${parsedCoord.lat.toFixed(5)},${parsedCoord.lng.toFixed(5)}`;

    const rawStatus = String(getColumnValue(row, normalizedMap, cols.status) ?? "").trim();
    const { statusKey, statusLabel } = normalizeStatus(rawStatus);
    const updatedAt = parseTimestamp(getColumnValue(row, normalizedMap, cols.timestamp));
    const note = String(getColumnValue(row, normalizedMap, cols.note) ?? "").trim();

    validRows.push({
      rowIndex,
      idKey,
      hasExplicitName: Boolean(explicitName),
      name: displayName,
      explicitName,
      spotType,
      lat: parsedCoord.lat,
      lng: parsedCoord.lng,
      statusKey,
      statusLabel,
      rawStatus,
      note,
      updatedAt,
      updatedAtMs: updatedAt ? updatedAt.getTime() : 0
    });
  });

  // 群組化（預設：有名稱依名稱合併，無名稱依座標合併；若 DEDUP_RADIUS_METERS > 0 則支援距離合併）
  const groups = [];
  const groupByKey = new Map();

  validRows.forEach(entry => {
    let targetGroup = groupByKey.get(entry.idKey);

    if (!targetGroup && CONFIG.DEDUP_RADIUS_METERS > 0) {
      targetGroup = groups.find(group => {
        const last = group[group.length - 1];
        return getDistance(last.lat, last.lng, entry.lat, entry.lng) < CONFIG.DEDUP_RADIUS_METERS;
      });
    }

    if (targetGroup) {
      targetGroup.push(entry);
    } else {
      const newGroup = [entry];
      groups.push(newGroup);
      groupByKey.set(entry.idKey, newGroup);
    }
  });

  const nowMs = Date.now();
  const ref = getDistanceReference();

  const spots = groups.map(group => {
    // 依時間戳記由舊到新排序；同時間或無法解析時以 CSV 較後列為較新
    group.sort((a, b) => {
      if (a.updatedAtMs !== b.updatedAtMs) {
        return a.updatedAtMs - b.updatedAtMs;
      }
      return a.rowIndex - b.rowIndex;
    });

    const latest = group[group.length - 1];
    let resolvedNote = latest.note;
    let noteIsInherited = false;

    // 備註非空繼承：最新一筆空白時，往回找最近一筆非空備註
    if (!resolvedNote) {
      for (let i = group.length - 2; i >= 0; i -= 1) {
        if (group[i].note) {
          resolvedNote = group[i].note;
          noteIsInherited = true;
          break;
        }
      }
    }

    // 停車點性質沿用：最新一筆空白時往回找最近一筆
    let resolvedSpotType = latest.spotType;
    if (!resolvedSpotType) {
      for (let i = group.length - 2; i >= 0; i -= 1) {
        if (group[i].spotType) {
          resolvedSpotType = group[i].spotType;
          break;
        }
      }
    }

    return {
      id: latest.idKey,
      hasExplicitName: latest.hasExplicitName,
      explicitName: latest.explicitName,
      name: latest.name,
      spotType: resolvedSpotType,
      lat: latest.lat,
      lng: latest.lng,
      statusKey: latest.statusKey,
      statusLabel: latest.statusLabel,
      rawStatus: latest.rawStatus,
      note: resolvedNote,
      noteIsInherited,
      updatedAt: latest.updatedAt,
      updatedAtMs: latest.updatedAtMs,
      freshness: getFreshness(latest.updatedAt, nowMs),
      reportCount: group.length,
      distanceMeters: getDistance(ref.lat, ref.lng, latest.lat, latest.lng)
    };
  });

  spots.sort((a, b) => a.distanceMeters - b.distanceMeters);
  return spots;
}

function recalculateSpotDistances() {
  const ref = getDistanceReference();
  state.allSpots.forEach(spot => {
    spot.distanceMeters = getDistance(ref.lat, ref.lng, spot.lat, spot.lng);
  });
  state.allSpots.sort((a, b) => a.distanceMeters - b.distanceMeters);
}

function getFilteredSpots() {
  if (state.currentFilter === "all") {
    return state.allSpots;
  }
  return state.allSpots.filter(spot => spot.statusKey === state.currentFilter);
}

/* ==========================================================================
 * 通知與 UI 渲染
 * ========================================================================== */
function setNotice(text, tone = "warn") {
  state.notice = text ? { text, tone } : null;
  if (!dom.noticeBanner) return;

  if (!text) {
    dom.noticeBanner.classList.add("is-hidden");
    dom.noticeBanner.textContent = "";
    dom.noticeBanner.classList.remove("is-info", "is-error");
    return;
  }

  dom.noticeBanner.textContent = text;
  dom.noticeBanner.classList.remove("is-hidden", "is-info", "is-error");
  if (tone === "info") {
    dom.noticeBanner.classList.add("is-info");
  } else if (tone === "error") {
    dom.noticeBanner.classList.add("is-error");
  }
}

function updateStatusSubtitle() {
  if (!dom.statusText) return;
  if (state.userCoords) {
    dom.statusText.textContent = `已定位（${state.userCoords.lat.toFixed(4)}, ${state.userCoords.lng.toFixed(4)}）`;
  } else {
    dom.statusText.textContent = "目前顯示政大周邊預設區域";
  }
}

function buildPopupHtml(spot) {
  const visualClass = getVisualStatusClass(spot);
  const badgeLabel = getBadgeLabel(spot);
  const updatedText = formatUpdatedText(spot.updatedAt, spot.freshness);
  const gmapUrl = buildGoogleMapUrl(spot.lat, spot.lng);

  const spotTypeHtml =
    spot.hasExplicitName && spot.spotType
      ? `<span class="spot-type-badge">${escapeHtml(spot.spotType)}</span>`
      : "";

  const coordHtml = !spot.hasExplicitName
    ? `<span class="spot-coord-sub">${escapeHtml(formatCoord(spot.lat, spot.lng))}</span>`
    : "";

  const noteHtml = spot.note
    ? `<p class="popup-note">${escapeHtml(spot.note)}${spot.noteIsInherited ? ' <span class="spot-note-tag">（沿用先前備註）</span>' : ""}</p>`
    : "";

  return `
    <div class="popup-card">
      <h3 class="popup-title">${escapeHtml(spot.name)}</h3>
      <div class="popup-meta">
        <span class="status-badge ${visualClass}">${escapeHtml(badgeLabel)}</span>
        ${spotTypeHtml}
        <span class="popup-updated">${escapeHtml(updatedText)}</span>
      </div>
      ${coordHtml}
      ${noteHtml}
      <div class="popup-actions">
        <a class="btn btn-primary" href="${escapeHtml(gmapUrl)}" target="_blank" rel="noopener noreferrer">Google Map 導航</a>
        <button type="button" class="btn btn-secondary js-update-spot" data-spot-id="${escapeHtml(spot.id)}">更新車況</button>
      </div>
    </div>
  `;
}

function renderMapMarkers(spots) {
  spotMarkersLayer.clearLayers();

  spots.forEach(spot => {
    const visualClass = getVisualStatusClass(spot);
    const icon = L.divIcon({
      className: "spot-marker-icon",
      html: `<div class="spot-marker-dot ${visualClass}" aria-hidden="true"></div>`,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
      popupAnchor: [0, -10]
    });

    const marker = L.marker([spot.lat, spot.lng], { icon });
    marker.bindPopup(buildPopupHtml(spot));
    marker.addTo(spotMarkersLayer);
  });
}

function renderSpotCard(spot) {
  const visualClass = getVisualStatusClass(spot);
  const badgeLabel = getBadgeLabel(spot);
  const updatedText = formatUpdatedText(spot.updatedAt, spot.freshness);
  const isStale = spot.freshness === "stale" || spot.freshness === "unknown";
  const gmapUrl = buildGoogleMapUrl(spot.lat, spot.lng);

  const spotTypeHtml =
    spot.hasExplicitName && spot.spotType
      ? `<span class="spot-type-badge">${escapeHtml(spot.spotType)}</span>`
      : "";

  const coordHtml = !spot.hasExplicitName
    ? `<span class="spot-coord-sub">${escapeHtml(formatCoord(spot.lat, spot.lng))}</span>`
    : "";

  const noteHtml = spot.note
    ? `<p class="spot-note">${escapeHtml(spot.note)}${spot.noteIsInherited ? '<span class="spot-note-tag">（沿用先前備註）</span>' : ""}</p>`
    : "";

  const reportCountHtml =
    spot.reportCount > 1
      ? `<span class="spot-report-count">累計 ${spot.reportCount} 筆回報</span>`
      : "";

  return `
    <article class="spot-card">
      <div class="spot-card-top">
        <div class="spot-card-main">
          <h3 class="spot-name">${escapeHtml(spot.name)}</h3>
          <div class="spot-meta-row">
            <span class="status-badge ${visualClass}">${escapeHtml(badgeLabel)}</span>
            ${spotTypeHtml}
            ${reportCountHtml}
          </div>
          ${coordHtml}
          <span class="spot-updated ${isStale ? "is-stale" : ""}">${escapeHtml(updatedText)}</span>
        </div>
        <div class="spot-distance" aria-label="距離 ${spot.distanceMeters} 公尺">
          <span class="spot-distance-value">${spot.distanceMeters}</span>
          <span class="spot-distance-unit">公尺</span>
        </div>
      </div>
      ${noteHtml}
      <div class="spot-card-actions">
        <a class="btn btn-primary btn-nav" href="${escapeHtml(gmapUrl)}" target="_blank" rel="noopener noreferrer">Google Map 導航</a>
        <button type="button" class="btn btn-secondary btn-update js-update-spot" data-spot-id="${escapeHtml(spot.id)}">更新車況</button>
      </div>
    </article>
  `;
}

function renderListAndMap() {
  const filteredSpots = getFilteredSpots();
  renderMapMarkers(filteredSpots);

  if (state.loadState === "loading") {
    dom.sheetCount.textContent = "載入中";
    dom.listCount.textContent = "";
    dom.spotList.innerHTML = `
      <div class="state-box state-loading">
        <div class="skeleton-card"></div>
        <div class="skeleton-card"></div>
        <p class="state-text">載入停車點資料中…</p>
      </div>
    `;
    return;
  }

  if (state.loadState === "error") {
    dom.sheetCount.textContent = "載入失敗";
    dom.listCount.textContent = "";
    dom.spotList.innerHTML = `
      <div class="state-box is-error" role="alert">
        <p class="state-text">${escapeHtml(state.loadErrorMessage || "暫時無法載入停車點資料，請檢查網路連線。")}</p>
        <button type="button" class="btn btn-secondary js-retry-load">重新載入</button>
      </div>
    `;
    return;
  }

  if (state.allSpots.length === 0) {
    dom.sheetCount.textContent = "0 筆";
    dom.listCount.textContent = "（0）";
    dom.spotList.innerHTML = `
      <div class="state-box">
        <p class="state-text">目前還沒有停車點資料，點擊右下角「＋ 回報車位」成為第一位回報者！</p>
      </div>
    `;
    return;
  }

  dom.sheetCount.textContent = `${filteredSpots.length} 筆`;
  dom.listCount.textContent = `（${filteredSpots.length}）`;

  if (filteredSpots.length === 0) {
    dom.spotList.innerHTML = `
      <div class="state-box">
        <p class="state-text">目前篩選條件下沒有符合的停車點。</p>
        <button type="button" class="btn btn-secondary js-reset-filter">顯示全部停車點</button>
      </div>
    `;
    return;
  }

  dom.spotList.innerHTML = filteredSpots.map(renderSpotCard).join("");
}

function updateFilterButtons() {
  document.querySelectorAll(".filter-pill[data-filter]").forEach(btn => {
    const isActive = btn.dataset.filter === state.currentFilter;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
}

/* ==========================================================================
 * 定位與 CSV 讀取
 * ========================================================================== */
function renderUserMarker() {
  if (!state.userCoords) return;

  const latlng = [state.userCoords.lat, state.userCoords.lng];
  if (userMarker) {
    userMarker.setLatLng(latlng);
  } else {
    const icon = L.divIcon({
      className: "user-marker-icon",
      html: '<div class="user-marker-dot" aria-hidden="true"></div>',
      iconSize: [18, 18],
      iconAnchor: [9, 9]
    });
    userMarker = L.marker(latlng, { icon, zIndexOffset: 500 })
      .addTo(map)
      .bindPopup("<b>你的位置</b>");
  }
}

function requestGeolocation({ recenter = false, silentNotice = false } = {}) {
  if (!navigator.geolocation) {
    updateStatusSubtitle();
    setNotice("此瀏覽器不支援 GPS 定位，目前顯示政大周邊預設距離。", "warn");
    return;
  }

  if (recenter) {
    dom.statusText.textContent = "正在重新取得你的位置…";
  }

  navigator.geolocation.getCurrentPosition(
    pos => {
      // 嚴格僅更新 userCoords，絕不覆寫 selectedCoords
      state.userCoords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude
      };

      updateStatusSubtitle();
      renderUserMarker();

      if (recenter || !state.hasCenteredOnUser) {
        map.setView([state.userCoords.lat, state.userCoords.lng], CONFIG.DEFAULT_CENTER.locatedZoom);
        state.hasCenteredOnUser = true;
      }

      if (!silentNotice) {
        setNotice("", "info");
      }

      if (state.appMode === "report") {
        updateReportLocationButton();
      }

      recalculateSpotDistances();
      renderListAndMap();
    },
    err => {
      updateStatusSubtitle();
      if (err && err.code === 1) {
        setNotice("未取得定位權限，目前顯示政大周邊預設距離。", "warn");
      } else {
        setNotice("GPS 定位逾時，已切換至預設區域。可點選「重新定位」再試一次。", "warn");
      }
      if (!state.hasCenteredOnUser) {
        map.setView([CONFIG.DEFAULT_CENTER.lat, CONFIG.DEFAULT_CENTER.lng], CONFIG.DEFAULT_CENTER.zoom);
        state.hasCenteredOnUser = true;
      }
      if (state.appMode === "report") {
        updateReportLocationButton();
      }
    },
    {
      enableHighAccuracy: true,
      timeout: CONFIG.GEOLOCATION_TIMEOUT_MS,
      maximumAge: 30000
    }
  );
}

function loadParkingData({ showLoading = true } = {}) {
  if (showLoading) {
    state.loadState = "loading";
    renderListAndMap();
  }

  const sep = CONFIG.SHEET_CSV_URL.includes("?") ? "&" : "?";
  const fetchUrl = `${CONFIG.SHEET_CSV_URL}${sep}t=${Date.now()}`;

  Papa.parse(fetchUrl, {
    download: true,
    header: true,
    skipEmptyLines: true,
    complete: results => {
      const fields = (results.meta && Array.isArray(results.meta.fields) ? results.meta.fields : [])
        .map(field => String(field).trim());

      const coordHeader = resolveCoordHeader(fields);

      if (!coordHeader) {
        console.warn(
          "[CSV] 找不到必要座標欄位，請確認試算表是否發布為 CSV（結尾含 output=csv）且第 1 列包含：",
          CONFIG.COLUMNS.coord,
          "目前偵測到欄位：",
          fields
        );
        state.loadState = "error";
        state.loadErrorMessage = "暫時無法解析停車點資料，請確認網路連線或資料來源設定。";
        renderListAndMap();
        return;
      }

      state.allSpots = processCsvRows(results.data || []);
      state.loadState = "loaded";
      state.loadErrorMessage = "";
      renderListAndMap();
    },
    error: err => {
      console.warn("[CSV] 讀取失敗：", err);
      state.loadState = "error";
      state.loadErrorMessage = "暫時無法載入停車點資料，請檢查網路連線。";
      renderListAndMap();
    }
  });
}

/* ==========================================================================
 * 瀏覽 / 回報雙模式與雙座標操作
 * ========================================================================== */
function removeTempMarker() {
  if (tempMarker && map) {
    map.removeLayer(tempMarker);
  }
  tempMarker = null;
}

function setSelectedCoords(lat, lng) {
  // 獨立建立新物件，禁止與 userCoords 共用參照
  state.selectedCoords = { lat, lng };
  dom.reportCoordDisplay.textContent = formatCoord(lat, lng);

  if (tempMarker) {
    tempMarker.setLatLng([lat, lng]);
  } else {
    const icon = L.divIcon({
      className: "temp-marker-icon",
      html: '<div class="temp-marker-pin" aria-hidden="true"></div>',
      iconSize: [28, 28],
      iconAnchor: [14, 28],
      popupAnchor: [0, -28]
    });
    tempMarker = L.marker([lat, lng], {
      icon,
      draggable: true,
      zIndexOffset: 800
    }).addTo(map);

    tempMarker.on("dragend", event => {
      const pos = event.target.getLatLng();
      state.selectedCoords = { lat: pos.lat, lng: pos.lng };
      dom.reportCoordDisplay.textContent = formatCoord(pos.lat, pos.lng);
    });
  }
}

function updateReportLocationButton() {
  if (state.userCoords) {
    dom.btnUseMyLocation.classList.remove("is-hidden");
  } else {
    dom.btnUseMyLocation.classList.add("is-hidden");
  }
}

function enterReportNewMode() {
  map.closePopup();
  state.appMode = "report";
  state.reportType = "new";
  state.activeUpdateSpot = null;

  document.body.classList.remove("mode-browse");
  document.body.classList.add("mode-report");
  dom.reportTopBanner.classList.remove("is-hidden");
  dom.reportBottomBar.classList.remove("is-hidden");

  updateReportLocationButton();

  // 初始化 selectedCoords：優先使用 userCoords 複本，否則使用目前地圖中心點
  const initialCoords = state.userCoords
    ? copyCoords(state.userCoords)
    : (() => {
        const center = map.getCenter();
        return { lat: center.lat, lng: center.lng };
      })();

  setSelectedCoords(initialCoords.lat, initialCoords.lng);
  map.invalidateSize();
}

function exitReportMode() {
  removeTempMarker();
  state.selectedCoords = null;
  state.activeUpdateSpot = null;
  state.reportType = null;
  state.appMode = "browse";

  document.body.classList.remove("mode-report");
  document.body.classList.add("mode-browse");
  dom.reportTopBanner.classList.add("is-hidden");
  dom.reportBottomBar.classList.add("is-hidden");

  map.invalidateSize();
}

function openFormModal({ type, lat, lng, name = "", spotType = "", hasExplicitName = false }) {
  const isUpdate = type === "update";

  dom.modalTitle.textContent = isUpdate ? `🔄 更新車況：${name}` : "➕ 新增停車點";
  dom.modalCoordText.textContent = formatCoord(lat, lng);

  if (isUpdate) {
    dom.modalUpdateTip.innerHTML = hasExplicitName
      ? "已自動帶入名稱與座標，請直接選擇最新車況（<strong>請勿修改停車點名稱</strong>，以免系統視為新點位）。"
      : "已自動帶入位置與停車點性質，請直接選擇最新車況（<strong>請勿修改經緯度</strong>，以免系統視為新點位）。";
    dom.modalUpdateTip.classList.remove("is-hidden");
  } else {
    dom.modalUpdateTip.classList.add("is-hidden");
  }

  // 遠端回報防呆提醒（距離 userCoords 超過 300 公尺）
  if (state.userCoords) {
    const distanceToTarget = getDistance(state.userCoords.lat, state.userCoords.lng, lat, lng);
    if (distanceToTarget > CONFIG.FAR_REPORT_THRESHOLD_METERS) {
      dom.modalFarWarning.textContent = isUpdate
        ? "你目前距離此停車點超過 300 公尺，如欲回報即時剩餘車位，請確認現場狀況。"
        : "此位置距離你目前定位超過 300 公尺；若為遠端新增已知停車點，可忽略此提示。";
      dom.modalFarWarning.classList.remove("is-hidden");
    } else {
      dom.modalFarWarning.classList.add("is-hidden");
      dom.modalFarWarning.textContent = "";
    }
  } else {
    dom.modalFarWarning.classList.add("is-hidden");
    dom.modalFarWarning.textContent = "";
  }

  dom.googleFormIframe.src = buildFormUrl({
    lat,
    lng,
    name: isUpdate ? (hasExplicitName ? name : "") : "",
    spotType: isUpdate ? spotType : ""
  });
  dom.formModal.classList.remove("is-hidden");
  dom.modalBody.scrollTop = 0;
}

function closeFormModal({ reloadData = false } = {}) {
  dom.formModal.classList.add("is-hidden");
  dom.googleFormIframe.src = "";
  exitReportMode();

  if (reloadData) {
    setNotice("已重新整理資料；若剛送出尚未顯示，請稍等約 30 秒再點一次重整。", "info");
    loadParkingData({ showLoading: true });
  }
}

function openUpdateModalForSpot(spotId) {
  const spot = state.allSpots.find(item => item.id === spotId);
  if (!spot) return;

  map.closePopup();
  state.reportType = "update";
  state.activeUpdateSpot = spot;

  // 情境 B：直接開啟 Modal，不更動 userCoords，也不在地圖上建立 tempMarker
  openFormModal({
    type: "update",
    lat: spot.lat,
    lng: spot.lng,
    name: spot.name,
    spotType: spot.spotType,
    hasExplicitName: spot.hasExplicitName
  });
}

/* ==========================================================================
 * 初始化與事件綁定
 * ========================================================================== */
function cacheDom() {
  dom.sheetToggle = document.getElementById("sheet-toggle");
  dom.sheetCount = document.getElementById("sheet-count");
  dom.sidebar = document.getElementById("sidebar");
  dom.statusText = document.getElementById("status-text");
  dom.filterBar = document.getElementById("filter-bar");
  dom.btnRelocate = document.getElementById("btn-relocate");
  dom.noticeBanner = document.getElementById("notice-banner");
  dom.listCount = document.getElementById("list-count");
  dom.btnRefreshList = document.getElementById("btn-refresh-list");
  dom.spotList = document.getElementById("spot-list");
  dom.reportTopBanner = document.getElementById("report-top-banner");
  dom.fabReport = document.getElementById("fab-report");
  dom.reportBottomBar = document.getElementById("report-bottom-bar");
  dom.reportCoordDisplay = document.getElementById("report-coord-display");
  dom.btnUseMyLocation = document.getElementById("btn-use-my-location");
  dom.btnCancelReport = document.getElementById("btn-cancel-report");
  dom.btnConfirmLocation = document.getElementById("btn-confirm-location");
  dom.formModal = document.getElementById("form-modal");
  dom.modalTitle = document.getElementById("modal-title");
  dom.modalBody = document.getElementById("modal-body");
  dom.modalUpdateTip = document.getElementById("modal-update-tip");
  dom.modalFarWarning = document.getElementById("modal-far-warning");
  dom.modalCoordText = document.getElementById("modal-coord-text");
  dom.googleFormIframe = document.getElementById("google-form-iframe");
  dom.btnModalClose = document.getElementById("btn-modal-close");
  dom.btnModalCancel = document.getElementById("btn-modal-cancel");
  dom.btnModalDone = document.getElementById("btn-modal-done");
}

function initMap() {
  map = L.map("map", {
    zoomControl: true
  }).setView([CONFIG.DEFAULT_CENTER.lat, CONFIG.DEFAULT_CENTER.lng], CONFIG.DEFAULT_CENTER.zoom);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19
  }).addTo(map);

  spotMarkersLayer = L.layerGroup().addTo(map);

  // 嚴格防誤觸：僅在回報模式下允許點擊地圖選點
  map.on("click", event => {
    if (state.appMode !== "report") return;
    setSelectedCoords(event.latlng.lat, event.latlng.lng);
  });

  // 綁定 Popup 內的「更新車況」按鈕（避免 inline onclick 風險）
  map.on("popupopen", event => {
    const popupEl = event.popup.getElement();
    if (!popupEl) return;
    const updateBtn = popupEl.querySelector(".js-update-spot");
    if (updateBtn && !updateBtn.dataset.bound) {
      updateBtn.dataset.bound = "1";
      updateBtn.addEventListener("click", () => {
        openUpdateModalForSpot(updateBtn.dataset.spotId);
      });
    }
  });
}

function bindEvents() {
  // 篩選列切換
  dom.filterBar.addEventListener("click", event => {
    const pill = event.target.closest(".filter-pill[data-filter]");
    if (!pill) return;
    state.currentFilter = pill.dataset.filter;
    updateFilterButtons();
    renderListAndMap();
  });

  // 重新定位
  dom.btnRelocate.addEventListener("click", () => {
    requestGeolocation({ recenter: true });
  });

  // 手動重整清單
  dom.btnRefreshList.addEventListener("click", () => {
    loadParkingData({ showLoading: true });
  });

  // 手機版 Bottom Sheet 展開/收合
  dom.sheetToggle.addEventListener("click", () => {
    state.isSheetExpanded = !state.isSheetExpanded;
    dom.sidebar.classList.toggle("is-expanded", state.isSheetExpanded);
    document.body.classList.toggle("sheet-expanded", state.isSheetExpanded);
    dom.sheetToggle.setAttribute("aria-expanded", String(state.isSheetExpanded));
    setTimeout(() => map.invalidateSize(), 220);
  });

  // 卡片清單事件委派（更新車況、重試載入、顯示全部）
  dom.spotList.addEventListener("click", event => {
    const updateBtn = event.target.closest(".js-update-spot");
    if (updateBtn) {
      openUpdateModalForSpot(updateBtn.dataset.spotId);
      return;
    }

    if (event.target.closest(".js-retry-load")) {
      loadParkingData({ showLoading: true });
      return;
    }

    if (event.target.closest(".js-reset-filter")) {
      state.currentFilter = "all";
      updateFilterButtons();
      renderListAndMap();
    }
  });

  // 進入回報新增模式
  dom.fabReport.addEventListener("click", enterReportNewMode);

  // 回報模式：帶入目前定位（僅更新 selectedCoords）
  dom.btnUseMyLocation.addEventListener("click", () => {
    if (!state.userCoords) return;
    setSelectedCoords(state.userCoords.lat, state.userCoords.lng);
    map.panTo([state.userCoords.lat, state.userCoords.lng]);
  });

  // 回報模式：取消／返回瀏覽
  dom.btnCancelReport.addEventListener("click", exitReportMode);

  // 回報模式：確認選點並展開表單 Modal
  dom.btnConfirmLocation.addEventListener("click", () => {
    if (!state.selectedCoords) return;
    openFormModal({
      type: "new",
      lat: state.selectedCoords.lat,
      lng: state.selectedCoords.lng,
      name: ""
    });
  });

  // Modal 控制按鈕
  dom.btnModalClose.addEventListener("click", () => closeFormModal({ reloadData: false }));
  dom.btnModalCancel.addEventListener("click", () => closeFormModal({ reloadData: false }));
  dom.btnModalDone.addEventListener("click", () => closeFormModal({ reloadData: true }));

  dom.formModal.addEventListener("click", event => {
    if (event.target === dom.formModal) {
      closeFormModal({ reloadData: false });
    }
  });

  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    if (!dom.formModal.classList.contains("is-hidden")) {
      closeFormModal({ reloadData: false });
    } else if (state.appMode === "report") {
      exitReportMode();
    }
  });
}

function init() {
  cacheDom();
  initMap();
  bindEvents();
  updateStatusSubtitle();
  loadParkingData({ showLoading: true });
  requestGeolocation({ recenter: true, silentNotice: false });
}

document.addEventListener("DOMContentLoaded", init);
