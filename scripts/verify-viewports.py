"""Exercise the production site in disposable, cold Chromium profiles. No game debug hooks."""

import argparse
import base64
import hashlib
import json
import re
import struct
import sys
import tempfile
from contextlib import contextmanager
from importlib.metadata import version
from io import BytesIO
from pathlib import Path
from urllib.parse import unquote, urlsplit

from PIL import Image
from playwright.sync_api import Error as BrowserError, sync_playwright


SCRATCH = Path(r"C:\Users\Administrator\.gemini\antigravity\brain\6f05f6db-9425-4648-9d94-723e3bfcf19c\scratch")
VIEWPORTS = {(1440, 810): (0, 0, 0, 0), (390, 844): (47, 0, 34, 0), (844, 390): (0, 47, 21, 47)}
PAGES = {"deploy": "出征", "startree": "星图", "forge": "熔炉", "spelllink": "法阵", "achievements": "纪事"}
OTHER_ARENAS = {"marsh": "沉钟腐沼", "foundry": "铸魂熔炉", "citadel": "蚀日王庭"}
DENIED = re.compile(r"/assets/(?:models/|fonts/|audio/|equipment/|icons/|portraits/|manifest\.json$)"
                    r"|\.ttf$|cutin_hero_\d+|hero[-_](?!4(?!\d))\d+", re.I)
GLOBAL = "() => '__DARK_SANCTUM__' in window || typeof __DARK_SANCTUM__ !== 'undefined'"
FALLBACK = re.compile(r"(?:asset|model|texture|mesh|glb).*(?:fallback|placeholder)|"
                      r"(?:fallback|placeholder).*(?:asset|model|texture|mesh|glb)|占位模型|资源回退", re.I)


class Trace:
    """Keep duplicate transfers and failed requests, including those without a response."""

    def __init__(self, session, base, viewport, log, fail):
        self.base = urlsplit(base)
        self.viewport, self.log, self.fail = viewport, log, fail
        self.pending = {}
        self.phase = "cold"
        session.on("Network.requestWillBeSent", self.start)
        session.on("Network.responseReceived", self.response)
        session.on("Network.requestServedFromCache", self.cached)
        session.on("Network.loadingFinished", self.finish)
        session.on("Network.loadingFailed", self.failed)
        session.send("Network.enable")
        session.send("Network.setCacheDisabled", {"cacheDisabled": True})
        session.send("Network.clearBrowserCache")

    def start(self, event):
        key = event["requestId"]
        if "redirectResponse" in event:
            self.response({"requestId": key, "response": event["redirectResponse"]})
            self.finish({"requestId": key, "encodedDataLength": event["redirectResponse"]["encodedDataLength"]})
        url = event["request"]["url"]
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https"):
            return  # data: and blob: URLs are local decodes, with no HTTP transfer.
        row = {"url": url, "status": 0, "bytes": 0, "viewport": self.viewport, "phase": self.phase}
        self.pending[key] = row
        self.log["requests" if self.phase == "cold" else "runtimeRequests"].append(row)
        path = unquote(parts.path)
        if (parts.scheme, parts.netloc) != (self.base.scheme, self.base.netloc) or not path.startswith(self.base.path):
            self.fail("outside deployment: " + url)
        if DENIED.search(path):
            self.fail("forbidden asset: " + url)

    def response(self, event):
        if row := self.pending.get(event["requestId"]):
            response = event["response"]
            row["status"] = int(response["status"])
            if not 200 <= row["status"] < 300:
                self.fail(f"HTTP {row['status']}: {row['url']}")
            elif response.get("mimeType") == "text/html" and "/assets/" in urlsplit(row["url"]).path:
                self.log["fallbackCount"] += 1
                self.fail("HTML fallback for asset: " + row["url"])
            if response.get("fromDiskCache") or response.get("fromServiceWorker") or response.get("fromPrefetchCache"):
                self.cached(event)

    def cached(self, event):
        if row := self.pending.get(event["requestId"]):
            row["fromCache"] = True
            if row["phase"] == "cold":
                self.fail("non-cold response: " + row["url"])

    def finish(self, event):
        if row := self.pending.pop(event["requestId"], None):
            row["bytes"] = int(event["encodedDataLength"])
            if not row["status"]:
                self.fail("no HTTP response: " + row["url"])

    def failed(self, event):
        if row := self.pending.pop(event["requestId"], None):
            row["failed"] = event["errorText"]
            self.fail(row["failed"] + ": " + row["url"])

    def close(self):
        for key in list(self.pending):
            self.failed({"requestId": key, "errorText": "unfinished request"})


