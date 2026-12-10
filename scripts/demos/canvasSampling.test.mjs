import assert from "node:assert/strict";
import { test } from "node:test";
import { countForegroundSamples, sampleStep } from "./canvasSampling.mjs";

const width = 120;
const height = 120;
const totalSamples = Math.ceil(width / sampleStep) * Math.ceil(height / sampleStep);

function frame(background, foreground, foregroundRows = 0) {
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
        const color = y < foregroundRows ? foreground : background;
        for (let x = 0; x < width; x++) {
            pixels.set([...color, 255], (y * width + x) * 4);
        }
    }
    return pixels;
}

const gray = (value) => [value, value, value];

test("uniform frames have no foreground", () => {
    for (const color of [gray(0), gray(255), [51, 51, 76]]) {
        assert.equal(countForegroundSamples(frame(color), width, height).coloredSamples, 0);
    }
});

test("a dark foreground on black counts", () => {
    // 40% of the rows are #141414 on black: an RGB distance of 60 from the real background.
    const { coloredSamples } = countForegroundSamples(frame(gray(0), gray(20), 48), width, height);
    assert.equal(coloredSamples, totalSamples * 0.4);
});

test("equal contrast counts the same at any offset within a bucket", () => {
    const counts = [0, 7, 15, 100, 220].map(
        (base) => countForegroundSamples(frame(gray(base), gray(base + 20), 48), width, height).coloredSamples
    );
    assert.deepEqual(new Set(counts), new Set([totalSamples * 0.4]));
});

test("shading that shares the background bucket does not shift the background", () => {
    // 51% background, 29% shading, 20% foreground; +1 moves the shading into the next bucket.
    for (const offset of [0, 1]) {
        const pixels = frame(gray(6 + offset));
        let sample = 0;
        for (let y = 0; y < height; y += sampleStep) {
            for (let x = 0; x < width; x += sampleStep, sample++) {
                const value = sample < 20 ? 21 : sample < 49 ? 15 : 6;
                pixels.set([...gray(value + offset), 255], (y * width + x) * 4);
            }
        }
        assert.equal(countForegroundSamples(pixels, width, height).coloredSamples, 20, `offset ${offset}`);
    }
});

test("a background split across nearby shades is still found", () => {
    // 26% and 25% background shades, 29% shading, 20% foreground, at two offsets.
    for (const offset of [0, 1]) {
        const pixels = frame(gray(6 + offset));
        let sample = 0;
        for (let y = 0; y < height; y += sampleStep) {
            for (let x = 0; x < width; x += sampleStep, sample++) {
                const value = sample < 20 ? 24 : sample < 49 ? 15 : sample < 74 ? 7 : 6;
                pixels.set([...gray(value + offset), 255], (y * width + x) * 4);
            }
        }
        assert.equal(countForegroundSamples(pixels, width, height).coloredSamples, 20, `offset ${offset}`);
    }
});

test("channel medians that combine into an absent color do not hide the foreground", () => {
    // 40% black, 30% #0a0f00, 20% #0a000f, 10% #180909 subject: the raw medians form absent #0a0000.
    const pixels = frame(gray(0));
    let sample = 0;
    for (let y = 0; y < height; y += sampleStep) {
        for (let x = 0; x < width; x += sampleStep, sample++) {
            const color = sample < 10 ? [24, 9, 9] : sample < 30 ? [10, 0, 15] : sample < 60 ? [10, 15, 0] : gray(0);
            pixels.set([...color, 255], (y * width + x) * 4);
        }
    }
    assert.equal(countForegroundSamples(pixels, width, height).coloredSamples, 10);
});

function frameFromSamples(colors) {
    const pixels = frame(gray(0));
    let sample = 0;
    for (let y = 0; y < height; y += sampleStep) {
        for (let x = 0; x < width; x += sampleStep, sample++) {
            pixels.set([...colors[sample], 255], (y * width + x) * 4);
        }
    }
    return pixels;
}

function repeat(entries) {
    return entries.flatMap(([color, count]) => Array.from({ length: count }, () => color));
}

test("snapping to an observed color does not erase contrast against the median", () => {
    // 32% #000a0a, 31% #0a000a, 27% #0a0a04, 10% #191900 subject: 40 from the median, 34 from the snapped color.
    const colors = repeat([
        [[25, 25, 0], 10],
        [[0, 10, 10], 32],
        [[10, 0, 10], 31],
        [[10, 10, 4], 27],
    ]);
    assert.equal(countForegroundSamples(frameFromSamples(colors), width, height).coloredSamples, 10);
});

test("tied background colors give the same count in any sample order", () => {
    // 30% each of #000a0a, #0a000a, #0a0a00 tie for the background; 10% #1a1704 subject.
    const entries = [
        [[0, 10, 10], 30],
        [[10, 0, 10], 30],
        [[10, 10, 0], 30],
        [[26, 23, 4], 10],
    ];
    const forward = countForegroundSamples(frameFromSamples(repeat(entries)), width, height).coloredSamples;
    const reversed = countForegroundSamples(
        frameFromSamples(repeat([...entries].reverse())),
        width,
        height
    ).coloredSamples;
    assert.equal(forward, reversed);
    assert.equal(forward, 10);
});

test("median-only contrast must also hold against a real background shade", () => {
    // 30% each of #101f1f, #1f101f, #1f1f10 and 10% #10100f: no sampled pair is more than 31 apart,
    // but the synthetic median #1f1f1f is 46 from #10100f.
    const colors = repeat([
        [[16, 16, 15], 10],
        [[16, 31, 31], 30],
        [[31, 16, 31], 30],
        [[31, 31, 16], 30],
    ]);
    assert.equal(countForegroundSamples(frameFromSamples(colors), width, height).coloredSamples, 0);
});

test("tied background buckets give the same count in any sample order", () => {
    // One bucket holds 16% #000a0a, 15% #0a000a, 14% #0a0a04; another holds 45% #0f1100; 10% #191900 subject.
    const entries = [
        [[0, 10, 10], 16],
        [[10, 0, 10], 15],
        [[10, 10, 4], 14],
        [[15, 17, 0], 45],
        [[25, 25, 0], 10],
    ];
    const forward = countForegroundSamples(frameFromSamples(repeat(entries)), width, height).coloredSamples;
    const reversed = countForegroundSamples(
        frameFromSamples(repeat([...entries].reverse())),
        width,
        height
    ).coloredSamples;
    assert.equal(forward, reversed);
});

test("tied buckets prefer the flat clear color over mixed shading", () => {
    // 35% #101010 clear color, 30% #100f10 nearby background, 25% #0a0a0a shading, 10% #000000 detail.
    const entries = [
        [[16, 16, 16], 35],
        [[16, 15, 16], 30],
        [[10, 10, 10], 25],
        [[0, 0, 0], 10],
    ];
    for (const order of [entries, [...entries].reverse()]) {
        assert.equal(countForegroundSamples(frameFromSamples(repeat(order)), width, height).coloredSamples, 10);
    }
});

test("transparent samples are reported and ignored", () => {
    const pixels = frame(gray(0), gray(0));
    pixels.fill(0);
    assert.deepEqual(countForegroundSamples(pixels, width, height), {
        coloredSamples: 0,
        transparentSamples: totalSamples,
    });
});
