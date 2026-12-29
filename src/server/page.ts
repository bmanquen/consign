// Expo Hosting sends page URLs to its worker, not to public/'s HTML files, so these routes answer with the
// document Exact built for the path. scripts/build-web.sh puts one per route in public/pages/, and routes.json
// says which document serves which path (a route with a parameter, such as /store/:id, has one shared document).
type Route = { document: string; pattern: string; redirect?: string; status?: number };

const isRoute = (v: unknown): v is Route =>
  typeof v === 'object' && v !== null && 'document' in v && typeof v.document === 'string' && 'pattern' in v && typeof v.pattern === 'string';

const matches = (pattern: string, path: string) => {
  const want = pattern.split('/');
  const got = path.split('/');
  return want.length === got.length && want.every((w, i) => (w.startsWith(':') ? got[i] !== '' : w === got[i]));
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : '/';
  const listed = await fetch(new URL('/pages/routes.json', url));
  if (!listed.ok) return new Response('The app pages are missing from this deploy.', { status: 500 });
  const body: unknown = await listed.json();
  const route = (Array.isArray(body) ? body.filter(isRoute) : []).find((r) => matches(r.pattern, path));
  if (route?.redirect) return Response.redirect(new URL(route.redirect, url), route.status ?? 308);
  const page = await fetch(new URL(`/pages/${route?.document ?? '404.html'}`, url));
  if (!page.ok) return new Response('The app page is missing from this deploy.', { status: 500 });
  return new Response(page.body, { status: route ? 200 : 404, headers: { 'content-type': 'text/html; charset=utf-8' } });
}
