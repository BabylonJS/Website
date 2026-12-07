import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { checkCanvas } from "./check-render.mjs";

const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

describe("check-render regression coverage", () => {
    let browser;

    before(async () => {
        browser = await chromium.launch({
            executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
            args: ["--ignore-gpu-blocklist", "--use-gl=swiftshader"],
        });
    });

    after(async () => {
        await browser?.close();
    });

    it("accepts a valid two-tone frame by default while rejecting uniform white and black frames", async () => {
        const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
        try {
            await page.setContent(`
                <!doctype html>
                <html>
                    <body style="margin:0;background:#000">
                        <canvas id="c" width="480" height="320" style="display:block;width:480px;height:320px;opacity:1"></canvas>
                    </body>
                </html>
            `);
            const canvas = page.locator("#c");

            // 1. Uniform black frame fails.
            await page.evaluate(() => {
                const ctx = document.getElementById("c").getContext("2d");
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, 480, 320);
            });
            const blackFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "black", renderCheck: { settleTimeoutMs: 250 } },
                5000,
                "primary",
                blackFailures
            );
            assert.equal(blackFailures.length, 1);
            assert.match(blackFailures[0], /colored samples/);

            // 2. Uniform white frame fails.
            await page.evaluate(() => {
                const ctx = document.getElementById("c").getContext("2d");
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, 480, 320);
            });
            const whiteFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "white", renderCheck: { settleTimeoutMs: 250 } },
                5000,
                "primary",
                whiteFailures
            );
            assert.equal(whiteFailures.length, 1);
            assert.match(whiteFailures[0], /blank or uniform/);

            // 3. Valid two-tone white-on-black frame (exact 2 buckets, no antialiasing) passes by default.
            await page.evaluate(() => {
                const ctx = document.getElementById("c").getContext("2d");
                ctx.fillStyle = "#000000";
                ctx.fillRect(0, 0, 480, 320);
                ctx.fillStyle = "#ffffff";
                for (let y = 24; y < 300; y += 36) {
                    ctx.fillRect(24, y, 432, 12);
                }
            });
            const twoToneFailures = [];
            const twoToneSample = await checkCanvas(
                page,
                canvas,
                { slug: "lines-two-tone", renderCheck: { settleTimeoutMs: 250 } },
                5000,
                "primary",
                twoToneFailures
            );
            assert.deepEqual(twoToneFailures, []);
            assert.equal(twoToneSample.stats.distinctColorBuckets, 2);

            // 4. Higher color diversity remains opt-in via minimumDistinctColors.
            const strictFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "lines-strict", renderCheck: { settleTimeoutMs: 250, minimumDistinctColors: 3 } },
                5000,
                "primary",
                strictFailures
            );
            assert.equal(strictFailures.length, 1);
            assert.match(strictFailures[0], /distinct color buckets/);
        } finally {
            await page.close();
        }
    });

    it("rejects a canvas with valid rendered pixels that never becomes visible, while allowing normal fade-in", async () => {
        const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
        try {
            await page.setContent(`
                <!doctype html>
                <html>
                    <body style="margin:0;background:#111">
                        <div id="wrap" style="opacity:1">
                            <canvas
                                id="c"
                                width="480"
                                height="320"
                                style="display:block;width:480px;height:320px;opacity:0;transition:opacity 160ms ease-out"
                            ></canvas>
                        </div>
                    </body>
                </html>
            `);
            await page.evaluate(() => {
                const ctx = document.getElementById("c").getContext("2d");
                const grad = ctx.createLinearGradient(0, 0, 480, 320);
                grad.addColorStop(0, "#ff3366");
                grad.addColorStop(0.5, "#33ccff");
                grad.addColorStop(1, "#ffcc00");
                ctx.fillStyle = grad;
                ctx.fillRect(0, 0, 480, 320);
            });
            const canvas = page.locator("#c");

            // 1. Canvas stuck at opacity: 0 fails even though toDataURL() has rich pixels.
            const hiddenCanvasFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "stuck-hidden", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                hiddenCanvasFailures
            );
            assert.equal(hiddenCanvasFailures.length, 1);
            assert.match(hiddenCanvasFailures[0], /not visible/);

            // 2. Canvas at opacity: 1 inside an ancestor stuck at opacity: 0 also fails.
            await page.evaluate(() => {
                document.getElementById("wrap").style.opacity = "0";
                document.getElementById("c").style.transition = "none";
                document.getElementById("c").style.opacity = "1";
            });
            const hiddenAncestorFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "hidden-ancestor", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                hiddenAncestorFailures
            );
            assert.equal(hiddenAncestorFailures.length, 1);
            assert.match(hiddenAncestorFailures[0], /not visible/);

            // 3. Normal 160ms fade-in settles and passes.
            await page.evaluate(() => {
                document.getElementById("wrap").style.opacity = "1";
                const el = document.getElementById("c");
                el.style.transition = "none";
                el.style.opacity = "0";
                void el.offsetWidth;
                el.style.transition = "opacity 160ms ease-out";
                window.setTimeout(() => {
                    el.style.opacity = "1";
                }, 40);
            });
            const fadeInFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "fade-in", renderCheck: { settleTimeoutMs: 1500 } },
                5000,
                "primary",
                fadeInFailures
            );
            assert.deepEqual(fadeInFailures, []);
        } finally {
            await page.close();
        }
    });

    it("fails a uniform OffscreenCanvas worker frame even with the real Offscreen HUD labels present", async () => {
        const offscreenHtml = await fs.readFile(path.join(repoRoot, "src/compiledDemos/Offscreen/index.html"), "utf8");
        const htmlWithoutModule = offscreenHtml.replace(/<script\s+type="module"[\s\S]*?<\/script>/g, "");

        const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
        try {
            await page.setContent(htmlWithoutModule);
            await page.evaluate(async () => {
                const loading = document.getElementById("loading");
                if (loading) {
                    loading.classList.add("hidden");
                }
                const mainCanvas = document.getElementById("renderCanvas");
                mainCanvas.width = 480;
                mainCanvas.height = 400;
                const mainCtx = mainCanvas.getContext("2d");
                mainCtx.fillStyle = "#112233";
                mainCtx.fillRect(0, 0, 480, 400);
                mainCtx.fillStyle = "#ffaa33";
                mainCtx.fillRect(80, 80, 320, 240);
                mainCanvas.style.transition = "none";
                mainCanvas.style.opacity = "1";

                const workerCanvas = document.getElementById("workerRenderCanvas");
                workerCanvas.width = 480;
                workerCanvas.height = 400;
                const offscreen = workerCanvas.transferControlToOffscreen();
                const workerSrc = `
                    self.onmessage = (e) => {
                        const ctx = e.data.canvas.getContext("2d");
                        ctx.fillStyle = "#ffffff";
                        ctx.fillRect(0, 0, e.data.canvas.width, e.data.canvas.height);
                        requestAnimationFrame(() => self.postMessage("drawn"));
                    };
                `;
                const blobUrl = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
                const worker = new Worker(blobUrl);
                window.__testWorker = worker;
                await new Promise((resolve) => {
                    worker.onmessage = () => resolve();
                    worker.postMessage({ canvas: offscreen }, [offscreen]);
                });
                URL.revokeObjectURL(blobUrl);
                workerCanvas.style.transition = "none";
                workerCanvas.style.opacity = "1";
            });

            // Verify #labelWorker is genuinely visible over the worker canvas before the check.
            const labelVisibilityBefore = await page.evaluate(
                () => window.getComputedStyle(document.getElementById("labelWorker")).visibility
            );
            assert.equal(labelVisibilityBefore, "visible");

            // Secondary canvas check must hide #labelWorker during fallback screenshot and reject the uniform worker frame.
            const workerFailures = [];
            await checkCanvas(
                page,
                page.locator("#workerRenderCanvas"),
                { slug: "Offscreen", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "canvas 2",
                workerFailures
            );
            assert.equal(workerFailures.length, 1);
            assert.match(workerFailures[0], /blank or uniform/);

            // Overlay visibility must be restored after capture.
            const labelVisibilityAfter = await page.evaluate(
                () => window.getComputedStyle(document.getElementById("labelWorker")).visibility
            );
            assert.equal(labelVisibilityAfter, "visible");
        } finally {
            await page.evaluate(() => window.__testWorker?.terminate()).catch(() => {});
            await page.close();
        }
    });
});
