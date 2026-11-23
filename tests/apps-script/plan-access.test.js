import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { prepareAppsScript } from "../../scripts/prepare-apps-script.mjs";

const headers = [
  "Recipe",
  "Drink Variation",
  "Amount to Make",
  "Amount to 30th",
  "Slot (30th)",
  "Amount to Towne",
  "Slot (Towne)",
];
const values = () => [headers, ["Tea", "Thai Tea 16oz", 4, 4, "1", 0, ""]];
const directories = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function scriptContext() {
  const bundle = await build({
    entryPoints: ["src/lib/production-plan.js"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "SlotValidation",
    target: "es2019",
  });
  const context = vm.createContext({});
  vm.runInContext(
    bundle.outputFiles[0].text +
      "\n" +
      (await readFile("apps-script/PlanAccess.gs", "utf8")),
    context,
  );
  return context;
}

describe("Apps Script shared validator integration", () => {
  it("reads Boba Pack and drink rows from the original tab without writing spreadsheet data", async () => {
    const context = await scriptContext();
    const plan = [
      [...headers, "Total Stickers"],
      ["Tea", "Thai Tea 16oz", 4, 4, "1", 0, "", 4],
      ["", "", 4, "", "", "", "", 4],
      ["Topping", "Boba Pack", 6, 6, "3", 0, ""],
      ["Tea", "Matcha 16oz", 4, 0, "", 4, "2", 4],
      ["Catering"],
    ];
    const getValues = vi.fn(() => plan);
    const getSheetByName = vi.fn((name) => {
      expect(name).toBe("Production Plan");
      return { getDataRange: () => ({ getValues }) };
    });
    const ss = { getSheetByName, insertSheet: vi.fn(), deleteSheet: vi.fn() };
    const before = JSON.stringify(plan);
    const loaded = context.loadProductionPlan(ss);
    expect(getValues).toHaveBeenCalledOnce();
    expect(loaded.map((item) => item.variation)).toEqual([
      "Thai Tea 16oz",
      "Boba Pack",
      "Matcha 16oz",
    ]);
    expect(loaded[1]).toMatchObject({
      recipe: "Topping",
      rowNumber: 4,
      amountToMake: 6,
    });
    expect(
      context.beverageProductionPlan_(loaded).map((item) => item.variation),
    ).toEqual(["Thai Tea 16oz", "Matcha 16oz"]);
    context.calculateBatches = vi.fn(() => ({}));
    expect(
      context.validate([loaded[1]], {}, { containers: [], toppings: {} }),
    ).toEqual([]);
    expect(context.calculateBatches.mock.calls[0][0]).toEqual([]);
    expect(JSON.stringify(plan)).toBe(before);
    expect(ss.insertSheet).not.toHaveBeenCalled();
    expect(ss.deleteSheet).not.toHaveBeenCalled();
  });

  it("returns a validated snapshot for inventory and preserves source row positions", async () => {
    const context = await scriptContext();
    const plan = [
      headers,
      ["Tea"],
      [],
      ["", "Thai Tea 16oz", 4, 4, "1", 0, ""],
    ];
    const getValues = vi.fn(() => plan);
    const ss = {
      getSheetByName: () => ({ getDataRange: () => ({ getValues }) }),
    };
    context.validate = vi.fn(() => []);
    const selected = context.getValidatedInventoryPlan_(ss, {}, {});
    expect(getValues).toHaveBeenCalledOnce();
    expect(context.validate.mock.calls[0][0][0]).toMatchObject({
      rowNumber: 4,
      recipe: "Tea",
    });
    expect(selected).toHaveLength(4);
    expect(selected[1]).toEqual([]);
    expect(selected[3][0]).toBe("Tea");
    expect(plan[3][0]).toBe("");
    context.validate.mockReturnValue(["Recipe configuration error"]);
    expect(() => context.getValidatedInventoryPlan_(ss, {}, {})).toThrow(
      "Recipe configuration error",
    );
  });

  it("rejects invalid plans without changing the original tab or inventory", async () => {
    const context = await scriptContext();
    const plan = values();
    plan[1][3] = 5;
    const before = JSON.stringify(plan);
    const ss = {
      getSheetByName: vi.fn((name) => {
        expect(name).toBe("Production Plan");
        return { getDataRange: () => ({ getValues: () => plan }) };
      }),
    };
    context.validate = vi.fn(() => []);
    expect(() => context.getValidatedInventoryPlan_(ss, {}, {})).toThrow(
      "capacity",
    );
    expect(context.validate).not.toHaveBeenCalled();
    expect(ss.getSheetByName).toHaveBeenCalledOnce();
    expect(JSON.stringify(plan)).toBe(before);
  });

  it("generates inventory imports against the original Production Plan", async () => {
    const context = await scriptContext();
    context.columnToLetter_ = () => "F";
    expect(context.buildProductionPlanColumnImport_("source-sheet", 5)).toBe(
      'IMPORTRANGE("source-sheet", "\'Production Plan\'!F:F")',
    );
  });

  it("preserves existing project files, replaces old validation and prepares idempotently", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orble-script-"));
    directories.push(directory);
    await writeFile(
      path.join(directory, "appsscript.json"),
      '{"runtimeVersion":"V8"}',
    );
    await writeFile(
      path.join(directory, "Config.js"),
      `var MACHINE_CONFIG = [{label: 'Legacy'}];
var DEFAULT_APP_CONFIG = {inventorySheetId: 'keep', defaultSlotCapacity: 99, bobaSlotCapacity: 99};`,
    );
    await writeFile(
      path.join(directory, "Existing.js"),
      `function loadProductionPlan(ss) { return []; }
function validate(plan) { return ['old slot rules']; }
function getDrinkSlotCapacity_(item) { return 99; }
function buildProductionPlanColumnImport_() { return 'raw import'; }
function updateInventory() { var planData = planSheet.getDataRange().getValues(); }
function calculateBatches(productionPlan) { return productionPlan.map(function(item) { return item.variation; }); }
function unrelated() { return 'preserved'; }`,
    );
    await prepareAppsScript(directory);
    const source = await readFile(path.join(directory, "Existing.js"), "utf8");
    expect(source).toContain("function unrelated()");
    expect(source).toContain("getValidatedInventoryPlan_");
    expect(source).not.toContain("old slot rules");
    const config = await readFile(path.join(directory, "Config.js"), "utf8");
    expect(config).not.toContain("MACHINE_CONFIG");
    expect(config).not.toContain("SlotCapacity");
    expect(config).toContain("inventorySheetId");
    const firstAdapter = await readFile(
      path.join(directory, "PlanAccess.js"),
      "utf8",
    );
    await prepareAppsScript(directory);
    expect(await readFile(path.join(directory, "PlanAccess.js"), "utf8")).toBe(
      firstAdapter,
    );
    const context = vm.createContext({});
    vm.runInContext(
      await readFile(path.join(directory, "SlotValidation.js"), "utf8"),
      context,
    );
    vm.runInContext(
      await readFile(path.join(directory, "PlanAccess.js"), "utf8"),
      context,
    );
    vm.runInContext(
      await readFile(path.join(directory, "Existing.js"), "utf8"),
      context,
    );
    expect(
      context.calculateBatches([
        { variation: "Tea 16oz" },
        { variation: "Boba Pack" },
      ]),
    ).toEqual(["Tea 16oz"]);
    expect(context.SlotValidation.parseProductionPlan(values())).toHaveLength(
      1,
    );
    expect(context.MACHINE_CONFIG.map((machine) => machine.label)).toEqual([
      "30th",
      "Towne",
    ]);
  });

  it("refuses an unfamiliar project without writing changes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orble-script-"));
    directories.push(directory);
    await writeFile(path.join(directory, "appsscript.json"), "{}");
    await writeFile(
      path.join(directory, "Unknown.js"),
      "function unrelated() {}",
    );
    await expect(prepareAppsScript(directory)).rejects.toThrow(
      "Unexpected Apps Script structure",
    );
    expect(await readFile(path.join(directory, "Unknown.js"), "utf8")).toBe(
      "function unrelated() {}",
    );
  });
});
