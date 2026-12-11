const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let doc = null;
let saveTimer = null;
let dirty = false;
let previewMode = localStorage.getItem('previewMode') || 'half';
let showGrid = localStorage.getItem('showGrid') !== '0';
let menuTarget = null;

const fields = {
  subtitle: $('#cover-subtitle'),
  title: $('#cover-title'),
  author: $('#cover-author'),
  back: $('#back-text'),
};
const panelsEl = $('.panels'); // 編集画面のスクロールする部分

// ---------- 共通 ----------

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

function formatDate(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function showView(name) {
  $('#view-list').hidden = name !== 'list';
  $('#view-edit').hidden = name !== 'edit';
}

// ---------- 保存 ----------

function scheduleSave() {
  if (!restoring) scheduleHistory();
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 800);
}

async function flush() {
  clearTimeout(saveTimer);
  if (!doc || !dirty) return;
  dirty = false;
  doc.updatedAt = Date.now();
  try {
    await putScript(doc);
    syncPush(doc.id);
  } catch (e) {
    dirty = true;
    toast('保存に失敗しました：' + e.message, 4000);
  }
}

// 画面に戻ってきたら、一覧ならほかの端末の変更を取りに行く（編集中は開いている台本を書き換えないよう送るだけ）
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flush();
  else if (!doc && !$('#view-list').hidden) syncList();
});
window.addEventListener('pagehide', flush);

// ---------- 作品一覧 ----------

async function showList() {
  await flush();
  doc = null;
  localStorage.removeItem('lastOpened');
  await renderList();
  showView('list');
  syncList();
}

// 同期して、手元の作品が変わっていたら一覧を描き直す
async function syncList() {
  if (syncEnabled() && await syncAll() && !doc) renderList();
}

async function renderList() {
  renderSync();
  const scripts = await listScripts();
  const ul = $('#script-list');
  ul.replaceChildren(...scripts.map(s => {
    const li = document.createElement('li');
    li.innerHTML = `<button class="open"><span class="t">${escapeHtml(s.cover.title || '無題')}</span>
      <span class="d">${formatDate(s.updatedAt)}　${escapeHtml(s.cover.author || '')}</span></button>
      <button class="more" aria-label="メニュー">…</button>`;
    li.querySelector('.open').onclick = () => openScript(s.id);
    li.querySelector('.more').onclick = () => {
      menuTarget = s;
      $('#item-dialog-title').textContent = s.cover.title || '無題';
      $('#item-dialog').showModal();
    };
    return li;
  }));
  $('#list-empty').hidden = scripts.length > 0;
  $('#list-label').hidden = scripts.length === 0;
}

$('#btn-new').onclick = async () => {
  const d = newScript();
  await putScript(d);
  openScript(d.id, 'cover');
};

$('#btn-import').onclick = $('#btn-import-small').onclick = () => $('#import-file').click();

$('#import-file').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const d = normalizeImported(JSON.parse(await file.text()));
    await putScript(d);
    toast('読み込みました');
    showList();
  } catch {
    toast('読み込めませんでした（編集データの .json を選んでください）', 4000);
  }
};

$('#item-dialog').addEventListener('click', async e => {
  const action = e.target.dataset.item;
  if (!action) return;
  $('#item-dialog').close();
  const s = menuTarget;
  if (action === 'duplicate') {
    await putScript({ ...structuredClone(s), id: newId(), updatedAt: Date.now(),
      cover: { ...s.cover, title: (s.cover.title || '無題') + '（コピー）' } });
    showList();
  } else if (action === 'backup') {
    exportBackup(s);
  } else if (action === 'delete') {
    if (confirm(`「${s.cover.title || '無題'}」を削除しますか？元に戻せません。`)) {
      await deleteScript(s.id);
      syncDelete(s.id);
      showList();
    }
  }
});

// ---------- 保存方法（Googleドライブとの同期） ----------

// 同期しているかどうかで、一覧の入口・注意書き・見出しを切り替える
function renderSync() {
  const on = syncEnabled();
  $$('[data-sync-mode]').forEach(el => { el.hidden = el.dataset.syncMode !== (on ? 'drive' : 'local'); });
  $('#btn-import').hidden = on;
  $('#sync-card').hidden = !on;
  $('#btn-import-small').hidden = !on;
  $('#btn-sync-setup').hidden = on || !syncAvailable;
  $('#list-label').textContent = on ? 'Googleドライブと同期しているシナリオ' : 'ブラウザに読み込み済みのシナリオ';
  const lastAt = Number(localStorage.getItem('syncLastAt'));
  $('#sync-status').textContent = {
    busy: '同期中…',
    done: lastAt ? `${formatDate(lastAt).slice(-5)} 同期済み・タップで設定` : 'タップで設定',
    auth: 'ログインが切れました。タップして再接続',
    offline: 'オフラインです。つながったら同期します',
    error: '同期できませんでした。タップしてやり直す',
  }[syncInfo.status];
  const email = localStorage.getItem('driveEmail');
  $('#sync-account').textContent = email ? `（${email}）` : '';
}
syncInfo.onchange = renderSync;

// ログインのウィンドウはタップの中ですぐ開く必要があるので、Googleのスクリプトは先に読んでおく
function openSyncDialog() {
  loadGis().catch(() => {});
  renderSync();
  $('#sync-dialog').showModal();
  showSyncStep(1); // 開くとボタンにフォーカスが移って下までスクロールするので、開いてから上に戻す
}

// 同期を始める前の案内は2ページ（同期のしくみ → ログインの途中で出る画面）
function showSyncStep(n) {
  $$('[data-sync-step]').forEach(el => { el.hidden = el.dataset.syncStep !== String(n); });
  $('#sync-dialog').scrollTop = 0;
}
$('#btn-sync-setup').onclick = openSyncDialog;

$('#sync-card').onclick = () => {
  if (syncInfo.status === 'auth') reconnect();
  else if (syncInfo.status === 'error' || syncInfo.status === 'offline') syncList();
  else openSyncDialog();
};

function reconnect() {
  return connectDrive().then(() => {
    fetchDriveEmail().then(renderSync);
    return syncList();
  }, e => toast(e.message, 4000));
}

$('#sync-dialog').addEventListener('click', e => {
  const action = e.target.dataset.sync;
  if (!action) return;
  if (action === 'next' || action === 'back') return showSyncStep(action === 'next' ? 2 : 1);
  $('#sync-dialog').close();
  if (action === 'drive') {
    connectDrive().then(() => {
      localStorage.setItem('syncMode', 'drive');
      fetchDriveEmail().then(renderSync);
      toast('Googleドライブとの同期を始めました');
      return syncList();
    }, e => toast(e.message, 4000));
  } else if (action === 'now') {
    if (driveToken()) syncList(); else reconnect();
  } else if (action === 'local') {
    if (confirm('Googleドライブとの同期をやめますか？台本はこの端末に残ります。')) {
      disconnectDrive();
      renderSync();
    }
  }
});

// ---------- 編集 ----------

async function openScript(id, tab) {
  await syncIdle(); // 同期中に開くと、取ってきた版を編集中の版で上書きしてしまうので待つ
  const d = await getScript(id);
  if (!d) return showList();
  doc = d;
  dirty = false;
  if (!Array.isArray(doc.blocks)) {
    doc.blocks = normalizeBlocks(doc);
    delete doc.body;
    scheduleSave();
  }
  // 旧形式の人物表を変換し、ふりがなの欄ができる前に作った人物にも空の欄を足しておく
  const oldCharacters = !Array.isArray(doc.characters);
  doc.characters = normalizeCharacters(doc.characters);
  if (oldCharacters) scheduleSave();
  // 以前に作ったまま何も書いていない作品も、柱から書きはじめられるようにする
  if (isBlankBody(doc.blocks)) doc.blocks = firstBlocks();
  localStorage.setItem('lastOpened', id);
  cur = 0;
  fillEditor();
  resetHistory();
  showView('edit');
  switchTab(tab || localStorage.getItem('tab') || 'body');
}

function fillEditor() {
  fields.subtitle.value = doc.cover.subtitle;
  fields.title.value = doc.cover.title;
  fields.author.value = doc.cover.author;
  $('#age-tcy').checked = doc.ageTcy !== false;
  renderCharacters();
  fields.back.value = doc.backCover.text;
  updateTitle();
  renderBlocks();
  updateToolbar();
  updateChips();
}

function updateTitle() {
  $('#edit-title').textContent = doc.cover.title || '無題';
  fields.back.placeholder = doc.cover.author || '';
}

$('#btn-back').onclick = showList;

function switchTab(name) {
  localStorage.setItem('tab', name);
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  $$('.panel').forEach(p => { p.hidden = p.dataset.panel !== name; });
  if (name === 'preview') renderPreview();
  setSelecting(false);
  setRubyMode(false);
  fitToolbarTexts();
  panelsEl.scrollTop = 0;
}

$$('.tabs button').forEach(b => { b.onclick = () => switchTab(b.dataset.tab); });

fields.subtitle.oninput = () => { doc.cover.subtitle = fields.subtitle.value; scheduleSave(); };
fields.title.oninput = () => { doc.cover.title = fields.title.value; updateTitle(); scheduleSave(); };
fields.author.oninput = () => { doc.cover.author = fields.author.value; updateTitle(); scheduleSave(); };
fields.back.oninput = () => { doc.backCover.text = fields.back.value; scheduleSave(); };

// ---------- 人物 ----------

const charList = $('#char-list');

// 人物表の年齢を縦中横にするか（作品ごとに保存。人物表の印刷と「名前と年齢をコピー」に使う）
$('#age-tcy').onchange = e => { doc.ageTcy = e.target.checked; scheduleSave(); };

function renderCharacters() {
  // 人物が一人もいないときは、すぐ書きはじめられるよう空の欄を1人分出しておく（空の欄は台本には出ない）
  if (!doc.characters.length) doc.characters.push(emptyCharacter());
  const n = doc.characters.length;
  charList.replaceChildren(...doc.characters.map((c, i) => {
    const el = document.createElement('div');
    el.className = 'char';
    el.innerHTML = `<div class="char-row">
        <label class="field"><span>名前</span><input data-k="name" type="text" placeholder="田中蓮"></label>
        <label class="field"><span>ふりがな（任意）</span><input data-k="nameRuby" type="text" placeholder="たなかれん"></label>
      </div>
      <div class="char-row age-job">
        <label class="field"><span>年齢</span><input data-k="age" type="text" placeholder="２５"></label>
        <label class="field"><span>職業（主人公との関係）</span><input data-k="job" type="text" placeholder="フリーター"></label>
        <div class="field char-copy"><span>名前と年齢をコピー</span><button data-act="copy" aria-label="名前と年齢をコピー">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>
        </button></div>
      </div>
      <div class="char-row">
        <label class="field"><span>名前の表記</span><input data-k="label" type="text"></label>
        <label class="field"><span>ふりがな（任意）</span><input data-k="labelRuby" type="text"></label>
      </div>
      <div class="char-actions">
        <span class="num">${i + 1}</span>
        <button data-act="up" aria-label="上へ移動" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button data-act="down" aria-label="下へ移動" ${i === n - 1 ? 'disabled' : ''}>↓</button>
        <button data-act="del" class="del">削除</button>
      </div>`;
    for (const input of el.querySelectorAll('input')) input.value = c[input.dataset.k];
    updateCharPlaceholders(el, c);
    return el;
  }));
}

