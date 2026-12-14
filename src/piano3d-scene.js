// Better Piano — "Pełny widok 3D" (Piano3DScene)
//
// To NIE jest ten sam moduł co piano3d.js. piano3d.js renderuje klawiaturę
// kamerą ortho "prosto z góry" i wkleja gotowy obrazek płasko do zwykłego
// canvasu 2D — dzięki temu piksele idealnie pasują do reszty efektów
// (nuty 2D, saber, cząsteczki). To jest bardzo bezpieczne, ale nie da się w
// tym trybie po prostu "obrócić kamerą", bo cały downstream pipeline
// zakłada płaski, nie-perspektywiczny obraz.
//
// Piano3DScene to osobny, kompletny, obracalny widok 3D: prawdziwa
// kamera perspektywiczna, którą można przeciągnięciem obracać wokół
// klawiatury (orbit), z klockami/bryłami 3D reprezentującymi spadające
// nuty (a nie płaskimi prostokątami 2D) i z prawdziwym raycastingiem do
// klikania w klawisze pod dowolnym kątem kamery. Włącza się osobnym
// przełącznikiem ("Pełny widok 3D") i wtedy CAŁKOWICIE zastępuje resztę
// pipeline'u rysowania (tak jak już robi to tryb "Sheet music") — dzięki
// temu nie trzeba przerabiać cząsteczek/sabera/fizyki, żeby wiedziały o
// perspektywie; są po prostu wyłączone w tym trybie.
//
// Konwencja współrzędnych (świadomie taka sama jak w piano3d.js, żeby
// dało się użyć tych samych x/y/w/h co reszta kodu):
//   - X = pozioma pozycja w pikselach canvasu (0..width)
//   - Y (świat) = -Y(canvas): Y canvasu rośnie w dół (0 = góra ekranu,
//     pianoY+whiteH = dół), więc obiekt o współrzędnej canvas (x,y)
//     ląduje w świecie na (x, -y, ...).
//   - Z = "grubość"/wysokość nad blatem — to jest oś, wzdłuż której
//     wytłaczamy klawisze i bryły nut. Kamera domyślnie (bez obrotu)
//     patrzy prosto z góry wzdłuż -Z, dokładnie jak w piano3d.js; obrót
//     przechyla ją na trójwymiarowy, perspektywiczny widok "od stołu".
//
// Wymaga globalnego THREE (ten sam UMD build co piano3d.js). Jeśli go
// nie ma, wszystko poniżej grzecznie zwraca false zamiast rzucać wyjątek.

