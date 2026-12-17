import createSuperTappetBros from "./super-tappet-bros.mjs";

const WIDTH = 256, HEIGHT = 240, STEP_MS = 1000 / 60;
const TITLE = 1, INTRO = 2, CELEBRATING = 4, THANKS = 8, COMPLETED = 16, TRANSITION = 64;
const DRIVE = 128, DELIVERED = 256, RACE = 512, MUSIC_WON = 1024, DUNKIN_DELIVERED = 2048;
const ON_ROAD = DRIVE | RACE;
const OPENED_KEY = "SuperTappetBros.opened.v1";
const MUSIC_KEY = "SuperTappetBros.music.v1";
const DRIVE_KEY = "SuperTappetBros.drive.v1";
const DUNKIN_KEY = "SuperTappetBros.dunkin.v1";
const START = 8, RING = 0x200, RATE = 44100, AUDIO_CHUNK = 1024;
const SAVE_KEY = "SuperTappetBros.garage.v1", SAVE_MAX = 65536;
const canvas = document.getElementById("game");
const keys = new Set(), pulses = new Set(), blockedKeys = new Set();
const pointers = new Map(), slots = [null, null], padHistory = new Map();
const keyMaps = [
    new Map([["ArrowLeft", 64], ["ArrowRight", 128], ["ArrowUp", 16], ["ArrowDown", 32],
        ["KeyX", 1], ["Space", 1], ["KeyZ", 2], ["KeyC", 2], ["Enter", START],
        ["NumpadEnter", START], ["KeyQ", RING]]),
    new Map([["KeyA", 64], ["KeyD", 128], ["KeyW", 16], ["KeyS", 32],
        ["KeyG", 1], ["KeyF", 2], ["KeyR", RING]])
];
const shortcuts = new Set(["Tab", "Backspace", "Escape", "F2", "F5", "F9", "KeyM"]);
let wasm = null, ready = false, frames = 0, previousState = 0;
let repair = false, layoutChanged = true, gutterFade = 0;
let lastTime = null, accumulated = 0, baselinePads = true;
let focused = document.hasFocus(), lastSaved = "";
let audio = null, nextAudio = 0, radio = null, station = 0;
const audioSources = new Set();

function state() { return ready ? wasm._wb_state() : 0; }
function active() { return focused && !document.hidden; }
function finishing(flags) { return !!(flags & (CELEBRATING | THANKS | TRANSITION)); }

/* A read-only inspection point for browser tests; there is no alternate action or winning path. */
export function getState() {
    const flags = state();
    const drive = flags & DRIVE ? Object.fromEntries(
        ["phase", "tick", "phaseTick", "brake", "station", "passenger", "paused", "soup", "dunkin", "brakeUsed",
            "sponsored", "rewinding", "look"]
            .map((name, i) => [name, wasm._wb_drive_state(i)])) : null;
    const race = flags & RACE ? Object.fromEntries(
        ["phase", "tick", "phaseTick", "place", "speed", "position", "paused", "traced", "drawing", "lines", "x"]
            .map((name, i) => [name, wasm._wb_drive_state(i)])) : null;
    return {
        ready, flags, drive, race, frames, audio: audio ? audio.state : "locked",
        actors: ready ? [0, 1].map(p => ({x: wasm._wb_actor(p, 0), y: wasm._wb_actor(p, 1),
            holding: wasm._wb_actor(p, 2), carrier: wasm._wb_actor(p, 3), stand: wasm._wb_actor(p, 4)})) : []
    };
}

function savedFlag(key) {
    try { return localStorage.getItem(key) === "1"; }
    catch (_) { return false; }
}

function saveNow() {
    if (!ready) return false;
    try {
        // Keep the existing binary repair save compatible with older pages.
        if (state() & DELIVERED) localStorage.setItem(DRIVE_KEY, "1");
        if (state() & MUSIC_WON) localStorage.setItem(MUSIC_KEY, "1");
        if (state() & DUNKIN_DELIVERED) localStorage.setItem(DUNKIN_KEY, "1");
        const length = wasm._wb_save();
        if (!length || length > SAVE_MAX) return false;
        const ptr = wasm._wb_save_buffer();
        const bytes = wasm.HEAPU8.subarray(ptr, ptr + length);
        let binary = "";
        for (let at = 0; at < length; at += 0x8000)
            binary += String.fromCharCode(...bytes.subarray(at, Math.min(length, at + 0x8000)));
        const encoded = btoa(binary);
        if (encoded !== lastSaved) {
            localStorage.setItem(SAVE_KEY, encoded);
            lastSaved = encoded;
        }
        return true;
    } catch (_) {
        // Storage may be unavailable in a private/embedded browser. The game still runs normally.
        return false;
    }
}

