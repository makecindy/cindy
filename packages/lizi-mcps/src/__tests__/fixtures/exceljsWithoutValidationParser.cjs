// Runs only in the test's read_sheet worker, alongside the real ExcelJS parsers.
const DataValidationsXform = require('exceljs/lib/xlsx/xform/sheet/data-validations-xform');

DataValidationsXform.prototype.parseOpen = () => {
  throw new Error('read_sheet entered the dataValidations parser');
};

module.exports = require('exceljs');
