// Angular component testing with TestBed: initialises the Angular test platform once, provides the PSO context signal a FEI would
// provide, and creates the component. Import "@pso/testing/dom" first; "@pso/testing/register" compiles decorators and inlines
// templateUrl / styleUrl. Angular compiles the component just in time in the test (the production build stays AOT).
import "@angular/compiler";
import { provideZonelessChangeDetection, signal, type Provider, type Type } from "@angular/core";
import { TestBed, getTestBed, type ComponentFixture } from "@angular/core/testing";
import { BrowserTestingModule, platformBrowserTesting } from "@angular/platform-browser/testing";
import { provideRouter } from "@angular/router";
import { PSO_CONTEXT } from "@pso/frontend-angular";
import { createTestContext, type TestContext, type TestContextOptions } from "./frontend.ts";

let initialised = false;
function init(): void {
  if (initialised) return;
  getTestBed().initTestEnvironment(BrowserTestingModule, platformBrowserTesting(), { teardown: { destroyAfterEach: true } });
  initialised = true;
}

/** TestBed configured with the PSO context (and a router for routerLink), then the component created and rendered once. */
export async function createWithPso<T>(component: Type<T>, o: TestContextOptions & { providers?: Provider[] } = {}): Promise<{ fixture: ComponentFixture<T>; pso: TestContext }> {
  init();
  const pso = createTestContext(o);
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ imports: [component], providers: [provideZonelessChangeDetection(), provideRouter([]), { provide: PSO_CONTEXT, useValue: signal(pso.context).asReadonly() }, ...(o.providers ?? [])] });
  await TestBed.compileComponents();
  const fixture = TestBed.createComponent(component);
  await fixture.whenStable();
  fixture.detectChanges();
  return { fixture, pso };
}

export { TestBed };
