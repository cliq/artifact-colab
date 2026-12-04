/**
 * "Anyone with the link" end to end: an owner shares an artifact that way, a
 * visitor with no session reads it (frame loaded, no comment sidebar, no API
 * traffic), follows the sign-up call to action (the server runs with
 * SELF_SIGNUP=true), lands back on the artifact signed in and comments on it.
 */

import { expect, test, type Browser, type Page } from '@playwright/test';

import { callTool, extractDocumentId, getArtifactFrame, selectPhraseInFrame, waitForLoginCode } from './helpers.js';

const OWNER = 'link-owner@example.com';
const VISITOR = 'link-visitor@elsewhere-e2e.org';
const SOURCE = '<!doctype html><html><body><h1>Client preview</h1><p>A paragraph anyone with the link may read.</p></body></html>';

async function enterCode(page: Page, email: string): Promise<void> {
  await page.fill('#email-input', email);
  await page.click('#email-form button[type="submit"]');
  await expect(page.locator('#code-form')).toBeVisible();
  await page.fill('#code-input', await waitForLoginCode(email));
  await page.click('#code-form button[type="submit"]');
}

async function publishAsOwner(browser: Browser): Promise<string> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/signin');
  await enterCode(page, OWNER);
  await page.waitForURL('/');
  await page.fill('#wizard-team-name', 'Link sharing team');
  await page.click('#team-wizard button[type="submit"]');
  await page.waitForURL('/');
  await page.goto('/settings/tokens');
  await page.click('form[action="/settings/tokens"] button[type="submit"]');
  const pat = (await page.locator('code.token-plaintext').textContent())!.trim();
  const published = await callTool(page.request, pat, 'publish_artifact', { title: 'Client preview', html: SOURCE });
  const slug = extractDocumentId(published.content[0]!.text);

  // Share it from the menu, the way a person would.
  await page.goto(`/d/${slug}`);
  const share = page.locator('.viewer-toolbar details.share-menu');
  await share.locator('summary').click();
  await share.locator('.share-option', { hasText: 'Anyone with the link' }).click();
  await expect(share.locator('summary')).toHaveText('Public');
  await expect(share.locator('.share-link-note')).toHaveText('Anyone with this link can view the current version without signing in.');
  await context.close();
  return slug;
}

test('a visitor reads a link-shared artifact without an account, then signs up and comments', async ({ browser }) => {
  const slug = await publishAsOwner(browser);

  const context = await browser.newContext();
  const page = await context.newPage();
  const apiCalls: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) apiCalls.push(path);
  });

  const response = await page.goto(`/d/${slug}`);
  expect(response?.status()).toBe(200);
  expect(response?.headers()['x-robots-tag']).toContain('noindex');
  expect(page.url()).toContain(`/d/${slug}`);
  const frame = await getArtifactFrame(page);
  await expect(frame.locator('h1')).toHaveText('Client preview');
  await expect(page.locator('.guest-panel')).toContainText('Viewing as a guest');
  await expect(page.locator('#comments-sidebar')).toHaveCount(0);
  await expect(page.locator('details.share-menu')).toHaveCount(0);
  // Selecting text offers nothing.
  expect(await selectPhraseInFrame(frame, 'anyone with the link')).toBe(true);
  await expect(page.locator('#ac-composer')).toHaveCount(0);
  expect(apiCalls).toEqual([]);

  // An older-version URL is not public.
  await page.goto(`/d/${slug}?version=0`);
  await expect(page).toHaveURL(/\/signin\?next=/);

  // The call to action signs them up and brings them back.
  await page.goto(`/d/${slug}`);
  await page.locator('.viewer-toolbar a.guest-cta', { hasText: 'Sign up to comment' }).click();
  await expect(page).toHaveURL(/\/signin\?next=/);
  await enterCode(page, VISITOR);
  await page.waitForURL((url) => url.pathname === `/d/${slug}`);

  const signedInFrame = await getArtifactFrame(page);
  await expect(signedInFrame.locator('h1')).toBeVisible();
  await expect(page.locator('.guest-panel')).toHaveCount(0);
  expect(await selectPhraseInFrame(signedInFrame, 'anyone with the link')).toBe(true);
  const composer = page.locator('#ac-composer');
  await expect(composer).toBeVisible();
  await composer.locator('textarea').fill('Signed up from the public link.');
  await composer.locator('button:has-text("Save")').click();
  await expect(page.locator('.thread-card', { hasText: 'Signed up from the public link.' })).toBeVisible();

  await context.close();
});
