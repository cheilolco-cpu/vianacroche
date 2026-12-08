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
  // 2. CAMADA DE BANCO DE DADOS LOCAL (IndexedDB v2 — migra v1 automaticamente)
  // =========================================================================
  const DB_NAME = 'atelie_croche_db';
  const DB_VERSION = 2;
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
          if (!database.objectStoreNames.contains('transactions')) {
            database.createObjectStore('transactions', { keyPath: 'id' });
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
            // Se o navegador já possui versão mais recente, abre sem forçar downgrade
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
    pixKey: '',
    careDefault: 'Lavar à mão com sabão neutro e água fria. Não torcer, não usar alvejante e secar na horizontal à sombra.',
    backupReminderDays: 7,
    lastBackupAt: null,
    changesSinceBackup: 0,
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

  const STOCK_FILTERS = [
    { key: 'all', label: 'Todos' },
    { key: 'ok', label: 'Em estoque' },
    { key: 'low', label: 'Estoque baixo' },
    { key: 'out', label: 'Em falta' },
    { key: 'Fio', label: 'Fios' },
    { key: 'Aviamento', label: 'Aviamentos' },
    { key: 'Embalagem', label: 'Embalagens' }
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
    inventory: [],
    transactions: [],
    settings: { ...DEFAULT_SETTINGS },
    currentView: 'projects', // 'projects' | 'detail' | 'stock' | 'finance' | 'settings'
    currentProjectId: null,
    currentDetailTab: 'timer',
    filterStatus: 'Todos',
    searchQuery: '',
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

    const totalItems = state.projects.length + state.inventory.length;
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
  // 6. LÓGICA DE ESTOQUE POR LOTES (PEPS / FIFO) & REAJUSTE DE PREÇO
  // =========================================================================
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

    const latestLot = lots.length > 0 ? lots[lots.length - 1] : null;
    const prevLot = lots.length > 1 ? lots[lots.length - 2] : null;
    const latestUnitPrice = latestLot ? Number(latestLot.unitPrice) || 0 : 0;

    let priceChangePct = null;
    if (latestLot && prevLot && prevLot.unitPrice > 0) {
      priceChangePct = ((latestLot.unitPrice - prevLot.unitPrice) / prevLot.unitPrice) * 100;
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
      latestLot,
      prevLot,
      latestUnitPrice,
      priceChangePct,
      status
    };
  }

  // Simula ou aplica consumo PEPS (FIFO): consome lotes mais antigos primeiro
  function simulateFifoConsumption(item, qtyNeeded) {
    const stats = getStockStats(item);
    let remainingToTake = Math.max(0, Number(qtyNeeded) || 0);
    const allocations = [];
    let realCost = 0;

    for (const lot of stats.lotsAsc) {
      if (remainingToTake <= 0.0001) break;
      const avail = Math.max(0, Number(lot.remainingQty) || 0);
      if (avail <= 0.0001) continue;
      const take = Math.min(avail, remainingToTake);
      allocations.push({
        lotId: lot.id,
        qty: take,
        unitPrice: Number(lot.unitPrice) || 0
      });
      realCost += take * (Number(lot.unitPrice) || 0);
      remainingToTake -= take;
    }

    // Se faltou estoque para cobrir tudo, precifica a diferença pelo último preço de compra
    const shortfallQty = remainingToTake > 0.0001 ? remainingToTake : 0;
    if (shortfallQty > 0) {
      realCost += shortfallQty * stats.latestUnitPrice;
    }

    const replacementCost = (Number(qtyNeeded) || 0) * stats.latestUnitPrice;

    return {
      allocations,
      shortfallQty,
      realCost,
      replacementCost,
      latestUnitPrice: stats.latestUnitPrice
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
    if (!material || !material.deductedFromStock || !material.stockItemId || !Array.isArray(material.allocations)) {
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

  // Verifica se algum material vinculado ao estoque sofreu aumento de preço
  function checkProjectPriceHikes(project) {
    const hikes = [];
    let totalDiff = 0;

    for (const m of (project.materials || [])) {
      if (!m.stockItemId) continue;
      const stockItem = state.inventory.find((i) => i.id === m.stockItemId);
      if (!stockItem) continue;
      const stats = getStockStats(stockItem);
      const qty = m.mode === 'weight' ? (Number(m.usedWeightGrams ?? m.qty) || 0) : (Number(m.qty) || 0);
      const currentReplacement = qty * stats.latestUnitPrice;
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
        totalDiff += diff;
      }
    }

    return { hikes, totalDiff };
  }

  // =========================================================================
  // 7. CÁLCULOS DA PEÇA (Tempo, Materiais, Precificação, Pagamentos)
  // =========================================================================
  function getProjectTotalMs(project) {
    const completed = (project.sessions || []).reduce((acc, s) => acc + (Number(s.durationMs) || 0), 0);
    const active = project.activeSessionStart ? Math.max(0, Date.now() - project.activeSessionStart) : 0;
    return completed + active;
  }

  function getProjectPayments(projectId) {
    return state.transactions
      .filter((t) => t.type === 'venda' && t.projectId === projectId)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  }

  function getProjectPaidTotal(project) {
    const txPaid = getProjectPayments(project.id).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
    // Compatibilidade com v1.0 se havia depositPaid sem lançamento no financeiro
    if (txPaid > 0) return txPaid;
    return Number(project.depositPaid) || 0;
  }

  function calculatePricing(project) {
    const totalMs = getProjectTotalMs(project);
    const hours = totalMs / 3600000;

    // Custo real (PEPS / histórico) vs Custo de orçamento (pode usar preço de reposição)
    const realMaterialsCost = (project.materials || []).reduce((acc, m) => acc + (Number(m.totalCost) || 0), 0);
    const quoteMaterialsCost = (project.materials || []).reduce(
      (acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0),
      0
    );

    const hourlyRate = Number(project.hourlyRate) || 0;
    const laborCost = hours * hourlyRate;
    const subtotal = quoteMaterialsCost + laborCost;
    const overheadPct = Number(project.overheadPercent) || 0;
    const overheadCost = subtotal * (overheadPct / 100);
    const totalCost = subtotal + overheadCost;
    const profitPct = Number(project.profitMargin) || 0;
    const profitValue = totalCost * (profitPct / 100);
    const suggestedPrice = totalCost + profitValue;

    const override = Number(project.salePriceOverride);
    const finalPrice = override > 0 ? override : suggestedPrice;

    const depositPaid = getProjectPaidTotal(project);
    const balanceDue = Math.max(0, finalPrice - depositPaid);

    return {
      totalMs,
      hours,
      realMaterialsCost,
      quoteMaterialsCost,
      laborCost,
      subtotal,
      overheadCost,
      totalCost,
      profitValue,
      suggestedPrice,
      finalPrice,
      hasOverride: override > 0,
      depositPaid,
      balanceDue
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
    const materialStr = project.yarnType
      ? `${project.yarnType}${project.colorLot ? ` (${project.colorLot})` : ''}`
      : '';
    const careText = includeCare ? (project.careInstructions || state.settings.careDefault || '').trim() : '';

    const vars = {
      cliente: (project.clientName || 'cliente').trim(),
      peca: (project.name || 'Peça de Crochê').trim(),
      valor: formatBRL(c.finalPrice),
      sinal: c.depositPaid > 0 ? formatBRL(c.depositPaid) : '',
      saldo: formatBRL(c.balanceDue),
      entrega: project.dueDate ? formatDateBR(project.dueDate) : '',
      material: materialStr,
      dimensoes: (project.dimensions || '').trim(),
      pix: (state.settings.pixKey || '').trim(),
      cuidados: careText
    };

    const lines = String(templateBody || '').split('\n');
    const output = [];

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];

      // Se a linha contém uma variável opcional que está vazia, omite a linha inteira para não deixar campos em branco
      const optionalKeys = ['sinal', 'entrega', 'material', 'dimensoes', 'pix', 'cuidados'];
      const hasEmptyOptional = optionalKeys.some((k) => line.includes(`{${k}}`) && !vars[k]);
      if (hasEmptyOptional) {
        // Se for {cuidados} vazio, remove também o cabeçalho de cuidados imediatamente anterior, se houver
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
    document.getElementById('viewStock').classList.toggle('hidden', view !== 'stock');
    document.getElementById('viewFinance').classList.toggle('hidden', view !== 'finance');
    document.getElementById('viewSettings').classList.toggle('hidden', view !== 'settings');

    const btnBack = document.getElementById('btnBack');
    const btnTopAction = document.getElementById('btnTopAction');
    const topTitle = document.getElementById('topTitle');

    if (view === 'detail') {
      const p = getCurrentProject();
      btnBack.classList.remove('hidden');
      btnTopAction.classList.add('hidden');
      topTitle.textContent = p ? p.name : 'Detalhes';
      renderDetail();
    } else {
      btnBack.classList.add('hidden');
      if (view === 'projects') {
        topTitle.textContent = 'Ateliê Crochê';
        btnTopAction.textContent = '+ Peça';
        btnTopAction.classList.remove('hidden');
        renderProjectsView();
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
        return (
          (p.name || '').toLowerCase().includes(q) ||
          (p.clientName || '').toLowerCase().includes(q) ||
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
              ${isRunning ? '<span class="status-pill" style="background:var(--sage);color:#fff;">● Cronometrando</span>' : ''}
              ${hikes.hikes.length > 0 ? '<span class="status-pill up">▲ Material subiu</span>' : ''}
            </div>
            <div class="project-stats">
              <span>⏱ <strong>${formatShortDuration(calc.totalMs)}</strong></span>
              <span>💰 <strong>${formatBRL(calc.finalPrice)}</strong></span>
              ${p.clientName ? `<span>👤 ${escapeHtml(p.clientName)}${escapeHtml(dueStr)}</span>` : (dueStr ? `<span>📅 ${escapeHtml(dueStr.replace(' · ', ''))}</span>` : '')}
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // =========================================================================
  // 11. RENDERIZAÇÃO: DETALHES DA PEÇA
  // =========================================================================
  function renderDetail() {
    const p = getCurrentProject();
    if (!p) return switchView('projects');

    document.getElementById('topTitle').textContent = p.name;
    state.selectedStockItemId = null;
    switchDetailTab(state.currentDetailTab);

    // Timer & Counter
    updateTimerDisplay();
    document.getElementById('counterValue').textContent = p.rowCounter || 0;
    renderSessionsList(p);

    // Materiais
    renderMaterialsTab();

    // Pricing
    document.getElementById('inpHourlyRate').value = p.hourlyRate ?? state.settings.hourlyRate;
    document.getElementById('inpOverhead').value = p.overheadPercent ?? state.settings.overheadPercent;
    document.getElementById('inpProfitMargin').value = p.profitMargin ?? state.settings.profitMargin;
    document.getElementById('inpSalePriceOverride').value = p.salePriceOverride > 0 ? p.salePriceOverride : '';
    renderPricingTab();

    // Specs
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
          ${escapeHtml(names)}${extra} subiu de preço desde a última compra. Para novos orçamentos, a reposição acrescenta <strong>+${formatBRL(totalDiff)}</strong> no custo.
        </div>
        <div>
          <button class="btn btn-amber btn-xs" data-apply-replacement="1">Atualizar orçamento pelo preço atual</button>
        </div>
      </div>
    `;
    el.classList.remove('hidden');
  }

  function renderMaterialsTab() {
    const p = getCurrentProject();
    if (!p) return;

    renderReajusteBanner('matReajusteAlert', p);
    renderSelectedStockBox();

    const mats = p.materials || [];
    const totalQuote = mats.reduce((acc, m) => acc + (Number(m.quoteCost ?? m.totalCost) || 0), 0);
    document.getElementById('materialsTotalBadge').textContent = formatBRL(totalQuote);

    const listEl = document.getElementById('materialsList');
    if (mats.length === 0) {
      listEl.innerHTML = '<div class="item-sub">Nenhum material adicionado nesta peça. Use "Puxar do Estoque" para dar baixa automática!</div>';
      return;
    }

    listEl.innerHTML = mats.map((m) => {
      const qtyVal = m.mode === 'weight' ? (m.usedWeightGrams ?? m.qty) : m.qty;
      let detail = m.mode === 'weight'
        ? `${qtyVal}g usados`
        : `${qtyVal} un`;

      if (m.stockItemId) {
        detail += m.deductedFromStock ? ' · Baixado do estoque (PEPS)' : ' · Estoque (sem baixa)';
      } else if (m.mode === 'weight' && m.totalWeightGrams) {
        detail += ` (novelo ${m.totalWeightGrams}g por ${formatBRL(m.unitPrice)})`;
      } else if (m.unitPrice) {
        detail += ` × ${formatBRL(m.unitPrice)}`;
      }

      const realC = Number(m.totalCost) || 0;
      const quoteC = Number(m.quoteCost ?? m.totalCost) || 0;
      const updatedNotice = Math.abs(quoteC - realC) > 0.04
        ? `<div class="item-sub" style="color:var(--amber);">Custo real PEPS: ${formatBRL(realC)} · Orçamento atualizado: ${formatBRL(quoteC)}</div>`
        : '';

      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(m.name)} <span class="status-pill">${escapeHtml(m.category)}</span></div>
            <div class="item-sub">${escapeHtml(detail)}</div>
            ${updatedNotice}
          </div>
          <div class="item-right">
            <strong>${formatBRL(quoteC)}</strong>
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

    const stats = getStockStats(item);
    box.classList.remove('hidden');
    manualBox.classList.add('hidden');

    document.getElementById('selStockTitle').textContent = item.colorLot
      ? `${item.name} (${item.colorLot})`
      : item.name;
    document.getElementById('selStockInfo').innerHTML =
      `Saldo: <strong>${formatQty(stats.totalRemaining, item.unitType)}</strong> · Último preço: <strong>${formatUnitCost(stats.latestUnitPrice, item.unitType)}</strong>` +
      (stats.status === 'out' ? ' · <span style="color:var(--danger);font-weight:700;">EM FALTA</span>' : '');
    document.getElementById('selStockUseLabel').textContent =
      item.unitType === 'g' ? 'Gramas usadas nesta peça (g)' : 'Unidades usadas nesta peça';

    updateStockUsePreview();
  }

  function updateStockUsePreview() {
    const item = state.inventory.find((i) => i.id === state.selectedStockItemId);
    const previewEl = document.getElementById('selStockPreviewCost');
    if (!item) return;

    const qty = Number(document.getElementById('selStockUseQty').value) || 0;
    if (qty <= 0) {
      previewEl.textContent = 'Informe a quantidade para ver o custo calculado por lote.';
      return;
    }

    const sim = simulateFifoConsumption(item, qty);
    let txt = `Custo real (PEPS): <strong>${formatBRL(sim.realCost)}</strong>`;
    if (Math.abs(sim.replacementCost - sim.realCost) > 0.04) {
      txt += ` · Pelo preço de reposição: <strong>${formatBRL(sim.replacementCost)}</strong>`;
    }
    if (sim.shortfallQty > 0) {
      txt += `<br /><span style="color:var(--amber);">⚠️ Faltam ${formatQty(sim.shortfallQty, item.unitType)} no estoque — diferença calculada pelo último preço de compra.</span>`;
    }
    previewEl.innerHTML = txt;
  }

  function renderPricingHeroOnly() {
    const p = getCurrentProject();
    if (!p) return;
    const c = calculatePricing(p);
    document.getElementById('priceHeroLabel').textContent = c.hasOverride
      ? `Valor Final Fechado (Sugerido: ${formatBRL(c.suggestedPrice)})`
      : 'Preço de Venda Sugerido';
    document.getElementById('priceSuggested').textContent = formatBRL(c.finalPrice);
    document.getElementById('priceBreakdown').innerHTML = `
      <div>Materiais: <strong>${formatBRL(c.quoteMaterialsCost)}</strong></div>
      <div>Mão de obra (${c.hours.toFixed(2)}h): <strong>${formatBRL(c.laborCost)}</strong></div>
      <div>Custos fixos (${p.overheadPercent || 0}%): <strong>${formatBRL(c.overheadCost)}</strong></div>
      <div>Lucro (${p.profitMargin || 0}%): <strong>${formatBRL(c.profitValue)}</strong></div>
    `;
  }

  function renderPricingTab() {
    const p = getCurrentProject();
    if (!p) return;

    renderReajusteBanner('priceReajusteAlert', p);
    renderPricingHeroOnly();

    const c = calculatePricing(p);
    const balanceEl = document.getElementById('balanceDueRow');
    if (c.depositPaid > 0) {
      balanceEl.innerHTML = `Recebido: <strong style="color:var(--sage);">${formatBRL(c.depositPaid)}</strong> · Falta receber: <strong style="color:var(--primary-dark);">${formatBRL(c.balanceDue)}</strong>`;
    } else {
      balanceEl.textContent = `Nenhum pagamento registrado ainda · Falta receber: ${formatBRL(c.finalPrice)}`;
    }

    const payments = getProjectPayments(p.id);
    const payList = document.getElementById('projectPaymentsList');
    if (payments.length === 0) {
      payList.innerHTML = '';
    } else {
      payList.innerHTML = payments.map((tx) => `
        <div class="item-row" style="padding:6px 0;">
          <div class="item-info">
            <div class="item-sub"><strong>${escapeHtml(tx.description)}</strong> · ${formatDateBR(tx.date)} (${escapeHtml(tx.paymentMethod || 'Pix')})</div>
          </div>
          <div class="item-right">
            <strong style="color:var(--sage);font-size:0.85rem;">+${formatBRL(tx.amount)}</strong>
            <button class="btn btn-danger btn-xs" data-del-proj-tx="${escapeHtml(tx.id)}">✕</button>
          </div>
        </div>
      `).join('');
    }

    // Mensagens Padrão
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
  // 12. RENDERIZAÇÃO: ESTOQUE / CATÁLOGO (FOTOS, LINKS, LOTES PEPS)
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
        <div class="kpi-lbl">Valor em estoque</div>
      </div>
    `;

    document.getElementById('stockFilterChips').innerHTML = STOCK_FILTERS.map((f) => `
      <button class="chip ${state.stockFilter === f.key ? 'active' : ''}" data-stock-filter="${f.key}">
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
        if (['Fio', 'Aviamento', 'Embalagem'].includes(state.stockFilter)) return item.category === state.stockFilter;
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
          <h3>Nenhum produto no estoque</h3>
          <p>Toque em <strong>+ Produto</strong> no topo para cadastrar fios, chaveiros, alças ou embalagens com foto, link e controle de lotes.</p>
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
      const iconEmoji = item.category === 'Fio' ? '🧶' : (item.category === 'Embalagem' ? '🛍️' : '🧷');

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
                ${deltaBadge}
              </div>
              <div class="project-stats">
                <span>Último preço: <strong>${formatUnitCost(s.latestUnitPrice, item.unitType)}</strong></span>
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
  // 13. RENDERIZAÇÃO: FINANCEIRO & DASHBOARDS (SVG 100% OFFLINE)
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

    // Fluxo de Caixa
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

    // Lucratividade Real (CMV proporcional às peças vendidas no período — sem distorção de estoque parado)
    const paidByProject = {};
    inRange.filter((t) => t.type === 'venda' && t.projectId).forEach((t) => {
      paidByProject[t.projectId] = (paidByProject[t.projectId] || 0) + (Number(t.amount) || 0);
    });

    let cmvMateriais = 0;
    let horasVendidas = 0;
    for (const [projId, paidPeriod] of Object.entries(paidByProject)) {
      const proj = state.projects.find((p) => p.id === projId);
      if (!proj) continue;
      const calc = calculatePricing(proj);
      const denom = Math.max(calc.finalPrice, calc.depositPaid, paidPeriod, 1);
      const ratio = Math.min(1, paidPeriod / denom);
      cmvMateriais += calc.realMaterialsCost * ratio;
      horasVendidas += calc.hours * ratio;
    }

    const lucroLiquido = vendas - cmvMateriais - despesas;
    const valorHoraReal = horasVendidas > 0.05 ? lucroLiquido / horasVendidas : null;

    document.getElementById('finProfitKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-val">${formatBRL(cmvMateriais)}</div>
        <div class="kpi-lbl">Custo Materiais (Vendas)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val ${lucroLiquido >= 0 ? 'sage' : 'danger'}">${formatBRL(lucroLiquido)}</div>
        <div class="kpi-lbl">Lucro Líquido Real</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${horasVendidas.toFixed(1)} h</div>
        <div class="kpi-lbl">Horas nas Vendas</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-val blue">${valorHoraReal !== null ? `${formatBRL(valorHoraReal)}/h` : '—'}</div>
        <div class="kpi-lbl">Ganho Real por Hora</div>
      </div>
    `;

    // Gráfico Mensal SVG (12 meses do ano selecionado)
    renderMonthlySvgChart(range.chartYear);

    // Gastos por Categoria
    renderCategoryBars(inRange);

    // Extrato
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
      const badgeCls = t.type === 'venda' ? 'ok' : (t.type === 'compra_estoque' ? 'blue' : 'out');
      const badgeTxt = t.type === 'venda' ? 'Venda' : (t.type === 'compra_estoque' ? 'Estoque' : 'Despesa');
      return `
        <div class="item-row">
          <div class="item-info">
            <div class="item-title">${escapeHtml(t.description)} <span class="status-pill ${badgeCls}">${badgeTxt}</span></div>
            <div class="item-sub">${formatDateBR(t.date)} · ${escapeHtml(t.category || 'Geral')} · ${escapeHtml(t.paymentMethod || 'Pix')}</div>
          </div>
          <div class="item-right">
            <strong style="color:${isIncome ? 'var(--sage)' : 'var(--danger)'};">${isIncome ? '+' : '−'}${formatBRL(t.amount)}</strong>
            <button class="btn btn-danger btn-xs" data-del-tx="${escapeHtml(t.id)}" title="Excluir lançamento">✕</button>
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
    const outflows = inRange.filter((t) => t.type !== 'venda');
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
  // 14. RENDERIZAÇÃO: AJUSTES, MENSAGENS PADRÃO & BACKUP
  // =========================================================================
  function renderSettingsView() {
    document.getElementById('setHourlyRate').value = state.settings.hourlyRate;
    document.getElementById('setOverhead').value = state.settings.overheadPercent;
    document.getElementById('setProfitMargin').value = state.settings.profitMargin;
    document.getElementById('setBackupDays').value = state.settings.backupReminderDays || 7;
    document.getElementById('setPixKey').value = state.settings.pixKey || '';
    document.getElementById('setCareDefault').value = state.settings.careDefault || '';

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
  // 15. MODAIS E AÇÕES DE CRIAÇÃO / EDIÇÃO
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
      if (!name) return showToast('Informe o nome da peça.');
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
        salePriceOverride: 0,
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

    openModal(`
      <h3 style="margin:0 0 12px;">${isEdit ? 'Editar Produto do Estoque' : 'Novo Produto no Estoque'}</h3>
      <div class="form-grid">
        <div class="form-group full">
          <label for="stkName">Nome do produto *</label>
          <input id="stkName" type="text" value="${escapeHtml(isEdit ? editItem.name : '')}" placeholder="Ex: Fio de Malha Terracota / Chaveiro Mosquetão" />
        </div>
        <div class="form-group">
          <label for="stkCategory">Categoria</label>
          <select id="stkCategory">
            <option value="Fio" ${isEdit && editItem.category === 'Fio' ? 'selected' : ''}>Fio / Novelo</option>
            <option value="Aviamento" ${isEdit && editItem.category === 'Aviamento' ? 'selected' : ''}>Aviamento</option>
            <option value="Embalagem" ${isEdit && editItem.category === 'Embalagem' ? 'selected' : ''}>Embalagem</option>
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
          <input id="stkColorLot" type="text" value="${escapeHtml(isEdit ? editItem.colorLot : '')}" placeholder="Ex: Terracota 4456" />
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
          <div class="item-title" style="margin-bottom:8px;">Compra Inicial (Lote #1)</div>
          <div class="form-grid">
            <div class="form-group">
              <label for="stkInitQty">Qtd comprada (g ou un) *</label>
              <input id="stkInitQty" type="number" step="0.1" min="0" placeholder="Ex: 1000 ou 100" />
            </div>
            <div class="form-group">
              <label for="stkInitPaid">Valor total pago (R$) *</label>
              <input id="stkInitPaid" type="number" step="0.01" min="0" placeholder="Ex: 35.00" />
            </div>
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
          <label class="checkbox-row">
            <input id="chkStkLaunchFin" type="checkbox" checked />
            <span>Lançar esta compra automaticamente no Financeiro</span>
          </label>
        </div>
      ` : ''}

      <div style="display:flex; gap:8px; margin-top:12px;">
        <button id="btnCancelStk" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        ${isEdit ? '<button id="btnDelStk" class="btn btn-danger">Excluir</button>' : ''}
        <button id="btnSaveStk" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    document.getElementById('btnCancelStk').onclick = closeModal;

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
        if (!confirm(`Excluir "${editItem.name}" do estoque?`)) return;
        await dbDelete('inventory', editItem.id);
        state.inventory = state.inventory.filter((i) => i.id !== editItem.id);
        await markDataChanged();
        closeModal();
        renderStockView();
        showToast('Produto excluído.');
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
        const initPaid = Number(document.getElementById('stkInitPaid').value);
        const initDate = document.getElementById('stkInitDate').value || todayISO();
        const method = document.getElementById('stkInitMethod').value;
        const launchFin = document.getElementById('chkStkLaunchFin').checked;

        if (!initQty || initQty <= 0 || isNaN(initPaid) || initPaid < 0) {
          return showToast('Informe a quantidade comprada e o valor pago.');
        }

        const lotId = uid();
        const itemId = uid();
        const unitPrice = initPaid / initQty;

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
              remainingQty: initQty,
              totalPaid: initPaid,
              unitPrice,
              note: 'Compra inicial',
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
        showToast('Produto salvo no estoque!');
      }
    };
  }

  function openRestockModal(item) {
    const stats = getStockStats(item);
    openModal(`
      <h3 style="margin:0 0 6px;">Repor Estoque — ${escapeHtml(item.name)}</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        Saldo atual: <strong>${formatQty(stats.totalRemaining, item.unitType)}</strong> · Último preço: <strong>${formatUnitCost(stats.latestUnitPrice, item.unitType)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="reQty">Qtd comprada (${item.unitType}) *</label>
          <input id="reQty" type="number" step="0.1" min="0.1" placeholder="${item.unitType === 'g' ? '1000' : '100'}" autofocus />
        </div>
        <div class="form-group">
          <label for="rePaid">Valor total pago (R$) *</label>
          <input id="rePaid" type="number" step="0.01" min="0" placeholder="42.00" />
        </div>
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
        <div class="form-group full">
          <label for="reNote">Observação / Loja (opcional)</label>
          <input id="reNote" type="text" placeholder="Ex: Armarinho Centro / Shopee" />
        </div>
      </div>
      <div id="rePriceDiffHint" class="item-sub" style="margin-bottom:8px;"></div>
      <label class="checkbox-row">
        <input id="chkReFin" type="checkbox" checked />
        <span>Lançar esta compra automaticamente no Financeiro</span>
      </label>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelRe" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveRe" class="btn btn-sage" style="flex:1;">Registrar Reposição</button>
      </div>
    `);

    const updateHint = () => {
      const q = Number(document.getElementById('reQty').value);
      const p = Number(document.getElementById('rePaid').value);
      const hint = document.getElementById('rePriceDiffHint');
      if (q > 0 && p >= 0) {
        const newUnit = p / q;
        let msg = `Novo custo: <strong>${formatUnitCost(newUnit, item.unitType)}</strong>`;
        if (stats.latestUnitPrice > 0) {
          const pct = ((newUnit - stats.latestUnitPrice) / stats.latestUnitPrice) * 100;
          if (Math.abs(pct) >= 0.5) {
            msg += pct > 0
              ? ` · <span style="color:var(--danger);font-weight:700;">▲ Subiu ${pct.toFixed(1)}%</span>`
              : ` · <span style="color:var(--sage);font-weight:700;">▼ Caiu ${Math.abs(pct).toFixed(1)}%</span>`;
          }
        }
        hint.innerHTML = msg;
      } else {
        hint.textContent = '';
      }
    };

    document.getElementById('reQty').oninput = updateHint;
    document.getElementById('rePaid').oninput = updateHint;
    document.getElementById('btnCancelRe').onclick = closeModal;

    document.getElementById('btnSaveRe').onclick = async () => {
      const qty = Number(document.getElementById('reQty').value);
      const totalPaid = Number(document.getElementById('rePaid').value);
      const date = document.getElementById('reDate').value || todayISO();
      const method = document.getElementById('reMethod').value;
      const note = document.getElementById('reNote').value.trim() || 'Reposição';
      const launchFin = document.getElementById('chkReFin').checked;

      if (!qty || qty <= 0 || isNaN(totalPaid) || totalPaid < 0) {
        return showToast('Preencha quantidade e valor total pago.');
      }

      const lotId = uid();
      item.lots = item.lots || [];
      item.lots.push({
        id: lotId,
        date,
        initialQty: qty,
        remainingQty: qty,
        totalPaid,
        unitPrice: totalPaid / qty,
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
      showToast('Reposição registrada!');
    };
  }

  function openLotsHistoryModal(item) {
    const stats = getStockStats(item);
    openModal(`
      <h3 style="margin:0 0 4px;">Histórico de Compras (Lotes PEPS)</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(item.name)}</strong> · Saldo total: ${formatQty(stats.totalRemaining, item.unitType)}
      </p>
      <div>
        ${stats.lotsDesc.length === 0 ? '<div class="item-sub">Nenhum lote cadastrado.</div>' : stats.lotsDesc.map((lot) => {
          const isEmpty = lot.remainingQty <= 0.0001;
          return `
            <div class="item-row">
              <div class="item-info">
                <div class="item-title">
                  ${formatDateBR(lot.date)} · ${formatBRL(lot.totalPaid)}
                  <span class="status-pill ${isEmpty ? 'out' : 'ok'}">${isEmpty ? 'Esgotado' : `Resta ${formatQty(lot.remainingQty, item.unitType)}`}</span>
                </div>
                <div class="item-sub">
                  Comprou ${formatQty(lot.initialQty, item.unitType)} (${formatUnitCost(lot.unitPrice, item.unitType)}) · ${escapeHtml(lot.note || '')}
                </div>
              </div>
              <div class="item-right">
                <button class="btn btn-danger btn-xs" data-del-lot="${escapeHtml(lot.id)}" title="Excluir lote">✕</button>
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
    document.querySelectorAll('[data-del-lot]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('Remover este lote do histórico?')) return;
        item.lots = (item.lots || []).filter((l) => l.id !== btn.dataset.delLot);
        await saveInventoryItem(item);
        renderStockView();
        openLotsHistoryModal(item);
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
        !q || (i.name || '').toLowerCase().includes(q) || (i.colorLot || '').toLowerCase().includes(q)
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
                    ${item.photo ? `<img src="${item.photo}" />` : '🧶'}
                  </div>
                  <div class="item-info">
                    <div class="item-title">${escapeHtml(item.name)}</div>
                    <div class="item-sub">
                      <span class="status-pill ${s.status}">${badgeText}</span>
                      · ${formatUnitCost(s.latestUnitPrice, item.unitType)}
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
        <input id="pickerSearch" type="search" placeholder="Filtrar produto ou cor..." />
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
    const suggested = c.balanceDue > 0 ? c.balanceDue : c.finalPrice;

    openModal(`
      <h3 style="margin:0 0 8px;">Registrar Pagamento da Peça</h3>
      <p class="item-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(p.name)}</strong> · Falta receber: <strong>${formatBRL(c.balanceDue)}</strong>
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="payAmount">Valor recebido (R$) *</label>
          <input id="payAmount" type="number" step="0.01" min="0.01" value="${suggested.toFixed(2)}" />
        </div>
        <div class="form-group">
          <label for="payDate">Data do pagamento</label>
          <input id="payDate" type="date" value="${todayISO()}" />
        </div>
        <div class="form-group">
          <label for="payMethod">Forma de pagamento</label>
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
            <option value="Pagamento final">Pagamento final</option>
            <option value="Pagamento integral">Pagamento integral</option>
          </select>
        </div>
      </div>
      <label class="checkbox-row">
        <input id="chkMarkDelivered" type="checkbox" ${c.balanceDue <= suggested + 0.01 ? 'checked' : ''} />
        <span>Marcar peça como "Entregue" ao quitar</span>
      </label>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelPay" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmPay" class="btn btn-sage" style="flex:1;">Salvar no Financeiro</button>
      </div>
    `);

    document.getElementById('btnCancelPay').onclick = closeModal;
    document.getElementById('btnConfirmPay').onclick = async () => {
      const amount = Number(document.getElementById('payAmount').value);
      const date = document.getElementById('payDate').value || todayISO();
      const paymentMethod = document.getElementById('payMethod').value;
      const descPrefix = document.getElementById('payDesc').value;
      const markDel = document.getElementById('chkMarkDelivered').checked;

      if (!amount || amount <= 0) return showToast('Informe um valor válido.');

      await saveTransaction({
        id: uid(),
        type: 'venda',
        date,
        amount,
        description: `${descPrefix} — ${p.name}${p.clientName ? ` (${p.clientName})` : ''}`,
        category: 'Venda / Encomenda',
        paymentMethod,
        projectId: p.id,
        createdAt: Date.now()
      });

      p.depositPaid = getProjectPaidTotal(p);
      if (markDel && getProjectPaidTotal(p) >= calculatePricing(p).finalPrice - 0.05) {
        p.status = 'Entregue';
        document.getElementById('specStatus').value = p.status;
      }
      await saveProject(p, false);
      closeModal();
      renderPricingTab();
      showToast('Pagamento registrado no Financeiro!');
    };
  }

  function openManualFinanceModal() {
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
            <option value="Frete / Entrega">Frete / Entrega</option>
            <option value="Taxas / Cartão">Taxas / Cartão</option>
            <option value="Embalagem">Embalagem</option>
            <option value="Marketing">Marketing / Anúncios</option>
            <option value="Fio">Fio / Material</option>
            <option value="Venda Avulsa">Venda Avulsa</option>
            <option value="Outros">Outros</option>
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
    const vars = ['{cliente}', '{peca}', '{valor}', '{sinal}', '{saldo}', '{entrega}', '{material}', '{dimensoes}', '{pix}', '{cuidados}'];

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
  // 16. CRONÔMETRO & MATERIAIS DA PEÇA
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
      if (p.status === 'Em orçamento' || p.status === 'Aguardando material') {
        p.status = 'Em produção';
        document.getElementById('specStatus').value = p.status;
      }
      await saveProject(p, false);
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

    const qty = Number(document.getElementById('selStockUseQty').value);
    if (!qty || qty <= 0) return showToast('Informe a quantidade usada.');

    const deduct = document.getElementById('chkDeductStock').checked;
    const sim = simulateFifoConsumption(item, qty);

    if (deduct && sim.allocations.length > 0) {
      await applyStockDeduction(item, sim.allocations);
    }

    const mat = {
      id: uid(),
      name: item.colorLot ? `${item.name} (${item.colorLot})` : item.name,
      category: item.category,
      mode: item.unitType === 'g' ? 'weight' : 'unit',
      qty,
      usedWeightGrams: item.unitType === 'g' ? qty : undefined,
      unitPrice: sim.latestUnitPrice,
      totalCost: sim.realCost,
      quoteCost: sim.realCost,
      stockItemId: item.id,
      deductedFromStock: deduct && sim.allocations.length > 0,
      allocations: deduct ? sim.allocations : []
    };

    p.materials = p.materials || [];
    p.materials.push(mat);
    await saveProject(p);

    state.selectedStockItemId = null;
    renderMaterialsTab();
    renderPricingTab();
    showToast(deduct ? 'Material vinculado e baixado do estoque!' : 'Material vinculado à peça!');
  }

  async function addManualMaterialToProject() {
    const p = getCurrentProject();
    if (!p) return;

    const name = document.getElementById('matName').value.trim();
    const category = document.getElementById('matCategory').value;
    const mode = document.getElementById('matMode').value;
    if (!name) return showToast('Digite o nome do material.');

    let item = null;
    if (mode === 'weight') {
      const totalWeightGrams = Number(document.getElementById('matPackWeight').value);
      const unitPrice = Number(document.getElementById('matPackPrice').value);
      const usedWeightGrams = Number(document.getElementById('matUsedGrams').value);
      if (!totalWeightGrams || !usedWeightGrams || unitPrice < 0 || isNaN(unitPrice)) {
        return showToast('Preencha peso do novelo, preço e gramas usadas.');
      }
      const totalCost = (unitPrice / totalWeightGrams) * usedWeightGrams;
      item = { id: uid(), name, category, mode, totalWeightGrams, unitPrice, usedWeightGrams, qty: usedWeightGrams, totalCost, quoteCost: totalCost };
    } else {
      const qty = Number(document.getElementById('matQty').value);
      const unitPrice = Number(document.getElementById('matUnitPrice').value);
      if (!qty || unitPrice < 0 || isNaN(unitPrice)) {
        return showToast('Preencha quantidade e valor unitário.');
      }
      const totalCost = qty * unitPrice;
      item = { id: uid(), name, category, mode, qty, unitPrice, totalCost, quoteCost: totalCost };
    }

    p.materials = p.materials || [];
    p.materials.push(item);
    await saveProject(p);

    document.getElementById('matName').value = '';
    document.getElementById('matUsedGrams').value = '';
    document.getElementById('matUnitPrice').value = '';

    renderMaterialsTab();
    renderPricingTab();
    showToast('Item avulso adicionado!');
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
    showToast('Orçamento atualizado pelo preço atual do estoque!');
  }

  // =========================================================================
  // 17. BACKUP (DOWNLOAD + WEB SHARE API WHATSAPP/DRIVE) & RESTAURAÇÃO
  // =========================================================================
  function buildBackupBlob() {
    const payload = {
      app: 'AtelieCrochePWA',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: state.settings,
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
    // Fallback automático para download no PC ou navegadores sem Web Share de arquivos
    await downloadBackup();
  }

  function convertV1YarnToInventory(y) {
    const w = Number(y.weightGrams) || 500;
    const p = Number(y.price) || 0;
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
          unitPrice: w > 0 ? p / w : 0,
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

      if (!confirm(`Restaurar ${data.projects.length} peça(s), ${invList.length} item(ns) no estoque e ${txList.length} lançamento(s)? Isso substituirá os dados atuais deste aparelho.`)) {
        return;
      }

      await dbClear('projects');
      await dbClear('inventory');
      await dbClear('transactions');
      for (const proj of data.projects) await dbPut('projects', proj);
      for (const inv of invList) await dbPut('inventory', inv);
      for (const tx of txList) await dbPut('transactions', tx);

      if (data.settings) {
        const merged = {
          ...DEFAULT_SETTINGS,
          ...data.settings,
          key: 'app_defaults',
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
  // 18. EVENT LISTENERS
  // =========================================================================
  function bindEvents() {
    // Navegação inferior
    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.nav));
    });

    // Botão Voltar & Ação Principal do Topo
    document.getElementById('btnBack').addEventListener('click', () => switchView('projects'));
    document.getElementById('btnTopAction').addEventListener('click', () => {
      if (state.currentView === 'projects') openNewProjectModal();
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
    });
    document.getElementById('btnAddManualMaterial').addEventListener('click', addManualMaterialToProject);

    document.getElementById('materialsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-mat]');
      if (!btn) return;
      const p = getCurrentProject();
      if (!p) return;
      const mat = (p.materials || []).find((m) => m.id === btn.dataset.delMat);
      if (!mat) return;

      const restored = await restoreStockFromMaterial(mat);
      p.materials = (p.materials || []).filter((m) => m.id !== mat.id);
      await saveProject(p);
      renderMaterialsTab();
      renderPricingTab();
      showToast(restored ? 'Material removido e devolvido ao estoque!' : 'Material removido.');
    });

    // Botão de atualizar orçamento pelo preço de reposição (presente em Materiais e Preço)
    ['matReajusteAlert', 'priceReajusteAlert'].forEach((id) => {
      document.getElementById(id).addEventListener('click', (e) => {
        if (e.target.closest('[data-apply-replacement]')) {
          applyReplacementPricesToProject();
        }
      });
    });

    // Auto-salvamento de campos da Peça
    const fieldBindings = [
      ['inpHourlyRate', 'hourlyRate', Number],
      ['inpOverhead', 'overheadPercent', Number],
      ['inpProfitMargin', 'profitMargin', Number],
      ['inpSalePriceOverride', 'salePriceOverride', Number],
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
        await saveProject(p, false);
        if (['hourlyRate', 'overheadPercent', 'profitMargin', 'salePriceOverride'].includes(prop)) {
          renderPricingHeroOnly();
          refreshQuotePreview();
        }
      });
    });

    // Pagamentos na Peça
    document.getElementById('btnRecordPayment').addEventListener('click', openRecordPaymentModal);
    document.getElementById('projectPaymentsList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-del-proj-tx]');
      if (!btn || !confirm('Remover este pagamento do histórico e do Financeiro?')) return;
      const p = getCurrentProject();
      await dbDelete('transactions', btn.dataset.delProjTx);
      state.transactions = state.transactions.filter((t) => t.id !== btn.dataset.delProjTx);
      if (p) {
        p.depositPaid = getProjectPaidTotal(p);
        await saveProject(p);
      }
      renderPricingTab();
      showToast('Pagamento removido.');
    });

    // Mensagens Padrão na aba Preço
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
      const text = encodeURIComponent(document.getElementById('quotePreview').value);
      const cleanPhone = (p && p.clientPhone ? p.clientPhone : '').replace(/\D/g, '');
      const phonePrefix = cleanPhone ? (cleanPhone.startsWith('55') ? cleanPhone : `55${cleanPhone}`) : '';
      const url = phonePrefix ? `https://wa.me/${phonePrefix}?text=${text}` : `https://wa.me/?text=${text}`;
      window.open(url, '_blank');
    });

    // Receita & Fotos da Peça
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
      copy.salePriceOverride = 0;
      copy.rowCounter = 0;
      // Materiais copiados não dão baixa retroativa até nova produção, mas preservam link de alerta de reajuste
      copy.materials = (copy.materials || []).map((m) => ({ ...m, id: uid(), deductedFromStock: false, allocations: [] }));
      copy.createdAt = Date.now();
      copy.updatedAt = Date.now();
      await saveProject(copy);
      switchView('detail', copy.id);
      showToast('Peça duplicada!');
    });

    document.getElementById('btnDeleteProject').addEventListener('click', async () => {
      const p = getCurrentProject();
      if (!p || !confirm(`Excluir definitivamente "${p.name}"?`)) return;
      await dbDelete('projects', p.id);
      state.projects = state.projects.filter((item) => item.id !== p.id);
      await markDataChanged();
      switchView('projects');
      showToast('Peça excluída.');
    });

    // Estoque (Filtros & Ações dos Cards)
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

    // Financeiro (Períodos & Extrato)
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
      const btn = e.target.closest('[data-del-tx]');
      if (!btn || !confirm('Excluir este lançamento financeiro?')) return;
      const tx = state.transactions.find((t) => t.id === btn.dataset.delTx);
      await dbDelete('transactions', btn.dataset.delTx);
      state.transactions = state.transactions.filter((t) => t.id !== btn.dataset.delTx);
      if (tx && tx.projectId) {
        const proj = state.projects.find((p) => p.id === tx.projectId);
        if (proj) {
          proj.depositPaid = getProjectPaidTotal(proj);
          await saveProject(proj, false);
        }
      }
      await markDataChanged();
      renderFinanceView();
      showToast('Lançamento excluído.');
    });

    // Ajustes, Modelos de Mensagem & Backup
    document.getElementById('btnSaveSettings').addEventListener('click', async () => {
      state.settings = {
        ...state.settings,
        key: 'app_defaults',
        hourlyRate: Number(document.getElementById('setHourlyRate').value) || 0,
        overheadPercent: Number(document.getElementById('setOverhead').value) || 0,
        profitMargin: Number(document.getElementById('setProfitMargin').value) || 0,
        backupReminderDays: Math.max(1, Number(document.getElementById('setBackupDays').value) || 7),
        pixKey: document.getElementById('setPixKey').value.trim(),
        careDefault: document.getElementById('setCareDefault').value.trim()
      };
      await dbPut('settings', state.settings);
      showToast('Padrões salvos!');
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

    // Modal backdrop & Visibility
    document.getElementById('modalBackdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modalBackdrop') closeModal();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) updateTimerDisplay();
    });
  }

  // =========================================================================
  // 19. CARREGAMENTO, MIGRAÇÃO v1 -> v2 & INICIALIZAÇÃO
  // =========================================================================
  async function loadAllData() {
    state.projects = await dbGetAll('projects');
    state.inventory = await dbGetAll('inventory');
    state.transactions = await dbGetAll('transactions');

    // Migra fios antigos da v1.0 (store 'yarns') para o novo 'inventory' se ainda existirem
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
          messageTemplates: Array.isArray(found.messageTemplates) && found.messageTemplates.length > 0
            ? found.messageTemplates
            : DEFAULT_TEMPLATES
        }
      : { ...DEFAULT_SETTINGS };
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
