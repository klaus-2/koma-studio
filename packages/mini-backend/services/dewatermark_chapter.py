from __future__ import annotations

from collections.abc import Sequence
from typing import BinaryIO, overload

from core.cancellation import raise_if_cancelled
from utils.image_codec import MAX_IMAGE_BYTES, ImageDecodeError, RGBImage, decode_rgb


class ChapterSamples(Sequence[RGBImage]):
    def __init__(self, files: Sequence[BinaryIO]) -> None:
        self._files = files

    def __len__(self) -> int:
        return len(self._files)

    @overload
    def __getitem__(self, index: int) -> RGBImage: ...

    @overload
    def __getitem__(self, index: slice) -> ChapterSamples: ...

    def __getitem__(self, index: int | slice) -> RGBImage | ChapterSamples:
        if isinstance(index, slice):
            return ChapterSamples(self._files[index])
        raise_if_cancelled()
        stream = self._files[index]
        stream.seek(0)
        try:
            image = decode_rgb(stream.read(MAX_IMAGE_BYTES + 1))
        except ImageDecodeError as error:
            raise ImageDecodeError(f"Sample {index + 1}: {error}") from error
        if min(image.shape[:2]) < 8:
            raise ImageDecodeError(f"Sample {index + 1} is smaller than 8x8 pixels.")
        return image
