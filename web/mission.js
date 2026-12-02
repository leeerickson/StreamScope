'use strict';
// Mission control theme: shows NASA's Astronomy Picture of the Day (api.nasa.gov, public open API) in the video area while no
// stream is playing, with its title, date and credit. Fetched at most once a day and cached; fails quietly offline.

const apod = { data: null, el: null, loading: false };

function apodKey() { try { return (localStorage.getItem('ss-nasa-key') || '').trim() || 'DEMO_KEY'; } catch { return 'DEMO_KEY'; } }

async function apodLoad() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const c = JSON.parse(localStorage.getItem('ss-apod') || 'null');
    if (c && c.day === today && c.data) { apod.data = c.data; apodRender(); return; }
    if (c && c.data) { apod.data = c.data; apodRender(); }            // yesterday's picture until today's arrives
  } catch { }
  if (apod.loading) return;
  apod.loading = true;
  try {
    const r = await fetch(`https://api.nasa.gov/planetary/apod?thumbs=true&api_key=${encodeURIComponent(apodKey())}`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    const img = d.media_type === 'image' ? (d.url || d.hdurl) : d.thumbnail_url;
    if (!img) throw new Error('no picture today');
    apod.data = { title: d.title, date: d.date, img, credit: (d.copyright || '').replace(/\s+/g, ' ').trim(), explanation: d.explanation || '', video: d.media_type !== 'image' };
    try { localStorage.setItem('ss-apod', JSON.stringify({ day: today, data: apod.data })); } catch { }
    apodRender();
  } catch (e) {
    if (!apod.data) log('NASA picture of the day unavailable (' + e.message + ')', '');
  } finally { apod.loading = false; }
}

function apodRender() {
  const stage = $('#stage'), d = apod.data;
  if (!stage || !d) return;
  if (!apod.el) {
    apod.el = document.createElement('div');
    apod.el.className = 'apod';
    stage.insertBefore(apod.el, stage.firstChild);
  }
  apod.el.style.backgroundImage = `url("${d.img.replace(/"/g, '%22')}")`;
  apod.el.title = d.explanation;
  apod.el.innerHTML = `<div class="apod-cap"><span class="k">NASA · Astronomy Picture of the Day · ${esc(d.date)}</span><b>${esc(d.title)}</b>${d.credit ? 'Image credit: ' + esc(d.credit) : 'Image: NASA'}${d.video ? ' · (video; thumbnail shown)' : ''}</div>`;
  apod.el.classList.add('ready');
  apodShow();
}

// visible only with the NASA theme and while nothing plays
function apodShow() {
  const stage = $('#stage'); if (!stage) return;
  const on = document.documentElement.classList.contains('theme-mission') && !!apod.data && (!st.mode || st.userStopped);
  stage.classList.toggle('has-apod', on);
  if (apod.el) apod.el.hidden = !on;
}

new MutationObserver(() => { if (document.documentElement.classList.contains('theme-mission')) apodLoad(); apodShow(); })
  .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
setInterval(apodShow, 1000);
setInterval(() => { if (document.documentElement.classList.contains('theme-mission')) apodLoad(); }, 3 * 3600e3);
if (document.documentElement.classList.contains('theme-mission')) apodLoad();
