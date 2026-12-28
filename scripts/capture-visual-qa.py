"""Capture high-resolution Dark Sanctum visual QA screenshots + 2x zoom crops."""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path
from PIL import Image
from playwright.async_api import ConsoleMessage, Page, async_playwright

OUT = Path(r"C:\Users\Administrator\.gemini\antigravity\brain\6f05f6db-9425-4648-9d94-723e3bfcf19c\v2_visual_qa")
URL = "http://127.0.0.1:4173/"
SIZE = {"width": 1440, "height": 810}
ARENAS = ("crypt", "marsh", "foundry", "citadel")

CHECK_GL = """() => {
    const c = document.querySelector('canvas[data-engine^="three.js"]');
    const gl = c && c.getContext('webgl2');
    if (!gl || gl.isContextLost()) return { ok: false, reason: 'missing webgl2' };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
        ok: true,
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown',
        w: c.width,
        h: c.height,
        glError: gl.getError(),
        dpr: window.devicePixelRatio,
    };
}"""

MEASURE_FPS = """async () => {
    return await new Promise(resolve => {
        const times = [];
        let last = performance.now();
        function step(now) {
            times.push(now - last);
            last = now;
            if (times.length >= 60) {
                const avg = times.reduce((a, b) => a + b, 0) / times.length;
                resolve({ avgMs: avg, fps: 1000 / Math.max(0.01, avg), frames: times.length });
                return;
            }
            requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
    });
}"""


def crop_2x(src: Path, dst: Path, box: tuple[int, int, int, int]) -> None:
    im = Image.open(src)
    w, h = im.size
    x0, y0, x1, y1 = box
    clamped = (max(0, x0), max(0, y0), min(w, x1), min(h, y1))
    cropped = im.crop(clamped)
    # Keep native crispness when already 2x DPR, upscale only if 1x.
    if cropped.width < 900:
        cropped = cropped.resize((cropped.width * 2, cropped.height * 2), Image.Resampling.NEAREST)
    cropped.save(dst)


async def wait_frames(page: Page, count: int = 8) -> None:
    await page.evaluate(f"""async () => {{
        for (let i = 0; i < {count}; i++) {{
            await new Promise(r => requestAnimationFrame(r));
        }}
    }}""")


