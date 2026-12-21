# Changelog

## 0.1.1 — 2026-12-21

- Record every successfully installed `name@version` in the profile's
  `minimumReleaseAgeExclude` after the temporary release-age bypass has been
  restored. Ordinary pnpm operations in the profile (installing or removing
  another plugin) now pass the lockfile supply-chain policy check instead of
  rejecting the freshly updated package for being younger than 24 hours.
- Publishing metadata: published on npm as
  `@eeetechen12138/dsh-plugin-updater`; repository and README/LICENSE added.

## 0.1.0 — 2026-12-21

- Initial release: 30-minute background updater for DSH plugins with
  per-session hooks, hook retraction, background watermark, restart reminder,
  newest stable/prerelease selection and pnpm fresh-release bypass.