# Inspect actual text nodes, including direct text on buttons with nested icons. Ignore
# clipped descendants outside scrollports and the browser's inert default "all 0s".
SCAN = r"""
({mobile, tutorial, combat, insets}) => {
  const errors = new Set(), fail = text => errors.add(text);
  const root = document.documentElement;
  const [top, right, bottom, left] = insets;
  const rect = el => el.getBoundingClientRect();
  const intersects = (a,b) => Math.min(a.right,b.right) > Math.max(a.left,b.left) &&
                             Math.min(a.bottom,b.bottom) > Math.max(a.top,b.top);
  const viewport = {left:0, top:0, right:innerWidth, bottom:innerHeight};
  function shown(el, box=rect(el)) {
    if (!el.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
        !box.width || !box.height || !intersects(box,viewport)) return false;
    for (let p=el.parentElement; p && p!==document.body; p=p.parentElement) {
      const s=getComputedStyle(p), b=rect(p);
      if ((s.overflowX!=='visible' && (b.right<=box.left || b.left>=box.right)) ||
          (s.overflowY!=='visible' && (b.bottom<=box.top || b.top>=box.bottom))) return false;
    }
    return true;
  }
  const name = el => (el.getAttribute('aria-label') || el.innerText || el.className || el.tagName)
    .toString().trim().replace(/\s+/g,' ').slice(0,42);
  const dot = String.fromCodePoint(183);
  if (document.documentElement.outerHTML.includes(dot)) fail('U+00B7 in DOM');
  const targets = 'button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=switch], [role=checkbox], [role=radio], [role=slider]';
  let buttons=0, texts=0, fallback=0;
  const skip = [...document.querySelectorAll(targets)].find(el =>
    (el.getAttribute('aria-label') || el.textContent).trim()==='跳过引导' && shown(el));
  if (root.scrollWidth > root.clientWidth+1 || document.body.scrollWidth > root.clientWidth+1)
    fail('horizontal overflow '+Math.max(root.scrollWidth,document.body.scrollWidth)+'/'+root.clientWidth);
  for (const el of document.body.querySelectorAll('*')) {
    if (!(el instanceof HTMLElement) || el.matches('script,style,template')) continue;
    if (typeof el.value==='string' && el.value.includes(dot)) fail('U+00B7 in form value');
    if (!shown(el)) continue;
    const s=getComputedStyle(el), b=rect(el);
    if (el.matches('.ds-image-retry,[data-fallback=true],.ds-asset-fallback') ||
        (el instanceof HTMLImageElement && (!el.complete || !el.naturalWidth))) {
      fallback++;
      fail('missing image or fallback: '+name(el));
    }
    if (el.clientWidth && el.scrollWidth>el.clientWidth+1 && /auto|scroll/.test(s.overflowX))
      fail('horizontal scroll in '+name(el)+' '+el.scrollWidth+'/'+el.clientWidth);
    if (el.matches(targets)) {
      buttons++;
      if ((mobile || el===skip) && (b.width<44 || b.height<44))
        fail('target '+name(el)+' '+b.width.toFixed(2)+'x'+b.height.toFixed(2));
      const durations = s.transitionDuration.split(',').map(parseFloat);
      const delays = s.transitionDelay.split(',').map(parseFloat);
      if (s.transitionProperty.split(',').some((p,i) => p.trim()==='all' &&
          (durations[i%durations.length]>0 || delays[i%delays.length]>0)))
        fail('transition on all properties: '+name(el));
    }
    const floor = el.closest('.ds-float-text') ? 11 : 13;
    const textSize = (px, sample) => {
      texts++;
      if (px<floor) fail('font '+px+'px < '+floor+'px: '+sample.trim().slice(0,30));
    };
    for (const n of el.childNodes) {
      if (n.nodeType!==Node.TEXT_NODE || !n.textContent.trim()) continue;
      const range=document.createRange();
      range.selectNodeContents(n);
      if ([...range.getClientRects()].some(r=>shown(el,r))) textSize(parseFloat(s.fontSize),n.textContent);
    }
    if (el.matches('input:not([type=range]):not([type=checkbox]):not([type=radio]),select,textarea') &&
        (el.value || el.placeholder)) textSize(parseFloat(s.fontSize),name(el));
    for (const pseudo of ['::before','::after']) {
      const style=getComputedStyle(el,pseudo), content=style.content;
      if (content.includes(dot)) fail('U+00B7 in generated text');
      if (/^["'].+["']$/.test(content) && style.display!=='none') textSize(parseFloat(style.fontSize),content);
    }
  }
  if (!buttons || !texts) fail('no controls or text on screen');
  let bar;
  if (tutorial) {
    if (!skip) fail('fresh tutorial skip missing');
    else {
      bar=skip.closest('.ds-tutorial,[data-tutorial],[role=status]') || skip.parentElement;
      if (!bar || !shown(bar) || bar.innerText.trim()==='跳过引导') fail('tutorial prompt missing');
      const b=rect(skip);
      if (b.left<left-1 || b.right>innerWidth-right+1 || b.top<top-1 || b.bottom>innerHeight-bottom+1)
        fail('skip outside safe area');
      if (skip.matches(':disabled,[aria-disabled=true]') ||
          !skip.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))) fail('skip blocked');
      for (const control of document.querySelectorAll('.ds-joystick,.ds-hud-blink,[data-key="sanctuary-action"],.ds-extraction')) {
        if (shown(control) && intersects(rect(bar),rect(control))) fail('tutorial overlaps '+control.className);
      }
    }
  }
  let field=null;
  if (combat) {
    const canvas=document.querySelector('#game-canvas') || document.querySelector('canvas');
    const hud=document.querySelector('.ds-battlefield');
    const blink=document.querySelector('.ds-hud-blink,[aria-label="闪现"]');
    if (!blink || !shown(blink)) fail('blink missing');
    if (!canvas || !shown(canvas) || !canvas.width || !canvas.height) fail('combat canvas unavailable');
    else {
      const c=rect(canvas), f=hud ? rect(hud) : c;
      const gl=canvas.getContext('webgl2');
      let y0=Math.max(c.top,f.top,top), y1=Math.min(c.bottom,f.bottom,innerHeight-bottom);
      const upper=document.querySelector('.ds-hud-top'), lower=document.querySelector('.ds-hud-bottom');
      if (upper && shown(upper)) y0=Math.max(y0,rect(upper).bottom);
      if (lower && shown(lower)) y1=Math.min(y1,rect(lower).top);
      if (!gl || gl.isContextLost()) fail('WebGL2 unavailable or lost');
      else {
        const scale=c.height/gl.drawingBufferHeight;
        const boxes=[gl.getParameter(gl.VIEWPORT)];
        if (gl.isEnabled(gl.SCISSOR_TEST)) boxes.push(gl.getParameter(gl.SCISSOR_BOX));
        for (const [x,y,w,h] of boxes) {
          y0=Math.max(y0,c.bottom-(y+h)*scale);
          y1=Math.min(y1,c.bottom-y*scale);
        }
      }
      field={x:f.left,y:y0,width:f.width,height:y1-y0};
      if (field.height<=0 || !field.width) fail('empty battlefield');
      if (innerWidth===844 && innerHeight===390 && field.height < 0.6*innerHeight)
        fail('net battlefield '+field.height+'px < '+(0.6*innerHeight)+'px');
    }
  }
  return {errors:[...errors],buttons,texts,field,fallback};
}
"""

