import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "The Boring sidebar keeps ready threads above working threads in each project",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const alpha = await t3.project("Alpha");
    const beta = await t3.project("Beta");
    const ready = await t3.thread({ project: alpha, title: "Alpha ready", messages: ["first"] });
    await t3.thread({ project: beta, title: "Beta ready", messages: ["first"] });
    const { cli } = makeState(T3_HOME);
    for (const [project, title] of [
      [alpha, "Alpha working"],
      [beta, "Beta working"],
    ] as const) {
      await runPromise(
        cli([
          "thread",
          "start",
          project,
          "Keep working",
          "--title",
          title,
          "--provider",
          "devReplay",
          "--model",
          "bench-stream",
          "--json",
        ]),
      );
    }

    await t3.open("/settings/labs");
    await screen.getByRole("switch", "Boring sidebar (group by project)").check();
    await t3.open(ready);
    await expect(
      screen.getByRole("button", "Alpha working, Working", { exact: false }),
    ).toBeVisible();
    await expect(
      screen.getByRole("button", "Beta working, Working", { exact: false }),
    ).toBeVisible();
    await app.screenshot("ready-above-working-per-project");

    const titles = await browser.evaluate(() =>
      [...document.querySelectorAll("[data-sidebar-row]")].map(
        (row) => row.getAttribute("aria-label")?.split(",")[0] ?? "",
      ),
    );
    expect(titles.filter((title) => title?.startsWith("Alpha"))).toEqual([
      "Alpha ready",
      "Alpha working",
    ]);
    expect(titles.filter((title) => title?.startsWith("Beta"))).toEqual([
      "Beta ready",
      "Beta working",
    ]);
  },
);
