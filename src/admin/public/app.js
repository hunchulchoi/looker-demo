(function () {
  'use strict';

  var POLL_INTERVAL_MS = 1500;
  var DAY_MS = 86400000;
  var KST_OFFSET_MS = 9 * 60 * 60 * 1000;
  var PAGE_LIMIT = 25;
  var jobs = [];
  var currentActiveJobs = [];
  var pageOffset = 0;
  var pageInfo = { limit: PAGE_LIMIT, offset: 0, total: 0, hasMore: false, nextCursor: null };
  var activeFilter = 'all';
  var pendingRequest = null;
  var modalTrigger = null;
  var pollTimer = null;
  var heatmapData = [];
  var heatmapResponse = null;
  var heatmapMode = 'health';
  var todayDateStr = '';

  var loginView = document.getElementById('login-view');
  var consoleView = document.getElementById('console-view');
  var loginForm = document.getElementById('login-form');
  var loginError = document.getElementById('login-error');
  var reprocessingForm = document.getElementById('reprocessing-form');
  var formError = document.getElementById('form-error');
  var excelExportForm = document.getElementById('excel-export-form');
  var excelExportError = document.getElementById('excel-export-error');
  var activeJobs = document.getElementById('active-jobs');
  var historyBody = document.getElementById('history-body');
  var historyLoading = document.getElementById('history-loading');
  var historyEmpty = document.getElementById('history-empty');
  var historyWrap = document.getElementById('history-table-wrap');
  var historyPrevious = document.getElementById('history-previous');
  var historyNext = document.getElementById('history-next');
  var historyPageStatus = document.getElementById('history-page-status');
  var lastUpdated = document.getElementById('last-updated');
  var toast = document.getElementById('toast');
  var backdrop = document.getElementById('modal-backdrop');
  var modal = document.getElementById('modal');
  var modalTitle = document.getElementById('modal-title');
  var modalDescription = document.getElementById('modal-description');
  var modalActions = document.getElementById('modal-actions');
  var modalClose = document.getElementById('modal-close');

  var statusMeta = {
    PENDING: ['⏳', '대기 중'],
    RUNNING: ['⚡', '수집 진행 중'],
    SUCCEEDED: ['✓', '정상 완료'],
    PARTIAL: ['⚠', '부분 완료'],
    FAILED: ['✕', '실패'],
    CANCEL_REQUESTED: ['🛑', '취소 요청됨'],
    CANCELLED: ['⊘', '사용자 취소']
  };
  var typeNames = { sales: 'POS 매출', production: 'SCM 생산', discounts: '할인·프로모션', all: '전체 데이터' };
  var storeNames = {
    'store-gangnam': '강남점', 'store-hongdae': '홍대점', 'store-jamsil': '잠실점',
    'store-yeouido': '여의도점', 'store-seongsu': '성수점'
  };

  setDefaultDates();
  bindEvents();
  void loadJobs(true);

  function bindEvents() {
    loginForm.addEventListener('submit', handleLogin);
    document.getElementById('demo-login-button').addEventListener('click', handleDemoLogin);
    reprocessingForm.addEventListener('submit', prepareReprocessing);
    excelExportForm.addEventListener('submit', downloadExcel);
    document.getElementById('logout-button').addEventListener('click', logout);
    document.getElementById('status-filters').addEventListener('click', changeFilter);
    historyPrevious.addEventListener('click', function () {
      pageOffset = Math.max(0, pageOffset - PAGE_LIMIT);
      void loadJobs(true);
    });
    historyNext.addEventListener('click', function () {
      if (!pageInfo.hasMore) return;
      pageOffset += PAGE_LIMIT;
      void loadJobs(true);
    });
    modalClose.addEventListener('click', closeModal);
    backdrop.addEventListener('click', function (event) { if (event.target === backdrop) closeModal(); });
    document.addEventListener('keydown', handleModalKeys);

    document.querySelectorAll('.generate-report-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var type = btn.getAttribute('data-type');
        window.location.href = '/admin/api/reports/download?type=' + type;
      });
    });

    document.querySelectorAll('.preview-report-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var type = btn.getAttribute('data-type');
        void previewReport(type, btn);
      });
    });

    document.querySelectorAll('.schedule-toggle').forEach(function (toggle) {
      toggle.addEventListener('change', async function () {
        var id = toggle.getAttribute('data-sched-id');
        var active = toggle.checked;
        try {
          await api('/admin/api/reports/schedules/toggle', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: id, active: active })
          });
          showToast('스케줄러 설정이 저장되었습니다.');
        } catch (err) {
          showToast('스케줄러 설정 변경 실패: ' + err.message, true);
        }
      });
    });

    var hmFilters = document.getElementById('heatmap-filters');
    if (hmFilters) {
      hmFilters.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-mode]');
        if (!btn) return;
        heatmapMode = btn.dataset.mode;
        hmFilters.querySelectorAll('.filter-tab').forEach(function (tab) {
          tab.classList.toggle('active', tab === btn);
        });
        renderHeatmap();
      });
    }

    bindNavTabs();
  }

  function bindNavTabs() {
    var tabs = document.querySelectorAll('.main-nav-btn');
    var contents = document.querySelectorAll('.main-tab-content');
    var grafanaFrame = document.getElementById('grafana-embed-frame');
    var grafanaDashBtns = document.querySelectorAll('#tab-grafana .grafana-dash-btn');
    var grafanaExternal = document.getElementById('grafana-open-external');
    var openGrafanaTab = document.getElementById('open-grafana-tab');
    var openLookerStudioTab = document.getElementById('open-lookerstudio-tab');
    var lookerFrame = document.getElementById('lookerstudio-embed-frame');
    var lookerReloadBtn = document.getElementById('lookerstudio-reload-btn');

    function grafanaUrl(uid, slug) {
      var currentTheme = document.documentElement.getAttribute('data-theme') || 'light';
      var safeUid = (uid && uid !== 'null' && uid !== 'undefined') ? uid : 'pos-scm-overview';
      var safeSlug = (slug && slug !== 'null' && slug !== 'undefined') ? slug : 'overview';
      return '/grafana/d/' + safeUid + '/' + safeSlug + '?orgId=1&kiosk&theme=' + currentTheme;
    }

    function loadGrafanaDash(uid, slug) {
      if (!grafanaFrame) return;
      var safeUid = (uid && uid !== 'null' && uid !== 'undefined') ? uid : 'pos-scm-overview';
      var safeSlug = (slug && slug !== 'null' && slug !== 'undefined') ? slug : 'overview';
      var url = grafanaUrl(safeUid, safeSlug);
      if (grafanaFrame.getAttribute('src') !== url) {
        grafanaFrame.setAttribute('src', url);
      }
      if (grafanaExternal) {
        grafanaExternal.href = '/grafana/d/' + safeUid + '/' + safeSlug + '?orgId=1';
      }
    }

    function switchTab(tabId) {
      tabs.forEach(function (tab) {
        var active = tab.getAttribute('data-tab') === tabId;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      contents.forEach(function (content) {
        content.style.display = content.id === tabId ? 'block' : 'none';
      });
      if (tabId === 'tab-ingestion') {
        renderHeatmap();
      }
      if (tabId === 'tab-grafana') {
        var activeDash = document.querySelector('#tab-grafana .grafana-dash-btn.active') ||
                         document.querySelector('#tab-grafana .grafana-dash-btn[data-uid="pos-scm-overview"]');
        var uid = (activeDash && activeDash.getAttribute('data-uid')) || 'pos-scm-overview';
        var slug = (activeDash && activeDash.getAttribute('data-slug')) || 'overview';
        loadGrafanaDash(uid, slug);
      }
      if (tabId === 'tab-users') {
        loadUsers();
      }
      try {
        history.replaceState(null, '', '#' + tabId.replace('tab-', ''));
      } catch (_e) {}
    }

    tabs.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.getAttribute('data-tab');
        switchTab(target);
      });
    });

    grafanaDashBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        grafanaDashBtns.forEach(function (other) {
          var on = other === btn;
          other.classList.toggle('active', on);
          other.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        var uid = btn.getAttribute('data-uid') || 'pos-scm-overview';
        var slug = btn.getAttribute('data-slug') || 'overview';
        loadGrafanaDash(uid, slug);
      });
    });

    if (openGrafanaTab) {
      openGrafanaTab.addEventListener('click', function () {
        switchTab('tab-grafana');
      });
    }

    if (openLookerStudioTab) {
      openLookerStudioTab.addEventListener('click', function () {
        switchTab('tab-lookerstudio');
      });
    }

    if (lookerReloadBtn && lookerFrame) {
      lookerReloadBtn.addEventListener('click', function () {
        var curSrc = lookerFrame.getAttribute('src');
        lookerFrame.setAttribute('src', '');
        setTimeout(function () {
          lookerFrame.setAttribute('src', curSrc);
        }, 50);
      });
    }

    var btnViewCloud = document.getElementById('btn-view-cloud');
    var btnViewBuiltin = document.getElementById('btn-view-builtin');
    var bannerSwitchBuiltin = document.getElementById('banner-switch-builtin');
    var guideBanner = document.getElementById('lookerstudio-guide-banner');
    var staticBanner = document.getElementById('lookerstudio-static-banner');

    function setLookerView(mode) {
      if (!lookerFrame) return;
      if (mode === 'builtin') {
        lookerFrame.setAttribute('src', '/looker');
        if (btnViewBuiltin) {
          btnViewBuiltin.classList.add('active');
          btnViewBuiltin.setAttribute('aria-selected', 'true');
        }
        if (btnViewCloud) {
          btnViewCloud.classList.remove('active');
          btnViewCloud.setAttribute('aria-selected', 'false');
        }
        if (guideBanner) guideBanner.style.display = 'none';
        if (staticBanner) staticBanner.style.display = 'none';
      } else {
        lookerFrame.setAttribute('src', 'https://lookerstudio.google.com/embed/reporting/26f909fc-3e8c-4adb-93f7-e347e98a0e39');
        if (btnViewCloud) {
          btnViewCloud.classList.add('active');
          btnViewCloud.setAttribute('aria-selected', 'true');
        }
        if (btnViewBuiltin) {
          btnViewBuiltin.classList.remove('active');
          btnViewBuiltin.setAttribute('aria-selected', 'false');
        }
        if (guideBanner) guideBanner.style.display = 'flex';
        if (staticBanner) staticBanner.style.display = 'flex';
      }
    }

    if (btnViewCloud) {
      btnViewCloud.addEventListener('click', function () { setLookerView('cloud'); });
    }
    if (btnViewBuiltin) {
      btnViewBuiltin.addEventListener('click', function () { setLookerView('builtin'); });
    }
    if (bannerSwitchBuiltin) {
      bannerSwitchBuiltin.addEventListener('click', function () { setLookerView('builtin'); });
    }

    var hash = window.location.hash.replace('#', '');
    if (hash === 'export') switchTab('tab-export');
    else if (hash === 'reports') switchTab('tab-reports');
    else if (hash === 'grafana') switchTab('tab-grafana');
    else if (hash === 'lookerstudio' || hash === 'looker') switchTab('tab-lookerstudio');
    else if (hash === 'users' || hash === 'approval') switchTab('tab-users');
    else switchTab('tab-ingestion');

    var usersRefreshBtn = document.getElementById('users-refresh-btn');
    if (usersRefreshBtn) {
      usersRefreshBtn.addEventListener('click', function () {
        loadUsers();
      });
    }
  }

  async function handleLogin(event) {
    event.preventDefault();
    hideError(loginError);
    var button = loginForm.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: document.getElementById('admin-password').value })
      });
      document.getElementById('admin-password').value = '';
      showConsole();
      await loadJobs(true);
    } catch (error) {
      showError(loginError, error.message || '관리자 비밀번호를 확인해 주세요.');
    } finally {
      button.disabled = false;
    }
  }

  async function handleDemoLogin() {
    hideError(loginError);
    var button = document.getElementById('demo-login-button');
    button.disabled = true;
    try {
      await api('/admin/demo-login', { method: 'POST' });
      showConsole();
      await loadJobs(true);
    } catch (error) {
      showError(loginError, error.message || '데모 로그인에 실패했습니다.');
    } finally {
      button.disabled = false;
    }
  }

  async function logout() {
    try { await api('/admin/logout', { method: 'POST' }); } catch (_error) { /* local session still closes */ }
    stopPolling();
    consoleView.hidden = true;
    loginView.hidden = false;
    document.getElementById('admin-password').focus();
  }

  function prepareReprocessing(event) {
    event.preventDefault();
    hideError(formError);
    var fromInput = document.getElementById('date-from');
    var toInput = document.getElementById('date-to');
    var from = parseKstDateTimeLocal(fromInput.value);
    var to = parseKstDateTimeLocal(toInput.value);
    fromInput.removeAttribute('aria-invalid');
    toInput.removeAttribute('aria-invalid');
    if (!from || !to) {
      fromInput.setAttribute('aria-invalid', 'true');
      toInput.setAttribute('aria-invalid', 'true');
      return showError(formError, '유효한 시작·종료 일시를 모두 입력해 주세요.');
    }
    if (from > to) {
      fromInput.setAttribute('aria-invalid', 'true');
      toInput.setAttribute('aria-invalid', 'true');
      return showError(formError, '수집 시작 일시는 종료 일시보다 늦을 수 없습니다.');
    }
    if (to > new Date()) {
      toInput.setAttribute('aria-invalid', 'true');
      return showError(formError, '수집 종료 일시는 현재 시각보다 미래일 수 없습니다.');
    }
    pendingRequest = {
      type: document.getElementById('data-type').value,
      from: from.toISOString(),
      to: to.toISOString(),
      storeId: document.getElementById('store-id').value
    };
    openCreateConfirmation(event.submitter || reprocessingForm.querySelector('button[type="submit"]'));
  }

  function openCreateConfirmation(trigger) {
    var ranges = splitRange(pendingRequest.from, pendingRequest.to);
    var typeMultiplier = pendingRequest.type === 'all' ? 3 : 1;
    var totalJobs = ranges.length * typeMultiplier;
    modalTitle.textContent = ranges.length > 1
      ? '재수집 작업 자동 분할 및 실행 확인'
      : '재수집 작업 실행 확인';
    modalDescription.replaceChildren();
    var intro = element('p');
    intro.textContent = ranges.length > 1
      ? '선택하신 기간은 단일 작업 최대 허용 범위(31일)를 초과합니다. 시스템 안정성을 위해 ' + totalJobs + '건으로 분할하여 순차 실행합니다.'
      : '아래 조건으로 재수집 작업을 등록합니다. 입력한 범위와 지점을 확인해 주세요.';
    modalDescription.appendChild(intro);

    var summary = element('p', 'cell-primary');
    summary.textContent = typeNames[pendingRequest.type] + ' · ' + (storeNames[pendingRequest.storeId] || '전 지점') + ' · 총 ' + totalJobs + '건';
    modalDescription.appendChild(summary);
    var list = element('ol', 'preview-list');
    ranges.forEach(function (range, index) {
      var item = element('li', 'mono');
      item.textContent = (index + 1) + '차 범위 · ' + formatKst(range.from) + ' → ' + formatKst(range.to);
      list.appendChild(item);
    });
    modalDescription.appendChild(list);
    var info = element('div', 'info-box');
    info.textContent = 'ℹ 안내: 기존 적재 데이터는 삭제되지 않으며, 동일 레코드는 안전하게 무시되거나 최신 상태로 갱신(UPSERT)됩니다.';
    modalDescription.appendChild(info);

    modalActions.replaceChildren(
      actionButton('취소', 'button button-secondary', closeModal),
      actionButton(ranges.length > 1 ? '분할 작업 일괄 등록' : '확인 후 실행', 'button button-primary', submitReprocessing)
    );
    openModal(trigger);
  }

  async function submitReprocessing(event) {
    var button = event.currentTarget;
    button.disabled = true;
    try {
      var result = await api('/admin/api/reprocessing', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pendingRequest)
      });
      closeModal();
      pendingRequest = null;
      pageOffset = 0;
      showToast('총 ' + result.jobs.length + '건의 재수집 작업이 큐에 등록되었습니다. 순차 처리를 시작합니다.');
      await loadJobs(false);
    } catch (error) {
      showToast(error.message || '재수집 작업을 등록하지 못했습니다.', true);
      button.disabled = false;
    }
  }

  async function downloadExcel(event) {
    event.preventDefault();
    hideError(excelExportError);
    var from = document.getElementById('export-from').value;
    var to = document.getElementById('export-to').value;
    var fromDate = new Date(from + 'T00:00:00+09:00');
    var toDate = new Date(to + 'T00:00:00+09:00');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)
      || Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      return showError(excelExportError, '유효한 시작·종료 날짜를 입력해 주세요.');
    }
    if (fromDate > toDate) return showError(excelExportError, '기간 시작일은 종료일보다 늦을 수 없습니다.');
    if ((toDate.getTime() - fromDate.getTime()) / DAY_MS > 365) {
      return showError(excelExportError, '한 번에 최대 366일까지 다운로드할 수 있습니다.');
    }
    if (to > kstDate(new Date())) return showError(excelExportError, '종료일은 오늘보다 미래일 수 없습니다.');

    var params = new URLSearchParams({
      from: from,
      to: to,
      type: document.getElementById('export-type').value
    });
    var store = document.getElementById('export-store').value;
    var category = document.getElementById('export-category').value;
    if (store) params.set('storeId', store);
    if (category) params.set('category', category);
    var button = document.getElementById('excel-export-button');
    var originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = 'Excel 생성 중…';
    try {
      var response = await fetch('/admin/api/export.xlsx?' + params.toString(), { credentials: 'same-origin' });
      if (!response.ok) {
        var errorData = await response.json().catch(function () { return {}; });
        var error = new Error(errorData.message || 'Excel 파일을 생성하지 못했습니다.');
        error.status = response.status;
        throw error;
      }
      var blob = await response.blob();
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = 'pos-scm-분석-' + from + '_' + to + '.xlsx';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast('선택한 분석 데이터를 Excel 파일로 저장했습니다.');
    } catch (error) {
      if (error.status === 401) {
        stopPolling();
        consoleView.hidden = true;
        loginView.hidden = false;
      }
      showError(excelExportError, error.message || 'Excel 파일을 생성하지 못했습니다.');
    } finally {
      button.disabled = false;
      button.textContent = originalLabel;
    }
  }

  async function loadJobs(initial) {
    if (initial) {
      historyLoading.hidden = false;
      historyEmpty.hidden = true;
      historyWrap.hidden = true;
    }
    try {
      var listUrl = '/admin/api/reprocessing?limit=' + PAGE_LIMIT + '&offset=' + pageOffset;
      if (activeFilter !== 'all') listUrl += '&status=' + encodeURIComponent(activeFilter);
      var data = await api(listUrl);
      jobs = data.jobs;
      currentActiveJobs = data.activeJobs || jobs.filter(function (job) {
        return ['PENDING', 'RUNNING', 'CANCEL_REQUESTED'].includes(job.status);
      });
      pageInfo = data.page || {
        limit: PAGE_LIMIT, offset: pageOffset, total: jobs.length,
        hasMore: false, nextCursor: null
      };
      showConsole();
      renderJobs();
      lastUpdated.textContent = '마지막 갱신 ' + new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit'
      }).format(new Date()) + ' (KST)';
    } catch (error) {
      if (error.status === 401) {
        stopPolling();
        consoleView.hidden = true;
        loginView.hidden = false;
        var urlParams = new URLSearchParams(window.location.search);
        var errCode = urlParams.get('error');
        if (errCode === 'account_blocked') {
          showError(loginError, '관리자에 의해 이용이 제한(차단)된 계정입니다. 시스템 관리자에게 문의하세요.');
        } else if (errCode === 'google_cancelled') {
          showError(loginError, 'Google 로그인이 취소되었습니다.');
        } else if (errCode) {
          showError(loginError, '인증 처리 중 오류가 발생했습니다. (' + errCode + ')');
        }
      } else if (!initial) {
        showToast('서버와의 통신이 원활하지 않습니다. 잠시 후 다시 시도해 주세요.', true);
      }
    } finally {
      historyLoading.hidden = true;
    }
  }

  function showConsole() {
    loginView.hidden = true;
    consoleView.hidden = false;
    void updateCurrentUser();
    void loadHeatmap();
    if (!pollTimer) pollTimer = window.setInterval(function () { void loadJobs(false); }, POLL_INTERVAL_MS);
  }

  async function updateCurrentUser() {
    try {
      var me = await api('/admin/api/me');
      var userEl = document.getElementById('session-user-name');
      if (userEl && me && me.actor) {
        userEl.textContent = me.actor;
      }
    } catch (_e) {}
  }

  function stopPolling() {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = null;
  }

  function renderJobs() {
    renderActiveJobs();
    renderHistory();
    renderPagination();
  }

  function renderActiveJobs() {
    activeJobs.replaceChildren();
    var active = currentActiveJobs;
    if (active.length === 0) {
      var empty = element('div', 'active-card');
      var title = element('strong');
      title.textContent = '현재 진행 중인 작업이 없습니다.';
      var copy = element('p', 'job-meta');
      copy.textContent = '대기열이 비어 있습니다. 새로운 작업을 등록하면 여기에 실시간으로 표시됩니다.';
      empty.append(title, copy);
      activeJobs.appendChild(empty);
      return;
    }
    active.forEach(function (job) {
      var card = element('article', 'active-card');
      var header = element('div', 'active-card-header');
      var identity = element('div');
      var title = element('h3', 'job-title');
      title.textContent = '#' + job.id + ' · ' + typeNames[job.type];
      var meta = element('p', 'job-meta');
      meta.textContent = (storeNames[job.storeId] || '전 지점') + ' · ' + shortDate(job.from) + ' → ' + shortDate(job.to);
      identity.append(title, meta);
      header.append(identity, statusBadge(job.status));
      var progress = element('div', 'progress-track');
      progress.setAttribute('role', 'progressbar');
      progress.setAttribute('aria-valuemin', '0');
      progress.setAttribute('aria-valuemax', '100');
      progress.setAttribute('aria-live', 'polite');
      var progressValue = Math.max(0, Math.min(100, Number(job.progress) || 0));
      progress.setAttribute('aria-valuenow', String(progressValue));
      progress.setAttribute('aria-valuetext', progressValue + '% 처리됨');
      var progressBar = element('div', 'progress-bar');
      progressBar.style.width = progressValue + '%';
      progress.appendChild(progressBar);
      var progressText = element('p', 'progress-text');
      progressText.textContent = progressValue + '% · ' + (job.status === 'CANCELLED' ? '취소 시점까지 처리됨' : '요청 범위 기준');
      card.append(header, progress, progressText, metricGrid(job));
      if (job.status === 'PENDING' || job.status === 'RUNNING') {
        var footer = element('div', 'active-card-footer');
        footer.appendChild(actionButton('수집 중단 요청', 'button button-danger button-small', function (event) {
          openCancelConfirmation(job, event.currentTarget);
        }));
        card.appendChild(footer);
      }
      activeJobs.appendChild(card);
    });
  }

  function renderHistory() {
    historyBody.replaceChildren();
    var filtered = jobs;
    historyEmpty.hidden = filtered.length !== 0;
    historyWrap.hidden = filtered.length === 0;
    filtered.forEach(function (job) {
      var row = document.createElement('tr');
      row.append(
        tableCell('작업', jobIdentity(job)),
        tableCell('요청 범위', rangeNode(job)),
        tableCell('상태', historyStatus(job)),
        countCell('수신', job.received), countCell('신규', job.inserted), countCell('갱신', job.updated),
        countCell('동일', job.unchanged), countCell('격리', job.quarantined), countCell('실패', job.failed),
        tableCell('작업', actionNodes(job))
      );
      historyBody.appendChild(row);
    });
  }

  function renderPagination() {
    var totalPages = Math.max(1, Math.ceil(pageInfo.total / pageInfo.limit));
    var currentPage = Math.min(totalPages, Math.floor(pageInfo.offset / pageInfo.limit) + 1);
    historyPageStatus.textContent = currentPage + ' / ' + totalPages + ' 페이지 · 총 ' + formatCount(pageInfo.total);
    historyPrevious.disabled = pageInfo.offset <= 0;
    historyNext.disabled = !pageInfo.hasMore;
  }

  function jobIdentity(job) {
    var box = element('span');
    var primary = element('span', 'cell-primary mono');
    primary.textContent = '#' + job.id + ' · ' + typeNames[job.type];
    var secondary = element('span', 'cell-secondary');
    secondary.textContent = (storeNames[job.storeId] || '전 지점') + ' · ' + job.requestedBy;
    box.append(primary, secondary);
    return box;
  }

  function rangeNode(job) {
    var box = element('span', 'mono');
    var from = element('span', 'cell-primary');
    from.textContent = formatKst(job.from);
    var to = element('span', 'cell-secondary');
    to.textContent = '→ ' + formatKst(job.to);
    box.append(from, to);
    return box;
  }

  function actionNodes(job) {
    var box = element('div', 'actions');
    if (job.quarantined > 0 || job.failed > 0 || job.errorMessage) {
      box.appendChild(actionButton('오류 상세', 'button button-secondary button-small', function (event) {
        void openErrorDetails(job, event.currentTarget);
      }));
    }
    if (['FAILED', 'PARTIAL', 'CANCELLED'].includes(job.status)) {
      box.appendChild(actionButton('실패 작업 재실행', 'button button-primary button-small', function () {
        void retryJob(job.id);
      }));
    }
    if (job.status === 'PENDING' || job.status === 'RUNNING') {
      box.appendChild(actionButton('수집 중단 요청', 'button button-danger button-small', function (event) {
        openCancelConfirmation(job, event.currentTarget);
      }));
    }
    if (box.childNodes.length === 0) {
      var done = element('span', 'cell-secondary');
      done.textContent = '완료';
      box.appendChild(done);
    }
    return box;
  }

  function openCancelConfirmation(job, trigger) {
    modalTitle.textContent = '재수집 작업 중단 확인';
    modalDescription.replaceChildren();
    var copy = element('p');
    copy.textContent = '작업 #' + job.id + '의 중단을 요청합니다. 현재 처리 중인 페이지 트랜잭션은 안전하게 커밋한 뒤 다음 페이지부터 중단됩니다.';
    var info = element('div', 'info-box');
    info.textContent = '이미 반영된 데이터와 체크포인트는 유지되며 기존 데이터를 삭제하거나 되돌리지 않습니다.';
    modalDescription.append(copy, info);
    modalActions.replaceChildren(
      actionButton('계속 실행', 'button button-secondary', closeModal),
      actionButton('취소 실행', 'button button-danger', async function (event) {
        event.currentTarget.disabled = true;
        try {
          await api('/admin/api/reprocessing/' + job.id + '/cancel', { method: 'POST' });
          closeModal();
          showToast('작업 중단 요청이 접수되었습니다. 현재 처리 중인 페이지 커밋 후 종료됩니다.');
          await loadJobs(false);
        } catch (error) {
          showToast(error.message, true);
          event.currentTarget.disabled = false;
        }
      })
    );
    openModal(trigger);
  }

  async function retryJob(jobId) {
    try {
      var result = await api('/admin/api/reprocessing/' + jobId + '/retry', { method: 'POST' });
      showToast('재시도 작업(' + result.job.id + ')이 등록되었습니다.');
      await loadJobs(false);
    } catch (error) {
      showToast(error.message, true);
    }
  }

  async function openErrorDetails(job, trigger) {
    try {
      var data = await api('/admin/api/reprocessing/' + job.id);
      modalTitle.textContent = '격리 및 오류 원인 확인';
      modalDescription.replaceChildren();
      var summary = element('p', 'mono');
      summary.textContent = '작업 #' + job.id + ' · 격리 ' + formatCount(job.quarantined) + ' · 실패 ' + formatCount(job.failed);
      modalDescription.appendChild(summary);
      var list = element('div', 'error-list');
      if (data.errors.length === 0 && job.errorMessage) {
        data.errors.push({ code: 'REPROCESSING_FAILED', message: job.errorMessage, kind: 'failure' });
      }
      if (data.errors.length === 0) {
        var noErrors = element('p');
        noErrors.textContent = '저장된 상세 오류가 없습니다.';
        list.appendChild(noErrors);
      }
      data.errors.forEach(function (error) {
        var item = element('article', 'error-item');
        var code = element('div', 'error-code');
        code.textContent = String(error.code || 'UNKNOWN_ERROR');
        var message = element('p');
        message.textContent = String(error.message || '상세 메시지가 없습니다.');
        item.append(code, message);
        if (error.payload) {
          var payload = element('pre', 'payload');
          payload.textContent = JSON.stringify(error.payload, null, 2);
          item.appendChild(payload);
        }
        list.appendChild(item);
      });
      modalDescription.appendChild(list);
      modalActions.replaceChildren(
        actionButton('클립보드 복사', 'button button-secondary', async function () {
          await navigator.clipboard.writeText(modalDescription.textContent || '');
          showToast('오류 요약을 클립보드에 복사했습니다.');
        }),
        actionButton('닫기', 'button button-primary', closeModal)
      );
      openModal(trigger);
    } catch (error) {
      showToast(error.message, true);
    }
  }

  function changeFilter(event) {
    var button = event.target.closest('button[data-filter]');
    if (!button) return;
    activeFilter = button.dataset.filter;
    pageOffset = 0;
    document.querySelectorAll('.filter-tab').forEach(function (tab) {
      var selected = tab === button;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-pressed', selected ? 'true' : 'false');
    });
    void loadJobs(true);
  }

  function metricGrid(job) {
    var grid = element('div', 'metric-grid');
    [['수신', job.received], ['신규', job.inserted], ['갱신', job.updated], ['동일', job.unchanged], ['격리', job.quarantined], ['실패', job.failed]]
      .forEach(function (entry) {
        var metric = element('div', 'metric');
        var label = element('span', 'metric-label');
        label.textContent = entry[0];
        var value = element('span', 'metric-value');
        value.textContent = formatCount(entry[1]);
        metric.append(label, value);
        grid.appendChild(metric);
      });
    return grid;
  }

  function statusBadge(status) {
    var meta = statusMeta[status] || ['?', status];
    var badge = element('span', 'status-badge status-' + (statusMeta[status] ? status : 'PENDING'));
    badge.textContent = meta[0] + ' ' + meta[1];
    return badge;
  }

  function historyStatus(job) {
    var box = element('span');
    box.appendChild(statusBadge(job.status));
    if (job.status === 'CANCELLED') {
      var cancelledProgress = element('span', 'cell-secondary');
      cancelledProgress.textContent = (Number(job.progress) || 0) + '%에서 취소';
      box.appendChild(cancelledProgress);
    }
    return box;
  }

  function tableCell(label, content) {
    var cell = document.createElement('td');
    cell.dataset.label = label;
    if (content instanceof Node) cell.appendChild(content);
    else cell.textContent = String(content);
    return cell;
  }

  function countCell(label, count) {
    var value = element('span', 'mono');
    value.textContent = formatCount(count);
    return tableCell(label, value);
  }

  function openModal(trigger) {
    modalTrigger = trigger || document.activeElement;
    backdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    window.setTimeout(function () {
      var focusable = modal.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (focusable) focusable.focus();
    }, 0);
  }

  function closeModal() {
    backdrop.hidden = true;
    document.body.style.overflow = '';
    if (modalTrigger && typeof modalTrigger.focus === 'function') modalTrigger.focus();
    modalTrigger = null;
  }

  function handleModalKeys(event) {
    if (backdrop.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = Array.from(modal.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'));
    if (focusable.length === 0) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function api(url, options) {
    var response = await fetch(url, Object.assign({ credentials: 'same-origin' }, options || {}));
    var data = response.status === 204 ? null : await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var error = new Error(data.message || '요청을 처리하지 못했습니다.');
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function actionButton(label, className, handler) {
    var button = element('button', className, label);
    button.type = 'button';
    button.addEventListener('click', handler);
    return button;
  }

  function splitRange(fromValue, toValue) {
    var ranges = [];
    var cursor = new Date(fromValue).getTime();
    var end = new Date(toValue).getTime();
    do {
      var rangeEnd = Math.min(cursor + 31 * DAY_MS, end);
      ranges.push({ from: new Date(cursor).toISOString(), to: new Date(rangeEnd).toISOString() });
      cursor = rangeEnd;
    } while (cursor < end);
    return ranges;
  }

  function setDefaultDates() {
    var now = new Date();
    var yesterday = new Date(now.getTime() - DAY_MS);
    document.getElementById('date-to').value = kstDateTimeLocal(now);
    document.getElementById('date-from').value = kstDateTimeLocal(yesterday);
    document.getElementById('export-to').value = kstDate(now);
    document.getElementById('export-from').value = kstDate(new Date(now.getTime() - 29 * DAY_MS));
  }

  function parseKstDateTimeLocal(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)) return null;
    var withSeconds = value.length === 16 ? value + ':00' : value;
    var parsed = new Date(withSeconds + '+09:00');
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  function kstDateTimeLocal(date) {
    return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 16);
  }

  function kstDate(date) {
    return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
  }

  function formatKst(value) {
    return new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date(value)).replace(/\. /g, '-').replace('.', '') + ' (KST)';
  }

  function shortDate(value) {
    return new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(value));
  }

  function formatCount(value) {
    return new Intl.NumberFormat('ko-KR').format(Number(value) || 0) + '건';
  }

  function showError(node, message) {
    node.textContent = message;
    node.hidden = false;
  }

  function hideError(node) {
    node.textContent = '';
    node.hidden = true;
  }

  var toastTimer;
  function showToast(message, isError) {
    window.clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.toggle('error', Boolean(isError));
    toast.hidden = false;
    toastTimer = window.setTimeout(function () { toast.hidden = true; }, 5000);
  }

  async function previewReport(type, trigger) {
    modalTrigger = trigger;
    modalTitle.textContent = type === 'daily' ? '📅 일간 경영 리포트 요약' : type === 'weekly' ? '📊 주간 성과 종합 리포트 요약' : '📈 월간 결산 분석 리포트 요약';
    modalDescription.innerHTML = '<p>리포트 데이터를 집계 중입니다...</p>';
    modalActions.innerHTML = '';
    openModal();

    try {
      var data = await api('/admin/api/reports/summary?type=' + type);
      var kpis = data.kpis;

      var contentHtml = '<div class="briefing-modal-kpis">' +
          '<div class="briefing-kpi-card"><div class="briefing-kpi-label">순매출액</div><div class="briefing-kpi-val">₩' + Number(kpis.net_sales).toLocaleString('ko-KR') + '</div></div>' +
          '<div class="briefing-kpi-card"><div class="briefing-kpi-label">생산 달성률</div><div class="briefing-kpi-val">' + kpis.achievement_rate + '%</div></div>' +
          '<div class="briefing-kpi-card"><div class="briefing-kpi-label">평균 객단가</div><div class="briefing-kpi-val">₩' + Number(kpis.atv).toLocaleString('ko-KR') + '</div></div>' +
          '<div class="briefing-kpi-card"><div class="briefing-kpi-label">폐기 손실액</div><div class="briefing-kpi-val" style="color:#f87171;">₩' + Number(kpis.estimated_loss_amount).toLocaleString('ko-KR') + '</div></div>' +
        '</div>' +
        '<h4 style="margin: 14px 0 8px; font-size: 13px; color: #f8fafc;">🏆 지점별 성과 순위 (Top 5)</h4>' +
        '<table style="width: 100%; font-size: 12px; border-collapse: collapse; text-align: left;">' +
          '<thead><tr style="border-bottom: 1px solid #334155; color: #94a3b8;">' +
            '<th style="padding: 6px;">순위</th><th style="padding: 6px;">지점명</th><th style="padding: 6px; text-align: right;">순매출액</th><th style="padding: 6px; text-align: right;">달성률</th><th style="padding: 6px; text-align: right;">폐기율</th>' +
          '</tr></thead>' +
          '<tbody>' +
            data.store_rankings.map(function (s) {
              return '<tr style="border-bottom: 1px solid rgba(255,255,255,0.05);">' +
                '<td style="padding: 6px;">' + (s.rank === 1 ? '🥇 ' : s.rank === 2 ? '🥈 ' : s.rank === 3 ? '🥉 ' : '') + s.rank + '위</td>' +
                '<td style="padding: 6px; font-weight: bold; color: #f1f5f9;">' + escapeHtml(s.store_name) + '</td>' +
                '<td style="padding: 6px; text-align: right;">₩' + Number(s.net_sales).toLocaleString('ko-KR') + '</td>' +
                '<td style="padding: 6px; text-align: right;">' + s.achievement_rate + '%</td>' +
                '<td style="padding: 6px; text-align: right;' + (s.waste_rate > 3 ? 'color:#f87171;' : '') + '">' + s.waste_rate + '%</td>' +
              '</tr>';
            }).join('') +
          '</tbody>' +
        '</table>';

      modalDescription.innerHTML = contentHtml;

      var downloadBtn = actionButton('📥 Excel 다운로드', 'button button-primary button-small', function () {
        window.location.href = '/admin/api/reports/download?type=' + type;
      });
      var closeBtn = actionButton('닫기', 'button button-secondary button-small', closeModal);
      modalActions.appendChild(closeBtn);
      modalActions.appendChild(downloadBtn);
      downloadBtn.focus();
    } catch (err) {
      modalDescription.innerHTML = '<p class="error-code">리포트 데이터를 불러오지 못했습니다: ' + escapeHtml(err.message) + '</p>';
      modalActions.appendChild(actionButton('닫기', 'button button-secondary button-small', closeModal));
    }
  }

  async function loadHeatmap(targetDate) {
    try {
      var url = '/admin/api/ingestion/heatmap' + (targetDate ? '?date=' + targetDate : '');
      var res = await api(url);
      heatmapResponse = res;
      todayDateStr = res.today || kstDate(new Date());

      var todayBadge = document.getElementById('hm-today-badge');
      if (todayBadge) todayBadge.textContent = res.date || todayDateStr;

      renderHeatmap();
    } catch (_e) {
      var grid = document.getElementById('heatmap-grid');
      if (grid) grid.innerHTML = '<p style="color:#94a3b8; font-size:13px; padding:10px;">수집 매트릭스 데이터를 불러오지 못했습니다.</p>';
    }
  }

  function renderHeatmap() {
    var container = document.getElementById('heatmap-grid');
    if (!container || !heatmapResponse) return;

    var slots = heatmapResponse.slots || [];
    var summary = heatmapResponse.summary || {};
    var date = heatmapResponse.date || todayDateStr;
    var isToday = (date === heatmapResponse.today);
    var currentTime = heatmapResponse.currentTime || '12:00';

    var curParts = currentTime.split(':');
    var curHour = parseInt(curParts[0], 10) || 0;
    var curMin = parseInt(curParts[1], 10) || 0;
    var currentSlotIndex = isToday ? Math.min(143, Math.max(0, Math.floor((curHour * 60 + curMin) / 10))) : 144;

    // 0. Update Today Focus Card
    var todayLabelEl = document.getElementById('today-full-label');
    var todayRecsEl = document.getElementById('today-recs-val');
    var todaySalesEl = document.getElementById('today-sales-val');
    var todayProdEl = document.getElementById('today-prod-val');
    var todayDiscEl = document.getElementById('today-disc-val');
    var todayIntegrityEl = document.getElementById('today-integrity-badge');

    if (todayLabelEl) {
      var dObj = new Date(date + 'T00:00:00+09:00');
      var dayStr = ['일', '월', '화', '수', '목', '금', '토'][dObj.getDay()];
      todayLabelEl.textContent = date.slice(0, 4) + '년 ' + Number(date.slice(5, 7)) + '월 ' + Number(date.slice(8, 10)) + '일 (' + dayStr + ') · 오늘 10분 실시간 수집 현황';
    }
    if (todayRecsEl) todayRecsEl.textContent = Number(summary.total_records || 0).toLocaleString('ko-KR') + '건';
    if (todaySalesEl) todaySalesEl.textContent = Number(summary.total_sales || 0).toLocaleString('ko-KR') + '건';
    if (todayProdEl) todayProdEl.textContent = Number(summary.total_production || 0).toLocaleString('ko-KR') + '건';
    if (todayDiscEl) todayDiscEl.textContent = Number(summary.total_discounts || 0).toLocaleString('ko-KR') + '건';
    if (todayIntegrityEl) {
      var failedTotal = Number(summary.failed_runs || 0) + Number(summary.failed_records || 0) + Number(summary.quarantined_records || 0);
      if (failedTotal > 0) {
        todayIntegrityEl.textContent = '⚠️ 실패/오류 ' + failedTotal.toLocaleString('ko-KR') + '건 감지';
        todayIntegrityEl.style.color = '#ef4444';
      } else {
        todayIntegrityEl.textContent = '✓ 실패 0건 (100% 정상 수집)';
        todayIntegrityEl.style.color = '#4ade80';
      }
    }

    var todayBtn = document.getElementById('today-reprocess-quick-btn');
    if (todayBtn && !todayBtn._bound) {
      todayBtn._bound = true;
      todayBtn.addEventListener('click', function () {
        var fromInput = document.getElementById('date-from');
        var toInput = document.getElementById('date-to');
        if (fromInput && toInput) {
          fromInput.value = date + 'T00:00';
          toInput.value = date + 'T23:59';
          showToast('오늘(' + date + ') 날짜가 수동 재수집 일시로 입력되었습니다.');
          var form = document.getElementById('reprocessing-form');
          if (form) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }

    // 1. KPI 지표 갱신
    var successRateEl = document.getElementById('hm-success-rate');
    var todayStatusEl = document.getElementById('hm-today-status');
    var cleanStreakEl = document.getElementById('hm-clean-streak');
    var failureCountEl = document.getElementById('hm-failure-count');

    var failedRuns = Number(summary.failed_runs || 0);
    var failedRecords = Number(summary.failed_records || 0) + Number(summary.quarantined_records || 0);
    var totalRuns = Number(summary.total_runs || 0);

    var successRate = totalRuns > 0 ? (((totalRuns - failedRuns) / totalRuns) * 100).toFixed(1) : '100.0';
    if (successRateEl) {
      successRateEl.textContent = successRate + '%';
      successRateEl.style.color = Number(successRate) >= 99 ? '#4ade80' : '#f87171';
    }

    if (todayStatusEl) {
      if (failedRuns > 0 || failedRecords > 0) {
        todayStatusEl.textContent = '⚠️ 오류 발생 (' + (failedRuns + failedRecords) + '건)';
        todayStatusEl.style.color = '#ef4444';
      } else if (Number(summary.total_records || 0) > 0) {
        todayStatusEl.textContent = '✓ 정상 수집 (' + Number(summary.total_records).toLocaleString('ko-KR') + '건)';
        todayStatusEl.style.color = '#38bdf8';
      } else {
        todayStatusEl.textContent = '수집 대기 중';
        todayStatusEl.style.color = '#94a3b8';
      }
    }

    if (cleanStreakEl) {
      cleanStreakEl.textContent = failedRuns === 0 ? '전 시간대 무장애' : '이상 감지됨';
      cleanStreakEl.style.color = failedRuns === 0 ? '#4ade80' : '#ef4444';
    }

    if (failureCountEl) {
      var allF = failedRuns + failedRecords;
      if (allF === 0) {
        failureCountEl.textContent = '0건 (클린)';
        failureCountEl.style.color = '#4ade80';
      } else {
        failureCountEl.textContent = allF.toLocaleString('ko-KR') + '건 감지';
        failureCountEl.style.color = '#ef4444';
      }
    }

    // 2. Matrix Dimensions & Items (세로축 4개 수집 항목 x 가로축 144개 10분 슬롯)
    var items = [
      { key: 'sales', name: 'POS 매출', icon: '🛒', total: summary.total_sales, unit: '건' },
      { key: 'production', name: 'SCM 생산', icon: '🏭', total: summary.total_production, unit: '건' },
      { key: 'discounts', name: '할인 프로모션', icon: '🏷️', total: summary.total_discounts, unit: '건' },
      { key: 'total_runs', name: '파이프라인 가동', icon: '⚡', total: summary.total_runs, unit: '회' }
    ];

    var LABEL_WIDTH = 180;
    var CELL_WIDTH = 9;
    var CELL_GAP = 2.5;
    var STEP_X = CELL_WIDTH + CELL_GAP; // 11.5px
    var CELL_HEIGHT = 28;
    var ROW_GAP = 6;
    var STEP_Y = CELL_HEIGHT + ROW_GAP; // 34px
    var TOP_PAD = 44;
    var BOTTOM_PAD = 16;

    var width = LABEL_WIDTH + 144 * STEP_X + 24;
    var height = TOP_PAD + items.length * STEP_Y + BOTTOM_PAD;

    var svg = ['<svg width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" style="font-family: inherit; font-size: 11px; user-select: none; display: block;">'];

    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';

    // 시간 가이드 라인 및 시간 헤더 (1시간 단위 = 6슬롯)
    for (var s = 0; s < 144; s++) {
      var x = LABEL_WIDTH + s * STEP_X;
      if (s % 6 === 0) {
        var hour = s / 6;
        var hourLabel = String(hour).padStart(2, '0') + ':00';
        svg.push(
          '<line x1="' + x + '" y1="' + (TOP_PAD - 8) + '" x2="' + x + '" y2="' + (TOP_PAD + items.length * STEP_Y - 4) + '" stroke="' + (isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)') + '" stroke-dasharray="2,2"/>' +
          '<text x="' + x + '" y="' + (TOP_PAD - 12) + '" fill="' + (isDark ? '#94a3b8' : '#64748b') + '" font-size="10.5" font-weight="600" text-anchor="' + (hour === 0 ? 'start' : 'middle') + '">' + hourLabel + '</text>'
        );
      }
    }

    // 현재 시간대(NOW) 세로 기둥 표시 (오늘인 경우)
    if (isToday && currentSlotIndex >= 0 && currentSlotIndex < 144) {
      var curX = LABEL_WIDTH + currentSlotIndex * STEP_X;
      svg.push(
        '<rect x="' + (curX - 2) + '" y="' + (TOP_PAD - 4) + '" width="' + (CELL_WIDTH + 4) + '" height="' + (items.length * STEP_Y) + '" rx="4" fill="rgba(56, 189, 248, 0.12)" stroke="rgba(56, 189, 248, 0.4)" stroke-width="1"/>' +
        '<rect x="' + (curX - 18) + '" y="8" width="' + (CELL_WIDTH + 36) + '" height="20" rx="4" fill="#0284c7"/>' +
        '<text x="' + (curX + CELL_WIDTH / 2) + '" y="22" fill="#ffffff" font-size="10" font-weight="700" text-anchor="middle">📍 NOW (' + currentTime + ')</text>' +
        '<line x1="' + (curX + CELL_WIDTH / 2) + '" y1="28" x2="' + (curX + CELL_WIDTH / 2) + '" y2="' + (TOP_PAD - 4) + '" stroke="#0284c7" stroke-width="2"/>'
      );
    }

    // 각 행(수집 항목) 렌더링
    items.forEach(function (item, r) {
      var y = TOP_PAD + r * STEP_Y;

      var totalText = Number(item.total || 0).toLocaleString('ko-KR') + item.unit;
      svg.push(
        '<g class="matrix-row-label" style="cursor: default;">' +
          '<rect x="4" y="' + y + '" width="' + (LABEL_WIDTH - 12) + '" height="' + CELL_HEIGHT + '" rx="4" fill="' + (isDark ? 'rgba(255,255,255,0.02)' : 'rgba(15,23,42,0.02)') + '" stroke="' + (isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)') + '" stroke-width="1"/>' +
          '<text x="14" y="' + (y + 18) + '" fill="' + (isDark ? '#e2e8f0' : '#1e293b') + '" font-size="12" font-weight="600">' + item.icon + ' ' + item.name + '</text>' +
          '<text x="' + (LABEL_WIDTH - 20) + '" y="' + (y + 18) + '" fill="' + (isDark ? '#38bdf8' : '#0284c7') + '" font-size="11" font-weight="700" font-family="\'JetBrains Mono\', monospace" text-anchor="end">' + totalText + '</text>' +
        '</g>'
      );

      // 144개 10분 타일 렌더링
      slots.forEach(function (slot, s) {
        var x = LABEL_WIDTH + s * STEP_X;
        var isFuture = isToday && (s > currentSlotIndex);
        var isCurrent = isToday && (s === currentSlotIndex);
        var val = Number(slot[item.key] || 0);
        var fRuns = Number(slot.failed_runs || 0);
        var fRecs = Number(slot.failed_records || 0) + Number(slot.quarantined_records || 0);
        var hasFailure = (fRuns > 0 || fRecs > 0);

        var color = isDark ? '#161b22' : '#e2e8f0';
        var stroke = isDark ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.05)';
        var strokeWidth = '1';
        var dash = '';

        if (isFuture) {
          color = isDark ? '#090d14' : '#f8fafc';
          stroke = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(15,23,42,0.08)';
          dash = 'stroke-dasharray="2,1"';
        } else if (hasFailure) {
          color = '#ef4444';
          stroke = '#f87171';
          strokeWidth = '2';
        } else if (heatmapMode === 'failures') {
          color = val > 0 ? '#059669' : (isDark ? '#161b22' : '#e2e8f0');
        } else if (val > 0) {
          if (item.key === 'total_runs') {
            color = '#10b981';
          } else if (val < 20) {
            color = isDark ? '#0e4429' : '#86efac';
          } else if (val < 50) {
            color = isDark ? '#006d32' : '#4ade80';
          } else if (val < 65) {
            color = isDark ? '#26a641' : '#22c55e';
          } else {
            color = isDark ? '#39d353' : '#16a34a';
          }
        }

        if (isCurrent) {
          stroke = isDark ? '#38bdf8' : '#0284c7';
          strokeWidth = '2.5';
        }

        var sHour = String(Math.floor(s / 6)).padStart(2, '0');
        var sMin = String((s % 6) * 10).padStart(2, '0');
        var eMin = String((s % 6) * 10 + 9).padStart(2, '0');
        var slotTimeStr = sHour + ':' + sMin + ' ~ ' + sHour + ':' + eMin;

        var tooltip = date + ' ' + slotTimeStr + '\n' +
          item.icon + ' ' + item.name + ': ' + (isFuture ? '수집 예정' : val.toLocaleString('ko-KR') + item.unit);

        if (hasFailure) {
          tooltip += '\n🚨 실패 발생: 실행 실패 ' + fRuns + '회 / 격리·오류 ' + fRecs + '건' +
            '\n💡 클릭하여 해당 10분 구간 재수집을 실행하세요.';
        } else if (val > 0) {
          tooltip += '\n✓ 무결성: 정상 완료 (실패 0건)' +
            '\n• 파이프라인: ' + Number(slot.total_runs || 0) + '회 가동';
        }

        svg.push(
          '<rect class="matrix-cell" x="' + x + '" y="' + y + '" width="' + CELL_WIDTH + '" height="' + CELL_HEIGHT + '" rx="2" ' +
          'fill="' + color + '" data-time="' + sHour + ':' + sMin + '" data-end-time="' + sHour + ':' + eMin + '" data-key="' + item.key + '" ' +
          'data-failure="' + (hasFailure ? 'true' : 'false') + '" data-future="' + (isFuture ? 'true' : 'false') + '" ' +
          'style="cursor: ' + (isFuture ? 'default' : 'pointer') + '; transition: transform 0.1s, stroke 0.15s;" ' +
          'stroke="' + stroke + '" stroke-width="' + strokeWidth + '" ' + dash + '>' +
          '<title>' + escapeHtml(tooltip) + '</title>' +
          '</rect>'
        );
      });
    });

    svg.push('</svg>');
    container.innerHTML = svg.join('');

    container.querySelectorAll('.matrix-cell').forEach(function (cell) {
      if (cell.getAttribute('data-future') === 'true') return;

      var time = cell.getAttribute('data-time');
      var endTime = cell.getAttribute('data-end-time');
      var key = cell.getAttribute('data-key');
      var isCurrent = (time === currentTime.slice(0, 4) + '0');

      cell.addEventListener('mouseenter', function () {
        cell.setAttribute('stroke', '#38bdf8');
        cell.setAttribute('stroke-width', '2.5');
      });
      cell.addEventListener('mouseleave', function () {
        cell.setAttribute('stroke', isCurrent ? '#38bdf8' : (cell.getAttribute('data-failure') === 'true' ? '#f87171' : 'rgba(255,255,255,0.04)'));
        cell.setAttribute('stroke-width', isCurrent ? '2.5' : '1');
      });
      cell.addEventListener('click', function () {
        var fromInput = document.getElementById('date-from');
        var toInput = document.getElementById('date-to');
        var typeSelect = document.getElementById('reprocessing-type');
        if (fromInput && toInput) {
          fromInput.value = date + 'T' + time;
          toInput.value = date + 'T' + endTime;
          if (typeSelect) {
            typeSelect.value = (key === 'total_runs' ? 'all' : key);
          }
          showToast('10분 구간 (' + date + ' ' + time + '~' + endTime + ') 및 [' + (key === 'total_runs' ? '전체' : key) + '] 항목이 수동 재수집에 입력되었습니다.');
          var form = document.getElementById('reprocessing-form');
          if (form) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });

    var wrapper = document.getElementById('heatmap-wrapper');
    if (wrapper && isToday && currentSlotIndex > 10) {
      setTimeout(function () {
        wrapper.scrollLeft = Math.max(0, LABEL_WIDTH + (currentSlotIndex * STEP_X) - 350);
      }, 100);
    }
  }

  function initTheme() {
    var themeToggle = document.getElementById('theme-toggle');
    var loginThemeToggle = document.getElementById('login-theme-toggle');
    var grafanaFrame = document.getElementById('grafana-embed-frame');

    function applyTheme(theme) {
      document.documentElement.setAttribute('data-theme', theme);
      try {
        localStorage.setItem('theme', theme);
      } catch (e) {}

      var isDark = theme === 'dark';
      var text = isDark ? '라이트 모드' : '다크 모드';

      document.querySelectorAll('.theme-toggle-label').forEach(function (el) {
        el.textContent = text;
      });

      if (grafanaFrame && grafanaFrame.src) {
        var currentSrc = grafanaFrame.src;
        if (isDark && currentSrc.indexOf('theme=light') !== -1) {
          grafanaFrame.src = currentSrc.replace('theme=light', 'theme=dark');
        } else if (!isDark && currentSrc.indexOf('theme=dark') !== -1) {
          grafanaFrame.src = currentSrc.replace('theme=dark', 'theme=light');
        }
      }

      if (heatmapResponse && typeof renderHeatmapGrid === 'function') {
        renderHeatmapGrid(heatmapResponse);
      }
    }

    function toggleTheme() {
      var current = document.documentElement.getAttribute('data-theme') || 'light';
      var next = current === 'dark' ? 'light' : 'dark';
      applyTheme(next);
    }

    var saved = null;
    try {
      saved = localStorage.getItem('theme');
    } catch (e) {}
    // Default to 'light'
    var initialTheme = saved ? saved : 'light';
    applyTheme(initialTheme);

    if (themeToggle) {
      themeToggle.addEventListener('click', toggleTheme);
    }
    if (loginThemeToggle) {
      loginThemeToggle.addEventListener('click', toggleTheme);
    }
  }

  function loadUsers() {
    var statTotal = document.getElementById('users-stat-total');
    var statApproved = document.getElementById('users-stat-approved');
    var statBlocked = document.getElementById('users-stat-blocked');
    var statPending = document.getElementById('users-stat-pending');
    var body = document.getElementById('users-body');
    if (!body) return;

    fetch('/admin/api/users', { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('사용자 목록을 불러오지 못했습니다. (' + res.status + ')');
        return res.json();
      })
      .then(function (data) {
        var users = (data && data.users) || [];

        var total = users.length;
        var approved = 0;
        var blocked = 0;
        var pending = 0;

        users.forEach(function (u) {
          if (u.status === 'APPROVED') approved++;
          else if (u.status === 'BLOCKED') blocked++;
          else pending++;
        });

        if (statTotal) statTotal.textContent = total.toLocaleString('ko-KR') + '명';
        if (statApproved) statApproved.textContent = approved.toLocaleString('ko-KR') + '명';
        if (statBlocked) statBlocked.textContent = blocked.toLocaleString('ko-KR') + '명';
        if (statPending) statPending.textContent = pending.toLocaleString('ko-KR') + '명';

        if (users.length === 0) {
          body.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 40px; color: var(--muted);">가입된 사용자가 없습니다.</td></tr>';
          return;
        }

        var html = users.map(function (u) {
          var statusBadge = '';
          var actionButtons = '';

          if (u.status === 'APPROVED') {
            statusBadge = '<span class="status-badge status-succeeded"><span class="status-dot"></span>정상 승인</span>';
            actionButtons = '<button type="button" class="button button-danger button-small btn-user-status" data-id="' + u.id + '" data-name="' + escapeHtml(u.name) + '" data-status="BLOCKED" style="padding: 4px 10px; font-size: 11.5px;">차단하기</button>';
          } else if (u.status === 'BLOCKED') {
            statusBadge = '<span class="status-badge status-failed"><span class="status-dot"></span>이용 차단</span>';
            actionButtons = '<button type="button" class="button button-primary button-small btn-user-status" data-id="' + u.id + '" data-name="' + escapeHtml(u.name) + '" data-status="APPROVED" style="padding: 4px 10px; font-size: 11.5px;">승인하기</button>';
          } else {
            statusBadge = '<span class="status-badge status-pending"><span class="status-dot"></span>승인 대기</span>';
            actionButtons = '<button type="button" class="button button-primary button-small btn-user-status" data-id="' + u.id + '" data-name="' + escapeHtml(u.name) + '" data-status="APPROVED" style="padding: 4px 10px; font-size: 11.5px; margin-right: 4px;">승인</button>' +
                            '<button type="button" class="button button-danger button-small btn-user-status" data-id="' + u.id + '" data-name="' + escapeHtml(u.name) + '" data-status="BLOCKED" style="padding: 4px 10px; font-size: 11.5px;">차단</button>';
          }

          var emailDisplay = u.email ? escapeHtml(u.email) : '<span style="color: var(--muted); font-size: 11px;">Google 계정 연동</span>';
          var createdAt = u.created_at ? formatKst(u.created_at) : '-';
          var lastLogin = u.last_login_at ? formatKst(u.last_login_at) : '-';

          return '<tr>' +
            '<td class="mono" style="color: var(--muted); font-size: 12px;">#' + u.id + '</td>' +
            '<td><span class="cell-primary">' + escapeHtml(u.name) + '</span><span class="cell-secondary">' + escapeHtml(u.department) + '</span></td>' +
            '<td style="font-size: 12.5px; color: var(--secondary);">' + emailDisplay + '</td>' +
            '<td class="mono" style="font-size: 12px; color: var(--muted);">' + createdAt + '</td>' +
            '<td class="mono" style="font-size: 12px; color: var(--muted);">' + lastLogin + '</td>' +
            '<td>' + statusBadge + '</td>' +
            '<td style="text-align: right;">' + actionButtons + '</td>' +
          '</tr>';
        }).join('');

        body.innerHTML = html;

        // Bind status action buttons
        body.querySelectorAll('.btn-user-status').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var userId = btn.getAttribute('data-id');
            var userName = btn.getAttribute('data-name');
            var targetStatus = btn.getAttribute('data-status');
            var statusLabel = targetStatus === 'APPROVED' ? '정상 승인' : (targetStatus === 'BLOCKED' ? '이용 차단' : '대기');

            btn.disabled = true;
            fetch('/admin/api/users/' + userId + '/status', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: targetStatus }),
              credentials: 'same-origin'
            })
              .then(function (r) {
                if (!r.ok) throw new Error('상태 변경에 실패했습니다.');
                return r.json();
              })
              .then(function () {
                showToast(userName + ' 님의 상태가 [' + statusLabel + '](으)로 변경되었습니다.');
                loadUsers();
              })
              .catch(function (err) {
                showToast('오류: ' + err.message);
                btn.disabled = false;
              });
          });
        });
      })
      .catch(function (err) {
        body.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 30px; color: var(--danger);">' + escapeHtml(err.message) + '</td></tr>';
      });
  }

  function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  initTheme();
})();
