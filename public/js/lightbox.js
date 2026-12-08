import { basename, escapeHtml } from "./api.js";

export function createLightbox({ onToast }) {
  const el = document.getElementById("lightbox");
  const titleEl = document.getElementById("lightbox-title");
  const stageEl = document.getElementById("lightbox-stage");
  const btnCompare = document.getElementById("btn-lb-compare");
  const btnClearCompare = document.getElementById("btn-lb-clear-compare");
  const btnClose = document.getElementById("btn-lb-close");

  let pinnedImage = null; // { url, label }
  let currentImage = null;

  function render() {
    const items = [];
    if (pinnedImage && currentImage && pinnedImage.url !== currentImage.url) {
      items.push({ ...pinnedImage, tag: "对比图 A" });
      items.push({ ...currentImage, tag: "当前图 B" });
      titleEl.textContent = "双图并排对比";
      btnClearCompare.classList.remove("hidden");
    } else if (currentImage) {
      items.push({ ...currentImage, tag: "" });
      titleEl.textContent = currentImage.label || "图片预览";
      btnClearCompare.classList.toggle("hidden", !pinnedImage);
    }

    stageEl.innerHTML = items
      .map(
        (it) => `
      <div class="lightbox-pane">
        <img src="${escapeHtml(it.url)}" alt="${escapeHtml(it.label)}" />
        <div class="lightbox-pane-cap">${it.tag ? `[${it.tag}] ` : ""}${escapeHtml(it.label)}</div>
      </div>`
      )
      .join("");
  }

  function open(url, rawPath) {
    currentImage = { url, label: basename(rawPath) || rawPath };
    el.classList.remove("hidden");
    render();
  }

  function close() {
    el.classList.add("hidden");
  }

  btnCompare.addEventListener("click", () => {
    if (!currentImage) return;
    pinnedImage = { ...currentImage };
    onToast?.("已锁定为对比图 A，点击聊天区另一张图片即可并排对比");
    close();
  });

  btnClearCompare.addEventListener("click", () => {
    pinnedImage = null;
    render();
  });

  btnClose.addEventListener("click", close);
  el.addEventListener("click", (e) => {
    if (e.target === el || e.target === stageEl) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !el.classList.contains("hidden")) close();
  });

  return { open, close };
}