function loadSaved() {
    if (!wasm) return false;
    try {
        const encoded = localStorage.getItem(SAVE_KEY);
        if (!encoded) return false;
        const binary = atob(encoded);
        if (!binary.length || binary.length > SAVE_MAX) return false;
        const ptr = wasm._wb_save_buffer();
        const heap = wasm.HEAPU8;
        for (let i = 0; i < binary.length; i++) heap[ptr + i] = binary.charCodeAt(i);
        if (wasm._wb_load(binary.length) !== 0) return false;
        lastSaved = encoded;
        return true;
    } catch (_) { return false; }
}

// Live streams use a single media element. Browser autoplay rules require
// a gesture, and an unavailable station must never block the game or effects.
function syncRadio(next, gesture = false) {
    if (!radio) return;
    if (next !== station) {
        radio.pause();
        station = next;
        if (!next) {
            radio.removeAttribute("src");
            radio.load();
            return;
        }
        radio.src = wasm.UTF8ToString(next);
    } else if (!gesture || !radio.paused || !next) return;
    radio.play().catch(() => {});
}

// Decode the bundled WERS recording once. Only the current scene can start
// playback, even if decoding finishes after an exit or a pause.
let recording = null, decoding = false, wers = null, offset = 0, started = 0;
function syncWers(racing) {
    const play = racing && active() && audio && audio.state === "running" && !wasm._wb_drive_state(6);
    if (!play) {
        if (wers) {
            offset = (offset + audio.currentTime - started) % recording.duration;
            wers.stop();
            wers = null;
        }
        if (!racing) offset = 0;
        return;
    }
    if (wers) return;
    if (!recording) {
        if (!decoding) {
            decoding = true;
            audio.decodeAudioData(wasm.FS.readFile("/music/wers.mp3").buffer)
                .then(buffer => { recording = buffer; })
                .catch(error => console.warn("WERS playback unavailable", error));
        }
        return;
    }
    wers = audio.createBufferSource();
    wers.buffer = recording;
    wers.loop = true;
    const volume = audio.createGain();
    volume.gain.value = 0.55;
    wers.connect(volume).connect(audio.destination);
    started = audio.currentTime;
    wers.start(0, offset);
}

function stopAudio() {
    syncRadio(0);
    for (const source of audioSources) {
        try { source.stop(); } catch (_) { /* already finished */ }
    }
    audioSources.clear();
    nextAudio = 0;
    if (audio && audio.state === "running") audio.suspend().catch(() => {});
}

function fillAudio() {
    if (!ready || !active() || !audio || audio.state !== "running" || (state() & RACE)) return;
    const now = audio.currentTime;
    if (nextAudio < now) nextAudio = now + 0.006;
    while (nextAudio < now + 0.05) {
        const ptr = wasm._wb_audio(AUDIO_CHUNK);
        const buffer = audio.createBuffer(1, AUDIO_CHUNK, RATE);
        buffer.getChannelData(0).set(wasm.HEAPF32.subarray(ptr >>> 2, (ptr >>> 2) + AUDIO_CHUNK));
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        audioSources.add(source);
        source.onended = () => { audioSources.delete(source); source.disconnect(); };
        source.start(nextAudio);
        nextAudio += AUDIO_CHUNK / RATE;
    }
}

function unlockAudio() {
    if (!ready || !active()) return;
    if (!radio && window.Audio) {
        radio = new Audio();
        radio.volume = 0.36;
    }
    syncRadio(wasm._radio_url(), true);
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    try {
        // Creation/resume happens in the existing key/touch gesture, without an extra HTML play button.
        if (!audio) audio = new Context({sampleRate: RATE, latencyHint: "interactive"});
        if (audio.state === "suspended") audio.resume().then(fillAudio).catch(() => {});
        else fillAudio();
    } catch (_) { /* A browser without audio still presents the same game. */ }
}