SCROLL = """fraction => {
  let count=0;
  for (const el of document.querySelectorAll('body *')) {
    if (el.clientHeight && el.scrollHeight>el.clientHeight+1 &&
        /auto|scroll/.test(getComputedStyle(el).overflowY) && el.checkVisibility()) {
      el.scrollTo({top:(el.scrollHeight-el.clientHeight)*fraction,behavior:'instant'});
      count++;
    }
  }
  return count;
}"""

# Poll once per rendered frame. Software rendering can run far behind wall time.
# A JSHandle keeps counters across frames without adding a production debug global.
FLOATS = r"""({sample, minimum, needPair}) => {
  if (document.querySelector('.ds-upgrade-grid')) return 'upgrade';
  const clock=document.querySelector('.ds-hud-stats')?.textContent.match(/^(\d+):(\d+).*击杀\s*(\d+)/);
  const stick=document.querySelector('.ds-joystick:not([hidden])');
  if (!clock || !stick || document.querySelector('[role=dialog]'))
    throw Error('active combat clock or movement unavailable');
  sample.seconds=Number(clock[1])*60+Number(clock[2]);
  sample.kills=Number(clock[3]);
  sample.frames++;
  const boxes=[], damage=[], joystick=stick.getBoundingClientRect();
  function overlap(a,b) {
    const w=Math.min(a.right,b.right)-Math.max(a.left,b.left);
    const h=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
    return Math.max(0,w)*Math.max(0,h);
  }
  for (const el of document.querySelectorAll('.ds-float-text')) {
    const b=el.getBoundingClientRect();
    if (!el.textContent.trim() || !el.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
        !b.width || !b.height || b.right<=0 || b.bottom<=0 || b.x>=innerWidth || b.y>=innerHeight) continue;
    if (parseFloat(getComputedStyle(el).fontSize)<11) throw Error('floating text smaller than 11px');
    if (el.textContent.includes(String.fromCodePoint(183))) throw Error('U+00B7 in floating text');
    if (overlap(joystick,b)>0) throw Error('floating text overlaps joystick');
    for (const a of boxes) {
      sample.pairs++;
      sample.maxOverlapPx2=Math.max(sample.maxOverlapPx2,overlap(a,b));
      if (sample.maxOverlapPx2>0) throw Error('floating text overlap: '+sample.maxOverlapPx2+'px^2');
    }
    boxes.push(b);
    if (el.dataset.kind==='damage' && /\d/.test(el.textContent))
      damage.push({text:el.textContent, bounds:[b.left,b.top,b.right,b.bottom],
                   color:getComputedStyle(el).color.match(/\d+/g).slice(0,3).map(Number)});
  }
  sample.peak=Math.max(sample.peak,boxes.length);
  if (damage.length) sample.damageFrames++;
  const fresh=damage.some(label=>!sample.damage.includes(label.text));
  sample.damage=damage.map(label=>label.text);
  if (sample.seconds>=30) throw Error('insufficient live damage or simultaneous floating text after 30s');
  if (sample.seconds>=minimum && fresh && (!needPair || sample.pairs>0)) return damage;
  return false;
}"""


