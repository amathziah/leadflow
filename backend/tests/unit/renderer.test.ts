import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { closeRenderer, decideRequest, renderPage } from '../../src/modules/evidence/renderer.js';
import { extractPage } from '../../src/modules/evidence/htmlText.js';

const fresh = { mainServed: false, mainUrl: 'https://8.8.4.4/app', requests: 0, bytes: 0 };

test('decideRequest serves the page itself once, from the fetched HTML', () => {
  const nav = { url: 'https://8.8.4.4/app', resourceType: 'document', isNavigation: true };
  assert.deepEqual(decideRequest(nav, fresh), { action: 'main' });
  assert.equal(decideRequest(nav, { ...fresh, mainServed: true }).action, 'abort');
  // A script sending the page elsewhere, or a frame, is not followed.
  assert.equal(decideRequest({ ...nav, url: 'https://8.8.4.4/elsewhere' }, fresh).action, 'abort');
});

test('decideRequest allows only scripts and data requests, within budget', () => {
  const req = (resourceType: string, url = 'https://8.8.4.4/x') => decideRequest({ url, resourceType, isNavigation: false }, { ...fresh, mainServed: true });
  assert.equal(req('script').action, 'check');
  assert.equal(req('xhr').action, 'check');
  assert.equal(req('fetch').action, 'check');
  assert.equal(req('other').action, 'check'); // preloads an app starts from
  for (const type of ['image', 'font', 'stylesheet', 'media', 'websocket', 'ping', 'manifest']) assert.equal(req(type).action, 'abort', type);
  assert.equal(req('script', 'file:///etc/passwd').action, 'abort');
  assert.equal(req('fetch', 'ftp://8.8.4.4/x').action, 'abort');
  const busy = decideRequest({ url: 'https://8.8.4.4/x', resourceType: 'fetch', isNavigation: false }, { ...fresh, mainServed: true, requests: 60 });
  assert.equal(busy.action, 'abort');
});

/** True when a headless Chromium can be launched here (not in CI). */
const browserAvailable = await chromium.launch({ headless: true }).then(async (b) => { await b.close(); return true; }, () => false);

after(() => closeRenderer());

test('renderPage runs scripts and refuses private, frame and image requests', { skip: !browserAvailable && 'no Chromium here' }, async () => {
  // The page shell as a plain fetch would see it: almost no text.
  const shell = `<!doctype html><html><head><title>App</title></head><body>
    <div id="root"></div>
    <img src="https://8.8.4.4/logo.png">
    <iframe src="https://8.8.4.5/embed"></iframe>
    <script>
      fetch('http://127.0.0.1:4000/admin').catch(() => {});
      fetch('http://169.254.169.254/latest/meta-data/').catch(() => {});
      document.getElementById('root').innerHTML =
        '<h1>About Acme</h1><p>' + 'Acme builds payment software for small clinics. '.repeat(8) + '</p>';
    </script></body></html>`;
  assert.ok(extractPage(shell, 'https://8.8.4.4/app').text.length < 200);

  const out = await renderPage('https://8.8.4.4/app', shell);
  const text = extractPage(out.html, 'https://8.8.4.4/app').text;
  assert.match(text, /About Acme/);
  assert.ok(text.length > 200);

  const reasonFor = (part: string) => out.blocked.find((b) => b.url.includes(part))?.reason ?? '';
  assert.match(reasonFor('127.0.0.1'), /non-public|port/);
  assert.match(reasonFor('169.254.169.254'), /non-public/);
  assert.match(reasonFor('logo.png'), /image/);
  assert.match(reasonFor('8.8.4.5'), /navigation or frame/);
  assert.equal(out.requests, 0); // nothing went to the network
});
