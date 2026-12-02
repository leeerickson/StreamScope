'use strict';
// Session name (top bar) and where files are saved (Options → Files & sessions).
// Files go to <folder>\<session name>\ (snapshots and clips in subfolders), and file names start with the session name.

const sess = { root: '', current: '', isDefault: true,
  recent: (() => { try { return JSON.parse(localStorage.getItem('ss-sessions') || '[]'); } catch { return []; } })() };
function sessionName() { return (st.settings.sessionName || '').trim(); }

(function buildSessionUi() {
  const box = document.createElement('div');
  box.className = 'sessbox';
  box.innerHTML = `<input id="sessionName" type="text" list="sessRecent" spellcheck="false" autocomplete="off" maxlength="80" placeholder="Session name" title="Session name: used for the folder and file names of snapshots, reports, clips and CSV">
    <datalist id="sessRecent"></datalist>`;
  document.querySelector('.topbar .brand').after(box);
  const inp = $('#sessionName');
  let t = null;
  const commit = () => {
    clearTimeout(t);
    const v = inp.value.trim();
    if (v === sessionName()) return;
    st.settings.sessionName = v;
    send({ type: 'session', name: v });
    if (v) {
      sess.recent = [v, ...sess.recent.filter(x => x !== v)].slice(0, 12);
      try { localStorage.setItem('ss-sessions', JSON.stringify(sess.recent)); } catch { }
      renderRecentSessions();
      if (typeof addEvent === 'function' && pro.session) addEvent('info', `Session named "${v}"`);
    }
  };
  inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(commit, 800); });
  inp.addEventListener('change', commit);
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { commit(); inp.blur(); } });
  renderRecentSessions();

  // Options card
  const opts = $('#pane-options'), after = opts.querySelectorAll('.card')[0];
  const card = document.createElement('section');
  card.className = 'card';
  card.innerHTML = `<h3>Files &amp; sessions</h3>
    <div class="opt"><span>Save files in</span><span id="outRoot" class="path">Documents\\StreamScope</span></div>
    <div class="fold-tools"><button id="btnPickFolder" class="btn small">Choose folder…</button><button id="btnResetFolder" class="btn ghost small">Use default</button><button id="btnOpenFolder" class="btn ghost small">Open</button></div>
    <label class="opt"><span>Subfolder for each session name</span><input type="checkbox" id="optSessSub"></label>
    <div class="opt"><span>This session saves to</span><span id="outCurrent" class="path">—</span></div>
    <label class="opt"><span>Recordings: new file every (min, 0 = one file)</span><input type="number" id="optRecSplit" min="0" max="1440" step="5"></label>
    <label class="opt"><span>Delete recordings older than (days, 0 = keep)</span><input type="number" id="optRecKeep" min="0" max="3650" step="1"></label>
    <p class="hint">Type a name in the <b>Session name</b> box at the top. Snapshots, recordings, reports, clips, CSV files and caption transcripts are saved in the folder above,
      in a subfolder with the session's name (snapshots and clips in their own subfolders inside it), and file names start with the session name.</p>`;
  opts.insertBefore(card, after.nextSibling);
  $('#optRecSplit').value = pro.cfg.recSplit ?? 60;
  $('#optRecKeep').value = pro.cfg.recKeepDays ?? 0;
  $('#optRecSplit').onchange = () => { pro.cfg.recSplit = Math.max(0, +$('#optRecSplit').value || 0); proSave(); };
  $('#optRecKeep').onchange = () => { pro.cfg.recKeepDays = Math.max(0, +$('#optRecKeep').value || 0); proSave(); };
  $('#btnPickFolder').onclick = () => send({ type: 'pickFolder' });
  $('#btnResetFolder').onclick = () => send({ type: 'resetFolder' });
  $('#btnOpenFolder').onclick = () => send({ type: 'openPath', path: '*' });
  $('#optSessSub').onchange = () => { st.settings.sessionSubfolders = $('#optSessSub').checked; send({ type: 'session', name: sessionName(), subfolders: st.settings.sessionSubfolders }); };
  if (!host) { $('#outRoot').textContent = 'Documents\\StreamScope'; }
})();

function renderRecentSessions() { $('#sessRecent').innerHTML = sess.recent.map(s => `<option value="${esc(s)}">`).join(''); }

