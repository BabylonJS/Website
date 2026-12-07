import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import sharp from "sharp";

const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const buildRoot = path.join(repoRoot, "build");
const manifestPath = path.resolve(repoRoot, process.env.DEMOS_MANIFEST_PATH || "src/compiledDemos/manifest.json");
const demosBasePath = (process.env.DEMOS_BASE_PATH || "Demos").replace(/^\/+|\/+$/g, "");

const contentTypes = new Map([
    [".html", "text/html; charset=utf-8"],
    [".js", "text/javascript; charset=utf-8"],
    [".css", "text/css; charset=utf-8"],
    [".json", "application/json; charset=utf-8"],
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".webp", "image/webp"],
    [".wasm", "application/wasm"],
]);

function escapeAzureDevOpsMessage(message) {
    return String(message)
        .replace(/%/g, "%AZP25")
        .replace(/\r/g, "%0D")
        .replace(/\n/g, "%0A")
        .replace(/]/g, "%5D")
        .replace(/;/g, "%3B");
}

function logFailure(message) {
    console.error(`##vso[task.logissue type=error]${escapeAzureDevOpsMessage(message)}`);
    console.error(message);
}

function formatBrowserIssues(consoleErrors, pageErrors, requestFailures) {
    const sections = [];
    if (consoleErrors.length > 0) {
        sections.push(`console errors: ${consoleErrors.join(" | ")}`);
    }
    if (pageErrors.length > 0) {
        sections.push(`page errors: ${pageErrors.join(" | ")}`);
    }
    if (requestFailures.length > 0) {
        sections.push(`request failures: ${requestFailures.join(" | ")}`);
    }
    return sections.join("; ");
}

async function getCanvasBox(page, canvas, timeoutMs) {
    const box = await canvas.boundingBox({ timeout: timeoutMs });
    if (!box) {
        throw new Error("Canvas has no bounding box.");
    }

    const viewport = page.viewportSize();
    if (!viewport) {
        throw new Error("Page has no viewport size.");
    }

    const x = Math.max(0, Math.ceil(box.x));
    const y = Math.max(0, Math.ceil(box.y));
    const right = Math.min(viewport.width, Math.floor(box.x + box.width));
    const bottom = Math.min(viewport.height, Math.floor(box.y + box.height));
    const width = right - x;
    const height = bottom - y;

    if (width <= 0 || height <= 0) {
        throw new Error(`Canvas is outside the viewport (${JSON.stringify({ box, viewport })}).`);
    }

    return { x, y, width, height };
}

export const overlaySelector =
    '#toolbar, #fps, #status, #assetStatus, #attribution, #settings, #sourceLink, #notSupported, #loading, #labelMain, #labelWorker, [id^="babylonjsLoadingDiv"]';

