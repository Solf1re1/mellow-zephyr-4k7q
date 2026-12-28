/*
 * Panefall weather engine.
 *
 * Weather falls over the whole screen: snow, rain, storms, autumn leaves or spring
 * blossoms. It lands on "surfaces" (the top edges of windows, the Dock, the bottom of the
 * screen): snow builds into piles, leaves and petals come to rest, rain splashes, and some
 * raindrops bead up on the glass of your windows and trickle down. Move a window and
 * whatever is on it falls off.
 *
 * Coordinates are CSS pixels (macOS points) local to one display. Nothing here knows about
 * Electron, so the same engine runs in the app, the browser demo and the website.
 */
(function (global) {
  'use strict';

  const COL = 3; // width of one pile column, px
  const BUCKET = 64; // horizontal bucket size for collision lookups, px
  const GRAVITY = 980; // px/s², for clumps, splashes and drops running off the glass
  const MAX_PARTICLES = 5000;
  const MAX_BEADS = 360;
  const CRYSTALS = 6; // snowflake crystal shapes
  const LOW_POWER_RATE = 0.4; // share of particles spawned in low power mode
  const TAU = Math.PI * 2;

  // Particle kinds.
  const FLAKE = 0; // falling snowflake
  const CHUNK = 1; // clump of snow knocked off a pile
  const SPRAY = 2; // powder or water splash, purely visual
  const DROP = 3; // raindrop
  const LEAF = 4; // autumn leaf or blossom petal
  const BALL = 5; // a snowball: thrown at a window, or what's left of a toppled snowman

  const HATS = ['top', 'beanie', 'beanie', 'none'];
  const SCARVES = ['#e2533c', '#2f9e6a', '#3b6cf6', '#f2b630', '#b04ad8'];
  const GUST_SECONDS = 2.6;

  // Per weather: particles per second for every 1000 px of width at an intensity of 0..1,
  // how strong the gusts get (px/s), and roughly how fast it falls (to pre-fill the sky).
  const WEATHERS = {
    snow: { rate: (i) => 1 + 18 * Math.pow(i, 1.5), gust: 16, speed: 45 },
    rain: { rate: (i) => 12 + 180 * Math.pow(i, 1.4), gust: 26, speed: 780 },
    storm: { rate: (i) => 60 + 180 * i, gust: 85, speed: 820 },
    leaves: { rate: (i) => 0.6 + 6 * i, gust: 45, speed: 55 },
    blossoms: { rate: (i) => 2 + 16 * i, gust: 28, speed: 40 },
    clear: { rate: () => 0, gust: 8, speed: 1 },
  };

  const LEAF_COLORS = ['#d9822b', '#c4502a', '#e8b33a', '#a5452a', '#b9772f', '#e09f3e', '#8f3b1f'];
  const PETAL_COLORS = ['#f8c8d4', '#f4a7bb', '#fde4ea', '#f7b6c8', '#fbd3dc'];

  const SLOPE = 1.5; // steepest step between neighbouring columns before snow slides
  const ACCUMULATION = 1.3; // pile area added per unit of flake area
  const GROUND_ACCUMULATION = 0.35; // the ground fills slower so the snowplow is an occasional treat
  const WINDOW_INSET = 5; // keep piles off the rounded window corners
  const MAX_WIND = 70; // px/s of steady wind at wind = ±1
  const CLOUD_BASE_SPEED = 13; // px/s for the average cloud at cloudSpeed 1 in manual mode
  const UMBRELLA = 62; // radius of the invisible canopy over the mouse pointer, px

  const DEFAULTS = {
    weather: 'snow',
    intensity: 0.35,
    wind: 0.15,
    size: 1,
    depth: 0.5,
    speed: 1,
    opacity: 1,
    collectOnWindows: true,
    rainOnGlass: false, // raindrops bead up on app windows and trickle down
    collectOnDock: true,
    behindWindows: false,
    behindTaskbar: true,
    clouds: false,
    cloudAmount: 1,
    cloudSpeed: 1,
    cloudWind: null, // live weather: signed fraction of the screen width per second (real wind)
    cloudCover: null, // live weather: real cloud cover 0..1 (null = use cloudAmount alone)
    cloudLayerOnly: false, // this window only draws clouds (the desktop cloud layer)
    sunMoon: true,
    plow: true,
    lightning: true,
    umbrella: true,
    mouseWind: false,
    santa: false,
    icicles: false,
    ornaments: false,
    frost: false,
    rainbow: false,
    keepGroundSnow: true,
    lowPower: false,
    location: null, // { name, region, country, latitude, longitude } — used for sun/moon position
  };

  const rand = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

  function removeAt(list, i) {
    list[i] = list[list.length - 1];
    list.pop();
  }

  // Stable per-column bumpiness so piles look lumpy rather than perfectly smooth.
  function lumpiness(n) {
    const t = new Float32Array(n);
    const a = rand(0, TAU);
    const b = rand(0, TAU);
    const c = rand(0, TAU);
    for (let i = 0; i < n; i++) {
      t[i] = 0.5 * Math.sin(i * 0.9 + a) + 0.3 * Math.sin(i * 0.37 + b) + 0.2 * Math.sin(i * 2.1 + c);
    }
    return t;
  }

  // Maximum height per column: lower at the ends so piles round off at the corners, and
  // gently uneven so a full pile undulates instead of looking like a flat strip.
  function edgeCaps(n, maxH, rounded, tex) {
    const caps = new Float32Array(n);
    for (let c = 0; c < n; c++) {
      const d = Math.min(c, n - 1 - c);
      const edge = rounded ? 0.4 + 0.6 * Math.sqrt(Math.min(1, d / 7)) : 1;
      caps[c] = maxH * edge * (1 + 0.12 * tex[c]);
    }
    return caps;
  }

  function pileHeight(kind, depth) {
    const windowPile = 6 + 34 * depth;
    if (kind === 'ground') return 8 + 110 * depth;
    if (kind === 'dock') return windowPile * 0.75;
    return windowPile;
  }

  function makeCanvas(size) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    return canvas;
  }

  function makeFlakeSprite() {
    const size = 48;
    const canvas = makeCanvas(size);
    const g = canvas.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.36, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.55, 'rgba(236,243,252,0.45)');
    // A faint cool rim keeps flakes visible over white windows.
    grad.addColorStop(0.75, 'rgba(150,170,205,0.12)');
    grad.addColorStop(1, 'rgba(150,170,205,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return canvas;
  }

  // Six-armed snowflake crystals: a few shapes, drawn with a soft cool glow so they show
  // up against dark and light desktops alike.
  function makeFlakeCrystals() {
    const size = 64;
    const C = size / 2;
    const R = 27;
    const STEP = TAU / 6;
    const sprites = [];

    const setup = (g, width) => {
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.lineWidth = width;
      g.strokeStyle = 'rgba(255, 255, 255, 0.97)';
      g.shadowColor = 'rgba(196, 222, 255, 0.9)';
      g.shadowBlur = 2.2;
    };
    const branch = (g, at, len, direction) => {
      g.moveTo(at, 0);
      g.lineTo(at + len * 0.5, direction * len * 0.866);
    };
    const hexagon = (g, r, filled) => {
      g.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = k * STEP;
        if (k === 0) g.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      g.closePath();
      if (filled) g.fill();
      else g.stroke();
    };
    const arms = (g, drawArm) => {
      for (let k = 0; k < 6; k++) {
        g.save();
        g.translate(C, C);
        g.rotate(k * STEP);
        g.beginPath();
        drawArm(g);
        g.stroke();
        g.restore();
      }
    };

    // 1. Classic dendrite: two pairs of V branches on every arm.
    let canvas = makeCanvas(size);
    let g = canvas.getContext('2d');
    setup(g, 2.4);
    arms(g, (c) => {
      c.moveTo(5, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.42, R * 0.24, 1);
      branch(c, R * 0.42, R * 0.24, -1);
      branch(c, R * 0.68, R * 0.2, 1);
      branch(c, R * 0.68, R * 0.2, -1);
      branch(c, R * 0.86, R * 0.1, 1);
      branch(c, R * 0.86, R * 0.1, -1);
    });
    sprites.push(canvas);

    // 2. Plate crystal: a small hexagon with straight arms and short tips.
    canvas = makeCanvas(size);
    g = canvas.getContext('2d');
    setup(g, 2.4);
    g.save();
    g.translate(C, C);
    hexagon(g, R * 0.36, false);
    g.restore();
    arms(g, (c) => {
      c.moveTo(R * 0.36, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.72, R * 0.2, 1);
      branch(c, R * 0.72, R * 0.2, -1);
    });
    sprites.push(canvas);

    // 3. Bold star: thick arms with one wide pair of branches.
    canvas = makeCanvas(size);
    g = canvas.getContext('2d');
    setup(g, 3);
    arms(g, (c) => {
      c.moveTo(4, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.56, R * 0.32, 1);
      branch(c, R * 0.56, R * 0.32, -1);
    });
    sprites.push(canvas);

    // 4. Fern: three stepped pairs of branches.
    canvas = makeCanvas(size);
    g = canvas.getContext('2d');
    setup(g, 2.2);
    arms(g, (c) => {
      c.moveTo(5, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.3, R * 0.16, 1);
      branch(c, R * 0.3, R * 0.16, -1);
      branch(c, R * 0.5, R * 0.22, 1);
      branch(c, R * 0.5, R * 0.22, -1);
      branch(c, R * 0.7, R * 0.2, 1);
      branch(c, R * 0.7, R * 0.2, -1);
      branch(c, R * 0.86, R * 0.12, 1);
      branch(c, R * 0.86, R * 0.12, -1);
    });
    sprites.push(canvas);

    // 5. Slender crystal: single pair of branches and a small centre ring.
    canvas = makeCanvas(size);
    g = canvas.getContext('2d');
    setup(g, 2.4);
    arms(g, (c) => {
      c.moveTo(R * 0.2, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.62, R * 0.28, 1);
      branch(c, R * 0.62, R * 0.28, -1);
      branch(c, R * 0.82, R * 0.14, 1);
      branch(c, R * 0.82, R * 0.14, -1);
    });
    g.save();
    g.translate(C, C);
    hexagon(g, R * 0.2, false);
    g.restore();
    sprites.push(canvas);

    // 6. Stellar plate: a wide hexagon with short arms peeking out.
    canvas = makeCanvas(size);
    g = canvas.getContext('2d');
    setup(g, 2.2);
    g.save();
    g.translate(C, C);
    hexagon(g, R * 0.55, false);
    g.restore();
    arms(g, (c) => {
      c.moveTo(R * 0.55, 0);
      c.lineTo(R, 0);
      branch(c, R * 0.82, R * 0.14, 1);
      branch(c, R * 0.82, R * 0.14, -1);
    });
    g.save();
    g.fillStyle = 'rgba(255, 255, 255, 0.97)';
    g.beginPath();
    g.arc(C, C, 2.4, 0, TAU);
    g.fill();
    g.restore();
    sprites.push(canvas);

    return sprites;
  }

  function makeIcicleSprite() {
    const w = 16;
    const h = 64;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(225, 242, 255, 0.9)');
    grad.addColorStop(1, 'rgba(180, 222, 255, 0.25)');
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(w, 0);
    g.lineTo(w / 2, h);
    g.closePath();
    g.fill();
    g.fillStyle = 'rgba(255, 255, 255, 0.45)';
    g.beginPath();
    g.moveTo(w * 0.28, 0);
    g.lineTo(w * 0.42, 0);
    g.lineTo(w * 0.5, h * 0.7);
    g.closePath();
    g.fill();
    return canvas;
  }

  function makeGlowSprite(rgb) {
    const size = 128;
    const canvas = makeCanvas(size);
    const g = canvas.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, size * 0.04, size / 2, size / 2, size / 2);
    grad.addColorStop(0, `rgba(${rgb}, 1)`);
    grad.addColorStop(0.6, `rgba(${rgb}, 0.35)`);
    grad.addColorStop(1, `rgba(${rgb}, 0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return canvas;
  }

  // A water droplet on glass: a clear body with a dark refracting rim (reads on light
  // windows), a bright glint and caustic (reads on dark ones) and a soft contact shadow.
  function makeBeadSprite() {
    const s = 48;
    const c = s / 2;
    const R = s * 0.4;
    const canvas = makeCanvas(s);
    const g = canvas.getContext('2d');
    // contact shadow, offset down
    let grad = g.createRadialGradient(c, c + R * 0.25, R * 0.6, c, c + R * 0.25, R * 1.15);
    grad.addColorStop(0, 'rgba(10,20,40,0.22)');
    grad.addColorStop(1, 'rgba(10,20,40,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, s, s);
    // body
    grad = g.createRadialGradient(c, c + R * 0.15, 0, c, c, R);
    grad.addColorStop(0, 'rgba(235,243,255,0.22)');
    grad.addColorStop(0.65, 'rgba(200,215,238,0.16)');
    grad.addColorStop(0.86, 'rgba(40,58,92,0.5)');
    grad.addColorStop(1, 'rgba(40,58,92,0.15)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(c, c, R, 0, TAU);
    g.fill();
    // glint, upper left
    grad = g.createRadialGradient(c - R * 0.35, c - R * 0.4, 0, c - R * 0.35, c - R * 0.4, R * 0.42);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.5, 'rgba(255,255,255,0.55)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(c, c, R, 0, TAU);
    g.fill();
    // caustic, lower inside edge
    g.strokeStyle = 'rgba(255,255,255,0.6)';
    g.lineWidth = s * 0.05;
    g.beginPath();
    g.arc(c, c, R * 0.72, 0.18 * Math.PI, 0.82 * Math.PI);
    g.stroke();
    return canvas;
  }

  // Leaf and petal outlines, centred on the origin with the long axis along y.
  function leafPath(ctx, s, petal) {
    if (petal) {
      ctx.moveTo(0, s * 0.55);
      ctx.bezierCurveTo(-s * 0.55, s * 0.2, -s * 0.45, -s * 0.5, -s * 0.09, -s * 0.55);
      ctx.lineTo(0, -s * 0.42);
      ctx.lineTo(s * 0.09, -s * 0.55);
      ctx.bezierCurveTo(s * 0.45, -s * 0.5, s * 0.55, s * 0.2, 0, s * 0.55);
    } else {
      ctx.moveTo(0, -s * 0.6);
      ctx.bezierCurveTo(s * 0.48, -s * 0.32, s * 0.42, s * 0.3, 0, s * 0.6);
      ctx.bezierCurveTo(-s * 0.42, s * 0.3, -s * 0.48, -s * 0.32, 0, -s * 0.6);
    }
  }

  class Surface {
    constructor(key, kind, x, y, w, maxH, hang = false) {
      this.key = key;
      this.kind = kind; // 'window' | 'dock' | 'ground'
      this.hang = hang; // true for a top taskbar: the pile hangs below its ledge
      this.maxH = maxH;
      this.spill = [0, 0]; // snow about to tip over the left / right end, in column-height units
      this.dirty = false;
      this.snow = false; // has any snow on it (lets melting skip empty surfaces)
      this.place(x, y, w);
    }

    /** Moves the surface and empties it. */
    place(x, y, w) {
      this.x = x;
      this.y = y;
      this.w = w;
      this.n = Math.max(1, Math.ceil(w / COL));
      this.h = new Float32Array(this.n);
      this.vis = new Uint8Array(this.n);
      this.tex = lumpiness(this.n);
      this.caps = edgeCaps(this.n, this.maxH, this.kind !== 'ground', this.tex);
      this.items = []; // resting leaves and petals: { ox, tilt, squash, size, petal, color, age }
      this.snow = false;
    }

    setMaxH(maxH) {
      this.maxH = maxH;
      this.caps = edgeCaps(this.n, maxH, this.kind !== 'ground', this.tex);
      this.dirty = true;
    }

    col(x) {
      return Math.floor((x - this.x) / COL);
    }

    heightAt(x) {
      const c = this.col(x);
      return c >= 0 && c < this.n ? this.h[c] : 0;
    }

    visibleAt(x) {
      const c = this.col(x);
      return c >= 0 && c < this.n && this.vis[c] === 1;
    }

    /** Screen y of a point h pixels into the pile (above the ledge normally, below a hanging ledge). */
    edgeY(h) {
      return this.hang ? this.y + h : this.y - h;
    }
  }

  class Engine {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.width = 0;
      this.height = 0;
      this.dpr = 1;
      this.origin = { x: 0, y: 0 }; // this display's top-left, in global coordinates
      this.settings = { ...DEFAULTS };
      this.particles = [];
      this.beads = []; // raindrops stuck to window glass: { key, ox, oy, r, vy, hold, trail }
      this.surfaces = new Map(); // key -> Surface
      this.dormant = new Map(); // window key -> pile kept while its window is hidden
      this.buckets = [];
      this.ground = null;
      this.report = null; // latest report from the window tracker
      this.lastReportAt = 0;
      this.winRects = []; // windows in local coordinates, front to back
      this.fixedRects = []; // menu bars and the Dock, always in front of windows
      this.rectByKey = new Map();
      this.hitCol = 0;
      this.time = 0;
      this.frame = 0;
      this.wind = 0;
      this.spawnCarry = 0;
      this.warm = false;
      this.flash = 0;
      this.flashes = [];
      this.nextBolt = rand(3, 8);
      this.pointer = null; // mouse pointer in local coordinates: weather parts around it
      this.snowmen = [];
      this.gustTime = -1; // seconds into a gust of wind, or -1
      this.gustDir = 1;
      this.onEvent = null; // (name, data) => void: 'thunder', 'splat', 'snowman', 'topple', 'gust'
      this.flakeSprite = makeFlakeSprite();
      this.flakeCrystals = makeFlakeCrystals();
      this.icicleSprite = makeIcicleSprite();
      this.cloudGlowDay = makeGlowSprite('255, 236, 175');
      this.cloudGlowNight = makeGlowSprite('195, 222, 255');
      this.sunMoonCache = null;
      this.beadSprite = makeBeadSprite();
      this.plow = new global.PanefallPlow(this);
      this.pointerVel = { vx: 0, vy: 0, at: 0 };
      this.santa = { active: false, x: -200, y: 90, dir: 1, cooldown: 3 };
      this.clouds = [];
      this.stars = [];
      this.desktop = null;
      this.celestial = null;
      this.cloudSprites = [1, 2, 3].map((n) => {
        const img = new Image();
        img.src = `../../assets/cloud${n}.png`;
        return img;
      });
    }

    /** The mouse pointer in local coordinates, or null. Weather parts around it like an umbrella. */
    setPointer(point) {
      const next = point && Number.isFinite(point.x) && Number.isFinite(point.y) ? { x: point.x, y: point.y } : null;
      const now = performance.now();
      if (next && this.pointer && this.pointerVel.at) {
        const dt = Math.max(0.016, (now - this.pointerVel.at) / 1000);
        this.pointerVel = {
          vx: clamp((next.x - this.pointer.x) / dt, -1400, 1400),
          vy: clamp((next.y - this.pointer.y) / dt, -1400, 1400),
          at: now,
        };
      } else {
        this.pointerVel = { vx: 0, vy: 0, at: now };
      }
      this.pointer = next;
    }

    emit(name, data) {
      if (this.onEvent) this.onEvent(name, data);
    }

    // ------------------------------------------------------------ toys

    /**
     * Rolls a snowman out of the snow at `point` (on the window under it, or the first ledge
     * below it), or somewhere sensible when `point` is null.
     */
    buildSnowman(point) {
      if (!this.width || !this.ground) return false;
      const spot = point ? { s: this.surfaceAt(point.x, point.y), x: point.x } : this.randomSpot();
      const s = spot.s;
      const x = clamp(spot.x, s.x + 18, s.x + s.w - 18);
      if (!s.visibleAt(x)) return false;
      if (this.snowmen.length >= 8) this.toppleSnowman(this.snowmen[0], 0);
      // It is rolled from the snow that is there.
      const c = s.col(x);
      for (let k = -10; k <= 10; k++) if (c + k >= 0 && c + k < s.n) s.h[c + k] *= 0.35;
      s.dirty = true;
      this.snowmen.push({
        surface: s,
        ox: x - s.x,
        scale: s.kind === 'ground' ? rand(1.05, 1.3) : rand(0.85, 1.05),
        age: 0,
        melt: 0,
        hat: pick(HATS),
        scarf: pick(SCARVES),
        facing: Math.random() < 0.5 ? -1 : 1,
        blink: rand(2, 5),
        seed: rand(0, 100),
      });
      for (let i = 0; i < 14; i++) this.addSpray(x + rand(-14, 14), s.y - 4, rand(-80, 80), -rand(60, 180));
      this.emit('snowman');
      return true;
    }

    /** Throws a snowball at the window under `point` (or a random window); it splats on the glass. */
    throwSnowball(point) {
      if (!this.width) return;
      const visible = this.winRects.filter((r) => r.x + r.w > 40 && r.x < this.width - 40 && r.y < this.height - 60 && r.y + r.h > 60);
      let rect = point ? this.glassAt(point.x, point.y) : null;
      if (!rect && visible.length) rect = pick(visible);
      let tx = point ? point.x : rand(this.width * 0.25, this.width * 0.75);
      let ty = point ? point.y : this.height * rand(0.3, 0.6);
      if (rect) {
        for (let tries = 0; tries < 24; tries++) {
          tx = rand(rect.x + 24, rect.x + rect.w - 24);
          ty = rand(rect.y + 34, rect.y + Math.min(rect.h - 24, 300));
          if (this.glassAt(tx, ty) === rect) break;
        }
      }
      // Thrown from the far bottom corner, in an arc that lands on target after T seconds.
      const fromLeft = tx > this.width / 2;
      const sx = fromLeft ? -20 : this.width + 20;
      const sy = this.height * 0.88;
      const T = 0.85;
      this.particles.push({
        kind: BALL,
        x: sx,
        y: sy,
        px: sx,
        py: sy,
        vx: (tx - sx) / T,
        vy: (ty - sy) / T - 0.5 * GRAVITY * T,
        r: 7,
        vol: 90,
        flight: 0,
        target: { rect, x: tx, y: ty, t: T },
        skip: null,
      });
    }

    /** A strong gust of wind: leaves lift off, snow blows off the ledges. */
    gust(direction) {
      this.gustDir = direction || (Math.random() < 0.5 ? -1 : 1);
      this.gustTime = 0;
      this.emit('gust', this.gustDir);
    }

    /** A flash of lightning (and, with sound on, the thunder that follows). */
    thunder() {
      this.flashes.push({ t: 0, peak: 0.26 }, { t: -0.18, peak: 0.15 });
      this.emit('thunder');
    }

    /**
     * Play mode: the pointer sweeps through the weather at (x, y), moving by (dx, dy): snow is
     * brushed off the ledges, leaves fly, raindrops are wiped off the glass, snowmen fall over.
     */
    brush(x, y, dx, dy) {
      const R = 22;
      for (const s of this.surfaces.values()) {
        if (x < s.x - R || x > s.x + s.w + R) continue;
        const tip = s.edgeY(s.heightAt(clamp(x, s.x, s.x + s.w - 1)));
        if (s.hang) {
          if (y < s.y - 10 || y > tip + R) continue; // only right at the ledge
        } else if (y < tip - R || y > s.y + 10) continue; // only right at the ledge
        let moved = 0;
        const c1 = Math.min(s.n, s.col(x + R) + 1);
        for (let c = Math.max(0, s.col(x - R)); c < c1; c++) {
          if (!s.vis[c] || s.h[c] < 0.1) continue;
          const take = s.h[c] * 0.6;
          s.h[c] -= take;
          moved += take;
        }
        if (moved > 0) {
          s.dirty = true;
          const puffs = Math.min(16, 2 + moved * 0.5);
          for (let i = 0; i < puffs; i++) this.addSpray(x + rand(-R, R), top - rand(0, 6), dx * rand(8, 22) + rand(-40, 40), -rand(60, 220) + dy * 6);
        }
        for (let i = s.items.length - 1; i >= 0; i--) {
          if (Math.abs(s.x + s.items[i].ox - x) > R) continue;
          const [it] = s.items.splice(i, 1);
          this.liftItem(s, it, dx * 25 + rand(-30, 30), -rand(60, 170));
        }
      }
      for (const b of this.beads) {
        const r = this.rectByKey.get(b.key);
        if (r && Math.hypot(r.x + b.ox - x, r.y + b.oy - y) < R + b.r) {
          b.dead = true;
          if (Math.random() < 0.5) this.dropFromGlass(r, b);
        }
      }
      this.beads = this.beads.filter((b) => !b.dead);
      if (Math.hypot(dx, dy) > 5) {
        for (const m of [...this.snowmen]) {
          const mx = m.surface.x + m.ox;
          const my = m.surface.y - 24 * m.scale;
          if (Math.abs(mx - x) < 18 && Math.abs(my - y) < 40) this.toppleSnowman(m, dx * 40);
        }
      }
    }

    /** Play mode: a snowball flung from (x, y) at (vx, vy) px/s. */
    throwFrom(x, y, vx, vy) {
      if (this.particles.length >= MAX_PARTICLES) return;
      this.particles.push({ kind: BALL, x, y, px: x, py: y, vx: clamp(vx, -1800, 1800), vy: clamp(vy, -1800, 1800), r: 6, vol: 70, flight: 0, target: null, skip: null });
    }

    /** Where a snowman built at (x, y) would stand. */
    surfaceAt(x, y) {
      const glass = this.glassAt(x, y);
      if (glass) {
        const s = this.surfaces.get('w' + glass.id);
        if (s && s.visibleAt(x)) return s;
      }
      let best = null;
      for (const s of this.surfaces.values()) {
        if (s.hang) continue; // snowmen cannot stand on a top taskbar
        if (s.y < y - 4 || !s.visibleAt(x)) continue;
        if (!best || s.y < best.y) best = s;
      }
      return best || this.ground;
    }

    /** A visible spot on a window ledge (or the ground) for a snowman built from a button. */
    randomSpot() {
      const ledges = [...this.surfaces.values()].filter((s) => s.kind === 'window' && s.w > 90 && s.vis.some((v) => v));
      for (let tries = 0; tries < 30 && ledges.length; tries++) {
        const s = pick(ledges);
        const x = rand(s.x + 24, s.x + s.w - 24);
        if (s.visibleAt(x)) return { s, x };
      }
      return { s: this.ground, x: rand(this.width * 0.15, this.width * 0.85) };
    }

    toppleSnowman(m, vx) {
      const i = this.snowmen.indexOf(m);
      if (i >= 0) this.snowmen.splice(i, 1);
      const s = m.surface;
      const x = s.x + m.ox;
      if (!s.visibleAt(x)) return;
      const k = m.scale * 1.2 * (1 - 0.3 * m.melt);
      let y = s.y - s.heightAt(x);
      for (const r of [14 * k, 10 * k, 7.5 * k]) {
        y -= r * 1.6;
        this.particles.push({ kind: BALL, x: x + rand(-3, 3), y, px: x, py: y, vx: clamp(vx * 0.2, -220, 220) + rand(-50, 50), vy: -rand(20, 90), r, vol: r * r * 2.2, flight: 0, target: null, skip: s });
      }
      this.emit('topple');
    }

    stepSnowmen(dt) {
      const weather = this.settings.weather;
      for (let i = this.snowmen.length - 1; i >= 0; i--) {
        const m = this.snowmen[i];
        m.age += dt;
        if (this.surfaces.get(m.surface.key) !== m.surface) {
          this.toppleSnowman(m, 0); // its window went away
          continue;
        }
        if (weather === 'rain' || weather === 'storm') m.melt += dt / 30;
        else if (weather !== 'snow') m.melt += dt / 120;
        if (m.melt >= 1) {
          this.snowmen.splice(i, 1);
          continue;
        }
        m.blink -= dt;
        if (m.blink < -0.14) m.blink = rand(2.5, 6);
      }
    }

    stepGust(dt) {
      if (this.gustTime < 0) return;
      this.gustTime += dt;
      if (this.gustTime > GUST_SECONDS) {
        this.gustTime = -1;
        return;
      }
      const env = Math.sin((Math.PI * this.gustTime) / GUST_SECONDS);
      this.wind += this.gustDir * 320 * env;
      if (env < 0.3) return;
      let budget = 30; // snow blown off the ledges this frame
      for (const s of this.surfaces.values()) {
        for (let i = s.items.length - 1; i >= 0; i--) {
          if (Math.random() < dt * 6 * env && s.visibleAt(s.x + s.items[i].ox)) {
            const [it] = s.items.splice(i, 1);
            this.liftItem(s, it, this.wind * rand(0.8, 1.2), -rand(40, 110));
          }
        }
        if (!s.snow) continue;
        for (let c = 0; c < s.n; c++) {
          if (s.h[c] < 1) continue;
          s.h[c] = Math.max(0, s.h[c] - 7 * env * dt);
          if (budget > 0 && s.vis[c] && Math.random() < 0.08) {
            budget--;
            this.addSpray(s.x + c * COL, s.edgeY(s.h[c]), this.wind * rand(0.6, 1.2), -rand(10, 70));
          }
        }
        s.dirty = true;
      }
    }

    // ------------------------------------------------------------ inputs

    resize(width, height, dpr) {
      if (width === this.width && height === this.height && dpr === this.dpr) return;
      this.width = width;
      this.height = height;
      this.dpr = dpr;
      this.canvas.width = Math.round(width * dpr);
      this.canvas.height = Math.round(height * dpr);

      const old = this.ground;
      this.ground = new Surface('ground', 'ground', 0, height, width, pileHeight('ground', this.settings.depth));
      if (old) {
        this.ground.h.set(old.h.subarray(0, Math.min(old.n, this.ground.n)));
        this.ground.snow = old.snow;
      }
      this.ground.vis.fill(1);
      this.surfaces.set('ground', this.ground);
      this.rebuild(false);
    }

    setOrigin(x, y) {
      if (x === this.origin.x && y === this.origin.y) return;
      this.origin = { x, y };
      this.rebuild(false);
    }

    setDesktop(desktop) {
      if (desktop && Number.isFinite(desktop.width) && desktop.width > 0) {
        this.desktop = desktop;
      }
    }

    /** Accepts any subset of DEFAULTS' keys; unknown keys are ignored. */
    setSettings(next) {
      const prev = this.settings;
      const merged = { ...prev };
      for (const key of Object.keys(DEFAULTS)) if (next[key] !== undefined) merged[key] = next[key];
      if (!WEATHERS[merged.weather]) merged.weather = prev.weather;
      this.settings = merged;

      if (prev.collectOnWindows && !merged.collectOnWindows) {
        for (const s of [...this.surfaces.values()]) if (s.kind === 'window') this.removeSurface(s);
        this.dormant.clear();
      }
      if (prev.rainOnGlass && !merged.rainOnGlass) {
        for (const b of this.beads) {
          if (b.splat || b.key === 'wdesk') continue; // wallpaper drops stay
          const rect = this.rectByKey.get(b.key);
          b.dead = true;
          if (rect) this.dropFromGlass(rect, b);
        }
        this.beads = this.beads.filter((b) => !b.dead);
      }
      if (prev.collectOnDock && !merged.collectOnDock) {
        for (const s of [...this.surfaces.values()]) if (s.kind === 'dock') this.removeSurface(s);
      }
      if (merged.depth !== prev.depth) {
        for (const s of this.surfaces.values()) s.setMaxH(pileHeight(s.kind, merged.depth));
      }
      if (merged.weather !== prev.weather) this.spawnCarry = 0;
      this.canvas.style.opacity = String(merged.opacity ?? 1);
      this.rebuild(false);
    }

    /** report: { windows: [{id,x,y,w,h}] front-to-back, menubars: [{x,y,w,h}], dock: {x,y,w,h}|null } */
    setWindows(report) {
      this.report = report;
      this.rebuild(true);
    }

    /** Removes everything that has fallen or collected; whatever is in the air keeps falling. */
    clearAll() {
      for (const s of this.surfaces.values()) {
        s.h.fill(0);
        s.spill[0] = s.spill[1] = 0;
        s.items = [];
        s.snow = false;
      }
      this.dormant.clear();
      this.beads = [];
      this.snowmen = [];
      this.particles = this.particles.filter((p) => p.kind === FLAKE || p.kind === DROP || (p.kind === LEAF && p.skip === null));
      this.plow.reset();
    }

    groundFullness() {
      const h = this.ground ? this.ground.h : null;
      if (!h || !h.length) return 0;
      let sum = 0;
      for (let i = 0; i < h.length; i++) sum += h[i];
      return sum / h.length / this.ground.maxH;
    }

    // ------------------------------------------------------------ surfaces

    rebuild(fromTracker) {
      if (!this.width) return;
      const now = performance.now();
      // Time since the previous report, used to estimate how fast a window was dragged.
      const dt = clamp((now - this.lastReportAt) / 1000, 0.016, 0.1);
      if (fromTracker) this.lastReportAt = now;

      const report = this.report || { windows: [], menubars: [], dock: null };
      const ox = this.origin.x;
      const oy = this.origin.y;
      const local = (r) => ({ id: r.id, x: r.x - ox, y: r.y - oy, w: r.w, h: r.h });

      // Things that always sit in front of normal windows.
      const fixed = (report.menubars || []).map(local);
      const docks = (Array.isArray(report.dock) ? report.dock : (report.dock ? [report.dock] : [])).map(local);
      for (const d of docks) fixed.push(d);

      const wins = this.settings.collectOnWindows ? (report.windows || []).map(local) : [];
      const depth = this.settings.depth;
      const seen = new Set(['ground']);

      for (let i = 0; i < wins.length; i++) {
        const r = wins[i];
        const key = 'w' + r.id;
        const x = r.x + WINDOW_INSET;
        const w = r.w - 2 * WINDOW_INSET;
        seen.add(key);
        let s = this.surfaces.get(key);
        if (s) {
          this.moveSurface(s, x, r.y, w, dt);
        } else {
          s = this.fromDormant(key, x, r.y, w) || new Surface(key, 'window', x, r.y, w, pileHeight('window', depth));
          this.surfaces.set(key, s);
        }
        this.computeVisibility(s, fixed, wins, i);
      }

      if (this.settings.collectOnDock && docks.length) {
        for (let di = 0; di < docks.length; di++) {
          const d = docks[di];
          // A taskbar along the top edge has its ledge at the bottom edge, and snow hangs below it.
          const isTop = d.y <= 2 && d.y + d.h > 2;
          const baseY = isTop ? d.y + d.h : d.y;
          if (baseY > 2 && baseY < this.height && d.x < this.width && d.x + d.w > 0) {
            const key = 'dock' + di;
            seen.add(key);
            const x = Math.max(0, d.x) + 8;
            const w = Math.min(this.width, d.x + d.w) - x - 8;
            if (w > 20) {
              let s = this.surfaces.get(key);
              if (s) {
                s.hang = isTop;
                this.moveSurface(s, x, baseY, w, dt);
              } else {
                this.surfaces.set(key, (s = new Surface(key, 'dock', x, baseY, w, pileHeight('dock', depth), isTop)));
              }
              this.computeVisibility(s, [], [], 0);
            }
          }
        }
      }

      // Surfaces whose window went away. One or two windows closing or minimising drop
      // what was on them; many vanishing at once (switching Spaces, hiding an app) keep it.
      const gone = [];
      for (const s of this.surfaces.values()) if (!seen.has(s.key)) gone.push(s);
      const windowsGone = gone.filter((s) => s.kind === 'window').length;
      for (const s of gone) {
        if (s.kind === 'window' && windowsGone > 2) {
          this.dormant.set(s.key, { x: s.x, y: s.y, w: s.w, h: s.h, items: s.items, snow: s.snow, until: now + 10 * 60 * 1000 });
          this.surfaces.delete(s.key);
        } else {
          this.removeSurface(s);
        }
      }
      for (const [key, d] of this.dormant) if (d.until < now) this.dormant.delete(key);

      // Raindrops on glass belong to a window: they fall off when it moves or disappears.
      const rectByKey = new Map();
      for (const r of wins) rectByKey.set('w' + r.id, r);
      // The desktop itself can hold raindrops, so rain lands on the wallpaper too.
      rectByKey.set('wdesk', { id: 'desk', x: 0, y: 0, w: this.width, h: this.height });
      this.releaseBeads(rectByKey);
      this.rectByKey = rectByKey;
      this.winRects = wins;
      this.fixedRects = fixed;

      this.buildBuckets();
    }

    moveSurface(s, x, y, w, dt) {
      const dx = x - s.x;
      const dy = y - s.y;
      const dw = w - s.w;
      if (dx === 0 && dy === 0 && dw === 0) return;

      const oldX = s.x;
      const oldH = s.h;
      const oldN = s.n;
      const hadSnow = s.snow;
      const items = s.items;

      if (dw === 0) {
        // Window moved/dragged: the snow stays on top of the window!
        s.x = x;
        s.y = y;
        s.dirty = true;
        // Keep snowmen on the surface
        for (const m of this.snowmen) {
          if (m.surface === s) {
            // offset remains relative to s.x
          }
        }
        return;
      }

      // Resized from edge: keep snow columns that still fit under the new width
      s.place(x, y, w);
      for (let c = 0; c < oldN; c++) {
        const worldColX = oldX + c * COL;
        const nc = Math.floor((worldColX - x) / COL);
        if (nc >= 0 && nc < s.n) {
          s.h[nc] = oldH[c];
        }
      }
      s.items = items
        .map((it) => ({ ...it, ox: it.ox + oldX - x }))
        .filter((it) => it.ox >= 0 && it.ox < w);
      for (const m of [...this.snowmen]) {
        if (m.surface !== s) continue;
        m.ox += oldX - x;
        if (m.ox < 10 || m.ox > w - 10) this.toppleSnowman(m, 0);
      }
      s.snow = hadSnow;
      s.dirty = true;
    }

    computeVisibility(s, fixed, wins, index) {
      const onScreen = s.hang
        ? s.y > 1 && s.y < this.height - 2
        : s.y > 2 && s.y < this.height - 1;
      s.vis.fill(onScreen ? 1 : 0);
      if (!onScreen) return;
      this.hideRange(s, -Infinity, 0);
      this.hideRange(s, this.width, Infinity);
      if (s.hang) return; // hanging piles only clip at the screen edges
      // Anything in front that overlaps the band where this pile would sit hides that part.
      const bandTop = s.y - s.maxH - 2;
      const cover = (o) => {
        if (o.y < s.y && o.y + o.h > bandTop) this.hideRange(s, o.x, o.x + o.w);
      };
      for (const o of fixed) cover(o);
      for (let j = 0; j < index; j++) cover(wins[j]);
    }

    hideRange(s, x0, x1) {
      const c0 = Math.max(0, Math.floor((x0 - s.x) / COL));
      const c1 = Math.min(s.n, Math.ceil((x1 - s.x) / COL));
      if (c1 > c0) s.vis.fill(0, c0, c1);
    }

    fromDormant(key, x, y, w) {
      const d = this.dormant.get(key);
      if (!d) return null;
      this.dormant.delete(key);
      const s = new Surface(key, 'window', x, y, w, pileHeight('window', this.settings.depth));
      // Keep columns aligned to the window even if it moved or resized while hidden.
      const shift = Math.round((d.x - x) / COL);
      for (let c = 0; c < d.h.length; c++) {
        const nc = c + shift;
        if (nc >= 0 && nc < s.n) s.h[nc] = d.h[c];
      }
      // Resting items are relative to the old left edge; drop any that no longer fit.
      const dx = d.x - x;
      s.items = (d.items || [])
        .map((it) => ({ ...it, ox: it.ox + dx }))
        .filter((it) => it.ox >= 0 && it.ox < w);
      s.snow = d.snow;
      s.dirty = true;
      return s;
    }

    removeSurface(s) {
      this.shedColumns(s, 0, s.n, 0, 0);
      this.surfaces.delete(s.key);
    }

    buildBuckets() {
      const count = Math.ceil(this.width / BUCKET) + 1;
      const buckets = Array.from({ length: count }, () => []);
      for (const s of this.surfaces.values()) {
        if (s.x + s.w < 0 || s.x > this.width) continue;
        const b0 = clamp(Math.floor(s.x / BUCKET), 0, count - 1);
        const b1 = clamp(Math.floor((s.x + s.w) / BUCKET), 0, count - 1);
        for (let b = b0; b <= b1; b++) buckets[b].push(s);
      }
      this.buckets = buckets;
    }

    /** The window whose glass is visible at (x, y), or null for the desktop. */
    glassAt(x, y) {
      for (const f of this.fixedRects) if (inside(f, x, y)) return null;
      for (const r of this.winRects) if (inside(r, x, y)) return r;
      return null;
    }

    /** True when (x, y) is open desktop wallpaper: not over a window or taskbar. */
    onWallpaper(x, y) {
      if (this.glassAt(x, y) !== null) return false;
      for (const f of this.fixedRects) if (inside(f, x, y)) return false;
      return true;
    }

    // ------------------------------------------------------------ spawning

    spawn(y) {
      switch (this.settings.weather) {
        case 'snow':
          return this.spawnFlake(y);
        case 'rain':
        case 'storm':
          return this.spawnDrop(y);
        case 'leaves':
          return this.spawnLeaf(y, false);
        case 'blossoms':
          return this.spawnLeaf(y, true);
        default:
          return undefined;
      }
    }

    spawnFlake(y) {
      if (this.particles.length >= MAX_PARTICLES) return;
      // Many small, slow, faint flakes far away; fewer big, fast, bright ones up close.
      // An extra size roll spreads the flakes from tiny specks to a few big, soft ones.
      const depth = Math.pow(Math.random(), 1.6);
      const ornamentRoll = this.settings.ornaments ? Math.random() : 1;
      const ornament = ornamentRoll < 0.12 ? 'star' : ornamentRoll < 0.22 ? 'bauble' : null;
      const ORNAMENT_COLORS = ['#ffd166', '#ef476f', '#06d6a0', '#4cc9f0', '#f78c6b'];
      this.particles.push({
        kind: FLAKE,
        x: Math.random() * this.width,
        y: y === undefined ? -rand(4, 30) : y,
        px: 0,
        py: 0,
        vx: this.wind * 0.5,
        vy: 22 + depth * 48 + rand(-4, 4),
        r: (0.55 + depth * 1.2 + Math.pow(Math.random(), 1.8) * 2.4) * this.settings.size,
        depth,
        alpha: 0.35 + depth * 0.6,
        phase: rand(0, TAU),
        swayF: rand(0.6, 1.6),
        swayA: rand(6, 18) * (0.4 + depth),
        hue: Math.floor(Math.random() * 360),
        crystal: Math.floor(Math.random() * CRYSTALS),
        ornament,
        ornamentColor: ornament ? pick(ORNAMENT_COLORS) : null,
        skip: null,
      });
    }

    spawnDrop(y) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const depth = Math.random();
      const vy = (620 + depth * 380) * rand(0.92, 1.08);
      // Start upwind so slanted rain still covers the whole screen.
      const drift = this.wind * 1.4 * (this.height / vy);
      this.particles.push({
        kind: DROP,
        x: rand(-20, this.width + 20) - drift,
        y: y === undefined ? -rand(10, 80) : y,
        px: 0,
        py: 0,
        vx: this.wind * 1.4,
        vy,
        term: vy,
        depth,
        // A few drops hit the glass of a window on their way down.
        glassY: this.settings.collectOnWindows && this.settings.rainOnGlass && Math.random() < 0.09 ? rand(30, this.height) : Infinity,
        // Some drops land on the open desktop wallpaper and bead up there.
        deskY: Math.random() < 0.08 ? rand(30, this.height) : Infinity,
        skip: null,
      });
    }

    spawnLeaf(y, petal) {
      if (this.particles.length >= MAX_PARTICLES) return;
      this.particles.push(this.makeLeaf(Math.random() * this.width, y === undefined ? -rand(10, 40) : y, petal, {
        size: (petal ? rand(4.5, 7.5) : rand(9, 16)) * this.settings.size,
        color: pick(petal ? PETAL_COLORS : LEAF_COLORS),
      }));
    }

    makeLeaf(x, y, petal, props) {
      return {
        kind: LEAF,
        petal,
        x,
        y,
        px: x,
        py: y,
        vx: this.wind,
        vy: 0,
        fall: petal ? rand(28, 50) : rand(38, 70),
        angle: rand(0, TAU),
        spin: rand(-2.5, 2.5),
        flip: rand(0, TAU),
        flipSpeed: rand(1.6, 3.6),
        sway: rand(12, 30),
        phase: rand(0, TAU),
        lift: 0,
        skip: null,
        ...props,
      };
    }

    addChunk(x, y, vx, vy, vol, from) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const r = clamp(Math.sqrt(vol) * rand(0.36, 0.5), 1.2, 4.8);
      // `skip` = the surface it broke off: it falls past that surface instead of re-landing.
      this.particles.push({ kind: CHUNK, x, y, px: x, py: y, vx, vy, vol, r, spin: rand(0, TAU), skip: from || null });
    }

    addSpray(x, y, vx, vy, water) {
      if (this.particles.length >= MAX_PARTICLES) return;
      this.particles.push({
        kind: SPRAY,
        x,
        y,
        px: x,
        py: y,
        vx,
        vy,
        water: Boolean(water),
        r: water ? rand(0.5, 1.0) : rand(0.6, 1.6),
        life: water ? rand(0.18, 0.4) : rand(0.35, 0.9),
      });
    }

    prewarm(weather) {
      // Fill the screen with weather already in flight instead of starting from an empty sky.
      const rateScale = this.settings.lowPower ? LOW_POWER_RATE : 1;
      const perSecond = weather.rate(this.settings.intensity) * rateScale * (this.width / 1000);
      const count = Math.min(MAX_PARTICLES * 0.6, perSecond * (this.height / weather.speed));
      for (let i = 0; i < count; i++) this.spawn(rand(0, this.height));
    }

    // ------------------------------------------------------------ simulation

    step(dt) {
      if (!this.width) return;
      if (this.settings.cloudLayerOnly) {
        this.time += dt;
        this.stepClouds(dt);
        return;
      }
      const weather = WEATHERS[this.settings.weather] || WEATHERS.clear;
      if (!this.warm) {
        this.prewarm(weather);
        this.warm = true;
      }
      this.time += dt;
      this.frame++;
      const t = this.time;
      const gusts = 0.55 * Math.sin(t * 0.23) + 0.3 * Math.sin(t * 0.61 + 1.3) + 0.15 * Math.sin(t * 1.7 + 0.4);
      this.wind = this.settings.wind * MAX_WIND + weather.gust * gusts;
      this.stepGust(dt);

      this.spawnCarry += weather.rate(this.settings.intensity) * (this.settings.lowPower ? LOW_POWER_RATE : 1) * (this.width / 1000) * dt;
      while (this.spawnCarry >= 1) {
        this.spawnCarry -= 1;
        this.spawn();
      }

      this.stepParticles(dt);
      this.stepBeads(dt);
      this.stepItems(dt);
      this.stepSnowmen(dt);
      this.melt(dt);
      for (const s of this.surfaces.values()) if (s.dirty) this.settle(s);
      this.stepLightning(dt);
      this.stepSanta(dt);
      this.stepClouds(dt);
      this.plow.step(dt);
    }

    stepClouds(dt) {
      if (!this.settings.clouds) return;
      if (this.width > 0) {
        const amount = this.settings.cloudAmount ?? 1;
        // Live weather: the real cloud cover sets how many clouds fill the sky. Clear sky = none,
        // overcast = a full sky. Cloud amount scales it, so ×1.0 matches the real cloud cover.
        const cover = Number.isFinite(this.settings.cloudCover) ? clamp(this.settings.cloudCover, 0, 1) : null;
        const count = cover === null
          ? Math.max(2, Math.round((this.width / 320) * amount))
          : Math.max(0, Math.round((this.width / 320) * amount * cover * 2));
        while (this.clouds.length < count) this.clouds.push(this.makeCloud(this.clouds.length));
        if (this.clouds.length > count) this.clouds.length = count;
      }
      const speedMul = this.settings.cloudSpeed ?? 1;
      // Live weather: clouds move at the real wind speed. ×1.0 = real wind, and each cloud keeps
      // its depth spread (near clouds look faster). Manual mode keeps the old base drift + wind.
      const realWind = Number.isFinite(this.settings.cloudWind)
        ? this.settings.cloudWind * this.width * speedMul
        : null;
      for (const c of this.clouds) {
        const drift = realWind === null
          ? c.speed * speedMul + this.wind * 0.35
          : realWind * (c.speed / CLOUD_BASE_SPEED);
        c.x += drift * dt;
        const margin = 220 * c.scale;
        if (c.x > this.width + margin) c.x = -margin;
        else if (c.x < -margin) c.x = this.width + margin;
      }
    }

    makeCloud(index) {
      const depth = Math.random(); // far clouds are small and slow, near clouds are large and fast
      return {
        x: rand(0, this.width), // start on screen so every cloud in the count is seen
        y: rand(6, Math.min(130, this.height * 0.18)),
        scale: 0.58 + depth * 0.72,
        speed: (4 + depth * 18) * rand(0.9, 1.1),
        alpha: 0.5 + depth * 0.38,
        spriteIndex: index % 3,
        flip: Math.random() < 0.5 ? -1 : 1,
      };
    }

    stepSanta(dt) {
      if (!this.settings.santa) {
        this.santa.active = false;
        return;
      }
      const st = this.santa;
      if (!st.active) {
        st.cooldown -= dt;
        if (st.cooldown <= 0) {
          st.active = true;
          st.dir = Math.random() < 0.7 ? 1 : -1;
          st.x = st.dir === 1 ? -220 : this.width + 220;
          st.y = rand(55, Math.min(180, this.height * 0.28));
          st.baseY = st.y;
        }
        return;
      }
      st.x += st.dir * 135 * dt;
      st.y = st.baseY + Math.sin(this.time * 1.8) * 14;
      if ((st.dir === 1 && st.x > this.width + 260) || (st.dir === -1 && st.x < -260)) {
        st.active = false;
        st.cooldown = rand(18, 40);
      }
    }

    stepParticles(dt) {
      const ps = this.particles;
      const W = this.width;
      const H = this.height;
      const t = this.time;
      const wind = this.wind;
      const speedMul = this.settings.speed || 1;
      const useMouseWind = this.settings.mouseWind && this.pointer && (performance.now() - this.pointerVel.at < 150);
      const px = this.pointer ? this.pointer.x : 0;
      const py = this.pointer ? this.pointer.y : 0;
      const pvx = this.pointerVel.vx;
      const pvy = this.pointerVel.vy;
      for (let i = ps.length - 1; i >= 0; i--) {
        const p = ps[i];
        p.px = p.x;
        p.py = p.y;
        if (useMouseWind && (p.kind === FLAKE || p.kind === LEAF)) {
          const dx = p.x - px;
          const dy = p.y - py;
          const dist2 = dx * dx + dy * dy;
          if (dist2 < 22500 && dist2 > 1) { // 150px radius
            const falloff = 1 - Math.sqrt(dist2) / 150;
            p.vx += pvx * falloff * dt * 2.2;
            p.y += pvy * falloff * dt * 0.6;
          }
        }
        if (p.kind === FLAKE) {
          const target = wind * (0.35 + 0.65 * p.depth) + Math.sin(t * p.swayF + p.phase) * p.swayA;
          p.vx += (target - p.vx) * Math.min(1, dt * 1.5);
          p.x += p.vx * dt;
          p.y += p.vy * speedMul * dt;
        } else if (p.kind === DROP) {
          p.vx += (wind * 1.4 - p.vx) * Math.min(1, dt * 4);
          if (p.vy < p.term) p.vy = Math.min(p.term, p.vy + GRAVITY * dt);
          p.x += p.vx * dt;
          p.y += p.vy * speedMul * dt;
          if (p.y >= p.glassY) {
            p.glassY = Infinity;
            const glass = this.glassAt(p.x, p.y);
            if (glass) {
              this.addBead(glass, p.x, p.y, rand(1.2, 3.0) * Math.sqrt(this.settings.size));
              removeAt(ps, i);
              continue;
            }
          }
          if (p.y >= p.deskY) {
            p.deskY = Infinity;
            const desk = this.rectByKey.get('wdesk');
            if (desk && this.onWallpaper(p.x, p.y)) {
              this.addBead(desk, p.x, p.y, rand(1.2, 3.0) * Math.sqrt(this.settings.size));
              this.addSpray(p.x, p.y - 1, rand(-55, 55), -rand(50, 130), true);
              removeAt(ps, i);
              continue;
            }
          }
        } else if (p.kind === LEAF) {
          p.flip += p.flipSpeed * dt;
          const broad = Math.abs(Math.cos(p.flip)); // 1 when the leaf is flat to the air
          const target = wind * 0.9 + Math.sin(p.flip * 0.5 + p.phase) * p.sway;
          p.vx += (target - p.vx) * Math.min(1, dt * 1.8);
          p.lift *= 1 - Math.min(1, dt * 1.5);
          p.vy = p.fall * (1.15 - 0.5 * broad) + p.lift;
          p.angle += p.spin * dt * (0.4 + broad);
          p.x += p.vx * dt;
          p.y += p.vy * speedMul * dt;
        } else if (p.kind === BALL) {
          p.vy += GRAVITY * dt;
          if (!p.target) p.vx *= 1 - Math.min(1, dt * 0.5);
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          if (p.target) {
            p.flight += dt;
            if (p.flight >= p.target.t) {
              this.splat(p);
              removeAt(ps, i);
              continue;
            }
          }
        } else {
          p.vy += GRAVITY * dt;
          p.vx *= 1 - Math.min(1, dt * 0.8);
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          if (p.kind === SPRAY) {
            p.life -= dt;
            if (p.life <= 0) {
              removeAt(ps, i);
              continue;
            }
          }
        }

        if (this.pointer && (p.kind === FLAKE || p.kind === DROP || p.kind === LEAF)) this.shelter(p, this.pointer);

        if (p.kind === FLAKE || p.kind === LEAF) {
          if (p.x < -20) p.px = p.x += W + 40;
          else if (p.x > W + 20) p.px = p.x -= W + 40;
        } else if (p.x < -100 || p.x > W + 100) {
          removeAt(ps, i);
          continue;
        }
        if (p.y > H + 40) {
          removeAt(ps, i);
          continue;
        }
        // (A thrown snowball flies at the glass, over everything, until it lands.)
        if (p.kind !== SPRAY && !(p.kind === BALL && p.target) && p.y > p.py) {
          const s = this.findHit(p);
          if (s) {
            this.land(p, s, this.hitCol);
            removeAt(ps, i);
          }
        }
      }
    }

    /**
     * The umbrella: anything that falls into the dome above the pointer is pushed back onto
     * its surface and nudged outward, so it slides around the canopy and drips off the rim.
     */
    shelter(p, ptr) {
      const cx = ptr.x;
      const cy = ptr.y + 8; // the canopy sits just over the tip of the pointer
      const dx = p.x - cx;
      const dy = p.y - cy;
      if (dy > 0 || dx * dx + dy * dy > UMBRELLA * UMBRELLA) return;
      const d = Math.hypot(dx, dy) || 1;
      const side = dx > 0.5 ? 1 : dx < -0.5 ? -1 : Math.random() < 0.5 ? -1 : 1;
      p.x = cx + (dx / d) * UMBRELLA + side * 1.5;
      p.y = cy + (dy / d) * UMBRELLA;
      if (p.kind === DROP) {
        p.vx = side * rand(90, 160);
        if (Math.random() < 0.18) this.addSpray(p.x, p.y - 1, side * rand(20, 80), -rand(30, 90), true);
      } else {
        p.vx += side * 14;
      }
      p.px = p.x; // the push must not count as crossing a surface
      p.py = p.y;
    }

    /** The highest surface the particle crossed this frame, or null. Sets this.hitCol. */
    findHit(p) {
      const bucket = this.buckets[Math.floor(p.x / BUCKET)];
      if (!bucket) return null;
      let best = null;
      let bestTop = Infinity;
      let bestCol = 0;
      for (let k = 0; k < bucket.length; k++) {
        const s = bucket[k];
        if (p.x < s.x || p.skip === s) continue;
        const c = Math.floor((p.x - s.x) / COL);
        if (c >= s.n || !s.vis[c]) continue;
        const top = s.edgeY(s.hang ? 0 : s.h[c]);
        if (p.py <= top && p.y >= top && top < bestTop) {
          best = s;
          bestTop = top;
          bestCol = c;
        }
      }
      if (!best) return null;
      if (best.kind !== 'ground') {
        // Distant flakes and drops mostly pass in front of the window instead of landing.
        let chance = 1;
        if (p.kind === FLAKE) chance = 0.2 + 0.75 * p.depth;
        else if (p.kind === DROP) chance = 0.15 + 0.6 * p.depth;
        else if (p.kind === LEAF) chance = 0.8;
        if (Math.random() > chance) {
          p.skip = best;
          return null;
        }
      }
      this.hitCol = bestCol;
      return best;
    }

    land(p, s, c) {
      if (p.kind === FLAKE) {
        const k = s.kind === 'ground' ? GROUND_ACCUMULATION : ACCUMULATION;
        const size = this.settings.size;
        this.deposit(s, c, (Math.PI * p.r * p.r * k) / (size * size), 1);
      } else if (p.kind === CHUNK) {
        this.deposit(s, c, p.vol * 0.85, 3);
        const puffs = Math.min(5, 1 + Math.floor(p.vol / 25));
        for (let i = 0; i < puffs; i++) this.addSpray(p.x, p.y - 1, rand(-70, 70) + p.vx * 0.2, -rand(40, 140));
      } else if (p.kind === DROP) {
        if (Math.random() < (s.kind === 'ground' ? 0.25 : 0.5) && this.particles.length < MAX_PARTICLES - 300) {
          const n = Math.random() < 0.35 ? 2 : 1;
          for (let i = 0; i < n; i++) this.addSpray(p.x, p.y - 1, rand(-55, 55) + p.vx * 0.1, -rand(50, 150), true);
        }
        if (s.h[c] > 0) {
          s.h[c] = Math.max(0, s.h[c] - 0.3); // rain eats into snow
          s.dirty = true;
        }
      } else if (p.kind === LEAF) {
        this.restItem(s, p);
      } else if (p.kind === BALL) {
        this.deposit(s, c, p.vol, 4);
        for (let i = 0; i < 8; i++) this.addSpray(p.x, p.y - 2, rand(-110, 110), -rand(40, 160));
        this.emit('splat');
      }
    }

    /** A thrown snowball reaches its target: a burst of powder and a splat stuck to the glass. */
    splat(p) {
      const { x, y } = p.target;
      for (let i = 0; i < 16; i++) {
        const a = rand(0, TAU);
        const v = rand(60, 220);
        this.addSpray(x, y, Math.cos(a) * v, Math.sin(a) * v - 60);
      }
      const glass = this.glassAt(x, y);
      if (glass) {
        if (this.beads.length >= MAX_BEADS) this.beads.shift();
        this.beads.push({ key: 'w' + glass.id, ox: x - glass.x, oy: y - glass.y, r: rand(8, 11), vy: 0, hold: 0, trail: 0, dead: false, splat: true, life: 0, seed: rand(0, 100) });
      }
      this.emit('splat');
    }

    deposit(s, c, area, spread) {
      const total = area / COL; // height if it all went into one column
      const add = (col, v) => {
        if (col < 0) s.spill[0] += v;
        else if (col >= s.n) s.spill[1] += v;
        else s.h[col] += v;
      };
      if (spread <= 1) {
        // A flake settles into a soft little mound rather than a spike.
        add(c - 2, total * 0.11);
        add(c - 1, total * 0.22);
        add(c, total * 0.34);
        add(c + 1, total * 0.22);
        add(c + 2, total * 0.11);
      } else {
        let sum = 0;
        for (let k = -spread; k <= spread; k++) sum += spread + 1 - Math.abs(k);
        for (let k = -spread; k <= spread; k++) add(c + k, (total * (spread + 1 - Math.abs(k))) / sum);
      }
      s.dirty = true;
      s.snow = true;
    }

    /** Lets a pile slump to a natural slope and tip over its ends when it is full. */
    settle(s) {
      const h = s.h;
      const n = s.n;
      const caps = s.caps;
      let moved = false;

      for (let pass = 0; pass < 2; pass++) {
        const forward = ((pass + this.frame) & 1) === 0;
        for (let k = 0; k < n - 1; k++) {
          const c = forward ? k : n - 2 - k;
          const d = h[c] - h[c + 1];
          if (d > SLOPE) {
            const m = (d - SLOPE) * 0.5;
            h[c] -= m;
            h[c + 1] += m;
            moved = true;
          } else if (d < -SLOPE) {
            const m = (-d - SLOPE) * 0.5;
            h[c] += m;
            h[c + 1] -= m;
            moved = true;
          }
        }
      }

      // A full pile pushes its excess toward the nearer end, filling any dips on the way;
      // whatever reaches the end tips over.
      const mid = n >> 1;
      let carry = 0;
      for (let c = mid - 1; c >= 0; c--) {
        h[c] += carry;
        carry = Math.max(0, h[c] - caps[c]);
        h[c] -= carry;
        if (carry > 0) moved = true;
      }
      s.spill[0] += carry;
      carry = 0;
      for (let c = mid; c < n; c++) {
        h[c] += carry;
        carry = Math.max(0, h[c] - caps[c]);
        h[c] -= carry;
        if (carry > 0) moved = true;
      }
      s.spill[1] += carry;

      if (s.kind !== 'ground') {
        const totalSpill = (s.spill[0] + s.spill[1]) * COL;
        if (totalSpill >= 6) {
          s.spill[0] = 0;
          s.spill[1] = 0;

          // Find outermost visible columns so edge-snapped windows still spill
          let leftCol = 0;
          while (leftCol < n && !s.vis[leftCol]) leftCol++;
          let rightCol = n - 1;
          while (rightCol >= 0 && !s.vis[rightCol]) rightCol--;

          const canLeft = leftCol < n && s.vis[leftCol];
          const canRight = rightCol >= 0 && s.vis[rightCol];

          const ly = s.edgeY(h[leftCol]);
          const ry = s.edgeY(h[rightCol]);
          if (canLeft && canRight) {
            const halfVol = totalSpill * 0.5;
            const lx = s.x + leftCol * COL - 3;
            const rx = s.x + (rightCol + 1) * COL + 3;
            this.addChunk(lx, ly, -rand(12, 28), 0, halfVol, s);
            this.addChunk(rx, ry, rand(12, 28), 0, halfVol, s);
          } else if (canLeft) {
            const lx = s.x + leftCol * COL - 3;
            this.addChunk(lx, ly, -rand(12, 28), 0, totalSpill, s);
          } else if (canRight) {
            const rx = s.x + (rightCol + 1) * COL + 3;
            this.addChunk(rx, ry, rand(12, 28), 0, totalSpill, s);
          }
        }
      } else {
        s.spill[0] = 0;
        s.spill[1] = 0;
      }

      if (!moved) s.dirty = false;
    }

    /** Breaks columns [c0, c1) of a surface loose: snow as falling clumps, leaves blown off. */
    shedColumns(s, c0, c1, vx, vy) {
      // The load is mostly left behind by a fast drag, so it only picks up a little speed.
      const pvx = clamp(vx * 0.18, -260, 260);
      const pvy = clamp(Math.min(0, vy) * 0.25, -260, 0);

      if (s.items.length) {
        const x0 = s.x + c0 * COL;
        const x1 = s.x + c1 * COL;
        const keep = [];
        for (const it of s.items) {
          const x = s.x + it.ox;
          if (x < x0 || x >= x1) keep.push(it);
          else if (s.kind !== 'ground' && s.visibleAt(x)) this.liftItem(s, it, pvx + rand(-30, 30), -rand(0, 50));
        }
        s.items = keep;
      }

      if (s.kind === 'ground') {
        s.h.fill(0, c0, c1);
        return;
      }
      let c = c0;
      while (c < c1) {
        // Uneven clumps: 2 to 5 columns each.
        const end = Math.min(c + 2 + Math.floor(Math.random() * 4), c1);
        let vol = 0;
        let top = 0;
        let visible = false;
        for (let k = c; k < end; k++) {
          vol += s.h[k] * COL;
          top = Math.max(top, s.h[k]);
          visible = visible || s.vis[k] === 1;
          s.h[k] = 0;
        }
        // Snow hidden behind another window can't be drawn falling in front of it.
        if (vol >= 2 && visible) {
          const x = s.x + ((c + end) / 2) * COL + rand(-1.5, 1.5);
          const drop = top * rand(0.15, 0.9);
          const y = s.edgeY(drop);
          this.addChunk(x, y, pvx + rand(-40, 40), pvy - rand(0, 90), vol, s);
          const puffs = Math.random() < 0.7 ? 1 + Math.floor(Math.random() * 2) : 0;
          for (let i = 0; i < puffs; i++) this.addSpray(x, s.edgeY(drop + rand(0, top * 0.5)), pvx + rand(-60, 60), -rand(20, 130));
        }
        c = end;
      }
    }

    // --- leaves and petals at rest

    restItem(s, p) {
      const cap = s.kind === 'ground' ? Math.ceil(s.w / 9) : Math.ceil(s.w / 15);
      if (s.items.length >= cap) {
        const oldest = s.items.shift();
        if (s.kind !== 'ground') this.liftItem(s, oldest, rand(-20, 20), -rand(10, 30)); // nudged off by the newcomer
      }
      s.items.push({ ox: p.x - s.x, tilt: rand(-0.3, 0.3), squash: rand(0.4, 0.6), size: p.size, petal: p.petal, color: p.color, age: 0 });
    }

    liftItem(s, it, vx, vy) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const x = s.x + it.ox;
      const y = s.edgeY(s.heightAt(x) + it.size * 0.2);
      const leaf = this.makeLeaf(x, y, it.petal, { size: it.size, color: it.color, angle: Math.PI / 2 + it.tilt, lift: vy, skip: s });
      leaf.vx = vx;
      this.particles.push(leaf);
    }

    stepItems(dt) {
      const gust = Math.abs(this.wind);
      for (const s of this.surfaces.values()) {
        if (!s.items.length) continue;
        for (let i = s.items.length - 1; i >= 0; i--) {
          const it = s.items[i];
          it.age += dt;
          if (s.kind === 'ground' && it.age > 150) {
            s.items.splice(i, 1); // ground leaves fade away after a while
            continue;
          }
          // Strong gusts pick resting leaves back up.
          if (gust > 30 && Math.random() < ((gust - 30) / 260) * dt && s.visibleAt(s.x + it.ox)) {
            s.items.splice(i, 1);
            this.liftItem(s, it, this.wind * rand(0.8, 1.3), -rand(30, 80));
          }
        }
      }
    }

    // --- raindrops on glass

    addBead(rect, x, y, r) {
      const key = 'w' + rect.id;
      const ox = x - rect.x;
      const oy = y - rect.y;
      for (const b of this.beads) {
        if (b.key === key && Math.abs(b.ox - ox) < b.r + r && Math.abs(b.oy - oy) < b.r + r) {
          b.r = Math.min(6.5, Math.hypot(b.r, r)); // joins a drop that is already there
          return;
        }
      }
      if (this.beads.length >= MAX_BEADS) this.beads.shift();
      this.beads.push({ key, ox, oy, r, vy: 0, hold: rand(0.4, 3), trail: 0, dead: false });
    }

    stepBeads(dt) {
      if (!this.beads.length) return;
      const wet = this.settings.weather === 'rain' || this.settings.weather === 'storm';
      const beads = this.beads;
      for (const b of beads) {
        if (b.dead) continue;
        const rect = this.rectByKey.get(b.key);
        if (!rect) {
          b.dead = true;
          continue;
        }
        if (b.splat) {
          // A snowball splat slides slowly down the glass and melts away.
          b.life += dt;
          b.oy += (3 + b.life * 1.5) * dt;
          if (b.life > 10 || b.oy > rect.h - 6) b.dead = true;
          continue;
        }
        // Drops dry up when the rain stops; the tiny ones left in trails always fade.
        if (!wet || b.r < 1.1) {
          b.r -= dt * (wet ? 0.02 : 0.06);
          if (b.r < 0.5) {
            b.dead = true;
            continue;
          }
        }
        // Heavy enough to run down the glass, in fits and starts; once running it keeps
        // going until the trail it leaves behind has used it up.
        if (b.r > 2.75) b.running = true;
        else if (b.r < 2.1) b.running = false;
        if (!b.running) continue;
        b.hold -= dt;
        if (b.hold > 0) continue;
        b.vy = Math.min(b.vy + 60 * dt, 25 + b.r * 9);
        if (Math.random() < dt * 0.6) {
          b.vy = 0;
          b.hold = rand(0.1, 0.6);
        }
        const dy = b.vy * dt;
        b.oy += dy;
        b.ox += Math.sin(b.oy * 0.15 + b.r) * 0.08;
        b.trail += dy;
        if (b.trail > 7) {
          b.trail = 0;
          b.r -= 0.05;
          if (beads.length < MAX_BEADS && Math.random() < 0.6) {
            beads.push({ key: b.key, ox: b.ox + rand(-0.6, 0.6), oy: b.oy - rand(3, 6), r: rand(0.8, 1.3), vy: 0, hold: 99, trail: 0, dead: false });
          }
        }
        // Swallow the droplets in its path.
        for (const o of beads) {
          if (o === b || o.dead || o.key !== b.key) continue;
          if (o.oy > b.oy - b.r && o.oy < b.oy + b.r + 1 && Math.abs(o.ox - b.ox) < b.r + o.r * 0.5) {
            b.r = Math.min(7, Math.hypot(b.r, o.r));
            o.dead = true;
          }
        }
        if (b.oy > rect.h - 3) {
          b.dead = true; // runs off the bottom edge
          this.dropFromGlass(rect, b);
        }
      }
      this.beads = beads.filter((b) => !b.dead);
    }

    /** Beads whose window moved, shrank or went away run off as falling drops. */
    releaseBeads(rectByKey) {
      if (!this.beads.length) return;
      const keep = [];
      for (const b of this.beads) {
        const was = this.rectByKey.get(b.key);
        const now = rectByKey.get(b.key);
        const still = was && now && now.x === was.x && now.y === was.y && b.ox < now.w - 1 && b.oy < now.h - 2;
        if (still) keep.push(b);
        else if (was) this.dropFromGlass(was, b);
      }
      this.beads = keep;
    }

    dropFromGlass(rect, b) {
      if (this.particles.length >= MAX_PARTICLES) return;
      const x = rect.x + b.ox;
      const y = rect.y + b.oy;
      if (b.splat) {
        this.addChunk(x, y, rand(-20, 20), 0, 60, null);
        return;
      }
      this.particles.push({ kind: DROP, x, y, px: x, py: y, vx: 0, vy: 120, term: 700, depth: 0.5, glassY: Infinity, deskY: Infinity, skip: null });
    }

    // --- melting and lightning

    melt(dt) {
      const weather = this.settings.weather;
      if (weather === 'snow') return;
      const isWet = weather === 'rain' || weather === 'storm';
      const baseRate = isWet ? 0.12 : 0.035;
      const groundRate = this.settings.keepGroundSnow ? (isWet ? 0.03 : 0.004) : baseRate;
      for (const s of this.surfaces.values()) {
        if (!s.snow) continue;
        const amount = (s.kind === 'ground' ? groundRate : baseRate) * dt;
        let any = false;
        for (let c = 0; c < s.n; c++) {
          if (s.h[c] > 0) {
            s.h[c] = Math.max(0, s.h[c] - amount);
            any = true;
          }
        }
        s.snow = any;
      }
    }

    stepLightning(dt) {
      if (this.settings.weather === 'storm' && this.settings.lightning) {
        this.nextBolt -= dt;
        if (this.nextBolt <= 0) {
          this.nextBolt = rand(5, 16);
          this.flashes.push({ t: 0, peak: rand(0.14, 0.24) });
          if (Math.random() < 0.7) this.flashes.push({ t: -rand(0.12, 0.28), peak: rand(0.06, 0.14) });
          this.emit('thunder');
        }
      }
      let flash = 0;
      for (const f of this.flashes) {
        f.t += dt;
        if (f.t >= 0) flash = Math.max(flash, f.peak * Math.exp(-f.t * 12));
      }
      if (this.flashes.length) this.flashes = this.flashes.filter((f) => f.t < 0.6);
      this.flash = flash;
    }

    // ------------------------------------------------------------ drawing

    clearCanvas() {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    draw() {
      const ctx = this.ctx;
      const d = this.dpr;
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.clearRect(0, 0, this.width, this.height);

      if (this.settings.cloudLayerOnly) {
        if (this.settings.clouds) {
          if (this.settings.sunMoon) this.celestial = this.computeCelestial();
          this.drawClouds();
        }
        return;
      }

      if (this.settings.icicles) this.drawIcicles();
      ctx.save();
      // A soft shadow gives white snow an edge against white windows.
      // (Canvas shadows are in device pixels and ignore the transform.)
      ctx.shadowColor = 'rgba(20, 32, 56, 0.32)';
      ctx.shadowBlur = 3 * d;
      ctx.shadowOffsetY = d;
      for (const s of this.surfaces.values()) this.drawPile(s);
      this.drawChunks();
      this.drawBalls();
      ctx.restore();

      for (const s of this.surfaces.values()) if (s.items.length) this.drawItems(s);
      ctx.setTransform(d, 0, 0, d, 0, 0);
      this.drawSnowmen();

      this.plow.draw(ctx);
      this.drawLeaves();
      ctx.setTransform(d, 0, 0, d, 0, 0);
      if (this.settings.sunMoon) this.drawSunMoon();
      if (this.settings.clouds) this.drawClouds();
      if (this.settings.santa && this.santa.active) this.drawSanta();
      this.drawFlakes();
      if (this.settings.frost) this.drawFrost();

      const maskWindows = this.settings.behindWindows && this.report && this.report.windows && this.report.windows.length;
      const maskDock = this.settings.behindTaskbar && this.report && this.report.dock;
      if (maskWindows || maskDock) {
        ctx.save();
        ctx.setTransform(d, 0, 0, d, 0, 0);
        ctx.globalCompositeOperation = 'destination-out';
        ctx.fillStyle = '#000000';
        const ox = this.origin.x;
        const oy = this.origin.y;
        if (maskWindows) {
          for (let i = 0; i < this.report.windows.length; i++) {
            const w = this.report.windows[i];
            const lx = w.x - ox;
            const ly = w.y - oy;
            if (lx + w.w > 0 && lx < this.width && ly + w.h > 0 && ly < this.height) {
              if (typeof ctx.roundRect === 'function') {
                ctx.beginPath();
                ctx.roundRect(lx, ly, w.w, w.h, 8);
                ctx.fill();
              } else {
                ctx.fillRect(lx, ly, w.w, w.h);
              }
            }
          }
        }
        if (maskDock) {
          const docks = Array.isArray(this.report.dock) ? this.report.dock : [this.report.dock];
          for (let i = 0; i < docks.length; i++) {
            const dk = docks[i];
            if (!dk) continue;
            const lx = dk.x - ox;
            const ly = dk.y - oy;
            if (lx + dk.w > 0 && lx < this.width && ly + dk.h > 0 && ly < this.height) {
              ctx.fillRect(lx, ly, dk.w, dk.h);
            }
          }
        }
        ctx.restore();
      }

      // Falling rain streaks pass in front of everything, so rain is visible over windows
      // too. The behind-windows mask only hides snow and splashes, not the rain lines.
      ctx.setTransform(d, 0, 0, d, 0, 0);
      this.drawDrops();
      // Raindrops on window glass belong on the glass. Draw them after the behind-windows
      // mask so it does not erase them.
      this.drawBeads();

      if (this.flash > 0.004) {
        ctx.fillStyle = `rgba(228, 235, 255, ${this.flash.toFixed(3)})`;
        ctx.fillRect(0, 0, this.width, this.height);
      }
    }

    drawPile(s) {
      const ctx = this.ctx;
      const { h, vis, tex, n } = s;
      const flip = s.hang;
      if (flip) {
        // Draw hanging piles (top taskbar) below their ledge instead of above it.
        ctx.save();
        ctx.translate(0, s.y);
        ctx.scale(1, -1);
        ctx.translate(0, -s.y);
      }
      const MIN = 0.4;
      const height = (k) => h[k] + tex[k] * Math.min(h[k], 8) * 0.16;
      const base = s.y + 0.5;
      let any = false;
      let c = 0;
      while (c < n) {
        if (!vis[c] || h[c] < MIN) {
          c++;
          continue;
        }
        let e = c;
        while (e < n && vis[e] && h[e] >= MIN) e++;
        if (!any) {
          ctx.beginPath();
          any = true;
        }
        // Smooth outline through the column centres (midpoint quadratic curves).
        const x0 = s.x + c * COL;
        const x1 = s.x + e * COL;
        let px = x0;
        let py = s.y - height(c) * 0.55;
        ctx.moveTo(x0, base);
        ctx.lineTo(px, py);
        for (let k = c; k < e; k++) {
          const x = s.x + (k + 0.5) * COL;
          const y = s.y - height(k);
          ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
          px = x;
          py = y;
        }
        const ey = s.y - height(e - 1) * 0.55;
        ctx.quadraticCurveTo(px, py, (px + x1) / 2, (py + ey) / 2);
        ctx.lineTo(x1, ey);
        ctx.lineTo(x1, base);
        ctx.closePath();
        c = e;
      }
      if (!any) {
        if (flip) ctx.restore();
        return;
      }
      const grad = ctx.createLinearGradient(0, s.y - 7, 0, base);
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.55, '#f3f8fd');
      grad.addColorStop(1, '#c9d7e8');
      ctx.fillStyle = grad;
      ctx.fill();
      if (flip) ctx.restore();
    }

    drawChunks() {
      const ctx = this.ctx;
      let any = false;
      for (const p of this.particles) {
        if (p.kind !== CHUNK) continue;
        if (!any) {
          ctx.beginPath();
          any = true;
        }
        ctx.moveTo(p.x + p.r, p.y);
        ctx.arc(p.x, p.y, p.r, 0, TAU);
        const r2 = p.r * 0.62;
        const ax = p.x + Math.cos(p.spin) * p.r * 0.7;
        const ay = p.y + Math.sin(p.spin) * p.r * 0.5;
        ctx.moveTo(ax + r2, ay);
        ctx.arc(ax, ay, r2, 0, TAU);
      }
      if (!any) return;
      ctx.fillStyle = '#f7fafd';
      ctx.fill();
    }

    drawItems(s) {
      for (const it of s.items) {
        const x = s.x + it.ox;
        if (!s.visibleAt(x)) continue;
        const alpha = s.kind === 'ground' && it.age > 140 ? Math.max(0, (150 - it.age) / 10) : 1;
        const y = s.edgeY(s.heightAt(x) + it.size * 0.18);
        this.drawLeafShape(x, y, it.size, Math.PI / 2 + it.tilt, it.squash, it.color, it.petal, alpha);
      }
    }

    drawLeaves() {
      for (const p of this.particles) {
        if (p.kind !== LEAF) continue;
        this.drawLeafShape(p.x, p.y, p.size, p.angle, 0.25 + 0.75 * Math.abs(Math.cos(p.flip)), p.color, p.petal, 1);
      }
    }

    drawLeafShape(x, y, size, angle, squash, color, petal, alpha) {
      const ctx = this.ctx;
      const d = this.dpr;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      // Rotate, then squash across the leaf to fake it tumbling in 3D.
      ctx.setTransform(d * cos * squash, d * sin * squash, -d * sin, d * cos, d * x, d * y);
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      leafPath(ctx, size, petal);
      ctx.fillStyle = color;
      ctx.fill();
      if (!petal) {
        ctx.beginPath();
        ctx.moveTo(0, -size * 0.5);
        ctx.lineTo(0, size * 0.72);
        ctx.strokeStyle = 'rgba(70, 30, 10, 0.45)';
        ctx.lineWidth = Math.max(0.6, size * 0.06);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    drawDrops() {
      const ctx = this.ctx;
      const size = this.settings.size;
      ctx.lineCap = 'round';
      // Three depth layers: far drops are thin and faint, near ones longer and brighter.
      for (let layer = 0; layer < 3; layer++) {
        let any = false;
        const k = 0.02 + 0.008 * layer; // streak length, in seconds of travel
        for (const p of this.particles) {
          if (p.kind !== DROP || Math.min(2, Math.floor(p.depth * 3)) !== layer) continue;
          if (!any) {
            ctx.beginPath();
            any = true;
          }
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - p.vx * k, p.y - p.vy * k);
        }
        if (!any) continue;
        ctx.strokeStyle = `rgba(198, 214, 238, ${0.28 + layer * 0.18})`;
        ctx.lineWidth = (0.8 + layer * 0.4) * size;
        ctx.stroke();
      }
    }

    drawBeads() {
      if (!this.beads.length) return;
      const ctx = this.ctx;
      for (const b of this.beads) {
        const rect = this.rectByKey.get(b.key);
        if (!rect) continue;
        const x = rect.x + b.ox;
        const y = rect.y + b.oy;
        if (rect.id === 'desk') {
          if (!this.onWallpaper(x, y)) continue; // hidden by a window or the taskbar
        } else if (this.glassAt(x, y) !== rect) continue; // covered by something in front
        if (b.splat) {
          this.drawSplat(x, y, b);
          continue;
        }
        const d = b.r * 3;
        const stretch = b.vy > 5 ? 1.25 : 1; // running drops elongate a little
        ctx.drawImage(this.beadSprite, x - d / 2, y - (d * stretch) / 2, d, d * stretch);
      }
    }

    /** A snowball splat on glass: a lumpy white blob with a little trail where it slid. */
    drawSplat(x, y, b) {
      const ctx = this.ctx;
      const fade = b.life < 8 ? 1 : Math.max(0, (10 - b.life) / 2);
      const k = 1 - Math.min(0.45, b.life * 0.04); // it shrinks as it melts
      const blob = (dx, dy) => {
        ctx.beginPath();
        ctx.arc(x + dx, y + dy, b.r * k, 0, TAU);
        for (let i = 0; i < 7; i++) {
          const a = b.seed + i * 0.9;
          const rr = b.r * k * (0.35 + 0.25 * Math.sin(b.seed * 3 + i));
          ctx.moveTo(x + dx + Math.cos(a) * b.r * k * 0.95 + rr, y + dy + Math.sin(a) * b.r * k * 0.95);
          ctx.arc(x + dx + Math.cos(a) * b.r * k * 0.95, y + dy + Math.sin(a) * b.r * k * 0.95, rr, 0, TAU);
        }
        const trailY = y + dy - Math.min(28, b.life * 4);
        ctx.moveTo(x + dx + b.r * 0.3 * k, trailY);
        ctx.arc(x + dx, trailY, b.r * 0.3 * k, 0, TAU);
      };
      ctx.globalAlpha = fade * 0.35;
      ctx.fillStyle = '#1c2a44';
      blob(0, 1.5);
      ctx.fill();
      ctx.globalAlpha = fade;
      ctx.fillStyle = '#f6f9fd';
      blob(0, 0);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    drawBalls() {
      const ctx = this.ctx;
      for (const p of this.particles) {
        if (p.kind !== BALL) continue;
        const grad = ctx.createRadialGradient(p.x - p.r * 0.35, p.y - p.r * 0.4, p.r * 0.1, p.x, p.y, p.r);
        grad.addColorStop(0, '#ffffff');
        grad.addColorStop(1, '#d4dfec');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, TAU);
        ctx.fill();
      }
    }

    drawSnowmen() {
      const ctx = this.ctx;
      for (const m of this.snowmen) {
        const s = m.surface;
        const x = s.x + m.ox;
        if (!s.visibleAt(x)) continue;
        const base = s.y - s.heightAt(x) + 2;
        const grow = clamp(m.age / 2.2, 0, 1); // it builds itself over ~2 seconds
        const k = m.scale * 1.2 * (1 - 0.3 * m.melt);
        const r1 = 14 * k * clamp(grow / 0.35, 0, 1);
        const r2 = 10 * k * clamp((grow - 0.3) / 0.25, 0, 1);
        const r3 = 7.5 * k * clamp((grow - 0.5) / 0.22, 0, 1);
        const dress = clamp((grow - 0.72) / 0.28, 0, 1);
        const y1 = -r1 * 0.92;
        const y2 = y1 - r1 * 0.78 - r2 * 0.8;
        const y3 = y2 - r2 * 0.78 - r3 * 0.85;

        // Notice the pointer: wave when it comes near, and look at it.
        let wave = 0;
        let lookX = 0;
        let lookY = 0;
        if (this.pointer) {
          const dx = this.pointer.x - x;
          const dy = this.pointer.y - (base + y3);
          wave = Math.max(0, 1 - Math.hypot(dx, dy) / 170);
          lookX = clamp(dx / 160, -1, 1);
          lookY = clamp(dy / 160, -1, 1);
        }
        const tilt = m.melt * 0.3 * m.facing + Math.sin(m.age * 1.3 + m.seed) * 0.012;

        ctx.save();
        ctx.translate(x, base);
        ctx.rotate(tilt);
        ctx.shadowColor = 'rgba(20, 32, 56, 0.3)';
        ctx.shadowBlur = 3 * this.dpr;
        ctx.shadowOffsetY = this.dpr;

        const ball = (cy, r) => {
          if (r <= 0.3) return;
          const grad = ctx.createRadialGradient(-r * 0.35, cy - r * 0.4, r * 0.1, 0, cy, r);
          grad.addColorStop(0, '#ffffff');
          grad.addColorStop(1, '#d6e0ed');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(0, cy, r, 0, TAU);
          ctx.fill();
        };
        ball(y1, r1);
        ball(y2, r2);
        ball(y3, r3);
        ctx.shadowColor = 'transparent';

        if (dress > 0) {
          ctx.globalAlpha = dress;
          ctx.lineCap = 'round';
          // stick arms (the right one waves)
          ctx.strokeStyle = '#6b4325';
          ctx.lineWidth = 1.6 * k;
          const arm = (side, angle) => {
            const sx = side * r2 * 0.85;
            const ex = sx + side * Math.cos(angle) * 14 * k;
            const ey = y2 - Math.sin(angle) * 14 * k;
            ctx.beginPath();
            ctx.moveTo(sx, y2);
            ctx.lineTo(ex, ey);
            ctx.moveTo(sx + side * Math.cos(angle) * 9 * k, y2 - Math.sin(angle) * 9 * k);
            ctx.lineTo(sx + side * Math.cos(angle + 0.7) * 13 * k, y2 - Math.sin(angle + 0.7) * 13 * k);
            ctx.stroke();
          };
          arm(-1, 0.45);
          arm(1, 0.45 + wave * (0.6 + 0.5 * Math.sin(m.age * 12)));
          // coal buttons
          ctx.fillStyle = '#23262e';
          for (const by of [y2 - r2 * 0.25, y2 + r2 * 0.3]) {
            ctx.beginPath();
            ctx.arc(0, by, 1.2 * k, 0, TAU);
            ctx.fill();
          }
          // scarf
          ctx.fillStyle = m.scarf;
          ctx.beginPath();
          ctx.ellipse(0, y2 - r2 * 0.8, r3 * 1.05, 2.2 * k, 0, 0, TAU);
          ctx.fill();
          ctx.beginPath();
          ctx.roundRect(m.facing * r3 * 0.35, y2 - r2 * 0.8, 3.2 * k, 9 * k, 1.2 * k);
          ctx.fill();
          // eyes (they blink) and a carrot nose, all turned toward the pointer
          const ex = lookX * 1.4 * k;
          const ey = y3 - 1.6 * k + lookY * 1 * k;
          ctx.fillStyle = '#23262e';
          for (const side of [-1, 1]) {
            ctx.beginPath();
            if (m.blink < 0) ctx.ellipse(side * 2.6 * k + ex, ey, 1.2 * k, 0.3 * k, 0, 0, TAU);
            else ctx.arc(side * 2.6 * k + ex, ey, 1.15 * k, 0, TAU);
            ctx.fill();
          }
          const noseDir = Math.abs(lookX) > 0.15 ? Math.sign(lookX) : m.facing;
          ctx.fillStyle = '#f08a24';
          ctx.beginPath();
          ctx.moveTo(ex, y3 + 0.4 * k);
          ctx.lineTo(ex + noseDir * 7 * k, y3 + 1.4 * k);
          ctx.lineTo(ex, y3 + 2.2 * k);
          ctx.closePath();
          ctx.fill();
          // hat
          const top = y3 - r3 * 0.85;
          if (m.hat === 'top') {
            ctx.fillStyle = '#1d2029';
            ctx.fillRect(-8 * k, top - 1.2 * k, 16 * k, 2.4 * k);
            ctx.fillRect(-5.2 * k, top - 10 * k, 10.4 * k, 9 * k);
            ctx.fillStyle = m.scarf;
            ctx.fillRect(-5.2 * k, top - 3.4 * k, 10.4 * k, 1.8 * k);
          } else if (m.hat === 'beanie') {
            ctx.fillStyle = m.scarf;
            ctx.beginPath();
            ctx.ellipse(0, top + 1.5 * k, r3 * 0.95, r3 * 0.75, 0, Math.PI, 0);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(0, top - r3 * 0.7 + 1 * k, 2.2 * k, 0, TAU);
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        }
        ctx.restore();
      }
    }

    drawFlakes() {
      const ctx = this.ctx;
      const sprite = this.flakeSprite;
      const rainbow = this.settings.rainbow;
      const ornaments = this.settings.ornaments;
      for (const p of this.particles) {
        if (p.kind !== FLAKE && p.kind !== SPRAY) continue;
        const alpha = p.kind === SPRAY ? Math.min(1, p.life * 2.5) * (p.water ? 0.7 : 0.9) : p.alpha;
        ctx.globalAlpha = alpha;
        if (p.kind === FLAKE && ornaments && p.ornament === 'star') {
          const r = p.r * 2.2;
          const rot = this.time * 1.4 + p.phase;
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(rot);
          ctx.fillStyle = rainbow ? `hsl(${p.hue}, 85%, 78%)` : (p.ornamentColor || '#ffd166');
          ctx.beginPath();
          for (let k = 0; k < 8; k++) {
            const rad = k % 2 === 0 ? r : r * 0.42;
            const a = (k * Math.PI) / 4;
            if (k === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
            else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
          }
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        } else if (p.kind === FLAKE && ornaments && p.ornament === 'bauble') {
          const r = Math.max(2.5, p.r * 1.7);
          ctx.fillStyle = rainbow ? `hsl(${p.hue}, 80%, 70%)` : (p.ornamentColor || '#ef476f');
          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, TAU);
          ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.65)';
          ctx.beginPath();
          ctx.arc(p.x - r * 0.3, p.y - r * 0.3, r * 0.28, 0, TAU);
          ctx.fill();
        } else if (p.kind === FLAKE && rainbow) {
          ctx.fillStyle = `hsl(${p.hue}, 85%, 82%)`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r * 1.05, 0, TAU);
          ctx.fill();
        } else if (p.kind === SPRAY || p.r < 0.85) {
          // Powder and tiny far flakes are soft specks.
          const d = p.r * 3.2;
          ctx.drawImage(sprite, p.x - d / 2, p.y - d / 2, d, d);
        } else {
          // Bigger flakes are six-armed crystals that drift and turn as they fall.
          const d = p.r * 4.4;
          const crystal = this.flakeCrystals[p.crystal % CRYSTALS];
          const rot = p.phase + this.time * (0.25 + p.depth * 0.45);
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(rot);
          ctx.drawImage(crystal, -d / 2, -d / 2, d, d);
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
    }

    drawIcicles() {
      const ctx = this.ctx;
      const sprite = this.icicleSprite;
      for (const s of this.surfaces.values()) {
        if (s.kind !== 'window' || !s.snow) continue;
        for (let c = 1; c < s.n - 1; c += 3) {
          if (!s.vis[c] || s.h[c] < 2.5) continue;
          const len = clamp(s.h[c] * 1.9 + s.tex[c] * 7, 5, 22);
          const x = s.x + c * COL;
          const y = s.y;
          const hw = 1.6 + (s.tex[c] > 0.5 ? 0.8 : 0);
          ctx.drawImage(sprite, x - hw, y, hw * 2, len);
        }
      }
    }

    drawFrost() {
      const ctx = this.ctx;
      const W = this.width;
      const H = this.height;
      const rOuter = Math.hypot(W, H) * 0.55;
      const rInner = Math.min(W, H) * 0.32;
      const grad = ctx.createRadialGradient(W * 0.5, H * 0.5, rInner, W * 0.5, H * 0.5, rOuter);
      grad.addColorStop(0, 'rgba(215, 238, 255, 0)');
      grad.addColorStop(0.62, 'rgba(205, 232, 255, 0.06)');
      grad.addColorStop(0.86, 'rgba(215, 240, 255, 0.18)');
      grad.addColorStop(1, 'rgba(232, 247, 255, 0.36)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
    }

    drawSanta() {
      const ctx = this.ctx;
      const st = this.santa;
      ctx.save();
      ctx.translate(st.x, st.y);
      if (st.dir === -1) ctx.scale(-1, 1);

      // Twinkling stardust trail behind sleigh
      for (let i = 0; i < 10; i++) {
        const tx = -28 - i * 11;
        const ty = Math.sin(this.time * 6 + i) * 5 + 4;
        ctx.fillStyle = `rgba(255, 224, 130, ${Math.max(0.1, 0.7 - i * 0.06)})`;
        ctx.beginPath();
        ctx.arc(tx, ty, 2.2 - i * 0.15, 0, TAU);
        ctx.fill();
      }

      // Sleigh runners & body
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-24, 12);
      ctx.lineTo(14, 12);
      ctx.quadraticCurveTo(22, 12, 24, 5);
      ctx.stroke();

      ctx.fillStyle = '#c1121f';
      ctx.beginPath();
      ctx.moveTo(-20, 9);
      ctx.lineTo(14, 9);
      ctx.lineTo(18, -2);
      ctx.lineTo(-10, -2);
      ctx.lineTo(-18, -8);
      ctx.lineTo(-22, -6);
      ctx.closePath();
      ctx.fill();

      // Santa silhouette & hat
      ctx.fillStyle = '#d90429';
      ctx.beginPath();
      ctx.arc(-4, -6, 6, 0, TAU);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(-3, -12, 3.8, 0, TAU);
      ctx.fill();
      ctx.fillStyle = '#d90429';
      ctx.beginPath();
      ctx.moveTo(-7, -13);
      ctx.lineTo(-2, -21);
      ctx.lineTo(1, -13);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(-2, -21, 1.6, 0, TAU);
      ctx.fill();

      // Reins
      ctx.strokeStyle = 'rgba(255, 215, 130, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(14, -1);
      ctx.lineTo(80, 0);
      ctx.stroke();

      // Two reindeer
      for (let r = 0; r < 2; r++) {
        const rx = 44 + r * 34;
        const ry = Math.sin(this.time * 8 + r * 1.5) * 2.5;
        ctx.fillStyle = '#6f4e37';
        ctx.beginPath();
        ctx.ellipse(rx, ry + 2, 9, 4.5, 0, 0, TAU);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(rx + 8, ry - 4, 3.5, 0, TAU);
        ctx.fill();
        // Antlers
        ctx.strokeStyle = '#a47148';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(rx + 7, ry - 7);
        ctx.lineTo(rx + 5, ry - 13);
        ctx.moveTo(rx + 7, ry - 7);
        ctx.lineTo(rx + 10, ry - 12);
        ctx.stroke();
        // Rudolph glowing red nose on the lead reindeer
        if (r === 1) {
          ctx.fillStyle = '#ff2a2a';
          ctx.beginPath();
          ctx.arc(rx + 12, ry - 4, 2.1, 0, TAU);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    drawClouds() {
      const ctx = this.ctx;
      const w = this.settings.weather;
      const filter = w === 'storm' ? 'brightness(0.52) contrast(1.15)' : w === 'rain' ? 'brightness(0.72) contrast(1.08)' : 'none';
      const cel = this.settings.sunMoon ? this.celestial : null;
      ctx.save();
      for (const c of this.clouds) {
        const img = this.cloudSprites[c.spriteIndex % this.cloudSprites.length];
        if (!img || !img.complete || !img.naturalWidth) continue;
        const cw = img.naturalWidth * c.scale;
        const ch = img.naturalHeight * c.scale;
        const cy = c.y + 40;
        ctx.save();
        if (filter !== 'none') ctx.filter = filter;
        ctx.globalAlpha = c.alpha;
        ctx.translate(c.x, c.y);
        if (c.flip === -1) ctx.scale(-1, 1);
        ctx.drawImage(img, -cw / 2, -ch / 2 + 40, cw, ch);
        ctx.restore();

        // Sunlit / moonlit rim glow on the side of the cloud facing the real sun/moon
        if (cel) {
          const dx = cel.ox - c.x;
          const dy = cel.oy - cy;
          const dist = Math.hypot(dx, dy) || 1;
          const prox = clamp(1 - dist / (this.width * 0.9), 0.12, 1);
          const gx = (dx / dist) * (cw * 0.24);
          const gy = (dy / dist) * (ch * 0.22);
          const rimAlpha = (cel.isDay ? 0.28 : 0.18) * prox * cel.weatherDim * c.alpha;
          const glow = cel.isDay ? this.cloudGlowDay : this.cloudGlowNight;

          ctx.save();
          ctx.globalCompositeOperation = 'screen';
          ctx.globalAlpha = rimAlpha;
          ctx.drawImage(glow, c.x + gx * 0.6 - cw * 0.44, cy + gy * 0.6 - ch * 0.36, cw * 0.88, ch * 0.72);
          ctx.restore();
        }
      }
      ctx.restore();
    }

    celestialCoords(date) {
      const RAD = Math.PI / 180;
      const loc = this.settings.location;
      const lat = loc && Number.isFinite(loc.latitude) ? loc.latitude : 40.0;
      const lon = loc && Number.isFinite(loc.longitude) ? loc.longitude : -79.6;
      // Days since J2000.0
      const d = (date.getTime() - Date.UTC(2000, 0, 1, 12, 0, 0)) / 86400000;

      // Solar position (NOAA / Meeus low-precision)
      const g = (357.529 + 0.98560028 * d) * RAD;
      const q = 280.459 + 0.98564736 * d;
      const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
      const e = 23.439 * RAD;
      const sunRa = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
      const sunDec = Math.asin(Math.sin(e) * Math.sin(L));

      const gmst = ((280.46061837 + 360.98564736629 * d) % 360) * RAD;
      const lst = gmst + lon * RAD;
      const latR = lat * RAD;

      const toAltAz = (ra, dec) => {
        const ha = lst - ra;
        const sinAlt = Math.sin(latR) * Math.sin(dec) + Math.cos(latR) * Math.cos(dec) * Math.cos(ha);
        const alt = Math.asin(clamp(sinAlt, -1, 1));
        const y = -Math.sin(ha);
        const x = Math.tan(dec) * Math.cos(latR) - Math.sin(latR) * Math.cos(ha);
        let az = Math.atan2(y, x) / RAD;
        if (az < 0) az += 360;
        return { alt: alt / RAD, az };
      };

      const sun = toAltAz(sunRa, sunDec);
      if (sun.alt > -4) {
        return { isDay: true, alt: sun.alt, az: sun.az };
      }

      // Lunar position (low-precision ecliptic)
      const Lm = (218.316 + 13.176396 * d) * RAD;
      const Mm = (134.963 + 13.064993 * d) * RAD;
      const Fm = (93.272 + 13.229350 * d) * RAD;
      const moonLon = Lm + 6.289 * RAD * Math.sin(Mm);
      const moonLat = 5.128 * RAD * Math.sin(Fm);
      const moonRa = Math.atan2(
        Math.sin(moonLon) * Math.cos(e) - Math.tan(moonLat) * Math.sin(e),
        Math.cos(moonLon)
      );
      const moonDec = Math.asin(
        Math.sin(moonLat) * Math.cos(e) + Math.cos(moonLat) * Math.sin(e) * Math.sin(moonLon)
      );
      const moon = toAltAz(moonRa, moonDec);
      return { isDay: false, alt: moon.alt, az: moon.az };
    }

    /** Where the real sun/moon is, in this display's coordinates. */
    computeCelestial() {
      const cel = this.celestialCoords(new Date());
      const w = this.settings.weather;
      const weatherDim = w === 'storm' ? 0.25 : w === 'rain' ? 0.45 : 1.0;
      // Map real azimuth (East ~90 -> South ~180 -> West ~270) across the combined desktop width
      const desk = this.desktop || { x: this.origin.x, y: this.origin.y, width: this.width, height: this.height };
      const azNorm = clamp((cel.az - 75) / 210, 0.05, 0.95);
      const ox = desk.x + desk.width * azNorm - this.origin.x;
      const oy = -80 - clamp(cel.alt, 0, 70) * 0.6;
      const baseAngle = Math.PI * 0.5 + (0.5 - azNorm) * 0.55;
      return { ox, oy, isDay: cel.isDay, weatherDim, baseAngle };
    }

    drawSunMoon() {
      const ctx = this.ctx;
      const { ox, oy, isDay, weatherDim, baseAngle } = this.computeCelestial();
      const rayLen = Math.hypot(this.width, this.height) * 0.82;
      this.celestial = { ox, oy, isDay, weatherDim, baseAngle };

      ctx.save();
      if (!isDay) {
        if (!this.stars.length && this.width > 0) {
          for (let i = 0; i < 32; i++) {
            this.stars.push({
              x: rand(20, this.width - 20),
              y: rand(14, Math.min(260, this.height * 0.35)),
              r: rand(0.8, 1.9),
              phase: rand(0, TAU),
              speed: rand(1.2, 3.2),
            });
          }
        }
        for (const st of this.stars) {
          const tw = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(this.time * st.speed + st.phase));
          ctx.globalAlpha = tw * 0.75 * weatherDim;
          ctx.fillStyle = '#eef5ff';
          ctx.beginPath();
          ctx.arc(st.x, st.y, st.r, 0, TAU);
          ctx.fill();
        }
      }

      // If light source is far off this monitor, skip drawing duplicate glow/rays
      if (ox < -this.width * 0.55 || ox > this.width * 1.55) {
        ctx.restore();
        return;
      }

      // Soft upper-sky atmospheric glow
      ctx.globalCompositeOperation = 'screen';
      const glowR = Math.min(this.width, this.height) * 0.65;
      const rays = [
        { offset: -0.34, spread: 0.085, phase: 0.0, strength: 0.75 },
        { offset: -0.20, spread: 0.11, phase: 1.4, strength: 1.0 },
        { offset: -0.07, spread: 0.075, phase: 2.7, strength: 0.65 },
        { offset: 0.05, spread: 0.125, phase: 0.8, strength: 0.95 },
        { offset: 0.19, spread: 0.09, phase: 3.9, strength: 0.8 },
        { offset: 0.33, spread: 0.10, phase: 5.1, strength: 0.65 },
      ];
      const rgb = isDay ? '255, 238, 185' : '195, 222, 255';
      const cacheKey = `${Math.round(ox)},${Math.round(oy)},${baseAngle.toFixed(3)},${Math.round(rayLen)},${Math.round(glowR)},${isDay}`;
      if (!this.sunMoonCache || this.sunMoonCache.key !== cacheKey) {
        const skyGlow = ctx.createRadialGradient(ox, 0, 10, ox, 0, glowR);
        if (isDay) {
          skyGlow.addColorStop(0, 'rgba(255, 240, 195, 0.22)');
          skyGlow.addColorStop(0.45, 'rgba(255, 224, 155, 0.08)');
          skyGlow.addColorStop(1, 'rgba(255, 215, 135, 0)');
        } else {
          skyGlow.addColorStop(0, 'rgba(195, 220, 255, 0.16)');
          skyGlow.addColorStop(0.45, 'rgba(165, 200, 250, 0.06)');
          skyGlow.addColorStop(1, 'rgba(150, 190, 245, 0)');
        }
        const rayGrads = rays.map((ray) => {
          const mid = baseAngle + ray.offset;
          const grad = ctx.createLinearGradient(ox, oy, ox + Math.cos(mid) * rayLen, oy + Math.sin(mid) * rayLen);
          grad.addColorStop(0, `rgba(${rgb}, 1)`);
          grad.addColorStop(0.55, `rgba(${rgb}, 0.35)`);
          grad.addColorStop(1, `rgba(${rgb}, 0)`);
          return grad;
        });
        this.sunMoonCache = { key: cacheKey, skyGlow, rayGrads };
      }
      const cache = this.sunMoonCache;
      ctx.globalAlpha = weatherDim;
      ctx.fillStyle = cache.skyGlow;
      ctx.fillRect(0, 0, this.width, glowR);

      // Soft shimmering diagonal rays that break/dim when passing behind clouds
      const hasClouds = this.settings.clouds && this.clouds.length > 0;

      for (let i = 0; i < rays.length; i++) {
        const ray = rays[i];
        const shimmer = 0.65 + 0.35 * Math.sin(this.time * 0.45 + ray.phase);
        const a1 = baseAngle + ray.offset - ray.spread * 0.5;
        const a2 = baseAngle + ray.offset + ray.spread * 0.5;
        const mid = (a1 + a2) * 0.5;

        let cloudOcclusion = 1.0;
        if (hasClouds) {
          const rdx = Math.cos(mid);
          const rdy = Math.sin(mid);
          for (const c of this.clouds) {
            const cy = c.y + 40;
            const proj = (c.x - ox) * rdx + (cy - oy) * rdy;
            if (proj > 0) {
              const perp = Math.abs((c.x - ox) * -rdy + (cy - oy) * rdx);
              const hitR = 140 * c.scale;
              if (perp < hitR) {
                const factor = (1 - perp / hitR) * 0.72 * c.alpha;
                cloudOcclusion = Math.min(cloudOcclusion, 1 - factor);
              }
            }
          }
        }

        const alpha = (isDay ? 0.13 : 0.09) * ray.strength * shimmer * weatherDim * cloudOcclusion;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = cache.rayGrads[i];
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.lineTo(ox + Math.cos(a1) * rayLen, oy + Math.sin(a1) * rayLen);
        ctx.lineTo(ox + Math.cos(a2) * rayLen, oy + Math.sin(a2) * rayLen);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }

  global.Panefall = { Engine, WEATHERS: Object.keys(WEATHERS), DEFAULTS, COL, rand, clamp };
})(window);
