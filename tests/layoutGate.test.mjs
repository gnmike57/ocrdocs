/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * P3 layout/DOM regression gate for the identity detail page
 * (docs/KEY_DETAILS_CLARITY_PLAN.md, docs/REAR_LICENCE_LINKING_AND_CLARITY_PLAN.md).
 *
 * Fast, deterministic, no browser: IdentityDetailPage is bundled for Node with
 * esbuild and rendered via react-dom/server renderToStaticMarkup against
 * synthetic fixtures (never live PHI, never the live database).
 *
 * Effects do not run during SSR and the component starts in its loading state
 * (`loading = true`, `identity = null`), so renderToStaticMarkup on its own
 * would only emit "Loading…". An esbuild onLoad plugin therefore seeds those
 * two initial state values from a per-render fixture; every other line of the
 * real component and its children renders unchanged. If the state
 * declarations change, the plugin throws so this gate fails loudly instead of
 * silently passing on a loading spinner.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = path.join(project, 'node_modules', '.cache', 'layout-gate');
const componentPath = path.join(project, 'src', 'components', 'IdentityDetailPage.tsx');

const IDENTITY_STATE_ORIGINAL = 'const [identity, setIdentity] = useState<IdentityDetail | null>(null);';
const IDENTITY_STATE_SEEDED =
  'const [identity, setIdentity] = useState<IdentityDetail | null>((globalThis as any).__LAYOUT_GATE_IDENTITY__ ?? null);';
const LOADING_STATE_ORIGINAL = 'const [loading, setLoading] = useState(true);';
const LOADING_STATE_SEEDED = 'const [loading, setLoading] = useState(false);';

/** Seed IdentityDetailPage's initial data state so SSR renders the loaded page. */
const ssrSeedPlugin = {
  name: 'layout-gate-ssr-seed',
  setup(build) {
    build.onLoad({ filter: /IdentityDetailPage\.tsx$/ }, async (args) => {
      const raw = await fs.promises.readFile(args.path, 'utf8');
      for (const needed of [IDENTITY_STATE_ORIGINAL, LOADING_STATE_ORIGINAL]) {
        if (!raw.includes(needed)) {
          throw new Error(
            `layoutGate: IdentityDetailPage state declaration changed; update the SSR seed transform (missing: ${needed})`,
          );
        }
      }
      const seeded = raw
        .replace(IDENTITY_STATE_ORIGINAL, IDENTITY_STATE_SEEDED)
        .replace(LOADING_STATE_ORIGINAL, LOADING_STATE_SEEDED);
      return { contents: seeded, loader: 'tsx' };
    });
  },
};

async function buildRenderer() {
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fs.mkdirSync(tempDir, { recursive: true });

  const entryPath = path.join(tempDir, 'entry.mjs');
  const outfile = path.join(tempDir, 'renderer.mjs');
  let importPath = path.relative(tempDir, componentPath).split(path.sep).join('/');
  if (!importPath.startsWith('.')) importPath = `./${importPath}`;

  fs.writeFileSync(
    entryPath,
    [
      "import React from 'react';",
      "import { renderToStaticMarkup } from 'react-dom/server';",
      `import { IdentityDetailPage } from '${importPath}';`,
      '',
      'export function render(fixture) {',
      '  globalThis.__LAYOUT_GATE_IDENTITY__ = fixture;',
      '  try {',
      '    return renderToStaticMarkup(',
      '      React.createElement(IdentityDetailPage, {',
      "        selection: { type: 'identity', id: fixture.identityId },",
      '        onBack: () => {},',
      '      }),',
      '    );',
      '  } finally {',
      '    delete globalThis.__LAYOUT_GATE_IDENTITY__;',
      '  }',
      '}',
      '',
    ].join('\n'),
  );

  await esbuild.build({
    entryPoints: [entryPath],
    outfile,
    bundle: true,
    write: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    logLevel: 'warning',
    plugins: [ssrSeedPlugin],
  });

  return import(pathToFileURL(outfile).href);
}

