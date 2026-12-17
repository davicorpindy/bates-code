# Brand icons

The three Icon Composer projects are the source of truth for Bates Code application icons:

- `dev/app-icon.icon`
- `nightly/app-icon.icon`
- `prod/app-icon.icon`

Each project uses `text.svg` for the Bates Code geometric mark (crisp `#F8FAFC` structural form with `#F59E0B` amber terminal block) and `background.svg` for the variant canvas (`prod` dark-matte slate, `dev` blueprint grid, `nightly` night sky). Additional layers use semantic names that describe their role and placement.

Run `vp run icons:export` from the repository root to regenerate the tracked iOS, Linux, Windows, macOS, and web assets. The development web exports are also copied to `apps/web/public` for the browser favicon, web app manifest icons, and splash screen. Run `vp run icons:check` to verify that the generated assets and public copies match their sources without changing files.

When Icon Composer 2+ (`ictool`) is installed on macOS (or configured via `ICON_COMPOSER_TOOL`), `icons:export` uses it with design generation 26. When `ictool` is absent, `icons:export` falls back to a deterministic `sharp` SVG compositor so icons stay reproducible on any workstation or CI host.

## macOS exports

The tracked macOS PNGs use the classic `1024x1024` macOS safe area (`824x824` squircle body inset `100px` on every side over a transparent canvas with soft drop shadow):

- `dev/app-icon.icon` -> `dev/blueprint-macos-1024.png`
- `nightly/app-icon.icon` -> `nightly/nightly-macos-1024.png`
- `prod/app-icon.icon` -> `prod/bates-slate-macos-1024.png`

If exporting directly in Apple Icon Composer, choose Platform: `macOS pre-Tahoe`, Appearance: `Default`, Size: `1024pt`, Scale: `1x`.

Do not edit the generated PNG or ICO files directly.

## Android launcher artwork

Android masks the central 72dp of a 108dp adaptive canvas, so `vp run icons:export:android` renders full-bleed backgrounds and a centered safe-zone mark directly from the Icon Composer SVG layers:

- `apps/mobile/assets/android-icon-foreground.png`: centered Bates Code geometric mark (`#F8FAFC` + `#F59E0B`)
- `apps/mobile/assets/android-icon-mark.png`: monochrome white safe-zone mark for Android themed icons
- `apps/mobile/assets/android-icon-background-dev.png` and `-nightly.png`: full-bleed variant artwork

Rerun the export after changing any layer SVG.
