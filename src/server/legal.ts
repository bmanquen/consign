const UPDATED = 'December 18, 2026';
const CONTACT = 'brenden@offbyonelabs.dev';
const MAIL = `<a href="mailto:${CONTACT}">${CONTACT}</a>`;

const page = (title: string, body: string) => () =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title} · Consign</title>
<style>body{font:17px/1.55 system-ui,sans-serif;max-width:42rem;margin:2.5rem auto;padding:0 1.25rem;color:#122a31}h1{font-size:1.8rem;margin-bottom:.2rem}h2{font-size:1.15rem;margin-top:1.8rem}.d{color:#586b71;margin-top:0}a{color:#035d70}</style>
<h1>${title}</h1><p class="d">Consign, by Off By One LLC · Last updated ${UPDATED}</p>
${body}
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of service</a> · <a href="/support">Support</a></p></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

export const privacy = page(
  'Privacy policy',
  `<p>Consign helps vendors who sell through consignment stores keep track of their stock at each store and the sales those stores make. This policy says what Consign keeps, why, and who sees it.</p>
<h2>What Consign keeps</h2>
<ul>
<li><b>Your account:</b> your email address, your password (kept only as a one-way hash, never as you typed it), the business you belong to and your role in it. When you sign in, your device keeps a session token so you stay signed in; Consign keeps that session with the IP address and browser or device type it came from. The app also keeps a copy of your business's products, stores and counts on your device, with any changes made offline until they're sent; signing out clears it.</li>
<li><b>The old team code:</b> older builds of the app sign in to Off By One, our own business, with a shared team code instead of an account. The device keeps the code; anyone with it can see and change Off By One's counts. We're retiring it.</li>
<li><b>Sign-in codes:</b> when you create an account, join a business or forget your password, Consign emails you a 6-digit code. It keeps the code only as a hash, and the code works once, for 10 minutes. Asking for a code to create an account saves your email address even if you don't finish; ask us and we delete it.</li>
<li><b>Your business:</b> its name, the email addresses of the people in it, and what they enter: products, stores, stock counts with when they changed, and the names stores use for your business.</li>
<li><b>Store requests:</b> when you ask Consign to sync a store, the store's name and the owner's name, email address or phone number you enter, so we can reach the owner.</li>
<li><b>Store connections (Clover, Square):</b> when a store owner approves Consign, it keeps the store's merchant ID (and, for Square, its location) and the access and refresh tokens Clover or Square issue, encrypted. With them Consign can <b>read</b>:
<ul>
<li>from Clover: the store's merchant details, items, categories, orders, and payments and refunds;</li>
<li>from Square: the store's merchant profile and locations, items, inventory and orders, including their payments and returns.</li>
</ul>
Opening an approve link sets a cookie in the owner's browser for up to 15 minutes, so the approval returns to the same browser. Clover and Square tell Consign when an order changes. Consign then reads that order, checks it was paid (or refunded), and lowers (or raises) your stock for the items you sell there.</li>
<li><b>Sales:</b> for items matched to your products only, the quantity, price and time of each sale, return and refund. For other orders at a synced store, Consign keeps only the order's ID and when it last changed, so it handles each change once.</li>
<li><b>Rate limits:</b> the IP address of recent sign-in and sign-up tries, so no one can guess passwords or ask for codes in a loop.</li>
</ul>
<h2>Emails</h2>
<p>Consign sends two kinds of email, through Resend: the 6-digit codes above, and a note to the people in your business when a store is synced and your products there are ready to confirm. No newsletters or marketing.</p>
<h2>Who sees what</h2>
<ul>
<li>People in your business see its products, stores, stock counts and store requests.</li>
<li>At a synced store, your business sees only the store's items in the category with your business's name (or another name for you that we approved). Sales of the items you confirm as yours lower your counts there, and your business sees each of those sales, with its store, product, units and price, in Sales. You never see other vendors' items, counts or sales, and they never see yours.</li>
<li>Store names, and whether a store is synced, are shared across Consign so each business can find the stores it sells at. The owner details you enter in a store request are seen only by your business and the admin.</li>
<li>Brenden at Off By One runs Consign and is its admin. He approves business names, answers store requests, sends store owners their approve links, and can see every business, the people in it, and a synced store's items and sales, to set stores up and help when something looks wrong.</li>
</ul>
<h2>What Consign doesn't do</h2>
<ul>
<li>It never changes anything in a store's Clover or Square account. It asks only for read permissions.</li>
<li>It reads payments and refunds only to tell whether and when an order was paid or refunded. It doesn't keep card numbers, customer details or employee data.</li>
<li>It doesn't sell or rent data, show ads, or use tracking or analytics tools.</li>
</ul>
<h2>Who else handles it</h2>
<p>Only the services that run Consign, which handle data on our behalf: Expo (hosting), Turso (the database) and Resend (email). Like any web host, Expo keeps standard logs of the requests it serves, which can include your IP address. Clover and Square see Consign's requests for the stores that connected it.</p>
<h2>Keeping and deleting it</h2>
<ul>
<li>Data stays while your business uses Consign.</li>
<li>You can delete your account in the app, under Account, Delete Account. That removes your account, password, sessions, codes and your place in your business. Your business's products, stores and counts belong to the business and stay for its other people.</li>
<li>A store owner can disconnect at any time by removing Consign in their Clover or Square dashboard, which stops all reading. Ask us and we delete that store's tokens and the sales read from it.</li>
<li>We delete a business and everything it entered on request.</li>
</ul>
<h2>Changes</h2>
<p>If this policy changes, the new version is posted here with a new date.</p>
<h2>Contact</h2>
<p>Questions, or a request to see or delete your data: ${MAIL}.</p>`,
);

export const terms = page(
  'Terms of service',
  `<p>These terms cover your use of Consign, a service of Off By One LLC. By creating an account, using Consign, or connecting a store's Clover or Square account to it, you agree to them.</p>
<h2>The service</h2>
<p>Consign tracks a vendor's stock at the stores that sell it and, for stores that connect their Clover or Square account, reads those stores' items and sales to keep the counts up to date. It is provided as it is, while we keep building it, and may change or stop.</p>
<h2>Accounts and businesses</h2>
<ul>
<li>You sign in with your email address and a password. Keep your password to yourself; you're responsible for what's done with your account.</li>
<li>Create an account for a business only if you can act for it. Before Consign matches a store's items to your business, we check that its name is really yours.</li>
<li>Invite links add people to your business. Each works once and lasts 7 days; share one only with someone who should see and change your business's counts.</li>
</ul>
<h2>Your part</h2>
<ul>
<li>Only connect a Clover or Square account you're allowed to approve, such as your own store's.</li>
<li>Don't misuse the service, try to reach other businesses' data, or overload it.</li>
</ul>
<h2>Store connections</h2>
<p>A connection is read-only: Consign never changes anything in Clover or Square. The store owner can remove it at any time from their Clover or Square dashboard. Clover's and Square's own terms still apply to those accounts.</p>
<h2>No warranty, limited liability</h2>
<p>Counts and sales in Consign help you keep track; check them against the store's own records before relying on them for payouts or orders. To the extent the law allows, Consign comes with no warranty, and Off By One LLC is not liable for indirect or lost-profit damages from using it.</p>
<h2>Governing law</h2>
<p>Off By One LLC is an Oklahoma company. These terms are governed by the laws of the State of Oklahoma, United States, without regard to its conflict-of-law rules.</p>
<h2>Changes and ending</h2>
<p>We may update these terms and post the new version here. You can stop using Consign and delete your account at any time; we may end access for misuse.</p>
<p>How Consign handles data is in the <a href="/privacy">privacy policy</a>.</p>
<h2>Contact</h2>
<p>Questions about these terms: ${MAIL}.</p>`,
);

export const support = page(
  'Support',
  `<p>Need help with Consign, or something looks wrong? Email ${MAIL} and we'll get back to you.</p>
<p>It helps to say which business and store it's about, what you expected and what happened instead. A screenshot helps too.</p>
<h2>Common questions</h2>
<ul>
<li><b>Forgot your password?</b> On the sign-in screen, choose Forgot your password? and we'll email you a code to set a new one.</li>
<li><b>Adding someone to your business?</b> Email us and we'll send you an invite link for them.</li>
<li><b>Store owners:</b> to stop Consign reading your store, remove it in your Clover or Square dashboard. Email us and we'll also delete what it read.</li>
<li><b>Deleting your account:</b> in the app, under Account, Delete Account.</li>
</ul>`,
);
