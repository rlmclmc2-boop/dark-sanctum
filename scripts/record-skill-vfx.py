"""Record live Dark Sanctum skill showcases in isolated Chromium contexts."""

import argparse
import asyncio
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import Browser, ConsoleMessage, Page, async_playwright


OUTPUT = Path(r"C:\Users\Administrator\.gemini\antigravity\brain\6f05f6db-9425-4648-9d94-723e3bfcf19c\vfx_videos")
SKILLS = (
    "core_ember", "core_meteor", "core_tidebolt", "core_rain", "core_icelance",
    "core_frostnova", "core_chainlightning", "core_thunderpillar", "core_orbitblades",
    "core_gravity", "reactions", "loot_and_xp",
)
SIZE = {"width": 1280, "height": 720}
SHADER_WARNING = re.compile(r"X4000|GL_INVALID|WebGL|Shader Error|\bANGLE\b|GLSL", re.I)

# Only the disposable capture page is instrumented. Read the compiler logs even
# on successful links, since Three.js can omit ANGLE warnings in production.
INIT = """
const gl2 = WebGL2RenderingContext.prototype;
const link = gl2.linkProgram;
gl2.linkProgram = function(program) {
    link.call(this, program);
    const logs = [this.getProgramInfoLog(program)];
    for (const shader of this.getAttachedShaders(program) || [])
        logs.push(this.getShaderInfoLog(shader));
    for (const log of logs)
        if (log?.trim()) console.warn('WebGL compiler ' + log);
    if (!this.getProgramParameter(program, this.LINK_STATUS))
        console.error('WebGL program link failed');
};
document.addEventListener('DOMContentLoaded', () => {
    const mark = document.createElement('div');
    mark.id = 'capture-preroll';
    mark.style.cssText = 'position:fixed;inset:0 auto auto 0;width:16px;height:16px;' +
        'background:#f0f;z-index:2147483647;pointer-events:none';
    document.documentElement.appendChild(mark);
}, { once: true });
"""

CHECK_GL = """() => {
    const gl = document.querySelector('canvas[data-engine^="three.js"]')?.getContext('webgl2');
    if (!gl || gl.isContextLost()) throw Error('Missing or lost Three.js WebGL2 context');
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
    if (!/ANGLE.*(?:D3D11|Direct3D11)/i.test(renderer))
        throw Error('Expected ANGLE D3D11, got ' + renderer);
    const error = gl.getError();
    if (error) throw Error('WebGL error ' + error);
    return renderer;
}"""


async def play(page: Page, url: str) -> str:
    await page.add_init_script(INIT)
    await page.goto(url, wait_until="domcontentloaded", timeout=25_000)
    # Give the marker three capture frames even on a near-instant load.
    await asyncio.sleep(0.12)
    await page.wait_for_function("window.__VFX_SHOWCASE_READY === true", timeout=25_000)
    await page.evaluate(CHECK_GL)
    await page.evaluate("document.getElementById('capture-preroll').remove()")
    await asyncio.sleep(4.8)
    return await page.evaluate(CHECK_GL)


def transcode(webm: Path, mp4: Path) -> float:
    # Playwright starts before navigation and can pad the tail with a still.
    # Locate the ready transition in the actual 25 fps stream, then retain
    # half a second of pre-roll for the final accurate output seek.
    pixels = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", str(webm), "-vf",
        "crop=8:8:4:4,scale=1:1:flags=area,fps=25", "-pix_fmt", "rgb24",
        "-f", "rawvideo", "pipe:1",
    ])
    last = max((i // 3 for i in range(0, len(pixels), 3)
                if pixels[i] > 200 and pixels[i+1] < 50 and pixels[i+2] > 200), default=-1)
    if last < 0:
        raise RuntimeError("Missing pre-roll marker in recorded WebM")
    skip = (last + 2) / 25 - 0.5
    align = ["-ss", f"{skip:.3f}"] if skip >= 0 else ["-itsoffset", f"{-skip:.3f}"]
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", *align, "-i", str(webm),
        "-ss", "0.5", "-t", "4.6", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-crf", "19", "-preset", "fast", "-movflags", "+faststart", str(mp4),
    ], check=True)
    duration = float(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "csv=p=0", str(mp4),
    ]))
    if abs(duration - 4.6) > 0.01:
        raise RuntimeError(f"Unexpected MP4 duration {duration}s")
    return duration


async def record(browser: Browser, url: str, skill: str, work: Path) -> None:
    context = await browser.new_context(
        viewport=SIZE, device_scale_factor=1, locale="zh-CN", reduced_motion="reduce",
        record_video_dir=work, record_video_size=SIZE,
    )
    failure = asyncio.get_running_loop().create_future()
    errors = warnings = 0

    def fail(message: str, warning: bool = False) -> None:
        nonlocal errors
        if not warning:
            errors += 1
        if not failure.done():
            failure.set_result(message)

    def console(message: ConsoleMessage) -> None:
        nonlocal warnings
        if message.type in ("error", "assert"):
            fail(message.text)
        elif message.type == "warning" or SHADER_WARNING.search(message.text):
            warnings += 1
            if SHADER_WARNING.search(message.text):
                fail(message.text, warning=True)

    try:
        page = await context.new_page()
        video = page.video
        page.on("console", console)
        page.on("pageerror", lambda error: fail(str(error)))
        page.on("crash", lambda _: fail("Chromium page crashed"))
        scene = asyncio.create_task(play(page, f"{url}/?vfxShowcase={skill}"))
        await asyncio.wait((scene, failure), return_when=asyncio.FIRST_COMPLETED)
        if failure.done():
            scene.cancel()
            await asyncio.gather(scene, return_exceptions=True)
        else:
            renderer = scene.result()
    finally:
        await context.close()

    counts = f"errors={errors} warnings={warnings}"
    if failure.done():
        raise RuntimeError(f"{skill} {counts} {failure.result()}")
    if not video:
        raise RuntimeError(f"{skill} produced no video")
    # Keep the last good capture intact until encoding and validation succeed.
    output = OUTPUT / f"{skill}.mp4"
    candidate = work / output.name
    duration = transcode(await video.path(), candidate)
    candidate.replace(output)
    print(f"{output} bytes={output.stat().st_size} duration={duration:.3f}s {counts} GPU={renderer}", flush=True)


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://localhost:4173")
    parser.add_argument("skill_id", choices=SKILLS, nargs="+", metavar="skill_id")
    args = parser.parse_args()
    base = urlsplit(args.url)
    if base.scheme not in ("http", "https") or not base.hostname or base.username or base.query or base.fragment:
        parser.error("--url must be an HTTP(S) deployment root")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as playwright:
        async with await playwright.chromium.launch(
            headless=True, args=["--use-gl=angle", "--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist"],
        ) as browser:
            for skill in args.skill_id:
                with tempfile.TemporaryDirectory(dir=OUTPUT) as work:
                    await record(browser, args.url.rstrip("/"), skill, Path(work))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        sys.exit(f"Recording failed: {error}")
