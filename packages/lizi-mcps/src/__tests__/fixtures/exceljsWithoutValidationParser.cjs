const DataValidationsXform = require('exceljs/lib/xlsx/xform/sheet/data-validations-xform');

DataValidationsXform.prototype.parseOpen = () => {
  throw new Error('read_sheet entered the dataValidations parser');
};

module.exports = require('exceljs');
