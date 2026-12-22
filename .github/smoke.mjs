// Browser smoke test: serves public/ and the real Worker (src/worker.js) on an in-memory
// database (.github/serve.mjs), then uses Satchel in headless Chrome on desktop and phone
// sizes: typing in a recipe, finding and scaling it, planning a dinner, making a trip, and
// opening it all again offline.
//   node --import ./tests/cf-shim.mjs .github/smoke.mjs     (SHOTS=dir also saves screenshots)
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { serve, makeEnv } from './serve.mjs';
import { PANCAKES } from '../tests/helpers.js';

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { ({ chromium } = createRequire(import.meta.url)('playwright')); }
const server = await serve(makeEnv(), 0);
const base = `http://localhost:${server.address().port}`;
const shots = process.env.SHOTS;
if (shots) await mkdir(shots, { recursive: true });
let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log(`ok: ${name}`); } catch (err) { failed++; console.error(`FAIL: ${name}: ${String(err.message || err).split('\n')[0]}`); }
};
const must = (ok, why) => { if (!ok) throw new Error(why); };

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
async function newPage(viewport, extra = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: shots ? 2 : 1, locale: 'en-AU', timezoneId: 'Australia/Melbourne', ...extra });
  ctx.setDefaultTimeout(5000);
  // The switcher and the shared stylesheet are on adrianlam.com: no outside network here.
  await ctx.route('https://adrianlam.com/**', (r) => r.fulfill({ status: 200, contentType: r.request().url().includes('.css') ? 'text/css' : 'text/html', body: '' }));
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/adrianlam\.com|Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
  return { ctx, page };
}
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png` }) : null);

const { ctx, page } = await newPage({ width: 1366, height: 860 });
await step('Today opens', async () => {
  await page.goto(`${base}/`);
  await page.locator('main', { hasText: 'No trips planned' }).waitFor();
});
await step('a recipe is saved and shown', async () => {
  const made = await page.evaluate(async (body) => {
    const me = await (await fetch('/api/v1/me')).json();
    const r = await fetch('/api/v1/recipes', { method: 'POST', headers: { 'x-chow': '1', 'content-type': 'application/json' }, body: JSON.stringify({ ...body, household: me.households[0].id }) });
    return r.status;
  }, PANCAKES);
  must(made === 201, `saving answered ${made}`);
  await page.goto(`${base}/#/meals`);
  await page.reload();
  await page.locator('main', { hasText: '1 recipe' }).waitFor();
  await page.getByPlaceholder(/Search recipes/).fill('pancak');
  await page.locator('main a', { hasText: 'Pancakes' }).first().click();
  await page.locator('main', { hasText: 'Whisk the flour' }).waitFor();
  await shot(page, 'recipe');
});
await step('servings scale', async () => {
  must((await page.locator('main').innerText()).includes('300 ml milk'), 'no milk to start with');
  await page.getByLabel('More', { exact: true }).click();
  await page.locator('main', { hasText: '375 ml milk' }).waitFor();
});
await step('a dinner goes on the plan', async () => {
  await page.goto(`${base}/#/meals/plan`);
  await page.locator('.ch-day-empty').first().click();
  await page.getByRole('button', { name: 'A recipe' }).click();
  await page.locator('dialog[open]').getByText('Pancakes').first().click();
  await page.locator('main', { hasText: 'Pancakes' }).waitFor();
  await shot(page, 'plan');
});
await step('a trip is made', async () => {
  await page.goto(`${base}/#/trips`);
  await page.getByRole('button', { name: 'New trip' }).click();
  await page.getByPlaceholder('Trip name').fill('Smoke trip');
  await page.getByRole('button', { name: 'Make the trip' }).click();
  await page.locator('main', { hasText: 'Smoke trip' }).waitFor();
  await shot(page, 'trip');
});
await step('no errors on the pages', async () => must(!page.errors.length, page.errors.join(' | ')));

await step('opens offline with the copy on the device', async () => {
  await page.goto(`${base}/#/meals`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.locator('main', { hasText: 'Pancakes' }).waitFor();
  await page.waitForTimeout(1000);
  await ctx.setOffline(true);
  await page.reload();
  await page.locator('main', { hasText: 'Pancakes' }).waitFor();
  await ctx.setOffline(false);
});
await ctx.close();

await step('phone: the menu opens and nothing runs off the side', async () => {
  const phone = await newPage({ width: 390, height: 844 }, { isMobile: true, hasTouch: true });
  await phone.page.goto(`${base}/#/meals`);
  await phone.page.locator('main', { hasText: 'Pancakes' }).waitFor();
  for (const hash of ['#/today', '#/meals', '#/r/pancakes', '#/meals/plan', '#/trips']) {
    await phone.page.goto(`${base}/${hash}`);
    await phone.page.waitForTimeout(400);
    const over = await phone.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    must(over <= 1, `${hash} is ${over}px too wide`);
  }
  await phone.page.getByLabel('Menu', { exact: true }).click();
  await phone.page.locator('#side a', { hasText: 'Trips' }).first().waitFor();
  await shot(phone.page, 'phone');
  must(!phone.page.errors.length, phone.page.errors.join(' | '));
  await phone.ctx.close();
});

await browser.close();
server.close();
if (failed) { console.error(`${failed} step(s) failed`); process.exit(1); }
console.log('Satchel works in Chrome');
