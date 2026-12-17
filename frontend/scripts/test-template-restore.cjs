// Run from frontend with node scripts/test-template-restore.cjs. No API or live assets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const { chromium } = require('@playwright/test');

async function run() {
  const utils = {};
  const imageModule = fs.readFileSync('src/utils/imageUrl.ts', 'utf8');
  const compiled = ts.transpile(imageModule, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  const requests = [];
  const unavailable = async url => { requests.push(url); return { ok: false }; };
  new Function('exports', 'fetch', 'process', compiled)(utils, unavailable, { env: {} });
  assert.equal(utils.normalizeEmbeddedImage('data:application/octet-stream;base64,/9j/AA=='), 'data:image/jpeg;base64,/9j/AA==');
  assert.equal(utils.normalizeEmbeddedImage('data:binary/octet-stream;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(utils.normalizeEmbeddedImage('data:application/octet-stream;base64,AA=='), 'data:application/octet-stream;base64,AA==');
  const legacy = 'https://api.magnific.com/v1/ai/beta/images/download/0100f0c1-7f19-4ce7-a1cc-ead4b53e418a/high.png';
  await assert.rejects(utils.urlToSafeDataUrl(legacy, 100, true));
  assert.match(requests[0], /designer\/proxy-image\?url=/);
  assert.equal(requests[1], legacy);
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ path: 'node_modules/fabric/dist/index.min.js' });
    const source = fs.readFileSync('src/components/designer/canvas/templateRestore.ts', 'utf8');
    const js = ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
    await page.addScriptTag({ content: 'var exports = {}, require = () => fabric;\n' + js });
    const result = await page.evaluate(async () => {
      const { stagePage, normalizePage, commitPage, relinkPage } = window.exports;
      const original = { objects: [
        { type: 'Image', src: 'missing', angle: 15 },
        { type: 'Group', objects: [{ type: 'Image', src: 'missing', originalSrc: 'missing' }] },
        { type: 'Image', src: 'missing', opacity: 0.25 },
        { type: 'Textbox', text: 'missing' },
      ] };
      const repaired = relinkPage(original, new Map([['missing', 'replacement']]));
      if (original.objects[0].src !== 'missing' || repaired.objects[0].angle !== 15 ||
          repaired.objects[0].src !== 'replacement' || repaired.objects[2].src !== 'replacement' ||
          repaired.objects[1].objects[0].originalSrc !== 'replacement' ||
          repaired.objects[2].opacity !== 0.25 || repaired.objects[3].text !== 'missing') {
        throw new Error('Relinking changed the original or missed a layer');
      }
      const live = new fabric.StaticCanvas(undefined, { width: 400, height: 280 });
      const tile = document.createElement('canvas');
      tile.width = tile.height = 10;
      const ctx = tile.getContext('2d');
      ctx.fillStyle = 'red';
      ctx.fillRect(0, 0, 10, 10);
      const image = await fabric.FabricImage.fromURL(tile.toDataURL());
      image.set({ opacity: 0.65, flipX: true, scaleX: 2, angle: 15 });
      const group = new fabric.Group([image, new fabric.Rect({ width: 33, height: 11, fill: 'blue' })],
        { left: 120, top: 80 });
      live.add(group, new fabric.Textbox('Hello', { left: 150, top: 70, width: 170 }));
      live.backgroundColor = '#aa2233';
      live.backgroundImage = await image.clone();
      const expected = live.toDataURL();
      const json = live.toObject();
      const stage = await stagePage(json);
      commitPage(live, stage);
      await stage.dispose();
      const equal = live.toDataURL() === expected;
      const rejected = [];
      for (const path of ['nested', 'background', 'unknown', 'clip']) {
        const bad = structuredClone(json);
        const broken = { type: 'Image', src: 'data:image/png;base64,AAAA' };
        if (path === 'nested') bad.objects[0].objects[0] = broken;
        if (path === 'background') bad.backgroundImage = broken;
        if (path === 'unknown') bad.objects.push({ type: 'Unknown' });
        if (path === 'clip') bad.objects[1].clipPath = broken;
        try {
          const next = await stagePage(bad);
          commitPage(live, next);
        } catch {
          rejected.push(path);
        }
      }
      return { equal, rejected, unchanged: live.toDataURL() === expected,
        legacy: normalizePage({ backgroundColor: 'orange', objects: [] }).background };
    });
    assert.deepEqual(result, { equal: true, rejected: ['nested', 'background', 'unknown', 'clip'],
      unchanged: true, legacy: 'orange' });
    console.log('Fabric template restore checks passed');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