// 名前の表記が空なら名前（とそのふりがな）を使うので、それを薄く出しておく
// ふりがなの見本は、名前（表記）を書き始めたら消す（書いた名前と見本の読みが合わないので）
function updateCharPlaceholders(el, c) {
  el.querySelector('[data-k="nameRuby"]').placeholder = c.name ? '' : 'たなかれん';
  el.querySelector('[data-k="label"]').placeholder = c.name || '田中';
  el.querySelector('[data-k="labelRuby"]').placeholder = c.label ? '' : c.nameRuby || 'たなか';
}

charList.addEventListener('input', e => {
  const k = e.target.dataset.k;
  if (!k) return;
  const el = e.target.closest('.char');
  const i = [...charList.children].indexOf(el);
  doc.characters[i][k] = e.target.value;
  updateCharPlaceholders(el, doc.characters[i]);
  updateChips();
  scheduleSave();
});

charList.addEventListener('click', e => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  const i = [...charList.children].indexOf(e.target.closest('.char'));
  const c = doc.characters[i];
  // 本文の初登場で書く「田中蓮（２５）」。ふりがながあれば ｜田中蓮《たなかれん》（２５） にする
  if (act === 'copy') {
    const name = c.name.trim(), age = ageText(c.age.trim(), doc.ageTcy !== false);
    if (!name) return toast('名前を入力してください');
    const s = rubyMarkup(name, c.nameRuby.trim()) + (age ? `（${age}）` : '');
    navigator.clipboard.writeText(s).then(() => toast(`コピーしました：${s}`),
      err => toast('失敗しました：' + err.message, 4000));
    return;
  }
  if (act === 'del') {
    if (Object.values(c).some(Boolean) && !confirm(`「${c.name || c.label || '名前なし'}」を削除しますか？`)) return;
    doc.characters.splice(i, 1);
    renderCharacters();
  } else {
    const j = act === 'up' ? i - 1 : i + 1;
    [doc.characters[i], doc.characters[j]] = [doc.characters[j], doc.characters[i]];
    renderCharacters();
    // 続けて押せるように、動かした人物のボタンにフォーカスを移す
    charList.children[j].querySelector(`[data-act="${act}"]`).focus();
  }
  markHistoryStep();
  updateChips();
  scheduleSave();
});

$('#btn-add-char').onclick = () => {
  doc.characters.push(emptyCharacter());
  renderCharacters();
  charList.lastElementChild.querySelector('input').focus();
  markHistoryStep();
  scheduleSave();
};

// ---------- 本文エディタ（1段落＝1ブロック） ----------

const LABEL = { hashira: '柱', togaki: 'ト', serifu: 'セ' };
const blocksEl = $('#body-blocks');
let cur = 0;      // 編集中のブロック
let layout = { lines: [], rows: [] }; // rows[i] = ブロックiの行の通し番号

function blockEl(i) { return blocksEl.children[i]; }
function blockTa(i) { return blockEl(i)?.querySelector('textarea'); }
function indexOf(node) { return [...blocksEl.children].indexOf(node.closest('.blk')); }

function makeBlockEl(b) {
  const el = document.createElement('div');
  el.className = 'blk';
  el.innerHTML = `<button class="badge" tabindex="-1"><span></span></button>
    <div class="cells"><div class="render" aria-hidden="true"></div>
    <textarea rows="1" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea></div>
    <div class="marks" aria-hidden="true"></div>`;
  el.querySelector('textarea').value = b.text;
  setBlockType(el, b.type);
  return el;
}

function setBlockType(el, type) {
  el.className = `blk t-${type || 'none'}`;
  el.querySelector('.badge span').textContent = LABEL[type] || '？';
  el.querySelector('textarea').placeholder = type ? '' : '↑ 柱・ト書き・セリフを選んでください';
}

function renderBlocks() {
  blocksEl.replaceChildren(...doc.blocks.map(makeBlockEl));
  refreshLayout(true);
}

// 組版し直して、原稿用紙どおりの表示・ページ区切り・統計を更新する
function refreshLayout(all = false, changed = -1) {
  const lines = layoutBody(doc.blocks);
  const rows = doc.blocks.map(() => []);
  lines.forEach((l, g) => rows[l.block].push(g));
  layout = { lines, rows };

  // 空の段落（改行しただけ）は組版では行にならないが、編集画面では1行分あるので、
  // そこに書いたら何行目になるか（前までの行数＋前に続く空の段落の数）で区切りを出す
  let before = 0, emptyRun = 0;
  rows.forEach((gs, i) => {
    const virtual = gs.length ? -1 : before + emptyRun;
    if (gs.length) { before += gs.length; emptyRun = 0; } else emptyRun++;
    const el = blockEl(i);
    el.classList.toggle('gap', gs.length > 0 && lines[gs[0]].type === 'blank');
    if (all || i === changed) {
      // ルビ入力モードでは、タップで選べるよう1字ずつに段落の何文字目か（data-p）を付ける
      const warn = kutenWarnings(gs.map(g => lines[g]));
      let p = 0;
      el.querySelector('.render').innerHTML = gs.map(g => {
        const l = lines[g], p0 = p;
        p += l.chars.length;
        const charHtml = (ch, k) => {
          const n = Array.from(ch).length;
          const s = isTcy(ch) ? `<span class="tcy"><span style="font-size:${Math.min(1, 2 / n)}em">${escapeHtml(ch)}</span></span>`
            : MARK_RE.test(ch) ? `<span class="mark">${escapeHtml(Array.from(ch)[0])}<i>${ch.endsWith('゙') ? '゛' : '゜'}</i></span>` : escapeHtml(ch);
          const cls = [rubyMode && 'ch', warn.has(p0 + k) && 'kuten-warn'].filter(Boolean).join(' ');
          return cls ? `<span class="${cls}"${rubyMode ? ` data-p="${p0 + k}"` : ''}>${s}</span>` : s;
        };
        return `<div style="padding-left:${l.indent}em">${rubyHtml(l.chars, l.rubies, rubyTag, charHtml)}</div>`;
      }).join('');
    }
    // 半ページ（10行）ごとの区切り。偶数ノンブルの次からB5の次の紙
    const at = virtual >= 0 ? [[virtual, 0]] : gs.map(g => [g, lines[g].row]);
    const marks = at.filter(([g]) => g % LINES_PER_HALF === 0).map(([g, row]) => {
      const n = g / LINES_PER_HALF + 1;
      return `<div class="pmark${n % 2 ? ' sheet' : ''}" style="top:calc(${row} * var(--lh))"><span>P${n}</span></div>`;
    }).join('');
    if (el.dataset.marks !== marks) {
      el.dataset.marks = marks;
      el.querySelector('.marks').innerHTML = marks;
    }
  });

  const n = lines.length;
  const halves = Math.max(1, Math.ceil(n / LINES_PER_HALF));
  $('#body-stats').textContent = `本文 ${n}行 ／ ノンブル ${halves}（B5 ${Math.ceil(halves / 2)}枚・20×20換算 ${(n / 20).toFixed(1)}枚）`;
  updateCaret();
}

// セリフの「。」」は書かない決まりなので、「。」のマスに色を付けて知らせる。
// 「。。」」のように2つ以上続くのはわざとなので付けない。段落の何文字目かの集まりを返す
function kutenWarnings(paraLines) {
  const out = new Set();
  if (paraLines[0]?.type !== 'serifu') return out;
  const chars = paraLines.flatMap(l => l.chars);
  chars.forEach((ch, k) => {
    if (ch === '。' && chars[k + 1] === '」' && chars[k - 1] !== '。') out.add(k);
  });
  return out;
}

// 段落の上に出すルビ。原稿用紙と同じく rubySpread の範囲に1字ずつ均等に並べる（1em＝親文字1字）
const RUBY_SIZE = 0.42; // ルビ1字の大きさ（em）

function rubyTag(base, ruby, r) {
  const kana = Array.from(r.ruby);
  const { start, span } = rubySpread(r.len, kana.length, RUBY_SIZE);
  return `<span class="rb">${base}<span class="rt" style="left:${start}em;width:${span}em">${
    kana.map(ch => `<span>${escapeHtml(ch)}</span>`).join('')}</span></span>`;
}

// 入力中のブロックは、ブラウザの折り返しが組版より1行多くなることがあるので高さを合わせる
function fitBlock(i) {
  const el = blockEl(i);
  const ta = blockTa(i);
  if (!el || !ta) return;
  ta.style.height = 'auto';
  const gap = el.classList.contains('gap') ? parseFloat(getComputedStyle(el).lineHeight) : 0;
  el.querySelector('.cells').style.minHeight = ta.scrollHeight + gap + 'px';
  ta.style.height = '';
}

function updateCaret() {
  const { lines, rows } = layout;
  const ta = blockTa(cur);
  const total = Math.max(1, Math.ceil(lines.length / LINES_PER_HALF));
  let g = lines.findIndex(l => l.block >= cur);
  if (g < 0) g = lines.length;
  const gs = rows[cur] || [];
  if (ta && gs.length) {
    const c = parseRuby(ta.value.slice(0, ta.selectionStart)).chars.length; // ルビ・縦中横の記号は数えない
    let acc = 0;
    g = gs[gs.length - 1];
    for (const k of gs) {
      acc += lines[k].chars.length;
      if (c < acc) { g = k; break; }
    }
  }
  $('#caret-pos').textContent = `P${Math.floor(g / LINES_PER_HALF) + 1}・${g % LINES_PER_HALF + 1}行目 ／ 全${total}P`;
  fitText($('#caret-pos'));
  drawCaret();
}