console.info("[Piano3DScene] build: backclip-v5 + keycolour-fix-6 + refract-shaderfade-v4 + achromatic-keys (vivid halo + refract)");
window.Piano3DScene = (function () {
  let renderer = null, scene = null, camera = null;
  let ambientLight = null, hemiLight = null, keyLight = null, fillLight = null;
  // Key lamps: a small fixed pool of real point lights that follow the pressed keys (colour = the note colour), so a
  // pressed key actually lights its neighbours in 3D. The pool size is constant => no shader recompiles while playing.
  const KEYLAMP_N = 8;   // must match the 8 in the key shader
  let lamps = null;
  let whiteInst = null, blackInst = null, noteInst = null, groundPlane = null;
  let curW = 0, curH = 0;
  let envMap = null;

  // Płynne wciskanie: stan animacji per klawisz (midi -> {v 0..1, color}).
  // Wciśnięcie ZAWSZE idzie do 100% (prędkość nuty jest ignorowana),
  // wciśnięcie jest szybkie, puszczenie nieco wolniejsze.
  const pressAnim = new Map();
  // Osobne siatki dla wciśniętych klawiszy z teksturą "refract": każdy ma
  // własną teksturę (klatka wideo + kolor nuty), czego instancjonowana siatka
  // (jeden materiał na wszystkie klawisze) nie potrafi.
  const refractPool = new Map(); // midi -> { mesh, mat, tex, canvas, g }
  const _tmpM = (typeof THREE !== "undefined") ? new THREE.Matrix4() : null;
  let lastAnimT = 0;
  let animating = false;
  const PRESS_RATE = 34, RELEASE_RATE = 15, COLOR_RELEASE_RATE = 26, REFRACT_RELEASE_RATE = 24; // domyślnie; nadpisywane suwakiem (opts.refractFadeRate) // refract: szybkie wygaszanie (~0.12 s) // 1/s — stała czasowa ~30 ms / ~65 ms
  // Krótkie nuty (staccato, jedna klatka) kiedyś ledwo zmieniały kolor klawisza: kolor szedł za
  // wygładzoną animacją (v) startującą od 0. Teraz: (1) kolor "c" skacze do 100% natychmiast
  // w klatce wciśnięcia, (2) każde wciśnięcie trwa minimum PRESS_MIN_HOLD sekund.
  const PRESS_MIN_HOLD = 0.09;
  const WHITE_ENV = 0.42, BLACK_ENV = 1.15; // siła odbić otoczenia (skalowana jasnością klawisza)
  let refractReleaseRate = REFRACT_RELEASE_RATE;

  function stepPressAnimation(rawActive, dtIn) {
    const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
    // Video export runs on a virtual clock (frames are made faster/slower than real time), so the
    // caller passes the frame interval; the wall clock is only used for live playback.
    const dt = (dtIn > 0) ? Math.min(0.05, Math.max(0.001, dtIn))
      : (lastAnimT ? Math.min(0.05, Math.max(0.001, (now - lastAnimT) / 1000)) : 1 / 60);
    lastAnimT = now;
    if (rawActive) {
      for (const [midi, info] of rawActive) {
        let e = pressAnim.get(midi);
        if (!e) { e = { v: 0, c: 0, r: 0, hold: 0, target: 1, color: null }; pressAnim.set(midi, e); }
        e.target = 1;
        e.hold = PRESS_MIN_HOLD;
        e.c = 1; // kolor/światło od razu na 100%
        e.r = 1;
        if (info && info.color) e.color = info.color;
        if (info) e.color2 = info.color2 || null;
      }
    }
    const out = new Map();
    animating = false;
    for (const [midi, e] of pressAnim) {
      const isHeld = !!(rawActive && rawActive.has(midi));
      if (!isHeld) {
        if (e.hold > 0) e.hold -= dt;      // minimalny czas wciśnięcia
        else e.target = 0;
      }
      const rate = e.target > e.v ? PRESS_RATE : RELEASE_RATE;
      e.v += (e.target - e.v) * (1 - Math.exp(-rate * dt));
      if (e.target === 1 && e.v > 0.995) e.v = 1;
      if (e.target === 0) { e.c += (0 - e.c) * (1 - Math.exp(-COLOR_RELEASE_RATE * dt)); if (e.c < 0.04) e.c = 0; }
      if (e.target === 0) { e.r += (0 - e.r) * (1 - Math.exp(-refractReleaseRate * dt)); if (e.r < 0.06) e.r = 0; }
      if (e.target === 0 && e.v < 0.012 && e.r === 0) { pressAnim.delete(midi); continue; }
      if (e.v !== e.target || (e.c > 0.012 || e.r > 0) && e.target === 0) animating = true;
      out.set(midi, { velocity: e.v, c: e.c, r: e.r, color: e.color, color2: e.color2 || null, held: e.target === 1 });
    }
    return out;
  }

  const geoCache = new Map();
  const matCache = new Map();
  const texCache = new Map();
  let noteGeo = null;

  // Ostatni układ klawiszy — potrzebny do raycastingu (zamiana
  // instanceId trafionego przez promień z powrotem na numer MIDI).
  let lastWhiteKeys = [];
  let lastBlackKeys = [];

  // Stan kamery orbitalnej. yaw/pitch w radianach, dist to mnożnik
  // bazowego dystansu. 0 obrotu + pitch ~90° = ten sam widok "z góry"
  // co w piano3d.js; przeciągnięcie zmienia yaw/pitch, kółko myszy zoom.
  const ORBIT_PITCH_FLAT = Math.PI / 2 - 0.001; // prawie prosto z góry = ten sam układ pikseli co widok 2D
  const orbit = { yaw: 0, pitch: ORBIT_PITCH_FLAT, dist: 1.0 };
  const ORBIT_PITCH_MIN = 0.18;   // blisko poziomu stołu (bardzo płasko)
  const ORBIT_PITCH_MAX = ORBIT_PITCH_FLAT;
  const ORBIT_DIST_MIN = 0.55;
  const ORBIT_DIST_MAX = 2.6;

  const _mat4 = (typeof THREE !== "undefined") ? new THREE.Matrix4() : null;
  const _pos = (typeof THREE !== "undefined") ? new THREE.Vector3() : null;
  const _quat = (typeof THREE !== "undefined") ? new THREE.Quaternion() : null;
  const _quatIdentity = (typeof THREE !== "undefined") ? new THREE.Quaternion() : null;
  const _scale = (typeof THREE !== "undefined") ? new THREE.Vector3() : null;
  const _raycaster = (typeof THREE !== "undefined") ? new THREE.Raycaster() : null;
  const _ndc = (typeof THREE !== "undefined") ? new THREE.Vector2() : null;
  const _color = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  // Scratch colors for key tinting (kept separate from _color, which the
  // note-block loop uses, since both loops can be mid-flight in the same
  // render() call).
  const _tmpColorA = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _tmpColorB = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _tmpColorC = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _tmpColorD = (typeof THREE !== "undefined") ? new THREE.Color() : null;

  function available() {
    return typeof THREE !== "undefined";
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function disposeCache(map) {
    for (const v of map.values()) { if (v.dispose) v.dispose(); }
    map.clear();
  }

  // ---- Geometria: ten sam trik co w piano3d.js — prostokąt z
  // zaokrąglonymi rogami, wytłoczony wzdłuż Z, z zaściętymi (bevel)
  // krawędziami żeby światło łapało prawdziwą, wypukłą krawędź zamiast
  // ostrej sześciennej.
  function roundedRectShape(w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    const s = new THREE.Shape();
    const x0 = 0, y0 = -h, x1 = w, y1 = 0;
    s.moveTo(x0, y0 + r);
    s.lineTo(x0, y1 - r);
    s.quadraticCurveTo(x0, y1, x0 + r, y1);
    s.lineTo(x1 - r, y1);
    s.quadraticCurveTo(x1, y1, x1, y1 - r);
    s.lineTo(x1, y0 + r);
    s.quadraticCurveTo(x1, y0, x1 - r, y0);
    s.lineTo(x0 + r, y0);
    s.quadraticCurveTo(x0, y0, x0, y0 + r);
    return s;
  }

  function buildBlockGeometry(w, h, depth, radius, bevel) {
    const shape = roundedRectShape(w, h, radius);
    const geo = new THREE.ExtrudeGeometry(shape, {
      steps: 1,
      depth: Math.max(0.5, depth),
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 2,
      curveSegments: 6,
    });
    geo.computeVertexNormals();
    return geo;
  }

  // ---- Klawisze zbudowane wg proporcji z grand_piano.glb --------------
  // Zmierzone w modelu (w jednostkach "szerokość białego klawisza" = 1):
  //   - biały klawisz: płaska góra, gruba pionowa ścianka z przodu (~0.8-1.0),
  //     wąska szczelina między klawiszami (~4%),
  //   - czarny klawisz: ~0.45 szerokości białego, wystaje ~0.5 nad białe,
  //     długość ~68% białego, boki lekko zwężone ku górze, przód ścięty
  //     i zaokrąglony, lakier "fortepianowy" (wysoki połysk).
  // Geometria to "loft" przekrojów (zaokrąglony prostokąt, coraz bardziej
  // wcięty ku górze) — dzięki temu da się zrobić zwężenie i ścięty przód,
  // czego ExtrudeGeometry nie potrafi. Konwencja lokalna bez zmian:
  // x:[0,w], y:[-h,0], z:[0,H]; początek = tylna krawędź podstawy klawisza,
  // więc obrót wokół osi X (setInstanceTilt) przechyla klawisz jak prawdziwy.
  function ringPoints(x0, x1, yFront, yBack, r, seg) {
    r = Math.max(0.01, Math.min(r, (x1 - x0) / 2 - 0.001, (yBack - yFront) / 2 - 0.001));
    const pts = [];
    const corner = (cx, cy, a0) => {
      for (let k = 0; k <= seg; k++) {
        const a = a0 + (k / seg) * Math.PI / 2;
        pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
      }
    };
    corner(x1 - r, yFront + r, -Math.PI / 2);
    corner(x1 - r, yBack - r, 0);
    corner(x0 + r, yBack - r, Math.PI / 2);
    corner(x0 + r, yFront + r, Math.PI);
    return pts;
  }

  // rings: [{ z, ix, iy }] od dołu do góry; ix = wcięcie z obu boków,
  // iy = wcięcie przodu (tył zostaje płaski i równy z tyłem sąsiadów).
  function buildLoftGeometry(w, h, rings, radius) {
    const seg = 6;                                  // smoother rounded corners
    const N = (seg + 1) * 4;
    const pos = [];
    const idx = [];
    const ringPts = rings.map((rg) => ringPoints(rg.ix, w - rg.ix, -(h - rg.iy), 0, radius, seg));
    ringPts.forEach((pts, i) => {
      for (let j = 0; j < N; j++) pos.push(pts[j * 2], pts[j * 2 + 1], rings[i].z);
    });
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < N; j++) {
        const j1 = (j + 1) % N;
        const a = i * N + j, b = i * N + j1, c = (i + 1) * N + j1, d = (i + 1) * N + j;
        idx.push(a, b, c, a, c, d);
      }
    }
    // pokrywa: osobne wierzchołki, żeby góra miała płaską normalną
    const cap = (ri, up) => {
      const pts = ringPts[ri], z = rings[ri].z;
      const base = pos.length / 3;
      let cx = 0, cy = 0;
      for (let j = 0; j < N; j++) { pos.push(pts[j * 2], pts[j * 2 + 1], z); cx += pts[j * 2]; cy += pts[j * 2 + 1]; }
      pos.push(cx / N, cy / N, z);
      const c = base + N;
      for (let j = 0; j < N; j++) {
        const j1 = (j + 1) % N;
        if (up) idx.push(c, base + j, base + j1); else idx.push(c, base + j1, base + j);
      }
    };
    cap(rings.length - 1, true);
    cap(0, false);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    // UV: rzut płaski z góry (x/w, y/h) — wystarczy dla wzorów klawiszy
    const uv = new Float32Array((pos.length / 3) * 2);
    for (let i = 0; i < pos.length / 3; i++) {
      uv[i * 2] = pos[i * 3] / Math.max(1e-6, w);
      uv[i * 2 + 1] = (pos[i * 3 + 1] + h) / Math.max(1e-6, h);
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    // gradT: 0 at the key's back edge -> 1 at its front edge. Used by the
    // per-track "Gradient" colour on pressed keys (see patchKeyMaterial).
    const gradT = new Float32Array(pos.length / 3);
    for (let i = 0; i < gradT.length; i++) gradT[i] = clamp(-pos[i * 3 + 1] / Math.max(1e-6, h), 0, 1);
    geo.setAttribute("gradT", new THREE.BufferAttribute(gradT, 1));
    geo.computeVertexNormals();
    return geo;
  }

  function keyLook() { return window.KEYLOOK || {}; }
  // Piano panel "Flat key tops": 0 = rounded (domed) edges as before, 1 = flat tops with only a thin chamfer.
  function flatTop() { const f = keyLook().flatTop; return (typeof f === "number" && isFinite(f)) ? Math.max(0, Math.min(1, f)) : 1; }

  // White key: flat top, then a soft rounded "nose" (more rings and a deeper front inset than before).
  function whiteRings(H, bev0) {
    const bev = Math.min(bev0 * 1.5 * (1 - 0.8 * flatTop()), H * 0.5);
    const rings = [{ z: 0, ix: 0, iy: 0 }, { z: Math.max(0.1, H - bev), ix: 0, iy: 0 }];
    for (let k = 1; k <= 5; k++) {
      const f = (k / 5) * Math.PI / 2;
      const inset = bev * (1 - Math.cos(f));
      rings.push({ z: H - bev + bev * Math.sin(f), ix: inset, iy: inset * 2.0 });
    }
    return rings;
  }

  // Black key: sides taper towards the top all the way up, the front face slopes back (like a real key),
  // and the top edge is rounded with a smooth profile. "Taper" slider = how pronounced the slope/narrowing is.
  function blackRings(w, h, H) {
    const tp = (typeof keyLook().taper === "number") ? Math.max(0, Math.min(1, keyLook().taper)) : 0.5;
    const bb = Math.max(0.35, Math.min(w * 0.2, H * 0.34) * (1 - 0.85 * flatTop()));
    const tx = w * (0.02 + 0.09 * tp), ty = h * (0.04 + 0.14 * tp);
    const rings = [
      { z: 0, ix: 0, iy: 0 },
      { z: Math.max(0.1, (H - bb) * 0.5), ix: tx * 0.45, iy: ty * 0.3 },
      { z: Math.max(0.2, H - bb), ix: tx, iy: ty },
    ];
    for (let k = 1; k <= 5; k++) {
      const f = (k / 5) * Math.PI / 2;
      const inset = bb * (1 - Math.cos(f));
      rings.push({ z: H - bb + bb * Math.sin(f), ix: tx + inset, iy: ty + inset * 2.0 });
    }
    return rings;
  }

  function getKeyGeometry(kind, w, h, depth, radius, bevel) {
    const tpk = (typeof (window.KEYLOOK || {}).taper === "number") ? Math.round(window.KEYLOOK.taper * 10) : 5;
    const key = `${kind}:${Math.round(w * 4)}x${Math.round(h)}x${Math.round(depth * 4)}:${Math.round(bevel * 4)}:${Math.round(radius * 4)}:${tpk}:f${Math.round(flatTop() * 10)}`;
    let geo = geoCache.get(key);
    if (geo) return geo;
    if (geoCache.size > 60) disposeCache(geoCache);
    const H = Math.max(1, depth);
    geo = buildLoftGeometry(w, h, kind === "b" ? blackRings(w, h, H) : whiteRings(H, bevel), radius);
    geoCache.set(key, geo);
    return geo;
  }

  // Jedna, wielokrotnego użytku bryła 1x1 dla nut — skalowana per-instancję
  // macierzą do właściwego w/h/depth. Taniej niż budowanie nowej geometrii
  // dla każdego rozmiaru nuty.
  function getNoteUnitGeometry() {
    if (noteGeo) return noteGeo;
    noteGeo = buildBlockGeometry(1, 1, 1, 0.08, 0.03);
    return noteGeo;
  }

  function dims(rs) {
    const rd = (typeof (window.KEYLOOK || {}).round === "number") ? Math.max(0, Math.min(1, window.KEYLOOK.round)) : 0.5;   // Piano panel: Key roundness
    return {
      whiteDepth: 9 * rs,
      blackDepth: 11 * rs,
      blackRise: 4 * rs,
      bevel: (0.8 + 1.4 * rd) * rs,
      whiteRadius: (3 + 3.5 * rd) * rs,
      blackRadius: (2.5 + 2.5 * rd) * rs,
      noteDepth: 10 * rs, // grubość bryły nuty — realny "klocek", nie płaski prostokąt
      keyGap: 0.03,       // szczelina między białymi klawiszami (ułamek szerokości)
      blackWScale: 1,     // skala szerokości czarnego klawisza względem blackW
      travelW: 0, travelB: 0, // 0 = domyślnie liczone z szerokości klawisza w updateKeys
    };
  }

  // Keys are drawn with instanceColor carrying the ENTIRE visible color
  // (resting palette color normally, blended toward the playing note's
  // color when pressed — see the render loop below), so the base
  // material itself just needs to be plain white: instanceColor IS the
  // final color, not a tint multiplied onto some other base. This is
  // also why white and black keys can share one material — what makes a
  // black key look black is its own instanceColor, not the material.
  // Pressed keys can blend from the note colour (back edge) to a second
  // colour (front edge) — the same "Gradient" the 2D keyboard and the falling
  // notes use. Per-instance data: instColor2 (2nd colour, linear) and
  // instGradMix (0 = plain key, 1 = full gradient).
  // Screen-space "horizon" for the keys: a plane through the camera and the keyboard's back
  // edge. Everything of the keys that would be drawn ABOVE that line on screen (the raised
  // black keys' rear, rounded back corners, bevels = "the back of the piano") is clipped, so
  // the keyboard ends in one clean line. Only key materials use it (the note plane doesn't).
  let backClip = null;
  function getBackClip() { return backClip || (backClip = new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e9)); }
  function updateBackClip(cam, width, pianoY, whiteH, keyTopZ) {
    const y = -pianoY; // exactly the keys' back edge (an offset left a dark gap between notes and keys)
    const e1 = new THREE.Vector3(0, y, keyTopZ), e2 = new THREE.Vector3(width, y, keyTopZ);
    const pl = getBackClip();
    pl.setFromCoplanarPoints(cam.position, e1, e2);
    // keep the side that contains the front of the keyboard
    if (pl.distanceToPoint(new THREE.Vector3(width / 2, -(pianoY + whiteH * 0.6), keyTopZ)) < 0) pl.negate();
  }

  // Analityczne "ambient occlusion" klawiszy (bez shadow mapy, więc bez plam i duchów):
  //  - boki klawiszy ciemnieją ku dołowi (siedzą w wąskiej szczelinie),
  //  - krawędzie białych klawiszy przy szczelinie są lekko zacienione,
  //  - biały klawisz ma miękki cień obok czarnych sąsiadów (z lewej/prawej) i tuż przed ich przodem.
  // Dane: vUX = pozycja w poprzek klawisza (0..1), vGT = wzdłuż (0 tył .. 1 przód), vZL = wysokość
  // lokalna, vNZ = składowa Z normalnej; uniformy uAOH (wysokość klawisza), uAOP (x: skraj czarnego
  // klawisza jako ułamek szerokości, y: długość czarnego jako ułamek białego), uKind (0 biały / 1 czarny).
  const KEY_AO_GLSL =
    "  {\n" +
    "    float ao = 1.0;\n" +
    "    float sideF = 1.0 - smoothstep(0.35, 0.8, abs(vNZ));\n" +
    "    float lowF = 1.0 - smoothstep(0.0, max(1.0, uAOH), vZL);\n" +
    "    ao -= sideF * (0.14 + 0.46 * lowF);\n" +
    "    if (uKind < 0.5) {\n" +
    "      float topF = 1.0 - sideF;\n" +
    "      float e = min(vUX, 1.0 - vUX);\n" +
    "      ao -= topF * 0.09 * (1.0 - smoothstep(0.0, 0.08, e));\n" +
    "      float along = 1.0 - smoothstep(uAOP.y, uAOP.y + 0.16, vGT);\n" +
    "      float front = smoothstep(uAOP.y - 0.03, uAOP.y + 0.02, vGT) * (1.0 - smoothstep(uAOP.y + 0.02, uAOP.y + 0.20, vGT));\n" +
    "      float dl = max(vUX - uAOP.x, 0.0), dr = max((1.0 - vUX) - uAOP.x, 0.0);\n" +
    "      float sideL = vAO.x * (1.0 - smoothstep(0.0, 0.24, dl));\n" +
    "      float sideR = vAO.y * (1.0 - smoothstep(0.0, 0.24, dr));\n" +
    "      ao -= topF * uAOP.z * (0.34 * along * (sideL + sideR) + 0.22 * front * (sideL + sideR) * 0.8);\n" +
    "    }\n" +
    "    diffuseColor.rgb *= clamp(ao, 0.2, 1.0);\n" +
    "  }\n";

  // Deterministyczne, ledwo widoczne zróżnicowanie jasności białych klawiszy (0.982..1.0): prawdziwe
  // klawisze nigdy nie mają identycznego odcienia, co od razu zdradza "komputerowy" wygląd.
  function keyJit(midi) { const x = Math.sin(midi * 12.9898) * 43758.5453; return 0.982 + 0.018 * (x - Math.floor(x)); }
  const _blackMask = new Uint8Array(128);
  const _jitCol = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _warmC = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _lampC = (typeof THREE !== "undefined") ? new THREE.Color() : null;

  // Key-lamp uniforms shared by all key materials: up to 8 lamps, each = (x, y, level, reach) + colour.
  const LAMP_N = 8;
  const LAMP_U = (typeof THREE !== "undefined") ? {
    pos: { value: Array.from({ length: LAMP_N }, () => new THREE.Vector4(0, 0, 0, 0)) },
    col: { value: Array.from({ length: LAMP_N }, () => new THREE.Vector3(1, 1, 1)) },
    amt: { value: 0 }, len: { value: 3 },
  } : null;

  // Saber light: the blade (drawn on the flat note plane) lights the keys in front of it. Computed in the key shader like the
  // key lamps: colour, strength, blade position (world y) and how far the light reaches towards the player (world units).
  const SABER_U = (typeof THREE !== "undefined") ? {
    col: { value: new THREE.Vector3(1, 1, 1) }, amt: { value: 0 }, y: { value: 0 }, reach: { value: 100 },
  } : null;

  function patchKeyMaterial(mat, kind) {
    mat.clippingPlanes = [getBackClip()];
    const KU = { uShine: { value: 0.5 }, uAOH: { value: 20 }, uAOP: { value: new THREE.Vector3(0.3, 0.62, 1) }, uKind: { value: kind || 0 } };
    mat.userData.keyU = KU;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uShine = KU.uShine; sh.uniforms.uLampPos = LAMP_U.pos; sh.uniforms.uLampCol = LAMP_U.col; sh.uniforms.uLampAmt = LAMP_U.amt; sh.uniforms.uLampLen = LAMP_U.len; sh.uniforms.uAOH = KU.uAOH; sh.uniforms.uAOP = KU.uAOP; sh.uniforms.uKind = KU.uKind; sh.uniforms.uSaberCol = SABER_U.col; sh.uniforms.uSaberAmt = SABER_U.amt; sh.uniforms.uSaberY = SABER_U.y; sh.uniforms.uSaberReach = SABER_U.reach;
      sh.vertexShader = sh.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vWP;\nattribute float gradT;\nattribute vec3 instColor2;\nattribute float instGradMix;\nattribute float instPress;\nattribute vec2 instAO;\nvarying float vGT;\nvarying vec3 vC2;\nvarying float vGM;\nvarying float vPR;\nvarying vec2 vAO;\nvarying float vUX;\nvarying float vZL;\nvarying float vNZ;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvGT = gradT; vC2 = instColor2; vGM = instGradMix; vPR = instPress; vAO = instAO; vUX = uv.x; vZL = position.z; vNZ = normal.z;\nvec4 wp4 = vec4(transformed, 1.0);\n#ifdef USE_INSTANCING\nwp4 = instanceMatrix * wp4;\n#endif\nvWP = (modelMatrix * wp4).xyz;");
      sh.fragmentShader = sh.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float uAOH;\nuniform vec3 uAOP;\nuniform float uKind;\nuniform float uShine;\nuniform vec4 uLampPos[8];\nuniform vec3 uLampCol[8];\nuniform float uLampAmt;\nuniform float uLampLen;\nuniform vec3 uSaberCol;\nuniform float uSaberAmt;\nuniform float uSaberY;\nuniform float uSaberReach;\nvarying vec3 vWP;\nvarying float vGT;\nvarying vec3 vC2;\nvarying float vGM;\nvarying float vPR;\nvarying vec2 vAO;\nvarying float vUX;\nvarying float vZL;\nvarying float vNZ;")
        .replace("#include <color_fragment>", "#include <color_fragment>\n  diffuseColor.rgb = mix(diffuseColor.rgb, mix(diffuseColor.rgb, vC2, smoothstep(0.0, 1.0, vGT)), vGM);\n" + KEY_AO_GLSL)
        .replace("#include <opaque_fragment>", "  outgoingLight = mix(outgoingLight, diffuseColor.rgb * (0.8 + 0.2 * clamp(dot(outgoingLight, vec3(0.3333)), 0.0, 1.0)), clamp(vPR, 0.0, 1.0));\n  {\n    float topS = smoothstep(0.55, 0.9, abs(vNZ));\n    float calm = 1.0 - clamp(vPR, 0.0, 1.0);\n    float shine = 0.0;\n    if (uKind > 0.5) {\n      float streak = exp(-((vUX - 0.30) / 0.10) * ((vUX - 0.30) / 0.10));\n      float hair = exp(-((vUX - 0.78) / 0.035) * ((vUX - 0.78) / 0.035));\n      shine = (streak * 0.20 + hair * 0.10) * (0.25 + 0.75 * smoothstep(0.0, 0.75, vGT));\n    } else {\n      shine = smoothstep(0.78, 1.0, vGT) * 0.10 + (1.0 - smoothstep(0.0, 0.05, min(vUX, 1.0 - vUX))) * 0.03;\n    }\n    outgoingLight += vec3(shine * topS * calm * uShine);\n    if (uLampAmt > 0.001) {\n      vec3 tint = vec3(0.0); float glow = 0.0;\n      for (int i = 0; i < 8; i++) {\n        vec4 lp = uLampPos[i];\n        if (lp.w > 0.0 && lp.z > 0.001) {\n          vec2 d = vWP.xy - lp.xy;\n          float q = (d.x * d.x) / (lp.w * lp.w) + (d.y * d.y) / (lp.w * lp.w * uLampLen * uLampLen);\n          float f = exp(-3.2 * q) * lp.z;\n          tint += uLampCol[i] * f; glow += f;\n        }\n      }\n      float lk = clamp(glow, 0.0, 1.0) * calm * uLampAmt * (0.35 + 0.65 * topS);\n      vec3 lc = tint / max(glow, 1e-3);\n      outgoingLight = mix(outgoingLight, outgoingLight * (0.35 + 1.3 * lc) + lc * 0.16, clamp(lk, 0.0, 1.0));\n    }\n    if (uSaberAmt > 0.001) {\n      float sd = max(uSaberY - vWP.y, 0.0);\n      float sf = clamp(1.0 - sd / uSaberReach, 0.0, 1.0);\n      sf = sf * sf * uSaberAmt * (0.4 + 0.6 * topS) * calm;\n      outgoingLight += (0.18 + 1.1 * diffuseColor.rgb) * uSaberCol * sf;\n    }\n  }\n#include <opaque_fragment>");
    };
    mat.customProgramCacheKey = () => "keygrad-v7-saber" + (kind || 0);
  }

  // Piano "Alpha" slider: translucent keys. Transparent materials must not
  // write depth (otherwise black keys would punch holes in the white ones).
  function applyAlpha(mat, a) {
    const tr = a < 0.999;
    if (mat.transparent !== tr) { mat.transparent = tr; mat.depthWrite = !tr; mat.polygonOffset = tr; mat.polygonOffsetFactor = -1; mat.polygonOffsetUnits = -1; mat.needsUpdate = true; }
    mat.opacity = a;
  }

  // Translucent keys looked ugly: every hidden face (neighbouring key sides, black keys
  // inside white ones) showed through. A colour-less depth pre-pass writes the depth of the
  // nearest surface, and the translucent colour pass then only paints that surface.
  const prePool = { w: null, b: null };
  let depthOnlyMat = null;
  function syncDepthPrepass(kind, mesh, alpha) {
    let pre = prePool[kind];
    if (alpha >= 0.999) { if (pre) pre.visible = false; return; }
    if (!depthOnlyMat) { depthOnlyMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true }); patchKeyMaterial(depthOnlyMat); }
    if (!pre || pre.userData.owner !== mesh) {
      if (pre) scene.remove(pre);
      pre = new THREE.InstancedMesh(mesh.geometry, depthOnlyMat, mesh.userData.cap);
      pre.instanceMatrix = mesh.instanceMatrix;   // same transforms, same depth
      pre.frustumCulled = false; pre.castShadow = false; pre.receiveShadow = false;
      pre.renderOrder = -2; pre.userData.owner = mesh;
      scene.add(pre); prePool[kind] = pre;
    }
    pre.visible = true; pre.count = mesh.count;
  }

  // Per-instance gradient attributes live on the (shared) key geometry and
  // are re-created whenever the instanced mesh grows.
  function ensureGradAttrs(mesh) {
    const geo = mesh.geometry, cap = mesh.userData.cap;
    let a2 = geo.getAttribute("instColor2");
    if (!a2 || a2.count < cap) {
      a2 = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      const am = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
      a2.setUsage(THREE.DynamicDrawUsage); am.setUsage(THREE.DynamicDrawUsage);
      const ap = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
      ap.setUsage(THREE.DynamicDrawUsage);
      const aq = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
      aq.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute("instAO", aq);
      geo.setAttribute("instColor2", a2);
      geo.setAttribute("instGradMix", am);
      geo.setAttribute("instPress", ap);
    }
    return [a2, geo.getAttribute("instGradMix"), geo.getAttribute("instPress")];
  }

  // Vivid version of a note colour (saturation >= 0.8, lightness ~0.5). Pale track colours (light lime,
  // pastel pink...) turn to white as soon as they are added together (halo of neighbouring keys) or
  // multiplied over bright video; the hue is what identifies the note, so use that.
  const _vividCache = new Map();
  const _vc = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const _clearCol = (typeof THREE !== "undefined") ? new THREE.Color() : null; // reused every frame (no allocation)
  const _restCol = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  function vividColor(col) {
    let v = _vividCache.get(col);
    if (v) return v;
    const hsl = { h: 0, s: 0, l: 0 };
    _vc.set(col).getHSL(hsl);
    if (hsl.s < 0.08) {
      // Black / white / grey track colour: there is no hue to make vivid. Forcing saturation 0.8 on hue 0 turned every
      // such key (and its light halo) RED. Keep it achromatic: white stays (almost) white, black stays dark.
      _vc.setHSL(0, 0, Math.min(0.92, Math.max(0.12, hsl.l)));
    } else {
      _vc.setHSL(hsl.h, Math.max(hsl.s, 0.8), Math.min(0.56, Math.max(0.44, hsl.l)));
    }
    v = { style: "#" + _vc.getHexString(), color: _vc.clone() };
    if (_vividCache.size > 200) _vividCache.clear();
    _vividCache.set(col, v);
    return v;
  }

  // Refract overlay keys are separate meshes with their own material: give them the same horizon
  // clip as the other keys (otherwise a pressed key sticks out above the keyboard line) and keep
  // the lights from washing the colour out to white.
  function patchOverlayMaterial(mat) {
    mat.clippingPlanes = [getBackClip()];
    // The overlay REPLACES the real key while it is shown (one surface: no z-fighting, nothing leaking
    // through neighbouring keys). To end in exactly the colour of a resting key, the fade is done in the
    // shader in float precision: uRest = the key's resting colour (linear, same value the instanced key
    // uses), uAmt = how much of the refract texture is left, uOvMix = how much the lights are suppressed
    // (0 = normally lit like any other key).
    const u = { rest: { value: new THREE.Color(1, 1, 1) }, amt: { value: 1 }, mix: { value: 0.9 } };
    mat.userData.ov = u;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uRest = u.rest; sh.uniforms.uAmt = u.amt; sh.uniforms.uOvMix = u.mix;
      sh.fragmentShader = "uniform vec3 uRest;\nuniform float uAmt;\nuniform float uOvMix;\n" + sh.fragmentShader
        .replace("#include <map_fragment>", "#include <map_fragment>\n  diffuseColor.rgb = mix(uRest, diffuseColor.rgb, uAmt);")
        .replace("#include <opaque_fragment>",
          "  outgoingLight = mix(outgoingLight, diffuseColor.rgb * (0.8 + 0.2 * clamp(dot(outgoingLight, vec3(0.3333)), 0.0, 1.0)), uOvMix);\n#include <opaque_fragment>");
    };
    mat.customProgramCacheKey = () => "ovl-v3";
  }

  // Domyślna tekstura białego klawisza (gdy nie wybrano własnej): kość słoniowa z lekkim żółknięciem ku przodowi,
  // delikatnymi włóknami wzdłuż klawisza i drobnym ziarnem. Kolor jest bliski bieli, więc kolory nut nadal są wierne.
  let _ivoryTex = null;
  function getIvoryTexture() {
    if (_ivoryTex) return _ivoryTex;
    const c = document.createElement("canvas"); c.width = 128; c.height = 512;
    const g = c.getContext("2d");
    const gr = g.createLinearGradient(0, 0, 0, 512);          // góra obrazu = tył klawisza (v=1), dół = przód
    gr.addColorStop(0, "#fffefb"); gr.addColorStop(0.55, "#fdf9ee"); gr.addColorStop(0.9, "#f4ecd7"); gr.addColorStop(1, "#ebe0c4");
    g.fillStyle = gr; g.fillRect(0, 0, 128, 512);
    let sd = 11; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 70; i++) {                            // włókna wzdłuż klawisza
      const x = rnd() * 128, a = 0.015 + rnd() * 0.035;
      g.strokeStyle = (rnd() < 0.5 ? "rgba(120,100,60," : "rgba(255,255,255,") + a + ")";
      g.lineWidth = 0.5 + rnd() * 1.4; g.beginPath(); g.moveTo(x, 0);
      g.bezierCurveTo(x + (rnd() - 0.5) * 6, 170, x + (rnd() - 0.5) * 6, 340, x + (rnd() - 0.5) * 4, 512); g.stroke();
    }
    const img = g.getImageData(0, 0, 128, 512), d = img.data;  // ziarno
    for (let i = 0; i < d.length; i += 4) { const n = (rnd() - 0.5) * 7; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
    g.putImageData(img, 0, 0);
    _ivoryTex = new THREE.CanvasTexture(c);
    if ("SRGBColorSpace" in THREE) _ivoryTex.colorSpace = THREE.SRGBColorSpace;
    _ivoryTex.anisotropy = 4; _ivoryTex.needsUpdate = true;
    return _ivoryTex;
  }

  function getKeyMaterial(isBlack, tex, vfx) {
    const key = `key-mat4:${isBlack}:${tex ? tex.uuid : "none"}:${!!vfx}`;
    let mat = matCache.get(key);
    if (mat) return mat;
    if (matCache.size > 80) disposeCache(matCache);
    if (isBlack) {
      // czarny lakier fortepianowy z modelu (glossiness ~0.92)
      mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff, roughness: 0.1, metalness: 0.06,
        clearcoat: 1.0, clearcoatRoughness: 0.02, envMapIntensity: BLACK_ENV,
      });
    } else {
      // biały klawisz: półmat jak w modelu (glossiness ~0.4)
      mat = new THREE.MeshPhysicalMaterial({
        color: 0xffffff, roughness: 0.4, metalness: 0.0,
        clearcoat: 0.34, clearcoatRoughness: 0.26, envMapIntensity: WHITE_ENV,
      });
      if (!tex) tex = getIvoryTexture();
    }
    if (tex) {
      mat.map = tex;
      if (vfx) {
        mat.emissiveMap = tex;
        mat.emissive = new THREE.Color(0x333333);
        mat.emissiveIntensity = 0.35;
      }
    }
    patchKeyMaterial(mat, isBlack ? 1 : 0);
    matCache.set(key, mat);
    return mat;
  }

  // Tekstura klawisza z CanvasPattern ze script.js (getKeyTexturePattern):
  // biała baza + wzór z tą samą przezroczystością co w widoku 2D.
  function getPatternTexture(pattern, w, h, tag, isBlack, isVfx) {
    if (!pattern) return null;
    const key = `pat:${tag}:${isBlack ? "b" : "w"}:${Math.round(w)}x${Math.round(h)}`;
    let tex = texCache.get(key);
    if (tex) return tex;
    if (texCache.size > 40) disposeCache(texCache);
    const c = document.createElement("canvas");
    c.width = Math.max(2, Math.ceil(w));
    c.height = Math.max(2, Math.ceil(h));
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, c.width, c.height);
    g.globalAlpha = isVfx ? (isBlack ? 0.6 : 0.75) : (isBlack ? 0.35 : 0.5);
    g.fillStyle = pattern;
    g.fillRect(0, 0, c.width, c.height);
    tex = new THREE.CanvasTexture(c);
    if ("SRGBColorSpace" in THREE) tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  function getNoteMaterialForColor() {
    // Nuty mają kolor per-instancję (instanceColor), więc materiał może
    // być jeden, biały — kolor nakładany przez setColorAt.
    const key = "note-shared";
    let mat = matCache.get(key);
    if (mat) return mat;
    mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.35,
      metalness: 0.08,
      emissiveIntensity: 0.55,
      envMapIntensity: 0.35,
    });
    matCache.set(key, mat);
    return mat;
  }

  // Proceduralna mapa otoczenia w stylu studia: ciemny pokój + kilka jasnych softboxów. Lakierowane
  // czarne klawisze odbijają głównie ciemność i tylko wąskie, wyraźne refleksy (jak prawdziwy
  // fortepian), a nie jednolitą szarość jasnego nieba. Oś Z to "góra" (tak jak w całej scenie).
  function buildEnvironment(r) {
    const pmrem = new THREE.PMREMGenerator(r);
    const envScene = new THREE.Scene();
    const R = 40;
    const geo = new THREE.SphereGeometry(R, 32, 20);
    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color(), sky = new THREE.Color(0x1b202b), hor = new THREE.Color(0x4a4640), gnd = new THREE.Color(0x050608);
    for (let i = 0; i < pos.count; i++) {
      const nz = pos.getZ(i) / R;
      if (nz > 0.02) c.copy(hor).lerp(sky, Math.min(1, nz / 0.6));
      else if (nz < -0.02) c.copy(hor).lerp(gnd, Math.min(1, -nz / 0.35));
      else c.copy(hor);
      colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, toneMapped: false });
    envScene.add(new THREE.Mesh(geo, mat));
    // softboxy: [szerokość, wysokość, x, y, z, r, g, b] (wartości > 1 = światło HDR)
    const boxes = [
      [64, 9, 0, 7, 36, 6.0, 5.8, 5.4],      // długa listwa nad klawiaturą -> pas odblasku wzdłuż klawiszy
      [56, 16, 0, 38, 12, 2.0, 2.2, 2.5],    // chłodne "okno" po dalekiej stronie
      [12, 28, -36, -4, 12, 2.4, 2.1, 1.7],  // ciepły softbox z lewej
      [12, 28, 36, -4, 12, 1.5, 1.7, 2.0],   // chłodny softbox z prawej
      [40, 10, 0, -37, 14, 1.3, 1.25, 1.2],  // słaba listwa od strony kamery (połysk przodów klawiszy)
    ];
    const boxGeos = [], boxMats = [];
    for (const b of boxes) {
      const g = new THREE.PlaneGeometry(b[0], b[1]);
      const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(b[5], b[6], b[7]), side: THREE.DoubleSide, toneMapped: false });
      const mesh = new THREE.Mesh(g, m);
      mesh.position.set(b[2], b[3], b[4]);
      mesh.lookAt(0, 0, 0);
      envScene.add(mesh);
      boxGeos.push(g); boxMats.push(m);
    }
    const tex = pmrem.fromScene(envScene, 0.025).texture;
    pmrem.dispose(); geo.dispose(); mat.dispose();
    boxGeos.forEach((g) => g.dispose()); boxMats.forEach((m) => m.dispose());
    return tex;
  }

  function init(canvas) {
    if (!available()) return false;
    if (renderer && renderer.domElement === canvas) return true;
    // Wymiana canvasu: pełne sprzątanie (tekstury, siatki, pule refract/halo z POPRZEDNIEJ sceny).
    // Samo renderer.dispose() zostawiało je w pamięci, a pule trzymały siatki niedodane do nowej sceny.
    if (renderer) disposeAll();

    renderer = new THREE.WebGLRenderer({
      canvas, alpha: true, antialias: true,
      premultipliedAlpha: true, preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(1);
    renderer.localClippingEnabled = true;
    renderer.setClearColor(0x000000, 0);
    if (renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }
    if ("outputColorSpace" in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
    else if ("outputEncoding" in renderer) renderer.outputEncoding = THREE.sRGBEncoding;
    // Bez tone mappingu: ACES ściemniał biel klawiszy do szarości.
    if ("NoToneMapping" in THREE) renderer.toneMapping = THREE.NoToneMapping;

    scene = new THREE.Scene();
    // far=12000 gives headroom for the extended "runway" — notes are now
    // kept visible up to canvas.height*3 past the top of the flat 2D view
    // (see script.js's offscreenTop), specifically so they read as
    // approaching from far in the distance instead of popping in.
    camera = new THREE.PerspectiveCamera(44, 1, 1, 12000);
    // Z jest "górą" w tej scenie (klawisze/nuty rosną wzdłuż Z) — patrz
    // komentarz na górze pliku — więc kamera musi wiedzieć, że "up" to Z,
    // inaczej orbitowanie wokół osi Z zaczęłoby się przekręcać/kolebać.
    camera.up.set(0, 0, 1);

    ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);
    hemiLight = new THREE.HemisphereLight(0xdfe9ff, 0x171310, 0.55);
    scene.add(hemiLight);

    keyLight = new THREE.DirectionalLight(0xfff3e0, 1.25);
    keyLight.castShadow = false; // shadows off: they drew a ghost copy of the black keys above the keyboard
    keyLight.shadow.mapSize.width = 2048;
    keyLight.shadow.mapSize.height = 2048;
    keyLight.shadow.bias = -0.0018;
    keyLight.shadow.normalBias = 0.6;
    scene.add(keyLight);
    scene.add(keyLight.target);

    fillLight = new THREE.DirectionalLight(0x9fc0ff, 0.4);
    scene.add(fillLight);
    scene.add(fillLight.target);

    lamps = [];
    for (let i = 0; i < KEYLAMP_N; i++) lamps.push({ midi: -1, level: 0 });

    try {
      envMap = buildEnvironment(renderer);
      scene.environment = envMap;
    } catch (e) { envMap = null; scene.environment = null; }

    whiteInst = blackInst = noteInst = null;
    groundPlane = null;
    flatPlane = null; baseSlab = null; bgScene = null;
    return true;
  }

  function disposeAll() {
    disposeCache(geoCache);
    disposeCache(matCache);
    disposeCache(texCache);
    pressAnim.clear(); animating = false; lastAnimT = 0;
    for (const it of refractPool.values()) { if (scene) { scene.remove(it.mesh); if (it.pre) scene.remove(it.pre); } it.tex.dispose(); it.mat.dispose(); }
    disposeLed();
    refractPool.clear();
    if (noteGeo && noteGeo.dispose) noteGeo.dispose();
    noteGeo = null;
    if (envMap && envMap.dispose) envMap.dispose();
    envMap = null;
    // Zasoby, które wcześniej były tylko zerowane (zostawały w pamięci GPU):
    const freeObj = (o) => { if (!o) return; if (o.geometry && o.geometry.dispose) o.geometry.dispose(); const m = o.material; if (m) { if (Array.isArray(m)) m.forEach((x) => x.dispose && x.dispose()); else if (m.dispose) m.dispose(); } };
    for (const inst of [whiteInst, blackInst, noteInst]) { if (inst && inst.dispose) inst.dispose(); }
    freeObj(groundPlane); freeObj(flatPlane); freeObj(baseSlab);
    if (bgScene) bgScene.traverse(freeObj);
    if (flatTex) flatTex.dispose();
    if (bgTex) bgTex.dispose();
    if (overlayDepthMat) { overlayDepthMat.dispose(); overlayDepthMat = null; }
    if (depthOnlyMat) { depthOnlyMat.dispose(); depthOnlyMat = null; }
    flatTex = flatMat = bgTex = bgMat = bgCam = null;
    camCache = { key: "", d: 0, ty: 0, stretch: 1 };
    if (renderer) { renderer.dispose(); renderer = null; }
    scene = null; camera = null;
    ambientLight = hemiLight = keyLight = fillLight = null;
    lamps = null;
    whiteInst = blackInst = noteInst = null;
    groundPlane = null;
    flatPlane = null; baseSlab = null; bgScene = null;
  }

  // ---- Sterowanie orbitą (wywoływane z obsługi wskaźnika w script.js) --
  function orbitDrag(dxPix, dyPix) {
    orbit.yaw -= dxPix * 0.0065;
    orbit.pitch = clamp(orbit.pitch - dyPix * 0.0065, ORBIT_PITCH_MIN, ORBIT_PITCH_MAX);
  }
  function orbitZoom(deltaY) {
    orbit.dist = clamp(orbit.dist * (1 + deltaY * 0.0011), ORBIT_DIST_MIN, ORBIT_DIST_MAX);
  }
  function orbitReset() {
    orbit.yaw = 0; orbit.pitch = ORBIT_PITCH_FLAT; orbit.dist = 1.0;
  }
  function getOrbitState() { return { yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist }; }

  function ensureInstanced(current, count, geometry, material) {
    if (current && current.userData.cap >= count && current.userData.geo === geometry) {
      current.count = Math.max(1, count);
      if (current.material !== material) current.material = material;
      return current;
    }
    if (current) { scene.remove(current); }
    const cap = Math.max(4, Math.ceil(count * 1.25));
    const mesh = new THREE.InstancedMesh(geometry, material, cap);
    mesh.userData.cap = cap;
    mesh.userData.geo = geometry;
    mesh.count = Math.max(1, count);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false; // self-shadowing on keys produced blotchy grey patches
    scene.add(mesh);
    return mesh;
  }

  function setInstance(mesh, i, x, y, z) {
    _mat4.identity();
    _mat4.setPosition(x, -y, z);
    mesh.setMatrixAt(i, _mat4);
  }

  // Hinges the key around its own local origin — which, by construction
  // (the shape spans local y in [-h,0], z in [0,depth], origin at the
  // back-top edge), IS the key's real-world back-top edge — by `angle`
  // radians, then places it at world (x,-y,z). A positive angle sinks the
  // front edge down in Z, which is exactly what a physical key does when
  // pressed. Much more convincing than a plain translate.
  function setInstanceTilt(mesh, i, x, y, z, angle) {
    if (!angle) { setInstance(mesh, i, x, y, z); return; }
    _mat4.makeRotationX(angle);
    _mat4.setPosition(x, -y, z);
    mesh.setMatrixAt(i, _mat4);
  }

  function setNoteInstance(mesh, i, x, y, z, w, h, depth, color) {
    _scale.set(w, h, depth);
    _pos.set(x, -y, z);
    _mat4.compose(_pos, _quatIdentity, _scale);
    mesh.setMatrixAt(i, _mat4);
    if (mesh.setColorAt) mesh.setColorAt(i, color);
  }

  function updateCamera(width, height, pianoY, whiteH) {
    camera.aspect = width / Math.max(1, height);
    camera.updateProjectionMatrix();

    // Cel kamery: mniej więcej przód klawiatury, na środku szerokości —
    // to jest punkt, wokół którego się obraca i przybliża/oddala.
    // Domyślnie (pitch ~90°) kamera stoi nad środkiem canvasu w takiej
    // odległości, że płaszczyzna z=0 mapuje się 1:1 na piksele — dzięki
    // temu saber/cząsteczki/glow 2D leżą dokładnie na klawiszach 3D.
    // Obrót od tego widoku jest opcjonalny (przeciągnięcie).
    const targetX = width * 0.5;
    const targetY = -height * 0.5;
    const targetZ = 0;
    const baseDist = (height * 0.5) / Math.tan((camera.fov * Math.PI / 180) / 2) * orbit.dist;
    const cp = Math.cos(orbit.pitch), sp = Math.sin(orbit.pitch);
    const cy = Math.cos(orbit.yaw), sy = Math.sin(orbit.yaw);

    const camX = targetX + baseDist * cp * sy;
    const camY = targetY - baseDist * cp * cy; // kamera cofa się "za" scenę (w stronę skąd lecą nuty)
    const camZ = targetZ + baseDist * sp;

    camera.position.set(camX, camY, camZ);
    camera.lookAt(targetX, targetY, targetZ);

    keyLight.position.set(targetX - width * 0.15, targetY + height * 0.5, targetZ + height * 0.9);
    keyLight.target.position.set(targetX, targetY, 0);
    keyLight.target.updateMatrixWorld();

    const pad = Math.max(width, height) * 0.35;
    keyLight.shadow.camera.left = -pad; keyLight.shadow.camera.right = pad;
    keyLight.shadow.camera.top = pad; keyLight.shadow.camera.bottom = -pad;
    keyLight.shadow.camera.near = 1; keyLight.shadow.camera.far = height * 3 + 500;
    keyLight.shadow.camera.updateProjectionMatrix();

    fillLight.position.set(targetX + width * 0.3, targetY - height * 0.2, targetZ + height * 0.5);
    fillLight.target.position.set(targetX, targetY, 0);
    fillLight.target.updateMatrixWorld();
  }

  // Shared by render() (full 3D scene) and renderComposite() (flat notes).
  // Przenosi macierz klawisza na siatkę-nakładkę i chowa instancję
  // (skala 0), żeby nie było dwóch klawiszy w tym samym miejscu.
  // Translucent refract overlays are separate meshes, so they need the same colour-less depth
  // pre-pass as the instanced keys. Without it every hidden face (neighbouring key sides, the
  // black key inside a white one) shows through the overlay -> a white smear that lingers
  // after the key is released.
  let overlayDepthMat = null;
  function syncOverlayPrepass(item, geo, alpha) {
    if (alpha >= 0.999) { if (item.pre) item.pre.visible = false; return; }
    if (!overlayDepthMat) {
      overlayDepthMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true });
      overlayDepthMat.clippingPlanes = [getBackClip()];
    }
    if (!item.pre) {
      item.pre = new THREE.Mesh(geo, overlayDepthMat);
      item.pre.frustumCulled = false; item.pre.castShadow = false; item.pre.receiveShadow = false;
      item.pre.matrixAutoUpdate = false; item.pre.renderOrder = -2;
      scene.add(item.pre);
    }
    item.pre.geometry = geo;
    item.pre.matrix.copy(item.mesh.matrix);
    item.pre.matrixWorldNeedsUpdate = true;
    item.pre.visible = true;
  }

  function hideForOverlay(inst, i, item, geo, alpha) {
    inst.getMatrixAt(i, _tmpM);
    item.mesh.geometry = geo;
    item.mesh.matrix.copy(_tmpM);
    item.mesh.matrixAutoUpdate = false;
    item.mesh.matrixWorldNeedsUpdate = true;
    item.mesh.visible = true;
    syncOverlayPrepass(item, geo, alpha);
    // While the overlay is (almost) fully opaque the real key underneath is not needed - and two
    // coplanar surfaces z-fight (jagged dark streaks). Hide it then; it comes back for the fade-out.
    _tmpM.makeScale(0, 0, 0);
    inst.setMatrixAt(i, _tmpM);
  }

  // Key halo: light that glows AROUND a pressed key (above its back edge, to the sides and a bit
  // below the front), not on the key itself - the key keeps its own note colour. One additive
  // instanced layer per key kind (2 draw calls in total, whatever the number of held keys).
  // Works at every piano Alpha (before it only appeared when Alpha < 1).
  const ledPool = {};
  let _ledM = null, _ledP = null, _ledS = null, _ledQ = null, _ledC = null, _ledW = null;
  const _sstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  // Halo margins in key widths (so it looks the same for white and black keys).
  const HALO_MX = 1.7, HALO_MT = 3.4, HALO_MB = 0.6;

  // Texture authored in key-width units: key = 1 wide, r tall (r = keyH / keyW), centred on X = 0,
  // back edge at Y = 0, front edge at Y = r (Y grows downward). Signed distance to the key rect
  // drives the glow; it fades to 0 on the key itself.
  function makeHaloTex(r) {
    const TW = 128, TH = 192;
    const QWu = 1 + 2 * HALO_MX, QHu = HALO_MT + r + HALO_MB;
    const c = document.createElement("canvas"); c.width = TW; c.height = TH;
    const g = c.getContext("2d"), img = g.createImageData(TW, TH);
    for (let y = 0; y < TH; y++) {
      const v = y / (TH - 1), Y = v * QHu - HALO_MT;
      for (let x = 0; x < TW; x++) {
        const u = x / (TW - 1), X = (u - 0.5) * QWu;
        const sdx = Math.abs(X) - 0.5, sdy = Math.max(-Y, Y - r);
        const d = Math.hypot(Math.max(sdx, 0), Math.max(sdy, 0)) + Math.min(Math.max(sdx, sdy), 0);
        const dd = Math.max(d, 0);
        // Light only ABOVE the keyboard's back edge (spreading up and sideways over the falling
        // notes) and bleeding just a hair onto the key tops; nothing along the key sides or
        // front, so there are no hard edges on the keys. Reaches 0 well before the quad border.
        const Xd = Math.max(Math.abs(X) - 0.5, 0), U = Math.max(-Y, 0);
        const t = Math.min(1, Math.hypot(Xd / HALO_MX, U / HALO_MT));
        const fall = 1 - _sstep(0, 1, t);
        let a = 1.0 * Math.pow(fall, 1.6);
        a += 0.7 * Math.exp(-(X * X) / (2 * 0.33 * 0.33)) * (1 - _sstep(0, 1, U / HALO_MT));
        // Nothing on the key tops (neither this key nor its neighbours): the additive light used to
        // whiten the upper part of the pressed key and tint the keys next to it.
        if (Y > 0) a *= 1 - _sstep(0, 0.08, Y);
        const i = (y * TW + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
        img.data[i + 3] = Math.round(255 * Math.min(1, a));
      }
    }
    g.putImageData(img, 0, 0);
    return _ledTexFrom(c);
  }
  function _ledTexFrom(c) {
    const t = new THREE.CanvasTexture(c);
    t.generateMipmaps = false; t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
    return t;
  }
  function ensureLed(poolKey, cap, sig, makeTex, order) {
    let L = ledPool[poolKey];
    if (!L || L.cap < cap) {
      if (L) { scene.remove(L.mesh); if (L.mesh.dispose) L.mesh.dispose(); L.mat.dispose(); if (L.tex) L.tex.dispose(); }
      const mat = new THREE.MeshBasicMaterial({
        transparent: true, depthWrite: false, depthTest: false,
        blending: THREE.AdditiveBlending, toneMapped: false,
      });
      const geo = new THREE.PlaneGeometry(1, 1);
      let notch = null;
      if (poolKey.charAt(0) === "w") {
        // White keys: cut the spots hidden under the neighbouring black keys out of the glow, so
        // pressing a white key never lights up the black keys next to it. Per instance:
        // (left limit x, right limit x, notch top y, notch bottom y), all in the quad's local
        // -0.5..0.5 space; inside the y band everything left of x0 / right of x1 is cut.
        notch = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
        for (let q = 0; q < cap; q++) notch.setXYZW(q, -10, 10, 0, 0);
        geo.setAttribute("aNotch", notch);
        mat.onBeforeCompile = (sh) => {
          sh.vertexShader = "attribute vec4 aNotch;\nvarying vec2 vLocalXY;\nvarying vec4 vNotch;\n" +
            sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvLocalXY = position.xy;\nvNotch = aNotch;");
          sh.fragmentShader = "varying vec2 vLocalXY;\nvarying vec4 vNotch;\n" +
            sh.fragmentShader.replace("#include <map_fragment>", `#include <map_fragment>
              if (vLocalXY.y < vNotch.z && vLocalXY.y > vNotch.w) {
                diffuseColor.a *= smoothstep(vNotch.x - 0.03, vNotch.x + 0.01, vLocalXY.x) * (1.0 - smoothstep(vNotch.y - 0.01, vNotch.y + 0.03, vLocalXY.x));
              }`);
        };
      }
      const mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.frustumCulled = false; mesh.renderOrder = order; mesh.castShadow = false; mesh.receiveShadow = false;
      scene.add(mesh);
      L = ledPool[poolKey] = { mesh, mat, tex: null, sig: "", cap, notch };
    }
    if (L.sig !== sig) {
      if (L.tex) L.tex.dispose();
      const first = !L.tex;
      L.tex = makeTex(); L.mat.map = L.tex; L.sig = sig;
      if (first) L.mat.needsUpdate = true;
    }
    return L;
  }
  function disposeLed() {
    for (const k of Object.keys(ledPool)) {
      const L = ledPool[k]; if (!L) continue;
      if (scene) scene.remove(L.mesh);
      if (L.mesh.dispose) L.mesh.dispose();
      L.mat.dispose(); if (L.tex) L.tex.dispose();
      delete ledPool[k];
    }
  }
  function updateKeyGlow(o, light) {
    const { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, blackKeyShift, pianoY, D, active } = o;
    // Always on; the piano "Alpha" slider sets how much light there is (1 = full).
    const strength = 0.9 * Math.max(0, Math.min(1, light));
    if (!active || active.size === 0) {
      for (const k of Object.keys(ledPool)) ledPool[k].mesh.visible = false;
      return;
    }
    if (!_ledM) {
      _ledM = new THREE.Matrix4(); _ledP = new THREE.Vector3(); _ledS = new THREE.Vector3();
      _ledQ = new THREE.Quaternion(); _ledC = new THREE.Color(); _ledW = new THREE.Color(1, 1, 1);
    }
    const gap = Math.max(0, D.keyGap || 0) * whiteW;
    const keyW = whiteW - gap;
    const bW = blackW * (D.blackWScale || 1);
    const run = (kind, keys, black) => {
      if (!keys.length) return;
      const w = black ? bW : keyW, h = black ? blackH : whiteH;
      const top = (black ? (D.blackRise + D.blackDepth) : D.whiteDepth) + 1;
      const r = h / Math.max(1e-6, w);
      const rq = Math.round(r * 20) / 20;                              // texture only rebuilt when the key aspect changes
      const spill = w * HALO_MT;
      const QW = w * (1 + 2 * HALO_MX), QH = spill + h + w * HALO_MB;
      const hl = ensureLed(kind + "halo", keys.length, kind + rq, () => makeHaloTex(rq), black ? 6 : 5);
      let any = false;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const info = active.get(k.midi);
        const lvl = info ? Math.min(1, (info.c !== undefined ? info.c : info.velocity)) : 0;
        if (lvl < 0.03) {
          _ledM.makeScale(0, 0, 0);
          hl.mesh.setMatrixAt(i, _ledM);
          if (hl.notch) hl.notch.setXYZW(i, -10, 10, 0, 0);
          continue;
        }
        const left = black ? (k.localWIdx * whiteW + whiteW - bW / 2 + blackKeyShift(k.note)) : (k.localWIdx * whiteW + gap / 2);
        const cx = left + w / 2;
        // quad top sits `spill` above the key's back edge (world y = -pianoY)
        _ledP.set(cx, -pianoY + spill - QH / 2, top);
        _ledS.set(QW, QH, 1);
        _ledM.compose(_ledP, _ledQ, _ledS);
        hl.mesh.setMatrixAt(i, _ledM);
        _ledC.copy(info.color ? vividColor(info.color).color : _ledW).multiplyScalar(lvl * strength * 1.35);
        hl.mesh.setColorAt(i, _ledC);

        any = true;
      }
      hl.mesh.count = keys.length;
      hl.mesh.instanceMatrix.needsUpdate = true;
      if (hl.mesh.instanceColor) hl.mesh.instanceColor.needsUpdate = true;
      if (hl.notch) hl.notch.needsUpdate = true;
      hl.mesh.visible = any;
    };
    run("w", whiteKeys, false);
    run("b", blackKeys, true);
  }

  // Settings come from window.KEYLAMP = { on, intensity, range, height } (set by the Piano panel in player.html).
  // The glow itself is computed in the key shader (see SHINE/LAMP block in patchKeyMaterial): every key fragment sums
  // soft colour blobs around the pressed keys, so it does not depend on Three.js light units and always shows.
  function updateKeyLamps(o) {
    if (!lamps || !LAMP_U) return;
    const cfg = window.KEYLAMP || {};
    const on = cfg.on !== false;
    const amt = (typeof cfg.intensity === "number") ? cfg.intensity : 0.8;
    const rangeK = (typeof cfg.range === "number") ? cfg.range : 3.5;      // reach, in white-key widths
    const lenK = (typeof cfg.height === "number") ? cfg.height : 0.7;      // how far the glow runs along the key
    const { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, blackKeyShift, pianoY, D, active } = o;
    LAMP_U.amt.value = (on && amt > 0) ? amt : 0;
    LAMP_U.len.value = 1 + 3 * lenK;

    const want = [];
    if (LAMP_U.amt.value > 0 && active && active.size) {
      for (const [midi, info] of active) {
        if (!info || !info.color) continue;
        const lvl = Math.min(1, (info.c !== undefined ? info.c : info.velocity));
        if (lvl > 0.03) want.push({ midi, info, lvl });
      }
      want.sort((a, b) => b.lvl - a.lvl);
      if (want.length > KEYLAMP_N) want.length = KEYLAMP_N;
    }
    const gap = Math.max(0, D.keyGap || 0) * whiteW;
    const keyW = whiteW - gap;
    const bW = blackW * (D.blackWScale || 1);
    const pos = new Map();
    if (want.length) {
      const wanted = new Set(want.map(w => w.midi));
      for (const k of whiteKeys) if (wanted.has(k.midi)) pos.set(k.midi, { x: k.localWIdx * whiteW + gap / 2 + keyW / 2, y: -(pianoY + whiteH * 0.5) });
      for (const k of blackKeys) if (wanted.has(k.midi)) pos.set(k.midi, { x: k.localWIdx * whiteW + whiteW - bW / 2 + blackKeyShift(k.note) + bW / 2, y: -(pianoY + blackH * 0.5) });
    }
    const byMidi = new Map(want.map(w => [w.midi, w]));
    for (const l of lamps) if (l.midi >= 0 && !byMidi.has(l.midi)) l.midi = -2;          // -2 = fading out
    const taken = new Set(lamps.filter(l => l.midi >= 0).map(l => l.midi));
    for (const w of want) {
      if (taken.has(w.midi)) continue;
      const free = lamps.find(l => l.midi === -1) || lamps.find(l => l.midi === -2 && l.level < 0.35);
      if (free) { free.midi = w.midi; taken.add(w.midi); }
    }
    const reach = Math.max(1, whiteW * rangeK);
    for (let i = 0; i < lamps.length; i++) {
      const l = lamps[i];
      const w = l.midi >= 0 ? byMidi.get(l.midi) : null;
      const p = w ? pos.get(l.midi) : null;
      const target = (w && p) ? w.lvl : 0;
      l.level += (target - l.level) * 0.35;                                   // smooth on/off, no popping
      if (l.level < 0.01 && target === 0) { l.level = 0; l.midi = -1; }
      if (w && p) { l.x = p.x; l.y = p.y; l.c = w.info.color; }
      if (l.level > 0 && l.x !== undefined) {
        LAMP_U.pos.value[i].set(l.x, l.y, l.level, reach);
        _lampC.set(l.c);
        LAMP_U.col.value[i].set(_lampC.r, _lampC.g, _lampC.b);
      } else {
        LAMP_U.pos.value[i].set(0, 0, 0, 0);
      }
    }
  }

  function updateKeys(o) {
    const { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, blackKeyShift, P, pianoY, D, active, tex, overlay } = o;
    // Diagnostics: type  KEYCOLOR_DEBUG = true  in the browser console. Logs (about twice a second) the colour each
    // pressed key receives in the 3D scene, so it can be compared with the "script" lines logged by script.js.
    if (window.KEYCOLOR_DEBUG && active && active.size) {
      const _now = performance.now();
      if (!window._kcdSceneT || _now - window._kcdSceneT > 500) {
        window._kcdSceneT = _now;
        const rows = [];
        for (const [m, inf] of active) rows.push({ midi: m, color: inf && inf.color, color2: inf && inf.color2, c: inf && inf.c, vivid: inf && inf.color ? vividColor(inf.color).style : null });
        console.log("[KEYCOLOR scene]", JSON.stringify(rows));
      }
    }
    const pianoAlpha = (typeof o.alpha === "number") ? clamp(o.alpha, 0.05, 1) : 1;
    // Szerokości z szczeliną (białe) i węższe czarne — jak w modelu.
    const gap = Math.max(0, D.keyGap || 0) * whiteW;
    const keyW = whiteW - gap;
    const bW = blackW * (D.blackWScale || 1);
    const whiteGeo = getKeyGeometry("w", keyW, whiteH, D.whiteDepth, D.whiteRadius, D.bevel);
    const blackGeo = getKeyGeometry("b", bW, blackH, D.blackDepth, D.blackRadius, D.bevel);
    const whiteMat = getKeyMaterial(false, tex ? tex.white : null, tex && tex.vfx);
    const blackMat = getKeyMaterial(true, tex ? tex.black : null, tex && tex.vfx);
    applyAlpha(whiteMat, pianoAlpha); applyAlpha(blackMat, pianoAlpha);
    // Alpha slider = how dark the resting keys are (pressed keys keep the full note colour)
    const dimF = (typeof o.dim === "number") ? clamp(o.dim, 0, 1) : 1; // 0 = black keys
    // Reflections / clearcoat must dim together with the colour, otherwise dark keys get a milky white sheen.
    whiteMat.envMapIntensity = WHITE_ENV * (0.1 + 0.9 * dimF); blackMat.envMapIntensity = BLACK_ENV * (0.1 + 0.9 * dimF);
    const look = window.KEYLOOK || {};
    const gloss = (typeof look.gloss === "number") ? look.gloss : 0.5;
    const shineK = (typeof look.shine === "number") ? look.shine : 0.5;
    const warmK = (typeof look.warm === "number") ? look.warm : 0.25;
    // gloss 0 = the previous look; higher = glossier ivory (more clearcoat, tighter reflections)
    whiteMat.clearcoat = Math.min(1, 0.34 + 0.5 * gloss);
    whiteMat.roughness = Math.max(0.15, 0.4 - 0.16 * gloss);
    whiteMat.clearcoatRoughness = Math.max(0.06, 0.26 - 0.16 * gloss);
    const whiteRestColor = _tmpColorA.set(P.whiteTop || "#f6f6f6").multiplyScalar(dimF);
    if (warmK > 0) whiteRestColor.multiply(_warmC.setRGB(1, 1 - 0.035 * warmK, 1 - 0.12 * warmK));   // faint ivory warmth
    const blackRestColor = _tmpColorB.set(P.blackMid || "#16171f").multiplyScalar(dimF);
    // AO: maska czarnych klawiszy (do cienia obok nich na białych) + uniformy shadera
    _blackMask.fill(0);
    for (let i = 0; i < blackKeys.length; i++) _blackMask[blackKeys[i].midi & 127] = 1;
    const wKU = whiteMat.userData.keyU, bKU = blackMat.userData.keyU;
    if (wKU) { wKU.uAOH.value = D.whiteDepth; wKU.uAOP.value.set(Math.max(0.05, (bW * 0.5 - gap * 0.5) / Math.max(1e-3, keyW)), Math.min(0.95, blackH / Math.max(1, whiteH)), 1); }
    if (bKU) bKU.uAOH.value = D.blackDepth;
    if (wKU && wKU.uShine) wKU.uShine.value = shineK;
    if (bKU && bKU.uShine) bKU.uShine.value = shineK;

    lastWhiteKeys = whiteKeys;
    lastBlackKeys = blackKeys;

    // Wciśnięcie = obrót wokół tylnej krawędzi (prawdziwy zawias). Kąt jest
    // liczony ze SKOKU klawisza w pikselach (a nie stałej liczby radianów),
    // więc przód czarnego klawisza zawsze opada o ułamek jego wysokości
    // nad białymi i nigdy nie "tonie" w białych klawiszach (to był błąd:
    // wciśnięty czarny klawisz wyglądał na skrócony/ucięty).
    const travelW = (typeof D.travelW === "number") ? D.travelW : whiteW * 0.3;
    const travelB = (typeof D.travelB === "number") ? D.travelB : whiteW * 0.22;
    const angW = Math.atan2(travelW, Math.max(1, whiteH));
    const angB = Math.atan2(travelB, Math.max(1, blackH));
    const PRESS_ANGLE_WHITE = angW, PRESS_ANGLE_BLACK = angB;

    whiteInst = ensureInstanced(whiteInst, Math.max(1, whiteKeys.length), whiteGeo, whiteMat);
    syncDepthPrepass("w", whiteInst, pianoAlpha);
    const [wC2, wGM, wPR] = ensureGradAttrs(whiteInst);
    const wAO = whiteInst.geometry.getAttribute("instAO");
    for (let i = 0; i < whiteKeys.length; i++) {
      const k = whiteKeys[i];
      const pc = k.midi % 12;
      if (wAO) wAO.setXY(i,
        ((pc === 2 || pc === 4 || pc === 7 || pc === 9 || pc === 11) && _blackMask[(k.midi - 1) & 127]) ? 1 : 0,
        ((pc === 0 || pc === 2 || pc === 5 || pc === 7 || pc === 9) && _blackMask[(k.midi + 1) & 127]) ? 1 : 0);
      _jitCol.copy(whiteRestColor).multiplyScalar(keyJit(k.midi));
      const info = active ? active.get(k.midi) : undefined;
      const pressed = !!info;
      const v = pressed ? info.velocity : 0;
      const x = k.localWIdx * whiteW + gap / 2;
      const angle = pressed ? PRESS_ANGLE_WHITE * v : 0;
      setInstanceTilt(whiteInst, i, x, pianoY, pressed ? -travelW * 0.5 * v : 0, angle);
      if (overlay && overlay.has(k.midi)) hideForOverlay(whiteInst, i, overlay.get(k.midi), whiteGeo, pianoAlpha);
      if (whiteInst.setColorAt) {
        if (pressed && info.color) {
          _tmpColorD.set(info.color).offsetHSL(0, 0, 0.03); // note colour (barely lightened: lights already brighten it)
          const t = Math.min(1, (info.c !== undefined ? info.c : v));
          _tmpColorC.copy(_jitCol).lerp(_tmpColorD, t);
          whiteInst.setColorAt(i, _tmpColorC);
        } else {
          whiteInst.setColorAt(i, _jitCol);
        }
      }
      wPR.setX(i, (pressed && info.color) ? Math.min(1, (info.c !== undefined ? info.c : v)) : 0);
      if (pressed && info.color2) {
        _tmpColorD.set(info.color2);
        wC2.setXYZ(i, _tmpColorD.r, _tmpColorD.g, _tmpColorD.b);
        wGM.setX(i, Math.min(1, (info.c !== undefined ? info.c : v)));
      } else wGM.setX(i, 0);
    }
    wC2.needsUpdate = true; wGM.needsUpdate = true; wPR.needsUpdate = true; if (wAO) wAO.needsUpdate = true;
    whiteInst.instanceMatrix.needsUpdate = true;
    if (whiteInst.instanceColor) whiteInst.instanceColor.needsUpdate = true;

    blackInst = ensureInstanced(blackInst, Math.max(1, blackKeys.length), blackGeo, blackMat);
    syncDepthPrepass("b", blackInst, pianoAlpha);
    const [bC2, bGM, bPR] = ensureGradAttrs(blackInst);
    for (let i = 0; i < blackKeys.length; i++) {
      const k = blackKeys[i];
      const info = active ? active.get(k.midi) : undefined;
      const pressed = !!info;
      const v = pressed ? info.velocity : 0;
      const x = k.localWIdx * whiteW + whiteW - bW / 2 + blackKeyShift(k.note);
      const angle = pressed ? PRESS_ANGLE_BLACK * v : 0;
      setInstanceTilt(blackInst, i, x, pianoY, D.blackRise - (pressed ? travelB * 0.5 * v : 0), angle);
      if (overlay && overlay.has(k.midi)) hideForOverlay(blackInst, i, overlay.get(k.midi), blackGeo, pianoAlpha);
      if (blackInst.setColorAt) {
        if (pressed && info.color) {
          _tmpColorD.set(info.color).offsetHSL(0, 0, 0.05);
          const t = Math.min(1, (info.c !== undefined ? info.c : v));
          _tmpColorC.copy(blackRestColor).lerp(_tmpColorD, t);
          blackInst.setColorAt(i, _tmpColorC);
        } else {
          blackInst.setColorAt(i, blackRestColor);
        }
      }
      bPR.setX(i, (pressed && info.color) ? Math.min(1, (info.c !== undefined ? info.c : v)) : 0);
      if (pressed && info.color2) {
        _tmpColorD.set(info.color2);
        bC2.setXYZ(i, _tmpColorD.r, _tmpColorD.g, _tmpColorD.b);
        bGM.setX(i, Math.min(1, (info.c !== undefined ? info.c : v)));
      } else bGM.setX(i, 0);
    }
    bC2.needsUpdate = true; bGM.needsUpdate = true; bPR.needsUpdate = true;
    blackInst.instanceMatrix.needsUpdate = true;
    updateKeyGlow(o, (typeof o.light === "number") ? o.light : 1);
    updateKeyLamps(o);
    if (blackInst.instanceColor) blackInst.instanceColor.needsUpdate = true;
  }

  // opts: { width, height, whiteKeys, blackKeys, whiteW, whiteH, blackW,
  //         blackH, blackKeyShift(note), palette, renderScale,
  //         activeMidis (Map midi->{velocity 0..1, color}), notesList (array of
  //         {x,y,w,h,color,isBlack,ghost}), pianoY }
  function render(opts) {
    if (!renderer || !scene || !camera) return false;
    const {
      width, height, whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH,
      blackKeyShift, palette: P, renderScale, activeMidis, notesList, pianoY,
    } = opts;
    const rs = renderScale || 1;
    const D = dims(rs);

    if (width !== curW || height !== curH) {
      curW = width; curH = height;
      renderer.setSize(width, height, false);
    }
    updateCamera(width, height, pianoY, whiteH);

    if (!groundPlane) {
      const g = new THREE.PlaneGeometry(1, 1);
      groundPlane = new THREE.Mesh(g, new THREE.ShadowMaterial({ opacity: 0.32, transparent: true }));
      groundPlane.receiveShadow = true;
      scene.add(groundPlane);
      groundPlane.visible = false; // no cast shadow behind/above the keyboard
    }
    groundPlane.scale.set(width * 2.2, height * 2.4, 1);
    groundPlane.position.set(width * 0.5, -height * 0.5, -1.5 * rs);

    const active = (activeMidis instanceof Map) ? activeMidis
      : (activeMidis ? new Map(Array.from(activeMidis, m => [m, { velocity: 1, color: null }])) : null);

    updateKeys({ whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, blackKeyShift, P, pianoY, D, active });

    // ---- Nuty jako prawdziwe bryły 3D (nie płaskie prostokąty) --------
    const list = notesList || [];
    if (list.length > 0) {
      const noteGeoUnit = getNoteUnitGeometry();
      const noteMat = getNoteMaterialForColor();
      noteInst = ensureInstanced(noteInst, list.length, noteGeoUnit, noteMat);
      noteInst.castShadow = false;
      noteInst.receiveShadow = false;
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        const depth = D.noteDepth * (n.isBlack ? 0.82 : 1);
        _color.set(n.color);
        if (n.ghost) _color.multiplyScalar(0.55);
        setNoteInstance(noteInst, i, n.x, n.y, 0, Math.max(1, n.w), Math.max(1, n.h), depth, _color);
      }
      noteInst.instanceMatrix.needsUpdate = true;
      if (noteInst.instanceColor) noteInst.instanceColor.needsUpdate = true;
    } else if (noteInst) {
      noteInst.count = 0;
    }

    renderer.render(scene, camera);
    return true;
  }

  // =====================================================================
  // TRYB "3D PIANINO + PŁASKIE NUTY" (renderComposite)
  // ---------------------------------------------------------------------
  // Klawiatura to prawdziwe bryły 3D w kamerze perspektywicznej, ale nuty
  // (i saber, cząsteczki, glow — wszystko co script.js rysuje w 2D) NIE są
  // bryłami: to płaska tekstura (canvas 2D) naklejona na pochyloną
  // płaszczyznę, która biegnie od klawiatury w dal. Dzięki temu cały
  // dotychczasowy pipeline 2D zostaje bez zmian, a pianino dostaje głębię.
  // =====================================================================
  let flatPlane = null, flatMat = null, flatTex = null;
  let bgScene = null, bgCam = null, bgMat = null, bgTex = null, baseSlab = null;
  const viewState = { px: 0, py: 0, pz: 0, tx: 0, ty: 0, tz: 0, fov: 40, aspect: 1, keyTop: 0 };
  let camCache = { key: "", d: 0, ty: 0, stretch: 1 };
  // POV follow camera state: k = 0..1 blend between the normal camera and the POV one, x = smoothed look-at x (canvas px), v = its velocity
  const POV = { k: 0, x: null, v: 0, t: 0 };

  const FLAT_VERT = "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }";
  const FLAT_FRAG = [
    "uniform sampler2D map; uniform float vMin; uniform float vSpan; uniform float fadeStart;",
    "varying vec2 vUv;",
    "void main(){",
    "  vec4 c = texture2D(map, vec2(vUv.x, vMin + vUv.y * vSpan));",
    "  float f = 1.0 - smoothstep(fadeStart, 1.0, vUv.y);",
    "  gl_FragColor = c * f;",
    "}"
  ].join("\n");
  const BG_FRAG = "uniform sampler2D map; varying vec2 vUv; void main(){ gl_FragColor = texture2D(map, vUv); }";

  // Dobiera dystans kamery i przesunięcie celu tak, żeby przedni brzeg
  // klawiatury mieścił się w kadrze (~97% szerokości, ~5% od dołu), oraz
  // rozciągnięcie płaszczyzny nut tak, żeby jej dalszy koniec sięgał górnej
  // krawędzi ekranu. Wynik jest cache'owany — liczy się tylko po zmianie
  // rozmiaru/nachylenia, nie co klatkę.
  function solveCompositeCamera(W, H, pianoY, whiteH, tiltDeg, zp, fov) {
    zp = zp || 0; fov = fov || 40;
    const key = [W, H, Math.round(pianoY), Math.round(whiteH), tiltDeg, Math.round(zp * 10), Math.round(fov * 10)].join("|");
    if (camCache.key === key) return camCache;
    const cam = new THREE.PerspectiveCamera(fov, W / H, 1, 600000);
    cam.up.set(0, 0, 1);
    const e = tiltDeg * Math.PI / 180;
    const frontY = -(pianoY + whiteH), nearY = -pianoY;
    const v = new THREE.Vector3();
    const P = (x, y, z) => v.set(x, y, z).project(cam);
    let best = null;
    for (let ty = frontY * 0.9; ty <= nearY * 0.2; ty += Math.abs(frontY) / 60) {
      for (let d = H * 0.6; d < H * 40; d *= 1.02) {
        cam.position.set(W / 2, ty - d * Math.cos(e), d * Math.sin(e));
        cam.lookAt(W / 2, ty, 0); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
        const a = P(0, frontY, 0).clone(), b = P(W, frontY, 0).clone();
        const cost = Math.abs(Math.max(Math.abs(a.x), Math.abs(b.x)) - 0.97) * 4 + Math.abs(a.y + 0.9) * 2;
        if (!best || cost < best.cost) best = { cost, d, ty };
      }
    }
    cam.position.set(W / 2, best.ty - best.d * Math.cos(e), best.d * Math.sin(e));
    cam.lookAt(W / 2, best.ty, 0); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
    let lo = 0.5, hi = 40;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (P(W / 2, nearY + pianoY * m, zp).y < 0.97) lo = m; else hi = m;
    }
    camCache = { key, d: best.d, ty: best.ty, stretch: (lo + hi) / 2 };
    return camCache;
  }

  function ensureCompositeObjects() {
    if (flatPlane) return;
    flatTex = new THREE.CanvasTexture(document.createElement("canvas"));
    flatTex.premultiplyAlpha = true;
    flatTex.generateMipmaps = false;
    flatTex.minFilter = THREE.LinearFilter;
    flatTex.magFilter = THREE.LinearFilter;
    flatMat = new THREE.ShaderMaterial({
      uniforms: { map: { value: flatTex }, vMin: { value: 0 }, vSpan: { value: 1 }, fadeStart: { value: 0.72 } },
      vertexShader: FLAT_VERT, fragmentShader: FLAT_FRAG,
      transparent: true, depthWrite: false,
      // Notes + saber + effects always draw on top of whatever key geometry sits near the back
      // edge (raised black keys used to hide the saber blade).
      depthTest: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    flatPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), flatMat);
    flatPlane.frustumCulled = false;
    flatPlane.renderOrder = 2;
    scene.add(flatPlane);

    bgScene = new THREE.Scene();
    bgCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    bgTex = new THREE.CanvasTexture(document.createElement("canvas"));
    bgTex.generateMipmaps = false;
    bgTex.minFilter = THREE.LinearFilter;
    bgMat = new THREE.ShaderMaterial({
      uniforms: { map: { value: bgTex } },
      vertexShader: FLAT_VERT, fragmentShader: BG_FRAG,
      depthTest: false, depthWrite: false,
    });
    const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bgMat);
    q.frustumCulled = false;
    bgScene.add(q);

    // Ciemna podstawa pod klawiszami — "osadza" klawiaturę w korpusie.
    const slabMat = new THREE.MeshStandardMaterial({ color: 0x0b0b0e, roughness: 0.5, metalness: 0.0, envMapIntensity: 0.6 });
    slabMat.clippingPlanes = [getBackClip()]; // ta sama linia horyzontu co klawisze: nic nie wystaje ponad tylną krawędź
    baseSlab = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), slabMat);
    baseSlab.receiveShadow = true;
    scene.add(baseSlab);
  }

  // opts: jak w render() plus
  //   layerCanvas    — canvas 2D z nutami/efektami (bez tła i bez klawiatury)
  //   backdropCanvas — opcjonalnie: tło (obraz/wideo) rysowane płasko za sceną
  //   clearColor     — kolor tła, gdy nie ma backdropCanvas
  //   tiltDeg        — nachylenie widoku w stopniach (25..80)
  function renderComposite(opts) {
    if (!renderer || !scene || !camera) return false;
    const {
      width, height, whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH,
      blackKeyShift, palette: P, renderScale, activeMidis, pianoY,
      layerCanvas, backdropCanvas, clearColor, keyTexPattern, keyTextureStyle, refractKey,
    } = opts;
    // Keys are never translucent. The piano "Alpha" slider now DARKENS the keys (0.2 = dark),
    // and a separate "Key light" slider (opts.lightAmt, 0..1) sets how strong the key light is.
    const dimAmt = (typeof opts.pianoAlpha === "number") ? clamp(opts.pianoAlpha, 0, 1) : 1;
    const lightAmt = (typeof opts.lightAmt === "number") ? clamp(opts.lightAmt, 0, 1) : 1;
    const pianoAlpha = 1;
    // light cast by the saber blade onto the keys (opts.saberLight = { r, g, b (0..1), amt, y (canvas px of the blade), reach (px) })
    if (SABER_U) {
      const sl = opts.saberLight;
      if (sl && sl.amt > 0 && isFinite(sl.y) && isFinite(sl.reach)) {
        SABER_U.col.value.set(sl.r, sl.g, sl.b); SABER_U.amt.value = sl.amt; SABER_U.y.value = -sl.y; SABER_U.reach.value = Math.max(1, sl.reach);
      } else SABER_U.amt.value = 0;
    }
    const tiltDeg = clamp(isFinite(opts.tiltDeg) ? opts.tiltDeg : 55, 0.5, 89);   // 0 is allowed (camera level with the keys); 0.5 only avoids a degenerate camera
    const rs = renderScale || 1;
    const D = dims(rs);
    // Proporcje z grand_piano.glb (patrz komentarz przy buildLoftGeometry):
    // biały klawisz gruby ~0.8 szerokości z pionową ścianką z przodu, czarny
    // wystaje ~0.5 szerokości ponad białe, wąska szczelina, węższe czarne.
    const KL = window.KEYLOOK || {};
    const klNum = (k, def, lo, hi) => (typeof KL[k] === "number" && isFinite(KL[k])) ? clamp(KL[k], lo, hi) : def;
    D.whiteDepth = Math.max(12 * rs, whiteW * 0.8) * klNum("keyThickness", 1, 0.4, 2.5);   // Piano panel: Key thickness
    D.blackRise = D.whiteDepth * 0.45 * klNum("blackRaise", 1, 0.3, 2);                    // Piano panel: Black key height above white
    D.blackDepth = D.whiteDepth + whiteW * 0.5 - D.blackRise;
    D.whiteRadius = Math.max(1, whiteW * 0.07);
    D.blackRadius = Math.max(1, whiteW * 0.07);
    D.bevel = Math.max(1.2 * rs, whiteW * 0.055);
    D.keyGap = 0.04;
    D.blackWScale = 0.8;
    D.travelW = whiteW * 0.24 * klNum("keyTravel", 1, 0, 5);                                // Piano panel: Key press depth
    D.travelB = whiteW * 0.2 * klNum("keyTravel", 1, 0, 5);
    // A pressed key drops by 1.5 x travel (tilt + sink, see updateKeys): cap it so the key stays above the keybed slab
    // (otherwise its front lip cuts through the slab and shows a jagged edge).
    D.travelW = Math.min(D.travelW, 0.6 * D.whiteDepth);
    D.travelB = Math.min(D.travelB, 0.66 * D.blackRise);
    ensureCompositeObjects();

    if (width !== curW || height !== curH) {
      curW = width; curH = height;
      renderer.setSize(width, height, false);
    }

    // Perspective strength 0..100 (UI "Parallax"): small = nearly flat/orthographic look,
    // large = strong, wide-angle 3D. 50 = the previous fixed 40 degrees.
    const persp = clamp((typeof opts.perspective === "number") ? opts.perspective : 50, 0, 100);
    const fovDeg = 10 + persp * 0.6;
    camera.fov = fovDeg;
    camera.aspect = width / Math.max(1, height);
    camera.near = 1; camera.far = 600000;
    camera.updateProjectionMatrix();
    // The note plane lies at the height of the white key tops (not at the keybed), so notes
    // land exactly on the keys' back edge instead of short of / behind it.
    const planeZ = D.whiteDepth;
    const sol = solveCompositeCamera(width, height, pianoY, whiteH, tiltDeg, planeZ, fovDeg);
    const e = tiltDeg * Math.PI / 180;
    // ---- POV follow camera (opts.pov = { on, zoom 0..100, x = canvas px to look at, snap }) ----
    // A pianist's-eye view: the camera comes closer, drops lower and glides along the keyboard after the notes that are being
    // played (opts.pov.x). The notes plane, the keys and the hands all use this one camera (viewState), so the falling notes
    // stay exactly on their keys while the view pans. With pov off (k = 0) this is the unchanged centred camera.
    const pv = opts.pov || null, povWant = pv && pv.on ? 1 : 0;
    const povNow = (typeof performance !== "undefined") ? performance.now() : 0;
    const povDt = (typeof opts.dt === "number" && opts.dt > 0) ? Math.min(opts.dt, 0.25) : clamp((povNow - POV.t) / 1000, 0, 0.1);
    POV.t = povNow;
    if (pv && pv.snap) POV.k = povWant; else POV.k += (povWant - POV.k) * (1 - Math.exp(-povDt / 0.35));
    if (Math.abs(povWant - POV.k) < 1e-3) POV.k = povWant;
    let lookX = width / 2, lookY = sol.ty, camX = width / 2, dist = sol.d, el = e;
    if (POV.k > 0) {
      const zoom = 1 - 0.5 * clamp((pv && isFinite(pv.zoom) ? pv.zoom : 55) / 100, 0, 1);   // 1 = whole keyboard .. 0.5 = half of it
      const half = width * 0.5 * zoom;                                                       // never pan past the ends of the keyboard
      const aim = clamp(pv && isFinite(pv.x) ? pv.x : width / 2, half, width - half);
      if (POV.x === null || (pv && pv.snap)) { POV.x = aim; POV.v = 0; }
      else {                                                                                 // critically damped spring (~0.4 s): smooth, no overshoot, no jitter
        const w0 = 5.5, n = Math.max(1, Math.ceil(povDt / 0.02)), h = povDt / n;
        for (let i = 0; i < n; i++) { POV.v += (w0 * w0 * (aim - POV.x) - 2 * w0 * POV.v) * h; POV.x += POV.v * h; }
      }
      const kz = POV.k * POV.k * (3 - 2 * POV.k);
      lookX = width / 2 + (POV.x - width / 2) * kz;
      dist = sol.d * (1 - (1 - zoom) * kz);                                                  // closer
      el = Math.max(Math.min(e, 0.31), e * (1 - 0.3 * kz));                                  // lower, but never flatter than ~18 deg
      lookY = sol.ty + (-(pianoY + whiteH * 0.5) - sol.ty) * 0.2 * kz;                      // look a little more at the keys
      camX = width / 2 + (lookX - width / 2) * 0.8;                                          // the eye follows a bit less than the gaze: slight yaw, like a head
    } else POV.x = null;
    camera.position.set(camX, lookY - dist * Math.cos(el), dist * Math.sin(el));
    // Parallax: the camera drifts sideways / up-down around a fixed target, so
    // the raised keys, the flat note plane and the hands shift by different
    // amounts. x,y in -1..1, amount 0..100.
    camera.lookAt(lookX, lookY, 0);
    camera.updateMatrixWorld();
    updateBackClip(camera, width, pianoY, whiteH, D.whiteDepth);
    // Stan kamery dla innych modułów (ręce pianisty rysują się własnym rendererem
    // dokładnie tą samą kamerą, więc leżą na klawiszach 3D).
    viewState.px = camera.position.x; viewState.py = camera.position.y; viewState.pz = camera.position.z;
    viewState.tx = lookX; viewState.ty = lookY; viewState.tz = 0;
    viewState.fov = camera.fov; viewState.aspect = camera.aspect;
    viewState.keyTop = D.whiteDepth;

    const kbY = -(pianoY + whiteH * 0.5);
    keyLight.position.set(width * 0.5 - width * 0.12, kbY - whiteH * 1.4, whiteH * 4.5);
    keyLight.target.position.set(width * 0.5, kbY, 0);
    keyLight.target.updateMatrixWorld();
    const pad = Math.max(width * 0.55, whiteH * 3);
    keyLight.shadow.camera.left = -pad; keyLight.shadow.camera.right = pad;
    keyLight.shadow.camera.top = whiteH * 2.2; keyLight.shadow.camera.bottom = -whiteH * 2.2;
    keyLight.shadow.camera.near = 1; keyLight.shadow.camera.far = whiteH * 14 + 600;
    keyLight.shadow.camera.updateProjectionMatrix();
    fillLight.position.set(width * 0.5 + width * 0.3, kbY + whiteH * 2, whiteH * 3);
    fillLight.target.position.set(width * 0.5, kbY, 0);
    fillLight.target.updateMatrixWorld();

    const hasBackdrop = !!backdropCanvas;
    if (hasBackdrop) {
      if (bgTex.image !== backdropCanvas) bgTex.image = backdropCanvas;
      // The backdrop canvas is resized in place when a render starts/ends. three.js allocates GPU
      // storage once per texture, so a size change MUST dispose it, otherwise uploads of the new,
      // bigger image fail or get cropped (stale / magnified part of the picture).
      if (bgTex._bw !== backdropCanvas.width || bgTex._bh !== backdropCanvas.height) {
        bgTex.dispose(); bgTex._bw = backdropCanvas.width; bgTex._bh = backdropCanvas.height;
      }
      bgTex.needsUpdate = true;
      renderer.setClearColor(0x000000, 0);
    } else {
      renderer.setClearColor(_clearCol.set(clearColor || "#000000"), 1);
    }

    if (flatTex.image !== layerCanvas) flatTex.image = layerCanvas;
    // Same reason as above: the notes layer is the main <canvas>, whose size changes in place
    // (preview size -> export size and back). Without dispose() the texture keeps its old GPU
    // storage: the notes plane then shows a frozen / cropped / wrongly scaled copy of the layer
    // (notes that don't fall, a saber visible in only one rectangle, notes at the wrong width).
    if (flatTex._lw !== layerCanvas.width || flatTex._lh !== layerCanvas.height) {
      flatTex.dispose(); flatTex._lw = layerCanvas.width; flatTex._lh = layerCanvas.height;
    }
    flatTex.needsUpdate = true;
    const L = pianoY * sol.stretch;
    const nearY = -pianoY;
    flatPlane.scale.set(width, L, 1);
    flatPlane.position.set(width * 0.5, nearY + L * 0.5, planeZ + 0.4 * rs);
    flatPlane.renderOrder = -1; // always behind (translucent) keys
    flatMat.uniforms.vMin.value = 1 - pianoY / Math.max(1, height);
    flatMat.uniforms.vSpan.value = pianoY / Math.max(1, height);

    if (!groundPlane) {
      groundPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.32, transparent: true }));
      groundPlane.receiveShadow = true;
      scene.add(groundPlane);
      groundPlane.visible = false; // no cast shadow behind/above the keyboard
    }
    groundPlane.scale.set(width * 1.4, whiteH * 4, 1);
    groundPlane.position.set(width * 0.5, kbY, -8.4 * rs);
    groundPlane.visible = false;
    // "Łoże klawiszy": ciemna płyta tuż pod klawiszami. Szczeliny między klawiszami pokazują ciemne
    // wnętrze zamiast tła, a wciśnięty klawisz zanurza się w jej przedniej krawędzi (jak pod listwą).
    // Wcześniej płyta była ukryta, bo wystawała ponad klawisze jako "tył pianina" - teraz jest
    // przycięta płaszczyzną horyzontu (patrz slabMat), więc kończy się równo na tylnej krawędzi klawiszy.
    const slabT = Math.max(6 * rs, whiteW * 0.3), slabLip = whiteW * 0.14, slabSide = whiteW * 0.1;
    const slabBackY = -pianoY + 2 * rs, slabFrontY = -(pianoY + whiteH) - slabLip, slabTopZ = -0.4 * rs - 1.5 * D.travelW;
    baseSlab.scale.set(width + 2 * slabSide, slabBackY - slabFrontY, slabT);
    baseSlab.position.set(width * 0.5, (slabBackY + slabFrontY) * 0.5, slabTopZ - slabT * 0.5);
    baseSlab.visible = true;

    const active = (activeMidis instanceof Map) ? activeMidis
      : (activeMidis ? new Map(Array.from(activeMidis, m => [m, { velocity: 1, color: null }])) : null);
    lastWhiteKeys = whiteKeys; lastBlackKeys = blackKeys;
    refractReleaseRate = (typeof opts.refractFadeRate === "number" && opts.refractFadeRate > 0) ? clamp(opts.refractFadeRate, 3, 60) : REFRACT_RELEASE_RATE;
    const smooth = stepPressAnimation(active, opts.dt);
    const isVfx = keyTextureStyle === "vfx";
    const patTag = keyTexPattern ? String(keyTextureStyle) : "none";
    const tex = keyTexPattern ? {
      white: getPatternTexture(keyTexPattern, whiteW * (1 - D.keyGap), whiteH, patTag, false, isVfx),
      black: getPatternTexture(keyTexPattern, blackW * D.blackWScale, blackH, patTag, true, isVfx),
      vfx: isVfx,
    } : null;
    const overlay = (keyTextureStyle === "refract" && refractKey)
      ? buildRefractOverlays(smooth, { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, P, D, refractKey, alpha: pianoAlpha, dim: dimAmt, live: !(opts.dt > 0) })
      : buildRefractOverlays(new Map(), { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, P, D, refractKey: () => false });
    updateKeys({ whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, blackKeyShift, P, pianoY, D, active: smooth, tex, overlay, alpha: pianoAlpha, light: lightAmt, dim: dimAmt });
    if (noteInst) noteInst.count = 0;

    renderer.autoClear = false;
    renderer.clear();
    if (hasBackdrop) renderer.render(bgScene, bgCam);
    renderer.render(scene, camera);
    renderer.autoClear = true;
    return true;
  }

  // =====================================================================
  // VIDEO OVERLAY (AR): the notes layer is projected onto the keyboard of the person's OWN video.
  // opts: width, height, layerCanvas, backdropCanvas (the video), clearColor,
  //       H  = 9 numbers (row-major 3x3): world (X, Y) of the layer -> canvas pixels. World X = layer x, world Y = height - layer y
  //            (y up, so the plane's uv are not flipped);
  //       y0, y1 = which rows of the layer are shown (layer px, y0 < y1): from where the perspective runs out down to the front of the keys,
  //       keyRects = [{ x, y, w, h, c }] (layer px, c = "#rrggbb"): pressed keys, tinted on the real keys.
  // The camera is NOT a normal perspective camera: its projection matrix is the homography itself, so anything on the layer lands
  // exactly where the four corners the person marked say it should. No 3D keys, no hands: the video already has them.
  // =====================================================================
  let ovScene = null, ovCam = null, ovMat = null, ovPlane = null, ovKeyGeo = null;
  const ovKeyPool = [];
  function renderOverlay(opts) {
    if (!renderer || !scene || !camera) return false;
    ensureCompositeObjects();
    const { width, height, layerCanvas, backdropCanvas, clearColor, H, keyRects } = opts;
    if (!H || H.length < 9 || !H.every(isFinite)) return false;
    if (width !== curW || height !== curH) { curW = width; curH = height; renderer.setSize(width, height, false); }
    if (!ovScene) {
      ovScene = new THREE.Scene();
      ovCam = new THREE.Camera();
      ovMat = new THREE.ShaderMaterial({
        uniforms: { map: { value: flatTex }, vMin: { value: 0 }, vSpan: { value: 1 }, fadeStart: { value: 0.7 } },
        vertexShader: FLAT_VERT, fragmentShader: FLAT_FRAG, transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
        blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
        blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      });
      ovPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), ovMat);
      ovPlane.frustumCulled = false; ovPlane.renderOrder = 1;
      ovScene.add(ovPlane);
      ovKeyGeo = new THREE.PlaneGeometry(1, 1);
    }
    // projection = homography: clip.xyw from the 3x3 H (canvas px -> NDC), z = 0
    const cw = width, ch = height;
    const a0 = (2 / cw) * H[0] - H[6], a1 = (2 / cw) * H[1] - H[7], a2 = (2 / cw) * H[2] - H[8];
    const b0 = H[6] - (2 / ch) * H[3], b1 = H[7] - (2 / ch) * H[4], b2 = H[8] - (2 / ch) * H[5];
    ovCam.projectionMatrix.set(a0, a1, 0, a2,  b0, b1, 0, b2,  0, 0, 0, 0,  H[6], H[7], 0, H[8]);
    ovCam.projectionMatrixInverse.copy(ovCam.projectionMatrix).invert();

    if (flatTex.image !== layerCanvas) flatTex.image = layerCanvas;
    if (flatTex._lw !== layerCanvas.width || flatTex._lh !== layerCanvas.height) { flatTex.dispose(); flatTex._lw = layerCanvas.width; flatTex._lh = layerCanvas.height; }
    const keep = !!opts.keepFrame;                           // 2nd pass of the same frame (upright notes + flat keys): draw on top, do not clear
    if (!keep) flatTex.needsUpdate = true;
    const Hc = layerCanvas.height, Wc = layerCanvas.width;
    const y0 = clamp(opts.y0, 0, Hc - 1), y1 = clamp(opts.y1, y0 + 1, Hc);
    ovMat.uniforms.vMin.value = 1 - y1 / Hc;                 // texture v = 0 is the bottom row of the image
    ovMat.uniforms.vSpan.value = (y1 - y0) / Hc;
    ovPlane.scale.set(Wc, y1 - y0, 1);
    ovPlane.position.set(Wc / 2, Hc - (y0 + y1) / 2, 0);

    // pressed keys: translucent colour on the real keys (whites first, blacks on top)
    let n = 0;
    const rects = keyRects || [];
    for (let pass = 0; pass < 2; pass++) for (const r of rects) {
      if ((r.b ? 1 : 0) !== pass) continue;
      let it = ovKeyPool[n];
      if (!it) {
        const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
        const mesh = new THREE.Mesh(ovKeyGeo, mat);
        mesh.frustumCulled = false; ovScene.add(mesh);
        it = ovKeyPool[n] = { mesh, mat };
      }
      it.mat.color.set(r.c || "#ffffff");
      it.mat.opacity = (typeof opts.keyAlpha === "number") ? clamp(opts.keyAlpha, 0, 1) : 0.5;
      it.mesh.renderOrder = 2 + n;
      it.mesh.scale.set(r.w, r.h, 1);
      it.mesh.position.set(r.x + r.w / 2, Hc - (r.y + r.h / 2), 0);
      it.mesh.visible = true;
      n++;
    }
    for (let i = n; i < ovKeyPool.length; i++) ovKeyPool[i].mesh.visible = false;

    if (keep) { renderer.autoClear = false; renderer.render(ovScene, ovCam); renderer.autoClear = true; return true; }
    const hasBackdrop = !!backdropCanvas;
    if (hasBackdrop) {
      if (bgTex.image !== backdropCanvas) bgTex.image = backdropCanvas;
      if (bgTex._bw !== backdropCanvas.width || bgTex._bh !== backdropCanvas.height) { bgTex.dispose(); bgTex._bw = backdropCanvas.width; bgTex._bh = backdropCanvas.height; }
      bgTex.needsUpdate = true;
      renderer.setClearColor(0x000000, 0);
    } else renderer.setClearColor(_clearCol.set(clearColor || "#000000"), 1);
    renderer.autoClear = false;
    renderer.clear();
    if (hasBackdrop) renderer.render(bgScene, bgCam);
    renderer.render(ovScene, ovCam);
    renderer.autoClear = true;
    return true;
  }

  // Buduje/aktualizuje nakładki "refract" dla wciśniętych klawiszy.
  // refractKey(g, w, h, r, color, alpha, seed) rysuje klatkę efektu na
  // kontekście 2D (callback ze script.js) i zwraca true, gdy się udało.
  let overlayFrame = 0;
  function buildRefractOverlays(smooth, o) {
    const { whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH, P, D, refractKey } = o;
    if (!refractKey) return null;
    if (smooth.size === 0 && refractPool.size === 0) return null;
    const ovAlpha = (typeof o.alpha === "number") ? clamp(o.alpha, 0.05, 1) : 1;
    const out = new Map();
    overlayFrame++;
    // Resting colour of the key as set by the Alpha slider (same as the non-overlay keys use), so the
    // refract fades into exactly that colour instead of the undimmed white/black.
    const dimF = (typeof o.dim === "number") ? clamp(o.dim, 0, 1) : 1;
    const restWhite = "#" + _restCol.set(P.whiteTop || "#f6f6f6").multiplyScalar(dimF).getHexString();
    const restBlack = "#" + _restCol.set(P.blackMid || "#16171f").multiplyScalar(dimF).getHexString();
    const isBlackMidi = new Set(blackKeys.map((k) => k.midi));
    for (const [midi, info0] of smooth) {
      // Colour amount comes from "c" (100% the moment the key is pressed, fast fade on release), NOT
      // from the tilt animation "velocity" (starts at 0) - that left the key white for the first
      // frames and skipped very short notes entirely.
      const rRaw = Math.min(1, (info0.r !== undefined) ? info0.r : ((info0.c !== undefined) ? info0.c : info0.velocity));
      if (rRaw < 0.06 || !info0.color) continue;
      // smoothstep: łagodne wejście i wyjście zamiast liniowego, twardego "ucięcia"
      const amt = rRaw * rRaw * (3 - 2 * rRaw);
      const info = info0;
      const black = isBlackMidi.has(midi);
      const w = Math.max(4, Math.ceil(black ? blackW * D.blackWScale : whiteW * (1 - D.keyGap)));
      const h = Math.max(4, Math.ceil(black ? blackH : whiteH));
      let it = refractPool.get(midi);
      if (!it) {
        const canvas = document.createElement("canvas");
        const tex = new THREE.CanvasTexture(canvas);
        if ("SRGBColorSpace" in THREE) tex.colorSpace = THREE.SRGBColorSpace;
        const mat = new THREE.MeshPhysicalMaterial(black
          ? { color: 0xffffff, map: tex, roughness: 0.14, metalness: 0.05, clearcoat: 1, clearcoatRoughness: 0.035, envMapIntensity: BLACK_ENV }
          : { color: 0xffffff, map: tex, roughness: 0.44, metalness: 0, clearcoat: 0.28, clearcoatRoughness: 0.32, envMapIntensity: WHITE_ENV });
        patchOverlayMaterial(mat);
        const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
        mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
        scene.add(mesh);
        it = { mesh, mat, tex, canvas, g: canvas.getContext("2d"), black };
        refractPool.set(midi, it);
      }
      let resized = false;
      if (it.canvas.width !== w || it.canvas.height !== h) { it.canvas.width = w; it.canvas.height = h; resized = true; it.tex.dispose(); /* new size needs new GPU storage, otherwise cropped / stale part of the key. ALWAYS dispose: a hidden pooled key (ready = false) still owns GPU storage of the OLD size, and uploading the bigger canvas into it fails with GL_INVALID_VALUE ("Offset overflows texture dimensions") and leaves the key with the colours of an earlier press */ }
      it.mat.envMapIntensity = (black ? BLACK_ENV : WHITE_ENV) * (0.1 + 0.9 * dimF); // reflections dim with the colour, like the other keys
      const ov = it.mat.userData.ov;
      ov.rest.value.set(black ? (P.blackMid || "#16171f") : (P.whiteTop || "#f6f6f6")).multiplyScalar(dimF * (black ? 1 : keyJit(midi)));
      ov.amt.value = amt; ov.mix.value = 0.9 * amt;
      applyAlpha(it.mat, ovAlpha); // overlay is a separate mesh: it must follow the Alpha slider too
      // Each refract key costs a WebGL render + a GPU->2D readback + a texture upload. In live
      // preview refresh every other frame (staggered per key); video export stays frame-exact.
      // Only a steady, fully pressed key of unchanged colour may skip a refresh. A pooled texture still
      // holds the last (faded, pastel) frame of the previous press, so a fresh press must always redraw.
      const steady = it.ready && it.lastDim === dimF && it.lastColor === info.color;
      if (o.live && steady && !resized && ((overlayFrame + midi) & 1)) { animating = true; out.set(midi, it); continue; }
      const g = it.g;
      g.globalAlpha = 1;
      g.globalCompositeOperation = "source-over";
      g.fillStyle = black ? restBlack : restWhite;
      g.fillRect(0, 0, w, h);
      // solid note-colour underlay: the key always changes colour, even if the video is not ready
      // or the refract layer is semi-transparent
      const vivid = vividColor(info.color).style;
      g.globalAlpha = 1;
      g.fillStyle = vivid;
      g.fillRect(0, 0, w, h);
      const ok = refractKey(g, w, h, Math.max(1, whiteW * 0.06), info.color, 0.6, midi);
      if (ok) {
        // The refract shader takes its lightness from the video (up to ~94%), and every key samples a
        // different spot of it (seed = midi), so one key came out vivid and its neighbour almost white.
        // Multiply the note colour back over it: highlights stay visible but the key never looks white.
        g.save();
        g.globalCompositeOperation = "multiply";
        g.globalAlpha = 1; // full multiply from the very first frame: key shows the note colour at once, never a pale/white flash
        g.fillStyle = vivid;
        g.fillRect(0, 0, w, h);
        g.restore();
      }
      it.tex.needsUpdate = true; it.ready = true; it.lastColor = info.color; it.lastAmt = amt; it.lastDim = dimF;
      if (ok) animating = true;
      out.set(midi, it);
    }
    for (const [midi, it] of refractPool) {
      // Keep the mesh/material/texture pooled and just hide it. Disposing and rebuilding a
      // MeshPhysicalMaterial + CanvasTexture on every key press forced a shader recompile and a
      // texture re-upload each time (the main cause of the lag).
      if (!out.has(midi)) { it.mesh.visible = false;  if (it.pre) it.pre.visible = false; it.ready = false; it.lastColor = null; }
    }
    return out.size ? out : null;
  }

  function getViewState() { return viewState; }
  function isAnimating() { return animating; }
  function getCanvas() { return renderer ? renderer.domElement : null; }


  // ---- Raycasting: zamienia pozycję kursora/dotyku na numer MIDI pod
  // spodem, niezależnie od kąta kamery — dzięki temu klikanie w klawisze
  // działa poprawnie także po obróceniu widoku.
  function pickMidi(clientX, clientY, canvasEl) {
    if (!renderer || !camera || !scene) return null;
    const rect = canvasEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -(((clientY - rect.top) / rect.height) * 2 - 1);
    _raycaster.setFromCamera(_ndc, camera);

    const targets = [];
    if (blackInst && blackInst.count > 0) targets.push(blackInst);
    if (whiteInst && whiteInst.count > 0) targets.push(whiteInst);
    if (!targets.length) return null;

    // Czarne klawisze sprawdzane pierwsze (są "na wierzchu"), tak jak w
    // płaskim trybie 2D.
    for (const mesh of targets) {
      const hits = _raycaster.intersectObject(mesh, false);
      if (hits.length > 0) {
        const id = hits[0].instanceId;
        if (mesh === blackInst && lastBlackKeys[id]) return lastBlackKeys[id].midi;
        if (mesh === whiteInst && lastWhiteKeys[id]) return lastWhiteKeys[id].midi;
      }
    }
    return null;
  }

  return {
    available, init, disposeAll, render, renderComposite, renderOverlay, getCanvas, getViewState, pickMidi, isAnimating,
    orbitDrag, orbitZoom, orbitReset, getOrbitState,
  };
})();