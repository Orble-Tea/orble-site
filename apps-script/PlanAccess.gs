function readValidatedProductionPlanValues_(ss) {
  var sheet = ss.getSheetByName("Production Plan");
  if (!sheet) throw new Error("Missing Production Plan sheet.");
  var values = sheet.getDataRange().getValues();
  return SlotValidation.validatedProductionPlanValues(values);
}

function loadProductionPlan(ss) {
  return SlotValidation.parseProductionPlan(
    readValidatedProductionPlanValues_(ss),
  );
}

function getDrinkSlotCapacity_(item) {
  return SlotValidation.slotCapacityForDrink(item.variation);
}

function beverageProductionPlan_(productionPlan) {
  return productionPlan.filter(function (item) {
    return !SlotValidation.isBobaPack(item.variation);
  });
}

function validate(productionPlan, recipes, constants) {
  productionPlan = beverageProductionPlan_(productionPlan);
  var errors = [];
  for (var i = 0; i < productionPlan.length; i++) {
    var item = productionPlan[i];
    var prefix = "Row " + item.rowNumber + ": ";
    if (!recipes[item.recipe])
      errors.push(
        prefix + 'Recipe "' + item.recipe + '" not found in Recipes sheet.',
      );
    var size = extractSize(item.variation);
    if (!size)
      errors.push(
        prefix + 'Could not determine size from "' + item.variation + '".',
      );
    else if (getWaterVolume_(size, constants) === null)
      errors.push(prefix + "No water volume configured for " + size + ".");
    if (item.topping && !constants.toppings[item.topping])
      errors.push(
        prefix + 'Topping "' + item.topping + '" not found in Constants sheet.',
      );
  }
  var availableVolume = constants.containers.reduce(function (
    total,
    container,
  ) {
    return total + container.maxFill * container.quantity;
  }, 0);
  var batches = calculateBatches(productionPlan, constants, true);
  Object.keys(batches).forEach(function (name) {
    if (batches[name].totalVolume > availableVolume)
      errors.push(
        'Batch "' + name + '" exceeds configured container capacity.',
      );
  });
  return errors;
}

function getValidatedInventoryPlan_(ss, recipes, constants) {
  var values = readValidatedProductionPlanValues_(ss);
  var errors = validate(
    SlotValidation.parseProductionPlan(values),
    recipes,
    constants,
  );
  if (errors.length) throw new Error(errors.join("\n"));
  return values;
}

function buildProductionPlanColumnImport_(sourceSpreadsheetId, columnIndex) {
  var columnLetter = columnToLetter_(columnIndex);
  return (
    'IMPORTRANGE("' +
    sourceSpreadsheetId +
    "\", \"'Production Plan'!" +
    columnLetter +
    ":" +
    columnLetter +
    '")'
  );
}
