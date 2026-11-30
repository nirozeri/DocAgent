"""Utility functions for data processing."""

from typing import List, Dict


def transform_data(records: List[Dict]) -> List[Dict]:
    """Transform a list of records by normalizing keys."""
    return [{k.lower(): v for k, v in r.items()} for r in records]


def filter_active(records: List[Dict]) -> List[Dict]:
    """Filter records to only active ones."""
    return [r for r in records if r.get("active", False)]


class DataPipeline:
    """Pipeline for processing data in stages."""

    def __init__(self, name: str):
        self.name = name
        self.stages: List[str] = []

    def add_stage(self, stage: str) -> None:
        """Add a processing stage to the pipeline."""
        self.stages.append(stage)

    def execute(self, data: List[Dict]) -> List[Dict]:
        """Execute all stages on the input data."""
        return data
