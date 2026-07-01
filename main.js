/**
 * PuzzleCam v2.0 — Hand-gesture photo-booth puzzle
 *
 * Architecture:
 *   1. Constants & Config
 *   2. MediaPipe landmarks
 *   3. DOM refs
 *   4. Audio engine (Web Audio API)
 *   5. State management (appState, puzzle, gallery, drag, shatter, scoring)
 *   6. Gallery & photo-strip logic
 *   7. Puzzle engine (capture → scramble → drag → solve)
 *   8. Shatter animation
 *   9. Scoring & timer
 *  10. Rendering helpers (canvas draw calls)
 *  11. Gesture detection (pinch, fist)
 *  12. Main render loop
 *  13. Initialization (webcam + MediaPipe)
 *  14. UI event wiring
 */

import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

/* ═══════════════════════════════════════════════
   1. CONSTANTS & CONFIG
   ═══════════════════════════════════════════════ */

const LM = Object.freeze({
  WRIST: 0,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_TIP: 8,
  MIDDLE_TIP: 12,
  RING_TIP: 16,
  PINKY_TIP: 20,
  MIDDLE_MCP: 9,
  RING_MCP: 13,
  PINKY_MCP: 17,
});

const CFG = Object.freeze({
  PINCH_THRESHOLD:     0.055,  // normalised distance for pinch detection
  FRAME_PADDING:       28,     // px padding around two-hand frame
  FREEZE_HOLD_MS:      250,    // hold pinch this long to trigger countdown
  COUNTDOWN_SECONDS:   3,
  FIST_HOLD_FRAMES:    12,     // frames fist must be held
  SNAP_DISTANCE_RATIO: 0.45,   // fraction of tileMin for snap tolerance
  GRID:                3,      // NxN puzzle grid
  LOAD_TIMEOUT_MS:     20000,
  FRAME_GRACE_MS:      450,    // show last frame box for this long
  STRIP_MAX_PHOTOS:    3,
  SHATTER_COLS:        6,
  SHATTER_ROWS:        6,
  SHATTER_DURATION_MS: 850,
  DISPLACE_ANIM_MS:    220,
  PHOTOBOOTH_CONTRAST: 1.3,
  PHOTOBOOTH_BRIGHTNESS: 10,
  PHOTOBOOTH_NOISE:    15,
  // Scoring: base score minus time penalty per second
  SCORE_BASE:          1000,
  SCORE_TIME_PENALTY:  5,      // points lost per second
  SCORE_PLACE_BONUS:   20,     // points per piece placed correctly
});

const HAND_CONNECTIONS = [
  [0,1],[1,2],[2,3],[3,4],
  [0,5],[5,6],[6,7],[7,8],
  [5,9],[9,10],[10,11],[11,12],
  [9,13],[13,14],[14,15],[15,16],
  [13,17],[17,18],[18,19],[19,20],
  [0,17],
];

/* ═══════════════════════════════════════════════
   2. DOM REFS
   ═══════════════════════════════════════════════ */

const videoEl         = document.getElementById("webcam");
const canvas          = document.getElementById("sceneCanvas");
const ctx             = canvas.getContext("2d", { willReadFrequently: true });

const statusDot       = document.getElementById("statusDot");
const statusText      = document.getElementById("statusText");
const loadingOverlay  = document.getElementById("loadingOverlay");
const loaderText      = document.getElementById("loaderText");
const loaderRetry     = document.getElementById("loaderRetry");
const errorBanner     = document.getElementById("errorBanner");
const progressBadge   = document.getElementById("progressBadge");
const progressText    = document.getElementById("progressText");
const timerText       = document.getElementById("timerText");
const scoreBadge      = document.getElementById("scoreBadge");
const scoreValue      = document.getElementById("scoreValue");

const galleryStrip    = document.getElementById("galleryStrip");
const galleryEmpty    = document.getElementById("galleryEmpty");
const galleryCount    = document.getElementById("galleryCount");
const downloadStripBtn= document.getElementById("downloadStripBtn");
const resetAllBtn     = document.getElementById("resetAllBtn");
const stripCompleteMsg= document.getElementById("stripCompleteMsg");

const bestTimeEl      = document.getElementById("bestTime");
const highScoreEl     = document.getElementById("highScore");
const solvedCountEl   = document.getElementById("solvedCount");

/* ═══════════════════════════════════════════════
   3. AUDIO ENGINE  (Web Audio API — no files needed)
   ═══════════════════════════════════════════════ */

let _audioCtx = null;

function getAudioCtx() {
  if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return _audioCtx;
}

/**
 * Play a simple synthesised tone.
 * @param {number} freq    - Hz
 * @param {number} dur     - seconds
 * @param {'sine'|'square'|'sawtooth'|'triangle'} type
 * @param {number} volume  - 0..1
 * @param {number} delay   - seconds before starting
 */
function playTone(freq, dur = 0.1, type = 'sine', volume = 0.18, delay = 0) {
  try {
    const ac = getAudioCtx();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.type = type;
    osc.frequency.setValueAtTime(freq, ac.currentTime + delay);
    gain.gain.setValueAtTime(volume, ac.currentTime + delay);
    gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + delay + dur);
    osc.start(ac.currentTime + delay);
    osc.stop(ac.currentTime + delay + dur);
  } catch {
    // AudioContext blocked (user hasn't interacted yet) — silently ignore
  }
}

const Sounds = {
  snap()    { playTone(880, 0.06, 'sine',     0.2);  playTone(1320, 0.06, 'sine', 0.12, 0.05); },
  pinch()   { playTone(440, 0.08, 'triangle', 0.12); },
  fist()    { playTone(200, 0.15, 'sawtooth', 0.15); },
  countdown(n) { playTone(n === 0 ? 660 : 440, 0.12, 'sine', 0.25); },
  capture() {
    // shutter "click"
    playTone(800, 0.03, 'square', 0.3);
    playTone(400, 0.06, 'square', 0.2, 0.03);
  },
  solved()  {
    // ascending arpeggio
    [523, 659, 784, 1047].forEach((f, i) => playTone(f, 0.18, 'sine', 0.22, i * 0.08));
  },
  save()    {
    [392, 494, 587].forEach((f, i) => playTone(f, 0.12, 'triangle', 0.2, i * 0.07));
  },
  shatter() {
    // noise burst via rapid random tones
    for (let i = 0; i < 6; i++) {
      playTone(100 + Math.random() * 300, 0.08, 'sawtooth', 0.08, i * 0.02);
    }
  },
};

