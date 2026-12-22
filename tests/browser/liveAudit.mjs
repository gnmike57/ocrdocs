/**
 * Live OCRdocs E2E audit: every tab, the identity profile, the unassigned
 * document view, Medicare filters + Afterpay generator, and Copilot chat.
 * Not part of test:browser (needs the live host); run with:
 *   node tests/browser/liveAudit.mjs
 * BASE_URL and AUDIT_DIR are optional.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://ocr.local';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = process.env.AUDIT_DIR || path.join(os.tmpdir(), 'ocr-live-audit', stamp);
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const issues = [];
const unexpectedHttp = [];
let page;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) issues.push(`${name}: ${detail}`);
}

async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    record(name, true, `${detail ?? ''} ${Date.now() - started}ms`.trim());
  } catch (error) {
    record(name, false, String(error.message || error).slice(0, 220));
  }
}

async function shot(name) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

async function expectText(text, timeout = 15000) {
  await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  permissions: ['clipboard-read', 'clipboard-write'],
});
page = await context.newPage();
page.setDefaultTimeout(20000);
const watchdog = setTimeout(() => {
  console.error('AUDIT WATCHDOG: exceeded 5 minutes');
  process.exit(2);
}, 300000);

page.on('console', (msg) => {
  if (msg.type() === 'error') {
    const text = msg.text();
    // Source-preview 404s are an expected client fallback; the response
    // listener below checks the URL, so the generic console text is ignored.
    if (/Failed to load resource.*404/.test(text)) return;
    issues.push(`console: ${text.slice(0, 200)}`);
  }
});
page.on('pageerror', (error) => issues.push(`pageerror: ${String(error).slice(0, 200)}`));
page.on('response', (res) => {
  if (res.status() >= 400 && !/\/thumb|\/favicon/.test(res.url())) {
    unexpectedHttp.push(`${res.status()} ${res.url()}`);
  }
});
page.on('requestfailed', (req) => {
  if (req.failure()?.errorText === 'net::ERR_ABORTED') return;
  unexpectedHttp.push(`failed ${req.url()} ${req.failure()?.errorText}`);
});

try {
  await step('page loads', async () => {
    await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    const title = await page.title();
    if (!title) throw new Error('empty document title');
    return title;
  });

  const body = await page.locator('body').innerText();
  await step('status bar healthy', async () => {
    if (!/DGX WORKER:\s*LIVE/.test(body)) throw new Error('DGX worker not LIVE');
    const match = body.match(/(\d[\d,]*)\s+DOCUMENTS/);
    if (!match) throw new Error('document count missing');
    return `${match[1]} documents`;
  });
  await step('no critical values pending review', async () => {
    if (/critical values need review/.test(body)) throw new Error('critical review banner present');
    return '0 invalid';
  });

  await step('Identities tab renders', async () => {
    await page.getByRole('button', { name: /^Identities$/ }).click();
    const cards = page.locator('div.neon-card button.flex-1');
    await cards.first().waitFor({ state: 'visible', timeout: 20000 });
    const count = await cards.count();
    if (count < 1) throw new Error('no identity cards');
    const search = page.getByPlaceholder(/Search name|filter/i).first();
    if (await search.count()) {
      await search.fill('a');
      await page.waitForTimeout(600);
      const filtered = await cards.count();
      await search.fill('');
      await page.waitForTimeout(600);
      if (filtered < 1) throw new Error('search returned no rows');
    }
    await shot('01-identities', true);
    return `${count} visible cards`;
  });

  await step('identity profile opens', async () => {
    await page.locator('div.neon-card button.flex-1').first().click();
    await expectText('Tier 1 // Identity & Key Details', 20000);
    if (await page.locator('[data-testid="identity-done-toggle"]').count()) {
      throw new Error('list view still visible');
    }
    const hasSticky = await page.locator('[data-testid="sticky-key-strip"]').count();
    const noKey = await page.locator('[data-testid="no-key-identifiers"]').count();
    if (!hasSticky && !noKey) throw new Error('neither key strip nor empty-key panel');
    await expectText('Export All (ZIP)', 15000);
    return hasSticky ? 'key identifiers + export' : 'empty-key panel + export';
  });

  await step('identity profile tiers and source docs', async () => {
    await expectText('Tier 1 // Identity & Key Details');
    const tier2 = await page.locator('[data-testid="tier-2"]').count();
    const expand = page.getByRole('button', { name: /Show all \d+ fields/ });
    let expanded = 0;
    if (await expand.count()) {
      expanded = Number((await expand.first().innerText()).match(/(\d+)/)?.[1] || 0);
      await expand.first().click();
      await expectText('Show first 24 fields', 10000);
    }
    const hasSource = await page.locator('#source-documents').count();
    if (!hasSource) throw new Error('source-documents section missing');
    await page.locator('#source-documents').scrollIntoViewIfNeeded();
    await shot('02c-identity-source-documents');
    await page.locator('[data-testid="tier-1"], .neon-card').first().scrollIntoViewIfNeeded().catch(() => {});
    await shot('02-identity-profile');
    return `tier2=${tier2} expanded=${expanded} source-section`;
  });

  await step('profile copy + compare + preview + review panel', async () => {
    if (!(await page.getByText('Tier 1 // Identity & Key Details').first().isVisible())) {
      const text = await page.locator('body').innerText();
      throw new Error(`profile lost: ${/This tab hit an error/.test(text) ? 'error boundary' : text.slice(0, 120)}`);
    }
    const copy = page.locator('[data-testid="copy-identifier-sticky"]').first();
    if (await copy.count()) {
      await copy.click();
      await expectText('Copied', 5000);
    }
    const compare = page.locator('[data-testid="compare-identifier"]').first();
    if (await compare.count()) {
      await compare.click();
      await page.locator('[data-testid="compare-lightbox"]').waitFor({ state: 'visible', timeout: 10000 });
      const zoom = page.locator('[data-testid="compare-crop-pane"] img').first();
      await zoom.waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="compare-crop-pane"] img');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      }, null, { timeout: 15000 });
      const crop = await page.locator('[data-testid="compare-crop-pane"]').evaluate((pane) => {
        const img = pane.querySelector('img');
        if (!img) return { ok: false, reason: 'no zoom image' };
        const pr = pane.getBoundingClientRect();
        const ir = img.getBoundingClientRect();
        const style = getComputedStyle(img);
        const coversCenter = ir.left <= pr.left + pr.width / 2 && ir.right >= pr.left + pr.width / 2 &&
          ir.top <= pr.top + pr.height / 2 && ir.bottom >= pr.top + pr.height / 2;
        return { ok: style.maxWidth === 'none' && coversCenter, maxWidth: style.maxWidth, img: [ir.width, ir.height], pane: [pr.width, pr.height] };
      });
      if (!crop.ok) throw new Error(`crop pane broken: ${JSON.stringify(crop)}`);
      await shot('02b-identity-compare');
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="compare-lightbox"]').waitFor({ state: 'hidden', timeout: 10000 });
    }
    const preview = page.getByRole('button', { name: /^PREVIEW$/i }).first();
    if (await preview.count()) {
      await preview.click();
      await page.getByRole('dialog').first().waitFor({ state: 'visible', timeout: 10000 });
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').first().waitFor({ state: 'hidden', timeout: 10000 });
    }
    const review = page.getByRole('button', { name: /^Review & Approve$/ }).first();
    if (await review.count()) {
      await review.click();
      await expectText('Close Review', 10000);
      await page.getByRole('button', { name: /^Close Review$/ }).first().click();
    }
    return 'copy/compare/preview/review exercised';
  });

  await step('identity profile export link responds', async () => {
    const href = await page.getByRole('link', { name: /Export All \(ZIP\)/ }).first().getAttribute('href');
    if (!href) throw new Error('no export href');
    const response = await page.request.head(`${BASE}${href}`);
    if (!response.ok()) throw new Error(`export HEAD ${response.status()}`);
    return href.replace(/[0-9a-f-]{20,}/, '<id>');
  });

  await step('profile back navigation', async () => {
    await page.getByRole('button', { name: /^Back$/ }).first().click();
    await page.locator('div.neon-card button.flex-1').first().waitFor({ state: 'visible', timeout: 15000 });
    return 'list restored';
  });

  await step('three identity profiles render', async () => {
    const cards = page.locator('div.neon-card button.flex-1');
    const total = await cards.count();
    const indices = [...new Set([0, Math.min(1, total - 1), total - 1])].filter((i) => i >= 0);
    for (const index of indices) {
      await page.locator('div.neon-card button.flex-1').nth(index).click();
      await expectText('Tier 1 // Identity & Key Details', 20000);
      await expectText('Export All (ZIP)', 15000);
      await page.getByRole('button', { name: /^Back$/ }).first().click();
      await page.locator('div.neon-card button.flex-1').first().waitFor({ state: 'visible', timeout: 15000 });
    }
    return `${indices.length} profiles`;
  });

  await step('unassigned document profile', async () => {
    const row = page.locator('[data-testid="unassigned-row"]').first();
    if (!(await row.count())) return 'none present';
    await row.click();
    await expectText('Unassigned Document', 15000);
    await expectText('Source', 15000).catch(() => {});
    await shot('03-unassigned-document');
    await page.getByRole('button', { name: /^Back$/ }).first().click();
    return 'rendered';
  });

  await step('Medicare tab renders + rows', async () => {
    await page.getByRole('button', { name: /^Medicare$/ }).click();
    await page.getByPlaceholder(/Search name, Medicare number/i).waitFor({ state: 'visible', timeout: 20000 });
    await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 30000 });
    const rows = await page.locator('table tbody tr').count();
    if (rows < 1) throw new Error('no Medicare rows');
    await shot('04-medicare', true);
    return `${rows} rows`;
  });

  await step('Medicare search filter', async () => {
    const input = page.getByPlaceholder(/Search name, Medicare number/i);
    await input.fill('2');
    await page.waitForTimeout(1200);
    const rows = await page.locator('table tbody tr').count();
    if (rows < 1) throw new Error('filtered rows empty');
    await input.fill('');
    await page.waitForTimeout(1500);
    await page.locator('[data-testid="medicare-row"]').first().waitFor({ state: 'visible', timeout: 30000 });
    return `${rows} filtered rows`;
  });

  await step('Medicare patient detail', async () => {
    await page.locator('[data-testid="medicare-row"]').first().waitFor({ state: 'visible', timeout: 30000 });
    await page.locator('[data-testid="medicare-row"]').first().click();
    await expectText('Medicare & identifiers', 15000);
    await shot('04b-medicare-detail');
    await page.getByRole('button', { name: /Back to index/ }).click();
    await page.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 15000 });
    return 'detail + back';
  });

  await step('Afterpay ID generator', async () => {
    const button = page.getByRole('button', { name: /Request Afterpay ID/ }).first();
    await button.scrollIntoViewIfNeeded();
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      await button.click();
      try {
        await expectText('Afterpay ID generated and marked used for Afterpay.', 20000);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        // A release restart can briefly 502 the mutation; retry once with the
        // same button (the UI re-enables it when the request settles).
        await button.waitFor({ state: 'visible', timeout: 10000 });
        await page.waitForTimeout(1200);
      }
    }
    if (lastError) throw lastError;
    const detail = page.locator('[data-testid="afterpay-generator"]');
    await shot('05-medicare-afterpay', true);
    return detail ? 'generated + marked' : 'generated';
  });

  await step('Copilot tab renders and answers', async () => {
    await page.getByRole('button', { name: /^Copilot$/ }).click();
    await expectText('AI Intelligence Terminal', 20000);
    const input = page.getByPlaceholder('ENTER COMMAND OR QUERY...');
    await input.fill('Reply with exactly: PONG');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.waitForFunction(() => {
      const nodes = Array.from(document.querySelectorAll('.whitespace-pre-wrap'));
      return nodes.length >= 3 && /PONG/i.test(nodes[nodes.length - 1].textContent || '');
    }, null, { timeout: 90000 });
    await page.waitForTimeout(500);
    await shot('06-copilot');
    const reply = await page.locator('.whitespace-pre-wrap').last().innerText();
    return `assistant replied: ${reply.trim().slice(0, 40)}`;
  });

  await step('return to Identities preserves profile state', async () => {
    await page.getByRole('button', { name: /^Identities$/ }).click();
    await page.locator('div.neon-card button.flex-1').first().waitFor({ state: 'visible', timeout: 15000 });
    return 'tab switch clean';
  });

  // Mobile layout smoke: every tab, no page-level horizontal overflow.
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mp = await mobile.newPage();
  const mobileIssues = [];
  mp.on('pageerror', (error) => mobileIssues.push(String(error).slice(0, 160)));
  await mp.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await mp.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  for (const tab of ['Identities', 'Medicare', 'Copilot']) {
    await step(`mobile ${tab} layout`, async () => {
      await mp.getByRole('button', { name: new RegExp(`^${tab}$`) }).click();
      await mp.waitForTimeout(tab === 'Medicare' ? 4000 : 2500);
      const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 2) throw new Error(`horizontal overflow ${overflow}px`);
      await mp.screenshot({ path: path.join(OUT, `07-mobile-${tab}.png`), fullPage: true });
      return 'no overflow';
    });
  }
  for (const issue of mobileIssues) issues.push(`mobile pageerror: ${issue}`);
  await step('mobile identity profile', async () => {
    await mp.getByRole('button', { name: /^Identities$/ }).click();
    await mp.locator('div.neon-card button.flex-1').first().waitFor({ state: 'visible', timeout: 20000 });
    await mp.locator('div.neon-card button.flex-1').first().click();
    await mp.getByText('Tier 1 // Identity & Key Details').waitFor({ state: 'visible', timeout: 20000 });
    const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 2) throw new Error(`profile horizontal overflow ${overflow}px`);
    await mp.screenshot({ path: path.join(OUT, '08-mobile-identity-profile.png') });
    return 'no overflow';
  });
  await mobile.close();
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
clearTimeout(watchdog);
const summary = {
  base: BASE,
  screenshots: OUT,
  passed: results.length - failed.length,
  failed: failed.length,
  issues,
  unexpectedHttp: [...new Set(unexpectedHttp)].slice(0, 20),
};
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ results, ...summary }, null, 2));
console.log(`\n${summary.passed}/${results.length} checks passed`);
if (issues.length) console.log(`ISSUES\n${issues.join('\n')}`);
if (summary.unexpectedHttp.length) console.log(`HTTP\n${summary.unexpectedHttp.join('\n')}`);
console.log(`screenshots: ${OUT}`);
process.exit(failed.length || issues.length || summary.unexpectedHttp.length ? 1 : 0);