export async function getCanvasVisibility(canvas) {
    return await canvas.evaluate((element) => {
        if (!(element instanceof HTMLElement)) {
            return {
                visible: false,
                hasRect: false,
                intersectsViewport: false,
                effectiveOpacity: 0,
                reason: "element is not an HTMLElement",
            };
        }
        const rect = element.getBoundingClientRect();
        const hasRect = rect.width > 0 && rect.height > 0;
        const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;
        const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
        const visibleLeft = Math.max(0, Math.ceil(rect.left));
        const visibleTop = Math.max(0, Math.ceil(rect.top));
        const visibleRight = Math.min(viewportWidth, Math.floor(rect.right));
        const visibleBottom = Math.min(viewportHeight, Math.floor(rect.bottom));
        const intersectsViewport = visibleRight > visibleLeft && visibleBottom > visibleTop;
        const elementStyle = window.getComputedStyle(element);
        let effectiveOpacity = 1;
        let current = element;
        while (current) {
            const style = current === element ? elementStyle : window.getComputedStyle(current);
            if (style.display === "none") {
                return { visible: false, hasRect, intersectsViewport, effectiveOpacity: 0, reason: "display: none" };
            }
            const opacity = Number.parseFloat(style.opacity);
            if (Number.isFinite(opacity)) {
                effectiveOpacity *= opacity;
            }
            current = current.parentElement;
        }
        if (elementStyle.visibility === "hidden" || elementStyle.visibility === "collapse") {
            return {
                visible: false,
                hasRect,
                intersectsViewport,
                effectiveOpacity: 0,
                reason: `visibility: ${elementStyle.visibility}`,
            };
        }
        if (!hasRect) {
            return {
                visible: false,
                hasRect: false,
                intersectsViewport: false,
                effectiveOpacity: Number(effectiveOpacity.toFixed(3)),
                reason: `zero-sized rect (${rect.width}x${rect.height})`,
            };
        }
        if (!intersectsViewport) {
            return {
                visible: false,
                hasRect: true,
                intersectsViewport: false,
                effectiveOpacity: Number(effectiveOpacity.toFixed(3)),
                reason: `outside viewport (${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)} vs ${viewportWidth}x${viewportHeight})`,
            };
        }
        if (effectiveOpacity < 0.9) {
            return {
                visible: false,
                hasRect: true,
                intersectsViewport: true,
                effectiveOpacity: Number(effectiveOpacity.toFixed(3)),
                reason: `effective opacity ${effectiveOpacity.toFixed(3)} < 0.9`,
            };
        }
        return {
            visible: true,
            hasRect: true,
            intersectsViewport: true,
            effectiveOpacity: Number(effectiveOpacity.toFixed(3)),
            reason: null,
        };
    });
}

export async function captureCanvasPng(page, canvas, timeoutMs) {
    // Prefer direct canvas bitmap readback so HTML HUD overlays and fading loading screens
    // cannot mask a blank WebGL/WebGPU canvas. Fall back to an overlay-hidden screenshot
    // for transferred OffscreenCanvas elements where toDataURL() is unavailable.
    try {
        const dataUrl = await canvas.evaluate((element) => {
            if (!(element instanceof HTMLCanvasElement) || element.width === 0 || element.height === 0) {
                return null;
            }
            try {
                return element.toDataURL("image/png");
            } catch {
                return null;
            }
        });
        if (dataUrl && dataUrl.startsWith("data:image/png;base64,")) {
            const buffer = Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
            const { data } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
            let hasOpaquePixel = false;
            for (let i = 3; i < data.length; i += 48) {
                if (data[i] > 0) {
                    hasOpaquePixel = true;
                    break;
                }
            }
            if (hasOpaquePixel) {
                return buffer;
            }
        }
    } catch {
        // Fall through to overlay-hidden page screenshot.
    }

    const clip = await getCanvasBox(page, canvas, timeoutMs);
    await page.evaluate((selector) => {
        for (const el of document.querySelectorAll(selector)) {
            if (el instanceof HTMLElement) {
                el.dataset.__prevRenderCheckVisibility = el.style.visibility;
                el.style.visibility = "hidden";
            }
        }
    }, overlaySelector);

    let screenshot;
    let hasScreenshotError = false;
    let screenshotError;
    try {
        screenshot = await page.screenshot({ clip, timeout: timeoutMs });
    } catch (error) {
        hasScreenshotError = true;
        screenshotError = error;
    }

    try {
        await page.evaluate((selector) => {
            for (const el of document.querySelectorAll(selector)) {
                if (el instanceof HTMLElement) {
                    el.style.visibility = el.dataset.__prevRenderCheckVisibility || "";
                    delete el.dataset.__prevRenderCheckVisibility;
                }
            }
        }, overlaySelector);
    } catch (restoreError) {
        if (hasScreenshotError) {
            throw screenshotError;
        }
        throw restoreError;
    }

    if (hasScreenshotError) {
        throw screenshotError;
    }

    return screenshot;
}

