(() => {
  'use strict';

  // =========================================================================
  // 1. REGISTRO DO SERVICE WORKER (PWA OFFLINE)
  // =========================================================================
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((err) => {
        console.warn('Service Worker não registrado:', err);
      });
    });
  }

  // =========================================================================
  // 2. CAMADA DE BANCO DE DADOS LOCAL (IndexedDB)
  // =========================================================================
  const DB_NAME = 'atelie_croche_db';
  const DB_VERSION = 1;
  let db = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains('projects')) {
          database.createObjectStore('projects', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('yarns')) {
          database.createObjectStore('yarns', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('settings')) {
          database.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = (e) => {
        db = e.target.result;
        resolve(db);
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function dbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function dbPut(storeName, item) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(item);
      req.onsuccess = () => resolve(item);
      req.onerror = () => reject(req.error);
    });
  }

  function dbDelete(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  function dbClear(storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // =========================================================================
  // 3. ESTADO GLOBAL DA APLICAÇÃO
  // =========================================================================
  const DEFAULT_SETTINGS = {
    key: 'app_defaults',
    hourlyRate: 25,
    overheadPercent: 10,
    profitMargin: 30,
    careDefault: 'Lavar à mão com sabão neutro e água fria. Não torcer, não usar alvejante e secar na horizontal à sombra.'
  };

  const STATUS_LIST = [
    'Todos',
    'Em orçamento',
    'Aguardando material',
    'Em produção',
    'Acabamento',
    'Pronta entrega',
    'Entregue'
  ];

  const state = {
    projects: [],
    yarns: [],
    settings: { ...DEFAULT_SETTINGS },
    currentView: 'projects', // 'projects' | 'detail' | 'yarns' | 'settings'
    currentProjectId: null,
    currentDetailTab: 'timer',
    filterStatus: 'Todos',
    searchQuery: ''
  };

  let timerInterval = null;
  let toastTimeout = null;

  // =========================================================================
  // 4. UTILITÁRIOS (Formatação, Escape HTML, Compressão de Imagem)
  // =========================================================================
  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBRL(value) {
    const num = Number(value) || 0;
    return num.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function formatShortDuration(ms) {
    const totalMin = Math.round((Number(ms) || 0) / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0) return `${m}min`;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  }

  function slugStatus(status) {
    return String(status || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // Compressão de imagem no navegador (máx 1000px, JPEG 0.72)
  function compressImage(file, maxSide = 1000, quality = 0.72) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Falha ao ler arquivo'));
      reader.onload = (e) => {
        const img = new Image();
        img.onerror = () => reject(new Error('Imagem inválida'));
        img.onload = () => {
          let { width, height } = img;
          if (width > maxSide || height > maxSide) {
            if (width > height) {
              height = Math.round((height * maxSide) / width);
              width = maxSide;
            } else {
              width = Math.round((width * maxSide) / height);
              height = maxSide;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // =========================================================================
  // 5. CÁLCULOS DO PROJETO (Tempo + Precificação)
  // =========================================================================
  function getProjectTotalMs(project) {
    const completed = (project.sessions || []).reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0);
    const active = project.activeSessionStart ? Math.max(0, Date.now() - project.activeSessionStart) : 0;
    return completed + active;
  }

  function calculatePricing(project) {
    const totalMs = getProjectTotalMs(project);
    const hours = totalMs / 3600000;
    const materialsCost = (project.materials || []).reduce((acc, m) => acc + (Number(m.totalCost) || 0), 0);
    const hourlyRate = Number(project.hourlyRate) || 0;
    const laborCost = hours * hourlyRate;
    const subtotal = materialsCost + laborCost;
    const overheadPct = Number(project.overheadPercent) || 0;
    const overheadCost = subtotal * (overheadPct / 100);
    const totalCost = subtotal + overheadCost;
    const profitPct = Number(project.profitMargin) || 0;
    const profitValue = totalCost * (profitPct / 100);
    const suggestedPrice = totalCost + profitValue;
    const depositPaid = Number(project.depositPaid) || 0;
    const balanceDue = Math.max(0, suggestedPrice - depositPaid);

    return {
      totalMs,
      hours,
      materialsCost,
      laborCost,
      subtotal,
      overheadCost,
      totalCost,
      profitValue,
      suggestedPrice,
      depositPaid,
      balanceDue
    };
  }

  function getCurrentProject() {
    return state.projects.find((p) => p.id === state.currentProjectId) || null;
  }

  async function saveProject(project) {
    project.updatedAt = Date.now();
    await dbPut('projects', project);
    const idx = state.projects.findIndex((p) => p.id === project.id);
    if (idx >= 0) state.projects[idx] = project;
    else state.projects.unshift(project);
  }

  // =========================================================================
  // 6. NAVEGAÇÃO & MODAIS
  // =========================================================================
  function openModal(html) {
    const backdrop = document.getElementById('modalBackdrop');
    const content = document.getElementById('modalContent');
    content.innerHTML = html;
    backdrop.classList.remove('hidden');
  }

  function closeModal() {
    document.getElementById('modalBackdrop').classList.add('hidden');
    document.getElementById('modalContent').innerHTML = '';
  }

  function switchView(view, projectId = null) {
    state.currentView = view;
    if (projectId !== null) state.currentProjectId = projectId;

    document.getElementById('viewProjects').classList.toggle('hidden', view !== 'projects');
    document.getElementById('viewDetail').classList.toggle('hidden', view !== 'detail');
    document.getElementById('viewYarns').classList.toggle('hidden', view !== 'yarns');
    document.getElementById('viewSettings').classList.toggle('hidden', view !== 'settings');

    const btnBack = document.getElementById('btnBack');
    const btnNewTop = document.getElementById('btnNewProjectTop');
    const topTitle = document.getElementById('topTitle');

    if (view === 'detail') {
      const p = getCurrentProject();
      btnBack.classList.remove('hidden');
      btnNewTop.classList.add('hidden');
      topTitle.textContent = p ? p.name : 'Detalhes';
      renderDetail();
    } else {
      btnBack.classList.add('hidden');
      btnNewTop.classList.toggle('hidden', view !== 'projects');
      if (view === 'projects') {
        topTitle.textContent = 'Ateliê Crochê';
        renderProjectsView();
      } else if (view === 'yarns') {
        topTitle.textContent = 'Catálogo de Fios';
        renderYarnsView();
      } else if (view === 'settings') {
        topTitle.textContent = 'Ajustes & Backup';
        renderSettingsView();
      }
    }

    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      const target = btn.dataset.nav;
      btn.classList.toggle('active', target === view || (view === 'detail' && target === 'projects'));
    });

    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function switchDetailTab(tabName) {
    state.currentDetailTab = tabName;
    document.querySelectorAll('#detailTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    ['timer', 'materials', 'pricing', 'specs', 'recipe'].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== tabName);
    });
    if (tabName === 'pricing') renderPricingTab();
  }

  // =========================================================================
  // 7. RENDERIZAÇÃO: LISTA DE PEÇAS
  // =========================================================================
  function renderProjectsView() {
    // KPIs rápidos
    const totalPieces = state.projects.length;
    const inProd = state.projects.filter((p) => p.status === 'Em produção').length;
    const totalPortfolio = state.projects.reduce((acc, p) => acc + calculatePricing(p).suggestedPrice, 0);

    document.getElementById('dashboardKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${totalPieces}</div>
        <div class="kpi-lbl">Peças</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${inProd}</div>
        <div class="kpi-lbl">Em produção</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(totalPortfolio)}</div>
        <div class="kpi-lbl">Valor total</div>
      </div>
    `;

    // Chips de status
    document.getElementById('statusChips').innerHTML = STATUS_LIST.map((st) => `
      <button class="chip ${state.filterStatus === st ? 'active' : ''}" data-status="${escapeHtml(st)}">
        ${escapeHtml(st)}
      </button>
    `).join('');

    // Filtragem
    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.projects
      .filter((p) => state.filterStatus === 'Todos' || p.status === state.filterStatus)
      .filter((p) => {
        if (!q) return true;
        return (
          (p.name || '').toLowerCase().includes(q) ||
          (p.clientName || '').toLowerCase().includes(q) ||
          (p.yarnType || '').toLowerCase().includes(q) ||
          (p.colorLot || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Peça com cronômetro ativo aparece no topo
        if (a.activeSessionStart && !b.activeSessionStart) return -1;
        if (!a.activeSessionStart && b.activeSessionStart) return 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    const listEl = document.getElementById('projectsList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.4rem;">🧶</div>
          <h3>Nenhuma peça encontrada</h3>
          <p>Toque em <strong>+ Peça</strong> no topo para cadastrar seu primeiro projeto de crochê.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((p) => {
      const calc = calculatePricing(p);
      const cover = p.images && p.images.length > 0 ? p.images[0].dataUrl : null;
      const isRunning = Boolean(p.activeSessionStart);
      const dueStr = p.dueDate ? ` · Entrega ${p.dueDate.split('-').reverse().join('/')}` : '';
      return `
        <article class="project-card" data-open-project="${escapeHtml(p.id)}">
          <div class="project-thumb">
            ${cover ? `<img src="${cover}" alt="${escapeHtml(p.name)}" />` : '🧶'}
          </div>
          <div class="project-meta">
            <h3 class="project-name">${escapeHtml(p.name)}</h3>
            <div>
              <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
              ${isRunning ? '<span class="status-pill" style="background:var(--sage);color:#fff;">● Cronometrando</span>' : ''}
            </div>
            <div class="project-stats">
              <span>⏱ <strong>${formatShortDuration(calc.totalMs)}</strong></span>
              <span>💰 <strong>${formatBRL(calc.suggestedPrice)}</strong></span>
              ${p.clientName ? `<span>👤 ${escapeHtml(p.clientName)}${escapeHtml(dueStr)}</span>` : (dueStr ? `<span>📅 ${escapeHtml(dueStr.replace(' · ', ''))}</span>` : '')}
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // =========================================================================
  // 8. RENDERIZAÇÃO: DETALHES DA PEÇA
  // =========================================================================
  function renderDetail() {
    const p = getCurrentProject();
    if (!p) return switchView('projects');

    document.getElementById('topTitle').textContent = p.name;
    switchDetailTab(state.currentDetailTab);

    // Timer & Counter
    updateTimerDisplay();
    document.getElementById('counterValue').textContent = p.rowCounter || 0;
    renderSessionsList(p);

    // Materiais
    renderMaterialsList(p);

    // Pricing
    document.getElementById('inpHourlyRate').value = p.hourlyRate ?? state.settings.hourlyRate;
    document.getElementById('inpOverhead').value = p.overheadPercent ?? state.settings.overheadPercent;
    document.getElementById('inpProfitMargin').value = p.profitMargin ?? state.settings.profitMargin;
    document.getElementById('inpDepositPaid').value = p.depositPaid ?? 0;
    renderPricingTab();

    // Ficha Técnica & Cliente
    document.getElementById('specName').value = p.name || '';
    document.getElementById('specStatus').value = p.status || 'Em produção';
    document.getElementById('specDueDate').value = p.dueDate || '';
    document.getElementById('specClientName').value = p.clientName || '';
    document.getElementById('specClientPhone').value = p.clientPhone || '';
    document.getElementById('specNeedle').value = p.needleMm || '';
    document.getElementById('specDifficulty').value = p.difficulty || 'Intermediário';
    document.getElementById('specYarnType').value = p.yarnType || '';
    document.getElementById('specColorLot').value = p.colorLot || '';
    document.getElementById('specGauge').value = p.gauge || '';
    document.getElementById('specFinalWeight').value = p.finalWeightGrams || '';
    document.getElementById('specDimensions').value = p.dimensions || '';

    // Receita & Fotos
    document.getElementById('recipeUrl').value = p.recipeUrl || '';
    document.getElementById('recipeText').value = p.recipeText || '';
    document.getElementById('careInstructions').value = p.careInstructions || '';
    renderGallery(p);
  }

  function updateTimerDisplay() {
    // Atualiza badge global no header se qualquer peça estiver rodando
    const runningProj = state.projects.find((proj) => proj.activeSessionStart);
    const badge = document.getElementById('runningIndicator');
    if (runningProj) {
      badge.classList.remove('hidden');
      badge.dataset.projectId = runningProj.id;
      document.getElementById('runningIndicatorTime').textContent = formatDuration(
        Date.now() - runningProj.activeSessionStart
      );
    } else {
      badge.classList.add('hidden');
    }

    if (state.currentView !== 'detail') return;
    const p = getCurrentProject();
    if (!p) return;

    const totalMs = getProjectTotalMs(p);
    document.getElementById('timerDisplay').textContent = formatDuration(totalMs);

    const btnToggle = document.getElementById('btnTimerToggle');
    const sub = document.getElementById('timerSessionSub');
    const stretch = document.getElementById('stretchAlert');

    if (p.activeSessionStart) {
      const currentSessionMs = Date.now() - p.activeSessionStart;
      btnToggle.textContent = '⏸ Pausar e Salvar';
      btnToggle.classList.remove('btn-primary');
      btnToggle.classList.add('btn-sage');
      sub.textContent = `Sessão atual: ${formatDuration(currentSessionMs)} (iniciada às ${new Date(p.activeSessionStart).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})`;
      stretch.classList.toggle('hidden', currentSessionMs < 45 * 60 * 1000);
    } else {
      btnToggle.textContent = '▶ Iniciar';
      btnToggle.classList.add('btn-primary');
      btnToggle.classList.remove('btn-sage');
      sub.textContent = 'Cronômetro pausado — pode bloquear a tela quando iniciar';
      stretch.classList.add('hidden');
    }

    if (state.currentDetailTab === 'pricing') {
      renderPricingTab();
    }
  }

  function renderSessionsList(p) {
    const sessions = [...(p.sessions || [])].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
    document.getElementById('sessionsCount').textContent = `${sessions.length} ${sessions.length === 1 ? 'sessão' : 'sessões'}`;
    const container = document.getElementById('sessionsList');

    if (sessions.length === 0) {
      container.innerHTML = '<div class="item-sub">Nenhuma sessão registrada ainda. Aperte Iniciar para cronometrar!</div>';
      return;
    }

    container.innerHTML = sessions.map((s) => `
      <div class="item-row">
        <div class="item-info">
          <div class="item-title">${escapeHtml(s.note || 'Produção')}</div>
          <div class="item-sub">${formatDateTime(s.startTime)}</div>
        </div>
        <div class="item-right">
          <strong>${formatDuration(s.durationMs)}</strong>
          <button class="btn btn-danger btn-sm" data-del-session="${escapeHtml(s.id)}" title="Remover sessão">✕</button>
        </div>
      </div>
    `).join('');
  }

  function renderMaterialsList(p) {
    const mats = p.materials || [];
    const total = mats.reduce((acc, m) => acc + (Number(m.totalCost) || 0), 0);
    document.getElementById('materialsTotalBadge').textContent = formatBRL(total);

    const listEl = document.getElementById('materialsList');
    if (mats.length === 0) {
      listEl.innerHTML = '<div class="item-sub">Nenhum material adicionado nesta peça.</div>';
      return;
    }

    listEl.innerHTML = mats.map((m) => {
      const detail = m.mode === 'weight'
        ? `${m.usedWeightGrams}g usados (novelo ${m.totalWeightGrams}g por ${formatBRL(m.unitPrice)})`
        : `${m.qty} un × ${formatBRL(m.unitPrice)}`;
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(m.name)} <span class="status-pill">${escapeHtml(m.category)}</span></div>
            <div class="item-sub">${escapeHtml(detail)}</div>
          </div>
          <div class="item-right">
            <strong>${formatBRL(m.totalCost)}</strong>
            <button class="btn btn-danger btn-sm" data-del-mat="${escapeHtml(m.id)}" title="Remover material">✕</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderPricingTab() {
    const p = getCurrentProject();
    if (!p) return;
    const c = calculatePricing(p);

    document.getElementById('priceSuggested').textContent = formatBRL(c.suggestedPrice);
    document.getElementById('priceBreakdown').innerHTML = `
      <div>Materiais: <strong>${formatBRL(c.materialsCost)}</strong></div>
      <div>Mão de obra (${c.hours.toFixed(2)}h): <strong>${formatBRL(c.laborCost)}</strong></div>
      <div>Custos fixos (${p.overheadPercent || 0}%): <strong>${formatBRL(c.overheadCost)}</strong></div>
      <div>Lucro (${p.profitMargin || 0}%): <strong>${formatBRL(c.profitValue)}</strong></div>
    `;

    const balanceEl = document.getElementById('balanceDueRow');
    if (c.depositPaid > 0) {
      balanceEl.innerHTML = `Sinal recebido: <strong>${formatBRL(c.depositPaid)}</strong> · Saldo restante a receber: <strong style="color:var(--primary-dark)">${formatBRL(c.balanceDue)}</strong>`;
    } else {
      balanceEl.textContent = `Custo total de produção (sem lucro): ${formatBRL(c.totalCost)}`;
    }
  }

  function renderGallery(p) {
    const imgs = p.images || [];
    const grid = document.getElementById('galleryGrid');
    if (imgs.length === 0) {
      grid.innerHTML = '<div class="item-sub" style="grid-column:1/-1;">Nenhuma foto adicionada ainda.</div>';
      return;
    }

    grid.innerHTML = imgs.map((img, idx) => `
      <div class="photo-card">
        <img src="${img.dataUrl}" alt="${escapeHtml(img.label)}" data-view-img="${escapeHtml(img.id)}" />
        <span class="photo-tag">${idx === 0 ? '★ Capa · ' : ''}${escapeHtml(img.label)}</span>
        <div class="photo-actions">
          ${idx > 0 ? `<button data-cover-img="${escapeHtml(img.id)}" title="Definir como capa">★</button>` : ''}
          <button data-del-img="${escapeHtml(img.id)}" style="color:var(--danger);" title="Excluir">✕</button>
        </div>
      </div>
    `).join('');
  }

  // =========================================================================
  // 9. RENDERIZAÇÃO: CATÁLOGO DE FIOS & CONFIGURAÇÕES
  // =========================================================================
  function renderYarnsView() {
    const list = document.getElementById('yarnsList');
    if (state.yarns.length === 0) {
      list.innerHTML = '<div class="item-sub">Cadastre seus fios mais usados acima para adicioná-los às peças com 1 toque.</div>';
      return;
    }

    list.innerHTML = state.yarns.map((y) => {
      const pricePer100g = y.weightGrams > 0 ? (y.price / y.weightGrams) * 100 : 0;
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(y.name)}</div>
            <div class="item-sub">${escapeHtml(y.colorLot || 'Sem lote')} · ${y.weightGrams}g por ${formatBRL(y.price)} (${formatBRL(pricePer100g)}/100g)</div>
          </div>
          <div class="item-right">
            <button class="btn btn-danger btn-sm" data-del-yarn="${escapeHtml(y.id)}">✕</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderSettingsView() {
    document.getElementById('setHourlyRate').value = state.settings.hourlyRate;
    document.getElementById('setOverhead').value = state.settings.overheadPercent;
    document.getElementById('setProfitMargin').value = state.settings.profitMargin;
    document.getElementById('setCareDefault').value = state.settings.careDefault;
  }

  // =========================================================================
  // 10. AÇÕES DO USUÁRIO
  // =========================================================================
  function openNewProjectModal() {
    openModal(`
      <h3 style="margin:0 0 12px;">Nova Peça de Crochê</h3>
      <div class="form-group">
        <label for="newProjName">Nome da Peça *</label>
        <input id="newProjName" type="text" placeholder="Ex: Bolsa Tiracolo Fio de Malha" autofocus />
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label for="newProjStatus">Status inicial</label>
          <select id="newProjStatus">
            <option value="Em produção">Em produção</option>
            <option value="Em orçamento">Em orçamento</option>
            <option value="Aguardando material">Aguardando material</option>
            <option value="Pronta entrega">Pronta entrega</option>
          </select>
        </div>
        <div class="form-group">
          <label for="newProjNeedle">Agulha (mm)</label>
          <input id="newProjNeedle" type="text" placeholder="Ex: 5.5 mm" />
        </div>
        <div class="form-group full">
          <label for="newProjClient">Cliente (opcional)</label>
          <input id="newProjClient" type="text" placeholder="Nome da cliente ou Pronta entrega" />
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelModal" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnCreateProjectConfirm" class="btn btn-primary" style="flex:1;">Criar Peça</button>
      </div>
    `);

    document.getElementById('btnCancelModal').onclick = closeModal;
    document.getElementById('btnCreateProjectConfirm').onclick = async () => {
      const name = document.getElementById('newProjName').value.trim();
      if (!name) {
        showToast('Informe o nome da peça.');
        return;
      }
      const newProject = {
        id: uid(),
        name,
        status: document.getElementById('newProjStatus').value,
        needleMm: document.getElementById('newProjNeedle').value.trim(),
        clientName: document.getElementById('newProjClient').value.trim(),
        clientPhone: '',
        dueDate: '',
        difficulty: 'Intermediário',
        yarnType: '',
        colorLot: '',
        gauge: '',
        dimensions: '',
        finalWeightGrams: '',
        hourlyRate: state.settings.hourlyRate,
        overheadPercent: state.settings.overheadPercent,
        profitMargin: state.settings.profitMargin,
        depositPaid: 0,
        rowCounter: 0,
        recipeUrl: '',
        recipeText: '',
        careInstructions: state.settings.careDefault,
        materials: [],
        sessions: [],
        activeSessionStart: null,
        images: [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      await saveProject(newProject);
      closeModal();
      state.currentDetailTab = 'timer';
      switchView('detail', newProject.id);
      showToast('Peça criada!');
    };
  }

  async function toggleTimer() {
    const p = getCurrentProject();
    if (!p) return;

    if (!p.activeSessionStart) {
      // Pausa qualquer outro projeto rodando para evitar dois cronômetros simultâneos
      const other = state.projects.find((proj) => proj.activeSessionStart && proj.id !== p.id);
      if (other) {
        const dur = Math.max(1000, Date.now() - other.activeSessionStart);
        other.sessions.push({
          id: uid(),
          startTime: other.activeSessionStart,
          endTime: Date.now(),
          durationMs: dur,
          note: 'Pausa automática (trocou de peça)'
        });
        other.activeSessionStart = null;
        await saveProject(other);
      }
      p.activeSessionStart = Date.now();
      if (p.status === 'Em orçamento' || p.status === 'Aguardando material') {
        p.status = 'Em produção';
        document.getElementById('specStatus').value = p.status;
      }
      await saveProject(p);
      updateTimerDisplay();
      showToast('Cronômetro iniciado!');
    } else {
      const startTs = p.activeSessionStart;
      const endTs = Date.now();
      const durationMs = Math.max(1000, endTs - startTs);

      openModal(`
        <h3 style="margin:0 0 8px;">Salvar Sessão de Trabalho</h3>
        <p class="item-sub" style="margin:0 0 12px;">Tempo desta sessão: <strong>${formatDuration(durationMs)}</strong></p>
        <div class="form-group">
          <label for="sessionNoteInput">Etapa realizada (opcional)</label>
          <input id="sessionNoteInput" type="text" placeholder="Ex: Base, Corpo, Alça, Acabamento..." value="Produção" />
        </div>
        <div style="display:flex; gap:8px;">
          <button id="btnKeepRunning" class="btn btn-secondary" style="flex:1;">Continuar</button>
          <button id="btnDiscardSession" class="btn btn-danger">Descartar</button>
          <button id="btnSaveSession" class="btn btn-sage" style="flex:1;">Salvar</button>
        </div>
      `);

      document.getElementById('btnKeepRunning').onclick = closeModal;
      document.getElementById('btnDiscardSession').onclick = async () => {
        p.activeSessionStart = null;
        await saveProject(p);
        closeModal();
        updateTimerDisplay();
        showToast('Sessão descartada.');
      };
      document.getElementById('btnSaveSession').onclick = async () => {
        const note = document.getElementById('sessionNoteInput').value.trim() || 'Produção';
        p.sessions = p.sessions || [];
        p.sessions.push({
          id: uid(),
          startTime: startTs,
          endTime: endTs,
          durationMs,
          note
        });
        p.activeSessionStart = null;
        await saveProject(p);
        closeModal();
        updateTimerDisplay();
        renderSessionsList(p);
        renderPricingTab();
        showToast('Sessão registrada!');
      };
    }
  }

  function openManualTimeModal() {
    const p = getCurrentProject();
    if (!p) return;

    openModal(`
      <h3 style="margin:0 0 12px;">Adicionar Tempo Manual</h3>
      <div class="form-grid">
        <div class="form-group">
          <label for="manHours">Horas</label>
          <input id="manHours" type="number" min="0" value="0" />
        </div>
        <div class="form-group">
          <label for="manMinutes">Minutos</label>
          <input id="manMinutes" type="number" min="0" max="59" value="30" />
        </div>
        <div class="form-group full">
          <label for="manNote">Observação</label>
          <input id="manNote" type="text" placeholder="Ex: Tempo feito sem o celular" value="Registro manual" />
        </div>
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelManual" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveManual" class="btn btn-primary" style="flex:1;">Adicionar</button>
      </div>
    `);

    document.getElementById('btnCancelManual').onclick = closeModal;
    document.getElementById('btnSaveManual').onclick = async () => {
      const h = Math.max(0, Number(document.getElementById('manHours').value) || 0);
      const m = Math.max(0, Number(document.getElementById('manMinutes').value) || 0);
      const ms = (h * 60 + m) * 60 * 1000;
      if (ms <= 0) {
        showToast('Informe um tempo maior que zero.');
        return;
      }
      p.sessions = p.sessions || [];
      p.sessions.push({
        id: uid(),
        startTime: Date.now(),
        endTime: Date.now(),
        durationMs: ms,
        note: document.getElementById('manNote').value.trim() || 'Registro manual'
      });
      await saveProject(p);
      closeModal();
      updateTimerDisplay();
      renderSessionsList(p);
      renderPricingTab();
      showToast('Tempo adicionado!');
    };
  }

  function openCatalogPickerModal() {
    if (state.yarns.length === 0) {
      showToast('Cadastre fios primeiro na aba Catálogo.');
      return;
    }

    openModal(`
      <h3 style="margin:0 0 10px;">Escolher Fio do Catálogo</h3>
      <div>
        ${state.yarns.map((y) => `
          <div class="item-row" style="cursor:pointer;" data-pick-yarn="${escapeHtml(y.id)}">
            <div class="item-info">
              <div class="item-title">${escapeHtml(y.name)}</div>
              <div class="item-sub">${escapeHtml(y.colorLot || '')} · ${y.weightGrams}g · ${formatBRL(y.price)}</div>
            </div>
            <button class="btn btn-primary btn-sm">Usar</button>
          </div>
        `).join('')}
      </div>
      <button id="btnClosePicker" class="btn btn-secondary btn-block" style="margin-top:12px;">Fechar</button>
    `);

    document.getElementById('btnClosePicker').onclick = closeModal;
    document.querySelectorAll('[data-pick-yarn]').forEach((row) => {
      row.onclick = () => {
        const yarn = state.yarns.find((y) => y.id === row.dataset.pickYarn);
        if (yarn) {
          document.getElementById('matName').value = yarn.colorLot ? `${yarn.name} (${yarn.colorLot})` : yarn.name;
          document.getElementById('matCategory').value = 'Fio';
          document.getElementById('matMode').value = 'weight';
          toggleMaterialMode();
          document.getElementById('matPackWeight').value = yarn.weightGrams;
          document.getElementById('matPackPrice').value = yarn.price;
          document.getElementById('matUsedGrams').focus();
        }
        closeModal();
      };
    });
  }

  function toggleMaterialMode() {
    const mode = document.getElementById('matMode').value;
    document.getElementById('matWeightFields').classList.toggle('hidden', mode !== 'weight');
    document.getElementById('matUnitFields').classList.toggle('hidden', mode !== 'unit');
  }

  async function addMaterialToProject() {
    const p = getCurrentProject();
    if (!p) return;

    const name = document.getElementById('matName').value.trim();
    const category = document.getElementById('matCategory').value;
    const mode = document.getElementById('matMode').value;

    if (!name) {
      showToast('Digite o nome do material.');
      return;
    }

    let item = null;
    if (mode === 'weight') {
      const totalWeightGrams = Number(document.getElementById('matPackWeight').value);
      const unitPrice = Number(document.getElementById('matPackPrice').value);
      const usedWeightGrams = Number(document.getElementById('matUsedGrams').value);
      if (!totalWeightGrams || !usedWeightGrams || unitPrice < 0 || isNaN(unitPrice)) {
        showToast('Preencha peso do novelo, preço e gramas usadas.');
        return;
      }
      const totalCost = (unitPrice / totalWeightGrams) * usedWeightGrams;
      item = { id: uid(), name, category, mode, totalWeightGrams, unitPrice, usedWeightGrams, totalCost };
    } else {
      const qty = Number(document.getElementById('matQty').value);
      const unitPrice = Number(document.getElementById('matUnitPrice').value);
      if (!qty || unitPrice < 0 || isNaN(unitPrice)) {
        showToast('Preencha quantidade e valor unitário.');
        return;
      }
      const totalCost = qty * unitPrice;
      item = { id: uid(), name, category, mode, qty, unitPrice, totalCost };
    }

    p.materials = p.materials || [];
    p.materials.push(item);
    await saveProject(p);

    // Limpa campos
    document.getElementById('matName').value = '';
    document.getElementById('matUsedGrams').value = '';
    document.getElementById('matUnitPrice').value = '';

    renderMaterialsList(p);
    renderPricingTab();
    showToast('Material adicionado!');
  }

  function buildQuoteMessage(p) {
    const c = calculatePricing(p);
    const lines = [
      `🧶 *Orçamento — ${p.name}*`,
      ''
    ];
    if (p.dimensions) lines.push(`📏 *Dimensões:* ${p.dimensions}`);
    if (p.yarnType) lines.push(`🧵 *Material:* ${p.yarnType}${p.colorLot ? ` (${p.colorLot})` : ''}`);
    lines.push(`💰 *Valor:* ${formatBRL(c.suggestedPrice)}`);
    if (p.dueDate) lines.push(`📅 *Previsão de entrega:* ${p.dueDate.split('-').reverse().join('/')}`);
    if (c.depositPaid > 0) {
      lines.push(`✅ *Sinal pago:* ${formatBRL(c.depositPaid)}`);
      lines.push(`📌 *Saldo na entrega:* ${formatBRL(c.balanceDue)}`);
    }
    if (p.careInstructions) {
      lines.push('', `✨ *Cuidados com a peça:*`, p.careInstructions);
    }
    return lines.join('\n');
  }

  // =========================================================================
  // 11. BACKUP & RESTAURAÇÃO JSON
  // =========================================================================
  async function exportBackup() {
    const payload = {
      app: 'AtelieCrochePWA',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
      yarns: state.yarns,
      projects: state.projects
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `atelie-croche-backup-${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Backup baixado com sucesso!');
  }

  async function importBackup(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.projects)) {
        throw new Error('Arquivo de backup inválido.');
      }
      if (!confirm(`Restaurar ${data.projects.length} peça(s) e ${(data.yarns || []).length} fio(s)? Isso substituirá os dados atuais deste aparelho.`)) {
        return;
      }

      await dbClear('projects');
      await dbClear('yarns');
      for (const proj of data.projects) await dbPut('projects', proj);
      for (const yarn of (data.yarns || [])) await dbPut('yarns', yarn);
      if (data.settings) {
        const merged = { ...DEFAULT_SETTINGS, ...data.settings, key: 'app_defaults' };
        await dbPut('settings', merged);
      }

      await loadAllData();
      switchView('projects');
      showToast('Backup restaurado com sucesso!');
    } catch (err) {
      console.error(err);
      showToast('Erro ao restaurar arquivo JSON.');
    }
  }

  // =========================================================================
  // 12. EVENT LISTENERS
  // =========================================================================
  function bindEvents() {
    // Navegação inferior
    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });

    // Botão Voltar & Nova Peça
    document.getElementById('btnBack').addEventListener('click', () => switchView('projects'));
    document.getElementById('btnNewProjectTop').addEventListener('click', openNewProjectModal);

    // Indicador flutuante de cronômetro rodando
    document.getElementById('runningIndicator').addEventListener('click', (e) => {
      const id = e.currentTarget.dataset.projectId;
      if (id) {
        state.currentDetailTab = 'timer';
        switchView('detail', id);
      }
    });

    // Busca & Filtro de Status
    document.getElementById('searchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderProjectsView();
    });

    document.getElementById('statusChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      state.filterStatus = chip.dataset.status;
      renderProjectsView();
    });

    // Abrir peça da lista
    document.getElementById('projectsList').addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-project]');
      if (!card) return;
      state.currentDetailTab = 'timer';
      switchView('detail', card.dataset.openProject);
    });

    // Subtabs do detalhe
    document.querySelectorAll('#detailTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => switchDetailTab(btn.dataset.tab));
    });

    // Cronômetro e tempo manual
    document.getElementById('btnTimerToggle').addEventListener('click', toggleTimer);
    document.getElementById('btnManualTime').addEventListener('click', openManualTimeModal);

    // Contador de carreiras
    const updateCounter = async (delta, reset = false) => {
      const p = getCurrentProject();
      if (!p) return;
      p.rowCounter = reset ? 0 : Math.max(0, (p.rowCounter || 0) + delta);
      await saveProject(p);
      document.getElementById('counterValue').textContent = p.rowCounter;
    };
    document.getElementById('btnCounterPlus').addEventListener('click', () => updateCounter(1));
    document.getElementById('btnCounterMinus').addEventListener('click', () => updateCounter(-1));
    document.getElementById('btnResetCounter').addEventListener('click', () => {
      if (confirm('Zerar contador de carreiras?')) updateCounter(0, true);
    });

    // Remover sessão
    document.getElementById('sessionsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-session]');
      if (!btn) return;
      const p = getCurrentProject();
      if (!p || !confirm('Remover esta sessão do histórico?')) return;
      p.sessions = (p.sessions || []).filter((s) => s.id !== btn.dataset.delSession);
      await saveProject(p);
      updateTimerDisplay();
      renderSessionsList(p);
      renderPricingTab();
    });

    // Materiais
    document.getElementById('matMode').addEventListener('change', toggleMaterialMode);
    document.getElementById('btnAddMaterial').addEventListener('click', addMaterialToProject);
    document.getElementById('btnPickFromCatalog').addEventListener('click', openCatalogPickerModal);

    document.getElementById('materialsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-mat]');
      if (!btn) return;
      const p = getCurrentProject();
      if (!p) return;
      p.materials = (p.materials || []).filter((m) => m.id !== btn.dataset.delMat);
      await saveProject(p);
      renderMaterialsList(p);
      renderPricingTab();
    });

    // Auto-salvamento de campos de Precificação, Ficha Técnica e Receita
    const fieldBindings = [
      ['inpHourlyRate', 'hourlyRate', Number],
      ['inpOverhead', 'overheadPercent', Number],
      ['inpProfitMargin', 'profitMargin', Number],
      ['inpDepositPaid', 'depositPaid', Number],
      ['specName', 'name', String],
      ['specStatus', 'status', String],
      ['specDueDate', 'dueDate', String],
      ['specClientName', 'clientName', String],
      ['specClientPhone', 'clientPhone', String],
      ['specNeedle', 'needleMm', String],
      ['specDifficulty', 'difficulty', String],
      ['specYarnType', 'yarnType', String],
      ['specColorLot', 'colorLot', String],
      ['specGauge', 'gauge', String],
      ['specFinalWeight', 'finalWeightGrams', String],
      ['specDimensions', 'dimensions', String],
      ['recipeUrl', 'recipeUrl', String],
      ['recipeText', 'recipeText', String],
      ['careInstructions', 'careInstructions', String]
    ];

    fieldBindings.forEach(([elId, prop, caster]) => {
      const el = document.getElementById(elId);
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, async () => {
        const p = getCurrentProject();
        if (!p) return;
        p[prop] = caster === Number ? (Number(el.value) || 0) : el.value;
        if (prop === 'name') {
          document.getElementById('topTitle').textContent = p.name || 'Sem nome';
        }
        await saveProject(p);
        if (['hourlyRate', 'overheadPercent', 'profitMargin', 'depositPaid'].includes(prop)) {
          renderPricingTab();
        }
      });
    });

    // Copiar Orçamento & WhatsApp
    document.getElementById('btnCopyQuote').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      const text = buildQuoteMessage(p);
      try {
        await navigator.clipboard.writeText(text);
        showToast('Orçamento copiado!');
      } catch {
        openModal(`
          <h3 style="margin:0 0 8px;">Copiar Orçamento</h3>
          <textarea style="min-height:180px;">${escapeHtml(text)}</textarea>
          <button id="btnCloseQuote" class="btn btn-primary btn-block" style="margin-top:10px;">Fechar</button>
        `);
        document.getElementById('btnCloseQuote').onclick = closeModal;
      }
    });

    document.getElementById('btnSendWhats').addEventListener('click', () => {
      const p = getCurrentProject();
      if (!p) return;
      const text = encodeURIComponent(buildQuoteMessage(p));
      const cleanPhone = (p.clientPhone || '').replace(/\D/g, '');
      const phonePrefix = cleanPhone ? (cleanPhone.startsWith('55') ? cleanPhone : `55${cleanPhone}`) : '';
      const url = phonePrefix ? `https://wa.me/${phonePrefix}?text=${text}` : `https://wa.me/?text=${text}`;
      window.open(url, '_blank');
    });

    // Link da receita
    document.getElementById('btnOpenRecipeUrl').addEventListener('click', () => {
      const url = document.getElementById('recipeUrl').value.trim();
      if (!url) return showToast('Cole um link primeiro.');
      const finalUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
      window.open(finalUrl, '_blank');
    });

    // Upload de fotos com compressão
    document.getElementById('photoInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const p = getCurrentProject();
      if (!p) return;
      try {
        showToast('Comprimindo foto...');
        const dataUrl = await compressImage(file, 1000, 0.72);
        const label = document.getElementById('photoCategory').value;
        p.images = p.images || [];
        p.images.push({ id: uid(), label, dataUrl });
        await saveProject(p);
        renderGallery(p);
        showToast('Foto adicionada!');
      } catch (err) {
        console.error(err);
        showToast('Não foi possível carregar a imagem.');
      }
    });

    // Ações na galeria (Ampliar, Capa, Excluir)
    document.getElementById('galleryGrid').addEventListener('click', async (e) => {
      const p = getCurrentProject();
      if (!p) return;

      const delBtn = e.target.closest('[data-del-img]');
      if (delBtn) {
        if (!confirm('Excluir esta foto?')) return;
        p.images = (p.images || []).filter((i) => i.id !== delBtn.dataset.delImg);
        await saveProject(p);
        renderGallery(p);
        return;
      }

      const coverBtn = e.target.closest('[data-cover-img]');
      if (coverBtn) {
        const idx = (p.images || []).findIndex((i) => i.id === coverBtn.dataset.coverImg);
        if (idx > 0) {
          const [chosen] = p.images.splice(idx, 1);
          p.images.unshift(chosen);
          await saveProject(p);
          renderGallery(p);
          showToast('Foto definida como capa!');
        }
        return;
      }

      const viewImg = e.target.closest('[data-view-img]');
      if (viewImg) {
        const img = (p.images || []).find((i) => i.id === viewImg.dataset.viewImg);
        if (img) {
          openModal(`
            <div style="text-align:center;">
              <img src="${img.dataUrl}" class="lightbox-img" alt="${escapeHtml(img.label)}" />
              <div style="margin-top:10px; display:flex; justify-content:space-between; align-items:center;">
                <strong>${escapeHtml(img.label)}</strong>
                <button id="btnCloseLightbox" class="btn btn-secondary btn-sm">Fechar</button>
              </div>
            </div>
          `);
          document.getElementById('btnCloseLightbox').onclick = closeModal;
        }
      }
    });

    // Duplicar & Excluir Peça
    document.getElementById('btnDuplicateProject').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      const copy = JSON.parse(JSON.stringify(p));
      copy.id = uid();
      copy.name = `${p.name} (Cópia)`;
      copy.status = 'Em produção';
      copy.sessions = [];
      copy.activeSessionStart = null;
      copy.depositPaid = 0;
      copy.rowCounter = 0;
      copy.createdAt = Date.now();
      copy.updatedAt = Date.now();
      await saveProject(copy);
      switchView('detail', copy.id);
      showToast('Peça duplicada (receita e materiais mantidos)!');
    });

    document.getElementById('btnDeleteProject').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p || !confirm(`Excluir definitivamente "${p.name}"?`)) return;
      await dbDelete('projects', p.id);
      state.projects = state.projects.filter((item) => item.id !== p.id);
      switchView('projects');
      showToast('Peça excluída.');
    });

    // Catálogo de Fios
    document.getElementById('btnAddYarn').addEventListener('click', async () => {
      const name = document.getElementById('yarnName').value.trim();
      const colorLot = document.getElementById('yarnColorLot').value.trim();
      const weightGrams = Number(document.getElementById('yarnWeight').value);
      const price = Number(document.getElementById('yarnPrice').value);

      if (!name || !weightGrams || isNaN(price) || price < 0) {
        showToast('Preencha nome, peso em gramas e preço.');
        return;
      }

      const yarn = { id: uid(), name, colorLot, weightGrams, price };
      await dbPut('yarns', yarn);
      state.yarns.unshift(yarn);

      document.getElementById('yarnName').value = '';
      document.getElementById('yarnColorLot').value = '';
      document.getElementById('yarnWeight').value = '';
      document.getElementById('yarnPrice').value = '';

      renderYarnsView();
      showToast('Fio salvo no catálogo!');
    });

    document.getElementById('yarnsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-yarn]');
      if (!btn) return;
      await dbDelete('yarns', btn.dataset.delYarn);
      state.yarns = state.yarns.filter((y) => y.id !== btn.dataset.delYarn);
      renderYarnsView();
    });

    // Configurações & Backup
    document.getElementById('btnSaveSettings').addEventListener('click', async () => {
      state.settings = {
        key: 'app_defaults',
        hourlyRate: Number(document.getElementById('setHourlyRate').value) || 0,
        overheadPercent: Number(document.getElementById('setOverhead').value) || 0,
        profitMargin: Number(document.getElementById('setProfitMargin').value) || 0,
        careDefault: document.getElementById('setCareDefault').value.trim()
      };
      await dbPut('settings', state.settings);
      showToast('Padrões salvos!');
    });

    document.getElementById('btnExportBackup').addEventListener('click', exportBackup);
    document.getElementById('importBackupInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) importBackup(file);
    });

    // Fechar modal ao clicar fora
    document.getElementById('modalBackdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modalBackdrop') closeModal();
    });

    // Atualiza cronômetro ao voltar do bloqueio de tela / segundo plano
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) updateTimerDisplay();
    });
  }

  // =========================================================================
  // 13. INICIALIZAÇÃO
  // =========================================================================
  async function loadAllData() {
    state.projects = await dbGetAll('projects');
    state.yarns = await dbGetAll('yarns');
    const savedSettings = await dbGetAll('settings');
    const found = savedSettings.find((s) => s.key === 'app_defaults');
    state.settings = found ? { ...DEFAULT_SETTINGS, ...found } : { ...DEFAULT_SETTINGS };
  }

  async function init() {
    try {
      await openDB();
      await loadAllData();
      bindEvents();
      switchView('projects');
      updateTimerDisplay();
      timerInterval = setInterval(updateTimerDisplay, 1000);
    } catch (err) {
      console.error('Erro ao iniciar aplicativo:', err);
      alert('Não foi possível abrir o banco de dados local do navegador.');
    }
  }

  init();
})();