function freshPress(ch = 0) {
    if (ready && active()) wasm._wb_key_pressed(ch);
}

function cancelPointers() {
    if (ready) wasm._wb_cancel_input();
    // Keep each old physical ID in the map until its release. It can never be adopted into a free slot.
    for (const entry of pointers.values()) {
        entry.cancelled = true;
        if (!entry.down) pointers.delete(entry.id);
    }
    for (let k = 0; k < slots.length; k++) {
        if (slots[k]) slots[k].cancelled = true;
        slots[k] = null;
    }
}

function interrupted() {
    saveNow();
    for (const code of keys) blockedKeys.add(code);
    keys.clear(); pulses.clear();
    cancelPointers();
    baselinePads = true;
    lastTime = null; accumulated = 0;
    stopAudio();
}

function shortcut(code) {
    const flags = state();
    if (!ready || (flags & (TITLE | INTRO | ON_ROAD)) || finishing(flags)) return;
    if (code === "Tab") wasm._wb_action(1);
    else if (code === "Backspace") wasm._wb_action(2);
    else if (code === "F2") wasm._wb_action(3);
    else if (code === "Escape") {
        if (flags & INTRO) wasm._wb_action(4);
        else cancelPointers();
    } else if (code === "KeyM") wasm._wb_action(5);
    else if (code === "F5") saveNow();
    else if (code === "F9") { cancelPointers(); loadSaved(); }
}

window.addEventListener("keydown", event => {
    const code = event.code;
    if (event.ctrlKey || event.metaKey || event.altKey) {
        if (!event.repeat) freshPress();
        return; // Leave the browser's own modified shortcuts available.
    }
    if (shortcuts.has(code) || keyMaps.some(map => map.has(code))) event.preventDefault();
    if (!ready || !active()) { blockedKeys.add(code); return; }
    if (blockedKeys.has(code) || event.repeat || keys.has(code)) return;
    keys.add(code); pulses.add(code);
    unlockAudio();
    freshPress(code === "Escape" ? 27 : code === "Backspace" ? 8 : event.key.length === 1 ? event.key.toUpperCase().charCodeAt(0) : 0);
    shortcut(code);
}, {passive: false});

window.addEventListener("keyup", event => {
    keys.delete(event.code);
    blockedKeys.delete(event.code);
    if (shortcuts.has(event.code) || keyMaps.some(map => map.has(event.code))) event.preventDefault();
}, {passive: false});

function paint(flags) {
    const showPanel = !(flags & (TITLE | ON_ROAD));
    if (showPanel !== repair || layoutChanged) {
        repair = showPanel;
        layoutChanged = false;
        document.body.classList.toggle("repair", repair);
        const bounds = canvas.getBoundingClientRect();
        const normal = canvas.width * HEIGHT / WIDTH;
        // Keep both quarter and eighth positions on whole backing pixels.
        const height = repair ? Math.max(normal, 8 * Math.round(canvas.width * bounds.height / bounds.width / 8)) : normal;
        if (height !== canvas.height) canvas.height = height;
    }
    const black = wasm._wb_paint(canvas.height);
    if (black !== gutterFade) {
        gutterFade = black;
        document.body.style.setProperty("--shade", `rgba(0, 0, 0, ${black / 256})`);
    }
}

function point(event, entry) {
    const bounds = canvas.getBoundingClientRect();
    const scale = bounds.width / WIDTH;
    const x = Math.floor((event.clientX - bounds.left) / scale);
    const dy = event.clientY - bounds.top;
    // Dialogue accepts an acknowledgement anywhere, including the gaps between bands.
    if (!repair || (previousState & INTRO) || finishing(previousState))
        return {x, y: Math.floor(dy * HEIGHT / bounds.height)};

    // Invert the same rounded backing layout as garage_origin(). A drag keeps its original
    // coordinate system even when it crosses the extended spokes or enters the shop.
    const band = entry?.band ?? (dy >= bounds.height * 0.75);
    const pixels = canvas.width / WIDTH;
    const origin = (canvas.height - HEIGHT * pixels) * (band ? 0.875 : 0.25);
    let y = Math.floor((dy * canvas.height / bounds.height - origin) / pixels);
    if (!entry && (x < 0 || x >= WIDTH || (band ? y < 180 || y >= HEIGHT : y < 0 || y >= 120))) return null;
    // On a very tall display the icons can be above row zero in an avatar's coordinates.
    // Keep the full displacement while held and clamp in-viewport releases for the host.
    if (dy >= 0 && dy < bounds.height && !(band && y < 0 && event.type === "pointermove"))
        y = Math.max(0, Math.min(HEIGHT - 1, y));
    return {x, y, band};
}

