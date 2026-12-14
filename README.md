# BetterPiano — Tauri

Ta sama strona co w przeglądarce, zapakowana w Tauri 2 (WebView2 na Windows).
Zamiast Electrona: `src/tauri-bridge.js` + `src-tauri/src/main.rs` udają
`ipcRenderer` z Electrona (zapis renderu strumieniowo na dysk, własny eksplorator
plików), więc `script.js` zostaje **bez zmian**.

## Wymagania (Windows)
- Rust (https://rustup.rs) + Microsoft C++ Build Tools
- Node.js
- WebView2 (jest w Windows 10/11)

## Pierwsze uruchomienie
1. Skopiuj do `src/` pliki, których tu nie ma: `sliders.js`, `hands.js`, `admin.html`,
   `admin.js`, foldery `images/` i `saber/` (jeśli używasz).
2. `npm install`
3. `npm run dev`     — okno developerskie
4. `npm run build`   — instalator w `src-tauri/target/release/bundle/nsis/`
   (nazwa: `BetterPiano_1.2.0_x64-setup.exe`)

Ikony: podmień `src-tauri/icons/` albo uruchom `npx tauri icon ścieżka/do/icon.png`
(PNG 1024x1024).
