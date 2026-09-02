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
    if (!pollTimer) pollTimer = window.setInterval(function () { void loadJobs(false); }, POLL_INTERVAL_MS);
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
})();
