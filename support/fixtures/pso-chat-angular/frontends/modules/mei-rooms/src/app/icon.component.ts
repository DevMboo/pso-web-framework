import { ChangeDetectionStrategy, Component, computed, input } from "@angular/core";
import { shapesFor } from "../shared/icons";

/** An icon of the shell's set (see ../shared/icons.ts): inline SVG, decorative (aria-hidden), sized by the font size. */
@Component({
  selector: "pso-icon",
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: "inline-flex", "aria-hidden": "true" },
  template: `
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false">
      @for (s of shapes(); track $index) {
        @switch (s.tag) {
          @case ("path") { <svg:path [attr.d]="attr(s, 'd')" /> }
          @case ("line") { <svg:line [attr.x1]="attr(s, 'x1')" [attr.y1]="attr(s, 'y1')" [attr.x2]="attr(s, 'x2')" [attr.y2]="attr(s, 'y2')" /> }
          @case ("circle") { <svg:circle [attr.cx]="attr(s, 'cx')" [attr.cy]="attr(s, 'cy')" [attr.r]="attr(s, 'r')" /> }
          @case ("polyline") { <svg:polyline [attr.points]="attr(s, 'points')" /> }
          @case ("polygon") { <svg:polygon [attr.points]="attr(s, 'points')" /> }
          @case ("rect") { <svg:rect [attr.x]="attr(s, 'x')" [attr.y]="attr(s, 'y')" [attr.width]="attr(s, 'width')" [attr.height]="attr(s, 'height')" [attr.rx]="attr(s, 'rx')" /> }
        }
      }
    </svg>
  `,
})
export class PsoIcon {
  readonly name = input<string | undefined>(undefined);
  protected readonly shapes = computed(() => shapesFor(this.name()));
  protected attr(s: object, k: string): string | number | null { return (s as Record<string, string | number | undefined>)[k] ?? null; }
}
