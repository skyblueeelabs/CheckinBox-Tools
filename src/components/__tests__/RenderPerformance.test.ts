// @ts-expect-error -- frontend tsconfig omits @types/node; Vitest runs in Node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync("src/styles.css", "utf8");
const stylesV03 = readFileSync("src/styles-v03.css", "utf8");

function rule(css: string, selector: string): string {
  const start = css.indexOf(selector);
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return close < 0 ? "" : css.slice(start, close + 1);
}

describe("render performance CSS", () => {
  it("uses solid translucent backdrops for full-screen overlays", () => {
    const overlayRules = [
      rule(styles, ".modal-overlay"),
      rule(styles, ".switch-progress-dialog::backdrop"),
      rule(styles, ".transfer-dialog::backdrop"),
      rule(stylesV03, ".update-overlay"),
      rule(stylesV03, "dialog::backdrop"),
      rule(stylesV03, ".drawer-backdrop"),
      rule(stylesV03, ".auto-switch-modal-backdrop"),
      rule(stylesV03, ".credits-lightbox"),
    ];

    for (const overlayRule of overlayRules) {
      expect(overlayRule).not.toBe("");
      expect(overlayRule).not.toMatch(/(?:-webkit-)?backdrop-filter:\s*blur\s*\(/);
    }
  });

  it("disables topbar and launch glass blur for both reduced-motion settings", () => {
    const mediaStart = stylesV03.indexOf("@media (prefers-reduced-motion: reduce)");
    const mediaEnd = stylesV03.indexOf("\n}\n", mediaStart) + 3;
    const mediaRules = stylesV03.slice(mediaStart, mediaEnd);
    const motionStart = stylesV03.indexOf('html[data-motion="reduced"] .topbar {');
    const motionEnd = stylesV03.indexOf("/*", motionStart);
    const motionRules = stylesV03.slice(motionStart, motionEnd);

    expect(mediaRules).toMatch(/\.topbar\s*\{[^}]*backdrop-filter:\s*none\s*!important/);
    expect(mediaRules).toMatch(/\.launch,[\s\S]*?backdrop-filter:\s*none\s*!important/);
    expect(mediaRules).toMatch(/--launch-glass:\s*var\(--surface-elevated\)/);
    expect(motionRules).toMatch(/html\[data-motion="reduced"\] \.topbar\s*\{[^}]*backdrop-filter:\s*none\s*!important/);
    expect(motionRules).toMatch(/html\[data-motion="reduced"\] \.launch,[\s\S]*?backdrop-filter:\s*none\s*!important/);
    expect(motionRules).toMatch(/--launch-glass:\s*var\(--surface-elevated\)/);
  });
});
