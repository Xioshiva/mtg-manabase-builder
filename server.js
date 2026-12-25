// Tiny static file server: `node server.js`, then open http://localhost:5173
// (or http://manabuilder once `node scripts/hostname.js add` has set the name up).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { staticFile } from './static-file.js';
import { importDeckLink, recognizeDeckLink } from './public/lib/importers.js';
import { NAME, nameIsSetUp } from './hostname.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const port = Number(process.env.PORT) || 5173;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

const app = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/deck') {
    // Fetches a Moxfield or MTGTop8 deck for the page (those sites block browser requests).
    const link = url.searchParams.get('url') || '';
    res.setHeader('Content-Type', 'application/json');
    if (!recognizeDeckLink(link)) { res.writeHead(400).end(JSON.stringify({ error: 'Not a Moxfield or MTGTop8 deck link' })); return; }
    try {
      const deck = await importDeckLink(link);
      res.writeHead(200).end(JSON.stringify(deck));
    } catch (err) {
      res.writeHead(502).end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  const file = staticFile(root, url.pathname);
  if (!file) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
};

// `--open` (what "Start Manabase Builder.cmd" uses) opens the Tune page in the default browser.
const openPage = () => {
  if (!process.argv.includes('--open')) return;
  const page = `http://localhost:${port}/tune.html`;
  const [cmd, ...args] = { win32: ['cmd', '/c', 'start', '', page], darwin: ['open', page] }[process.platform] ?? ['xdg-open', page];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => console.log(`Open ${page} in your browser`)).unref();
};

createServer(app)
  .on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.log(`Port ${port} is in use. If that is the manabase builder, it is already running at http://localhost:${port}`);
    openPage();
    process.exitCode = 1;
  })
  .listen(port, () => {
    console.log(`Manabase builder running at http://localhost:${port} (tune lands at http://localhost:${port}/tune.html)`);
    openPage();
  });

// With the name set up, also answer on port 80 so http://manabuilder needs no port number.
if (await nameIsSetUp()) {
  if (process.env.PORT) console.log(`Also at http://${NAME}${port === 80 ? '' : `:${port}`}`);
  else {
    createServer(app)
      // On Windows any program may use port 80, so a refusal there means IIS or another server has it.
      .on('error', (err) => console.log(`Port 80 is ${err.code === 'EADDRINUSE' || process.platform === 'win32' ? 'used by another program' : 'not open to this account'}, so open http://${NAME}:${port} instead`))
      .listen(80, () => console.log(`Also at http://${NAME}`));
  }
}
