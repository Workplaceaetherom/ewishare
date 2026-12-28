#!/usr/bin/env python3
"""eWiShare end-to-end test: TWO full browsers (host + guest) against the REAL server.

Covers: age gate, identity, film room creation, join with code, two-way chat,
file upload + server-enforced download toggle, film upload + watch (real mp4),
host blocking a guest, console-error watch, desktop + mobile screenshots.

Run:  python3 tests/e2e.py
Needs: pip install playwright && playwright install chromium
"""
import os
import socket
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright, expect

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = "/tmp/ew-e2e"
os.makedirs(OUT, exist_ok=True)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


PORT = free_port()
BASE = f"http://127.0.0.1:{PORT}"
errors = {"host": [], "guest": []}


def attach(page, tag):
    page.on("pageerror", lambda e: errors[tag].append(f"pageerror: {e}"))
    page.on("console", lambda m: errors[tag].append(f"console: {m.text}")
            if m.type == "error" else None)


def nav(page, pid):
    """Click a section button that is actually visible (rail on desktop, tabbar on mobile)."""
    btns = page.locator(f'[data-page="{pid}"]')
    for i in range(btns.count()):
        if btns.nth(i).is_visible():
            btns.nth(i).click()
            return True
    return False


def pass_gate(page, name):
    page.goto(BASE + "/", wait_until="domcontentloaded")
    expect(page.locator("#ageGate")).to_be_visible()
    page.locator("#ageCheck").check()
    page.locator("#gateGo").click()
    expect(page.locator("#ageGate")).to_be_hidden()
    page.locator("#nameInput").fill(name)


def js(page, expr):
    return page.evaluate(expr)