/* ═══════════════════════════════════════════════
   4. STATE
   ═══════════════════════════════════════════════ */

/** @type {'tracking'|'countdown'|'puzzle'|'shattering'} */
let appState = "tracking";

// ── Puzzle state ──
const puzzle = {
  boardBox:            null,  // { x, y, width, height }
  pieces:              [],
  solved:              false,
  tileW:               0,
  tileH:               0,
  fullPhotoboothCanvas: null,
};

// ── Drag state ──
const drag = {
  activeHand: null,   // 'A' | 'B' | null
  piece:      null,
  offsetX:    0,
  offsetY:    0,
};

// ── Gesture gate state ──
const freezeGate      = { holding: false, since: 0 };
const lastSeenFrame   = { box: null, at: 0 };
const countdown       = { active: false, startedAt: 0 };
let fistHoldCounter   = 0;

// ── Shatter ──
const shatter = {
  active:        false,
  startedAt:     0,
  fragments:     [],
  pendingCanvas: null,
};

// ── Scoring ──
const scoring = {
  currentScore:   0,
  puzzleStartedAt: 0,  // performance.now() when puzzle state begins
  elapsedSeconds: 0,
  // Persistent session stats
  bestTimeSec:    Infinity,
  highScore:      0,
  solvedCount:    0,
};

// ── Gallery ──
const galleryEntries = [];

/* ═══════════════════════════════════════════════
   5. SCORING & TIMER
   ═══════════════════════════════════════════════ */

function startPuzzleTimer() {
  scoring.puzzleStartedAt = performance.now();
  scoring.currentScore = CFG.SCORE_BASE;
  scoring.elapsedSeconds = 0;
  scoreBadge.classList.add("visible");
  scoreValue.textContent = scoring.currentScore;
}

function updateTimer() {
  if (appState !== "puzzle") return;
  scoring.elapsedSeconds = (performance.now() - scoring.puzzleStartedAt) / 1000;
  const placedCount = puzzle.pieces.filter(p => p.placed).length;
  // Score = base − time_penalty*sec + place_bonus*placed_pieces
  scoring.currentScore = Math.max(
    0,
    Math.round(
      CFG.SCORE_BASE
      - scoring.elapsedSeconds * CFG.SCORE_TIME_PENALTY
      + placedCount * CFG.SCORE_PLACE_BONUS
    )
  );
  scoreValue.textContent = scoring.currentScore;
  const m = Math.floor(scoring.elapsedSeconds / 60);
  const s = Math.floor(scoring.elapsedSeconds % 60);
  timerText.textContent = `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function recordSolveStats() {
  const sec = scoring.elapsedSeconds;
  scoring.solvedCount++;
  if (sec < scoring.bestTimeSec) scoring.bestTimeSec = sec;
  if (scoring.currentScore > scoring.highScore) scoring.highScore = scoring.currentScore;

  const m = Math.floor(scoring.bestTimeSec / 60);
  const s = Math.floor(scoring.bestTimeSec % 60);
  bestTimeEl.textContent  = `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  highScoreEl.textContent = scoring.highScore;
  solvedCountEl.textContent = scoring.solvedCount;
}

/* ═══════════════════════════════════════════════
   6. GALLERY & PHOTO STRIP
   ═══════════════════════════════════════════════ */

function addToGallery(snapshotCanvas, score) {
  if (galleryEntries.length >= CFG.STRIP_MAX_PHOTOS) return;
  galleryEntries.push({ canvas: snapshotCanvas, time: Date.now(), score });
  renderGalleryThumb(snapshotCanvas, galleryEntries.length, score);
  galleryCount.textContent = `${galleryEntries.length} / ${CFG.STRIP_MAX_PHOTOS}`;
  if (galleryEmpty) galleryEmpty.style.display = "none";
  if (galleryEntries.length >= CFG.STRIP_MAX_PHOTOS) showStripComplete();
  updateStripDownloadAvailability();
}

function isStripFull() {
  return galleryEntries.length >= CFG.STRIP_MAX_PHOTOS;
}

function showStripComplete() {
  stripCompleteMsg?.classList.add("visible");
}

function hideStripComplete() {
  stripCompleteMsg?.classList.remove("visible");
}

function updateStripDownloadAvailability() {
  if (downloadStripBtn) downloadStripBtn.disabled = galleryEntries.length === 0;
}

function renderGalleryThumb(snapshotCanvas, index, score) {
  const THUMB_W = 192;

  const print = document.createElement("div");
  print.className = "print";
  print.setAttribute("role", "listitem");
  print.setAttribute("aria-label", `Foto ${index}`);

  const thumbCanvas = document.createElement("canvas");
  const scale = THUMB_W / snapshotCanvas.width;
  thumbCanvas.width  = THUMB_W;
  thumbCanvas.height = Math.round(snapshotCanvas.height * scale);
  thumbCanvas.getContext("2d").drawImage(
    snapshotCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height
  );

  const meta = document.createElement("div");
  meta.className = "print-meta";

  const label = document.createElement("span");
  label.className = "print-label";
  label.textContent = `#${String(index).padStart(2, "0")}`;

  const scoreLabel = document.createElement("span");
  scoreLabel.className = "print-score";
  scoreLabel.textContent = `${score}pts`;

  meta.appendChild(label);
  meta.appendChild(scoreLabel);
  print.appendChild(thumbCanvas);
  print.appendChild(meta);
  galleryStrip.insertBefore(print, galleryStrip.firstChild);
}

const STRIP_BORDER = 24;
const STRIP_GAP    = 16;