// 入力中の段落（textarea）では、半角英数は font-variant-east-asian: full-width で全角の幅になるが、
// 半角スペースだけは細いままなので、後ろの字がマス目からずれる（組版では全角スペースになるので1マス空く）。
// 全角スペースとの幅の差を測って、半角スペースの後ろに空ける（word-spacing。style.css の --space-fix）。
// PCのChromeなどでは full-width の指定で半角スペースも全角の幅になるので、textarea と同じ指定の要素で実際の幅を測る
// （canvas では full-width が効かず、差を足しすぎて空きすぎる）
function fitSpaceWidth() {
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font-size:100px;letter-spacing:0;' +
    'font-variant-east-asian:full-width;font-kerning:none;font-family:var(--paper-font)';
  document.body.append(probe);
  const width = s => { probe.textContent = s; return probe.getBoundingClientRect().width; };
  const gap = (width('　　') - width('　 ')) / 100;
  probe.remove();
  const root = document.documentElement.style;
  if (gap > 0.01 && gap < 1) root.setProperty('--space-fix', gap.toFixed(4) + 'em');
  else root.removeProperty('--space-fix');
}
fitSpaceWidth();
document.fonts?.ready.then(fitSpaceWidth);

// iPhone・iPadのSafariは、行間の広いtextareaのカーソルを行の高さいっぱいの長さで、字の下端から上に伸ばして描くので、
// 行間の半分だけ上の行にはみ出して見える。本物のカーソルは透明にし（.ios-caret）、マスの中央に自前のカーソルを描く
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
if (IOS) document.documentElement.classList.add('ios-caret');
const caretEl = document.createElement('span');
caretEl.className = 'fake-caret';
caretEl.setAttribute('aria-hidden', 'true');

