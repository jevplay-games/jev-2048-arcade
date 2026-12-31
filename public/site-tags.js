// Google Tag Manager loader (events: track.js, plan: docs/GTM.md). A classic script in <head>, so the consent defaults are
// queued and the address is cleaned before Google's code or the page script runs.
(() => {
  const CONTAINER_ID = 'GTM-PK3C7KPB';
  const {hostname, origin, pathname, search} = window.location, query = new URLSearchParams(search);
  // Copies, previews and localhost send nothing. Neither does a Discord Activity: its address carries Discord identifiers.
  if (hostname !== '2048.jevplay.games' || query.has('frame_id')) return;
  const dataLayer = window.dataLayer = window.dataLayer || [];
  function gtag() { dataLayer.push(arguments); }
  const ads = {ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied'};
  // The 27 EU states, Iceland, Liechtenstein, Norway, the UK and Switzerland.
  gtag('consent', 'default', {...ads, analytics_storage: 'denied', region: ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
    'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'CH']});
  gtag('consent', 'default', {...ads, analytics_storage: 'granted'});
  // Discord launch links carry a one-time token, so only the path and campaign parameters are reported.
  const campaign = new URLSearchParams([...query].filter(([key]) => key.startsWith('utm_'))).toString();
  let page_referrer = '';
  try { const from = new URL(document.referrer); page_referrer = from.origin === origin ? origin + from.pathname : from.origin; } catch { /* No referrer. */ }
  const page = {page_location: origin + pathname + (campaign && '?' + campaign), page_referrer};
  gtag('set', page); // GA4's first hit ignores the container's own settings on this stream, so both are needed.
  dataLayer.push(page);
  dataLayer.push({'gtm.start': Date.now(), event: 'gtm.js'});
  const script = document.createElement('script');
  script.async = true; script.src = 'https://www.googletagmanager.com/gtm.js?id=' + CONTAINER_ID;
  document.head.append(script);
})();
