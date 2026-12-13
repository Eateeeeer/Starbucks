(function () {
  'use strict';

  /**
   * 數據狀態
   * 每張圖片以唯一 id 追蹤，嚴格保持輸入順序，永不自動去重。
   * status: 'pending' | 'processing' | 'success' | 'failed'
   */
  const state = {
    items: [],
    nextId: 1,
    pasteCounter: 1,
    isProcessing: false,
    runToken: 0
  };

  // DOM 引用
  const els = {
    dropZone: document.getElementById('dropZone'),
    fileInput: document.getElementById('fileInput'),
    selectFilesBtn: document.getElementById('selectFilesBtn'),
    pasteBtn: document.getElementById('pasteBtn'),
    startBtn: document.getElementById('startBtn'),
    startBtnText: document.getElementById('startBtnText'),
    retryBtn: document.getElementById('retryBtn'),
    copyAllTopBtn: document.getElementById('copyAllTopBtn'),
    copyAllBtn: document.getElementById('copyAllBtn'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    statTotal: document.getElementById('statTotal'),
    statProcessed: document.getElementById('statProcessed'),
    statSuccess: document.getElementById('statSuccess'),
    statFailed: document.getElementById('statFailed'),
    progressBar: document.getElementById('progressBar'),
    progressFill: document.getElementById('progressFill'),
    progressPercent: document.getElementById('progressPercent'),
    imageListCount: document.getElementById('imageListCount'),
    resultListCount: document.getElementById('resultListCount'),
    imageList: document.getElementById('imageList'),
    resultList: document.getElementById('resultList'),
    previewModal: document.getElementById('previewModal'),
    previewBackdrop: document.getElementById('previewBackdrop'),
    previewTitle: document.getElementById('previewTitle'),
    previewImg: document.getElementById('previewImg'),
    previewCloseBtn: document.getElementById('previewCloseBtn'),
    toastContainer: document.getElementById('toastContainer')
  };

  // 可選的本地原生 BarcodeDetector（僅作為 jsQR 之後的輔助回退）
  let nativeDetector = null;
  if (typeof window.BarcodeDetector === 'function') {
    try {
      nativeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch (_) {
      nativeDetector = null;
    }
  }

  /**
   * 驗證是否符合星巴克二維碼格式：
   * 以 7310 開頭，包含數字、等號及後續非空白字符（例如 7310182930192123734=BDA5D2A296574400）
   * 不對原始字符串做任何修改、截斷或重新編碼。
   */
  function isValidStarbucksCode(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    return /^7310\d+=\S+$/.test(raw);
  }

  /**
   * 顯示輕量 Toast 提示
   */
  function showToast(message, type) {
    const toast = document.createElement('div');
    toast.className = 'toast' + (type ? ' toast-' + type : '');
    toast.textContent = message;
    els.toastContainer.appendChild(toast);

    requestAnimationFrame(function () {
      toast.classList.add('show');
    });

    setTimeout(function () {
      toast.classList.remove('show');
      setTimeout(function () {
        if (toast.parentNode) {
          toast.parentNode.removeChild(toast);
        }
      }, 220);
    }, 2800);
  }

  /**
   * 複製文本到系統剪貼板（Clipboard API + execCommand 離線兼容回退）
   */
  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        // 繼續嘗試回退方案
      }
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);

    const selection = document.getSelection();
    const prevRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }

    document.body.removeChild(textarea);
    if (prevRange && selection) {
      selection.removeAllRanges();
      selection.addRange(prevRange);
    }

    return ok;
  }

  /**
   * 將圖片 File/Blob 追加到待識別列表（不覆蓋已有圖片）
   */
  function addImageFiles(fileList, source) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    let addedCount = 0;
    let skippedCount = 0;

    for (const file of files) {
      if (!file || (file.type && !file.type.startsWith('image/'))) {
        skippedCount++;
        continue;
      }

      const objectUrl = URL.createObjectURL(file);
      const displayName =
        file.name && file.name.trim()
          ? file.name
          : (source === 'paste' ? '剪貼板圖片 #' + state.pasteCounter++ : '圖片 #' + state.nextId);

      state.items.push({
        id: state.nextId++,
        file: file,
        name: displayName,
        url: objectUrl,
        status: 'pending',
        code: '',
        error: ''
      });
      addedCount++;
    }

    renderAll();

    if (addedCount > 0) {
      showToast('已添加 ' + addedCount + ' 張圖片，點擊「開始識別」進行處理');
    }
    if (skippedCount > 0) {
      showToast('已忽略 ' + skippedCount + ' 個非圖片文件', 'warning');
    }
  }

  /**
   * 讀取圖片為 HTMLImageElement
   */
  function loadImageElement(url) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.onload = function () {
        resolve(img);
      };
      img.onerror = function () {
        reject(new Error('圖片無法加載或格式已損壞'));
      };
      img.src = url;
    });
  }

  /**
   * 將圖片繪製到指定尺寸的離屏 Canvas（填充白色背景以正確處理透明 PNG）
   */
  function drawToCanvas(img, targetWidth, targetHeight, smoothing) {
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = smoothing !== false;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
    return { canvas: canvas, ctx: ctx };
  }

  /**
   * 單次 jsQR 解碼嘗試
   */
  function tryJsQR(imageData) {
    if (typeof window.jsQR !== 'function') {
      throw new Error('本地二維碼識別庫 jsQR 未正確加載');
    }
    const result = window.jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'attemptBoth'
    });
    return result && typeof result.data === 'string' && result.data.length > 0 ? result.data : null;
  }

  /**
   * 對像素數據進行增強對比度與二值化處理（提升低對比度截圖識別率）
   */
  function createHighContrastImageData(ctx, width, height) {
    const src = ctx.getImageData(0, 0, width, height);
    const data = new Uint8ClampedArray(src.data);
    let sum = 0;
    const pixelCount = width * height;

    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      sum += gray;
      data[i] = data[i + 1] = data[i + 2] = gray;
    }

    const threshold = (sum / pixelCount) * 0.92;
    for (let i = 0; i < data.length; i += 4) {
      const v = data[i] > threshold ? 255 : 0;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }

    return new ImageData(data, width, height);
  }

  /**
   * 多階段本地二維碼識別（每張圖片只識別單個星巴克二維碼）
   */
  async function decodeSingleImage(item) {
    const img = await loadImageElement(item.url);
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;

    if (!natW || !natH) {
      throw new Error('無效的圖片尺寸');
    }

    // 階段 1：標準尺寸（最大邊限制 1600px，兼顧清晰度與內存）
    const maxDim1 = 1600;
    const scale1 = Math.min(1, maxDim1 / Math.max(natW, natH));
    const w1 = Math.max(1, Math.round(natW * scale1));
    const h1 = Math.max(1, Math.round(natH * scale1));
    const pass1 = drawToCanvas(img, w1, h1, true);
    let raw = tryJsQR(pass1.ctx.getImageData(0, 0, w1, h1));
    if (raw !== null) return raw;

    // 階段 2：高解析度截圖降採樣至 800px（消除摩爾紋或噪點）
    if (Math.max(w1, h1) > 850) {
      const scale2 = 800 / Math.max(natW, natH);
      const w2 = Math.max(1, Math.round(natW * scale2));
      const h2 = Math.max(1, Math.round(natH * scale2));
      const pass2 = drawToCanvas(img, w2, h2, true);
      raw = tryJsQR(pass2.ctx.getImageData(0, 0, w2, h2));
      if (raw !== null) return raw;
    }

    // 階段 3：低解析度小圖放大 2 倍（不平滑插值，保持二維碼模塊銳利）
    if (Math.max(natW, natH) < 500) {
      const w3 = natW * 2;
      const h3 = natH * 2;
      const pass3 = drawToCanvas(img, w3, h3, false);
      raw = tryJsQR(pass3.ctx.getImageData(0, 0, w3, h3));
      if (raw !== null) return raw;
    }

    // 階段 4：灰度增強二值化
    const hcData = createHighContrastImageData(pass1.ctx, w1, h1);
    raw = tryJsQR(hcData);
    if (raw !== null) return raw;

    // 階段 5：瀏覽器原生 BarcodeDetector 本地回退（若支援）
    if (nativeDetector) {
      try {
        const detected = await nativeDetector.detect(pass1.canvas);
        if (detected && detected.length > 0 && typeof detected[0].rawValue === 'string' && detected[0].rawValue.length > 0) {
          return detected[0].rawValue;
        }
      } catch (_) {
        // 忽略原生檢測異常
      }
    }

    return null;
  }

  /**
   * 讓出主線程一幀，保持進度條和頁面交互流暢
   */
  function yieldToUI() {
    return new Promise(function (resolve) {
      setTimeout(resolve, 0);
    });
  }

  /**
   * 批量處理指定狀態的圖片（'pending' 或 'failed'）
   * 嚴格按列表輸入順序逐張處理，單張失敗不影響後續圖片。
   */
  async function processByStatus(targetStatus) {
    if (state.isProcessing) return;

    const targetIds = state.items
      .filter(function (item) {
        return item.status === targetStatus;
      })
      .map(function (item) {
        return item.id;
      });

    if (targetIds.length === 0) {
      showToast(targetStatus === 'failed' ? '沒有需要重新識別的失敗圖片' : '沒有待識別的圖片', 'warning');
      return;
    }

    state.isProcessing = true;
    const currentToken = ++state.runToken;
    renderAll();

    let batchSuccess = 0;
    let batchFailed = 0;

    for (const id of targetIds) {
      if (state.runToken !== currentToken) {
        return; // 用戶執行了清空全部
      }

      const item = state.items.find(function (it) {
        return it.id === id;
      });
      if (!item) {
        continue; // 該圖片在處理過程中被用戶單獨刪除
      }

      item.status = 'processing';
      item.code = '';
      item.error = '';
      renderAll();
      await yieldToUI();

      try {
        const rawCode = await decodeSingleImage(item);

        // 異步完成後再次確認項目仍存在且未被清空
        if (state.runToken !== currentToken) return;
        const stillExists = state.items.some(function (it) {
          return it.id === id;
        });
        if (!stillExists) continue;

        if (rawCode === null) {
          item.status = 'failed';
          item.code = '';
          item.error = '未檢測到二維碼';
          batchFailed++;
        } else if (!isValidStarbucksCode(rawCode)) {
          item.status = 'failed';
          item.code = '';
          item.error = '非星巴克二維碼格式（需以 7310 開頭且包含 =）';
          batchFailed++;
        } else {
          // 完整保留原始字符串，不做任何修改
          item.status = 'success';
          item.code = rawCode;
          item.error = '';
          batchSuccess++;
        }
      } catch (err) {
        if (state.runToken !== currentToken) return;
        item.status = 'failed';
        item.code = '';
        item.error = err && err.message ? err.message : '圖片解析異常';
        batchFailed++;
      }

      renderAll();
      await yieldToUI();
    }

    if (state.runToken === currentToken) {
      state.isProcessing = false;
      renderAll();
      showToast(
        '識別完成：成功 ' + batchSuccess + ' 條' + (batchFailed > 0 ? '，失敗 ' + batchFailed + ' 張' : ''),
        batchFailed > 0 && batchSuccess === 0 ? 'error' : ''
      );
    }
  }

  /**
   * 刪除單張圖片及其對應結果
   */
  function deleteItem(id) {
    const idx = state.items.findIndex(function (item) {
      return item.id === id;
    });
    if (idx === -1) return;

    const removed = state.items.splice(idx, 1)[0];
    if (removed && removed.url) {
      URL.revokeObjectURL(removed.url);
    }
    renderAll();
  }

  /**
   * 清空全部圖片與結果
   */
  function clearAll() {
    state.runToken++;
    state.isProcessing = false;

    for (const item of state.items) {
      if (item.url) {
        URL.revokeObjectURL(item.url);
      }
    }
    state.items = [];
    state.pasteCounter = 1;
    els.fileInput.value = '';
    renderAll();
    showToast('已清空所有圖片及識別結果');
  }

  /**
   * 一鍵複製全部成功識別的代碼（嚴格按圖片輸入順序，每條一行，無多餘內容）
   */
  async function copyAllCodes() {
    const successCodes = state.items
      .filter(function (item) {
        return item.status === 'success' && item.code;
      })
      .map(function (item) {
        return item.code;
      });

    if (successCodes.length === 0) {
      showToast('暫無可複製的識別結果', 'warning');
      return;
    }

    const payload = successCodes.join('\n');
    const ok = await copyTextToClipboard(payload);
    if (ok) {
      showToast('已成功複製 ' + successCodes.length + ' 條代碼');
    } else {
      showToast('複製失敗，請檢查瀏覽器剪貼板權限', 'error');
    }
  }

  /**
   * 複製單條代碼
   */
  async function copySingleCode(code) {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      showToast('已複製該條代碼');
    } else {
      showToast('複製失敗，請檢查瀏覽器剪貼板權限', 'error');
    }
  }

  /**
   * 打開圖片預覽彈窗
   */
  function openPreview(item, orderNumber) {
    els.previewTitle.textContent = '#' + orderNumber + ' ' + item.name;
    els.previewImg.src = item.url;
    els.previewModal.hidden = false;
  }

  function closePreview() {
    els.previewModal.hidden = true;
    els.previewImg.src = '';
  }

  /**
   * 更新統計、進度條、按鈕狀態、圖片列表與結果列表
   */
  function renderAll() {
    const total = state.items.length;
    let successCount = 0;
    let failedCount = 0;
    let pendingCount = 0;

    for (const item of state.items) {
      if (item.status === 'success') successCount++;
      else if (item.status === 'failed') failedCount++;
      else if (item.status === 'pending') pendingCount++;
    }

    const processed = successCount + failedCount;
    const percent = total > 0 ? Math.round((processed / total) * 100) : 0;

    els.statTotal.textContent = String(total);
    els.statProcessed.textContent = String(processed);
    els.statSuccess.textContent = String(successCount);
    els.statFailed.textContent = String(failedCount);

    els.progressFill.style.width = percent + '%';
    els.progressBar.setAttribute('aria-valuenow', String(percent));
    els.progressPercent.textContent = percent + '%';

    els.imageListCount.textContent = total + ' 張';
    els.resultListCount.textContent = successCount + ' 條';

    // 按鈕狀態
    els.startBtn.disabled = state.isProcessing || pendingCount === 0;
    els.startBtnText.textContent = state.isProcessing ? '識別中...' : '開始識別';
    els.retryBtn.disabled = state.isProcessing || failedCount === 0;
    els.copyAllBtn.disabled = successCount === 0;
    els.copyAllTopBtn.disabled = successCount === 0;
    els.clearAllBtn.disabled = total === 0;

    renderImageList();
    renderResultList();
  }

  function getStatusLabel(status) {
    switch (status) {
      case 'pending':
        return '等待識別';
      case 'processing':
        return '識別中';
      case 'success':
        return '成功';
      case 'failed':
        return '失敗';
      default:
        return status;
    }
  }

  function renderImageList() {
    if (state.items.length === 0) {
      els.imageList.innerHTML =
        '<div class="empty-state">' +
        '<p>尚未添加任何圖片</p>' +
        '<span>按 Ctrl+V 粘貼截圖，或點擊上方按鈕批量選擇圖片</span>' +
        '</div>';
      return;
    }

    const fragment = document.createDocumentFragment();

    state.items.forEach(function (item, idx) {
      const orderNum = idx + 1;
      const row = document.createElement('div');
      row.className = 'image-item status-' + item.status;

      // 序號
      const indexEl = document.createElement('div');
      indexEl.className = 'item-index';
      indexEl.textContent = '#' + orderNum;

      // 縮略圖
      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'thumb-wrap';
      thumbWrap.title = '點擊放大預覽';
      const thumbImg = document.createElement('img');
      thumbImg.src = item.url;
      thumbImg.alt = item.name;
      thumbImg.loading = 'lazy';
      thumbWrap.appendChild(thumbImg);
      thumbWrap.addEventListener('click', function () {
        openPreview(item, orderNum);
      });

      // 中間信息區
      const infoEl = document.createElement('div');
      infoEl.className = 'item-info';

      const metaEl = document.createElement('div');
      metaEl.className = 'item-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'item-name';
      nameEl.textContent = item.name;
      nameEl.title = item.name;

      const badgeEl = document.createElement('span');
      badgeEl.className = 'status-badge badge-' + item.status;
      if (item.status === 'processing') {
        const spinner = document.createElement('span');
        spinner.className = 'spinner';
        badgeEl.appendChild(spinner);
      }
      const badgeText = document.createElement('span');
      badgeText.textContent = getStatusLabel(item.status);
      badgeEl.appendChild(badgeText);

      metaEl.appendChild(nameEl);
      metaEl.appendChild(badgeEl);
      infoEl.appendChild(metaEl);

      // 代碼 / 錯誤 / 狀態說明
      if (item.status === 'success') {
        const codeEl = document.createElement('div');
        codeEl.className = 'item-code';
        codeEl.textContent = item.code;
        infoEl.appendChild(codeEl);
      } else if (item.status === 'failed') {
        const errEl = document.createElement('div');
        errEl.className = 'item-error';
        errEl.textContent = item.error || '識別失敗';
        infoEl.appendChild(errEl);
      } else if (item.status === 'processing') {
        const procEl = document.createElement('div');
        procEl.className = 'item-placeholder';
        procEl.textContent = '正在本地解析二維碼...';
        infoEl.appendChild(procEl);
      } else {
        const waitEl = document.createElement('div');
        waitEl.className = 'item-placeholder';
        waitEl.textContent = '等待點擊「開始識別」';
        infoEl.appendChild(waitEl);
      }

      // 刪除按鈕
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-icon';
      delBtn.title = '刪除此圖片';
      delBtn.setAttribute('aria-label', '刪除圖片 #' + orderNum);
      delBtn.innerHTML = '&times;';
      delBtn.addEventListener('click', function () {
        deleteItem(item.id);
      });

      row.appendChild(indexEl);
      row.appendChild(thumbWrap);
      row.appendChild(infoEl);
      row.appendChild(delBtn);
      fragment.appendChild(row);
    });

    els.imageList.innerHTML = '';
    els.imageList.appendChild(fragment);
  }

  function renderResultList() {
    // 嚴格按照圖片輸入順序過濾出所有成功項（不去重）
    const successEntries = [];
    state.items.forEach(function (item, idx) {
      if (item.status === 'success' && item.code) {
        successEntries.push({
          orderNum: idx + 1,
          code: item.code
        });
      }
    });

    if (successEntries.length === 0) {
      els.resultList.innerHTML =
        '<div class="empty-state">' +
        '<p>暫無識別成功的代碼</p>' +
        '<span>添加圖片並點擊「開始識別」後，結果會按順序顯示在此處</span>' +
        '</div>';
      return;
    }

    const fragment = document.createDocumentFragment();

    successEntries.forEach(function (entry) {
      const row = document.createElement('div');
      row.className = 'result-item';

      const left = document.createElement('div');
      left.className = 'result-left';

      const orderBadge = document.createElement('span');
      orderBadge.className = 'result-order';
      orderBadge.textContent = '#' + entry.orderNum;
      orderBadge.title = '對應圖片序號 #' + entry.orderNum;

      const codeText = document.createElement('span');
      codeText.className = 'result-code';
      codeText.textContent = entry.code;

      left.appendChild(orderBadge);
      left.appendChild(codeText);

      const copyOneBtn = document.createElement('button');
      copyOneBtn.type = 'button';
      copyOneBtn.className = 'btn btn-sm btn-copy-one';
      copyOneBtn.textContent = '複製';
      copyOneBtn.addEventListener('click', function () {
        copySingleCode(entry.code);
      });

      row.appendChild(left);
      row.appendChild(copyOneBtn);
      fragment.appendChild(row);
    });

    els.resultList.innerHTML = '';
    els.resultList.appendChild(fragment);
  }

  /**
   * 通過按鈕嘗試主動讀取系統剪貼板圖片
   */
  async function handleClipboardButtonPaste() {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      showToast('請直接按 Ctrl+V 粘貼剪貼板中的圖片', 'warning');
      return;
    }

    try {
      const clipboardItems = await navigator.clipboard.read();
      const imageFiles = [];

      for (const clipItem of clipboardItems) {
        const imageType = clipItem.types.find(function (t) {
          return t.startsWith('image/');
        });
        if (imageType) {
          const blob = await clipItem.getType(imageType);
          imageFiles.push(blob);
        }
      }

      if (imageFiles.length > 0) {
        addImageFiles(imageFiles, 'paste');
      } else {
        showToast('剪貼板中未檢測到圖片', 'warning');
      }
    } catch (_) {
      showToast('瀏覽器未授予讀取權限，請直接按 Ctrl+V 粘貼圖片', 'warning');
    }
  }

  /**
   * 綁定所有交互事件
   */
  function bindEvents() {
    // 全局 Ctrl+V 粘貼（支持連續多次粘貼，追加而非覆蓋）
    window.addEventListener('paste', function (e) {
      const clipboardData = e.clipboardData || window.clipboardData;
      if (!clipboardData) return;

      const pastedFiles = [];

      if (clipboardData.items && clipboardData.items.length > 0) {
        for (let i = 0; i < clipboardData.items.length; i++) {
          const item = clipboardData.items[i];
          if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) pastedFiles.push(file);
          }
        }
      } else if (clipboardData.files && clipboardData.files.length > 0) {
        for (let i = 0; i < clipboardData.files.length; i++) {
          const file = clipboardData.files[i];
          if (file.type && file.type.startsWith('image/')) {
            pastedFiles.push(file);
          }
        }
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        addImageFiles(pastedFiles, 'paste');
      }
    });

    // 文件選擇器
    els.selectFilesBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      els.fileInput.click();
    });

    els.pasteBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      handleClipboardButtonPaste();
    });

    els.dropZone.addEventListener('click', function () {
      els.fileInput.click();
    });

    els.dropZone.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        els.fileInput.click();
      }
    });

    els.fileInput.addEventListener('change', function () {
      if (els.fileInput.files && els.fileInput.files.length > 0) {
        addImageFiles(els.fileInput.files, 'file');
        els.fileInput.value = '';
      }
    });

    // 拖拽上傳
    ['dragenter', 'dragover'].forEach(function (eventName) {
      els.dropZone.addEventListener(eventName, function (e) {
        e.preventDefault();
        e.stopPropagation();
        els.dropZone.classList.add('drag-over');
      });
    });

    ['dragleave', 'drop'].forEach(function (eventName) {
      els.dropZone.addEventListener(eventName, function (e) {
        e.preventDefault();
        e.stopPropagation();
        els.dropZone.classList.remove('drag-over');
      });
    });

    els.dropZone.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        addImageFiles(e.dataTransfer.files, 'drop');
      }
    });

    // 防止瀏覽器意外直接打開拖入的圖片
    window.addEventListener('dragover', function (e) {
      e.preventDefault();
    });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
    });

    // 核心操作按鈕
    els.startBtn.addEventListener('click', function () {
      processByStatus('pending');
    });

    els.retryBtn.addEventListener('click', function () {
      processByStatus('failed');
    });

    els.copyAllBtn.addEventListener('click', copyAllCodes);
    els.copyAllTopBtn.addEventListener('click', copyAllCodes);
    els.clearAllBtn.addEventListener('click', clearAll);

    // 預覽彈窗關閉
    els.previewCloseBtn.addEventListener('click', closePreview);
    els.previewBackdrop.addEventListener('click', closePreview);
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !els.previewModal.hidden) {
        closePreview();
      }
    });
  }

  // 初始化
  bindEvents();
  renderAll();
})();
