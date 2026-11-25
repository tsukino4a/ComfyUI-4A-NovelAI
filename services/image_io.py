from __future__ import annotations

import io
import math
import tempfile
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageOps

from .core import NovelAIError


PRECISE_REFERENCE_SIZES = ((1024, 1536), (1536, 1024), (1472, 1472))
# NovelAI V5 uses aspect-ratio buckets and center cropping for reference images.
_V5_REFERENCE_PORTRAIT_SIZES = (
    (256, 4096), (256, 4032), (256, 3968), (256, 3904), (256, 3840),
    (256, 3776), (256, 3712), (256, 3648), (256, 3584), (256, 3520),
    (256, 3456), (256, 3392), (256, 3328), (320, 3264), (320, 3200),
    (320, 3136), (320, 3072), (320, 3008), (320, 2944), (320, 2880),
    (320, 2816), (320, 2752), (384, 2688), (384, 2624), (384, 2560),
    (384, 2496), (384, 2432), (384, 2368), (448, 2304), (448, 2240),
    (448, 2176), (448, 2112), (512, 2048), (512, 1984), (512, 1920),
    (512, 1856), (576, 1792), (576, 1728), (576, 1664), (640, 1600),
    (640, 1536), (704, 1472), (704, 1408), (768, 1344), (768, 1280),
    (832, 1216), (896, 1152), (960, 1088),
)
V5_REFERENCE_SIZES = (
    *_V5_REFERENCE_PORTRAIT_SIZES,
    (1024, 1024),
    *((height, width) for width, height in reversed(_V5_REFERENCE_PORTRAIT_SIZES)),
)


def _numpy(value: Any) -> np.ndarray:
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "cpu"):
        value = value.cpu()
    if hasattr(value, "numpy"):
        value = value.numpy()
    return np.asarray(value)


def _image_array(value: Any) -> np.ndarray:
    array = _numpy(value)
    if array.ndim == 4:
        if array.shape[0] < 1:
            raise NovelAIError("IMAGE 批次为空。")
        array = array[0]
    if array.ndim != 3 or array.shape[2] < 3:
        raise NovelAIError("IMAGE 必须是 ComfyUI 的 RGB/RGBA 图像。")
    return np.asarray(np.clip(array[..., :3], 0.0, 1.0), dtype=np.float32)


def image_dimensions(value: Any) -> tuple[int, int]:
    array = _image_array(value)
    return int(array.shape[1]), int(array.shape[0])


MASK_PAINT_THRESHOLD = 0.5
MASK_MIN_PAINTED_PIXELS = 16


def mask_has_content(value: Any) -> bool:
    if value is None:
        return False
    # Ignore Load Image alpha LSB fringe and one- or two-pixel clicks.
    painted = int(np.count_nonzero(_mask_array(value) > MASK_PAINT_THRESHOLD))
    return painted >= MASK_MIN_PAINTED_PIXELS


def _mask_array(value: Any) -> np.ndarray:
    array = _numpy(value)
    if array.ndim == 3:
        if array.shape[-1] in {1, 3, 4}:
            array = array[..., 0]
        else:
            if array.shape[0] < 1:
                raise NovelAIError("MASK 批次为空。")
            array = array[0]
    if array.ndim != 2:
        raise NovelAIError("MASK 必须是 ComfyUI 的单通道遮罩。")
    return np.asarray(np.clip(array, 0.0, 1.0), dtype=np.float32)


def tensor_to_png(
    value: Any,
    *,
    width: int | None = None,
    height: int | None = None,
    mask: bool = False,
) -> bytes:
    if mask:
        array = np.clip(_mask_array(value) * 255.0, 0.0, 255.0).astype(np.uint8)
        image = Image.fromarray(array, mode="L")
        if width is not None and height is not None:
            target = (int(width), int(height))
            latent = (
                max(1, int(np.ceil(target[0] / 64.0) * 8)),
                max(1, int(np.ceil(target[1] / 64.0) * 8)),
            )
            image = image.resize(latent, Image.Resampling.NEAREST)
            image = image.resize(target, Image.Resampling.NEAREST)
        intensity = np.asarray(image, dtype=np.uint8)
        alpha = np.where(intensity > 0, 255, 0).astype(np.uint8)
        rgba = np.dstack((intensity, intensity, intensity, alpha))
        image = Image.fromarray(rgba, mode="RGBA")
        resampling = Image.Resampling.NEAREST
    else:
        array = np.rint(_image_array(value) * 255.0).astype(np.uint8)
        image = Image.fromarray(array, mode="RGB")
        resampling = Image.Resampling.LANCZOS
    if width is not None and height is not None and image.size != (width, height):
        image = image.resize((int(width), int(height)), resampling)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def prepare_precise_reference_png(value: Any, *, is_v5: bool = False) -> bytes:
    array = np.rint(_image_array(value) * 255.0).astype(np.uint8)
    source = Image.fromarray(array, mode="RGB")
    return _prepare_precise_source(source, is_v5=is_v5)


def prepare_precise_reference_png_bytes(value: bytes, *, is_v5: bool = False) -> bytes:
    try:
        with Image.open(io.BytesIO(value)) as image:
            source = image.convert("RGB")
            return _prepare_precise_source(source, is_v5=is_v5)
    except Exception as exc:
        raise NovelAIError("无法解码 Precise Reference 图片。") from exc


