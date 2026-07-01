# PuzzleCam

**A hand-gesture photo-booth puzzle — no mouse, no keyboard, just your hands.**

PuzzleCam uses your webcam and MediaPipe's hand-tracking AI to let you frame a shot with both hands, capture a classic B&W photobooth photo, and then solve the scrambled puzzle using pinch gestures — all in the browser, with no server, no installs, and no account.

---

## Live demo

Open `index.html` from a local server (see [Running locally](#running-locally) below). Works entirely offline after the first load.

---

## Features

| Feature | Detail |
|---|---|
| **Hand gestures** | Frame, capture, drag, and save — entirely hands-free |
| **Photobooth effect** | Real-time B&W conversion with film grain and contrast boost |
| **Slide puzzle** | 3×3 scrambled tile puzzle with snap-to-grid and displacement animation |
| **Countdown timer** | Animated 3-second countdown before capture |
| **Scoring system** | Score starts at 1000, falls with time, rises with each piece placed |
| **Sound effects** | Web Audio API synthesis — shutter click, piece snap, solved fanfare, shatter |
| **Shatter animation** | Solved puzzles explode into fragments before saving |
| **Photo strip** | Up to 3 solved puzzles saved as a downloadable contact-sheet PNG |
| **Session stats** | Best time, high score, and puzzles solved — tracked per session |
| **Zero dependencies** | No bundler, no server, one `<script type="module">` tag |

---

## Gestures

### In tracking mode (before capture)

| Gesture | Action |
|---|---|
| Show **2 hands** | Their index fingertips define the frame corners |
| **Pinch both hands** and hold | Triggers the 3-second countdown |

### In puzzle mode (after capture)

| Gesture | Action |
|---|---|
| **Pinch** near a tile | Pick up the tile |
| **Move** while pinching | Drag the tile |
| **Release** pinch | Drop tile — snaps if near correct cell |
| **Fist** (hold ~½ second) | If solved → shatter + save to strip. If not solved → reset puzzle |

---

## Running locally

PuzzleCam uses ES modules and `getUserMedia`, both of which require a real HTTP origin (not `file://`).

### Option A — Python (built-in, no install)

```bash
cd puzzlecam
python3 -m http.server 8080
# then open http://localhost:8080
```

### Option B — Node.js / npx

```bash
npx serve puzzlecam
# or
npx http-server puzzlecam -p 8080
```

### Option C — VS Code Live Server extension

Install the **Live Server** extension, right-click `index.html` → **Open with Live Server**.

### Option D — Any static host

Upload the three files (`index.html`, `style.css`, `main.js`) to Netlify Drop, GitHub Pages, Vercel, or any static host. No build step required.

> **HTTPS required in production.** `getUserMedia` only works on `localhost` or HTTPS origins. Most static hosts enforce HTTPS automatically.

---

## Browser support

| Browser | Status |
|---|---|
| Chrome / Edge 90+ | ✅ Full support (GPU delegate) |
| Firefox 100+ | ✅ Works (falls back to CPU delegate) |
| Safari 15.4+ | ✅ Works on macOS/iOS |
| Mobile Chrome (Android) | ✅ Use `facingMode: "user"` (front camera) |

MediaPipe downloads ~10 MB of WASM + model on first load. Subsequent loads use the browser cache.

---

## File structure

```
puzzlecam/
├── index.html    — Shell: DOM, HUD, gallery sidebar
├── style.css     — All styling (design tokens, layout, animations)
└── main.js       — All logic (ES module, no bundler needed)
```

### `main.js` architecture

The file is divided into clearly labelled sections:

```
1.  Constants & Config        — CFG object, HAND_CONNECTIONS
2.  DOM refs                  — All getElementById calls in one place
3.  Audio engine              — Web Audio API tone synthesis
4.  State                     — appState, puzzle, drag, shatter, scoring, gallery
5.  Scoring & timer           — startPuzzleTimer, updateTimer, recordSolveStats
6.  Gallery & photo strip     — addToGallery, downloadPhotoStrip, resetEverything
7.  Puzzle engine             — capture, slice, scramble, drag, snap, displace
8.  Shatter animation         — startShatter, updateAndDrawShatter, finishShatter
9.  Rendering helpers         — drawVideoFrame, drawBoardAndPieces, drawHandSkeleton
10. Gesture detection         — isPinching, isFist, computeHandFrame
11. Main render loop          — processResults, renderLoop
12. Initialization            — initWebcam, initHandLandmarker, boot
13. UI event wiring           — button listeners, AudioContext unlock
```

---

## How it works — step by step

### 1. Boot

`boot()` calls `initWebcam()` (getUserMedia, 1280×720) then `initHandLandmarker()` (MediaPipe Tasks Vision, GPU → CPU fallback). On success the loading overlay fades out and `renderLoop()` starts.

### 2. Render loop

Every animation frame:
1. Draw the mirrored webcam feed to `<canvas>`.
2. Call `handLandmarker.detectForVideo()` on the same frame timestamp.
3. Pass the `result.landmarks` array to `processResults()`.

### 3. Tracking state

With 2 hands visible, their index-finger tips define a rectangular frame. The region inside is rendered B&W + grain in real time. When both hands pinch and hold for `FREEZE_HOLD_MS` (250 ms), the 3-second countdown begins.

### 4. Countdown

A countdown number overlays the framed region. At zero, `finishCountdownAndCapture()` fires: crops the video frame to the box, applies the photobooth effect, slices it into a 3×3 grid, shuffles the tiles within the board, and switches to puzzle mode.

### 5. Puzzle mode

Each frame, hand landmarks are mapped to canvas pixels (mirrored X to match the flipped video). `isPinching()` checks thumb-tip to index-tip distance (normalised, threshold 0.055). On pinch-start, `findNearestPiece()` picks the closest tile within 75% of its dimension. While pinching, the tile follows the index tip. On release, `isNearOwnCell()` snaps it if within 45% of the tile's minimum dimension of the correct slot; otherwise `displaceCellOccupant()` bounces whatever was there to a free cell with a cubic-eased animation.

### 6. Solve detection

After every drop, `reconcilePlacedState()` checks all tiles. All placed → solved. The board border turns green, a success fanfare plays, and the HUD prompts the user to fist.

### 7. Fist save

A fist held for 12 consecutive frames triggers `handleFistReset()`. If solved, `startShatter()` breaks the solved image into a 6×6 grid of fragments that fly outward with gravity and fade. When the animation ends, `addToGallery()` saves a thumbnail and the score to the sidebar.

### 8. Audio

All sounds are synthesised with the Web Audio API — no audio files needed. `playTone(freq, dur, type, volume, delay)` creates an OscillatorNode → GainNode chain with an exponential ramp to silence. The AudioContext is unlocked on the user's first pointer event (required by browser autoplay policy).

---

## Scoring formula

```
score = BASE(1000) - TIME_PENALTY(5) × elapsed_seconds + PLACE_BONUS(20) × pieces_placed
```

Score is floored at 0. A perfect solve in under 10 seconds yields roughly 1100 points.

---

## Configuration

All tunable values live in the `CFG` constant at the top of `main.js`:

```js
const CFG = Object.freeze({
  PINCH_THRESHOLD:       0.055,  // lower = harder to trigger
  FRAME_PADDING:         28,     // px padding around two-hand frame
  FREEZE_HOLD_MS:        250,    // pinch hold time before countdown
  COUNTDOWN_SECONDS:     3,
  FIST_HOLD_FRAMES:      12,     // frames to hold fist
  SNAP_DISTANCE_RATIO:   0.45,   // snap tolerance as fraction of tile
  GRID:                  3,      // change to 4 for a 4×4 puzzle
  STRIP_MAX_PHOTOS:      3,
  SHATTER_COLS:          6,
  SHATTER_ROWS:          6,
  SHATTER_DURATION_MS:   850,
  SCORE_BASE:            1000,
  SCORE_TIME_PENALTY:    5,
  SCORE_PLACE_BONUS:     20,
  // ...
});
```

---

## Known limitations

- **Lighting** — MediaPipe hand detection works best in good, even light. Avoid strong backlighting.
- **Background** — A plain background improves tracking confidence.
- **Two hands required** — Framing only works with both hands visible. One hand is enough for dragging puzzle pieces.
- **Session only** — Scores and gallery entries are in-memory; refreshing the page resets everything. Adding `localStorage` persistence is a one-line change if you want it.
- **GPU delegate** — On some Firefox versions the GPU delegate fails silently; the code automatically retries with CPU.

---

## Privacy

All processing is 100% local. The webcam feed never leaves your device. No analytics, no tracking, no data sent anywhere.

---

## Credits

- **[MediaPipe Tasks Vision](https://developers.google.com/mediapipe/solutions/vision/hand_landmarker)** — Hand landmark detection
- **[IBM Plex Mono](https://fonts.google.com/specimen/IBM+Plex+Mono)** + **[Inter](https://fonts.google.com/specimen/Inter)** — Typography

---

## License

MIT — do whatever you want with it.
