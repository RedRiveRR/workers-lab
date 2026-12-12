const tg = window.Telegram?.WebApp;
if (tg) tg.ready();

const statePill = document.getElementById('state-pill');
const progressText = document.getElementById('progress-text');
const catalogList = document.getElementById('catalog-list');
const searchInput = document.getElementById('search');
const filterButtons = Array.from(document.querySelectorAll('.filters button'));

let allItems = [];
let myGithub = '';
const REPO = 'https://github.com/keyvanarasteh/workers-lab';
let activeCourse = 'ALL';

// Three ways in, and the server decides who you are every time:
//   inside Telegram  Authorization: tma <initData>   (Telegram signed this launch)
//   Login Widget     Authorization: Bearer <token>   (Telegram signed the login; the Worker issued the token)
//   email PIN        Authorization: Bearer <token>   (Cloudflare Access proved the email; /link proved the account)
const inTelegram = Boolean(tg?.initData);
const KEY = 'workers-lab.session';
const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content || '';
const $ = (id) => document.getElementById(id);

function authorization() {
  if (inTelegram) return `tma ${tg.initData}`;
  const token = sessionStorage.getItem(KEY);
  return token ? `Bearer ${token}` : '';
}

async function post(path, payload, headers = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.title || `Request failed (${res.status})`), { status: res.status });
  return body;
}

/** The engine wraps an endpoint's answer: { ok, result }. */
async function api(name, payload = {}) {
  return (await post(`/tg/api/${name}`, payload, { authorization: authorization() })).result;
}

function fail(message) {
  $('error').textContent = message;
  $('error').hidden = !message;
}

function renderCatalog() {
  const q = searchInput.value.trim().toLowerCase();
  const filtered = allItems.filter((item) => {
    if (activeCourse !== 'ALL' && item.course !== activeCourse) return false;
    if (!q) return true;
    return `${item.id} ${item.title} ${item.status}`.toLowerCase().includes(q);
  });

  catalogList.textContent = '';
  if (filtered.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'No matching tasks.';
    catalogList.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const li = document.createElement('li');
    li.className = 'item';

    const left = document.createElement('a');
    left.className = 'item-link';
    left.href = `#/task/${item.id}`;
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = `${item.id} — ${item.title}`;
    const meta = document.createElement('div');
    meta.className = 'item-meta';
    const names = item.open ? item.takers.map((t) => t.github) : item.github ? [item.github] : [];
    const state = item.status === 'unknown' ? 'status unavailable' : item.open ? 'open to everyone' : item.status;
    meta.textContent = `${item.course} · ${state}${names.length ? ` (${names.map((n) => `@${n}`).join(', ')})` : ''}`;
    left.append(title, meta);
    li.appendChild(left);

    if (item.status === 'available') {
      const a = document.createElement('a');
      a.className = 'reserve-link';
      a.href = reserveUrl(item);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = 'Reserve →';
      li.appendChild(a);
    }

    catalogList.appendChild(li);
  }
}

for (const btn of filterButtons) {
  btn.addEventListener('click', () => {
    for (const b of filterButtons) b.classList.remove('active');
    btn.classList.add('active');
    activeCourse = btn.dataset.course || 'ALL';
    renderCatalog();
  });
}

searchInput.addEventListener('input', renderCatalog);

/** GitHub's "new file" page, filled in with the reservation. */
function reserveUrl(item) {
  const github = myGithub || 'YOUR-GITHUB-USERNAME';
  const file = `${item.id}${item.open ? `-${github}` : ''}.json`;
  const value = { id: item.id, github, course: item.course, status: 'reserved', date: new Date().toISOString().slice(0, 10) };
  return `${REPO}/new/master/reservations?filename=${encodeURIComponent(file)}&value=${encodeURIComponent(`${JSON.stringify(value, null, 2)}\n`)}`;
}

/** An element with text children: nothing from the network is ever parsed as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return node;
}

const outside = (href, text, className = '') => el('a', { href, className, target: '_blank', rel: 'noopener noreferrer' }, text);
const profile = (github) => outside(`https://github.com/${encodeURIComponent(github)}`, `@${github}`);
const chips = (values) => el('div', { className: 'chips' }, ...values.map((v) => el('span', {}, v)));
const bullets = (values) => el('ul', { className: 'plain' }, ...values.map((v) => el('li', {}, v)));
const section = (title, ...children) => el('section', { className: 'card' }, el('h2', {}, title), ...children);

function personRow(github, ...lines) {
  return el('li', { className: 'item person' },
    el('span', { className: 'avatar' }, github.slice(0, 2).toUpperCase()),
    el('div', {}, el('div', { className: 'item-title' }, profile(github)), ...lines.filter(Boolean).map((l) => el('div', { className: 'item-meta' }, l))));
}

/** A note is free text; an issue of this repository named in it becomes a link instead of a bare address. */
const ISSUE = /\s*(?:Vision issue:\s*)?(https:\/\/github\.com\/keyvanarasteh\/workers-lab\/issues\/\d+)/;
function noteLink(note) {
  const found = ISSUE.exec(note || '');
  return found ? outside(found[1], 'Idea issue →') : '';
}

