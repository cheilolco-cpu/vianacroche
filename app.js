(() => {
  'use strict';

  // =========================================================================
  // 1. REGISTRO DO SERVICE WORKER & PROTEÇÃO DE ARMAZENAMENTO OFFLINE
  // =========================================================================
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        if (reg && reg.update) reg.update().catch(() => {});
      }).catch((err) => {
        console.warn('Service Worker não registrado:', err);
      });
    });
  }

  let storagePersisted = null;

  async function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persisted) {
        let isPersisted = await navigator.storage.persisted();
        if (!isPersisted && navigator.storage.persist) {
          isPersisted = await navigator.storage.persist();
        }
        storagePersisted = isPersisted;
      }
    } catch (e) {
      storagePersisted = false;
    }
  }

  // =========================================================================
  // 2. BANCO DE DADOS LOCAL (IndexedDB v3 — migra v1/v2 automaticamente)
  // =========================================================================
  const DB_NAME = 'atelie_croche_db';
  const DB_VERSION = 5;
  let db = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const tryOpen = (version) => {
        const req = version ? indexedDB.open(DB_NAME, version) : indexedDB.open(DB_NAME);
        req.onupgradeneeded = (e) => {
          const database = e.target.result;
          if (!database.objectStoreNames.contains('projects')) {
            database.createObjectStore('projects', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('yarns')) {
            database.createObjectStore('yarns', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('inventory')) {
            database.createObjectStore('inventory', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('clients')) {
            database.createObjectStore('clients', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('transactions')) {
            database.createObjectStore('transactions', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('models')) {
            database.createObjectStore('models', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('stock_movements')) {
            database.createObjectStore('stock_movements', { keyPath: 'id' });
          }
          if (!database.objectStoreNames.contains('settings')) {
            database.createObjectStore('settings', { keyPath: 'key' });
          }
        };
        req.onblocked = () => {
          console.warn('Atualização do banco aguardando fechamento de outra aba.');
        };
        req.onsuccess = (e) => {
          db = e.target.result;
          db.onversionchange = () => {
            db.close();
          };
          if (!settled) {
            settled = true;
            resolve(db);
          }
        };
        req.onerror = (e) => {
          const err = e.target.error;
          if (err && err.name === 'VersionError' && version) {
            tryOpen(undefined);
            return;
          }
          if (!settled) {
            settled = true;
            reject(err || new Error('Erro ao abrir IndexedDB'));
          }
        };
      };
      tryOpen(DB_VERSION);
    });
  }

  function dbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      if (!db.objectStoreNames.contains(storeName)) return resolve([]);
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
      if (!db.objectStoreNames.contains(storeName)) return resolve();
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // =========================================================================
  // 3. PADRÕES & ESTADO GLOBAL
  // =========================================================================
  const DEFAULT_CATEGORIES = [
    'Fio',
    'Metais',
    'Fechos',
    'Zíper',
    'Botão',
    'Alças',
    'Aviamento',
    'Embalagem'
  ];

  const DEFAULT_TEMPLATES = [
    {
      id: 'tpl_orcamento_padrao',
      title: 'Orçamento Padrão',
      type: 'orcamento',
      body:
        'Olá, {cliente}! Tudo bem? 🧶\n\n' +
        'Segue o orçamento da peça *{peca}*:\n' +
        '• *Valor:* {valor}\n' +
        '• *Material:* {material}\n' +
        '• *Dimensões:* {dimensoes}\n' +
        '• *Previsão de entrega:* {entrega}\n\n' +
        'Para confirmar a encomenda, trabalhamos com 50% de sinal e o restante na entrega.\n\n' +
        '✨ *Cuidados com a peça:*\n{cuidados}'
    },
    {
      id: 'tpl_cobranca_padrao',
      title: 'Cobrança — Peça Pronta',
      type: 'cobranca',
      body:
        'Olá, {cliente}! Sua peça *{peca}* ficou pronta! ✨🧶\n\n' +
        '• *Valor total:* {valor}\n' +
        '• *Sinal pago:* {sinal}\n' +
        '• *Valor final a pagar:* {saldo}\n' +
        '• *Chave Pix:* {pix}\n\n' +
        'Assim que confirmar o pagamento, combinamos a entrega/retirada!\n\n' +
        '✨ *Cuidados para sua peça durar muito:*\n{cuidados}'
    }
  ];

  const DEFAULT_SALES_CHANNELS = [
    { id: 'pix', name: 'Pix / Dinheiro', feePct: 0, discountPct: 0 },
    { id: 'debito', name: 'Cartão Débito', feePct: 1.99, discountPct: 0 },
    { id: 'cred1x', name: 'Crédito à vista (1×)', feePct: 4.99, discountPct: 0 },
    { id: 'cred3x', name: 'Crédito parcelado (3×)', feePct: 7.99, discountPct: 0 },
    { id: 'marketplace', name: 'Shopee / Elo7', feePct: 20, discountPct: 0 },
    { id: 'atacado', name: 'Atacado (desconto)', feePct: 0, discountPct: 20 }
  ];

  const RECEIVABLES_FILTERS = [
    { key: 'all', label: 'Todos em aberto' },
    { key: 'delivered', label: 'Já entregues' },
    { key: 'overdue', label: 'Prazo vencido' }
  ];

  const APP_VERSION = '4.4';

  const PROD_FILTERS = [
    { key: 'active', label: 'Em andamento' },
    { key: 'with_budget', label: '+ Orçamentos' },
    { key: 'ready', label: 'Pronta entrega' }
  ];

  const RANKING_SORTS = [
    { key: 'profit', label: 'Maior Lucro' },
    { key: 'units', label: 'Mais Vendidas' },
    { key: 'hourly', label: 'Melhor R$/hora' }
  ];

  const DEFAULT_SETTINGS = {
    key: 'app_defaults',
    atelieName: 'Ateliê Crochê',
    atelieContact: '',
    atelieLogo: '',
    darkMode: false,
    hourlyRate: 25,
    overheadPercent: 10,
    profitMargin: 30,
    salesFeePercent: 0,
    pixKey: '',
    careDefault: 'Lavar à mão com sabão neutro e água fria. Não torcer, não usar alvejante e secar na horizontal à sombra.',
    backupReminderDays: 7,
    lastBackupAt: null,
    changesSinceBackup: 0,
    monthlyRevenueGoal: 2000,
    fixedCosts: [],
    postedFixedMonths: {},
    manualShoppingList: [],
    enableSalesChannels: false,
    salesChannels: DEFAULT_SALES_CHANNELS,
    productCategories: DEFAULT_CATEGORIES,
    messageTemplates: DEFAULT_TEMPLATES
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

  const STATUS_ABBR = {
    'Em orçamento': 'ORÇ.',
    'Aguardando material': 'AG. MAT.',
    'Em produção': 'PROD.',
    'Acabamento': 'ACAB.',
    'Pronta entrega': 'PRONTA',
    'Entregue': 'ENTR.'
  };

  const CLIENT_FILTERS = [
    { key: 'all', label: 'Todos' },
    { key: 'owed', label: 'Deve (Em aberto)' },
    { key: 'credit', label: 'Com saldo / crédito' },
    { key: 'ok', label: 'Em dia' }
  ];

  const FIN_PERIODS = [
    { key: 'month', label: 'Mensal' },
    { key: 'year', label: 'Anual' },
    { key: '30d', label: 'Últimos 30 dias' },
    { key: 'custom', label: 'Por datas' },
    { key: 'all', label: 'Tudo' }
  ];

  const FIN_TX_FILTERS = [
    { key: 'all', label: 'Todos' },
    { key: 'venda', label: 'Vendas' },
    { key: 'credito_usado', label: 'Créditos Abatidos' },
    { key: 'compra_estoque', label: 'Compras Estoque' },
    { key: 'despesa', label: 'Despesas' }
  ];

  const STOCK_HIST_FILTERS = [
    { key: 'all', label: 'Todas' },
    { key: 'piece_deduct', label: 'Em peças' },
    { key: 'lot_direct_deduct', label: 'Diretas nos lotes' },
    { key: 'restore_add', label: 'Estornos / Ajustes +' }
  ];

  function tsToLocalISO(ts) {
    const d = ts ? new Date(ts) : new Date();
    if (isNaN(d.getTime())) return todayISO();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function currentMonthISO() {
    return todayISO().slice(0, 7);
  }

  const state = {
    projects: [],
    models: [],
    clients: [],
    inventory: [],
    transactions: [],
    stockMovements: [],
    settings: { ...DEFAULT_SETTINGS },
    currentView: 'projects', // 'projects' | 'detail' | 'clients' | 'stock' | 'finance' | 'settings'
    ordersMode: 'orders',    // 'orders' | 'catalog'
    catalogSearch: '',
    currentProjectId: null,
    currentItemId: null,
    currentDetailTab: 'timer',
    filterStatus: 'Todos',
    searchQuery: '',
    clientFilter: 'all',
    clientSearch: '',
    stockMode: 'products',   // 'products' | 'history'
    stockFilter: 'all',
    stockSearch: '',
    stockHistFilter: 'all',
    stockHistSearch: '',
    selectedStockItemId: null,
    msgType: 'orcamento',
    selectedTemplateId: '',
    finPeriod: 'month',
    finMonth: currentMonthISO(),
    finYear: new Date().getFullYear(),
    finStartDate: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`,
    finEndDate: todayISO(),
    finTxFilter: 'all',
    financeMode: 'summary',   // 'summary' | 'receivables' | 'goals'
    receivablesFilter: 'all',
    agendaView: 'list',       // 'list' | 'calendar'
    calYear: new Date().getFullYear(),
    calMonth: new Date().getMonth(), // 0-11
    calSelectedDate: todayISO(),
    prodFilter: 'active',     // 'active' | 'with_budget' | 'ready'
    finRankingSort: 'profit', // 'profit' | 'units' | 'hourly'
    wakeLockEnabled: false,
    wakeLockSentinel: null,
    bannerDismissed: false
  };

  let timerInterval = null;
  let toastTimeout = null;

  // =========================================================================
  // 4. UTILITÁRIOS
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

  function formatQty(qty, unitType) {
    const n = Number(qty) || 0;
    if (unitType === 'g') {
      if (n >= 1000 && n % 10 === 0) {
        return `${(n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} kg (${Math.round(n)} g)`;
      }
      return `${Number(n.toFixed(1)).toLocaleString('pt-BR')} g`;
    }
    return `${Number(n.toFixed(2)).toLocaleString('pt-BR')} un`;
  }

  function formatUnitCost(unitPrice, unitType) {
    const p = Number(unitPrice) || 0;
    if (unitType === 'g') {
      return `${formatBRL(p * 100)}/100g`;
    }
    return `${formatBRL(p)}/un`;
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

  function formatDateBR(isoDate) {
    if (!isoDate) return '';
    const parts = String(isoDate).slice(0, 10).split('-');
    if (parts.length !== 3) return isoDate;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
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

  function normalizeUrl(url) {
    const u = String(url || '').trim();
    if (!u) return '';
    return /^https?:\/\//i.test(u) ? u : `https://${u}`;
  }

  function getInitials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function getProductCategories() {
    const list = state.settings.productCategories;
    return Array.isArray(list) && list.length > 0 ? list : [...DEFAULT_CATEGORIES];
  }

  function getCategoryEmoji(category) {
    const c = String(category || '').toLowerCase();
    if (c.includes('fio') || c.includes('linha') || c.includes('barbante')) return '🧶';
    if (c.includes('embal') || c.includes('sacol') || c.includes('tag') || c.includes('etiq')) return '🛍️';
    if (c.includes('metal') || c.includes('corrent') || c.includes('argol') || c.includes('mosquet')) return '⛓️';
    if (c.includes('fech') || c.includes('zíper') || c.includes('ziper') || c.includes('bot')) return '🔘';
    if (c.includes('alç') || c.includes('alc') || c.includes('cour')) return '👜';
    return '🧷';
  }

  function buildWhatsUrl(phone, text = '') {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const prefix = cleanPhone ? (cleanPhone.startsWith('55') ? cleanPhone : `55${cleanPhone}`) : '';
    const encoded = text ? `?text=${encodeURIComponent(text)}` : '';
    return prefix ? `https://wa.me/${prefix}${encoded}` : `https://wa.me/${encoded}`;
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.add('hidden'), 2700);
  }

  const _lockedActions = new WeakSet();
  async function withButtonLock(btnOrId, fn) {
    const btn = typeof btnOrId === 'string' ? document.getElementById(btnOrId) : btnOrId;
    if (btn && (_lockedActions.has(btn) || btn.disabled)) return;
    if (btn) {
      _lockedActions.add(btn);
      btn.disabled = true;
    }
    try {
      return await fn();
    } finally {
      if (btn) {
        _lockedActions.delete(btn);
        if (btn.isConnected) btn.disabled = false;
      }
    }
  }

  function isSalesChannelsEnabled() {
    return Boolean(state.settings && state.settings.enableSalesChannels);
  }

  function applySalesChannelsUI(order = null) {
    const enabled = isSalesChannelsEnabled();

    // Ajustes
    const chk = document.getElementById('chkEnableSalesChannels');
    if (chk) chk.checked = enabled;
    const chBody = document.getElementById('channelsConfigBody');
    if (chBody) chBody.classList.toggle('hidden', !enabled);
    const chNote = document.getElementById('channelsDisabledNote');
    if (chNote) chNote.classList.toggle('hidden', enabled);
    const btnResetCh = document.getElementById('btnResetChannels');
    if (btnResetCh) btnResetCh.classList.toggle('hidden', !enabled);
    const grpSetFee = document.getElementById('grpSetSalesFee');
    if (grpSetFee) grpSetFee.classList.toggle('hidden', !enabled);
    const grpSetProf = document.getElementById('grpSetProfitMargin');
    if (grpSetProf) grpSetProf.classList.toggle('full', !enabled);

    // Aba Preço & Envio do Pedido
    const btnSim = document.getElementById('btnOpenChannelSim');
    if (btnSim) btnSim.classList.toggle('hidden', !enabled);
    const actionsGrid = document.getElementById('pricingActionsGrid');
    if (actionsGrid) {
      actionsGrid.style.gridTemplateColumns = enabled ? 'repeat(3, minmax(0, 1fr))' : 'repeat(2, minmax(0, 1fr))';
    }
    const targetOrder = order || getCurrentProject();
    const showOrderFee = enabled || Boolean(targetOrder && Number(targetOrder.salesFeePercent) > 0);
    const grpInpFee = document.getElementById('grpInpSalesFee');
    if (grpInpFee) grpInpFee.classList.toggle('hidden', !showOrderFee);
    const grpInpProf = document.getElementById('grpInpProfitMargin');
    if (grpInpProf) grpInpProf.classList.toggle('full', !showOrderFee);
  }

  function compressImage(file, maxSide = 900, quality = 0.72) {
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

  function compressLogoImage(file, maxSide = 420) {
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
          canvas.width = Math.max(1, width);
          canvas.height = Math.max(1, height);
          const ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/png'));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // =========================================================================
  // 5. CONTADOR DE ALTERAÇÕES PARA LEMBRETE DE BACKUP
  // =========================================================================
  async function markDataChanged() {
    state.settings.changesSinceBackup = (Number(state.settings.changesSinceBackup) || 0) + 1;
    await dbPut('settings', state.settings);
    updateBackupBanner();
  }

  function updateBackupBanner() {
    const banner = document.getElementById('backupBanner');
    if (state.bannerDismissed) {
      banner.classList.add('hidden');
      return;
    }

    const totalItems = state.projects.length + state.inventory.length + state.clients.length;
    if (totalItems === 0) {
      banner.classList.add('hidden');
      return;
    }

    const changes = Number(state.settings.changesSinceBackup) || 0;
    const reminderDays = Math.max(1, Number(state.settings.backupReminderDays) || 7);
    const lastTs = state.settings.lastBackupAt;
    const daysSince = lastTs ? Math.floor((Date.now() - lastTs) / (24 * 60 * 60 * 1000)) : null;

    let msg = '';
    if (daysSince !== null && daysSince >= reminderDays && changes > 0) {
      msg = `Faz ${daysSince} dias desde seu último backup (${changes} alterações pendentes).`;
    } else if (changes >= 6) {
      msg = `Você fez ${changes} alterações desde o último backup. Salve uma cópia segura!`;
    } else if (!lastTs && totalItems >= 3) {
      msg = `Você já cadastrou ${totalItems} itens. Faça seu primeiro backup para proteger seus dados.`;
    }

    if (msg) {
      document.getElementById('backupBannerText').textContent = msg;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  // =========================================================================
  // 6. ESTOQUE POR LOTES (PEPS / FIFO) + HISTÓRICO DE BAIXAS
  // =========================================================================
  function getLotRegularUnitPrice(lot) {
    const reg = Number(lot.regularUnitPrice);
    if (reg > 0) return reg;
    const regTotal = Number(lot.regularTotalPaid);
    const initQty = Number(lot.initialQty);
    if (regTotal > 0 && initQty > 0) return regTotal / initQty;
    return Number(lot.unitPrice) || 0;
  }

  function getStockStats(item) {
    const lots = [...(item.lots || [])].sort((a, b) => {
      const da = String(a.date || '');
      const dbStr = String(b.date || '');
      if (da !== dbStr) return da.localeCompare(dbStr);
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

    const totalRemaining = lots.reduce((sum, l) => sum + Math.max(0, Number(l.remainingQty) || 0), 0);
    const stockValue = lots.reduce(
      (sum, l) => sum + Math.max(0, Number(l.remainingQty) || 0) * (Number(l.unitPrice) || 0),
      0
    );
    const stockRegularValue = lots.reduce(
      (sum, l) => sum + Math.max(0, Number(l.remainingQty) || 0) * getLotRegularUnitPrice(l),
      0
    );

    const latestLot = lots.length > 0 ? lots[lots.length - 1] : null;
    const prevLot = lots.length > 1 ? lots[lots.length - 2] : null;

    const latestUnitPrice = latestLot ? (Number(latestLot.unitPrice) || 0) : 0;
    const latestRegularUnitPrice = latestLot ? getLotRegularUnitPrice(latestLot) : 0;
    const isLatestPromo = latestRegularUnitPrice > latestUnitPrice + 0.00001;

    let priceChangePct = null;
    if (latestLot && prevLot) {
      const prevReg = getLotRegularUnitPrice(prevLot);
      if (prevReg > 0) {
        priceChangePct = ((latestRegularUnitPrice - prevReg) / prevReg) * 100;
      }
    }

    const minStock = Number(item.minStock) || 0;
    let status = 'ok';
    if (totalRemaining <= 0.0001) status = 'out';
    else if (minStock > 0 && totalRemaining <= minStock) status = 'low';

    return {
      lotsAsc: lots,
      lotsDesc: [...lots].reverse(),
      totalRemaining,
      stockValue,
      stockRegularValue,
      latestLot,
      prevLot,
      latestUnitPrice,
      latestRegularUnitPrice,
      isLatestPromo,
      priceChangePct,
      status
    };
  }

  async function recordStockMovement(entry) {
    const qty = Math.abs(Number(entry.qty) || 0);
    if (qty <= 0.0001) return null;
    const mv = {
      id: entry.id || uid(),
      date: entry.date || todayISO(),
      createdAt: entry.createdAt || Date.now(),
      type: entry.type || 'piece_deduct', // 'piece_deduct' | 'piece_restore' | 'lot_direct_deduct' | 'lot_direct_add'
      stockItemId: entry.stockItemId || '',
      stockItemName: entry.stockItemName || 'Material',
      unitType: entry.unitType || 'g',
      qty: Number(qty.toFixed(4)),
      lotId: entry.lotId || '',
      lotDate: entry.lotDate || '',
      projectId: entry.projectId || '',
      projectName: entry.projectName || '',
      itemId: entry.itemId || '',
      itemName: entry.itemName || '',
      materialId: entry.materialId || '',
      note: entry.note || '',
      cost: Number((Number(entry.cost) || 0).toFixed(2))
    };
    await dbPut('stock_movements', mv);
    state.stockMovements.unshift(mv);
    return mv;
  }

  function simulateFifoConsumption(item, qtyNeeded) {
    const stats = getStockStats(item);
    let remainingToTake = Math.max(0, Number(qtyNeeded) || 0);
    const allocations = [];
    let realCost = 0;
    let regularCost = 0;

    for (const lot of stats.lotsAsc) {
      if (remainingToTake <= 0.0001) break;
      const avail = Math.max(0, Number(lot.remainingQty) || 0);
      if (avail <= 0.0001) continue;
      const take = Math.min(avail, remainingToTake);
      const paidU = Number(lot.unitPrice) || 0;
      const regU = getLotRegularUnitPrice(lot);

      allocations.push({
        lotId: lot.id,
        qty: take,
        unitPrice: paidU,
        regularUnitPrice: regU
      });
      realCost += take * paidU;
      regularCost += take * regU;
      remainingToTake -= take;
    }

    const shortfallQty = remainingToTake > 0.0001 ? remainingToTake : 0;
    if (shortfallQty > 0) {
      realCost += shortfallQty * stats.latestUnitPrice;
      regularCost += shortfallQty * stats.latestRegularUnitPrice;
    }

    const replacementCost = (Number(qtyNeeded) || 0) * stats.latestRegularUnitPrice;
    const promoSavings = Math.max(0, regularCost - realCost);

    return {
      allocations,
      shortfallQty,
      realCost,
      regularCost,
      replacementCost,
      promoSavings,
      latestUnitPrice: stats.latestUnitPrice,
      latestRegularUnitPrice: stats.latestRegularUnitPrice
    };
  }

  async function applyStockDeduction(item, allocations, meta = null) {
    for (const alloc of allocations) {
      const lot = (item.lots || []).find((l) => l.id === alloc.lotId);
      if (lot) {
        lot.remainingQty = Math.max(0, Number((lot.remainingQty - alloc.qty).toFixed(4)));
        if (meta !== false) {
          const m = meta || {};
          await recordStockMovement({
            type: m.type || 'piece_deduct',
            stockItemId: item.id,
            stockItemName: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
            unitType: item.unitType,
            qty: alloc.qty,
            lotId: lot.id,
            lotDate: lot.date || '',
            projectId: m.projectId || '',
            projectName: m.projectName || '',
            itemId: m.itemId || '',
            itemName: m.itemName || '',
            materialId: m.materialId || '',
            note: m.note || '',
            cost: alloc.qty * (Number(alloc.unitPrice) || Number(lot.unitPrice) || 0)
          });
        }
      }
    }
    item.updatedAt = Date.now();
    await saveInventoryItem(item, false);
  }

  async function restoreStockFromMaterial(material, meta = null) {
    if (!material || !material.stockItemId || !Array.isArray(material.allocations) || material.allocations.length === 0) {
      return false;
    }
    const item = state.inventory.find((i) => i.id === material.stockItemId);
    if (!item) return false;

    for (const alloc of material.allocations) {
      const lot = (item.lots || []).find((l) => l.id === alloc.lotId);
      if (lot) {
        lot.remainingQty = Math.min(
          Number(lot.initialQty) || (lot.remainingQty + alloc.qty),
          Number((lot.remainingQty + alloc.qty).toFixed(4))
        );
        if (meta !== false) {
          const m = meta || {};
          await recordStockMovement({
            type: 'piece_restore',
            stockItemId: item.id,
            stockItemName: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
            unitType: item.unitType,
            qty: alloc.qty,
            lotId: lot.id,
            lotDate: lot.date || '',
            projectId: m.projectId || '',
            projectName: m.projectName || '',
            itemId: m.itemId || '',
            itemName: m.itemName || '',
            materialId: material.id || '',
            note: m.note || 'Estorno para o estoque',
            cost: alloc.qty * (Number(alloc.unitPrice) || Number(lot.unitPrice) || 0)
          });
        }
      }
    }
    item.updatedAt = Date.now();
    await saveInventoryItem(item, false);
    return true;
  }

  // =========================================================================
  // 7. ESQUEMA DE PEDIDOS COM MÚLTIPLAS PEÇAS, CÁLCULOS & CLIENTES
  // =========================================================================
  function createEmptyOrderItem(overrides = {}) {
    return {
      id: uid(),
      name: 'Peça de Crochê',
      modelId: '',
      quantity: 1,
      timeMode: 'unit',
      fixedUnitPrice: 0,
      needleMm: '',
      difficulty: 'Intermediário',
      yarnType: '',
      colorLot: '',
      gauge: '',
      dimensions: '',
      finalWeightGrams: '',
      rowCounter: 0,
      recipeUrl: '',
      recipeText: '',
      careInstructions: state.settings.careDefault || '',
      materials: [],
      sessions: [],
      activeSessionStart: null,
      images: [],
      checklist: [],
      ...overrides
    };
  }

  function ensureOrderSchema(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (Array.isArray(raw.items) && raw.items.length > 0) {
      raw.schemaVersion = 4;
      raw.items.forEach((it) => {
        if (!it.id) it.id = uid();
        it.quantity = Math.max(1, Math.floor(Number(it.quantity) || 1));
        if (!it.timeMode) it.timeMode = 'unit';
        it.fixedUnitPrice = Math.max(0, Number(it.fixedUnitPrice) || 0);
        if (!Array.isArray(it.materials)) it.materials = [];
        if (!Array.isArray(it.sessions)) it.sessions = [];
        if (!Array.isArray(it.images)) it.images = [];
        if (!Array.isArray(it.checklist)) it.checklist = [];
      });
      return raw;
    }

    // Migração automática de peça v1/v2/v3 -> Pedido v4 com 1 item preservando ID, vínculos e cronômetro
    const migratedItem = createEmptyOrderItem({
      id: uid(),
      name: raw.name || 'Peça de Crochê',
      modelId: raw.modelId || '',
      quantity: Math.max(1, Math.floor(Number(raw.quantity) || 1)),
      timeMode: raw.timeMode || 'unit',
      needleMm: raw.needleMm || '',
      difficulty: raw.difficulty || 'Intermediário',
      yarnType: raw.yarnType || '',
      colorLot: raw.colorLot || '',
      gauge: raw.gauge || '',
      dimensions: raw.dimensions || '',
      finalWeightGrams: raw.finalWeightGrams || '',
      rowCounter: Number(raw.rowCounter) || 0,
      recipeUrl: raw.recipeUrl || '',
      recipeText: raw.recipeText || '',
      careInstructions: raw.careInstructions || state.settings.careDefault || '',
      materials: Array.isArray(raw.materials) ? raw.materials : [],
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
      activeSessionStart: raw.activeSessionStart || null,
      images: Array.isArray(raw.images) ? raw.images : []
    });

    raw.schemaVersion = 4;
    raw.items = [migratedItem];
    // Limpa campos duplicados no nível raiz para evitar dessincronização
    delete raw.materials;
    delete raw.sessions;
    delete raw.activeSessionStart;
    delete raw.images;
    delete raw.rowCounter;
    return raw;
  }

  function getOrderItems(order) {
    if (!order) return [];
    if (!Array.isArray(order.items) || order.items.length === 0) {
      ensureOrderSchema(order);
    }
    return order.items;
  }

  function getItemQuantity(item) {
    return Math.max(1, Math.floor(Number(item && item.quantity) || 1));
  }

  function getProjectQuantity(order) {
    return getOrderItems(order).reduce((sum, it) => sum + getItemQuantity(it), 0);
  }

  function getCurrentProject() {
    return state.projects.find((p) => p.id === state.currentProjectId) || null;
  }

  function getCurrentItem(order = getCurrentProject()) {
    if (!order) return null;
    const items = getOrderItems(order);
    if (items.length === 0) return null;
    const found = items.find((it) => it.id === state.currentItemId);
    if (found) return found;
    state.currentItemId = items[0].id;
    return items[0];
  }

  function findRunningTimer() {
    for (const order of state.projects) {
      for (const item of getOrderItems(order)) {
        if (item.activeSessionStart) return { order, item };
      }
    }
    return null;
  }

  function getItemTotalMs(item) {
    if (!item) return 0;
    const completed = (item.sessions || []).reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0);
    const active = item.activeSessionStart ? Math.max(0, Date.now() - item.activeSessionStart) : 0;
    return completed + active;
  }

  function getItemEffectiveMs(item) {
    const rawMs = getItemTotalMs(item);
    const qty = getItemQuantity(item);
    const timeMode = item && item.timeMode === 'total' ? 'total' : 'unit';
    return (qty > 1 && timeMode === 'unit') ? rawMs * qty : rawMs;
  }

  function getProjectTotalMs(order) {
    return getOrderItems(order).reduce((sum, it) => sum + getItemEffectiveMs(it), 0);
  }

  function getOrderCoverImage(order) {
    for (const it of getOrderItems(order)) {
      if (it.images && it.images.length > 0 && it.images[0].dataUrl) {
        return it.images[0].dataUrl;
      }
    }
    return null;
  }

  function checkProjectPriceHikes(order) {
    const hikes = [];
    let totalDiff = 0;

    for (const item of getOrderItems(order)) {
      const iQty = getItemQuantity(item);
      for (const m of (item.materials || [])) {
        if (!m.stockItemId) continue;
        const stockItem = state.inventory.find((i) => i.id === m.stockItemId);
        if (!stockItem) continue;
        const stats = getStockStats(stockItem);
        const unitQty = m.mode === 'weight' ? (Number(m.usedWeightGrams ?? m.qty) || 0) : (Number(m.qty) || 0);
        const currentReplacement = unitQty * stats.latestRegularUnitPrice;
        const currentQuote = Number(m.quoteCost ?? m.totalCost) || 0;
        const diff = currentReplacement - currentQuote;

        if (diff > 0.04) {
          hikes.push({
            item,
            material: m,
            stockItem,
            currentQuote,
            currentReplacement,
            diff
          });
          totalDiff += diff * iQty;
        }
      }
    }

    return { hikes, totalDiff };
  }

  function getProjectPayments(projectId) {
    return state.transactions
      .filter((t) => (t.type === 'venda' || t.type === 'credito_usado') && t.projectId === projectId)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.createdAt || 0) - (a.createdAt || 0));
  }

  function isAdvanceTx(t) {
    return t && t.type === 'venda' && (Boolean(t.isAdvance) || (t.category === 'Adiantamento Cliente' && !t.projectId));
  }

  function findLotFinanceTx(stockItemId, lotId) {
    if (!stockItemId || !lotId) return null;
    return state.transactions.find(
      (t) => t.type === 'compra_estoque' && t.stockItemId === stockItemId && t.lotId === lotId
    ) || null;
  }

  function getProjectPaidTotal(project) {
    return getProjectPayments(project.id).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  }

  function calculateItemPricing(order, item) {
    const quantity = getItemQuantity(item);
    const rawMs = getItemTotalMs(item);
    const timeMode = item.timeMode === 'total' ? 'total' : 'unit';
    const totalMs = (quantity > 1 && timeMode === 'unit') ? rawMs * quantity : rawMs;
    const hours = totalMs / 3600000;

    const unitRealMaterialsCost = (item.materials || []).reduce((acc, m) => acc + (Number(m.totalCost) || 0), 0);
    const unitQuoteMaterialsCost = (item.materials || []).reduce(
      (acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0),
      0
    );
    const realMaterialsCost = unitRealMaterialsCost * quantity;
    const quoteMaterialsCost = unitQuoteMaterialsCost * quantity;
    const promoSavings = Math.max(0, quoteMaterialsCost - realMaterialsCost);

    const hourlyRate = Number(order.hourlyRate) || 0;
    const laborCost = hours * hourlyRate;
    const subtotal = quoteMaterialsCost + laborCost;
    const overheadPct = Number(order.overheadPercent) || 0;
    const overheadCost = subtotal * (overheadPct / 100);
    const totalCost = subtotal + overheadCost;
    const profitPct = Number(order.profitMargin) || 0;
    const profitValue = totalCost * (profitPct / 100);
    const priceBeforeFee = totalCost + profitValue;

    const salesFeePct = Math.min(90, Math.max(0, Number(order.salesFeePercent) || 0));
    const formulaPrice = salesFeePct > 0 ? priceBeforeFee / (1 - salesFeePct / 100) : priceBeforeFee;
    const unitFormulaPrice = formulaPrice / quantity;

    const fixedUnitPrice = Math.max(0, Number(item.fixedUnitPrice) || 0);
    const hasFixedPrice = fixedUnitPrice > 0.0001;
    const suggestedPrice = hasFixedPrice ? Number((fixedUnitPrice * quantity).toFixed(2)) : formulaPrice;
    const unitSuggestedPrice = hasFixedPrice ? fixedUnitPrice : unitFormulaPrice;

    const salesFeeOnSuggested = suggestedPrice * (salesFeePct / 100);
    const realContribution = suggestedPrice - salesFeeOnSuggested - realMaterialsCost;
    const realMarginPct = suggestedPrice > 0.001 ? (realContribution / suggestedPrice) * 100 : 0;
    const realHourlyGain = hours > 0.001 ? realContribution / hours : null;

    return {
      quantity,
      timeMode,
      rawMs,
      totalMs,
      hours,
      unitRealMaterialsCost,
      unitQuoteMaterialsCost,
      realMaterialsCost,
      quoteMaterialsCost,
      promoSavings,
      laborCost,
      subtotal,
      overheadCost,
      totalCost,
      profitValue,
      priceBeforeFee,
      formulaPrice,
      unitFormulaPrice,
      fixedUnitPrice,
      hasFixedPrice,
      suggestedPrice,
      unitSuggestedPrice,
      realContribution,
      realMarginPct,
      realHourlyGain
    };
  }

  function calculatePricing(order) {
    const items = getOrderItems(order);
    const itemsBreakdown = items.map((item) => ({
      item,
      calc: calculateItemPricing(order, item)
    }));

    const itemCount = items.length;
    const totalUnits = itemsBreakdown.reduce((s, x) => s + x.calc.quantity, 0);
    const rawMs = itemsBreakdown.reduce((s, x) => s + x.calc.rawMs, 0);
    const totalMs = itemsBreakdown.reduce((s, x) => s + x.calc.totalMs, 0);
    const hours = totalMs / 3600000;

    const realMaterialsCost = itemsBreakdown.reduce((s, x) => s + x.calc.realMaterialsCost, 0);
    const quoteMaterialsCost = itemsBreakdown.reduce((s, x) => s + x.calc.quoteMaterialsCost, 0);
    const promoSavings = Math.max(0, quoteMaterialsCost - realMaterialsCost);
    const laborCost = itemsBreakdown.reduce((s, x) => s + x.calc.laborCost, 0);
    const subtotal = quoteMaterialsCost + laborCost;
    const overheadCost = itemsBreakdown.reduce((s, x) => s + x.calc.overheadCost, 0);
    const totalCost = subtotal + overheadCost;
    const profitValue = itemsBreakdown.reduce((s, x) => s + x.calc.profitValue, 0);
    const priceBeforeFee = totalCost + profitValue;

    const salesFeePct = Math.min(90, Math.max(0, Number(order.salesFeePercent) || 0));
    const formulaTotalPrice = itemsBreakdown.reduce((s, x) => s + x.calc.formulaPrice, 0);
    const suggestedPrice = itemsBreakdown.reduce((s, x) => s + x.calc.suggestedPrice, 0);
    const hasAnyFixedItem = itemsBreakdown.some((x) => x.calc.hasFixedPrice);
    const allItemsFixed = itemsBreakdown.length > 0 && itemsBreakdown.every((x) => x.calc.hasFixedPrice);

    const override = Number(order.salePriceOverride) || 0;
    const rawDiscountPct = Math.min(100, Math.max(0, Number(order.discountPercent) || 0));
    const discountMode = order.discountMode || (override > 0 ? 'fixed' : (rawDiscountPct > 0 ? 'percent' : ''));

    let finalPrice = suggestedPrice;
    let hasOverride = false;
    if (discountMode === 'percent' && rawDiscountPct > 0) {
      finalPrice = Number((suggestedPrice * (1 - rawDiscountPct / 100)).toFixed(2));
      hasOverride = true;
    } else if (override > 0) {
      finalPrice = override;
      hasOverride = true;
    }

    const salesFeeAmount = finalPrice * (salesFeePct / 100);
    const discountAmount = suggestedPrice - finalPrice;
    const effectiveDiscountPct = suggestedPrice > 0.001 ? ((suggestedPrice - finalPrice) / suggestedPrice) * 100 : 0;
    const realContributionTotal = finalPrice - salesFeeAmount - realMaterialsCost;
    const realContributionMarginPct = finalPrice > 0.001 ? (realContributionTotal / finalPrice) * 100 : 0;
    const realHourlyGain = hours > 0.001 ? realContributionTotal / hours : null;
    const realProfitTotal = finalPrice - salesFeeAmount - realMaterialsCost - laborCost - overheadCost;

    const depositPaid = getProjectPaidTotal(order);
    const balanceDue = Math.max(0, finalPrice - depositPaid);

    const priceFactor = suggestedPrice > 0.001 ? finalPrice / suggestedPrice : 1;
    itemsBreakdown.forEach((entry) => {
      entry.calc.finalPrice = entry.calc.suggestedPrice * priceFactor;
      entry.calc.unitFinalPrice = entry.calc.finalPrice / entry.calc.quantity;
      entry.calc.finalSalesFee = entry.calc.finalPrice * (salesFeePct / 100);
      entry.calc.finalRealContribution = entry.calc.finalPrice - entry.calc.finalSalesFee - entry.calc.realMaterialsCost;
      entry.calc.finalRealMarginPct = entry.calc.finalPrice > 0.001 ? (entry.calc.finalRealContribution / entry.calc.finalPrice) * 100 : 0;
      entry.calc.finalRealHourlyGain = entry.calc.hours > 0.001 ? entry.calc.finalRealContribution / entry.calc.hours : null;
    });

    const singleUnitFinalPrice = totalUnits > 0 ? finalPrice / totalUnits : finalPrice;

    return {
      itemCount,
      quantity: totalUnits,
      totalUnits,
      rawMs,
      totalMs,
      hours,
      realMaterialsCost,
      quoteMaterialsCost,
      promoSavings,
      laborCost,
      subtotal,
      overheadCost,
      totalCost,
      profitValue,
      priceBeforeFee,
      formulaTotalPrice,
      hasAnyFixedItem,
      allItemsFixed,
      salesFeePct,
      salesFeeAmount,
      realContributionTotal,
      realContributionMarginPct,
      realHourlyGain,
      realProfitTotal,
      suggestedPrice,
      finalPrice,
      unitFinalPrice: singleUnitFinalPrice,
      hasOverride,
      discountMode,
      discountAmount,
      effectiveDiscountPct,
      depositPaid,
      balanceDue,
      itemsBreakdown
    };
  }

  function getClientById(clientId) {
    if (!clientId) return null;
    return state.clients.find((c) => c.id === clientId) || null;
  }

  function getClientStats(client) {
    const linkedProjects = state.projects
      .filter((p) => p.clientId === client.id)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    let totalBought = 0;
    let totalPaidPieces = 0;
    let grossOwed = 0;
    let overpaidPieces = 0;
    let confirmedCount = 0;

    linkedProjects.forEach((p) => {
      const calc = calculatePricing(p);
      const isConfirmed = p.status !== 'Em orçamento' || calc.depositPaid > 0;
      totalPaidPieces += calc.depositPaid;
      if (isConfirmed) {
        confirmedCount++;
        totalBought += calc.finalPrice;
        if (calc.finalPrice > calc.depositPaid + 0.01) {
          grossOwed += calc.finalPrice - calc.depositPaid;
        } else if (calc.depositPaid > calc.finalPrice + 0.01) {
          overpaidPieces += calc.depositPaid - calc.finalPrice;
        }
      }
    });

    const manualCredit = Number(client.creditBalance) || 0;
    const rawNet = (manualCredit + overpaidPieces) - grossOwed;
    const amountOwed = rawNet < -0.04 ? Math.abs(rawNet) : 0;
    const availableCredit = rawNet > 0.04 ? rawNet : 0;

    let status = 'ok';
    if (amountOwed > 0.04) status = 'owed';
    else if (availableCredit > 0.04) status = 'credit';

    return {
      projects: linkedProjects,
      confirmedCount,
      totalBought,
      totalPaidPieces,
      grossOwed,
      manualCredit,
      amountOwed,
      availableCredit,
      status
    };
  }

  async function saveProject(project, trackChange = true) {
    ensureOrderSchema(project);
    project.updatedAt = Date.now();
    await dbPut('projects', project);
    const idx = state.projects.findIndex((p) => p.id === project.id);
    if (idx >= 0) state.projects[idx] = project;
    else state.projects.unshift(project);
    if (trackChange) await markDataChanged();
  }

  async function saveModel(model, trackChange = true) {
    model.updatedAt = Date.now();
    await dbPut('models', model);
    const idx = state.models.findIndex((m) => m.id === model.id);
    if (idx >= 0) state.models[idx] = model;
    else state.models.unshift(model);
    if (trackChange) await markDataChanged();
  }

  async function saveClient(client, trackChange = true) {
    client.updatedAt = Date.now();
    await dbPut('clients', client);
    const idx = state.clients.findIndex((c) => c.id === client.id);
    if (idx >= 0) state.clients[idx] = client;
    else state.clients.unshift(client);
    if (trackChange) await markDataChanged();
  }

  async function saveInventoryItem(item, trackChange = true) {
    item.updatedAt = Date.now();
    await dbPut('inventory', item);
    const idx = state.inventory.findIndex((i) => i.id === item.id);
    if (idx >= 0) state.inventory[idx] = item;
    else state.inventory.unshift(item);
    if (trackChange) await markDataChanged();
  }

  async function saveTransaction(tx, trackChange = true) {
    tx.updatedAt = Date.now();
    await dbPut('transactions', tx);
    const idx = state.transactions.findIndex((t) => t.id === tx.id);
    if (idx >= 0) state.transactions[idx] = tx;
    else state.transactions.unshift(tx);
    if (trackChange) await markDataChanged();
  }

  // =========================================================================
  // 8. MENSAGENS PADRÃO (ORÇAMENTO & COBRANÇA — 1 OU VÁRIAS PEÇAS)
  // =========================================================================
  function getTemplatesByType(type) {
    const all = state.settings.messageTemplates && state.settings.messageTemplates.length > 0
      ? state.settings.messageTemplates
      : DEFAULT_TEMPLATES;
    return all.filter((t) => t.type === type);
  }

  function renderMessageFromTemplate(templateBody, order, includeCare = true) {
    const c = calculatePricing(order);
    const items = getOrderItems(order);
    const firstItem = items[0] || {};
    const linkedClient = getClientById(order.clientId);

    const materialStr = items.length === 1 && firstItem.yarnType
      ? `${firstItem.yarnType}${firstItem.colorLot ? ` (${firstItem.colorLot})` : ''}`
      : '';
    const dimStr = items.length === 1 ? (firstItem.dimensions || '').trim() : '';
    const careBase = (order.careInstructions || firstItem.careInstructions || state.settings.careDefault || '').trim();
    const careText = includeCare ? careBase : '';

    const itemsBulletList = c.itemsBreakdown.map(({ item, calc }) => {
      const qPref = calc.quantity > 1 ? `${calc.quantity}× ` : '';
      const uNote = calc.quantity > 1 ? ` (${formatBRL(calc.unitFinalPrice)}/un)` : '';
      return `• ${qPref}*${item.name}*${uNote}: ${formatBRL(calc.finalPrice)}`;
    }).join('\n');

    const baseName = (order.name || firstItem.name || 'Pedido de Crochê').trim();
    const usesQtdVar = String(templateBody || '').includes('{qtd}');
    const usesItensVar = String(templateBody || '').includes('{itens}');

    let pecaLabel = baseName;
    if (items.length > 1) {
      pecaLabel = usesItensVar
        ? `${baseName} (${c.totalUnits} peças)`
        : `${baseName}\n${itemsBulletList}`;
    } else if (c.totalUnits > 1 && !usesQtdVar) {
      pecaLabel = `${c.totalUnits}× ${firstItem.name || baseName}`;
    }

    const valorLabel = items.length === 1 && c.totalUnits > 1 && !String(templateBody || '').includes('{valor_unit}')
      ? `${formatBRL(c.finalPrice)} (${c.totalUnits}× ${formatBRL(c.unitFinalPrice)})`
      : formatBRL(c.finalPrice);

    const vars = {
      cliente: (order.clientName || (linkedClient ? linkedClient.name : '') || 'cliente').trim(),
      peca: pecaLabel,
      itens: itemsBulletList,
      qtd: `${c.totalUnits} ${c.totalUnits === 1 ? 'unidade' : 'unidades'}`,
      valor_unit: formatBRL(c.unitFinalPrice),
      valor: valorLabel,
      desconto: c.discountAmount > 0.01 ? `${c.effectiveDiscountPct.toFixed(1).replace('.', ',')}% (${formatBRL(c.discountAmount)})` : '',
      sinal: c.depositPaid > 0 ? formatBRL(c.depositPaid) : '',
      saldo: formatBRL(c.balanceDue),
      entrega: order.dueDate ? formatDateBR(order.dueDate) : '',
      material: materialStr,
      dimensoes: dimStr,
      endereco: linkedClient && linkedClient.address ? linkedClient.address.trim() : '',
      pix: (state.settings.pixKey || '').trim(),
      cuidados: careText
    };

    const lines = String(templateBody || '').split('\n');
    const output = [];

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];

      const optionalKeys = ['desconto', 'sinal', 'entrega', 'material', 'dimensoes', 'endereco', 'pix', 'cuidados'];
      const hasEmptyOptional = optionalKeys.some((k) => line.includes(`{${k}}`) && !vars[k]);
      if (hasEmptyOptional) {
        if (line.includes('{cuidados}') && output.length > 0 && /cuidado/i.test(output[output.length - 1])) {
          output.pop();
        }
        continue;
      }

      for (const [k, v] of Object.entries(vars)) {
        line = line.replaceAll(`{${k}}`, v);
      }

      output.push(line);
    }

    return output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // =========================================================================
  // 9. NAVEGAÇÃO & MODAIS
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

  function switchView(view, projectId = null, itemId = null) {
    state.currentView = view;
    if (projectId !== null) {
      state.currentProjectId = projectId;
      state.currentItemId = itemId;
    }

    document.getElementById('viewProjects').classList.toggle('hidden', view !== 'projects');
    document.getElementById('viewDetail').classList.toggle('hidden', view !== 'detail');
    document.getElementById('viewClients').classList.toggle('hidden', view !== 'clients');
    document.getElementById('viewStock').classList.toggle('hidden', view !== 'stock');
    document.getElementById('viewFinance').classList.toggle('hidden', view !== 'finance');
    document.getElementById('viewSettings').classList.toggle('hidden', view !== 'settings');

    const btnBack = document.getElementById('btnBack');
    const btnTopAction = document.getElementById('btnTopAction');
    const topTitle = document.getElementById('topTitle');
    const topStatusBadge = document.getElementById('topStatusBadge');

    if (view === 'detail') {
      const p = getCurrentProject();
      btnBack.classList.remove('hidden');
      btnTopAction.classList.add('hidden');
      topTitle.textContent = p ? p.name : 'Pedido';
      updateTopStatusBadge(p);
      renderDetail();
    } else {
      btnBack.classList.add('hidden');
      if (topStatusBadge) topStatusBadge.classList.add('hidden');
      if (view === 'projects') {
        topTitle.textContent = state.ordersMode === 'catalog'
          ? 'Catálogo'
          : (state.ordersMode === 'agenda'
              ? 'Agenda de Entregas'
              : (state.ordersMode === 'production' ? 'Produção em Lote' : 'Pedidos'));
        btnTopAction.textContent = state.ordersMode === 'catalog' ? '+ Modelo' : '+ Pedido';
        btnTopAction.classList.remove('hidden');
        renderProjectsView();
      } else if (view === 'clients') {
        topTitle.textContent = 'Clientes';
        btnTopAction.textContent = '+ Cliente';
        btnTopAction.classList.remove('hidden');
        renderClientsView();
      } else if (view === 'stock') {
        topTitle.textContent = state.stockMode === 'history' ? 'Histórico de Baixas' : (state.stockMode === 'shopping' ? 'Lista de Compras' : 'Estoque');
        btnTopAction.textContent = state.stockMode === 'shopping' ? '+ Manual' : '+ Produto';
        btnTopAction.classList.toggle('hidden', state.stockMode === 'history');
        renderStockView();
      } else if (view === 'finance') {
        topTitle.textContent = state.financeMode === 'receivables' ? 'Contas a Receber' : (state.financeMode === 'goals' ? 'Metas & Fixos' : 'Financeiro');
        btnTopAction.textContent = state.financeMode === 'goals' ? '+ Custo Fixo' : '+ Lançar';
        btnTopAction.classList.remove('hidden');
        renderFinanceView();
      } else if (view === 'settings') {
        topTitle.textContent = 'Ajustes & Backup';
        btnTopAction.classList.add('hidden');
        renderSettingsView();
      }
    }

    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      const target = btn.dataset.nav;
      btn.classList.toggle('active', target === view || (view === 'detail' && target === 'projects'));
    });

    updateBackupBanner();
    window.scrollTo(0, 0);
  }

  function switchDetailTab(tabName) {
    state.currentDetailTab = tabName;
    document.querySelectorAll('#detailTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    ['timer', 'materials', 'pricing', 'specs', 'recipe'].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== tabName);
    });
    if (tabName === 'materials') renderMaterialsTab();
    if (tabName === 'pricing') renderPricingTab();
    if (tabName === 'specs') {
      const p = getCurrentProject();
      if (p) populateSpecClientSelect(p);
    }
  }

  // =========================================================================
  // 10. RENDERIZAÇÃO: PEDIDOS, AGENDA DE ENTREGAS & CATÁLOGO
  // =========================================================================
  function getDeadlineStats() {
    const today = todayISO();
    const d7 = new Date();
    d7.setDate(d7.getDate() + 7);
    const in7 = `${d7.getFullYear()}-${String(d7.getMonth() + 1).padStart(2, '0')}-${String(d7.getDate()).padStart(2, '0')}`;

    const active = state.projects.filter((p) => p.status !== 'Entregue');
    const overdue = [];
    const dueToday = [];
    const next7 = [];
    const later = [];
    const noDue = [];

    active.forEach((p) => {
      const dd = (p.dueDate || '').slice(0, 10);
      if (!dd) noDue.push(p);
      else if (dd < today) overdue.push(p);
      else if (dd === today) dueToday.push(p);
      else if (dd <= in7) next7.push(p);
      else later.push(p);
    });

    const sortByDue = (a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || ''));
    overdue.sort(sortByDue);
    dueToday.sort(sortByDue);
    next7.sort(sortByDue);
    later.sort(sortByDue);
    noDue.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    return {
      today,
      overdue,
      dueToday,
      next7,
      later,
      noDue,
      urgentCount: overdue.length + dueToday.length + next7.length,
      totalActiveWithDate: overdue.length + dueToday.length + next7.length + later.length
    };
  }

  function daysBetweenISO(isoA, isoB) {
    if (!isoA || !isoB) return 0;
    const a = new Date(isoA + 'T12:00:00');
    const b = new Date(isoB + 'T12:00:00');
    return Math.round((b - a) / (24 * 60 * 60 * 1000));
  }

  async function quickMarkOrderDelivered(order) {
    if (!order || order.status === 'Entregue') return;
    const calc = calculatePricing(order);
    // Muda apenas o status para Entregue — NÃO altera pago, a pagar nem cria lançamento financeiro
    await handleProjectStatusChange(order, 'Entregue', { silentIfNoStockChange: true });
    if (state.currentView === 'projects') {
      renderProjectsView();
    }
    if (calc.balanceDue > 0.04) {
      showToast(`Entregue! Pagamento pendente preservado (falta ${formatBRL(calc.balanceDue)}).`);
    } else {
      showToast(`"${order.name}" marcado como Entregue!`);
    }
  }

  function renderProjectsView() {
    document.querySelectorAll('#ordersModeTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ordermode === state.ordersMode);
    });
    document.getElementById('subviewOrders').classList.toggle('hidden', state.ordersMode !== 'orders');
    document.getElementById('subviewAgenda').classList.toggle('hidden', state.ordersMode !== 'agenda');
    document.getElementById('subviewProduction').classList.toggle('hidden', state.ordersMode !== 'production');
    document.getElementById('subviewCatalog').classList.toggle('hidden', state.ordersMode !== 'catalog');

    const dl = getDeadlineStats();
    const agBadge = document.getElementById('agendaCountBadge');
    if (agBadge) agBadge.textContent = dl.urgentCount > 0 ? dl.urgentCount : dl.totalActiveWithDate;

    const prodBadge = document.getElementById('prodQueueBadge');
    if (prodBadge) prodBadge.textContent = getConsolidatedProductionQueue('active').totalUnits;

    const catBadge = document.getElementById('catalogCountBadge');
    if (catBadge) catBadge.textContent = state.models.length;

    if (state.currentView === 'projects') {
      document.getElementById('topTitle').textContent = state.ordersMode === 'catalog'
        ? 'Catálogo'
        : (state.ordersMode === 'agenda'
            ? 'Agenda de Entregas'
            : (state.ordersMode === 'production' ? 'Produção em Lote' : 'Pedidos'));
      const btnTop = document.getElementById('btnTopAction');
      btnTop.textContent = state.ordersMode === 'catalog' ? '+ Modelo' : '+ Pedido';
      btnTop.classList.remove('hidden');
    }

    if (state.ordersMode === 'agenda') {
      renderAgendaView(dl);
      return;
    }
    if (state.ordersMode === 'production') {
      renderProductionView();
      return;
    }
    if (state.ordersMode === 'catalog') {
      renderCatalogView();
      return;
    }

    // Banner de alertas de prazo no topo de Pedidos
    const dlBanner = document.getElementById('deadlineAlertBanner');
    if (dlBanner) {
      if (dl.urgentCount > 0) {
        const parts = [];
        if (dl.overdue.length > 0) parts.push(`<strong style="color:var(--danger);">🔴 ${dl.overdue.length} atrasado${dl.overdue.length > 1 ? 's' : ''}</strong>`);
        if (dl.dueToday.length > 0) parts.push(`<strong style="color:var(--amber);">🟠 ${dl.dueToday.length} para hoje</strong>`);
        if (dl.next7.length > 0) parts.push(`<strong>📅 ${dl.next7.length} nos próx. 7 dias</strong>`);
        dlBanner.className = `deadline-banner ${dl.overdue.length > 0 ? 'has-overdue' : ''}`;
        dlBanner.innerHTML = `
          <div>⏰ ${parts.join(' · ')}</div>
          <button type="button" class="btn btn-secondary btn-xs" data-go-agenda="1">Ver Agenda ›</button>
        `;
      } else {
        dlBanner.classList.add('hidden');
        dlBanner.innerHTML = '';
      }
    }

    const totalOrders = state.projects.length;
    const inProd = state.projects.filter((p) => p.status === 'Em produção').length;
    const totalPortfolio = state.projects.reduce((acc, p) => acc + calculatePricing(p).finalPrice, 0);

    document.getElementById('dashboardKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${totalOrders}</div>
        <div class="kpi-lbl">Pedidos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${inProd}</div>
        <div class="kpi-lbl">Em produção</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val sage">${formatBRL(totalPortfolio)}</div>
        <div class="kpi-lbl">Valor total</div>
      </div>
    `;

    document.getElementById('statusChips').innerHTML = STATUS_LIST.map((st) => `
      <button class="chip ${state.filterStatus === st ? 'active' : ''}" data-status="${escapeHtml(st)}">
        ${escapeHtml(st)}
      </button>
    `).join('');

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.projects
      .filter((p) => state.filterStatus === 'Todos' || p.status === state.filterStatus)
      .filter((p) => {
        if (!q) return true;
        const linked = getClientById(p.clientId);
        const itemsMatch = getOrderItems(p).some((it) =>
          (it.name || '').toLowerCase().includes(q) ||
          (it.yarnType || '').toLowerCase().includes(q) ||
          (it.colorLot || '').toLowerCase().includes(q)
        );
        return (
          (p.name || '').toLowerCase().includes(q) ||
          (p.clientName || '').toLowerCase().includes(q) ||
          (linked && (linked.name || '').toLowerCase().includes(q)) ||
          itemsMatch
        );
      })
      .sort((a, b) => {
        const aRun = getOrderItems(a).some((it) => Boolean(it.activeSessionStart));
        const bRun = getOrderItems(b).some((it) => Boolean(it.activeSessionStart));
        if (aRun && !bRun) return -1;
        if (!aRun && bRun) return 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    const listEl = document.getElementById('projectsList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.4rem;">🛍️</div>
          <h3>Nenhum pedido encontrado</h3>
          <p>Toque em <strong>+ Pedido</strong> no topo para criar uma encomenda (com 1 ou várias peças) ou abra o <strong>⭐ Catálogo</strong>.</p>
        </div>
      `;
      return;
    }

    const today = dl.today;
    listEl.innerHTML = filtered.map((p) => {
      const calc = calculatePricing(p);
      const items = getOrderItems(p);
      const hikes = checkProjectPriceHikes(p);
      const linked = getClientById(p.clientId);
      const displayClient = linked ? linked.name : p.clientName;
      const cover = getOrderCoverImage(p);
      const isRunning = items.some((it) => Boolean(it.activeSessionStart));
      const dueStr = p.dueDate ? ` · Entrega ${formatDateBR(p.dueDate)}` : '';
      const isOverdue = p.status !== 'Entregue' && p.dueDate && p.dueDate.slice(0, 10) < today;
      const isDueToday = p.status !== 'Entregue' && p.dueDate && p.dueDate.slice(0, 10) === today;

      let itemsSummaryLine = '';
      if (items.length > 1) {
        const previewNames = items.slice(0, 3).map((it) => {
          const iq = getItemQuantity(it);
          return iq > 1 ? `${iq}× ${it.name}` : it.name;
        }).join(' · ');
        const extra = items.length > 3 ? ` +${items.length - 3}` : '';
        itemsSummaryLine = `<div class="item-sub" style="margin-top:3px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">🧶 ${escapeHtml(previewNames)}${extra}</div>`;
      }

      const countPill = items.length > 1
        ? `<span class="status-pill blue">${items.length} itens (${calc.totalUnits} peças)</span>`
        : (calc.totalUnits > 1 ? `<span class="status-pill blue">×${calc.totalUnits} un</span>` : '');

      let payStatusHtml = '';
      if (calc.balanceDue > 0.04) {
        if (p.status === 'Entregue') {
          payStatusHtml = `<span class="status-pill out">⚠️ Falta receber ${formatBRL(calc.balanceDue)}</span>`;
        } else if (calc.depositPaid > 0.04) {
          payStatusHtml = `<span>Pago <strong style="color:var(--sage);">${formatBRL(calc.depositPaid)}</strong> · Falta <strong style="color:var(--primary-dark);">${formatBRL(calc.balanceDue)}</strong></span>`;
        } else if (p.status === 'Em orçamento') {
          payStatusHtml = `<span class="item-sub">Aguardando aprovação</span>`;
        } else {
          payStatusHtml = `<span>A receber: <strong style="color:var(--primary-dark);">${formatBRL(calc.balanceDue)}</strong></span>`;
        }
      } else if (calc.finalPrice > 0.01) {
        payStatusHtml = `<span class="status-pill ok">✓ Quitado (${formatBRL(calc.depositPaid)})</span>`;
      } else {
        payStatusHtml = `<span class="item-sub">Sem valor definido</span>`;
      }

      const quickActionBtn = p.status !== 'Entregue'
        ? `<button type="button" class="btn btn-sage btn-xs" data-quick-deliver="${escapeHtml(p.id)}" title="Marcar como Entregue sem alterar pago/a pagar">✓ Entregue</button>`
        : (calc.balanceDue > 0.04
            ? `<button type="button" class="btn btn-primary btn-xs" data-quick-pay-order="${escapeHtml(p.id)}" title="Registrar pagamento pendente">💰 Receber</button>`
            : '');

      return `
        <div class="project-card-wrap">
          <article class="project-card" data-open-project="${escapeHtml(p.id)}">
            <div class="project-thumb">
              ${cover ? `<img src="${cover}" alt="${escapeHtml(p.name)}" />` : '🧶'}
            </div>
            <div class="project-meta">
              <h3 class="project-name">${escapeHtml(p.name)}</h3>
              <div style="display:flex; gap:5px; flex-wrap:wrap;">
                <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
                ${countPill}
                ${isOverdue ? '<span class="status-pill out">🔴 Atrasado</span>' : ''}
                ${isDueToday ? '<span class="status-pill low">🟠 Hoje</span>' : ''}
                ${isRunning ? '<span class="status-pill" style="background:var(--sage);color:#fff;">● Cronometrando</span>' : ''}
                ${calc.promoSavings > 0.04 ? `<span class="status-pill promo">🏷️ +${formatBRL(calc.promoSavings)} promo</span>` : ''}
                ${hikes.hikes.length > 0 ? '<span class="status-pill up">▲ Material subiu</span>' : ''}
              </div>
              ${itemsSummaryLine}
              <div class="project-stats">
                <span>⏱ <strong>${formatShortDuration(calc.totalMs)}</strong></span>
                <span>💰 <strong>${formatBRL(calc.finalPrice)}</strong></span>
                ${displayClient ? `<span>👤 ${escapeHtml(displayClient)}${escapeHtml(dueStr)}</span>` : (dueStr ? `<span>📅 ${escapeHtml(dueStr.replace(' · ', ''))}</span>` : '')}
              </div>
            </div>
          </article>
          <div class="project-card-footer">
            <div>${payStatusHtml}</div>
            <div>${quickActionBtn}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderAgendaView(dl = getDeadlineStats()) {
    document.getElementById('agendaKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val ${dl.overdue.length > 0 ? 'danger' : 'sage'}">${dl.overdue.length}</div>
        <div class="kpi-lbl">Atrasados</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val" style="color:var(--amber);">${dl.dueToday.length + dl.next7.length}</div>
        <div class="kpi-lbl">Hoje / 7 dias</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${dl.later.length + dl.noDue.length}</div>
        <div class="kpi-lbl">Demais abertos</div>
      </div>
    `;

    document.querySelectorAll('#agendaDisplayTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.agendaview === state.agendaView);
    });
    document.getElementById('agendaList').classList.toggle('hidden', state.agendaView !== 'list');
    document.getElementById('agendaCalendarWrap').classList.toggle('hidden', state.agendaView !== 'calendar');

    if (state.agendaView === 'calendar') {
      renderAgendaCalendarView(dl.today);
      return;
    }

    const groups = [
      { title: '🔴 Atrasados', list: dl.overdue, badgeCls: 'out' },
      { title: '🟠 Entrega Hoje', list: dl.dueToday, badgeCls: 'low' },
      { title: '📅 Próximos 7 dias', list: dl.next7, badgeCls: 'blue' },
      { title: '🗓️ Futuras entregas', list: dl.later, badgeCls: '' },
      { title: '📌 Em aberto sem data definida', list: dl.noDue, badgeCls: '' }
    ].filter((g) => g.list.length > 0);

    const el = document.getElementById('agendaList');
    if (groups.length === 0) {
      el.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">🎉</div>
          <h3>Nenhuma entrega pendente!</h3>
          <p>Todos os pedidos cadastrados já foram marcados como entregues ou ainda não há encomendas abertas.</p>
        </div>
      `;
      return;
    }

    el.innerHTML = groups.map((g) => `
      <div class="card">
        <div class="card-title">
          <span>${g.title}</span>
          <span class="item-sub">${g.list.length} ${g.list.length === 1 ? 'pedido' : 'pedidos'}</span>
        </div>
        ${g.list.map((p) => {
          const calc = calculatePricing(p);
          const linked = getClientById(p.clientId);
          const cli = linked ? linked.name : p.clientName;
          const diffDays = p.dueDate ? daysBetweenISO(dl.today, p.dueDate.slice(0, 10)) : null;
          let dateTag = 'Sem data';
          if (diffDays !== null) {
            if (diffDays < 0) dateTag = `${formatDateBR(p.dueDate)} (${Math.abs(diffDays)}d atraso)`;
            else if (diffDays === 0) dateTag = `${formatDateBR(p.dueDate)} (Hoje)`;
            else if (diffDays === 1) dateTag = `${formatDateBR(p.dueDate)} (Amanhã)`;
            else dateTag = `${formatDateBR(p.dueDate)} (em ${diffDays}d)`;
          }
          return `
            <div class="item-row" style="align-items:flex-start;">
              <div class="item-info" style="cursor:pointer;" data-open-project="${escapeHtml(p.id)}">
                <div class="item-title">
                  ${escapeHtml(p.name)}
                  <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
                </div>
                <div class="item-sub">
                  📅 <strong>${escapeHtml(dateTag)}</strong>${cli ? ` · 👤 ${escapeHtml(cli)}` : ''}
                </div>
                <div class="item-sub">
                  Valor: <strong>${formatBRL(calc.finalPrice)}</strong>${calc.balanceDue > 0.04 ? ` · Falta <strong style="color:var(--primary-dark);">${formatBRL(calc.balanceDue)}</strong>` : ' · ✓ Quitado'}
                </div>
              </div>
              <div class="item-right" style="flex-direction:column; align-items:flex-end; gap:5px;">
                <button type="button" class="btn btn-sage btn-xs" data-quick-deliver="${escapeHtml(p.id)}">✓ Entregue</button>
                <button type="button" class="btn btn-secondary btn-xs" data-open-project="${escapeHtml(p.id)}">Abrir ›</button>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `).join('');
  }

  function renderAgendaCalendarView(today = todayISO()) {
    const year = Number(state.calYear) || new Date().getFullYear();
    const month = Number(state.calMonth);
    const firstDay = new Date(year, month, 1);
    const startWeekday = firstDay.getDay(); // 0=Dom
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();
    const monthName = firstDay.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });

    // Mapeia todos os pedidos com dueDate por YYYY-MM-DD
    const ordersByDate = {};
    state.projects.forEach((p) => {
      const dd = (p.dueDate || '').slice(0, 10);
      if (!dd) return;
      if (!ordersByDate[dd]) ordersByDate[dd] = [];
      ordersByDate[dd].push(p);
    });

    const cells = [];
    // Dias do mês anterior
    for (let i = startWeekday - 1; i >= 0; i--) {
      const dNum = prevMonthDays - i;
      const dt = new Date(year, month - 1, dNum);
      const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      cells.push({ iso, day: dNum, other: true });
    }
    // Dias do mês atual
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      cells.push({ iso, day: d, other: false });
    }
    // Completa a última semana
    let nextD = 1;
    while (cells.length % 7 !== 0) {
      const dt = new Date(year, month + 1, nextD);
      const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      cells.push({ iso, day: nextD, other: true });
      nextD++;
    }

    const calCard = document.getElementById('agendaCalendarCard');
    calCard.innerHTML = `
      <div class="cal-header">
        <button type="button" class="btn btn-secondary btn-xs" data-cal-nav="-1" aria-label="Mês anterior">‹</button>
        <div class="cal-month-title">${escapeHtml(monthName)}</div>
        <div style="display:flex; gap:5px;">
          <button type="button" class="btn btn-secondary btn-xs" data-cal-today="1">Hoje</button>
          <button type="button" class="btn btn-secondary btn-xs" data-cal-nav="1" aria-label="Próximo mês">›</button>
        </div>
      </div>
      <div class="cal-weekdays">
        <div>Dom</div><div>Seg</div><div>Ter</div><div>Qua</div><div>Qui</div><div>Sex</div><div>Sáb</div>
      </div>
      <div class="cal-grid">
        ${cells.map((cell) => {
          const dayOrders = ordersByDate[cell.iso] || [];
          const isToday = cell.iso === today;
          const isSel = cell.iso === state.calSelectedDate;
          const dots = dayOrders.slice(0, 3).map((ord) => {
            let cls = 'upcoming';
            if (ord.status === 'Entregue') cls = 'delivered';
            else if (cell.iso < today) cls = 'overdue';
            else if (cell.iso === today) cls = 'today';
            return `<span class="cal-dot ${cls}"></span>`;
          }).join('');
          const extraPlus = dayOrders.length > 3 ? '<span style="font-size:0.6rem;line-height:1;">+</span>' : '';
          return `
            <button type="button" class="cal-cell ${cell.other ? 'other-month' : ''} ${isToday ? 'is-today' : ''} ${isSel ? 'is-selected' : ''}" data-cal-day="${cell.iso}">
              <span>${cell.day}</span>
              <div class="cal-dots">${dots}${extraPlus}</div>
            </button>
          `;
        }).join('')}
      </div>
      <div class="chart-legend" style="margin:10px 0 0; justify-content:center;">
        <span><span class="legend-dot" style="background:var(--danger);border-radius:50%;"></span>Atrasado</span>
        <span><span class="legend-dot" style="background:var(--amber);border-radius:50%;"></span>Hoje</span>
        <span><span class="legend-dot" style="background:var(--blue);border-radius:50%;"></span>A entregar</span>
        <span><span class="legend-dot" style="background:var(--sage);border-radius:50%;"></span>Entregue</span>
      </div>
    `;

    const selIso = state.calSelectedDate || today;
    const selOrders = ordersByDate[selIso] || [];
    const selBox = document.getElementById('agendaCalSelectedDay');
    selBox.innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>📅 Entregas em ${formatDateBR(selIso)}${selIso === today ? ' (Hoje)' : ''}</span>
          <span class="item-sub">${selOrders.length} ${selOrders.length === 1 ? 'pedido' : 'pedidos'}</span>
        </div>
        ${selOrders.length === 0
          ? '<div class="item-sub">Nenhuma entrega marcada para esta data.</div>'
          : selOrders.map((p) => {
              const calc = calculatePricing(p);
              const linked = getClientById(p.clientId);
              const cli = linked ? linked.name : p.clientName;
              const isDel = p.status === 'Entregue';
              return `
                <div class="item-row" style="align-items:flex-start;">
                  <div class="item-info" style="cursor:pointer;" data-open-project="${escapeHtml(p.id)}">
                    <div class="item-title">
                      ${escapeHtml(p.name)}
                      <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
                    </div>
                    <div class="item-sub">
                      ${cli ? `👤 ${escapeHtml(cli)} · ` : ''}Valor: <strong>${formatBRL(calc.finalPrice)}</strong>${calc.balanceDue > 0.04 ? ` · Falta <strong style="color:var(--primary-dark);">${formatBRL(calc.balanceDue)}</strong>` : ' · ✓ Quitado'}
                    </div>
                  </div>
                  <div class="item-right" style="flex-direction:column; align-items:flex-end; gap:5px;">
                    ${!isDel ? `<button type="button" class="btn btn-sage btn-xs" data-quick-deliver="${escapeHtml(p.id)}">✓ Entregue</button>` : ''}
                    <button type="button" class="btn btn-secondary btn-xs" data-open-project="${escapeHtml(p.id)}">Abrir ›</button>
                  </div>
                </div>
              `;
            }).join('')
        }
      </div>
    `;
  }

  function getConsolidatedProductionQueue(filterKey = state.prodFilter) {
    const allowedStatuses = filterKey === 'with_budget'
      ? ['Em orçamento', 'Aguardando material', 'Em produção', 'Acabamento']
      : (filterKey === 'ready' ? ['Pronta entrega'] : ['Aguardando material', 'Em produção', 'Acabamento']);

    const orders = state.projects.filter((p) => allowedStatuses.includes(p.status));
    const map = {};
    let totalUnits = 0;

    orders.forEach((order) => {
      const linked = getClientById(order.clientId);
      const cliName = linked ? linked.name : (order.clientName || 'Pronta entrega / Avulso');
      getOrderItems(order).forEach((item) => {
        const qty = getItemQuantity(item);
        totalUnits += qty;
        const rawName = (item.name || 'Peça').trim();
        const key = item.modelId ? `mod:${item.modelId}` : `name:${rawName.toLowerCase()}`;
        if (!map[key]) {
          map[key] = {
            key,
            name: rawName,
            totalQty: 0,
            totalMs: 0,
            earliestDue: '',
            entries: []
          };
        }
        map[key].totalQty += qty;
        map[key].totalMs += getItemEffectiveMs(item);
        if (order.dueDate && (!map[key].earliestDue || order.dueDate < map[key].earliestDue)) {
          map[key].earliestDue = order.dueDate;
        }
        map[key].entries.push({
          orderId: order.id,
          orderName: order.name,
          itemId: item.id,
          status: order.status,
          clientName: cliName,
          qty,
          dueDate: order.dueDate || ''
        });
      });
    });

    const groups = Object.values(map).sort((a, b) => {
      if (a.earliestDue && b.earliestDue && a.earliestDue !== b.earliestDue) {
        return a.earliestDue.localeCompare(b.earliestDue);
      }
      if (a.earliestDue && !b.earliestDue) return -1;
      if (!a.earliestDue && b.earliestDue) return 1;
      return b.totalQty - a.totalQty;
    });

    return { groups, totalUnits, orderCount: orders.length };
  }

  function renderProductionView() {
    const qData = getConsolidatedProductionQueue(state.prodFilter);

    document.getElementById('productionKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${qData.totalUnits}</div>
        <div class="kpi-lbl">Peças p/ tecer</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${qData.groups.length}</div>
        <div class="kpi-lbl">Modelos distintos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val sage">${qData.orderCount}</div>
        <div class="kpi-lbl">Pedidos na fila</div>
      </div>
    `;

    document.getElementById('productionFilterChips').innerHTML = PROD_FILTERS.map((f) => `
      <button class="chip ${state.prodFilter === f.key ? 'active' : ''}" data-prod-filter="${f.key}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const el = document.getElementById('productionList');
    if (qData.groups.length === 0) {
      el.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">🧶</div>
          <h3>Fila de produção vazia</h3>
          <p>Quando houver pedidos em <strong>Em produção</strong>, <strong>Aguardando material</strong> ou <strong>Acabamento</strong>, o app soma todas as peças iguais aqui para você produzir em lote.</p>
        </div>
      `;
      return;
    }

    const today = todayISO();
    el.innerHTML = qData.groups.map((g) => {
      const isLate = g.earliestDue && g.earliestDue.slice(0, 10) < today;
      return `
        <div class="card">
          <div class="card-title" style="margin-bottom:8px;">
            <span>🧶 ${escapeHtml(g.name)}</span>
            <span class="status-pill blue" style="font-size:0.82rem; padding:4px 10px;">×${g.totalQty} ${g.totalQty === 1 ? 'peça' : 'peças'}</span>
          </div>
          <div class="item-sub" style="margin-bottom:8px;">
            ${g.earliestDue ? `📅 Prazo mais próximo: <strong style="color:${isLate ? 'var(--danger)' : 'var(--text)'};">${formatDateBR(g.earliestDue)}</strong> · ` : ''}
            ⏱ Tempo acumulado: <strong>${formatShortDuration(g.totalMs)}</strong> · ${g.entries.length} ${g.entries.length === 1 ? 'pedido' : 'pedidos'}
          </div>
          <div style="border-top:1px solid var(--border);">
            ${g.entries.map((en) => `
              <div class="item-row" style="padding:7px 0; cursor:pointer;" data-prod-open-order="${escapeHtml(en.orderId)}" data-prod-open-item="${escapeHtml(en.itemId)}">
                <div class="item-info">
                  <div class="item-title" style="font-size:0.85rem;">
                    <strong>${en.qty}×</strong> · ${escapeHtml(en.orderName)}
                    <span class="status-pill ${slugStatus(en.status)}">${escapeHtml(en.status)}</span>
                  </div>
                  <div class="item-sub">👤 ${escapeHtml(en.clientName)}${en.dueDate ? ` · 📅 ${formatDateBR(en.dueDate)}` : ''}</div>
                </div>
                <span style="color:var(--primary); font-weight:700;">›</span>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }).join('');
  }

  function renderCatalogView() {
    const q = state.catalogSearch.trim().toLowerCase();
    const list = state.models
      .filter((m) => !q || (m.name || '').toLowerCase().includes(q) || (m.notes || '').toLowerCase().includes(q) || (m.yarnType || '').toLowerCase().includes(q))
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

    const listEl = document.getElementById('catalogList');
    if (list.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.4rem;">⭐</div>
          <h3>Seu Catálogo está vazio</h3>
          <p>Toque em <strong>+ Modelo</strong> no topo ou use <strong>⭐ Salvar no Catálogo</strong> dentro de qualquer peça já montada para reutilizar materiais, preço fixo e receita quando quiser.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = list.map((mod) => {
      const ev = evaluateModelPricing(mod);
      const cover = mod.images && mod.images.length > 0 ? mod.images[0].dataUrl : null;
      const modePill = ev.hasFixedPrice
        ? '<span class="status-pill blue">📌 Preço Fixo</span>'
        : '<span class="status-pill">🧮 Fórmula</span>';
      const profitColor = ev.realContribution >= 0 ? 'var(--sage)' : 'var(--danger)';
      const hourlyPart = ev.realHourlyGain !== null ? ` · <strong>${formatBRL(ev.realHourlyGain)}/h</strong>` : '';
      const stockChangeNote = ev.updatedCount > 0
        ? (ev.hasFixedPrice
            ? '<div class="item-sub" style="color:var(--amber);font-weight:600;">⚠️ Material mudou no estoque — confira se o preço fixo compensa</div>'
            : '<div class="item-sub" style="color:var(--blue);font-weight:600;">↻ Preço recalculado pelo estoque atual</div>')
        : '';

      return `
        <div class="stock-card">
          <div class="stock-top">
            <div class="project-thumb" style="width:66px;height:66px;font-size:1.45rem;">
              ${cover ? `<img src="${cover}" alt="${escapeHtml(mod.name)}" />` : '⭐'}
            </div>
            <div class="project-meta">
              <div class="project-name">${escapeHtml(mod.name)}</div>
              <div style="display:flex; gap:5px; flex-wrap:wrap; margin:2px 0 4px;">
                ${modePill}
                <span class="status-pill">📦 ${(mod.materials || []).length} mat.</span>
              </div>
              ${mod.notes ? `<div class="item-sub">${escapeHtml(mod.notes)}</div>` : ''}
              <div class="project-stats" style="margin-top:4px;">
                <span>💰 <strong>${formatBRL(ev.suggestedUnitPrice)}</strong>/un</span>
                <span>⏱ <strong>${formatShortDuration(ev.durationMs)}</strong>/un</span>
              </div>
              <div class="item-sub" style="margin-top:3px;">
                Lucro real: <strong style="color:${profitColor};">${formatBRL(ev.realContribution)}</strong> (${ev.realMarginPct.toFixed(0)}%)${hourlyPart}
                ${ev.hasFixedPrice ? ` · Fórmula: ${formatBRL(ev.formulaUnitPrice)}` : ''}
              </div>
              ${stockChangeNote}
            </div>
          </div>
          <div class="stock-actions">
            <button class="btn btn-sage btn-xs" data-cat-use="${escapeHtml(mod.id)}">+ Criar Pedido</button>
            ${isSalesChannelsEnabled() ? `<button class="btn btn-secondary btn-xs" data-cat-sim="${escapeHtml(mod.id)}">🧮 Canais</button>` : ''}
            <button class="btn btn-secondary btn-xs" data-cat-edit="${escapeHtml(mod.id)}">✏️ Editar</button>
            <button class="btn btn-danger btn-xs" data-cat-del="${escapeHtml(mod.id)}">✕</button>
          </div>
        </div>
      `;
    }).join('');
  }

  // =========================================================================
  // 11. RENDERIZAÇÃO: DETALHE DO PEDIDO & PEÇA SELECIONADA
  // =========================================================================
  function populateManualMatCategorySelect() {
    const sel = document.getElementById('matCategory');
    if (!sel) return;
    const prev = sel.value;
    const cats = getProductCategories();
    sel.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if (prev && cats.includes(prev)) sel.value = prev;
  }

  function populateSpecClientSelect(p) {
    const sel = document.getElementById('specClientId');
    if (!sel) return;
    const sorted = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    sel.innerHTML = `<option value="">— Sem cliente cadastrado (Pronta entrega / Avulso) —</option>` +
      sorted.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}${c.phone ? ` (${escapeHtml(c.phone)})` : ''}</option>`).join('');
    sel.value = p.clientId || '';

    const infoEl = document.getElementById('specLinkedClientInfo');
    const linked = getClientById(p.clientId);
    if (linked) {
      const st = getClientStats(linked);
      let finTxt = '<span class="status-pill ok">Em dia</span>';
      if (st.amountOwed > 0.04) finTxt = `<span class="status-pill out">Deve ${formatBRL(st.amountOwed)}</span>`;
      else if (st.availableCredit > 0.04) finTxt = `<span class="status-pill blue">Saldo/Crédito ${formatBRL(st.availableCredit)}</span>`;

      infoEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div>
            <strong>${escapeHtml(linked.name)}</strong> ${finTxt}
            ${linked.address ? `<div class="item-sub">📍 ${escapeHtml(linked.address)}</div>` : ''}
          </div>
          <button type="button" class="btn btn-secondary btn-xs" id="btnOpenLinkedClientCard">Ver ficha</button>
        </div>
      `;
      infoEl.classList.remove('hidden');
      document.getElementById('btnOpenLinkedClientCard').onclick = () => openClientDetailModal(linked);
    } else if (p.clientName && p.clientName.trim()) {
      infoEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="item-sub">"${escapeHtml(p.clientName)}" ainda não está na aba Clientes.</span>
          <button type="button" class="btn btn-primary btn-xs" id="btnPromoteClientSpec">Cadastrar cliente</button>
        </div>
      `;
      infoEl.classList.remove('hidden');
      document.getElementById('btnPromoteClientSpec').onclick = () => {
        openClientModal({ name: p.clientName.trim(), phone: p.clientPhone || '' }, async (saved) => {
          p.clientId = saved.id;
          p.clientName = saved.name;
          p.clientPhone = saved.phone || '';
          document.getElementById('specClientName').value = p.clientName;
          document.getElementById('specClientPhone').value = p.clientPhone;
          await saveProject(p);
          populateSpecClientSelect(p);
        }, true);
      };
    } else {
      infoEl.classList.add('hidden');
      infoEl.innerHTML = '';
    }
  }

  function updateTopStatusBadge(project) {
    const badge = document.getElementById('topStatusBadge');
    if (!badge) return;
    if (!project || state.currentView !== 'detail') {
      badge.classList.add('hidden');
      return;
    }
    const st = project.status || 'Em produção';
    const abbr = STATUS_ABBR[st] || st.slice(0, 5).toUpperCase();
    badge.textContent = abbr;
    badge.className = `top-status-badge ${slugStatus(st)}`;
    badge.title = `Status: ${st} (toque para alterar)`;
  }

  function openQuickStatusModal() {
    const p = getCurrentProject();
    if (!p) return;
    const statuses = STATUS_LIST.filter((s) => s !== 'Todos');
    openModal(`
      <h3 style="margin:0 0 6px;">Alterar Status do Pedido</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(p.name)}</strong><br />
        Mover para <strong>Em orçamento</strong> devolve automaticamente os materiais baixados ao estoque. Ao sair de <strong>Orçamento</strong>, você escolhe se quer dar baixa em tudo ou manter para baixar aos poucos.
      </p>
      <div style="display:flex; flex-direction:column; gap:8px;">
        ${statuses.map((st) => {
          const isCur = p.status === st;
          const abbr = STATUS_ABBR[st] || st;
          return `
            <button type="button" class="btn ${isCur ? 'btn-primary' : 'btn-secondary'}" style="justify-content:space-between;" data-quick-status="${escapeHtml(st)}">
              <span>${escapeHtml(st)}${isCur ? ' ✓' : ''}</span>
              <span class="top-status-badge ${slugStatus(st)}" style="pointer-events:none;">${escapeHtml(abbr)}</span>
            </button>
          `;
        }).join('')}
      </div>
      <button id="btnCloseQuickStatus" class="btn btn-secondary btn-block" style="margin-top:12px;">Cancelar</button>
    `);

    document.getElementById('btnCloseQuickStatus').onclick = closeModal;
    document.querySelectorAll('[data-quick-status]').forEach((btn) => {
      btn.onclick = async () => {
        const chosen = btn.dataset.quickStatus;
        closeModal();
        if (chosen !== p.status) {
          await handleProjectStatusChange(p, chosen);
        }
      };
    });
  }

  function renderOrderItemsBar(order) {
    const bar = document.getElementById('orderItemsBar');
    if (!bar || !order) return;
    const items = getOrderItems(order);
    const active = getCurrentItem(order);

    bar.innerHTML = items.map((it) => {
      const q = getItemQuantity(it);
      const isAct = active && it.id === active.id;
      const runDot = it.activeSessionStart ? '● ' : '';
      return `
        <button type="button" class="order-item-chip ${isAct ? 'active' : ''}" data-select-item="${escapeHtml(it.id)}">
          ${runDot}${q > 1 ? `${q}× ` : ''}${escapeHtml(it.name || 'Peça')}
        </button>
      `;
    }).join('') + `
      <button type="button" class="order-item-chip add-btn" data-add-order-item="1">+ Peça</button>
    `;
  }

  function updateItemContextBanners(order, item) {
    const items = getOrderItems(order);
    const multi = items.length > 1;
    const q = getItemQuantity(item);
    const itemLabel = `${q > 1 ? `${q}× ` : ''}${item.name || 'Peça'}`;

    const timerCtx = document.getElementById('timerItemContext');
    const matCtx = document.getElementById('matItemContext');
    const recCtx = document.getElementById('recipeItemContext');

    if (timerCtx) {
      if (multi) {
        timerCtx.innerHTML = `<span>Cronometrando: <strong>${escapeHtml(itemLabel)}</strong></span><span>Pedido total: <strong>${formatShortDuration(getProjectTotalMs(order))}</strong></span>`;
        timerCtx.classList.remove('hidden');
      } else {
        timerCtx.classList.add('hidden');
      }
    }
    if (matCtx) {
      if (multi) {
        matCtx.innerHTML = `<span>Materiais de: <strong>${escapeHtml(itemLabel)}</strong></span><span>${items.length} peças no pedido</span>`;
        matCtx.classList.remove('hidden');
      } else {
        matCtx.classList.add('hidden');
      }
    }
    if (recCtx) {
      if (multi) {
        recCtx.innerHTML = `<span>Receita &amp; Fotos de: <strong>${escapeHtml(itemLabel)}</strong></span><span></span>`;
        recCtx.classList.remove('hidden');
      } else {
        recCtx.classList.add('hidden');
      }
    }
  }

  function renderDetail() {
    const order = getCurrentProject();
    if (!order) return switchView('projects');
    const item = getCurrentItem(order);
    if (!item) return switchView('projects');

    document.getElementById('topTitle').textContent = order.name || item.name || 'Pedido';
    updateTopStatusBadge(order);
    renderOrderItemsBar(order);
    updateItemContextBanners(order, item);

    state.selectedStockItemId = null;
    populateManualMatCategorySelect();
    switchDetailTab(state.currentDetailTab);

    // Timer & Counter (da peça selecionada)
    updateTimerDisplay();
    document.getElementById('counterValue').textContent = item.rowCounter || 0;
    renderSessionsList(item);

    // Materiais (da peça selecionada + banner geral do pedido)
    renderMaterialsTab();
    const matDateEl = document.getElementById('matBuyDate');
    if (matDateEl && !matDateEl.value) matDateEl.value = todayISO();
    updateManualFinHint();

    // Pricing (do Pedido inteiro)
    document.getElementById('inpHourlyRate').value = order.hourlyRate ?? state.settings.hourlyRate;
    document.getElementById('inpOverhead').value = order.overheadPercent ?? state.settings.overheadPercent;
    document.getElementById('inpProfitMargin').value = order.profitMargin ?? state.settings.profitMargin;
    document.getElementById('inpSalesFee').value = order.salesFeePercent ?? state.settings.salesFeePercent ?? 0;
    syncPricingDiscountInputs(order);
    renderPricingTab();

    // Specs (Pedido + DNA da Peça selecionada)
    document.getElementById('specName').value = order.name || '';
    document.getElementById('specStatus').value = order.status || 'Em produção';
    document.getElementById('specDueDate').value = order.dueDate || '';
    document.getElementById('specClientName').value = order.clientName || '';
    document.getElementById('specClientPhone').value = order.clientPhone || '';
    populateSpecClientSelect(order);

    const itemsCount = getOrderItems(order).length;
    const dnaTitle = document.getElementById('specDnaTitle');
    if (dnaTitle) {
      dnaTitle.textContent = itemsCount > 1 ? `DNA Técnico — ${item.name}` : 'DNA Técnico da Peça';
    }
    const btnRemItem = document.getElementById('btnRemoveActiveItem');
    if (btnRemItem) btnRemItem.classList.toggle('hidden', itemsCount <= 1);

    document.getElementById('specItemName').value = item.name || '';
    document.getElementById('specNeedle').value = item.needleMm || '';
    document.getElementById('specDifficulty').value = item.difficulty || 'Intermediário';
    document.getElementById('specYarnType').value = item.yarnType || '';
    document.getElementById('specColorLot').value = item.colorLot || '';
    document.getElementById('specGauge').value = item.gauge || '';
    document.getElementById('specFinalWeight').value = item.finalWeightGrams || '';
    document.getElementById('specDimensions').value = item.dimensions || '';

    // Recipe & Photos (da peça selecionada)
    document.getElementById('recipeUrl').value = item.recipeUrl || '';
    document.getElementById('recipeText').value = item.recipeText || '';
    document.getElementById('careInstructions').value = item.careInstructions || order.careInstructions || '';
    renderChecklist(item);
    renderGallery(item);
    updateWakeLockButton();
  }

  function updateTimerDisplay() {
    const running = findRunningTimer();
    const badge = document.getElementById('runningIndicator');
    if (running) {
      badge.classList.remove('hidden');
      badge.dataset.projectId = running.order.id;
      badge.dataset.itemId = running.item.id;
      document.getElementById('runningIndicatorTime').textContent = formatDuration(
        Date.now() - running.item.activeSessionStart
      );
    } else {
      badge.classList.add('hidden');
    }

    if (state.currentView !== 'detail') return;
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    if (!order || !item) return;

    const itemMs = getItemTotalMs(item);
    document.getElementById('timerDisplay').textContent = formatDuration(itemMs);

    const btnToggle = document.getElementById('btnTimerToggle');
    const sub = document.getElementById('timerSessionSub');
    const stretch = document.getElementById('stretchAlert');

    if (item.activeSessionStart) {
      const currentSessionMs = Date.now() - item.activeSessionStart;
      btnToggle.textContent = '⏸ Pausar e Salvar';
      btnToggle.classList.remove('btn-primary');
      btnToggle.classList.add('btn-sage');
      sub.textContent = `Sessão atual: ${formatDuration(currentSessionMs)} (iniciada às ${new Date(item.activeSessionStart).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})`;
      stretch.classList.toggle('hidden', currentSessionMs < 45 * 60 * 1000);
    } else {
      btnToggle.textContent = '▶ Iniciar';
      btnToggle.classList.add('btn-primary');
      btnToggle.classList.remove('btn-sage');
      sub.textContent = 'Cronômetro pausado — pode bloquear a tela quando iniciar';
      stretch.classList.add('hidden');
    }

    if (state.currentDetailTab === 'pricing') {
      renderPricingHeroOnly();
    }
  }

  function renderSessionsList(item) {
    const sessions = [...((item && item.sessions) || [])].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
    document.getElementById('sessionsCount').textContent = `${sessions.length} ${sessions.length === 1 ? 'sessão' : 'sessões'}`;
    const container = document.getElementById('sessionsList');

    if (sessions.length === 0) {
      container.innerHTML = '<div class="item-sub">Nenhuma sessão registrada ainda nesta peça. Aperte Iniciar para cronometrar!</div>';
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
          <button class="btn btn-secondary btn-xs" data-edit-session="${escapeHtml(s.id)}" title="Editar sessão">✏️</button>
          <button class="btn btn-danger btn-xs" data-del-session="${escapeHtml(s.id)}" title="Remover">✕</button>
        </div>
      </div>
    `).join('');
  }

  function renderReajusteBanner(elId, order) {
    const el = document.getElementById(elId);
    const { hikes, totalDiff } = checkProjectPriceHikes(order);
    if (hikes.length === 0) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    const names = [...new Set(hikes.map((h) => h.stockItem.name))].slice(0, 2).join(', ');
    const extra = hikes.length > 2 ? ` e +${hikes.length - 2}` : '';
    el.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:8px;">
        <div>
          <strong>⚠️ Material reajustado no estoque!</strong><br />
          ${escapeHtml(names)}${extra} teve aumento no valor comum. Para novos orçamentos, a reposição acrescenta <strong>+${formatBRL(totalDiff)}</strong> no custo.
        </div>
        <div>
          <button class="btn btn-amber btn-xs" data-apply-replacement="1">Atualizar orçamento pelo valor atual</button>
        </div>
      </div>
    `;
    el.classList.remove('hidden');
  }

  function getMaterialQty(mat) {
    return mat.mode === 'weight' ? (Number(mat.usedWeightGrams ?? mat.qty) || 0) : (Number(mat.qty) || 0);
  }

  function getMaterialTotalQty(mat, item) {
    return Number((getMaterialQty(mat) * getItemQuantity(item)).toFixed(4));
  }

  function getMaterialDeductedQty(mat, item = null) {
    if (!mat || !mat.stockItemId) return 0;
    if (Array.isArray(mat.allocations) && mat.allocations.length > 0) {
      return mat.allocations.reduce((s, a) => s + (Number(a.qty) || 0), 0);
    }
    return mat.deductedFromStock ? (item ? getMaterialTotalQty(mat, item) : getMaterialQty(mat)) : 0;
  }

  function getMaterialShortfallQty(mat, item = null) {
    if (!mat || !mat.stockItemId) return 0;
    const total = item ? getMaterialTotalQty(mat, item) : getMaterialQty(mat);
    const deducted = getMaterialDeductedQty(mat, item);
    const rem = Math.max(0, Number((total - deducted).toFixed(4)));
    return rem > 0.0001 ? rem : 0;
  }

  // Retorna lista de { item, mat } em TODAS as peças do Pedido
  function getPendingStockMaterials(order) {
    const out = [];
    for (const item of getOrderItems(order)) {
      for (const mat of (item.materials || [])) {
        if (mat.stockItemId && getMaterialShortfallQty(mat, item) > 0.0001) {
          out.push({ item, mat });
        }
      }
    }
    return out;
  }

  function getDeductedStockMaterials(order) {
    const out = [];
    for (const item of getOrderItems(order)) {
      for (const mat of (item.materials || [])) {
        if (mat.stockItemId && getMaterialDeductedQty(mat, item) > 0.0001) {
          out.push({ item, mat });
        }
      }
    }
    return out;
  }

  function renderPendingDeductBanner(order) {
    const el = document.getElementById('pendingDeductBanner');
    if (!el) return;
    const pending = getPendingStockMaterials(order);
    const deducted = getDeductedStockMaterials(order);

    if (order.status === 'Em orçamento') {
      if (deducted.length > 0) {
        el.innerHTML = `
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div>
              <strong>↩ Pedido em Orçamento com ${deducted.length} ${deducted.length === 1 ? 'material baixado' : 'materiais baixados'}</strong><br />
              Toque abaixo para devolver tudo ao estoque e deixar sem baixa.
            </div>
            <div>
              <button class="btn btn-amber btn-xs" data-revert-all-deducted="1">↩ Estornar materiais para o estoque (${deducted.length})</button>
            </div>
          </div>
        `;
        el.classList.remove('hidden');
        return;
      }
      if (pending.length > 0) {
        el.innerHTML = `
          <div>
            <strong>📋 Pedido em Orçamento (${pending.length} ${pending.length === 1 ? 'material' : 'materiais'} sem baixa)</strong><br />
            Ao mudar para outro status, o app perguntará se você quer dar baixa em tudo automaticamente ou manter para ir baixando aos poucos.
          </div>
        `;
        el.classList.remove('hidden');
        return;
      }
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    if (pending.length === 0) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    el.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:8px;">
        <div>
          <strong>📦 ${pending.length} ${pending.length === 1 ? 'material do estoque sem baixa neste pedido' : 'materiais do estoque sem baixa neste pedido'}</strong><br />
          Você pode dar baixa em tudo agora ou baixar item por item conforme for comprando (botão <em>⬇ Baixar</em> em cada material).
        </div>
        <div>
          <button class="btn btn-sage btn-xs" data-deduct-all-pending="1">⬇ Dar baixa em tudo (${pending.length})</button>
        </div>
      </div>
    `;
    el.classList.remove('hidden');
  }

  function updateManualFinHint() {
    const hintEl = document.getElementById('manualFinHint');
    if (!hintEl) return;
    const mode = document.getElementById('matMode').value;
    const launchFin = document.getElementById('chkManualLaunchFin').checked;
    const saveStock = document.getElementById('chkManualSaveStock').checked;

    const finRow = document.getElementById('manualFinRow');
    if (finRow) finRow.classList.toggle('hidden', !launchFin && !saveStock);

    if (mode === 'weight') {
      const packW = Number(document.getElementById('matPackWeight').value) || 0;
      const packP = Number(document.getElementById('matPackPrice').value) || 0;
      const usedG = Number(document.getElementById('matUsedGrams').value) || 0;
      const usedCost = packW > 0 && usedG > 0 ? (packP / packW) * usedG : 0;
      const leftover = Math.max(0, packW - usedG);

      if (saveStock && packW > 0 && packP > 0) {
        hintEl.innerHTML = `📦 Vai cadastrar o novelo no Estoque com sobra de <strong>${formatQty(leftover, 'g')}</strong>` +
          (launchFin ? ` e lançar o novelo fechado (<strong>${formatBRL(packP)}</strong>) no Financeiro.` : '.');
      } else if (launchFin && usedCost > 0) {
        hintEl.innerHTML = `💰 Vai lançar <strong>${formatBRL(usedCost)}</strong> no Financeiro como compra avulsa.`;
      } else if (saveStock) {
        hintEl.textContent = '📦 O material também será salvo no seu Estoque com o saldo restante.';
      } else if (launchFin) {
        hintEl.textContent = '💰 O valor deste item avulso será registrado no Financeiro.';
      } else {
        hintEl.textContent = 'Apenas no cálculo da peça (sem lançar no Financeiro nem no Estoque).';
      }
    } else {
      const qty = Number(document.getElementById('matQty').value) || 0;
      const unitP = Number(document.getElementById('matUnitPrice').value) || 0;
      const tot = qty * unitP;
      if (saveStock && tot > 0) {
        hintEl.innerHTML = `📦 Vai cadastrar no Estoque (já baixando ${qty} un usadas)` +
          (launchFin ? ` e lançar <strong>${formatBRL(tot)}</strong> no Financeiro.` : '.');
      } else if (launchFin && tot > 0) {
        hintEl.innerHTML = `💰 Vai lançar <strong>${formatBRL(tot)}</strong> no Financeiro como compra avulsa.`;
      } else if (saveStock) {
        hintEl.textContent = '📦 O item também será cadastrado no seu Estoque.';
      } else if (launchFin) {
        hintEl.textContent = '💰 O valor deste item avulso será registrado no Financeiro.';
      } else {
        hintEl.textContent = 'Apenas no cálculo da peça (sem lançar no Financeiro nem no Estoque).';
      }
    }
  }

  function renderMaterialsTab() {
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    if (!order || !item) return;

    populateManualMatCategorySelect();
    const matDateEl = document.getElementById('matBuyDate');
    if (matDateEl && !matDateEl.value) matDateEl.value = todayISO();
    updateManualFinHint();

    renderReajusteBanner('matReajusteAlert', order);
    renderPendingDeductBanner(order);
    renderSelectedStockBox();

    const iQty = getItemQuantity(item);
    const mats = item.materials || [];
    const totalQuote = mats.reduce((acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0) * iQty, 0);
    document.getElementById('materialsTotalBadge').textContent = iQty > 1
      ? `${formatBRL(totalQuote)} (×${iQty})`
      : formatBRL(totalQuote);

    const listEl = document.getElementById('materialsList');
    if (mats.length === 0) {
      listEl.innerHTML = '<div class="item-sub">Nenhum material adicionado nesta peça. Cadastre os materiais para 1 unidade — se a quantidade for maior, o app multiplica tudo automaticamente!</div>';
      return;
    }

    listEl.innerHTML = mats.map((m) => {
      const unitQtyVal = getMaterialQty(m);
      const totalQtyVal = getMaterialTotalQty(m, item);
      const unitT = m.mode === 'weight' ? 'g' : 'un';
      let detail = iQty > 1
        ? `${formatQty(unitQtyVal, unitT)}/un × ${iQty} = ${formatQty(totalQtyVal, unitT)}`
        : (m.mode === 'weight' ? `${unitQtyVal}g usados` : `${unitQtyVal} un`);
      const deductedQty = getMaterialDeductedQty(m, item);
      const shortfallQty = getMaterialShortfallQty(m, item);
      const isPartial = Boolean(m.stockItemId && deductedQty > 0.0001 && shortfallQty > 0.0001);

      if (m.stockItemId) {
        if (isPartial) {
          detail += ` · Parcial: baixado ${formatQty(deductedQty, unitT)}`;
        } else if (shortfallQty <= 0.0001) {
          detail += ' · Baixado do estoque (PEPS)';
        } else {
          detail += ' · Estoque (sem baixa)';
        }
      } else {
        if (m.mode === 'weight' && m.totalWeightGrams) {
          detail += ` (novelo ${m.totalWeightGrams}g por ${formatBRL(m.unitPrice)})`;
        } else if (m.unitPrice) {
          detail += ` × ${formatBRL(m.unitPrice)}`;
        }
        detail += m.financeTxId ? ' · 💰 No Financeiro' : ' · Avulso';
      }

      const realC = (Number(m.totalCost) || 0) * iQty;
      const quoteC = (Number(m.quoteCost ?? m.totalCost) || 0) * iQty;
      const diff = quoteC - realC;
      let extraLine = '';
      if (isPartial) {
        extraLine += `<div class="item-sub" style="color:var(--amber);font-weight:700;">⚠️ Falta baixar ${formatQty(shortfallQty, unitT)} do estoque</div>`;
      }
      if (diff > 0.04) {
        extraLine += `<div class="item-sub" style="color:var(--purple);font-weight:600;">🏷️ Promoção/Orçamento: pago ${formatBRL(realC)} · orçado ${formatBRL(quoteC)} (ganho extra +${formatBRL(diff)})</div>`;
      } else if (diff < -0.04) {
        extraLine += `<div class="item-sub" style="color:var(--amber);">Custo real PEPS: ${formatBRL(realC)} · Orçamento: ${formatBRL(quoteC)}</div>`;
      }

      const actionBtns = [];
      if (m.stockItemId && shortfallQty > 0.0001) {
        actionBtns.push(`<button class="btn btn-sage btn-xs" data-deduct-mat="${escapeHtml(m.id)}" title="Subtrair do estoque agora">${isPartial ? `⬇ Completar (${formatQty(shortfallQty, unitT)})` : '⬇ Baixar'}</button>`);
      }
      if (!m.stockItemId) {
        actionBtns.push(`<button class="btn btn-secondary btn-xs" data-promote-mat="${escapeHtml(m.id)}" title="Cadastrar este material no Estoque">📦 → Estoque</button>`);
        if (!m.financeTxId) {
          actionBtns.push(`<button class="btn btn-secondary btn-xs" data-fin-mat="${escapeHtml(m.id)}" title="Lançar compra no Financeiro">💰 → Fin.</button>`);
        }
      }

      return `
        <div class="item-row" style="align-items:flex-start;">
          <div class="item-info">
            <div class="item-title">${escapeHtml(m.name)} <span class="status-pill">${escapeHtml(m.category)}</span></div>
            <div class="item-sub">${escapeHtml(detail)}</div>
            ${extraLine}
            ${actionBtns.length > 0 ? `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">${actionBtns.join('')}</div>` : ''}
          </div>
          <div class="item-right">
            <strong>${formatBRL(quoteC)}</strong>
            <button class="btn btn-secondary btn-xs" data-edit-mat="${escapeHtml(m.id)}" title="Editar material">✏️</button>
            <button class="btn btn-danger btn-xs" data-del-mat="${escapeHtml(m.id)}" title="Remover material">✕</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderSelectedStockBox() {
    const box = document.getElementById('selectedStockBox');
    const manualBox = document.getElementById('manualMaterialBox');
    if (!state.selectedStockItemId) {
      box.classList.add('hidden');
      manualBox.classList.remove('hidden');
      return;
    }

    const item = state.inventory.find((i) => i.id === state.selectedStockItemId);
    if (!item) {
      state.selectedStockItemId = null;
      box.classList.add('hidden');
      manualBox.classList.remove('hidden');
      return;
    }

    const order = getCurrentProject();
    const curPiece = getCurrentItem(order);
    const isBudget = Boolean(order && order.status === 'Em orçamento');
    const chkDeduct = document.getElementById('chkDeductStock');
    const budgetNote = document.getElementById('selStockBudgetNote');
    chkDeduct.checked = !isBudget;
    if (isBudget) {
      budgetNote.textContent = 'Desmarcado automaticamente porque o pedido está "Em orçamento". Você poderá dar baixa depois que a cliente aprovar.';
      budgetNote.classList.remove('hidden');
    } else {
      budgetNote.classList.add('hidden');
      budgetNote.textContent = '';
    }

    const stats = getStockStats(item);
    box.classList.remove('hidden');
    manualBox.classList.add('hidden');

    document.getElementById('selStockTitle').textContent = item.colorLot
      ? `${item.name} (${item.colorLot})`
      : item.name;
    let priceInfo = `Valor orçamento: <strong>${formatUnitCost(stats.latestRegularUnitPrice, item.unitType)}</strong>`;
    if (stats.isLatestPromo) {
      priceInfo += ` · Pago promo: <strong>${formatUnitCost(stats.latestUnitPrice, item.unitType)}</strong>`;
    }
    document.getElementById('selStockInfo').innerHTML =
      `Saldo: <strong>${formatQty(stats.totalRemaining, item.unitType)}</strong> · ${priceInfo}` +
      (stats.status === 'out' ? ' · <span style="color:var(--danger);font-weight:700;">EM FALTA</span>' : '');
    const iQty = curPiece ? getItemQuantity(curPiece) : 1;
    document.getElementById('selStockUseLabel').textContent = item.unitType === 'g'
      ? (iQty > 1 ? `Gramas usadas em 1 unidade (g) — será multiplicado × ${iQty}` : 'Gramas usadas nesta peça (g)')
      : (iQty > 1 ? `Unidades usadas em 1 peça — será multiplicado × ${iQty}` : 'Unidades usadas nesta peça');

    updateStockUsePreview();
  }

  function updateStockUsePreview() {
    const item = state.inventory.find((i) => i.id === state.selectedStockItemId);
    const previewEl = document.getElementById('selStockPreviewCost');
    if (!item) return;

    const order = getCurrentProject();
    const curPiece = getCurrentItem(order);
    const iQty = curPiece ? getItemQuantity(curPiece) : 1;
    const perUnitQty = Number(document.getElementById('selStockUseQty').value) || 0;
    if (perUnitQty <= 0) {
      previewEl.textContent = 'Informe a quantidade para 1 unidade para ver o custo real e o valor de orçamento.';
      return;
    }

    const totalNeed = Number((perUnitQty * iQty).toFixed(4));
    const sim = simulateFifoConsumption(item, totalNeed);
    let txt = iQty > 1
      ? `Total p/ ${iQty} peças (${formatQty(totalNeed, item.unitType)}): <strong>${formatBRL(sim.regularCost)}</strong> (${formatBRL(sim.regularCost / iQty)}/un)`
      : `Orçamento cliente: <strong>${formatBRL(sim.regularCost)}</strong>`;
    if (sim.promoSavings > 0.04) {
      txt += ` · Custo real pago: <strong>${formatBRL(sim.realCost)}</strong> · <span style="color:var(--purple);font-weight:700;">🏷️ +${formatBRL(sim.promoSavings)} lucro da promoção</span>`;
    } else if (Math.abs(sim.replacementCost - sim.regularCost) > 0.04) {
      txt += ` · Preço reposição atual: <strong>${formatBRL(sim.replacementCost)}</strong>`;
    }
    if (sim.shortfallQty > 0) {
      txt += `<br /><span style="color:var(--amber);">⚠️ Faltam ${formatQty(sim.shortfallQty, item.unitType)} no estoque — diferença calculada pelo último lote.</span>`;
    }
    previewEl.innerHTML = txt;
  }

  function syncPricingDiscountInputs(p, skipField = '') {
    const c = calculatePricing(p);
    const inpDisc = document.getElementById('inpDiscountPercent');
    const inpOver = document.getElementById('inpSalePriceOverride');
    const btnReset = document.getElementById('btnResetPriceOverride');
    const fbRow = document.getElementById('discountFeedbackRow');

    if (inpDisc && skipField !== 'discount') {
      if (c.discountMode === 'percent' && (Number(p.discountPercent) || 0) > 0) {
        inpDisc.value = Number(p.discountPercent);
      } else if (c.hasOverride && c.effectiveDiscountPct > 0.05) {
        inpDisc.value = Number(c.effectiveDiscountPct.toFixed(1));
      } else {
        inpDisc.value = '';
      }
    }

    if (inpOver && skipField !== 'override') {
      if (c.discountMode === 'percent' && (Number(p.discountPercent) || 0) > 0) {
        inpOver.value = c.finalPrice.toFixed(2);
      } else if ((Number(p.salePriceOverride) || 0) > 0) {
        inpOver.value = Number(p.salePriceOverride);
      } else {
        inpOver.value = '';
      }
    }

    if (btnReset) {
      btnReset.classList.toggle('hidden', !c.hasOverride);
    }

    if (fbRow) {
      if (c.hasOverride && c.discountAmount > 0.01) {
        fbRow.innerHTML = `<span style="color:var(--primary-dark);font-weight:600;">🏷️ Desconto de ${c.effectiveDiscountPct.toFixed(1).replace('.', ',')}% (−${formatBRL(c.discountAmount)}) sobre o sugerido (${formatBRL(c.suggestedPrice)})</span>`;
      } else if (c.hasOverride && c.discountAmount < -0.01) {
        fbRow.innerHTML = `<span style="color:var(--sage);font-weight:600;">📈 Acréscimo de +${Math.abs(c.effectiveDiscountPct).toFixed(1).replace('.', ',')}% (+${formatBRL(Math.abs(c.discountAmount))}) sobre o sugerido (${formatBRL(c.suggestedPrice)})</span>`;
      } else {
        fbRow.textContent = `Usando o preço sugerido (${formatBRL(c.suggestedPrice)}) sem desconto.`;
      }
    }
  }

  function renderOrderItemsPricingList(order, c) {
    const listEl = document.getElementById('orderItemsPricingList');
    const titleEl = document.getElementById('orderItemsSummaryTitle');
    if (!listEl) return;

    const active = getCurrentItem(order);
    if (titleEl) {
      titleEl.textContent = c.itemCount > 1
        ? `Peças do Pedido (${c.itemCount} itens · ${c.totalUnits} un)`
        : 'Peça & Preço Unitário';
    }

    listEl.innerHTML = c.itemsBreakdown.map(({ item, calc }) => {
      const isAct = active && item.id === active.id;
      const modePill = calc.hasFixedPrice
        ? '<span class="status-pill blue">📌 Fixo</span>'
        : '<span class="status-pill">🧮 Fórmula</span>';
      const profitColor = calc.finalRealContribution >= 0 ? 'var(--sage)' : 'var(--danger)';
      const hourlyTxt = calc.finalRealHourlyGain !== null ? ` · ${formatBRL(calc.finalRealHourlyGain)}/h` : '';
      const priceMain = calc.quantity > 1
        ? `<strong>${formatBRL(calc.unitFinalPrice)}</strong>/un × ${calc.quantity} = <strong>${formatBRL(calc.finalPrice)}</strong>`
        : `<strong>${formatBRL(calc.finalPrice)}</strong> · ⏱ ${formatShortDuration(calc.totalMs)}`;
      const profitLine = `Lucro real: <strong style="color:${profitColor};">${formatBRL(calc.finalRealContribution)}</strong> (${calc.finalRealMarginPct.toFixed(0)}%)${hourlyTxt}`;

      return `
        <div class="order-item-price-card ${isAct && c.itemCount > 1 ? 'active-focus' : ''}">
          <div class="order-item-price-top">
            <div style="min-width:0; flex:1; cursor:pointer;" data-focus-item="${escapeHtml(item.id)}">
              <div class="item-title" style="font-size:0.88rem; display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(item.name || 'Peça')}</span>
                ${modePill}
              </div>
              <div class="item-sub">${priceMain}</div>
            </div>
            <div class="qty-stepper">
              <button type="button" class="btn btn-secondary" data-item-qty-dec="${escapeHtml(item.id)}" aria-label="Diminuir">−</button>
              <input type="number" min="1" step="1" value="${calc.quantity}" data-item-qty-inp="${escapeHtml(item.id)}" />
              <button type="button" class="btn btn-primary" data-item-qty-inc="${escapeHtml(item.id)}" aria-label="Aumentar">+</button>
            </div>
          </div>
          <div class="order-item-price-bottom">
            <div class="item-sub" style="min-width:0; flex:1;">
              ${profitLine}${calc.hasFixedPrice ? ` <span style="opacity:0.8;">(fórm. ${formatBRL(calc.unitFormulaPrice)}/un)</span>` : ''}
            </div>
            <button type="button" class="btn btn-secondary btn-xs" data-edit-item-price="${escapeHtml(item.id)}" title="Definir ou alterar preço unitário desta peça">
              💲 ${calc.hasFixedPrice ? 'Editar fixo' : 'Preço/un'}
            </button>
          </div>
        </div>
      `;
    }).join('');

    const timeModeRow = document.getElementById('qtyTimeModeRow');
    if (timeModeRow && active) {
      const activeEntry = c.itemsBreakdown.find((x) => x.item.id === active.id);
      const aCalc = activeEntry ? activeEntry.calc : null;
      if (aCalc && aCalc.quantity > 1) {
        timeModeRow.classList.remove('hidden');
        document.getElementById('chkTimePerUnit').checked = aCalc.timeMode !== 'total';
        const piecePrefix = c.itemCount > 1 ? `[${active.name}] ` : '';
        document.getElementById('lblTimePerUnit').textContent = aCalc.timeMode !== 'total'
          ? `${piecePrefix}Tempo (${formatShortDuration(aCalc.rawMs)}) é de 1 un → total ${formatShortDuration(aCalc.totalMs)}`
          : `${piecePrefix}Tempo (${formatShortDuration(aCalc.rawMs)}) já é das ${aCalc.quantity} un juntas`;
      } else {
        timeModeRow.classList.add('hidden');
      }
    }
  }

  function openEditItemPriceModal(order, pieceItem) {
    if (!order || !pieceItem) return;
    const qty = getItemQuantity(pieceItem);
    const baseCalc = calculateItemPricing(order, pieceItem);
    const salesFeePct = Math.min(90, Math.max(0, Number(order.salesFeePercent) || 0));

    openModal(`
      <h3 style="margin:0 0 4px;">💲 Preço Unitário — ${escapeHtml(pieceItem.name)}</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Quantidade no pedido: <strong>×${qty}</strong> · Tempo: <strong>${formatShortDuration(baseCalc.totalMs)}</strong>
      </p>

      <div style="background:var(--surface-soft); border-radius:12px; padding:10px 12px; margin-bottom:12px; font-size:0.83rem;">
        <div>Custo real de materiais: <strong>${formatBRL(baseCalc.unitRealMaterialsCost)}/un</strong> ${qty > 1 ? `(${formatBRL(baseCalc.realMaterialsCost)} total)` : ''}</div>
        <div style="margin-top:3px;">Cálculo automático pela fórmula: <strong>${formatBRL(baseCalc.unitFormulaPrice)}/un</strong> ${qty > 1 ? `(${formatBRL(baseCalc.formulaPrice)} total)` : ''}</div>
      </div>

      <div class="form-group">
        <label for="edItemFixedPrice">Preço fixo de venda desta peça (R$ / unidade)</label>
        <input id="edItemFixedPrice" type="number" step="0.5" min="0" value="${baseCalc.hasFixedPrice ? baseCalc.fixedUnitPrice.toFixed(2) : ''}" placeholder="Vazio = usar cálculo automático" autofocus />
        <div class="item-sub" style="margin-top:4px;">Ao fixar o preço, ganhar velocidade no crochê aumenta seu lucro e ganho/hora sem baixar o valor cobrado.</div>
      </div>

      <div id="edItemProfitPreview" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:12px; padding:10px 12px; margin-bottom:12px; font-size:0.83rem;"></div>

      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button id="btnUseAutoFormulaItem" type="button" class="btn btn-secondary" style="flex:1;">Usar fórmula</button>
        <button id="btnSaveItemPrice" type="button" class="btn btn-sage" style="flex:1;">Salvar preço</button>
      </div>
    `);

    const updatePreview = () => {
      const raw = document.getElementById('edItemFixedPrice').value.trim();
      const val = raw !== '' ? Math.max(0, Number(raw) || 0) : 0;
      const isFix = val > 0.0001;
      const unitP = isFix ? val : baseCalc.unitFormulaPrice;
      const totP = unitP * qty;
      const fee = totP * (salesFeePct / 100);
      const contrib = totP - fee - baseCalc.realMaterialsCost;
      const margin = totP > 0.001 ? (contrib / totP) * 100 : 0;
      const hourly = baseCalc.hours > 0.001 ? contrib / baseCalc.hours : null;

      const box = document.getElementById('edItemProfitPreview');
      const warnLow = contrib < 0
        ? '<div style="color:var(--danger);font-weight:700;margin-top:4px;">⚠️ Atenção: abaixo do custo real de materiais!</div>'
        : '';

      box.innerHTML = `
        <div><strong>${isFix ? '📌 Preço Fixo' : '🧮 Cálculo Automático'}:</strong> ${formatBRL(unitP)}/un ${qty > 1 ? `× ${qty} = <strong>${formatBRL(totP)}</strong>` : ''}</div>
        <div style="margin-top:4px;">📈 <strong>Lucro real${salesFeePct > 0 ? ' (após mat. e taxa)' : ' (após materiais)'}:</strong> <strong style="color:${contrib >= 0 ? 'var(--sage-dark)' : 'var(--danger)'};">${formatBRL(contrib)}</strong> (${margin.toFixed(1).replace('.', ',')}%)${qty > 1 ? ` · ${formatBRL(contrib / qty)}/un` : ''}</div>
        ${hourly !== null ? `<div style="margin-top:3px;">⏱ <strong>Ganho real por hora:</strong> ${formatBRL(hourly)}/h</div>` : ''}
        ${warnLow}
      `;
    };

    updatePreview();
    document.getElementById('edItemFixedPrice').oninput = updatePreview;

    document.getElementById('btnUseAutoFormulaItem').onclick = async () => {
      pieceItem.fixedUnitPrice = 0;
      await saveProject(order);
      closeModal();
      renderPricingTab();
      showToast(`"${pieceItem.name}" voltou para o cálculo automático.`);
    };

    document.getElementById('btnSaveItemPrice').onclick = async () => {
      const raw = document.getElementById('edItemFixedPrice').value.trim();
      const val = raw !== '' ? Math.max(0, Number(raw) || 0) : 0;
      pieceItem.fixedUnitPrice = val > 0 ? Number(val.toFixed(2)) : 0;
      await saveProject(order);
      closeModal();
      renderPricingTab();
      showToast(pieceItem.fixedUnitPrice > 0
        ? `Preço fixo de "${pieceItem.name}": ${formatBRL(pieceItem.fixedUnitPrice)}/un`
        : `"${pieceItem.name}" voltou para o cálculo automático.`);
    };
  }

  function renderPricingHeroOnly() {
    const order = getCurrentProject();
    if (!order) return;
    const c = calculatePricing(order);

    let heroLabel;
    if (c.hasOverride && c.discountAmount > 0.01) {
      heroLabel = `Total c/ Desconto (Base: ${formatBRL(c.suggestedPrice)})`;
    } else if (c.hasOverride) {
      heroLabel = `Valor Final Fechado (Base: ${formatBRL(c.suggestedPrice)})`;
    } else if (c.allItemsFixed) {
      heroLabel = c.itemCount > 1
        ? `Total Preço Fixo (${c.itemCount} itens · ${c.totalUnits} peças)`
        : (c.totalUnits > 1 ? `Preço Fixo (${c.totalUnits} un · ${formatBRL(c.unitFinalPrice)} / un)` : 'Preço Fixo de Venda');
    } else {
      heroLabel = c.itemCount > 1
        ? `Total do Pedido (${c.itemCount} itens · ${c.totalUnits} peças)`
        : (c.totalUnits > 1 ? `Preço Total (${c.totalUnits} un · ${formatBRL(c.unitFinalPrice)} / un)` : 'Preço de Venda Sugerido');
    }

    document.getElementById('priceHeroLabel').textContent = heroLabel;
    document.getElementById('priceSuggested').textContent = formatBRL(c.finalPrice);

    if (c.allItemsFixed) {
      document.getElementById('priceBreakdown').innerHTML = `
        <div>Custo real mat.${c.totalUnits > 1 ? ` (${c.totalUnits} un)` : ''}: <strong>${formatBRL(c.realMaterialsCost)}</strong></div>
        <div>Tempo registrado: <strong>${formatShortDuration(c.totalMs)}</strong></div>
        <div>Lucro real (${c.realContributionMarginPct.toFixed(0)}%): <strong>${formatBRL(c.realContributionTotal)}</strong></div>
        <div>Ganho/hora real: <strong>${c.realHourlyGain !== null ? `${formatBRL(c.realHourlyGain)}/h` : '—'}</strong></div>
        ${c.salesFeePct > 0 ? `<div style="grid-column:1/-1;">Taxa venda/cartão (${c.salesFeePct}%): <strong>${formatBRL(c.salesFeeAmount)}</strong> · Líquido recebido: <strong>${formatBRL(c.finalPrice - c.salesFeeAmount)}</strong></div>` : ''}
      `;
    } else {
      document.getElementById('priceBreakdown').innerHTML = `
        <div>Materiais${c.totalUnits > 1 ? ` (${c.totalUnits} un)` : ' (orç.)'}: <strong>${formatBRL(c.quoteMaterialsCost)}</strong></div>
        <div>Mão de obra (${c.hours.toFixed(2)}h): <strong>${formatBRL(c.laborCost)}</strong></div>
        <div>Custos fixos (${order.overheadPercent || 0}%): <strong>${formatBRL(c.overheadCost)}</strong></div>
        <div>Lucro fórmula (${order.profitMargin || 0}%): <strong>${formatBRL(c.profitValue)}</strong></div>
        ${c.salesFeePct > 0 ? `<div style="grid-column:1/-1;">Taxa venda/cartão (${c.salesFeePct}%): <strong>${formatBRL(c.salesFeeAmount)}</strong> · Líquido recebido: <strong>${formatBRL(c.finalPrice - c.salesFeeAmount)}</strong></div>` : ''}
      `;
    }

    renderOrderItemsPricingList(order, c);

    const realProfEl = document.getElementById('priceRealProfitHighlight');
    if (realProfEl) {
      if (c.allItemsFixed) {
        const diffVsFormula = c.finalPrice - c.formulaTotalPrice;
        if (c.formulaTotalPrice > 0.04 && diffVsFormula > 0.04) {
          realProfEl.innerHTML = `✨ <strong>+${formatBRL(diffVsFormula)} acima da fórmula</strong> (referência por hora: ${formatBRL(c.formulaTotalPrice)})`;
          realProfEl.classList.remove('hidden');
        } else if (c.formulaTotalPrice > 0.04) {
          realProfEl.innerHTML = `🧮 Referência pela fórmula por hora: <strong>${formatBRL(c.formulaTotalPrice)}</strong>`;
          realProfEl.classList.remove('hidden');
        } else {
          realProfEl.classList.add('hidden');
          realProfEl.innerHTML = '';
        }
      } else if (c.finalPrice > 0.01) {
        const hStr = c.realHourlyGain !== null ? ` · Ganho/h real: <strong>${formatBRL(c.realHourlyGain)}/h</strong>` : '';
        realProfEl.innerHTML = `📈 <strong>Lucro real (após mat.${c.salesFeePct > 0 ? ' e taxa' : ''}): ${formatBRL(c.realContributionTotal)}</strong> (${c.realContributionMarginPct.toFixed(0)}%)${hStr}`;
        realProfEl.classList.remove('hidden');
      } else {
        realProfEl.classList.add('hidden');
        realProfEl.innerHTML = '';
      }
    }

    const discEl = document.getElementById('priceDiscountHighlight');
    if (discEl) {
      if (c.hasOverride && c.discountAmount > 0.01) {
        discEl.innerHTML = `🔻 <strong>Desconto dado: ${c.effectiveDiscountPct.toFixed(1).replace('.', ',')}%</strong> (−${formatBRL(c.discountAmount)}) · Lucro real após desconto: <strong>${formatBRL(c.realContributionTotal)}</strong>`;
        discEl.classList.remove('hidden');
      } else if (c.hasOverride && c.discountAmount < -0.01) {
        discEl.innerHTML = `📈 <strong>Acréscimo no pedido: +${Math.abs(c.effectiveDiscountPct).toFixed(1).replace('.', ',')}%</strong> (+${formatBRL(Math.abs(c.discountAmount))})`;
        discEl.classList.remove('hidden');
      } else {
        discEl.classList.add('hidden');
        discEl.innerHTML = '';
      }
    }

    const promoEl = document.getElementById('pricePromoHighlight');
    if (c.promoSavings > 0.04) {
      promoEl.innerHTML = `🏷️ <strong>Ganho extra de promoção: +${formatBRL(c.promoSavings)}</strong> (custo real pago: ${formatBRL(c.realMaterialsCost)})`;
      promoEl.classList.remove('hidden');
    } else {
      promoEl.classList.add('hidden');
      promoEl.innerHTML = '';
    }
  }

  function renderBalanceDueRow(order) {
    if (!order) return;
    const c = calculatePricing(order);
    const linkedCli = getClientById(order.clientId);
    const cliCredit = linkedCli ? (Number(linkedCli.creditBalance) || 0) : 0;
    const creditPill = cliCredit > 0.04
      ? ` <span class="status-pill blue">💳 Crédito disponível: ${formatBRL(cliCredit)}</span>`
      : '';

    const balanceEl = document.getElementById('balanceDueRow');
    if (!balanceEl) return;
    if (c.depositPaid > 0) {
      balanceEl.innerHTML = `Recebido/Abatido: <strong style="color:var(--sage);">${formatBRL(c.depositPaid)}</strong> · Falta receber: <strong style="color:var(--primary-dark);">${formatBRL(c.balanceDue)}</strong>${creditPill}`;
    } else {
      balanceEl.innerHTML = `Nenhum pagamento registrado ainda · Falta receber: <strong>${formatBRL(c.finalPrice)}</strong>${creditPill}`;
    }
  }

  function renderPricingTab() {
    const order = getCurrentProject();
    if (!order) return;

    applySalesChannelsUI(order);
    renderReajusteBanner('priceReajusteAlert', order);
    syncPricingDiscountInputs(order);
    renderPricingHeroOnly();
    renderBalanceDueRow(order);

    const payments = getProjectPayments(order.id);
    const payList = document.getElementById('projectPaymentsList');
    if (payments.length === 0) {
      payList.innerHTML = '';
    } else {
      payList.innerHTML = payments.map((tx) => {
        const isCredit = tx.type === 'credito_usado';
        return `
          <div class="item-row" style="padding:6px 0;">
            <div class="item-info">
              <div class="item-sub">
                <strong>${escapeHtml(tx.description)}</strong>
                ${isCredit ? '<span class="status-pill blue">Crédito</span>' : ''}
                · ${formatDateBR(tx.date)} (${escapeHtml(tx.paymentMethod || 'Pix')})
              </div>
            </div>
            <div class="item-right">
              <strong style="color:${isCredit ? 'var(--blue)' : 'var(--sage)'};font-size:0.85rem;">${isCredit ? '💳 ' : '+'}${formatBRL(tx.amount)}</strong>
              <button class="btn btn-danger btn-xs" data-del-proj-tx="${escapeHtml(tx.id)}" title="${isCredit ? 'Remover e devolver crédito à cliente' : 'Remover pagamento'}">✕</button>
            </div>
          </div>
        `;
      }).join('');
    }

    populateTemplateSelector();
    refreshQuotePreview();
  }

  function populateTemplateSelector() {
    document.querySelectorAll('#msgTypeTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.msgtype === state.msgType);
    });

    const list = getTemplatesByType(state.msgType);
    const sel = document.getElementById('selMsgTemplate');
    sel.innerHTML = list.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.title)}</option>`).join('');

    if (list.length > 0) {
      const exists = list.some((t) => t.id === state.selectedTemplateId);
      state.selectedTemplateId = exists ? state.selectedTemplateId : list[0].id;
      sel.value = state.selectedTemplateId;
    }
  }

  function refreshQuotePreview() {
    const order = getCurrentProject();
    if (!order) return;
    const list = getTemplatesByType(state.msgType);
    const tpl = list.find((t) => t.id === state.selectedTemplateId) || list[0];
    if (!tpl) return;
    const includeCare = document.getElementById('chkIncludeCare').checked;
    document.getElementById('quotePreview').value = renderMessageFromTemplate(tpl.body, order, includeCare);
  }

  function renderGallery(item) {
    const imgs = (item && item.images) || [];
    const grid = document.getElementById('galleryGrid');
    if (imgs.length === 0) {
      grid.innerHTML = '<div class="item-sub" style="grid-column:1/-1;">Nenhuma foto adicionada ainda nesta peça.</div>';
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
  // 12. RENDERIZAÇÃO: CLIENTES (CRM, COMPRAS, DÉBITO, SALDO/CRÉDITO)
  // =========================================================================
  function renderClientsView() {
    let totalToReceive = 0;
    let totalCredits = 0;

    state.clients.forEach((c) => {
      const st = getClientStats(c);
      totalToReceive += st.amountOwed;
      totalCredits += st.availableCredit;
    });

    document.getElementById('clientsKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${state.clients.length}</div>
        <div class="kpi-lbl">Clientes</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val ${totalToReceive > 0 ? 'danger' : 'sage'}">${formatBRL(totalToReceive)}</div>
        <div class="kpi-lbl">A receber</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${formatBRL(totalCredits)}</div>
        <div class="kpi-lbl">Em créditos</div>
      </div>
    `;

    document.getElementById('clientFilterChips').innerHTML = CLIENT_FILTERS.map((f) => `
      <button class="chip ${state.clientFilter === f.key ? 'active' : ''}" data-client-filter="${f.key}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const q = state.clientSearch.trim().toLowerCase();
    const filtered = state.clients
      .filter((c) => {
        const st = getClientStats(c);
        if (state.clientFilter === 'owed') return st.status === 'owed';
        if (state.clientFilter === 'credit') return st.status === 'credit';
        if (state.clientFilter === 'ok') return st.status === 'ok';
        return true;
      })
      .filter((c) => {
        if (!q) return true;
        return (
          (c.name || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q) ||
          (c.address || '').toLowerCase().includes(q) ||
          (c.instagram || '').toLowerCase().includes(q) ||
          (c.email || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

    const listEl = document.getElementById('clientsList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">👥</div>
          <h3>Nenhum cliente cadastrado</h3>
          <p>Toque em <strong>+ Cliente</strong> no topo para cadastrar dados, endereço, acompanhar compras, pendências e créditos.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((c) => {
      const st = getClientStats(c);
      let badgeHtml = '<span class="status-pill ok">Em dia</span>';
      if (st.amountOwed > 0.04) {
        badgeHtml = `<span class="status-pill out">Deve ${formatBRL(st.amountOwed)}</span>`;
      } else if (st.availableCredit > 0.04) {
        badgeHtml = `<span class="status-pill blue">Saldo ${formatBRL(st.availableCredit)}</span>`;
      }

      return `
        <div class="stock-card">
          <div class="stock-top">
            <div class="client-avatar">${escapeHtml(getInitials(c.name))}</div>
            <div class="project-meta">
              <div class="project-name">${escapeHtml(c.name)}</div>
              <div class="item-sub">
                ${c.phone ? `📱 ${escapeHtml(c.phone)}` : 'Sem telefone'}${c.instagram ? ` · ${escapeHtml(c.instagram)}` : ''}
              </div>
              ${c.address ? `<div class="item-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">📍 ${escapeHtml(c.address)}</div>` : ''}
              <div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:5px;">
                ${badgeHtml}
                <span class="status-pill">${st.projects.length} ${st.projects.length === 1 ? 'peça' : 'peças'}</span>
              </div>
              <div class="project-stats">
                <span>Comprou: <strong>${formatBRL(st.totalBought)}</strong></span>
                <span>Pago: <strong style="color:var(--sage);">${formatBRL(st.totalPaidPieces)}</strong></span>
              </div>
            </div>
          </div>
          <div class="stock-actions">
            <button class="btn btn-primary btn-xs" data-view-client="${escapeHtml(c.id)}">👤 Ficha &amp; Histórico</button>
            <button class="btn btn-sage btn-xs" data-newproj-client="${escapeHtml(c.id)}">+ Pedido</button>
            ${c.phone ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(buildWhatsUrl(c.phone))}" target="_blank" rel="noopener">💬 Whats</a>` : ''}
            <button class="btn btn-secondary btn-xs" data-edit-client="${escapeHtml(c.id)}">✏️ Editar</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function openClientModal(editClient = null, onSavedCallback = null, forceCreate = false) {
    const isEdit = Boolean(editClient && editClient.id && !forceCreate);
    const seed = editClient || {};

    openModal(`
      <h3 style="margin:0 0 12px;">${isEdit ? 'Editar Cliente' : 'Novo Cliente'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="cliName">Nome completo *</label>
          <input id="cliName" type="text" value="${escapeHtml(seed.name || '')}" placeholder="Ex: Maria Clara Silva" autofocus />
        </div>
        <div class="form-group">
          <label for="cliPhone">WhatsApp / Telefone</label>
          <input id="cliPhone" type="tel" value="${escapeHtml(seed.phone || '')}" placeholder="51999999999" />
        </div>
        <div class="form-group">
          <label for="cliInstagram">Instagram (opcional)</label>
          <input id="cliInstagram" type="text" value="${escapeHtml(seed.instagram || '')}" placeholder="@mariaclara" />
        </div>
        <div class="form-group full">
          <label for="cliEmail">E-mail (opcional)</label>
          <input id="cliEmail" type="email" value="${escapeHtml(seed.email || '')}" placeholder="maria@email.com" />
        </div>
        <div class="form-group full">
          <label for="cliAddress">Endereço completo (rua, nº, bairro, cidade, CEP)</label>
          <textarea id="cliAddress" style="min-height:66px;" placeholder="Rua Exemplo, 123 - Centro - Canoas/RS">${escapeHtml(seed.address || '')}</textarea>
        </div>
        <div class="form-group full">
          <label for="cliCredit">Saldo / Crédito avulso na loja (R$)</label>
          <input id="cliCredit" type="number" step="0.01" min="0" value="${Number(seed.creditBalance || 0)}" placeholder="0.00" />
        </div>
        <div class="form-group full">
          <label for="cliNotes">Observações / Preferências</label>
          <textarea id="cliNotes" style="min-height:64px;" placeholder="Ex: Prefere alças de couro caramelo, entrega à tarde...">${escapeHtml(seed.notes || '')}</textarea>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelCli" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        ${isEdit ? '<button id="btnDelCli" class="btn btn-danger">Excluir</button>' : ''}
        <button id="btnSaveCli" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelCli').onclick = closeModal;

    if (isEdit) {
      document.getElementById('btnDelCli').onclick = async () => {
        if (!confirm(`Excluir cliente "${editClient.name}"? As peças vinculadas continuarão salvas com o nome dela.`)) return;
        await dbDelete('clients', editClient.id);
        state.clients = state.clients.filter((c) => c.id !== editClient.id);
        // Mantém nome/telefone nas peças mas limpa referência de ID
        for (const p of state.projects) {
          if (p.clientId === editClient.id) {
            p.clientId = '';
            await saveProject(p, false);
          }
        }
        await markDataChanged();
        closeModal();
        renderClientsView();
        showToast('Cliente excluído.');
      };
    }

    document.getElementById('btnSaveCli').onclick = async () => {
      const name = document.getElementById('cliName').value.trim();
      if (!name) return showToast('Informe o nome do cliente.');

      const phone = document.getElementById('cliPhone').value.trim();
      const instagram = document.getElementById('cliInstagram').value.trim();
      const email = document.getElementById('cliEmail').value.trim();
      const address = document.getElementById('cliAddress').value.trim();
      const creditBalance = Math.max(0, Number(document.getElementById('cliCredit').value) || 0);
      const notes = document.getElementById('cliNotes').value.trim();

      let saved;
      if (isEdit) {
        saved = { ...editClient, name, phone, instagram, email, address, creditBalance, notes };
        await saveClient(saved);
        // Sincroniza nome/telefone nas peças vinculadas
        for (const p of state.projects) {
          if (p.clientId === saved.id) {
            p.clientName = saved.name;
            p.clientPhone = saved.phone;
            await saveProject(p, false);
          }
        }
      } else {
        saved = {
          id: uid(),
          name,
          phone,
          instagram,
          email,
          address,
          creditBalance,
          notes,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        await saveClient(saved);
      }

      closeModal();
      if (state.currentView === 'clients') renderClientsView();
      if (typeof onSavedCallback === 'function') {
        await onSavedCallback(saved);
      }
      showToast(isEdit ? 'Cliente atualizado!' : 'Cliente cadastrado!');
    };
  }

  function openClientDetailModal(client) {
    const fresh = getClientById(client.id) || client;
    const st = getClientStats(fresh);

    openModal(`
      <div style="display:flex; align-items:center; gap:12px; margin-bottom:12px;">
        <div class="client-avatar">${escapeHtml(getInitials(fresh.name))}</div>
        <div style="min-width:0; flex:1;">
          <h3 style="margin:0;">${escapeHtml(fresh.name)}</h3>
          <div class="item-sub">
            ${fresh.phone ? `📱 ${escapeHtml(fresh.phone)}` : 'Sem telefone'}${fresh.instagram ? ` · ${escapeHtml(fresh.instagram)}` : ''}
          </div>
        </div>
      </div>

      ${fresh.address ? `<div class="item-sub" style="margin-bottom:6px;"><strong>📍 Endereço:</strong> ${escapeHtml(fresh.address)}</div>` : ''}
      ${fresh.email ? `<div class="item-sub" style="margin-bottom:6px;"><strong>✉️ E-mail:</strong> ${escapeHtml(fresh.email)}</div>` : ''}
      ${fresh.notes ? `<div class="item-sub" style="margin-bottom:10px;"><strong>📝 Obs:</strong> ${escapeHtml(fresh.notes)}</div>` : ''}

      <div class="kpi-grid-2" style="margin-top:10px; margin-bottom:10px;">
        <div class="kpi-card">
          <div class="kpi-val">${formatBRL(st.totalBought)}</div>
          <div class="kpi-lbl">Já comprou (${st.confirmedCount})</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val sage">${formatBRL(st.totalPaidPieces)}</div>
          <div class="kpi-lbl">Já pagou</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val ${st.amountOwed > 0.04 ? 'danger' : 'sage'}">${formatBRL(st.amountOwed)}</div>
          <div class="kpi-lbl">O que deve</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val blue">${formatBRL(st.availableCredit)}</div>
          <div class="kpi-lbl">Saldo / Crédito</div>
        </div>
      </div>

      ${st.manualCredit > 0.04 && st.grossOwed > 0.04 ? `
        <div class="item-sub" style="margin-bottom:10px;">
          ℹ️ Crédito de ${formatBRL(st.manualCredit)} abatido automaticamente do total em aberto nas peças (${formatBRL(st.grossOwed)}).
        </div>
      ` : ''}

      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:14px;">
        <button id="btnCliNewProj" class="btn btn-sage btn-xs">+ Novo Pedido</button>
        <button id="btnCliAdjustCredit" class="btn btn-blue btn-xs">💳 Ajustar Saldo/Crédito</button>
        ${fresh.phone ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(buildWhatsUrl(fresh.phone))}" target="_blank" rel="noopener">💬 WhatsApp</a>` : ''}
        <button id="btnCliEditFromDetail" class="btn btn-secondary btn-xs">✏️ Editar Dados</button>
      </div>

      <div class="item-title" style="margin-bottom:6px;">Pedidos desta cliente (${st.projects.length})</div>
      <div style="max-height:32vh; overflow-y:auto; border-top:1px solid var(--border);">
        ${st.projects.length === 0 ? '<div class="item-sub" style="padding:10px 0;">Nenhuma peça vinculada ainda.</div>' : st.projects.map((p) => {
          const calc = calculatePricing(p);
          return `
            <div class="item-row" style="cursor:pointer;" data-jump-proj="${escapeHtml(p.id)}">
              <div class="item-info">
                <div class="item-title">${calc.quantity > 1 ? `<span class="status-pill blue">×${calc.quantity}</span> ` : ''}${escapeHtml(p.name)} <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span></div>
                <div class="item-sub">Valor: ${formatBRL(calc.finalPrice)} · Pago: ${formatBRL(calc.depositPaid)}${calc.balanceDue > 0.04 ? ` · Falta: ${formatBRL(calc.balanceDue)}` : ''}</div>
              </div>
              <span style="color:var(--primary);font-weight:700;">›</span>
            </div>
          `;
        }).join('')}
      </div>

      <button id="btnCloseCliDetail" class="btn btn-secondary btn-block" style="margin-top:12px;">Fechar</button>
    `);

    document.getElementById('btnCloseCliDetail').onclick = closeModal;
    document.getElementById('btnCliEditFromDetail').onclick = () => {
      openClientModal(fresh, () => openClientDetailModal(fresh));
    };
    document.getElementById('btnCliNewProj').onclick = () => {
      closeModal();
      openNewProjectModal(fresh.id);
    };
    document.getElementById('btnCliAdjustCredit').onclick = () => openClientCreditModal(fresh);

    document.querySelectorAll('[data-jump-proj]').forEach((row) => {
      row.onclick = () => {
        closeModal();
        state.currentDetailTab = 'pricing';
        switchView('detail', row.dataset.jumpProj);
      };
    });
  }

  function openClientCreditModal(client) {
    const fresh = getClientById(client.id) || client;
    openModal(`
      <h3 style="margin:0 0 6px;">Saldo / Crédito — ${escapeHtml(fresh.name)}</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Crédito avulso atual registrado: <strong>${formatBRL(fresh.creditBalance || 0)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="credOp">Operação</label>
          <select id="credOp">
            <option value="add">+ Adicionar crédito / adiantamento</option>
            <option value="sub">− Abater / devolver crédito</option>
            <option value="set">= Definir valor exato</option>
          </select>
        </div>
        <div class="form-group">
          <label for="credVal">Valor (R$) *</label>
          <input id="credVal" type="number" step="0.01" min="0" placeholder="50.00" autofocus />
        </div>
      </div>
      <label class="checkbox-row" id="rowChkCredFin">
        <input id="chkCredFin" type="checkbox" checked />
        <span>Registrar entrada no Financeiro (evita duplicar ao abater na peça)</span>
      </label>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelCred" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveCred" class="btn btn-sage" style="flex:1;">Confirmar</button>
      </div>
    `);

    document.getElementById('credOp').onchange = (e) => {
      document.getElementById('rowChkCredFin').classList.toggle('hidden', e.target.value !== 'add');
    };
    document.getElementById('btnCancelCred').onclick = () => openClientDetailModal(fresh);
    document.getElementById('btnSaveCred').onclick = () => withButtonLock('btnSaveCred', async () => {
      const op = document.getElementById('credOp').value;
      const val = Number(document.getElementById('credVal').value);
      const launchFin = document.getElementById('chkCredFin').checked;
      if (isNaN(val) || val < 0) return showToast('Informe um valor válido.');

      const current = Number(fresh.creditBalance) || 0;
      if (op === 'add') fresh.creditBalance = Number((current + val).toFixed(2));
      else if (op === 'sub') fresh.creditBalance = Math.max(0, Number((current - val).toFixed(2)));
      else fresh.creditBalance = Number(val.toFixed(2));

      await saveClient(fresh);

      if (op === 'add' && launchFin && val > 0) {
        await saveTransaction({
          id: uid(),
          type: 'venda',
          isAdvance: true,
          date: todayISO(),
          amount: val,
          description: `Crédito / Adiantamento — ${fresh.name}`,
          category: 'Adiantamento Cliente',
          paymentMethod: 'Pix',
          clientId: fresh.id,
          createdAt: Date.now()
        }, false);
      }

      if (state.currentView === 'clients') renderClientsView();
      openClientDetailModal(fresh);
      showToast('Saldo atualizado!');
    });
  }

  // =========================================================================
  // 13. RENDERIZAÇÃO: ESTOQUE (PRODUTOS + HISTÓRICO DE BAIXAS)
  // =========================================================================
  function getAutoShoppingItems() {
    // Soma demanda pendente em pedidos ativos (não-orçamento e não-entregues)
    const pendingByStock = {};
    for (const order of state.projects) {
      if (order.status === 'Em orçamento' || order.status === 'Entregue') continue;
      for (const piece of getOrderItems(order)) {
        for (const mat of (piece.materials || [])) {
          if (!mat.stockItemId) continue;
          const sh = getMaterialShortfallQty(mat, piece);
          if (sh > 0.0001) {
            if (!pendingByStock[mat.stockItemId]) {
              pendingByStock[mat.stockItemId] = { qty: 0, orders: [] };
            }
            pendingByStock[mat.stockItemId].qty += sh;
            if (!pendingByStock[mat.stockItemId].orders.includes(order.name)) {
              pendingByStock[mat.stockItemId].orders.push(order.name);
            }
          }
        }
      }
    }

    const items = [];
    for (const stk of state.inventory) {
      const s = getStockStats(stk);
      const pend = pendingByStock[stk.id] || { qty: 0, orders: [] };
      const orderDeficit = Math.max(0, Number((pend.qty - s.totalRemaining).toFixed(4)));
      const needsRestock = s.status === 'out' || s.status === 'low' || orderDeficit > 0.0001;
      if (!needsRestock) continue;

      const lastPack = s.latestLot ? (Number(s.latestLot.initialQty) || 0) : 0;
      const minTarget = (Number(stk.minStock) || 0) > 0 ? Math.max(0, (Number(stk.minStock) * 2) - s.totalRemaining) : 0;
      const suggestedQty = Math.max(orderDeficit, minTarget, lastPack > 0 ? lastPack : (stk.unitType === 'g' ? 500 : 10));
      const estCost = suggestedQty * (s.latestRegularUnitPrice || s.latestUnitPrice || 0);

      const reasons = [];
      if (orderDeficit > 0.0001) reasons.push(`Falta ${formatQty(orderDeficit, stk.unitType)} p/ pedidos`);
      if (s.status === 'out') reasons.push('Em falta no estoque');
      else if (s.status === 'low') reasons.push('Estoque baixo');

      items.push({
        stockItem: stk,
        stats: s,
        orderDeficit,
        orders: pend.orders,
        suggestedQty: Number(suggestedQty.toFixed(2)),
        estCost: Number(estCost.toFixed(2)),
        reasons,
        priority: orderDeficit > 0.0001 ? 0 : (s.status === 'out' ? 1 : 2)
      });
    }

    return items.sort((a, b) => a.priority - b.priority || (a.stockItem.name || '').localeCompare(b.stockItem.name || '', 'pt-BR'));
  }

  function buildShoppingListText() {
    const autoItems = getAutoShoppingItems();
    const manualItems = (state.settings.manualShoppingList || []).filter((x) => !x.checked);
    const lines = [`🛒 *Lista de Compras — ${state.settings.atelieName || 'Ateliê Crochê'}* (${formatDateBR(todayISO())})`, ''];

    if (autoItems.length > 0) {
      lines.push('*📦 Reposição de Estoque:*');
      autoItems.forEach((entry) => {
        const it = entry.stockItem;
        const color = it.colorLot ? ` (${it.colorLot})` : '';
        const est = entry.estCost > 0 ? ` · est. ${formatBRL(entry.estCost)}` : '';
        lines.push(`• [ ] *${it.name}${color}* — comprar ${formatQty(entry.suggestedQty, it.unitType)}${est}`);
        if (it.supplierUrl) lines.push(`  🔗 ${normalizeUrl(it.supplierUrl)}`);
      });
      lines.push('');
    }

    if (manualItems.length > 0) {
      lines.push('*📝 Itens Extras:*');
      manualItems.forEach((m) => {
        const qtyP = m.qtyText ? ` (${m.qtyText})` : '';
        const est = Number(m.estCost) > 0 ? ` · est. ${formatBRL(m.estCost)}` : '';
        lines.push(`• [ ] ${m.name}${qtyP}${est}`);
      });
      lines.push('');
    }

    const totalEst = autoItems.reduce((s, x) => s + x.estCost, 0) + manualItems.reduce((s, x) => s + (Number(x.estCost) || 0), 0);
    if (totalEst > 0) {
      lines.push(`💰 *Total estimado:* ${formatBRL(totalEst)}`);
    }
    return lines.join('\n').trim();
  }

  function openManualShoppingItemModal() {
    openModal(`
      <h3 style="margin:0 0 10px;">+ Item na Lista de Compras</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="shopManName">Nome do item *</label>
          <input id="shopManName" type="text" placeholder="Ex: Saquinho celofane, Chocolate, Etiqueta..." autofocus />
        </div>
        <div class="form-group">
          <label for="shopManQty">Quantidade (opcional)</label>
          <input id="shopManQty" type="text" placeholder="Ex: 2 pct / 50 un" />
        </div>
        <div class="form-group">
          <label for="shopManCost">Valor estimado (R$)</label>
          <input id="shopManCost" type="number" step="0.5" min="0" placeholder="0.00" />
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelShopMan" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveShopMan" class="btn btn-primary" style="flex:1;">Adicionar</button>
      </div>
    `);
    document.getElementById('btnCancelShopMan').onclick = closeModal;
    document.getElementById('btnSaveShopMan').onclick = async () => {
      const name = document.getElementById('shopManName').value.trim();
      if (!name) return showToast('Informe o nome do item.');
      const qtyText = document.getElementById('shopManQty').value.trim();
      const estCost = Math.max(0, Number(document.getElementById('shopManCost').value) || 0);
      state.settings.manualShoppingList = state.settings.manualShoppingList || [];
      state.settings.manualShoppingList.unshift({ id: uid(), name, qtyText, estCost, checked: false });
      await dbPut('settings', state.settings);
      await markDataChanged();
      closeModal();
      renderStockView();
      showToast('Item adicionado à lista de compras!');
    };
  }

  function renderStockShoppingView() {
    const autoItems = getAutoShoppingItems();
    const manualItems = state.settings.manualShoppingList || [];
    const openManual = manualItems.filter((x) => !x.checked);
    const totalEst = autoItems.reduce((s, x) => s + x.estCost, 0) + openManual.reduce((s, x) => s + (Number(x.estCost) || 0), 0);

    document.getElementById('shoppingKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val ${autoItems.length > 0 ? 'danger' : 'sage'}">${autoItems.length}</div>
        <div class="kpi-lbl">Do estoque</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${openManual.length}</div>
        <div class="kpi-lbl">Extras manuais</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(totalEst)}</div>
        <div class="kpi-lbl">Custo estimado</div>
      </div>
    `;

    const listEl = document.getElementById('shoppingList');
    if (autoItems.length === 0 && manualItems.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">✅</div>
          <h3>Estoque em dia!</h3>
          <p>Nenhum produto está em falta, com estoque baixo ou faltando para pedidos em aberto. Você também pode adicionar itens avulsos tocando em <strong>+ Manual</strong>.</p>
        </div>
      `;
      return;
    }

    let htmlOut = '';
    if (autoItems.length > 0) {
      htmlOut += `<div class="card"><div class="card-title"><span>📦 Reposição Automática</span><span class="item-sub">${autoItems.length} ${autoItems.length === 1 ? 'item' : 'itens'}</span></div>`;
      htmlOut += autoItems.map((entry) => {
        const it = entry.stockItem;
        const badgeCls = entry.orderDeficit > 0.0001 || entry.stats.status === 'out' ? 'out' : 'low';
        return `
          <div class="item-row" style="align-items:flex-start;">
            <div class="item-info">
              <div class="item-title">
                ${escapeHtml(it.name)}${it.colorLot ? ` <span class="item-sub">(${escapeHtml(it.colorLot)})</span>` : ''}
                <span class="status-pill ${badgeCls}">${escapeHtml(entry.reasons[0])}</span>
              </div>
              <div class="item-sub">
                Saldo atual: <strong>${formatQty(entry.stats.totalRemaining, it.unitType)}</strong> · Sugestão: <strong>comprar ${formatQty(entry.suggestedQty, it.unitType)}</strong>${entry.estCost > 0 ? ` (~${formatBRL(entry.estCost)})` : ''}
              </div>
              ${entry.orders.length > 0 ? `<div class="item-sub">📋 Pedidos: ${escapeHtml(entry.orders.slice(0, 3).join(', '))}${entry.orders.length > 3 ? ` +${entry.orders.length - 3}` : ''}</div>` : ''}
              <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                <button type="button" class="btn btn-sage btn-xs" data-shop-restock="${escapeHtml(it.id)}">+ Repor Estoque</button>
                ${it.supplierUrl ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(normalizeUrl(it.supplierUrl))}" target="_blank" rel="noopener">🔗 Link Loja</a>` : ''}
              </div>
            </div>
          </div>
        `;
      }).join('');
      htmlOut += `</div>`;
    }

    if (manualItems.length > 0) {
      htmlOut += `<div class="card"><div class="card-title"><span>📝 Itens Extras (Manuais)</span><span class="item-sub">${openManual.length} pendente(s)</span></div>`;
      htmlOut += manualItems.map((m) => `
        <div class="checklist-row">
          <input type="checkbox" data-toggle-shopman="${escapeHtml(m.id)}" ${m.checked ? 'checked' : ''} />
          <div class="checklist-text ${m.checked ? 'done' : ''}" data-toggle-shopman-txt="${escapeHtml(m.id)}">
            <strong>${escapeHtml(m.name)}</strong>${m.qtyText ? ` · ${escapeHtml(m.qtyText)}` : ''}${Number(m.estCost) > 0 ? ` · ${formatBRL(m.estCost)}` : ''}
          </div>
          <button type="button" class="btn btn-danger btn-xs" data-del-shopman="${escapeHtml(m.id)}">✕</button>
        </div>
      `).join('');
      htmlOut += `</div>`;
    }

    listEl.innerHTML = htmlOut;
  }

  function renderStockView() {
    document.querySelectorAll('#stockModeTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.stockmode === state.stockMode);
    });
    document.getElementById('subviewStockProducts').classList.toggle('hidden', state.stockMode !== 'products');
    document.getElementById('subviewStockShopping').classList.toggle('hidden', state.stockMode !== 'shopping');
    document.getElementById('subviewStockHistory').classList.toggle('hidden', state.stockMode !== 'history');

    const movBadge = document.getElementById('stockMovCountBadge');
    if (movBadge) movBadge.textContent = state.stockMovements.length;

    const shopBadge = document.getElementById('shoppingCountBadge');
    if (shopBadge) {
      const autoCnt = getAutoShoppingItems().length;
      const manCnt = (state.settings.manualShoppingList || []).filter((x) => !x.checked).length;
      shopBadge.textContent = autoCnt + manCnt;
    }

    if (state.currentView === 'stock') {
      document.getElementById('topTitle').textContent = state.stockMode === 'history'
        ? 'Histórico de Baixas'
        : (state.stockMode === 'shopping' ? 'Lista de Compras' : 'Estoque');
      const btnTop = document.getElementById('btnTopAction');
      btnTop.textContent = state.stockMode === 'shopping' ? '+ Manual' : '+ Produto';
      btnTop.classList.toggle('hidden', state.stockMode === 'history');
    }

    if (state.stockMode === 'shopping') {
      renderStockShoppingView();
      return;
    }
    if (state.stockMode === 'history') {
      renderStockHistoryView();
      return;
    }

    let totalStockValue = 0;
    let outCount = 0;
    let lowCount = 0;

    state.inventory.forEach((item) => {
      const s = getStockStats(item);
      totalStockValue += s.stockValue;
      if (s.status === 'out') outCount++;
      else if (s.status === 'low') lowCount++;
    });

    document.getElementById('stockKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${state.inventory.length}</div>
        <div class="kpi-lbl">Produtos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val ${outCount > 0 ? 'danger' : 'sage'}">${outCount}${lowCount > 0 ? ` (+${lowCount})` : ''}</div>
        <div class="kpi-lbl">Em falta / Baixo</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val sage">${formatBRL(totalStockValue)}</div>
        <div class="kpi-lbl">Valor pago estoque</div>
      </div>
    `;

    const baseFilters = [
      { key: 'all', label: 'Todos' },
      { key: 'ok', label: 'Em estoque' },
      { key: 'low', label: 'Estoque baixo' },
      { key: 'out', label: 'Em falta' }
    ];
    const catFilters = getProductCategories().map((c) => ({ key: `cat:${c}`, label: c }));
    const allFilters = [...baseFilters, ...catFilters];

    document.getElementById('stockFilterChips').innerHTML = allFilters.map((f) => `
      <button class="chip ${state.stockFilter === f.key ? 'active' : ''}" data-stock-filter="${escapeHtml(f.key)}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const q = state.stockSearch.trim().toLowerCase();
    const filtered = state.inventory
      .filter((item) => {
        const s = getStockStats(item);
        if (state.stockFilter === 'ok') return s.status === 'ok';
        if (state.stockFilter === 'low') return s.status === 'low';
        if (state.stockFilter === 'out') return s.status === 'out';
        if (state.stockFilter.startsWith('cat:')) {
          const catName = state.stockFilter.slice(4);
          return item.category === catName;
        }
        return true;
      })
      .filter((item) => {
        if (!q) return true;
        return (
          (item.name || '').toLowerCase().includes(q) ||
          (item.colorLot || '').toLowerCase().includes(q) ||
          (item.category || '').toLowerCase().includes(q) ||
          (item.supplierUrl || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const listEl = document.getElementById('stockList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">📦</div>
          <h3>Nenhum produto encontrado</h3>
          <p>Toque em <strong>+ Produto</strong> no topo para cadastrar fios, metais, fechos, zíperes ou botões com foto, link e valor promocional.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((item) => {
      const s = getStockStats(item);
      const statusLabel = s.status === 'out' ? 'Em falta' : (s.status === 'low' ? 'Estoque baixo' : 'Em estoque');
      let deltaBadge = '';
      if (s.priceChangePct !== null && Math.abs(s.priceChangePct) >= 0.5) {
        const isUp = s.priceChangePct > 0;
        deltaBadge = `<span class="status-pill ${isUp ? 'up' : 'down'}">${isUp ? '▲' : '▼'} ${isUp ? '+' : ''}${s.priceChangePct.toFixed(0)}%</span>`;
      }
      const promoBadge = s.isLatestPromo ? '<span class="status-pill promo">🏷️ Promoção</span>' : '';
      const iconEmoji = getCategoryEmoji(item.category);

      return `
        <div class="stock-card">
          <div class="stock-top">
            <div class="project-thumb" style="width:68px;height:68px;cursor:${item.photo ? 'pointer' : 'default'};" ${item.photo ? `data-zoom-stock="${escapeHtml(item.id)}"` : ''}>
              ${item.photo ? `<img src="${item.photo}" alt="${escapeHtml(item.name)}" />` : iconEmoji}
            </div>
            <div class="project-meta">
              <div class="project-name">${escapeHtml(item.name)}</div>
              <div class="item-sub">${escapeHtml(item.category)}${item.colorLot ? ` · ${escapeHtml(item.colorLot)}` : ''}</div>
              <div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:5px;">
                <span class="status-pill ${s.status}">${statusLabel}: ${formatQty(s.totalRemaining, item.unitType)}</span>
                ${promoBadge}
                ${deltaBadge}
              </div>
              <div class="project-stats">
                ${s.isLatestPromo
                  ? `<span>Pago: <strong>${formatUnitCost(s.latestUnitPrice, item.unitType)}</strong></span><span>Comum (Orç.): <strong style="color:var(--purple);">${formatUnitCost(s.latestRegularUnitPrice, item.unitType)}</strong></span>`
                  : `<span>Último preço: <strong>${formatUnitCost(s.latestUnitPrice, item.unitType)}</strong></span>`
                }
                <span>Saldo: <strong>${formatBRL(s.stockValue)}</strong></span>
              </div>
            </div>
          </div>
          <div class="stock-actions">
            <button class="btn btn-sage btn-xs" data-restock="${escapeHtml(item.id)}">+ Repor Estoque</button>
            <button class="btn btn-secondary btn-xs" data-lots="${escapeHtml(item.id)}">📜 Lotes (${s.lotsAsc.length})</button>
            ${item.supplierUrl ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(normalizeUrl(item.supplierUrl))}" target="_blank" rel="noopener">🔗 Link Loja</a>` : ''}
            <button class="btn btn-secondary btn-xs" data-edit-stock="${escapeHtml(item.id)}">✏️ Editar</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function formatStockMovementMeta(mv) {
    if (mv.type === 'piece_deduct') {
      return { badge: '🧶 Baixa em Peça', cls: 'em-producao', sign: '−', color: 'var(--primary-dark)' };
    }
    if (mv.type === 'lot_direct_deduct') {
      return { badge: '📦 Baixa Direta Lote', cls: 'low', sign: '−', color: 'var(--amber)' };
    }
    if (mv.type === 'piece_restore') {
      return { badge: '↩ Estorno de Peça', cls: 'ok', sign: '+', color: 'var(--sage)' };
    }
    return { badge: '⚖️ Ajuste + Lote', cls: 'blue', sign: '+', color: 'var(--blue)' };
  }

  function renderStockHistoryView() {
    const all = [...state.stockMovements].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const pieceCount = all.filter((m) => m.type === 'piece_deduct').length;
    const directCount = all.filter((m) => m.type === 'lot_direct_deduct').length;
    const restoreCount = all.filter((m) => m.type === 'piece_restore' || m.type === 'lot_direct_add').length;

    document.getElementById('stockHistoryKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${pieceCount}</div>
        <div class="kpi-lbl">Em peças</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val" style="color:var(--amber);">${directCount}</div>
        <div class="kpi-lbl">Diretas lotes</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val sage">${restoreCount}</div>
        <div class="kpi-lbl">Estornos / +</div>
      </div>
    `;

    document.getElementById('stockHistFilterChips').innerHTML = STOCK_HIST_FILTERS.map((f) => `
      <button class="chip ${state.stockHistFilter === f.key ? 'active' : ''}" data-stockhist-filter="${f.key}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const q = state.stockHistSearch.trim().toLowerCase();
    const filtered = all
      .filter((m) => {
        if (state.stockHistFilter === 'piece_deduct') return m.type === 'piece_deduct';
        if (state.stockHistFilter === 'lot_direct_deduct') return m.type === 'lot_direct_deduct';
        if (state.stockHistFilter === 'restore_add') return m.type === 'piece_restore' || m.type === 'lot_direct_add';
        return true;
      })
      .filter((m) => {
        if (!q) return true;
        return (
          (m.stockItemName || '').toLowerCase().includes(q) ||
          (m.projectName || '').toLowerCase().includes(q) ||
          (m.itemName || '').toLowerCase().includes(q) ||
          (m.note || '').toLowerCase().includes(q)
        );
      });

    const listEl = document.getElementById('stockHistoryList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.2rem;">📉</div>
          <h3>Nenhuma movimentação registrada</h3>
          <p>Aqui aparecerão todas as baixas feitas em peças, estornos e baixas/ajustes diretos nos lotes.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = `<div class="card" style="padding:6px 14px;">` + filtered.map((mv) => {
      const meta = formatStockMovementMeta(mv);
      const orderExists = mv.projectId && state.projects.some((p) => p.id === mv.projectId);
      const pieceDesc = mv.projectName
        ? (mv.itemName && mv.itemName !== mv.projectName ? `${mv.projectName} · ${mv.itemName}` : mv.projectName)
        : '';
      const lotInfo = mv.lotDate ? `Lote ${formatDateBR(mv.lotDate)}` : '';
      const subParts = [formatDateTime(mv.createdAt) || formatDateBR(mv.date), lotInfo, mv.cost > 0 ? formatBRL(mv.cost) : ''].filter(Boolean);

      return `
        <div class="item-row" style="align-items:flex-start;">
          <div class="item-info">
            <div class="item-title">
              ${escapeHtml(mv.stockItemName)}
              <span class="status-pill ${meta.cls}">${meta.badge}</span>
            </div>
            ${pieceDesc ? `<div class="item-sub"><strong>Pedido:</strong> ${escapeHtml(pieceDesc)}</div>` : ''}
            ${mv.note ? `<div class="item-sub">${escapeHtml(mv.note)}</div>` : ''}
            <div class="item-sub">${escapeHtml(subParts.join(' · '))}</div>
            ${orderExists ? `<div style="margin-top:5px;"><button class="btn btn-secondary btn-xs" data-jump-mv-order="${escapeHtml(mv.projectId)}" data-jump-mv-item="${escapeHtml(mv.itemId || '')}">Abrir pedido ›</button></div>` : ''}
          </div>
          <div class="item-right">
            <strong style="color:${meta.color}; white-space:nowrap;">${meta.sign}${formatQty(mv.qty, mv.unitType)}</strong>
            <button class="btn btn-danger btn-xs" data-del-mv="${escapeHtml(mv.id)}" title="Apagar apenas este registro do histórico">✕</button>
          </div>
        </div>
      `;
    }).join('') + `</div>`;
  }

  // =========================================================================
  // 14. RENDERIZAÇÃO: FINANCEIRO & DASHBOARDS (SVG 100% OFFLINE)
  // =========================================================================
  function getFinanceDateRange() {
    if (state.finPeriod === 'month') {
      const [y, m] = state.finMonth.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      const start = `${y}-${String(m).padStart(2, '0')}-01`;
      const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      const label = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
      return { start, end, label, chartYear: y };
    }
    if (state.finPeriod === 'year') {
      const y = Number(state.finYear) || new Date().getFullYear();
      return { start: `${y}-01-01`, end: `${y}-12-31`, label: `Ano ${y}`, chartYear: y };
    }
    if (state.finPeriod === '30d') {
      const endD = new Date();
      const startD = new Date();
      startD.setDate(endD.getDate() - 29);
      const toIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { start: toIso(startD), end: toIso(endD), label: 'Últimos 30 dias', chartYear: endD.getFullYear() };
    }
    if (state.finPeriod === 'custom') {
      return {
        start: state.finStartDate || '2000-01-01',
        end: state.finEndDate || '2099-12-31',
        label: `${formatDateBR(state.finStartDate)} a ${formatDateBR(state.finEndDate)}`,
        chartYear: Number((state.finEndDate || todayISO()).slice(0, 4))
      };
    }
    return { start: '1900-01-01', end: '2999-12-31', label: 'Todo o histórico', chartYear: new Date().getFullYear() };
  }

  function getOpenReceivablesOrders() {
    return state.projects
      .map((p) => ({ order: p, calc: calculatePricing(p) }))
      .filter(({ order, calc }) => (order.status !== 'Em orçamento' || calc.depositPaid > 0.01) && calc.balanceDue > 0.04)
      .sort((a, b) => {
        const aDel = a.order.status === 'Entregue' ? 1 : 0;
        const bDel = b.order.status === 'Entregue' ? 1 : 0;
        if (aDel !== bDel) return bDel - aDel;
        const da = a.order.dueDate || '9999-12-31';
        const dbStr = b.order.dueDate || '9999-12-31';
        if (da !== dbStr) return da.localeCompare(dbStr);
        return b.calc.balanceDue - a.calc.balanceDue;
      });
  }

  function sendQuickChargeWhats(order) {
    if (!order) return;
    const tpls = getTemplatesByType('cobranca');
    const body = tpls.length > 0
      ? tpls[0].body
      : 'Olá, {cliente}! Segue o resumo do seu pedido *{peca}*:\n• Valor total: {valor}\n• Já pago: {sinal}\n• Restante: {saldo}\n• Pix: {pix}';
    const msg = renderMessageFromTemplate(body, order, false);
    const linked = getClientById(order.clientId);
    const phone = order.clientPhone || (linked && linked.phone) || '';
    window.open(buildWhatsUrl(phone, msg), '_blank');
  }

  function renderFinanceReceivablesView() {
    const today = todayISO();
    const all = getOpenReceivablesOrders();
    const totalDue = all.reduce((s, x) => s + x.calc.balanceDue, 0);
    const delUnpaid = all.filter((x) => x.order.status === 'Entregue');
    const overdue = all.filter((x) => x.order.dueDate && x.order.dueDate.slice(0, 10) < today && x.order.status !== 'Entregue');

    document.getElementById('receivablesKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val ${totalDue > 0 ? 'danger' : 'sage'}">${formatBRL(totalDue)}</div>
        <div class="kpi-lbl">Total a receber</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${all.length}</div>
        <div class="kpi-lbl">Pedidos abertos</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val" style="color:var(--amber);">${delUnpaid.length}</div>
        <div class="kpi-lbl">Já entregues</div>
      </div>
    `;

    document.getElementById('receivablesFilterChips').innerHTML = RECEIVABLES_FILTERS.map((f) => `
      <button class="chip ${state.receivablesFilter === f.key ? 'active' : ''}" data-rec-filter="${f.key}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const filtered = all.filter(({ order }) => {
      if (state.receivablesFilter === 'delivered') return order.status === 'Entregue';
      if (state.receivablesFilter === 'overdue') return Boolean(order.dueDate && order.dueDate.slice(0, 10) < today);
      return true;
    });

    const listEl = document.getElementById('receivablesList');
    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state card">
          <div style="font-size:2.3rem;">🎉</div>
          <h3>Nenhuma conta a receber neste filtro!</h3>
          <p>Todos os pedidos confirmados já estão quitados.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map(({ order, calc }) => {
      const linked = getClientById(order.clientId);
      const cliName = linked ? linked.name : (order.clientName || 'Sem cliente');
      const isOverdue = order.dueDate && order.dueDate.slice(0, 10) < today && order.status !== 'Entregue';
      return `
        <div class="stock-card">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px;">
            <div style="min-width:0; flex:1;">
              <div class="project-name">${escapeHtml(order.name)}</div>
              <div class="item-sub">
                👤 <strong>${escapeHtml(cliName)}</strong>${order.dueDate ? ` · 📅 ${formatDateBR(order.dueDate)}` : ''}
              </div>
              <div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:5px;">
                <span class="status-pill ${slugStatus(order.status)}">${escapeHtml(order.status)}</span>
                ${order.status === 'Entregue' ? '<span class="status-pill out">Entregue sem quitar</span>' : ''}
                ${isOverdue ? '<span class="status-pill out">🔴 Prazo vencido</span>' : ''}
              </div>
              <div class="item-sub" style="margin-top:6px;">
                Total: <strong>${formatBRL(calc.finalPrice)}</strong> · Pago: <strong style="color:var(--sage);">${formatBRL(calc.depositPaid)}</strong>
              </div>
            </div>
            <div style="text-align:right; flex-shrink:0;">
              <div class="item-sub">Falta receber</div>
              <strong style="color:var(--danger); font-size:1.05rem;">${formatBRL(calc.balanceDue)}</strong>
            </div>
          </div>
          <div class="stock-actions">
            <button type="button" class="btn btn-sage btn-xs" data-rec-pay="${escapeHtml(order.id)}">💰 Receber</button>
            <button type="button" class="btn btn-secondary btn-xs" data-rec-whats="${escapeHtml(order.id)}">💬 Cobrar Whats</button>
            <button type="button" class="btn btn-secondary btn-xs" data-rec-open="${escapeHtml(order.id)}">Abrir ›</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function openFixedCostModal(editCost = null) {
    const isEdit = Boolean(editCost);
    const cats = ['Fixos / MEI', 'Internet / Celular', 'Energia / Água', 'Embalagem Fixa', 'Marketing / Apps', 'Aluguel / Ateliê', 'Outros'];
    openModal(`
      <h3 style="margin:0 0 10px;">${isEdit ? 'Editar Custo Fixo Mensal' : '+ Novo Custo Fixo Mensal'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="fcName">Descrição *</label>
          <input id="fcName" type="text" value="${escapeHtml(isEdit ? editCost.name : '')}" placeholder="Ex: DAS MEI, Internet, Energia, Etiquetas..." autofocus />
        </div>
        <div class="form-group">
          <label for="fcAmount">Valor mensal (R$) *</label>
          <input id="fcAmount" type="number" step="0.01" min="0.01" value="${isEdit ? Number(editCost.amount || 0).toFixed(2) : ''}" placeholder="75.90" />
        </div>
        <div class="form-group">
          <label for="fcCat">Categoria</label>
          <select id="fcCat">
            ${cats.map((c) => `<option value="${escapeHtml(c)}" ${isEdit && editCost.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelFc" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveFc" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);
    document.getElementById('btnCancelFc').onclick = closeModal;
    document.getElementById('btnSaveFc').onclick = async () => {
      const name = document.getElementById('fcName').value.trim();
      const amount = Number(document.getElementById('fcAmount').value);
      const category = document.getElementById('fcCat').value;
      if (!name || !amount || amount <= 0) return showToast('Informe descrição e valor.');
      const list = [...(state.settings.fixedCosts || [])];
      if (isEdit) {
        const idx = list.findIndex((x) => x.id === editCost.id);
        if (idx >= 0) list[idx] = { ...editCost, name, amount: Number(amount.toFixed(2)), category };
      } else {
        list.push({ id: uid(), name, amount: Number(amount.toFixed(2)), category });
      }
      state.settings.fixedCosts = list;
      await dbPut('settings', state.settings);
      await markDataChanged();
      closeModal();
      renderFinanceView();
      showToast('Custo fixo salvo!');
    };
  }

  async function postFixedCostsForCurrentMonth() {
    const fixedList = state.settings.fixedCosts || [];
    if (fixedList.length === 0) return showToast('Cadastre ao menos 1 custo fixo primeiro.');
    const curM = currentMonthISO();
    const postedMap = state.settings.postedFixedMonths || {};
    if (postedMap[curM]) {
      if (!confirm(`Os custos fixos de ${curM} já foram lançados anteriormente. Deseja lançar novamente?`)) return;
    }

    const totalVal = fixedList.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const dt = todayISO();
    for (const fc of fixedList) {
      await saveTransaction({
        id: uid(),
        type: 'despesa',
        date: dt,
        amount: Number(fc.amount) || 0,
        description: `Custo fixo (${curM}): ${fc.name}`,
        category: fc.category || 'Fixos / MEI',
        paymentMethod: 'Pix',
        createdAt: Date.now()
      }, false);
    }

    state.settings.postedFixedMonths = { ...postedMap, [curM]: true };
    await dbPut('settings', state.settings);
    await markDataChanged();
    renderFinanceView();
    showToast(`${fixedList.length} custos fixos (${formatBRL(totalVal)}) lançados no Extrato!`);
  }

  function renderFinanceGoalsView() {
    const curM = currentMonthISO();
    const [cy, cm] = curM.split('-').map(Number);
    const monthLabel = new Date(cy, cm - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
    document.getElementById('goalsMonthLabel').textContent = monthLabel;

    const goal = Math.max(0, Number(state.settings.monthlyRevenueGoal) || 0);
    const goalInp = document.getElementById('inpMonthlyGoal');
    if (goalInp && document.activeElement !== goalInp) goalInp.value = goal > 0 ? goal : '';

    // Receita realizada do mês atual
    const monthTxs = state.transactions.filter((t) => String(t.date || '').startsWith(curM));
    const vendasEf = monthTxs.filter((t) => t.type === 'venda' && !isAdvanceTx(t)).reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const credAb = monthTxs.filter((t) => t.type === 'credito_usado').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const monthRevenue = vendasEf + credAb;

    // Margem de contribuição média real (dos pedidos confirmados recentes ou fallback 65%)
    const confirmedOrders = state.projects.filter((p) => p.status !== 'Em orçamento');
    let sumPrice = 0;
    let sumContrib = 0;
    confirmedOrders.forEach((p) => {
      const c = calculatePricing(p);
      if (c.finalPrice > 0.01) {
        sumPrice += c.finalPrice;
        sumContrib += c.realContributionTotal;
      }
    });
    const avgMarginRatio = sumPrice > 0.01 ? Math.max(0.15, Math.min(0.95, sumContrib / sumPrice)) : 0.65;

    const fixedList = state.settings.fixedCosts || [];
    const totalFixed = fixedList.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    const breakEven = totalFixed > 0 ? totalFixed / avgMarginRatio : 0;

    const pctBreakEven = breakEven > 0 ? Math.min(100, (monthRevenue / breakEven) * 100) : 100;
    const pctGoal = goal > 0 ? Math.min(100, (monthRevenue / goal) * 100) : 0;
    const faltaEmpatar = Math.max(0, breakEven - monthRevenue);
    const faltaMeta = Math.max(0, goal - monthRevenue);

    document.getElementById('goalsKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val sage">${formatBRL(monthRevenue)}</div>
        <div class="kpi-lbl">Faturado no mês</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(totalFixed)}</div>
        <div class="kpi-lbl">Custos fixos/mês</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${formatBRL(breakEven)}</div>
        <div class="kpi-lbl">Ponto de equilíbrio</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val purple">${(avgMarginRatio * 100).toFixed(0)}%</div>
        <div class="kpi-lbl">Margem média real</div>
      </div>
    `;

    document.getElementById('goalsProgressBox').innerHTML = `
      <div style="margin-bottom:12px;">
        <div class="bar-header">
          <span><strong>⚖️ Ponto de Equilíbrio</strong> (${pctBreakEven.toFixed(0)}%)</span>
          <span>${breakEven <= 0 ? 'Sem custos fixos' : (faltaEmpatar <= 0.01 ? '✅ Empatado!' : `Falta ${formatBRL(faltaEmpatar)}`)}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${faltaEmpatar > 0.01 ? 'amber' : ''}" style="width:${Math.max(2, pctBreakEven)}%;"></div>
        </div>
      </div>
      <div>
        <div class="bar-header">
          <span><strong>🎯 Meta do Mês (${formatBRL(goal)})</strong> (${pctGoal.toFixed(0)}%)</span>
          <span>${goal <= 0 ? 'Defina uma meta acima' : (faltaMeta <= 0.01 ? '🎉 Meta batida!' : `Falta ${formatBRL(faltaMeta)}`)}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${faltaMeta > 0.01 ? 'primary' : ''}" style="width:${goal > 0 ? Math.max(2, pctGoal) : 0}%;"></div>
        </div>
      </div>
    `;

    const fcListEl = document.getElementById('fixedCostsList');
    if (fixedList.length === 0) {
      fcListEl.innerHTML = '<div class="item-sub">Nenhum custo fixo recorrente cadastrado ainda.</div>';
    } else {
      fcListEl.innerHTML = fixedList.map((fc) => `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(fc.name)} <span class="status-pill">${escapeHtml(fc.category || 'Fixos')}</span></div>
          </div>
          <div class="item-right">
            <strong>${formatBRL(fc.amount)}</strong>
            <button type="button" class="btn btn-secondary btn-xs" data-edit-fc="${escapeHtml(fc.id)}">✏️</button>
            <button type="button" class="btn btn-danger btn-xs" data-del-fc="${escapeHtml(fc.id)}">✕</button>
          </div>
        </div>
      `).join('');
    }

    const postBtn = document.getElementById('btnPostFixedCostsMonth');
    if (postBtn) {
      const already = Boolean(state.settings.postedFixedMonths && state.settings.postedFixedMonths[curM]);
      postBtn.classList.toggle('hidden', fixedList.length === 0);
      postBtn.textContent = already
        ? `✓ Custos fixos de ${curM} já lançados (toque para relançar)`
        : `📥 Lançar custos fixos de ${curM} (${formatBRL(totalFixed)}) no Extrato`;
    }
  }

  function renderFinanceView() {
    document.querySelectorAll('#financeModeTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.finmode === state.financeMode);
    });
    document.getElementById('subviewFinSummary').classList.toggle('hidden', state.financeMode !== 'summary');
    document.getElementById('subviewFinReceivables').classList.toggle('hidden', state.financeMode !== 'receivables');
    document.getElementById('subviewFinGoals').classList.toggle('hidden', state.financeMode !== 'goals');

    const recBadge = document.getElementById('receivablesCountBadge');
    if (recBadge) recBadge.textContent = getOpenReceivablesOrders().length;

    if (state.currentView === 'finance') {
      document.getElementById('topTitle').textContent = state.financeMode === 'receivables'
        ? 'Contas a Receber'
        : (state.financeMode === 'goals' ? 'Metas & Fixos' : 'Financeiro');
      const btnTop = document.getElementById('btnTopAction');
      btnTop.textContent = state.financeMode === 'goals' ? '+ Custo Fixo' : '+ Lançar';
      btnTop.classList.remove('hidden');
    }

    if (state.financeMode === 'receivables') {
      renderFinanceReceivablesView();
      return;
    }
    if (state.financeMode === 'goals') {
      renderFinanceGoalsView();
      return;
    }

    document.getElementById('finPeriodChips').innerHTML = FIN_PERIODS.map((p) => `
      <button class="chip ${state.finPeriod === p.key ? 'active' : ''}" data-fin-period="${p.key}">
        ${escapeHtml(p.label)}
      </button>
    `).join('');

    const controls = document.getElementById('finDateControls');
    if (state.finPeriod === 'month') {
      controls.innerHTML = `
        <div class="form-group full" style="margin-bottom:0;">
          <label for="inpFinMonth">Selecione o mês</label>
          <input id="inpFinMonth" type="month" value="${escapeHtml(state.finMonth)}" />
        </div>
      `;
      document.getElementById('inpFinMonth').onchange = (e) => {
        if (e.target.value) {
          state.finMonth = e.target.value;
          renderFinanceView();
        }
      };
    } else if (state.finPeriod === 'year') {
      const curY = new Date().getFullYear();
      const years = [curY - 2, curY - 1, curY, curY + 1];
      controls.innerHTML = `
        <div class="form-group full" style="margin-bottom:0;">
          <label for="inpFinYear">Selecione o ano</label>
          <select id="inpFinYear">
            ${years.map((y) => `<option value="${y}" ${Number(state.finYear) === y ? 'selected' : ''}>${y}</option>`).join('')}
          </select>
        </div>
      `;
      document.getElementById('inpFinYear').onchange = (e) => {
        state.finYear = Number(e.target.value);
        renderFinanceView();
      };
    } else if (state.finPeriod === 'custom') {
      controls.innerHTML = `
        <div class="form-group" style="margin-bottom:0;">
          <label for="inpFinStart">Data inicial</label>
          <input id="inpFinStart" type="date" value="${escapeHtml(state.finStartDate)}" />
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label for="inpFinEnd">Data final</label>
          <input id="inpFinEnd" type="date" value="${escapeHtml(state.finEndDate)}" />
        </div>
      `;
      document.getElementById('inpFinStart').onchange = (e) => { state.finStartDate = e.target.value; renderFinanceView(); };
      document.getElementById('inpFinEnd').onchange = (e) => { state.finEndDate = e.target.value; renderFinanceView(); };
    } else {
      controls.innerHTML = '';
    }

    const range = getFinanceDateRange();
    document.getElementById('finRangeLabel').textContent = range.label;

    const inRange = state.transactions
      .filter((t) => t.date >= range.start && t.date <= range.end)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.createdAt || 0) - (a.createdAt || 0));

    const vendas = inRange.filter((t) => t.type === 'venda').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const comprasEstoque = inRange.filter((t) => t.type === 'compra_estoque').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const despesas = inRange.filter((t) => t.type === 'despesa').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const saldoCaixa = vendas - comprasEstoque - despesas;

    document.getElementById('finCashflowKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val sage">${formatBRL(vendas)}</div>
        <div class="kpi-lbl">Vendas / Entradas</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(comprasEstoque)}</div>
        <div class="kpi-lbl">Compras de Estoque</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val danger">${formatBRL(despesas)}</div>
        <div class="kpi-lbl">Outras Despesas</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val ${saldoCaixa >= 0 ? 'sage' : 'danger'}">${formatBRL(saldoCaixa)}</div>
        <div class="kpi-lbl">Saldo de Caixa</div>
      </div>
    `;

    // Lucratividade Real por Competência:
    // Adiantamentos entram no Fluxo de Caixa quando recebidos, mas só entram no Lucro Real quando abatidos na peça (credito_usado)
    const vendasEfetivas = inRange
      .filter((t) => t.type === 'venda' && !isAdvanceTx(t))
      .reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const adiantamentosPeriodo = inRange
      .filter((t) => isAdvanceTx(t))
      .reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const creditosAbatidosPeriodo = inRange
      .filter((t) => t.type === 'credito_usado')
      .reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const receitaRealizada = vendasEfetivas + creditosAbatidosPeriodo;

    const accrualNoteEl = document.getElementById('finAccrualNote');
    if (accrualNoteEl) {
      if (adiantamentosPeriodo > 0.01 || creditosAbatidosPeriodo > 0.01) {
        accrualNoteEl.textContent = `Receita realizada: ${formatBRL(receitaRealizada)}`;
      } else {
        accrualNoteEl.textContent = '';
      }
    }

    const paidByProject = {};
    inRange.filter((t) => (t.type === 'venda' || t.type === 'credito_usado') && t.projectId).forEach((t) => {
      paidByProject[t.projectId] = (paidByProject[t.projectId] || 0) + (Number(t.amount) || 0);
    });

    let cmvMateriais = 0;
    let promoGainPeriod = 0;
    let horasVendidas = 0;
    for (const [projId, paidPeriod] of Object.entries(paidByProject)) {
      const proj = state.projects.find((p) => p.id === projId);
      if (!proj) continue;
      const calc = calculatePricing(proj);
      const denom = Math.max(calc.finalPrice, calc.depositPaid, paidPeriod, 1);
      const ratio = Math.min(1, paidPeriod / denom);
      cmvMateriais += calc.realMaterialsCost * ratio;
      promoGainPeriod += calc.promoSavings * ratio;
      horasVendidas += calc.hours * ratio;
    }

    const lucroLiquido = receitaRealizada - cmvMateriais - despesas;
    const valorHoraReal = horasVendidas > 0.05 ? lucroLiquido / horasVendidas : null;

    document.getElementById('finProfitKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(cmvMateriais)}</div>
        <div class="kpi-lbl">Custo Real Materiais</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val ${lucroLiquido >= 0 ? 'sage' : 'danger'}">${formatBRL(lucroLiquido)}</div>
        <div class="kpi-lbl">Lucro Líquido Real</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val purple">${formatBRL(promoGainPeriod)}</div>
        <div class="kpi-lbl">Ganho Extra Promoções</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${valorHoraReal !== null ? `${formatBRL(valorHoraReal)}/h` : `${horasVendidas.toFixed(1)} h`}</div>
        <div class="kpi-lbl">${valorHoraReal !== null ? `Ganho/Hora (${horasVendidas.toFixed(1)}h)` : 'Horas nas Vendas'}</div>
      </div>
    `;

    renderMonthlySvgChart(range.chartYear);
    renderCategoryBars(inRange);
    renderProfitRanking();

    document.getElementById('finTypeChips').innerHTML = FIN_TX_FILTERS.map((f) => `
      <button class="chip ${state.finTxFilter === f.key ? 'active' : ''}" data-fin-txfilter="${f.key}">
        ${escapeHtml(f.label)}
      </button>
    `).join('');

    const filteredTx = inRange.filter((t) => state.finTxFilter === 'all' || t.type === state.finTxFilter);
    document.getElementById('finTxCount').textContent = `${filteredTx.length} ${filteredTx.length === 1 ? 'registro' : 'registros'}`;

    const txListEl = document.getElementById('finTxList');
    if (filteredTx.length === 0) {
      txListEl.innerHTML = '<div class="item-sub">Nenhuma movimentação neste período. Registre vendas nas peças, reposições no estoque ou toque em "+ Lançar".</div>';
      return;
    }

    txListEl.innerHTML = filteredTx.map((t) => {
      const isIncome = t.type === 'venda';
      const isCreditUse = t.type === 'credito_usado';
      const badgeCls = isIncome ? 'ok' : (isCreditUse ? 'blue' : (t.type === 'compra_estoque' ? 'blue' : 'out'));
      const badgeTxt = isIncome ? 'Venda' : (isCreditUse ? 'Crédito Abatido' : (t.type === 'compra_estoque' ? 'Estoque' : 'Despesa'));
      const valColor = isIncome ? 'var(--sage)' : (isCreditUse ? 'var(--blue)' : 'var(--danger)');
      const valPrefix = isIncome ? '+' : (isCreditUse ? '💳 ' : '−');
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(t.description)} <span class="status-pill ${badgeCls}">${badgeTxt}</span></div>
            <div class="item-sub">${formatDateBR(t.date)} · ${escapeHtml(t.category || 'Geral')} · ${escapeHtml(t.paymentMethod || 'Pix')}${isCreditUse ? ' · (não duplica caixa)' : ''}</div>
          </div>
          <div class="item-right">
            <strong style="color:${valColor};">${valPrefix}${formatBRL(t.amount)}</strong>
            <button class="btn btn-secondary btn-xs" data-edit-tx="${escapeHtml(t.id)}" title="Editar lançamento">✏️</button>
            <button class="btn btn-danger btn-xs" data-del-tx="${escapeHtml(t.id)}" title="${isCreditUse ? 'Excluir e devolver crédito à cliente' : 'Excluir lançamento'}">✕</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderMonthlySvgChart(year) {
    document.getElementById('finChartTitle').textContent = `Evolução Mensal — ${year}`;
    const months = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const data = months.map((label, idx) => {
      const prefix = `${year}-${String(idx + 1).padStart(2, '0')}`;
      const list = state.transactions.filter((t) => String(t.date || '').startsWith(prefix));
      return {
        label,
        venda: list.filter((t) => t.type === 'venda').reduce((s, t) => s + (Number(t.amount) || 0), 0),
        estoque: list.filter((t) => t.type === 'compra_estoque').reduce((s, t) => s + (Number(t.amount) || 0), 0),
        despesa: list.filter((t) => t.type === 'despesa').reduce((s, t) => s + (Number(t.amount) || 0), 0)
      };
    });

    const maxVal = Math.max(100, ...data.flatMap((d) => [d.venda, d.estoque, d.despesa]));
    const W = 640;
    const H = 185;
    const padL = 12;
    const padR = 12;
    const padT = 14;
    const padB = 28;
    const chartH = H - padT - padB;
    const colW = (W - padL - padR) / 12;
    const barW = Math.max(6, Math.floor((colW - 14) / 3));

    const barsSvg = data.map((d, i) => {
      const x0 = padL + i * colW + 5;
      const hV = (d.venda / maxVal) * chartH;
      const hE = (d.estoque / maxVal) * chartH;
      const hD = (d.despesa / maxVal) * chartH;
      const yV = padT + chartH - hV;
      const yE = padT + chartH - hE;
      const yD = padT + chartH - hD;
      const cx = padL + i * colW + colW / 2;

      return `
        <g>
          <rect x="${x0}" y="${yV}" width="${barW}" height="${Math.max(1, hV)}" rx="2" fill="#4F735F">
            <title>${d.label}: Vendas ${formatBRL(d.venda)}</title>
          </rect>
          <rect x="${x0 + barW + 2}" y="${yE}" width="${barW}" height="${Math.max(1, hE)}" rx="2" fill="#C26D53">
            <title>${d.label}: Compras Estoque ${formatBRL(d.estoque)}</title>
          </rect>
          <rect x="${x0 + (barW + 2) * 2}" y="${yD}" width="${barW}" height="${Math.max(1, hD)}" rx="2" fill="#B4751E">
            <title>${d.label}: Despesas ${formatBRL(d.despesa)}</title>
          </rect>
          <text x="${cx}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${d.label}</text>
        </g>
      `;
    }).join('');

    const gridLines = [0, 0.5, 1].map((frac) => {
      const y = padT + chartH * (1 - frac);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="${frac === 0 ? '0' : '3 3'}" />`;
    }).join('');

    document.getElementById('finMonthlyChart').innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; min-width:460px; height:auto; display:block;">
        ${gridLines}
        ${barsSvg}
      </svg>
    `;
  }

  function renderCategoryBars(inRange) {
    const outflows = inRange.filter((t) => t.type === 'compra_estoque' || t.type === 'despesa');
    const container = document.getElementById('finCategoryBars');
    if (outflows.length === 0) {
      container.innerHTML = '<div class="item-sub">Sem compras ou despesas registradas neste período.</div>';
      return;
    }

    const byCat = {};
    let total = 0;
    outflows.forEach((t) => {
      const cat = t.category || 'Outros';
      byCat[cat] = (byCat[cat] || 0) + (Number(t.amount) || 0);
      total += Number(t.amount) || 0;
    });

    const sorted = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
    container.innerHTML = sorted.map(([cat, val]) => {
      const pct = total > 0 ? (val / total) * 100 : 0;
      return `
        <div class="bar-row">
          <div class="bar-header">
            <span><strong>${escapeHtml(cat)}</strong> (${pct.toFixed(0)}%)</span>
            <span>${formatBRL(val)}</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width:${Math.max(3, pct)}%;"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderProfitRanking() {
    const chipsEl = document.getElementById('finRankingSortChips');
    const listEl = document.getElementById('finProfitRankingList');
    if (!chipsEl || !listEl) return;

    chipsEl.innerHTML = RANKING_SORTS.map((s) => `
      <button class="chip ${state.finRankingSort === s.key ? 'active' : ''}" data-rank-sort="${s.key}">
        ${escapeHtml(s.label)}
      </button>
    `).join('');

    const confirmed = state.projects.filter((p) => p.status !== 'Em orçamento' || getProjectPaidTotal(p) > 0.01);
    const map = {};
    confirmed.forEach((order) => {
      const c = calculatePricing(order);
      c.itemsBreakdown.forEach(({ item, calc }) => {
        const name = (item.name || 'Peça').trim();
        const key = item.modelId ? `mod:${item.modelId}` : `name:${name.toLowerCase()}`;
        if (!map[key]) {
          map[key] = { name, units: 0, revenue: 0, realProfit: 0, hours: 0, ordersCount: 0 };
        }
        map[key].units += calc.quantity;
        map[key].revenue += calc.finalPrice;
        map[key].realProfit += calc.finalRealContribution;
        map[key].hours += calc.hours;
        map[key].ordersCount += 1;
      });
    });

    const list = Object.values(map).map((x) => ({
      ...x,
      marginPct: x.revenue > 0.01 ? (x.realProfit / x.revenue) * 100 : 0,
      hourly: x.hours > 0.01 ? x.realProfit / x.hours : null
    }));

    if (state.finRankingSort === 'units') {
      list.sort((a, b) => b.units - a.units || b.realProfit - a.realProfit);
    } else if (state.finRankingSort === 'hourly') {
      list.sort((a, b) => (b.hourly ?? -1) - (a.hourly ?? -1) || b.realProfit - a.realProfit);
    } else {
      list.sort((a, b) => b.realProfit - a.realProfit || b.units - a.units);
    }

    const top = list.slice(0, 8);
    if (top.length === 0) {
      listEl.innerHTML = '<div class="item-sub">Confirme pedidos para ver aqui quais peças mais vendem, lucram mais e pagam melhor por hora.</div>';
      return;
    }

    const medals = ['🥇', '🥈', '🥉'];
    listEl.innerHTML = top.map((row, idx) => {
      const prefix = medals[idx] || `#${idx + 1}`;
      const pColor = row.realProfit >= 0 ? 'var(--sage)' : 'var(--danger)';
      const hTxt = row.hourly !== null ? ` · <strong>${formatBRL(row.hourly)}/h</strong>` : '';
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${prefix} ${escapeHtml(row.name)} <span class="status-pill blue">${row.units} un</span></div>
            <div class="item-sub">Faturamento: ${formatBRL(row.revenue)} · Margem: ${row.marginPct.toFixed(0)}%${hTxt}</div>
          </div>
          <div class="item-right">
            <strong style="color:${pColor};">${formatBRL(row.realProfit)}</strong>
          </div>
        </div>
      `;
    }).join('');
  }

  // =========================================================================
  // 15. RENDERIZAÇÃO: AJUSTES, CATEGORIAS, MENSAGENS PADRÃO & BACKUP
  // =========================================================================
  function getSalesChannels() {
    const list = state.settings.salesChannels;
    return Array.isArray(list) && list.length > 0 ? list : DEFAULT_SALES_CHANNELS.map((c) => ({ ...c }));
  }

  function renderChannelsConfigList() {
    const el = document.getElementById('channelsConfigList');
    if (!el) return;
    const list = getSalesChannels();
    el.innerHTML = list.map((ch) => {
      const desc = ch.discountPct > 0
        ? `Desconto de ${ch.discountPct}%`
        : (ch.feePct > 0 ? `Taxa de ${ch.feePct}%` : 'Sem taxa (0%)');
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(ch.name)}</div>
            <div class="item-sub">${escapeHtml(desc)}</div>
          </div>
          <div class="item-right">
            <button type="button" class="btn btn-secondary btn-xs" data-edit-channel="${escapeHtml(ch.id)}">✏️ Editar</button>
          </div>
        </div>
      `;
    }).join('');
  }

  function openEditChannelModal(channel) {
    openModal(`
      <h3 style="margin:0 0 10px;">Editar Canal — ${escapeHtml(channel.name)}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="chEdName">Nome do canal *</label>
          <input id="chEdName" type="text" value="${escapeHtml(channel.name)}" />
        </div>
        <div class="form-group">
          <label for="chEdFee">Taxa do canal / cartão (%)</label>
          <input id="chEdFee" type="number" step="0.01" min="0" max="80" value="${Number(channel.feePct || 0)}" />
        </div>
        <div class="form-group">
          <label for="chEdDisc">Desconto do canal (% — ex: Atacado)</label>
          <input id="chEdDisc" type="number" step="0.5" min="0" max="80" value="${Number(channel.discountPct || 0)}" />
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelChEd" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveChEd" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);
    document.getElementById('btnCancelChEd').onclick = closeModal;
    document.getElementById('btnSaveChEd').onclick = async () => {
      const name = document.getElementById('chEdName').value.trim();
      if (!name) return showToast('Informe o nome do canal.');
      const feePct = Math.min(80, Math.max(0, Number(document.getElementById('chEdFee').value) || 0));
      const discountPct = Math.min(80, Math.max(0, Number(document.getElementById('chEdDisc').value) || 0));
      const list = getSalesChannels().map((c) => (c.id === channel.id ? { ...c, name, feePct, discountPct } : c));
      state.settings.salesChannels = list;
      await dbPut('settings', state.settings);
      await markDataChanged();
      closeModal();
      renderChannelsConfigList();
    applySalesChannelsUI();
      showToast('Canal atualizado!');
    };
  }

  function applyThemeUI(isDark) {
    const dark = Boolean(isDark);
    if (dark) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    try {
      localStorage.setItem('atelie_dark_mode', dark ? '1' : '0');
    } catch (e) {}
    const btn = document.getElementById('btnThemeToggle');
    if (btn) btn.textContent = dark ? '☀️' : '🌙';
    const chk = document.getElementById('chkDarkMode');
    if (chk) chk.checked = dark;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', dark ? '#181614' : '#C26D53');
  }

  async function setDarkMode(isDark) {
    state.settings.darkMode = Boolean(isDark);
    applyThemeUI(state.settings.darkMode);
    await dbPut('settings', state.settings);
  }

  async function forceUpdateApp() {
    if (!confirm('Limpar o cache de arquivos e recarregar o aplicativo na versão mais recente? Seus dados (pedidos, clientes, estoque e financeiro) NÃO serão apagados.')) {
      return;
    }
    showToast('Atualizando aplicativo...');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.update().catch(() => {})));
      }
    } catch (e) {
      console.warn(e);
    }
    const base = window.location.href.split('?')[0].split('#')[0];
    window.location.replace(`${base}?v=${APP_VERSION}_${Date.now()}`);
  }

  function renderSettingsView() {
    const nameEl = document.getElementById('setAtelieName');
    if (nameEl) nameEl.value = state.settings.atelieName || 'Ateliê Crochê';
    const contactEl = document.getElementById('setAtelieContact');
    if (contactEl) contactEl.value = state.settings.atelieContact || '';
    const logoPrev = document.getElementById('setLogoPreview');
    const btnRemLogo = document.getElementById('btnRemoveSetLogo');
    const savedLogo = state.settings.atelieLogo || '';
    if (logoPrev) {
      logoPrev.innerHTML = savedLogo
        ? `<img src="${savedLogo}" alt="Logo" style="width:100%;height:100%;object-fit:contain;" />`
        : '🏷️';
    }
    if (btnRemLogo) btnRemLogo.classList.toggle('hidden', !savedLogo);
    const chkDark = document.getElementById('chkDarkMode');
    if (chkDark) chkDark.checked = Boolean(state.settings.darkMode);
    const verBadge = document.getElementById('appVersionBadge');
    if (verBadge) verBadge.textContent = `v${APP_VERSION}`;
    const verDetails = document.getElementById('appVersionDetails');
    if (verDetails) {
      verDetails.innerHTML = `<strong>Ateliê Crochê PWA v${APP_VERSION}</strong> · Banco local IndexedDB v${DB_VERSION} · ${state.projects.length} pedido(s), ${state.models.length} modelo(s), ${state.clients.length} cliente(s) e ${state.inventory.length} item(ns) no estoque.`;
    }
    document.getElementById('setHourlyRate').value = state.settings.hourlyRate;
    document.getElementById('setOverhead').value = state.settings.overheadPercent;
    document.getElementById('setProfitMargin').value = state.settings.profitMargin;
    document.getElementById('setSalesFee').value = state.settings.salesFeePercent ?? 0;
    document.getElementById('setBackupDays').value = state.settings.backupReminderDays || 7;
    document.getElementById('setPixKey').value = state.settings.pixKey || '';
    document.getElementById('setCareDefault').value = state.settings.careDefault || '';

    renderCategoriesTags();
    renderTemplatesList();
    renderChannelsConfigList();

    const persistEl = document.getElementById('storagePersistInfo');
    if (storagePersisted === true) {
      persistEl.innerHTML = '🛡️ <strong>Armazenamento persistente ativo:</strong> este aparelho protege seus dados contra limpeza automática de cache.';
    } else {
      persistEl.innerHTML = '💾 <strong>Armazenamento local ativo (IndexedDB):</strong> instale na tela inicial e faça backups periódicos.';
    }

    const lastEl = document.getElementById('lastBackupInfo');
    if (state.settings.lastBackupAt) {
      lastEl.textContent = `Último backup: ${formatDateTime(state.settings.lastBackupAt)} · Alterações desde então: ${state.settings.changesSinceBackup || 0}`;
    } else {
      lastEl.textContent = `Nenhum backup realizado ainda · Alterações pendentes: ${state.settings.changesSinceBackup || 0}`;
    }
  }

  function renderCategoriesTags() {
    const cats = getProductCategories();
    const el = document.getElementById('categoriesTagsList');
    el.innerHTML = cats.map((cat) => `
      <span class="cat-tag">
        <span>${getCategoryEmoji(cat)} ${escapeHtml(cat)}</span>
        <button type="button" data-del-cat="${escapeHtml(cat)}" title="Remover categoria">✕</button>
      </span>
    `).join('');
  }

  function renderTemplatesList() {
    const tpls = state.settings.messageTemplates || [];
    const el = document.getElementById('templatesList');
    if (tpls.length === 0) {
      el.innerHTML = '<div class="item-sub">Nenhum modelo cadastrado.</div>';
      return;
    }

    el.innerHTML = tpls.map((t) => `
      <div class="item-row">
        <div class="item-info">
          <div class="item-title">
            ${escapeHtml(t.title)}
            <span class="status-pill ${t.type === 'cobranca' ? 'ok' : 'blue'}">${t.type === 'cobranca' ? 'Cobrança (Peça Pronta)' : 'Orçamento'}</span>
          </div>
          <div class="item-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(t.body.replace(/\n/g, ' '))}</div>
        </div>
        <div class="item-right">
          <button class="btn btn-secondary btn-xs" data-edit-tpl="${escapeHtml(t.id)}">Editar</button>
          <button class="btn btn-danger btn-xs" data-del-tpl="${escapeHtml(t.id)}">✕</button>
        </div>
      </div>
    `).join('');
  }

  // =========================================================================
  // 16. MODAIS DE CRIAÇÃO & EDIÇÃO (PEÇA, ESTOQUE COM PROMOÇÃO, FINANCEIRO)
  // =========================================================================
  function openNewProjectModal(preselectClientId = '') {
    const renderClientOptions = (selectedId) => {
      const sorted = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
      return `<option value="">— Pronta entrega / Sem cliente —</option>` +
        sorted.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${escapeHtml(c.name)}${c.phone ? ` (${escapeHtml(c.phone)})` : ''}</option>`).join('');
    };

    const sortedModels = [...state.models].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

    openModal(`
      <h3 style="margin:0 0 10px;">Novo Pedido</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="newProjClientId">Cliente</label>
          <div style="display:flex; gap:8px;">
            <select id="newProjClientId" style="flex:1;">${renderClientOptions(preselectClientId)}</select>
            <button id="btnNewClientFromProj" type="button" class="btn btn-secondary btn-sm">+ Novo</button>
          </div>
        </div>
        <div class="form-group">
          <label for="newProjStatus">Status inicial</label>
          <select id="newProjStatus">
            <option value="Em orçamento">Em orçamento</option>
            <option value="Em produção" selected>Em produção</option>
            <option value="Aguardando material">Aguardando material</option>
            <option value="Pronta entrega">Pronta entrega</option>
          </select>
        </div>
        <div class="form-group">
          <label for="newProjDue">Entrega (opcional)</label>
          <input id="newProjDue" type="date" />
        </div>
      </div>

      <div style="border-top:1px solid var(--border); padding-top:10px; margin-top:4px;">
        <div class="item-title" style="margin-bottom:8px;">1ª Peça do Pedido <span class="item-sub">(você pode adicionar mais peças depois)</span></div>
        ${sortedModels.length > 0 ? `
          <div class="form-group">
            <label for="newProjModelId">Puxar do Catálogo (opcional)</label>
            <select id="newProjModelId">
              <option value="">— Criar peça exclusiva do zero —</option>
              ${sortedModels.map((m) => {
                const ev = evaluateModelPricing(m);
                return `<option value="${escapeHtml(m.id)}">⭐ ${escapeHtml(m.name)} (${formatBRL(ev.suggestedUnitPrice)}/un)</option>`;
              }).join('')}
            </select>
          </div>
        ` : ''}
        <div class="form-grid">
          <div class="form-group full">
            <label for="newProjName">Nome da Peça *</label>
            <input id="newProjName" type="text" placeholder="Ex: Bolsa Tiracolo / Chaveiro Estrela" autofocus />
          </div>
          <div class="form-group">
            <label for="newProjQty">Quantidade (×)</label>
            <input id="newProjQty" type="number" min="1" step="1" value="1" />
          </div>
          <div class="form-group">
            <label for="newProjFixedPrice">Preço fixo/un (R$ — opc.)</label>
            <input id="newProjFixedPrice" type="number" step="0.5" min="0" placeholder="Vazio = automático" />
          </div>
          <div class="form-group full">
            <label for="newProjNeedle">Agulha (mm — opcional)</label>
            <input id="newProjNeedle" type="text" placeholder="Ex: 5.5 mm" />
          </div>
        </div>
      </div>

      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelModal" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnCreateProjectConfirm" class="btn btn-primary" style="flex:1;">Criar Pedido</button>
      </div>
    `);

    document.getElementById('btnCancelModal').onclick = closeModal;

    const selMod = document.getElementById('newProjModelId');
    if (selMod) {
      selMod.onchange = () => {
        const mod = state.models.find((m) => m.id === selMod.value);
        if (mod) {
          document.getElementById('newProjName').value = mod.name || '';
          document.getElementById('newProjNeedle').value = mod.needleMm || '';
          document.getElementById('newProjFixedPrice').value = Number(mod.fixedUnitPrice) > 0 ? Number(mod.fixedUnitPrice).toFixed(2) : '';
        }
      };
    }

    document.getElementById('btnNewClientFromProj').onclick = () => {
      const savedName = document.getElementById('newProjName').value;
      const savedStatus = document.getElementById('newProjStatus').value;
      const savedNeedle = document.getElementById('newProjNeedle').value;
      const savedQty = document.getElementById('newProjQty').value;
      openClientModal(null, (createdClient) => {
        openNewProjectModal(createdClient.id);
        document.getElementById('newProjName').value = savedName;
        document.getElementById('newProjStatus').value = savedStatus;
        document.getElementById('newProjNeedle').value = savedNeedle;
        document.getElementById('newProjQty').value = savedQty;
      });
    };

    document.getElementById('btnCreateProjectConfirm').onclick = () => withButtonLock('btnCreateProjectConfirm', async () => {
      const name = document.getElementById('newProjName').value.trim();
      if (!name) return showToast('Informe o nome da peça.');
      const qty = Math.max(1, Math.floor(Number(document.getElementById('newProjQty').value) || 1));
      const status = document.getElementById('newProjStatus').value;
      const dueDate = document.getElementById('newProjDue').value || '';
      const clientId = document.getElementById('newProjClientId').value;
      const linked = getClientById(clientId);
      const chosenModId = selMod ? selMod.value : '';
      const chosenMod = chosenModId ? state.models.find((m) => m.id === chosenModId) : null;

      let firstItem;
      let orderPricing = {
        hourlyRate: state.settings.hourlyRate,
        overheadPercent: state.settings.overheadPercent,
        profitMargin: state.settings.profitMargin,
        salesFeePercent: state.settings.salesFeePercent ?? 0,
        careInstructions: state.settings.careDefault
      };

      const fixedPriceVal = Math.max(0, Number(document.getElementById('newProjFixedPrice').value) || 0);
      if (chosenMod) {
        firstItem = buildOrderItemFromModel(chosenMod, qty, name);
        if (document.getElementById('newProjFixedPrice').value.trim() !== '') {
          firstItem.fixedUnitPrice = fixedPriceVal > 0 ? Number(fixedPriceVal.toFixed(2)) : 0;
        }
        orderPricing = {
          hourlyRate: chosenMod.hourlyRate ?? state.settings.hourlyRate,
          overheadPercent: chosenMod.overheadPercent ?? state.settings.overheadPercent,
          profitMargin: chosenMod.profitMargin ?? state.settings.profitMargin,
          salesFeePercent: chosenMod.salesFeePercent ?? state.settings.salesFeePercent ?? 0,
          careInstructions: chosenMod.careInstructions || state.settings.careDefault
        };
      } else {
        firstItem = createEmptyOrderItem({
          name,
          quantity: qty,
          fixedUnitPrice: fixedPriceVal > 0 ? Number(fixedPriceVal.toFixed(2)) : 0,
          needleMm: document.getElementById('newProjNeedle').value.trim(),
          careInstructions: state.settings.careDefault
        });
      }

      const newOrder = {
        id: uid(),
        schemaVersion: 4,
        name,
        status,
        clientId: linked ? linked.id : '',
        clientName: linked ? linked.name : '',
        clientPhone: linked ? (linked.phone || '') : '',
        dueDate,
        ...orderPricing,
        depositPaid: 0,
        depositMigrated: true,
        salePriceOverride: 0,
        discountPercent: 0,
        discountMode: '',
        items: [firstItem],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveProject(newOrder);
      closeModal();
      state.currentDetailTab = chosenMod ? 'pricing' : 'timer';
      switchView('detail', newOrder.id, firstItem.id);
      showToast('Pedido criado!');

      if (chosenMod && status !== 'Em orçamento' && getPendingStockMaterials(newOrder).length > 0) {
        openDeductPromptModal(newOrder, status);
      }
    });
  }

  function openStockItemModal(editItem = null) {
    const isEdit = Boolean(editItem);
    let tempPhoto = isEdit ? (editItem.photo || '') : '';
    const cats = [...getProductCategories()];
    if (isEdit && editItem.category && !cats.includes(editItem.category)) {
      cats.push(editItem.category);
    }

    openModal(`
      <h3 style="margin:0 0 12px;">${isEdit ? 'Editar Produto do Estoque' : 'Novo Produto no Estoque'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="stkName">Nome do produto *</label>
          <input id="stkName" type="text" value="${escapeHtml(isEdit ? editItem.name : '')}" placeholder="Ex: Fio de Malha Terracota / Fecho Mosquetão" />
        </div>
        <div class="form-group">
          <label for="stkCategory">Categoria</label>
          <select id="stkCategory">
            ${cats.map((c) => `<option value="${escapeHtml(c)}" ${isEdit && editItem.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="stkUnitType">Controle em</label>
          <select id="stkUnitType" ${isEdit ? 'disabled' : ''}>
            <option value="g" ${isEdit && editItem.unitType === 'g' ? 'selected' : ''}>Gramas (g)</option>
            <option value="un" ${isEdit && editItem.unitType === 'un' ? 'selected' : ''}>Unidades (un)</option>
          </select>
        </div>
        <div class="form-group">
          <label for="stkColorLot">Cor / Especificação</label>
          <input id="stkColorLot" type="text" value="${escapeHtml(isEdit ? editItem.colorLot : '')}" placeholder="Ex: Terracota / Dourado" />
        </div>
        <div class="form-group">
          <label for="stkMinStock">Alerta estoque baixo</label>
          <input id="stkMinStock" type="number" min="0" value="${isEdit ? (editItem.minStock || 0) : 0}" placeholder="Ex: 200 ou 10" />
        </div>
        <div class="form-group full">
          <label for="stkSupplierUrl">Link da loja / fornecedor (Shopee, ML, etc.)</label>
          <input id="stkSupplierUrl" type="url" value="${escapeHtml(isEdit ? editItem.supplierUrl : '')}" placeholder="https://..." />
        </div>
        <div class="form-group full">
          <label>Foto do produto (comprimida)</label>
          <div style="display:flex; gap:10px; align-items:center;">
            <div id="stkPhotoPreview" class="project-thumb" style="width:58px;height:58px;">
              ${tempPhoto ? `<img src="${tempPhoto}" />` : '📷'}
            </div>
            <label for="stkPhotoFile" class="btn btn-secondary btn-sm" style="margin:0;">Escolher foto</label>
            <input id="stkPhotoFile" type="file" accept="image/*" class="hidden" />
            <button id="btnRemoveStkPhoto" class="btn btn-danger btn-xs ${tempPhoto ? '' : 'hidden'}">Remover</button>
          </div>
        </div>
      </div>

      ${!isEdit ? `
        <div style="border-top:1px solid var(--border); padding-top:12px; margin-top:4px;">
          <div class="item-title" style="margin-bottom:4px;">Compra Inicial (Lote #1)</div>
          <div class="item-sub" style="margin-bottom:9px;">
            Informe o peso/qtd e valor do <strong>rolo ou pacote inteiro</strong>. Se já estiver aberto, informe quanto ainda tem agora que o app calcula o valor proporcional sozinho.
          </div>
          <div class="form-grid">
            <div class="form-group">
              <label for="stkInitQty" id="lblStkInitQty">Peso do rolo fechado (g) *</label>
              <input id="stkInitQty" type="number" step="0.1" min="0.1" placeholder="Ex: 500" />
            </div>
            <div class="form-group">
              <label for="stkInitRemaining" id="lblStkInitRem">Quanto ainda tem agora (opcional)</label>
              <input id="stkInitRemaining" type="number" step="0.1" min="0" placeholder="Vazio = inteiro" />
            </div>
            <div class="form-group">
              <label for="stkInitPaid">Valor pago no inteiro (R$) *</label>
              <input id="stkInitPaid" type="number" step="0.01" min="0" placeholder="Ex: 16.00" />
            </div>
            <div class="form-group">
              <label for="stkInitRegular">Valor comum do inteiro (opcional)</label>
              <input id="stkInitRegular" type="number" step="0.01" min="0" placeholder="Ex: 19.00" />
            </div>
            <div class="form-group full">
              <label for="stkInitShip">Frete pago nesta compra (R$ — opcional, rateado no custo)</label>
              <input id="stkInitShip" type="number" step="0.01" min="0" placeholder="0.00" />
            </div>
            <div class="form-group full hidden" id="stkInitPromoHint" style="background:var(--surface-soft); border-radius:10px; padding:9px 10px; margin-top:-4px; margin-bottom:10px; font-size:0.8rem;"></div>
            <div class="form-group full" style="margin-bottom:0;">
              <div class="form-grid stack-xs">
                <div class="form-group">
                  <label for="stkInitDate">Data da compra</label>
                  <input id="stkInitDate" type="date" value="${todayISO()}" />
                </div>
                <div class="form-group">
                  <label for="stkInitMethod">Pagamento</label>
                  <select id="stkInitMethod">
                    <option value="Pix">Pix</option>
                    <option value="Cartão">Cartão</option>
                    <option value="Dinheiro">Dinheiro</option>
                  </select>
                </div>
              </div>
            </div>
          </div>
          <label class="checkbox-row">
            <input id="chkStkLaunchFin" type="checkbox" checked />
            <span>Lançar o valor pago automaticamente no Financeiro</span>
          </label>
          <div id="stkFinAutoNote" class="item-sub hidden" style="margin-top:-6px; margin-bottom:6px; color:var(--amber);"></div>
        </div>
      ` : ''}

      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelStk" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        ${isEdit ? '<button id="btnDelStk" class="btn btn-danger">Excluir</button>' : ''}
        <button id="btnSaveStk" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelStk').onclick = closeModal;

    if (!isEdit) {
      let userTouchedFin = false;
      const chkFin = document.getElementById('chkStkLaunchFin');
      const finNote = document.getElementById('stkFinAutoNote');

      const updateUnitLabels = () => {
        const u = document.getElementById('stkUnitType').value;
        document.getElementById('lblStkInitQty').textContent = u === 'g'
          ? 'Peso do rolo fechado (g) *'
          : 'Qtd do pacote fechado (un) *';
        document.getElementById('lblStkInitRem').textContent = u === 'g'
          ? 'Quanto ainda tem agora (g — opcional)'
          : 'Qtd ainda disponível (un — opcional)';
        document.getElementById('stkInitQty').placeholder = u === 'g' ? 'Ex: 500' : 'Ex: 100';
      };

      const updateInitPreview = () => {
        const u = document.getElementById('stkUnitType').value;
        const fullQty = Number(document.getElementById('stkInitQty').value);
        const remRaw = document.getElementById('stkInitRemaining').value.trim();
        const hasRem = remRaw !== '';
        const remQty = hasRem ? Number(remRaw) : fullQty;
        const prodPaid = Number(document.getElementById('stkInitPaid').value);
        const shipCost = Math.max(0, Number(document.getElementById('stkInitShip').value) || 0);
        const paid = prodPaid + shipCost;
        const regInput = Number(document.getElementById('stkInitRegular').value);
        const regTotal = (regInput > 0 ? regInput : prodPaid) + shipCost;
        const hintEl = document.getElementById('stkInitPromoHint');

        const isPartial = hasRem && !isNaN(remQty) && fullQty > 0 && remQty < fullQty;
        if (!userTouchedFin) {
          if (isPartial) {
            chkFin.checked = false;
            finNote.textContent = 'Desmarcado automaticamente porque o rolo/pacote já estava aberto — marque se quiser lançar o valor pago no Financeiro.';
            finNote.classList.remove('hidden');
          } else {
            chkFin.checked = true;
            finNote.classList.add('hidden');
            finNote.textContent = '';
          }
        }

        if (!fullQty || fullQty <= 0 || isNaN(paid) || paid < 0 || document.getElementById('stkInitPaid').value.trim() === '') {
          hintEl.classList.add('hidden');
          hintEl.innerHTML = '';
          return;
        }

        const unitP = paid / fullQty;
        const regUnitP = regTotal / fullQty;
        const lines = [];

        if (hasRem && (isNaN(remQty) || remQty < 0 || remQty > fullQty)) {
          lines.push(`<span style="color:var(--danger);font-weight:700;">⚠️ A quantidade atual deve estar entre 0 e ${formatQty(fullQty, u)}.</span>`);
        } else if (isPartial) {
          const propPaid = remQty * unitP;
          const propReg = remQty * regUnitP;
          let propLine = `⚖️ <strong>Saldo restante (${formatQty(remQty, u)}):</strong> vale <strong>${formatBRL(propPaid)}</strong> pago`;
          if (regTotal > paid + 0.009) {
            propLine += ` · <strong style="color:var(--purple);">${formatBRL(propReg)}</strong> no orçamento`;
          }
          lines.push(propLine);
        }

        let unitLine = `Custo calculado: <strong>${formatUnitCost(unitP, u)}</strong>`;
        if (regTotal > paid + 0.009) {
          const save = regTotal - paid;
          const pct = (save / regTotal) * 100;
          unitLine += ` · Orçamento: <strong style="color:var(--purple);">${formatUnitCost(regUnitP, u)}</strong> (🏷️ promo −${pct.toFixed(0)}%)`;
        }
        lines.push(unitLine);

        hintEl.innerHTML = lines.join('<br />');
        hintEl.classList.remove('hidden');
      };

      chkFin.onchange = () => {
        userTouchedFin = true;
        finNote.classList.add('hidden');
      };
      document.getElementById('stkUnitType').onchange = () => {
        updateUnitLabels();
        updateInitPreview();
      };
      ['stkInitQty', 'stkInitRemaining', 'stkInitPaid', 'stkInitRegular', 'stkInitShip'].forEach((id) => {
        document.getElementById(id).oninput = updateInitPreview;
      });
      updateUnitLabels();
    }

    document.getElementById('stkPhotoFile').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        tempPhoto = await compressImage(file, 600, 0.72);
        document.getElementById('stkPhotoPreview').innerHTML = `<img src="${tempPhoto}" />`;
        document.getElementById('btnRemoveStkPhoto').classList.remove('hidden');
      } catch {
        showToast('Erro ao processar foto.');
      }
    };

    document.getElementById('btnRemoveStkPhoto').onclick = () => {
      tempPhoto = '';
      document.getElementById('stkPhotoPreview').innerHTML = '📷';
      document.getElementById('btnRemoveStkPhoto').classList.add('hidden');
    };

    if (isEdit) {
      document.getElementById('btnDelStk').onclick = async () => {
        const linkedTxs = state.transactions.filter((t) => t.stockItemId === editItem.id);
        const linkedProjs = state.projects.filter((p) => getOrderItems(p).some((it) => (it.materials || []).some((m) => m.stockItemId === editItem.id)));

        if (linkedTxs.length === 0 && linkedProjs.length === 0) {
          if (!confirm(`Excluir "${editItem.name}" do estoque?`)) return;
          await dbDelete('inventory', editItem.id);
          state.inventory = state.inventory.filter((i) => i.id !== editItem.id);
          await markDataChanged();
          closeModal();
          renderStockView();
          showToast('Produto excluído.');
          return;
        }

        openModal(`
          <h3 style="margin:0 0 8px;">Excluir "${escapeHtml(editItem.name)}"?</h3>
          <p class="item-sub" style="margin:0 0 12px;">
            ${linkedProjs.length > 0 ? `• Usado em <strong>${linkedProjs.length} ${linkedProjs.length === 1 ? 'pedido' : 'pedidos'}</strong> (os custos nos pedidos serão mantidos).<br />` : ''}
            ${linkedTxs.length > 0 ? `• Possui <strong>${linkedTxs.length} ${linkedTxs.length === 1 ? 'lançamento' : 'lançamentos'}</strong> no Financeiro.` : ''}
          </p>
          ${linkedTxs.length > 0 ? `
            <label class="checkbox-row">
              <input id="chkDelStkFin" type="checkbox" checked />
              <span>Também remover os ${linkedTxs.length} lançamento(s) de compra do Financeiro</span>
            </label>
          ` : ''}
          <div style="display:flex; gap:8px; margin-top:12px;">
            <button id="btnCancelDelStk" class="btn btn-secondary" style="flex:1;">Cancelar</button>
            <button id="btnConfirmDelStk" class="btn btn-danger" style="flex:1;">Confirmar Exclusão</button>
          </div>
        `);

        document.getElementById('btnCancelDelStk').onclick = () => openStockItemModal(editItem);
        document.getElementById('btnConfirmDelStk').onclick = async () => {
          const removeFin = linkedTxs.length > 0 && document.getElementById('chkDelStkFin').checked;
          if (removeFin) {
            for (const tx of linkedTxs) {
              await dbDelete('transactions', tx.id);
            }
            const delIds = new Set(linkedTxs.map((t) => t.id));
            state.transactions = state.transactions.filter((t) => !delIds.has(t.id));
          }
          await dbDelete('inventory', editItem.id);
          state.inventory = state.inventory.filter((i) => i.id !== editItem.id);
          await markDataChanged();
          closeModal();
          renderStockView();
          showToast(removeFin ? 'Produto e lançamentos no Financeiro excluídos.' : 'Produto excluído.');
        };
      };
    }

    document.getElementById('btnSaveStk').onclick = () => withButtonLock('btnSaveStk', async () => {
      const name = document.getElementById('stkName').value.trim();
      if (!name) return showToast('Informe o nome do produto.');

      const category = document.getElementById('stkCategory').value;
      const unitType = document.getElementById('stkUnitType').value;
      const colorLot = document.getElementById('stkColorLot').value.trim();
      const minStock = Math.max(0, Number(document.getElementById('stkMinStock').value) || 0);
      const supplierUrl = document.getElementById('stkSupplierUrl').value.trim();

      if (isEdit) {
        editItem.name = name;
        editItem.category = category;
        editItem.colorLot = colorLot;
        editItem.minStock = minStock;
        editItem.supplierUrl = supplierUrl;
        editItem.photo = tempPhoto;
        await saveInventoryItem(editItem);
        closeModal();
        renderStockView();
        showToast('Produto atualizado!');
      } else {
        const initQty = Number(document.getElementById('stkInitQty').value);
        const remRaw = document.getElementById('stkInitRemaining').value.trim();
        const remQty = remRaw === '' ? initQty : Number(remRaw);
        const initProdPaid = Number(document.getElementById('stkInitPaid').value);
        const initShip = Math.max(0, Number(document.getElementById('stkInitShip').value) || 0);
        const initPaid = Number((initProdPaid + initShip).toFixed(2));
        const initRegInput = Number(document.getElementById('stkInitRegular').value);
        const initRegular = Number(((initRegInput > 0 ? initRegInput : initProdPaid) + initShip).toFixed(2));
        const initDate = document.getElementById('stkInitDate').value || todayISO();
        const method = document.getElementById('stkInitMethod').value;
        const launchFin = document.getElementById('chkStkLaunchFin').checked;

        if (!initQty || initQty <= 0 || isNaN(initProdPaid) || initProdPaid < 0 || document.getElementById('stkInitPaid').value.trim() === '') {
          return showToast('Informe a quantidade do rolo/pacote inteiro e o valor pago.');
        }
        if (isNaN(remQty) || remQty < 0 || remQty > initQty) {
          return showToast(`A quantidade disponível agora deve estar entre 0 e ${formatQty(initQty, unitType)}.`);
        }

        const lotId = uid();
        const itemId = uid();
        const unitPrice = initPaid / initQty;
        const regularUnitPrice = initRegular / initQty;
        const isPartial = remQty < initQty - 0.0001;
        const noteTags = [];
        if (initRegular > initPaid + 0.009) noteTags.push('Promoção');
        if (initShip > 0.009) noteTags.push(`Frete ${formatBRL(initShip)}`);
        if (isPartial) noteTags.push('Já aberto');
        const lotNote = noteTags.length > 0 ? `Compra inicial (${noteTags.join(' · ')})` : 'Compra inicial';

        const newItem = {
          id: itemId,
          name,
          category,
          unitType,
          colorLot,
          minStock,
          supplierUrl,
          photo: tempPhoto,
          lots: [
            {
              id: lotId,
              date: initDate,
              initialQty: initQty,
              remainingQty: Number(remQty.toFixed(4)),
              productPaid: initProdPaid,
              shippingCost: initShip,
              totalPaid: initPaid,
              unitPrice,
              regularTotalPaid: initRegular,
              regularUnitPrice,
              paymentMethod: method,
              note: lotNote,
              createdAt: Date.now()
            }
          ],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };

        await saveInventoryItem(newItem);

        if (launchFin && initPaid > 0) {
          await saveTransaction({
            id: uid(),
            type: 'compra_estoque',
            date: initDate,
            amount: initPaid,
            description: `Compra: ${name} (${formatQty(initQty, unitType)})${initShip > 0.009 ? ` + frete ${formatBRL(initShip)}` : ''}`,
            category,
            paymentMethod: method,
            stockItemId: itemId,
            lotId,
            createdAt: Date.now()
          }, false);
        }

        closeModal();
        renderStockView();
        showToast(isPartial
          ? `Produto salvo com saldo de ${formatQty(remQty, unitType)}!`
          : 'Produto salvo no estoque!');
      }
    });
  }

  function openRestockModal(item) {
    const stats = getStockStats(item);
    const isG = item.unitType === 'g';

    openModal(`
      <h3 style="margin:0 0 6px;">Repor Estoque — ${escapeHtml(item.name)}</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Saldo atual: <strong>${formatQty(stats.totalRemaining, item.unitType)}</strong> · Último valor comum: <strong>${formatUnitCost(stats.latestRegularUnitPrice, item.unitType)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="reQty">${isG ? 'Peso do rolo fechado (g) *' : 'Qtd pacote fechado (un) *'}</label>
          <input id="reQty" type="number" step="0.1" min="0.1" placeholder="${isG ? '500' : '100'}" autofocus />
        </div>
        <div class="form-group">
          <label for="reRemaining">${isG ? 'Ainda tem agora (g — opc.)' : 'Disponível agora (un — opc.)'}</label>
          <input id="reRemaining" type="number" step="0.1" min="0" placeholder="Vazio = inteiro" />
        </div>
        <div class="form-group">
          <label for="rePaid">Valor pago no inteiro (R$) *</label>
          <input id="rePaid" type="number" step="0.01" min="0" placeholder="16.00" />
        </div>
        <div class="form-group">
          <label for="reRegular">Valor comum do inteiro (opc.)</label>
          <input id="reRegular" type="number" step="0.01" min="0" placeholder="19.00" />
        </div>
        <div class="form-group full">
          <label for="reShip">Frete desta compra (R$ — opcional, rateado no custo)</label>
          <input id="reShip" type="number" step="0.01" min="0" placeholder="0.00" />
        </div>
        <div class="form-group full" style="margin-bottom:0;">
          <div class="form-grid stack-xs">
            <div class="form-group">
              <label for="reDate">Data da compra</label>
              <input id="reDate" type="date" value="${todayISO()}" />
            </div>
            <div class="form-group">
              <label for="reMethod">Pagamento</label>
              <select id="reMethod">
                <option value="Pix">Pix</option>
                <option value="Cartão">Cartão</option>
                <option value="Dinheiro">Dinheiro</option>
              </select>
            </div>
          </div>
        </div>
        <div class="form-group full">
          <label for="reNote">Observação / Loja (opcional)</label>
          <input id="reNote" type="text" placeholder="Ex: Promoção Shopee / Cupom" />
        </div>
      </div>
      <div id="rePriceDiffHint" class="item-sub hidden" style="background:var(--surface-soft); border-radius:10px; padding:9px 10px; margin-bottom:10px;"></div>
      <label class="checkbox-row">
        <input id="chkReFin" type="checkbox" checked />
        <span>Lançar o valor pago automaticamente no Financeiro</span>
      </label>
      <div id="reFinAutoNote" class="item-sub hidden" style="margin-top:-6px; margin-bottom:6px; color:var(--amber);"></div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelRe" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveRe" class="btn btn-sage" style="flex:1;">Registrar Reposição</button>
      </div>
    `);

    let userTouchedReFin = false;
    const chkReFin = document.getElementById('chkReFin');
    const reFinNote = document.getElementById('reFinAutoNote');

    const updateHint = () => {
      const q = Number(document.getElementById('reQty').value);
      const remRaw = document.getElementById('reRemaining').value.trim();
      const hasRem = remRaw !== '';
      const remQty = hasRem ? Number(remRaw) : q;
      const prodP = Number(document.getElementById('rePaid').value);
      const shipP = Math.max(0, Number(document.getElementById('reShip').value) || 0);
      const p = prodP + shipP;
      const regInput = Number(document.getElementById('reRegular').value);
      const regTotal = (regInput > 0 ? regInput : prodP) + shipP;
      const hint = document.getElementById('rePriceDiffHint');

      const isPartial = hasRem && !isNaN(remQty) && q > 0 && remQty < q;
      if (!userTouchedReFin) {
        if (isPartial) {
          chkReFin.checked = false;
          reFinNote.textContent = 'Desmarcado automaticamente porque o lote já estava aberto — marque se quiser lançar o valor pago no Financeiro.';
          reFinNote.classList.remove('hidden');
        } else {
          chkReFin.checked = true;
          reFinNote.classList.add('hidden');
          reFinNote.textContent = '';
        }
      }

      if (q > 0 && p >= 0 && document.getElementById('rePaid').value.trim() !== '') {
        const newUnit = p / q;
        const newRegUnit = regTotal / q;
        const lines = [];

        if (hasRem && (isNaN(remQty) || remQty < 0 || remQty > q)) {
          lines.push(`<span style="color:var(--danger);font-weight:700;">⚠️ A quantidade disponível deve estar entre 0 e ${formatQty(q, item.unitType)}.</span>`);
        } else if (isPartial) {
          let propLine = `⚖️ <strong>Saldo restante (${formatQty(remQty, item.unitType)}):</strong> vale <strong>${formatBRL(remQty * newUnit)}</strong> pago`;
          if (regTotal > p + 0.009) {
            propLine += ` · <strong style="color:var(--purple);">${formatBRL(remQty * newRegUnit)}</strong> no orçamento`;
          }
          lines.push(propLine);
        }

        let msg = `Custo orçamento: <strong>${formatUnitCost(newRegUnit, item.unitType)}</strong>`;
        if (regTotal > p + 0.009 && p > 0) {
          msg += ` · <span style="color:var(--purple);font-weight:700;">🏷️ Promoção: economia ${formatBRL(regTotal - p)}</span>`;
        }
        if (stats.latestRegularUnitPrice > 0) {
          const pct = ((newRegUnit - stats.latestRegularUnitPrice) / stats.latestRegularUnitPrice) * 100;
          if (Math.abs(pct) >= 0.5) {
            msg += pct > 0
              ? ` · <span style="color:var(--danger);font-weight:700;">▲ Subiu ${pct.toFixed(1)}%</span>`
              : ` · <span style="color:var(--sage);font-weight:700;">▼ Caiu ${Math.abs(pct).toFixed(1)}%</span>`;
          }
        }
        lines.push(msg);

        hint.innerHTML = lines.join('<br />');
        hint.classList.remove('hidden');
      } else {
        hint.classList.add('hidden');
        hint.innerHTML = '';
      }
    };

    chkReFin.onchange = () => {
      userTouchedReFin = true;
      reFinNote.classList.add('hidden');
    };
    ['reQty', 'reRemaining', 'rePaid', 'reRegular', 'reShip'].forEach((id) => {
      document.getElementById(id).oninput = updateHint;
    });
    document.getElementById('btnCancelRe').onclick = closeModal;

    document.getElementById('btnSaveRe').onclick = () => withButtonLock('btnSaveRe', async () => {
      const qty = Number(document.getElementById('reQty').value);
      const remRaw = document.getElementById('reRemaining').value.trim();
      const remQty = remRaw === '' ? qty : Number(remRaw);
      const prodPaid = Number(document.getElementById('rePaid').value);
      const shipCost = Math.max(0, Number(document.getElementById('reShip').value) || 0);
      const totalPaid = Number((prodPaid + shipCost).toFixed(2));
      const regInput = Number(document.getElementById('reRegular').value);
      const regularTotalPaid = Number(((regInput > 0 ? regInput : prodPaid) + shipCost).toFixed(2));
      const date = document.getElementById('reDate').value || todayISO();
      const method = document.getElementById('reMethod').value;
      const customNote = document.getElementById('reNote').value.trim();
      const launchFin = document.getElementById('chkReFin').checked;

      if (!qty || qty <= 0 || isNaN(prodPaid) || prodPaid < 0 || document.getElementById('rePaid').value.trim() === '') {
        return showToast('Preencha quantidade do inteiro e valor pago.');
      }
      if (isNaN(remQty) || remQty < 0 || remQty > qty) {
        return showToast(`A quantidade disponível agora deve estar entre 0 e ${formatQty(qty, item.unitType)}.`);
      }

      const isPartial = remQty < qty - 0.0001;
      let note = customNote;
      if (!note) {
        const tags = [];
        if (regularTotalPaid > totalPaid + 0.009) tags.push('Promoção');
        if (shipCost > 0.009) tags.push(`Frete ${formatBRL(shipCost)}`);
        if (isPartial) tags.push('Já aberto');
        note = tags.length > 0 ? `Reposição (${tags.join(' · ')})` : 'Reposição';
      }

      const lotId = uid();
      item.lots = item.lots || [];
      item.lots.push({
        id: lotId,
        date,
        initialQty: qty,
        remainingQty: Number(remQty.toFixed(4)),
        productPaid: prodPaid,
        shippingCost: shipCost,
        totalPaid,
        unitPrice: totalPaid / qty,
        regularTotalPaid,
        regularUnitPrice: regularTotalPaid / qty,
        paymentMethod: method,
        note,
        createdAt: Date.now()
      });

      await saveInventoryItem(item);

      if (launchFin && totalPaid > 0) {
        await saveTransaction({
          id: uid(),
          type: 'compra_estoque',
          date,
          amount: totalPaid,
          description: `Reposição: ${item.name} (${formatQty(qty, item.unitType)})${shipCost > 0.009 ? ` + frete ${formatBRL(shipCost)}` : ''}`,
          category: item.category,
          paymentMethod: method,
          stockItemId: item.id,
          lotId,
          createdAt: Date.now()
        }, false);
      }

      closeModal();
      renderStockView();
      showToast(isPartial
        ? `Reposição registrada com saldo de ${formatQty(remQty, item.unitType)}!`
        : 'Reposição registrada!');
    });
  }

  async function toggleLotFinance(item, lot) {
    const existingTx = findLotFinanceTx(item.id, lot.id);
    if (existingTx) {
      if (!confirm(`Remover o custo de ${formatBRL(existingTx.amount)} deste lote do Financeiro?`)) return;
      await dbDelete('transactions', existingTx.id);
      state.transactions = state.transactions.filter((t) => t.id !== existingTx.id);
      await markDataChanged();
      openLotsHistoryModal(item, 'lots');
      showToast('Lote removido do Financeiro!');
    } else {
      const amount = Number(lot.totalPaid) || 0;
      if (amount <= 0) {
        return showToast('Este lote está com valor pago R$ 0,00. Edite o lote primeiro.');
      }
      await saveTransaction({
        id: uid(),
        type: 'compra_estoque',
        date: lot.date || todayISO(),
        amount,
        description: `Compra: ${item.name} (${formatQty(lot.initialQty, item.unitType)})`,
        category: item.category,
        paymentMethod: lot.paymentMethod || 'Pix',
        stockItemId: item.id,
        lotId: lot.id,
        createdAt: Date.now()
      });
      openLotsHistoryModal(item, 'lots');
      showToast('Compra lançada no Financeiro!');
    }
  }

  function openDirectLotDeductModal(item, lot) {
    const isG = item.unitType === 'g';
    const maxAvail = Math.max(0, Number(lot.remainingQty) || 0);
    if (maxAvail <= 0.0001) {
      return showToast('Este lote já está esgotado.');
    }

    openModal(`
      <h3 style="margin:0 0 6px;">− Baixa Direta no Lote</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(item.name)}</strong> · Lote de ${formatDateBR(lot.date)}<br />
        Disponível neste lote: <strong>${formatQty(maxAvail, item.unitType)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="dirDedQty">${isG ? 'Qtd a baixar (g) *' : 'Qtd a baixar (un) *'}</label>
          <input id="dirDedQty" type="number" step="0.1" min="0.1" max="${maxAvail}" placeholder="${isG ? 'Ex: 120' : 'Ex: 2'}" autofocus />
        </div>
        <div class="form-group">
          <label for="dirDedDate">Data</label>
          <input id="dirDedDate" type="date" value="${todayISO()}" />
        </div>
        <div class="form-group full">
          <label for="dirDedReason">Motivo / Observação</label>
          <input id="dirDedReason" type="text" placeholder="Ex: Amostra, Uso próprio, Perda, Venda avulsa..." value="Baixa direta no lote" />
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelDirDed" class="btn btn-secondary" style="flex:1;">Voltar</button>
        <button id="btnConfirmDirDed" class="btn btn-amber" style="flex:1;">Confirmar Baixa</button>
      </div>
    `);

    document.getElementById('btnCancelDirDed').onclick = () => openLotsHistoryModal(item, 'lots');
    document.getElementById('btnConfirmDirDed').onclick = async () => {
      const qty = Number(document.getElementById('dirDedQty').value);
      const date = document.getElementById('dirDedDate').value || todayISO();
      const note = document.getElementById('dirDedReason').value.trim() || 'Baixa direta no lote';
      if (!qty || qty <= 0 || qty > maxAvail + 0.0001) {
        return showToast(`Informe uma quantidade entre 0,1 e ${formatQty(maxAvail, item.unitType)}.`);
      }

      lot.remainingQty = Math.max(0, Number((maxAvail - qty).toFixed(4)));
      await saveInventoryItem(item);
      await recordStockMovement({
        type: 'lot_direct_deduct',
        date,
        stockItemId: item.id,
        stockItemName: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
        unitType: item.unitType,
        qty,
        lotId: lot.id,
        lotDate: lot.date || '',
        note,
        cost: qty * (Number(lot.unitPrice) || 0)
      });

      renderStockView();
      openLotsHistoryModal(item, 'history');
      showToast(`Baixa direta de ${formatQty(qty, item.unitType)} registrada!`);
    };
  }

  function openEditLotModal(item, lot) {
    const isG = item.unitType === 'g';
    const existingTx = findLotFinanceTx(item.id, lot.id);
    const curShip = Math.max(0, Number(lot.shippingCost) || 0);
    const curProdPaid = lot.productPaid !== undefined ? Number(lot.productPaid) : Math.max(0, (Number(lot.totalPaid) || 0) - curShip);
    const curRegProd = Math.max(0, (Number(lot.regularTotalPaid) || 0) - curShip);
    const curRegTotal = curRegProd > curProdPaid + 0.009 ? curRegProd.toFixed(2) : '';
    const curMethod = (existingTx && existingTx.paymentMethod) || lot.paymentMethod || 'Pix';

    openModal(`
      <h3 style="margin:0 0 6px;">Editar Compra / Lote</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(item.name)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="edLotInitQty">${isG ? 'Peso do inteiro (g) *' : 'Qtd do inteiro (un) *'}</label>
          <input id="edLotInitQty" type="number" step="0.1" min="0.1" value="${lot.initialQty}" />
        </div>
        <div class="form-group">
          <label for="edLotRemQty">${isG ? 'Saldo restante (g) *' : 'Saldo restante (un) *'}</label>
          <input id="edLotRemQty" type="number" step="0.1" min="0" value="${lot.remainingQty}" />
        </div>
        <div class="form-group">
          <label for="edLotPaid">Valor pago produto (R$) *</label>
          <input id="edLotPaid" type="number" step="0.01" min="0" value="${curProdPaid.toFixed(2)}" />
        </div>
        <div class="form-group">
          <label for="edLotRegular">Valor comum produto (opc.)</label>
          <input id="edLotRegular" type="number" step="0.01" min="0" value="${curRegTotal}" placeholder="Mesmo que pago" />
        </div>
        <div class="form-group full">
          <label for="edLotShip">Frete desta compra (R$ — opcional)</label>
          <input id="edLotShip" type="number" step="0.01" min="0" value="${curShip > 0 ? curShip.toFixed(2) : ''}" placeholder="0.00" />
        </div>
        <div class="form-group full" style="margin-bottom:0;">
          <div class="form-grid stack-xs">
            <div class="form-group">
              <label for="edLotDate">Data da compra</label>
              <input id="edLotDate" type="date" value="${escapeHtml(lot.date || todayISO())}" />
            </div>
            <div class="form-group">
              <label for="edLotMethod">Pagamento</label>
              <select id="edLotMethod">
                <option value="Pix" ${curMethod === 'Pix' ? 'selected' : ''}>Pix</option>
                <option value="Cartão" ${curMethod === 'Cartão' ? 'selected' : ''}>Cartão</option>
                <option value="Dinheiro" ${curMethod === 'Dinheiro' ? 'selected' : ''}>Dinheiro</option>
                <option value="Transferência" ${curMethod === 'Transferência' ? 'selected' : ''}>Transferência</option>
              </select>
            </div>
          </div>
        </div>
        <div class="form-group full">
          <label for="edLotNote">Observação / Loja</label>
          <input id="edLotNote" type="text" value="${escapeHtml(lot.note || '')}" />
        </div>
      </div>

      <label class="checkbox-row">
        <input id="chkEdLotFin" type="checkbox" ${existingTx ? 'checked' : ''} />
        <span>Lançado no Financeiro (marque para lançar/atualizar ou desmarque para remover)</span>
      </label>

      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelEdLot" class="btn btn-secondary" style="flex:1;">Voltar</button>
        <button id="btnSaveEdLot" class="btn btn-primary" style="flex:1;">Salvar Alterações</button>
      </div>
    `);

    document.getElementById('btnCancelEdLot').onclick = () => openLotsHistoryModal(item, 'lots');
    document.getElementById('btnSaveEdLot').onclick = async () => {
      const initQty = Number(document.getElementById('edLotInitQty').value);
      const remQty = Number(document.getElementById('edLotRemQty').value);
      const prodPaid = Number(document.getElementById('edLotPaid').value);
      const shipCost = Math.max(0, Number(document.getElementById('edLotShip').value) || 0);
      const totalPaid = Number((prodPaid + shipCost).toFixed(2));
      const regInput = Number(document.getElementById('edLotRegular').value);
      const regularTotalPaid = Number(((regInput > 0 ? regInput : prodPaid) + shipCost).toFixed(2));
      const date = document.getElementById('edLotDate').value || todayISO();
      const paymentMethod = document.getElementById('edLotMethod').value;
      const note = document.getElementById('edLotNote').value.trim();
      const wantFin = document.getElementById('chkEdLotFin').checked;

      if (!initQty || initQty <= 0 || isNaN(totalPaid) || totalPaid < 0) {
        return showToast('Informe a quantidade inteira e o valor pago.');
      }
      if (isNaN(remQty) || remQty < 0 || remQty > initQty) {
        return showToast(`O saldo restante deve estar entre 0 e ${formatQty(initQty, item.unitType)}.`);
      }

      const prevRem = Number(lot.remainingQty) || 0;
      const deltaRem = Number((remQty - prevRem).toFixed(4));

      lot.initialQty = initQty;
      lot.remainingQty = Number(remQty.toFixed(4));
      lot.productPaid = prodPaid;
      lot.shippingCost = shipCost;
      lot.totalPaid = totalPaid;
      lot.unitPrice = totalPaid / initQty;
      lot.regularTotalPaid = regularTotalPaid;
      lot.regularUnitPrice = regularTotalPaid / initQty;
      lot.date = date;
      lot.paymentMethod = paymentMethod;
      lot.note = note;

      await saveInventoryItem(item);

      if (Math.abs(deltaRem) > 0.0001) {
        await recordStockMovement({
          type: deltaRem < 0 ? 'lot_direct_deduct' : 'lot_direct_add',
          stockItemId: item.id,
          stockItemName: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
          unitType: item.unitType,
          qty: Math.abs(deltaRem),
          lotId: lot.id,
          lotDate: lot.date || '',
          note: 'Ajuste direto na edição do lote',
          cost: Math.abs(deltaRem) * (Number(lot.unitPrice) || 0)
        });
      }

      const curTx = findLotFinanceTx(item.id, lot.id);
      if (wantFin && totalPaid > 0) {
        if (curTx) {
          curTx.amount = totalPaid;
          curTx.date = date;
          curTx.paymentMethod = paymentMethod;
          curTx.category = item.category;
          curTx.description = `Compra: ${item.name} (${formatQty(initQty, item.unitType)})`;
          await saveTransaction(curTx, false);
        } else {
          await saveTransaction({
            id: uid(),
            type: 'compra_estoque',
            date,
            amount: totalPaid,
            description: `Compra: ${item.name} (${formatQty(initQty, item.unitType)})`,
            category: item.category,
            paymentMethod,
            stockItemId: item.id,
            lotId: lot.id,
            createdAt: Date.now()
          }, false);
        }
      } else if (!wantFin && curTx) {
        await dbDelete('transactions', curTx.id);
        state.transactions = state.transactions.filter((t) => t.id !== curTx.id);
      }

      renderStockView();
      openLotsHistoryModal(item, 'lots');
      showToast('Lote atualizado!');
    };
  }

  function openLotsHistoryModal(item, activeTab = 'lots') {
    const stats = getStockStats(item);
    const prodMovs = state.stockMovements
      .filter((m) => m.stockItemId === item.id)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    openModal(`
      <h3 style="margin:0 0 4px;">Lotes &amp; Baixas — ${escapeHtml(item.name)}</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        Saldo total: <strong>${formatQty(stats.totalRemaining, item.unitType)}</strong> (${formatBRL(stats.stockValue)})
      </p>

      <div class="subtabs" id="lotModalTabs" style="margin-bottom:10px;">
        <button type="button" class="subtab ${activeTab === 'lots' ? 'active' : ''}" data-lotmodaltab="lots">📜 Lotes (${stats.lotsDesc.length})</button>
        <button type="button" class="subtab ${activeTab === 'history' ? 'active' : ''}" data-lotmodaltab="history">📉 Histórico de Baixas (${prodMovs.length})</button>
      </div>

      <div id="lotModalPanelLots" class="${activeTab === 'lots' ? '' : 'hidden'}" style="max-height:52vh; overflow-y:auto;">
        ${stats.lotsDesc.length === 0 ? '<div class="item-sub">Nenhum lote cadastrado.</div>' : stats.lotsDesc.map((lot) => {
          const isEmpty = lot.remainingQty <= 0.0001;
          const regU = getLotRegularUnitPrice(lot);
          const regTotal = Number(lot.regularTotalPaid) > 0 ? Number(lot.regularTotalPaid) : Number(lot.totalPaid);
          const isPromo = regTotal > Number(lot.totalPaid) + 0.04;
          const remValPaid = Math.max(0, Number(lot.remainingQty) || 0) * (Number(lot.unitPrice) || 0);
          const inFin = Boolean(findLotFinanceTx(item.id, lot.id));
          return `
            <div class="item-row" style="align-items:flex-start;">
              <div class="item-info">
                <div class="item-title">
                  ${formatDateBR(lot.date)} · Pago ${formatBRL(lot.totalPaid)}
                  <span class="status-pill ${isEmpty ? 'out' : 'ok'}">${isEmpty ? 'Esgotado' : `Resta ${formatQty(lot.remainingQty, item.unitType)} (${formatBRL(remValPaid)})`}</span>
                  ${isPromo ? '<span class="status-pill promo">🏷️ Promo</span>' : ''}
                  <span class="status-pill ${inFin ? 'blue' : ''}">${inFin ? '💰 No Fin.' : 'Fora do Fin.'}</span>
                </div>
                <div class="item-sub">
                  Inteiro: ${formatQty(lot.initialQty, item.unitType)} (${formatUnitCost(lot.unitPrice, item.unitType)})${Number(lot.shippingCost) > 0.009 ? ` · Frete: ${formatBRL(lot.shippingCost)}` : ''}${isPromo ? ` · Comum: ${formatBRL(regTotal)} (${formatUnitCost(regU, item.unitType)})` : ''} · ${escapeHtml(lot.note || '')}
                </div>
                <div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:6px;">
                  ${!isEmpty ? `<button class="btn btn-amber btn-xs" data-direct-deduct-lot="${escapeHtml(lot.id)}" title="Registrar baixa direta neste lote">− Baixar</button>` : ''}
                  <button class="btn ${inFin ? 'btn-secondary' : 'btn-sage'} btn-xs" data-toggle-lot-fin="${escapeHtml(lot.id)}" title="${inFin ? 'Remover custo deste lote do Financeiro' : 'Adicionar custo deste lote ao Financeiro'}">${inFin ? '💰 Remover Fin.' : '+ 💰 Fin.'}</button>
                  <button class="btn btn-secondary btn-xs" data-edit-lot="${escapeHtml(lot.id)}" title="Editar valores, data e saldo">✏️ Editar</button>
                  <button class="btn btn-secondary btn-xs" data-adj-lot="${escapeHtml(lot.id)}" title="Ajustar saldo restante na balança">⚖️</button>
                  <button class="btn btn-danger btn-xs" data-del-lot="${escapeHtml(lot.id)}" title="Excluir lote">✕</button>
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>

      <div id="lotModalPanelHist" class="${activeTab === 'history' ? '' : 'hidden'}" style="max-height:52vh; overflow-y:auto;">
        ${prodMovs.length === 0 ? '<div class="item-sub" style="padding:10px 0;">Nenhuma baixa ou ajuste registrado para este produto ainda.</div>' : prodMovs.map((mv) => {
          const meta = formatStockMovementMeta(mv);
          const pieceDesc = mv.projectName
            ? (mv.itemName && mv.itemName !== mv.projectName ? `${mv.projectName} · ${mv.itemName}` : mv.projectName)
            : '';
          return `
            <div class="item-row" style="align-items:flex-start;">
              <div class="item-info">
                <div class="item-title">
                  <span class="status-pill ${meta.cls}">${meta.badge}</span>
                  ${mv.lotDate ? `<span class="item-sub"> · Lote ${formatDateBR(mv.lotDate)}</span>` : ''}
                </div>
                ${pieceDesc ? `<div class="item-sub"><strong>Pedido:</strong> ${escapeHtml(pieceDesc)}</div>` : ''}
                ${mv.note ? `<div class="item-sub">${escapeHtml(mv.note)}</div>` : ''}
                <div class="item-sub">${formatDateTime(mv.createdAt) || formatDateBR(mv.date)}${mv.cost > 0 ? ` · ${formatBRL(mv.cost)}` : ''}</div>
              </div>
              <div class="item-right">
                <strong style="color:${meta.color};">${meta.sign}${formatQty(mv.qty, mv.unitType)}</strong>
              </div>
            </div>
          `;
        }).join('')}
      </div>

      <div style="display:flex; gap:8px; margin-top:14px;">
        <button id="btnCloseLots" class="btn btn-secondary" style="flex:1;">Fechar</button>
        <button id="btnRestockFromLots" class="btn btn-sage" style="flex:1;">+ Nova Compra</button>
      </div>
    `);

    document.querySelectorAll('[data-lotmodaltab]').forEach((btn) => {
      btn.onclick = () => openLotsHistoryModal(item, btn.dataset.lotmodaltab);
    });
    document.getElementById('btnCloseLots').onclick = closeModal;
    document.getElementById('btnRestockFromLots').onclick = () => {
      closeModal();
      openRestockModal(item);
    };
    document.querySelectorAll('[data-direct-deduct-lot]').forEach((btn) => {
      btn.onclick = () => {
        const lot = (item.lots || []).find((l) => l.id === btn.dataset.directDeductLot);
        if (lot) openDirectLotDeductModal(item, lot);
      };
    });
    document.querySelectorAll('[data-toggle-lot-fin]').forEach((btn) => {
      btn.onclick = async () => {
        const lot = (item.lots || []).find((l) => l.id === btn.dataset.toggleLotFin);
        if (lot) await toggleLotFinance(item, lot);
      };
    });
    document.querySelectorAll('[data-edit-lot]').forEach((btn) => {
      btn.onclick = () => {
        const lot = (item.lots || []).find((l) => l.id === btn.dataset.editLot);
        if (lot) openEditLotModal(item, lot);
      };
    });
    document.querySelectorAll('[data-adj-lot]').forEach((btn) => {
      btn.onclick = async () => {
        const lot = (item.lots || []).find((l) => l.id === btn.dataset.adjLot);
        if (!lot) return;
        const label = item.unitType === 'g' ? 'gramas restantes na balança' : 'unidades restantes';
        const ans = prompt(
          `Informe a quantidade de ${label} para este lote (máximo ${lot.initialQty} ${item.unitType}):`,
          String(lot.remainingQty)
        );
        if (ans === null) return;
        const val = Number(ans.replace(',', '.'));
        if (isNaN(val) || val < 0 || val > Number(lot.initialQty)) {
          return showToast(`Informe um número entre 0 e ${lot.initialQty}.`);
        }
        const prevRem = Number(lot.remainingQty) || 0;
        const delta = Number((val - prevRem).toFixed(4));
        lot.remainingQty = Number(val.toFixed(4));
        await saveInventoryItem(item);

        if (Math.abs(delta) > 0.0001) {
          await recordStockMovement({
            type: delta < 0 ? 'lot_direct_deduct' : 'lot_direct_add',
            stockItemId: item.id,
            stockItemName: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
            unitType: item.unitType,
            qty: Math.abs(delta),
            lotId: lot.id,
            lotDate: lot.date || '',
            note: 'Ajuste direto na balança',
            cost: Math.abs(delta) * (Number(lot.unitPrice) || 0)
          });
        }

        renderStockView();
        openLotsHistoryModal(item, 'lots');
        showToast('Saldo do lote atualizado!');
      };
    });
    document.querySelectorAll('[data-del-lot]').forEach((btn) => {
      btn.onclick = async () => {
        const lot = (item.lots || []).find((l) => l.id === btn.dataset.delLot);
        if (!lot) return;
        const linkedTx = findLotFinanceTx(item.id, lot.id);

        if (!linkedTx) {
          if (!confirm('Remover este lote do histórico?')) return;
          item.lots = (item.lots || []).filter((l) => l.id !== lot.id);
          await saveInventoryItem(item);
          renderStockView();
          openLotsHistoryModal(item, 'lots');
          showToast('Lote removido.');
          return;
        }

        openModal(`
          <h3 style="margin:0 0 8px;">Excluir Lote de ${formatDateBR(lot.date)}?</h3>
          <p class="item-sub" style="margin:0 0 12px;">
            Este lote possui um lançamento de <strong>${formatBRL(linkedTx.amount)}</strong> no Financeiro.
          </p>
          <label class="checkbox-row">
            <input id="chkDelLotFin" type="checkbox" checked />
            <span>Também remover o lançamento de ${formatBRL(linkedTx.amount)} do Financeiro</span>
          </label>
          <div style="display:flex; gap:8px; margin-top:12px;">
            <button id="btnCancelDelLot" class="btn btn-secondary" style="flex:1;">Cancelar</button>
            <button id="btnConfirmDelLot" class="btn btn-danger" style="flex:1;">Excluir Lote</button>
          </div>
        `);

        document.getElementById('btnCancelDelLot').onclick = () => openLotsHistoryModal(item, 'lots');
        document.getElementById('btnConfirmDelLot').onclick = async () => {
          const removeFin = document.getElementById('chkDelLotFin').checked;
          if (removeFin) {
            await dbDelete('transactions', linkedTx.id);
            state.transactions = state.transactions.filter((t) => t.id !== linkedTx.id);
          }
          item.lots = (item.lots || []).filter((l) => l.id !== lot.id);
          await saveInventoryItem(item);
          renderStockView();
          openLotsHistoryModal(item, 'lots');
          showToast(removeFin ? 'Lote e lançamento no Financeiro removidos.' : 'Lote removido.');
        };
      };
    });
  }

  function openStockPickerModal() {
    if (state.inventory.length === 0) {
      showToast('Cadastre produtos primeiro na aba Estoque.');
      return;
    }

    const renderPickerList = (query = '') => {
      const q = query.trim().toLowerCase();
      const items = state.inventory.filter((i) =>
        !q ||
        (i.name || '').toLowerCase().includes(q) ||
        (i.colorLot || '').toLowerCase().includes(q) ||
        (i.category || '').toLowerCase().includes(q)
      );

      document.getElementById('pickerItemsList').innerHTML = items.length === 0
        ? '<div class="item-sub">Nenhum produto encontrado.</div>'
        : items.map((item) => {
            const s = getStockStats(item);
            const badgeText = s.status === 'out' ? 'Em falta' : formatQty(s.totalRemaining, item.unitType);
            return `
              <div class="item-row" style="cursor:pointer;" data-choose-stock="${escapeHtml(item.id)}">
                <div style="display:flex; gap:10px; align-items:center; min-width:0; flex:1;">
                  <div class="project-thumb" style="width:44px;height:44px;font-size:1.1rem;">
                    ${item.photo ? `<img src="${item.photo}" />` : getCategoryEmoji(item.category)}
                  </div>
                  <div class="item-info">
                    <div class="item-title">${escapeHtml(item.name)}</div>
                    <div class="item-sub">
                      <span class="status-pill ${s.status}">${badgeText}</span>
                      ${s.isLatestPromo ? '<span class="status-pill promo">Promo</span>' : ''}
                      · Orç.: ${formatUnitCost(s.latestRegularUnitPrice, item.unitType)}
                    </div>
                  </div>
                </div>
                <button class="btn btn-primary btn-xs">Usar</button>
              </div>
            `;
          }).join('');

      document.querySelectorAll('[data-choose-stock]').forEach((row) => {
        row.onclick = () => {
          state.selectedStockItemId = row.dataset.chooseStock;
          closeModal();
          renderSelectedStockBox();
          document.getElementById('selStockUseQty').value = '';
          document.getElementById('selStockUseQty').focus();
        };
      });
    };

    openModal(`
      <h3 style="margin:0 0 10px;">Puxar Material do Estoque</h3>
      <div class="form-group">
        <input id="pickerSearch" type="search" placeholder="Filtrar produto, categoria ou cor..." />
      </div>
      <div id="pickerItemsList" style="max-height:55vh; overflow-y:auto;"></div>
      <button id="btnClosePicker" class="btn btn-secondary btn-block" style="margin-top:12px;">Cancelar</button>
    `);

    renderPickerList();
    document.getElementById('pickerSearch').oninput = (e) => renderPickerList(e.target.value);
    document.getElementById('btnClosePicker').onclick = closeModal;
  }

  function openRecordPaymentModal(targetOrder = null, onDoneCallback = null) {
    const p = targetOrder || getCurrentProject();
    if (!p) return;
    const c = calculatePricing(p);
    const linkedClient = getClientById(p.clientId);
    const clientCredit = linkedClient ? Math.max(0, Number(linkedClient.creditBalance) || 0) : 0;
    const hasCredit = clientCredit > 0.009;
    const targetDue = c.balanceDue > 0 ? c.balanceDue : c.finalPrice;
    const defaultCreditUse = hasCredit ? Number(Math.min(clientCredit, targetDue).toFixed(2)) : 0;
    const defaultCash = hasCredit ? Number(Math.max(0, targetDue - defaultCreditUse).toFixed(2)) : Number(targetDue.toFixed(2));

    openModal(`
      <h3 style="margin:0 0 8px;">Registrar Pagamento do Pedido</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(p.name)}</strong> · Falta receber: <strong>${formatBRL(c.balanceDue)}</strong>
      </p>

      ${hasCredit ? `
        <div style="background:var(--blue-soft); border:1px solid #C5DCEB; border-radius:12px; padding:11px; margin-bottom:12px;">
          <div style="font-weight:700; font-size:0.88rem; color:var(--blue); margin-bottom:4px;">
            💳 Crédito disponível de ${escapeHtml(linkedClient.name)}: ${formatBRL(clientCredit)}
          </div>
          <label class="checkbox-row" style="margin:4px 0 8px;">
            <input id="chkUseClientCredit" type="checkbox" checked />
            <span>Abater saldo/crédito da cliente neste pagamento</span>
          </label>
          <div id="creditUseBox">
            <div class="form-group" style="margin-bottom:6px;">
              <label for="payCreditAmount">Valor a abater do crédito (máx. ${formatBRL(clientCredit)})</label>
              <input id="payCreditAmount" type="number" step="0.01" min="0" max="${clientCredit.toFixed(2)}" value="${defaultCreditUse.toFixed(2)}" />
            </div>
            <div class="item-sub" style="font-size:0.75rem;">
              ℹ️ O valor abatido do crédito quita a peça e reduz o saldo da cliente sem duplicar entrada no Fluxo de Caixa.
            </div>
          </div>
        </div>
      ` : ''}

      <div class="form-grid stack-xs">
        <div class="form-group">
          <label for="payAmount">${hasCredit ? 'Valor novo recebido (R$ — Pix/Dinheiro)' : 'Valor recebido (R$) *'}</label>
          <input id="payAmount" type="number" step="0.01" min="0" value="${defaultCash.toFixed(2)}" />
        </div>
        <div class="form-group">
          <label for="payDate">Data do pagamento</label>
          <input id="payDate" type="date" value="${todayISO()}" />
        </div>
        <div class="form-group">
          <label for="payMethod">Forma de pagamento (valor novo)</label>
          <select id="payMethod">
            <option value="Pix">Pix</option>
            <option value="Cartão">Cartão</option>
            <option value="Dinheiro">Dinheiro</option>
            <option value="Transferência">Transferência</option>
          </select>
        </div>
        <div class="form-group">
          <label for="payDesc">Descrição</label>
          <select id="payDesc">
            <option value="Sinal (50%)">Sinal (50%)</option>
            <option value="Pagamento final" ${c.depositPaid > 0 ? 'selected' : ''}>Pagamento final</option>
            <option value="Pagamento integral" ${c.depositPaid === 0 ? 'selected' : ''}>Pagamento integral</option>
          </select>
        </div>
      </div>

      <div id="paySummaryHint" class="item-sub" style="background:var(--surface-soft); border-radius:10px; padding:9px 10px; margin-bottom:10px;"></div>

      ${p.status !== 'Entregue' ? `
        <label class="checkbox-row">
          <input id="chkMarkDelivered" type="checkbox" ${c.balanceDue <= (defaultCash + defaultCreditUse) + 0.01 ? 'checked' : ''} />
          <span>Marcar pedido como "Entregue" ao quitar</span>
        </label>
      ` : '<div class="item-sub" style="margin-bottom:8px;">✓ Este pedido já está marcado como Entregue.</div>'}
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelPay" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmPay" class="btn btn-sage" style="flex:1;">Confirmar Pagamento</button>
      </div>
    `);

    const updatePaySummary = (recalcCash = false) => {
      const useCred = hasCredit && document.getElementById('chkUseClientCredit').checked;
      let credAmt = 0;
      if (hasCredit) {
        document.getElementById('creditUseBox').classList.toggle('hidden', !useCred);
        if (useCred) {
          credAmt = Math.min(clientCredit, Math.max(0, Number(document.getElementById('payCreditAmount').value) || 0));
        }
        if (recalcCash) {
          const remCash = Math.max(0, targetDue - credAmt);
          document.getElementById('payAmount').value = remCash.toFixed(2);
        }
      }
      const cashAmt = Math.max(0, Number(document.getElementById('payAmount').value) || 0);
      const totalNow = credAmt + cashAmt;
      const newRemaining = Math.max(0, c.balanceDue - totalNow);
      const newClientCred = Math.max(0, clientCredit - credAmt);

      let parts = [];
      if (credAmt > 0.009) parts.push(`<strong>${formatBRL(credAmt)}</strong> do crédito`);
      if (cashAmt > 0.009) parts.push(`<strong>${formatBRL(cashAmt)}</strong> (${document.getElementById('payMethod').value})`);

      const sumEl = document.getElementById('paySummaryHint');
      if (totalNow <= 0.009) {
        sumEl.textContent = 'Informe um valor recebido ou um valor a abater do crédito.';
      } else {
        sumEl.innerHTML =
          `Total aplicado agora: <strong>${formatBRL(totalNow)}</strong> (${parts.join(' + ')})` +
          `<br />Restará na peça: <strong>${formatBRL(newRemaining)}</strong>` +
          (hasCredit ? ` · Saldo restante da cliente: <strong>${formatBRL(newClientCred)}</strong>` : '');
      }
    };

    if (hasCredit) {
      document.getElementById('chkUseClientCredit').onchange = () => updatePaySummary(true);
      document.getElementById('payCreditAmount').oninput = () => updatePaySummary(true);
    }
    document.getElementById('payAmount').oninput = () => updatePaySummary(false);
    document.getElementById('payMethod').onchange = () => updatePaySummary(false);
    updatePaySummary(false);

    document.getElementById('btnCancelPay').onclick = closeModal;
    document.getElementById('btnConfirmPay').onclick = () => withButtonLock('btnConfirmPay', async () => {
      const useCred = hasCredit && document.getElementById('chkUseClientCredit').checked;
      const creditToUse = useCred ? Number((Number(document.getElementById('payCreditAmount').value) || 0).toFixed(2)) : 0;
      const cashAmount = Number((Number(document.getElementById('payAmount').value) || 0).toFixed(2));
      const date = document.getElementById('payDate').value || todayISO();
      const paymentMethod = document.getElementById('payMethod').value;
      const descPrefix = document.getElementById('payDesc').value;
      const chkMarkEl = document.getElementById('chkMarkDelivered');
      const markDel = Boolean(chkMarkEl && chkMarkEl.checked);

      if (creditToUse < 0 || cashAmount < 0 || (creditToUse + cashAmount) <= 0.009) {
        return showToast('Informe um valor recebido ou um valor de crédito maior que zero.');
      }
      if (creditToUse > clientCredit + 0.01) {
        return showToast(`Crédito máximo disponível: ${formatBRL(clientCredit)}.`);
      }

      if (creditToUse > 0 && linkedClient) {
        linkedClient.creditBalance = Math.max(0, Number((clientCredit - creditToUse).toFixed(2)));
        await saveClient(linkedClient, false);

        await saveTransaction({
          id: uid(),
          type: 'credito_usado',
          date,
          amount: creditToUse,
          description: `Abatimento de crédito — ${p.name} (${linkedClient.name})`,
          category: 'Abatimento Crédito',
          paymentMethod: 'Crédito Cliente',
          projectId: p.id,
          clientId: linkedClient.id,
          createdAt: Date.now()
        }, false);
      }

      if (cashAmount > 0) {
        await saveTransaction({
          id: uid(),
          type: 'venda',
          date,
          amount: cashAmount,
          description: `${descPrefix} — ${p.name}${p.clientName ? ` (${p.clientName})` : ''}`,
          category: 'Venda / Encomenda',
          paymentMethod,
          projectId: p.id,
          clientId: p.clientId || '',
          createdAt: Date.now()
        }, false);
      }

      p.depositPaid = getProjectPaidTotal(p);
      const shouldMarkDelivered = markDel && getProjectPaidTotal(p) >= calculatePricing(p).finalPrice - 0.05 && p.status !== 'Entregue';
      closeModal();
      if (shouldMarkDelivered) {
        await handleProjectStatusChange(p, 'Entregue', { silentIfNoStockChange: true });
      } else {
        await saveProject(p, true);
      }
      if (typeof onDoneCallback === 'function') {
        onDoneCallback();
      } else if (state.currentView === 'detail' && state.currentProjectId === p.id) {
        renderPricingTab();
      } else if (state.currentView === 'projects') {
        renderProjectsView();
      } else if (state.currentView === 'finance') {
        renderFinanceView();
      }
      if (creditToUse > 0 && cashAmount > 0) {
        showToast(`Abatido ${formatBRL(creditToUse)} do crédito + ${formatBRL(cashAmount)} registrados!`);
      } else if (creditToUse > 0) {
        showToast(`${formatBRL(creditToUse)} abatido do crédito da cliente!`);
      } else {
        showToast('Pagamento registrado no Financeiro!');
      }
    });
  }

  function openManualFinanceModal() {
    const baseExpenseCats = ['Frete / Entrega', 'Taxas / Cartão', 'Marketing / Anúncios', 'Venda Avulsa'];
    const mergedCats = [...new Set([...baseExpenseCats, ...getProductCategories(), 'Outros'])];

    openModal(`
      <h3 style="margin:0 0 12px;">Novo Lançamento Financeiro</h3>
      <div class="form-grid">
        <div class="form-group">
          <label for="txType">Tipo</label>
          <select id="txType">
            <option value="despesa">Despesa (Saída)</option>
            <option value="venda">Venda Avulsa (Entrada)</option>
            <option value="compra_estoque">Compra Avulsa de Material</option>
          </select>
        </div>
        <div class="form-group">
          <label for="txAmount">Valor (R$) *</label>
          <input id="txAmount" type="number" step="0.01" min="0.01" placeholder="25.00" autofocus />
        </div>
        <div class="form-group full">
          <label for="txDesc">Descrição *</label>
          <input id="txDesc" type="text" placeholder="Ex: Frete Correios, Taxa maquininha, Feira..." />
        </div>
        <div class="form-group">
          <label for="txCategory">Categoria</label>
          <select id="txCategory">
            ${mergedCats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="txDate">Data</label>
          <input id="txDate" type="date" value="${todayISO()}" />
        </div>
        <div class="form-group full">
          <label for="txMethod">Forma de pagamento</label>
          <select id="txMethod">
            <option value="Pix">Pix</option>
            <option value="Cartão">Cartão</option>
            <option value="Dinheiro">Dinheiro</option>
            <option value="Transferência">Transferência</option>
          </select>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelTx" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveTx" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelTx').onclick = closeModal;
    document.getElementById('btnSaveTx').onclick = () => withButtonLock('btnSaveTx', async () => {
      const type = document.getElementById('txType').value;
      const amount = Number(document.getElementById('txAmount').value);
      const description = document.getElementById('txDesc').value.trim();
      const category = document.getElementById('txCategory').value;
      const date = document.getElementById('txDate').value || todayISO();
      const paymentMethod = document.getElementById('txMethod').value;

      if (!amount || amount <= 0 || !description) {
        return showToast('Preencha valor e descrição.');
      }

      await saveTransaction({
        id: uid(),
        type,
        date,
        amount,
        description,
        category,
        paymentMethod,
        createdAt: Date.now()
      });

      closeModal();
      renderFinanceView();
      showToast('Lançamento salvo!');
    });
  }

  function openTemplateModal(editTpl = null) {
    const isEdit = Boolean(editTpl);
    const vars = ['{cliente}', '{peca}', '{itens}', '{qtd}', '{valor_unit}', '{valor}', '{desconto}', '{sinal}', '{saldo}', '{entrega}', '{material}', '{dimensoes}', '{endereco}', '{pix}', '{cuidados}'];

    openModal(`
      <h3 style="margin:0 0 12px;">${isEdit ? 'Editar Modelo de Mensagem' : 'Novo Modelo de Mensagem'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="tplTitle">Nome do modelo *</label>
          <input id="tplTitle" type="text" value="${escapeHtml(isEdit ? editTpl.title : '')}" placeholder="Ex: Orçamento Encomenda / Cobrança Pix" />
        </div>
        <div class="form-group full">
          <label for="tplType">Classificação</label>
          <select id="tplType">
            <option value="orcamento" ${isEdit && editTpl.type === 'orcamento' ? 'selected' : ''}>Orçamento</option>
            <option value="cobranca" ${isEdit && editTpl.type === 'cobranca' ? 'selected' : ''}>Cobrança (Peça Pronta)</option>
          </select>
        </div>
      </div>
      <label>Toque para inserir variável automática:</label>
      <div class="var-chips">
        ${vars.map((v) => `<button type="button" class="var-chip" data-insert-var="${v}">${v}</button>`).join('')}
      </div>
      <div class="form-group">
        <label for="tplBody">Texto da mensagem *</label>
        <textarea id="tplBody" style="min-height:170px;">${escapeHtml(isEdit ? editTpl.body : '')}</textarea>
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelTpl" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveTpl" class="btn btn-primary" style="flex:1;">Salvar Modelo</button>
      </div>
    `);

    document.querySelectorAll('[data-insert-var]').forEach((chip) => {
      chip.onclick = () => {
        const ta = document.getElementById('tplBody');
        const v = chip.dataset.insertVar;
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + v + ta.value.slice(end);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = start + v.length;
      };
    });

    document.getElementById('btnCancelTpl').onclick = closeModal;
    document.getElementById('btnSaveTpl').onclick = async () => {
      const title = document.getElementById('tplTitle').value.trim();
      const type = document.getElementById('tplType').value;
      const body = document.getElementById('tplBody').value.trim();
      if (!title || !body) return showToast('Informe nome e texto do modelo.');

      const list = [...(state.settings.messageTemplates || [])];
      if (isEdit) {
        const idx = list.findIndex((t) => t.id === editTpl.id);
        if (idx >= 0) list[idx] = { ...editTpl, title, type, body };
      } else {
        list.push({ id: uid(), title, type, body });
      }

      state.settings.messageTemplates = list;
      await dbPut('settings', state.settings);
      await markDataChanged();
      closeModal();
      renderTemplatesList();
      showToast('Modelo salvo!');
    };
  }

  // =========================================================================
  // 17. CRONÔMETRO, MATERIAIS & AÇÕES DO PEDIDO / PEÇA SELECIONADA
  // =========================================================================
  async function toggleTimer() {
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    if (!order || !item) return;

    if (!item.activeSessionStart) {
      const otherRun = findRunningTimer();
      if (otherRun && (otherRun.order.id !== order.id || otherRun.item.id !== item.id)) {
        const dur = Math.max(1000, Date.now() - otherRun.item.activeSessionStart);
        otherRun.item.sessions = otherRun.item.sessions || [];
        otherRun.item.sessions.push({
          id: uid(),
          startTime: otherRun.item.activeSessionStart,
          endTime: Date.now(),
          durationMs: dur,
          note: 'Pausa automática (trocou de peça)'
        });
        otherRun.item.activeSessionStart = null;
        await saveProject(otherRun.order, false);
      }

      item.activeSessionStart = Date.now();
      const autoPromote = order.status === 'Em orçamento' || order.status === 'Aguardando material';
      if (autoPromote) {
        await handleProjectStatusChange(order, 'Em produção', { silentIfNoStockChange: true });
      } else {
        await saveProject(order, false);
      }
      renderOrderItemsBar(order);
      updateTimerDisplay();
      if (!autoPromote || getPendingStockMaterials(order).length === 0) {
        showToast('Cronômetro iniciado!');
      }
    } else {
      const startTs = item.activeSessionStart;
      const endTs = Date.now();
      const durationMs = Math.max(1000, endTs - startTs);

      openModal(`
        <h3 style="margin:0 0 8px;">Salvar Sessão de Trabalho</h3>
        <p class="item-sub" style="margin:0 0 12px;">
          <strong>${escapeHtml(item.name)}</strong> · Tempo desta sessão: <strong>${formatDuration(durationMs)}</strong>
        </p>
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
        item.activeSessionStart = null;
        await saveProject(order, false);
        closeModal();
        renderOrderItemsBar(order);
        updateTimerDisplay();
        showToast('Sessão descartada.');
      };
      document.getElementById('btnSaveSession').onclick = async () => {
        const note = document.getElementById('sessionNoteInput').value.trim() || 'Produção';
        item.sessions = item.sessions || [];
        item.sessions.push({ id: uid(), startTime: startTs, endTime: endTs, durationMs, note });
        item.activeSessionStart = null;
        await saveProject(order);
        closeModal();
        renderOrderItemsBar(order);
        updateItemContextBanners(order, item);
        updateTimerDisplay();
        renderSessionsList(item);
        renderPricingTab();
        showToast('Sessão registrada!');
      };
    }
  }

  function openManualTimeModal() {
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    if (!order || !item) return;

    openModal(`
      <h3 style="margin:0 0 8px;">Adicionar Tempo Manual</h3>
      <p class="item-sub" style="margin:0 0 12px;">Peça: <strong>${escapeHtml(item.name)}</strong></p>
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
          <input id="manNote" type="text" value="Registro manual" />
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
      if (ms <= 0) return showToast('Informe um tempo maior que zero.');
      item.sessions = item.sessions || [];
      item.sessions.push({
        id: uid(),
        startTime: Date.now(),
        endTime: Date.now(),
        durationMs: ms,
        note: document.getElementById('manNote').value.trim() || 'Registro manual'
      });
      await saveProject(order);
      closeModal();
      updateItemContextBanners(order, item);
      updateTimerDisplay();
      renderSessionsList(item);
      renderPricingTab();
      showToast('Tempo adicionado!');
    };
  }

  async function confirmStockMaterialToProject() {
    const order = getCurrentProject();
    const curPiece = getCurrentItem(order);
    const stockItem = state.inventory.find((i) => i.id === state.selectedStockItemId);
    if (!order || !curPiece || !stockItem) return;

    const perUnitQty = Number(document.getElementById('selStockUseQty').value);
    if (!perUnitQty || perUnitQty <= 0) return showToast('Informe a quantidade usada.');

    const iQty = getItemQuantity(curPiece);
    const totalNeed = Number((perUnitQty * iQty).toFixed(4));
    const deduct = document.getElementById('chkDeductStock').checked;
    const sim = simulateFifoConsumption(stockItem, totalNeed);
    const matId = uid();

    let appliedAllocs = [];
    let deductedQty = 0;
    let shortfallQty = totalNeed;

    if (deduct && sim.allocations.length > 0) {
      await applyStockDeduction(stockItem, sim.allocations, {
        type: 'piece_deduct',
        projectId: order.id,
        projectName: order.name,
        itemId: curPiece.id,
        itemName: curPiece.name,
        materialId: matId,
        note: iQty > 1 ? `Vínculo na peça (${iQty}×)` : 'Vínculo na peça'
      });
      appliedAllocs = sim.allocations;
      deductedQty = appliedAllocs.reduce((s, a) => s + (Number(a.qty) || 0), 0);
      shortfallQty = Math.max(0, Number((totalNeed - deductedQty).toFixed(4)));
    }

    const mat = {
      id: matId,
      name: stockItem.colorLot ? `${stockItem.name} (${stockItem.colorLot})` : stockItem.name,
      category: stockItem.category,
      mode: stockItem.unitType === 'g' ? 'weight' : 'unit',
      qty: perUnitQty,
      usedWeightGrams: stockItem.unitType === 'g' ? perUnitQty : undefined,
      unitPrice: sim.latestUnitPrice,
      regularUnitPrice: sim.latestRegularUnitPrice,
      totalCost: sim.realCost / iQty,
      quoteCost: sim.regularCost / iQty,
      stockItemId: stockItem.id,
      deductedFromStock: deduct && deductedQty > 0 && shortfallQty <= 0.0001,
      deductedQty: Number(deductedQty.toFixed(4)),
      shortfallQty: deduct ? shortfallQty : totalNeed,
      allocations: appliedAllocs
    };

    curPiece.materials = curPiece.materials || [];
    curPiece.materials.push(mat);
    await saveProject(order);

    state.selectedStockItemId = null;
    renderMaterialsTab();
    renderPricingTab();
    if (deduct && deductedQty > 0 && shortfallQty > 0.0001) {
      showToast(`Baixa parcial: ${formatQty(deductedQty, stockItem.unitType)} baixados · falta ${formatQty(shortfallQty, stockItem.unitType)}.`);
    } else if (deduct && deductedQty > 0) {
      showToast('Material vinculado e baixado do estoque!');
    } else if (deduct) {
      showToast('Material vinculado (sem saldo no estoque para baixar agora).');
    } else {
      showToast('Material vinculado à peça!');
    }
  }

  async function deductSingleMaterial(order, pieceItem, mat, silent = false) {
    if (!mat || !mat.stockItemId) return { ok: false, reason: 'invalid' };
    const iQty = getItemQuantity(pieceItem);
    const needed = getMaterialShortfallQty(mat, pieceItem);
    if (needed <= 0.0001) return { ok: false, reason: 'already' };

    const stockItem = state.inventory.find((i) => i.id === mat.stockItemId);
    if (!stockItem) {
      if (!silent) showToast('Este produto não existe mais no Estoque.');
      return { ok: false, reason: 'missing' };
    }

    const sim = simulateFifoConsumption(stockItem, needed);
    if (sim.allocations.length === 0) {
      if (!silent) showToast(`"${stockItem.name}" está sem saldo no estoque (Em falta).`);
      return { ok: false, reason: 'empty' };
    }

    await applyStockDeduction(stockItem, sim.allocations, {
      type: 'piece_deduct',
      projectId: order.id,
      projectName: order.name,
      itemId: pieceItem.id,
      itemName: pieceItem.name,
      materialId: mat.id,
      note: getMaterialDeductedQty(mat, pieceItem) > 0.0001 ? 'Complemento de baixa parcial' : 'Baixa de material da peça'
    });

    const mergedAllocs = [...(Array.isArray(mat.allocations) ? mat.allocations : [])];
    for (const a of sim.allocations) {
      const prev = mergedAllocs.find((x) => x.lotId === a.lotId);
      if (prev) prev.qty = Number((prev.qty + a.qty).toFixed(4));
      else mergedAllocs.push({ ...a });
    }

    const totalQty = getMaterialTotalQty(mat, pieceItem);
    const totalDeducted = mergedAllocs.reduce((s, a) => s + (Number(a.qty) || 0), 0);
    const newShortfall = Math.max(0, Number((totalQty - totalDeducted).toFixed(4)));

    const allocRealCost = mergedAllocs.reduce((s, a) => s + (Number(a.qty) || 0) * (Number(a.unitPrice) || 0), 0);
    const allocRegCost = mergedAllocs.reduce(
      (s, a) => s + (Number(a.qty) || 0) * (Number(a.regularUnitPrice ?? a.unitPrice) || 0),
      0
    );

    mat.allocations = mergedAllocs;
    mat.deductedQty = Number(totalDeducted.toFixed(4));
    mat.shortfallQty = newShortfall;
    mat.deductedFromStock = newShortfall <= 0.0001;
    mat.totalCost = (allocRealCost + newShortfall * sim.latestUnitPrice) / iQty;
    mat.unitPrice = sim.latestUnitPrice;
    mat.regularUnitPrice = sim.latestRegularUnitPrice;
    if (!mat.quoteCost || mat.quoteCost <= 0) {
      mat.quoteCost = (allocRegCost + newShortfall * sim.latestRegularUnitPrice) / iQty;
    }

    if (!silent) {
      await saveProject(order);
      renderMaterialsTab();
      renderPricingTab();
      if (newShortfall > 0.0001) {
        showToast(`Baixa parcial realizada · ainda falta baixar ${formatQty(newShortfall, stockItem.unitType)}.`);
      } else {
        showToast('Baixa no estoque concluída (PEPS)!');
      }
    }
    return { ok: true, shortfallQty: newShortfall };
  }

  async function deductAllPendingMaterials(order, silentToast = false) {
    const pending = getPendingStockMaterials(order);
    if (pending.length === 0) return { done: 0, skippedEmpty: 0 };

    let done = 0;
    let skippedEmpty = 0;
    for (const { item, mat } of pending) {
      const res = await deductSingleMaterial(order, item, mat, true);
      if (res.ok) done++;
      else if (res.reason === 'empty' || res.reason === 'missing') skippedEmpty++;
    }

    if (done > 0) {
      await saveProject(order);
      if (state.currentView === 'detail' && state.currentProjectId === order.id) {
        renderMaterialsTab();
        renderPricingTab();
      }
    }

    if (!silentToast) {
      if (done > 0 && skippedEmpty > 0) {
        showToast(`Baixa feita em ${done} item(ns). ${skippedEmpty} estava(m) sem saldo.`);
      } else if (done > 0) {
        showToast(`Baixa realizada em ${done} ${done === 1 ? 'material' : 'materiais'}!`);
      } else {
        showToast('Nenhum item pôde ser baixado (estoque em falta).');
      }
    }
    return { done, skippedEmpty };
  }

  async function revertAllDeductedMaterials(order, silentToast = false, reasonNote = 'Pedido voltou para Em orçamento') {
    const deducted = getDeductedStockMaterials(order);
    if (deducted.length === 0) return { reverted: 0 };

    let reverted = 0;
    for (const { item, mat } of deducted) {
      await restoreStockFromMaterial(mat, {
        projectId: order.id,
        projectName: order.name,
        itemId: item.id,
        itemName: item.name,
        note: reasonNote
      });
      mat.deductedFromStock = false;
      mat.deductedQty = 0;
      mat.shortfallQty = getMaterialTotalQty(mat, item);
      mat.allocations = [];
      reverted++;
    }

    if (reverted > 0) {
      await saveProject(order);
      if (state.currentView === 'detail' && state.currentProjectId === order.id) {
        renderMaterialsTab();
        renderPricingTab();
      }
    }

    if (!silentToast && reverted > 0) {
      showToast(`${reverted} ${reverted === 1 ? 'material devolvido' : 'materiais devolvidos'} ao estoque (sem baixa)!`);
    }
    return { reverted };
  }

  function openDeductPromptModal(order, newStatus) {
    const pending = getPendingStockMaterials(order);
    if (pending.length === 0) return;

    const multiItems = getOrderItems(order).length > 1;
    const previewItems = pending.slice(0, 6).map(({ item, mat }) => {
      const shVal = getMaterialShortfallQty(mat, item);
      const unitStr = formatQty(shVal, mat.mode === 'weight' ? 'g' : 'un');
      const pieceTag = multiItems ? ` <span style="color:var(--text-muted);">[${escapeHtml(item.name)}]</span>` : '';
      return `<li><strong>${escapeHtml(mat.name)}</strong> (${escapeHtml(unitStr)})${pieceTag}</li>`;
    }).join('');
    const moreTxt = pending.length > 6 ? `<li style="color:var(--text-muted);">... e mais ${pending.length - 6} item(ns)</li>` : '';

    openModal(`
      <h3 style="margin:0 0 8px;">Dar baixa nos materiais do estoque?</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        O pedido <strong>${escapeHtml(order.name)}</strong> mudou para <strong>${escapeHtml(newStatus)}</strong> e possui <strong>${pending.length} ${pending.length === 1 ? 'material' : 'materiais'}</strong> do estoque ainda sem baixa:
      </p>
      <ul style="margin:0 0 12px; padding-left:18px; font-size:0.84rem; color:var(--text);">
        ${previewItems}
        ${moreTxt}
      </ul>
      <p class="item-sub" style="margin:0 0 14px;">
        Deseja dar baixa em tudo automaticamente agora (PEPS) ou manter como está para ir baixando gradualmente na aba <strong>Materiais</strong>?
      </p>
      <div style="display:flex; flex-direction:column; gap:8px;">
        <button id="btnPromptDeductAll" class="btn btn-sage btn-block">⬇ Dar baixa em tudo automaticamente (${pending.length})</button>
        <button id="btnPromptKeepPending" class="btn btn-secondary btn-block">Manter como está (baixar manualmente depois)</button>
      </div>
    `);

    document.getElementById('btnPromptKeepPending').onclick = () => {
      closeModal();
      showToast(`Status: ${newStatus} — materiais mantidos sem baixa.`);
    };

    document.getElementById('btnPromptDeductAll').onclick = async () => {
      closeModal();
      await deductAllPendingMaterials(order);
    };
  }

  async function handleProjectStatusChange(order, newStatus, options = {}) {
    if (!order) return;
    const { silentIfNoStockChange = false } = options;
    const prevStatus = order.status;

    // Se marcar como Entregue enquanto algum cronômetro deste pedido está rodando, encerra e salva a sessão
    let autoPausedCount = 0;
    if (newStatus === 'Entregue') {
      const nowTs = Date.now();
      for (const it of getOrderItems(order)) {
        if (it.activeSessionStart) {
          const dur = Math.max(1000, nowTs - it.activeSessionStart);
          it.sessions = it.sessions || [];
          it.sessions.push({
            id: uid(),
            startTime: it.activeSessionStart,
            endTime: nowTs,
            durationMs: dur,
            note: 'Encerrada automaticamente ao entregar'
          });
          it.activeSessionStart = null;
          autoPausedCount++;
        }
      }
      if (autoPausedCount > 0) {
        updateTimerDisplay();
        if (state.currentView === 'detail' && state.currentProjectId === order.id) {
          renderOrderItemsBar(order);
          const curIt = getCurrentItem(order);
          if (curIt) renderSessionsList(curIt);
        }
      }
    }

    order.status = newStatus;
    const specSel = document.getElementById('specStatus');
    if (specSel && state.currentProjectId === order.id) {
      specSel.value = newStatus;
    }
    updateTopStatusBadge(order);

    if (newStatus === 'Em orçamento') {
      const { reverted } = await revertAllDeductedMaterials(order, true, 'Pedido movido para Em orçamento');
      await saveProject(order, reverted === 0);

      if (state.currentView === 'detail' && state.currentProjectId === order.id) {
        renderMaterialsTab();
        renderPricingTab();
      }

      if (reverted > 0) {
        showToast(`Status: Em orçamento — ${reverted} ${reverted === 1 ? 'material devolvido' : 'materiais devolvidos'} ao estoque!`);
      } else if (!silentIfNoStockChange) {
        showToast('Status alterado para Em orçamento.');
      }
      return;
    }

    await saveProject(order);

    if (state.currentView === 'detail' && state.currentProjectId === order.id) {
      renderMaterialsTab();
      renderPricingTab();
    }

    const pending = getPendingStockMaterials(order);
    if (prevStatus === 'Em orçamento' && pending.length > 0) {
      openDeductPromptModal(order, newStatus);
    } else if (!silentIfNoStockChange) {
      showToast(`Status alterado para ${newStatus}.`);
    }
  }

  async function addManualMaterialToProject() {
    const order = getCurrentProject();
    const curPiece = getCurrentItem(order);
    if (!order || !curPiece) return;

    const name = document.getElementById('matName').value.trim();
    const category = document.getElementById('matCategory').value;
    const mode = document.getElementById('matMode').value;
    const buyDate = document.getElementById('matBuyDate').value || todayISO();
    const payMethod = document.getElementById('matPayMethod').value || 'Pix';
    const launchFin = document.getElementById('chkManualLaunchFin').checked;
    const saveToStock = document.getElementById('chkManualSaveStock').checked;

    if (!name) return showToast('Digite o nome do material.');

    let item = null;
    let stockQtyTotal = 0;
    let stockUsedQty = 0;
    let stockTotalPaid = 0;

    if (mode === 'weight') {
      const totalWeightGrams = Number(document.getElementById('matPackWeight').value);
      const packPrice = Number(document.getElementById('matPackPrice').value);
      const usedWeightGrams = Number(document.getElementById('matUsedGrams').value);
      if (!totalWeightGrams || !usedWeightGrams || packPrice < 0 || isNaN(packPrice)) {
        return showToast('Preencha peso do novelo, preço e gramas usadas.');
      }
      const totalCost = (packPrice / totalWeightGrams) * usedWeightGrams;
      item = {
        id: uid(),
        name,
        category,
        mode,
        totalWeightGrams,
        unitPrice: packPrice,
        usedWeightGrams,
        qty: usedWeightGrams,
        totalCost,
        quoteCost: totalCost,
        buyDate,
        paymentMethod: payMethod
      };
      stockQtyTotal = totalWeightGrams;
      stockUsedQty = usedWeightGrams;
      stockTotalPaid = packPrice;
    } else {
      const qty = Number(document.getElementById('matQty').value);
      const unitPrice = Number(document.getElementById('matUnitPrice').value);
      if (!qty || unitPrice < 0 || isNaN(unitPrice)) {
        return showToast('Preencha quantidade e valor unitário.');
      }
      const totalCost = qty * unitPrice;
      item = {
        id: uid(),
        name,
        category,
        mode,
        qty,
        unitPrice,
        totalCost,
        quoteCost: totalCost,
        buyDate,
        paymentMethod: payMethod
      };
      stockQtyTotal = qty;
      stockUsedQty = qty;
      stockTotalPaid = totalCost;
    }

    const iQty = getItemQuantity(curPiece);

    if (saveToStock) {
      const unitType = mode === 'weight' ? 'g' : 'un';
      const lotId = uid();
      const stockItemId = uid();
      const perUnitCost = stockQtyTotal > 0 ? stockTotalPaid / stockQtyTotal : 0;
      const shouldDeduct = order.status !== 'Em orçamento';
      const totalUsedNeed = stockUsedQty * iQty;
      const deductedQty = shouldDeduct ? Math.min(stockQtyTotal, totalUsedNeed) : 0;
      const remainingQty = Math.max(0, Number((stockQtyTotal - deductedQty).toFixed(4)));
      const shortfallQty = Math.max(0, Number((totalUsedNeed - deductedQty).toFixed(4)));

      const newStockItem = {
        id: stockItemId,
        name,
        category,
        unitType,
        colorLot: '',
        minStock: 0,
        supplierUrl: '',
        photo: '',
        lots: [
          {
            id: lotId,
            date: buyDate,
            initialQty: stockQtyTotal,
            remainingQty,
            totalPaid: stockTotalPaid,
            unitPrice: perUnitCost,
            regularTotalPaid: stockTotalPaid,
            regularUnitPrice: perUnitCost,
            paymentMethod: payMethod,
            note: `Cadastrado pelo pedido: ${order.name}`,
            createdAt: Date.now()
          }
        ],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      await saveInventoryItem(newStockItem, false);

      if (deductedQty > 0.0001) {
        await recordStockMovement({
          type: 'piece_deduct',
          date: buyDate,
          stockItemId,
          stockItemName: name,
          unitType,
          qty: deductedQty,
          lotId,
          lotDate: buyDate,
          projectId: order.id,
          projectName: order.name,
          itemId: curPiece.id,
          itemName: curPiece.name,
          materialId: item.id,
          note: 'Cadastrado e baixado na peça',
          cost: deductedQty * perUnitCost
        });
      }

      item.stockItemId = stockItemId;
      item.unitPrice = perUnitCost;
      item.regularUnitPrice = perUnitCost;
      item.deductedFromStock = shouldDeduct && deductedQty > 0 && shortfallQty <= 0.0001;
      item.deductedQty = deductedQty;
      item.shortfallQty = shouldDeduct ? shortfallQty : totalUsedNeed;
      item.allocations = deductedQty > 0
        ? [{ lotId, qty: deductedQty, unitPrice: perUnitCost, regularUnitPrice: perUnitCost }]
        : [];

      if (launchFin && stockTotalPaid > 0) {
        const txId = uid();
        await saveTransaction({
          id: txId,
          type: 'compra_estoque',
          date: buyDate,
          amount: stockTotalPaid,
          description: `Compra: ${name} (${formatQty(stockQtyTotal, unitType)})`,
          category,
          paymentMethod: payMethod,
          stockItemId,
          lotId,
          createdAt: Date.now()
        }, false);
        item.financeTxId = txId;
      }
    } else if (launchFin && item.totalCost > 0) {
      const txId = uid();
      await saveTransaction({
        id: txId,
        type: 'compra_estoque',
        date: buyDate,
        amount: Number((item.totalCost * iQty).toFixed(2)),
        description: `Material avulso${iQty > 1 ? ` (×${iQty})` : ''}: ${name} (${order.name})`,
        category,
        paymentMethod: payMethod,
        projectId: order.id,
        itemId: curPiece.id,
        materialId: item.id,
        createdAt: Date.now()
      }, false);
      item.financeTxId = txId;
    }

    curPiece.materials = curPiece.materials || [];
    curPiece.materials.push(item);
    await saveProject(order);

    document.getElementById('matName').value = '';
    document.getElementById('matUsedGrams').value = '';
    document.getElementById('matUnitPrice').value = '';
    document.getElementById('chkManualSaveStock').checked = false;
    updateManualFinHint();

    renderMaterialsTab();
    renderPricingTab();
    if (saveToStock && launchFin) {
      showToast('Material adicionado, salvo no Estoque e lançado no Financeiro!');
    } else if (saveToStock) {
      showToast('Material adicionado e salvo no Estoque!');
    } else if (launchFin) {
      showToast('Material avulso adicionado e lançado no Financeiro!');
    } else {
      showToast('Item avulso adicionado!');
    }
  }

  async function launchExistingAvulsoToFinance(order, pieceItem, mat) {
    if (!mat || mat.financeTxId) return;
    const iQty = getItemQuantity(pieceItem);
    const amount = Number(((mat.totalCost || 0) * iQty).toFixed(2));
    if (amount <= 0) return showToast('Este material está com custo R$ 0,00.');

    const txId = uid();
    await saveTransaction({
      id: txId,
      type: 'compra_estoque',
      date: mat.buyDate || todayISO(),
      amount,
      description: `Material avulso${iQty > 1 ? ` (×${iQty})` : ''}: ${mat.name} (${order.name})`,
      category: mat.category || 'Aviamento',
      paymentMethod: mat.paymentMethod || 'Pix',
      projectId: order.id,
      itemId: pieceItem.id,
      materialId: mat.id,
      createdAt: Date.now()
    }, false);

    mat.financeTxId = txId;
    await saveProject(order);
    renderMaterialsTab();
    showToast('Material avulso lançado no Financeiro!');
  }

  function openPromoteMaterialToStockModal(order, pieceItem, mat) {
    const unitType = mat.mode === 'weight' ? 'g' : 'un';
    const iQty = getItemQuantity(pieceItem);
    const usedUnitQty = getMaterialQty(mat);
    const totalUsedQty = Number((usedUnitQty * iQty).toFixed(4));
    const defaultInitQty = mat.mode === 'weight' ? (Number(mat.totalWeightGrams) || totalUsedQty) : totalUsedQty;
    const defaultTotalPaid = mat.mode === 'weight'
      ? (Number(mat.unitPrice) || Number(mat.totalCost) || 0)
      : (Number(mat.totalCost) * iQty || 0);
    const cats = [...getProductCategories()];
    if (mat.category && !cats.includes(mat.category)) cats.push(mat.category);
    const hasFinTx = Boolean(mat.financeTxId);

    openModal(`
      <h3 style="margin:0 0 6px;">Levar Material para o Estoque</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Já usado nesta peça: <strong>${formatQty(totalUsedQty, unitType)}</strong>. Informe o total que você comprou — o app calcula a sobra automaticamente!
      </p>
      <div class="form-grid">
        <div class="form-group full">
          <label for="promName">Nome no Estoque *</label>
          <input id="promName" type="text" value="${escapeHtml(mat.name)}" />
        </div>
        <div class="form-group">
          <label for="promCategory">Categoria</label>
          <select id="promCategory">
            ${cats.map((c) => `<option value="${escapeHtml(c)}" ${mat.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="promColorLot">Cor / Especificação</label>
          <input id="promColorLot" type="text" placeholder="Opcional" />
        </div>
        <div class="form-group full">
          <label for="promTotalQty">Quantidade total comprada (${unitType}) *</label>
          <input id="promTotalQty" type="number" step="0.1" min="0.1" value="${defaultInitQty}" />
        </div>
        <div class="form-group">
          <label for="promTotalPaid">Valor pago total (R$) *</label>
          <input id="promTotalPaid" type="number" step="0.01" min="0" value="${defaultTotalPaid.toFixed(2)}" />
        </div>
        <div class="form-group">
          <label for="promRegularPaid">Valor comum / sem promo (opcional)</label>
          <input id="promRegularPaid" type="number" step="0.01" min="0" placeholder="Se comprou em promo" />
        </div>
        <div class="form-group full">
          <label for="promUrl">Link da loja / fornecedor (opcional)</label>
          <input id="promUrl" type="url" placeholder="https://..." />
        </div>
        <div class="form-group full" style="margin-bottom:0;">
          <div class="form-grid stack-xs">
            <div class="form-group">
              <label for="promDate">Data da compra</label>
              <input id="promDate" type="date" value="${escapeHtml(mat.buyDate || todayISO())}" />
            </div>
            <div class="form-group">
              <label for="promMethod">Pagamento</label>
              <select id="promMethod">
                <option value="Pix" ${mat.paymentMethod === 'Pix' ? 'selected' : ''}>Pix</option>
                <option value="Cartão" ${mat.paymentMethod === 'Cartão' ? 'selected' : ''}>Cartão</option>
                <option value="Dinheiro" ${mat.paymentMethod === 'Dinheiro' ? 'selected' : ''}>Dinheiro</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <div id="promRemainHint" class="item-sub" style="margin-bottom:8px;"></div>

      <label class="checkbox-row">
        <input id="chkPromDeduct" type="checkbox" ${order.status !== 'Em orçamento' ? 'checked' : ''} />
        <span>Descontar os ${formatQty(totalUsedQty, unitType)} usados nesta peça do saldo</span>
      </label>
      <label class="checkbox-row">
        <input id="chkPromFin" type="checkbox" checked />
        <span>${hasFinTx ? 'Atualizar lançamento já existente no Financeiro (sem duplicar)' : 'Lançar esta compra no Financeiro'}</span>
      </label>

      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelProm" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmProm" class="btn btn-sage" style="flex:1;">Salvar no Estoque</button>
      </div>
    `);

    const updatePromHint = () => {
      const totQ = Number(document.getElementById('promTotalQty').value) || 0;
      const deduct = document.getElementById('chkPromDeduct').checked;
      const rem = deduct ? Math.max(0, totQ - totalUsedQty) : totQ;
      document.getElementById('promRemainHint').innerHTML =
        `Saldo que ficará disponível no Estoque: <strong>${formatQty(rem, unitType)}</strong>`;
    };
    updatePromHint();
    document.getElementById('promTotalQty').oninput = updatePromHint;
    document.getElementById('chkPromDeduct').onchange = updatePromHint;
    document.getElementById('btnCancelProm').onclick = closeModal;

    document.getElementById('btnConfirmProm').onclick = async () => {
      const name = document.getElementById('promName').value.trim();
      const category = document.getElementById('promCategory').value;
      const colorLot = document.getElementById('promColorLot').value.trim();
      const totalQty = Number(document.getElementById('promTotalQty').value);
      const totalPaid = Number(document.getElementById('promTotalPaid').value);
      const regInput = Number(document.getElementById('promRegularPaid').value);
      const regularTotalPaid = regInput > 0 ? regInput : totalPaid;
      const supplierUrl = document.getElementById('promUrl').value.trim();
      const date = document.getElementById('promDate').value || todayISO();
      const method = document.getElementById('promMethod').value;
      const deduct = document.getElementById('chkPromDeduct').checked;
      const syncFin = document.getElementById('chkPromFin').checked;

      if (!name || !totalQty || totalQty <= 0 || isNaN(totalPaid) || totalPaid < 0) {
        return showToast('Preencha nome, quantidade comprada e valor pago.');
      }

      const lotId = uid();
      const stockItemId = uid();
      const unitPrice = totalPaid / totalQty;
      const regularUnitPrice = regularTotalPaid / totalQty;
      const deductedQty = deduct ? Math.min(totalQty, totalUsedQty) : 0;
      const remainingQty = Math.max(0, Number((totalQty - deductedQty).toFixed(4)));
      const shortfallQty = Math.max(0, Number((totalUsedQty - deductedQty).toFixed(4)));

      const newStockItem = {
        id: stockItemId,
        name,
        category,
        unitType,
        colorLot,
        minStock: 0,
        supplierUrl,
        photo: '',
        lots: [
          {
            id: lotId,
            date,
            initialQty: totalQty,
            remainingQty,
            totalPaid,
            unitPrice,
            regularTotalPaid,
            regularUnitPrice,
            paymentMethod: method,
            note: `Enviado do pedido: ${order.name}`,
            createdAt: Date.now()
          }
        ],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveInventoryItem(newStockItem, false);

      if (deductedQty > 0.0001) {
        await recordStockMovement({
          type: 'piece_deduct',
          date,
          stockItemId,
          stockItemName: colorLot ? `${name} (${colorLot})` : name,
          unitType,
          qty: deductedQty,
          lotId,
          lotDate: date,
          projectId: order.id,
          projectName: order.name,
          itemId: pieceItem.id,
          itemName: pieceItem.name,
          materialId: mat.id,
          note: 'Convertido de avulso para estoque',
          cost: deductedQty * unitPrice
        });
      }

      mat.name = colorLot ? `${name} (${colorLot})` : name;
      mat.category = category;
      mat.stockItemId = stockItemId;
      mat.unitPrice = unitPrice;
      mat.regularUnitPrice = regularUnitPrice;
      mat.totalCost = usedUnitQty * unitPrice;
      mat.quoteCost = usedUnitQty * regularUnitPrice;
      mat.deductedFromStock = deduct && deductedQty > 0 && shortfallQty <= 0.0001;
      mat.deductedQty = deductedQty;
      mat.shortfallQty = deduct ? shortfallQty : totalUsedQty;
      mat.allocations = deductedQty > 0
        ? [{ lotId, qty: deductedQty, unitPrice, regularUnitPrice }]
        : [];

      if (syncFin && totalPaid > 0) {
        const existingTx = mat.financeTxId ? state.transactions.find((t) => t.id === mat.financeTxId) : null;
        if (existingTx) {
          existingTx.amount = totalPaid;
          existingTx.date = date;
          existingTx.description = `Compra: ${name} (${formatQty(totalQty, unitType)})`;
          existingTx.category = category;
          existingTx.paymentMethod = method;
          existingTx.stockItemId = stockItemId;
          existingTx.lotId = lotId;
          await saveTransaction(existingTx, false);
        } else {
          const txId = uid();
          await saveTransaction({
            id: txId,
            type: 'compra_estoque',
            date,
            amount: totalPaid,
            description: `Compra: ${name} (${formatQty(totalQty, unitType)})`,
            category,
            paymentMethod: method,
            stockItemId,
            lotId,
            createdAt: Date.now()
          }, false);
          mat.financeTxId = txId;
        }
      }

      await saveProject(order);
      closeModal();
      renderMaterialsTab();
      renderPricingTab();
      showToast('Material levado para o Estoque com sucesso!');
    };
  }

  function openEditSessionModal(order, pieceItem, session) {
    const totalMin = Math.max(1, Math.round((Number(session.durationMs) || 0) / 60000));
    const initH = Math.floor(totalMin / 60);
    const initM = totalMin % 60;

    openModal(`
      <h3 style="margin:0 0 12px;">Editar Sessão de Trabalho</h3>
      <div class="form-grid">
        <div class="form-group">
          <label for="edSesHours">Horas</label>
          <input id="edSesHours" type="number" min="0" value="${initH}" />
        </div>
        <div class="form-group">
          <label for="edSesMinutes">Minutos</label>
          <input id="edSesMinutes" type="number" min="0" max="59" value="${initM}" />
        </div>
        <div class="form-group full">
          <label for="edSesNote">Etapa / Observação</label>
          <input id="edSesNote" type="text" value="${escapeHtml(session.note || 'Produção')}" />
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:8px;">
        <button id="btnCancelEdSes" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveEdSes" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelEdSes').onclick = closeModal;
    document.getElementById('btnSaveEdSes').onclick = async () => {
      const h = Math.max(0, Number(document.getElementById('edSesHours').value) || 0);
      const m = Math.max(0, Number(document.getElementById('edSesMinutes').value) || 0);
      const ms = (h * 60 + m) * 60 * 1000;
      if (ms <= 0) return showToast('Informe um tempo maior que zero.');
      session.durationMs = ms;
      session.note = document.getElementById('edSesNote').value.trim() || 'Produção';
      await saveProject(order);
      closeModal();
      updateItemContextBanners(order, pieceItem);
      updateTimerDisplay();
      renderSessionsList(pieceItem);
      renderPricingTab();
      showToast('Sessão atualizada!');
    };
  }

  function openEditMaterialModal(order, pieceItem, mat) {
    if (mat.stockItemId) {
      const unitT = mat.mode === 'weight' ? 'g' : 'un';
      const curQty = getMaterialQty(mat);
      const stockItem = state.inventory.find((i) => i.id === mat.stockItemId);
      const hadDeduction = getMaterialDeductedQty(mat, pieceItem) > 0.0001;

      openModal(`
        <h3 style="margin:0 0 6px;">Editar Material da Peça</h3>
        <p class="item-sub" style="margin:0 0 12px;">
          <strong>${escapeHtml(mat.name)}</strong>${stockItem ? ` · Vinculado ao Estoque` : ''}
        </p>
        <div class="form-grid">
          <div class="form-group full">
            <label for="edMatStockQty">${unitT === 'g' ? 'Gramas usadas por 1 un (g) *' : 'Unidades usadas por 1 peça *'}</label>
            <input id="edMatStockQty" type="number" step="0.1" min="0.1" value="${curQty}" autofocus />
          </div>
          <div class="form-group full">
            <label for="edMatStockQuote">Valor no orçamento por 1 un (R$ — vazio p/ recalcular)</label>
            <input id="edMatStockQuote" type="number" step="0.01" min="0" placeholder="Automático pelo estoque" />
          </div>
        </div>
        ${hadDeduction ? '<p class="item-sub" style="margin:0 0 10px;">ℹ️ Ao mudar a quantidade, a baixa anterior será estornada e recalculada automaticamente (PEPS).</p>' : ''}
        <div style="display:flex; gap:8px; margin-top:8px;">
          <button id="btnCancelEdMat" class="btn btn-secondary" style="flex:1;">Cancelar</button>
          <button id="btnSaveEdMat" class="btn btn-primary" style="flex:1;">Salvar</button>
        </div>
      `);

      document.getElementById('btnCancelEdMat').onclick = closeModal;
      document.getElementById('btnSaveEdMat').onclick = async () => {
        const newQty = Number(document.getElementById('edMatStockQty').value);
        const manualQuoteRaw = document.getElementById('edMatStockQuote').value.trim();
        if (!newQty || newQty <= 0) return showToast('Informe uma quantidade válida.');

        if (hadDeduction) {
          await restoreStockFromMaterial(mat, {
            projectId: order.id,
            projectName: order.name,
            itemId: pieceItem.id,
            itemName: pieceItem.name,
            note: 'Edição de quantidade do material'
          });
          mat.allocations = [];
          mat.deductedQty = 0;
          mat.deductedFromStock = false;
        }

        mat.qty = newQty;
        if (mat.mode === 'weight') mat.usedWeightGrams = newQty;

        const iQty = getItemQuantity(pieceItem);
        const totalNeed = Number((newQty * iQty).toFixed(4));
        if (stockItem) {
          const sim = simulateFifoConsumption(stockItem, totalNeed);
          if (hadDeduction && sim.allocations.length > 0) {
            await applyStockDeduction(stockItem, sim.allocations, {
              type: 'piece_deduct',
              projectId: order.id,
              projectName: order.name,
              itemId: pieceItem.id,
              itemName: pieceItem.name,
              materialId: mat.id,
              note: 'Recálculo após edição de quantidade'
            });
            const dedQ = sim.allocations.reduce((s, a) => s + (Number(a.qty) || 0), 0);
            const shQ = Math.max(0, Number((totalNeed - dedQ).toFixed(4)));
            mat.allocations = sim.allocations;
            mat.deductedQty = Number(dedQ.toFixed(4));
            mat.shortfallQty = shQ;
            mat.deductedFromStock = shQ <= 0.0001;
          } else {
            mat.shortfallQty = totalNeed;
            mat.deductedQty = 0;
            mat.deductedFromStock = false;
          }
          mat.totalCost = sim.realCost / iQty;
          mat.unitPrice = sim.latestUnitPrice;
          mat.regularUnitPrice = sim.latestRegularUnitPrice;
          mat.quoteCost = manualQuoteRaw !== '' ? Math.max(0, Number(manualQuoteRaw) || 0) : (sim.regularCost / iQty);
        } else {
          const ratio = curQty > 0 ? newQty / curQty : 1;
          mat.totalCost = (Number(mat.totalCost) || 0) * ratio;
          mat.quoteCost = manualQuoteRaw !== '' ? Math.max(0, Number(manualQuoteRaw) || 0) : (Number(mat.quoteCost ?? mat.totalCost) || 0) * ratio;
        }

        await saveProject(order);
        closeModal();
        renderMaterialsTab();
        renderPricingTab();
        showToast('Material atualizado!');
      };
      return;
    }

    // Material Avulso
    const cats = [...getProductCategories()];
    if (mat.category && !cats.includes(mat.category)) cats.push(mat.category);
    const existingTx = mat.financeTxId ? state.transactions.find((t) => t.id === mat.financeTxId) : null;
    const isWeight = mat.mode === 'weight';

    openModal(`
      <h3 style="margin:0 0 12px;">Editar Material Avulso</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="edAvName">Nome do item *</label>
          <input id="edAvName" type="text" value="${escapeHtml(mat.name)}" />
        </div>
        <div class="form-group full">
          <label for="edAvCat">Categoria</label>
          <select id="edAvCat">
            ${cats.map((c) => `<option value="${escapeHtml(c)}" ${mat.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
        ${isWeight ? `
          <div class="form-group">
            <label for="edAvPackW">Peso novelo fechado (g) *</label>
            <input id="edAvPackW" type="number" step="1" min="1" value="${Number(mat.totalWeightGrams) || 500}" />
          </div>
          <div class="form-group">
            <label for="edAvPackP">Preço do novelo (R$) *</label>
            <input id="edAvPackP" type="number" step="0.01" min="0" value="${Number(mat.unitPrice || 0).toFixed(2)}" />
          </div>
          <div class="form-group full">
            <label for="edAvUsedG">Gramas usadas por 1 un (g) *</label>
            <input id="edAvUsedG" type="number" step="1" min="1" value="${Number(mat.usedWeightGrams ?? mat.qty) || 0}" />
          </div>
        ` : `
          <div class="form-group">
            <label for="edAvQty">Quantidade por 1 peça *</label>
            <input id="edAvQty" type="number" step="0.1" min="0.1" value="${Number(mat.qty) || 1}" />
          </div>
          <div class="form-group">
            <label for="edAvUnitP">Valor unitário (R$) *</label>
            <input id="edAvUnitP" type="number" step="0.01" min="0" value="${Number(mat.unitPrice || 0).toFixed(2)}" />
          </div>
        `}
        <div class="form-group full" style="margin-bottom:0;">
          <div class="form-grid stack-xs">
            <div class="form-group">
              <label for="edAvDate">Data da compra</label>
              <input id="edAvDate" type="date" value="${escapeHtml((existingTx && existingTx.date) || mat.buyDate || todayISO())}" />
            </div>
            <div class="form-group">
              <label for="edAvMethod">Pagamento</label>
              <select id="edAvMethod">
                ${['Pix', 'Cartão', 'Dinheiro', 'Transferência'].map((mOpt) => `<option value="${mOpt}" ${((existingTx && existingTx.paymentMethod) || mat.paymentMethod || 'Pix') === mOpt ? 'selected' : ''}>${mOpt}</option>`).join('')}
              </select>
            </div>
          </div>
        </div>
      </div>
      <label class="checkbox-row">
        <input id="chkEdAvFin" type="checkbox" ${existingTx ? 'checked' : ''} />
        <span>Lançado no Financeiro</span>
      </label>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelEdAv" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveEdAv" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelEdAv').onclick = closeModal;
    document.getElementById('btnSaveEdAv').onclick = async () => {
      const name = document.getElementById('edAvName').value.trim();
      const category = document.getElementById('edAvCat').value;
      const buyDate = document.getElementById('edAvDate').value || todayISO();
      const paymentMethod = document.getElementById('edAvMethod').value;
      const wantFin = document.getElementById('chkEdAvFin').checked;
      if (!name) return showToast('Informe o nome do material.');

      let totalCost = 0;
      if (isWeight) {
        const pw = Number(document.getElementById('edAvPackW').value);
        const pp = Number(document.getElementById('edAvPackP').value);
        const ug = Number(document.getElementById('edAvUsedG').value);
        if (!pw || !ug || isNaN(pp) || pp < 0) return showToast('Preencha peso, preço e gramas usadas.');
        totalCost = (pp / pw) * ug;
        mat.totalWeightGrams = pw;
        mat.unitPrice = pp;
        mat.usedWeightGrams = ug;
        mat.qty = ug;
      } else {
        const q = Number(document.getElementById('edAvQty').value);
        const up = Number(document.getElementById('edAvUnitP').value);
        if (!q || isNaN(up) || up < 0) return showToast('Preencha quantidade e valor unitário.');
        totalCost = q * up;
        mat.qty = q;
        mat.unitPrice = up;
      }

      mat.name = name;
      mat.category = category;
      mat.totalCost = totalCost;
      mat.quoteCost = totalCost;
      mat.buyDate = buyDate;
      mat.paymentMethod = paymentMethod;

      const iQty = getItemQuantity(pieceItem);
      const curTx = mat.financeTxId ? state.transactions.find((t) => t.id === mat.financeTxId) : null;
      if (wantFin && totalCost > 0) {
        if (curTx) {
          curTx.amount = Number((totalCost * iQty).toFixed(2));
          curTx.date = buyDate;
          curTx.category = category;
          curTx.paymentMethod = paymentMethod;
          curTx.description = `Material avulso${iQty > 1 ? ` (×${iQty})` : ''}: ${name} (${order.name})`;
          await saveTransaction(curTx, false);
        } else {
          const txId = uid();
          await saveTransaction({
            id: txId,
            type: 'compra_estoque',
            date: buyDate,
            amount: Number((totalCost * iQty).toFixed(2)),
            description: `Material avulso${iQty > 1 ? ` (×${iQty})` : ''}: ${name} (${order.name})`,
            category,
            paymentMethod,
            projectId: order.id,
            itemId: pieceItem.id,
            materialId: mat.id,
            createdAt: Date.now()
          }, false);
          mat.financeTxId = txId;
        }
      } else if (!wantFin && curTx) {
        await dbDelete('transactions', curTx.id);
        state.transactions = state.transactions.filter((t) => t.id !== curTx.id);
        mat.financeTxId = '';
      }

      await saveProject(order);
      closeModal();
      renderMaterialsTab();
      renderPricingTab();
      showToast('Material avulso atualizado!');
    };
  }

  function openEditTransactionModal(tx) {
    const isCreditUse = tx.type === 'credito_usado';
    const isLinkedStock = Boolean(tx.stockItemId && tx.lotId);
    const baseExpenseCats = ['Venda / Encomenda', 'Adiantamento Cliente', 'Abatimento Crédito', 'Frete / Entrega', 'Taxas / Cartão', 'Marketing / Anúncios', 'Venda Avulsa'];
    const mergedCats = [...new Set([...baseExpenseCats, ...getProductCategories(), tx.category || 'Outros', 'Outros'])];

    openModal(`
      <h3 style="margin:0 0 12px;">Editar Lançamento Financeiro</h3>
      <div class="form-grid">
        ${!isCreditUse && !isLinkedStock ? `
          <div class="form-group">
            <label for="edTxType">Tipo</label>
            <select id="edTxType">
              <option value="venda" ${tx.type === 'venda' ? 'selected' : ''}>Venda (Entrada)</option>
              <option value="compra_estoque" ${tx.type === 'compra_estoque' ? 'selected' : ''}>Compra Material</option>
              <option value="despesa" ${tx.type === 'despesa' ? 'selected' : ''}>Despesa (Saída)</option>
            </select>
          </div>
        ` : ''}
        <div class="form-group ${isCreditUse || isLinkedStock ? 'full' : ''}">
          <label for="edTxAmount">Valor (R$) *</label>
          <input id="edTxAmount" type="number" step="0.01" min="0.01" value="${Number(tx.amount || 0).toFixed(2)}" />
        </div>
        <div class="form-group full">
          <label for="edTxDesc">Descrição *</label>
          <input id="edTxDesc" type="text" value="${escapeHtml(tx.description || '')}" />
        </div>
        <div class="form-group">
          <label for="edTxCat">Categoria</label>
          <select id="edTxCat">
            ${mergedCats.map((c) => `<option value="${escapeHtml(c)}" ${tx.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="edTxDate">Data</label>
          <input id="edTxDate" type="date" value="${escapeHtml(tx.date || todayISO())}" />
        </div>
        <div class="form-group full">
          <label for="edTxMethod">Forma de pagamento</label>
          <select id="edTxMethod">
            ${['Pix', 'Cartão', 'Dinheiro', 'Transferência', 'Crédito Cliente'].map((mOpt) => `<option value="${mOpt}" ${(tx.paymentMethod || 'Pix') === mOpt ? 'selected' : ''}>${mOpt}</option>`).join('')}
          </select>
        </div>
      </div>
      ${isCreditUse ? '<p class="item-sub" style="margin:0 0 10px;">ℹ️ Alterar o valor ajusta automaticamente o saldo de crédito da cliente.</p>' : ''}
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelEdTx" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveEdTx" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelEdTx').onclick = closeModal;
    document.getElementById('btnSaveEdTx').onclick = async () => {
      const newAmount = Number(document.getElementById('edTxAmount').value);
      const description = document.getElementById('edTxDesc').value.trim();
      const category = document.getElementById('edTxCat').value;
      const date = document.getElementById('edTxDate').value || todayISO();
      const paymentMethod = document.getElementById('edTxMethod').value;
      const typeEl = document.getElementById('edTxType');
      const newType = typeEl ? typeEl.value : tx.type;

      if (!newAmount || newAmount <= 0 || !description) {
        return showToast('Preencha valor e descrição.');
      }

      if (isCreditUse && tx.clientId) {
        const cli = getClientById(tx.clientId);
        if (cli) {
          const delta = Number((newAmount - (Number(tx.amount) || 0)).toFixed(2));
          const avail = Number(cli.creditBalance) || 0;
          if (delta > avail + 0.01) {
            return showToast(`Crédito disponível da cliente insuficiente (máx. adicional: ${formatBRL(avail)}).`);
          }
          cli.creditBalance = Math.max(0, Number((avail - delta).toFixed(2)));
          await saveClient(cli, false);
        }
      }

      tx.type = newType;
      tx.amount = Number(newAmount.toFixed(2));
      tx.description = description;
      tx.category = category;
      tx.date = date;
      tx.paymentMethod = paymentMethod;
      if (category === 'Adiantamento Cliente' && !tx.projectId && newType === 'venda') {
        tx.isAdvance = true;
      }
      await saveTransaction(tx);

      if (tx.projectId) {
        const proj = state.projects.find((p) => p.id === tx.projectId);
        if (proj) {
          proj.depositPaid = getProjectPaidTotal(proj);
          await saveProject(proj, false);
        }
      }

      closeModal();
      renderFinanceView();
      showToast('Lançamento atualizado!');
    };
  }

  async function updateItemQuantity(order, pieceItem, rawQty) {
    if (!order || !pieceItem) return;
    const newQty = Math.max(1, Math.floor(Number(rawQty) || 1));
    const oldQty = getItemQuantity(pieceItem);
    if (newQty === oldQty) return;

    pieceItem.quantity = newQty;
    if (!pieceItem.timeMode) pieceItem.timeMode = 'unit';

    let restoredExcessCount = 0;
    let pendingExtraCount = 0;

    for (const mat of (pieceItem.materials || [])) {
      if (!mat.stockItemId) continue;
      const newTotalNeed = getMaterialTotalQty(mat, pieceItem);
      const curDeducted = getMaterialDeductedQty(mat, pieceItem);

      if (curDeducted > newTotalNeed + 0.0001) {
        const stockItem = state.inventory.find((i) => i.id === mat.stockItemId);
        await restoreStockFromMaterial(mat, {
          projectId: order.id,
          projectName: order.name,
          itemId: pieceItem.id,
          itemName: pieceItem.name,
          note: `Redução de quantidade (×${oldQty} → ×${newQty})`
        });
        mat.allocations = [];
        mat.deductedQty = 0;
        mat.deductedFromStock = false;

        if (stockItem && order.status !== 'Em orçamento') {
          const sim = simulateFifoConsumption(stockItem, newTotalNeed);
          if (sim.allocations.length > 0) {
            await applyStockDeduction(stockItem, sim.allocations, {
              type: 'piece_deduct',
              projectId: order.id,
              projectName: order.name,
              itemId: pieceItem.id,
              itemName: pieceItem.name,
              materialId: mat.id,
              note: `Reajuste de quantidade (×${newQty})`
            });
            const dedQ = sim.allocations.reduce((s, a) => s + (Number(a.qty) || 0), 0);
            const shQ = Math.max(0, Number((newTotalNeed - dedQ).toFixed(4)));
            mat.allocations = sim.allocations;
            mat.deductedQty = Number(dedQ.toFixed(4));
            mat.shortfallQty = shQ;
            mat.deductedFromStock = shQ <= 0.0001;
          }
        } else {
          mat.shortfallQty = newTotalNeed;
        }
        restoredExcessCount++;
      } else if (curDeducted > 0.0001 && newTotalNeed > curDeducted + 0.0001) {
        mat.shortfallQty = Math.max(0, Number((newTotalNeed - curDeducted).toFixed(4)));
        mat.deductedFromStock = false;
        pendingExtraCount++;
      } else {
        mat.shortfallQty = newTotalNeed;
      }
    }

    await saveProject(order);
    renderOrderItemsBar(order);
    updateItemContextBanners(order, getCurrentItem(order));
    renderPricingTab();
    renderMaterialsTab();

    if (restoredExcessCount > 0) {
      showToast(`Quantidade (${pieceItem.name}): ×${newQty} — excesso devolvido ao estoque!`);
    } else if (pendingExtraCount > 0) {
      showToast(`Quantidade (${pieceItem.name}): ×${newQty} — complete a baixa do restante na aba Materiais.`);
    }
  }

  // =========================================================================
  // 17B. CATÁLOGO DE MODELOS PRONTOS (PREÇO FIXO OU FÓRMULA) + ADICIONAR PEÇAS
  // =========================================================================
  function evaluateModelPricing(model) {
    let realMaterialsCost = 0;
    let quoteMaterialsCost = 0;
    let updatedCount = 0;

    const resolvedMaterials = (model.materials || []).map((m) => {
      const unitQty = m.mode === 'weight' ? (Number(m.usedWeightGrams ?? m.qty) || 0) : (Number(m.qty) || 0);
      if (m.stockItemId) {
        const stk = state.inventory.find((i) => i.id === m.stockItemId);
        if (stk) {
          const stats = getStockStats(stk);
          const freshReal = unitQty * stats.latestUnitPrice;
          const freshQuote = unitQty * stats.latestRegularUnitPrice;
          if (Math.abs(freshQuote - (Number(m.quoteCost ?? m.totalCost) || 0)) > 0.04) {
            updatedCount++;
          }
          realMaterialsCost += freshReal;
          quoteMaterialsCost += freshQuote;
          return {
            ...m,
            name: stk.colorLot ? `${stk.name} (${stk.colorLot})` : stk.name,
            category: stk.category,
            unitPrice: stats.latestUnitPrice,
            regularUnitPrice: stats.latestRegularUnitPrice,
            totalCost: freshReal,
            quoteCost: freshQuote
          };
        }
      }
      const rc = Number(m.totalCost) || 0;
      const qc = Number(m.quoteCost ?? m.totalCost) || 0;
      realMaterialsCost += rc;
      quoteMaterialsCost += qc;
      return { ...m };
    });

    const durationMs = Math.max(0, Number(model.avgDurationMs) || 0);
    const hours = durationMs / 3600000;
    const hourlyRate = Number(model.hourlyRate ?? state.settings.hourlyRate) || 0;
    const laborCost = hours * hourlyRate;
    const subtotal = quoteMaterialsCost + laborCost;
    const overheadPct = Number(model.overheadPercent ?? state.settings.overheadPercent) || 0;
    const overheadCost = subtotal * (overheadPct / 100);
    const totalCost = subtotal + overheadCost;
    const profitPct = Number(model.profitMargin ?? state.settings.profitMargin) || 0;
    const profitValue = totalCost * (profitPct / 100);
    const priceBeforeFee = totalCost + profitValue;
    const salesFeePct = Math.min(90, Math.max(0, Number(model.salesFeePercent ?? state.settings.salesFeePercent) || 0));
    const formulaUnitPrice = salesFeePct > 0 ? priceBeforeFee / (1 - salesFeePct / 100) : priceBeforeFee;

    const fixedUnitPrice = Math.max(0, Number(model.fixedUnitPrice) || 0);
    const hasFixedPrice = fixedUnitPrice > 0.0001;
    const suggestedUnitPrice = hasFixedPrice ? fixedUnitPrice : formulaUnitPrice;

    const salesFeeAmount = suggestedUnitPrice * (salesFeePct / 100);
    const realContribution = suggestedUnitPrice - salesFeeAmount - realMaterialsCost;
    const realMarginPct = suggestedUnitPrice > 0.001 ? (realContribution / suggestedUnitPrice) * 100 : 0;
    const realHourlyGain = hours > 0.001 ? realContribution / hours : null;
    const realNetProfit = suggestedUnitPrice - salesFeeAmount - realMaterialsCost - laborCost - overheadCost;

    return {
      resolvedMaterials,
      realMaterialsCost,
      quoteMaterialsCost,
      laborCost,
      formulaUnitPrice,
      fixedUnitPrice,
      hasFixedPrice,
      suggestedUnitPrice,
      salesFeePct,
      salesFeeAmount,
      realContribution,
      realMarginPct,
      realHourlyGain,
      realNetProfit,
      durationMs,
      hours,
      updatedCount
    };
  }

  function buildOrderItemFromModel(model, qty = 1, customName = '') {
    const freshEv = evaluateModelPricing(model);
    const cleanQty = Math.max(1, Math.floor(Number(qty) || 1));
    const itemMaterials = freshEv.resolvedMaterials.map((m) => ({
      ...m,
      id: uid(),
      deductedFromStock: false,
      deductedQty: 0,
      shortfallQty: Number(((m.mode === 'weight' ? (Number(m.usedWeightGrams ?? m.qty) || 0) : (Number(m.qty) || 0)) * cleanQty).toFixed(4)),
      allocations: [],
      financeTxId: ''
    }));

    const initialSessions = freshEv.durationMs > 0
      ? [{
          id: uid(),
          startTime: Date.now(),
          endTime: Date.now(),
          durationMs: freshEv.durationMs,
          note: 'Tempo base do modelo (1 un)'
        }]
      : [];

    return createEmptyOrderItem({
      name: (customName || model.name || 'Peça').trim(),
      modelId: model.id,
      quantity: cleanQty,
      timeMode: 'unit',
      fixedUnitPrice: freshEv.hasFixedPrice ? freshEv.fixedUnitPrice : 0,
      needleMm: model.needleMm || '',
      difficulty: model.difficulty || 'Intermediário',
      yarnType: model.yarnType || '',
      colorLot: model.colorLot || '',
      gauge: model.gauge || '',
      dimensions: model.dimensions || '',
      finalWeightGrams: model.finalWeightGrams || '',
      recipeUrl: model.recipeUrl || '',
      recipeText: model.recipeText || '',
      careInstructions: model.careInstructions || state.settings.careDefault || '',
      materials: itemMaterials,
      sessions: initialSessions,
      images: (model.images || []).map((img) => ({ ...img, id: uid() }))
    });
  }

  function openSaveModelModal(order, pieceItem) {
    if (!order || !pieceItem) return;
    const iQty = getItemQuantity(pieceItem);
    const rawMs = getItemTotalMs(pieceItem);
    const unitMs = (iQty > 1 && pieceItem.timeMode === 'total') ? Math.round(rawMs / iQty) : rawMs;
    const totalMin = Math.round(unitMs / 60000);
    const initH = Math.floor(totalMin / 60);
    const initM = totalMin % 60;
    const linkedModel = pieceItem.modelId ? state.models.find((m) => m.id === pieceItem.modelId) : null;
    const defaultFixed = Number(pieceItem.fixedUnitPrice) > 0
      ? Number(pieceItem.fixedUnitPrice).toFixed(2)
      : (linkedModel && Number(linkedModel.fixedUnitPrice) > 0 ? Number(linkedModel.fixedUnitPrice).toFixed(2) : '');

    openModal(`
      <h3 style="margin:0 0 6px;">⭐ Salvar Peça no Catálogo</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Salva materiais (de 1 unidade), preço fixo opcional, receita, foto e tempo médio de <strong>${escapeHtml(pieceItem.name)}</strong> para puxar em qualquer pedido futuro.
      </p>
      <div class="form-grid">
        <div class="form-group full">
          <label for="modName">Nome no Catálogo *</label>
          <input id="modName" type="text" value="${escapeHtml(linkedModel ? linkedModel.name : pieceItem.name)}" placeholder="Ex: Chaveiro Estrela c/ Chocolate" autofocus />
        </div>
        <div class="form-group full">
          <label for="modFixedPrice">Preço fixo de venda (R$ / un — opcional)</label>
          <input id="modFixedPrice" type="number" step="0.5" min="0" value="${defaultFixed}" placeholder="Deixe vazio para usar cálculo automático" />
        </div>
        <div class="form-group">
          <label for="modHours">Tempo médio de 1 un (Horas)</label>
          <input id="modHours" type="number" min="0" value="${initH}" />
        </div>
        <div class="form-group">
          <label for="modMinutes">Minutos</label>
          <input id="modMinutes" type="number" min="0" max="59" value="${initM}" />
        </div>
        <div class="form-group full">
          <label for="modNotes">Observação / Sazonalidade (opcional)</label>
          <input id="modNotes" type="text" value="${escapeHtml(linkedModel ? (linkedModel.notes || '') : '')}" placeholder="Ex: Dia dos Namorados, Natal, Lembrancinha..." />
        </div>
      </div>
      ${linkedModel ? `
        <label class="checkbox-row">
          <input id="chkUpdateExistingModel" type="checkbox" checked />
          <span>Atualizar modelo existente "${escapeHtml(linkedModel.name)}" (desmarque para criar uma cópia)</span>
        </label>
      ` : ''}
      <div class="item-sub" style="background:var(--surface-soft); border-radius:10px; padding:9px 10px; margin-bottom:12px;">
        📦 Inclui <strong>${(pieceItem.materials || []).length} ${(pieceItem.materials || []).length === 1 ? 'material' : 'materiais'}</strong> por unidade · Ao puxar no futuro, os custos do estoque sempre vêm atualizados!
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelSaveMod" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmSaveMod" class="btn btn-sage" style="flex:1;">Salvar no Catálogo</button>
      </div>
    `);

    document.getElementById('btnCancelSaveMod').onclick = closeModal;
    document.getElementById('btnConfirmSaveMod').onclick = async () => {
      const name = document.getElementById('modName').value.trim();
      if (!name) return showToast('Informe o nome do modelo.');
      const h = Math.max(0, Number(document.getElementById('modHours').value) || 0);
      const m = Math.max(0, Number(document.getElementById('modMinutes').value) || 0);
      const avgDurationMs = (h * 60 + m) * 60 * 1000;
      const fixedVal = Math.max(0, Number(document.getElementById('modFixedPrice').value) || 0);
      const notes = document.getElementById('modNotes').value.trim();
      const updateExisting = Boolean(linkedModel && document.getElementById('chkUpdateExistingModel') && document.getElementById('chkUpdateExistingModel').checked);

      const cleanMaterials = (pieceItem.materials || []).map((mat) => ({
        id: uid(),
        name: mat.name,
        category: mat.category,
        mode: mat.mode,
        qty: mat.qty,
        usedWeightGrams: mat.usedWeightGrams,
        totalWeightGrams: mat.totalWeightGrams,
        unitPrice: mat.unitPrice,
        regularUnitPrice: mat.regularUnitPrice,
        totalCost: mat.totalCost,
        quoteCost: mat.quoteCost ?? mat.totalCost,
        stockItemId: mat.stockItemId || ''
      }));

      const modelObj = {
        id: updateExisting ? linkedModel.id : uid(),
        name,
        notes,
        avgDurationMs,
        fixedUnitPrice: fixedVal > 0 ? Number(fixedVal.toFixed(2)) : 0,
        needleMm: pieceItem.needleMm || '',
        difficulty: pieceItem.difficulty || 'Intermediário',
        yarnType: pieceItem.yarnType || '',
        colorLot: pieceItem.colorLot || '',
        gauge: pieceItem.gauge || '',
        dimensions: pieceItem.dimensions || '',
        finalWeightGrams: pieceItem.finalWeightGrams || '',
        hourlyRate: order.hourlyRate ?? state.settings.hourlyRate,
        overheadPercent: order.overheadPercent ?? state.settings.overheadPercent,
        profitMargin: order.profitMargin ?? state.settings.profitMargin,
        salesFeePercent: order.salesFeePercent ?? state.settings.salesFeePercent ?? 0,
        recipeUrl: pieceItem.recipeUrl || '',
        recipeText: pieceItem.recipeText || '',
        careInstructions: pieceItem.careInstructions || order.careInstructions || state.settings.careDefault,
        materials: cleanMaterials,
        images: (pieceItem.images || []).slice(0, 3).map((img) => ({ ...img, id: uid() })),
        createdAt: updateExisting ? (linkedModel.createdAt || Date.now()) : Date.now(),
        updatedAt: Date.now()
      };

      await saveModel(modelObj);
      pieceItem.modelId = modelObj.id;
      await saveProject(order, false);
      closeModal();
      showToast(updateExisting ? `Modelo "${name}" atualizado no Catálogo!` : `Modelo "${name}" salvo no Catálogo!`);
    };
  }

  function openModelEditorModal(editModel = null) {
    const isEdit = Boolean(editModel);
    const working = isEdit
      ? JSON.parse(JSON.stringify(editModel))
      : {
          id: uid(),
          name: '',
          notes: '',
          avgDurationMs: 0,
          fixedUnitPrice: 0,
          needleMm: '',
          difficulty: 'Intermediário',
          yarnType: '',
          colorLot: '',
          gauge: '',
          dimensions: '',
          finalWeightGrams: '',
          hourlyRate: state.settings.hourlyRate,
          overheadPercent: state.settings.overheadPercent,
          profitMargin: state.settings.profitMargin,
          salesFeePercent: state.settings.salesFeePercent ?? 0,
          recipeUrl: '',
          recipeText: '',
          careInstructions: state.settings.careDefault || '',
          materials: [],
          images: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };

    const totalMin = Math.round((Number(working.avgDurationMs) || 0) / 60000);
    const initH = Math.floor(totalMin / 60);
    const initM = totalMin % 60;
    const initFixed = Number(working.fixedUnitPrice) > 0 ? Number(working.fixedUnitPrice).toFixed(2) : '';
    const cats = getProductCategories();

    openModal(`
      <h3 style="margin:0 0 10px;">${isEdit ? '✏️ Editar Modelo no Catálogo' : '⭐ Novo Modelo no Catálogo'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="catEdName">Nome do Modelo *</label>
          <input id="catEdName" type="text" value="${escapeHtml(working.name)}" placeholder="Ex: Chaveiro Estrela c/ Chocolate" autofocus />
        </div>
        <div class="form-group full">
          <label for="catEdFixedPrice">Preço fixo de venda (R$ / un — opcional)</label>
          <input id="catEdFixedPrice" type="number" step="0.5" min="0" value="${initFixed}" placeholder="Deixe vazio para usar cálculo automático" />
        </div>
        <div class="form-group">
          <label for="catEdH">Tempo médio / 1 un (h)</label>
          <input id="catEdH" type="number" min="0" value="${initH}" />
        </div>
        <div class="form-group">
          <label for="catEdM">Minutos</label>
          <input id="catEdM" type="number" min="0" max="59" value="${initM}" />
        </div>
        <div class="form-group">
          <label for="catEdNeedle">Agulha (mm)</label>
          <input id="catEdNeedle" type="text" value="${escapeHtml(working.needleMm || '')}" placeholder="Ex: 5.5 mm" />
        </div>
        <div class="form-group">
          <label for="catEdDim">Dimensões</label>
          <input id="catEdDim" type="text" value="${escapeHtml(working.dimensions || '')}" placeholder="Ex: 8 × 8 cm" />
        </div>
        <div class="form-group full">
          <label for="catEdNotes">Observação / Sazonalidade</label>
          <input id="catEdNotes" type="text" value="${escapeHtml(working.notes || '')}" placeholder="Ex: Dia dos Namorados, Natal..." />
        </div>
        <div class="form-group full">
          <label>Foto de capa do modelo (aparece no Catálogo e no PDF Clientes)</label>
          <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
            <div id="catEdPhotoPreview" class="project-thumb" style="width:58px;height:58px;font-size:1.3rem;">
              ${working.images && working.images.length > 0 ? `<img src="${working.images[0].dataUrl}" alt="${escapeHtml(working.name)}" />` : '📷'}
            </div>
            <label for="catEdPhotoFile" class="btn btn-secondary btn-sm" style="margin:0;">Escolher foto</label>
            <input id="catEdPhotoFile" type="file" accept="image/*" class="hidden" />
            <button id="btnRemoveCatEdPhoto" type="button" class="btn btn-danger btn-xs ${working.images && working.images.length > 0 ? '' : 'hidden'}">Remover</button>
          </div>
        </div>
        <div class="form-group full">
          <label for="catEdRecipe">Receita / Passo a passo (opcional)</label>
          <textarea id="catEdRecipe" style="min-height:68px;">${escapeHtml(working.recipeText || '')}</textarea>
        </div>
      </div>

      <div id="catEdProfitInsight" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:12px; padding:10px 12px; margin-bottom:10px; font-size:0.82rem;"></div>

      <div style="border-top:1px solid var(--border); padding-top:10px; margin-top:4px;">
        <div class="card-title" style="margin-bottom:8px;">
          <span>Materiais (para 1 unidade)</span>
          <strong id="catEdPricePreview" style="color:var(--sage);">R$ 0,00/un</strong>
        </div>

        <div id="catEdMatsList" style="margin-bottom:10px;"></div>

        <div style="background:var(--surface-soft); border-radius:12px; padding:10px;">
          <div class="item-sub" style="margin-bottom:6px;"><strong>+ Adicionar material ao modelo:</strong></div>
          <div class="form-grid">
            <div class="form-group full" style="margin-bottom:6px;">
              <select id="catEdAddStockSel">
                <option value="">— Escolher produto do Estoque —</option>
                ${state.inventory.map((it) => `<option value="${escapeHtml(it.id)}">${escapeHtml(it.name)}${it.colorLot ? ` (${escapeHtml(it.colorLot)})` : ''} [${it.unitType}]</option>`).join('')}
              </select>
            </div>
            <div class="form-group" style="margin-bottom:6px;">
              <input id="catEdAddStockQty" type="number" step="0.1" min="0.1" placeholder="Qtd (g ou un)" />
            </div>
            <div class="form-group" style="margin-bottom:6px;">
              <button id="btnCatEdAddStock" type="button" class="btn btn-sage btn-sm btn-block">+ Do Estoque</button>
            </div>
          </div>

          <div class="item-sub" style="margin:6px 0;">Ou item avulso (ex: chocolate, cartão, embalagem):</div>
          <div class="form-grid">
            <div class="form-group full" style="margin-bottom:6px;">
              <input id="catEdAvName" type="text" placeholder="Nome (ex: Chocolate, Saquinho)" />
            </div>
            <div class="form-group" style="margin-bottom:6px;">
              <input id="catEdAvQty" type="number" step="0.1" min="0.1" value="1" placeholder="Qtd" />
            </div>
            <div class="form-group" style="margin-bottom:6px;">
              <input id="catEdAvPrice" type="number" step="0.01" min="0" placeholder="Valor unit. (R$)" />
            </div>
            <div class="form-group" style="margin-bottom:0;">
              <select id="catEdAvCat">
                ${cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group" style="margin-bottom:0;">
              <button id="btnCatEdAddAv" type="button" class="btn btn-secondary btn-sm btn-block">+ Avulso</button>
            </div>
          </div>
        </div>
      </div>

      <div style="display:flex; gap:8px; margin-top:14px;">
        <button id="btnCancelCatEd" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveCatEd" class="btn btn-primary" style="flex:1;">Salvar Modelo</button>
      </div>
    `);

    const refreshCatMats = () => {
      const h = Math.max(0, Number(document.getElementById('catEdH').value) || 0);
      const m = Math.max(0, Number(document.getElementById('catEdM').value) || 0);
      const fx = Math.max(0, Number(document.getElementById('catEdFixedPrice').value) || 0);
      working.avgDurationMs = (h * 60 + m) * 60 * 1000;
      working.fixedUnitPrice = fx > 0 ? Number(fx.toFixed(2)) : 0;

      const ev = evaluateModelPricing(working);
      document.getElementById('catEdPricePreview').textContent = ev.hasFixedPrice
        ? `📌 Fixo: ${formatBRL(ev.fixedUnitPrice)}/un`
        : `🧮 Fórmula: ${formatBRL(ev.formulaUnitPrice)}/un`;

      const insightEl = document.getElementById('catEdProfitInsight');
      const profitColor = ev.realContribution >= 0 ? 'var(--sage-dark)' : 'var(--danger)';
      const hourlyLine = ev.realHourlyGain !== null
        ? ` · Ganho/hora: <strong>${formatBRL(ev.realHourlyGain)}/h</strong>`
        : '';
      const warnLow = ev.hasFixedPrice && ev.realContribution < 0
        ? '<div style="color:var(--danger);font-weight:700;margin-top:4px;">⚠️ Atenção: o preço fixo está abaixo do custo real de materiais!</div>'
        : '';

      insightEl.innerHTML = `
        <div><strong>${ev.hasFixedPrice ? '📌 Preço Fixo' : '🧮 Cálculo Automático'}:</strong> ${formatBRL(ev.suggestedUnitPrice)}/un ${ev.hasFixedPrice ? `<span style="color:var(--text-muted);">(fórmula: ${formatBRL(ev.formulaUnitPrice)}/un)</span>` : ''}</div>
        <div style="margin-top:3px;">Custo real mat.: <strong>${formatBRL(ev.realMaterialsCost)}</strong> · Lucro real: <strong style="color:${profitColor};">${formatBRL(ev.realContribution)}</strong> (${ev.realMarginPct.toFixed(0)}%)${hourlyLine}</div>
        ${warnLow}
      `;

      const el = document.getElementById('catEdMatsList');
      if (working.materials.length === 0) {
        el.innerHTML = '<div class="item-sub">Nenhum material cadastrado neste modelo ainda.</div>';
        return;
      }
      el.innerHTML = ev.resolvedMaterials.map((mat) => {
        const qVal = mat.mode === 'weight' ? (mat.usedWeightGrams ?? mat.qty) : mat.qty;
        const uStr = mat.mode === 'weight' ? `${qVal}g` : `${qVal} un`;
        return `
          <div class="item-row" style="padding:6px 0;">
            <div class="item-info">
              <div class="item-title" style="font-size:0.85rem;">${escapeHtml(mat.name)} <span class="status-pill">${escapeHtml(mat.category)}</span></div>
              <div class="item-sub">${uStr}${mat.stockItemId ? ' · Estoque (preço automático)' : ' · Avulso'}</div>
            </div>
            <div class="item-right">
              <strong style="font-size:0.84rem;">${formatBRL(mat.quoteCost ?? mat.totalCost)}</strong>
              <button type="button" class="btn btn-danger btn-xs" data-del-catmat="${escapeHtml(mat.id)}">✕</button>
            </div>
          </div>
        `;
      }).join('');

      el.querySelectorAll('[data-del-catmat]').forEach((btn) => {
        btn.onclick = () => {
          working.materials = working.materials.filter((x) => x.id !== btn.dataset.delCatmat);
          refreshCatMats();
        };
      });
    };

    refreshCatMats();
    document.getElementById('catEdH').oninput = refreshCatMats;
    document.getElementById('catEdM').oninput = refreshCatMats;
    document.getElementById('catEdFixedPrice').oninput = refreshCatMats;

    document.getElementById('btnCatEdAddStock').onclick = () => {
      const stkId = document.getElementById('catEdAddStockSel').value;
      const qty = Number(document.getElementById('catEdAddStockQty').value);
      const stk = state.inventory.find((i) => i.id === stkId);
      if (!stk || !qty || qty <= 0) return showToast('Selecione o produto e informe a quantidade.');
      const st = getStockStats(stk);
      working.materials.push({
        id: uid(),
        name: stk.colorLot ? `${stk.name} (${stk.colorLot})` : stk.name,
        category: stk.category,
        mode: stk.unitType === 'g' ? 'weight' : 'unit',
        qty,
        usedWeightGrams: stk.unitType === 'g' ? qty : undefined,
        unitPrice: st.latestUnitPrice,
        regularUnitPrice: st.latestRegularUnitPrice,
        totalCost: qty * st.latestUnitPrice,
        quoteCost: qty * st.latestRegularUnitPrice,
        stockItemId: stk.id
      });
      document.getElementById('catEdAddStockQty').value = '';
      refreshCatMats();
    };

    document.getElementById('btnCatEdAddAv').onclick = () => {
      const name = document.getElementById('catEdAvName').value.trim();
      const qty = Number(document.getElementById('catEdAvQty').value);
      const price = Number(document.getElementById('catEdAvPrice').value);
      const cat = document.getElementById('catEdAvCat').value;
      if (!name || !qty || qty <= 0 || isNaN(price) || price < 0) {
        return showToast('Preencha nome, quantidade e valor unitário.');
      }
      working.materials.push({
        id: uid(),
        name,
        category: cat,
        mode: 'unit',
        qty,
        unitPrice: price,
        totalCost: qty * price,
        quoteCost: qty * price,
        stockItemId: ''
      });
      document.getElementById('catEdAvName').value = '';
      document.getElementById('catEdAvPrice').value = '';
      refreshCatMats();
    };

    document.getElementById('catEdPhotoFile').onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        showToast('Comprimindo foto...');
        const dataUrl = await compressImage(file, 900, 0.72);
        working.images = Array.isArray(working.images) ? working.images : [];
        if (working.images.length > 0) {
          working.images[0] = { ...working.images[0], dataUrl, label: working.images[0].label || 'Capa' };
        } else {
          working.images.push({ id: uid(), label: 'Capa', dataUrl });
        }
        document.getElementById('catEdPhotoPreview').innerHTML = `<img src="${dataUrl}" alt="Foto do modelo" />`;
        document.getElementById('btnRemoveCatEdPhoto').classList.remove('hidden');
      } catch {
        showToast('Não foi possível carregar a foto.');
      }
    };

    document.getElementById('btnRemoveCatEdPhoto').onclick = () => {
      working.images = [];
      document.getElementById('catEdPhotoPreview').innerHTML = '📷';
      document.getElementById('btnRemoveCatEdPhoto').classList.add('hidden');
    };

    document.getElementById('btnCancelCatEd').onclick = closeModal;
    document.getElementById('btnSaveCatEd').onclick = async () => {
      const name = document.getElementById('catEdName').value.trim();
      if (!name) return showToast('Informe o nome do modelo.');
      const h = Math.max(0, Number(document.getElementById('catEdH').value) || 0);
      const m = Math.max(0, Number(document.getElementById('catEdM').value) || 0);
      const fx = Math.max(0, Number(document.getElementById('catEdFixedPrice').value) || 0);
      working.name = name;
      working.avgDurationMs = (h * 60 + m) * 60 * 1000;
      working.fixedUnitPrice = fx > 0 ? Number(fx.toFixed(2)) : 0;
      working.needleMm = document.getElementById('catEdNeedle').value.trim();
      working.dimensions = document.getElementById('catEdDim').value.trim();
      working.notes = document.getElementById('catEdNotes').value.trim();
      working.recipeText = document.getElementById('catEdRecipe').value;

      await saveModel(working);
      closeModal();
      if (state.currentView === 'projects') renderProjectsView();
      showToast(isEdit ? 'Modelo atualizado!' : 'Modelo criado no Catálogo!');
    };
  }

  function openUseModelModal(model, preselectClientId = '') {
    const ev = evaluateModelPricing(model);
    const sortedClients = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    const clientOptions = `<option value="">— Pronta entrega / Sem cliente —</option>` +
      sortedClients.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === preselectClientId ? 'selected' : ''}>${escapeHtml(c.name)}${c.phone ? ` (${escapeHtml(c.phone)})` : ''}</option>`).join('');

    openModal(`
      <h3 style="margin:0 0 6px;">Criar Pedido do Catálogo</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Modelo: <strong>${escapeHtml(model.name)}</strong> · ${ev.hasFixedPrice ? '📌 Preço fixo' : '🧮 Fórmula'}: <strong>${formatBRL(ev.suggestedUnitPrice)}/un</strong> (${formatShortDuration(ev.durationMs)}/un · ${ev.resolvedMaterials.length} mat.)
      </p>
      <div class="form-grid">
        <div class="form-group full">
          <label for="useModName">Título do Pedido *</label>
          <input id="useModName" type="text" value="${escapeHtml(model.name)}" />
        </div>
        <div class="form-group">
          <label for="useModQty">Quantidade (× peças) *</label>
          <input id="useModQty" type="number" min="1" step="1" value="1" autofocus />
        </div>
        <div class="form-group">
          <label for="useModStatus">Status inicial</label>
          <select id="useModStatus">
            <option value="Em orçamento">Em orçamento</option>
            <option value="Aguardando material">Aguardando material</option>
            <option value="Em produção">Em produção</option>
            <option value="Pronta entrega">Pronta entrega</option>
          </select>
        </div>
        <div class="form-group full">
          <label for="useModClientId">Cliente</label>
          <div style="display:flex; gap:8px;">
            <select id="useModClientId" style="flex:1;">${clientOptions}</select>
            <button id="btnNewCliUseMod" type="button" class="btn btn-secondary btn-sm">+ Novo</button>
          </div>
        </div>
        <div class="form-group full">
          <label for="useModDue">Data de entrega (opcional)</label>
          <input id="useModDue" type="date" />
        </div>
      </div>

      <div id="useModPreview" class="item-sub" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:10px; padding:10px; margin-bottom:12px;"></div>

      <div style="display:flex; gap:8px;">
        <button id="btnCancelUseMod" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmUseMod" class="btn btn-sage" style="flex:1;">Criar Pedido</button>
      </div>
    `);

    const updatePreview = () => {
      const q = Math.max(1, Math.floor(Number(document.getElementById('useModQty').value) || 1));
      const tot = ev.suggestedUnitPrice * q;
      const totProfit = ev.realContribution * q;
      document.getElementById('useModPreview').innerHTML =
        `💰 <strong>Total (${q} un): ${formatBRL(tot)}</strong>` +
        (q > 1 ? ` (${formatBRL(ev.suggestedUnitPrice)}/un × ${q})` : '') +
        `<br />📈 Lucro real estimado: <strong>${formatBRL(totProfit)}</strong> (${ev.realMarginPct.toFixed(0)}%) · ⏱ <strong>${formatShortDuration(ev.durationMs * q)}</strong>`;
    };
    updatePreview();
    document.getElementById('useModQty').oninput = updatePreview;
    document.getElementById('btnCancelUseMod').onclick = closeModal;
    document.getElementById('btnNewCliUseMod').onclick = () => {
      openClientModal(null, (created) => openUseModelModal(model, created.id));
    };

    document.getElementById('btnConfirmUseMod').onclick = () => withButtonLock('btnConfirmUseMod', async () => {
      const name = document.getElementById('useModName').value.trim();
      if (!name) return showToast('Informe o título do pedido.');
      const qty = Math.max(1, Math.floor(Number(document.getElementById('useModQty').value) || 1));
      const status = document.getElementById('useModStatus').value;
      const clientId = document.getElementById('useModClientId').value;
      const linked = getClientById(clientId);
      const dueDate = document.getElementById('useModDue').value || '';

      const itemObj = buildOrderItemFromModel(model, qty, model.name);
      const newOrder = {
        id: uid(),
        schemaVersion: 4,
        name,
        status,
        clientId: linked ? linked.id : '',
        clientName: linked ? linked.name : '',
        clientPhone: linked ? (linked.phone || '') : '',
        dueDate,
        hourlyRate: model.hourlyRate ?? state.settings.hourlyRate,
        overheadPercent: model.overheadPercent ?? state.settings.overheadPercent,
        profitMargin: model.profitMargin ?? state.settings.profitMargin,
        salesFeePercent: model.salesFeePercent ?? state.settings.salesFeePercent ?? 0,
        careInstructions: model.careInstructions || state.settings.careDefault,
        depositPaid: 0,
        depositMigrated: true,
        salePriceOverride: 0,
        discountPercent: 0,
        discountMode: '',
        items: [itemObj],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveProject(newOrder);
      closeModal();
      state.currentDetailTab = 'pricing';
      switchView('detail', newOrder.id, itemObj.id);
      showToast(`Pedido criado (${qty}×)!`);

      if (status !== 'Em orçamento' && getPendingStockMaterials(newOrder).length > 0) {
        openDeductPromptModal(newOrder, status);
      }
    });
  }

  function openAddItemToOrderModal(order, defaultTab = 'catalog') {
    if (!order) return;
    let tab = (defaultTab === 'catalog' && state.models.length === 0) ? 'new' : defaultTab;

    const otherOrders = state.projects
      .filter((o) => o.id !== order.id)
      .sort((a, b) => {
        const aScore = (a.status === 'Pronta entrega' ? 2 : 0) + (order.clientId && a.clientId === order.clientId ? 3 : 0);
        const bScore = (b.status === 'Pronta entrega' ? 2 : 0) + (order.clientId && b.clientId === order.clientId ? 3 : 0);
        if (aScore !== bScore) return bScore - aScore;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    openModal(`
      <h3 style="margin:0 0 8px;">+ Adicionar Peça ao Pedido</h3>
      <p class="item-sub" style="margin:0 0 10px;">Pedido: <strong>${escapeHtml(order.name)}</strong></p>

      <div class="subtabs" id="addItemTabs" style="margin-bottom:12px;">
        <button type="button" class="subtab ${tab === 'catalog' ? 'active' : ''}" data-addit="catalog">⭐ Do Catálogo</button>
        <button type="button" class="subtab ${tab === 'new' ? 'active' : ''}" data-addit="new">✨ Nova Peça</button>
        <button type="button" class="subtab ${tab === 'merge' ? 'active' : ''}" data-addit="merge">🔗 Pronta Entrega / Mesclar</button>
      </div>

      <!-- Painel 1: Do Catálogo -->
      <div id="addItPanelCatalog" class="${tab === 'catalog' ? '' : 'hidden'}">
        ${state.models.length === 0 ? `
          <div class="item-sub" style="padding:10px 0;">Nenhum modelo salvo no Catálogo ainda. Use a aba "Nova Peça" ou salve um modelo primeiro.</div>
        ` : `
          <div class="form-grid">
            <div class="form-group full">
              <label for="addItModSel">Escolha o modelo *</label>
              <select id="addItModSel">
                ${[...state.models].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR')).map((m) => {
                  const ev = evaluateModelPricing(m);
                  const tag = ev.hasFixedPrice ? '📌 ' : '';
                  return `<option value="${escapeHtml(m.id)}">${tag}${escapeHtml(m.name)} — ${formatBRL(ev.suggestedUnitPrice)}/un</option>`;
                }).join('')}
              </select>
            </div>
            <div class="form-group">
              <label for="addItModQty">Quantidade (×)</label>
              <input id="addItModQty" type="number" min="1" step="1" value="1" />
            </div>
            <div class="form-group">
              <label for="addItModCustomName">Nome no pedido (opc.)</label>
              <input id="addItModCustomName" type="text" placeholder="Usa nome do modelo" />
            </div>
          </div>
          <button id="btnAddItFromCat" class="btn btn-sage btn-block" style="margin-top:6px;">+ Adicionar do Catálogo</button>
        `}
      </div>

      <!-- Painel 2: Nova Peça Exclusiva -->
      <div id="addItPanelNew" class="${tab === 'new' ? '' : 'hidden'}">
        <div class="form-grid">
          <div class="form-group full">
            <label for="addItNewName">Nome da Peça *</label>
            <input id="addItNewName" type="text" placeholder="Ex: Chaveiro Coração, Porta-Moedas..." />
          </div>
          <div class="form-group">
            <label for="addItNewQty">Quantidade (×)</label>
            <input id="addItNewQty" type="number" min="1" step="1" value="1" />
          </div>
          <div class="form-group">
            <label for="addItNewFixedPrice">Preço fixo/un (R$ — opc.)</label>
            <input id="addItNewFixedPrice" type="number" step="0.5" min="0" placeholder="Vazio = automático" />
          </div>
          <div class="form-group full">
            <label for="addItNewNeedle">Agulha (mm — opcional)</label>
            <input id="addItNewNeedle" type="text" placeholder="Ex: 4.0 mm" />
          </div>
        </div>
        <button id="btnAddItNew" class="btn btn-primary btn-block" style="margin-top:6px;">+ Adicionar Nova Peça</button>
      </div>

      <!-- Painel 3: Puxar Pronta Entrega ou Mesclar Pedido -->
      <div id="addItPanelMerge" class="${tab === 'merge' ? '' : 'hidden'}">
        <p class="item-sub" style="margin:0 0 8px;">
          Transfere todas as peças, materiais baixados, tempo e pagamentos de outro pedido (ou Pronta Entrega) para dentro deste pedido.
        </p>
        <div style="max-height:38vh; overflow-y:auto;">
          ${otherOrders.length === 0 ? '<div class="item-sub">Não há outros pedidos cadastrados para puxar.</div>' : otherOrders.map((o) => {
            const oc = calculatePricing(o);
            const isSameCli = order.clientId && o.clientId === order.clientId;
            return `
              <div class="item-row" style="align-items:center;">
                <div class="item-info">
                  <div class="item-title" style="font-size:0.86rem;">
                    ${escapeHtml(o.name)}
                    <span class="status-pill ${slugStatus(o.status)}">${escapeHtml(o.status)}</span>
                    ${isSameCli ? '<span class="status-pill blue">Mesma cliente</span>' : ''}
                  </div>
                  <div class="item-sub">
                    ${oc.itemCount} ${oc.itemCount === 1 ? 'item' : 'itens'} (${oc.totalUnits} un) · ${formatBRL(oc.finalPrice)}${oc.depositPaid > 0 ? ` · Pago ${formatBRL(oc.depositPaid)}` : ''}${o.clientName ? ` · ${escapeHtml(o.clientName)}` : ''}
                  </div>
                </div>
                <button type="button" class="btn btn-sage btn-xs" data-merge-src="${escapeHtml(o.id)}">Puxar</button>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <button id="btnCloseAddIt" class="btn btn-secondary btn-block" style="margin-top:12px;">Fechar</button>
    `);

    document.getElementById('btnCloseAddIt').onclick = closeModal;
    document.querySelectorAll('[data-addit]').forEach((btn) => {
      btn.onclick = () => {
        tab = btn.dataset.addit;
        document.querySelectorAll('[data-addit]').forEach((b) => b.classList.toggle('active', b.dataset.addit === tab));
        document.getElementById('addItPanelCatalog').classList.toggle('hidden', tab !== 'catalog');
        document.getElementById('addItPanelNew').classList.toggle('hidden', tab !== 'new');
        document.getElementById('addItPanelMerge').classList.toggle('hidden', tab !== 'merge');
      };
    });

    const btnCat = document.getElementById('btnAddItFromCat');
    if (btnCat) {
      btnCat.onclick = async () => {
        const modId = document.getElementById('addItModSel').value;
        const mod = state.models.find((m) => m.id === modId);
        if (!mod) return;
        const qty = Math.max(1, Math.floor(Number(document.getElementById('addItModQty').value) || 1));
        const customName = document.getElementById('addItModCustomName').value.trim();
        const newItem = buildOrderItemFromModel(mod, qty, customName);
        order.items.push(newItem);
        await saveProject(order);
        state.currentItemId = newItem.id;
        closeModal();
        renderDetail();
        showToast(`"${newItem.name}" adicionado ao pedido!`);

        if (order.status !== 'Em orçamento' && getPendingStockMaterials(order).some((x) => x.item.id === newItem.id)) {
          openDeductPromptModal(order, order.status);
        }
      };
    }

    document.getElementById('btnAddItNew').onclick = async () => {
      const name = document.getElementById('addItNewName').value.trim();
      if (!name) return showToast('Informe o nome da peça.');
      const qty = Math.max(1, Math.floor(Number(document.getElementById('addItNewQty').value) || 1));
      const fixedVal = Math.max(0, Number(document.getElementById('addItNewFixedPrice').value) || 0);
      const needle = document.getElementById('addItNewNeedle').value.trim();
      const newItem = createEmptyOrderItem({
        name,
        quantity: qty,
        fixedUnitPrice: fixedVal > 0 ? Number(fixedVal.toFixed(2)) : 0,
        needleMm: needle
      });
      order.items.push(newItem);
      await saveProject(order);
      state.currentItemId = newItem.id;
      closeModal();
      renderDetail();
      showToast(`"${name}" adicionado ao pedido!`);
    };

    document.querySelectorAll('[data-merge-src]').forEach((btn) => {
      btn.onclick = async () => {
        const src = state.projects.find((o) => o.id === btn.dataset.mergeSrc);
        if (!src) return;
        if (!confirm(`Agrupar "${src.name}" dentro do pedido "${order.name}"? As peças, materiais baixados, tempo e pagamentos de "${src.name}" serão transferidos para cá.`)) {
          return;
        }
        await mergeOrderIntoTarget(order, src);
        closeModal();
        renderDetail();
        showToast(`"${src.name}" agrupado neste pedido!`);
      };
    });
  }

  async function mergeOrderIntoTarget(targetOrder, sourceOrder) {
    const srcItems = getOrderItems(sourceOrder);
    for (const it of srcItems) {
      targetOrder.items.push(it);
    }

    // Reatribui transações financeiras da origem para o pedido destino
    for (const tx of state.transactions) {
      if (tx.projectId === sourceOrder.id) {
        tx.projectId = targetOrder.id;
        if (targetOrder.clientId && !tx.clientId) tx.clientId = targetOrder.clientId;
        await dbPut('transactions', tx);
      }
    }

    // Reatribui movimentações de estoque da origem para o pedido destino
    for (const mv of state.stockMovements) {
      if (mv.projectId === sourceOrder.id) {
        mv.projectId = targetOrder.id;
        mv.projectName = targetOrder.name;
        await dbPut('stock_movements', mv);
      }
    }

    // Remove pedido de origem
    await dbDelete('projects', sourceOrder.id);
    state.projects = state.projects.filter((o) => o.id !== sourceOrder.id);

    targetOrder.depositPaid = getProjectPaidTotal(targetOrder);
    await saveProject(targetOrder);
    if (srcItems.length > 0) {
      state.currentItemId = srcItems[0].id;
    }
  }

  async function removeItemFromOrder(order, pieceItem) {
    const items = getOrderItems(order);
    if (items.length <= 1) {
      return showToast('O pedido precisa ter pelo menos 1 peça. Para apagar tudo, use Excluir Pedido.');
    }
    if (!confirm(`Remover a peça "${pieceItem.name}" deste pedido? Materiais baixados desta peça serão devolvidos ao estoque.`)) {
      return;
    }

    for (const mat of (pieceItem.materials || [])) {
      if (mat.stockItemId && getMaterialDeductedQty(mat, pieceItem) > 0.0001) {
        await restoreStockFromMaterial(mat, {
          projectId: order.id,
          projectName: order.name,
          itemId: pieceItem.id,
          itemName: pieceItem.name,
          note: 'Peça removida do pedido'
        });
      }
      if (!mat.stockItemId && mat.financeTxId) {
        await dbDelete('transactions', mat.financeTxId);
        state.transactions = state.transactions.filter((t) => t.id !== mat.financeTxId);
      }
    }

    order.items = items.filter((it) => it.id !== pieceItem.id);
    state.currentItemId = order.items[0].id;
    await saveProject(order);
    renderDetail();
    showToast(`Peça "${pieceItem.name}" removida do pedido.`);
  }

  async function applyReplacementPricesToProject() {
    const order = getCurrentProject();
    if (!order) return;
    const { hikes } = checkProjectPriceHikes(order);
    if (hikes.length === 0) return;

    for (const h of hikes) {
      h.material.quoteCost = h.currentReplacement;
    }
    await saveProject(order);
    renderMaterialsTab();
    renderPricingTab();
    showToast('Orçamento atualizado pelo valor atual do estoque!');
  }

  // =========================================================================
  // 17C. FERRAMENTAS v4.0 (TELA ACESA, CHECKLIST, CALC. FIO, CANAIS, PDF, CSV)
  // =========================================================================
  function updateWakeLockButton() {
    const btn = document.getElementById('btnWakeLock');
    if (!btn) return;
    if (state.wakeLockEnabled) {
      btn.textContent = '☀️ Tela acesa: ON';
      btn.classList.add('wake-active');
    } else {
      btn.textContent = '☀️ Tela acesa: OFF';
      btn.classList.remove('wake-active');
    }
  }

  async function acquireWakeLock(silent = false) {
    if (!('wakeLock' in navigator) || !navigator.wakeLock || !navigator.wakeLock.request) {
      state.wakeLockEnabled = false;
      updateWakeLockButton();
      if (!silent) showToast('Seu navegador não suporta manter a tela acesa automaticamente.');
      return false;
    }
    try {
      if (state.wakeLockSentinel) {
        await state.wakeLockSentinel.release().catch(() => {});
      }
      state.wakeLockSentinel = await navigator.wakeLock.request('screen');
      state.wakeLockSentinel.addEventListener('release', () => {
        state.wakeLockSentinel = null;
      });
      state.wakeLockEnabled = true;
      updateWakeLockButton();
      if (!silent) showToast('☀️ Modo Tela Acesa ativado!');
      return true;
    } catch {
      state.wakeLockEnabled = false;
      updateWakeLockButton();
      if (!silent) showToast('Não foi possível manter a tela acesa agora.');
      return false;
    }
  }

  async function releaseWakeLock(silent = false) {
    state.wakeLockEnabled = false;
    if (state.wakeLockSentinel) {
      try {
        await state.wakeLockSentinel.release();
      } catch {
        // ignore
      }
      state.wakeLockSentinel = null;
    }
    updateWakeLockButton();
    if (!silent) showToast('Modo Tela Acesa desativado.');
  }

  async function toggleWakeLock() {
    if (state.wakeLockEnabled) await releaseWakeLock();
    else await acquireWakeLock();
  }

  // Checklist Interativo de Etapas / Carreiras
  function renderChecklist(item) {
    const list = (item && Array.isArray(item.checklist)) ? item.checklist : [];
    const total = list.length;
    const doneCount = list.filter((x) => x.done).length;
    const progEl = document.getElementById('checklistProgress');
    const barWrap = document.getElementById('checklistBarWrap');
    const barFill = document.getElementById('checklistBarFill');
    const listEl = document.getElementById('checklistItemsList');
    if (!progEl || !listEl) return;

    progEl.textContent = total > 0 ? `${doneCount}/${total} concluídas` : '0 etapas';
    if (barWrap && barFill) {
      barWrap.classList.toggle('hidden', total === 0);
      barFill.style.width = total > 0 ? `${Math.round((doneCount / total) * 100)}%` : '0%';
    }

    if (total === 0) {
      listEl.innerHTML = '<div class="item-sub">Adicione etapas acima ou importe as linhas da receita para ir marcando conforme crocheta.</div>';
      return;
    }

    listEl.innerHTML = list.map((step) => `
      <div class="checklist-row">
        <input type="checkbox" data-chk-step="${escapeHtml(step.id)}" ${step.done ? 'checked' : ''} />
        <div class="checklist-text ${step.done ? 'done' : ''}" data-chk-step-txt="${escapeHtml(step.id)}">${escapeHtml(step.text)}</div>
        <button type="button" class="btn btn-danger btn-xs" data-del-step="${escapeHtml(step.id)}" title="Remover etapa">✕</button>
      </div>
    `).join('');
  }

  async function addChecklistItem() {
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    const inp = document.getElementById('inpChecklistItem');
    if (!order || !item || !inp) return;
    const text = inp.value.trim();
    if (!text) return showToast('Digite a etapa ou carreira.');
    item.checklist = Array.isArray(item.checklist) ? item.checklist : [];
    item.checklist.push({ id: uid(), text, done: false });
    inp.value = '';
    await saveProject(order, false);
    renderChecklist(item);
  }

  async function importRecipeLinesToChecklist() {
    const order = getCurrentProject();
    const item = getCurrentItem(order);
    if (!order || !item) return;
    const raw = (document.getElementById('recipeText').value || '').trim();
    if (!raw) return showToast('Escreva o passo a passo na Receita primeiro.');
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return showToast('Nenhuma linha encontrada na receita.');
    item.checklist = Array.isArray(item.checklist) ? item.checklist : [];
    const existingSet = new Set(item.checklist.map((x) => x.text.toLowerCase()));
    let added = 0;
    for (const ln of lines) {
      if (!existingSet.has(ln.toLowerCase())) {
        item.checklist.push({ id: uid(), text: ln, done: false });
        existingSet.add(ln.toLowerCase());
        added++;
      }
    }
    if (added === 0) return showToast('Todas as linhas da receita já estão no checklist.');
    await saveProject(order, false);
    renderChecklist(item);
    showToast(`${added} ${added === 1 ? 'etapa importada' : 'etapas importadas'} da receita!`);
  }

  // Calculadora Rápida de Estimativa de Fio
  function openYarnCalculatorModal() {
    let calcTab = 'swatch'; // 'swatch' | 'yield'
    const yarnStock = state.inventory.filter((i) => i.unitType === 'g');

    openModal(`
      <h3 style="margin:0 0 8px;">🧶 Calculadora de Estimativa de Fio</h3>
      <div class="subtabs" id="ycTabs" style="margin-bottom:12px;">
        <button type="button" class="subtab active" data-yctab="swatch">📐 Por Amostra (10×10)</button>
        <button type="button" class="subtab" data-yctab="yield">⚖️ Rendimento da Sobra</button>
      </div>

      <div id="ycPanelSwatch">
        <p class="item-sub" style="margin:0 0 10px;">
          Pese sua amostra de crochê na balança e informe as medidas finais para estimar quantos gramas e novelos vai precisar.
        </p>
        <div class="form-grid">
          <div class="form-group">
            <label for="ycSwWeight">Peso da amostra (g)</label>
            <input id="ycSwWeight" type="number" step="0.5" min="1" value="18" />
          </div>
          <div class="form-group">
            <label for="ycSwArea">Área da amostra (cm²)</label>
            <input id="ycSwArea" type="number" step="1" min="1" value="100" title="10×10 cm = 100 cm²" />
          </div>
          <div class="form-group">
            <label for="ycPieceW">Largura da peça (cm)</label>
            <input id="ycPieceW" type="number" step="0.5" min="1" value="28" />
          </div>
          <div class="form-group">
            <label for="ycPieceH">Altura da peça (cm)</label>
            <input id="ycPieceH" type="number" step="0.5" min="1" value="22" />
          </div>
          <div class="form-group">
            <label for="ycFaces">Faces / Lados (ex: 2 p/ bolsa)</label>
            <input id="ycFaces" type="number" step="0.5" min="0.5" value="2" />
          </div>
          <div class="form-group">
            <label for="ycMargin">Margem segurança (%)</label>
            <input id="ycMargin" type="number" step="5" min="0" value="10" />
          </div>
          <div class="form-group full">
            <label for="ycRollW">Peso de 1 novelo/rolo fechado (g)</label>
            <input id="ycRollW" type="number" step="10" min="10" value="500" />
          </div>
        </div>
        <div id="ycSwatchResult" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:12px; padding:11px; font-size:0.86rem; margin-bottom:10px;"></div>
      </div>

      <div id="ycPanelYield" class="hidden">
        <p class="item-sub" style="margin:0 0 10px;">
          Descubra quantas peças iguais (ex: chaveiros) ainda rendem com a sobra de fio que você tem no estoque ou na balança.
        </p>
        <div class="form-grid">
          ${yarnStock.length > 0 ? `
            <div class="form-group full">
              <label for="ycYieldStockSel">Puxar saldo de um fio do Estoque (opcional)</label>
              <select id="ycYieldStockSel">
                <option value="">— Digitar gramas manualmente —</option>
                ${yarnStock.map((it) => {
                  const s = getStockStats(it);
                  return `<option value="${s.totalRemaining}">${escapeHtml(it.name)}${it.colorLot ? ` (${escapeHtml(it.colorLot)})` : ''} — ${formatQty(s.totalRemaining, 'g')}</option>`;
                }).join('')}
              </select>
            </div>
          ` : ''}
          <div class="form-group">
            <label for="ycAvailG">Fio disponível (g)</label>
            <input id="ycAvailG" type="number" step="1" min="1" value="350" />
          </div>
          <div class="form-group">
            <label for="ycPerPieceG">Gasto por 1 peça (g)</label>
            <input id="ycPerPieceG" type="number" step="0.5" min="0.5" value="22" />
          </div>
        </div>
        <div id="ycYieldResult" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:12px; padding:11px; font-size:0.86rem; margin-bottom:10px;"></div>
      </div>

      <button id="btnCloseYc" class="btn btn-secondary btn-block">Fechar</button>
    `);

    const calcSwatch = () => {
      const swW = Number(document.getElementById('ycSwWeight').value) || 0;
      const swA = Number(document.getElementById('ycSwArea').value) || 100;
      const pw = Number(document.getElementById('ycPieceW').value) || 0;
      const ph = Number(document.getElementById('ycPieceH').value) || 0;
      const faces = Number(document.getElementById('ycFaces').value) || 1;
      const marg = Number(document.getElementById('ycMargin').value) || 0;
      const rollW = Number(document.getElementById('ycRollW').value) || 500;
      const resEl = document.getElementById('ycSwatchResult');
      if (swW <= 0 || swA <= 0 || pw <= 0 || ph <= 0) {
        resEl.textContent = 'Preencha os campos acima para calcular.';
        return;
      }
      const totalArea = pw * ph * faces;
      const baseGrams = (totalArea / swA) * swW;
      const withMargin = baseGrams * (1 + marg / 100);
      const rolls = rollW > 0 ? Math.ceil(withMargin / rollW) : 1;
      resEl.innerHTML = `
        🧶 <strong>Estimativa de fio: ${Math.round(withMargin)} g</strong> <span class="item-sub">(base ${Math.round(baseGrams)}g + ${marg}% folga)</span><br />
        📦 <strong>Novelos necessários (${rollW}g): ${rolls} ${rolls === 1 ? 'novelo' : 'novelos'}</strong> (${(withMargin / rollW).toFixed(2).replace('.', ',')} un)
      `;
    };

    const calcYield = () => {
      const avail = Number(document.getElementById('ycAvailG').value) || 0;
      const per = Number(document.getElementById('ycPerPieceG').value) || 0;
      const resEl = document.getElementById('ycYieldResult');
      if (avail <= 0 || per <= 0) {
        resEl.textContent = 'Informe o fio disponível e o gasto por peça.';
        return;
      }
      const count = Math.floor(avail / per);
      const leftover = Math.max(0, avail - count * per);
      resEl.innerHTML = `
        ✨ <strong>Rende ${count} ${count === 1 ? 'peça completa' : 'peças completas'}</strong><br />
        ⚖️ Sobra aproximada: <strong>${leftover.toFixed(1).replace('.', ',')} g</strong>
      `;
    };

    document.querySelectorAll('[data-yctab]').forEach((btn) => {
      btn.onclick = () => {
        calcTab = btn.dataset.yctab;
        document.querySelectorAll('[data-yctab]').forEach((b) => b.classList.toggle('active', b.dataset.yctab === calcTab));
        document.getElementById('ycPanelSwatch').classList.toggle('hidden', calcTab !== 'swatch');
        document.getElementById('ycPanelYield').classList.toggle('hidden', calcTab !== 'yield');
      };
    });

    ['ycSwWeight', 'ycSwArea', 'ycPieceW', 'ycPieceH', 'ycFaces', 'ycMargin', 'ycRollW'].forEach((id) => {
      document.getElementById(id).oninput = calcSwatch;
    });
    ['ycAvailG', 'ycPerPieceG'].forEach((id) => {
      document.getElementById(id).oninput = calcYield;
    });
    const selStk = document.getElementById('ycYieldStockSel');
    if (selStk) {
      selStk.onchange = () => {
        if (selStk.value !== '') {
          document.getElementById('ycAvailG').value = Number(selStk.value).toFixed(1);
          calcYield();
        }
      };
    }

    calcSwatch();
    calcYield();
    document.getElementById('btnCloseYc').onclick = closeModal;
  }

  // Simulador de Preço por Canal de Venda
  function openChannelSimulatorModal({ title, basePrice, realMaterialsCost, hours }) {
    const channels = getSalesChannels();
    let simBase = Math.max(0, Number(basePrice) || 0);

    openModal(`
      <h3 style="margin:0 0 4px;">🧮 Simulador por Canal de Venda</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        <strong>${escapeHtml(title)}</strong> · Custo real mat.: <strong>${formatBRL(realMaterialsCost)}</strong>${hours > 0.001 ? ` · Tempo: <strong>${formatShortDuration(hours * 3600000)}</strong>` : ''}
      </p>

      <div class="form-group">
        <label for="simBasePriceInp">Preço base no Pix / à vista (R$)</label>
        <input id="simBasePriceInp" type="number" step="0.5" min="0" value="${simBase.toFixed(2)}" />
      </div>

      <div class="subtabs" id="simModeTabs" style="margin-bottom:8px;">
        <button type="button" class="subtab active" data-simmode="preserve">Manter meu líquido</button>
        <button type="button" class="subtab" data-simmode="same">Cobrar o mesmo preço</button>
      </div>

      <div id="simTableWrap" style="overflow-x:auto;"></div>
      <p class="item-sub" style="margin:10px 0 12px;">
        💡 Você pode personalizar as taxas (%) de cada canal na aba <strong>Ajustes → Canais de Venda</strong>.
      </p>
      <button id="btnCloseSim" class="btn btn-secondary btn-block">Fechar</button>
    `);

    let mode = 'preserve';
    const renderSimTable = () => {
      const bp = Math.max(0, Number(document.getElementById('simBasePriceInp').value) || 0);
      const rows = channels.map((ch) => {
        const fee = Math.min(80, Math.max(0, Number(ch.feePct) || 0));
        const disc = Math.min(80, Math.max(0, Number(ch.discountPct) || 0));

        let chargePrice;
        if (disc > 0) {
          chargePrice = bp * (1 - disc / 100);
        } else if (mode === 'preserve') {
          chargePrice = fee > 0 ? bp / (1 - fee / 100) : bp;
        } else {
          chargePrice = bp;
        }

        const feeVal = chargePrice * (fee / 100);
        const netReceived = chargePrice - feeVal;
        const realProfit = netReceived - realMaterialsCost;
        const marginPct = chargePrice > 0.001 ? (realProfit / chargePrice) * 100 : 0;
        const rateTxt = disc > 0 ? `−${disc}%` : `${fee}%`;
        const profitColor = realProfit >= 0 ? 'var(--sage)' : 'var(--danger)';

        return `
          <tr>
            <td><strong>${escapeHtml(ch.name)}</strong><div class="item-sub">${rateTxt}</div></td>
            <td class="num"><strong>${formatBRL(chargePrice)}</strong></td>
            <td class="num">${formatBRL(netReceived)}</td>
            <td class="num"><strong style="color:${profitColor};">${formatBRL(realProfit)}</strong><div class="item-sub">${marginPct.toFixed(0)}%</div></td>
          </tr>
        `;
      }).join('');

      document.getElementById('simTableWrap').innerHTML = `
        <table class="sim-table">
          <thead>
            <tr>
              <th>Canal</th>
              <th class="num">Cobrar</th>
              <th class="num">Líquido</th>
              <th class="num">Lucro real</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    };

    document.querySelectorAll('[data-simmode]').forEach((btn) => {
      btn.onclick = () => {
        mode = btn.dataset.simmode;
        document.querySelectorAll('[data-simmode]').forEach((b) => b.classList.toggle('active', b.dataset.simmode === mode));
        renderSimTable();
      };
    });
    document.getElementById('simBasePriceInp').oninput = renderSimTable;
    document.getElementById('btnCloseSim').onclick = closeModal;
    renderSimTable();
  }

  // Impressão / PDF Imprimível 100% Offline via iframe oculto (sem bloqueio de pop-up)
  function printHtmlDocument(htmlDoc) {
    const oldFrame = document.getElementById('ateliePrintFrame');
    if (oldFrame) oldFrame.remove();

    const iframe = document.createElement('iframe');
    iframe.id = 'ateliePrintFrame';
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(htmlDoc);
    doc.close();

    const triggerPrint = () => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch (err) {
        console.error(err);
        showToast('Não foi possível abrir a janela de impressão/PDF.');
      }
    };

    const imgs = Array.from(doc.images || []);
    if (imgs.length === 0) {
      setTimeout(triggerPrint, 180);
      return;
    }

    let printed = false;
    const done = () => {
      if (printed) return;
      printed = true;
      setTimeout(triggerPrint, 80);
    };
    const imgPromises = imgs.map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise((res) => {
        img.onload = res;
        img.onerror = res;
      });
    });
    Promise.all(imgPromises).then(done);
    setTimeout(done, 1500);
  }

  function printOrderPdf(order) {
    if (!order) return;
    const c = calculatePricing(order);
    const linked = getClientById(order.clientId);
    const cliName = (linked && linked.name) || order.clientName || 'Cliente';
    const cliPhone = (linked && linked.phone) || order.clientPhone || '';
    const cliAddr = (linked && linked.address) || '';
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const pixKey = (state.settings.pixKey || '').trim();
    const care = (order.careInstructions || state.settings.careDefault || '').trim();
    const isQuote = order.status === 'Em orçamento';
    const docType = isQuote ? 'ORÇAMENTO DE ENCOMENDA' : (c.balanceDue <= 0.04 ? 'RECIBO DE PEDIDO QUITADO' : 'RESUMO DO PEDIDO');
    const payments = getProjectPayments(order.id);

    const itemRows = c.itemsBreakdown.map(({ item, calc }) => `
      <tr>
        <td>
          <strong>${escapeHtml(item.name)}</strong>
          ${item.yarnType ? `<div style="font-size:11px;color:#666;">Fio: ${escapeHtml(item.yarnType)}${item.colorLot ? ` (${escapeHtml(item.colorLot)})` : ''}</div>` : ''}
          ${item.dimensions ? `<div style="font-size:11px;color:#666;">Dimensões: ${escapeHtml(item.dimensions)}</div>` : ''}
        </td>
        <td class="num">${calc.quantity}</td>
        <td class="num">${formatBRL(calc.unitFinalPrice)}</td>
        <td class="num"><strong>${formatBRL(calc.finalPrice)}</strong></td>
      </tr>
    `).join('');

    const htmlDoc = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>${escapeHtml(docType)} - ${escapeHtml(order.name)}</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #2D2A26; padding: 28px; max-width: 720px; margin: 0 auto; line-height: 1.45; }
        .hdr { display:flex; justify-content:space-between; align-items:flex-start; border-bottom: 2px solid #C26D53; padding-bottom: 14px; margin-bottom: 18px; }
        .brand { font-size: 22px; font-weight: 800; color: #A6563E; }
        .doc-tag { font-size: 12px; font-weight: 700; letter-spacing: 0.06em; color: #4F735F; text-transform: uppercase; }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 18px; background: #FAF7F2; padding: 12px 14px; border-radius: 10px; font-size: 13px; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 13px; }
        th, td { padding: 9px 8px; border-bottom: 1px solid #E6DDD1; text-align: left; vertical-align: top; }
        th { background: #F3EDE4; font-size: 12px; color: #555; }
        .num { text-align: right; white-space: nowrap; }
        .totals { width: 280px; margin-left: auto; font-size: 13px; }
        .totals div { display:flex; justify-content:space-between; padding: 4px 0; }
        .totals .grand { font-size: 16px; font-weight: 800; color: #3D5B4A; border-top: 2px solid #4F735F; margin-top: 6px; padding-top: 8px; }
        .box { background: #FAF7F2; border: 1px solid #E6DDD1; border-radius: 10px; padding: 12px 14px; margin-top: 16px; font-size: 12px; }
        .foot { margin-top: 24px; text-align: center; font-size: 11px; color: #888; }
      </style></head><body>
      <div class="hdr">
        <div>
          <div class="brand">🧶 ${escapeHtml(atelieName)}</div>
          <div style="font-size:12px;color:#6E665D;">Emitido em ${formatDateBR(todayISO())}</div>
        </div>
        <div style="text-align:right;">
          <div class="doc-tag">${escapeHtml(docType)}</div>
          <div style="font-size:13px;font-weight:600;margin-top:3px;">${escapeHtml(order.name)}</div>
        </div>
      </div>

      <div class="grid">
        <div>
          <div><strong>Cliente:</strong> ${escapeHtml(cliName)}</div>
          ${cliPhone ? `<div><strong>WhatsApp:</strong> ${escapeHtml(cliPhone)}</div>` : ''}
          ${cliAddr ? `<div><strong>Endereço:</strong> ${escapeHtml(cliAddr)}</div>` : ''}
        </div>
        <div>
          <div><strong>Status:</strong> ${escapeHtml(order.status)}</div>
          ${order.dueDate ? `<div><strong>Previsão / Entrega:</strong> ${formatDateBR(order.dueDate)}</div>` : ''}
          ${pixKey ? `<div><strong>Chave Pix:</strong> ${escapeHtml(pixKey)}</div>` : ''}
        </div>
      </div>

      <table>
        <thead><tr><th>Peça</th><th class="num">Qtd</th><th class="num">Unitário</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div class="totals">
        ${c.discountAmount > 0.01 ? `<div><span>Subtotal:</span><span>${formatBRL(c.suggestedPrice)}</span></div><div><span>Desconto:</span><span>−${formatBRL(c.discountAmount)}</span></div>` : ''}
        <div class="grand"><span>Valor Total:</span><span>${formatBRL(c.finalPrice)}</span></div>
        ${c.depositPaid > 0.01 ? `<div><span>Já pago / abatido:</span><span>${formatBRL(c.depositPaid)}</span></div>` : ''}
        <div><span><strong>Saldo a pagar:</strong></span><span><strong>${formatBRL(c.balanceDue)}</strong></span></div>
      </div>

      ${payments.length > 0 ? `
        <div class="box">
          <strong>Histórico de Pagamentos:</strong>
          ${payments.map((tx) => `<div>• ${formatDateBR(tx.date)} — ${escapeHtml(tx.description)} (${escapeHtml(tx.paymentMethod || 'Pix')}): <strong>${formatBRL(tx.amount)}</strong></div>`).join('')}
        </div>
      ` : ''}

      ${care ? `<div class="box"><strong>✨ Cuidados com suas peças:</strong><br />${escapeHtml(care)}</div>` : ''}
      <div class="foot">Obrigado por apoiar o trabalho artesanal feito à mão! · ${escapeHtml(atelieName)}</div>
    </body></html>`;

    printHtmlDocument(htmlDoc);
  }

  function printFinanceReportPdf() {
    const range = getFinanceDateRange();
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const inRange = state.transactions
      .filter((t) => t.date >= range.start && t.date <= range.end)
      .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

    const vendas = inRange.filter((t) => t.type === 'venda').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const compras = inRange.filter((t) => t.type === 'compra_estoque').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const despesas = inRange.filter((t) => t.type === 'despesa').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const saldo = vendas - compras - despesas;

    const vendasEf = inRange.filter((t) => t.type === 'venda' && !isAdvanceTx(t)).reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const credAb = inRange.filter((t) => t.type === 'credito_usado').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const receitaReal = vendasEf + credAb;

    const paidByProject = {};
    inRange.filter((t) => (t.type === 'venda' || t.type === 'credito_usado') && t.projectId).forEach((t) => {
      paidByProject[t.projectId] = (paidByProject[t.projectId] || 0) + (Number(t.amount) || 0);
    });
    let cmv = 0;
    for (const [projId, paidP] of Object.entries(paidByProject)) {
      const proj = state.projects.find((p) => p.id === projId);
      if (!proj) continue;
      const calc = calculatePricing(proj);
      const denom = Math.max(calc.finalPrice, calc.depositPaid, paidP, 1);
      cmv += calc.realMaterialsCost * Math.min(1, paidP / denom);
    }
    const lucroReal = receitaReal - cmv - despesas;

    const rows = inRange.map((t) => {
      const sign = t.type === 'venda' ? '+' : (t.type === 'credito_usado' ? 'Créd. ' : '−');
      return `<tr><td>${formatDateBR(t.date)}</td><td>${escapeHtml(t.description)}</td><td>${escapeHtml(t.category || '')}</td><td>${escapeHtml(t.paymentMethod || '')}</td><td class="num">${sign}${formatBRL(t.amount)}</td></tr>`;
    }).join('');

    const htmlDoc = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>Relatório Financeiro - ${escapeHtml(range.label)}</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #2D2A26; padding: 26px; max-width: 780px; margin: 0 auto; line-height: 1.4; }
        .hdr { display:flex; justify-content:space-between; border-bottom:2px solid #4F735F; padding-bottom:10px; margin-bottom:16px; }
        .kpis { display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin-bottom:18px; }
        .kpi { background:#FAF7F2; border:1px solid #E6DDD1; border-radius:8px; padding:10px; text-align:center; }
        .kpi strong { display:block; font-size:16px; color:#3D5B4A; }
        .kpi span { font-size:11px; color:#666; }
        table { width:100%; border-collapse:collapse; font-size:12px; }
        th, td { padding:7px 6px; border-bottom:1px solid #E6DDD1; text-align:left; }
        th { background:#F3EDE4; }
        .num { text-align:right; white-space:nowrap; }
      </style></head><body>
      <div class="hdr">
        <div><strong style="font-size:20px;color:#A6563E;">🧶 ${escapeHtml(atelieName)}</strong><div style="font-size:12px;color:#666;">Relatório Financeiro — ${escapeHtml(range.label)}</div></div>
        <div style="font-size:12px;color:#666;">Emitido em ${formatDateBR(todayISO())}</div>
      </div>
      <div class="kpis">
        <div class="kpi"><strong>${formatBRL(vendas)}</strong><span>Entradas (Vendas)</span></div>
        <div class="kpi"><strong>${formatBRL(compras)}</strong><span>Compras Estoque</span></div>
        <div class="kpi"><strong>${formatBRL(despesas)}</strong><span>Outras Despesas</span></div>
        <div class="kpi"><strong>${formatBRL(saldo)}</strong><span>Saldo de Caixa</span></div>
        <div class="kpi"><strong>${formatBRL(cmv)}</strong><span>Custo Real Materiais</span></div>
        <div class="kpi"><strong>${formatBRL(lucroReal)}</strong><span>Lucro Líquido Real</span></div>
      </div>
      <table>
        <thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Pagto</th><th class="num">Valor</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5">Nenhuma movimentação neste período.</td></tr>'}</tbody>
      </table>
    </body></html>`;

    printHtmlDocument(htmlDoc);
  }

  // Exportação CSV (UTF-8 com BOM e separador ';' para abrir direto no Excel PT-BR)
  function csvCell(val) {
    const s = String(val ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    return `"${s}"`;
  }

  function csvNum(val) {
    return (Number(val) || 0).toFixed(2).replace('.', ',');
  }

  function downloadCsv(filename, headers, rows) {
    const lines = [
      headers.map(csvCell).join(';'),
      ...rows.map((r) => r.map(csvCell).join(';'))
    ];
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Planilha ${filename} baixada!`);
  }

  function exportCsvOrders() {
    const headers = ['Pedido', 'Status', 'Cliente', 'Entrega', 'Peças', 'Qtd Total', 'Horas', 'Custo Real Mat (R$)', 'Valor Final (R$)', 'Pago (R$)', 'A Receber (R$)', 'Lucro Real (R$)'];
    const rows = state.projects.map((p) => {
      const c = calculatePricing(p);
      const linked = getClientById(p.clientId);
      const cli = linked ? linked.name : (p.clientName || '');
      const piecesDesc = getOrderItems(p).map((it) => `${getItemQuantity(it)}x ${it.name}`).join(' | ');
      return [
        p.name,
        p.status,
        cli,
        p.dueDate ? formatDateBR(p.dueDate) : '',
        piecesDesc,
        c.totalUnits,
        c.hours.toFixed(2).replace('.', ','),
        csvNum(c.realMaterialsCost),
        csvNum(c.finalPrice),
        csvNum(c.depositPaid),
        csvNum(c.balanceDue),
        csvNum(c.realContributionTotal)
      ];
    });
    downloadCsv(`pedidos-atelie-${todayISO()}.csv`, headers, rows);
  }

  function exportCsvStock() {
    const headers = ['Produto', 'Categoria', 'Cor/Espec.', 'Unidade', 'Saldo Atual', 'Alerta Mínimo', 'Status', 'Último Custo Unit. (R$)', 'Valor Orçamento Unit. (R$)', 'Valor Saldo Estoque (R$)', 'Link Loja'];
    const rows = state.inventory.map((it) => {
      const s = getStockStats(it);
      const stLbl = s.status === 'out' ? 'Em falta' : (s.status === 'low' ? 'Estoque baixo' : 'Em estoque');
      return [
        it.name,
        it.category,
        it.colorLot || '',
        it.unitType,
        String(Number(s.totalRemaining.toFixed(2))).replace('.', ','),
        String(Number(it.minStock) || 0).replace('.', ','),
        stLbl,
        (Number(s.latestUnitPrice) || 0).toFixed(4).replace('.', ','),
        (Number(s.latestRegularUnitPrice) || 0).toFixed(4).replace('.', ','),
        csvNum(s.stockValue),
        it.supplierUrl || ''
      ];
    });
    downloadCsv(`estoque-atelie-${todayISO()}.csv`, headers, rows);
  }

  function exportCsvFinance(onlyRange = false) {
    let list = [...state.transactions];
    if (onlyRange) {
      const range = getFinanceDateRange();
      list = list.filter((t) => t.date >= range.start && t.date <= range.end);
    }
    list.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const headers = ['Data', 'Tipo', 'Descrição', 'Categoria', 'Forma Pagamento', 'Valor (R$)'];
    const rows = list.map((t) => {
      const tp = t.type === 'venda' ? 'Venda' : (t.type === 'credito_usado' ? 'Crédito Abatido' : (t.type === 'compra_estoque' ? 'Compra Estoque' : 'Despesa'));
      const signed = (t.type === 'compra_estoque' || t.type === 'despesa') ? -(Number(t.amount) || 0) : (Number(t.amount) || 0);
      return [
        formatDateBR(t.date),
        tp,
        t.description || '',
        t.category || '',
        t.paymentMethod || '',
        csvNum(signed)
      ];
    });
    downloadCsv(`financeiro-atelie-${todayISO()}.csv`, headers, rows);
  }

  // =========================================================================
  // 17D. RECIBO TÉRMICO 58mm & CATÁLOGO PDF COM LOGO + ENVIO DIRETO WHATSAPP
  // =========================================================================
  function getOrderShortCode(order) {
    const raw = String((order && order.id) || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    return raw ? raw.slice(-6) : '000001';
  }

  function buildReceipt58PlainText(order, opts = {}) {
    const c = calculatePricing(order);
    const linked = getClientById(order.clientId);
    const cliName = ((linked && linked.name) || order.clientName || 'Cliente').trim();
    const cliPhone = ((linked && linked.phone) || order.clientPhone || '').trim();
    const cliAddr = ((linked && linked.address) || '').trim();
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const atelieContact = (state.settings.atelieContact || '').trim();
    const pixKey = (state.settings.pixKey || '').trim();
    const care = (order.careInstructions || state.settings.careDefault || '').trim();
    const payments = getProjectPayments(order.id);
    const nowStr = new Date().toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
    const code = getOrderShortCode(order);
    const isPaidOff = c.balanceDue <= 0.04;
    const shouldShowPix = !isPaidOff && Boolean(pixKey);
    const isQuote = order.status === 'Em orçamento';
    const docTitle = isQuote
      ? 'ORCAMENTO'
      : (isPaidOff ? 'RECIBO - QUITADO' : 'RECIBO DE PEDIDO');
    const sep = '--------------------------------';

    const lines = [
      atelieName.toUpperCase(),
      ...(atelieContact ? [atelieContact] : []),
      sep,
      `${docTitle}  #${code}`,
      `Emissao: ${nowStr}`,
      ...(opts.includeDueDate && order.dueDate ? [`Entrega: ${formatDateBR(order.dueDate)}`] : []),
      sep,
      `Cliente: ${cliName}`,
      ...(cliPhone ? [`Whats:   ${cliPhone}`] : []),
      ...(opts.includeAddress && cliAddr ? [`End.:    ${cliAddr}`] : []),
      sep,
      'ITENS DO PEDIDO:'
    ];

    c.itemsBreakdown.forEach(({ item, calc }) => {
      lines.push(`${calc.quantity}x ${item.name}`);
      if (calc.quantity > 1) {
        lines.push(`   ${formatBRL(calc.unitFinalPrice)}/un = ${formatBRL(calc.finalPrice)}`);
      } else {
        lines.push(`   Valor: ${formatBRL(calc.finalPrice)}`);
      }
      if (item.dimensions) lines.push(`   Tam: ${item.dimensions}`);
    });

    lines.push(sep);
    if (c.discountAmount > 0.01) {
      lines.push(`Subtotal:     ${formatBRL(c.suggestedPrice)}`);
      lines.push(`Desconto:    -${formatBRL(c.discountAmount)}`);
    }
    lines.push(`TOTAL:        ${formatBRL(c.finalPrice)}`);

    if (c.depositPaid > 0.01) {
      lines.push(`Pago/Abatido: ${formatBRL(c.depositPaid)}`);
    }
    if (!isPaidOff) {
      lines.push(`SALDO PAGAR:  ${formatBRL(c.balanceDue)}`);
    } else if (c.finalPrice > 0.01) {
      lines.push('SITUACAO:     QUITADO');
    }

    if (opts.includePayments && payments.length > 0) {
      lines.push(sep);
      lines.push('PAGAMENTOS:');
      payments.forEach((tx) => {
        lines.push(`${formatDateBR(tx.date)} ${tx.paymentMethod || 'Pix'}: ${formatBRL(tx.amount)}`);
      });
    }

    if (shouldShowPix) {
      lines.push(sep);
      lines.push(`PIX: ${pixKey}`);
    }

    if (opts.includeCare && care) {
      lines.push(sep);
      lines.push('CUIDADOS:');
      lines.push(care);
    }

    lines.push(sep);
    lines.push('Obrigado pela preferencia!');
    lines.push('Feito a mao com carinho.');
    return lines.join('\n');
  }

  function printReceipt58Pdf(order, opts = {}) {
    if (!order) return;
    const c = calculatePricing(order);
    const linked = getClientById(order.clientId);
    const cliName = ((linked && linked.name) || order.clientName || 'Cliente').trim();
    const cliPhone = ((linked && linked.phone) || order.clientPhone || '').trim();
    const cliAddr = ((linked && linked.address) || '').trim();
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const atelieContact = (state.settings.atelieContact || '').trim();
    const pixKey = (state.settings.pixKey || '').trim();
    const care = (order.careInstructions || state.settings.careDefault || '').trim();
    const payments = getProjectPayments(order.id);
    const nowStr = new Date().toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
    const code = getOrderShortCode(order);
    const isPaidOff = c.balanceDue <= 0.04;
    const shouldShowPix = !isPaidOff && Boolean(pixKey);
    const isQuote = order.status === 'Em orçamento';
    const docTitle = isQuote
      ? 'ORÇAMENTO'
      : (isPaidOff ? 'RECIBO DE VENDA' : 'RECIBO DE PEDIDO');

    const itemsHtml = c.itemsBreakdown.map(({ item, calc }) => {
      const specs = [
        item.yarnType ? `${item.yarnType}${item.colorLot ? ` (${item.colorLot})` : ''}` : '',
        item.dimensions ? item.dimensions : ''
      ].filter(Boolean).join(' · ');
      return `
        <div class="it">
          <div class="it-name">${calc.quantity}x ${escapeHtml(item.name)}</div>
          ${specs ? `<div class="it-spec">${escapeHtml(specs)}</div>` : ''}
          <div class="row">
            <span>${calc.quantity > 1 ? `${calc.quantity} un × ${formatBRL(calc.unitFinalPrice)}` : '1 unidade'}</span>
            <strong>${formatBRL(calc.finalPrice)}</strong>
          </div>
        </div>
      `;
    }).join('');

    const paymentsHtml = (opts.includePayments && payments.length > 0) ? `
      <div class="sep"></div>
      <div class="sec-title">PAGAMENTOS RECEBIDOS</div>
      ${payments.map((tx) => `
        <div class="row sm">
          <span>${formatDateBR(tx.date)} (${escapeHtml(tx.paymentMethod || 'Pix')})</span>
          <span>${formatBRL(tx.amount)}</span>
        </div>
      `).join('')}
    ` : '';

    const htmlDoc = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" />
      <title>Recibo 58mm #${escapeHtml(code)}</title>
      <style>
        @page { size: 58mm auto; margin: 0; }
        * { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          width: 58mm;
          background: #fff;
          color: #000;
          font-family: "Courier New", Courier, monospace;
          font-size: 11px;
          line-height: 1.32;
          -webkit-print-color-adjust: exact;
        }
        .ticket {
          width: 58mm;
          padding: 3mm 4mm 8mm;
        }
        .center { text-align: center; }
        .brand { font-size: 14px; font-weight: 900; letter-spacing: 0.03em; text-transform: uppercase; }
        .doc-title { font-size: 12px; font-weight: 800; margin-top: 2px; border: 1px solid #000; display: inline-block; padding: 1px 6px; }
        .sep { border-top: 1px dashed #000; margin: 6px 0; }
        .sep-solid { border-top: 1.5px solid #000; margin: 6px 0; }
        .row { display: flex; justify-content: space-between; gap: 6px; align-items: baseline; }
        .sm { font-size: 10px; }
        .sec-title { font-weight: 800; font-size: 10.5px; margin-bottom: 3px; text-transform: uppercase; }
        .it { margin-bottom: 5px; }
        .it-name { font-weight: 800; font-size: 11px; word-break: break-word; }
        .it-spec { font-size: 9.5px; }
        .grand { font-size: 13px; font-weight: 900; margin: 3px 0; }
        .status-box { text-align: center; font-weight: 900; font-size: 11px; border: 1px dashed #000; padding: 3px; margin-top: 4px; }
        .care { font-size: 9.5px; text-align: left; }
        .foot { text-align: center; font-size: 10px; margin-top: 6px; }
      </style>
    </head><body>
      <div class="ticket">
        <div class="center">
          <div class="brand">${escapeHtml(atelieName)}</div>
          ${atelieContact ? `<div class="sm">${escapeHtml(atelieContact)}</div>` : ''}
          <div style="margin-top:4px;"><span class="doc-title">${escapeHtml(docTitle)}</span></div>
        </div>

        <div class="sep"></div>

        <div class="row sm"><span>Pedido:</span><strong>#${escapeHtml(code)}</strong></div>
        <div class="row sm"><span>Emissão:</span><span>${escapeHtml(nowStr)}</span></div>
        ${opts.includeDueDate && order.dueDate ? `<div class="row sm"><span>Entrega:</span><strong>${formatDateBR(order.dueDate)}</strong></div>` : ''}

        <div class="sep"></div>

        <div class="sm"><strong>Cliente:</strong> ${escapeHtml(cliName)}</div>
        ${cliPhone ? `<div class="sm"><strong>WhatsApp:</strong> ${escapeHtml(cliPhone)}</div>` : ''}
        ${opts.includeAddress && cliAddr ? `<div class="sm"><strong>Endereço:</strong> ${escapeHtml(cliAddr)}</div>` : ''}

        <div class="sep"></div>
        <div class="sec-title">ITENS (${c.totalUnits} ${c.totalUnits === 1 ? 'UN' : 'UNS'})</div>
        ${itemsHtml}

        <div class="sep-solid"></div>

        ${c.discountAmount > 0.01 ? `
          <div class="row sm"><span>Subtotal</span><span>${formatBRL(c.suggestedPrice)}</span></div>
          <div class="row sm"><span>Desconto (${c.effectiveDiscountPct.toFixed(0)}%)</span><span>-${formatBRL(c.discountAmount)}</span></div>
        ` : ''}
        <div class="row grand"><span>TOTAL</span><span>${formatBRL(c.finalPrice)}</span></div>
        ${c.depositPaid > 0.01 ? `<div class="row sm"><span>Pago / Abatido</span><span>${formatBRL(c.depositPaid)}</span></div>` : ''}
        ${!isPaidOff
          ? `<div class="row" style="font-weight:900;font-size:12px;margin-top:2px;"><span>A PAGAR</span><span>${formatBRL(c.balanceDue)}</span></div>`
          : (c.finalPrice > 0.01 ? '<div class="status-box">*** PEDIDO QUITADO ***</div>' : '')
        }

        ${paymentsHtml}

        ${shouldShowPix ? `
          <div class="sep"></div>
          <div class="center sm"><strong>CHAVE PIX</strong><br />${escapeHtml(pixKey)}</div>
        ` : ''}

        ${opts.includeCare && care ? `
          <div class="sep"></div>
          <div class="sec-title">CUIDADOS COM A PEÇA</div>
          <div class="care">${escapeHtml(care)}</div>
        ` : ''}

        <div class="sep"></div>
        <div class="foot">
          <strong>Obrigado pela preferência!</strong><br />
          Peça artesanal feita à mão.<br />
          <span style="font-size:9px;">Documento sem valor fiscal</span>
        </div>
      </div>
    </body></html>`;

    printHtmlDocument(htmlDoc);
  }

  function generateReceipt58PdfBlob(order, opts = {}) {
    const encoder = new TextEncoder();
    const enc = (str) => encoder.encode(str);
    const c = calculatePricing(order);
    const linked = getClientById(order.clientId);
    const cliName = sanitizePdfText((linked && linked.name) || order.clientName || 'Cliente') || 'Cliente';
    const cliPhone = sanitizePdfText((linked && linked.phone) || order.clientPhone || '');
    const cliAddr = sanitizePdfText((linked && linked.address) || '');
    const atelieName = sanitizePdfText(state.settings.atelieName || 'Ateliê Crochê') || 'Atelie Croche';
    const atelieContact = sanitizePdfText(state.settings.atelieContact || '');
    const pixKey = sanitizePdfText(state.settings.pixKey || '');
    const rawCare = String(order.careInstructions || state.settings.careDefault || '').trim();
    const payments = getProjectPayments(order.id);
    const nowStr = new Date().toLocaleString('pt-BR', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
    const code = getOrderShortCode(order);
    const isPaidOff = c.balanceDue <= 0.04;
    const shouldShowPix = !isPaidOff && Boolean(pixKey);
    const isQuote = order.status === 'Em orçamento';
    const docTitle = isQuote
      ? 'ORÇAMENTO'
      : (isPaidOff ? 'RECIBO DE VENDA' : 'RECIBO DE PEDIDO');

    // Largura exata de bobina térmica 58mm (58 * 72 / 25.4 = 164.41 pt)
    const PW = 164.41;
    const marginX = 11.5; // ~4.05 mm cada lado (seguro para área útil de 48-50 mm)
    const contentW = PW - marginX * 2;

    const mCanvas = document.createElement('canvas');
    const mCtx = mCanvas.getContext('2d');
    const measurePt = (txt, sizePt, bold = false) => {
      mCtx.font = `${bold ? 'bold ' : ''}100px Helvetica, Arial, sans-serif`;
      return (mCtx.measureText(txt).width / 100) * sizePt * 1.03;
    };

    const breakLongWord = (word, maxW, sizePt, bold) => {
      const chunks = [];
      let cur = '';
      for (const ch of word) {
        const test = cur + ch;
        if (cur && measurePt(test, sizePt, bold) > maxW) {
          chunks.push(cur);
          cur = ch;
        } else {
          cur = test;
        }
      }
      if (cur) chunks.push(cur);
      return chunks;
    };

    const wrapLines = (rawText, maxW, sizePt, bold = false) => {
      const paragraphs = String(rawText ?? '').split(/\r?\n/);
      const allLines = [];
      for (const para of paragraphs) {
        const clean = sanitizePdfText(para);
        if (!clean) continue;
        const words = clean.split(' ');
        let cur = '';
        for (const word of words) {
          if (measurePt(word, sizePt, bold) > maxW) {
            if (cur) {
              allLines.push(cur);
              cur = '';
            }
            const parts = breakLongWord(word, maxW, sizePt, bold);
            for (let pi = 0; pi < parts.length - 1; pi++) allLines.push(parts[pi]);
            cur = parts[parts.length - 1] || '';
            continue;
          }
          const test = cur ? `${cur} ${word}` : word;
          if (measurePt(test, sizePt, bold) <= maxW) {
            cur = test;
          } else {
            if (cur) allLines.push(cur);
            cur = word;
          }
        }
        if (cur) allLines.push(cur);
      }
      return allLines;
    };

    const ops = [];
    let y = 12;

    const addCenter = (text, size, bold = false, lh = size * 1.32) => {
      for (const ln of wrapLines(text, contentW, size, bold)) {
        const tw = measurePt(ln, size, bold);
        const x = Math.max(marginX, (PW - tw) / 2);
        ops.push({ type: 'text', x, yt: y + size * 0.82, size, bold, text: ln });
        y += lh;
      }
    };

    const addLeft = (text, size, bold = false, lh = size * 1.3) => {
      for (const ln of wrapLines(text, contentW, size, bold)) {
        ops.push({ type: 'text', x: marginX, yt: y + size * 0.82, size, bold, text: ln });
        y += lh;
      }
    };

    const addRow = (left, right, size, leftBold = false, rightBold = false, lh = size * 1.36) => {
      const lClean = sanitizePdfText(left);
      const rClean = sanitizePdfText(right);
      const rw = measurePt(rClean, size, rightBold);
      const maxLeftW = Math.max(24, contentW - rw - 4);
      let lFinal = lClean;
      if (measurePt(lFinal, size, leftBold) > maxLeftW) {
        while (lFinal.length > 3 && measurePt(`${lFinal}...`, size, leftBold) > maxLeftW) {
          lFinal = lFinal.slice(0, -1).trim();
        }
        lFinal = `${lFinal}...`;
      }
      ops.push({ type: 'text', x: marginX, yt: y + size * 0.82, size, bold: leftBold, text: lFinal });
      ops.push({ type: 'text', x: Math.max(marginX, PW - marginX - rw), yt: y + size * 0.82, size, bold: rightBold, text: rClean });
      y += lh;
    };

    const addSep = (solid = false) => {
      y += 3;
      ops.push({ type: 'line', x1: marginX, x2: PW - marginX, yt: y, solid });
      y += 5;
    };

    // Cabeçalho
    addCenter(atelieName.toUpperCase(), 11.2, true, 13.8);
    if (atelieContact) addCenter(atelieContact, 7.6, false, 10.2);

    y += 2;
    const titleBoxW = Math.min(contentW, Math.max(measurePt(docTitle, 8.8, true) + 14, 92));
    const titleBoxH = 15;
    const titleBoxX = (PW - titleBoxW) / 2;
    ops.push({ type: 'box', x: titleBoxX, yt: y, w: titleBoxW, h: titleBoxH, dashed: false });
    const dtW = measurePt(docTitle, 8.8, true);
    ops.push({ type: 'text', x: (PW - dtW) / 2, yt: y + 10.7, size: 8.8, bold: true, text: docTitle });
    y += titleBoxH + 3;

    addSep(false);

    // Identificação (sem Status; Entrega só se marcada)
    addRow('Pedido:', `#${code}`, 8.2, false, true);
    addRow('Emissão:', nowStr, 8.0, false, false);
    if (opts.includeDueDate && order.dueDate) {
      addRow('Entrega:', formatDateBR(order.dueDate), 8.2, false, true);
    }

    addSep(false);

    // Cliente
    addLeft(`Cliente: ${cliName}`, 8.2, true, 11);
    if (cliPhone) addLeft(`WhatsApp: ${cliPhone}`, 7.9, false, 10.6);
    if (opts.includeAddress && cliAddr) addLeft(`End.: ${cliAddr}`, 7.6, false, 10.2);

    addSep(false);

    // Itens do Pedido
    addLeft(`ITENS (${c.totalUnits} ${c.totalUnits === 1 ? 'UN' : 'UNS'})`, 8.3, true, 12);
    c.itemsBreakdown.forEach(({ item, calc }) => {
      addLeft(`${calc.quantity}x ${item.name}`, 8.6, true, 11.2);
      const specs = [
        item.yarnType ? `${item.yarnType}${item.colorLot ? ` (${item.colorLot})` : ''}` : '',
        item.dimensions ? item.dimensions : ''
      ].filter(Boolean).join(' · ');
      if (specs) addLeft(specs, 7.2, false, 9.5);
      const qtyLabel = calc.quantity > 1
        ? `${calc.quantity} un x ${formatBRL(calc.unitFinalPrice)}`
        : '1 unidade';
      addRow(qtyLabel, formatBRL(calc.finalPrice), 8.0, false, true, 12.2);
    });

    addSep(true);

    // Totais
    if (c.discountAmount > 0.01) {
      addRow('Subtotal', formatBRL(c.suggestedPrice), 8.0, false, false, 11);
      addRow(`Desconto (${c.effectiveDiscountPct.toFixed(0)}%)`, `-${formatBRL(c.discountAmount)}`, 8.0, false, false, 11.5);
    }
    addRow('TOTAL', formatBRL(c.finalPrice), 10.6, true, true, 14.5);

    if (c.depositPaid > 0.01) {
      addRow('Pago / Abatido', formatBRL(c.depositPaid), 8.2, false, false, 11.5);
    }

    if (!isPaidOff) {
      addRow('A PAGAR', formatBRL(c.balanceDue), 9.6, true, true, 13.5);
    } else if (c.finalPrice > 0.01) {
      y += 2;
      const qBoxH = 16;
      const qTxt = '*** PEDIDO QUITADO ***';
      ops.push({ type: 'box', x: marginX, yt: y, w: contentW, h: qBoxH, dashed: true });
      const qw = measurePt(qTxt, 8.6, true);
      ops.push({ type: 'text', x: Math.max(marginX, (PW - qw) / 2), yt: y + 11.2, size: 8.6, bold: true, text: qTxt });
      y += qBoxH + 3;
    }

    // Pagamentos detalhados
    if (opts.includePayments && payments.length > 0) {
      addSep(false);
      addLeft('PAGAMENTOS RECEBIDOS', 8.0, true, 11);
      payments.forEach((tx) => {
        addRow(`${formatDateBR(tx.date)} (${tx.paymentMethod || 'Pix'})`, formatBRL(tx.amount), 7.6, false, false, 10.4);
      });
    }

    // Pix automático (apenas se NÃO quitado)
    if (shouldShowPix) {
      addSep(false);
      addCenter('CHAVE PIX', 8.2, true, 10.6);
      addCenter(pixKey, 8.0, false, 10.8);
    }

    // Cuidados
    if (opts.includeCare && rawCare) {
      addSep(false);
      addLeft('CUIDADOS COM A PEÇA', 8.0, true, 10.8);
      addLeft(rawCare, 7.2, false, 9.6);
    }

    // Rodapé
    addSep(false);
    addCenter('Obrigado pela preferência!', 8.2, true, 11);
    addCenter('Peça artesanal feita à mão.', 7.5, false, 10);
    addCenter('Documento sem valor fiscal', 6.8, false, 9);

    // Altura exata contínua + margem de avanço/corte térmico (~7mm)
    const PH = Number((y + 20).toFixed(2));

    // Monta comandos PDF em preto puro (0 g 0 G) para máxima nitidez térmica
    const cmds = ['0 g 0 G'];
    for (const op of ops) {
      if (op.type === 'text') {
        const font = op.bold ? '/F2' : '/F1';
        cmds.push(`BT ${font} ${op.size.toFixed(1)} Tf ${op.x.toFixed(2)} ${(PH - op.yt).toFixed(2)} Td ${pdfHexString(op.text)} Tj ET`);
      } else if (op.type === 'line') {
        const yp = (PH - op.yt).toFixed(2);
        if (op.solid) {
          cmds.push(`q [] 0 d 1.1 w ${op.x1.toFixed(2)} ${yp} m ${op.x2.toFixed(2)} ${yp} l S Q`);
        } else {
          cmds.push(`q [2.5 2] 0 d 0.7 w ${op.x1.toFixed(2)} ${yp} m ${op.x2.toFixed(2)} ${yp} l S Q`);
        }
      } else if (op.type === 'box') {
        const yp = (PH - (op.yt + op.h)).toFixed(2);
        const dash = op.dashed ? '[2.5 2] 0 d' : '[] 0 d';
        cmds.push(`q ${dash} 0.8 w ${op.x.toFixed(2)} ${yp} ${op.w.toFixed(2)} ${op.h.toFixed(2)} re S Q`);
      }
    }

    const streamBytes = enc(cmds.join('\n'));
    const objects = [
      enc('<< /Type /Catalog /Pages 2 0 R >>'),
      enc('<< /Type /Pages /Kids [5 0 R] /Count 1 >>'),
      enc('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
      enc('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
      enc(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents 6 0 R >>`),
      concatUint8Arrays([enc(`<< /Length ${streamBytes.length} >>\nstream\n`), streamBytes, enc('\nendstream')])
    ];

    const pdfHeader = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]);
    const chunks = [pdfHeader];
    let bytePos = pdfHeader.length;
    const offsets = [0];

    for (let idx = 0; idx < objects.length; idx++) {
      offsets.push(bytePos);
      const objHead = enc(`${idx + 1} 0 obj\n`);
      const objFoot = enc('\nendobj\n');
      chunks.push(objHead, objects[idx], objFoot);
      bytePos += objHead.length + objects[idx].length + objFoot.length;
    }

    const xrefPos = bytePos;
    let xrefStr = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      xrefStr += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    xrefStr += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    chunks.push(enc(xrefStr));

    return new Blob(chunks, { type: 'application/pdf' });
  }

  function buildReceipt58PdfFilename(order) {
    return `recibo-58mm-${getOrderShortCode(order)}.pdf`;
  }

  async function shareReceipt58Pdf(order, opts = {}) {
    try {
      // Gera o PDF sincronamente antes do navigator.share() para preservar o gesto de toque no iOS Safari
      const pdfBlob = generateReceipt58PdfBlob(order, opts);
      const filename = buildReceipt58PdfFilename(order);
      const pdfFile = new File([pdfBlob], filename, { type: 'application/pdf' });

      if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
        await navigator.share({
          files: [pdfFile],
          title: `Recibo 58mm #${getOrderShortCode(order)}`
        });
        showToast('PDF 58mm compartilhado!');
        return;
      }

      triggerBlobDownload(pdfBlob, filename);
      showToast('PDF 58mm baixado! No celular este botão abre o menu para enviar ao app da impressora.');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error(err);
      showToast('Não foi possível compartilhar. Tente usar "Baixar PDF".');
    }
  }

  function downloadReceipt58Pdf(order, opts = {}) {
    try {
      const pdfBlob = generateReceipt58PdfBlob(order, opts);
      triggerBlobDownload(pdfBlob, buildReceipt58PdfFilename(order));
      showToast('PDF 58mm salvo no aparelho!');
    } catch (err) {
      console.error(err);
      showToast('Erro ao gerar o PDF 58mm.');
    }
  }

  function openReceipt58Modal(order) {
    if (!order) return;
    const c = calculatePricing(order);
    const linked = getClientById(order.clientId);
    const hasAddr = Boolean(linked && linked.address && linked.address.trim());
    const hasDueDate = Boolean(order.dueDate && order.dueDate.trim());
    const hasPix = Boolean(state.settings.pixKey && state.settings.pixKey.trim());
    const isPaidOff = c.balanceDue <= 0.04;
    const hasPays = getProjectPayments(order.id).length > 0;

    openModal(`
      <h3 style="margin:0 0 4px;">🧾 Recibo Térmico 58mm</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        Compartilhe o <strong>PDF já no tamanho exato 58mm</strong> direto com o app da impressora (iPhone / Android) ou imprima direto pelo sistema.
      </p>

      <div style="background:var(--surface-soft); border-radius:12px; padding:9px 11px; margin-bottom:10px;">
        ${hasDueDate ? `
          <label class="checkbox-row" style="margin:3px 0;">
            <input id="chkRec58DueDate" type="checkbox" />
            <span>Incluir data de entrega (${formatDateBR(order.dueDate)})</span>
          </label>
        ` : ''}
        ${hasAddr ? `
          <label class="checkbox-row" style="margin:3px 0;">
            <input id="chkRec58Addr" type="checkbox" checked />
            <span>Incluir endereço da cliente</span>
          </label>
        ` : ''}
        ${hasPays ? `
          <label class="checkbox-row" style="margin:3px 0;">
            <input id="chkRec58Pays" type="checkbox" checked />
            <span>Detalhar pagamentos recebidos</span>
          </label>
        ` : ''}
        <label class="checkbox-row" style="margin:3px 0;">
          <input id="chkRec58Care" type="checkbox" checked />
          <span>Incluir instruções de cuidados</span>
        </label>
        ${hasPix ? `
          <div class="item-sub" style="margin-top:6px; padding-top:6px; border-top:1px dashed var(--border);">
            ${isPaidOff
              ? '✅ Pedido quitado — chave Pix ocultada automaticamente.'
              : '💳 Saldo em aberto — chave Pix incluída automaticamente.'}
          </div>
        ` : ''}
      </div>

      <div id="rec58PreviewBox" class="receipt58-preview"></div>

      <button id="btnShareRec58Pdf" type="button" class="btn btn-sage btn-block" style="margin-bottom:8px;">📤 Compartilhar PDF 58mm (App Impressora / Whats)</button>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button id="btnDoPrintRec58" type="button" class="btn btn-secondary" style="flex:1;">🖨️ Imprimir</button>
        <button id="btnDownloadRec58Pdf" type="button" class="btn btn-secondary" style="flex:1;">⬇ Baixar PDF 58mm</button>
      </div>
      <div style="display:flex; gap:8px; margin-top:8px;">
        <button id="btnCopyRec58Txt" type="button" class="btn btn-secondary" style="flex:1;">📋 Copiar Texto</button>
        <button id="btnCloseRec58" type="button" class="btn btn-secondary" style="flex:1;">Fechar</button>
      </div>
    `);

    const getOpts = () => ({
      includeDueDate: Boolean(document.getElementById('chkRec58DueDate') && document.getElementById('chkRec58DueDate').checked),
      includeAddress: Boolean(document.getElementById('chkRec58Addr') && document.getElementById('chkRec58Addr').checked),
      includePayments: Boolean(document.getElementById('chkRec58Pays') && document.getElementById('chkRec58Pays').checked),
      includeCare: Boolean(document.getElementById('chkRec58Care') && document.getElementById('chkRec58Care').checked)
    });

    const refreshPreview = () => {
      document.getElementById('rec58PreviewBox').textContent = buildReceipt58PlainText(order, getOpts());
    };

    ['chkRec58DueDate', 'chkRec58Addr', 'chkRec58Pays', 'chkRec58Care'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.onchange = refreshPreview;
    });
    refreshPreview();

    document.getElementById('btnShareRec58Pdf').onclick = () => withButtonLock('btnShareRec58Pdf', async () => {
      await shareReceipt58Pdf(order, getOpts());
    });
    document.getElementById('btnDownloadRec58Pdf').onclick = () => {
      downloadReceipt58Pdf(order, getOpts());
    };
    document.getElementById('btnCopyRec58Txt').onclick = async () => {
      const txt = buildReceipt58PlainText(order, getOpts());
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Texto do cupom copiado!');
      } catch {
        showToast('Não foi possível copiar.');
      }
    };
    document.getElementById('btnDoPrintRec58').onclick = () => {
      printReceipt58Pdf(order, getOpts());
    };
    document.getElementById('btnCloseRec58').onclick = closeModal;
  }

  // -------------------------------------------------------------------------
  // Gerador PDF 1.4 100% Offline em JS Puro (para compartilhar direto no Whats)
  // -------------------------------------------------------------------------
  const PDF_WINANSI_EXTRA = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85,
    0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
    0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
    0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C,
    0x017E: 0x9E, 0x0178: 0x9F
  };

  function sanitizePdfText(str) {
    let out = '';
    for (const ch of String(str ?? '')) {
      const cp = ch.codePointAt(0);
      if ((cp >= 0x20 && cp <= 0x7E) || (cp >= 0xA0 && cp <= 0xFF) || PDF_WINANSI_EXTRA[cp]) {
        out += ch;
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function pdfHexString(str) {
    let hex = '';
    for (const ch of String(str ?? '')) {
      const cp = ch.codePointAt(0);
      let byte = null;
      if ((cp >= 0x20 && cp <= 0x7E) || (cp >= 0xA0 && cp <= 0xFF)) byte = cp;
      else if (PDF_WINANSI_EXTRA[cp]) byte = PDF_WINANSI_EXTRA[cp];
      if (byte !== null) hex += byte.toString(16).toUpperCase().padStart(2, '0');
    }
    return `<${hex}>`;
  }

  function dataUrlToUint8Array(dataUrl) {
    const idx = String(dataUrl || '').indexOf(',');
    if (idx < 0) return null;
    const bin = atob(dataUrl.slice(idx + 1));
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function prepareJpegForPdf(dataUrl, { squareSize = 0, maxSide = 320, bg = '#FFFFFF', quality = 0.88 } = {}) {
    return new Promise((resolve) => {
      if (!dataUrl) return resolve(null);
      const img = new Image();
      img.onerror = () => resolve(null);
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          if (squareSize > 0) {
            canvas.width = squareSize;
            canvas.height = squareSize;
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, squareSize, squareSize);
            const side = Math.min(img.width, img.height);
            const sx = (img.width - side) / 2;
            const sy = (img.height - side) / 2;
            ctx.drawImage(img, sx, sy, side, side, 0, 0, squareSize, squareSize);
          } else {
            let w = img.width;
            let h = img.height;
            if (w > maxSide || h > maxSide) {
              if (w >= h) {
                h = Math.max(1, Math.round((h * maxSide) / w));
                w = maxSide;
              } else {
                w = Math.max(1, Math.round((w * maxSide) / h));
                h = maxSide;
              }
            }
            canvas.width = w;
            canvas.height = h;
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
          }
          const jpgUrl = canvas.toDataURL('image/jpeg', quality);
          const bytes = dataUrlToUint8Array(jpgUrl);
          if (!bytes || bytes.length < 10) return resolve(null);
          resolve({ bytes, width: canvas.width, height: canvas.height });
        } catch {
          resolve(null);
        }
      };
      img.src = dataUrl;
    });
  }

  function concatUint8Arrays(arrays) {
    const total = arrays.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  async function generateClientCatalogPdfBlob({ title, sub, models, showPhotos, showPix }) {
    const encoder = new TextEncoder();
    const enc = (str) => encoder.encode(str);
    const atelieName = sanitizePdfText(state.settings.atelieName || 'Ateliê Crochê') || 'Atelie Croche';
    const contact = sanitizePdfText(state.settings.atelieContact || '');
    const pix = sanitizePdfText(state.settings.pixKey || '');
    const cleanTitle = sanitizePdfText(title) || `Catálogo — ${atelieName}`;
    const cleanSub = sanitizePdfText(sub || '');

    // Medidor de largura de texto (Helvetica) via Canvas 2D
    const mCanvas = document.createElement('canvas');
    const mCtx = mCanvas.getContext('2d');
    const measurePt = (txt, sizePt, bold = false) => {
      mCtx.font = `${bold ? 'bold ' : ''}100px Helvetica, Arial, sans-serif`;
      return (mCtx.measureText(txt).width / 100) * sizePt * 1.02;
    };
    const wrapLines = (rawText, maxWidthPt, sizePt, bold = false, maxLines = 2) => {
      const clean = sanitizePdfText(rawText);
      if (!clean) return [];
      const words = clean.split(' ');
      const lines = [];
      let cur = '';
      for (const word of words) {
        const test = cur ? `${cur} ${word}` : word;
        if (measurePt(test, sizePt, bold) <= maxWidthPt) {
          cur = test;
        } else {
          if (cur) lines.push(cur);
          cur = word;
          if (lines.length >= maxLines) break;
        }
      }
      if (cur && lines.length < maxLines) lines.push(cur);
      if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
        let last = lines[maxLines - 1];
        while (last.length > 3 && measurePt(`${last}...`, sizePt, bold) > maxWidthPt) {
          last = last.slice(0, -1).trim();
        }
        lines[maxLines - 1] = `${last}...`;
      }
      return lines;
    };

    // Prepara Logo e Fotos dos modelos em paralelo
    const logoJpg = state.settings.atelieLogo
      ? await prepareJpegForPdf(state.settings.atelieLogo, { maxSide: 360, bg: '#FFFFFF', quality: 0.92 })
      : null;

    const preparedModels = await Promise.all(models.map(async (mod) => {
      const ev = evaluateModelPricing(mod);
      const coverUrl = showPhotos && mod.images && mod.images.length > 0 ? mod.images[0].dataUrl : null;
      const photoJpg = coverUrl
        ? await prepareJpegForPdf(coverUrl, { squareSize: 220, bg: '#FAF7F2', quality: 0.84 })
        : null;
      return { mod, ev, photoJpg };
    }));

    // Objetos PDF (1-indexed)
    const objects = [];
    const addObj = (bytes) => {
      objects.push(bytes);
      return objects.length;
    };
    addObj(new Uint8Array(0)); // 1: Catalog
    addObj(new Uint8Array(0)); // 2: Pages
    addObj(enc('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')); // 3: /F1
    addObj(enc('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>')); // 4: /F2

    const addJpegObj = (jpg) => {
      if (!jpg) return null;
      const hdr = enc(`<< /Type /XObject /Subtype /Image /Width ${jpg.width} /Height ${jpg.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.bytes.length} >>\nstream\n`);
      return addObj(concatUint8Arrays([hdr, jpg.bytes, enc('\nendstream')]));
    };

    const logoObjId = addJpegObj(logoJpg);
    preparedModels.forEach((pm) => {
      pm.photoObjId = addJpegObj(pm.photoJpg);
    });

    // Layout A4 (595.28 x 841.89 pt)
    const PW = 595.28;
    const PH = 841.89;
    const marginX = 36;
    const contentW = PW - marginX * 2;
    const colGap = 12;
    const cardW = (contentW - colGap) / 2;
    const cardH = 86;
    const rowGap = 10;
    const footerTopY = 54;

    // Calcula altura do cabeçalho da página 1
    let logoDrawW = 0;
    let logoDrawH = 0;
    if (logoJpg) {
      const maxLW = 150;
      const maxLH = 62;
      const scale = Math.min(maxLW / logoJpg.width, maxLH / logoJpg.height, 1);
      logoDrawW = logoJpg.width * scale;
      logoDrawH = logoJpg.height * scale;
    }

    const pagesStreams = []; // { cmds: [], xobjIds: Set }
    let curPage = null;
    let cursorY = 0;

    const startPage = (isFirst) => {
      const page = { cmds: [], xobjIds: new Set() };
      pagesStreams.push(page);
      curPage = page;

      let y = PH - 34;
      if (isFirst) {
        if (logoObjId && logoDrawH > 0) {
          const lx = (PW - logoDrawW) / 2;
          const ly = y - logoDrawH;
          page.xobjIds.add(logoObjId);
          page.cmds.push(`q ${logoDrawW.toFixed(2)} 0 0 ${logoDrawH.toFixed(2)} ${lx.toFixed(2)} ${ly.toFixed(2)} cm /Im${logoObjId} Do Q`);
          y = ly - 18;
        } else {
          y -= 14;
        }

        const tLines = wrapLines(cleanTitle, contentW, 18, true, 2);
        tLines.forEach((ln) => {
          const tw = measurePt(ln, 18, true);
          page.cmds.push(`0.651 0.337 0.243 rg BT /F2 18 Tf ${((PW - tw) / 2).toFixed(2)} ${y.toFixed(2)} Td ${pdfHexString(ln)} Tj ET`);
          y -= 21;
        });

        if (cleanSub) {
          const sLines = wrapLines(cleanSub, contentW - 20, 9.5, false, 2);
          sLines.forEach((ln) => {
            const sw = measurePt(ln, 9.5, false);
            page.cmds.push(`0.431 0.400 0.365 rg BT /F1 9.5 Tf ${((PW - sw) / 2).toFixed(2)} ${y.toFixed(2)} Td ${pdfHexString(ln)} Tj ET`);
            y -= 13;
          });
        }

        if (contact) {
          const cw = measurePt(contact, 9.5, true);
          page.cmds.push(`0.176 0.165 0.149 rg BT /F2 9.5 Tf ${((PW - cw) / 2).toFixed(2)} ${y.toFixed(2)} Td ${pdfHexString(contact)} Tj ET`);
          y -= 13;
        }

        y -= 2;
        page.cmds.push(`0.761 0.427 0.325 RG 1.5 w ${marginX} ${y.toFixed(2)} m ${(PW - marginX).toFixed(2)} ${y.toFixed(2)} l S`);
        cursorY = y - 16;
      } else {
        const contTitle = `${cleanTitle} (continuacao)`;
        const tw = measurePt(contTitle, 11, true);
        page.cmds.push(`0.651 0.337 0.243 rg BT /F2 11 Tf ${((PW - tw) / 2).toFixed(2)} ${y.toFixed(2)} Td ${pdfHexString(contTitle)} Tj ET`);
        y -= 10;
        page.cmds.push(`0.902 0.867 0.820 RG 1 w ${marginX} ${y.toFixed(2)} m ${(PW - marginX).toFixed(2)} ${y.toFixed(2)} l S`);
        cursorY = y - 16;
      }
    };

    startPage(true);

    // Desenha os modelos em grade de 2 colunas
    for (let i = 0; i < preparedModels.length; i += 2) {
      if (cursorY - cardH < footerTopY) {
        startPage(false);
      }

      const rowPair = [preparedModels[i], preparedModels[i + 1]].filter(Boolean);
      const cardBottomY = cursorY - cardH;

      rowPair.forEach((pm, colIdx) => {
        const x = marginX + colIdx * (cardW + colGap);
        // Fundo e borda do card
        curPage.cmds.push(
          `0.980 0.969 0.949 rg 0.902 0.867 0.820 RG 0.8 w ${x.toFixed(2)} ${cardBottomY.toFixed(2)} ${cardW.toFixed(2)} ${cardH.toFixed(2)} re B`
        );

        let textX = x + 12;
        let textW = cardW - 24;

        if (showPhotos) {
          const imgSize = 68;
          const imgX = x + 9;
          const imgY = cardBottomY + (cardH - imgSize) / 2;
          if (pm.photoObjId) {
            curPage.xobjIds.add(pm.photoObjId);
            curPage.cmds.push(`q ${imgSize} 0 0 ${imgSize} ${imgX.toFixed(2)} ${imgY.toFixed(2)} cm /Im${pm.photoObjId} Do Q`);
            curPage.cmds.push(`0.902 0.867 0.820 RG 0.5 w ${imgX.toFixed(2)} ${imgY.toFixed(2)} ${imgSize} ${imgSize} re S`);
          } else {
            curPage.cmds.push(`0.953 0.929 0.894 rg 0.902 0.867 0.820 RG 0.6 w ${imgX.toFixed(2)} ${imgY.toFixed(2)} ${imgSize} ${imgSize} re B`);
            const phTxt = 'Croche';
            const phW = measurePt(phTxt, 8.5, false);
            curPage.cmds.push(`0.651 0.337 0.243 rg BT /F1 8.5 Tf ${(imgX + (imgSize - phW) / 2).toFixed(2)} ${(imgY + imgSize / 2 - 3).toFixed(2)} Td ${pdfHexString(phTxt)} Tj ET`);
          }
          textX = imgX + imgSize + 9;
          textW = x + cardW - textX - 9;
        }

        // Nome do modelo (até 2 linhas)
        let ty = cardBottomY + cardH - 18;
        const nameLines = wrapLines(pm.mod.name || 'Peça', textW, 10.8, true, 2);
        nameLines.forEach((ln) => {
          curPage.cmds.push(`0.176 0.165 0.149 rg BT /F2 10.8 Tf ${textX.toFixed(2)} ${ty.toFixed(2)} Td ${pdfHexString(ln)} Tj ET`);
          ty -= 12.5;
        });

        // Dimensões e notas
        const infoParts = [];
        if (pm.mod.dimensions) infoParts.push(`Tam: ${pm.mod.dimensions}`);
        if (pm.mod.notes) infoParts.push(pm.mod.notes);
        if (infoParts.length > 0) {
          const maxInfoLines = nameLines.length === 1 ? 2 : 1;
          const infoLines = wrapLines(infoParts.join(' · '), textW, 8.2, false, maxInfoLines);
          infoLines.forEach((ln) => {
            curPage.cmds.push(`0.431 0.400 0.365 rg BT /F1 8.2 Tf ${textX.toFixed(2)} ${ty.toFixed(2)} Td ${pdfHexString(ln)} Tj ET`);
            ty -= 10.2;
          });
        }

        // Preço de venda destacado no rodapé do card
        const priceTxt = sanitizePdfText(formatBRL(pm.ev.suggestedUnitPrice));
        const priceY = cardBottomY + 12;
        curPage.cmds.push(`0.239 0.357 0.290 rg BT /F2 12.5 Tf ${textX.toFixed(2)} ${priceY.toFixed(2)} Td ${pdfHexString(priceTxt)} Tj ET`);
      });

      cursorY = cardBottomY - rowGap;
    }

    // Adiciona rodapé em todas as páginas e cria objetos de página
    const totalPages = pagesStreams.length;
    const pageIds = [];
    const dateStr = formatDateBR(todayISO());

    pagesStreams.forEach((pg, idx) => {
      pg.cmds.push(`0.902 0.867 0.820 RG 0.8 w ${marginX} 44 m ${(PW - marginX).toFixed(2)} 44 l S`);
      if (showPix && pix) {
        const pixLine = `Chave Pix: ${pix}`;
        const pw = measurePt(pixLine, 8.8, true);
        pg.cmds.push(`0.176 0.165 0.149 rg BT /F2 8.8 Tf ${((PW - pw) / 2).toFixed(2)} 31 Td ${pdfHexString(pixLine)} Tj ET`);
      }
      const footLine = `${atelieName} · Atualizado em ${dateStr}${totalPages > 1 ? ` · Pagina ${idx + 1}/${totalPages}` : ''}`;
      const fw = measurePt(footLine, 8.2, false);
      pg.cmds.push(`0.431 0.400 0.365 rg BT /F1 8.2 Tf ${((PW - fw) / 2).toFixed(2)} ${showPix && pix ? 19 : 26} Td ${pdfHexString(footLine)} Tj ET`);

      const streamBytes = enc(pg.cmds.join('\n'));
      const contentId = addObj(concatUint8Arrays([
        enc(`<< /Length ${streamBytes.length} >>\nstream\n`),
        streamBytes,
        enc('\nendstream')
      ]));

      const xobjEntries = Array.from(pg.xobjIds).map((id) => `/Im${id} ${id} 0 R`).join(' ');
      const resXobj = xobjEntries ? ` /XObject << ${xobjEntries} >>` : '';
      const pageId = addObj(enc(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${resXobj} >> /Contents ${contentId} 0 R >>`
      ));
      pageIds.push(pageId);
    });

    objects[0] = enc('<< /Type /Catalog /Pages 2 0 R >>');
    objects[1] = enc(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);

    // Monta binário final PDF com tabela xref exata
    const pdfHeader = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]);
    const chunks = [pdfHeader];
    let bytePos = pdfHeader.length;
    const offsets = [0];

    for (let idx = 0; idx < objects.length; idx++) {
      offsets.push(bytePos);
      const objHead = enc(`${idx + 1} 0 obj\n`);
      const objFoot = enc('\nendobj\n');
      chunks.push(objHead, objects[idx], objFoot);
      bytePos += objHead.length + objects[idx].length + objFoot.length;
    }

    const xrefPos = bytePos;
    let xrefStr = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      xrefStr += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    xrefStr += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    chunks.push(enc(xrefStr));

    return new Blob(chunks, { type: 'application/pdf' });
  }

  function buildCatalogPdfFilename() {
    const slug = slugStatus(state.settings.atelieName || 'atelie-croche') || 'atelie-croche';
    return `catalogo-${slug}-${todayISO()}.pdf`;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function shareClientCatalogPdf(opts) {
    try {
      showToast('Gerando PDF do catálogo...');
      const pdfBlob = await generateClientCatalogPdfBlob(opts);
      const filename = buildCatalogPdfFilename();
      const pdfFile = new File([pdfBlob], filename, { type: 'application/pdf' });

      if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
        await navigator.share({
          files: [pdfFile],
          title: opts.title,
          text: `Confira o catálogo atualizado de ${state.settings.atelieName || 'Ateliê Crochê'}! 🧶✨`
        });
        showToast('Catálogo PDF compartilhado!');
        return;
      }

      // Fallback para computadores sem compartilhamento nativo de arquivo
      triggerBlobDownload(pdfBlob, filename);
      showToast('PDF baixado! No celular este botão envia direto no WhatsApp.');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error(err);
      showToast('Erro ao compartilhar PDF. Tente baixar o arquivo.');
    }
  }

  async function downloadClientCatalogPdf(opts) {
    try {
      showToast('Gerando PDF do catálogo...');
      const pdfBlob = await generateClientCatalogPdfBlob(opts);
      triggerBlobDownload(pdfBlob, buildCatalogPdfFilename());
      showToast('Catálogo PDF salvo no aparelho!');
    } catch (err) {
      console.error(err);
      showToast('Erro ao gerar o PDF.');
    }
  }

  function openCatalogPdfModal() {
    if (state.models.length === 0) {
      return showToast('Cadastre pelo menos 1 modelo no Catálogo antes de gerar o PDF.');
    }
    const sorted = [...state.models].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const hasLogo = Boolean(state.settings.atelieLogo);

    openModal(`
      <h3 style="margin:0 0 6px;">📄 PDF do Catálogo para Clientes</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        Gera um catálogo elegante só com foto, nome, medidas e preço de venda — sem exibir seus custos ou lucro.
      </p>
      <div class="item-sub" style="background:var(--surface-soft); border-radius:10px; padding:8px 10px; margin-bottom:10px;">
        ${hasLogo
          ? '🏷️ <strong>Logo do ateliê ativo</strong> — aparecerá centralizado no topo do catálogo.'
          : '💡 Dica: você pode adicionar seu logo na aba <strong>Ajustes</strong> para sair no topo do catálogo.'}
      </div>
      <div class="form-grid">
        <div class="form-group full">
          <label for="catPdfTitle">Título do Catálogo</label>
          <input id="catPdfTitle" type="text" value="Catálogo — ${escapeHtml(atelieName)}" />
        </div>
        <div class="form-group full">
          <label for="catPdfSub">Subtítulo / Aviso (opcional)</label>
          <input id="catPdfSub" type="text" value="Peças artesanais feitas à mão sob encomenda · Consulte cores disponíveis" />
        </div>
      </div>

      <label class="checkbox-row">
        <input id="chkCatPdfPhotos" type="checkbox" checked />
        <span>Mostrar fotos dos modelos</span>
      </label>
      ${state.settings.pixKey ? `
        <label class="checkbox-row">
          <input id="chkCatPdfPix" type="checkbox" />
          <span>Incluir Chave Pix no rodapé</span>
        </label>
      ` : ''}

      <div class="item-title" style="margin:8px 0 4px; font-size:0.86rem;">Modelos incluídos (${sorted.length}):</div>
      <div style="max-height:26vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:6px 10px; margin-bottom:12px;">
        ${sorted.map((m) => {
          const ev = evaluateModelPricing(m);
          return `
            <label class="checkbox-row" style="margin:4px 0;">
              <input type="checkbox" class="chk-catpdf-mod" value="${escapeHtml(m.id)}" checked />
              <span style="flex:1;"><strong>${escapeHtml(m.name)}</strong> — ${formatBRL(ev.suggestedUnitPrice)}</span>
            </label>
          `;
        }).join('')}
      </div>

      <button id="btnShareCatPdfWhats" type="button" class="btn btn-sage btn-block" style="margin-bottom:8px;">📤 Compartilhar PDF no WhatsApp</button>
      <div style="display:flex; gap:8px;">
        <button id="btnDownloadCatPdf" type="button" class="btn btn-secondary" style="flex:1;">⬇ Baixar PDF</button>
        <button id="btnGenCatPdf" type="button" class="btn btn-secondary" style="flex:1;">🖨️ Imprimir</button>
      </div>
      <button id="btnCancelCatPdf" type="button" class="btn btn-secondary btn-block" style="margin-top:8px;">Fechar</button>
    `);

    const collectCatOpts = () => {
      const selectedIds = new Set(
        Array.from(document.querySelectorAll('.chk-catpdf-mod:checked')).map((el) => el.value)
      );
      const chosen = sorted.filter((m) => selectedIds.has(m.id));
      if (chosen.length === 0) {
        showToast('Selecione pelo menos 1 modelo.');
        return null;
      }
      return {
        title: document.getElementById('catPdfTitle').value.trim() || `Catálogo — ${atelieName}`,
        sub: document.getElementById('catPdfSub').value.trim(),
        models: chosen,
        showPhotos: document.getElementById('chkCatPdfPhotos').checked,
        showPix: Boolean(document.getElementById('chkCatPdfPix') && document.getElementById('chkCatPdfPix').checked)
      };
    };

    document.getElementById('btnCancelCatPdf').onclick = closeModal;
    document.getElementById('btnShareCatPdfWhats').onclick = async () => {
      const opts = collectCatOpts();
      if (!opts) return;
      closeModal();
      await shareClientCatalogPdf(opts);
    };
    document.getElementById('btnDownloadCatPdf').onclick = async () => {
      const opts = collectCatOpts();
      if (!opts) return;
      closeModal();
      await downloadClientCatalogPdf(opts);
    };
    document.getElementById('btnGenCatPdf').onclick = () => {
      const opts = collectCatOpts();
      if (!opts) return;
      closeModal();
      printClientCatalogPdf(opts);
    };
  }

  function printClientCatalogPdf({ title, sub, models, showPhotos, showPix }) {
    const atelieName = (state.settings.atelieName || 'Ateliê Crochê').trim();
    const contact = (state.settings.atelieContact || '').trim();
    const pix = (state.settings.pixKey || '').trim();
    const logo = state.settings.atelieLogo || '';

    const cardsHtml = models.map((mod) => {
      const ev = evaluateModelPricing(mod);
      const cover = showPhotos && mod.images && mod.images.length > 0 ? mod.images[0].dataUrl : null;
      return `
        <div class="card">
          ${showPhotos ? `
            <div class="thumb">${cover ? `<img src="${cover}" alt="${escapeHtml(mod.name)}" />` : '🧶'}</div>
          ` : ''}
          <div class="meta">
            <div class="name">${escapeHtml(mod.name)}</div>
            ${mod.dimensions ? `<div class="sub">Tamanho: ${escapeHtml(mod.dimensions)}</div>` : ''}
            ${mod.notes ? `<div class="sub">${escapeHtml(mod.notes)}</div>` : ''}
            <div class="price">${formatBRL(ev.suggestedUnitPrice)}</div>
          </div>
        </div>
      `;
    }).join('');

    const htmlDoc = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #2D2A26; padding: 24px; max-width: 780px; margin: 0 auto; }
        .hdr { text-align:center; border-bottom: 2px solid #C26D53; padding-bottom: 14px; margin-bottom: 18px; }
        .hdr-logo { max-height: 76px; max-width: 190px; object-fit: contain; display: block; margin: 0 auto 8px; }
        .hdr h1 { margin: 0; font-size: 24px; color: #A6563E; }
        .hdr p { margin: 5px 0 0; font-size: 13px; color: #6E665D; }
        .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
        .card { display:flex; gap:12px; align-items:center; border: 1px solid #E6DDD1; border-radius: 12px; padding: 10px; background: #FAF7F2; page-break-inside: avoid; }
        .thumb { width: 78px; height: 78px; border-radius: 10px; overflow:hidden; background:#F3EDE4; display:flex; align-items:center; justify-content:center; font-size:28px; flex-shrink:0; border:1px solid #E6DDD1; }
        .thumb img { width:100%; height:100%; object-fit:cover; }
        .meta { min-width:0; flex:1; }
        .name { font-weight:800; font-size:15px; margin-bottom:3px; }
        .sub { font-size:12px; color:#6E665D; margin-bottom:2px; }
        .price { font-size:16px; font-weight:800; color:#3D5B4A; margin-top:5px; }
        .foot { margin-top: 22px; text-align:center; font-size:12px; color:#6E665D; border-top:1px solid #E6DDD1; padding-top:12px; }
      </style>
    </head><body>
      <div class="hdr">
        ${logo ? `<img class="hdr-logo" src="${logo}" alt="Logo ${escapeHtml(atelieName)}" />` : ''}
        <h1>${logo ? '' : '🧶 '}${escapeHtml(title)}</h1>
        ${sub ? `<p>${escapeHtml(sub)}</p>` : ''}
        ${contact ? `<p><strong>${escapeHtml(contact)}</strong></p>` : ''}
      </div>
      <div class="grid">${cardsHtml}</div>
      <div class="foot">
        ${showPix && pix ? `<div><strong>Chave Pix:</strong> ${escapeHtml(pix)}</div>` : ''}
        <div>${escapeHtml(atelieName)} · Valores atualizados em ${formatDateBR(todayISO())}</div>
      </div>
    </body></html>`;

    printHtmlDocument(htmlDoc);
  }

  // =========================================================================
  // 18. BACKUP (DOWNLOAD + WEB SHARE API) & RESTAURAÇÃO (v1 a v5)
  // =========================================================================
  function buildBackupBlob() {
    const payload = {
      app: 'AtelieCrochePWA',
      version: 6,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
      models: state.models,
      clients: state.clients,
      inventory: state.inventory,
      stockMovements: state.stockMovements,
      transactions: state.transactions,
      projects: state.projects
    };
    const dateStr = todayISO();
    const filename = `atelie-croche-backup-${dateStr}.json`;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    return { blob, filename };
  }

  async function markBackupDone() {
    state.settings.lastBackupAt = Date.now();
    state.settings.changesSinceBackup = 0;
    state.bannerDismissed = false;
    await dbPut('settings', state.settings);
    updateBackupBanner();
    if (state.currentView === 'settings') renderSettingsView();
  }

  async function downloadBackup() {
    const { blob, filename } = buildBackupBlob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    await markBackupDone();
    showToast('Backup baixado com sucesso!');
  }

  async function shareBackup() {
    const { blob, filename } = buildBackupBlob();
    try {
      const file = new File([blob], filename, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: 'Backup Ateliê Crochê',
          text: `Backup completo do Ateliê Crochê (${formatDateBR(todayISO())})`,
          files: [file]
        });
        await markBackupDone();
        showToast('Backup compartilhado!');
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
    await downloadBackup();
  }

  function convertV1YarnToInventory(y) {
    const w = Number(y.weightGrams) || 500;
    const p = Number(y.price) || 0;
    const u = w > 0 ? p / w : 0;
    return {
      id: y.id || uid(),
      name: y.name || 'Fio importado',
      category: 'Fio',
      unitType: 'g',
      colorLot: y.colorLot || '',
      minStock: 0,
      supplierUrl: '',
      photo: '',
      lots: [
        {
          id: uid(),
          date: todayISO(),
          initialQty: w,
          remainingQty: w,
          totalPaid: p,
          unitPrice: u,
          regularTotalPaid: p,
          regularUnitPrice: u,
          note: 'Migrado da v1.0',
          createdAt: Date.now()
        }
      ],
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
  }

  async function importBackup(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || !Array.isArray(data.projects)) {
        throw new Error('Arquivo de backup inválido.');
      }

      const normalizeRecords = (arr) => (Array.isArray(arr) ? arr : [])
        .filter((x) => x && typeof x === 'object')
        .map((x) => (x.id ? x : { ...x, id: uid() }));

      const projList = normalizeRecords(data.projects).map((p) => ensureOrderSchema(p));
      const invList = normalizeRecords(
        Array.isArray(data.inventory)
          ? data.inventory
          : (Array.isArray(data.yarns) ? data.yarns.map(convertV1YarnToInventory) : [])
      );
      const txList = normalizeRecords(data.transactions);
      const cliList = normalizeRecords(data.clients);
      const modList = normalizeRecords(data.models);
      const movList = normalizeRecords(data.stockMovements);

      if (!confirm(`Restaurar ${projList.length} pedido(s), ${modList.length} modelo(s), ${cliList.length} cliente(s), ${invList.length} item(ns) no estoque e ${txList.length} lançamento(s)? Isso substituirá os dados atuais deste aparelho.`)) {
        return;
      }

      await dbClear('projects');
      await dbClear('models');
      await dbClear('clients');
      await dbClear('inventory');
      await dbClear('transactions');
      await dbClear('stock_movements');

      for (const proj of projList) await dbPut('projects', proj);
      for (const mod of modList) await dbPut('models', mod);
      for (const cli of cliList) await dbPut('clients', cli);
      for (const inv of invList) await dbPut('inventory', inv);
      for (const tx of txList) await dbPut('transactions', tx);
      for (const mv of movList) await dbPut('stock_movements', mv);

      if (data.settings) {
        const merged = {
          ...DEFAULT_SETTINGS,
          ...data.settings,
          key: 'app_defaults',
          stockMovementsBackfilled: movList.length > 0,
          productCategories: Array.isArray(data.settings.productCategories) && data.settings.productCategories.length > 0
            ? data.settings.productCategories
            : DEFAULT_CATEGORIES,
          messageTemplates: Array.isArray(data.settings.messageTemplates) && data.settings.messageTemplates.length > 0
            ? data.settings.messageTemplates
            : DEFAULT_TEMPLATES,
          salesChannels: Array.isArray(data.settings.salesChannels) && data.settings.salesChannels.length > 0
            ? data.settings.salesChannels
            : DEFAULT_SALES_CHANNELS.map((c) => ({ ...c })),
          fixedCosts: Array.isArray(data.settings.fixedCosts) ? data.settings.fixedCosts : [],
          manualShoppingList: Array.isArray(data.settings.manualShoppingList) ? data.settings.manualShoppingList : []
        };
        await dbPut('settings', merged);
      }

      await loadAllData();
      applyThemeUI(state.settings.darkMode);
      applySalesChannelsUI();
      switchView('projects');
      showToast('Backup restaurado com sucesso!');
    } catch (err) {
      console.error(err);
      showToast('Erro ao ler o arquivo JSON.');
    }
  }

  // =========================================================================
  // 19. EVENT LISTENERS
  // =========================================================================
  function bindEvents() {
    // Navegação inferior
    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });

    // Botão Voltar & Ação do Topo
    document.getElementById('btnBack').addEventListener('click', () => switchView('projects'));
    document.getElementById('btnThemeToggle').addEventListener('click', () => setDarkMode(!state.settings.darkMode));
    document.getElementById('topStatusBadge').addEventListener('click', openQuickStatusModal);
    document.getElementById('btnTopAction').addEventListener('click', () => {
      if (state.currentView === 'projects') {
        if (state.ordersMode === 'catalog') openModelEditorModal();
        else openNewProjectModal();
      } else if (state.currentView === 'clients') openClientModal();
      else if (state.currentView === 'stock') {
        if (state.stockMode === 'shopping') openManualShoppingItemModal();
        else openStockItemModal();
      } else if (state.currentView === 'finance') {
        if (state.financeMode === 'goals') openFixedCostModal();
        else openManualFinanceModal();
      }
    });

    // Banner de Backup
    document.getElementById('btnBannerBackup').addEventListener('click', shareBackup);
    document.getElementById('btnBannerDismiss').addEventListener('click', () => {
      state.bannerDismissed = true;
      updateBackupBanner();
    });

    // Badge flutuante de cronômetro ativo
    document.getElementById('runningIndicator').addEventListener('click', (e) => {
      const id = e.currentTarget.dataset.projectId;
      const itemId = e.currentTarget.dataset.itemId || null;
      if (id) {
        state.currentDetailTab = 'timer';
        switchView('detail', id, itemId);
      }
    });

    // Sub-abas Pedidos | Catálogo
    document.querySelectorAll('#ordersModeTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ordersMode = btn.dataset.ordermode;
        renderProjectsView();
      });
    });

    // Lista de Pedidos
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
    document.getElementById('deadlineAlertBanner').addEventListener('click', (e) => {
      if (e.target.closest('[data-go-agenda]')) {
        state.ordersMode = 'agenda';
        renderProjectsView();
      }
    });

    document.getElementById('projectsList').addEventListener('click', async (e) => {
      const delivBtn = e.target.closest('[data-quick-deliver]');
      if (delivBtn) {
        e.stopPropagation();
        const ord = state.projects.find((p) => p.id === delivBtn.dataset.quickDeliver);
        if (ord) await quickMarkOrderDelivered(ord);
        return;
      }
      const payBtn = e.target.closest('[data-quick-pay-order]');
      if (payBtn) {
        e.stopPropagation();
        const ord = state.projects.find((p) => p.id === payBtn.dataset.quickPayOrder);
        if (ord) openRecordPaymentModal(ord, () => renderProjectsView());
        return;
      }
      const card = e.target.closest('[data-open-project]');
      if (!card) return;
      state.currentDetailTab = 'timer';
      switchView('detail', card.dataset.openProject, null);
    });

    document.querySelectorAll('#agendaDisplayTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.agendaView = btn.dataset.agendaview;
        renderAgendaView();
      });
    });

    document.getElementById('agendaCalendarCard').addEventListener('click', (e) => {
      const navBtn = e.target.closest('[data-cal-nav]');
      if (navBtn) {
        const delta = Number(navBtn.dataset.calNav);
        const dt = new Date(state.calYear, state.calMonth + delta, 1);
        state.calYear = dt.getFullYear();
        state.calMonth = dt.getMonth();
        renderAgendaCalendarView();
        return;
      }
      if (e.target.closest('[data-cal-today]')) {
        const now = new Date();
        state.calYear = now.getFullYear();
        state.calMonth = now.getMonth();
        state.calSelectedDate = todayISO();
        renderAgendaCalendarView();
        return;
      }
      const dayBtn = e.target.closest('[data-cal-day]');
      if (dayBtn) {
        const iso = dayBtn.dataset.calDay;
        state.calSelectedDate = iso;
        const [y, m] = iso.split('-').map(Number);
        state.calYear = y;
        state.calMonth = m - 1;
        renderAgendaCalendarView();
      }
    });

    document.getElementById('agendaCalSelectedDay').addEventListener('click', async (e) => {
      const delivBtn = e.target.closest('[data-quick-deliver]');
      if (delivBtn) {
        const ord = state.projects.find((p) => p.id === delivBtn.dataset.quickDeliver);
        if (ord) await quickMarkOrderDelivered(ord);
        return;
      }
      const openEl = e.target.closest('[data-open-project]');
      if (openEl) {
        state.currentDetailTab = 'timer';
        switchView('detail', openEl.dataset.openProject, null);
      }
    });

    document.getElementById('productionFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-prod-filter]');
      if (!chip) return;
      state.prodFilter = chip.dataset.prodFilter;
      renderProductionView();
    });

    document.getElementById('productionList').addEventListener('click', (e) => {
      const row = e.target.closest('[data-prod-open-order]');
      if (!row) return;
      state.currentDetailTab = 'timer';
      switchView('detail', row.dataset.prodOpenOrder, row.dataset.prodOpenItem || null);
    });

    document.getElementById('btnPrintCatalogPdf').addEventListener('click', openCatalogPdfModal);

    document.getElementById('agendaList').addEventListener('click', async (e) => {
      const delivBtn = e.target.closest('[data-quick-deliver]');
      if (delivBtn) {
        const ord = state.projects.find((p) => p.id === delivBtn.dataset.quickDeliver);
        if (ord) await quickMarkOrderDelivered(ord);
        return;
      }
      const openEl = e.target.closest('[data-open-project]');
      if (openEl) {
        state.currentDetailTab = 'timer';
        switchView('detail', openEl.dataset.openProject, null);
      }
    });

    // Catálogo inline (busca e ações)
    document.getElementById('catalogSearchInput').addEventListener('input', (e) => {
      state.catalogSearch = e.target.value;
      renderCatalogView();
    });
    document.getElementById('catalogList').addEventListener('click', async (e) => {
      const useBtn = e.target.closest('[data-cat-use]');
      if (useBtn) {
        const mod = state.models.find((m) => m.id === useBtn.dataset.catUse);
        if (mod) openUseModelModal(mod);
        return;
      }
      const simBtn = e.target.closest('[data-cat-sim]');
      if (simBtn) {
        const mod = state.models.find((m) => m.id === simBtn.dataset.catSim);
        if (mod) {
          const ev = evaluateModelPricing(mod);
          openChannelSimulatorModal({
            title: `${mod.name} (1 un)`,
            basePrice: ev.suggestedUnitPrice,
            realMaterialsCost: ev.realMaterialsCost,
            hours: ev.hours
          });
        }
        return;
      }
      const editBtn = e.target.closest('[data-cat-edit]');
      if (editBtn) {
        const mod = state.models.find((m) => m.id === editBtn.dataset.catEdit);
        if (mod) openModelEditorModal(mod);
        return;
      }
      const delBtn = e.target.closest('[data-cat-del]');
      if (delBtn) {
        const mod = state.models.find((m) => m.id === delBtn.dataset.catDel);
        if (!mod || !confirm(`Excluir "${mod.name}" do Catálogo? Pedidos já criados não serão afetados.`)) return;
        await dbDelete('models', mod.id);
        state.models = state.models.filter((m) => m.id !== mod.id);
        await markDataChanged();
        renderProjectsView();
        showToast('Modelo excluído do Catálogo.');
      }
    });

    // Barra de Peças dentro do Pedido (#orderItemsBar)
    document.getElementById('orderItemsBar').addEventListener('click', (e) => {
      const order = getCurrentProject();
      if (!order) return;
      const addBtn = e.target.closest('[data-add-order-item]');
      if (addBtn) {
        openAddItemToOrderModal(order);
        return;
      }
      const selBtn = e.target.closest('[data-select-item]');
      if (selBtn) {
        state.currentItemId = selBtn.dataset.selectItem;
        renderDetail();
      }
    });

    // Subtabs do Detalhe
    document.querySelectorAll('#detailTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => switchDetailTab(btn.dataset.tab));
    });

    // Cronômetro & Contador (Peça selecionada)
    document.getElementById('btnTimerToggle').addEventListener('click', toggleTimer);
    document.getElementById('btnManualTime').addEventListener('click', openManualTimeModal);
    document.getElementById('btnWakeLock').addEventListener('click', toggleWakeLock);
    document.getElementById('btnOpenYarnCalcTimer').addEventListener('click', openYarnCalculatorModal);
    document.getElementById('btnOpenYarnCalcMat').addEventListener('click', openYarnCalculatorModal);

    document.getElementById('btnOpenChannelSim').addEventListener('click', () => {
      const order = getCurrentProject();
      if (!order) return;
      const c = calculatePricing(order);
      openChannelSimulatorModal({
        title: order.name,
        basePrice: c.finalPrice,
        realMaterialsCost: c.realMaterialsCost,
        hours: c.hours
      });
    });

    document.getElementById('btnPrintOrderPdf').addEventListener('click', () => {
      const order = getCurrentProject();
      if (order) printOrderPdf(order);
    });
    document.getElementById('btnPrintReceipt58').addEventListener('click', () => {
      const order = getCurrentProject();
      if (order) openReceipt58Modal(order);
    });

    // Checklist interativo na aba Receita
    document.getElementById('btnAddChecklistItem').addEventListener('click', addChecklistItem);
    document.getElementById('inpChecklistItem').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addChecklistItem();
      }
    });
    document.getElementById('btnImportRecipeToChecklist').addEventListener('click', importRecipeLinesToChecklist);
    document.getElementById('btnClearDoneChecklist').addEventListener('click', async () => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      const before = (item.checklist || []).length;
      item.checklist = (item.checklist || []).filter((s) => !s.done);
      if (item.checklist.length === before) return showToast('Nenhuma etapa marcada para limpar.');
      await saveProject(order, false);
      renderChecklist(item);
      showToast('Etapas concluídas removidas!');
    });
    document.getElementById('checklistItemsList').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      const delBtn = e.target.closest('[data-del-step]');
      if (delBtn) {
        item.checklist = (item.checklist || []).filter((s) => s.id !== delBtn.dataset.delStep);
        await saveProject(order, false);
        renderChecklist(item);
        return;
      }
      const txtEl = e.target.closest('[data-chk-step-txt]');
      if (txtEl) {
        const st = (item.checklist || []).find((s) => s.id === txtEl.dataset.chkStepTxt);
        if (st) {
          st.done = !st.done;
          await saveProject(order, false);
          renderChecklist(item);
        }
      }
    });
    document.getElementById('checklistItemsList').addEventListener('change', async (e) => {
      const chk = e.target.closest('[data-chk-step]');
      if (!chk) return;
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      const st = (item.checklist || []).find((s) => s.id === chk.dataset.chkStep);
      if (st) {
        st.done = chk.checked;
        await saveProject(order, false);
        renderChecklist(item);
      }
    });

    const updateCounter = async (delta, reset = false) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      item.rowCounter = reset ? 0 : Math.max(0, (item.rowCounter || 0) + delta);
      await saveProject(order, false);
      document.getElementById('counterValue').textContent = item.rowCounter;
    };
    document.getElementById('btnCounterPlus').addEventListener('click', () => updateCounter(1));
    document.getElementById('btnCounterMinus').addEventListener('click', () => updateCounter(-1));
    document.getElementById('btnResetCounter').addEventListener('click', () => {
      if (confirm('Zerar contador de carreiras desta peça?')) updateCounter(0, true);
    });

    document.getElementById('sessionsList').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;

      const editBtn = e.target.closest('[data-edit-session]');
      if (editBtn) {
        const ses = (item.sessions || []).find((s) => s.id === editBtn.dataset.editSession);
        if (ses) openEditSessionModal(order, item, ses);
        return;
      }
      const btn = e.target.closest('[data-del-session]');
      if (!btn || !confirm('Remover esta sessão do histórico?')) return;
      item.sessions = (item.sessions || []).filter((s) => s.id !== btn.dataset.delSession);
      await saveProject(order);
      updateItemContextBanners(order, item);
      updateTimerDisplay();
      renderSessionsList(item);
      renderPricingTab();
    });

    // Materiais (Peça selecionada + ações do Pedido)
    document.getElementById('btnPickFromStock').addEventListener('click', openStockPickerModal);
    document.getElementById('btnClearStockPick').addEventListener('click', () => {
      state.selectedStockItemId = null;
      renderSelectedStockBox();
    });
    document.getElementById('selStockUseQty').addEventListener('input', updateStockUsePreview);
    document.getElementById('btnConfirmStockMat').addEventListener('click', () => withButtonLock('btnConfirmStockMat', confirmStockMaterialToProject));

    document.getElementById('matMode').addEventListener('change', () => {
      const mode = document.getElementById('matMode').value;
      document.getElementById('matWeightFields').classList.toggle('hidden', mode !== 'weight');
      document.getElementById('matUnitFields').classList.toggle('hidden', mode !== 'unit');
      updateManualFinHint();
    });
    ['matPackWeight', 'matPackPrice', 'matUsedGrams', 'matQty', 'matUnitPrice'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateManualFinHint);
    });
    ['chkManualLaunchFin', 'chkManualSaveStock'].forEach((id) => {
      document.getElementById(id).addEventListener('change', updateManualFinHint);
    });

    document.getElementById('btnAddManualMaterial').addEventListener('click', () => withButtonLock('btnAddManualMaterial', addManualMaterialToProject));

    document.getElementById('pendingDeductBanner').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      if (!order) return;
      if (e.target.closest('[data-deduct-all-pending]')) {
        await deductAllPendingMaterials(order);
      } else if (e.target.closest('[data-revert-all-deducted]')) {
        await revertAllDeductedMaterials(order, false, 'Estorno manual no pedido');
      }
    });

    document.getElementById('materialsList').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;

      const editMatBtn = e.target.closest('[data-edit-mat]');
      if (editMatBtn) {
        const mat = (item.materials || []).find((m) => m.id === editMatBtn.dataset.editMat);
        if (mat) openEditMaterialModal(order, item, mat);
        return;
      }

      const deductBtn = e.target.closest('[data-deduct-mat]');
      if (deductBtn) {
        const mat = (item.materials || []).find((m) => m.id === deductBtn.dataset.deductMat);
        if (mat) await deductSingleMaterial(order, item, mat);
        return;
      }

      const promoteBtn = e.target.closest('[data-promote-mat]');
      if (promoteBtn) {
        const mat = (item.materials || []).find((m) => m.id === promoteBtn.dataset.promoteMat);
        if (mat) openPromoteMaterialToStockModal(order, item, mat);
        return;
      }

      const finBtn = e.target.closest('[data-fin-mat]');
      if (finBtn) {
        const mat = (item.materials || []).find((m) => m.id === finBtn.dataset.finMat);
        if (mat) await launchExistingAvulsoToFinance(order, item, mat);
        return;
      }

      const btn = e.target.closest('[data-del-mat]');
      if (!btn) return;
      const mat = (item.materials || []).find((m) => m.id === btn.dataset.delMat);
      if (!mat) return;

      const restored = await restoreStockFromMaterial(mat, {
        projectId: order.id,
        projectName: order.name,
        itemId: item.id,
        itemName: item.name,
        note: 'Material removido da peça'
      });
      let removedFin = false;
      if (!mat.stockItemId && mat.financeTxId) {
        await dbDelete('transactions', mat.financeTxId);
        state.transactions = state.transactions.filter((t) => t.id !== mat.financeTxId);
        removedFin = true;
      }
      item.materials = (item.materials || []).filter((m) => m.id !== mat.id);
      await saveProject(order);
      renderMaterialsTab();
      renderPricingTab();
      if (restored) showToast('Material removido e devolvido ao estoque!');
      else if (removedFin) showToast('Material removido da peça e do Financeiro!');
      else showToast('Material removido.');
    });

    ['matReajusteAlert', 'priceReajusteAlert'].forEach((id) => {
      document.getElementById(id).addEventListener('click', (e) => {
        if (e.target.closest('[data-apply-replacement]')) {
          applyReplacementPricesToProject();
        }
      });
    });

    // Quantidade por peça na aba Preço + botões +Peça e Salvar no Catálogo
    document.getElementById('btnAddItemFromPricing').addEventListener('click', () => {
      const order = getCurrentProject();
      if (order) openAddItemToOrderModal(order);
    });
    document.getElementById('btnSaveModelFromPricing').addEventListener('click', () => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (order && item) openSaveModelModal(order, item);
    });
    document.getElementById('btnSaveModelFromSpec').addEventListener('click', () => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (order && item) openSaveModelModal(order, item);
    });
    document.getElementById('btnRemoveActiveItem').addEventListener('click', () => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (order && item) removeItemFromOrder(order, item);
    });
    document.getElementById('btnMergeOrder').addEventListener('click', () => {
      const order = getCurrentProject();
      if (order) openAddItemToOrderModal(order, 'merge');
    });

    document.getElementById('orderItemsPricingList').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      if (!order) return;

      const decBtn = e.target.closest('[data-item-qty-dec]');
      if (decBtn) {
        const it = getOrderItems(order).find((x) => x.id === decBtn.dataset.itemQtyDec);
        if (it && getItemQuantity(it) > 1) {
          state.currentItemId = it.id;
          await updateItemQuantity(order, it, getItemQuantity(it) - 1);
        }
        return;
      }

      const incBtn = e.target.closest('[data-item-qty-inc]');
      if (incBtn) {
        const it = getOrderItems(order).find((x) => x.id === incBtn.dataset.itemQtyInc);
        if (it) {
          state.currentItemId = it.id;
          await updateItemQuantity(order, it, getItemQuantity(it) + 1);
        }
        return;
      }

      const editPriceBtn = e.target.closest('[data-edit-item-price]');
      if (editPriceBtn) {
        const it = getOrderItems(order).find((x) => x.id === editPriceBtn.dataset.editItemPrice);
        if (it) {
          state.currentItemId = it.id;
          openEditItemPriceModal(order, it);
        }
        return;
      }

      const focusEl = e.target.closest('[data-focus-item]');
      if (focusEl) {
        state.currentItemId = focusEl.dataset.focusItem;
        renderOrderItemsBar(order);
        updateItemContextBanners(order, getCurrentItem(order));
        renderPricingHeroOnly();
      }
    });

    document.getElementById('orderItemsPricingList').addEventListener('change', async (e) => {
      const inp = e.target.closest('[data-item-qty-inp]');
      if (!inp) return;
      const order = getCurrentProject();
      if (!order) return;
      const it = getOrderItems(order).find((x) => x.id === inp.dataset.itemQtyInp);
      if (!it) return;
      const val = Math.max(1, Math.floor(Number(inp.value) || 1));
      inp.value = val;
      state.currentItemId = it.id;
      await updateItemQuantity(order, it, val);
    });

    document.getElementById('chkTimePerUnit').addEventListener('change', async (e) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      item.timeMode = e.target.checked ? 'unit' : 'total';
      await saveProject(order, false);
      renderPricingTab();
    });

    // Vínculo de Cliente na Ficha do Pedido
    document.getElementById('specClientId').addEventListener('change', async (e) => {
      const order = getCurrentProject();
      if (!order) return;
      const cid = e.target.value;
      order.clientId = cid;
      const linked = getClientById(cid);
      if (linked) {
        order.clientName = linked.name;
        order.clientPhone = linked.phone || '';
        document.getElementById('specClientName').value = order.clientName;
        document.getElementById('specClientPhone').value = order.clientPhone;
      }
      await saveProject(order);
      populateSpecClientSelect(order);
      refreshQuotePreview();
    });

    document.getElementById('btnQuickAddClientSpec').addEventListener('click', () => {
      const order = getCurrentProject();
      if (!order) return;
      openClientModal(null, async (saved) => {
        order.clientId = saved.id;
        order.clientName = saved.name;
        order.clientPhone = saved.phone || '';
        document.getElementById('specClientName').value = order.clientName;
        document.getElementById('specClientPhone').value = order.clientPhone;
        await saveProject(order);
        populateSpecClientSelect(order);
      });
    });

    // Desconto (%) <-> Valor final fechado (bidirecional)
    document.getElementById('inpDiscountPercent').addEventListener('input', async (e) => {
      const order = getCurrentProject();
      if (!order) return;
      const raw = e.target.value;
      const val = Number(raw);
      if (raw === '' || isNaN(val) || val <= 0) {
        order.discountMode = '';
        order.discountPercent = 0;
        order.salePriceOverride = 0;
      } else {
        order.discountMode = 'percent';
        order.discountPercent = Math.min(100, Math.max(0, val));
        order.salePriceOverride = 0;
      }
      await saveProject(order, false);
      syncPricingDiscountInputs(order, 'discount');
      renderPricingHeroOnly();
      renderBalanceDueRow(order);
      refreshQuotePreview();
    });

    document.getElementById('inpSalePriceOverride').addEventListener('input', async (e) => {
      const order = getCurrentProject();
      if (!order) return;
      const raw = e.target.value;
      const val = Number(raw);
      if (raw === '' || isNaN(val) || val <= 0) {
        order.discountMode = '';
        order.salePriceOverride = 0;
        order.discountPercent = 0;
      } else {
        order.discountMode = 'fixed';
        order.salePriceOverride = val;
        const cTmp = calculatePricing(order);
        order.discountPercent = cTmp.effectiveDiscountPct > 0.05 ? Number(cTmp.effectiveDiscountPct.toFixed(1)) : 0;
      }
      await saveProject(order, false);
      syncPricingDiscountInputs(order, 'override');
      renderPricingHeroOnly();
      renderBalanceDueRow(order);
      refreshQuotePreview();
    });

    document.getElementById('btnResetPriceOverride').addEventListener('click', async () => {
      const order = getCurrentProject();
      if (!order) return;
      order.discountMode = '';
      order.salePriceOverride = 0;
      order.discountPercent = 0;
      await saveProject(order, false);
      renderPricingTab();
      showToast('Voltando ao preço sugerido.');
    });

    // Auto-salvamento dos campos do PEDIDO
    const orderFieldBindings = [
      ['inpHourlyRate', 'hourlyRate', Number],
      ['inpOverhead', 'overheadPercent', Number],
      ['inpProfitMargin', 'profitMargin', Number],
      ['inpSalesFee', 'salesFeePercent', Number],
      ['specName', 'name', String],
      ['specStatus', 'status', String],
      ['specDueDate', 'dueDate', String],
      ['specClientName', 'clientName', String],
      ['specClientPhone', 'clientPhone', String]
    ];

    orderFieldBindings.forEach(([elId, prop, caster]) => {
      const el = document.getElementById(elId);
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, async () => {
        const order = getCurrentProject();
        if (!order) return;
        if (prop === 'status') {
          await handleProjectStatusChange(order, el.value);
          return;
        }
        order[prop] = caster === Number ? (Number(el.value) || 0) : el.value;
        if (prop === 'name') {
          document.getElementById('topTitle').textContent = order.name || 'Sem nome';
          // Se só existe 1 peça e tinha o mesmo nome, mantém sincronizado se estiver vazio
        }
        await saveProject(order, false);

        if (['hourlyRate', 'overheadPercent', 'profitMargin', 'salesFeePercent'].includes(prop)) {
          syncPricingDiscountInputs(order);
          renderPricingHeroOnly();
          renderBalanceDueRow(order);
          refreshQuotePreview();
        }
      });
    });

    // Auto-salvamento dos campos da PEÇA SELECIONADA
    const itemFieldBindings = [
      ['specItemName', 'name', String],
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

    itemFieldBindings.forEach(([elId, prop, caster]) => {
      const el = document.getElementById(elId);
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, async () => {
        const order = getCurrentProject();
        const item = getCurrentItem(order);
        if (!order || !item) return;
        item[prop] = caster === Number ? (Number(el.value) || 0) : el.value;
        if (prop === 'careInstructions') {
          order.careInstructions = el.value;
        }
        if (prop === 'name') {
          renderOrderItemsBar(order);
          updateItemContextBanners(order, item);
          if (getOrderItems(order).length === 1) {
            order.name = item.name || order.name;
            document.getElementById('specName').value = order.name;
            document.getElementById('topTitle').textContent = order.name || 'Pedido';
          }
        }
        await saveProject(order, false);
      });
    });

    // Pagamentos no Pedido
    document.getElementById('btnRecordPayment').addEventListener('click', () => openRecordPaymentModal());
    document.getElementById('projectPaymentsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-proj-tx]');
      if (!btn) return;
      const tx = state.transactions.find((t) => t.id === btn.dataset.delProjTx);
      const isCredit = Boolean(tx && tx.type === 'credito_usado');
      const confirmMsg = isCredit
        ? 'Remover este abatimento e devolver o saldo de crédito para a ficha da cliente?'
        : 'Remover este pagamento do histórico e do Financeiro?';
      if (!confirm(confirmMsg)) return;

      const order = getCurrentProject();
      await dbDelete('transactions', btn.dataset.delProjTx);
      state.transactions = state.transactions.filter((t) => t.id !== btn.dataset.delProjTx);

      if (isCredit && tx.clientId) {
        const cli = getClientById(tx.clientId);
        if (cli) {
          cli.creditBalance = Number(((Number(cli.creditBalance) || 0) + (Number(tx.amount) || 0)).toFixed(2));
          await saveClient(cli, false);
        }
      }

      if (order) {
        order.depositPaid = getProjectPaidTotal(order);
        await saveProject(order);
      }
      renderPricingTab();
      showToast(isCredit ? 'Abatimento removido e crédito devolvido à cliente!' : 'Pagamento removido.');
    });

    // Mensagens Padrão
    document.getElementById('btnGoTemplates').addEventListener('click', () => switchView('settings'));
    document.querySelectorAll('#msgTypeTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.msgType = btn.dataset.msgtype;
        populateTemplateSelector();
        refreshQuotePreview();
      });
    });
    document.getElementById('selMsgTemplate').addEventListener('change', (e) => {
      state.selectedTemplateId = e.target.value;
      refreshQuotePreview();
    });
    document.getElementById('chkIncludeCare').addEventListener('change', refreshQuotePreview);

    document.getElementById('btnCopyQuote').addEventListener('click', async () => {
      const text = document.getElementById('quotePreview').value;
      try {
        await navigator.clipboard.writeText(text);
        showToast('Mensagem copiada!');
      } catch {
        document.getElementById('quotePreview').select();
        document.execCommand('copy');
        showToast('Mensagem copiada!');
      }
    });

    document.getElementById('btnSendWhats').addEventListener('click', () => {
      const order = getCurrentProject();
      const linked = order ? getClientById(order.clientId) : null;
      const phone = (order && order.clientPhone) || (linked && linked.phone) || '';
      window.open(buildWhatsUrl(phone, document.getElementById('quotePreview').value), '_blank');
    });

    // Receita & Fotos (da peça selecionada)
    document.getElementById('btnOpenRecipeUrl').addEventListener('click', () => {
      const url = normalizeUrl(document.getElementById('recipeUrl').value);
      if (!url) return showToast('Cole um link primeiro.');
      window.open(url, '_blank');
    });

    document.getElementById('photoInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;
      try {
        showToast('Comprimindo foto...');
        const dataUrl = await compressImage(file, 1000, 0.72);
        const label = document.getElementById('photoCategory').value;
        item.images = item.images || [];
        item.images.push({ id: uid(), label, dataUrl });
        await saveProject(order);
        renderGallery(item);
        showToast('Foto adicionada!');
      } catch {
        showToast('Não foi possível carregar a imagem.');
      }
    });

    document.getElementById('galleryGrid').addEventListener('click', async (e) => {
      const order = getCurrentProject();
      const item = getCurrentItem(order);
      if (!order || !item) return;

      const delBtn = e.target.closest('[data-del-img]');
      if (delBtn) {
        if (!confirm('Excluir esta foto?')) return;
        item.images = (item.images || []).filter((i) => i.id !== delBtn.dataset.delImg);
        await saveProject(order);
        renderGallery(item);
        return;
      }

      const coverBtn = e.target.closest('[data-cover-img]');
      if (coverBtn) {
        const idx = (item.images || []).findIndex((i) => i.id === coverBtn.dataset.coverImg);
        if (idx > 0) {
          const [chosen] = item.images.splice(idx, 1);
          item.images.unshift(chosen);
          await saveProject(order);
          renderGallery(item);
          showToast('Foto definida como capa!');
        }
        return;
      }

      const viewImg = e.target.closest('[data-view-img]');
      if (viewImg) {
        const img = (item.images || []).find((i) => i.id === viewImg.dataset.viewImg);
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

    // Duplicar & Excluir Pedido
    document.getElementById('btnDuplicateProject').addEventListener('click', async () => {
      const order = getCurrentProject();
      if (!order) return;
      const copy = JSON.parse(JSON.stringify(order));
      copy.id = uid();
      copy.name = `${order.name} (Cópia)`;
      copy.status = 'Em orçamento';
      copy.depositPaid = 0;
      copy.depositMigrated = true;
      copy.salePriceOverride = 0;
      copy.discountPercent = 0;
      copy.discountMode = '';
      copy.items = getOrderItems(copy).map((it) => ({
        ...it,
        id: uid(),
        sessions: [],
        activeSessionStart: null,
        rowCounter: 0,
        materials: (it.materials || []).map((m) => ({
          ...m,
          id: uid(),
          deductedFromStock: false,
          deductedQty: 0,
          shortfallQty: getMaterialTotalQty(m, it),
          allocations: [],
          financeTxId: ''
        }))
      }));
      copy.createdAt = Date.now();
      copy.updatedAt = Date.now();
      await saveProject(copy);
      switchView('detail', copy.id, copy.items[0].id);
      showToast('Pedido duplicado!');
    });

    document.getElementById('btnDeleteProject').addEventListener('click', async () => {
      const order = getCurrentProject();
      if (!order) return;
      const deductedMats = getDeductedStockMaterials(order);
      const linkedTxs = state.transactions.filter((t) => t.projectId === order.id);

      if (deductedMats.length === 0 && linkedTxs.length === 0) {
        if (!confirm(`Excluir definitivamente o pedido "${order.name}"?`)) return;
        await dbDelete('projects', order.id);
        state.projects = state.projects.filter((item) => item.id !== order.id);
        await markDataChanged();
        switchView('projects');
        showToast('Pedido excluído.');
        return;
      }

      openModal(`
        <h3 style="margin:0 0 8px;">Excluir "${escapeHtml(order.name)}"?</h3>
        <p class="item-sub" style="margin:0 0 12px;">
          Este pedido possui registros vinculados no Estoque e/ou Financeiro. Escolha como deseja tratar antes de excluir:
        </p>
        ${deductedMats.length > 0 ? `
          <label class="checkbox-row">
            <input id="chkDelProjRestoreStk" type="checkbox" checked />
            <span>Devolver ${deductedMats.length} ${deductedMats.length === 1 ? 'material baixado' : 'materiais baixados'} ao Estoque</span>
          </label>
        ` : ''}
        ${linkedTxs.length > 0 ? `
          <label class="checkbox-row">
            <input id="chkDelProjRemoveFin" type="checkbox" checked />
            <span>Remover ${linkedTxs.length} ${linkedTxs.length === 1 ? 'lançamento vinculado' : 'lançamentos vinculados'} do Financeiro (estornando créditos à cliente)</span>
          </label>
        ` : ''}
        <div style="display:flex; gap:8px; margin-top:12px;">
          <button id="btnCancelDelProj" class="btn btn-secondary" style="flex:1;">Cancelar</button>
          <button id="btnConfirmDelProj" class="btn btn-danger" style="flex:1;">Excluir Pedido</button>
        </div>
      `);

      document.getElementById('btnCancelDelProj').onclick = closeModal;
      document.getElementById('btnConfirmDelProj').onclick = async () => {
        const restoreStk = deductedMats.length > 0 && document.getElementById('chkDelProjRestoreStk').checked;
        const removeFin = linkedTxs.length > 0 && document.getElementById('chkDelProjRemoveFin').checked;

        if (restoreStk) {
          for (const { item, mat } of deductedMats) {
            await restoreStockFromMaterial(mat, {
              projectId: order.id,
              projectName: order.name,
              itemId: item.id,
              itemName: item.name,
              note: 'Pedido excluído'
            });
          }
        }
        if (removeFin) {
          for (const tx of linkedTxs) {
            if (tx.type === 'credito_usado' && tx.clientId) {
              const cli = getClientById(tx.clientId);
              if (cli) {
                cli.creditBalance = Number(((Number(cli.creditBalance) || 0) + (Number(tx.amount) || 0)).toFixed(2));
                await saveClient(cli, false);
              }
            }
            await dbDelete('transactions', tx.id);
          }
          const delIds = new Set(linkedTxs.map((t) => t.id));
          state.transactions = state.transactions.filter((t) => !delIds.has(t.id));
        }

        await dbDelete('projects', order.id);
        state.projects = state.projects.filter((item) => item.id !== order.id);
        await markDataChanged();
        closeModal();
        switchView('projects');
        showToast('Pedido excluído com limpeza dos vínculos!');
      };
    });

    // Aba Clientes
    document.getElementById('clientSearchInput').addEventListener('input', (e) => {
      state.clientSearch = e.target.value;
      renderClientsView();
    });
    document.getElementById('clientFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-client-filter]');
      if (!chip) return;
      state.clientFilter = chip.dataset.clientFilter;
      renderClientsView();
    });
    document.getElementById('clientsList').addEventListener('click', (e) => {
      const viewBtn = e.target.closest('[data-view-client]');
      if (viewBtn) {
        const cli = getClientById(viewBtn.dataset.viewClient);
        if (cli) openClientDetailModal(cli);
        return;
      }
      const editBtn = e.target.closest('[data-edit-client]');
      if (editBtn) {
        const cli = getClientById(editBtn.dataset.editClient);
        if (cli) openClientModal(cli);
        return;
      }
      const newProjBtn = e.target.closest('[data-newproj-client]');
      if (newProjBtn) {
        openNewProjectModal(newProjBtn.dataset.newprojClient);
      }
    });

    // Aba Estoque (Sub-abas Produtos | Histórico de Baixas)
    document.querySelectorAll('#stockModeTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.stockMode = btn.dataset.stockmode;
        renderStockView();
      });
    });

    document.getElementById('stockSearchInput').addEventListener('input', (e) => {
      state.stockSearch = e.target.value;
      renderStockView();
    });
    document.getElementById('stockFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-stock-filter]');
      if (!chip) return;
      state.stockFilter = chip.dataset.stockFilter;
      renderStockView();
    });
    document.getElementById('stockList').addEventListener('click', (e) => {
      const restockBtn = e.target.closest('[data-restock]');
      if (restockBtn) {
        const item = state.inventory.find((i) => i.id === restockBtn.dataset.restock);
        if (item) openRestockModal(item);
        return;
      }
      const lotsBtn = e.target.closest('[data-lots]');
      if (lotsBtn) {
        const item = state.inventory.find((i) => i.id === lotsBtn.dataset.lots);
        if (item) openLotsHistoryModal(item, 'lots');
        return;
      }
      const editBtn = e.target.closest('[data-edit-stock]');
      if (editBtn) {
        const item = state.inventory.find((i) => i.id === editBtn.dataset.editStock);
        if (item) openStockItemModal(item);
        return;
      }
      const zoomBtn = e.target.closest('[data-zoom-stock]');
      if (zoomBtn) {
        const item = state.inventory.find((i) => i.id === zoomBtn.dataset.zoomStock);
        if (item && item.photo) {
          openModal(`
            <div style="text-align:center;">
              <img src="${item.photo}" class="lightbox-img" alt="${escapeHtml(item.name)}" />
              <div style="margin-top:10px; display:flex; justify-content:space-between; align-items:center;">
                <strong>${escapeHtml(item.name)}</strong>
                <button id="btnCloseStkZoom" class="btn btn-secondary btn-sm">Fechar</button>
              </div>
            </div>
          `);
          document.getElementById('btnCloseStkZoom').onclick = closeModal;
        }
      }
    });

    // Lista de Compras Automática (Estoque -> Compras)
    document.getElementById('btnAddManualShopItem').addEventListener('click', openManualShoppingItemModal);
    document.getElementById('btnCopyShoppingList').addEventListener('click', async () => {
      const txt = buildShoppingListText();
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Lista de compras copiada!');
      } catch {
        showToast('Não foi possível copiar.');
      }
    });
    document.getElementById('btnWhatsShoppingList').addEventListener('click', () => {
      window.open(buildWhatsUrl('', buildShoppingListText()), '_blank');
    });
    document.getElementById('shoppingList').addEventListener('click', async (e) => {
      const restockBtn = e.target.closest('[data-shop-restock]');
      if (restockBtn) {
        const stk = state.inventory.find((i) => i.id === restockBtn.dataset.shopRestock);
        if (stk) openRestockModal(stk);
        return;
      }
      const delMan = e.target.closest('[data-del-shopman]');
      if (delMan) {
        state.settings.manualShoppingList = (state.settings.manualShoppingList || []).filter((x) => x.id !== delMan.dataset.delShopman);
        await dbPut('settings', state.settings);
        renderStockView();
        return;
      }
      const txtMan = e.target.closest('[data-toggle-shopman-txt]');
      if (txtMan) {
        const it = (state.settings.manualShoppingList || []).find((x) => x.id === txtMan.dataset.toggleShopmanTxt);
        if (it) {
          it.checked = !it.checked;
          await dbPut('settings', state.settings);
          renderStockView();
        }
      }
    });
    document.getElementById('shoppingList').addEventListener('change', async (e) => {
      const chk = e.target.closest('[data-toggle-shopman]');
      if (!chk) return;
      const it = (state.settings.manualShoppingList || []).find((x) => x.id === chk.dataset.toggleShopman);
      if (it) {
        it.checked = chk.checked;
        await dbPut('settings', state.settings);
        renderStockView();
      }
    });

    // Histórico de Baixas (busca, filtros, salto para pedido, apagar log)
    document.getElementById('stockHistSearchInput').addEventListener('input', (e) => {
      state.stockHistSearch = e.target.value;
      renderStockHistoryView();
    });
    document.getElementById('stockHistFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-stockhist-filter]');
      if (!chip) return;
      state.stockHistFilter = chip.dataset.stockhistFilter;
      renderStockHistoryView();
    });
    document.getElementById('stockHistoryList').addEventListener('click', async (e) => {
      const jumpBtn = e.target.closest('[data-jump-mv-order]');
      if (jumpBtn) {
        state.currentDetailTab = 'materials';
        switchView('detail', jumpBtn.dataset.jumpMvOrder, jumpBtn.dataset.jumpMvItem || null);
        return;
      }
      const delBtn = e.target.closest('[data-del-mv]');
      if (delBtn) {
        if (!confirm('Apagar apenas este registro do histórico? (Não altera o saldo do estoque.)')) return;
        await dbDelete('stock_movements', delBtn.dataset.delMv);
        state.stockMovements = state.stockMovements.filter((m) => m.id !== delBtn.dataset.delMv);
        renderStockView();
        showToast('Registro apagado do histórico.');
      }
    });

    // Aba Financeiro (Sub-abas Resumo | A Receber | Metas & Fixos)
    document.querySelectorAll('#financeModeTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.financeMode = btn.dataset.finmode;
        renderFinanceView();
      });
    });

    document.getElementById('btnPrintFinPdf').addEventListener('click', printFinanceReportPdf);
    document.getElementById('btnExportFinCsvQuick').addEventListener('click', () => exportCsvFinance(true));

    document.getElementById('receivablesFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-rec-filter]');
      if (!chip) return;
      state.receivablesFilter = chip.dataset.recFilter;
      renderFinanceReceivablesView();
    });
    document.getElementById('receivablesList').addEventListener('click', (e) => {
      const payBtn = e.target.closest('[data-rec-pay]');
      if (payBtn) {
        const ord = state.projects.find((p) => p.id === payBtn.dataset.recPay);
        if (ord) openRecordPaymentModal(ord, () => renderFinanceView());
        return;
      }
      const whatsBtn = e.target.closest('[data-rec-whats]');
      if (whatsBtn) {
        const ord = state.projects.find((p) => p.id === whatsBtn.dataset.recWhats);
        if (ord) sendQuickChargeWhats(ord);
        return;
      }
      const openBtn = e.target.closest('[data-rec-open]');
      if (openBtn) {
        state.currentDetailTab = 'pricing';
        switchView('detail', openBtn.dataset.recOpen, null);
      }
    });

    document.getElementById('btnSaveMonthlyGoal').addEventListener('click', async () => {
      const val = Math.max(0, Number(document.getElementById('inpMonthlyGoal').value) || 0);
      state.settings.monthlyRevenueGoal = val;
      await dbPut('settings', state.settings);
      await markDataChanged();
      renderFinanceGoalsView();
      showToast('Meta mensal salva!');
    });
    document.getElementById('btnAddFixedCost').addEventListener('click', () => openFixedCostModal());
    document.getElementById('btnPostFixedCostsMonth').addEventListener('click', () => withButtonLock('btnPostFixedCostsMonth', postFixedCostsForCurrentMonth));
    document.getElementById('fixedCostsList').addEventListener('click', async (e) => {
      const edBtn = e.target.closest('[data-edit-fc]');
      if (edBtn) {
        const fc = (state.settings.fixedCosts || []).find((x) => x.id === edBtn.dataset.editFc);
        if (fc) openFixedCostModal(fc);
        return;
      }
      const delBtn = e.target.closest('[data-del-fc]');
      if (delBtn) {
        if (!confirm('Remover este custo fixo mensal?')) return;
        state.settings.fixedCosts = (state.settings.fixedCosts || []).filter((x) => x.id !== delBtn.dataset.delFc);
        await dbPut('settings', state.settings);
        await markDataChanged();
        renderFinanceGoalsView();
        showToast('Custo fixo removido.');
      }
    });

    document.getElementById('finRankingSortChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-rank-sort]');
      if (!chip) return;
      state.finRankingSort = chip.dataset.rankSort;
      renderProfitRanking();
    });

    document.getElementById('finPeriodChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-fin-period]');
      if (!chip) return;
      state.finPeriod = chip.dataset.finPeriod;
      renderFinanceView();
    });
    document.getElementById('finTypeChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-fin-txfilter]');
      if (!chip) return;
      state.finTxFilter = chip.dataset.finTxfilter;
      renderFinanceView();
    });
    document.getElementById('finTxList').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-tx]');
      if (editBtn) {
        const tx = state.transactions.find((t) => t.id === editBtn.dataset.editTx);
        if (tx) openEditTransactionModal(tx);
        return;
      }
      const btn = e.target.closest('[data-del-tx]');
      if (!btn) return;
      const tx = state.transactions.find((t) => t.id === btn.dataset.delTx);
      if (!tx) return;
      const isCredit = tx.type === 'credito_usado';
      const isAdvance = isAdvanceTx(tx) && Boolean(tx.clientId);
      const advCli = isAdvance ? getClientById(tx.clientId) : null;

      const executeDeleteTx = async (deductAdvanceFromClient = false) => {
        await dbDelete('transactions', tx.id);
        state.transactions = state.transactions.filter((t) => t.id !== tx.id);

        if (isCredit && tx.clientId) {
          const cli = getClientById(tx.clientId);
          if (cli) {
            cli.creditBalance = Number(((Number(cli.creditBalance) || 0) + (Number(tx.amount) || 0)).toFixed(2));
            await saveClient(cli, false);
          }
        }

        if (deductAdvanceFromClient && advCli) {
          const curCred = Number(advCli.creditBalance) || 0;
          advCli.creditBalance = Math.max(0, Number((curCred - (Number(tx.amount) || 0)).toFixed(2)));
          await saveClient(advCli, false);
        }

        if (tx.projectId) {
          const proj = state.projects.find((p) => p.id === tx.projectId);
          if (proj) {
            if (tx.materialId) {
              for (const it of getOrderItems(proj)) {
                const mat = (it.materials || []).find((m) => m.id === tx.materialId || m.financeTxId === tx.id);
                if (mat) mat.financeTxId = '';
              }
            }
            proj.depositPaid = getProjectPaidTotal(proj);
            await saveProject(proj, false);
          }
        }
        await markDataChanged();
        renderFinanceView();
        if (isCredit) showToast('Abatimento excluído e crédito devolvido à cliente!');
        else if (deductAdvanceFromClient && advCli) showToast('Adiantamento excluído e saldo da cliente ajustado!');
        else showToast('Lançamento excluído.');
      };

      if (isAdvance && advCli && (Number(advCli.creditBalance) || 0) > 0.009) {
        openModal(`
          <h3 style="margin:0 0 8px;">Excluir Adiantamento de ${escapeHtml(advCli.name)}?</h3>
          <p class="item-sub" style="margin:0 0 12px;">
            Este lançamento de <strong>${formatBRL(tx.amount)}</strong> adicionou crédito na ficha de <strong>${escapeHtml(advCli.name)}</strong> (saldo atual: <strong>${formatBRL(advCli.creditBalance)}</strong>).
          </p>
          <label class="checkbox-row">
            <input id="chkDelAdvDeductCli" type="checkbox" checked />
            <span>Também descontar ${formatBRL(tx.amount)} do saldo de crédito da cliente</span>
          </label>
          <div style="display:flex; gap:8px; margin-top:12px;">
            <button id="btnCancelDelAdv" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
            <button id="btnConfirmDelAdv" type="button" class="btn btn-danger" style="flex:1;">Excluir</button>
          </div>
        `);
        document.getElementById('btnCancelDelAdv').onclick = closeModal;
        document.getElementById('btnConfirmDelAdv').onclick = () => withButtonLock('btnConfirmDelAdv', async () => {
          const deduct = document.getElementById('chkDelAdvDeductCli').checked;
          closeModal();
          await executeDeleteTx(deduct);
        });
        return;
      }

      const msg = isCredit
        ? 'Excluir este abatimento e devolver o crédito para a ficha da cliente?'
        : 'Excluir este lançamento financeiro?';
      if (!confirm(msg)) return;
      await executeDeleteTx(false);
    });

    // Ajustes, Categorias Personalizadas, Modelos & Backup
    document.getElementById('btnSaveSettings').addEventListener('click', async () => {
      state.settings = {
        ...state.settings,
        key: 'app_defaults',
        atelieName: (document.getElementById('setAtelieName').value || '').trim() || 'Ateliê Crochê',
        atelieContact: (document.getElementById('setAtelieContact').value || '').trim(),
        hourlyRate: Number(document.getElementById('setHourlyRate').value) || 0,
        overheadPercent: Number(document.getElementById('setOverhead').value) || 0,
        profitMargin: Number(document.getElementById('setProfitMargin').value) || 0,
        salesFeePercent: Math.min(90, Math.max(0, Number(document.getElementById('setSalesFee').value) || 0)),
        backupReminderDays: Math.max(1, Number(document.getElementById('setBackupDays').value) || 7),
        pixKey: document.getElementById('setPixKey').value.trim(),
        careDefault: document.getElementById('setCareDefault').value.trim()
      };
      await dbPut('settings', state.settings);
      await markDataChanged();
      renderSettingsView();
      showToast('Padrões salvos!');
    });

    const addNewCategory = async () => {
      const inp = document.getElementById('inpNewCategory');
      const name = inp.value.trim();
      if (!name) return showToast('Digite o nome da categoria.');
      const cats = [...getProductCategories()];
      if (cats.some((c) => c.toLowerCase() === name.toLowerCase())) {
        return showToast('Essa categoria já existe.');
      }
      cats.push(name);
      state.settings.productCategories = cats;
      await dbPut('settings', state.settings);
      await markDataChanged();
      inp.value = '';
      renderCategoriesTags();
      showToast(`Categoria "${name}" adicionada!`);
    };

    document.getElementById('btnAddCategory').addEventListener('click', addNewCategory);
    document.getElementById('inpNewCategory').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addNewCategory();
      }
    });

    document.getElementById('categoriesTagsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-cat]');
      if (!btn) return;
      const cats = [...getProductCategories()];
      if (cats.length <= 1) return showToast('Mantenha pelo menos 1 categoria.');
      const target = btn.dataset.delCat;
      if (!confirm(`Remover a categoria "${target}"? Os produtos já cadastrados continuam salvos.`)) return;
      state.settings.productCategories = cats.filter((c) => c !== target);
      if (state.stockFilter === `cat:${target}`) state.stockFilter = 'all';
      await dbPut('settings', state.settings);
      await markDataChanged();
      renderCategoriesTags();
      showToast('Categoria removida.');
    });

    document.getElementById('btnNewTemplate').addEventListener('click', () => openTemplateModal());
    document.getElementById('templatesList').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-tpl]');
      if (editBtn) {
        const tpl = (state.settings.messageTemplates || []).find((t) => t.id === editBtn.dataset.editTpl);
        if (tpl) openTemplateModal(tpl);
        return;
      }
      const delBtn = e.target.closest('[data-del-tpl]');
      if (delBtn) {
        if ((state.settings.messageTemplates || []).length <= 1) {
          return showToast('Mantenha pelo menos 1 modelo salvo.');
        }
        if (!confirm('Excluir este modelo de mensagem?')) return;
        state.settings.messageTemplates = state.settings.messageTemplates.filter((t) => t.id !== delBtn.dataset.delTpl);
        await dbPut('settings', state.settings);
        await markDataChanged();
        renderTemplatesList();
        showToast('Modelo excluído.');
      }
    });

    document.getElementById('btnShareBackup').addEventListener('click', shareBackup);
    document.getElementById('btnExportBackup').addEventListener('click', downloadBackup);
    document.getElementById('importBackupInput').addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) importBackup(file);
    });

    document.getElementById('modalBackdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modalBackdrop') closeModal();
    });
    // Canais de Venda & Exportações CSV nos Ajustes
    document.getElementById('chkEnableSalesChannels').addEventListener('change', async (e) => {
      state.settings.enableSalesChannels = Boolean(e.target.checked);
      await dbPut('settings', state.settings);
      await markDataChanged();
      applySalesChannelsUI();
      showToast(state.settings.enableSalesChannels
        ? 'Canais de Venda ativados!'
        : 'Canais de Venda desativados (modo direto Pix/Dinheiro).');
    });

    document.getElementById('channelsConfigList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-edit-channel]');
      if (!btn) return;
      const ch = getSalesChannels().find((c) => c.id === btn.dataset.editChannel);
      if (ch) openEditChannelModal(ch);
    });
    document.getElementById('btnResetChannels').addEventListener('click', async () => {
      if (!confirm('Restaurar as taxas padrão dos canais de venda?')) return;
      state.settings.salesChannels = DEFAULT_SALES_CHANNELS.map((c) => ({ ...c }));
      await dbPut('settings', state.settings);
      await markDataChanged();
      renderChannelsConfigList();
      showToast('Canais restaurados ao padrão!');
    });

    document.getElementById('btnExportCsvOrders').addEventListener('click', exportCsvOrders);
    document.getElementById('btnExportCsvStock').addEventListener('click', exportCsvStock);
    document.getElementById('btnExportCsvFinance').addEventListener('click', () => exportCsvFinance(false));
    document.getElementById('setLogoFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressLogoImage(file, 420);
        state.settings.atelieLogo = dataUrl;
        await dbPut('settings', state.settings);
        await markDataChanged();
        renderSettingsView();
        showToast('Logo do ateliê salvo!');
      } catch {
        showToast('Não foi possível ler a imagem do logo.');
      }
      e.target.value = '';
    });

    document.getElementById('btnRemoveSetLogo').addEventListener('click', async () => {
      state.settings.atelieLogo = '';
      await dbPut('settings', state.settings);
      await markDataChanged();
      renderSettingsView();
      showToast('Logo removido.');
    });

    document.getElementById('chkDarkMode').addEventListener('change', (e) => setDarkMode(e.target.checked));
    document.getElementById('btnForceUpdateApp').addEventListener('click', forceUpdateApp);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        updateTimerDisplay();
        if (state.wakeLockEnabled) acquireWakeLock(true);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const backdrop = document.getElementById('modalBackdrop');
        if (backdrop && !backdrop.classList.contains('hidden')) {
          closeModal();
        }
      }
    });
  }

  // =========================================================================
  // 20. CARREGAMENTO, MIGRAÇÕES AUTOMÁTICAS (PEÇAS -> PEDIDOS & BAIXAS) & INIT
  // =========================================================================
  async function loadAllData() {
    state.projects = await dbGetAll('projects');
    state.models = await dbGetAll('models');
    state.clients = await dbGetAll('clients');
    state.inventory = await dbGetAll('inventory');
    state.transactions = await dbGetAll('transactions');
    state.stockMovements = await dbGetAll('stock_movements');

    const oldYarns = await dbGetAll('yarns');
    if (oldYarns.length > 0 && state.inventory.length === 0) {
      for (const y of oldYarns) {
        const converted = convertV1YarnToInventory(y);
        await dbPut('inventory', converted);
        state.inventory.push(converted);
      }
      await dbClear('yarns');
    }

    const savedSettings = await dbGetAll('settings');
    const found = savedSettings.find((s) => s.key === 'app_defaults');
    state.settings = found
      ? {
          ...DEFAULT_SETTINGS,
          ...found,
          productCategories: Array.isArray(found.productCategories) && found.productCategories.length > 0
            ? found.productCategories
            : [...DEFAULT_CATEGORIES],
          messageTemplates: Array.isArray(found.messageTemplates) && found.messageTemplates.length > 0
            ? found.messageTemplates
            : DEFAULT_TEMPLATES,
          salesChannels: Array.isArray(found.salesChannels) && found.salesChannels.length > 0
            ? found.salesChannels
            : DEFAULT_SALES_CHANNELS.map((c) => ({ ...c })),
          fixedCosts: Array.isArray(found.fixedCosts) ? found.fixedCosts : [],
          postedFixedMonths: found.postedFixedMonths && typeof found.postedFixedMonths === 'object' ? found.postedFixedMonths : {},
          manualShoppingList: Array.isArray(found.manualShoppingList) ? found.manualShoppingList : []
        }
      : { ...DEFAULT_SETTINGS, productCategories: [...DEFAULT_CATEGORIES] };

    // Migração automática 1: Peças antigas -> Pedidos v4 com items[] mantendo ID e vínculos
    for (let i = 0; i < state.projects.length; i++) {
      const p = state.projects[i];
      let dirty = false;
      if (!Array.isArray(p.items) || p.items.length === 0) {
        ensureOrderSchema(p);
        dirty = true;
      }
      if (!p.depositMigrated) {
        const legacyPaid = Number(p.depositPaid) || 0;
        const existingPays = state.transactions.filter(
          (t) => (t.type === 'venda' || t.type === 'credito_usado') && t.projectId === p.id
        );
        if (legacyPaid > 0.01 && existingPays.length === 0) {
          const tx = {
            id: uid(),
            type: 'venda',
            date: p.createdAt ? tsToLocalISO(p.createdAt) : todayISO(),
            amount: legacyPaid,
            description: `Sinal migrado — ${p.name}`,
            category: 'Venda / Encomenda',
            paymentMethod: 'Pix',
            projectId: p.id,
            clientId: p.clientId || '',
            createdAt: p.createdAt || Date.now()
          };
          await dbPut('transactions', tx);
          state.transactions.unshift(tx);
        }
        p.depositMigrated = true;
        dirty = true;
      }
      if (dirty) {
        await dbPut('projects', p);
      }
    }

    // Migração automática 2: Backfill único das baixas já realizadas anteriormente para o Histórico de Baixas
    if (!state.settings.stockMovementsBackfilled) {
      for (const order of state.projects) {
        for (const piece of getOrderItems(order)) {
          for (const mat of (piece.materials || [])) {
            if (!mat.stockItemId || !Array.isArray(mat.allocations) || mat.allocations.length === 0) continue;
            const alreadyLogged = state.stockMovements.some(
              (m) => m.projectId === order.id && m.materialId === mat.id
            );
            if (alreadyLogged) continue;
            const stk = state.inventory.find((i) => i.id === mat.stockItemId);
            for (const alloc of mat.allocations) {
              const lot = stk ? (stk.lots || []).find((l) => l.id === alloc.lotId) : null;
              await recordStockMovement({
                type: 'piece_deduct',
                date: order.updatedAt ? tsToLocalISO(order.updatedAt) : todayISO(),
                createdAt: order.updatedAt || order.createdAt || Date.now(),
                stockItemId: mat.stockItemId,
                stockItemName: stk ? (stk.colorLot ? `${stk.name} (${stk.colorLot})` : stk.name) : mat.name,
                unitType: stk ? stk.unitType : (mat.mode === 'weight' ? 'g' : 'un'),
                qty: alloc.qty,
                lotId: alloc.lotId || '',
                lotDate: lot ? (lot.date || '') : '',
                projectId: order.id,
                projectName: order.name,
                itemId: piece.id,
                itemName: piece.name,
                materialId: mat.id,
                note: 'Baixa anterior (histórico migrado)',
                cost: (Number(alloc.qty) || 0) * (Number(alloc.unitPrice) || 0)
              });
            }
          }
        }
      }
      state.settings.stockMovementsBackfilled = true;
      await dbPut('settings', state.settings);
    }
  }

  async function init() {
    try {
      await openDB();
      await requestPersistentStorage();
      await loadAllData();
    } catch (err) {
      console.error('Erro ao abrir banco de dados:', err);
      alert('Erro ao abrir o banco de dados local: ' + (err && err.message ? err.message : err) + '\n\nDica: feche outras abas abertas deste app e recarregue a página.');
      return;
    }

    try {
      applyThemeUI(state.settings.darkMode);
      applySalesChannelsUI();
      bindEvents();
      switchView('projects');
      updateTimerDisplay();
      timerInterval = setInterval(updateTimerDisplay, 1000);
    } catch (err) {
      console.error('Erro ao iniciar interface:', err);
      alert('Erro ao carregar a interface (possível cache antigo misturado): ' + (err && err.message ? err.message : err) + '\n\nRecarregue a página com Ctrl+F5 ou limpe apenas o cache de arquivos do site.');
    }
  }

  init();
})();
