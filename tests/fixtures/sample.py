"""Sample Python module for parser testing."""

import os
from pathlib import Path


def calculate_sum(a: int, b: int) -> int:
    """Calculate the sum of two numbers."""
    return a + b


async def fetch_data(url: str, timeout: int = 30) -> dict:
    """Fetch data from a URL asynchronously."""
    return {"url": url, "timeout": timeout}


class DataProcessor:
    """Process data records."""

    def __init__(self, name: str):
        self.name = name

    def process(self, records: list) -> list:
        """Process a list of records."""
        return [r for r in records if r]

    def _internal_method(self):
        """Internal method (not exported)."""
        pass