def main():
    server = subprocess.Popen(["node", "server.js", "--port", str(PORT)],
                              cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(BASE + "/api/health", timeout=1)
                break
            except Exception:
                time.sleep(0.15)
        else:
            raise RuntimeError("server did not start")

        txt = os.path.join(OUT, "hello.txt")
        with open(txt, "w") as f:
            f.write("exact bytes for download enforcement testing")
        mp4 = os.path.join(OUT, "clip.mp4")
        subprocess.run(["ffmpeg", "-y", "-f", "lavfi",
                        "-i", "testsrc=duration=3:size=320x240:rate=15",
                        "-pix_fmt", "yuv420p", mp4],
                       check=True, capture_output=True)

        with sync_playwright() as pw:
            browser = pw.chromium.launch()

            # ---------- HOST (desktop viewport) ----------
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 800})
            page_a = ctx_a.new_page()
            attach(page_a, "host")
            pass_gate(page_a, "Host Ada")

            page_a.locator('[data-kind="film"]').click()
            page_a.locator("#roomName").fill("Movie Night")
            page_a.locator("#createBtn").click()
            expect(page_a.locator("#roomPill")).to_be_visible()
            code = page_a.locator("#roomPillCode").inner_text().strip()
            if len(code) != 6:
                print("DEBUG pill html:", page_a.locator("#roomPill").inner_html())
                print("DEBUG text_content:", repr(page_a.locator("#roomPillCode").text_content()))
                print("DEBUG toasts:", page_a.locator("#toasts").inner_text())
                print("DEBUG createErr:", page_a.locator("#createErr").inner_text())
                print("DEBUG modeText:", page_a.locator("#modeText").inner_text())
                print("DEBUG host errors:", errors["host"][:8])
            print("room code:", code)
            assert len(code) == 6

            # ---------- GUEST (mobile viewport, touch) ----------
            ctx_b = browser.new_context(viewport={"width": 390, "height": 844},
                                        is_mobile=True, has_touch=True)
            page_b = ctx_b.new_page()
            attach(page_b, "guest")
            pass_gate(page_b, "Guest Ben")
            page_b.locator("#joinCode").fill(code)
            page_b.locator("#joinBtn").click()
            expect(page_b.locator("#roomPillCode")).to_have_text(code)

            # ---------- CHAT two ways ----------
            assert nav(page_b, "chat")
            page_b.locator("#chatInput").fill("hi from ben, joined from mobile")
            page_b.locator("#chatSend").click()
            assert nav(page_a, "chat")
            expect(page_a.locator("#chatLog")).to_contain_text("hi from ben", timeout=9000)
            page_a.locator("#chatInput").fill("welcome ben! - ada")
            page_a.locator("#chatSend").click()
            expect(page_b.locator("#chatLog")).to_contain_text("welcome ben", timeout=9000)
            print("chat two-way OK")

            # ---------- FILE upload + download enforcement ----------
            assert nav(page_a, "send")
            page_a.locator("#sendInput").set_input_files(txt)
            expect(page_a.locator("#sendList")).to_contain_text("hello.txt", timeout=20000)

            assert nav(page_b, "send")
            expect(page_b.locator("#sendList")).to_contain_text("hello.txt", timeout=9000)
            assert page_b.locator("#sendList a[download]").count() == 0, "no download button while OFF"

            file_id = js(page_b, """async () => {
                const r = await fetch('api/rooms/' + window.S.detail.room.id, {credentials:'include'});
                const d = await r.json();
                return d.files.find(f => f.name === 'hello.txt').id;
            }""")
            assert file_id
            dl_off = js(page_b, """async () =>
                (await fetch('api/files/""" + file_id + """?download=1', {credentials:'include'})).status""")
            assert dl_off == 403, f"download while OFF must 403, got {dl_off}"

            # host flips the toggle ON (click the visible switch label; the
            # checkbox input itself is visually hidden behind the knob)
            page_a.locator("#page-send label.switch").first.click()
            expect(page_a.locator("#toasts")).to_contain_text("ON", timeout=5000)

            # guest reloads the page, rejoins with the code, now gets download buttons
            page_b.evaluate("location.reload()")
            page_b.wait_for_load_state("domcontentloaded")
            page_b.locator("#joinCode").fill(code)
            page_b.locator("#joinBtn").click()
            expect(page_b.locator("#roomPillCode")).to_have_text(code, timeout=9000)
            assert nav(page_b, "send")
            expect(page_b.locator("#sendList a[download]")).to_have_count(1, timeout=9000)
            dl_on = js(page_b, """async () =>
                (await fetch('api/files/""" + file_id + """?download=1', {credentials:'include'})).status""")
            assert dl_on == 200, f"download while ON must 200, got {dl_on}"
            print("download toggle enforced server-side OK (403 off / 200 on)")

            # ---------- FILM upload + watch ----------
            assert nav(page_a, "film")
            page_a.locator("#filmInput").set_input_files(mp4)
            expect(page_a.locator("#filmList")).to_contain_text("clip.mp4", timeout=25000)
            expect(page_a.locator("#playerWrap")).to_be_visible()
            assert page_a.locator("#player").get_attribute("src")

            assert nav(page_b, "film")
            expect(page_b.locator("#filmList")).to_contain_text("clip.mp4", timeout=9000)
            page_b.locator('[data-act="watch"]').first.click()
            expect(page_b.locator("#playerWrap")).to_be_visible()
            duration = None
            for _ in range(10):
                time.sleep(0.5)
                duration = js(page_b, "document.getElementById('player').duration")
                if duration and duration == duration and duration > 0:
                    break
            assert duration and duration > 2.0, f"film duration {duration}"
            print(f"film hosts and streams OK (duration={duration:.2f}s)")

            # ---------- PEOPLE + BLOCK ----------
            assert nav(page_a, "people")
            expect(page_a.locator("#peopleContent")).to_contain_text("Guest Ben")
            page_a.locator('[data-act="member"][data-status="blocked"]').first.click()
            expect(page_a.locator("#toasts")).to_contain_text("Blocked", timeout=5000)
            rooms_after = js(page_b, """async () =>
                (await fetch('api/rooms', {credentials:'include'}).then(r => r.json())).length""")
            assert rooms_after == 0, f"blocked guest must lose the room, saw {rooms_after}"
            print("block works: guest lost the room")

            # ---------- screenshots (settle after each section switch so
            # fade-in animations complete before capture) ----------
            assert nav(page_a, "chat")
            time.sleep(0.6)
            page_a.screenshot(path=f"{OUT}/host-desktop-chat.png")
            assert nav(page_a, "rooms")
            time.sleep(0.6)
            page_a.screenshot(path=f"{OUT}/host-desktop-rooms.png")
            assert nav(page_b, "chat")
            time.sleep(0.6)
            page_b.screenshot(path=f"{OUT}/guest-mobile-chat.png")
            assert nav(page_b, "rooms")
            time.sleep(0.6)
            page_b.screenshot(path=f"{OUT}/guest-mobile-rooms.png")
            print("screenshots in", OUT)

            ctx_a.close()
            ctx_b.close()
            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)

    EXPECTED_403 = "Failed to load resource: the server responded with a status of 403"
    for tag, errs in errors.items():
        real = [e for e in errs if EXPECTED_403 not in e]
        if real:
            print(f"CONSOLE/PAGE ERRORS on {tag}:")
            for e in real:
                print("  -", e)
            sys.exit(1)
    print("E2E PASSED — no console errors, all flows green.")


if __name__ == "__main__":
    main()