class Audit:
    def __init__(self, page, size, args, log, summary, reload_only=False):
        self.page, self.args, self.log, self.stats = page, args, log, summary
        self.width, self.height = size
        self.mobile = self.width < 900
        self.size = f"{self.width}x{self.height}"
        self.stage = "skip" if reload_only else "boot"
        self.session = page.context.new_cdp_session(page)
        self.trace = Trace(self.session, args.url, self.size, log, self.fail)
        if reload_only:
            self.trace.phase = "skip"
        self.insets = VIEWPORTS[size]
        page.set_default_timeout(6000)
        page.on("pageerror", lambda exc: self.fail("pageerror: " + str(exc)))
        page.on("crash", lambda _: self.fail("renderer crashed"))
        page.on("console", self.console)

    def fail(self, message):
        entry = self.stage + ": " + str(message)[:450]
        if entry not in self.stats["errors"]:
            self.stats["errors"].append(entry)

    def console(self, message):
        if FALLBACK.search(message.text):
            self.log["fallbackCount"] += 1
            self.fail("asset fallback: " + message.text)
        if message.type == "error" or re.search(r"\bfatal\b|WebGL.*context lost", message.text, re.I):
            self.fail("console: " + message.text)

    def button(self, name):
        return self.page.get_by_role("button", name=name, exact=True)

    def tab(self, name):
        return self.page.locator("nav").get_by_role("button", name=name, exact=True)

    def check_global(self):
        if self.page.evaluate(GLOBAL):
            self.fail("production debug global exposed")

    def settle(self):
        self.page.evaluate("""async () => {
          await document.fonts.ready;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const animations = document.getAnimations().filter(a => a instanceof CSSTransition);
          await Promise.race([Promise.allSettled(animations.map(a=>a.finished)),new Promise(r=>setTimeout(r,300))]);
        }""")
        self.page.wait_for_function("""() => [...document.images].every(i =>
          !i.checkVisibility() || (i.complete && (i.currentSrc || !i.dataset.asset)))""", timeout=10000)

    def scan(self, tutorial=False, combat=False):
        self.check_global()
        result = self.page.evaluate(SCAN, {"mobile": self.mobile, "tutorial": tutorial, "combat": combat,
                                           "insets": self.insets})
        for error in result["errors"]:
            self.fail(error)
        self.log["fallbackCount"] += result["fallback"]
        self.stats["scans"] += 1
        return result["field"]

    def screenshot(self, name, field=None, damage=None):
        filename = f"{name}_{self.size}.png"
        path = self.args.out_dir / filename
        if damage:
            # Capture the live surface immediately at DPR 1. The next frame can move
            # the label, so check the solid icon color near its measured position.
            data = base64.b64decode(self.session.send("Page.captureScreenshot", {"format": "png"})["data"])
            with Image.open(BytesIO(data)) as shot:
                for label in damage:
                    x0, y0, x1, y1 = label["bounds"]
                    region = shot.crop((x0-12, y0-20, x1+12, y1+20)).convert("RGB")
                    colors = region.getcolors(region.width * region.height)
                    if any(count >= 5 and color == tuple(label["color"]) for count, color in colors):
                        break
                else:
                    return False  # Keep sampling until a fresh hit survives capture.
            path.write_bytes(data)
        else:
            data = self.page.screenshot(path=path, full_page=False, type="png", scale="css", timeout=15000)
        if (not data.startswith(b"\x89PNG\r\n\x1a\n") or struct.unpack(">II", data[16:24]) !=
                (self.width, self.height) or path.stat().st_size != len(data)):
            self.fail("invalid screenshot: " + filename)
        else:
            self.stats["captures"].append(filename)
        # A live HUD can surround an entirely blank WebGL surface. Inspect only
        # the central playfield, away from the tutorial bar and edge controls.
        if field and field["height"] > 0 and field["width"] > 0:
            x, y, w, h = (field[k] for k in ("x", "y", "width", "height"))
            center = (round(x+w/3), round(y+h/3), round(x+2*w/3), round(y+2*h/3))
            with Image.open(BytesIO(data)) as shot:
                if all(low == high for low, high in shot.crop(center).getextrema()[:3]):
                    self.fail("blank battlefield center")
        return True

    def visit(self, name, tutorial=False, combat=False):
        self.stage = name
        self.settle()
        field = self.scan(tutorial, combat)
        self.screenshot(name, field)
        if not combat and self.page.evaluate(SCROLL, 0.5):
            try:
                for fraction, suffix in [(0.5, "middle"), (1, "end")]:
                    self.stage = name + "_" + suffix
                    self.page.evaluate(SCROLL, fraction)
                    self.settle()
                    self.scan(tutorial)
                    self.screenshot(self.stage)
            finally:
                self.page.evaluate(SCROLL, 0)
                self.stage = name
        return field

    def boot(self):
        if self.mobile:
            self.session.send("Emulation.setSafeAreaInsetsOverride",
                              {"insets": dict(zip(("top", "right", "bottom", "left"), self.insets))})
        self.page.goto(self.args.url, wait_until="domcontentloaded", timeout=30000)
        self.check_global()
        create = self.button("新建存档")
        deploy = self.tab("出征")
        create.or_(deploy).first.wait_for(timeout=15000)
        if create.is_visible():
            self.settle()
            self.scan()
            create.click()
            confirm = self.button("确认新建")
            confirm.or_(deploy).first.wait_for()
            if confirm.is_visible():
                self.settle()
                self.scan()
                confirm.click()
        deploy.wait_for(timeout=15000)
        self.settle()
        notice = self.page.locator('.ds-toast[role="status"]')
        if notice.is_visible():
            self.scan()
            notice.wait_for(state="hidden")
        self.page.wait_for_load_state("networkidle", timeout=15000)
        actual = self.page.evaluate("() => [innerWidth,innerHeight]")
        if actual != [self.width, self.height]:
            self.fail(f"wrong CSS viewport: {actual}")
        if self.trace.phase == "cold":
            cold = [r for r in self.log["requests"] if r["viewport"] == self.size]
            self.stats["coldBytes"] = sum(r["bytes"] for r in cold)
            if not self.stats["coldBytes"]:
                self.fail("missing cold-start transfer data")
            if not any(urlsplit(r["url"]).path.endswith("/assets/runtime/manifest.json") for r in cold):
                self.fail("runtime manifest not requested")
        self.trace.phase = "navigation"

    def persistence(self):
        self.stage = self.trace.phase = "skip"
        self.scan(tutorial=True)
        self.button("跳过引导").click()
        self.page.locator(".ds-tutorial").wait_for(state="hidden")
        self.button("跳过引导").wait_for(state="hidden")
        self.scan()
        self.stage = self.trace.phase = "reload"
        self.page.reload(wait_until="domcontentloaded", timeout=30000)
        self.tab("出征").wait_for(timeout=15000)
        self.page.wait_for_load_state("networkidle")
        self.settle()
        self.scan()
        if self.button("跳过引导").is_visible() or self.page.locator(".ds-tutorial").is_visible():
            self.fail("tutorial reappeared after reload")
        # Read only the isolated profile to distinguish a persisted skip from a missing overlay.
        saved = self.page.evaluate("""() => JSON.parse(localStorage.getItem('dark-sanctum-save-v2'))?.tutorial""")
        if not saved or saved.get("skipped") is not True or saved.get("active") is not False:
            self.fail("skip was not saved")
        self.stats["reloadChecked"] = True

    def clear_upgrade(self):
        dlg = self.page.get_by_role("dialog", name="升级选择", exact=True)
        cards = dlg.locator(".ds-upgrade-grid button:not(:disabled)")
        confirm = dlg.locator("button.ds-primary")
        for _ in range(3):
            if confirm.count() > 0 and confirm.first.is_visible():
                if confirm.first.is_disabled() and cards.count() > 0:
                    cards.first.click()
                    self.page.wait_for_timeout(80)
                if confirm.first.is_enabled():
                    confirm.first.click()
                    self.page.wait_for_timeout(150)
                else:
                    break
            else:
                break

    @contextmanager
    def joystick(self, field):
        self.clear_upgrade()
        x = round(field["x"] + field["width"] * 0.23)
        y = round(field["y"] + field["height"] * 0.70)
        stick = self.page.locator(".ds-joystick")
        if self.mobile:
            self.session.send("Input.dispatchTouchEvent", {
                "type": "touchStart", "touchPoints": [{"x": x, "y": y, "id": 1}]})
        else:
            self.page.mouse.move(x, y)
            self.page.mouse.down()
        try:
            stick.wait_for(timeout=2000)
            yield x, y
        finally:
            if self.mobile:
                self.session.send("Input.dispatchTouchEvent", {"type": "touchCancel", "touchPoints": []})
            else:
                self.page.mouse.up()
        stick.wait_for(state="hidden", timeout=2000)

    def controls(self, field):
        self.stage = "joystick"
        with self.joystick(field) as (x, y):
            self.scan(tutorial=True, combat=True)
            if self.mobile:
                blink = self.page.locator(".ds-hud-blink").bounding_box()
                if not blink:
                    raise ValueError("no visible blink target")
                self.session.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                    {"x": x, "y": y, "id": 1},
                    {"x": blink["x"] + blink["width"]/2, "y": blink["y"] + blink["height"]/2, "id": 2},
                ]})
                if not self.page.locator(".ds-joystick").is_visible():
                    self.fail("second touch released joystick")

    def active_combat(self, arena, field):
        self.stage = self.trace.phase = "combat_active" if arena == "crypt" else "arena_" + arena
        actual = self.page.evaluate("""() =>
          JSON.parse(localStorage.getItem('dark-sanctum-save-v2'))?.activeRaid?.arena""")
        if actual != arena or not field:
            raise ValueError(f"expected live {arena} battlefield, got {actual} {field}")
        sample = self.page.evaluate_handle("""() => ({
          frames:0, peak:0, pairs:0, damageFrames:0, maxOverlapPx2:0, damage:[]
        })""")
        probe = {"sample": sample, "minimum": 6 if arena == "crypt" else 3,
                 "needPair": arena == "crypt" and self.width in (1440, 390)}
        try:
            while True:
                with self.joystick(field) as (x, y):
                    # Stay outside the 8px dead zone and move diagonally past the axial pillars.
                    if self.mobile:
                        self.session.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                            {"x": x + 11, "y": y - 11, "id": 1}]})
                    else:
                        self.page.mouse.move(x + 11, y - 11)
                    result = self.page.wait_for_function(FLOATS, arg=probe, polling="raf", timeout=90000).json_value()
                    if result != "upgrade":
                        if self.screenshot(self.stage, field, result):
                            if arena == "crypt" and self.width == 1440:
                                for idx in range(1, 5):
                                    self.page.wait_for_timeout(220)
                                    self.page.screenshot(path=str(self.args.out_dir / f"combat_motion_{idx}_1440x810.png"))
                                    self.stats["captures"].append(f"combat_motion_{idx}_1440x810.png")
                            break
                        continue
                # A natural level-up freezes the clock and releases all input.
                self.clear_upgrade()
                self.button("暂停").wait_for()
        finally:
            stats = sample.json_value()
            sample.dispose()
            if arena == "crypt":
                self.stats["floatingText"] = stats
            else:
                self.stats.setdefault("arenas", {})[arena] = stats

    def depart(self):
        self.page.locator('footer [data-key="sanctuary-action"]').click()
        self.button("暂停").wait_for(timeout=20000)
        self.page.locator(".ds-battlefield").wait_for()
        self.page.wait_for_load_state("networkidle", timeout=15000)

    def switch_arena(self, arena, name):
        self.stage = self.trace.phase = "switch_" + arena
        pause = self.page.locator(".ds-hud-pause")
        for attempt in range(4):
            self.clear_upgrade()
            dlg = self.page.locator(".ds-dialog-layer [role=dialog]")
            if dlg.count() > 0 and dlg.first.is_visible():
                label = dlg.first.get_attribute("aria-label") or ""
                if label == "升级选择":
                    self.clear_upgrade()
                    continue
                if label == "战斗暂停":
                    break
                self.fail(f"unexpected dialog before pause: {label}")
            try:
                pause.click(timeout=2000)
                break
            except BrowserError:
                if attempt == 3:
                    raise
                self.page.wait_for_timeout(150)
        abandon = self.button("放弃本局")
        if abandon.count() == 0 or not abandon.first.is_visible():
            self.button("设置").click()
            abandon.wait_for(state="visible", timeout=3000)
        abandon.click()
        self.button("确认放弃").click()
        self.button("返回圣所").click()
        picker = self.page.get_by_role("group", name="选择战场", exact=True)
        picker.get_by_role("button", name=name, exact=True).click()
        picker.get_by_role("button", name=name, exact=True, pressed=True).wait_for()
        self.depart()
        self.active_combat(arena, self.scan(combat=True))

    def lifecycle(self):
        self.stage = "reduced motion"
        self.page.emulate_media(reduced_motion="reduce")
        self.settle()
        if not self.page.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"):
            self.fail("media emulation failed")
        self.scan()
        self.stage = "focus/visibility"
        # Chromium's headless shell keeps all pages visible and focused. Exercise
        # the application's lifecycle listeners with matching state, never touching
        # system volume or leaving test globals or document overrides behind.
        events = self.page.evaluate("""async () => {
          const events=[];
          const record=e=>events.push(e.type==='visibilitychange'?document.visibilityState:e.type);
          const types=['blur','focus','visibilitychange'];
          for (const type of types) window.addEventListener(type,record);
          try {
            Object.defineProperties(document,{
              hasFocus:{configurable:true,value:()=>false},
              hidden:{configurable:true,value:true},
              visibilityState:{configurable:true,value:'hidden'}
            });
            window.dispatchEvent(new FocusEvent('blur'));
            document.dispatchEvent(new Event('visibilitychange',{bubbles:true}));
            await new Promise(r=>setTimeout(r,200));
          } finally {
            delete document.hasFocus;
            delete document.hidden;
            delete document.visibilityState;
            document.dispatchEvent(new Event('visibilitychange',{bubbles:true}));
            window.dispatchEvent(new FocusEvent('focus'));
            for (const type of types) window.removeEventListener(type,record);
          }
          return events;
        }""")
        self.page.wait_for_timeout(200)
        self.stats["lifecycle"] = {"events": events, "simulated": True}
        for before, after in [("blur", "focus"), ("hidden", "visible")]:
            if before not in events or after not in events[events.index(before)+1:]:
                self.fail(f"missing {before}/{after} pair")
        self.scan()

    def exercise(self):
        self.visit("sanctuary_deploy", tutorial=True)
        for key, label in list(PAGES.items())[1:]:
            self.stage = key
            self.tab(label).click()
            self.page.locator('nav [aria-current="page"]').filter(has_text=label).wait_for()
            self.visit("sanctuary_" + key)
        self.tab("出征").click()
        self.page.locator('nav [aria-current="page"]').filter(has_text="出征").wait_for()
        self.stage = self.trace.phase = "combat"
        self.depart()
        pause = self.page.locator(".ds-hud-pause")
        field = self.visit("combat", tutorial=True, combat=True)
        if field:
            self.stats["netHeight"] = field["height"]
        self.active_combat("crypt", field)
        self.clear_upgrade()
        try:
            self.controls(field)
        except (BrowserError, ValueError) as error:
            self.fail(str(error))
        self.stage = "pause"
        for attempt in range(4):
            self.clear_upgrade()
            dlg = self.page.locator(".ds-dialog-layer [role=dialog]")
            if dlg.count() > 0 and dlg.first.is_visible():
                label = dlg.first.get_attribute("aria-label") or ""
                if label == "升级选择":
                    self.clear_upgrade()
                    continue
                if label == "战斗暂停":
                    break
                self.fail(f"unexpected dialog before pause: {label}")
            try:
                pause.click(timeout=2000)
                break
            except BrowserError:
                if attempt == 3:
                    raise
                self.page.wait_for_timeout(150)
        # Portrait hides the heading but keeps the same accessible dialog name.
        dialog = self.page.get_by_role("dialog", name="战斗暂停", exact=True)
        dialog.wait_for()
        self.visit("pause", tutorial=True)
        skip = dialog.get_by_role("button", name="跳过引导", exact=True)
        skip.click()
        skip.wait_for(state="hidden")
        dialog.wait_for()
        self.page.locator('[data-key="resume"]').click()
        pause.wait_for()
        if self.button("跳过引导").is_visible():
            self.fail("tutorial still visible after skipping from pause")
        if not self.mobile:
            for arena, name in OTHER_ARENAS.items():
                self.switch_arena(arena, name)
        self.lifecycle()


