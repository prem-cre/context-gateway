---
name: answer-from-a-complete-package
description: When get_context says the package is complete, answer from it; never re-ask get_context in other words.
applies_when: any question get_context has answered with advice.action = answer
tools: get_context
---
Read the package once and answer, citing [n]. A rephrased get_context returns the same records. Each further call costs tokens and adds nothing.