function drawCaret() {
  if (!IOS) return;
  const ta = blockTa(cur);
  if (!ta || document.activeElement !== ta || ta.selectionStart !== ta.selectionEnd) return caretEl.remove();
  // 写しのカーソルの位置に幅0の印を置いて、折り返しも含めた位置を測る。
  // 印は行の高さいっぱいにして行の上にそろえ（中身のない inline-block は字の並びの線に乗り、行の上より上下にずれる）、
  // 念のため行の高さの倍数に丸める
  const cs = getComputedStyle(ta);
  const lh = parseFloat(cs.lineHeight);
  const m = document.createElement('div');
  for (const p of MIRROR_PROPS) m.style[p] = cs[p];
  Object.assign(m.style, { position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', padding: `0 ${cs.paddingRight} 0 ${cs.paddingLeft}` });
  const mark = document.createElement('span');
  Object.assign(mark.style, { display: 'inline-block', width: '0', height: lh + 'px', verticalAlign: 'top' });
  m.append(ta.value.slice(0, ta.selectionStart), mark);
  document.body.append(m);
  caretEl.style.left = ta.offsetLeft + mark.offsetLeft + 'px';
  caretEl.style.top = ta.offsetTop + Math.round(mark.offsetTop / lh) * lh + 'px';
  m.remove();
  // 動かすたびに点滅をはじめからにする（動かしている間は消えないように）
  caretEl.style.animation = 'none';
  if (caretEl.parentElement !== ta.parentElement) ta.parentElement.append(caretEl);
  void caretEl.offsetWidth;
  caretEl.style.animation = '';
}

// ツールバーの説明や位置の表示は、狭い画面で収まらないときは途中で切らずに隠す
function fitText(el) {
  el.classList.remove('clip');
  el.classList.toggle('clip', el.scrollWidth > el.clientWidth);
}

function fitToolbarTexts() {
  for (const id of ['#caret-pos', '#select-count', '#ruby-count']) fitText($(id));
}
window.addEventListener('resize', fitToolbarTexts);

function updateToolbar() {
  const type = doc?.blocks[cur]?.type;
  const types = $('#type-buttons');
  // iPhoneでは色を変えたボタンの文字の上下に前の色が線のように残るので、
  // 色が変わるボタンは作り直して入れ替える（押したときの処理はツールバー側で受けている）
  for (const b of [...types.children]) {
    const on = b.dataset.type === type;
    if (b.classList.contains('on') === on) continue;
    const nb = b.cloneNode(true);
    nb.classList.toggle('on', on);
    b.replaceWith(nb);
  }
  types.classList.toggle('need', !type);
}

function focusBlock(i, caret) {
  const ta = blockTa(i);
  if (!ta) return;
  ta.focus();
  const c = caret ?? ta.value.length;
  ta.setSelectionRange(c, c);
}

function blockChanged(i) {
  refreshLayout(false, i);
  updateGhosts(); // 名前の分の字下げで折り返しが変わるので、高さを合わせる前に
  fitBlock(i);
  updateToolbar();
  clearTimeout(updateChips.timer);
  updateChips.timer = setTimeout(updateChips, 1500);
  scheduleSave();
}

// ブロックiの後ろに新しいブロックを入れる
function insertBlocks(i, list) {
  doc.blocks.splice(i + 1, 0, ...list);
  const ref = blockEl(i + 1);
  for (const b of list) blocksEl.insertBefore(makeBlockEl(b), ref);
  refreshLayout(true);
  scheduleSave();
}

function removeBlock(i) {
  doc.blocks.splice(i, 1);
  blockEl(i).remove();
}

function setType(i, type) {
  const b = doc.blocks[i];
  if (!b) return;
  delete blockEl(i).dataset.auto; // ボタンで選んだ種類は自動判定で変えない
  if (b.type === type) return;
  const ta = blockTa(i);
  let caret = ta.selectionStart;
  if ((b.type === 'hashira' && HASHIRA_RE.test(b.text)) || (b.type === 'serifu' && LEAD_SPACE_RE.test(b.text))) {
    b.text = b.text.slice(1);
    caret = Math.max(0, caret - 1);
  }
  if (type === 'hashira' && !HASHIRA_RE.test(b.text)) {
    b.text = '○' + b.text;
    caret++;
  }
  // 名前のないト書きとセリフを切り替えたら、カーソルは文の終わりへ（続けて書くか、名前のボタンを押す）
  if ((b.type === 'togaki' && type === 'serifu') || (b.type === 'serifu' && type === 'togaki')) {
    if (!SERIFU_RE.test(b.text)) caret = b.text.length;
  }
  b.type = type;
  ta.value = b.text;
  setBlockType(blockEl(i), type);
  ta.setSelectionRange(caret, caret);
  blockChanged(i);
}

// 書き出しから種類を判定する：「○」で柱、空白3つでト書き、名前「でセリフ。
// 種類が未選択か、改行で自動的にト書きになった段落だけが対象
function detectType(i, composing) {
  const b = doc.blocks[i];
  const el = blockEl(i);
  if (b.type && !(b.type === 'togaki' && el.dataset.auto)) return;
  const ta = blockTa(i);
  let type = null;
  if (HASHIRA_RE.test(b.text)) type = 'hashira';
  else if (SERIFU_RE.test(b.text)) type = 'serifu';
  else if (!b.type && !composing && /^[ 　]{3}/.test(b.text)) {
    // 字下げはト書きが自動でするので、入力した空白3つは消す
    const caret = Math.max(0, ta.selectionStart - 3);
    b.text = b.text.slice(3);
    ta.value = b.text;
    ta.setSelectionRange(caret, caret);
    type = 'togaki';
  }
  if (!type || type === b.type) return;
  b.type = type;
  setBlockType(el, type);
  delete el.dataset.auto;
}

// 最後に入力していた段落。別の段落に移ったら、そのセリフの閉じていない「」」を補う
let lastTa = null;
blocksEl.addEventListener('focusin', e => {
  if (e.target.tagName !== 'TEXTAREA') return;
  if (lastTa && lastTa !== e.target && lastTa.isConnected) closeSerifuOnLeave(indexOf(lastTa));
  lastTa = e.target;
  cur = indexOf(e.target);
  updateGhosts();
  fitBlock(cur);
  updateToolbar();
  updateCaret();
});
blocksEl.addEventListener('focusout', e => {
  if (e.target.tagName !== 'TEXTAREA') return;
  e.target.closest('.cells').style.minHeight = '';
  e.target.style.textIndent = '';
  nameGhost.remove();
  closeGhost.remove();
  caretEl.remove();
});
document.addEventListener('selectionchange', () => {
  if (document.activeElement?.closest?.('#body-blocks')) updateCaret();
});

// iPhoneではキーボードが出ると、見えている範囲だけが縮んで下にずれる。
// 編集画面をその範囲に合わせ（#view-edit の --vv-top / --vv-h）、ページ自体はスクロールさせない
if (window.visualViewport) {
  const vv = window.visualViewport;
  const root = document.documentElement;
  // 段落をタップしてからキーボードが出て位置が落ち着くまで、画面を背景色で覆っておく
  const veil = $('#veil');
  // 覆いの濃さ（0〜1）。「…/index.html?veil=0.7」で開くと変えられ、この端末に覚えておく（試すため）
  const veilParam = new URLSearchParams(location.search).get('veil');
  if (veilParam !== null) localStorage.setItem('veilOpacity', veilParam);
  const veilOpacity = parseFloat(localStorage.getItem('veilOpacity'));
  if (veilOpacity >= 0 && veilOpacity <= 1) root.style.setProperty('--veil-opacity', veilOpacity);
  let settleTimer, veilLimit;
  const uncover = () => {
    clearTimeout(settleTimer);
    clearTimeout(veilLimit);
    if (veil.hidden || veil.classList.contains('fade')) return;
    veil.classList.add('fade');
    setTimeout(() => { if (veil.classList.contains('fade')) veil.hidden = true; }, 200);
  };
  const waitSettle = ms => { clearTimeout(settleTimer); settleTimer = setTimeout(uncover, ms); };
  // 指で段落をタップしたときだけ覆う（PCのクリックや、改行で次の段落へ進むときは画面が動かないので覆わない）
  let tappedAt = 0;
  blocksEl.addEventListener('pointerdown', e => { if (e.pointerType === 'touch') tappedAt = performance.now(); });
  blocksEl.addEventListener('focusin', e => {
    if (e.target.tagName !== 'TEXTAREA' || selecting) return;
    if (performance.now() - tappedAt > 1000) return;
    veil.classList.remove('fade');
    veil.hidden = false;
    waitSettle(300); // 外付けキーボードなどで画面が動かないときも消えるように
    clearTimeout(veilLimit);
    veilLimit = setTimeout(uncover, 900);
  });

  let lastTop = 0, lastH = vv.height;
  const fit = () => {
    if (vv.offsetTop !== lastTop || vv.height !== lastH) {
      lastH = vv.height;
      if (!veil.hidden) waitSettle(150);
    }
    const editing = !$('#view-edit').hidden;
    // 入力を始めるとページ全体が上に送られる。編集画面を元の位置に戻し、
    // 送られた分だけ中身を同じだけスクロールして、文字の見える位置は変えない（画面が行ったり来たりしないように）
    let shift = vv.offsetTop - lastTop;
    lastTop = vv.offsetTop;
    if (editing && (scrollX || scrollY)) {
      shift += scrollY;
      window.scrollTo(0, 0);
    }
    root.style.setProperty('--vv-top', vv.offsetTop + 'px');
    root.style.setProperty('--vv-h', vv.height + 'px');
    root.classList.toggle('kb', innerHeight - vv.height > 120);
    if (editing && shift) panelsEl.scrollTop += shift; // 下の余白が付いてから送る
    if (debugViewport) {
      const r = $('#view-edit').getBoundingClientRect();
      debugViewport.textContent = `vv ${Math.round(vv.offsetTop)}/${Math.round(vv.height)} win ${Math.round(scrollY)}/${innerHeight} edit ${Math.round(r.top)}/${Math.round(r.height)}`;
    }
  };
  // 「…/index.html?debug」で開くと、画面の位置の値を左上に出す（不具合を調べるため）
  const debugViewport = location.search.includes('debug') && $('#view-edit').appendChild(document.createElement('div'));
  if (debugViewport) debugViewport.style.cssText = 'position:absolute;left:4px;bottom:4px;z-index:99;font:11px monospace;background:#000c;color:#fff;padding:2px 4px;pointer-events:none';
  // キーボードが出入りするあいだは、通知が遅れたり来なかったりするので、しばらく毎フレーム合わせる
  let until = 0;
  const watch = () => {
    fit();
    const loop = () => { fit(); if (performance.now() < until) requestAnimationFrame(loop); };
    if (performance.now() >= until) requestAnimationFrame(loop);
    until = performance.now() + 1000;
  };
  vv.addEventListener('resize', watch);
  vv.addEventListener('scroll', watch);
  window.addEventListener('scroll', watch, { passive: true });
  document.addEventListener('focusin', watch);
  document.addEventListener('focusout', watch);
  document.addEventListener('input', watch);
  fit();
}

// 入力中の段落がツールバーの下やキーボードに隠れたら、見えるところまで送る
function revealCaretBlock() {
  const ta = document.activeElement;
  if (!ta?.closest?.('#body-blocks')) return;
  const r = ta.getBoundingClientRect();
  const top = $('#toolbar').getBoundingClientRect().bottom + 8;
  const bottom = panelsEl.getBoundingClientRect().bottom - 8;
  // 長い段落は先頭まで戻すとカーソルが下に隠れるので、末尾を見せる
  if (r.top < top && r.height < bottom - top) panelsEl.scrollTop -= top - r.top;
  else if (r.bottom > bottom) panelsEl.scrollTop += Math.min(r.bottom - bottom, r.top - top);
}
blocksEl.addEventListener('focusin', () => setTimeout(revealCaretBlock, 350)); // キーボードが出てから

// 余白やバッジを押したら、そのブロック（なければ最後のブロック）を編集。
// 押したときに入力中の段落が終わると、その段落の高さが変わって下の段落が上下にずれ、
// 離したときには別の段落の上にいることがある。クリックは押した段落と離した段落の共通の親（本文の欄）で起き、
// 段落の外を押したと見なされて最後の段落へ飛んでしまうので、押したときの段落を使う
let downBlk = null;
blocksEl.addEventListener('pointerdown', e => { downBlk = e.target.closest('.blk'); }, true);
blocksEl.addEventListener('click', e => {
  const down = downBlk;
  downBlk = null;
  if (selecting) {
    if (dragged) dragged = false;
    else selectBlock(e.target.closest('.blk'));
    return;
  }
  if (rubyMode) return tapRubyChar(e.target.closest('.ch'));
  if (e.target.tagName === 'TEXTAREA' || (down && down.querySelector('textarea') === document.activeElement)) return;
  const el = down || e.target.closest('.blk');
  focusBlock(el ? indexOf(el) : doc.blocks.length - 1);
});

// 別のウィンドウやアプリへ移っても、ブラウザは入力中の段落を覚えていて、戻ったときにその段落へ入力を戻す。
// そのため戻るときに別の段落を押しても、元の段落に戻ってしまう（高さが変わって下の段落がずれることもある）。
// 入力が戻ると、入力中の段落を見える所まで送る処理（revealCaretBlock）で画面もその段落まで飛ぶ。
// また、macOSでは別のアプリから戻るときの1回目のクリックがページに届かないことがあり、押した段落がわからない。
// そこで離れるときに入力をいったん終えておき、戻ったあと何も押さずにキーを打ち始めたら（⌘+Tabで戻ったときなど）、
// 元の段落の元の位置に入力を戻して、そのキーをそこに入れる
let awayFrom = null;
window.addEventListener('blur', () => {
  const ta = document.activeElement;
  if (ta?.tagName !== 'TEXTAREA' || !ta.closest('#body-blocks')) return;
  awayFrom = { ta, start: ta.selectionStart, end: ta.selectionEnd };
  ta.blur();
});
// どこかを押したり、ほかの欄に入力が移ったりしたら、元の段落には戻さない
window.addEventListener('pointerdown', () => { awayFrom = null; }, true);
document.addEventListener('focusin', () => { awayFrom = null; });
document.addEventListener('keydown', e => {
  const away = awayFrom;
  if (!away || e.metaKey || e.ctrlKey || e.altKey || ['Shift', 'Meta', 'Control', 'Alt', 'CapsLock', 'Tab', 'Escape'].includes(e.key)) return;
  const a = document.activeElement;
  if ((a && a !== document.body) || !away.ta.isConnected || $('#view-edit').hidden) return;
  awayFrom = null;
  // キーを押している途中で入力欄に移ると、その文字は移った先に入る
  away.ta.focus();
  away.ta.setSelectionRange(away.start, away.end);
}, true);

// 入力していない段落に見えているのは組版した文字で、その上に透明なtextareaが重なっている。
// textareaの中の文字はルビ・縦中横の記号や柱の空白を含み、折り返しの位置も禁則処理と違うので、
// ブラウザが決めるカーソルの位置は、見えている字の位置からずれる。
// 押したときに見えていた字のマスを覚えておき、離したあとでそのマスに当たる元の文字列の位置へカーソルを置き直す
let tapCell = null, tapGen = 0, keyedAfter = 0;
document.addEventListener('keydown', () => { keyedAfter = performance.now(); }, true);
function startTap(e) {
  const ta = e.target;
  if (selecting || rubyMode || ta.tagName !== 'TEXTAREA' || ta === document.activeElement) return null;
  const r = ta.closest('.cells').getBoundingClientRect();
  return { ta, x: e.clientX - r.left, y: e.clientY - r.top, t: performance.now() };
}
blocksEl.addEventListener('pointerdown', e => { tapCell = startTap(e); });
// 別のウィンドウから戻るときのクリックでは、押したことが届かず離したことだけが届くことがある
blocksEl.addEventListener('pointerup', e => { if (!tapCell) tapCell = startTap(e); });
blocksEl.addEventListener('click', () => {
  const tap = tapCell;
  tapCell = null;
  // 段落がずれて離した位置が別の段落になると、クリックは本文の欄で起きるので、押したtextareaかどうかは見ない
  if (!tap || performance.now() - tap.t > 1500) return;
  const ta = tap.ta;
  if (document.activeElement === ta && ta.selectionStart !== ta.selectionEnd) return; // ドラッグで範囲を選んだときはそのまま
  const pos = rawPosAt(indexOf(ta), tap.x, tap.y) ?? ta.value.length;
  const place = () => {
    if (!ta.isConnected) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    updateCaret();
  };
  place();
  // 別のウィンドウから戻るときのクリックでは、ブラウザがあとから前に入力していた段落へ入力を戻すことがあるので、
  // しばらくのあいだ、押した段落から外れていたら戻す
  // （そのあいだに別の段落を押したり、キーで段落を移ったりしたら、そちらを優先する）
  const gen = ++tapGen;
  for (const ms of [50, 150, 300]) {
    setTimeout(() => {
      if (gen !== tapGen || tapCell || keyedAfter > tap.t) return;
      if (document.activeElement !== ta && document.activeElement?.closest?.('#body-blocks')) place();
    }, ms);
  }
});

// 段落iの組版で、左上から (x, y) px のマスの前に当たる元の文字列の位置
function rawPosAt(i, x, y) {
  const gs = layout.rows[i];
  const b = doc.blocks[i];
  if (!gs?.length) return null;
  const st = getComputedStyle(blockEl(i));
  const lh = parseFloat(st.lineHeight), em = parseFloat(st.fontSize);
  const row = Math.max(0, Math.min(gs.length - 1, Math.floor(y / lh)));
  const lines = gs.map(g => layout.lines[g]);
  if (lines[row].type === 'blank') return 0;
  let p = 0;
  for (let k = 0; k < row; k++) p += lines[k].chars.length;
  const l = lines[row];
  p += Math.max(0, Math.min(l.chars.length, Math.round(x / em - l.indent)));
  const map = rubyMap(i);
  if (p >= map.length || !map[p]) return b.text.length;
  const c = map[p];
  // ルビの親文字の頭なら「｜」の前に置く
  if (c.m && map[p - 1]?.m !== c.m) return c.m.index;
  return c.at;
}

// 改行した次の段落の種類。柱・ト書き・セリフの次はト書き
function nextType(type) {
  return type ? 'togaki' : null;
}

// 「「」のあとが「」」で閉じていないセリフ（「「」が無ければ閉じていないとはしない）
function openSerifu(b) {
  return b?.type === 'serifu' && b.text.lastIndexOf('「') > b.text.lastIndexOf('」');
}

// セリフの途中で改行したり別の段落へ移ったりしたら、閉じていない「」」を補う
function closeSerifu(i) {
  const b = doc.blocks[i];
  if (!openSerifu(b)) return false;
  b.text = b.text.replace(/[\s　]+$/, '') + '」';
  blockTa(i).value = b.text;
  return true;
}

function closeSerifuOnLeave(i) {
  if (closeSerifu(i)) blockChanged(i);
}

// セリフの途中で改行したら、送られる文の末尾の「」」は捨てる（前の段落に closeSerifu で付け直すので2つにならない）
function dropTrailingClose(b, after) {
  return openSerifu(b) && !after.includes('「') ? after.replace(/」[\s　]*$/, '') : after;
}

// 段落iをカーソルの位置で分けたあと（段落iには前半が入っている）、後半を次の段落にする
function splitBlock(i, after) {
  const b = doc.blocks[i];
  after = dropTrailingClose(b, after);
  closeSerifu(i);
  blockChanged(i);
  const type = nextType(b.type);
  insertBlocks(i, [{ type, text: after.replace(/^[\s　]+/, '') }]);
  if (type) blockEl(i + 1).dataset.auto = '1';
  focusBlock(i + 1, 0);
}

// 以前のセリフの続き（行頭が空白）は、空白を消したら種類を選ぶ前に戻す
const LEAD_SPACE_RE = /^[\s　]/;

// 改行キーで段落を分ける（変換の確定では beforeinput の改行は来ない）
blocksEl.addEventListener('beforeinput', e => {
  if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return;
  e.preventDefault();
  const i = indexOf(e.target);
  const b = doc.blocks[i];
  const ta = e.target;
  if (!b.type && !b.text.trim()) return;
  const after = b.text.slice(ta.selectionEnd);
  b.text = b.text.slice(0, ta.selectionStart);
  ta.value = b.text;
  splitBlock(i, after);
});

blocksEl.addEventListener('input', e => {
  const i = indexOf(e.target);
  const b = doc.blocks[i];
  const ta = e.target;
  const [first, ...rest] = ta.value.split('\n');
  const hadMark = LEAD_SPACE_RE.test(b.text);
  b.text = first;
  // 柱の「○」やセリフの続きの行頭スペースを消したら、種類を選ぶ前に戻る
  if ((b.type === 'hashira' && !HASHIRA_RE.test(b.text)) ||
      (b.type === 'serifu' && hadMark && !LEAD_SPACE_RE.test(b.text))) {
    b.type = null;
    setBlockType(blockEl(i), null);
  }
  detectType(i, e.isComposing);
  if (!rest.length) return blockChanged(i);

  // 変換の確定などで改行が1つだけ入ったら、改行キーと同じに分ける
  const caretInRest = ta.value.length - ta.selectionEnd;
  ta.value = first;
  if (rest.length === 1 && caretInRest === rest[0].length) return splitBlock(i, rest[0]);

  // 貼り付けなどで複数行が入ったら、行ごとにブロックへ分ける（種類は推定）
  blockChanged(i);
  const added = textToBlocks(rest.join('\n'));
  if (!added.length) {
    // 改行だけが入ったとき（改行キーと同じ扱い）
    closeSerifu(i);
    blockChanged(i);
    added.push({ type: nextType(b.type), text: '' });
  }
  insertBlocks(i, added);
  const last = i + added.length;
  focusBlock(last, Math.max(0, doc.blocks[last].text.length - caretInRest));
});

blocksEl.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  const ta = e.target;
  if (ta.tagName !== 'TEXTAREA') return;
  const i = indexOf(ta);
  const b = doc.blocks[i];
  const s = ta.selectionStart;
  const collapsed = s === ta.selectionEnd;

  if (e.key === 'Backspace' && collapsed && s === 0) {
    if (b.type && !b.text) {
      // 空の段落で後退すると、種類を選ぶ前に戻る
      e.preventDefault();
      b.type = null;
      setBlockType(blockEl(i), null);
      blockChanged(i);
    } else if (i > 0) {
      // 前の段落とつなげる
      e.preventDefault();
      const prev = doc.blocks[i - 1];
      const caret = prev.text.length;
      prev.text += b.text;
      blockTa(i - 1).value = prev.text;
      removeBlock(i);
      focusBlock(i - 1, caret);
      blockChanged(i - 1);
      refreshLayout(true);
    }
  } else if (e.key === 'Delete' && collapsed && s === ta.value.length && i < doc.blocks.length - 1) {
    e.preventDefault();
    b.text += doc.blocks[i + 1].text;
    ta.value = b.text;
    removeBlock(i + 1);
    ta.setSelectionRange(s, s);
    blockChanged(i);
    refreshLayout(true);
  } else if ((e.key === 'ArrowUp' || e.key === 'ArrowLeft') && collapsed && s === 0 && i > 0) {
    e.preventDefault();
    focusBlock(i - 1);
  } else if ((e.key === 'ArrowDown' || e.key === 'ArrowRight') && collapsed && s === ta.value.length && i < doc.blocks.length - 1) {
    e.preventDefault();
    focusBlock(i + 1, 0);
  }
});

