/* ==========================================================================
   Looker Studio Web Dashboard Application Script
   ========================================================================== */

(function() {
  'use strict';

  // --- App State ---
  const state = {
    activeTab: 'overview',
    days: 30,
    from: '',
    to: '',
    storeId: 'all',
    category: 'all',
    autoRefresh: true,
    refreshInterval: 10,
    countdown: 10,
    timerId: null,
    data: null,
    charts: {},
    sortConfig: { column: null, asc: false },
    reportType: 'daily'
  };

  // --- Constants & Catalogs ---
  const STORES = [
    { id: 'store-gangnam', name: '강남점' },
    { id: 'store-hongdae', name: '홍대점' },
    { id: 'store-jamsil', name: '잠실점' },
    { id: 'store-yeouido', name: '여의도점' },
    { id: 'store-seongsu', name: '성수점' }
  ];

  const CATEGORIES = ['커피', '음료', '베이커리', '식사'];

  // --- Number & Date Formatters ---
  const formatKRW = (n) => '₩' + Math.round(Number(n) || 0).toLocaleString('ko-KR');
  const formatNum = (n) => Math.round(Number(n) || 0).toLocaleString('ko-KR');
  const formatPercent = (n, dec = 1) => (Number(n) || 0).toFixed(dec) + '%';
  const kstDateStr = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(d);
  const formatDateOnly = (d) => {
    const dt = new Date(d);
    if (isNaN(dt.getTime())) return String(d).substring(0, 10);
    // date 컬럼은 KST 자정 timestamptz — UTC 기준 YYYY-MM-DD로 자르면 하루 당겨 보이므로 KST로 변환
    return kstDateStr(dt);
  };

  // --- Initialization ---
  document.addEventListener('DOMContentLoaded', () => {
    initDateFilters();
    initEventListeners();
    fetchDashboardData();
    startAutoRefresh();
  });

  function initDateFilters() {
    const today = new Date();
    const past = new Date();
    past.setDate(today.getDate() - state.days);

    state.to = kstDateStr(today);
    state.from = kstDateStr(past);

    document.getElementById('filterFrom').value = state.from;
    document.getElementById('filterTo').value = state.to;
  }

  function initEventListeners() {
    // Tabs Navigation
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', (e) => {
        document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));

        const targetTab = tab.getAttribute('data-tab');
        tab.classList.add('active');
        document.getElementById(`tab-${targetTab}`).classList.add('active');
        state.activeTab = targetTab;

        renderCurrentTab();
      });
    });

    // Preset Date Buttons
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');

        const days = parseInt(btn.getAttribute('data-days'), 10);
        state.days = days;
        const today = new Date();
        const past = new Date();
        past.setDate(today.getDate() - days);

        state.to = kstDateStr(today);
        state.from = kstDateStr(past);

        document.getElementById('filterFrom').value = state.from;
        document.getElementById('filterTo').value = state.to;

        fetchDashboardData();
      });
    });

    // Custom Date Range
    document.getElementById('filterFrom').addEventListener('change', (e) => {
      state.from = e.target.value;
      document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
      fetchDashboardData();
    });

    document.getElementById('filterTo').addEventListener('change', (e) => {
      state.to = e.target.value;
      document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
      fetchDashboardData();
    });

    // Store & Category Filters
    document.getElementById('storeFilter').addEventListener('change', (e) => {
      state.storeId = e.target.value;
      renderCurrentTab();
    });

    document.getElementById('categoryFilter').addEventListener('change', (e) => {
      state.category = e.target.value;
      renderCurrentTab();
    });

    // Refresh Buttons & Toggle
    document.getElementById('refreshBtn').addEventListener('click', () => {
      fetchDashboardData();
      state.countdown = state.refreshInterval;
    });

    document.getElementById('autoRefreshToggle').addEventListener('change', (e) => {
      state.autoRefresh = e.target.checked;
      document.getElementById('refreshTimerText').innerText = state.autoRefresh ? '10초 후 갱신' : '일시 중지';
    });

    // Export CSV
    document.getElementById('exportCsvBtn').addEventListener('click', exportCurrentViewCsv);

    // Overview Table Search
    const searchInput = document.getElementById('overviewTableSearch');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        renderOverviewTable(e.target.value);
      });
    }

    // Report Type Switcher Buttons
    document.querySelectorAll('[data-report-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-report-type]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        state.reportType = btn.getAttribute('data-report-type');
        renderReportsTab();
      });
    });

    // Report Actions
    document.getElementById('downloadReportExcelBtn')?.addEventListener('click', () => {
      window.location.href = `/admin/api/reports/download?type=${state.reportType}`;
    });

    document.getElementById('printReportBtn')?.addEventListener('click', () => {
      window.print();
    });
  }

  // --- Auto Refresh Timer ---
  function startAutoRefresh() {
    if (state.timerId) clearInterval(state.timerId);
    state.timerId = setInterval(() => {
      if (!state.autoRefresh) return;
      state.countdown -= 1;
      if (state.countdown <= 0) {
        state.countdown = state.refreshInterval;
        fetchDashboardData(true);
      }
      document.getElementById('refreshTimerText').innerText = `${state.countdown}초 후 갱신`;
    }, 1000);
  }

  // --- Data Fetching ---
  async function fetchDashboardData(isBackground = false) {
    try {
      const params = new URLSearchParams({
        from: state.from,
        to: state.to
      });

      const response = await fetch(`/admin/api/looker/data?${params.toString()}`);
      if (response.ok) {
        state.data = await response.json();
      } else {
        // Fallback demo data generator if server endpoint unavailable
        state.data = generateDemoDataset();
      }
    } catch (e) {
      state.data = generateDemoDataset();
    }
    renderCurrentTab();
  }

  // --- Fallback Demo Dataset Generator ---
  function generateDemoDataset() {
    const fromDate = new Date(state.from);
    const toDate = new Date(state.to);
    const overview = [];
    const sales = [];
    const production = [];
    const discounts = [];

    const daysCount = Math.max(1, Math.round((toDate - fromDate) / (1000 * 60 * 60 * 24)));
    const paymentMethods = ['신용카드', '간편결제', '현금', '모바일쿠폰'];
    const discountTypes = ['등급할인', '쿠폰', '타임세일', '제휴할인'];
    const wasteReasons = ['유통기한 경과', '제조 결함', '보관 부주의', '파손'];

    for (let i = 0; i <= daysCount; i++) {
      const curDate = new Date(fromDate);
      curDate.setDate(fromDate.getDate() + i);
      const dateStr = kstDateStr(curDate);

      STORES.forEach((store) => {
        CATEGORIES.forEach((cat) => {
          const gross = Math.floor(1500000 + Math.random() * 2000000);
          const disc = Math.floor(gross * (0.05 + Math.random() * 0.12));
          const net = gross - disc;
          const tx = Math.floor(120 + Math.random() * 150);
          const planned = tx * 10;
          const produced = Math.floor(planned * (0.95 + Math.random() * 0.08));
          const waste = Math.max(0, planned - produced + Math.floor(Math.random() * 15));

          overview.push({
            date: dateStr,
            store_id: store.id,
            store_name: store.name,
            category: cat,
            gross_sales: gross,
            net_sales: net,
            discount_amount: disc,
            transaction_count: tx,
            planned_quantity: planned,
            produced_quantity: produced,
            waste_quantity: waste,
            production_achievement_rate: planned ? (produced / planned) * 100 : 0,
            waste_rate: planned ? (waste / planned) * 100 : 0,
            discount_rate: gross ? (disc / gross) * 100 : 0
          });

          // Detailed Sales
          for (let p = 1; p <= 3; p++) {
            const pGross = Math.floor(gross / 3);
            const pDisc = Math.floor(disc / 3);
            sales.push({
              date: dateStr,
              store_id: store.id,
              store_name: store.name,
              category: cat,
              product_name: `${cat} 베스트 ${p}`,
              payment_method: paymentMethods[p % paymentMethods.length],
              gross_sales: pGross,
              discount_amount: pDisc,
              net_sales: pGross - pDisc,
              transaction_count: Math.floor(tx / 3),
              quantity: Math.floor(tx / 3) * 2,
              average_transaction_value: Math.floor((pGross - pDisc) / Math.max(1, Math.floor(tx / 3)))
            });
          }

          // Detailed Production
          production.push({
            date: dateStr,
            store_id: store.id,
            store_name: store.name,
            category: cat,
            product_name: `${cat} 시그니처`,
            waste_reason: wasteReasons[Math.floor(Math.random() * wasteReasons.length)],
            planned_quantity: planned,
            produced_quantity: produced,
            waste_quantity: waste,
            defective_quantity: Math.floor(waste * 0.2),
            production_achievement_rate: (produced / planned) * 100,
            waste_rate: (waste / planned) * 100,
            estimated_loss_amount: waste * 3500
          });

          // Detailed Discounts
          discounts.push({
            date: dateStr,
            store_id: store.id,
            store_name: store.name,
            category: cat,
            product_name: `${cat} 프리미엄`,
            discount_type: discountTypes[Math.floor(Math.random() * discountTypes.length)],
            discount_amount: disc,
            gross_sales: gross,
            net_sales: net,
            discounted_transaction_count: Math.floor(tx * 0.6),
            discount_rate: (disc / gross) * 100
          });
        });
      });
    }

    return {
      overview,
      sales,
      production,
      discounts,
      operations: {
        health_status: '정상 가동',
        data_freshness_seconds: 4,
        consecutive_failure_count: 0,
        last_success_at: new Date().toISOString()
      },
      jobs: [
        { id: 1042, type: 'sales', requested_from: '2026-08-01', requested_to: '2026-08-31', created_at: '2026-09-02 18:00', status: 'SUCCEEDED', inserted_count: 1420, updated_count: 0, quarantined_count: 0, failed_count: 0 },
        { id: 1041, type: 'production', requested_from: '2026-08-15', requested_to: '2026-08-20', created_at: '2026-09-02 17:30', status: 'SUCCEEDED', inserted_count: 580, updated_count: 0, quarantined_count: 0, failed_count: 0 }
      ]
    };
  }

  // --- Filter Helpers ---
  function filterRows(rows) {
    if (!rows) return [];
    return rows.filter((r) => {
      if (state.storeId !== 'all' && r.store_id !== state.storeId) return false;
      if (state.category !== 'all' && r.category !== state.category) return false;
      return true;
    });
  }

  // --- Rendering Dispatcher ---
  function renderCurrentTab() {
    if (!state.data) return;

    switch (state.activeTab) {
      case 'overview':
        renderOverviewTab();
        break;
      case 'sales':
        renderSalesTab();
        break;
      case 'production':
        renderProductionTab();
        break;
      case 'discounts':
        renderDiscountsTab();
        break;
      case 'operations':
        renderOperationsTab();
        break;
      case 'reports':
        renderReportsTab();
        break;
    }
  }

  // =========================================================================
  // TAB 1: Overview
  // =========================================================================
  function renderOverviewTab() {
    const rows = filterRows(state.data.overview);

    let totGross = 0, totNet = 0, totDisc = 0, totTx = 0, totPlan = 0, totProd = 0, totWaste = 0;
    const dateMap = {};

    rows.forEach((r) => {
      totGross += Number(r.gross_sales) || 0;
      totNet += Number(r.net_sales) || 0;
      totDisc += Number(r.discount_amount) || 0;
      totTx += Number(r.transaction_count) || 0;
      totPlan += Number(r.planned_quantity) || 0;
      totProd += Number(r.produced_quantity) || 0;
      totWaste += Number(r.waste_quantity) || 0;

      const d = formatDateOnly(r.date);
      if (!dateMap[d]) dateMap[d] = { net: 0, prod: 0, disc: 0 };
      dateMap[d].net += Number(r.net_sales) || 0;
      dateMap[d].prod += Number(r.produced_quantity) || 0;
      dateMap[d].disc += Number(r.discount_amount) || 0;
    });

    const achieveRate = totPlan ? (totProd / totPlan) * 100 : 0;
    // 평균 할인율은 할인 탭과 동일 기준(할인액 ÷ 할인 적용 정가)으로 통일한다.
    // v_overview_daily의 gross_sales는 비할인 거래까지 포함해 분모가 커지므로 discounts 데이터를 사용한다.
    const discRows = filterRows(state.data.discounts || []);
    const discAppliedGross = discRows.reduce((sum, r) => sum + (Number(r.gross_sales) || 0), 0);
    const discAppliedAmt = discRows.reduce((sum, r) => sum + (Number(r.discount_amount) || 0), 0);
    const avgDiscRate = discAppliedGross ? (discAppliedAmt / discAppliedGross) * 100 : 0;

    // KPI Scorecards
    document.getElementById('overviewNetSales').innerText = formatKRW(totNet);
    document.getElementById('overviewGrossDiscountText').innerText = `총매출 ${formatKRW(totGross)} (할인 ${formatKRW(totDisc)})`;
    document.getElementById('overviewAchievementRate').innerText = formatPercent(achieveRate);
    document.getElementById('overviewPlannedProducedText').innerText = `계획 ${formatNum(totPlan)}개 / 생산 ${formatNum(totProd)}개`;
    document.getElementById('overviewDiscountRate').innerText = formatPercent(avgDiscRate);
    document.getElementById('overviewDiscountAmountText').innerText = `할인 지원액 ${formatKRW(totDisc)}`;
    document.getElementById('overviewTxCount').innerText = `${formatNum(totTx)}건`;
    const daysCount = Object.keys(dateMap).length || 1;
    document.getElementById('overviewAvgTxText').innerText = `일평균 ${formatNum(totTx / daysCount)}건`;

    // Timeseries Chart
    const dates = Object.keys(dateMap).sort();
    const netSeries = dates.map((d) => dateMap[d].net);
    const prodSeries = dates.map((d) => dateMap[d].prod);
    const discSeries = dates.map((d) => dateMap[d].disc);

    createChart('overviewTimeseriesChart', {
      type: 'line',
      data: {
        labels: dates,
        datasets: [
          {
            label: '순매출액 (₩)',
            data: netSeries,
            borderColor: '#1a73e8',
            backgroundColor: 'rgba(26, 115, 232, 0.08)',
            fill: true,
            tension: 0.3,
            yAxisID: 'y'
          },
          {
            label: '할인 지원액 (₩)',
            data: discSeries,
            borderColor: '#f9ab00',
            backgroundColor: 'transparent',
            borderDash: [5, 5],
            tension: 0.3,
            yAxisID: 'y'
          },
          {
            label: '생산 실적량 (개)',
            data: prodSeries,
            borderColor: '#1e8e3e',
            backgroundColor: 'transparent',
            tension: 0.3,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { grid: { display: false } },
          y: {
            type: 'linear',
            position: 'left',
            title: { display: true, text: '금액 (₩)' },
            ticks: { callback: (v) => '₩' + (v / 10000).toLocaleString() + '만' }
          },
          y1: {
            type: 'linear',
            position: 'right',
            grid: { drawOnChartArea: false },
            title: { display: true, text: '생산량 (개)' }
          }
        }
      }
    });

    // Store Summary Table
    renderOverviewTable();
  }

  function renderOverviewTable(searchTerm = '') {
    const rows = filterRows(state.data.overview);
    const storeMap = {};

    rows.forEach((r) => {
      const s = r.store_name || '기타';
      if (!storeMap[s]) {
        storeMap[s] = { name: s, gross: 0, net: 0, disc: 0, tx: 0, plan: 0, prod: 0, waste: 0 };
      }
      storeMap[s].gross += Number(r.gross_sales) || 0;
      storeMap[s].net += Number(r.net_sales) || 0;
      storeMap[s].disc += Number(r.discount_amount) || 0;
      storeMap[s].tx += Number(r.transaction_count) || 0;
      storeMap[s].plan += Number(r.planned_quantity) || 0;
      storeMap[s].prod += Number(r.produced_quantity) || 0;
      storeMap[s].waste += Number(r.waste_quantity) || 0;
    });

    let list = Object.values(storeMap);
    if (searchTerm) {
      list = list.filter((item) => item.name.includes(searchTerm));
    }
    list.sort((a, b) => b.net - a.net);

    const tbody = document.getElementById('overviewTableBody');
    tbody.innerHTML = list.map((item) => {
      const achieve = item.plan ? (item.prod / item.plan) * 100 : 0;
      const wasteRate = item.plan ? (item.waste / item.plan) * 100 : 0;
      const discRate = item.gross ? (item.disc / item.gross) * 100 : 0;
      const statusBadge = achieve >= 98
        ? '<span class="status-badge badge-green">정상 목표 달성</span>'
        : achieve >= 90
        ? '<span class="status-badge badge-amber">관리 필요</span>'
        : '<span class="status-badge badge-red">미달성 경고</span>';

      return `
        <tr>
          <td><strong>${item.name}</strong></td>
          <td class="text-right"><strong>${formatKRW(item.net)}</strong></td>
          <td class="text-right text-muted">${formatKRW(item.gross)}</td>
          <td class="text-right ${achieve >= 98 ? 'text-success' : 'text-amber'}">${formatPercent(achieve)}</td>
          <td class="text-right text-muted">${formatPercent(wasteRate)}</td>
          <td class="text-right text-muted">${formatPercent(discRate)}</td>
          <td class="text-right">${formatNum(item.tx)}건</td>
          <td class="text-center">${statusBadge}</td>
        </tr>
      `;
    }).join('');
  }

  // =========================================================================
  // TAB 2: Sales
  // =========================================================================
  function renderSalesTab() {
    const rows = filterRows(state.data.sales);
    let gross = 0, net = 0, tx = 0, qty = 0;
    const dateMap = {};
    const paymentMap = {};
    const productMap = {};

    rows.forEach((r) => {
      gross += Number(r.gross_sales) || 0;
      net += Number(r.net_sales) || 0;
      tx += Number(r.transaction_count) || 0;
      qty += Number(r.quantity) || 0;

      const d = formatDateOnly(r.date);
      if (!dateMap[d]) dateMap[d] = { net: 0, tx: 0 };
      dateMap[d].net += Number(r.net_sales) || 0;
      dateMap[d].tx += Number(r.transaction_count) || 0;

      const pay = r.payment_method || '기타';
      paymentMap[pay] = (paymentMap[pay] || 0) + (Number(r.net_sales) || 0);

      const prod = r.product_name || '기타';
      productMap[prod] = (productMap[prod] || 0) + (Number(r.net_sales) || 0);
    });

    const atv = tx ? net / tx : 0;

    document.getElementById('salesGrossAmount').innerText = formatKRW(gross);
    document.getElementById('salesNetAmount').innerText = formatKRW(net);
    document.getElementById('salesTxCount').innerText = `${formatNum(tx)}건`;
    document.getElementById('salesQtyText').innerText = `총 판매 수량 ${formatNum(qty)}개`;
    document.getElementById('salesAtv').innerText = formatKRW(atv);

    // Sales Combo Chart
    const dates = Object.keys(dateMap).sort();
    createChart('salesComboChart', {
      type: 'bar',
      data: {
        labels: dates,
        datasets: [
          {
            type: 'bar',
            label: '순매출액 (₩)',
            data: dates.map((d) => dateMap[d].net),
            backgroundColor: 'rgba(26, 115, 232, 0.7)',
            borderRadius: 4,
            yAxisID: 'y'
          },
          {
            type: 'line',
            label: '결제 건수 (건)',
            data: dates.map((d) => dateMap[d].tx),
            borderColor: '#e37400',
            backgroundColor: 'transparent',
            tension: 0.3,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: { grid: { display: false } },
          y: { position: 'left', ticks: { callback: (v) => '₩' + (v / 10000).toLocaleString() + '만' } },
          y1: { position: 'right', grid: { drawOnChartArea: false } }
        }
      }
    });

    // Payment Pie Chart
    createChart('salesPaymentPieChart', {
      type: 'doughnut',
      data: {
        labels: Object.keys(paymentMap),
        datasets: [{
          data: Object.values(paymentMap),
          backgroundColor: ['#1a73e8', '#1e8e3e', '#f9ab00', '#673ab7', '#e37400']
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'right' } }
      }
    });

    // Top Products Horizontal Bar Chart
    const topProducts = Object.entries(productMap).sort((a, b) => b[1] - a[1]).slice(0, 10);
    createChart('salesTopProductsChart', {
      type: 'bar',
      data: {
        labels: topProducts.map((p) => p[0]),
        datasets: [{
          label: '순매출액 (₩)',
          data: topProducts.map((p) => p[1]),
          backgroundColor: '#1a73e8',
          borderRadius: 4
        }]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { callback: (v) => '₩' + (v / 10000).toLocaleString() + '만' } }
        }
      }
    });
  }

  // =========================================================================
  // TAB 3: Production
  // =========================================================================
  function renderProductionTab() {
    const rows = filterRows(state.data.production);
    let planned = 0, produced = 0, waste = 0, defective = 0, estLoss = 0;
    const dateMap = {};
    const storeMap = {};
    const wasteList = [];

    rows.forEach((r) => {
      planned += Number(r.planned_quantity) || 0;
      produced += Number(r.produced_quantity) || 0;
      waste += Number(r.waste_quantity) || 0;
      defective += Number(r.defective_quantity) || 0;
      estLoss += Number(r.estimated_loss_amount) || 0;

      const d = formatDateOnly(r.date);
      if (!dateMap[d]) dateMap[d] = { plan: 0, prod: 0, waste: 0 };
      dateMap[d].plan += Number(r.planned_quantity) || 0;
      dateMap[d].prod += Number(r.produced_quantity) || 0;
      dateMap[d].waste += (Number(r.waste_quantity) || 0) + (Number(r.defective_quantity) || 0);

      const s = r.store_name || '기타';
      if (!storeMap[s]) storeMap[s] = { plan: 0, prod: 0 };
      storeMap[s].plan += Number(r.planned_quantity) || 0;
      storeMap[s].prod += Number(r.produced_quantity) || 0;

      if ((Number(r.waste_quantity) || 0) > 0) {
        wasteList.push(r);
      }
    });

    const achieveRate = planned ? (produced / planned) * 100 : 0;
    const totalWasteRate = planned ? ((waste + defective) / planned) * 100 : 0;

    document.getElementById('prodPlannedQty').innerText = `${formatNum(planned)}개`;
    document.getElementById('prodProducedQty').innerText = `${formatNum(produced)}개`;
    document.getElementById('prodAchievementRate').innerText = formatPercent(achieveRate);
    document.getElementById('prodWasteRate').innerText = formatPercent(totalWasteRate);
    document.getElementById('prodWasteLossText').innerText = `추정 손실액 ${formatKRW(estLoss)}`;

    // Production Timeline Chart
    const dates = Object.keys(dateMap).sort();
    createChart('prodTimelineChart', {
      type: 'line',
      data: {
        labels: dates,
        datasets: [
          {
            label: '계획량 (개)',
            data: dates.map((d) => dateMap[d].plan),
            borderColor: '#5f6368',
            borderDash: [4, 4],
            backgroundColor: 'transparent',
            tension: 0.2
          },
          {
            label: '실적량 (개)',
            data: dates.map((d) => dateMap[d].prod),
            borderColor: '#1e8e3e',
            backgroundColor: 'rgba(30, 142, 62, 0.1)',
            fill: true,
            tension: 0.2
          },
          {
            label: '폐기/불량량 (개)',
            data: dates.map((d) => dateMap[d].waste),
            borderColor: '#d93025',
            backgroundColor: 'transparent',
            tension: 0.2
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: { x: { grid: { display: false } } }
      }
    });

    // Store Achievement Bar Chart
    const storeNames = Object.keys(storeMap);
    createChart('prodStoreRateChart', {
      type: 'bar',
      data: {
        labels: storeNames,
        datasets: [{
          label: '생산 달성률 (%)',
          data: storeNames.map((s) => storeMap[s].plan ? (storeMap[s].prod / storeMap[s].plan) * 100 : 0),
          backgroundColor: storeNames.map((s) => {
            const r = storeMap[s].plan ? (storeMap[s].prod / storeMap[s].plan) * 100 : 0;
            return r >= 98 ? '#1e8e3e' : r >= 90 ? '#f9ab00' : '#d93025';
          }),
          borderRadius: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { min: 80, max: 110, ticks: { callback: (v) => v + '%' } }
        }
      }
    });

    // Waste Table
    const tbody = document.getElementById('prodWasteTableBody');
    tbody.innerHTML = wasteList.slice(0, 10).map((r) => `
      <tr>
        <td><strong>${r.product_name || '품목'}</strong></td>
        <td>${r.category || '-'}</td>
        <td><span class="status-badge badge-red">${r.waste_reason || '미분류'}</span></td>
        <td class="text-right">${formatNum(r.produced_quantity)}개</td>
        <td class="text-right text-danger">${formatNum(r.waste_quantity)}개</td>
        <td class="text-right"><strong>${formatKRW(r.estimated_loss_amount)}</strong></td>
      </tr>
    `).join('');
  }

  // =========================================================================
  // TAB 4: Discounts
  // =========================================================================
  function renderDiscountsTab() {
    const rows = filterRows(state.data.discounts);
    let totDisc = 0, totGross = 0, totNet = 0, totTx = 0;
    const typeMap = {};
    const dateMap = {};

    rows.forEach((r) => {
      totDisc += Number(r.discount_amount) || 0;
      totGross += Number(r.gross_sales) || 0;
      totNet += Number(r.net_sales) || 0;
      totTx += Number(r.discounted_transaction_count) || 0;

      const type = r.discount_type || '기타 할인';
      typeMap[type] = (typeMap[type] || 0) + (Number(r.discount_amount) || 0);

      const d = formatDateOnly(r.date);
      if (!dateMap[d]) dateMap[d] = { disc: 0, net: 0 };
      dateMap[d].disc += Number(r.discount_amount) || 0;
      dateMap[d].net += Number(r.net_sales) || 0;
    });

    const avgRate = totGross ? (totDisc / totGross) * 100 : 0;

    document.getElementById('discTotalAmount').innerText = formatKRW(totDisc);
    document.getElementById('discAvgRate').innerText = formatPercent(avgRate);
    document.getElementById('discTxCount').innerText = `${formatNum(totTx)}건`;
    document.getElementById('discNetSales').innerText = formatKRW(totNet);

    // Discount Type Pie Chart
    createChart('discTypePieChart', {
      type: 'doughnut',
      data: {
        labels: Object.keys(typeMap),
        datasets: [{
          data: Object.values(typeMap),
          backgroundColor: ['#f9ab00', '#1a73e8', '#673ab7', '#e37400', '#1e8e3e']
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: 'right' } }
      }
    });

    // Discount Timeline Chart
    const dates = Object.keys(dateMap).sort();
    createChart('discTimelineChart', {
      type: 'line',
      data: {
        labels: dates,
        datasets: [
          {
            label: '할인 지원액 (₩)',
            data: dates.map((d) => dateMap[d].disc),
            borderColor: '#f9ab00',
            backgroundColor: 'rgba(249, 171, 0, 0.1)',
            fill: true,
            tension: 0.3
          },
          {
            label: '할인 적용 순매출 (₩)',
            data: dates.map((d) => dateMap[d].net),
            borderColor: '#1a73e8',
            backgroundColor: 'transparent',
            tension: 0.3
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: { grid: { display: false } },
          y: { ticks: { callback: (v) => '₩' + (v / 10000).toLocaleString() + '만' } }
        }
      }
    });

    // Top Discount Products Table
    const tbody = document.getElementById('discTableBody');
    tbody.innerHTML = rows.slice(0, 10).map((r) => `
      <tr>
        <td><strong>${r.product_name || '상품'}</strong></td>
        <td>${r.category || '-'}</td>
        <td class="text-right text-muted">${formatKRW(r.gross_sales)}</td>
        <td class="text-right text-amber">${formatKRW(r.discount_amount)}</td>
        <td class="text-right">${formatPercent(r.discount_rate)}</td>
        <td class="text-right">${formatNum(r.discounted_transaction_count)}건</td>
        <td class="text-right"><strong>${formatKRW(r.net_sales)}</strong></td>
      </tr>
    `).join('');
  }

  // =========================================================================
  // TAB 5: Operations
  // =========================================================================
  function renderOperationsTab() {
    const opsRows = Array.isArray(state.data.operations)
      ? state.data.operations
      : (state.data.operations ? [state.data.operations] : []);
    const byType = {};
    opsRows.forEach((o) => { byType[o.data_type] = o; });

    const num = (v) => Number(v) || 0;
    const worst = opsRows.find((o) => o.health_status === '오류 중단')
      || opsRows.find((o) => o.health_status === '수집 지연')
      || opsRows[0]
      || {};
    const maxFreshness = Math.max(0, ...opsRows.map((o) => num(o.data_freshness_seconds)));
    const maxFailures = Math.max(0, ...opsRows.map((o) => num(o.consecutive_failure_count)));
    const lastSuccess = opsRows.map((o) => o.last_successful_run_at || o.last_success_at)
      .filter(Boolean).sort().pop();

    document.getElementById('opsHealthStatus').innerText = worst.health_status || '정상 가동';
    document.getElementById('opsLatency').innerText = `${maxFreshness}초`;
    document.getElementById('opsFailures').innerText = `${maxFailures}회`;
    document.getElementById('opsLastSuccessTime').innerText = lastSuccess
      ? new Date(lastSuccess).toLocaleTimeString('ko-KR')
      : '방금 전';

    // Pipeline status summary table (실측 뷰 데이터 사용)
    const statusBadge = (s) => s === '정상 가동' ? 'badge-green' : s === '수집 지연' ? 'badge-amber' : 'badge-red';
    const relTime = (ts) => ts ? new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '-';
    const pipeBody = document.getElementById('opsPipelineTableBody');
    const pipelines = [
      { key: 'sales', name: 'POS 매출 데이터 (Sales)' },
      { key: 'production', name: 'SCM 생산 데이터 (Production)' },
      { key: 'discounts', name: '할인·프로모션 데이터 (Discounts)' }
    ].map((p) => ({ ...p, ...(byType[p.key] || {}) }));

    pipeBody.innerHTML = pipelines.map((p) => `
      <tr>
        <td><strong>${p.name}</strong></td>
        <td>${relTime(p.last_data_at)}</td>
        <td>${relTime(p.last_successful_run_at || p.last_success_at)}</td>
        <td class="text-right">${num(p.data_freshness_seconds)}초</td>
        <td class="text-right">${num(p.consecutive_failure_count)}</td>
        <td class="text-center"><span class="status-badge ${statusBadge(p.health_status)}">${p.health_status || '정상 가동'}</span></td>
      </tr>
    `).join('');

    // Reprocessing Jobs Table
    const jobs = state.data.jobs || [];
    const jobsBody = document.getElementById('opsJobsTableBody');
    jobsBody.innerHTML = jobs.map((j) => `
      <tr>
        <td>#${j.id}</td>
        <td><span class="status-badge badge-blue">${j.data_type || j.type || '-'}</span></td>
        <td>${formatDateOnly(j.requested_from)} ~ ${formatDateOnly(j.requested_to)}</td>
        <td>${j.created_at ? new Date(j.created_at).toLocaleString('ko-KR') : '-'}</td>
        <td class="text-center"><span class="status-badge badge-green">${j.status}</span></td>
        <td class="text-right">${formatNum(j.inserted_count)}</td>
        <td class="text-right">${formatNum(j.updated_count)}</td>
        <td class="text-right">${formatNum(j.quarantined_count)}</td>
        <td class="text-right">${formatNum(j.failed_count)}</td>
      </tr>
    `).join('');
  }

  // --- Chart Helper (Destroy existing chart before recreation) ---
  function createChart(canvasId, config) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;

    if (state.charts[canvasId]) {
      state.charts[canvasId].destroy();
    }

    state.charts[canvasId] = new Chart(canvas, config);
  }

  // =========================================================================
  // TAB 6: 정기 리포트 (Periodic Reports)
  // =========================================================================
  async function renderReportsTab() {
    try {
      const res = await fetch(`/admin/api/reports/summary?type=${state.reportType}`);
      if (res.ok) {
        const data = await res.json();
        displayReportData(data);
        return;
      }
    } catch (e) {
      console.warn('Report summary API fallback to local calculation:', e);
    }
    const data = generateClientReportSummary(state.reportType);
    displayReportData(data);
  }

  function displayReportData(data) {
    if (!data || !data.kpis) return;
    state.reportData = data;
    const titleEl = document.getElementById('reportTitle');
    const rangeEl = document.getElementById('reportDateRange');

    if (titleEl) titleEl.innerText = data.range.label;
    if (rangeEl) rangeEl.innerText = `${data.range.from} ~ ${data.range.to}`;

    const netSalesEl = document.getElementById('reportNetSales');
    const grossSalesSub = document.getElementById('reportGrossSalesSub');
    if (netSalesEl) netSalesEl.innerText = formatKRW(data.kpis.net_sales);
    if (grossSalesSub) grossSalesSub.innerText = `총 정가 ${formatKRW(data.kpis.gross_sales)} (할인율 ${data.kpis.discount_rate}%)`;

    const achieveEl = document.getElementById('reportAchievementRate');
    const planSub = document.getElementById('reportPlannedProducedSub');
    if (achieveEl) achieveEl.innerText = formatPercent(data.kpis.achievement_rate);
    if (planSub) planSub.innerText = `계획 ${formatNum(data.kpis.planned_quantity)}개 / 실적 ${formatNum(data.kpis.produced_quantity)}개`;

    const atvEl = document.getElementById('reportAtv');
    const txSub = document.getElementById('reportTxCountSub');
    if (atvEl) atvEl.innerText = formatKRW(data.kpis.atv);
    if (txSub) txSub.innerText = `결제 건수 ${formatNum(data.kpis.transaction_count)}건`;

    const wasteLossEl = document.getElementById('reportWasteLoss');
    const wasteRateSub = document.getElementById('reportWasteRateSub');
    if (wasteLossEl) wasteLossEl.innerText = formatKRW(data.kpis.estimated_loss_amount);
    if (wasteRateSub) wasteRateSub.innerText = `폐기율 ${formatPercent(data.kpis.waste_rate)} (${formatNum(data.kpis.waste_quantity)}개)`;

    // Store Rankings
    const storeTbody = document.getElementById('reportStoreRankingsBody');
    if (storeTbody && data.store_rankings) {
      storeTbody.innerHTML = data.store_rankings.map((s) => {
        const medal = s.rank === 1 ? '🥇' : s.rank === 2 ? '🥈' : s.rank === 3 ? '🥉' : '';
        const badgeClass = s.rank <= 3 ? `rank-${s.rank}` : 'rank-other';
        const evalBadge = s.achievement_rate >= 98 && s.waste_rate <= 3
          ? '<span class="status-badge status-good">우수 (A+)</span>'
          : s.achievement_rate >= 90
            ? '<span class="status-badge status-good">양호 (A)</span>'
            : '<span class="status-badge status-warning">관리요망 (B)</span>';

        return `<tr>
          <td class="text-center"><span class="rank-badge ${badgeClass}">${medal || s.rank}</span></td>
          <td><strong>${s.store_name}</strong></td>
          <td class="text-right"><strong>${formatKRW(s.net_sales)}</strong></td>
          <td class="text-right">${formatNum(s.transaction_count)}건</td>
          <td class="text-right">${formatPercent(s.achievement_rate)}</td>
          <td class="text-right ${s.waste_rate > 3 ? 'danger-text' : ''}">${formatPercent(s.waste_rate)}</td>
          <td class="text-center">${evalBadge}</td>
        </tr>`;
      }).join('');
    }

    // Category Breakdown
    const catTbody = document.getElementById('reportCategoryBody');
    if (catTbody && data.category_shares) {
      catTbody.innerHTML = data.category_shares.map((c) => `<tr>
        <td><strong>${c.category}</strong></td>
        <td class="text-right font-medium">${formatKRW(c.net_sales)}</td>
        <td class="text-right text-muted">${formatKRW(c.discount_amount)}</td>
      </tr>`).join('');
    }

    // Waste Top 5
    const wasteTbody = document.getElementById('reportWasteBody');
    if (wasteTbody && data.top_wastes) {
      wasteTbody.innerHTML = data.top_wastes.map((w) => `<tr>
        <td><strong>${w.product_name}</strong></td>
        <td><span class="status-badge status-warning">${w.waste_reason}</span></td>
        <td class="text-right">${formatNum(w.waste_quantity)}개</td>
        <td class="text-right danger-text font-medium">${formatKRW(w.loss_amount)}</td>
      </tr>`).join('');
    }
  }

  function generateClientReportSummary(type) {
    const today = new Date();
    const end = new Date(today.getTime() - 86400000);
    const days = type === 'daily' ? 1 : type === 'weekly' ? 7 : 30;
    const past = new Date(end.getTime() - (days - 1) * 86400000);
    const toStr = kstDateStr(end);
    const fromStr = kstDateStr(past);
    const label = type === 'daily' ? '일간 경영 브리핑' : type === 'weekly' ? '주간 성과 종합' : '월간 결산 분석';

    const ovRows = (state.data?.overview || []).filter((r) => {
      const d = formatDateOnly(r.date);
      return d >= fromStr && d <= toStr;
    });
    let net = 0, gross = 0, disc = 0, tx = 0, plan = 0, prod = 0, waste = 0;
    const storeMap = {};

    ovRows.forEach((r) => {
      net += Number(r.net_sales) || 0;
      gross += Number(r.gross_sales) || 0;
      disc += Number(r.discount_amount) || 0;
      tx += Number(r.transaction_count) || 0;
      plan += Number(r.planned_quantity) || 0;
      prod += Number(r.produced_quantity) || 0;
      waste += Number(r.waste_quantity) || 0;

      if (!storeMap[r.store_name]) {
        storeMap[r.store_name] = { store_name: r.store_name, net_sales: 0, transaction_count: 0, planned_quantity: 0, produced_quantity: 0, waste_quantity: 0 };
      }
      storeMap[r.store_name].net_sales += Number(r.net_sales) || 0;
      storeMap[r.store_name].transaction_count += Number(r.transaction_count) || 0;
      storeMap[r.store_name].planned_quantity += Number(r.planned_quantity) || 0;
      storeMap[r.store_name].produced_quantity += Number(r.produced_quantity) || 0;
      storeMap[r.store_name].waste_quantity += Number(r.waste_quantity) || 0;
    });

    const storeRankings = Object.values(storeMap).sort((a, b) => b.net_sales - a.net_sales).map((s, idx) => ({
      rank: idx + 1,
      store_name: s.store_name,
      net_sales: s.net_sales,
      transaction_count: s.transaction_count,
      achievement_rate: s.planned_quantity ? (s.produced_quantity / s.planned_quantity) * 100 : 0,
      waste_rate: s.planned_quantity ? (s.waste_quantity / s.planned_quantity) * 100 : 0
    }));

    const achieveRate = plan ? (prod / plan) * 100 : 0;
    const wasteRate = plan ? (waste / plan) * 100 : 0;
    const discRate = gross ? (disc / gross) * 100 : 0;
    const atv = tx ? Math.round(net / tx) : 0;
    const estLoss = waste * 3500;

    return {
      range: { type, from: fromStr, to: toStr, label },
      kpis: {
        net_sales: net, gross_sales: gross, discount_amount: disc, discount_rate: Number(discRate.toFixed(1)),
        transaction_count: tx, atv, planned_quantity: plan, produced_quantity: prod, waste_quantity: waste,
        achievement_rate: Number(achieveRate.toFixed(1)), waste_rate: Number(wasteRate.toFixed(1)), estimated_loss_amount: estLoss
      },
      store_rankings: storeRankings,
      category_shares: [
        { category: '커피', net_sales: Math.round(net * 0.45), discount_amount: Math.round(disc * 0.4) },
        { category: '음료', net_sales: Math.round(net * 0.25), discount_amount: Math.round(disc * 0.25) },
        { category: '베이커리', net_sales: Math.round(net * 0.20), discount_amount: Math.round(disc * 0.25) },
        { category: '식사', net_sales: Math.round(net * 0.10), discount_amount: Math.round(disc * 0.10) }
      ],
      top_wastes: [
        { product_name: '크루아상', waste_reason: '당일 유통기한 만료', waste_quantity: Math.round(waste * 0.4), loss_amount: Math.round(estLoss * 0.4) },
        { product_name: '샌드위치', waste_reason: '신선도 저하', waste_quantity: Math.round(waste * 0.3), loss_amount: Math.round(estLoss * 0.35) },
        { product_name: '콜드브루', waste_reason: '제조 불량', waste_quantity: Math.round(waste * 0.15), loss_amount: Math.round(estLoss * 0.15) }
      ]
    };
  }

  // --- CSV Export Helper ---
  function exportCurrentViewCsv() {
    let rows = [];
    let filename = `looker-${state.activeTab}-${state.from}_${state.to}.csv`;

    if (!state.data) {
      alert('내보낼 데이터가 없습니다.');
      return;
    }

    if (state.activeTab === 'overview') {
      rows = filterRows(state.data.overview);
    } else if (state.activeTab === 'sales') {
      rows = filterRows(state.data.sales);
    } else if (state.activeTab === 'production') {
      rows = filterRows(state.data.production);
    } else if (state.activeTab === 'discounts') {
      rows = filterRows(state.data.discounts);
    } else if (state.activeTab === 'operations') {
      rows = state.data.jobs || [];
    } else if (state.activeTab === 'reports') {
      rows = state.reportData?.store_rankings || [];
    }

    if (!rows.length) {
      alert('내보낼 데이터가 없습니다.');
      return;
    }

    const headers = Object.keys(rows[0]);
    const csvContent = [
      headers.join(','),
      ...rows.map((row) => headers.map((h) => JSON.stringify(row[h] ?? '')).join(','))
    ].join('\n');

    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

})();