export async function sampleCanvas(page, canvas, timeoutMs) {
    const screenshot = await captureCanvasPng(page, canvas, timeoutMs);
    const image = sharp(screenshot).ensureAlpha();
    const metadata = await image.metadata();
    const pixels = await image.raw().toBuffer();
    let coloredSamples = 0;
    let transparentSamples = 0;
    const step = 12;
    const buckets = new Map();
    const opaqueSamples = [];

    for (let y = 0; y < metadata.height; y += step) {
        for (let x = 0; x < metadata.width; x += step) {
            const index = (y * metadata.width + x) * 4;
            const red = pixels[index];
            const green = pixels[index + 1];
            const blue = pixels[index + 2];
            const alpha = pixels[index + 3];

            if (alpha === 0) {
                transparentSamples++;
                continue;
            }

            if (red > 8 || green > 8 || blue > 8) {
                coloredSamples++;
            }

            const bucketKey = `${red >> 4},${green >> 4},${blue >> 4}`;
            const bucket = buckets.get(bucketKey);
            if (bucket) {
                bucket.count++;
                bucket.red += red;
                bucket.green += green;
                bucket.blue += blue;
            } else {
                buckets.set(bucketKey, { count: 1, red, green, blue });
            }
            opaqueSamples.push(red, green, blue);
        }
    }

    let dominant = { count: 0, red: 0, green: 0, blue: 0 };
    for (const bucket of buckets.values()) {
        if (bucket.count > dominant.count) {
            dominant = bucket;
        }
    }
    const domRed = dominant.count ? Math.round(dominant.red / dominant.count) : 0;
    const domGreen = dominant.count ? Math.round(dominant.green / dominant.count) : 0;
    const domBlue = dominant.count ? Math.round(dominant.blue / dominant.count) : 0;

    let nonDominantSamples = 0;
    for (let i = 0; i < opaqueSamples.length; i += 3) {
        const delta =
            Math.abs(opaqueSamples[i] - domRed) +
            Math.abs(opaqueSamples[i + 1] - domGreen) +
            Math.abs(opaqueSamples[i + 2] - domBlue);
        if (delta > 24) {
            nonDominantSamples++;
        }
    }

    return {
        stats: {
            exists: true,
            readable: true,
            width: metadata.width,
            height: metadata.height,
            coloredSamples,
            nonDominantSamples,
            distinctColorBuckets: buckets.size,
            dominantRgb: [domRed, domGreen, domBlue],
            transparentSamples,
        },
        pixels,
    };
}

async function getSceneRenderMetrics(page) {
    return await page.evaluate(() => {
        const scene = window.__babylonDemo?.scene;
        if (!scene) {
            return null;
        }
        const cameraPostProcesses = scene.activeCamera?._postProcesses?.filter(Boolean).length ?? 0;
        return {
            totalMeshes: scene.meshes?.length ?? 0,
            activeMeshes: scene.getActiveMeshes?.()?.length ?? 0,
            particleSystems: scene.particleSystems?.length ?? 0,
            spriteManagers: scene.spriteManagers?.length ?? 0,
            postProcesses: (scene.postProcesses?.length ?? 0) + cameraPostProcesses,
        };
    });
}

export function countChangedSamples(
    before,
    after,
    beforeWidth,
    beforeHeight,
    afterWidth = beforeWidth,
    afterHeight = beforeHeight
) {
    let changedSamples = 0;
    const step = 12;
    const threshold = 18;
    const width = Math.min(beforeWidth, afterWidth);
    const height = Math.min(beforeHeight, afterHeight);

    for (let y = 0; y < height; y += step) {
        for (let x = 0; x < width; x += step) {
            const beforeIndex = (y * beforeWidth + x) * 4;
            const afterIndex = (y * afterWidth + x) * 4;
            const delta =
                Math.abs(before[beforeIndex] - after[afterIndex]) +
                Math.abs(before[beforeIndex + 1] - after[afterIndex + 1]) +
                Math.abs(before[beforeIndex + 2] - after[afterIndex + 2]) +
                Math.abs(before[beforeIndex + 3] - after[afterIndex + 3]);

            if (delta > threshold) {
                changedSamples++;
            }
        }
    }

    return changedSamples;
}

async function waitForAnimationFramePair(page) {
    await page.evaluate(
        () =>
            new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            })
    );
}