function downloadPhotoStrip() {
  if (galleryEntries.length === 0) return;
  const entries   = galleryEntries;
  const targetW   = entries[0].canvas.width;
  const scaledH   = entries.map(e => Math.round(e.canvas.height * (targetW / e.canvas.width)));
  const totalH    = STRIP_BORDER * 2 + scaledH.reduce((s,h) => s + h, 0) + STRIP_GAP * (entries.length - 1);
  const totalW    = targetW + STRIP_BORDER * 2;

  const stripCanvas = document.createElement("canvas");
  stripCanvas.width  = totalW;
  stripCanvas.height = totalH;
  const sCtx = stripCanvas.getContext("2d");

  sCtx.fillStyle = "#ffffff";
  sCtx.fillRect(0, 0, totalW, totalH);

  let cursorY = STRIP_BORDER;
  entries.forEach((entry, i) => {
    const h = scaledH[i];
    sCtx.drawImage(entry.canvas, STRIP_BORDER, cursorY, targetW, h);
    cursorY += h + STRIP_GAP;
  });

  stripCanvas.toBlob(blob => {
    if (!blob) return;
    const url  = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href     = url;
    link.download = `puzzlecam_${Date.now()}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, "image/png");
}

function resetEverything() {
  galleryEntries.length = 0;
  galleryStrip.innerHTML = "";
  galleryCount.textContent = `0 / ${CFG.STRIP_MAX_PHOTOS}`;
  if (galleryEmpty) {
    galleryEmpty.style.display = "block";
    galleryStrip.appendChild(galleryEmpty);
  }
  hideStripComplete();
  updateStripDownloadAvailability();
  resetPuzzleOnly();
  set_status("reiniciado");
}

/* ═══════════════════════════════════════════════
   7. PUZZLE ENGINE
   ═══════════════════════════════════════════════ */

function resetPuzzleOnly() {
  puzzle.boardBox             = null;
  puzzle.pieces               = [];
  puzzle.solved               = false;
  puzzle.fullPhotoboothCanvas = null;
  appState                    = "tracking";
  countdown.active            = false;
  drag.activeHand             = null;
  drag.piece                  = null;
  shatter.active              = false;
  shatter.fragments           = [];
  shatter.pendingCanvas       = null;
  fistHoldCounter             = 0;
  lastSeenFrame.box           = null;
  lastSeenFrame.at            = 0;
  scoreBadge.classList.remove("visible");
  updateProgressBadge();
}

/** Begin the countdown phase, locking in the boardBox */
function startCountdown(frameBox) {
  puzzle.boardBox  = { ...frameBox };
  appState         = "countdown";
  countdown.active = true;
  countdown.startedAt = performance.now();
  Sounds.countdown(CFG.COUNTDOWN_SECONDS);
}

/** Draw the countdown overlay inside the captured box */
function drawCountdownOverlay(box) {
  const elapsed   = (performance.now() - countdown.startedAt) / 1000;
  const remaining = CFG.COUNTDOWN_SECONDS - elapsed;

  if (remaining <= 0) {
    finishCountdownAndCapture(box);
    return;
  }

  const prevN = Math.ceil((CFG.COUNTDOWN_SECONDS - (elapsed - 1/60)) );
  const n     = Math.ceil(remaining);
  if (n !== prevN && n > 0) Sounds.countdown(n);

  applyBWInsideBox(box);

  ctx.save();
  // Yellow border
  ctx.strokeStyle = "#f5c518";
  ctx.lineWidth   = 3;
  ctx.strokeRect(box.x, box.y, box.width, box.height);

  // Dim overlay
  ctx.fillStyle = "rgba(10,10,8,0.4)";
  ctx.fillRect(box.x, box.y, box.width, box.height);

  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const fontSize = Math.max(48, Math.min(box.width, box.height) * 0.38);

  // Countdown ring
  const progress = 1 - (remaining % 1);
  ctx.strokeStyle = "rgba(245,197,24,0.35)";
  ctx.lineWidth   = 6;
  ctx.beginPath();
  ctx.arc(cx, cy, fontSize * 0.72, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
  ctx.stroke();

  // Number
  ctx.font          = `${fontSize}px 'IBM Plex Mono', monospace`;
  ctx.fillStyle     = "#f5c518";
  ctx.textAlign     = "center";
  ctx.textBaseline  = "middle";
  ctx.fillText(String(n), cx, cy);
  ctx.restore();

  set_status(`capturando en ${n}…`);
}

/** Gaussian random noise for film-grain photobooth effect */
function gaussianNoise(std) {
  const u1 = Math.random() || 1e-6;
  const u2 = Math.random();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2) * std;
}

/** Apply B&W + grain photobooth effect to an ImageData in-place */
function applyPhotoboothEffect(imageData) {
  const d = imageData.data;
  for (let i = 0; i < d.length; i += 4) {
    const gray = 0.299 * d[i] + 0.587 * d[i+1] + 0.114 * d[i+2];
    let v = gray * CFG.PHOTOBOOTH_CONTRAST + CFG.PHOTOBOOTH_BRIGHTNESS;
    v += gaussianNoise(CFG.PHOTOBOOTH_NOISE);
    d[i] = d[i+1] = d[i+2] = Math.max(0, Math.min(255, v));
  }
  return imageData;
}

/** Fisher-Yates shuffle */
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Called when countdown reaches zero: capture, slice, scramble */
function finishCountdownAndCapture(box) {
  countdown.active = false;
  Sounds.capture();

  // 1. Draw mirrored frame from the live video
  const mirroredFrame = document.createElement("canvas");
  mirroredFrame.width  = canvas.width;
  mirroredFrame.height = canvas.height;
  const mCtx = mirroredFrame.getContext("2d");
  mCtx.save();
  mCtx.translate(mirroredFrame.width, 0);
  mCtx.scale(-1, 1);
  mCtx.drawImage(videoEl, 0, 0, mirroredFrame.width, mirroredFrame.height);
  mCtx.restore();

  // 2. Crop to the framed box
  const cropCanvas = document.createElement("canvas");
  cropCanvas.width  = Math.max(1, Math.round(box.width));
  cropCanvas.height = Math.max(1, Math.round(box.height));
  const cCtx = cropCanvas.getContext("2d");
  cCtx.drawImage(mirroredFrame, box.x, box.y, box.width, box.height,
                                0, 0, cropCanvas.width, cropCanvas.height);

  // 3. Apply photobooth effect
  const imgData = cCtx.getImageData(0, 0, cropCanvas.width, cropCanvas.height);
  applyPhotoboothEffect(imgData);
  cCtx.putImageData(imgData, 0, 0);
  puzzle.fullPhotoboothCanvas = cropCanvas;

  // 4. Slice into GRID×GRID tiles
  const GRID   = CFG.GRID;
  const tileW  = Math.floor(cropCanvas.width / GRID);
  const tileH  = Math.floor(cropCanvas.height / GRID);
  const pieces = [];

  for (let row = 0; row < GRID; row++) {
    for (let col = 0; col < GRID; col++) {
      const sx = col * tileW;
      const sy = row * tileH;
      const w  = col === GRID - 1 ? cropCanvas.width  - sx : tileW;
      const h  = row === GRID - 1 ? cropCanvas.height - sy : tileH;

      const pc  = document.createElement("canvas");
      pc.width  = w;
      pc.height = h;
      pc.getContext("2d").drawImage(cropCanvas, sx, sy, w, h, 0, 0, w, h);

      pieces.push({ row, col, canvas: pc, w, h, x: 0, y: 0, placed: false, dragging: false });
    }
  }

  // 5. Shuffle positions within the board
  const slots = [];
  for (let row = 0; row < GRID; row++)
    for (let col = 0; col < GRID; col++)
      slots.push({ x: box.x + col * tileW, y: box.y + row * tileH });
  shuffle(slots);

  pieces.forEach((piece, i) => {
    piece.x = slots[i].x;
    piece.y = slots[i].y;
    if (isNearOwnCell(piece, box, tileW, tileH)) {
      snapPieceToCell(piece, box, tileW, tileH, false);
    }
  });

  puzzle.boardBox = box;
  puzzle.pieces   = pieces;
  puzzle.tileW    = tileW;
  puzzle.tileH    = tileH;
  puzzle.solved   = pieces.every(p => p.placed);
  appState        = "puzzle";
  fistHoldCounter = 0;

  startPuzzleTimer();
  updateProgressBadge();
}

/* ─── Piece placement helpers ─── */

function isNearOwnCell(piece, box, tileW, tileH) {
  const dx  = piece.x - (box.x + piece.col * tileW);
  const dy  = piece.y - (box.y + piece.row * tileH);
  const tol = Math.min(tileW, tileH) * CFG.SNAP_DISTANCE_RATIO;
  return Math.sqrt(dx*dx + dy*dy) < tol;
}

function reconcilePlacedState(box, tileW, tileH) {
  if (!box || !puzzle.pieces.length) return false;
  for (const p of puzzle.pieces) {
    if (p.displacing || p.dragging) continue;
    p.placed = isNearOwnCell(p, box, tileW, tileH);
  }
  return puzzle.pieces.every(p => p.placed);
}

function snapPieceToCell(piece, box, tileW, tileH, playSound = true) {
  displaceCellOccupant(piece, piece.row, piece.col, box, tileW, tileH);
  piece.x      = box.x + piece.col * tileW;
  piece.y      = box.y + piece.row * tileH;
  piece.placed = true;
  if (playSound) Sounds.snap();
}

function displaceCellOccupant(piece, targetRow, targetCol, box, tileW, tileH) {
  const cellX = box.x + targetCol * tileW;
  const cellY = box.y + targetRow * tileH;

  const occupant = puzzle.pieces.find(p => {
    if (p === piece || p.displacing) return false;
    const cx = p.x + p.w / 2;
    const cy = p.y + p.h / 2;
    return cx >= cellX && cx < cellX + tileW && cy >= cellY && cy < cellY + tileH;
  });
  if (!occupant) return;
  if (occupant.row === targetRow && occupant.col === targetCol && occupant.placed) return;

  occupant.placed = false;

  // Find an empty cell to displace to
  const freeCells = [];
  for (let row = 0; row < CFG.GRID; row++) {
    for (let col = 0; col < CFG.GRID; col++) {
      if (row === targetRow && col === targetCol) continue;
      const cx0 = box.x + col * tileW;
      const cy0 = box.y + row * tileH;
      const taken = puzzle.pieces.some(p => {
        if (p === occupant || p === piece || p.displacing) return false;
        const cx = p.x + p.w / 2;
        const cy = p.y + p.h / 2;
        return cx >= cx0 && cx < cx0 + tileW && cy >= cy0 && cy < cy0 + tileH;
      });
      if (!taken) freeCells.push({ row, col });
    }
  }

  const slot = freeCells.length > 0
    ? freeCells[Math.floor(Math.random() * freeCells.length)]
    : { row: occupant.row, col: occupant.col };

  const jx = (Math.random() - 0.5) * tileW * 0.45;
  const jy = (Math.random() - 0.5) * tileH * 0.45;
  animateDisplacement(occupant, box.x + slot.col * tileW + jx, box.y + slot.row * tileH + jy);
}

function animateDisplacement(piece, targetX, targetY) {
  const startX = piece.x, startY = piece.y;
  const t0     = performance.now();
  piece.displacing = true;

  function step() {
    const t = Math.min(1, (performance.now() - t0) / CFG.DISPLACE_ANIM_MS);
    const e = 1 - Math.pow(1 - t, 3);  // cubic ease-out
    piece.x = startX + (targetX - startX) * e;
    piece.y = startY + (targetY - startY) * e;
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      piece.x = targetX;
      piece.y = targetY;
      piece.displacing = false;
      clampPieceToBoard(piece);
    }
  }
  requestAnimationFrame(step);
}

function findNearestPiece(px, py) {
  let best = null, bestDist = Infinity;
  for (const piece of puzzle.pieces) {
    if (piece.displacing) continue;
    const cx = piece.x + piece.w / 2;
    const cy = piece.y + piece.h / 2;
    const d  = Math.hypot(px - cx, py - cy);
    if (d < Math.max(piece.w, piece.h) * 0.75 && d < bestDist) {
      best     = piece;
      bestDist = d;
    }
  }
  return best;
}

function handleDragForHand(handLabel, pinching, indexPx) {
  if (pinching) {
    if (drag.activeHand === null) {
      const candidate = findNearestPiece(indexPx.x, indexPx.y);
      if (candidate) {
        drag.activeHand = handLabel;
        drag.piece      = candidate;
        drag.offsetX    = indexPx.x - candidate.x;
        drag.offsetY    = indexPx.y - candidate.y;
        candidate.dragging = true;
        candidate.placed   = false;
        Sounds.pinch();
      }
    } else if (drag.activeHand === handLabel && drag.piece) {
      drag.piece.x = indexPx.x - drag.offsetX;
      drag.piece.y = indexPx.y - drag.offsetY;
    }
  } else {
    if (drag.activeHand === handLabel && drag.piece) {
      const piece = drag.piece;
      piece.dragging = false;
      if (isNearOwnCell(piece, puzzle.boardBox, puzzle.tileW, puzzle.tileH)) {
        snapPieceToCell(piece, puzzle.boardBox, puzzle.tileW, puzzle.tileH);
      } else {
        clampPieceToBoard(piece);
        const box     = puzzle.boardBox;
        const cx      = piece.x + piece.w / 2;
        const cy      = piece.y + piece.h / 2;
        const dropCol = Math.min(CFG.GRID-1, Math.max(0, Math.floor((cx - box.x) / puzzle.tileW)));
        const dropRow = Math.min(CFG.GRID-1, Math.max(0, Math.floor((cy - box.y) / puzzle.tileH)));
        displaceCellOccupant(piece, dropRow, dropCol, box, puzzle.tileW, puzzle.tileH);
      }
      drag.activeHand = null;
      drag.piece      = null;
      puzzle.solved   = reconcilePlacedState(puzzle.boardBox, puzzle.tileW, puzzle.tileH);
      if (puzzle.solved) Sounds.solved();
      updateProgressBadge();
    }
  }
}

function clampPieceToBoard(piece) {
  const box = puzzle.boardBox;
  piece.x = Math.min(Math.max(piece.x, box.x), box.x + box.width  - piece.w);
  piece.y = Math.min(Math.max(piece.y, box.y), box.y + box.height - piece.h);
}

function handleFistReset() {
  Sounds.fist();
  if (appState !== "puzzle") {
    set_status("reiniciado");
    resetPuzzleOnly();
    return;
  }
  const reallySolved = reconcilePlacedState(puzzle.boardBox, puzzle.tileW, puzzle.tileH);
  puzzle.solved = reallySolved;
  if (reallySolved && puzzle.fullPhotoboothCanvas) {
    recordSolveStats();
    shatter.pendingCanvas = puzzle.fullPhotoboothCanvas;
    shatter.pendingScore  = scoring.currentScore;
    startShatter(puzzle.fullPhotoboothCanvas, puzzle.boardBox);
  } else {
    set_status("reiniciado");
    resetPuzzleOnly();
  }
}

/* ═══════════════════════════════════════════════
   8. SHATTER ANIMATION
   ═══════════════════════════════════════════════ */

function startShatter(sourceCanvas, box) {
  const { SHATTER_COLS: COLS, SHATTER_ROWS: ROWS } = CFG;
  const fragW = sourceCanvas.width  / COLS;
  const fragH = sourceCanvas.height / ROWS;
  const frags = [];
  const boardCx = box.x + box.width  / 2;
  const boardCy = box.y + box.height / 2;

  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const fc = document.createElement("canvas");
      fc.width  = Math.ceil(fragW);
      fc.height = Math.ceil(fragH);
      fc.getContext("2d").drawImage(sourceCanvas,
        col * fragW, row * fragH, fragW, fragH,
        0, 0, fc.width, fc.height);

      const cx  = box.x + col * fragW + fragW / 2;
      const cy  = box.y + row * fragH + fragH / 2;
      const dx  = cx - boardCx, dy = cy - boardCy;
      const len = Math.max(1, Math.hypot(dx, dy));
      const spd = 90 + Math.random() * 160;

      frags.push({
        canvas:        fc,
        x: cx, y: cy,
        w: fragW, h: fragH,
        vx: (dx / len) * spd + (Math.random() - 0.5) * 40,
        vy: (dy / len) * spd + (Math.random() - 0.5) * 40 - 55,
        rotation: 0,
        rotationSpeed: (Math.random() - 0.5) * 6,
        gravity: 210 + Math.random() * 90,
      });
    }
  }

  Sounds.shatter();
  shatter.fragments  = frags;
  shatter.active     = true;
  shatter.startedAt  = performance.now();
  appState           = "shattering";
}

function updateAndDrawShatter() {
  const t  = Math.min(1, (performance.now() - shatter.startedAt) / CFG.SHATTER_DURATION_MS);
  if (t >= 1) { finishShatter(); return; }

  const dt        = 1 / 60;
  const fadeStart = 0.45;

  ctx.save();
  for (const frag of shatter.fragments) {
    frag.x  += frag.vx * dt;
    frag.y  += frag.vy * dt;
    frag.vy += frag.gravity * dt;
    frag.rotation += frag.rotationSpeed * dt;

    const alpha = t < fadeStart ? 1 : Math.max(0, 1 - (t - fadeStart) / (1 - fadeStart));
    const scale = 1 - t * 0.22;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(frag.x, frag.y);
    ctx.rotate(frag.rotation);
    ctx.scale(scale, scale);
    ctx.drawImage(frag.canvas, -frag.w / 2, -frag.h / 2, frag.w, frag.h);
    ctx.restore();
  }
  ctx.restore();
}

function finishShatter() {
  shatter.active    = false;
  shatter.fragments = [];
  if (shatter.pendingCanvas) {
    Sounds.save();
    addToGallery(shatter.pendingCanvas, shatter.pendingScore ?? 0);
    set_status("¡guardado en la tira!");
    shatter.pendingCanvas = null;
    shatter.pendingScore  = null;
  }
  resetPuzzleOnly();
}

/* ═══════════════════════════════════════════════
   9. RENDERING
   ═══════════════════════════════════════════════ */

function drawVideoFrame() {
  ctx.save();
  ctx.translate(canvas.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
  ctx.restore();
}

function applyBWInsideBox(box) {
  const x = Math.max(0, Math.round(box.x));
  const y = Math.max(0, Math.round(box.y));
  const w = Math.min(canvas.width  - x, Math.round(box.width));
  const h = Math.min(canvas.height - y, Math.round(box.height));
  if (w <= 0 || h <= 0) return;
  const region = ctx.getImageData(x, y, w, h);
  applyPhotoboothEffect(region);
  ctx.putImageData(region, x, y);
}

function drawLiveFrameOverlay(box) {
  ctx.save();
  ctx.strokeStyle = "#f5c518";
  ctx.lineWidth   = 2.5;
  ctx.strokeRect(box.x, box.y, box.width, box.height);

  // Corner accents
  const cornerLen = 18;
  ctx.lineWidth   = 4;
  const corners   = [
    [box.x,            box.y,             1,  1],
    [box.x + box.width, box.y,            -1,  1],
    [box.x,            box.y + box.height, 1, -1],
    [box.x + box.width, box.y + box.height,-1, -1],
  ];
  for (const [cx, cy, dx, dy] of corners) {
    ctx.beginPath();
    ctx.moveTo(cx, cy + cornerLen * dy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx + cornerLen * dx, cy);
    ctx.stroke();
  }
  ctx.restore();
}

function drawBoardAndPieces() {
  const box = puzzle.boardBox;

  // Background
  ctx.save();
  ctx.fillStyle = "#000";
  ctx.fillRect(box.x, box.y, box.width, box.height);
  ctx.restore();

  // Grid lines
  ctx.save();
  ctx.strokeStyle = "rgba(245,197,24,0.14)";
  ctx.lineWidth   = 1;
  for (let i = 1; i < CFG.GRID; i++) {
    ctx.beginPath();
    ctx.moveTo(box.x + i * puzzle.tileW, box.y);
    ctx.lineTo(box.x + i * puzzle.tileW, box.y + box.height);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(box.x, box.y + i * puzzle.tileH);
    ctx.lineTo(box.x + box.width, box.y + i * puzzle.tileH);
    ctx.stroke();
  }
  ctx.restore();

  // Pieces (dragging on top)
  const sorted = [...puzzle.pieces].sort((a, b) => (a.dragging ? 1 : 0) - (b.dragging ? 1 : 0));
  for (const piece of sorted) {
    ctx.save();
    if (piece.dragging) {
      ctx.shadowColor = "rgba(245,197,24,0.85)";
      ctx.shadowBlur  = 16;
    }
    ctx.drawImage(piece.canvas, piece.x, piece.y, piece.w, piece.h);
    ctx.strokeStyle = piece.placed ? "#5fae6e" : "rgba(234,229,214,0.45)";
    ctx.lineWidth   = piece.dragging ? 3 : 1.5;
    ctx.strokeRect(piece.x, piece.y, piece.w, piece.h);
    ctx.restore();
  }

  // Board border
  ctx.save();
  ctx.strokeStyle = puzzle.solved ? "#5fae6e" : "#f5c518";
  ctx.lineWidth   = 3;
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.restore();

  // Solved overlay
  if (puzzle.solved) {
    ctx.save();
    ctx.fillStyle = "rgba(95,174,110,0.12)";
    ctx.fillRect(box.x, box.y, box.width, box.height);
    ctx.font          = `${Math.max(16, box.width * 0.065)}px 'IBM Plex Mono', monospace`;
    ctx.fillStyle     = "#5fae6e";
    ctx.textAlign     = "center";
    ctx.textBaseline  = "middle";
    ctx.fillText("¡COMPLETO! — puño para guardar", box.x + box.width / 2, box.y + box.height / 2);
    ctx.restore();
  }
}

function drawHandSkeleton(landmarksPx) {
  ctx.save();
  ctx.lineCap      = "round";
  ctx.lineJoin     = "round";
  ctx.shadowColor  = "rgba(255,255,255,0.7)";
  ctx.shadowBlur   = 8;
  ctx.strokeStyle  = "white";
  ctx.lineWidth    = 2.5;

  for (const [iA, iB] of HAND_CONNECTIONS) {
    const a = landmarksPx[iA], b = landmarksPx[iB];
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }

  ctx.shadowBlur  = 5;
  ctx.fillStyle   = "white";
  for (const p of landmarksPx) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawHandSkeletonsOverBoard(handsLandmarks, box) {
  if (!box || !handsLandmarks?.length) return;
  for (const lm of handsLandmarks) {
    const pxs        = lm.map(pt => toPixel(mirrorLandmarkX(pt)));
    const overBoard  = pxs.some(p => isPointInBoard(p.x, p.y, box));
    if (overBoard) drawHandSkeleton(pxs);
  }
}

function updateProgressBadge() {
  if (appState !== "puzzle") {
    progressBadge.classList.remove("visible", "solved");
    return;
  }
  const placed = puzzle.pieces.filter(p => p.placed).length;
  progressText.textContent = `${placed} / ${puzzle.pieces.length} piezas`;
  progressBadge.classList.add("visible");
  progressBadge.classList.toggle("solved", puzzle.solved);
}

/* ═══════════════════════════════════════════════
   10. GESTURE HELPERS
   ═══════════════════════════════════════════════ */

function dist2D(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y;
  return Math.sqrt(dx*dx + dy*dy);
}

function isPinching(landmarks) {
  return dist2D(landmarks[LM.THUMB_TIP], landmarks[LM.INDEX_TIP]) < CFG.PINCH_THRESHOLD;
}

function isFist(landmarks) {
  const wrist = landmarks[LM.WRIST];
  const pairs = [
    [LM.INDEX_TIP,  LM.INDEX_MCP],
    [LM.MIDDLE_TIP, LM.MIDDLE_MCP],
    [LM.RING_TIP,   LM.RING_MCP],
    [LM.PINKY_TIP,  LM.PINKY_MCP],
  ];
  let curled = 0;
  for (const [tip, mcp] of pairs) {
    if (dist2D(landmarks[tip], wrist) < dist2D(landmarks[mcp], wrist)) curled++;
  }
  return curled >= 4;
}

function toPixel(lm) {
  return { x: lm.x * canvas.width, y: lm.y * canvas.height };
}

function mirrorLandmarkX(lm) {
  return { x: 1 - lm.x, y: lm.y };
}

function computeHandFrame(indexA, indexB) {
  const a = toPixel(indexA), b = toPixel(indexB);
  const P = CFG.FRAME_PADDING;
  const x = Math.max(0,            Math.min(a.x, b.x) - P);
  const y = Math.max(0,            Math.min(a.y, b.y) - P);
  const w = Math.min(canvas.width,  Math.max(a.x, b.x) + P) - x;
  const h = Math.min(canvas.height, Math.max(a.y, b.y) + P) - y;
  return { x, y, width: w, height: h };
}

function isPointInBoard(px, py, box) {
  if (!box) return false;
  return px >= box.x && px <= box.x + box.width && py >= box.y && py <= box.y + box.height;
}

/* ═══════════════════════════════════════════════
   11. MAIN RENDER LOOP
   ═══════════════════════════════════════════════ */

let handLandmarker = null;

function processResults(result) {
  // Always update timer when in puzzle mode
  updateTimer();

  // ── Shattering ─────────────────────────────────
  if (appState === "shattering") {
    updateAndDrawShatter();
    set_status("guardando…");
    return;
  }

  const handsLandmarks = result.landmarks || [];
  const noHands        = handsLandmarks.length === 0;

  if (noHands) {
    statusDot.className = puzzle.solved ? "status-dot solved" : "status-dot";
    fistHoldCounter     = 0;
    freezeGate.holding  = false;

    // Release held piece
    if (drag.activeHand && drag.piece) {
      handleDragForHand(drag.activeHand, false, { x: drag.piece.x, y: drag.piece.y });
    }

    if (appState === "tracking") {
      const sinceLastSeen = performance.now() - lastSeenFrame.at;
      if (lastSeenFrame.box && sinceLastSeen < CFG.FRAME_GRACE_MS) {
        applyBWInsideBox(lastSeenFrame.box);
        drawLiveFrameOverlay(lastSeenFrame.box);
      }
      set_status(isStripFull() ? "tira completa — descarga o reinicia" : "buscando manos…");
      return;
    }

    if (appState === "countdown") {
      drawCountdownOverlay(puzzle.boardBox);
      return;
    }

    if (appState === "puzzle") {
      puzzle.solved = reconcilePlacedState(puzzle.boardBox, puzzle.tileW, puzzle.tileH);
      updateProgressBadge();
      drawBoardAndPieces();
      set_status(puzzle.solved
        ? "¡completo! — cierra el puño para guardar"
        : "arma el rompecabezas con pinch");
      return;
    }
    return;
  }

  // Hands visible
  statusDot.className = puzzle.solved ? "status-dot solved" : "status-dot live";

  // ── Fist detection (hold FIST_HOLD_FRAMES frames) ─
  const anyFist     = handsLandmarks.some(lm => isFist(lm));
  const draggingNow = drag.activeHand !== null && drag.piece !== null;

  if (anyFist && !draggingNow && appState !== "tracking") {
    fistHoldCounter++;
    if (fistHoldCounter >= CFG.FIST_HOLD_FRAMES) {
      fistHoldCounter = 0;
      handleFistReset();
      return;
    }
  } else {
    if (!anyFist) fistHoldCounter = 0;
  }

  // ── TRACKING state ────────────────────────────────
  if (appState === "tracking") {
    if (isStripFull()) {
      set_status("tira completa — descarga o reinicia");
      return;
    }
    if (handsLandmarks.length === 2) {
      const [handA, handB] = handsLandmarks;
      const indexA  = mirrorLandmarkX(handA[LM.INDEX_TIP]);
      const indexB  = mirrorLandmarkX(handB[LM.INDEX_TIP]);
      const frameBox = computeHandFrame(indexA, indexB);

      if (frameBox.width > 4 && frameBox.height > 4) {
        applyBWInsideBox(frameBox);
        drawLiveFrameOverlay(frameBox);
        lastSeenFrame.box = frameBox;
        lastSeenFrame.at  = performance.now();
      }

      const bothPinching = isPinching(handA) && isPinching(handB);
      if (bothPinching && frameBox.width > 40 && frameBox.height > 40) {
        if (!freezeGate.holding) {
          freezeGate.holding = true;
          freezeGate.since   = performance.now();
        }
        statusDot.className = "status-dot armed";

        // Draw charging progress arc
        const heldMs   = performance.now() - freezeGate.since;
        const progress = Math.min(1, heldMs / CFG.FREEZE_HOLD_MS);
        drawChargeArc(frameBox, progress);

        set_status(`sostén el pinch… ${Math.round(progress * 100)}%`);

        if (progress >= 1) {
          freezeGate.holding = false;
          startCountdown(frameBox);
        }
      } else {
        freezeGate.holding = false;
        set_status("juntas en pinch para encuadrar");
      }
    } else {
      freezeGate.holding = false;
      const sinceLastSeen = performance.now() - lastSeenFrame.at;
      if (lastSeenFrame.box && sinceLastSeen < CFG.FRAME_GRACE_MS) {
        applyBWInsideBox(lastSeenFrame.box);
        drawLiveFrameOverlay(lastSeenFrame.box);
      }
      set_status("muestra 2 manos para encuadrar");
    }
    return;
  }

  // ── COUNTDOWN state ───────────────────────────────
  if (appState === "countdown") {
    drawCountdownOverlay(puzzle.boardBox);
    return;
  }

  // ── PUZZLE state ──────────────────────────────────
  if (appState === "puzzle") {
    const labelsPresent = new Set();
    handsLandmarks.forEach((lm, i) => {
      const label = i === 0 ? "A" : "B";
      labelsPresent.add(label);
      handleDragForHand(label, isPinching(lm), toPixel(mirrorLandmarkX(lm[LM.INDEX_TIP])));
    });

    if (drag.activeHand && !labelsPresent.has(drag.activeHand) && drag.piece) {
      handleDragForHand(drag.activeHand, false, { x: drag.piece.x, y: drag.piece.y });
    }

    if (!drag.piece) {
      puzzle.solved = reconcilePlacedState(puzzle.boardBox, puzzle.tileW, puzzle.tileH);
      updateProgressBadge();
    }

    drawBoardAndPieces();
    drawHandSkeletonsOverBoard(handsLandmarks, puzzle.boardBox);

    const fistProgress = fistHoldCounter / CFG.FIST_HOLD_FRAMES;
    set_status(
      puzzle.solved
        ? (fistHoldCounter > 0
            ? `guardando… ${Math.round(fistProgress * 100)}%`
            : "¡completo! — cierra el puño para guardar")
        : "arma el rompecabezas con pinch"
    );
  }
}

/** Draw a subtle charging arc on the frame corners */
function drawChargeArc(box, progress) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const r  = Math.min(box.width, box.height) * 0.08;
  ctx.save();
  ctx.strokeStyle = "rgba(245,197,24,0.65)";
  ctx.lineWidth   = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
  ctx.stroke();
  ctx.restore();
}

function renderLoop() {
  if (videoEl.readyState >= 2 && handLandmarker) {
    drawVideoFrame();
    const result = handLandmarker.detectForVideo(videoEl, performance.now());
    processResults(result);
  }
  requestAnimationFrame(renderLoop);
}

/* ═══════════════════════════════════════════════
   12. STATUS HELPERS
   ═══════════════════════════════════════════════ */

function set_status(msg) {
  if (statusText.textContent !== msg) statusText.textContent = msg;
}

/* ═══════════════════════════════════════════════
   13. CANVAS SIZING
   ═══════════════════════════════════════════════ */

function fitCanvasToWindow() {
  const stageEl       = document.getElementById("stage");
  const vw            = stageEl.clientWidth;
  const vh            = stageEl.clientHeight;
  const videoAspect   = canvas.width / canvas.height;
  const containerAsp  = vw / vh;

  let cssW, cssH;
  if (containerAsp > videoAspect) {
    cssW = vw;
    cssH = vw / videoAspect;
  } else {
    cssH = vh;
    cssW = vh * videoAspect;
  }

  canvas.style.width  = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
}

window.addEventListener("resize", fitCanvasToWindow);

/* ═══════════════════════════════════════════════
   14. INITIALIZATION
   ═══════════════════════════════════════════════ */

async function initWebcam() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("getUserMedia no disponible.");
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
    audio: false,
  });
  videoEl.srcObject = stream;
  await new Promise(resolve => {
    videoEl.onloadedmetadata = () => { videoEl.play(); resolve(); };
  });
  canvas.width  = videoEl.videoWidth;
  canvas.height = videoEl.videoHeight;
  fitCanvasToWindow();
}

function withTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function initHandLandmarker() {
  const vision = await withTimeout(
    FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
    ),
    CFG.LOAD_TIMEOUT_MS,
    "Tiempo de espera cargando WASM. Revisa tu conexión."
  );

  const opts = (delegate) => ({
    baseOptions: {
      modelAssetPath: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate,
    },
    runningMode: "video",
    numHands: 2,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence:  0.6,
    minTrackingConfidence:      0.6,
  });

  try {
    return await withTimeout(
      HandLandmarker.createFromOptions(vision, opts("GPU")),
      CFG.LOAD_TIMEOUT_MS, "Timeout con GPU."
    );
  } catch (gpuErr) {
    console.warn("[PuzzleCam] GPU falló, reintentando con CPU…", gpuErr);
    return await withTimeout(
      HandLandmarker.createFromOptions(vision, opts("CPU")),
      CFG.LOAD_TIMEOUT_MS, "Timeout con CPU. Revisa tu conexión."
    );
  }
}

function showLoaderError(msg) {
  loaderText.textContent  = msg;
  loaderText.style.color  = "#e0533d";
  loaderRetry.classList.remove("hidden");
}

function resetLoaderUI() {
  loadingOverlay.classList.remove("hidden");
  loaderText.style.color  = "";
  loaderText.textContent  = "Cargando modelo de manos…";
  loaderRetry.classList.add("hidden");
  errorBanner.style.display = "none";
}

async function boot() {
  resetLoaderUI();

  // Safety watchdog
  const watchdog = setTimeout(() => {
    showLoaderError("La carga está tardando demasiado. Revisa tu conexión y reintenta.");
  }, CFG.LOAD_TIMEOUT_MS * 2 + 5000);

  try {
    if (!videoEl.srcObject) await initWebcam();
    handLandmarker = await initHandLandmarker();

    clearTimeout(watchdog);
    loadingOverlay.classList.add("hidden");
    set_status("listo");
    requestAnimationFrame(renderLoop);
  } catch (err) {
    clearTimeout(watchdog);
    const msg = err?.name === "NotAllowedError"
      ? "Cámara denegada. Habilítala en ajustes del navegador."
      : err?.name === "NotFoundError"
        ? "No se encontró webcam."
        : err?.message || "Error iniciando la app.";
    showLoaderError(msg);
  }
}

/* ═══════════════════════════════════════════════
   15. UI EVENT WIRING
   ═══════════════════════════════════════════════ */

loaderRetry.addEventListener("click", boot);

downloadStripBtn?.addEventListener("click", downloadPhotoStrip);
updateStripDownloadAvailability();

resetAllBtn?.addEventListener("click", () => {
  if (window.confirm("¿Borrar toda la tira de fotos y empezar de nuevo?")) {
    resetEverything();
  }
});

// Unlock AudioContext on first interaction (browser autoplay policy)
document.addEventListener("pointerdown", () => {
  try { getAudioCtx().resume(); } catch {}
}, { once: true });

boot();
