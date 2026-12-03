import {
  chromium,
  webkit,
} from 'playwright';
const [which, page_ = 'probe.html', query = ''] = process.argv.slice(2);
const launchers = {
  chrome: () =>
    chromium.launch({
      channel: 'chrome',
      headless: false,
      // Muted unless SOUND=1 (the pages also put a zero gain before the destination).
      args: ['--autoplay-policy=no-user-gesture-required', ...(process.env.SOUND === '1' ? [] : ['--mute-audio'])],
    }),
  webkit: () => webkit.launch({ headless: false }),
};
const browser = await launchers[which]();
const context = await browser.newContext();
const page = await context.newPage();
page.on('console', (m) => process.stdout.write(`[${which}] ${m.text().slice(0, 600)}\n`));
page.on('pageerror', (e) => process.stdout.write(`[${which}] PAGEERROR ${e.message}\n`));
await page.goto(`http://localhost:8766/${page_}?b=${which}&${query}`);
// One click per trial (each needs its own user activation in Safari).
await page.waitForFunction(() => window.__remaining !== undefined || window.__done, null, {
  timeout: 30000,
});
while (!(await page.evaluate(() => window.__done))) {
  const before = await page.evaluate(() => window.__remaining);
  await page.click('#go');
  // HIDE=1: put another tab in front while the trial runs (background-tab throttling).
  let other = null;
  if (process.env.HIDE && before < (await page.evaluate(() => window.__planLength ?? 1e9))) {
    // Minimize the window (CDP): the page becomes hidden, as in a background tab.
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    other = { close: () => cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }) };
  }
  await page.waitForFunction(
    (n) => window.__done || window.__remaining < n,
    before,
    { timeout: +(process.env.TRIAL_TIMEOUT ?? 180000) }
  );
  if (other) await other.close();
}
await browser.close();
