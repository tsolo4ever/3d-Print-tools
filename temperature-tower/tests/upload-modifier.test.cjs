// Run from the repository root: node --test temperature-tower/tests/upload-modifier.test.cjs
// Regression tests by Dot (OpenAI). All tests operate on text; do not print the fixtures.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = readFileSync(join(__dirname, '../upload-modifier.js'), 'utf8');
const page = readFileSync(join(__dirname, '../index.html'), 'utf8');
const { temperatureTowerUpload: { plan } } = vm.runInNewContext(script + '\nglobalThis');
const settings = { startTemp: 220, endTemp: 210, tempStep: 5, sectionHeight: 10 };
const header = ';FLAVOR:Marlin\n;Generated with Cura_SteamEngine\nG90\nM82\nM109 S220\nG28\nG92 E0\n;LAYER_COUNT:4\n';
const footer = 'M104 S0 ; shutdown\nG91\nG1 Z10\nG90\nM84\n;End of Gcode\n';
function layer(i, z, e, extra = '') {
    return `;LAYER:${i}\n;TYPE:WALL-OUTER\nG0 F6000 Z${z}\n${extra}G1 X${i + 2} Y5 E${e}\n;TIME_ELAPSED:${i + 1}.0\n`;
}
function fixture({ finish = 20, start = header, end = footer, hop = '' } = {}) {
    return start + layer(0, 0.2, 1) + layer(1, 9.8, 2, hop) + layer(2, 10, 3) + layer(3, finish, 4) + end;
}
function stripInsertions(text) {
    return text.replace(/^; Temperature Tower: section \d+\/\d+\r?\nM104 S\d+\r?\n/gm, '');
}
test('schedule starts on first model section, each transition happens exactly once, all original bytes remain', () => {
    const file = '\uFEFF' + fixture().replaceAll('\n', '\r\n').slice(0, -2);
    const result = plan(file, settings);
    assert.equal(stripInsertions(result.content), file);
    assert.deepEqual(JSON.parse(JSON.stringify(result.details.map(x => x.actualZ))), [0.2, 10, 20]);
    const lines = result.content.split('\n');
    for (const row of result.details) assert.equal(lines[row.lineNumber - 1].trim(), 'M104 S' + row.temperature);
    assert.ok(result.content.endsWith(footer.trimEnd().replaceAll('\n', '\r\n')));
});
test('travel Z hop crosses a boundary but does not consume a section', () => {
    const file = fixture({ hop: 'G1 E0.8 ; retract\nG0 Z10.2\nG0 X10 Y10\nG0 Z9.8\nG1 E1 ; unretract\n' });
    const output = plan(file, settings).content;
    assert.match(output, /G0 Z10\.2\nG0 X10 Y10/);
    assert.match(output, /G0 F6000 Z10\n; Temperature Tower: section 2\/3\nM104 S215/);
});
test('relative and absolute extrusion, G92 E reset, and relative Z only in ending code', () => {
    const file = fixture({ start: header.replace('M82', 'M83') }).replace('G1 X4 Y5 E3', 'M82\nG92 E0\nG1 X4 Y5 E3');
    assert.equal(plan(file, settings).details.length, 3);
});
test('an end park lift cannot make up for a missing printed section', () => {
    const file = fixture({ finish: 19.8, end: 'M104 S0\nM84\nG0 Z20\n' });
    assert.throws(() => plan(file, settings), /full temperature schedule/);
});
test('travel and skirt cannot satisfy a section and skipped sections fail', () => {
    assert.throws(() => plan(fixture().replace(';TYPE:WALL-OUTER\nG0 F6000 Z20', ';TYPE:SKIRT\nG0 F6000 Z20'), settings), /full temperature schedule/);
    assert.throws(() => plan(fixture().replace('F6000 Z10\n', 'F6000 Z19.8\n').replace('F6000 Z19.8\nG1 X4', 'F6000 Z21\nG1 X4'), settings), /full temperature schedule/);
});
test('missing or malformed layer markers, other flavors, and relative printed Z fail closed', () => {
    const file = fixture();
    assert.throws(() => plan(file.replace(';TIME_ELAPSED:4.0', '; absent'), settings), /complete|absolute Z/);
    assert.throws(() => plan(file.replace(';TIME_ELAPSED:2.0', '; absent'), settings), /TIME_ELAPSED/);
    assert.throws(() => plan(file.replace('LAYER_COUNT:4', 'LAYER_COUNT:5'), settings), /complete/);
    assert.throws(() => plan(file.replace('Marlin', 'RepRap'), settings), /complete/);
    assert.throws(() => plan(file.replace('Z9.8', 'Z9.8\nG91\nG1 Z0.1'), settings), /absolute Z/);
});
test('missing shutdown, reheat, fake/comment-only shutdown, and unsupported hotends are rejected', () => {
    for (const ending of ['M84\n', 'M104 S0\nM104 S210\n', '; M104 S0\n', 'M104 R0\n', 'M104 S0 S210\n', 'M104 S0 T1\n']) {
        assert.throws(() => plan(fixture({ end: ending }), settings));
    }
    assert.throws(() => plan(fixture({ start: header.replace('G28', 'G28\nT1') }), settings), /single Marlin hotend/);
});
test('missing preheat, conflicting slicer temperatures, and invalid settings fail', () => {
    assert.throws(() => plan(fixture({ start: header.replace('M109 S220\n', '') }), settings), /preheat/);
    assert.throws(() => plan(fixture().replace('G1 X4', 'M104 S225\nG1 X4'), settings), /already changes/);
    for (const invalid of [{ tempStep: 0 }, { tempStep: -1 }, { tempStep: 3 }, { endTemp: 0 }, { sectionHeight: NaN }]) {
        assert.throws(() => plan(fixture(), { ...settings, ...invalid }), /temperature step/);
    }
});

