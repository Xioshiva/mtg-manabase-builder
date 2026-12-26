// Counts visits to the online version with Cloudflare Web Analytics, which uses no cookies and
// stores nothing in the browser. The numbers are in the Cloudflare dashboard, under Web Analytics.
// Both pages load this last, after app.js has taken a shared deck out of the address.

// The site's token from the dashboard. It isn't a secret: every visitor's browser gets it.
// Nothing is counted while it is empty.
export const TOKEN = 'f82c45a0854242cea2c36cf4e8fddde3';
const HOST = 'mtg-manabase-builder.manabase.workers.dev';

// The local version and test copies aren't counted.
if (TOKEN && location.hostname === HOST) {
  const s = document.createElement('script');
  s.type = 'module';
  s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
  s.dataset.cfBeacon = JSON.stringify({ token: TOKEN, spa: false });
  document.head.append(s);
  document.querySelector('footer').append(' Visits are counted with Cloudflare Web Analytics, without cookies.');
}
