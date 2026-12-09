from __future__ import annotations
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.services.billing import Invoice


class User:
    def __init__(self):
        self.name = "x"

    async def invoices(self) -> list[Invoice]:
        return []

    def _private(self):
        pass
