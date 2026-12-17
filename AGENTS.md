# ZoomTime instructions

Read `docs/ARCHITECTURE.md`, `docs/ITERATIVE_GUIDE.md`, and `HANDOFF.md` before changing the project.
For a concise, tool-agnostic starting point and the current open investigations, also read `docs/AGENT_HANDOFF.md`.

- User revision2026-10-17 authorizes one private group of 2–5 named members, one active call, targeted invitations and mesh WebRTC. Preserve two-person behavior in the same engine. The signaling host may leave media while its app stays open; host shutdown/sleep still ends the group. See docs/superpowers/specs/2026-10-17-group-calling-design.md. Apple Silicon (arm64) only, macOS 14+, Electron/TypeScript/plain HTML/CSS. Intel/Rosetta support was retired; preserve historical releases/artifacts.
- One BrowserWindow and renderer own the call across normal/mini modes.
- No FaceTime capture, STUN, TURN, public hosting, call recording, analytics, movie synchronization, mobile client, or unattended/background updates. User revision2026-10-17 permits explicit native screen capture and local diagnostic H.264/PNG output; protected-content access requires validated pixels, with no FairPlay/security bypass. Partner screen transmission is not implemented. User revision2026-10-16 permits explicit Check → Download → Install and restart with verification, preserved backups and normal macOS security checks.
- Do not weaken sandboxing, context isolation, TLS checks, Gatekeeper, or permission handling.
- Never store pairing secrets as plaintext or print them in logs/URLs.
- Preserve unrelated files and system configuration. Do not delete files without explicit approval.
- Follow the physical acceptance gates for release. On 2026-10-14 the user reported their Mac's full-screen test passing and requested continued implementation; proceed with software work while explicitly retaining the second-Mac and real two-network/long-call tests as release blockers. Do not treat local automated tests as that physical evidence, or bypass an observed cross-network failure.
- No extra review/approval is needed for ordinary work already authorized by the user; the acceptance gates are evidence requirements, not repeated permission requests.
- Keep changes small, add focused behavioral tests for nontrivial logic, and run the full suite and typecheck.
- Keep README, architectural reasons, manual-test evidence, and HANDOFF current. Mark unavailable evidence as pending.
- Do not publish, send pairing invitations, or change live tailnet settings automatically.
- User revision2026-10-17 now authorizes building the current group-calling source and updating the local ZoomTime Experimental app for testing, preserving its previous bundle. Local generated-media and packaged checks may use isolated profiles. Do not replace the regular ZoomTime app, publish, send invitations, change live tailnet settings, or treat local checks as physical group acceptance.

- User revision2026-10-17 explicitly authorizes committing/pushing this version and publishing a new GitHub prerelease with updater-compatible arm64 assets. Disclose the remaining screen-capture permission bug. Preserve historical releases, bundles and profiles; physical acceptance remains pending.

The full agreed plan remains the authority. A user instruction can revise it; document revisions explicitly.

- User revision2026-10-18 authorizes implementing/building/testing the0.5.0 free incremental updater candidate, persistent private self-signed Keychain identity with encrypted recovery backup and public pins, Electron native delta/full fallback, and isolated signed A→B→C fixtures. Check is discovery only; Update explicitly authorizes staging/install-on-quit; Restart must remain blocked for local/hosted calls, device checks and capture. No installed-app replacement, publication or trust/TCC reset in this iteration. Publication requires a separate request. Permission continuity and the independent screen-capture bug remain pending until actual two-Mac evidence. See docs/UPDATES.md and the2026-10-18 spec/ledger.

- User revision2026-10-18 adds local overall call volume and individual participant levels before0.5.0 publication. Use existing playback elements, saved overall0–100% preference, participation-scoped per-person0–100% controls in the compact menu; no sender/microphone/system-volume changes, extra audio path or framework. Build/verify the candidate without replacing installed apps or publishing; keep real acoustic/permission and occupied-host gates pending. Ordinary scoped implementation is already authorized.

- User revision2026-10-21 authorizes the pre-publication UI pass: state-aware microphone/camera symbols in both modes, three-dot-only menu, consistent spacing/controls/accessibility and restrained motion. Build/test the local0.5.0 candidate without pushing, publishing or replacing installed apps. See docs/UI_UX_REVIEW.md for the complete control audit and actual/pending evidence.

- User revision2026-10-21 subsequently authorizes installing and opening the latest verified0.5.0 candidate specifically at `/Users/cemsarp/Applications/ZoomTime Testing/ZoomTime Experimental.app`, preserving its previous bundle and pairing/settings. This supersedes the local-install hold for that exact testing copy only; no publication, regular-app replacement or permission/trust reset. The nested testing folder is not currently an accepted native updater installation path.

- User revision2026-10-21 adds live Reduce speaker echo switching without disconnect/rejoin, removes its Experimental label and requests a concise collapsed WebRTC explanation. Preserve call/camera/peer identity, mute, playback levels and explicit permissions; a brief microphone swap is allowed. Device checks retain their original lease/deadline. See docs/superpowers/plans/2026-10-21-live-speaker-echo.md. Existing testing-copy installation authorization remains; no GitHub publication in this feature iteration.

- User revision2026-10-21 explicitly authorizes pushing all completed changes and publishing numericv0.5.0 as a GitHub prerelease, updating README/INSTALL/release/update docs and the repository description. Fast-forward main and the existing feature branch to the verified release commit for the public landing page; use an annotated tag and fresh clean-source arm64 build, upload/verify all updater assets before publication. Preserve all historical releases/apps/profiles/backups. Disclose Screen Recording bug and pending physical acceptance; no installed-app replacement or live tailnet/invitation action in publication.
