import sys
from pathlib import Path
from PIL import Image, ImageOps


def sample_alpha_stats(rgba):
    alpha = rgba.getchannel("A")
    lo, _ = alpha.getextrema()
    if lo >= 250:
        return 0.0, 128.0
    sample = rgba.copy()
    sample.thumbnail((128, 128), Image.Resampling.NEAREST)
    pixels = list(sample.getdata())
    total = len(pixels) or 1
    transparent = 0
    lum_sum = 0.0
    vis_count = 0
    for r, g, b, a in pixels:
        if a < 240:
            transparent += 1
        if a >= 40:
            lum_sum += 0.299 * r + 0.587 * g + 0.114 * b
            vis_count += 1
    avg_lum = (lum_sum / vis_count) if vis_count else 128.0
    return transparent / total, avg_lum


def composite_alpha(frame):
    rgba = frame.convert("RGBA")
    transparent_ratio, avg_lum = sample_alpha_stats(rgba)
    if transparent_ratio == 0.0:
        return rgba.convert("RGB")
    bg_color = (48, 52, 60) if avg_lum >= 200.0 else (235, 237, 240)
    bg = Image.new("RGB", rgba.size, bg_color)
    bg.paste(rgba, mask=rgba.getchannel("A"))
    return bg


def main():
    source = Path(sys.argv[1])
    prefix = Path(sys.argv[2])
    Image.MAX_IMAGE_PIXELS = 16_000_000
    with Image.open(source) as original:
        conversion = sys.argv[3] if len(sys.argv) == 4 else ""
        if original.width * original.height > Image.MAX_IMAGE_PIXELS:
            if conversion:
                raise ValueError("image dimensions exceed the conversion limit")
            print(0)
            return
        image = ImageOps.exif_transpose(original)
        width, height = image.size
        if conversion == "--jpeg":
            image = composite_alpha(image) if ("A" in image.getbands() or "transparency" in image.info) else image.convert("RGB")
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            if sys.argv[2] == "-":
                image.save(sys.stdout.buffer, format="JPEG", quality=90, optimize=True)
            else:
                with prefix.open("xb") as output:
                    image.save(output, format="JPEG", quality=90, optimize=True)
            return
        if conversion == "--png":
            mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
            with prefix.open("xb") as output:
                image.convert(mode).save(output, format="PNG")
            return
        n_frames = getattr(original, "n_frames", 1)
        if n_frames > 1:
            if n_frames <= 4:
                indices = list(range(n_frames))
            else:
                raw = [0, int((n_frames - 1) * 0.33), int((n_frames - 1) * 0.66), n_frames - 1]
                indices = []
                for idx in raw:
                    if idx not in indices:
                        indices.append(idx)
            written = 0
            for out_idx, frame_idx in enumerate(indices, start=1):
                original.seek(frame_idx)
                bg = composite_alpha(original)
                if max(bg.size) > 1024:
                    bg.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                target = prefix.with_name(f"{prefix.name}-{out_idx}.png")
                with target.open("xb") as output:
                    bg.save(output, format="PNG")
                written += 1
            print(written)
            return
        if height <= 2000 or height <= width * 2.5:
            if "A" in image.getbands() or "transparency" in image.info:
                rgba = image.convert("RGBA")
                transparent_ratio, avg_lum = sample_alpha_stats(rgba)
                if transparent_ratio >= 0.15 and avg_lum >= 200.0:
                    bg = Image.new("RGB", rgba.size, (48, 52, 60))
                    bg.paste(rgba, mask=rgba.getchannel("A"))
                    if max(bg.size) > 1024:
                        bg.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                    target = prefix.with_name(f"{prefix.name}-1.png")
                    with target.open("xb") as output:
                        bg.save(output, format="PNG")
                    print(1)
                    return
            print(0)
            return
        has_alpha = "A" in image.getbands() or "transparency" in image.info
        count = min(4, max(2, (height + 1799) // 1800))
        for index in range(count):
            top = max(0, index * height // count - 40)
            bottom = min(height, (index + 1) * height // count + 40)
            target = prefix.with_name(f"{prefix.name}-{index + 1}.png")
            crop = image.crop((0, top, width, bottom))
            tile = composite_alpha(crop) if has_alpha else crop.convert("RGB")
            with target.open("xb") as output:
                tile.save(output, format="PNG")
        print(count)


if __name__ == "__main__":
    main()