test('the page file picker, drop and download handlers use the guarded modifier, and stale output is cleared', async () => {
    const nodes = new Map();
    function element(id) {
        if (!nodes.has(id)) nodes.set(id, {
            style: {}, textContent: '', innerHTML: '', events: {},
            addEventListener(name, callback) { (this.events[name] ??= []).push(callback); },
            fire(name, event = {}) { for (const cb of this.events[name] ?? []) cb(event); },
        });
        return nodes.get(id);
    }
    const readers = [];
    class FileReader {
        readAsArrayBuffer(file) { readers.push(() => { this.result = file.bytes; this.onload(); }); }
    }
    const loaded = { bytes: null, filename: null };
    const context = vm.createContext({
        document: {
            body: { addEventListener() {}, appendChild() {}, removeChild() {} },
            getElementById: element,
            createElement() { return { click() { loaded.filename = this.download; } }; },
            addEventListener() {}
        },
        Blob, TextDecoder, FileReader,
        URL: { createObjectURL(blob) { loaded.bytes = blob; return 'blob:test'; }, revokeObjectURL() {} },
        alert() {}, console,
    });
    assert.match(page, /<script src="upload-modifier\.js"><\/script>/);
    vm.runInContext(script, context);
    vm.runInContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], context);
    for (const [key, value] of Object.entries(settings)) {
        element('upload' + key[0].toUpperCase() + key.slice(1)).value = String(value);
    }
    function file(name, contents) { return { name, size: Buffer.byteLength(contents), bytes: Buffer.from(contents) }; }
    const picker = element('gcodeUpload');
    picker.files = [file('<test>.gco', fixture())];
    picker.fire('change');
    readers.shift()();
    assert.match(element('uploadStatus').textContent, /SUCCESS: Inserted all 3/);
    assert.equal(element('modifiedFilename').textContent, '<test>.gco');
    vm.runInContext('downloadModified()', context);
    assert.equal(loaded.filename, '<test>_temp_tower.gco');
    assert.equal(stripInsertions(await loaded.bytes.text()), fixture());

    // Complete earlier read after a newer upload starts: it must not publish stale output.
    picker.fire('change');
    element('gcodeDropZone').fire('drop', { dataTransfer: { files: [file('short.gcode', fixture({ finish: 19.8 }))] } });
    readers.shift()();
    assert.equal(element('modifiedResults').style.display, 'none');
    readers.shift()();
    assert.match(element('uploadStatus').textContent, /ERROR:.*full temperature schedule/);
    loaded.bytes = null;
    vm.runInContext('downloadModified()', context);
    assert.equal(loaded.bytes, null);
});

test('optional real Cura 3.0.4 export: three changes, original bytes and shutoff preserved', {
    skip: !process.env.CURA_BENCHY_GCODE,
}, () => {
    // Fixture: three.js examples/models/gcode/benchy.gcode (blob b9ec598fcd1ea870bf92d515cb55fe79cb4fe16b).
    const input = readFileSync(process.env.CURA_BENCHY_GCODE, 'utf8');
    const result = plan(input, { startTemp: 230, endTemp: 220, tempStep: 5, sectionHeight: 16 });
    assert.equal(stripInsertions(result.content), input);
    assert.deepEqual(Array.from(result.details, row => row.actualZ), [0.3, 16.3, 32.3]);
    assert.deepEqual(Array.from(result.details, row => row.temperature), [230, 225, 220]);
    assert.equal(result.content.match(/^M104 S.*$/gm).at(-1), 'M104 S0');
});
