const tg = window.Telegram?.WebApp;
const status = document.getElementById('status');
const list = document.getElementById('list');

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text; // never innerHTML: every value is data
  return n;
};

function card(e) {
  const c = el('div', 'card');
  const h = el('h2', '', `${e.id} · ${e.label}`);
  h.append(el('span', 'tag', e.status));
  c.append(h);

  if (!e.scope.length) c.append(el('p', 'empty', 'Scope is empty: no target action runs.'));
  else {
    const row = el('div', 'row');
    for (const s of e.scope) row.append(el('code', 'pill', s));
    c.append(row);
  }

  const sev = el('div', 'row');
  for (const [k, n] of Object.entries(e.findings)) if (n) sev.append(el('span', `pill sev-${k}`, `${k} ${n}`));
  if (!sev.childElementCount) sev.append(el('span', 'tag', 'No findings yet'));
  c.append(sev);

  if (e.drift.length) c.append(el('p', 'drift', `⚠ ${e.drift.length} unreviewed drift: ${e.drift.slice(0, 5).join(', ')}${e.drift.length > 5 ? ' …' : ''}`));
  return c;
}

if (tg?.initData) {
  tg.ready();
  status.textContent = 'Loading…';
  tg.Serverless.call('overview', {}, (err, data) => {
    if (err) return void (status.textContent = 'Could not load the dashboard.');
    if (!data.admin) return void (status.textContent = 'This dashboard is for the bot\'s admins only.');
    status.textContent = data.engagements.length ? '' : 'No engagements yet. Open one with /engage in the bot.';
    for (const e of data.engagements) list.append(card(e));
  });
}
