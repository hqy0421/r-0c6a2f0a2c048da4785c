import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCatalog } from '../src/catalog/workspace.mjs';
import { scenarioSpec } from '../src/catalog/validate.mjs';
import { parseStylesheet } from '../src/css/parse.mjs';
import { emitSheet, fileSizes, rewriteLocalReferences } from '../src/css/render.mjs';
import { declarationNames, segments } from '../src/css/scan.mjs';
import { alignRecording, selectorInventory } from '../src/atlas/observations.mjs';
import { makeMatrix, narrowMatrix } from '../src/atlas/matrix.mjs';
import { compareRevisions } from '../src/atlas/revision.mjs';
import { assemblePlan } from '../src/packaging/plan.mjs';
import { comparePhaseWitnesses, compareWitnesses, releaseDecision } from '../src/packaging/proof.mjs';
import { downloadPlan } from '../src/packaging/delivery.mjs';
import { makeSerialQueue, openArchive } from '../src/service/archive.mjs';

async function sample() {
  const catalog = await openCatalog();
  const version = catalog.version('folio');
  const sheet = version.sheet('exhibits.css');
  const rule = sheet.tree.rules.find(item => item.selector === '.overflow-card');
  const atlas = alignRecording({
    usage: [{ path: sheet.url, start: rule.start, end: rule.end, used: true, frame: 'test-frame' }],
    sheets: [{ path: sheet.url }],
    matches: [{ selector: rule.selector, count: 1, nodes: ['entry-card'] }],
  }, version);
  const run = { version: version.id, sourceHash: version.hash, atlas, scenario: 'entry-desk', id: 'run-sample' };
  return { catalog, version, sheet, rule, run };
}

test('catalog links owned styles and validates scene recipes', async () => {
  const { catalog, version } = await sample();
  const stage = catalog.scenario('gallery-reduced');
  assert.equal(stage.motion, 'reduce');
  assert.equal(version.entries.length, 2);
  assert.equal(version.sheets.length, 4);
  assert.throws(() => scenarioSpec({ ...stage, steps: [stage.steps[0], stage.steps[0]] }), /Duplicate step/);
  assert.throws(() => version.sheet('outside.css'), /Unknown stylesheet/);
  assert.match(version.hash, /^[0-9a-f]{64}$/);
});

test('CSS scanner handles quoted delimiters and nested groups using original offsets', () => {
  const text = '/* map 🗺 */\n@media screen {\n  [data-name="},"] { content: ";}"; --accent: #455; }\n}';
  const tree = parseStylesheet(text, 'map.css');
  const [rule] = tree.rules;
  assert.equal(rule.start, text.indexOf('[data'));
  assert.equal(rule.line, 3);
  assert.deepEqual(rule.context, ['@media screen']);
  assert.deepEqual(rule.properties, ['content', '--accent']);
  assert.deepEqual(segments(':is(.a,.b), [x="a,b"]', ','), [':is(.a,.b)', '[x="a,b"]']);
  assert.deepEqual(declarationNames('/* contrast */ Color: navy;'), ['color']);
  assert.throws(() => parseStylesheet('.x { color: olive;', 'bad.css'), SyntaxError);
});

test('emission preserves containing conditions and resolves owned relative URLs', () => {
  const text = '@import "./labels.css";\n@media screen { .a { color: red; } .b { color: black; } }';
  const tree = parseStylesheet(text, 'main.css');
  const css = emitSheet({ tree, text }, new Set(['main.css:0', 'main.css:1.1']));
  assert.match(css, /@media screen/);
  assert.match(css, /\.b/);
  assert.doesNotMatch(css, /\.a/);
  assert.match(rewriteLocalReferences(css, '/styles/v/main.css'), /"\/styles\/v\/labels.css"/);
  assert.equal(fileSizes('é').bytes, 2);
});

test('alignment uses owned source range and separates terminal matches', async () => {
  const { version, rule, run } = await sample();
  assert.ok(selectorInventory(version).includes(rule.selector));
  const row = run.atlas.observations.find(value => value.id === rule.id);
  assert.deepEqual(row.frames, ['test-frame']);
  assert.equal(row.matches, 1);
  assert.equal(run.atlas.evidence.groups['used-and-matched'], 1);
  assert.equal(run.atlas.summary.usedRules, 1);
});

test('matrix filters scoped rule evidence and checks source identity', async () => {
  const { rule, version, run } = await sample();
  const matrix = makeMatrix(version, [run]);
  const scoped = narrowMatrix(matrix, { term: 'overflow', use: 'single' });
  assert.deepEqual(scoped.rows.map(row => row.id), [rule.id]);
  assert.equal(matrix.perScenario[0].uniqueBytes, rule.bytes);
  assert.throws(() => makeMatrix(version, [{ ...run, sourceHash: 'old' }]), /single source/);
});

test('a source revision review records text changes and preserves evidence references', async () => {
  const { catalog, version, run } = await sample();
  const after = catalog.version('revised');
  const review = compareRevisions(version, after, [run], []);
  assert.deepEqual(review.before.runs, [run.id]);
  assert.ok(review.counts.edited > 0);
  assert.ok(review.rows.some(row => row.status === 'removed' && row.before.label === '.overflow-card'));
});

test('split plan files carry their own digest, reserve is excluded from installation', async () => {
  const { rule, version, run } = await sample();
  const plan = assemblePlan({ version, runs: [run], pins: [rule.id], budget: 2000 });
  plan.id = 'plan-test';
  assert.ok(plan.files.some(file => file.target === 'reserve'));
  assert.equal(plan.allocations.find(row => row.id === rule.id).reason, 'retained-by-editor');
  assert.equal(plan.deliveries[0].files.some(name => name.includes('reserve')), false);
  assert.equal(plan.files[0].sha256.length, 64);
  const archive = downloadPlan(plan, version);
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.ok(archive.includes(Buffer.from('manifest.json')));
  assert.ok(archive.includes(Buffer.from('css/' + plan.files[0].name)));
});

test('proof compares stored style and layout witnesses and release consumes the result', () => {
  const witness = { mark: 'p', text: 'Panel', styles: { color: 'green' }, box: { width: 300 } };
  const modified = { ...witness, styles: { color: 'orange' } };
  assert.equal(compareWitnesses([witness], [modified])[0].field, 'color');
  const plan = { id: 'plan-test', deliveries: [{ scenario: 'gallery', withinBudget: true }] };
  assert.equal(releaseDecision(plan, null).eligible, false);
  assert.equal(releaseDecision(plan, { id: 'proof-test', rows: [{ scenario: 'gallery', pass: true }] }).eligible, true);
});

test('archive keeps independent records and serial queue survives rejected jobs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'css-atlas-unit-'));
  try {
    const archive = openArchive(directory);
    assert.deepEqual(await archive.gather('runs'), []);
    const entries = await Promise.all([archive.save('runs', { number: 1 }), archive.save('runs', { number: 2 })]);
    assert.notEqual(entries[0].id, entries[1].id);
    assert.equal((await openArchive(directory).get('runs', entries[0].id)).number, 1);
    const queue = makeSerialQueue();
    const order = [];
    const broken = queue.enter(() => { order.push(1); throw new Error('sample'); });
    const next = queue.enter(() => { order.push(2); return 'open'; });
    await assert.rejects(broken, /sample/);
    assert.equal(await next, 'open');
    assert.deepEqual(order, [1, 2]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function phaseRecording(version, selector, phaseCounts) {
  const sheet = version.sheet('exhibits.css');
  const rule = sheet.tree.rules.find(item => item.selector === selector);
  const phases = phaseCounts.map(([step, count]) => ({
    step,
    at: 10,
    matches: [{ selector, count, nodes: count ? ['late-note'] : [] }],
    witnesses: [{ mark: 'late-note', styles: { color: count ? 'rgb(130, 67, 34)' : 'rgb(41, 67, 77)' }, box: { width: 100 }, text: 'note' }],
  }));
  return {
    usage: [{ path: sheet.url, start: rule.start, end: rule.end, used: true, frame: 'test-frame' }],
    sheets: [{ path: sheet.url }],
    matches: phases[phases.length - 1].matches,
    witnesses: phases[phases.length - 1].witnesses,
    phases,
  };
}

test('phase alignment keeps first activation, exit and repeated toggles despite a zero terminal match', async () => {
  const { version } = await sample();
  const selector = '.entry-details:not([hidden]) .late-note';
  const recording = phaseRecording(version, selector, [
    ['open', 0], ['show-notes', 1], ['read-notes', 1], ['hide-notes', 0],
    ['show-again', 1], ['read-again', 1], ['close-notes', 0],
  ]);
  const atlas = alignRecording(recording, version);
  const row = atlas.observations.find(item => item.selector === selector);
  assert.equal(row.used, true);
  assert.equal(row.matches, 0, 'terminal match stays zero after the panel closes');
  assert.equal(row.peakMatches, 1, 'peak match retains the evidence from an open phase');
  assert.deepEqual(row.matchedPhases, ['show-notes', 'read-notes', 'show-again', 'read-again']);
  assert.deepEqual(row.phaseMatches.map(phase => phase.step),
    ['open', 'show-notes', 'read-notes', 'hide-notes', 'show-again', 'read-again', 'close-notes']);
  const firstEvidence = row.phaseMatches.find(phase => phase.count > 0);
  assert.deepEqual(firstEvidence.nodes, ['late-note']);
  assert.equal(atlas.summary.measuredMatches >= 1, true);
  assert.equal(atlas.evidence.groups['used-and-matched'] >= 1, true);
  const difference = atlas.evidence.differences.find(item => item.rule === row.id);
  assert.equal(difference, undefined, 'a rule matched during a phase is not reported as used-only');
  assert.equal(atlas.phases.length, 7);
  assert.equal(atlas.phases.find(phase => phase.step === 'show-notes').matchedSelectors, 1);
  assert.equal(atlas.phases.find(phase => phase.step === 'close-notes').matchedSelectors, 0);
});

test('a rule active in every phase stays active across the whole recording', async () => {
  const { version } = await sample();
  const selector = '.entry-details';
  const recording = phaseRecording(version, selector, [
    ['open', 1], ['show-notes', 1], ['close-notes', 1],
  ]);
  const atlas = alignRecording(recording, version);
  const row = atlas.observations.find(item => item.selector === selector);
  assert.equal(row.peakMatches, 1);
  assert.equal(row.matches, 1);
  assert.deepEqual(row.matchedPhases, ['open', 'show-notes', 'close-notes']);
});

test('phase witness comparison catches a style difference visible only while the panel is open', () => {
  const original = [
    { step: 'open', at: 0, witnesses: [{ mark: 'late-note', styles: { color: 'grey' }, box: { width: 100 }, text: 'note' }] },
    { step: 'show-notes', at: 20, witnesses: [{ mark: 'late-note', styles: { color: 'brown' }, box: { width: 100 }, text: 'note' }] },
    { step: 'close-notes', at: 40, witnesses: [{ mark: 'late-note', styles: { color: 'grey' }, box: { width: 100 }, text: 'note' }] },
  ];
  const combined = original.map(phase => phase.step === 'show-notes'
    ? { ...phase, witnesses: [{ mark: 'late-note', styles: { color: 'crimson' }, box: { width: 100 }, text: 'note' }] }
    : phase);
  const terminal = compareWitnesses(
    original[original.length - 1].witnesses,
    combined[combined.length - 1].witnesses,
  );
  assert.deepEqual(terminal, [], 'terminal frames are pixel-identical after the panel closes');
  const phaseChanges = comparePhaseWitnesses(original, combined);
  assert.deepEqual(phaseChanges.map(row => row.step), ['show-notes']);
  assert.equal(phaseChanges[0].changes[0].field, 'color');
  assert.equal(phaseChanges[0].changes[0].combined, 'crimson');
});

test('recordings without phase data fall back to terminal matches', async () => {
  const { version, rule, run } = await sample();
  const row = run.atlas.observations.find(value => value.id === rule.id);
  assert.equal(row.peakMatches, 1);
  assert.deepEqual(row.matchedPhases, []);
  assert.deepEqual(run.atlas.phases, []);
  assert.equal(run.atlas.evidence.groups['used-and-matched'], 1);
});
