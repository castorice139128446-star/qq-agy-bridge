import sys
from pathlib import Path
from PIL import Image, ImageOps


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
            image = image.convert("RGB")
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
                frame = original.convert("RGBA")
                bg = Image.new("RGB", frame.size, (255, 255, 255))
                bg.paste(frame, mask=frame.split()[3])
                if max(bg.size) > 1024:
                    bg.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                target = prefix.with_name(f"{prefix.name}-{out_idx}.png")
                with target.open("xb") as output:
                    bg.save(output, format="PNG")
                written += 1
            print(written)
            return
        if height <= 2000 or height <= width * 2.5:
            print(0)
            return
        count = min(4, max(2, (height + 1799) // 1800))
        for index in range(count):
            top = max(0, index * height // count - 40)
            bottom = min(height, (index + 1) * height // count + 40)
            target = prefix.with_name(f"{prefix.name}-{index + 1}.png")
            with target.open("xb") as output:
                image.crop((0, top, width, bottom)).convert("RGB").save(output, format="PNG")
        print(count)


if __name__ == "__main__":
    main()
