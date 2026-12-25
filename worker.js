// The online version's only server code (see wrangler.jsonc). It fetches a Moxfield or
// MTGTop8 deck for the page, like server.js does on your own computer. Everything else is
// a file from public/, and the simulations run in the visitor's browser.
import { deckApi } from './public/lib/importers.js';

export async function handle(request, opts) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/deck') return new Response('Not found', { status: 404 });
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  const { status, body } = await deckApi(url.searchParams.get('url'), opts);
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export default { fetch: (request) => handle(request) };
