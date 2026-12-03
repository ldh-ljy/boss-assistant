// Manual, read-only compatibility comparison. Never clicks or submits a form.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { findBrowser } from '../src/browser.js';

const server = createServer();
server.listen(0, '127.0.0.1');
await new Promise<void>(done => server.once('listening', done));
const port = (server.address() as { port: number }).port;
await new Promise<void>(done => server.close(() => done()));
const root = resolve('data/diagnostics'); mkdirSync(root, { recursive: true });
const profile = mkdtempSync(join(root, 'login-comparison-'));
const stockArgs = process.argv.includes('--stock-args');
const headless = process.argv.includes('--headless');
const browser = await puppeteer.launch({
  executablePath: findBrowser(), headless, userDataDir: profile,
  ignoreDefaultArgs: stockArgs ? [] : ['--enable-automation'], debuggingPort: stockArgs ? 0 : port,
  defaultViewport: null, args: ['--no-first-run', '--no-default-browser-check'],
});
try {
  const page = (await browser.pages())[0];
  const navigation: string[] = []; const errors: string[] = [];
  const sourcesDir = join(profile, 'captured-sources'); mkdirSync(sourcesDir);
  const session = await page.createCDPSession();
  const sourceReads: Promise<unknown>[] = []; const candidates: unknown[] = [];
  if (!process.argv.includes('--no-sources')) session.on('Debugger.scriptParsed', event => {
    sourceReads.push(session.send('Debugger.getScriptSource', { scriptId: event.scriptId }).then(value => {
      if (/about:blank|webdriver/.test(value.scriptSource)) {
        const name = `script-${event.scriptId.replace(/[^a-zA-Z0-9_-]/g, '_')}.js`;
        writeFileSync(join(sourcesDir, name), value.scriptSource);
        candidates.push({ file: name, url: event.url.split('?')[0], matches: [...value.scriptSource.matchAll(/.{0,100}(?:about:blank|webdriver).{0,170}/g)].slice(0, 6).map(m => m[0]) });
      }
    }).catch(() => {}));
  });
  await session.send('Debugger.enable');
  await session.send('Debugger.setSkipAllPauses', { skip: true });
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigation.push(frame.url().split('?')[0]); });
  page.on('pageerror', error => errors.push((error as Error).message.slice(0, 250)));
  const webdriver = await page.evaluate(() => navigator.webdriver);
  let navigationError = '';
  try { await page.goto('https://www.zhipin.com/web/user/?intent=0', { waitUntil: 'domcontentloaded', timeout: 20000 }); }
  catch (error) { navigationError = (error as Error).message.slice(0, 250); }
  await new Promise(done => setTimeout(done, 4000));
  const snapshot = await page.evaluate(() => ({ title: document.title, textLength: document.body?.innerText.length ?? 0, inputs: document.querySelectorAll('input').length })).catch(() => null);
  await Promise.allSettled(sourceReads);
  await session.detach();
  const report = { stockArgs, headless, webdriver, finalUrl: page.url().split('?')[0], navigation, navigationError, errors: errors.slice(0, 8), snapshot, candidates };
  writeFileSync(join(root, 'login-comparison.json'), JSON.stringify(report, null, 2));
  await page.screenshot({ path: join(root, 'login-comparison.png') });
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }
