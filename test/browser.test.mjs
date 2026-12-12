import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { startWorkroom } from '../src/service/http.mjs';
import { withBrowser } from '../src/recorder/chromium.mjs';

async function request(origin, path, body) {
  const response = await fetch(origin + '/api' + path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok, response.status + ': ' + JSON.stringify(json));
  return json;
}

async function checkDashboard(origin) {
  await withBrowser(async browser => {
    const connection = browser.connection;
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => connection.send(method, params, sessionId);
    await send('Page.enable');
    const ready = connection.event('Page.loadEventFired', sessionId);
    try {
      await Promise.all([send('Page.navigate', { url: origin + '/' }), ready.promise]);
      const seen = await send('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: 'new Promise(resolve => {let n=0; const seek=()=>{const button=document.querySelector("#record button");'
          + 'const status=document.querySelector("#status"); if((button && !button.disabled && status.dataset.state)||n++>75)'
          + 'resolve({title:document.title, status:status.textContent, count:document.querySelectorAll("#scenario option").length});'
          + 'else setTimeout(seek,25);};seek();})',
      });
      assert.deepEqual(seen.result.value, { title: 'CssUsageAtlas', status: 'Workroom ready.', count: 7 });
    } finally {
      ready.cancel();
    }
  });
}

async function checkStageDeepLink(origin) {
  await withBrowser(async browser => {
    const connection = browser.connection;
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => connection.send(method, params, sessionId);
    await send('Page.enable');
    const ready = connection.event('Page.loadEventFired', sessionId);
    try {
      const address = origin + '/stage/folio/entry-desk?mark=late-note&step=show-notes';
      await Promise.all([send('Page.navigate', { url: address }), ready.promise]);
      const { result } = await send('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {'
          + 'const note=document.querySelector("[data-mark=late-note]");'
          + 'const panel=document.getElementById("entry-details");'
          + 'const control=document.querySelector("[data-control=toggle-details]");'
          + 'resolve({panelHidden:panel.hidden, expanded:control.getAttribute("aria-expanded"),'
          + 'flashing:note.classList.contains("atlas-flash"), target:new URL(location).searchParams.get("mark")});'
          + '})))',
      });
      assert.deepEqual(result.value, {
        panelHidden: false,
        expanded: 'true',
        flashing: true,
        target: 'late-note',
      });
    } finally {
      ready.cancel();
    }
  });
}

test('a real Chromium dashboard records usage and serves a proofed split over HTTP', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'css-atlas-browser-'));
  const workroom = await startWorkroom({ directory });
  const api = (path, body) => request(workroom.origin, path, body);
  try {
    await checkDashboard(workroom.origin);
    await checkStageDeepLink(workroom.origin);
    const entry = await api('/runs', { version: 'folio', scenario: 'entry-desk' });
    const gallery = await api('/runs', { version: 'folio', scenario: 'gallery-guide' });
    const toggled = await api('/runs', { version: 'folio', scenario: 'entry-toggle-twice' });
    assert.match(entry.run.browser, /Chrome|Chromium|HeadlessChrome/);
    const capture = await api('/runs/' + entry.run.id);
    const rule = capture.atlas.observations.find(row => row.selector === '.entry-details:not([hidden]) .late-note');
    assert.equal(rule.used, true);
    assert.equal(rule.matches, 0, 'the panel ends closed, so the terminal selector match is zero');
    assert.equal(rule.peakMatches, 1, 'the open phase preserves the DOM match the terminal sample missed');
    assert.deepEqual(rule.matchedPhases, ['show-notes', 'read-notes']);
    assert.deepEqual(rule.phaseMatches.find(phase => phase.step === 'show-notes').nodes, ['late-note']);
    assert.equal(capture.atlas.phases.length, capture.recording.timeline.length);
    assert.equal(capture.atlas.phases.at(-1).step, 'clear-pointer');
    assert.ok(!capture.atlas.evidence.differences.some(row => row.rule === rule.id),
      'a rule matched while the panel was open is reconciled as used-and-matched, not used-only');
    const repeated = await api('/runs/' + toggled.run.id);
    const repeatedRule = repeated.atlas.observations.find(row => row.selector === '.entry-details:not([hidden]) .late-note');
    assert.equal(repeatedRule.matches, 0);
    assert.equal(repeatedRule.peakMatches, 1);
    const activePhases = repeatedRule.matchedPhases;
    assert.deepEqual(activePhases,
      ['show-notes', 'read-first-notes', 'show-notes-again', 'read-second-notes'],
      'both appearances keep their own phase evidence, including the gap while closed');
    const closedGap = repeatedRule.phaseMatches.find(phase => phase.step === 'between-notes');
    assert.equal(closedGap.count, 0, 'the closed gap between the two appearances records no match');
    const secondOpen = repeatedRule.phaseMatches.find(phase => phase.step === 'show-notes-again');
    assert.equal(secondOpen.count, 1);
    assert.deepEqual(secondOpen.nodes, ['late-note']);
    assert.ok(capture.recording.requests.some(row => row.path.endsWith('/annotation.css') && row.status === 200));
    const matrix = await api('/matrix', { version: 'folio', runs: [entry.run.id, gallery.run.id] });
    assert.deepEqual(matrix.scenarios, ['entry-desk', 'gallery-guide']);
    const plan = await api('/plans', { version: 'folio', runs: [entry.run.id, gallery.run.id], budget: 4_000 });
    const proof = await api('/plans/' + plan.id + '/proofs', {});
    assert.equal(proof.tested, 2);
    assert.equal(proof.pass, true);
    assert.ok(proof.rows.every(row => Array.isArray(row.phaseChanges)));
    assert.ok(proof.rows.every(row => row.original.phases.length === row.original.timeline.length));
    assert.ok(proof.rows.every(row => row.combined.requests.some(item => item.path.startsWith('/bundle/'))));
    assert.ok(proof.rows.every(row => row.combined.styleTransferBytes > 0));
    const release = await api('/plans/' + plan.id + '/release');
    assert.equal(release.eligible, true);
    const zip = await fetch(workroom.origin + '/deliveries/' + plan.id + '.zip');
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    assert.equal(Buffer.from(await zip.arrayBuffer()).readUInt32LE(0), 0x04034b50);
    const dossier = await fetch(workroom.origin + '/recordings/' + entry.run.id + '.html');
    const dossierText = await dossier.text();
    assert.match(dossierText, /Stylesheet requests/);
    assert.match(dossierText, /Rule evidence across phases/);
    assert.match(dossierText, /Matched phases/);
    const deepLink = await fetch(workroom.origin + '/stage/folio/entry-desk?mark=late-note');
    assert.equal(deepLink.status, 200);
    console.log(JSON.stringify({
      browser: capture.recording.engine,
      scenes: matrix.scenarios,
      actualStylesheetRequests: proof.rows.map(row => ({ scene: row.scenario, requests: row.combined.requests.length })),
      realStylesheetTransfers: proof.rows.map(row => row.combined.styleTransferBytes),
    }));
  } finally {
    await workroom.close();
    await rm(directory, { recursive: true, force: true });
  }
});
