/**
 * Real browser, real server (see playwright.config.ts): sign-up, a sample analysis reaching Ready, findings, map search,
 * the Sample pill, honest cost labels, and cancelling a queued analysis. No model is configured, so nothing leaves the
 * machine and every cost figure is an estimate.
 */
import { existsSync } from 'node:fs';
import { chromium, expect, test, type Page } from '@playwright/test';

const browserMissing = !existsSync(chromium.executablePath());
test.skip(
  browserMissing,
  `Chromium is not installed for this Playwright version (${chromium.executablePath()}): run \`npx playwright install chromium\``,
);

const PASSWORD = 'a-long-e2e-passphrase-42';
const uniqueEmail = (label: string) => `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;

async function signUp(page: Page, label: string): Promise<void> {
  await page.goto('/signin', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Name').fill(label);
  await page.getByLabel('Email').fill(uniqueEmail(label));
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  // 'commit': the page embeds a decorative world iframe whose load event can lag; the URL is what matters here.
  await page.waitForURL(/\/start([?#]|$)/, { waitUntil: 'commit' });
}

test.describe.serial('Arcwise in a browser', () => {
  let page: Page;
  let analysisUrl = '';

  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    // The decorative WebGL background (an iframe) renders in software in headless Chromium and can starve the main
    // thread for minutes. It carries no app behaviour, so it is replaced by an empty page in these tests.
    await page.route('**/landing-pages/arcwise-world.html', r =>
      r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>world</title>' }),
    );
  });
  test.afterAll(async () => {
    await page.close();
  });

  test('signs up with email and password and lands on /start', async () => {
    await signUp(page, 'e2e-user');
    await expect(page.getByText('Or try a sample:')).toBeVisible();
    const me = await page.request.get('/api/me');
    expect(me.status()).toBe(200);
    expect((await me.json()).user.login).toBe('e2e-user');
  });

  test('runs the helpdesk sample to Ready, with the Sample pill', async () => {
    await page.getByRole('button', { name: /^helpdesk/ }).click();
    await page.waitForURL(/\/a\/[0-9a-f-]{36}$/, { waitUntil: 'commit' });
    analysisUrl = page.url();
    const head = page.locator('header.main-head');
    await expect(head.locator('.pill', { hasText: 'Ready' })).toBeVisible({ timeout: 120_000 });
    await expect(head.locator('.pill.syn', { hasText: 'Sample' })).toBeVisible();
    await expect(head.getByRole('heading', { level: 1 })).toHaveText('sample/helpdesk');
  });

  test('shows the findings list with rule ids and file:line', async () => {
    await page.goto(analysisUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('button.nav-row[title="Risks"]').click();
    const items = page.locator('section.reading .rows button.item');
    await expect(items.first()).toBeVisible();
    expect(await items.count()).toBeGreaterThan(0);
    await expect(items.first().locator('.item-path')).toHaveText(/\S+:\d+/);
    await expect(items.first().locator('.item-meta .mono').first()).toHaveText(/^ARC-[A-Z]+-\d+$/);
  });

  test('finds a file on the map with the search box', async () => {
    const box = page.getByRole('combobox', { name: 'Find a file on the map' });
    await box.fill('classify');
    const options = page.getByRole('option');
    await expect(options.first()).toBeVisible();
    await expect(options.first()).toContainText('classify');
  });

  test('labels cost figures as estimates and never as verified or proven', async () => {
    await page.locator('button.nav-row[title="Cost"]').click();
    const reading = page.locator('section.reading');
    await expect(reading.locator('.pill', { hasText: /^Estimated$/ }).first()).toBeVisible();
    const text = await page.locator('main.main').innerText();
    expect(text).not.toMatch(/\bverified saving|\bproven\b|\bguaranteed\b/i);
    // No model and no replay ran, so nothing can be shown as validated money.
    expect(text).not.toMatch(/\$[\d,.]+[^\n]*validated saving/i);
  });

  test('offers Cancel for a queued analysis, and cancelling it ends the run', async () => {
    // WORKER_CONCURRENCY=1: create several analyses at once so the last one waits in the queue.
    const origin = new URL(analysisUrl).origin;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await page.request.post('/api/analyses', { data: { fixture: 'nextjs-chat' }, headers: { Origin: origin } });
      expect(r.status(), await r.text()).toBe(202);
      ids.push((await r.json()).id as string);
    }
    await page.goto(`/a/${ids[ids.length - 1]}`, { waitUntil: 'domcontentloaded' });
    const cancel = page.getByRole('button', { name: /^Cancel( analysis)?$/ }).first();
    await expect(cancel).toBeVisible();
    await cancel.click();
    // The legacy /api shape maps `cancelled` to `failed` + "The analysis was cancelled." (A-INT decision), so the page
    // shows the "stopped" state with that message rather than its separate "cancelled" heading.
    await expect(page.getByText('The analysis was cancelled.')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    const v1 = await page.request.get(`/api/v1/analyses/${ids[ids.length - 1]}`);
    expect(v1.status()).toBe(200);
    // Both mounts serve the legacy document for a single analysis: status failed + the cancellation message.
    expect(await v1.json()).toMatchObject({ status: 'failed', error: 'The analysis was cancelled.' });
  });
});
