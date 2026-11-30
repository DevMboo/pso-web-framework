// React component testing with React Testing Library: renders a component inside the PSO context a FEI would give it. Import
// "@pso/testing/dom" before this module (it installs the document Testing Library renders into).
import { createElement, type ReactElement } from "react";
import { render, type RenderResult } from "@testing-library/react";
import { PsoReactContext } from "@pso/frontend-react";
import { createTestContext, type TestContext, type TestContextOptions } from "./frontend.ts";

export interface PsoRenderResult extends RenderResult { pso: TestContext }

/** render() of Testing Library, wrapped in the PSO context (user, scopes, API on a fake backend, Channels, notifications, navigation). */
export function renderWithPso(ui: ReactElement, o: TestContextOptions = {}): PsoRenderResult {
  const pso = createTestContext(o);
  const r = render(ui, { wrapper: ({ children }) => createElement(PsoReactContext.Provider, { value: pso.context }, children) });
  return Object.assign(r, { pso });
}

export { screen, fireEvent, waitFor, within, act, cleanup } from "@testing-library/react";
