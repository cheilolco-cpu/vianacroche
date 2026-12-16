(() => {
  'use strict';

  const APP_VERSION = '3.3';
  let storagePersisted = null;
  const _btnLocks = new WeakSet();

  async function withLock(btnOrId, fn) {
    const btn = typeof btnOrId === 'string' ? document.getElementById(btnOrId) : btnOrId;
    if (btn && (_btnLocks.has(btn) || btn.disabled)) return;
    if (btn) { _btnLocks.add(btn); btn.disabled = true; }
    try {
      return await fn();
    } finally {
      if (btn) { _btnLocks.delete(btn); if (btn.isConnected) btn.disabled = false; }
    }
  }

  async function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persisted) {
        let p = await navigator.storage.persisted();
        if (!p && navigator.storage.persist) p = await navigator.storage.persist();
        storagePersisted = p;
      }
    } catch { storagePersisted = false; }
  }

  // Controle seguro de estoque multi-unidade (qty >= 1)
  async function consumeStockUnit(stItem, targetStatus, orderRef) {
    if (!stItem) return;
    const curQty = Math.max(1, Math.floor(Number(stItem.qty) || 1));
    if (curQty > 1) {
      stItem.qty = curQty - 1;
      stItem.status = 'Disponível';
      stItem.reservedFor = '';
      stItem.orderId = '';
    } else {
      stItem.qty = 1;
      stItem.status = targetStatus;
      if (targetStatus === 'Reservado') {
        stItem.reservedFor = `${orderRef.clientName || 'Cliente'} (${orderRef.code})`;
        stItem.orderId = orderRef.id;
      } else {
        stItem.reservedFor = '';
        stItem.orderId = orderRef.id;
        stItem.soldAt = Date.now();
      }
    }
    stItem.updatedAt = Date.now();
    await dbPut('items', stItem);
  }

  async function logCreditMovement({ clientId, type, delta, balanceAfter, description, refId = '' }) {
    if (!clientId || Math.abs(Number(delta) || 0) < 0.005) return null;
    const entry = {
      id: uid(),
      date: todayISO(),
      createdAt: Date.now(),
      clientId,
      type: type || 'ajuste',
      delta: Number((Number(delta) || 0).toFixed(2)),
      balanceAfter: Math.max(0, Number((Number(balanceAfter) || 0).toFixed(2))),
      description: String(description || 'Movimentação de crédito'),
      refId
    };
    await dbPut('credit_logs', entry);
    state.creditLogs.unshift(entry);
    return entry;
  }

  async function releaseStockUnit(stItem) {
    if (!stItem) return;
    if (stItem.status === 'Disponível') {
      stItem.qty = Math.max(1, Math.floor(Number(stItem.qty) || 1)) + 1;
    } else {
      stItem.status = 'Disponível';
      stItem.qty = Math.max(1, Math.floor(Number(stItem.qty) || 1));
      stItem.reservedFor = '';
      stItem.orderId = '';
    }
    stItem.updatedAt = Date.now();
    await dbPut('items', stItem);
  }
  const DB_NAME = 'brecho_gestao_db';
  const DB_VERSION = 3;

  const CATEGORIES = ['Roupas', 'Acessórios', 'Brinquedos'];
  const AUDIENCES = ['Feminino', 'Masculino', 'Unissex', 'Infantil'];
  const CONDITIONS = ['Seminovo', 'Novo com tag', 'Bom estado'];
  const SIZES = ['P', 'M', 'G', 'GG', 'XG', '34', '36', '38', '40', '42', '44', '46', '48', 'Único', 'Infantil', 'Bebê'];
  const PAYMENT_METHODS = ['Pix', 'Dinheiro', 'Cartão', 'Fiado'];

  const DEFAULT_SETTINGS = {
    key: 'brecho_defaults',
    storeName: 'Brechó Charminho',
    storeContact: '',
    storeLogo: '',
    pixKey: '',
    captionFooter: '',
    darkMode: false,
    nextCodeNumber: 1,
    nextOrderNumber: 1,
    lastBackupAt: null,
    changesSinceBackup: 0,
    backupReminderDays: 7
  };

  let db = null;
  let toastTimeout = null;
  let launchPhotos = [];
  let activeCameraStream = null;
  let activeScanInterval = null;
  let audioCtx = null;

  const state = {
    items: [],
    orders: [],
    clients: [],
    purchases: [],
    creditLogs: [],
    transactions: [],
    settings: { ...DEFAULT_SETTINGS },
    currentView: 'launch',
    stockCategory: 'Todas',
    stockStatus: 'Disponível',
    stockSearch: '',
    orderStatus: 'Aberto',
    orderSearch: '',
    clientSearch: '',
    finTab: 'day',
    finPeriodMode: 'day', // 'day' | 'month' | 'custom'
    finDate: todayISO(),
    finMonth: todayISO().slice(0, 7),
    finStartDate: `${todayISO().slice(0, 7)}-01`,
    finEndDate: todayISO(),
    bannerDismissed: false
  };

  // =========================================================================
  // 1. SERVICE WORKER & INDEXEDDB
  // =========================================================================
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then((reg) => {
        if (reg && reg.update) reg.update().catch(() => {});
      }).catch((err) => console.warn('SW:', err));
    });
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const database = e.target.result;
        ['items', 'orders', 'clients', 'purchases', 'credit_logs', 'transactions'].forEach((s) => {
          if (!database.objectStoreNames.contains(s)) database.createObjectStore(s, { keyPath: 'id' });
        });
        if (!database.objectStoreNames.contains('settings')) {
          database.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => reject(e.target.error);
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

  function dbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(value);
      req.onsuccess = () => resolve(value);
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
  // 2. UTILITÁRIOS, SOM DE BIP & PROCESSAMENTO DE IMAGENS
  // =========================================================================
  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  }

  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatBRL(val) {
    return (Number(val) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function formatDateBR(iso) {
    if (!iso) return '';
    const p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function formatFullDateTimeBR(ts = Date.now()) {
    return new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function daysSinceTs(ts, isoFallback = '') {
    let base = Number(ts) || 0;
    if (!base && isoFallback) {
      const parsed = Date.parse(isoFallback + 'T12:00:00');
      if (!isNaN(parsed)) base = parsed;
    }
    if (!base) return 0;
    return Math.max(0, Math.floor((Date.now() - base) / (24 * 60 * 60 * 1000)));
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function playBeep(kind = 'ok') {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      if (kind === 'ok') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1180, audioCtx.currentTime);
        gain.gain.setValueAtTime(0.16, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.11);
        osc.start();
        osc.stop(audioCtx.currentTime + 0.12);
        if (navigator.vibrate) navigator.vibrate(65);
      } else {
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(240, audioCtx.currentTime);
        gain.gain.setValueAtTime(0.14, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.22);
        osc.start();
        osc.stop(audioCtx.currentTime + 0.24);
        if (navigator.vibrate) navigator.vibrate([90, 50, 90]);
      }
    } catch {}
  }

  function getCategoryEmoji(cat) {
    if (cat === 'Roupas') return '👗';
    if (cat === 'Acessórios') return '👜';
    if (cat === 'Brinquedos') return '🧸';
    return '🛍️';
  }

  function statusSlug(st) {
    return String(st || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  function formatCode(num) {
    return `#${String(Math.max(1, Number(num) || 1)).padStart(4, '0')}`;
  }

  function formatOrderCode(num) {
    return `#P${String(Math.max(1, Number(num) || 1)).padStart(4, '0')}`;
  }

  function buildWhatsUrl(phone, text = '') {
    const clean = String(phone || '').replace(/\D/g, '');
    const prefix = clean ? (clean.startsWith('55') ? clean : `55${clean}`) : '';
    const q = text ? `?text=${encodeURIComponent(text)}` : '';
    return prefix ? `https://wa.me/${prefix}${q}` : `https://wa.me/${q}`;
  }

  function findItemByScannedCode(rawText) {
    const raw = String(rawText || '').trim().toUpperCase();
    if (!raw) return null;
    const digits = raw.replace(/\D/g, '');
    // Exact code match (#0001)
    let found = state.items.find((it) => String(it.code || '').toUpperCase() === raw);
    if (found) return found;
    // Match without '#' or ignoring leading zeros (e.g. "12" -> "#0012")
    if (digits) {
      const targetNum = parseInt(digits, 10);
      found = state.items.find((it) => {
        const d = String(it.code || '').replace(/\D/g, '');
        return d && parseInt(d, 10) === targetNum;
      });
      if (found) return found;
    }
    return null;
  }

  function applyBrandHeader() {
    const name = (state.settings.storeName || 'Brechó Charminho').trim();
    const logo = state.settings.storeLogo || '';
    document.title = name;
    const subEl = document.getElementById('topbarBrandSub');
    if (subEl) subEl.textContent = name;
    const wrap = document.getElementById('topbarLogoWrap');
    const img = document.getElementById('topbarLogoImg');
    if (wrap && img) {
      if (logo) {
        img.src = logo;
        wrap.classList.remove('hidden');
      } else {
        img.src = '';
        wrap.classList.add('hidden');
      }
    }
  }

  async function compressImageLowMemory(file, maxSide = 1280, quality = 0.78) {
    let bitmap = null;
    let objUrl = null;
    const canvas = document.createElement('canvas');
    try {
      let srcEl = null;
      let width = 0;
      let height = 0;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmap = await createImageBitmap(file);
          srcEl = bitmap; width = bitmap.width; height = bitmap.height;
        } catch { bitmap = null; }
      }
      if (!srcEl) {
        objUrl = URL.createObjectURL(file);
        srcEl = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('Imagem inválida'));
          img.src = objUrl;
        });
        width = srcEl.naturalWidth || srcEl.width;
        height = srcEl.naturalHeight || srcEl.height;
      }
      if (width > maxSide || height > maxSide) {
        if (width > height) { height = Math.round((height * maxSide) / width); width = maxSide; }
        else { width = Math.round((width * maxSide) / height); height = maxSide; }
      }
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(srcEl, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', quality);
    } finally {
      if (bitmap && typeof bitmap.close === 'function') { try { bitmap.close(); } catch {} }
      if (objUrl) { try { URL.revokeObjectURL(objUrl); } catch {} }
      canvas.width = 0; canvas.height = 0;
    }
  }

  async function compressLogoImage(file, maxSide = 360) {
    let bitmap = null;
    let objUrl = null;
    const canvas = document.createElement('canvas');
    try {
      let srcEl = null;
      let width = 0;
      let height = 0;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmap = await createImageBitmap(file);
          srcEl = bitmap; width = bitmap.width; height = bitmap.height;
        } catch { bitmap = null; }
      }
      if (!srcEl) {
        objUrl = URL.createObjectURL(file);
        srcEl = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error('Logo inválido'));
          img.src = objUrl;
        });
        width = srcEl.naturalWidth || srcEl.width;
        height = srcEl.naturalHeight || srcEl.height;
      }
      if (width > maxSide || height > maxSide) {
        if (width > height) { height = Math.round((height * maxSide) / width); width = maxSide; }
        else { width = Math.round((width * maxSide) / height); height = maxSide; }
      }
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(srcEl, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    } finally {
      if (bitmap && typeof bitmap.close === 'function') { try { bitmap.close(); } catch {} }
      if (objUrl) { try { URL.revokeObjectURL(objUrl); } catch {} }
      canvas.width = 0; canvas.height = 0;
    }
  }

  function captureVideoFrame(videoEl, maxSide = 1280, quality = 0.78) {
    const canvas = document.createElement('canvas');
    try {
      let width = videoEl.videoWidth || 1280;
      let height = videoEl.videoHeight || 960;
      if (width > maxSide || height > maxSide) {
        if (width > height) { height = Math.round((height * maxSide) / width); width = maxSide; }
        else { width = Math.round((width * maxSide) / height); height = maxSide; }
      }
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', quality);
    } finally {
      canvas.width = 0; canvas.height = 0;
    }
  }

  function dataUrlToFile(dataUrl, filename = 'arquivo.jpg') {
    const arr = dataUrl.split(',');
    const mime = (arr[0].match(/:(.*?);/) || [])[1] || 'image/jpeg';
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) u8arr[n] = bstr.charCodeAt(n);
    return new File([u8arr], filename, { type: mime });
  }

  function stopInAppCamera() {
    if (activeScanInterval) {
      clearInterval(activeScanInterval);
      activeScanInterval = null;
    }
    if (activeCameraStream) {
      try { activeCameraStream.getTracks().forEach((t) => t.stop()); } catch {}
      activeCameraStream = null;
    }
  }

  async function markChanged() {
    state.settings.changesSinceBackup = (Number(state.settings.changesSinceBackup) || 0) + 1;
    await dbPut('settings', state.settings);
    updateBackupBanner();
    updateOpenOrdersBadge();
  }

  function updateOpenOrdersBadge() {
    const badge = document.getElementById('navOpenOrdersBadge');
    if (!badge) return;
    const openCount = state.orders.filter((o) => o.status === 'Aberto').length;
    badge.textContent = String(openCount);
    badge.classList.toggle('hidden', openCount === 0);
  }

  function updateBackupBanner() {
    const banner = document.getElementById('backupBanner');
    if (state.bannerDismissed) { banner.classList.add('hidden'); return; }
    const total = state.items.length + state.orders.length + state.transactions.length;
    const changes = Number(state.settings.changesSinceBackup) || 0;
    const days = Math.max(1, Number(state.settings.backupReminderDays) || 7);
    const daysSince = state.settings.lastBackupAt
      ? Math.floor((Date.now() - state.settings.lastBackupAt) / (24 * 60 * 60 * 1000))
      : null;

    let msg = '';
    if (daysSince !== null && daysSince >= days && changes > 0) {
      msg = `Faz ${daysSince} dias desde o último backup (${changes} alterações).`;
    } else if (changes >= 15) {
      msg = `${changes} alterações desde o último backup. Salve uma cópia segura!`;
    } else if (!state.settings.lastBackupAt && total >= 10) {
      msg = `Você já cadastrou ${total} registros. Faça seu primeiro backup!`;
    }
    if (msg) {
      document.getElementById('backupBannerText').textContent = msg;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  function saveLaunchDraft() {
    try {
      const draft = {
        price: document.getElementById('launchPrice').value,
        size: document.getElementById('launchSize').value,
        name: document.getElementById('launchName').value,
        category: document.getElementById('launchCategory').value,
        audience: document.getElementById('launchAudience').value,
        condition: document.getElementById('launchCondition').value,
        qty: document.getElementById('launchQty').value,
        details: document.getElementById('launchDetails').value,
        cost: document.getElementById('launchCost').value
      };
      sessionStorage.setItem('brecho_launch_draft', JSON.stringify(draft));
    } catch {}
  }

  function restoreLaunchDraft() {
    try {
      const raw = sessionStorage.getItem('brecho_launch_draft');
      if (!raw) return;
      const d = JSON.parse(raw);
      if (d.price !== undefined) document.getElementById('launchPrice').value = d.price;
      if (d.size) document.getElementById('launchSize').value = d.size;
      if (d.name !== undefined) document.getElementById('launchName').value = d.name;
      if (d.category) document.getElementById('launchCategory').value = d.category;
      if (d.audience) document.getElementById('launchAudience').value = d.audience;
      if (d.condition) document.getElementById('launchCondition').value = d.condition;
      if (d.qty) document.getElementById('launchQty').value = d.qty;
      if (d.details !== undefined) document.getElementById('launchDetails').value = d.details;
      if (d.cost !== undefined) document.getElementById('launchCost').value = d.cost;
    } catch {}
  }

  function clearLaunchDraft() {
    try { sessionStorage.removeItem('brecho_launch_draft'); } catch {}
  }

  // =========================================================================
  // 3. GERADOR OFFLINE DE QR CODE (ISO/IEC 18004 — VERSÕES 1-3, NÍVEL M)
  // =========================================================================
  const QR_SPECS = {
    1: { size: 21, dataCw: 16, ecCw: 10, align: [] },
    2: { size: 25, dataCw: 28, ecCw: 16, align: [18] },
    3: { size: 29, dataCw: 44, ecCw: 26, align: [22] }
  };

  const QR_GF_EXP = new Uint8Array(512);
  const QR_GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      QR_GF_EXP[i] = x;
      QR_GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
  })();

  function qrGfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
  }

  function qrRsRemainder(data, ecCount) {
    let poly = [1];
    for (let i = 0; i < ecCount; i++) {
      const nxt = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        nxt[j] ^= poly[j];
        nxt[j + 1] ^= qrGfMul(poly[j], QR_GF_EXP[i]);
      }
      poly = nxt;
    }
    const rem = new Array(ecCount).fill(0);
    for (let k = 0; k < data.length; k++) {
      const factor = data[k] ^ rem[0];
      rem.shift();
      rem.push(0);
      if (factor !== 0) {
        for (let j = 0; j < ecCount; j++) {
          rem[j] ^= qrGfMul(poly[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function qrFormatBits(ecLevelBits, mask) {
    const data = (ecLevelBits << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >> 9) & 1 ? 0x537 : 0);
    }
    return (((data << 10) | rem) ^ 0x5412);
  }

  function generateQrMatrix(text) {
    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    let raw = encoder ? Array.from(encoder.encode(String(text || '#0000'))) : Array.from(String(text || '#0000')).map((c) => c.charCodeAt(0) & 0xff);
    if (raw.length > 42) raw = raw.slice(0, 42);
    const ver = raw.length <= 14 ? 1 : (raw.length <= 26 ? 2 : 3);
    const spec = QR_SPECS[ver];
    const size = spec.size;

    const bits = [];
    const pushBits = (val, count) => {
      for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(raw.length, 8);
    raw.forEach((b) => pushBits(b, 8));

    const capBits = spec.dataCw * 8;
    pushBits(0, Math.min(4, capBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCw = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      dataCw.push(v);
    }
    const padBytes = [0xec, 0x11];
    let pi = 0;
    while (dataCw.length < spec.dataCw) {
      dataCw.push(padBytes[pi % 2]);
      pi++;
    }

    const ecCw = qrRsRemainder(dataCw, spec.ecCw);
    const allCw = dataCw.concat(ecCw);
    const allBits = [];
    for (const cw of allCw) {
      for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
    }

    const mat = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    const setFunc = (r, c, val) => {
      if (r >= 0 && r < size && c >= 0 && c < size) {
        mat[r][c] = val ? 1 : 0;
        isFunc[r][c] = 1;
      }
    };
    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr;
          const c = c0 + dc;
          if (r >= 0 && r < size && c >= 0 && c < size) {
            const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
            const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            setFunc(r, c, inOuter && (onBorder || inCenter));
          }
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }
    for (const center of spec.align) {
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(center + dr, center + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
    setFunc(size - 8, 8, 1);

    for (let i = 0; i < 9; i++) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }
    for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, 0);
    for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, 0);

    let bitIdx = 0;
    let col = size - 1;
    let upward = true;
    while (col > 0) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const r = upward ? (size - 1 - step) : step;
        for (let dc = 0; dc >= -1; dc--) {
          const c = col + dc;
          if (!isFunc[r][c]) {
            mat[r][c] = bitIdx < allBits.length ? allBits[bitIdx] : 0;
            bitIdx++;
          }
        }
      }
      upward = !upward;
      col -= 2;
    }

    const maskFns = [
      (r, c) => (r + c) % 2 === 0,
      (r, c) => r % 2 === 0,
      (r, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    ];

    const applyFormat = (m, maskId) => {
      const fb = qrFormatBits(0b00, maskId); // Level M
      for (let i = 0; i < 6; i++) m[8][i] = (fb >> (14 - i)) & 1;
      m[8][7] = (fb >> 8) & 1;
      m[8][8] = (fb >> 7) & 1;
      m[7][8] = (fb >> 6) & 1;
      for (let i = 0; i < 6; i++) m[5 - i][8] = (fb >> (5 - i)) & 1;
      for (let i = 0; i < 8; i++) m[8][size - 1 - i] = (fb >> i) & 1;
      for (let i = 0; i < 7; i++) m[size - 1 - i][8] = (fb >> (14 - i)) & 1;
    };

    const penalty = (m) => {
      let score = 0;
      for (let r = 0; r < size; r++) {
        let run = 1;
        for (let c = 1; c < size; c++) {
          if (m[r][c] === m[r][c - 1]) {
            run++;
            if (run === 5) score += 3;
            else if (run > 5) score += 1;
          } else run = 1;
        }
      }
      for (let c = 0; c < size; c++) {
        let run = 1;
        for (let r = 1; r < size; r++) {
          if (m[r][c] === m[r - 1][c]) {
            run++;
            if (run === 5) score += 3;
            else if (run > 5) score += 1;
          } else run = 1;
        }
      }
      let dark = 0;
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          dark += m[r][c];
          if (r < size - 1 && c < size - 1) {
            const v = m[r][c];
            if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
          }
        }
      }
      score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
      return score;
    };

    let bestMat = null;
    let bestScore = Infinity;
    for (let mid = 0; mid < maskFns.length; mid++) {
      const cand = mat.map((row) => new Uint8Array(row));
      const fn = maskFns[mid];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunc[r][c] && fn(r, c)) cand[r][c] ^= 1;
        }
      }
      applyFormat(cand, mid);
      const sc = penalty(cand);
      if (sc < bestScore) { bestScore = sc; bestMat = cand; }
    }
    return bestMat;
  }

  function buildQrSvg(text) {
    const mat = generateQrMatrix(text);
    const sz = mat.length;
    const q = 2;
    const full = sz + q * 2;
    const paths = [];
    for (let r = 0; r < sz; r++) {
      for (let c = 0; c < sz; c++) {
        if (mat[r][c]) paths.push(`M${c + q},${r + q}h1v1h-1z`);
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges"><rect width="${full}" height="${full}" fill="#FFFFFF"/><path d="${paths.join('')}" fill="#000000"/></svg>`;
  }

  function drawQrOnCanvas(ctx, text, boxX, boxY, boxSize) {
    const mat = generateQrMatrix(text);
    const sz = mat.length;
    const q = 2;
    const full = sz + q * 2;
    const cell = boxSize / full;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(boxX, boxY, boxSize, boxSize);
    ctx.fillStyle = '#000000';
    for (let r = 0; r < sz; r++) {
      for (let c = 0; c < sz; c++) {
        if (mat[r][c]) {
          ctx.fillRect(
            Math.floor(boxX + (c + q) * cell),
            Math.floor(boxY + (r + q) * cell),
            Math.ceil(cell),
            Math.ceil(cell)
          );
        }
      }
    }
  }


  // =========================================================================
  // 4. NAVEGAÇÃO, MODAIS, CÂMERA INTEGRADA & LEITOR QR (CONSULTA + PDV)
  // =========================================================================
  function openModal(html) {
    document.getElementById('modalContent').innerHTML = html;
    document.getElementById('modalBackdrop').classList.remove('hidden');
  }

  function closeModal() {
    stopInAppCamera();
    document.getElementById('modalBackdrop').classList.add('hidden');
    document.getElementById('modalContent').innerHTML = '';
  }

  async function openInAppCameraModal(facingMode = 'environment') {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Abrindo seletor de imagens do aparelho...');
      document.getElementById('launchGalleryInput').click();
      return;
    }

    stopInAppCamera();
    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <strong>📷 Câmera Rápida</strong>
        <button id="btnCamCloseTop" type="button" class="btn btn-secondary btn-xs">Fechar</button>
      </div>
      <div class="cam-stage">
        <video id="camVideo" class="cam-video" autoplay playsinline muted></video>
        <div id="camFlash" class="cam-flash"></div>
        <span id="camCountBadge" class="cam-counter-badge">${launchPhotos.length} foto(s)</span>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button id="btnCamFlip" type="button" class="btn btn-secondary btn-sm">🔄 Virar</button>
        <button id="btnCamSnap" type="button" class="btn btn-primary" style="flex:2;">📸 Fotografar</button>
        <button id="btnCamDone" type="button" class="btn btn-blue btn-sm">✅ Concluir</button>
      </div>
      <div class="list-sub" style="text-align:center; margin-top:8px;">
        Toque em <strong>Fotografar</strong> quantas vezes quiser e depois em <strong>Concluir</strong>.
      </div>
    `);

    document.getElementById('btnCamCloseTop').onclick = closeModal;
    document.getElementById('btnCamDone').onclick = closeModal;
    document.getElementById('btnCamFlip').onclick = () => {
      openInAppCameraModal(facingMode === 'environment' ? 'user' : 'environment');
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1600 }, height: { ideal: 1200 } },
        audio: false
      });
      activeCameraStream = stream;
      const video = document.getElementById('camVideo');
      if (!video) { stopInAppCamera(); return; }
      video.srcObject = stream;
      await video.play().catch(() => {});

      document.getElementById('btnCamSnap').onclick = () => {
        if (launchPhotos.length >= 6) { showToast('Máximo de 6 fotos por item.'); return; }
        const dataUrl = captureVideoFrame(video, 1280, 0.78);
        launchPhotos.push(dataUrl);
        renderLaunchPhotosStrip();
        const badge = document.getElementById('camCountBadge');
        if (badge) badge.textContent = `${launchPhotos.length} foto(s)`;
        const flash = document.getElementById('camFlash');
        if (flash) {
          flash.classList.add('active');
          setTimeout(() => flash.classList.remove('active'), 140);
        }
        showToast(`Foto ${launchPhotos.length} capturada!`);
      };
    } catch {
      closeModal();
      showToast('Sem acesso à câmera integrada. Escolha a foto pela Galeria.');
      document.getElementById('launchGalleryInput').click();
    }
  }

  // Leitor de QR Code com Modo Consulta Rápida e Modo Caixa (PDV)
  async function openQrScannerModal(initialMode = 'consult', facingMode = 'environment') {
    stopInAppCamera();
    let scanMode = initialMode; // 'consult' | 'pdv'
    let pdvItems = [];
    let pdvDiscount = 0;
    let pdvClientId = '';
    let pdvClientName = '';
    let pdvClientPhone = '';
    let lastReadCode = '';
    let lastReadTime = 0;
    let torchOn = false;

    const hasNativeDetector = typeof window.BarcodeDetector === 'function';
    let detector = null;
    if (hasNativeDetector) {
      try { detector = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch { detector = null; }
    }

    const clientOpts = `<option value="">— Cliente avulsa / Digitar abaixo —</option>` +
      [...state.clients]
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'))
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
        .join('');

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:8px;">
        <strong>📷 Leitor QR Code</strong>
        <div style="display:flex; gap:5px;">
          <button id="btnQrTorch" type="button" class="btn btn-secondary btn-xs hidden" title="Ligar/Desligar lanterna">🔦</button>
          <button id="btnQrFlip" type="button" class="btn btn-secondary btn-xs" title="Alternar câmera">🔄</button>
          <button id="btnQrClose" type="button" class="btn btn-secondary btn-xs">Fechar</button>
        </div>
      </div>

      <div class="subtabs" id="qrModeTabs" style="margin-bottom:10px;">
        <button type="button" class="subtab ${scanMode === 'consult' ? 'active' : ''}" data-qrmode="consult">🔍 Consulta Rápida</button>
        <button type="button" class="subtab ${scanMode === 'pdv' ? 'active' : ''}" data-qrmode="pdv">🛒 Modo Caixa (PDV)</button>
      </div>

      <div class="cam-stage scanner-stage" id="qrCamStage">
        <video id="qrVideo" class="cam-video" autoplay playsinline muted></video>
        <div id="qrReticle" class="qr-reticle"></div>
        <div id="qrStatusPill" class="qr-status-pill">${detector ? 'Aponte para o QR Code da etiqueta' : 'Leitura por câmera indisponível neste navegador — digite o número abaixo'}</div>
      </div>

      <div style="display:flex; gap:6px; margin-bottom:10px;">
        <input id="qrManualCode" type="text" placeholder="Ou digite o número (ex: 12 ou #0012)..." style="flex:1;" />
        <button id="btnQrManualGo" type="button" class="btn btn-primary btn-sm">Ler</button>
      </div>

      <div id="qrConsultPanel" class="${scanMode === 'consult' ? '' : 'hidden'}">
        <div id="qrConsultResult" class="list-sub" style="text-align:center; padding:8px;">
          Aponte para a etiqueta QR de qualquer peça para consultar preço, tamanho, foto e status.
        </div>
      </div>

      <div id="qrPdvPanel" class="${scanMode === 'pdv' ? '' : 'hidden'}">
        <div class="form-grid" style="margin-bottom:8px;">
          <div class="form-group" style="margin-bottom:0;">
            <label for="pdvClientSel">Cliente (opcional)</label>
            <select id="pdvClientSel">${clientOpts}</select>
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <label for="pdvClientNameInp">Nome no recibo</label>
            <input id="pdvClientNameInp" type="text" placeholder="Cliente Avulsa" />
          </div>
        </div>

        <div class="order-items-box" style="max-height:24vh; overflow-y:auto; margin-bottom:8px;">
          <div id="pdvCartList"><div class="list-sub">Bipe as etiquetas QR para adicionar peças à venda...</div></div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
          <div id="pdvTotalBox" style="font-size:1.05rem; font-weight:800; color:var(--blue-dark);">Total: R$ 0,00 (0 peças)</div>
          <button id="btnPdvDiscount" type="button" class="btn btn-secondary btn-xs">🏷️ Desconto</button>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1.3fr; gap:8px;">
          <button id="btnPdvSaveOpen" type="button" class="btn btn-secondary btn-sm">🛍️ Salvar Sacola</button>
          <button id="btnPdvCheckout" type="button" class="btn btn-blue btn-sm">✅ Fechar Venda</button>
        </div>
      </div>
    `);

    const renderConsultResult = (item) => {
      const box = document.getElementById('qrConsultResult');
      if (!box) return;
      if (!item) {
        box.innerHTML = '<div class="list-sub" style="color:var(--danger); font-weight:700;">Peça não encontrada no estoque.</div>';
        return;
      }
      const thumb = item.photos && item.photos.length > 0 ? `<img src="${item.photos[0]}" alt="${escapeHtml(item.name)}" />` : getCategoryEmoji(item.category);
      const qtyBadge = (Number(item.qty) || 1) > 1 ? ` · ×${item.qty}` : '';
      box.innerHTML = `
        <div class="item-card" style="text-align:left; margin:0;">
          <div class="item-card-top">
            <div class="item-thumb" id="btnQrConsultZoom">${thumb}</div>
            <div class="item-body">
              <div style="display:flex; justify-content:space-between; gap:6px;">
                <div><span class="item-code">${escapeHtml(item.code)}</span> <strong>${escapeHtml(item.name)}</strong></div>
                <div class="item-price">${formatBRL(item.price)}</div>
              </div>
              <div class="item-meta">
                <span class="status-pill ${statusSlug(item.status)}">${escapeHtml(item.status)}${escapeHtml(qtyBadge)}</span>
                <span class="status-pill cat">${escapeHtml(item.category)}</span>
                <span class="status-pill">Tam: ${escapeHtml(item.size)}</span>
                <span class="status-pill">${escapeHtml(item.condition)}</span>
              </div>
              ${item.details ? `<div class="item-note">${escapeHtml(item.details)}</div>` : ''}
            </div>
          </div>
          <div class="item-actions">
            ${item.status === 'Disponível' ? `<button type="button" class="btn btn-blue btn-xs" id="btnQrConsToPdv">🛒 Passar no Caixa</button>` : ''}
            ${item.status === 'Disponível' ? `<button type="button" class="btn btn-primary btn-xs" id="btnQrConsToOrd">🛍️ + Pedido</button>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" id="btnQrConsTag">🏷️ QR</button>
            <button type="button" class="btn btn-secondary btn-xs" id="btnQrConsEdit">✏️ Editar</button>
          </div>
        </div>
      `;
      const z = document.getElementById('btnQrConsultZoom');
      if (z && item.photos && item.photos.length > 0) z.onclick = () => openZoomModal(item);
      const bPdv = document.getElementById('btnQrConsToPdv');
      if (bPdv) bPdv.onclick = () => { switchScanMode('pdv'); handleScannedCode(item.code, true); };
      const bOrd = document.getElementById('btnQrConsToOrd');
      if (bOrd) bOrd.onclick = () => { closeModal(); openQuickAddToOrderModal(item); };
      document.getElementById('btnQrConsTag').onclick = () => { closeModal(); openTagsPreviewModal([item]); };
      document.getElementById('btnQrConsEdit').onclick = () => { closeModal(); openEditItemModal(item); };
    };

    const renderPdvCart = () => {
      const listEl = document.getElementById('pdvCartList');
      const totEl = document.getElementById('pdvTotalBox');
      if (!listEl || !totEl) return;
      const subtotal = pdvItems.reduce((s, it) => s + (Number(it.price) || 0), 0);
      const total = Math.max(0, Number((subtotal - pdvDiscount).toFixed(2)));
      totEl.innerHTML = `Total: ${formatBRL(total)} <span class="list-sub" style="font-weight:600;">(${pdvItems.length} peça${pdvItems.length === 1 ? '' : 's'}${pdvDiscount > 0.01 ? ` · desc. −${formatBRL(pdvDiscount)}` : ''})</span>`;

      if (pdvItems.length === 0) {
        listEl.innerHTML = '<div class="list-sub">Bipe as etiquetas QR para adicionar peças à venda...</div>';
        return;
      }
      listEl.innerHTML = pdvItems.map((it, idx) => `
        <div class="order-item-line">
          <div style="min-width:0; flex:1;">
            <span class="item-code">${escapeHtml(it.code)}</span>
            <strong>${escapeHtml(it.name)}</strong>
            <span class="list-sub">(${escapeHtml(it.size)})</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
            <strong>${formatBRL(it.price)}</strong>
            <button type="button" class="btn btn-danger btn-xs" style="padding:2px 6px;" data-pdv-rm-idx="${idx}">✕</button>
          </div>
        </div>
      `).join('');

      listEl.querySelectorAll('[data-pdv-rm-idx]').forEach((btn) => {
        btn.onclick = () => {
          pdvItems.splice(Number(btn.dataset.pdvRmIdx), 1);
          renderPdvCart();
        };
      });
    };

    const flashReticle = () => {
      const ret = document.getElementById('qrReticle');
      if (ret) { ret.classList.add('hit'); setTimeout(() => ret.classList.remove('hit'), 260); }
    };

    const handleScannedCode = (rawVal, bypassCooldown = false) => {
      const now = Date.now();
      const norm = String(rawVal || '').trim().toUpperCase();
      if (!norm) return;
      if (!bypassCooldown && norm === lastReadCode && (now - lastReadTime) < 1600) return;
      lastReadCode = norm;
      lastReadTime = now;

      const item = findItemByScannedCode(norm);
      const pill = document.getElementById('qrStatusPill');

      if (!item) {
        playBeep('error');
        if (pill) pill.textContent = `❌ Código "${norm}" não encontrado`;
        if (scanMode === 'consult') renderConsultResult(null);
        else showToast(`Código "${norm}" não encontrado.`);
        return;
      }

      if (scanMode === 'consult') {
        playBeep('ok');
        flashReticle();
        if (pill) pill.textContent = `✓ Lido: ${item.code} · ${formatBRL(item.price)}`;
        renderConsultResult(item);
      } else {
        if (item.status === 'Vendido') {
          playBeep('error');
          if (pill) pill.textContent = `⚠️ ${item.code} já está VENDIDO!`;
          showToast(`${item.code} já foi vendido!`);
          return;
        }
        if (item.status === 'Reservado') {
          playBeep('error');
          if (pill) pill.textContent = `⚠️ ${item.code} está RESERVADO em outra sacola`;
          showToast(`${item.code} está reservado (${item.reservedFor || 'outra sacola'}).`);
          return;
        }
        const maxQty = Math.max(1, Math.floor(Number(item.qty) || 1));
        const alreadyInCart = pdvItems.filter((x) => x.id === item.id).length;
        if (alreadyInCart >= maxQty) {
          playBeep('error');
          if (pill) pill.textContent = maxQty > 1 ? `⚠️ Todas as ${maxQty} un. de ${item.code} já estão na sacola` : `⚠️ ${item.code} já está na sacola`;
          showToast(maxQty > 1 ? `Limite de estoque (${maxQty} un.) de ${item.code} atingido.` : `${item.code} já está na lista.`);
          return;
        }
        playBeep('ok');
        flashReticle();
        pdvItems.push(item);
        if (pill) pill.textContent = `✓ +1: ${item.code} ${item.name} (${formatBRL(item.price)})`;
        renderPdvCart();
      }
    };

    const switchScanMode = (m) => {
      scanMode = m;
      document.querySelectorAll('#qrModeTabs [data-qrmode]').forEach((b) => b.classList.toggle('active', b.dataset.qrmode === scanMode));
      document.getElementById('qrConsultPanel').classList.toggle('hidden', scanMode !== 'consult');
      document.getElementById('qrPdvPanel').classList.toggle('hidden', scanMode !== 'pdv');
    };

    document.getElementById('btnQrClose').onclick = closeModal;
    document.getElementById('btnQrFlip').onclick = () => openQrScannerModal(scanMode, facingMode === 'environment' ? 'user' : 'environment');
    document.querySelectorAll('#qrModeTabs [data-qrmode]').forEach((btn) => { btn.onclick = () => switchScanMode(btn.dataset.qrmode); });

    const manualInp = document.getElementById('qrManualCode');
    document.getElementById('btnQrManualGo').onclick = () => {
      const v = manualInp.value.trim();
      if (!v) return;
      handleScannedCode(v, true);
      manualInp.value = '';
    };
    manualInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); document.getElementById('btnQrManualGo').click(); }
    });

    document.getElementById('pdvClientSel').onchange = (e) => {
      const cli = state.clients.find((c) => c.id === e.target.value);
      pdvClientId = cli ? cli.id : '';
      pdvClientName = cli ? cli.name : '';
      pdvClientPhone = cli ? (cli.phone || '') : '';
      document.getElementById('pdvClientNameInp').value = pdvClientName;
    };

    document.getElementById('btnPdvDiscount').onclick = () => {
      const ans = prompt('Desconto em R$ (ex: 10):', String(pdvDiscount || 0));
      if (ans === null) return;
      pdvDiscount = Math.max(0, Number(ans.replace(',', '.')) || 0);
      renderPdvCart();
    };

    document.getElementById('btnPdvSaveOpen').onclick = () => withLock('btnPdvSaveOpen', async () => {
      if (pdvItems.length === 0) return showToast('Bipe ou adicione pelo menos 1 peça primeiro.');
      const cliName = document.getElementById('pdvClientNameInp').value.trim() || pdvClientName || 'Cliente Caixa';
      const ordNum = Number(state.settings.nextOrderNumber) || 1;
      const ordCode = formatOrderCode(ordNum);
      const newOrder = {
        id: uid(), code: ordCode, clientId: pdvClientId || '', clientName: cliName, clientPhone: pdvClientPhone || '',
        status: 'Aberto', items: [], discount: pdvDiscount, paidAmount: 0, creditUsed: 0, payments: [],
        paymentMethod: 'Pix', notes: 'Lançado no Modo Caixa (PDV QR)',
        createdAt: Date.now(), createdDate: todayISO(), finalizedAt: null, updatedAt: Date.now()
      };
      state.orders.unshift(newOrder);
      state.settings.nextOrderNumber = ordNum + 1;
      await dbPut('settings', state.settings);
      await addItemsToOrder(newOrder, pdvItems);
      closeModal();
      switchView('orders');
      showToast(`Sacola ${ordCode} salva com ${newOrder.items.length} peça(s)!`);
    });

    // No Fechar Venda pelo PDV, cria pedido temporário que só baixa estoque ao confirmar no Checkout
    document.getElementById('btnPdvCheckout').onclick = () => {
      if (pdvItems.length === 0) return showToast('Bipe ou adicione pelo menos 1 peça primeiro.');
      const cliName = document.getElementById('pdvClientNameInp').value.trim() || pdvClientName || 'Cliente Caixa';
      const tempOrder = {
        id: uid(), isTempDirectSale: true,
        code: formatOrderCode(Number(state.settings.nextOrderNumber) || 1),
        clientId: pdvClientId || '', clientName: cliName, clientPhone: pdvClientPhone || '',
        status: 'Aberto',
        items: pdvItems.map((st) => ({
          lineId: uid(), itemId: st.id, code: st.code, name: st.name, size: st.size,
          category: st.category, price: Number(st.price) || 0, cost: Number(st.cost) || 0, returned: false
        })),
        discount: pdvDiscount, paidAmount: 0, creditUsed: 0, payments: [], paymentMethod: 'Pix',
        notes: 'Venda PDV QR', createdAt: Date.now(), createdDate: todayISO(), updatedAt: Date.now()
      };
      closeModal();
      openCheckoutModal(tempOrder);
    };

    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
        activeCameraStream = stream;
        const video = document.getElementById('qrVideo');
        if (!video) { stopInAppCamera(); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});

        // Ativa botão de lanterna se o aparelho suportar
        const track = stream.getVideoTracks()[0];
        if (track && typeof track.getCapabilities === 'function') {
          const caps = track.getCapabilities();
          if (caps && caps.torch) {
            const btnTorch = document.getElementById('btnQrTorch');
            if (btnTorch) {
              btnTorch.classList.remove('hidden');
              btnTorch.onclick = async () => {
                torchOn = !torchOn;
                try {
                  await track.applyConstraints({ advanced: [{ torch: torchOn }] });
                  btnTorch.classList.toggle('btn-amber', torchOn);
                  btnTorch.classList.toggle('btn-secondary', !torchOn);
                } catch { showToast('Lanterna indisponível neste aparelho.'); }
              };
            }
          }
        }

        if (detector) {
          let busy = false;
          activeScanInterval = setInterval(async () => {
            if (busy || !video || video.readyState < 2) return;
            busy = true;
            try {
              const results = await detector.detect(video);
              if (results && results.length > 0 && results[0].rawValue) {
                handleScannedCode(results[0].rawValue, false);
              }
            } catch {}
            busy = false;
          }, 220);
        }
      } catch {
        const pill = document.getElementById('qrStatusPill');
        if (pill) pill.textContent = 'Câmera indisponível — digite o número da etiqueta abaixo';
      }
    }
  }

  function switchView(view) {
    state.currentView = view;
    document.getElementById('viewLaunch').classList.toggle('hidden', view !== 'launch');
    document.getElementById('viewStock').classList.toggle('hidden', view !== 'stock');
    document.getElementById('viewOrders').classList.toggle('hidden', view !== 'orders');
    document.getElementById('viewClients').classList.toggle('hidden', view !== 'clients');
    document.getElementById('viewFinance').classList.toggle('hidden', view !== 'finance');

    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === view);
    });

    const titleEl = document.getElementById('topTitle');
    const topBtn = document.getElementById('btnTopAction');

    if (view === 'launch') {
      titleEl.textContent = 'Lançamento';
      topBtn.classList.add('hidden');
      renderLaunchView();
    } else if (view === 'stock') {
      titleEl.textContent = 'Estoque';
      topBtn.textContent = '+ Item';
      topBtn.classList.remove('hidden');
      renderStockView();
    } else if (view === 'orders') {
      titleEl.textContent = 'Pedidos / Vendas';
      topBtn.textContent = '+ Pedido';
      topBtn.classList.remove('hidden');
      renderOrdersView();
    } else if (view === 'clients') {
      titleEl.textContent = 'Clientes';
      topBtn.textContent = '+ Cliente';
      topBtn.classList.remove('hidden');
      renderClientsView();
    } else if (view === 'finance') {
      titleEl.textContent = state.finTab === 'settings' ? 'Ajustes & Espaço' : 'Caixa & Lucro';
      topBtn.textContent = '+ Lançar';
      topBtn.classList.toggle('hidden', state.finTab === 'settings');
      renderFinanceView();
    }

    updateBackupBanner();
    updateOpenOrdersBadge();
    window.scrollTo(0, 0);
  }

  function openZoomModal(item) {
    const photos = item.photos && item.photos.length > 0 ? item.photos : [];
    if (photos.length === 0) return;
    let idx = 0;
    let zoomed = false;
    const renderZoom = () => {
      openModal(`
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
          <div>
            <strong>${escapeHtml(item.code)} · ${escapeHtml(item.name)}</strong>
            <div class="list-sub">${formatBRL(item.price)} · Tam: ${escapeHtml(item.size)} · Foto ${idx + 1}/${photos.length}</div>
          </div>
          <button id="btnCloseZoom" class="btn btn-secondary btn-xs">✕</button>
        </div>
        <div class="zoom-stage">
          <img id="zoomTargetImg" src="${photos[idx]}" alt="${escapeHtml(item.name)}" class="zoom-img ${zoomed ? 'zoomed' : ''}" />
        </div>
        <div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap; margin-top:12px;">
          ${photos.length > 1 ? `<button id="btnPrevPhoto" class="btn btn-secondary btn-sm">‹ Anterior</button>` : ''}
          <button id="btnToggleZoom" class="btn btn-primary btn-sm">${zoomed ? '🔍 Normal' : '🔎 Ampliar Zoom'}</button>
          ${photos.length > 1 ? `<button id="btnNextPhoto" class="btn btn-secondary btn-sm">Próxima ›</button>` : ''}
        </div>
      `);
      document.getElementById('btnCloseZoom').onclick = closeModal;
      document.getElementById('btnToggleZoom').onclick = () => { zoomed = !zoomed; renderZoom(); };
      if (photos.length > 1) {
        document.getElementById('btnPrevPhoto').onclick = () => { idx = (idx - 1 + photos.length) % photos.length; renderZoom(); };
        document.getElementById('btnNextPhoto').onclick = () => { idx = (idx + 1) % photos.length; renderZoom(); };
      }
    };
    renderZoom();
  }

  // =========================================================================
  // 5. ETIQUETAS DE ROUPA APENAS COM QR CODE (1 PEÇA, DO DIA OU LOTE)
  // =========================================================================
  function getItemQrPayload(item) {
    return String((item && item.code) || '#0000').trim();
  }

  function buildTagPreviewCardHtml(item, opts) {
    const { layout = 'a4_tag', showHole = true, showName = true } = opts;
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const logo = state.settings.storeLogo || '';
    const qrVal = getItemQrPayload(item);
    const cls = layout === 'a4_sticker' ? 'compact' : (layout === 'thermal_58' ? 'thermal' : '');
    const holeHtml = layout === 'a4_tag' && showHole ? '<div class="tag-hole"></div>' : '';
    const hasPromo = Number(item.originalPrice) > Number(item.price) + 0.01;

    return `
      <div class="tag-card-preview ${cls}">
        ${holeHtml}
        <div class="tag-store-head">
          ${logo ? `<img src="${logo}" alt="Logo" class="tag-store-logo" />` : ''}
          <span class="tag-store-name">${escapeHtml(storeName)}</span>
        </div>
        <div class="tag-top-badges">
          <span class="tag-num-badge">${escapeHtml(item.code)}</span>
          <span class="tag-size-badge">TAM ${escapeHtml(item.size || '-')}</span>
        </div>
        ${showName ? `<div class="tag-item-name">${escapeHtml(item.name)}</div>` : ''}
        ${hasPromo ? `<div class="tag-price-old">De ${formatBRL(item.originalPrice)}</div>` : ''}
        <div class="tag-price-val">${formatBRL(item.price)}</div>
        <div class="tag-qr-box">
          ${buildQrSvg(qrVal)}
          <div class="tag-qr-digits">${escapeHtml(qrVal)}</div>
        </div>
      </div>
    `;
  }

  function expandItemsForTags(items, repeatByQty = true) {
    const out = [];
    for (const it of items) {
      const copies = repeatByQty ? Math.max(1, Math.min(50, Math.floor(Number(it.qty) || 1))) : 1;
      for (let c = 0; c < copies; c++) out.push(it);
    }
    return out;
  }

  function openTagsHubModal(defaultMode = 'day') {
    let mode = defaultMode;
    let dayDate = todayISO();
    let dayOnlyAvail = false;
    let batchCat = 'Todas';
    let batchStatus = 'Disponível';
    let batchQuery = '';
    let repeatQty = true;

    const getDayItems = () => state.items
      .filter((it) => (it.createdDate || '').slice(0, 10) === dayDate)
      .filter((it) => !dayOnlyAvail || it.status === 'Disponível')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const getBatchFiltered = () => {
      const q = batchQuery.trim().toLowerCase();
      return state.items
        .filter((it) => batchCat === 'Todas' || it.category === batchCat)
        .filter((it) => batchStatus === 'Todos' || it.status === batchStatus)
        .filter((it) => !q || (it.code || '').toLowerCase().includes(q) || (it.name || '').toLowerCase().includes(q) || (it.size || '').toLowerCase().includes(q))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    };

    const selectedDayIds = new Set(getDayItems().map((x) => x.id));
    const selectedBatchIds = new Set();

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
        <h3 style="margin:0;">🏷️ Etiquetas QR Code</h3>
        <button id="btnCloseTagsHub" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>

      <div class="subtabs" id="tagsHubTabs" style="margin-bottom:10px;">
        <button type="button" class="subtab ${mode === 'day' ? 'active' : ''}" data-tagmode="day">📅 Cadastradas no Dia</button>
        <button type="button" class="subtab ${mode === 'batch' ? 'active' : ''}" data-tagmode="batch">📦 Lote de Peças</button>
      </div>

      <div id="tagsPanelDay" class="${mode === 'day' ? '' : 'hidden'}">
        <div class="form-grid stack-xs" style="margin-bottom:8px;">
          <div class="form-group" style="margin-bottom:0;">
            <label for="tagsDayDate">Data de cadastro</label>
            <input id="tagsDayDate" type="date" value="${escapeHtml(dayDate)}" />
          </div>
          <div class="form-group" style="margin-bottom:0; display:flex; align-items:flex-end; gap:6px;">
            <button id="btnTagsDayToday" type="button" class="btn btn-secondary btn-sm" style="flex:1;">Hoje</button>
            <button id="btnTagsDayToggleAll" type="button" class="btn btn-secondary btn-sm" style="flex:1;">Marcar todas</button>
          </div>
        </div>
        <label class="checkbox-row" style="margin:4px 0 8px;">
          <input id="chkTagsDayAvail" type="checkbox" />
          <span>Mostrar apenas peças disponíveis</span>
        </label>
        <div id="tagsDayList" style="max-height:34vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;"></div>
      </div>

      <div id="tagsPanelBatch" class="${mode === 'batch' ? '' : 'hidden'}">
        <div class="form-group" style="margin-bottom:8px;">
          <input id="tagsBatchSearch" type="search" placeholder="Filtrar por número (#0001), nome ou tamanho..." />
        </div>
        <div class="form-grid" style="margin-bottom:8px;">
          <div class="form-group" style="margin-bottom:0;">
            <select id="tagsBatchCat">
              <option value="Todas">Todas categorias</option>
              ${CATEGORIES.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group" style="margin-bottom:0;">
            <select id="tagsBatchStatus">
              <option value="Disponível">Só Disponíveis</option>
              <option value="Todos">Todos os status</option>
            </select>
          </div>
        </div>
        <div style="display:flex; gap:6px; margin-bottom:8px;">
          <button id="btnTagsBatchSelAll" type="button" class="btn btn-secondary btn-xs" style="flex:1;">✓ Selecionar visíveis</button>
          <button id="btnTagsBatchClear" type="button" class="btn btn-secondary btn-xs" style="flex:1;">Limpar seleção</button>
        </div>
        <div id="tagsBatchList" style="max-height:32vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;"></div>
      </div>

      <label class="checkbox-row" style="margin:0 0 10px;">
        <input id="chkTagsRepeatQty" type="checkbox" checked />
        <span>Repetir etiqueta conforme quantidade da peça (ex: ×3 = 3 etiquetas)</span>
      </label>

      <div style="display:flex; gap:8px;">
        <button id="btnCancelTagsHub" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmTagsHub" type="button" class="btn btn-primary" style="flex:2;">🏷️ Gerar Etiquetas (0)</button>
      </div>
    `);

    const renderPickRows = (containerId, items, selSet) => {
      const box = document.getElementById(containerId);
      if (items.length === 0) {
        box.innerHTML = '<div class="list-sub" style="padding:10px;">Nenhuma peça encontrada neste filtro.</div>';
        return;
      }
      box.innerHTML = items.map((it) => {
        const thumb = it.photos && it.photos.length > 0 ? `<img src="${it.photos[0]}" />` : getCategoryEmoji(it.category);
        const qtyTag = (Number(it.qty) || 1) > 1 ? ` · ×${it.qty}` : '';
        return `
          <label class="pick-row">
            <input type="checkbox" value="${escapeHtml(it.id)}" ${selSet.has(it.id) ? 'checked' : ''} />
            <div class="pick-thumb">${thumb}</div>
            <div style="min-width:0; flex:1;">
              <div style="font-weight:700; font-size:0.85rem;">${escapeHtml(it.code)} · ${escapeHtml(it.name)}</div>
              <div class="list-sub">Tam: ${escapeHtml(it.size)} · ${escapeHtml(it.category)}${escapeHtml(qtyTag)}</div>
            </div>
            <strong style="color:var(--blue-dark);">${formatBRL(it.price)}</strong>
          </label>
        `;
      }).join('');
      box.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) selSet.add(cb.value); else selSet.delete(cb.value);
          updateConfirmBtn();
        };
      });
    };

    const getCurrentSelected = () => mode === 'day'
      ? getDayItems().filter((x) => selectedDayIds.has(x.id))
      : state.items.filter((x) => selectedBatchIds.has(x.id));

    const updateConfirmBtn = () => {
      const totalTags = expandItemsForTags(getCurrentSelected(), repeatQty).length;
      const btn = document.getElementById('btnConfirmTagsHub');
      if (btn) btn.textContent = `🏷️ Gerar Etiquetas QR (${totalTags})`;
    };

    const refreshDay = (autoAll = false) => {
      const list = getDayItems();
      if (autoAll) { selectedDayIds.clear(); list.forEach((x) => selectedDayIds.add(x.id)); }
      renderPickRows('tagsDayList', list, selectedDayIds);
      updateConfirmBtn();
    };

    const refreshBatch = () => {
      renderPickRows('tagsBatchList', getBatchFiltered(), selectedBatchIds);
      updateConfirmBtn();
    };

    refreshDay(false);
    refreshBatch();

    document.querySelectorAll('#tagsHubTabs [data-tagmode]').forEach((btn) => {
      btn.onclick = () => {
        mode = btn.dataset.tagmode;
        document.querySelectorAll('#tagsHubTabs [data-tagmode]').forEach((b) => b.classList.toggle('active', b.dataset.tagmode === mode));
        document.getElementById('tagsPanelDay').classList.toggle('hidden', mode !== 'day');
        document.getElementById('tagsPanelBatch').classList.toggle('hidden', mode !== 'batch');
        updateConfirmBtn();
      };
    });

    document.getElementById('tagsDayDate').onchange = (e) => { if (e.target.value) { dayDate = e.target.value; refreshDay(true); } };
    document.getElementById('btnTagsDayToday').onclick = () => { dayDate = todayISO(); document.getElementById('tagsDayDate').value = dayDate; refreshDay(true); };
    document.getElementById('btnTagsDayToggleAll').onclick = () => {
      const list = getDayItems();
      const allSel = list.length > 0 && list.every((x) => selectedDayIds.has(x.id));
      if (allSel) list.forEach((x) => selectedDayIds.delete(x.id)); else list.forEach((x) => selectedDayIds.add(x.id));
      refreshDay(false);
    };
    document.getElementById('chkTagsDayAvail').onchange = (e) => { dayOnlyAvail = e.target.checked; refreshDay(true); };
    document.getElementById('tagsBatchSearch').oninput = (e) => { batchQuery = e.target.value; refreshBatch(); };
    document.getElementById('tagsBatchCat').onchange = (e) => { batchCat = e.target.value; refreshBatch(); };
    document.getElementById('tagsBatchStatus').onchange = (e) => { batchStatus = e.target.value; refreshBatch(); };
    document.getElementById('btnTagsBatchSelAll').onclick = () => { getBatchFiltered().forEach((x) => selectedBatchIds.add(x.id)); refreshBatch(); };
    document.getElementById('btnTagsBatchClear').onclick = () => { selectedBatchIds.clear(); refreshBatch(); };
    document.getElementById('chkTagsRepeatQty').onchange = (e) => { repeatQty = e.target.checked; updateConfirmBtn(); };
    document.getElementById('btnCloseTagsHub').onclick = closeModal;
    document.getElementById('btnCancelTagsHub').onclick = closeModal;
    document.getElementById('btnConfirmTagsHub').onclick = () => {
      const expanded = expandItemsForTags(getCurrentSelected(), repeatQty);
      if (expanded.length === 0) return showToast('Selecione pelo menos uma peça.');
      openTagsPreviewModal(expanded, { title: mode === 'day' ? `Etiquetas QR de ${formatDateBR(dayDate)}` : 'Lote de Etiquetas QR' });
    };
  }

  function printTagsWindow(itemsList, opts) {
    const { layout = 'a4_tag', showHole = true, showName = true } = opts;
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const logo = state.settings.storeLogo || '';
    const isThermal = layout === 'thermal_58';
    const isSticker = layout === 'a4_sticker';

    const cardsHtml = itemsList.map((item) => {
      const qrVal = getItemQrPayload(item);
      const holeHtml = layout === 'a4_tag' && showHole ? '<div class="hole"></div>' : '';
      const hasPromo = Number(item.originalPrice) > Number(item.price) + 0.01;
      return `
        <div class="tag">
          ${holeHtml}
          <div class="head">
            ${logo ? `<img class="logo" src="${logo}" alt="Logo" />` : ''}
            <span class="store">${escapeHtml(storeName)}</span>
          </div>
          <div class="badges">
            <span class="num">${escapeHtml(item.code)}</span>
            <span class="size">TAM ${escapeHtml(item.size || '-')}</span>
          </div>
          ${showName ? `<div class="name">${escapeHtml(item.name)}</div>` : ''}
          ${hasPromo ? `<div class="old">De ${formatBRL(item.originalPrice)}</div>` : ''}
          <div class="price">${formatBRL(item.price)}</div>
          <div class="qrbox">
            ${buildQrSvg(qrVal)}
            <div class="digits">${escapeHtml(qrVal)}</div>
          </div>
        </div>
      `;
    }).join('');

    const pageCss = isThermal
      ? `
        @page { size: 58mm auto; margin: 2mm; }
        body { margin: 0; padding: 2mm 0; width: 54mm; font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; }
        .grid { display: flex; flex-direction: column; gap: 3mm; }
        .tag { width: 54mm; border: 0.4mm dashed #666; border-radius: 1.5mm; padding: 2.5mm; text-align: center; page-break-inside: avoid; break-inside: avoid; }
        .head { display: flex; align-items: center; justify-content: center; gap: 1.5mm; margin-bottom: 1.5mm; }
        .logo { max-height: 7mm; max-width: 12mm; object-fit: contain; }
        .store { font-size: 7.5pt; font-weight: 800; text-transform: uppercase; }
        .badges { display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.2mm; }
        .num { font-size: 8.5pt; font-weight: 800; border: 0.35mm solid #000; padding: 0.5mm 1.8mm; border-radius: 1mm; }
        .size { font-size: 8.5pt; font-weight: 800; background: #000; color: #fff; padding: 0.6mm 2mm; border-radius: 1mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        .name { font-size: 8pt; font-weight: 600; line-height: 1.15; margin-bottom: 0.8mm; max-height: 7mm; overflow: hidden; }
        .old { font-size: 7.5pt; color: #555; text-decoration: line-through; }
        .price { font-size: 14pt; font-weight: 900; margin: 0.8mm 0 1.4mm; }
        .qrbox { border-top: 0.3mm dotted #777; padding-top: 1.4mm; display: flex; flex-direction: column; align-items: center; }
        .qrbox svg { width: 22mm; height: 22mm; display: block; }
        .digits { font-family: "Courier New", monospace; font-size: 8pt; font-weight: 700; letter-spacing: 1.6px; margin-top: 0.6mm; }
      `
      : (isSticker
        ? `
          @page { size: A4 portrait; margin: 8mm; }
          body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; }
          .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; }
          .tag { border: 0.35mm dashed #888; border-radius: 1.5mm; padding: 2mm 2mm 1.6mm; text-align: center; page-break-inside: avoid; break-inside: avoid; }
          .head { display: flex; align-items: center; justify-content: center; gap: 1.2mm; margin-bottom: 1mm; }
          .logo { max-height: 5mm; max-width: 9mm; object-fit: contain; }
          .store { font-size: 6.2pt; font-weight: 800; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .badges { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.8mm; }
          .num { font-size: 7.2pt; font-weight: 800; border: 0.3mm solid #000; padding: 0.3mm 1.4mm; border-radius: 1mm; }
          .size { font-size: 7.2pt; font-weight: 800; background: #000; color: #fff; padding: 0.4mm 1.6mm; border-radius: 1mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .name { font-size: 6.6pt; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 0.5mm; }
          .old { font-size: 6.5pt; color: #555; text-decoration: line-through; }
          .price { font-size: 11.5pt; font-weight: 900; margin: 0.5mm 0 1mm; }
          .qrbox { border-top: 0.25mm dotted #999; padding-top: 1mm; display: flex; flex-direction: column; align-items: center; }
          .qrbox svg { width: 17mm; height: 17mm; display: block; }
          .digits { font-family: "Courier New", monospace; font-size: 6.8pt; font-weight: 700; letter-spacing: 1.2px; }
        `
        : `
          @page { size: A4 portrait; margin: 10mm; }
          body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; }
          .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4.5mm; }
          .tag { border: 0.4mm dashed #777; border-radius: 2.5mm; padding: 3.5mm 3.5mm 3mm; text-align: center; min-height: 78mm; display: flex; flex-direction: column; justify-content: space-between; page-break-inside: avoid; break-inside: avoid; }
          .hole { width: 4mm; height: 4mm; border-radius: 50%; border: 0.4mm solid #777; margin: 0 auto 1.5mm; }
          .head { display: flex; align-items: center; justify-content: center; gap: 2mm; margin-bottom: 1.5mm; }
          .logo { max-height: 8.5mm; max-width: 14mm; object-fit: contain; }
          .store { font-size: 8.5pt; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; }
          .badges { display: flex; justify-content: space-between; align-items: center; margin: 1.2mm 0; }
          .num { font-size: 9.5pt; font-weight: 800; border: 0.35mm solid #000; padding: 0.8mm 2.2mm; border-radius: 1.5mm; }
          .size { font-size: 9.5pt; font-weight: 800; background: #000; color: #fff; padding: 0.9mm 2.6mm; border-radius: 1.5mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .name { font-size: 8.8pt; font-weight: 600; line-height: 1.2; margin: 1mm 0; max-height: 9mm; overflow: hidden; }
          .old { font-size: 8pt; color: #666; text-decoration: line-through; }
          .price { font-size: 16.5pt; font-weight: 900; margin: 1.2mm 0; }
          .qrbox { border-top: 0.3mm dotted #888; padding-top: 2mm; display: flex; flex-direction: column; align-items: center; }
          .qrbox svg { width: 24mm; height: 24mm; display: block; }
          .digits { font-family: "Courier New", monospace; font-size: 8.5pt; font-weight: 700; letter-spacing: 1.8px; margin-top: 0.8mm; }
        `);

    const win = window.open('', '_blank', isThermal ? 'width=340,height=640' : 'width=900,height=720');
    if (!win) { showToast('Permita pop-ups para imprimir ou use Enviar / Baixar PNG.'); return; }
    win.document.write(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>Etiquetas QR - ${escapeHtml(storeName)}</title><style>* { box-sizing: border-box; } ${pageCss}</style></head><body><div class="grid">${cardsHtml}</div><script>window.onload=function(){setTimeout(function(){window.print();},220);};</script></body></html>`);
    win.document.close();
  }

  async function renderTagsToPngDataUrl(itemsList, opts) {
    const { layout = 'a4_tag', showHole = true, showName = true } = opts;
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim().toUpperCase();
    const logoDataUrl = state.settings.storeLogo || '';
    let logoImg = null;
    if (logoDataUrl) {
      logoImg = await new Promise((resolve) => {
        const im = new Image(); im.onload = () => resolve(im); im.onerror = () => resolve(null); im.src = logoDataUrl;
      });
    }

    const isThermal = layout === 'thermal_58';
    const isSticker = layout === 'a4_sticker';
    const list = itemsList.slice(0, isThermal ? 20 : 24);
    const cols = isThermal || list.length === 1 ? 1 : (isSticker ? 4 : 3);
    const rows = Math.ceil(list.length / cols);

    const cardW = isThermal ? 400 : (isSticker ? 260 : 330);
    const cardH = isThermal ? 410 : (isSticker ? 300 : 480);
    const gap = 18;
    const pad = 20;

    const canvas = document.createElement('canvas');
    canvas.width = pad * 2 + cols * cardW + (cols - 1) * gap;
    canvas.height = pad * 2 + rows * cardH + (rows - 1) * gap;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    list.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = pad + col * (cardW + gap);
      const y = pad + row * (cardH + gap);

      ctx.save();
      ctx.strokeStyle = '#777777'; ctx.lineWidth = 2; ctx.setLineDash([7, 5]);
      ctx.strokeRect(x, y, cardW, cardH);
      ctx.restore();

      let curY = y + 14;
      if (layout === 'a4_tag' && showHole) {
        ctx.beginPath(); ctx.arc(x + cardW / 2, curY + 8, 8, 0, Math.PI * 2);
        ctx.strokeStyle = '#777777'; ctx.lineWidth = 2; ctx.stroke();
        curY += 24;
      }

      const headH = isSticker ? 24 : 34;
      ctx.fillStyle = '#222222';
      ctx.font = `800 ${isSticker ? 14 : 17}px Arial, Helvetica, sans-serif`;
      ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
      if (logoImg) {
        const maxLW = isSticker ? 34 : 48;
        const r = Math.min(maxLW / logoImg.width, headH / logoImg.height, 1);
        const lw = Math.round(logoImg.width * r), lh = Math.round(logoImg.height * r);
        const textW = Math.min(cardW - lw - 34, ctx.measureText(storeName).width);
        const startHX = x + (cardW - (lw + 8 + textW)) / 2;
        ctx.drawImage(logoImg, startHX, curY + (headH - lh) / 2, lw, lh);
        ctx.textAlign = 'left';
        ctx.fillText(storeName, startHX + lw + 8, curY + headH / 2, cardW - lw - 34);
      } else {
        ctx.fillText(storeName, x + cardW / 2, curY + headH / 2, cardW - 24);
      }
      curY += headH + (isSticker ? 8 : 12);

      const badgeH = isSticker ? 26 : 32;
      ctx.font = `800 ${isSticker ? 14 : 17}px Arial, Helvetica, sans-serif`;
      const numText = String(item.code || '#0001');
      const sizeText = `TAM ${item.size || '-'}`;
      const numW = Math.max(66, ctx.measureText(numText).width + 18);
      const sizeW = Math.max(76, ctx.measureText(sizeText).width + 20);

      ctx.fillStyle = '#FCEAF2'; ctx.fillRect(x + 14, curY, numW, badgeH);
      ctx.strokeStyle = '#333333'; ctx.lineWidth = 1.6; ctx.strokeRect(x + 14, curY, numW, badgeH);
      ctx.fillStyle = '#111111'; ctx.textAlign = 'center';
      ctx.fillText(numText, x + 14 + numW / 2, curY + badgeH / 2);

      ctx.fillStyle = '#141414'; ctx.fillRect(x + cardW - 14 - sizeW, curY, sizeW, badgeH);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(sizeText, x + cardW - 14 - sizeW / 2, curY + badgeH / 2);
      curY += badgeH + (isSticker ? 10 : 14);

      if (showName) {
        ctx.fillStyle = '#2A2A2A';
        ctx.font = `600 ${isSticker ? 13 : 17}px Arial, Helvetica, sans-serif`;
        ctx.textAlign = 'center';
        const nm = String(item.name || '');
        ctx.fillText(nm.length > 26 ? nm.slice(0, 25) + '…' : nm, x + cardW / 2, curY + 8, cardW - 24);
        curY += isSticker ? 20 : 28;
      }

      if (Number(item.originalPrice) > Number(item.price) + 0.01) {
        ctx.fillStyle = '#777777';
        ctx.font = `600 ${isSticker ? 12 : 15}px Arial, Helvetica, sans-serif`;
        ctx.fillText(`De ${formatBRL(item.originalPrice)}`, x + cardW / 2, curY + 6);
        curY += isSticker ? 16 : 20;
      }

      ctx.fillStyle = '#000000';
      ctx.font = `900 ${isSticker ? 24 : 36}px Arial, Helvetica, sans-serif`;
      ctx.fillText(formatBRL(item.price), x + cardW / 2, curY + (isSticker ? 12 : 18), cardW - 20);

      const qrDigitsH = isSticker ? 18 : 22;
      const qrSize = isSticker ? 112 : 172;
      const qrY = y + cardH - 12 - qrDigitsH - qrSize;

      ctx.strokeStyle = '#CCCCCC'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x + 14, qrY - 8); ctx.lineTo(x + cardW - 14, qrY - 8); ctx.stroke();

      const qrVal = getItemQrPayload(item);
      drawQrOnCanvas(ctx, qrVal, Math.round(x + (cardW - qrSize) / 2), qrY, qrSize);

      ctx.fillStyle = '#111111';
      ctx.font = `700 ${isSticker ? 13 : 16}px "Courier New", Courier, monospace`;
      ctx.fillText(qrVal, x + cardW / 2, qrY + qrSize + qrDigitsH / 2 + 2);
    });

    const out = canvas.toDataURL('image/png');
    canvas.width = 0; canvas.height = 0;
    return out;
  }

  function openTagsPreviewModal(itemsList, meta = {}) {
    const list = Array.isArray(itemsList) ? itemsList : [itemsList];
    if (list.length === 0) return;

    let layout = 'a4_tag';
    let showHole = true;
    let showName = true;
    const title = meta.title || (list.length === 1 ? `Etiqueta QR ${list[0].code}` : `Etiquetas QR (${list.length})`);

    const renderPreviewModal = () => {
      const previewItems = list.slice(0, 6);
      const hiddenCount = Math.max(0, list.length - previewItems.length);

      openModal(`
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
          <div>
            <strong>🏷️ ${escapeHtml(title)}</strong>
            <div class="list-sub">${list.length} ${list.length === 1 ? 'etiqueta pronta' : 'etiquetas prontas'} · QR Code de leitura rápida</div>
          </div>
          <button id="btnCloseTagPrev" type="button" class="btn btn-secondary btn-xs">✕</button>
        </div>

        <div class="subtabs" id="tagLayoutTabs" style="margin-bottom:10px;">
          <button type="button" class="subtab ${layout === 'a4_tag' ? 'active' : ''}" data-tlayout="a4_tag">📄 A4 Tag (3 col.)</button>
          <button type="button" class="subtab ${layout === 'a4_sticker' ? 'active' : ''}" data-tlayout="a4_sticker">🏷️ A4 Adesiva (4 col.)</button>
          <button type="button" class="subtab ${layout === 'thermal_58' ? 'active' : ''}" data-tlayout="thermal_58">🧾 Bobina 58mm</button>
        </div>

        <div style="display:flex; gap:12px; flex-wrap:wrap; margin-bottom:10px;">
          ${layout === 'a4_tag' ? `
            <label class="checkbox-row" style="margin:0;">
              <input id="chkTagShowHole" type="checkbox" ${showHole ? 'checked' : ''} />
              <span>Furo de tag (○)</span>
            </label>
          ` : ''}
          <label class="checkbox-row" style="margin:0;">
            <input id="chkTagShowName" type="checkbox" ${showName ? 'checked' : ''} />
            <span>Mostrar nome da peça</span>
          </label>
        </div>

        <div class="tag-preview-stage">
          ${previewItems.map((it) => buildTagPreviewCardHtml(it, { layout, showHole, showName })).join('')}
          ${hiddenCount > 0 ? `<div class="list-sub" style="width:100%; text-align:center; padding-top:4px;">+ ${hiddenCount} etiqueta(s) adicionais serão incluídas na impressão/PDF.</div>` : ''}
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
          <button id="btnPrintTagsNow" type="button" class="btn btn-blue btn-sm">🖨️ Imprimir / PDF</button>
          <button id="btnShareTagsPng" type="button" class="btn btn-primary btn-sm">🖼️ Enviar / Baixar PNG</button>
        </div>
      `);

      document.getElementById('btnCloseTagPrev').onclick = closeModal;
      document.querySelectorAll('#tagLayoutTabs [data-tlayout]').forEach((btn) => {
        btn.onclick = () => { layout = btn.dataset.tlayout; renderPreviewModal(); };
      });
      const holeCb = document.getElementById('chkTagShowHole');
      if (holeCb) holeCb.onchange = (e) => { showHole = e.target.checked; renderPreviewModal(); };
      document.getElementById('chkTagShowName').onchange = (e) => { showName = e.target.checked; renderPreviewModal(); };
      document.getElementById('btnPrintTagsNow').onclick = () => printTagsWindow(list, { layout, showHole, showName });
      document.getElementById('btnShareTagsPng').onclick = async () => {
        const limit = layout === 'thermal_58' ? 20 : 24;
        if (list.length > limit) showToast(`PNG gera até ${limit} etiquetas por imagem. Para todas (${list.length}), use Imprimir / PDF.`);
        else showToast('Gerando imagem das etiquetas QR...');
        try {
          const pngUrl = await renderTagsToPngDataUrl(list, { layout, showHole, showName });
          const fname = list.length === 1 ? `etiqueta-qr-${list[0].code.replace('#', '')}.png` : `etiquetas-qr-${todayISO()}.png`;
          const file = dataUrlToFile(pngUrl, fname);
          if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ title: fname, files: [file] });
            return;
          }
          const a = document.createElement('a'); a.href = pngUrl; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove();
          showToast('Imagem das etiquetas QR baixada!');
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          showToast('Erro ao gerar imagem.');
        }
      };
    };
    renderPreviewModal();
  }


  // =========================================================================
  // 6. RECIBO DE VENDA 58MM (LAYOUT ESTRUTURADO — VALORES À DIREITA)
  // =========================================================================
  function wrapThermalLine(text, width = 28) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    if (words.length === 0) return [''];
    const lines = [];
    let cur = '';
    for (const w of words) {
      if (!cur) cur = w.length > width ? w.slice(0, width) : w;
      else if ((cur.length + 1 + w.length) <= width) cur += ' ' + w;
      else { lines.push(cur); cur = w.length > width ? w.slice(0, width) : w; }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function centerThermal(text, width = 28) {
    const s = String(text || '').trim();
    if (s.length >= width) return s.slice(0, width);
    return ' '.repeat(Math.floor((width - s.length) / 2)) + s;
  }

  function lrThermal(left, right, width = 28) {
    const l = String(left || ''), r = String(right || '');
    const sp = width - l.length - r.length;
    if (sp >= 1) return l + ' '.repeat(sp) + r;
    return l.slice(0, Math.max(4, width - r.length - 1)) + ' ' + r;
  }

  function getThermal58PrintCss() {
    return `
      @page { size: 58mm auto; margin: 1.5mm 2mm; }
      * { box-sizing: border-box; }
      body {
        margin: 0 auto; padding: 1.5mm 0.5mm; width: 100%; max-width: 48mm;
        font-family: Arial, Helvetica, sans-serif; font-size: 9pt; line-height: 1.3;
        color: #000; background: #fff; font-variant-numeric: tabular-nums;
      }
      .r58-head { text-align: center; padding-bottom: 2mm; border-bottom: 0.45mm solid #000; }
      .r58-logo { display: block; max-width: 30mm; max-height: 16mm; object-fit: contain; margin: 0 auto 1.5mm; }
      .r58-store { font-size: 11pt; font-weight: 900; text-transform: uppercase; letter-spacing: 0.3px; line-height: 1.15; }
      .r58-contact { font-size: 7.5pt; margin-top: 0.8mm; word-break: break-word; }
      .r58-title {
        text-align: center; font-size: 8.5pt; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
        padding: 1.2mm 1mm; margin: 2mm 0; border-top: 0.35mm dashed #000; border-bottom: 0.35mm dashed #000;
      }
      .r58-meta { font-size: 8pt; margin-bottom: 2mm; }
      .r58-meta-row { display: flex; justify-content: space-between; align-items: baseline; gap: 2mm; margin-bottom: 0.6mm; }
      .r58-meta-lbl { flex-shrink: 0; }
      .r58-meta-val { font-weight: 700; text-align: right; word-break: break-word; }
      .r58-sec-head {
        display: flex; justify-content: space-between; font-size: 7.8pt; font-weight: 800;
        text-transform: uppercase; padding: 1mm 0; border-top: 0.4mm solid #000; border-bottom: 0.35mm dashed #000;
        margin-bottom: 1mm;
      }
      .r58-item {
        display: flex; justify-content: space-between; align-items: flex-start; gap: 2mm;
        padding: 1.2mm 0; border-bottom: 0.25mm dotted #555;
      }
      .r58-item:last-child { border-bottom: none; }
      .r58-item-l { flex: 1; min-width: 0; }
      .r58-item-name { font-weight: 700; font-size: 8.5pt; line-height: 1.2; word-break: break-word; }
      .r58-item-sub { font-size: 7.5pt; margin-top: 0.4mm; }
      .r58-item-r { flex-shrink: 0; font-weight: 800; font-size: 8.5pt; text-align: right; white-space: nowrap; }
      .r58-hr { border: none; border-top: 0.35mm dashed #000; margin: 2mm 0; }
      .r58-hr-solid { border: none; border-top: 0.45mm solid #000; margin: 2mm 0; }
      .r58-row { display: flex; justify-content: space-between; align-items: baseline; gap: 2mm; padding: 0.5mm 0; font-size: 8.5pt; }
      .r58-row-r { font-weight: 700; text-align: right; white-space: nowrap; flex-shrink: 0; }
      .r58-total-row {
        display: flex; justify-content: space-between; align-items: baseline; gap: 2mm;
        padding: 1.5mm 0 1mm; font-size: 10.5pt; font-weight: 900; border-top: 0.45mm solid #000; margin-top: 1mm;
      }
      .r58-due-box {
        display: flex; justify-content: space-between; align-items: baseline; gap: 2mm;
        padding: 1.5mm 2mm; margin: 1.5mm 0 1mm; border: 0.45mm solid #000; border-radius: 1mm;
        font-size: 10pt; font-weight: 900;
      }
      .r58-badge {
        text-align: center; font-size: 8pt; font-weight: 800; letter-spacing: 0.4px;
        padding: 1.2mm 1.5mm; margin: 1.8mm 0; text-transform: uppercase;
      }
      .r58-badge.paid { border: 0.45mm solid #000; }
      .r58-badge.pending { border: 0.35mm dashed #000; }
      .r58-pix-box { border: 0.35mm dashed #000; border-radius: 1mm; padding: 1.5mm; margin-top: 1.5mm; text-align: center; }
      .r58-pix-lbl { font-size: 7.2pt; font-weight: 800; text-transform: uppercase; }
      .r58-pix-val { font-family: "Courier New", monospace; font-size: 8.2pt; font-weight: 700; word-break: break-all; margin-top: 0.6mm; }
      .r58-footer { text-align: center; font-size: 8pt; margin-top: 2.2mm; padding-top: 1.6mm; border-top: 0.35mm dashed #000; }
    `;
  }

  function printStructured58Window(title, bodyHtml) {
    const win = window.open('', '_blank', 'width=340,height=660');
    if (!win) { showToast('Permita pop-ups para imprimir ou use Enviar Imagem.'); return; }
    win.document.write(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title><style>${getThermal58PrintCss()}</style></head><body>${bodyHtml}<script>window.onload=function(){setTimeout(function(){window.print();},180);};</script></body></html>`);
    win.document.close();
  }

  // Constrói modelo estruturado do Recibo de Venda / Resumo do Pedido (usado em HTML, Impressão e PNG)
  function buildOrderReceiptModel(order, emittedAtTs = Date.now()) {
    const t = getOrderTotals(order);
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const storeContact = (state.settings.storeContact || '').trim();
    const logo = state.settings.storeLogo || '';
    const pixKey = (state.settings.pixKey || '').trim();
    const footer = (state.settings.captionFooter || 'Obrigada pela preferência!').trim();
    const linkedCli = order.clientId ? state.clients.find((c) => c.id === order.clientId) : null;
    const activeItems = (order.items || []).filter((it) => !it.returned);
    const returnedItems = (order.items || []).filter((it) => it.returned);

    const metaRows = [
      { label: 'Pedido', value: order.code },
      { label: 'Emissão', value: formatFullDateTimeBR(emittedAtTs) },
      { label: 'Cliente', value: order.clientName || 'Cliente' }
    ];
    if (order.clientPhone) metaRows.push({ label: 'WhatsApp', value: order.clientPhone });

    const summaryRows = [
      { label: 'Qtd. peças', value: String(t.count) }
    ];
    if (t.discount > 0.01) {
      summaryRows.push({ label: 'Subtotal', value: formatBRL(t.subtotal) });
      summaryRows.push({ label: 'Desconto', value: `-${formatBRL(t.discount)}` });
    }

    const postTotalRows = [];
    if (t.creditUsed > 0.01) {
      postTotalRows.push({ label: 'Crédito abatido', value: `-${formatBRL(t.creditUsed)}`, bold: true });
      const diff = Math.max(0, Number((t.total - t.creditUsed).toFixed(2)));
      if (diff > 0.01) postTotalRows.push({ label: 'Diferença', value: formatBRL(diff) });
    }

    const paymentRows = [];
    if (Array.isArray(order.payments) && order.payments.length > 0) {
      order.payments.forEach((p) => paymentRows.push({ label: p.method, value: formatBRL(p.amount) }));
    } else if (t.isPaid && t.creditUsed < t.total - 0.01) {
      paymentRows.push({ label: order.paymentMethod || 'Pix', value: formatBRL(t.paidAmount) });
    }

    let alreadyPaidRow = null;
    if (!t.isPaid && t.paidAmount > 0.01) {
      if (t.creditUsed <= 0.01) alreadyPaidRow = { label: 'Já pago', value: formatBRL(t.paidAmount) };
      else if (t.paidAmount > t.creditUsed + 0.01) alreadyPaidRow = { label: 'Pago + crédito', value: formatBRL(t.paidAmount) };
    }

    return {
      storeName,
      storeContact,
      logo,
      title: order.status === 'Finalizado' ? 'RECIBO DE VENDA' : 'RESUMO DO PEDIDO',
      metaRows,
      itemsHeader: { left: 'ITEM', right: 'VALOR' },
      items: activeItems.map((it) => ({
        title: `${it.code} ${it.name}`,
        sub: `Tam: ${it.size || '-'}`,
        value: formatBRL(it.price)
      })),
      returnedItems: returnedItems.map((it) => `${it.code} ${it.name}`),
      summaryRows,
      totalRow: { label: 'TOTAL', value: formatBRL(t.total) },
      postTotalRows,
      paymentRows,
      isPaid: t.isPaid,
      alreadyPaidRow,
      dueBox: !t.isPaid ? { label: 'RESTA PAGAR', value: formatBRL(t.balanceDue) } : null,
      statusBadge: t.isPaid ? { text: '✓ QUITADO / PAGO', kind: 'paid' } : { text: 'PAGAMENTO PENDENTE', kind: 'pending' },
      pixKey: !t.isPaid ? pixKey : '',
      remainingCreditRow: linkedCli && (Number(linkedCli.credit) || 0) > 0.01
        ? { label: 'Crédito restante na loja', value: formatBRL(linkedCli.credit) }
        : null,
      footer
    };
  }

  function renderStructuredReceiptHtml(model) {
    const itemsHtml = model.items.length === 0
      ? '<div class="r58-item-sub" style="padding:4px 0;">Nenhum item listado.</div>'
      : model.items.map((it) => `
          <div class="r58-item">
            <div class="r58-item-l">
              <div class="r58-item-name">${escapeHtml(it.title)}</div>
              ${it.sub ? `<div class="r58-item-sub">${escapeHtml(it.sub)}</div>` : ''}
            </div>
            <div class="r58-item-r">${escapeHtml(it.value)}</div>
          </div>
        `).join('');

    const retHtml = model.returnedItems && model.returnedItems.length > 0
      ? `<hr class="r58-hr" /><div class="r58-item-sub" style="font-weight:800;margin-bottom:2px;">ITENS DEVOLVIDOS / TROCA:</div>` +
        model.returnedItems.map((txt) => `<div class="r58-item-sub">• ${escapeHtml(txt)}</div>`).join('')
      : '';

    const payHtml = model.paymentRows && model.paymentRows.length > 0
      ? `<hr class="r58-hr" /><div class="r58-item-sub" style="font-weight:800;margin-bottom:2px;">PAGAMENTOS RECEBIDOS:</div>` +
        model.paymentRows.map((p) => `<div class="r58-row"><span>${escapeHtml(p.label)}</span><span class="r58-row-r">${escapeHtml(p.value)}</span></div>`).join('')
      : '';

    return `
      <div class="r58-head">
        ${model.logo ? `<img src="${model.logo}" alt="Logo" class="r58-logo" />` : ''}
        <div class="r58-store">${escapeHtml(model.storeName)}</div>
        ${model.storeContact ? `<div class="r58-contact">${escapeHtml(model.storeContact)}</div>` : ''}
      </div>

      <div class="r58-title">${escapeHtml(model.title)}</div>

      <div class="r58-meta">
        ${model.metaRows.map((r) => `
          <div class="r58-meta-row">
            <span class="r58-meta-lbl">${escapeHtml(r.label)}:</span>
            <span class="r58-meta-val">${escapeHtml(r.value)}</span>
          </div>
        `).join('')}
      </div>

      ${model.itemsHeader ? `
        <div class="r58-sec-head">
          <span>${escapeHtml(model.itemsHeader.left)}</span>
          <span>${escapeHtml(model.itemsHeader.right)}</span>
        </div>
        <div>${itemsHtml}</div>
      ` : ''}

      ${retHtml}

      ${model.summaryRows && model.summaryRows.length > 0 ? `
        <hr class="r58-hr" />
        ${model.summaryRows.map((r) => `<div class="r58-row"><span>${escapeHtml(r.label)}</span><span class="r58-row-r">${escapeHtml(r.value)}</span></div>`).join('')}
      ` : ''}

      ${model.totalRow ? `
        <div class="r58-total-row">
          <span>${escapeHtml(model.totalRow.label)}</span>
          <span class="r58-row-r">${escapeHtml(model.totalRow.value)}</span>
        </div>
      ` : ''}

      ${model.postTotalRows && model.postTotalRows.length > 0
        ? model.postTotalRows.map((r) => `<div class="r58-row" ${r.bold ? 'style="font-weight:800;"' : ''}><span>${escapeHtml(r.label)}</span><span class="r58-row-r">${escapeHtml(r.value)}</span></div>`).join('')
        : ''}

      ${payHtml}

      ${model.alreadyPaidRow ? `<hr class="r58-hr" /><div class="r58-row"><span>${escapeHtml(model.alreadyPaidRow.label)}</span><span class="r58-row-r">${escapeHtml(model.alreadyPaidRow.value)}</span></div>` : ''}

      ${model.dueBox ? `
        <div class="r58-due-box">
          <span>${escapeHtml(model.dueBox.label)}</span>
          <span class="r58-row-r">${escapeHtml(model.dueBox.value)}</span>
        </div>
      ` : ''}

      ${model.statusBadge ? `<div class="r58-badge ${model.statusBadge.kind}">${escapeHtml(model.statusBadge.text)}</div>` : ''}

      ${model.pixKey ? `
        <div class="r58-pix-box">
          <div class="r58-pix-lbl">Chave Pix para Pagamento</div>
          <div class="r58-pix-val">${escapeHtml(model.pixKey)}</div>
        </div>
      ` : ''}

      ${model.remainingCreditRow ? `
        <hr class="r58-hr" />
        <div class="r58-row" style="font-size:11.5px;">
          <span>${escapeHtml(model.remainingCreditRow.label)}</span>
          <span class="r58-row-r">${escapeHtml(model.remainingCreditRow.value)}</span>
        </div>
      ` : ''}

      <div class="r58-footer">${escapeHtml(model.footer)}</div>
    `;
  }

  // Renderiza o mesmo layout estruturado em PNG nítido (valores sempre alinhados à direita!)
  async function renderStructuredReceiptToPng(model) {
    let logoImg = null;
    if (model.logo) {
      logoImg = await new Promise((resolve) => {
        const im = new Image(); im.onload = () => resolve(im); im.onerror = () => resolve(null); im.src = model.logo;
      });
    }

    const W = 460;
    const padX = 24;
    const contentW = W - padX * 2;
    const rightX = W - padX;
    const measureCanvas = document.createElement('canvas');
    const mctx = measureCanvas.getContext('2d');

    const wrapCanvasText = (text, maxW, font) => {
      mctx.font = font;
      const words = String(text || '').split(/\s+/).filter(Boolean);
      if (words.length === 0) return [''];
      const out = [];
      let line = '';
      for (const w of words) {
        const test = line ? `${line} ${w}` : w;
        if (mctx.measureText(test).width <= maxW || !line) {
          line = test;
        } else {
          out.push(line);
          line = w;
        }
      }
      if (line) out.push(line);
      return out;
    };

    const ops = [];
    let y = 26;

    // Logo
    if (logoImg) {
      const r = Math.min(180 / logoImg.width, 96 / logoImg.height, 1);
      const lw = Math.round(logoImg.width * r), lh = Math.round(logoImg.height * r);
      ops.push({ type: 'img', img: logoImg, x: Math.round((W - lw) / 2), y, w: lw, h: lh });
      y += lh + 10;
    }

    // Store name & contact
    const storeFont = '900 22px Arial, Helvetica, sans-serif';
    wrapCanvasText(model.storeName.toUpperCase(), contentW, storeFont).forEach((ln) => {
      ops.push({ type: 'center', text: ln, y, font: storeFont, color: '#111' });
      y += 26;
    });
    if (model.storeContact) {
      const cFont = '600 15px Arial, Helvetica, sans-serif';
      wrapCanvasText(model.storeContact, contentW, cFont).forEach((ln) => {
        ops.push({ type: 'center', text: ln, y, font: cFont, color: '#444' });
        y += 19;
      });
    }
    y += 6;
    ops.push({ type: 'hr', y, solid: true });
    y += 12;

    // Title banner
    ops.push({ type: 'box', x: padX, y: y - 4, w: contentW, h: 32, fill: '#F5F1E8', dashed: true });
    ops.push({ type: 'center', text: model.title, y: y + 4, font: '800 17px Arial, Helvetica, sans-serif', color: '#111' });
    y += 40;

    // Meta rows
    const metaFont = '600 16px Arial, Helvetica, sans-serif';
    const metaBold = '700 16px Arial, Helvetica, sans-serif';
    model.metaRows.forEach((r) => {
      ops.push({ type: 'lr', left: `${r.label}:`, right: r.value, y, lFont: metaFont, rFont: metaBold, lColor: '#444', rColor: '#111' });
      y += 22;
    });
    y += 6;

    // Items table
    if (model.itemsHeader) {
      ops.push({ type: 'hr', y, solid: true });
      y += 10;
      ops.push({ type: 'lr', left: model.itemsHeader.left, right: model.itemsHeader.right, y, lFont: '800 15px Arial, Helvetica, sans-serif', rFont: '800 15px Arial, Helvetica, sans-serif', lColor: '#111', rColor: '#111' });
      y += 22;
      ops.push({ type: 'hr', y, solid: false });
      y += 10;

      if (model.items.length === 0) {
        ops.push({ type: 'left', text: 'Nenhum item listado.', y, font: '600 15px Arial, Helvetica, sans-serif', color: '#555' });
        y += 22;
      } else {
        const nameFont = '700 17px Arial, Helvetica, sans-serif';
        const priceFont = '800 17px Arial, Helvetica, sans-serif';
        const subFont = '600 14px Arial, Helvetica, sans-serif';
        model.items.forEach((it, idx) => {
          mctx.font = priceFont;
          const pw = mctx.measureText(it.value).width;
          const maxLeftW = Math.max(120, contentW - pw - 16);
          const nameLines = wrapCanvasText(it.title, maxLeftW, nameFont);
          // Draw first line + right-aligned price on same baseline!
          ops.push({ type: 'lr', left: nameLines[0], right: it.value, y, lFont: nameFont, rFont: priceFont, lColor: '#111', rColor: '#111' });
          y += 21;
          for (let k = 1; k < nameLines.length; k++) {
            ops.push({ type: 'left', text: nameLines[k], y, font: nameFont, color: '#111' });
            y += 20;
          }
          if (it.sub) {
            ops.push({ type: 'left', text: it.sub, y, font: subFont, color: '#555' });
            y += 18;
          }
          y += 4;
          if (idx < model.items.length - 1) {
            ops.push({ type: 'hr', y, solid: false, light: true });
            y += 8;
          }
        });
      }
    }

    if (model.returnedItems && model.returnedItems.length > 0) {
      y += 4; ops.push({ type: 'hr', y, solid: false }); y += 10;
      ops.push({ type: 'left', text: 'ITENS DEVOLVIDOS / TROCA:', y, font: '800 14px Arial, Helvetica, sans-serif', color: '#333' });
      y += 20;
      model.returnedItems.forEach((rt) => {
        wrapCanvasText(`• ${rt}`, contentW, '600 14px Arial, Helvetica, sans-serif').forEach((ln) => {
          ops.push({ type: 'left', text: ln, y, font: '600 14px Arial, Helvetica, sans-serif', color: '#555' });
          y += 18;
        });
      });
    }

    // Summary rows
    if (model.summaryRows && model.summaryRows.length > 0) {
      y += 4; ops.push({ type: 'hr', y, solid: false }); y += 10;
      model.summaryRows.forEach((r) => {
        ops.push({ type: 'lr', left: r.label, right: r.value, y, lFont: '600 16px Arial, Helvetica, sans-serif', rFont: '700 16px Arial, Helvetica, sans-serif', lColor: '#222', rColor: '#111' });
        y += 22;
      });
    }

    // Total Row
    if (model.totalRow) {
      y += 4; ops.push({ type: 'hr', y, solid: true }); y += 12;
      ops.push({ type: 'lr', left: model.totalRow.label, right: model.totalRow.value, y, lFont: '900 22px Arial, Helvetica, sans-serif', rFont: '900 22px Arial, Helvetica, sans-serif', lColor: '#000', rColor: '#000' });
      y += 28;
    }

    if (model.postTotalRows && model.postTotalRows.length > 0) {
      model.postTotalRows.forEach((r) => {
        const f = r.bold ? '800 16px Arial, Helvetica, sans-serif' : '600 16px Arial, Helvetica, sans-serif';
        ops.push({ type: 'lr', left: r.label, right: r.value, y, lFont: f, rFont: '800 16px Arial, Helvetica, sans-serif', lColor: '#111', rColor: '#111' });
        y += 22;
      });
    }

    if (model.paymentRows && model.paymentRows.length > 0) {
      y += 4; ops.push({ type: 'hr', y, solid: false }); y += 10;
      ops.push({ type: 'left', text: 'PAGAMENTOS RECEBIDOS:', y, font: '800 14px Arial, Helvetica, sans-serif', color: '#333' });
      y += 20;
      model.paymentRows.forEach((p) => {
        ops.push({ type: 'lr', left: p.label, right: p.value, y, lFont: '600 16px Arial, Helvetica, sans-serif', rFont: '700 16px Arial, Helvetica, sans-serif', lColor: '#222', rColor: '#111' });
        y += 22;
      });
    }

    if (model.alreadyPaidRow) {
      y += 4; ops.push({ type: 'hr', y, solid: false }); y += 10;
      ops.push({ type: 'lr', left: model.alreadyPaidRow.label, right: model.alreadyPaidRow.value, y, lFont: '600 16px Arial, Helvetica, sans-serif', rFont: '700 16px Arial, Helvetica, sans-serif', lColor: '#222', rColor: '#111' });
      y += 22;
    }

    if (model.dueBox) {
      y += 6;
      ops.push({ type: 'box', x: padX, y: y - 6, w: contentW, h: 38, fill: '#F5F1E8', dashed: false });
      ops.push({ type: 'lr', left: model.dueBox.label, right: model.dueBox.value, y: y + 4, padExtra: 10, lFont: '900 19px Arial, Helvetica, sans-serif', rFont: '900 19px Arial, Helvetica, sans-serif', lColor: '#000', rColor: '#000' });
      y += 44;
    }

    if (model.statusBadge) {
      y += 4;
      ops.push({ type: 'box', x: padX, y: y - 4, w: contentW, h: 32, fill: model.statusBadge.kind === 'paid' ? '#EBEBEB' : '#FFFDF8', dashed: model.statusBadge.kind !== 'paid' });
      ops.push({ type: 'center', text: model.statusBadge.text, y: y + 4, font: '800 16px Arial, Helvetica, sans-serif', color: '#111' });
      y += 38;
    }

    if (model.pixKey) {
      const pixFont = '700 16px "Courier New", Courier, monospace';
      const pixLines = wrapCanvasText(model.pixKey, contentW - 20, pixFont);
      const boxH = 30 + pixLines.length * 20;
      y += 4;
      ops.push({ type: 'box', x: padX, y: y - 4, w: contentW, h: boxH, fill: '#FFFDF8', dashed: true });
      ops.push({ type: 'center', text: 'CHAVE PIX PARA PAGAMENTO', y: y + 3, font: '800 13px Arial, Helvetica, sans-serif', color: '#222' });
      let py = y + 23;
      pixLines.forEach((pl) => {
        ops.push({ type: 'center', text: pl, y: py, font: pixFont, color: '#000' });
        py += 20;
      });
      y += boxH + 8;
    }

    if (model.remainingCreditRow) {
      y += 4; ops.push({ type: 'hr', y, solid: false }); y += 10;
      ops.push({ type: 'lr', left: model.remainingCreditRow.label, right: model.remainingCreditRow.value, y, lFont: '600 15px Arial, Helvetica, sans-serif', rFont: '800 15px Arial, Helvetica, sans-serif', lColor: '#222', rColor: '#111' });
      y += 22;
    }

    y += 6; ops.push({ type: 'hr', y, solid: false }); y += 12;
    const footFont = '600 15px Arial, Helvetica, sans-serif';
    wrapCanvasText(model.footer, contentW, footFont).forEach((ln) => {
      ops.push({ type: 'center', text: ln, y, font: footFont, color: '#333' });
      y += 20;
    });
    y += 18;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = Math.max(180, y);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFDF8';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#C9C0CC'; ctx.lineWidth = 2; ctx.setLineDash([6, 5]);
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16);
    ctx.setLineDash([]);
    ctx.textBaseline = 'top';

    for (const op of ops) {
      if (op.type === 'img') {
        ctx.drawImage(op.img, op.x, op.y, op.w, op.h);
      } else if (op.type === 'hr') {
        ctx.save();
        ctx.strokeStyle = op.light ? '#BBBBBB' : '#222222';
        ctx.lineWidth = op.solid ? 2 : 1.3;
        if (!op.solid) ctx.setLineDash(op.light ? [3, 4] : [6, 4]);
        ctx.beginPath(); ctx.moveTo(padX, op.y); ctx.lineTo(rightX, op.y); ctx.stroke();
        ctx.restore();
      } else if (op.type === 'box') {
        ctx.save();
        ctx.fillStyle = op.fill || '#FFFDF8';
        ctx.fillRect(op.x, op.y, op.w, op.h);
        ctx.strokeStyle = '#111111'; ctx.lineWidth = op.dashed ? 1.5 : 2;
        if (op.dashed) ctx.setLineDash([5, 4]);
        ctx.strokeRect(op.x, op.y, op.w, op.h);
        ctx.restore();
      } else if (op.type === 'center') {
        ctx.font = op.font; ctx.fillStyle = op.color; ctx.textAlign = 'center';
        ctx.fillText(op.text, W / 2, op.y, contentW);
      } else if (op.type === 'left') {
        ctx.font = op.font; ctx.fillStyle = op.color; ctx.textAlign = 'left';
        ctx.fillText(op.text, padX, op.y, contentW);
      } else if (op.type === 'lr') {
        const extra = op.padExtra || 0;
        ctx.font = op.rFont; ctx.fillStyle = op.rColor; ctx.textAlign = 'right';
        const rw = ctx.measureText(op.right).width;
        ctx.fillText(op.right, rightX - extra, op.y);
        ctx.font = op.lFont; ctx.fillStyle = op.lColor; ctx.textAlign = 'left';
        ctx.fillText(op.left, padX + extra, op.y, Math.max(80, contentW - extra * 2 - rw - 10));
      }
    }

    const out = canvas.toDataURL('image/png');
    canvas.width = 0; canvas.height = 0; measureCanvas.width = 0; measureCanvas.height = 0;
    return out;
  }

  function buildReceipt58PlainText(order, emittedAtTs = Date.now()) {
    const W = 28, sep = '-'.repeat(W), eq = '='.repeat(W);
    const m = buildOrderReceiptModel(order, emittedAtTs);
    const lines = [];
    wrapThermalLine(m.storeName.toUpperCase(), W).forEach((ln) => lines.push(centerThermal(ln, W)));
    if (m.storeContact) wrapThermalLine(m.storeContact, W).forEach((ln) => lines.push(centerThermal(ln, W)));
    lines.push(eq, centerThermal(m.title, W), sep);
    m.metaRows.forEach((r) => lines.push(lrThermal(`${r.label}:`, r.value, W)));
    lines.push(sep, lrThermal('ITEM', 'VALOR', W), sep);
    m.items.forEach((it) => {
      wrapThermalLine(it.title, W).forEach((ln) => lines.push(ln));
      lines.push(lrThermal(`  ${it.sub}`, it.value, W));
    });
    lines.push(sep);
    m.summaryRows.forEach((r) => lines.push(lrThermal(r.label, r.value, W)));
    lines.push(lrThermal(m.totalRow.label, m.totalRow.value, W));
    m.postTotalRows.forEach((r) => lines.push(lrThermal(r.label, r.value, W)));
    if (m.paymentRows.length > 0) {
      lines.push(sep);
      m.paymentRows.forEach((p) => lines.push(lrThermal(p.label, p.value, W)));
    }
    if (m.alreadyPaidRow) lines.push(lrThermal(m.alreadyPaidRow.label, m.alreadyPaidRow.value, W));
    if (m.dueBox) lines.push(sep, lrThermal(m.dueBox.label, m.dueBox.value, W));
    lines.push(centerThermal(m.statusBadge.text, W));
    if (m.pixKey) { lines.push(sep, 'PIX:'); wrapThermalLine(m.pixKey, W).forEach((ln) => lines.push(ln)); }
    if (m.remainingCreditRow) lines.push(sep, lrThermal('Cred. restante:', m.remainingCreditRow.value, W));
    lines.push(eq);
    wrapThermalLine(m.footer, W).forEach((ln) => lines.push(centerThermal(ln, W)));
    return lines.join('\n');
  }

  function buildReceiptWhatsText(order, emittedAtTs = Date.now()) {
    const t = getOrderTotals(order);
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const pixKey = (state.settings.pixKey || '').trim();
    const footer = (state.settings.captionFooter || 'Obrigada pela preferência!').trim();
    const linkedCli = order.clientId ? state.clients.find((c) => c.id === order.clientId) : null;
    const lines = [
      `🧾 *${order.status === 'Finalizado' ? 'Recibo de Venda' : 'Resumo do Pedido'} — ${storeName}*`,
      `📌 *Pedido:* ${order.code}`,
      `🕒 *Emissão:* ${formatFullDateTimeBR(emittedAtTs)}`,
      `👤 *Cliente:* ${order.clientName || 'Cliente'}`,
      ''
    ];
    (order.items || []).filter((it) => !it.returned).forEach((it) => {
      lines.push(`• ${it.code} ${it.name} (Tam: ${it.size}) — *${formatBRL(it.price)}*`);
    });
    lines.push('');
    if (t.discount > 0.01) {
      lines.push(`Subtotal: ${formatBRL(t.subtotal)}`);
      lines.push(`🏷️ Desconto: −${formatBRL(t.discount)}`);
    }
    lines.push(`💰 *Valor total:* *${formatBRL(t.total)}*`);
    if (t.creditUsed > 0.01) {
      lines.push(`🎟️ *Crédito abatido:* −*${formatBRL(t.creditUsed)}*`);
      const afterCred = Math.max(0, Number((t.total - t.creditUsed).toFixed(2)));
      if (afterCred > 0.01) lines.push(`➡️ *Diferença após crédito:* ${formatBRL(afterCred)}`);
    }
    if (t.isPaid) {
      const payLabel = Array.isArray(order.payments) && order.payments.length > 0
        ? order.payments.map((p) => `${p.method} ${formatBRL(p.amount)}`).join(' + ')
        : (order.paymentMethod || 'Pix');
      lines.push(`✅ *Status:* Quitado (${payLabel})`);
    } else {
      const cashOnly = Math.max(0, Number((t.paidAmount - t.creditUsed).toFixed(2)));
      if (cashOnly > 0.01) lines.push(`💵 *Pago complementar:* ${formatBRL(cashOnly)}`);
      lines.push(`⏳ *Restante a pagar:* *${formatBRL(t.balanceDue)}*`);
      if (pixKey) lines.push(`🔑 *Chave Pix:* ${pixKey}`);
    }
    if (linkedCli && (Number(linkedCli.credit) || 0) > 0.01) {
      lines.push(`🎟️ *Seu saldo de crédito atual na loja:* ${formatBRL(linkedCli.credit)}`);
    }
    if (footer) lines.push('', footer);
    return lines.join('\n').trim();
  }

  function openReceipt58Modal(order) {
    const emittedAt = Date.now();
    const model = buildOrderReceiptModel(order, emittedAt);
    const bodyHtml = renderStructuredReceiptHtml(model);
    const plainText = buildReceipt58PlainText(order, emittedAt);
    const t = getOrderTotals(order);

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
        <div>
          <strong>🧾 Recibo 58mm — ${escapeHtml(order.code)}</strong>
          <div class="list-sub">${t.isPaid ? 'Quitado' : `Falta pagar ${formatBRL(t.balanceDue)}`}${t.creditUsed > 0.01 ? ` · Créd. abatido ${formatBRL(t.creditUsed)}` : ''}</div>
        </div>
        <button id="btnCloseRec58" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>
      <div class="receipt58-paper">${bodyHtml}</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <button id="btnPrintRec58" type="button" class="btn btn-blue btn-sm">🖨️ Imprimir / PDF 58mm</button>
        <button id="btnShareImgRec58" type="button" class="btn btn-primary btn-sm">🖼️ Enviar Imagem</button>
        <button id="btnWhatsRec58" type="button" class="btn btn-sage btn-sm">💬 Enviar WhatsApp</button>
        <button id="btnCopyRec58" type="button" class="btn btn-secondary btn-sm">📋 Copiar Texto</button>
      </div>
    `);

    document.getElementById('btnCloseRec58').onclick = closeModal;
    document.getElementById('btnPrintRec58').onclick = () => printStructured58Window(`Recibo 58mm - ${order.code}`, bodyHtml);
    document.getElementById('btnShareImgRec58').onclick = async () => {
      showToast('Gerando imagem da nota 58mm...');
      try {
        const pngDataUrl = await renderStructuredReceiptToPng(model);
        const filename = `recibo-58mm-${order.code.replace('#', '')}.png`;
        const file = dataUrlToFile(pngDataUrl, filename);
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: `Recibo ${order.code}`, files: [file] });
          return;
        }
        const a = document.createElement('a'); a.href = pngDataUrl; a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        showToast('Imagem do recibo 58mm baixada!');
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        showToast('Não foi possível gerar a imagem.');
      }
    };
    document.getElementById('btnWhatsRec58').onclick = async () => {
      const msg = buildReceiptWhatsText(order, emittedAt);
      try { await navigator.clipboard.writeText(msg); } catch {}
      window.open(buildWhatsUrl(order.clientPhone, msg), '_blank');
      showToast('Recibo aberto no WhatsApp!');
    };
    document.getElementById('btnCopyRec58').onclick = async () => {
      try { await navigator.clipboard.writeText(plainText); showToast('Recibo copiado!'); } catch {}
    };
  }

  // =========================================================================
  // 6B. RECIBO DE CRÉDITO 58MM DA CLIENTE (MESMO LAYOUT ESTRUTURADO)
  // =========================================================================
  function buildCreditReceiptModel(client, emittedAtTs = Date.now(), highlightPurchase = null) {
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const storeContact = (state.settings.storeContact || '').trim();
    const logo = state.settings.storeLogo || '';
    const footer = (state.settings.captionFooter || 'Válido para compras na loja!').trim();
    const curCredit = Math.max(0, Number(client.credit) || 0);
    const curDebt = Math.max(0, Number(client.debt) || 0);

    const metaRows = [
      { label: 'Emissão', value: formatFullDateTimeBR(emittedAtTs) },
      { label: 'Cliente', value: client.name || 'Cliente' }
    ];
    if (client.phone) metaRows.push({ label: 'WhatsApp', value: client.phone });

    let itemsHeader = null;
    let items = [];
    if (highlightPurchase) {
      itemsHeader = { left: 'CRÉDITO GERADO', right: 'VALOR' };
      items = [{
        title: highlightPurchase.description || 'Compra de peças',
        sub: `${highlightPurchase.qty || 1} peça(s)`,
        value: `+${formatBRL(highlightPurchase.amount)}`
      }];
    } else {
      const recentLogs = state.creditLogs
        .filter((lg) => lg.clientId === client.id)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 6);
      if (recentLogs.length > 0) {
        itemsHeader = { left: 'MOVIMENTAÇÃO', right: 'VALOR' };
        items = recentLogs.map((lg) => ({
          title: lg.description,
          sub: formatDateBR(lg.date),
          value: `${lg.delta >= 0 ? '+' : '-'}${formatBRL(Math.abs(lg.delta))}`
        }));
      }
    }

    return {
      storeName,
      storeContact,
      logo,
      title: 'COMPROVANTE DE CRÉDITO',
      metaRows,
      itemsHeader,
      items,
      returnedItems: [],
      summaryRows: [],
      totalRow: null,
      postTotalRows: [],
      paymentRows: [],
      isPaid: true,
      alreadyPaidRow: null,
      dueBox: { label: 'CRÉDITO ATUAL', value: formatBRL(curCredit) },
      statusBadge: { text: 'SALDO DISPONÍVEL NA LOJA', kind: 'paid' },
      pixKey: '',
      remainingCreditRow: curDebt > 0.01 ? { label: 'Obs. Fiado em aberto', value: formatBRL(curDebt) } : null,
      footer
    };
  }

  function buildCreditReceiptWhatsText(client, emittedAtTs = Date.now(), highlightPurchase = null) {
    const storeName = (state.settings.storeName || 'Brechó Charminho').trim();
    const curCredit = Math.max(0, Number(client.credit) || 0);
    const footer = (state.settings.captionFooter || 'Válido para compras na loja!').trim();
    const lines = [
      `🎟️ *Comprovante de Crédito — ${storeName}*`,
      `🕒 *Data/Hora:* ${formatFullDateTimeBR(emittedAtTs)}`,
      `👤 *Cliente:* ${client.name || 'Cliente'}`,
      ''
    ];
    if (highlightPurchase) {
      lines.push(`🤝 *Peças entregues/compradas:* ${highlightPurchase.description}`);
      lines.push(`➕ *Crédito adicionado:* +${formatBRL(highlightPurchase.amount)}`);
      lines.push('');
    }
    lines.push(`💰 *Crédito acumulado disponível:* *${formatBRL(curCredit)}*`);
    if (footer) lines.push('', footer);
    return lines.join('\n').trim();
  }

  function openCreditReceipt58Modal(client, highlightPurchase = null) {
    const freshClient = state.clients.find((c) => c.id === client.id) || client;
    const emittedAt = Date.now();
    const model = buildCreditReceiptModel(freshClient, emittedAt, highlightPurchase);
    const bodyHtml = renderStructuredReceiptHtml(model);
    const whatsText = buildCreditReceiptWhatsText(freshClient, emittedAt, highlightPurchase);

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
        <div>
          <strong>🧾 Recibo de Crédito 58mm</strong>
          <div class="list-sub">${escapeHtml(freshClient.name)} · Saldo: <strong style="color:var(--primary-dark);">${formatBRL(freshClient.credit || 0)}</strong></div>
        </div>
        <button id="btnCloseCredRec58" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>
      <div class="receipt58-paper">${bodyHtml}</div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <button id="btnPrintCredRec58" type="button" class="btn btn-blue btn-sm">🖨️ Imprimir / PDF 58mm</button>
        <button id="btnShareImgCredRec58" type="button" class="btn btn-primary btn-sm">🖼️ Enviar Imagem</button>
        <button id="btnWhatsCredRec58" type="button" class="btn btn-sage btn-sm">💬 Enviar WhatsApp</button>
        <button id="btnCopyCredRec58" type="button" class="btn btn-secondary btn-sm">📋 Copiar Texto</button>
      </div>
    `);

    document.getElementById('btnCloseCredRec58').onclick = closeModal;
    document.getElementById('btnPrintCredRec58').onclick = () => printStructured58Window(`Recibo Credito - ${freshClient.name}`, bodyHtml);
    document.getElementById('btnShareImgCredRec58').onclick = async () => {
      showToast('Gerando imagem do recibo de crédito...');
      try {
        const pngDataUrl = await renderStructuredReceiptToPng(model);
        const safeName = String(freshClient.name || 'cliente').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20);
        const filename = `recibo-credito-${safeName}.png`;
        const file = dataUrlToFile(pngDataUrl, filename);
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ title: `Comprovante de Crédito — ${freshClient.name}`, files: [file] });
          return;
        }
        const a = document.createElement('a'); a.href = pngDataUrl; a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        showToast('Imagem do recibo de crédito baixada!');
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        showToast('Não foi possível gerar a imagem.');
      }
    };
    document.getElementById('btnWhatsCredRec58').onclick = async () => {
      try { await navigator.clipboard.writeText(whatsText); } catch {}
      window.open(buildWhatsUrl(freshClient.phone, whatsText), '_blank');
      showToast('Comprovante aberto no WhatsApp!');
    };
    document.getElementById('btnCopyCredRec58').onclick = async () => {
      try { await navigator.clipboard.writeText(whatsText); showToast('Comprovante copiado!'); } catch {}
    };
  }

  // =========================================================================
  // 7. ABA LANÇAMENTO
  // =========================================================================
  function buildCaptionFromItem(item) {
    const lines = [
      `${getCategoryEmoji(item.category)} *${item.name}* (${item.code})`,
      Number(item.originalPrice) > Number(item.price) + 0.01
        ? `🔥 *BAZAR:* ~~${formatBRL(item.originalPrice)}~~ por *${formatBRL(item.price)}*`
        : `💰 *Valor:* ${formatBRL(item.price)}`,
      `📏 *Tamanho:* ${item.size} · ${item.audience} · ${item.condition}`
    ];
    if (item.details) lines.push(`📝 ${item.details}`);
    if (state.settings.pixKey) lines.push(`🔑 *Pix:* ${state.settings.pixKey}`);
    if (state.settings.captionFooter) lines.push(state.settings.captionFooter);
    return lines.join('\n').trim();
  }

  function buildCaptionFromForm() {
    return buildCaptionFromItem({
      code: document.getElementById('launchNextCode').textContent || '#0001',
      name: document.getElementById('launchName').value.trim() || 'Peça do brechó',
      price: Number(document.getElementById('launchPrice').value) || 0,
      size: document.getElementById('launchSize').value,
      category: document.getElementById('launchCategory').value,
      audience: document.getElementById('launchAudience').value,
      condition: document.getElementById('launchCondition').value,
      details: document.getElementById('launchDetails').value.trim()
    });
  }

  function refreshLaunchCaption() {
    const ta = document.getElementById('launchCaptionPreview');
    if (ta) ta.value = buildCaptionFromForm();
  }

  function renderLaunchPhotosStrip() {
    const strip = document.getElementById('launchPhotosStrip');
    if (!strip) return;
    if (launchPhotos.length === 0) { strip.innerHTML = ''; return; }
    strip.innerHTML = launchPhotos.map((src, i) => `
      <div class="launch-photo-thumb">
        <img src="${src}" alt="Foto ${i + 1}" />
        <button type="button" class="launch-photo-remove" data-rm-launch-photo="${i}">✕</button>
      </div>
    `).join('');
    strip.querySelectorAll('[data-rm-launch-photo]').forEach((btn) => {
      btn.onclick = () => { launchPhotos.splice(Number(btn.dataset.rmLaunchPhoto), 1); renderLaunchPhotosStrip(); };
    });
  }

  async function handleLaunchPhotoFiles(files) {
    if (!files || files.length === 0) return;
    showToast('Otimizando foto(s)...');
    for (const file of Array.from(files)) {
      if (launchPhotos.length >= 6) { showToast('Limite de 6 fotos por peça.'); break; }
      try {
        launchPhotos.push(await compressImageLowMemory(file, 1280, 0.78));
        renderLaunchPhotosStrip();
      } catch { showToast('Erro ao processar foto.'); }
    }
  }

  function populateLaunchClientSelect(forceSelectId = null) {
    const sel = document.getElementById('launchSourceClientId');
    if (!sel) return;
    const prev = forceSelectId !== null ? forceSelectId : sel.value;
    const sorted = [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));
    sel.innerHTML = `<option value="">— Selecione a cliente —</option>` +
      sorted.map((c) => {
        const cr = Number(c.credit) > 0.01 ? ` (Créd: ${formatBRL(c.credit)})` : '';
        return `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}${cr}</option>`;
      }).join('');
    if (prev && sorted.some((c) => c.id === prev)) sel.value = prev;
    updateLaunchClientBuyUI();
  }

  function updateLaunchClientBuyUI() {
    const chk = document.getElementById('chkLaunchFromClient');
    const box = document.getElementById('launchClientBuyBox');
    const hint = document.getElementById('launchClientBuyHint');
    const btnRec = document.getElementById('btnLaunchClientCreditRec');
    if (!chk || !box) return;
    const active = chk.checked;
    box.classList.toggle('hidden', !active);
    if (!active) return;

    const cliId = document.getElementById('launchSourceClientId').value;
    const cli = cliId ? state.clients.find((c) => c.id === cliId) : null;
    const cost = Math.max(0, Number(document.getElementById('launchCost').value) || 0);
    const qty = Math.max(1, Math.floor(Number(document.getElementById('launchQty').value) || 1));
    const totalPay = Number((cost * qty).toFixed(2));
    const sett = document.getElementById('launchBuySettlement').value;

    if (btnRec) {
      btnRec.classList.toggle('hidden', !cli);
      if (cli) btnRec.textContent = `🧾 Recibo Crédito (${formatBRL(cli.credit || 0)})`;
    }

    if (!hint) return;
    if (!cli) {
      hint.textContent = 'Selecione a cliente acima e preencha o campo "Custo de compra / valor pago à cliente".';
    } else if (totalPay <= 0.009) {
      hint.textContent = `Informe o valor pago à ${cli.name} no campo "Custo de compra" acima.`;
    } else if (sett === 'credito') {
      const nextBal = Number(((Number(cli.credit) || 0) + totalPay).toFixed(2));
      hint.textContent = `🎟️ Vai creditar +${formatBRL(totalPay)} para ${cli.name} (crédito acumulado ficará ${formatBRL(nextBal)}).`;
    } else {
      const labels = { pix: 'Pix', dinheiro: 'Dinheiro', cartao: 'Cartão' };
      hint.textContent = `💵 Vai registrar compra de ${formatBRL(totalPay)} de ${cli.name} e lançar saída (${labels[sett] || sett}) no Caixa.`;
    }
  }

  function clearLaunchForm(keepClassifications = true) {
    launchPhotos = [];
    renderLaunchPhotosStrip();
    clearLaunchDraft();
    document.getElementById('launchPrice').value = '';
    document.getElementById('launchName').value = '';
    document.getElementById('launchDetails').value = '';
    document.getElementById('launchCost').value = '';
    document.getElementById('launchQty').value = '1';
    if (!keepClassifications) {
      document.getElementById('launchCategory').value = 'Roupas';
      document.getElementById('launchAudience').value = 'Feminino';
      document.getElementById('launchSize').value = 'M';
      document.getElementById('launchCondition').value = 'Seminovo';
      const chkCli = document.getElementById('chkLaunchFromClient');
      if (chkCli) chkCli.checked = false;
    } else {
      const chkKeep = document.getElementById('chkLaunchKeepClient');
      const chkCli = document.getElementById('chkLaunchFromClient');
      if (chkCli && chkKeep && !chkKeep.checked) chkCli.checked = false;
    }
    document.getElementById('launchNextCode').textContent = formatCode(state.settings.nextCodeNumber);
    populateLaunchClientSelect();
    refreshLaunchCaption();
  }

  async function saveLaunchedItemToStock(captionText) {
    const name = document.getElementById('launchName').value.trim();
    const price = Number(document.getElementById('launchPrice').value);
    if (!name) { showToast('Informe o nome do produto.'); return null; }
    if (isNaN(price) || price < 0 || document.getElementById('launchPrice').value.trim() === '') {
      showToast('Informe o valor de venda.'); return null;
    }
    const qty = Math.max(1, Math.floor(Number(document.getElementById('launchQty').value) || 1));
    const cost = Math.max(0, Number(document.getElementById('launchCost').value) || 0);
    const fromClient = Boolean(document.getElementById('chkLaunchFromClient') && document.getElementById('chkLaunchFromClient').checked);
    const srcClientId = fromClient ? document.getElementById('launchSourceClientId').value : '';
    const srcClient = srcClientId ? state.clients.find((c) => c.id === srcClientId) : null;
    const settlement = fromClient ? document.getElementById('launchBuySettlement').value : '';
    const totalBuyAmount = Number((cost * qty).toFixed(2));

    if (fromClient) {
      if (!srcClient) { showToast('Selecione a cliente dona da peça.'); return null; }
      if (totalBuyAmount <= 0.009) { showToast('Informe o valor pago à cliente no campo "Custo de compra".'); return null; }
    }

    const codeNum = Number(state.settings.nextCodeNumber) || 1;
    const code = formatCode(codeNum);
    const size = document.getElementById('launchSize').value;

    const newItem = {
      id: uid(), code, name,
      price: Number(price.toFixed(2)), originalPrice: 0, cost: Number(cost.toFixed(2)), qty,
      category: document.getElementById('launchCategory').value,
      audience: document.getElementById('launchAudience').value,
      size,
      condition: document.getElementById('launchCondition').value,
      details: document.getElementById('launchDetails').value.trim(),
      caption: captionText, status: 'Disponível', reservedFor: '', orderId: '',
      sourceClientId: srcClient ? srcClient.id : '',
      sourceClientName: srcClient ? srcClient.name : '',
      photos: [...launchPhotos], createdAt: Date.now(), createdDate: todayISO(), updatedAt: Date.now()
    };

    await dbPut('items', newItem);
    state.items.unshift(newItem);
    state.settings.nextCodeNumber = codeNum + 1;
    await dbPut('settings', state.settings);

    if (fromClient && srcClient && totalBuyAmount > 0.009) {
      await registerClientPurchaseRecord({
        client: srcClient,
        description: `${code} ${name} (Tam ${size})${qty > 1 ? ` ×${qty}` : ''}`,
        qty,
        amount: totalBuyAmount,
        settlement,
        launchExpense: settlement !== 'credito',
        itemId: newItem.id,
        itemCode: code,
        notes: 'Cadastrado via Lançamento'
      });
    } else {
      await markChanged();
    }

    return newItem;
  }

  async function registerClientPurchaseRecord({ client, description, qty = 1, amount, settlement = 'credito', launchExpense = true, itemId = '', itemCode = '', notes = '' }) {
    const cleanAmt = Number((Number(amount) || 0).toFixed(2));
    const purchaseId = uid();
    let txId = '';

    if (settlement === 'credito') {
      client.credit = Number(((Number(client.credit) || 0) + cleanAmt).toFixed(2));
      client.updatedAt = Date.now();
      await dbPut('clients', client);
      await logCreditMovement({
        clientId: client.id,
        type: 'entrada_compra',
        delta: cleanAmt,
        balanceAfter: client.credit,
        description: `Peça(s) comprada(s): ${description}`,
        refId: purchaseId
      });
    } else if (launchExpense && cleanAmt > 0.009) {
      const methodMap = { pix: 'Pix', dinheiro: 'Dinheiro', cartao: 'Cartão' };
      const payLabel = methodMap[settlement] || 'Dinheiro';
      txId = uid();
      const tx = {
        id: txId, type: 'despesa', date: todayISO(), createdAt: Date.now(),
        amount: cleanAmt, paymentMethod: payLabel,
        clientId: client.id, clientName: client.name, purchaseId,
        itemId, itemCode,
        description: `Compra de cliente (${client.name}): ${description}`
      };
      await dbPut('transactions', tx);
      state.transactions.unshift(tx);
    }

    const purchaseObj = {
      id: purchaseId,
      date: todayISO(),
      createdAt: Date.now(),
      clientId: client.id,
      clientName: client.name,
      description,
      itemId,
      itemCode,
      qty: Math.max(1, Math.floor(Number(qty) || 1)),
      amount: cleanAmt,
      settlement,
      transactionId: txId,
      notes
    };
    await dbPut('purchases', purchaseObj);
    state.purchases.unshift(purchaseObj);
    await markChanged();
    return purchaseObj;
  }

  async function shareItemToNetworks(item, captionText) {
    const textToShare = captionText || buildCaptionFromItem(item);
    if (navigator.share) {
      try {
        const shareData = { text: textToShare };
        if (item.photos && item.photos.length > 0 && navigator.canShare) {
          const files = item.photos.slice(0, 4).map((p, idx) => dataUrlToFile(p, `${item.code.replace('#', 'item_')}_${idx + 1}.jpg`));
          if (navigator.canShare({ files })) shareData.files = files;
          else if (navigator.canShare({ files: [files[0]] })) shareData.files = [files[0]];
        }
        await navigator.share(shareData);
        return true;
      } catch (err) { if (err && err.name === 'AbortError') return false; }
    }
    try { if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(textToShare); } catch {}
    window.open(`https://wa.me/?text=${encodeURIComponent(textToShare)}`, '_blank');
    showToast('Legenda copiada e WhatsApp aberto!');
    return true;
  }

  function renderLaunchView() {
    document.getElementById('launchNextCode').textContent = formatCode(state.settings.nextCodeNumber);
    populateLaunchClientSelect();
    refreshLaunchCaption();
    const today = todayISO();
    const todayItems = state.items
      .filter((it) => (it.createdDate || '').slice(0, 10) === today)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    document.getElementById('launchTodayCount').textContent = `(${todayItems.length})`;
    const listEl = document.getElementById('launchTodayList');

    if (todayItems.length === 0) {
      listEl.innerHTML = '<div class="list-sub">Nenhum item lançado hoje ainda.</div>';
      return;
    }

    listEl.innerHTML = todayItems.slice(0, 8).map((it) => `
      <div class="list-row">
        <div class="list-info">
          <div class="list-title">
            <span class="item-code">${escapeHtml(it.code)}</span> ${escapeHtml(it.name)}
            <span class="status-pill ${statusSlug(it.status)}">${escapeHtml(it.status)}</span>
          </div>
          <div class="list-sub">${escapeHtml(it.category)} · Tam: ${escapeHtml(it.size)} · ${formatBRL(it.price)}</div>
        </div>
        <div class="list-right">
          <button type="button" class="btn btn-secondary btn-xs" data-launch-tag-item="${escapeHtml(it.id)}" title="Etiqueta QR">🏷️</button>
          <button type="button" class="btn btn-secondary btn-xs" data-reshare-item="${escapeHtml(it.id)}">📤</button>
        </div>
      </div>
    `).join('');

    listEl.querySelectorAll('[data-reshare-item]').forEach((btn) => {
      btn.onclick = async () => {
        const found = state.items.find((x) => x.id === btn.dataset.reshareItem);
        if (found) await shareItemToNetworks(found, found.caption);
      };
    });
    listEl.querySelectorAll('[data-launch-tag-item]').forEach((btn) => {
      btn.onclick = () => {
        const found = state.items.find((x) => x.id === btn.dataset.launchTagItem);
        if (found) openTagsPreviewModal([found]);
      };
    });
  }

  // =========================================================================
  // 8. ABA ESTOQUE + CATÁLOGO FILTRADO + BAZAR (PEÇAS PARADAS)
  // =========================================================================
  function getStaleAvailableItems(minDays = 30) {
    return state.items.filter((it) => it.status === 'Disponível' && daysSinceTs(it.createdAt, it.createdDate) >= minDays);
  }

  function renderStockView() {
    const stale30 = getStaleAvailableItems(30);
    const staleBanner = document.getElementById('staleItemsBanner');
    if (staleBanner) {
      if (stale30.length > 0) {
        staleBanner.innerHTML = `
          <div>🔥 <strong>${stale30.length} peça${stale30.length === 1 ? '' : 's'}</strong> parada${stale30.length === 1 ? '' : 's'} há +30 dias sem venda.</div>
          <button type="button" class="btn btn-primary btn-xs" id="btnStaleGoBazar">Fazer Bazar</button>
        `;
        staleBanner.classList.remove('hidden');
        document.getElementById('btnStaleGoBazar').onclick = () => openBazarModal(30);
      } else {
        staleBanner.classList.add('hidden');
        staleBanner.innerHTML = '';
      }
    }

    const available = state.items.filter((i) => i.status === 'Disponível');
    const reserved = state.items.filter((i) => i.status === 'Reservado');
    const availUnits = available.reduce((s, i) => s + (Number(i.qty) || 1), 0);
    const availValue = available.reduce((s, i) => s + (Number(i.price) || 0) * (Number(i.qty) || 1), 0);

    document.getElementById('stockKpis').innerHTML = `
      <div class="kpi-card"><div class="kpi-val">${availUnits}</div><div class="kpi-lbl">Peças disponíveis</div></div>
      <div class="kpi-card"><div class="kpi-val blue">${reserved.length}</div><div class="kpi-lbl">Em sacola / res.</div></div>
      <div class="kpi-card"><div class="kpi-val sage">${formatBRL(availValue)}</div><div class="kpi-lbl">Estoque em R$</div></div>
    `;

    const catList = ['Todas', ...CATEGORIES];
    document.getElementById('stockCategoryChips').innerHTML = catList.map((c) => `
      <button type="button" class="chip ${state.stockCategory === c ? 'active' : ''}" data-scat="${escapeHtml(c)}">${escapeHtml(c)}</button>
    `).join('');

    const stList = ['Disponível', 'Reservado', 'Vendido', 'Paradas +30d', 'Todos'];
    document.getElementById('stockStatusChips').innerHTML = stList.map((s) => `
      <button type="button" class="chip ${state.stockStatus === s ? 'active-blue' : ''}" data-sstatus="${escapeHtml(s)}">${escapeHtml(s)}</button>
    `).join('');

    const q = state.stockSearch.trim().toLowerCase();
    const filtered = state.items
      .filter((it) => state.stockCategory === 'Todas' || it.category === state.stockCategory)
      .filter((it) => {
        if (state.stockStatus === 'Todos') return true;
        if (state.stockStatus === 'Paradas +30d') return it.status === 'Disponível' && daysSinceTs(it.createdAt, it.createdDate) >= 30;
        return it.status === state.stockStatus;
      })
      .filter((it) => {
        if (!q) return true;
        return (
          (it.code || '').toLowerCase().includes(q) ||
          (it.name || '').toLowerCase().includes(q) ||
          (it.size || '').toLowerCase().includes(q) ||
          (it.details || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const listEl = document.getElementById('stockList');
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-state card"><div style="font-size:2.2rem;">🛍️</div><h3>Nenhum item neste filtro</h3><p>Use a aba <strong>Lançar</strong> para adicionar novas peças ao estoque.</p></div>`;
      return;
    }

    listEl.innerHTML = filtered.map((it) => {
      const thumb = it.photos && it.photos.length > 0 ? it.photos[0] : null;
      const qtyLabel = (Number(it.qty) || 1) > 1 ? ` · ×${it.qty}` : '';
      const hasPromo = Number(it.originalPrice) > Number(it.price) + 0.01;
      const ageDays = daysSinceTs(it.createdAt, it.createdDate);
      return `
        <div class="item-card">
          <div class="item-card-top">
            <div class="item-thumb" data-zoom-item="${escapeHtml(it.id)}" title="Toque para ampliar">
              ${thumb ? `<img src="${thumb}" alt="${escapeHtml(it.name)}" />` : getCategoryEmoji(it.category)}
            </div>
            <div class="item-body">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                <div>
                  <span class="item-code">${escapeHtml(it.code)}</span>
                  <h3 class="item-name" style="display:inline; margin-left:4px;">${escapeHtml(it.name)}</h3>
                </div>
                <div style="text-align:right;">
                  ${hasPromo ? `<span class="price-old">${formatBRL(it.originalPrice)}</span>` : ''}
                  <div class="item-price">${formatBRL(it.price)}</div>
                </div>
              </div>
              <div class="item-meta">
                <span class="status-pill ${statusSlug(it.status)}">${escapeHtml(it.status)}${escapeHtml(qtyLabel)}</span>
                <span class="status-pill cat">${escapeHtml(it.category)}</span>
                <span class="status-pill">Tam: ${escapeHtml(it.size)}</span>
                <span class="status-pill aud">${escapeHtml(it.audience)}</span>
                ${hasPromo ? '<span class="status-pill promo">🔥 Bazar</span>' : `<span class="status-pill">${escapeHtml(it.condition)}</span>`}
                ${it.status === 'Disponível' && ageDays >= 30 ? `<span class="status-pill out">${ageDays}d parada</span>` : ''}
              </div>
              ${it.reservedFor ? `<div class="item-note" style="color:var(--primary-dark);font-weight:600;">🛍️ Reservado: ${escapeHtml(it.reservedFor)}</div>` : ''}
              ${it.sourceClientName ? `<div class="item-note" style="color:var(--purple);font-weight:600;">🤝 Comprado de: ${escapeHtml(it.sourceClientName)}</div>` : ''}
              ${it.details ? `<div class="item-note">${escapeHtml(it.details)}</div>` : ''}
            </div>
          </div>
          <div class="item-actions">
            ${it.status === 'Disponível' ? `<button type="button" class="btn btn-primary btn-xs" data-add-to-order="${escapeHtml(it.id)}">🛍️ + Pedido</button>` : ''}
            ${it.status !== 'Vendido' ? `<button type="button" class="btn btn-blue btn-xs" data-sell-item="${escapeHtml(it.id)}">💰 Vender</button>` : ''}
            ${it.status === 'Reservado' && !it.orderId ? `<button type="button" class="btn btn-secondary btn-xs" data-unreserve-item="${escapeHtml(it.id)}">↩ Liberar</button>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" data-tag-item="${escapeHtml(it.id)}">🏷️ QR</button>
            <button type="button" class="btn btn-secondary btn-xs" data-share-stock="${escapeHtml(it.id)}">📤</button>
            <button type="button" class="btn btn-secondary btn-xs" data-edit-item="${escapeHtml(it.id)}">✏️</button>
            <button type="button" class="btn btn-danger btn-xs" data-del-item="${escapeHtml(it.id)}">✕</button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-zoom-item]').forEach((el) => {
      el.onclick = () => { const it = state.items.find((x) => x.id === el.dataset.zoomItem); if (it) openZoomModal(it); };
    });
    listEl.querySelectorAll('[data-add-to-order]').forEach((btn) => {
      btn.onclick = () => { const it = state.items.find((x) => x.id === btn.dataset.addToOrder); if (it) openQuickAddToOrderModal(it); };
    });
    listEl.querySelectorAll('[data-sell-item]').forEach((btn) => {
      btn.onclick = () => { const it = state.items.find((x) => x.id === btn.dataset.sellItem); if (it) openSellSingleItemAsOrder(it); };
    });
    listEl.querySelectorAll('[data-unreserve-item]').forEach((btn) => {
      btn.onclick = async () => {
        const it = state.items.find((x) => x.id === btn.dataset.unreserveItem);
        if (!it) return;
        it.status = 'Disponível'; it.reservedFor = ''; it.orderId = ''; it.updatedAt = Date.now();
        await dbPut('items', it); await markChanged(); renderStockView(); showToast(`${it.code} liberado.`);
      };
    });
    listEl.querySelectorAll('[data-share-stock]').forEach((btn) => {
      btn.onclick = async () => { const it = state.items.find((x) => x.id === btn.dataset.shareStock); if (it) await shareItemToNetworks(it, buildCaptionFromItem(it)); };
    });
    listEl.querySelectorAll('[data-tag-item]').forEach((btn) => {
      btn.onclick = () => { const it = state.items.find((x) => x.id === btn.dataset.tagItem); if (it) openTagsPreviewModal([it]); };
    });
    listEl.querySelectorAll('[data-edit-item]').forEach((btn) => {
      btn.onclick = () => { const it = state.items.find((x) => x.id === btn.dataset.editItem); if (it) openEditItemModal(it); };
    });
    listEl.querySelectorAll('[data-del-item]').forEach((btn) => {
      btn.onclick = async () => {
        const it = state.items.find((x) => x.id === btn.dataset.delItem);
        if (!it) return;
        const openOrds = state.orders.filter((o) => o.status === 'Aberto' && (o.items || []).some((x) => x.itemId === it.id));
        const warn = openOrds.length > 0 ? `

Atenção: esta peça está em ${openOrds.length} sacola(s) aberta(s) e também será removida dela(s).` : '';
        if (!confirm(`Excluir "${it.code} · ${it.name}" do estoque?${warn}`)) return;
        for (const ord of openOrds) {
          ord.items = (ord.items || []).filter((x) => x.itemId !== it.id);
          ord.finalAmountOverride = undefined;
          ord.updatedAt = Date.now();
          await dbPut('orders', ord);
        }
        await dbDelete('items', it.id);
        state.items = state.items.filter((x) => x.id !== it.id);
        await markChanged(); renderStockView(); showToast('Item excluído.');
      };
    });
  }

  // Catálogo Filtrado para Cliente (WhatsApp + PDF Visual)
  function openCatalogShareModal() {
    let fCat = state.stockCategory || 'Todas';
    let fSize = 'Todos';
    let fAud = 'Todos';
    let fPromoOnly = false;

    const getMatches = () => state.items
      .filter((it) => it.status === 'Disponível')
      .filter((it) => fCat === 'Todas' || it.category === fCat)
      .filter((it) => fSize === 'Todos' || it.size === fSize)
      .filter((it) => fAud === 'Todos' || it.audience === fAud)
      .filter((it) => !fPromoOnly || Number(it.originalPrice) > Number(it.price) + 0.01)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const buildCatalogText = (list) => {
      const store = state.settings.storeName || 'Brechó Charminho';
      const filters = [fCat !== 'Todas' ? fCat : '', fSize !== 'Todos' ? `Tam ${fSize}` : '', fAud !== 'Todos' ? fAud : '', fPromoOnly ? '🔥 Bazar' : ''].filter(Boolean);
      const header = filters.length ? `✨ *Catálogo Disponível — ${store}* (${filters.join(' · ')})` : `✨ *Peças Disponíveis — ${store}*`;
      const lines = [header, ''];
      list.forEach((it) => {
        const pStr = Number(it.originalPrice) > Number(it.price) + 0.01
          ? `~~${formatBRL(it.originalPrice)}~~ *${formatBRL(it.price)}* 🔥`
          : `*${formatBRL(it.price)}*`;
        lines.push(`• *${it.code}* ${it.name} (Tam ${it.size}) — ${pStr}`);
      });
      if (state.settings.pixKey) lines.push('', `🔑 *Pix:* ${state.settings.pixKey}`);
      if (state.settings.captionFooter) lines.push(state.settings.captionFooter);
      return lines.join('\n');
    };

    const printCatalogPdf = (list) => {
      const store = (state.settings.storeName || 'Brechó Charminho').trim();
      const contact = (state.settings.storeContact || '').trim();
      const logo = state.settings.storeLogo || '';
      const filters = [fCat !== 'Todas' ? fCat : '', fSize !== 'Todos' ? `Tamanho ${fSize}` : '', fAud !== 'Todos' ? fAud : '', fPromoOnly ? 'Bazar' : ''].filter(Boolean).join(' · ') || 'Peças Disponíveis';

      const cards = list.map((it) => {
        const img = it.photos && it.photos.length > 0 ? `<img src="${it.photos[0]}" alt="${escapeHtml(it.name)}" />` : `<div class="ph">${getCategoryEmoji(it.category)}</div>`;
        const hasPromo = Number(it.originalPrice) > Number(it.price) + 0.01;
        return `
          <div class="card">
            <div class="pic">${img}</div>
            <div class="info">
              <div class="top"><span class="code">${escapeHtml(it.code)}</span><span class="sz">Tam ${escapeHtml(it.size)}</span></div>
              <div class="nm">${escapeHtml(it.name)}</div>
              <div class="sub">${escapeHtml(it.category)} · ${escapeHtml(it.condition)}</div>
              <div class="pr">${hasPromo ? `<span class="old">${formatBRL(it.originalPrice)}</span> ` : ''}${formatBRL(it.price)}</div>
            </div>
          </div>
        `;
      }).join('');

      const win = window.open('', '_blank', 'width=900,height=720');
      if (!win) { showToast('Permita pop-ups para gerar o PDF.'); return; }
      win.document.write(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8" /><title>Catálogo - ${escapeHtml(store)}</title><style>
        @page{size:A4 portrait;margin:10mm;}*{box-sizing:border-box;}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#272230;background:#fff;}
        header{display:flex;align-items:center;justify-content:space-between;border-bottom:2px solid #D95C8E;padding-bottom:8px;margin-bottom:12px;}
        .brand{display:flex;align-items:center;gap:10px;}.brand img{max-height:46px;max-width:70px;object-fit:contain;}
        h1{margin:0;font-size:16pt;color:#B93E70;}.subh{font-size:9pt;color:#6E657A;}
        .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;}
        .card{border:1px solid #E8DAE8;border-radius:10px;overflow:hidden;page-break-inside:avoid;break-inside:avoid;}
        .pic{width:100%;aspect-ratio:1/1;background:#F5EEF6;display:flex;align-items:center;justify-content:center;overflow:hidden;}
        .pic img{width:100%;height:100%;object-fit:cover;}.ph{font-size:28pt;}
        .info{padding:8px;}.top{display:flex;justify-content:space-between;font-size:8pt;font-weight:700;margin-bottom:4px;}
        .code{background:#FCEAF2;color:#B93E70;padding:2px 6px;border-radius:4px;}.sz{background:#E8F3FC;color:#2866A0;padding:2px 6px;border-radius:4px;}
        .nm{font-size:9.5pt;font-weight:700;margin-bottom:2px;}.sub{font-size:7.5pt;color:#6E657A;margin-bottom:5px;}
        .pr{font-size:12pt;font-weight:900;color:#2866A0;}.old{font-size:8.5pt;color:#888;text-decoration:line-through;font-weight:600;}
      </style></head><body>
        <header>
          <div class="brand">${logo ? `<img src="${logo}" />` : ''}<div><h1>${escapeHtml(store)}</h1><div class="subh">${escapeHtml(filters)} · ${list.length} peça(s)</div></div></div>
          <div class="subh" style="text-align:right;">${escapeHtml(contact)}<br />Emitido em ${formatDateBR(todayISO())}</div>
        </header>
        <div class="grid">${cards}</div>
        <script>window.onload=function(){setTimeout(function(){window.print();},260);};</script>
      </body></html>`);
      win.document.close();
    };

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <h3 style="margin:0;">📋 Catálogo para Cliente</h3>
        <button id="btnCloseCatMod" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>
      <div class="form-grid">
        <div class="form-group">
          <label for="catModCat">Categoria</label>
          <select id="catModCat"><option value="Todas">Todas</option>${CATEGORIES.map((c) => `<option value="${c}" ${fCat === c ? 'selected' : ''}>${c}</option>`).join('')}</select>
        </div>
        <div class="form-group">
          <label for="catModSize">Tamanho</label>
          <select id="catModSize"><option value="Todos">Todos</option>${SIZES.map((s) => `<option value="${s}">${s}</option>`).join('')}</select>
        </div>
        <div class="form-group full">
          <label for="catModAud">Público / Faixa</label>
          <select id="catModAud"><option value="Todos">Todos</option>${AUDIENCES.map((a) => `<option value="${a}">${a}</option>`).join('')}</select>
        </div>
      </div>
      <label class="checkbox-row" style="margin:0 0 10px;">
        <input id="chkCatPromoOnly" type="checkbox" />
        <span>Mostrar apenas itens em 🔥 Bazar / Promoção</span>
      </label>
      <div id="catCountBox" class="highlight-box blue" style="font-weight:700;"></div>
      <div class="form-group" style="margin-bottom:10px;">
        <label for="catTextPreview">Prévia da lista para WhatsApp</label>
        <textarea id="catTextPreview" style="min-height:110px;"></textarea>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <button id="btnCatWhats" type="button" class="btn btn-sage btn-sm">💬 Enviar WhatsApp</button>
        <button id="btnCatPdf" type="button" class="btn btn-blue btn-sm">📄 Catálogo PDF (c/ fotos)</button>
        <button id="btnCatCopy" type="button" class="btn btn-secondary btn-sm" style="grid-column:1/-1;">📋 Copiar Texto</button>
      </div>
    `);

    const syncCat = () => {
      const list = getMatches();
      document.getElementById('catCountBox').textContent = `${list.length} peça(s) disponível(is) encontrada(s) neste filtro.`;
      document.getElementById('catTextPreview').value = list.length > 0 ? buildCatalogText(list) : 'Nenhuma peça disponível neste filtro.';
    };

    syncCat();
    document.getElementById('catModCat').onchange = (e) => { fCat = e.target.value; syncCat(); };
    document.getElementById('catModSize').onchange = (e) => { fSize = e.target.value; syncCat(); };
    document.getElementById('catModAud').onchange = (e) => { fAud = e.target.value; syncCat(); };
    document.getElementById('chkCatPromoOnly').onchange = (e) => { fPromoOnly = e.target.checked; syncCat(); };
    document.getElementById('btnCloseCatMod').onclick = closeModal;
    document.getElementById('btnCatWhats').onclick = () => {
      const list = getMatches();
      if (list.length === 0) return showToast('Nenhuma peça neste filtro.');
      window.open(buildWhatsUrl('', document.getElementById('catTextPreview').value), '_blank');
    };
    document.getElementById('btnCatCopy').onclick = async () => {
      try { await navigator.clipboard.writeText(document.getElementById('catTextPreview').value); showToast('Lista copiada!'); } catch {}
    };
    document.getElementById('btnCatPdf').onclick = () => {
      const list = getMatches();
      if (list.length === 0) return showToast('Nenhuma peça neste filtro.');
      printCatalogPdf(list);
    };
  }

  // Bazar / Liquidação em Lote para Peças Paradas
  function openBazarModal(defaultDays = 30) {
    let minDays = defaultDays;
    let catFilter = 'Todas';
    let mode = 'percent'; // 'percent' | 'fixed' | 'restore'
    const getEligible = () => state.items
      .filter((it) => it.status === 'Disponível')
      .filter((it) => catFilter === 'Todas' || it.category === catFilter)
      .filter((it) => minDays === 0 || daysSinceTs(it.createdAt, it.createdDate) >= minDays)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const selectedIds = new Set(getEligible().map((x) => x.id));

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <h3 style="margin:0;">🔥 Bazar &amp; Remarcação em Lote</h3>
        <button id="btnCloseBazar" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>

      <div class="form-grid" style="margin-bottom:8px;">
        <div class="form-group" style="margin-bottom:0;">
          <label for="bazDays">Paradas há pelo menos:</label>
          <select id="bazDays">
            <option value="0" ${minDays === 0 ? 'selected' : ''}>Todas disponíveis</option>
            <option value="15" ${minDays === 15 ? 'selected' : ''}>+15 dias</option>
            <option value="30" ${minDays === 30 ? 'selected' : ''}>+30 dias</option>
            <option value="60" ${minDays === 60 ? 'selected' : ''}>+60 dias</option>
          </select>
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <label for="bazCat">Categoria</label>
          <select id="bazCat">
            <option value="Todas">Todas</option>
            ${CATEGORIES.map((c) => `<option value="${c}">${c}</option>`).join('')}
          </select>
        </div>
      </div>

      <div style="display:flex; gap:6px; margin-bottom:8px;">
        <button id="btnBazSelAll" type="button" class="btn btn-secondary btn-xs" style="flex:1;">✓ Marcar todas</button>
        <button id="btnBazClear" type="button" class="btn btn-secondary btn-xs" style="flex:1;">Desmarcar</button>
      </div>

      <div id="bazItemsList" style="max-height:28vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;"></div>

      <div class="form-grid">
        <div class="form-group">
          <label for="bazMode">Ação de preço</label>
          <select id="bazMode">
            <option value="percent">Desconto (%)</option>
            <option value="fixed">Preço fixo de Bazar (R$)</option>
            <option value="restore">Restaurar preço original</option>
          </select>
        </div>
        <div class="form-group" id="bazValGroup">
          <label for="bazValue" id="bazValLabel">Desconto (%)</label>
          <input id="bazValue" type="number" step="1" min="1" value="20" />
        </div>
      </div>

      <div style="display:flex; gap:8px;">
        <button id="btnCancelBaz" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnApplyBaz" type="button" class="btn btn-primary" style="flex:2;">🔥 Aplicar Remarcação (0)</button>
      </div>
    `);

    const renderList = (autoSelect = false) => {
      const list = getEligible();
      if (autoSelect) { selectedIds.clear(); list.forEach((x) => selectedIds.add(x.id)); }
      const box = document.getElementById('bazItemsList');
      if (list.length === 0) {
        box.innerHTML = '<div class="list-sub" style="padding:10px;">Nenhuma peça encontrada neste prazo.</div>';
      } else {
        box.innerHTML = list.map((it) => `
          <label class="pick-row">
            <input type="checkbox" value="${escapeHtml(it.id)}" ${selectedIds.has(it.id) ? 'checked' : ''} />
            <div style="min-width:0; flex:1;">
              <div style="font-weight:700; font-size:0.84rem;">${escapeHtml(it.code)} · ${escapeHtml(it.name)}</div>
              <div class="list-sub">Tam ${escapeHtml(it.size)} · ${daysSinceTs(it.createdAt, it.createdDate)}d no estoque</div>
            </div>
            <strong style="color:var(--blue-dark);">${formatBRL(it.price)}</strong>
          </label>
        `).join('');
        box.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
          cb.onchange = () => { if (cb.checked) selectedIds.add(cb.value); else selectedIds.delete(cb.value); updateBtn(); };
        });
      }
      updateBtn();
    };

    const updateBtn = () => {
      const cnt = getEligible().filter((x) => selectedIds.has(x.id)).length;
      document.getElementById('btnApplyBaz').textContent = `🔥 Aplicar em ${cnt} peça(s)`;
    };

    renderList(false);
    document.getElementById('bazDays').onchange = (e) => { minDays = Number(e.target.value); renderList(true); };
    document.getElementById('bazCat').onchange = (e) => { catFilter = e.target.value; renderList(true); };
    document.getElementById('btnBazSelAll').onclick = () => { getEligible().forEach((x) => selectedIds.add(x.id)); renderList(false); };
    document.getElementById('btnBazClear').onclick = () => { selectedIds.clear(); renderList(false); };
    document.getElementById('bazMode').onchange = (e) => {
      mode = e.target.value;
      document.getElementById('bazValGroup').classList.toggle('hidden', mode === 'restore');
      document.getElementById('bazValLabel').textContent = mode === 'fixed' ? 'Preço único de Bazar (R$)' : 'Desconto (%)';
      document.getElementById('bazValue').value = mode === 'fixed' ? '15.00' : '20';
    };
    document.getElementById('btnCloseBazar').onclick = closeModal;
    document.getElementById('btnCancelBaz').onclick = closeModal;

    document.getElementById('btnApplyBaz').onclick = async () => {
      const chosen = getEligible().filter((x) => selectedIds.has(x.id));
      if (chosen.length === 0) return showToast('Selecione ao menos uma peça.');
      const val = Number(document.getElementById('bazValue').value);
      if (mode !== 'restore' && (isNaN(val) || val <= 0)) return showToast('Informe um valor válido.');

      for (const it of chosen) {
        if (mode === 'restore') {
          if (Number(it.originalPrice) > 0) {
            it.price = Number(it.originalPrice);
            it.originalPrice = 0;
          }
        } else {
          const basePrice = Number(it.originalPrice) > 0 ? Number(it.originalPrice) : Number(it.price);
          it.originalPrice = basePrice;
          const newPrice = mode === 'fixed' ? val : Math.max(1, Number((basePrice * (1 - Math.min(95, val) / 100)).toFixed(2)));
          it.price = Number(newPrice.toFixed(2));
        }
        it.caption = buildCaptionFromItem(it);
        it.updatedAt = Date.now();
        await dbPut('items', it);
      }

      await markChanged();
      renderStockView();
      openModal(`
        <h3 style="margin:0 0 8px;">🔥 Bazar Aplicado!</h3>
        <p class="list-sub" style="margin:0 0 12px;"><strong>${chosen.length} peça(s)</strong> atualizada(s) com os novos preços.</p>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button id="btnBazPrintTags" type="button" class="btn btn-blue btn-block">🏷️ Gerar Etiquetas QR do Bazar (${chosen.length})</button>
          <button id="btnBazShareWhats" type="button" class="btn btn-sage btn-block">💬 Divulgar Lista do Bazar no WhatsApp</button>
          <button id="btnBazDone" type="button" class="btn btn-secondary btn-block">Fechar</button>
        </div>
      `);
      document.getElementById('btnBazDone').onclick = closeModal;
      document.getElementById('btnBazPrintTags').onclick = () => openTagsPreviewModal(chosen, { title: 'Etiquetas QR — Bazar' });
      document.getElementById('btnBazShareWhats').onclick = () => {
        const store = state.settings.storeName || 'Brechó Charminho';
        const lines = [`🔥 *BAZAR / LIQUIDAÇÃO — ${store}* 🔥`, ''];
        chosen.forEach((it) => {
          lines.push(`• *${it.code}* ${it.name} (Tam ${it.size}) — ${Number(it.originalPrice) > it.price ? `~~${formatBRL(it.originalPrice)}~~ ` : ''}*${formatBRL(it.price)}*`);
        });
        if (state.settings.pixKey) lines.push('', `🔑 *Pix:* ${state.settings.pixKey}`);
        window.open(buildWhatsUrl('', lines.join('\n')), '_blank');
      };
    };
  }

  function openQuickAddToOrderModal(item) {
    const openOrders = state.orders.filter((o) => o.status === 'Aberto').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    openModal(`
      <h3 style="margin:0 0 6px;">🛍️ Colocar em Pedido / Sacola</h3>
      <p class="list-sub" style="margin:0 0 12px;"><strong>${escapeHtml(item.code)} · ${escapeHtml(item.name)}</strong> (${formatBRL(item.price)})</p>
      ${openOrders.length > 0 ? `
        <div class="list-sub" style="margin-bottom:6px;"><strong>Adicionar a um pedido já aberto:</strong></div>
        <div style="display:flex; flex-direction:column; gap:7px; margin-bottom:14px;">
          ${openOrders.map((ord) => {
            const totals = getOrderTotals(ord);
            return `<button type="button" class="btn btn-secondary" style="justify-content:space-between;" data-pick-existing-ord="${escapeHtml(ord.id)}"><span><strong>${escapeHtml(ord.clientName || 'Cliente')}</strong> (${escapeHtml(ord.code)} · ${totals.count} peça${totals.count === 1 ? '' : 's'})</span><span style="color:var(--blue-dark);">${formatBRL(totals.total)}</span></button>`;
          }).join('')}
        </div>
      ` : '<p class="list-sub" style="margin:0 0 12px;">Nenhum pedido aberto no momento.</p>'}
      <div style="display:flex; gap:8px;">
        <button id="btnCancelQuickOrd" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnCreateNewOrdWithItem" type="button" class="btn btn-primary" style="flex:1;">+ Novo Pedido</button>
      </div>
    `);
    document.getElementById('btnCancelQuickOrd').onclick = closeModal;
    document.getElementById('btnCreateNewOrdWithItem').onclick = () => { closeModal(); openCreateOrderModal([item.id]); };
    document.querySelectorAll('[data-pick-existing-ord]').forEach((btn) => {
      btn.onclick = async () => {
        const ord = state.orders.find((o) => o.id === btn.dataset.pickExistingOrd);
        if (!ord) return;
        await addItemsToOrder(ord, [item]);
        closeModal(); renderStockView();
        showToast(`${item.code} adicionado ao pedido de ${ord.clientName}!`);
      };
    });
  }

  function openSellSingleItemAsOrder(item) {
    const tempOrder = {
      id: uid(),
      isTempDirectSale: true,
      code: formatOrderCode(Number(state.settings.nextOrderNumber) || 1),
      clientId: '',
      clientName: '',
      clientPhone: '',
      status: 'Aberto',
      items: [{
        itemId: item.id, code: item.code, name: item.name, size: item.size,
        category: item.category, price: Number(item.price) || 0, cost: Number(item.cost) || 0
      }],
      discount: 0, paidAmount: 0, creditUsed: 0, payments: [], paymentMethod: 'Pix',
      notes: 'Venda direta', createdAt: Date.now(), createdDate: todayISO(), updatedAt: Date.now()
    };
    openCheckoutModal(tempOrder);
  }

  function openEditItemModal(item) {
    let editPhotos = Array.isArray(item.photos) ? [...item.photos] : [];

    openModal(`
      <h3 style="margin:0 0 10px;">✏️ Editar Item ${escapeHtml(item.code)}</h3>

      <div class="form-group full" style="margin-bottom:10px;">
        <label>Fotos da peça (${editPhotos.length}/6)</label>
        <div style="display:flex; gap:8px; margin-bottom:6px;">
          <label for="edPhotosInput" class="btn btn-blue btn-xs" style="margin:0;">🖼️ + Adicionar Fotos</label>
          <input id="edPhotosInput" type="file" accept="image/*" multiple class="hidden" />
        </div>
        <div id="edPhotosStrip" class="launch-photos-strip"></div>
      </div>

      <div class="form-grid">
        <div class="form-group full"><label for="edName">Nome do produto *</label><input id="edName" type="text" value="${escapeHtml(item.name)}" /></div>
        <div class="form-group"><label for="edPrice">Valor venda (R$) *</label><input id="edPrice" type="number" step="0.50" min="0" value="${Number(item.price || 0).toFixed(2)}" /></div>
        <div class="form-group"><label for="edCost">Custo compra (R$)</label><input id="edCost" type="number" step="0.50" min="0" value="${Number(item.cost || 0).toFixed(2)}" /></div>
        <div class="form-group"><label for="edQty">Quantidade</label><input id="edQty" type="number" min="1" step="1" value="${Math.max(1, Math.floor(Number(item.qty) || 1))}" /></div>
        <div class="form-group"><label for="edSize">Tamanho</label><select id="edSize">${SIZES.map((s) => `<option value="${s}" ${item.size === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        <div class="form-group"><label for="edCategory">Classificação</label><select id="edCategory">${CATEGORIES.map((c) => `<option value="${c}" ${item.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
        <div class="form-group"><label for="edAudience">Público</label><select id="edAudience">${AUDIENCES.map((a) => `<option value="${a}" ${item.audience === a ? 'selected' : ''}>${a}</option>`).join('')}</select></div>
        <div class="form-group"><label for="edCondition">Estado</label><select id="edCondition">${CONDITIONS.map((c) => `<option value="${c}" ${item.condition === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
        <div class="form-group"><label for="edStatus">Status</label><select id="edStatus">
          <option value="Disponível" ${item.status === 'Disponível' ? 'selected' : ''}>Disponível</option>
          <option value="Reservado" ${item.status === 'Reservado' ? 'selected' : ''}>Reservado</option>
          <option value="Vendido" ${item.status === 'Vendido' ? 'selected' : ''}>Vendido</option>
          <option value="Arquivado" ${item.status === 'Arquivado' ? 'selected' : ''}>Arquivado</option>
        </select></div>
        <div class="form-group full"><label for="edDetails">Detalhes / Observações</label><input id="edDetails" type="text" value="${escapeHtml(item.details || '')}" /></div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelEdItem" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveEdItem" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);

    const renderEdPhotos = () => {
      const strip = document.getElementById('edPhotosStrip');
      if (!strip) return;
      if (editPhotos.length === 0) {
        strip.innerHTML = '<div class="list-sub" style="grid-column:1/-1;">Sem fotos nesta peça.</div>';
        return;
      }
      strip.innerHTML = editPhotos.map((src, i) => `
        <div class="launch-photo-thumb">
          <img src="${src}" alt="Foto ${i + 1}" />
          <button type="button" class="launch-photo-remove" data-rm-ed-photo="${i}">✕</button>
        </div>
      `).join('');
      strip.querySelectorAll('[data-rm-ed-photo]').forEach((btn) => {
        btn.onclick = () => { editPhotos.splice(Number(btn.dataset.rmEdPhoto), 1); renderEdPhotos(); };
      });
    };

    renderEdPhotos();

    document.getElementById('edPhotosInput').onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length === 0) return;
      showToast('Otimizando foto(s)...');
      for (const f of files) {
        if (editPhotos.length >= 6) { showToast('Limite de 6 fotos atingido.'); break; }
        try {
          editPhotos.push(await compressImageLowMemory(f, 1280, 0.78));
          renderEdPhotos();
        } catch { showToast('Erro ao processar foto.'); }
      }
    };

    document.getElementById('btnCancelEdItem').onclick = closeModal;
    document.getElementById('btnSaveEdItem').onclick = async () => {
      const name = document.getElementById('edName').value.trim();
      const price = Number(document.getElementById('edPrice').value);
      if (!name || isNaN(price) || price < 0) return showToast('Preencha nome e valor válidos.');
      item.name = name;
      item.price = Number(price.toFixed(2));
      item.cost = Math.max(0, Number(document.getElementById('edCost').value) || 0);
      item.qty = Math.max(1, Math.floor(Number(document.getElementById('edQty').value) || 1));
      item.size = document.getElementById('edSize').value;
      item.category = document.getElementById('edCategory').value;
      item.audience = document.getElementById('edAudience').value;
      item.condition = document.getElementById('edCondition').value;
      item.status = document.getElementById('edStatus').value;
      if (item.status === 'Disponível') { item.reservedFor = ''; item.orderId = ''; }
      item.details = document.getElementById('edDetails').value.trim();
      item.photos = editPhotos;
      item.caption = buildCaptionFromItem(item);
      item.updatedAt = Date.now();
      await dbPut('items', item);
      await markChanged();
      closeModal();
      renderStockView();
      showToast('Item atualizado!');
    };
  }

  // =========================================================================
  // 9. ABA PEDIDOS / VENDAS (SACOLA, CHECKOUT MISTO/TROCO/VALE-TROCA & TROCAS)
  // =========================================================================
  function getOrderTotals(order) {
    const activeItems = (order.items || []).filter((it) => !it.returned);
    const subtotal = activeItems.reduce((s, it) => s + (Number(it.price) || 0), 0);
    const totalCost = activeItems.reduce((s, it) => s + (Number(it.cost) || 0), 0);
    const discount = Math.max(0, Number(order.discount) || 0);
    const computed = Math.max(0, Number((subtotal - discount).toFixed(2)));
    const total = order.finalAmountOverride !== undefined && order.finalAmountOverride !== null
      ? Number(order.finalAmountOverride)
      : computed;

    const creditUsed = Math.max(0, Number(order.creditUsed) || 0);
    let paidAmount = 0;
    if (order.paidAmount !== undefined && order.paidAmount !== null) {
      paidAmount = Math.max(0, Number(order.paidAmount) || 0);
    } else if (order.status === 'Finalizado' && order.paymentMethod !== 'Fiado') {
      paidAmount = total;
    }

    const balanceDue = Math.max(0, Number((total - paidAmount).toFixed(2)));
    const isPaid = order.status === 'Finalizado' && balanceDue <= 0.01;
    return { subtotal, discount, total, totalCost, count: activeItems.length, paidAmount, creditUsed, balanceDue, isPaid };
  }

  async function addItemsToOrder(order, stockItems) {
    order.items = order.items || [];
    for (const stItem of stockItems) {
      const curQty = Math.max(1, Math.floor(Number(stItem.qty) || 1));
      if (stItem.status !== 'Disponível') continue;
      order.items.push({
        lineId: uid(),
        itemId: stItem.id, code: stItem.code, name: stItem.name, size: stItem.size,
        category: stItem.category, price: Number(stItem.price) || 0, cost: Number(stItem.cost) || 0, returned: false
      });
      await consumeStockUnit(stItem, 'Reservado', order);
    }
    order.finalAmountOverride = undefined;
    order.updatedAt = Date.now();
    await dbPut('orders', order);
    await markChanged();
  }

  async function removeItemFromOrder(order, lineOrItemId) {
    const idx = (order.items || []).findIndex((x) => x.lineId === lineOrItemId || x.itemId === lineOrItemId);
    if (idx < 0) return;
    const removed = order.items[idx];
    order.items.splice(idx, 1);
    order.finalAmountOverride = undefined;
    order.updatedAt = Date.now();
    await dbPut('orders', order);

    const stockItem = state.items.find((i) => i.id === removed.itemId);
    if (stockItem) {
      await releaseStockUnit(stockItem);
    }
    await markChanged();
  }

  function renderOrdersView() {
    const openOrders = state.orders.filter((o) => o.status === 'Aberto');
    const pendingClosed = state.orders.filter((o) => o.status === 'Finalizado' && getOrderTotals(o).balanceDue > 0.01);
    const openSum = openOrders.reduce((s, o) => s + getOrderTotals(o).total, 0);

    document.getElementById('ordersKpis').innerHTML = `
      <div class="kpi-card"><div class="kpi-val">${openOrders.length}</div><div class="kpi-lbl">Sacolas abertas</div></div>
      <div class="kpi-card"><div class="kpi-val ${pendingClosed.length > 0 ? 'danger' : 'blue'}">${pendingClosed.length}</div><div class="kpi-lbl">Falta pagar</div></div>
      <div class="kpi-card"><div class="kpi-val sage">${formatBRL(openSum)}</div><div class="kpi-lbl">Total aberto</div></div>
    `;

    const stList = [
      { key: 'Aberto', label: 'Sacolas Abertas' },
      { key: 'Pendente', label: 'Falta Pagar' },
      { key: 'Finalizado', label: 'Finalizados' },
      { key: 'Todos', label: 'Todos' }
    ];
    document.getElementById('orderStatusChips').innerHTML = stList.map((s) => `
      <button type="button" class="chip ${state.orderStatus === s.key ? 'active-blue' : ''}" data-ostatus="${s.key}">${s.label}</button>
    `).join('');

    const q = state.orderSearch.trim().toLowerCase();
    const filtered = state.orders
      .filter((o) => {
        if (state.orderStatus === 'Todos') return true;
        if (state.orderStatus === 'Pendente') return o.status === 'Finalizado' && getOrderTotals(o).balanceDue > 0.01;
        return o.status === state.orderStatus;
      })
      .filter((o) => {
        if (!q) return true;
        const itemMatch = (o.items || []).some((it) => (it.name || '').toLowerCase().includes(q) || (it.code || '').toLowerCase().includes(q));
        return (o.code || '').toLowerCase().includes(q) || (o.clientName || '').toLowerCase().includes(q) || itemMatch;
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const listEl = document.getElementById('ordersList');
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-state card"><div style="font-size:2.3rem;">🛍️</div><h3>Nenhum pedido neste filtro</h3><p>Use <strong>📷 Modo Caixa (PDV)</strong> para bipar etiquetas QR ou toque em <strong>+ Nova Sacola</strong>.</p></div>`;
      return;
    }

    listEl.innerHTML = filtered.map((ord) => {
      const t = getOrderTotals(ord);
      const isOpen = ord.status === 'Aberto';
      const hasBalance = !isOpen && t.balanceDue > 0.01;
      const canReturn = !isOpen && (ord.items || []).some((it) => !it.returned);
      const paySummary = Array.isArray(ord.payments) && ord.payments.length > 1
        ? ord.payments.map((p) => `${p.method} ${formatBRL(p.amount)}`).join(' + ')
        : (ord.paymentMethod || 'Pix');

      return `
        <div class="item-card">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
            <div>
              <span class="order-code">${escapeHtml(ord.code)}</span>
              <strong style="margin-left:5px; font-size:0.98rem;">${escapeHtml(ord.clientName || 'Cliente')}</strong>
              <div class="list-sub" style="margin-top:3px;">
                📅 ${formatDateBR(ord.createdDate)} · ${t.count} ${t.count === 1 ? 'peça' : 'peças'}${!isOpen ? ` · ${escapeHtml(paySummary)}` : ''}
              </div>
            </div>
            <div style="text-align:right;">
              ${isOpen ? '<span class="status-pill aberto">Sacola aberta</span>'
                : (hasBalance ? `<span class="status-pill out">Falta ${formatBRL(t.balanceDue)}</span>`
                  : '<span class="status-pill ok">✓ Quitado</span>')}
              <div class="item-price" style="margin-top:4px;">${formatBRL(t.total)}</div>
            </div>
          </div>

          <div class="order-items-box">
            ${(ord.items || []).length === 0
              ? '<div class="list-sub">Nenhuma peça adicionada ainda. Toque em "+ Peças".</div>'
              : (ord.items || []).map((it) => `
                  <div class="order-item-line ${it.returned ? 'returned' : ''}">
                    <div style="min-width:0; flex:1;">
                      <span class="item-code">${escapeHtml(it.code)}</span>
                      <strong>${escapeHtml(it.name)}</strong>
                      <span class="list-sub">(${escapeHtml(it.size)})${it.returned ? ' [Devolvido]' : ''}</span>
                    </div>
                    <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                      <strong>${formatBRL(it.price)}</strong>
                      ${isOpen ? `<button type="button" class="btn btn-danger btn-xs" style="padding:2px 6px;" data-rm-ord-item="${escapeHtml(ord.id)}|${escapeHtml(it.lineId || it.itemId)}">✕</button>` : ''}
                    </div>
                  </div>
                `).join('')
            }
            ${t.discount > 0.01 ? `<div class="list-sub" style="margin-top:5px; color:var(--primary-dark); font-weight:600;">🏷️ Desconto: −${formatBRL(t.discount)}</div>` : ''}
            ${t.creditUsed > 0.01 ? `<div class="list-sub" style="margin-top:4px; color:var(--purple); font-weight:700;">🎟️ Crédito abatido: −${formatBRL(t.creditUsed)}${t.total - t.creditUsed > 0.01 ? ` · Diferença: ${formatBRL(Math.max(0, t.total - t.creditUsed))}` : ' (100% no crédito)'}</div>` : ''}
            ${hasBalance ? `<div class="list-sub" style="margin-top:3px; color:var(--danger); font-weight:700;">⏳ Falta cliente pagar: ${formatBRL(t.balanceDue)}${t.paidAmount - t.creditUsed > 0.01 ? ` (já pagou ${formatBRL(t.paidAmount - t.creditUsed)})` : ''}</div>` : ''}
          </div>

          <div class="item-actions">
            ${isOpen ? `<button type="button" class="btn btn-primary btn-xs" data-ord-add-items="${escapeHtml(ord.id)}">+ Peças</button>` : ''}
            ${isOpen ? `<button type="button" class="btn btn-secondary btn-xs" data-ord-discount="${escapeHtml(ord.id)}">🏷️ Desc.</button>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" data-ord-rec58="${escapeHtml(ord.id)}">🧾 Recibo 58mm</button>
            ${hasBalance ? `<button type="button" class="btn btn-sage btn-xs" data-ord-receive="${escapeHtml(ord.id)}">💵 Receber</button>` : ''}
            ${canReturn ? `<button type="button" class="btn btn-secondary btn-xs" data-ord-return="${escapeHtml(ord.id)}">🔄 Troca</button>` : ''}
            ${isOpen ? `<button type="button" class="btn btn-blue btn-xs" data-ord-finalize="${escapeHtml(ord.id)}">✅ Fechar Venda</button>` : ''}
            ${isOpen ? `<button type="button" class="btn btn-danger btn-xs" data-ord-cancel="${escapeHtml(ord.id)}">Cancelar</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-rm-ord-item]').forEach((btn) => {
      btn.onclick = async () => {
        const [ordId, itemId] = btn.dataset.rmOrdItem.split('|');
        const ord = state.orders.find((o) => o.id === ordId);
        if (ord) { await removeItemFromOrder(ord, itemId); renderOrdersView(); showToast('Peça devolvida ao estoque.'); }
      };
    });
    listEl.querySelectorAll('[data-ord-add-items]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.ordAddItems); if (ord) openOrderStockPickerModal(ord); };
    });
    listEl.querySelectorAll('[data-ord-discount]').forEach((btn) => {
      btn.onclick = async () => {
        const ord = state.orders.find((o) => o.id === btn.dataset.ordDiscount);
        if (!ord) return;
        const ans = prompt('Valor do desconto em R$ (ex: 10):', String(ord.discount || 0));
        if (ans === null) return;
        ord.discount = Math.max(0, Number(ans.replace(',', '.')) || 0);
        ord.finalAmountOverride = undefined; ord.updatedAt = Date.now();
        await dbPut('orders', ord); await markChanged(); renderOrdersView();
      };
    });
    listEl.querySelectorAll('[data-ord-rec58]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.ordRec58); if (ord) openReceipt58Modal(ord); };
    });
    listEl.querySelectorAll('[data-ord-receive]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.ordReceive); if (ord) openReceiveOrderBalanceModal(ord); };
    });
    listEl.querySelectorAll('[data-ord-return]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.ordReturn); if (ord) openReturnExchangeModal(ord); };
    });
    listEl.querySelectorAll('[data-ord-finalize]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.ordFinalize); if (ord) openCheckoutModal(ord); };
    });
    listEl.querySelectorAll('[data-ord-cancel]').forEach((btn) => {
      btn.onclick = async () => {
        const ord = state.orders.find((o) => o.id === btn.dataset.ordCancel);
        if (!ord || !confirm(`Cancelar o pedido ${ord.code} de ${ord.clientName}? As peças voltarão para Disponível.`)) return;
        for (const it of (ord.items || [])) {
          const stItem = state.items.find((x) => x.id === it.itemId);
          if (stItem) await releaseStockUnit(stItem);
        }
        await dbDelete('orders', ord.id);
        state.orders = state.orders.filter((o) => o.id !== ord.id);
        await markChanged(); renderOrdersView(); showToast('Pedido cancelado.');
      };
    });
  }

  // Checkout Completo: Vale-Troca + Pagamento Misto + Calculadora de Troco + Parcial/Fiado + Recibo 58mm
  function openCheckoutModal(order) {
    const t = getOrderTotals(order);
    if (t.count === 0) { showToast('Adicione pelo menos 1 peça antes de fechar.'); return; }

    const clientOpts = `<option value="">— Cliente avulsa / Sem cadastro —</option>` +
      [...state.clients]
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'))
        .map((c) => {
          const cr = Number(c.credit) > 0.01 ? ` [Vale ${formatBRL(c.credit)}]` : '';
          return `<option value="${escapeHtml(c.id)}" ${order.clientId === c.id ? 'selected' : ''}>${escapeHtml(c.name)}${cr}</option>`;
        }).join('');

    openModal(`
      <h3 style="margin:0 0 6px;">✅ Fechar Venda — ${escapeHtml(order.code)}</h3>
      <p class="list-sub" style="margin:0 0 10px;">
        ${t.count} ${t.count === 1 ? 'peça' : 'peças'} · Subtotal: <strong>${formatBRL(t.subtotal)}</strong>
      </p>

      <div class="form-grid">
        <div class="form-group">
          <label for="coClientId">Cliente cadastrada</label>
          <select id="coClientId">${clientOpts}</select>
        </div>
        <div class="form-group">
          <label for="coClientName">Nome no recibo</label>
          <input id="coClientName" type="text" value="${escapeHtml(order.clientName || '')}" placeholder="Cliente Avulsa" />
        </div>
        <div class="form-group full">
          <label for="coTotal">Valor total da venda (R$) *</label>
          <input id="coTotal" type="number" step="0.50" min="0" value="${t.total.toFixed(2)}" class="price-big-input" />
        </div>
      </div>

      <div id="coCreditBox" class="highlight-box pink hidden">
        <div style="font-weight:700; margin-bottom:4px;" id="coCreditTitle"></div>
        <label class="checkbox-row" style="margin:4px 0 6px;">
          <input id="chkCoUseCredit" type="checkbox" checked />
          <span>Abater Vale-Troca / Crédito nesta compra</span>
        </label>
        <div class="form-group" style="margin-bottom:0;" id="coCreditAmtWrap">
          <label for="coCreditUse">Valor do vale a abater (R$)</label>
          <input id="coCreditUse" type="number" step="0.50" min="0" value="0.00" />
        </div>
      </div>

      <div class="form-grid">
        <div class="form-group">
          <label for="coMethod1">Forma de pagamento 1</label>
          <select id="coMethod1">
            ${PAYMENT_METHODS.map((m) => `<option value="${m}">${m}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label for="coAmt1">Valor pago 1 (R$)</label>
          <input id="coAmt1" type="number" step="0.50" min="0" value="${t.total.toFixed(2)}" />
        </div>
      </div>

      <label class="checkbox-row" style="margin-top:-2px;">
        <input id="chkCoMixed" type="checkbox" />
        <span>💳 Dividir pagamento (Pagamento Misto — ex: Pix + Dinheiro)</span>
      </label>

      <div id="coMixedRow" class="form-grid hidden">
        <div class="form-group">
          <label for="coMethod2">Forma de pagamento 2</label>
          <select id="coMethod2">
            <option value="Dinheiro" selected>Dinheiro</option>
            <option value="Pix">Pix</option>
            <option value="Cartão">Cartão</option>
          </select>
        </div>
        <div class="form-group">
          <label for="coAmt2">Valor pago 2 (R$)</label>
          <input id="coAmt2" type="number" step="0.50" min="0" value="0.00" />
        </div>
      </div>

      <div id="coChangeBox" class="highlight-box sage hidden">
        <div class="form-grid" style="align-items:end;">
          <div class="form-group" style="margin-bottom:0;">
            <label for="coCashGiven">💵 Dinheiro entregue pela cliente (R$)</label>
            <input id="coCashGiven" type="number" step="1" min="0" placeholder="Ex: 100,00" />
          </div>
          <div style="text-align:right; padding-bottom:6px;">
            <div class="list-sub">Troco a devolver</div>
            <strong id="coChangeVal" style="font-size:1.25rem;">R$ 0,00</strong>
          </div>
        </div>
      </div>

      <div id="coSummaryHint" class="highlight-box blue"></div>

      <label class="checkbox-row">
        <input id="chkCoOpenRec58" type="checkbox" checked />
        <span>🧾 Abrir Recibo 58mm ao confirmar</span>
      </label>

      <div style="display:flex; gap:8px; margin-top:8px;">
        <button id="btnCancelCo" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmCo" type="button" class="btn btn-blue" style="flex:1.4;">Confirmar Venda</button>
      </div>
    `);

    const getSelectedClient = () => state.clients.find((c) => c.id === document.getElementById('coClientId').value) || null;

    const refreshClientCreditBox = (autoFill = true) => {
      const cli = getSelectedClient();
      const avail = cli ? Math.max(0, Number(cli.credit) || 0) : 0;
      const box = document.getElementById('coCreditBox');
      if (avail > 0.01) {
        box.classList.remove('hidden');
        document.getElementById('coCreditTitle').textContent = `🎟️ ${cli.name} tem ${formatBRL(avail)} de Vale-Troca / Crédito`;
        document.getElementById('coCreditUse').max = avail.toFixed(2);
        if (autoFill) {
          const tot = Math.max(0, Number(document.getElementById('coTotal').value) || 0);
          document.getElementById('coCreditUse').value = Math.min(avail, tot).toFixed(2);
        }
      } else {
        box.classList.add('hidden');
        document.getElementById('coCreditUse').value = '0.00';
      }
    };

    const recalcCheckout = (autoAdjustPrimary = false) => {
      const total = Math.max(0, Number(document.getElementById('coTotal').value) || 0);
      const cli = getSelectedClient();
      const maxCred = cli ? Math.max(0, Number(cli.credit) || 0) : 0;
      const useCred = maxCred > 0.01 && document.getElementById('chkCoUseCredit').checked;
      document.getElementById('coCreditAmtWrap').classList.toggle('hidden', !useCred);
      const credApplied = useCred ? Math.min(maxCred, total, Math.max(0, Number(document.getElementById('coCreditUse').value) || 0)) : 0;

      const isMixed = document.getElementById('chkCoMixed').checked;
      const selM1 = document.getElementById('coMethod1');
      if (isMixed && selM1.value === 'Fiado') selM1.value = 'Pix';
      const m1 = selM1.value;
      const amt1Inp = document.getElementById('coAmt1');
      amt1Inp.disabled = (m1 === 'Fiado' && !isMixed);
      document.getElementById('coMixedRow').classList.toggle('hidden', !isMixed);
      const m2 = document.getElementById('coMethod2').value;

      if (autoAdjustPrimary) {
        const needed = Math.max(0, Number((total - credApplied).toFixed(2)));
        if (m1 === 'Fiado' && !isMixed) {
          amt1Inp.value = '0.00';
          document.getElementById('coAmt2').value = '0.00';
        } else if (!isMixed) {
          amt1Inp.value = needed.toFixed(2);
          document.getElementById('coAmt2').value = '0.00';
        } else {
          const a1 = Math.min(needed, Math.max(0, Number(amt1Inp.value) || 0));
          document.getElementById('coAmt2').value = Math.max(0, Number((needed - a1).toFixed(2))).toFixed(2);
        }
      }

      const a1 = m1 === 'Fiado' ? 0 : Math.max(0, Number(amt1Inp.value) || 0);
      const a2 = isMixed ? Math.max(0, Number(document.getElementById('coAmt2').value) || 0) : 0;
      const totalApplied = Number((credApplied + a1 + a2).toFixed(2));
      const excess = Number((totalApplied - total).toFixed(2));
      const balanceDue = Math.max(0, Number((total - totalApplied).toFixed(2)));

      const cashPortion = (m1 === 'Dinheiro' ? a1 : 0) + (isMixed && m2 === 'Dinheiro' ? a2 : 0);
      const changeBox = document.getElementById('coChangeBox');
      if (cashPortion > 0.01) {
        changeBox.classList.remove('hidden');
        const given = Math.max(0, Number(document.getElementById('coCashGiven').value) || 0);
        const troco = Math.max(0, Number((given - cashPortion).toFixed(2)));
        document.getElementById('coChangeVal').textContent = formatBRL(troco);
      } else {
        changeBox.classList.add('hidden');
      }

      const sumEl = document.getElementById('coSummaryHint');
      const diffAfterCred = Math.max(0, Number((total - credApplied).toFixed(2)));
      const credLine = credApplied > 0.01
        ? `<div>🎟️ Crédito abatido: <strong>−${formatBRL(credApplied)}</strong>${diffAfterCred > 0.01 ? ` · Diferença: <strong>${formatBRL(diffAfterCred)}</strong>` : ''}</div>`
        : '';
      if (excess > 0.02) {
        sumEl.innerHTML = `${credLine}<strong style="color:var(--danger);">⚠️ Atenção:</strong> a soma dos pagamentos (${formatBRL(totalApplied)}) está <strong>${formatBRL(excess)} acima</strong> do total (${formatBRL(total)}). Ajuste os valores ou use a calculadora de troco.`;
      } else if (balanceDue > 0.01) {
        sumEl.innerHTML = `${credLine}Pago/Abatido agora: <strong>${formatBRL(totalApplied)}</strong> · <strong style="color:var(--primary-dark);">Resta cliente pagar: ${formatBRL(balanceDue)}</strong> (sai no Recibo 58mm com Pix)`;
      } else {
        sumEl.innerHTML = `${credLine}✅ <strong>Venda Quitada!</strong> Total: <strong>${formatBRL(total)}</strong>`;
      }
    };

    refreshClientCreditBox(true);
    recalcCheckout(true);

    document.getElementById('coClientId').onchange = () => {
      const cli = getSelectedClient();
      if (cli) document.getElementById('coClientName').value = cli.name || '';
      refreshClientCreditBox(true);
      recalcCheckout(true);
    };
    document.getElementById('coTotal').oninput = () => recalcCheckout(true);
    document.getElementById('chkCoUseCredit').onchange = () => recalcCheckout(true);
    document.getElementById('coCreditUse').oninput = () => recalcCheckout(true);
    document.getElementById('coMethod1').onchange = () => {
      if (document.getElementById('coMethod1').value === 'Fiado') {
        document.getElementById('chkCoMixed').checked = false;
      }
      recalcCheckout(true);
    };
    document.getElementById('chkCoMixed').onchange = () => {
      const isMixed = document.getElementById('chkCoMixed').checked;
      if (isMixed) {
        if (document.getElementById('coMethod1').value === 'Fiado') document.getElementById('coMethod1').value = 'Pix';
        const tot = Math.max(0, Number(document.getElementById('coTotal').value) || 0);
        const cred = document.getElementById('chkCoUseCredit').checked ? (Number(document.getElementById('coCreditUse').value) || 0) : 0;
        const half = Math.max(0, Number(((tot - cred) / 2).toFixed(2)));
        document.getElementById('coAmt1').value = half.toFixed(2);
      }
      recalcCheckout(true);
    };
    document.getElementById('coAmt1').oninput = () => recalcCheckout(document.getElementById('chkCoMixed').checked);
    document.getElementById('coMethod2').onchange = () => recalcCheckout(false);
    document.getElementById('coAmt2').oninput = () => recalcCheckout(false);
    document.getElementById('coCashGiven').oninput = () => recalcCheckout(false);
    document.getElementById('btnCancelCo').onclick = closeModal;

    document.getElementById('btnConfirmCo').onclick = () => withLock('btnConfirmCo', async () => {
      const total = Number(document.getElementById('coTotal').value);
      if (isNaN(total) || total < 0 || document.getElementById('coTotal').value.trim() === '') {
        return showToast('Informe o valor total da venda.');
      }
      const cli = getSelectedClient();
      const cliName = document.getElementById('coClientName').value.trim() || (cli ? cli.name : 'Cliente Avulsa');
      const maxCred = cli ? Math.max(0, Number(cli.credit) || 0) : 0;
      const useCred = maxCred > 0.01 && document.getElementById('chkCoUseCredit').checked;
      const credUsed = useCred ? Math.min(maxCred, total, Math.max(0, Number(document.getElementById('coCreditUse').value) || 0)) : 0;

      const m1 = document.getElementById('coMethod1').value;
      const isMixed = document.getElementById('chkCoMixed').checked;
      const m2 = document.getElementById('coMethod2').value;
      const a1 = m1 === 'Fiado' ? 0 : Math.max(0, Number(document.getElementById('coAmt1').value) || 0);
      const a2 = isMixed ? Math.max(0, Number(document.getElementById('coAmt2').value) || 0) : 0;

      const finalTotal = Number(total.toFixed(2));
      const sumApplied = Number((credUsed + a1 + a2).toFixed(2));
      if (sumApplied > finalTotal + 0.02) {
        return showToast(`A soma dos pagamentos (${formatBRL(sumApplied)}) passa do total (${formatBRL(finalTotal)}).`);
      }

      const payments = [];
      if (a1 > 0.01) payments.push({ method: m1, amount: Number(a1.toFixed(2)) });
      if (a2 > 0.01) payments.push({ method: m2, amount: Number(a2.toFixed(2)) });

      const paidTotal = Math.min(finalTotal, sumApplied);
      const balanceDue = Math.max(0, Number((finalTotal - paidTotal).toFixed(2)));
      const openRec = document.getElementById('chkCoOpenRec58').checked;
      const wasTempDirect = Boolean(order.isTempDirectSale);

      if (wasTempDirect) {
        delete order.isTempDirectSale;
        order.code = formatOrderCode(Number(state.settings.nextOrderNumber) || 1);
        state.settings.nextOrderNumber = (Number(state.settings.nextOrderNumber) || 1) + 1;
        await dbPut('settings', state.settings);
        state.orders.unshift(order);
      }

      order.clientId = cli ? cli.id : '';
      order.clientName = cliName;
      order.clientPhone = cli ? (cli.phone || '') : (order.clientPhone || '');
      order.status = 'Finalizado';
      order.finalAmountOverride = finalTotal;
      order.discount = Math.max(0, Number((t.subtotal - finalTotal).toFixed(2)));
      order.creditUsed = Number(credUsed.toFixed(2));
      order.paidAmount = paidTotal;
      order.payments = payments;
      order.paymentMethod = payments.length > 1
        ? payments.map((p) => p.method).join(' + ')
        : (payments.length === 1 ? payments[0].method : (credUsed >= finalTotal - 0.01 ? 'Vale-Troca' : 'Fiado'));
      order.finalizedAt = Date.now();
      order.updatedAt = Date.now();
      await dbPut('orders', order);

      const catBreakdown = {};
      for (const it of (order.items || []).filter((x) => !x.returned)) {
        const cat = it.category || 'Roupas';
        if (!catBreakdown[cat]) catBreakdown[cat] = { count: 0, revenue: 0 };
        catBreakdown[cat].count += 1;
        catBreakdown[cat].revenue += Number(it.price) || 0;

        const stItem = state.items.find((x) => x.id === it.itemId);
        if (stItem) {
          if (wasTempDirect) {
            await consumeStockUnit(stItem, 'Vendido', order);
          } else if (stItem.status === 'Reservado' && stItem.orderId === order.id) {
            stItem.status = 'Vendido'; stItem.reservedFor = ''; stItem.soldAt = Date.now(); stItem.updatedAt = Date.now();
            await dbPut('items', stItem);
          }
        }
      }

      const codesSummary = (order.items || []).map((x) => x.code).slice(0, 4).join(', ');
      const baseDesc = `Pedido ${order.code} (${t.count} ${t.count === 1 ? 'peça' : 'peças'}: ${codesSummary})`;
      let metaAttached = false;
      const attachMeta = () => {
        if (metaAttached) return { cost: 0, piecesCount: 0, categoryBreakdown: null };
        metaAttached = true;
        return { cost: t.totalCost, piecesCount: t.count, categoryBreakdown: catBreakdown };
      };

      for (let i = 0; i < payments.length; i++) {
        const p = payments[i];
        const m = attachMeta();
        const tx = {
          id: uid(), type: 'venda', date: todayISO(), createdAt: Date.now() + i,
          amount: p.amount, cost: m.cost, paymentMethod: p.method,
          clientId: order.clientId, clientName: order.clientName, orderId: order.id,
          itemCode: order.code, piecesCount: m.piecesCount, categoryBreakdown: m.categoryBreakdown,
          description: payments.length > 1 || balanceDue > 0.01 || credUsed > 0.01 ? `${baseDesc} (${p.method})` : baseDesc
        };
        await dbPut('transactions', tx);
        state.transactions.unshift(tx);
      }

      if (credUsed > 0.01) {
        if (cli) {
          cli.credit = Math.max(0, Number(((Number(cli.credit) || 0) - credUsed).toFixed(2)));
          await dbPut('clients', cli);
          await logCreditMovement({
            clientId: cli.id,
            type: 'uso_pedido',
            delta: -credUsed,
            balanceAfter: cli.credit,
            description: `Abatido no Pedido ${order.code}`,
            refId: order.id
          });
        }
        const m = attachMeta();
        const txCred = {
          id: uid(), type: 'credito_usado', date: todayISO(), createdAt: Date.now() + 5,
          amount: Number(credUsed.toFixed(2)), cost: m.cost, paymentMethod: 'Vale-Troca',
          clientId: order.clientId, clientName: order.clientName, orderId: order.id,
          itemCode: order.code, piecesCount: m.piecesCount, categoryBreakdown: m.categoryBreakdown,
          description: `${baseDesc} (Vale-Troca)`
        };
        await dbPut('transactions', txCred);
        state.transactions.unshift(txCred);
      }

      if (balanceDue > 0.01) {
        if (cli) {
          cli.debt = Number(((Number(cli.debt) || 0) + balanceDue).toFixed(2));
          await dbPut('clients', cli);
        }
        const m = attachMeta();
        const txFiado = {
          id: uid(), type: 'venda', date: todayISO(), createdAt: Date.now() + 9,
          amount: balanceDue, cost: m.cost, paymentMethod: 'Fiado',
          clientId: order.clientId, clientName: order.clientName, orderId: order.id,
          itemCode: order.code, piecesCount: m.piecesCount, categoryBreakdown: m.categoryBreakdown,
          description: paidTotal > 0.01 ? `${baseDesc} (Restante pendente)` : baseDesc
        };
        await dbPut('transactions', txFiado);
        state.transactions.unshift(txFiado);
      }

      await markChanged();
      closeModal();
      if (state.currentView === 'stock') renderStockView();
      if (state.currentView === 'orders') renderOrdersView();
      if (state.currentView === 'finance') renderFinanceView();
      showToast(`Venda ${order.code} registrada (${formatBRL(finalTotal)})!`);
      if (openRec) openReceipt58Modal(order);
    });
  }

  // Troca / Devolução com geração automática de Vale-Troca (Crédito na loja)
  function openReturnExchangeModal(order) {
    const activeItems = (order.items || []).filter((it) => !it.returned);
    if (activeItems.length === 0) return showToast('Todos os itens deste pedido já foram devolvidos.');

    const t = getOrderTotals(order);
    const hasOpenDebt = t.balanceDue > 0.01;

    const clientOpts = `<option value="">— Selecionar ou criar cliente abaixo —</option>` +
      [...state.clients]
        .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'))
        .map((c) => `<option value="${escapeHtml(c.id)}" ${order.clientId === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`)
        .join('');

    openModal(`
      <h3 style="margin:0 0 6px;">🔄 Troca / Devolução — ${escapeHtml(order.code)}</h3>
      <p class="list-sub" style="margin:0 0 10px;">
        Selecione a(s) peça(s) devolvida(s). Elas voltam para <strong>Disponível</strong> no estoque e o total do pedido/recibo será recalculado.
      </p>

      <div id="retItemsBox" style="max-height:26vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;">
        ${activeItems.map((it) => `
          <label class="pick-row">
            <input type="checkbox" value="${escapeHtml(it.lineId || it.itemId)}" data-ret-price="${Number(it.price) || 0}" checked />
            <div style="min-width:0; flex:1;">
              <div style="font-weight:700; font-size:0.85rem;">${escapeHtml(it.code)} · ${escapeHtml(it.name)}</div>
              <div class="list-sub">Tam ${escapeHtml(it.size)}</div>
            </div>
            <strong style="color:var(--primary-dark);">${formatBRL(it.price)}</strong>
          </label>
        `).join('')}
      </div>

      <div class="form-grid">
        <div class="form-group full">
          <label for="retAction">Destino do valor devolvido</label>
          <select id="retAction">
            ${hasOpenDebt ? `<option value="abate_debt" selected>📉 Abater do saldo em aberto / Fiado (falta ${formatBRL(t.balanceDue)})</option>` : ''}
            <option value="credit" ${!hasOpenDebt ? 'selected' : ''}>🎟️ Gerar Vale-Troca (Crédito na ficha da cliente)</option>
            <option value="refund">💵 Devolver dinheiro / Pix (lançar saída no Caixa)</option>
          </select>
        </div>
        <div class="form-group full" id="retClientGroup">
          <label for="retClientSel">Cliente que receberá o Vale-Troca</label>
          <select id="retClientSel">${clientOpts}</select>
        </div>
        <div class="form-group full" id="retNewClientWrap">
          <label for="retNewClientName">Ou digite o nome para cadastrar cliente agora</label>
          <input id="retNewClientName" type="text" value="${!order.clientId ? escapeHtml(order.clientName || '') : ''}" placeholder="Nome da cliente" />
        </div>
        <div class="form-group full">
          <label for="retAmount">Valor da devolução (R$)</label>
          <input id="retAmount" type="number" step="0.50" min="0" value="0.00" />
        </div>
      </div>

      <div style="display:flex; gap:8px;">
        <button id="btnCancelRet" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmRet" type="button" class="btn btn-primary" style="flex:1.5;">Confirmar Devolução</button>
      </div>
    `);

    const syncRetAmount = () => {
      let sum = 0;
      document.querySelectorAll('#retItemsBox input[type="checkbox"]:checked').forEach((cb) => {
        sum += Number(cb.dataset.retPrice) || 0;
      });
      document.getElementById('retAmount').value = Math.min(t.total, sum).toFixed(2);
    };
    const syncRetAction = () => {
      const act = document.getElementById('retAction').value;
      const isCredit = act === 'credit';
      document.getElementById('retClientGroup').classList.toggle('hidden', !isCredit);
      document.getElementById('retNewClientWrap').classList.toggle('hidden', !isCredit || Boolean(document.getElementById('retClientSel').value));
    };

    syncRetAmount();
    syncRetAction();
    document.querySelectorAll('#retItemsBox input[type="checkbox"]').forEach((cb) => { cb.onchange = syncRetAmount; });
    document.getElementById('retAction').onchange = syncRetAction;
    document.getElementById('retClientSel').onchange = syncRetAction;
    document.getElementById('btnCancelRet').onclick = closeModal;

    document.getElementById('btnConfirmRet').onclick = () => withLock('btnConfirmRet', async () => {
      const checkedKeys = Array.from(document.querySelectorAll('#retItemsBox input[type="checkbox"]:checked')).map((c) => c.value);
      if (checkedKeys.length === 0) return showToast('Selecione pelo menos uma peça para devolver.');
      const retVal = Math.max(0, Number(document.getElementById('retAmount').value) || 0);
      const action = document.getElementById('retAction').value;

      let targetClient = null;
      if (action === 'credit') {
        const selId = document.getElementById('retClientSel').value;
        if (selId) {
          targetClient = state.clients.find((c) => c.id === selId) || null;
        } else {
          const newName = document.getElementById('retNewClientName').value.trim();
          if (!newName) return showToast('Selecione ou informe o nome da cliente para o Vale-Troca.');
          targetClient = {
            id: uid(), name: newName, phone: order.clientPhone || '', debt: 0, credit: 0,
            notes: `Vale-Troca do pedido ${order.code}`, createdAt: Date.now(), updatedAt: Date.now()
          };
          state.clients.push(targetClient);
        }
      }

      const returnedCodes = [];
      for (const it of (order.items || [])) {
        const key = it.lineId || it.itemId;
        if (checkedKeys.includes(key) && !it.returned) {
          it.returned = true;
          returnedCodes.push(it.code);
          const stItem = state.items.find((x) => x.id === it.itemId);
          if (stItem) await releaseStockUnit(stItem);
        }
      }

      // Atualiza o total do pedido para refletir a devolução no card e no Recibo 58mm
      const newOrderTotal = Math.max(0, Number((t.total - retVal).toFixed(2)));
      order.finalAmountOverride = newOrderTotal;

      if (action === 'abate_debt') {
        const abatedDebt = Math.min(t.balanceDue, retVal);
        const leftoverCredit = Math.max(0, Number((retVal - abatedDebt).toFixed(2)));
        order.paidAmount = Math.min(newOrderTotal, t.paidAmount);
        if (order.clientId) {
          const cli = state.clients.find((c) => c.id === order.clientId);
          if (cli) {
            cli.debt = Math.max(0, Number(((Number(cli.debt) || 0) - abatedDebt).toFixed(2)));
            if (leftoverCredit > 0.01) {
              cli.credit = Number(((Number(cli.credit) || 0) + leftoverCredit).toFixed(2));
              await logCreditMovement({ clientId: cli.id, type: 'entrada_troca', delta: leftoverCredit, balanceAfter: cli.credit, description: `Sobra de troca — Pedido ${order.code}`, refId: order.id });
            }
            cli.updatedAt = Date.now();
            await dbPut('clients', cli);
          }
        }
        order.updatedAt = Date.now();
        await dbPut('orders', order);
        await markChanged();
        closeModal();
        renderOrdersView();
        showToast(leftoverCredit > 0.01
          ? `Abatido ${formatBRL(abatedDebt)} do Fiado + ${formatBRL(leftoverCredit)} em Vale-Troca!`
          : `Devolvido e abatido ${formatBRL(abatedDebt)} do Fiado!`);
      } else if (action === 'credit' && targetClient) {
        order.paidAmount = Math.min(newOrderTotal, t.paidAmount);
        order.updatedAt = Date.now();
        await dbPut('orders', order);
        targetClient.credit = Number(((Number(targetClient.credit) || 0) + retVal).toFixed(2));
        targetClient.updatedAt = Date.now();
        await dbPut('clients', targetClient);
        await logCreditMovement({ clientId: targetClient.id, type: 'entrada_troca', delta: retVal, balanceAfter: targetClient.credit, description: `Vale-Troca — Pedido ${order.code} (${returnedCodes.join(', ')})`, refId: order.id });
        await markChanged();
        closeModal();
        renderOrdersView();
        showToast(`Devolvido! Vale-Troca de ${formatBRL(retVal)} salvo para ${targetClient.name}.`);
      } else {
        order.paidAmount = Math.min(newOrderTotal, Math.max(0, Number((t.paidAmount - retVal).toFixed(2))));
        order.updatedAt = Date.now();
        await dbPut('orders', order);
        if (retVal > 0.01) {
          const tx = {
            id: uid(), type: 'despesa', date: todayISO(), createdAt: Date.now(),
            amount: Number(retVal.toFixed(2)), paymentMethod: 'Pix',
            clientId: order.clientId || '', clientName: order.clientName || '',
            orderId: order.id, itemCode: order.code,
            description: `Estorno/Devolução ${order.code} (${returnedCodes.join(', ')})`
          };
          await dbPut('transactions', tx);
          state.transactions.unshift(tx);
        }
        await markChanged();
        closeModal();
        renderOrdersView();
        showToast('Devolução e estorno registrados!');
      }
    });
  }

  function openCreateOrderModal(preselectItemIds = []) {
    const availItems = state.items.filter((i) => i.status === 'Disponível').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const clientOpts = `<option value="">— Digitar nome rápido abaixo —</option>` +
      [...state.clients].sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'))
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}${c.phone ? ` (${escapeHtml(c.phone)})` : ''}</option>`).join('');
    const selectedIds = new Set(preselectItemIds);

    openModal(`
      <h3 style="margin:0 0 10px;">🛍️ Novo Pedido / Sacola</h3>
      <div class="form-grid">
        <div class="form-group full"><label for="newOrdClientId">Cliente cadastrada (opcional)</label><select id="newOrdClientId">${clientOpts}</select></div>
        <div class="form-group"><label for="newOrdClientName">Nome da cliente *</label><input id="newOrdClientName" type="text" placeholder="Ex: Maria WhatsApp" /></div>
        <div class="form-group"><label for="newOrdClientPhone">WhatsApp (opcional)</label><input id="newOrdClientPhone" type="tel" placeholder="51999999999" /></div>
      </div>
      <div class="form-group" style="margin-bottom:6px;"><label for="newOrdItemSearch">Selecionar peças disponíveis (${availItems.length})</label><input id="newOrdItemSearch" type="search" placeholder="Filtrar por código (#0001) ou nome..." /></div>
      <div id="newOrdItemsContainer" style="max-height:32vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;"></div>
      <div id="newOrdPreviewTotal" class="list-sub" style="margin-bottom:10px; font-weight:700; color:var(--blue-dark);"></div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelNewOrd" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveNewOrd" type="button" class="btn btn-primary" style="flex:1;">Criar Pedido</button>
      </div>
    `);

    const selClient = document.getElementById('newOrdClientId');
    selClient.onchange = () => {
      const cli = state.clients.find((c) => c.id === selClient.value);
      if (cli) { document.getElementById('newOrdClientName').value = cli.name || ''; document.getElementById('newOrdClientPhone').value = cli.phone || ''; }
    };
    const updateSum = () => {
      let sum = 0; selectedIds.forEach((id) => { const it = availItems.find((x) => x.id === id); if (it) sum += Number(it.price) || 0; });
      document.getElementById('newOrdPreviewTotal').textContent = `${selectedIds.size} peça(s) · Total: ${formatBRL(sum)}`;
    };
    const renderPickList = (q = '') => {
      const ql = q.trim().toLowerCase();
      const filtered = availItems.filter((it) => !ql || (it.code || '').toLowerCase().includes(ql) || (it.name || '').toLowerCase().includes(ql) || (it.size || '').toLowerCase().includes(ql));
      const box = document.getElementById('newOrdItemsContainer');
      box.innerHTML = filtered.length === 0 ? '<div class="list-sub" style="padding:10px;">Nenhuma peça disponível.</div>' : filtered.map((it) => {
        const thumb = it.photos && it.photos.length > 0 ? `<img src="${it.photos[0]}" />` : getCategoryEmoji(it.category);
        return `<label class="pick-row"><input type="checkbox" value="${escapeHtml(it.id)}" ${selectedIds.has(it.id) ? 'checked' : ''} /><div class="pick-thumb">${thumb}</div><div style="min-width:0;flex:1;"><div style="font-weight:700;font-size:0.86rem;">${escapeHtml(it.code)} · ${escapeHtml(it.name)}</div><div class="list-sub">${escapeHtml(it.category)} · Tam ${escapeHtml(it.size)}</div></div><strong style="color:var(--blue-dark);">${formatBRL(it.price)}</strong></label>`;
      }).join('');
      box.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.onchange = () => { if (cb.checked) selectedIds.add(cb.value); else selectedIds.delete(cb.value); updateSum(); }; });
    };
    renderPickList(); updateSum();
    document.getElementById('newOrdItemSearch').oninput = (e) => renderPickList(e.target.value);
    document.getElementById('btnCancelNewOrd').onclick = closeModal;
    document.getElementById('btnSaveNewOrd').onclick = async () => {
      const clientName = document.getElementById('newOrdClientName').value.trim();
      if (!clientName) return showToast('Informe o nome da cliente.');
      const ordNum = Number(state.settings.nextOrderNumber) || 1;
      const ordCode = formatOrderCode(ordNum);
      const newOrder = {
        id: uid(), code: ordCode, clientId: selClient.value || '', clientName,
        clientPhone: document.getElementById('newOrdClientPhone').value.trim(),
        status: 'Aberto', items: [], discount: 0, paidAmount: 0, creditUsed: 0, payments: [],
        paymentMethod: 'Pix', notes: '', createdAt: Date.now(), createdDate: todayISO(), finalizedAt: null, updatedAt: Date.now()
      };
      state.orders.unshift(newOrder);
      state.settings.nextOrderNumber = ordNum + 1;
      await dbPut('settings', state.settings);
      await addItemsToOrder(newOrder, availItems.filter((i) => selectedIds.has(i.id)));
      closeModal(); switchView('orders'); showToast(`Pedido ${ordCode} aberto!`);
    };
  }

  function openOrderStockPickerModal(order) {
    const availItems = state.items.filter((i) => i.status === 'Disponível').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (availItems.length === 0) return showToast('Não há peças disponíveis.');
    const selectedIds = new Set();
    openModal(`
      <h3 style="margin:0 0 6px;">+ Adicionar Peças — ${escapeHtml(order.clientName)}</h3>
      <p class="list-sub" style="margin:0 0 10px;">Pedido ${escapeHtml(order.code)}</p>
      <div class="form-group" style="margin-bottom:8px;"><input id="addPickSearch" type="search" placeholder="Filtrar por código (#0001) ou nome..." /></div>
      <div id="addPickList" style="max-height:42vh; overflow-y:auto; border:1px solid var(--border); border-radius:10px; padding:4px 8px; margin-bottom:10px;"></div>
      <div style="display:flex; gap:8px;">
        <button id="btnCancelAddPick" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmAddPick" type="button" class="btn btn-primary" style="flex:1;">Adicionar</button>
      </div>
    `);
    const renderList = (q = '') => {
      const ql = q.trim().toLowerCase();
      const filtered = availItems.filter((it) => !ql || (it.code || '').toLowerCase().includes(ql) || (it.name || '').toLowerCase().includes(ql));
      const box = document.getElementById('addPickList');
      box.innerHTML = filtered.length === 0 ? '<div class="list-sub" style="padding:10px;">Nenhuma peça.</div>' : filtered.map((it) => {
        const thumb = it.photos && it.photos.length > 0 ? `<img src="${it.photos[0]}" />` : getCategoryEmoji(it.category);
        return `<label class="pick-row"><input type="checkbox" value="${escapeHtml(it.id)}" ${selectedIds.has(it.id) ? 'checked' : ''} /><div class="pick-thumb">${thumb}</div><div style="min-width:0;flex:1;"><div style="font-weight:700;font-size:0.86rem;">${escapeHtml(it.code)} · ${escapeHtml(it.name)}</div><div class="list-sub">Tam ${escapeHtml(it.size)}</div></div><strong style="color:var(--blue-dark);">${formatBRL(it.price)}</strong></label>`;
      }).join('');
      box.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.onchange = () => { if (cb.checked) selectedIds.add(cb.value); else selectedIds.delete(cb.value); }; });
    };
    renderList();
    document.getElementById('addPickSearch').oninput = (e) => renderList(e.target.value);
    document.getElementById('btnCancelAddPick').onclick = closeModal;
    document.getElementById('btnConfirmAddPick').onclick = async () => {
      const chosen = availItems.filter((i) => selectedIds.has(i.id));
      if (chosen.length === 0) return showToast('Selecione ao menos uma peça.');
      await addItemsToOrder(order, chosen); closeModal(); renderOrdersView(); showToast(`${chosen.length} peça(s) adicionada(s)!`);
    };
  }

  function openReceiveOrderBalanceModal(order) {
    const t = getOrderTotals(order);
    const cli = order.clientId ? state.clients.find((c) => c.id === order.clientId) : null;
    const availCredit = cli ? Math.max(0, Number(cli.credit) || 0) : 0;

    openModal(`
      <h3 style="margin:0 0 6px;">💵 Receber Restante — ${escapeHtml(order.code)}</h3>
      <p class="list-sub" style="margin:0 0 12px;">
        <strong>${escapeHtml(order.clientName)}</strong> · Falta: <strong style="color:var(--primary-dark);">${formatBRL(t.balanceDue)}</strong>
        ${availCredit > 0.01 ? `<br />🎟️ Crédito disponível na ficha: <strong style="color:var(--purple);">${formatBRL(availCredit)}</strong>` : ''}
      </p>
      <div class="form-grid">
        <div class="form-group">
          <label for="recOrdMethod">Forma de pagamento</label>
          <select id="recOrdMethod">
            ${availCredit > 0.01 ? `<option value="Crédito">🎟️ Abater do Crédito (${formatBRL(availCredit)})</option>` : ''}
            <option value="Pix" ${availCredit <= 0.01 ? 'selected' : ''}>Pix</option>
            <option value="Dinheiro">Dinheiro</option>
            <option value="Cartão">Cartão</option>
          </select>
        </div>
        <div class="form-group">
          <label for="recOrdAmt">Valor recebido / abatido (R$) *</label>
          <input id="recOrdAmt" type="number" step="0.50" min="0.01" max="${t.balanceDue.toFixed(2)}" value="${(availCredit > 0.01 ? Math.min(availCredit, t.balanceDue) : t.balanceDue).toFixed(2)}" />
        </div>
      </div>
      <label class="checkbox-row"><input id="chkRecOrdOpen58" type="checkbox" checked /><span>🧾 Abrir Recibo 58mm atualizado</span></label>
      <div style="display:flex; gap:8px; margin-top:8px;">
        <button id="btnCancelRecOrd" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmRecOrd" type="button" class="btn btn-sage" style="flex:1;">Registrar</button>
      </div>
    `);

    document.getElementById('recOrdMethod').onchange = (e) => {
      const amtEl = document.getElementById('recOrdAmt');
      if (e.target.value === 'Crédito') {
        const cap = Math.min(availCredit, t.balanceDue);
        amtEl.max = cap.toFixed(2);
        amtEl.value = cap.toFixed(2);
      } else {
        amtEl.max = t.balanceDue.toFixed(2);
        amtEl.value = t.balanceDue.toFixed(2);
      }
    };

    document.getElementById('btnCancelRecOrd').onclick = closeModal;
    document.getElementById('btnConfirmRecOrd').onclick = () => withLock('btnConfirmRecOrd', async () => {
      const paid = Number(document.getElementById('recOrdAmt').value);
      if (!paid || paid <= 0) return showToast('Informe um valor válido.');
      const method = document.getElementById('recOrdMethod').value;
      const openRec = document.getElementById('chkRecOrdOpen58').checked;

      if (method === 'Crédito') {
        if (!cli || availCredit <= 0.01) return showToast('Cliente sem crédito disponível.');
        const applied = Math.min(availCredit, t.balanceDue, Number(paid.toFixed(2)));
        order.creditUsed = Number(((Number(order.creditUsed) || 0) + applied).toFixed(2));
        order.paidAmount = Number((t.paidAmount + applied).toFixed(2));
        order.updatedAt = Date.now();
        await dbPut('orders', order);

        cli.credit = Math.max(0, Number((availCredit - applied).toFixed(2)));
        cli.debt = Math.max(0, Number(((Number(cli.debt) || 0) - applied).toFixed(2)));
        cli.updatedAt = Date.now();
        await dbPut('clients', cli);

        await logCreditMovement({
          clientId: cli.id,
          type: 'uso_pedido',
          delta: -applied,
          balanceAfter: cli.credit,
          description: `Abatido no restante do Pedido ${order.code}`,
          refId: order.id
        });

        const tx = {
          id: uid(), type: 'credito_usado', date: todayISO(), createdAt: Date.now(),
          amount: applied, paymentMethod: 'Crédito', clientId: cli.id, clientName: cli.name,
          orderId: order.id, itemCode: order.code, piecesCount: 0,
          description: `Abatimento de Crédito — Pedido ${order.code}`
        };
        await dbPut('transactions', tx);
        state.transactions.unshift(tx);
        await markChanged(); closeModal(); renderOrdersView();
        showToast(`Abatido ${formatBRL(applied)} do crédito da cliente!`);
        if (openRec) openReceipt58Modal(order);
        return;
      }

      const applied = Math.min(t.balanceDue, Number(paid.toFixed(2)));
      order.paidAmount = Number((t.paidAmount + applied).toFixed(2));
      order.payments = Array.isArray(order.payments) ? order.payments : [];
      order.payments.push({ method, amount: applied });
      if (order.paidAmount >= t.total - 0.01) order.paymentMethod = order.payments.length > 1 ? order.payments.map((p) => p.method).join(' + ') : method;
      order.updatedAt = Date.now();
      await dbPut('orders', order);

      if (cli) {
        cli.debt = Math.max(0, Number(((Number(cli.debt) || 0) - applied).toFixed(2)));
        await dbPut('clients', cli);
      }
      const tx = {
        id: uid(), type: 'recebimento_fiado', date: todayISO(), createdAt: Date.now(),
        amount: applied, paymentMethod: method, clientId: order.clientId || '', clientName: order.clientName || '',
        orderId: order.id, itemCode: order.code, description: `Recebimento Pedido ${order.code} — ${order.clientName}`
      };
      await dbPut('transactions', tx); state.transactions.unshift(tx);
      await markChanged(); closeModal(); renderOrdersView(); showToast(`Recebido ${formatBRL(applied)}!`);
      if (openRec) openReceipt58Modal(order);
    });
  }

  // =========================================================================
  // 10. ABA CLIENTES (FIADO + VALE-TROCA / CRÉDITO)
  // =========================================================================
  function renderClientsView() {
    const totalDebt = state.clients.reduce((s, c) => s + (Number(c.debt) || 0), 0);
    const totalCredit = state.clients.reduce((s, c) => s + (Number(c.credit) || 0), 0);

    document.getElementById('clientsKpis').innerHTML = `
      <div class="kpi-card"><div class="kpi-val">${state.clients.length}</div><div class="kpi-lbl">Clientes</div></div>
      <div class="kpi-card"><div class="kpi-val ${totalDebt > 0 ? 'danger' : 'sage'}">${formatBRL(totalDebt)}</div><div class="kpi-lbl">Fiado em aberto</div></div>
      <div class="kpi-card"><div class="kpi-val blue">${formatBRL(totalCredit)}</div><div class="kpi-lbl">Crédito acumulado</div></div>
    `;

    const q = state.clientSearch.trim().toLowerCase();
    const list = [...state.clients]
      .filter((c) => !q || (c.name || '').toLowerCase().includes(q) || (c.phone || '').toLowerCase().includes(q))
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'pt-BR'));

    const listEl = document.getElementById('clientsList');
    if (list.length === 0) {
      listEl.innerHTML = `<div class="empty-state card"><div style="font-size:2.2rem;">👥</div><h3>Nenhuma cliente cadastrada</h3><p>Toque em <strong>+ Cliente</strong> no topo para acompanhar compras na loja, roupas compradas da cliente, fiado e crédito acumulado.</p></div>`;
      return;
    }

    listEl.innerHTML = list.map((c) => {
      const debt = Number(c.debt) || 0;
      const credit = Number(c.credit) || 0;
      const clientOrders = state.orders.filter((o) => o.clientId === c.id);
      const clientPurchases = state.purchases.filter((p) => p.clientId === c.id);
      const boughtSum = clientOrders.filter((o) => o.status === 'Finalizado').reduce((s, o) => s + getOrderTotals(o).total, 0);
      const soldToStoreSum = clientPurchases.reduce((s, p) => s + (Number(p.amount) || 0), 0);

      return `
        <div class="item-card">
          <div class="item-card-top">
            <div class="client-avatar">${escapeHtml((c.name || '?').slice(0, 2).toUpperCase())}</div>
            <div class="item-body">
              <h3 class="item-name">${escapeHtml(c.name)}</h3>
              <div class="list-sub">
                ${c.phone ? `📱 ${escapeHtml(c.phone)} · ` : ''}Comprou: <strong>${formatBRL(boughtSum)}</strong>${soldToStoreSum > 0.01 ? ` · Vendeu p/ loja: <strong>${formatBRL(soldToStoreSum)}</strong>` : ''}
              </div>
              <div class="item-meta">
                ${debt > 0.01 ? `<span class="status-pill out">Deve ${formatBRL(debt)}</span>` : '<span class="status-pill ok">Em dia</span>'}
                ${credit > 0.01 ? `<span class="status-pill aud">🎟️ Crédito ${formatBRL(credit)}</span>` : ''}
                ${clientPurchases.length > 0 ? `<span class="status-pill blue">🤝 ${clientPurchases.length} entrega(s)</span>` : ''}
              </div>
              ${c.notes ? `<div class="item-note">${escapeHtml(c.notes)}</div>` : ''}
            </div>
          </div>
          <div class="item-actions">
            <button type="button" class="btn btn-primary btn-xs" data-hist-client="${escapeHtml(c.id)}">👤 Histórico</button>
            <button type="button" class="btn btn-blue btn-xs" data-buy-client="${escapeHtml(c.id)}">🤝 Comprar Peça</button>
            ${credit > 0.01 ? `<button type="button" class="btn btn-secondary btn-xs" data-credrec-client="${escapeHtml(c.id)}">🧾 Crédito</button>` : ''}
            ${debt > 0.01 ? `<button type="button" class="btn btn-sage btn-xs" data-pay-debt="${escapeHtml(c.id)}">💵 Fiado</button>` : ''}
            ${c.phone ? `<a class="btn btn-secondary btn-xs" href="${escapeHtml(buildWhatsUrl(c.phone))}" target="_blank" rel="noopener">💬</a>` : ''}
            <button type="button" class="btn btn-secondary btn-xs" data-edit-client="${escapeHtml(c.id)}">✏️</button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-hist-client]').forEach((btn) => {
      btn.onclick = () => { const c = state.clients.find((x) => x.id === btn.dataset.histClient); if (c) openClientHistoryModal(c, 'orders'); };
    });
    listEl.querySelectorAll('[data-buy-client]').forEach((btn) => {
      btn.onclick = () => { const c = state.clients.find((x) => x.id === btn.dataset.buyClient); if (c) openClientPurchaseModal(c); };
    });
    listEl.querySelectorAll('[data-credrec-client]').forEach((btn) => {
      btn.onclick = () => { const c = state.clients.find((x) => x.id === btn.dataset.credrecClient); if (c) openCreditReceipt58Modal(c); };
    });
    listEl.querySelectorAll('[data-edit-client]').forEach((btn) => {
      btn.onclick = () => { const c = state.clients.find((x) => x.id === btn.dataset.editClient); if (c) openClientModal(c); };
    });
    listEl.querySelectorAll('[data-pay-debt]').forEach((btn) => {
      btn.onclick = () => { const c = state.clients.find((x) => x.id === btn.dataset.payDebt); if (c) openReceiveDebtModal(c); };
    });
  }

  // Modal de Compra de Roupas/Produtos diretamente na ficha da Cliente
  function openClientPurchaseModal(client) {
    const fresh = state.clients.find((c) => c.id === client.id) || client;
    const curCredit = Math.max(0, Number(fresh.credit) || 0);

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px;">
        <div>
          <h3 style="margin:0;">🤝 Comprar Roupas de Cliente</h3>
          <div class="list-sub"><strong>${escapeHtml(fresh.name)}</strong> · Crédito atual: <strong>${formatBRL(curCredit)}</strong></div>
        </div>
        <button id="btnCloseCliBuy" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>

      <button id="btnJumpLaunchFromClient" type="button" class="btn btn-secondary btn-sm btn-block" style="margin-bottom:12px;">
        📸 Ou lançar peça com foto no Estoque (já vinculada a ${escapeHtml(fresh.name)})
      </button>

      <div class="list-sub" style="margin-bottom:8px;"><strong>Registro rápido / Lote de peças:</strong></div>
      <div class="form-grid">
        <div class="form-group full">
          <label for="cbDesc">Peça(s) / Descrição do lote *</label>
          <input id="cbDesc" type="text" placeholder="Ex: Lote 5 blusas + 2 calças jeans / Vestido M..." autofocus />
        </div>
        <div class="form-group">
          <label for="cbAmount">Valor pago à cliente (R$) *</label>
          <input id="cbAmount" type="number" step="0.50" min="0.01" placeholder="0,00" class="price-big-input" />
        </div>
        <div class="form-group">
          <label for="cbQty">Qtd de peças</label>
          <input id="cbQty" type="number" min="1" step="1" value="1" />
        </div>
        <div class="form-group full">
          <label for="cbSettlement">Como acertar com a cliente?</label>
          <select id="cbSettlement">
            <option value="credito" selected>🎟️ Gerar Crédito na loja (acumula na ficha dela)</option>
            <option value="pix">📲 Pago no Pix</option>
            <option value="dinheiro">💵 Pago em Dinheiro</option>
            <option value="cartao">💳 Pago no Cartão</option>
          </select>
        </div>
      </div>

      <div id="cbPreviewBox" class="highlight-box pink"></div>

      <label class="checkbox-row hidden" id="cbExpenseRow">
        <input id="chkCbLaunchExpense" type="checkbox" checked />
        <span>Lançar esta compra como saída no Caixa</span>
      </label>

      <label class="checkbox-row" id="cbRecRow">
        <input id="chkCbOpenCreditRec" type="checkbox" checked />
        <span>🧾 Abrir Recibo de Crédito 58mm ao confirmar</span>
      </label>

      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelCb" type="button" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmCb" type="button" class="btn btn-primary" style="flex:1.5;">Confirmar Compra</button>
      </div>
    `);

    const syncPreview = () => {
      const amt = Math.max(0, Number(document.getElementById('cbAmount').value) || 0);
      const sett = document.getElementById('cbSettlement').value;
      const isCred = sett === 'credito';
      document.getElementById('cbExpenseRow').classList.toggle('hidden', isCred);
      document.getElementById('cbRecRow').classList.toggle('hidden', !isCred);
      const box = document.getElementById('cbPreviewBox');
      if (isCred) {
        const nextCredit = Number((curCredit + amt).toFixed(2));
        box.innerHTML = `🎟️ Crédito atual: <strong>${formatBRL(curCredit)}</strong> + <strong>${formatBRL(amt)}</strong> = <strong>Novo saldo: ${formatBRL(nextCredit)}</strong>`;
      } else {
        box.innerHTML = `💵 Compra paga diretamente à cliente no valor de <strong>${formatBRL(amt)}</strong> (não altera o saldo de crédito).`;
      }
    };

    syncPreview();
    document.getElementById('cbAmount').oninput = syncPreview;
    document.getElementById('cbSettlement').onchange = syncPreview;
    document.getElementById('btnCloseCliBuy').onclick = closeModal;
    document.getElementById('btnCancelCb').onclick = closeModal;

    document.getElementById('btnJumpLaunchFromClient').onclick = () => {
      closeModal();
      switchView('launch');
      const chk = document.getElementById('chkLaunchFromClient');
      if (chk) chk.checked = true;
      populateLaunchClientSelect(fresh.id);
      document.getElementById('launchName').focus();
      showToast(`Lançamento vinculado à cliente ${fresh.name}!`);
    };

    document.getElementById('btnConfirmCb').onclick = () => withLock('btnConfirmCb', async () => {
      const desc = document.getElementById('cbDesc').value.trim();
      const amt = Number(document.getElementById('cbAmount').value);
      const qty = Math.max(1, Math.floor(Number(document.getElementById('cbQty').value) || 1));
      const settlement = document.getElementById('cbSettlement').value;
      const launchExpense = document.getElementById('chkCbLaunchExpense').checked;
      const openCreditRec = settlement === 'credito' && document.getElementById('chkCbOpenCreditRec').checked;

      if (!desc) return showToast('Descreva a(s) peça(s) comprada(s).');
      if (!amt || amt <= 0) return showToast('Informe o valor pago à cliente.');

      const purchase = await registerClientPurchaseRecord({
        client: fresh,
        description: desc,
        qty,
        amount: amt,
        settlement,
        launchExpense
      });

      closeModal();
      if (state.currentView === 'clients') renderClientsView();
      if (state.currentView === 'finance') renderFinanceView();
      showToast(settlement === 'credito'
        ? `+${formatBRL(amt)} em crédito para ${fresh.name}!`
        : `Compra de ${formatBRL(amt)} registrada!`);
      if (openCreditRec) openCreditReceipt58Modal(fresh, purchase);
    });
  }

  function openClientHistoryModal(client, activeTab = 'orders') {
    const fresh = state.clients.find((c) => c.id === client.id) || client;
    const orders = state.orders
      .filter((o) => o.clientId === fresh.id)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const purchases = state.purchases
      .filter((p) => p.clientId === fresh.id)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const creditLogs = state.creditLogs
      .filter((lg) => lg.clientId === fresh.id)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    const totalBought = orders.filter((o) => o.status === 'Finalizado').reduce((s, o) => s + getOrderTotals(o).total, 0);
    const totalSoldToStore = purchases.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const debt = Number(fresh.debt) || 0;
    const credit = Number(fresh.credit) || 0;

    const settLabels = { credito: '🎟️ Crédito', pix: '📲 Pix', dinheiro: '💵 Dinheiro', cartao: '💳 Cartão' };

    openModal(`
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
        <div>
          <h3 style="margin:0;">👤 ${escapeHtml(fresh.name)}</h3>
          <div class="list-sub">${fresh.phone ? `📱 ${escapeHtml(fresh.phone)}` : 'Sem telefone'}</div>
        </div>
        <button id="btnCloseCliHist" type="button" class="btn btn-secondary btn-xs">✕</button>
      </div>

      <div class="kpi-grid-2" style="margin-bottom:10px;">
        <div class="kpi-card"><div class="kpi-val blue">${formatBRL(totalBought)}</div><div class="kpi-lbl">Comprou na loja (${orders.length})</div></div>
        <div class="kpi-card"><div class="kpi-val">${formatBRL(totalSoldToStore)}</div><div class="kpi-lbl">Roupas da cliente (${purchases.length})</div></div>
        <div class="kpi-card"><div class="kpi-val ${debt > 0.01 ? 'danger' : 'sage'}">${formatBRL(debt)}</div><div class="kpi-lbl">Fiado em aberto</div></div>
        <div class="kpi-card"><div class="kpi-val" style="color:var(--purple);">${formatBRL(credit)}</div><div class="kpi-lbl">🎟️ Crédito acumulado</div></div>
      </div>

      ${fresh.notes ? `<div class="list-sub" style="margin-bottom:8px;">📝 ${escapeHtml(fresh.notes)}</div>` : ''}

      <div class="subtabs" id="cliHistTabs" style="margin-bottom:8px;">
        <button type="button" class="subtab ${activeTab === 'orders' ? 'active' : ''}" data-chtab="orders">🛍️ Compras (${orders.length})</button>
        <button type="button" class="subtab ${activeTab === 'purchases' ? 'active' : ''}" data-chtab="purchases">🤝 Roupas Dela (${purchases.length})</button>
        <button type="button" class="subtab ${activeTab === 'credit' ? 'active' : ''}" data-chtab="credit">🎟️ Crédito (${creditLogs.length})</button>
      </div>

      <!-- Aba 1: Compras da cliente na loja -->
      <div id="cliHistOrders" class="${activeTab === 'orders' ? '' : 'hidden'}" style="max-height:34vh; overflow-y:auto; border-top:1px solid var(--border); margin-bottom:12px;">
        ${orders.length === 0 ? '<div class="list-sub" style="padding:10px 0;">Nenhuma compra na loja registrada ainda.</div>' : orders.map((ord) => {
          const t = getOrderTotals(ord);
          const credTxt = t.creditUsed > 0.01 ? ` · 🎟️ −${formatBRL(t.creditUsed)}` : '';
          const statusTxt = ord.status === 'Aberto' ? 'Sacola aberta' : (t.balanceDue > 0.01 ? `⏳ Falta ${formatBRL(t.balanceDue)}` : '✓ Quitado');
          return `
            <div class="list-row">
              <div class="list-info">
                <div class="list-title"><span class="order-code">${escapeHtml(ord.code)}</span> ${t.count} peça(s) · ${formatBRL(t.total)}</div>
                <div class="list-sub">${formatDateBR(ord.createdDate)} · ${statusTxt}${credTxt}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-xs" data-cli-rec58="${escapeHtml(ord.id)}">🧾 58mm</button>
            </div>
          `;
        }).join('')}
      </div>

      <!-- Aba 2: Roupas compradas da cliente pelo brechó -->
      <div id="cliHistPurchases" class="${activeTab === 'purchases' ? '' : 'hidden'}" style="max-height:34vh; overflow-y:auto; border-top:1px solid var(--border); margin-bottom:12px;">
        ${purchases.length === 0 ? '<div class="list-sub" style="padding:10px 0;">Nenhuma compra de roupa desta cliente registrada ainda.</div>' : purchases.map((p) => `
          <div class="list-row">
            <div class="list-info">
              <div class="list-title">${escapeHtml(p.description)} <span class="status-pill ${p.settlement === 'credito' ? 'aud' : 'blue'}">${settLabels[p.settlement] || p.settlement}</span></div>
              <div class="list-sub">${formatDateBR(p.date)} · ${p.qty || 1} peça(s)</div>
            </div>
            <div class="list-right">
              <strong style="color:${p.settlement === 'credito' ? 'var(--purple)' : 'var(--blue-dark)'};">${formatBRL(p.amount)}</strong>
              <button type="button" class="btn btn-danger btn-xs" data-del-purchase="${escapeHtml(p.id)}" title="Excluir e estornar">✕</button>
            </div>
          </div>
        `).join('')}
      </div>

      <!-- Aba 3: Extrato de Crédito -->
      <div id="cliHistCredit" class="${activeTab === 'credit' ? '' : 'hidden'}" style="max-height:34vh; overflow-y:auto; border-top:1px solid var(--border); margin-bottom:12px;">
        ${creditLogs.length === 0 ? `<div class="list-sub" style="padding:10px 0;">Saldo atual: <strong>${formatBRL(credit)}</strong>. Nenhuma movimentação detalhada registrada ainda.</div>` : creditLogs.map((lg) => {
          const isPlus = lg.delta >= 0;
          return `
            <div class="list-row">
              <div class="list-info">
                <div class="list-title">${escapeHtml(lg.description)}</div>
                <div class="list-sub">${formatDateBR(lg.date)} · Saldo após: <strong>${formatBRL(lg.balanceAfter)}</strong></div>
              </div>
              <strong style="color:${isPlus ? 'var(--sage-dark)' : 'var(--primary-dark)'};">${isPlus ? '+' : '−'}${formatBRL(Math.abs(lg.delta))}</strong>
            </div>
          `;
        }).join('')}
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:7px;">
        <button id="btnCliHistBuy" type="button" class="btn btn-primary btn-sm">🤝 Comprar Peças</button>
        <button id="btnCliHistCredRec" type="button" class="btn btn-blue btn-sm">🧾 Recibo Crédito</button>
        ${debt > 0.01 ? `<button id="btnCliHistPay" type="button" class="btn btn-sage btn-sm">💵 Receber Fiado</button>` : ''}
        <button id="btnCliHistEdit" type="button" class="btn btn-secondary btn-sm" ${debt <= 0.01 ? 'style="grid-column:1/-1;"' : ''}>✏️ Editar Dados</button>
      </div>
    `);

    document.getElementById('btnCloseCliHist').onclick = closeModal;
    document.querySelectorAll('#cliHistTabs [data-chtab]').forEach((btn) => {
      btn.onclick = () => openClientHistoryModal(fresh, btn.dataset.chtab);
    });
    document.getElementById('btnCliHistBuy').onclick = () => openClientPurchaseModal(fresh);
    document.getElementById('btnCliHistCredRec').onclick = () => openCreditReceipt58Modal(fresh);
    document.getElementById('btnCliHistEdit').onclick = () => openClientModal(fresh, () => openClientHistoryModal(fresh, activeTab));
    const bPay = document.getElementById('btnCliHistPay');
    if (bPay) bPay.onclick = () => openReceiveDebtModal(fresh);

    document.querySelectorAll('[data-cli-rec58]').forEach((btn) => {
      btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.cliRec58); if (ord) openReceipt58Modal(ord); };
    });

    document.querySelectorAll('[data-del-purchase]').forEach((btn) => {
      btn.onclick = async () => {
        const p = state.purchases.find((x) => x.id === btn.dataset.delPurchase);
        if (!p) return;
        const msgExtra = p.settlement === 'credito'
          ? `\n\nO crédito de ${formatBRL(p.amount)} será estornado da ficha de ${fresh.name}.`
          : (p.transactionId ? `\n\nA saída de ${formatBRL(p.amount)} também será removida do Caixa.` : '');
        if (!confirm(`Excluir o registro "${p.description}"?${msgExtra}`)) return;

        if (p.settlement === 'credito') {
          fresh.credit = Math.max(0, Number(((Number(fresh.credit) || 0) - (Number(p.amount) || 0)).toFixed(2)));
          fresh.updatedAt = Date.now();
          await dbPut('clients', fresh);
          await logCreditMovement({
            clientId: fresh.id,
            type: 'ajuste_manual',
            delta: -(Number(p.amount) || 0),
            balanceAfter: fresh.credit,
            description: `Estorno compra excluída: ${p.description}`,
            refId: p.id
          });
        }
        if (p.transactionId) {
          await dbDelete('transactions', p.transactionId);
          state.transactions = state.transactions.filter((t) => t.id !== p.transactionId);
        }
        await dbDelete('purchases', p.id);
        state.purchases = state.purchases.filter((x) => x.id !== p.id);
        await markChanged();
        if (state.currentView === 'clients') renderClientsView();
        openClientHistoryModal(fresh, 'purchases');
        showToast('Compra excluída e saldo ajustado.');
      };
    });
  }

  function openClientModal(existing = null, onSavedCallback = null) {
    const isEdit = Boolean(existing);
    openModal(`
      <h3 style="margin:0 0 12px;">${isEdit ? 'Editar Cliente' : 'Nova Cliente'}</h3>
      <div class="form-grid">
        <div class="form-group full"><label for="cliName">Nome *</label><input id="cliName" type="text" value="${escapeHtml(existing ? existing.name : '')}" placeholder="Ex: Ana Paula" /></div>
        <div class="form-group full"><label for="cliPhone">WhatsApp</label><input id="cliPhone" type="tel" value="${escapeHtml(existing ? existing.phone : '')}" placeholder="51999999999" /></div>
        <div class="form-group"><label for="cliDebt">Fiado em aberto (R$)</label><input id="cliDebt" type="number" step="0.50" min="0" value="${existing ? Number(existing.debt || 0).toFixed(2) : '0.00'}" /></div>
        <div class="form-group"><label for="cliCredit">🎟️ Crédito / Vale-Troca (R$)</label><input id="cliCredit" type="number" step="0.50" min="0" value="${existing ? Number(existing.credit || 0).toFixed(2) : '0.00'}" /></div>
        <div class="form-group full"><label for="cliNotes">Observações</label><input id="cliNotes" type="text" value="${escapeHtml(existing ? existing.notes : '')}" placeholder="Ex: Paga todo dia 10, veste M..." /></div>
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
        if (!confirm(`Excluir a cliente "${existing.name}"? Os pedidos antigos dela continuarão salvos no histórico com o nome dela.`)) return;
        await dbDelete('clients', existing.id);
        state.clients = state.clients.filter((c) => c.id !== existing.id);
        for (const o of state.orders) {
          if (o.clientId === existing.id) { o.clientId = ''; await dbPut('orders', o); }
        }
        await markChanged(); closeModal(); renderClientsView(); showToast('Cliente excluída.');
      };
    }
    document.getElementById('btnSaveCli').onclick = async () => {
      const name = document.getElementById('cliName').value.trim();
      if (!name) return showToast('Informe o nome da cliente.');
      const phone = document.getElementById('cliPhone').value.trim();
      const debt = Math.max(0, Number(document.getElementById('cliDebt').value) || 0);
      const credit = Math.max(0, Number(document.getElementById('cliCredit').value) || 0);
      const notes = document.getElementById('cliNotes').value.trim();
      const prevCredit = isEdit ? (Number(existing.credit) || 0) : 0;

      const client = isEdit
        ? { ...existing, name, phone, debt: Number(debt.toFixed(2)), credit: Number(credit.toFixed(2)), notes, updatedAt: Date.now() }
        : { id: uid(), name, phone, debt: Number(debt.toFixed(2)), credit: Number(credit.toFixed(2)), notes, createdAt: Date.now(), updatedAt: Date.now() };
      await dbPut('clients', client);
      if (isEdit) { const idx = state.clients.findIndex((x) => x.id === client.id); if (idx >= 0) state.clients[idx] = client; }
      else state.clients.push(client);

      const creditDiff = Number((client.credit - prevCredit).toFixed(2));
      if (Math.abs(creditDiff) >= 0.01) {
        await logCreditMovement({
          clientId: client.id,
          type: creditDiff > 0 ? 'entrada_manual' : 'ajuste_manual',
          delta: creditDiff,
          balanceAfter: client.credit,
          description: isEdit ? 'Ajuste manual de crédito na ficha' : 'Crédito inicial cadastrado'
        });
      }

      await markChanged(); closeModal();
      if (state.currentView === 'clients') renderClientsView();
      if (typeof onSavedCallback === 'function') await onSavedCallback(client);
      showToast('Cliente salva!');
    };
  }

  function openReceiveDebtModal(client) {
    const curDebt = Number(client.debt) || 0;
    openModal(`
      <h3 style="margin:0 0 6px;">💵 Receber Fiado — ${escapeHtml(client.name)}</h3>
      <p class="list-sub" style="margin:0 0 12px;">Saldo devedor atual: <strong>${formatBRL(curDebt)}</strong> (abate automaticamente dos pedidos em aberto)</p>
      <div class="form-grid">
        <div class="form-group"><label for="debtPayAmt">Valor recebido (R$) *</label><input id="debtPayAmt" type="number" step="0.50" min="0.01" max="${curDebt.toFixed(2)}" value="${curDebt.toFixed(2)}" /></div>
        <div class="form-group"><label for="debtPayMethod">Forma de pagamento</label><select id="debtPayMethod"><option value="Pix">Pix</option><option value="Dinheiro">Dinheiro</option><option value="Cartão">Cartão</option></select></div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelDebt" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnConfirmDebt" class="btn btn-blue" style="flex:1;">Confirmar</button>
      </div>
    `);
    document.getElementById('btnCancelDebt').onclick = closeModal;
    document.getElementById('btnConfirmDebt').onclick = () => withLock('btnConfirmDebt', async () => {
      const paid = Number(document.getElementById('debtPayAmt').value);
      if (!paid || paid <= 0) return showToast('Informe um valor válido.');
      const method = document.getElementById('debtPayMethod').value;
      const appliedTotal = Number(paid.toFixed(2));
      client.debt = Math.max(0, Number((curDebt - appliedTotal).toFixed(2)));
      client.updatedAt = Date.now();
      await dbPut('clients', client);

      let remaining = appliedTotal;
      const pendingOrders = state.orders
        .filter((o) => o.clientId === client.id && o.status === 'Finalizado' && getOrderTotals(o).balanceDue > 0.01)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

      for (const ord of pendingOrders) {
        if (remaining <= 0.01) break;
        const ot = getOrderTotals(ord);
        const take = Math.min(ot.balanceDue, remaining);
        ord.paidAmount = Number((ot.paidAmount + take).toFixed(2));
        ord.payments = Array.isArray(ord.payments) ? ord.payments : [];
        ord.payments.push({ method, amount: Number(take.toFixed(2)) });
        if (ord.paidAmount >= ot.total - 0.01) {
          ord.paymentMethod = ord.payments.length > 1 ? ord.payments.map((p) => p.method).join(' + ') : method;
        }
        ord.updatedAt = Date.now();
        await dbPut('orders', ord);
        remaining = Number((remaining - take).toFixed(2));
      }

      const tx = {
        id: uid(), type: 'recebimento_fiado', date: todayISO(), createdAt: Date.now(),
        amount: appliedTotal, paymentMethod: method, clientId: client.id, clientName: client.name,
        description: `Recebimento de fiado — ${client.name}`
      };
      await dbPut('transactions', tx); state.transactions.unshift(tx);
      await markChanged(); closeModal(); renderClientsView(); showToast(`Recebido ${formatBRL(appliedTotal)}!`);
    });
  }

  // =========================================================================
  // 11. ABA CAIXA (DIÁRIO, MENSAL, PERÍODO, LUCRO, CATEGORIAS & GESTÃO ESPAÇO)
  // =========================================================================
  function getFinanceRange() {
    if (state.finPeriodMode === 'day') {
      return { start: state.finDate, end: state.finDate, label: formatDateBR(state.finDate) };
    }
    if (state.finPeriodMode === 'month') {
      const [y, m] = (state.finMonth || todayISO().slice(0, 7)).split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      const label = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
      return {
        start: `${y}-${String(m).padStart(2, '0')}-01`,
        end: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
        label: label.charAt(0).toUpperCase() + label.slice(1)
      };
    }
    return {
      start: state.finStartDate || '2000-01-01',
      end: state.finEndDate || todayISO(),
      label: `${formatDateBR(state.finStartDate)} a ${formatDateBR(state.finEndDate)}`
    };
  }

  function computePeriodMetrics(txs) {
    const salesTxs = txs.filter((t) => t.type === 'venda' || t.type === 'credito_usado');
    const receivedTxs = txs.filter((t) => t.type === 'venda' || t.type === 'recebimento_fiado');
    const cashIn = receivedTxs.filter((t) => t.paymentMethod !== 'Fiado').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const fiadoIn = salesTxs.filter((t) => t.paymentMethod === 'Fiado').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const creditIn = txs.filter((t) => t.type === 'credito_usado').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const totalSalesRevenue = salesTxs.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const totalCost = salesTxs.reduce((s, t) => s + (Number(t.cost) || 0), 0);
    const expenses = txs.filter((t) => t.type === 'despesa').reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const netProfit = totalSalesRevenue - totalCost - expenses;
    const totalPieces = salesTxs.reduce((s, t) => s + (t.piecesCount !== undefined ? Number(t.piecesCount) : 1), 0);

    // Conta vendas distintas (por orderId ou tx avulsa) para Ticket Médio
    const saleKeys = new Set();
    salesTxs.forEach((t) => saleKeys.add(t.orderId || t.id));
    const salesCount = saleKeys.size;
    const avgTicket = salesCount > 0 ? totalSalesRevenue / salesCount : 0;

    // Desempenho por categoria (Roupas / Acessórios / Brinquedos)
    const byCat = { Roupas: { count: 0, revenue: 0 }, Acessórios: { count: 0, revenue: 0 }, Brinquedos: { count: 0, revenue: 0 } };
    salesTxs.forEach((t) => {
      if (t.categoryBreakdown && typeof t.categoryBreakdown === 'object') {
        Object.entries(t.categoryBreakdown).forEach(([cat, obj]) => {
          if (!byCat[cat]) byCat[cat] = { count: 0, revenue: 0 };
          byCat[cat].count += Number(obj.count) || 0;
          byCat[cat].revenue += Number(obj.revenue) || 0;
        });
      } else if (t.itemId) {
        const it = state.items.find((x) => x.id === t.itemId);
        const cat = (it && it.category) || 'Roupas';
        if (!byCat[cat]) byCat[cat] = { count: 0, revenue: 0 };
        byCat[cat].count += 1;
        byCat[cat].revenue += Number(t.amount) || 0;
      }
    });

    const byPay = {};
    txs.filter((t) => t.type === 'venda' || t.type === 'recebimento_fiado' || t.type === 'credito_usado').forEach((t) => {
      const m = t.paymentMethod || 'Pix';
      byPay[m] = (byPay[m] || 0) + (Number(t.amount) || 0);
    });

    return { cashIn, fiadoIn, creditIn, totalSalesRevenue, totalCost, expenses, netProfit, totalPieces, salesCount, avgTicket, byCat, byPay };
  }

  function buildPeriodReportText(rangeLabel, m) {
    const payLines = Object.entries(m.byPay).map(([k, v]) => `• ${k}: ${formatBRL(v)}`);
    return [
      `📊 *Fechamento — ${state.settings.storeName || 'Brechó Charminho'}* (${rangeLabel})`,
      `🛍️ *Vendas:* ${m.salesCount} (${m.totalPieces} peça${m.totalPieces === 1 ? '' : 's'}) · Ticket médio: ${formatBRL(m.avgTicket)}`,
      `💵 *Caixa recebido:* ${formatBRL(m.cashIn)}`,
      `📈 *Lucro real estimado:* ${formatBRL(m.netProfit)}`,
      ...(payLines.length ? ['', '*Formas de pagamento:*', ...payLines] : []),
      ...(m.expenses > 0 ? [`➖ *Despesas/Saídas:* ${formatBRL(m.expenses)}`] : [])
    ].join('\n');
  }

  // Gestão de Espaço e Limpeza de Fotos de Peças Vendidas
  function getPhotosByteEstimate() {
    let totalPhotos = 0;
    let totalBytes = 0;
    let soldPhotos = 0;
    let soldBytes = 0;
    state.items.forEach((it) => {
      const photos = Array.isArray(it.photos) ? it.photos : [];
      photos.forEach((p) => {
        const bytes = Math.round(String(p || '').length * 0.75);
        totalPhotos++; totalBytes += bytes;
        if (it.status === 'Vendido') { soldPhotos++; soldBytes += bytes; }
      });
    });
    return { totalPhotos, totalMB: totalBytes / (1024 * 1024), soldPhotos, soldMB: soldBytes / (1024 * 1024) };
  }

  function getCleanableSoldItems(minDays) {
    return state.items.filter((it) => {
      if (it.status !== 'Vendido' || !Array.isArray(it.photos) || it.photos.length === 0) return false;
      if (minDays === 0) return true;
      return daysSinceTs(it.soldAt || it.updatedAt || it.createdAt, it.createdDate) >= minDays;
    });
  }

  async function renderStoragePanel() {
    const stats = getPhotosByteEstimate();
    let quotaInfo = '';
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est && est.usage !== undefined) {
          const usedMB = (est.usage / (1024 * 1024)).toFixed(1);
          quotaInfo = ` · Uso total do app: ${usedMB} MB`;
        }
      }
    } catch {}

    const badge = document.getElementById('storageUsedBadge');
    if (badge) badge.textContent = `${stats.totalMB.toFixed(1)} MB em fotos`;
    const box = document.getElementById('storageStatsBox');
    if (box) {
      box.innerHTML = `📸 <strong>${stats.totalPhotos} foto(s)</strong> no banco (~${stats.totalMB.toFixed(1)} MB)${quotaInfo}<br />🏷️ Fotos em peças já vendidas: <strong>${stats.soldPhotos}</strong> (~${stats.soldMB.toFixed(1)} MB). Apagar fotos vendidas <strong>não apaga</strong> histórico de vendas, valores ou clientes.`;
    }
    updateCleanPhotosPreview();
  }

  function updateCleanPhotosPreview() {
    const sel = document.getElementById('selCleanSoldDays');
    const prev = document.getElementById('cleanPhotosPreview');
    if (!sel || !prev) return;
    const minDays = Number(sel.value) || 0;
    const targets = getCleanableSoldItems(minDays);
    let photosCount = 0, bytes = 0;
    targets.forEach((it) => (it.photos || []).forEach((p) => { photosCount++; bytes += Math.round(String(p || '').length * 0.75); }));
    prev.textContent = targets.length > 0
      ? `Pronto para limpar: ${photosCount} foto(s) em ${targets.length} peça(s) vendida(s) (~${(bytes / (1024 * 1024)).toFixed(2)} MB a liberar).`
      : 'Nenhuma foto antiga de peça vendida para limpar neste prazo.';
  }

  function renderSettingsLogoPreview() {
    const prev = document.getElementById('setLogoPreview');
    const btnRem = document.getElementById('btnRemoveSetLogo');
    const logo = state.settings.storeLogo || '';
    if (prev) prev.innerHTML = logo ? `<img src="${logo}" alt="Logo" />` : '🏷️';
    if (btnRem) btnRem.classList.toggle('hidden', !logo);
  }

  function renderFinanceView() {
    document.querySelectorAll('#financeSubTabs .subtab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.fintab === state.finTab);
    });
    document.getElementById('subviewFinDay').classList.toggle('hidden', state.finTab !== 'day');
    document.getElementById('subviewFinLedger').classList.toggle('hidden', state.finTab !== 'ledger');
    document.getElementById('subviewFinSettings').classList.toggle('hidden', state.finTab !== 'settings');

    const topBtn = document.getElementById('btnTopAction');
    document.getElementById('topTitle').textContent = state.finTab === 'settings' ? 'Ajustes & Espaço' : 'Caixa & Lucro';
    topBtn.textContent = '+ Lançar';
    topBtn.classList.toggle('hidden', state.finTab === 'settings');

    if (state.finTab === 'day') {
      document.querySelectorAll('#finPeriodModeChips [data-finmode]').forEach((c) => {
        c.classList.toggle('active', c.dataset.finmode === state.finPeriodMode);
      });

      const ctrlEl = document.getElementById('finDateControls');
      if (state.finPeriodMode === 'day') {
        ctrlEl.innerHTML = `
          <div class="form-group" style="margin-bottom:0;"><label for="finDayDate">Dia</label><input id="finDayDate" type="date" value="${escapeHtml(state.finDate)}" /></div>
          <div class="form-group" style="margin-bottom:0; display:flex; align-items:flex-end;"><button id="btnFinToday" type="button" class="btn btn-secondary btn-sm btn-block">Voltar para Hoje</button></div>
        `;
        document.getElementById('finDayDate').onchange = (e) => { if (e.target.value) { state.finDate = e.target.value; renderFinanceView(); } };
        document.getElementById('btnFinToday').onclick = () => { state.finDate = todayISO(); renderFinanceView(); };
      } else if (state.finPeriodMode === 'month') {
        ctrlEl.innerHTML = `
          <div class="form-group full" style="margin-bottom:0;"><label for="finMonthInp">Selecione o mês</label><input id="finMonthInp" type="month" value="${escapeHtml(state.finMonth)}" /></div>
        `;
        document.getElementById('finMonthInp').onchange = (e) => { if (e.target.value) { state.finMonth = e.target.value; renderFinanceView(); } };
      } else {
        ctrlEl.innerHTML = `
          <div class="form-group" style="margin-bottom:0;"><label for="finStartInp">Data inicial</label><input id="finStartInp" type="date" value="${escapeHtml(state.finStartDate)}" /></div>
          <div class="form-group" style="margin-bottom:0;"><label for="finEndInp">Data final</label><input id="finEndInp" type="date" value="${escapeHtml(state.finEndDate)}" /></div>
        `;
        document.getElementById('finStartInp').onchange = (e) => { if (e.target.value) { state.finStartDate = e.target.value; renderFinanceView(); } };
        document.getElementById('finEndInp').onchange = (e) => { if (e.target.value) { state.finEndDate = e.target.value; renderFinanceView(); } };
      }

      const range = getFinanceRange();
      const inRange = state.transactions.filter((t) => t.date >= range.start && t.date <= range.end);
      const m = computePeriodMetrics(inRange);

      document.getElementById('finDaySummaryText').textContent = `${range.label} · ${m.salesCount} venda(s) · ${m.totalPieces} peça(s)`;

      document.getElementById('finPrimaryKpis').innerHTML = `
        <div class="kpi-card"><div class="kpi-val sage">${formatBRL(m.cashIn)}</div><div class="kpi-lbl">Caixa recebido</div></div>
        <div class="kpi-card"><div class="kpi-val ${m.netProfit >= 0 ? 'blue' : 'danger'}">${formatBRL(m.netProfit)}</div><div class="kpi-lbl">Lucro real</div></div>
        <div class="kpi-card"><div class="kpi-val">${formatBRL(m.avgTicket)}</div><div class="kpi-lbl">Ticket médio</div></div>
      `;

      document.getElementById('finSecondaryKpis').innerHTML = `
        <div class="kpi-card"><div class="kpi-val blue">${m.totalPieces}</div><div class="kpi-lbl">Peças vendidas</div></div>
        <div class="kpi-card"><div class="kpi-val amber">${formatBRL(m.fiadoIn)}</div><div class="kpi-lbl">No fiado</div></div>
        <div class="kpi-card"><div class="kpi-val danger">${formatBRL(m.expenses)}</div><div class="kpi-lbl">Saídas / Desp.</div></div>
      `;

      // Desempenho por Categoria
      const catEl = document.getElementById('finCategoryPerf');
      const catEntries = Object.entries(m.byCat).filter(([, v]) => v.count > 0 || v.revenue > 0).sort((a, b) => b[1].revenue - a[1].revenue);
      const maxCatRev = Math.max(1, ...catEntries.map(([, v]) => v.revenue));
      catEl.innerHTML = catEntries.length === 0
        ? '<div class="list-sub">Sem vendas por categoria neste período.</div>'
        : catEntries.map(([cat, obj]) => {
            const pct = Math.max(6, Math.round((obj.revenue / maxCatRev) * 100));
            return `
              <div class="bar-row">
                <div class="bar-header"><span>${getCategoryEmoji(cat)} <strong>${escapeHtml(cat)}</strong> (${obj.count} peça${obj.count === 1 ? '' : 's'})</span><strong>${formatBRL(obj.revenue)}</strong></div>
                <div class="bar-track"><div class="bar-fill" style="width:${pct}%;"></div></div>
              </div>
            `;
          }).join('');

      // Formas de Pagamento
      const payEntries = Object.entries(m.byPay);
      document.getElementById('finPaymentBreakdown').innerHTML = payEntries.length === 0
        ? '<div class="list-sub">Sem movimentações neste período.</div>'
        : payEntries.map(([k, v]) => `<div class="list-row"><div class="list-title">${escapeHtml(k)}</div><strong>${formatBRL(v)}</strong></div>`).join('');

      // Lista de movimentações
      const salesEl = document.getElementById('finDaySalesList');
      salesEl.innerHTML = inRange.length === 0
        ? '<div class="list-sub">Nenhum lançamento neste período.</div>'
        : inRange.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((t) => {
            const isOut = t.type === 'despesa';
            const hasOrder = Boolean(t.orderId && state.orders.some((o) => o.id === t.orderId));
            return `
              <div class="list-row">
                <div class="list-info">
                  <div class="list-title">${escapeHtml(t.description)}</div>
                  <div class="list-sub">${formatDateBR(t.date)} · ${escapeHtml(t.paymentMethod || 'Pix')}${t.clientName ? ` · ${escapeHtml(t.clientName)}` : ''}</div>
                </div>
                <div class="list-right">
                  <strong style="color:${isOut ? 'var(--danger)' : 'var(--blue-dark)'};">${isOut ? '−' : '+'}${formatBRL(t.amount)}</strong>
                  ${hasOrder ? `<button type="button" class="btn btn-secondary btn-xs" data-tx-rec58="${escapeHtml(t.orderId)}" title="Recibo 58mm">🧾</button>` : ''}
                </div>
              </div>
            `;
          }).join('');
      salesEl.querySelectorAll('[data-tx-rec58]').forEach((btn) => {
        btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.txRec58); if (ord) openReceipt58Modal(ord); };
      });
    } else if (state.finTab === 'ledger') {
      const sorted = [...state.transactions].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      document.getElementById('finLedgerCount').textContent = `${sorted.length} registro(s)`;
      const ledgerEl = document.getElementById('finLedgerList');
      ledgerEl.innerHTML = sorted.length === 0
        ? '<div class="list-sub">Nenhuma movimentação registrada ainda.</div>'
        : sorted.map((t) => {
            const isOut = t.type === 'despesa';
            const hasOrder = Boolean(t.orderId && state.orders.some((o) => o.id === t.orderId));
            return `
              <div class="list-row">
                <div class="list-info">
                  <div class="list-title">${escapeHtml(t.description)}</div>
                  <div class="list-sub">${formatDateBR(t.date)} · ${escapeHtml(t.paymentMethod || 'Pix')}${t.clientName ? ` · ${escapeHtml(t.clientName)}` : ''}</div>
                </div>
                <div class="list-right">
                  <strong style="color:${isOut ? 'var(--danger)' : 'var(--blue-dark)'};">${isOut ? '−' : '+'}${formatBRL(t.amount)}</strong>
                  ${hasOrder ? `<button type="button" class="btn btn-secondary btn-xs" data-tx-rec58="${escapeHtml(t.orderId)}">🧾</button>` : ''}
                  <button type="button" class="btn btn-danger btn-xs" data-del-tx="${escapeHtml(t.id)}">✕</button>
                </div>
              </div>
            `;
          }).join('');
      ledgerEl.querySelectorAll('[data-tx-rec58]').forEach((btn) => {
        btn.onclick = () => { const ord = state.orders.find((o) => o.id === btn.dataset.txRec58); if (ord) openReceipt58Modal(ord); };
      });
      ledgerEl.querySelectorAll('[data-del-tx]').forEach((btn) => {
        btn.onclick = async () => {
          const tx = state.transactions.find((x) => x.id === btn.dataset.delTx);
          if (!tx || !confirm(`Excluir "${tx.description}" (${formatBRL(tx.amount)})?`)) return;
          if (tx.orderId && (tx.type === 'venda' || tx.type === 'recebimento_fiado' || tx.type === 'credito_usado') && tx.paymentMethod !== 'Fiado') {
            const ord = state.orders.find((o) => o.id === tx.orderId);
            if (ord) {
              ord.paidAmount = Math.max(0, Number(((Number(ord.paidAmount) || 0) - (Number(tx.amount) || 0)).toFixed(2)));
              await dbPut('orders', ord);
            }
          }
          if (tx.clientId && tx.type === 'recebimento_fiado') {
            const cli = state.clients.find((c) => c.id === tx.clientId);
            if (cli) { cli.debt = Number(((Number(cli.debt) || 0) + (Number(tx.amount) || 0)).toFixed(2)); await dbPut('clients', cli); }
          }
          await dbDelete('transactions', tx.id);
          state.transactions = state.transactions.filter((x) => x.id !== tx.id);
          await markChanged(); renderFinanceView(); showToast('Lançamento removido.');
        };
      });
    } else if (state.finTab === 'settings') {
      document.getElementById('setStoreName').value = state.settings.storeName || '';
      document.getElementById('setStoreContact').value = state.settings.storeContact || '';
      document.getElementById('setPixKey').value = state.settings.pixKey || '';
      document.getElementById('setCaptionFooter').value = state.settings.captionFooter || '';
      renderSettingsLogoPreview();
      renderStoragePanel();
      const pInfo = document.getElementById('storagePersistInfo');
      if (pInfo) {
        pInfo.innerHTML = storagePersisted === true
          ? '🛡️ <strong>Proteção offline ativa:</strong> este aparelho protege seus dados contra limpeza automática de cache.'
          : '💾 <strong>Banco local IndexedDB ativo:</strong> instale na tela inicial e faça backups periódicos.';
      }
      document.getElementById('lastBackupInfo').textContent = state.settings.lastBackupAt
        ? `Último backup: ${formatDateTime(state.settings.lastBackupAt)} · Alterações: ${state.settings.changesSinceBackup || 0}`
        : `Nenhum backup realizado ainda · Alterações: ${state.settings.changesSinceBackup || 0}`;
    }
  }

  function openManualTxModal() {
    openModal(`
      <h3 style="margin:0 0 12px;">Novo Lançamento no Caixa</h3>
      <div class="form-grid">
        <div class="form-group"><label for="mTxType">Tipo</label><select id="mTxType"><option value="venda">Entrada / Venda avulsa</option><option value="despesa">Saída / Despesa</option></select></div>
        <div class="form-group"><label for="mTxAmount">Valor (R$) *</label><input id="mTxAmount" type="number" step="0.50" min="0.01" placeholder="0,00" /></div>
        <div class="form-group full"><label for="mTxDesc">Descrição *</label><input id="mTxDesc" type="text" placeholder="Ex: Sacolas, Frete, Compra de lote..." /></div>
        <div class="form-group"><label for="mTxMethod">Pagamento</label><select id="mTxMethod"><option value="Pix">Pix</option><option value="Dinheiro">Dinheiro</option><option value="Cartão">Cartão</option></select></div>
        <div class="form-group"><label for="mTxDate">Data</label><input id="mTxDate" type="date" value="${escapeHtml(state.finDate || todayISO())}" /></div>
      </div>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button id="btnCancelMTx" class="btn btn-secondary" style="flex:1;">Cancelar</button>
        <button id="btnSaveMTx" class="btn btn-primary" style="flex:1;">Salvar</button>
      </div>
    `);
    document.getElementById('btnCancelMTx').onclick = closeModal;
    document.getElementById('btnSaveMTx').onclick = async () => {
      const type = document.getElementById('mTxType').value;
      const amount = Number(document.getElementById('mTxAmount').value);
      const description = document.getElementById('mTxDesc').value.trim();
      if (!amount || amount <= 0 || !description) return showToast('Informe valor e descrição.');
      const tx = {
        id: uid(), type, date: document.getElementById('mTxDate').value || todayISO(), createdAt: Date.now(),
        amount: Number(amount.toFixed(2)), paymentMethod: document.getElementById('mTxMethod').value,
        piecesCount: type === 'venda' ? 1 : 0, description
      };
      await dbPut('transactions', tx); state.transactions.unshift(tx);
      await markChanged(); closeModal(); renderFinanceView(); showToast('Lançamento salvo!');
    };
  }

  // =========================================================================
  // 12. BACKUP (LEVE SEM FOTOS & COMPLETO COM FOTOS) + CSV
  // =========================================================================
  function createBackupPayload(includePhotos = true) {
    const itemsPayload = includePhotos
      ? state.items
      : state.items.map((it) => ({ ...it, photos: [] }));
    return {
      app: 'brecho_gestao_pwa', version: APP_VERSION, lightBackup: !includePhotos,
      exportedAt: new Date().toISOString(),
      settings: state.settings, items: itemsPayload, orders: state.orders,
      clients: state.clients, purchases: state.purchases, creditLogs: state.creditLogs, transactions: state.transactions
    };
  }

  async function recordBackupDone() {
    state.settings.lastBackupAt = Date.now();
    state.settings.changesSinceBackup = 0;
    await dbPut('settings', state.settings);
    state.bannerDismissed = false;
    updateBackupBanner();
    if (state.currentView === 'finance' && state.finTab === 'settings') renderFinanceView();
  }

  function downloadFile(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportBackupJson(includePhotos = true) {
    const json = JSON.stringify(createBackupPayload(includePhotos), null, 2);
    const suffix = includePhotos ? '' : '-leve';
    downloadFile(json, `backup-brecho${suffix}-${todayISO()}.json`, 'application/json');
    await recordBackupDone();
    showToast(includePhotos ? 'Backup completo baixado!' : 'Backup leve baixado!');
  }

  async function shareBackupJson(includePhotos = true) {
    const json = JSON.stringify(createBackupPayload(includePhotos), null, 2);
    const suffix = includePhotos ? '' : '-leve';
    const filename = `backup-brecho${suffix}-${todayISO()}.json`;
    const file = new File([json], filename, { type: 'application/json' });
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ title: filename, files: [file] });
        await recordBackupDone(); showToast('Backup compartilhado!'); return;
      } catch (err) { if (err && err.name === 'AbortError') return; }
    }
    await exportBackupJson(includePhotos);
  }

  async function importBackupJson(file) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.items) || !Array.isArray(data.transactions)) {
        return showToast('Arquivo de backup inválido.');
      }
      if (!confirm(`Restaurar backup com ${data.items.length} item(ns), ${(data.orders || []).length} pedido(s) e ${data.transactions.length} lançamento(s)?`)) return;

      // Se for Backup Leve (sem fotos), oferece preservar fotos locais existentes!
      let preservePhotosMap = null;
      if (data.lightBackup) {
        const localWithPhotos = state.items.filter((x) => Array.isArray(x.photos) && x.photos.length > 0);
        if (localWithPhotos.length > 0 && confirm(`Este é um Backup Leve (sem fotos). Deseja manter as fotos já salvas neste aparelho para ${localWithPhotos.length} peça(s)?`)) {
          preservePhotosMap = new Map(localWithPhotos.map((x) => [x.id, x.photos]));
        }
      }

      const restoredItems = data.items.map((it) => {
        if (preservePhotosMap && (!Array.isArray(it.photos) || it.photos.length === 0) && preservePhotosMap.has(it.id)) {
          return { ...it, photos: preservePhotosMap.get(it.id) };
        }
        return it;
      });

      await dbClear('items'); await dbClear('orders'); await dbClear('clients'); await dbClear('purchases'); await dbClear('credit_logs'); await dbClear('transactions'); await dbClear('settings');
      for (const it of restoredItems) await dbPut('items', it);
      for (const o of (data.orders || [])) await dbPut('orders', o);
      for (const c of (data.clients || [])) await dbPut('clients', c);
      for (const p of (data.purchases || [])) await dbPut('purchases', p);
      for (const lg of (data.creditLogs || [])) await dbPut('credit_logs', lg);
      for (const t of data.transactions) await dbPut('transactions', t);
      const merged = { ...DEFAULT_SETTINGS, ...(data.settings || {}), key: 'brecho_defaults', lastBackupAt: Date.now(), changesSinceBackup: 0 };
      await dbPut('settings', merged);
      state.items = restoredItems; state.orders = data.orders || []; state.clients = data.clients || []; state.purchases = data.purchases || []; state.creditLogs = data.creditLogs || []; state.transactions = data.transactions; state.settings = merged;
      applyTheme(state.settings.darkMode); applyBrandHeader(); switchView(state.currentView);
      showToast('Backup restaurado com sucesso!');
    } catch { showToast('Falha ao ler o arquivo de backup.'); }
  }

  function exportSalesCsv() {
    const header = ['Data', 'Tipo', 'Codigo', 'Descricao', 'Pagamento', 'Cliente', 'Valor'];
    const rows = state.transactions.map((t) => [
      t.date || '', t.type || '', t.itemCode || '', String(t.description || '').replace(/;/g, ','),
      t.paymentMethod || '', String(t.clientName || '').replace(/;/g, ','),
      String((Number(t.amount) || 0).toFixed(2)).replace('.', ',')
    ]);
    downloadFile('\uFEFF' + [header, ...rows].map((r) => r.join(';')).join('\n'), `vendas-brecho-${todayISO()}.csv`, 'text/csv;charset=utf-8;');
    showToast('Planilha de vendas (.csv) exportada!');
  }

  function exportStockCsv() {
    const header = ['Codigo', 'Nome', 'Categoria', 'Publico', 'Tamanho', 'Estado', 'Qtd', 'Status', 'Custo', 'Preco', 'DataCadastro'];
    const rows = state.items.map((it) => [
      it.code || '', String(it.name || '').replace(/;/g, ','), it.category || '', it.audience || '',
      it.size || '', it.condition || '', String(Math.max(1, Number(it.qty) || 1)), it.status || '',
      String((Number(it.cost) || 0).toFixed(2)).replace('.', ','),
      String((Number(it.price) || 0).toFixed(2)).replace('.', ','),
      it.createdDate || ''
    ]);
    downloadFile('\uFEFF' + [header, ...rows].map((r) => r.join(';')).join('\n'), `estoque-brecho-${todayISO()}.csv`, 'text/csv;charset=utf-8;');
    showToast('Planilha de estoque (.csv) exportada!');
  }

  // =========================================================================
  // 13. TEMA, EVENTOS & INICIALIZAÇÃO
  // =========================================================================
  function applyTheme(isDark) {
    const dark = Boolean(isDark);
    if (dark) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    try { localStorage.setItem('brecho_dark_mode', dark ? '1' : '0'); } catch {}
    const btn = document.getElementById('btnThemeToggle');
    if (btn) btn.textContent = dark ? '☀️' : '🌙';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#17141E' : '#D95C8E');
  }

  function bindEvents() {
    document.querySelectorAll('#bottomNav .nav-btn').forEach((btn) => { btn.onclick = () => switchView(btn.dataset.nav); });
    document.getElementById('btnOpenQrScanner').onclick = () => openQrScannerModal('consult');

    document.getElementById('btnThemeToggle').onclick = async () => {
      state.settings.darkMode = !state.settings.darkMode;
      applyTheme(state.settings.darkMode);
      await dbPut('settings', state.settings);
    };

    document.getElementById('btnTopAction').onclick = () => {
      if (state.currentView === 'stock') switchView('launch');
      else if (state.currentView === 'orders') openCreateOrderModal([]);
      else if (state.currentView === 'clients') openClientModal(null);
      else if (state.currentView === 'finance') openManualTxModal();
    };

    document.getElementById('btnBannerBackup').onclick = () => { state.finTab = 'settings'; switchView('finance'); };
    document.getElementById('btnBannerDismiss').onclick = () => { state.bannerDismissed = true; updateBackupBanner(); };

    // Lançamento
    ['launchName', 'launchPrice', 'launchSize', 'launchCategory', 'launchAudience', 'launchCondition', 'launchQty', 'launchDetails', 'launchCost'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => { refreshLaunchCaption(); saveLaunchDraft(); });
        el.addEventListener('change', () => { refreshLaunchCaption(); saveLaunchDraft(); });
      }
    });
    document.getElementById('btnOpenInAppCamera').onclick = () => openInAppCameraModal('environment');
    document.getElementById('chkLaunchFromClient').onchange = () => { populateLaunchClientSelect(); updateLaunchClientBuyUI(); };
    document.getElementById('launchSourceClientId').onchange = updateLaunchClientBuyUI;
    document.getElementById('launchBuySettlement').onchange = updateLaunchClientBuyUI;
    document.getElementById('launchCost').addEventListener('input', updateLaunchClientBuyUI);
    document.getElementById('launchQty').addEventListener('input', updateLaunchClientBuyUI);
    document.getElementById('btnLaunchQuickAddClient').onclick = () => {
      openClientModal(null, (created) => {
        document.getElementById('chkLaunchFromClient').checked = true;
        populateLaunchClientSelect(created.id);
      });
    };
    document.getElementById('btnLaunchClientCreditRec').onclick = () => {
      const cli = state.clients.find((c) => c.id === document.getElementById('launchSourceClientId').value);
      if (cli) openCreditReceipt58Modal(cli);
    };
    document.getElementById('launchGalleryInput').onchange = async (e) => { await handleLaunchPhotoFiles(e.target.files); e.target.value = ''; };
    document.getElementById('btnLaunchShareAndStock').onclick = () => withLock('btnLaunchShareAndStock', async () => {
      const caption = document.getElementById('launchCaptionPreview').value.trim();
      const saved = await saveLaunchedItemToStock(caption);
      if (!saved) return;
      clearLaunchForm(true); renderLaunchView(); await shareItemToNetworks(saved, caption);
    });
    document.getElementById('btnLaunchOnlyStock').onclick = () => withLock('btnLaunchOnlyStock', async () => {
      const caption = document.getElementById('launchCaptionPreview').value.trim();
      const saved = await saveLaunchedItemToStock(caption);
      if (!saved) return;
      clearLaunchForm(true); renderLaunchView(); showToast(`${saved.code} salvo no estoque!`);
    });
    document.getElementById('btnLaunchClear').onclick = () => { clearLaunchForm(false); showToast('Campos limpos.'); };

    // Etiquetas, Catálogo & Bazar
    document.getElementById('btnOpenTodayTags').onclick = () => openTagsHubModal('day');
    document.getElementById('btnOpenTagsHub').onclick = () => openTagsHubModal('batch');
    document.getElementById('btnOpenCatalogShare').onclick = () => openCatalogShareModal();
    document.getElementById('btnOpenBazarModal').onclick = () => openBazarModal(30);

    // Estoque
    document.getElementById('stockSearchInput').oninput = (e) => { state.stockSearch = e.target.value; renderStockView(); };
    document.getElementById('stockCategoryChips').onclick = (e) => {
      const chip = e.target.closest('[data-scat]'); if (!chip) return;
      state.stockCategory = chip.dataset.scat; renderStockView();
    };
    document.getElementById('stockStatusChips').onclick = (e) => {
      const chip = e.target.closest('[data-sstatus]'); if (!chip) return;
      state.stockStatus = chip.dataset.sstatus; renderStockView();
    };

    // Pedidos
    document.getElementById('btnOrdersOpenPdv').onclick = () => openQrScannerModal('pdv');
    document.getElementById('btnOrdersCreateNew').onclick = () => openCreateOrderModal([]);
    document.getElementById('orderSearchInput').oninput = (e) => { state.orderSearch = e.target.value; renderOrdersView(); };
    document.getElementById('orderStatusChips').onclick = (e) => {
      const chip = e.target.closest('[data-ostatus]'); if (!chip) return;
      state.orderStatus = chip.dataset.ostatus; renderOrdersView();
    };

    // Clientes
    document.getElementById('clientSearchInput').oninput = (e) => { state.clientSearch = e.target.value; renderClientsView(); };

    // Caixa & Ajustes
    document.querySelectorAll('#financeSubTabs .subtab').forEach((btn) => {
      btn.onclick = () => { state.finTab = btn.dataset.fintab; switchView('finance'); };
    });
    document.getElementById('finPeriodModeChips').onclick = (e) => {
      const c = e.target.closest('[data-finmode]'); if (!c) return;
      state.finPeriodMode = c.dataset.finmode; renderFinanceView();
    };
    document.getElementById('btnCopyDayReport').onclick = async () => {
      const range = getFinanceRange();
      const inRange = state.transactions.filter((t) => t.date >= range.start && t.date <= range.end);
      const txt = buildPeriodReportText(range.label, computePeriodMetrics(inRange));
      try { await navigator.clipboard.writeText(txt); showToast('Resumo copiado!'); }
      catch {
        openModal(`<h3 style="margin:0 0 10px;">Resumo</h3><textarea style="width:100%;min-height:160px;">${escapeHtml(txt)}</textarea><button id="btnCloseRep" class="btn btn-primary btn-block" style="margin-top:10px;">Fechar</button>`);
        document.getElementById('btnCloseRep').onclick = closeModal;
      }
    };

    document.getElementById('setLogoFile').onchange = async (e) => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      try {
        showToast('Preparando logo...');
        state.settings.storeLogo = await compressLogoImage(f, 360);
        await dbPut('settings', state.settings); await markChanged();
        renderSettingsLogoPreview(); applyBrandHeader(); showToast('Logo salvo!');
      } catch { showToast('Erro ao carregar logo.'); }
    };
    document.getElementById('btnRemoveSetLogo').onclick = async () => {
      state.settings.storeLogo = ''; await dbPut('settings', state.settings); await markChanged();
      renderSettingsLogoPreview(); applyBrandHeader(); showToast('Logo removido.');
    };
    document.getElementById('btnSaveSettings').onclick = async () => {
      state.settings.storeName = document.getElementById('setStoreName').value.trim() || 'Brechó Charminho';
      state.settings.storeContact = document.getElementById('setStoreContact').value.trim();
      state.settings.pixKey = document.getElementById('setPixKey').value.trim();
      state.settings.captionFooter = document.getElementById('setCaptionFooter').value.trim();
      await dbPut('settings', state.settings); await markChanged();
      applyBrandHeader(); refreshLaunchCaption(); showToast('Configurações salvas!');
    };

    // Gestão de espaço & limpeza de fotos
    document.getElementById('selCleanSoldDays').onchange = updateCleanPhotosPreview;
    document.getElementById('btnCleanSoldPhotos').onclick = async () => {
      const minDays = Number(document.getElementById('selCleanSoldDays').value) || 0;
      const targets = getCleanableSoldItems(minDays);
      if (targets.length === 0) return showToast('Nenhuma foto para limpar neste prazo.');
      let photosCount = 0;
      targets.forEach((it) => { photosCount += (it.photos || []).length; });
      if (!confirm(`Remover ${photosCount} foto(s) de ${targets.length} peça(s) já vendida(s)? O histórico de vendas, valores e clientes será mantido 100% intacto.`)) return;
      for (const it of targets) {
        it.photos = [];
        it.updatedAt = Date.now();
        await dbPut('items', it);
      }
      await markChanged();
      renderStoragePanel();
      showToast(`${photosCount} foto(s) removida(s) e espaço liberado!`);
    };

    document.getElementById('btnShareLightBackup').onclick = () => shareBackupJson(false);
    document.getElementById('btnShareBackup').onclick = () => shareBackupJson(true);
    document.getElementById('btnExportBackup').onclick = () => exportBackupJson(true);
    document.getElementById('importBackupInput').onchange = async (e) => {
      const f = e.target.files[0]; e.target.value = ''; if (f) await importBackupJson(f);
    };
    document.getElementById('btnExportCsvSales').onclick = exportSalesCsv;
    document.getElementById('btnExportCsvStock').onclick = exportStockCsv;

    document.getElementById('btnForceUpdateApp').onclick = async () => {
      if (!confirm('Atualizar arquivos do app sem apagar seus dados salvos?')) return;
      if ('caches' in window) { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); }
      const base = window.location.href.split('?')[0].split('#')[0];
      window.location.replace(`${base}?v=${APP_VERSION}_${Date.now()}`);
    };

    document.getElementById('modalBackdrop').onclick = (e) => { if (e.target.id === 'modalBackdrop') closeModal(); };
  }

  async function init() {
    await openDB();
    await requestPersistentStorage();
    const [items, orders, clients, purchases, creditLogs, transactions, settingsList] = await Promise.all([
      dbGetAll('items'), dbGetAll('orders'), dbGetAll('clients'), dbGetAll('purchases'), dbGetAll('credit_logs'), dbGetAll('transactions'), dbGetAll('settings')
    ]);
    state.items = items; state.orders = orders; state.clients = clients; state.purchases = purchases; state.creditLogs = creditLogs; state.transactions = transactions;
    const saved = settingsList.find((s) => s.key === 'brecho_defaults');
    if (saved) state.settings = { ...DEFAULT_SETTINGS, ...saved };
    applyTheme(state.settings.darkMode);
    applyBrandHeader();
    bindEvents();
    restoreLaunchDraft();
    switchView('launch');
  }

  init().catch((err) => { console.error(err); showToast('Erro ao iniciar o aplicativo.'); });
})();
