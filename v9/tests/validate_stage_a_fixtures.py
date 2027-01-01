#!/usr/bin/env python3
"""Cross-checks Stage A validation fixtures against Phase 1 schema rules (stdlib only)."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

V9_ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    fixtures = json.loads((V9_ROOT / "tests/validation_fixtures.json").read_text(encoding="utf-8"))
    schema = json.loads((V9_ROOT / "schemas/analysis_v9.schema.json").read_text(encoding="utf-8"))
    types_src = (V9_ROOT / "validation/types.ts").read_text(encoding="utf-8")

    # Verify errorRecord schema properties match toAnalysisErrorRecords contract
    err_def = schema["$defs"]["errorRecord"]
    assert set(err_def["required"]) == {"code", "message", "ply"}, err_def
    assert err_def.get("additionalProperties") is False, err_def

    # Extract all declared ValidationErrorCode literals from types.ts
    declared_codes = set(re.findall(r"\|\s*'([A-Z0-9_]+)'", types_src))
    assert len(declared_codes) >= 25, f"Too few codes: {len(declared_codes)}"

    checked = 0
    for section in ("fenCases", "pgnCases"):
        for tc in fixtures[section]:
            checked += 1
            code = tc.get("expectedErrorCode")
            if code is not None:
                assert code in declared_codes, f"{tc['id']} uses undeclared error code: {code}"

    print(f"STAGE_A_FIXTURES_SCHEMA_OK: checked={checked} declared_codes={len(declared_codes)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