async function waitForDemoReady(page, timeoutMs) {
    await page.evaluate((timeout) => {
        const ready = window.__babylonDemoReady;
        return Promise.race([
            ready,
            new Promise((_, reject) => {
                window.setTimeout(() => reject(new Error(`Demo readiness timed out after ${timeout}ms`)), timeout);
            }),
        ]);
    }, timeoutMs);
}

export async function checkCanvas(page, locator, demo, timeoutMs, label, targetFailures = []) {
    const minimumColoredSamples = demo.renderCheck?.minimumColoredSamples || 50;
    const minimumNonDominantSamples = demo.renderCheck?.minimumNonDominantSamples ?? 10;
    const minimumDistinctColors = demo.renderCheck?.minimumDistinctColors ?? 2;
    const checkSceneGeometry = label === "primary" && !demo.renderCheck?.allowZeroActiveMeshes;
    // Heavier scenes (large .babylon/glTF assets, post-process pipelines) can take several
    // render-loop iterations to fully paint, especially under the software renderer used in
    // CI. Rather than judging a single early frame, keep rendering and re-sampling until the
    // canvas becomes visible and reaches the expected coverage and color contrast or the
    // settle deadline passes. Genuinely blank, uniform-color, or stuck-hidden demos still
    // fail once the deadline elapses.
    const settleTimeoutMs = demo.renderCheck?.settleTimeoutMs ?? 8000;
    const deadline = Date.now() + settleTimeoutMs;

    const emptySample = () => ({
        stats: {
            exists: true,
            readable: false,
            width: 0,
            height: 0,
            coloredSamples: 0,
            nonDominantSamples: 0,
            distinctColorBuckets: 0,
            dominantRgb: [0, 0, 0],
            transparentSamples: 0,
        },
        pixels: Buffer.alloc(0),
    });

    const passesSample = (sample, metrics, visibility) => {
        if (!visibility.visible) {
            return false;
        }
        if (
            sample.stats.coloredSamples < minimumColoredSamples ||
            sample.stats.nonDominantSamples < minimumNonDominantSamples ||
            sample.stats.distinctColorBuckets < minimumDistinctColors
        ) {
            return false;
        }
        if (
            checkSceneGeometry &&
            metrics &&
            metrics.totalMeshes > 0 &&
            metrics.activeMeshes === 0 &&
            metrics.particleSystems === 0 &&
            metrics.spriteManagers === 0 &&
            metrics.postProcesses === 0
        ) {
            return false;
        }
        return true;
    };

    const scoreSample = (sample, visibility) =>
        (visibility.visible ? 1e9 : Math.round(visibility.effectiveOpacity * 1e6)) +
        sample.stats.nonDominantSamples * 1000 +
        sample.stats.distinctColorBuckets * 10 +
        sample.stats.coloredSamples;

    const readAttempt = async () => {
        const visibility = await getCanvasVisibility(locator);
        const sample =
            visibility.hasRect && visibility.intersectsViewport
                ? await sampleCanvas(page, locator, timeoutMs)
                : emptySample();
        const metrics = checkSceneGeometry ? await getSceneRenderMetrics(page) : null;
        return { sample, metrics, visibility };
    };

    let { sample: best, metrics: bestMetrics, visibility: bestVisibility } = await readAttempt();
    while (!passesSample(best, bestMetrics, bestVisibility) && Date.now() < deadline) {
        await waitForAnimationFramePair(page);
        await page.waitForTimeout(150);
        const { sample: next, metrics: nextMetrics, visibility: nextVisibility } = await readAttempt();
        if (
            passesSample(next, nextMetrics, nextVisibility) ||
            scoreSample(next, nextVisibility) >= scoreSample(best, bestVisibility)
        ) {
            best = next;
            bestMetrics = nextMetrics;
            bestVisibility = nextVisibility;
        }
    }

    if (!bestVisibility.visible) {
        targetFailures.push(
            `${demo.slug}: ${label} canvas is not visible (${bestVisibility.reason}, stats=${JSON.stringify(best.stats)})`
        );
    } else if (best.stats.coloredSamples < minimumColoredSamples) {
        targetFailures.push(
            `${demo.slug}: ${label} canvas check failed (${JSON.stringify(best.stats)}, expected at least ${minimumColoredSamples} colored samples)`
        );
    } else if (
        best.stats.nonDominantSamples < minimumNonDominantSamples ||
        best.stats.distinctColorBuckets < minimumDistinctColors
    ) {
        targetFailures.push(
            `${demo.slug}: ${label} canvas appears blank or uniform (${JSON.stringify(best.stats)}, expected at least ${minimumNonDominantSamples} non-dominant samples and ${minimumDistinctColors} distinct color buckets)`
        );
    }

    if (
        checkSceneGeometry &&
        bestMetrics &&
        bestMetrics.totalMeshes > 0 &&
        bestMetrics.activeMeshes === 0 &&
        bestMetrics.particleSystems === 0 &&
        bestMetrics.spriteManagers === 0 &&
        bestMetrics.postProcesses === 0
    ) {
        targetFailures.push(
            `${demo.slug}: scene has ${bestMetrics.totalMeshes} meshes but 0 active meshes (${JSON.stringify(bestMetrics)})`
        );
    }

    return best;
}

