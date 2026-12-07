import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { captureCanvasPng, checkCanvas } from "./check-render.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const checkRenderScriptPath = fileURLToPath(new URL("./check-render.mjs", import.meta.url));

async function drawOffscreenCanvasInWorker(page, canvasId, workerSrc, timeoutMs = 3000) {
    return await page.evaluate(
        async ({ id, src, timeout }) => {
            const workerCanvas = document.getElementById(id);
            const offscreen = workerCanvas.transferControlToOffscreen();
            const blobUrl = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
            let worker = null;
            let timerId = null;
            let settled = false;
            try {
                worker = new Worker(blobUrl);
                window.__testWorker = worker;
                await new Promise((resolve, reject) => {
                    const fail = (error) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        reject(error);
                    };
                    timerId = window.setTimeout(() => {
                        fail(new Error(`Offscreen worker timed out after ${timeout}ms`));
                    }, timeout);
                    worker.onmessage = (event) => {
                        if (settled) {
                            return;
                        }
                        settled = true;
                        if (event.data === "drawn") {
                            resolve();
                        } else {
                            reject(new Error(`Unexpected Offscreen worker message: ${String(event.data)}`));
                        }
                    };
                    worker.onerror = (event) => {
                        event.preventDefault();
                        fail(new Error(`Offscreen worker error: ${event.message || "unknown error"}`));
                    };
                    worker.onmessageerror = () => {
                        fail(new Error("Offscreen worker messageerror"));
                    };
                    worker.postMessage({ canvas: offscreen }, [offscreen]);
                });
                workerCanvas.style.transition = "none";
                workerCanvas.style.opacity = "1";
            } catch (error) {
                worker?.terminate();
                if (window.__testWorker === worker) {
                    window.__testWorker = null;
                }
                throw error;
            } finally {
                if (timerId !== null) {
                    window.clearTimeout(timerId);
                }
                if (worker) {
                    worker.onmessage = null;
                    worker.onerror = null;
                    worker.onmessageerror = null;
                }
                URL.revokeObjectURL(blobUrl);
            }
        },
        { id: canvasId, src: workerSrc, timeout: timeoutMs }
    );
}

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

            // 4. Ancestor visibility: hidden rejects inherited canvas, but a descendant canvas
            // with explicit visibility: visible overrides it per CSS and passes.
            await page.evaluate(() => {
                const wrap = document.getElementById("wrap");
                const el = document.getElementById("c");
                wrap.style.opacity = "1";
                wrap.style.visibility = "hidden";
                el.style.transition = "none";
                el.style.opacity = "1";
                el.style.visibility = "";
            });
            const inheritedHiddenFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "inherited-visibility-hidden", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                inheritedHiddenFailures
            );
            assert.equal(inheritedHiddenFailures.length, 1);
            assert.match(inheritedHiddenFailures[0], /visibility: hidden/);

            await page.evaluate(() => {
                document.getElementById("c").style.visibility = "visible";
            });
            const overriddenVisibleFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "overridden-visibility-visible", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                overriddenVisibleFailures
            );
            assert.deepEqual(overriddenVisibleFailures, []);

            // 5. Ancestor display: none cannot be overridden by a descendant and still fails.
            await page.evaluate(() => {
                const wrap = document.getElementById("wrap");
                wrap.style.visibility = "visible";
                wrap.style.display = "none";
            });
            const ancestorDisplayNoneFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "ancestor-display-none", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                ancestorDisplayNoneFailures
            );
            assert.equal(ancestorDisplayNoneFailures.length, 1);
            assert.match(ancestorDisplayNoneFailures[0], /display: none/);

            // 6. Canvas positioned entirely outside the viewport fails even with valid rendered pixels.
            await page.evaluate(() => {
                const wrap = document.getElementById("wrap");
                const el = document.getElementById("c");
                wrap.style.display = "block";
                wrap.style.opacity = "1";
                el.style.position = "fixed";
                el.style.left = "-1000px";
                el.style.top = "0px";
                el.style.opacity = "1";
            });
            const offViewportFailures = [];
            await checkCanvas(
                page,
                canvas,
                { slug: "off-viewport", renderCheck: { settleTimeoutMs: 300 } },
                5000,
                "primary",
                offViewportFailures
            );
            assert.equal(offViewportFailures.length, 1);
            assert.match(offViewportFailures[0], /outside viewport/);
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
            await page.evaluate(() => {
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
            });
            await drawOffscreenCanvasInWorker(
                page,
                "workerRenderCanvas",
                `
                    self.onmessage = (e) => {
                        const ctx = e.data.canvas.getContext("2d");
                        ctx.fillStyle = "#ffffff";
                        ctx.fillRect(0, 0, e.data.canvas.width, e.data.canvas.height);
                        requestAnimationFrame(() => self.postMessage("drawn"));
                    };
                `
            );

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

    it("rejects promptly and cleans up worker resources when an Offscreen fixture worker throws or stalls", async () => {
        const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
        try {
            await page.setContent(`
                <!doctype html>
                <html>
                    <body style="margin:0;background:#000">
                        <canvas id="errCanvas" width="160" height="120"></canvas>
                        <canvas id="hangCanvas" width="160" height="120"></canvas>
                    </body>
                </html>
            `);
            await page.evaluate(() => {
                window.__revokedBlobUrls = [];
                const origRevoke = URL.revokeObjectURL;
                URL.revokeObjectURL = (url) => {
                    window.__revokedBlobUrls.push(url);
                    return origRevoke.call(URL, url);
                };
            });

            await assert.rejects(
                drawOffscreenCanvasInWorker(
                    page,
                    "errCanvas",
                    `
                        self.onmessage = () => {
                            throw new Error("worker boom");
                        };
                    `,
                    2000
                ),
                /Offscreen worker error.*worker boom/
            );
            const afterError = await page.evaluate(() => ({
                activeWorker: window.__testWorker,
                revokedCount: window.__revokedBlobUrls.length,
            }));
            assert.equal(afterError.activeWorker, null);
            assert.equal(afterError.revokedCount, 1);

            await assert.rejects(
                drawOffscreenCanvasInWorker(
                    page,
                    "hangCanvas",
                    `
                        self.onmessage = () => {};
                    `,
                    150
                ),
                /Offscreen worker timed out after 150ms/
            );
            const afterTimeout = await page.evaluate(() => ({
                activeWorker: window.__testWorker,
                revokedCount: window.__revokedBlobUrls.length,
            }));
            assert.equal(afterTimeout.activeWorker, null);
            assert.equal(afterTimeout.revokedCount, 2);
        } finally {
            await page.evaluate(() => window.__testWorker?.terminate()).catch(() => {});
            await page.close();
        }
    });

    it("executes the CLI entrypoint when invoked through a symlink", async (t) => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "check-render-symlink-"));
        const symlinkPath = path.join(tempDir, "check-render-link.mjs");
        try {
            try {
                await fs.symlink(checkRenderScriptPath, symlinkPath);
            } catch (error) {
                if (process.platform === "win32" && error?.code === "EPERM") {
                    t.skip("symlink creation requires elevated permissions on Windows");
                    return;
                }
                throw error;
            }
            const { stdout } = await execFileAsync(process.execPath, [symlinkPath], {
                cwd: repoRoot,
                env: { ...process.env, DEMOS: "__nonexistent_demo_for_symlink_test__" },
                timeout: 10000,
            });
            assert.match(stdout, /No compiled demos selected for render checks\./);
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true });
        }
    });

    it("propagates overlay restoration errors after a successful capture and preserves screenshot errors when both fail", async () => {
        const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
        try {
            await page.setContent(`
                <!doctype html>
                <html>
                    <body style="margin:0;background:#000">
                        <div id="labelWorker" style="position:fixed;top:0;left:0;color:#fff">Worker</div>
                        <canvas id="c" width="480" height="320" style="display:block;width:480px;height:320px;opacity:1"></canvas>
                    </body>
                </html>
            `);
            await drawOffscreenCanvasInWorker(
                page,
                "c",
                `
                    self.onmessage = (e) => {
                        const gl = e.data.canvas.getContext("webgl2");
                        gl.clearColor(0.07, 0.13, 0.2, 1.0);
                        gl.clear(gl.COLOR_BUFFER_BIT);
                        gl.enable(gl.SCISSOR_TEST);
                        gl.scissor(60, 60, 360, 200);
                        gl.clearColor(1.0, 0.67, 0.2, 1.0);
                        gl.clear(gl.COLOR_BUFFER_BIT);
                        requestAnimationFrame(() => requestAnimationFrame(() => self.postMessage("drawn")));
                    };
                `
            );
            await page.evaluate(
                () =>
                    new Promise((resolve) =>
                        requestAnimationFrame(() =>
                            requestAnimationFrame(() => {
                                // Force the overlay-hidden screenshot fallback path deterministically
                                // regardless of browser OffscreenCanvas toDataURL readback support.
                                document.getElementById("c").toDataURL = () => {
                                    throw new DOMException("fallback to screenshot", "SecurityError");
                                };
                                resolve();
                            })
                        )
                    )
            );
            const canvas = page.locator("#c");

            // 1. Screenshot succeeds, overlay restore rejects -> checkCanvas must reject rather than passing on the captured PNG.
            let restoreRejectEvaluateCalls = 0;
            const pageFailingRestore = {
                viewportSize: () => page.viewportSize(),
                screenshot: (...args) => page.screenshot(...args),
                evaluate: (...args) => {
                    restoreRejectEvaluateCalls++;
                    if (restoreRejectEvaluateCalls === 2) {
                        return Promise.reject(new Error("Execution context was destroyed"));
                    }
                    return page.evaluate(...args);
                },
            };
            await assert.rejects(
                checkCanvas(
                    pageFailingRestore,
                    canvas,
                    { slug: "restore-reject", renderCheck: { settleTimeoutMs: 300 } },
                    5000,
                    "canvas 2",
                    []
                ),
                /Execution context was destroyed/
            );
            assert.equal(restoreRejectEvaluateCalls, 2);

            // Restore #labelWorker before testing the dual-failure path.
            await page.evaluate(() => {
                document.getElementById("labelWorker").style.visibility = "";
            });

            // 2. Both screenshot and overlay restore reject -> original screenshot error must be preserved.
            let dualFailEvaluateCalls = 0;
            const pageFailingBoth = {
                viewportSize: () => page.viewportSize(),
                screenshot: () => Promise.reject(new Error("screenshot target crashed")),
                evaluate: (...args) => {
                    dualFailEvaluateCalls++;
                    if (dualFailEvaluateCalls === 2) {
                        return Promise.reject(new Error("Execution context was destroyed"));
                    }
                    return page.evaluate(...args);
                },
            };
            await assert.rejects(captureCanvasPng(pageFailingBoth, canvas, 5000), /screenshot target crashed/);
            assert.equal(dualFailEvaluateCalls, 2);
        } finally {
            await page.evaluate(() => window.__testWorker?.terminate()).catch(() => {});
            await page.close();
        }
    });
});