// ---------- ツールバー ----------

// 名前のボタン。人物表にある名前のルビは、人物表のふりがなに合わせる
function updateChips() {
  if (!doc) return;
  const names = new Map();
  for (const n of serifuNames(doc.blocks)) names.set(n.name, n.ruby);
  for (const n of characterNames(doc.characters)) names.set(n.name, n.ruby);
  $('#name-chips').replaceChildren(...[...names].map(([name, ruby]) => {
    const b = document.createElement('button');
    b.dataset.insert = 'name';
    b.dataset.name = name;
    b.dataset.ruby = ruby;
    if (ruby) {
      b.className = 'has-ruby';
      b.innerHTML = `<ruby>${escapeHtml(name)}<rt>${escapeHtml(ruby)}</rt></ruby>`;
    } else {
      b.textContent = name;
    }
    return b;
  }));
}

function insertText(text, caretOffset = text.length) {
  const ta = blockTa(cur);
  if (!ta) return;
  const start = ta.selectionStart;
  ta.setRangeText(text, start, ta.selectionEnd, 'end');
  ta.selectionStart = ta.selectionEnd = start + caretOffset;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

// 名前のボタン。セリフの途中なら話す人の名前を入れ替え、ト書き（空でも）なら名前だけを入れる。
// それ以外（空の段落など）は、次の段落に 名前「 を書き出す（「」」は改行したときに入る）
function insertName(name, ruby) {
  const b = doc.blocks[cur];
  const markup = rubyMarkup(name, ruby);
  const m = b.type === 'serifu' && b.text.match(SERIFU_RE);
  if (m) {
    if (parseRuby(m[1]).text === name) return;
    // カーソルはセリフの中の同じ位置のまま。名前の中にあったときは「の後ろへ
    const ta = blockTa(cur);
    const shift = markup.length - m[1].length;
    const caret = Math.max(ta.selectionStart + shift, markup.length + 1);
    ta.setRangeText(markup, 0, m[1].length);
    ta.selectionStart = ta.selectionEnd = caret;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (namelessSerifu(b)) {
    // ト書きで書いてからセリフに変えた段落は、うっすら出していた「名前「」のところに名前を入れる。
    // カーソルは文の終わり（「」」は改行したときに入る）
    const ta = blockTa(cur);
    ta.value = markup + (b.text.startsWith('「') ? '' : '「') + b.text;
    const caret = ta.value.length - (/」$/.test(ta.value) ? 1 : 0);
    ta.selectionStart = ta.selectionEnd = caret;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (b.type === 'togaki') {
    insertText(markup);
  } else {
    startBlock('serifu', markup + '「');
  }
}

// ボタンを押してもキーボードが閉じないように、フォーカスを奪わない
$('#toolbar').addEventListener('pointerdown', e => {
  if (e.target.closest('button')) e.preventDefault();
});
$('#toolbar').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (b?.dataset.move && e.detail === 0) return moveCaret(b.dataset.move); // キーボードで押したとき（指やマウスは pointerdown で動かす）
  if (!b || !doc || !(b.dataset.type || b.dataset.insert)) return;
  if (!blockTa(cur)) cur = doc.blocks.length - 1;
  // キーボードが閉じるなどでフォーカスが外れていても、外れる前のカーソルの位置に戻す（末尾へ飛ばさない）
  if (document.activeElement !== blockTa(cur)) focusBlock(cur, blockTa(cur).selectionStart);
  if (b.dataset.type) return setType(cur, b.dataset.type);

  const kind = b.dataset.insert;
  if (kind === 'kakko') insertText('「」', 1);
  else if (kind === 'name') insertName(b.dataset.name, b.dataset.ruby);
  else if (kind === 'batsu') startBlock('togaki', '　×　　　×　　　×');
  else insertText(kind);
});

// ---------- 矢印のボタン ----------
// ［ボタン切替］で、名前などのボタンと矢印のボタンを切り替える

$('#btn-arrows').addEventListener('click', () => {
  const on = $('#toolbar').classList.toggle('arrows');
  $('#btn-arrows').setAttribute('aria-pressed', on);
  $('.toolbar-row.inserts').scrollLeft = 0;
});

// 長押しでくり返し動かす。
// iPhoneでは指で押した瞬間でないと別の段落に移れない（キーボードが閉じる）ので、くり返しは段落の端で止める
let moveTimer = null;
function stopMoving() { clearTimeout(moveTimer); moveTimer = null; }
$('#toolbar').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-move]');
  if (!b || !doc) return;
  stopMoving();
  moveCaret(b.dataset.move);
  const repeat = delay => {
    moveTimer = setTimeout(() => { if (moveCaret(b.dataset.move, true)) repeat(80); }, delay);
  };
  repeat(400);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) $('#toolbar').addEventListener(type, stopMoving);
// iPhoneで長押しや2度押しをすると、ボタンの文字の選択や拡大が始まってカーソルが外れるので止める
$('#toolbar').addEventListener('touchstart', e => {
  if (e.target.closest('[data-move]')) e.preventDefault();
}, { passive: false });

// 入力中の段落は textarea の文字がそのまま見えるので、ブラウザが折り返した見た目どおりに動かす。
// 同じ書式の写しを作り、カーソルを置ける位置ごとに行（top）と横の位置（left）を測る
const MIRROR_PROPS = ['boxSizing', 'width', 'paddingLeft', 'paddingRight', 'fontFamily', 'fontSize', 'fontWeight',
  'fontVariantEastAsian', 'fontKerning', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'whiteSpace', 'lineBreak', 'wordBreak', 'overflowWrap'];