// Unlike pointerdown, mousedown also reports a second button pressed while another mouse button is held.
// Every button can acknowledge dialogue; only the primary pointer below is a gameplay gesture or title Start.
window.addEventListener("mousedown", event => {
    if (event.sourceCapabilities?.firesTouchEvents) return;
    if (ready && active() && !(state() & ON_ROAD)) { unlockAudio(); freshPress(); }
});

window.addEventListener("pointerdown", event => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // Also suppress compatibility mouse presses for letterbox/extra touches. A release after a scene change
    // must never manufacture a new dialogue acknowledgement from a touch that began on the previous scene.
    if (event.pointerType !== "mouse") event.preventDefault();
    const old = pointers.get(event.pointerId);
    if (old && old.down) return;
    const xy = point(event);
    if (!xy) return;
    const entry = {id: event.pointerId, ...xy, pressX: xy.x, pressY: xy.y,
        down: true, shown: false, cancelled: !ready || !active(), slot: -1};
    pointers.set(event.pointerId, entry);
    if (!entry.cancelled) {
        unlockAudio();
        // Either dialogue also accepts a fresh third touch or a touch in the letterbox.
        if (!(state() & ON_ROAD)) freshPress();
        entry.slot = slots.findIndex(slot => slot === null);
        if (entry.slot >= 0) slots[entry.slot] = entry;
    }
    if (event.target === canvas) {
        canvas.focus({preventScroll: true});
        try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* pointer already released */ }
        event.preventDefault();
    }
}, {passive: false});

window.addEventListener("pointermove", event => {
    const entry = pointers.get(event.pointerId);
    if (!entry || !entry.down) return;
    Object.assign(entry, point(event, entry));
    event.preventDefault();
}, {passive: false});

window.addEventListener("pointerup", event => {
    const entry = pointers.get(event.pointerId);
    if (!entry) return;
    Object.assign(entry, point(event, entry));
    entry.down = false;
    if (entry.cancelled || entry.slot < 0) pointers.delete(event.pointerId);
    event.preventDefault();
}, {passive: false});

function pointerCancelled(event) {
    const entry = pointers.get(event.pointerId);
    if (!entry || !entry.down) return; // Normal release also ends capture; it is not a cancellation.
    cancelPointers();
    entry.down = false;
    pointers.delete(event.pointerId);
}
window.addEventListener("pointercancel", pointerCancelled);
canvas.addEventListener("lostpointercapture", pointerCancelled);
canvas.addEventListener("contextmenu", event => event.preventDefault());

function pointerFrame() {
    return slots.map(entry => {
        if (!entry || entry.cancelled) return {down: 0, x: 0, y: 0};
        if (!entry.shown) {
            entry.shown = true;
            return {down: 1, x: entry.pressX, y: entry.pressY};
        }
        return {down: +entry.down, x: entry.x, y: entry.y};
    });
}

function releasePointers(sample) {
    for (let k = 0; k < slots.length; k++) {
        const entry = slots[k];
        if (!entry || sample[k].down) continue;
        if (pointers.get(entry.id) === entry) pointers.delete(entry.id);
        slots[k] = null;
    }
}

