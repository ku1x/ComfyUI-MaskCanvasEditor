"""
Mask Canvas Editor Node
A graphical ComfyUI node with a responsive floating canvas editor.
Load a background directly from the node, then position it behind a mask region
with drag, scroll, precise sliders, keyboard nudging, rotation, and flip controls.

The input image is saved as a preview so the frontend canvas shows the actual
image as the background rather than a placeholder grid.
"""

import torch
import torch.nn.functional as F
import math
import json
import os
import numpy as np
from PIL import Image
import folder_paths


class MaskCanvasEditor:

    @classmethod
    def INPUT_TYPES(cls):
        input_dir = folder_paths.get_input_directory()
        files = []
        if os.path.isdir(input_dir):
            files = sorted([
                f for f in os.listdir(input_dir)
                if os.path.isfile(os.path.join(input_dir, f))
                and f.lower().endswith(('.png', '.jpg', '.jpeg', '.webp', '.bmp'))
            ])
        return {
            "required": {
                "mask": ("MASK",),
            },
            "optional": {
                "image": ("IMAGE",),
                "internal_image": (["None", *files], {
                    "default": "None",
                    "image_upload": True,
                }),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
                "transform_state": ("STRING", {"default": "{}"}),
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("cropped_image", "cropped_mask")
    FUNCTION = "process"
    CATEGORY = "Mask/CanvasEditor"
    OUTPUT_NODE = False
    DESCRIPTION = (
        "Load a background without queueing, then position it behind the mask "
        "in a precise floating canvas editor with pan, zoom, rotation, and flip controls."
    )

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        state = kwargs.get("transform_state", "{}")
        internal = kwargs.get("internal_image", "None")
        return f"{state}|{internal}"

    @staticmethod
    def _get_bbox(mask: torch.Tensor):
        rows = torch.any(mask > 0.5, dim=1)
        cols = torch.any(mask > 0.5, dim=0)
        if rows.any() and cols.any():
            row_indices = torch.where(rows)[0]
            col_indices = torch.where(cols)[0]
            y_min = row_indices[0].item()
            y_max = row_indices[-1].item() + 1
            x_min = col_indices[0].item()
            x_max = col_indices[-1].item() + 1
        else:
            y_min, y_max = 0, mask.shape[0]
            x_min, x_max = 0, mask.shape[1]
        return y_min, y_max, x_min, x_max

    @staticmethod
    def _build_sampling_grid(
        bbox_h: int, bbox_w: int,
        img_h: int, img_w: int,
        y_min: int, y_max: int, x_min: int, x_max: int,
        scale: float, rotation: float,
        flip_h: bool, flip_v: bool,
        offset_x: float, offset_y: float,
        device: torch.device,
    ):
        # Use pixel centers, not pixel edges, as the rotation/scale origin.
        # This removes the half-pixel drift that appears with even dimensions.
        bbox_cy = (y_min + y_max - 1) / 2.0
        bbox_cx = (x_min + x_max - 1) / 2.0
        img_cy = (img_h - 1) / 2.0
        img_cx = (img_w - 1) / 2.0

        theta_rad = math.radians(rotation)
        cos_t = math.cos(theta_rad)
        sin_t = math.sin(theta_rad)

        fh = -1.0 if flip_h else 1.0
        fv = -1.0 if flip_v else 1.0

        oy, ox = torch.meshgrid(
            torch.arange(bbox_h, dtype=torch.float32, device=device),
            torch.arange(bbox_w, dtype=torch.float32, device=device),
            indexing="ij",
        )

        ox_abs = ox + x_min
        oy_abs = oy + y_min

        rx = ox_abs - bbox_cx
        ry = oy_abs - bbox_cy

        rx_t = rx - offset_x
        ry_t = ry - offset_y

        rx_r = rx_t * cos_t + ry_t * sin_t
        ry_r = -rx_t * sin_t + ry_t * cos_t

        rx_s = rx_r / max(scale, 0.001)
        ry_s = ry_r / max(scale, 0.001)

        rx_f = rx_s * fh
        ry_f = ry_s * fv

        ix = rx_f + img_cx
        iy = ry_f + img_cy

        gx = (ix / max(img_w - 1, 1)) * 2.0 - 1.0
        gy = (iy / max(img_h - 1, 1)) * 2.0 - 1.0

        return torch.stack([gx, gy], dim=-1).unsqueeze(0)

    @staticmethod
    def _save_preview(image: torch.Tensor, unique_id: str) -> tuple:
        """
        Save a downsampled copy of the input image to ComfyUI's temp directory.
        Returns (filename, orig_h, orig_w) where orig_h/w are the original
        image dimensions (pre-downscale).
        """
        img_np = image[0].cpu().numpy()
        h, w = img_np.shape[:2]

        max_size = 2048
        if max(h, w) > max_size:
            ratio = max_size / max(h, w)
            new_w = max(1, int(w * ratio))
            new_h = max(1, int(h * ratio))
            img_pil = Image.fromarray((img_np * 255).clip(0, 255).astype(np.uint8))
            img_pil = img_pil.resize((new_w, new_h), Image.LANCZOS)
        else:
            img_pil = Image.fromarray((img_np * 255).clip(0, 255).astype(np.uint8))

        filename = f"mce_bg_{unique_id}.png"
        filepath = os.path.join(folder_paths.get_temp_directory(), filename)
        img_pil.save(filepath, compress_level=1)
        return filename, h, w

    @staticmethod
    def _load_image_from_file(filepath: str) -> torch.Tensor:
        """Load an image file and return as a CHW tensor [1, H, W, C] in 0-1 range."""
        from PIL import Image
        import numpy as np
        pil_img = Image.open(filepath).convert("RGB")
        img_np = np.array(pil_img).astype(np.float32) / 255.0
        return torch.from_numpy(img_np).unsqueeze(0)

    def process(
        self,
        mask: torch.Tensor,
        image: torch.Tensor = None,
        transform_state: str = "{}",
        unique_id: str = "0",
        internal_image: str = "None",
    ):
        # If no external image connected, load from internal_image combo
        if image is None:
            if internal_image and internal_image != "None":
                img_path = folder_paths.get_annotated_filepath(internal_image)
                image = self._load_image_from_file(img_path)
                image = image.to(mask.device)
            else:
                raise ValueError(
                    "No image provided. Either connect an IMAGE input "
                    "or select a file from the 'internal_image' combo."
                )

        try:
            state = json.loads(transform_state) if transform_state else {}
        except (TypeError, json.JSONDecodeError) as exc:
            raise ValueError("transform_state must be valid JSON") from exc
        if not isinstance(state, dict):
            raise ValueError("transform_state must contain a JSON object")

        def finite_number(key: str, default: float, minimum: float, maximum: float) -> float:
            try:
                value = float(state.get(key, default))
            except (TypeError, ValueError):
                value = default
            if not math.isfinite(value):
                value = default
            return max(minimum, min(maximum, value))

        scale = finite_number("scale", 1.0, 0.01, 10.0)
        rotation = finite_number("rotation", 0.0, -180.0, 180.0)
        flip_h = bool(state.get("flipH", False))
        flip_v = bool(state.get("flipV", False))
        offset_x = finite_number("offsetX", 0.0, -8192.0, 8192.0)
        offset_y = finite_number("offsetY", 0.0, -8192.0, 8192.0)

        preview_filename, orig_h, orig_w = self._save_preview(image, unique_id)

        batch_size = mask.shape[0]
        device = image.device

        cropped_images = []
        cropped_masks = []

        # Track info from first batch item for frontend metadata
        ui_info = {}

        for b in range(batch_size):
            m = mask[b]
            img = image[b]

            img_h, img_w = img.shape[0], img.shape[1]

            y_min, y_max, x_min, x_max = self._get_bbox(m)
            bbox_h = y_max - y_min
            bbox_w = x_max - x_min

            # Store bbox info from first iteration
            if b == 0:
                ui_info = {
                    "orig_h": orig_h,
                    "orig_w": orig_w,
                    "bbox_h": bbox_h,
                    "bbox_w": bbox_w,
                }

            m_cropped = m[y_min:y_max, x_min:x_max]

            grid = self._build_sampling_grid(
                bbox_h=bbox_h, bbox_w=bbox_w,
                img_h=img_h, img_w=img_w,
                y_min=y_min, y_max=y_max, x_min=x_min, x_max=x_max,
                scale=scale, rotation=rotation,
                flip_h=flip_h, flip_v=flip_v,
                offset_x=offset_x, offset_y=offset_y,
                device=device,
            )

            img_input = img.permute(2, 0, 1).unsqueeze(0)

            sampled = F.grid_sample(
                img_input, grid,
                mode="bilinear", padding_mode="zeros", align_corners=True,
            )

            sampled = sampled.squeeze(0).permute(1, 2, 0)

            cropped_images.append(sampled)
            cropped_masks.append(m_cropped)

        return {
            "ui": {
                "mce_preview": [{
                    "filename": preview_filename,
                    "subfolder": "",
                    "type": "temp",
                }],
                "mce_info": [ui_info],
            },
            "result": (
                torch.stack(cropped_images, dim=0),
                torch.stack(cropped_masks, dim=0),
            ),
        }


NODE_CLASS_MAPPINGS = {
    "MaskCanvasEditor": MaskCanvasEditor,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MaskCanvasEditor": "Mask Canvas Editor",
}
