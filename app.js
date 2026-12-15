import createSuperTappetBros from "./super-tappet-bros.mjs";

const WIDTH = 256, HEIGHT = 240, STEP_MS = 1000 / 60;
const TITLE = 1, INTRO = 2, CELEBRATING = 4, THANKS = 8, COMPLETED = 16, TRANSITION = 64;
const START = 8, RING = 0x200, RATE = 44100, AUDIO_CHUNK = 1024;
const SAVE_KEY = "SuperTappetBros.garage.v1", SAVE_MAX = 65536;
const canvas = document.getElementById("game");
const context = canvas.getContext("2d", {alpha: false});
const picture = context.createImageData(WIDTH, HEIGHT);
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
let lastTime = null, accumulated = 0, baselinePads = true;
let focused = document.hasFocus(), lastSaved = "";
let audio = null, nextAudio = 0;
const audioSources = new Set();

function state() { return ready ? wasm._wb_state() : 0; }
function active() { return focused && !document.hidden; }
function finishing(flags) { return !!(flags & (CELEBRATING | THANKS | TRANSITION)); }

/* A read-only inspection point for browser tests; there is no alternate action or winning path. */
export function getState() {
    return {
        ready, flags: state(), frames, audio: audio ? audio.state : "locked",
        actors: ready ? [0, 1].map(p => ({x: wasm._wb_actor(p, 0), y: wasm._wb_actor(p, 1),
            holding: wasm._wb_actor(p, 2), carrier: wasm._wb_actor(p, 3), stand: wasm._wb_actor(p, 4)})) : []
    };
}

function paint() {
    if (!ready) return;
    const ptr = wasm._wb_pixels();
    // Any Wasm call may grow memory. Obtain the current heap only after that call.
    picture.data.set(wasm.HEAPU8.subarray(ptr, ptr + WIDTH * HEIGHT * 4));
    context.putImageData(picture, 0, 0);
}

function saveNow() {
    if (!ready) return false;
    try {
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

function stopAudio() {
    for (const source of audioSources) {
        try { source.stop(); } catch (_) { /* already finished */ }
    }
    audioSources.clear();
    nextAudio = 0;
    if (audio && audio.state === "running") audio.suspend().catch(() => {});
}

function fillAudio() {
    if (!ready || !active() || !audio || audio.state !== "running") return;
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
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    try {
        // Creation/resume happens in the existing key/touch gesture, without an extra HTML play button.
        if (!audio) audio = new Audio({sampleRate: RATE, latencyHint: "interactive"});
        if (audio.state === "suspended") audio.resume().then(fillAudio).catch(() => {});
        else fillAudio();
    } catch (_) { /* A browser without audio still presents the same game. */ }
}

function freshPress() {
    if (ready && active()) wasm._wb_key_pressed();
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
    if (!ready || (flags & (TITLE | INTRO)) || finishing(flags)) return;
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
    freshPress();
    shortcut(code);
}, {passive: false});

window.addEventListener("keyup", event => {
    keys.delete(event.code);
    blockedKeys.delete(event.code);
    if (shortcuts.has(event.code) || keyMaps.some(map => map.has(event.code))) event.preventDefault();
}, {passive: false});

function point(event) {
    const bounds = canvas.getBoundingClientRect();
    return {x: Math.floor((event.clientX - bounds.left) * WIDTH / bounds.width),
        y: Math.floor((event.clientY - bounds.top) * HEIGHT / bounds.height)};
}

// Unlike pointerdown, mousedown also reports a second button pressed while another mouse button is held.
// Every button can acknowledge dialogue; only the primary pointer below is a gameplay gesture or title Start.
window.addEventListener("mousedown", event => {
    if (event.sourceCapabilities?.firesTouchEvents) return;
    if (ready && active()) { unlockAudio(); freshPress(); }
});

window.addEventListener("pointerdown", event => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // Also suppress compatibility mouse presses for letterbox/extra touches. A release after a scene change
    // must never manufacture a new dialogue acknowledgement from a touch that began on the previous scene.
    if (event.pointerType !== "mouse") event.preventDefault();
    const old = pointers.get(event.pointerId);
    if (old && old.down) return;
    const xy = point(event);
    const entry = {id: event.pointerId, ...xy, pressX: xy.x, pressY: xy.y,
        down: true, shown: false, cancelled: !ready || !active(), slot: -1};
    pointers.set(event.pointerId, entry);
    if (!entry.cancelled) {
        unlockAudio();
        // Either dialogue also accepts a fresh third touch or a touch in the letterbox.
        freshPress();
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
    Object.assign(entry, point(event));
    event.preventDefault();
}, {passive: false});

window.addEventListener("pointerup", event => {
    const entry = pointers.get(event.pointerId);
    if (!entry) return;
    Object.assign(entry, point(event));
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
        if ((nextState & COMPLETED) && !(previousState & COMPLETED)) saveNow();
        previousState = nextState;
        if (frames % 300 === 0) saveNow();
    }
    paint();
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
window.addEventListener("resize", cancelPointers);

try {
    wasm = await createSuperTappetBros({locateFile: path => new URL(path, import.meta.url).href});
    if (!wasm._wb_init()) throw new Error("The Garage assets or game could not be initialized.");
    loadSaved();
    ready = true;
    previousState = state();
    paint();
    requestAnimationFrame(animate);
} catch (error) {
    // The exported page deliberately contains only the canvas. Diagnostics belong in the browser console.
    console.error("Super Tappet Bros:", error);
}
