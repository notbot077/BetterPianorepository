// Better Piano — ready-made presets (used by the Presets panel in player.html).
//
//  kind "look"   -> visual settings. Applied with applySettings() and saved with saveSettingsToStorage().
//                   Field names are the same as in collectSettings() in script.js.
//                   Every look preset starts from LOOK_BASE, so switching presets never leaves
//                   effects of the previous one behind. Colors, watermark and key range are not touched.
//  kind "render" -> "Render video (MP4)" panel: aspect ratio, resolution, FPS, bitrate, supersampling.
//                   Values are the option values of #formatMode, #renderResolution, #renderFps,
//                   #renderBitrate and #renderQuality in player.html.

(function () {
  const LOOK_BASE = {
    // particles
    disableParticles: false, particleType: "orb", particleAmount: 40, maxParticles: 260,
    particleGlow: 4, particleBlur: false, helixEnabled: false, bounceParticles: false,
    lagDisablerEnabled: false,
    // notes
    ghostNotes: false, noteTextureStyle: "classic", noteShapeStyle: "rect",
    waterfallRadius: 4, noteOutlineWidth: 0, note3DEnabled: false,
    noteGlowShadowEnabled: false, noteGlowShadowStyle: "glow",
    noteGlowShadowDepth: 6, noteGlowShadowBlur: 20, noteGlowShadowOpacity: 0.6,
    // piano / keys
    pianoStyle: "classic", keyTextureStyle: "none", keyGlowStyle: "track",
    keySpikeEnabled: false, keySpikeStyle: "classic", keySpikeScale: 1, keySpikeIntensity: 1, keySpikeGlow: 1,
    view3D: false,
    // saber
    saberEnabled: false, saberStyle: "neon", saberGlow: 1, saberThickness: 1, saberEmbersEnabled: false,
    // scene
    nightMode: false, rainbowMode: false,
    bloomEnabled: false, bloomStrength: 0.5,
    vignetteEnabled: false, vignetteStrength: 0.4, sceneGlowStrength: 1,
  };

  const looks = [
    { id: "classic", icon: "🎹", name: "Classic",
      desc: "The default look: dotted notes, orb particles, glossy piano.",
      set: {} },

    { id: "clean", icon: "🧼", name: "Clean",
      desc: "No particles and no effects. Flat notes, plain keys.",
      set: { disableParticles: true, noteTextureStyle: "none", waterfallRadius: 2 } },

    { id: "cinematic", icon: "🎬", name: "Cinematic",
      desc: "Grand piano, soft shadows, glass notes, bloom and vignette.",
      set: {
        pianoStyle: "deluxe", keyTextureStyle: "ivory",
        noteTextureStyle: "glass", noteShapeStyle: "capsule", waterfallRadius: 8,
        noteGlowShadowEnabled: true, noteGlowShadowStyle: "realistic",
        noteGlowShadowDepth: 8, noteGlowShadowBlur: 24, noteGlowShadowOpacity: 0.6,
        bloomEnabled: true, bloomStrength: 0.45, vignetteEnabled: true, vignetteStrength: 0.5, sceneGlowStrength: 1.1,
        particleType: "orb", particleAmount: 30, particleGlow: 6, particleBlur: true,
      } },

    { id: "neon", icon: "⚡", name: "Neon synth",
      desc: "Dark scene, neon piano, saber, key flares and sparks.",
      set: {
        nightMode: true, pianoStyle: "neon", noteTextureStyle: "grid", noteShapeStyle: "rect", waterfallRadius: 3,
        noteGlowShadowEnabled: true, noteGlowShadowStyle: "glow", noteGlowShadowDepth: 10, noteGlowShadowBlur: 32, noteGlowShadowOpacity: 0.85,
        saberEnabled: true, saberStyle: "neon", saberGlow: 1.3, saberThickness: 1.2, saberEmbersEnabled: true,
        keySpikeEnabled: true, keySpikeStyle: "classic", keySpikeIntensity: 1.2, keySpikeGlow: 1.5,
        bloomEnabled: true, bloomStrength: 0.65, sceneGlowStrength: 1.2,
        particleType: "spark", particleAmount: 60, particleGlow: 8, particleBlur: true,
      } },

    { id: "fire", icon: "🔥", name: "Fire",
      desc: "Flame saber, fiery key glow and flame flares.",
      set: {
        nightMode: true, pianoStyle: "modern", noteTextureStyle: "diagonal", noteShapeStyle: "rect",
        saberEnabled: true, saberStyle: "fire", saberGlow: 1.2, saberThickness: 1.1, saberEmbersEnabled: true,
        keyGlowStyle: "fire", keySpikeEnabled: true, keySpikeStyle: "fire", keySpikeIntensity: 1.1, keySpikeGlow: 1.4,
        noteGlowShadowEnabled: true, noteGlowShadowStyle: "double", noteGlowShadowDepth: 8, noteGlowShadowBlur: 28, noteGlowShadowOpacity: 0.7,
        bloomEnabled: true, bloomStrength: 0.5, vignetteEnabled: true, vignetteStrength: 0.45,
        particleType: "comet", particleAmount: 55, particleGlow: 8, particleBlur: true,
      } },

    { id: "ice", icon: "❄️", name: "Ice",
      desc: "Crystal glass piano, icy glow and falling snowflakes.",
      set: {
        nightMode: true, pianoStyle: "glass", keyTextureStyle: "none", keyGlowStyle: "ice",
        noteTextureStyle: "glass", noteShapeStyle: "diamond", waterfallRadius: 3,
        noteGlowShadowEnabled: true, noteGlowShadowStyle: "glow", noteGlowShadowDepth: 8, noteGlowShadowBlur: 26, noteGlowShadowOpacity: 0.7,
        saberEnabled: true, saberStyle: "violet", saberGlow: 1, saberThickness: 1,
        bloomEnabled: true, bloomStrength: 0.35, vignetteEnabled: true, vignetteStrength: 0.35,
        particleType: "flake", particleAmount: 55, particleGlow: 5,
      } },

    { id: "party", icon: "🌈", name: "Party",
      desc: "Rainbow notes, rainbow key glow, prism saber and stars.",
      set: {
        rainbowMode: true, keyGlowStyle: "rainbow", noteShapeStyle: "capsule", waterfallRadius: 10,
        saberEnabled: true, saberStyle: "dynamic", saberGlow: 1.1,
        bloomEnabled: true, bloomStrength: 0.4,
        particleType: "star", particleAmount: 90, maxParticles: 500, particleGlow: 8, helixEnabled: true,
      } },

    { id: "vintage", icon: "🪵", name: "Vintage",
      desc: "Wooden piano, calm notes, warm vignette. No particles.",
      set: {
        disableParticles: true, pianoStyle: "vintage", keyTextureStyle: "wood",
        noteTextureStyle: "none", noteShapeStyle: "rect", waterfallRadius: 3, noteOutlineWidth: 1,
        noteGlowShadowEnabled: true, noteGlowShadowStyle: "realistic", noteGlowShadowDepth: 6, noteGlowShadowBlur: 16, noteGlowShadowOpacity: 0.5,
        vignetteEnabled: true, vignetteStrength: 0.6, sceneGlowStrength: 0.6,
      } },

    { id: "showcase3d", icon: "🧊", name: "3D showcase",
      desc: "3D piano view with a soft glow (only if 3D is available).",
      set: {
        view3D: true, view3DTilt: 40, view3DParallax: 30,
        pianoStyle: "deluxe", note3DEnabled: true,
        bloomEnabled: true, bloomStrength: 0.3, vignetteEnabled: true, vignetteStrength: 0.35,
        particleType: "orb", particleAmount: 30,
      } },

    { id: "performance", icon: "🚀", name: "Performance",
      desc: "Light on the GPU. For weak PCs and phones.",
      set: { particleAmount: 15, maxParticles: 80, particleBlur: false, lagDisablerEnabled: true, noteTextureStyle: "none", waterfallRadius: 2 } },
  ].map((d) => ({ kind: "look", ...d, settings: { ...LOOK_BASE, ...d.set } }));

  const renders = [
    { id: "yt4k", icon: "📺", name: "YouTube 4K 60",
      desc: "Landscape, 4K, 60 fps, 40 Mbps.",
      render: { formatMode: "landscape", renderResolution: "3840", renderFps: "60", renderBitrate: "40", renderQuality: "1" } },
    { id: "yt1080", icon: "🖥️", name: "YouTube 1080p 60",
      desc: "Landscape, 1080p, 60 fps, 16 Mbps. Good balance.",
      render: { formatMode: "landscape", renderResolution: "1920", renderFps: "60", renderBitrate: "16", renderQuality: "1" } },
    { id: "shorts", icon: "📱", name: "Shorts / TikTok",
      desc: "Vertical 9:16, 1080p, 60 fps, 16 Mbps.",
      render: { formatMode: "shorts", renderResolution: "1920", renderFps: "60", renderBitrate: "16", renderQuality: "1" } },
    { id: "draft", icon: "⏩", name: "Quick draft",
      desc: "Landscape, 720p, 30 fps, 5 Mbps. Fastest to render.",
      render: { formatMode: "landscape", renderResolution: "1280", renderFps: "30", renderBitrate: "5", renderQuality: "1" } },
    { id: "ultra", icon: "💎", name: "Ultra sharp",
      desc: "4K, 60 fps, 60 Mbps, 1.5x supersampling. Slow and heavy.",
      render: { formatMode: "landscape", renderResolution: "3840", renderFps: "60", renderBitrate: "60", renderQuality: "1.5" } },
  ].map((d) => ({ kind: "render", ...d }));

  window.BP_PRESETS = looks.concat(renders);
})();
