---
name: codebase-design
description: "Design a module interface or refactor to hide complexity from callers."
---

- What must a caller know to use this correctly? Keep that surface small and put complexity behind it.
- If the module disappeared, would complexity vanish or spread to its callers? Delete pass-throughs; keep modules that concentrate behavior.
- Can tests verify the behavior through the same interface callers use? Use that as a check on the design. Introduce a new seam only for a real need.