function taskPage({ live, task, reservations, bots }) {
  const state = bots.length ? 'Completed' : reservations.length ? 'Reserved' : live ? 'Waiting for reservation' : 'Status unavailable';
  const open = Boolean(task.open);
  const canReserve = task.reservable && live && (open || (!reservations.length && !bots.length));
  const parts = [
    el('a', { className: 'back', href: '#/' }, '← All tasks'),
    section(`${task.id} — ${task.title}`,
      chips([task.course, state, ...(open ? ['Open to everyone'] : [])]),
      el('p', {}, task.goal)),
  ];
  for (const bot of bots) {
    parts.push(section(`Built: ${bot.name}`,
      el('p', {}, bot.summary),
      el('p', {}, 'By ', profile(bot.author.github), bot.author.name ? ` (${bot.author.name})` : ''),
      chips([...bot.platforms, ...bot.features]),
      bot.commands.length ? el('p', {}, `Commands: ${bot.commands.map((c) => `/${c}`).join(' ')}`) : '',
      el('p', {}, outside(`${REPO}/tree/master/bots/${encodeURIComponent(bot.slug)}`, 'Source code →'), ' ',
        bot.videoUrl ? outside(bot.videoUrl, 'Proof video →') : ''),
      el('p', { className: 'muted' }, 'Interactive features, monitoring and settings for this bot are not here yet.')));
  }
  if (reservations.length) {
    parts.push(section(open ? `On this track (${reservations.length})` : 'Reserved by',
      el('ul', { className: 'list' }, ...reservations.map((r) => personRow(r.github,
        r.name || '',
        [r.status, r.date ? `since ${r.date}` : '', r.slug ? `bots/${r.slug}` : ''].filter(Boolean).join(' · '),
        (r.note || '').replace(ISSUE, ''),
        noteLink(r.note),
        r.pr ? outside(r.pr, 'Pull request →') : '')))));
  }
  if (canReserve) {
    parts.push(section(open ? 'Join with your own idea' : 'Reserve this task',
      el('p', {}, open
        ? 'Open a Vision & Own Idea issue first. Once it is approved, add your reservation file.'
        : `Open a pull request titled "reserve: ${task.id}" that adds reservations/${task.id}.json.`),
      el('p', {},
        open ? outside(`${REPO}/issues/new?template=own_idea.yml`, 'Propose an idea →') : '', ' ',
        outside(reserveUrl(task), 'Reserve →'))));
  }
  parts.push(section('Brief',
    el('p', {}, 'Features'), chips(task.features),
    el('p', {}, `Commands: ${task.commands.map((c) => `/${c}`).join(' ')}`),
    el('p', {}, `Security focus: ${task.securityFocus}`),
    el('p', {}, 'Done when'), bullets(task.doneWhen)));
  return parts;
}

async function showTask(id) {
  const view = $('view-task');
  view.replaceChildren(el('p', { className: 'muted' }, 'Loading…'));
  const page = await api('hubTask', { id });
  if (route().id !== id) return; // another page was opened meanwhile
  view.replaceChildren(...(page.ok ? taskPage(page) : [el('p', { className: 'muted' }, 'There is no such task.')]));
}

