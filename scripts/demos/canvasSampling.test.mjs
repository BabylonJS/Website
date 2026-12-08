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

test("transparent samples are reported and ignored", () => {
    const pixels = frame(gray(0), gray(0));
    pixels.fill(0);
    assert.deepEqual(countForegroundSamples(pixels, width, height), {
        coloredSamples: 0,
        transparentSamples: totalSamples,
    });
});
