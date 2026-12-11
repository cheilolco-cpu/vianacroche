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
  const DB_VERSION = 4;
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

  const DEFAULT_SETTINGS = {
    key: 'app_defaults',
    hourlyRate: 25,
    overheadPercent: 10,
    profitMargin: 30,
    salesFeePercent: 0,
    pixKey: '',
    careDefault: 'Lavar à mão com sabão neutro e água fria. Não torcer, não usar alvejante e secar na horizontal à sombra.',
    backupReminderDays: 7,
    lastBackupAt: null,
    changesSinceBackup: 0,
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
    settings: { ...DEFAULT_SETTINGS },
    currentView: 'projects', // 'projects' | 'detail' | 'clients' | 'stock' | 'finance' | 'settings'
    currentProjectId: null,
    currentDetailTab: 'timer',
    filterStatus: 'Todos',
    searchQuery: '',
    clientFilter: 'all',
    clientSearch: '',
    stockFilter: 'all',
    stockSearch: '',
    selectedStockItemId: null,
    msgType: 'orcamento',
    selectedTemplateId: '',
    finPeriod: 'month',
    finMonth: currentMonthISO(),
    finYear: new Date().getFullYear(),
    finStartDate: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`,
    finEndDate: todayISO(),
    finTxFilter: 'all',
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
  // 6. ESTOQUE POR LOTES (PEPS / FIFO) + PREÇO PROMOCIONAL VS. VALOR COMUM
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

  // Consome lotes mais antigos primeiro (PEPS):
  // realCost = quanto você realmente pagou (valor promocional se houve)
  // regularCost = valor comum/cheio que vai para o orçamento do cliente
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

  async function applyStockDeduction(item, allocations) {
    for (const alloc of allocations) {
      const lot = (item.lots || []).find((l) => l.id === alloc.lotId);
      if (lot) {
        lot.remainingQty = Math.max(0, Number((lot.remainingQty - alloc.qty).toFixed(4)));
      }
    }
    item.updatedAt = Date.now();
    await saveInventoryItem(item, false);
  }

  async function restoreStockFromMaterial(material) {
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
      }
    }
    item.updatedAt = Date.now();
    await saveInventoryItem(item, false);
    return true;
  }

  function getProjectQuantity(project) {
    return Math.max(1, Math.floor(Number(project && project.quantity) || 1));
  }

  function checkProjectPriceHikes(project) {
    const hikes = [];
    let totalDiff = 0;
    const pQty = getProjectQuantity(project);

    for (const m of (project.materials || [])) {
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
          material: m,
          stockItem,
          currentQuote,
          currentReplacement,
          diff
        });
        totalDiff += diff * pQty;
      }
    }

    return { hikes, totalDiff };
  }

  // =========================================================================
  // 7. CÁLCULOS DA PEÇA & CÁLCULOS DE CLIENTES
  // =========================================================================
  function getProjectTotalMs(project) {
    const completed = (project.sessions || []).reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0);
    const active = project.activeSessionStart ? Math.max(0, Date.now() - project.activeSessionStart) : 0;
    return completed + active;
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

  function calculatePricing(project) {
    const quantity = getProjectQuantity(project);
    const rawMs = getProjectTotalMs(project);
    const timeMode = project.timeMode === 'total' ? 'total' : 'unit';
    const totalMs = (quantity > 1 && timeMode === 'unit') ? rawMs * quantity : rawMs;
    const hours = totalMs / 3600000;

    // Materiais são sempre cadastrados por 1 unidade e multiplicados pela quantidade da peça
    const unitRealMaterialsCost = (project.materials || []).reduce((acc, m) => acc + (Number(m.totalCost) || 0), 0);
    const unitQuoteMaterialsCost = (project.materials || []).reduce(
      (acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0),
      0
    );
    const realMaterialsCost = unitRealMaterialsCost * quantity;
    const quoteMaterialsCost = unitQuoteMaterialsCost * quantity;
    const promoSavings = Math.max(0, quoteMaterialsCost - realMaterialsCost);

    const hourlyRate = Number(project.hourlyRate) || 0;
    const laborCost = hours * hourlyRate;
    const subtotal = quoteMaterialsCost + laborCost;
    const overheadPct = Number(project.overheadPercent) || 0;
    const overheadCost = subtotal * (overheadPct / 100);
    const totalCost = subtotal + overheadCost;
    const profitPct = Number(project.profitMargin) || 0;
    const profitValue = totalCost * (profitPct / 100);
    const priceBeforeFee = totalCost + profitValue;

    // Taxa de venda/pagamento aplicada "por fora" sobre o preço final: Preço = Preço Base ÷ (1 − Taxa%)
    const salesFeePct = Math.min(90, Math.max(0, Number(project.salesFeePercent) || 0));
    const suggestedPrice = salesFeePct > 0 ? priceBeforeFee / (1 - salesFeePct / 100) : priceBeforeFee;

    const override = Number(project.salePriceOverride) || 0;
    const rawDiscountPct = Math.min(100, Math.max(0, Number(project.discountPercent) || 0));
    const discountMode = project.discountMode || (override > 0 ? 'fixed' : (rawDiscountPct > 0 ? 'percent' : ''));

    let finalPrice = suggestedPrice;
    let hasOverride = false;
    if (discountMode === 'percent' && rawDiscountPct > 0) {
      finalPrice = Number((suggestedPrice * (1 - rawDiscountPct / 100)).toFixed(2));
      hasOverride = true;
    } else if (override > 0) {
      finalPrice = override;
      hasOverride = true;
    }

    const unitSuggestedPrice = suggestedPrice / quantity;
    const unitFinalPrice = finalPrice / quantity;
    const salesFeeAmount = finalPrice * (salesFeePct / 100);
    const discountAmount = suggestedPrice - finalPrice; // > 0 desconto, < 0 acréscimo
    const effectiveDiscountPct = suggestedPrice > 0.001 ? ((suggestedPrice - finalPrice) / suggestedPrice) * 100 : 0;

    // Lucro real total = o que sobra após taxa de venda, custo real pago dos materiais, mão de obra e custos fixos
    const realProfitTotal = finalPrice - salesFeeAmount - realMaterialsCost - laborCost - overheadCost;

    const depositPaid = getProjectPaidTotal(project);
    const balanceDue = Math.max(0, finalPrice - depositPaid);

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
      salesFeePct,
      salesFeeAmount,
      realProfitTotal,
      suggestedPrice,
      unitSuggestedPrice,
      finalPrice,
      unitFinalPrice,
      hasOverride,
      discountMode,
      discountAmount,
      effectiveDiscountPct,
      depositPaid,
      balanceDue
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

  function getCurrentProject() {
    return state.projects.find((p) => p.id === state.currentProjectId) || null;
  }

  async function saveProject(project, trackChange = true) {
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
    await dbPut('transactions', tx);
    const idx = state.transactions.findIndex((t) => t.id === tx.id);
    if (idx >= 0) state.transactions[idx] = tx;
    else state.transactions.unshift(tx);
    if (trackChange) await markDataChanged();
  }

  // =========================================================================
  // 8. MENSAGENS PADRÃO (ORÇAMENTO & COBRANÇA)
  // =========================================================================
  function getTemplatesByType(type) {
    const all = state.settings.messageTemplates && state.settings.messageTemplates.length > 0
      ? state.settings.messageTemplates
      : DEFAULT_TEMPLATES;
    return all.filter((t) => t.type === type);
  }

  function renderMessageFromTemplate(templateBody, project, includeCare = true) {
    const c = calculatePricing(project);
    const linkedClient = getClientById(project.clientId);
    const materialStr = project.yarnType
      ? `${project.yarnType}${project.colorLot ? ` (${project.colorLot})` : ''}`
      : '';
    const careText = includeCare ? (project.careInstructions || state.settings.careDefault || '').trim() : '';

    const qty = c.quantity;
    const baseName = (project.name || 'Peça de Crochê').trim();
    const usesQtdVar = String(templateBody || '').includes('{qtd}');
    const pecaLabel = qty > 1 && !usesQtdVar ? `${qty}× ${baseName}` : baseName;
    const valorLabel = qty > 1 && !String(templateBody || '').includes('{valor_unit}')
      ? `${formatBRL(c.finalPrice)} (${qty}× ${formatBRL(c.unitFinalPrice)})`
      : formatBRL(c.finalPrice);

    const vars = {
      cliente: (project.clientName || (linkedClient ? linkedClient.name : '') || 'cliente').trim(),
      peca: pecaLabel,
      qtd: `${qty} ${qty === 1 ? 'unidade' : 'unidades'}`,
      valor_unit: formatBRL(c.unitFinalPrice),
      valor: valorLabel,
      desconto: c.discountAmount > 0.01 ? `${c.effectiveDiscountPct.toFixed(1).replace('.', ',')}% (${formatBRL(c.discountAmount)})` : '',
      sinal: c.depositPaid > 0 ? formatBRL(c.depositPaid) : '',
      saldo: formatBRL(c.balanceDue),
      entrega: project.dueDate ? formatDateBR(project.dueDate) : '',
      material: materialStr,
      dimensoes: (project.dimensions || '').trim(),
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

  function switchView(view, projectId = null) {
    state.currentView = view;
    if (projectId !== null) state.currentProjectId = projectId;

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
      topTitle.textContent = p ? p.name : 'Detalhes';
      updateTopStatusBadge(p);
      renderDetail();
    } else {
      btnBack.classList.add('hidden');
      if (topStatusBadge) topStatusBadge.classList.add('hidden');
      if (view === 'projects') {
        topTitle.textContent = 'Ateliê Crochê';
        btnTopAction.textContent = '+ Peça';
        btnTopAction.classList.remove('hidden');
        renderProjectsView();
      } else if (view === 'clients') {
        topTitle.textContent = 'Clientes';
        btnTopAction.textContent = '+ Cliente';
        btnTopAction.classList.remove('hidden');
        renderClientsView();
      } else if (view === 'stock') {
        topTitle.textContent = 'Estoque & Catálogo';
        btnTopAction.textContent = '+ Produto';
        btnTopAction.classList.remove('hidden');
        renderStockView();
      } else if (view === 'finance') {
        topTitle.textContent = 'Financeiro';
        btnTopAction.textContent = '+ Lançar';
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
  // 10. RENDERIZAÇÃO: PEÇAS
  // =========================================================================
  function renderProjectsView() {
    const totalPieces = state.projects.length;
    const inProd = state.projects.filter((p) => p.status === 'Em produção').length;
    const totalPortfolio = state.projects.reduce((acc, p) => acc + calculatePricing(p).finalPrice, 0);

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
        <div class="kpi-val sage">${formatBRL(totalPortfolio)}</div>
        <div class="kpi-lbl">Valor total</div>
      </div>
    `;

    const modelsBadgeEl = document.getElementById('modelsCountBadge');
    if (modelsBadgeEl) modelsBadgeEl.textContent = state.models.length;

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
        return (
          (p.name || '').toLowerCase().includes(q) ||
          (p.clientName || '').toLowerCase().includes(q) ||
          (linked && (linked.name || '').toLowerCase().includes(q)) ||
          (p.yarnType || '').toLowerCase().includes(q) ||
          (p.colorLot || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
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
      const hikes = checkProjectPriceHikes(p);
      const linked = getClientById(p.clientId);
      const displayClient = linked ? linked.name : p.clientName;
      const cover = p.images && p.images.length > 0 ? p.images[0].dataUrl : null;
      const isRunning = Boolean(p.activeSessionStart);
      const dueStr = p.dueDate ? ` · Entrega ${formatDateBR(p.dueDate)}` : '';
      return `
        <article class="project-card" data-open-project="${escapeHtml(p.id)}">
          <div class="project-thumb">
            ${cover ? `<img src="${cover}" alt="${escapeHtml(p.name)}" />` : '🧶'}
          </div>
          <div class="project-meta">
            <h3 class="project-name">${escapeHtml(p.name)}</h3>
            <div style="display:flex; gap:5px; flex-wrap:wrap;">
              <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
              ${calc.quantity > 1 ? `<span class="status-pill blue">×${calc.quantity} un</span>` : ''}
              ${isRunning ? '<span class="status-pill" style="background:var(--sage);color:#fff;">● Cronometrando</span>' : ''}
              ${calc.promoSavings > 0.04 ? `<span class="status-pill promo">🏷️ +${formatBRL(calc.promoSavings)} promo</span>` : ''}
              ${hikes.hikes.length > 0 ? '<span class="status-pill up">▲ Material subiu</span>' : ''}
            </div>
            <div class="project-stats">
              <span>⏱ <strong>${formatShortDuration(calc.totalMs)}</strong></span>
              <span>💰 <strong>${formatBRL(calc.finalPrice)}</strong></span>
              ${displayClient ? `<span>👤 ${escapeHtml(displayClient)}${escapeHtml(dueStr)}</span>` : (dueStr ? `<span>📅 ${escapeHtml(dueStr.replace(' · ', ''))}</span>` : '')}
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // =========================================================================
  // 11. RENDERIZAÇÃO: DETALHES DA PEÇA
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
      <h3 style="margin:0 0 6px;">Alterar Status da Peça</h3>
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

  function renderDetail() {
    const p = getCurrentProject();
    if (!p) return switchView('projects');

    document.getElementById('topTitle').textContent = p.name;
    updateTopStatusBadge(p);
    state.selectedStockItemId = null;
    populateManualMatCategorySelect();
    switchDetailTab(state.currentDetailTab);

    // Timer & Counter
    updateTimerDisplay();
    document.getElementById('counterValue').textContent = p.rowCounter || 0;
    renderSessionsList(p);

    // Materiais
    renderMaterialsTab();

    // Materiais: data padrão de hoje no avulso
    const matDateEl = document.getElementById('matBuyDate');
    if (matDateEl && !matDateEl.value) matDateEl.value = todayISO();
    updateManualFinHint();

    // Pricing
    document.getElementById('inpHourlyRate').value = p.hourlyRate ?? state.settings.hourlyRate;
    document.getElementById('inpOverhead').value = p.overheadPercent ?? state.settings.overheadPercent;
    document.getElementById('inpProfitMargin').value = p.profitMargin ?? state.settings.profitMargin;
    document.getElementById('inpSalesFee').value = p.salesFeePercent ?? state.settings.salesFeePercent ?? 0;
    syncPricingDiscountInputs(p);
    renderPricingTab();

    // Specs
    document.getElementById('specName').value = p.name || '';
    document.getElementById('specStatus').value = p.status || 'Em produção';
    document.getElementById('specDueDate').value = p.dueDate || '';
    document.getElementById('specClientName').value = p.clientName || '';
    document.getElementById('specClientPhone').value = p.clientPhone || '';
    populateSpecClientSelect(p);
    document.getElementById('specNeedle').value = p.needleMm || '';
    document.getElementById('specDifficulty').value = p.difficulty || 'Intermediário';
    document.getElementById('specYarnType').value = p.yarnType || '';
    document.getElementById('specColorLot').value = p.colorLot || '';
    document.getElementById('specGauge').value = p.gauge || '';
    document.getElementById('specFinalWeight').value = p.finalWeightGrams || '';
    document.getElementById('specDimensions').value = p.dimensions || '';

    // Recipe & Photos
    document.getElementById('recipeUrl').value = p.recipeUrl || '';
    document.getElementById('recipeText').value = p.recipeText || '';
    document.getElementById('careInstructions').value = p.careInstructions || '';
    renderGallery(p);
  }

  function updateTimerDisplay() {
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
      renderPricingHeroOnly();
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
          <button class="btn btn-secondary btn-xs" data-edit-session="${escapeHtml(s.id)}" title="Editar sessão">✏️</button>
          <button class="btn btn-danger btn-xs" data-del-session="${escapeHtml(s.id)}" title="Remover">✕</button>
        </div>
      </div>
    `).join('');
  }

  function renderReajusteBanner(elId, project) {
    const el = document.getElementById(elId);
    const { hikes, totalDiff } = checkProjectPriceHikes(project);
    if (hikes.length === 0) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    const names = hikes.map((h) => h.stockItem.name).slice(0, 2).join(', ');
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

  function getMaterialTotalQty(mat, project) {
    return Number((getMaterialQty(mat) * getProjectQuantity(project)).toFixed(4));
  }

  function getMaterialDeductedQty(mat, project = null) {
    if (!mat || !mat.stockItemId) return 0;
    if (Array.isArray(mat.allocations) && mat.allocations.length > 0) {
      return mat.allocations.reduce((s, a) => s + (Number(a.qty) || 0), 0);
    }
    return mat.deductedFromStock ? (project ? getMaterialTotalQty(mat, project) : getMaterialQty(mat)) : 0;
  }

  function getMaterialShortfallQty(mat, project = null) {
    if (!mat || !mat.stockItemId) return 0;
    const total = project ? getMaterialTotalQty(mat, project) : getMaterialQty(mat);
    const deducted = getMaterialDeductedQty(mat, project);
    const rem = Math.max(0, Number((total - deducted).toFixed(4)));
    return rem > 0.0001 ? rem : 0;
  }

  function getPendingStockMaterials(project) {
    return (project.materials || []).filter((m) => m.stockItemId && getMaterialShortfallQty(m, project) > 0.0001);
  }

  function getDeductedStockMaterials(project) {
    return (project.materials || []).filter((m) => m.stockItemId && getMaterialDeductedQty(m) > 0.0001);
  }

  function renderPendingDeductBanner(project) {
    const el = document.getElementById('pendingDeductBanner');
    if (!el) return;
    const pending = getPendingStockMaterials(project);
    const deducted = getDeductedStockMaterials(project);

    if (project.status === 'Em orçamento') {
      if (deducted.length > 0) {
        el.innerHTML = `
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div>
              <strong>↩ Peça em Orçamento com ${deducted.length} ${deducted.length === 1 ? 'material baixado' : 'materiais baixados'}</strong><br />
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
            <strong>📋 Peça em Orçamento (${pending.length} ${pending.length === 1 ? 'material' : 'materiais'} sem baixa)</strong><br />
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
          <strong>📦 ${pending.length} ${pending.length === 1 ? 'material do estoque sem baixa' : 'materiais do estoque sem baixa'}</strong><br />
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
    const p = getCurrentProject();
    if (!p) return;

    populateManualMatCategorySelect();
    const matDateEl = document.getElementById('matBuyDate');
    if (matDateEl && !matDateEl.value) matDateEl.value = todayISO();
    updateManualFinHint();

    renderReajusteBanner('matReajusteAlert', p);
    renderPendingDeductBanner(p);
    renderSelectedStockBox();

    const pQty = getProjectQuantity(p);
    const mats = p.materials || [];
    const totalQuote = mats.reduce((acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0) * pQty, 0);
    document.getElementById('materialsTotalBadge').textContent = pQty > 1
      ? `${formatBRL(totalQuote)} (×${pQty})`
      : formatBRL(totalQuote);

    const listEl = document.getElementById('materialsList');
    if (mats.length === 0) {
      listEl.innerHTML = '<div class="item-sub">Nenhum material adicionado nesta peça. Cadastre os materiais para 1 unidade — se a encomenda tiver várias peças, o app multiplica tudo automaticamente!</div>';
      return;
    }

    listEl.innerHTML = mats.map((m) => {
      const unitQtyVal = getMaterialQty(m);
      const totalQtyVal = getMaterialTotalQty(m, p);
      const unitT = m.mode === 'weight' ? 'g' : 'un';
      let detail = pQty > 1
        ? `${formatQty(unitQtyVal, unitT)}/un × ${pQty} = ${formatQty(totalQtyVal, unitT)}`
        : (m.mode === 'weight' ? `${unitQtyVal}g usados` : `${unitQtyVal} un`);
      const deductedQty = getMaterialDeductedQty(m, p);
      const shortfallQty = getMaterialShortfallQty(m, p);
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

      const realC = (Number(m.totalCost) || 0) * pQty;
      const quoteC = (Number(m.quoteCost ?? m.totalCost) || 0) * pQty;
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

    const p = getCurrentProject();
    const isBudget = Boolean(p && p.status === 'Em orçamento');
    const chkDeduct = document.getElementById('chkDeductStock');
    const budgetNote = document.getElementById('selStockBudgetNote');
    chkDeduct.checked = !isBudget;
    if (isBudget) {
      budgetNote.textContent = 'Desmarcado automaticamente porque a peça está "Em orçamento". Você poderá dar baixa depois que a cliente aprovar.';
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
    const pQty = p ? getProjectQuantity(p) : 1;
    document.getElementById('selStockUseLabel').textContent = item.unitType === 'g'
      ? (pQty > 1 ? `Gramas usadas em 1 unidade (g) — será multiplicado × ${pQty}` : 'Gramas usadas nesta peça (g)')
      : (pQty > 1 ? `Unidades usadas em 1 peça — será multiplicado × ${pQty}` : 'Unidades usadas nesta peça');

    updateStockUsePreview();
  }

  function updateStockUsePreview() {
    const item = state.inventory.find((i) => i.id === state.selectedStockItemId);
    const previewEl = document.getElementById('selStockPreviewCost');
    if (!item) return;

    const p = getCurrentProject();
    const pQty = p ? getProjectQuantity(p) : 1;
    const perUnitQty = Number(document.getElementById('selStockUseQty').value) || 0;
    if (perUnitQty <= 0) {
      previewEl.textContent = 'Informe a quantidade para 1 unidade para ver o custo real e o valor de orçamento.';
      return;
    }

    const totalNeed = Number((perUnitQty * pQty).toFixed(4));
    const sim = simulateFifoConsumption(item, totalNeed);
    let txt = pQty > 1
      ? `Total p/ ${pQty} peças (${formatQty(totalNeed, item.unitType)}): <strong>${formatBRL(sim.regularCost)}</strong> (${formatBRL(sim.regularCost / pQty)}/un)`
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

  function renderPricingHeroOnly() {
    const p = getCurrentProject();
    if (!p) return;
    const c = calculatePricing(p);

    let heroLabel = c.quantity > 1
      ? `Preço Total (${c.quantity} un · ${formatBRL(c.unitFinalPrice)} / un)`
      : 'Preço de Venda Sugerido';
    if (c.hasOverride && c.discountAmount > 0.01) {
      heroLabel = c.quantity > 1
        ? `Total c/ Desconto (${c.quantity} un · ${formatBRL(c.unitFinalPrice)} / un)`
        : `Valor Final com Desconto (Sugerido: ${formatBRL(c.suggestedPrice)})`;
    } else if (c.hasOverride) {
      heroLabel = c.quantity > 1
        ? `Total Fechado (${c.quantity} un · ${formatBRL(c.unitFinalPrice)} / un)`
        : `Valor Final Fechado (Sugerido: ${formatBRL(c.suggestedPrice)})`;
    }

    document.getElementById('priceHeroLabel').textContent = heroLabel;
    document.getElementById('priceSuggested').textContent = formatBRL(c.finalPrice);
    document.getElementById('priceBreakdown').innerHTML = `
      <div>Materiais${c.quantity > 1 ? ` (×${c.quantity})` : ' (orç.)'}: <strong>${formatBRL(c.quoteMaterialsCost)}</strong></div>
      <div>Mão de obra (${c.hours.toFixed(2)}h): <strong>${formatBRL(c.laborCost)}</strong></div>
      <div>Custos fixos (${p.overheadPercent || 0}%): <strong>${formatBRL(c.overheadCost)}</strong></div>
      <div>Lucro (${p.profitMargin || 0}%): <strong>${formatBRL(c.profitValue)}</strong></div>
      ${c.salesFeePct > 0 ? `<div style="grid-column:1/-1;">Taxa venda/cartão (${c.salesFeePct}% por fora): <strong>${formatBRL(c.salesFeeAmount)}</strong> · Líquido recebido: <strong>${formatBRL(c.finalPrice - c.salesFeeAmount)}</strong></div>` : ''}
    `;

    // Sincroniza bloco de quantidade na aba Preço
    const qtyInp = document.getElementById('inpProjectQty');
    if (qtyInp && document.activeElement !== qtyInp) qtyInp.value = c.quantity;
    const qtyHint = document.getElementById('qtyUnitHint');
    if (qtyHint) {
      qtyHint.innerHTML = c.quantity > 1
        ? `<strong>${formatBRL(c.unitFinalPrice)}</strong> / un × ${c.quantity} = <strong>${formatBRL(c.finalPrice)}</strong>`
        : '1 unidade (altere para ×3, ×5, ×10... em pedidos repetidos)';
    }
    const timeModeRow = document.getElementById('qtyTimeModeRow');
    if (timeModeRow) {
      timeModeRow.classList.toggle('hidden', c.quantity <= 1);
      const chkTime = document.getElementById('chkTimePerUnit');
      if (chkTime) chkTime.checked = c.timeMode !== 'total';
      const lblTime = document.getElementById('lblTimePerUnit');
      if (lblTime) {
        lblTime.textContent = c.timeMode !== 'total'
          ? `Tempo registrado (${formatShortDuration(c.rawMs)}) é de 1 unidade → total ${formatShortDuration(c.totalMs)}`
          : `Tempo registrado (${formatShortDuration(c.rawMs)}) já é das ${c.quantity} peças juntas`;
      }
    }

    const discEl = document.getElementById('priceDiscountHighlight');
    if (discEl) {
      if (c.hasOverride && c.discountAmount > 0.01) {
        discEl.innerHTML = `🔻 <strong>Desconto dado: ${c.effectiveDiscountPct.toFixed(1).replace('.', ',')}%</strong> (−${formatBRL(c.discountAmount)}) · Lucro líquido após desconto: <strong>${formatBRL(c.realProfitTotal)}</strong>`;
        discEl.classList.remove('hidden');
      } else if (c.hasOverride && c.discountAmount < -0.01) {
        discEl.innerHTML = `📈 <strong>Acréscimo sobre o sugerido: +${Math.abs(c.effectiveDiscountPct).toFixed(1).replace('.', ',')}%</strong> (+${formatBRL(Math.abs(c.discountAmount))})`;
        discEl.classList.remove('hidden');
      } else {
        discEl.classList.add('hidden');
        discEl.innerHTML = '';
      }
    }

    const promoEl = document.getElementById('pricePromoHighlight');
    if (c.promoSavings > 0.04) {
      promoEl.innerHTML = `🏷️ <strong>Ganho extra de promoção: +${formatBRL(c.promoSavings)}</strong> (custo real pago: ${formatBRL(c.realMaterialsCost)}) · Lucro real total: <strong>${formatBRL(c.realProfitTotal)}</strong>`;
      promoEl.classList.remove('hidden');
    } else {
      promoEl.classList.add('hidden');
      promoEl.innerHTML = '';
    }
  }

  function renderPricingTab() {
    const p = getCurrentProject();
    if (!p) return;

    renderReajusteBanner('priceReajusteAlert', p);
    syncPricingDiscountInputs(p);
    renderPricingHeroOnly();

    const c = calculatePricing(p);
    const linkedCli = getClientById(p.clientId);
    const cliCredit = linkedCli ? (Number(linkedCli.creditBalance) || 0) : 0;
    const creditPill = cliCredit > 0.04
      ? ` <span class="status-pill blue">💳 Crédito disponível: ${formatBRL(cliCredit)}</span>`
      : '';

    const balanceEl = document.getElementById('balanceDueRow');
    if (c.depositPaid > 0) {
      balanceEl.innerHTML = `Recebido/Abatido: <strong style="color:var(--sage);">${formatBRL(c.depositPaid)}</strong> · Falta receber: <strong style="color:var(--primary-dark);">${formatBRL(c.balanceDue)}</strong>${creditPill}`;
    } else {
      balanceEl.innerHTML = `Nenhum pagamento registrado ainda · Falta receber: <strong>${formatBRL(c.finalPrice)}</strong>${creditPill}`;
    }

    const payments = getProjectPayments(p.id);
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
    const p = getCurrentProject();
    if (!p) return;
    const list = getTemplatesByType(state.msgType);
    const tpl = list.find((t) => t.id === state.selectedTemplateId) || list[0];
    if (!tpl) return;
    const includeCare = document.getElementById('chkIncludeCare').checked;
    document.getElementById('quotePreview').value = renderMessageFromTemplate(tpl.body, p, includeCare);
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
            <button class="btn btn-sage btn-xs" data-newproj-client="${escapeHtml(c.id)}">+ Peça</button>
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
        ${st.projects.length > 0 ? '<button id="btnCliMultiSale" class="btn btn-primary btn-xs">🛍️ Fechar Venda / Pacote</button>' : ''}
        <button id="btnCliAdjustCredit" class="btn btn-blue btn-xs">💳 Ajustar Saldo/Crédito</button>
        <button id="btnCliNewProj" class="btn btn-sage btn-xs">+ Nova Peça</button>
        ${fresh.phone ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(buildWhatsUrl(fresh.phone))}" target="_blank" rel="noopener">💬 WhatsApp</a>` : ''}
        <button id="btnCliEditFromDetail" class="btn btn-secondary btn-xs">✏️ Editar Dados</button>
      </div>

      <div class="item-title" style="margin-bottom:6px;">Peças desta cliente (${st.projects.length})</div>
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
    const btnCliMs = document.getElementById('btnCliMultiSale');
    if (btnCliMs) btnCliMs.onclick = () => openMultiSaleModal(fresh.id);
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
    document.getElementById('btnSaveCred').onclick = async () => {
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
    };
  }

  // =========================================================================
  // 13. RENDERIZAÇÃO: ESTOQUE / CATÁLOGO (PEPS + PROMOÇÃO + CATEGORIAS)
  // =========================================================================
  function renderStockView() {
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

  function renderFinanceView() {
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
          <text x="${cx}" y="${H - 8}" text-anchor="middle" font-size="11" fill="#6E665D">${d.label}</text>
        </g>
      `;
    }).join('');

    const gridLines = [0, 0.5, 1].map((frac) => {
      const y = padT + chartH * (1 - frac);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#E6DDD1" stroke-dasharray="${frac === 0 ? '0' : '3 3'}" />`;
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

  // =========================================================================
  // 15. RENDERIZAÇÃO: AJUSTES, CATEGORIAS, MENSAGENS PADRÃO & BACKUP
  // =========================================================================
  function renderSettingsView() {
    document.getElementById('setHourlyRate').value = state.settings.hourlyRate;
    document.getElementById('setOverhead').value = state.settings.overheadPercent;
    document.getElementById('setProfitMargin').value = state.settings.profitMargin;
    document.getElementById('setSalesFee').value = state.settings.salesFeePercent ?? 0;
    document.getElementById('setBackupDays').value = state.settings.backupReminderDays || 7;
    document.getElementById('setPixKey').value = state.settings.pixKey || '';
    document.getElementById('setCareDefault').value = state.settings.careDefault || '';

    renderCategoriesTags();
    renderTemplatesList();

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

    openModal(`
      <h3 style="margin:0 0 10px;">Nova Peça de Crochê</h3>
      ${state.models.length > 0 ? `
        <button id="btnPickModelInNewProj" type="button" class="btn btn-sage btn-sm btn-block" style="margin-bottom:12px;">
          ⭐ Puxar de um Modelo Pronto (${state.models.length} no catálogo)
        </button>
      ` : ''}
      <div class="form-group">
        <label for="newProjName">Nome da Peça *</label>
        <input id="newProjName" type="text" placeholder="Ex: Bolsa Tiracolo / Chaveiro Estrela" autofocus />
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label for="newProjQty">Quantidade (× peças)</label>
          <input id="newProjQty" type="number" min="1" step="1" value="1" />
        </div>
        <div class="form-group">
          <label for="newProjStatus">Status inicial</label>
          <select id="newProjStatus">
            <option value="Em produção">Em produção</option>
            <option value="Em orçamento">Em orçamento</option>
            <option value="Aguardando material">Aguardando material</option>
            <option value="Pronta entrega">Pronta entrega</option>
          </select>
        </div>
        <div class="form-group full">
          <label for="newProjNeedle">Agulha (mm)</label>
          <input id="newProjNeedle" type="text" placeholder="Ex: 5.5 mm" />
        </div>
        <div class="form-group full">
          <label for="newProjClientId">Cliente</label>
          <div style="display:flex; gap:8px;">
            <select id="newProjClientId" style="flex:1;">${renderClientOptions(preselectClientId)}</select>
            <button id="btnNewClientFromProj" type="button" class="btn btn-secondary btn-sm">+ Novo</button>
          </div>
        </div>
      </div>
      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelModal" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnCreateProjectConfirm" class="btn btn-primary" style="flex:1;">Criar Peça</button>
      </div>
    `);

    document.getElementById('btnCancelModal').onclick = closeModal;
    const btnPickMod = document.getElementById('btnPickModelInNewProj');
    if (btnPickMod) {
      btnPickMod.onclick = () => openModelsLibraryModal(preselectClientId);
    }
    document.getElementById('btnNewClientFromProj').onclick = () => {
      const savedName = document.getElementById('newProjName').value;
      const savedStatus = document.getElementById('newProjStatus').value;
      const savedNeedle = document.getElementById('newProjNeedle').value;
      openClientModal(null, (createdClient) => {
        openNewProjectModal(createdClient.id);
        document.getElementById('newProjName').value = savedName;
        document.getElementById('newProjStatus').value = savedStatus;
        document.getElementById('newProjNeedle').value = savedNeedle;
      });
    };

    document.getElementById('btnCreateProjectConfirm').onclick = async () => {
      const name = document.getElementById('newProjName').value.trim();
      if (!name) return showToast('Informe o nome da peça.');
      const clientId = document.getElementById('newProjClientId').value;
      const linked = getClientById(clientId);

      const newProject = {
        id: uid(),
        name,
        quantity: Math.max(1, Math.floor(Number(document.getElementById('newProjQty').value) || 1)),
        timeMode: 'unit',
        status: document.getElementById('newProjStatus').value,
        needleMm: document.getElementById('newProjNeedle').value.trim(),
        clientId: linked ? linked.id : '',
        clientName: linked ? linked.name : '',
        clientPhone: linked ? (linked.phone || '') : '',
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
        salesFeePercent: state.settings.salesFeePercent ?? 0,
        depositPaid: 0,
        depositMigrated: true,
        salePriceOverride: 0,
        discountPercent: 0,
        discountMode: '',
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
        const paid = Number(document.getElementById('stkInitPaid').value);
        const regInput = Number(document.getElementById('stkInitRegular').value);
        const regTotal = regInput > 0 ? regInput : paid;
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
      ['stkInitQty', 'stkInitRemaining', 'stkInitPaid', 'stkInitRegular'].forEach((id) => {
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
        const linkedProjs = state.projects.filter((p) => (p.materials || []).some((m) => m.stockItemId === editItem.id));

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
            ${linkedProjs.length > 0 ? `• Usado em <strong>${linkedProjs.length} ${linkedProjs.length === 1 ? 'peça' : 'peças'}</strong> (os custos nas peças serão mantidos).<br />` : ''}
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

    document.getElementById('btnSaveStk').onclick = async () => {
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
        const initPaid = Number(document.getElementById('stkInitPaid').value);
        const initRegInput = Number(document.getElementById('stkInitRegular').value);
        const initRegular = initRegInput > 0 ? initRegInput : initPaid;
        const initDate = document.getElementById('stkInitDate').value || todayISO();
        const method = document.getElementById('stkInitMethod').value;
        const launchFin = document.getElementById('chkStkLaunchFin').checked;

        if (!initQty || initQty <= 0 || isNaN(initPaid) || initPaid < 0 || document.getElementById('stkInitPaid').value.trim() === '') {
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
            description: `Compra: ${name} (${formatQty(initQty, unitType)})`,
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
    };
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
      const p = Number(document.getElementById('rePaid').value);
      const regInput = Number(document.getElementById('reRegular').value);
      const regTotal = regInput > 0 ? regInput : p;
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
    ['reQty', 'reRemaining', 'rePaid', 'reRegular'].forEach((id) => {
      document.getElementById(id).oninput = updateHint;
    });
    document.getElementById('btnCancelRe').onclick = closeModal;

    document.getElementById('btnSaveRe').onclick = async () => {
      const qty = Number(document.getElementById('reQty').value);
      const remRaw = document.getElementById('reRemaining').value.trim();
      const remQty = remRaw === '' ? qty : Number(remRaw);
      const totalPaid = Number(document.getElementById('rePaid').value);
      const regInput = Number(document.getElementById('reRegular').value);
      const regularTotalPaid = regInput > 0 ? regInput : totalPaid;
      const date = document.getElementById('reDate').value || todayISO();
      const method = document.getElementById('reMethod').value;
      const customNote = document.getElementById('reNote').value.trim();
      const launchFin = document.getElementById('chkReFin').checked;

      if (!qty || qty <= 0 || isNaN(totalPaid) || totalPaid < 0 || document.getElementById('rePaid').value.trim() === '') {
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
          description: `Reposição: ${item.name} (${formatQty(qty, item.unitType)})`,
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
    };
  }

  async function toggleLotFinance(item, lot) {
    const existingTx = findLotFinanceTx(item.id, lot.id);
    if (existingTx) {
      if (!confirm(`Remover o custo de ${formatBRL(existingTx.amount)} deste lote do Financeiro?`)) return;
      await dbDelete('transactions', existingTx.id);
      state.transactions = state.transactions.filter((t) => t.id !== existingTx.id);
      await markDataChanged();
      openLotsHistoryModal(item);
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
      openLotsHistoryModal(item);
      showToast('Compra lançada no Financeiro!');
    }
  }

  function openEditLotModal(item, lot) {
    const isG = item.unitType === 'g';
    const existingTx = findLotFinanceTx(item.id, lot.id);
    const curRegTotal = Number(lot.regularTotalPaid) > 0 && Number(lot.regularTotalPaid) > Number(lot.totalPaid) + 0.009
      ? Number(lot.regularTotalPaid).toFixed(2)
      : '';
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
          <label for="edLotPaid">Valor pago no inteiro (R$) *</label>
          <input id="edLotPaid" type="number" step="0.01" min="0" value="${Number(lot.totalPaid || 0).toFixed(2)}" />
        </div>
        <div class="form-group">
          <label for="edLotRegular">Valor comum do inteiro (opc.)</label>
          <input id="edLotRegular" type="number" step="0.01" min="0" value="${curRegTotal}" placeholder="Mesmo que pago" />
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

    document.getElementById('btnCancelEdLot').onclick = () => openLotsHistoryModal(item);
    document.getElementById('btnSaveEdLot').onclick = async () => {
      const initQty = Number(document.getElementById('edLotInitQty').value);
      const remQty = Number(document.getElementById('edLotRemQty').value);
      const totalPaid = Number(document.getElementById('edLotPaid').value);
      const regInput = Number(document.getElementById('edLotRegular').value);
      const regularTotalPaid = regInput > 0 ? regInput : totalPaid;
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

      lot.initialQty = initQty;
      lot.remainingQty = Number(remQty.toFixed(4));
      lot.totalPaid = totalPaid;
      lot.unitPrice = totalPaid / initQty;
      lot.regularTotalPaid = regularTotalPaid;
      lot.regularUnitPrice = regularTotalPaid / initQty;
      lot.date = date;
      lot.paymentMethod = paymentMethod;
      lot.note = note;

      await saveInventoryItem(item);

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
      openLotsHistoryModal(item);
      showToast('Lote atualizado!');
    };
  }

  function openLotsHistoryModal(item) {
    const stats = getStockStats(item);
    openModal(`
      <h3 style="margin:0 0 4px;">Histórico de Compras (Lotes PEPS)</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(item.name)}</strong> · Saldo total: ${formatQty(stats.totalRemaining, item.unitType)} (${formatBRL(stats.stockValue)})
      </p>
      <div>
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
                  Inteiro: ${formatQty(lot.initialQty, item.unitType)} (${formatUnitCost(lot.unitPrice, item.unitType)})${isPromo ? ` · Comum: ${formatBRL(regTotal)} (${formatUnitCost(regU, item.unitType)})` : ''} · ${escapeHtml(lot.note || '')}
                </div>
                <div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:6px;">
                  <button class="btn ${inFin ? 'btn-secondary' : 'btn-sage'} btn-xs" data-toggle-lot-fin="${escapeHtml(lot.id)}" title="${inFin ? 'Remover custo deste lote do Financeiro' : 'Adicionar custo deste lote ao Financeiro'}">${inFin ? '💰 Remover do Fin.' : '+ 💰 Lançar no Fin.'}</button>
                  <button class="btn btn-secondary btn-xs" data-edit-lot="${escapeHtml(lot.id)}" title="Editar valores, data e saldo">✏️ Editar</button>
                  <button class="btn btn-secondary btn-xs" data-adj-lot="${escapeHtml(lot.id)}" title="Ajustar saldo restante na balança">⚖️</button>
                  <button class="btn btn-danger btn-xs" data-del-lot="${escapeHtml(lot.id)}" title="Excluir lote">✕</button>
                </div>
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

    document.getElementById('btnCloseLots').onclick = closeModal;
    document.getElementById('btnRestockFromLots').onclick = () => {
      closeModal();
      openRestockModal(item);
    };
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
        lot.remainingQty = Number(val.toFixed(4));
        await saveInventoryItem(item);
        renderStockView();
        openLotsHistoryModal(item);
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
          openLotsHistoryModal(item);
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

        document.getElementById('btnCancelDelLot').onclick = () => openLotsHistoryModal(item);
        document.getElementById('btnConfirmDelLot').onclick = async () => {
          const removeFin = document.getElementById('chkDelLotFin').checked;
          if (removeFin) {
            await dbDelete('transactions', linkedTx.id);
            state.transactions = state.transactions.filter((t) => t.id !== linkedTx.id);
          }
          item.lots = (item.lots || []).filter((l) => l.id !== lot.id);
          await saveInventoryItem(item);
          renderStockView();
          openLotsHistoryModal(item);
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

  function openRecordPaymentModal() {
    const p = getCurrentProject();
    if (!p) return;
    const c = calculatePricing(p);
    const linkedClient = getClientById(p.clientId);
    const clientCredit = linkedClient ? Math.max(0, Number(linkedClient.creditBalance) || 0) : 0;
    const hasCredit = clientCredit > 0.009;
    const targetDue = c.balanceDue > 0 ? c.balanceDue : c.finalPrice;
    const defaultCreditUse = hasCredit ? Number(Math.min(clientCredit, targetDue).toFixed(2)) : 0;
    const defaultCash = hasCredit ? Number(Math.max(0, targetDue - defaultCreditUse).toFixed(2)) : Number(targetDue.toFixed(2));

    openModal(`
      <h3 style="margin:0 0 8px;">Registrar Pagamento da Peça</h3>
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

      <label class="checkbox-row">
        <input id="chkMarkDelivered" type="checkbox" ${c.balanceDue <= (defaultCash + defaultCreditUse) + 0.01 ? 'checked' : ''} />
        <span>Marcar peça como "Entregue" ao quitar</span>
      </label>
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
    document.getElementById('btnConfirmPay').onclick = async () => {
      const useCred = hasCredit && document.getElementById('chkUseClientCredit').checked;
      const creditToUse = useCred ? Number((Number(document.getElementById('payCreditAmount').value) || 0).toFixed(2)) : 0;
      const cashAmount = Number((Number(document.getElementById('payAmount').value) || 0).toFixed(2));
      const date = document.getElementById('payDate').value || todayISO();
      const paymentMethod = document.getElementById('payMethod').value;
      const descPrefix = document.getElementById('payDesc').value;
      const markDel = document.getElementById('chkMarkDelivered').checked;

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
      renderPricingTab();
      if (creditToUse > 0 && cashAmount > 0) {
        showToast(`Abatido ${formatBRL(creditToUse)} do crédito + ${formatBRL(cashAmount)} registrados!`);
      } else if (creditToUse > 0) {
        showToast(`${formatBRL(creditToUse)} abatido do crédito da cliente!`);
      } else {
        showToast('Pagamento registrado no Financeiro!');
      }
    };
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
    document.getElementById('btnSaveTx').onclick = async () => {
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
    };
  }

  function openTemplateModal(editTpl = null) {
    const isEdit = Boolean(editTpl);
    const vars = ['{cliente}', '{peca}', '{qtd}', '{valor_unit}', '{valor}', '{desconto}', '{sinal}', '{saldo}', '{entrega}', '{material}', '{dimensoes}', '{endereco}', '{pix}', '{cuidados}'];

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
  // 17. CRONÔMETRO & MATERIAIS DA PEÇA
  // =========================================================================
  async function toggleTimer() {
    const p = getCurrentProject();
    if (!p) return;

    if (!p.activeSessionStart) {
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
        await saveProject(other, false);
      }
      p.activeSessionStart = Date.now();
      const autoPromote = p.status === 'Em orçamento' || p.status === 'Aguardando material';
      if (autoPromote) {
        await handleProjectStatusChange(p, 'Em produção', { silentIfNoStockChange: true });
      } else {
        await saveProject(p, false);
      }
      updateTimerDisplay();
      if (!autoPromote || getPendingStockMaterials(p).length === 0) {
        showToast('Cronômetro iniciado!');
      }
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
        await saveProject(p, false);
        closeModal();
        updateTimerDisplay();
        showToast('Sessão descartada.');
      };
      document.getElementById('btnSaveSession').onclick = async () => {
        const note = document.getElementById('sessionNoteInput').value.trim() || 'Produção';
        p.sessions = p.sessions || [];
        p.sessions.push({ id: uid(), startTime: startTs, endTime: endTs, durationMs, note });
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

  async function confirmStockMaterialToProject() {
    const p = getCurrentProject();
    const item = state.inventory.find((i) => i.id === state.selectedStockItemId);
    if (!p || !item) return;

    const perUnitQty = Number(document.getElementById('selStockUseQty').value);
    if (!perUnitQty || perUnitQty <= 0) return showToast('Informe a quantidade usada.');

    const pQty = getProjectQuantity(p);
    const totalNeed = Number((perUnitQty * pQty).toFixed(4));
    const deduct = document.getElementById('chkDeductStock').checked;
    const sim = simulateFifoConsumption(item, totalNeed);

    let appliedAllocs = [];
    let deductedQty = 0;
    let shortfallQty = totalNeed;

    if (deduct && sim.allocations.length > 0) {
      await applyStockDeduction(item, sim.allocations);
      appliedAllocs = sim.allocations;
      deductedQty = appliedAllocs.reduce((s, a) => s + (Number(a.qty) || 0), 0);
      shortfallQty = Math.max(0, Number((totalNeed - deductedQty).toFixed(4)));
    }

    const mat = {
      id: uid(),
      name: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
      category: item.category,
      mode: item.unitType === 'g' ? 'weight' : 'unit',
      qty: perUnitQty,
      usedWeightGrams: item.unitType === 'g' ? perUnitQty : undefined,
      unitPrice: sim.latestUnitPrice,
      regularUnitPrice: sim.latestRegularUnitPrice,
      totalCost: sim.realCost / pQty,        // Custo real pago por 1 unidade (PEPS)
      quoteCost: sim.regularCost / pQty,     // Valor comum por 1 unidade para orçamento
      stockItemId: item.id,
      deductedFromStock: deduct && deductedQty > 0 && shortfallQty <= 0.0001,
      deductedQty: Number(deductedQty.toFixed(4)),
      shortfallQty: deduct ? shortfallQty : totalNeed,
      allocations: appliedAllocs
    };

    p.materials = p.materials || [];
    p.materials.push(mat);
    await saveProject(p);

    state.selectedStockItemId = null;
    renderMaterialsTab();
    renderPricingTab();
    if (deduct && deductedQty > 0 && shortfallQty > 0.0001) {
      showToast(`Baixa parcial: ${formatQty(deductedQty, item.unitType)} baixados · falta ${formatQty(shortfallQty, item.unitType)}.`);
    } else if (deduct && deductedQty > 0) {
      showToast('Material vinculado e baixado do estoque!');
    } else if (deduct) {
      showToast('Material vinculado (sem saldo no estoque para baixar agora).');
    } else {
      showToast('Material vinculado à peça!');
    }
  }

  async function deductSingleMaterial(project, mat, silent = false) {
    if (!mat || !mat.stockItemId) return { ok: false, reason: 'invalid' };
    const pQty = getProjectQuantity(project);
    const needed = getMaterialShortfallQty(mat, project);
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

    await applyStockDeduction(stockItem, sim.allocations);

    // Combina alocações anteriores (caso fosse baixa parcial) com as novas
    const mergedAllocs = [...(Array.isArray(mat.allocations) ? mat.allocations : [])];
    for (const a of sim.allocations) {
      const prev = mergedAllocs.find((x) => x.lotId === a.lotId);
      if (prev) prev.qty = Number((prev.qty + a.qty).toFixed(4));
      else mergedAllocs.push({ ...a });
    }

    const totalQty = getMaterialTotalQty(mat, project);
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
    mat.totalCost = (allocRealCost + newShortfall * sim.latestUnitPrice) / pQty;
    mat.unitPrice = sim.latestUnitPrice;
    mat.regularUnitPrice = sim.latestRegularUnitPrice;
    if (!mat.quoteCost || mat.quoteCost <= 0) {
      mat.quoteCost = (allocRegCost + newShortfall * sim.latestRegularUnitPrice) / pQty;
    }

    if (!silent) {
      await saveProject(project);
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

  async function deductAllPendingMaterials(project, silentToast = false) {
    const pending = getPendingStockMaterials(project);
    if (pending.length === 0) return { done: 0, skippedEmpty: 0 };

    let done = 0;
    let skippedEmpty = 0;
    for (const mat of pending) {
      const res = await deductSingleMaterial(project, mat, true);
      if (res.ok) done++;
      else if (res.reason === 'empty' || res.reason === 'missing') skippedEmpty++;
    }

    if (done > 0) {
      await saveProject(project);
      if (state.currentView === 'detail' && state.currentProjectId === project.id) {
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

  async function revertAllDeductedMaterials(project, silentToast = false) {
    const deducted = getDeductedStockMaterials(project);
    if (deducted.length === 0) return { reverted: 0 };

    let reverted = 0;
    for (const mat of deducted) {
      await restoreStockFromMaterial(mat);
      mat.deductedFromStock = false;
      mat.deductedQty = 0;
      mat.shortfallQty = getMaterialTotalQty(mat, project);
      mat.allocations = [];
      reverted++;
    }

    if (reverted > 0) {
      await saveProject(project);
      if (state.currentView === 'detail' && state.currentProjectId === project.id) {
        renderMaterialsTab();
        renderPricingTab();
      }
    }

    if (!silentToast && reverted > 0) {
      showToast(`${reverted} ${reverted === 1 ? 'material devolvido' : 'materiais devolvidos'} ao estoque (sem baixa)!`);
    }
    return { reverted };
  }

  function openDeductPromptModal(project, newStatus) {
    const pending = getPendingStockMaterials(project);
    if (pending.length === 0) return;

    const previewItems = pending.slice(0, 5).map((m) => {
      const shVal = getMaterialShortfallQty(m, project);
      const unitStr = formatQty(shVal, m.mode === 'weight' ? 'g' : 'un');
      return `<li><strong>${escapeHtml(m.name)}</strong> (${escapeHtml(unitStr)})</li>`;
    }).join('');
    const moreTxt = pending.length > 5 ? `<li style="color:var(--text-muted);">... e mais ${pending.length - 5} item(ns)</li>` : '';

    openModal(`
      <h3 style="margin:0 0 8px;">Dar baixa nos materiais do estoque?</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        A peça <strong>${escapeHtml(project.name)}</strong> mudou para <strong>${escapeHtml(newStatus)}</strong> e possui <strong>${pending.length} ${pending.length === 1 ? 'material' : 'materiais'}</strong> do estoque ainda sem baixa:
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
      await deductAllPendingMaterials(project);
    };
  }

  async function handleProjectStatusChange(project, newStatus, options = {}) {
    if (!project) return;
    const { silentIfNoStockChange = false } = options;
    const prevStatus = project.status;

    project.status = newStatus;
    const specSel = document.getElementById('specStatus');
    if (specSel && state.currentProjectId === project.id) {
      specSel.value = newStatus;
    }
    updateTopStatusBadge(project);

    if (newStatus === 'Em orçamento') {
      // Automático apenas ao mover para Em orçamento: devolve todos os materiais baixados ao estoque
      const { reverted } = await revertAllDeductedMaterials(project, true);
      await saveProject(project, reverted === 0);

      if (state.currentView === 'detail' && state.currentProjectId === project.id) {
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

    // Qualquer outro status: salva o status sem baixar automaticamente; pergunta em pop-up se veio de Em orçamento com pendências
    await saveProject(project);

    if (state.currentView === 'detail' && state.currentProjectId === project.id) {
      renderMaterialsTab();
      renderPricingTab();
    }

    const pending = getPendingStockMaterials(project);
    if (prevStatus === 'Em orçamento' && pending.length > 0) {
      openDeductPromptModal(project, newStatus);
    } else if (!silentIfNoStockChange) {
      showToast(`Status alterado para ${newStatus}.`);
    }
  }

  async function addManualMaterialToProject() {
    const p = getCurrentProject();
    if (!p) return;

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

    if (saveToStock) {
      const unitType = mode === 'weight' ? 'g' : 'un';
      const lotId = uid();
      const stockItemId = uid();
      const perUnitCost = stockQtyTotal > 0 ? stockTotalPaid / stockQtyTotal : 0;
      const shouldDeduct = p.status !== 'Em orçamento';
      const deductedQty = shouldDeduct ? Math.min(stockQtyTotal, stockUsedQty) : 0;
      const remainingQty = Math.max(0, Number((stockQtyTotal - deductedQty).toFixed(4)));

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
            note: `Cadastrado pela peça: ${p.name}`,
            createdAt: Date.now()
          }
        ],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      await saveInventoryItem(newStockItem, false);

      item.stockItemId = stockItemId;
      item.unitPrice = perUnitCost;
      item.regularUnitPrice = perUnitCost;
      item.deductedFromStock = shouldDeduct && deductedQty > 0;
      item.allocations = item.deductedFromStock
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
      const pQty = getProjectQuantity(p);
      const txId = uid();
      await saveTransaction({
        id: txId,
        type: 'compra_estoque',
        date: buyDate,
        amount: Number((item.totalCost * pQty).toFixed(2)),
        description: `Material avulso${pQty > 1 ? ` (×${pQty})` : ''}: ${name} (${p.name})`,
        category,
        paymentMethod: payMethod,
        projectId: p.id,
        materialId: item.id,
        createdAt: Date.now()
      }, false);
      item.financeTxId = txId;
    }

    p.materials = p.materials || [];
    p.materials.push(item);
    await saveProject(p);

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

  async function launchExistingAvulsoToFinance(project, mat) {
    if (!mat || mat.financeTxId) return;
    const amount = Number((mat.totalCost || 0).toFixed(2));
    if (amount <= 0) return showToast('Este material está com custo R$ 0,00.');

    const txId = uid();
    await saveTransaction({
      id: txId,
      type: 'compra_estoque',
      date: mat.buyDate || todayISO(),
      amount,
      description: `Material avulso: ${mat.name} (${project.name})`,
      category: mat.category || 'Aviamento',
      paymentMethod: mat.paymentMethod || 'Pix',
      projectId: project.id,
      materialId: mat.id,
      createdAt: Date.now()
    }, false);

    mat.financeTxId = txId;
    await saveProject(project);
    renderMaterialsTab();
    showToast('Material avulso lançado no Financeiro!');
  }

  function openPromoteMaterialToStockModal(project, mat) {
    const unitType = mat.mode === 'weight' ? 'g' : 'un';
    const usedQty = mat.mode === 'weight' ? (Number(mat.usedWeightGrams ?? mat.qty) || 0) : (Number(mat.qty) || 0);
    const defaultInitQty = mat.mode === 'weight' ? (Number(mat.totalWeightGrams) || usedQty) : usedQty;
    const defaultTotalPaid = mat.mode === 'weight'
      ? (Number(mat.unitPrice) || Number(mat.totalCost) || 0)
      : (Number(mat.totalCost) || 0);
    const cats = [...getProductCategories()];
    if (mat.category && !cats.includes(mat.category)) cats.push(mat.category);
    const hasFinTx = Boolean(mat.financeTxId);

    openModal(`
      <h3 style="margin:0 0 6px;">Levar Material para o Estoque</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Já usado nesta peça: <strong>${formatQty(usedQty, unitType)}</strong>. Informe o total que você comprou — o app calcula a sobra automaticamente!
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
        <input id="chkPromDeduct" type="checkbox" ${project.status !== 'Em orçamento' ? 'checked' : ''} />
        <span>Descontar os ${formatQty(usedQty, unitType)} usados nesta peça do saldo</span>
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
      const rem = deduct ? Math.max(0, totQ - usedQty) : totQ;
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
      const deductedQty = deduct ? Math.min(totalQty, usedQty) : 0;
      const remainingQty = Math.max(0, Number((totalQty - deductedQty).toFixed(4)));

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
            note: `Enviado da peça: ${project.name}`,
            createdAt: Date.now()
          }
        ],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveInventoryItem(newStockItem, false);

      // Atualiza o material na peça para ficar vinculado ao novo item do estoque
      mat.name = colorLot ? `${name} (${colorLot})` : name;
      mat.category = category;
      mat.stockItemId = stockItemId;
      mat.unitPrice = unitPrice;
      mat.regularUnitPrice = regularUnitPrice;
      mat.totalCost = usedQty * unitPrice;
      mat.quoteCost = usedQty * regularUnitPrice;
      mat.deductedFromStock = deduct && deductedQty > 0;
      mat.allocations = mat.deductedFromStock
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

      await saveProject(project);
      closeModal();
      renderMaterialsTab();
      renderPricingTab();
      showToast('Material levado para o Estoque com sucesso!');
    };
  }

  function openEditSessionModal(project, session) {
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
      await saveProject(project);
      closeModal();
      updateTimerDisplay();
      renderSessionsList(project);
      renderPricingTab();
      showToast('Sessão atualizada!');
    };
  }

  function openEditMaterialModal(project, mat) {
    if (mat.stockItemId) {
      const unitT = mat.mode === 'weight' ? 'g' : 'un';
      const curQty = getMaterialQty(mat);
      const stockItem = state.inventory.find((i) => i.id === mat.stockItemId);
      const hadDeduction = getMaterialDeductedQty(mat) > 0.0001;

      openModal(`
        <h3 style="margin:0 0 6px;">Editar Material da Peça</h3>
        <p class="item-sub" style="margin:0 0 12px;">
          <strong>${escapeHtml(mat.name)}</strong>${stockItem ? ` · Vinculado ao Estoque` : ''}
        </p>
        <div class="form-grid">
          <div class="form-group full">
            <label for="edMatStockQty">${unitT === 'g' ? 'Gramas usadas (g) *' : 'Unidades usadas (un) *'}</label>
            <input id="edMatStockQty" type="number" step="0.1" min="0.1" value="${curQty}" autofocus />
          </div>
          <div class="form-group full">
            <label for="edMatStockQuote">Valor no orçamento (R$ — deixe vazio p/ recalcular)</label>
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
          await restoreStockFromMaterial(mat);
          mat.allocations = [];
          mat.deductedQty = 0;
          mat.deductedFromStock = false;
        }

        mat.qty = newQty;
        if (mat.mode === 'weight') mat.usedWeightGrams = newQty;

        const pQty = getProjectQuantity(project);
        const totalNeed = Number((newQty * pQty).toFixed(4));
        if (stockItem) {
          const sim = simulateFifoConsumption(stockItem, totalNeed);
          if (hadDeduction && sim.allocations.length > 0) {
            await applyStockDeduction(stockItem, sim.allocations);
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
          mat.totalCost = sim.realCost / pQty;
          mat.unitPrice = sim.latestUnitPrice;
          mat.regularUnitPrice = sim.latestRegularUnitPrice;
          mat.quoteCost = manualQuoteRaw !== '' ? Math.max(0, Number(manualQuoteRaw) || 0) : (sim.regularCost / pQty);
        } else {
          const ratio = curQty > 0 ? newQty / curQty : 1;
          mat.totalCost = (Number(mat.totalCost) || 0) * ratio;
          mat.quoteCost = manualQuoteRaw !== '' ? Math.max(0, Number(manualQuoteRaw) || 0) : (Number(mat.quoteCost ?? mat.totalCost) || 0) * ratio;
        }

        await saveProject(project);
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
            <label for="edAvUsedG">Gramas usadas (g) *</label>
            <input id="edAvUsedG" type="number" step="1" min="1" value="${Number(mat.usedWeightGrams ?? mat.qty) || 0}" />
          </div>
        ` : `
          <div class="form-group">
            <label for="edAvQty">Quantidade *</label>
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

      const curTx = mat.financeTxId ? state.transactions.find((t) => t.id === mat.financeTxId) : null;
      if (wantFin && totalCost > 0) {
        if (curTx) {
          curTx.amount = Number(totalCost.toFixed(2));
          curTx.date = buyDate;
          curTx.category = category;
          curTx.paymentMethod = paymentMethod;
          curTx.description = `Material avulso: ${name} (${project.name})`;
          await saveTransaction(curTx, false);
        } else {
          const txId = uid();
          await saveTransaction({
            id: txId,
            type: 'compra_estoque',
            date: buyDate,
            amount: Number(totalCost.toFixed(2)),
            description: `Material avulso: ${name} (${project.name})`,
            category,
            paymentMethod,
            projectId: project.id,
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

      await saveProject(project);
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

  async function updateProjectQuantity(project, rawQty) {
    if (!project) return;
    const newQty = Math.max(1, Math.floor(Number(rawQty) || 1));
    const oldQty = getProjectQuantity(project);
    if (newQty === oldQty) return;

    project.quantity = newQty;
    if (!project.timeMode) project.timeMode = 'unit';

    let restoredExcessCount = 0;
    let pendingExtraCount = 0;

    for (const mat of (project.materials || [])) {
      if (!mat.stockItemId) continue;
      const newTotalNeed = getMaterialTotalQty(mat, project);
      const curDeducted = getMaterialDeductedQty(mat, project);

      if (curDeducted > newTotalNeed + 0.0001) {
        // Reduziu quantidade abaixo do que já estava baixado: estorna e rebaixa exatamente o necessário
        const stockItem = state.inventory.find((i) => i.id === mat.stockItemId);
        await restoreStockFromMaterial(mat);
        mat.allocations = [];
        mat.deductedQty = 0;
        mat.deductedFromStock = false;

        if (stockItem && project.status !== 'Em orçamento') {
          const sim = simulateFifoConsumption(stockItem, newTotalNeed);
          if (sim.allocations.length > 0) {
            await applyStockDeduction(stockItem, sim.allocations);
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
        // Aumentou quantidade com baixa parcial existente: marca diferença pendente para completar
        mat.shortfallQty = Math.max(0, Number((newTotalNeed - curDeducted).toFixed(4)));
        mat.deductedFromStock = false;
        pendingExtraCount++;
      } else {
        mat.shortfallQty = newTotalNeed;
      }
    }

    await saveProject(project);
    renderPricingTab();
    renderMaterialsTab();

    if (restoredExcessCount > 0) {
      showToast(`Quantidade: ×${newQty} — excesso devolvido ao estoque!`);
    } else if (pendingExtraCount > 0) {
      showToast(`Quantidade: ×${newQty} — complete a baixa do restante na aba Materiais.`);
    }
  }

  // =========================================================================
  // 17B. BIBLIOTECA DE MODELOS PRONTOS (CATÁLOGO REUTILIZÁVEL — BOM)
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
    const suggestedUnitPrice = salesFeePct > 0 ? priceBeforeFee / (1 - salesFeePct / 100) : priceBeforeFee;

    return {
      resolvedMaterials,
      realMaterialsCost,
      quoteMaterialsCost,
      laborCost,
      suggestedUnitPrice,
      durationMs,
      updatedCount
    };
  }

  function openSaveModelModal(project) {
    if (!project) return;
    const pQty = getProjectQuantity(project);
    const rawMs = getProjectTotalMs(project);
    const unitMs = (pQty > 1 && project.timeMode === 'total') ? Math.round(rawMs / pQty) : rawMs;
    const totalMin = Math.round(unitMs / 60000);
    const initH = Math.floor(totalMin / 60);
    const initM = totalMin % 60;
    const linkedModel = project.modelId ? state.models.find((m) => m.id === project.modelId) : null;

    openModal(`
      <h3 style="margin:0 0 6px;">⭐ Salvar como Modelo Pronto</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Salva materiais (de 1 unidade), receita, foto e tempo médio para você puxar em segundos sempre que receber uma nova encomenda desta peça.
      </p>
      <div class="form-grid">
        <div class="form-group full">
          <label for="modName">Nome do Modelo *</label>
          <input id="modName" type="text" value="${escapeHtml(linkedModel ? linkedModel.name : project.name)}" placeholder="Ex: Chaveiro Estrela c/ Chocolate" autofocus />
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
          <span>Atualizar o modelo existente "${escapeHtml(linkedModel.name)}" (desmarque para criar uma cópia nova)</span>
        </label>
      ` : ''}
      <div class="item-sub" style="background:var(--surface-soft); border-radius:10px; padding:9px 10px; margin-bottom:12px;">
        📦 Inclui <strong>${(project.materials || []).length} ${(project.materials || []).length === 1 ? 'material' : 'materiais'}</strong> por unidade · Quando você puxar este modelo no futuro, os materiais do estoque já virão com os preços atualizados!
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelSaveMod" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmSaveMod" class="btn btn-sage" style="flex:1;">Salvar Modelo</button>
      </div>
    `);

    document.getElementById('btnCancelSaveMod').onclick = closeModal;
    document.getElementById('btnConfirmSaveMod').onclick = async () => {
      const name = document.getElementById('modName').value.trim();
      if (!name) return showToast('Informe o nome do modelo.');
      const h = Math.max(0, Number(document.getElementById('modHours').value) || 0);
      const m = Math.max(0, Number(document.getElementById('modMinutes').value) || 0);
      const avgDurationMs = (h * 60 + m) * 60 * 1000;
      const notes = document.getElementById('modNotes').value.trim();
      const updateExisting = Boolean(linkedModel && document.getElementById('chkUpdateExistingModel') && document.getElementById('chkUpdateExistingModel').checked);

      const cleanMaterials = (project.materials || []).map((mat) => ({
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
        needleMm: project.needleMm || '',
        difficulty: project.difficulty || 'Intermediário',
        yarnType: project.yarnType || '',
        colorLot: project.colorLot || '',
        gauge: project.gauge || '',
        dimensions: project.dimensions || '',
        finalWeightGrams: project.finalWeightGrams || '',
        hourlyRate: project.hourlyRate ?? state.settings.hourlyRate,
        overheadPercent: project.overheadPercent ?? state.settings.overheadPercent,
        profitMargin: project.profitMargin ?? state.settings.profitMargin,
        salesFeePercent: project.salesFeePercent ?? state.settings.salesFeePercent ?? 0,
        recipeUrl: project.recipeUrl || '',
        recipeText: project.recipeText || '',
        careInstructions: project.careInstructions || state.settings.careDefault,
        materials: cleanMaterials,
        images: (project.images || []).slice(0, 3).map((img) => ({ ...img, id: uid() })),
        createdAt: updateExisting ? (linkedModel.createdAt || Date.now()) : Date.now(),
        updatedAt: Date.now()
      };

      await saveModel(modelObj);
      project.modelId = modelObj.id;
      await saveProject(project, false);
      closeModal();
      showToast(updateExisting ? `Modelo "${name}" atualizado!` : `Modelo "${name}" salvo no catálogo!`);
    };
  }

  function openModelsLibraryModal(preselectClientId = '') {
    const renderList = (query = '') => {
      const q = query.trim().toLowerCase();
      const list = state.models
        .filter((m) => !q || (m.name || '').toLowerCase().includes(q) || (m.notes || '').toLowerCase().includes(q) || (m.yarnType || '').toLowerCase().includes(q))
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

      const container = document.getElementById('modelsLibList');
      if (list.length === 0) {
        container.innerHTML = `
          <div class="empty-state" style="padding:22px 10px;">
            <div style="font-size:2rem;">⭐</div>
            <h3 style="margin:6px 0;">Nenhum modelo pronto ainda</h3>
            <p class="item-sub">Entre em qualquer peça já montada e toque em <strong>⭐ Salvar Modelo</strong> para criar seu catálogo reutilizável (chaveiros, bolsas padrão, lembrancinhas...).</p>
          </div>
        `;
        return;
      }

      container.innerHTML = list.map((mod) => {
        const ev = evaluateModelPricing(mod);
        const cover = mod.images && mod.images.length > 0 ? mod.images[0].dataUrl : null;
        return `
          <div class="stock-card" style="margin-bottom:10px; box-shadow:none;">
            <div class="stock-top">
              <div class="project-thumb" style="width:56px;height:56px;font-size:1.3rem;">
                ${cover ? `<img src="${cover}" alt="${escapeHtml(mod.name)}" />` : '⭐'}
              </div>
              <div class="project-meta">
                <div class="project-name">${escapeHtml(mod.name)}</div>
                ${mod.notes ? `<div class="item-sub">${escapeHtml(mod.notes)}</div>` : ''}
                <div class="project-stats" style="margin-top:4px;">
                  <span>💰 <strong>${formatBRL(ev.suggestedUnitPrice)}</strong>/un</span>
                  <span>⏱ ${formatShortDuration(ev.durationMs)}/un</span>
                  <span>📦 ${(mod.materials || []).length} mat.</span>
                </div>
                ${ev.updatedCount > 0 ? `<div class="item-sub" style="color:var(--blue);font-weight:600;">↻ Preço atualizado pelo estoque atual</div>` : ''}
              </div>
            </div>
            <div class="stock-actions" style="margin-top:8px; padding-top:8px;">
              <button class="btn btn-sage btn-xs" data-use-model="${escapeHtml(mod.id)}">+ Criar Encomenda</button>
              <button class="btn btn-secondary btn-xs" data-edit-model="${escapeHtml(mod.id)}">✏️ Editar</button>
              <button class="btn btn-danger btn-xs" data-del-model="${escapeHtml(mod.id)}">✕</button>
            </div>
          </div>
        `;
      }).join('');

      container.querySelectorAll('[data-use-model]').forEach((btn) => {
        btn.onclick = () => {
          const mod = state.models.find((m) => m.id === btn.dataset.useModel);
          if (mod) openUseModelModal(mod, preselectClientId);
        };
      });
      container.querySelectorAll('[data-edit-model]').forEach((btn) => {
        btn.onclick = () => {
          const mod = state.models.find((m) => m.id === btn.dataset.editModel);
          if (mod) openEditModelModal(mod, preselectClientId);
        };
      });
      container.querySelectorAll('[data-del-model]').forEach((btn) => {
        btn.onclick = async () => {
          const mod = state.models.find((m) => m.id === btn.dataset.delModel);
          if (!mod || !confirm(`Excluir o modelo "${mod.name}" do catálogo? As peças já criadas não serão afetadas.`)) return;
          await dbDelete('models', mod.id);
          state.models = state.models.filter((m) => m.id !== mod.id);
          await markDataChanged();
          const b = document.getElementById('modelsCountBadge');
          if (b) b.textContent = state.models.length;
          renderList(document.getElementById('modelsLibSearch').value);
          showToast('Modelo excluído.');
        };
      });
    };

    openModal(`
      <h3 style="margin:0 0 6px;">⭐ Biblioteca de Modelos Prontos</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        Puxe qualquer peça pronta já com materiais, embalagem, receita e preços atualizados do estoque.
      </p>
      <div class="form-group">
        <input id="modelsLibSearch" type="search" placeholder="Buscar modelo (ex: chaveiro, coração, bolsa)..." />
      </div>
      <div id="modelsLibList" style="max-height:56vh; overflow-y:auto;"></div>
      <button id="btnCloseModelsLib" class="btn btn-secondary btn-block" style="margin-top:10px;">Fechar</button>
    `);

    renderList();
    document.getElementById('modelsLibSearch').oninput = (e) => renderList(e.target.value);
    document.getElementById('btnCloseModelsLib').onclick = closeModal;
  }

  function openEditModelModal(model, preselectClientId = '') {
    const totalMin = Math.round((Number(model.avgDurationMs) || 0) / 60000);
    const initH = Math.floor(totalMin / 60);
    const initM = totalMin % 60;

    openModal(`
      <h3 style="margin:0 0 10px;">Editar Modelo Pronto</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="edModName">Nome do Modelo *</label>
          <input id="edModName" type="text" value="${escapeHtml(model.name)}" />
        </div>
        <div class="form-group">
          <label for="edModH">Tempo médio / un (Horas)</label>
          <input id="edModH" type="number" min="0" value="${initH}" />
        </div>
        <div class="form-group">
          <label for="edModM">Minutos</label>
          <input id="edModM" type="number" min="0" max="59" value="${initM}" />
        </div>
        <div class="form-group full">
          <label for="edModNotes">Observação / Sazonalidade</label>
          <input id="edModNotes" type="text" value="${escapeHtml(model.notes || '')}" />
        </div>
      </div>
      <div class="item-sub" style="margin-bottom:10px;">
        💡 Dica: para alterar os materiais ou receita deste modelo, crie uma peça a partir dele, ajuste e clique em <strong>⭐ Salvar Modelo → Atualizar existente</strong>.
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelEdMod" class="btn btn-secondary" style="flex:1;">Voltar</button>
        <button id="btnSaveEdMod" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelEdMod').onclick = () => openModelsLibraryModal(preselectClientId);
    document.getElementById('btnSaveEdMod').onclick = async () => {
      const name = document.getElementById('edModName').value.trim();
      if (!name) return showToast('Informe o nome do modelo.');
      const h = Math.max(0, Number(document.getElementById('edModH').value) || 0);
      const m = Math.max(0, Number(document.getElementById('edModM').value) || 0);
      model.name = name;
      model.avgDurationMs = (h * 60 + m) * 60 * 1000;
      model.notes = document.getElementById('edModNotes').value.trim();
      await saveModel(model);
      openModelsLibraryModal(preselectClientId);
      showToast('Modelo atualizado!');
    };
  }

  function openUseModelModal(model, preselectClientId = '') {
    const ev = evaluateModelPricing(model);
    const sortedClients = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    const clientOptions = `<option value="">— Pronta entrega / Sem cliente —</option>` +
      sortedClients.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === preselectClientId ? 'selected' : ''}>${escapeHtml(c.name)}${c.phone ? ` (${escapeHtml(c.phone)})` : ''}</option>`).join('');

    openModal(`
      <h3 style="margin:0 0 6px;">Criar Encomenda de Modelo</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Modelo: <strong>${escapeHtml(model.name)}</strong> · Base unitária atualizada: <strong>${formatBRL(ev.suggestedUnitPrice)}/un</strong> (${formatShortDuration(ev.durationMs)}/un · ${ev.resolvedMaterials.length} mat.)
      </p>
      <div class="form-grid">
        <div class="form-group full">
          <label for="useModName">Nome da Peça / Pedido *</label>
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
        <button id="btnCancelUseMod" class="btn btn-secondary" style="flex:1;">Voltar</button>
        <button id="btnConfirmUseMod" class="btn btn-sage" style="flex:1;">Criar Peça</button>
      </div>
    `);

    const updatePreview = () => {
      const q = Math.max(1, Math.floor(Number(document.getElementById('useModQty').value) || 1));
      const tot = ev.suggestedUnitPrice * q;
      document.getElementById('useModPreview').innerHTML =
        `💰 <strong>Total estimado (${q} ${q === 1 ? 'un' : 'un'}): ${formatBRL(tot)}</strong>` +
        (q > 1 ? ` (${formatBRL(ev.suggestedUnitPrice)}/un × ${q})` : '') +
        `<br />⏱ Tempo total estimado: <strong>${formatShortDuration(ev.durationMs * q)}</strong>`;
    };
    updatePreview();
    document.getElementById('useModQty').oninput = updatePreview;
    document.getElementById('btnCancelUseMod').onclick = () => openModelsLibraryModal(preselectClientId);
    document.getElementById('btnNewCliUseMod').onclick = () => {
      openClientModal(null, (created) => openUseModelModal(model, created.id));
    };

    document.getElementById('btnConfirmUseMod').onclick = async () => {
      const name = document.getElementById('useModName').value.trim();
      if (!name) return showToast('Informe o nome da peça.');
      const qty = Math.max(1, Math.floor(Number(document.getElementById('useModQty').value) || 1));
      const status = document.getElementById('useModStatus').value;
      const clientId = document.getElementById('useModClientId').value;
      const linked = getClientById(clientId);
      const dueDate = document.getElementById('useModDue').value || '';

      const freshEv = evaluateModelPricing(model);
      const projectMaterials = freshEv.resolvedMaterials.map((m) => ({
        ...m,
        id: uid(),
        deductedFromStock: false,
        deductedQty: 0,
        shortfallQty: Number(((m.mode === 'weight' ? (Number(m.usedWeightGrams ?? m.qty) || 0) : (Number(m.qty) || 0)) * qty).toFixed(4)),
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

      const newProj = {
        id: uid(),
        modelId: model.id,
        name,
        quantity: qty,
        timeMode: 'unit',
        status,
        needleMm: model.needleMm || '',
        clientId: linked ? linked.id : '',
        clientName: linked ? linked.name : '',
        clientPhone: linked ? (linked.phone || '') : '',
        dueDate,
        difficulty: model.difficulty || 'Intermediário',
        yarnType: model.yarnType || '',
        colorLot: model.colorLot || '',
        gauge: model.gauge || '',
        dimensions: model.dimensions || '',
        finalWeightGrams: model.finalWeightGrams || '',
        hourlyRate: model.hourlyRate ?? state.settings.hourlyRate,
        overheadPercent: model.overheadPercent ?? state.settings.overheadPercent,
        profitMargin: model.profitMargin ?? state.settings.profitMargin,
        salesFeePercent: model.salesFeePercent ?? state.settings.salesFeePercent ?? 0,
        depositPaid: 0,
        depositMigrated: true,
        salePriceOverride: 0,
        discountPercent: 0,
        discountMode: '',
        rowCounter: 0,
        recipeUrl: model.recipeUrl || '',
        recipeText: model.recipeText || '',
        careInstructions: model.careInstructions || state.settings.careDefault,
        materials: projectMaterials,
        sessions: initialSessions,
        activeSessionStart: null,
        images: (model.images || []).map((img) => ({ ...img, id: uid() })),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await saveProject(newProj);
      closeModal();
      state.currentDetailTab = 'pricing';
      switchView('detail', newProj.id);
      showToast(`Peça criada (${qty}×) com preços atualizados!`);

      if (status !== 'Em orçamento' && getPendingStockMaterials(newProj).length > 0) {
        openDeductPromptModal(newProj, status);
      }
    };
  }

  // =========================================================================
  // 17C. FECHAR VENDA / PACOTE COM VÁRIAS PEÇAS (ORÇAMENTO, COBRANÇA E QUITAÇÃO)
  // =========================================================================
  function openMultiSaleModal(preselectClientId = '') {
    let filterCli = preselectClientId || '__all__';
    let showFullyPaid = false;
    let activeTab = 'pay'; // 'pay' | 'msg'
    let msgMode = 'cobranca'; // 'orcamento' | 'cobranca'
    const selectedIds = new Set();

    const getCandidates = () => {
      return state.projects
        .filter((p) => {
          if (filterCli === '__none__') return !p.clientId;
          if (filterCli !== '__all__') return p.clientId === filterCli;
          return true;
        })
        .filter((p) => {
          const c = calculatePricing(p);
          return showFullyPaid || c.balanceDue > 0.04 || p.status === 'Em orçamento';
        })
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    };

    // Pré-seleciona automaticamente quando veio de uma cliente específica
    if (preselectClientId) {
      getCandidates().forEach((p) => {
        const c = calculatePricing(p);
        if (c.balanceDue > 0.04) selectedIds.add(p.id);
      });
    }

    const sortedClients = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

    openModal(`
      <h3 style="margin:0 0 6px;">🛍️ Fechar Venda / Pacote (Várias Peças)</h3>
      <p class="item-sub" style="margin:0 0 10px;">
        Selecione as peças da venda para enviar <strong>1 mensagem única</strong> ou registrar <strong>1 pagamento</strong> quitando todas de uma vez.
      </p>

      <div class="form-grid" style="margin-bottom:6px;">
        <div class="form-group full" style="margin-bottom:4px;">
          <label for="msClientFilter">Filtrar peças por cliente</label>
          <select id="msClientFilter">
            <option value="__all__" ${filterCli === '__all__' ? 'selected' : ''}>Todas as peças em aberto</option>
            <option value="__none__" ${filterCli === '__none__' ? 'selected' : ''}>Pronta entrega / Sem cliente</option>
            ${sortedClients.map((c) => `<option value="${escapeHtml(c.id)}" ${filterCli === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
          </select>
        </div>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;">
        <label class="checkbox-row" style="margin:0; font-size:0.79rem;">
          <input id="chkMsShowPaid" type="checkbox" />
          <span>Incluir peças já quitadas</span>
        </label>
        <div style="display:flex; gap:6px;">
          <button id="btnMsSelectAll" type="button" class="btn btn-secondary btn-xs">Marcar todas</button>
          <button id="btnMsClearAll" type="button" class="btn btn-secondary btn-xs">Limpar</button>
        </div>
      </div>

      <div id="msProjectsList" style="max-height:24vh; overflow-y:auto; border:1px solid var(--border); border-radius:12px; padding:6px 10px; background:var(--bg); margin-bottom:10px;"></div>

      <div id="msTotalsBox" style="background:var(--sage-soft); border:1px solid #C8DFD0; border-radius:12px; padding:10px 12px; margin-bottom:10px; font-size:0.84rem;"></div>

      <div class="form-group" style="margin-bottom:10px;">
        <label for="msBundleDiscount">Desconto extra no pacote (R$ — opcional, rateado nas peças)</label>
        <input id="msBundleDiscount" type="number" step="0.5" min="0" placeholder="0.00" />
      </div>

      <div class="subtabs" id="msActionTabs" style="margin-bottom:10px;">
        <button type="button" class="subtab active" data-mstab="pay">💰 Receber / Quitar</button>
        <button type="button" class="subtab" data-mstab="msg">💬 Mensagem Única</button>
      </div>

      <!-- Painel 1: Pagamento do Pacote -->
      <div id="msPayPanel">
        <div id="msCreditPanel" class="hidden" style="background:var(--blue-soft); border:1px solid #C5DCEB; border-radius:12px; padding:10px; margin-bottom:10px;"></div>
        <div class="form-grid stack-xs">
          <div class="form-group">
            <label for="msCashAmount">Valor recebido agora (R$)</label>
            <input id="msCashAmount" type="number" step="0.01" min="0" value="0.00" />
          </div>
          <div class="form-group">
            <label for="msPayDate">Data</label>
            <input id="msPayDate" type="date" value="${todayISO()}" />
          </div>
          <div class="form-group">
            <label for="msPayMethod">Forma de pagamento</label>
            <select id="msPayMethod">
              <option value="Pix">Pix</option>
              <option value="Cartão">Cartão</option>
              <option value="Dinheiro">Dinheiro</option>
              <option value="Transferência">Transferência</option>
            </select>
          </div>
          <div class="form-group">
            <label for="msPayDesc">Descrição</label>
            <select id="msPayDesc">
              <option value="Venda em pacote">Venda em pacote</option>
              <option value="Sinal pacote (50%)">Sinal pacote (50%)</option>
              <option value="Pagamento final pacote">Pagamento final pacote</option>
            </select>
          </div>
        </div>
        <label class="checkbox-row">
          <input id="chkMsMarkDelivered" type="checkbox" checked />
          <span>Marcar peças quitadas como "Entregue"</span>
        </label>
        <div style="display:flex; gap:8px; margin-top:8px;">
          <button id="btnCancelMs1" class="btn btn-secondary" style="flex:1;">Fechar</button>
          <button id="btnConfirmMsPay" class="btn btn-sage" style="flex:1;">Confirmar Pagamento</button>
        </div>
      </div>

      <!-- Painel 2: Mensagem Única do Pacote -->
      <div id="msMsgPanel" class="hidden">
        <div class="subtabs" id="msMsgTypeTabs" style="margin-bottom:8px;">
          <button type="button" class="subtab" data-msmsg="orcamento">📋 Orçamento</button>
          <button type="button" class="subtab active" data-msmsg="cobranca">✅ Cobrança</button>
        </div>
        <div style="display:flex; gap:12px; flex-wrap:wrap; margin-bottom:6px;">
          <label class="checkbox-row" style="margin:0; font-size:0.8rem;">
            <input id="chkMsIncPix" type="checkbox" checked />
            <span>Incluir Pix</span>
          </label>
          <label class="checkbox-row" style="margin:0; font-size:0.8rem;">
            <input id="chkMsIncCare" type="checkbox" checked />
            <span>Incluir cuidados</span>
          </label>
        </div>
        <div class="form-group">
          <textarea id="msMsgPreview" style="min-height:165px;"></textarea>
        </div>
        <div style="display:flex; gap:8px;">
          <button id="btnCancelMs2" class="btn btn-secondary">Fechar</button>
          <button id="btnCopyMsMsg" class="btn btn-secondary" style="flex:1;">📋 Copiar</button>
          <button id="btnWhatsMsMsg" class="btn btn-sage" style="flex:1;">💬 WhatsApp</button>
        </div>
      </div>
    `);

    const getSelectedProjects = () => {
      return state.projects.filter((p) => selectedIds.has(p.id));
    };

    const getCommonClient = (selProjs) => {
      if (filterCli !== '__all__' && filterCli !== '__none__') {
        return getClientById(filterCli);
      }
      const cids = [...new Set(selProjs.map((p) => p.clientId).filter(Boolean))];
      return cids.length === 1 ? getClientById(cids[0]) : null;
    };

    const buildBundleMessage = () => {
      const selProjs = getSelectedProjects();
      const ta = document.getElementById('msMsgPreview');
      if (selProjs.length === 0) {
        ta.value = 'Selecione ao menos 1 peça acima para gerar a mensagem do pacote.';
        return;
      }

      const cli = getCommonClient(selProjs);
      const cliName = cli ? cli.name : (selProjs[0].clientName || 'cliente');
      const bundleDisc = Math.max(0, Number(document.getElementById('msBundleDiscount').value) || 0);
      const incPix = document.getElementById('chkMsIncPix').checked;
      const incCare = document.getElementById('chkMsIncCare').checked;

      let sumPrice = 0;
      let sumPaid = 0;
      const itemLines = selProjs.map((p) => {
        const c = calculatePricing(p);
        sumPrice += c.finalPrice;
        sumPaid += c.depositPaid;
        const qtyPrefix = c.quantity > 1 ? `${c.quantity}× ` : '';
        const unitNote = c.quantity > 1 ? ` (${formatBRL(c.unitFinalPrice)}/un)` : '';
        return `• ${qtyPrefix}*${p.name}*${unitNote}: ${formatBRL(c.finalPrice)}`;
      });

      const appliedDisc = Math.min(bundleDisc, Math.max(0, sumPrice - sumPaid));
      const finalTotal = Math.max(0, sumPrice - appliedDisc);
      const finalBalance = Math.max(0, finalTotal - sumPaid);
      const pixKey = (state.settings.pixKey || '').trim();
      const careTxt = (state.settings.careDefault || '').trim();

      const lines = [];
      if (msgMode === 'orcamento') {
        lines.push(`Olá, ${cliName}! Tudo bem? 🧶`);
        lines.push('');
        lines.push(`Segue o orçamento do seu pedido (${selProjs.length} ${selProjs.length === 1 ? 'item' : 'itens'}):`);
      } else {
        lines.push(`Olá, ${cliName}! Segue o resumo do seu pedido (${selProjs.length} ${selProjs.length === 1 ? 'item' : 'itens'}) ✨🧶`);
      }
      lines.push('');
      lines.push(...itemLines);
      lines.push('');
      if (appliedDisc > 0.01) {
        lines.push(`• *Subtotal:* ${formatBRL(sumPrice)}`);
        lines.push(`• *Desconto especial:* −${formatBRL(appliedDisc)}`);
      }
      lines.push(`• *Valor total:* ${formatBRL(finalTotal)}`);
      if (sumPaid > 0.01) {
        lines.push(`• *Já pago:* ${formatBRL(sumPaid)}`);
        lines.push(`• *Restante a pagar:* ${formatBRL(finalBalance)}`);
      } else if (msgMode === 'orcamento') {
        lines.push(`• *Sinal (50%):* ${formatBRL(finalTotal / 2)}`);
      }
      if (incPix && pixKey) {
        lines.push(`• *Chave Pix:* ${pixKey}`);
      }
      if (incCare && careTxt) {
        lines.push('');
        lines.push('✨ *Cuidados com suas peças:*');
        lines.push(careTxt);
      }
      ta.value = lines.join('\n');
    };

    const refreshSummaryAndPay = (recalcAmounts = true) => {
      const selProjs = getSelectedProjects();
      const bundleDisc = Math.max(0, Number(document.getElementById('msBundleDiscount').value) || 0);

      let sumPrice = 0;
      let sumPaid = 0;
      let sumDue = 0;
      let totalUnits = 0;
      selProjs.forEach((p) => {
        const c = calculatePricing(p);
        sumPrice += c.finalPrice;
        sumPaid += c.depositPaid;
        sumDue += c.balanceDue;
        totalUnits += c.quantity;
      });

      const appliedDisc = Math.min(bundleDisc, sumDue);
      const netDue = Math.max(0, Number((sumDue - appliedDisc).toFixed(2)));

      const totalsEl = document.getElementById('msTotalsBox');
      if (selProjs.length === 0) {
        totalsEl.innerHTML = 'Selecione 1 ou mais peças acima para calcular o total da venda.';
      } else {
        totalsEl.innerHTML =
          `<strong>${selProjs.length} ${selProjs.length === 1 ? 'item selecionado' : 'itens selecionados'}</strong> (${totalUnits} ${totalUnits === 1 ? 'peça' : 'peças'})` +
          `<br />Total: <strong>${formatBRL(sumPrice)}</strong>` +
          (appliedDisc > 0.01 ? ` · Desc.: <strong style="color:var(--primary-dark);">−${formatBRL(appliedDisc)}</strong>` : '') +
          (sumPaid > 0.01 ? ` · Pago: <strong style="color:var(--sage);">${formatBRL(sumPaid)}</strong>` : '') +
          ` · <strong>Falta receber: ${formatBRL(netDue)}</strong>`;
      }

      // Crédito da cliente em comum
      const commonCli = getCommonClient(selProjs);
      const cliCred = commonCli ? Math.max(0, Number(commonCli.creditBalance) || 0) : 0;
      const credPanel = document.getElementById('msCreditPanel');

      if (commonCli && cliCred > 0.009 && netDue > 0.009) {
        const prevChk = document.getElementById('chkMsUseCred');
        const wasChecked = prevChk ? prevChk.checked : true;
        const maxCred = Number(Math.min(cliCred, netDue).toFixed(2));
        credPanel.innerHTML = `
          <div style="font-weight:700; font-size:0.84rem; color:var(--blue); margin-bottom:4px;">
            💳 Crédito disponível de ${escapeHtml(commonCli.name)}: ${formatBRL(cliCred)}
          </div>
          <label class="checkbox-row" style="margin:2px 0 6px; font-size:0.82rem;">
            <input id="chkMsUseCred" type="checkbox" ${wasChecked ? 'checked' : ''} />
            <span>Abater crédito neste pacote</span>
          </label>
          <div id="msCredAmtWrap" class="${wasChecked ? '' : 'hidden'}">
            <label for="msCredAmount">Valor a abater do crédito (R$)</label>
            <input id="msCredAmount" type="number" step="0.01" min="0" max="${cliCred.toFixed(2)}" value="${maxCred.toFixed(2)}" />
          </div>
        `;
        credPanel.classList.remove('hidden');

        const syncCashWithCred = () => {
          const useC = document.getElementById('chkMsUseCred').checked;
          document.getElementById('msCredAmtWrap').classList.toggle('hidden', !useC);
          const cVal = useC ? Math.min(cliCred, Math.max(0, Number(document.getElementById('msCredAmount').value) || 0)) : 0;
          document.getElementById('msCashAmount').value = Math.max(0, netDue - cVal).toFixed(2);
        };
        document.getElementById('chkMsUseCred').onchange = syncCashWithCred;
        document.getElementById('msCredAmount').oninput = syncCashWithCred;
        if (recalcAmounts) syncCashWithCred();
      } else {
        credPanel.classList.add('hidden');
        credPanel.innerHTML = '';
        if (recalcAmounts) {
          document.getElementById('msCashAmount').value = netDue.toFixed(2);
        }
      }

      buildBundleMessage();
    };

    const renderList = () => {
      const list = getCandidates();
      const el = document.getElementById('msProjectsList');
      if (list.length === 0) {
        el.innerHTML = '<div class="item-sub" style="padding:8px 0;">Nenhuma peça encontrada para este filtro.</div>';
        refreshSummaryAndPay(true);
        return;
      }

      el.innerHTML = list.map((p) => {
        const c = calculatePricing(p);
        const checked = selectedIds.has(p.id);
        return `
          <label class="item-row" style="padding:7px 0; cursor:pointer;">
            <div style="display:flex; align-items:flex-start; gap:8px; min-width:0; flex:1;">
              <input type="checkbox" data-ms-pick="${escapeHtml(p.id)}" ${checked ? 'checked' : ''} style="width:18px;height:18px;margin-top:2px;flex-shrink:0;accent-color:var(--primary);" />
              <div class="item-info">
                <div class="item-title" style="font-size:0.86rem;">
                  ${c.quantity > 1 ? `<span class="status-pill blue">×${c.quantity}</span> ` : ''}${escapeHtml(p.name)}
                </div>
                <div class="item-sub">
                  <span class="status-pill ${slugStatus(p.status)}">${escapeHtml(p.status)}</span>
                  ${p.clientName ? ` · ${escapeHtml(p.clientName)}` : ''}
                </div>
              </div>
            </div>
            <div style="text-align:right; flex-shrink:0; font-size:0.82rem;">
              <strong>${formatBRL(c.finalPrice)}</strong>
              <div class="item-sub" style="color:${c.balanceDue > 0.04 ? 'var(--primary-dark)' : 'var(--sage)'};">
                ${c.balanceDue > 0.04 ? `Falta ${formatBRL(c.balanceDue)}` : 'Quitado'}
              </div>
            </div>
          </label>
        `;
      }).join('');

      el.querySelectorAll('[data-ms-pick]').forEach((chk) => {
        chk.onchange = () => {
          if (chk.checked) selectedIds.add(chk.dataset.msPick);
          else selectedIds.delete(chk.dataset.msPick);
          refreshSummaryAndPay(true);
        };
      });

      refreshSummaryAndPay(true);
    };

    document.getElementById('msClientFilter').onchange = (e) => {
      filterCli = e.target.value;
      selectedIds.clear();
      if (filterCli !== '__all__') {
        getCandidates().forEach((p) => {
          if (calculatePricing(p).balanceDue > 0.04) selectedIds.add(p.id);
        });
      }
      renderList();
    };
    document.getElementById('chkMsShowPaid').onchange = (e) => {
      showFullyPaid = e.target.checked;
      renderList();
    };
    document.getElementById('btnMsSelectAll').onclick = () => {
      getCandidates().forEach((p) => selectedIds.add(p.id));
      renderList();
    };
    document.getElementById('btnMsClearAll').onclick = () => {
      selectedIds.clear();
      renderList();
    };
    document.getElementById('msBundleDiscount').oninput = () => refreshSummaryAndPay(true);

    document.querySelectorAll('#msActionTabs .subtab').forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.mstab;
        document.querySelectorAll('#msActionTabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.mstab === activeTab));
        document.getElementById('msPayPanel').classList.toggle('hidden', activeTab !== 'pay');
        document.getElementById('msMsgPanel').classList.toggle('hidden', activeTab !== 'msg');
        if (activeTab === 'msg') buildBundleMessage();
      };
    });

    document.querySelectorAll('#msMsgTypeTabs .subtab').forEach((btn) => {
      btn.onclick = () => {
        msgMode = btn.dataset.msmsg;
        document.querySelectorAll('#msMsgTypeTabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.msmsg === msgMode));
        buildBundleMessage();
      };
    });
    document.getElementById('chkMsIncPix').onchange = buildBundleMessage;
    document.getElementById('chkMsIncCare').onchange = buildBundleMessage;

    document.getElementById('btnCancelMs1').onclick = closeModal;
    document.getElementById('btnCancelMs2').onclick = closeModal;

    document.getElementById('btnCopyMsMsg').onclick = async () => {
      const txt = document.getElementById('msMsgPreview').value;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Mensagem do pacote copiada!');
      } catch {
        document.getElementById('msMsgPreview').select();
        document.execCommand('copy');
        showToast('Mensagem copiada!');
      }
    };

    document.getElementById('btnWhatsMsMsg').onclick = () => {
      const selProjs = getSelectedProjects();
      const cli = getCommonClient(selProjs);
      const phone = (cli && cli.phone) || (selProjs[0] && selProjs[0].clientPhone) || '';
      window.open(buildWhatsUrl(phone, document.getElementById('msMsgPreview').value), '_blank');
    };

    document.getElementById('btnConfirmMsPay').onclick = async () => {
      const selProjs = getSelectedProjects();
      if (selProjs.length === 0) return showToast('Selecione ao menos 1 peça.');

      const bundleDisc = Math.max(0, Number(document.getElementById('msBundleDiscount').value) || 0);
      const cashAmount = Math.max(0, Number((Number(document.getElementById('msCashAmount').value) || 0).toFixed(2)));
      const date = document.getElementById('msPayDate').value || todayISO();
      const paymentMethod = document.getElementById('msPayMethod').value;
      const descPrefix = document.getElementById('msPayDesc').value;
      const markDel = document.getElementById('chkMsMarkDelivered').checked;

      const commonCli = getCommonClient(selProjs);
      const cliCred = commonCli ? Math.max(0, Number(commonCli.creditBalance) || 0) : 0;
      const chkCredEl = document.getElementById('chkMsUseCred');
      const useCred = Boolean(commonCli && chkCredEl && chkCredEl.checked);
      const creditToUse = useCred ? Math.max(0, Number((Number(document.getElementById('msCredAmount').value) || 0).toFixed(2))) : 0;

      if (creditToUse > cliCred + 0.01) {
        return showToast(`Crédito máximo disponível: ${formatBRL(cliCred)}.`);
      }
      if ((creditToUse + cashAmount) <= 0.009) {
        return showToast('Informe um valor recebido ou um valor de crédito maior que zero.');
      }

      // 1. Aplica eventual desconto do pacote proporcionalmente nas peças selecionadas
      const duesBefore = selProjs.map((p) => calculatePricing(p).balanceDue);
      const sumDueBefore = duesBefore.reduce((a, b) => a + b, 0);
      const appliedDisc = Math.min(bundleDisc, sumDueBefore);

      if (appliedDisc > 0.01 && sumDueBefore > 0.01) {
        let discLeft = appliedDisc;
        for (let i = 0; i < selProjs.length; i++) {
          const p = selProjs[i];
          const c = calculatePricing(p);
          const share = i === selProjs.length - 1
            ? discLeft
            : Number(((c.balanceDue / sumDueBefore) * appliedDisc).toFixed(2));
          const realShare = Math.min(share, c.balanceDue);
          discLeft = Math.max(0, Number((discLeft - realShare).toFixed(2)));
          if (realShare > 0.009) {
            const newFinal = Math.max(c.depositPaid, Number((c.finalPrice - realShare).toFixed(2)));
            p.discountMode = 'fixed';
            p.salePriceOverride = newFinal;
            const cNew = calculatePricing(p);
            p.discountPercent = cNew.effectiveDiscountPct > 0.05 ? Number(cNew.effectiveDiscountPct.toFixed(1)) : 0;
          }
        }
      }

      // 2. Rateia crédito e pagamento novo pelas peças selecionadas
      const saleGroupId = uid();
      const groupTag = selProjs.length > 1 ? ` (${selProjs.length} itens)` : '';
      let remCredit = creditToUse;
      let remCash = cashAmount;
      const promotedFromBudgetWithPending = [];

      if (creditToUse > 0 && commonCli) {
        commonCli.creditBalance = Math.max(0, Number((cliCred - creditToUse).toFixed(2)));
        await saveClient(commonCli, false);
      }

      for (let i = 0; i < selProjs.length; i++) {
        const p = selProjs[i];
        const prevStatus = p.status;
        const c = calculatePricing(p);
        let dueForPiece = c.balanceDue;

        if (remCredit > 0.009 && dueForPiece > 0.009) {
          const takeCred = Number(Math.min(remCredit, dueForPiece).toFixed(2));
          remCredit = Number((remCredit - takeCred).toFixed(2));
          dueForPiece = Number((dueForPiece - takeCred).toFixed(2));

          await saveTransaction({
            id: uid(),
            type: 'credito_usado',
            saleGroupId,
            date,
            amount: takeCred,
            description: `Abatimento crédito${groupTag} — ${p.name}${p.clientName ? ` (${p.clientName})` : ''}`,
            category: 'Abatimento Crédito',
            paymentMethod: 'Crédito Cliente',
            projectId: p.id,
            clientId: p.clientId || (commonCli ? commonCli.id : ''),
            createdAt: Date.now()
          }, false);
        }

        if (remCash > 0.009 && (dueForPiece > 0.009 || i === selProjs.length - 1)) {
          const takeCash = i === selProjs.length - 1
            ? remCash
            : Number(Math.min(remCash, dueForPiece).toFixed(2));
          if (takeCash > 0.009) {
            remCash = Number((remCash - takeCash).toFixed(2));
            await saveTransaction({
              id: uid(),
              type: 'venda',
              saleGroupId,
              date,
              amount: takeCash,
              description: `${descPrefix}${groupTag} — ${p.name}${p.clientName ? ` (${p.clientName})` : ''}`,
              category: 'Venda / Encomenda',
              paymentMethod,
              projectId: p.id,
              clientId: p.clientId || (commonCli ? commonCli.id : ''),
              createdAt: Date.now()
            }, false);
          }
        }

        p.depositPaid = getProjectPaidTotal(p);
        const cAfter = calculatePricing(p);
        if (markDel && cAfter.balanceDue <= 0.05) {
          p.status = 'Entregue';
          if (prevStatus === 'Em orçamento' && getPendingStockMaterials(p).length > 0) {
            promotedFromBudgetWithPending.push(p);
          }
        }
        await saveProject(p, false);
      }

      await markDataChanged();
      closeModal();
      if (state.currentView === 'projects') renderProjectsView();
      else if (state.currentView === 'clients') renderClientsView();
      else if (state.currentView === 'detail') renderDetail();

      showToast(`Venda fechada (${selProjs.length} ${selProjs.length === 1 ? 'item' : 'itens'}) — ${formatBRL(creditToUse + cashAmount)} registrados!`);

      if (promotedFromBudgetWithPending.length > 0) {
        const totPendingMats = promotedFromBudgetWithPending.reduce((acc, proj) => acc + getPendingStockMaterials(proj).length, 0);
        if (confirm(`${promotedFromBudgetWithPending.length} peça(s) saíram de "Em orçamento" para "Entregue" e têm ${totPendingMats} material(is) sem baixa. Deseja dar baixa automática no estoque agora (PEPS)?`)) {
          for (const proj of promotedFromBudgetWithPending) {
            await deductAllPendingMaterials(proj, true);
          }
          showToast('Baixa automática no estoque concluída!');
        }
      }
    };

    renderList();
  }

  async function applyReplacementPricesToProject() {
    const p = getCurrentProject();
    if (!p) return;
    const { hikes } = checkProjectPriceHikes(p);
    if (hikes.length === 0) return;

    for (const h of hikes) {
      h.material.quoteCost = h.currentReplacement;
    }
    await saveProject(p);
    renderMaterialsTab();
    renderPricingTab();
    showToast('Orçamento atualizado pelo valor atual do estoque!');
  }

  // =========================================================================
  // 18. BACKUP (DOWNLOAD + WEB SHARE API) & RESTAURAÇÃO (v1/v2/v3)
  // =========================================================================
  function buildBackupBlob() {
    const payload = {
      app: 'AtelieCrochePWA',
      version: 4,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
      models: state.models,
      clients: state.clients,
      inventory: state.inventory,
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
    URL.revokeObjectURL(url);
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

      const invList = Array.isArray(data.inventory)
        ? data.inventory
        : (Array.isArray(data.yarns) ? data.yarns.map(convertV1YarnToInventory) : []);
      const txList = Array.isArray(data.transactions) ? data.transactions : [];
      const cliList = Array.isArray(data.clients) ? data.clients : [];
      const modList = Array.isArray(data.models) ? data.models : [];

      if (!confirm(`Restaurar ${data.projects.length} peça(s), ${modList.length} modelo(s), ${cliList.length} cliente(s), ${invList.length} item(ns) no estoque e ${txList.length} lançamento(s)? Isso substituirá os dados atuais deste aparelho.`)) {
        return;
      }

      await dbClear('projects');
      await dbClear('models');
      await dbClear('clients');
      await dbClear('inventory');
      await dbClear('transactions');
      for (const proj of data.projects) await dbPut('projects', proj);
      for (const mod of modList) await dbPut('models', mod);
      for (const cli of cliList) await dbPut('clients', cli);
      for (const inv of invList) await dbPut('inventory', inv);
      for (const tx of txList) await dbPut('transactions', tx);

      if (data.settings) {
        const merged = {
          ...DEFAULT_SETTINGS,
          ...data.settings,
          key: 'app_defaults',
          productCategories: Array.isArray(data.settings.productCategories) && data.settings.productCategories.length > 0
            ? data.settings.productCategories
            : DEFAULT_CATEGORIES,
          messageTemplates: Array.isArray(data.settings.messageTemplates) && data.settings.messageTemplates.length > 0
            ? data.settings.messageTemplates
            : DEFAULT_TEMPLATES
        };
        await dbPut('settings', merged);
      }

      await loadAllData();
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
    document.getElementById('topStatusBadge').addEventListener('click', openQuickStatusModal);
    document.getElementById('btnTopAction').addEventListener('click', () => {
      if (state.currentView === 'projects') openNewProjectModal();
      else if (state.currentView === 'clients') openClientModal();
      else if (state.currentView === 'stock') openStockItemModal();
      else if (state.currentView === 'finance') openManualFinanceModal();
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
      if (id) {
        state.currentDetailTab = 'timer';
        switchView('detail', id);
      }
    });

    // Barra rápida na Lista de Peças (Modelos & Venda em Pacote)
    document.getElementById('btnOpenModelsLibrary').addEventListener('click', () => openModelsLibraryModal());
    document.getElementById('btnOpenMultiSale').addEventListener('click', () => openMultiSaleModal());

    // Quantidade na Peça (×1, ×3, ×5...) & Salvar como Modelo
    document.getElementById('btnQtyMinus').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      const cur = getProjectQuantity(p);
      if (cur > 1) await updateProjectQuantity(p, cur - 1);
    });
    document.getElementById('btnQtyPlus').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      await updateProjectQuantity(p, getProjectQuantity(p) + 1);
    });
    document.getElementById('inpProjectQty').addEventListener('change', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      const val = Math.max(1, Math.floor(Number(e.target.value) || 1));
      e.target.value = val;
      await updateProjectQuantity(p, val);
    });
    document.getElementById('chkTimePerUnit').addEventListener('change', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      p.timeMode = e.target.checked ? 'unit' : 'total';
      await saveProject(p, false);
      renderPricingTab();
    });
    document.getElementById('btnSaveModelFromPricing').addEventListener('click', () => {
      const p = getCurrentProject();
      if (p) openSaveModelModal(p);
    });
    document.getElementById('btnSaveModelFromSpec').addEventListener('click', () => {
      const p = getCurrentProject();
      if (p) openSaveModelModal(p);
    });

    // Lista de Peças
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
    document.getElementById('projectsList').addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-project]');
      if (!card) return;
      state.currentDetailTab = 'timer';
      switchView('detail', card.dataset.openProject);
    });

    // Subtabs do Detalhe
    document.querySelectorAll('#detailTabs .subtab').forEach((btn) => {
      btn.addEventListener('click', () => switchDetailTab(btn.dataset.tab));
    });

    // Cronômetro & Contador
    document.getElementById('btnTimerToggle').addEventListener('click', toggleTimer);
    document.getElementById('btnManualTime').addEventListener('click', openManualTimeModal);

    const updateCounter = async (delta, reset = false) => {
      const p = getCurrentProject();
      if (!p) return;
      p.rowCounter = reset ? 0 : Math.max(0, (p.rowCounter || 0) + delta);
      await saveProject(p, false);
      document.getElementById('counterValue').textContent = p.rowCounter;
    };
    document.getElementById('btnCounterPlus').addEventListener('click', () => updateCounter(1));
    document.getElementById('btnCounterMinus').addEventListener('click', () => updateCounter(-1));
    document.getElementById('btnResetCounter').addEventListener('click', () => {
      if (confirm('Zerar contador de carreiras?')) updateCounter(0, true);
    });

    document.getElementById('sessionsList').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-edit-session]');
      if (editBtn) {
        const p = getCurrentProject();
        if (!p) return;
        const ses = (p.sessions || []).find((s) => s.id === editBtn.dataset.editSession);
        if (ses) openEditSessionModal(p, ses);
        return;
      }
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

    // Materiais (Estoque + Avulso + Reajuste)
    document.getElementById('btnPickFromStock').addEventListener('click', openStockPickerModal);
    document.getElementById('btnClearStockPick').addEventListener('click', () => {
      state.selectedStockItemId = null;
      renderSelectedStockBox();
    });
    document.getElementById('selStockUseQty').addEventListener('input', updateStockUsePreview);
    document.getElementById('btnConfirmStockMat').addEventListener('click', confirmStockMaterialToProject);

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

    document.getElementById('btnAddManualMaterial').addEventListener('click', addManualMaterialToProject);

    document.getElementById('pendingDeductBanner').addEventListener('click', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      if (e.target.closest('[data-deduct-all-pending]')) {
        await deductAllPendingMaterials(p);
      } else if (e.target.closest('[data-revert-all-deducted]')) {
        await revertAllDeductedMaterials(p);
      }
    });

    document.getElementById('materialsList').addEventListener('click', async (e) => {
      const p = getCurrentProject();
      if (!p) return;

      const editMatBtn = e.target.closest('[data-edit-mat]');
      if (editMatBtn) {
        const mat = (p.materials || []).find((m) => m.id === editMatBtn.dataset.editMat);
        if (mat) openEditMaterialModal(p, mat);
        return;
      }

      const deductBtn = e.target.closest('[data-deduct-mat]');
      if (deductBtn) {
        const mat = (p.materials || []).find((m) => m.id === deductBtn.dataset.deductMat);
        if (mat) await deductSingleMaterial(p, mat);
        return;
      }

      const promoteBtn = e.target.closest('[data-promote-mat]');
      if (promoteBtn) {
        const mat = (p.materials || []).find((m) => m.id === promoteBtn.dataset.promoteMat);
        if (mat) openPromoteMaterialToStockModal(p, mat);
        return;
      }

      const finBtn = e.target.closest('[data-fin-mat]');
      if (finBtn) {
        const mat = (p.materials || []).find((m) => m.id === finBtn.dataset.finMat);
        if (mat) await launchExistingAvulsoToFinance(p, mat);
        return;
      }

      const btn = e.target.closest('[data-del-mat]');
      if (!btn) return;
      const mat = (p.materials || []).find((m) => m.id === btn.dataset.delMat);
      if (!mat) return;

      const restored = await restoreStockFromMaterial(mat);
      let removedFin = false;
      if (!mat.stockItemId && mat.financeTxId) {
        await dbDelete('transactions', mat.financeTxId);
        state.transactions = state.transactions.filter((t) => t.id !== mat.financeTxId);
        removedFin = true;
      }
      p.materials = (p.materials || []).filter((m) => m.id !== mat.id);
      await saveProject(p);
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

    // Vínculo de Cliente na Ficha da Peça
    document.getElementById('specClientId').addEventListener('change', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      const cid = e.target.value;
      p.clientId = cid;
      const linked = getClientById(cid);
      if (linked) {
        p.clientName = linked.name;
        p.clientPhone = linked.phone || '';
        document.getElementById('specClientName').value = p.clientName;
        document.getElementById('specClientPhone').value = p.clientPhone;
      }
      await saveProject(p);
      populateSpecClientSelect(p);
      refreshQuotePreview();
    });

    document.getElementById('btnQuickAddClientSpec').addEventListener('click', () => {
      const p = getCurrentProject();
      if (!p) return;
      openClientModal(null, async (saved) => {
        p.clientId = saved.id;
        p.clientName = saved.name;
        p.clientPhone = saved.phone || '';
        document.getElementById('specClientName').value = p.clientName;
        document.getElementById('specClientPhone').value = p.clientPhone;
        await saveProject(p);
        populateSpecClientSelect(p);
      });
    });

    // Desconto (%) <-> Valor final fechado (bidirecional)
    document.getElementById('inpDiscountPercent').addEventListener('input', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      const raw = e.target.value;
      const val = Number(raw);
      if (raw === '' || isNaN(val) || val <= 0) {
        p.discountMode = '';
        p.discountPercent = 0;
        p.salePriceOverride = 0;
      } else {
        p.discountMode = 'percent';
        p.discountPercent = Math.min(100, Math.max(0, val));
        p.salePriceOverride = 0;
      }
      await saveProject(p, false);
      syncPricingDiscountInputs(p, 'discount');
      renderPricingHeroOnly();
      const c = calculatePricing(p);
      document.getElementById('balanceDueRow').innerHTML = c.depositPaid > 0
        ? `Recebido: <strong style="color:var(--sage);">${formatBRL(c.depositPaid)}</strong> · Falta receber: <strong style="color:var(--primary-dark);">${formatBRL(c.balanceDue)}</strong>`
        : `Nenhum pagamento registrado ainda · Falta receber: ${formatBRL(c.finalPrice)}`;
      refreshQuotePreview();
    });

    document.getElementById('inpSalePriceOverride').addEventListener('input', async (e) => {
      const p = getCurrentProject();
      if (!p) return;
      const raw = e.target.value;
      const val = Number(raw);
      if (raw === '' || isNaN(val) || val <= 0) {
        p.discountMode = '';
        p.salePriceOverride = 0;
        p.discountPercent = 0;
      } else {
        p.discountMode = 'fixed';
        p.salePriceOverride = val;
        const cTmp = calculatePricing(p);
        p.discountPercent = cTmp.effectiveDiscountPct > 0.05 ? Number(cTmp.effectiveDiscountPct.toFixed(1)) : 0;
      }
      await saveProject(p, false);
      syncPricingDiscountInputs(p, 'override');
      renderPricingHeroOnly();
      const c = calculatePricing(p);
      document.getElementById('balanceDueRow').innerHTML = c.depositPaid > 0
        ? `Recebido: <strong style="color:var(--sage);">${formatBRL(c.depositPaid)}</strong> · Falta receber: <strong style="color:var(--primary-dark);">${formatBRL(c.balanceDue)}</strong>`
        : `Nenhum pagamento registrado ainda · Falta receber: ${formatBRL(c.finalPrice)}`;
      refreshQuotePreview();
    });

    document.getElementById('btnResetPriceOverride').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      p.discountMode = '';
      p.salePriceOverride = 0;
      p.discountPercent = 0;
      await saveProject(p, false);
      renderPricingTab();
      showToast('Voltando ao preço sugerido.');
    });

    // Auto-salvamento dos campos da Peça
    const fieldBindings = [
      ['inpHourlyRate', 'hourlyRate', Number],
      ['inpOverhead', 'overheadPercent', Number],
      ['inpProfitMargin', 'profitMargin', Number],
      ['inpSalesFee', 'salesFeePercent', Number],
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
        const prevVal = p[prop];
        if (prop === 'status') {
          await handleProjectStatusChange(p, el.value);
          return;
        }
        p[prop] = caster === Number ? (Number(el.value) || 0) : el.value;
        if (prop === 'name') {
          document.getElementById('topTitle').textContent = p.name || 'Sem nome';
        }
        await saveProject(p, false);

        if (['hourlyRate', 'overheadPercent', 'profitMargin', 'salesFeePercent'].includes(prop)) {
          syncPricingDiscountInputs(p);
          renderPricingHeroOnly();
          refreshQuotePreview();
        }
      });
    });

    // Pagamentos na Peça
    document.getElementById('btnRecordPayment').addEventListener('click', openRecordPaymentModal);
    document.getElementById('projectPaymentsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-proj-tx]');
      if (!btn) return;
      const tx = state.transactions.find((t) => t.id === btn.dataset.delProjTx);
      const isCredit = Boolean(tx && tx.type === 'credito_usado');
      const confirmMsg = isCredit
        ? 'Remover este abatimento e devolver o saldo de crédito para a ficha da cliente?'
        : 'Remover este pagamento do histórico e do Financeiro?';
      if (!confirm(confirmMsg)) return;

      const p = getCurrentProject();
      await dbDelete('transactions', btn.dataset.delProjTx);
      state.transactions = state.transactions.filter((t) => t.id !== btn.dataset.delProjTx);

      if (isCredit && tx.clientId) {
        const cli = getClientById(tx.clientId);
        if (cli) {
          cli.creditBalance = Number(((Number(cli.creditBalance) || 0) + (Number(tx.amount) || 0)).toFixed(2));
          await saveClient(cli, false);
        }
      }

      if (p) {
        p.depositPaid = getProjectPaidTotal(p);
        await saveProject(p);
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
      const p = getCurrentProject();
      const linked = p ? getClientById(p.clientId) : null;
      const phone = (p && p.clientPhone) || (linked && linked.phone) || '';
      window.open(buildWhatsUrl(phone, document.getElementById('quotePreview').value), '_blank');
    });

    // Receita & Fotos
    document.getElementById('btnOpenRecipeUrl').addEventListener('click', () => {
      const url = normalizeUrl(document.getElementById('recipeUrl').value);
      if (!url) return showToast('Cole um link primeiro.');
      window.open(url, '_blank');
    });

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
      } catch {
        showToast('Não foi possível carregar a imagem.');
      }
    });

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
      copy.status = 'Em orçamento';
      copy.sessions = [];
      copy.activeSessionStart = null;
      copy.depositPaid = 0;
      copy.depositMigrated = true;
      copy.salePriceOverride = 0;
      copy.discountPercent = 0;
      copy.discountMode = '';
      copy.rowCounter = 0;
      copy.materials = (copy.materials || []).map((m) => ({ ...m, id: uid(), deductedFromStock: false, allocations: [], financeTxId: '' }));
      copy.createdAt = Date.now();
      copy.updatedAt = Date.now();
      await saveProject(copy);
      switchView('detail', copy.id);
      showToast('Peça duplicada!');
    });

    document.getElementById('btnDeleteProject').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p) return;
      const deductedMats = getDeductedStockMaterials(p);
      const linkedTxs = state.transactions.filter((t) => t.projectId === p.id);

      if (deductedMats.length === 0 && linkedTxs.length === 0) {
        if (!confirm(`Excluir definitivamente "${p.name}"?`)) return;
        await dbDelete('projects', p.id);
        state.projects = state.projects.filter((item) => item.id !== p.id);
        await markDataChanged();
        switchView('projects');
        showToast('Peça excluída.');
        return;
      }

      openModal(`
        <h3 style="margin:0 0 8px;">Excluir "${escapeHtml(p.name)}"?</h3>
        <p class="item-sub" style="margin:0 0 12px;">
          Esta peça possui registros vinculados no Estoque e/ou Financeiro. Escolha como deseja tratar antes de excluir:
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
          <button id="btnConfirmDelProj" class="btn btn-danger" style="flex:1;">Excluir Peça</button>
        </div>
      `);

      document.getElementById('btnCancelDelProj').onclick = closeModal;
      document.getElementById('btnConfirmDelProj').onclick = async () => {
        const restoreStk = deductedMats.length > 0 && document.getElementById('chkDelProjRestoreStk').checked;
        const removeFin = linkedTxs.length > 0 && document.getElementById('chkDelProjRemoveFin').checked;

        if (restoreStk) {
          for (const mat of deductedMats) {
            await restoreStockFromMaterial(mat);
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

        await dbDelete('projects', p.id);
        state.projects = state.projects.filter((item) => item.id !== p.id);
        await markDataChanged();
        closeModal();
        switchView('projects');
        showToast('Peça excluída com limpeza dos vínculos!');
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

    // Aba Estoque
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
        if (item) openLotsHistoryModal(item);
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

    // Aba Financeiro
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
      const isCredit = Boolean(tx && tx.type === 'credito_usado');
      const msg = isCredit
        ? 'Excluir este abatimento e devolver o crédito para a ficha da cliente?'
        : 'Excluir este lançamento financeiro?';
      if (!confirm(msg)) return;

      await dbDelete('transactions', btn.dataset.delTx);
      state.transactions = state.transactions.filter((t) => t.id !== btn.dataset.delTx);

      if (isCredit && tx.clientId) {
        const cli = getClientById(tx.clientId);
        if (cli) {
          cli.creditBalance = Number(((Number(cli.creditBalance) || 0) + (Number(tx.amount) || 0)).toFixed(2));
          await saveClient(cli, false);
        }
      }

      if (tx && tx.projectId) {
        const proj = state.projects.find((p) => p.id === tx.projectId);
        if (proj) {
          if (tx.materialId) {
            const mat = (proj.materials || []).find((m) => m.id === tx.materialId || m.financeTxId === tx.id);
            if (mat) mat.financeTxId = '';
          }
          proj.depositPaid = getProjectPaidTotal(proj);
          await saveProject(proj, false);
        }
      }
      await markDataChanged();
      renderFinanceView();
      showToast(isCredit ? 'Abatimento excluído e crédito devolvido à cliente!' : 'Lançamento excluído.');
    });

    // Ajustes, Categorias Personalizadas, Modelos & Backup
    document.getElementById('btnSaveSettings').addEventListener('click', async () => {
      state.settings = {
        ...state.settings,
        key: 'app_defaults',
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
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) updateTimerDisplay();
    });
  }

  // =========================================================================
  // 20. CARREGAMENTO, MIGRAÇÃO v1/v2 -> v3 & INICIALIZAÇÃO
  // =========================================================================
  async function loadAllData() {
    state.projects = await dbGetAll('projects');
    state.models = await dbGetAll('models');
    state.clients = await dbGetAll('clients');
    state.inventory = await dbGetAll('inventory');
    state.transactions = await dbGetAll('transactions');

    const oldYarns = await dbGetAll('yarns');
    if (oldYarns.length > 0 && state.inventory.length === 0) {
      for (const y of oldYarns) {
        const converted = convertV1YarnToInventory(y);
        await dbPut('inventory', converted);
        state.inventory.push(converted);
      }
      await dbClear('yarns');
    }

    // Migra eventual sinal legado da v1.0 (depositPaid sem transação) uma única vez para que exclusões sempre zerem corretamente
    for (const p of state.projects) {
      if (!p.depositMigrated) {
        const legacyPaid = Number(p.depositPaid) || 0;
        const existingPays = state.transactions.filter(
          (t) => (t.type === 'venda' || t.type === 'credito_usado') && t.projectId === p.id
        );
        if (legacyPaid > 0.01 && existingPays.length === 0) {
          const tx = {
            id: uid(),
            type: 'venda',
            date: p.createdAt ? new Date(p.createdAt).toISOString().slice(0, 10) : todayISO(),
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
        await dbPut('projects', p);
      }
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
            : DEFAULT_TEMPLATES
        }
      : { ...DEFAULT_SETTINGS, productCategories: [...DEFAULT_CATEGORIES] };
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
