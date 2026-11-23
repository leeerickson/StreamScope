'use strict';
// Theme extras that need a little script. Digital rain: draws one tile of falling code columns (once) and uses it as
// the background, so the effect costs nothing while playing.
(function digitalRain() {
  let made = false;
  function make() {
    if (made) return; made = true;
    const W = 640, H = 640, c = Object.assign(document.createElement('canvas'), { width: W, height: H }), x = c.getContext('2d');
    const glyphs = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789:=*+-<>|'.split('');
    const size = 16, cols = W / size;
    x.font = `${size - 2}px "MS Gothic", "Cascadia Mono", Consolas, monospace`;
    x.textBaseline = 'top';
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < cols; i++) {
      if (rnd() < .35) continue;                                   // leave gaps between streams
      const len = 6 + Math.floor(rnd() * 22), head = Math.floor(rnd() * (H / size));
      for (let k = 0; k < len; k++) {
        const row = (head - k + H / size) % (H / size);
        const a = k === 0 ? .55 : Math.max(.04, .32 * (1 - k / len));
        x.fillStyle = k === 0 ? `rgba(200,255,215,${a})` : `rgba(57,255,106,${a})`;
        x.fillText(glyphs[Math.floor(rnd() * glyphs.length)], i * size + 2, row * size);
      }
    }
    document.documentElement.style.setProperty('--rain-bg', `url(${c.toDataURL('image/png')})`);
  }
  const check = () => { if (document.documentElement.classList.contains('theme-rain')) make(); };
  new MutationObserver(check).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  check();
})();
