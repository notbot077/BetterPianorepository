// Better Piano — video library (library.html)
//
// Lista wideo jest wpisana na sztywno tutaj, w kodzie. Żeby dodać/usunąć
// wideo: edytuj tablicę VIDEOS poniżej i wgraj plik ponownie. Nie ma
// żadnego logowania ani backendu — to zwykła statyczna lista.
//
// Jak dodać wideo:
//   1. Skopiuj link do filmu na YouTube (albo sam 11-znakowy ID z linku).
//   2. Dopisz nowy obiekt na początku tablicy VIDEOS poniżej, w formacie:
//        { title: "Tytuł filmu", youtubeId: "xxxxxxxxxxx" },
//      youtubeId to fragment z linku, np. z
//      https://www.youtube.com/watch?v=dQw4w9WgXcQ  ->  "dQw4w9WgXcQ"
//   3. Zapisz plik i wgraj na serwer.

const VIDEOS = [
  { title: "Video by Golden Piano Tutorials", youtubeId: "F_G0E4asG4Q" },
  { title: "Video by David Aparejado", youtubeId: "PxiS-EnA2Rk" },
  { title: "Video by David Aparejado", youtubeId: "sa3zOvdOXis" },
];

(function () {
  const els = {
    empty: document.getElementById("videoEmpty"),
    grid: document.getElementById("videoGrid"),
  };

  function render() {
    els.grid.innerHTML = "";
    els.empty.style.display = VIDEOS.length ? "none" : "block";

    VIDEOS.forEach((v) => {
      const card = document.createElement("div");
      card.className = "midi-card";

      const thumb = document.createElement("div");
      thumb.className = "video-thumb";
      thumb.style.cssText =
        "position:relative;aspect-ratio:16/9;border-radius:5px;overflow:hidden;background:#000;margin-bottom:10px;cursor:pointer;";
      thumb.innerHTML = `
        <img src="https://i.ytimg.com/vi/${v.youtubeId}/hqdefault.jpg" alt=""
             style="width:100%;height:100%;object-fit:cover;display:block;opacity:.85;">
        <span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;">
          <span style="width:46px;height:46px;border-radius:50%;background:rgba(10,11,13,.7);
                       border:1px solid var(--navy);display:flex;align-items:center;justify-content:center;">
            <span style="border-style:solid;border-width:8px 0 8px 13px;
                         border-color:transparent transparent transparent var(--navy);margin-left:3px;"></span>
          </span>
        </span>`;
      thumb.addEventListener("click", () => {
        thumb.outerHTML = `<div style="aspect-ratio:16/9;border-radius:5px;overflow:hidden;margin-bottom:10px;">
          <iframe width="100%" height="100%" style="display:block;border:0;"
            src="https://www.youtube-nocookie.com/embed/${v.youtubeId}?autoplay=1"
            title="${escapeHtml(v.title)}"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowfullscreen></iframe>
        </div>`;
      }, { once: true });

      const title = document.createElement("div");
      title.className = "midi-card-title";
      title.textContent = v.title;

      card.appendChild(thumb);
      card.appendChild(title);
      els.grid.appendChild(card);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  render();
})();