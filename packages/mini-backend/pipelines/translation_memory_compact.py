from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Final

from models.translation.chunking import estimate_tokens
from pipelines.translation_store import TranslationStore

COMPACT_MEMORY_TOKEN_THRESHOLD: Final[int] = 8_000

type SummarizeFn = Callable[[str], Awaitable[str]]


@dataclass
class CompactMemoryManager:
    work_id: str
    chapter_id: str
    store: TranslationStore | None = None
    token_threshold: int = COMPACT_MEMORY_TOKEN_THRESHOLD
    checkpoint_summary: str = ""
    recent_page_summaries: list[str] = field(default_factory=list)

    def load_persisted(self) -> None:
        if self.store is None:
            return
        row = self.store.get_compact_memory(self.work_id, self.chapter_id)
        if row is not None and row.summary.strip():
            self.checkpoint_summary = row.summary.strip()

    def current_tokens(self) -> int:
        combined = self.render_memory_block()
        return estimate_tokens(combined) if combined else 0

    def render_memory_block(self) -> str:
        parts: list[str] = []
        if self.checkpoint_summary.strip():
            parts.append(f"Story checkpoint:\n{self.checkpoint_summary.strip()}")
        if self.recent_page_summaries:
            parts.append("Recent page summaries:\n" + "\n".join(self.recent_page_summaries))
        return "\n\n".join(parts)

    def evict_oldest(self) -> bool:
        if self.recent_page_summaries:
            self.recent_page_summaries.pop(0)
            return True
        if self.checkpoint_summary.strip():
            lines = [ln for ln in self.checkpoint_summary.splitlines() if ln.strip()]
            if len(lines) > 1:
                self.checkpoint_summary = "\n".join(lines[1:])
                return True
            self.checkpoint_summary = ""
            return True
        return False

    async def append_page_summary(
        self,
        page_summary: str,
        *,
        summarizer: SummarizeFn | None = None,
    ) -> bool:
        cleaned = page_summary.strip()
        if not cleaned:
            return False
        self.recent_page_summaries.append(cleaned)
        if self.current_tokens() <= self.token_threshold:
            return False

        full_text = self.render_memory_block()
        if summarizer is not None:
            compacted = (await summarizer(full_text)).strip()
        else:
            lines = [ln.strip() for ln in full_text.splitlines() if ln.strip()]
            keep = max(1, len(lines) // 2)
            compacted = "\n".join(lines[-keep:])

        self.checkpoint_summary = compacted
        self.recent_page_summaries.clear()
        if self.store is not None and compacted:
            self.store.put_compact_memory(
                self.work_id,
                self.chapter_id,
                compacted,
                estimate_tokens(compacted),
            )
        return True


def evict_history_on_context_error(
    history: Sequence[tuple[str, str]],
) -> list[tuple[str, str]]:
    if len(history) <= 1:
        return []
    return list(history[1:])
