/**
 * The icons of the shell, as SVG shapes (24x24, stroke). Geometry from Feather Icons (MIT, https://feathericons.com), the set the React
 * shell uses through react-icons, so every shell looks the same. Names a FEI.pso.ts entry may use as `icon`: add the ones you need.
 */
export type Shape = { tag: "path"; d: string } | { tag: "line"; x1: number; y1: number; x2: number; y2: number } | { tag: "circle"; cx: number; cy: number; r: number } | { tag: "polyline" | "polygon"; points: string } | { tag: "rect"; x: number; y: number; width: number; height: number; rx?: number };

const p = (d: string): Shape => ({ tag: "path", d });
const l = (x1: number, y1: number, x2: number, y2: number): Shape => ({ tag: "line", x1, y1, x2, y2 });
const c = (cx: number, cy: number, r: number): Shape => ({ tag: "circle", cx, cy, r });
const pl = (points: string): Shape => ({ tag: "polyline", points });
const pg = (points: string): Shape => ({ tag: "polygon", points });
const r = (x: number, y: number, width: number, height: number, rx?: number): Shape => ({ tag: "rect", x, y, width, height, ...(rx ? { rx } : {}) });

const pkg = [l(16.5, 9.4, 7.5, 4.21), p("M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"), pl("3.27 6.96 12 12.01 20.73 6.96"), l(12, 22.08, 12, 12)];
const users = [p("M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"), c(9, 7, 4), p("M23 21v-2a4 4 0 0 0-3-3.87"), p("M16 3.13a4 4 0 0 1 0 7.75")];
const cart = [c(9, 21, 1), c(20, 21, 1), p("M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6")];
const grid = [r(3, 3, 7, 7), r(14, 3, 7, 7), r(14, 14, 7, 7), r(3, 14, 7, 7)];

export const ICONS: Record<string, Shape[]> = {
  home: [p("M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"), pl("9 22 9 12 15 12 15 22")],
  users, customers: users, package: pkg, catalog: pkg, box: pkg, cart, orders: cart, grid,
  chart: [l(18, 20, 18, 10), l(12, 20, 12, 4), l(6, 20, 6, 14)],
  file: [p("M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"), pl("14 2 14 8 20 8"), l(16, 13, 8, 13), l(16, 17, 8, 17)],
  settings: [l(4, 21, 4, 14), l(4, 10, 4, 3), l(12, 21, 12, 12), l(12, 8, 12, 3), l(20, 21, 20, 16), l(20, 12, 20, 3), l(1, 14, 7, 14), l(9, 8, 15, 8), l(17, 16, 23, 16)],
  menu: [l(3, 12, 21, 12), l(3, 6, 21, 6), l(3, 18, 21, 18)],
  x: [l(18, 6, 6, 18), l(6, 6, 18, 18)],
  sun: [c(12, 12, 5), l(12, 1, 12, 3), l(12, 21, 12, 23), l(4.22, 4.22, 5.64, 5.64), l(18.36, 18.36, 19.78, 19.78), l(1, 12, 3, 12), l(21, 12, 23, 12), l(4.22, 19.78, 5.64, 18.36), l(18.36, 5.64, 19.78, 4.22)],
  moon: [p("M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z")],
  "log-out": [p("M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"), pl("16 17 21 12 16 7"), l(21, 12, 9, 12)],
  "log-in": [p("M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"), pl("10 17 15 12 10 7"), l(15, 12, 3, 12)],
  key: [p("M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4")],
  lock: [r(3, 11, 18, 11, 2), p("M7 11V7a5 5 0 0 1 10 0v4")],
  compass: [c(12, 12, 10), pg("16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76")],
  "wifi-off": [l(1, 1, 23, 23), p("M16.72 11.06A10.94 10.94 0 0 1 19 12.55"), p("M5 12.55a10.94 10.94 0 0 1 5.17-2.39"), p("M10.71 5.05A16 16 0 0 1 22.58 9"), p("M1.42 9a15.91 15.91 0 0 1 4.7-2.88"), p("M8.53 16.11a6 6 0 0 1 6.95 0"), l(12, 20, 12.01, 20)],
  refresh: [pl("23 4 23 10 17 10"), pl("1 20 1 14 7 14"), p("M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15")],
  "alert-octagon": [pg("7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"), l(12, 8, 12, 12), l(12, 16, 12.01, 16)],
  "alert-circle": [c(12, 12, 10), l(12, 8, 12, 12), l(12, 16, 12.01, 16)],
  "alert-triangle": [p("M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"), l(12, 9, 12, 13), l(12, 17, 12.01, 17)],
  "check-circle": [p("M22 11.08V12a10 10 0 1 1-5.93-9.14"), pl("22 4 12 14.01 9 11.01")],
  info: [c(12, 12, 10), l(12, 16, 12, 12), l(12, 8, 12.01, 8)],
  "arrow-right": [l(5, 12, 19, 12), pl("12 5 19 12 12 19")],
  "arrow-left": [l(19, 12, 5, 12), pl("12 19 5 12 12 5")],
  "chevron-right": [pl("9 18 15 12 9 6")],
};
export const shapesFor = (name: string | undefined): Shape[] => (name && ICONS[name]) || grid;
