import { expect, test } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import WebSocket from 'ws';
import { DevServer } from '../src/index.js';

const devServer = new DevServer({
  port: 3000,
  webroot: 'test/fixture',
  spa: true,
});

const getClientScriptOriginal = devServer.getClientScript;

Object.assign(devServer, {
  getClientScript() {
    return getClientScriptOriginal
      .call(this)
      .replace(/navigator.webdriver/g, 'false');
  },
});

const indexOriginal = readFileSync('test/fixture/index.html', 'utf-8');
const styleOriginal = readFileSync('test/fixture/style.css', 'utf-8');
const svgOriginal = readFileSync('test/fixture/SMPTE_Color_Bars.svg', 'utf-8');

test.beforeAll(async () => {
  await devServer.start();
});

test.afterEach(() => {
  writeFileSync('test/fixture/index.html', indexOriginal);
  writeFileSync('test/fixture/style.css', styleOriginal);
});

test.afterAll(async () => {
  await devServer.close();
});

test('Serves fixture', async ({ page }) => {
  await page.goto('http://localhost:3000');

  await expect(page.locator('h1')).toHaveText('Hello, World!');
});

test('Serves index.html for non-existing paths', async ({ page }) => {
  await page.goto('http://localhost:3000/other');

  await expect(page.locator('h1')).toHaveText('Hello, World!');
});

test('Causes reload when index.html is modified', async ({ page }) => {
  await page.goto('http://localhost:3000');

  await expect(page.locator('h1')).toHaveText('Hello, World!');
  await page.locator('[name=testInput]').fill('This clears because of reload');

  writeFileSync(
    'test/fixture/index.html',
    indexOriginal.replace(/Hello, World!/g, 'Hello, Test!'),
  );

  await expect(page.locator('h1')).toHaveText('Hello, Test!');
  await expect(page.locator('[name=testInput]')).toHaveValue('');
});

test('Causes reload for non-existing paths when index.html is modified', async ({
  page,
}) => {
  await page.goto('http://localhost:3000/other');

  await expect(page.locator('h1')).toHaveText('Hello, World!');
  await page.locator('[name=testInput]').fill('This clears because of reload');

  writeFileSync(
    'test/fixture/index.html',
    indexOriginal.replace(/Hello, World!/g, 'Hello, Test!'),
  );

  await expect(page.locator('h1')).toHaveText('Hello, Test!');
  await expect(page.locator('[name=testInput]')).toHaveValue('');
});

test('Hot reloads CSS when modified', async ({ page }) => {
  await page.goto('http://localhost:3000');

  await page.locator('[name=testInput]').fill('This stays');

  writeFileSync(
    'test/fixture/style.css',
    styleOriginal + '\nh1 { display: none }',
  );

  await expect(page.locator('h1')).toBeVisible({ visible: false });
  await expect(page.locator('[name=testInput]')).toHaveValue('This stays');
});

test('Hot reloads absolute, relative and srcset images from nested pages', async ({
  page,
}) => {
  await page.goto('http://localhost:3000/nested/');
  await expect(page.locator('img')).toHaveCount(5);

  // Record which images get their src or srcset re-applied; also marks
  // the window so a full page reload would be detected
  await page.evaluate(() => {
    const w = window as unknown as { reappliedSrcs: string[] };

    w.reappliedSrcs = [];

    new MutationObserver((records) => {
      for (const record of records) {
        const name = record.attributeName ?? '';
        const value = (record.target as Element).getAttribute(name);

        w.reappliedSrcs.push(`${name}=${value}`);
      }
    }).observe(document.body, {
      subtree: true,
      attributeFilter: ['src', 'srcset'],
    });
  });

  const wrongRequests: string[] = [];

  page.on('request', (request) => {
    if (request.url().includes('/nested/SMPTE_Color_Bars.svg')) {
      wrongRequests.push(request.url());
    }
  });

  const refetch = page.waitForRequest(
    'http://localhost:3000/SMPTE_Color_Bars.svg',
  );

  writeFileSync('test/fixture/SMPTE_Color_Bars.svg', svgOriginal);

  await refetch;

  await expect
    .poll(() =>
      page.evaluate(() =>
        [
          ...new Set(
            (window as unknown as { reappliedSrcs: string[] }).reappliedSrcs,
          ),
        ].sort(),
      ),
    )
    .toEqual([
      'src=../SMPTE_Color_Bars.svg',
      'src=/SMPTE_Color_Bars.svg',
      'srcset=/SMPTE_Color_Bars.svg 100w',
      // Matches on a candidate that is not first in the list
      'srcset=/missing-2x.svg 2x, ../SMPTE_Color_Bars.svg 1x',
      // Not expected: srcset="/missing.svg 1x" does not reference the file
    ]);

  expect(wrongRequests).toEqual([]);
});

test('Rejects start() when port is in use', async () => {
  const other = new DevServer({ port: 3000, webroot: 'test/fixture' });

  await expect(other.start()).rejects.toThrow(/EADDRINUSE/);
});

test('Closes with connected WebSocket clients', async () => {
  const other = new DevServer({ port: 0, webroot: 'test/fixture' });

  await other.start();

  const webSocket = new WebSocket(other.getBaseURL().replace(/^http/, 'ws'));

  await new Promise((resolve, reject) => {
    webSocket.on('open', resolve);
    webSocket.on('error', reject);
  });

  const clientClosed = new Promise((resolve) => webSocket.on('close', resolve));

  await other.close();
  await clientClosed;
});
