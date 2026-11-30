#!/bin/bash
# Switch the site back to the real Elysium chain after a rehearsal.
cd "$(dirname "$0")/.." && rm -f rehearsal.js && echo "Rehearsal off: the site reads the real chain again. You can close the anvil tab (Ctrl+C)."
