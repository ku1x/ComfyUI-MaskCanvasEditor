/**
 * Mask Canvas Editor — Frontend Extension
 *
 * Compact node with a floating DOM-based canvas editor panel.
 * Coordinate system is in ORIGINAL-IMAGE pixel space:
 * - Zoom-to-fit base transform so the full image is visible on canvas
 * - Mask window drawn at actual bbox size (from Python metadata)
 * - offsetX/Y are in original image pixel space (consistent with Python)
 * - All transforms (scale, rotation, flip) work in the same space
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { resolveConnectedImageSource } from "./mce_image_source.js";
import { computeMaskBBox, maskChannelFromNode } from "./mce_mask_source.js";
import { applyCanvasTransform, screenDeltaToOffset } from "./mce_transform.js";

const NODE_TYPE = "MaskCanvasEditor";

const DEFAULT_STATE = {
  scale: 1.0,
  rotation: 0,
  flipH: false,
  flipV: false,
  offsetX: 0,
  offsetY: 0,
};

const PANEL_W = 800;
const PANEL_H = 600;
const CANVAS_W = 960;
const CANVAS_H = 600;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function roundTo(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeState(value = {}) {
  return {
    scale: clamp(finiteNumber(value.scale, DEFAULT_STATE.scale), 0.01, 10),
    rotation: clamp(finiteNumber(value.rotation, DEFAULT_STATE.rotation), -180, 180),
    flipH: value.flipH === true,
    flipV: value.flipV === true,
    offsetX: clamp(finiteNumber(value.offsetX, DEFAULT_STATE.offsetX), -8192, 8192),
    offsetY: clamp(finiteNumber(value.offsetY, DEFAULT_STATE.offsetY), -8192, 8192),
  };
}

function splitImageValue(value) {
  let filename = value;
  let subfolder = "";
  const separator = value.lastIndexOf("/");
  if (separator >= 0) {
    filename = value.substring(separator + 1);
    subfolder = value.substring(0, separator);
  }
  return { filename, subfolder, type: "input" };
}

function imageViewUrl({ filename, subfolder = "", type = "input" }) {
  const params = new URLSearchParams({
    filename,
    subfolder,
    type,
    t: String(Date.now()),
  });
  return api.apiURL(`/view?${params.toString()}`);
}

function loadImageElement(imageRef) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Unable to load ${imageRef.filename}`));
    image.src = imageViewUrl(imageRef);
  });
}

function chooseImageFile() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    let settled = false;
    const finish = (file) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onWindowFocus);
      input.remove();
      resolve(file);
    };
    const onWindowFocus = () => {
      window.setTimeout(() => finish(input.files?.[0] || null), 0);
    };
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/bmp";
    input.style.display = "none";
    input.addEventListener("change", () => {
      finish(input.files?.[0] || null);
    }, { once: true });
    input.addEventListener("cancel", () => finish(null), { once: true });
    window.addEventListener("focus", onWindowFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

// ─────────────────────────────────────────────────────────────
//  Extension
// ─────────────────────────────────────────────────────────────
app.registerExtension({
  name: "MaskCanvasEditor.Extension",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    nodeType.prototype._mceLoadServerImage = function (
      imageRef,
      { originalWidth = 0, originalHeight = 0, openEditor = false } = {},
    ) {
      const generation = (this.__mce_imageGeneration || 0) + 1;
      this.__mce_imageGeneration = generation;
      return loadImageElement(imageRef).then((img) => {
        if (generation !== this.__mce_imageGeneration) {
          return img;
        }
        this.__mce_img = img;
        this.__mce_imgW = img.naturalWidth;
        this.__mce_imgH = img.naturalHeight;
        this.__mce_origW = originalWidth || img.naturalWidth;
        this.__mce_origH = originalHeight || img.naturalHeight;
        this.__mce_imgSource = imageRef;
        this.setDirtyCanvas(true, true);
        this.__mce_editorRender?.();
        if (openEditor) this._openEditor();
        return img;
      });
    };

    nodeType.prototype._mceLoadConnectedImage = async function (
      { openEditor = true, silent = false } = {},
    ) {
      const connectedInput = this.inputs?.find((input) => input.name === "image");
      if (connectedInput?.link == null) return false;

      const source = resolveConnectedImageSource(this, "image");
      if (!source) {
        if (!silent) {
          window.alert(
            "Mask Canvas Editor: the connected IMAGE is generated at runtime. " +
            "Run the workflow once to create its preview, or connect a LoadImage node.",
          );
        }
        return false;
      }

      try {
        await this._mceLoadServerImage(source.imageRef, { openEditor });
        return true;
      } catch (error) {
        console.warn("[MaskCanvasEditor] Failed to read connected LoadImage:", error);
        if (!silent) window.alert(`Mask Canvas Editor: ${error.message}`);
        return false;
      }
    };

    nodeType.prototype._mceLoadConnectedMask = async function ({ silent = false } = {}) {
      const connectedInput = this.inputs?.find((input) => input.name === "mask");
      if (connectedInput?.link == null) return false;

      const source = resolveConnectedImageSource(this, "mask");
      if (!source) {
        if (!silent) {
          window.alert(
            "Mask Canvas Editor: the connected MASK is generated at runtime. " +
            "Run the workflow once, or connect the MASK output of a LoadImage node.",
          );
        }
        return false;
      }

      try {
        const image = await loadImageElement(source.imageRef);
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const channel = maskChannelFromNode(source.sourceNode);
        const bbox = computeMaskBBox(pixels, canvas.width, canvas.height, channel);
        this.__mce_bboxW = bbox.width;
        this.__mce_bboxH = bbox.height;
        this.__mce_maskBBox = bbox;
        this.__mce_maskSource = source.imageRef;
        this.__mce_editorRender?.();
        this.setDirtyCanvas(true, true);
        return true;
      } catch (error) {
        console.warn("[MaskCanvasEditor] Failed to read connected mask:", error);
        if (!silent) window.alert(`Mask Canvas Editor: ${error.message}`);
        return false;
      }
    };

    nodeType.prototype._mceLoadConnectedInputs = async function (
      { openEditor = true, silent = false } = {},
    ) {
      const imageInput = this.inputs?.find((input) => input.name === "image");
      const maskInput = this.inputs?.find((input) => input.name === "mask");
      const [imageLoaded, maskLoaded] = await Promise.all([
        imageInput?.link != null
          ? this._mceLoadConnectedImage({ openEditor: false, silent: true })
          : Promise.resolve(false),
        maskInput?.link != null
          ? this._mceLoadConnectedMask({ silent: true })
          : Promise.resolve(false),
      ]);

      if (!silent && imageInput?.link != null && !imageLoaded && !this.__mce_img) {
        window.alert(
          "Mask Canvas Editor: the connected IMAGE is generated at runtime. " +
          "Run the workflow once, or connect a LoadImage node.",
        );
      } else if (!silent && maskInput?.link != null && !maskLoaded) {
        window.alert(
          "Mask Canvas Editor: the connected MASK is generated at runtime. " +
          "Its exact bounds require one workflow execution.",
        );
      }

      if (openEditor && (imageLoaded || this.__mce_img)) this._openEditor();
      return { imageLoaded, maskLoaded };
    };

    nodeType.prototype._mceUploadBackground = async function ({ openEditor = true } = {}) {
      const connectedImage = this.inputs?.find((input) => input.name === "image");
      if (connectedImage?.link != null) {
        await this._mceLoadConnectedInputs({ openEditor });
        return;
      }
      const file = await chooseImageFile();
      if (!file) return;

      const loadButton = this.__mce_loadButton;
      const previousLabel = loadButton?.name;
      if (loadButton) loadButton.name = "⏳ Uploading...";
      this.setDirtyCanvas(true, true);

      try {
        const body = new FormData();
        body.append("image", file);
        body.append("type", "input");
        body.append("overwrite", "false");

        const response = await api.fetchApi("/upload/image", {
          method: "POST",
          body,
        });
        if (!response.ok) {
          throw new Error(`Upload failed (${response.status} ${response.statusText})`);
        }

        const result = await response.json();
        const imageRef = {
          filename: result.name || file.name,
          subfolder: result.subfolder || "",
          type: result.type || "input",
        };
        const widgetValue = imageRef.subfolder
          ? `${imageRef.subfolder}/${imageRef.filename}`
          : imageRef.filename;
        const imageWidget = this.widgets?.find((widget) => widget.name === "internal_image");
        if (imageWidget) {
          const values = imageWidget.options?.values;
          if (Array.isArray(values) && !values.includes(widgetValue)) values.push(widgetValue);
          imageWidget.value = widgetValue;
        }

        await this._mceLoadServerImage(imageRef, { openEditor: false });
        await this._mceLoadConnectedMask({ silent: true });
        if (openEditor) this._openEditor();
        if (this.graph) this.graph._version = (this.graph._version || 0) + 1;
      } catch (error) {
        console.error("[MaskCanvasEditor] Failed to load background:", error);
        window.alert(`Mask Canvas Editor: ${error.message}`);
      } finally {
        if (loadButton) loadButton.name = previousLabel || "🖼 Load Background";
        this.setDirtyCanvas(true, true);
      }
    };

    const origOnCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      origOnCreated?.apply(this, arguments);
      this.size = [260, 110];
      this.__mce_state = normalizeState();
      this.__mce_img = null;
      this.__mce_imgW = 0;
      this.__mce_imgH = 0;
      this.__mce_origW = 0;
      this.__mce_origH = 0;
      this.__mce_bboxW = 0;
      this.__mce_bboxH = 0;
      this.__mce_zoom = 1;
      this.__mce_imgSource = null;
      this.__mce_imageGeneration = 0;
      this.__mce_maskBBox = null;
      this.__mce_maskSource = null;
      this.__mce_editorRender = null;

      // Hidden bridge widget for transform_state
      const sw = this.addWidget("text", "transform_state", "{}", () => {}, {});
      sw.hidden = true;
      sw.computeSize = () => [0, -4];
      sw.draw = () => {};
      sw.serializeValue = () => JSON.stringify(normalizeState(this.__mce_state));

      try {
        const v = sw.value;
        if (v && v !== "{}") {
          this.__mce_state = normalizeState(JSON.parse(v));
        }
      } catch (_) {}

      this.__mce_loadButton = this.addWidget("button", "🖼 Load Background", null, () => {
        this._mceUploadBackground({ openEditor: true });
      });

      this.addWidget("button", "🎨 Open Canvas Editor", null, async () => {
        const result = await this._mceLoadConnectedInputs({
          openEditor: true,
          silent: Boolean(this.__mce_img && this.__mce_bboxW),
        });
        if (result.imageLoaded || this.__mce_img) return;
        this._openEditor();
      });

      // ── internal_image combo: load image immediately on selection ──
      const self = this;
      const imgWidget = this.widgets?.find((w) => w.name === "internal_image");
      if (imgWidget) {
        const origCB = imgWidget.callback;
        imgWidget.callback = function (val) {
          origCB?.call(this, val);
          if (!val || val === "None") return;
          return self._mceLoadServerImage(splitImageValue(val)).catch((error) => {
            console.warn("[MaskCanvasEditor] Failed to load internal image:", error);
          });
        };
        // If a value is already set (e.g. restored from workflow JSON), load it now
        if (imgWidget.value && imgWidget.value !== "None") {
          imgWidget.callback(imgWidget.value);
        }
      }

      this.onResize?.(this.size);
    };

    // ── onConfigure (restore state from workflow JSON) ────
    const origConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      origConfigure?.apply(this, arguments);
      const sw = this.widgets?.find((w) => w.name === "transform_state");
      if (sw && sw.value && sw.value !== "{}") {
        try {
          this.__mce_state = normalizeState(JSON.parse(sw.value));
        } catch (_) {}
      }
    };

    // ── onDrawForeground (thumbnail preview on compact node) ──
    const origFg = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function (ctx) {
      origFg?.apply(this, arguments);
      if (this.flags?.collapsed) return;
      if (this.__mce_img && this.__mce_img.complete && this.__mce_img.naturalWidth > 0) {
        const W = this.size[0];
        const H = this.size[1];
        const thumbH = H - 38;
        if (thumbH > 20) {
          ctx.save();
          const r = 4;
          ctx.beginPath();
          ctx.moveTo(r, 20); ctx.lineTo(W - r, 20);
          ctx.quadraticCurveTo(W, 20, W, 20 + r);
          ctx.lineTo(W, 20 + thumbH - r);
          ctx.quadraticCurveTo(W, 20 + thumbH, W - r, 20 + thumbH);
          ctx.lineTo(r, 20 + thumbH);
          ctx.quadraticCurveTo(0, 20 + thumbH, 0, 20 + thumbH - r);
          ctx.lineTo(0, 20 + r);
          ctx.quadraticCurveTo(0, 20, r, 20);
          ctx.closePath();
          ctx.clip();
          ctx.fillStyle = "#11111b";
          ctx.fillRect(0, 20, W, thumbH);
          const scale = Math.min(W / this.__mce_imgW, thumbH / this.__mce_imgH, 1);
          const dw = this.__mce_imgW * scale;
          const dh = this.__mce_imgH * scale;
          ctx.drawImage(this.__mce_img, (W - dw) / 2, 20 + (thumbH - dh) / 2, dw, dh);
          ctx.restore();
        }
      }
    };

    // ── onExecuted: receive preview + coordinate info ──────
    const origExec = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      origExec?.apply(this, arguments);
      const preview = message?.mce_preview?.[0];
      const info = message?.mce_info?.[0];
      if (info) {
        this.__mce_origW = info.orig_w || 0;
        this.__mce_origH = info.orig_h || 0;
        this.__mce_bboxW = info.bbox_w || 0;
        this.__mce_bboxH = info.bbox_h || 0;
      }
      if (!preview) return;
      this._mceLoadServerImage(
        {
          filename: preview.filename,
          subfolder: preview.subfolder || "",
          type: preview.type || "temp",
        },
        {
          originalWidth: info?.orig_w || this.__mce_origW,
          originalHeight: info?.orig_h || this.__mce_origH,
        },
      ).catch((error) => {
        console.warn("[MaskCanvasEditor] Failed to load execution preview:", error);
      });
    };

    // ── Floating Editor Panel ──────────────────────────────
    nodeType.prototype._openEditor = function () {
      if (this.__mce_panel && document.body.contains(this.__mce_panel)) {
        this.__mce_panel.style.zIndex = 10000;
        return;
      }

      const self = this;
      const state = normalizeState(this.__mce_state);

      // ── Panel DOM ──
      const panel = document.createElement("div");
      panel.id = `mce-panel-${this.id}`;
      panel.style.cssText = `
        position:fixed; top:60px; left:60px; z-index:9998;
        background:#1e1e2e; border-radius:12px; overflow:hidden;
        display:flex; flex-direction:column;
        width:min(${PANEL_W}px,90vw); height:min(${PANEL_H}px,85vh);
        box-shadow:0 24px 80px rgba(0,0,0,.6);
        border:1px solid rgba(69,71,90,.3);
        resize:both;
        font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
        color:#cdd6f4;
      `;
      this.__mce_panel = panel;

      // ── Header ──
      const header = document.createElement("div");
      header.style.cssText = `
        display:flex; align-items:center; gap:10px;
        padding:10px 14px; background:#181825;
        border-bottom:1px solid #313244; flex-shrink:0; flex-wrap:wrap;
        cursor:move;
      `;

      const title = document.createElement("span");
      title.textContent = "🎨 Mask Canvas Editor";
      title.style.cssText = "font-weight:700;font-size:15px;color:#cdd6f4;margin-right:8px;";
      header.appendChild(title);

      const loadBgBtn = makeBtn("🖼 Load Background", "#45475a", "#cdd6f4", async () => {
        loadBgBtn.disabled = true;
        await self._mceUploadBackground({ openEditor: false });
        loadBgBtn.disabled = false;
      });
      const flipHBtn = makeBtn(state.flipH ? "↔ H ✓" : "↔ H",
        state.flipH ? "#89b4fa" : "#313244",
        state.flipH ? "#1e1e2e" : "#cdd6f4",
        () => { state.flipH = !state.flipH; updateFlipBtns(); render(); });
      const flipVBtn = makeBtn(state.flipV ? "↕ V ✓" : "↕ V",
        state.flipV ? "#a6e3a1" : "#313244",
        state.flipV ? "#1e1e2e" : "#cdd6f4",
        () => { state.flipV = !state.flipV; updateFlipBtns(); render(); });
      const resetBtn = makeBtn("↺ Reset", "#45475a", "#cdd6f4", () => {
        state.scale = 1; state.rotation = 0;
        state.flipH = false; state.flipV = false;
        state.offsetX = 0; state.offsetY = 0;
        updateFlipBtns(); syncSliders(); updateInfo(); render();
      });
      header.appendChild(loadBgBtn);
      header.appendChild(flipHBtn);
      header.appendChild(flipVBtn);
      header.appendChild(resetBtn);

      const spacer = document.createElement("div");
      spacer.style.flex = "1";
      header.appendChild(spacer);

      const closeBtn = document.createElement("button");
      closeBtn.textContent = "✕";
      closeBtn.style.cssText = `
        padding:4px 10px; border-radius:6px; border:none;
        background:transparent; color:#6c7086; cursor:pointer; font-size:16px;
      `;
      closeBtn.onclick = () => closePanel(false);
      header.appendChild(closeBtn);

      header.onpointerdown = (e) => {
        if (e.target.closest("button")) return;
        e.preventDefault();
        const sx = e.clientX - panel.offsetLeft;
        const sy = e.clientY - panel.offsetTop;
        const onMove = (ev) => {
          panel.style.left = Math.max(0, ev.clientX - sx) + "px";
          panel.style.top = Math.max(0, ev.clientY - sy) + "px";
        };
        document.addEventListener("pointermove", onMove);
        document.addEventListener("pointerup", () => {
          document.removeEventListener("pointermove", onMove);
        }, { once: true });
      };

      // ── Body ──
      const body = document.createElement("div");
      body.style.cssText = "flex:1;min-height:0;display:flex;overflow:hidden;";

      const canvasWrap = document.createElement("div");
      canvasWrap.style.cssText = `
        flex:1; min-width:0; overflow:hidden;
        display:flex; align-items:center; justify-content:center;
        background:#11111b;
      `;
      const canvas = document.createElement("canvas");
      canvas.style.cssText = "cursor:grab;width:100%;height:100%;display:block;touch-action:none;";
      canvasWrap.appendChild(canvas);
      body.appendChild(canvasWrap);
      let logicalW = CANVAS_W;
      let logicalH = CANVAS_H;
      let pixelRatio = 1;

      // ── Sidebar ──
      const sidebar = document.createElement("div");
      sidebar.style.cssText = `
        width:200px; flex-shrink:0; background:#181825;
        border-left:1px solid #313244;
        display:flex; flex-direction:column; padding:14px;
        gap:12px; font-size:13px;
      `;

      function getInfoText() {
        const oW = self.__mce_origW || self.__mce_imgW || 0;
        const oH = self.__mce_origH || self.__mce_imgH || 0;
        const bW = self.__mce_bboxW || 0;
        const bH = self.__mce_bboxH || 0;
        let t = "";
        if (oW && oH) t += `Image: ${oW}×${oH}\n`;
        if (bW && bH) t += `Mask: ${bW}×${bH}\n`;
        else t += "Mask: awaiting first execution\n";
        t += `Display: ${Math.round(logicalW)}×${Math.round(logicalH)}`;
        return t;
      }

      sidebar.innerHTML = `
        <div style="font-weight:600;font-size:14px;border-bottom:1px solid #313244;padding-bottom:8px;">Controls</div>
        <div><label style="display:flex;justify-content:space-between;">Scale <span id="mce-v-scale" style="color:#89b4fa;">${state.scale.toFixed(2)}</span></label>
          <input type="range" id="mce-s-scale" min="0.01" max="10" step="0.001" value="${state.scale}" style="width:100%;accent-color:#89b4fa;"></div>
        <div><label style="display:flex;justify-content:space-between;">Rotation <span id="mce-v-rot" style="color:#a6e3a1;">${state.rotation.toFixed(1)}°</span></label>
          <input type="range" id="mce-s-rot" min="-180" max="180" step="0.1" value="${state.rotation}" style="width:100%;accent-color:#a6e3a1;"></div>
        <div><label style="display:flex;justify-content:space-between;">Offset X <span id="mce-v-ox" style="color:#fab387;">${state.offsetX.toFixed(1)}</span></label>
          <input type="range" id="mce-s-ox" min="-8192" max="8192" step="0.1" value="${state.offsetX}" style="width:100%;accent-color:#fab387;"></div>
        <div><label style="display:flex;justify-content:space-between;">Offset Y <span id="mce-v-oy" style="color:#f9e2af;">${state.offsetY.toFixed(1)}</span></label>
          <input type="range" id="mce-s-oy" min="-8192" max="8192" step="0.1" value="${state.offsetY}" style="width:100%;accent-color:#f9e2af;"></div>
        <pre id="mce-info-box" style="
          background:#11111b; border-radius:6px; padding:8px;
          font-size:11px; line-height:1.5; color:#6c7086;
          margin:0; white-space:pre-wrap;
        ">${getInfoText()}</pre>
        <div style="margin-top:auto;padding-top:10px;border-top:1px solid #313244;color:#6c7086;font-size:11px;line-height:1.5;">
          <div>🖱 <b>Drag</b> to pan</div>
          <div>🖱 <b>Scroll</b> to zoom</div>
          <div>🖱 <b>Shift+Scroll</b> to rotate</div>
          <div>⌨ <b>Arrow</b> 1px · <b>Alt+Arrow</b> 0.1px</div>
          <div>⌨ <b>R</b> to reset</div>
          <div style="margin-top:6px;">Mask window size = actual crop output size.</div>
        </div>
      `;

      body.appendChild(sidebar);

      // ── Footer ──
      const footer = document.createElement("div");
      footer.style.cssText = `
        display:flex; align-items:center; gap:10px;
        padding:10px 14px; background:#181825;
        border-top:1px solid #313244; flex-shrink:0;
      `;
      const statusText = document.createElement("span");
      statusText.style.cssText = "font-size:11px;color:#6c7086;flex:1;";
      statusText.textContent = "Same transform order as backend output";
      footer.appendChild(statusText);
      footer.appendChild(makeBtn("Cancel", "#313244", "#cdd6f4", () => closePanel(false)));
      footer.appendChild(makeBtn("✅ Apply", "#89b4fa", "#1e1e2e", () => closePanel(true)));

      panel.appendChild(header);
      panel.appendChild(body);
      panel.appendChild(footer);
      document.body.appendChild(panel);

      // ── Helper state ──
      self.__mce_zoom = 1; // will be recomputed in render()

      function updateFlipBtns() {
        flipHBtn.textContent = state.flipH ? "↔ H ✓" : "↔ H";
        flipHBtn.style.background = state.flipH ? "#89b4fa" : "#313244";
        flipHBtn.style.color = state.flipH ? "#1e1e2e" : "#cdd6f4";
        flipVBtn.textContent = state.flipV ? "↕ V ✓" : "↕ V";
        flipVBtn.style.background = state.flipV ? "#a6e3a1" : "#313244";
        flipVBtn.style.color = state.flipV ? "#1e1e2e" : "#cdd6f4";
      }

      function updateInfo() {
        setText("mce-v-scale", state.scale.toFixed(2));
        setText("mce-v-rot", state.rotation.toFixed(1) + "°");
        setText("mce-v-ox", state.offsetX.toFixed(1));
        setText("mce-v-oy", state.offsetY.toFixed(1));
        const b = panel.querySelector("#mce-info-box");
        if (b) b.textContent = getInfoText();
      }

      function setText(id, val) {
        const el = panel.querySelector(`#${id}`);
        if (el) el.textContent = val;
      }

      function syncSliders() {
        panel.querySelector("#mce-s-scale").value = state.scale;
        panel.querySelector("#mce-s-rot").value = state.rotation;
        panel.querySelector("#mce-s-ox").value = state.offsetX;
        panel.querySelector("#mce-s-oy").value = state.offsetY;
      }

      // ── Canvas render (unified coordinate system) ─────────
      function render() {
        const ctx = canvas.getContext("2d");
        const W = logicalW, H = logicalH;
        ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.fillStyle = "#11111b";
        ctx.fillRect(0, 0, W, H);

        const cx = W / 2, cy = H / 2;

        // Original image dimensions (in actual image pixel space)
        const origW = self.__mce_origW || self.__mce_imgW || W;
        const origH = self.__mce_origH || self.__mce_imgH || H;
        // Mask bbox dimensions (in actual image pixel space)
        const bboxW = self.__mce_bboxW || Math.max(1, Math.round(origW * 0.35));
        const bboxH = self.__mce_bboxH || Math.max(1, Math.round(origH * 0.35));

        // Zoom-to-fit: show the full image centered in the canvas
        // This is the base zoom — 1 "image pixel" = zoom "canvas pixels"
        const viewW = Math.max(origW, bboxW);
        const viewH = Math.max(origH, bboxH);
        const zoom = Math.max(0.001, Math.min(
          W * 0.85 / Math.max(viewW, 1),
          H * 0.85 / Math.max(viewH, 1),
          5.0
        ));
        self.__mce_zoom = zoom;

        // ── Draw image with transforms ──
        ctx.save();
        applyCanvasTransform(ctx, state, zoom, cx, cy);

        if (self.__mce_img && self.__mce_img.complete && self.__mce_img.naturalWidth > 0) {
          // Draw preview image stretched to original image pixel dimensions
          // (ctx.drawImage handles the stretch)
          ctx.drawImage(self.__mce_img, -origW / 2, -origH / 2, origW, origH);
          // Image edge highlight
          ctx.strokeStyle = "rgba(203,166,247,0.2)";
          ctx.lineWidth = 1 / (zoom * Math.max(state.scale, 0.01));
          ctx.strokeRect(-origW / 2, -origH / 2, origW, origH);
        } else {
          drawGrid(ctx, W / zoom, H / zoom);
        }
        ctx.restore();

        // ── Mask window (canvas pixel space) ──
        const mw = bboxW * zoom;
        const mh = bboxH * zoom;
        const mx = cx - mw / 2;
        const my = cy - mh / 2;

        // Semi-transparent overlay outside mask
        ctx.fillStyle = "rgba(0,0,0,0.55)";
        ctx.fillRect(0, 0, W, my);
        ctx.fillRect(0, my + mh, W, H - (my + mh));
        ctx.fillRect(0, my, mx, mh);
        ctx.fillRect(mx + mw, my, W - (mx + mw), mh);

        // Mask border (dashed)
        ctx.strokeStyle = "#89b4fa";
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 3]);
        ctx.strokeRect(mx, my, mw, mh);
        ctx.setLineDash([]);

        // Corner markers
        ctx.strokeStyle = "#cba6f7";
        ctx.lineWidth = 3;
        const cl = Math.min(16, mw * 0.2, mh * 0.2);
        if (cl >= 6) {
          const corner = (x, y, dx1, dy1, dx2, dy2) => {
            ctx.beginPath(); ctx.moveTo(x + dx1, y + dy1);
            ctx.lineTo(x, y); ctx.lineTo(x + dx2, y + dy2); ctx.stroke();
          };
          corner(mx, my, cl, 0, 0, cl);
          corner(mx + mw, my, -cl, 0, 0, cl);
          corner(mx, my + mh, cl, 0, 0, -cl);
          corner(mx + mw, my + mh, -cl, 0, 0, -cl);
        }

        // Crosshair
        ctx.strokeStyle = "rgba(203,166,247,0.35)";
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        ctx.beginPath(); ctx.moveTo(cx, my); ctx.lineTo(cx, my + mh);
        ctx.moveTo(mx, cy); ctx.lineTo(mx + mw, cy);
        ctx.stroke();
        ctx.setLineDash([]);

        // Info label (bottom-left of mask)
        ctx.fillStyle = "rgba(198,160,246,0.7)";
        ctx.font = "10px sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(
          `Mask:${bboxW}×${bboxH}  S:${state.scale.toFixed(2)}  R:${state.rotation.toFixed(0)}°` +
          (state.flipH ? " H" : "") + (state.flipV ? " V" : ""),
          mx + 4, my + mh + 14
        );

        // Canvas size label (bottom-right)
        const label = `${Math.round(W)} × ${Math.round(H)}`;
        ctx.font = "bold 11px monospace";
        const lw = ctx.measureText(label).width;
        ctx.fillStyle = "rgba(0,0,0,0.45)";
        ctx.fillRect(W - lw - 14, H - 26, lw + 10, 20);
        ctx.fillStyle = "#fff";
        ctx.textAlign = "left";
        ctx.fillText(label, W - lw - 9, H - 11);
        ctx.textAlign = "start";
      }

      function resizeCanvas() {
        const rect = canvasWrap.getBoundingClientRect();
        logicalW = Math.max(1, Math.round(rect.width || CANVAS_W));
        logicalH = Math.max(1, Math.round(rect.height || CANVAS_H));
        pixelRatio = clamp(window.devicePixelRatio || 1, 1, 2);
        const backingW = Math.max(1, Math.round(logicalW * pixelRatio));
        const backingH = Math.max(1, Math.round(logicalH * pixelRatio));
        if (canvas.width !== backingW || canvas.height !== backingH) {
          canvas.width = backingW;
          canvas.height = backingH;
        }
        updateInfo();
        render();
      }

      const resizeObserver = new ResizeObserver(resizeCanvas);

      // ── Slider binding ──
      function bindSlider(slId, valId, key, parseFn, fmtFn) {
        const sl = panel.querySelector(`#${slId}`);
        if (!sl) return;
        sl.addEventListener("input", () => {
          state[key] = parseFn(sl.value);
          const v = panel.querySelector(`#${valId}`);
          if (v) v.textContent = fmtFn(state[key]);
          render();
        });
      }
      bindSlider("mce-s-scale", "mce-v-scale", "scale", parseFloat, (v) => v.toFixed(2));
      bindSlider("mce-s-rot", "mce-v-rot", "rotation", parseFloat, (v) => v.toFixed(1) + "°");
      bindSlider("mce-s-ox", "mce-v-ox", "offsetX", (v) => parseFloat(v) || 0, (v) => v.toFixed(1));
      bindSlider("mce-s-oy", "mce-v-oy", "offsetY", (v) => parseFloat(v) || 0, (v) => v.toFixed(1));

      // ── Canvas pointer drag ──
      let dragging = false, dsx = 0, dsy = 0, dox = 0, doy = 0;

      const onPointerDown = (e) => {
        dragging = true;
        dsx = e.clientX; dsy = e.clientY;
        dox = state.offsetX; doy = state.offsetY;
        canvas.style.cursor = "grabbing";
        canvas.setPointerCapture?.(e.pointerId);
      };

      const onPointerMove = (e) => {
        if (!dragging) return;
        // Offset is defined in output/image pixels and is intentionally not
        // affected by scale, rotation or flip. This matches the backend grid.
        const [dx, dy] = screenDeltaToOffset(
          e.clientX - dsx,
          e.clientY - dsy,
          self.__mce_zoom,
        );
        state.offsetX = roundTo(clamp(dox + dx, -8192, 8192), 2);
        state.offsetY = roundTo(clamp(doy + dy, -8192, 8192), 2);
        syncSliders();
        updateInfo();
        render();
      };

      const onPointerUp = (e) => {
        if (dragging) { dragging = false; canvas.style.cursor = "grab"; }
        if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      };

      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("pointercancel", onPointerUp);

      // ── Canvas wheel ──
      canvas.addEventListener("wheel", (e) => {
        e.preventDefault();
        if (e.shiftKey) {
          const step = e.altKey ? 0.1 : 1;
          state.rotation = roundTo(clamp(
            state.rotation + (e.deltaY > 0 ? -step : step),
            -180,
            180,
          ), 1);
          panel.querySelector("#mce-s-rot").value = state.rotation;
        } else {
          const factor = Math.exp(-e.deltaY * 0.001);
          state.scale = roundTo(clamp(state.scale * factor, 0.01, 10), 4);
          panel.querySelector("#mce-s-scale").value = state.scale;
        }
        updateInfo();
        render();
      }, { passive: false });

      // ── Keyboard ──
      const onKeyDown = (e) => {
        if (!document.body.contains(panel)) {
          document.removeEventListener("keydown", onKeyDown);
          return;
        }
        const isEditingField = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
        if (isEditingField) return;
        if (e.key === "Escape") closePanel(false);
        if (e.key === "Enter" && !e.shiftKey) closePanel(true);
        if (e.key === "r" && !e.ctrlKey && !e.metaKey) resetBtn.onclick();
        const delta = e.altKey ? 0.1 : (e.shiftKey ? 10 : 1);
        const movement = {
          ArrowLeft: [-delta, 0],
          ArrowRight: [delta, 0],
          ArrowUp: [0, -delta],
          ArrowDown: [0, delta],
        }[e.key];
        if (movement) {
          e.preventDefault();
          state.offsetX = roundTo(clamp(state.offsetX + movement[0], -8192, 8192), 2);
          state.offsetY = roundTo(clamp(state.offsetY + movement[1], -8192, 8192), 2);
          syncSliders();
          updateInfo();
          render();
        }
      };
      document.addEventListener("keydown", onKeyDown);

      // ── Close ──
      function closePanel(apply) {
        if (apply) {
          self.__mce_state = normalizeState(state);
          const sw = self.widgets?.find((w) => w.name === "transform_state");
          if (sw) sw.value = JSON.stringify(self.__mce_state);
          if (self.graph) self.graph._version = (self.graph._version || 0) + 1;
          self.setDirtyCanvas(true, true);
        }
        document.removeEventListener("keydown", onKeyDown);
        resizeObserver.disconnect();
        self.__mce_editorRender = null;
        if (panel.parentNode) panel.parentNode.removeChild(panel);
        self.__mce_panel = null;
      }

      // ── Kick off ──
      self.__mce_editorRender = resizeCanvas;
      resizeObserver.observe(canvasWrap);
      resizeCanvas();
    };
  },
});

// ── Utilities ─────────────────────────────────────────────
function makeBtn(label, bg, fg, onClick) {
  const btn = document.createElement("button");
  btn.textContent = label;
  btn.style.cssText = `padding:6px 12px;border-radius:6px;border:1px solid rgba(69,71,90,.4);background:${bg};color:${fg};cursor:pointer;font-size:12px;font-weight:600;`;
  btn.onclick = onClick;
  return btn;
}

function drawGrid(ctx, W, H) {
  const ext = Math.max(W, H) * 2;
  const step = Math.max(32, Math.min(128, Math.min(W, H) / 8));
  for (let y = -ext; y < ext; y += step) {
    for (let x = -ext; x < ext; x += step) {
      ctx.fillStyle = ((Math.floor(x / step) + Math.floor(y / step)) & 1) === 0 ? "#2a2a3a" : "#1e1e2e";
      ctx.fillRect(x, y, step, step);
    }
  }
  ctx.strokeStyle = "rgba(137,180,250,0.12)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = -ext; x <= ext; x += step) { ctx.moveTo(x, -ext); ctx.lineTo(x, ext); }
  for (let y = -ext; y <= ext; y += step) { ctx.moveTo(-ext, y); ctx.lineTo(ext, y); }
  ctx.stroke();
  ctx.strokeStyle = "rgba(137,180,250,0.45)";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(-40, 0); ctx.lineTo(40, 0);
  ctx.moveTo(0, -40); ctx.lineTo(0, 40);
  ctx.stroke();
  ctx.fillStyle = "#89b4fa";
  ctx.beginPath(); ctx.arc(0, 0, 3, 0, Math.PI * 2);
  ctx.fill();
}
