'use strict';

// Minimal standalone server for the unpaywall finder.
// Serves the static frontend from the repository root and mounts the
// finder routes from ./unpaywall.js. For a fuller deployment behind a
// reverse proxy, only Caddy/nginx and the /unpaywall/api prefix handling
// in your proxy config are extra.

const path = require('path');
const fs = require('fs');
const express = require('express');
const rateLimit = require('express-rate-limit');

// Load server/.env when present, before the finder reads its configuration.
// Real environment values win over the file. No dependency needed.
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const match = line.match(/^\s*([\w.]+)\s*=\s*(.*)?\s*$/);
      if (match && !line.trim().startsWith('#') && !(match[1] in process.env)) {
        process.env[match[1]] = (match[2] || '').replace(/^["']|["']$/g, '');
      }
    }
  }
} catch {
  /* no .env file: environment values alone still work */
}

const { registerUnpaywallRoutes } = require('./unpaywall');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/health', (req, res) => res.json({ ok: true, service: 'unpaywall' }));

registerUnpaywallRoutes(app, { rateLimit });

// Serve the frontend only. Never expose the server directory (source or .env).
app.use((req, res, next) => {
  if (req.path.startsWith('/server/')) return res.status(404).end();
  next();
});
app.use(express.static(path.join(__dirname, '..')));

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`unpaywall listening on :${port}`);
});