async def run(url: str) -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    report: dict[str, object] = {"url": url, "errors": [], "warnings": [], "captures": {}}
    errors: list[str] = []
    warnings: list[str] = []

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--use-gl=angle",
                "--use-angle=d3d11",
                "--ignore-gpu-blocklist",
                "--enable-webgl",
                "--enable-unsafe-swiftshader",
            ],
        )
        context = await browser.new_context(
            viewport=SIZE,
            device_scale_factor=1.5,
            locale="zh-CN",
            reduced_motion="no-preference",
        )
        page = await context.new_page()

        def on_console(msg: ConsoleMessage) -> None:
            txt = msg.text
            if msg.type in ("error", "assert"):
                errors.append(txt)
            elif "WebGL" in txt or "SHADER" in txt or "GL_INVALID" in txt or "X4000" in txt:
                warnings.append(txt)

        page.on("console", on_console)
        page.on("pageerror", lambda exc: errors.append(str(exc)))

        await page.goto(url, wait_until="domcontentloaded", timeout=30_000)
        await page.wait_for_selector('canvas[data-engine^="three.js"]', timeout=30_000)

        # Wait up to 8s for first-launch "新建存档" modal (manifest loads asynchronously) and click it.
        new_save = page.get_by_role("button", name="新建存档")
        try:
            await new_save.first.wait_for(state="visible", timeout=8_000)
            await new_save.first.click()
            # Wait for modal to dismiss and live 3D Sanctuary Diorama to render.
            await new_save.first.wait_for(state="hidden", timeout=8_000)
        except Exception:
            pass
        await asyncio.sleep(2.5)
        await wait_frames(page, 28)

        gl_info = await page.evaluate(CHECK_GL)
        report["gl"] = gl_info

        # 1. Sanctuary Hub full capture + hero/pet crop
        sanc_path = OUT / "sanctuary_hub_1440x810.png"
        await page.screenshot(path=str(sanc_path), animations="allow")
        im_s = Image.open(sanc_path)
        sw, sh = im_s.size
        crop_2x(sanc_path, OUT / "sanctuary_hero_crop_2x.png", (int(sw * 0.24), int(sh * 0.14), int(sw * 0.62), int(sh * 0.86)))
        report["captures"]["sanctuary"] = {"size": [sw, sh], "fps": await page.evaluate(MEASURE_FPS)}

        # Record visible Sanctuary buttons & try clicking start expedition
        btns = await page.evaluate("() => Array.from(document.querySelectorAll('button')).map(b => ({text: b.textContent?.trim(), disabled: b.disabled})).filter(b => b.text)")
        report["sanctuary_buttons"] = btns

        # Capture alternate arena Sanctuary moods if arena tabs/cards exist and are enabled
        for arena_label, arena_key in (("沼泽", "marsh"), ("熔炉", "foundry"), ("王座", "citadel"), ("圣城", "citadel"), ("尖塔", "citadel")):
            loc = page.locator("button:not([disabled])", has_text=arena_label)
            if await loc.count() > 0:
                await loc.first.click()
                await wait_frames(page, 18)
                await asyncio.sleep(0.6)
                out_a = OUT / f"sanctuary_{arena_key}_1440x810.png"
                await page.screenshot(path=str(out_a), animations="allow")
                report["captures"][f"sanctuary_{arena_key}"] = {"file": str(out_a)}

        # Switch back to Crypt if button exists
        crypt_loc = page.locator("button:not([disabled])", has_text="墓穴")
        if await crypt_loc.count() > 0:
            await crypt_loc.first.click()
            await wait_frames(page, 12)

        # 2. Enter actual combat from Sanctuary
        entered = False
        for label in ("开始出征", "出征", "进入暗黑圣所", "进入战场", "开始战斗", "开始", "出发", "挑战"):
            loc = page.locator("button:not([disabled])", has_text=label)
            if await loc.count() > 0:
                await loc.first.click()
                entered = True
                break

        await asyncio.sleep(3.5)
        await wait_frames(page, 30)
        combat_path = OUT / "combat_crypt_1440x810.png"
        await page.screenshot(path=str(combat_path), animations="allow")
        im_c = Image.open(combat_path)
        cw, ch = im_c.size
        crop_2x(combat_path, OUT / "combat_hero_crop_2x.png", (int(cw * 0.30), int(ch * 0.22), int(cw * 0.70), int(ch * 0.78)))
        report["captures"]["combat_crypt"] = {"size": [cw, ch], "entered": entered, "fps": await page.evaluate(MEASURE_FPS)}

        # 3. Also capture showcase beauty frames of arenas & skills at crisp 1440x810
        for skill, fname in (
            ("core_ember", "showcase_ember_1440x810.png"),
            ("core_frostnova", "showcase_frostnova_1440x810.png"),
            ("core_chainlightning", "showcase_lightning_1440x810.png"),
            ("loot_and_xp", "showcase_loot_1440x810.png"),
        ):
            await page.goto(f"{url}?vfxShowcase={skill}", wait_until="domcontentloaded", timeout=30_000)
            await page.wait_for_function("window.__VFX_SHOWCASE_READY === true", timeout=30_000)
            await asyncio.sleep(0.55 if skill != "loot_and_xp" else 0.9)
            await wait_frames(page, 6)
            out_p = OUT / fname
            await page.screenshot(path=str(out_p), animations="allow")
            report["captures"][skill] = {"file": str(out_p)}

        await context.close()
        await browser.close()

    report["errors"] = errors
    report["warnings"] = warnings
    (OUT / "qa_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"gl": report["gl"], "errorCount": len(errors), "warningCount": len(warnings), "errors": errors[:5], "captures": report["captures"]}, ensure_ascii=False, indent=2))
    return 0 if not errors else 1


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else URL
    raise SystemExit(asyncio.run(run(url)))
