// Local sandbox test of the real Plaid Link screens. Needs Playwright + Chromium.
// MODE=new connects First Platypus Bank; MODE=reconnect runs update mode on the first bank needing a reconnect
// (BANK_USER must match the test user that bank was created with). TEST_PASSWORD=<local password> node test/link-ui.cjs
// Drives Plaid Link (sandbox) from /link. MODE=new connects First Platypus; MODE=reconnect clicks Reconnect on the first broken bank.
const { chromium } = require('playwright');
const MODE = process.env.MODE || 'new';
(async () => {
  const browser = await chromium.launch({ proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } });
  const page = await browser.newPage({ deviceScaleFactor: 1, viewport: { width: 1000, height: 800 } });
  await page.goto('http://localhost:8787/login?next=/link');
  await page.fill('input[name=password]', process.env.TEST_PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL('**/link');
  if (MODE === 'new') await page.click('#connect'); else await page.click('[data-reconnect]');
  await page.waitForTimeout(8000);
  const frame = page.frames().find((f) => f.url().includes('cdn.plaid.com/link'));
  const text = async () => (await frame.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 300);
  const clickText = async (re) => { const l = frame.getByRole('button', { name: re }).first(); await l.waitFor({ timeout: 20000 }); await l.click(); };
  let step = 0;
  const snap = async (label) => { step++; await page.screenshot({ path: `${MODE}-${step}.png` }); console.log(`[${step}] ${label}: ${await text()}`); };
  await page.waitForTimeout(6000); console.log('status:', await page.locator('#status').innerText()); console.log('iframes:', (await page.$$('iframe')).length); await snap('opened');
  await clickText(/continue without phone/i);
  if (MODE === 'new') { await page.waitForTimeout(2000); await snap('after phone skip');
    const search = frame.getByRole('textbox').or(frame.locator('input[type=search], input[type=text]')).first();
    await search.fill('First Platypus'); await page.waitForTimeout(2500); await snap('searched');
    await frame.getByText(/First Platypus Bank/i).first().click(); await page.waitForTimeout(2500); await snap('picked bank');
    if (/associated institutions/i.test(await text())) {
      const opts = frame.getByRole('button', { name: /First Platypus Bank/i });
      const n = await opts.count();
      for (let i = 0; i < n; i++) { const name = (await opts.nth(i).innerText()).trim(); if (/^First Platypus Bank$/i.test(name.split('\n')[0]) && !/OAuth/i.test(name)) { await opts.nth(i).click(); break; } }
      await page.waitForTimeout(2500); await snap('picked non-OAuth branch');
    }
  }
  // Credentials screen (new and update mode). Some flows show a Continue first.
  for (let i = 0; i < 8; i++) {
    const t = await text();

    const user = frame.locator('input[name=username], input[id*=username], input[type=text]').first();
    const pass = frame.locator('input[type=password]').first();
    if (await pass.count() && await pass.isVisible()) {
      if (await user.count() && await user.isVisible() && (await user.getAttribute('readonly')) === null) await user.fill(process.env.BANK_USER || 'user_good');
      if ((await pass.getAttribute('readonly')) === null) await pass.fill('pass_good');
      await clickText(/submit|continue|sign in|log in/i);
    } else {
      const skip = frame.getByRole('button', { name: /without saving|finish without|not now|skip|no thanks/i }).first();
      const btn = (await skip.count()) ? skip : frame.getByRole('button', { name: /continue|submit|allow|confirm|done|connect/i }).first();
      if (!(await btn.count())) { const cb = frame.locator('input[type=checkbox]').first(); if (await cb.count()) await cb.check().catch(() => {}); }
      if (await btn.count()) await btn.click().catch(() => {});
    }
    await page.waitForTimeout(3500); await snap(`step ${i}`);
    if (!(await page.$('iframe[id^="plaid-link-iframe"]')) || !(await frame.isDetached?.() === false)) {}
    const status = await page.locator('#status').innerText().catch(() => '');
    if (/Connected|Reconnected|Error/i.test(status)) { console.log('PAGE STATUS:', status); break; }
  }
  await page.waitForTimeout(6000);
  console.log('PAGE STATUS:', await page.locator('#status').innerText().catch(() => '(navigated)'));
  console.log('URL:', page.url());
  await page.screenshot({ path: `${MODE}-final.png` });
  await browser.close();
})().catch(e => { console.error('ERR', e.message.slice(0, 300)); process.exit(1); });
