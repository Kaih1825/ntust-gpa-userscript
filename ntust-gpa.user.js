// ==UserScript==
// @name         NTUST 課程查詢 GPA 分佈
// @namespace    https://github.com/Kaih1825/ntust-gpa-userscript
// @homepageURL  https://github.com/Kaih1825/ntust-gpa-userscript
// @updateURL    https://raw.githubusercontent.com/Kaih1825/ntust-gpa-userscript/main/ntust-gpa.user.js
// @downloadURL  https://raw.githubusercontent.com/Kaih1825/ntust-gpa-userscript/main/ntust-gpa.user.js
// @version      4.8.1
// @license      MIT
// @description  在台科大課程查詢系統顯示 myNTUST 歷年成績分佈與平均 GPA，支援免 API 跨分頁通訊、官方 API、表格 GPA 欄與整頁查詢、排序、同教師篩選、人數/百分比切換、班級課表常用條件記憶與一鍵帶入、外語課程基礎/中階/進階英文篩選，並在班級課表補上大綱按鈕
// @match        https://querycourse.ntust.edu.tw/*
// @match        https://myntust.com/*
// @connect      myntust.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const SITE = 'https://myntust.com';
  const API_BASE = SITE + '/api/v1';
  const IS_MYNTUST = location.hostname === 'myntust.com' || location.hostname.endsWith('.myntust.com');
  const CACHE_TTL = 7 * 24 * 3600 * 1000;   // 成績資料快取 7 天
  const EMPTY_CACHE_TTL = 24 * 3600 * 1000; // 無資料快取 1 天
  const GRADES = ['A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D', 'E', 'X'];
  const CODE_RE = /\b(?:[A-Z]{2,4}|\d[A-Z])[0-9G]\d[0-9A-Z]{2}\d{2,3}[A-Z]?\b/;
  const RPC_ACK_TIMEOUT = 1000;
  const RPC_RES_TIMEOUT = 28000;
  const IFRAME_MAIN_TIMEOUT = 22000;
  const IFRAME_IDLE_TIMEOUT = 8000;
  const RATE_LIMIT_COOLDOWN = 60 * 1000;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fmtSem = s => (s.length >= 4 ? s.slice(0, -1) + '-' + s.slice(-1) : s);

  // ---------- 清掉舊版留下的資料（僅執行一次） ----------
  if (!GM_getValue('migratedV4', false)) {
    ['sessionJwt', 'debugCanvas', 'debugWebGL', 'debugFp', 'debugNonce', 'debugSig']
      .forEach(k => GM_deleteValue(k));
    GM_listValues().filter(k => k.startsWith('c2:')).forEach(k => GM_deleteValue(k));
    GM_setValue('migratedV4', true);
  }

  // ---------- Token ----------
  const getToken = () => (GM_getValue('apiToken', '') || '').trim();
  function askToken() {
    const t = prompt(
      '貼上 myNTUST API Token（留空 = 移除）\n' +
      '申請：從 myNTUST 首頁進入 API 頁面（直接開網址或重新整理會 404），需先驗證信箱與學號',
      getToken()
    );
    if (t === null) return false;
    if (t.trim()) GM_setValue('apiToken', t.trim()); else GM_deleteValue('apiToken');
    clearCache();
    return true;
  }
  function clearCache() {
    GM_listValues().filter(k => k.startsWith('c:')).forEach(k => GM_deleteValue(k));
  }
  GM_registerMenuCommand('設定 myNTUST API Token', askToken);
  GM_registerMenuCommand('清除 GPA 快取', () => { clearCache(); alert('已清除快取'); });

  // ---------- 錯誤 ----------
  // kind: NO_TOKEN、TOKEN（無效/未驗證）、LIMIT、NET、OTHER
  class GpaError extends Error {
    constructor(kind, message) { super(message); this.kind = kind; }
  }

  // ---------- 官方 API ----------
  function parseApiResponse(status, text, hasToken) {
    let body = null;
    try { body = JSON.parse(text); } catch (e) { /* ignore */ }
    if (status === 200 && body && body.success) return body;
    if (status === 204 || status === 404) return null;
    if (!hasToken && (status === 401 || status === 403)) {
      throw new GpaError('NO_TOKEN', '尚未設定 API Token');
    }
    const code = (body && body.code) || '';
    if (status === 401 || status === 403) {
      if (!body && status === 403 && /<html|cloudflare|cf-/i.test(text || '')) {
        throw new GpaError('OTHER', '被防護機制阻擋（HTTP 403），請開啟 myNTUST 分頁後重試');
      }
      const why = code === 'EMAIL_VERIFICATION_REQUIRED' ? '信箱尚未驗證'
        : code === 'STUDENT_VERIFICATION_REQUIRED' ? '學號尚未驗證（審核中）'
        : 'Token 無效或已停用';
      throw new GpaError('TOKEN', why);
    }
    if (status === 429) {
      rateLimitUntil = Date.now() + RATE_LIMIT_COOLDOWN;
      throw new GpaError('LIMIT', 'API 請求太頻繁（每分鐘 120 次、每小時 600 次），請約 60 秒後再試');
    }
    throw new GpaError('OTHER', (body && body.message) || ('HTTP ' + status));
  }

  let rateLimitUntil = 0;

  function gmGet(path) {
    return new Promise((resolve, reject) => {
      const token = getToken();
      if (!token) return reject(new GpaError('NO_TOKEN', '尚未設定 API Token'));
      const waitSec = Math.ceil((rateLimitUntil - Date.now()) / 1000);
      if (waitSec > 0) {
        return reject(new GpaError('LIMIT', `API 限流冷卻中，請約 ${waitSec} 秒後再試`));
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: API_BASE + path,
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        timeout: 15000,
        onload(res) {
          try { resolve(parseApiResponse(res.status, res.responseText, true)); }
          catch (e) { reject(e); }
        },
        onerror: () => reject(new GpaError('NET', '網路錯誤')),
        ontimeout: () => reject(new GpaError('NET', '請求逾時')),
      });
    });
  }

  // ---------- 跨分頁通訊（由 myNTUST 分頁免 API 代抓資料）----------
  const canUseRpc = () => typeof GM_addValueChangeListener === 'function';
  const removeListener = id => {
    if (id != null && typeof GM_removeValueChangeListener === 'function') {
      try { GM_removeValueChangeListener(id); } catch (e) { /* ignore */ }
    }
  };
  const IFRAME_PREFIX = 'ngpa-rpc:';

  function initMyntustIframeHook() {
    const rpcId = window.name.slice(IFRAME_PREFIX.length);
    const send = (type, payload) => {
      try { window.parent.postMessage({ source: 'ngpa-iframe', rpcId, type, ...payload }, SITE); }
      catch (e) { /* ignore */ }
    };
    if (location.pathname.startsWith('/login')) {
      send('auth', {});
      return;
    }
    const sc = document.createElement('script');
    sc.textContent = '(' + function (id, site) {
      var sendMsg = function (type, data) {
        try { window.parent.postMessage(Object.assign({ source: 'ngpa-iframe', rpcId: id, type: type }, data), site); }
        catch (e) {}
      };
      var parseRate = function (val) {
        if (val == null || val === '') return null;
        var n = Number(val);
        return isFinite(n) && n >= 0 ? Math.floor(n) : null;
      };
      var handle = function (url, status, text, rateRemaining) {
        if (!url) return;
        var extra = rateRemaining !== null ? { rateRemaining: rateRemaining } : {};
        var mCourse = url.match(/\/api\/courses\/([^/?#]+)(?:[?#]|$)/);
        if (mCourse) {
          sendMsg('course', Object.assign({ code: decodeURIComponent(mCourse[1]), status: status, text: text }, extra));
          return;
        }
        var mGrade = url.match(/\/api\/grades\/([^/?#]+)\/(\d{3,4}[12])(?:[?#]|$)/);
        if (mGrade) {
          sendMsg('grade', Object.assign({ code: decodeURIComponent(mGrade[1]), sem: mGrade[2], status: status, text: text }, extra));
        }
      };
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this._ngpaUrl = typeof url === 'string' ? url : String(url || '');
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        xhr.addEventListener('load', function () {
          var isEmptyStatus = xhr.status === 204 || xhr.status === 404;
          var text = (xhr.responseType === '' || xhr.responseType === 'text')
            ? xhr.responseText
            : (xhr.responseType === 'json' && xhr.response != null ? JSON.stringify(xhr.response) : (isEmptyStatus ? '' : null));
          var rate = null;
          try { rate = parseRate(xhr.getResponseHeader && xhr.getResponseHeader('x-ratelimit-remaining')); } catch (e) {}
          if (text !== null) handle(xhr._ngpaUrl, xhr.status, text, rate);
        });
        xhr.addEventListener('error', function () { handle(xhr._ngpaUrl, 0, '', null); });
        xhr.addEventListener('timeout', function () { handle(xhr._ngpaUrl, 0, '', null); });
        return origSend.apply(this, arguments);
      };
      var origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function (input) {
          var url = typeof input === 'string' ? input : (input && (input.url || input.href)) || '';
          return origFetch.apply(this, arguments).then(function (res) {
            if (/\/api\/(courses|grades)\//.test(url)) {
              var rate = null;
              try { rate = parseRate(res.headers && res.headers.get && res.headers.get('x-ratelimit-remaining')); } catch (e) {}
              res.clone().text()
                .then(function (text) { handle(url, res.status, text, rate); })
                .catch(function () { handle(url, 0, '', rate); });
            }
            return res;
          }, function (err) {
            if (/\/api\/(courses|grades)\//.test(url)) {
              handle(url, 0, '', null);
            }
            throw err;
          });
        };
      }
    } + ')(' + JSON.stringify(rpcId) + ',' + JSON.stringify(SITE) + ');';
    (document.head || document.documentElement).appendChild(sc);
    sc.remove();
  }

  function parseWebGrades(raw) {
    if (!raw) return null;
    let g = raw.grades;
    if (typeof g === 'string') {
      try { g = JSON.parse(g); } catch (e) { return null; }
    }
    if (!g || typeof g !== 'object') return null;
    const dist = Object.fromEntries(GRADES.map(k => [k, Number(g[k]) || 0]));
    const total = Number(raw.total) || GRADES.reduce((a, k) => a + dist[k], 0);
    if (!total) return null;
    return { grade_distribution: dist, total_students: total, gpa: Number(raw.GPA) };
  }

  function fetchCourseViaIframe(code) {
    return new Promise((resolve, reject) => {
      const rpcId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const iframe = document.createElement('iframe');
      iframe.name = IFRAME_PREFIX + rpcId;
      iframe.style.cssText = 'position:fixed;width:1px;height:1px;left:-9999px;top:-9999px;opacity:0;pointer-events:none;border:0;';

      let settled = false;
      let courseDone = false;
      let expectedSems = [];
      const lecturerBySem = {};
      const gradeMap = new Map();
      const receivedSems = new Set();
      const failedSems = new Map(); // sem -> status（重試成功時會清除）
      let minRateRemaining = null;
      const trackRate = d => {
        if (Number.isFinite(d.rateRemaining) && d.rateRemaining >= 0) {
          minRateRemaining = minRateRemaining === null ? d.rateRemaining : Math.min(minRateRemaining, d.rateRemaining);
        }
      };
      let mainTimer = null;
      let settleTimer = null;

      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(mainTimer);
        clearTimeout(settleTimer);
        window.removeEventListener('message', onMsg);
        iframe.remove();
        fn(val);
      };

      const buildResult = () => {
        const semesters = expectedSems
          .map(sem => {
            const g = gradeMap.get(sem);
            return g ? { ...g, semester: sem, lecturer: lecturerBySem[sem] || '' } : null;
          })
          .filter(Boolean)
          .sort((a, b) => a.semester.localeCompare(b.semester));
        return minRateRemaining !== null
          ? { semesters, via: 'web', rateRemaining: minRateRemaining }
          : { semesters, via: 'web' };
      };

      const formatFailure = (failedEntries, missingSems) => {
        const parts = failedEntries.map(([sem, st]) => {
          const reason = st === 0 ? '連線錯誤' : st === 200 ? '回應異常' : `HTTP ${st}`;
          return `${fmtSem(sem)} ${reason}`;
        });
        if (missingSems.length) {
          parts.push(`${missingSems.map(fmtSem).join('、')} 逾時`);
        }
        return parts.join('、');
      };

      // 只有「全部預期學期都正常回應（200、204 或 404）」才視為完整結果（含真正的無資料）；
      // 逾時、429 或任何其他錯誤絕不能被當成「無資料」寫進快取
      const finishWithOutcome = () => {
        if (!courseDone) {
          finish(reject, new GpaError('NET', 'myNTUST 分頁載入逾時'));
          return;
        }
        if (expectedSems.length === 0) {
          finish(resolve, { semesters: [], via: 'web' });
          return;
        }
        const missingSems = expectedSems.filter(s => !receivedSems.has(s));
        const failedEntries = expectedSems.filter(s => failedSems.has(s)).map(s => [s, failedSems.get(s)]);
        const sawRateLimit = failedEntries.some(([, st]) => st === 429);
        const lastErrorStatus = failedEntries.length ? failedEntries[failedEntries.length - 1][1] : 0;
        const incomplete = failedEntries.length > 0 || missingSems.length > 0;
        if (incomplete) {
          if (gradeMap.size === 0) {
            if (sawRateLimit) {
              finish(reject, new GpaError('LIMIT', 'myNTUST 請求太頻繁（HTTP 429），請稍後再試'));
            } else if (missingSems.length > 0 && failedEntries.length === 0) {
              finish(reject, new GpaError('NET', 'myNTUST 成績載入逾時，請稍後重試'));
            } else {
              const suffix = lastErrorStatus ? `（HTTP ${lastErrorStatus}）` : '';
              finish(reject, new GpaError('NET', `myNTUST 成績載入失敗${suffix}，請稍後重試`));
            }
            return;
          }
          finish(resolve, { ...buildResult(), partial: true, partialDetail: formatFailure(failedEntries, missingSems) });
          return;
        }
        finish(resolve, buildResult());
      };

      const resetIdleTimer = () => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          finishWithOutcome();
        }, IFRAME_IDLE_TIMEOUT);
      };

      const maybeComplete = () => {
        if (!courseDone) return;
        if (expectedSems.every(s => receivedSems.has(s))) {
          finishWithOutcome();
        }
      };

      const upperCode = String(code).toUpperCase();
      const onMsg = e => {
        if (e.origin !== SITE) return;
        const d = e.data;
        if (!d || d.source !== 'ngpa-iframe' || d.rpcId !== rpcId) return;

        if (d.type === 'auth') {
          finish(reject, new GpaError('LOGIN', 'myNTUST 尚未登入，請先在 myNTUST 分頁登入後重試'));
          return;
        }
        if (d.code && String(d.code).toUpperCase() !== upperCode) return;

        if (d.type === 'course') {
          trackRate(d);
          if (d.status === 401 || d.status === 403) {
            finish(reject, new GpaError('LOGIN', 'myNTUST 尚未登入，請先在 myNTUST 分頁登入後重試'));
            return;
          }
          if (d.status === 429) {
            finish(reject, new GpaError('LIMIT', 'myNTUST 請求太頻繁（HTTP 429），請稍後再試'));
            return;
          }
          if (d.status === 204 || d.status === 404) {
            finish(resolve, minRateRemaining !== null
              ? { semesters: [], via: 'web', rateRemaining: minRateRemaining }
              : { semesters: [], via: 'web' });
            return;
          }
          if (d.status === 0) {
            finish(reject, new GpaError('NET', 'myNTUST 連線失敗，請稍後重試'));
            return;
          }
          let body = null;
          try { body = JSON.parse(d.text); } catch (err) { /* ignore */ }
          if (d.status !== 200 || !body || !body.success) {
            finish(reject, new GpaError('OTHER', (body && body.message) || ('HTTP ' + d.status)));
            return;
          }
          const rows = Array.isArray(body.data) ? body.data : [];
          rows.forEach(o => {
            const sem = String(o.semester || '');
            if (!/^\d{3,4}[12]$/.test(sem)) return;
            if (!lecturerBySem[sem]) lecturerBySem[sem] = o.lecturer || '';
          });
          expectedSems = [...new Set(rows.map(o => String(o.semester || '')).filter(s => /^\d{3,4}[12]$/.test(s)))];
          courseDone = true;
          resetIdleTimer();
          maybeComplete();
          return;
        }
        if (d.type === 'grade') {
          trackRate(d);
          if (d.status === 401 || d.status === 403) {
            finish(reject, new GpaError('LOGIN', 'myNTUST 尚未登入，請先在 myNTUST 分頁登入後重試'));
            return;
          }
          if (d.status === 429) {
            failedSems.set(d.sem, 429);
          } else if (d.status === 200) {
            let body = null;
            let jsonOk = false;
            try { body = JSON.parse(d.text); jsonOk = true; } catch (err) { /* ignore */ }
            if (!jsonOk || (body && body.success === false)) {
              failedSems.set(d.sem, 200);
            } else {
              failedSems.delete(d.sem);
              const parsed = parseWebGrades(body);
              if (parsed) gradeMap.set(d.sem, parsed);
            }
          } else if (d.status === 204 || d.status === 404) {
            failedSems.delete(d.sem);
          } else {
            failedSems.set(d.sem, d.status || 0);
          }
          receivedSems.add(d.sem);
          if (courseDone) resetIdleTimer();
          maybeComplete();
        }
      };

      window.addEventListener('message', onMsg);
      mainTimer = setTimeout(() => {
        finishWithOutcome();
      }, IFRAME_MAIN_TIMEOUT);

      iframe.src = SITE + '/courses/' + encodeURIComponent(code);
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  function initMyntustWorker() {
    if (window !== window.top && window.name.startsWith(IFRAME_PREFIX)) {
      initMyntustIframeHook();
      return;
    }
    const TAB_ID = Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
    const registerTab = () => GM_setValue('b:tab', TAB_ID);
    const unregisterTab = () => {
      if (GM_getValue('b:tab', '') === TAB_ID) GM_deleteValue('b:tab');
    };
    registerTab();
    window.addEventListener('focus', registerTab);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') registerTab();
    });
    window.addEventListener('pagehide', unregisterTab);
    window.addEventListener('beforeunload', unregisterTab);

    if (!canUseRpc()) return;
    const cancelledIds = new Set();
    GM_addValueChangeListener('rpc:cancel', (name, oldVal, msg, remote) => {
      if (!remote || !msg || !msg.id) return;
      cancelledIds.add(msg.id);
      if (cancelledIds.size > 100) cancelledIds.delete(cancelledIds.values().next().value);
    });
    let workerChain = Promise.resolve();
    GM_addValueChangeListener('rpc:req', (name, oldVal, req, remote) => {
      if (!remote || !req || !req.id || !req.code) return;
      if (req.target && req.target !== '*' && req.target !== TAB_ID) return;
      if (req.target === '*') registerTab();
      GM_setValue('rpc:ack:' + req.id, TAB_ID);
      const task = workerChain.then(() => {
        if (cancelledIds.has(req.id)) return null;
        if (req.t && req.timeout && Date.now() - req.t > req.timeout - 1500) return null;
        return fetchCourseViaIframe(req.code);
      });
      workerChain = task.catch(() => {});
      task.then(
        data => {
          if (data === null || cancelledIds.has(req.id)) return;
          GM_setValue('rpc:res:' + req.id, { ok: true, data });
        },
        err => {
          if (cancelledIds.has(req.id)) return;
          GM_setValue('rpc:res:' + req.id, {
            ok: false,
            kind: (err && err.kind) || 'OTHER',
            message: (err && err.message) || '未知錯誤',
          });
        }
      );
    });
  }

  if (IS_MYNTUST) {
    initMyntustWorker();
    return;
  }

  let rpcSeq = 0;
  let rpcSendChain = Promise.resolve();

  function rpcCourseOnce(code, target) {
    return new Promise((resolve, reject) => {
      const id = (++rpcSeq) + '-' + Math.random().toString(36).slice(2, 8) + '-' + Date.now().toString(36);
      const ackKey = 'rpc:ack:' + id;
      const resKey = 'rpc:res:' + id;
      let acked = false;
      let settled = false;
      let ackTimer = null;
      let resTimer = null;
      let ackListener = null;
      let resListener = null;
      let releaseAck = null;

      const cleanup = () => {
        clearTimeout(ackTimer);
        clearTimeout(resTimer);
        removeListener(ackListener);
        removeListener(resListener);
        GM_deleteValue(ackKey);
        GM_deleteValue(resKey);
        if (releaseAck) { releaseAck(); releaseAck = null; }
      };
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };
      const markAcked = () => {
        if (acked) return;
        acked = true;
        clearTimeout(ackTimer);
        if (releaseAck) { releaseAck(); releaseAck = null; }
      };

      ackListener = GM_addValueChangeListener(ackKey, (n, o, v, remote) => {
        if (remote && v) markAcked();
      });
      resListener = GM_addValueChangeListener(resKey, (n, o, res, remote) => {
        if (!remote || !res) return;
        markAcked();
        if (res.ok) done(resolve, res.data);
        else done(reject, new GpaError(res.kind || 'OTHER', res.message || '未知錯誤'));
      });

      const prev = rpcSendChain;
      let nextRelease;
      rpcSendChain = new Promise(r => { nextRelease = r; });
      prev.then(() => {
        if (settled) { nextRelease(); return; }
        releaseAck = nextRelease;
        ackTimer = setTimeout(() => {
          if (!acked) done(reject, new GpaError('RPC_NO_TAB', 'myNTUST 分頁無回應'));
        }, RPC_ACK_TIMEOUT);
        resTimer = setTimeout(() => {
          GM_setValue('rpc:cancel', { id, t: Date.now() });
          done(reject, new GpaError('NET', 'myNTUST 分頁請求逾時'));
        }, RPC_RES_TIMEOUT);
        GM_setValue('rpc:req', { id, code, target, t: Date.now(), timeout: RPC_RES_TIMEOUT });
      });
    });
  }

  let autoBgTab = null;
  let openingBgTab = null;

  function ensureBackgroundTab() {
    const existing = GM_getValue('b:tab', '');
    if (existing) return Promise.resolve(existing);
    if (typeof GM_openInTab !== 'function' || !canUseRpc()) {
      return Promise.reject(new GpaError('NO_TOKEN', '無法自動開啟背景分頁，請設定 API Token 或手動開啟 myNTUST'));
    }
    if (openingBgTab) return openingBgTab;

    openingBgTab = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let listener = null;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        removeListener(listener);
        openingBgTab = null;
        fn(val);
      };
      listener = GM_addValueChangeListener('b:tab', (n, o, v, remote) => {
        if (remote && v) done(resolve, v);
      });
      timer = setTimeout(() => {
        done(reject, new GpaError('NO_TOKEN', '背景開啟 myNTUST 分頁逾時，請手動開啟並登入 myNTUST'));
      }, 10000);

      const openingLock = GM_getValue('b:opening', 0);
      const alreadyHasBg = (autoBgTab && !autoBgTab.closed) || (Date.now() - openingLock < 10000);
      if (!alreadyHasBg) {
        GM_setValue('b:opening', Date.now());
        autoBgTab = GM_openInTab(SITE + '/', { active: false, insert: true });
        if (autoBgTab) {
          autoBgTab.onclose = () => { autoBgTab = null; };
        }
      }
      const now = GM_getValue('b:tab', '');
      if (now) done(resolve, now);
    });
    return openingBgTab;
  }

  async function rpcGetCourse(code) {
    const target = canUseRpc() ? GM_getValue('b:tab', '') : '';
    if (!target) throw new GpaError('RPC_NO_TAB', '未開啟 myNTUST 分頁');
    try {
      return await rpcCourseOnce(code, target);
    } catch (e) {
      if (e.kind !== 'RPC_NO_TAB') throw e;
      try {
        return await rpcCourseOnce(code, '*');
      } catch (e2) {
        if (e2.kind === 'RPC_NO_TAB' && GM_getValue('b:tab', '') === target) {
          GM_deleteValue('b:tab');
        }
        throw e2;
      }
    }
  }

  function parseGrades(resp) {
    const d = resp && resp.data;
    const g = d && d.grade_distribution;
    if (!g) return null;
    const dist = Object.fromEntries(GRADES.map(k => [k, Number(g[k]) || 0]));
    const total = Number(d.total_students) || GRADES.reduce((a, k) => a + dist[k], 0);
    if (!total) return null;
    return { grade_distribution: dist, total_students: total, gpa: Number(d.gpa) };
  }

  async function fetchHistoryViaApi(code) {
    const course = await gmGet('/courses/' + encodeURIComponent(code));
    if (!course) return { semesters: [], via: 'api' };
    const lecturerBySem = {};
    ((course && course.data) || []).forEach(o => { lecturerBySem[String(o.semester)] = o.lecturer || ''; });
    const sems = ((course && course.summary && course.summary.available_semesters) || Object.keys(lecturerBySem))
      .map(String).filter(s => /^\d{3,4}[12]$/.test(s));
    const failedNotes = [];
    let lastErr = null;
    const results = await Promise.all(sems.map(sem =>
      gmGet('/grades/' + encodeURIComponent(code) + '/' + sem)
        .then(parseGrades)
        .catch(e => {
          if (e.kind !== 'OTHER' && e.kind !== 'NET') throw e;
          failedNotes.push(`${fmtSem(sem)} ${e.message || '載入失敗'}`);
          lastErr = e;
          return null;
        })
        .then(g => g && { ...g, semester: sem, lecturer: lecturerBySem[sem] || '' })
    ));
    const semesters = results.filter(Boolean).sort((a, b) => a.semester.localeCompare(b.semester));
    if (failedNotes.length > 0) {
      if (!semesters.length) throw lastErr || new GpaError('NET', '成績載入失敗，請稍後重試');
      return { semesters, via: 'api', partial: true, partialDetail: failedNotes.join('、') };
    }
    return { semesters, via: 'api' };
  }

  function getCachedEntry(code) {
    const cached = GM_getValue('c:' + code, null);
    if (!cached || (cached.v !== 2 && cached.v !== 3) || !cached.d) return null;
    const isEmpty = !cached.d.semesters || !cached.d.semesters.length;
    // 自動失效舊版 v2 的空結果快取，避免先前因逾時被誤存的「無資料」卡住
    if (cached.v === 2 && isEmpty) return null;
    const ttl = isEmpty ? EMPTY_CACHE_TTL : CACHE_TTL;
    return (Date.now() - cached.t < ttl) ? cached : null;
  }

  function getCachedHistory(code) {
    const entry = getCachedEntry(code);
    return entry ? entry.d : null;
  }

  const inFlight = new Map();

  function syncTableCells(code, d) {
    document.querySelectorAll('.ngpa-gpa-td').forEach(cell => {
      if (cell.dataset.code === code) showGpaResult(cell, code, d);
    });
  }

  async function getHistory(code, opts = {}) {
    const force = !!opts.force;
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;

    if (!force) {
      const entry = getCachedEntry(code);
      if (entry) return { ...entry.d, cachedAt: entry.t, fromCache: true };
    }

    if (inFlight.has(code)) return inFlight.get(code);

    const promise = (async () => {
      let d = null;
      try {
        d = await rpcGetCourse(code);
      } catch (e) {
        if (e.kind === 'RPC_NO_TAB') {
          if (getToken()) {
            d = await fetchHistoryViaApi(code);
          } else {
            if (onStatus) onStatus('正在背景開啟 myNTUST 分頁…');
            await ensureBackgroundTab();
            if (onStatus) onStatus(`載入 ${code} 歷年成績中…`);
            d = await rpcGetCourse(code);
          }
        } else if (e.kind === 'LOGIN' && getToken()) {
          d = await fetchHistoryViaApi(code);
        } else {
          throw e;
        }
      }
      const { rateRemaining, ...cacheData } = d;
      const now = Date.now();
      if (!cacheData.partial) {
        GM_setValue('c:' + code, { v: 3, t: now, d: cacheData });
      }
      syncTableCells(code, cacheData);
      return {
        ...cacheData,
        cachedAt: cacheData.partial ? 0 : now,
        fromCache: false,
        ...(Number.isFinite(rateRemaining) ? { rateRemaining } : {}),
      };
    })();

    inFlight.set(code, promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(code);
    }
  }

  // ---------- 計算 ----------
  function aggregate(list) {
    const dist = Object.fromEntries(GRADES.map(g => [g, 0]));
    let total = 0, gpaTotal = 0, wsum = 0;
    list.forEach(s => {
      GRADES.forEach(g => { dist[g] += s.grade_distribution[g] || 0; });
      const n = Number(s.total_students) || 0;
      total += n;
      if (Number.isFinite(s.gpa) && n > 0) {
        wsum += s.gpa * n;
        gpaTotal += n;
      }
    });
    return { dist, total, gpa: gpaTotal ? wsum / gpaTotal : null };
  }

  function calcStats(dist, total) {
    if (!total) return { aPlus: 0, aAll: 0, fail: 0 };
    const aPlus = (dist['A+'] || 0) / total * 100;
    const aAll = ((dist['A+'] || 0) + (dist['A'] || 0) + (dist['A-'] || 0)) / total * 100;
    const fail = ((dist['D'] || 0) + (dist['E'] || 0) + (dist['X'] || 0)) / total * 100;
    return { aPlus, aAll, fail };
  }

  function fmtAge(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    if (diff < 60 * 1000) return '剛剛更新';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `快取於 ${mins} 分鐘前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `快取於 ${hrs} 小時前`;
    const days = Math.floor(hrs / 24);
    return `快取於 ${days} 天前`;
  }

  function gpaColor(g) {
    if (g == null || !Number.isFinite(g)) return '#9e9e9e';
    if (g >= 4.0) return '#2e7d32';
    if (g >= 3.7) return '#558b2f';
    if (g >= 3.3) return '#f9a825';
    if (g >= 3.0) return '#ef6c00';
    return '#c62828';
  }
  const fmtGpa = g => (g == null || !Number.isFinite(g) ? '—' : g.toFixed(2));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- 圖表 (SVG) ----------
  let chartMode = GM_getValue('chartMode', 'count'); // 'count' | 'pct'

  function barChart(dist, total, mode) {
    const isPct = mode === 'pct';
    const W = 520, H = 170, padL = 34, padB = 22, padT = 16;
    const rawVals = GRADES.map(g => isPct ? (total ? dist[g] / total * 100 : 0) : dist[g]);
    const max = Math.max(isPct ? 10 : 1, ...rawVals);
    const bw = (W - padL) / GRADES.length;
    let s = `<svg viewBox="0 0 ${W} ${H}" class="ngpa-svg" role="img" aria-label="成績分佈">`;
    for (let i = 0; i <= 4; i++) {
      const y = padT + (H - padT - padB) * (1 - i / 4);
      const tick = max * i / 4;
      s += `<line x1="${padL}" x2="${W}" y1="${y}" y2="${y}" stroke="#e0e0e0"/>`;
      s += `<text x="${padL - 4}" y="${y + 3}" text-anchor="end" class="ngpa-axis">${isPct ? Math.round(tick) + '%' : Math.round(tick)}</text>`;
    }
    GRADES.forEach((g, i) => {
      const count = dist[g];
      const v = rawVals[i];
      const h = (H - padT - padB) * v / max;
      const x = padL + i * bw + bw * 0.15;
      const y = H - padB - h;
      const pct = total ? (count / total * 100).toFixed(1) : '0.0';
      const col = g.startsWith('A') ? '#2e7d32' : g.startsWith('B') ? '#1976d2' : g.startsWith('C') ? '#f9a825' : '#c62828';
      const label = isPct ? (v >= 10 ? Math.round(v) + '%' : v.toFixed(1) + '%') : String(count);
      s += `<rect x="${x}" y="${y}" width="${bw * 0.7}" height="${h}" fill="${col}" rx="2"><title>${g}: ${count} 人 (${pct}%)</title></rect>`;
      if (count) s += `<text x="${x + bw * 0.35}" y="${y - 3}" text-anchor="middle" class="ngpa-val">${label}</text>`;
      s += `<text x="${x + bw * 0.35}" y="${H - 6}" text-anchor="middle" class="ngpa-axis">${g}</text>`;
    });
    return s + '</svg>';
  }

  function trendChart(sems) {
    sems = sems.filter(s => Number.isFinite(s.gpa));
    if (sems.length < 2) return '';
    const W = 520, H = 120, padL = 36, padR = 24, padT = 18, padB = 22, innerL = 20;
    const vals = sems.map(s => s.gpa);
    const lo = Math.max(0, Math.floor((Math.min(...vals) - 0.2) * 10) / 10);
    const hi = Math.min(4.3, Math.ceil((Math.max(...vals) + 0.1) * 10) / 10);
    const X = i => (padL + innerL) + (W - padL - innerL - padR) * (i / (sems.length - 1));
    const Y = v => padT + (H - padT - padB) * (1 - (v - lo) / ((hi - lo) || 1));
    let s = `<svg viewBox="0 0 ${W} ${H}" class="ngpa-svg" role="img" aria-label="GPA 趨勢">`;
    [lo, (lo + hi) / 2, hi].forEach(v => {
      s += `<line x1="${padL}" x2="${W - padR}" y1="${Y(v)}" y2="${Y(v)}" stroke="#e0e0e0"/>`;
      s += `<text x="${padL - 5}" y="${Y(v) + 3}" text-anchor="end" class="ngpa-axis">${v.toFixed(1)}</text>`;
    });
    s += `<polyline fill="none" stroke="#1976d2" stroke-width="2" points="${sems.map((x, i) => X(i) + ',' + Y(x.gpa)).join(' ')}"/>`;
    sems.forEach((x, i) => {
      s += `<circle cx="${X(i)}" cy="${Y(x.gpa)}" r="4" fill="${gpaColor(x.gpa)}"><title>${fmtSem(x.semester)}：GPA ${x.gpa.toFixed(2)}（${x.total_students} 人）</title></circle>`;
      s += `<text x="${X(i)}" y="${Y(x.gpa) - 7}" text-anchor="middle" class="ngpa-val">${x.gpa.toFixed(2)}</text>`;
      s += `<text x="${X(i)}" y="${H - 6}" text-anchor="middle" class="ngpa-axis">${fmtSem(x.semester)}</text>`;
    });
    return s + '</svg>';
  }

  // ---------- 在 myNTUST 查看（小視窗，由 myNTUST 網站自己顯示）----------
  function openMyntust(code) {
    const w = Math.min(1100, screen.availWidth - 80);
    const h = Math.min(900, screen.availHeight - 80);
    const left = Math.max(0, screen.availWidth - w - 20);
    window.open(SITE + '/courses/' + encodeURIComponent(code), 'ntust-gpa-myntust',
      `width=${w},height=${h},left=${left},top=40`);
  }
  const viewBtn = '<button type="button" class="ngpa-btn ngpa-view">在 myNTUST 查看 ↗</button>';

  // ---------- 面板 ----------
  function errorHtml(err) {
    switch (err && err.kind) {
      case 'NO_TOKEN':
        return `<div class="ngpa-msg">尚未設定 API Token，且未開啟已登入的 myNTUST 分頁（免 API 模式需先開啟並登入 myNTUST）。</div>
          <div class="ngpa-actions">${viewBtn}<button type="button" class="ngpa-btn ngpa-settoken">設定 API Token</button><button type="button" class="ngpa-btn ngpa-retry">重試</button></div>`;
      case 'LOGIN':
        return `<div class="ngpa-msg">${esc(err.message)}</div>
          <div class="ngpa-actions">${viewBtn}<button type="button" class="ngpa-btn ngpa-retry">重試</button><button type="button" class="ngpa-btn ngpa-settoken">改用 API Token</button></div>`;
      case 'TOKEN':
        return `<div class="ngpa-msg">API Token 無法使用：${esc(err.message)}。</div>
          <div class="ngpa-actions">${viewBtn}<button type="button" class="ngpa-btn ngpa-settoken">重新設定 Token</button></div>`;
      case 'LIMIT':
        return `<div class="ngpa-msg">${esc(err.message)}</div><div class="ngpa-actions">${viewBtn}</div>`;
      default:
        return `<div class="ngpa-msg">載入失敗：${esc(err && err.message)}</div>
          <div class="ngpa-actions"><button type="button" class="ngpa-btn ngpa-retry">重試</button>${viewBtn}</div>`;
    }
  }

  function wire(el, code, lecturer) {
    el.querySelectorAll('.ngpa-view').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); openMyntust(code); }));
    el.querySelectorAll('.ngpa-retry').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); renderPanel(el, code, { lecturer }); }));
    el.querySelectorAll('.ngpa-refresh').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); renderPanel(el, code, { lecturer, force: true }); }));
    el.querySelectorAll('.ngpa-settoken').forEach(b => b.addEventListener('click', e => {
      e.stopPropagation();
      if (askToken()) renderPanel(el, code, { lecturer });
    }));
  }

  const normLecturer = s => String(s || '').replace(/\s+/g, '').replace(/[（(][^）)]*[）)]/g, '').toLowerCase();

  function renderPanel(el, code, opts = {}) {
    const currentLecturer = opts.lecturer || '';
    const force = !!opts.force;
    el.innerHTML = `<div class="ngpa-msg">載入 ${esc(code)} 歷年成績中…</div>`;
    getHistory(code, {
      force,
      onStatus(msg) {
        if (el.isConnected) el.innerHTML = `<div class="ngpa-msg">${esc(msg)}</div>`;
      },
    }).then(h => {
      if (!el.isConnected) return;
      if (!h.semesters.length) {
        const ageText = h.fromCache && h.cachedAt ? `・${fmtAge(h.cachedAt)}` : '';
        el.innerHTML = `<div class="ngpa-msg">myNTUST 尚無 ${esc(code)} 的成績資料${ageText}</div>
          <div class="ngpa-actions"><button type="button" class="ngpa-btn ngpa-refresh">重新整理</button>${viewBtn}</div>`;
        wire(el, code, currentLecturer);
        return;
      }

      const all = aggregate(h.semesters);
      const views = [{ key: 'all', label: '全部合計', dist: all.dist, total: all.total, gpa: all.gpa }];

      // 「僅看此教師」篩選：當對話框有抓到授課教師，且歷年存在其他教師（或至少有符合的學期）時顯示
      const curNorm = normLecturer(currentLecturer);
      if (curNorm) {
        const sameSems = h.semesters.filter(s => {
          const sn = normLecturer(s.lecturer);
          return sn && (sn === curNorm || sn.includes(curNorm) || curNorm.includes(sn));
        });
        if (sameSems.length > 0 && sameSems.length < h.semesters.length) {
          const sa = aggregate(sameSems);
          views.push({
            key: 'same-lecturer',
            label: `僅看 ${currentLecturer}`,
            dist: sa.dist,
            total: sa.total,
            gpa: sa.gpa,
            lecturer: `${sameSems.length} 個學期`,
          });
        }
      }

      h.semesters.slice().reverse().forEach(s => {
        views.push({
          key: s.semester, label: fmtSem(s.semester), dist: s.grade_distribution,
          total: s.total_students, gpa: s.gpa, lecturer: s.lecturer,
        });
      });

      const cacheNote = h.partial
        ? `部分學期載入失敗${h.partialDetail ? '：' + h.partialDetail : ''}（未快取，點「重新整理」重試）`
        : (h.fromCache && h.cachedAt ? fmtAge(h.cachedAt) : '剛剛更新');
      el.innerHTML = `
        <div class="ngpa-head">
          <span class="ngpa-title">歷年成績分佈</span>
          <span class="ngpa-big" style="background:${gpaColor(all.gpa)}">平均 GPA ${fmtGpa(all.gpa)}</span>
          <span class="ngpa-sub">${h.semesters.length} 個學期・共 ${all.total} 人（依人數加權）</span>
          <span class="ngpa-mode-wrap">
            <button type="button" class="ngpa-mode${chartMode === 'count' ? ' on' : ''}" data-mode="count">人數</button>
            <button type="button" class="ngpa-mode${chartMode === 'pct' ? ' on' : ''}" data-mode="pct">%</button>
          </span>
        </div>
        <div class="ngpa-chips">${views.map((v, i) =>
          `<button type="button" class="ngpa-chip${i === 0 ? ' on' : ''}" data-k="${esc(v.key)}">${esc(v.label)} <b style="color:${gpaColor(v.gpa)}">${fmtGpa(v.gpa)}</b></button>`
        ).join('')}</div>
        <div class="ngpa-detail"></div>
        ${h.semesters.length > 1 ? '<div class="ngpa-title2">GPA 趨勢</div>' + trendChart(h.semesters) : ''}
        <div class="ngpa-foot">
          <span>資料來源：${h.via === 'web' ? 'myNTUST（免 API 跨分頁）' : 'myNTUST 官方 API'}・${esc(cacheNote)}</span>
          <button type="button" class="ngpa-btn ngpa-refresh">重新整理</button>
          ${viewBtn}
        </div>`;

      const detail = el.querySelector('.ngpa-detail');
      let currentView = views[0];
      const show = v => {
        currentView = v;
        const st = calcStats(v.dist, v.total);
        const statHtml = v.total
          ? `<div class="ngpa-stats">
              <span class="ngpa-stat a-plus">A+ <b>${st.aPlus.toFixed(1)}%</b></span>
              <span class="ngpa-stat a-all">A 以上 <b>${st.aAll.toFixed(1)}%</b></span>
              <span class="ngpa-stat fail">不及格 (D/E/X) <b>${st.fail.toFixed(1)}%</b></span>
            </div>`
          : '';
        detail.innerHTML = `<div class="ngpa-sub">${esc(v.label)}${v.lecturer ? '・' + esc(v.lecturer) : ''}・GPA <b>${fmtGpa(v.gpa)}</b>・${v.total} 人</div>` +
          statHtml + barChart(v.dist, v.total, chartMode);
      };
      show(views[0]);

      el.querySelectorAll('.ngpa-chip').forEach(b => b.addEventListener('click', e => {
        e.stopPropagation();
        el.querySelectorAll('.ngpa-chip').forEach(x => x.classList.toggle('on', x === b));
        show(views.find(v => v.key === b.dataset.k));
      }));
      el.querySelectorAll('.ngpa-mode').forEach(b => b.addEventListener('click', e => {
        e.stopPropagation();
        chartMode = b.dataset.mode;
        GM_setValue('chartMode', chartMode);
        el.querySelectorAll('.ngpa-mode').forEach(x => x.classList.toggle('on', x === b));
        show(currentView);
      }));
      wire(el, code, currentLecturer);
    }).catch(err => {
      if (!el.isConnected) return;
      el.innerHTML = errorHtml(err);
      wire(el, code, currentLecturer);
    });
  }

  // ---------- 班級課表：最右邊加上「課程資訊」按鈕 ----------
  // 「無資料」之類只有一格 colspan 的列
  const isEmptyRow = tr => [...tr.children].some(td => td.colSpan > 1);
  const ownCell = el => ['ngpa-info-td', 'ngpa-info-th', 'ngpa-gpa-td', 'ngpa-gpa-th', 'ngpa-pad-td']
    .some(c => el.classList.contains(c));

  function showGpaResult(cell, code, h) {
    cell.innerHTML = '';
    if (!h || !h.semesters.length) {
      cell.dataset.gpa = '';
      const noneBtn = document.createElement('button');
      noneBtn.type = 'button';
      noneBtn.className = 'ngpa-gpa-none';
      noneBtn.textContent = '無資料';
      noneBtn.title = 'myNTUST 尚無成績資料，點擊開啟課程資訊可重新整理';
      noneBtn.addEventListener('click', e => {
        e.stopPropagation();
        document.dispatchEvent(new CustomEvent('ngpa-open-detail', { detail: code }));
      });
      cell.appendChild(noneBtn);
      return;
    }
    const all = aggregate(h.semesters);
    cell.dataset.gpa = Number.isFinite(all.gpa) ? String(all.gpa) : '';
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'ngpa-gpa-val';
    pill.style.background = gpaColor(all.gpa);
    pill.textContent = fmtGpa(all.gpa) + (h.partial ? '*' : '');
    const partialNote = h.partial
      ? `（部分學期載入失敗${h.partialDetail ? '：' + h.partialDetail : ''}，未快取）`
      : '';
    pill.title = `平均 GPA ${fmtGpa(all.gpa)}（${h.semesters.length} 學期・共 ${all.total} 人）${partialNote}，點擊查看詳情`;
    pill.addEventListener('click', e => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent('ngpa-open-detail', { detail: code }));
    });
    cell.appendChild(pill);
  }

  function renderGpaCell(cell, code) {
    cell.dataset.code = code;
    cell.dataset.gpa = '';
    cell.innerHTML = '';
    if (!code) return;
    const cached = getCachedHistory(code);
    if (cached) {
      showGpaResult(cell, code, cached);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ngpa-gpa-btn';
    btn.textContent = 'GPA';
    btn.title = `查詢 ${code} 平均 GPA`;
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '…';
      getHistory(code).then(h => {
        showGpaResult(cell, code, h);
      }).catch(err => {
        btn.disabled = false;
        btn.classList.add('err');
        btn.textContent = err && err.kind === 'LOGIN' ? '未登入' : '重試';
        btn.title = (err && err.message) || '查詢失敗，點擊重試';
      });
    });
    cell.appendChild(btn);
  }

  function sortTableByGpa(table, th) {
    const tbody = table.querySelector('tbody');
    if (!tbody) return;
    const rows = [...tbody.querySelectorAll(':scope > tr')].filter(tr => !isEmptyRow(tr));
    if (!rows.length) return;
    rows.forEach((tr, i) => {
      if (tr.dataset.ngpaOrigIdx === undefined) tr.dataset.ngpaOrigIdx = String(i);
    });

    const cur = th.dataset.sortDir || 'none';
    const next = cur === 'none' ? 'desc' : cur === 'desc' ? 'asc' : 'none';
    th.dataset.sortDir = next;
    th.textContent = next === 'desc' ? 'GPA ▼' : next === 'asc' ? 'GPA ▲' : 'GPA ⇅';

    const gpaVal = tr => {
      const td = tr.querySelector(':scope > .ngpa-gpa-td');
      const v = td && td.dataset.gpa !== '' ? Number(td.dataset.gpa) : NaN;
      return Number.isFinite(v) ? v : null;
    };

    const sorted = rows.slice().sort((a, b) => {
      if (next === 'none') {
        return Number(a.dataset.ngpaOrigIdx) - Number(b.dataset.ngpaOrigIdx);
      }
      const ga = gpaVal(a), gb = gpaVal(b);
      if (ga == null && gb == null) return Number(a.dataset.ngpaOrigIdx) - Number(b.dataset.ngpaOrigIdx);
      if (ga == null) return 1;
      if (gb == null) return -1;
      return next === 'desc' ? gb - ga : ga - gb;
    });
    sorted.forEach(tr => tbody.appendChild(tr));
  }

  function bindBatchControls(wrap, getTable) {
    const btn = wrap.querySelector('.ngpa-batch-btn');
    const status = wrap.querySelector('.ngpa-batch-status');
    let running = false;
    let cancelFlag = false;

    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const table = getTable();
      if (!table) return;
      if (running) {
        cancelFlag = true;
        btn.textContent = '停止中…';
        return;
      }
      const allCoded = [...table.querySelectorAll('tbody > tr:not(.ngpa-fl-hidden) > .ngpa-gpa-td')]
        .filter(td => td.dataset.code);
      const codes = [...new Set(allCoded.filter(td => !getCachedHistory(td.dataset.code)).map(td => td.dataset.code))];
      if (!codes.length) {
        status.textContent = allCoded.length ? '已快取' : '無課號';
        return;
      }
      running = true;
      wrap._ngpaRunning = true;
      cancelFlag = false;
      btn.textContent = '停止';
      let done = 0;
      let failed = 0;
      let errMsg = '';
      for (let i = 0; i < codes.length; i++) {
        if (cancelFlag) break;
        const code = codes[i];
        status.textContent = `${done + failed}/${codes.length}`;
        let lastRate = null;
        try {
          const res = await getHistory(code);
          if (res && Number.isFinite(res.rateRemaining)) lastRate = res.rateRemaining;
          done++;
        } catch (err) {
          if (err && (err.kind === 'LOGIN' || err.kind === 'NO_TOKEN' || err.kind === 'TOKEN' || err.kind === 'LIMIT')) {
            errMsg = err.message;
            break;
          }
          failed++;
          table.querySelectorAll('tbody > tr > .ngpa-gpa-td').forEach(td => {
            if (td.dataset.code !== code) return;
            const b = td.querySelector('.ngpa-gpa-btn');
            if (!b) return;
            b.disabled = false;
            b.classList.add('err');
            b.textContent = '重試';
            b.title = (err && err.message) || '查詢失敗，點擊重試';
          });
        }
        status.textContent = `${done + failed}/${codes.length}`;
        if (!cancelFlag && i < codes.length - 1) {
          const waitMs = lastRate !== null && lastRate <= 15 ? 5000
            : lastRate !== null && lastRate <= 35 ? 1500
            : 250;
          if (waitMs >= 1500) {
            status.textContent = `${done + failed}/${codes.length}・等${Math.ceil(waitMs / 1000)}s`;
          }
          const end = Date.now() + waitMs;
          while (!cancelFlag && Date.now() < end) {
            await sleep(Math.min(250, end - Date.now()));
          }
        }
      }
      running = false;
      wrap._ngpaRunning = false;
      btn.textContent = '整頁GPA';
      if (errMsg) status.textContent = errMsg;
      else if (cancelFlag) status.textContent = `已停 ${done}/${codes.length}`;
      else if (failed > 0) status.textContent = `完成 ${done}・失敗 ${failed}`;
      else status.textContent = `完成 ${done}`;
    });
  }

  function ensureTableToolbar(table) {
    // 班級課表頁面：把「整頁GPA」合併到常用班級同一排，節省垂直空間
    const found = findClassFilterRow();
    const presetBar = found && found.row.nextElementSibling;
    if (presetBar && presetBar.classList.contains('ngpa-preset-bar')) {
      let wrap = presetBar.querySelector('.ngpa-batch-wrap');
      if (!wrap) {
        wrap = document.createElement('span');
        wrap.className = 'ngpa-batch-wrap';
        wrap.innerHTML = '<button type="button" class="ngpa-batch-btn">整頁GPA</button><span class="ngpa-batch-status"></span>';
        presetBar.insertBefore(wrap, presetBar.firstChild);
        bindBatchControls(wrap, () => wrap._ngpaTable);
      }
      if (wrap._ngpaTable !== table) {
        const stEl = wrap.querySelector('.ngpa-batch-status');
        if (stEl) stEl.textContent = '';
      }
      wrap._ngpaTable = table;
      wrap.hidden = false;
      updatePresetBarVisibility(presetBar);
      return presetBar;
    }

    let bar = table.previousElementSibling;
    if (bar && bar.classList.contains('ngpa-toolbar')) {
      if (bar.hidden) bar.hidden = false;
      return bar;
    }
    bar = document.createElement('div');
    bar.className = 'ngpa-toolbar';
    bar.innerHTML = `
      <button type="button" class="ngpa-batch-btn">整頁GPA</button>
      <span class="ngpa-batch-status"></span>`;
    table.parentElement.insertBefore(bar, table);
    bindBatchControls(bar, () => table);
    return bar;
  }

  function hideTableToolbar(table) {
    const found = findClassFilterRow();
    const presetBar = found && found.row.nextElementSibling;
    if (presetBar && presetBar.classList.contains('ngpa-preset-bar')) {
      const wrap = presetBar.querySelector('.ngpa-batch-wrap');
      if (wrap && !wrap._ngpaRunning && !wrap.hidden) {
        wrap.hidden = true;
        const stEl = wrap.querySelector('.ngpa-batch-status');
        if (stEl) stEl.textContent = '';
        updatePresetBarVisibility(presetBar);
      }
    }
    const bar = table.previousElementSibling;
    if (bar && bar.classList.contains('ngpa-toolbar') && !bar._ngpaRunning && !bar.hidden) {
      bar.hidden = true;
    }
  }

  // ---------- 外語課程：基礎 / 中階 / 進階英文篩選 ----------
  const FL_LEVELS = [
    { key: 'all', label: '全部', title: '顯示全部外語課程', re: null },
    { key: 'basic', label: '基礎', title: '基礎模組課程（初階英文）', re: /基礎模組|初階模組/ },
    { key: 'mid', label: '中階', title: '中階模組課程', re: /中階模組/ },
    { key: 'adv', label: '進階', title: '進階模組課程', re: /進階模組/ },
  ];

  function isForeignLangTab() {
    const tab = document.querySelector('main .v-tabs__item--active');
    return !!tab && /^(外語課程|Foreign\s*Language)/i.test(tab.textContent.trim());
  }

  function ensureFlFilterWrap(bar) {
    let wrap = bar.querySelector('.ngpa-fl-wrap');
    if (wrap) return wrap;
    wrap = document.createElement('span');
    wrap.className = 'ngpa-fl-wrap';
    FL_LEVELS.forEach(lv => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ngpa-fl-btn' + (lv.key === 'all' ? ' on' : '');
      b.dataset.level = lv.key;
      b.textContent = lv.label;
      b.title = lv.title;
      b.addEventListener('click', e => {
        e.stopPropagation();
        const cur = bar.dataset.flLevel || 'all';
        const next = (lv.key !== 'all' && cur === lv.key) ? 'all' : lv.key;
        bar.dataset.flLevel = next;
        wrap.querySelectorAll('.ngpa-fl-btn').forEach(x => x.classList.toggle('on', x.dataset.level === next));
        if (next !== 'all') {
          document.dispatchEvent(new CustomEvent('ngpa-show-all-rows'));
        }
        processTables();
      });
      wrap.appendChild(b);
    });
    const cnt = document.createElement('span');
    cnt.className = 'ngpa-fl-count';
    wrap.appendChild(cnt);
    bar.appendChild(wrap);
    return wrap;
  }

  function syncForeignLangFilter(table, bar, ths, rows, codeOf) {
    const remarkIdx = ths.findIndex(th => /備註|Remark|Note/i.test(th.textContent));
    const show = !!bar && bar.classList.contains('ngpa-toolbar') && isForeignLangTab() && remarkIdx >= 0 && table.offsetParent !== null;
    if (!show) {
      rows.forEach(tr => { if (tr.classList.contains('ngpa-fl-hidden')) tr.classList.remove('ngpa-fl-hidden'); });
      const existing = bar && bar.querySelector('.ngpa-fl-wrap');
      if (existing && !existing.hidden) existing.hidden = true;
      return;
    }
    const wrap = ensureFlFilterWrap(bar);
    if (wrap.hidden) wrap.hidden = false;
    const level = bar.dataset.flLevel || 'all';
    const def = FL_LEVELS.find(x => x.key === level) || FL_LEVELS[0];
    let lastMatched = false;
    let count = 0;
    rows.forEach(tr => {
      const code = codeOf(tr) || '';
      let hide = false;
      if (def.re) {
        if (code) {
          const tds = [...tr.children].filter(td => !ownCell(td));
          const remark = tds[remarkIdx] ? tds[remarkIdx].textContent : '';
          lastMatched = def.re.test(remark);
          hide = !lastMatched;
        } else {
          hide = !lastMatched;
        }
      }
      if (tr.classList.contains('ngpa-fl-hidden') !== hide) tr.classList.toggle('ngpa-fl-hidden', hide);
      if (!hide && code) count++;
    });
    const cntEl = wrap.querySelector('.ngpa-fl-count');
    const nextText = def.re ? `${count} 門` : '';
    if (cntEl && cntEl.textContent !== nextText) cntEl.textContent = nextText;
  }

  function processTables() {
    document.querySelectorAll('main table').forEach(table => {
      const headRow = table.querySelector('thead tr');
      if (!headRow) return;
      const ths = [...headRow.children].filter(th => !ownCell(th));
      const codeIdx = ths.findIndex(th => /課程代碼|Course\s*(No|Code)/i.test(th.textContent));
      if (codeIdx < 0) return;

      const allRows = [...table.querySelectorAll('tbody > tr')];
      // Vue 重用列變成「無資料」colspan 列時，清掉殘留的 GPA、補位格與大綱欄
      allRows.forEach(tr => {
        if (isEmptyRow(tr)) {
          tr.querySelectorAll(':scope > .ngpa-gpa-td, :scope > .ngpa-info-td, :scope > .ngpa-pad-td').forEach(td => td.remove());
        }
      });
      const rows = allRows.filter(tr => !isEmptyRow(tr));
      const codeOf = tr => {
        const tds = [...tr.children].filter(td => !ownCell(td));
        return tds[codeIdx] && (tds[codeIdx].textContent.trim().match(CODE_RE) || [])[0];
      };
      const hasCodes = rows.some(codeOf);
      if (!hasCodes) {
        // 沒有任何課程時，清掉殘留的 GPA / 大綱表頭與「整頁GPA」按鈕
        headRow.querySelectorAll(':scope > .ngpa-gpa-th, :scope > .ngpa-info-th').forEach(th => th.remove());
        rows.forEach(tr => tr.querySelectorAll(':scope > .ngpa-gpa-td, :scope > .ngpa-info-td, :scope > .ngpa-pad-td').forEach(td => td.remove()));
        hideTableToolbar(table);
        return;
      }

      // 最左邊：GPA 查詢按鈕 / 平均 GPA
      rows.forEach(tr => {
        const code = codeOf(tr) || '';
        let gpaCell = tr.querySelector(':scope > .ngpa-gpa-td');
        const needRender = !gpaCell || gpaCell.dataset.code !== code;
        if (!gpaCell) {
          gpaCell = document.createElement('td');
          gpaCell.className = 'ngpa-gpa-td';
        }
        if (gpaCell !== tr.firstElementChild) tr.insertBefore(gpaCell, tr.firstElementChild);
        if (needRender) renderGpaCell(gpaCell, code);
      });
      const toolbarBar = hasCodes ? ensureTableToolbar(table) : null;
      syncForeignLangFilter(table, toolbarBar, ths, rows, codeOf);

      let gpaTh = headRow.querySelector(':scope > .ngpa-gpa-th');
      if (!gpaTh) {
        gpaTh = document.createElement('th');
        gpaTh.className = 'ngpa-gpa-th column text-xs-center';
        gpaTh.textContent = 'GPA ⇅';
        gpaTh.title = '點擊依平均 GPA 排序';
        gpaTh.dataset.sortDir = 'none';
        gpaTh.addEventListener('click', e => {
          e.stopPropagation();
          sortTableByGpa(table, gpaTh);
        });
      }
      if (gpaTh !== headRow.firstElementChild) headRow.insertBefore(gpaTh, headRow.firstElementChild);

      // 最右邊：新增的「大綱」欄僅在班級課表出現；
      // 若系統表頭多出 <th>（如登入後的「選取」卻漏了對應 <td>），在「大綱」前補上空白格確保對齊
      if (!findClassFilterRow()) {
        headRow.querySelectorAll(':scope > .ngpa-info-th').forEach(th => th.remove());
        rows.forEach(tr => tr.querySelectorAll(':scope > .ngpa-info-td, :scope > .ngpa-pad-td').forEach(td => td.remove()));
        return;
      }
      const headerCount = ths.reduce((a, th) => a + (th.colSpan || 1), 0);
      rows.forEach(tr => {
        const code = codeOf(tr) || '';
        const existingPads = [...tr.querySelectorAll(':scope > .ngpa-pad-td')];
        const nativeCount = [...tr.children].filter(td => !ownCell(td)).reduce((a, td) => a + (td.colSpan || 1), 0);
        const needPads = Math.max(0, headerCount - nativeCount);
        let cell = tr.querySelector(':scope > .ngpa-info-td');

        let padsAligned = existingPads.length === needPads && !!cell && cell === tr.lastElementChild;
        if (padsAligned && needPads > 0) {
          let prev = cell.previousElementSibling;
          for (let i = 0; i < needPads; i++) {
            if (!prev || !prev.classList.contains('ngpa-pad-td')) { padsAligned = false; break; }
            prev = prev.previousElementSibling;
          }
        }
        const contentOk = !!cell && cell.dataset.code === code && (!code || !!cell.querySelector('.ngpa-info'));
        if (padsAligned && contentOk) return;

        if (!cell) {
          cell = document.createElement('td');
          cell.className = 'ngpa-info-td';
        }
        if (!padsAligned) {
          existingPads.forEach(p => p.remove());
          for (let p = 0; p < needPads; p++) {
            const pad = document.createElement('td');
            pad.className = 'ngpa-pad-td';
            tr.appendChild(pad);
          }
          tr.appendChild(cell);   // 沒有課號的列也留一格空白，避免錯位
        }
        if (contentOk) return;
        cell.dataset.code = code;
        cell.innerHTML = '';
        if (!code) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ngpa-info v-btn v-btn--flat v-btn--icon theme--light';
        btn.title = '課程資訊 / 課程大綱';
        btn.innerHTML = '<div class="v-btn__content"><i aria-hidden="true" class="v-icon material-icons theme--light">more_horiz</i></div>';
        btn.addEventListener('click', e => {
          e.stopPropagation();
          document.dispatchEvent(new CustomEvent('ngpa-open-detail', { detail: code }));
        });
        cell.appendChild(btn);
      });
      let infoTh = headRow.querySelector(':scope > .ngpa-info-th');
      if (!infoTh) {
        infoTh = document.createElement('th');
        infoTh.className = 'ngpa-info-th column text-xs-center';
        infoTh.textContent = '大綱';
      }
      if (infoTh !== headRow.lastElementChild) headRow.appendChild(infoTh);
    });
  }

  // ---------- 班級課表：記憶與一鍵帶入（支援多組，排除學期） ----------
  const PRESET_KEY = 'classPreset';
  const PRESETS_KEY = 'classPresets';
  const PRESET_FIELDS = [
    { key: 'college', label: '學院' },
    { key: 'dept', label: '系別' },
    { key: 'period', label: '學制' },
    { key: 'grade', label: '年級' },
  ];
  const normText = s => String(s || '').replace(/\s+/g, ' ').trim();
  const presetKeyOf = p => [p.college, p.dept, p.period, p.grade].join('|');

  function getSavedPresets() {
    let list = GM_getValue(PRESETS_KEY, null);
    if (!Array.isArray(list)) {
      const legacy = GM_getValue(PRESET_KEY, null);
      list = legacy && typeof legacy === 'object' && legacy.college ? [legacy] : [];
      if (list.length) {
        GM_setValue(PRESETS_KEY, list);
        GM_deleteValue(PRESET_KEY);
      }
    }
    return list
      .filter(p => p && typeof p === 'object')
      .map(p => ({
        college: normText(p.college),
        dept: normText(p.dept),
        period: normText(p.period),
        grade: normText(p.grade),
      }))
      .filter(p => p.college);
  }

  function savePresets(list) {
    GM_setValue(PRESETS_KEY, list);
  }

  function formatPresetLabel(p) {
    const shortParts = [p.dept, p.period, p.grade].filter(Boolean);
    return shortParts.length ? shortParts.join('・') : p.college;
  }

  function formatPresetFull(p) {
    return [p.college, p.dept, p.period, p.grade].filter(Boolean).join(' / ');
  }

  function getComboByLabel(row, labelText) {
    const combos = [...row.querySelectorAll('[role="combobox"].v-select')];
    for (const c of combos) {
      const input = c.querySelector('input[aria-label]');
      if (input && normText(input.getAttribute('aria-label')) === labelText) return c;
      const lbl = c.querySelector('label.v-label');
      if (lbl && normText(lbl.textContent) === labelText) return c;
    }
    return null;
  }

  function getPresetCombos(row) {
    const out = {};
    for (const f of PRESET_FIELDS) {
      const c = getComboByLabel(row, f.label);
      if (!c) return null;
      out[f.key] = c;
    }
    return out;
  }

  function findClassFilterRow() {
    const rows = document.querySelectorAll('main .layout.row');
    for (const row of rows) {
      const combos = getPresetCombos(row);
      if (combos) return { row, combos };
    }
    return null;
  }

  function getComboValue(combo) {
    if (!combo) return '';
    const sel = combo.querySelector('.v-select__selection');
    if (sel && normText(sel.textContent)) return normText(sel.textContent);
    const input = combo.querySelector('input[type="text"]');
    if (input && normText(input.value)) return normText(input.value);
    return '';
  }

  function findSubmitBtn(row) {
    return [...row.querySelectorAll('button.v-btn')].find(b => /確定/.test(b.textContent || '')) || null;
  }

  function getActiveMenus(combo) {
    const owns = combo && (combo.getAttribute('aria-owns') || combo.getAttribute('aria-controls'));
    if (owns) {
      const byId = owns.split(/\s+/).map(id => document.getElementById(id)).filter(Boolean);
      if (byId.length) return byId.filter(el => el.classList.contains('menuable__content__active'));
    }
    return [...document.querySelectorAll('.v-menu__content.menuable__content__active')];
  }

  function findMatchingTile(menus, target) {
    const want = normText(target);
    let hasRealOptions = false;
    for (const menu of menus) {
      const tiles = [...menu.querySelectorAll('.v-list__tile')];
      for (const tile of tiles) {
        const titleEl = tile.querySelector('.v-list__tile__title') || tile;
        const text = normText(titleEl.textContent);
        if (!text || /^no data available$/i.test(text) || /^無資料$/.test(text)) continue;
        hasRealOptions = true;
        if (text === want) return { tile, hasRealOptions };
      }
    }
    return { tile: null, hasRealOptions };
  }

  function closeMenus() {
    const target = document.activeElement || document;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, which: 27, bubbles: true }));
    const overlay = document.querySelector('.v-overlay--active');
    if (overlay) overlay.click();
  }

  function openCombo(combo, useMouseDown) {
    if (getActiveMenus(combo).length) return;
    const slot = combo.querySelector('.v-select__slot') || combo.querySelector('.v-input__slot') || combo;
    if (useMouseDown) {
      slot.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    }
    slot.click();
  }

  async function selectComboOption(combo, target, timeoutMs = 6000) {
    const want = normText(target);
    if (!want) return true;
    const deadline = Date.now() + timeoutMs;
    let retriedReopen = false;

    openCombo(combo, false);
    let openedAt = Date.now();
    while (Date.now() < deadline) {
      await sleep(80);
      const menus = getActiveMenus(combo);
      if (menus.length) {
        const { tile, hasRealOptions } = findMatchingTile(menus, want);
        if (tile) {
          tile.click();
          await sleep(140);
          return true;
        }
        if (!hasRealOptions && !retriedReopen && Date.now() - openedAt > 1400) {
          retriedReopen = true;
          closeMenus();
          await sleep(100);
          openCombo(combo, false);
          openedAt = Date.now();
        }
      } else if (!retriedReopen && Date.now() - openedAt > 600) {
        retriedReopen = true;
        openCombo(combo, true);
        openedAt = Date.now();
      }
    }
    closeMenus();
    return false;
  }

  function applyPresetViaVue(preset) {
    return new Promise(resolve => {
      const reqId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
      let settled = false;
      const done = res => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        document.removeEventListener('ngpa-apply-preset-done', onDone);
        resolve(res);
      };
      const onDone = e => {
        const d = e && e.detail;
        if (d && d.reqId === reqId) done(d);
      };
      const timer = setTimeout(() => done({ ok: false, fallback: true }), 12000);
      document.addEventListener('ngpa-apply-preset-done', onDone);
      document.dispatchEvent(new CustomEvent('ngpa-apply-preset', { detail: { reqId, preset } }));
    });
  }

  function updatePresetBarVisibility(bar) {
    const hasChips = !!bar.querySelector('.ngpa-preset-chip');
    const batchWrap = bar.querySelector('.ngpa-batch-wrap');
    const hasBatch = batchWrap && !batchWrap.hidden;
    const errEl = bar.querySelector('.ngpa-preset-err');
    const hasErr = errEl && !!errEl.textContent;
    bar.hidden = !hasChips && !hasBatch && !hasErr;
  }

  function refreshPresetBar(bar) {
    const chipsWrap = bar.querySelector('.ngpa-preset-chips');
    const errEl = bar.querySelector('.ngpa-preset-err');
    const list = getSavedPresets();
    chipsWrap.innerHTML = '';
    if (!list.length) errEl.textContent = '';

    list.forEach(preset => {
      const key = presetKeyOf(preset);
      const label = formatPresetLabel(preset);
      const chip = document.createElement('span');
      chip.className = 'ngpa-preset-chip';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'ngpa-preset-apply';
      applyBtn.textContent = label;
      applyBtn.title = formatPresetFull(preset);
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ngpa-preset-del';
      delBtn.textContent = '×';
      delBtn.title = '移除';

      delBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (bar._ngpaApplying) return;
        savePresets(getSavedPresets().filter(x => presetKeyOf(x) !== key));
        refreshPresetBar(bar);
      });

      applyBtn.addEventListener('click', async e => {
        e.stopPropagation();
        if (bar._ngpaApplying) return;
        bar._ngpaApplying = true;
        errEl.textContent = '';
        const foundRow = findClassFilterRow();
        const saveBtn = foundRow && foundRow.row.querySelector('.ngpa-preset-save');
        bar.querySelectorAll('.ngpa-preset-apply, .ngpa-preset-del').forEach(b => { b.disabled = true; });
        if (saveBtn) saveBtn.disabled = true;
        applyBtn.textContent = '…';
        try {
          const res = await applyPresetViaVue(preset);
          if (res && res.ok) return;
          if (res && !res.fallback) {
            errEl.textContent = `找不到「${res.value || res.field || ''}」`;
            return;
          }
          let changedParent = false;
          for (const f of PRESET_FIELDS) {
            const want = preset[f.key];
            if (!want) continue;
            const cur = findClassFilterRow();
            if (!cur) return;
            const combo = cur.combos[f.key];
            if (!changedParent && getComboValue(combo) === want) continue;
            if (changedParent) await sleep(250);
            const ok = await selectComboOption(combo, want);
            if (!ok) {
              errEl.textContent = `找不到「${want}」`;
              return;
            }
            changedParent = true;
          }
          const cur = findClassFilterRow();
          const submitBtn = cur && findSubmitBtn(cur.row);
          if (submitBtn) {
            await sleep(100);
            submitBtn.click();
          }
        } finally {
          bar._ngpaApplying = false;
          bar.querySelectorAll('.ngpa-preset-apply, .ngpa-preset-del').forEach(b => { b.disabled = false; });
          if (saveBtn) saveBtn.disabled = false;
          applyBtn.textContent = label;
          updatePresetBarVisibility(bar);
        }
      });

      chip.appendChild(applyBtn);
      chip.appendChild(delBtn);
      chipsWrap.appendChild(chip);
    });
    updatePresetBarVisibility(bar);
  }

  function flashSaveBtn(btn, label) {
    clearTimeout(btn._ngpaTimer);
    btn.textContent = label;
    btn._ngpaTimer = setTimeout(() => { btn.textContent = '記住'; }, 1200);
  }

  function processClassPreset() {
    const found = findClassFilterRow();
    if (!found) return;
    const { row } = found;
    if (!row.parentElement) return;

    // 「記住」按鈕放在「確定」同一格內右側，修正 Vuetify v-btn--block 跑版與重疊
    if (!row.querySelector('.ngpa-preset-save')) {
      const submitBtn = findSubmitBtn(row);
      const submitWrap = submitBtn && (submitBtn.closest('.flex') || submitBtn.parentElement);
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'ngpa-preset-save';
      saveBtn.textContent = '記住';
      saveBtn.title = '記住學院、系別、學制、年級（不含學期）';
      if (submitWrap && submitWrap.parentElement === row) {
        submitWrap.classList.add('ngpa-action-group');
        submitWrap.appendChild(saveBtn);
      } else {
        row.appendChild(saveBtn);
      }
      saveBtn.addEventListener('click', e => {
        e.stopPropagation();
        const cur = findClassFilterRow();
        if (!cur) return;
        const preset = {};
        for (const f of PRESET_FIELDS) preset[f.key] = getComboValue(cur.combos[f.key]);
        if (!preset.college) {
          flashSaveBtn(saveBtn, '請選學院');
          return;
        }
        const list = getSavedPresets();
        const key = presetKeyOf(preset);
        if (list.some(x => presetKeyOf(x) === key)) {
          flashSaveBtn(saveBtn, '已有');
          return;
        }
        list.push(preset);
        savePresets(list);
        const barEl = cur.row.nextElementSibling;
        if (barEl && barEl.classList.contains('ngpa-preset-bar')) refreshPresetBar(barEl);
        flashSaveBtn(saveBtn, '已記');
      });
    }

    const next = row.nextElementSibling;
    if (next && next.classList.contains('ngpa-preset-bar')) return;

    const bar = document.createElement('div');
    bar.className = 'ngpa-preset-bar';
    bar.innerHTML = '<span class="ngpa-preset-chips"></span><span class="ngpa-preset-err"></span>';
    row.parentElement.insertBefore(bar, row.nextSibling);
    refreshPresetBar(bar);
  }

  // ---------- 課程資訊對話框：打開時才查詢 ----------
  function processDialogs() {
    document.querySelectorAll('.v-dialog--active').forEach(dlg => {
      const headline = dlg.querySelector('.headline');
      if (!headline || !/課程資訊|Course\s*Info/i.test(headline.textContent)) return;
      let code = null;
      let lecturer = '';
      dlg.querySelectorAll('h3').forEach(h3 => {
        const label = h3.textContent || '';
        const val = (h3.parentElement ? h3.parentElement.textContent.replace(label, '') : '').trim();
        if (!code && /課程代碼|Course\s*(No|Code)/i.test(label)) {
          const m = val.match(CODE_RE);
          if (m) code = m[0];
        }
        if (!lecturer && /授課教師|教師|Instructor|Teacher|Lecturer/i.test(label)) {
          lecturer = val.split(/[、,\/]/)[0].trim();
        }
      });
      if (!code) {
        const m = dlg.textContent.match(CODE_RE);
        if (m) code = m[0];
      }
      if (!code) return;
      let box = dlg.querySelector('.ngpa-dlgbox');
      if (box && box.dataset.code === code) return;
      if (!box) {
        box = document.createElement('div');
        box.className = 'ngpa-dlgbox';
        const container = dlg.querySelector('.container') || dlg.querySelector('.v-card');
        if (!container || !container.parentElement) return;
        container.parentElement.insertBefore(box, container);
      }
      box.dataset.code = code;
      box.innerHTML = '<div class="ngpa-panel"></div>';
      renderPanel(box.firstChild, code, { lecturer });
    });
  }

  // ---------- 啟動 ----------
  function startQueryCourse() {
    (function injectBridge() {
      const sc = document.createElement('script');
      sc.textContent = '(' + function () {
        document.addEventListener('ngpa-open-detail', function (e) {
          var code = String(e.detail || '');
          var app = document.querySelector('#app');
          var vm = app && app.__vue__;
          if (!vm || !vm.$store) { alert('找不到課程資訊元件'); return; }
          var st = vm.$store;
          var item = (st.state.info || []).find(function (i) { return i.CourseNo === code; });
          st.dispatch('queryDetial', { courseNo: code, Semester: (item && item.Semester) || st.state.select_semester });
        });

        document.addEventListener('ngpa-show-all-rows', function () {
          var norm = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
          var findVs = function (el) {
            var cur = el;
            for (var i = 0; i < 4 && cur; i++) {
              if (cur.__vue__ && typeof cur.__vue__.selectItem === 'function') return cur.__vue__;
              cur = cur.parentElement;
            }
            return null;
          };
          var itemText = function (vs, item) {
            if (typeof vs.getText === 'function') return norm(vs.getText(item));
            if (item == null) return '';
            if (typeof item === 'object') {
              var k = vs.itemText || 'text';
              return norm(item[k] != null ? item[k] : (item.text != null ? item.text : item.name));
            }
            return norm(item);
          };
          var curVal = function (combo, vs) {
            var sel = combo.querySelector('.v-select__selection');
            if (sel && norm(sel.textContent)) return norm(sel.textContent);
            if (vs && vs.selectedItems && vs.selectedItems.length) return itemText(vs, vs.selectedItems[0]);
            return '';
          };
          var selects = document.querySelectorAll('main .v-datatable__actions__select .v-select, main .v-datatable__actions__select [role="combobox"]');
          for (var i = 0; i < selects.length; i++) {
            if (selects[i].offsetParent === null) continue;
            var vs = findVs(selects[i]);
            if (!vs || !Array.isArray(vs.items)) continue;
            var allItem = null;
            for (var j = 0; j < vs.items.length; j++) {
              var it = vs.items[j];
              var txt = itemText(vs, it);
              var val = typeof vs.getValue === 'function' ? vs.getValue(it) : (it && typeof it === 'object' ? it.value : it);
              if (val === -1 || /^(全部|All)$/i.test(txt)) { allItem = it; break; }
            }
            if (allItem === null) continue;
            if (/^(全部|All)$/i.test(curVal(selects[i], vs))) continue;
            vs.selectItem(allItem);
          }
        });

        document.addEventListener('ngpa-apply-preset', function (e) {
          var detail = e.detail || {};
          var reqId = detail.reqId;
          var preset = detail.preset || {};
          var reply = function (payload) {
            document.dispatchEvent(new CustomEvent('ngpa-apply-preset-done', {
              detail: Object.assign({ reqId: reqId }, payload),
            }));
          };
          var norm = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
          var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
          var fields = [
            { key: 'college', label: '學院' },
            { key: 'dept', label: '系別' },
            { key: 'period', label: '學制' },
            { key: 'grade', label: '年級' },
          ];
          var getCombo = function (row, label) {
            var list = row.querySelectorAll('[role="combobox"].v-select');
            for (var i = 0; i < list.length; i++) {
              var c = list[i];
              var inp = c.querySelector('input[aria-label]');
              if (inp && norm(inp.getAttribute('aria-label')) === label) return c;
              var lbl = c.querySelector('label.v-label');
              if (lbl && norm(lbl.textContent) === label) return c;
            }
            return null;
          };
          var findVs = function (el) {
            var cur = el;
            for (var i = 0; i < 4 && cur; i++) {
              if (cur.__vue__ && typeof cur.__vue__.selectItem === 'function') return cur.__vue__;
              cur = cur.parentElement;
            }
            return null;
          };
          var findRow = function () {
            var rows = document.querySelectorAll('main .layout.row');
            for (var i = 0; i < rows.length; i++) {
              var r = rows[i];
              var map = {};
              var ok = true;
              for (var j = 0; j < fields.length; j++) {
                var c = getCombo(r, fields[j].label);
                if (!c) { ok = false; break; }
                map[fields[j].key] = c;
              }
              if (ok) return { row: r, combos: map };
            }
            return null;
          };
          var itemText = function (vs, item) {
            if (typeof vs.getText === 'function') return norm(vs.getText(item));
            if (item == null) return '';
            if (typeof item === 'object') {
              var k = vs.itemText || 'text';
              return norm(item[k] != null ? item[k] : (item.text != null ? item.text : item.name));
            }
            return norm(item);
          };
          var curVal = function (combo, vs) {
            var sel = combo.querySelector('.v-select__selection');
            if (sel && norm(sel.textContent)) return norm(sel.textContent);
            if (vs && vs.selectedItems && vs.selectedItems.length) return itemText(vs, vs.selectedItems[0]);
            return '';
          };
          var sigOf = function (vs) {
            var arr = Array.isArray(vs.items) ? vs.items : [];
            return arr.length + ':' + arr.map(function (x) { return itemText(vs, x); }).join('|');
          };
          var findMatch = function (vs, want) {
            var arr = Array.isArray(vs.items) ? vs.items : [];
            for (var i = 0; i < arr.length; i++) {
              if (itemText(vs, arr[i]) === want) return arr[i];
            }
            return null;
          };

          (async function () {
            var found = findRow();
            if (!found) { reply({ ok: false, fallback: true }); return; }
            var vms = {};
            for (var k = 0; k < fields.length; k++) {
              var fk = fields[k].key;
              vms[fk] = findVs(found.combos[fk]);
              if (!vms[fk]) { reply({ ok: false, fallback: true }); return; }
            }

            var changedParent = false;
            var prevNextRef = null;
            var prevNextSig = '';
            for (var i = 0; i < fields.length; i++) {
              var f = fields[i];
              var want = norm(preset[f.key]);
              if (!want) continue;
              var vs = vms[f.key];
              var combo = found.combos[f.key];

              if (!changedParent && curVal(combo, vs) === want) continue;

              // 上一層剛變更時，先等這一層的 items 陣列更新，避免選到上一系的舊選項
              if (changedParent && prevNextRef && prevNextRef.length > 0) {
                var staleEnd = Date.now() + 1200;
                while (Date.now() < staleEnd) {
                  if (vs.items !== prevNextRef || sigOf(vs) !== prevNextSig) break;
                  await wait(30);
                }
              }

              var match = null;
              var deadline = Date.now() + 5000;
              while (Date.now() < deadline) {
                match = findMatch(vs, want);
                if (match !== null) break;
                await wait(30);
              }
              if (match === null) {
                reply({ ok: false, field: f.label, value: want });
                return;
              }

              // 記錄下一欄目前的 items 供防呆比對
              prevNextRef = null;
              prevNextSig = '';
              for (var n = i + 1; n < fields.length; n++) {
                if (norm(preset[fields[n].key])) {
                  var nvs = vms[fields[n].key];
                  prevNextRef = nvs.items;
                  prevNextSig = sigOf(nvs);
                  break;
                }
              }

              vs.selectItem(match);
              changedParent = true;
              await wait(20);
            }

            var btns = found.row.querySelectorAll('button.v-btn');
            var submitBtn = null;
            for (var b = 0; b < btns.length; b++) {
              if (/確定/.test(btns[b].textContent || '')) { submitBtn = btns[b]; break; }
            }
            if (submitBtn) {
              await wait(80);
              submitBtn.click();
            }
            reply({ ok: true });
          })().catch(function () {
            reply({ ok: false, fallback: true });
          });
        });
      } + ')();';
      (document.head || document.documentElement).appendChild(sc);
      sc.remove();
    })();

    GM_addStyle(`
      .ngpa-info-th, .ngpa-gpa-th { white-space: nowrap; }
      .ngpa-gpa-th { cursor: pointer; user-select: none; }
      .ngpa-gpa-th:hover { color: #1976d2; }
      .ngpa-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 6px 0; font-family: system-ui, sans-serif; }
      .ngpa-batch-btn { border: 1px solid #1976d2; color: #1976d2; background: #fff; border-radius: 14px; padding: 3px 12px; font-size: 12px; font-weight: 500; cursor: pointer; }
      .ngpa-batch-btn:hover { background: #e3f2fd; }
      .ngpa-batch-status { font-size: 12px; color: #616161; }
      .ngpa-fl-wrap { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-left: 8px; border-left: 1px solid #d0d0d0; }
      .ngpa-fl-wrap[hidden] { display: none !important; }
      .ngpa-fl-btn { border: 1px solid #bdbdbd; color: #424242; background: #fff; border-radius: 14px; padding: 2px 11px; font-size: 12px; font-weight: 500; cursor: pointer; }
      .ngpa-fl-btn:hover { border-color: #1976d2; color: #1976d2; }
      .ngpa-fl-btn.on { border-color: #1976d2; background: #1976d2; color: #fff; }
      .ngpa-fl-count { font-size: 12px; color: #616161; }
      .ngpa-fl-hidden { display: none !important; }
      .ngpa-action-group { flex: 0 0 auto !important; max-width: none !important; display: flex !important; align-items: center; gap: 8px; }
      .ngpa-action-group .v-btn { margin: 0 !important; min-width: 0 !important; width: auto !important; flex: 0 0 auto !important; padding: 0 14px !important; }
      .ngpa-preset-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 2px 0 8px; padding: 0 4px; font-family: system-ui, sans-serif; }
      .ngpa-preset-bar[hidden], .ngpa-batch-wrap[hidden] { display: none !important; }
      .ngpa-batch-wrap { display: inline-flex; align-items: center; gap: 6px; margin-right: 4px; }
      .ngpa-preset-chips { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .ngpa-preset-chip { display: inline-flex; align-items: center; background: #2e7d32; border-radius: 14px; overflow: hidden; height: 26px; }
      .ngpa-preset-apply { border: 0; color: #fff; background: transparent; padding: 0 6px 0 10px; height: 100%; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
      .ngpa-preset-apply:hover:not(:disabled) { background: rgba(0, 0, 0, .14); }
      .ngpa-preset-del { border: 0; border-left: 1px solid rgba(255, 255, 255, .28); color: rgba(255, 255, 255, .9); background: transparent; width: 22px; height: 100%; padding: 0; font-size: 13px; line-height: 1; cursor: pointer; }
      .ngpa-preset-del:hover:not(:disabled) { background: rgba(0, 0, 0, .2); color: #fff; }
      .ngpa-preset-apply:disabled, .ngpa-preset-save:disabled, .ngpa-preset-del:disabled { opacity: .6; cursor: default; }
      .ngpa-preset-save { border: 1px solid #78909c; color: #455a64; background: #fff; border-radius: 18px; padding: 0 14px; height: 36px; line-height: 34px; font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap; flex: 0 0 auto; box-sizing: border-box; }
      .ngpa-preset-save:hover:not(:disabled) { border-color: #1976d2; color: #1976d2; background: #e3f2fd; }
      .ngpa-preset-err { font-size: 12px; color: #c62828; }
      .ngpa-info-td { padding: 0 5px !important; }
      .ngpa-pad-td { padding: 0 !important; }
      .ngpa-gpa-td { padding: 0 6px !important; text-align: center; white-space: nowrap; }
      .ngpa-gpa-btn { border: 1px solid #b0bec5; color: #546e7a; background: #fafafa; border-radius: 12px; padding: 2px 9px; font-size: 11px; font-weight: 500; cursor: pointer; line-height: 1.5; transition: background .15s, border-color .15s, color .15s; }
      .ngpa-gpa-btn:hover:not(:disabled) { border-color: #1976d2; color: #1976d2; background: #e3f2fd; }
      .ngpa-gpa-btn:disabled { opacity: .6; cursor: default; }
      .ngpa-gpa-btn.err { border-color: #ef9a9a; color: #c62828; background: #ffebee; }
      .ngpa-gpa-val { border: 0; color: #fff; border-radius: 12px; padding: 2px 9px; font-size: 12px; font-weight: 700; cursor: pointer; line-height: 1.5; }
      .ngpa-gpa-val:hover { filter: brightness(.92); }
      .ngpa-gpa-none { border: 0; background: transparent; color: #9e9e9e; font-size: 11px; cursor: pointer; padding: 2px 4px; }
      .ngpa-gpa-none:hover { color: #1976d2; text-decoration: underline; }
      .ngpa-dlgbox { margin: 8px 16px 16px; padding: 12px 16px; background: #fafafa; border: 1px solid #e0e0e0; border-radius: 6px; }
      .ngpa-panel { font-family: system-ui, sans-serif; color: #212121; }
      .ngpa-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
      .ngpa-title { font-size: 16px; font-weight: 700; }
      .ngpa-title2 { font-size: 13px; font-weight: 700; margin-top: 10px; color: #424242; }
      .ngpa-big { color: #fff; padding: 2px 10px; border-radius: 12px; font-weight: 700; font-size: 14px; }
      .ngpa-mode-wrap { margin-left: auto; display: inline-flex; border: 1px solid #bdbdbd; border-radius: 12px; overflow: hidden; }
      .ngpa-mode { border: 0; background: #fff; color: #616161; font-size: 11px; padding: 2px 9px; cursor: pointer; }
      .ngpa-mode.on { background: #1976d2; color: #fff; font-weight: 600; }
      .ngpa-sub { font-size: 12px; color: #616161; margin: 4px 0; }
      .ngpa-stats { display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 6px; font-size: 11px; }
      .ngpa-stat { padding: 2px 8px; border-radius: 10px; background: #eeeeee; color: #424242; }
      .ngpa-stat.a-plus { background: #e8f5e9; color: #2e7d32; }
      .ngpa-stat.a-all { background: #e3f2fd; color: #1565c0; }
      .ngpa-stat.fail { background: #ffebee; color: #c62828; }
      .ngpa-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
      .ngpa-chip { border: 1px solid #bdbdbd; background: #fff; border-radius: 14px; padding: 2px 10px; font-size: 12px; cursor: pointer; }
      .ngpa-chip.on { border-color: #1976d2; background: #e3f2fd; }
      .ngpa-svg { width: 100%; max-width: 560px; display: block; }
      .ngpa-axis { font-size: 10px; fill: #757575; }
      .ngpa-val { font-size: 10px; fill: #424242; font-weight: 600; }
      .ngpa-msg { font-size: 13px; color: #616161; padding: 6px 0; line-height: 1.7; }
      .ngpa-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
      .ngpa-btn { border: 1px solid #1976d2; color: #1976d2; background: #fff; border-radius: 16px; padding: 4px 14px; font-size: 13px; cursor: pointer; }
      .ngpa-btn:hover { background: #e3f2fd; }
      .ngpa-foot { font-size: 11px; color: #9e9e9e; margin-top: 8px; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 6px; }
      .ngpa-foot .ngpa-btn { font-size: 11px; padding: 2px 10px; }
    `);

    let scheduled = false;
    const tick = () => {
      scheduled = false;
      try { processClassPreset(); processTables(); processDialogs(); } catch (e) { console.error('[NTUST GPA]', e); }
    };
    new MutationObserver(() => {
      if (!scheduled) { scheduled = true; setTimeout(tick, 50); }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    tick();
  }

  if (document.readyState !== 'loading' && document.body) startQueryCourse();
  else document.addEventListener('DOMContentLoaded', startQueryCourse, { once: true });
})();
