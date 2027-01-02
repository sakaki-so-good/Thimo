'use strict';
/* Thimo — local-only memo PWA. Data lives in IndexedDB on this device. */

/* ---------- pure helpers (also used by tests under Node) ---------- */

const DATE_FILE_RE = /(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日\.md$/i;

function isExcludedPath(name) {
  const base = name.split('/').pop() || '';
  if (name.includes('__MACOSX/') || base.startsWith('._')) return true;
  if (/^thino\.md$/i.test(base)) return true;
  if (/^無題のファイル.*\.md$/i.test(base)) return true;
  return false;
}

/* Parse one Obsidian daily-note file into Thino memos only.
   A Thino memo starts with "- HH:MM" at line start (body may follow on
   the same line or on tab-indented continuation lines). Tab-indented
   lines belong to the current memo. Everything else (plain lines,
   headings, time-less bullets) is not a Thino memo and is skipped. */
function parseDailyNote(filename, content) {
  const m = DATE_FILE_RE.exec(filename);
  if (!m) return [];
  const year = +m[1], month = +m[2], day = +m[3];
  const memos = [];
  let current = null;
  let seq = 0;
  for (const rawLine of String(content).replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    let mm;
    if ((mm = /^- (\d{1,2}):(\d{2})(?:\s+(.*))?$/.exec(line))) {
      const ts = new Date(year, month - 1, day,
        Math.min(+mm[1], 23), Math.min(+mm[2], 59), seq % 60, Math.floor(seq / 60)).getTime();
      seq += 1;
      current = { ts, text: mm[3] || '', source: 'obsidian' };
      memos.push(current);
    } else if (/^\t/.test(line)) {
      if (current) current.text += (current.text ? '\n' : '') + line.replace(/^\t+/, '');
    } else if (line.trim()) {
      current = null;
    }
  }
  return memos
    .map((x) => ({ ts: x.ts, text: x.text.trim(), source: x.source }))
    .filter((x) => x.text.length > 0);
}

function extractTags(text) {
  const tags = [];
  const re = /(^|\s)#([^\s#]+)/g;
  let m;
  while ((m = re.exec(text)) !== null) tags.push(m[2]);
  return tags;
}

/* Minimal ZIP reader: central directory + store/deflate-raw.
   Filenames are decoded as UTF-8 bytes directly (macOS zips often
   omit the UTF-8 flag, which would garble Japanese names). */
async function unzipTextFiles(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zipとして読めませんでした');
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  const files = [];
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || isExcludedPath(name) || !DATE_FILE_RE.test(name)) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    let text;
    if (method === 0) {
      text = decoder.decode(comp);
    } else if (method === 8) {
      const stream = new Blob([comp]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      text = await new Response(stream).text();
    } else {
      continue;
    }
    files.push({ name, text });
  }
  return files;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseDailyNote, extractTags, unzipTextFiles, isExcludedPath, DATE_FILE_RE };
}

/* ---------- browser app ---------- */