function caretPositions(ta) {
  const cs = getComputedStyle(ta);
  const m = document.createElement('div');
  for (const p of MIRROR_PROPS) m.style[p] = cs[p];
  Object.assign(m.style, { position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', padding: `0 ${cs.paddingRight} 0 ${cs.paddingLeft}` });
  const ats = [];
  for (let k = 0; k < ta.value.length;) {
    const ch = String.fromCodePoint(ta.value.codePointAt(k));
    const s = document.createElement('span');
    s.textContent = ch;
    m.append(s);
    ats.push(k);
    k += ch.length;
  }
  m.append(document.createElement('span')); // 末尾
  ats.push(ta.value.length);
  document.body.append(m);
  const out = [...m.children].map((s, k) => ({ at: ats[k], top: s.offsetTop, left: s.offsetLeft }));
  m.remove();
  return out;
}

// 入力中のセリフに、まだ書いていない部分をうっすら出す。
// 名前のないセリフ（ト書きから変えたときなど）は頭に「名前「」を出して名前のボタンへ誘い、
// 閉じていなければ末尾に「」」を出す（改行すると closeSerifu で本当に入る）
function ghostEl(text) {
  const g = document.createElement('span');
  g.className = 'input-ghost';
  g.textContent = text;
  g.setAttribute('aria-hidden', 'true');
  return g;
}
const nameGhost = ghostEl('');
const closeGhost = ghostEl('」');

function namelessSerifu(b) {
  return b?.type === 'serifu' && b.text.trim() && !LEAD_SPACE_RE.test(b.text) && !SERIFU_RE.test(b.text);
}

function updateGhosts() {
  const ta = blockTa(cur);
  const b = doc.blocks[cur];
  const focused = ta && document.activeElement === ta;
  const prefix = focused && namelessSerifu(b) ? '名前' + (b.text.startsWith('「') ? '' : '「') : '';
  if (prefix) {
    // 1行目の頭を名前の分だけ空ける（セリフは 1em のぶら下げなので、その分を引く）
    ta.style.textIndent = `${prefix.length - 1}em`;
    nameGhost.textContent = prefix;
    nameGhost.style.left = ta.offsetLeft + 'px';
    nameGhost.style.top = ta.offsetTop + 'px';
    ta.parentElement.append(nameGhost);
  } else {
    if (ta) ta.style.textIndent = '';
    nameGhost.remove();
  }
  if (!focused || !openSerifu(b)) return closeGhost.remove();
  // 写しの末尾に「」」を置いて、折り返しも含めた位置を測る
  const cs = getComputedStyle(ta);
  const m = document.createElement('div');
  for (const p of MIRROR_PROPS) m.style[p] = cs[p];
  Object.assign(m.style, { position: 'absolute', left: '-9999px', top: '0', visibility: 'hidden', padding: `0 ${cs.paddingRight} 0 ${cs.paddingLeft}` });
  const end = document.createElement('span');
  end.textContent = '」';
  end.style.display = 'inline-block'; // offsetTop を文字の上ではなく行の上で測る
  m.append(ta.value.replace(/[\s　]+$/, ''), end);
  document.body.append(m);
  closeGhost.style.left = end.offsetLeft + 'px';
  closeGhost.style.top = ta.offsetTop + end.offsetTop + 'px';
  m.remove();
  ta.parentElement.append(closeGhost);
}

// 動かせたら true。inBlock なら段落をまたがない
function moveCaret(dir, inBlock = false) {
  if (!blockTa(cur)) cur = doc.blocks.length - 1;
  const ta = blockTa(cur);
  if (document.activeElement !== ta) ta.focus();
  const i = cur, last = doc.blocks.length - 1;
  const s = ta.selectionStart, e = ta.selectionEnd;

  if (dir === 'left' || dir === 'right') {
    const v = ta.value;
    if (s === e && (dir === 'left' ? s === 0 : s === v.length) && inBlock) return false;
    if (s !== e) {
      const p = dir === 'left' ? s : e;
      ta.setSelectionRange(p, p);
    } else if (dir === 'left') {
      if (s > 0) {
        const p = s - (s > 1 && /[\uDC00-\uDFFF]/.test(v[s - 1]) ? 2 : 1);
        ta.setSelectionRange(p, p);
      } else if (i > 0) focusBlock(i - 1);
    } else if (s < v.length) {
      const p = s + (v.codePointAt(s) > 0xFFFF ? 2 : 1);
      ta.setSelectionRange(p, p);
    } else if (i < last) focusBlock(i + 1, 0);
    showCaretLine();
    return true;
  }

  // 上下は、1行上・下の、横の位置がいちばん近いところへ。段落の端では前後の段落の最後・最初の行へ
  const pos = caretPositions(ta);
  const c = dir === 'up' ? s : e;
  const here = pos.find(p => p.at === c) || pos[pos.length - 1];
  const tops = [...new Set(pos.map(p => p.top))];
  const r = tops.indexOf(here.top) + (dir === 'up' ? -1 : 1);
  let j = i, line = null;
  if (r >= 0 && r < tops.length) {
    line = pos.filter(p => p.top === tops[r]);
  } else {
    j = i + (dir === 'up' ? -1 : 1);
    if (j < 0 || j > last) {
      // いちばん上の行の↑は行の頭へ、いちばん下の行の↓は行の末尾へ
      const p = dir === 'up' ? 0 : ta.value.length;
      ta.setSelectionRange(p, p);
      showCaretLine();
      return false;
    }
    if (inBlock) return false;
    const tp = caretPositions(blockTa(j));
    const top = dir === 'up' ? tp[tp.length - 1].top : tp[0].top;
    line = tp.filter(p => p.top === top);
  }
  const p = line.reduce((a, b) => Math.abs(b.left - here.left) < Math.abs(a.left - here.left) ? b : a).at;
  if (j === i) ta.setSelectionRange(p, p);
  else focusBlock(j, p);
  showCaretLine();
  return true;
}

// カーソルのある行がツールバーの下やキーボードに隠れたら、見えるところまで送る。
// ページ全体は動かさず、本文の欄だけをスクロールする（revealCaretBlock と同じ）
function showCaretLine() {
  const ta = blockTa(cur);
  const here = caretPositions(ta).find(p => p.at === ta.selectionStart);
  if (!here) return;
  const lineTop = ta.getBoundingClientRect().top + here.top;
  const lineBottom = lineTop + parseFloat(getComputedStyle(ta).lineHeight);
  const top = $('#toolbar').getBoundingClientRect().bottom + 8;
  const bottom = panelsEl.getBoundingClientRect().bottom - 8;
  if (lineTop < top) panelsEl.scrollTop -= top - lineTop;
  else if (lineBottom > bottom) panelsEl.scrollTop += lineBottom - bottom;
}

// 空の段落ならそこに、書きかけの段落なら次の段落に、種類と書き出しを入れる
function startBlock(type, text, caret = text.length) {
  let i = cur;
  if (doc.blocks[i].text.trim()) {
    insertBlocks(i, [{ type, text: '' }]);
    i++;
    focusBlock(i);
  }
  setType(i, type);
  doc.blocks[i].text = '';
  blockTa(i).value = '';
  insertText(text, caret);
}

// ---------- ルビ ----------
// ［ルビ］でルビ入力モードにし、マス目の文字をタップして選ぶ（iPhoneでは文字の選択がボタンを押すと消えるため）。
// 1つ目のタップで1字、2つ目のタップでその間をまとめて選ぶ。ルビの付いた文字は親文字ぜんぶをひとまとまりで選ぶ。
// ［ルビ入力］で、選んだ文字を ｜親文字《ふりがな》 にする（ルビの付いた文字なら直す・外す）。
// ［縦中横］も同じように文字を選び、選んだ文字を ^12^ にする（縦中横の文字なら外す）

let rubyMode = false;
let tcyMode = false;   // ［縦中横］から入った文字選択
let rubySel = null;    // { i: ブロック, a〜b: 段落の何文字目から何文字目, open: 2つ目のタップを待っている }
let rubyTarget = null; // ダイアログで書き換える元の文字列の範囲

function setRubyMode(on, tcy = false) {
  if (rubyMode === on) return;
  rubyMode = on;
  tcyMode = on && tcy;
  rubySel = null;
  blocksEl.classList.toggle('ruby-mode', on);
  $('#toolbar').classList.toggle('ruby-mode', on);
  if (on) document.activeElement?.blur();
  refreshLayout(true);
  updateRubySel();
  fitToolbarTexts();
}

// ブロックiの組版した文字それぞれに、元の文字列での位置を対応させる。
// 組版では空白や（昼）を省くので、元の文字列を先頭から順に照らし合わせる
function rubyMap(i) {
  const chars = (layout.rows[i] || []).map(g => layout.lines[g]).flatMap(l => l.chars);
  const raw = rawChars(doc.blocks[i].text);
  let t = 0;
  return chars.map(ch => {
    while (t < raw.length && toFull(raw[t].ch) !== toFull(ch)) t++;
    return raw[t++];
  });
}

function tapRubyChar(span) {
  if (!span) return;
  const i = indexOf(span);
  const p = +span.dataset.p;
  const map = rubyMap(i);
  let a = p, b = p;
  const m = map[p]?.m;
  if (m) {
    a = map.findIndex(t => t?.m === m);
    b = map.findLastIndex(t => t?.m === m);
  }
  if (rubySel?.open && rubySel.i === i) {
    rubySel = { i, a: Math.min(rubySel.a, a), b: Math.max(rubySel.b, b), open: false };
  } else {
    rubySel = { i, a, b, open: true };
  }
  updateRubySel();
}

function updateRubySel() {
  for (const el of blocksEl.querySelectorAll('.ch.rsel')) el.classList.remove('rsel');
  const s = rubySel;
  if (s) {
    for (const el of blockEl(s.i).querySelectorAll('.ch')) {
      el.classList.toggle('rsel', el.dataset.p >= s.a && el.dataset.p <= s.b);
    }
  }
  const sel = s ? rubyMap(s.i).slice(s.a, s.b + 1) : [];
  $('#ruby-count').textContent = s ? `「${sel.map(t => t?.ch ?? '').join('')}」` : '文字をタップして選択';
  const input = $('#btn-ruby-input');
  const on = sel.length === 1 && (sel[0]?.tcy || MARK_RE.test(sel[0]?.ch));
  input.textContent = !tcyMode ? 'ルビ入力' : on ? '縦中横を外す' : '縦中横にする';
  input.disabled = !s;
  fitText($('#ruby-count'));
}

// ブロックの元の文字列の start〜end を text に書き換える
function replaceRaw(i, start, end, text) {
  const b = doc.blocks[i];
  b.text = b.text.slice(0, start) + text + b.text.slice(end);
  blockTa(i).value = b.text;
  markHistoryStep();
  rubySel = null;
  blockChanged(i);
  updateRubySel();
}

// 濁点・半濁点（゛゜ﾞﾟ）と、1マスに重ねる結合用の濁点・半濁点
const MARKS = { '゛': '゙', 'ﾞ': '゙', '゙': '゙', '゜': '゚', 'ﾟ': '゚', '゚': '゚' };

// 選んだ文字を縦中横にする（縦中横の文字なら外す）。中身は半角にし、英数記号の2〜4字に限る（TCY_RE と同じ）。
// 「あ゛」のように字と濁点・半濁点を選んだときは、濁点を字に重ねて1マスにする
function toggleTcy(s) {
  const sel = rubyMap(s.i).slice(s.a, s.b + 1);
  if (sel.some(t => !t || t.m)) return toast('ルビの付いた文字は縦中横にできません', 3000);
  if (sel.length === 1 && sel[0].tcy) return replaceRaw(s.i, sel[0].at, sel[0].end, sel[0].ch);
  if (sel.length === 1 && MARK_RE.test(sel[0].ch)) {
    const [base, mark] = Array.from(sel[0].ch);
    return replaceRaw(s.i, sel[0].at, sel[0].end, base + (mark === '゙' ? '゛' : '゜'));
  }
  if (sel.some(t => t.tcy)) return toast('縦中横の文字と、ほかの文字は一緒に選べません', 3000);
  const start = sel[0].at, end = sel.at(-1).end;
  if (sel.length === 2 && MARKS[sel[1].ch] && !MARK_RE.test(sel[0].ch) && !MARKS[sel[0].ch]) {
    return replaceRaw(s.i, start, end, sel[0].ch + MARKS[sel[1].ch]);
  }
  const inner = toHalf(doc.blocks[s.i].text.slice(start, end));
  if (!/^[!-\]_-~]{2,4}$/.test(inner)) return toast('縦中横にできるのは、数字・英字・記号の2〜4字か、「あ゛」のような字と濁点・半濁点です', 3000);
  replaceRaw(s.i, start, end, `^${inner}^`);
}

$('#btn-ruby').onclick = () => setRubyMode(true);
$('#btn-tcy').onclick = () => setRubyMode(true, true);
$('#btn-ruby-done').onclick = () => setRubyMode(false);
$('#btn-ruby-input').onclick = () => {
  const s = rubySel;
  if (!s) return;
  if (tcyMode) return toggleTcy(s);
  const sel = rubyMap(s.i).slice(s.a, s.b + 1);
  const groups = new Set(sel.map(t => t?.m));
  const m = sel[0]?.m;
  if (groups.size === 1 && m) {
    rubyTarget = { i: s.i, start: m.index, end: m.index + m[0].length, base: m[1] ?? m[3], ruby: m[2] ?? m[4] };
  } else if (groups.size === 1 && m === null) {
    const start = sel[0].at, end = sel.at(-1).end;
    rubyTarget = { i: s.i, start, end, base: doc.blocks[s.i].text.slice(start, end), ruby: '' };
  } else {
    return toast('ルビの付いた文字と、付いていない文字は一緒に選べません', 3000);
  }
  $('#ruby-base').textContent = parseRuby(rubyTarget.base).text;
  $('#ruby-input').value = rubyTarget.ruby;
  $('#ruby-remove').hidden = !m;
  $('#ruby-dialog').returnValue = '';
  $('#ruby-dialog').showModal();
};

$('#ruby-dialog').addEventListener('close', () => {
  const t = rubyTarget;
  rubyTarget = null;
  const act = $('#ruby-dialog').returnValue;
  if (!t || (act !== 'ok' && act !== 'remove')) return;
  const ruby = $('#ruby-input').value.replace(/[｜|《》\s　]/g, '');
  replaceRaw(t.i, t.start, t.end, act === 'ok' ? rubyMarkup(t.base, ruby) : t.base);
});

// ---------- 段落をまとめて削除 ----------

let selecting = false;
let selected = new Set();
let anchor = null;

function setSelecting(on) {
  selecting = on;
  selected = new Set();
  anchor = null;
  blocksEl.classList.toggle('selecting', on);
  $('#toolbar').classList.toggle('selecting', on);
  if (on) document.activeElement?.blur();
  updateSelection();
}

// 1つ目のタップで選び、2つ目のタップでその間をまとめて選ぶ。あとは1つずつ選択・解除
function selectBlock(el) {
  if (!el) return;
  const i = indexOf(el);
  if (selected.size === 1 && anchor !== null && anchor !== i) {
    for (let k = Math.min(anchor, i); k <= Math.max(anchor, i); k++) selected.add(k);
    anchor = null;
  } else if (selected.has(i)) {
    selected.delete(i);
  } else {
    selected.add(i);
    if (selected.size === 1) anchor = i;
  }
  updateSelection();
}

function updateSelection() {
  [...blocksEl.children].forEach((el, i) => el.classList.toggle('sel', selected.has(i)));
  $('#select-count').textContent = selected.size
    ? `${selected.size}段落`
    : 'タップ・なぞって選択';
  $('#btn-select-clear').disabled = !selected.size;
  $('#btn-delete-blocks').disabled = !selected.size;
  $('#btn-move-up').disabled = !selected.size || selected.has(0);
  $('#btn-move-down').disabled = !selected.size || selected.has(doc.blocks.length - 1);
  fitText($('#select-count'));
}

// なぞって選ぶ。なぞり始める前の選択に、なぞった範囲を足す。
// 画面の上下の端まで来たら自動でスクロールする
let drag = null;
let dragged = false; // なぞり終わりの click をタップとして扱わない

function blockAtY(y) {
  const els = [...blocksEl.children];
  for (let i = 0; i < els.length; i++) {
    const r = els[i].getBoundingClientRect();
    if (y < r.bottom || i === els.length - 1) return y < r.top && i === 0 ? 0 : i;
  }
  return -1;
}

function dragTo(y) {
  const i = blockAtY(y);
  if (i < 0) return;
  if (i !== drag.start) drag.moved = true;
  if (!drag.moved) return;
  selected = new Set(drag.base);
  for (let k = Math.min(drag.start, i); k <= Math.max(drag.start, i); k++) selected.add(k);
  anchor = null;
  updateSelection();
}

function autoScroll() {
  if (!drag) return;
  const top = $('#toolbar').getBoundingClientRect().bottom + 40;
  const bottom = panelsEl.getBoundingClientRect().bottom - 40;
  const dy = drag.y < top ? -(top - drag.y) / 3 : drag.y > bottom ? (drag.y - bottom) / 3 : 0;
  if (dy) {
    panelsEl.scrollTop += Math.max(-20, Math.min(20, dy));
    dragTo(drag.y);
  }
  drag.raf = requestAnimationFrame(autoScroll);
}

blocksEl.addEventListener('pointerdown', e => {
  if (!selecting) return;
  dragged = false;
  const el = e.target.closest('.blk');
  if (!el) return;
  drag = { start: indexOf(el), base: new Set(selected), moved: false, y: e.clientY };
  drag.raf = requestAnimationFrame(autoScroll);
});
blocksEl.addEventListener('pointermove', e => {
  if (!drag) return;
  drag.y = e.clientY;
  dragTo(e.clientY);
});
function endDrag() {
  if (!drag) return;
  cancelAnimationFrame(drag.raf);
  dragged = drag.moved;
  drag = null;
}
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);

