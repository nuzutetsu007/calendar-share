'use strict';

(function () {
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const TIMEZONE_LABELS = {
    'Asia/Tokyo': '东京时间',
    'Asia/Shanghai': '上海时间',
  };

  const UPCOMING_LIMIT = 15;
  const DAY_CHIP_LIMIT = 2;

  const state = {
    locked: true,
    timezone: 'Asia/Tokyo',
    events: [],
    views: [],
    loaded: false,
    loading: false,
    error: null,
    viewYear: 2026,
    viewMonth: 11,
    selectedKey: '',
    passcode: '',
    submitting: false,
    loggingOut: false,
    lockoutUntil: 0,
    lockoutTimer: null,
    loadToken: 0,
  };

  const el = {};
  const formatterCache = new Map();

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

  /* ---------- DOM refs ---------- */

  function cacheElements() {
    el.lockScreen = document.getElementById('lock-screen');
    el.lockForm = document.getElementById('lock-form');
    el.passcodeInput = document.getElementById('passcode-input');
    el.passcodeSlots = document.getElementById('passcode-slots');
    el.lockMessage = document.getElementById('lock-message');
    el.lockMessageText = document.getElementById('lock-message-text');
    el.lockCountdown = document.getElementById('lock-countdown');
    el.keypad = document.getElementById('keypad');
    el.loginSubmit = document.getElementById('login-submit');

    el.app = document.getElementById('app');
    el.appMain = document.getElementById('app-main');
    el.headerSub = document.getElementById('header-sub');
    el.timezoneToggle = document.querySelector('.timezone-toggle');
    el.logoutBtn = document.getElementById('logout-btn');

    el.loadingState = document.getElementById('loading-state');
    el.errorState = document.getElementById('error-state');
    el.errorMessage = document.getElementById('error-message');
    el.retryBtn = document.getElementById('retry-btn');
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

  /* ---------- Lock screen ---------- */

  function setLockMessage(text, kind) {
    if (el.lockMessageText) {
      el.lockMessageText.textContent = text || '';
    } else {
      el.lockMessage.textContent = text || '';
    }
    if (el.lockCountdown) {
      el.lockCountdown.textContent = '';
    }
    el.lockMessage.className = 'lock-message' + (kind ? ' ' + kind : '');
  }

  function isLockedOut() {
    return state.lockoutUntil > Date.now();
  }

  function renderLockControls() {
    const lockedOut = isLockedOut();
    const disabled = lockedOut || state.submitting;
    el.passcodeInput.disabled = disabled;
    el.loginSubmit.disabled = disabled;
    const keys = el.keypad.querySelectorAll('button');
    keys.forEach(function (button) {
      button.disabled = disabled;
    });
    el.loginSubmit.textContent = state.submitting ? '验证中…' : '解锁';
  }

  function syncPasscodeUI() {
    if (el.passcodeInput.value !== state.passcode) {
      el.passcodeInput.value = state.passcode;
    }
    const slots = el.passcodeSlots.children;
    for (let i = 0; i < slots.length; i += 1) {
      if (i < state.passcode.length) {
        slots[i].classList.add('filled');
      } else {
        slots[i].classList.remove('filled');
      }
    }
    renderLockControls();
  }

  function focusPasscodeInput() {
    if (isLockedOut()) {
      return;
    }
    const finePointer =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: fine)').matches;
    if (finePointer) {
      try {
        el.passcodeInput.focus({ preventScroll: true });
      } catch (err) {
        el.passcodeInput.focus();
      }
    }
  }

  function showLockScreen(message, kind) {
    state.locked = true;
    state.passcode = '';
    state.submitting = false;
    el.app.hidden = true;
    el.lockScreen.hidden = false;
    setLockMessage(message || '', kind || '');
    syncPasscodeUI();
    focusPasscodeInput();
  }

  function clearTransientLockMessage() {
    if (!isLockedOut() && el.lockMessageText.textContent) {
      setLockMessage('', '');
    }
  }

  function handleDigit(digit) {
    if (isLockedOut() || state.submitting) {
      return;
    }
    if (state.passcode.length >= 6) {
      return;
    }
    state.passcode += digit;
    clearTransientLockMessage();
    syncPasscodeUI();
  }

  function handleDelete() {
    if (isLockedOut() || state.submitting) {
      return;
    }
    if (!state.passcode.length) {
      return;
    }
    state.passcode = state.passcode.slice(0, -1);
    clearTransientLockMessage();
    syncPasscodeUI();
  }

  function handleClear() {
    if (isLockedOut() || state.submitting) {
      return;
    }
    if (!state.passcode.length) {
      return;
    }
    state.passcode = '';
    clearTransientLockMessage();
    syncPasscodeUI();
  }

  function startLockout(seconds) {
    if (state.lockoutTimer) {
      clearInterval(state.lockoutTimer);
      state.lockoutTimer = null;
    }
    state.lockoutUntil = Date.now() + seconds * 1000;
    state.passcode = '';
    updateLockoutUI();
    state.lockoutTimer = setInterval(function () {
      if (!isLockedOut()) {
        endLockout();
      } else {
        updateLockoutUI();
      }
    }, 250);
  }

  function updateLockoutUI() {
    const remainingMs = state.lockoutUntil - Date.now();
    if (remainingMs <= 0) {
      endLockout();
      return;
    }
    const remainingSec = Math.ceil(remainingMs / 1000);
    const minutes = Math.max(1, Math.ceil(remainingSec / 60));
    const minsPart = Math.floor(remainingSec / 60);
    const secsPart = remainingSec % 60;

    el.lockMessageText.textContent =
      '错误次数过多，请 ' + minutes + ' 分钟后再试';
    el.lockCountdown.textContent =
      '（剩余 ' + pad2(minsPart) + ':' + pad2(secsPart) + '）';
    el.lockMessage.className = 'lock-message warn';
    syncPasscodeUI();
  }

  function resetLockout() {
    if (state.lockoutTimer) {
      clearInterval(state.lockoutTimer);
      state.lockoutTimer = null;
    }
    state.lockoutUntil = 0;
  }

  function endLockout() {
    resetLockout();
    setLockMessage('', '');
    syncPasscodeUI();
    focusPasscodeInput();
  }

  async function submitLogin() {
    if (state.submitting) {
      return;
    }
    if (isLockedOut()) {
      updateLockoutUI();
      return;
    }
    if (state.passcode.length !== 6) {
      setLockMessage('请输入 6 位数字暗号', 'info');
      focusPasscodeInput();
      return;
    }

    state.submitting = true;
    setLockMessage('', '');
    renderLockControls();

    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ code: state.passcode }),
      });

      if (response.status === 401) {
        state.submitting = false;
        state.passcode = '';
        setLockMessage('暗号错误，请重试', '');
        syncPasscodeUI();
        focusPasscodeInput();
        return;
      }

      if (response.status === 429) {
        state.submitting = false;
        let data = null;
        try {
          data = await response.json();
        } catch (err) {
          data = null;
        }
        const headerRetry = response.headers.get('Retry-After');
        const rawRetry =
          data && typeof data === 'object' && data.retryAfter != null
            ? Number(data.retryAfter)
            : Number(headerRetry);
        const seconds =
          Number.isFinite(rawRetry) && rawRetry > 0 ? Math.ceil(rawRetry) : 60;
        startLockout(seconds);
        return;
      }

      if (!response.ok) {
        state.submitting = false;
        setLockMessage('登录失败，请稍后重试', '');
        renderLockControls();
        return;
      }

      state.submitting = false;
      state.passcode = '';
      await onLoginSuccess();
    } catch (err) {
      state.submitting = false;
      setLockMessage('网络异常，请检查连接后重试', '');
      renderLockControls();
    }
  }

  async function onLoginSuccess() {
    resetLockout();
    state.locked = false;
    el.lockScreen.hidden = true;
    el.app.hidden = false;
    syncPasscodeUI();
    setLockMessage('', '');
    initTodayState();
    updateTimezoneButtons();
    renderHeader();
    await loadEvents();
  }

  /* ---------- Events loading / logout ---------- */

  function updateMainView() {
    if (state.loading) {
      el.loadingState.hidden = false;
      el.errorState.hidden = true;
      el.calendarContent.hidden = true;
      el.appMain.setAttribute('aria-busy', 'true');
      return;
    }
    if (state.error) {
      el.loadingState.hidden = true;
      el.errorState.hidden = false;
      el.calendarContent.hidden = true;
      el.errorMessage.textContent = state.error;
      el.appMain.setAttribute('aria-busy', 'false');
      return;
    }
    el.loadingState.hidden = true;
    el.errorState.hidden = true;
    el.calendarContent.hidden = !state.loaded;
    el.appMain.setAttribute('aria-busy', 'false');
  }

  async function loadEvents() {
    const token = state.loadToken + 1;
    state.loadToken = token;
    state.loading = true;
    state.loaded = false;
    state.error = null;
    state.events = [];
    state.views = [];
    updateMainView();

    try {
      const response = await fetch('/api/events', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });

      if (token !== state.loadToken || state.locked) {
        return;
      }

      if (response.status === 401) {
        state.loading = false;
        state.loaded = false;
        state.loadToken += 1;
        showLockScreen('登录已过期，请重新输入暗号', 'info');
        return;
      }

      if (!response.ok) {
        throw new Error('HTTP ' + response.status);
      }

      const data = await response.json();
      if (token !== state.loadToken || state.locked) {
        return;
      }
      if (!data || !Array.isArray(data.events)) {
        throw new Error('Invalid events payload');
      }

      state.events = normalizeEvents(data.events);
      state.loading = false;
      state.loaded = true;
      state.error = null;
      updateMainView();
      renderAll();
    } catch (err) {
      if (token !== state.loadToken || state.locked) {
        return;
      }
      state.loading = false;
      state.loaded = false;
      state.error = '加载日程失败，请重试';
      updateMainView();
    }
  }

  async function handleLogout() {
    if (state.loggingOut) {
      return;
    }
    state.loggingOut = true;
    state.loadToken += 1;
    el.logoutBtn.disabled = true;
    el.logoutBtn.textContent = '退出中…';

    try {
      await fetch('/api/logout', {
        method: 'POST',
        credentials: 'same-origin',
      });
    } catch (err) {
      /* Ignore network errors: still return to the lock screen. */
    } finally {
      state.loggingOut = false;
      el.logoutBtn.disabled = false;
      el.logoutBtn.textContent = '退出';
      state.events = [];
      state.views = [];
      state.loaded = false;
      state.loading = false;
      state.error = null;
      resetLockout();
      updateMainView();
      showLockScreen('', '');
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

  function renderAll() {
    const timeZone = state.timezone;
    const now = new Date();
    updateTimezoneButtons();
    renderHeader();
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
    el.lockForm.addEventListener('submit', function (event) {
      event.preventDefault();
      submitLogin();
    });

    el.passcodeInput.addEventListener('input', function () {
      if (isLockedOut() || state.submitting) {
        syncPasscodeUI();
        return;
      }
      const cleaned = el.passcodeInput.value.replace(/\D/g, '').slice(0, 6);
      if (el.passcodeInput.value !== cleaned) {
        el.passcodeInput.value = cleaned;
      }
      if (state.passcode !== cleaned) {
        state.passcode = cleaned;
        clearTransientLockMessage();
        const slots = el.passcodeSlots.children;
        for (let i = 0; i < slots.length; i += 1) {
          if (i < state.passcode.length) {
            slots[i].classList.add('filled');
          } else {
            slots[i].classList.remove('filled');
          }
        }
      }
    });

    el.keypad.addEventListener('click', function (event) {
      const button = event.target.closest('button');
      if (!button || button.disabled) {
        return;
      }
      if (button.dataset.digit != null) {
        handleDigit(button.dataset.digit);
      } else if (button.dataset.action === 'clear') {
        handleClear();
      } else if (button.dataset.action === 'delete') {
        handleDelete();
      }
    });

    el.passcodeSlots.addEventListener('click', function () {
      focusPasscodeInput();
    });

    document.addEventListener('keydown', function (event) {
      if (!state.locked) {
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (state.submitting || isLockedOut()) {
        return;
      }

      const target = event.target;
      const inInput = target === el.passcodeInput;

      if (event.key.length === 1 && event.key >= '0' && event.key <= '9') {
        if (inInput) {
          return;
        }
        event.preventDefault();
        handleDigit(event.key);
        return;
      }
      if (event.key === 'Backspace') {
        if (inInput) {
          return;
        }
        event.preventDefault();
        handleDelete();
        return;
      }
      if (event.key === 'Delete') {
        if (inInput) {
          return;
        }
        event.preventDefault();
        handleClear();
        return;
      }
      if (event.key === 'Enter') {
        if (inInput) {
          return;
        }
        if (target && target.tagName === 'BUTTON') {
          return;
        }
        event.preventDefault();
        submitLogin();
      }
    });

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
    el.retryBtn.addEventListener('click', loadEvents);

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
    showLockScreen('', '');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
