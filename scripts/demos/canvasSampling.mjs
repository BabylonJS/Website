export const sampleStep = 12;
export const contrastThreshold = 36;

function bucketOf(pixels, index) {
    return ((pixels[index] >> 4) << 8) | ((pixels[index + 1] >> 4) << 4) | (pixels[index + 2] >> 4);
}

/**
 * Counts grid samples of an RGBA buffer that differ from the background, so a canvas showing
 * nothing but its clear color fails whatever that color is. The background is the observed color
 * nearest the per-channel weighted median of the samples in the most common quantized bucket.
 * Unlike the bucket center, mean, exact-color mode, or raw median, it stays on a real background
 * color when the background is split across nearby shades or shares its bucket with shading.
 * Samples outside that bucket also count when they contrast with both the median and at least one
 * observed background shade.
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

    // Each bucket's strongest exact color separates a flat clear color from mixed shading when
    // bucket counts tie.
    const bucketPeaks = new Map();
    for (const [color, count] of colorCounts) {
        const bucket = ((color >> 20) << 8) | (((color >> 12) & 15) << 4) | ((color >> 4) & 15);
        bucketPeaks.set(bucket, Math.max(bucketPeaks.get(bucket) || 0, count));
    }

    let dominantBucket = -1;
    let dominantBucketCount = 0;
    let dominantPeak = 0;
    for (const [bucket, count] of bucketCounts) {
        // Ties go to the stronger exact color, then the lower bucket ID, so the result never
        // depends on sample order.
        const peak = bucketPeaks.get(bucket);
        if (
            count > dominantBucketCount ||
            (count === dominantBucketCount &&
                (peak > dominantPeak || (peak === dominantPeak && bucket < dominantBucket)))
        ) {
            dominantBucket = bucket;
            dominantBucketCount = count;
            dominantPeak = peak;
        }
    }

    if (dominantBucket < 0) {
        return { coloredSamples: 0, transparentSamples };
    }

    const channelCounts = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    for (const [color, count] of colorCounts) {
        const bucket = ((color >> 20) << 8) | (((color >> 12) & 15) << 4) | ((color >> 4) & 15);
        if (bucket === dominantBucket) {
            channelCounts[0][color >> 16] += count;
            channelCounts[1][(color >> 8) & 255] += count;
            channelCounts[2][color & 255] += count;
        }
    }

    const median = channelCounts.map((counts) => {
        let seen = 0;
        for (let value = 0; value < 256; value++) {
            seen += counts[value];
            if (seen * 2 >= dominantBucketCount) {
                return value;
            }
        }
        return 255;
    });

    // Independent channel medians can combine into a color that never appears, so compare against
    // the observed color nearest the median. Ties go to the more frequent color, then to the lower
    // packed RGB value so the result never depends on sample order.
    let backgroundColor = 0;
    let bestDistance = Infinity;
    let bestCount = 0;
    const backgroundShades = [];
    for (const [color, count] of colorCounts) {
        const bucket = ((color >> 20) << 8) | (((color >> 12) & 15) << 4) | ((color >> 4) & 15);
        if (bucket !== dominantBucket) {
            continue;
        }
        backgroundShades.push([color >> 16, (color >> 8) & 255, color & 255]);
        const distance =
            Math.abs((color >> 16) - median[0]) +
            Math.abs(((color >> 8) & 255) - median[1]) +
            Math.abs((color & 255) - median[2]);
        if (
            distance < bestDistance ||
            (distance === bestDistance && (count > bestCount || (count === bestCount && color < backgroundColor)))
        ) {
            backgroundColor = color;
            bestDistance = distance;
            bestCount = count;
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
            // Snapping to an observed color can move the reference toward a subject, so samples
            // outside the background bucket also count when they contrast with the median. The
            // median itself may be synthetic, so that contrast must also hold against at least one
            // real background shade.
            let medianContrast = false;
            if (delta <= contrastThreshold && bucketOf(pixels, index) !== dominantBucket) {
                const medianDelta =
                    Math.abs(pixels[index] - median[0]) +
                    Math.abs(pixels[index + 1] - median[1]) +
                    Math.abs(pixels[index + 2] - median[2]);
                medianContrast =
                    medianDelta > contrastThreshold &&
                    backgroundShades.some(
                        (shade) =>
                            Math.abs(pixels[index] - shade[0]) +
                                Math.abs(pixels[index + 1] - shade[1]) +
                                Math.abs(pixels[index + 2] - shade[2]) >
                            contrastThreshold
                    );
            }
            if (delta > contrastThreshold || medianContrast) {
                coloredSamples++;
            }
        }
    }

    return { coloredSamples, transparentSamples };
}