def _prepare_precise_source(source: Image.Image, *, is_v5: bool) -> bytes:
    if is_v5:
        source_ratio = math.log(source.width / source.height)
        target = min(
            V5_REFERENCE_SIZES,
            key=lambda size: abs(math.log(size[0] / size[1]) - source_ratio),
        )
        canvas = ImageOps.fit(source, target, Image.Resampling.LANCZOS)
    else:
        canvas = _pad_precise_reference(source)
    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG")
    return buffer.getvalue()


def _pad_precise_reference(source: Image.Image) -> Image.Image:
    source_ratio = source.width / source.height
    target_width, target_height = min(
        PRECISE_REFERENCE_SIZES,
        key=lambda size: abs(size[0] / size[1] - source_ratio),
    )
    scale = min(target_width / source.width, target_height / source.height)
    resized = source.resize(
        (
            max(1, round(source.width * scale)),
            max(1, round(source.height * scale)),
        ),
        Image.Resampling.LANCZOS,
    )
    canvas = Image.new("RGB", (target_width, target_height), "black")
    canvas.paste(
        resized,
        ((target_width - resized.width) // 2, (target_height - resized.height) // 2),
    )
    return canvas


@dataclass(frozen=True)
class ImageResult:
    filename: str
    # Keep the legacy field name/order so existing callers can still construct
    # ImageResult(filename, png, pixels). `content` is the format-neutral view.
    png: bytes
    pixels: np.ndarray
    image_format: str = "png"

    @property
    def content(self) -> bytes:
        return self.png


def detect_image_format(content: bytes) -> str | None:
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if (
        len(content) >= 12
        and content[:4] == b"RIFF"
        and content[8:12] == b"WEBP"
    ):
        return "webp"
    return None


def _decode_image(name: str, content: bytes) -> ImageResult:
    detected_format = detect_image_format(content)
    if detected_format is None:
        raise NovelAIError("NovelAI 返回了非 PNG/WebP 图片。")
    try:
        with Image.open(io.BytesIO(content)) as image:
            image_format = str(image.format or "").lower()
            if image_format != detected_format:
                raise NovelAIError("NovelAI 返回的图片格式与文件内容不一致。")
            rgb = image.convert("RGB")
            pixels = np.asarray(rgb, dtype=np.float32) / 255.0
    except NovelAIError:
        raise
    except Exception as exc:
        raise NovelAIError("无法解码 NovelAI 返回的 PNG/WebP 图片。") from exc
    original_name = Path(name).name
    extension = f".{detected_format}"
    if not original_name:
        original_name = f"image{extension}"
    elif Path(original_name).suffix.lower() != extension:
        original_name = f"{Path(original_name).stem or 'image'}{extension}"
    return ImageResult(
        filename=original_name,
        png=bytes(content),
        pixels=np.ascontiguousarray(pixels),
        image_format=detected_format,
    )


def parse_image_response(content: bytes) -> list[ImageResult]:
    if not content:
        raise NovelAIError("NovelAI 返回了空响应。")
    stream = io.BytesIO(content)
    if zipfile.is_zipfile(stream):
        try:
            with zipfile.ZipFile(stream) as archive:
                names = sorted(
                    name
                    for name in archive.namelist()
                    if not name.endswith("/")
                    and Path(name).suffix.lower() in {".png", ".webp"}
                )
                if not names:
                    raise NovelAIError("NovelAI ZIP 响应中没有 PNG/WebP 图片。")
                return [_decode_image(name, archive.read(name)) for name in names]
        except zipfile.BadZipFile as exc:
            raise NovelAIError("NovelAI 返回了损坏的 ZIP 响应。") from exc
    return [_decode_image("image", content)]


def results_to_tensor(results: list[ImageResult]):
    if not results:
        raise NovelAIError("没有可输出的 NovelAI 图片。")
    shapes = {result.pixels.shape for result in results}
    if len(shapes) != 1:
        raise NovelAIError("NovelAI 返回图片尺寸不一致，无法组成 IMAGE 批次。")
    try:
        import torch
    except ImportError as exc:
        raise NovelAIError("当前 ComfyUI 环境缺少 torch。") from exc
    return torch.from_numpy(np.stack([item.pixels for item in results], axis=0))


def save_original_previews(
    results: list[ImageResult],
    *,
    temp_root: Path | str | None = None,
) -> list[dict[str, str]]:
    if temp_root is None:
        try:
            import folder_paths

            temp_root = Path(folder_paths.get_temp_directory())
        except (ImportError, AttributeError):
            temp_root = Path(tempfile.gettempdir())
    root = Path(temp_root)
    subfolder = "novelai_4a"
    target_directory = root / subfolder
    target_directory.mkdir(parents=True, exist_ok=True)
    descriptors = []
    for index, result in enumerate(results):
        filename = (
            f"novelai_{uuid.uuid4().hex}_{index:02d}.{result.image_format}"
        )
        target = target_directory / filename
        target.write_bytes(result.content)
        descriptors.append(
            {"filename": filename, "subfolder": subfolder, "type": "temp"}
        )
    return descriptors
