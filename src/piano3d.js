// Better Piano — WebGL/Three.js keybed renderer ("Renderer: WebGL (beta)")
//
// STAGE 3 of the Canvas2D -> Three.js/WebGL migration: a much more
// elaborate real-time 3D keybed on top of the STAGE 2 foundation.
//
// STAGE 2 replaced hand-painted Canvas2D gradients/gloss/AO with an
// actual extruded 3D solid per key (ExtrudeGeometry + MeshPhysicalMaterial
// + real THREE.Light shadow-mapped lighting). Everything below builds on
// that and adds the things a real photographed keybed would also show:
//
//   - A procedurally generated environment map (via THREE.PMREMGenerator,
//     no HDR file needed) so glassy/glossy/clearcoat keys pick up real
//     soft reflections instead of just direct-light specular highlights.
//   - Filmic tone mapping so highlights roll off naturally instead of
//     clipping to flat white.
//   - A HemisphereLight (sky/ground) layered under the existing key +
//     fill + rim directional lights, for a softer, less single-source
//     ambient term.
//   - A subtle procedural "grain" bump map per key (streaky ivory/ebony
//     micro-texture) so the surface isn't perfectly mathematically flat,
//     the way a real lacquered/ivory key never quite is.
//   - A ground-catcher plane (ShadowMaterial) behind the keybed so the
//     keys visually "sit" on something and cast a soft contact shadow
//     even against the transparent background.
//   - Velocity-aware key presses: opts.activeMidis can now be a
//     Map<midiNumber, velocity 0..1> (Set/array of note numbers still
//     works exactly as before and is treated as full velocity). A
//     pressed key doesn't just translate down/back anymore — it hinges
//     slightly around its back edge (a real THREE.Matrix4 rotation, not
//     a fake skew), so soft presses barely tilt and hard presses dip
//     further, like an actual weighted key.
//   - A soft additive "light pool" halo that blooms out from underneath
//     any currently-pressed key, colored from the palette's glow colors
//     (or a warm default), so playback is easy to read at a glance even
//     without the "glowEdges" style enabled.
//
// The camera is still the exact same orthographic top-down camera with
// the exact same bounds/handedness as before (0..width, 0..height, y
// flipped) — nothing about the pixel-space contract with the rest of the
// pipeline (active-note glow, saber, particles, waterfall, drawImage
// blit) changes. Every addition here is either a new light/material/
// environment term (shading only) or an additional, purely additive
// mesh (halo, ground catcher) — nothing moves or resizes any existing
// key's footprint in x/y pixel space.
//
// Requires the Three.js UMD build (global `THREE`) loaded before this
// file. Everything here degrades to a no-op (returns false) if THREE
// isn't present. Features that depend on a THREE API that might not
// exist in an older UMD build (PMREMGenerator, ACESFilmicToneMapping,
// instance colors) are individually try/catched or feature-detected so
// a slightly older Three.js still renders the STAGE 2 look correctly
// instead of throwing.

