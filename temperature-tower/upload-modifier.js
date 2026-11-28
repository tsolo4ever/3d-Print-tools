// Conservative upload planner for a single tower sliced in Cura for Marlin.
(function (root) {
    'use strict';

    const number = '[-+]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)';
    const wordPattern = new RegExp('([A-Z])\\s*(' + number + ')', 'g');
    const heatWordPattern = new RegExp('[RST]\\s*' + number, 'g');
    const modelFeature = /^(?:WALL-OUTER|WALL-INNER|SKIN|FILL|GAP-FILL)$/;
    const temperatureCommand = /^(?:M104|M109)$/;
    const epsilon = 0.005;

    function plan(source, { startTemp, endTemp, tempStep, sectionHeight }) {
        function fail(message) { throw new Error(message); }
        if (![startTemp, endTemp, tempStep].every(Number.isSafeInteger) ||
            endTemp <= 0 || startTemp > 350 || startTemp <= endTemp || tempStep <= 0 ||
            (startTemp - endTemp) % tempStep !== 0 ||
            !Number.isFinite(sectionHeight) || sectionHeight <= 0) {
            fail('Enter whole temperatures from 1–350 °C, an even temperature step, and a positive section height.');
        }

        const lines = source.split('\n'); // Retain original CRLF, whitespace and trailing newline.
        let flavor, layerCount, layer, feature = '', lastLayer = -1;
        let millimeters = true, relative = false, relativeE = false, z = null, e = 0;
        let hotendTarget = null, finalLayerEnd = -1;
        const moves = [];
        const tempEvents = [];

        function closeLayer() {
            if (layer) {
                layer = null;
                feature = '';
            }
        }

        for (let i = 0; i < lines.length; i++) {
            const original = lines[i].trim();
            const flavorMatch = original.match(/^;FLAVOR:\s*(.+)$/i);
            if (flavorMatch) flavor = flavorMatch[1];
            const countMatch = original.match(/^;LAYER_COUNT:\s*(\d+)$/i);
            if (countMatch) {
                if (layerCount !== undefined || lastLayer >= 0) fail('Slice one tower in Cura using All at Once.');
                layerCount = Number(countMatch[1]);
            }
            const layerMatch = original.match(/^;LAYER:\s*(-?\d+)$/i);
            if (layerMatch) {
                if (layer) fail('A Cura layer is missing its TIME_ELAPSED boundary.');
                const index = Number(layerMatch[1]);
                if (index >= 0 && index !== lastLayer + 1) fail('Printed layers must be numbered in order.');
                if (index < 0 && lastLayer >= 0) fail('Unexpected raft layer after model layers.');
                layer = { index, section: null };
                if (index >= 0) lastLayer = index;
                continue;
            }
            if (/^;TIME_ELAPSED:\s*\d+(?:\.\d+)?$/i.test(original)) {
                if (layer && layer.index >= 0) finalLayerEnd = i;
                closeLayer();
                continue;
            }
            const type = original.match(/^;TYPE:\s*(\S+)$/i);
            if (type && layer) feature = type[1].toUpperCase();

            const code = original.split(';', 1)[0].trim().toUpperCase();
            if (!code) continue;
            const command = code.match(/^([GMT]\d+)(?=\s|[A-Z]|$)/)?.[1];
            if (!command || /[()*]/.test(code)) fail('Unsupported G-code syntax. Export plain Cura Marlin G-code.');
            const tail = code.slice(command.length);
            const words = [...tail.matchAll(wordPattern)];
            const args = Object.fromEntries(words.map((word) => [word[1], Number(word[2])]));
            const inModelLayer = layer && layer.index >= 0;

            if ((command.startsWith('T') && command !== 'T0') || (temperatureCommand.test(command) && args.T !== undefined && args.T !== 0) ||
                /^M(?:135|163|164|165|605)$/.test(command)) {
                fail('Upload & Modify supports a single Marlin hotend (T0) only.');
            }
            if (command === 'G20' || command === 'G21') millimeters = command === 'G21';
            if (command === 'G90' || command === 'G91') {
                relative = command === 'G91';
                relativeE = relative; // Marlin G90/G91 clear the M82/M83 override.
            }
            if (command === 'M82' || command === 'M83') relativeE = command === 'M83';
            if (command === 'G28') {
                z = null;
                if (inModelLayer) fail('Unexpected homing within a printed layer.');
            }
            if (command === 'G92') {
                if (args.Z !== undefined || !tail.trim()) fail('Z coordinate resets are not supported.');
                if (args.E !== undefined) e = args.E;
            }
            if (inModelLayer && /^G(?:2|3|5|10|11|53|54|55|56|57|58|59)$/.test(command)) {
                fail('Unsupported movement or coordinate system in a printed layer.');
            }

            if (temperatureCommand.test(command)) {
                const target = args.S ?? (command === 'M109' ? args.R : undefined);
                const remaining = tail.replace(heatWordPattern, '').trim();
                if (remaining || words.length !== Object.keys(args).length ||
                    (args.S !== undefined && args.R !== undefined) ||
                    (command === 'M104' && args.R !== undefined) ||
                    !Number.isFinite(target) || target < 0) {
                    fail('Cannot verify a hotend temperature command.');
                }
                hotendTarget = target;
                tempEvents.push({ i, target });
            }

            if (!/^G0?[01]$/.test(command)) continue;
            if (args.Z !== undefined) {
                if (inModelLayer && (!millimeters || relative)) fail('Printed layers must use absolute Z heights in millimeters.');
                z = relative ? (z === null ? null : z + args.Z) : args.Z;
            }
            let extrusion = 0;
            if (args.E !== undefined) {
                extrusion = relativeE ? args.E : args.E - e;
                e = relativeE ? e + args.E : args.E;
            }
            if (!inModelLayer || !modelFeature.test(feature) ||
                extrusion <= 0 || (args.X === undefined && args.Y === undefined)) continue;

            if (!millimeters || relative || !Number.isFinite(z) || z < 0) {
                fail('Cannot verify the height of a printed layer.');
            }
            const section = Math.floor((z + Math.min(epsilon, sectionHeight / 100)) / sectionHeight);
            if (layer.section !== null && layer.section !== section) {
                fail('A printed layer crosses two temperature sections. Check the section height.');
            }
            layer.section = section;
            if (moves.at(-1)?.section !== section) moves.push({ i, section, z, hotendTarget });
        }

        if (!/^Marlin(?:\s*\(Volumetric\))?$/i.test(flavor ?? '') || lastLayer < 0 ||
            lastLayer + 1 !== layerCount || layer) {
            fail('Export complete, single-object Cura Marlin G-code with its layer comments intact.');
        }
        let shutdown = false;
        for (const { i, target } of tempEvents) {
            if (i <= finalLayerEnd) continue;
            if (target === 0) shutdown = true;
            else if (shutdown) fail('The original ending reheats after hotend shutdown.');
        }
        if (!shutdown) fail('Cannot verify that the final hotend target is off. No file was generated.');
        const total = 1 + (startTemp - endTemp) / tempStep;
        if (moves.length !== total || moves.some((move, section) => move.section !== section)) {
            fail('The printed layers do not match the full temperature schedule. Check section height and temperature range.');
        }
        if (!(moves[0].hotendTarget > 0)) fail('Cannot verify a slicer hotend preheat before the first printed section.');

        // A slicer temperature override inside the tower would make the labels misleading.
        let activeSection = 0;
        for (const { i, target } of tempEvents) {
            if (i <= moves[0].i || i >= finalLayerEnd) continue;
            while (moves[activeSection + 1]?.i < i) activeSection++;
            if (target !== startTemp - activeSection * tempStep) {
                fail('The slicer already changes hotend temperature within the print. Remove those changes and re-slice.');
            }
        }

        const output = [];
        const details = [];
        let section = 0;
        for (let i = 0; i < lines.length; i++) {
            if (moves[section]?.i === i) {
                const { z } = moves[section];
                const temperature = startTemp - section * tempStep;
                const cr = lines[i].endsWith('\r') ? '\r' : '';
                output.push('; Temperature Tower: section ' + (section + 1) + '/' + total + cr);
                output.push('M104 S' + temperature + cr);
                details.push({ section: section + 1, totalSections: total, temperature,
                    targetZ: section * sectionHeight, actualZ: z, lineNumber: output.length });
                section++;
            }
            output.push(lines[i]);
        }
        return { content: output.join('\n'), details };
    }

    root.temperatureTowerUpload = { plan };
})(globalThis);