async function showContributors() {
  const list = $('people-list');
  list.replaceChildren(el('li', { className: 'muted' }, 'Loading…'));
  const { live, people } = await api('hubContributors');
  list.replaceChildren(
    ...people.map((p) => personRow(p.github,
      [p.name, p.maintainer ? 'maintainer' : '', p.commits ? `${p.commits} commit${p.commits === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · '),
      p.tasks.length ? p.tasks.map((t) => `${t.id} (${t.status})`).join(', ') : '')),
    ...(live ? [] : [el('li', { className: 'muted' }, 'This list may be incomplete right now.')]),
  );
}

/** `#/task/WRK-01`, `#/contributors`, anything else is the catalog (Telegram puts its own data in the fragment). */
function route() {
  const task = /^#\/task\/((?:WRK|WPT)-\d\d)$/.exec(location.hash);
  if (task) return { name: 'task', id: task[1] };
  return { name: location.hash === '#/contributors' ? 'contributors' : 'home' };
}

async function render() {
  if (!authorization()) return;
  const { name, id } = route();
  for (const view of ['home', 'task', 'contributors']) $(`view-${view}`).hidden = view !== name;
  $('tab-home').className = name === 'contributors' ? '' : 'active';
  $('tab-contributors').className = name === 'contributors' ? 'active' : '';
  if (name === 'home') tg?.BackButton?.hide();
  else tg?.BackButton?.show();
  try {
    if (name === 'task') await showTask(id);
    if (name === 'contributors') await showContributors();
    fail('');
  } catch (err) {
    fail(err.message);
  }
}

async function load() {
  fail('');
  $('login').hidden = true;
  $('link').hidden = true;
  try {
    const cat = await api('hubCatalog');
    allItems = Array.isArray(cat.items) ? cat.items : [];
    renderCatalog();
    statePill.textContent = cat.live ? 'Ready' : 'Reservations unavailable';
  } catch (err) {
    if (!inTelegram && err.status === 401) {
      sessionStorage.removeItem(KEY);
      return showLogin();
    }
    statePill.textContent = 'Offline';
    catalogList.textContent = 'Could not load catalog.';
    return fail(err.message);
  }

  try {
    const prog = await api('hubMyProgress');
    myGithub = prog.github || '';
    renderCatalog();
    if (!prog.github) {
      progressText.textContent = 'Send /github <username> to the bot, then reopen this page.';
    } else if (prog.items.length) {
      progressText.textContent = `@${prog.github}: ${prog.items.map((i) => `${i.id} (${i.status})`).join(', ')}`;
    } else {
      progressText.textContent = prog.live
        ? `@${prog.github}: no reservation yet.`
        : `@${prog.github}: reservation data is unavailable right now.`;
    }
    $('logout').hidden = inTelegram;
  } catch (err) {
    progressText.textContent = 'Could not load your progress.';
    fail(err.message);
  }
  await render();
}

function showLogin() {
  statePill.textContent = 'Signed out';
  progressText.textContent = 'Sign in to see your progress.';
  catalogList.textContent = 'Sign in to see the catalog.';
  $('logout').hidden = true;
  $('login').hidden = false;
}

/** telegram-widget.js is loaded only when needed; Telegram.Login.auth opens Telegram's own window. */
function loadWidget() {
  if (window.Telegram?.Login) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://telegram.org/js/telegram-widget.js?22';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not load Telegram sign-in.'));
    document.head.append(script);
  });
}

async function telegramLogin() {
  fail('');
  if (!meta('tg-bot-id')) return fail('Telegram sign-in is not set up.');
  $('tg-login').disabled = true;
  try {
    await loadWidget();
    const user = await new Promise((resolve) => {
      window.Telegram.Login.auth({ bot_id: meta('tg-bot-id'), request_access: 'write' }, resolve);
    });
    if (!user) return;
    sessionStorage.setItem(KEY, (await post('/tg/auth/telegram', user)).token);
    await load();
  } catch (err) {
    fail(err.message);
  } finally {
    $('tg-login').disabled = false;
  }
}

async function linkSubmit(event) {
  event.preventDefault();
  fail('');
  try {
    // Same origin: the browser sends the Access cookie, so the Worker sees the confirmed email.
    sessionStorage.setItem(KEY, (await post('/tg/auth/pin/link', { code: $('link-code').value })).token);
    await load();
  } catch (err) {
    fail(err.message);
  }
}

async function logout() {
  const auth = authorization();
  sessionStorage.removeItem(KEY);
  if (auth) await post('/tg/auth/logout', {}, { authorization: auth }).catch(() => {});
  showLogin();
}

/** Without a Cloudflare Access application the PIN route answers 404: hide the button instead of leaving it dead. */
async function offerPin() {
  try {
    const res = await fetch('/tg/auth/pin', { redirect: 'manual' });
    $('pin-login').hidden = res.status === 404;
  } catch {
    $('pin-login').hidden = true;
  }
}

window.addEventListener('hashchange', render);
tg?.BackButton?.onClick(() => { location.hash = '#/'; });
$('tg-login').addEventListener('click', telegramLogin);
$('link-form').addEventListener('submit', linkSubmit);
$('logout').addEventListener('click', logout);
$('open-bot').href = meta('tg-bot') ? `https://t.me/${encodeURIComponent(meta('tg-bot'))}` : '#';

// A PIN sign-in comes back with the token, or with "link first", in the fragment. Read it, then wipe it.
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.get('token')) sessionStorage.setItem(KEY, fragment.get('token'));
// a page link (#/…) stays
if ((fragment.get('token') || fragment.get('pin')) && !inTelegram) history.replaceState(null, '', location.pathname + location.search);

if (inTelegram) {
  load();
} else {
  offerPin();
  if (fragment.get('pin') === 'link') {
    showLogin();
    $('login').hidden = true;
    $('link').hidden = false;
  } else if (authorization()) {
    load();
  } else {
    showLogin();
  }
}