async function runRenderChecks() {
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const selectedDemos = new Set(
        (process.env.DEMOS || "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean)
    );

    const demos = manifest.demos.filter(
        (demo) => !demo.renderCheck?.disabled && (selectedDemos.size === 0 || selectedDemos.has(demo.slug))
    );

    if (demos.length === 0) {
        console.log("No compiled demos selected for render checks.");
        process.exit(0);
    }

    const server = http.createServer(async (request, response) => {
        try {
            const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
            let relativePath = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
            if (!relativePath || relativePath.endsWith("/")) {
                relativePath = path.join(relativePath, "index.html");
            }

            const filePath = path.normalize(path.join(buildRoot, relativePath));
            if (!filePath.startsWith(buildRoot)) {
                response.writeHead(403);
                response.end("Forbidden");
                return;
            }

            const body = await fs.readFile(filePath);
            response.writeHead(200, {
                "content-type": contentTypes.get(path.extname(filePath).toLowerCase()) || "application/octet-stream",
            });
            response.end(body);
        } catch {
            response.writeHead(404);
            response.end("Not found");
        }
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
        args: ["--ignore-gpu-blocklist", "--use-gl=swiftshader"],
    });

    const failures = [];

    try {
        for (const demo of demos) {
            const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
            const consoleErrors = [];
            const pageErrors = [];
            const requestFailures = [];
            page.on("console", (message) => {
                if (message.type() === "error") {
                    consoleErrors.push(message.text());
                }
            });
            page.on("pageerror", (error) => pageErrors.push(error.message));
            page.on("requestfailed", (request) => {
                requestFailures.push(`${request.url()} (${request.failure()?.errorText || "failed"})`);
            });
            page.on("response", (response) => {
                if (response.status() >= 400) {
                    requestFailures.push(`${response.url()} (${response.status()} ${response.statusText()})`);
                }
            });

            const timeoutMs = demo.renderCheck?.timeoutMs || 15000;
            const url = `${baseUrl}/${demosBasePath}/${encodeURIComponent(demo.slug)}/`;

            try {
                await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
                await page.waitForFunction(() => Boolean(window.__babylonDemoReady), null, { timeout: timeoutMs });
                await waitForDemoReady(page, timeoutMs);
                await waitForAnimationFramePair(page);

                const canvasSelector = demo.renderCheck?.canvasSelector || "canvas";
                const canvases = page.locator(canvasSelector);
                const canvasCount = await canvases.count();
                const minimumCanvasCount = demo.renderCheck?.minimumCanvasCount || 1;
                const canvas = canvases.first();
                let canvasStats = { exists: false };
                let canvasPixels = null;

                if (canvasCount < minimumCanvasCount) {
                    failures.push(
                        `${demo.slug}: expected at least ${minimumCanvasCount} canvas element${minimumCanvasCount === 1 ? "" : "s"}, found ${canvasCount}`
                    );
                }

                if (canvasCount > 0) {
                    const sample = await checkCanvas(page, canvas, demo, timeoutMs, "primary", failures);
                    canvasStats = sample.stats;
                    canvasPixels = sample.pixels;
                }

                for (let canvasIndex = 1; canvasIndex < Math.min(canvasCount, minimumCanvasCount); canvasIndex++) {
                    await checkCanvas(
                        page,
                        canvases.nth(canvasIndex),
                        demo,
                        timeoutMs,
                        `canvas ${canvasIndex + 1}`,
                        failures
                    );
                }

                const interaction = demo.renderCheck?.interaction;
                if (interaction?.type === "clickCanvas" && canvasStats.readable) {
                    const box = await getCanvasBox(page, canvas, timeoutMs);
                    if (!box) {
                        failures.push(`${demo.slug}: interaction check failed (canvas has no bounding box)`);
                    } else {
                        await page.mouse.click(
                            box.x + box.width * (interaction.x ?? 0.5),
                            box.y + box.height * (interaction.y ?? 0.5)
                        );
                        const waitMs = interaction.waitMs || 750;
                        const minimumChangedSamples = interaction.minimumChangedSamples || 25;
                        const interactionSettleTimeoutMs = interaction.settleTimeoutMs ?? Math.max(waitMs, 6000);
                        await page.waitForTimeout(waitMs);
                        await waitForAnimationFramePair(page);

                        let afterInteraction = await sampleCanvas(page, canvas, timeoutMs);
                        let changedSamples = countChangedSamples(
                            canvasPixels,
                            afterInteraction.pixels,
                            canvasStats.width,
                            canvasStats.height,
                            afterInteraction.stats.width,
                            afterInteraction.stats.height
                        );

                        // Direct canvas readback bypasses CSS opacity fade-ins and HUD overlays, so
                        // frame-driven interactions (such as Boom's per-frame particle step) can need
                        // a few extra frames under software WebGL in CI to cross the pixel-diff threshold.
                        const interactionDeadline = Date.now() + interactionSettleTimeoutMs;
                        while (changedSamples < minimumChangedSamples && Date.now() < interactionDeadline) {
                            await waitForAnimationFramePair(page);
                            await page.waitForTimeout(150);
                            afterInteraction = await sampleCanvas(page, canvas, timeoutMs);
                            const nextChangedSamples = countChangedSamples(
                                canvasPixels,
                                afterInteraction.pixels,
                                canvasStats.width,
                                canvasStats.height,
                                afterInteraction.stats.width,
                                afterInteraction.stats.height
                            );
                            if (nextChangedSamples > changedSamples) {
                                changedSamples = nextChangedSamples;
                            }
                        }

                        if (changedSamples < minimumChangedSamples) {
                            failures.push(
                                `${demo.slug}: interaction check failed (${changedSamples} changed samples, expected at least ${minimumChangedSamples})`
                            );
                        }
                    }
                }

                const browserIssues = formatBrowserIssues(consoleErrors, pageErrors, requestFailures);
                if (browserIssues) {
                    failures.push(`${demo.slug}: browser issues while opening ${url}: ${browserIssues}`);
                }
            } catch (error) {
                const browserIssues = formatBrowserIssues(consoleErrors, pageErrors, requestFailures);
                failures.push(
                    `${demo.slug}: ${error.message} while opening ${url}${browserIssues ? `. Browser details: ${browserIssues}` : ""}`
                );
            } finally {
                await page.close();
            }
        }
    } finally {
        await browser.close();
        server.close();
    }

    if (failures.length > 0) {
        for (const failure of failures) {
            logFailure(failure);
        }
        process.exit(1);
    }

    console.log(`Checked ${demos.length} compiled demo${demos.length === 1 ? "" : "s"}.`);
}

function resolveCanonicalPath(filePath) {
    try {
        return realpathSync(filePath);
    } catch {
        return path.resolve(filePath);
    }
}

export function isMainModule(entryPath = process.argv[1], moduleUrl = import.meta.url) {
    if (!entryPath) {
        return false;
    }
    return resolveCanonicalPath(entryPath) === resolveCanonicalPath(fileURLToPath(moduleUrl));
}

if (isMainModule()) {
    await runRenderChecks();
}
