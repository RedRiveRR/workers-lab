const tg = window.Telegram?.WebApp;
const status = document.getElementById('status');

if (tg?.initData) {
  tg.ready();
  // Calls tgcloud/endpoints/getProfile.js; the init data is sent and verified for you.
  tg.Serverless.call('getProfile', {}, (err, profile) => {
    status.textContent = err ? 'Could not load your profile.' : `Hello, ${profile.name}!`;
  });
}
