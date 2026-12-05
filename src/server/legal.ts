// /privacy and /terms: plain pages outside the Exact app, linked from Clover's (and later Square's) app review.
const UPDATED = 'December 4, 2026';
const CONTACT = 'brenden@offbyonelabs.dev';

const page = (title: string, body: string) => () =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title} · Consign</title>
<style>body{font:17px/1.55 system-ui,sans-serif;max-width:42rem;margin:2.5rem auto;padding:0 1.25rem;color:#2b2522}h1{font-size:1.8rem;margin-bottom:.2rem}h2{font-size:1.15rem;margin-top:1.8rem}.d{color:#6b625b;margin-top:0}a{color:#7a4a24}</style>
<h1>${title}</h1><p class="d">Consign, by Off By One LLC · Last updated ${UPDATED}</p>
${body}
<h2>Contact</h2><p>Questions, or a request to see or delete your data: <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of service</a></p></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

export const privacy = page(
  'Privacy policy',
  `<p>Consign helps vendors who sell through consignment stores keep track of their stock at each store and the sales those stores make. This policy says what Consign keeps, why, and who sees it.</p>
<h2>What Consign keeps</h2>
<ul>
<li><b>What your team enters:</b> the names of your stores and products, and stock counts with when they changed.</li>
<li><b>Your team code:</b> kept on your own device so you stay signed in. Consign has no user accounts, names, emails or passwords.</li>
<li><b>Store register connections (Clover, Square):</b> when a store owner approves Consign, it keeps the store's merchant ID and the access and refresh tokens Clover or Square issue. With them Consign can <b>read</b> the store's items, categories and orders (item, quantity, price and time of each sale).</li>
</ul>
<h2>What Consign doesn't do</h2>
<ul>
<li>It never changes anything in a store's Clover or Square account. It asks only for read permissions.</li>
<li>It doesn't ask for or keep customer details, card numbers, employee data or payments.</li>
<li>It doesn't sell or rent data, show ads, or use tracking or analytics tools.</li>
</ul>
<h2>How it's used</h2>
<p>Only to show your team its stock, and which of a store's items and sales belong to your products. Data is shared with no one else except the services that run Consign: Expo (hosting) and Turso (the database), which store it on our behalf. Like any web host, Expo keeps standard logs of the requests it serves, which can include your IP address.</p>
<h2>Keeping and deleting it</h2>
<p>Data stays while your team uses Consign. A store owner can disconnect at any time by removing Consign in their Clover or Square dashboard, which stops all reading; ask us and we delete that store's tokens and the data read from it. We delete a team's data on request.</p>
<h2>Changes</h2>
<p>If this policy changes, the new version is posted here with a new date.</p>`,
);

export const terms = page(
  'Terms of service',
  `<p>These terms cover your use of Consign, a service of Off By One LLC. By using Consign, or by connecting a store's Clover or Square account to it, you agree to them.</p>
<h2>The service</h2>
<p>Consign tracks a vendor team's stock at the stores that sell it and, for stores that connect a register, can read that store's items and sales. It is provided as it is, while we keep building it, and may change or stop.</p>
<h2>Your part</h2>
<ul>
<li>Keep your team code to your team; anyone with it can see and change your team's counts, and see connected stores' items and sales.</li>
<li>Only connect a Clover or Square account you're allowed to approve, such as your own store's.</li>
<li>Don't misuse the service, try to reach other teams' data, or overload it.</li>
</ul>
<h2>Store connections</h2>
<p>A connection is read-only: Consign never changes anything in Clover or Square. The store owner can remove it at any time from their Clover or Square dashboard. Clover's and Square's own terms still apply to those accounts.</p>
<h2>No warranty, limited liability</h2>
<p>Counts and sales in Consign help you keep track; check them against the store's own records before relying on them for payouts or orders. To the extent the law allows, Consign comes with no warranty, and Off By One LLC is not liable for indirect or lost-profit damages from using it.</p>
<h2>Governing law</h2>
<p>Off By One LLC is an Oklahoma company. These terms are governed by the laws of the State of Oklahoma, United States, without regard to its conflict-of-law rules.</p>
<h2>Changes and ending</h2>
<p>We may update these terms and post the new version here. You can stop using Consign at any time; we may end access for misuse.</p>
<p>How Consign handles data is in the <a href="/privacy">privacy policy</a>.</p>`,
);
