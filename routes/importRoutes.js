const express = require('express');
const router = express.Router();
const {
  downloadFarmerTemplate,
  previewFarmers,
  listImports,
  getImport,
  commitFarmers,
  downloadErrors,
} = require('../controllers/importController');

router.get('/farmers/template', downloadFarmerTemplate);
router.post('/farmers/preview', previewFarmers);
router.get('/', listImports);
router.get('/:id', getImport);
router.post('/:id/commit', commitFarmers);
router.get('/:id/errors.csv', downloadErrors);

module.exports = router;
