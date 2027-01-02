// Shared visual elements. Only fixed, local paths enter SVGs.
const paths = {
  chat: 'M21.5 11.3c0 4.6-4.2 8.3-9.5 8.3-1.3 0-2.4-.2-3.5-.6L3 21l1.6-4.6a7.5 7.5 0 0 1-2.1-5.1C2.5 6.7 6.7 3 12 3s9.5 3.7 9.5 8.3Z',
  plus: 'M12 4v16M4 12h16',
  link: 'M10 13.8a4.7 4.7 0 0 0 6.7 0l3.3-3.3a4.7 4.7 0 0 0-6.6-6.7l-2 2M14 10.2a4.7 4.7 0 0 0-6.7 0L4 13.5a4.7 4.7 0 0 0 6.6 6.7l2-2',
  users: 'M14.6 20v-1c0-2.6-2.7-4.5-6.5-4.5S1.6 16.4 1.6 19v1h13ZM11.8 7.9a3.7 3.7 0 1 1-7.4 0 3.7 3.7 0 1 1 7.4 0ZM16 5a3.4 3.4 0 0 1 0 6.8M17.5 14.7c3 .5 4.9 2.1 4.9 4.5v.8h-4.6',
  invite: 'M15 20v-1c0-2.6-2.7-4.5-6.5-4.5S2 16.4 2 19v1h13ZM12.2 7.9a3.7 3.7 0 1 1-7.4 0 3.7 3.7 0 1 1 7.4 0ZM19 6v7M15.5 9.5h7',
  spark: 'M9.5 3.8c1.2 6 2.4 7.3 8.3 8.5-5.9 1.2-7.1 2.5-8.3 8.5-1.2-6-2.4-7.3-8-8.5 5.6-1.2 6.8-2.5 8-8.5ZM19 2v6M16 5h6M19.5 17v4M17.5 19h4',
  sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16',
  monitor: 'M4 3.5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2ZM12 17.5V21M8 21h8',
  refresh: 'M20.5 10a8.7 8.7 0 1 0-.8 6.5M20.5 4v6h-6',
  send: 'M12 20V4M5 11l7-7 7 7',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4l13 8-13 8Z', stop: 'M5 5h14v14H5Z',
  close: 'M6 6l12 12M6 18 18 6', right: 'M9 5l7 7-7 7',
  search: 'M17.6 10a7.6 7.6 0 1 1-15.2 0 7.6 7.6 0 1 1 15.2 0ZM15.5 15.5l6 6',
  settings: 'M3 6h4M11 6h10M3 12h11M18 12h3M3 18h6M13 18h8M11 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM13 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  remove: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
  codex: 'M5.8 4.5h12.4a3.3 3.3 0 0 1 3.3 3.3v8.4a3.3 3.3 0 0 1-3.3 3.3H5.8a3.3 3.3 0 0 1-3.3-3.3V7.8a3.3 3.3 0 0 1 3.3-3.3ZM7 9l3 3-3 3M12.5 15H17',
  claude: Array.from({length: 13}, (_, i) => {
    const a = (i * 2 * Math.PI / 13) + .2;
    return 'M12 12l' + (Math.cos(a)*9).toFixed(2) + ' ' + (Math.sin(a)*9).toFixed(2);
  }).join(''),
  api: 'M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5ZM12 12l8.2-4.75M12 12v9.5M12 12 3.8 7.25',
  tailscale: 'M5 5h.01M12 5h.01M19 5h.01M5 12h.01M12 12h.01M19 12h.01M5 19h.01M12 19h.01M19 19h.01',
};
function icon(name, size = 20) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', ({ tailscale: 4, send: 2.5, pause: 3.5, claude: 2.4 })[name] || 1.8);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('fill', ['stop','play'].includes(name) ? 'currentColor' : 'none');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
function avatar(kind, name = '') {
  const e = document.createElement('span');
  e.className = 'avatar ' + kind;
  e.setAttribute('aria-hidden', 'true');
  if (kind === 'person') e.textContent = Array.from(name)[0]?.toUpperCase() ?? '';
  else e.append(icon(kind, 23));
  return e;
}
function decorate() {
  for (const item of document.querySelectorAll('[data-icon]')) {
    item.prepend(icon(item.dataset.icon, item.dataset.size || 19));
  }
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.agentchatTheme = theme; } catch {}
}
try { document.documentElement.dataset.theme = localStorage.agentchatTheme || 'system'; } catch {}
addEventListener('storage', (e) => {
  if (e.key === 'agentchatTheme') document.documentElement.dataset.theme = e.newValue || 'system';
});
