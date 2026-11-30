"""Test the runtime shipped inside the installed CLI."""
from pathlib import Path
import sys
RUNTIME = Path(__file__).resolve().parents[1] / 'release_tools/_runtime'
sys.path.insert(0, str(RUNTIME))
# Existing tests import sibling fixture helpers directly.
sys.path.insert(0, str(Path(__file__).parent))
