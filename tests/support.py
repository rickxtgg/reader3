import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch


def load_test_server():
    """Import the application with a disposable working directory for first-run files."""
    project = Path(__file__).resolve().parents[1]
    original = Path.cwd()
    with TemporaryDirectory() as directory, patch.object(sys, "path", [str(project), *sys.path]):
        try:
            os.chdir(directory)
            import server
            return server
        finally:
            os.chdir(original)
