import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeRoutine } from '../src/analyze.js';

test('sends only the diary and selected images and separates possible ingredients from label text', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'evoque-model-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const photoPath = path.join(dir, 'private.jpg');
  await writeFile(photoPath, image);
  const entry = {
    period: 'PM', products: [
      { name: 'Lotion', ingredients: 'Water, cetearyl alcohol' }, { name: 'Brand X serum' },
    ],
    notes: 'Evening diary', photos: [{ mimeType: 'image/jpeg', path: photoPath }],
  };
  const report = {
    summary: 'Limited by the lighting', observations: [],
    products: [
      { name: 'Lotion', ingredients: [
        { name: 'Water', basis: 'provided_label' }, { name: 'Alcohol', basis: 'provided_label' },
      ], note: '' },
      { name: 'Brand X serum', ingredients: [{ name: 'Glycerin', basis: 'provided_label' }], note: '' },
    ],
    recommendation: { action: 'insufficient_evidence', target: 'Routine', rationale: 'Low light' },
    limitations: ['Lighting'],
  };
  let sent;
  const result = await analyzeRoutine(entry, {
    apiKey: 'fixture-only', model: 'test-model',
    fetch: async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      sent = JSON.parse(options.body);
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(report) }] }],
      });
    },
  });
  assert.match(result.recommendation.rationale, /clear, well-lit photo/);
  assert.equal(sent.model, 'test-model');
  assert.equal(sent.store, false);
  assert.equal(sent.text.format.strict, true);
  const [text, photo] = sent.input[0].content;
  assert.deepEqual(JSON.parse(text.text), { period: 'PM', products: entry.products, notes: entry.notes });
  assert.equal(photo.image_url, 'data:image/jpeg;base64,' + image.toString('base64'));
  assert.ok(!JSON.stringify(sent).includes(photoPath));
  assert.deepEqual(result.products[0].ingredients, [{ name: 'Water', basis: 'provided_label' }]);
  assert.deepEqual(result.products[1].ingredients, [{ name: 'Glycerin', basis: 'possible' }]);
});

test('an assessable entry returns the spot description, decision and comparable-photo tip', async () => {
  const report = {
    summary: 'A few small raised spots are visible on the left cheek.',
    observations: [], products: [], limitations: [],
    recommendation: { action: 'keep', target: 'PM routine', rationale: 'Stay consistent for now.' },
  };
  const entry = { period: 'PM', products: [], photos: [] };
  const options = {
    apiKey: 'fixture-only',
    fetch: async () => Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(report) }] }],
    }),
  };
  const result = await analyzeRoutine(entry, options);
  assert.equal(result.summary, report.summary);
  assert.equal(result.recommendation.action, 'keep');
  assert.match(result.recommendation.rationale, /Stay consistent.*same angle in similar lighting/);

  report.summary = ' ';
  await assert.rejects(analyzeRoutine(entry, options), { code: 'ROUTINE_ANALYSIS_ERROR' });
});

test('model refusals, invalid outputs, and provider errors have explicit retry semantics', async () => {
  const entry = { period: 'AM', products: [], photos: [] };
  const responses = [
    [Response.json({ status: 'completed', output: [{ type: 'message',
      content: [{ type: 'refusal', refusal: 'reason' }] }] }), false],
    [Response.json({ status: 'completed', output: [] }), true],
    [Response.json({ error: {} }, { status: 503 }), true],
    [Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }), false],
    [Response.json({ error: {} }, { status: 401 }), false],
  ];
  for (const [response, retryable] of responses) {
    await assert.rejects(analyzeRoutine(entry, { apiKey: 'fixture-only', fetch: async () => response }),
      { code: 'ROUTINE_ANALYSIS_ERROR', retryable });
  }
});
