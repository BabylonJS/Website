export const sampleStep = 12;
export const contrastThreshold = 36;

function bucketOf(pixels, index) {
    return ((pixels[index] >> 4) << 8) | ((pixels[index + 1] >> 4) << 4) | (pixels[index + 2] >> 4);
}

/**
 * Counts grid samples of an RGBA buffer that differ from the background, so a canvas showing
 * nothing but its clear color fails whatever that color is. The background is the mean color of
 * the most common quantized bucket, measured from observed pixels rather than the bucket center.
 */
export function countForegroundSamples(pixels, width, height, step = sampleStep) {
    let transparentSamples = 0;
    const buckets = new Map();

    for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
            const index = (y * width + x) * 4;
            if (pixels[index + 3] === 0) {
                transparentSamples++;
                continue;
            }

            const bucket = bucketOf(pixels, index);
            let entry = buckets.get(bucket);
            if (!entry) {
                entry = { count: 0, red: 0, green: 0, blue: 0 };
                buckets.set(bucket, entry);
            }
            entry.count++;
            entry.red += pixels[index];
            entry.green += pixels[index + 1];
            entry.blue += pixels[index + 2];
        }
    }

    let dominant = null;
    for (const entry of buckets.values()) {
        if (!dominant || entry.count > dominant.count) {
            dominant = entry;
        }
    }

    if (!dominant) {
        return { coloredSamples: 0, transparentSamples };
    }

    const background = [dominant.red / dominant.count, dominant.green / dominant.count, dominant.blue / dominant.count];
    let coloredSamples = 0;
    for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
            const index = (y * width + x) * 4;
            if (pixels[index + 3] === 0) {
                continue;
            }

            const delta =
                Math.abs(pixels[index] - background[0]) +
                Math.abs(pixels[index + 1] - background[1]) +
                Math.abs(pixels[index + 2] - background[2]);
            if (delta > contrastThreshold) {
                coloredSamples++;
            }
        }
    }

    return { coloredSamples, transparentSamples };
}