// 選んだ段落を1つ上（dir=-1）か下（dir=1）へ動かす。離れた段落を選んでいても、それぞれ1つずつ動く
function moveSelected(dir) {
  const order = [...selected].sort((a, b) => (a - b) * -dir);
  if (order.some(i => i + dir < 0 || i + dir >= doc.blocks.length)) return;
  const next = new Set();
  for (const i of order) {
    [doc.blocks[i], doc.blocks[i + dir]] = [doc.blocks[i + dir], doc.blocks[i]];
    next.add(i + dir);
  }
  selected = next;
  anchor = null;
  renderBlocks();
  updateSelection();
  updateChips();
  markHistoryStep();
  scheduleSave();
  const first = Math.min(...selected), last = Math.max(...selected);
  blockEl(dir < 0 ? first : last).scrollIntoView({ block: 'nearest' });
}

$('#btn-move-up').onclick = () => moveSelected(-1);
$('#btn-move-down').onclick = () => moveSelected(1);
$('#btn-select').onclick = () => setSelecting(true);
$('#btn-select-done').onclick = () => setSelecting(false);
$('#btn-select-clear').onclick = () => {
  selected = new Set();
  anchor = null;
  updateSelection();
};
$('#btn-delete-blocks').onclick = () => {
  const n = selected.size;
  doc.blocks = doc.blocks.filter((_, i) => !selected.has(i));
  if (!doc.blocks.length) doc.blocks = firstBlocks();
  setSelecting(false);
  cur = Math.min(cur, doc.blocks.length - 1);
  renderBlocks();
  updateToolbar();
  updateChips();
  scheduleSave();
  toast(`${n}段落を削除しました`);
};

// ---------- 元に戻す・やり直す ----------
// 作品の中身をまるごと記録する。続けて打った文字は1秒の区切りまで1回分にまとめ、
// 段落の追加・削除や種類の変更はそれだけで1回分にする

const HISTORY_MAX = 200;
let hist = { undo: [], redo: [], last: null, shape: '', time: 0 };
let historyPending = false;
let historyForce = false; // 段落の並べ替えなど、種類の並びが変わらなくても1回分にする操作
let restoring = false;

function snapshot() {
  return JSON.stringify({ cover: doc.cover, characters: doc.characters, blocks: doc.blocks, backCover: doc.backCover });
}

function blockShape() {
  return doc.blocks.map(b => b.type).join();
}

function resetHistory() {
  hist = { undo: [], redo: [], last: snapshot(), shape: blockShape(), time: 0 };
  updateHistoryButtons();
}

// 1つの操作で何度変更されても1回分になるよう、操作の終わりにまとめて記録する
function markHistoryStep() {
  historyForce = true;
}

function scheduleHistory() {
  if (historyPending) return;
  historyPending = true;
  queueMicrotask(commitHistory);
}

function commitHistory() {
  historyPending = false;
  if (!doc) return;
  const now = snapshot();
  if (now === hist.last) return;
  const shape = blockShape();
  const structural = shape !== hist.shape || historyForce;
  historyForce = false;
  if (structural || Date.now() - hist.time > 1000) {
    hist.undo.push(hist.last);
    if (hist.undo.length > HISTORY_MAX) hist.undo.shift();
  }
  hist.last = now;
  hist.shape = shape;
  hist.time = structural ? 0 : Date.now();
  hist.redo = [];
  updateHistoryButtons();
}

function updateHistoryButtons() {
  $('#btn-undo').disabled = !hist.undo.length;
  $('#btn-redo').disabled = !hist.redo.length;
}

function undo() { step(hist.undo, hist.redo); }
function redo() { step(hist.redo, hist.undo); }

