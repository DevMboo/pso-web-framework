import { defineComponent, h } from "vue";
import { shapesFor } from "../shared/icons";

/** An icon of the shell's set (see ../shared/icons.ts): inline SVG, decorative (aria-hidden), sized by the font size. */
export default defineComponent({
  name: "PsoIcon",
  props: { name: { type: String, default: undefined } },
  setup: (props) => () => h("svg", { viewBox: "0 0 24 24", width: "1em", height: "1em", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" },
    shapesFor(props.name).map(({ tag, ...attrs }) => h(tag, attrs))),
});