function gamepads() {
    const result = [0, 0], connected = new Set();
    const available = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of available) {
        if (!pad || !pad.connected) continue;
        connected.add(pad.index);
        const pressed = new Set();
        pad.buttons.forEach((button, i) => { if (button.pressed) pressed.add(i); });
        let history = padHistory.get(pad.index);
        const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0;
        if (!history || baselinePads) {
            history = {previous: pressed, blocked: new Set(pressed),
                blockX: Math.abs(ax) >= 0.5, blockY: Math.abs(ay) >= 0.5};
            padHistory.set(pad.index, history);
        }
        for (const button of history.blocked) if (!pressed.has(button)) history.blocked.delete(button);
        if (Math.abs(ax) < 0.5) history.blockX = false;
        if (Math.abs(ay) < 0.5) history.blockY = false;
        for (const button of pressed) if (!history.previous.has(button) && !history.blocked.has(button)) {
            freshPress(); unlockAudio(); break;
        }
        history.previous = pressed;
        if (pad.index > 1) continue;
        const held = button => pressed.has(button) && !history.blocked.has(button);
        let value = 0;
        if (held(0)) value |= 1;
        if (held(1) || held(2)) value |= 2;
        if (held(9)) value |= START;
        if (held(4) || held(5)) value |= RING;
        if (held(12) || (!history.blockY && ay < -0.5)) value |= 16;
        if (held(13) || (!history.blockY && ay > 0.5)) value |= 32;
        if (held(14) || (!history.blockX && ax < -0.5)) value |= 64;
        if (held(15) || (!history.blockX && ax > 0.5)) value |= 128;
        result[pad.index] = value;
    }
    for (const index of padHistory.keys()) if (!connected.has(index)) padHistory.delete(index);
    baselinePads = false;
    return result;
}

function keyboard(player) {
    let mask = 0;
    for (const [code, bit] of keyMaps[player])
        if (!blockedKeys.has(code) && (keys.has(code) || pulses.has(code))) mask |= bit;
    return mask;
}

function animate(time) {
    requestAnimationFrame(animate);
    if (!ready || !active()) { lastTime = null; accumulated = 0; return; }
    if (lastTime === null) lastTime = time;
    accumulated += Math.min(Math.max(time - lastTime, 0), 8 * STEP_MS);
    lastTime = time;
    const pads = gamepads();
    let count = 0;
    while (accumulated + 0.0001 >= STEP_MS && count++ < 8) {
        const f = pointerFrame();
        wasm._wb_frame(f[0].down, f[0].x, f[0].y, f[1].down, f[1].x, f[1].y,
            keyboard(0) | pads[0], keyboard(1) | pads[1]);
        releasePointers(f);
        pulses.clear();
        frames++;
        accumulated -= STEP_MS;
        const nextState = state();
        // A title selection belongs to the title even if the pointer is
        // still down on the first frame of the replay (and vice versa).
        if ((nextState ^ previousState) & ON_ROAD) cancelPointers();
        if (nextState & ~previousState & (COMPLETED | DELIVERED | MUSIC_WON | DUNKIN_DELIVERED)) saveNow();
        previousState = nextState;
        if (frames % 300 === 0) saveNow();
    }
    if (count) paint(previousState);
    syncRadio(wasm._radio_url());
    syncWers(state() & RACE);
    fillAudio();
}

window.addEventListener("blur", () => { focused = false; interrupted(); });
window.addEventListener("focus", () => {
    focused = true; baselinePads = true; lastTime = null;
    if (!document.hidden && audio) audio.resume().then(fillAudio).catch(() => {});
});
document.addEventListener("visibilitychange", () => {
    if (document.hidden) interrupted();
    else {
        focused = document.hasFocus(); baselinePads = true; lastTime = null;
        if (active() && audio) audio.resume().then(fillAudio).catch(() => {});
    }
});
window.addEventListener("pagehide", interrupted);
// A resize changes the picture-to-pointer transform; an old held gesture must not commit at stale coordinates.
window.addEventListener("resize", () => { layoutChanged = true; cancelPointers(); });

try {
    wasm = await createSuperTappetBros({canvas, locateFile: path => new URL(path, import.meta.url).href});
    if (!wasm._wb_init()) throw new Error("The Garage assets or game could not be initialized.");
    const restored = loadSaved();
    const opened = savedFlag(OPENED_KEY);
    if (!wasm._wb_start(+savedFlag(DRIVE_KEY), +savedFlag(MUSIC_KEY), +savedFlag(DUNKIN_KEY), +(opened || restored)))
        throw new Error("Drivin' with Dunkin' could not be initialized.");
    ready = true;
    previousState = state();
    paint(previousState);
    // Mark the first frame immediately, even if the player quits before the first autosave.
    if (!opened) {
        try { localStorage.setItem(OPENED_KEY, "1"); }
        catch (_) { /* Storage may be disabled. Keep the game playable. */ }
    }
    requestAnimationFrame(animate);
} catch (error) {
    // The exported page deliberately contains only the canvas. Diagnostics belong in the browser console.
    console.error("Super Tappet Bros:", error);
}
