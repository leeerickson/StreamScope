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
