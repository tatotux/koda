---
name: implement
description: Implement an accepted ticket in a small, testable patch.
---

Follow existing conventions. Add a regression test that would fail before the fix. Preserve unrelated behavior and tests. Return complete changed files only. Never edit credentials, CI, hooks or deployment policy.