// version beside the title: from init (1.7.6+) or from the host's start-up log line ("StreamScope 1.7.5 · interface: …")
function showVersion(app, ui) {
  const el = $('#appVer'); if (!el || !app) return;
  el.textContent = 'v' + app; el.hidden = false;
  el.title = `StreamScope ${app}${ui ? ' · interface: ' + ui : ''}`;
}
if (host) host.addEventListener('message', e => {
  const m = e.data;
  if (m.type === 'log' && /^StreamScope (\d[\d.]*) · interface: (.*)$/.test(m.msg || '')) { const r = /^StreamScope (\d[\d.]*) · interface: (.*)$/.exec(m.msg); showVersion(r[1], r[2]); }
  if (m.type === 'init' && m.appVersion) showVersion(m.appVersion, m.ui);
  if (m.type === 'init') {
    $('#sessionName').value = (m.settings && m.settings.sessionName) || '';
    $('#optSessSub').checked = !m.settings || m.settings.sessionSubfolders !== false;
  } else if (m.type === 'outFolder') {
    Object.assign(sess, { root: m.root, current: m.current, isDefault: m.isDefault });
    $('#outRoot').textContent = m.root; $('#outRoot').title = m.root;
    $('#outCurrent').textContent = m.current; $('#outCurrent').title = m.current;
    $('#btnResetFolder').disabled = !!m.isDefault;
    $('#sessionName').title = `Session name: files are saved in ${m.current}`;
  }
});
// The Events "Folder" button opens this session's folder
if ($('#btnEvFolder')) $('#btnEvFolder').onclick = () => send({ type: 'openPath', path: '*' });

// ============================================================ recent streams (last 5) under the address box
(function buildRecentMenu() {
  const box = document.querySelector('.urlbox'), inp = $('#url');
  const btn = document.createElement('button');
  btn.type = 'button'; btn.id = 'recentBtn'; btn.className = 'recent-btn'; btn.title = 'Recent streams'; btn.setAttribute('aria-label', 'Recent streams'); setIcon(btn, 'chevron-down');
  inp.after(btn);
  const menu = document.createElement('div');
  menu.id = 'recentMenu'; menu.className = 'recent-menu'; menu.hidden = true; menu.setAttribute('role', 'listbox');
  box.appendChild(menu);
  inp.removeAttribute('list');                      // the custom list replaces the browser's own suggestions
  let sel = -1;
  const items = () => (st.settings.recentUrls || []).slice(0, 5);
  const short = u => { try { const x = new URL(u.replace(/^whep:/i, 'http:')); return { host: x.host || u, rest: (x.pathname + (x.search ? '?…' : '')).replace(/^\/$/, '') }; } catch { return { host: u, rest: '' }; } };
  function render() {
    const list = items();
    menu.innerHTML = list.length
      ? `<div class="rm-head">Recent streams</div>` + list.map((u, i) => { const s = short(u);
          return `<div class="rm-item${i === sel ? ' sel' : ''}" role="option" data-i="${i}" title="${esc(u)}"><span class="rm-n">${i + 1}</span><span class="rm-url"><b>${esc(s.host)}</b>${esc(s.rest)}</span><button type="button" class="rm-del" data-del="${i}" title="Remove from the list" aria-label="Remove">×</button></div>`; }).join('')
        + `<div class="rm-foot"><button type="button" class="btn ghost small" id="rmClear">Clear history</button></div>`
      : `<div class="rm-empty">Streams you play appear here (the last 5).</div>`;
  }
  // VLC draws its picture in a separate window above the page: hide it while the menu is open so the menu isn't covered
  function open() { sel = -1; render(); menu.hidden = false; document.body.classList.add('menu-open'); layoutVideo(); }
  function close() { if (menu.hidden) return; menu.hidden = true; sel = -1; document.body.classList.remove('menu-open'); layoutVideo(); }
  function choose(i) { const u = items()[i]; if (!u) return; inp.value = u; close(); updateBadge(); play(); }
  btn.addEventListener('mousedown', e => e.preventDefault());
  btn.onclick = () => { if (menu.hidden) { open(); inp.focus(); } else close(); };
  inp.addEventListener('focus', () => { if (items().length) open(); });
  inp.addEventListener('click', () => { if (menu.hidden && items().length) open(); });
  inp.addEventListener('input', () => close());
  inp.addEventListener('blur', () => setTimeout(close, 150));
  inp.addEventListener('keydown', e => {
    if (menu.hidden && e.key === 'ArrowDown' && items().length) { open(); sel = 0; render(); e.preventDefault(); return; }
    if (menu.hidden) return;
    const n = items().length;
    if (e.key === 'ArrowDown') { sel = (sel + 1) % n; render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = (sel - 1 + n) % n; render(); e.preventDefault(); }
    else if (e.key === 'Enter' && sel >= 0) { e.preventDefault(); e.stopImmediatePropagation(); choose(sel); }
    else if (e.key === 'Escape') close();
  }, true);
  menu.addEventListener('mousedown', e => e.preventDefault());   // keep focus in the address box
  menu.addEventListener('click', e => {
    const del = e.target.closest('[data-del]');
    if (del) { const u = items()[+del.dataset.del]; st.settings.recentUrls = st.settings.recentUrls.filter(x => x !== u); renderRecent(); saveSettings(); render(); return; }
    if (e.target.id === 'rmClear') { st.settings.recentUrls = []; renderRecent(); saveSettings(); close(); return; }
    const it = e.target.closest('.rm-item'); if (it) choose(+it.dataset.i);
  });
})();