window.Piano3D = (function () {
  let renderer = null;
  let scene = null;
  let camera = null;
  let keyLight = null, fillLight = null, rimLight = null, ambientLight = null, hemiLight = null;
  let envMap = null;

  let whiteInst = null;
  const whiteInsts = new Map();   // kształt białego klawisza -> InstancedMesh
  let baseMesh = null;            // ciemne "łoże" pod klawiszami (widoczne w wycięciach i szczelinach)
  let blackInst = null;
  let trimMesh = null;
  let groundPlane = null;
  let haloInst = null;
  let haloGeo = null;
  let haloMat = null;
  let letterInsts = new Map(); // note letter ("A".."G") -> InstancedMesh, for markKeysNotes overlay

  let curWidth = 0, curHeight = 0;

  // Geometry is real 3D now (an extruded solid, not a unit plane), so it
  // has to be rebuilt whenever the key's actual pixel size changes (window
  // resize, width slider, zoom). Cached by size so dragging a slider back
  // and forth doesn't thrash the GPU.
  const geoCache = new Map();  // sizeKey -> THREE.ExtrudeGeometry
  const matCache = new Map();  // styleKey -> THREE.MeshPhysicalMaterial
  const texCache = new Map();  // textureKey -> THREE.CanvasTexture (patterns + letters + grain + halo)

  const _mat4 = (typeof THREE !== "undefined") ? new THREE.Matrix4() : null;
  const _haloPos = (typeof THREE !== "undefined") ? new THREE.Vector3() : null;
  const _haloQuat = (typeof THREE !== "undefined") ? new THREE.Quaternion() : null;
  const _haloScale = (typeof THREE !== "undefined") ? new THREE.Vector3() : null;
  const _haloColor = (typeof THREE !== "undefined") ? new THREE.Color() : null;
  const NATURAL_LETTERS = ["A", "B", "C", "D", "E", "F", "G"];

  // Real dimensional constants, in the same pixel units as the rest of the
  // canvas (scaled by renderScale by the caller already reflected in
  // whiteW/whiteH etc; we scale extrusion/bevel by renderScale ourselves
  // since those aren't derivable from key width/height alone).
  function dims(renderScale) {
    const rs = renderScale || 1;
    // Piano panel "Key shape" options (window.KEYLOOK)
    const KL = window.KEYLOOK || {};
    const kn = (k, def, lo, hi) => (typeof KL[k] === "number" && isFinite(KL[k])) ? Math.max(lo, Math.min(hi, KL[k])) : def;
    const flat = kn("flatTop", 1, 0, 1);
    const thick = kn("keyThickness", 1, 0.4, 2.5), raise = kn("blackRaise", 1, 0.3, 2), travel = kn("keyTravel", 1, 0, 3);
    return {
      whiteDepth: 9 * rs * thick,      // how "thick" a white key reads front-to-back
      blackDepth: 11 * rs * thick,     // black keys are chunkier
      blackRise: 4 * rs * raise,       // how far a black key's base sits above the white keybed
      bevel: 1.1 * rs * (1 - 0.8 * flat),   // Piano panel: Flat key tops
      whiteRadius: 4 * rs,
      blackRadius: 3 * rs,
      pressDrop: 3.2 * rs * travel,    // how far a fully (velocity=1) pressed key sinks (canvas y)
      pressRecede: Math.min(0.95, 0.55 * travel),   // fraction of depth a fully pressed key recedes
      hingeMaxAngle: 0.085 * travel,   // radians a fully pressed key tips around its back edge
      haloPadX: 0.32,          // halo overhang past key width, as a fraction of key width
      haloPadY: 0.22,          // halo overhang past key height, as a fraction of key height
    };
  }

  function available() {
    return typeof THREE !== "undefined";
  }

  function disposeCache(map) {
    for (const v of map.values()) {
      if (v.dispose) v.dispose();
    }
    map.clear();
  }

  function guardCache(map, limit) {
    if (map.size > limit) disposeCache(map);
  }

  // ---- Procedural environment map --------------------------------------
  // Real reflections (glass, clearcoat, metal trim) need *something* to
  // reflect. Rather than shipping/loading an HDR file, we build a tiny
  // gradient "sky over floor" scene once and bake it into a PMREM
  // environment map — a few KB of GPU work at init time, no network
  // fetch, no extra asset. This is what makes the "glass" style show a
  // soft bright streak that actually moves correctly with orientation,
  // and what gives metal trim / clearcoat a believable sheen instead of
  // a single hard specular dot.
  function buildEnvironment(r) {
    const pmrem = new THREE.PMREMGenerator(r);
    pmrem.compileEquirectangularShader();

    const envScene = new THREE.Scene();
    const sky = new THREE.Color(0xdfe8f7);
    const horizon = new THREE.Color(0xfff3da);
    const ground = new THREE.Color(0x23262c);

    const geo = new THREE.SphereGeometry(40, 24, 16);
    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const ny = pos.getY(i) / 40; // -1..1
      if (ny > 0.04) c.copy(horizon).lerp(sky, Math.min(1, ny / 0.55));
      else if (ny < -0.04) c.copy(horizon).lerp(ground, Math.min(1, -ny / 0.55));
      else c.copy(horizon);
      colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, toneMapped: false });
    envScene.add(new THREE.Mesh(geo, mat));

    // A soft bright "window" so glassy/metal keys get one legible highlight
    // streak, not just flat gradient light.
    const bulbGeo = new THREE.SphereGeometry(3, 8, 8);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xfff6e6, toneMapped: false });
    const bulb = new THREE.Mesh(bulbGeo, bulbMat);
    bulb.position.set(-14, 22, 10);
    envScene.add(bulb);

    const stripGeo = new THREE.BoxGeometry(34, 1.6, 2.2);
    const stripMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    const strip = new THREE.Mesh(stripGeo, stripMat);
    strip.position.set(4, 26, 14);
    envScene.add(strip);
    stripMat.userData = { stripGeo };

    const texture = pmrem.fromScene(envScene, 0.035).texture;
    pmrem.dispose();
    geo.dispose(); mat.dispose(); bulbGeo.dispose(); bulbMat.dispose(); stripGeo.dispose(); stripMat.dispose();
    return texture;
  }

  function init(canvas) {
    if (!available()) return false;
    if (renderer && renderer.domElement === canvas) return true;
    if (renderer) renderer.dispose();

    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true, // so drawImage(pianoBaseCanvasGL, ...) reads a valid buffer
    });
    renderer.setPixelRatio(1); // caller already sizes the canvas in real device pixels
    renderer.setClearColor(0x000000, 0);
    if (renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }
    if ("outputColorSpace" in renderer) renderer.outputColorSpace = THREE.SRGBColorSpace;
    else if ("outputEncoding" in renderer) renderer.outputEncoding = THREE.sRGBEncoding;
    // Filmic response: real highlights (the glassy streak, the metal trim
    // sheen) roll off softly instead of clipping to flat white pixels.
    if ("ACESFilmicToneMapping" in THREE) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.12;
    }

    scene = new THREE.Scene();
    camera = new THREE.OrthographicCamera(0, 1, 0, 1, -50, 200);
    camera.position.set(0, 0, 60);
    camera.lookAt(0, 0, 0);

    // Real lights, not painted gradients. Intensities are tuned so the
    // *shape* of the geometry (bevels, the black-key overhang) is what
    // produces the shading, the way it would on a real lit object.
    ambientLight = new THREE.AmbientLight(0xffffff, 0.28);
    scene.add(ambientLight);

    // Sky/ground split ambient: a cooler tint bouncing "up" from the case
    // below the keys, a warmer tint from "above" — makes flat, unlit
    // stretches of a key read as slightly directional instead of flatly
    // grey, even before the key light hits them.
    hemiLight = new THREE.HemisphereLight(0xeaf1ff, 0x1c1712, 0.45);
    scene.add(hemiLight);

    keyLight = new THREE.DirectionalLight(0xfff3e0, 1.2);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.width = 1024;
    keyLight.shadow.mapSize.height = 1024;
    keyLight.shadow.bias = -0.0015;
    keyLight.shadow.normalBias = 0.5;
    scene.add(keyLight);
    scene.add(keyLight.target);

    fillLight = new THREE.DirectionalLight(0x9fc0ff, 0.3);
    fillLight.castShadow = false;
    scene.add(fillLight);
    scene.add(fillLight.target);

    rimLight = new THREE.DirectionalLight(0xffffff, 0.28);
    rimLight.castShadow = false;
    scene.add(rimLight);
    scene.add(rimLight.target);

    // Procedural environment reflections. Guarded: PMREMGenerator exists
    // in modern Three.js core but we don't want an older UMD build (or a
    // headless/test WebGL context that rejects float render targets) to
    // hard-crash init() — worst case we just render without env
    // reflections, same as STAGE 2 did.
    try {
      envMap = buildEnvironment(renderer);
      scene.environment = envMap;
    } catch (e) {
      envMap = null;
      scene.environment = null;
    }

    whiteInst = null;
    whiteInsts.clear(); baseMesh = null;
    blackInst = null;
    trimMesh = null;
    groundPlane = null;
    haloInst = null;
    haloGeo = null;
    haloMat = null;
    letterInsts.clear();
    return true;
  }

  function disposeAll() {
    disposeCache(geoCache);
    disposeCache(matCache);
    disposeCache(texCache);
    if (envMap && envMap.dispose) envMap.dispose();
    if (haloGeo && haloGeo.dispose) haloGeo.dispose();
    if (haloMat && haloMat.dispose) haloMat.dispose();
    if (renderer) { renderer.dispose(); renderer = null; }
    scene = null; camera = null;
    keyLight = fillLight = rimLight = ambientLight = hemiLight = null;
    envMap = null;
    whiteInst = null; whiteInsts.clear(); baseMesh = null; blackInst = null; trimMesh = null; groundPlane = null;
    haloInst = null; haloGeo = null; haloMat = null;
    letterInsts.clear();
    curWidth = 0; curHeight = 0;
  }

  // ---- Real 3D key geometry ------------------------------------------
  // A rounded-rect Shape, extruded into a genuine solid with bevelled
  // edges. Built with the same top-left-origin convention the old plane
  // geometry used (geo.translate(0.5,-0.5,0) on a unit plane), so
  // positioning code elsewhere in this file didn't have to change: the
  // shape spans local x:[0,w], y:[-h,0], and the front face (the one that
  // actually catches the key light) sits at local z = depth, the back at
  // z = 0. That back-top edge (y=0, z=0) is also, conveniently, the exact
  // local origin — which is why the hinge-tilt press below (a plain
  // rotation around the local X axis) tips the key around its own back
  // edge for free, with no extra pivot bookkeeping.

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

  function buildKeyGeometry(w, h, depth, radius, bevel) {
    const shape = roundedRectShape(w, h, radius);
    const geo = new THREE.ExtrudeGeometry(shape, {
      steps: 1,
      depth: Math.max(0.5, depth),
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 3,
      curveSegments: 8,
    });
    geo.computeVertexNormals();
    // UV 0..1 wzdłuż klawisza (ExtrudeGeometry daje UV w jednostkach kształtu, więc tekstury/ziarno były rozciągnięte).
    // u: lewo->prawo, v: 0 = przód, 1 = tył (tak jak w piano3d-scene.js).
    const pp = geo.attributes.position, uv = new Float32Array(pp.count * 2);
    for (let i = 0; i < pp.count; i++) {
      uv[i * 2] = Math.min(1, Math.max(0, pp.getX(i) / Math.max(1e-6, w)));
      uv[i * 2 + 1] = Math.min(1, Math.max(0, (pp.getY(i) + h) / Math.max(1e-6, h)));
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    return geo;
  }

  // ---- Realistyczne kształty klawiszy -------------------------------------
  // Biały klawisz: widok z góry ma "szyjkę" - z tyłu (pod czarnymi klawiszami) jest węższy, bo wycięcia po bokach
  // sięgają do przodu czarnych klawiszy; z przodu ("głowa") ma pełną szerokość. Wycięcia liczone są dla każdego
  // klawisza z rzeczywistego położenia sąsiednich czarnych klawiszy, więc zawsze przylegają do ich krawędzi.
  function notchedShape(w, h, r, cutL, cutR, nl) {
    r = Math.max(0, Math.min(r, w / 4, h / 4));
    nl = Math.min(nl, h - r * 2);
    const s = new THREE.Shape();
    s.moveTo(0, -h + r);
    s.lineTo(0, -nl);
    if (cutL > 0) { s.lineTo(cutL, -nl); s.lineTo(cutL, 0); } else s.lineTo(0, 0);
    if (cutR > 0) { s.lineTo(w - cutR, 0); s.lineTo(w - cutR, -nl); s.lineTo(w, -nl); } else s.lineTo(w, 0);
    s.lineTo(w, -h + r);
    s.quadraticCurveTo(w, -h, w - r, -h);
    s.lineTo(r, -h);
    s.quadraticCurveTo(0, -h, 0, -h + r);
    return s;
  }
  function getWhiteGeometry(w, h, depth, radius, bevel, cutL, cutR, nl) {
    const key = `wn:${Math.round(w)}x${Math.round(h)}x${Math.round(depth)}:${cutL.toFixed(1)}:${cutR.toFixed(1)}:${Math.round(nl)}:${bevel.toFixed(2)}`;
    let geo = geoCache.get(key);
    if (geo) return geo;
    guardCache(geoCache, 40);
    geo = new THREE.ExtrudeGeometry(notchedShape(w, h, radius, cutL, cutR, nl), {
      steps: 1, depth: Math.max(0.5, depth), bevelEnabled: true,
      bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 8,
    });
    geo.computeVertexNormals();
    const pp = geo.attributes.position, uv = new Float32Array(pp.count * 2);
    for (let i = 0; i < pp.count; i++) {
      uv[i * 2] = Math.min(1, Math.max(0, pp.getX(i) / Math.max(1e-6, w)));
      uv[i * 2 + 1] = Math.min(1, Math.max(0, (pp.getY(i) + h) / Math.max(1e-6, h)));
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geoCache.set(key, geo);
    return geo;
  }

  // Czarny klawisz: "loft" przekrojów - podstawa pełnej szerokości, boki zwężają się ku górze, a przód jest ścięty
  // pod kątem (jak w prawdziwym klawiszu). Z góry widać więc jasne skosy po bokach i z przodu.
  function ringPts(x0, x1, yFront, yBack, r, seg) {
    r = Math.max(0.01, Math.min(r, (x1 - x0) / 2 - 0.001, (yBack - yFront) / 2 - 0.001));
    const pts = [];
    const corner = (cx, cy, a0) => {
      for (let k = 0; k <= seg; k++) { const a = a0 + (k / seg) * Math.PI / 2; pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
    };
    corner(x1 - r, yFront + r, -Math.PI / 2);
    corner(x1 - r, yBack - r, 0);
    corner(x0 + r, yBack - r, Math.PI / 2);
    corner(x0 + r, yFront + r, Math.PI);
    return pts;
  }
  function getBlackGeometry(w, h, depth, radius, bevel) {
    const key = `bl:${Math.round(w)}x${Math.round(h)}x${Math.round(depth)}:${bevel.toFixed(2)}`;
    let geo = geoCache.get(key);
    if (geo) return geo;
    guardCache(geoCache, 40);
    const seg = 3, N = (seg + 1) * 4, top = depth + bevel, bot = -bevel;
    const rings = [
      { z: bot, ix: 0, iy: 0 },
      { z: depth * 0.55, ix: 0.012 * w, iy: 0.01 * h },
      { z: depth * 0.82, ix: 0.06 * w, iy: 0.05 * h },
      { z: depth * 0.95, ix: 0.12 * w, iy: 0.13 * h },
      { z: top, ix: 0.17 * w, iy: 0.19 * h },
    ];
    const pts = rings.map((rg) => ringPts(rg.ix, w - rg.ix, -(h - rg.iy), 0, radius * (1 + rg.ix / Math.max(1, w) * 3), seg));
    const pos = [], idx = [];
    pts.forEach((p, i) => { for (let j = 0; j < N; j++) pos.push(p[j * 2], p[j * 2 + 1], rings[i].z); });
    for (let i = 0; i < rings.length - 1; i++) for (let j = 0; j < N; j++) {
      const j1 = (j + 1) % N, a = i * N + j, b = i * N + j1, c = (i + 1) * N + j1, d = (i + 1) * N + j;
      idx.push(a, b, c, a, c, d);
    }
    const cap = (ri, up) => {                     // pokrywa z własnymi wierzchołkami => płaska normalna
      const p = pts[ri], z = rings[ri].z, base = pos.length / 3;
      let cx = 0, cy = 0;
      for (let j = 0; j < N; j++) { pos.push(p[j * 2], p[j * 2 + 1], z); cx += p[j * 2]; cy += p[j * 2 + 1]; }
      pos.push(cx / N, cy / N, z);
      const c = base + N;
      for (let j = 0; j < N; j++) { const j1 = (j + 1) % N; if (up) idx.push(c, base + j, base + j1); else idx.push(c, base + j1, base + j); }
    };
    cap(rings.length - 1, true); cap(0, false);
    geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    const uv = new Float32Array((pos.length / 3) * 2);
    for (let i = 0; i < pos.length / 3; i++) {
      uv[i * 2] = Math.min(1, Math.max(0, pos[i * 3] / Math.max(1e-6, w)));
      uv[i * 2 + 1] = Math.min(1, Math.max(0, (pos[i * 3 + 1] + h) / Math.max(1e-6, h)));
    }
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.computeVertexNormals();
    geoCache.set(key, geo);
    return geo;
  }

  function getKeyGeometry(kind, w, h, depth, radius, bevel) {
    const key = `${kind}:${Math.round(w)}x${Math.round(h)}x${Math.round(depth)}`;
    let geo = geoCache.get(key);
    if (geo) return geo;
    guardCache(geoCache, 40);
    geo = buildKeyGeometry(w, h, depth, radius, bevel);
    geoCache.set(key, geo);
    return geo;
  }

  // ---- Real PBR materials, one per (style, isBlack, size) combination --
  // No gradients are painted here — roughness/metalness/clearcoat/
  // transmission/envMapIntensity describe how the surface *responds* to
  // the real lights and the procedural environment above, and the GPU
  // computes the shading every frame. The only "painted" input left is a
  // very subtle bump-mapped grain (see getGrainTexture) standing in for
  // the microscopic imperfections a real lacquered/ivory surface has —
  // it perturbs normals for shading purposes only, it never draws a
  // highlight or shadow directly.

  function buildMaterial(P, isBlack, patternTex, isVfxTexture, w, h, rs) {
    const baseColor = isBlack ? P.blackMid : P.whiteMid;
    const opts = {
      color: new THREE.Color(baseColor),
      roughness: 0.5,
      metalness: 0.04,
      clearcoat: 0,
      clearcoatRoughness: 0.3,
      reflectivity: 0.3,
      envMapIntensity: 0.85,
    };

    if (P.glassy) {
      opts.roughness = 0.06;
      opts.metalness = 0.0;
      opts.transmission = 0.82;
      opts.thickness = isBlack ? 5 : 8;
      opts.ior = 1.45;
      opts.clearcoat = 0.4;
      opts.clearcoatRoughness = 0.1;
      opts.transparent = true;
      opts.envMapIntensity = 1.5;
    } else if (P.flat) {
      opts.roughness = P.glowEdges ? 0.3 : 0.72;
      opts.metalness = P.glowEdges ? 0.15 : 0.03;
      opts.clearcoat = P.glowEdges ? 0.7 : 0.08;
      opts.clearcoatRoughness = 0.2;
      opts.envMapIntensity = P.glowEdges ? 0.7 : 0.5;
    } else if (P.sheen) {
      if (isBlack) {                       // czarny lakier fortepianowy: ostre, wyraźne refleksy
        opts.roughness = 0.1;
        opts.metalness = 0.06;
        opts.clearcoat = 1.0;
        opts.clearcoatRoughness = 0.03;
        opts.envMapIntensity = 1.5;
      } else {                             // kość słoniowa: półmat z lekkim lakierem
        opts.roughness = 0.34;
        opts.metalness = 0.0;
        opts.clearcoat = 0.45;
        opts.clearcoatRoughness = 0.22;
        opts.envMapIntensity = 0.95;
      }
    } else {
      opts.roughness = 0.3;
      opts.clearcoat = 0.55;
      opts.clearcoatRoughness = 0.2;
      opts.envMapIntensity = 0.9;
    }

    const mat = new THREE.MeshPhysicalMaterial(opts);

    // Subtle procedural grain: skipped for glass (a transmissive surface
    // reading "grainy" looks like dirt, not ivory) and skipped whenever
    // the caller supplied its own pattern texture (that texture is the
    // intended surface detail; grain would just muddy it).
    if (!P.glassy && !patternTex) {
      mat.bumpMap = getGrainTexture(isBlack, w, h);
      mat.bumpScale = (isBlack ? 0.055 : 0.09) * rs;
    }

    if (P.glowEdges) {
      const glow = isBlack ? P.glowBlack : P.glowWhite;
      mat.emissive = new THREE.Color(glow);
      mat.emissiveIntensity = 0.45;
    }

    if (!patternTex && !isBlack && !P.glassy && !P.flat) mat.map = getIvoryTexture();

    if (patternTex) {
      mat.map = patternTex;
      mat.map.colorSpace = ("SRGBColorSpace" in THREE) ? THREE.SRGBColorSpace : mat.map.colorSpace;
      mat.color.set(0xffffff);
      if (isVfxTexture) {
        mat.emissiveMap = patternTex;
        if (!mat.emissive || mat.emissive.getHex() === 0) mat.emissive = new THREE.Color(0x333333);
        mat.emissiveIntensity = Math.max(mat.emissiveIntensity || 0, 0.35);
      }
    }

    return mat;
  }

  function getMaterial(P, isBlack, patternTex, isVfxTexture, patternKey, w, h, rs) {
    const key = [
      isBlack ? "b" : "w",
      P.whiteMid, P.blackMid, P.flat, P.glowEdges, P.sheen, P.glassy,
      isBlack ? P.glowBlack : P.glowWhite,
      patternKey || "none", isVfxTexture,
      Math.round(w / 4), Math.round(h / 4), // grain bucket — regenerate on real resizes only
    ].join("|");
    let mat = matCache.get(key);
    if (mat) return mat;
    guardCache(matCache, 40);
    mat = buildMaterial(P, isBlack, patternTex, isVfxTexture, w, h, rs);
    matCache.set(key, mat);
    return mat;
  }

  // ---- Pattern texture: bake the CanvasPattern into a real texture -----
  // keyTexPattern arrives as a 2D CanvasPattern (script.js's
  // getKeyTexturePattern()). We can't sample a CanvasPattern on the GPU
  // directly, so we paint it once into an offscreen canvas sized to the
  // key and upload that as a CanvasTexture — the pattern itself is still
  // "real" pixel data, it's just the shading around it (gloss, shadow,
  // bevel highlight) that's now computed by the renderer instead of baked.

  function getPatternTexture(pattern, w, h, cacheTag) {
    if (!pattern) return null;
    const key = `pat:${cacheTag}:${Math.round(w)}x${Math.round(h)}`;
    let tex = texCache.get(key);
    if (tex) return tex;
    guardCache(texCache, 60);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    const pctx = c.getContext("2d");
    pctx.fillStyle = pattern;
    pctx.fillRect(0, 0, c.width, c.height);
    tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  // A faint, randomized streak pattern used as a bumpMap (not a color
  // map) — this never paints a highlight or shadow itself, it just
  // perturbs the surface normal slightly so the *real* lights above
  // render a believable micro-texture, the way brushed lacquer or ivory
  // grain would. Neutral grey (#808080) = zero displacement.
  function getGrainTexture(isBlack, w, h) {
    const key = `grain:${isBlack ? "b" : "w"}:${Math.round(w)}x${Math.round(h)}`;
    let tex = texCache.get(key);
    if (tex) return tex;
    guardCache(texCache, 60);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    const pctx = c.getContext("2d");
    pctx.fillStyle = "#808080";
    pctx.fillRect(0, 0, c.width, c.height);
    const streaks = isBlack ? 36 : 64;
    for (let i = 0; i < streaks; i++) {
      const gx = Math.random() * c.width;
      const len = c.height * (0.35 + Math.random() * 0.6);
      const gy0 = Math.random() * Math.max(1, c.height - len);
      const light = Math.random() > 0.5;
      const shade = light ? 138 + Math.floor(Math.random() * 16) : 108 + Math.floor(Math.random() * 14);
      pctx.strokeStyle = `rgba(${shade},${shade},${shade},0.32)`;
      pctx.lineWidth = 0.5 + Math.random() * 0.8;
      pctx.beginPath();
      pctx.moveTo(gx, gy0);
      pctx.lineTo(gx + (Math.random() - 0.5) * 4, gy0 + len);
      pctx.stroke();
    }
    tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  // Biały klawisz jak z kości słoniowej: jasny tył, lekkie żółknięcie ku przodowi (tam, gdzie leżą palce),
  // delikatne włókna wzdłuż klawisza i drobne ziarno. Kolor zostaje bliski bieli, więc paleta stylu nadal rządzi.
  function getIvoryTexture() {
    const key = "ivory:v1";
    let tex = texCache.get(key);
    if (tex) return tex;
    const c = document.createElement("canvas");
    c.width = 128; c.height = 512;
    const g = c.getContext("2d");
    const gr = g.createLinearGradient(0, 0, 0, 512);       // góra obrazu = tył klawisza
    gr.addColorStop(0, "#ffffff"); gr.addColorStop(0.5, "#fdfaf1"); gr.addColorStop(0.88, "#f3ebd6"); gr.addColorStop(1, "#e7dcc0");
    g.fillStyle = gr; g.fillRect(0, 0, 128, 512);
    let sd = 23; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 70; i++) {
      const x = rnd() * 128, a = 0.015 + rnd() * 0.03;
      g.strokeStyle = (rnd() < 0.5 ? "rgba(120,100,60," : "rgba(255,255,255,") + a + ")";
      g.lineWidth = 0.5 + rnd() * 1.4; g.beginPath(); g.moveTo(x, 0);
      g.bezierCurveTo(x + (rnd() - 0.5) * 6, 170, x + (rnd() - 0.5) * 6, 340, x + (rnd() - 0.5) * 4, 512); g.stroke();
    }
    tex = new THREE.CanvasTexture(c);
    if ("SRGBColorSpace" in THREE) tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4; tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  function getLetterTexture(letter, glow, w, h, renderScale) {
    const key = `letter:${letter}:${glow}:${Math.round(w)}x${Math.round(h)}`;
    let tex = texCache.get(key);
    if (tex) return tex;
    guardCache(texCache, 60);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    const pctx = c.getContext("2d");
    pctx.font = `bold ${17 * renderScale}px Arial`;
    pctx.textAlign = "center";
    pctx.textBaseline = "bottom";
    const cx = c.width / 2, cy = c.height - 6 * renderScale;
    pctx.lineJoin = "round";
    pctx.lineWidth = 2.2 * renderScale;
    pctx.strokeStyle = glow ? "rgba(6,26,32,0.55)" : "rgba(255,255,255,0.35)";
    pctx.strokeText(letter, cx, cy);
    pctx.fillStyle = glow ? "#39e6ff" : "#32406f";
    pctx.globalAlpha = 0.85;
    pctx.fillText(letter, cx, cy);
    tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  // A soft radial falloff used both for the "glow" style's emissive and
  // for the additive light-pool halo painted under pressed keys.
  function getHaloTexture() {
    const key = "halo:radial";
    let tex = texCache.get(key);
    if (tex) return tex;
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const pctx = c.getContext("2d");
    const g = pctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, "rgba(255,255,255,0.9)");
    g.addColorStop(0.45, "rgba(255,255,255,0.35)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    pctx.fillStyle = g;
    pctx.fillRect(0, 0, 128, 128);
    tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    texCache.set(key, tex);
    return tex;
  }

  // ---- Instancing helpers ----------------------------------------------

  function ensureInstanced(current, count, geometry, material) {
    if (current && current.userData.cap >= count && current.userData.geo === geometry) {
      current.count = Math.max(1, count);
      if (current.material !== material) current.material = material;
      return current;
    }
    if (current) { scene.remove(current); current.geometry.dispose(); }
    const cap = Math.max(4, Math.ceil(count * 1.25));
    const mesh = new THREE.InstancedMesh(geometry, material, cap);
    mesh.userData.cap = cap;
    mesh.userData.geo = geometry;
    mesh.count = Math.max(1, count);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  }

  function setInstance(mesh, i, x, y, z) {
    _mat4.identity();
    _mat4.setPosition(x, -y, z);
    mesh.setMatrixAt(i, _mat4);
  }

  // Same as setInstance, but additionally hinges the key around its own
  // local origin (which, per the geometry convention above, is exactly
  // the key's back-top edge) by `angle` radians. Because a plain
  // THREE.Matrix4.setPosition() only overwrites the translation column
  // and leaves whatever rotation is already baked into the matrix alone,
  // "rotate around local origin, then translate to world position" is
  // just "makeRotationX, then setPosition" — no separate pivot
  // translate/untranslate bookkeeping needed.
  function setInstanceTilt(mesh, i, x, y, z, angle) {
    if (!angle) { setInstance(mesh, i, x, y, z); return; }
    _mat4.makeRotationX(angle);
    _mat4.setPosition(x, -y, z);
    mesh.setMatrixAt(i, _mat4);
  }

  function setHaloInstance(mesh, i, x, y, z, w, h, color) {
    _haloScale.set(w, h, 1);
    _haloPos.set(x, -y, z);
    _mat4.compose(_haloPos, _haloQuat, _haloScale);
    mesh.setMatrixAt(i, _mat4);
    if (mesh.setColorAt) mesh.setColorAt(i, color);
  }

  // Accepts everything the old API accepted (a Set or array of MIDI note
  // numbers = full-velocity press) plus, new, a Map<midiNumber, velocity
  // 0..1> for velocity-aware presses. Always returns a Map (or null),
  // so the rest of render() only has one shape to deal with.
  function resolveActive(activeMidis) {
    if (!activeMidis) return null;
    if (activeMidis instanceof Map) return activeMidis;
    const source = activeMidis instanceof Set ? activeMidis : new Set(activeMidis);
    const m = new Map();
    for (const midi of source) m.set(midi, 1);
    return m;
  }

  // opts: { width, height, whiteKeys, blackKeys, whiteW, whiteH, blackW,
  //         blackH, blackKeyShift(note), palette, keyTexPattern,
  //         keyTextureStyle, renderScale, markKeysNotes, activeMidis? }
  function render(opts) {
    if (!renderer || !scene || !camera) return false;
    const {
      width, height, whiteKeys, blackKeys, whiteW, whiteH, blackW, blackH,
      blackKeyShift, palette: P, keyTexPattern, keyTextureStyle, renderScale,
      markKeysNotes, activeMidis,
    } = opts;
    const isVfxTexture = keyTextureStyle === "vfx";
    const rs = renderScale || 1;
    const D = dims(rs);
    const active = resolveActive(activeMidis);

    if (width !== curWidth || height !== curHeight) {
      curWidth = width; curHeight = height;
      renderer.setSize(width, height, false);
      camera.left = 0; camera.right = width;
      camera.top = 0; camera.bottom = height;
      camera.updateProjectionMatrix();

      // Real shadow-casting light needs its own orthographic frustum sized
      // to cover the keybed, plus a position/target so the shadow falls
      // at a natural angle (mostly from above, tilted slightly toward the
      // player) instead of straight down, which is what actually lets the
      // black-key overhang shadow read on the white keys below.
      const pad = Math.max(width, height) * 0.15;
      keyLight.shadow.camera.left = -pad;
      keyLight.shadow.camera.right = width + pad;
      keyLight.shadow.camera.top = pad;
      keyLight.shadow.camera.bottom = -height - pad;
      keyLight.shadow.camera.near = 1;
      keyLight.shadow.camera.far = 200;
      keyLight.shadow.camera.updateProjectionMatrix();

      const cx = width * 0.5, cy = -height * 0.5;
      keyLight.position.set(cx - width * 0.18, cy + height * 0.35, 90);
      keyLight.target.position.set(cx, cy, 0);
      keyLight.target.updateMatrixWorld();

      fillLight.position.set(cx + width * 0.3, cy - height * 0.2, 60);
      fillLight.target.position.set(cx, cy, 0);
      fillLight.target.updateMatrixWorld();

      rimLight.position.set(cx, cy + height * 0.6, 20);
      rimLight.target.position.set(cx, cy, 10);
      rimLight.target.updateMatrixWorld();

      // Ground-catcher plane: an invisible-except-for-shadow receiver
      // sitting just behind the keybed. Against the transparent canvas
      // background this reads as a soft, grounded contact shadow instead
      // of the keybed looking like it's floating in a void.
      if (!groundPlane) {
        const gGeo = new THREE.PlaneGeometry(1, 1);
        const gMat = new THREE.ShadowMaterial({ opacity: 0.3, transparent: true });
        groundPlane = new THREE.Mesh(gGeo, gMat);
        groundPlane.receiveShadow = true;
        groundPlane.castShadow = false;
        scene.add(groundPlane);
      }
      if (!baseMesh) {
        baseMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x07070a, toneMapped: false }));
        scene.add(baseMesh);
      }
      baseMesh.scale.set(width, height, 1);
      baseMesh.position.set(width * 0.5, -height * 0.5, -8 * rs);
      groundPlane.scale.set(width * 1.4, height * 1.7, 1);
      groundPlane.position.set(width * 0.5, -height * 0.5, -2.5 * rs);
    }

    if (baseMesh) baseMesh.visible = !P.glassy;
    const patternKeyTag = keyTexPattern ? `${keyTextureStyle}` : "none";
    const whitePatTex = keyTexPattern ? getPatternTexture(keyTexPattern, whiteW, whiteH, "w:" + patternKeyTag) : null;
    const blackPatTex = keyTexPattern ? getPatternTexture(keyTexPattern, blackW, blackH, "b:" + patternKeyTag) : null;

    const whiteMat = getMaterial(P, false, whitePatTex, isVfxTexture, patternKeyTag, whiteW, whiteH, rs);
    const blackMat = getMaterial(P, true, blackPatTex, isVfxTexture, patternKeyTag, blackW, blackH, rs);

    const blackGeo = getBlackGeometry(blackW, blackH, D.blackDepth, D.blackRadius, D.bevel);

    // Pressed-key bookkeeping for the halo pass below — gathered while we
    // walk the white/black loops anyway, so no extra pass over the key
    // arrays is needed.
    const pressedWhite = [];
    const pressedBlack = [];

    // Białe klawisze grupujemy wg kształtu (wycięcia po bokach zależą od sąsiednich czarnych klawiszy).
    const blackAt = new Map();
    for (const bk of blackKeys) blackAt.set(bk.localWIdx, bk);
    const groups = new Map();
    for (const k of whiteKeys) {
      const rb = blackAt.get(k.localWIdx), lb = blackAt.get(k.localWIdx - 1);
      const cutR = rb ? Math.max(0, blackW / 2 - blackKeyShift(rb.note)) + D.bevel : 0;
      const cutL = lb ? Math.max(0, blackW / 2 + blackKeyShift(lb.note)) + D.bevel : 0;
      const gk = cutL.toFixed(1) + "|" + cutR.toFixed(1);
      let g = groups.get(gk);
      if (!g) { g = { cutL, cutR, keys: [] }; groups.set(gk, g); }
      g.keys.push(k);
    }
    for (const m of whiteInsts.values()) m.visible = false;
    for (const [gk, g] of groups) {
      const geo = getWhiteGeometry(whiteW, whiteH, D.whiteDepth, D.whiteRadius, D.bevel, g.cutL, g.cutR, blackH);
      const inst = ensureInstanced(whiteInsts.get(gk) || null, g.keys.length, geo, whiteMat);
      whiteInsts.set(gk, inst);
      inst.visible = true;
      for (let i = 0; i < g.keys.length; i++) {
        const k = g.keys[i];
        const vel = active ? active.get(k.midi) : undefined;
        const pressed = vel != null;
        const v = pressed ? vel : 0;
        const x = k.localWIdx * whiteW;
        const y = D.pressDrop * v;
        const z = -D.whiteDepth * D.pressRecede * v;
        const angle = pressed ? -D.hingeMaxAngle * v : 0;
        setInstanceTilt(inst, i, x, y, z, angle);
        if (pressed) pressedWhite.push({ x, y, v });
      }
      inst.instanceMatrix.needsUpdate = true;
    }

    blackInst = ensureInstanced(blackInst, blackKeys.length, blackGeo, blackMat);
    for (let i = 0; i < blackKeys.length; i++) {
      const k = blackKeys[i];
      const vel = active ? active.get(k.midi) : undefined;
      const pressed = vel != null;
      const v = pressed ? vel : 0;
      const x = k.localWIdx * whiteW + whiteW - blackW / 2 + blackKeyShift(k.note);
      const y = D.pressDrop * 0.7 * v;
      const z = D.blackRise - D.blackDepth * D.pressRecede * v;
      const angle = pressed ? -D.hingeMaxAngle * 0.8 * v : 0;
      setInstanceTilt(blackInst, i, x, y, z, angle);
      if (pressed) pressedBlack.push({ x, y, v });
    }
    blackInst.instanceMatrix.needsUpdate = true;

    // Soft additive light pool under every currently-pressed key. Purely
    // additive/cosmetic: it never affects hit-testing or key layout, and
    // costs nothing when nothing is pressed (count stays 0).
    const totalPressed = pressedWhite.length + pressedBlack.length;
    if (totalPressed > 0) {
      if (!haloGeo) {
        haloGeo = new THREE.PlaneGeometry(1, 1);
        haloGeo.translate(0.5, -0.5, 0); // same top-left-origin convention as keys
      }
      if (!haloMat) {
        haloMat = new THREE.MeshBasicMaterial({
          map: getHaloTexture(),
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          toneMapped: false,
        });
      }
      haloInst = ensureInstanced(haloInst, totalPressed, haloGeo, haloMat);
      haloInst.castShadow = false;
      haloInst.receiveShadow = false;
      haloInst.material = haloMat;

      const whiteGlow = (P.glowEdges && P.glowWhite) ? P.glowWhite : 0xffd9a0;
      const blackGlow = (P.glowEdges && P.glowBlack) ? P.glowBlack : 0xffc27a;
      let idx = 0;
      const haloZ = -1.2 * rs; // just behind the keybed front, glow bleeds out past the key edges
      for (const p of pressedWhite) {
        _haloColor.set(whiteGlow);
        const w = whiteW * (1 + D.haloPadX * p.v);
        const h = whiteH * (1 + D.haloPadY * p.v) * 0.5;
        setHaloInstance(haloInst, idx++, p.x - (w - whiteW) / 2, p.y, haloZ, w, h, _haloColor);
      }
      for (const p of pressedBlack) {
        _haloColor.set(blackGlow);
        const w = blackW * (1 + D.haloPadX * p.v);
        const h = blackH * (1 + D.haloPadY * p.v) * 0.6;
        setHaloInstance(haloInst, idx++, p.x - (w - blackW) / 2, p.y, haloZ + D.blackRise, w, h, _haloColor);
      }
      haloInst.instanceMatrix.needsUpdate = true;
      if (haloInst.instanceColor) haloInst.instanceColor.needsUpdate = true;
    } else if (haloInst) {
      haloInst.count = 0;
    }

    // Note-letter overlay: a thin decal plane sitting right on the real
    // top surface of each natural-note white key (front face is at local
    // z = whiteDepth, so we place the decal just past that so it doesn't
    // z-fight with the key's own bevel).
    if (markKeysNotes) {
      const naturalWhites = whiteKeys.filter(k => NATURAL_LETTERS.includes(k.note.replace("#", "")));
      const byLetter = new Map();
      for (const k of naturalWhites) {
        const letter = k.note.replace("#", "");
        if (!byLetter.has(letter)) byLetter.set(letter, []);
        byLetter.get(letter).push(k);
      }
      for (const letter of NATURAL_LETTERS) {
        const keysForLetter = byLetter.get(letter) || [];
        let inst = letterInsts.get(letter);
        if (keysForLetter.length === 0) {
          if (inst) inst.count = 0;
          continue;
        }
        const letterTex = getLetterTexture(letter, P.glowEdges, whiteW, whiteH, rs);
        const matKey = `letter:${letter}:${P.glowEdges}`;
        let letterMat = matCache.get(matKey);
        if (!letterMat) {
          letterMat = new THREE.MeshBasicMaterial({ map: letterTex, transparent: true, depthWrite: false });
          matCache.set(matKey, letterMat);
        } else if (letterMat.map !== letterTex) {
          letterMat.map = letterTex;
        }
        const letterGeo = getKeyGeometry("letter", whiteW, whiteH, 0.4, 0, 0);
        inst = ensureInstanced(inst, keysForLetter.length, letterGeo, letterMat);
        inst.castShadow = false; inst.receiveShadow = false;
        letterInsts.set(letter, inst);
        for (let i = 0; i < keysForLetter.length; i++) {
          const k = keysForLetter[i];
          const vel = active ? active.get(k.midi) : undefined;
          const pressed = vel != null;
          const v = pressed ? vel : 0;
          const y = D.pressDrop * v;
          const z = D.whiteDepth + 0.6 - D.whiteDepth * D.pressRecede * v;
          setInstance(inst, i, k.localWIdx * whiteW, y, z);
        }
        inst.instanceMatrix.needsUpdate = true;
      }
    } else {
      for (const inst of letterInsts.values()) inst.count = 0;
    }

    // Top trim strip — a real thin extruded metal bar now, not a painted
    // gradient: metalness/clearcoat/envMapIntensity let it actually catch
    // both the key light and the procedural environment as a specular
    // highlight that moves with the light, the way a real brass or
    // lacquer strip would.
    if (P.trim) {
      const trimH = P.glowEdges ? 3 * rs : 5 * rs;
      const trimTexKey = `trim:${P.trim.c1}|${P.trim.c2}:${Math.round(width)}x${Math.round(trimH)}`;
      let trimTex = texCache.get(trimTexKey);
      if (!trimTex) {
        guardCache(texCache, 60);
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.ceil(width));
        c.height = Math.max(1, Math.ceil(trimH));
        const pctx = c.getContext("2d");
        const g = pctx.createLinearGradient(0, 0, 0, c.height);
        g.addColorStop(0, P.trim.c1);
        g.addColorStop(1, P.trim.c2);
        pctx.fillStyle = g;
        pctx.fillRect(0, 0, c.width, c.height);
        trimTex = new THREE.CanvasTexture(c);
        trimTex.needsUpdate = true;
        texCache.set(trimTexKey, trimTex);
      }
      const trimGeo = getKeyGeometry("trim", width, trimH, 2.4 * rs, 0.6 * rs, 0.4 * rs);
      const trimMatKey = `trimmat:${P.glowEdges}`;
      let trimMat = matCache.get(trimMatKey);
      if (!trimMat) {
        trimMat = new THREE.MeshPhysicalMaterial({
          metalness: 0.75, roughness: 0.28, clearcoat: 0.6, clearcoatRoughness: 0.15,
          envMapIntensity: 1.2,
        });
        matCache.set(trimMatKey, trimMat);
      }
      if (trimMat.map !== trimTex) { trimMat.map = trimTex; trimMat.needsUpdate = true; }

      if (!trimMesh || trimMesh.geometry !== trimGeo) {
        if (trimMesh) scene.remove(trimMesh);
        trimMesh = new THREE.Mesh(trimGeo, trimMat);
        trimMesh.castShadow = true;
        trimMesh.receiveShadow = true;
        scene.add(trimMesh);
      }
      trimMesh.material = trimMat;
      trimMesh.visible = true;
      trimMesh.position.set(0, 0, D.blackRise + D.blackDepth + 1.2 * rs);
    } else if (trimMesh) {
      trimMesh.visible = false;
    }

    renderer.render(scene, camera);
    return true;
  }

  return { available, init, render, disposeAll };
})();