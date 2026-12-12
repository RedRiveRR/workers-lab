import { defineModule, escapeHtml } from '@workers-lab/engine';

export default defineModule({
  name: 'template-bot',
  commands: [
    { command: 'ping', description: { tr: 'Botun çalıştığını doğrula', en: 'Check that the bot is alive' } },
  ],
  locales: {
    tr: { ping_ok: 'Çalışıyor: <b>{name}</b>' },
    en: { ping_ok: 'Alive: <b>{name}</b>' },
  },
  register(r) {
    r.onCommand('ping', (c) => c.reply(c.t('ping_ok', { name: escapeHtml(c.from?.first_name ?? 'there') })));
  },
  privacy: {
    tr: 'Örnek modül ek veri saklamaz.',
    en: 'The template module stores no extra data.',
  },
});
