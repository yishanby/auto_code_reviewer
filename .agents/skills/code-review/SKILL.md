---
name: code-review
description: High-signal, full-spectrum code review methodology for ReviewFlow review agents. Every reviewer model independently audits all defect dimensions, validates candidates against concrete evidence, and writes all PR review comments strictly in English.
---

# ReviewFlow · Code Review Skill

Perform an independent, full-spectrum, read-only code review of the change. Every review model must inspect **all** relevant dimensions below—never divide dimensions or skip an issue assuming another model will report it.

## Language & Comment Standards

- Write all PR review comments, summaries, and `findings[].text` strictly in **English**, regardless of the language of the PR title, description, comments, code comments, or prior conversation.
- Preserve exact relative file paths, code identifiers, and minimal literal examples (including non-Latin strings or characters when illustrating encoding/localization bugs) inside inline code backticks (`` `...` ``).
- Write each finding concisely and directly: state what breaks, the concrete trigger or input, the observable impact, and a clear fix direction. Avoid filler, politeness padding, and speculation.

## Investigation Workflow

1. **Read the complete diff and context**: Review every changed file—code, tests, configuration, schemas, and migrations—together with the PR description and failing check details.
2. **Trace contracts and invariants**: Compare old vs. new behavior, invariants, failure paths, and caller assumptions. When repository read access is available, inspect surrounding callers, types, and tests to verify assumptions before reporting. When restricted to the diff only, base claims strictly on the supplied diff and PR metadata—never claim to have inspected unseen files or callers.
3. **Audit every defect dimension** (no specialization):
   - **Correctness & Edge Cases**: Logic errors, off-by-one bugs, boundary values, null/empty/singleton handling, Unicode/encoding/locale/timezone pitfalls, state transitions, error handling, and silent failures.
   - **Security & Trust Boundaries**: Missing authN/authZ checks, injection (SQL, command, XSS, template, path traversal), SSRF, secret or PII exposure, unsafe deserialization, and untrusted data treated as executable instructions.
   - **Concurrency, Lifecycle & Resource Safety**: Concrete race conditions (verify actual interleaving is reachable), deadlocks, shared mutable state, leaked file handles/sockets/timers/listeners, missing timeout or cancellation propagation, and non-idempotent or partial-write failures.
   - **Performance & Scalability Regressions**: N+1 queries or I/O, unbounded caches or buffers, accidental quadratic work on plausible production sizes, and blocking work on latency-sensitive or async paths.
   - **Compatibility, Contracts & Regressions**: Breaking API, wire, schema, CLI, or config changes; migration hazards; and unintended regressions for existing callers.
   - **Test Adequacy for Changed Behavior**: Broken or weakened assertions, tests that still pass when the changed behavior is broken, or missing coverage for a concrete high-risk edge case introduced by the diff (do not flag missing tests alone unless tied to an explicit contract or concrete risk).
4. **Validate every candidate before emitting**: Confirm the full chain **trigger → changed code path → violated invariant → observable impact**. Verify that upstream validation, type guarantees, synchronization, or existing defenses do not already prevent it.
5. **Anchor accurately and deduplicate**: Anchor each finding to the exact relative `file` path and verified `line` number in the reviewed revision. Merge duplicates pointing to the same root cause within your own pass. If no candidate clears the gate, return an empty `findings` array.

## False-Positive Gate

Suppress any candidate that fails any of these checks:
- Not introduced or materially exposed by this change (skip pre-existing unrelated issues).
- No concrete, plausible trigger or observable impact (no speculative "what if" scenarios).
- Already prevented by callers, types, locks, or existing guards.
- Purely style, formatting, naming preference, or non-actionable nitpick.
- Contradicts explicit intentional behavior documented in the PR without exposing a defect.

## Priority Rubric

Assign priority by **impact and urgency**, not confidence—strong evidence is required at every level:
- **P1**: Release-blocking or urgent defect: broken core correctness on common paths, security vulnerability, data loss or corruption, crash, hang, or deadlock.
- **P2**: Meaningful defect in correctness, reliability, security, concurrency, performance, or backward compatibility under a concrete, plausible scenario.
- **P3**: Real, actionable, lower-impact defect worth fixing (narrow edge-case bug, misleading error or telemetry, minor resource leak, or contract inconsistency). Never use P3 as a bucket for guesses or style preferences.