def run_profile(browser_type, size, args, log, summary, reload_only=False):
    width, height = size
    with tempfile.TemporaryDirectory(prefix="dark-sanctum-qa-") as user_dir:
        context = browser_type.launch_persistent_context(
            user_dir, headless=True, locale="zh-CN",
            viewport={"width": width, "height": height}, device_scale_factor=1,
            is_mobile=width < 900, has_touch=width < 900, service_workers="block",
            args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
        )
        try:
            log["versions"]["chromium"] = context.browser.version
            page = context.pages[0] if context.pages else context.new_page()
            audit = Audit(page, size, args, log, summary, reload_only)
            try:
                audit.boot()
                if reload_only:
                    audit.persistence()
                else:
                    audit.exercise()
            except (BrowserError, ValueError, OSError) as error:
                audit.fail(error)
                if not page.is_closed():
                    audit.check_global()
                    audit.screenshot("failure_" + ("reload" if reload_only else "flow"))
            finally:
                if not page.is_closed():
                    try:
                        page.wait_for_load_state("networkidle", timeout=6000)
                        audit.check_global()
                    except BrowserError as error:
                        audit.fail(error)
                audit.trace.close()
        finally:
            context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:4173")
    parser.add_argument("--out-dir", type=Path, default=SCRATCH / "screenshots")
    parser.add_argument("--network-log", type=Path, default=SCRATCH / "cold_start_network.json")
    args = parser.parse_args()
    base = urlsplit(args.url)
    if base.scheme not in ("http", "https") or not base.hostname or base.username is not None or base.query or base.fragment:
        parser.error("--url must be an HTTP(S) deployment root")
    args.url = args.url.removesuffix("index.html").rstrip("/") + "/"
    args.out_dir.mkdir(parents=True, exist_ok=True)
    args.network_log.parent.mkdir(parents=True, exist_ok=True)
    versions = {"python": sys.version.split()[0], "playwright": version("playwright"),
                "scriptSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
    log = {"baseUrl": args.url, "versions": versions, "fallbackCount": 0, "requests": [], "runtimeRequests": []}
    summaries = {}
    errors = []
    try:
        with sync_playwright() as playwright:
            for size, insets in VIEWPORTS.items():
                label = "%dx%d" % size
                summary = summaries[label] = {"insets": insets, "scans": 0, "captures": [], "errors": []}
                try:
                    run_profile(playwright.chromium, size, args, log, summary)
                    if size == (1440, 810) and f"sanctuary_deploy_{label}.png" in summary["captures"]:
                        run_profile(playwright.chromium, size, args, log, summary, reload_only=True)
                except Exception as error:
                    summary["errors"].append(f"{type(error).__name__}: {error}"[:450])
                required = ["sanctuary_deploy", "combat", "combat_active"]
                if size == (1440, 810):
                    required += ["sanctuary_" + key for key in list(PAGES)[1:]] + ["pause"]
                    required += ["arena_" + key for key in OTHER_ARENAS]
                    if not summary.get("reloadChecked"):
                        summary["errors"].append("reload not verified")
                missing = [name for name in required if f"{name}_{label}.png" not in summary["captures"]]
                if missing:
                    summary["errors"].append("missing captures: " + ", ".join(missing))
                if "lifecycle" not in summary or "floatingText" not in summary:
                    summary["errors"].append("combat/lifecycle checks incomplete")
                errors.extend(f"{label} {e}" for e in summary["errors"])
    except Exception as error:
        errors.append(f"{type(error).__name__}: {error}")
    if len(summaries) != len(VIEWPORTS):
        errors.append("missing viewport")
    log["downloadedBytes"] = sum(r["bytes"] for r in log["requests"])
    if not log["downloadedBytes"]:
        errors.append("no cold-start bytes")
    log["viewports"] = summaries
    log["ok"] = not errors
    args.network_log.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
    results = {key: {**value, "captures": len(value["captures"]), "errors": len(value["errors"])}
               for key, value in summaries.items()}
    print(json.dumps({"ok": not errors, "versions": versions, "viewports": results,
                      "coldRequests": len(log["requests"]), "downloadedBytes": log["downloadedBytes"],
                      "networkLog": str(args.network_log), "errors": len(errors), "firstErrors": errors[:5]},
                     ensure_ascii=False))
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
