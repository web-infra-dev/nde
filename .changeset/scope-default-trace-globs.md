---
"ndepe": patch
---

fix: scope `@vercel/nft` wildcard glob tracing to workspace, linked package, and `node_modules` roots so `base: "/"` does not scan unreadable or unrelated host directories
