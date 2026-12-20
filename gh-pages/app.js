'use strict';

(function () {
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const TIMEZONE_LABELS = {
    'Asia/Tokyo': '东京时间',
    'Asia/Shanghai': '上海时间',
  };

  const STORAGE_KEY = 'famcal_token';
  const DATA_URL = './data.enc.json';
  const ENC_VERSION = 1;
  const KDF_NAME = 'PBKDF2-SHA256';
  const MAX_ITERATIONS = 5000000;
  const GCM_TAG_BYTES = 16;

  const UPCOMING_LIMIT = 15;
  const DAY_CHIP_LIMIT = 2;

  const state = {
    timezone: 'Asia/Tokyo',
    events: [],
    views: [],
    loaded: false,
    busy: false,
    viewYear: 2026,
    viewMonth: 11,
    selectedKey: '',
    updatedAt: '',
    loadSeq: 0,
  };

  const el = {};
  const formatterCache = new Map();

  class AppError extends Error {
    constructor(code) {
      super(code);
      this.name = 'AppError';
      this.code = code;
    }
  }

  /* ---------- Small utilities ---------- */

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function keyFromUTCDate(date) {
    return (
      date.getUTCFullYear() +
      '-' +
      pad2(date.getUTCMonth() + 1) +
      '-' +
      pad2(date.getUTCDate())
    );
  }

  /* ---------- Timezone helpers ---------- */

  function getDateParts(date, timeZone) {
    let formatter = formatterCache.get(timeZone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      formatterCache.set(timeZone, formatter);
    }

    const parts = formatter.formatToParts(date);
    const result = {};
    for (const part of parts) {
      if (part.type !== 'literal') {
        result[part.type] = part.value;
      }
    }

    return {
      year: Number(result.year),
      month: Number(result.month),
      day: Number(result.day),
      hour: Number(result.hour) % 24,
      minute: Number(result.minute),
      second: Number(result.second),
    };
  }

  function dateKeyInTZ(date, timeZone) {
    const parts = getDateParts(date, timeZone);
    return parts.year + '-' + pad2(parts.month) + '-' + pad2(parts.day);
  }

  function formatTimeInTZ(date, timeZone) {
    const parts = getDateParts(date, timeZone);
    return pad2(parts.hour) + ':' + pad2(parts.minute);
  }

  function zonedTimeToDate(year, month, day, hour, minute, second, ms, timeZone) {
    hour = hour || 0;
    minute = minute || 0;
    second = second || 0;
    ms = ms || 0;

    const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
    const guessParts = getDateParts(new Date(utcGuess), timeZone);
    const guessAsUTC = Date.UTC(
      guessParts.year,
      guessParts.month - 1,
      guessParts.day,
      guessParts.hour,
      guessParts.minute,
      guessParts.second
    );
    const offset = guessAsUTC - utcGuess;
    let timestamp = utcGuess - offset;

    const actualParts = getDateParts(new Date(timestamp), timeZone);
    const actualAsUTC = Date.UTC(
      actualParts.year,
      actualParts.month - 1,
      actualParts.day,
      actualParts.hour,
      actualParts.minute,
      actualParts.second
    );
    if (actualAsUTC !== utcGuess) {
      timestamp = utcGuess - (actualAsUTC - timestamp);
    }

    return new Date(timestamp + ms);
  }

  /* ---------- Calendar date helpers ---------- */

  function parseDateKey(value) {
    if (typeof value !== 'string') {
      return null;
    }
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
    if (!match) {
      return null;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return {
      year: year,
      month: month,
      day: day,
      key: year + '-' + pad2(month) + '-' + pad2(day),
    };
  }

  function addDaysKey(key, amount) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return key;
    }
    const date = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + amount));
    return keyFromUTCDate(date);
  }

  function addMonthsKey(key, amount) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return key;
    }
    const total = parsed.year * 12 + (parsed.month - 1) + amount;
    const year = Math.floor(total / 12);
    const month = ((total % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const day = Math.min(parsed.day, maxDay);
    return keyFromUTCDate(new Date(Date.UTC(year, month, day)));
  }

  function weekdayForDateKey(key) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return 0;
    }
    return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
  }

  function formatShortDate(key) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return key;
    }
    return parsed.month + '月' + parsed.day + '日';
  }

  function formatDateWithWeekday(key) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return key;
    }
    return formatShortDate(key) + ' ' + WEEKDAYS[weekdayForDateKey(key)];
  }

  function formatFullDateWithWeekday(key) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return key;
    }
    return (
      parsed.year +
      '年' +
      parsed.month +
      '月' +
      parsed.day +
      '日 ' +
      WEEKDAYS[weekdayForDateKey(key)]
    );
  }

  /* ---------- Event normalization and views ---------- */

  function calendarColorIndex(name) {
    const text = String(name || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % 6;
  }

  function normalizeEvents(rawEvents) {
    const result = [];
    if (!Array.isArray(rawEvents)) {
      return result;
    }
    rawEvents.forEach(function (item, index) {
      if (!item || typeof item !== 'object') {
        return;
      }
      const calendar = item.calendar == null ? '' : String(item.calendar);
      const title = item.title == null || String(item.title) === '' ? '未命名日程' : String(item.title);
      result.push({
        id: item.id == null ? String(index) : String(item.id),
        title: title,
        start: item.start == null ? '' : String(item.start),
        end: item.end == null ? '' : String(item.end),
        allDay: Boolean(item.allDay),
        location: item.location == null ? '' : String(item.location),
        description: item.description == null ? '' : String(item.description),
        calendar: calendar,
        color: calendarColorIndex(calendar || title),
      });
    });
    return result;
  }

  function buildEventView(event, timeZone) {
    if (event.allDay) {
      const startParsed = parseDateKey(event.start);
      if (!startParsed) {
        return null;
      }
      // ICS all-day events use an exclusive end date: [start, end).
      // Convert to the inclusive display day [start, end - 1], keeping
      // start=end or a missing end as a single day.
      let endParsed = startParsed;
      const rawEndParsed = parseDateKey(event.end);
      if (rawEndParsed && rawEndParsed.key > startParsed.key) {
        const displayEndParsed = parseDateKey(addDaysKey(rawEndParsed.key, -1));
        if (displayEndParsed && displayEndParsed.key >= startParsed.key) {
          endParsed = displayEndParsed;
        }
      }
      const startDate = zonedTimeToDate(
        startParsed.year,
        startParsed.month,
        startParsed.day,
        0,
        0,
        0,
        0,
        timeZone
      );
      const endDate = zonedTimeToDate(
        endParsed.year,
        endParsed.month,
        endParsed.day,
        23,
        59,
        59,
        999,
        timeZone
      );
      return {
        ev: event,
        allDay: true,
        startKey: startParsed.key,
        endKey: endParsed.key,
        startTs: startDate.getTime(),
        endTs: endDate.getTime(),
        startDate: startDate,
        endDate: endDate,
        startTime: '',
        endTime: '',
        color: event.color,
      };
    }

    if (!event.start) {
      return null;
    }
    const startDate = new Date(event.start);
    if (Number.isNaN(startDate.getTime())) {
      return null;
    }
    let endDate = event.end ? new Date(event.end) : new Date(startDate.getTime());
    if (Number.isNaN(endDate.getTime())) {
      endDate = new Date(startDate.getTime());
    }
    if (endDate.getTime() < startDate.getTime()) {
      endDate = new Date(startDate.getTime());
    }

    const startKey = dateKeyInTZ(startDate, timeZone);
    const endForKey =
      endDate.getTime() > startDate.getTime()
        ? new Date(endDate.getTime() - 1)
        : endDate;
    let endKey = dateKeyInTZ(endForKey, timeZone);
    if (endKey < startKey) {
      endKey = startKey;
    }

    return {
      ev: event,
      allDay: false,
      startKey: startKey,
      endKey: endKey,
      startTs: startDate.getTime(),
      endTs: endDate.getTime(),
      startDate: startDate,
      endDate: endDate,
      startTime: formatTimeInTZ(startDate, timeZone),
      endTime: formatTimeInTZ(endDate, timeZone),
      color: event.color,
    };
  }

  function compareViewsSameDay(a, b) {
    if (a.allDay !== b.allDay) {
      return a.allDay ? -1 : 1;
    }
    if (a.startTs !== b.startTs) {
      return a.startTs - b.startTs;
    }
    return a.ev.title.localeCompare(b.ev.title, 'zh-Hans-CN');
  }

  function compareViewsUpcoming(a, b) {
    if (a.startTs !== b.startTs) {
      return a.startTs - b.startTs;
    }
    if (a.allDay !== b.allDay) {
      return a.allDay ? -1 : 1;
    }
    return a.ev.title.localeCompare(b.ev.title, 'zh-Hans-CN');
  }

  function formatViewTime(view) {
    if (view.allDay) {
      if (view.startKey === view.endKey) {
        return '全天';
      }
      return (
        '全天 · ' +
        formatShortDate(view.startKey) +
        '–' +
        formatShortDate(view.endKey)
      );
    }
    if (view.startKey === view.endKey) {
      if (view.endTs <= view.startTs || view.endTime === view.startTime) {
        return view.startTime;
      }
      return view.startTime + '–' + view.endTime;
    }
    return (
      formatShortDate(view.startKey) +
      ' ' +
      view.startTime +
      ' – ' +
      formatShortDate(view.endKey) +
      ' ' +
      view.endTime
    );
  }

  /* ---------- Token / URL helpers ---------- */

  function hasWebCrypto() {
    return Boolean(
      window.crypto &&
        window.crypto.subtle &&
        typeof window.crypto.subtle.deriveKey === 'function' &&
        typeof window.crypto.subtle.decrypt === 'function'
    );
  }

  function readStoredToken() {
    try {
      return window.sessionStorage.getItem(STORAGE_KEY) || '';
    } catch (err) {
      return '';
    }
  }

  function persistToken(token) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, token);
    } catch (err) {
      /* Storage can be unavailable (private mode); the session still works. */
    }
  }

  function forgetToken() {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (err) {
      /* Ignore unavailable storage. */
    }
  }

  function paramFromString(value, name) {
    if (!value) {
      return '';
    }
    const body = value.charAt(0) === '?' || value.charAt(0) === '#'
      ? value.slice(1)
      : value;
    if (!body) {
      return '';
    }
    const parts = body.split('&');
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const eq = part.indexOf('=');
      const key = eq === -1 ? part : part.slice(0, eq);
      if (key !== name) {
        continue;
      }
      const raw = eq === -1 ? '' : part.slice(eq + 1);
      try {
        return decodeURIComponent(raw.replace(/\+/g, '%20'));
      } catch (err) {
        return raw;
      }
    }
    return '';
  }

  function readTokenFromUrl() {
    const fromQuery = paramFromString(window.location.search, 'token');
    if (fromQuery) {
      return fromQuery;
    }
    const hash = window.location.hash;
    if (hash && hash.length > 1) {
      return paramFromString(hash, 'token');
    }
    return '';
  }

  function cleanUrl() {
    try {
      const url = new URL(window.location.href);
      let changed = false;

      if (url.searchParams.has('token')) {
        url.searchParams.delete('token');
        changed = true;
      }

      if (url.hash && url.hash.length > 1) {
        const hashBody = url.hash.slice(1);
        if (hashBody.indexOf('token=') !== -1) {
          const params = new URLSearchParams(hashBody);
          if (params.has('token')) {
            params.delete('token');
            const rest = params.toString();
            url.hash = rest ? '#' + rest : '';
            changed = true;
          }
        }
      }

      if (changed) {
        window.history.replaceState(
          null,
          '',
          url.pathname + url.search + url.hash
        );
      }
    } catch (err) {
      /* History API can be restricted; never block the calendar for this. */
    }
  }

  /* ---------- Crypto ---------- */

  function decodeBase64Url(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new AppError('decrypt');
    }
    let base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const remainder = base64.length % 4;
    if (remainder === 1) {
      throw new AppError('decrypt');
    }
    if (remainder) {
      base64 += '='.repeat(4 - remainder);
    }
    let binary;
    try {
      binary = window.atob(base64);
    } catch (err) {
      throw new AppError('decrypt');
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function decryptPayload(token, envelope) {
    if (!envelope || typeof envelope !== 'object') {
      throw new AppError('decrypt');
    }
    if (Number(envelope.v) !== ENC_VERSION) {
      throw new AppError('decrypt');
    }
    if (envelope.kdf !== KDF_NAME) {
      throw new AppError('decrypt');
    }

    const iterations = Number(envelope.iterations);
    if (
      !Number.isInteger(iterations) ||
      iterations < 1 ||
      iterations > MAX_ITERATIONS
    ) {
      throw new AppError('decrypt');
    }

    const salt = decodeBase64Url(envelope.salt);
    const iv = decodeBase64Url(envelope.iv);
    const ciphertext = decodeBase64Url(envelope.ct);
    if (!salt.length || iv.length !== 12 || ciphertext.length < GCM_TAG_BYTES + 1) {
      throw new AppError('decrypt');
    }

    if (!hasWebCrypto()) {
      throw new AppError('unsupported');
    }

    let key;
    try {
      const baseKey = await window.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(token),
        'PBKDF2',
        false,
        ['deriveKey']
      );
      key = await window.crypto.subtle.deriveKey(
        {
          name: 'PBKDF2',
          salt: salt,
          iterations: iterations,
          hash: 'SHA-256',
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt']
      );
    } catch (err) {
      throw new AppError('unsupported');
    }

    let plaintext;
    try {
      // AES-GCM expects ciphertext || tag, which is exactly the ct layout.
      plaintext = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv },
        key,
        ciphertext
      );
    } catch (err) {
      throw new AppError('decrypt');
    }

    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    } catch (err) {
      throw new AppError('decrypt');
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      throw new AppError('decrypt');
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) {
      throw new AppError('decrypt');
    }
    return payload;
  }

  async function loadAndDecrypt(token) {
    let response;
    try {
      response = await fetch(DATA_URL, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
    } catch (err) {
      throw new AppError('fetch');
    }

    if (!response.ok) {
      throw new AppError('fetch');
    }

    let envelope;
    try {
      envelope = await response.json();
    } catch (err) {
      throw new AppError('fetch');
    }

    return decryptPayload(token, envelope);
  }

  /* ---------- DOM refs ---------- */

  function cacheElements() {
    el.tokenScreen = document.getElementById('token-screen');
    el.tokenForm = document.getElementById('token-form');
    el.tokenInput = document.getElementById('token-input');
    el.tokenMessage = document.getElementById('token-message');
    el.tokenSubmit = document.getElementById('token-submit');

    el.app = document.getElementById('app');
    el.appMain = document.getElementById('app-main');
    el.headerSub = document.getElementById('header-sub');
    el.timezoneToggle = document.querySelector('.timezone-toggle');
    el.logoutBtn = document.getElementById('logout-btn');
    el.emptyBanner = document.getElementById('empty-banner');
    el.updatedAt = document.getElementById('updated-at');

    el.calendarContent = document.getElementById('calendar-content');
    el.monthLabel = document.getElementById('month-label');
    el.calendarGrid = document.getElementById('calendar-grid');
    el.prevMonthBtn = document.getElementById('prev-month');
    el.nextMonthBtn = document.getElementById('next-month');
    el.todayBtn = document.getElementById('today-btn');

    el.dayPanel = document.querySelector('.day-panel');
    el.dayPanelTitle = document.getElementById('day-panel-title');
    el.dayEvents = document.getElementById('day-events');
    el.upcomingList = document.getElementById('upcoming-list');
  }

  /* ---------- Token screen ---------- */

  function setTokenMessage(text, kind) {
    el.tokenMessage.textContent = text || '';
    el.tokenMessage.className = 'lock-message' + (kind ? ' ' + kind : '');
  }

  function setTokenBusy(busy) {
    el.tokenInput.disabled = busy;
    el.tokenSubmit.disabled = busy;
    el.tokenForm.setAttribute('aria-busy', busy ? 'true' : 'false');
    el.tokenSubmit.textContent = busy ? '解密中…' : '查看日历';
  }

  function focusTokenInput() {
    if (state.busy) {
      return;
    }
    const finePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: fine)').matches;
    if (finePointer) {
      try {
        el.tokenInput.focus({ preventScroll: true });
      } catch (err) {
        el.tokenInput.focus();
      }
    }
  }

  function showTokenScreen(message, kind) {
    state.loaded = false;
    el.app.hidden = true;
    el.tokenScreen.hidden = false;
    setTokenMessage(message || '', kind || '');
    focusTokenInput();
  }

  function enterApp() {
    state.loaded = true;
    el.tokenScreen.hidden = true;
    el.app.hidden = false;
    setTokenMessage('', '');
    initTodayState();
    updateTimezoneButtons();
    renderHeader();
    renderAll();
    try {
      window.scrollTo(0, 0);
    } catch (err) {
      /* Ignore scrolling restrictions. */
    }
  }

  async function attemptAccess(rawToken) {
    const token = String(rawToken == null ? '' : rawToken).trim();
    if (!token) {
      setTokenMessage('请输入访问 token', 'info');
      focusTokenInput();
      return;
    }
    if (state.busy) {
      return;
    }
    if (!hasWebCrypto()) {
      setTokenMessage('当前环境无法解密日程（请通过 HTTPS 打开）', 'error');
      return;
    }

    const seq = state.loadSeq + 1;
    state.loadSeq = seq;
    state.busy = true;
    setTokenBusy(true);
    setTokenMessage('', '');

    try {
      const payload = await loadAndDecrypt(token);
      if (seq !== state.loadSeq) {
        return;
      }
      persistToken(token);
      cleanUrl();
      state.events = normalizeEvents(payload.events);
      state.updatedAt = payload.updated_at == null ? '' : String(payload.updated_at);
      state.busy = false;
      setTokenBusy(false);
      enterApp();
    } catch (err) {
      if (seq !== state.loadSeq) {
        return;
      }
      state.busy = false;
      setTokenBusy(false);

      const code = err && err.code ? err.code : 'fetch';
      if (code === 'decrypt') {
        forgetToken();
        cleanUrl();
        el.tokenInput.value = '';
        setTokenMessage('链接无效或 token 错误', 'error');
        focusTokenInput();
        return;
      }
      if (code === 'unsupported') {
        setTokenMessage('当前浏览器不支持所需的加密功能', 'error');
        return;
      }
      // Keep the attempted token (and any stored one) so retry is one click.
      el.tokenInput.value = token;
      setTokenMessage('加载数据失败，请检查网络后重试', 'error');
      focusTokenInput();
    }
  }

  function handleTokenSubmit(event) {
    if (event) {
      event.preventDefault();
    }
    attemptAccess(el.tokenInput.value);
  }

  function handleLogout() {
    forgetToken();
    cleanUrl();
    state.loadSeq += 1;
    state.events = [];
    state.views = [];
    state.loaded = false;
    state.busy = false;
    state.updatedAt = '';
    try {
      window.location.reload();
    } catch (err) {
      showTokenScreen('', '');
    }
  }

  /* ---------- Calendar state ---------- */

  function initTodayState() {
    const todayKey = dateKeyInTZ(new Date(), state.timezone);
    const parsed = parseDateKey(todayKey);
    if (!parsed) {
      return;
    }
    state.viewYear = parsed.year;
    state.viewMonth = parsed.month - 1;
    state.selectedKey = parsed.key;
  }

  function updateTimezoneButtons() {
    const buttons = el.timezoneToggle.querySelectorAll('.tz-btn');
    buttons.forEach(function (button) {
      const active = button.dataset.tz === state.timezone;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function renderHeader() {
    const todayKey = dateKeyInTZ(new Date(), state.timezone);
    el.headerSub.textContent =
      TIMEZONE_LABELS[state.timezone] +
      ' · 今天 ' +
      formatFullDateWithWeekday(todayKey);
  }

  function renderUpdatedAt() {
    if (!el.updatedAt) {
      return;
    }
    if (!state.updatedAt) {
      el.updatedAt.textContent = '';
      return;
    }
    const date = new Date(state.updatedAt);
    if (Number.isNaN(date.getTime())) {
      el.updatedAt.textContent = '数据更新于 ' + state.updatedAt;
      return;
    }
    const parts = getDateParts(date, state.timezone);
    el.updatedAt.textContent =
      '数据更新于 ' +
      parts.year +
      '年' +
      parts.month +
      '月' +
      parts.day +
      '日 ' +
      pad2(parts.hour) +
      ':' +
      pad2(parts.minute) +
      '（' +
      TIMEZONE_LABELS[state.timezone] +
      '）';
  }

  function renderAll() {
    if (!state.loaded) {
      return;
    }
    const timeZone = state.timezone;
    const now = new Date();
    updateTimezoneButtons();
    renderHeader();
    renderUpdatedAt();
    el.emptyBanner.hidden = state.events.length > 0;
    const views = state.events
      .map(function (event) {
        return buildEventView(event, timeZone);
      })
      .filter(Boolean);
    state.views = views;
    renderCalendar(views, timeZone, now);
    renderDayPanel(views, timeZone, now);
    renderUpcoming(views, timeZone, now);
  }

  function renderCalendar(views, timeZone, now) {
    const todayKey = dateKeyInTZ(now, timeZone);
    el.monthLabel.textContent =
      state.viewYear + '年' + (state.viewMonth + 1) + '月';

    const firstDay = new Date(Date.UTC(state.viewYear, state.viewMonth, 1));
    const firstWeekdayMon = (firstDay.getUTCDay() + 6) % 7;
    const daysInMonth = new Date(
      Date.UTC(state.viewYear, state.viewMonth + 1, 0)
    ).getUTCDate();
    const totalCells = Math.ceil((firstWeekdayMon + daysInMonth) / 7) * 7;

    const cells = [];
    for (let i = 0; i < totalCells; i += 1) {
      const date = new Date(
        Date.UTC(state.viewYear, state.viewMonth, 1 - firstWeekdayMon + i)
      );
      cells.push({
        date: date,
        key: keyFromUTCDate(date),
        day: date.getUTCDate(),
        month: date.getUTCMonth() + 1,
        year: date.getUTCFullYear(),
        dow: date.getUTCDay(),
        inMonth: date.getUTCMonth() === state.viewMonth,
      });
    }

    const byDate = new Map();
    cells.forEach(function (cell) {
      byDate.set(cell.key, []);
    });

    const minKey = cells[0].key;
    const maxKey = cells[cells.length - 1].key;
    views.forEach(function (view) {
      if (view.endKey < minKey || view.startKey > maxKey) {
        return;
      }
      cells.forEach(function (cell) {
        if (cell.key >= view.startKey && cell.key <= view.endKey) {
          byDate.get(cell.key).push(view);
        }
      });
    });

    const fragment = document.createDocumentFragment();

    cells.forEach(function (cell) {
      const dayViews = byDate.get(cell.key).sort(compareViewsSameDay);
      const isToday = cell.key === todayKey;
      const isSelected = cell.key === state.selectedKey;

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'day-cell';
      if (!cell.inMonth) {
        button.classList.add('other-month');
      }
      if (isToday) {
        button.classList.add('today');
      }
      if (isSelected) {
        button.classList.add('selected');
      }
      if (cell.dow === 0 || cell.dow === 6) {
        button.classList.add('weekend');
      }
      button.dataset.date = cell.key;

      let label =
        cell.year +
        '年' +
        cell.month +
        '月' +
        cell.day +
        '日 ' +
        WEEKDAYS[cell.dow];
      if (isToday) {
        label += '，今天';
      }
      if (!dayViews.length) {
        label += '，无日程';
      } else {
        label += '，' + dayViews.length + ' 个日程';
        const preview = dayViews
          .slice(0, 3)
          .map(function (view) {
            return view.ev.title;
          })
          .join('、');
        if (preview) {
          label += '：' + preview + (dayViews.length > 3 ? ' 等' : '');
        }
      }
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      if (isToday) {
        button.setAttribute('aria-current', 'date');
      }
      button.tabIndex = isSelected ? 0 : -1;

      const number = document.createElement('span');
      number.className = 'day-number';
      number.textContent = String(cell.day);
      button.appendChild(number);

      const chips = document.createElement('span');
      chips.className = 'day-chips';
      chips.setAttribute('aria-hidden', 'true');

      dayViews.slice(0, DAY_CHIP_LIMIT).forEach(function (view) {
        const chip = document.createElement('span');
        chip.className = 'event-chip color-' + view.color;
        if (view.allDay) {
          chip.classList.add('all-day');
        }
        const dot = document.createElement('span');
        dot.className = 'event-dot';
        const title = document.createElement('span');
        title.className = 'event-chip-title';
        title.textContent = view.ev.title;
        chip.appendChild(dot);
        chip.appendChild(title);
        chips.appendChild(chip);
      });

      if (dayViews.length > DAY_CHIP_LIMIT) {
        const more = document.createElement('span');
        more.className = 'day-more';
        more.textContent = '+' + (dayViews.length - DAY_CHIP_LIMIT);
        chips.appendChild(more);
      }

      button.appendChild(chips);
      fragment.appendChild(button);
    });

    el.calendarGrid.replaceChildren(fragment);
  }

  function renderDayPanel(views, timeZone, now) {
    const parsed = parseDateKey(state.selectedKey);
    if (!parsed) {
      return;
    }
    const todayKey = dateKeyInTZ(now, timeZone);
    let title =
      parsed.year +
      '年' +
      parsed.month +
      '月' +
      parsed.day +
      '日 ' +
      WEEKDAYS[weekdayForDateKey(parsed.key)];
    if (parsed.key === todayKey) {
      title += ' · 今天';
    }
    el.dayPanelTitle.textContent = title;

    const dayViews = views
      .filter(function (view) {
        return parsed.key >= view.startKey && parsed.key <= view.endKey;
      })
      .sort(compareViewsSameDay);

    el.dayEvents.replaceChildren();

    if (!dayViews.length) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = '这一天没有日程';
      el.dayEvents.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    dayViews.forEach(function (view) {
      const item = document.createElement('li');
      item.className = 'event-card color-' + view.color;

      const top = document.createElement('div');
      top.className = 'event-card-top';

      const time = document.createElement('span');
      time.className = 'event-time';
      time.textContent = formatViewTime(view);
      top.appendChild(time);

      if (view.ev.calendar) {
        const badge = document.createElement('span');
        badge.className = 'calendar-badge';
        badge.textContent = view.ev.calendar;
        top.appendChild(badge);
      }
      item.appendChild(top);

      const name = document.createElement('h3');
      name.className = 'event-name';
      name.textContent = view.ev.title;
      item.appendChild(name);

      if (view.ev.location) {
        const meta = document.createElement('p');
        meta.className = 'event-meta';
        const metaLabel = document.createElement('span');
        metaLabel.className = 'meta-label';
        metaLabel.textContent = '地点';
        const metaText = document.createElement('span');
        metaText.textContent = view.ev.location;
        meta.appendChild(metaLabel);
        meta.appendChild(metaText);
        item.appendChild(meta);
      }

      if (view.ev.description) {
        const desc = document.createElement('p');
        desc.className = 'event-desc';
        desc.textContent = view.ev.description;
        item.appendChild(desc);
      }

      fragment.appendChild(item);
    });
    el.dayEvents.appendChild(fragment);
  }

  function renderUpcoming(views, timeZone, now) {
    const upcoming = views
      .filter(function (view) {
        return view.endTs >= now.getTime();
      })
      .sort(compareViewsUpcoming)
      .slice(0, UPCOMING_LIMIT);

    el.upcomingList.replaceChildren();

    if (!upcoming.length) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = '暂无即将到来的日程';
      el.upcomingList.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    upcoming.forEach(function (view) {
      const item = document.createElement('li');

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'upcoming-item';
      button.dataset.date = view.startKey;

      const dateLabel = formatShortDate(view.startKey);
      const weekday = WEEKDAYS[weekdayForDateKey(view.startKey)];
      const timeLabel = view.allDay ? '全天' : view.startTime;
      const location = view.ev.location;

      let ariaLabel =
        formatDateWithWeekday(view.startKey) +
        ' ' +
        timeLabel +
        ' ' +
        view.ev.title;
      if (location) {
        ariaLabel += '，地点：' + location;
      }
      button.setAttribute('aria-label', ariaLabel);

      const date = document.createElement('span');
      date.className = 'upcoming-date';
      const dateMain = document.createElement('span');
      dateMain.className = 'upcoming-date-main';
      dateMain.textContent = dateLabel;
      const dateSub = document.createElement('span');
      dateSub.className = 'upcoming-time';
      dateSub.textContent = weekday + ' · ' + timeLabel;
      date.appendChild(dateMain);
      date.appendChild(dateSub);
      button.appendChild(date);

      const body = document.createElement('span');
      body.className = 'upcoming-body';

      const titleRow = document.createElement('span');
      titleRow.className = 'upcoming-title';
      const dot = document.createElement('span');
      dot.className = 'event-dot color-' + view.color;
      const titleText = document.createElement('span');
      titleText.className = 'upcoming-title-text';
      titleText.textContent = view.ev.title;
      titleRow.appendChild(dot);
      titleRow.appendChild(titleText);
      body.appendChild(titleRow);

      if (location) {
        const loc = document.createElement('span');
        loc.className = 'upcoming-location';
        loc.textContent = location;
        body.appendChild(loc);
      }

      button.appendChild(body);
      item.appendChild(button);
      fragment.appendChild(item);
    });
    el.upcomingList.appendChild(fragment);
  }

  function selectDateKey(key, options) {
    const parsed = parseDateKey(key);
    if (!parsed) {
      return;
    }
    state.selectedKey = parsed.key;
    state.viewYear = parsed.year;
    state.viewMonth = parsed.month - 1;
    renderAll();
    if (options && options.focus) {
      const cell = el.calendarGrid.querySelector(
        '.day-cell[data-date="' + parsed.key + '"]'
      );
      if (cell) {
        cell.focus();
      }
    }
  }

  function navigateMonth(delta) {
    const total = state.viewYear * 12 + state.viewMonth + delta;
    const year = Math.floor(total / 12);
    const month = ((total % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const parsed = parseDateKey(state.selectedKey);
    const day = Math.min(parsed ? parsed.day : 1, maxDay);
    state.viewYear = year;
    state.viewMonth = month;
    state.selectedKey = keyFromUTCDate(new Date(Date.UTC(year, month, day)));
    renderAll();
  }

  /* ---------- Event bindings ---------- */

  function bindEvents() {
    el.tokenForm.addEventListener('submit', handleTokenSubmit);

    el.timezoneToggle.addEventListener('click', function (event) {
      const button = event.target.closest('.tz-btn');
      if (!button) {
        return;
      }
      const timeZone = button.dataset.tz;
      if (!TIMEZONE_LABELS[timeZone] || timeZone === state.timezone) {
        return;
      }
      state.timezone = timeZone;
      updateTimezoneButtons();
      if (state.loaded) {
        renderAll();
      } else {
        renderHeader();
      }
    });

    el.logoutBtn.addEventListener('click', handleLogout);

    el.prevMonthBtn.addEventListener('click', function () {
      navigateMonth(-1);
    });
    el.nextMonthBtn.addEventListener('click', function () {
      navigateMonth(1);
    });
    el.todayBtn.addEventListener('click', function () {
      initTodayState();
      renderAll();
    });

    el.calendarGrid.addEventListener('click', function (event) {
      const cell = event.target.closest('.day-cell');
      if (!cell) {
        return;
      }
      const hadFocus = document.activeElement === cell;
      selectDateKey(cell.dataset.date, { focus: hadFocus });
    });

    el.calendarGrid.addEventListener('keydown', function (event) {
      const cell = event.target.closest('.day-cell');
      if (!cell) {
        return;
      }
      const key = cell.dataset.date;
      let targetKey = null;

      switch (event.key) {
        case 'ArrowLeft':
          targetKey = addDaysKey(key, -1);
          break;
        case 'ArrowRight':
          targetKey = addDaysKey(key, 1);
          break;
        case 'ArrowUp':
          targetKey = addDaysKey(key, -7);
          break;
        case 'ArrowDown':
          targetKey = addDaysKey(key, 7);
          break;
        case 'Home': {
          const dowMon = (weekdayForDateKey(key) + 6) % 7;
          targetKey = addDaysKey(key, -dowMon);
          break;
        }
        case 'End': {
          const dowMon = (weekdayForDateKey(key) + 6) % 7;
          targetKey = addDaysKey(key, 6 - dowMon);
          break;
        }
        case 'PageUp':
          targetKey = addMonthsKey(key, -1);
          break;
        case 'PageDown':
          targetKey = addMonthsKey(key, 1);
          break;
        default:
          return;
      }

      event.preventDefault();
      selectDateKey(targetKey, { focus: true });
    });

    el.upcomingList.addEventListener('click', function (event) {
      const button = event.target.closest('.upcoming-item');
      if (!button) {
        return;
      }
      selectDateKey(button.dataset.date, { focus: false });
    });
  }

  /* ---------- Init ---------- */

  function init() {
    cacheElements();
    bindEvents();
    initTodayState();
    updateTimezoneButtons();
    renderHeader();
    renderUpdatedAt();

    if (!hasWebCrypto()) {
      showTokenScreen('当前环境无法解密日程（请通过 HTTPS 打开）', 'error');
      return;
    }

    const urlToken = readTokenFromUrl();
    if (urlToken) {
      attemptAccess(urlToken);
      return;
    }

    const storedToken = readStoredToken();
    if (storedToken) {
      attemptAccess(storedToken);
      return;
    }

    showTokenScreen('', '');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
