const tg = window.Telegram?.WebApp;
const $ = (id) => document.getElementById(id);
const ICON = { critical: '🟥', high: '🟧', medium: '🟨', low: '⬜', info: 'ℹ️' };
const show = (v) => (v === true ? 'on' : v === false ? 'off' : 'unknown');

function call(name, input) {
  return new Promise((resolve) => tg.Serverless.call(name, input, (err, data) => resolve(err ? { error: 'Request failed.' } : data)));
}

function item(tag, text) {
  const n = document.createElement(tag);
  n.textContent = text; // never innerHTML: rule names and expressions are data
  return n;
}

async function loadPosture() {
  const p = await call('posture', {});
  if (p.error) return void ($('status').textContent = p.error);
  if (!p.admin) return void ($('status').textContent = 'This dashboard is for the bot\'s admins only.');
  $('status').textContent = p.importedAt ? `Ruleset imported ${new Date(p.importedAt * 1000).toISOString().slice(0, 10)}` : 'No ruleset imported yet.';
  for (const id of ['posture', 'sim', 'imp']) $(id).hidden = false;
  $('score').textContent = p.score ?? '—';
  $('settings').textContent = `Proxy (TCP): ${show(p.settings.proxyTcp)} · TLS decryption: ${show(p.settings.tlsDecrypt)}`;
  $('issues').replaceChildren(...(p.issues.length ? p.issues.map((i) => item('li', `${ICON[i.severity]} ${i.message}`)) : [item('li', '✅ None of the known traps found.')]));
  $('rules').replaceChildren(...p.rules.map((r) => item('li', `${r.enabled ? '' : '⏸ '}${r.name} — ${r.action} [${r.filters.join(',')}]`)));
}

function describe(r) {
  const lines = [`Placed at precedence ${r.placedAt}`];
  if (!r.warnings.length && !r.wouldShadow.length) lines.push('✅ No trap found for this rule.');
  for (const w of r.warnings) lines.push(`${ICON[w.severity]} ${w.message}`);
  if (r.wouldShadow.length) lines.push(`🟧 Would make dead: ${r.wouldShadow.join(', ')}`);
  const d = (x) => (x.action === 'unknown' ? `cannot tell (stops at "${x.undecidedAt}")` : `${x.action}${x.rule ? ` by "${x.rule}"` : ''}`);
  if (r.before && r.after) lines.push('', `Sample before: ${d(r.before)}`, `Sample after:  ${d(r.after)}`);
  return lines.join('\n');
}

if (tg?.initData) {
  tg.ready();
  $('status').textContent = 'Loading…';
  loadPosture();

  $('run').addEventListener('click', async () => {
    let candidate;
    try { candidate = JSON.parse($('candidate').value); } catch { return void ($('result').textContent = 'That is not valid JSON.'); }
    const r = await call('simulate', { candidate });
    $('result').textContent = r.error ?? describe(r.result);
  });

  $('import').addEventListener('click', async () => {
    let ruleset;
    try { ruleset = JSON.parse($('ruleset').value); } catch { return void ($('importResult').textContent = 'That is not valid JSON.'); }
    const r = await call('importRules', { ruleset });
    $('importResult').textContent = r.error ?? `Imported ${r.count} rule(s): score ${r.score}/100, ${r.issues} finding(s).`;
    if (!r.error) loadPosture();
  });
}
