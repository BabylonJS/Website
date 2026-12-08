export const sampleStep = 12;
export const contrastThreshold = 36;

function bucketOf(pixels, index) {
    return ((pixels[index] >> 4) << 8) | ((pixels[index + 1] >> 4) << 4) | (pixels[index + 2] >> 4);
}

/**
 * Counts grid samples of an RGBA buffer that differ from the background, so a canvas showing
 * nothing but its clear color fails whatever that color is. The background is the most frequent
 * exact color inside the most common quantized bucket, so neither the bucket center nor nearby
 * shading that shares the bucket can shift it.
 */
export function countForegroundSamples(pixels, width, height, step = sampleStep) {
    let transparentSamples = 0;
    const bucketCounts = new Map();
    const colorCounts = new Map();

    for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
            const index = (y * width + x) * 4;
            if (pixels[index + 3] === 0) {
                transparentSamples++;
                continue;
            }

            const bucket = bucketOf(pixels, index);
            bucketCounts.set(bucket, (bucketCounts.get(bucket) || 0) + 1);
            const color = (pixels[index] << 16) | (pixels[index + 1] << 8) | pixels[index + 2];
            colorCounts.set(color, (colorCounts.get(color) || 0) + 1);
        }
    }

    let dominantBucket = -1;
    let dominantBucketCount = 0;
    for (const [bucket, count] of bucketCounts) {
        if (count > dominantBucketCount) {
            dominantBucket = bucket;
            dominantBucketCount = count;
        }
    }

    if (dominantBucket < 0) {
        return { coloredSamples: 0, transparentSamples };
    }

    let backgroundColor = 0;
    let backgroundCount = 0;
    for (const [color, count] of colorCounts) {
        const bucket = ((color >> 20) << 8) | (((color >> 12) & 15) << 4) | ((color >> 4) & 15);
        if (bucket === dominantBucket && count > backgroundCount) {
            backgroundColor = color;
            backgroundCount = count;
        }
    }

    const background = [backgroundColor >> 16, (backgroundColor >> 8) & 255, backgroundColor & 255];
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