/* ------------------------------------------------------------------ */
/* Synthetic fixtures (no real personal information)                   */
/* ------------------------------------------------------------------ */

const makeDocument = (id, filename, kind) => ({
  document: {
    id,
    filename,
    original_path: `/synthetic/${filename}`,
    content_hash: null,
    mime_type: 'image/png',
    status: 'extracted',
    uploaded_at: '2026-01-02T03:04:05.000Z',
  },
  extraction: {
    id: `ext-${id}`,
    version: 1,
    documentId: id,
    rawText: null,
    fields: [],
    metadata: {
      extractionVersion: 1,
      createdAt: '2026-01-02T03:04:05.000Z',
      engineUsed: 'layout-gate-fixture',
    },
  },
  documentKind: kind,
});

const makeFields = (count) =>
  Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return {
      name: `Fixture Field ${n}`,
      value: `fixture-value-${n}`,
      confidence: 97.4,
      approved: i % 2 === 0,
      documentId: 'doc-1',
      documentFilename: 'doc-1.png',
    };
  });

const makeKeyId = (kind, label, value, documentId, filename) => ({
  kind,
  label,
  value,
  canonical: value,
  tier: 'single_source',
  explanation: 'Synthetic fixture identifier for the layout gate.',
  sourceCount: 1,
  sources: [{ documentId, filename, mimeType: 'image/png' }],
});

const makeRear = (overrides = {}) => ({
  occurrenceKey: 'rear-fixture-1',
  documentId: 'doc-rear-1',
  identityId: 'id-fixture-1',
  assignmentState: 'assigned',
  verificationState: 'verified',
  document: 'rear-fixture.png',
  page: 2,
  part: 'rear',
  cardUrl: '/api/rear/rear-fixture-1/card',
  pageUrl: '/api/rear/rear-fixture-1/page',
  cardAsset: 'cards/rear-fixture-1.jpg',
  pageAsset: 'pages/rear-fixture-1.jpg',
  bbox: [0, 0, 1, 1],
  modelDecision: 'confirmed',
  modelConfidence: 0.98,
  assignmentBasis: 'expiry_month_year',
  assignmentEvidence: ['expiryMonthYear'],
  ...overrides,
});

const makePhoto = () => ({
  crop: 'crops/photo-1.jpg',
  url: '/api/photos/photo-1.jpg',
  documentId: 'doc-1',
  identityId: 'id-fixture-1',
  assignmentState: 'assigned',
  document: 'doc-1.png',
  page: 1,
  bbox: [0, 0, 1, 1],
  verified: true,
});

const makeIdentity = (overrides = {}) => {
  const documents = overrides.documents ?? [makeDocument('doc-1', 'doc-1.png', 'drivers_licence')];
  const photos = overrides.photos ?? [];
  return {
    identityId: 'id-fixture-1',
    givenNames: 'Layout',
    familyName: 'Gate',
    fullName: 'Layout Gate Person',
    dob: '02-01-1990',
    documentCount: documents.length,
    extractedCount: documents.length,
    pendingCount: 0,
    failedCount: 0,
    thumbnailUrl: null,
    photoCount: photos.length,
    previewDocuments: [],
    mergedIdentityIds: ['id-fixture-1'],
    licencesRead: { licence: true, card: false },
    idEvidence: {
      licenceFrontOrNumber: true,
      licenceBackOrCard: false,
      passportAus: false,
      passportIntl: false,
      medicare: false,
      financials: false,
    },
    searchText: 'layout gate person',
    done: false,
    documents,
    fieldBreakdown: [],
    photos,
    rearLicences: [],
    keyIdentifiers: [],
    creditScore: null,
    ...overrides,
  };
};

/* ------------------------------------------------------------------ */
/* Markup helpers                                                      */
/* ------------------------------------------------------------------ */