function step(from, to) {
  commitHistory();
  if (!from.length) return;
  const editing = document.activeElement?.closest?.('#body-blocks');
  const before = doc.blocks;
  to.push(hist.last);
  hist.last = from.pop();
  hist.time = 0;
  const s = JSON.parse(hist.last);
  Object.assign(doc, s);
  hist.shape = blockShape();
  // 変わった段落にカーソルを置く
  let i = doc.blocks.findIndex((b, k) => b.text !== before[k]?.text || b.type !== before[k]?.type);
  if (i < 0) i = Math.min(cur, doc.blocks.length - 1);
  cur = Math.min(i, doc.blocks.length - 1);
  setSelecting(false);
  rubySel = null;
  restoring = true;
  fillEditor();
  scheduleSave();
  restoring = false;
  updateRubySel();
  updateHistoryButtons();
  if (editing) focusBlock(cur);
}

// ボタンを押してもキーボードが閉じないように、フォーカスを奪わない
$('.history').addEventListener('pointerdown', e => e.preventDefault());
$('#btn-undo').onclick = undo;
$('#btn-redo').onclick = redo;
document.addEventListener('keydown', e => {
  if (!doc || $('#view-edit').hidden || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
  e.preventDefault();
  if (e.shiftKey) redo(); else undo();
});

// ---------- プレビュー ----------

// 見ていた紙の位置。表示を切り替えたり本文を直したりしても、同じ紙のところから見られるようにする
let previewPos = { id: null, sheet: 0, half: 0 };

function renderPreview() {
  if (!doc) return;
  const scroller = $('#preview-scroller');
  const sheets = buildSheets(doc);
  const items = [];
  sheets.forEach((s, sheet) => {
    if (previewMode === 'half' && s.kind === 'grid') {
      items.push({ node: renderHalf(s.halves[0], { grid: showGrid }), sheet, half: 0 });
      if (s.halves[1].lines.length) items.push({ node: renderHalf(s.halves[1], { grid: showGrid }), sheet, half: 1 });
    } else {
      items.push({ node: renderSheet(s, { grid: showGrid }), sheet, half: 0 });
    }
  });
  const availW = scroller.clientWidth - 24;
  const availH = scroller.clientHeight - 24;
  scroller.classList.remove('zoomed');
  scroller.replaceChildren(...items.map(({ node, sheet, half }) => {
    const w = parseFloat(node.style.width) * MM;
    const h = parseFloat(node.style.height) * MM;
    node.classList.add('paper');
    const wrap = document.createElement('div');
    wrap.className = 'page';
    wrap.dataset.sheet = sheet;
    wrap.dataset.half = half;
    const inner = document.createElement('div');
    inner.className = 'page-inner';
    inner.dataset.w = w;
    inner.dataset.h = h;
    inner.dataset.fit = Math.min(availW / w, availH / h);
    inner.appendChild(node);
    setPageZoom(inner, 1);
    wrap.appendChild(inner);
    return wrap;
  }));
  // 見開き→半ページなら同じ紙の右半分、半ページ→見開きならその半分を含む紙へ
  let i = 0;
  if (previewPos.id === doc.id) {
    i = items.findIndex(it => it.sheet === previewPos.sheet && it.half === previewPos.half);
    if (i < 0) i = items.findIndex(it => it.sheet === previewPos.sheet);
    if (i < 0) i = items.length - 1;
  }
  scroller.scrollLeft = -Math.max(i, 0) * scroller.clientWidth; // 右から左へめくるので負の向き
  updateIndicator();
}

function currentPageIndex() {
  const scroller = $('#preview-scroller');
  return Math.round(Math.abs(scroller.scrollLeft) / scroller.clientWidth);
}

function updateIndicator() {
  const scroller = $('#preview-scroller');
  const n = scroller.children.length;
  if (!n || !scroller.clientWidth) { $('#page-indicator').textContent = ''; return; }
  const i = Math.min(currentPageIndex(), n - 1);
  $('#page-indicator').textContent = `${i + 1} / ${n}`;
  const page = scroller.children[i];
  previewPos = { id: doc?.id, sheet: +page.dataset.sheet, half: +page.dataset.half };
}

$('#preview-scroller').addEventListener('scroll', updateIndicator, { passive: true });

// ---------- プレビューの拡大（スマホのピンチ・2度タップ） ----------
// 画面全体ではなく紙だけを大きくする。拡大中は紙の中を指で動かして見て、めくるのは等倍に戻してから

const MAX_ZOOM = 4;

function setPageZoom(inner, z) {
  const scale = inner.dataset.fit * z;
  inner.dataset.z = z;
  inner.style.width = `${inner.dataset.w * scale}px`;
  inner.style.height = `${inner.dataset.h * scale}px`;
  inner.firstChild.style.transform = `scale(${scale})`;
}

// 紙の上の (fx, fy)（0〜1の割合）が画面の (x, y) に来るように拡大する
function zoomPageAt(inner, z, fx, fy, x, y) {
  z = Math.min(MAX_ZOOM, Math.max(1, z));
  setPageZoom(inner, z);
  const page = inner.parentElement;
  const r = inner.getBoundingClientRect();
  page.scrollLeft += r.left + fx * r.width - x;
  page.scrollTop += r.top + fy * r.height - y;
  $('#preview-scroller').classList.toggle('zoomed', z > 1);
}

function pageInnerAt(x, y) {
  return document.elementFromPoint(x, y)?.closest('.page')?.firstChild
    || $('#preview-scroller').children[currentPageIndex()]?.firstChild;
}

let pinch = null;
let lastTap = { t: 0, x: 0, y: 0 };
const touchMid = ts => ({ x: (ts[0].clientX + ts[1].clientX) / 2, y: (ts[0].clientY + ts[1].clientY) / 2 });
const touchDist = ts => Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);

$('#preview-scroller').addEventListener('touchstart', e => {
  if (e.touches.length === 2) {
    const m = touchMid(e.touches);
    const inner = pageInnerAt(m.x, m.y);
    if (!inner) return;
    const r = inner.getBoundingClientRect();
    pinch = { inner, d: touchDist(e.touches), z: +inner.dataset.z, fx: (m.x - r.left) / r.width, fy: (m.y - r.top) / r.height };
    e.preventDefault();
  } else if (e.touches.length === 1) {
    const t = e.touches[0];
    const now = Date.now();
    if (now - lastTap.t < 300 && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) < 30) {
      // 2度タップ：等倍なら押したところを拡大、拡大中なら等倍に戻す
      const inner = pageInnerAt(t.clientX, t.clientY);
      if (inner) {
        const r = inner.getBoundingClientRect();
        const fx = (t.clientX - r.left) / r.width, fy = (t.clientY - r.top) / r.height;
        zoomPageAt(inner, +inner.dataset.z > 1 ? 1 : 2.5, fx, fy, t.clientX, t.clientY);
      }
      e.preventDefault();
      lastTap.t = 0;
    } else lastTap = { t: now, x: t.clientX, y: t.clientY };
  }
}, { passive: false });

$('#preview-scroller').addEventListener('touchmove', e => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const m = touchMid(e.touches);
  zoomPageAt(pinch.inner, pinch.z * touchDist(e.touches) / pinch.d, pinch.fx, pinch.fy, m.x, m.y);
}, { passive: false });

$('#preview-scroller').addEventListener('touchend', e => {
  if (e.touches.length < 2) pinch = null;
});
// iPhoneがページ全体を拡大しないようにする
$('#preview-scroller').addEventListener('gesturestart', e => e.preventDefault());

$$('[data-pmode]').forEach(b => {
  b.classList.toggle('on', b.dataset.pmode === previewMode);
  b.onclick = () => {
    previewMode = b.dataset.pmode;
    localStorage.setItem('previewMode', previewMode);
    $$('[data-pmode]').forEach(x => x.classList.toggle('on', x === b));
    renderPreview();
  };
});

$('#grid-toggle').checked = showGrid;
$('#grid-toggle').onchange = e => {
  showGrid = e.target.checked;
  localStorage.setItem('showGrid', showGrid ? '1' : '0');
  renderPreview();
};

window.addEventListener('resize', () => {
  if (doc && !$('[data-panel="preview"]').hidden) renderPreview();
});

// ---------- 保存・コピー ----------

$('#btn-export').onclick = () => $('#export-dialog').showModal();

$('#export-dialog').addEventListener('click', async e => {
  const action = e.target.dataset.export;
  if (!action) return;
  if (action === 'close') return $('#export-dialog').close();
  await flush();

  if (action === 'pdf' || action === 'docx-sc') {
    $('#busy').hidden = false;
    try {
      const file = action === 'pdf' ? await buildPdfFile(doc) : buildDocxFile(doc);
      $('#export-dialog').close();
      showSavePrompt(file);
    } catch (err) {
      toast(`${action === 'pdf' ? 'PDF' : 'Wordファイル'}を作れませんでした：` + err.message, 4000);
    } finally {
      $('#busy').hidden = true;
    }
    return;
  }

  $('#export-dialog').close();
  try {
    if (action === 'print') printDoc(doc);
    else if (action === 'copy-plain') {
      await copyToClipboard(plainText(doc));
      toast('コピーしました（プレーンテキスト）');
    } else if (action === 'backup') await exportBackup(doc);
  } catch (err) {
    toast('失敗しました：' + err.message, 4000);
  }
});

// PDF・Wordファイルができたら、もう一度タップしてもらって共有シートを開く
function showSavePrompt(file) {
  const kind = file.name.endsWith('.pdf') ? 'PDF' : 'Wordファイル';
  toastAction(`${kind}ができました（${Math.round(file.size / 1024)}KB）`, '保存・共有', () => saveFile(file), 0);
}

// ボタン付きの通知。ms が 0 なら閉じるまで出したまま
function toastAction(msg, label, fn, ms = 6000) {
  const t = $('#toast');
  clearTimeout(toast.timer);
  t.innerHTML = '';
  t.append(msg);
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = () => { t.hidden = true; fn(); };
  const x = document.createElement('button');
  x.textContent = '閉じる';
  x.className = 'sub';
  x.onclick = () => { t.hidden = true; };
  t.append(b, x);
  t.hidden = false;
  if (ms) toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- 起動 ----------

$('#app-version').textContent = `${APP_VERSION} · ${APP_UPDATED} 更新`;
navigator.storage?.persist?.();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {}); // file:// では使えない

// 同期中なら、ほかの端末の変更を取ってきてから開く
const last = localStorage.getItem('lastOpened');
if (syncEnabled()) loadGis().catch(() => {});
if (last) { if (syncEnabled()) syncAll(); openScript(last); } else showList();