if (typeof document !== 'undefined') {
  const $ = (id) => document.getElementById(id);
  const timelineEl = $('timeline'), scroller = $('scroller'), input = $('input');
  const sendBtn = $('send'), toastEl = $('toast');
  let memos = [];           // {id, ts, text, imageId|null}
  let filterTag = null, query = '';
  let pendingImage = null;  // Blob
  let pendingImageId = null; // draft image stored in IndexedDB
  let sending = false;
  let editingId = null;      // memo being edited inline in the list
  let editingText = null;    // its in-progress text (survives re-renders)
  const objectUrls = new Map();

  /* IndexedDB */
  const dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('thimo', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('memos', { keyPath: 'id' });
      db.createObjectStore('images', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function tx(store, mode, fn) {
    const db = await dbPromise;
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
    });
  }
  const idbAll = (store) => tx(store, 'readonly', (s) => s.getAll());
  const idbPut = (store, val) => tx(store, 'readwrite', (s) => s.put(val));
  const idbDel = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));
  const idbGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  /* File inputs are created on demand and removed right after use.
     Keeping several form controls in the DOM makes iOS Safari show
     its form accessory bar (^ v check) above the keyboard. */
  function pickFiles({ accept, multiple = false }, onFiles) {
    const el = document.createElement('input');
    el.type = 'file';
    el.accept = accept;
    el.multiple = multiple;
    el.hidden = true;
    const cleanup = () => el.remove();
    el.addEventListener('change', () => {
      const files = [...el.files];
      cleanup();
      onFiles(files);
    });
    el.addEventListener('cancel', cleanup);
    // Fallback for browsers without the cancel event: if focus returns
    // and nothing was chosen, drop the element so it cannot linger.
    window.addEventListener('focus', () => {
      setTimeout(() => { if (!el.files.length) cleanup(); }, 1000);
    }, { once: true });
    document.body.appendChild(el);
    el.click();
  }

  const fmtDate = (ts) => {
    const d = new Date(ts), now = new Date();
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const yest = new Date(now); yest.setDate(now.getDate() - 1);
    if (sameDay(d, now)) return '今日';
    if (sameDay(d, yest)) return '昨日';
    const wd = '日月火水木金土'[d.getDay()];
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${wd}）`;
  };
  const fmtTime = (ts) => {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };
  const dayKey = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); };

  function renderTextWithTags(el, text) {
    const re = /(^|\s)(#[^\s#]+)/g;
    let last = 0, m;
    while ((m = re.exec(text)) !== null) {
      const tagStart = m.index + m[1].length;
      el.appendChild(document.createTextNode(text.slice(last, tagStart)));
      const span = document.createElement('span');
      span.className = 'tag';
      span.textContent = m[2];
      span.dataset.tag = m[2].slice(1);
      el.appendChild(span);
      last = tagStart + m[2].length;
    }
    el.appendChild(document.createTextNode(text.slice(last)));
  }

  async function imageUrl(imageId) {
    if (objectUrls.has(imageId)) return objectUrls.get(imageId);
    const rec = await idbGet('images', imageId);
    if (!rec) return null;
    const url = URL.createObjectURL(rec.blob);
    objectUrls.set(imageId, url);
    return url;
  }

  function visibleMemos() {
    return memos.filter((x) => {
      if (filterTag && !extractTags(x.text).includes(filterTag)) return false;
      if (query && !x.text.toLowerCase().includes(query)) return false;
      return true;
    });
  }

  function render() {
    const list = visibleMemos().slice().reverse(); // newest first
    timelineEl.textContent = '';
    if (!list.length) {
      const div = document.createElement('div');
      div.className = 'empty';
      div.textContent = memos.length ? '見つかりません' : 'まだ何もありません';
      timelineEl.appendChild(div);
      return;
    }
    for (const memo of list) {
      const row = document.createElement('div');
      row.className = 'memo' + (memo.id === editingId ? ' editing' : '');
      row.dataset.id = memo.id;
      const body = document.createElement('div');
      body.className = 'body';
      if (memo.id === editingId) {
        const area = document.createElement('textarea');
        area.className = 'editarea';
        area.value = editingText !== null ? editingText : memo.text;
        area.rows = 1;
        area.setAttribute('aria-label', 'メモを編集');
        const fit = () => { area.style.height = 'auto'; area.style.height = area.scrollHeight + 'px'; };
        area.addEventListener('input', () => { editingText = area.value; fit(); });
        body.appendChild(area);
        requestAnimationFrame(fit);
      } else {
        renderTextWithTags(body, memo.text);
      }
      if (memo.imageId) {
        const img = document.createElement('img');
        img.className = 'thumb';
        img.alt = '';
        imageUrl(memo.imageId).then((url) => { if (url) img.src = url; });
        img.addEventListener('click', async (e) => {
          e.stopPropagation();
          const url = await imageUrl(memo.imageId);
          if (url) { $('viewerimg').src = url; $('viewer').classList.add('open'); }
        });
        body.appendChild(img);
      }
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = fmtDate(memo.ts) + ' ' + fmtTime(memo.ts);
      row.append(body, meta);
      if (memo.id === editingId) {
        const actions = document.createElement('div');
        actions.className = 'editactions';
        const mkBtn = (label, cls, fn) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = cls;
          b.textContent = label;
          b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
          return b;
        };
        actions.append(
          mkBtn('保存', 'save', () => commitEditing()),
          mkBtn('取消', '', () => cancelEditing()),
          mkBtn('削除', 'delete', () => deleteEditing())
        );
        row.appendChild(actions);
      }
      timelineEl.appendChild(row);
    }
  }

  async function reload() {
    memos = (await idbAll('memos')).sort((a, b) => a.ts - b.ts);
    render();
  }

  /* blank page composer + draft */
  const DRAFT_KEY = 'thimo-draft';
  const DRAFT_IMAGE_ID = 'draft-image';
  function saveDraft() {
    try { localStorage.setItem(DRAFT_KEY, input.value); } catch (_) {}
  }
  function syncComposer() {
    sendBtn.disabled = sending || (!input.value.trim() && !pendingImage);
  }
  input.addEventListener('input', () => { saveDraft(); syncComposer(); });

  /* ---------- send effect ----------
     The page scrunches up into a little ball, which hops into 「一覧」
     and makes it go "pokon". Purely decorative: it runs on copies, so
     the page is already blank and writable while it plays. */
  /* iOS Safari has no vibrate(); toggling a native switch gives a light
     tap on versions that allow it. The switch is removed at once so it
     cannot bring back the form accessory bar. */
  function haptic(pattern) {
    try {
      if (navigator.vibrate) { navigator.vibrate(pattern); return; }
      const label = document.createElement('label');
      label.style.display = 'none';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('switch', '');
      label.appendChild(toggle);
      document.head.appendChild(label);
      label.click();
      label.remove();
    } catch (_) { /* decoration only */ }
  }

  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const BALL = 34, SCRUNCH = 190, HOP = 430;

  /* Call before the composer is cleared; returns a function that plays. */
  function prepareSendEffect() {
    if (reducedMotion()) return (count) => showCount(makeFxLayer(1700), count);
    const box = input.getBoundingClientRect();
    const cs = getComputedStyle(input);
    const page = document.createElement('div');
    page.className = 'fx-page';
    const text = document.createElement('div');
    for (const p of ['fontFamily', 'fontSize', 'lineHeight', 'paddingTop', 'paddingRight',
      'paddingLeft']) text.style[p] = cs[p];
    text.style.width = input.clientWidth + 'px';
    text.style.marginTop = -input.scrollTop + 'px';
    text.textContent = input.value;
    page.appendChild(text);
    const shot = pendingImage
      ? { src: $('previewimg').src, rect: $('previewimg').getBoundingClientRect() } : null;

    return (count) => {
      const layer = makeFxLayer(2600);
      const base = layer.getBoundingClientRect();
      Object.assign(page.style, {
        left: box.left - base.left + 'px', top: box.top - base.top + 'px',
        width: box.width + 'px', height: box.height + 'px',
      });
      layer.appendChild(page);
      // the ball forms in the middle of what was visibly written
      const range = document.createRange();
      range.selectNodeContents(text);
      const r = range.getBoundingClientRect();
      const top = Math.max(r.top, box.top), bottom = Math.min(r.bottom, box.bottom);
      const hasText = text.textContent.trim();
      const from = hasText || !shot
        ? { x: r.left + r.width / 2, y: (top + bottom) / 2 }
        : { x: shot.rect.left + shot.rect.width / 2, y: shot.rect.top + shot.rect.height / 2 };

      const scrunch = (el, ox, oy) => {
        el.style.transformOrigin = `${ox}px ${oy}px`;
        el.animate([
          { transform: 'scale(1)', opacity: 1, easing: 'ease-out' },
          { transform: 'scale(1.05)', opacity: 1, offset: .3, easing: 'ease-in' },
          { transform: 'scale(.08)', opacity: 0 },
        ], { duration: SCRUNCH, fill: 'both' });
      };
      scrunch(page, from.x - box.left, from.y - box.top);
      if (shot) {
        const el = document.createElement('img');
        el.src = shot.src;
        el.className = 'fx-image';
        el.style.left = shot.rect.left - base.left + 'px';
        el.style.top = shot.rect.top - base.top + 'px';
        el.style.height = shot.rect.height + 'px';
        layer.appendChild(el);
        scrunch(el, from.x - shot.rect.left, from.y - shot.rect.top);
      }

      const goal = $('tolist').getBoundingClientRect();
      const dx = goal.left + goal.width / 2 - from.x, dy = goal.top + goal.height / 2 - from.y;
      const ball = document.createElement('i');
      ball.className = 'fx-ball';
      Object.assign(ball.style, {
        width: BALL + 'px', height: BALL + 'px',
        left: from.x - base.left - BALL / 2 + 'px', top: from.y - base.top - BALL / 2 + 'px',
      });
      layer.appendChild(ball);
      // pops into being, squashes to wind up, then hops (sideways speed is
      // constant while height follows gravity) and is swallowed
      const POP = 230, total = POP + HOP;
      const frames = [
        { transform: 'translate(0, 0) scale(0)', offset: 0, easing: 'ease-out' },
        { transform: 'translate(0, 0) scale(1.35)', offset: 90 / total, easing: 'ease-in-out' },
        { transform: 'translate(0, 5px) scale(1.25, .7)', offset: 170 / total, easing: 'ease-in' },
      ];
      const lift = 70, steps = 14;
      // y(t) = -v t + g t^2, peaking `lift` above the start, ending at dy
      const v = 2 * lift + 2 * Math.sqrt(lift * lift + lift * Math.max(dy, 0)), g = v + dy;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const stretch = .16 * Math.min(1, Math.abs(2 * t - .7));
        const shrink = t > .85 ? 1 - (t - .85) * 3 : 1;
        frames.push({
          transform: `translate(${dx * t}px, ${-v * t + g * t * t}px) scale(${(1 - stretch) * shrink}, ${(1 + stretch) * shrink})`,
          offset: (POP + HOP * t) / total,
        });
      }
      ball.animate(frames, { duration: total, delay: SCRUNCH - 70, fill: 'both' })
        .onfinish = () => { ball.remove(); land(layer, count); };
    };
  }

  function makeFxLayer(life) {
    const layer = document.createElement('div');
    layer.className = 'fx';
    layer.setAttribute('aria-hidden', 'true');
    $('writeview').appendChild(layer); // hidden together with the write view
    setTimeout(() => layer.remove(), life);
    return layer;
  }

  function land(layer, count) {
    if ($('writeview').hidden) return;
    haptic([24, 50, 14]); // po-kon
    $('tolist').animate([
      { transform: 'scale(1)', color: '#111' },
      { transform: 'translateY(4px) scale(1.35, .55)', color: '#111', offset: .12 },
      { transform: 'translateY(-9px) scale(1.25, 1.5)', color: '#111', offset: .34 },
      { transform: 'translateY(1px) scale(1.12, .84)', color: '#111', offset: .56 },
      { transform: 'translateY(-2px) scale(.97, 1.07)', color: '#111', offset: .76 },
      { transform: 'scale(1)', color: '#bbb' },
    ], { duration: 560, easing: 'ease-in-out' });
    setTimeout(() => showCount(layer, count), 110);
  }

  function showCount(layer, count) {
    const base = layer.getBoundingClientRect();
    const goal = $('tolist').getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'fx-count';
    el.textContent = `今日 ${count}${count < 10 ? 'つ' : 'こ'}め`;
    el.style.left = $('tolist').offsetLeft + 2 + 'px';
    el.style.bottom = base.bottom - goal.bottom + $('tolist').offsetHeight + 6 + 'px';
    layer.appendChild(el);
    if (reducedMotion()) {
      el.animate([{ opacity: 0 }, { opacity: 1, offset: .15 }, { opacity: 1, offset: .8 }, { opacity: 0 }],
        { duration: 1400, fill: 'both' });
      return;
    }
    el.animate([
      { transform: 'translateY(14px) scale(0)', easing: 'ease-out' },
      { transform: 'translateY(-5px) scale(1.18)', offset: .11, easing: 'ease-in-out' },
      { transform: 'translateY(1px) scale(.94)', offset: .2, easing: 'ease-in-out' },
      { transform: 'scale(1)', offset: .28 },
      { transform: 'scale(1)', offset: .87, easing: 'ease-in' },
      { transform: 'scale(0)' },
    ], { duration: 1350, fill: 'both' });
  }

  // Enter inserts a newline; only the send button submits.
  async function send() {
    const raw = input.value, text = raw.trim();
    if (sending || (!text && !pendingImage)) return;
    sending = true;
    syncComposer();
    haptic(18);
    try {
      let imageId = null;
      if (pendingImage) {
        imageId = newId();
        await idbPut('images', { id: imageId, blob: pendingImage });
      }
      await idbPut('memos', { id: newId(), ts: Date.now(), text, imageId });
      if (imageId) await idbDel('images', DRAFT_IMAGE_ID);
    } catch (_) {
      sending = false;
      syncComposer();
      toast('保存できませんでした');
      return;
    }
    let play = null;
    try { play = prepareSendEffect(); } catch (_) { /* decoration only */ }
    // keep anything typed during the brief save
    input.value = input.value.startsWith(raw) ? input.value.slice(raw.length) : '';
    pendingImage = null;
    pendingImageId = null;
    $('preview').classList.remove('open');
    saveDraft();
    sending = false;
    syncComposer();
    input.focus();
    await reload();
    const today = dayKey(Date.now());
    if (play) play(memos.filter((x) => dayKey(x.ts) === today).length);
  }
  // keep focus (and the keyboard) on the page while tapping send
  sendBtn.addEventListener('mousedown', (e) => e.preventDefault());
  sendBtn.addEventListener('click', send);

  $('attach').addEventListener('click', () => {
    pickFiles({ accept: 'image/*' }, async (files) => {
    const file = files[0];
    if (!file) return;
    pendingImage = file;
    pendingImageId = DRAFT_IMAGE_ID;
    await idbPut('images', { id: DRAFT_IMAGE_ID, blob: file });
    $('previewimg').src = URL.createObjectURL(file);
    $('preview').classList.add('open');
    syncComposer();
    input.focus();
    });
  });
  $('previewclear').addEventListener('click', async () => {
    pendingImage = null;
    pendingImageId = null;
    await idbDel('images', DRAFT_IMAGE_ID);
    $('preview').classList.remove('open');
    syncComposer();
    input.focus();
  });

  async function restoreDraft() {
    try { input.value = localStorage.getItem(DRAFT_KEY) || ''; } catch (_) {}
    const rec = await idbGet('images', DRAFT_IMAGE_ID);
    if (rec && rec.blob) {
      pendingImage = rec.blob;
      pendingImageId = DRAFT_IMAGE_ID;
      $('previewimg').src = URL.createObjectURL(rec.blob);
      $('preview').classList.add('open');
    }
    syncComposer();
  }

  /* view switching */
  function showList() {
    render();
    $('writeview').hidden = true;
    $('listview').hidden = false;
    scroller.scrollTop = 0;
  }
  async function showWrite() {
    await commitEditing();
    closeSearch();
    $('listview').hidden = true;
    $('writeview').hidden = false;
    input.focus();
  }
  $('tolist').addEventListener('click', showList);
  $('towrite').addEventListener('click', showWrite);
  $('writeview').addEventListener('click', (e) => {
    if (e.target === $('writeview')) input.focus();
  });

  /* inline editing in the list: tap a memo, edit it in place.
     Moving on (another memo, tag filter, search, leaving the list)
     saves the edit first, so changes are never silently lost. */
  function startEditing(memo) {
    closeSearch();
    editingId = memo.id;
    editingText = memo.text;
    render();
    const area = timelineEl.querySelector('.memo.editing textarea.editarea');
    if (area) {
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
      area.scrollIntoView({ block: 'nearest' });
    }
  }
  async function commitEditing() {
    if (!editingId) return;
    const memo = memos.find((x) => x.id === editingId);
    const text = (editingText !== null ? editingText : '').trim();
    editingId = null;
    editingText = null;
    if (memo && text !== memo.text) {
      if (!text && !memo.imageId) {
        toast('空のメモは保存できません');
      } else {
        memo.text = text;
        await idbPut('memos', memo);
      }
    }
    render();
  }
  function cancelEditing() {
    editingId = null;
    editingText = null;
    render();
  }
  async function deleteEditing() {
    const memo = memos.find((x) => x.id === editingId);
    if (!memo) return;
    if (!window.confirm('このメモを削除しますか？')) return;
    editingId = null;
    editingText = null;
    await idbDel('memos', memo.id);
    if (memo.imageId) await idbDel('images', memo.imageId);
    await reload();
    toast('削除しました');
  }

  /* timeline taps: tag filter / inline edit */
  timelineEl.addEventListener('click', async (e) => {
    if (e.target.closest('textarea.editarea, .editactions')) return;
    const tagEl = e.target.closest('.tag');
    if (tagEl) {
      await commitEditing();
      filterTag = tagEl.dataset.tag;
      $('filterlabel').textContent = '#' + filterTag;
      $('filterbar').classList.add('open');
      render();
      return;
    }
    const row = e.target.closest('.memo');
    if (!row) { await commitEditing(); return; }
    if (row.dataset.id === editingId) return;
    const memo = memos.find((x) => x.id === row.dataset.id);
    if (!memo) return;
    await commitEditing();
    startEditing(memo);
  });
  scroller.addEventListener('click', async (e) => {
    if (e.target === scroller) await commitEditing();
  });
  $('filterclear').addEventListener('click', async () => {
    await commitEditing();
    filterTag = null;
    $('filterbar').classList.remove('open');
    render();
  });

  /* search: the input exists only while the search bar is open,
     so it never triggers the iOS form accessory bar while writing
     or editing. */
  let searchInput = null;
  function closeSearch() {
    if (searchInput) { searchInput.remove(); searchInput = null; }
    $('searchbar').classList.remove('open');
    if (query) { query = ''; render(); }
  }
  function openSearch() {
    if (searchInput) { searchInput.focus(); return; }
    searchInput = document.createElement('input');
    searchInput.id = 'search';
    searchInput.type = 'search';
    searchInput.placeholder = '検索';
    searchInput.autocomplete = 'off';
    searchInput.addEventListener('input', (e) => {
      query = e.target.value.trim().toLowerCase();
      render();
    });
    $('searchbar').appendChild(searchInput);
    $('searchbar').classList.add('open');
    searchInput.focus();
  }
  $('searchbtn').addEventListener('click', async () => {
    await commitEditing();
    if (searchInput) closeSearch();
    else openSearch();
  });

  /* menu / import / backup */
  $('menubtn').addEventListener('click', async () => {
    await commitEditing();
    closeSearch();
    $('menunote').textContent = `メモ ${memos.length} 件。データはこの端末の中だけに保存されます。`;
    $('menubackdrop').classList.add('open');
  });
  for (const id of ['menubackdrop']) {
    $(id).addEventListener('click', (e) => { if (e.target === $(id)) $(id).classList.remove('open'); });
  }
  $('viewer').addEventListener('click', () => $('viewer').classList.remove('open'));

  async function addMemosDedup(candidates) {
    const seen = new Set(memos.map((x) => x.ts + '\n' + x.text));
    let added = 0, skipped = 0;
    for (const c of candidates) {
      const key = c.ts + '\n' + c.text;
      if (seen.has(key)) { skipped += 1; continue; }
      seen.add(key);
      await idbPut('memos', { id: newId(), ts: c.ts, text: c.text, imageId: c.imageId || null, source: c.source || null });
      added += 1;
    }
    return { added, skipped };
  }

  $('importobsidian').addEventListener('click', () => {
    pickFiles({ accept: '.zip,.md,application/zip,text/markdown', multiple: true }, async (files) => {
    $('menubackdrop').classList.remove('open');
    if (!files.length) return;
    toast('取り込み中…');
    try {
      const candidates = [];
      let fileCount = 0;
      for (const file of files) {
        if (/\.zip$/i.test(file.name)) {
          const entries = await unzipTextFiles(await file.arrayBuffer());
          fileCount += entries.length;
          for (const entry of entries) candidates.push(...parseDailyNote(entry.name, entry.text));
        } else if (/\.md$/i.test(file.name) && !isExcludedPath(file.name) && DATE_FILE_RE.test(file.name)) {
          fileCount += 1;
          candidates.push(...parseDailyNote(file.name, await file.text()));
        }
      }
      // Remove previously imported Obsidian memos first (incl. legacy
      // imports made before the source marker existed: no image and a
      // timestamp before Thimo existed). Handwritten memos are kept.
      const legacyCutoff = new Date(2027, 0, 1).getTime();
      const stale = memos.filter((x) => x.source === 'obsidian'
        || (!x.source && !x.imageId && x.ts < legacyCutoff));
      if (stale.length && !confirm(
        `以前に取り込んだメモ ${stale.length}件を削除してから取り込み直します。Thimoで書いたメモは消えません。続けますか？`)) {
        toast('取り込みを中止しました');
        return;
      }
      for (const x of stale) await idbDel('memos', x.id);
      await reload();
      const { added, skipped } = await addMemosDedup(candidates);
      await reload();
      toast(`${fileCount}ファイルから ${added}件追加（旧取り込み${stale.length}件削除・重複${skipped}件スキップ）`);
    } catch (err) {
      toast('取り込みに失敗しました: ' + err.message);
    }
    });
  });

  const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });

  $('exportbackup').addEventListener('click', async () => {
    const out = { app: 'thimo', version: 1, exportedAt: new Date().toISOString(), memos: [] };
    for (const memo of memos) {
      const entry = { ts: memo.ts, text: memo.text };
      if (memo.imageId) {
        const rec = await idbGet('images', memo.imageId);
        if (rec) entry.image = await blobToDataUrl(rec.blob);
      }
      out.memos.push(entry);
    }
    const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
    const file = new File([blob], 'thimo-backup.json', { type: 'application/json' });
    $('menubackdrop').classList.remove('open');
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch (_) { /* fall through */ }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'thimo-backup.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  $('importbackup').addEventListener('click', () => {
    pickFiles({ accept: '.json,application/json' }, async (files) => {
    const file = files[0];
    $('menubackdrop').classList.remove('open');
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'thimo' || !Array.isArray(data.memos)) throw new Error('Thimoのバックアップではありません');
      const candidates = [];
      for (const entry of data.memos) {
        let imageId = null;
        if (entry.image) {
          imageId = newId();
          const blob = await (await fetch(entry.image)).blob();
          await idbPut('images', { id: imageId, blob });
        }
        candidates.push({ ts: entry.ts, text: entry.text, imageId });
      }
      const { added, skipped } = await addMemosDedup(candidates);
      await reload();
      toast(`${added}件追加（重複${skipped}件スキップ）`);
    } catch (err) {
      toast('読み込みに失敗しました: ' + err.message);
    }
    });
  });

  /* iOS keyboard: keep composer above it */
  function fitViewport() {
    const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.body.style.setProperty('--vvh', h + 'px');
    document.body.style.setProperty('--vvt',
      (window.visualViewport ? window.visualViewport.offsetTop : 0) + 'px');
    window.scrollTo(0, 0);
    document.body.classList.toggle('kb-open',
      h < window.innerHeight * 0.85 || h < screen.height * 0.75);
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport);
    window.visualViewport.addEventListener('scroll', fitViewport);
  }
  window.addEventListener('orientationchange', fitViewport);
  document.addEventListener('focusin', (e) => {
    if (e.target.matches('textarea, input')) document.body.classList.add('kb-open');
  });
  document.addEventListener('focusout', (e) => {
    if (e.target.matches('textarea, input')) {
      setTimeout(() => {
        if (!document.activeElement || !document.activeElement.matches('textarea, input')) {
          document.body.classList.remove('kb-open');
        }
      }, 50);
    }
  });
  fitViewport();

  if ('serviceWorker' in navigator) {
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js').then((reg) => reg.update()).catch(() => {});
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  reload().then(restoreDraft).then(() => { input.focus(); });
}