const countOccurrences = (html, needle) => html.split(needle).length - 1;
const stripMarkupComments = (html) => html.replace(/<!--[\s\S]*?-->/g, '');
const visibleText = (html) => stripMarkupComments(html).replace(/\s+/g, ' ');

test('identity detail page layout gate (SSR, synthetic fixtures)', async (t) => {
  const originalFetch = globalThis.fetch;
  let renderer;

  t.before(async () => {
    // Effects do not run during SSR, but stub fetch so any accidental network
    // call fails loudly instead of hanging or touching the live app.
    globalThis.fetch = async () => {
      throw new Error('layoutGate: unexpected network fetch during SSR');
    };
    renderer = await buildRenderer();
  });

  t.after(() => {
    globalThis.fetch = originalFetch;
    delete globalThis.__LAYOUT_GATE_IDENTITY__;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* best-effort cleanup on Windows */
    }
  });

  await t.test('identifier fixture renders panels, sticky strip and per-panel copy buttons', () => {
    const keyIds = [
      makeKeyId('licence', "Driver's Licence Number", '043192383', 'doc-licence-1', 'licence-front.png'),
      makeKeyId('card', 'Card Number (Masked)', '**** 4321', 'doc-card-1', 'card-back.png'),
    ];
    const html = renderer.render(makeIdentity({ keyIdentifiers: keyIds }));

    assert.equal(countOccurrences(html, 'data-testid="key-identifier"'), keyIds.length);
    assert.equal(countOccurrences(html, 'data-testid="copy-identifier"'), keyIds.length);
    assert.equal(countOccurrences(html, 'data-testid="compare-identifier"'), keyIds.length);
    assert.ok(
      !html.includes('data-testid="compare-lightbox"'),
      'compare dialog should only render when opened, not in the closed SSR panel',
    );

    const stripStart = html.indexOf('data-testid="sticky-key-strip"');
    assert.ok(stripStart >= 0, 'sticky-key-strip should render when identifiers exist');
    const stripEnd = html.indexOf('class="neon-card rounded-xl p-4 sm:p-6', stripStart);
    assert.ok(stripEnd > stripStart, 'sticky strip should be followed by the hero card');
    const stripHtml = html.slice(stripStart, stripEnd);
    const stripText = visibleText(stripHtml);
    for (const id of keyIds) {
      assert.ok(stripText.includes(id.value), `sticky strip should contain ${id.value}`);
    }
    assert.equal(countOccurrences(stripHtml, 'data-testid="copy-identifier-sticky"'), keyIds.length);
    assert.ok(!html.includes('data-testid="no-key-identifiers"'));

    // image/png sources are previewable, so each panel shows the /preview image
    for (const id of keyIds) {
      assert.ok(
        html.includes(`src="/api/documents/${id.sources[0].documentId}/preview"`),
        `identifier ${id.kind} should render its source preview image`,
      );
    }
  });

  await t.test('no-identifier fixture renders the explicit empty state only', () => {
    const html = renderer.render(makeIdentity({ keyIdentifiers: [] }));

    assert.ok(html.includes('data-testid="no-key-identifiers"'));
    assert.equal(countOccurrences(html, 'data-testid="key-identifier"'), 0);
    assert.ok(!html.includes('data-testid="sticky-key-strip"'));
    assert.equal(countOccurrences(html, 'data-testid="copy-identifier"'), 0);
  });

  await t.test('empty evidence sections are omitted; populated rear licences show their link basis', () => {
    const emptyHtml = renderer.render(makeIdentity({ rearLicences: [], photos: [] }));
    const emptyText = visibleText(emptyHtml);
    assert.ok(!emptyText.includes('Rear Licence Evidence'), 'empty rear-licence section should not render');
    assert.ok(!emptyText.includes('Head Photos'), 'empty head-photos section should not render');
    assert.ok(!emptyHtml.includes('data-testid="rear-link-basis"'));

    const withEvidenceHtml = renderer.render(
      makeIdentity({ rearLicences: [makeRear()], photos: [makePhoto()] }),
    );
    const withEvidenceText = visibleText(withEvidenceHtml);
    assert.ok(withEvidenceText.includes('Rear Licence Evidence'));
    assert.ok(withEvidenceText.includes('Head Photos'));
    assert.ok(withEvidenceHtml.includes('data-testid="rear-link-basis"'));
    assert.ok(withEvidenceText.includes('Linked by'));
    assert.ok(withEvidenceText.includes('Linked by expiry month/year (MM-YY)'));
  });

  await t.test('large field breakdown shows 24 fields plus a toggle; small breakdown has no toggle', () => {
    const countFieldCards = (html) => countOccurrences(html, 'p-2.5 rounded border text-xs ');

    const largeHtml = renderer.render(makeIdentity({ fieldBreakdown: makeFields(30) }));
    assert.equal(countFieldCards(largeHtml), 24);
    const largeText = visibleText(largeHtml);
    const fieldMetaLines = largeText.match(/\d+% · (?:approved|unapproved) · /g) ?? [];
    assert.equal(fieldMetaLines.length, 24);
    assert.ok(largeHtml.includes('data-testid="breakdown-toggle"'));
    assert.ok(largeText.includes('Show all 30 fields'));

    const smallHtml = renderer.render(makeIdentity({ fieldBreakdown: makeFields(10) }));
    assert.equal(countFieldCards(smallHtml), 10);
    assert.ok(!smallHtml.includes('data-testid="breakdown-toggle"'));
  });

  await t.test('document groups collapse by default after the first and cap at 6 cards', () => {
    const licenceDocs = [
      makeDocument('dl-1', 'licence-doc-1.png', 'drivers_licence'),
      makeDocument('dl-2', 'licence-doc-2.png', 'drivers_licence'),
    ];
    const otherDocs = Array.from({ length: 8 }, (_, i) =>
      makeDocument(`other-${i + 1}`, `other-doc-${i + 1}.png`, 'other'),
    );

    const twoGroupHtml = renderer.render(makeIdentity({ documents: [...licenceDocs, ...otherDocs] }));
    const toggleTags = twoGroupHtml.match(/<button[^>]*data-testid="doc-group-toggle"[^>]*>/g) ?? [];
    assert.equal(toggleTags.length, 2);
    assert.ok(/\baria-expanded="true"/.test(toggleTags[0]), 'first group should start expanded');
    assert.ok(/\baria-expanded="false"/.test(toggleTags[1]), 'second group should start collapsed');
    assert.equal(countOccurrences(twoGroupHtml, 'class="neon-card rounded-xl p-4"'), 2);
    assert.ok(twoGroupHtml.includes('licence-doc-1.png'));
    assert.ok(twoGroupHtml.includes('licence-doc-2.png'));
    for (const doc of otherDocs) {
      assert.ok(
        !twoGroupHtml.includes(doc.document.filename),
        `${doc.document.filename} should not render while its group is collapsed`,
      );
    }

    const eightDocs = Array.from({ length: 8 }, (_, i) =>
      makeDocument(`dl-${i + 1}`, `licence-doc-${i + 1}.png`, 'drivers_licence'),
    );
    const oneGroupHtml = renderer.render(makeIdentity({ documents: eightDocs }));
    const singleToggle = oneGroupHtml.match(/<button[^>]*data-testid="doc-group-toggle"[^>]*>/g) ?? [];
    assert.equal(singleToggle.length, 1);
    assert.ok(/\baria-expanded="true"/.test(singleToggle[0]));
    assert.equal(countOccurrences(oneGroupHtml, 'class="neon-card rounded-xl p-4"'), 6);
    assert.ok(visibleText(oneGroupHtml).includes('Show all 8 documents'));
    for (let i = 1; i <= 6; i++) {
      assert.ok(oneGroupHtml.includes(`licence-doc-${i}.png`));
    }
    assert.ok(!oneGroupHtml.includes('licence-doc-7.png'));
    assert.ok(!oneGroupHtml.includes('licence-doc-8.png'));
  });

  await t.test('tiered profile: name + work sub-heading, Tier 1 address/card, Tier 2 employment, Tier 3 remainder', () => {
    const cardNumber = 'P1234567';
    const keyIds = [
      makeKeyId('licence', "Driver's Licence Number", '043192383', 'doc-licence-1', 'licence-front.png'),
      {
        ...makeKeyId('licence_card', 'Licence Card Number', cardNumber, 'doc-rear-1', 'rear-fixture.png'),
        sources: [
          {
            documentId: 'doc-rear-1',
            filename: 'rear-fixture.png',
            mimeType: 'image/jpeg',
            previewUrl: '/api/rear/rear-fixture-1/card',
            previewLabel: 'Rear licence card crop',
          },
        ],
      },
    ];
    const fields = [
      {
        name: 'Residential Address',
        value: '12 Fixture Street, Testville VIC 3000',
        confidence: 96,
        approved: true,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
      {
        name: 'Occupation / Industry',
        value: 'Fixture Engineer',
        confidence: 95,
        approved: true,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
      {
        name: 'Employer / Company Name',
        value: 'Fixture Labs Pty Ltd',
        confidence: 94,
        approved: true,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
      {
        name: 'Employment Status / Type',
        value: 'Full-time',
        confidence: 93,
        approved: false,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
      {
        name: 'Email Address',
        value: 'fixture@example.com',
        confidence: 92,
        approved: false,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
      {
        name: 'Email Address',
        value: 'not-an-email',
        confidence: 91,
        approved: false,
        documentId: 'doc-2',
        documentFilename: 'doc-2.png',
      },
      {
        name: 'Fixture Remaining Detail',
        value: 'fixture-remaining-value',
        confidence: 90,
        approved: false,
        documentId: 'doc-1',
        documentFilename: 'doc-1.png',
      },
    ];
    const html = renderer.render(
      makeIdentity({
        keyIdentifiers: keyIds,
        fieldBreakdown: fields,
        currentAddress: {
          value: '12 Fixture Street, Testville VIC 3000',
          sourceField: 'Residential Address',
          documentId: 'doc-1',
          documentFilename: 'doc-1.png',
        },
        employment: {
          jobTitle: 'Fixture Engineer',
          company: 'Fixture Labs Pty Ltd',
          employmentStatus: 'Full-time',
          documentId: 'doc-1',
          documentFilename: 'doc-1.png',
        },
        rearLicences: [makeRear({ evidence: { expiryMonth: 3, expiryYear: 2029, cardNumber } })],
      }),
    );
    const text = visibleText(html);
    assert.ok(html.includes('data-testid="tier-1-name"'));
    assert.ok(html.includes('data-testid="employment-subheading"'));
    assert.ok(html.includes('Fixture Engineer'));
    assert.ok(html.includes('Fixture Labs Pty Ltd'));
    assert.equal(countOccurrences(html, 'data-testid="current-address"'), 1);
    assert.ok(html.includes('12 Fixture Street, Testville VIC 3000'));
    assert.ok(html.includes('data-testid="tier-2"'));
    assert.ok(html.includes('data-testid="tier-3"'));
    assert.ok(html.includes('Tier 3 // Remaining Details // 1 fields'));
    assert.ok(html.includes('fixture-remaining-value'));
    // Malformed email is not promoted to Tier 2; promoted fields do not repeat in Tier 3.
    assert.ok(!text.includes('not-an-email'));
    const tier3Html = html.slice(html.indexOf('data-testid="tier-3"'));
    assert.ok(!tier3Html.includes('Residential Address'));
    assert.ok(!tier3Html.includes('Occupation / Industry'));
    assert.ok(!tier3Html.includes('Employer / Company Name'));
    // The card identifier shows the rear card crop preview and hides Compare for a direct preview.
    assert.ok(html.includes(`>${cardNumber}<`));
    assert.ok(html.includes('src="/api/rear/rear-fixture-1/card"'));
    assert.equal(countOccurrences(html, 'data-testid="key-identifier"'), 2);
    assert.equal(countOccurrences(html, 'data-testid="compare-identifier"'), 1);
    // The rear grid also prints the detected card number.
    assert.ok(html.includes('data-testid="rear-card-number"'));
    assert.ok(html.includes(`Card No. <span class="text-matrix-200">${cardNumber}</span>`));
  });

  await t.test('implausible address values are rejected; partial address components do not compose', () => {
    const junkHtml = renderer.render(
      makeIdentity({
        currentAddress: null,
        fieldBreakdown: [
          {
            name: 'Residential Address',
            value: '3000',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Street Number',
            value: '2',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Suburb / Locality',
            value: 'TESTVILLE',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'State / Territory Code',
            value: 'VIC',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Australian Postcode',
            value: '3000',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
        ],
      }),
    );
    // Backend said null (no plausible address); the current-address value node
    // must not appear and the partial components must not leak into Tier 3.
    assert.ok(!junkHtml.includes('data-testid="current-address"'));
    assert.ok(!visibleText(junkHtml).includes('TESTVILLE'));
    // Legacy payload without currentAddress uses the same plausibility checks.
    const legacyHtml = renderer.render(
      makeIdentity({
        fieldBreakdown: [
          {
            name: 'Residential Address',
            value: '3000',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Street Name and Type',
            value: 'Fixture Street',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Street Number',
            value: '12',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
          {
            name: 'Suburb / Locality',
            value: 'Testville',
            confidence: 92,
            approved: false,
            documentId: 'doc-1',
            documentFilename: 'doc-1.png',
          },
        ],
      }),
    );
    assert.ok(legacyHtml.includes('data-testid="current-address"'));
    assert.ok(visibleText(legacyHtml).includes('12 Fixture Street, Testville'));
  });

  await t.test('name and DOB use legible mono, never the Orbitron glitch-heading face', () => {
    const html = renderer.render(makeIdentity({}));
    assert.ok(!html.includes('glitch-heading'), 'rendered page must not use glitch-heading');

    const nameMatch = html.match(/<div\b[^>]*class="([^"]*)"[^>]*>\s*Layout Gate Person\s*<\/div>/);
    assert.ok(nameMatch, 'name display element should render');
    assert.ok(nameMatch[1].split(/\s+/).includes('font-mono'), 'name should be font-mono');
    assert.ok(!nameMatch[1].includes('glitch-heading'));

    const dobMatch = html.match(/<div\b[^>]*class="([^"]*)"[^>]*>\s*02-01-1990\s*<\/div>/);
    assert.ok(dobMatch, 'DOB display element should render');
    assert.ok(dobMatch[1].split(/\s+/).includes('font-mono'), 'DOB should be font-mono');
    assert.ok(!dobMatch[1].includes('glitch-heading'));

    assert.ok(
      /<h1\b[^>]*class="[^"]*font-mono[^"]*"[^>]*>Name<\/h1>/.test(html),
      'Name label heading should be font-mono',
    );
    // No head-photo URL: both responsive hero thumbnails render the headshot icon placeholder.
    assert.equal(countOccurrences(html, 'data-headshot-fallback="true"'), 2);
    assert.equal(countOccurrences(html, 'data-testid="face-thumb-fallback"'), 2);
  });

  await t.test('profile hero shows the real headshot thumbnail when available', () => {
    const html = renderer.render(makeIdentity({ thumbnailUrl: '/headshots/test/profile.jpg' }));
    assert.ok(html.includes('src="/headshots/test/profile.jpg"'));
    assert.equal(countOccurrences(html, 'alt="Layout Gate Person head photo"'), 2);
    assert.equal(countOccurrences(html, 'data-headshot-fallback="true"'), 0);
  });
});
